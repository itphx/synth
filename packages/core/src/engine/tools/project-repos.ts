import { isAbsolute, normalize, resolve } from 'node:path';
import { z } from 'zod';
import { nowISO, ToolCapability, normalizeGitRepoConfig } from '@itphx/synth-shared';
import type {
  ToolDefinition,
  ToolContext,
  ToolResult,
  Project,
  Session,
  GitRepoConfig,
  RepoStatus,
} from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import type { EventBus } from '../../events/bus.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import { parentSessionIdOf } from './session-scope.js';
import { GitService, deriveRepoName } from '../../git/git-service.js';
import { findRepoEntry, upsertRepoEntry, type RepoRegistryInput } from '../../git/repo-registry.js';
import { inspectRepoPath } from '../../git/repo-occupancy.js';
import type { RepoOccupancyInfo } from '../../git/repo-occupancy.js';
import { isSshUrl } from '../../git/ssh-env.js';
import { isAborted, abortedResult } from './abort.js';
import { errorText } from './error-text.js';
import { msToTimeoutSec } from '../timeout.js';
import { loadWritableSessionProject } from './project-manage.js';
import { canEditProject } from './project-access.js';
import type { PrincipalExtra } from './project-resolve.js';
import { resolveSshEnvById } from './git-ssh.js';
import { buildSshKeyRequiredResult } from './ssh-keys.js';
import { t as sm, i18n as i18nMeta, type SystemMessageKey } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';

/**
 * ADR-076: тулы управления git-репозиториями проекта (clone/init/add/fetch/remove).
 * Проект и его workspace берутся из сессии — path-параметры проекта от агента не
 * принимаются; регистрация записи идёт в `project.repos` (ProjectStore.save).
 */

interface ProjectReposExtra extends PrincipalExtra {
  sessionManager?: SessionManager;
  projectStore?: ProjectStoreContract;
  sessionId?: string;
  eventBus?: EventBus;
  /** ADR-075: корень managed-workspace для резолва относительного `workspace`. */
  workspacesRoot?: string;
  /** ADR-076: git-сервис (containment + операции). */
  gitService?: GitService;
  /** ADR-076: хранилище SSH-ключей для сетевых операций. */
  sshKeyStore?: SSHKeyRepository;
}

function getExtra(ctx: ToolContext): ProjectReposExtra {
  return (ctx.extra ?? {}) as ProjectReposExtra;
}

function missingDepsError(toolName: string): ToolResult {
  return { content: sm('project.deps_unavailable', { tool: toolName }), isError: true };
}

function i18nError(key: SystemMessageKey, params?: Record<string, string>): ToolResult {
  return { content: sm(key, params), isError: true, metadata: { i18n: i18nMeta(key, params) } };
}

function toolExecError(tool: string, err: unknown): ToolResult {
  // git-слой бросает и plain-объекты `{ error, code }` — `String(err)` от них
  // дал бы `[object Object]` (см. tools/error-text.ts). Тот же текст уходит в
  // `metadata.i18n`, иначе UI рендерил бы шаблон с пустым `{error}`.
  const error = errorText(err);
  return {
    content: sm('tool.exec_error', { tool, error }),
    isError: true,
    metadata: { i18n: i18nMeta('tool.exec_error', { tool, error }) },
  };
}

type LoadedContext =
  | { ok: false; error: ToolResult }
  | { ok: true; extra: ProjectReposExtra; store: ProjectStoreContract; session: Session | null; project: Project; wsAbs: string; git: GitService };

/**
 * Общий преамбул: зависимости, проект сессии, права и абсолютный workspace.
 * `gitService`/`projectStore` обязательны — без них тул недоступен.
 */
async function loadProjectContext(ctx: ToolContext, toolName: string): Promise<LoadedContext> {
  const extra = getExtra(ctx);
  if (!extra.sessionManager || !extra.projectStore || !extra.sessionId || !extra.gitService) {
    return { ok: false, error: missingDepsError(toolName) };
  }

  const loaded = await loadWritableSessionProject(ctx);
  if (!loaded.ok) return { ok: false, error: loaded.result };
  const { session, project } = loaded;
  if (!canEditProject(session, project, extra.principal?.groups)) return { ok: false, error: i18nError('project.write_forbidden') };
  if (!project.workspace) return { ok: false, error: i18nError('project.workspace_missing') };

  const wsAbs = isAbsolute(project.workspace)
    ? normalize(project.workspace)
    : resolve(extra.workspacesRoot ?? process.cwd(), project.workspace);
  return { ok: true, extra, store: extra.projectStore, session, project, wsAbs, git: extra.gitService };
}

