import { z } from 'zod';
import {
  nowISO,
  ToolCapability,
  PROJECT_ICON_KEYS,
  PROJECT_COLOR_KEYS,
  isProjectIconKey,
  isProjectColorKey,
  normalizeProjectInvariants,
  renderProjectInvariants,
} from '@itphx/synth-shared';
import type {
  ToolDefinition,
  ToolContext,
  ToolResult,
  Project,
  ProjectLogEntry,
  Session,
  WorkspaceOutsideRootPolicy,
} from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import { provisionWorkspace, normalizeWorkspace } from '../workspace-provision.js';
import { isAborted, abortedResult } from './abort.js';
import { parentSessionIdOf } from './session-scope.js';
import { canEditProject, resolveSessionUserId } from './project-access.js';
import {
  type PrincipalExtra,
  candidateSummary,
  formatProjectCandidates,
  projectRoleLabel,
  resolveProjectRef,
  resolveViewer,
} from './project-resolve.js';
import { t as sm, i18n as i18nMeta, type SystemMessageKey } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { isRemoteRef, toRemoteRef } from '../../remote/aggregate.js';
import { RemoteError } from '../../remote/types.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { embedMultiline } from '../markdown.js';
import {
  ProjectLogService,
  ProjectLogEntryNotFoundError,
  ProjectLogLimitExceededError,
  ProjectLogValidationError,
} from '../project/log-service.js';
import {
  ProjectInvariantsService,
  ProjectInvariantsLimitExceededError,
  ProjectInvariantsValidationError,
  ProjectInvariantNotFoundError,
  type ProjectInvariantsState,
} from '../project/invariants-service.js';
import { publishProjectUpdated } from '../project/events.js';
// PROP-141 (Часть D): единая модель переноса сессии — блокеры, согласие и
// порядок эффектов считает сервис (единственный шов), агентский путь только
// сообщает о блокерах.
import {
  SessionMoveError,
  hasAttachedStateBlockers,
  summarizeAttachedState,
  type AttachedState,
  type SessionMoveEffect,
  type SessionMoveService,
} from '../../sessions/move-service.js';

export interface ProjectManageExtra extends PrincipalExtra {
  sessionManager?: SessionManager;
  projectStore?: ProjectStoreContract;
  sessionId?: string;
  eventBus?: EventBus;
  /** ADR-075: корень managed-workspace для резолва относительного `workspace`. */
  workspacesRoot?: string;
  /** ADR-075: managed-режим (backend) — строгая проверка пути workspace. */
  workspaceManaged?: boolean;
  /** ADR-075: политика абсолютного workspace вне `workspacesRoot`. */
  getWorkspaceOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>;
  /** Workstream A1: клиент удалённого backend (гибрид) для attach-проверок. */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * PROP-141 (Часть D): сервис переноса сессии между проектами.
   *
   * Задан — перенос идёт через него (блокеры → отказ с подсказкой «останови
   * ресурсы и повтори»). Не задан — прежнее поведение (перенос без проверки
   * блокеров; в инстансах без сервиса переноса это осознанный остаток).
   */
  moveService?: SessionMoveService;
}

/**
 * Итог привязки сессии к проекту.
 *
 * `ok: false` — перенос заблокирован привязанным состоянием (PROP-141,
 * Часть D): запись сессии **не меняется**.
 */
export type AttachSessionOutcome =
  | { ok: true; worktreeDetached: boolean; effects?: SessionMoveEffect[]; moved?: string[] }
  | { ok: false; reason: 'blocked'; code: string; state: AttachedState };

/** Извлекает зависимости для project_create / project_attach из ctx.extra. */
export function getSessionExtra(ctx: ToolContext): ProjectManageExtra {
  return (ctx.extra ?? {}) as ProjectManageExtra;
}

/** Резолв политики workspace вне root (дефолт — `confirm`). */
async function resolveOutsideRootPolicy(extra: ProjectManageExtra): Promise<WorkspaceOutsideRootPolicy> {
  return (await extra.getWorkspaceOutsideRootPolicy?.()) ?? 'confirm';
}

/** i18n-ключ ошибки provisioning workspace по коду результата. */
function workspaceErrorKey(code: string): SystemMessageKey {
  switch (code) {
    case 'WORKSPACE_OUTSIDE_ROOT_DENIED':
      return 'project.workspace_denied';
    case 'WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED':
      return 'project.workspace_confirm_required';
    case 'WORKSPACE_CREATE_FAILED':
      return 'project.workspace_create_error';
    default:
      return 'project.workspace_invalid';
  }
}

/** Единый isError-результат ошибки provisioning workspace (с i18n-метаданными). */
function workspaceErrorResult(code: string, message: string) {
  const key = workspaceErrorKey(code);
  const params = key === 'project.workspace_create_error' ? { error: message } : undefined;
  return {
    content: sm(key, params),
    isError: true as const,
    metadata: { i18n: i18nMeta(key, params) },
  };
}

/**
 * Привязывает сессию к проекту (ADR-040): ставит projectId, сбрасывает
 * planApproved (план берётся от нового проекта) и публикует session.moved.
 *
 * ADR-114 §3.4: привязка к worktree **снимается** — worktree принадлежит
 * старому проекту, а чужая привязка дала бы сессии каталог вне её проекта.
 * Факт снятия виден в событии `session.moved` (`worktree_detached`) и в ответе
 * тула (`worktree_detached` в metadata).
 *
 * PROP-141 (Часть D): если задан `moveService` — перенос идёт через него
 * (единый шов): привязанное состояние сессии блокирует перенос, а согласие
 * даёт только человек (агент его не даёт). Без сервиса — прежнее поведение.
 */
