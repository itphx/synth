// Глобальный SSE-хаб backend (`GET /api/v2/events`) — SSE-фоллбек транспортного
// слоя UI (ADR-008/009/024) и канал внешних подписчиков (ADR-052/ADR-089).
// Вынесено из `app.ts` (ADR-095, шаг 4b) — «вынос по швам», без изменения поведения.
import type { Hono } from 'hono';
import { getServiceCredential } from '@itphx/synth-core';
import {
  MESSAGE_MODEL_QUERY_PARAM,
  MESSAGE_MODEL_UNSUPPORTED_REASON,
  isSupportedMessageModelParam,
  parseSinceParam,
} from '@itphx/synth-core';
import type { ScopeGuardFactory } from '@itphx/synth-core';
import type { BusEvent } from '@itphx/synth-shared';
import type { AuthKit } from '../auth/middleware.js';
import { hasSessionCookie } from '../auth/middleware.js';
import type { EventClient, EventHub } from '../events/hub.js';
import { groupsOf } from '../lib/project-principal.js';

export interface EventsSseDeps {
  auth: AuthKit;
  eventHub: EventHub;
  /** ADR-052: `events:watch` — scope-гейт service-key (для интерактивных кред — no-op). */
  scopeGuard: ScopeGuardFactory;
  /**
   * Такт keepalive и переаутентификации cookie-сессии (B1), мс.
   * По умолчанию 30 000; тесты задают малый, чтобы не ждать реального времени.
   */
  keepaliveMs?: number;
}

/** Такт keepalive/переаутентификации по умолчанию, мс. */
const DEFAULT_KEEPALIVE_MS = 30_000;

/**
 * Зарегистрировать SSE-хаб (`GET /api/v2/events`): подписка на события сессий
 * пользователя (watch-all — для service-key и ADMIN/LEAD, ADR-052 этап IV).
 *
 * ADR-118 §6/§8: кадр несёт `id:` (глобальный номер события) — по нему
 * работает догон (`Last-Event-ID` / `?since`); клиент обязан заявить модель
 * сообщений (`messageModel=2`) — иначе поток не устанавливается (fail-closed).
 */