/** Legacy `repos` (`string[]` / `{ path }`) → `GitRepoConfig[]`. */
function normalizeRepos(project: Project): GitRepoConfig[] {
  const out: GitRepoConfig[] = [];
  for (const raw of project.repos ?? []) {
    const normalized = normalizeGitRepoConfig(raw);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Upsert записи реестра (`id` либо путь) и сохранение проекта.
 *
 * Сравнение/канонизация пути — общий шов `git/repo-registry.ts` (тот же, что у
 * HTTP-роутов): `./app` и `app` — одна запись, в реестре путь канонический.
 *
 * Правка идёт через атомарный `ProjectRepository.mutate` (реестр читается уже
 * под локом хранилища) — параллельная правка проекта другой сессией не теряется.
 * `null` — проект исчез между загрузкой контекста и записью.
 */
async function registerRepo(
  store: ProjectStoreContract,
  projectId: string,
  input: RepoRegistryInput,
): Promise<GitRepoConfig | null> {
  let entry: GitRepoConfig | undefined;
  const updated = await store.mutate(projectId, (project) => {
    const result = upsertRepoEntry(normalizeRepos(project), input);
    project.repos = result.next;
    project.updatedAt = nowISO();
    entry = result.entry;
  });
  return updated ? (entry ?? null) : null;
}

function deriveType(url?: string): 'https' | 'ssh' | undefined {
  if (!url) return undefined;
  return isSshUrl(url) ? 'ssh' : 'https';
}

/**
 * Каталог занят: три разных состояния — три разных действия (ADR-076).
 *
 * Сообщение должно подсказать следующий шаг, иначе агент повторяет клон и
 * упирается в тот же отказ.
 */
function repoOccupiedResult(relPath: string, info: RepoOccupancyInfo): ToolResult {
  switch (info.occupied) {
    case 'repo':
      return i18nError('git.repo_occupied_repo', { path: relPath });
    case 'stub':
      return i18nError('git.repo_occupied_stub', { path: relPath });
    default:
      return i18nError('git.repo_occupied_dir', {
        path: relPath,
        entries: String(info.entries ?? 0),
      });
  }
}

/**
 * Ошибка сетевой git-операции: таймаут — отдельным actionable-сообщением
 * (`git.clone_timeout`/`git.fetch_timeout`), «путь заняли во время клона» —
 * `git.repo_exists` (с путём), остальное — общим текстом.
 */
function repoOpError(tool: string, err: unknown, timeoutMs?: number, repoPath?: string): ToolResult {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  // Предел операции — из конфига инстанса (`git.cloneTimeoutMs`/`git.fetchTimeoutMs`,
  // миллисекунды). Модели показываем **секунды** (перевод на границе): единица
  // таймаутов у тулов и сообщений — секунды.
  const timeoutSec = String(msToTimeoutSec(timeoutMs ?? 0));
  if (code === 'git.clone_timeout') {
    return i18nError('git.clone_timeout', { timeout: timeoutSec });
  }
  if (code === 'git.fetch_timeout') {
    return i18nError('git.fetch_timeout', { timeout: timeoutSec });
  }
  // `NOT_FOUND` от git-слоя (`ensureRepo`): запись в реестре есть, а репозитория
  // по её пути нет (каталог удалён/очищен/никогда не был репозиторием).
  // Сообщение называет путь и следующий шаг — иначе агент повторяет fetch.
  if (code === 'NOT_FOUND' && repoPath) {
    return i18nError('git.repo_not_a_repo', { path: repoPath });
  }
  // Гонка клона: занятость проверяется до `cloneRepo`, но путь могут занять
  // между проверкой и `rename` — git-слой бросает plain-объект
  // `{ error, code: 'git.repo_exists' }`. Без маппинга он уходил бы модели
  // русским текстом без пути и следующего шага; ключ тот же, что у HTTP-роута
  // (409 `git.repo_exists`).
  if (code === 'git.repo_exists' && repoPath) {
    return i18nError('git.repo_exists', { path: repoPath });
  }
  return toolExecError(tool, err);
}

/** Публикует `project.updated` — UI обновляет список проектов/Git-вкладку. */
function publishUpdated(extra: ProjectReposExtra, ctx: ToolContext, projectId: string): void {
  // Канал сессии разговора (инвариант 27): у саб-агента — родительская.
  const sessionId = parentSessionIdOf(ctx);
  if (sessionId) extra.eventBus?.publish(sessionId, 'project.updated', { project_id: projectId });
}

/** Containment-резолв пути репозитория; traversal → i18n-ошибка. */
function safeRelPath(
  git: GitService,
  wsAbs: string,
  relPath: string,
): { ok: true; abs: string } | { ok: false; error: ToolResult } {
  try {
    return { ok: true, abs: git.resolveRepoPath(wsAbs, relPath) };
  } catch {
    return { ok: false, error: i18nError('git.repo_path_invalid', { path: relPath }) };
  }
}

const repoCloneSchema = z.object({
  url: z.string().min(1).describe('Repository URL'),
  path: z.string().optional().describe('Relative path inside the project workspace'),
  name: z.string().optional().describe('Display name of the repository'),
  branch: z.string().optional().describe('Branch to clone'),
  sshKeyId: z.string().optional().describe('SSH key id (required for SSH URLs)'),
});

export const projectRepoCloneTool: ToolDefinition = {
  name: 'project_repo_clone',
  description:
    'Clone a git repository into the current project workspace and register it in the project. '
    + 'Requires write access to the project. SSH URLs need an sshKeyId.',
  parameters: repoCloneSchema,
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { url: string; path?: string; name?: string; branch?: string; sshKeyId?: string };

    const loaded = await loadProjectContext(ctx, this.name);
    if (!loaded.ok) return loaded.error;
    const { extra, store, project, wsAbs, git } = loaded;

    const relPath = params.path || deriveRepoName(params.url);
    // ADR-076: SSH-URL без ключа — не тупик: в сообщении перечислены доступные
    // ключи (`id → name`) и назван тул `ssh_keys_list`. Стор ключей недоступен →
    // прежний текст без списка (поведение не ломается).
    if (isSshUrl(params.url) && !params.sshKeyId) {
      const hint = await buildSshKeyRequiredResult(extra.sshKeyStore, relPath);
      return hint ?? i18nError('git.ssh_key_required', { path: relPath });
    }

    const containment = safeRelPath(git, wsAbs, relPath);
    if (!containment.ok) return containment.error;
    // Занятость пути различаем по ФС (без запуска git): полноценный репозиторий
    // регистрируют, след прерванного клона удаляют, непустой каталог обходят.
    let occupancy: RepoOccupancyInfo | null;
    try {
      occupancy = await inspectRepoPath(containment.abs);
    } catch {
      // Каталог есть, но нечитаем (права) — отдельная понятная ошибка,
      // иначе git падал бы ниже невнятным текстом.
      return i18nError('git.repo_path_unreadable', { path: relPath });
    }
    if (occupancy) return repoOccupiedResult(relPath, occupancy);

    const ssh = await resolveSshEnvById(extra.sshKeyStore, params.sshKeyId, { path: relPath });
    if (ssh.error) {
      // Ключ указан, но для git-операций не пригоден (PROP-124 §3, `usages`) —
      // тот же actionable-текст, что и «ключ не задан»: список доступных ключей.
      if (ssh.error === 'git.ssh_key_required') {
        const hint = await buildSshKeyRequiredResult(extra.sshKeyStore, relPath);
        if (hint) {
          return {
            content: [sm(ssh.error, ssh.errorParams), hint.content].join('\n'),
            isError: true,
            metadata: hint.metadata,
          };
        }
      }
      return i18nError(ssh.error as SystemMessageKey, ssh.errorParams);
    }

    let repo: RepoStatus;
    try {
      repo = await git.cloneRepo(
        wsAbs,
        params.path ?? '',
        params.url,
        params.branch,
        ssh.secrets ? { secrets: ssh.secrets } : undefined,
      );
    } catch (err) {
      return repoOpError(this.name, err, git.cloneTimeoutMs, relPath);
    } finally {
      await ssh.cleanup();
    }

    const entry = await registerRepo(store, project.id, {
      path: repo.path,
      name: params.name,
      url: params.url,
      type: deriveType(params.url),
      defaultBranch: params.branch,
      sshKeyId: params.sshKeyId,
      lastFetch: nowISO(),
    });
    if (!entry) return i18nError('project.no_project');
    publishUpdated(extra, ctx, project.id);

    return {
      content: sm('project.repo_cloned', { path: repo.path }),
      metadata: { path: repo.path, id: entry.id, i18n: i18nMeta('project.repo_cloned', { path: repo.path }) },
    };
  },
};

const repoInitSchema = z.object({
  path: z.string().min(1).describe('Relative path inside the project workspace'),
  defaultBranch: z.string().optional().describe('Initial branch name'),
  name: z.string().optional().describe('Display name of the repository'),
});

export const projectRepoInitTool: ToolDefinition = {
  name: 'project_repo_init',
  description:
    'Initialize a new git repository inside the current project workspace and register it. '
    + 'Requires write access to the project.',
  parameters: repoInitSchema,
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { path: string; defaultBranch?: string; name?: string };

    const loaded = await loadProjectContext(ctx, this.name);
    if (!loaded.ok) return loaded.error;
    const { extra, store, project, wsAbs, git } = loaded;

    const containment = safeRelPath(git, wsAbs, params.path);
    if (!containment.ok) return containment.error;

    let repo: RepoStatus;
    try {
      repo = await git.initRepo(wsAbs, params.path, params.defaultBranch);
    } catch (err) {
      return toolExecError(this.name, err);
    }

    const entry = await registerRepo(store, project.id, {
      path: repo.path,
      name: params.name,
      defaultBranch: params.defaultBranch,
    });
    if (!entry) return i18nError('project.no_project');
    publishUpdated(extra, ctx, project.id);

    return {
      content: sm('project.repo_initialized', { path: repo.path }),
      metadata: { path: repo.path, i18n: i18nMeta('project.repo_initialized', { path: repo.path }) },
    };
  },
};