export async function attachSessionToProject(
  sessionManager: SessionManager,
  projectStore: ProjectStoreContract,
  eventBus: EventBus | undefined,
  sessionId: string,
  projectId: string,
  options?: { moveService?: SessionMoveService; actor?: string },
): Promise<AttachSessionOutcome> {
  const moveService = options?.moveService;
  if (moveService) {
    try {
      const result = await moveService.move({
        sessionId,
        targetProjectId: projectId,
        ...(options?.actor ? { actor: options.actor } : {}),
      });
      return {
        ok: true,
        worktreeDetached: result.effects.some(
          (effect) => effect.kind === 'worktree' && effect.action === 'detached',
        ),
        effects: result.effects,
        moved: result.moved,
      };
    } catch (err) {
      if (err instanceof SessionMoveError && err.state) {
        return { ok: false, reason: 'blocked', code: err.code, state: err.state };
      }
      throw err;
    }
  }

  let worktreeDetached = false;
  // Точечная правка метаданных: полная запись снимка затирала параллельные
  // точечные записи истории. `touchUpdatedAt:false` — паритет: прежний
  // `withLock`+`saveSession` время сессии не двигал.
  const attached = await sessionManager.mutateMeta(sessionId, (meta) => {
    meta.projectId = projectId;
    meta.planApproved = false;
    // ADR-114: привязка к worktree принадлежит проекту — перенос её снимает.
    if (meta.worktree) {
      meta.worktree = undefined;
      worktreeDetached = true;
    }
  }, { touchUpdatedAt: false });
  // Паритет с прежним `withLock`: отсутствие сессии — ошибка, а не тихий пропуск.
  if (!attached.found) throw new Error(`Session ${sessionId} not found`);
  eventBus?.publish(sessionId, 'session.moved', {
    session_id: sessionId,
    project_id: projectId,
    ...(worktreeDetached ? { worktree_detached: true } : {}),
  });
  return { ok: true, worktreeDetached };
}

/**
 * Отказ привязки из-за привязанного состояния сессии (PROP-141, Часть D):
 * агент получает подсказку «останови ресурсы и повтори» и список счётчиков.
 * Запись сессии при этом **не меняется**.
 */
function moveBlockedResult(state: AttachedState) {
  const details = summarizeAttachedState(state);
  return {
    content: sm('project.move_blocked', { details }),
    isError: true as const,
    metadata: {
      i18n: i18nMeta('project.move_blocked', { details }),
      blocked: true,
      details,
    },
  };
}

const NO_PROJECT_LOG_ERROR = sm('project.log_no_project');
const NO_PROJECT_INVARIANTS_ERROR = sm('project.invariants_no_project');

/**
 * Загружает сессию и её проект. `project === null`, если проекта нет (или сессия
 * не найдена). `projectArchived` — проект найден, но в архиве (PROP-154 Ф1:
 * read-only; мутации запрещены — тулы возвращают `project.archived`).
 */
export async function loadSessionProject(
  ctx: ToolContext,
): Promise<{ session: Session | null; project: Project | null; projectArchived?: boolean }> {
  const extra = getSessionExtra(ctx);
  if (!extra.projectStore || !extra.sessionManager) {
    return { session: null, project: null };
  }
  // Сессия разговора (у саб-агента — родительская): проект, права и роль
  // считаются по ней, а не по внутренней дочерней сессии.
  const sessionId = parentSessionIdOf(ctx);
  if (!sessionId) return { session: null, project: null };
  try {
    // ADR-148: потребителям нужны только `projectId`/`settings`/`ownerId` —
    // метаданные без истории (ADR-148, этап 2).
    const session = await extra.sessionManager.getSessionMeta(sessionId);
    if (!session) return { session: null, project: null };
    if (!session.projectId) return { session, project: null };
    const project = await extra.projectStore.load(session.projectId);
    return { session, project, projectArchived: project?.archivedAt !== undefined };
  } catch {
    return { session: null, project: null };
  }
}


/** PROP-154 (Ф1): проект в архиве — read-only (HTTP guard + тулы). */
export function projectArchivedToolResult() {
  return {
    content: sm('project.archived'),
    isError: true as const,
    metadata: { i18n: i18nMeta('project.archived') },
  };
}

/** Отказ «у сессии нет проекта» (общий ключ `project.no_project`). */
export function noProjectResult(): ToolResult {
  return {
    content: sm('project.no_project'),
    isError: true,
    metadata: { i18n: i18nMeta('project.no_project') },
  };
}

/** Итог `loadWritableSessionProject`: проект найден либо готовый отказ. */
export type WritableSessionProjectResult =
  | { ok: true; session: Session | null; project: Project }
  | { ok: false; result: ToolResult };

/**
 * Единый шов **пишущих** тулов проектов (PROP-154 Ф1, ADR-154
 * §«Read-only enforcement»).
 *
 * Проверка «проект в архиве» была скопирована по месту в каждом туле, поэтому
 * вместе с пишущими блокировались и читающие (`plan_read`, `project_log_read`,
 * `project_invariants_read`) — а архив означает read-only, не «нечитаемо».
 * Здесь остаётся ровно одно правило, и читающие тулы его **не** зовут:
 *
 * - проекта у сессии нет → `noProject()` (ключ ошибки — прежний у вызывающего:
 *   `project.no_project`, `project.log_no_project`, …);
 * - проект в архиве → `projectarchived` (мутации запрещены);
 * - иначе — `ok` с сессией и проектом.
 */
export async function loadWritableSessionProject(
  ctx: ToolContext,
  noProject: () => ToolResult = noProjectResult,
): Promise<WritableSessionProjectResult> {
  const { session, project, projectArchived } = await loadSessionProject(ctx);
  if (projectArchived) return { ok: false, result: projectArchivedToolResult() };
  if (!project) return { ok: false, result: noProject() };
  return { ok: true, session, project };
}

function missingDepsError(toolName: string) {
  return {
    content: sm('project.deps_unavailable', { tool: toolName }),
    isError: true as const,
    metadata: { i18n: i18nMeta('project.deps_unavailable', { tool: toolName }) },
  };
}

