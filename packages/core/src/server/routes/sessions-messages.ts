/**
 * HTTP-контур истории сообщений сессии и durable-меток просмотра —
 * `GET /:id/messages`, `GET /:id/messages/:messageId`, `POST /:id/clear`
 * (история) и `POST /:id/view`, `POST /:id/dismiss-error` (view-state).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S9). Под-фабрики **монтируются внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на местах вырезанных блоков, поэтому:
 * - пути, коды (`400 VALIDATION_ERROR`, `404 NOT_FOUND`/`MESSAGE_NOT_FOUND`,
 *   `502 REMOTE_UNAVAILABLE`), DTO и гибридные ветки — дословно прежние;
 * - **пагинация истории** (ADR-118 §4 / ADR-148 этап 2): `limit` (по умолчанию
 *   200, максимум 500) и непрозрачный курсор `before`; страница берётся
 *   **операцией порта** (`getMessagesPage` — метаданные + страница из таблицы в
 *   PostgreSQL либо фоллбек на доменную нарезку `selectMessagePage`), а не
 *   нарезкой полного документа;
 * - ремонт незафинализированного шага (`isStaleStreamingDraft`) остаётся
 *   **узким**: полный документ читается только когда черновик реально попал в
 *   отдаваемую страницу и активного стрима нет;
 * - **view-state-метки** (`POST /:id/view`, `POST /:id/dismiss-error`) пишутся
 *   точечной мутацией меты `touchUpdatedAt:false` — служебная отметка чтения не
 *   двигает `updated_at` (PROP-154 Ф1) и разрешена в архивной сессии (whitelist
 *   `allowArchivedWrite` в `server/session-access-guard.ts`);
 * - публикации дословные (инвариант 27): `session.messages.cleared` +
 *   `queue.state` после очистки истории, `message.deleted` при откате контекста
 *   терминала (в приёме промпта), `session.updated` — сводкой без истории
 *   (`publishSessionSummary`).
 *
 * Почему **две** под-фабрики в одном модуле: между блоками истории и
 * view-state в `sessions.ts` стоит `POST /:id/abort` (свой шаг волны). Одна
 * фабрика, смонтированная в одном месте, сдвинула бы порядок регистрации
 * роутов; два монтирования (`createSessionMessagesRoutes` — на месте блоков
 * истории, `createSessionViewStateRoutes` — на месте отметок просмотра)
 * сохраняют его дословно и не регистрируют ни один путь дважды.
 *
 * Зависимости переданы явными объектами (`SessionMessagesRoutesDeps`,
 * `SessionViewStateRoutesDeps`) — только то, что нужно группе: auth-middleware
 * и scope-гейт service-key, гибридный форвард и геттер клиента (у списка и
 * `view` свои ответы), менеджер сессий, шина событий, реестр агентов (сводка),
 * тексты группы, право раскрытия секретов (`resolveCanRevealSecrets` — правило
 * одно на чтение сессии и историю) и оптимизатор контекста (`context_usage`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { MessageRole } from '@itphx/synth-shared';
import type { Message, Session } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { RemoteBackendClient } from '../../remote/client.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс).
import { isRemoteRef, remoteErrorToHttp, toLocalId, toRemote, toRemoteRef } from '../../remote/aggregate.js';
// Общие помощники постраничной выдачи (`limit`/`offset`/`next_offset`).
import { parseBoundedInt } from '../pagination.js';
import type { SerializeSessionOptions } from '../serialize.js';
import { serializeMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
// `queue.state` после очистки истории (счётчики очереди изменились).
import { publishQueueState } from '../../queue/processor.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до отдачи истории.
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';
// ADR-148 этап 2: доменная нарезка страницы истории (фоллбек порта).
import { selectMessagePage } from '../../sessions/message-page.js';
// Гибридный merge списков: нарезка страницы после merge.
import { sliceRemoteMessages } from './hybrid-list.js';
// Ключ исхода последнего хода (`"<outcome>|<at>"`) — идентичность view-state-метки.
import { lastTurnKeyOf } from '../../engine/orchestrator/last-turn.js';
// Инвариант 27: сводка публикуется одним швом (`session.updated` без истории).
import { publishSessionSummary } from '../../sessions/session-events.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Размер страницы истории сообщений по умолчанию и максимум
 * (`GET /api/v2/sessions/:id/messages`). Переехали вместе с роутом.
 */