const repoAddSchema = z.object({
  path: z.string().min(1).describe('Relative path inside the project workspace'),
  name: z.string().optional().describe('Display name of the repository'),
  url: z.string().optional().describe('Repository URL'),
  type: z.enum(['https', 'ssh']).optional().describe('Repository transport type'),
  defaultBranch: z.string().optional().describe('Default branch name'),
  sshKeyId: z.string().optional().describe('SSH key id'),
});

export const projectRepoAddTool: ToolDefinition = {
  name: 'project_repo_add',
  description:
    'Register an existing repository (already present in the project workspace) in the project registry. '
    + 'Does not perform network operations. Requires write access to the project.',
  parameters: repoAddSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as {
      path: string; name?: string; url?: string; type?: 'https' | 'ssh'; defaultBranch?: string; sshKeyId?: string;
    };

    const loaded = await loadProjectContext(ctx, this.name);
    if (!loaded.ok) return loaded.error;
    const { extra, store, project, wsAbs, git } = loaded;

    // Containment: абсолютный/выходящий путь → i18n-ошибка.
    const containment = safeRelPath(git, wsAbs, params.path);
    if (!containment.ok) return containment.error;

    const entry = await registerRepo(store, project.id, {
      path: params.path,
      name: params.name,
      url: params.url,
      type: params.type ?? deriveType(params.url),
      defaultBranch: params.defaultBranch,
      sshKeyId: params.sshKeyId,
    });
    if (!entry) return i18nError('project.no_project');
    publishUpdated(extra, ctx, project.id);

    return {
      content: sm('project.repo_registered', { path: entry.path }),
      metadata: { path: entry.path, id: entry.id, i18n: i18nMeta('project.repo_registered', { path: entry.path }) },
    };
  },
};

