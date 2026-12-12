/**
 * HTTP-контур ссылок на сессии и слияния истории — `GET /:id/references`,
 * `POST /:id/references`, `DELETE /:id/references/:refSid`,
 * `POST /:id/messages/merge`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S3). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды ответов, события (`session.reference.added`/`removed`,
 *   `session.messages.merged`) и форвард гибрида — дословно прежние;
 * - доступ к **целевой** сессии решает существующий prefix-guard сессий
 *   (`server/session-access-guard.ts`), проверок доступа в обработчиках нет
 *   (инвариант 16) — вид доступа выводится из HTTP-метода;
 * - проверка доступа к **источнику** (`source_session_id` в теле, инвариант 32)
 *   осталась на прежнем месте — после валидации тела и **до** мутации: шов
 *   `ensureSourceSessionAccess` собран фабрикой сессий (там живут
 *   `canAccessSession`, `resolveElevated` и `messages.forbidden`) и передан сюда
 *   явным параметром, поэтому правило доступа к источнику не разъезжается с
 *   чтением `GET /:id`.
 *
 * Зависимости переданы явным объектом (`SessionReferencesRoutesDeps`) — только
 * то, что нужно группе: auth-middleware и сборка цепочки middleware
 * (rate limiter backend'а — `mergeMiddleware`), гибридный форвард к
 * `remote:`-сессии, менеджер сессий и шина событий, тексты ответов группы, шов
 * проверки доступа к источнику, резолвер userId запроса и учёт ссылок на
 * объекты вложений (ADR-115).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { Part } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
// Инвариант 7: id удалённых сущностей — `remote:`; в теле запроса и ответа
// префикс снимается/ставится на границе мира (как было в фабрике сессий).
import { toLocalId, toRemoteRef } from '../../remote/aggregate.js';
import { serializeMessage } from '../serialize.js';
// Литерал локального пользователя standalone-инстанса (инвариант 19) — тот же
// источник истины, что у резолвера владельца.
import { LOCAL_USER_ID } from '../local-owner.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Тексты ответов группы ссылок/слияния (i18n инстанса, `SessionRouteMessages`). */
export interface SessionReferencesRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура ссылок и слияния (узкий интерфейс группы роутов). */
export interface SessionReferencesRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /**
   * Сборка цепочки middleware в один (`auth → rate limiter → handler`): Hono не
   * принимает spread массива middleware в `app.post` (перегрузки — фиксированные
   * кортежи). Функция — из фабрики сессий, чтобы семантика короткого замыкания
   * (429) осталась одна.
   */
  chainMiddleware: (middlewares: Middleware[]) => Middleware;
  /** Доп. middleware на `POST /:id/messages/merge` (rate limiter; backend). */
  mergeMiddleware: Middleware[];
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionReferencesRouteMessages;
  /**
   * F-P1c / инвариант 32: доступ к **источнику** копирования
   * (`source_session_id` из тела). Правило живёт в фабрике сессий (чтение:
   * владелец, участник проекта с правом чтения, `ADMIN`/`LEAD`); сюда передаётся
   * готовый шов, чтобы проверка осталась ровно на прежнем месте — до мутации.
   */
  ensureSourceSessionAccess: (
    c: Context,
    sourceSessionId: string,
    userId: string,
  ) => Promise<Response | null>;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /**
   * ADR-115: зафиксировать ссылки сообщения на объекты вложений (`blob_refs`).
   * Тот же помощник фабрики сессий (best-effort, сбой учёта не отменяет ответ).
   */
  registerAttachmentRefs: (
    blobRefs: BlobRefRepository | undefined,
    messageId: string,
    parts: Part[],
  ) => Promise<void>;
  /**
   * ADR-115: ссылки на объекты вложений (blob-порт) — скопированные сообщения
   * получают собственные (`deps.attachments.blobRefs` фабрики сессий). Не задан —
   * учёт не ведётся.
   */
  blobRefs?: BlobRefRepository;
}

