import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { SessionManager, EventBus } from '../../index.js';
import { isRemoteRef, toLocalId, remoteErrorToHttp } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { Session } from '@itphx/synth-shared';
import { createSessionAccessGuard, createSessionAccessPredicate } from '../session-access-guard.js';
import type { SessionAccessKind } from '../session-access-guard.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import { publishQueueState } from '../../queue/processor.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface MessageRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface MessageRouteMessages {
  sessionNotFound: (c: Context) => string;
  messageNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
}

export interface MessageRoutesOptions {
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<MessageRouteMessages>;
  /**
   * Хук после успешной локальной мутации (batch/toggle/pin/delete/retry),
   * вызывается с await. Backend использует его для пересчёта `canSummarize`.
   */
  onMessagesChanged?: (sessionId: string, c: Context) => void | Promise<void>;
  /** userId запроса. Core — 'local'; backend — id из AuthKit. */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /** Доступ к содержимому сессии. Core — local-owner; backend — owner|ADMIN. */
  canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  /** Доп. правило доступа (например, участие в проекте; `access` — read/write). */
  resolveCanAccessExtra?: (
    session: Session,
    c: Context,
    userId: string,
    access: SessionAccessKind,
  ) => boolean | Promise<boolean>;
  /** Сквозной обзор (ADMIN/LEAD) — доступ ко всем сессиям. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
   * при доступе к сессии. Managed не задаёт (id реальные).
   */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * ADR-115: учёт ссылок на объекты blob-хранилища. Сообщения действительно
   * удаляются (splice) — при удалении снимаем ссылки владельца
   * (`ownerKind: 'message'`), иначе объект вложений никогда не станет
   * сиротой и не будет вычищен GC.
   */
  blobRefs?: BlobRefRepository;
  /**
   * ADR-118 §4/§7: шина событий сессии. Удаление сообщения публикует
   * `message.deleted` (адресация по `id`), чтобы другие клиенты убрали
   * сообщение из ленты. Не задана — публикации нет (поведение прежнее).
   */
  eventBus?: EventBus;
}

const LOCAL_USER_ID = 'local';

const DEFAULT_MESSAGES: MessageRouteMessages = {
  sessionNotFound: () => 'Сессия не найдена',
  messageNotFound: () => 'Сообщение не найдено',
  forbidden: () => 'Доступ к сессии запрещён',
};

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/** 502, если гибрид не настроен, иначе undefined — обрабатываем удалённую сессию. */
function remoteUnavailable(c: Context): Response | undefined {
  return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
}