const repoFetchSchema = z.object({
  id: z.string().optional().describe('Repository registry id'),
  path: z.string().optional().describe('Relative repository path inside the workspace'),
}).refine((v) => Boolean(v.id || v.path), { message: 'id or path is required' });

export const projectRepoFetchTool: ToolDefinition = {
  name: 'project_repo_fetch',
  description:
    'Fetch a registered project repository (network operation). '
    + 'Requires write access to the project.',
  parameters: repoFetchSchema,
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { id?: string; path?: string };

    const loaded = await loadProjectContext(ctx, this.name);
    if (!loaded.ok) return loaded.error;
    const { extra, store, project, wsAbs, git } = loaded;

    const repos = normalizeRepos(project);
    const entry = findRepoEntry(repos, params.id, params.path);
    if (!entry) {
      return i18nError('project.repo_not_found', { path: params.path ?? params.id ?? '' });
    }
    if (entry.url && isSshUrl(entry.url) && !entry.sshKeyId) {
      // ADR-076: как и у clone — подсказка со списком доступных ключей.
      const hint = await buildSshKeyRequiredResult(extra.sshKeyStore, entry.path);
      return hint ?? i18nError('git.ssh_key_required', { path: entry.path });
    }

    const containment = safeRelPath(git, wsAbs, entry.path);
    if (!containment.ok) return containment.error;

    const ssh = await resolveSshEnvById(extra.sshKeyStore, entry.sshKeyId, { path: entry.path });
    if (ssh.error) {
      // Ключ в записи реестра есть, но в сторе его уже нет (удалён/переименован)
      // либо он не пригоден для git-операций (PROP-124 §3, `usages`): сам по себе
      // текст отказа не подсказывает, что делать, — добавляем список доступных ключей.
      if (ssh.error === 'sshkey.not_found' || ssh.error === 'git.ssh_key_required') {
        const hint = await buildSshKeyRequiredResult(extra.sshKeyStore, entry.path);
        if (hint) {
          return {
            content: [sm(ssh.error, ssh.errorParams), hint.content].join('\n'),
            isError: true,
            metadata: hint.metadata,
          };
        }
      }
      return i18nError(ssh.error as SystemMessageKey, ssh.errorParams);
    }

    try {
      await git.fetchRepo(wsAbs, entry.path, ssh.secrets ? { secrets: ssh.secrets } : undefined);
    } catch (err) {
      return repoOpError(this.name, err, git.fetchTimeoutMs, entry.path);
    } finally {
      await ssh.cleanup();
    }

    const updated: GitRepoConfig = { ...entry, lastFetch: nowISO() };
    // Атомарная правка реестра: запись ищется заново под локом хранилища
    // (соседняя сессия могла изменить реестр, пока шёл fetch).
    const saved = await store.mutate(project.id, (target) => {
      const current = normalizeRepos(target);
      const idx = current.findIndex((r) => r.id === updated.id);
      if (idx >= 0) current[idx] = { ...current[idx]!, lastFetch: updated.lastFetch };
      target.repos = current;
      target.updatedAt = nowISO();
    });
    if (!saved) return i18nError('project.no_project');
    publishUpdated(extra, ctx, project.id);

    return {
      content: sm('project.repo_fetched', { path: entry.path }),
      metadata: { path: entry.path, lastFetch: updated.lastFetch, i18n: i18nMeta('project.repo_fetched', { path: entry.path }) },
    };
  },
};