/**
 * API ссылок на сессии и слияния истории. Монтируется **внутрь** приложения
 * сессий (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionReferencesRoutes(deps: SessionReferencesRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages } = deps;

  /** Ссылка удалённой сессии: `sessionId`/`session_id` переписываются в `remote:`. */
  const toRemoteReference = (ref: unknown): unknown => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return ref;
    const out = { ...(ref as Record<string, unknown>) };
    if (typeof out.sessionId === 'string') out.sessionId = toRemoteRef(out.sessionId);
    if (typeof out.session_id === 'string') out.session_id = toRemoteRef(out.session_id);
    return out;
  };

  // GET /api/v2/sessions/:id/references — список ссылок
  app.get('/:id/references', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: ссылки — сущности своего мира; id сессий-источников → `remote:`.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.getSessionReferences(localId),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return {
          ...dto,
          references: Array.isArray(dto.references) ? dto.references.map(toRemoteReference) : [],
        };
      },
    );
    if (forwarded) return forwarded;
    // ADR-148: существование сессии — метаданные; список ссылок берётся
    // отдельным чтением (`getReferences`).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const refs = await sessionManager.getReferences(id);
    return c.json({ references: refs });
  });

  // POST /api/v2/sessions/:id/references — добавить ссылку
  app.post('/:id/references', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: `remote:`-сессия-источник уходит на её backend без префикса.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => {
        const outgoing = { ...(body as Record<string, unknown>) };
        if (typeof outgoing.source_session_id === 'string') outgoing.source_session_id = toLocalId(outgoing.source_session_id);
        if (typeof outgoing.sourceSessionId === 'string') outgoing.sourceSessionId = toLocalId(outgoing.sourceSessionId);
        return client.addSessionReference(localId, outgoing);
      },
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.reference ? { reference: toRemoteReference(dto.reference) } : {}) };
      },
      201,
    );
    if (forwarded) return forwarded;
    const sourceSessionId = body.source_session_id || body.sourceSessionId;
    if (!sourceSessionId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'source_session_id is required' } }, 400);
    }
    // F-P1c: источник — чужой ресурс из ТЕЛА: доступ на чтение проверяется до
    // копирования (иначе merge читал бы любую сессию по id).
    const sourceDenied = await deps.ensureSourceSessionAccess(
      c,
      sourceSessionId,
      (await deps.resolveUserId(c)) || LOCAL_USER_ID,
    );
    if (sourceDenied) return sourceDenied;
    const ref = await sessionManager.addReference(id, sourceSessionId, {
      label: body.label,
      messageRange: body.message_range || body.messageRange,
      autoSummarize: body.auto_summarize ?? body.autoSummarize ?? false,
      position: body.position,
    });
    eventBus.publish(id, 'session.reference.added', { reference: ref });
    return c.json({ reference: ref }, 201);
  });

  // DELETE /api/v2/sessions/:id/references/:refSid — удалить ссылку
  app.delete('/:id/references/:refSid', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const refSid = c.req.param('refSid');
    // Гибрид: id сессии-источника — удалённый, префикс снимается.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.removeSessionReference(localId, toLocalId(refSid)),
      undefined,
      204,
    );
    if (forwarded) return forwarded;
    await sessionManager.removeReference(id, refSid);
    eventBus.publish(id, 'session.reference.removed', { session_id: refSid });
    return c.body(null, 204);
  });

  // POST /api/v2/sessions/:id/messages/merge — копировать сообщения из другой сессии
  app.post('/:id/messages/merge', deps.chainMiddleware([deps.requireAuth, ...deps.mergeMiddleware]), async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: копирование идёт внутри мира целевой сессии; `remote:`-источник
    // передаётся без префикса.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => {
        const outgoing = { ...(body as Record<string, unknown>) };
        if (typeof outgoing.source_session_id === 'string') outgoing.source_session_id = toLocalId(outgoing.source_session_id);
        if (typeof outgoing.sourceSessionId === 'string') outgoing.sourceSessionId = toLocalId(outgoing.sourceSessionId);
        return client.mergeSessionMessages(localId, outgoing);
      },
      undefined,
      201,
    );
    if (forwarded) return forwarded;
    const sourceSessionId = body.source_session_id || body.sourceSessionId;
    const sourceRange = body.source_range || body.sourceRange;
    const position = body.position || 'after';
    const anchorMessageId = body.anchor_message_id || body.anchorMessageId;
    const summarize = body.summarize || false;

    if (!sourceSessionId || !sourceRange || !Array.isArray(sourceRange) || sourceRange.length !== 2) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'source_session_id and source_range are required' } }, 400);
    }

    // F-P1c: копирование идёт из чужой сессии по id из ТЕЛА — доступ на чтение
    // источника проверяется до копирования.
    const sourceDenied = await deps.ensureSourceSessionAccess(
      c,
      sourceSessionId as string,
      (await deps.resolveUserId(c)) || LOCAL_USER_ID,
    );
    if (sourceDenied) return sourceDenied;

    const merged = await sessionManager.mergeMessages(id, sourceSessionId, {
      sourceRange: sourceRange as [number, number],
      position: position as 'after' | 'before',
      anchorMessageId,
      summarize,
    });

    // ADR-115: скопированные сообщения получают собственные ссылки на объекты
    // вложений (иначе GC мог бы удалить объект, на который смотрит копия).
    if (deps.blobRefs) {
      const blobRefs = deps.blobRefs;
      for (const message of merged) {
        await deps.registerAttachmentRefs(blobRefs, message.id, message.parts);
      }
    }

    eventBus.publish(id, 'session.messages.merged', {
      messages: merged.map((m, i) => serializeMessage(m, i)),
      source_session_id: sourceSessionId,
    });

    return c.json({ messages: merged.map((m, i) => serializeMessage(m, i)) }, 201);
  });

  return app;
}
