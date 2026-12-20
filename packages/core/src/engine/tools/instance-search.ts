/**
 * `synth_search` — поиск по истории переписки, заголовкам сессий и проектам
 * (**только чтение**; паритет с `GET /api/v2/search` и
 * `GET /api/v2/sessions/:id/messages/search`).
 *
 * ## Зачем
 *
 * Серверный поиск уже есть в HTTP API (и в UI — `Ctrl+F`), но агенту он был
 * недоступен: «что мы решали по X в прошлой сессии» приходилось выяснять
 * перебором заголовков и чтением истории. Тул отдаёт те же совпадения, что и
 * поиск в UI: реплики людей и текст ответов агента, заголовки сессий,
 * названия/описания проектов.
 *
 * ## Границы
 *
 * - **Только чтение.** Мутаций нет — в plan-режиме группа `diagnostics`
 *   разрешена целиком.
 * - **Видимость — как у списков.** `scope: 'all'` — только видимые сессии и
 *   проекты (`listVisibleSessions`/`listVisibleProjects`: elevated — все, иначе
 *   свои + проекты участия). `scope: 'project'` — проект должен быть видим.
 *   `scope: 'session'` — доступ к чтению сессии: владелец, `ADMIN` инстанса
 *   или `AUDITOR` (как у остальных тулов диагностики; `session.forbidden`).
 * - **Что ищется** — ровно как в серверном поиске (`sessions/search.ts`):
 *   реплики людей (не служебные) и текст ответов агента; термины ≥ 3 символов,
 *   все термины AND, без регистра; `snippet` — фрагмент вокруг совпадения.
 * - Ответ содержит `snippet`-и (по `MAX_SNIPPET_CHARS`), а не полные тексты
 *   сообщений: полный текст — `synth_session_history` с `include_text: true`.
 */