const projectCreateSchema = z.object({
  name: z.string().min(1).describe('Project name'),
  description: z.string().optional().describe('Project description'),
  workspace: z.string().optional().describe('Workspace path of the project'),
});

const projectAttachSchema = z.object({
  projectId: z.string().min(1).optional().describe('Id of the project to attach the session to'),
  project: z.string().min(1).optional().describe('Project id or exact name (case-insensitive)'),
}).refine((value) => Boolean(value.projectId || value.project), {
  message: 'Either projectId or project is required',
});

export const projectCreateTool: ToolDefinition = {
  name: 'project_create',
  description:
    'Create a new project and attach the current session to it. '
    + 'Use it when the task requires a plan or long-term work with files, but the session has no project yet. '
    + 'The session todo list is kept; the project plan is taken from the new project. '
    + 'Workspace: in managed mode the directory is created automatically (auto name derived from the project name); '
    + 'in standalone mode omitting `workspace` leaves the project without a working directory, so file, shell and '
    + 'git tools stay blocked by the workspace gate. An absolute path outside the allowed root cannot be set here — '
    + 'use project_workspace_set (or the UI) for that. The response reports the workspace relative to the root.',
  parameters: projectCreateSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { name: string; description?: string; workspace?: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    let session;
    try {
      // ADR-148: нужны только `ownerId`/`userId`/`settings` — метаданные без истории.
      session = await extra.sessionManager.getSessionMeta(extra.sessionId);
    } catch {
      return {
        content: sm('project.session_read_error'),
        isError: true,
        metadata: { i18n: i18nMeta('project.session_read_error') },
      };
    }
    if (!session) {
      return {
        content: sm('project.session_not_found'),
        isError: true,
        metadata: { i18n: i18nMeta('project.session_not_found') },
      };
    }

    const ownerId = session.ownerId || session.userId || 'local';

    // PROP-141 (Часть D): проверка блокеров переноса — **до** создания
    // проекта. Согласие даёт только человек, поэтому агент при живом
    // привязанном состоянии отказывает и ничего не меняет.
    if (extra.moveService) {
      const state = await extra.moveService.preview(extra.sessionId).catch(() => null);
      if (state && hasAttachedStateBlockers(state)) {
        return moveBlockedResult(state);
      }
    }

    // ADR-075: нормализация + создание каталога workspace через общий provisioning
    // (та же политика/containment, что у HTTP-роута — обход политики закрыт).
    const resolved = await provisionWorkspace(
      extra.projectStore,
      params.name,
      params.workspace,
      undefined,
      extra.workspacesRoot,
      await resolveOutsideRootPolicy(extra),
      extra.workspaceManaged === true,
    );
    if (!resolved.ok) {
      return workspaceErrorResult(resolved.code, resolved.message);
    }

    const project = extra.projectStore.create(params.name, ownerId, {
      description: params.description,
      workspace: resolved.workspace,
    });

    try {
      await extra.projectStore.save(project);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('project.save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('project.save_error', { error }) },
      };
    }

    const attachOutcome = await attachSessionToProject(
      extra.sessionManager,
      extra.projectStore,
      extra.eventBus,
      extra.sessionId,
      project.id,
      extra.moveService ? { moveService: extra.moveService, actor: ownerId } : undefined,
    );
    if (!attachOutcome.ok) {
      // Блокеры переноса (PROP-141, Часть D): проект уже создан, но сессия
      // осталась в старом проекте — сообщаем агенту, что остановить.
      return moveBlockedResult(attachOutcome.state);
    }
    const worktreeDetached = attachOutcome.worktreeDetached;

    const summary = {
      id: project.id,
      name: project.name,
      workspace: project.workspace ?? null,
      // ADR-114: привязка к worktree снята (привязка принадлежит проекту).
      ...(worktreeDetached ? { worktree_detached: true } : {}),
    };
    return {
      content: sm('project.created', { name: project.name, json: JSON.stringify(summary) }),
      metadata: {
        ...summary,
        i18n: i18nMeta('project.created', { name: project.name, json: JSON.stringify(summary) }),
      },
    };
  },
};

async function fetchRemoteProjectsForAttach(
  client: RemoteBackendClient,
): Promise<{ items: Array<Record<string, unknown>> } | { offline: true }> {
  try {
    const all = await client.listAllProjects();
    return { items: all.items };
  } catch (err) {
    if (err instanceof RemoteError) return { offline: true };
    return { offline: true };
  }
}

function remoteMatchesByName(
  items: Array<Record<string, unknown>>,
  name: string,
): Array<Record<string, unknown>> {
  const needle = name.trim().toLowerCase();
  return items.filter((item) => String(item.name ?? '').trim().toLowerCase() === needle);
}

interface HybridCandidate {
  origin: 'local' | 'remote';
  id: string;
  name: string;
  workspace: string | null;
}

function candidateLine(candidate: HybridCandidate): string {
  const workspace = candidate.workspace ? `, workspace: ${candidate.workspace}` : '';
  return `- ${candidate.origin}: ${candidate.name} (${candidate.id}${workspace})`;
}

function crossInstanceResult(
  name: string,
  id: string,
  candidates?: HybridCandidate[],
) {
  return {
    content: sm('project.cross_instance', { name, id }),
    isError: true as const,
    metadata: {
      cross_instance: true,
      project_id: id,
      ...(candidates && candidates.length > 0 ? { candidates } : {}),
      i18n: i18nMeta('project.cross_instance', { name, id }),
    },
  };
}

function hybridAmbiguousResult(name: string, candidates: HybridCandidate[]) {
  const items = candidates.map(candidateLine).join('\n');
  return {
    content: sm('project.hybrid_ambiguous', { name, items }),
    isError: true as const,
    metadata: {
      ambiguous: true,
      hybrid: true,
      candidates,
      i18n: i18nMeta('project.hybrid_ambiguous', { name, items }),
    },
  };
}

