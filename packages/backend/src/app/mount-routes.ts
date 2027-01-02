// Монтирование HTTP-роутов API v2 backend (Hono API Hub).
// Порядок `app.route`/`app.get` сохраняется 1:1 с прежним `app.ts` — он
// определяет приоритеты маршрутов (статические сегменты раньше параметрических,
// SSE-хаб `/api/v2/events` после роутов событий, но до admin-роутов).
// Вынесено из `app.ts` (ADR-095, шаг 4b) — «вынос по швам», без изменения поведения.
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { DEFAULT_LLM_GATEWAY_RATE_LIMIT, ProjectRole, SYNTH_VERSION, resolveSecretKey, resolveStorageBackend, resolvePostgresConfig, resolvePostgresPassword } from '@itphx/synth-shared';
import type { User } from '@itphx/synth-shared';
import { resolvePromptInjection } from '@itphx/synth-shared/config';
import {
  DEFAULT_AGENT_ID, RateLimiter,
  resolveAgentRoleAlias,
  getPublicOpenApiDocument,
  createFsRoutes, createFsSearchRoutes, createSessionFsScope, createSessionAccessPredicate,
  createGitRoutes, createSshKeyRoutes, createAgentSshKeyRoutes,
  createEventRoutes, createSchedulerRoutes, createServiceKeyRoutes, createWebhookRoutes,
  // PROP-141 (этап 5, B-2): HTTP-контур таймеров и будильников.
  createTimerRoutes,
  mergeLlmGatewayConfig, mergeSecurityConfig, mergePluginsConfig,
  createSkillRoutes, createCommandRoutes, createSkillBundleRoutes,
  createSnippetRoutes,
  createSessionSkillScopeRoutes, createProjectSkillScopeRoutes, createSkillSettingsRoutes,
  createIdentityRoutes,
  createMaintenanceRoutes,
  createAnalyticsRoutes, AnalyticsService,
  createProjectPortableRoutes,
  createStorageContextAsync,
  // п.13: каталог для валидации `project.llm` (агенты/пары моделей/ACL) — общая
  // сборка с core-точкой (паритет standalone и managed).
  createProjectLlmCatalog,
  ProjectInstructionsResolver, createInstructionsInfoResolver,
  createSettingsRoutes, createDictionaryRoutes, createAuditRoutes, currentEgressLog,
  // ADR-036/ADR-095: логи, аудит LLM Gateway, regex-паттерны, файлы контекста
  // и группы логирования — core-фабрики (backend передаёт RBAC/i18n через opts).
  createLogsRoutes, resolveLogDir,
  createGatewayPatternsRoutes, createContextFileRoutes, createDebugRoutes,
  createContextRoutes as createCoreContextRoutes,
  createMetricsSettingsRoutes,
  // ADR-133: обновления — проверка по каналам, SSE-установка и тумблер автопроверки.
  createUpdateRoutes, createUpdatesSettingsRoutes,
  // ADR-115: админ-раздел «Вложения» — runtime-настройки мультимодального ввода.
  createAttachmentsSettingsRoutes, createModalityModelLookup,
  createContextWindowSettingsRoutes,
  createAgentsLimitsSettingsRoutes,
  // Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`).
  createRequestLimitsSettingsRoutes,
  // ADR-157: бюджеты (лимиты по стоимости/токенам).
  createBudgetSettingsRoutes,
  // Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`) — runtime-настройка.
  createAuthSessionSettingsRoutes,
  createContextDefaultsSettingsRoutes,
  createStickyNotesSettingsRoutes,
  createInstructionsSettingsRoutes,
  createSshSettingsRoutes,
  createBackgroundSettingsRoutes,
  createRecoverySettingsRoutes,
  // Журнал решений по подтверждениям прав (`/api/v2/settings/audit`).
  createAuditSettingsRoutes,
  // Правила подтверждений по умолчанию (`/api/v2/settings/permissions`).
  createPermissionSettingsRoutes,
  createStagingAttachmentRoutes, AttachmentService,
  createPacksRoutes, mountAddonUiRoutes, createPipelinesRoutes,
  createPipelineProjectRoutes,
  createProcessRoutes,
  toBlockingRunDto,
  // ADR-111 §detach: авто-detach блокирующих прогонов при вмешательстве
  // (вклинивание из очереди) — тот же шов, что у prompt-роута.
  autoDetachOnSteer,
  // PROP-132 (Ф3б): HTTP-контур терминалов (сервис собирается в `deps.ts`).
  createTerminalRoutes,
  // PROP-132 (Ф3в): мастер-выключатель терминалов (`/api/v2/settings/terminal`).
  createTerminalSettingsRoutes,
  // PROP-135 Ф6b-1: профили и пулы исполнения — admin-API (`/api/v2/execution/*`).
  createExecutionRoutes,
  createPluginsRoutes, createPluginSettingsRoutes,
  createMemoryRoutes, MemoryProviderRegistry, MemoryProviderUnavailableError, executeToolDef,
  // ADR-118 §8: возможности инстанса (`GET /api/v2/meta`).
  createMetaRoutes,
  createOAuthRoutes, bindCredentialToConnector, syncMcpManagerFromRegistry,
  createProjectPlanRoutes, createProjectLogRoutes,
  // Переопределение лимитов проектных инструкций (`/projects/:id/instructions`).
  createProjectInstructionsRoutes,
  resolveProjectWorkspace,
  resolvePluginServerPolicy,
  // PROP-135 Ф6a: каталог профилей исполнения — валидация проектных/сессионных
  // настроек профиля.
  executionProfileCatalog,
  browserProfileCatalog,
  // ADR-099: env дочернего npm (CA `security.tls` + прокси-маршрут реестра).
  resolveNpmInstallEnvironment,
  // Реестр агентов инстанса изменился — `agents.updated` в инстансный канал шины
  // (тот же шов, что у тулов `synth_agent_*`, `events/agents-events.ts`).
  agentsChangedPublisher,
  // Реестр MCP-серверов инстанса изменился — `mcp.updated` (общий шов с тулами
  // `synth_mcp_*`, `events/mcp-events.ts`).
  mcpChangedPublisher,
  // Реестр скиллов инстанса изменился — `skills.updated` (общий шов всех путей
  // мутации скиллов/бандлов/скоупов, `events/skills-events.ts`).
  skillsChangedPublisher,
  // Каталог провайдеров/моделей инстанса изменился — `models.updated` (общий шов
  // роутов провайдеров и моделей, `events/models-events.ts`).
  modelsChangedPublisher,
  // PROP-145 (шаг 3b): единый резолвер API-ключа провайдера (`POST /models/fetch`).
  resolveProviderApiKey,
  // Каталог профилей исполнения изменился — `execution.updated` (общий шов
  // роутов настроек исполнения и пулов, `events/execution-events.ts`).
  executionChangedPublisher,
  // Внешние доступы инстанса изменились — `credentials.updated` (шов write-путей
  // `createOAuthRoutes`, `events/credentials-events.ts`).
  credentialsChangedPublisher,
  // Слой секретов vault изменился — `secrets.updated` (шов write-путей
  // `createSecretsRoutes`, `events/secrets-events.ts`).
  secretsChangedPublisher,
  // Память инстанса изменилась — `memory.updated` (шов портала памяти и записи
  // плагина памяти, `events/memory-events.ts`).
  memoryChangedPublisher,
  // Реестр webhooks инстанса изменился — `webhooks.updated` (шов write-путей
  // `createWebhookRoutes`, `events/webhooks-events.ts`).
  webhooksChangedPublisher,
  // Словари классификации изменились — `dictionaries.updated` (шов write-путей
  // `createDictionaryRoutes`, `events/dictionaries-events.ts`).
  dictionariesChangedPublisher,
  // Реестр приёма внешних событий и идентичности — `events.updated` /
  // `identities.updated` (швы `events/*-events.ts`).
  eventsChangedPublisher,
  identitiesChangedPublisher,
  // Расширения/packs и слой плагинов (+ его политика) — `packs.updated` /
  // `plugins.updated`; снайпеты — `snippets.updated` (швы `events/*-events.ts`).
  packsChangedPublisher,
  pluginsChangedPublisher,
  snippetsChangedPublisher,
  // PROP-145 (шаг 2a): граница «секрет vault для MCP-записи».
  createMcpSecretGuard,
  // ADR-153 §5: распространение переименования секрета на историю сессий.
  createSecretRenameService,
  // ADR-155 п. 9: проверка `tool-pairs` в `doctor` читает историю через порт сессий.
  createSessionRepositoryHistorySource,
  // Пара агента авторитетна — резолв половины пары по каталогу/реестру.
  resolveAgentModelPair,
  modelProvidersOf,
  // DTO сессии: поле `agent_model` (какая модель задана агентом) — тот же
  // резолвер, ставится один раз при сборке приложения (см. core `serialize.ts`).
  setAgentModelResolver,
  // DTO сессии: fallback реестра агентов (`agent_model`/`mode_applicable`) —
  // сводки `session.updated` без `opts.agentRegistry`.
  setSerializeAgentRegistry,
  // ADR-156: модель-группы (балансиры) — та же core-фабрика, что в standalone.
  createModelGroupRoutes,
  publishProjectChanged,
  publishProjectFsChanged,
  // Глобальный поиск (`GET /api/v2/search`) — серверный, on-demand, без индекса.
  createSearchRoutes,
} from '@itphx/synth-core';
import type { AuthKit as CoreAuthKit, MetricsReadiness, MetricsRegistry, StorageContext, ExecutionProfileCatalog, LiveSessionMaxAge, PluginsChangedHook, PluginsChangedInfo } from '@itphx/synth-core';
import { createProjectRoutes, createProjectAccess } from '../routes/projects.js';
import { createBackendProcessAccess } from '../routes/processes.js';
import { createBackendScheduleAccess } from '../routes/schedules.js';
import { createBackendProjectAccess } from '../routes/project-access.js';
import { createSessionRoutes } from '../routes/sessions.js';
import { createUserSettingsBackendRoutes } from '../routes/user-settings.js';
import { createMessageRoutes } from '../routes/messages.js';
import { createQueueRoutes } from '../routes/queue.js';
import { createProviderRoutes } from '../routes/providers.js';
import { createModelRoutes } from '../routes/models.js';
import { createAgentRoutes } from '../routes/agents.js';
import { createMcpRoutes } from '../routes/mcp.js';
// PROP-145 (шаг 2b): HTTP-контур единого слоя секретов («Секреты»).
import { createSecretsRoutes } from '../routes/secrets.js';
import { createUserRoutes } from '../routes/users.js';
import { usersChangedPublisher } from '../events/users-events.js';
import { createLlmRoutes } from '../routes/llm.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';
import { scopeGuard } from '../auth/service-scope.js';
import { requireAdminOrScope, requireAdminRoleOrScope } from '../auth/guards.js';
import { t, getTranslations } from '../lib/i18n.js';
// ADR-140 Ф2: группы пользователя запроса — снимок claim'а IdP (один хелпер на
// backend: проектный принципал, сессии и ACL моделей).
import { groupsOf } from '../lib/project-principal.js';
import { resolveVisibleProjectIds } from '../events/visible-session-ids.js';
import type { AuthKit } from '../auth/middleware.js';
import type { BackendConfig } from '../lib/app-config.js';
import type { BackendDeps } from './deps.js';
import { registerEventsSse } from './sse-events.js';

export interface BackendRoutesContext {
  /** Конфиг backend (config.yaml + env + dataDir). */
  config: BackendConfig;
  /** Зависимости backend (`createBackendDeps`). */
  deps: BackendDeps;
  /** ADR-094: live-состояние метрик для админ-раздела «Наблюдаемость». */
  metrics: BackendMetricsContext;
  /**
   * TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — то же живое состояние,
   * что читает `createAuthMiddleware` (cookie выдаётся с текущим TTL), поэтому
   * правка из админки (`/api/v2/settings/auth`) применяется без рестарта.
   */
  sessionMaxAge?: LiveSessionMaxAge;
}

/** ADR-094: live-состояние метрик (паритет с core `StandaloneMetricsContext`). */
export interface BackendMetricsContext {
  /** Фактический флаг старта процесса (`metricsEnabled`). */
  runningEnabled: boolean;
  /** Реестр метрик процесса (нет — экспорт выключен). */
  getRegistry: () => MetricsRegistry | undefined;
  /** Live-readiness (`GET /ready`). */
  getReadiness: () => MetricsReadiness;
  /** Физический backend хранения (`file`|`memory`|`postgres`). */
  storageBackend: string;
  /** Uptime процесса в секундах. */
  getUptimeSec: () => number;
}

/** Действия жизненного цикла плагинов: меняют состав активаций (ADR-160 Ф10). */
const PLUGIN_PIPELINE_LIFECYCLE_ACTIONS: ReadonlySet<PluginsChangedInfo['action']> = new Set([
  'enable',
  'disable',
  'install',
  'uninstall',
  'update',
  'rollback',
  'approve',
]);

/**
 * ADR-160 (Ф10): обёртка `onPluginsChanged`: публикует событие и после
 * жизненного действия плагина запускает синхронизацию шаблонов пайплайнов
 * плагинов (fire-and-forget, ошибка — только в лог).
 */