export const DEFAULT_MESSAGES_LIMIT = 200;
export const MAX_MESSAGES_LIMIT = 500;

/**
 * Незафинализированный черновик шага в истории (ADR-118 §5): assistant-сообщение
 * осталось в статусе `streaming` (или с `metadata.streaming`), хотя активного
 * стрима нет. UI принимает такое сообщение за живой ход — индикатор «идёт»,
 * «Стоп», запись «прилипает» к концу ленты.
 *
 * Используется **узким** путём ремонта в `GET /:id/messages` (ADR-148 этап 2):
 * ремонт правит историю и требует полного документа, поэтому выполняется только
 * когда черновик реально попал в отдаваемую страницу — нет черновика, нет и
 * полной загрузки.
 */
function isStaleStreamingDraft(m: Message): boolean {
  return m.role === MessageRole.ASSISTANT
    && (m.status === 'streaming' || m.metadata?.streaming === true);
}

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/** Тексты ответов группы истории сообщений (i18n инстанса, `SessionRouteMessages`). */
export interface SessionMessagesRouteMessages {
  sessionNotFound: (c: Context) => string;
  /** `GET /:id/messages/:messageId` — сообщения с таким id в сессии нет (404). */
  messageNotFound: (c: Context) => string;
}

/** Зависимости контура истории сообщений (узкий интерфейс группы). */
export interface SessionMessagesRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /**
   * Реестр агентов для сводки сессии (`context_usage`) в ответе очистки
   * истории. Не задан — сводка без вклада агентов (прежний дефолт).
   */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionMessagesRouteMessages;
  /**
   * ADR-036: право раскрытия **значений** секретов в истории — одно правило на
   * чтение сессии и на историю (`resolveCanRevealSecrets` фабрики сессий).
   */
  resolveCanRevealSecrets: (
    c: Context,
    session: Pick<Session, 'ownerId' | 'userId'>,
  ) => Promise<boolean>;
  /**
   * ADR-119: оптимизатор контекста — `context_usage` (занятость контекста
   * «прямо сейчас») в ответе очистки истории.
   */
  contextOptimizer?: SerializeSessionOptions['contextOptimizer'];
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend. Списку истории нужен
   * свой провод (`getSessionMessages` + локальная нарезка) — поэтому клиент, а
   * не общий форвард. Не передан (managed) — ветка выключена.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/** Тексты ответов группы view-state-меток (i18n инстанса, `SessionRouteMessages`). */
export interface SessionViewStateRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура durable-меток просмотра (узкий интерфейс группы). */
export interface SessionViewStateRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — у `dismiss-error` свой путь. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /** Реестр агентов для сводки (`publishSessionSummary`). */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  /** Тексты ответов (i18n инстанса) — только ключ группы. */
  messages: SessionViewStateRouteMessages;
  /**
   * Гибрид (ADR-042): у `remote:`-сессии локальной записи метки нет — `/view`
   * отвечает 404 без обращения к клиенту, поэтому нужен только признак
   * «гибридные ветки включены» (геттер передан).
   */
  hasRemoteGetter: boolean;
}