export const projectAttachTool: ToolDefinition = {
  name: 'project_attach',
  description:
    'Move/attach the current session to a project by id or exact name. If you only know the name, '
    + 'call list_projects or pass `project`; ambiguity returns candidates. When both `projectId` and '
    + '`project` are given, `projectId` wins. The session todo list is kept; the project plan is taken '
    + 'from the target project. Errors if the project does not exist or write access is denied. '
    + 'If the target project has no workspace, file/shell/git tools stay blocked until '
    + 'project_workspace_set is called (the response reports the warning).',
  parameters: projectAttachSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { projectId?: string; project?: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const client = extra.getRemoteClient?.() ?? null;
    const ref = params.projectId ?? params.project!;

    // Cross-world move не поддерживается: ссылка `remote:` — не привязываем.
    if (isRemoteRef(ref)) {
      return crossInstanceResult(ref, ref);
    }

    let project: Project | null = null;
    if (params.projectId) {
      // Явный id — приоритетный путь (совместимость с прежним вызовом).
      try {
        project = await extra.projectStore.load(params.projectId);
      } catch {
        return {
          content: sm('project.read_error'),
          isError: true,
          metadata: { i18n: i18nMeta('project.read_error') },
        };
      }
      if (!project) {
        return { content: sm('project.not_found', { id: params.projectId }), isError: true, metadata: { i18n: i18nMeta('project.not_found', { id: params.projectId }) } };
      }
      if (project.archivedAt !== undefined) return projectArchivedToolResult();
    } else {
      // Имя (или id, если агент передал его в `project`) — общий резолвер:
      // точное совпадение без учёта регистра; неоднозначность — кандидаты.
      const viewer = await resolveViewer(ctx, extra);
      const resolved = await resolveProjectRef(extra.projectStore, params.project!, viewer);
      if (resolved.status === 'not_found') {
        if (client) {
          const remote = await fetchRemoteProjectsForAttach(client);
          if ('offline' in remote) {
            return {
              content: sm('project.query_not_found', { name: params.project! }),
              isError: true,
              metadata: {
                found: false,
                remote_offline: true,
                i18n: i18nMeta('project.query_not_found', { name: params.project! }),
              },
            };
          }
          const matches = remoteMatchesByName(remote.items, params.project!);
          if (matches.length > 0) {
            const candidates: HybridCandidate[] = matches.map((item) => ({
              origin: 'remote',
              id: toRemoteRef(String(item.id ?? '')),
              name: String(item.name ?? ''),
              workspace: typeof item.workspace === 'string' ? item.workspace : null,
            }));
            return crossInstanceResult(params.project!, candidates[0]!.id, candidates);
          }
        }
        return {
          content: sm('project.query_not_found', { name: params.project! }),
          isError: true,
          metadata: {
            found: false,
            i18n: i18nMeta('project.query_not_found', { name: params.project! }),
          },
        };
      }
      if (resolved.status === 'ambiguous') {
        const items = formatProjectCandidates(resolved.candidates);
        return {
          content: sm('project.query_ambiguous', { name: params.project!, items }),
          isError: true,
          metadata: {
            ambiguous: true,
            candidates: resolved.candidates.map(candidateSummary),
            i18n: i18nMeta('project.query_ambiguous', { name: params.project!, items }),
          },
        };
      }
      project = resolved.project;
      // PROP-154 (Ф1): архивный проект — read-only: привязка сессии (запись
      // `projectId`) запрещена. Проверку пишущий тул делает сам — резолвер не
      // знает, зачем тул спросил проект (чтение архивного легально).
      if (project.archivedAt !== undefined) return projectArchivedToolResult();

      // Локальный проект найден: при доступном remote-мире проверяем одноимённый
      // удалённый проект — молча привязывать к локальному нельзя.
      if (client) {
        const remote = await fetchRemoteProjectsForAttach(client);
        if (!('offline' in remote)) {
          const matches = remoteMatchesByName(remote.items, project.name);
          if (matches.length > 0) {
            const candidates: HybridCandidate[] = [
              {
                origin: 'local',
                id: project.id,
                name: project.name,
                workspace: project.workspace ?? null,
              },
              ...matches.map((item) => ({
                origin: 'remote' as const,
                id: toRemoteRef(String(item.id ?? '')),
                name: String(item.name ?? ''),
                workspace: typeof item.workspace === 'string' ? item.workspace : null,
              })),
            ];
            return hybridAmbiguousResult(project.name, candidates);
          }
        }
      }
    }

    // Безопасность (ADR-075/D5): привязка сессии к чужому проекту выдаёт агенту его
    // workspace — чтение/запись файлов. Проверяем права на целевой проект тем же
    // механизмом, что и запись проектных данных (`canEditProject`: owner/EDITOR;
    // глобальные роли LEAD/ADMIN в core недоступны — известное ограничение core).
    let session: Session | null = null;
    try {
      // ADR-148: нужны только права (`ownerId`/`userId`) и `projectId` —
      // метаданные без истории.
      session = await extra.sessionManager.getSessionMeta(extra.sessionId);
    } catch {
      return {
        content: sm('project.session_read_error'),
        isError: true,
        metadata: { i18n: i18nMeta('project.session_read_error') },
      };
    }
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    const userId = resolveSessionUserId(session) ?? 'local';
    // PROP-133 §1: роль — из единого резолвера (группы принципала — Ф2).
    const myRole = projectRoleLabel(project, userId, extra.principal?.groups);
    // Идемпотентность: сессия уже в этом проекте — ничего не меняем и
    // `session.moved` не публикуем (иначе клиенты/хабы получат ложный перенос).
    if (session?.projectId === project.id) {
      return attachResult(project, myRole, { sameProject: true });
    }

    const attachOutcome = await attachSessionToProject(
      extra.sessionManager,
      extra.projectStore,
      extra.eventBus,
      extra.sessionId,
      project.id,
      extra.moveService ? { moveService: extra.moveService, actor: userId } : undefined,
    );
    if (!attachOutcome.ok) {
      // PROP-141 (Часть D): блокеры переноса — запись сессии не меняется.
      return moveBlockedResult(attachOutcome.state);
    }

    return attachResult(project, myRole, { worktreeDetached: attachOutcome.worktreeDetached });
  },
};

