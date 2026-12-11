import { Hono } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type {
  ProjectRepository, SessionManager, McpManager, SkillService,
  SettingsRepository, McpRegistryRepository, EventBus, SecurityAuditRepository,
  ProjectChangeKind,
} from '@itphx/synth-core';
import { createProjectRoutes as createCoreProjectRoutes, resolveProjectSkillSeed } from '@itphx/synth-core';
import type { ExecutionProfileCatalog, ProjectRoutesOptions } from '@itphx/synth-core';
// ADR-052: шов проектной проекции service-key (`allowedProjects`).
import type { ServiceProjectProjectionGuard } from '@itphx/synth-core';
// ADR-071 §2.4: хук «MCP-скоуп проекта изменился» — тот же шов, что у роутов реестра.
import type { ArchiveBlocker, McpChangedHook, UserSettingsRepository } from '@itphx/synth-core';
// PROP-145 (шаг 2a): граница «секрет vault включаемой MCP-записи».
import type { McpSecretGuard } from '@itphx/synth-core';
// ADR-114: сервис worktree — контур `/projects/:id/worktrees*`.
import type { WorktreeService } from '@itphx/synth-core';
import type { EventHub } from '../events/hub.js';
import type { ProfileStore, Project, User } from '@itphx/synth-shared';
import {
  canManageWithProjectRole,
  canWriteWithProjectRole,
  resolveProjectAccess,
} from '@itphx/synth-shared';
import { t } from '../lib/i18n.js';
import { projectPrincipalOf, groupsOf } from '../lib/project-principal.js';
import { AUTH_IDENTITY_PROVIDER } from '../lib/principal-identity.js';

/**
 * ADR-076 §T4: RBAC-хелперы проекта (owner/EDITOR/LEAD/ADMIN). Вынесены фабрикой,
 * чтобы их переиспользовали git-роуты core-фабрики (`authorizeProject`), а логика
 * ролей не дублировалась.
 *
 * PROP-133 §1: предикат — **единственный** резолвер доступа
 * (`resolveProjectAccess`); здесь только сборка принципала запроса. Своей копии
 * правил (owner/`members`/`ADMIN`/`LEAD`) больше нет.
 */
export function createProjectAccess(kit: AuthKit) {
  type Ctx = Parameters<typeof kit.isAdmin>[0];

  /**
   * PROP-133 §1: принципал запроса — пользователь + роли инстанса (+ группы, Ф2).
   *
   * Пользователь берётся из контекста (`c.get('user')` — тот же `User`, что
   * кладёт `attachUser`/`requireAuth` и что отдаёт `kit.getCurrentUser`); если
   * пользователя в контексте нет (мок-AuthKit в тестах) — роли инстанса
   * определяются через AuthKit (`isAdmin`/`hasRole` — те же проверки, что и
   * прежде). Проверка остаётся **синхронной**: контракт core-фабрики
   * (`opts.canManage`/`canEditContent`/`canRead`) — sync.
   */
  const principalOf = (c: Ctx, userId: string) => {
    const user = c.get('user') as User | undefined;
    const roles = user?.roles ? [...user.roles] : [];
    if (roles.length === 0) {
      if (typeof kit.isAdmin === 'function' && kit.isAdmin(c)) roles.push('ADMIN');
      else if (typeof kit.hasRole === 'function' && kit.hasRole(c, 'LEAD')) roles.push('LEAD');
    }
    return projectPrincipalOf(user, userId, roles);
  };

  /** PROP-133 §1: решение по доступу к проекту для принципала запроса. */
  const accessOf = (c: Ctx, project: Project, userId: string) =>
    resolveProjectAccess(project, principalOf(c, userId));

  /**
   * ADR-076 §T4 / PROP-133 §1: управление доступом к проекту — автор проекта,
   * участник с ролью `owner`, а также глобальные `LEAD`/`ADMIN` (сквозной
   * обзор). Гранты по группе и режим «всем пользователям» роль `owner` **не**
   * дают (см. `canManageWithProjectRole`).
   */
  const canManageProject = (c: Ctx, project: Project, userId: string): boolean =>
    canManageWithProjectRole(accessOf(c, project, userId).role);

  /**
   * D5 / PROP-133 §1: редактирование контента проекта — `owner`/`editor`
   * (в т.ч. грант по группе и режим «всем пользователям» с ролью `editor`).
   * `viewer` записи не даёт (инвариант 21).
   */
  const canEditProjectContent = (c: Ctx, project: Project, userId: string): boolean =>
    canWriteWithProjectRole(accessOf(c, project, userId).role);

  /**
   * ADR-089 / PROP-133 §1: чтение проекта по id — по роли доступа (владелец,
   * участник, грант по группе, режим «всем пользователям»; `LEAD`/`ADMIN` —
   * сквозной обзор). Не расширяет права на редактирование.
   */
  const canReadProject = (c: Ctx, project: Project, userId: string): boolean =>
    accessOf(c, project, userId).read;

  return { canManageProject, canEditProjectContent, canReadProject };
}

