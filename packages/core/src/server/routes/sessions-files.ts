/**
 * HTTP-контур «файлов сессии» — `GET /:id/files`.
 *
 * Под-фабрика **монтируется внутрь** приложения сессий (`app.route('/', …)`)
 * рядом с остальными под-фабриками, поэтому:
 * - доступ к сессии решает существующий prefix-guard сессий
 *   (`server/session-access-guard.ts`, инвариант 16): `GET` — чтение, архивная
 *   сессия читается; чужой получает 403, неизвестная сессия — 404; проверок
 *   доступа в обработчике нет;
 * - агрегат собирается **серверно из истории** (durable, без нового
 *   хранилища): история читается страницами `SessionManager.getMessagesPage`
 *   (`metadata`/`content` не тянут весь документ в PostgreSQL); сессия —
 *   метаданными (`getSessionMeta`), чтобы не читать историю ради 404;
 * - рабочее каталог сессии резолвит фабрика сессий (`resolveSessionWorkspace`,
 *   тот же шов, что у `@file`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { Message, Session, SessionFilesResponse } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import { aggregateSessionFiles } from './session-files-aggregate.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Тексты ответов группы «файлы сессии». */
export interface SessionFilesRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура «файлов сессии» (узкий интерфейс группы роутов). */
export interface SessionFilesRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession?: SessionRemoteForward;
  /** Менеджер сессий: метаданные сессии и постраничное чтение истории. */
  sessionManager: SessionManager;
  /** Тексты ответов (i18n инстанса) — только ключ группы. */
  messages: SessionFilesRouteMessages;
  /** Рабочий каталог сессии (тот же резолвер, что у `@file` в фабрике сессий). */
  resolveWorkspace: (session: Pick<Session, 'projectId' | 'worktree'>) => Promise<string | undefined>;
}

/**
 * Размер страницы истории при агрегации (максимум HTTP-контракта
 * `GET /sessions/:id/messages` — `MAX_MESSAGES_LIMIT = 500`): на файловом
 * хранилище каждая страница читает документ сессии целиком, поэтому большая
 * страница сокращает число полных чтений.
 */
export const MESSAGE_PAGE_SIZE = 500;

/**
 * Прочитать всю историю сессии страницами (старые → новые).
 * `null` — сессии нет (гонка с удалением между `getSessionMeta` и чтением).
 */
export async function readAllMessages(
  sessionManager: Pick<SessionManager, 'getMessagesPage'>,
  sessionId: string,
): Promise<Message[] | null> {
  const pages: Message[][] = [];
  let cursor: number | undefined;
  for (;;) {
    const page = await sessionManager.getMessagesPage(sessionId, {
      limit: MESSAGE_PAGE_SIZE,
      ...(cursor !== undefined ? { before: cursor } : {}),
    });
    if (!page) return pages.length > 0 ? pages.reverse().flat() : null;
    pages.push(page.messages);
    if (!page.hasMore || page.nextBefore === null) break;
    // Страховка от «залипшего» курсора: следующая страница обязана быть строго
    // старше текущей (контракт `getMessagesPage`).
    if (cursor !== undefined && page.nextBefore >= cursor) break;
    cursor = page.nextBefore;
  }
  return pages.reverse().flat();
}

/**
 * API «файлов сессии». Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionFilesRoutes(deps: SessionFilesRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, messages } = deps;

  // GET /api/v2/sessions/:id/files — агрегированные «файлы сессии».
  app.get('/:id/files', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (deps.forwardRemoteSession) {
      // Гибрид: у удалённой сессии свои история и рабочее дерево — запрос
      // уходит туда же, куда остальные сессионные под-фабрики (ADR-042).
      const forwarded = await deps.forwardRemoteSession(c, id, (client, localId) =>
        client.request('GET', `/api/v2/sessions/${encodeURIComponent(localId)}/files`));
      if (forwarded) return forwarded;
    }
    // ADR-148: существование сессии — метаданные, история читается страницами.
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const history = await readAllMessages(sessionManager, id);
    if (history === null) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const workspace = await deps.resolveWorkspace(session).catch(() => undefined);
    const files = await aggregateSessionFiles({ messages: history, workspace });
    const body: SessionFilesResponse = { files };
    return c.json(body);
  });

  return app;
}
