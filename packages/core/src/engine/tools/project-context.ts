import { readdir, access } from 'node:fs/promises';
import { join, isAbsolute, normalize, resolve } from 'node:path';
import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type { ToolDefinition, ToolContext, Project, GitRepoConfig } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import { runGit } from './git.js';
import { parentSessionIdOf } from './session-scope.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { resolveExecutionPort } from '../../execution/tool-port.js';
import type { ExecutionPort } from '../../execution/ports/index.js';

interface ProjectContextExtra {
  sessionManager?: SessionManager;
  projectStore?: ProjectStoreLike;
  sessionId?: string;
  /** Корень каталога workspaces для резолва относительного project.workspace (ADR-014). */
  workspacesRoot?: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '__pycache__']);

/**
 * Резолвит рабочий каталог проекта: абсолютный workspace возвращается как есть
 * (normalize), относительный — относительно workspacesRoot. Без workspace —
 * fallback на рабочий каталог сессии.
 */
function resolveWorkspaceDir(
  project: Project | undefined,
  workspacesRoot: string | undefined,
  fallback: string,
): string {
  if (project?.workspace) {
    if (isAbsolute(project.workspace)) return normalize(project.workspace);
    if (workspacesRoot) return resolve(workspacesRoot, project.workspace);
    return project.workspace;
  }
  return fallback;
}

/**
 * Резолвит путь git-репозитория проекта для git-детекта: абсолютный — как есть
 * (normalize), относительный — относительно рабочего каталога проекта.
 *
 * Это **не** containment-проверка: имя однозначное (не `resolveRepoPath`),
 * чтобы будущая правка не подменила проверку из
 * `git/git-service.ts` (`resolveRepoPath` → `PATH_TRAVERSAL`). Здесь путь только
 * для чтения (`detectRepoInfo`), операций с ФС он не выполняет.
 */
function resolveRepoPathForDetection(repoPath: string, projectDir: string): string {
  return isAbsolute(repoPath) ? normalize(repoPath) : resolve(projectDir, repoPath);
}

interface RepoInfo {
  path: string;
  isRepo: boolean;
  branch?: string;
  remoteUrl?: string;
  hasChanges: boolean;
  lastCommit?: string;
}

/**
 * ADR-077: git-детект идёт через порт исполнения (`ctx.extra.executionPort`),
 * иначе — inline-фоллбэк (`resolveExecutionPort`). Порт внедряется оркестратором,
 * поэтому в split-режиме детект поедет в исполнителя, а не в control plane.
 */
async function detectRepoInfo(
  dir: string,
  signal?: AbortSignal,
  execution?: ExecutionPort,
): Promise<RepoInfo | null> {
  let isRepo = false;
  try {
    await access(join(dir, '.git'));
    isRepo = true;
  } catch {
    return null;
  }

  const info: RepoInfo = { path: dir, isRepo, hasChanges: false };

  try {
    const branch = (await runGit(['branch', '--show-current'], dir, signal, undefined, execution)).stdout.trim();
    if (branch) info.branch = branch;
  } catch {
    // ветку не определить — пропускаем
  }

  try {
    const remoteUrl = (await runGit(['remote', 'get-url', 'origin'], dir, signal, undefined, execution)).stdout.trim();
    if (remoteUrl) info.remoteUrl = remoteUrl;
  } catch {
    // remote не настроен — пропускаем
  }

  try {
    const status = (await runGit(['status', '--porcelain'], dir, signal, undefined, execution)).stdout;
    info.hasChanges = status.trim().length > 0;
  } catch {
    // статус не определить — пропускаем
  }

  try {
    const lastCommit = (await runGit(['log', '-1', '--oneline'], dir, signal, undefined, execution)).stdout.trim();
    if (lastCommit) info.lastCommit = lastCommit;
  } catch {
    // нет коммитов — пропускаем
  }

  return info;
}

