/**
 * HTTP-контур CRUD сессии, её сводок и «Стопа» — `GET /`, `POST /`, `GET /:id`,
 * `PATCH /:id`, `DELETE /:id`, `GET /:id/status|prompt|memory|stats`,
 * `POST /:id/abort`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S11). Под-фабрики **монтируются внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанных блоков, поэтому порядок
 * регистрации маршрутов не менялся, а поведение дословно прежнее:
 * - `POST /` — проекция `allowedProjects` до RBAC и до порта
 *   (`checkServiceProjectProjection`, ADR-052) и проверки `parentId`/`projectId`
 *   из тела (инвариант 32: родитель — доступ на запись, проект — право
 *   редактирования; архивный проект — `409 PROJECT_ARCHIVED`), создание через
 *   funnel `RequestSessionService` (ADR-089) и `session.created` в шину
 *   (инвариант 18) — прежними вызовами;
 * - `PATCH /:id` — security-поля (`settings.permission`/`mcpToolSettings`/
 *   `executorProfile`/`browserProfile`) блокирует route-level guard
 *   `session-security-fields-guard.ts` (инвариант 33; «эхо» неизменённого
 *   значения не 403), перенос между проектами идёт через `SessionMoveService`
 *   (ADR-142: `409` на живые ресурсы, согласие даёт только человек), а
 *   `projectId`-цель проверяется правом редактирования проекта (инвариант 32);
 * - `POST /:id/abort` — `Perf P3`: ответ `202 {status:'aborting'}` уходит сразу,
 *   побочные записи «после»-фазы доезжают вне ответа (`?wait=1` — прежний
 *   контракт); сама семантика «Стоп» — общий шов `sessions/turn-abort.ts`
 *   (тот же путь у инстансного тула `synth_session_stop`);
 * - `GET /:id`, `status`, `stats`, `prompt`, `memory` — **сводки без истории**
 *   (ADR-148): `SUMMARY_SERIALIZE_OPTS`, `getSessionMeta`/`getSessionExtras`,
 *   значения секретов — по праву раскрытия (ADR-036).
 *
 * Зависимости переданы явным объектом (`…RoutesDeps`). Хелперы поделены по
 * потребителям:
 * - **уехали вместе с роутами** (единственные потребители — эти маршруты):
 *   `invalidMetaMessage`, `parseMoveConsent`, `revokedAllowRules`/
 *   `addedAllowRules` (+ типы и `rulesOfPermission`), `resolveWorktreeBinding`,
 *   `resolveSessionProfileCeilings`/`intersectCeilings`/`SessionProfileCeilings`,
 *   `filterByProject`, `listPage`, `pendingApprovalCounts`/`pendingApprovalCount`,
 *   `LIST_SERIALIZE_OPTS`; `revokedAllowRules`/`addedAllowRules` реэкспортируются
 *   из `routes/sessions.ts` — импорты тестов не менялись;
 * - **переданы явно** (у них есть другие потребители в фабрике сессий либо они
 *   замыкаются на её локальное состояние): `serializeForReader` (право раскрытия
 *   секретов одно на чтение сессии и приём), `ensureParentAccess`/
 *   `ensureProjectEditAccess` (идентификаторы из тела — инвариант 32, общий шов с
 *   приёмом сообщения), `ensureModelAccess` (ACL моделей — общий с приёмом),
 *   `ensureProjectLlmConstraints` (allowlist проекта — общий с приёмом
 *   изменения настроек), `sessionSecurityFieldsGuard`/`sessionModeGuard`
 *   (route-level guard'ы фабрики: правило вторых привилегий живёт на границе).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  createResolveAuthorName,
  isProjectColorKey,
  isProjectIconKey,
  PROJECT_COLOR_KEYS,
  PROJECT_ICON_KEYS,
  SESSION_MODES,
  sessionUpdateSchema,
} from '@itphx/synth-shared';
import type { PermissionRule, ProfileStore, Session, SessionWorktree } from '@itphx/synth-shared';
import { computeSessionStats } from '../../index.js';
import type {
  ChatOrchestrator,
  ContextOptimizer,
  QueueProcessorManager,
  RequestSessionService,
} from '../../index.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
// Общие помощники постраничной выдачи (`limit`/`offset`/`next_offset`) — один
// контракт на все списки с пагинацией (сессии, проекты, пайплайны).
import { paginate, parseBoundedInt } from '../pagination.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import {
  isRemoteRef,
  mergeItems,
  toLocalId,
  toRemote,
  toRemoteSessionMemory,
} from '../../remote/aggregate.js';
// Гибридный merge списков: общий порядок миров + нарезка страницы после merge.
import { localEntries, remoteEntries, sortHybridList } from './hybrid-list.js';
import type { HybridListEntry } from './hybrid-list.js';
import { RemoteError } from '../../remote/types.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до порта и RBAC.
import { checkServiceProjectProjection, getServiceCredential } from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import { resolveAgentRoleAlias } from '../../engine/agents/migrations.js';
// ACL моделей: общий резолвер доступа — один на приём, создание и правку сессии.
import type { ModelAccessOwnerSubject, ModelPairRef } from '../../models/model-access.js';
// PROP-141 (Часть D): единая модель переноса сессии между проектами.
import { SessionMoveError } from '../../sessions/move-service.js';
import type { SessionMoveConsent, SessionMoveResult, SessionMoveService } from '../../sessions/move-service.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import { sessionAxes } from '../../analytics/recorder.js';
import { MEMORY_NAMESPACE } from '../../engine/plugins/memory-namespace.js';
// Семантика «Стоп» (`POST /:id/abort`) — единая реализация: тот же путь
// использует инстансный тул `synth_session_stop` (ADR-092).
import { abortSessionTurn } from '../../sessions/turn-abort.js';
import type { MemoryFactRepository } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from '../../storage/ports/memory-index-repository.js';
import type { WorktreeService } from '../../engine/worktree/service.js';
import { publishWorktreeUpdated, type WorktreeUpdatedInput } from '../../engine/worktree/events.js';
// P3.2: окно модели и его источник для пересчёта кэша занятости контекста.
import { resolveContextWindowInfo } from '../../engine/context/context-fit.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import { recordPermissionAudit } from '../../engine/permission/permission-audit.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { applySessionMode } from '../../engine/authority/mode.js';
import { getSessionModeDecision } from '../session-mode-guard.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Локальный пользователь standalone (владелец/актор по умолчанию). */
const LOCAL_USER_ID = 'local';

/**
 * Размер страницы списка сессий по умолчанию и максимум.
 * Решение владельца: список сессий **всегда пагинируется** — полный список
 * (тем более с историей) на больших инстансах давал пик heap и OOM.
 */
export const DEFAULT_SESSIONS_LIMIT = 100;
export const MAX_SESSIONS_LIMIT = 500;

/**
 * Значение `?project_id=`, означающее «сессии **без проекта**».
 *
 * Не id проекта и не remote-ref: пустой параметр = «фильтра нет», поэтому
 * для группы «Без проекта» в дереве нужен отдельный маркер (адресная догрузка
 * страниц проекта, а не глобальная страница всех проектов).
 */
export const NO_PROJECT_FILTER = 'none';

/** Тексты ответов группы CRUD/сводок (i18n инстанса, `SessionRouteMessages`). */
export interface SessionCrudRouteMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `SESSION_ARCHIVED` — правка архивной сессии вне whitelist. */
  archived: (c: Context) => string;
  /** F-P1 (security-аудит): 400 — родительская сессия не найдена/недоступна. */
  parentNotFound: (c: Context) => string;
}

/** Сериализация сессии для читателя (очистка секретов — по праву раскрытия). */
export type SerializeSessionForReader = (
  c: Context,
  session: Session,
  userId?: string,
  serializeOpts?: Pick<
    SerializeSessionOptions,
    'includeMessages' | 'includePromptStates' | 'contextOptimizer' | 'pendingApprovals'
  >,
) => Promise<ReturnType<typeof serializeSession>>;

