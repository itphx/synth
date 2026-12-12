/**
 * HTTP-контур заметок сессии (Sticky Notes) — `GET /:id/notes`,
 * `POST /:id/notes`, `PATCH /:id/notes/:noteId`, `DELETE /:id/notes/:noteId`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S2). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`), поэтому:
 * - пути, коды ответов, события (`context.sticky_note_*`), мутации
 *   (`mutateHistory` с `touchUpdatedAt:false`) и форвард гибрида — дословно
 *   прежние;
 * - доступ решает **существующий** prefix-guard сессий
 *   (`server/session-access-guard.ts`), проверок доступа в обработчиках нет
 *   (инвариант 16).
 *
 * Зависимости переданы явным объектом (`SessionNotesRoutesDeps`) — только то,
 * что нужно группе: auth-middleware, гибридный форвард к `remote:`-сессии,
 * менеджер сессий и шина событий, тексты ответов группы заметок и резолвер
 * лимитов инстанса (`context.stickyNotes`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { generateStreamId, nowISO } from '@itphx/synth-shared';
import type { StickyNotesLimits } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Дефолтные лимиты заметок сессии (совпадают со схемой `stickyNotesLimitsSchema`). */
const DEFAULT_STICKY_NOTE_LIMITS: StickyNotesLimits = { maxCount: 50, maxChars: 2000 };

/** Тексты ответов группы заметок (i18n инстанса, `SessionRouteMessages`). */
export interface SessionNotesRouteMessages {
  sessionNotFound: (c: Context) => string;
  contentRequired: (c: Context) => string;
  noteTooLong: (c: Context, max: number) => string;
  noteLimitReached: (c: Context, max: number) => string;
  noteNotFound: (c: Context) => string;
}

/** Зависимости контура заметок сессии (узкий интерфейс группы роутов). */
export interface SessionNotesRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /** Тексты ответов (i18n инстанса) — только ключи группы заметок. */
  messages: SessionNotesRouteMessages;
  /**
   * Лимиты заметок инстанса (`context.stickyNotes`): `maxCount` — максимум
   * заметок на сессию (409 `LIMIT_EXCEEDED`), `maxChars` — максимум символов
   * (400 `VALIDATION_ERROR`). Резолвер читается при каждой операции
   * (runtime-настройка применяется без рестарта). Не задан — 50/2000.
   */
  getStickyNoteLimits?: () => StickyNotesLimits;
}

