/**
 * Поиск файлов и пакетная проверка существования путей в workspace:
 * `GET /api/v2/fs/search` и `GET /api/v2/fs/stat`.
 *
 * Отдельная роут-фабрика рядом с `createFsRoutes` (а не правка `fs.ts`):
 * `fs.ts` стоит на потолке размера (ADR-095, `scripts/size-budget.json`).
 * Контракт границы — тот же, что у `createFsRoutes` (паритет standalone и
 * managed): проектная проекция service-key (`allowedProjects`, ADR-052) первой
 * строкой обработчика, затем доступ к проекту (`authorizeProject`, ADR-089) и
 * резолв workspace (`getProjectWorkspace`/`requireProjectId`, ADR-075).
 *
 * `GET /search` — рекурсивный обход workspace: пропускаются скрытые имена
 * (начинающиеся с `.` — в т.ч. `.git`/`.worktrees`), каталог `node_modules`,
 * симлинки (не обходим); собираются только файлы. Кап сканирования
 * (`MAX_FS_SEARCH_SCAN`) обрывает обход с `truncated: true`. Совпадение —
 * регистронезависимая подстрока относительного POSIX-пути; ранжирование:
 * 0 — basename начинается с `q`, 1 — basename содержит `q`, 2 — путь содержит
 * `q`; внутри группы — по пути asc.
 *
 * `GET /stat` — пакетная проверка существования (`path` повторяется). Путь вне
 * workspace, несуществующий путь и ошибка неотличимы: `exists: false`,
 * `isFile: false`, `kind: null` (причину не раскрываем). Лимит путей —
 * `MAX_FS_STAT_PATHS` (> → `400 VALIDATION_ERROR`).
 */
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type {
  FsError,
  FsSearchEntry,
  FsSearchResponse,
  FsStatEntry,
  FsStatResponse,
} from '@itphx/synth-shared';
import { FsErrorCode, fileKind } from '@itphx/synth-shared';
import { isInsideReal } from '../../engine/tools/path-utils.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import { readFsSessionId, SessionFsHttpError } from '../fs-session-scope.js';
import type { SessionFsScope } from '../fs-session-scope.js';
import type { FsRoutesAuth } from './fs.js';
import { FsSearchIndex, sortFsPaths } from './fs-search-index.js';
import type { FsScanResult, FsSearchCacheOptions } from './fs-search-index.js';

/** Лимит выдачи `GET /search` по умолчанию (число записей). */
export const DEFAULT_FS_SEARCH_LIMIT = 50;
/** Верхняя граница `limit` у `GET /search` (значение клэмпится в 1..200). */
export const MAX_FS_SEARCH_LIMIT = 200;
/** Кап сканирования workspace у `GET /search`: больше не обходим (`truncated`). */
export const MAX_FS_SEARCH_SCAN = 50_000;
/** Предел числа путей в одном запросе `GET /stat`. */
export const MAX_FS_STAT_PATHS = 200;

/** Каталоги, в которые обход `GET /search` не спускается (скрытые — по имени). */
const IGNORED_DIRS: ReadonlySet<string> = new Set(['node_modules']);

/** HTTP-статусы кодов FsError (подмножество `fs.ts` — паритет с backend). */
type FsHttpStatus = 400 | 403 | 404 | 409 | 500;
const FS_STATUS: Record<string, FsHttpStatus> = {
  NOT_FOUND: 404,
  WORKSPACE_NOT_FOUND: 400,
  WORKSPACE_NOT_SET: 400,
  NOT_A_DIRECTORY: 400,
  VALIDATION_ERROR: 400,
  PERMISSION_DENIED: 400,
  PATH_TRAVERSAL: 403,
  FORBIDDEN: 403,
  WORKSPACE_OUTSIDE_ROOT_DENIED: 403,
};