/**
 * Ответ `project_attach`: id/name/workspace/`my_role` + факт снятия привязки к
 * worktree и предупреждение об отсутствии workspace (file/shell/git-тулы
 * останутся недоступны до `project_workspace_set`).
 */
function attachResult(
  project: Project,
  myRole: 'OWNER' | 'EDITOR' | 'VIEWER' | null,
  flags: { worktreeDetached?: boolean; sameProject?: boolean },
) {
  const workspace = project.workspace ?? null;
  const hasWorkspace = Boolean(project.workspace);
  const key = hasWorkspace ? 'project.attached' : 'project.attached_no_workspace';
  const params = { name: project.name };
  return {
    content: sm(key, params),
    metadata: {
      id: project.id,
      name: project.name,
      workspace,
      my_role: myRole,
      ...(flags.worktreeDetached ? { worktree_detached: true } : {}),
      ...(flags.sameProject ? { same_project: true } : {}),
      ...(hasWorkspace ? {} : { warning: 'project_has_no_workspace' as const }),
      i18n: i18nMeta(key, params),
    },
  };
}

const projectUpdateSchema = z.object({
  name: z.string().min(1).optional().describe('New project name'),
  description: z.string().optional().describe('New project description'),
  icon: z.enum(PROJECT_ICON_KEYS).nullable().optional()
    .describe(`Project icon key. Allowed: ${PROJECT_ICON_KEYS.join(', ')}`),
  color: z.enum(PROJECT_COLOR_KEYS).nullable().optional()
    .describe(`Project color key (palette a1..a16). Allowed: ${PROJECT_COLOR_KEYS.join(', ')}`),
});

/** Понятная ошибка невалидного значения метаданных проекта (i18n + допустимые ключи). */
function invalidMetaResult(
  key: 'project.invalid_icon' | 'project.invalid_color',
  value: unknown,
  allowed: readonly string[],
) {
  const params = { value: String(value), allowed: allowed.join(', ') };
  return {
    content: sm(key, params),
    isError: true as const,
    metadata: { i18n: i18nMeta(key, params) },
  };
}

export const projectUpdateTool: ToolDefinition = {
  name: 'project_update',
  description:
    'Update the current project of the session (name, description, icon, color). '
    + 'Only the provided fields are changed. Requires write access to the project.',
  parameters: projectUpdateSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);

    // Понятное сообщение с перечнем допустимых ключей (до общего argError схемы).
    const rawArgs = (args ?? {}) as Record<string, unknown>;
    if (rawArgs.icon !== undefined && rawArgs.icon !== null && !isProjectIconKey(rawArgs.icon)) {
      return invalidMetaResult('project.invalid_icon', rawArgs.icon, PROJECT_ICON_KEYS);
    }
    if (rawArgs.color !== undefined && rawArgs.color !== null && !isProjectColorKey(rawArgs.color)) {
      return invalidMetaResult('project.invalid_color', rawArgs.color, PROJECT_COLOR_KEYS);
    }

    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { name?: string; description?: string; icon?: string | null; color?: string | null };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(ctx);
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    // ADR-075/D5: менять проект вправе только владелец/редактор (до мутации).
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    let updated: Project | null;
    try {
      // Атомарный read-modify-write: правка и запись под локом хранилища
      // (иначе параллельное изменение проекта в другой сессии теряется).
      updated = await extra.projectStore.mutate(project.id, (target) => {
        if (params.name !== undefined) target.name = params.name;
        if (params.description !== undefined) target.description = params.description;
        if (params.icon !== undefined) target.icon = params.icon ?? undefined;
        if (params.color !== undefined) target.color = params.color ?? undefined;
        target.updatedAt = nowISO();
      });
    } catch (err) {
      return {
        content: sm('project.save_error', { error: err instanceof Error ? err.message : String(err) }),
        isError: true,
        metadata: { i18n: i18nMeta('project.save_error', { error: err instanceof Error ? err.message : String(err) }) },
      };
    }
    if (!updated) {
      return { content: sm('project.no_project'), isError: true, metadata: { i18n: i18nMeta('project.no_project') } };
    }

    // Событие — в канал сессии разговора (инвариант 27): у саб-агента это
    // родительская сессия, иначе UI родителя не обновил бы проект.
    const sessionId = parentSessionIdOf(ctx) ?? '';
    extra.eventBus?.publish(sessionId, 'project.updated', { project_id: updated.id });

    return {
      content: sm('project.updated_ok', { name: updated.name }),
      metadata: { id: updated.id, name: updated.name, i18n: i18nMeta('project.updated_ok', { name: updated.name }) },
    };
  },
};

const projectWorkspaceSetSchema = z.object({
  workspace: z.string().min(1).describe('Project workspace path'),
  confirmOutsideRoot: z.boolean().optional().describe('Confirm a workspace outside the allowed root'),
});

