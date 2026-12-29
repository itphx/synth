import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { Project, Session, WorkspaceOutsideRootPolicy, ProjectMcpSettings, ProjectSkillSettings } from '@itphx/synth-shared';
import { ProjectArchivedError } from '@itphx/synth-shared';
import { UserSettingsService } from '../../sessions/user-settings-service.js';
// PROP-154 (Ф2): wire-маппинг per-user настроек на HTTP-границе (snake_case) и
// публикация события в snake_case — тот же шов, что у `/user-settings`.
import { docToWire, userSettingsEventPublisher } from './user-settings.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import {
  projectMcpUpdateSchema,
  projectMemoryUpdateSchema,
  projectExecutorUpdateSchema,
  projectLlmUpdateSchema,
  projectPlanSchema,
  projectAccessRoleSchema,
  projectTransferSchema,
  PROJECT_ICON_KEYS,
  PROJECT_COLOR_KEYS,
  isProjectIconKey,
  isProjectColorKey,
  generateId,
  nowISO,
  ProjectRole,
} from '@itphx/synth-shared';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import type { ProjectExecutorSettings, ProjectLlmSettings } from '@itphx/synth-shared';
import type { LlmPairRef } from '@itphx/synth-shared';
// п.13: те же правила «что разрешено в проекте», что у сессий и движка
// (один резолвер — `resolveProjectConstraints`).
import { normalizeProjectLlm, projectPairKey } from '../../models/project-llm.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { provisionWorkspace, resolveWorkspaceForLocalProject } from '../../engine/workspace-provision.js';
import {
  applyProjectInvariantsText,
  ProjectInvariantsLimitExceededError,
  ProjectInvariantsValidationError,
} from '../../engine/project/invariants-service.js';
import { serializeProjectSummary } from '../serialize.js';
import { paginate, parseBoundedInt } from '../pagination.js';
// ADR-154: счётчики сессий проекта в DTO — единый шов (список, деталь, мутации).
import { computeProjectSessionCounts, createProjectSessionCountsAttacher } from './project-session-counts.js';
import {
  isRemoteRef, toLocalId, toRemote, mergeItems, remoteErrorToHttp,
  toRemoteWorktree, toRemoteWorktreeList,
} from '../../remote/aggregate.js';
// Гибридный merge списков: общий порядок миров + нарезка страницы после merge.
import { localEntries, remoteEntries, sortHybridList } from './hybrid-list.js';
import type { HybridListEntry } from './hybrid-list.js';
import { RemoteError } from '../../remote/types.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { WorktreeService, WorktreeUpdateDetail } from '../../engine/worktree/service.js';
import type { McpChangedHook } from '../../events/mcp-events.js';
// PROP-145: граница «секрет vault для MCP-записи» — тип guard'а без привязки
// фабрики проектов к портам секретов/реестра (тип-онли импорт).
import type { McpSecretGuard as McpSecretGuardLike } from '../mcp-secret-guard.js';
import { isWorktreeError, worktreeErrorHttpStatus } from '../../engine/worktree/errors.js';
import type { ArchiveBlocker } from '../../sessions/archive-preflight.js';
// PROP-154 (Ф4): каскад архивации — «архив проекта» гасит и его сессии.
import {
  archiveProjectSessions,
  unarchiveProjectSessions,
} from '../../sessions/project-archive.js';
import type { ProjectSessionsArchiveDeps } from '../../sessions/project-archive.js';
import { accessKindOf } from '../session-access-guard.js';
import { worktreeCreateSchema, worktreePruneSchema } from '@itphx/synth-shared';
// ADR-052: проектная проекция service-key — тот же шов, что у сессий/ФС/git.
import { checkServiceProjectProjection, projectProjectionMiddleware } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно, как в providers.ts). */
export interface ProjectRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface ProjectRouteMessages {
  nameRequired: (c: Context) => string;
  notFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `PROJECT_ARCHIVED` — write в архивный проект вне whitelist (перенос). */
  archived?: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `ARCHIVE_BLOCKED` — preflight нашёл живые привязки (перечень в `details`). */
  archiveBlocked?: (c: Context, reasons: string[]) => string;
}

const DEFAULT_MESSAGES: ProjectRouteMessages = {
  nameRequired: () => 'Имя обязательно',
  notFound: () => 'Проект не найден',
  forbidden: () => 'Доступ запрещён',
  /** PROP-154 (Ф1): 409 — write в архивный проект (перенос остаётся доступным). */
  archived: () => 'Проект в архиве — изменения запрещены',
  /** PROP-154 (Ф1): 409 — preflight архивации нашёл живые привязки (перечень в `details.reasons`). */
  archiveBlocked: (_c: Context, reasons: string[]) =>
    `Архивация заблокирована: ${reasons.join('; ')}`,
};

/** Источник сессий проекта для `/stats` (структурно совместим с core/backend SessionManager). */
export interface ProjectStatsSource {
  /**
   * Лёгкий листинг метаданных. `includeArchived` — для счётчиков сводки проекта
   * (ADR-154): архивные сессии нужны отдельным числом, а не скрытые менеджером.
   */
  listSessions(
    filter?: { projectId?: string; userId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]>;
  /**
   * PROP-154 (Ф4): каскад архивации проекта — сессии гасятся вместе с ним.
   *
   * Необязательная возможность: тесты/встраивания, которым нужен только
   * `listSessions` (счётчики `GET /:id/stats`), остаются валидными. Точка
   * сборки передаёт целый `SessionManager` — каскад есть всегда.
   */
  archiveSession?(
    sessionId: string,
    options?: { archivedByProject?: boolean },
  ): Promise<Session | null>;
  /** PROP-154 (Ф4): каскад разархивации проекта (только каскадно погашенные). */
  unarchiveSession?(sessionId: string): Promise<Session | null>;
}

/**
 * ADR-075: опции provisioning workspace локальных проектов (core standalone).
 */
export interface ProjectRoutesOptions {
  /**
   * Корень managed-каталогов workspace. Относительные пути резолвятся
   * относительно него, абсолютные внутри него нормализуются в относительные.
   * Не задан — provisioning пропускается (legacy: только нормализация строки).
   */
  getWorkspacesRoot?: () => string;
  /** Политика для абсолютного пути вне root; дефолт — `confirm`. */
  getOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy;
  /**
   * Managed-режим (ADR-075): включает строгую проверку явного пути (deny вне root)
   * и авто-имя workspace при пустом значении. Core standalone — `false`.
   */
  autoProvisionWorkspace?: boolean;
  /** userId текущего запроса; core — константа `'local'`, backend — `user.id`. */
  getCurrentUserId?: (c: Context) => string | Promise<string>;
  /**
   * RBAC: может управлять проектом (удаление, смена `workspace`, MCP-скоуп).
   * Не задан — разрешено (standalone: единый пользователь).
   */
  canManage?: (c: Context, project: Project, userId: string) => boolean;
  /**
   * RBAC: может редактировать контент проекта (`name`/`description`/…/`plan`).
   * Не задан — разрешено (standalone: единый пользователь).
   */
  canEditContent?: (c: Context, project: Project, userId: string) => boolean;
  /**
   * ADR-089: доступ на чтение проекта по id (owner / любой `members` / LEAD / ADMIN).
   * Не задан — разрешено (standalone). Мутации (`canManage`/`canEditContent`) не
   * расширяются этим предикатом — VIEWER не получает прав на редактирование.
   */
  canRead?: (c: Context, project: Project, userId: string) => boolean;
  /**
   * ADR-140 Ф3: право **передачи владения** проектом (`POST /:id/transfer`).
   *
   * Не задан — передать владение может только текущий владелец
   * (`project.ownerId === userId`). `LEAD`, участник с ролью `owner` и
   * `EDITOR` — не могут (передача владения — не «управление содержимым»).
   */
  canTransfer?: (c: Context, project: Project, userId: string) => boolean;
  /**
   * ADR-140 Ф3: проверка цели передачи — пользователь существует и активен.
   *
   * `null` — цели нет (неизвестный пользователь), `{active:false}` — профиль
   * отключён. Оба случая — `400 VALIDATION_ERROR`.
   *
   * Не задан — цель считается валидной только если совпадает с текущим
   * пользователем (standalone: пользователь один, передавать некому).
   */
  resolveTransferTarget?: (userId: string) => Promise<{ id: string; active: boolean } | null>;
  /**
   * ADR-089: сквозной обзор (ADMIN/LEAD) — `GET /` возвращает все проекты.
   * `undefined`/`false` — прежнее поведение (проекты пользователя).
   */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** PROP-154 (Ф1): preflight архивации проекта — агрегация по сессиям проекта (таймеры/расписания/процессы/терминалы). Пустой массив — можно архивировать. */
  archivePreflightProject?: (projectId: string) => Promise<ArchiveBlocker[]>;
  /** PROP-154 (Ф2): per-user стор для `POST /:id/favorite` (toggle «Избранного»). */
  userSettings?: UserSettingsRepository;
  /** Шина для `user_settings.updated` в личный канал (не задан — без события). */
  userSettingsEventBus?: { publish(channel: string, event: string, payload: unknown): void };
  /** PROP-154 (Ф1): отключить привязки проекта при архивации (расписания/будильники/таймеры; не удалять — флаг). */
  disableProjectBindings?: (projectId: string) => Promise<{ timers: number; schedules: number }>;
  /**
   * PROP-133 §1/§6: группы принципала — для фильтрации списка проектов
   * (гранты по группам, Ф2).
   *
   * Группы нужны **только** не-elevated пользователю: список фильтруется
   * единым резолвером доступа (`ProjectRepository.list(viewer)` →
   * `resolveProjectAccess`), который без групп не находит грантованный проект
   * — он был бы виден по `GET /:id`, но отсутствовал бы в списке.
   *
   * Не задан или вернул `undefined`/пусто — групп нет (fail-closed): список
   * фильтруется по владельцу/участнику/«всем пользователям».
   */
  resolveViewerGroups?: (c: Context) => readonly string[] | undefined;
  /** Сообщения (backend — i18n). */
  messages?: Partial<ProjectRouteMessages>;
  /**
   * Источник известных MCP-серверов (ADR-071 §2.4). Задан — регистрируются
   * `GET/PUT /:id/mcp` (RBAC — через `canManage`). Не задан — роутов нет.
   *
   * PROP-146: параметр `projectId` — набор = instance-записи + проектные записи
   * **этого** проекта (записи чужого проекта в `knownServers` не попадают).
   */
  getMcpServers?: (projectId: string) => string[];
  /**
   * PROP-125: источник каждого известного MCP-сервера (`local`/`server`) — для
   * бейджа «серверный» в UI (панель «Проект» → «MCP-серверы»).
   *
   * PROP-146: параметр `projectId` — та же проекция видимости, что у
   * `getMcpServers` (чужой проектный сервер не должен всплывать даже именем).
   *
   * Не задан — `sources` пустой (поле в ответе остаётся, UI бейдж не рисует).
   * Remote-ветка (`remote:`-проект) этот источник **не** использует: сервер
   * отдаёт состав и источники своих серверов сам.
   */
  getMcpServerSources?: (projectId: string) => Record<string, 'local' | 'server'>;
  /**
   * ADR-071 §2.4 / ADR-126 §11: сид скоупа нового проекта (снимок системных
   * дефолтов). Не задан — проект создаётся без `mcp`/`skills` (legacy-гейт открыт).
   */
  getProjectSeeds?: () => Promise<{ mcp?: ProjectMcpSettings; skills?: ProjectSkillSettings }> | { mcp?: ProjectMcpSettings; skills?: ProjectSkillSettings };
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`execution.remote`).
   *
   * Задан — `PUT /:id { executor: { profile, allowedProfiles } }` проверяет
   * существование профилей в каталоге (иначе `400 VALIDATION_ERROR`). Не задан
   * (каталог недоступен/inline) — проверка существования пропускается,
   * структура тела валидируется всегда. Изменение `executor` — право
   * управления проектом (`canManage`: owner/LEAD/ADMIN), как у `workspace`.
   */
  executionProfileCatalog?: ExecutionProfileCatalog;
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей
   * (`execution.remote.browserProfiles`; пусто → `[browserProfile]`) —
   * валидация `executor.browserProfile`/`allowedBrowserProfiles`. Не задан —
   * проверка существования пропускается.
   */
  browserProfileCatalog?: ExecutionProfileCatalog;
  /**
   * п.13: каталог агентов/моделей для валидации `project.llm`.
   *
   * `agents` — id агентов реестра, `models` — пары каталога; существование
   * `defaultAgent`/`allowedAgents` и пар проверяется по ним (`400
   * VALIDATION_ERROR`). `canUseModel` — ACL модели для **запрашивающего**:
   * недоступную модель нельзя выбрать в дефолт проекта (иначе «дефолт» был бы
   * нерабочим для всех, кому модель запрещена). Не задано — проверки
   * существования/доступа пропускаются (структура тела валидируется всегда:
   * тесты и встраивания без каталога).
   */
  llmCatalog?: {
    agents?: () => Promise<readonly string[]> | readonly string[];
    models?: () => Promise<readonly LlmPairRef[]> | readonly LlmPairRef[];
    canUseModel?: (c: Context, pair: LlmPairRef) => Promise<boolean> | boolean;
  };
  /** Менеджер сессий. Задан — регистрируется `GET /:id/stats`. */
  sessionManager?: ProjectStatsSource;
  /**
   * ADR-114: сервис worktree проекта.
   *
   * Задан — регистрируется контур `/id/worktrees*` (список/создание/удаление/
   * prune). Не задан — роутов нет (поведение прежнее). Сервис создаётся в
   * composition root (`server/app/deps.ts`, `backend/app/deps.ts`) и
   * передаётся готовым: он знает корень worktree, порт инвентаря и хук
   * `onUpdated` (публикация `worktree.updated`).
   */
  worktrees?: WorktreeService;
  /**
   * ADR-114: уведомление «инвентарь worktree проекта изменился».
   *
   * Хук сервиса (`WorktreeService.onUpdated`) уже публикует событие шины,
   * поэтому этот колбэк — только для вызывающих, которым нужно **дополнительное**
   * уведомление (например, инвалидация кэша UI). Не задан — ничего не вызывается.
   *
   * Второй аргумент — что изменилось (`WorktreeUpdateDetail`): действие и,
   * когда известно, id записи (ADR-114 §6).
   */
  onWorktreeUpdated?: (projectId: string, detail: WorktreeUpdateDetail) => void;
  /**
   * ADR-118 §4 × ADR-162: проект изменён (`PUT /:id`) или удалён (`DELETE /:id`) —
   * точка сборки публикует `project.updated`/`project.deleted` один раз в канал
   * проекта `project:<id>` (ADR-162). Для `deleted` колбэк — **до** удаления.
   * ADR-140 Ф2: вид `access` — изменилось состояние доступа, подписки клиентов
   * на сессии/проектные каналы надо пересчитать.
   */
  onProjectChanged?: (projectId: string, kind: ProjectChangeKind) => void | Promise<void>;
  /**
   * ADR-162: проект создан (`POST /`) — точка сборки подписывает клиентов
   * создателя на канал проекта. Вызывается после успешной записи.
   */
  onProjectCreated?: (projectId: string, userId: string) => void;
  /**
   * MCP-скоуп проекта изменён (`PUT /:id/mcp`): после успешной записи
   * `onProjectChanged` публикует `project.updated` в канал проекта, а сюда
   * приходит `mcpChangedPublisher(eventBus)` (`action:'update', scope:'project'`).
   */
  onMcpChanged?: McpChangedHook;
  /**
   * Живое обновление статусов MCP: `PUT /:id/mcp` — серверы, попавшие в
   * `project.mcp.defaultOn` (включённые по умолчанию), подключаются сразу
   * (best-effort, вне хода), чтобы панель показывала `подключён` без ожидания
   * первого сообщения. Не задан — поведение прежнее (ленивое подключение в ходу).
   */
  connectMcpServers?: (names: readonly string[]) => void;
  /**
   * PROP-145 (шаг 2a): граница «секрет vault, на который ссылается
   * включаемая MCP-запись, доступен запросившему».
   *
   * `GET/PUT /:id/mcp` включает серверы в проект: если запись ссылается на
   * секрет (`auth.kind: 'secret'`), проект становится его потребителем —
   * правило проверяется тем же швом `canUseSecret`, что при создании записи
   * (`server/mcp-secret-guard.ts`), а не отдельной копией правила.
   *
   * Не задан — проверка не выполняется (тесты, встраивание без слоя секретов).
   * Точка сборки передаёт guard всегда, когда подключён порт секретов.
   */
  mcpSecretGuard?: McpSecretGuardLike;
  /**
   * PROP-133 §3.1: аудит изменения состояния доступа (`members`/
   * `group_members`/`everyone_role`) — запись «кто, что, было/стало».
   *
   * Порт `SecurityAuditRepository` (слой хранения, ADR-096) — та же запись
   * `SecurityAuditEntry`, что у журнала изменений security-политик; скоуп
   * `projects` — в перечне `SECURITY_AUDIT_SCOPES` (`@itphx/synth-shared`).
   *
   * Не задан — аудит не пишется (сама фича работает). Ошибка записи не ломает
   * мутацию (best-effort, как в `settings-tls`).
   */
  securityAudit?: SecurityAuditRepository;
}

