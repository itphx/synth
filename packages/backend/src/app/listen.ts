// HTTP/WS-адаптер backend: Node HTTP-сервер, прокачка ответа Hono в Node-ответ
// (включая SSE/долгоживущие стримы) и WebSocket `/ws/events` (ADR-008/009/024/089).
// Вынесено из `app.ts` (ADR-095, шаг 4b) — «вынос по швам», без изменения поведения.
import { createServer, IncomingMessage } from 'node:http';
import { WebSocketServer, type RawData } from 'ws';
import type { Hono } from 'hono';
// Node-адаптер core — **общий** контракт standalone и managed (ADR-017/ADR-018:
// общая логика HTTP живёт в core): `toWebRequest` с сигналом отключения клиента
// и `pumpBody` с отменой читателя. Своей копии здесь быть не должно — иначе
// отмена стримов/подписок снова разойдётся (утечка `attached_clients`).
import { pumpBody, toWebRequest } from '@itphx/synth-core';
import { enqueueUserMessage, enqueueSteerMessage, isSessionVisible, parsePermissionPrincipal, resolveUserPrincipal } from '@itphx/synth-core';
// ACL моделей: тот же резолвер, что у HTTP-приёма и движка (кадр `send_message`
// минует HTTP-роут промпта — без проверки ограничение обходилось бы одним кадром).
import { findForbiddenModelAccess } from '@itphx/synth-core';
import {
  MESSAGE_MODEL_QUERY_PARAM,
  MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE,
  MESSAGE_MODEL_UNSUPPORTED_REASON,
  SESSION_EXPIRED_CLOSE_CODE,
  SESSION_EXPIRED_CLOSE_REASON,
  isSupportedMessageModelParam,
  parseSinceParam,
} from '@itphx/synth-core';
import type { EventBus, SessionManager, QueueProcessorManager, ChatOrchestrator, ProjectRepository, MetricsRegistry, ApprovalRegistry, ModelAccessGate } from '@itphx/synth-core';
import { nowISO, MessageRole, generateStreamId, isSteerMode, DEFAULT_STEER_MODE, MAX_STEER_INJECTIONS_PER_TURN, STEERING_ERROR_CODES, SUBAGENT_INPUT_BLOCKED_CODE, isSubagentChildSession } from '@itphx/synth-shared';
import type { AuthorityPrincipal, BusEvent } from '@itphx/synth-shared';
import type { AuthKit } from '../auth/middleware.js';
import { hasSessionCookie } from '../auth/middleware.js';
import type { EventClient, EventHub } from '../events/hub.js';
import { t } from '../lib/i18n.js';
import { groupsOf } from '../lib/project-principal.js';

/**
 * Адаптер cookie-сессии для переаутентификации (B1): отдаёт **только** `cookie`.
 *
 * Полный `reqAdapter` задел бы service-key/OIDC/API-key ветки
 * `auth.getCurrentUser` — а у них срока жизни нет и они закрытию по TTL не
 * подлежат (плюс запись `lastUsedAt` была бы на каждом такте).
 */
function sessionCookieAdapter(cookieHeader: string | undefined) {
  // `raw.headers` нужен Hono-хелперу `getCookie` (`c.req.raw.headers.get('Cookie')`):
  // без него повторная проверка всегда падала бы и валидный канал закрывался бы.
  const headers = new Headers();
  if (cookieHeader) headers.set('cookie', cookieHeader);
  return {
    req: {
      header(name: string): string | undefined {
        return name.toLowerCase() === 'cookie' ? cookieHeader : undefined;
      },
      raw: { headers },
    },
  };
}

/**
 * Адаптер для auth.getCurrentUser из сырого IncomingMessage (WS upgrade).
 */
function reqAdapter(req: IncomingMessage) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  return {
    req: {
      header(name: string): string | undefined {
        const h = req.headers[name.toLowerCase()];
        if (!h) return undefined;
        return Array.isArray(h) ? h[0] : h;
      },
      raw: { headers },
    },
  };
}