async function findReposInDir(
  root: string,
  signal?: AbortSignal,
  execution?: ExecutionPort,
): Promise<RepoInfo[]> {
  const repos: RepoInfo[] = [];

  const rootRepo = await detectRepoInfo(root, signal, execution);
  if (rootRepo) repos.push(rootRepo);

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return repos;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const repo = await detectRepoInfo(join(root, entry.name), signal, execution);
    if (repo) repos.push(repo);
  }

  return repos;
}

async function loadProject(
  ctx: ToolContext,
): Promise<{ project?: Project; sessionProjectId?: string }> {
  const extra = ctx.extra as ProjectContextExtra | undefined;
  if (!extra?.projectStore) return {};

  // Проект — проект сессии разговора (у саб-агента родительской): дочерняя
  // сессия наследует тот же `projectId`, но «своя» для человека — родительская.
  const sessionId = parentSessionIdOf(ctx);
  if (!sessionId || !extra.sessionManager) return {};

  try {
    // ADR-148: нужен только `projectId` — метаданные без истории. `sessionProjectId`
    // возвращается вызывающему, чтобы `get_project_info` не читал сессию второй раз.
    const session = await extra.sessionManager.getSessionMeta(sessionId);
    const sessionProjectId = session?.projectId ?? undefined;
    if (!sessionProjectId) return { sessionProjectId };
    const project = await extra.projectStore.load(sessionProjectId);
    return { ...(project ? { project } : {}), sessionProjectId };
  } catch {
    return {};
  }
}

/** Строки git-детекта репозитория (без заголовка `- path`). */
function repoDetailLines(repo: RepoInfo): string[] {
  const lines: string[] = [];
  if (repo.branch) lines.push(sm('projectctx.repo_branch', { branch: repo.branch }));
  if (repo.remoteUrl) lines.push(sm('projectctx.repo_remote', { url: repo.remoteUrl }));
  lines.push(sm('projectctx.repo_state', { state: repo.hasChanges ? sm('projectctx.repo_state_dirty') : sm('projectctx.repo_state_clean') }));
  if (repo.lastCommit) lines.push(sm('projectctx.repo_last_commit', { commit: repo.lastCommit }));
  return lines;
}

function formatRepo(repo: RepoInfo, label?: string): string {
  return [`- ${label ?? repo.path}`, ...repoDetailLines(repo)].join('\n');
}

/**
 * ADR-076 §T6: строка записи реестра `project.repos` — относительный `path`,
 * абсолютный `destination` и метаданные (`name`/`url`/`type`/`defaultBranch`/
 * `sshKeyId`/`lastFetch`) плюс git-детект (`currentBranch`/`lastCommit`).
 */
function formatRegistryRepo(cfg: GitRepoConfig, destination: string, repo: RepoInfo | null): string {
  const lines: string[] = [`- ${cfg.path}`];
  lines.push(sm('projectctx.repo_destination', { dir: destination }));
  if (cfg.name) lines.push(sm('projectctx.repo_name', { name: cfg.name }));
  if (cfg.url) lines.push(sm('projectctx.repo_url', { url: cfg.url }));
  if (cfg.type) lines.push(sm('projectctx.repo_type', { type: cfg.type }));
  if (cfg.defaultBranch) lines.push(sm('projectctx.repo_default_branch', { branch: cfg.defaultBranch }));
  if (cfg.sshKeyId) lines.push(sm('projectctx.repo_ssh_key', { id: cfg.sshKeyId }));
  if (cfg.lastFetch) lines.push(sm('projectctx.repo_last_fetch', { time: cfg.lastFetch }));
  if (repo) {
    lines.push(...repoDetailLines(repo));
  } else {
    lines.push(sm('projectctx.repo_not_found', { path: destination }));
  }
  return lines.join('\n');
}