/** Опции фабрики — тот же контракт, что у `FsRoutesOptions` (`fs.ts`). */
export interface FsSearchRoutesOptions {
  /**
   * ADR-075: абсолютный каталог workspace проекта или `null` (standalone —
   * fallback на плоский root). Может бросить `FsError` (managed: проект/workspace
   * не найдены, нарушение containment).
   */
  getProjectWorkspace?: (projectId: string) => Promise<string | null>;
  /** Managed: `project_id` обязателен — без него 400 (паритет с backend). */
  requireProjectId?: boolean;
  /**
   * ADR-089 (P0): доступ к проекту (managed RBAC). `false` → 403 `FORBIDDEN`
   * (существование проекта не раскрывается отдельно от доступа).
   */
  authorizeProject?: (c: Context, projectId: string) => Promise<boolean>;
  /** Кап сканирования `GET /search` (для тестов); по умолчанию `MAX_FS_SEARCH_SCAN`. */
  maxScanFiles?: number;
  /** Session-scoped база (ADR-114): при переданном `session_id` — рабочий каталог сессии. */
  sessionScope?: SessionFsScope;
  /**
   * Кэш обхода (`fs-search-index.ts`): `false` — выключить (каждый запрос сканирует
   * каталог; для тестов). Не задан — дефолты (TTL 30 с, 8 записей, 8 МиБ).
   */
  fsSearchCache?: FsSearchCacheOptions | false;
  /** Подписка на `fs.changed` для инвалидации кэша по проекту (проводка `mount-routes`). */
  subscribeFsChanged?: (handler: (change: { projectId: string | null }) => void) => () => void;
}

/** FsError-форма (`{ error: { error, code } }`) — единый формат ошибок FS. */
function makeFsError(code: string, error: string): { error: FsError } {
  return { error: { error, code: code as FsErrorCode } };
}

/** Брошенный FsError — для хелперов резолва (ловится `fsErrorResponse`). */
function fsError(code: string, error: string): FsError {
  return { error, code: code as FsErrorCode };
}

/** Ответ на брошенную ошибку: FsError → по `FS_STATUS`, прочее → 500. */
function fsErrorResponse(c: Context, err: unknown): Response {
  if (err instanceof SessionFsHttpError) {
    return c.json(err.body, err.status as FsHttpStatus);
  }
  const e = err as Partial<FsError> | undefined;
  if (e && typeof e.code === 'string') {
    const status = FS_STATUS[e.code] ?? 500;
    const body: FsError = { error: e.error ?? e.code, code: e.code as FsErrorCode };
    return c.json({ error: body }, status);
  }
  return c.json(
    {
      error: {
        error: err instanceof Error ? err.message : String(err),
        code: FsErrorCode.PERMISSION_DENIED,
      },
    },
    500,
  );
}

/**
 * Контейнмент пути: `null` — путь вне `base` (лексически или через симлинк).
 * Проверка не бросает: вызывающий решает, отказ это (`/stat` → `exists:false`).
 */
function resolveContained(base: string, requested: string): string | null {
  const trimmed = (requested || '').trim();
  const full = trimmed === '' ? base : resolve(base, trimmed);
  const rel = relative(base, full);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  if (!isInsideReal(base, full)) return null;
  return full;
}

/**
 * Рекурсивный обход workspace: только файлы, без скрытых (`.…`), без
 * `node_modules`, без обхода симлинков (`withFileTypes` — dirent симлинка не
 * `isDirectory` и не `isFile`). При достижении капа обход прекращается и
 * выставляется `truncated: true` (результат неполный). Ошибка чтения каталога
 * не валит обход, но помечается `failed` — такой результат не кэшируется.
 * Файлы возвращаются отсортированными asc (быстрый путь `q=''`).
 */