/**
 * Вид изменения проекта для `ProjectRoutesOptions.onProjectChanged`:
 * `updated` — правка; `deleted` — удаление (колбэк до удаления); `access` —
 * изменилось состояние доступа (подписки пересчитываются, ADR-140 Ф2);
 * `archive`/`unarchive` — архив/возврат проекта (каскад меняет архивность
 * сессий — клиентам достаточно `project.updated` с `kind`, ADR-162).
 */
export type ProjectChangeKind = 'updated' | 'deleted' | 'access' | 'archive' | 'unarchive';

/**
 * План проекта (ADR-039): структурированный объект `ProjectPlan`.
 *
 * Схема — из `@itphx/synth-shared` (`projectPlanSchema`); `null` очищает план.
 * Неизвестные поля сохраняются (passthrough) — план переносится между мирами
 * и может нести поля, которых ещё нет в модели.
 */
const planFieldSchema = projectPlanSchema.nullable().optional();

/** Мутирующие поля контента проекта (всё, кроме `workspace`): требуют прав редактора. */
const projectContentFields = [
  'name', 'description', 'current_task', 'invariants', 'icon', 'color', 'repos', 'plan', 'memory',
] as const;

/** Сообщение о недопустимом значении метаданных с перечнем допустимых ключей. */
function invalidMetaMessage(label: 'icon' | 'color', value: unknown, allowed: readonly string[]): string {
  return `Недопустимое значение ${label}: "${String(value)}". Допустимые: ${allowed.join(', ')}`;
}

// --- PROP-133 §3.1/§3.2: состояние доступа к проекту -------------------------

/** PROP-133: карта грантов «субъект → роль». */
type AccessRoleMap = Record<string, ProjectRole>;

/** PROP-133: разобранное состояние доступа проекта (из тела запроса). */
interface ParsedProjectAccess {
  /** `members` — полная замена набора (`undefined` — поле не задано). */
  members?: AccessRoleMap;
  /** `group_members` — полная замена набора (`undefined` — поле не задано). */
  groupMembers?: AccessRoleMap;
  /** `everyone_role` — `null` (проект не опубликован) или роль. */
  everyoneRole: ProjectRole | null;
  /**
   * Признак наличия `everyone_role` в теле: `null` (снять публикацию) и
   * «поле не задано» — разные вещи.
   */
  hasEveryoneRole: boolean;
}

/** PROP-133: результат разбора тела — значение или текст ошибки валидации. */
type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** PROP-133: строки роли доступа → enum `ProjectRole`. */
const ACCESS_ROLE_TO_PROJECT_ROLE: Record<'owner' | 'editor' | 'viewer', ProjectRole> = {
  owner: ProjectRole.OWNER,
  editor: ProjectRole.EDITOR,
  viewer: ProjectRole.VIEWER,
};

/**
 * PROP-133 §3.2: `visibility` — **производная** величина (считается из
 * состояния списка доступа), записывать её нельзя.
 */
const VISIBILITY_READ_ONLY_MESSAGE =
  'Поле "visibility" вычисляется сервером — записывать его нельзя';

/**
 * PROP-133 §3.1: разбор карты грантов (`members`/`group_members`).
 *
 * - значение — объект «субъект → роль» (не массив/не `null`);
 * - роль — по `projectAccessRoleSchema`: неизвестная роль → ошибка
 *   валидации (fail-closed, без «умного» понижения);
 * - пустой ключ отбрасывается, ключи дедуплицируются (последний выигрывает).
 */
function parseAccessRoleMap(value: unknown, field: 'members' | 'group_members'): Parsed<AccessRoleMap> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: `Поле "${field}" должно быть объектом «субъект → роль»` };
  }
  const out: AccessRoleMap = {};
  for (const [key, role] of Object.entries(value as Record<string, unknown>)) {
    if (key.trim() === '') continue;
    const parsedRole = projectAccessRoleSchema.safeParse(role);
    if (!parsedRole.success) {
      return {
        ok: false,
        message: `Недопустимая роль доступа "${String(role)}" в поле "${field}". Допустимы: owner, editor, viewer`,
      };
    }
    out[key] = ACCESS_ROLE_TO_PROJECT_ROLE[parsedRole.data];
  }
  return { ok: true, value: out };
}

/**
 * PROP-133 §3.1: разбор состояния доступа из тела запроса.
 *
 * `members`/`group_members` — **полная замена** набора (не merge, как у
 * остальных проектных полей); `everyone_role: null` — снять публикацию.
 * Роль владельца в `members` понизить нельзя (передача владения — отдельная
 * операция, в этом слое её нет) → `400 VALIDATION_ERROR`.
 */
