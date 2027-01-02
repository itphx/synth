/**
 * Session-scoped база ФС-роутов (`/api/v2/fs/*`): при переданном `session_id`
 * базовый каталог — рабочий каталог сессии (ADR-114):
 * `session.worktree.directory` → workspace проекта → fallback-каталог (standalone).
 *
 * Правила доступа — те же, что у prefix-guard сессий
 * (`server/session-access-guard.ts`): 404 (нет сессии) → 403 (нет доступа) →
 * 409 (архивная сессия + write). Проектная проекция service-key (`allowedProjects`)
 * применяется по проекту сессии до RBAC и до ФС. Порядок и формат ошибок —
 * как у guard'а: `{ error: { code, message } }`.
 *
 * Каталог worktree лежит внутри `workspacesRoot` (`.worktrees/<projectId>/…`),
 * но вне `project.workspace` — контейнмент считается от базового каталога сессии;
 * дополнительно defense-in-depth: каталог worktree обязан лежать внутри
 * `workspacesRoot` (лексически и после разыменования симлинков), иначе 403.
 * Отсутствующий каталог привязки — fail-closed 409 `WORKTREE_DIRECTORY_MISSING`
 * (тихого фоллбека в workspace проекта нет, ADR-114 §3.2).
 */
import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { Context } from 'hono';
import type { Session } from '@itphx/synth-shared';
import { isInsideReal } from '../engine/tools/path-utils.js';
import { checkServiceProjectProjection } from './service-scope.js';
import { sessionArchivedError } from './archive-guard.js';
import { accessKindOf } from './session-access-guard.js';
import type { SessionAccessPredicate } from './session-access-guard.js';

/** Тело ошибки session-scoped ФС в формате guard'а сессий (`{error:{code,message}}`). */
export interface SessionFsErrorBody {
  error: { code: string; message: string };
}

/** Готовая HTTP-ошибка session-scoped ФС (статус + тело), ловится `fsErrorResponse`. */
export class SessionFsHttpError extends Error {
  readonly status: number;
  readonly body: SessionFsErrorBody;

  constructor(status: number, body: SessionFsErrorBody) {
    super(body.error.message);
    this.name = 'SessionFsHttpError';
    this.status = status;
    this.body = body;
  }
}

function sessionFsError(status: number, code: string, message: string): SessionFsHttpError {
  return new SessionFsHttpError(status, { error: { code, message } });
}

/** Перенести готовый Response (например, отказ проекции service-key) в бросаемую ошибку. */
async function errorFromResponse(res: Response): Promise<SessionFsHttpError> {
  let body: SessionFsErrorBody;
  try {
    const parsed = (await res.json()) as Partial<SessionFsErrorBody>;
    body = {
      error: {
        code: typeof parsed?.error?.code === 'string' ? parsed.error.code : 'FORBIDDEN',
        message:
          typeof parsed?.error?.message === 'string' ? parsed.error.message : 'Доступ запрещён',
      },
    };
  } catch {
    body = { error: { code: 'FORBIDDEN', message: 'Доступ запрещён' } };
  }
  return new SessionFsHttpError(res.status, body);
}

/**
 * Прочитать `session_id` ФС-запроса: query → тело (POST/форма).
 *
 * UI шлёт `session_id` в query для всех методов (включая POST/DELETE); для
 * POST допускается и в теле (если там уже есть `project_id`) — поддерживаются
 * оба написания (`session_id`/`sessionId`).
 */