export const projectWorkspaceSetTool: ToolDefinition = {
  name: 'project_workspace_set',
  description:
    'Set the working directory (workspace) of the current project. '
    + 'Managed mode: only paths inside the managed workspaces root are allowed — a path outside it is rejected '
    + '(confirmation is not supported and not applied). '
    + 'Standalone mode: an absolute path outside the root follows the confirm/deny policy; pass '
    + 'confirmOutsideRoot=true to confirm. '
    + 'An empty string, the root directory itself and degenerate paths (".", "..", "/") are rejected — clearing '
    + 'the workspace via this tool is not supported. The directory is created if missing. The response reports the '
    + 'workspace path relative to the managed root. Requires write access to the project.',
  parameters: projectWorkspaceSetSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { workspace: string; confirmOutsideRoot?: boolean };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(ctx);
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    // ADR-075/D5: смена workspace вправе только владелец/редактор (до мутации).
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    // Очистку workspace тулом не поддерживаем: пустая строка — ошибка. Путь,
    // который после нормализации не даёт имени каталога (`"."`, `".."`, `"/"`,
    // `" / "`), — тоже отказ: иначе `normalizeWorkspace` вернул бы `undefined` и
    // workspace молча **очистился** бы, а ответ сообщал бы «workspace set».
    if (!params.workspace.trim() || !normalizeWorkspace(params.workspace)) {
      return {
        content: sm('project.workspace_invalid'),
        isError: true,
        metadata: { i18n: i18nMeta('project.workspace_invalid') },
      };
    }

    const resolved = await provisionWorkspace(
      extra.projectStore,
      project.name,
      params.workspace,
      params.confirmOutsideRoot,
      extra.workspacesRoot,
      await resolveOutsideRootPolicy(extra),
      extra.workspaceManaged === true,
    );
    if (!resolved.ok) {
      return workspaceErrorResult(resolved.code, resolved.message);
    }

    // Метаданные workspace после удачного provisioning записываем атомарно:
    // проект мог измениться другой сессией, пока создавался каталог.
    let updated: Project | null;
    try {
      updated = await extra.projectStore.mutate(project.id, (target) => {
        target.workspace = resolved.workspace;
        target.updatedAt = nowISO();
      });
    } catch (err) {
      return {
        content: sm('project.save_error', { error: err instanceof Error ? err.message : String(err) }),
        isError: true,
        metadata: { i18n: i18nMeta('project.save_error', { error: err instanceof Error ? err.message : String(err) }) },
      };
    }
    if (!updated) {
      return { content: sm('project.no_project'), isError: true, metadata: { i18n: i18nMeta('project.no_project') } };
    }

    // Канал сессии разговора (инвариант 27): у саб-агента — родительская.
    const sessionId = parentSessionIdOf(ctx) ?? '';
    extra.eventBus?.publish(sessionId, 'project.updated', { project_id: updated.id });

    const dir = resolved.dir ?? resolved.workspace ?? '';
    return {
      content: sm('project.workspace_set', { dir }),
      metadata: { workspace: resolved.workspace ?? null, dir, i18n: i18nMeta('project.workspace_set', { dir }) },
    };
  },
};

const projectLogWriteSchema = z.object({
  text: z.string().min(1).describe('Log entry text (Markdown)'),
});

/**
 * project_log_write — добавить запись в журнал проекта.
 *
 * Правка идёт через доменный сервис (`engine/project/log-service.ts`) — тот
 * же, что у HTTP-роута `POST /api/v2/projects/:id/log`, поэтому лимит
 * Markdown и атомарная запись одинаковы. После записи публикуется
 * `project.updated` (`kind: 'log'`) в каналы всех сессий проекта — прежде
 * события не было, и другие клиенты узнавали о правке только при перезагрузке.
 */
export const projectLogWriteTool: ToolDefinition = {
  name: 'project_log_write',
  description:
    'Append an entry to the project work log. The log is a chronological record of work '
    + 'done in the project (stored in the project, visible in the UI). The entry text is Markdown '
    + '(limit 16 KiB). Requires the session to be attached to a project.',
  parameters: projectLogWriteSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { text: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(ctx, () => ({ content: NO_PROJECT_LOG_ERROR, isError: true }));
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    // ADR-075/D5: писать лог проекта вправе только владелец/редактор (до мутации).
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    let entry: ProjectLogEntry;
    try {
      entry = await new ProjectLogService(extra.projectStore).append(project.id, {
        text: params.text,
        author: session?.settings.agentRole || 'assistant',
        sessionId: extra.sessionId,
      });
    } catch (err) {
      if (err instanceof ProjectLogLimitExceededError || err instanceof ProjectLogValidationError) {
        return { content: err.message, isError: true };
      }
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('project.log_save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('project.log_save_error', { error }) },
      };
    }

    await publishProjectUpdated(
      { eventBus: extra.eventBus, sessionManager: extra.sessionManager },
      project.id,
      'log',
    );

    const count = (await extra.projectStore.load(project.id))?.log?.length ?? 0;
    return {
      content: sm('project.log_added', { count: String(count) }),
      metadata: { entry, count, i18n: i18nMeta('project.log_added', { count: String(count) }) },
    };
  },
};

const projectLogUpdateSchema = z.object({
  entryId: z.string().min(1).describe('Id of the log entry to update'),
  text: z.string().min(1).describe('New entry text (Markdown)'),
});

/**
 * project_log_update — изменить текст записи журнала (PROP-054).
 *
 * Правка — через доменный сервис журнала; аддитивные `updatedAt`/`updatedBy`
 * проставляются сервисом.
 */
export const projectLogUpdateTool: ToolDefinition = {
  name: 'project_log_update',
  description:
    'Update the text of an existing entry in the project work log. '
    + 'Parameters: { entryId, text }. The text is Markdown (limit 16 KiB). '
    + 'Requires the session to be attached to a project.',
  parameters: projectLogUpdateSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { entryId: string; text: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(ctx, () => ({ content: NO_PROJECT_LOG_ERROR, isError: true }));
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    let entry: ProjectLogEntry;
    try {
      entry = await new ProjectLogService(extra.projectStore).update(project.id, params.entryId, {
        text: params.text,
        updatedBy: session?.settings.agentRole || 'assistant',
      });
    } catch (err) {
      if (err instanceof ProjectLogEntryNotFoundError) {
        return { content: err.message, isError: true };
      }
      if (err instanceof ProjectLogLimitExceededError || err instanceof ProjectLogValidationError) {
        return { content: err.message, isError: true };
      }
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('project.log_save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('project.log_save_error', { error }) },
      };
    }

    await publishProjectUpdated(
      { eventBus: extra.eventBus, sessionManager: extra.sessionManager },
      project.id,
      'log',
    );

    return {
      content: sm('project.updated'),
      metadata: { entry, i18n: i18nMeta('project.updated') },
    };
  },
};