/** Общий минимум зависимостей всех под-фабрик группы (доступ, менеджер, гибрид). */
interface SessionRoutesCommonDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`). */
  scoped: ScopeGuardFactory;
  sessionManager: SessionManager;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionCrudRouteMessages;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /** Гибрид включён (`deps.getRemoteClient` передан) — `remote:`-ветки активны. */
  hasRemoteGetter: boolean;
  resolveClient: () => RemoteBackendClient | undefined;
  /** Преобразовать `RemoteError` в HTTP-ответ API v2 (общий шов фабрики). */
  mapRemoteError: (c: Context, err: unknown) => Response | undefined;
}

/** Зависимости CRUD-контура сессии (`GET /`, `POST /`, `GET/PATCH/DELETE /:id`). */
export interface SessionCrudRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  orchestrator: ChatOrchestrator;
  /** Реестр агентов для сериализации сводки сессии. */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  contextOptimizer?: ContextOptimizer;
  /** ADR-089: единый funnel создания сессий (не задан — прямой `createSession`). */
  requestSessionService?: RequestSessionService;
  /** ADR-115: blob-порт ссылок на объекты (снятие ссылок при удалении сессии). */
  attachments?: { blobRefs?: BlobRefRepository };
  projectStore?: ProjectStoreLike;
  /**
   * ADR-114: сервис worktree — привязка сессии к worktree.
   * Не задан — поле `worktreeId` в PATCH отвечает «недоступно».
   */
  worktreeService?: WorktreeService;
  /** PROP-141 (Часть D): единый шов переноса сессии между проектами. */
  moveService?: SessionMoveService;
  /** Журнал security-аудита: правка сессионных allow-правил (`revoke`/`allow`). */
  securityAudit?: SecurityAuditRepository;
  executionProfileCatalog?: ExecutionProfileCatalog;
  browserProfileCatalog?: ExecutionProfileCatalog;
  /** ADR-089: сквозной обзор (ADMIN/LEAD) — `GET /` возвращает все сессии. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** ADR-089: проекты-участия пользователя (видимость проектных сессий). */
  resolveMemberProjectIds?: (c: Context, userId: string) => Promise<string[]> | string[];
  /** ADR-089 (standalone): нормализация legacy-владельца при чтении. */
  localOwnerResolver?: LocalOwnerResolver;
  /** Владелец при создании сессии (по умолчанию `resolveUserId`). */
  resolveOwner: (c: Context) => string | Promise<string>;
  /** Агент по умолчанию для новой сессии без `settings.agentRole`. */
  resolveDefaultAgent: () => string | Promise<string>;
  /** Публиковать `session.renamed` при смене title. Core — true; backend — false. */
  publishRenamed: boolean;
  /** Публиковать `session.deleted` ДО удаления. Core — true; backend — false. */
  publishDeletedBefore: boolean;
  /** EventHub-хуки (backend): подписка до publish. */
  onSessionCreated?: (userId: string, sessionId: string) => void | Promise<void>;
  onSessionDeleted?: (userId: string, sessionId: string) => void | Promise<void>;
  /** F-P2: route-level guard security-полей сессии (инвариант 33). */
  sessionSecurityFieldsGuard: Middleware;
  /** ADR-106 Ф4: route-level guard области режима сессии. */
  sessionModeGuard: Middleware;
  /** F-P1 (инвариант 32): доступ к `parentId` из тела (вид доступа — write). */
  ensureParentAccess: (c: Context, parentId: string, owner: string) => Promise<Response | null>;
  /** F-P1b (инвариант 32): право редактирования проекта из тела. */
  ensureProjectEditAccess: (
    c: Context,
    projectId: string | undefined,
    userId: string,
    checkOpts?: { rejectArchived?: boolean },
  ) => Promise<Response | null>;
  /** ACL моделей (шов фабрики сессий). */
  ensureModelAccess: (
    c: Context,
    subject: ModelAccessOwnerSubject,
    pairs: readonly ModelPairRef[],
  ) => Promise<Response | null>;
  /** Ограничения проекта (`project.llm`) — allowlist агента/модели. */
  ensureProjectLlmConstraints: (
    c: Context,
    args: {
      projectId: string | undefined;
      agentRole?: string | undefined;
      provider?: string | undefined;
      model?: string | undefined;
    },
  ) => Promise<Response | null>;
  /** Ответ сессии с очисткой значений секретов по праву раскрытия. */
  serializeForReader: SerializeSessionForReader;
}

/** Зависимости сводок сессии (`GET /:id/status|prompt|memory`). */
export interface SessionSummaryRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  /** Живой процессор сессии (`processor_running` в ответе `GET /:id/status`). */
  queueManager: QueueProcessorManager;
  contextOptimizer?: ContextOptimizer;
  /** ADR-107: память сессии (вкладка «Память»); не задан — `provider.active:false`. */
  memory?: {
    facts: MemoryFactRepository;
    indexes: MemoryIndexRepository;
    isPluginActive: () => boolean;
  };
  projectStore?: ProjectStoreLike;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: (
    c: Context,
    id: string,
    run: (client: RemoteBackendClient, localId: string) => Promise<unknown>,
    map?: (result: unknown) => unknown,
    status?: 200 | 201 | 202 | 204,
  ) => Promise<Response | null>;
}

/** Зависимости статистики сессии (`GET /:id/stats`). */
export interface SessionStatsRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  /** Профили (имена авторов в статистике). */
  profilesStore?: ProfileStore;
  /** Гибридный форвард к `remote:`-сессии — общий шов фабрики сессий. */
  forwardRemoteSession: (
    c: Context,
    id: string,
    run: (client: RemoteBackendClient, localId: string) => Promise<unknown>,
    map?: (result: unknown) => unknown,
    status?: 200 | 201 | 202 | 204,
  ) => Promise<Response | null>;
}

/** Зависимости «Стопа» (`POST /:id/abort`). */
export interface SessionAbortRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  orchestrator: ChatOrchestrator;
  /** ADR-102: сборщик `activity` (aborts); не задан → no-op. */
  analytics?: AnalyticsRecorder;
}

/**
 * ADR-135 (аддендум): потолки профилей сессии — агент (по роли) ∩ проект.
 *
 * Список, **заданный** областью, — потолок (пустой = «профилей нет»); не
 * заданный — ограничения от области нет. Эффективный потолок — пересечение
 * заданных списков; ни один не задан — потолка нет (`undefined`).
 */
interface SessionProfileCeilings {
  execAllowed?: string[];
  browserAllowed?: string[];
}

/** Пересечение двух списков потолка (`undefined` — ограничения нет). */
function intersectCeilings(
  agent: readonly string[] | undefined,
  project: readonly string[] | undefined,
): string[] | undefined {
  if (agent === undefined && project === undefined) return undefined;
  const base = agent ?? project ?? [];
  const other = agent === undefined ? project : agent;
  if (other === undefined) return [...base];
  return base.filter((name) => other.includes(name));
}

/**
 * Потолки профилей сессии: агент (по `settings.agentRole`, с алиасами прежнего
 * набора ролей) и проект сессии. Недоступные источники (нет реестра/стора,
 * ошибка чтения) — ограничения не добавляют (fail-closed на неизвестном
 * запрете не ломает правку сессии).
 */
async function resolveSessionProfileCeilings(
  session: Session,
  deps: Pick<SessionCrudRoutesDeps, 'orchestrator' | 'projectStore'>,
): Promise<SessionProfileCeilings> {
  let agentAllowed: string[] | undefined;
  let agentBrowserAllowed: string[] | undefined;
  const registry = deps.orchestrator?.agentRegistry ?? null;
  const role = session.settings.agentRole;
  if (registry && role) {
    const found = registry.get(role)
      ?? (resolveAgentRoleAlias(role) ? registry.get(resolveAgentRoleAlias(role)!) : undefined);
    agentAllowed = found?.allowedProfiles;
    agentBrowserAllowed = found?.allowedBrowserProfiles;
  }
  let projectAllowed: string[] | undefined;
  let projectBrowserAllowed: string[] | undefined;
  if (deps.projectStore && session.projectId) {
    try {
      const project = await deps.projectStore.load(session.projectId);
      projectAllowed = project?.executor?.allowedProfiles;
      projectBrowserAllowed = project?.executor?.allowedBrowserProfiles;
    } catch {
      // Проект недоступен — ограничения проекта не применяются.
    }
  }
  return {
    execAllowed: intersectCeilings(agentAllowed, projectAllowed),
    browserAllowed: intersectCeilings(agentBrowserAllowed, projectBrowserAllowed),
  };
}

/** Сообщение о недопустимом значении метаданных с перечнем допустимых ключей. */
function invalidMetaMessage(label: 'icon' | 'color', value: unknown, allowed: readonly string[]): string {
  return `Недопустимое значение ${label}: "${String(value)}". Допустимые: ${allowed.join(', ')}`;
}

/**
 * PROP-141 (Часть D): разбор согласия на последствия переноса сессии.
 *
 * Флаги явные: «согласиться на всё» одним `force` нельзя. Необъектное
 * значение — `'invalid'` (роут отвечает 400), `undefined`/`null` — согласия
 * нет (перенос без согласия блокируется при блокерах).
 */
function parseMoveConsent(raw: unknown): SessionMoveConsent | 'invalid' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const value = raw as Record<string, unknown>;
  const result: SessionMoveConsent = {};
  if (value.stop_running !== undefined) {
    if (typeof value.stop_running !== 'boolean') return 'invalid';
    result.stop_running = value.stop_running;
  }
  if (value.cancel_automations !== undefined) {
    if (typeof value.cancel_automations !== 'boolean') return 'invalid';
    result.cancel_automations = value.cancel_automations;
  }
  return result;
}

/**
 * Изменение allow-записи правил (для журнала решений `scope:'permission'`).
 *
 * `pattern` не задан — правило тула целиком (`execute_shell: 'allow'`); задан —
 * паттерн объектного правила (`read_file: { '/x/a.txt': 'allow' }`).
 */
export interface AllowRuleDelta {
  tool: string;
  pattern?: string;
  action: 'allow';
}

/** Снятая allow-запись правил (для аудита `action:'revoke'`). */
export type RevokedAllowRule = AllowRuleDelta;

/** Добавленная allow-запись правил (для аудита `action:'allow'`, F-P3). */
export type AddedAllowRule = AllowRuleDelta;

/**
 * Карта правил из значения `permission` неизвестной формы.
 *
 * Тело `PATCH /:id` приходит из частичной схемы настроек, поэтому `permission`
 * там `unknown` (`{} | null`), а не `PermissionConfig`: сужаем аккуратно, форма
 * вне контракта считается «правил нет».
 */
function rulesOfPermission(value: unknown): Record<string, PermissionRule> {
  if (!value || typeof value !== 'object') return {};
  const rules = (value as { rules?: unknown }).rules;
  if (!rules || typeof rules !== 'object') return {};
  return rules as Record<string, PermissionRule>;
}

/**
 * Какие **allow**-правила исчезли при замене секции `permission` в `PATCH /:id`.
 *
 * Сравнение по канонической форме: строковое `'allow'` — правило тула целиком,
 * объект — паттерны. Паттерн считается живым, если после правки allow-ит либо
 * он сам, либо правило тула целиком (последнее шире). `ask`/`deny` в before не
 * интересуют: `revoke` пишется только для выданных разрешений.
 */
export function revokedAllowRules(before: unknown, after: unknown): RevokedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const revoked: RevokedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(beforeRules)) {
    const next = afterRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Та же строка `allow` — правило осталось.
      if (next === 'allow') continue;
      revoked.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Правило тула целиком осталось `allow` — паттерн всё ещё разрешён.
      if (next === 'allow') continue;
      if (typeof next === 'object' && next !== null && next[pattern] === 'allow') continue;
      revoked.push({ tool, pattern, action: 'allow' });
    }
  }
  return revoked;
}

/**
 * Какие **allow**-правила появились при замене секции `permission` в `PATCH /:id`
 * (F-P3: журнал решений должен фиксировать и выдачу разрешения).
 *
 * Симметрично {@link revokedAllowRules}: пара `tool`/`pattern`, у которой в
 * `after` стоит `allow`, а в `before` её не было. Правило тула целиком
 * (`execute_shell: 'allow'`) считается добавленным, только если раньше allow не
 * было ни целиком, ни для паттернов — иначе это расширение существующего
 * гранта и оно тоже попадает в журнал (паттерны нового правила перечисляются
 * отдельными записями). `ask`/`deny` в `after` не интересуют: выдачей считается
 * только разрешение.
 */
export function addedAllowRules(before: unknown, after: unknown): AddedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const added: AddedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(afterRules)) {
    const prev = beforeRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Тул целиком уже был разрешён — новых прав не выдано.
      if (prev === 'allow') continue;
      added.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Тул целиком уже был `allow` — паттерн уже был разрешён (шире).
      if (prev === 'allow') continue;
      if (typeof prev === 'object' && prev !== null && prev[pattern] === 'allow') continue;
      added.push({ tool, pattern, action: 'allow' });
    }
  }
  return added;
}

/**
 * ADR-029: число ожидающих ответа подтверждений по сессиям.
 *
 * Считается **один раз на запрос** (один проход по реестру ожиданий), а не
 * на каждую сессию страницы. Нужно дереву сессий: после перезагрузки
 * страницы живой стор клиента пуст, а метка «ждёт подтверждения прав»
 * должна остаться (поле DTO `pending_approvals`).
 *
 * Seam не задан (частичный мок оркестратора в тестах) — счётчик пустой,
 * поле `pending_approvals` = 0 (ожиданий нет).
 */
export function pendingApprovalCounts(orchestrator: ChatOrchestrator): Map<string, number> {
  return orchestrator.listPendingApprovalCounts?.() ?? new Map<string, number>();
}

/**
 * ADR-029: число ожиданий подтверждения для DTO сессии (`pending_approvals`).
 *
 * Источник — **менеджер ожиданий** (`PermissionApprovalManager.listPendingCounts`):
 * он считает и живые ожидания (реестр в памяти процесса), и восстановленные
 * после рестарта инстанса (снимок из хранилища ожиданий). Документ сессии
 * в этом не участвует: запись ожидания в него — полная замена истории, а
 * результаты параллельных тулов пишутся точечно (`appendMessage`,
 * ADR-118 §4) → гонка lost update.
 */
export function pendingApprovalCount(session: Session, liveCounts: Map<string, number>): number {
  return liveCounts.get(session.id) ?? 0;
}

/**
 * API CRUD сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard
 * (`server/session-access-guard.ts`, инвариант 16).
 */
export function createSessionCrudRoutes(deps: SessionCrudRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    orchestrator,
    messages,
    agentRegistry,
    serializeForReader,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
    resolveUserId,
    resolveOwner,
    resolveDefaultAgent,
    ensureParentAccess,
    ensureProjectEditAccess,
    ensureModelAccess,
    ensureProjectLlmConstraints,
    sessionSecurityFieldsGuard,
    sessionModeGuard,
    publishRenamed,
    publishDeletedBefore,
    onSessionCreated,
    onSessionDeleted,
    resolveElevated,
    resolveMemberProjectIds,
    localOwnerResolver,
  } = deps;

  /**
   * Ответ списка `GET /`: история сообщений и состояние промпта не отдаются.
   * `listSessions(...)` **всегда лёгкий** (метаданные без истории), а этот DTO
   * не добавляет её обратно. Очередь (`pending_messages`/`pending_count`),
   * статус, `current_stream`, настройки и счётчики сохраняются.
   */
  const LIST_SERIALIZE_OPTS = { includeMessages: false, includePromptStates: false } as const;

  /**
   * Локальная фильтрация списка по project_id. remote-ref (`remote:<uuid>`)
   * фильтровать локально нельзя — его обрабатывает remote-ветка/вызывающая сторона.
   *
   * `project_id=none` — **сессии без проекта**. Отдельное значение нужно потому, что
   * у `GET /sessions?project_id=` нет другого способа выразить «без проекта»
   * (пустой параметр = «фильтра нет»), а дереву сессий нужна **адресная**
   * догрузка каждой группы, включая «Без проекта»: глобальная страница приносила
   * строки всех проектов сразу (растут все группы, текущая получает только
   * попавшее в страницу). `none` — не id проекта, поэтому remote-ref-ветка
   * (`isRemoteRef`) его не перехватывает и `REMOTE_UNAVAILABLE` не возникает.
   */
  const filterByProject = (items: Session[], projectId?: string): Session[] => {
    if (!projectId) return items;
    if (projectId === NO_PROJECT_FILTER) return items.filter((s) => !s.projectId);
    return isRemoteRef(projectId) ? items : items.filter((s) => s.projectId === projectId);
  };

  /**
   * Страница списка сессий: `{sessions, total, main_total, offset, limit, next_offset}`.
   *
   * - `total` — число видимых сессий (после фильтра видимости и `project_id`);
   * - `main_total` — число **основных** (не саб-агентских) сессий в том же
   *   фильтре, **не зависит** от `limit`/`offset`. Считается на сервере, потому
   *   что бейдж группы в дереве не должен зависеть от пагинации: клиент знает
   *   только загруженные страницы, а обещание «Показать ещё N» должно совпадать
   *   с числом реально добавляемых строк. Счёт — по уже прочитанному набору
   *   (`visible`/объединённый гибридный), без дополнительных чтений хранилища;
   * - `next_offset` — курсор следующей страницы (`null`, если страница последняя);
   * - `remote_offline` — аддитивный признак offline-деградации гибрида: удалённая
   *   сторона недоступна, в странице только локальный мир (ADR-123).
   */
  const listPage = <T>(
    sessions: T[],
    total: number,
    mainTotal: number,
    offset: number,
    limit: number,
    nextOffset: number | null,
    options: { remoteOffline?: boolean } = {},
  ) => ({
    sessions,
    total,
    main_total: mainTotal,
    offset,
    limit,
    next_offset: nextOffset,
    ...(options.remoteOffline ? { remote_offline: true } : {}),
  });

  /**
   * ADR-114 §5.2: резолв записи worktree для привязки сессии.
   *
   * Запись чужого проекта выглядит как отсутствующая (существование не
   * выдаётся). Резолв вынесен из тела PATCH: при переносе проекта запись
   * ищется **до** переноса (проект-цель известен из запроса), иначе неудачная
   * привязка откатила бы уже выполненный перенос.
   */
  const resolveWorktreeBinding = async (
    projectId: string | undefined,
    worktreeId: string,
  ): Promise<
    | { binding: SessionWorktree }
    | { error: { status: 400 | 404 | 409; code: string; message: string } }
  > => {
    if (!projectId) {
      return {
        error: {
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'Привязать worktree можно только сессии с проектом',
        },
      };
    }
    if (!deps.worktreeService) {
      return {
        error: {
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'Привязка к worktree в этом инстансе недоступна',
        },
      };
    }
    const summaries = await deps.worktreeService.list(projectId);
    const found = summaries.find((item) => item.id === worktreeId);
    if (!found) {
      return { error: { status: 404, code: 'WORKTREE_NOT_FOUND', message: 'Worktree не найден' } };
    }
    if (found.exists === false) {
      return {
        error: {
          status: 409,
          code: 'WORKTREE_DIRECTORY_MISSING',
          message: `Каталог worktree не найден: ${found.directory}`,
        },
      };
    }
    return {
      binding: {
        worktreeId: found.id,
        projectId: found.projectId,
        ...(found.repoPath !== undefined ? { repoPath: found.repoPath } : {}),
        directory: found.directory,
        branch: found.branch,
      },
    };
  };

  app.get('/', requireAuth, scoped('sessions:read'), async (c) => {
    const projectId = c.req.query('project_id') || undefined;
    // Пагинация списка (решение владельца): страница по умолчанию 100, максимум
    // 500. Нечисловой/отрицательный `limit`/`offset` → 400 (не молча правим).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_SESSIONS_LIMIT, MAX_SESSIONS_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (offset === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'offset должен быть целым числом' } }, 400);
    }
    const userId = await resolveUserId(c);
    // PROP-154 (Ф1): `include_archived` — список «Архив» показывает архив вместе
    // с активными (`true`/`1`). Без параметра поведение прежнее — архив скрыт
    // (фильтр живёт в `SessionManager.listSessions`, пагинация — после него).
    const includeArchivedRaw = c.req.query('include_archived');
    const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
    // Без параметра вызов остаётся прежним (один аргумент): архив скрыт самим
    // `SessionManager.listSessions`.
    const listSessions = (filter: Parameters<SessionManager['listSessions']>[0]) =>
      includeArchived
        ? sessionManager.listSessions(filter, { includeArchived: true })
        : sessionManager.listSessions(filter);
    // ADR-089: видимость списка. elevated (ADMIN/LEAD) — все сессии; иначе свои
    // личные + сессии проектов-участий (командная видимость).
    const elevated = (await resolveElevated?.(c)) ?? false;
    const memberProjectIds = elevated
      ? []
      : (await resolveMemberProjectIds?.(c, userId)) ?? [];
    let sessions: Session[];
    if (elevated) {
      // Список **всегда лёгкий** (метаданные без истории): список не должен
      // загружать `messages` всех сессий (на больших инстансах это OOM).
      sessions = await listSessions({});
    } else {
      // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) трактуется
      // как локальный — иначе такие сессии выпадают из списка `local`.
      const ownerIds = localOwnerResolver
        ? [...(await localOwnerResolver.resolveLocalOwnerIds())]
        : undefined;
      sessions = memberProjectIds.length > 0
        ? await listSessions({ userId, projectIds: memberProjectIds, ownerIds })
        : await listSessions({ userId, ownerIds });
    }

    // Видимость уже применена менеджером; дальше — фильтр проекта.
    const visible = filterByProject(sessions, projectId);

    /**
     * Число **основных** (не саб-агентских) сессий в наборе — поле `main_total`.
     *
     * Считается по уже прочитанному набору (дополнительных чтений хранилища
     * нет) и не зависит от `limit`/`offset`: дерево берёт из него бейдж группы и
     * итог порционной догрузки, а размер страницы к этому счёту отношения не имеет.
     * Саб-агенты в счёт не входят: они живут строками под родителем, а не
     * самостоятельными строками группы.
     */
    const isMainSession = (s: Session): boolean => s.sessionOrigin !== 'subagent';
    const mainCountOf = (items: Session[]): number => items.filter(isMainSession).length;
    /** То же по объединённому гибридному набору (локальные сущности + DTO). */
    const mainCountOfEntries = (entries: HybridListEntry<unknown>[]): number =>
      entries.filter((entry) => (entry.origin === 'local'
        ? (entry.value as Session).sessionOrigin !== 'subagent'
        : (entry.value as Record<string, unknown>).session_origin !== 'subagent')).length;

    // ADR-029: число висящих подтверждений по сессиям — **один раз на запрос**
    // (один проход по реестру ожиданий), не на каждую сессию страницы.
    // Нужно дереву сессий: после перезагрузки страницы живой стор клиента
    // пуст, а метка «ждёт подтверждения прав» должна остаться.
    const pendingCounts = pendingApprovalCounts(orchestrator);
    const serializeLocalPage = (items: Session[]) =>
      Promise.all(
        items.map((s) => serializeForReader(c, s, userId, {
          ...LIST_SERIALIZE_OPTS,
          pendingApprovals: pendingApprovalCount(s, pendingCounts),
        })),
      );

    if (!hasRemoteGetter) {
      // Локальный мир: страница нарезается сразу (сериализуем только страницу).
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    const remoteClient = resolveClient();

    // Запрос удалённого мира без настроенного гибрида — ошибка, а не локальный список.
    if (projectId && isRemoteRef(projectId) && !remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }

    if (!remoteClient) {
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    try {
      // Гибрид: список **обоих** миров. Удалённая сторона забирается целиком
      // (обход страниц), merge сортируется по времени записи, и только потом
      // нарезается страница — иначе порядок «новые сверху» ломался бы на
      // границе миров, а курсор `next_offset` нельзя было бы выдать.
      // `none` (сессии без проекта) уходит удалённой стороне как есть: это тот
      // же маркер фильтра, а не id проекта — локального id у него нет.
      const remoteProjectId = projectId && isRemoteRef(projectId) ? toLocalId(projectId) : projectId;
      const remoteAll = await remoteClient.listAllSessions(remoteProjectId);
      // Локальные сессии удалённого проекта не существуют — мир «local» пуст.
      const localList = projectId && isRemoteRef(projectId) ? [] : visible;
      // Фильтр по проекту на клиенте нужен только для remote-ref проекта
      // (удалённая сторона фильтрует сама по локальному id проекта).
      const remoteFilter = projectId && isRemoteRef(projectId) ? { remoteProjectId: projectId } : undefined;
      const entries: HybridListEntry<unknown>[] = [
        ...localEntries(localList),
        ...remoteEntries(mergeItems([], remoteAll.items, remoteFilter)),
      ];
      const sorted = sortHybridList(entries);
      const { page, total, next_offset } = paginate(sorted, offset, limit);
      // `main_total` — по объединённому (локальные + удалённые) набору: бейдж
      // группы не должен зависеть от пагинации ни одного из миров.
      const mainTotal = mainCountOfEntries(sorted);
      // Локальные записи сериализуем только для страницы (история в DTO не идёт).
      // Локальные сессии получают счётчик подтверждений; удалённые — DTO
      // приходит от удалённой стороны (там же считается свой счётчик).
      const items = await Promise.all(
        page.map((entry) => (entry.origin === 'local'
          ? serializeForReader(c, entry.value as Session, userId, {
            ...LIST_SERIALIZE_OPTS,
            pendingApprovals: pendingApprovalCount(entry.value as Session, pendingCounts),
          })
          : entry.value as Record<string, unknown>)),
      );
      // Кап страниц удалённого обхода: список неполон — курсор выдавать нельзя.
      if (remoteAll.truncated) {
        console.warn('[hybrid] удалённый список сессий обрезан капом страниц — next_offset не выдаётся');
        return c.json(listPage(items, total, mainTotal, offset, limit, null));
      }
      return c.json(listPage(items, total, mainTotal, offset, limit, next_offset));
    } catch (err) {
      // Offline-деградация: сервер недоступен — отдаём локальный мир и
      // отмечаем это аддитивным `remote_offline` (UI не должен выглядеть так,
      // будто удалённые сессии пропали).
      if (err instanceof RemoteError) {
        console.warn(`[hybrid] удалённый backend недоступен (${err.code}): ${err.message}`);
        if (projectId && isRemoteRef(projectId)) {
          return c.json(listPage([], 0, 0, offset, limit, null, { remoteOffline: true }));
        }
        const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
        const localDto = await serializeLocalPage(page);
        return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset, { remoteOffline: true }));
      }
      throw err;
    }
  });

  app.post('/', requireAuth, scoped('sessions:create'), async (c) => {
    const body = await c.req.json().catch(() => ({}));

    // Гибрид: создание удалённой сессии на backend (только при настроенном геттере).
    if (hasRemoteGetter && body.origin === 'remote') {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const forwarded: Record<string, unknown> = { ...body };
      delete forwarded.origin;
      if (typeof forwarded.project_id === 'string') forwarded.project_id = toLocalId(forwarded.project_id);
      if (typeof forwarded.projectId === 'string') forwarded.projectId = toLocalId(forwarded.projectId);
      try {
        const created = (await remoteClient.createSession(forwarded)) as Record<string, unknown>;
        return c.json(toRemote(created), 201);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const owner = await resolveOwner(c);

    // F-P1 (security-аудит, HIGH): `parentId` — ссылка на ресурс, приходящая в
    // ТЕЛЕ запроса; проверка доступа к родителю — ДО создания сессии (инвариант
    // 16). Иначе автор наследует правила чужой сессии (ADR-029) и получает
    // запись грантов в неё. Нестроковое/пустое значение — «родителя нет»
    // (ссылка на ресурс — строковый id; такая форма вне контракта).
    const parentIdRaw = body.parent_id || body.parentId;
    const parentId = typeof parentIdRaw === 'string' && parentIdRaw !== '' ? parentIdRaw : undefined;
    if (parentId) {
      const parentDenied = await ensureParentAccess(c, parentId, owner);
      if (parentDenied) return parentDenied;
    }

    // ADR-052 (этап I): проектная проекция — сессия адресует проект
    // (`project_id`/`projectId`); при заданном `allowedProjects` чужой проект → 403.
    const createDenied = checkServiceProjectProjection(c, body.project_id || body.projectId || undefined);
    if (createDenied) return createDenied;

    // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в теле
    // запроса; право на проект проверяем ДО создания сессии (инвариант 16):
    // сессия получает рабочую директорию проекта, то есть её file/shell/git-тулы
    // работают в дереве проекта.
    const createProjectIdRaw = body.project_id || body.projectId;
    const createProjectDenied = await ensureProjectEditAccess(
      c,
      typeof createProjectIdRaw === 'string' && createProjectIdRaw !== '' ? createProjectIdRaw : undefined,
      await resolveUserId(c),
      { rejectArchived: true },
    );
    if (createProjectDenied) return createProjectDenied;

    // ACL модели: создаваемая сессия сразу адресует пару `provider/model` из
    // тела (владелец известен — сама сессия ещё нет). Проверка — до создания:
    // иначе сессия была бы создана с парой, которой владелец не вправе
    // пользоваться, и первый же ход упал бы в движке.
    const createModelDenied = await ensureModelAccess(c, { ownerId: owner }, [{
      provider: body.settings?.provider,
      model: body.settings?.model,
    }]);
    if (createModelDenied) return createModelDenied;

    // п.13: ограничения проекта (allowlist агента/модели) — до создания: иначе
    // сессия появилась бы с парой/агентом, которых в проекте быть не может.
    // Проверяются **явные** значения тела (дефолты проекта валидируются при
    // записи проекта и входят в собственные списки).
    const createProjectLlmDenied = await ensureProjectLlmConstraints(c, {
      projectId: typeof createProjectIdRaw === 'string' && createProjectIdRaw !== ''
        ? createProjectIdRaw
        : undefined,
      agentRole: body.settings?.agentRole,
      provider: body.settings?.provider,
      model: body.settings?.model,
    });
    if (createProjectLlmDenied) return createProjectLlmDenied;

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

    // ADR-089: создание сессии — тоже событие. При заданном funnel идём через
    // `RequestSessionService.request` (эмит `session_requested`, единые правила);
    // иначе — прямой materialization-примитив `SessionManager.createSession`.
    // п.13: приоритет дефолтов (явный запрос > дефолт проекта > дефолт
    // инстанса) применяет **funnel** (`RequestSessionService`): здесь только
    // явные значения тела — иначе дефолт инстанса, проставленный в роуте,
    // выглядел бы «явным» и перебивал дефолт проекта.
    //
    // Прямой путь (`createSession` без funnel — деградированный инстанс/тесты)
    // сохраняет прежнее поведение: агент инстанса проставляется здесь.
    const explicitSettings = { ...body.settings };
    const created = deps.requestSessionService
      ? await deps.requestSessionService.request(
          {
            initiator: 'user',
            intent: 'explicit',
            title: body.name || body.title || undefined,
            icon: body.icon ?? undefined,
            color: body.color ?? undefined,
            projectId: body.project_id || body.projectId || undefined,
            parentId,
            sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
            settings: explicitSettings,
          },
          { userId: owner },
        )
      : await sessionManager.createSession({
          title: body.name || body.title || undefined,
          icon: body.icon ?? undefined,
          color: body.color ?? undefined,
          projectId: body.project_id || body.projectId || undefined,
          parentId,
          sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
          settings: {
            ...explicitSettings,
            agentRole: explicitSettings.agentRole ?? await resolveDefaultAgent(),
          },
          userId: owner,
        });
    if (!created) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось создать сессию' } }, 500);
    }
    const session = created;
    // ADR-075/D5: createSession сам проставляет ownerId из userId; выставляем
    // явно для совместимости и чтобы serializeSession отдавал owner_id.
    // Правка — точечная: полная запись снимка затёрла бы параллельную
    // дозапись сообщений (порт `mutateMeta`, `updatedAt` двигается — паритет
    // с прежним `updateSession`).
    session.ownerId = owner;
    const owned = await sessionManager.mutateMeta(session.id, (meta) => {
      meta.ownerId = owner;
    });
    if (owned.found) session.updatedAt = owned.session.updatedAt;
    // Хук подписки EventHub вызываем ДО publish: EventBus не буферизует события,
    // и `session.created` с 0 подписчиков теряется (backend подписывал клиента раньше).
    await onSessionCreated?.(await resolveUserId(c), session.id);
    eventBus.publish(session.id, 'session.created', serializeSession(session, { agentRegistry }));
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(session, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
      201,
    );
  });

  app.get('/:id', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSession(toLocalId(id))) as Record<string, unknown>;
        return c.json(toRemote(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 (этап 5): сводка сессии читается **без истории** — метаданные
    // (`getSessionMeta`: атрибуты/очередь) плюс child-наборы (`getSessionExtras`:
    // `references`/`stickyNotes`) отдельным дешёвым чтением. DTO не меняется:
    // `messages` в сводку не входят (`SUMMARY_SERIALIZE_OPTS`), а занятость
    // контекста (`context_usage`) берётся из кэша записи сессии.
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const extras = await sessionManager.getSessionExtras(id);
    if (!extras) {
      // Сессию удалили между двумя чтениями (TOCTOU): для клиента это тот же
      // 404, что и по метаданным.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const session: Session = {
      ...meta,
      references: extras.references,
      stickyNotes: extras.stickyNotes,
    };
    const readonlyDenied = checkServiceProjectProjection(c, session.projectId);
    if (readonlyDenied) return readonlyDenied;
    // ADR-036: реальные значения секретов — только читателю с правом раскрытия.
    // Сводка без истории: полная история — в `GET /:id/messages`.
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас»
    // (в списке сессий оценка не считается — она линейна по истории).
    // ADR-029: `pending_approvals` — число висящих подтверждений сессии
    // (точечный DTO показывается в UI и должен быть согласован со списком).
    return c.json(
      await serializeForReader(c, session, undefined, {
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
        pendingApprovals: pendingApprovalCount(session, pendingApprovalCounts(orchestrator)),
      }),
    );
  });

  app.patch(
    '/:id',
    requireAuth,
    scoped('sessions:prompt'),
    // F-P2 (security-аудит, HIGH): security-поля (`permission`/`mcpToolSettings`/
    // `executorProfile`/`browserProfile`) — привилегия владельца/ADMIN/LEAD, а не
    // общего write-доступа к сессии (правило — на границе, инвариант 16).
    sessionSecurityFieldsGuard,
    sessionModeGuard,
    async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = await c.req.json().catch(() => ({}));
      // PROP-141 (Часть D): перенос удалённой сессии не поддерживается —
      // удалённый backend решает это сам, локальный контур не переносит.
      if (body.project_id !== undefined || body.projectId !== undefined) {
        return c.json({
          error: {
            code: 'SESSION_MOVE_REMOTE_UNSUPPORTED',
            message: 'Сессия удалённого инстанса не переносится между проектами',
          },
        }, 409);
      }
      try {
        const updated = (await remoteClient.updateSession(toLocalId(id), body)) as Record<string, unknown>;
        return c.json(toRemote(updated));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const patchDenied = checkServiceProjectProjection(c, session.projectId);
    if (patchDenied) return patchDenied;
    const body = await c.req.json().catch(() => ({}));

    // PROP-154 (Ф1): архивная сессия — read-only; единственное исключение —
    // перенос (guard тело не читает, поэтому различает хендлер). Разрешён
    // **только** перенос: в теле нет ключей, кроме `projectId`/`project_id`
    // (хотя бы один присутствует, значение — в т.ч. `null` = «в проект по
    // умолчанию»). Иначе это правка архивной сессии (`name`/`title`/`mode`/
    // `settings`/`icon`/…) → 409. Проверка по набору ключей, а не по факту
    // «есть projectId»: иначе `{project_id, name}` прошёл бы и переименовал.
    const patchBody = (typeof body === 'object' && body !== null && !Array.isArray(body))
      ? body as Record<string, unknown>
      : {};
    const hasProjectKey = 'projectId' in patchBody || 'project_id' in patchBody;
    const moveOnly = Object.keys(patchBody).every((key) => key === 'projectId' || key === 'project_id');
    if (session.archivedAt && (!hasProjectKey || !moveOnly)) {
      return c.json({ error: { code: 'SESSION_ARCHIVED', message: messages.archived(c) } }, 409);
    }

    // Регенерация заголовка: `title: ""` (пустая строка) — пересобрать имя
    // сессии по диалогу (force). Непустой `title` — обычное переименование.
    const titleRegeneration = typeof body.title === 'string' && body.title.trim() === '';

    // Валидация тела PATCH (sessionUpdateSchema): невалидные settings/name → 400.
    // title/mode/project_id не входят в схему и обрабатываются отдельно ниже из body.
    const parsed = sessionUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Некорректные данные: ' + parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('; '),
        },
      }, 400);
    }

    // ACL модели: смена пары в настройках сессии проверяется **до** записи —
    // иначе сессия сохранила бы пару, которой владелец не вправе пользоваться
    // (сам ход упал бы в движке). Проверяется **только** фактическая смена
    // половины пары: «эхо» текущего значения (UI присылает `settings`
    // снимком) — не повод для 403.
    //
    // п.13: здесь же — ограничения проекта (allowlist агента/модели). Пару из
    // проекта PATCH **не** подставляет: только явная смена значения.
    let nextAgentRole: string | undefined;
    let nextProvider: string | undefined;
    let nextModel: string | undefined;
    if (parsed.data.settings !== undefined) {
      const changedProvider = parsed.data.settings.provider;
      const changedModel = parsed.data.settings.model;
      const pairChanged = (changedProvider !== undefined && changedProvider !== session.settings.provider)
        || (changedModel !== undefined && changedModel !== session.settings.model);
      if (pairChanged) {
        nextProvider = changedProvider ?? session.settings.provider;
        nextModel = changedModel ?? session.settings.model;
        const pairDenied = await ensureModelAccess(c, session, [{
          provider: nextProvider,
          model: nextModel,
        }]);
        if (pairDenied) return pairDenied;
      }
      // Агент: проверяем фактическую смену (UI присылает `settings` снимком).
      const changedAgent = parsed.data.settings.agentRole;
      if (changedAgent !== undefined && changedAgent !== session.settings.agentRole) {
        nextAgentRole = changedAgent;
      }
    }
    if ((nextProvider !== undefined || nextAgentRole !== undefined) && session.projectId) {
      const constraintDenied = await ensureProjectLlmConstraints(c, {
        projectId: session.projectId,
        ...(nextAgentRole !== undefined ? { agentRole: nextAgentRole } : {}),
        ...(nextProvider !== undefined ? { provider: nextProvider, model: nextModel } : {}),
      });
      if (constraintDenied) return constraintDenied;
    }

    // PROP-135 Ф6a: профиль исполнения сессии должен существовать в каталоге
    // (`execution.remote.profiles`). Каталога нет (inline/instance-пул/тесты) —
    // проверка пропускается, значение сохраняется как раньше. Пустая строка —
    // явный сброс (роутер возьмёт профиль агента/проекта/инстанса).
    const requestedExecutorProfile = parsed.data.settings?.executorProfile;
    if (requestedExecutorProfile !== undefined) {
      const profile = requestedExecutorProfile.trim();
      if (profile === '') {
        // Явный сброс (`executorProfile: ""`): ключ не сохраняем — binding
        // возьмёт профиль агента/проекта/инстанса.
        parsed.data.settings!.executorProfile = undefined;
      } else {
        const catalog = deps.executionProfileCatalog;
        if (catalog && catalog.profiles.length > 0 && !catalog.profiles.includes(profile)) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Неизвестный профиль исполнения: "${profile}". Доступные: ${catalog.profiles.join(', ')}`,
            },
          }, 400);
        }
      }
    }

    // PROP-135 (браузерный контур): браузерный профиль сессии — отдельный
    // каталог. Пустая строка — явный сброс (наследование агент→проект→инстанс).
    const requestedBrowserProfile = parsed.data.settings?.browserProfile;
    if (requestedBrowserProfile !== undefined) {
      const profile = requestedBrowserProfile.trim();
      if (profile === '') {
        parsed.data.settings!.browserProfile = undefined;
      } else {
        const browserCatalog = deps.browserProfileCatalog;
        if (
          browserCatalog
          && browserCatalog.profiles.length > 0
          && !browserCatalog.profiles.includes(profile)
        ) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Профиль браузера не найден: "${profile}". Доступные: ${browserCatalog.profiles.join(', ')}`,
            },
          }, 400);
        }
      }
    }

    // ADR-135 (аддендум): профиль сессии обязан входить в список разрешённых
    // (потолок агента/проекта). Список задан (в том числе пустой) — это потолок;
    // пустой список = «профилей нет» (fail-closed).
    if (
      requestedExecutorProfile !== undefined
      && requestedExecutorProfile.trim() !== ''
      || requestedBrowserProfile !== undefined
      && requestedBrowserProfile.trim() !== ''
    ) {
      const ceilings = await resolveSessionProfileCeilings(session, deps);
      const execProfile = (requestedExecutorProfile ?? '').trim();
      const browserProfile = (requestedBrowserProfile ?? '').trim();
      if (execProfile !== '' && ceilings.execAllowed !== undefined
        && !ceilings.execAllowed.includes(execProfile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль исполнения должен входить в список разрешённых: ${execProfile}`,
          },
        }, 400);
      }
      if (browserProfile !== '' && ceilings.browserAllowed !== undefined
        && !ceilings.browserAllowed.includes(browserProfile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль браузера должен входить в список разрешённых: ${browserProfile}`,
          },
        }, 400);
      }
    }

    // ADR-040: перенос сессии между проектами (project_id). Валидируем существование
    // нового проекта; сама мутация — единым шовом `SessionMoveService` (PROP-141,
    // Часть D): блокеры, согласие, детерминированный порядок эффектов.
    // (Валидация/авторизация — по предварительному чтению.)
    const projectParam = body.project_id ?? body.projectId;
    if (projectParam !== undefined) {
      if (projectParam) {
        if (!deps.projectStore) {
          return c.json({
            error: { code: 'INTERNAL_ERROR', message: 'Хранилище проектов недоступно' },
          }, 500);
        }
        const existing = await deps.projectStore.load(projectParam);
        if (!existing) {
          return c.json({
            error: { code: 'PROJECT_NOT_FOUND', message: 'Проект не найден' },
          }, 400);
        }
        // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в
        // теле запроса; проверка нужна только при **фактической смене** проекта
        // ("эхо" текущего `projectId` в теле не должно давать 403 и лишних
        // чтений). Уровень — редактирование целевого проекта (инвариант 21).
        if (projectParam !== session.projectId) {
          // PROP-154 (Ф4): перенос **в** архивный проект запрещён — иначе
          // в замороженном проекте появилась бы активная сессия (каскад
          // архивации гасит все его сессии, а эта попала бы после каскада).
          // Проверка — по цели: перенос **из** архивного проекта в активный
          // остаётся разрешённым (whitelist ADR-154).
          const targetProjectDenied = await ensureProjectEditAccess(
            c,
            typeof projectParam === 'string' ? projectParam : undefined,
            await resolveUserId(c),
            { rejectArchived: true },
          );
          if (targetProjectDenied) return targetProjectDenied;
        }
      }
      // ADR-052 (этап I): проектная проекция — и старая, и новая цель сессии.
      const moveDenied = checkServiceProjectProjection(c, projectParam || undefined);
      if (moveDenied) return moveDenied;
    }

    // Валидация mode — до лока (не зависит от сессии; 400 ничего не пишет).
    if (body.mode !== undefined && !SESSION_MODES.includes(body.mode)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'mode должен быть "plan", "act" или "yolo"' },
      }, 400);
    }

    // ADR-114: привязка сессии к worktree (`worktreeId`).
    //   - `null`      — снять привязку;
    //   - `'<id>'`    — привязать к записи worktree **целевого** проекта сессии
    //                   (запись чужого проекта выглядит как отсутствующая —
    //                   существование не выдаётся, ADR-114 §5.2).
    //
    // Здесь — **только разбор тела** (не зависит от состояния сессии). Резолв
    // записи и проверку принадлежности проекту делаем **под локом** (внутри
    // `withLock`): иначе параллельный перенос сессии в другой проект мог бы
    // привязать worktree прежнего проекта — чтение проекта вне лока races с
    // переносом (ADR-114 §3.4).
    const hasWorktreeParam = Object.prototype.hasOwnProperty.call(body, 'worktreeId');
    const worktreeParam = hasWorktreeParam ? (body as { worktreeId?: unknown }).worktreeId : undefined;
    const worktreeRequest = !hasWorktreeParam
      ? undefined
      : worktreeParam === null
        ? { kind: 'unbind' as const }
        : (typeof worktreeParam === 'string' && worktreeParam.trim().length > 0
          ? { kind: 'bind' as const, id: worktreeParam }
          : null);
    if (hasWorktreeParam && !worktreeRequest) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'worktreeId должен быть строкой или null',
        },
      }, 400);
    }

    // PROP-141 (Часть D): перенос сессии между проектами — единый шов.
    //
    // Порядок: 1) согласие (`move_consent`) — даёт только человек; 2) привязка
    // к worktree резолвится ДО переноса (проект-цель известен из запроса — иначе
    // неудачная привязка откатила бы уже выполненный перенос); 3) сам перенос.
    //
    // Без согласия при блокерах — 409 `SESSION_HAS_ATTACHED_STATE` с `details`
    // (counts + компактный список `{id, kind, name}`).
    let moveResult: SessionMoveResult | null = null;
    let preResolvedWorktree: SessionWorktree | undefined;
    let prevProjectBeforeMove: string | undefined;
    if (projectParam !== undefined) {
      const targetProjectId = projectParam || undefined;
      if (targetProjectId !== session.projectId) {
        // 1. Согласие: service-key согласие не даёт (403).
        const consentRaw = (body as { move_consent?: unknown; moveConsent?: unknown }).move_consent
          ?? (body as { moveConsent?: unknown }).moveConsent;
        const consent = parseMoveConsent(consentRaw);
        if (consent === 'invalid') {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'move_consent должен быть объектом с полями stop_running/cancel_automations',
            },
          }, 400);
        }
        if (consent && getServiceCredential(c)) {
          return c.json({
            error: {
              code: 'FORBIDDEN',
              message: 'Согласие на последствия переноса даёт только человек',
            },
          }, 403);
        }
        // 2. Привязка к worktree — резолвим до переноса.
        if (worktreeRequest?.kind === 'bind') {
          const resolved = await resolveWorktreeBinding(targetProjectId, worktreeRequest.id);
          if ('error' in resolved) {
            return c.json(
              { error: { code: resolved.error.code, message: resolved.error.message } },
              resolved.error.status as 400 | 404 | 409,
            );
          }
          preResolvedWorktree = resolved.binding;
        }
        // 3. Перенос — единый шов. Сервиса нет (деградированный инстанс) —
        // смена проекта выполняется прежним путём (под локом, без проверки
        // привязанного состояния): перенос остаётся доступным.
        if (deps.moveService) {
          prevProjectBeforeMove = session.projectId;
          try {
            moveResult = await deps.moveService.move({
              sessionId: id,
              targetProjectId,
              actor: (await resolveUserId(c)) || LOCAL_USER_ID,
              ...(consent ? { consent } : {}),
            });
          } catch (err) {
            if (err instanceof SessionMoveError) {
              return c.json({
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.details ? { details: err.details } : {}),
                },
              }, err.status as 400 | 404 | 409);
            }
            throw err;
          }
        }
      }
    }

    // ADR-114: привязка worktree — резолв записи **до** мутации: мутатор
    // `mutateMeta` строго синхронный (ждать I/O под локом порта нельзя).
    // Проект-цель известен: при переносе — из запроса, иначе проект сессии из
    // предварительного чтения. Принадлежность проекту перепроверяется внутри
    // мутатора по свежему `projectId` — резолв вне лока не должен привязать
    // worktree прежнего проекта (ADR-114 §3.4).
    let resolvedWorktree: SessionWorktree | undefined;
    let worktreeResolveError: { status: number; code: string; message: string } | undefined;
    if (worktreeRequest?.kind === 'bind') {
      if (preResolvedWorktree) {
        // Перенос проекта уже выполнен — запись worktree разрешена до него
        // (проект-цель известен), резолвить заново не нужно.
        resolvedWorktree = preResolvedWorktree;
      } else {
        const bindingProjectId = projectParam !== undefined
          ? (projectParam || undefined)
          : session.projectId;
        const resolved = await resolveWorktreeBinding(bindingProjectId, worktreeRequest.id);
        if ('error' in resolved) worktreeResolveError = resolved.error;
        else resolvedWorktree = resolved.binding;
      }
    }

    // Правка сессии — **точечно**, под локом порта (`mutateMeta`): полная запись
    // снимка (`saveSession`) затирала параллельную дозапись сообщений и правки
    // других запросов (lost update). `updatedAt` двигается — паритет с прежним
    // `updateSession`.
    //
    // Журнал решений (`scope:'permission'`): снятые и выданные allow-правила
    // считаются **до** мутации (источник «до» — предварительное чтение) и
    // пишутся после успешной записи — отказ по `worktreeError` = правки правил
    // нет, записи нет. F-P3: выдача `allow` (эскалация) журналируется так же,
    // как её снятие — иначе самое опасное действие не попадает в журнал вообще.
    const revokedRules = parsed.data.settings?.permission !== undefined
      ? revokedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    const addedRules = parsed.data.settings?.permission !== undefined
      ? addedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    /**
     * P3.2 × ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
     * `contextWindow`) при смене модели/провайдера **пересчитывается**, а не
     * удаляется.
     *
     * Зачем: pre-flight приёма сообщения (`POST /:id/prompt` →
     * `orchestrator.checkContextFit`) берёт базу оценки из этого кэша — в роуте
     * `session` это `SessionMeta` без истории, считать `estimatePromptTokens`
     * там нечем. Удаление кэша делало проверку **слепой ровно после смены
     * модели**: pre-flight видел ≈0 токенов и пропускал отправку в историю,
     * которая в новое (меньшее) окно не влезает — тот самый сценарий, ради
     * которого предохранитель и делался («история 500k, новая модель 200k»).
     *
     * Считается **до** мутации: `mutateMeta` строго синхронный, а оценка
     * проходит по всей истории. Настройки слиты (`...session.settings,
     * ...body.settings`): база замера берётся только у сообщения **новой**
     * модели, иначе оценка осталась бы замером прежней.
     *
     * Считается только когда запрос **фактически** меняет пару (сравнение с
     * предварительным чтением — источник «до»; свежее значение под локом
     * перепроверяет мутатор). «Эхо» той же пары историю не читает вовсе.
     *
     * Оптимизатора нет (тесты/альтернативные сборки) — прежнее поведение:
     * кэш удаляется (DTO и pre-flight посчитают своим путём).
     */
    const requestedModel = parsed.data.settings?.model;
    const requestedProvider = parsed.data.settings?.provider;
    const modelPairRequested = (requestedModel !== undefined && requestedModel !== session.settings.model)
      || (requestedProvider !== undefined && requestedProvider !== session.settings.provider);
    const contextCacheRecompute = modelPairRequested
      && typeof deps.contextOptimizer?.estimatePromptTokens === 'function'
      ? (() => {
        const optimizer = deps.contextOptimizer!;
        const estimateSession: Session = {
          ...session,
          settings: { ...session.settings, ...parsed.data.settings },
        };
        return {
          tokens: optimizer.estimatePromptTokens(estimateSession),
          // Окно — из каталога моделей (как у pre-flight: блокировать можно
          // только по окну из каталога), иначе справочное/`0` (неизвестно).
          windowTokens: resolveContextWindowInfo(optimizer, estimateSession.settings.model).windowTokens,
        };
      })()
      : undefined;
    const outcome = await sessionManager.mutateMeta<{
      prevProjectId?: string;
      prevTitle?: string;
      projectChanged: boolean;
      worktreeDetached: boolean;
      worktreeEvents: WorktreeUpdatedInput[];
      worktreeError?: { status: number; code: string; message: string };
    }>(id, (s) => {
      const prevProjectId = s.projectId;
      const prevWorktreeId = s.worktree?.worktreeId;
      let projectChanged = false;
      let worktreeDetached = false;
      const worktreeEvents: WorktreeUpdatedInput[] = [];
      // Ошибка резолва записи worktree (резолв — вне мутатора: `list` это I/O) —
      // сессия не меняется вовсе (в т.ч. перенос проекта): записи и событий нет.
      if (worktreeResolveError) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged: false,
          worktreeDetached: false,
          worktreeEvents,
          worktreeError: worktreeResolveError,
        };
      }
      if (projectParam !== undefined) {
        const resolved = projectParam || undefined;
        if (prevProjectId !== resolved) {
          s.projectId = resolved;
          s.planApproved = false;
          projectChanged = true;
          // ADR-114 §3.4: worktree принадлежит проекту — при переносе сессии
          // привязка снимается (иначе каталог был бы вне нового проекта).
          if (s.worktree) {
            s.worktree = undefined;
            worktreeDetached = true;
            // Инвентарь **старого** проекта изменился: запись отвязалась.
            if (prevProjectId) {
              worktreeEvents.push({
                projectId: prevProjectId,
                ...(prevWorktreeId !== undefined ? { worktreeId: prevWorktreeId } : {}),
                action: 'detached',
              });
            }
          }
        }
      }
      // Запись чужого проекта: `projectId` сессии мог смениться между резолвом
      // (вне лока) и мутацией — привязку не применяем, сессия не меняется
      // (для запроса это тот же «чужой worktree», что и в отсутствии записи).
      if (resolvedWorktree && resolvedWorktree.projectId !== s.projectId) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged,
          worktreeDetached,
          worktreeEvents,
          worktreeError: {
            status: 404,
            code: 'WORKTREE_NOT_FOUND',
            message: 'Worktree не найден',
          },
        };
      }
      // ADR-114: привязка/отвязка worktree (после смены проекта: привязка
      // должна принадлежать проекту сессии на момент записи).
      if (resolvedWorktree) {
        s.worktree = resolvedWorktree;
        worktreeEvents.push({
          projectId: s.projectId ?? '',
          worktreeId: resolvedWorktree.worktreeId,
          action: 'attached',
        });
      } else if (worktreeRequest?.kind === 'unbind') {
        s.worktree = undefined;
        // Отвязка без прежней привязки — ничего не изменилось: события нет.
        if (prevWorktreeId && s.projectId) {
          worktreeEvents.push({
            projectId: s.projectId,
            worktreeId: prevWorktreeId,
            action: 'detached',
          });
        }
      }
      if (body.name !== undefined) s.title = body.name;
      let prevTitle: string | undefined;
      if (titleRegeneration) {
        // Регенерация заголовка: имя здесь НЕ меняем — его пересоберёт
        // оркестратор после лока (LLM-вызов под локом сессии запрещён).
        prevTitle = s.title;
      } else if (body.title !== undefined) {
        prevTitle = s.title;
        s.title = body.title;
      }
      if (body.icon !== undefined) s.icon = parsed.data.icon ?? undefined;
      if (body.color !== undefined) s.color = parsed.data.color ?? undefined;
      if (body.mode !== undefined) {
        // ADR-106 Ф4 (шаг C): область режима решает граничный guard — общий
        // режим сессии (одиночная сессия) или режим только этого принципала
        // (многопользовательская сессия: чужие ходы не меняются).
        const modeDecision = getSessionModeDecision(c);
        applySessionMode(s, body.mode, modeDecision?.scope ?? { kind: 'session' });
      }
      if (parsed.data.settings !== undefined) {
        // Семантика прежняя: поверх текущих настроек (merge по ключам верхнего
        // уровня), а не замена объекта целиком.
        const prevModel = s.settings.model;
        const prevProvider = s.settings.provider;
        s.settings = { ...s.settings, ...parsed.data.settings };
        // ADR-119/ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
        // `contextWindow`) посчитан для окна **прежней** модели. Смена модели или
        // провайдера делает его неверным (замер чужой модели против нового окна),
        // поэтому кэш **пересчитывается** для новой модели (`contextCacheRecompute`,
        // посчитан до мутации): pre-flight приёма сообщения берёт базу оценки
        // именно отсюда, и удаление кэша делало бы его слепым ровно после смены
        // модели. «Эхо» того же значения изменением не считается.
        if (s.settings.model !== prevModel || s.settings.provider !== prevProvider) {
          if (contextCacheRecompute) {
            const { tokens, windowTokens } = contextCacheRecompute;
            // Оценка конечна и неотрицательна — иначе кэш не пишем (DTO/pre-flight
            // посчитают своим путём, как у legacy-сессии без кэша).
            if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
              s.contextTokens = tokens;
            } else {
              delete s.contextTokens;
            }
            // `0` — окно неизвестно: ключ не пишем (DTO отдаст фолбэк-оценку и
            // `estimated: true`, как при удалённом кэше окна).
            if (typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0) {
              s.contextWindow = windowTokens;
            } else {
              delete s.contextWindow;
            }
          } else {
            delete s.contextTokens;
            delete s.contextWindow;
          }
        }
      }
      return {
        prevProjectId,
        prevTitle,
        projectChanged,
        worktreeDetached,
        worktreeEvents,
        worktreeError: undefined,
      };
    }, {
      // Ошибка привязки worktree — записи нет (паритет с прежним ранним выходом).
      shouldWrite: (value) => value.worktreeError === undefined,
    });

    if (!outcome.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (outcome.value.worktreeError) {
      const worktreeError = outcome.value.worktreeError;
      return c.json(
        { error: { code: worktreeError.code, message: worktreeError.message } },
        worktreeError.status as 400 | 404 | 409,
      );
    }
    const { prevProjectId, prevTitle, projectChanged, worktreeDetached, worktreeEvents } = outcome.value;
    // Журнал решений: по одной записи на каждое изменение allow-правила
    // (`revoke` — снятие, `allow` — выдача). Best-effort: ошибка порта не ломает
    // PATCH. F-P3: актор — **запросивший** (`resolveUserId`), а не владелец
    // сессии: иначе действие ADMIN'а/участника проекта приписывалось бы
    // владельцу и расследование по журналу было бы бесполезным.
    if ((revokedRules.length > 0 || addedRules.length > 0) && deps.securityAudit) {
      const actor = (await resolveUserId(c)) || LOCAL_USER_ID;
      for (const rule of revokedRules) {
        await recordPermissionAudit(
          { repository: deps.securityAudit },
          {
            action: 'revoke',
            actor,
            before: { sessionId: id, tool: rule.tool, ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}), action: rule.action },
            after: null,
          },
        );
      }
      for (const rule of addedRules) {
        await recordPermissionAudit(
          { repository: deps.securityAudit },
          {
            action: 'allow',
            actor,
            before: null,
            // `via:'api'` — выдача пришла правкой настроек сессии через API
            // (в отличие от ответа «Разрешить в сессии» в ходе).
            after: {
              sessionId: id,
              tool: rule.tool,
              ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
              action: rule.action,
              via: 'api',
            },
          },
        );
      }
    }
    // Свежий полный снимок — для событий и ответа: `mutateMeta` возвращает
    // метаданные без истории, а DTO сессии строится из сессии.
    const updatedSession = await sessionManager.getSession(id);
    if (!updatedSession) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Регенерация заголовка (`title: ""`) — ПОСЛЕ блока локов: LLM-вызов под
    // локом сессии запрещён. Не удалось пересобрать имя — оставляем текущий
    // заголовок (остальные поля PATCH уже применены).
    let resultSession = updatedSession;
    if (titleRegeneration) {
      let regenerated: Session | null = null;
      try {
        regenerated = await orchestrator.regenerateTitle(id);
      } catch {
        regenerated = null;
      }
      if (regenerated) {
        resultSession = regenerated;
        if (publishRenamed && prevTitle !== undefined && regenerated.title !== prevTitle) {
          eventBus.publish(id, 'session.renamed', {
            session_id: id,
            title: regenerated.title,
            prev_title: prevTitle,
          });
        }
      }
    }

    // Порядок публикации сохранён: renamed → updated → moved.
    if (!titleRegeneration && publishRenamed && prevTitle !== undefined && prevTitle !== body.title) {
      eventBus.publish(updatedSession.id, 'session.renamed', { session_id: updatedSession.id, title: body.title, prev_title: prevTitle });
    }
    eventBus.publish(
      resultSession.id,
      'session.updated',
      serializeSession(resultSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
    );
    if (projectChanged) {
      eventBus.publish(updatedSession.id, 'session.moved', {
        session_id: updatedSession.id,
        project_id: updatedSession.projectId ?? null,
        prev_project_id: prevProjectId ?? null,
        // ADR-114 §3.4: привязка к worktree снята (worktree принадлежит
        // старому проекту) — факт снятия виден в событии.
        ...(worktreeDetached ? { worktree_detached: true } : {}),
      });
    }
    // ADR-114 §6: привязка/отвязка worktree — инвентарь проекта изменился
    // (статус записи attached/detached) → событие в каналы сессий проекта.
    for (const event of worktreeEvents) {
      await publishWorktreeUpdated({ eventBus, sessionStore: sessionManager }, event);
    }
    // PROP-141 (Часть D): перенос сессии снял привязку к worktree (ADR-114 §3.4)
    // — инвентарь **старого** проекта изменился, событие публикует сервис
    // переноса через effects (сам `worktree.updated` — здесь).
    if (moveResult && prevProjectBeforeMove) {
      for (const effect of moveResult.effects) {
        if (effect.kind !== 'worktree' || effect.action !== 'detached') continue;
        await publishWorktreeUpdated(
          { eventBus, sessionStore: sessionManager },
          { projectId: prevProjectBeforeMove, worktreeId: effect.id, action: 'detached' },
        );
      }
    }
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(resultSession, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  app.delete('/:id', requireAuth, scoped('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        await remoteClient.deleteSession(toLocalId(id));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
      return c.body(null, 204);
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const deleteDenied = checkServiceProjectProjection(c, session.projectId);
    if (deleteDenied) return deleteDenied;
    const userId = await resolveUserId(c);
    if (publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await sessionManager.deleteSession(session.id);
    queueManager.stop(session.id);
    // ADR-115: сообщения удалены вместе с сессией — снимаем ссылки на объекты
    // вложений (нести туда `removeByOwner` не нужно — владелец именно сообщение).
    if (deps.attachments?.blobRefs) {
      const blobRefs = deps.attachments.blobRefs;
      for (const message of session.messages) {
        await blobRefs.removeByOwner('message', message.id).catch(() => 0);
      }
    }
    if (!publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await onSessionDeleted?.(userId, session.id);
    return c.body(null, 204);
  });
  return app;
}

/**
 * Сводки сессии (`GET /:id/status|prompt|memory`). Монтируется **внутрь**
 * приложения сессий — доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionSummaryRoutes(deps: SessionSummaryRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    orchestrator,
    queueManager,
    messages,
    forwardRemoteSession,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
  } = deps;

  app.get('/:id/status', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состояние удалённой сессии (очередь/ход) знает только её backend.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStatus(localId));
    if (forwarded) return forwarded;
    // ADR-148 этап 2: состояние хода/очереди — атрибуты записи сессии:
    // метаданные с очередью вместо полного документа (история не нужна).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const statusDenied = checkServiceProjectProjection(c, session.projectId);
    if (statusDenied) return statusDenied;
    // Доступ к сессии — единственная точка истины: prefix-guard выше. Повторная
    // проверка здесь недопустима (давала разные правила: guard учитывает elevated
    // ADMIN/LEAD, а handler — нет → ложный 403 для LEAD).
    return c.json({
      blocked: !!session.status.blocked,
      pending_count: session.pendingMessages.length,
      processor_running: queueManager.isRunning(session.id),
    });
  });

  // GET /api/v2/sessions/:id/prompt — состав системного промпта (ADR-070 §2.5):
  // манифест источников + состояние промпта активного агента + последний promptMeta.
  app.get('/:id/prompt', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состав промпта собирается на стороне сессии (её история/модель).
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionPrompt(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const info = await orchestrator.getPromptInfo(session);
    return c.json(info);
  });

  /**
   * GET /api/v2/sessions/:id/memory — память сессии (ADR-107, вкладка «Память»).
   *
   * Только агрегаты: блоки памяти из **последнего** хода (`promptMeta.memory`),
   * число активных фактов в скоупе и индексы в скоупе. Текстов фактов/чанков
   * нет — доступ к содержимому остаётся у портала (ADMIN).
   *
   * Доступ — у prefix-guard (инвариант 16); здесь не дублируем.
   */
  app.get('/:id/memory', requireAuth, scoped('sessions:read'), async (c) => {
    const memoryId = c.req.param('id');
    // Гибрид (ADR-042): память удалённой сессии живёт на сервере — проксируем
    // запрос целиком (локальных портов памяти у неё нет). id в ответе
    // переписываются в `remote:` (индексы адресуются на сервере).
    if (hasRemoteGetter && isRemoteRef(memoryId)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSessionMemory(toLocalId(memoryId))) as Record<string, unknown>;
        return c.json(toRemoteSessionMemory(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(memoryId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;

    const memory = deps.memory;
    const providerActive = memory ? memory.isPluginActive() : false;

    // ADR-107: эффективная политика памяти проекта. Поле не задано/проект не
    // загружен — память включена (не блокируем). Сессия без проекта — `null`.
    let projectMemoryEnabled = true;
    if (session.projectId && deps.projectStore) {
      try {
        const project = await deps.projectStore.load(session.projectId);
        projectMemoryEnabled = project?.memory?.enabled !== false;
      } catch {
        projectMemoryEnabled = true;
      }
    }
    const projectMemory = session.projectId
      ? { enabled: projectMemoryEnabled }
      : null;

    const lastContext = (() => {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const meta = session.messages[i]?.promptMeta?.memory;
        if (meta) return meta;
      }
      return null;
    })();

    if (!memory || !providerActive) {
      return c.json({
        provider: { active: providerActive },
        scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
        projectMemory,
        lastContext,
        facts: { active: 0 },
        indexes: {
          total: 0, project: 0, instance: 0, ready: 0, building: 0, failed: 0,
          items: [],
        },
        readiness: 'unavailable',
      });
    }

    let activeFacts = 0;
    try {
      const facts = await memory.facts.list({
        namespace: MEMORY_NAMESPACE,
        status: 'active',
        limit: 1000,
      });
      activeFacts = facts.filter((fact) =>
        session.projectId
          ? fact.projectId === undefined || fact.projectId === session.projectId
          : fact.projectId === undefined,
      ).length;
    } catch {
      // Порт недоступен — показываем 0, но readiness не притворяется healthy.
    }

    /** Индекс в скоупе сессии для вкладки «Память». */
    type SessionMemoryIndexItem = {
      id: string;
      name: string;
      scope: 'project' | 'instance';
      state: string;
      enabled: boolean;
      projectId?: string;
    };
    const items: SessionMemoryIndexItem[] = [];
    try {
      const records = await memory.indexes.listIndexes({ namespace: MEMORY_NAMESPACE, limit: 1000 });
      for (const index of records) {
        const inScope = index.scope === 'instance'
          || (session.projectId ? index.projectId === session.projectId : index.projectId === undefined);
        if (!inScope) continue;
        items.push({
          id: index.id,
          name: index.name,
          scope: index.scope,
          state: index.state,
          // Инстансный индекс отключить нельзя — он всегда включён.
          enabled: index.scope === 'instance' ? true : index.enabled !== false,
          ...(index.projectId ? { projectId: index.projectId } : {}),
        });
      }
    } catch {
      // см. выше — агрегаты деградируют, ответ остаётся валидным.
    }
    // Детерминированный порядок — по имени, тайбрейкер — id.
    items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    // Агрегаты считаются из `items` (один проход, не два).
    const indexes = {
      total: items.length,
      project: 0,
      instance: 0,
      ready: 0,
      building: 0,
      failed: 0,
      items,
    };
    for (const index of items) {
      if (index.scope === 'instance') indexes.instance += 1;
      else indexes.project += 1;
      if (index.state === 'ready') indexes.ready += 1;
      else if (index.state === 'building') indexes.building += 1;
      else if (index.state === 'failed') indexes.failed += 1;
    }

    return c.json({
      provider: { active: true },
      scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
      projectMemory,
      lastContext,
      facts: { active: activeFacts },
      indexes,
      readiness: indexes.failed > 0 ? 'degraded' : 'ready',
    });
  });
  return app;
}

/**
 * Статистика сессии (`GET /:id/stats`, ADR-070 §2.6). Монтируется **внутрь**
 * приложения сессий — доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionStatsRoutes(deps: SessionStatsRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, orchestrator, messages, forwardRemoteSession, requireAuth, scoped } = deps;
  /**
   * Имя автора сообщения для статистики: тот же резолвер, что у приёма
   * сообщения (`createResolveAuthorName` по стора профилей инстанса).
   */
  const resolveAuthorName = createResolveAuthorName(deps.profilesStore);

  // GET /api/v2/sessions/:id/stats — статистика по агентам/пользователям
  // (ADR-070 §2.6): usage сообщений + рекурсивный usage саб-агентов (tool `task`).
  app.get('/:id/stats', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: usage считается по истории сессии на её стороне.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStats(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const stats = await computeSessionStats(session, {
      getSession: (id) => sessionManager.getSession(id),
      getModelPricing: (model) => orchestrator.getModelPricing(model),
      resolveAuthorName,
    });
    return c.json(stats);
  });
  return app;
}

/**
 * «Стоп» сессии (`POST /:id/abort`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionAbortRoutes(deps: SessionAbortRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    orchestrator,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    analytics,
  } = deps;

  // POST /api/v2/sessions/:id/abort — «Стоп».
  //
  // Перф длинных сессий: ответ уходит **сразу** после «начала» остановки
  // (`202 {status:'aborting'}`) — флаг отмены, отмена стрима и `requestStop`
  // дешёвые, а «после»-фаза (снятие флага/`queueStopped`, возврат steer-инъекций
  // в очередь) — записи в документ сессии, на истории в тысячи сообщений это
  // секунды. Побочные записи доезжают событиями (`stream.cancelled`,
  // `queue.stalled`/`queue.state`/`steer.dropped`, следующий `session.updated`).
  // `?wait=1` — прежнее поведение: дождаться всего и вернуть итог
  // (`200 {status:'aborted', …}`); им пользуются те, кому нужен полный результат.
  app.post('/:id/abort', requireAuth, async (c) => {
    const id = c.req.param('id');
    // `?wait=1` — дождаться «после»-фазы (прежний контракт ответа).
    const wait = c.req.query('wait') === '1';
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const result = await remoteClient.abortSession(toLocalId(id));
        // Удалённая сторона отвечает тем же контрактом: новое ядро —
        // `{status:'aborting'}` (ответ до «после»-фазы), старое — `{status:'aborted'}`.
        const aborting = (result as { status?: unknown } | null)?.status === 'aborting';
        return c.json(result, aborting ? 202 : 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Семантика «Стоп» (флаг отмены, отмена стрима, остановка процессора, снятие
    // инъекций) — единая реализация `sessions/turn-abort.ts`: тот же путь
    // использует инстансный тул `synth_session_stop` (ADR-092), чтобы правила
    // не разошлись между HTTP и чатом.
    const result = await abortSessionTurn({
      sessionManager,
      orchestrator,
      queueManager,
      eventBus: eventBus,
    }, id, session, wait ? undefined : {
      // «После»-фаза — вне ответа и вне запроса: `setTimeout(…, 0)` гарантирует,
      // что ответ уже сформирован и отдан, а сбой записи (уже перехваченный
      // внутри) не может превратиться в 500.
      defer: (run) => { setTimeout(() => { void run(); }, 0); },
    });

    // ADR-102: мера `activity.aborts` — на осях `user`/`project` сессии.
    void analytics?.recordActivity('aborts', sessionAxes(session));

    if (!wait) return c.json({ status: 'aborting' }, 202);
    return c.json({
      status: 'aborted',
      was_running: result?.wasRunning ?? false,
      processor_stopped: result?.processorStopped ?? false,
      queue_stopped: result?.queueStopped ?? false,
      pending: result?.pending ?? 0,
    });
  });
  return app;
}