export function readFsSessionId(
  c: Context,
  body?: Record<string, unknown> | FormData | null,
): string | undefined {
  const q = c.req.query('session_id') ?? c.req.query('sessionId');
  if (typeof q === 'string' && q.trim()) return q.trim();
  if (!body || typeof body !== 'object') return undefined;
  const form = body as FormData;
  if (typeof form.get === 'function') {
    const v = form.get('session_id') ?? form.get('sessionId');
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  }
  const rec = body as Record<string, unknown>;
  const v = rec.sessionId ?? rec.session_id;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Итог session-scoped резолва: база путей и эффективный проект сессии. */
export interface SessionFsTarget {
  /** Абсолютный базовый каталог (worktree сессии либо workspace проекта). */
  base: string;
  /** Проект сессии (адрес для `fs.changed` и проверок). */
  projectId?: string;
  /** Проектная семантика путей (`PATH_TRAVERSAL` вместо `FORBIDDEN`). */
  projectAware: boolean;
}

/** Резолвер session-scoped базы (опция `sessionScope` ФС-фабрик). */
export type SessionFsScope = (
  c: Context,
  sessionId: string,
  projectId?: string,
) => Promise<SessionFsTarget>;

/** Опции фабрики `createSessionFsScope`. */
export interface SessionFsScopeOptions {
  /** Загрузка метаданных сессии без истории (`sessionManager.getSessionMeta`). */
  getSessionMeta: (id: string) => Promise<Session | null>;
  /** Идентификатор пользователя запроса (`local` в standalone, id из AuthKit в managed). */
  resolveUserId: (c: Context) => string | Promise<string>;
  /** Правило доступа к сессии (read/write) — тот же предикат, что у prefix-guard сессий. */
  isAllowed: SessionAccessPredicate;
  /** Сквозной доступ ADMIN/LEAD (managed); не задан — false. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** Авторизация проекта (managed RBAC) — тот же колбэк, что `authorizeProject` ФС-роутов. */
  authorizeProject?: (c: Context, projectId: string) => Promise<boolean>;
  /** Workspace проекта (как `getProjectWorkspace` ФС-роутов). */
  getProjectWorkspace?: (projectId: string) => Promise<string | null>;
  /** Managed: сессия без проекта → отказ (400 `PERMISSION_DENIED`). */
  requireProjectId?: boolean;
  /** Корень workspace-каталогов (defense-in-depth для каталога worktree). */
  workspacesRoot: string;
  /** Плоский fallback для сессии без проекта/worktree (standalone — `defaultWorkingDir`). */
  fallbackRoot: string;
}

/** `candidate` лексически внутри `root` (сам root включительно). */
function isInsideRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Фабрика резолвера session-scoped базы ФС-роутов. Ошибки — `SessionFsHttpError`
 * (формат guard'а сессий) либо проброс `FsError` из `getProjectWorkspace`.
 */
export function createSessionFsScope(opts: SessionFsScopeOptions): SessionFsScope {
  const root = resolve(opts.workspacesRoot);
  const fallbackRoot = resolve(opts.fallbackRoot);

  return async (c, sessionId, requestedProjectId) => {
    const session = await opts.getSessionMeta(sessionId).catch(() => null);
    if (!session) {
      throw sessionFsError(404, 'NOT_FOUND', 'Сессия не найдена');
    }

    // ADR-052: проектная проекция service-key — по проекту сессии, до RBAC и до ФС.
    const projection = checkServiceProjectProjection(c, session.projectId);
    if (projection) throw await errorFromResponse(projection);

    // `project_id` запроса обязан совпадать с проектом сессии.
    if (requestedProjectId !== undefined && requestedProjectId !== session.projectId) {
      throw sessionFsError(403, 'FORBIDDEN', 'Проект не соответствует сессии');
    }

    const access = accessKindOf(c.req.method);
    const userId = await opts.resolveUserId(c);
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    const allowed = elevated || (await opts.isAllowed(session, c, userId, access));
    if (!allowed) {
      throw sessionFsError(403, 'FORBIDDEN', 'Доступ к сессии запрещён');
    }

    // Доступ к проекту сессии (managed RBAC) — до архивной проверки и до ФС.
    if (session.projectId && opts.authorizeProject) {
      const projectAllowed = await opts.authorizeProject(c, session.projectId).catch(() => false);
      if (!projectAllowed) {
        throw sessionFsError(403, 'FORBIDDEN', 'Доступ к проекту запрещён');
      }
    }

    // PROP-154: архивная сессия read-only (write → 409 `SESSION_ARCHIVED`).
    const archived = sessionArchivedError(session);
    if (archived && access === 'write') {
      throw new SessionFsHttpError(archived.status, archived.body);
    }

    const worktreeDir = session.worktree?.directory?.trim();
    if (worktreeDir) {
      // `resolve`, а не `normalize`: относительный каталог (при относительном
      // workspacesRoot/dataDir) иначе не совпал бы с абсолютным `root` → 403.
      const dir = resolve(worktreeDir);
      if (!isInsideRoot(root, dir)) {
        throw sessionFsError(403, 'FORBIDDEN', 'Каталог worktree вне корня workspace');
      }
      const info = await stat(dir).catch(() => null);
      if (!info?.isDirectory()) {
        throw sessionFsError(
          409,
          'WORKTREE_DIRECTORY_MISSING',
          `Каталог worktree не найден: ${dir}`,
        );
      }
      if (!isInsideReal(root, dir)) {
        throw sessionFsError(403, 'FORBIDDEN', 'Каталог worktree вне корня workspace');
      }
      return {
        base: dir,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        projectAware: true,
      };
    }

    if (session.projectId) {
      if (opts.getProjectWorkspace) {
        const dir = await opts.getProjectWorkspace(session.projectId);
        if (dir) {
          return { base: dir, projectId: session.projectId, projectAware: true };
        }
      }
      if (opts.requireProjectId) {
        throw new SessionFsHttpError(400, {
          error: { code: 'WORKSPACE_NOT_SET', message: 'Workspace не задан для проекта' },
        });
      }
      return { base: fallbackRoot, projectId: session.projectId, projectAware: false };
    }

    if (opts.requireProjectId) {
      throw new SessionFsHttpError(400, {
        error: { code: 'PERMISSION_DENIED', message: 'project_id обязателен' },
      });
    }
    return { base: fallbackRoot, projectAware: false };
  };
}