async function collectFiles(base: string, cap: number): Promise<FsScanResult> {
  const files: string[] = [];
  let failed = false;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop() ?? '';
    const dirEntries = await readdir(relDir ? join(base, relDir) : base, { withFileTypes: true })
      .catch(() => {
        failed = true;
        return null;
      });
    if (!dirEntries) continue;
    for (const entry of dirEntries) {
      const name = entry.name;
      if (name.startsWith('.')) continue; // скрытые (.git/.worktrees/любые)
      const relPath = relDir ? `${relDir}/${name}` : name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(name)) stack.push(relPath);
        continue;
      }
      if (!entry.isFile()) continue; // симлинки и прочие — не обходим
      if (files.length >= cap) return { files: sortFsPaths(files), truncated: true, failed };
      files.push(relPath);
    }
  }
  return { files: sortFsPaths(files), truncated: false, failed };
}

/** Группа ранжирования совпадения (0 — basename с префикса, 1 — содержит, 2 — путь). */
function matchRank(relPath: string, needle: string): number {
  if (needle === '') return 0;
  const base = relPath.slice(relPath.lastIndexOf('/') + 1).toLowerCase();
  if (base.startsWith(needle)) return 0;
  if (base.includes(needle)) return 1;
  return 2;
}

/** `limit` у `GET /search`: по умолчанию 50, клэмп 1..200 (мусор → дефолт). */
function parseSearchLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_FS_SEARCH_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FS_SEARCH_LIMIT;
  return Math.min(MAX_FS_SEARCH_LIMIT, Math.max(1, Math.trunc(parsed)));
}

/** Состояние одного пути для `GET /stat`: отказ и отсутствие неотличимы. */
async function statEntry(base: string, requested: string): Promise<FsStatEntry> {
  const missing: FsStatEntry = { path: requested, exists: false, isFile: false, kind: null };
  const full = resolveContained(base, requested);
  if (!full) return missing;
  try {
    const s = await stat(full);
    const isFile = s.isFile();
    return {
      path: requested,
      exists: true,
      isFile,
      kind: isFile ? fileKind(requested) : null,
    };
  } catch {
    return missing;
  }
}

/**
 * Фабрика роутов поиска/stat (`GET /search`, `GET /stat`). Монтируется на
 * `/api/v2/fs` рядом с `createFsRoutes` (пути не пересекаются).
 */
