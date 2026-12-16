/**
 * HTTP-контур оптимизации контекста сессии (ADR-119, вкладка «Контекст») —
 * `GET /:id/optimization`, `PATCH /:id/optimization`,
 * `POST /:id/optimization/check`, `POST /:id/optimization/cancel-summarization`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S5). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды (`502 REMOTE_UNAVAILABLE`, `404 NOT_FOUND`), DTO вкладки
 *   (`buildSessionOptimizationPayload` уехал вместе с роутами — его единственный
 *   потребитель), точечные мутации `mutateMeta` с `touchUpdatedAt:false` и
 *   публикации (`session.updated` без истории; при отмене суммаризации —
 *   короткая форма `{can_summarize, summarization_pending}`) — дословно прежние;
 * - гибрид у этой группы **свой провод**: ветки смотрят на
 *   `deps.getRemoteClient` напрямую (`hasRemoteGetter`/`resolveClient` —
 *   зеркало помощников фабрики, как в `routes/fs.ts`/`routes/messages.ts`),
 *   а не на `SessionRemoteForward`: пути форварда отличаются от панельных
 *   (`updateSessionOptimization` с телом, `toRemote` на ответе, свой набор
 *   методов клиента), и перевод их на общий шов изменил бы тела роутов.
 *   `mapRemoteError` — локальная копия того же маппинга (`remoteErrorToHttp`),
 *   как в перечисленных модулях;
 * - доступ решает существующий prefix-guard сессий (`server/session-access-guard.ts`),
 *   проверок доступа в обработчиках нет (инвариант 16); настройки сессии
 *   (`contextOptimization`, `compactionKeepTokens`, …) локальны для сессии —
 *   поэтому контур живёт в общей фабрике (standalone, гибрид, backend), а
 *   `remote:`-сессия форвардится в свой мир.
 *
 * Зависимости переданы явным объектом (`SessionOptimizationRoutesDeps`) — только
 * то, что нужно группе: auth-middleware, менеджер сессий и шина событий, реестр
 * агентов (сериализация сводки), тексты ответов группы, оптимизатор контекста
 * и гибридный геттер клиента.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { Session } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ContextOptimizer } from '../../index.js';
import type { RemoteBackendClient } from '../../remote/client.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс,
// ответ панели получает его обратно).
import { isRemoteRef, remoteErrorToHttp, toLocalId, toRemote } from '../../remote/aggregate.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';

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

/** Тексты ответов группы оптимизации (i18n инстанса, `SessionRouteMessages`). */
export interface SessionOptimizationRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура оптимизации контекста (узкий интерфейс группы роутов). */
export interface SessionOptimizationRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /** Реестр агентов для сериализации сводки сессии (`SUMMARY_SERIALIZE_OPTS`). */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  /** Тексты ответов (i18n инстанса) — только ключ группы. */
  messages: SessionOptimizationRouteMessages;
  /**
   * ADR-119: оптимизатор контекста (`deps.contextOptimizer`). Не задан —
   * `check` отвечает штатной формой «не сработало», `cancel-summarization` не
   * публикует `session.updated` (паритет с прежней веткой фабрики).
   */
  contextOptimizer?: ContextOptimizer;
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend. Не передан (managed) —
   * `remote:`-ветки выключены, поведение прежнее; передан, но вернул `null` —
   * `502 REMOTE_UNAVAILABLE`.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/**
 * API оптимизации контекста сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionOptimizationRoutes(deps: SessionOptimizationRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages, agentRegistry } = deps;
  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;

  // ===== ADR-119: оптимизация контекста (вкладка «Контекст») =====
  //
  // Настройки сессии (`contextOptimization`, `compactionKeepTokens`, …) —
  // **локальные для сессии**: движок `ContextOptimizer` читает их на core,
  // поэтому маршруты живут в общей фабрике (standalone, гибрид, backend), а не
  // только в backend. В гибриде `remote:`-сессия форвардится на удалённый
  // backend (настройки её мира).
  //
  // Доступ — у prefix-guard ресурса (инвариант 16): проверок в обработчиках нет.
  // После сохранения публикуется `session.updated` — мутация видна другому
  // клиенту (инвариант 27).

  /** Поля ответа GET-запроса оптимизации (контракт вкладки «Контекст»). */
  const buildSessionOptimizationPayload = (session: Session) => ({
    context_optimization: session.settings.contextOptimization,
    sliding_window_mode: session.settings.slidingWindowMode,
    sliding_window_message_limit: session.settings.slidingWindowMessageLimit,
    sliding_window_token_threshold: session.settings.slidingWindowTokenThreshold,
    summarization_enabled: session.settings.summarizationEnabled,
    summarization_trigger_mode: session.settings.summarizationTriggerMode,
    summarize_after_n: session.settings.summarizeAfterN,
    summarize_token_threshold: session.settings.summarizeTokenThreshold,
    summarization_head_messages: session.settings.summarizationHeadMessages,
    summarization_tail_messages: session.settings.summarizationTailMessages,
    summarization_keep_tokens: session.settings.summarizationKeepTokens,
    compaction_keep_tokens: session.settings.compactionKeepTokens,
    compaction_token_threshold: session.settings.compactionTokenThreshold,
  });

  app.get('/:id/optimization', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.getSessionOptimization(toLocalId(id));
        return c.json(remote as Record<string, unknown>);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 4: ответ строится только из `settings`, поэтому читаем
    // метаданные записи сессии без истории.
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    return c.json(buildSessionOptimizationPayload(session));
  });

  app.patch('/:id/optimization', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const updated = await remoteClient.updateSessionOptimization(toLocalId(id), body);
        return c.json(toRemote(updated as Record<string, unknown>));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148: PATCH правит только `settings` (правка — `mutateMeta`), поэтому
    // для проверки существования достаточно метаданных.
    const existing = await sessionManager.getSessionMeta(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // Настройки оптимизации — метаданные: точечная правка под локом порта
    // (история не перезаписывается). `updatedAt` не двигаем — паритет с прежним
    // `saveSession` (настройки вкладки «Контекст» не «оживляют» сессию).
    await sessionManager.mutateMeta(id, (s) => {
      if (body.context_optimization !== undefined) s.settings.contextOptimization = body.context_optimization as Session['settings']['contextOptimization'];
      if (body.sliding_window_mode !== undefined) s.settings.slidingWindowMode = body.sliding_window_mode as Session['settings']['slidingWindowMode'];
      if (body.sliding_window_message_limit !== undefined) s.settings.slidingWindowMessageLimit = body.sliding_window_message_limit as number;
      if (body.sliding_window_token_threshold !== undefined) s.settings.slidingWindowTokenThreshold = body.sliding_window_token_threshold as number;
      if (body.summarization_enabled !== undefined) s.settings.summarizationEnabled = body.summarization_enabled as boolean;
      if (body.summarization_trigger_mode !== undefined) s.settings.summarizationTriggerMode = body.summarization_trigger_mode as Session['settings']['summarizationTriggerMode'];
      if (body.summarize_after_n !== undefined) s.settings.summarizeAfterN = body.summarize_after_n as number;
      if (body.summarize_token_threshold !== undefined) s.settings.summarizeTokenThreshold = body.summarize_token_threshold as number;
      if (body.summarization_head_messages !== undefined) s.settings.summarizationHeadMessages = body.summarization_head_messages as number;
      if (body.summarization_tail_messages !== undefined) s.settings.summarizationTailMessages = body.summarization_tail_messages as number;
      if (body.summarization_keep_tokens !== undefined) s.settings.summarizationKeepTokens = body.summarization_keep_tokens as number;
      if (body.compaction_keep_tokens !== undefined) s.settings.compactionKeepTokens = body.compaction_keep_tokens as number;
      if (body.compaction_token_threshold !== undefined) s.settings.compactionTokenThreshold = body.compaction_token_threshold as number;
    }, { touchUpdatedAt: false });

    const updated = await sessionManager.getSession(id);
    if (!updated) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    eventBus.publish(updated.id, 'session.updated', serializeSession(updated, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }));
    return c.json(
      serializeSession(updated, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  app.post('/:id/optimization/check', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.checkSessionOptimization(toLocalId(id));
        return c.json(remote as Record<string, unknown>);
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
    const optimizer = deps.contextOptimizer;
    if (!optimizer) {
      // Фоллбек прежнего backend-хендлера: подсистема оптимизации не подключена.
      return c.json({
        sliding_window: { triggered: false },
        summarization: { triggered: false },
        compression: { triggered: false, reason: 'none', mode: null },
      });
    }
    const swResult = optimizer.shouldApplySlidingWindow(session);
    const sumResult = optimizer.shouldSummarize(session);
    const compression = typeof optimizer.shouldCompress === 'function'
      ? optimizer.shouldCompress(session)
      : { ...optimizer.shouldSummarize(session), mode: 'summarization' as const };
    return c.json({
      sliding_window: swResult,
      summarization: sumResult,
      compression,
      summarization_pending: session.summarizationPending,
    });
  });

  app.post('/:id/optimization/cancel-summarization', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.cancelSessionSummarization(toLocalId(id));
        return c.json(remote as Record<string, unknown>);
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
    // Флаг — метаданные: точечная правка под локом порта. `updatedAt` не
    // двигаем — паритет с прежним `saveSession` (отмена сжатия не «оживляет»
    // сессию в списках).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.summarizationPending = false;
    }, { touchUpdatedAt: false });
    const optimizer = deps.contextOptimizer;
    if (optimizer) {
      const updated = await sessionManager.getSession(session.id);
      const can = updated ? optimizer.canSummarize(updated) : false;
      eventBus.publish(session.id, 'session.updated', {
        session_id: session.id,
        can_summarize: can,
        summarization_pending: false,
      });
    }
    return c.json({ success: true });
  });

  return app;
}