const projectLogDeleteSchema = z.object({
  entryId: z.string().min(1).describe('Id of the log entry to delete'),
});

/**
 * project_log_delete — удалить запись журнала (PROP-054).
 */
export const projectLogDeleteTool: ToolDefinition = {
  name: 'project_log_delete',
  description:
    'Delete an entry from the project work log. Parameters: { entryId }. '
    + 'Requires the session to be attached to a project.',
  parameters: projectLogDeleteSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { entryId: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(ctx, () => ({ content: NO_PROJECT_LOG_ERROR, isError: true }));
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    try {
      await new ProjectLogService(extra.projectStore).remove(project.id, params.entryId);
    } catch (err) {
      if (err instanceof ProjectLogEntryNotFoundError) {
        return { content: err.message, isError: true };
      }
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('project.log_save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('project.log_save_error', { error }) },
      };
    }

    await publishProjectUpdated(
      { eventBus: extra.eventBus, sessionManager: extra.sessionManager },
      project.id,
      'log',
    );

    return {
      content: sm('project.updated'),
      metadata: { i18n: i18nMeta('project.updated') },
    };
  },
};

export const projectLogReadTool: ToolDefinition = {
  name: 'project_log_read',
  description:
    'Return the project work log as markdown. Each line is "- {createdAt} — {text}". '
    + 'Requires the session to be attached to a project.',
  parameters: z.object({}),
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'replay',
  async execute(_args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    // PROP-154 (Ф1): архив — read-only, а не «нечитаемо»: чтение журнала разрешено.
    const { project } = await loadSessionProject(ctx);
    if (!project) {
      return { content: NO_PROJECT_LOG_ERROR, isError: true };
    }

    const log = project.log ?? [];
    if (log.length === 0) {
      return { content: sm('project.log_empty'), metadata: { count: 0, i18n: i18nMeta('project.log_empty') } };
    }

    // Многострочный текст записи — с отступом продолжения, иначе переводы
    // строк разрывают внешний список (PROP-054, «Markdown»).
    const lines = log.map((e) => embedMultiline(`- ${e.createdAt} — `, e.text, '  '));
    return {
      content: sm('project.log_list', { count: String(log.length), items: lines.join('\n') }),
      metadata: {
        count: log.length,
        i18n: i18nMeta('project.log_list', { count: String(log.length), items: lines.join('\n') }),
      },
    };
  },
};

export const projectInvariantsReadTool: ToolDefinition = {
  name: 'project_invariants_read',
  description:
    'Return the project invariants — the rules and constraints the model must follow while '
    + 'working on the project. Requires the session to be attached to a project.',
  parameters: z.object({}),
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'replay',
  async execute(_args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    // PROP-154 (Ф1): архив — read-only, а не «нечитаемо»: чтение инвариантов разрешено.
    const { project } = await loadSessionProject(ctx);
    if (!project) {
      return { content: NO_PROJECT_INVARIANTS_ERROR, isError: true };
    }

    const invariants = renderProjectInvariants(normalizeProjectInvariants(project)).trim();
    if (!invariants) {
      return { content: sm('project.invariants_empty'), metadata: { i18n: i18nMeta('project.invariants_empty') } };
    }

    return { content: invariants };
  },
};

const projectInvariantsWriteSchema = z.object({
  invariants: z.string().describe('Project invariants text (Markdown, limit 64 KiB)'),
});

/**
 * project_invariants_write — заменить текст инвариантов проекта.
 *
 * Правка — через доменный сервис (`engine/project/invariants-service.ts`):
 * лимит Markdown (64 КиБ) и last-write-wins. После записи публикуется
 * `project.updated` (`kind: 'invariants'`) — прежде события не было.
 */
export const projectInvariantsWriteTool: ToolDefinition = {
  name: 'project_invariants_write',
  description:
    'Set the project invariants — the rules and constraints the model must follow while '
    + 'working on the project. Replaces the existing value. The text is Markdown (limit 64 KiB). '
    + 'Requires the session to be attached to a project.',
  parameters: projectInvariantsWriteSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { invariants: string };

    const extra = getSessionExtra(ctx);
    if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
      return missingDepsError(this.name);
    }

    const loaded = await loadWritableSessionProject(
      ctx,
      () => ({ content: NO_PROJECT_INVARIANTS_ERROR, isError: true }),
    );
    if (!loaded.ok) return loaded.result;
    const { session, project } = loaded;
    // ADR-075/D5: менять инварианты вправе только владелец/редактор (до мутации).
    if (!canEditProject(session, project, extra.principal?.groups)) {
      return {
        content: sm('project.write_forbidden'),
        isError: true,
        metadata: { i18n: i18nMeta('project.write_forbidden') },
      };
    }

    try {
      const viewer = await resolveViewer(ctx, extra);
      await new ProjectInvariantsService(extra.projectStore).set(project.id, params.invariants, {
        actor: viewer.userId,
      });
    } catch (err) {
      if (
        err instanceof ProjectInvariantsLimitExceededError
        || err instanceof ProjectInvariantsValidationError
      ) {
        const params = { error: err.message };
        return {
          content: sm('project.invariants_save_error', params),
          isError: true,
          metadata: { i18n: i18nMeta('project.invariants_save_error', params) },
        };
      }
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('project.invariants_save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('project.invariants_save_error', { error }) },
      };
    }

    await publishProjectUpdated(
      { eventBus: extra.eventBus, sessionManager: extra.sessionManager },
      project.id,
      'invariants',
    );

    return { content: sm('project.invariants_saved'), metadata: { i18n: i18nMeta('project.invariants_saved') } };
  },
};