export function createFsSearchRoutes(
  auth: FsRoutesAuth,
  workspacesRoot?: string,
  opts: FsSearchRoutesOptions = {},
): Hono {
  const app = new Hono();
  // Плоский root (standalone/legacy): как у `createFsRoutes`.
  const root = resolve(workspacesRoot || process.cwd());
  const getProjectWorkspace = opts.getProjectWorkspace;
  const requireProjectId = opts.requireProjectId === true;
  const authorizeProject = opts.authorizeProject;
  const maxScanFiles =
    opts.maxScanFiles && opts.maxScanFiles > 0
      ? Math.floor(opts.maxScanFiles)
      : MAX_FS_SEARCH_SCAN;
  const sessionScope = opts.sessionScope;
  // Кэш обхода — экземпляр на фабрику (не модульный синглтон).
  const searchIndex = opts.fsSearchCache === false ? null : new FsSearchIndex(opts.fsSearchCache ?? {});
  if (searchIndex && opts.subscribeFsChanged) {
    opts.subscribeFsChanged((change) => {
      searchIndex.invalidateProject(change.projectId);
    });
  }

  /**
   * ADR-052: проектная проекция service-key — `undefined` значит «проект
   * разрешён» (или это не service-key), иначе готовый `403 PROJECT_FORBIDDEN`.
   * Вызывается **первой** строкой обработчика: до `authorizeProject` и до ФС.
   * Отложить проверку на `sessionScope` можно только когда он реально
   * сконфигурирован — иначе `session_id` игнорируется (fail-closed).
   */
  const projectionDenied = (c: Context, projectId?: string): Response | undefined =>
    projectId === undefined && sessionScope !== undefined && readFsSessionId(c) !== undefined
      ? undefined
      : checkServiceProjectProjection(c, projectId);

  /** ADR-089 (P0): нет доступа к проекту → 403 `FORBIDDEN` (fail-closed). */
  const ensureProjectAccess = async (c: Context, projectId: string): Promise<void> => {
    if (!authorizeProject) return;
    const allowed = await authorizeProject(c, projectId).catch(() => false);
    if (!allowed) throw fsError('FORBIDDEN', 'Доступ к проекту запрещён');
  };

  /**
   * База для путей: workspace проекта (project-aware) либо плоский root.
   * Managed (`requireProjectId`) без `project_id` → 400; standalone без проекта → root.
   */
  const resolveBase = async (
    c: Context,
    projectId: string | undefined,
    sessionId?: string,
  ): Promise<{ base: string; projectId: string | undefined }> => {
    if (sessionId && sessionScope) {
      const scoped = await sessionScope(c, sessionId, projectId);
      return { base: scoped.base, projectId: scoped.projectId ?? projectId };
    }
    if (getProjectWorkspace && projectId) {
      await ensureProjectAccess(c, projectId);
      const dir = await getProjectWorkspace(projectId);
      if (dir) return { base: dir, projectId };
      if (requireProjectId) {
        throw fsError(FsErrorCode.WORKSPACE_NOT_SET, 'Workspace не задан для проекта');
      }
      return { base: root, projectId };
    }
    if (requireProjectId) throw fsError(FsErrorCode.PERMISSION_DENIED, 'project_id обязателен');
    return { base: root, projectId };
  };

  // GET /search — поиск файлов workspace по подстроке относительного пути
  app.get('/search', auth.requireAuth, async (c) => {
    const projectId = c.req.query('project_id');
    const sessionId = readFsSessionId(c);
    // ADR-052: проекция `allowedProjects` — до RBAC и до ФС.
    const denied = projectionDenied(c, projectId);
    if (denied) return denied;
    const q = c.req.query('q') ?? '';
    const limit = parseSearchLimit(c.req.query('limit'));

    try {
      const { base, projectId: effectiveProjectId } = await resolveBase(c, projectId, sessionId);
      const scan = searchIndex
        ? await searchIndex.getOrScan(base, effectiveProjectId ?? null, () => collectFiles(base, maxScanFiles))
        : await collectFiles(base, maxScanFiles);
      const needle = q.toLowerCase();
      const entries: FsSearchEntry[] = [];
      let truncated = scan.truncated;
      if (needle === '') {
        // Быстрый путь: список уже отсортирован asc — без filter/rank/sort.
        truncated = truncated || scan.files.length > limit;
        for (const path of scan.files.slice(0, limit)) entries.push({ path, kind: fileKind(path) });
      } else {
        const matched = scan.files.filter((p) => p.toLowerCase().includes(needle));
        const ranked = matched
          .map((path) => ({ path, rank: matchRank(path, needle) }))
          .sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        truncated = truncated || ranked.length > limit;
        for (const { path } of ranked.slice(0, limit)) entries.push({ path, kind: fileKind(path) });
      }
      const body: FsSearchResponse = { entries, truncated };
      return c.json(body);
    } catch (err) {
      return fsErrorResponse(c, err);
    }
  });

  // GET /stat — пакетная проверка существования путей (`path` повторяется)
  app.get('/stat', auth.requireAuth, async (c) => {
    const projectId = c.req.query('project_id');
    const sessionId = readFsSessionId(c);
    // ADR-052: проекция `allowedProjects` — до RBAC и до ФС.
    const denied = projectionDenied(c, projectId);
    if (denied) return denied;
    const paths = c.req.queries('path') ?? [];
    if (paths.length > MAX_FS_STAT_PATHS) {
      return c.json(
        makeFsError('VALIDATION_ERROR', `Слишком много путей (максимум ${MAX_FS_STAT_PATHS})`),
        400,
      );
    }

    try {
      const { base } = await resolveBase(c, projectId, sessionId);
      const entries = await Promise.all(paths.map((p) => statEntry(base, p)));
      const body: FsStatResponse = { entries };
      return c.json(body);
    } catch (err) {
      return fsErrorResponse(c, err);
    }
  });

  return app;
}