export const getProjectInfoTool: ToolDefinition = {
  name: 'get_project_info',
  description:
    'Get information about the current project of the session: name, path, id, and git repository if present.',
  parameters: z.object({}),
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'replay',
  async execute(_args, ctx) {
    // «Стоп» пришёл до запуска — не начинаем выполнение (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parts: string[] = [];

    const { project, sessionProjectId } = await loadProject(ctx);
    // Каталог жёстко определён проектом (project.workspace); произвольный
    // ввод пути от агента инструмент не принимает (z.object({})).
    const extra = ctx.extra as ProjectContextExtra | undefined;
    const projectDir = resolveWorkspaceDir(project, extra?.workspacesRoot, ctx.workingDir);

    // ADR-040: различаем «проекта нет» и «проект указан, но не найден».
    if (project) {
      parts.push(sm('projectctx.info_title', { name: project.name }));
      parts.push(sm('projectctx.info_id', { id: project.id }));
      if (project.workspace) parts.push(sm('projectctx.info_workspace', { dir: projectDir }));
      if (project.description) parts.push(sm('projectctx.info_description', { description: project.description }));
    } else if (sessionProjectId) {
      parts.push(sm('projectctx.not_found', { id: sessionProjectId }));
      parts.push(sm('projectctx.working_dir', { dir: ctx.workingDir }));
    } else {
      parts.push(sm('projectctx.missing'));
      parts.push(sm('projectctx.working_dir', { dir: ctx.workingDir }));
      parts.push(sm('projectctx.no_plan_hint'));
    }

    const repo = await detectRepoInfo(projectDir, ctx.abortSignal, resolveExecutionPort(ctx));
    if (repo) {
      parts.push('');
      parts.push(sm('projectctx.git_section'));
      parts.push(formatRepo(repo, projectDir));
    }

    return {
      content: parts.join('\n'),
      metadata: {
        workingDir: ctx.workingDir,
        ...(project?.workspace ? { projectWorkspace: projectDir } : {}),
      },
    };
  },
};

export const listReposTool: ToolDefinition = {
  name: 'list_repos',
  description:
    'List git repositories related to the project. If the project has configured repos — lists them, '
    + 'otherwise scans the working directory for git repositories.',
  parameters: z.object({}),
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'replay',
  async execute(_args, ctx) {
    // «Стоп» пришёл до запуска — не начинаем выполнение (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parts: string[] = [];

    const { project } = await loadProject(ctx);
    // Каталог жёстко определён проектом (project.workspace); произвольный
    // ввод пути от агента инструмент не принимает (z.object({})).
    const extra = ctx.extra as ProjectContextExtra | undefined;
    const projectDir = resolveWorkspaceDir(project, extra?.workspacesRoot, ctx.workingDir);
    // ADR-077: git-детект — через внедрённый порт исполнения.
    const execution = resolveExecutionPort(ctx);

    if (project?.repos && project.repos.length > 0) {
      parts.push(sm('projectctx.repos_title', { name: project.name }));
      for (const repoCfg of project.repos) {
        // Относительные пути репозиториев резолвим относительно рабочего
        // каталога проекта: `destination` — абсолютный путь внутри workspace,
        // git-детект ищет в правильном месте (ADR-076).
        const destination = resolveRepoPathForDetection(repoCfg.path, projectDir);
        const repo = await detectRepoInfo(destination, ctx.abortSignal, execution);
        parts.push(formatRegistryRepo(repoCfg, destination, repo));
      }
    } else {
      const repos = await findReposInDir(projectDir, ctx.abortSignal, execution);
      if (repos.length === 0) {
        return {
          content: sm('projectctx.repos_none', { dir: projectDir }),
          metadata: {
            workingDir: ctx.workingDir,
            ...(project?.workspace ? { projectWorkspace: projectDir } : {}),
            count: 0,
            i18n: i18nMeta('projectctx.repos_none', { dir: projectDir }),
          },
        };
      }
      parts.push(sm('projectctx.repos_found', { dir: projectDir }));
      for (const repo of repos) {
        parts.push(formatRepo(repo, repo.path));
      }
    }

    const count = parts.filter((line) => line.startsWith('- ')).length;
    return {
      content: parts.join('\n'),
      metadata: {
        workingDir: ctx.workingDir,
        ...(project?.workspace ? { projectWorkspace: projectDir } : {}),
        count,
      },
    };
  },
};
