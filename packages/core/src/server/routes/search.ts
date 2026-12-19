/**
 * Глобальный поиск — `GET /api/v2/search`.
 *
 * Ищет по видимым пользователю сущностям: проекты (имя/описание), сессии
 * (заголовок) и сообщения (реплики людей и текст ответов агента) — серверный,
 * on-demand, без индекса (ранний стоп на `limit`).
 *
 * Видимость — как у списков:
 * - проекты — `GET /api/v2/projects` (elevated → все; иначе `store.list({ userId,
 *   groups })` + проектная проекция service-key `allowedProjects`, ADR-052);
 * - сессии — `GET /api/v2/sessions` (`resolveElevated`, `resolveMemberProjectIds`,
 *   `localOwnerResolver`); архивные и саб-агентские (`sessionOrigin === 'subagent'`)
 *   в глобальный поиск не попадают.
 *
 * `scope=project` — только сессии указанного проекта (и сам проект в `projects`,
 * если совпал); `project_id` обязателен. `scope=all` (по умолчанию) — все видимые.
 * `has_more` — `true`, если хоть одна категория обрезана лимитом.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { Project, Session } from '@itphx/synth-shared';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import type { SessionManager } from '../../sessions/manager.js';
import { normalizeSearchQuery, searchGlobal } from '../../sessions/search.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import { parseBoundedInt } from '../pagination.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Размер страницы глобального поиска по умолчанию и максимум. */
export const DEFAULT_GLOBAL_SEARCH_LIMIT = 20;
export const MAX_GLOBAL_SEARCH_LIMIT = 100;

/** Зависимости глобального поиска (core и backend — общий контракт). */
export interface SearchRoutesDeps {
  /** Auth-middleware (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  sessionManager: SessionManager;
  /** Хранилище проектов: список видимых (`list(viewer)`) и загрузка по id. */
  projectStore?: ProjectRepository;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /** ADR-089: сквозной обзор (ADMIN/LEAD) — все проекты и сессии. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** ADR-089: проекты-участия пользователя (видимость проектных сессий). */
  resolveMemberProjectIds?: (c: Context, userId: string) => Promise<string[]> | string[];
  /** PROP-133 §1/§6: группы принципала — для фильтрации списка проектов. */
  resolveViewerGroups?: (c: Context) => readonly string[] | undefined;
  /** ADR-089 (standalone): нормализация legacy-владельца при чтении. */
  localOwnerResolver?: LocalOwnerResolver;
}

/**
 * Глобальный поиск (`GET /api/v2/search`). Монтируется на `/api/v2/search`
 * (core и backend); доступ — `requireAuth` + scope `sessions:read`.
 */
export function createSearchRoutes(deps: SearchRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    projectStore,
    resolveUserId,
    resolveElevated,
    resolveMemberProjectIds,
    resolveViewerGroups,
    localOwnerResolver,
  } = deps;

  /** Проектная проекция service-key (`allowedProjects`, ADR-052) — один шов. */
  const projectionDenied = (c: Context, projectId?: string): Response | undefined =>
    checkServiceProjectProjection(c, projectId);

  app.get('/', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const q = c.req.query('q') ?? '';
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
    const scopeRaw = c.req.query('scope') ?? 'all';
    if (scopeRaw !== 'all' && scopeRaw !== 'project') {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'scope должен быть all или project' } },
        400,
      );
    }
    const projectId = c.req.query('project_id') || undefined;
    if (scopeRaw === 'project' && !projectId) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'project_id обязателен при scope=project' } },
        400,
      );
    }
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_GLOBAL_SEARCH_LIMIT, MAX_GLOBAL_SEARCH_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    // Инвариант 21: service-key с `allowedProjects` — проекция до RBAC и до порта.
    if (scopeRaw === 'project' && projectId) {
      const denied = projectionDenied(c, projectId);
      if (denied) return denied;
    }

    // Видимость проектов — как у `GET /api/v2/projects`.
    const elevated = (await resolveElevated?.(c)) ?? false;
    const userId = await resolveUserId(c);
    const groups = elevated ? undefined : resolveViewerGroups?.(c);
    let listed: Project[] = [];
    if (projectStore) {
      listed = elevated
        ? await projectStore.list()
        : await projectStore.list({ userId, ...(groups ? { groups } : {}) });
    }
    const visibleProjects = listed.filter(
      (project) => !project.archivedAt && !projectionDenied(c, project.id),
    );

    // Видимость сессий — как у `GET /api/v2/sessions` (лёгкие, без истории).
    const memberProjectIds = elevated
      ? []
      : (await resolveMemberProjectIds?.(c, userId)) ?? [];
    let sessions: Session[];
    if (elevated) {
      sessions = await sessionManager.listSessions({});
    } else {
      const ownerIds = localOwnerResolver
        ? [...(await localOwnerResolver.resolveLocalOwnerIds())]
        : undefined;
      sessions = memberProjectIds.length > 0
        ? await sessionManager.listSessions({ userId, projectIds: memberProjectIds, ownerIds })
        : await sessionManager.listSessions({ userId, ownerIds });
    }
    // Саб-агентские сессии в глобальный поиск не включаем; проекция service-key —
    // и на сессии (ключ с `allowedProjects` не видит чужие проекты).
    let visibleSessions = sessions.filter(
      (session) => session.sessionOrigin !== 'subagent' && !projectionDenied(c, session.projectId),
    );

    let projectsForSearch = visibleProjects;
    if (scopeRaw === 'project' && projectId) {
      // Проект не виден (или не существует) — fail-closed: пустой результат.
      const projectVisible = visibleProjects.some((project) => project.id === projectId);
      if (!projectVisible) {
        return c.json({ projects: [], sessions: [], messages: [], has_more: false });
      }
      projectsForSearch = visibleProjects.filter((project) => project.id === projectId);
      visibleSessions = visibleSessions.filter((session) => session.projectId === projectId);
    }

    const result = await searchGlobal({
      query: q,
      limit,
      projects: projectsForSearch,
      sessions: visibleSessions,
      sessionManager,
    });

    return c.json({
      projects: result.projects.map((hit) => ({
        id: hit.id,
        name: hit.name,
        description: hit.description,
        match_count: hit.matchCount,
      })),
      sessions: result.sessions.map((hit) => ({
        id: hit.id,
        title: hit.title,
        ...(hit.projectId !== undefined ? { project_id: hit.projectId } : {}),
        updated_at: hit.updatedAt,
        match_count: hit.matchCount,
      })),
      messages: result.messages.map((hit) => ({
        session_id: hit.sessionId,
        ...(hit.sessionTitle !== undefined ? { session_title: hit.sessionTitle } : {}),
        ...(hit.projectId !== undefined ? { project_id: hit.projectId } : {}),
        message_id: hit.messageId,
        seq: hit.seq,
        role: hit.role,
        ...(hit.author !== undefined ? { author: hit.author } : {}),
        created_at: hit.createdAt,
        snippet: hit.snippet,
        match_count: hit.matchCount,
      })),
      has_more: result.hasMore,
    });
  });

  return app;
}