export interface BackendListenDeps {
  app: Hono;
  auth: AuthKit;
  eventHub: EventHub;
  sessionManager: SessionManager;
  projectStore: ProjectRepository;
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  orchestrator: ChatOrchestrator;
  /** Порт по умолчанию (`backendConfig.port`). */
  defaultPort: number;
  /**
   * ADR-106 Ф3: реестр подтверждений. Задан — ответ на `permission_reply`
   * принимает только **носитель покрывающего гранта** (не «кто видит сессию»).
   * Не задан — поведение прежнее (слой Authority выключен/в shadow).
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * ADR-094: реестр метрик (задан только при `metrics.enabled`). WS-апгрейд не
   * проходит через Hono-middleware — активные соединения учитываются здесь.
   */
  metrics?: MetricsRegistry;
  /**
   * Шов **ACL моделей** (`ModelConfig.access`) — тот же объект, что у
   * HTTP-фабрик и движка (`ModelAccessGate` из `deps.ts`).
   *
   * Зачем WS проверяет сам: кадр `send_message` минует HTTP-приём промпта, и
   * без проверки ограничение обходилось бы одним кадром (сообщение ставилось бы
   * в очередь, а отказ приходил бы только с хода). Отказ — `MODEL_FORBIDDEN`
   * **до** постановки в очередь; принципал тот же (владелец сессии). Не задан —
   * проверки нет.
   */
  modelAccess?: ModelAccessGate;
}

/**
 * Создать функцию `listen` хэндла приложения.
 *
 * Поднять HTTP-сервер с WebSocket /ws/events на указанном порту
 * (порт 0 → эфемерный). Возвращает фактический порт.
 */