/** Единый i18n-результат ошибки мутации элемента списка инвариантов. */
function invariantsItemError(err: unknown): ToolResult | null {
  if (err instanceof ProjectInvariantNotFoundError) {
    const params = { id: err.itemId };
    return {
      content: sm('project.invariants_item_not_found', params),
      isError: true,
      metadata: { id: err.itemId, i18n: i18nMeta('project.invariants_item_not_found', params) },
    };
  }
  if (
    err instanceof ProjectInvariantsLimitExceededError
    || err instanceof ProjectInvariantsValidationError
  ) {
    const params = { error: err.message };
    return {
      content: sm('project.invariants_save_error', params),
      isError: true,
      metadata: { i18n: i18nMeta('project.invariants_save_error', params) },
    };
  }
  return null;
}

/**
 * Общий пролог мутирующего тула элемента списка инвариантов: зависимости,
 * архив/проект, право редактирования, запуск, событие `project.updated`.
 */
async function runInvariantsItemTool(
  ctx: ToolContext,
  toolName: string,
  run: (
    service: ProjectInvariantsService,
    projectId: string,
    actor: string | undefined,
  ) => Promise<ToolResult>,
): Promise<ToolResult> {
  const extra = getSessionExtra(ctx);
  if (!extra.sessionManager || !extra.projectStore || !extra.sessionId) {
    return missingDepsError(toolName);
  }
  const loaded = await loadWritableSessionProject(
    ctx,
    () => ({ content: NO_PROJECT_INVARIANTS_ERROR, isError: true }),
  );
  if (!loaded.ok) return loaded.result;
  const { session, project } = loaded;
  if (!canEditProject(session, project, extra.principal?.groups)) {
    return {
      content: sm('project.write_forbidden'),
      isError: true,
      metadata: { i18n: i18nMeta('project.write_forbidden') },
    };
  }
  try {
    const viewer = await resolveViewer(ctx, extra);
    const result = await run(new ProjectInvariantsService(extra.projectStore), project.id, viewer.userId);
    await publishProjectUpdated(
      { eventBus: extra.eventBus, sessionManager: extra.sessionManager },
      project.id,
      'invariants',
    );
    return result;
  } catch (err) {
    const mapped = invariantsItemError(err);
    if (mapped) return mapped;
    const error = err instanceof Error ? err.message : String(err);
    return {
      content: sm('project.invariants_save_error', { error }),
      isError: true,
      metadata: { i18n: i18nMeta('project.invariants_save_error', { error }) },
    };
  }
}

const projectInvariantsAddSchema = z.object({
  text: z.string().min(1).describe('Invariant text (Markdown, limit 8 KiB)'),
});

/**
 * project_invariants_add — добавить элемент в список инвариантов проекта.
 * Legacy-текст при первой мутации материализуется элементом `legacy`.
 */
export const projectInvariantsAddTool: ToolDefinition = {
  name: 'project_invariants_add',
  description:
    'Add one invariant item to the project invariants list (the rules and constraints the model '
    + 'must follow while working on the project). The text is Markdown (limit 8 KiB, up to 200 items, '
    + 'total 64 KiB). Requires the session to be attached to a project.',
  parameters: projectInvariantsAddSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { text: string };
    return runInvariantsItemTool(ctx, this.name, async (service, projectId, actor) => {
      const state: ProjectInvariantsState = await service.add(projectId, params.text, { actor });
      const added = state.items[state.items.length - 1];
      const id = added?.id ?? '';
      return {
        content: sm('project.invariants_added', { id }),
        metadata: { id, i18n: i18nMeta('project.invariants_added', { id }) },
      };
    });
  },
};

const projectInvariantsUpdateSchema = z.object({
  id: z.string().min(1).describe('Id of the invariant item to update'),
  text: z.string().min(1).describe('New invariant text (Markdown, limit 8 KiB)'),
});

/** project_invariants_update — изменить текст элемента списка инвариантов. */
export const projectInvariantsUpdateTool: ToolDefinition = {
  name: 'project_invariants_update',
  description:
    'Update the text of one invariant item in the project invariants list. '
    + 'Parameters: { id, text }. The text is Markdown (limit 8 KiB). '
    + 'Requires the session to be attached to a project.',
  parameters: projectInvariantsUpdateSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string; text: string };
    return runInvariantsItemTool(ctx, this.name, async (service, projectId, actor) => {
      await service.update(projectId, params.id, params.text, { actor });
      return {
        content: sm('project.invariants_updated', { id: params.id }),
        metadata: { id: params.id, i18n: i18nMeta('project.invariants_updated', { id: params.id }) },
      };
    });
  },
};

const projectInvariantsRemoveSchema = z.object({
  id: z.string().min(1).describe('Id of the invariant item to remove'),
});

/** project_invariants_remove — удалить элемент списка инвариантов. */
export const projectInvariantsRemoveTool: ToolDefinition = {
  name: 'project_invariants_remove',
  description:
    'Remove one invariant item from the project invariants list. Parameters: { id }. '
    + 'Requires the session to be attached to a project.',
  parameters: projectInvariantsRemoveSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string };
    return runInvariantsItemTool(ctx, this.name, async (service, projectId, actor) => {
      await service.remove(projectId, params.id, { actor });
      return {
        content: sm('project.invariants_removed', { id: params.id }),
        metadata: { id: params.id, i18n: i18nMeta('project.invariants_removed', { id: params.id }) },
      };
    });
  },
};
