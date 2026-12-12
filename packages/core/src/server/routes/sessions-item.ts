/**
 * HTTP-контур точечных операций над сессией — `GET /:id` (сводка) и
 * `DELETE /:id` (удаление).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S11) вместе с `routes/sessions-crud.ts` и отделён
 * от CRUD на шаге S14 (норма размера). **Две фабрики в одном файле:** вместе
 * заметно ниже порога бюджета (`scripts/size-budget.json`, 800), а в
 * `sessions.ts` они монтируются **раздельно** на своих местах — между
 * `GET /:id` и `DELETE /:id` стоит `PATCH /:id` (`sessions-update.ts`), и
 * порядок регистрации «метод + путь» обязан совпасть с прежним.
 *
 * Поведение дословно прежнее: `GET /:id` — сводка **без истории** (ADR-148:
 * `getSessionMeta` + `getSessionExtras`, `SUMMARY_SERIALIZE_OPTS`), значения
 * секретов только читателю с правом раскрытия (ADR-036), `context_usage` из
 * кэша записи (ADR-119), `pending_approvals` — из менеджера ожиданий
 * (ADR-029); `DELETE /:id` — проекция service-key до порта (ADR-052),
 * `session.deleted` до или после удаления (политика сборки), остановка
 * процессора, снятие ссылок на вложения (ADR-115) и хук EventHub после.
 */
import { Hono } from 'hono';
import type { Session } from '@itphx/synth-shared';
import type { ChatOrchestrator, ContextOptimizer, QueueProcessorManager } from '../../index.js';
import { SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до порта и RBAC.
import { checkServiceProjectProjection } from '../service-scope.js';
import { isRemoteRef, toLocalId, toRemote } from '../../remote/aggregate.js';
import type { EventBus } from '../../events/bus.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { SessionRoutesCommonDeps } from './sessions-common.js';
import type { SerializeSessionForReader } from './sessions-common.js';
// Счётчики подтверждений — общие со списком (`sessions-common.ts`): правило
// «сколько ожиданий у сессии» одно на `GET /` и `GET /:id`.
import { pendingApprovalCount, pendingApprovalCounts } from './sessions-common.js';

/** Зависимости сводки сессии (`GET /:id`). */
export interface SessionItemRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  contextOptimizer?: ContextOptimizer;
  /** Ответ сессии с очисткой значений секретов по праву раскрытия. */
  serializeForReader: SerializeSessionForReader;
}

/** Зависимости удаления сессии (`DELETE /:id`). */
export interface SessionDeleteRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  /** ADR-115: blob-порт ссылок на объекты (снятие ссылок при удалении сессии). */
  attachments?: { blobRefs?: BlobRefRepository };
  /** Публиковать `session.deleted` ДО удаления. Core — true; backend — false. */
  publishDeletedBefore: boolean;
  /** EventHub-хук (backend): отписка/уборка после удаления. */
  onSessionDeleted?: (userId: string, sessionId: string) => void | Promise<void>;
}

/**
 * Сводка сессии (`GET /:id`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionItemRoutes(deps: SessionItemRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    orchestrator,
    serializeForReader,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
  } = deps;

  app.get('/:id', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSession(toLocalId(id))) as Record<string, unknown>;
        return c.json(toRemote(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 (этап 5): сводка сессии читается **без истории** — метаданные
    // (`getSessionMeta`: атрибуты/очередь) плюс child-наборы (`getSessionExtras`:
    // `references`/`stickyNotes`) отдельным дешёвым чтением. DTO не меняется:
    // `messages` в сводку не входят (`SUMMARY_SERIALIZE_OPTS`), а занятость
    // контекста (`context_usage`) берётся из кэша записи сессии.
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const extras = await sessionManager.getSessionExtras(id);
    if (!extras) {
      // Сессию удалили между двумя чтениями (TOCTOU): для клиента это тот же
      // 404, что и по метаданным.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const session: Session = {
      ...meta,
      references: extras.references,
      stickyNotes: extras.stickyNotes,
    };
    const readonlyDenied = checkServiceProjectProjection(c, session.projectId);
    if (readonlyDenied) return readonlyDenied;
    // ADR-036: реальные значения секретов — только читателю с правом раскрытия.
    // Сводка без истории: полная история — в `GET /:id/messages`.
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас»
    // (в списке сессий оценка не считается — она линейна по истории).
    // ADR-029: `pending_approvals` — число висящих подтверждений сессии
    // (точечный DTO показывается в UI и должен быть согласован со списком).
    return c.json(
      await serializeForReader(c, session, undefined, {
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
        pendingApprovals: pendingApprovalCount(session, pendingApprovalCounts(orchestrator)),
      }),
    );
  });

  return app;
}

/**
 * Удаление сессии (`DELETE /:id`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionDeleteRoutes(deps: SessionDeleteRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
    resolveUserId,
    publishDeletedBefore,
    onSessionDeleted,
  } = deps;

  app.delete('/:id', requireAuth, scoped('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        await remoteClient.deleteSession(toLocalId(id));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
      return c.body(null, 204);
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const deleteDenied = checkServiceProjectProjection(c, session.projectId);
    if (deleteDenied) return deleteDenied;
    const userId = await resolveUserId(c);
    if (publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await sessionManager.deleteSession(session.id);
    queueManager.stop(session.id);
    // ADR-115: сообщения удалены вместе с сессией — снимаем ссылки на объекты
    // вложений (нести туда `removeByOwner` не нужно — владелец именно сообщение).
    if (deps.attachments?.blobRefs) {
      const blobRefs = deps.attachments.blobRefs;
      for (const message of session.messages) {
        await blobRefs.removeByOwner('message', message.id).catch(() => 0);
      }
    }
    if (!publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await onSessionDeleted?.(userId, session.id);
    return c.body(null, 204);
  });

  return app;
}