/**
 * Backend-обёртка над core-фабрикой проектов: общая логика — в core, здесь только
 * managed-специфика — RBAC (`createProjectAccess`), i18n-сообщения, авто-имя
 * workspace (ADR-075, политика `deny` вне root), проектный MCP-скоуп (ADR-071 §2.4)
 * и статистика сессий. Полная реализация — `@itphx/synth-core`.
 */
export function createProjectRoutes(
  kit: AuthKit,
  store: ProjectRepository,
  sessionManager: SessionManager,
  workspacesRoot: string,
  /** ADR-071 §2.4: источник известных MCP-серверов для проектного скоупа. */
  mcpManager?: McpManager,
  /** ADR-126 §11: сид скиллов нового проекта (системные дефолты). */
  skillService?: SkillService,
  settingsStore?: SettingsRepository,
  mcpRegistryStore?: McpRegistryRepository,
  /**
   * ADR-114: сервис worktree проекта — контур `/projects/:id/worktrees*`
   * (список/создание/удаление/prune). Не задан — роутов нет.
   */
  worktreeService?: WorktreeService,
  /**
   * ADR-118 §4: шина событий — `PUT /:id`/`DELETE /:id` публикуют
   * `project.updated`/`project.deleted` в канал каждой сессии проекта.
   * Не задана — публикации нет (поведение прежнее).
   */
  eventBus?: EventBus,
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`execution.remote`) —
   * валидация `project.executor.profile`/`allowedProfiles` (PUT /:id).
   * Не задан — проверка существования профиля пропускается.
   */
  executionProfileCatalog?: ExecutionProfileCatalog,
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей — валидация
   * `project.executor.browserProfile`/`allowedBrowserProfiles`.
   */
  browserProfileCatalog?: ExecutionProfileCatalog,
  /**
   * PROP-133 §3.1: журнал изменений состояния доступа к проекту
   * (`members`/`group_members`/`everyone_role`) — тот же порт
   * `SecurityAuditRepository`, что у security-аудита (скоуп `projects`).
   * Не задан — аудит не пишется (фича работает).
   */
  securityAudit?: SecurityAuditRepository,
  /**
   * ADR-140 Ф2: хаб подписок WS/SSE — при смене состояния доступа к проекту
   * подписки уже подключённых клиентов пересчитываются (доступ применяется
   * к тем, кто подключён **до** изменения).
   * Не задан — пересчёта нет (подписки остаются прежними).
   */
  eventHub?: EventHub,
  /**
   * ADR-140 Ф3: профили пользователей — проверка получателя при передаче
   * владения (`POST /:id/transfer`): цель должна существовать и быть активна.
   * Не задан — передача владения невозможна (цель не проверяется).
   */
  profilesStore?: ProfileStore,
  /**
   * ADR-071 §2.4: MCP-скоуп проекта изменился (`PUT /:id/mcp`) —
   * `mcp.updated` в инстансный канал шины (`events/mcp-events.ts`).
   * `project.updated` в каналы сессий проекта публикует `eventBus` выше.
   * Не задан — поведение прежнее.
   */
  onMcpChanged?: McpChangedHook,
  /** PROP-154 (Ф1): preflight архивации проекта (агрегация по сессиям проекта). */
  archivePreflightProject?: (projectId: string) => Promise<ArchiveBlocker[]>,
  /** PROP-154 (Ф1): отключить привязки проекта при архивации (расписания/будильники/таймеры; флаг). */
  disableProjectBindings?: (projectId: string) => Promise<{ timers: number; schedules: number }>,
  /** PROP-154 (Ф2): per-user стор (favorite проекта — POST /projects/:id/favorite). */
  userSettings?: UserSettingsRepository,
  /** userId запроса (backend — id из AuthKit). */
  getCurrentUserId?: (c: import('hono').Context) => string | Promise<string>,
  /** Шина для `user_settings.updated` в личный канал (не задан — без события). */
  userSettingsEventBus?: { publish(channel: string, event: string, payload: unknown): void },
  /**
   * PROP-145 (шаг 2a): граница «секрет vault включаемой MCP-записи доступен
   * запросившему» — тот же guard, что у реестра MCP (`createMcpSecretGuard`).
   * Не задан — проверки нет (встраивание без слоя секретов).
   */
  mcpSecretGuard?: McpSecretGuard,
  /**
   * п.13: каталог агентов/пар моделей и ACL для валидации `project.llm`
   * (`defaultAgent`/`defaultModel`/`allowedAgents`/`allowedModels`).
   *
   * Собирается в точке сборки (`app/mount-routes.ts`) общим
   * `createProjectLlmCatalog` — тот же каталог, что у фильтров
   * `GET /models|/agents?project_id=…`. Не задан — проверки существования и
   * доступа пропускаются (структура тела валидируется всегда).
   */
  llmCatalog?: ProjectRoutesOptions['llmCatalog'],
  /**
   * ADR-052: проектная проекция service-key (`allowedProjects`) — prefix-guard
   * core-фабрики на `/:id`/`/:id/*` (карточка, участники, worktrees, stats,
   * архив/перенос/удаление) до RBAC и до порта. `service-key` — не участник
   * проекта, поэтому роли ключа (`ADMIN` в том числе) проектных прав ему не
   * дают: единственная граница — проекция (инвариант 21).
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard,
): Hono {
  const { canManageProject, canEditProjectContent, canReadProject } = createProjectAccess(kit);

  return createCoreProjectRoutes(
    { requireAuth: kit.requireAuth },
    store,
    undefined,
    {
      canManage: canManageProject,
      canEditContent: canEditProjectContent,
      canRead: canReadProject,
      // ADR-140 Ф3: передача владения — текущий владелец или `ADMIN`.
      // `LEAD`/участники/`EDITOR` — нет (передача владения ≠ управление
      // содержимым).
      canTransfer: (c, project, userId) =>
        (typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]))
        || project.ownerId === userId,
      // ADR-140 Ф3: получатель должен существовать и быть активным.
      // Каталог отдаёт **ACL-id** (auth-идентичность = OIDC `sub`/debug-id,
      // ADR-140), поэтому сначала ищем профиль по идентичности, затем — по
      // `profile.id` (legacy-профиль без привязки, ещё не логинившийся).
      resolveTransferTarget: async (id) => {
        if (!profilesStore) return null;
        const profile =
          (await profilesStore.findProfileByExternalId(AUTH_IDENTITY_PROVIDER, id))
          ?? (await profilesStore.loadProfile(id));
        return profile ? { id, active: profile.isActive !== false } : null;
      },
      // ADR-089: ADMIN/LEAD — сквозная видимость всех проектов (защита от мок-AuthKit).
      resolveElevated: (c) =>
        (typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]))
        || (typeof kit.hasRole === 'function' && kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'LEAD')),
      // ADR-089 §1/§6: группы принципала — грант по группе должен попадать и
      // в список проектов (иначе проект читается по `GET /:id`, но в списке
      // отсутствует). Нет поля/не массив/пусто — групп нет (fail-closed).
      resolveViewerGroups: (c) => groupsOf(c.get('user') as User),
      messages: {
        nameRequired: (c) => t('errors.validation.nameRequired', undefined, c),
        notFound: (c) => t('errors.notFound.project', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
      },
      autoProvisionWorkspace: true,
      // PROP-146: проектный MCP-скоуп — набор зависит от проекта: instance-записи
      // (`scopeId: null`) плюс проектные записи **этого** проекта; записи чужого
      // проекта в `knownServers` не попадают (иначе владелец проекта включил бы чужой сервер).
      getMcpServers: (mcpProjectId: string) => Object.keys(mcpManager?.getConfig() ?? {})
        .filter((name) => {
          const manager = mcpManager;
          if (!manager || typeof manager.getServerScopeId !== 'function') return true;
          const scopeId = manager.getServerScopeId(name);
          return scopeId === null || scopeId === mcpProjectId;
        }),
      // PROP-125: источник сервера (`local`/`server`) — бейдж «серверный» в UI.
      // У backend удалённых записей нет (сервер отдаёт состав сам) → `local`,
      // но контракт ответа единый с core. PROP-146: та же проекция видимости.
      getMcpServerSources: (mcpProjectId: string) => Object.fromEntries(
        Object.keys(mcpManager?.getConfig() ?? {})
          .filter((name) => {
            const manager = mcpManager;
            if (!manager || typeof manager.getServerScopeId !== 'function') return true;
            const scopeId = manager.getServerScopeId(name);
            return scopeId === null || scopeId === mcpProjectId;
          })
          .map((name): [string, 'local' | 'server'] => [
            name,
            (typeof mcpManager?.isRemoteServer === 'function' && mcpManager.isRemoteServer(name))
              ? 'server'
              : 'local',
          ]),
      ),
      getProjectSeeds: async () => {
        const defaultMcpServers = mcpRegistryStore
          ? await mcpRegistryStore.toDefaultServers()
          : Object.entries(mcpManager?.getConfig() ?? {})
            .filter(([, cfg]) => cfg.enabledByDefault === true)
            .map(([name]) => name);
        return {
          mcp: { enabled: [...defaultMcpServers], defaultOn: [...defaultMcpServers] },
          ...(skillService && settingsStore
            ? {
                skills: await resolveProjectSkillSeed(
                  skillService,
                  await settingsStore.getSkillsDisabledForNewProjects(),
                ),
              }
            : {}),
        };
      },
      sessionManager,
      getWorkspacesRoot: () => workspacesRoot,
      getOutsideRootPolicy: () => 'deny',
      // ADR-114: контур worktree проекта.
      ...(worktreeService ? { worktrees: worktreeService } : {}),
      // PROP-154 (Ф1): preflight/отключение привязок проекта при архивации.
      ...(archivePreflightProject ? { archivePreflightProject } : {}),
      ...(disableProjectBindings ? { disableProjectBindings } : {}),
      // PROP-154 (Ф2): per-user стор (favorite) + резолвер userId + шина — из opts wrapper'а.
      ...(userSettings ? { userSettings } : {}),
      // PROP-154 (Ф2): userId запроса. `AuthKit.getCurrentUser` — **async**
      // (`Promise<User|null>`), поэтому дефолт обязан ждать результат: без
      // `await` сюда попадал `undefined` (промис) → `''` → все проектные
      // проверки роли падали в 403 (тесты/встраивания без явного резолвера;
      // `mount-routes` передаёт свой async-резолвер, поэтому в проде дефект был
      // не виден).
      getCurrentUserId: getCurrentUserId ?? (async (c) => (await kit.getCurrentUser(c))?.id ?? ''),
      ...(userSettingsEventBus ? { userSettingsEventBus } : {}),
      // ADR-118 §4: изменение/удаление проекта — в канал каждой сессии проекта.
      ...(eventBus
        ? {
            sessionManager,
            onProjectChanged: async (projectId: string, kind: ProjectChangeKind) => {
              // `includeArchived: true` — канал события это **каждая** сессия
              // проекта, включая архивные: при `archive` каскад
              // (`sessions/project-archive.ts`) гасит сессии **до** публикации,
              // и фильтр по умолчанию давал пустой список → событие не уходило
              // ни в один канал (строки сессий в UI оставались «живыми» до F5);
              // при `unarchive`/`deleted` вручную заархивированная сессия тоже
              // оставалась без события (инвариант 27: мутация проекта видна
              // всем его сессиям).
              const sessions = await sessionManager.listSessions({ projectId }, { includeArchived: true });
              for (const s of sessions) {
                eventBus.publish(s.id, kind === 'deleted' ? 'project.deleted' : 'project.updated', {
                  project_id: projectId,
                  // ADR-140 Ф2: вид изменения — UI/подписки видят, что именно
                  // изменилось (в т.ч. состояние доступа — `access`).
                  kind,
                });
              }
              // ADR-140 Ф2: изменилось состояние доступа — пересчитать
              // подписки уже подключённых клиентов (иначе новый участник не
              // получит события сессий проекта, а потерявший — продолжит
              // получать).
              if (kind === 'access') {
                await eventHub?.resyncAllClients();
              }
            },
          }
        : {}),
      // PROP-135 Ф6a: каталог профилей исполнения — проверка
      // `project.executor.profile`/`allowedProfiles` в PUT /:id.
      ...(executionProfileCatalog ? { executionProfileCatalog } : {}),
      // PROP-135 (браузерный контур): каталог браузерных профилей проекта.
      ...(browserProfileCatalog ? { browserProfileCatalog } : {}),
      // PROP-133 §3.1: аудит изменения состояния доступа к проекту.
      ...(securityAudit ? { securityAudit } : {}),
      // ADR-071 §2.4: MCP-скоуп проекта изменился — `mcp.updated` (инстансный канал).
      ...(onMcpChanged ? { onMcpChanged } : {}),
      // PROP-145 (шаг 2a): включение MCP-записи в проект проверяет право на её
      // секрет — та же граница, что у реестра MCP.
      ...(mcpSecretGuard ? { mcpSecretGuard } : {}),
      // п.13: каталог для валидации `project.llm` (агенты/пары/ACL) — из точки сборки.
      ...(llmCatalog ? { llmCatalog } : {}),
      // ADR-052: проекция `allowedProjects` — до RBAC и до порта (файл адресует
      // проект путём `/:id`/`/:id/*` — шов на префиксе, а не в обработчиках).
      ...(serviceProjectProjection ? { serviceProjectProjection } : {}),
    },
  );
}