function pluginsChangedWithPipelineSync(
  publish: PluginsChangedHook,
  sync: () => Promise<unknown>,
): PluginsChangedHook {
  return (info) => {
    publish(info);
    if (!PLUGIN_PIPELINE_LIFECYCLE_ACTIONS.has(info.action)) return;
    void sync().catch((err: unknown) => {
      console.warn(
        `[pipelines] синхронизация шаблонов плагинов не выполнена: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  };
}

/**
 * Смонтировать все `/api/v2/*`-роуты и служебные заглушки (`/api/config/themes`,
 * i18n-эндпоинты) в порядке, идентичном прежнему `createBackendApp`.
 */
export function mountBackendRoutes(app: Hono, auth: AuthKit, ctx: BackendRoutesContext): void {
  const { config, deps } = ctx;
  const {
    dataDir, projectStore, sessionManager, eventBus, queueManager, processMessage, orchestrator,
    profilesStore, getDefaultAgentId, requestSessionService, contextOptimizer, protectedPathsStore,
    providerStore, providerCache, modelStore, modelCache, agentStore, agentRegistry, contextConfig,
    sshKeyStore, commandService, bundleStore, dictionaries, serviceApiKeyStore,
    snippetService,
    eventIngress, eventBindingStore, eventJournal, routeRuleStore, eventApiKeyStore,
    schedulerService, scheduleStore, jobStore, webhookStore, webhookDeliveryStore, webhookService,
    webhooksConfig, eventHub, mcpManager, mcpRegistryStore, skillService, settingsStore,
    egressResolver, securityAudit, egressRequests, commandAuditLog,
    defaultWorkingDir, patternStore, toolRegistry, gatewayAuditLogger, gatewayPayloadLogPath,
    gatewayConfig, providerLoader, modelLoader, modelWindowLoader, resolveAgentTemplate,
    identityClaimStore, live, maintenanceAudit,
    analyticsRollups, analytics, metrics,
    pipelines, packs,
  } = deps;

  /**
   * Fallback-пара «модель по умолчанию» из config (`llm.defaultProvider` +
   * `llm.defaultModel`) — только если заданы оба.
   */
  const backendConfigDefaultModel = () =>
    config.synth.llm.defaultProvider && config.synth.llm.defaultModel
      ? { provider: config.synth.llm.defaultProvider, model: config.synth.llm.defaultModel }
      : null;
  // ADR-160: реестр активных провайдеров памяти и инстансный дефолт —
  // единые для портала памяти и вкладки «Память» сессии.
  const memoryProviders = new MemoryProviderRegistry(deps.pluginRuntime.host);
  const defaultMemoryProvider = (): string =>
    deps.pluginRuntime.config.memory?.defaultProvider ?? '';

  // API-заглушки для UI
  app.get('/api/config/themes', (c) => c.json({ themes: [] }));

  // i18n endpoints
  app.get('/api/v2/i18n/current', (c) => {
    const header = c.req.header('Accept-Language');
    const lang = header?.split(',')[0]?.trim()?.slice(0, 2) === 'en' ? 'en' : 'ru';
    return c.json({ language: lang, locale: lang });
  });
  app.get('/api/v2/i18n/translations/ru', (c) => c.json(getTranslations('ru')));
  app.get('/api/v2/i18n/translations/en', (c) => c.json(getTranslations('en')));

  // ADR-052 (этап I): публичный OpenAPI-документ (spike) за requireAuth;
  // публичную выдачу без auth согласуем отдельно.
  app.get('/api/v2/openapi.json', auth.requireAuth, (c) => c.json(getPublicOpenApiDocument()));

  // RBAC-хелперы проекта (ADR-089 §5.5/§5.8): владелец/участник/LEAD/ADMIN.
  // Объявлены до монтирования проектов — их используют и контур плана/журнала
  // (PROP-054), и FS/git-роуты.
  const projectAccess = createProjectAccess(auth);

  // PROP-135 Ф6a: снимок каталога профилей исполнения — валидация
  // `project.executor` (PUT проекта) и `settings.executorProfile` (PATCH сессии).
  const executionProfiles: ExecutionProfileCatalog | undefined =
    executionProfileCatalog(deps.executionRouter);
  // PROP-135 (браузерный контур): каталог браузерных профилей — валидация
  // `browser_profile`/`allowedBrowserProfiles` у агента/проекта/сессии.
  const browserProfiles: ExecutionProfileCatalog | undefined =
    browserProfileCatalog(deps.executionRouter);

  // Projects routes
  // п.13: каталог для валидации проектных ограничений LLM (`project.llm`) —
  // агенты реестра (встроенные + стор), пары каталога моделей и ACL модели для
  // **запрашивающего** (тот же принципал, что у `GET /models`). Одна сборка на
  // роуты проектов и фильтры `GET /models|/agents?project_id=…`: правило
  // «что разрешено в проекте» не должно расходиться между валидацией и выдачей.
  const projectLlmCatalog = createProjectLlmCatalog({
    agentStore,
    modelStore,
    modelAccess: deps.modelAccessGate,
    principalOf: async (c) => {
      const user = await auth.getCurrentUser(c);
      return {
        userId: user?.id ?? '',
        roles: user?.roles ?? [],
        groups: groupsOf(user) ?? [],
      };
    },
  });
  /**
   * п.13: секция `project.llm` по id — источник фильтров
   * `GET /models|/agents?project_id=…`. Best-effort: проекта нет — ограничений нет.
   */
  const projectLlmOf = async (projectId: string) =>
    (await projectStore.load(projectId).catch(() => null))?.llm;

  // ADR-140 Ф2: хаб подписок — при смене состояния доступа к проекту
  // пересчитываются подписки уже подключённых клиентов (WS/SSE).
  app.route('/api/v2/projects', createProjectRoutes(auth, projectStore, sessionManager, config.workspacesRoot, mcpManager, skillService, settingsStore, mcpRegistryStore, deps.worktreeService, eventBus, executionProfiles, browserProfiles, securityAudit, eventHub, profilesStore, mcpChangedPublisher(eventBus),
    // PROP-154 (Ф1): preflight архивации проекта (агрегация блокеров по сессиям проекта).
    deps.archiveProjectPreflight,
    // PROP-154 (Ф1): отключение привязок проекта при архивации (расписания/будильники/таймеры; флаг).
    deps.disableProjectBindings,
    // PROP-154 (Ф2): per-user стор (favorite проекта — POST /projects/:id/favorite).
    deps.userSettings,
    // PROP-154 (Ф2): userId запроса (backend — id из AuthKit).
    async (c) => (await auth.getCurrentUser(c))?.id ?? '',
    // PROP-154 (Ф2): шина для `user_settings.updated` в личный канал.
    deps.eventBus,
    // PROP-145 (шаг 2a): включение MCP-записи в проект делает проект
    // потребителем её секрета — проверка швом `canUseSecret` (правило — в core).
    createMcpSecretGuard({
      secrets: deps.storageContext.secrets,
      registry: mcpRegistryStore,
      resolvePrincipal: (c) => {
        const user = c.get('user') as { id?: string; roles?: string[] } | undefined;
        return { userId: user?.id ?? '', roles: user?.roles ?? [] };
      },
      canEditProject: async (c, projectId) => {
        const user = c.get('user') as { id?: string } | undefined;
        if (!user?.id) return false;
        const project = await projectStore.load(projectId);
        return project ? projectAccess.canEditProjectContent(c as never, project, user.id) : false;
      },
      // PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) — тот же гейт, что
      // у реестра MCP и тулов; слой выключен — поведение прежнее.
      ...(deps.secretAuthority ? { authority: deps.secretAuthority } : {}),
    }),
    // п.13: каталог агентов/пар/ACL для валидации `project.llm`.
    projectLlmCatalog,
    // Живое обновление статусов MCP (паритет со standalone): подключает
    // серверы из `project.mcp.defaultOn` сразу после `PUT /:id/mcp`.
    toolRegistry));

  // PROP-054: точечные операции плана проекта (`/projects/:id/plan*`) —
  // core-фабрика, RBAC — те же правила проекта (чтение — право чтения,
  // мутации — право изменения содержимого; `VIEWER` читает, но не мутирует).
  app.route('/api/v2/projects', createProjectPlanRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    {
      canRead: async (c, project, userId) =>
        projectAccess.canReadProject(c as never, project, userId),
      canEditContent: async (c, project, userId) =>
        projectAccess.canEditProjectContent(c as never, project, userId),
      getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
      messages: {
        notFound: (c) => t('errors.notFound.project', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
        invalidBody: (c) => t('errors.validation.invalidPlanBody', undefined, c),
        remoteUnavailable: (c) => t('errors.unavailable.remoteProject', undefined, c),
      },
      sessionManager,
      eventBus,
    },
  ));

  // PROP-054: журнал проекта и инварианты (`/projects/:id/log*`,
  // `/projects/:id/invariants`). Журнал вынесен из детали проекта.
  app.route('/api/v2/projects', createProjectLogRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    {
      canRead: async (c, project, userId) =>
        projectAccess.canReadProject(c as never, project, userId),
      canEditContent: async (c, project, userId) =>
        projectAccess.canEditProjectContent(c as never, project, userId),
      getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
      messages: {
        notFound: (c) => t('errors.notFound.project', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
        invalidBody: (c) => t('errors.validation.invalidLogBody', undefined, c),
        remoteUnavailable: (c) => t('errors.unavailable.remoteProject', undefined, c),
      },
      sessionManager,
      eventBus,
    },
  ));

  // Переопределение лимитов проектных инструкций (`/projects/:id/instructions`):
  // проектный слой поверх runtime/config инстанса (project > runtime > config >
  // default). Применяется сразу — оркестратор читает резолвер на каждый ход.
  // Managed RBAC: чтение — право чтения проекта, запись — право изменения
  // содержимого (`canEditProjectContent`), как у журнала/инвариантов.
  app.route('/api/v2/projects', createProjectInstructionsRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    {
      live: deps.instructionsLimitsSettings,
      config: config.synth.instructions
        ? {
            maxChars: config.synth.instructions.maxChars,
            lazyMaxChars: config.synth.instructions.lazy.maxChars,
            totalMaxChars: config.synth.instructions.totalMaxChars,
          }
        : undefined,
      securityAudit,
    },
    {
      canRead: async (c, project, userId) =>
        projectAccess.canReadProject(c as never, project, userId),
      canEditContent: async (c, project, userId) =>
        projectAccess.canEditProjectContent(c as never, project, userId),
      getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
      messages: {
        notFound: (c) => t('errors.notFound.project', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
        invalidBody: (c) => t('errors.validation.invalidLogBody', undefined, c),
        remoteUnavailable: (c) => t('errors.unavailable.remoteProject', undefined, c),
      },
      eventBus,
    },
  ));

  // ADR-091 (этап 2): портативный экспорт/импорт проекта (скачать/загрузить архив).
  // Managed RBAC: скачивание — право чтения проекта (owner/участник/LEAD/ADMIN),
  // импорт в существующий проект (`mergeInto`) — право редактирования; создание
  // нового проекта — любая аутентифицированная роль. Владелец новых сущностей —
  // текущий пользователь; хаб подписывается на импортированные сессии
  // (ADR-089, инвариант 18).
  app.route('/api/v2/projects', createProjectPortableRoutes(
    { requireAuth: auth.requireAuth },
    {
      dataDir,
      // ADR-096: экспорт/импорт проекта работают через контекст хранения
      // инстанса (иначе — свой файловый контекст, а на `backend=postgres`
      // проект не найден бы).
      storage: deps.storageContext,
      getProject: (id) => projectStore.load(id),
      canRead: async (c, projectId) => {
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        return project ? projectAccess.canReadProject(c, project, user.id) : false;
      },
      canEdit: async (c, projectId) => {
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        return project ? projectAccess.canEditProjectContent(c, project, user.id) : false;
      },
      // security-фикс 0.11.3: экспорт проекта по умолчанию БЕЗ секретов сессий
      // (карта обфускации LLM Gateway + `metadata.secrets`). Явный opt-in
      // `?withSecrets=true` — только elevated (ADMIN/LEAD): архив проекта
      // содержит сессии других участников, а карта обфускации — это секрет.
      canExportSecrets: (c) =>
        auth.isAdmin(c as never) || auth.hasRole(c as never, 'LEAD'),
      audit: maintenanceAudit,
      maxUploadBytes: config.maxUploadBytes,
      resolveOwnerId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id;
      },
      onSessionCreated: (sessionId, ownerId) => {
        void eventHub.subscribeToSession(ownerId, sessionId);
      },
      messages: {
        forbidden: (c) => t('auth.forbidden', undefined, c),
        notFound: (c) => t('errors.notFound.project', undefined, c),
        invalidBody: (c) => t('errors.validation.projectImportBody', undefined, c),
        invalidArchive: (c) => t('errors.validation.invalidProjectArchive', undefined, c),
        checksumMismatch: (c) => t('errors.validation.projectArchiveChecksum', undefined, c),
        nameConflict: (c) => t('errors.conflict.projectNameInUse', undefined, c),
        confirmRequired: (c) => t('errors.validation.maintenanceConfirmRequired', undefined, c),
        workspaceError: (c) => t('errors.validation.projectWorkspaceRestore', undefined, c),
        payloadTooLarge: (c) => t('errors.payloadTooLarge', undefined, c),
      },
    },
  ));

  // Sessions routes
  // DTO сессии (`agent_model`): тот же резолвер пары агента, что у приёма
  // промпта и движка. Ставится один раз при сборке приложения — иначе поле
  // терялось бы в `session.updated` (публикуется из мест без доступа к сторам).
  setAgentModelResolver((agent) => resolveAgentModelPair(agent, {
    providerLoader: (name: string) => providerCache.get(name) ?? null,
    resolveModelProviders: (modelName: string) => modelProvidersOf(modelCache.values(), modelName),
  }));
  // Fallback реестра агентов для DTO сессии: сводки `session.updated` без
  // `opts.agentRegistry` тоже отдают `agent_model`.
  setSerializeAgentRegistry(agentRegistry);
  app.route('/api/v2/sessions', createSessionRoutes(
    auth, sessionManager, eventBus, queueManager, processMessage, orchestrator, eventHub,
    contextOptimizer, projectStore, profilesStore, getDefaultAgentId, requestSessionService, analytics,
    // ADR-107: агрегаты памяти сессии для вкладки «Память».
    {
      facts: deps.storageContext.memoryFacts,
      indexes: deps.storageContext.memoryIndexes,
      // ADR-160: активность — по реестру провайдеров памяти.
      isPluginActive: (providerName: string) => memoryProviders.isProvider(providerName),
      defaultProvider: defaultMemoryProvider(),
    },
    // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
    deps.questionService,
    // ADR-114: сервис worktree — привязка сессии к worktree
    // (`PATCH /api/v2/sessions/:id { worktreeId }`).
    deps.worktreeService,
    // ADR-115: вложения сообщений — blob-порт, учёт ссылок; лимиты читаются
    // резолвером на каждый запрос (runtime-настройки из админки без рестарта).
    {
      blobs: deps.storageContext.blobs,
      blobRefs: deps.storageContext.blobRefs,
      config: () => deps.attachmentsSettings.getConfig(),
      // ADR-115: серверные миниатюры (`?variant=thumb`).
      thumbnails: deps.attachmentThumbnails,
    },
    // ADR-111 §detach: «Стоп» останавливает и живые дочерние прогоны
    // (фоновые саб-агенты и их процессы) — решение 2026-10-28.
    deps.backgroundService,
    // ADR-106 Ф3: HTTP-ответ на подтверждение проходит через тот же реестр,
    // что и WS-кадр `permission_reply`.
    deps.approvalRegistry,
    // Instance-wide лимиты заметок сессии (`context.stickyNotes`) — live-резолвер
    // для core-фабрики (роуты заметок живут там).
    () => deps.stickyNotesLimitsSettings.getLimits(),
    // Отключённые провайдер/модель отклоняются до постановки в очередь
    // (каталог — те же `providerCache`/`modelCache`, что у движка).
    {
      isProviderEnabled: (name: string) => {
        const provider = providerCache.get(name);
        return provider ? provider.enabled !== false : undefined;
      },
      isModelEnabled: (providerName: string, modelName: string) => {
        let model = modelCache.get(`${providerName}/${modelName}`) ?? modelCache.get(modelName);
        if (!model) {
          for (const candidate of modelCache.values()) {
            if (candidate.provider !== providerName) continue;
            if (candidate.name === modelName) {
              model = candidate;
              break;
            }
          }
        }
        return model ? model.enabled !== false : undefined;
      },
      // Пара агента авторитетна: половина пары резолвится по каталогу/реестру
      // (та же функция движка), а не из настроек сессии/тела запроса.
      resolvePair: (pair: { provider?: string; model?: string }) => resolveAgentModelPair(pair, {
        providerLoader: (name: string) => providerCache.get(name) ?? null,
        resolveModelProviders: (modelName: string) => modelProvidersOf(modelCache.values(), modelName),
      }),
    },
    // Лимит тяжёлых операций ресурса сессий (`limits.sessionOpsPerMinute`) —
    // live-геттер: резолвится на каждый запрос (0 — без лимита).
    () => deps.sessionOpsPerMinuteSettings.getValue(),
    // PROP-135 Ф6a: каталог профилей — валидация `settings.executorProfile`.
    executionProfiles,
    // PROP-135 (браузерный контур): каталог браузерных профилей сессии.
    browserProfiles,
    // ADR-126 §4: сниппеты (`#`) — раскрытие в приёме промпта (до очереди).
    snippetService,
    // Рабочий каталог проекта — project-уровень сниппетов. Резолв тот же,
    // что у snippet-routes (относительный workspace — от `workspacesRoot`).
    async (projectId: string): Promise<string | undefined> => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      return isAbsolute(project.workspace)
        ? normalize(project.workspace)
        : resolve(config.workspacesRoot, project.workspace);
    },
    // ADR-126 §5: реестр скриптов проекта (`!`-запуск) — контур
    // `/api/v2/sessions/:id/scripts*` (внутри сессий — под prefix-guard'ом).
    deps.scriptService,
    // Правила прав инстанса — fallback для `permission.rules.script`.
    config.synth.permission,
    // ADR-136: журнал исполнений — запись `script.run` (только метаданные).
    deps.commandAuditLog,
    // ADR-126 §5: реестр скриптов для сессии без проекта — default workspace.
    defaultWorkingDir,
    // PROP-141 (Часть D): сервис переноса сессии между проектами (единый шов:
    // блокеры, согласие `move_consent`, порядок эффектов).
    deps.moveService,
    // PROP-154 (Ф1): preflight архивации сессии (таймеры/расписания/процессы/терминалы).
    deps.archivePreflight,
    // PROP-154 (Ф2): per-user стор (pin сессии — POST /sessions/:id/pin).
    deps.userSettings,
    // Журнал решений по подтверждениям прав (`scope:'permission'`): снятие
    // сессионного allow-правила пишется `action:'revoke'`.
    securityAudit,
    // ADR-149: бюджет автовосстановления — DTO `status.recovery_exhausted`.
    deps.recoveryBudget,
    // ADR-126 §6/ADR-153 §2: порт секретов и Authority — приём ссылок `&имя`
    // в `POST /:id/prompt` (адрес + ссылка в `obfuscationRefs`, без значения).
    deps.storageContext.secrets,
    deps.secretAuthority,
    // ADR-155 (аддендум B1): ответ на вопрос поднимает ход, если его никто не ждёт.
    deps.resumeAfterQuestion,
    // ACL моделей: тот же шов, что у `GET /models`, WS-канала и движка (принципал —
    // владелец сессии). Проверку делает core-фабрика, а не обработчики backend.
    deps.modelAccessGate,
    // ADR-157: бюджеты — тот же шов, что у WS-канала и очереди (hard → 429
    // `BUDGET_EXHAUSTED` до постановки в очередь); проверку делает core-фабрика.
    deps.budgetAdmission,
  ));

  // Глобальный поиск (`GET /api/v2/search`): проекты (имя/описание), сессии
  // (заголовок) и сообщения — серверный, on-demand, без индекса. Видимость — как
  // у списков проектов/сессий (elevated ADMIN/LEAD → все; иначе свои + проекты
  // участия; service-key — проекция `allowedProjects` до RBAC, инвариант 21).
  app.route('/api/v2/search', createSearchRoutes({
    requireAuth: auth.requireAuth,
    scope: scopeGuard,
    sessionManager,
    projectStore,
    resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
    resolveElevated: (c) =>
      auth.isAdmin(c as never) || auth.hasRole(c as never, 'LEAD'),
    resolveMemberProjectIds: async (c, userId) => {
      const user = await auth.getCurrentUser(c);
      const groups = groupsOf(user);
      return resolveVisibleProjectIds(projectStore, { userId, ...(groups ? { groups } : {}) });
    },
    resolveViewerGroups: (c) => groupsOf(c.get('user') as User | undefined),
  }));

  // PROP-154 (Ф2): per-user настройки UI (`GET/PUT /api/v2/user-settings`; pin —
  // `POST /sessions/:id/pin`, favorite — `POST /projects/:id/favorite` в рутах
  // сессий/проектов). Core-фабрика с резолвером пользователя из AuthKit и i18n.
  app.route('/api/v2/user-settings', createUserSettingsBackendRoutes(auth, {
    storageContext: deps.storageContext,
    eventBus: deps.eventBus,
  }));

  // Messages routes
  app.route('/api/v2/messages', createMessageRoutes(
    auth, sessionManager, contextOptimizer, eventBus, projectStore,
    // ADR-115: удаление сообщения снимает ссылки на объекты вложений.
    deps.storageContext.blobRefs,
  ));

  // Queue routes
  app.route('/api/v2/queue', createQueueRoutes(
    auth, sessionManager, queueManager, eventBus, processMessage, projectStore,
    // ADR-036: обфускация user-сообщения при /queue/:sessionId/steer.
    (sessionId, message) => orchestrator.obfuscateUserMessageForHistory(sessionId, message),
    // ADR-111 §detach: вклинивание из очереди — вмешательство пользователя,
    // поэтому блокирующие прогоны сессии уходят в фон (как steer в prompt-роуте).
    // Гейт `background.enabled` читается живым геттером оркестратора.
    ({ sessionId, enabled, reason }) => autoDetachOnSteer({
      orchestrator,
      sessionId,
      enabled: enabled ?? orchestrator.isBackgroundEnabled?.(),
      reason: reason ?? 'message',
      eventBus,
    }),
    // Журнал `scope:'queue'`: возврат в поле ввода, очистка очереди и перенос
    // «в разрыв» (инвариант 27/34 — мутация очереди без парной записи в журнале
    // — дефект). Аудита нет (деградированное хранилище) — graceful skip.
    securityAudit,
    // Внутренние входы восстановления (`sessions/continue-work.ts`):
    // `POST /queue/:id/resume` — «Продолжить», тот же шов, что «Повторить».
    // Задаются здесь, а не в роуте: оркестратор живёт в точке сборки.
    {
      // Тело (указания ребёнку) передаётся только когда оно есть: пустой
      // объект неотличим от «никаких указаний», а лишний аргумент
      // раздувает контракт вызова.
      startSubagentResume: (sessionId, body) => (body
        ? orchestrator.startSubagentResume(sessionId, body)
        : orchestrator.startSubagentResume(sessionId)),
      replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
    },
  ));

  /** RBAC ФС-роутов по HTTP-методу: чтение (GET/HEAD) — canRead, мутации — canEditContent. */
  const fsAuthorizeProject = async (c: Context, projectId: string): Promise<boolean> => {
    const user = await auth.getCurrentUser(c);
    if (!user) return false;
    const project = await projectStore.load(projectId);
    if (!project) return false;
    // HEAD — probe без тела (fsProbe/raw): тот же доступ, что у GET (как
    // `accessKindOf` в session-scope, иначе VIEWER получал 403 на HEAD при 200 на GET).
    const method = c.req.method.toUpperCase();
    return method === 'GET' || method === 'HEAD'
      ? projectAccess.canReadProject(c, project, user.id)
      : projectAccess.canEditProjectContent(c, project, user.id);
  };
  /** Workspace проекта для ФС-роутов (managed: strict, выход за корень — отказ). */
  const fsProjectWorkspace = (projectId: string): Promise<string | null> =>
    resolveProjectWorkspace(projectId, {
      workspacesRoot: config.workspacesRoot,
      getProject: (id) => projectStore.load(id),
      outsideRootPolicy: () => 'deny',
      strict: true,
    });
  // ADR-114: session-scoped база ФС-роутов (`session_id` → worktree сессии →
  // workspace проекта). Доступ — те же правила, что у prefix-guard сессий,
  // проекция service-key — до RBAC и до ФС.
  const fsSessionScope = createSessionFsScope({
    getSessionMeta: (id) => sessionManager.getSessionMeta(id),
    resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
    isAllowed: createSessionAccessPredicate({
      canAccess: (session, c, userId) =>
        (session.ownerId ?? session.userId) === userId
        || (typeof auth.isAdmin === 'function' && auth.isAdmin(c as never)),
      resolveCanAccessExtra: async (session, c, userId, access) => {
        if (!session.projectId) return false;
        const project = await projectStore.load(session.projectId);
        if (!project) return false;
        return access === 'read'
          ? projectAccess.canReadProject(c, project, userId)
          : projectAccess.canEditProjectContent(c, project, userId);
      },
    }),
    resolveElevated: (c) =>
      (typeof auth.isAdmin === 'function' && auth.isAdmin(c as never))
      || (typeof auth.hasRole === 'function' && auth.hasRole(c as never, 'LEAD')),
    authorizeProject: fsAuthorizeProject,
    getProjectWorkspace: fsProjectWorkspace,
    workspacesRoot: config.workspacesRoot,
    fallbackRoot: defaultWorkingDir,
    requireProjectId: true,
  });
  // Инвалидация кэша поиска по `fs.changed` (событие идёт в канал проекта).
  const subscribeFsSearchInvalidation = (
    handler: (change: { projectId: string | null }) => void,
  ): (() => void) =>
    eventBus.subscribeAll((event) => {
      if (event.type !== 'fs.changed') return;
      // Событие без `project_id` (сессия без проекта / старый формат) —
      // инвалидируем записи с `projectId=null` (плоский root/fallback).
      const pid = event.data?.project_id;
      handler({ projectId: typeof pid === 'string' && pid ? pid : null });
    });

  // FS routes (ADR-075): core-фабрика, managed поверх workspace проекта.
  // ADR-089 (P0): доступ к проекту обязателен — иначе любой USER читал/писал бы
  // файлы чужого проекта по id (IDOR). Чтение — canRead, мутации — canEditContent.
  //
  // ADR-052 (находка аудита раунда 4 §7): **сначала проекция `allowedProjects`,
  // потом RBAC**. Для service-key роли (`ADMIN`) дают сквозной доступ ко всем
  // проектам, а сам ключ — не участник проекта (инвариант 21), поэтому без
  // проекции ключ с `allowedProjects:['p1']` читал и правил файлы любого
  // проекта. Шов один — core-`checkServiceProjectProjection` (тот же, что у
  // sessions/schedules/timers/secrets), фабрика применяет его до
  // `authorizeProject` и до диска; RBAC-колбэк ниже — прежний (поведение
  // интерактивных кред не меняется).
  app.route('/api/v2/fs', createFsRoutes(auth, config.workspacesRoot, undefined, {
    requireProjectId: true,
    getOutsideRootPolicy: () => 'deny',
    getProtectedPathsPolicy: () => protectedPathsStore.getPolicy(),
    // Лимит загрузки: config/env (resolveMaxUploadBytes), иначе дефолт фабрики.
    maxUploadBytes: config.maxUploadBytes,
    // Лимит чтения файла: config/env (resolveMaxReadBytes), иначе дефолт фабрики.
    maxReadBytes: config.maxReadBytes,
    // Лимит предпросмотра файла (GET /raw): config/env (resolveMaxPreviewBytes).
    maxPreviewBytes: config.maxPreviewBytes,
    authorizeProject: fsAuthorizeProject,
    getProjectWorkspace: fsProjectWorkspace,
    sessionScope: fsSessionScope,
    // ADR-162: HTTP-мутация workspace — одна публикация `fs.changed` в канал проекта.
    onFsChanged: async (projectId, change) => {
      publishProjectFsChanged(eventBus, projectId, change);
    },
  }));

  // FS-поиск и пакетная проверка путей (отдельная фабрика: `fs.ts` на потолке
  // размера) — те же границы: проекция → authorizeProject → workspace проекта.
  app.route('/api/v2/fs', createFsSearchRoutes(auth, config.workspacesRoot, {
    requireProjectId: true,
    authorizeProject: fsAuthorizeProject,
    getProjectWorkspace: fsProjectWorkspace,
    sessionScope: fsSessionScope,
    subscribeFsChanged: subscribeFsSearchInvalidation,
  }));

  // Providers routes
  // `onModelsChanged`: каталог изменился → `models.updated` (инстансный канал) —
  // селект модели в чате и админ-панели перечитывают каталог без перезагрузки.
  // PROP-145 (шаг 3b): ключ провайдера — ссылка на vault, а не plaintext
  // в `providers/<name>.json`; значения ключей не отдаются ни одним ответом,
  // мутация ключа/ссылки сразу пересобирает кэш ключей движка.
  app.route('/api/v2/providers', createProviderRoutes(auth, providerStore, providerCache, {
    resolvePolicy: () => egressResolver.resolveTools(),
    log: currentEgressLog(),
  }, async () => (await settingsStore.getDefaultModel()) ?? backendConfigDefaultModel(), modelsChangedPublisher(eventBus), {
    secrets: deps.storageContext.secrets,
    env: process.env,
    securityAudit,
    onApiKeysChanged: (names) => deps.providerApiKeys.refreshNames(names),
  }, {
    // Инвариант 3: пробный чат проверки — через LLM Gateway, с тем же журналом
    // и паттернами, что у движка.
    probeGateway: {
      config: gatewayConfig ?? config.synth.llmGateway,
      audit: gatewayAuditLogger,
      rateLimiter: new RateLimiter(
        (gatewayConfig ?? config.synth.llmGateway).rateLimit.userPerMinute,
        (gatewayConfig ?? config.synth.llmGateway).rateLimit.providerPerMinute,
      ),
      getPatterns: () => patternStore.getPatterns(),
      payloadLogPath: gatewayPayloadLogPath,
      metrics: metrics ?? null,
    },
    // Удаление провайдера — каскадное: модели провайдера — в tombstone (иначе
    // `POST /models/fetch` создал бы их заново), дефолты на них чистятся.
    modelsCascade: {
      modelStore,
      modelCache,
      removals: deps.storageContext.modelRemovals,
      getDefaultModel: async () => (await settingsStore.getDefaultModel()) ?? backendConfigDefaultModel(),
      clearDefaultModel: () => settingsStore.clearDefaultModel(),
    },
  }));

  // Models routes
  app.route('/api/v2/models', createModelRoutes(auth, modelStore, providerStore, modelCache, providerCache, {
    getDefaultModel: async () => (await settingsStore.getDefaultModel()) ?? backendConfigDefaultModel(),
    setDefaultModel: (pair) => settingsStore.setDefaultModel(pair),
    clearDefaultModel: () => settingsStore.clearDefaultModel(),
    onModelsChanged: modelsChangedPublisher(eventBus),
    // Удаление модели проверяет ссылки (агенты/дефолты) и с `?force=1` очищает
    // их; tombstone не даёт синхронизации воссоздать удалённую модель.
    agentStore,
    removals: deps.storageContext.modelRemovals,
    // PROP-145 (шаг 3b): `POST /models/fetch` ходит в API провайдера — ключ из
    // единого резолвера (env > vault > legacy).
    resolveApiKey: (provider) =>
      resolveProviderApiKey(provider, { secrets: deps.storageContext.secrets, env: process.env }),
    // ACL моделей (`ModelConfig.access`): `GET /` отдаёт только доступные
    // запросу модели. Принципал — **сам запросивший** (id/роли IdP/группы),
    // правило — в core (`filterModelsByAccess`); здесь только поставка данных
    // (инвариант 16: собственных решений «доступно/нет» в обработчиках нет).
    // Групп нет — fail-closed (`groupsOf` → пусто).
    getPrincipal: async (c) => {
      const user = await auth.getCurrentUser(c);
      return {
        userId: user?.id ?? '',
        roles: user?.roles ?? [],
        groups: groupsOf(user) ?? [],
      };
    },
    // п.13: `GET /models?project_id=…` — пересечение с allowlist проекта
    // (`project.llm.allowedModels`), до пагинации.
    getProjectLlm: projectLlmOf,
  }));

  // ADR-156: модель-группы (балансиры) — тот же каталог выбора модели, что у
  // `models`/`providers`: чтение — по `requireAuth`, мутации — только ADMIN
  // (core-фабрика, публикация — `models.updated` с `action:'group'`).
  app.route('/api/v2/model-groups', createModelGroupRoutes(
    auth,
    deps.storageContext.modelGroups,
    {
      // Каталог: вариант группы обязан существовать в каталоге инстанса.
      providerStore,
      modelStore,
      // ACL группы — тот же принципал запроса, что у списка моделей.
      getPrincipal: async (c) => {
        const user = await auth.getCurrentUser(c);
        return {
          userId: user?.id ?? '',
          roles: user?.roles ?? [],
          groups: groupsOf(user) ?? [],
        };
      },
      // `?project_id=` — та же проектная проекция, что у `GET /models`.
      getProjectLlm: projectLlmOf,
      onModelsChanged: modelsChangedPublisher(eventBus),
      writeGuard: auth.requireAdmin,
    },
  ));

  // Agents routes
  // ADR-126/ADR-089: ролевой промпт агента (`role_prompt` в теле POST)
  // пишется портом файлов контекста — `{dataDir}/context/roles/<contextFile>`.
  // PROP-135 Ф6a: каталог профилей — проверка `executor_profile`/`allowed_profiles`.
  // `onAgentsChanged`: мутация реестра → `agents.updated` (инстансный канал) —
  // админ-панель «Агенты» и селекты агента перечитывают состав без перезагрузки.
  app.route('/api/v2/agents', createAgentRoutes(
    auth,
    agentStore,
    agentRegistry,
    getDefaultAgentId,
    contextConfig,
    executionProfiles,
    browserProfiles,
    agentsChangedPublisher(eventBus),
    () => modelStore.list(),
    (name) => providerCache.get(name)?.defaultModel,
    // п.13: `GET /agents?project_id=…` — проектный allowlist агентов
    // (`GET /all` не фильтруется: по нему настраивают сам allowlist).
    projectLlmOf,
  ));

  // Context routes (файлы контекста/промптов инстанца; админ-мутации) — core-фабрика.
  app.route('/api/v2/context', createContextFileRoutes(auth, contextConfig, {
    adminGuard: auth.requireAdmin,
    messages: {
      fileNotFound: (c) => t('errors.notFound.file', undefined, c),
      expectedFilesArray: (c) => t('errors.validation.expectedFilesArray', undefined, c),
    },
  }));

  // User admin routes
  // ADR-140 Ф2: `GET /api/v2/users/groups` — каталог групп из allowlist
  // `auth.oidc.groups.allow` (env `SYNTH_OIDC_GROUPS_ALLOW` перекрывает конфиг;
  // пустой allowlist → групп нет, fail-closed).
  app.route('/api/v2/users', createUserRoutes(auth, profilesStore, { groups: config.auth.oidc?.groups?.allow ?? [], onUsersChanged: usersChangedPublisher(eventBus) }));

  // Git routes (ADR-076 §T4): core-фабрика + managed RBAC. Write-эндпоинты
  // (init/clone/register/remove/fetch) требуют прав на изменение контента
  // проекта (owner/EDITOR/LEAD/ADMIN); read-only (scan/log/commit) — права
  // чтения проекта (owner/участник/LEAD/ADMIN). Проверка — граничный guard
  // core-фабрики (ADR-089, инвариант 16): без неё любой аутентифицированный
  // читал бы git-данные чужого проекта по его id.
  //
  // ADR-052: в том же guard'е **сначала проекция `allowedProjects`**, потом RBAC:
  // service-key не участник проекта, и его граница — проекция (роль `ADMIN` иначе
  // дала бы сквозной доступ к репозиториям любого проекта).
  app.route('/api/v2/git', createGitRoutes(auth, projectStore, config.workspacesRoot, {
    sshKeyStore,
    execution: deps.executionPort,
    // ADR-076: таймауты сетевых git-операций (`git.*` конфига; 0 — без таймаута).
    ...(config.synth.git?.cloneTimeoutMs !== undefined
      ? { cloneTimeoutMs: config.synth.git.cloneTimeoutMs }
      : {}),
    ...(config.synth.git?.fetchTimeoutMs !== undefined
      ? { fetchTimeoutMs: config.synth.git.fetchTimeoutMs }
      : {}),
    authorizeProject: async (c, projectId) => {
      const user = await auth.getCurrentUser(c);
      if (!user) return false;
      const project = await projectStore.load(projectId);
      if (!project) return false;
      return projectAccess.canEditProjectContent(c, project, user.id);
    },
    authorizeRead: async (c, projectId) => {
      const user = await auth.getCurrentUser(c);
      if (!user) return false;
      const project = await projectStore.load(projectId);
      if (!project) return false;
      return projectAccess.canReadProject(c, project, user.id);
    },
  }));

  // SSH-ключи агентов (ADR-076 §T5): core-фабрика + managed RBAC.
  // Ключи — секреты: чтение — requireAuth (глобально), запись — только ADMIN.
  app.route('/api/v2/ssh-keys', createSshKeyRoutes(auth, sshKeyStore, {
    writeGuard: auth.requireAdmin,
  }));
  app.route('/api/v2/agents/:agentId/ssh-keys', createAgentSshKeyRoutes(auth, sshKeyStore, {
    writeGuard: auth.requireAdmin,
  }));

  // ADR-089: приём внешних событий (ingress), биндинги и журнал. Ingress —
  // requireAuth + rate limit (внешние сервисы до ADR-052 используют общий ключ);
  // чтение биндингов/журнала — requireAuth; мутации биндингов — ADMIN.
  // `GET /` не переопределяем — на этом пути SSE-хаб ниже.
  app.route('/api/v2/events', createEventRoutes(
    { requireAuth: auth.requireAuth },
    { ingress: eventIngress, bindingStore: eventBindingStore, journal: eventJournal, routeRuleStore, apiKeyStore: eventApiKeyStore },
    {
      // PROP-154: биндинг/правило, адресующее архивную сессию/проект → 409.
      projectStore,
      sessions: sessionManager,
      // Rate limit — до решения о способе аутентификации; fallback-креды —
      // requireAuth (приём по API-ключу привязки креды пользователя не требует).
      ingestPreGuard: createRateLimiter(120, 60_000),
      ingestGuard: auth.requireAuth,
      // ADR-089/ADR-052: мутации bindings/routes/keys — LEAD и ADMIN; чтение
      // ключей привязки — тоже LEAD и ADMIN (чувствительные метаданные).
      writeGuard: auth.requirePermission('ADMIN', 'LEAD'),
      keyReadGuard: auth.requirePermission('ADMIN', 'LEAD'),
      // ADR-052 (этап I): scope-гейт service-key (i18n-403).
      scopeGuard,
      // ADR-089/ADR-052: per-key rate limit и мастер-выключатель приёма (live).
      getKeyRateLimitPerMinute: () => live.getEvents().keyRateLimitPerMinute,
      isEnabled: () => live.getEvents().enabled,
      resolveAgentTemplate,
      sessionExists: async (id) => (await sessionManager.getSessionMeta(id)) !== null,
      resolveApiKeySecret: async (raw) => {
        const resolved = await eventApiKeyStore.resolveBySecret(raw);
        if (!resolved) return null;
        const binding = await eventBindingStore.get(resolved.credential.bindingId);
        if (!binding) return null;
        return { binding, credential: resolved.credential };
      },
      touchApiKey: (id) => eventApiKeyStore.touch(id),
      messages: {
        invalidEvent: (c) => t('errors.validation.invalidEvent', undefined, c),
        invalidBinding: (c) => t('errors.validation.invalidBinding', undefined, c),
        bindingNotFound: (c) => t('errors.notFound.binding', undefined, c),
        invalidRule: (c) => t('errors.validation.invalidRule', undefined, c),
        ruleNotFound: (c) => t('errors.notFound.rule', undefined, c),
        unknownAgent: (c) => t('errors.validation.unknownAgent', undefined, c),
        invalidKey: (c) => t('errors.validation.invalidEventKey', undefined, c),
        keyNotFound: (c) => t('errors.notFound.eventKey', undefined, c),
        invalidKeyUpdate: (c) => t('errors.validation.invalidEventKeyUpdate', undefined, c),
        keyLabelConflict: (c) => t('errors.conflict.eventKeyLabel', undefined, c),
        rateLimitedKey: (c) => t('errors.rateLimited.eventKey', undefined, c),
        eventsDisabled: (c) => t('errors.unavailable.eventsDisabled', undefined, c),
      },
      // Инвариант 27: реестр приёма событий изменился (`events.updated`,
      // инстансный канал) — второй клиент перечитывает привязки, их ключи и
      // правила без перезагрузки страницы. Секрета ключа в payload нет.
      onEventsChanged: eventsChangedPublisher(eventBus),
    },
  ));

  // ADR-051 / ADR-089 / PROP-141 (этап 5, B-1): CRUD расписаний, принудительный
  // запуск и Job-история. Права — **по проекту расписания** (ADR-089 §5.5/§5.8):
  // читать — владелец/участник/`LEAD`/`ADMIN`, изменять — `OWNER`/`EDITOR`/
  // `LEAD`/`ADMIN` (`VIEWER` читает, но не мутирует — инвариант 21). Прежний
  // `requireAdmin` на все мутации снят (PROP-141, решение владельца 2026-11-17).
  // Проверка — граничная (инвариант 16): `authorizeProject`/`listVisibleProjectIds`
  // из `routes/schedules.ts` (тот же `createProjectAccess`, что у процессов).
  // `run` — `requireAuth` + rate limit (образец — ingest внешних событий):
  // 10 запусков / 60 c на ключ, т.к. каждый запуск ингестит событие в Router.
  const scheduleAccess = createBackendScheduleAccess({ auth, projectStore });
  app.route('/api/v2/schedules', createSchedulerRoutes(
    auth,
    { scheduleStore, scheduler: schedulerService, jobStore },
    {
      writeGuard: auth.requireAuth,
      runGuard: auth.requireAuth,
      runMiddleware: [createRateLimiter(10, 60_000)],
      // ADR-052 (этап I): scope-гейт service-key и резолвинг projectId
      // `bound`/`queue`-целей расписания.
      scopeGuard,
      resolveSessionProject: async (id) => (await sessionManager.getSessionMeta(id))?.projectId,
      // PROP-141 (этап 5): права — по проекту расписания; список ограничен
      // видимыми проектами и собственными расписаниями.
      authorizeProject: scheduleAccess.authorizeProject,
      listVisibleProjectIds: scheduleAccess.listVisibleProjectIds,
      // PROP-154: архив проекта/сессии — read-only (409 до записи).
      projectStore,
      sessions: sessionManager,
    },
  ));

  // PROP-141 (этап 5, B-2): HTTP-контур таймеров и будильников
  // (`/api/v2/timers`). Права — **по проекту таймера** (ADR-089 §5.5/§5.8):
  // читать — владелец/участник/`LEAD`/`ADMIN`, изменять — `OWNER`/`EDITOR`/
  // `LEAD`/`ADMIN` (`VIEWER` читает, но не мутирует — инвариант 21). Проверка —
  // граничная (инвариант 16): `authorizeProject`/`listVisibleProjectIds` из
  // `routes/project-access.ts` (общий хелпер с расписаниями — правило одно).
  // Мутации — под rate limit 10/60 c (как принудительный запуск расписания).
  // Движок не создан в деградированном режиме хранилища — тогда контура нет.
  if (deps.timerService) {
    const timerAccess = createBackendProjectAccess({ auth, projectStore });
    app.route('/api/v2/timers', createTimerRoutes(
      auth,
      {
        timerService: deps.timerService,
        timers: deps.storageContext.timers,
        firings: deps.storageContext.timerFirings,
      },
      {
        writeGuard: auth.requireAuth,
        writeMiddleware: [createRateLimiter(10, 60_000)],
        // ADR-052 (этап I): scope-гейт service-key.
        scopeGuard,
        // Проект таймера выводится из сессии (инстансных автоматизаций нет).
        resolveSessionProject: async (id) => (await sessionManager.getSessionMeta(id))?.projectId,
        authorizeProject: timerAccess.authorizeProject,
        listVisibleProjectIds: timerAccess.listVisibleProjectIds,
        // PROP-154: архив проекта/сессии — read-only (409 до записи).
        projectStore,
        sessions: sessionManager,
      },
    ));
  }

  // ADR-051/ADR-100: API пайплайнов — определения (ставит установщик пакета),
  // экземпляры и ручной запуск. Чтение — ADMIN (реестр автоматов инстанса),
  // ручной запуск — ADMIN или service-key со scope `automation:install`.
  app.route('/api/v2/pipelines', createPipelinesRoutes(
    { requireAuth: auth.requireAuth },
    { pipelines },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: requireAdminRoleOrScope('automation:install'),
      scopeGuard,
    },
  ));

  // ADR-101 (Э6): пайплайны проекта (черновик/публикация), прогоны и журнал,
  // HITL-действия и шаблоны инстанса (инстанцирование в проект).
  // Права — по правилам проекта (ADR-089 §5.5/§5.8): читать — владелец/
  // участник/LEAD/ADMIN, изменять — OWNER/EDITOR/LEAD/ADMIN (VIEWER читает,
  // но не мутирует — инвариант 21). Шаблоны инстанса — ADMIN.
  app.route('/api/v2', createPipelineProjectRoutes(
    { requireAuth: auth.requireAuth },
    {
      pipelines: deps.storageContext.projectPipelines,
      runs: deps.storageContext.pipelineRuns,
      engine: deps.pipelineEngine,
      projects: projectStore,
      templates: pipelines,
      // ADR-101: общий реестр активных прогонов (soft-lock + отмена) —
      // тот же экземпляр, что у встроенных тулов агента.
      runControl: deps.pipelineRunControl,
      // ADR-116: раздача артефактов прогона (blob-порт) — тот же store, что у
      // выхода `file` движка пайплайнов (без него route всегда 404).
      artifacts: deps.pipelineArtifacts,
      // ADR-115 × ADR-101: вложения прогона — проверка ссылок в теле запуска
      // (тот же сервис вложений, что у приёма событий) и учёт в `blob_refs`.
      attachments: deps.pipelineAttachments,
      blobRefs: deps.storageContext.blobRefs,
      // ADR-101 (авторство) × ADR-118 (инвариант 27): авторство пайплайна
      // видно другому клиенту — `pipeline.updated` в канал проекта (ADR-162)
      // проекта (пайплайн — ресурс проекта, ADR-014), как `worktree.updated`.
      events: { eventBus },
    },
    {
      writeGuard: auth.requireAuth,
      adminGuard: auth.requirePermission('ADMIN'),
      canReadProject: async (c, project, userId) =>
        projectAccess.canReadProject(c as never, project, userId),
      canEditProject: async (c, project, userId) =>
        projectAccess.canEditProjectContent(c as never, project, userId),
      getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
      scopeGuard,
      messages: {
        pipelineNotFound: (c) => t('errors.notFound.pipeline', undefined, c),
        runNotFound: (c) => t('errors.notFound.pipelineRun', undefined, c),
        projectNotFound: (c) => t('errors.notFound.project', undefined, c),
        templateNotFound: (c) => t('errors.notFound.pipelineTemplate', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
        invalidBody: (c) => t('errors.validation.invalidPipelineBody', undefined, c),
        invalidSpec: (c) => t('errors.validation.invalidPipelineSpec', undefined, c),
        notPublished: (c) => t('errors.conflict.pipelineNotPublished', undefined, c),
        invalidState: (c) => t('errors.conflict.pipelineInvalidState', undefined, c),
        nothingToPublish: (c) => t('errors.conflict.pipelineNothingToPublish', undefined, c),
        runFinished: (c) => t('errors.conflict.pipelineRunFinished', undefined, c),
        templateNotInstantiable: (c) =>
          t('errors.conflict.pipelineTemplateUnsupported', undefined, c),
        projectIdRequired: (c) => t('errors.validation.projectIdRequired', undefined, c),
      },
    },
  ));

  // PROP-096/097: HTTP-контур единого реестра фоновых прогонов (список,
  // деталь, лог, остановка, удаление). Право на прогон — право на его
  // сессию-владельца: владелец|ADMIN, участник проекта (read — любая роль,
  // write — OWNER/EDITOR/LEAD/ADMIN; `VIEWER` читает, но не мутирует —
  // инвариант 21). Проверка — граничный guard core-фабрики (инвариант 16),
  // в обработчиках проверок нет. Сервисы фоновой работы в деградированном
  // режиме хранилища не создаются — тогда контура нет.
  if (deps.backgroundService && deps.processService) {
    app.route('/api/v2/processes', createProcessRoutes(
      { requireAuth: auth.requireAuth },
      {
        backgroundRuns: deps.storageContext.backgroundRuns,
        background: deps.backgroundService,
        processes: deps.processService,
        sessionManager,
        // ADR-111 §detach: блокирующие (foreground) прогоны видны во вкладке
        // «Процессы» и останавливаются отдельно. Seam'ы читают **живой**
        // реестр оркестратора (ленивый геттер, не снимок).
        getBlocking: (sessionIds) =>
          orchestrator.activeRuns
            .listForSessions(sessionIds)
            .filter((run) => !!run.sessionId)
            .map((run) => toBlockingRunDto(run)),
        stopBlocking: async (sessionIds, id) => {
          const run = orchestrator.activeRuns.find(sessionIds, id);
          if (typeof run?.stop !== 'function') return false;
          await run.stop();
          return true;
        },
        readBlockingLog: async (sessionIds, id, logOpts) => {
          const run = orchestrator.activeRuns.find(sessionIds, id);
          if (!run?.logPath || !deps.processService) return null;
          const segment = await deps.processService.readLogAtPath(run.logPath, logOpts);
          if (!segment) return null;
          return {
            output: segment.content,
            truncated: segment.truncated === true,
            logPath: run.logPath,
            size: segment.totalBytes,
            nextOffset: segment.nextOffset,
          };
        },
      },
      {
        isAllowed: createBackendProcessAccess({ auth, projectStore }),
        resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
        // PROP-154: мутации прогона в архивной сессии/проекте — 409.
        projectStore,
        messages: {
          runNotFound: (c) => t('errors.notFound.backgroundRun', undefined, c),
          sessionNotFound: (c) => t('errors.notFound.backgroundRunSession', undefined, c),
          forbidden: (c) => t('auth.forbidden', undefined, c),
          invalidQuery: (c) => t('errors.validation.invalidBackgroundRunQuery', undefined, c),
          invalidKind: (c) => t('errors.validation.backgroundRunLogKind', undefined, c),
          logNotFound: (c) => t('errors.notFound.processLog', undefined, c),
          alreadyFinished: (c) => t('errors.conflict.backgroundRunFinished', undefined, c),
          notStoppable: (c) => t('errors.conflict.backgroundRunNotStoppable', undefined, c),
          runActive: (c) => t('errors.conflict.backgroundRunActive', undefined, c),
        },
      },
    ));
  }

  // PROP-132 (Ф3б): HTTP-контур интерактивных терминалов
  // (`/api/v2/terminals*`): список, создание, снимок, правка, закрытие,
  // вывод (снимок + NDJSON-поток), ввод и размер. Права — **по правилам
  // проекта** (ADR-089 §5.5/§5.8): чтение — `canReadProject`, мутации —
  // `canEditProjectContent` (`VIEWER` читает, но не мутирует — инвариант 21);
  // проверка — граничные guard'ы фабрики (инвариант 16), в обработчиках её нет.
  //
  // ADR-052: до RBAC-колбэков фабрика применяет проекцию `allowedProjects`
  // (service-key не участник проекта): терминал живёт в workspace проекта,
  // поэтому чужой проект не открывается (`403 PROJECT_FORBIDDEN`), а список не
  // показывает чужие PTY.
  //
  // Сервис терминалов собирается в `deps.ts` (Ф3в): один экземпляр на
  // процесс, мастер-выключатель `terminal.enabled` (`/api/v2/settings/terminal`)
  // и остановка на graceful shutdown — там.
  app.route('/api/v2/terminals', createTerminalRoutes(
    { requireAuth: auth.requireAuth },
    {
      terminal: deps.terminalService,
      projects: { load: (id: string) => projectStore.load(id) },
      sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    },
    {
      getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
      canReadProject: async (c, project, userId) =>
        projectAccess.canReadProject(c as never, project, userId),
      canEditProjectContent: async (c, project, userId) =>
        projectAccess.canEditProjectContent(c as never, project, userId),
      workspacesRoot: config.workspacesRoot,
    },
  ));

  // ADR-086 §5: установка пакетов (скиллы/MCP/агенты/пайплайны) и реестр установок. Managed RBAC:
  // установка и снятие — ADMIN или service-key со scope `automation:install`; одобрение — **только ADMIN**.
  app.route('/api/v2/packs', createPacksRoutes(
    { requireAuth: auth.requireAuth },
    {
      packs,
      pipelines,
      skills: skillService,
      mcpRegistry: mcpRegistryStore,
      agents: agentStore,
      roleFiles: contextConfig,
      routes: routeRuleStore,
      // ADR-106 Ф5: контент полномочий пакета активируется при одобрении и снимается при снятии.
      authorityPolicy: deps.storageContext.authorityPolicy,
      registerAgent: (agent) => agentRegistry.register(agent),
      unregisterAgent: (id) => agentRegistry.unregister(id),
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id;
      },
      // ADR-163: секретный доступ MCP-серверов пакета — секреты только в vault (`provides.mcp[].auth` —
      // ссылка по имени); после правок реестра MCP менеджер перечитывает карты, в журнал — без значений.
      secrets: deps.storageContext.secrets,
      syncMcpManager: () => syncMcpManagerFromRegistry(mcpManager, deps.mcpRegistryStore),
      ...(securityAudit ? { securityAudit } : {}),
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: requireAdminRoleOrScope('automation:install'),
      approveGuard: auth.requirePermission('ADMIN'),
      // ADR-163: привязка секрета к MCP-записи пакета — только ADMIN.
      bindSecretGuard: auth.requirePermission('ADMIN'),
      // ADR-163 (решение владельца): снятие установки — ADMIN или установщик пакета (scope `automation:install`).
      uninstallGuard: requireAdminRoleOrScope('automation:install'),
      scopeGuard,
      // Инвариант 27: мутация реестра пакетов — `packs.updated`.
      onPacksChanged: packsChangedPublisher(eventBus),
    },
  ));

  // PROP-165 §3: прокси UI-панелей аддонов (`/api/v2/addons/:name/ui/*`); токен пака — vault-секрет.
  mountAddonUiRoutes(app, auth, { packs, secrets: deps.storageContext?.secrets });

  // ADR-090 (Ф5б-2): управление плагинами инстанса. Managed RBAC:
  // чтение — ADMIN (реестр инстанса), установка/активация/деактивация —
  // ADMIN или service-key со scope `addons:install` (установка аддонов —
  // зонтичный scope реестра расширений), подтверждение карантина и снятие —
  // **только ADMIN** (снятие гасит код в процессе ядра). Установка из
  // локального каталога/архива запрещена (`localInstall: false` → 403
  // `LOCAL_INSTALL_DISABLED`): путь с ФС хоста в managed не принимается.
  // Сетевые источники (`npm`/`url`) разрешены — это не локальный путь, а
  // доставка бандла с проверкой целостности (SRI/sha256).
  app.route('/api/v2/plugins', createPluginsRoutes(
    { requireAuth: auth.requireAuth },
    {
      runtime: deps.pluginRuntime,
      config: mergePluginsConfig(config.synth.plugins, {}),
      settings: settingsStore,
      localInstall: false,
      // Ф7 (ADR-090): реестр service-key — для выдачи server-scoped токена
      // плагину (`POST /api/v2/plugins/token`).
      serviceKeys: serviceApiKeyStore,
      // Ф7: серверная политика (allow-list) из работающего рантайма.
      serverPolicy: () => resolvePluginServerPolicy(deps.pluginRuntime.config),
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id;
      },
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: requireAdminRoleOrScope('addons:install'),
      approveGuard: auth.requirePermission('ADMIN'),
      uninstallGuard: auth.requirePermission('ADMIN'),
      // Ф7 (Уровень 2): выдача server-scoped токена — только ADMIN (токен даёт
      // плагину машинный доступ к серверу).
      tokenGuard: auth.requirePermission('ADMIN'),
      // ADR-160 Ф5: запись настроек плагина — только ADMIN (`writeGuard`
      // жизненного цикла допускает ещё и scope `addons:install`).
      settingsGuard: auth.requirePermission('ADMIN'),
      // Инвариант 27: жизненный цикл плагина виден второму клиенту —
      // `plugins.updated` в инстансный канал (статусы `active`/`pending approval`
      // не «залипают» до перезагрузки страницы). Отдельный пункт от политики
      // слоя ниже: та живёт в другой фабрике (`createPluginSettingsRoutes`).
      // ADR-160 Ф10: жизненный цикл плагина — синхронизация шаблонов пайплайнов.
      onPluginsChanged: pluginsChangedWithPipelineSync(
        pluginsChangedPublisher(eventBus),
        () => deps.syncPluginPipelines(),
      ),
    },
  ));

  // ADR-090 (Ф5б-2): runtime-настройки слоя плагинов. Managed RBAC —
  // ADMIN (чтение и запись): политика доверия/скана/исполнения — инстанс-уровневая.
  // `restartRequired` — всегда true (рантайм собирается при старте, инвариант 24).
  app.route('/api/v2/settings', createPluginSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      config: mergePluginsConfig(config.synth.plugins, {}),
      settings: settingsStore,
      running: deps.pluginRuntime.config,
      // Долги Д3: бюджеты (`promptBlockMaxChars`, `llmFilterTimeoutMs`) —
      // живые; остальные ключи — после рестарта (инвариант 24).
      onPluginsChange: (effective) => {
        deps.orchestrator.setPromptBlockMaxChars(effective.promptBlockMaxChars);
        deps.orchestrator.setLlmFilterTimeoutMs(effective.llmFilterTimeoutMs);
      },
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
      // Инвариант 27: смена политики слоя плагинов — `plugins.updated { action: 'policy' }`.
      onPluginsChanged: pluginsChangedPublisher(eventBus),
    },
  ));

  // ADR-115: админ-раздел «Вложения» — runtime-настройки мультимодального
  // ввода. Managed RBAC — **ADMIN** (чтение и запись): мастер-выключатель,
  // семейства MIME и лимиты — политика инстанса. Применяется сразу
  // (`restartRequired: false`): сервис вложений, промпт и GC читают резолвер
  // на каждый вызов.
  app.route('/api/v2/settings', createAttachmentsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.attachments,
      live: deps.attachmentsSettings,
      securityAudit,
      env: process.env,
      // ADR-115: проверка `modalityModels` по каталогу (провайдер + модель +
      // модальности модели) — до записи runtime-патча.
      lookupModel: createModalityModelLookup({ providers: providerStore, models: modelStore }),
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Политика ограничения контекстного окна (`context.windowPolicy`):
  // instance-wide (`off` | `warn` | `enforce`), применяется сразу. Managed
  // RBAC — ADMIN (чтение и запись): это политика инстанса.
  app.route('/api/v2/settings', createContextWindowSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.context?.windowPolicy,
      live: deps.contextWindowSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Бюджет промпта саб-агента (`agents.subagentMaxInputTokens`): instance-wide,
  // 0 — без лимита; применяется к следующим прогонам без рестарта. Managed — ADMIN.
  app.route('/api/v2/settings', createAgentsLimitsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.agents.subagentMaxInputTokens,
      live: deps.subagentMaxInputTokensSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`):
  // instance-wide, `0` — без лимита; лимитеры читают резолвер на каждый запрос,
  // поэтому runtime-настройка применяется без рестарта. Managed — ADMIN.
  app.route('/api/v2/settings', createRequestLimitsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.limits.sessionOpsPerMinute,
      live: deps.sessionOpsPerMinuteSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // ADR-157: бюджеты на пользователя/проект по стоимости и токенам.
  // Managed RBAC: чтение — ADMIN/LEAD (сквозной обзор), запись — ADMIN (меняет
  // политику расхода инстанса). Правила применяются сразу.
  app.route('/api/v2/settings', createBudgetSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      budgets: deps.budgetService,
      securityAudit,
    },
    {
      readGuard: auth.requirePermission('ADMIN', 'LEAD'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`): TTL выдаваемого
  // cookie — целое 1…525600 мин; применяется к **новым** логинам без рестарта
  // (живое состояние — у `createAuthMiddleware`). Managed RBAC — ADMIN
  // (чтение и запись): настройка инстанса, влияющая на безопасность сессий.
  app.route('/api/v2/settings', createAuthSessionSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.auth.sessionMaxAgeMinutes,
      live: ctx.sessionMaxAge,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Дефолты оптимизации контекста для новых сессий (`context.defaults`):
  // instance-wide, применяются при создании сессии. Managed RBAC — ADMIN
  // (чтение и запись): это настройка инстанса.
  app.route('/api/v2/settings', createContextDefaultsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.context?.defaults,
      live: deps.contextDefaultsSettings,
      securityAudit,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Instance-wide лимиты заметок сессии (`context.stickyNotes`): instance-wide
  // ограничения, применяются сразу (резолвер читается на операцию). Managed
  // RBAC — ADMIN (чтение и запись): это настройка инстанса.
  app.route('/api/v2/settings', createStickyNotesSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.context?.stickyNotes,
      live: deps.stickyNotesLimitsSettings,
      securityAudit,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Instance-wide лимиты проектных инструкций (`instructions`): кап merged-цепочки
  // AGENTS.md и lazy-подкаталогов. Применяется сразу (резолвер читается на ход).
  // Managed RBAC — ADMIN (чтение и запись): это настройка инстанса.
  app.route('/api/v2/settings', createInstructionsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.instructions
        ? {
            maxChars: config.synth.instructions.maxChars,
            lazyMaxChars: config.synth.instructions.lazy.maxChars,
          }
        : undefined,
      live: deps.instructionsLimitsSettings,
      securityAudit,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // PROP-124: режим инстанса для SSH-ключей (`ssh.mode`): `tools`|`agent`.
  // Runtime-override, применяется сразу. Managed RBAC — ADMIN (чтение и
  // запись): это настройка инстанса.
  app.route('/api/v2/settings', createSshSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.ssh?.mode,
      live: deps.sshModeSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Этап 1 roadmap 0.13 (блок 4): настройки секции `background` (реестр фоновых
  // прогонов) — тумблер, лимиты, предел лога, retention. Применяются **сразу**
  // (сервисы и pruner'ы читают живой резолвер). Managed RBAC — ADMIN.
  app.route('/api/v2/settings', createBackgroundSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.background,
      live: deps.backgroundSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // ADR-149 (остаток п.2): настройки секции `recovery` (бюджет
  // автовосстановления прерванных ходов: мастер-выключатель, попытки на ход,
  // детект crash-loop). Применяются при **следующем** старте процесса:
  // бюджет читается один раз в boot-контуре (`resolveRecoveryBudgetFrom`) →
  // `restartRequired: true` (инвариант 24). Managed RBAC — ADMIN.
  app.route('/api/v2/settings', createRecoverySettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.recovery,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Журнал решений по подтверждениям прав — настройки секции `audit`
  // (`permission.mode`/`permission.retentionDays`, приоритет env > runtime >
  // дефолт). Применяются **сразу** (`refresh()` живого состояния +
  // retention-прогон журнала). Managed RBAC — ADMIN (чтение и запись): это
  // настройка инстанса.
  app.route('/api/v2/settings', createAuditSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      live: deps.auditSettings,
      securityAudit,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Правила подтверждений **по умолчанию** (`/settings/permissions`):
  // runtime-карта `permission.rules` поверх `config.synth.permission.rules`
  // (runtime заменяет карту целиком, `{}` — «правил нет»). Применяются
  // **сразу** (`setDefaultPermissionRules`), снимок `settings.permission`
  // существующих сессий не перезаписывается; `askTimeoutMs` секцией не
  // управляется. Managed RBAC — ADMIN (настройка инстанса).
  app.route('/api/v2/settings', createPermissionSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.synth.permission,
      live: deps.permissionSettings,
      onRulesChange: (rules) => {
        orchestrator.setDefaultPermissionRules(rules);
      },
      securityAudit,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // ADR-115: staging-загрузка без сессии — `POST /api/v2/attachments`
  // (шлюзы принимают файл из внешнего канала, пайплайны — из шага). Managed:
  // `requireAuth` + scope-гейт service-key `events:ingest` (у шлюзов он уже
  // есть; для интерактивных кред — no-op). Объект не привязан к сессии: без
  // ссылки `blob_refs` живёт `attachments.gcDays` до GC.
  app.route('/api/v2/attachments', createStagingAttachmentRoutes(
    { requireAuth: auth.requireAuth, getCurrentUser: auth.getCurrentUser },
    {
      service: new AttachmentService({
        blobs: deps.storageContext.blobs,
        config: () => deps.attachmentsSettings.getConfig(),
        thumbnails: deps.attachmentThumbnails,
        // Квота staging-загрузок на владельца (находка аудита раунда 4 §7):
        // расход считается по учёту ссылок `blob_refs`.
        blobRefs: deps.storageContext.blobRefs,
      }),
      config: () => deps.attachmentsSettings.getConfig(),
    },
    { guard: scopeGuard('events:ingest') },
  ));

  // ADR-107 / PROP-047 §2.1: портал памяти в ядре — чтение фактов и индексов
  // через доменные порты памяти. Managed RBAC: **только ADMIN** — портал
  // админский (данные памяти видны целиком, без проектной проекции).
  // Namespace плагина памяти подставляет сервер — клиент его не задаёт.
  app.route('/api/v2/memory', createMemoryRoutes(
    { requireAuth: auth.requireAuth },
    {
      memory: {
        facts: deps.storageContext.memoryFacts,
        indexes: deps.storageContext.memoryIndexes,
      },
      guard: auth.requirePermission('ADMIN'),
      // Проектная авторизация (инвариант 16, ADR-089 §5.8): проверка прав на
      // границе — до обращения к порту/тулу. `read` — право чтения проекта
      // (владелец/участник/`LEAD`/`ADMIN`), `write` — право изменения
      // содержимого (владелец/`EDITOR`/`LEAD`/`ADMIN`; `VIEWER` только
      // читает, инвариант 21). Нет проекта/прав → отказ (fail-closed).
      authorizeProject: async (c, projectId, mode) => {
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        if (!project) return false;
        return mode === 'read'
          ? projectAccess.canReadProject(c, project, user.id)
          : projectAccess.canEditProjectContent(c, project, user.id);
      },
      // ADR-160: активность провайдера — реестр провайдеров памяти.
      isPluginActive: (providerName: string) => memoryProviders.isProvider(providerName),
      // ADR-160 Ф8: реестр провайдеров и проекты (для `missing`) — портал/статистика/очистка.
      providers: () => memoryProviders.list(),
      listProjects: async () => {
        const projects = await projectStore.list();
        return projects.map((project) => ({ memoryProvider: project.memory?.provider ?? null }));
      },
      ...(securityAudit ? { securityAudit } : {}),
      // ADR-160 Q8: очистка/правка видимости — владелец проекта или ADMIN.
      authorizeProjectOwner: async (c, projectId) => {
        if (typeof auth.isAdmin === 'function' && auth.isAdmin(c)) return true;
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        if (!project) return false;
        return project.ownerId === user.id;
      },
      defaultProvider: defaultMemoryProvider(),
      // М2: мутации индексов — через админ-тул плагина памяти (реестр тулов).
      // Контекст вызова (sessionId/messageId) создаёт вызывающая сторона:
      // сессии у портала нет — это служебный вызов инстанса.
      invokeTool: async ({ tool, params, projectId, workingDir }) => {
        const def = toolRegistry.get(tool);
        if (!def) throw new MemoryProviderUnavailableError(tool);
        return executeToolDef(
          def,
          params,
          {
            sessionId: `system:memory-portal:${randomUUID()}`,
            messageId: `system:memory-portal:${randomUUID()}`,
            workingDir,
            ...(projectId ? { projectId } : {}),
          },
          tool,
        );
      },
      // Проект и его workspace (ADR-075): относительный workspace резолвится
      // от `workspacesRoot`, абсолютный — как есть.
      resolveProject: async (projectId) => {
        const project = await deps.storageContext.projects.load(projectId);
        if (!project) return null;
        const memoryProvider = project.memory?.provider ?? null;
        // PROP-154: метка архива — мутации памяти архивного проекта — 409.
        const archivedAt = project.archivedAt;
        if (!project.workspace) {
          return { id: project.id, memoryProvider, ...(archivedAt ? { archivedAt } : {}) };
        }
        const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
        const workspace = isAbsolute(project.workspace)
          ? normalize(project.workspace)
          : resolve(root, project.workspace);
        return { id: project.id, workspace, memoryProvider, ...(archivedAt ? { archivedAt } : {}) };
      },
      // Каталог данных — рабочий каталог для источника `facts` (нет workspace).
      dataDir,
      // Память изменилась — `memory.updated` в инстансный канал: раздел
      // «Память» перечитывает статус/факты/индексы без перезагрузки страницы.
      onMemoryChanged: memoryChangedPublisher(eventBus),
      messages: {
        invalidStatus: (c) => t('errors.validation.invalidMemoryStatus', undefined, c),
        invalidState: (c) => t('errors.validation.invalidMemoryState', undefined, c),
        invalidLimit: (c) => t('errors.validation.invalidMemoryLimit', undefined, c),
        invalidOffset: (c) => t('errors.validation.invalidMemoryOffset', undefined, c),
        factNotFound: (c) => t('errors.notFound.memoryFact', undefined, c),
        unavailable: (c) => t('errors.unavailable.memory', undefined, c),
        invalidBody: (c) => t('errors.validation.invalidMemoryBody', undefined, c),
        invalidSource: (c) => t('errors.validation.invalidMemorySource', undefined, c),
        projectRequired: (c) => t('errors.validation.memoryProjectRequired', undefined, c),
        projectNotFound: (c) => t('errors.notFound.memoryProject', undefined, c),
        workspaceRequired: (c) => t('errors.validation.memoryWorkspaceRequired', undefined, c),
        providerUnavailable: (c) => t('errors.unavailable.memoryProvider', undefined, c),
        indexNotFound: (c) => t('errors.notFound.memoryIndex', undefined, c),
        indexFailed: (c) => t('errors.failed.memoryIndex', undefined, c),
        indexCreated: (c) => t('memory.indexCreated', undefined, c),
        invalidThreshold: (c) => t('errors.validation.invalidMemoryThreshold', undefined, c),
        consolidationFailed: (c) => t('errors.failed.memoryConsolidation', undefined, c),
        consolidated: (c) => t('memory.consolidated', undefined, c),
        invalidGraphDepth: (c) => t('errors.validation.invalidMemoryGraphDepth', undefined, c),
        invalidGraphLimit: (c) => t('errors.validation.invalidMemoryGraphLimit', undefined, c),
        invalidGraphEntity: (c) => t('errors.validation.invalidMemoryGraphEntity', undefined, c),
        graphFailed: (c) => t('errors.failed.memoryGraph', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
      },
    },
  ));

  // ADR-052 (этап I): CRUD service-key инстанса (`synth_svc_…`). Managed RBAC:
  // только ADMIN (ключи дают машинный доступ — управление админское), i18n.
  app.route('/api/v2/service-keys', createServiceKeyRoutes(
    { requireAuth: auth.requireAuth },
    { store: serviceApiKeyStore },
    {
      writeGuard: auth.requirePermission('ADMIN'),
      readGuard: auth.requirePermission('ADMIN'),
      // createdBy: `attachUser` уже положил пользователя в контекст — берём его id.
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id ?? '';
      },
      messages: {
        invalidKey: (c) => t('errors.validation.invalidServiceKey', undefined, c),
        keyNotFound: (c) => t('errors.notFound.serviceKey', undefined, c),
        keyLabelConflict: (c) => t('errors.conflict.serviceKeyLabel', undefined, c),
      },
    },
  ));

  // ADR-052 (этап II): подписки на исходящие webhooks (CRUD + журнал + тест).
  // Managed RBAC: только ADMIN (webhook может утекать данные на произвольный
  // URL), i18n. Мастер-выключатель `webhooks.enabled` → 503 на мутации/тест.
  app.route('/api/v2/webhooks', createWebhookRoutes(
    { requireAuth: auth.requireAuth },
    { store: webhookStore, deliveryStore: webhookDeliveryStore, service: webhookService },
    {
      writeGuard: auth.requirePermission('ADMIN'),
      readGuard: auth.requirePermission('ADMIN'),
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id ?? 'unknown';
      },
      isEnabled: () => webhooksConfig.enabled,
      // Отдельный экземпляр политики (live; граница доверия не смешивается с tools).
      resolvePolicy: () => egressResolver.resolveWebhooks(),
      // Инвариант 27: успешная мутация реестра подписок видна второму клиенту
      // (раздел «Webhooks» перечитывает список без перезагрузки страницы).
      onWebhooksChanged: webhooksChangedPublisher(eventBus),
      messages: {
        invalid: (c) => t('errors.validation.invalidWebhook', undefined, c),
        notFound: (c) => t('errors.notFound.webhook', undefined, c),
        labelConflict: (c) => t('errors.conflict.webhookLabel', undefined, c),
        targetForbidden: (c) => t('errors.validation.webhookTargetForbidden', undefined, c),
        disabled: (c) => t('errors.unavailable.webhooksDisabled', undefined, c),
      },
    },
  ));

  // ADR-091/ADR-092: обслуживание инстанса (backup/restore/doctor/migrate).
  // Managed RBAC: только ADMIN — операции меняют/отдают данные всего инстанса
  // (архивы могут содержать секреты), i18n.
  // ADR-097: при backend=postgres doctor/migrations ходят в БД через read-only
  // пробу (контекст в режиме `skip` — миграции не применяются).
  const maintenanceBackend = resolveStorageBackend(config.synth, process.env);
  const withPostgresContext = maintenanceBackend === 'postgres'
    ? async <T>(fn: (ctx: StorageContext) => Promise<T>): Promise<T> => {
        const ctx = await createStorageContextAsync('postgres', {
          dataDir,
          secretKey: resolveSecretKey(config.synth),
          env: process.env,
          postgres: resolvePostgresConfig(config.synth, process.env),
          postgresPassword: resolvePostgresPassword({ dataDir }, process.env),
          postgresSchemaMode: 'skip',
        });
        try {
          return await fn(ctx);
        } finally {
          await ctx.close?.();
        }
      }
    : undefined;
  app.route('/api/v2/maintenance', createMaintenanceRoutes(
    { requireAuth: auth.requireAuth },
    {
      dataDir,
      secretKey: resolveSecretKey(config.synth),
      env: process.env,
      audit: maintenanceAudit,
      storageBackend: maintenanceBackend,
      // PROP-145 (фаза 5a): проверки vault/SSH-ключей в doctor — через порты
      // хранилища (на деградированном — не передаются: проверки `skipped`).
      ...(deps.storageContext.degraded !== undefined
        ? {}
        : {
            secrets: deps.storageContext.secrets,
            sshKeys: deps.storageContext.sshKeys,
            // ADR-160 Ф7 (S13 п. 5): скан фактов памяти на секреты (`memory-secrets`).
            memoryFacts: deps.storageContext.memoryFacts,
            // ADR-155 п. 9: непарные tool-пары в истории — через порт сессий.
            sessionHistory: createSessionRepositoryHistorySource(deps.storageContext.sessions),
            // ADR-155 п. 9: чистка tool-пар (`POST /tool-pairs/repair`) — тот же
            // менеджер сессий и шина, что у остальных мутаций истории.
            sessionManager,
            eventBus,
          }),
      ...(withPostgresContext
        ? {
            dbHealth: () =>
              withPostgresContext(
                (ctx) => (ctx.health ? ctx.health() : Promise.resolve({ ok: false, error: 'нет health()' })),
              ),
            schemaMigrations: (o?: { dryRun?: boolean }) =>
              withPostgresContext((ctx) =>
                ctx.schemaMigrations ? ctx.schemaMigrations(o) : Promise.reject(new Error('нет schemaMigrations()')),
              ),
          }
        : {}),
    },
    {
      writeGuard: auth.requirePermission('ADMIN'),
      readGuard: auth.requirePermission('ADMIN'),
      maxUploadBytes: config.maxUploadBytes,
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id ?? 'unknown';
      },
      messages: {
        invalidBody: (c) => t('errors.validation.invalidMaintenanceBody', undefined, c),
        confirmRequired: (c) => t('errors.validation.maintenanceConfirmRequired', undefined, c),
        backupNotFound: (c) => t('errors.notFound.backup', undefined, c),
        invalidBackupName: (c) => t('errors.validation.invalidBackupName', undefined, c),
        payloadTooLarge: (c) => t('errors.payloadTooLarge', undefined, c),
        invalidArchive: (c) => t('errors.validation.invalidRestoreArchive', undefined, c),
        schemaTooNew: (c) => t('errors.conflict.schemaTooNew', undefined, c),
        invalidAuditLimit: (c) => t('errors.validation.invalidAuditLimit', undefined, c),
        invalidAuditOp: (c) => t('errors.validation.invalidAuditOp', undefined, c),
        encryptedRestore: (c) => t('errors.validation.encryptedRestoreUnsupported', undefined, c),
        restartUnsupported: (c) => t('errors.unavailable.restartUnsupported', undefined, c),
        toolPairRepairUnavailable: (c) => t('errors.unavailable.toolPairRepairUnavailable', undefined, c),
        invalidToolPairLimit: (c) => t('errors.validation.invalidToolPairLimit', undefined, c),
      },
    },
  ));

  // MCP routes (единый реестр; legacy /servers — адаптеры над ним)
  app.route('/api/v2/mcp', createMcpRoutes(auth, mcpManager, sessionManager, {
    registry: mcpRegistryStore,
    // PROP-154: архив проекта — read-only (проектные записи реестра → 409).
    projectStore,
    // Мутация реестра MCP → `mcp.updated` (инстансный канал): панели MCP
    // перечитывают состав без перезагрузки страницы.
    onMcpChanged: mcpChangedPublisher(eventBus),
    // Смена MCP-скоупа сессии (`PUT /session/:sessionId`) — `session.updated`
    // в канал этой сессии (паритет с тулом `synth_mcp_enable`).
    eventBus,
    // Переподключение сервера (`POST /servers/:name/reconnect`) — снять и
    // заново зарегистрировать MCP-инструменты в общем реестре.
    toolRegistry,
    // Политика резолвится на каждый запрос (live; исключения/режим — из стора).
    getNetworkPolicy: () => egressResolver.resolveMcp(),
    // ADR-105 (Ф3): порт слоя внешних доступов — право привязать доступ
    // к коннектору проверяется на границе (инвариант 16).
    credentials: deps.storageContext.externalCredentials,
    // PROP-145 (шаг 2a): порт секретов — право использовать секрет vault,
    // на который ссылается запись (`auth.kind: 'secret'`), проверяется на границе.
    secrets: deps.storageContext.secrets,
    // PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) — решение по цели
    // `secret` может запретить/потребовать подтверждение поверх базового права.
    ...(deps.secretAuthority ? { authority: deps.secretAuthority } : {}),
    // ADR-105 (Ф3): проектный доступ привязывает участник проекта с правом
    // изменения содержимого (OWNER/EDITOR + LEAD/ADMIN; VIEWER — нет).
    canEditProject: async (c, projectId) => {
      const user = c.get('user') as { id?: string } | undefined;
      if (!user?.id) return false;
      const project = await projectStore.load(projectId);
      return project ? projectAccess.canEditProjectContent(c as never, project, user.id) : false;
    },
    // PROP-146: видимость проектных записей реестра — по праву чтения проекта
    // (владелец/участник/грант/LEAD/ADMIN; VIEWER читает, но не правит).
    canReadProject: async (c, projectId) => {
      const user = c.get('user') as { id?: string } | undefined;
      if (!user?.id) return false;
      const project = await projectStore.load(projectId);
      return project ? projectAccess.canReadProject(c as never, project, user.id) : false;
    },
  }));

  // PROP-145 (шаг 2b): HTTP-контур единого слоя секретов («Секреты»).
  // Managed RBAC: instance-скоуп — ADMIN (чтение ещё LEAD/AUDITOR), проектный —
  // право чтения/редактирования проекта (`VIEWER` читает, но не мутирует).
  // Значение не отдаётся ни одним ответом: наружу идёт `VaultSecretMeta` с
  // необратимой маской; журнал мутаций — `scope:'vault'` без значений.
  app.route('/api/v2/secrets', createSecretsRoutes(auth, {
    secrets: deps.storageContext.secrets,
    projectStore,
    options: {
      // Ссылки из потребителей: реестр MCP, конфиги провайдеров, SSH-ключи,
      // подписки webhooks, системные записи по имени и ссылки сессий
      // (`obfuscationRefs`). Значения секретов не читаются.
      mcpRegistry: mcpRegistryStore,
      sshKeys: deps.storageContext.sshKeys,
      webhooks: deps.storageContext.webhooks,
      providers: providerStore,
      sessions: sessionManager,
      securityAudit,
      // Каталог данных и эффективный ключ — ротация мастер-ключа и `status`.
      dataDir,
      secretKey: resolveSecretKey(config.synth),
      env: process.env,
      // PROP-145: storage-aware ротация — через порты слоя хранения (vault,
      // SSH-ключи, внешние доступы, подписки webhooks). Раньше в postgres-контуре
      // роут отвечал 409: файловый путь перезаписал бы `master.key`, оставив
      // записи в БД под старым ключом.
      storage: deps.storageContext,
      // ADR-153 §5: переименование записи распространяется на историю сессий —
      // тот же шов (`security/secret-rename.ts`), что у тула `synth_secret_update`.
      secretRename: createSecretRenameService({
        sessions: sessionManager,
        eventBus,
        ...(securityAudit ? { audit: securityAudit } : {}),
      }),
      // ADR-151/PROP-145: слой секретов изменился (`secrets.updated`, инстансный
      // канал) — панель «Секреты» перечитывает списки без перезагрузки страницы.
      // В payload события — только вид мутации (`{ action }`), без адресации.
      onSecretsChanged: secretsChangedPublisher(eventBus),
    },
  }));

  // ADR-105 (Ф4): HTTP-контур слоя внешних доступов. Managed RBAC:
  // чтение — свои доступы (владелец/участник проекта), `ADMIN`/`LEAD` — все;
  // мутации — владелец доступа (инстансные — `ADMIN`/`LEAD`); право
  // распоряжения доступом проверяется на границе (инвариант 16).
  app.route('/api/v2/oauth', createOAuthRoutes(
    { requireAuth: auth.requireAuth },
    {
      credentials: deps.storageContext.externalCredentials,
      service: deps.oauthCredentialService,
      providers: deps.oauthProviders,
      // ADR-105 (Ф4): журнал операций со слоем доступов (привязка к коннектору).
      audit: deps.storageContext.credentialAudit,
      ownerKind: 'user',
      // Выдача/отзыв/refresh/привязка доступа — `credentials.updated` в инстансный
      // канал шины: раздел «Внешние доступы» перечитывает список без
      // перезагрузки страницы (токенов в payload нет).
      onCredentialsChanged: credentialsChangedPublisher(eventBus),
      resolveActor: (c) => {
        const user = c.get('user') as { id?: string; roles?: string[] } | undefined;
        return { userId: user?.id ?? '', roles: user?.roles ?? [] };
      },
      canReadProject: async (c, projectId) => {
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        return project ? projectAccess.canReadProject(c, project, user.id) : false;
      },
      canEditProject: async (c, projectId) => {
        const user = await auth.getCurrentUser(c);
        if (!user) return false;
        const project = await projectStore.load(projectId);
        return project ? projectAccess.canEditProjectContent(c, project, user.id) : false;
      },
      bindConnector: async ({ connectorId, credentialId, actor, c }) => {
        await bindCredentialToConnector({
          registry: deps.mcpRegistryStore,
          connectorId,
          credentialId,
          // Запись реестра меняет автор записи или `ADMIN` (как в `mcp-registry`).
          canModify: (entry) => {
            const user = c.get('user') as { id?: string } | undefined;
            if (auth.isAdmin(c)) return true;
            if (entry.author?.userId && user?.id && entry.author.userId === user.id) return true;
            return actor.roles.includes('ADMIN') || actor.roles.includes('LEAD');
          },
        });
        // Реестр — источник истины для конфигурации серверов (ADR-071 §2.5):
        // без синхронизации менеджер остался бы со старым конфигом (без `auth`).
        await syncMcpManagerFromRegistry(mcpManager, deps.mcpRegistryStore);
      },
    },
  ));

  // Скиллы (ADR-126 §9): core-фабрика + RBAC ADMIN на запись.
  // ADR-052: проекция `allowedProjects` — до RBAC и до чтения скиллов/проекта:
  // скилл — инструкция, которую агент загружает в контекст следующего хода
  // (instance-реестр для ограниченного ключа — fail-closed).
  app.route('/api/v2/skills', createSkillRoutes(auth as unknown as CoreAuthKit, {
    skillService,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      return isAbsolute(project.workspace)
        ? normalize(project.workspace)
        : resolve(config.workspacesRoot, project.workspace);
    },
  }, {
    writeGuard: requireAdminOrScope('addons:install'),
    // Мутация реестра скиллов → `skills.updated` (инстансный канал).
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-126 §4: сниппеты (`#`) — core-фабрика. Права: инстанс-уровень —
  // ADMIN (`writeGuard`), user-уровень — только свой, проектный — право
  // изменения содержимого проекта (`OWNER`/`EDITOR`, инвариант 21).
  app.route('/api/v2/snippets', createSnippetRoutes(auth as unknown as CoreAuthKit, {
    snippetService,
    projectStore,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      return isAbsolute(project.workspace)
        ? normalize(project.workspace)
        : resolve(config.workspacesRoot, project.workspace);
    },
  }, {
    writeGuard: auth.requireAdmin,
    resolveUserId: async (c) => (await auth.getCurrentUser(c as never))?.id ?? '',
    canReadProject: (c, project, userId) => projectAccess.canReadProject(c as never, project, userId),
    canEditProject: (c, project, userId) => projectAccess.canEditProjectContent(c as never, project, userId),
    onSnippetsChanged: snippetsChangedPublisher(eventBus),
  }));

  // ADR-126 §1/§14: команды и bundles (mirror core, мутации — ADMIN); скиллов в каталоге нет.
  app.route('/api/v2/commands', createCommandRoutes(auth as unknown as CoreAuthKit, {
    commandService,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      return isAbsolute(project.workspace)
        ? normalize(project.workspace)
        : resolve(config.workspacesRoot, project.workspace);
    },
  }));
  app.route('/api/v2/skill-bundles', createSkillBundleRoutes(auth as unknown as CoreAuthKit, {
    bundleStore,
    validateSkills: async (names) => {
      const missing: string[] = [];
      for (const name of names) {
        if (!(await skillService.get(name))) missing.push(name);
      }
      return missing;
    },
  }, {
    writeGuard: auth.requireAdmin,
    // Бандлы — часть реестра скиллов для клиента: тот же `skills.updated`.
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-126 §11: scope-API скиллов. Доступ к сессии — та же семантика, что у
  // `createSessionRoutes` (единая точка истины на ресурс сессии): владелец|ADMIN
  // (`canAccess`), участник проекта (`resolveCanAccessExtra`), сквозной обзор
  // ADMIN/LEAD (`resolveElevated`); проект — owner/LEAD/ADMIN.
  const resolveSkillWorkspace = async (projectId: string): Promise<string | undefined> => {
    const project = await projectStore.load(projectId);
    if (!project?.workspace) return undefined;
    return isAbsolute(project.workspace)
      ? normalize(project.workspace)
      : resolve(config.workspacesRoot, project.workspace);
  };
  app.route('/api/v2/sessions', createSessionSkillScopeRoutes(auth as unknown as CoreAuthKit, {
    sessionManager, skillService, settingsStore, projectStore,
    permissionConfig: config.synth.permission,
    resolveProjectWorkspace: resolveSkillWorkspace,
    // ADR-126 §10: capability-гейт сессии — по capabilities её агента
    // (legacy-роль резолвится алиасом, как в рантайме оркестратора).
    resolveAgentCapabilities: (role) => {
      const resolved = role ? (resolveAgentRoleAlias(role) ?? role) : undefined;
      return resolved ? agentRegistry.get(resolved)?.capabilities : undefined;
    },
  }, {
    writeGuard: auth.requireAuth,
    resolveUserId: async (c) => (await auth.getCurrentUser(c as never))?.id ?? '',
    canAccess: (session, c, userId) =>
      (session.ownerId ?? session.userId) === userId
      || auth.isAdmin(c as never),
    resolveElevated: (c) =>
      auth.isAdmin(c as never) || auth.hasRole(c as never, 'LEAD'),
    // read/write по роли в проекте (та же модель `createProjectAccess`, что и в
    // session/message/queue-фабриках): GET — owner/любой участник, PUT — owner/EDITOR.
    resolveCanAccessExtra: (() => {
      const { canReadProject, canEditProjectContent } = createProjectAccess(auth);
      return async (session, c, userId, access) => {
        if (!session.projectId) return false;
        const project = await projectStore.load(session.projectId);
        if (!project) return false;
        const ctx = c as Parameters<typeof auth.isAdmin>[0];
        return access === 'read'
          ? canReadProject(ctx, project, userId)
          : canEditProjectContent(ctx, project, userId);
      };
    })(),
    // Смена скоупа скиллов сессии → `session.updated` в канал этой сессии
    // (паритет с `PUT /mcp/session/:sessionId`) + инстансное `skills.updated`.
    eventBus,
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));
  app.route('/api/v2/projects', createProjectSkillScopeRoutes(auth as unknown as CoreAuthKit, {
    sessionManager, skillService, settingsStore, projectStore,
    permissionConfig: config.synth.permission,
    resolveProjectWorkspace: resolveSkillWorkspace,
  }, {
    // ADR-126 §11: проектным уровнем управляют owner/LEAD/ADMIN — как в
    // project-MCP (`canManageProjectMcp`), поэтому writeGuard не requireAdmin;
    // владение проверяет canAccessProject (403 не-членам, 404 — нет проекта).
    writeGuard: auth.requireAuth,
    resolveUserId: async (c) => (await auth.getCurrentUser(c as never))?.id ?? '',
    canAccessProject: (project, c, userId) =>
      auth.isAdmin(c as never)
      || auth.hasRole(c as never, 'LEAD')
      || project.ownerId === userId
      || project.members?.[userId] === ProjectRole.OWNER,
    // ADR-162: проектный скоуп изменился → одна публикация `project.updated`
    // в канал проекта + инстансное `skills.updated` со `scope: 'project'`.
    onProjectChanged: async (projectId: string) => {
      publishProjectChanged(eventBus, projectId, 'updated');
    },
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));
  app.route('/api/v2/settings', createSkillSettingsRoutes(auth as unknown as CoreAuthKit, {
    settingsStore,
    trustedProjectDirsDefaults: config.synth.skills.trustedProjectDirs ?? [],
  }, {
    writeGuard: auth.requireAdmin,
    onSkillsDisabledChange: (disabled) => orchestrator.setSkillsDisabled(disabled),
    // Instance-wide гейты/политика скиллов изменились → `skills.updated`.
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-089: идентичности текущего пользователя (`GET/DELETE /api/v2/me/identities`).
  // RBAC: аутентифицированный пользователь (только свои); линковка — claim-flow
  // (`POST /api/v2/me/identities/claim`).
  // Резолвим **id профиля** по `username` аутентифицированного пользователя
  // (OIDC `sub` — не id профиля: профили хранятся под сгенерированным id).
  // Не передаём `roles` — чтобы не перезаписывать роли существующего профиля.
  app.route('/api/v2/me', createIdentityRoutes(auth as unknown as CoreAuthKit, profilesStore, {
    resolveProfileId: async (c) => {
      const u = await auth.getCurrentUser(c as never);
      if (!u) return '';
      const profile = (await profilesStore.getProfileByUsername(u.username))
        ?? (await profilesStore.getOrCreateProfile({ username: u.username, email: u.email }));
      return profile.id;
    },
    claimStore: identityClaimStore,
    // ADR-089 (claim-flow): анти-брутфорс одноразового кода (6 символов, TTL 10 мин) —
    // per-user fixed window 60 c (ключ — Authorization-токен, не IP).
    rateLimitGuard: createRateLimiter(
      10,
      60_000,
      (c) => t('errors.rateLimited.identityClaim', undefined, c),
    ),
    messages: {
      identityNotFound: (c) => t('errors.notFound.identity', undefined, c),
      claimNotFound: (c) => t('errors.notFound.identityClaim', undefined, c),
      claimConflict: (c) => t('errors.conflict.identityClaim', undefined, c),
      claimCodeRequired: (c) => t('errors.validation.claimCodeRequired', undefined, c),
      unauthorized: (c) => t('auth.unauthorized', undefined, c),
    },
    // Инвариант 27: идентичности изменились (`identities.updated`, инстансный
    // канал) — панель профиля перечитывает список без перезагрузки страницы.
    onIdentitiesChanged: identitiesChangedPublisher(eventBus),
  }));

  // LLM Gateway audit routes (ADR-036) — GET только ADMIN/AUDITOR, POST /revealed — все авторизованные.
  // Одна core-фабрика на весь префикс `/api/v2/audit`: голый аудит Gateway (`/`),
  // `POST /revealed`, журнал безопасности (`/security`) и журнал egress (`/egress`).
  app.route('/api/v2/audit', createAuditRoutes(auth as unknown as CoreAuthKit, {
    securityAudit,
    egressRequests,
    // PROP-136 (слайс 136a): журнал исполнений команд (`/audit/commands`).
    commandAudit: commandAuditLog,
    gatewayAudit: {
      auditLogPath: gatewayAuditLogger.logPath,
      sessionExists: async (sessionId: string) =>
        (await sessionManager.getSessionMeta(sessionId)) !== null,
      logger: gatewayAuditLogger,
    },
  }, {
    readGuard: auth.requirePermission('ADMIN', 'AUDITOR'),
    gatewayReadGuard: auth.requirePermission('ADMIN', 'AUDITOR'),
    revealedGuard: auth.requireAuth,
    // Retention-очистка журнала исполнений — только ADMIN (изменяет данные журнала).
    commandsAdminGuard: auth.requireAdmin,
  }));

  // Логи сервисов (core/ui/backend) + полный лог запросов/ответов LLM — чтение, только ADMIN/AUDITOR
  app.route('/api/v2/logs', createLogsRoutes(auth, {
    logDir: resolveLogDir(),
    payloadLogPath: gatewayPayloadLogPath,
  }, {
    readGuard: auth.requirePermission('ADMIN', 'AUDITOR'),
  }));

  // LLM Gateway patterns routes (ADR-036) — управление regex-паттернами детекции секретов, только ADMIN
  app.route('/api/v2/gateway', createGatewayPatternsRoutes(auth, patternStore, {
    adminGuard: auth.requireAdmin,
  }));

  // LLM Proxy (гибридный режим, Часть 5) — OpenAI-совместимый POST /api/v2/llm/chat/completions.
  // Локальный core гоняет LLM-запросы централизованно через LLM Gateway (ADR-036):
  // обфускация/блокировка секретов, rate limit, аудит, полный payload-лог.
  app.route('/api/v2/llm', createLlmRoutes(auth, {
    providerLoader,
    modelLoader,
    // mergeLlmGatewayConfig может вернуть undefined, если ни base, ни runtime не заданы —
    // но schema с default({}) гарантирует base, поэтому подставляем его.
    gatewayConfig: gatewayConfig ?? config.synth.llmGateway,
    gatewayAuditLogger,
    gatewayRateLimiter: new RateLimiter(
      (gatewayConfig ?? config.synth.llmGateway).rateLimit.userPerMinute,
      (gatewayConfig ?? config.synth.llmGateway).rateLimit.providerPerMinute,
    ),
    gatewayPayloadLogPath,
    patternStore,
    rateLimiter: createRateLimiter(120, 60_000),
    // ADR-094: LLM-прокси учитывается в метриках (undefined — выключено).
    metrics,
  }));

  // Settings routes (runtime-настройки для UI: workspace + mcp; переиспользуем core-реализацию)
  app.route('/api/v2/settings', createSettingsRoutes(auth as unknown as CoreAuthKit, {
    settingsStore,
    fallbackWorkspace: defaultWorkingDir,
    // ADR-075: managed-развёртывание — политика вне `workspacesRoot` всегда `deny`
    // (enforcement — в `routes/projects.ts`); строго read-only: GET отдаёт
    // fallback + readOnly, PUT/DELETE → 403 WORKSPACE_POLICY_READ_ONLY.
    fallbackWorkspaceOutsideRootPolicy: 'deny',
    workspacePolicyReadOnly: true,
    // Агент по умолчанию при первом развёртывании (config.yaml не задаёт — DEFAULT_AGENT_ID).
    fallbackDefaultAgent: DEFAULT_AGENT_ID,
    // Модель по умолчанию: fallback из config (только если заданы оба поля);
    // runtime-пара приоритетнее. Валидация — провайдер в каталоге + модель `provider/model`.
    fallbackDefaultModel: backendConfigDefaultModel(),
    // Смена дефолтной пары (`PUT`/`DELETE /settings/default-model`) — мутация
    // каталога: `models.updated` с `action: 'default'` (бейдж `isDefault` и
    // селект модели в другом клиенте перечитывают каталог).
    onDefaultModelChange: (pair) => modelsChangedPublisher(eventBus)(
      pair ? { action: 'default', provider: pair.provider, modelId: pair.model } : { action: 'default' },
    ),
    // ADR-135: сохранение/сброс runtime-каталога профилей исполнения —
    // `execution.updated` (инстансный канал): селекторы профиля (агент/проект/
    // сессия) и раздел «Исполнение» перечитывают каталог без перезагрузки.
    onExecutionChanged: executionChangedPublisher(eventBus),
    // Политики MCP (`tools-policy`/`mcp-policy`/`mcp-network-policy`/
    // `tools-disabled`) меняют **эффективный** MCP-скоуп — `mcp.updated` с
    // `action: 'policy'`: панели MCP, «Отключённые инструменты» и статистика
    // перечитывают значения без перезагрузки страницы.
    onMcpPolicyChanged: mcpChangedPublisher(eventBus),
    validateDefaultModel: async (pair) => {
      const provider = await providerStore.load(pair.provider);
      if (!provider) return `провайдер "${pair.provider}" не найден`;
      const model = await modelStore.load(`${pair.provider}/${pair.model}`);
      if (!model) return `модель "${pair.provider}/${pair.model}" не найдена`;
      return true;
    },
    // ADR-072 Ф2: дефолты из config.yaml (без runtime) — для GET/DELETE-сброса к умолчанию.
    fallbackLlmGateway: {
      enabled: config.synth.llmGateway.enabled,
      inputMode: config.synth.llmGateway.inputMode,
      logPayloads: config.synth.llmGateway.logPayloads,
      rateLimit: {
        userPerMinute: config.synth.llmGateway.rateLimit?.userPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.userPerMinute,
        providerPerMinute: config.synth.llmGateway.rateLimit?.providerPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.providerPerMinute,
      },
    },
    fallbackSecurity: {
      protectedPaths: { enabled: config.synth.security.protectedPaths?.enabled ?? true },
      // ADR-029: askTimeoutMs живёт в permission-секции конфига (не в security).
      askTimeoutMs: config.synth.permission?.askTimeoutMs,
    },
    // ADR-023: база `security.promptInjection` (config.yaml) — GET/DELETE и env-резолвер.
    fallbackPromptInjection: config.synth.security.promptInjection,
    // ADR-036: live-применение тумблера LLM Gateway из UI — без рестарта сервера.
    onLlmGatewayChange: async (runtime) => {
      const merged = mergeLlmGatewayConfig(config.synth.llmGateway, runtime);
      orchestrator.setGatewayConfig(merged);
    },
    // live-применение тумблера защищённых путей из UI — без рестарта сервера.
    onSecurityChange: async (runtime) => {
      const merged = mergeSecurityConfig(config.synth.security, runtime);
      if (merged) {
        // ADR-023: env `SYNTH_SECURITY_PROMPT_INJECTION_*` перекрывает runtime/config.
        merged.promptInjection = resolvePromptInjection(
          config.synth.security.promptInjection,
          runtime.promptInjection,
        ).config;
      }
      orchestrator.setSecurityConfig(merged);
    },
    // ADR-071 §2.3: live-применение политики встроенных инструментов из админки.
    fallbackToolsPolicy: config.synth.tools.policy,
    onToolsPolicyChange: async (policy) => {
      orchestrator.setToolsPolicy(policy);
    },
    // Режим предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`):
    // дефолты config.yaml + live-применение runtime-настройки из админки.
    fallbackToolsMode: config.synth.tools.mode,
    fallbackToolsModeThreshold: config.synth.tools.modeThreshold,
    fallbackToolsMaxLoaded: config.synth.tools.maxLoaded,
    onToolsModeChange: async (settings) => {
      orchestrator.setToolsMode(settings.toolsMode);
      orchestrator.setToolsModeThreshold(settings.modeThreshold);
      orchestrator.setToolsMaxLoaded(settings.maxLoaded);
    },
    // ADR-071 §2.3: live-применение политики MCP-инструментов из админки.
    fallbackMcpPolicy: config.synth.mcp.policy,
    onMcpPolicyChange: async (policy) => {
      orchestrator.setMcpPolicy(policy);
    },
    // ADR-071 §2.6: live-применение instance-wide отключения инструментов.
    fallbackToolsDisabled: config.synth.tools.disabled,
    onToolsDisabledChange: async (disabled) => {
      orchestrator.setToolsDisabled(disabled);
    },
    knownTools: () => toolRegistry.list().map((tool) => ({
      name: tool.name,
      capabilities: [...tool.capabilities],
    })),
    // ADR-071 §2.3.1: live-применение политики сетевого доступа MCP из админки.
    fallbackMcpNetworkPolicy: config.synth.mcp.networkPolicy,
    // ADR-071 §2.3.1: колбэк не нужен — `McpManager` резолвит политику из стора
    // при каждом connect/probe (live, без стартового снимка).
    // Egress: дефолты config.yaml для GET/DELETE-сброса + аудит изменений.
    fallbackEgressTools: config.synth.egress.tools,
    fallbackEgressWebhooks: config.synth.egress.webhooks,
    // ADR-099: прокси — config-уровень, runtime-override и файл пароля.
    fallbackProxy: config.synth.proxy,
    // ADR-135: runtime-каталог профилей исполнения — config-уровень (база) и
    // секция, с которой работает процесс (`restartRequired`).
    fallbackExecution: deps.fallbackExecutionConfig,
    getRunningExecution: () => deps.executionConfig,
    // ADR-099: TLS/CA — config-уровень (read-only в UI; runtime — bootstrap).
    fallbackTls: config.synth.security?.tls,
    dataDir,
    // PROP-145 (фаза 5c): пароли прокси — в vault (источник истины),
    // файл `secrets/proxy-password` остаётся материализацией для старта прокси.
    secrets: deps.storageContext.secrets,
    env: process.env,
    securityAudit,
    resolveActor: (c) => {
      const user = c.get('user') as { id?: unknown } | undefined;
      return typeof user?.id === 'string' && user.id ? user.id : 'unknown';
    },
    // ADR-089: дефолт config.yaml для GET/DELETE-сброса раздела «События».
    fallbackEvents: config.synth.events,
    // ADR-089: live-применение runtime-настроек «События» — Router/funnel/pruner.
    onEventsChange: (effective) => {
      live.setEvents(effective);
    },
    // ADR-084: дефолт config.yaml для GET/DELETE-сброса decision-слоя.
    fallbackDecision: config.synth.decision,
    // ADR-084: live-применение runtime-настроек decision-слоя — микро-каскад и
    // роутер читают конфиг геттером оркестратора; события — через `live.setEvents`.
    onDecisionChange: (effective) => {
      live.setDecision(effective);
    },
    protectedPathsStore,
  }, {
    // Instance-wide настройки (ADR-072): все мутации `/api/v2/settings/*`
    // (workspace, mcp, llm-gateway, security, tools-policy, mcp-policy,
    // mcp-network-policy, default-agent, workspace-policy, tools-disabled,
    // protected-paths, events, decision) — только ADMIN (managed RBAC).
    // События/decision наследуют тот же guard (если не заданы отдельно).
    settingsWriteGuard: auth.requirePermission('ADMIN'),
  }));

  // ADR-133: обновления (`/api/v2/updates`) — проверка по каналам и SSE-установка.
  // Managed RBAC: проверка и применение — только ADMIN (как обслуживание инстанса).
  // Admission-гейт внутри роута: в managed/Docker/K8s self-update → 409
  // `UPDATE_UNSUPPORTED` (обновление выполняется образом/выпуском).
  app.route('/api/v2/updates', createUpdateRoutes(auth, dataDir, {
    updates: config.synth.updates,
    audit: maintenanceAudit,
    // ADR-099: дочерний npm получает доверие CA и прокси-маршрут инстанса.
    npmEnvironment: resolveNpmInstallEnvironment,
  }, {
    readGuard: auth.requirePermission('ADMIN'),
    writeGuard: auth.requirePermission('ADMIN'),
  }));

  // PROP-135 Ф6b-1: профили и пулы исполнения (`/api/v2/execution/*`).
  // Managed RBAC: каталог профилей — любой аутентифицированный (владелец проекта
  // выбирает профиль в настройках, роль у него может быть USER); список пулов —
  // ADMIN|LEAD (обзор инстанса); `drain`/`release` — только ADMIN (управление
  // ресурсами provisioner'а). Адреса и токены пулов наружу не отдаются (инвариант 13).
  app.route('/api/v2/execution', createExecutionRoutes(
    { requireAuth: auth.requireAuth },
    {
      ...(deps.executionConfig ? { executionConfig: deps.executionConfig } : {}),
      executionRouter: deps.executionRouter,
    },
    {
      profilesReadGuard: auth.requireAuth,
      poolsReadGuard: auth.requirePermission('ADMIN', 'LEAD'),
      writeGuard: auth.requirePermission('ADMIN'),
      // Мутация пула (`drain`/`release`) → `execution.updated` (инстансный канал):
      // раздел «Исполнение» перечитывает пулы без перезагрузки страницы.
      onExecutionChanged: executionChangedPublisher(eventBus),
      messages: {
        invalidKey: (c) => t('errors.validation.executionPoolKey', undefined, c),
        providerUnavailable: (c) => t('errors.unavailable.executionProvider', undefined, c),
        poolNotFound: (c, key) => `${t('errors.notFound.executionPool', undefined, c)} (${key})`,
      },
    },
  ));

  // ADR-133: админ-раздел «Обновления» — runtime-тумблер автопроверки.
  // Managed RBAC: чтение и запись — только ADMIN.
  app.route('/api/v2/settings', createUpdatesSettingsRoutes(
    { requireAuth: auth.requireAuth },
    { settingsStore, dataDir, config: config.synth.updates, env: process.env },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // ADR-094: админ-раздел «Наблюдаемость» — runtime `metrics.enabled` (рестарт),
  // live-статус и bearer-токен `/metrics` (write-only, применяется сразу).
  // Managed RBAC: чтение и мутации — только ADMIN.
  app.route('/api/v2/settings', createMetricsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      dataDir,
      // PROP-145 (фаза 5c): токен `/metrics` — в vault (источник истины),
      // файл остаётся материализацией для синхронного чтения.
      secrets: deps.storageContext.secrets,
      configEnabled: config.synth.metrics.enabled,
      runningEnabled: ctx.metrics.runningEnabled,
      getRegistry: ctx.metrics.getRegistry,
      getReadiness: ctx.metrics.getReadiness,
      getStorageBackend: () => ctx.metrics.storageBackend,
      getUptimeSec: ctx.metrics.getUptimeSec,
      version: SYNTH_VERSION,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // PROP-132 (Ф3в): настройки терминалов — мастер-выключатель, восстановление
  // из снимков и параметры выполнения (`idleMinutes`/`maxPerProject`/
  // `maxPerInstance`/`shell`/`auditInput`). Применяются **сразу**
  // (`setEnabled`/`setAutoRestore`/`setLimits`/`setDefaultShell`/
  // `setAuditInput` — рестарт не нужен).
  // Managed RBAC: чтение и мутации — только ADMIN.
  app.route('/api/v2/settings', createTerminalSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      ...(config.synth.terminal ? { config: config.synth.terminal } : {}),
      terminalService: deps.terminalService,
      env: process.env,
    },
    {
      readGuard: auth.requirePermission('ADMIN'),
      writeGuard: auth.requirePermission('ADMIN'),
    },
  ));

  // Журналы безопасности (аудит политик + egress) и голый аудит LLM Gateway
  // смонтированы **одной** core-фабрикой выше (префикс `/api/v2/audit`).

  // ADR-102 (волна 1): отчёты аналитики — только чтение, данных без локализации.
  // Managed RBAC (§7): ADMIN/LEAD — сквозной обзор; AUDITOR — чтение всех отчётов;
  // обычный USER — принудительный фильтр оси `user` по себе (+ 403 на `decision`/`summary`).
  app.route('/api/v2/analytics', createAnalyticsRoutes(
    { requireAuth: auth.requireAuth },
    { service: new AnalyticsService({ repo: analyticsRollups }) },
    {
      resolveElevated: (c) => auth.isAdmin(c as never) || auth.hasRole(c as never, 'LEAD'),
      resolveAuditor: (c) => auth.hasRole(c as never, 'AUDITOR'),
      // `attachUser` уже положил пользователя в контекст — берём его id.
      resolveUserId: (c) => {
        const user = c.get('user') as { id?: string } | undefined;
        return user?.id ?? '';
      },
      messages: {
        invalidPeriod: (c) => t('errors.validation.invalidAnalyticsPeriod', undefined, c),
        invalidRange: (c) => t('errors.validation.invalidAnalyticsRange', undefined, c),
        invalidGroupBy: (c) => t('errors.validation.invalidAnalyticsGroupBy', undefined, c),
        invalidOption: (c) => t('errors.validation.invalidAnalyticsOption', undefined, c),
        forbidden: (c) => t('errors.forbidden.analytics', undefined, c),
      },
    },
  ));

  // Словари классификации: чтение — все авторизованные, запись/сброс — ADMIN
  // (тот же guard, что у users.ts). Реализация общая с core; порт — из контекста хранения.
  app.route('/api/v2/dictionaries', createDictionaryRoutes(
    auth,
    dictionaries,
    {
      writeGuard: auth.requireAdmin,
      // Инвариант 27: записанный/сброшенный словарь виден второму клиенту.
      onDictionariesChanged: dictionariesChangedPublisher(eventBus),
    },
  ));

  // ADR-069 §9.3: прозрачность проектных инструкций — core-фабрика (резолвер не
  // дублируется). RBAC: сессия — владелец|ADMIN (canAccess, как в session-роутах);
  // проект — owner/LEAD/ADMIN (canAccessProject, как в project-скиллах).
  const instructionsInfoResolver = createInstructionsInfoResolver(
    new ProjectInstructionsResolver({
      config: config.synth.instructions,
      dictionaryStore: dictionaries,
      dataDir,
      trustedProjectDirs: deps.skillsTrustedProjectDirs,
      // ADR-069 R3: авто-trust workspace внутри workspacesRoot (managed-каталоги).
      workspacesRoot: config.workspacesRoot,
      // ADR-077: `git rev-parse` — через порт исполнения (тот же, что у тулов).
      execution: deps.executionPort,
    }),
    config.synth.instructions,
  );
  app.route('/api/v2/context', createCoreContextRoutes(auth as unknown as CoreAuthKit, {
    resolveInstructions: instructionsInfoResolver,
    sessionManager,
    projectStore,
    resolveProjectWorkspace: resolveSkillWorkspace,
    resolveContextWindow: (session) => {
      const model = session?.settings.model;
      return model ? modelWindowLoader(model) || undefined : undefined;
    },
    resolveUserId: async (c) => (await auth.getCurrentUser(c as never))?.id ?? '',
    canAccess: (session, c, userId) =>
      (session.ownerId ?? session.userId) === userId
      || auth.isAdmin(c as never),
    canAccessProject: (project, c, userId) =>
      auth.isAdmin(c as never)
      || auth.hasRole(c as never, 'LEAD')
      || project.ownerId === userId
      || project.members?.[userId] === ProjectRole.OWNER,
  }));

  // ADR-118 §8: возможности инстанса (`GET /api/v2/meta`) — **без
  // аутентификации** (как `GET /health`): публичная информация о протоколе,
  // по ней клиент сверяет модель сообщений (fail-closed гейт транспорта).
  app.route(
    '/api/v2',
    createMetaRoutes({
      getAttachments: () => deps.attachmentsSettings.getConfig(),
      // PROP-125: сервер гибрида умеет удалённый MCP (`/api/v2/mcp/remote/*`
      // и relay) — клиент читает признак из `/api/v2/meta`.
      // `users: true` — маршрут `/api/v2/users*` (управление пользователями)
      // смонтирован в backend (`src/routes/users.ts`), поэтому контур есть
      // всегда; в core standalone его нет, а в core в гибриде он есть лишь
      // пока подключён удалённый backend (там — прокси).
      getFeatures: () => ({ remoteMcp: true, users: true }),
    }),
  );

  // Глобальный SSE-хаб для всех сессий пользователя (ADR-052: `events:watch`).
  registerEventsSse(app, { auth, eventHub, scopeGuard });

  // Admin routes (кроме graceful shutdown — он живёт в main.ts, т.к. требует server)
  app.route('/api/v2/admin/debug', createDebugRoutes(auth, {
    adminGuard: auth.requireAdmin,
    messages: {
      groupsRequired: (c) => t('errors.validation.groupsRequired', undefined, c),
      generic: (c) => t('errors.generic', undefined, c),
    },
  }));
}