export function createMessageRoutes(
  auth: MessageRoutesAuth,
  sessionManager: SessionManager,
  getRemoteClient?: () => RemoteBackendClient | null,
  opts?: MessageRoutesOptions,
): Hono {
  const app = new Hono();
  const resolveClient = (): RemoteBackendClient | undefined => getRemoteClient?.() ?? undefined;
  /**
   * Гибридные ветки активны только если геттер вообще передан (в managed его нет).
   * Единая семантика с `createSessionRoutes`: `remote:<uuid>` пропускается только
   * при настроенном гибриде; в managed такой id даёт предсказуемый 404 (нет
   * локальной сессии), а не 502 «REMOTE_UNAVAILABLE из-за отсутствия геттера».
   */
  const hasRemoteGetter = getRemoteClient !== undefined;
  const messages: MessageRouteMessages = { ...DEFAULT_MESSAGES, ...opts?.messages };
  const onMessagesChanged = opts?.onMessagesChanged;
  const blobRefs = opts?.blobRefs;
  const eventBus = opts?.eventBus;
  const resolveUserId = opts?.resolveUserId ?? (() => LOCAL_USER_ID);
  const accessPredicate = createSessionAccessPredicate({
    canAccess: opts?.canAccess,
    resolveCanAccessExtra: opts?.resolveCanAccessExtra,
    localUserId: LOCAL_USER_ID,
    localOwnerResolver: opts?.localOwnerResolver,
  });

  // Авторизация сообщений — инвариант на префиксе `/:sessionId` (не вызов «по
  // списку» в каждом хендлере): guard до маршрутов + `requireAuth` в цепочке.
  // Remote-ref пропускается (сессия на удалённой стороне — ADR-042).
  // ADR-148 этап 2: guard'у нужны только `ownerId`/`userId`/`projectId` — метаданные
  // без истории (на длинной сессии полный документ стоил десятки мс на каждый запрос).
  const sessionAccessGuard = createSessionAccessGuard({
    param: 'sessionId',
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId,
    isAllowed: async (session, c, userId, access) => {
      if ((await opts?.resolveElevated?.(c)) ?? false) return true;
      return accessPredicate(session, c, userId, access);
    },
    messages: { sessionNotFound: messages.sessionNotFound, forbidden: messages.forbidden },
    skipForId: (id) => hasRemoteGetter && isRemoteRef(id),
  });
  app.use('/:sessionId', auth.requireAuth);
  app.use('/:sessionId', sessionAccessGuard);
  app.use('/:sessionId/*', auth.requireAuth);
  app.use('/:sessionId/*', sessionAccessGuard);

  // POST /api/v2/messages/:sessionId/batch — групповая операция (адресация по id, ADR-118 §7)
  app.post('/:sessionId/batch', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    // Пустое/невалидное тело не должно ронять запрос 500-й из-за `c.req.json()`:
    // парсим толерантно и отдаём 400 в формате проекта.
    const body = await c.req
      .json<{ action: string; messageIds: string[]; state?: boolean }>()
      .catch(() => ({} as { action: string; messageIds: string[]; state?: boolean }));

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messagesBatch(toLocalId(sessionId), body as Record<string, unknown>);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const { action, messageIds, state } = body;

    if (typeof action !== 'string' || !['pin', 'toggle', 'delete'].includes(action)) {
      return c.json({
        error: {
          code: 'INVALID_ACTION',
          message: `action is required and must be one of: pin, toggle, delete (got: ${String(action)})`,
        },
      }, 400);
    }
    if (
      !Array.isArray(messageIds) ||
      messageIds.length === 0 ||
      messageIds.some((id) => typeof id !== 'string' || id === '')
    ) {
      return c.json(
        { error: { code: 'INVALID_MESSAGE_IDS', message: 'messageIds must be a non-empty array of message ids' } },
        400,
      );
    }

    // ADR-148 этап 4: существование сессии — метаданные без истории
    // (`getSessionMeta`), а «какие из id реально есть» — точечно по id
    // (`getMessageById`), а не по полной истории.
    if (!(await sessionManager.getSessionMeta(sessionId))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // ADR-115: id сообщений, которые будут удалены — зафиксировать ДО операции
    // (проверяем существование до splice). Ссылки на объекты вложений снимаются
    // по id: иначе объект вложений никогда не станет сиротой и не уйдёт в GC.
    // ADR-118 §4/§7: по тем же id публикуется `message.deleted` — только реально
    // удалённые сообщения (несуществующий id в batch — не ошибка и события нет).
    const deletedMessageIds: string[] = [];
    if (action === 'delete') {
      for (const id of messageIds) {
        if ((await sessionManager.getMessageById(sessionId, id)) !== null) deletedMessageIds.push(id);
      }
    }

    const result = await sessionManager.batchMessageOperation(
      sessionId,
      action as 'pin' | 'toggle' | 'delete',
      messageIds,
      state,
    );

    if (blobRefs) {
      for (const messageId of deletedMessageIds) {
        await blobRefs.removeByOwner('message', messageId).catch(() => 0);
      }
    }

    for (const messageId of deletedMessageIds) {
      eventBus?.publish(sessionId, 'message.deleted', { message_id: messageId });
    }

    // ADR-118 §4: pin/toggle меняют состояние сообщений — событие в канал
    // сессии на каждый существующий id (несуществующий id в batch — не ошибка
    // и события не даёт). Состояние берём из перечитанного сообщения: `state`
    // в запросе необязателен, а `toggle` инвертирует текущее значение.
    if (action === 'pin' || action === 'toggle') {
      for (const messageId of messageIds) {
        // ADR-148 этап 4: состояние перечитывается точечно по id
        // (`getMessageById`) — полная история для этого не нужна.
        const msg = await sessionManager.getMessageById(sessionId, messageId);
        if (!msg) continue;
        eventBus?.publish(
          sessionId,
          'message.updated',
          action === 'pin'
            ? { message_id: messageId, pinned: msg.pinned === true }
            : { message_id: messageId, disabled: msg.disabled === true },
        );
      }
    }

    await onMessagesChanged?.(sessionId, c);

    return c.json(result, 200);
  });

  // PATCH /api/v2/messages/:sessionId/:messageId/toggle — переключить disabled
  app.patch('/:sessionId/:messageId/toggle', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const messageId = c.req.param('messageId');

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messageToggle(toLocalId(sessionId), messageId);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-118 §7: сообщение ищется по `id` (позиция в массиве нестабильна).
    // Правка — точечная (`mutateMessage`): чтение и запись под одним локом
    // хранилища, параллельная дозапись сообщений не теряется. `updatedAt`
    // двигается (паритет с прежним `withLock`+`updateSession`).
    const result = await sessionManager.mutateMessage(sessionId, messageId, (msg) => {
      msg.disabled = !msg.disabled;
      return msg.disabled === true;
    });

    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFound(c) } }, 404);
    }
    const disabled = result.value;

    // ADR-118 §4: состояние сообщения изменилось — другие клиенты обновляют ленту.
    eventBus?.publish(sessionId, 'message.updated', { message_id: messageId, disabled });

    await onMessagesChanged?.(sessionId, c);

    return c.json({ disabled, success: true });
  });

  // PATCH /api/v2/messages/:sessionId/:messageId/pin — переключить pinned
  app.patch('/:sessionId/:messageId/pin', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const messageId = c.req.param('messageId');

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messagePin(toLocalId(sessionId), messageId);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const result = await sessionManager.mutateMessage(sessionId, messageId, (msg) => {
      msg.pinned = !msg.pinned;
      return msg.pinned === true;
    });

    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFound(c) } }, 404);
    }
    const pinned = result.value;

    // ADR-118 §4: состояние сообщения изменилось — другие клиенты обновляют ленту.
    eventBus?.publish(sessionId, 'message.updated', { message_id: messageId, pinned });

    await onMessagesChanged?.(sessionId, c);

    return c.json({ pinned, success: true });
  });

  // DELETE /api/v2/messages/:sessionId/:messageId — удалить сообщение
  app.delete('/:sessionId/:messageId', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const messageId = c.req.param('messageId');

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messageDelete(toLocalId(sessionId), messageId);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-115: сообщение удаляется — снимаем его ссылки на объекты вложений.
    // Правка истории — точечная (`mutateHistory`): свежий документ читается под
    // локом порта, `seq` нормализуется позиционно, параллельная дозапись не
    // теряется. `updatedAt` двигается (паритет с `withLock`+`updateSession`).
    // Не найдено — записи нет (`shouldWrite`), 404.
    const result = await sessionManager.mutateHistory(sessionId, (locked) => {
      const index = locked.messages.findIndex((m) => m.id === messageId);
      if (index < 0) return false;
      locked.messages.splice(index, 1);
      return true;
    }, { shouldWrite: (removed) => removed });

    if (!result.ok || !result.value) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFound(c) } }, 404);
    }

    // Ссылки вложений снимаются **после** успешной мутации — иначе при отказе
    // записи объект остался бы без владельца (и ушёл бы в GC раньше времени).
    if (blobRefs) await blobRefs.removeByOwner('message', messageId).catch(() => 0);

    // ADR-118 §4/§7: сообщение удалено — клиенты убирают его из ленты по `id`.
    // При 404 (мутации не было) и в remote-ветке события нет: удалённый
    // инстанс публикует у себя, мост форвардит.
    eventBus?.publish(sessionId, 'message.deleted', { message_id: messageId });

    await onMessagesChanged?.(sessionId, c);

    return c.json({ success: true });
  });

  // POST /api/v2/messages/:sessionId/:messageId/retry — отключить сообщения от найденного и вернуть текст
  app.post('/:sessionId/:messageId/retry', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const messageId = c.req.param('messageId');

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messageRetry(toLocalId(sessionId), messageId);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-118 §7: точка отсчёта — найденное по id сообщение (позиция берётся
    // от него, а не из пути). Правка истории — точечная (`mutateHistory`):
    // свежий документ читается под локом порта, параллельная дозапись не
    // теряется. `updatedAt` двигается (паритет с `withLock`+`updateSession`).
    // Сообщения нет — записи нет (`shouldWrite`), 404 ниже.
    const result = await sessionManager.mutateHistory(sessionId, (locked) => {
      const index = locked.messages.findIndex((m) => m.id === messageId);
      if (index < 0) return null;
      const text = locked.messages[index]!.content;
      const affectedIds: string[] = [];
      for (let i = index; i < locked.messages.length; i++) {
        locked.messages[i]!.disabled = true;
        affectedIds.push(locked.messages[i]!.id);
      }
      locked.pendingMessages = [];
      return { text, affectedIds };
    }, { shouldWrite: (value) => value !== null });

    if (!result.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (result.value === null) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFound(c) } }, 404);
    }
    const retried = result.value;

    // ADR-118 §4: сообщения от точки повтора отключены, очередь сброшена —
    // другие клиенты обновляют ленту и счётчики.
    for (const affectedId of retried.affectedIds) {
      eventBus?.publish(sessionId, 'message.updated', { message_id: affectedId, disabled: true });
    }
    if (eventBus) publishQueueState(eventBus, sessionId, { pendingCount: 0, steerCount: 0, items: [] });

    await onMessagesChanged?.(sessionId, c);

    return c.json({ content: retried.text, success: true });
  });

  // GET /api/v2/messages/:sessionId/:messageId/debug
  app.get('/:sessionId/:messageId/debug', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const messageId = c.req.param('messageId');

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.messageDebug(toLocalId(sessionId), messageId);
        return c.json(result, 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-148 этап 4: «сессии нет» и «сообщения нет» — разные 404, поэтому
    // сначала существование сессии (метаданные без истории), затем сообщение
    // точечно по id (`getMessageById`).
    if (!(await sessionManager.getSessionMeta(sessionId))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const msg = await sessionManager.getMessageById(sessionId, messageId);
    if (!msg) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFound(c) } }, 404);
    }

    return c.json({
      message_id: msg.id,
      role: msg.role,
      content: msg.content.slice(0, 200),
      model: msg.model,
      provider: msg.provider,
      usage: msg.usage,
      debug_data: msg.debugData || {},
      metadata: msg.metadata || {},
      tool_calls: msg.toolCalls,
    });
  });

  return app;
}