import { ToolCapability } from '@itphx/synth-shared';
import type { Session, ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import { z } from 'zod';
import type { SessionManager } from '../../sessions/manager.js';
import { normalizeSearchQuery, searchGlobal } from '../../sessions/search.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { isAborted, abortedResult } from './abort.js';
import { isInstanceAdmin, principalOf } from './instance-auth.js';
import {
  listVisibleProjects,
  resolveViewer,
  type PrincipalExtra,
  type ProjectViewer,
} from './project-resolve.js';
import { listVisibleSessions } from './session-manage.js';

/** Размер выдачи по умолчанию и потолок. */
export const DEFAULT_SEARCH_TOOL_LIMIT = 20;
export const MAX_SEARCH_TOOL_LIMIT = 50;
/** Потолок сниппета в выдаче тула (символы). */
const MAX_SNIPPET_CHARS = 240;

/** Поля `extra`, которые читает тул поиска. */
export interface SearchToolExtra extends PrincipalExtra {
  sessionManager?: SessionManager;
  projectStore?: ProjectStoreContract;
  sessionId?: string;
}

const searchSchema = z.object({
  query: z.string().min(1).describe(
    'Search terms separated by spaces; every term must be at least 3 characters; all terms must match '
    + '(AND, case-insensitive)',
  ),
  scope: z.enum(['session', 'project', 'all']).optional().describe(
    "'session' (default) — history of one session (current session unless session_id is given); "
    + "'project' — sessions of one project (current session's project unless project_id is given); "
    + "'all' — every session and project visible to you",
  ),
  session_id: z.string().optional().describe('Session id for scope=session (default: the current session)'),
  project_id: z.string().optional().describe('Project id for scope=project (default: the current session project)'),
  limit: z.number().int().min(1).optional().describe(
    `Max hits (default ${DEFAULT_SEARCH_TOOL_LIMIT}, max ${MAX_SEARCH_TOOL_LIMIT})`,
  ),
});

function getExtra(ctx: ToolContext): SearchToolExtra {
  return (ctx.extra ?? {}) as SearchToolExtra;
}

function fail(key: Parameters<typeof sm>[0], params?: Record<string, string>): ToolResult {
  return {
    content: sm(key, params),
    isError: true,
    metadata: { ...(params ?? {}), i18n: i18nMeta(key, params) },
  };
}

function ok(
  key: Parameters<typeof sm>[0],
  params: Record<string, string>,
  metadata: Record<string, unknown>,
): ToolResult {
  return { content: sm(key, params), metadata: { ...metadata, i18n: i18nMeta(key, params) } };
}

/** Владелец сессии (legacy-поле `userId` — фоллбек, как у DTO/списков). */
function sessionOwnerId(session: Session): string | undefined {
  return session.ownerId || session.userId || undefined;
}

/**
 * Доступ к чтению сессии (fail-closed): владелец, `ADMIN` инстанса или
 * `AUDITOR` — как у остальных тулов диагностики.
 */
function canReadSession(ctx: ToolContext, session: Session, viewer: ProjectViewer): boolean {
  if (isInstanceAdmin(ctx)) return true;
  const roles = principalOf(ctx)?.roles ?? [];
  if (roles.some((role) => role.toUpperCase() === 'AUDITOR')) return true;
  const owner = sessionOwnerId(session);
  return owner !== undefined && owner === viewer.userId;
}

function clip(snippet: string): string {
  return snippet.length > MAX_SNIPPET_CHARS ? `${snippet.slice(0, MAX_SNIPPET_CHARS).trimEnd()}…` : snippet;
}

export const synthSearchTool: ToolDefinition = {
  name: 'synth_search',
  description:
    'Full-text search over the chat history (read-only): people prompts and agent answer text, session titles, '
    + 'project names/descriptions. Terms are space-separated (each at least 3 characters, all must match, '
    + 'case-insensitive); hits carry a snippet around the match, never the whole message text. '
    + 'scope: "session" (default — the current session), "project" (sessions of the current session project), '
    + '"all" (every session and project you can see — respects the same visibility as the session list). '
    + 'Returns session_id/message_id so a hit can be followed up with synth_session_history.',
  parameters: searchSchema,
  capabilities: [ToolCapability.DIAGNOSTICS],
  recovery: 'replay',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      query: string;
      scope?: 'session' | 'project' | 'all';
      session_id?: string;
      project_id?: string;
      limit?: number;
    };

    if (normalizeSearchQuery(params.query).length === 0) {
      return fail('search.tool.query_too_short');
    }

    const extra = getExtra(ctx);
    const manager = extra.sessionManager;
    if (!manager) return fail('diagnostics.tool.deps_unavailable', { tool: this.name });
    const viewer = await resolveViewer(ctx, extra);
    const scope = params.scope ?? 'session';
    const limit = Math.min(
      MAX_SEARCH_TOOL_LIMIT,
      Math.max(1, Math.floor(params.limit ?? DEFAULT_SEARCH_TOOL_LIMIT)),
    );

    if (scope === 'session') {
      const sessionId = (params.session_id ?? ctx.sessionId ?? extra.sessionId ?? '').trim();
      const session = sessionId ? await manager.getSessionMeta(sessionId) : null;
      if (!session) return fail('session.not_found', { id: sessionId || '(empty)' });
      if (!canReadSession(ctx, session, viewer)) return fail('session.forbidden', { id: sessionId });
      const page = await manager.searchMessages(sessionId, { query: params.query, limit });
      const hits = (page?.hits ?? []).map((hit) => ({
        session_id: sessionId,
        session_title: session.title || null,
        message_id: hit.messageId,
        seq: hit.seq,
        role: hit.role,
        author: hit.author ?? null,
        created_at: hit.createdAt,
        snippet: clip(hit.snippet),
        match_count: hit.matchCount,
      }));
      const payload = { scope, query: params.query, messages: hits, has_more: page?.hasMore === true };
      if (hits.length === 0) {
        return ok('search.tool.empty', { query: params.query, scope }, payload);
      }
      return ok(
        'search.tool.hits',
        { query: params.query, scope, count: String(hits.length), json: JSON.stringify(payload) },
        payload,
      );
    }

    // scope project | all: видимые проекты и сессии (паритет с GET /api/v2/search).
    const projects = extra.projectStore ? await listVisibleProjects(extra.projectStore, viewer) : [];
    const sessions = await listVisibleSessions(extra, viewer);

    let searchProjects = projects;
    let searchSessions = sessions;
    if (scope === 'project') {
      const current = ctx.sessionId ? await manager.getSessionMeta(ctx.sessionId) : null;
      const projectId = (params.project_id ?? current?.projectId ?? '').trim();
      if (!projectId) return fail('search.tool.project_required');
      const project = projects.find((candidate) => candidate.id === projectId);
      if (!project) return fail('search.tool.project_not_found', { id: projectId });
      searchProjects = [project];
      searchSessions = sessions.filter((session) => session.projectId === projectId);
    }

    const result = await searchGlobal({
      query: params.query,
      limit,
      projects: searchProjects,
      sessions: searchSessions,
      sessionManager: manager,
    });
    // DTO — те же snake_case-поля, что у `GET /api/v2/search`.
    const payload = {
      scope,
      query: params.query,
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
        author: hit.author ?? null,
        created_at: hit.createdAt,
        snippet: clip(hit.snippet),
        match_count: hit.matchCount,
      })),
      has_more: result.hasMore,
    };
    const count = payload.projects.length + payload.sessions.length + payload.messages.length;
    if (count === 0) {
      return ok('search.tool.empty', { query: params.query, scope }, payload);
    }
    return ok(
      'search.tool.hits',
      { query: params.query, scope, count: String(count), json: JSON.stringify(payload) },
      payload,
    );
  },
};
