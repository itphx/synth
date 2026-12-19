/**
 * HTTP-контур поиска по истории сессии — `GET /api/v2/sessions/:id/messages/search`.
 *
 * Вынесен в отдельную под-фабрику (по образцу `sessions-messages.ts`):
 * монтируется **внутрь** приложения сессий (`app.route('/', …)`) ПЕРЕД
 * `createSessionMessagesRoutes` — иначе `/:id/messages/:messageId` перехватил бы
 * `search` как `messageId`. Доступ решает единый prefix-guard ресурса
 * (инвариант 16: проверок доступа в обработчике нет), scope — `sessions:read`.
 *
 * Поиск серверный, on-demand, без индекса: порт `SessionRepository.searchMessages`
 * (в PostgreSQL — SQL по `messages`), фоллбек — `searchMessagesInList` в памяти.
 * Ищутся реплики людей (не служебные) и текст ответов агента; заголовки/проекты —
 * в глобальном поиске (`routes/search.ts`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { SessionManager } from '../../sessions/manager.js';
import { normalizeSearchQuery } from '../../sessions/search.js';
import { parseBoundedInt } from '../pagination.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Размер страницы поиска по умолчанию и максимум (`GET /:id/messages/search`). */
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;

/** Тексты ответов группы поиска (i18n инстанса). */
export interface SessionSearchRouteMessages {
  sessionNotFound: (c: Context) => string;
}

/** Зависимости контура поиска по истории сессии. */
export interface SessionSearchRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  sessionManager: SessionManager;
  /** Тексты ответов (i18n инстанса) — только ключ группы. */
  messages: SessionSearchRouteMessages;
}

/**
 * API поиска по истории сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionSearchRoutes(deps: SessionSearchRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, messages } = deps;

  app.get('/:id/messages/search', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    const q = c.req.query('q') ?? '';
    // После нормализации пусто (нет терминов ≥ 3 символов) → 400: молча
    // возвращать пустой результат нельзя, клиент не узнает, что запрос искажён.
    if (normalizeSearchQuery(q).length === 0) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'q обязателен: нужен хотя бы один термин длиной не менее 3 символов',
          },
        },
        400,
      );
    }
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const beforeRaw = c.req.query('before');
    let before: number | undefined;
    if (beforeRaw !== undefined && beforeRaw.trim() !== '') {
      const parsed = Number(beforeRaw);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        return c.json(
          { error: { code: 'VALIDATION_ERROR', message: 'before должен быть целым неотрицательным числом' } },
          400,
        );
      }
      before = parsed;
    }
    // Метаданные без истории: нужны для 404 и проектной проекции service-key
    // (инвариант 21 — проекция до порта и до RBAC).
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = checkServiceProjectProjection(c, meta.projectId);
    if (denied) return denied;
    const page = await sessionManager.searchMessages(id, {
      query: q,
      limit,
      ...(before !== undefined ? { before } : {}),
    });
    if (!page) {
      // Сессию удалили между чтениями — тот же ответ, что и выше.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    return c.json({
      hits: page.hits.map((hit) => ({
        message_id: hit.messageId,
        seq: hit.seq,
        role: hit.role,
        ...(hit.author !== undefined ? { author: hit.author } : {}),
        created_at: hit.createdAt,
        snippet: hit.snippet,
        match_count: hit.matchCount,
      })),
      has_more: page.hasMore,
      next_before: page.nextBefore,
    });
  });

  return app;
}