/**
 * API истории сообщений сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionMessagesRoutes(deps: SessionMessagesRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages, agentRegistry, resolveCanRevealSecrets } = deps;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;
  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;

  app.get('/:id/messages', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Пагинация истории: `limit` (по умолчанию 200, максимум 500) и `before` —
    // исключающий **непрозрачный** курсор из `next_before` (сообщения строго
    // старше указанного; это значение ключа, не обязательно `seq`).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_MESSAGES_LIMIT, MAX_MESSAGES_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const beforeRaw = c.req.query('before');
    let before: number | undefined;
    if (beforeRaw !== undefined && beforeRaw.trim() !== '') {
      const parsed = Number(beforeRaw);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'before должен быть целым неотрицательным числом' } }, 400);
      }
      before = parsed;
    }
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        // Параметры пагинации пробрасываются в удалённый мир. Ограничение:
        // старый удалённый сервер их игнорирует и отдаёт **всю** историю —
        // тогда нарезка по `seq`/`before`/`limit` делается локально (см.
        // `sliceRemoteMessages`), иначе клиент получил бы всю историю целиком.
        const remotePage = await remoteClient.getSessionMessages(toLocalId(id), { limit, before });
        const { page, hasMore, nextBefore } = sliceRemoteMessages(
          remotePage.messages,
          limit,
          before,
          remotePage.has_more,
          remotePage.next_before,
        );
        // session_id в ответе — ссылка на сущность: приводим к remote-ref.
        const sessionId = typeof remotePage.session_id === 'string'
          ? toRemoteRef(remotePage.session_id)
          : toRemoteRef(toLocalId(id));
        return c.json({
          messages: page,
          session_id: sessionId,
          has_more: hasMore,
          next_before: nextBefore,
        });
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 2: страница истории — операция порта (`getMessagesPage`), а не
    // нарезка полного документа: метаданные + страница прямо из таблицы
    // (PostgreSQL) либо фоллбек на прежний путь (file/memory/remote).
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const messagesDenied = checkServiceProjectProjection(c, meta.projectId);
    if (messagesDenied) return messagesDenied;
    const pageResult = await sessionManager.getMessagesPage(id, { limit, ...(before !== undefined ? { before } : {}) });
    if (!pageResult) {
      // Сессию удалили между чтениями — тот же ответ, что и выше.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    let page = pageResult;
    // История могла остаться с незафинализированным шагом (`status: 'streaming'`):
    // UI принимает такое сообщение за живой ход (индикатор «идёт», «Стоп»,
    // запись «прилипает» к концу ленты). Ремонт — только при отсутствии активного
    // стрима, идемпотентно; сбой не должен ломать чтение.
    //
    // Это **узкий** путь: ремонт правит историю и требует полного документа,
    // поэтому выполняется лишь когда черновик реально попал в отдаваемую
    // страницу (незавершённый шаг — последнее/почти последнее сообщение
    // истории, т.е. он в хвосте первой страницы). Нет черновика в странице —
    // полной загрузки не происходит вовсе.
    if (!meta.currentStream && page.messages.some(isStaleStreamingDraft)) {
      try {
        const repaired = await sessionManager.repairStaleStreamingMessages(id);
        // Ремонт вернул свежий документ — страницу берём уже из него.
        if (repaired.session) page = selectMessagePage(repaired.session.messages, limit, before);
      } catch { /* best-effort */ }
    }
    // ADR-036: тот же носитель секретов, что и в `GET /:id` — право раскрытия
    // то же (решается в одной точке — `resolveCanRevealSecrets`); метаданных
    // сессии для решения достаточно (`ownerId`/`userId`).
    const canReveal = await resolveCanRevealSecrets(c, meta);
    return c.json({
      // `index` — позиция в **полной** истории (не в странице): клиент
      // склеивает страницы по нему.
      messages: page.messages.map((m, i) => serializeMessage(m, page.startIndex + i, { redactSecrets: !canReveal })),
      session_id: meta.id,
      has_more: page.hasMore,
      next_before: page.nextBefore,
    });
  });

  // GET /:id/messages/:messageId — одно сообщение истории (целевая загрузка).
  app.get('/:id/messages/:messageId', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    const messageId = c.req.param('messageId');
    // Гибрид: сообщение ищется в истории своей сессии; его id не префиксуется.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.getSessionMessage(localId, messageId),
    );
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const messagesDenied = checkServiceProjectProjection(c, session.projectId);
    if (messagesDenied) return messagesDenied;
    const index = session.messages.findIndex((m) => m.id === messageId);
    if (index < 0) {
      return c.json(
        { error: { code: 'MESSAGE_NOT_FOUND', message: messages.messageNotFound(c) } },
        404,
      );
    }
    // ADR-036: то же право раскрытия секретов, что у списка (одна точка —
    // `resolveCanRevealSecrets`), DTO — как у элемента `GET /:id/messages`.
    const canReveal = await resolveCanRevealSecrets(c, session);
    return c.json(serializeMessage(session.messages[index]!, index, { redactSecrets: !canReveal }));
  });

  app.post('/:id/clear', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: очистка истории — операция сессии её мира; ответ — её DTO.
    const cleared = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.clearSession(localId),
      (result) => toRemote(result as Record<string, unknown>),
    );
    if (cleared) return cleared;
    const existing = await sessionManager.getSession(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Правка — точечная (`mutateHistory`): свежий документ читается под локом
    // порта, поэтому конкурентная правка/дозапись сообщений не затирается
    // снимком clear (lost update). `updatedAt` двигается (паритет с
    // `withLock`+`updateSession`).
    const clearedResult = await sessionManager.mutateHistory(id, (s) => {
      s.messages = s.messages.filter((m) => m.pinned);
      s.pendingMessages = [];
      s.inputTokens = 0;
      s.outputTokens = 0;
      s.totalTokens = 0;
      s.inputCost = 0;
      s.outputCost = 0;
      s.cacheReadCost = 0;
      s.cacheWriteCost = 0;
    });
    if (!clearedResult.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Точечный ответ — сводка **после** мутации (история уже очищена).
    const session = (await sessionManager.getSession(id)) ?? existing;
    // ADR-118 §4: история очищена (кроме закреплённых) — другие клиенты
    // перечитывают ленту; очередь сброшена (`pendingMessages = []`).
    eventBus.publish(id, 'session.messages.cleared', { session_id: id });
    publishQueueState(eventBus, id, { pendingCount: 0, steerCount: 0, items: [] });
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(session, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  return app;
}

/**
 * API durable-меток просмотра сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`) на месте прежних роутов — под тем же prefix-guard'ом
 * (инвариант 16: проверок доступа в обработчиках нет).
 */
export function createSessionViewStateRoutes(deps: SessionViewStateRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages, agentRegistry, hasRemoteGetter } = deps;

  // POST /api/v2/sessions/:id/view — серверная метка «исход последнего хода
  // просмотрен» (ADR-118 §1).
  //
  // Зачем: цвет названия сессии (жёлтый `warning` = «активность прекратилась,
  // исход не просмотрен», зелёный `success` = «работы завершены») снимается
  // меткой «просмотрено». Локальная метка (`ackedTurnKey` в notificationStore)
  // живёт per-browser — на другом устройстве/в другом браузере цвет не снимался.
  // Серверная метка (`status.viewedTurnKey`, durable, пишется точечной мутацией
  // меты как `lastTurn`) делает «просмотрено» видимым у ВСЕХ клиентов: событие
  // `session.updated` со сводкой разносит поле до дерева без перезагрузки.
  //
  // Идемпотентно: ключ текущего исхода уже равен `status.viewedTurnKey` — 200
  // без записи и события. Исхода нет (ход ни разу не завершался) — 200
  // `{viewed_turn_key: null}`, отмечать нечего. Сессии нет — 404, нет доступа —
  // 403 (граничный prefix-guard; вид доступа принудительно `read` — см.
  // `forceReadAccess` в `session-access-guard.ts`).
  //
  // Старый сервер без эндпоинта отвечает 404 — клиент трактует как «метка не
  // записана» (локальная метка остаётся быстрым предпутём и фолбэком).
  app.post('/:id/view', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: у удалённой сессии локальной записи нет (метка живёт на
    // удалённой стороне). 404 — клиент no-op, локальная метка работает.
    if (hasRemoteGetter && isRemoteRef(id)) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const viewedTurnKey = lastTurnKeyOf(session.status.lastTurn);
    // Исхода нет — отмечать нечего (и ключа для сравнения нет).
    if (viewedTurnKey === null) {
      return c.json({ viewed_turn_key: null });
    }
    if (session.status.viewedTurnKey === viewedTurnKey) {
      // Уже отмечено: ни записи, ни события (идемпотентность).
      return c.json({ viewed_turn_key: viewedTurnKey });
    }
    const result = await sessionManager.mutateMeta(id, (meta) => {
      meta.status.viewedTurnKey = viewedTurnKey;
    }, { touchUpdatedAt: false });
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const fresh = await sessionManager.getSessionMeta(id);
    if (fresh) {
      eventBus.publish(fresh.id, 'session.updated', serializeSession(fresh, SUMMARY_SERIALIZE_OPTS));
    }
    return c.json({ viewed_turn_key: viewedTurnKey });
  });

  // POST /api/v2/sessions/:id/dismiss-error — серверная метка «плашка ошибки
  // последнего хода снята человеком» (`status.dismissedErrorTurnKey`).
  //
  // Зачем: плашка финальной ошибки — **проекция** серверного `status.lastTurn`
  // (`outcome: 'error'` + повторяемая причина), поэтому её нельзя «убрать»
  // локально: она вернулась бы следующим рендером. Снять её может только смена
  // исхода, а в сценарии `POST /:id/recovery/retry` → `200
  // {status:'nothing_to_resume'}` сервер исход **не** меняет (повторять нечего:
  // у реплики нет `metadata.stream_id` либо причина неповторяема). Локальная
  // отметка клиента (`dismissedDurableErrorBySession`) жила per-browser — на
  // другом устройстве и после перезагрузки плашка появлялась снова, хотя
  // человек уже нажал «Повторить» и повторять было нечего.
  //
  // Почему ключ исхода, а не время/флаг: `turnKey` (`"<outcome>|<at>"`,
  // `lastTurnKeyOf`) — идентичность записи. Новый исход последнего хода даёт
  // другой ключ, поэтому отметка перестаёт действовать **сама**: плашка снова
  // показывается («исчезла до смены исхода» — ровно нужный контракт). Булев флаг
  // пришлось бы сбрасывать отдельной точкой (и он терялся бы при рестарте), а
  // время клиента разъезжается с серверным `at` (часы, кэш ответа).
  //
  // Доступ — **чтение** сессии, а не запись: метка «человек снял плашку этого
  // исхода» — durable view-state, как `viewedTurnKey`, а не изменение
  // содержимого сессии. Отсюда же следствия:
  //  - `VIEWER` проекта (читатель) снимает плашку — иначе инвариант «любой
  //    клиент, открывший чат, гасит плашку у всех» не выполнялся бы;
  //  - **архивная** сессия разрешена (PROP-154, архив read-only): запрос не
  //    пишет историю/имя/проект, только метку просмотра — путь добавлен в
  //    `allowArchivedWrite` (проверка архива в guard'е идёт по HTTP-методу).
  //
  // Scope — «**или**»: `sessions:read` (паритет с `/view`: читатель снимает
  // плашку) **или** `sessions:prompt` (совместимость scoped-ключей: ключ с
  // правом на промпты уже умел слать сообщения в сессию и не должен получить
  // `403 SCOPE_REQUIRED` на снятии плашки её же ошибки; `requireScope`
  // поддерживает «хотя бы один из», `required.some`). RBAC-уровень при этом
  // решает граничный guard (`forceReadAccess` → вид доступа `read`), а не
  // scope'ы: ослабления доступа нет.
  //
  // Идемпотентно: ключ уже равен — 200 без записи и без события. Исхода нет
  // (ход ни разу не завершался) — 200 `{dismissed_turn_key: null}`, снимать
  // нечего. Сессии нет — 404, нет доступа на чтение — 403 (граничный
  // prefix-guard; вид доступа принудительно `read` — см. `forceReadAccess`).
  //
  // Гибрид: метка живёт на стороне владельца данных — `remote:`-сессия
  // форвардится на её backend (как `recovery/retry`). Старый удалённый сервер
  // без эндпоинта ответит 404 — клиент трактует это как «метка не записана»
  // (остаётся локальная отметка `dismissDurableError`); новый пишет метку у
  // владельца данных, и она видна всем клиентам его мира.
  //
  // Старый локальный сервер без эндпоинта отвечает 404 — та же трактовка.
  app.post('/:id/dismiss-error', deps.requireAuth, deps.scope('sessions:read', 'sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: запись метки — на стороне владельца данных (форвард).
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.dismissSessionError(localId), undefined, 200,
    );
    if (forwarded) return forwarded;
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const dismissedTurnKey = lastTurnKeyOf(session.status.lastTurn);
    // Исхода нет — снимать нечего (и сравнивать не с чем).
    if (dismissedTurnKey === null) {
      return c.json({ dismissed_turn_key: null });
    }
    if (session.status.dismissedErrorTurnKey === dismissedTurnKey) {
      // Уже снято этим исходом: ни записи, ни события (идемпотентность).
      return c.json({ dismissed_turn_key: dismissedTurnKey });
    }
    const result = await sessionManager.mutateMeta(id, (meta) => {
      meta.status.dismissedErrorTurnKey = dismissedTurnKey;
    }, { touchUpdatedAt: false });
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Сводка без истории (инвариант 27): отметка доезжает до всех клиентов
    // одним швом `publishSessionSummary`, а не копией ритуала по месту.
    await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry });
    return c.json({ dismissed_turn_key: dismissedTurnKey });
  });

  return app;
}
