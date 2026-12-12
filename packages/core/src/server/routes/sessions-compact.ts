/**
 * HTTP-контур сжатия контекста сессии — `POST /:id/summarize` (ручная
 * суммаризация/компактизация через очередь) и `POST /:id/context/compact`
 * (ручное сжатие контекста без сообщения и без хода).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S7). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды (`400 INVALID_REQUEST`/`VALIDATION_ERROR`, `404 NOT_FOUND`,
 *   `429 BUDGET_EXHAUSTED`/`QUEUE_FULL`, `500 INTERNAL_ERROR`, `502
 *   REMOTE_UNAVAILABLE`), формы ответов (`{status:'enqueued', stream_id}`,
 *   `{compressed, before_tokens?, after_tokens?, reason?}`) и гибридные ветки —
 *   дословно прежние;
 * - **суммаризация** кладёт в очередь служебное сообщение
 *   (`metadata.type:'summarization_request'`, `reason:'manual'`, профиль `mode`)
 *   через общий funnel `enqueueUserMessage` с принципалом инициатора (ADR-106 Ф4)
 *   и снимком групп (ADR-140 Ф2); шаг сжатия в ленте, `discard` у
 *   `step.finished` и обработка `finish_reason: length` живут в движке
 *   (`handleSummarization`) и не менялись — роут лишь ставит запрос;
 * - ADR-157: оба пути спрашивают **тот же** шов бюджета, что и `POST /:id/prompt`
 *   (`budgetAdmission`), — отказ по hard-лимиту приходит до траты токенов
 *   (`429 BUDGET_EXHAUSTED` с плоскими `details`);
 * - **компактизация** сообщения не отправляет и хода не начинает: работает
 *   поверх того же `forceCompression`, что overflow-восстановление
 *   (`orchestrator.compactSessionContext`), — второго пути сжатия нет; ошибки
 *   сжатия — не 500, а штатная форма `{compressed:false, reason}`;
 * - доступ решает существующий prefix-guard сессий
 *   (`server/session-access-guard.ts`: мутация — владелец/участник с правом
 *   редактирования/`ADMIN`/`LEAD`); проверок доступа в обработчиках нет
 *   (инвариант 16).
 *
 * Зависимости переданы явным объектом (`SessionCompactRoutesDeps`) — только то,
 * что нужно группе: auth-middleware и сборка цепочки middleware (scope-гейт
 * service-key), гибридный форвард (общий шов) и геттер клиента (у
 * `POST /:id/summarize` свой провод — профиль сжатия уезжает аргументом),
 * менеджер сессий, шина событий, очередь и оркестратор, оптимизатор контекста,
 * шов бюджета, тексты группы и резолверы автора/пользователя/групп.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  MessageRole,
  generateStreamId,
  nowISO,
} from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';
import type {
  ChatOrchestrator,
  ContextOptimizer,
  QueueProcessorManager,
} from '../../index.js';
import { enqueueUserMessage } from '../../index.js';
import type { CompressionMode } from '../../engine/context/optimizer.js';
import { resolveUserPrincipal } from '../../engine/authority/principal.js';
// ADR-157: отказ приёма по hard-бюджету (`429 BUDGET_EXHAUSTED`).
import { BudgetExhaustedError } from '../../budgets/types.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { RemoteBackendClient } from '../../remote/client.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс).
import { isRemoteRef, remoteErrorToHttp, toLocalId } from '../../remote/aggregate.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/** Тексты ответов группы сжатия контекста (i18n инстанса, `SessionRouteMessages`). */
export interface SessionCompactRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура сжатия контекста (узкий интерфейс группы роутов). */
export interface SessionCompactRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /**
   * Сборка цепочки middleware в один (`auth → scope → handler`): Hono не
   * принимает spread массива middleware в `app.post` (перегрузки — фиксированные
   * кортежи). Функция — из фабрики сессий, чтобы семантика короткого замыкания
   * осталась одна.
   */
  chainMiddleware: (middlewares: Middleware[]) => Middleware;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  /** Оркестратор: `compactSessionContext` (ручное сжатие — тот же `forceCompression`). */
  orchestrator: ChatOrchestrator;
  /** Тексты ответов (i18n инстанса) — только ключ группы. */
  messages: SessionCompactRouteMessages;
  /**
   * ADR-119: оптимизатор контекста. Не задан — `summarize` отвечает
   * `500 INTERNAL_ERROR` (подсистема сжатия не подключена).
   */
  contextOptimizer?: ContextOptimizer;
  /**
   * ADR-157: проверка hard-бюджета на приёме (тот же шов, что у
   * `POST /:id/prompt`). Не задана — проверки нет (поведение прежних версий).
   */
  budgetAdmission?: (sessionId: string, message?: Message) => Promise<Error | null>;
  /** author служебного сообщения суммаризации. Core — `local`; backend — username. */
  resolveAuthor: (c: Context) => string | Promise<string>;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /**
   * ADR-140 Ф2: группы пользователя запроса (снимок claim'а IdP) — кладутся в
   * принципал инициатора хода. Не заданы — групп нет (fail-closed).
   */
  resolveUserGroups: (c: Context) => readonly string[] | undefined;
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend — **свой провод у
   * `summarize`** (профиль сжатия уезжает аргументом). Не передан (managed) —
   * `remote:`-ветка выключена; передан, но вернул `null` —
   * `502 REMOTE_UNAVAILABLE`.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/**
 * API сжатия контекста сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionCompactRoutes(deps: SessionCompactRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    processMessage,
    messages,
    orchestrator,
    resolveAuthor,
    resolveUserId,
    resolveUserGroups,
  } = deps;
  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;

  app.post('/:id/summarize', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    // ADR-119: профиль сжатия (`summarization` — итоги беседы, `compaction` —
    // рабочее состояние по коду/проекту). Тело или query; по умолчанию —
    // `summarization` (значение по умолчанию).
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawMode = typeof body.mode === 'string' && body.mode !== ''
      ? body.mode
      : (c.req.query('mode') ?? '');
    let mode: CompressionMode = 'summarization';
    if (rawMode !== '') {
      if (rawMode !== 'summarization' && rawMode !== 'compaction') {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'mode должен быть "summarization" или "compaction"' } }, 400);
      }
      mode = rawMode;
    }
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const result = await remoteClient.summarizeSession(toLocalId(id), mode);
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (!deps.contextOptimizer) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Context optimizer not configured' } }, 500);
    }
    if (!session.settings.provider || !session.settings.model) {
      return c.json({ error: { code: 'INVALID_REQUEST', message: 'No provider/model configured for session' } }, 400);
    }
    // Профиль задан явно — проверка по нему, а не по эффективному режиму
    // сессии: ручной запуск работает независимо от авто-стратегии (ADR-119).
    const canCompress = typeof deps.contextOptimizer.canCompress === 'function'
      ? deps.contextOptimizer.canCompress(session, mode)
      : deps.contextOptimizer.canSummarize(session);
    if (!canCompress) {
      return c.json({ error: { code: 'INVALID_REQUEST', message: 'No messages to compress (need at least one full turn before the tail)' } }, 400);
    }

    const streamId = generateStreamId();
    const sysMsg: Message = {
      id: streamId,
      role: MessageRole.SYSTEM,
      seq: 0,
      origin: 'local',
      parts: [{ id: generateStreamId(), type: 'text', data: '' }],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: await resolveAuthor(c),
      metadata: { type: 'summarization_request', reason: 'manual', mode, stream_id: streamId },
    };

    // ADR-106 Ф4: принципал инициатора (ручная суммаризация — ввод от
    // пользователя, а не системный ход).
    // ADR-140 Ф2: снимок групп пользователя — вместе с принципалом.
    const summarizerPrincipal = resolveUserPrincipal(await resolveUserId(c), [], resolveUserGroups(c));
    let result: Awaited<ReturnType<typeof enqueueUserMessage>>;
    try {
      result = await enqueueUserMessage(
        sessionManager, eventBus, session.id, sysMsg, queueManager, processMessage,
        undefined,
        {
          ...(summarizerPrincipal ? { principal: summarizerPrincipal } : {}),
          // ADR-157: ручная суммаризация — **LLM-ход** (движок зовёт модель через
          // `handleSummarization`), поэтому приём спрашивает тот же шов бюджета,
          // что и `POST /:id/prompt` (дефект аудита 0.14.0: суммаризация жгла
          // токены при исчерпанном hard-лимите). Отказ — до постановки в очередь.
          ...(deps.budgetAdmission
            ? { admission: (sid: string, msg: Message) => deps.budgetAdmission!(sid, msg) }
            : {}),
        },
      );
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return c.json({
          error: { code: err.code, message: err.message, details: err.details },
        }, 429);
      }
      throw err;
    }
    if (!result) {
      return c.json({ error: { code: 'QUEUE_FULL', message: 'Queue is full' } }, 429);
    }
    return c.json({ status: 'enqueued', stream_id: streamId });
  });

  // POST /api/v2/sessions/:id/context/compact — ручная компактизация контекста.
  //
  // Служебная операция обслуживания («Сжать контекст» в плашке заполнения):
  // **сообщение не отправляется** и ход не начинается — в отличие от
  // `POST /:id/summarize` (там в очередь кладётся служебный запрос). Работа
  // идёт поверх того же `forceCompression`, что у overflow-восстановления
  // (`orchestrator.compactSessionContext`), — второго пути сжатия нет.
  //
  // Доступ — prefix-guard `/:id` (мутация: владелец/участник с правом
  // редактирования/ADMIN/LEAD). Ошибки сжатия — не 500: штатный ответ
  // `{compressed: false, reason}` (нечего сжимать, режим выключен, провайдер
  // недоступен).
  app.post('/:id/context/compact', deps.chainMiddleware([deps.requireAuth, deps.scope('sessions:prompt')]), async (c) => {
    const id = c.req.param('id');
    // Гибрид: сжатие выполняет сторона сессии (у неё история и провайдер).
    // Контракт ответа — тот же (`{compressed, before_tokens?, after_tokens?,
    // reason?}`): роут есть только в новом ядре, старое ответит 404 —
    // ошибка удалённой стороны отдаётся как есть (`mapRemoteError`).
    const forwarded = await deps.forwardRemoteSession(
      c, id,
      (client, localId) => client.request<unknown>(
        'POST',
        `/api/v2/sessions/${encodeURIComponent(localId)}/context/compact`,
      ),
    );
    if (forwarded) return forwarded;

    // ADR-157: ручная компактизация — тоже **LLM-ход** (`forceCompression`
    // зовёт модель), хотя сообщения в очередь не кладёт. Значит, шов бюджета
    // спрашивается здесь — до вызова сжатия: при исчерпанном hard-лимите
    // токены не тратятся, ответ — `429 BUDGET_EXHAUSTED` с плоскими `details`
    // (тот же отказ, что у `POST /:id/prompt`/`/:id/summarize`).
    if (deps.budgetAdmission) {
      const rejection = await deps.budgetAdmission(id);
      if (rejection) {
        const exhausted = rejection instanceof BudgetExhaustedError ? rejection : null;
        return c.json({
          error: {
            code: exhausted?.code ?? 'BUDGET_EXHAUSTED',
            message: rejection.message,
            ...(exhausted ? { details: exhausted.details } : {}),
          },
        }, 429);
      }
    }

    if (typeof orchestrator.compactSessionContext !== 'function') {
      // Минимальный оркестратор (тесты/иная сборка) — сервис сжатия недоступен,
      // но это не ошибка клиента: отвечаем штатной формой.
      return c.json({ compressed: false, reason: 'unavailable' });
    }

    const result = await orchestrator.compactSessionContext(id);
    return c.json(result);
  });

  return app;
}