export function registerEventsSse(app: Hono, deps: EventsSseDeps): void {
  const { auth, eventHub, scopeGuard } = deps;
  const keepaliveMs = deps.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;

  // Глобальный SSE-хаб для всех сессий пользователя.
  // ADR-052: `events:watch` — scope service-key для подписки на поток событий.
  app.get('/api/v2/events', auth.requireAuth, scopeGuard('events:watch'), async (c) => {
    const user = (await auth.getCurrentUser(c))!;
    const signal = c.req.raw.signal;
    // B1: переаутентифицируется только cookie-сессия (`user_session`): Bearer
    // api-key/service-key срока жизни не имеет. Заголовок фиксируем сейчас —
    // Hono-контекст после старта стрима может быть уже недоступен.
    const sessionCookieHeader = c.req.header('cookie');
    const sessionBound = hasSessionCookie(sessionCookieHeader);
    // `raw.headers` обязателен: Hono-хелпер `getCookie` читает
    // `c.req.raw.headers.get('Cookie')`, а не `req.header()`.
    const sessionHeaders = new Headers();
    if (sessionCookieHeader) sessionHeaders.set('cookie', sessionCookieHeader);
    const sessionAuthContext = {
      req: {
        header: (name: string): string | undefined =>
          name.toLowerCase() === 'cookie' ? sessionCookieHeader : undefined,
        raw: { headers: sessionHeaders },
      },
    };

    // ADR-118 §8: гейт минимальной версии клиента (fail-closed) — без
    // `messageModel=2` поток не открывается (426 Upgrade Required).
    if (!isSupportedMessageModelParam(c.req.query(MESSAGE_MODEL_QUERY_PARAM))) {
      return c.json(
        { error: { code: 'UPGRADE_REQUIRED', message: MESSAGE_MODEL_UNSUPPORTED_REASON } },
        426,
      );
    }

    // ADR-118 §6: догон — `Last-Event-ID` (заголовок) либо `?since=`.
    const sinceSeq = parseSinceParam(c.req.header('last-event-id') ?? c.req.query('since'));

    // ADR-052 (этап IV) / ADR-089: машинный watcher (service-key со scope
    // `events:watch`) и роли сквозного обзора ADMIN/LEAD получают события ВСЕХ
    // сессий (паритет со standalone-core `subscribeAll`), обычный пользователь —
    // только своих. Без этого синтетический `service:<keyId>` шлюза не владеет
    // сессиями → подписок 0 → ответы агента не доходят до Telegram.
    //
    // Инстансный канал (`INSTANCE_EVENT_CHANNEL`) — отдельное правило и **не**
    // зависит от `allSessions`: обычного клиента на него подписывает `EventHub`
    // с фильтром «пользовательских» типов (`events/instance-events.ts`), а
    // watch-all клиент получает канал глобальной подпиской. Здесь своих
    // фильтров не заводить — иначе WS и SSE разойдутся.
    const allSessions = Boolean(getServiceCredential(c)) || auth.hasRole(c as never, 'ADMIN', 'LEAD');

    return new Response(
      new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();

          /**
           * ADR-118 §6: порядок «сначала журнал, потом живое». Пока идёт
           * воспроизведение журнала, живые события копятся в буфере; уже
           * отправленные номера (`sentSeq`) отсекают дубли.
           */
          let replaying = sinceSeq !== null;
          const pending: BusEvent[] = [];
          const sentSeq = new Map<string, number>();

          const write = (event: BusEvent): void => {
            const seq = event.eventSeq;
            if (typeof seq === 'number') {
              const last = sentSeq.get(event.sessionId) ?? 0;
              if (seq <= last) return;
              sentSeq.set(event.sessionId, seq);
            }
            try {
              // `id:` — глобальный номер события (ADR-118 §6): по нему
              // клиент продолжает ленту после переподключения (`Last-Event-ID`).
              const id = typeof event.eventSeq === 'number' ? `id: ${event.eventSeq}\n` : '';
              const line = `${id}data: ${JSON.stringify(event)}\n\n`;
              controller.enqueue(encoder.encode(line));
            } catch {
              // client disconnected
            }
          };

          const sseClient: EventClient = {
            userId: user.id,
            username: user.username,
            allSessions,
            ...(groupsOf(user) ? { groups: groupsOf(user) } : {}),
            send(event: BusEvent) {
              if (replaying) {
                pending.push(event);
                return;
              }
              write(event);
            },
          };

          try {
            console.log(`[SSE /api/v2/events] Connected: user=${user.username} allSessions=${allSessions}`);
            await eventHub.registerClient(sseClient);

            // ADR-118 §6: догон — журнал строго после `since`, затем живые
            // события (буфер), без разрыва и без дублей.
            if (sinceSeq !== null) {
              for (const event of eventHub.replayForClient(sseClient, sinceSeq)) write(event);
            }
            replaying = false;
            for (const event of pending) write(event);
            pending.length = 0;

            // Keepalive + B1: раз в 30 с — комментарий против разрыва соединения и
            // переаутентификация cookie-сессии (TTL — живой геттер
            // `getSessionMaxAgeMinutes`). Срок истёк — стрим корректно
            // завершается, без попыток «дотянуть».
            let finishStream: () => void = () => {};
            const keepalive = setInterval(() => {
              void (async () => {
                if (
                  sessionBound
                  && (await auth.getCurrentUser(sessionAuthContext).catch(() => null)) === null
                ) {
                  finishStream();
                  return;
                }
                try {
                  controller.enqueue(encoder.encode(':keepalive\n\n'));
                } catch {
                  clearInterval(keepalive);
                }
              })();
            }, keepaliveMs);

            // Keep connection alive until abort or disconnect
            try {
              await new Promise<void>((resolve) => {
                finishStream = resolve;
                if (signal.aborted) { resolve(); return; }
                signal.addEventListener('abort', () => resolve(), { once: true });
              });
            } finally {
              clearInterval(keepalive);
            }
          } catch (err) {
            console.error('[SSE /api/v2/events] Error:', err);
          } finally {
            eventHub.unregisterClient(sseClient);
            try { controller.close(); } catch { /* already closed */ }
          }
        },
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      },
    );
  });
}