export function createBackendListen(deps: BackendListenDeps) {
  const { app, auth, eventHub, sessionManager, projectStore, eventBus, queueManager, processMessage, orchestrator } = deps;

  return async function listen(port: number = deps.defaultPort, host: string = '0.0.0.0') {
    // Создаем HTTP сервер с WebSocket
    const server = createServer(async (req, res) => {
      try {
        // Сигнал отключения клиента для `c.req.raw.signal`: Node сообщает о
        // закрытии соединения событием `close` ответа (в т.ч. по таймауту
        // клиента). Без него хендлеры долгоживущих потоков (терминал, SSE) не
        // узнают об уходе клиента и не снимают подписки — `attached_clients`
        // растёт, idle-reaper не срабатывает. Контракт — core
        // `server/app/http-server.ts` (та же логика в standalone).
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) abort.abort();
        });
        const webReq = toWebRequest(req, abort.signal);
        const response = await app.fetch(webReq, {});
        if (!response) {
          res.writeHead(500);
          res.end();
          return;
        }
        const headers = Object.fromEntries(response.headers.entries());
        res.writeHead(response.status, headers);
        // SSE/долгоживущие стримы: при chunked-кодировании Node не сбрасывает
        // заголовки в сокет до первого write()/end(). Для пустого начала стрима
        // (SSE до первого события/keepalive) клиент иначе не получит заголовки
        // вовсе — сбрасываем head принудительно.
        res.flushHeaders();
        if (response.body) {
          // Прокачка — общая с standalone: при обрыве клиента читатель
          // **отменяется** (`reader.cancel()`), иначе цикл `read()` висит вечно
          // и подписка хендлера остаётся живой.
          pumpBody(response.body.getReader(), res);
        } else {
          res.end();
        }
      } catch {
        // После аборта клиента ответ уже может быть частично отправлен —
        // повторный `writeHead` дал бы `ERR_HEADERS_SENT` в обработчике.
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });

    // WebSocket /ws/chat
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', async (request, socket, head) => {
      const url = new URL(request.url || '', `http://${request.headers.host}`);

      // Глобальный event-хаб для всех сессий пользователя
      if (url.pathname === '/ws/events') {
        const user = await auth.getCurrentUser(reqAdapter(request)).catch(() => null);
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        // ADR-052 (этап IV) / ADR-089: тот же watch-all, что у SSE. В WS-апгрейде
        // Hono-контекста нет, поэтому service-key распознаётся по синтетическому
        // id `service:<keyId>` (его ставит резолвер `getCurrentUser`); ADMIN/LEAD —
        // сквозной обзор. Обычный USER получает только свои сессии.
        //
        // Инстансный канал (`INSTANCE_EVENT_CHANNEL`) на `allSessions` не завязан:
        // обычного клиента на него подписывает `EventHub` с фильтром
        // «пользовательских» типов (`events/instance-events.ts`).
        const allSessions =
          user.id.startsWith('service:') || auth.hasRole({ get: () => user }, 'ADMIN', 'LEAD');

        // B1: долгоживущий канал переаутентифицируется на такте клиента (`ping`
        // раз в 30 с): cookie пришла на upgrade, повторный `getCurrentUser`
        // читает её и **текущий** TTL (`getSessionMaxAgeMinutes`) — сокращение
        // TTL в админке действует и на уже открытые каналы.
        const sessionCookieHeader = request.headers.cookie;
        const sessionBound = hasSessionCookie(sessionCookieHeader);
        const sessionAuthContext = sessionCookieAdapter(sessionCookieHeader);

        wss.handleUpgrade(request, socket, head, (ws) => {
          const clientId = `ws-events-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

          // ADR-118 §8: гейт минимальной версии клиента (fail-closed) —
          // клиент обязан заявить модель сообщений (`messageModel=2`), иначе
          // соединение не устанавливается.
          if (!isSupportedMessageModelParam(url.searchParams.get(MESSAGE_MODEL_QUERY_PARAM))) {
            try {
              ws.close(MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE, MESSAGE_MODEL_UNSUPPORTED_REASON);
            } catch {
              // ignore
            }
            return;
          }

          // ADR-118 §6: догон — клиент передаёт номер последнего виденного
          // события (`since`).
          const sinceSeq = parseSinceParam(url.searchParams.get('since'));

          // ADR-094: активное WS-соединение — в streams_active (не в гистограмме).
          const streams = deps.metrics?.gauge(
            'synth_http_streams_active',
            'Number of active long-lived streams (SSE/WebSocket).',
          );
          streams?.inc();
          let streamReleased = false;
          const releaseStream = (): void => {
            if (streamReleased) return;
            streamReleased = true;
            streams?.dec();
          };

          /**
           * ADR-118 §6: порядок «сначала журнал, потом живое». Пока идёт
           * воспроизведение журнала, живые события копятся в буфере; уже
           * отправленные номера (`sentSeq`) отсекают дубли.
           */
          let replaying = sinceSeq !== null;
          const pending: BusEvent[] = [];
          const sentSeq = new Map<string, number>();

          /** Отправить событие, если оно ещё не было отправлено (дедуп по `eventSeq`). */
          const writeEvent = (event: BusEvent): void => {
            const seq = event.eventSeq;
            if (typeof seq === 'number') {
              const last = sentSeq.get(event.sessionId) ?? 0;
              if (seq <= last) return;
              sentSeq.set(event.sessionId, seq);
            }
            try {
              if (ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify(event));
              }
            } catch {
              // ignore send errors
            }
          };

          const client: EventClient = {
            userId: user.id,
            username: user.username,
            allSessions,
            ...(groupsOf(user) ? { groups: groupsOf(user) } : {}),
            send(event) {
              if (replaying) {
                pending.push(event);
                return;
              }
              writeEvent(event);
            },
          };

          eventHub.registerClient(client).then(() => {
            console.log(`[WS /ws/events] Connected: client=${clientId} user=${user.username}`);
            ws.send(JSON.stringify({
              type: 'connected',
              client_id: clientId,
            }));
            // ADR-118 §6: догон — журнал строго после `since`, затем живые
            // события (буфер), без разрыва и без дублей.
            if (sinceSeq !== null) {
              for (const event of eventHub.replayForClient(client, sinceSeq)) writeEvent(event);
            }
            replaying = false;
            for (const event of pending) writeEvent(event);
            pending.length = 0;
          }).catch(() => {
            ws.send(JSON.stringify({
              type: 'error',
              data: { error: 'Failed to register client' },
              timestamp: nowISO(),
            }));
          });

          /**
           * ADR-089 (P0): сессия, доступная текущему клиенту, либо `null`.
           * Единое правило видимости (`isSessionVisible`) — владелец/участник
           * проекта; ADMIN/LEAD и service-key (allSessions) видят всё.
           * Недоступная чужая сессия неотличима от несуществующей.
           */
          const loadVisibleSession = async (sid: string) => {
            // ADR-148: видимости и проверкам ниже нужны только атрибуты записи
            // (`ownerId`/`userId`/`projectId`) и тип сессии — метаданные без истории.
            const session = await sessionManager.getSessionMeta(sid);
            if (!session) return null;
            const visible = await isSessionVisible(session, projectStore, {
              userId: user.id,
              elevated: allSessions,
            });
            return visible ? session : null;
          };

          /** Обработчик кадра (тело прежнее): после переаутентификации (B1). */
          const handleFrame = (raw: RawData): void => {
            try {
              const msg = JSON.parse(raw.toString());
              if (msg.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong' }));
              } else if (msg.type === 'send_message') {
                const sid = msg.session_id;
                if (!sid || !msg.content?.trim()) return;

                const streamId = msg.stream_id || generateStreamId();

                // ADR-104: режим отправки. `steer` — вмешательство в активный
                // ход, `interrupt` — прерывание текущей генерации (ход при этом
                // НЕ завершается).
                const mode = isSteerMode(msg.mode) ? msg.mode : DEFAULT_STEER_MODE;
                // Для `steer`/`interrupt` подтверждение уходит после приёма
                // сообщения (иначе «queued» означало бы принятое, но отброшенное).
                const steerMode = mode !== 'queue';

                (async () => {
                  const session = await loadVisibleSession(sid);
                  if (!session) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: { error: 'Session not found' },
                      timestamp: nowISO(),
                    }));
                    return;
                  }

                  // Решение владельца: пользовательский ввод в дочернюю сессию
                  // саб-агента запрещён (UI + ядро). Этот WS-путь минует HTTP-роут
                  // промпта, поэтому проверка обязана быть и здесь — иначе
                  // запрет обходится managed-транспортом.
                  if (isSubagentChildSession(session)) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        // WS-кадр — без Hono-контекста: локаль по умолчанию.
                        error: t('errors.chat.subagentInputBlocked'),
                        code: SUBAGENT_INPUT_BLOCKED_CODE,
                      },
                      timestamp: nowISO(),
                    }));
                    return;
                  }

                  // ACL модели (`ModelConfig.access`): кадр `send_message` минует
                  // HTTP-приём промпта, поэтому проверка — здесь, **до** постановки в
                  // очередь. Принципал тот же, что у HTTP и движка (владелец сессии;
                  // снимок запроса применяется, только если это он самый), код отказа
                  // тот же — иначе ограничение обходилось бы одним WS-кадром.
                  if (deps.modelAccess) {
                    const forbidden = await findForbiddenModelAccess({
                      gate: deps.modelAccess,
                      session,
                      snapshot: {
                        userId: user.id,
                        roles: user.roles ?? [],
                        groups: user.groups ?? [],
                      },
                      pairs: [{
                        provider: msg.provider || session.settings.provider,
                        model: msg.model || session.settings.model,
                      }],
                    });
                    if (forbidden) {
                      ws.send(JSON.stringify({
                        type: 'error',
                        session_id: sid,
                        data: {
                          error: t('errors.chat.modelForbidden', {
                            provider: forbidden.provider ?? '',
                            model: forbidden.model ?? '',
                          }),
                          code: 'MODEL_FORBIDDEN',
                          details: forbidden,
                        },
                        timestamp: nowISO(),
                      }));
                      return;
                    }
                  }

                  if (!steerMode) {
                    ws.send(JSON.stringify({
                      type: 'queued',
                      session_id: sid,
                      stream_id: streamId,
                      mode,
                      // ADR-104 (этап 3): единый контракт режима — клиенту
                      // видно, какой режим применён и применился ли он.
                      mode_applied: true,
                      timestamp: nowISO(),
                    }));
                  }

                  const message: import('@itphx/synth-shared').Message = {
                    id: streamId,
                    role: MessageRole.USER,
                    seq: session.messages.length + 1,
                    origin: 'local',
                    parts: [{ id: generateStreamId(), type: 'text' as const, data: msg.content.trim() }],
                    content: msg.content.trim(),
                    createdAt: nowISO(),
                    disabled: false,
                    pinned: false,
                    hidden: false,
                    author: user.username,
                    agentRole: msg.agent_role || session.settings.agentRole,
                    provider: msg.provider || session.settings.provider,
                    model: msg.model || session.settings.model,
                    metadata: { stream_id: streamId },
                  };

                  // ADR-106 Ф4: принципал ввода фиксируется **при приёме ввода**
                  // (постановка в очередь) — не пересчитывается при исполнении.
                  // service-key (`service:<keyId>`) — отдельный вид принципала.
                  const turnPrincipal = resolveUserPrincipal(user.id);

                  // ADR-104: `steer` — вмешательство в активный ход, `interrupt` —
                  // прерывание текущей генерации (ход НЕ завершается). Если хода
                  // нет — обычная очередь (сообщение начнёт новый ход).
                  if (steerMode && (session.status?.blocked || queueManager.isRunning(sid))) {
                    const interruptMode = mode === 'interrupt';
                    const steerResult = await enqueueSteerMessage(
                      sessionManager, eventBus, sid, message, MAX_STEER_INJECTIONS_PER_TURN,
                      (msgSid, steerMsg) => orchestrator.obfuscateUserMessageForHistory(msgSid, steerMsg),
                      // ADR-106 Ф4: принципал ввода; инъекция не создаёт новый
                      // ход (ADR-104) — принципал текущего хода не меняется.
                      {
                        interrupt: interruptMode,
                        ...(turnPrincipal ? { principal: turnPrincipal } : {}),
                      },
                    );
                    if (!steerResult.accepted) {
                      ws.send(JSON.stringify({
                        type: 'error',
                        session_id: sid,
                        data: {
                          error: t('errors.chat.steerLimitExceeded', { max: MAX_STEER_INJECTIONS_PER_TURN }),
                          code: STEERING_ERROR_CODES.limitExceeded,
                        },
                        timestamp: nowISO(),
                      }));
                      return;
                    }
                    if (interruptMode) {
                      // Прерываем текущую генерацию (ход продолжается) — сообщение
                      // уже в очереди инъекций, поэтому инъекция гарантированно
                      // попадёт в ход на ближайшей границе шага.
                      const liveStreamId = session.currentStream?.streamId;
                      if (liveStreamId) orchestrator.interrupt(liveStreamId);
                    }
                    ws.send(JSON.stringify({
                      type: 'queued',
                      session_id: sid,
                      stream_id: streamId,
                      mode,
                      // ADR-104 (этап 3): локальная сторона применила режим сама.
                      mode_applied: true,
                      timestamp: nowISO(),
                    }));
                    return;
                  }

                  const result = await enqueueUserMessage(
                    sessionManager, eventBus, sid, message, queueManager, processMessage,
                    (msgSid, msg) => orchestrator.obfuscateUserMessageForHistory(msgSid, msg),
                    turnPrincipal ? { principal: turnPrincipal } : undefined,
                  );

                  if (!result) {
                    ws.send(JSON.stringify({
                      type: 'queue.stalled',
                      session_id: sid,
                      data: { pending_count: session.pendingMessages.length },
                      timestamp: nowISO(),
                    }));
                  }
                })().catch(() => {});
              } else if (msg.type === 'cancel') {
                const sid = msg.session_id;
                if (!sid) return;

                (async () => {
                  const session = await loadVisibleSession(sid);
                  if (session?.currentStream) {
                    orchestrator.cancel(session.currentStream.streamId);
                  }
                })().catch(() => {});
              } else if (msg.type === 'permission_reply') {
                const sid = msg.session_id;
                const approvalId = msg.approval_id;
                if (!sid || !approvalId) return;

                // Новый формат: { action: 'allow'|'deny', once?: boolean }.
                // Старый формат { approved: boolean } остаётся совместимым.
                const action = msg.action === 'allow' || msg.action === 'deny' ? msg.action : undefined;
                const approved = action !== undefined ? action === 'allow' : msg.approved === true;
                const once = typeof msg.once === 'boolean' ? msg.once : undefined;
                // ADR-106 Ф0: аддитивные поля `principal`/`turn_id`.
                const principal = parsePermissionPrincipal(msg.principal);
                const turnId = typeof msg.turn_id === 'string' && msg.turn_id.trim() !== '' ? msg.turn_id : undefined;

                (async () => {
                  // ADR-089 (P0): подтверждать права можно только в своей сессии.
                  const session = await loadVisibleSession(sid);
                  if (!session) return;

                  // ADR-106 Ф3: ответ принимает только **носитель покрывающего
                  // гранта**, а не «кто видит сессию» (дыра «`VIEWER`
                  // подтверждает мутирующий тул»). Реестр не задан — слой
                  // Authority выключен/в shadow, поведение прежнее.
                  const registry = deps.approvalRegistry;
                  if (!registry) {
                    eventBus.publish(sid, 'permission.replied', {
                      approval_id: approvalId,
                      session_id: sid,
                      approved,
                      ...(action ? { action } : {}),
                      ...(once !== undefined ? { once } : {}),
                      ...(principal ? { principal } : {}),
                      ...(turnId ? { turn_id: turnId } : {}),
                    });
                    return;
                  }

                  // Принципал-отвечающий — **аутентифицированный** (клиенту не
                  // доверяем): подтверждать может только носитель гранта.
                  const responder: AuthorityPrincipal = {
                    kind: 'user',
                    id: user.id,
                    roles: user.roles ?? [],
                    // ADR-140 Ф2: группы аутентифицированного пользователя
                    // (снимок claim'а IdP); нет — групп нет (fail-closed).
                    groups: user.groups ?? [],
                  };
                  const claim = await registry.claim(approvalId, sid, responder, {
                    ...(turnId ? { turnId } : {}),
                    ...(typeof msg.digest === 'string' && msg.digest !== '' ? { digest: msg.digest } : {}),
                  });
                  if (!claim.ok) {
                    // Отказ: подтверждение не принимается (нет гранта / повторный
                    // ответ / чужой ход) — действие не выполняется.
                    eventBus.publish(sid, 'permission.replied', {
                      approval_id: approvalId,
                      session_id: sid,
                      approved: false,
                      action: 'deny',
                      reason: claim.reason,
                    });
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        error: t('errors.chat.approvalDenied', { reason: claim.reason }),
                        code: 'APPROVAL_DENIED',
                      },
                      timestamp: nowISO(),
                    }));
                    return;
                  }
                  eventBus.publish(sid, 'permission.replied', {
                    approval_id: approvalId,
                    session_id: sid,
                    approved,
                    ...(action ? { action } : {}),
                    ...(once !== undefined ? { once } : {}),
                    // Привязка — из реестра (серверный источник истины).
                    principal: responder,
                    turn_id: claim.binding?.turnId,
                    digest: claim.binding?.digest,
                  });
                })().catch(() => {});
              } else if (msg.type === 'permission_hold') {
                const sid = msg.session_id;
                const approvalId = msg.approval_id;
                if (!sid || !approvalId) return;

                (async () => {
                  // «Остановить таймер»: publish permission.hold — оркестратор снимает
                  // авто-отклонение по таймауту, запрос ждёт ответа пользователя.
                  // ADR-089 (P0): только для своей сессии.
                  const session = await loadVisibleSession(sid);
                  if (!session) return;
                  eventBus.publish(sid, 'permission.hold', {
                    approval_id: approvalId,
                    session_id: sid,
                  });
                })().catch(() => {});
              }
            } catch {
              // ignore parse errors
            }
          };

          /**
           * B1: перед обработкой кадра — переаутентификация. Истёкшая сессия:
           * кадр не обрабатывается вообще (`send_message`/`permission_reply` не
           * должны исполняться), канал закрывается `4401` (подписки снимает
           * обработчик `close`).
           */
          const guardFrame = async (raw: RawData): Promise<void> => {
            if (
              sessionBound
              && (await auth.getCurrentUser(sessionAuthContext).catch(() => null)) === null
            ) {
              try {
                ws.close(SESSION_EXPIRED_CLOSE_CODE, SESSION_EXPIRED_CLOSE_REASON);
              } catch { /* уже закрыт */ }
              return;
            }
            handleFrame(raw);
          };

          ws.on('message', (raw) => {
            void guardFrame(raw);
          });

          ws.on('close', () => {
            console.log(`[WS /ws/events] Disconnected: client=${clientId}`);
            releaseStream();
            eventHub.unregisterClient(client);
          });

          ws.on('error', () => {
            releaseStream();
            eventHub.unregisterClient(client);
          });
        });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;

    return { server, wss, port: actualPort };
  };
}