function parseProjectAccessBody(
  body: Record<string, unknown>,
  ownerId: string,
): Parsed<ParsedProjectAccess> {
  const access: ParsedProjectAccess = { everyoneRole: null, hasEveryoneRole: false };

  if (body.members !== undefined) {
    const parsed = parseAccessRoleMap(body.members, 'members');
    if (!parsed.ok) return parsed;
    const ownerRole = parsed.value[ownerId];
    if (ownerRole !== undefined && ownerRole !== ProjectRole.OWNER) {
      return {
        ok: false,
        message: 'Роль владельца проекта нельзя понизить — передача владения отдельная операция',
      };
    }
    // Владелец остаётся `owner` в списке участников (инвариант хранилища).
    access.members = { ...parsed.value, [ownerId]: ProjectRole.OWNER };
  }

  if (body.group_members !== undefined) {
    const parsed = parseAccessRoleMap(body.group_members, 'group_members');
    if (!parsed.ok) return parsed;
    access.groupMembers = parsed.value;
  }

  if (body.everyone_role !== undefined) {
    if (body.everyone_role === null) {
      access.everyoneRole = null;
      access.hasEveryoneRole = true;
    } else {
      const parsedRole = projectAccessRoleSchema.safeParse(body.everyone_role);
      if (!parsedRole.success) {
        return {
          ok: false,
          message: `Недопустимая роль "everyone_role": "${String(body.everyone_role)}". Допустимы: owner, editor, viewer`,
        };
      }
      // PROP-133 §3.1: режим «всем пользователям» — только `viewer`/`editor`
      // (роль `owner` всем пользователям не выдаётся — это эскалация прав).
      if (parsedRole.data === 'owner') {
        return {
          ok: false,
          message: 'Роль "everyone_role" не может быть "owner" — режим «всем пользователям» даёт только viewer или editor',
        };
      }
      access.everyoneRole = ACCESS_ROLE_TO_PROJECT_ROLE[parsedRole.data];
      access.hasEveryoneRole = true;
    }
  }

  return { ok: true, value: access };
}

// --- п.13: дефолтный агент/модель проекта и allowlist агентов/моделей --------

/** Каталог для валидации `project.llm` (агенты, пары моделей, ACL). */
type ProjectLlmCatalog = NonNullable<ProjectRoutesOptions['llmCatalog']>;

/**
 * Разбор и валидация секции `project.llm` (`POST /projects`,
 * `PUT /projects/:id`).
 *
 * Семантика сброса — как у `executor`: `null` у `defaultAgent`/`defaultModel`
 * снимает дефолт, `[]`/`null` у списков — «ограничения нет»; отсутствующее
 * поле значение не меняет (merge поверх `current`). Так же для новых умолчаний
 * новых сессий `defaultReasoningLevel`/`defaultMode`: `null` снимает дефолт,
 * валидное значение из схемы сохраняется, неизвестное — `400` от схемы.
 *
 * Проверки (все — `400 VALIDATION_ERROR`):
 * - `defaultModel` — пара **целиком** (схема не принимает половину);
 * - агент и пара существуют в каталоге (`llmCatalog`; не задан — проверка
 *   пропускается, как у `executor`);
 * - `defaultModel` проходит ACL для запрашивающего (нельзя выбрать в дефолт
 *   недоступную модель);
 * - дефолт входит в собственный allowlist (иначе проект сам себе противоречит).
 */
async function parseProjectLlmBody(
  c: Context,
  raw: unknown,
  current: ProjectLlmSettings | undefined,
  catalog: ProjectLlmCatalog | undefined,
): Promise<Parsed<ProjectLlmSettings | undefined>> {
  const parsed = projectLlmUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.message };
  }

  // Каталог — один раз на запрос (реестр агентов/каталог моделей читаются лениво).
  const knownAgents = catalog?.agents ? new Set(await catalog.agents()) : undefined;
  const knownModels = catalog?.models
    ? new Set((await catalog.models()).map((pair) => projectPairKey({
      provider: pair.provider.trim(),
      model: pair.model.trim(),
    })))
    : undefined;

  const next: ProjectLlmSettings = { ...(current ?? {}) };

  if (parsed.data.defaultAgent !== undefined) {
    const agent = (parsed.data.defaultAgent ?? '').trim();
    if (agent === '') {
      delete next.defaultAgent;
    } else if (knownAgents && !knownAgents.has(agent)) {
      return {
        ok: false,
        message: `Неизвестный агент: "${agent}". Доступные: ${[...knownAgents].join(', ')}`,
      };
    } else {
      next.defaultAgent = agent;
    }
  }

  if (parsed.data.defaultModel !== undefined) {
    if (parsed.data.defaultModel === null) {
      delete next.defaultModel;
    } else {
      const pair: LlmPairRef = {
        provider: parsed.data.defaultModel.provider.trim(),
        model: parsed.data.defaultModel.model.trim(),
      };
      if (!pair.provider || !pair.model) {
        return { ok: false, message: 'Модель по умолчанию задаётся парой provider+model' };
      }
      if (knownModels && !knownModels.has(projectPairKey(pair))) {
        return {
          ok: false,
          message: `Модель по умолчанию не найдена в каталоге: ${projectPairKey(pair)}`,
        };
      }
      if (catalog?.canUseModel && !(await catalog.canUseModel(c, pair))) {
        return {
          ok: false,
          message: `Модель ${projectPairKey(pair)} недоступна этому пользователю — выберите другую`,
        };
      }
      next.defaultModel = pair;
    }
  }

  if (parsed.data.allowedAgents !== undefined) {
    const list = [...new Set((parsed.data.allowedAgents ?? []).map((a) => a.trim()).filter(Boolean))];
    const unknown = knownAgents ? list.filter((a) => !knownAgents.has(a)) : [];
    if (unknown.length > 0) {
      return {
        ok: false,
        message: `Неизвестные агенты в allowedAgents: ${unknown.join(', ')}. Доступные: ${[...knownAgents!].join(', ')}`,
      };
    }
    // Пустой список = «ограничения нет» (как у `ModelConfig.access.allow*`).
    if (list.length === 0) delete next.allowedAgents;
    else next.allowedAgents = list;
  }

  if (parsed.data.allowedModels !== undefined) {
    const list: LlmPairRef[] = [];
    for (const item of parsed.data.allowedModels ?? []) {
      const pair: LlmPairRef = { provider: item.provider.trim(), model: item.model.trim() };
      if (!pair.provider || !pair.model) {
        return { ok: false, message: 'Пары в allowedModels задаются целиком (provider+model)' };
      }
      if (list.some((p) => projectPairKey(p) === projectPairKey(pair))) continue;
      list.push(pair);
    }
    const unknown = knownModels ? list.filter((p) => !knownModels.has(projectPairKey(p))) : [];
    if (unknown.length > 0) {
      return {
        ok: false,
        message: `Модели не найдены в каталоге (allowedModels): ${unknown.map(projectPairKey).join(', ')}`,
      };
    }
    if (list.length === 0) delete next.allowedModels;
    else next.allowedModels = list;
  }

  // Новые умолчания новых сессий проекта: схема уже проверила значение;
  // `null` снимает дефолт, отсутствие поля (`undefined`) значение не меняет.
  if (parsed.data.defaultReasoningLevel !== undefined) {
    if (parsed.data.defaultReasoningLevel === null) delete next.defaultReasoningLevel;
    else next.defaultReasoningLevel = parsed.data.defaultReasoningLevel;
  }
  if (parsed.data.defaultMode !== undefined) {
    if (parsed.data.defaultMode === null) delete next.defaultMode;
    else next.defaultMode = parsed.data.defaultMode;
  }

  // Проект не должен сам себе противоречить: дефолт обязан входить в allowlist.
  if (next.defaultAgent && next.allowedAgents && !next.allowedAgents.includes(next.defaultAgent)) {
    return {
      ok: false,
      message: `Агент по умолчанию должен входить в список разрешённых: ${next.defaultAgent}`,
    };
  }
  if (
    next.defaultModel
    && next.allowedModels
    && !next.allowedModels.some((p) => projectPairKey(p) === projectPairKey(next.defaultModel!))
  ) {
    return {
      ok: false,
      message: `Модель по умолчанию должна входить в список разрешённых: ${projectPairKey(next.defaultModel)}`,
    };
  }

  return { ok: true, value: normalizeProjectLlm(next) as ProjectLlmSettings | undefined };
}

/**
 * PROP-133: снимок состояния доступа проекта (аудит «было/стало»).
 * `owner_id` — владелец: смена владения (ADR-140 Ф3) — тоже изменение
 * доступа, поэтому она видна в том же снимке.
 */
function accessSnapshot(project: Project): {
  owner_id: string;
  members: AccessRoleMap;
  group_members: AccessRoleMap | null;
  everyone_role: ProjectRole | null;
} {
  return {
    owner_id: project.ownerId,
    members: project.members ?? {},
    group_members: project.groupMembers ?? null,
    everyone_role: project.everyoneRole ?? null,
  };
}

/**
 * Пагинация списка проектов (решение владельца): страница по умолчанию 100,
 * максимум 500 — как у списка сессий (ADR-118 §4).
 */
const DEFAULT_PROJECTS_LIMIT = 100;
const MAX_PROJECTS_LIMIT = 500;

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/**
 * API проектов (ADR-014/ADR-017/ADR-075). Единая реализация для core (standalone)
 * и backend (managed): RBAC-хуки, i18n-сообщения, MCP-скоуп (ADR-071 §2.4) и
 * статистика задаются через `opts`. Гибридные ветки активны только при переданном
 * `getRemoteClient` (managed его не передаёт).
 */