const repoRemoveSchema = z.object({
  id: z.string().optional().describe('Repository registry id'),
  path: z.string().optional().describe('Relative repository path inside the workspace'),
}).refine((v) => Boolean(v.id || v.path), { message: 'id or path is required' });

export const projectRepoRemoveTool: ToolDefinition = {
  name: 'project_repo_remove',
  description:
    'Remove a repository from the project registry (the local directory is NOT deleted). '
    + 'Requires write access to the project.',
  parameters: repoRemoveSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { id?: string; path?: string };

    const loaded = await loadProjectContext(ctx, this.name);
    if (!loaded.ok) return loaded.error;
    const { extra, store, project } = loaded;

    const repos = normalizeRepos(project);
    const entry = findRepoEntry(repos, params.id, params.path);
    if (!entry) {
      return i18nError('project.repo_not_found', { path: params.path ?? params.id ?? '' });
    }

    // deleteLocal не поддерживаем — локальный каталог не удаляем. Правка реестра
    // атомарна: удаляем запись из актуального состояния под локом хранилища.
    const saved = await store.mutate(project.id, (target) => {
      target.repos = normalizeRepos(target).filter((r) => r.id !== entry.id);
      target.updatedAt = nowISO();
    });
    if (!saved) return i18nError('project.no_project');
    publishUpdated(extra, ctx, project.id);

    return {
      content: sm('project.repo_removed', { path: entry.path }),
      metadata: { path: entry.path, i18n: i18nMeta('project.repo_removed', { path: entry.path }) },
    };
  },
};