/**
 * API заметок сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionNotesRoutes(deps: SessionNotesRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages } = deps;
  /** Лимиты заметок инстанса (`context.stickyNotes`); по умолчанию — 50/2000. */
  const getStickyNoteLimits = deps.getStickyNoteLimits ?? (() => DEFAULT_STICKY_NOTE_LIMITS);

  // ===== Sticky Notes (заметки сессии) =====
  //
  // Лимиты — instance-wide (`context.stickyNotes`): `maxCount` — максимум
  // заметок на сессию (409 `LIMIT_EXCEEDED` при создании), `maxChars` —
  // максимум символов в заметке (400 `VALIDATION_ERROR`). Резолвер читается
  // при каждой операции (runtime-настройка применяется без рестарта);
  // существующие заметки не удаляются и не обрезаются.
  // Доступ — у prefix-guard ресурса (инвариант 16): в обработчиках проверок нет.

  // GET /api/v2/sessions/:id/notes — список заметок
  app.get('/:id/notes', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: заметки живут в сессии своего мира.
    const forwarded = await deps.forwardRemoteSession(c, id, (client, localId) => client.getSessionNotes(localId));
    if (forwarded) return forwarded;
    // ADR-148: заметки — child-набор, история для них не нужна: метаданные
    // (существование сессии + 404) плюс `loadExtras` (сам набор).
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const extras = await sessionManager.getSessionExtras(id);
    return c.json({ notes: extras?.stickyNotes ?? [] });
  });

  // POST /api/v2/sessions/:id/notes — создать заметку
  app.post('/:id/notes', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    // Гибрид: лимиты и запись — на стороне сессии.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.createSessionNote(localId, body), undefined, 201,
    );
    if (forwarded) return forwarded;

    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.contentRequired(c) } }, 400);
    }

    const limits = getStickyNoteLimits();
    if (content.length > limits.maxChars) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.noteTooLong(c, limits.maxChars) } }, 400);
    }
    // Заметки живут в child-наборе сессии (`stickyNotes`), который пишется
    // вместе с документом, поэтому правка — `mutateHistory` на **свежем**
    // документе под локом порта: проверка лимита и запись в одной критической
    // секции (две параллельные заметки не превысят `maxCount`), параллельная
    // дозапись сообщений не теряется. `updatedAt` не двигается — паритет с
    // прежним `saveSession` (заметка не «оживляет» сессию в списках).
    // Лимит достигнут — записи нет (`shouldWrite`), 409 ниже.
    const now = nowISO();
    const note = {
      id: generateStreamId(),
      content,
      createdAt: now,
      updatedAt: now,
      disabled: false,
    };

    const added = await sessionManager.mutateHistory(id, (s) => {
      if (s.stickyNotes.length >= limits.maxCount) return false;
      s.stickyNotes.push(note);
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (written) => written });

    if (!added.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (!added.value) {
      return c.json({ error: { code: 'LIMIT_EXCEEDED', message: messages.noteLimitReached(c, limits.maxCount) } }, 409);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_added', { note_id: note.id });
    return c.json({ note, notes: updated?.stickyNotes ?? [] }, 201);
  });

  // PATCH /api/v2/sessions/:id/notes/:noteId — обновить заметку
  app.patch('/:id/notes/:noteId', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const noteId = c.req.param('noteId');
    // Гибрид: id заметки адресуется внутри удалённого мира.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.updateSessionNote(localId, noteId, body),
    );
    if (forwarded) return forwarded;

    const limits = getStickyNoteLimits();
    if (typeof body.content === 'string' && body.content.length > limits.maxChars) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.noteTooLong(c, limits.maxChars) } }, 400);
    }

    // Правка заметки — `mutateHistory` на свежем документе под локом порта
    // (child-набор `stickyNotes` пишется вместе с ним). `updatedAt` сессии не
    // двигается (паритет с `saveSession`); заметки нет — записи нет, 404.
    const updatedNote = await sessionManager.mutateHistory(id, (s) => {
      const note = s.stickyNotes.find((n) => n.id === noteId);
      if (!note) return false;

      if (body.content !== undefined) note.content = body.content;
      if (body.disabled !== undefined) note.disabled = body.disabled;
      note.updatedAt = nowISO();
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (written) => written });

    if (!updatedNote.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (!updatedNote.value) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.noteNotFound(c) } }, 404);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_updated', { note_id: noteId });
    return c.json({ notes: updated?.stickyNotes ?? [] });
  });

  // DELETE /api/v2/sessions/:id/notes/:noteId — удалить заметку
  app.delete('/:id/notes/:noteId', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const noteId = c.req.param('noteId');
    // Гибрид: удаление — на стороне сессии.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.deleteSessionNote(localId, noteId),
    );
    if (forwarded) return forwarded;

    // Удаление — `mutateHistory` на свежем документе под локом порта;
    // `updatedAt` не двигается (паритет с `saveSession`). Заметки не было —
    // записи нет (`shouldWrite`), событие прежнее.
    const removed = await sessionManager.mutateHistory(id, (s) => {
      const next = s.stickyNotes.filter((n) => n.id !== noteId);
      if (next.length === s.stickyNotes.length) return false;
      s.stickyNotes = next;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (deleted) => deleted });

    if (!removed.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_deleted', { note_id: noteId });
    return c.json({ notes: updated?.stickyNotes ?? [] });
  });

  return app;
}