export function createProjectRoutes(
  auth: ProjectRoutesAuth,
  store: ProjectRepository,
  getRemoteClient?: () => RemoteBackendClient | null,
  opts: ProjectRoutesOptions = {},
): Hono {
  const app = new Hono();
  // PROP-154 (Ф1): шов хранения бросает `ProjectArchivedError` на мутации
  // архивного проекта (тулы/контуры вне HTTP-guard'а) — маппим в 409 здесь
  // (guard на `/:id` отдаёт 409 до хендлера; это — второй путь).
  //
  // Обработчик **узкий**: всё, что не `ProjectArchivedError`, пробрасывается
  // (`throw err`) штатному обработчику Hono. Свой общий 500 здесь глотал бы
  // `HTTPException` (её статус — 404/409/…) и любые другие коды роутера:
  // ошибка бизнес-логики превращалась бы в «внутреннюю ошибку сервера».
  app.onError((err, c) => {
    if (err instanceof ProjectArchivedError) {
      return c.json(
        { error: { code: 'PROJECT_ARCHIVED', message: messages.archived?.(c) ?? 'Проект в архиве — изменения запрещены' } },
        409,
      );
    }
    throw err;
  });
  const resolveClient = (): RemoteBackendClient | undefined => getRemoteClient?.() ?? undefined;
  const workspaceRoot = (): string | undefined => opts.getWorkspacesRoot?.() || undefined;
  const outsideRootPolicy = (): WorkspaceOutsideRootPolicy => opts.getOutsideRootPolicy?.() ?? 'confirm';
  const managed = opts.autoProvisionWorkspace === true;

  const currentUserId = async (c: Context): Promise<string> =>
    opts.getCurrentUserId ? await opts.getCurrentUserId(c) : 'local';
  const canManage = (c: Context, project: Project, userId: string): boolean =>
    opts.canManage ? opts.canManage(c, project, userId) : true;
  const canEditContent = (c: Context, project: Project, userId: string): boolean =>
    opts.canEditContent ? opts.canEditContent(c, project, userId) : true;
  const canRead = (c: Context, project: Project, userId: string): boolean =>
    opts.canRead ? opts.canRead(c, project, userId) : true;
  /**
   * ADR-140 Ф3: право передачи владения. Дефолт — только текущий владелец
   * (standalone: пользователь один).
   */
  const canTransfer = (c: Context, project: Project, userId: string): boolean =>
    opts.canTransfer ? opts.canTransfer(c, project, userId) : project.ownerId === userId;

  const messages: ProjectRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };

  const jsonForbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  const jsonNotFound = (c: Context) =>
    c.json({ error: { code: 'NOT_FOUND', message: messages.notFound(c) } }, 404);

  /**
   * PROP-154 (Ф4): каскад архивации/разархивации сессий проекта.
   *
   * Один шов вместо копии в двух роутах: правило «архив проекта гасит сессии, а
   * выход из архива поднимает **только** каскадно погашенные» (`archivedByProject`)
   * не должно расходиться между ними.
   *
   * Best-effort по той же причине, что и гашение привязок: проект уже записан,
   * ошибка каскада (или отсутствие менеджера сессий) не отменяет мутацию — иначе
   * «полузамороженное» состояние стало бы ещё и недостижимо исправимым. Факт
   * сбоя виден в логе и в итоговом ответе не отражается (клиенту важен проект).
   */
  const cascadeProjectSessions = async (
    projectId: string,
    kind: 'archive' | 'unarchive',
  ): Promise<void> => {
    const source = opts.sessionManager;
    if (!source?.archiveSession || !source.unarchiveSession) {
      // Менеджер сессий не подключён (встраивание без сессий) — каскада нет.
      console.warn(
        `[projects] каскад архивации сессий пропущен (${kind} ${projectId}): sessionManager не умеет archiveSession/unarchiveSession`,
      );
      return;
    }
    try {
      const result = kind === 'archive'
        ? await archiveProjectSessions(source as ProjectSessionsArchiveDeps, projectId)
        : await unarchiveProjectSessions(source as ProjectSessionsArchiveDeps, projectId);
      if (result.failed.length > 0) {
        // Частичный успех — не повод откатывать проект: сессии можно погасить
        // повторным вызовом, а журнал фиксирует, что именно не удалось.
        console.warn(
          `[projects] каскад ${kind} сессий проекта ${projectId}: сбоев ${result.failed.length} (${result.failed
            .map((f) => `${f.id}: ${f.error}`)
            .join('; ')})`,
        );
      }
    } catch (err) {
      console.warn(
        `[projects] каскад ${kind} сессий проекта ${projectId} не удался: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * Приклеиватели серверных счётчиков сессий к DTO проекта (шов —
   * `./project-session-counts.ts`).
   *
   * Счётчики обязаны быть в **любом** ответе с проектом (деталь `GET /:id`,
   * ответы мутаций), а не только в сводке списка: UI перечитывает деталь на
   * каждое `project.updated` и кладёт её в стор — без полей бейдж группы в
   * дереве «схлопывался» до числа уже загруженных строк (84 → 10).
   *
   * Вызывается **после** мутации: для `archive`/`unarchive` каскад архивации
   * сессий уже отработал, числа описывают записанное состояние.
   */
  const {
    detail: projectDetailWithCounts,
    summary: projectSummaryWithCounts,
  } = createProjectSessionCountsAttacher(opts.sessionManager);

  /**
   * ADR-052: проектная проекция service-key (`allowedProjects`) — prefix-guard
   * на `/:id` и `/:id/*` **до** загрузки проекта, до RBAC (`canManage`/
   * `canEditContent`/`canRead`) и до порта, как у сессийного prefix-guard'а
   * (инвариант 16: граница, а не обработчик — иначе новая точка адреса снова
   * останется без проверки).
   *
   * `POST /` (создание) проекцию **не** применяет осознанно: ключ создаёт свой
   * проект и чужого адреса операция не несёт; запрет сломал бы сценарий
   * «машинный ключ заводит проект» (fail-closed включается там, где запрос
   * называет конкретный проект).
   */
  // `POST /import` — статический сегмент **другой** фабрики (`project-portable`):
  // путь совпадает с `:id`, но это instance-операция «создать проект из
  // архива», чужого адреса в ней нет (внутри неё проекцией закрыт только
  // `merge_into`). Без исключения ограниченный ключ получал бы 403 на импорт.
  const projectionGuard = projectProjectionMiddleware(checkServiceProjectProjection, {
    skipSegments: ['import'],
  });
  /** Тот же шов в форме предиката — для фильтрации списков (не 403). */
  const projectionDenied = (c: Context, projectId?: string): Response | undefined =>
    checkServiceProjectProjection(c, projectId);
  app.use('/:id', projectionGuard);
  app.use('/:id/*', projectionGuard);

  /**
   * PROP-154 (Ф1): архив проекта — read-only. Prefix-guard на `/:id` и `/:id/*`
   * (регистрируется ДО маршрутов — покрывает и будущие). Whitelist: перенос
   * проекта (`/:id/transfer`) остаётся доступным из архива. Чтение архивных —
   * по праву чтения (список «Архив проектов» через `includeArchived`).
   * `load`-промах не 404 здесь: 404/403 отдаёт хендлер/права (не плодим
   * расхождение «есть проект / нет проекта» между guard'ом и рутом).
   */
  const archivedWriteAllowed = (c: Context): boolean => /\/(transfer|archive|unarchive)\/?$/.test(c.req.path);
  const projectArchivedGuard = createMiddleware(async (c, next) => {
    const id = c.req.param('id');
    if (!id) {
      await next();
      return;
    }
    const project = await store.load(id);
    if (!project || !project.archivedAt) {
      await next();
      return;
    }
    if (accessKindOf(c.req.method) === 'write' && !archivedWriteAllowed(c)) {
      return c.json(
        { error: { code: 'PROJECT_ARCHIVED', message: messages.archived?.(c) ?? 'Проект в архиве — изменения запрещены' } },
        409,
      );
    }
    await next();
  });
  // ДО маршрутов: `app.use` здесь (после определения) — маршруты ниже.
  app.use('/:id', projectArchivedGuard);
  app.use('/:id/*', projectArchivedGuard);

  /**
   * PROP-133 §3.1: аудит изменения состояния доступа (best-effort).
   *
   * Запись в журнал не ломает мутацию: ошибка записи — предупреждение в лог.
   */
  const auditAccessChange = async (
    actor: string,
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    const sink = opts.securityAudit;
    if (!sink) return;
    try {
      const entry: SecurityAuditEntry = {
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor,
        scope: 'projects',
        action: 'update',
        source: 'runtime',
        before,
        after,
        version: 1,
      };
      await sink.append(entry);
    } catch (err) {
      console.warn(
        `[projects] аудит изменения доступа не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * GET /api/v2/projects — **страница** списка проектов.
   *
   * Ответ — объект `{projects, total, offset, limit, next_offset}` (массив
   * больше не возвращается — обратная совместимость не поддерживается).
   *
   * DTO проекта в списке — **сводка**: тяжёлые поля `log` (журнал проекта) и
   * `plan` (ADR-039) не отдаются (списком они множили бы объём ответа);
   * полный DTO — в детали `GET /api/v2/projects/:id`.
   */
  app.get('/', auth.requireAuth, async (c) => {
    // Нечисловой/отрицательный `limit`/`offset` → 400 (не молча правим).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_PROJECTS_LIMIT, MAX_PROJECTS_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (offset === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'offset должен быть целым числом' } }, 400);
    }
    // PROP-154 (Ф1): архив проектов по умолчанию **скрыт** в списке (архив —
    // отдельный раздел UI: `include_archived=true`/`1`). Фильтр применяется до
    // пагинации, иначе `total`/`next_offset` считались бы по невидимым записям.
    const includeArchived = c.req.query('include_archived') === 'true' || c.req.query('include_archived') === '1';
    // PROP-154 (Ф2): `favorite=true`/`1` — «Избранное» текущего пользователя
    // (`favoriteProjects` per-user документа) **в порядке списка**. Один запрос
    // вместо чтения страниц списка проектов, пока избранный проект не окажется
    // в загруженном (дерево берёт первую страницу `limit=100`).
    const favoriteOnly = c.req.query('favorite') === 'true' || c.req.query('favorite') === '1';
    const visible = (projects: Project[]): Project[] =>
      includeArchived ? projects : projects.filter((p) => !p.archivedAt);
    const remoteClient = resolveClient();
    // ADR-089: elevated (ADMIN/LEAD) — все проекты; иначе — проекты пользователя.
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    const userId = await currentUserId(c);
    // PROP-133 §1/§6: группы принципала — без них грант по группе не виден в
    // списке (проект читается по `GET /:id`, но в список не попадает).
    const groups = elevated ? undefined : opts.resolveViewerGroups?.(c);
    // PROP-133: список не-elevated фильтруется единым резолвером доступа.
    const listed = elevated
      ? await store.list()
      : await store.list({ userId, ...(groups ? { groups } : {}) });
    // ADR-052: ключ с непустым `allowedProjects` видит в списке **только** свои
    // проекты (фильтрация, а не 403 — панель проектов обязана остаться рабочей).
    // Фильтр — до пагинации: иначе `total`/`next_offset` считались бы по
    // невидимым записям.
    const projects = visible(listed).filter((p) => !projectionDenied(c, p.id));
    /**
     * Счётчики сессий по проектам — из **одного** прохода по метаданным
     * (см. `computeProjectSessionCounts`: та же карта уходит и в деталь проекта,
     * иначе числа списка и детали разъезжались бы).
     *
     * Зачем на сервере: бейдж проекта в дереве UI считался как «сколько сессий
     * проекта попало в первую страницу глобального списка `GET /sessions`»
     * (`limit` 100) — на инстансе с несколькими проектами это число врало
     * (98 против реальных сессий проекта) и «Показать ещё» обещало больше
     * строк, чем было загружено. Здесь же счёт не зависит от пагинации списка
     * сессий.
     *
     * Пустой список — листинг не нужен (считать нечего).
     */
    const sessionCounts = projects.length === 0
      ? null
      : await computeProjectSessionCounts(opts.sessionManager);
    /**
     * Сводка локального проекта: к DTO приклеиваются серверные счётчики основных
     * сессий (оба — из одной карты, чтобы «активные» и «архивные» не разъезжались).
     */
    const localSummary = (project: Project) => {
      const dto = serializeProjectSummary(project);
      if (!sessionCounts) return dto;
      const counts = sessionCounts.get(dto.id);
      return {
        ...dto,
        main_session_count: counts?.main ?? 0,
        archived_session_count: counts?.archived ?? 0,
      };
    };
    if (favoriteOnly) {
      // Видимость — тот же набор, что у обычного списка (`projects`: доступ по
      // роли, архив по `include_archived`, проекция `allowedProjects`).
      // `opts.userSettings` не задан (старая сборка/тесты) — пустая страница.
      const record = opts.userSettings ? await opts.userSettings.get(userId) : null;
      const favoriteIds = record?.settings.favoriteProjects ?? [];
      if (favoriteIds.length === 0) {
        return c.json({ projects: [], total: 0, offset: 0, limit: 0, next_offset: null });
      }
      const localById = new Map(projects.map((p) => [p.id, p] as const));
      type FavoriteEntry =
        | { kind: 'local'; project: Project }
        | { kind: 'remote'; dto: Record<string, unknown> };
      const ordered: FavoriteEntry[] = [];
      // Удалённая сторона недоступна (RemoteError) — дальше только локальные.
      let remoteBroken = false;
      // Дедуп защитный: документ настроек нормализуется сервисом, но запись
      // могла быть сделана в обход (repo.put) — дубль id не должен дать дубль строки.
      const seen = new Set<string>();
      for (const id of favoriteIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (isRemoteRef(id)) {
          if (!remoteClient || remoteBroken) continue;
          try {
            const remote = (await remoteClient.getProject(toLocalId(id))) as Record<string, unknown>;
            if (!remote) continue;
            const dto = toRemote(remote) as Record<string, unknown>;
            // Тот же фильтр архива, что у локального мира (`include_archived`).
            if (!includeArchived && typeof dto.archived_at === 'string' && dto.archived_at !== '') continue;
            // ADR-052: проекция ключа действует и на удалённый мир.
            if (projectionDenied(c, typeof dto.id === 'string' ? dto.id : undefined)) continue;
            ordered.push({ kind: 'remote', dto });
          } catch (err) {
            if (err instanceof RemoteError) remoteBroken = true;
            console.warn(
              `[hybrid] избранный проект ${id} не прочитан: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          continue;
        }
        const local = localById.get(id);
        if (local) ordered.push({ kind: 'local', project: local });
      }
      const items = ordered.map((entry) => (entry.kind === 'local' ? localSummary(entry.project) : entry.dto));
      return c.json({ projects: items, total: items.length, offset: 0, limit: items.length, next_offset: null });
    }

    if (!remoteClient) {
      const { page, total, next_offset } = paginate(projects, offset, limit);
      const localDto = page.map(localSummary);
      return c.json({ projects: localDto, total, offset, limit, next_offset });
    }
    try {
      // Гибрид: список **обоих** миров. Удалённая сторона забирается целиком
      // (обход страниц), merge сортируется по времени записи, и только потом
      // нарезается страница — иначе порядок «новые сверху» ломался бы на
      // границе миров, а курсор `next_offset` нельзя было бы выдать.
      const remoteAll = await remoteClient.listAllProjects();
      // Тот же фильтр архива для удалённого мира: удалённая запись — сводка
      // проекта, архивный признак в ней `archived_at` (ADR-042: id не смешиваем,
      // но правило видимости архива одинаково для обоих миров).
      const remoteItems = mergeItems([], remoteAll.items).filter(
        // ADR-052: проекция действует и на удалённый мир — ограниченный ключ не
        // видит в списке проектов вне `allowedProjects` (fail-closed: id
        // удалённого проекта в его списке не значится).
        (item) => (includeArchived || !item.archived_at)
          && !projectionDenied(c, typeof item.id === 'string' ? item.id : undefined),
      );
      const entries: HybridListEntry<unknown>[] = [
        ...localEntries(projects),
        ...remoteEntries(remoteItems),
      ];
      const sorted = sortHybridList(entries);
      const { page, total, next_offset } = paginate(sorted, offset, limit);
      // Гибрид: локальные записи считаем локальной картой, удалённые — как
      // пришло с удалённого сервера (чужой инстанс считает свой счётчик сам).
      const merged = page.map((entry) => (entry.origin === 'local'
        ? localSummary(entry.value as Project)
        : entry.value as Record<string, unknown>));
      // Кап страниц удалённого обхода: список неполон — курсор выдавать нельзя.
      if (remoteAll.truncated) {
        console.warn('[hybrid] удалённый список проектов обрезан капом страниц — next_offset не выдаётся');
        return c.json({ projects: merged, total, offset, limit, next_offset: null });
      }
      return c.json({ projects: merged, total, offset, limit, next_offset });
    } catch (err) {
      // Offline-деградация: сервер недоступен — отдаём локальный мир с
      // аддитивным признаком `remote_offline` (ADR-123).
      if (err instanceof RemoteError) {
        console.warn(`[hybrid] удалённый backend недоступен (${err.code}): ${err.message}`);
        const { page, total, next_offset } = paginate(projects, offset, limit);
        const localDto = page.map(localSummary);
        return c.json({ projects: localDto, total, offset, limit, next_offset, remote_offline: true });
      }
      throw err;
    }
  });

  app.post('/', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const body = await c.req.json().catch(() => ({}));

    // PROP-133 §3.2: `visibility` — производная величина, записывать нельзя.
    if (body.visibility !== undefined) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: VISIBILITY_READ_ONLY_MESSAGE } }, 400);
    }

    // Гибрид: создание удалённого проекта на backend.
    if (body.origin === 'remote') {
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const forwarded: Record<string, unknown> = { ...body };
      delete forwarded.origin;
      try {
        const created = (await remoteClient.createProject(forwarded)) as Record<string, unknown>;
        return c.json(toRemote(created), 201);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const name = body.name?.trim();
    if (!name) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.nameRequired(c) } }, 400);
    }

    // PROP-133 §3.1: состояние доступа при создании (`members`/
    // `group_members`/`everyone_role`). Роль автора понизить нельзя.
    const ownerId = await currentUserId(c);
    const parsedAccess = parseProjectAccessBody(body as Record<string, unknown>, ownerId);
    if (!parsedAccess.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedAccess.message } }, 400);
    }
    const access = parsedAccess.value;

    // Метаданные (icon/color): только канонические ключи; null/undefined — сброс.
    if (body.icon !== undefined && body.icon !== null && !isProjectIconKey(body.icon)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('icon', body.icon, PROJECT_ICON_KEYS) },
      }, 400);
    }
    if (body.color !== undefined && body.color !== null && !isProjectColorKey(body.color)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('color', body.color, PROJECT_COLOR_KEYS) },
      }, 400);
    }

    // ADR-075: нормализация + создание каталога workspace (managed — авто-имя).
    const resolved = await provisionWorkspace(
      store,
      name,
      body.workspace,
      body.confirmOutsideRoot,
      workspaceRoot(),
      outsideRootPolicy(),
      managed,
    );
    if (!resolved.ok) {
      return c.json({ error: { code: resolved.code, message: resolved.message } }, resolved.status);
    }

    // ADR-071 §2.4 / ADR-126 §11: сид скоупа проекта из системных дефолтов.
    const seeds = await Promise.resolve(opts.getProjectSeeds?.()).catch(() => undefined);

    // п.13: дефолтный агент/модель проекта и allowlist агентов/моделей —
    // валидация до создания (`400` ничего не пишет).
    let createdLlm: ProjectLlmSettings | undefined;
    if (body.llm !== undefined) {
      const parsedLlm = await parseProjectLlmBody(c, body.llm, undefined, opts.llmCatalog);
      if (!parsedLlm.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedLlm.message } }, 400);
      }
      createdLlm = parsedLlm.value;
    }

    const project = store.create(name, ownerId, {
      description: body.description,
      icon: body.icon ?? undefined,
      color: body.color ?? undefined,
      workspace: resolved.workspace,
      repos: body.repos || undefined,
      // PROP-133 §3.1: состояние доступа при создании.
      ...(access.members ? { members: access.members } : {}),
      ...(access.groupMembers && Object.keys(access.groupMembers).length > 0
        ? { groupMembers: access.groupMembers }
        : {}),
      ...(access.hasEveryoneRole ? { everyoneRole: access.everyoneRole } : {}),
      ...(seeds ? { mcp: seeds.mcp, skills: seeds.skills } : {}),
      ...(createdLlm ? { llm: createdLlm } : {}),
    });
    const planResult = planFieldSchema.safeParse(body.plan);
    if (planResult.success && planResult.data !== undefined) {
      project.plan = (planResult.data ?? undefined) as Project['plan'] | undefined;
    }
    await store.save(project);
    opts.onProjectCreated?.(project.id, ownerId);
    // Счётчики — единая форма DTO у всех ответов с проектом (новый: 0/0).
    return c.json(await projectDetailWithCounts(project), 201);
  });

  app.get('/:id', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const id = c.req.param('id');
    if (isRemoteRef(id)) {
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getProject(toLocalId(id))) as Record<string, unknown>;
        return c.json(toRemote(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const project = await store.load(id);
    if (!project) {
      return jsonNotFound(c);
    }
    // ADR-089: чтение проекта — owner / любой участник / LEAD / ADMIN. Права на
    // редактирование (canManage/canEditContent) этим не расширяются.
    if (!canRead(c, project, await currentUserId(c))) {
      return jsonForbidden(c);
    }
    // Счётчики в детали — не «украшение»: UI перечитывает деталь на каждое
    // `project.updated` и кладёт её в стор вместо сводки списка (иначе бейдж
    // группы терялся и «схлопывался» до числа загруженных строк).
    return c.json(await projectDetailWithCounts(project));
  });

  // ADR-071 §2.4: проектный MCP-скоуп (только при заданном источнике серверов).
  if (opts.getMcpServers) {
    // PROP-146: набор серверов зависит от проекта (instance + проектные записи
    // именно этого проекта) — поэтому оба источника параметризованы `projectId`.
    const knownMcpServers = (projectId: string): string[] => opts.getMcpServers?.(projectId) ?? [];
    // PROP-125: источник сервера (`local`/`server`) — бейдж «серверный» в UI.
    // Без опции — пустая карта (контракт ответа единый).
    const sources: (projectId: string) => Record<string, 'local' | 'server'> =
      opts.getMcpServerSources ?? (() => ({}));

    app.get('/:id/mcp', auth.requireAuth, async (c) => {
      const mcpId = c.req.param('id');
      // Гибрид (ADR-042): проектный MCP-скоуп удалённого проекта — на сервере.
      // `knownServers` берём **только** из ответа сервера: локальный реестр к
      // удалённому проекту отношения не имеет (иначе UI показал бы чужие имена).
      if (isRemoteRef(mcpId)) {
        const remoteClient = resolveClient();
        if (!remoteClient) {
          return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
        }
        try {
          return c.json(await remoteClient.getProjectMcp(toLocalId(mcpId)));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(mcpId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canManage(c, project, userId)) return jsonForbidden(c);
      return c.json({
        enabled: project.mcp?.enabled ?? [],
        defaultOn: project.mcp?.defaultOn ?? [],
        knownServers: knownMcpServers(project.id),
        // PROP-125: источник каждого сервера (`local`/`server`).
        sources: sources(project.id),
      });
    });

    app.put('/:id/mcp', auth.requireAuth, async (c) => {
      const mcpId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const parsed = projectMcpUpdateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
      }
      // Гибрид (ADR-042): права и известные серверы проверяет сервер проекта —
      // локальный список сюда не подмешивается.
      if (isRemoteRef(mcpId)) {
        const remoteClient = resolveClient();
        if (!remoteClient) {
          return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
        }
        try {
          return c.json(await remoteClient.updateProjectMcp(toLocalId(mcpId), parsed.data));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(mcpId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canManage(c, project, userId)) return jsonForbidden(c);

      const known = new Set(knownMcpServers(project.id));
      for (const name of [...(parsed.data.enabled ?? []), ...(parsed.data.defaultOn ?? [])]) {
        if (!known.has(name)) {
          return c.json({
            error: { code: 'VALIDATION_ERROR', message: `MCP-сервер "${name}" не найден` },
          }, 400);
        }
      }

      // PROP-145: включение записи в проект делает проект потребителем её
      // секрета — право проверяется тем же швом, что при создании записи
      // (instance-секрет без ADMIN/LEAD, чужой проектный секрет, `hash` →
      // отказ). Проверка до записи: частичных включений не бывает.
      if (opts.mcpSecretGuard) {
        const secretViolation = await opts.mcpSecretGuard.checkServers(
          c,
          project.id,
          [...(parsed.data.enabled ?? []), ...(parsed.data.defaultOn ?? [])],
        );
        if (secretViolation) {
          const status = secretViolation.code === 'MCP_SECRET_NOT_FOUND' ? 404 : 403;
          return c.json({
            error: {
              code: secretViolation.code,
              message: secretViolation.message,
              ...(secretViolation.reason ? { reason: secretViolation.reason } : {}),
            },
          }, status);
        }
      }

      const current = project.mcp ?? { enabled: [], defaultOn: [] };
      project.mcp = {
        enabled: parsed.data.enabled ?? current.enabled,
        defaultOn: parsed.data.defaultOn ?? current.defaultOn,
        // PROP-125 §2: маркер авто-сида (`remoteSeeded`) сохраняем — иначе
        // правка панели стирала бы его и серверный дефолт возвращался в
        // проект при следующем коннекте, хотя пользователь его выключил.
        ...(current.remoteSeeded ? { remoteSeeded: current.remoteSeeded } : {}),
      };
      project.updatedAt = new Date().toISOString();
      await store.save(project);

      // Инвариант 27: `project.updated` в канал проекта (ADR-162) + инстансное
      // `mcp.updated` со `scope: 'project'`; имя сервера не передаём.
      await opts.onProjectChanged?.(project.id, 'updated');
      // PROP-146: `scopeId` — проектный контекст записи (клиент панели MCP
      // отличает проектную запись от instance-записи того же имени).
      opts.onMcpChanged?.({
        action: 'update',
        scope: 'project',
        projectId: project.id,
        scopeId: project.id,
      });
      // Живое обновление: серверы, включённые по умолчанию в проекте,
      // подключаются сразу (best-effort) — статус в панели без ожидания хода.
      opts.connectMcpServers?.(project.mcp.defaultOn);

      return c.json({
        enabled: project.mcp.enabled,
        defaultOn: project.mcp.defaultOn,
        knownServers: knownMcpServers(project.id),
        // PROP-125: источник каждого сервера (`local`/`server`).
        sources: sources(project.id),
      });
    });
  }

  app.put('/:id', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const id = c.req.param('id');
    if (isRemoteRef(id)) {
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = await c.req.json().catch(() => ({}));
      try {
        const updated = (await remoteClient.updateProject(toLocalId(id), body)) as Record<string, unknown>;
        return c.json(toRemote(updated));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const project = await store.load(id);
    if (!project) {
      return jsonNotFound(c);
    }
    const body = await c.req.json().catch(() => ({}));
    const userId = await currentUserId(c);

    // PROP-133 §3.2: `visibility` — производная величина, записывать нельзя.
    if (body.visibility !== undefined) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: VISIBILITY_READ_ONLY_MESSAGE } }, 400);
    }

    // D5: горизонтальная авторизация. Проверки до любых мутаций — при отказе
    // проект не меняется вовсе.
    // - смена workspace — только владелец / LEAD / ADMIN (ADR-075);
    // - изменение контента (name/description/…/plan) — владелец / EDITOR / LEAD / ADMIN.
    if (body.workspace !== undefined && !canManage(c, project, userId)) {
      return jsonForbidden(c);
    }
    // PROP-135 Ф6a: профиль исполнения проекта — операционная настройка
    // (как `workspace`/MCP-скоуп): owner / LEAD / ADMIN, не EDITOR.
    if (body.executor !== undefined && !canManage(c, project, userId)) {
      return jsonForbidden(c);
    }
    // п.13: дефолтный агент/модель и allowlist агентов/моделей — тоже
    // операционная настройка проекта (влияет на сессии всех участников):
    // owner / LEAD / ADMIN, EDITOR — нет.
    if (body.llm !== undefined && !canManage(c, project, userId)) {
      return jsonForbidden(c);
    }
    if (
      projectContentFields.some((field) => body[field] !== undefined)
      && !canEditContent(c, project, userId)
    ) {
      return jsonForbidden(c);
    }
    // PROP-133 §3.1: состояние доступа (`members`/`group_members`/
    // `everyone_role`) меняет только `canManage` (автор / OWNER / LEAD /
    // ADMIN). EDITOR меняет контент, но не доступ (инвариант 21).
    const accessChangeRequested =
      body.members !== undefined
      || body.group_members !== undefined
      || body.everyone_role !== undefined;
    if (accessChangeRequested && !canManage(c, project, userId)) {
      return jsonForbidden(c);
    }
    let accessChange: ParsedProjectAccess | null = null;
    if (accessChangeRequested) {
      const parsedAccess = parseProjectAccessBody(body as Record<string, unknown>, project.ownerId);
      if (!parsedAccess.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedAccess.message } }, 400);
      }
      accessChange = parsedAccess.value;
    }

    // Метаданные (icon/color): только канонические ключи; null/undefined — сброс.
    if (body.icon !== undefined && body.icon !== null && !isProjectIconKey(body.icon)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('icon', body.icon, PROJECT_ICON_KEYS) },
      }, 400);
    }
    if (body.color !== undefined && body.color !== null && !isProjectColorKey(body.color)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('color', body.color, PROJECT_COLOR_KEYS) },
      }, 400);
    }

    // ADR-160: политика памяти проекта (`{ provider }`). Поле не задано — не
    // трогаем; `provider: undefined` внутри объекта тоже не затирает значение.
    // Пустая строка нормализуется в `null` (сброс выбора); существование
    // провайдера на инстансе здесь НЕ проверяется (висячее имя — `missing` в UI).
    if (body.memory !== undefined) {
      const rawMemory = body.memory;
      const normalizedMemory =
        rawMemory && typeof rawMemory === 'object' && !Array.isArray(rawMemory)
        && typeof (rawMemory as Record<string, unknown>).provider === 'string'
          ? {
              ...(rawMemory as Record<string, unknown>),
              provider: ((rawMemory as Record<string, unknown>).provider as string).trim() || null,
            }
          : rawMemory;
      const parsedMemory = projectMemoryUpdateSchema.safeParse(normalizedMemory);
      if (!parsedMemory.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedMemory.error.message } }, 400);
      }
      if (parsedMemory.data.provider !== undefined) {
        project.memory = { ...project.memory, provider: parsedMemory.data.provider };
      }
    }

    if (body.name !== undefined) project.name = body.name;
    if (body.description !== undefined) project.description = body.description;
    if (body.current_task !== undefined) project.currentTask = body.current_task;
    if (body.invariants !== undefined) {
      if (typeof body.invariants !== 'string') {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'invariants должен быть строкой' },
        }, 400);
      }
      // Текстовая запись заменяет список одним элементом и синхронизирует
      // производную строку; метаданные авторства штампуются тем же швом, что
      // и `PUT /:id/invariants`. Превышение лимита — 400, не 500.
      try {
        applyProjectInvariantsText(project, body.invariants, userId, nowISO());
      } catch (err) {
        if (
          err instanceof ProjectInvariantsLimitExceededError
          || err instanceof ProjectInvariantsValidationError
        ) {
          return c.json({ error: { code: 'VALIDATION_ERROR', message: err.message } }, 400);
        }
        throw err;
      }
    }
    if (body.icon !== undefined) project.icon = body.icon ?? undefined;
    if (body.color !== undefined) project.color = body.color ?? undefined;
    if (body.workspace !== undefined) {
      if (managed) {
        if (typeof body.workspace === 'string' && body.workspace.trim()) {
          const resolved = await provisionWorkspace(
            store,
            body.name ?? project.name,
            body.workspace,
            body.confirmOutsideRoot,
            workspaceRoot(),
            outsideRootPolicy(),
            true,
          );
          if (!resolved.ok) {
            return c.json({ error: { code: resolved.code, message: resolved.message } }, resolved.status);
          }
          project.workspace = resolved.workspace;
        } else {
          // Явная очистка workspace — без авто-имени.
          project.workspace = undefined;
        }
      } else if (typeof body.workspace === 'string') {
        // ADR-075: нормализация + создание каталога workspace (mkdir -p).
        const resolved = await resolveWorkspaceForLocalProject(
          body.workspace,
          body.confirmOutsideRoot,
          workspaceRoot(),
          outsideRootPolicy(),
        );
        if (!resolved.ok) {
          return c.json({ error: { code: resolved.code, message: resolved.message } }, resolved.status);
        }
        project.workspace = resolved.workspace;
      } else {
        project.workspace = body.workspace || undefined;
      }
    }
    if (body.repos !== undefined) project.repos = body.repos;
    // PROP-135 Ф6a: профиль исполнения проекта (owner/LEAD/ADMIN).
    // `profile: null`/`''` и `allowedProfiles: null`/`[]` сбрасывают значение:
    // пустой список = «профилей нет» (ADR-135, аддендум), `null` — потолок не задан.
    if (body.executor !== undefined) {
      const parsedExecutor = projectExecutorUpdateSchema.safeParse(body.executor);
      if (!parsedExecutor.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedExecutor.error.message } }, 400);
      }
      const catalog = opts.executionProfileCatalog;
      const knownProfile = (name: string): boolean =>
        !catalog || catalog.profiles.length === 0 || catalog.profiles.includes(name);
      const next: ProjectExecutorSettings = { ...(project.executor ?? {}) };
      const profileValue = parsedExecutor.data.profile;
      if (profileValue !== undefined) {
        const profile = (profileValue ?? '').trim();
        if (profile === '') {
          delete next.profile;
        } else if (!knownProfile(profile)) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Неизвестный профиль исполнения: "${profile}". Доступные: ${catalog!.profiles.join(', ')}`,
            },
          }, 400);
        } else {
          next.profile = profile;
        }
      }
      const allowedValue = parsedExecutor.data.allowedProfiles;
      if (allowedValue !== undefined) {
        const list = [...new Set((allowedValue ?? []).map((name) => name.trim()).filter(Boolean))];
        const unknown = list.filter((name) => !knownProfile(name));
        if (unknown.length > 0) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Неизвестные профили исполнения в allowedProfiles: ${unknown.join(', ')}. Доступные: ${catalog!.profiles.join(', ')}`,
            },
          }, 400);
        }
        // ADR-135 (аддендум): `null` — потолок не задан; `[]` — «профилей нет»
        // (fail-closed), а не «без ограничения».
        if (allowedValue === null) delete next.allowedProfiles;
        else next.allowedProfiles = list;
      }
      // PROP-135 (браузерный контур): браузерный профиль проекта и его
      // потолок — отдельный каталог, exec-имена не принимаются (и наоборот).
      const browserCatalog = opts.browserProfileCatalog;
      const knownBrowserProfile = (name: string): boolean =>
        !browserCatalog || browserCatalog.profiles.length === 0 || browserCatalog.profiles.includes(name);
      const browserProfileValue = parsedExecutor.data.browserProfile;
      if (browserProfileValue !== undefined) {
        const profile = (browserProfileValue ?? '').trim();
        if (profile === '') {
          delete next.browserProfile;
        } else if (!knownBrowserProfile(profile)) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Профиль браузера не найден: "${profile}". Доступные: ${browserCatalog!.profiles.join(', ')}`,
            },
          }, 400);
        } else {
          next.browserProfile = profile;
        }
      }
      const allowedBrowserValue = parsedExecutor.data.allowedBrowserProfiles;
      if (allowedBrowserValue !== undefined) {
        const list = [...new Set((allowedBrowserValue ?? []).map((name) => name.trim()).filter(Boolean))];
        const unknown = list.filter((name) => !knownBrowserProfile(name));
        if (unknown.length > 0) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Профили браузера не найдены в allowedBrowserProfiles: ${unknown.join(', ')}. Доступные: ${browserCatalog!.profiles.join(', ')}`,
            },
          }, 400);
        }
        // ADR-135 (аддендум): `null` — потолок не задан; `[]` — «профилей нет».
        if (allowedBrowserValue === null) delete next.allowedBrowserProfiles;
        else next.allowedBrowserProfiles = list;
      }
      // ADR-135 (аддендум): профиль обязан входить в список разрешённых
      // (список задан — в том числе пустой: тогда профиль запрещён).
      if (next.profile !== undefined && next.allowedProfiles !== undefined
        && !next.allowedProfiles.includes(next.profile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль исполнения должен входить в список разрешённых: ${next.profile}`,
          },
        }, 400);
      }
      if (next.browserProfile !== undefined && next.allowedBrowserProfiles !== undefined
        && !next.allowedBrowserProfiles.includes(next.browserProfile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль браузера должен входить в список разрешённых: ${next.browserProfile}`,
          },
        }, 400);
      }
      project.executor = next.profile === undefined && next.allowedProfiles === undefined
        && next.browserProfile === undefined && next.allowedBrowserProfiles === undefined
        ? undefined
        : next;
    }
    // п.13: дефолтный агент/модель проекта и allowlist агентов/моделей.
    // Merge поверх текущей секции: `null`/`''`/`[]` сбрасывают значение,
    // `undefined` — «не менять». Секция без единого поля снимается целиком.
    if (body.llm !== undefined) {
      const parsedLlm = await parseProjectLlmBody(c, body.llm, project.llm, opts.llmCatalog);
      if (!parsedLlm.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedLlm.message } }, 400);
      }
      project.llm = parsedLlm.value;
    }
    const planResult = planFieldSchema.safeParse(body.plan);
    if (planResult.success && planResult.data !== undefined) {
      project.plan = (planResult.data ?? undefined) as Project['plan'] | undefined;
    }
    // PROP-133 §3.1: состояние доступа — полная замена набора (не merge),
    // как у остальных проектных полей; `everyone_role: null` снимает
    // публикацию. Аудит — «было/стало» по полям доступа (после записи).
    let accessBefore: unknown = null;
    if (accessChange) {
      accessBefore = accessSnapshot(project);
      if (accessChange.members !== undefined) {
        project.members = accessChange.members;
      }
      if (accessChange.groupMembers !== undefined) {
        project.groupMembers = Object.keys(accessChange.groupMembers).length > 0
          ? accessChange.groupMembers
          : undefined;
      }
      if (accessChange.hasEveryoneRole) {
        project.everyoneRole = accessChange.everyoneRole;
      }
    }
    project.updatedAt = new Date().toISOString();
    await store.save(project);
    if (accessChange) {
      await auditAccessChange(userId, accessBefore, accessSnapshot(project));
    }
    // ADR-118 §4: проект изменён — сессии проекта получают `project.updated`
    // (другие клиенты перечитывают проект/план/настройки).
    // ADR-140 Ф2: если в этом запросе менялось **состояние доступа** — вид
    // изменения `access` (одно событие, не два): подписки клиентов на сессии
    // проекта надо пересчитать, иначе доступ применяется только к новым
    // подключениям.
    await opts.onProjectChanged?.(project.id, accessChange ? 'access' : 'updated');
    return c.json(await projectDetailWithCounts(project));
  });

  /**
   * ADR-140 Ф3: передача владения проектом (`POST /:id/transfer`).
   *
   * Право — текущий владелец или `ADMIN` (`canTransfer`); `LEAD`, участники
   * с ролью `owner` и `EDITOR` — нет. Новый владелец становится `owner`
   * (`ownerId` + `members`), прежний владелец (если это другой пользователь) —
   * `editor` (доступ к содержимому не теряется, право управления — да).
   *
   * Ошибки: `404 NOT_FOUND` (нет проекта), `403 FORBIDDEN` (нет права),
   * `400 VALIDATION_ERROR` (нет `user_id`, лишние поля, передача самому себе,
   * сервисная идентичность, неизвестный/неактивный получатель).
   */
  app.post('/:id/transfer', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: удалённый проект (`remote:`) — владение передаётся на сервере
    // проекта; локальная копия прав доступа не имеет.
    if (isRemoteRef(id)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Передача владения удалённым проектом не поддерживается',
        },
      }, 400);
    }
    const project = await store.load(id);
    if (!project) {
      return jsonNotFound(c);
    }
    const userId = await currentUserId(c);
    if (!canTransfer(c, project, userId)) {
      return jsonForbidden(c);
    }

    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = projectTransferSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }
    const targetId = parsed.data.user_id;
    // Передача самому себе — владелец не меняется (опечатка, а не намерение).
    if (targetId === userId) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Передача владения самому себе не поддерживается',
        },
      }, 400);
    }
    // Сервисные идентичности (`service:<keyId>`) — не люди: владельцем
    // проекта пользователь не становится.
    if (targetId.startsWith('service:')) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Передача владения сервисной идентичности не поддерживается',
        },
      }, 400);
    }
    // Получатель должен существовать и быть активным.
    const target = opts.resolveTransferTarget
      ? await opts.resolveTransferTarget(targetId)
      : (targetId === userId ? { id: targetId, active: true } : null);
    if (!target || !target.active) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Пользователь-получатель не найден или неактивен',
        },
      }, 400);
    }

    // Правка — атомарно (`store.mutate`): чтение и запись под локом хранилища
    // (parallelная правка другого контура не теряется).
    let accessBefore: unknown = null;
    const updated = await store.mutate(id, (p) => {
      accessBefore = accessSnapshot(p);
      const previousOwnerId = p.ownerId;
      p.ownerId = targetId;
      p.members = { ...(p.members ?? {}), [targetId]: ProjectRole.OWNER };
      // Прежний владелец не теряет доступ к содержимому проекта.
      if (previousOwnerId && previousOwnerId !== targetId) {
        p.members[previousOwnerId] = ProjectRole.EDITOR;
      }
      p.updatedAt = new Date().toISOString();
    });
    if (!updated) {
      return jsonNotFound(c);
    }
    await auditAccessChange(userId, accessBefore, accessSnapshot(updated));
    // ADR-140 Ф2: смена состояния доступа — вид `access` (подписки клиентов
    // на сессии проекта пересчитываются).
    await opts.onProjectChanged?.(updated.id, 'access');
    return c.json(await projectDetailWithCounts(updated));
  });

  // POST /api/v2/projects/:id/archive — PROP-154 (Ф1): архив (read-only). Владелец/ADMIN/LEAD.
  app.post('/:id/archive', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const project = await store.load(id);
    if (!project) return jsonNotFound(c);
    const uid = await currentUserId(c);
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    if (!canManage(c, project, uid) && !elevated) return jsonForbidden(c);
    if (project.archivedAt) return c.json(await projectSummaryWithCounts(project), 200);
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    if (!body.force) {
      const blockers = await opts.archivePreflightProject?.(id) ?? [];
      if (blockers.length > 0) {
        return c.json(
          {
            error: {
              code: 'ARCHIVE_BLOCKED',
              message: messages.archiveBlocked?.(c, blockers.map((b) => b.reason)) ?? `Архивация заблокирована: ${blockers.map((b) => b.reason).join('; ')}`,
              details: { reasons: blockers.map((b) => b.reason), blockers },
            },
          },
          409,
        );
      }
    }
    // Порядок важен: **сначала архив** (`store.save` — авторитетная мутация,
    // она должна состояться, даже если гашение привязок упадёт), затем
    // best-effort отключение привязок (решение владельца: не удалять — флаг),
    // затем каскад архивации сессий, затем уведомление сессий проекта. Обратный
    // порядок оставлял бы проект вне архива с уже погашенными
    // расписаниями/таймерами, а падение гашения отменяло бы саму архивацию.
    project.archivedAt = nowISO();
    // `project.updatedAt` НЕ присваиваем: архив — служебная метка, а не правка
    // содержимого. Переставленное время «прыгало» бы в дереве проектов (оно
    // сортируется по `updatedAt`), хотя проект не менялся — дефект PROP-154 (Ф4).
    await store.save(project);
    if (opts.disableProjectBindings) {
      try {
        await opts.disableProjectBindings(id);
      } catch (err) {
        // Сбой гашения не отменяет архив и не ломает ответ: проект уже в архиве,
        // привязки можно погасить повторно (`force` / ручное отключение).
        console.warn(
          `[projects] отключение привязок при архивации не удалось: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // PROP-154 (Ф4): каскад — архив проекта гасит и его сессии, иначе «архив
    // проекта» остаётся полузамороженным состоянием (сессии продолжают ходы и
    // пишут в замороженное дерево). Preflight выше уже проверил, что живых
    // привязок в сессиях нет, поэтому каскад безопасен.
    // Сбой каскада (или отсутствие менеджера) **не отменяет** архив: проект уже
    // в архиве, сессии можно погасить повторным вызовом.
    await cascadeProjectSessions(id, 'archive');
    // Инвариант 27: мутация видна другому клиенту — `project.updated` в канал проекта (ADR-162).
    // Вид `archive`: у клиентов поменялась архивность сессий — перечитать списки.
    await opts.onProjectChanged?.(project.id, 'archive');
    // Счётчики — **после** каскада: сессии только что переехали в архивные.
    return c.json(await projectSummaryWithCounts(project), 200);
  });

  // POST /api/v2/projects/:id/unarchive — PROP-154 (Ф1): выход из архива (без preflight).
  // Привязки/терминалы/процессы НЕ восстанавливаются (решение владельца).
  app.post('/:id/unarchive', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const project = await store.load(id);
    if (!project) return jsonNotFound(c);
    const uid = await currentUserId(c);
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    if (!canManage(c, project, uid) && !elevated) return jsonForbidden(c);
    if (!project.archivedAt) return c.json(await projectSummaryWithCounts(project), 200);
    project.archivedAt = undefined;
    // `project.updatedAt` не присваиваем — та же причина: служебная метка не
    // должна переставлять проект в дереве (PROP-154 Ф4).
    await store.save(project);
    // PROP-154 (Ф4): поднимаем **только** каскадно погашенные сессии (маркер
    // `archivedByProject`): ручной архив сессии — решение человека, выход из
    // архива проекта его не отменяет.
    await cascadeProjectSessions(id, 'unarchive');
    await opts.onProjectChanged?.(project.id, 'unarchive');
    // Счётчики — **после** каскада: каскадно погашенные сессии уже вернулись в активные.
    return c.json(await projectSummaryWithCounts(project), 200);
  });

  // POST /api/v2/projects/:id/favorite — PROP-154 (Ф2): toggle «Избранного» у текущего пользователя.
  //
  // Ресурс проверяется **на границе**, как у остальных проектных роутов
  // (инвариант 16): несуществующий id — 404, чужой/нечитаемый проект — 403
  // (тем же предикатом `canRead`, что `GET /:id`). Без этого списком
  // «Избранное» можно было набить произвольные id: UI читает видимость сам,
  // но значение всё равно писалось в per-user документ.
  app.post('/:id/favorite', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const project = await store.load(id);
    if (!project) return jsonNotFound(c);
    const uid = await currentUserId(c);
    if (!uid) return jsonForbidden(c);
    if (!canRead(c, project, uid)) return jsonForbidden(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело favorite-запроса' } }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof (body as Record<string, unknown>).favorite !== 'boolean') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело favorite-запроса' } }, 400);
    }
    if (!opts.userSettings) return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Per-user настройки недоступны' } }, 503);
    const service = new UserSettingsService({
      userSettings: opts.userSettings,
      publishUserEvent: userSettingsEventPublisher(opts.userSettingsEventBus),
    });
    const settings = await service.toggleFavoriteProject(uid, project.id, (body as Record<string, unknown>).favorite as boolean);
    return c.json({ settings: docToWire(settings) }, 200);
  });

  app.delete('/:id', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const id = c.req.param('id');
    if (isRemoteRef(id)) {
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        await remoteClient.deleteProject(toLocalId(id));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
      return c.body(null, 204);
    }
    const project = await store.load(id);
    if (!project) {
      return jsonNotFound(c);
    }
    const userId = await currentUserId(c);
    if (!canManage(c, project, userId)) {
      return jsonForbidden(c);
    }
    // ADR-118 §4: уведомляем сессии проекта **до** удаления (пока они видны).
    await opts.onProjectChanged?.(project.id, 'deleted');
    await store.delete(project.id);
    return c.body(null, 204);
  });

  // ADR-114: контур worktree проекта (инвентарь, создание, удаление, prune).
  // Права — по правилам проекта (инвариант 21): чтение — право чтения,
  // мутации — право изменения содержимого (`VIEWER` читает, но не мутирует).
  if (opts.worktrees) {
    const worktrees = opts.worktrees;

    /** Ошибка подсистемы worktree → HTTP-ответ (код + статус из карты ошибок). */
    const worktreeError = (c: Context, err: unknown): Response => {
      if (!isWorktreeError(err)) {
        return c.json(
          { error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
          500,
        );
      }
      const status = worktreeErrorHttpStatus(err.code);
      // `WORKTREE_DIRTY` — нужен явный `force`: признак отдаётся в теле,
      // чтобы UI показал подтверждение, а не «ошибку без деталей».
      const forceRequired = err.code === 'WORKTREE_DIRTY';
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(forceRequired ? { forceRequired: true } : {}),
          },
        },
        status,
      );
    };

    /**
     * Гибрид (ADR-042): worktree удалённого проекта исполняет сервер (в
     * managed backend — тот же `WorktreeService`). `id` проекта снимается до
     * локального, id worktree уходит как есть (он скоупится проектом).
     */
    const remoteWorktreeClient = (c: Context): RemoteBackendClient | Response => {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      return remoteClient;
    };

    // Список worktree проекта.
    app.get('/:id/worktrees', auth.requireAuth, async (c) => {
      const wtProjectId = c.req.param('id');
      if (isRemoteRef(wtProjectId)) {
        const remoteClient = remoteWorktreeClient(c);
        if (remoteClient instanceof Response) return remoteClient;
        try {
          const list = (await remoteClient.listProjectWorktrees(toLocalId(wtProjectId))) as Record<string, unknown>;
          return c.json(toRemoteWorktreeList(list));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(wtProjectId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canRead(c, project, userId)) return jsonForbidden(c);
      const summaries = await worktrees.list(project.id, project);
      return c.json({ worktrees: summaries });
    });

    // Создание worktree. Статический сегмент `prune` объявлен ниже, но
    // пути различаются по методу — конфликта нет.
    app.post('/:id/worktrees', auth.requireAuth, async (c) => {
      const wtProjectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const parsed = worktreeCreateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
      }
      if (isRemoteRef(wtProjectId)) {
        const remoteClient = remoteWorktreeClient(c);
        if (remoteClient instanceof Response) return remoteClient;
        try {
          const created = (await remoteClient.createProjectWorktree(
            toLocalId(wtProjectId),
            parsed.data as Record<string, unknown>,
          )) as Record<string, unknown>;
          return c.json(
            {
              ...(created.worktree && typeof created.worktree === 'object'
                ? { worktree: toRemoteWorktree(created.worktree as Record<string, unknown>) }
                : created),
              ...(created.setup ? { setup: created.setup } : {}),
            },
            201,
          );
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(wtProjectId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canEditContent(c, project, userId)) return jsonForbidden(c);

      try {
        const result = await worktrees.create(project.id, project, parsed.data, userId);
        opts.onWorktreeUpdated?.(project.id, { worktreeId: result.worktree.id, action: 'created' });
        return c.json(
          { worktree: result.worktree, ...(result.setup ? { setup: result.setup } : {}) },
          201,
        );
      } catch (err) {
        return worktreeError(c, err);
      }
    });

    // Prune: записи без каталога + `git worktree prune`.
    app.post('/:id/worktrees/prune', auth.requireAuth, async (c) => {
      const wtProjectId = c.req.param('id');
      // Тело опционально: пустое/отсутствующее — успех. Непустое — строгая
      // схема `worktreePruneSchema` (параметров у операции нет, лишнее поле —
      // ошибка валидации, а не молчаливое игнорирование).
      const rawBody = await c.req.json().catch(() => undefined);
      const bodyIsEmpty = rawBody === undefined
        || rawBody === null
        || (typeof rawBody === 'object' && !Array.isArray(rawBody) && Object.keys(rawBody).length === 0);
      if (!bodyIsEmpty) {
        const parsedPrune = worktreePruneSchema.safeParse(rawBody);
        if (!parsedPrune.success) {
          return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedPrune.error.message } }, 400);
        }
      }
      if (isRemoteRef(wtProjectId)) {
        const remoteClient = remoteWorktreeClient(c);
        if (remoteClient instanceof Response) return remoteClient;
        try {
          return c.json(await remoteClient.pruneProjectWorktrees(toLocalId(wtProjectId)));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(wtProjectId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canEditContent(c, project, userId)) return jsonForbidden(c);
      try {
        const result = await worktrees.prune(project.id, project);
        if (result.recordsRemoved > 0) opts.onWorktreeUpdated?.(project.id, { action: 'pruned' });
        return c.json({ recordsRemoved: result.recordsRemoved, gitPruned: result.gitPruned });
      } catch (err) {
        return worktreeError(c, err);
      }
    });

    // Удаление worktree: `?force=true` — снимать и с незакоммиченными
    // изменениями; `?force` без значения тоже трактуется как true.
    app.delete('/:id/worktrees/:wid', auth.requireAuth, async (c) => {
      const wtProjectId = c.req.param('id');
      const forceParam = c.req.query('force');
      const force = forceParam === 'true' || forceParam === '1' || forceParam === '';
      if (isRemoteRef(wtProjectId)) {
        const remoteClient = remoteWorktreeClient(c);
        if (remoteClient instanceof Response) return remoteClient;
        try {
          // id worktree — как есть: он адресуется внутри удалённого проекта.
          await remoteClient.removeProjectWorktree(
            toLocalId(wtProjectId),
            c.req.param('wid'),
            force ? { force: true } : {},
          );
          return c.body(null, 204);
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const project = await store.load(wtProjectId);
      if (!project) return jsonNotFound(c);
      const userId = await currentUserId(c);
      if (!canEditContent(c, project, userId)) return jsonForbidden(c);
      try {
        const removed = await worktrees.remove(project.id, c.req.param('wid'), project, force ? { force: true } : {});
        opts.onWorktreeUpdated?.(project.id, { worktreeId: removed.id, action: 'removed' });
        return c.body(null, 204);
      } catch (err) {
        return worktreeError(c, err);
      }
    });
  }

  if (opts.sessionManager) {
    const sessionManager = opts.sessionManager;

    // GET /api/v2/projects/:id/stats
    app.get('/:id/stats', auth.requireAuth, async (c) => {
      const project = await store.load(c.req.param('id'));
      if (!project) return jsonNotFound(c);
      // Список сессий **всегда лёгкий** (метаданные без истории) — полный
      // список с историями давал пик heap и OOM на больших инстансах.
      // Счётчик сообщений проекта (`total_messages`) **удалён**: по лёгкому
      // списку histories нет, а считать «0» было бы ложью. Число сообщений
      // одной сессии — в `GET /sessions/:id/stats`.
      // Счётчики проекта — по **всем** его сессиям, включая архивные: токены
      // архивной сессии — такие же потраченные токены проекта, а не «удалённые».
      // `total_sessions` — число сессий проекта (архив — не удаление).
      const sessions = await sessionManager.listSessions({ projectId: project.id }, { includeArchived: true });
      let totalInput = 0;
      let totalOutput = 0;
      let totalTotal = 0;
      let totalCacheRead = 0;
      let totalCacheWrite = 0;
      let totalReasoning = 0;
      for (const s of sessions) {
        totalInput += s.inputTokens;
        totalOutput += s.outputTokens;
        totalTotal += s.totalTokens;
        totalCacheRead += s.cacheReadTokens;
        totalCacheWrite += s.cacheWriteTokens;
        totalReasoning += s.reasoningTokens;
      }
      return c.json({
        total_sessions: sessions.length,
        total_input_tokens: totalInput,
        total_output_tokens: totalOutput,
        total_tokens: totalTotal,
        total_cache_read_tokens: totalCacheRead,
        total_cache_write_tokens: totalCacheWrite,
        total_reasoning_tokens: totalReasoning,
      });
    });
  }

  return app;
}
