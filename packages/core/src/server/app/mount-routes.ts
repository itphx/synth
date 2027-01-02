// Монтирование HTTP-роутов API v2 standalone-core.
// Порядок `app.route`/`app.get` сохраняется 1:1 — он определяет приоритеты
// маршрутов (в т.ч. относительно прокси-middleware в `app.ts`).
// Вынесено из `server/app.ts` (ADR-095, шаг 4a) — «вынос по швам», без изменения поведения.
import { join, isAbsolute, normalize, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { SecurityConfig, WorkspaceOutsideRootPolicy, ProviderConfig, ModelConfig, AttachmentsConfig } from '@itphx/synth-shared';
import { DEFAULT_LLM_GATEWAY_RATE_LIMIT, SYNTH_VERSION } from '@itphx/synth-shared';
import { resolvePromptInjection } from '@itphx/synth-shared/config';
import {
  KeyRateLimiter, DEFAULT_AGENT_ID,
  resolveAgentRoleAlias,
  createSessionRoutes, createProjectRoutes,
  executionProfileCatalog,
  browserProfileCatalog,
  type ExecutionProfileCatalog,
  createProjectPlanRoutes, createProjectLogRoutes,
  // Переопределение лимитов проектных инструкций (`/projects/:id/instructions`).
  createProjectInstructionsRoutes,
  createProviderRoutes, createModelRoutes, createModelGroupRoutes, createAgentRoutes, createFsRoutes,
  createFsSearchRoutes, createSessionFsScope, createSessionAccessPredicate,
  createGitRoutes, createSshKeyRoutes, createAgentSshKeyRoutes,
  createQueueRoutes, createMessageRoutes, createSettingsRoutes,
  createDictionaryRoutes, createMcpRoutes, createMcpRegistryRoutes, createEventRoutes, createSchedulerRoutes,
  // PROP-141 (этап 5, B-2): HTTP-контур таймеров и будильников.
  createTimerRoutes,
  createOAuthRoutes, bindCredentialToConnector,
  // PROP-145 (шаг 2b): HTTP-контур единого слоя секретов («Секреты»).
  createSecretsRoutes,
  // ADR-153 §5: переименование секрета распространяется на историю сессий.
  createSecretRenameService,
  createAuditRoutes,
  createServiceKeyRoutes, createWebhookRoutes, createSkillRoutes, createCommandRoutes,
  createSnippetRoutes,
  createSkillBundleRoutes, createSessionSkillScopeRoutes, createProjectSkillScopeRoutes,
  createSkillSettingsRoutes, createIdentityRoutes, createContextRoutes,
  // PROP-154 (Ф2): HTTP-контур per-user настроек UI (`/api/v2/user-settings`).
  createUserSettingsRoutes,
  // ADR-036/ADR-095: логи сервисов, аудит LLM Gateway, regex-паттерны,
  // файлы контекста и конфигурация групп логирования — общие core-фабрики.
  createLogsRoutes, resolveLogDir,
  createGatewayPatternsRoutes, createContextFileRoutes, createDebugRoutes,
  createMaintenanceRoutes, createProjectPortableRoutes,
  createAnalyticsRoutes, AnalyticsService,
  createStorageContextAsync,
  createMetricsSettingsRoutes,
  createAttachmentsSettingsRoutes, createModalityModelLookup,
  createContextWindowSettingsRoutes,
  createAgentsLimitsSettingsRoutes,
  createRequestLimitsSettingsRoutes,
  // ADR-157: бюджеты (лимиты по стоимости/токенам) — `/settings/budgets*`.
  createBudgetSettingsRoutes,
  // Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`) — runtime-настройка.
  createAuthSessionSettingsRoutes,
  createUpdatesSettingsRoutes,
  createTerminalSettingsRoutes,
  createContextDefaultsSettingsRoutes,
  createStickyNotesSettingsRoutes,
  createInstructionsSettingsRoutes,
  createSshSettingsRoutes,
  createBackgroundSettingsRoutes,
  createRecoverySettingsRoutes,
  createAuditSettingsRoutes,
  createPermissionSettingsRoutes,
  createStagingAttachmentRoutes, AttachmentService,
  createPacksRoutes, mountAddonUiRoutes, createPipelinesRoutes,
  createPipelineProjectRoutes,
  createProcessRoutes,
  toBlockingRunDto,
  // PROP-132 (Ф3б): HTTP-контур интерактивных терминалов + сборка сервиса терминалов.
  createTerminalRoutes,
  // PROP-135 Ф6b-1: профили и пулы исполнения — admin-API (`/api/v2/execution/*`).
  createExecutionRoutes,
  createPluginsRoutes, createPluginSettingsRoutes,
  createMemoryRoutes,
  createMetaRoutes,
  // ADR-099: приёмник журнала внешних запросов (scope `providers` и др.) —
  // тот же sink, что регистрируется в `configureEgressRuntime`.
  currentEgressLog,
  // Реестр агентов инстанса изменился — событие `agents.updated` в инстансный
  // канал шины (общий шов с тулами `synth_agent_*`, см. `events/agents-events.ts`).
  agentsChangedPublisher,
  // Реестр MCP-серверов инстанса изменился — `mcp.updated` (общий шов с тулами
  // `synth_mcp_*`, см. `events/mcp-events.ts`).
  mcpChangedPublisher,
  // Реестр скиллов инстанса изменился — `skills.updated` (общий шов всех путей
  // мутации скиллов и бандлов, см. `events/skills-events.ts`).
  skillsChangedPublisher,
  // Каталог провайдеров/моделей инстанса изменился — `models.updated` (общий шов
  // роутов провайдеров и моделей, см. `events/models-events.ts`).
  modelsChangedPublisher,
  // Каталог профилей исполнения изменился — `execution.updated` (общий шов
  // роутов настроек исполнения и пулов, см. `events/execution-events.ts`).
  executionChangedPublisher,
  // Внешние доступы инстанса изменились — `credentials.updated` (шов write-путей
  // `createOAuthRoutes`, см. `events/credentials-events.ts`).
  credentialsChangedPublisher,
  // Слой секретов vault изменился — `secrets.updated` (шов write-путей
  // `createSecretsRoutes`, см. `events/secrets-events.ts`).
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
  // Реестр приёма внешних событий изменился — `events.updated` (шов write-путей
  // `createEventRoutes`: привязки, их API-ключи, правила; `events/events-events.ts`).
  eventsChangedPublisher,
  // Идентичности пользователя изменились — `identities.updated` (шов write-путей
  // `createIdentityRoutes`, `events/identities-events.ts`).
  identitiesChangedPublisher,
  // Реестр пакетов расширений изменился — `packs.updated` (шов write-путей
  // `createPacksRoutes`, `events/packs-events.ts`).
  packsChangedPublisher,
  // Реестр плагинов изменился — `plugins.updated` (шов write-путей
  // `createPluginsRoutes`/`createPluginSettingsRoutes`, `events/plugins-events.ts`).
  pluginsChangedPublisher,
  // Реестр сниппетов изменился — `snippets.updated` (шов write-путей
  // `createSnippetRoutes`, `events/snippets-events.ts`).
  snippetsChangedPublisher,
  // PROP-145 (шаг 3b): единый резолвер API-ключа провайдера (`POST /models/fetch`).
  resolveProviderApiKey,
  publishProjectChanged,
  publishProjectFsChanged,
  // Глобальный поиск (`GET /api/v2/search`) — серверный, on-demand, без индекса.
  createSearchRoutes,
} from '../../index.js';
import { requireScope } from '../service-scope.js';
import type { StorageContext } from '../../index.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { MetricsReadiness } from '../routes/metrics-settings.js';
import { createProjectTransferRoutes } from '../routes/project-transfer.js';
// ADR-118 §4/инвариант 27: вид изменения проекта (`project.updated`/`project.deleted`)
// — общий тип с `ProjectRoutesOptions.onProjectChanged`.
import type { ProjectChangeKind } from '../routes/projects.js';
import { createUpdateRoutes } from '../routes/updates.js';
import { resolveNpmInstallEnvironment } from '../../maintenance/update.js';
// ADR-155 п. 9: проверка `tool-pairs` читает историю через порт сессий.
import { createSessionRepositoryHistorySource } from '../../maintenance/tool-pairs.js';
import { ProjectInstructionsResolver, createInstructionsInfoResolver } from '../../engine/context/instructions.js';
import { autoDetachOnSteer } from '../../engine/background/auto-detach.js';
import { executeToolDef } from '../../engine/tools/tool-execution.js';
import { MemoryProviderUnavailableError } from '../routes/memory.js';
import { MemoryProviderRegistry } from '../../engine/memory/providers.js';
import { resolvePluginServerPolicy } from '../../engine/plugins/hybrid-policy.js';
import { resolveProjectSkillSeed } from '../../engine/skills/seed.js';
import type { PluginsChangedHook, PluginsChangedInfo } from '../../events/plugins-events.js';
import { syncMcpManagerFromRegistry } from '../../engine/mcp/manager-sync.js';
import { createMcpSecretGuard } from '../mcp-secret-guard.js';
import { mergeMcpSeedDefaults } from './remote-mcp-seed.js';
// Живое обновление статусов MCP: подключение серверов, включённых по умолчанию
// (после `PUT /projects/:id/mcp`), — общий шов с прогревом при старте.
import { connectMcpServers } from './mcp-warmup.js';
import { mergeLlmGatewayConfig, mergeSecurityConfig, mergePluginsConfig } from '../../storage/runtime-settings.js';
// Проверка провайдера (`POST /providers/:name/test`) делает пробный LLM-вызов
// через LLM Gateway (инвариант 3) — лимитер тот же по смыслу, что у прокси.
import { RateLimiter } from '../../engine/gateway/rate-limiter.js';
import { DISABLED_GATEWAY_CONFIG } from '../../engine/gateway/gateway-provider.js';
import type { DefaultModelPair, LiveSessionMaxAge } from '../../storage/runtime-settings.js';
import { resolveProjectWorkspace } from '../fs-workspace.js';
import { modelProvidersOf } from '../../engine/router/model-lookup.js';
import { resolveAgentModelPair } from '../../engine/orchestrator/routing.js';
// DTO сессии: поле `agent_model` (какая модель задана агентом) — резолвер тот
// же, что у движка, ставится один раз при сборке приложения (см. `serialize.ts`).
import { setAgentModelResolver, setSerializeAgentRegistry } from '../serialize.js';
import { LOCAL_USER_ID } from '../local-owner.js';
// ACL моделей: тот же резолвер принципала и шов, что у сессий/WS/движка.
import { resolveSessionModelAccessPrincipal } from '../../models/model-access.js';
// п.13: каталог для валидации `project.llm` (агенты, пары моделей, ACL) — одна
// сборка для роутов проектов и фильтров списков (паритет с backend).
import { createProjectLlmCatalog } from '../../models/project-llm-catalog.js';
import type { StandaloneConfig } from '../app.js';
import type { StandaloneDeps } from './deps.js';
import type { LocalAuthKit } from '../../auth/local.js';
import type { RemoteBackendClient } from '../../remote/client.js';

/** ADR-094: live-состояние метрик для админ-раздела «Наблюдаемость». */
export interface StandaloneMetricsContext {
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

/** Ленивый доступ к состоянию гибрида (`createHybridRemoteState`). */
export interface StandaloneRoutesRemote {
  /** Runtime-клиент удалённого backend или `null` (не подключено). */
  getClient: () => RemoteBackendClient | null;
  /** Виртуальные модели активных remote-зеркал (роут `/api/v2/models`). */
  getActiveRemoteModels: () => ModelConfig[];
  /** Имена активных remote-зеркал провайдеров. */
  getActiveRemoteProviderNames: () => Set<string>;
  /** Политика «все LLM — через сервер» (гибрид + `remoteLlm !== 'local'`). */
  isBlockLocalProviders: () => boolean;
}

export interface StandaloneRoutesContext {
  config: StandaloneConfig;
  deps: StandaloneDeps;
  /**
   * ADR-094: live-состояние подсистемы метрик для админ-раздела
   * «Наблюдаемость» (`/api/v2/settings/metrics*`).
   */
  metrics: StandaloneMetricsContext;
  remote: StandaloneRoutesRemote;
  /**
   * TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — то же живое состояние, что
   * читает `createLocalAuth` (cookie выдаётся с текущим TTL), поэтому правка из
   * админки (`/api/v2/settings/auth`) применяется без рестарта.
   */
  sessionMaxAge?: LiveSessionMaxAge;
  /**
   * ADR-089: паритет с managed `EventHub.subscribeToSession` — подписка
   * WS-клиентов владельца на сессию. Нужен для materialization-путей `fork`
   * (и `import`), которые идут мимо funnel'а (`onSessionMaterialized` их не
   * покрывает), — иначе `session.fork.created` теряется для клиента,
   * подключённого до форка. Роуты вызывают колбэк до `eventBus.publish`.
   */
  subscribeWsSession?: (userId: string, sessionId: string) => void;
  /**
   * ADR-162: подписка WS-клиентов пользователя на канал проекта
   * (`project:<projectId>`): создание проекта/сессии в проекте после connect.
   */
  subscribeWsProject?: (userId: string, projectId: string) => void;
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
 * Смонтировать все `/api/v2/*`-роуты в порядке, идентичном прежнему
 * `createStandaloneApp`.
 *
 * Публичные заглушки (`/api/config/themes`) регистрируются в `app.ts` ДО
 * `requireAuth` — здесь их быть не должно (иначе маршрут попадал под guard).
 */
export function mountStandaloneRoutes(
  app: Hono,
  auth: LocalAuthKit,
  ctx: StandaloneRoutesContext,
): void {
  const { config, deps } = ctx;
  const {
    sessionManager, eventBus, queueManager, processMessage, orchestrator, contextOptimizer,
    projectStore, profilesStore, requestSessionService, getDefaultAgentId, skillService,
    settingsStore, toolRegistry, mcpManager, protectedPathsStore, sshKeyStore, providerStore,
    providerCache, modelStore, modelCache, agentStore, agentRegistry, webhookStore, webhookDeliveryStore,
    webhookService, webhooksConfig, eventIngress, eventBindingStore, eventJournal, routeRuleStore,
    eventApiKeyStore, resolveAgentTemplate, schedulerService, scheduleStore, jobStore,
    identityClaimStore, modelWindowLoader, eventRouter, dataDir, defaultWorkingDir,
    commandService, bundleStore, dictionaries, maintenanceAudit,
    snippetService,
    egressResolver, securityAudit, egressRequests, analyticsRollups,
    analytics, pipelines, packs,
  } = deps;
  const serviceApiKeyStore = deps.serviceApiKeyStore;
  const {
    getClient, getActiveRemoteModels, getActiveRemoteProviderNames, isBlockLocalProviders,
  } = ctx.remote;
  // PROP-135 Ф6a: снимок каталога профилей исполнения — валидация
  // `settings.executorProfile` (PATCH сессии) и `project.executor` (PUT проекта).
  // `undefined` (inline/instance-пул) — проверка существования пропускается.
  const executionProfiles: ExecutionProfileCatalog | undefined =
    executionProfileCatalog(deps.executionRouter);
  // PROP-135 (браузерный контур): отдельный снимок каталога браузерных
  // профилей — валидация `browser_profile` у агента/проекта/сессии.
  const browserProfiles: ExecutionProfileCatalog | undefined =
    browserProfileCatalog(deps.executionRouter);
  // ADR-160: реестр активных провайдеров памяти (плагины с `provides.memory`) —
  // единый для портала памяти, вкладки «Память» и инстансного дефолта.
  const memoryProviders = new MemoryProviderRegistry(deps.pluginRuntime.host);
  const defaultMemoryProvider = (): string =>
    deps.pluginRuntime.config.memory?.defaultProvider ?? '';
  /** ADR-075: эффективная политика workspace вне root — live-изменяется `onWorkspacePolicyChange`. */
  let effectiveWorkspaceOutsideRootPolicy: WorkspaceOutsideRootPolicy = deps.workspaceOutsideRootPolicy;
  /**
   * Fallback-пара «модель по умолчанию» из config.yaml
   * (`llm.defaultProvider` + `llm.defaultModel`) — только если заданы оба.
   */
  const configDefaultModel = (): DefaultModelPair | null =>
    config.llmDefaults?.provider && config.llmDefaults?.model
      ? { provider: config.llmDefaults.provider, model: config.llmDefaults.model }
      : null;
  const getEventsSettings = deps.getEventsSettings;
  const setEventsSettings = deps.setEventsSettings;
  // ADR-162: подписка WS-клиентов на канал проекта при создании сессии в нём
  // (сессия — часть проекта; проект уже известен только после чтения метаданных).
  const subscribeWsSessionWithProject = (userId: string, sessionId: string): void => {
    ctx.subscribeWsSession?.(userId, sessionId);
    void sessionManager.getSessionMeta(sessionId)
      .then((meta) => { if (meta?.projectId) ctx.subscribeWsProject?.(userId, meta.projectId); })
      .catch(() => {});
  };

  // Sessions
  // DTO сессии (`agent_model`): тот же резолвер пары агента, что у приёма
  // промпта и движка. Ставится один раз при сборке приложения — иначе поле
  // терялось бы в `session.updated` (публикуется из мест без доступа к сторам).
  setAgentModelResolver((agent) => resolveAgentModelPair(agent, {
    providerLoader: (name) => providerCache.get(name) ?? null,
    resolveModelProviders: (modelName) => modelProvidersOf(modelCache.values(), modelName),
  }));
  // Fallback реестра агентов для DTO сессии: сводки `session.updated` без
  // `opts.agentRegistry` тоже отдают `agent_model` (иначе UI разблокирует
  // селектор модели и показывает чужую модель).
  setSerializeAgentRegistry(agentRegistry);
  app.route('/api/v2/sessions', createSessionRoutes(
    auth,
    {
      sessionManager,
      eventBus,
      queueManager,
      processMessage,
      orchestrator,
      contextOptimizer,
      projectStore,
      profilesStore,
      // Сессия без проекта: `.synth/scripts` из default workspace (ADR-126 §5).
      defaultWorkingDir,
      getRemoteClient: () => getClient(),
      requestSessionService,
      analytics,
      // ADR-126 §4: сниппеты (`#`) — раскрытие в приёме промпта (до очереди).
      ...(snippetService ? { snippetService } : {}),
      // ADR-126 §5: реестр скриптов проекта (`!`-запуск) — контур
      // `/api/v2/sessions/:id/scripts*` (внутри сессий — под prefix-guard'ом).
      ...(deps.scriptService ? { scriptService: deps.scriptService } : {}),
      // ADR-157: hard-бюджет на приёме сообщения (тот же шов, что у WS/cron).
      ...(deps.budgetAdmission ? { budgetAdmission: deps.budgetAdmission } : {}),
      // Правила прав инстанса — fallback для `permission.rules.script`.
      permissionConfig: config.permissionConfig,
      // ADR-136: журнал исполнений — запись `script.run` (только метаданные).
      commandAudit: deps.commandAuditLog,
      // Журнал решений по подтверждениям прав (`scope:'permission'`): снятие
      // сессионного allow-правила в `PATCH /:id { settings.permission }`
      // пишется `action:'revoke'`.
      ...(securityAudit ? { securityAudit } : {}),
      // ADR-126 §6 / ADR-153 §2: порт секретов (vault) — ссылки `&имя` в тексте
      // сообщения разрешаются на приёме промпта (адрес + ссылка в
      // `obfuscationRefs`; значение не читается).
      ...(deps.storageContext ? { vaultSecrets: deps.storageContext.secrets } : {}),
      // PROP-145 (фаза 5d): сужающий слой Authority для `canUseSecret` — тот же
      // гейт, что у реестра MCP и кэша значений обфускации.
      ...(deps.secretAuthority ? { secretAuthority: deps.secretAuthority } : {}),
      // Рабочий каталог проекта — project-уровень сниппетов. Резолв тот же,
      // что у snippet-routes (относительный workspace — от `workspacesRoot`).
      resolveProjectWorkspace: async (projectId) => {
        const project = await projectStore.load(projectId);
        if (!project?.workspace) return undefined;
        const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
        return isAbsolute(project.workspace) ? normalize(project.workspace) : resolve(root, project.workspace);
      },
      // PROP-135 Ф6a: каталог профилей — валидация `settings.executorProfile`.
      ...(executionProfiles ? { executionProfileCatalog: executionProfiles } : {}),
      // PROP-135 (браузерный контур): каталог браузерных профилей сессии.
      ...(browserProfiles ? { browserProfileCatalog: browserProfiles } : {}),
      // Этап 1 roadmap 0.13 (блок 3): вопросы пользователю (`ask_user`).
      ...(deps.questionService ? { questionService: deps.questionService } : {}),
      // ADR-155 (аддендум B1): ответ на вопрос поднимает ход, если его никто
      // не ждёт (сессия дождалась ответа после рестарта).
      ...(deps.resumeAfterQuestion ? { resumeAfterQuestion: deps.resumeAfterQuestion } : {}),
      // ADR-111 §detach: «Стоп» останавливает и живые дочерние прогоны
      // (фоновые саб-агенты и их процессы) — решение 2026-10-28.
      ...(deps.backgroundService ? { backgroundService: deps.backgroundService } : {}),
      // ADR-114: сервис worktree — привязка сессии к worktree
      // (`PATCH /api/v2/sessions/:id { worktreeId }`).
      ...(deps.worktreeService ? { worktreeService: deps.worktreeService } : {}),
      // PROP-141 (Часть D): сервис переноса сессии между проектами
      // (`PATCH /api/v2/sessions/:id { project_id }`) — единый шов.
      ...(deps.moveService ? { moveService: deps.moveService } : {}),
      // PROP-154 (Ф1): preflight архивации сессии (таймеры/расписания/процессы/терминалы).
      ...(deps.archivePreflight ? { archivePreflight: deps.archivePreflight } : {}),
      // ADR-107: вкладка «Память» — агрегаты памяти сессии.
      ...(deps.storageContext
        ? {
            memory: {
              facts: deps.storageContext.memoryFacts,
              indexes: deps.storageContext.memoryIndexes,
              // ADR-160: активность — по реестру провайдеров памяти.
              isPluginActive: (providerName: string) => memoryProviders.isProvider(providerName),
              defaultProvider: defaultMemoryProvider(),
            },
          }
        : {}),
      // ADR-115: вложения сообщений — blob-порт, учёт ссылок и лимиты.
      ...(deps.storageContext
        ? {
            attachments: {
              blobs: deps.storageContext.blobs,
              blobRefs: deps.storageContext.blobRefs,
              // ADR-115: резолвер, а не снимок — runtime-настройки из админки
              // (`/api/v2/settings/attachments`) применяются без рестарта.
              config: () => deps.attachmentsSettings.getConfig(),
              // ADR-115: серверные миниатюры (`?variant=thumb`).
              thumbnails: deps.attachmentThumbnails,
            },
          }
        : {}),
      // ADR-106 Ф3: HTTP-ответ на подтверждение принимает решение через тот же
      // реестр, что и WS-кадр `permission_reply`.
      ...(deps.approvalRegistry ? { approvalRegistry: deps.approvalRegistry } : {}),
      // ADR-149: бюджет автовосстановления — производное поле DTO
      // `status.recovery_exhausted` (тот же `evaluateRecovery`, что в boot-плане).
      recoveryBudget: deps.recoveryBudget,
      // ACL моделей: 403 `MODEL_FORBIDDEN` на приёме промпта и установке пары в
      // настройки — тот же шов, что у WS-канала и движка (принципал — владелец сессии).
      modelAccess: deps.modelAccessGate,
      // ADR-156: модель-группа (балансир) — на приёме сообщения проверяем, что
      // жив хоть один вариант (`409 MODEL_GROUP_EXHAUSTED` до очереди).
      resolveModelGroupVariant: deps.resolveModelGroupVariant,
      // Отключённые провайдер/модель отклоняются до постановки в очередь
      // (каталог — `providerCache`/`modelCache`; нет записи — не блокируем).
      llmAvailability: {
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
        resolvePair: (pair) => resolveAgentModelPair(pair, {
          providerLoader: (name) => providerCache.get(name) ?? null,
          resolveModelProviders: (modelName) => modelProvidersOf(modelCache.values(), modelName),
        }),
      },
    },
    {
      resolveDefaultAgent: getDefaultAgentId,
      // ADR-043 (гибрид): личность запроса — из cookie-сессии (`local` для
      // локального входа/API-ключа, UUID серверного пользователя после входа на
      // сервер). Раньше роуты сессий брали дефолт `() => LOCAL_USER_ID`, и в
      // гибриде владелец сессии/гвард всегда видели `local`, а проекты
      // (`getCurrentUserId` — cookie-based) — серверного пользователя: две
      // личности на одном локальном инстансе.
      resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
      // Instance-wide лимиты заметок сессии (`context.stickyNotes`) — live-резолвер:
      // runtime-настройка админки применяется без рестарта.
      getStickyNoteLimits: () => deps.stickyNotesLimitsSettings.getLimits(),
      // PROP-154 (Ф2): per-user стор (pin сессии — POST /sessions/:id/pin).
      ...(deps.storageContext?.userSettings ? { userSettings: deps.storageContext.userSettings } : {}),
      // ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
      // при чтении — список сессий и доступ по id.
      localOwnerResolver: deps.localOwnerResolver,
      // ADR-089: подписка WS-клиентов владельца на созданную/форкнутую сессию
      // (паритет с managed `EventHub.subscribeToSession`). Покрывает fork/import
      // (materialization мимо funnel'а) и fallback-создание без funnel'а.
      onSessionCreated: (userId, sessionId) => { subscribeWsSessionWithProject(userId, sessionId); },
      onSessionForked: (userId, sessionId) => { subscribeWsSessionWithProject(userId, sessionId); },
    },
  ));

  // Глобальный поиск (`GET /api/v2/search`): проекты (имя/описание), сессии
  // (заголовок) и сообщения — серверный, on-demand, без индекса. Видимость — как
  // у списков проектов/сессий; standalone — единственный локальный пользователь.
  app.route('/api/v2/search', createSearchRoutes({
    requireAuth: auth.requireAuth,
    scope: requireScope,
    sessionManager,
    projectStore,
    resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
    ...(deps.localOwnerResolver ? { localOwnerResolver: deps.localOwnerResolver } : {}),
  }));

  // Projects
  // п.13: каталог для валидации проектных ограничений LLM (`project.llm`) —
  // одна сборка на три потребителя (роуты проектов, `GET /models`,
  // `GET /agents`), чтобы принятая в проект пара/агент совпадала с тем, что
  // показывают списки. Агенты — встроенные + записи стора; модели — каталог +
  // витрина remote-зеркал (тот же набор, что у `GET /models`); ACL модели — по
  // принципалу **запрашивающего** (в standalone это `local` = `ADMIN`,
  // инвариант 19).
  const projectLlmCatalog = createProjectLlmCatalog({
    agentStore,
    modelStore,
    extraModels: () => getActiveRemoteModels(),
    modelAccess: deps.modelAccessGate,
    principalOf: () => resolveSessionModelAccessPrincipal({
      session: { ownerId: LOCAL_USER_ID },
      gate: deps.modelAccessGate,
    }),
  });
  /**
   * п.13: секция `project.llm` по id — источник фильтров
   * `GET /models|/agents?project_id=…`. Best-effort: проекта нет/хранилище
   * недоступно — ограничений нет (список отдаётся как прежде).
   */
  const projectLlmOf = async (projectId: string) =>
    (await projectStore.load(projectId).catch(() => null))?.llm;

  // ADR-162: изменение проекта видно другому клиенту — событие публикуется
  // **один раз** в канал проекта `project:<id>` (один помощник на все пути
  // мутации: `PUT /projects/:id` и `PUT /projects/:id/skills`).
  const publishProjectChange = async (projectId: string, kind: ProjectChangeKind): Promise<void> => {
    publishProjectChanged(eventBus, projectId, kind);
  };
  app.route('/api/v2/projects', createProjectRoutes(auth, projectStore, () => getClient(), {
    // п.13: каталог агентов/пар моделей и ACL для валидации `project.llm`
    // (`defaultAgent`/`defaultModel`/`allowed*`): 400 на неизвестного агента или
    // пару вне каталога и на модель, недоступную запрашивающему по ACL.
    llmCatalog: projectLlmCatalog,
    // PROP-135 Ф6a: каталог профилей — валидация `project.executor.profile`/
    // `allowedProfiles` (PUT /:id).
    ...(executionProfiles ? { executionProfileCatalog: executionProfiles } : {}),
    // PROP-135 (браузерный контур): каталог браузерных профилей проекта.
    ...(browserProfiles ? { browserProfileCatalog: browserProfiles } : {}),
    // ADR-071 §2.4: проектный MCP-скоуп (`GET/PUT /:id/mcp`) — паритет с
    // managed backend: без источника серверов маршрут не регистрируется, и
    // панель «Проект» → «MCP-серверы» получала 404 (в т.ч. для `remote:`).
    // PROP-146: в набор входят instance-записи (`scopeId: null`) и проектные
    // записи **только этого** проекта; записи чужого проекта не показываем.
    getMcpServers: (mcpProjectId: string) => Object.keys(mcpManager.getConfig() ?? {})
      .filter((name) => {
        const scopeId = mcpManager.getServerScopeId(name);
        return scopeId === null || scopeId === mcpProjectId;
      }),
    // PROP-125: источник сервера (`local`/`server`) — бейдж «серверный» в UI
    // панели «Проект» → «MCP-серверы». Локальный core знает и локальные, и
    // серверные (гибрид) серверы — состав приходит из менеджера.
    // PROP-146: та же проекция видимости по `scopeId`.
    getMcpServerSources: (mcpProjectId: string) => Object.fromEntries(
      Object.keys(mcpManager.getConfig() ?? {})
        .filter((name) => {
          const scopeId = mcpManager.getServerScopeId(name);
          return scopeId === null || scopeId === mcpProjectId;
        })
        .map((name): [string, 'local' | 'server'] => [
          name,
          mcpManager.isRemoteServer(name) ? 'server' : 'local',
        ]),
    ),
    // ADR-075: автосоздание/нормализация workspace локальных проектов.
    getWorkspacesRoot: () => config.workspacesRoot ?? join(dataDir, 'workspaces'),
    getOutsideRootPolicy: () => effectiveWorkspaceOutsideRootPolicy,
    // PROP-133 §3.1: аудит изменения состояния доступа к проекту
    // (`members`/`group_members`/`everyone_role`) — запись «кто, что, было/стало».
    ...(securityAudit ? { securityAudit } : {}),
    // ADR-114: контур worktree проекта (список/создание/удаление/prune).
    ...(deps.worktreeService ? { worktrees: deps.worktreeService } : {}),
    // ADR-118 §4: изменение/удаление проекта — событие в канал проекта (ADR-162)
    // проекта (контейнер — ресурс проекта, ADR-014). Удаление — до delete,
    // пока сессии ещё перечисляются.
    sessionManager,
    // ADR-071 §2.4: MCP-скоуп проекта изменился (`PUT /:id/mcp`) — инстансное
    // `mcp.updated` со `scope: 'project'` (панели MCP перечитывают состав).
    onMcpChanged: mcpChangedPublisher(eventBus),
    // Живое обновление статусов MCP: серверы из `project.mcp.defaultOn`
    // подключаются сразу после `PUT /:id/mcp` (best-effort, вне хода) —
    // панель показывает «подключён» без ожидания первого сообщения.
    connectMcpServers: (names) => {
      void connectMcpServers(
        { mcpManager, mcpRegistryStore: deps.mcpRegistryStore, projectStore, toolRegistry },
        names,
      );
    },
    // PROP-145 (шаг 2a): включение MCP-записи в проект делает проект
    // потребителем её секрета — проверка тем же швом `canUseSecret`, что у
    // реестра (standalone: единственный пользователь — ADMIN, инвариант 19).
    mcpSecretGuard: createMcpSecretGuard({
      secrets: deps.storageContext.secrets,
      registry: deps.mcpRegistryStore,
      resolvePrincipal: (c) => {
        const user = c.get('user') as { id?: string; roles?: string[] } | undefined;
        return { userId: user?.id ?? LOCAL_USER_ID, roles: user?.roles ?? ['ADMIN'] };
      },
      canEditProject: async () => true,
      // PROP-145 (фаза 5d): тот же сужающий гейт Authority, что у реестра MCP и
      // тулов (слой выключен — гейта нет, поведение прежнее).
      ...(deps.secretAuthority ? { authority: deps.secretAuthority } : {}),
    }),
    onProjectChanged: publishProjectChange,
    // ADR-162: новый проект — подписать клиентов создателя на его канал.
    onProjectCreated: (projectId, userId) => { ctx.subscribeWsProject?.(userId, projectId); },
    // PROP-154 (Ф1): preflight архивации проекта (агрегация по сессиям) +
    // отключение привязок проекта при архивации (таймеры/расписания).
    ...(deps.archiveProjectPreflight ? { archivePreflightProject: deps.archiveProjectPreflight } : {}),
    ...(deps.disableProjectBindings ? { disableProjectBindings: deps.disableProjectBindings } : {}),
    // PROP-154 (Ф2): per-user стор (favorite проекта — POST /projects/:id/favorite).
    ...(deps.storageContext?.userSettings ? { userSettings: deps.storageContext.userSettings } : {}),
    getCurrentUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? '',
    ...(deps.eventBus ? { userSettingsEventBus: deps.eventBus } : {}),
    // ADR-071 §2.4 / ADR-126 §11: сид скоупа нового проекта (снимок дефолтов).
    // PROP-125 §2: к локальным дефолтам добавляются серверные (гибрид) —
    // backend недоступен → только локальные (серверные добавятся при
    // следующем успешном коннекте авто-сидом).
    getProjectSeeds: async () => {
      // ADR-071 §2.5: локальные дефолты MCP-серверов — из реестра (источник
      // истины): туда сидируются серверы из `config.mcpServers`, и правки
      // реестра тоже видны здесь.
      const localDefaultMcpServers = await deps.mcpRegistryStore.toDefaultServers();
      const defaultMcpServers = mergeMcpSeedDefaults(
        localDefaultMcpServers,
        mcpManager.getRemoteDefaultServerNames(),
      );
      return {
        mcp: { enabled: [...defaultMcpServers], defaultOn: [...defaultMcpServers] },
        skills: await resolveProjectSkillSeed(
          skillService,
          await settingsStore.getSkillsDisabledForNewProjects(),
        ),
      };
    },
  }));

  // ADR-130: точечные операции плана проекта (`/projects/:id/plan*`) —
  // та же core-фабрика, что и в managed; RBAC в standalone не разграничивается
  // (единственный пользователь инстанса — владелец, ADR-079). Гибрид (ADR-042):
  // для `remote:`-проекта запрос форвардится на удалённый backend (права и
  // валидация — там).
  app.route('/api/v2/projects', createProjectPlanRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    { sessionManager, eventBus, getRemoteClient: () => getClient() },
  ));

  // ADR-130: журнал проекта и инварианты (`/projects/:id/log*`,
  // `/projects/:id/invariants`). Журнал вынесен из детали проекта — это
  // единственный источник записей. Гибрид (ADR-042) — форвард `remote:`.
  app.route('/api/v2/projects', createProjectLogRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    { sessionManager, eventBus, getRemoteClient: () => getClient() },
  ));

  // Переопределение лимитов проектных инструкций (`/projects/:id/instructions`):
  // проектный слой поверх runtime/config инстанса (project > runtime > config >
  // default). Применяется сразу — оркестратор читает резолвер на каждый ход.
  // Core — `requireAuth` (single-user); гибрид — форвард `remote:`.
  app.route('/api/v2/projects', createProjectInstructionsRoutes(
    { requireAuth: auth.requireAuth },
    projectStore,
    {
      live: deps.instructionsLimitsSettings,
      config: config.instructionsConfig
        ? {
            maxChars: config.instructionsConfig.maxChars,
            lazyMaxChars: config.instructionsConfig.lazy.maxChars,
            totalMaxChars: config.instructionsConfig.totalMaxChars,
          }
        : undefined,
      ...(securityAudit ? { securityAudit } : {}),
    },
    { eventBus, getRemoteClient: () => getClient() },
  ));

  // Перенос проектов между мирами (гибрид, UI publish/fork): те же пути, что у
  // project-роутов (:id/publish, :id/fork-local — без конфликта с :id). Работает
  // in-process через remote/transfer.ts, требует runtime-подключения к backend.
  app.route('/api/v2/projects', createProjectTransferRoutes(
    auth,
    projectStore,
    sessionManager,
    config.workspacesRoot ?? join(dataDir, 'workspaces'),
    defaultWorkingDir,
    () => getClient(),
    eventBus,
  ));

  // ADR-091 (этап 2) / ADR-096: портативный экспорт/импорт проекта (скачать и
  // загрузить архив). Standalone — дефолтные guard'ы (`requireAuth`); доступ к
  // проекту одного пользователя отдельно не ограничиваем. `onSessionCreated` —
  // ускоритель подписки WS-хаба владельца (`local`) на импортированные сессии.
  // `canExportSecrets` — standalone: единственный локальный пользователь владеет
  // всеми локальными сущностями, поэтому привилегированный opt-in
  // `?withSecrets=true` разрешён ему (security-фикс 0.11.3).
  app.route('/api/v2/projects', createProjectPortableRoutes(
    auth,
    {
      dataDir,
      // ADR-096: экспорт/импорт проекта работают через контекст хранения
      // инстанса (иначе — свой файловый контекст, а на `backend=postgres`
      // проект не найден бы).
      storage: deps.storageContext,
      getProject: (id) => projectStore.load(id),
      canExportSecrets: () => true,
      audit: maintenanceAudit,
      maxUploadBytes: config.maxUploadBytes,
      onSessionCreated: (sessionId, ownerId) => { subscribeWsSessionWithProject(ownerId, sessionId); },
    },
  ));

  // Providers
  app.route('/api/v2/providers', createProviderRoutes(auth, providerStore, providerCache, {
    testEnabled: true,
    // Каталог провайдеров/моделей изменился → `models.updated` (инстансный канал
    // шины): селект модели в чате и админ-панели перечитывают каталог без
    // перезагрузки страницы.
    onModelsChanged: modelsChangedPublisher(eventBus),
    // PROP-145 (шаг 3b): ключ провайдера — ссылка на vault, а не plaintext в
    // `providers/<name>.json`; значения не отдаются ни одним ответом.
    apiKeyVault: {
      secrets: deps.storageContext.secrets,
      env: process.env,
      securityAudit,
      // Мутация ключа/ссылки должна действовать сразу — без перезапуска.
      onApiKeysChanged: (names) => deps.providerApiKeys.refreshNames(names),
    },
    // Дефолтный провайдер — из явной пары provider+model (runtime, fallback — config).
    getDefaultModel: async () => (await settingsStore.getDefaultModel()) ?? configDefaultModel(),
    // ADR-099/PROP-100: favicon домена — через общий egress-guard (SSRF-политика
    // `egress.tools` + единое доверие TLS/CA). Журнал — тот же sink, что у
    // web_fetch/web_search (регистрируется в `configureEgressRuntime`).
    fetchIcon: {
      enabled: true,
      resolvePolicy: () => egressResolver.resolveTools(),
      log: currentEgressLog(),
    },
    // Инвариант 3: пробный чат проверки — только через LLM Gateway, теми же
    // журналом/паттернами/метриками, что у движка (`POST /providers/:name/test`).
    probeGateway: {
      // Live-конфиг: runtime-тумблер из UI приоритетнее config.yaml — тем же
      // резолвером, что у оркестратора.
      config: async () => mergeLlmGatewayConfig(
        config.gatewayConfig,
        await settingsStore.getLlmGatewaySettings(),
      ) ?? null,
      audit: deps.gatewayAuditLogger,
      // Отдельный лимитер пробы (как у LLM-прокси): пул оркестратора не
      // экспортируется, а проверка — редкая админская операция под своим
      // rate-limit'ом роута (`testMiddleware`).
      rateLimiter: new RateLimiter(
        (config.gatewayConfig ?? DISABLED_GATEWAY_CONFIG).rateLimit.userPerMinute,
        (config.gatewayConfig ?? DISABLED_GATEWAY_CONFIG).rateLimit.providerPerMinute,
      ),
      getPatterns: () => deps.gatewayPatternStore.getPatterns(),
      payloadLogPath: deps.gatewayPayloadLogPath,
      metrics: deps.metrics ?? null,
    },
    // Удаление провайдера — каскадное: модели уходят в tombstone (иначе
    // `POST /models/fetch` создал бы их заново), дефолты на них чистятся.
    modelsCascade: {
      modelStore,
      modelCache,
      removals: deps.storageContext.modelRemovals,
      getDefaultModel: async () => (await settingsStore.getDefaultModel()) ?? configDefaultModel(),
      clearDefaultModel: () => settingsStore.clearDefaultModel(),
    },
  }));

  // Models: remote-модели/провайдер читаются на каждый запрос (runtime-подключение).
  app.route('/api/v2/models', createModelRoutes(auth, modelStore, providerStore, modelCache, {
    extraModels: () => [...getActiveRemoteModels()],
    extraProviders: () => {
      const out: ProviderConfig[] = [];
      for (const name of getActiveRemoteProviderNames()) {
        const p = providerCache.get(name);
        if (p) out.push(p);
      }
      return out;
    },
    onlyRemoteModels: () => isBlockLocalProviders() && getActiveRemoteProviderNames().size > 0,
    // Модель по умолчанию — явная пара provider+model (runtime приоритетнее config).
    supportSetAsDefault: true,
    providerCache,
    // PROP-145 (шаг 3b): `POST /models/fetch` ходит в API провайдера — ключ из
    // единого резолвера (env > vault > legacy).
    resolveApiKey: (provider) =>
      resolveProviderApiKey(provider, { secrets: deps.storageContext.secrets, env: process.env }),
    // Модель сохранена/удалена/синхронизирована или сменилась дефолтная пара →
    // `models.updated` (тот же шов, что у роутов провайдеров).
    onModelsChanged: modelsChangedPublisher(eventBus),
    getDefaultModel: async () => (await settingsStore.getDefaultModel()) ?? configDefaultModel(),
    setDefaultModel: (pair) => settingsStore.setDefaultModel(pair),
    clearDefaultModel: () => settingsStore.clearDefaultModel(),
    // Удаление модели проверяет ссылки (`AgentDefinition.model`, дефолты) и с
    // `?force=1` очищает их; tombstone не даёт синхронизации её воссоздать.
    agentStore,
    removals: deps.storageContext.modelRemovals,
    // ACL моделей: список отдаётся только доступными принципалу моделями
    // (`total`/`next_offset` — после фильтра). В standalone человек один и он
    // `ADMIN` (инвариант 19), поэтому фильтр там фактически не срабатывает —
    // ACL моделей — про многопользовательский инстанс.
    getPrincipal: () => resolveSessionModelAccessPrincipal({
      session: { ownerId: LOCAL_USER_ID },
      gate: deps.modelAccessGate,
    }),
    // п.13: `GET /models?project_id=…` — пересечение с проектным allowlist
    // моделей (`project.llm.allowedModels`). Фильтр до пагинации.
    getProjectLlm: projectLlmOf,
  }));

  // ADR-156: модель-группы (балансиры «одна логическая модель — несколько
  // пар»). Ресурс — часть каталога выбора модели: мутации публикуют тот же
  // `models.updated` (`action:'group'`), что и правки моделей.
  app.route('/api/v2/model-groups', createModelGroupRoutes(
    auth,
    deps.storageContext.modelGroups,
    {
      // Каталог: вариант группы обязан существовать (иначе в селекте
      // появилась бы группа, которая гарантированно не работает).
      providerStore,
      modelStore,
      // ACL группы — тот же принципал, что у списка моделей.
      getPrincipal: () => resolveSessionModelAccessPrincipal({
        session: { ownerId: LOCAL_USER_ID },
        gate: deps.modelAccessGate,
      }),
      // `?project_id=` — группа показывается, если проектом разрешён хоть
      // один её вариант (`project.llm.allowedModels`).
      getProjectLlm: projectLlmOf,
      onModelsChanged: modelsChangedPublisher(eventBus),
      // Тот же сервис, что у движка: `GET /:id/resolution` показывает, какие
      // варианты сейчас живы (диагностика настройки балансира).
      service: deps.modelGroupService,
    },
  ));

  // Agents
  // ADR-126/ADR-089: ролевой промпт агента (`role_prompt` в теле POST)
  // пишется портом файлов контекста — `{dataDir}/context/roles/<contextFile>`.
  // PROP-135 Ф6a: каталог профилей — проверка `executor_profile`/`allowed_profiles`.
  app.route('/api/v2/agents', createAgentRoutes(auth, agentStore, agentRegistry, getDefaultAgentId, {
    roleFiles: deps.contextFiles,
    ...(executionProfiles ? { executionProfileCatalog: executionProfiles } : {}),
    // PROP-135 (браузерный контур): каталог браузерных профилей агента.
    ...(browserProfiles ? { browserProfileCatalog: browserProfiles } : {}),
    // Пара `provider`/`model` агента проверяется по каталогу моделей: в запись
    // должен попадать **имя** модели, а не id каталога.
    modelCatalog: () => modelStore.list(),
    // Пара агента хранится **обеими** половинами: «провайдер без модели»
    // резолвится в `provider.defaultModel` (не в модель сессии).
    providerDefaultModel: (name) => providerCache.get(name)?.defaultModel,
    // Мутация реестра агентов → `agents.updated` (инстансный канал): админ-панель
    // «Агенты» и селекты агента перечитывают состав без перезагрузки страницы.
    onAgentsChanged: agentsChangedPublisher(eventBus),
    // п.13: `GET /agents?project_id=…` — пересечение с проектным allowlist
    // агентов (`project.llm.allowedAgents`); `GET /all` не фильтруется.
    getProjectLlm: projectLlmOf,
  }));

  // FS (ADR-075: гарантированный корень workspace + мягкая политика путей вне root)
  // project-aware: с `project_id` база — workspace проекта (fallback на root/default).
  // ADR-114: с `session_id` база — рабочий каталог сессии (worktree → workspace проекта).
  const fsWorkspacesRoot = config.workspacesRoot ?? join(dataDir, 'workspaces');
  const fsProjectWorkspace = (projectId: string): Promise<string | null> =>
    resolveProjectWorkspace(projectId, {
      workspacesRoot: fsWorkspacesRoot,
      getProject: (id) => projectStore.load(id),
      outsideRootPolicy: () => effectiveWorkspaceOutsideRootPolicy,
      strict: false,
    });
  const fsSessionScope = createSessionFsScope({
    getSessionMeta: (id) => sessionManager.getSessionMeta(id),
    resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
    isAllowed: createSessionAccessPredicate({
      localUserId: LOCAL_USER_ID,
      ...(deps.localOwnerResolver ? { localOwnerResolver: deps.localOwnerResolver } : {}),
    }),
    getProjectWorkspace: fsProjectWorkspace,
    workspacesRoot: fsWorkspacesRoot,
    fallbackRoot: defaultWorkingDir,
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
  app.route('/api/v2/fs', createFsRoutes(
    auth,
    fsWorkspacesRoot,
    () => getClient(),
    {
      getOutsideRootPolicy: () => effectiveWorkspaceOutsideRootPolicy,
      getProtectedPathsPolicy: () => protectedPathsStore.getPolicy(),
      // Лимит загрузки: config/env (resolveMaxUploadBytes), иначе дефолт фабрики.
      maxUploadBytes: config.maxUploadBytes,
      // Лимит чтения файла: config/env (resolveMaxReadBytes), иначе дефолт фабрики.
      maxReadBytes: config.maxReadBytes,
      // Лимит предпросмотра файла (GET /raw): config/env (resolveMaxPreviewBytes).
      maxPreviewBytes: config.maxPreviewBytes,
      getProjectWorkspace: fsProjectWorkspace,
      sessionScope: fsSessionScope,
      // ADR-162: HTTP-мутация workspace — одна публикация `fs.changed` в канал
      // проекта (payload как у мутирующих тулов, source аддитивен).
      onFsChanged: async (projectId, change) => {
        publishProjectFsChanged(eventBus, projectId, change);
      },
    },
  ));

  // FS-поиск и пакетная проверка путей (отдельная фабрика: `fs.ts` на потолке
  // размера) — тот же project-aware контракт и workspace-резолвер, что выше.
  app.route('/api/v2/fs', createFsSearchRoutes(
    auth, fsWorkspacesRoot,
    {
      getProjectWorkspace: fsProjectWorkspace,
      sessionScope: fsSessionScope,
      subscribeFsChanged: subscribeFsSearchInvalidation,
    },
  ));

  // Git (ADR-076): реестр репозиториев, clone/init/fetch/remove, SSH-ключи.
  // Core — локальный single-user режим: writeGuard не задаём (по умолчанию requireAuth).
  app.route('/api/v2/git', createGitRoutes(
    auth,
    projectStore,
    config.workspacesRoot ?? join(dataDir, 'workspaces'),
    {
      sshKeyStore,
      execution: deps.executionPort,
      // ADR-076: таймауты сетевых git-операций (0 — без таймаута).
      ...(config.gitConfig?.cloneTimeoutMs !== undefined
        ? { cloneTimeoutMs: config.gitConfig.cloneTimeoutMs }
        : {}),
      ...(config.gitConfig?.fetchTimeoutMs !== undefined
        ? { fetchTimeoutMs: config.gitConfig.fetchTimeoutMs }
        : {}),
    },
  ));

  // SSH-ключи агентов (ADR-076 §T5): flat CRUD + nested-роуты агента.
  // Core — локальный single-user режим: guards не задаём (дефолт requireAuth).
  app.route('/api/v2/ssh-keys', createSshKeyRoutes(auth, sshKeyStore));
  app.route('/api/v2/agents/:agentId/ssh-keys', createAgentSshKeyRoutes(auth, sshKeyStore));

  // Queue
  app.route('/api/v2/queue', createQueueRoutes(
    auth, sessionManager, queueManager, eventBus, processMessage, () => getClient(),
    {
      // ADR-043 (гибрид): личность запроса из cookie-сессии (см. sessions выше).
      resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
      localOwnerResolver: deps.localOwnerResolver,
      // ADR-036: та же обфускация, что у `POST /sessions/:id/prompt`.
      obfuscate: (sessionId, message) =>
        orchestrator.obfuscateUserMessageForHistory(sessionId, message),
      // ADR-111 §detach: вклинивание из очереди — вмешательство пользователя,
      // поэтому блокирующие прогоны уходят в фон (как `steer` в prompt-роуте).
      // Гейт `background.enabled` читается живым геттером оркестратора.
      autoDetachOnSteer: ({ sessionId, enabled, reason }) => autoDetachOnSteer({
        orchestrator,
        sessionId,
        enabled: enabled ?? orchestrator.isBackgroundEnabled?.(),
        reason: reason ?? 'message',
        eventBus,
      }),
      // Журнал `scope:'queue'`: возврат в поле ввода, очистка очереди и перенос
      // «в разрыв» (инвариант 27 — мутации очереди видны другим клиентам).
      // Аудита нет — фабрика пропускает запись (graceful skip).
      ...(securityAudit ? { securityAudit } : {}),
      // Внутренние входы восстановления (`sessions/continue-work.ts`):
      // `POST /queue/:id/resume` — «Продолжить», тот же шов, что «Повторить».
      // Задаются здесь, а не в роуте: оркестратор живёт в точке сборки.
      workResume: {
        // Тело (указания ребёнку) передаётся только когда оно есть: пустой
        // объект неотличим от «никаких указаний», а лишний аргумент
        // раздувает контракт вызова.
        startSubagentResume: (sessionId, body) => (body
          ? orchestrator.startSubagentResume(sessionId, body)
          : orchestrator.startSubagentResume(sessionId)),
        replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
      },
    },
  ));

  // Updates (ADR-133): проверка по каналам и SSE-установка с admission-гейтом.
  app.route('/api/v2/updates', createUpdateRoutes(auth, dataDir, {
    updates: config.updatesConfig,
    audit: maintenanceAudit,
    // ADR-099: дочерний npm получает доверие CA и прокси-маршрут инстанса.
    npmEnvironment: resolveNpmInstallEnvironment,
  }));

  // PROP-135 Ф6b-1: профили и пулы исполнения (`/api/v2/execution/*`).
  // Только чтение состояния **этого** процесса + `drain`/`release` пулов
  // provisioner'а; адреса и токены пулов наружу не отдаются (инвариант 13).
  // Core — дефолтные guard'ы (`requireAuth`); managed backend передаст RBAC.
  app.route('/api/v2/execution', createExecutionRoutes(
    auth,
    {
      ...(deps.executionConfig ? { executionConfig: deps.executionConfig } : {}),
      executionRouter: deps.executionRouter,
    },
    {
      // Мутация пула (`drain`/`release`) → `execution.updated` (инстансный канал):
      // раздел «Исполнение» перечитывает пулы без перезагрузки страницы.
      onExecutionChanged: executionChangedPublisher(eventBus),
    },
  ));

  // ADR-091/ADR-092: обслуживание инстанса (backup/restore/doctor/migrate).
  // Standalone — дефолтные guard'ы (`requireAuth`); managed backend передаст RBAC (ADMIN).
  // ADR-097: при backend=postgres doctor/migrations ходят в БД через read-only
  // пробу (контекст собирается в режиме `skip` — миграции не применяются).
  const storageBackend = config.storageBackend ?? 'file';
  const withPostgresContext = storageBackend === 'postgres'
    ? async <T>(fn: (ctx: StorageContext) => Promise<T>): Promise<T> => {
        const ctx = await createStorageContextAsync('postgres', {
          dataDir,
          secretKey: config.secretKey,
          env: process.env,
          postgres: config.postgresConfig,
          postgresPassword: config.postgresPassword,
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
    auth,
    {
      dataDir,
      secretKey: config.secretKey,
      env: process.env,
      audit: maintenanceAudit,
      storageBackend,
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
    { maxUploadBytes: config.maxUploadBytes },
  ));

  // Журналы безопасности: аудит изменений политик + внешние запросы (egress).
  // ADR-036: плюс голый аудит LLM Gateway (`GET /api/v2/audit`,
  // `POST /api/v2/audit/revealed`) — тот же AuditLogger, что у оркестратора.
  app.route('/api/v2/audit', createAuditRoutes(auth, {
    securityAudit,
    egressRequests,
    // PROP-136 (слайс 136a): журнал исполнений команд (`/audit/commands`).
    commandAudit: deps.commandAuditLog,
    gatewayAudit: {
      auditLogPath: deps.gatewayAuditLogPath,
      logger: deps.gatewayAuditLogger,
      // ADR-148: проверка существования — только метаданные (история не нужна).
      sessionExists: async (sessionId: string) =>
        (await sessionManager.getSessionMeta(sessionId)) !== null,
    },
  }));

  // Логи сервисов (core|ui|backend) + полный payload-лог LLM (ADR-036).
  // В standalone файлов логов сервисов обычно нет — роут отдаёт пустой хвост
  // (не 404 «маршрут не найден»).
  app.route('/api/v2/logs', createLogsRoutes(auth, {
    logDir: resolveLogDir(),
    payloadLogPath: deps.gatewayPayloadLogPath,
  }, { missingFile: 'empty' }));

  // ADR-036: regex-паттерны детекции секретов LLM Gateway.
  app.route('/api/v2/gateway', createGatewayPatternsRoutes(auth, deps.gatewayPatternStore));

  // ADR-069/ADR-070: файлы контекста/промптов инстанца.
  app.route('/api/v2/context', createContextFileRoutes(auth, deps.contextFiles));

  // Конфигурация групп логирования (debug-раздел админки).
  app.route('/api/v2/admin/debug', createDebugRoutes(auth));

  // ADR-102 (волна 1): отчёты аналитики — только чтение. В standalone-режиме
  // единственный ключ → ADMIN, поэтому `resolveElevated` по умолчанию true (сквозной обзор).
  app.route('/api/v2/analytics', createAnalyticsRoutes(auth, {
    service: new AnalyticsService({ repo: analyticsRollups }),
  }));

  // Messages (batch operations)
  app.route('/api/v2/messages', createMessageRoutes(
    auth, sessionManager, () => getClient(),
    {
      // ADR-043 (гибрид): личность запроса из cookie-сессии (см. sessions выше).
      resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
      localOwnerResolver: deps.localOwnerResolver,
      // ADR-118 §4/§7: удаление сообщения публикует `message.deleted`.
      eventBus,
      // ADR-115: удаление сообщения снимает ссылки на объекты вложений (`blob_refs`).
      ...(deps.storageContext ? { blobRefs: deps.storageContext.blobRefs } : {}),
    },
  ));

  // Settings (runtime-настройки для UI, раздел «Проекты»)
  app.route('/api/v2/settings', createSettingsRoutes(auth, {
    settingsStore,
    fallbackWorkspace: defaultWorkingDir,
    // ADR-075: дефолт политики workspace вне root (config/env) для GET/DELETE-сброса.
    fallbackWorkspaceOutsideRootPolicy: config.workspaceOutsideRootPolicy ?? 'confirm',
    // ADR-135: runtime-каталог профилей исполнения — config-уровень (база) и
    // секция, с которой работает процесс (`restartRequired`).
    fallbackExecution: deps.fallbackExecutionConfig,
    getRunningExecution: () => deps.executionConfig,
    /** ADR-075: live-применение политики без рестарта (роуты проектов читают её на каждом запросе). */
    onWorkspacePolicyChange: (policy) => { effectiveWorkspaceOutsideRootPolicy = policy; },
    // Агент по умолчанию при первом развёртывании (config.yaml не задаёт — DEFAULT_AGENT_ID).
    fallbackDefaultAgent: DEFAULT_AGENT_ID,
    // Модель по умолчанию: fallback из config.yaml (пара — только если заданы оба
    // поля); runtime-значение приоритетнее. Валидация — фактическое наличие
    // провайдера в каталоге и модели `provider/model`.
    fallbackDefaultModel: configDefaultModel(),
    // Смена дефолтной пары (`PUT`/`DELETE /settings/default-model`) — тоже мутация
    // каталога: публикуем `models.updated` с `action: 'default'`, иначе бейдж
    // `isDefault` и селект модели в другом клиенте живут старой парой до
    // перезагрузки страницы. `pair === null` — сброс к config-дефолту
    // (провайдер/модель в payload не передаём: это «изменение целиком»).
    onDefaultModelChange: (pair) => modelsChangedPublisher(eventBus)(
      pair ? { action: 'default', provider: pair.provider, modelId: pair.model } : { action: 'default' },
    ),
    // ADR-135: сохранение/сброс runtime-каталога профилей исполнения —
    // `execution.updated` (инстансный канал): селекторы профиля (агент/проект/
    // сессия) и раздел «Исполнение» перечитывают каталог без перезагрузки.
    onExecutionChanged: executionChangedPublisher(eventBus),
    // Политики MCP (`tools-policy`/`mcp-policy`/`mcp-network-policy`/
    // `tools-disabled`) меняют **эффективный** MCP-скоуп — публикуем то же
    // `mcp.updated` с `action: 'policy'`: панели MCP, «Отключённые инструменты»
    // и статистика перечитывают значения без перезагрузки страницы.
    onMcpPolicyChanged: mcpChangedPublisher(eventBus),
    validateDefaultModel: async (pair) => {
      const provider = await providerStore.load(pair.provider);
      if (!provider) return `провайдер "${pair.provider}" не найден`;
      const model = await modelStore.load(`${pair.provider}/${pair.model}`);
      if (!model) return `модель "${pair.provider}/${pair.model}" не найдена`;
      return true;
    },
    // ADR-072 Ф2: дефолты из config.yaml (без runtime) — для GET/DELETE-сброса к умолчанию.
    fallbackLlmGateway: config.gatewayConfig ? {
      enabled: config.gatewayConfig.enabled,
      inputMode: config.gatewayConfig.inputMode,
      logPayloads: config.gatewayConfig.logPayloads,
      rateLimit: {
        userPerMinute: config.gatewayConfig.rateLimit?.userPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.userPerMinute,
        providerPerMinute: config.gatewayConfig.rateLimit?.providerPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.providerPerMinute,
      },
    } : undefined,
    fallbackSecurity: {
      protectedPaths: { enabled: config.securityConfig?.protectedPaths?.enabled ?? true },
      askTimeoutMs: (config.securityConfig as (SecurityConfig & { askTimeoutMs?: number }) | undefined)?.askTimeoutMs,
    },
    // ADR-023: база `security.promptInjection` (config.yaml) — GET/DELETE и env-резолвер.
    fallbackPromptInjection: config.securityConfig?.promptInjection,
    // ADR-036: live-применение тумблера LLM Gateway из UI — без рестарта сервера.
    onLlmGatewayChange: async (runtime) => {
      const merged = mergeLlmGatewayConfig(config.gatewayConfig, runtime);
      orchestrator.setGatewayConfig(merged);
    },
    // Live-применение тумблера защищённых путей + таймаута подтверждения из UI —
    // без рестарта сервера.
    onSecurityChange: async (runtime) => {
      const merged = mergeSecurityConfig(config.securityConfig, runtime);
      if (merged) {
        // ADR-023: env `SYNTH_SECURITY_PROMPT_INJECTION_*` перекрывает runtime/config.
        merged.promptInjection = resolvePromptInjection(
          config.securityConfig?.promptInjection,
          runtime.promptInjection,
        ).config;
      }
      orchestrator.setSecurityConfig(merged);
      if (merged?.askTimeoutMs !== undefined) {
        orchestrator.setDefaultPermissionTimeout(merged.askTimeoutMs);
      }
    },
    // ADR-071 §2.3: live-применение политики встроенных инструментов из админки.
    fallbackToolsPolicy: config.toolsPolicy ?? 'auto',
    onToolsPolicyChange: async (policy) => {
      orchestrator.setToolsPolicy(policy);
    },
    // Режим предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`):
    // дефолты config.yaml + live-применение runtime-настройки из админки.
    fallbackToolsMode: config.toolsConfig?.mode ?? 'auto',
    fallbackToolsModeThreshold: config.toolsConfig?.modeThreshold ?? 50_000,
    fallbackToolsMaxLoaded: config.toolsConfig?.maxLoaded ?? 30,
    onToolsModeChange: async (settings) => {
      orchestrator.setToolsMode(settings.toolsMode);
      orchestrator.setToolsModeThreshold(settings.modeThreshold);
      orchestrator.setToolsMaxLoaded(settings.maxLoaded);
    },
    // ADR-071 §2.3: live-применение политики MCP-инструментов из админки.
    fallbackMcpPolicy: config.mcpPolicy ?? 'auto',
    onMcpPolicyChange: async (policy) => {
      orchestrator.setMcpPolicy(policy);
    },
    // ADR-071 §2.6: live-применение instance-wide отключения инструментов.
    fallbackToolsDisabled: config.toolsDisabled ?? { capabilities: [], tools: [] },
    onToolsDisabledChange: async (disabled) => {
      orchestrator.setToolsDisabled(disabled);
    },
    knownTools: () => toolRegistry.list().map((tool) => ({
      name: tool.name,
      capabilities: [...tool.capabilities],
    })),
    // ADR-071 §2.3.1: дефолт config.yaml для GET/DELETE-сброса политики.
    fallbackMcpNetworkPolicy: config.mcpNetworkPolicy,
    // ADR-071 §2.3.1: отдельный колбэк не нужен — `McpManager` резолвит политику
    // из стора при каждом connect/probe (live, без стартового снимка).
    // Egress: дефолты config.yaml для GET/DELETE-сброса + аудит изменений.
    fallbackEgressTools: config.egressConfig?.tools,
    fallbackEgressWebhooks: config.egressConfig?.webhooks,
    // ADR-099: прокси — config-уровень, runtime-override и файл пароля.
    fallbackProxy: config.proxyConfig,
    // ADR-099: TLS/CA — config-уровень (read-only в UI; runtime — bootstrap).
    fallbackTls: config.securityConfig?.tls,
    dataDir,
    // PROP-145 (фаза 5c): пароли прокси — в vault (источник истины),
    // файл `secrets/proxy-password` остаётся материализацией для старта прокси.
    secrets: deps.storageContext.secrets,
    env: process.env,
    securityAudit,
    onEgressChange: () => {
      // Live: резолвер/web_fetch/web_search/skills/instructions читают стор на
      // каждую операцию — отдельная переконфигурация не нужна.
    },
    // ADR-089: дефолт config.yaml для GET/DELETE-сброса раздела «События».
    fallbackEvents: config.eventsConfig,
    // ADR-089: live-применение runtime-настроек «События» — Router/funnel/pruner
    // переконфигурируются без рестарта.
    onEventsChange: (effective) => {
      setEventsSettings(effective);
      eventRouter.updateConfig({
        allowedSources: effective.allowedSources,
        defaultMode: effective.defaultMode,
        defaultEphemeralTtl: effective.ephemeralTtl,
        autoBind: effective.autoBind,
        autoBindAgentTemplate: effective.autoBindAgentTemplate,
      });
      requestSessionService.updateConfig({
        defaultEphemeralTtl: effective.ephemeralTtl,
        unknownAgentTemplate: effective.unknownAgentTemplate,
        identityMap: effective.identityMap,
      });
    },
    // ADR-084: дефолт config.yaml для GET/DELETE-сброса decision-слоя.
    fallbackDecision: config.decisionConfig,
    // ADR-084: live-применение runtime-настроек decision-слоя — микро-каскад и
    // роутер читают конфиг геттером оркестратора; события — геттером выше.
    onDecisionChange: (effective) => {
      deps.setDecisionSettings(effective);
      orchestrator.setDecisionConfig(effective);
    },
    protectedPathsStore,
  }));

  // ADR-094: админ-раздел «Наблюдаемость» — runtime-настройки `metrics.enabled`
  // (применяются рестартом), live-статус и bearer-токен `/metrics` (write-only,
  // применяется сразу). Core: чтение/мутации — `requireAuth` (single-user).
  app.route('/api/v2/settings', createMetricsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      dataDir,
      // PROP-145 (фаза 5c): токен `/metrics` — в vault (источник истины),
      // файл остаётся материализацией для синхронного чтения.
      secrets: deps.storageContext.secrets,
      configEnabled: config.metricsConfig?.enabled ?? false,
      runningEnabled: ctx.metrics.runningEnabled,
      getRegistry: ctx.metrics.getRegistry,
      getReadiness: ctx.metrics.getReadiness,
      getStorageBackend: () => ctx.metrics.storageBackend,
      getUptimeSec: ctx.metrics.getUptimeSec,
      version: SYNTH_VERSION,
    },
  ));

  // ADR-133: админ-раздел «Обновления» — runtime-тумблер автопроверки
  // (`updates.check`). Применяется сразу (планировщик перечитывает значение).
  // Core: чтение/мутации — `requireAuth` (single-user).
  app.route('/api/v2/settings', createUpdatesSettingsRoutes(
    { requireAuth: auth.requireAuth },
    { settingsStore, dataDir, config: config.updatesConfig, env: process.env },
  ));

  // PROP-132 (Ф3в): настройки терминалов — мастер-выключатель, восстановление
  // из снимков и параметры выполнения (`idleMinutes`/`maxPerProject`/
  // `maxPerInstance`/`shell`/`auditInput`). Применяются **сразу**
  // (`setEnabled`/`setAutoRestore`/`setLimits`/`setDefaultShell`/
  // `setAuditInput` — рестарт не нужен).
  // Core: чтение/мутации — `requireAuth` (single-user).
  app.route('/api/v2/settings', createTerminalSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      ...(config.terminalConfig ? { config: config.terminalConfig } : {}),
      terminalService: deps.terminalService,
      env: process.env,
    },
  ));

  // ADR-115: админ-раздел «Вложения» — runtime-настройки мультимодального
  // ввода (`/api/v2/settings/attachments`). Применяются **сразу** (сервис
  // вложений, промпт и GC читают резолвер на каждый вызов). Core —
  // `requireAuth` (single-user).
  app.route('/api/v2/settings', createAttachmentsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.attachmentsConfig,
      live: deps.attachmentsSettings,
      securityAudit,
      env: process.env,
      // ADR-115: проверка `modalityModels` по каталогу (провайдер + модель +
      // модальности модели) — до записи runtime-патча.
      lookupModel: createModalityModelLookup({ providers: providerStore, models: modelStore }),
    },
  ));

  // Политика ограничения контекстного окна (`context.windowPolicy`):
  // `off` | `warn` | `enforce`; применяется сразу (оркестратор читает резолвер
  // перед каждым LLM-вызовом). Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createContextWindowSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.contextConfig?.windowPolicy,
      live: deps.contextWindowSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // Бюджет промпта саб-агента (`agents.subagentMaxInputTokens`): instance-wide,
  // 0 — без лимита; применяется к следующим прогонам без рестарта. Core — `requireAuth`.
  app.route('/api/v2/settings', createAgentsLimitsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.agentsConfig?.subagentMaxInputTokens,
      live: deps.subagentMaxInputTokensSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`):
  // import/export/fork/merge, 0 — без лимита; применяется к следующим запросам
  // без рестарта (лимитер читает резолвер на каждый запрос). Core — `requireAuth`.
  app.route('/api/v2/settings', createRequestLimitsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.limitsConfig?.sessionOpsPerMinute,
      live: deps.sessionOpsPerMinuteSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // ADR-157: бюджеты на пользователя/проект по стоимости и токенам.
  // `GET/PUT/DELETE /settings/budgets` + `GET /settings/budgets/usage`.
  // Core-контур: чтение и запись под `requireAuth` (ADMIN/LEAD-разграничение
  // добавляет монтирующая сторона — managed backend передаёт `readGuard`/
  // `writeGuard`); правила применяются сразу (`restartRequired: false`).
  app.route('/api/v2/settings', createBudgetSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      budgets: deps.budgetService,
      securityAudit,
    },
  ));

  // Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`): TTL выдаваемого
  // cookie — целое 1…525600 мин; применяется к **новым** логинам без рестарта
  // (живое состояние — у `createLocalAuth`). Core — `requireAuth`.
  app.route('/api/v2/settings', createAuthSessionSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.sessionMaxAgeMinutes,
      live: ctx.sessionMaxAge,
      securityAudit,
      env: process.env,
    },
  ));

  // Дефолты оптимизации контекста для новых сессий (`context.defaults`):
  // runtime-патч поверх config.yaml, применяется сразу (менеджер сессий читает
  // резолвер при создании). Существующие сессии не меняются. Core — `requireAuth`.
  app.route('/api/v2/settings', createContextDefaultsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.contextConfig?.defaults,
      live: deps.contextDefaultsSettings,
      securityAudit,
    },
  ));

  // Instance-wide лимиты заметок сессии (`context.stickyNotes`): максимум
  // заметок и символов. Runtime-патч поверх config.yaml, применяется сразу
  // (core-фабрика сессий читает резолвер на операцию). Core — `requireAuth`.
  app.route('/api/v2/settings', createStickyNotesSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.contextConfig?.stickyNotes,
      live: deps.stickyNotesLimitsSettings,
      securityAudit,
    },
  ));

  // Instance-wide лимиты проектных инструкций (`instructions`): кап merged-цепочки
  // AGENTS.md и lazy-подкаталогов. Runtime-патч поверх config.yaml, применяется
  // сразу (оркестратор читает резолвер на каждый ход). Core — `requireAuth`.
  app.route('/api/v2/settings', createInstructionsSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.instructionsConfig
        ? {
            maxChars: config.instructionsConfig.maxChars,
            lazyMaxChars: config.instructionsConfig.lazy.maxChars,
            totalMaxChars: config.instructionsConfig.totalMaxChars,
          }
        : undefined,
      live: deps.instructionsLimitsSettings,
      securityAudit,
    },
  ));

  // PROP-124: режим инстанса для SSH-ключей (`ssh.mode`): `tools`|`agent`.
  // Runtime-override поверх config.yaml, применяется сразу (без рестарта).
  // Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createSshSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.sshConfig?.mode,
      live: deps.sshModeSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // Этап 1 roadmap 0.13 (блок 4): настройки секции `background` (реестр фоновых
  // прогонов) — тумблер, лимиты, предел лога, retention. Применяются **сразу**:
  // сервисы и pruner'ы читают живой резолвер на каждый запуск/тик.
  // Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createBackgroundSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.backgroundConfig,
      live: deps.backgroundSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // ADR-149 (остаток п.2): настройки секции `recovery` (бюджет
  // автовосстановления прерванных ходов: мастер-выключатель, попытки на ход,
  // детект crash-loop). Применяются при **следующем** старте процесса:
  // бюджет читается один раз в boot-контуре (`resolveRecoveryBudgetFrom`) →
  // `restartRequired: true` (инвариант 24).
  // Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createRecoverySettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.recoveryConfig,
      securityAudit,
      env: process.env,
    },
  ));

  // Журнал решений по подтверждениям прав — настройки секции `audit`
  // (`permission.mode`/`permission.retentionDays`): режим `decisions` (только
  // вопросы человеку) | `all` (ещё и автоматические решения по правилам) и
  // срок хранения записей. Применяются **сразу** (`refresh()` живого
  // состояния + retention-прогон журнала — рестарт не нужен).
  // Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createAuditSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      live: deps.auditSettings,
      securityAudit,
      env: process.env,
    },
  ));

  // Правила подтверждений **по умолчанию** (`/settings/permissions`):
  // runtime-карта `permission.rules` поверх `config.permission.rules`
  // (runtime заменяет карту целиком, `{}` — «правил нет»). Применяются
  // **сразу**: живое состояние читает оркестратор, а `PUT`/`DELETE`
  // переставляют дефолт (`setDefaultPermissionRules`) — без рестарта.
  // Снимок `settings.permission` существующих сессий не перезаписывается.
  // `askTimeoutMs` секцией не управляется (это `/settings/security`).
  // Core — `requireAuth` (single-user).
  app.route('/api/v2/settings', createPermissionSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      settingsStore,
      config: config.permissionConfig,
      live: deps.permissionSettings,
      onRulesChange: (rules) => {
        orchestrator.setDefaultPermissionRules(rules);
      },
      securityAudit,
    },
  ));

  // ADR-115: staging-загрузка без сессии — `POST /api/v2/attachments`
  // (шлюзы/пайплайны). Core — `requireAuth` (single-user). Объект не привязан
  // к сессии: без ссылки `blob_refs` живёт `attachments.gcDays` до GC.
  // Квота staging-загрузок на владельца (находка аудита раунда 4 §7) считается по
  // учёту ссылок `blob_refs`; владелец — текущий пользователь или `local`.
  if (deps.storageContext) {
    const stagingAttachmentConfig = (): AttachmentsConfig =>
      deps.attachmentsSettings.getConfig();
    app.route('/api/v2/attachments', createStagingAttachmentRoutes(
      { requireAuth: auth.requireAuth, getCurrentUser: auth.getCurrentUser },
      {
        service: new AttachmentService({
          blobs: deps.storageContext.blobs,
          config: stagingAttachmentConfig,
          thumbnails: deps.attachmentThumbnails,
          blobRefs: deps.storageContext.blobRefs,
        }),
        config: stagingAttachmentConfig,
      },
    ));
  }

  // ADR-090 (Ф5б-2): runtime-настройки слоя плагинов
  // (`/api/v2/settings/plugins`). `restartRequired` — всегда true: рантайм
  // плагинов и хост собираются при старте (инвариант 24). Core — `requireAuth`.
  app.route('/api/v2/settings', createPluginSettingsRoutes(
    { requireAuth: auth.requireAuth },
    {
      config: mergePluginsConfig(config.pluginsConfig, {}),
      settings: settingsStore,
      running: deps.pluginRuntime.config,
      // Долги Д3: бюджеты применяются живьём, остальные ключи — рестартом.
      onPluginsChange: (effective) => {
        deps.orchestrator.setPromptBlockMaxChars(effective.promptBlockMaxChars);
        deps.orchestrator.setLlmFilterTimeoutMs(effective.llmFilterTimeoutMs);
      },
    },
    {
      readGuard: auth.requireAuth,
      // Инвариант 27: смена политики слоя плагинов (`PUT|DELETE /settings/plugins`)
      // публикует `plugins.updated { action: 'policy' }`.
      onPluginsChanged: pluginsChangedPublisher(eventBus),
    },
  ));

  // Словари классификации: чтение — все аутентифицированные, запись/сброс —
  // аутентификация (в standalone достаточно --api-key, локальный режим).
  // Модуль общий с backend, отличается только writeGuard. Порт — из контекста хранения.
  app.route('/api/v2/dictionaries', createDictionaryRoutes(auth, dictionaries, {
    onDictionariesChanged: dictionariesChangedPublisher(eventBus),
  }));

  // MCP (probe подключения к серверу)
  app.route('/api/v2/mcp', createMcpRoutes(auth, { mcpManager }));

  // ADR-071 §2.5: единый реестр MCP-серверов — та же core-фабрика, что и в
  // managed (legacy `/servers*`, `/session/:id`, `/registry*`). В standalone
  // реестр — **источник истины**: серверы из `config.mcpServers` сидируются в
  // него при старте, менеджер заполняется его картами, любая правка реестра
  // перечитывает их (`syncMcpManagerFromRegistry`).
  app.route('/api/v2/mcp', createMcpRegistryRoutes(
    { requireAuth: auth.requireAuth },
    mcpManager,
    sessionManager,
    {
      registry: deps.mcpRegistryStore,
      // PROP-154: архив проекта — read-only (проектные записи реестра → 409).
      projectStore,
      // ADR-071 §2.3.1: сетевая политика MCP — живая (runtime-настройка из
      // админки поверх config.yaml).
      getNetworkPolicy: () => egressResolver.resolveMcp(),
      // ADR-105 (Ф3): порт слоя внешних доступов — право привязать доступ к
      // коннектору проверяется на границе (инвариант 16).
      credentials: deps.storageContext.externalCredentials,
      // PROP-145 (шаг 2a): порт секретов — право использовать секрет vault,
      // на который ссылается запись (`auth.kind: 'secret'`), проверяется на границе.
      secrets: deps.storageContext.secrets,
      // PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) — решение по
      // цели `secret` может запретить/потребовать подтверждение поверх базового
      // права; выключен — поведение не меняется.
      ...(deps.secretAuthority ? { authority: deps.secretAuthority } : {}),
      // PROP-145 (шаг 3a): журнал `scope:'vault'`/`scope:'mcp'` — перенос
      // plaintext `config.env` в vault (`POST /registry/migrate-env`).
      ...(securityAudit ? { securityAudit } : {}),
      // Standalone — single-user инстанс (ADR-079): право участника проекта
      // не сужается (единственный владелец — локальный пользователь).
      canEditProject: async () => true,
      // PROP-146: видимость проектных записей реестра — тот же standalone-дефолт
      // (пользователь один, его проекты ему доступны).
      canReadProject: async () => true,
      // Переподключение сервера (`POST /servers/:name/reconnect`) — снять и
      // заново зарегистрировать MCP-инструменты в общем реестре.
      toolRegistry,
      // Мутация реестра MCP → `mcp.updated` (инстансный канал): панели MCP и
      // селекторы серверов перечитывают состав без перезагрузки страницы.
      onMcpChanged: mcpChangedPublisher(eventBus),
      // Смена MCP-скоупа сессии (`PUT /session/:sessionId`) — `session.updated` в
      // канал этой сессии (тот же путь, что у тула `synth_mcp_enable`).
      eventBus,
    },
  ));

  // ADR-105 (Ф4): HTTP-контур слоя внешних доступов. Standalone: единственный
  // владелец — локальный пользователь (`owner.kind='local'`, инвариант 19),
  // он же ADMIN — правило изменения записи реестра MCP не сужается.
  app.route('/api/v2/oauth', createOAuthRoutes(
    { requireAuth: auth.requireAuth },
    {
      credentials: deps.storageContext.externalCredentials,
      service: deps.oauthCredentialService,
      providers: deps.oauthProviders,
      // ADR-105 (Ф4): журнал операций со слоем доступов (привязка к коннектору).
      audit: deps.storageContext.credentialAudit,
      ownerKind: 'local',
      // Выдача/отзыв/refresh/привязка доступа — `credentials.updated` в инстансный
      // канал шины: раздел «Внешние доступы» перечитывает список без перезагрузки
      // страницы (токенов в payload нет).
      onCredentialsChanged: credentialsChangedPublisher(eventBus),
      resolveActor: (c) => {
        const user = c.get('user') as { id?: string; roles?: string[] } | undefined;
        return { userId: user?.id ?? 'local', roles: user?.roles ?? ['ADMIN'] };
      },
      bindConnector: async ({ connectorId, credentialId }) => {
        await bindCredentialToConnector({
          registry: deps.mcpRegistryStore,
          connectorId,
          credentialId,
          canModify: () => true,
        });
        // ADR-071 §2.5 / ADR-105 §5: реестр — источник истины для конфигурации
        // серверов и в standalone. Без синхронизации менеджер остался бы со
        // старым конфигом (без `auth: { kind: 'credential' }`).
        await syncMcpManagerFromRegistry(mcpManager, deps.mcpRegistryStore);
      },
    },
  ));

  // PROP-145 (шаг 2b): HTTP-контур единого слоя секретов («Секреты»).
  // Standalone — единственный пользователь инстанса владеет всеми сущностями
  // (ADR-079, инвариант 19), поэтому право на проект не сужается; instance-скоуп
  // остаётся за `ADMIN` (локальный ключ выдаёт именно её). Значение не отдаётся
  // ни одним ответом: наружу идёт `VaultSecretMeta` с необратимой маской.
  app.route('/api/v2/secrets', createSecretsRoutes(
    { requireAuth: auth.requireAuth },
    deps.storageContext.secrets,
    {
      // Ссылки из потребителей: реестр MCP (`config.auth.kind: 'secret'`,
      // `envSecrets`), конфиги провайдеров (`apiKeyRef`), SSH-ключи и подписки
      // webhooks (`secretRef`), системные записи по имени и ссылки сессий
      // (`obfuscationRefs`). Читаются только метаданные — значений нет.
      mcpRegistry: deps.mcpRegistryStore,
      sshKeys: deps.storageContext.sshKeys,
      webhooks: deps.storageContext.webhooks,
      providers: providerStore,
      sessions: sessionManager,
      // PROP-154: мутации секретов проектного скоупа в архивном проекте — 409.
      projectStore,
      // Журнал безопасности `scope:'vault'` (значений секретов в записях нет).
      securityAudit,
      // Каталог данных и эффективный ключ — ротация мастер-ключа (`synth secrets
      // rotate` тем же кодом) и источник ключа в `GET /secrets/status`.
      dataDir,
      ...(config.secretKey !== undefined ? { secretKey: config.secretKey } : {}),
      env: process.env,
      // PROP-145: ротация — storage-aware через порты слоя хранения (vault,
      // SSH-ключи, внешние доступы, подписки webhooks): backend хранения не
      // важен, поэтому файловый и БД-контуры идут одним путём.
      storage: deps.storageContext,
      // Право участника проекта в standalone не сужается (пользователь один).
      canReadProject: async () => true,
      canEditProject: async () => true,
      // ADR-153 §5: переименование записи распространяется на историю сессий —
      // тот же шов (`security/secret-rename.ts`), что у тула `synth_secret_update`.
      secretRename: createSecretRenameService({
        sessions: sessionManager,
        eventBus,
        ...(securityAudit ? { audit: securityAudit } : {}),
      }),
      // ADR-151/PROP-145: слой секретов изменился (`secrets.updated`, инстансный
      // канал) — панель «Секреты» перечитывает списки у всех клиентов без
      // перезагрузки страницы. В payload события — только вид мутации (`{ action }`).
      onSecretsChanged: secretsChangedPublisher(eventBus),
    },
  ));

  // ADR-089: приём внешних событий (ingress), биндинги и журнал. `GET /` не
  // определяется — SSE-хаб на `/api/v2/events` регистрируется ниже.
  app.route('/api/v2/events', createEventRoutes(
    auth,
    {
      ingress: eventIngress,
      bindingStore: eventBindingStore,
      journal: eventJournal,
      routeRuleStore,
      apiKeyStore: eventApiKeyStore,
    },
    {
      resolveAgentTemplate,
      // ADR-148: существование сессии — метаданные.
      sessionExists: async (id) => (await sessionManager.getSessionMeta(id)) !== null,
      // PROP-154: биндинг/правило, адресующее архивную сессию/проект → 409.
      projectStore,
      sessions: sessionManager,
      // ADR-089/ADR-052: per-key rate limit и мастер-выключатель приёма (live).
      getKeyRateLimitPerMinute: () => getEventsSettings().keyRateLimitPerMinute,
      isEnabled: () => getEventsSettings().enabled,
      // ADR-089/ADR-052: приём события по API-ключу привязки.
      resolveApiKeySecret: async (raw) => {
        const resolved = await eventApiKeyStore.resolveBySecret(raw);
        if (!resolved) return null;
        const binding = await eventBindingStore.get(resolved.credential.bindingId);
        if (!binding) return null;
        return { binding, credential: resolved.credential };
      },
      touchApiKey: (id) => eventApiKeyStore.touch(id),
      // Инвариант 27: реестр приёма событий изменился (`events.updated`,
      // инстансный канал) — второй клиент перечитывает привязки, их ключи и
      // правила без перезагрузки страницы. Секрета ключа в payload нет.
      onEventsChanged: eventsChangedPublisher(eventBus),
    },
  ));

  // ADR-051 (срез) / ADR-089: CRUD расписаний и принудительный запуск.
  // ADR-052: `resolveSessionProject` — проектная проекция `bound`/`queue`-целей.
  app.route('/api/v2/schedules', createSchedulerRoutes(
    auth,
    { scheduleStore, scheduler: schedulerService, jobStore },
    {
      // ADR-148: проектная проекция — только `projectId`.
      resolveSessionProject: async (id) =>
        (await sessionManager.getSessionMeta(id))?.projectId,
      // PROP-154: архив проекта/сессии — read-only (409 до записи).
      projectStore,
      sessions: sessionManager,
    },
  ));

  // PROP-141 (этап 5, B-2): HTTP-контур таймеров и будильников.
  // Standalone — дефолтные guard'ы (`requireAuth`); доступ к проекту не
  // разграничивается (пользователь инстанса один, ADR-079). Движок не создан
  // в деградированном режиме хранилища — тогда контура нет (404), как у
  // фоновых прогонов.
  if (deps.timerService) {
    app.route('/api/v2/timers', createTimerRoutes(
      auth,
      {
        timerService: deps.timerService,
        timers: deps.storageContext.timers,
        firings: deps.storageContext.timerFirings,
      },
      {
        // Проект таймера выводится из сессии (инстансных автоматизаций нет).
        // ADR-148: только `projectId` — метаданные.
        resolveSessionProject: async (id) =>
          (await sessionManager.getSessionMeta(id))?.projectId,
        // PROP-154: архив проекта/сессии — read-only (409 до записи).
        projectStore,
        sessions: sessionManager,
      },
    ));
  }

  // ADR-051/ADR-100: API пайплайнов — определения (ставит установщик пакета),
  // экземпляры и ручной запуск. Standalone — дефолтные guard'ы (`requireAuth`).
  app.route('/api/v2/pipelines', createPipelinesRoutes(auth, { pipelines }));

  // ADR-101 (Э6): пайплайны проекта (черновик/публикация), прогоны и журнал,
  // HITL-действия и шаблоны инстанса (инстанцирование в проект).
  // Standalone — дефолтные guard'ы (`requireAuth`); права на проект в
  // standalone не разграничиваются (единственный пользователь инстанса).
  app.route('/api/v2', createPipelineProjectRoutes(
    auth,
    {
      pipelines: deps.storageContext.projectPipelines,
      runs: deps.storageContext.pipelineRuns,
      engine: deps.pipelineEngine,
      projects: projectStore,
      templates: pipelines,
      // ADR-101: общий реестр активных прогонов (soft-lock + отмена) —
      // тот же экземпляр, что у встроенных тулов агента.
      runControl: deps.pipelineRunControl,
      // ADR-116: раздача артефактов прогона (blob-порт).
      artifacts: deps.pipelineArtifacts,
      // ADR-115 × ADR-101: вложения прогона — проверка ссылок в теле запуска
      // (тот же сервис вложений, что у приёма событий) и учёт в `blob_refs`.
      attachments: deps.pipelineAttachments,
      blobRefs: deps.storageContext.blobRefs,
      // ADR-042: пайплайны/прогоны/шаблоны удалённого проекта проксируются
      // на сервер (managed backend `getRemoteClient` не передаёт).
      getRemoteClient: () => getClient(),
      // ADR-101 (авторство) × ADR-118 (инвариант 27): авторство пайплайна видно
      // другому клиенту — `pipeline.updated` в канал проекта (ADR-162)
      // (пайплайн — ресурс проекта, ADR-014), как `worktree.updated`.
      events: { eventBus },
    },
  ));

  // PROP-096/097: HTTP-контур единого реестра фоновых прогонов (список,
  // деталь, лог, остановка, удаление). Standalone — дефолтные guard'ы
  // (`requireAuth`), правило доступа — standalone-предикат (единственный
  // пользователь инстанса — владелец, ADR-079). Сервисы фоновой работы в
  // деградированном режиме хранилища не создаются — тогда контура нет.
  if (deps.backgroundService && deps.processService) {
    app.route('/api/v2/processes', createProcessRoutes(
      auth,
      {
        backgroundRuns: deps.storageContext.backgroundRuns,
        background: deps.backgroundService,
        processes: deps.processService,
        sessionManager,
        // ADR-111 §detach: блокирующие (foreground) прогоны видны во вкладке
        // «Процессы» и останавливаются отдельно. Seam'ы читают **живой**
        // реестр оркестратора (ленивый геттер, не снимок): прогоны
        // регистрируются/снимаются на каждом ходу.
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
          // Лог есть только у шелла (у саб-агента — история дочерней сессии).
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
        // ADR-089 (standalone): нормализация legacy-владельца локального
        // профиля (UUID `ProfileData.id`) к `local` — иначе такие сессии были бы
        // не видны в списке прогонов.
        localOwnerResolver: deps.localOwnerResolver,
        // ADR-043 (гибрид): личность запроса из cookie-сессии (см. sessions выше).
        resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
        // PROP-154: мутации прогона в архивной сессии/проекте — 409.
        projectStore,
      },
    ));
  }

  // PROP-132 (Ф3б): HTTP-контур интерактивных терминалов
  // (`/api/v2/terminals*`): список, создание, снимок, правка, закрытие,
  // вывод (снимок + NDJSON-поток), ввод и размер. Права — по правилам
  // проекта; в standalone пользователь один (ADR-079), поэтому проектная
  // роль не сужается — так же, как у FS/git-роутов выше.
  //
  // Сервис терминалов собирается в `deps.ts` (Ф3в): один экземпляр на
  // процесс, мастер-выключатель `terminal.enabled` (`/api/v2/settings/terminal`)
  // и остановка на graceful shutdown — там.
  app.route('/api/v2/terminals', createTerminalRoutes(
    { requireAuth: auth.requireAuth },
    {
      terminal: deps.terminalService,
      projects: projectStore,
      // ADR-148: роуты терминалов читают только `worktree`/`projectId`/`id`.
      sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    },
    {
      getCurrentUserId: () => LOCAL_USER_ID,
      // Standalone — единственный пользователь инстанса (ADR-079): владелец
      // всех локальных сущностей, проектная проекция не разграничивается.
      canReadProject: async () => true,
      canEditProjectContent: async () => true,
      workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
    },
  ));

  // ADR-086 §5: установка пакетов (скиллы/MCP/агенты/пайплайны) и реестр установок; standalone —
  // `requireAuth` (локальный владелец ADMIN): установка — scope `automation:install` для service-key (ADR-052).
  app.route('/api/v2/packs', createPacksRoutes(
    auth,
    {
      packs,
      pipelines,
      skills: skillService,
      mcpRegistry: deps.mcpRegistryStore,
      agents: agentStore,
      roleFiles: deps.contextFiles,
      routes: routeRuleStore,
      // ADR-106 Ф5: контент полномочий пакета активируется при одобрении и снимается при снятии.
      authorityPolicy: deps.storageContext.authorityPolicy,
      registerAgent: (agent) => agentRegistry.register(agent),
      unregisterAgent: (id) => agentRegistry.unregister(id),
      // ADR-163: секретный доступ MCP-серверов пакета — секреты только в vault (`provides.mcp[].auth` —
      // ссылка по имени); после правок реестра MCP менеджер перечитывает карты, в журнал — без значений.
      secrets: deps.storageContext.secrets,
      syncMcpManager: () => syncMcpManagerFromRegistry(mcpManager, deps.mcpRegistryStore),
      ...(securityAudit ? { securityAudit } : {}),
    },
    {
      // Инвариант 27: успешная мутация реестра пакетов видна второму клиенту
      // (раздел «Аддоны» перечитывает реестр без перезагрузки страницы).
      onPacksChanged: packsChangedPublisher(eventBus),
    },
  ));

  // PROP-165 §3: прокси UI-панелей аддонов (`/api/v2/addons/:name/ui/*`); токен пака — vault-секрет.
  mountAddonUiRoutes(app, auth, { packs, secrets: deps.storageContext?.secrets });

  // ADR-090 (Ф5б-2): управление плагинами — список/деталь,
  // установка из источника (standalone: `localInstall: true` — каталог/архив/
  // npm/url), подтверждение карантина, активация/деактивация и снятие.
  // Standalone — дефолтные guard'ы (`requireAuth`; единственный пользователь
  // инстанса — владелец, ADR-079). `update` — 501 (долги Д2).
  app.route('/api/v2/plugins', createPluginsRoutes(
    auth,
    {
      runtime: deps.pluginRuntime,
      config: mergePluginsConfig(config.pluginsConfig, {}),
      settings: settingsStore,
      localInstall: true,
      // Ф7 (ADR-090): реестр service-key — для выдачи server-scoped токена
      // плагину (`POST /api/v2/plugins/token`).
      serviceKeys: deps.storageContext.serviceKeys,
      // Ф7: серверная политика (allow-list) из работающего рантайма.
      serverPolicy: () => resolvePluginServerPolicy(deps.pluginRuntime.config),
    },
    {
      // Инвариант 27: реестр плагинов виден второму клиенту без перезагрузки
      // страницы (статусы `active`/`pending approval` не «залипают»).
      // ADR-160 Ф10: жизненный цикл плагина — синхронизация шаблонов пайплайнов.
      onPluginsChanged: pluginsChangedWithPipelineSync(
        pluginsChangedPublisher(eventBus),
        () => deps.syncPluginPipelines(),
      ),
    },
  ));

  // ADR-107 / PROP-047 §2.1: портал памяти в ядре — чтение фактов и индексов
  // через доменные порты памяти (namespace плагина памяти подставляет сервер).
  // Standalone — дефолтный guard (`requireAuth`; единственный пользователь
  // инстанса — владелец, ADR-079); managed backend передаст RBAC (ADMIN).
  // Проектная авторизация (`opts.authorizeProject`) в standalone **не задана**:
  // пользователь инстанса один, проектная проекция не разграничивается (так же,
  // как у FS- и git-роутов выше); managed backend передаёт проверку прав.
  app.route('/api/v2/memory', createMemoryRoutes(
    { requireAuth: auth.requireAuth },
    {
      memory: {
        facts: deps.storageContext.memoryFacts,
        indexes: deps.storageContext.memoryIndexes,
      },
      // ADR-160: активность провайдера — реестр провайдеров памяти.
      isPluginActive: (providerName: string) => memoryProviders.isProvider(providerName),
      // ADR-160 Ф8: реестр провайдеров и проекты (для `missing`) — портал/статистика/очистка.
      providers: () => memoryProviders.list(),
      listProjects: async () => {
        const projects = await deps.storageContext.projects.list();
        return projects.map((project) => ({ memoryProvider: project.memory?.provider ?? null }));
      },
      ...(securityAudit ? { securityAudit } : {}),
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
      // ADR-042: мутации индексов удалённого мира (`remote:` id/projectId)
      // проксируются на сервер; чтение портала остаётся локальным.
      getRemoteClient: () => getClient(),
      // Память изменилась — `memory.updated` в инстансный канал: раздел
      // «Память» перечитывает статус/факты/индексы без перезагрузки страницы.
      onMemoryChanged: memoryChangedPublisher(eventBus),
    },
  ));

  // ADR-052 (этап I): CRUD service-key (`synth_svc_…`) — scoped-ключи инстанса.
  // Standalone — дефолтные guard'ы (`requireAuth`); managed backend передаст RBAC (ADMIN).
  app.route('/api/v2/service-keys', createServiceKeyRoutes(auth, { store: serviceApiKeyStore }));
  // ADR-052 (этап II): подписки на исходящие webhooks (CRUD + журнал + тест).
  // Standalone — дефолтные guard'ы (`requireAuth`); managed backend передаст RBAC (ADMIN).
  app.route('/api/v2/webhooks', createWebhookRoutes(
    auth,
    { store: webhookStore, deliveryStore: webhookDeliveryStore, service: webhookService },
    {
      isEnabled: () => webhooksConfig.enabled,
      // Отдельный экземпляр политики (live; граница доверия не смешивается с tools).
      resolvePolicy: () => egressResolver.resolveWebhooks(),
      // Инвариант 27: любая успешная мутация реестра подписок видна второму клиенту
      // (раздел «Webhooks» перечитывает список без перезагрузки страницы).
      onWebhooksChanged: webhooksChangedPublisher(eventBus),
    },
  ));

  // Скиллы (ADR-126 §7): реестр + instance CRUD + supporting-файлы + reload.
  app.route('/api/v2/skills', createSkillRoutes(auth, {
    skillService,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
      return isAbsolute(project.workspace) ? normalize(project.workspace) : resolve(root, project.workspace);
    },
  }, {
    // Мутация реестра скиллов → `skills.updated` (инстансный канал): панели
    // скиллов и пикер в композере перечитывают состав без перезагрузки страницы.
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-126 §7: список команд (встроенные + шаблонные + скиллы + bundles).
  app.route('/api/v2/commands', createCommandRoutes(auth, {
    commandService,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
      return isAbsolute(project.workspace) ? normalize(project.workspace) : resolve(root, project.workspace);
    },
  }));

  // ADR-126 §4: сниппеты (`#`) — список/CRUD/раскрытие. Standalone —
  // пользователь один (инстанс-уровень доступен всем, user-уровень — своему).
  app.route('/api/v2/snippets', createSnippetRoutes(auth, {
    snippetService,
    projectStore,
    resolveProjectWorkspace: async (projectId) => {
      const project = await projectStore.load(projectId);
      if (!project?.workspace) return undefined;
      const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
      return isAbsolute(project.workspace) ? normalize(project.workspace) : resolve(root, project.workspace);
    },
  }, {
    // Инвариант 27: мутация реестра сниппетов видна второму клиенту.
    onSnippetsChanged: snippetsChangedPublisher(eventBus),
  }));

  // ADR-126 §7: bundles (instance-хранилище YAML-групп скиллов).
  app.route('/api/v2/skill-bundles', createSkillBundleRoutes(auth, {
    bundleStore,
    validateSkills: async (names) => {
      const missing: string[] = [];
      for (const name of names) {
        if (!(await skillService.get(name))) missing.push(name);
      }
      return missing;
    },
  }, {
    // Бандлы — часть реестра скиллов для клиента: тот же `skills.updated`.
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-126 §11: scope-API скиллов (сессии/проекты/настройки, аналог MCP).
  const resolveSkillWorkspace = async (projectId: string): Promise<string | undefined> => {
    const project = await projectStore.load(projectId);
    if (!project?.workspace) return undefined;
    const root = config.workspacesRoot ?? join(dataDir, 'workspaces');
    return isAbsolute(project.workspace) ? normalize(project.workspace) : resolve(root, project.workspace);
  };
  app.route('/api/v2/sessions', createSessionSkillScopeRoutes(auth, {
    sessionManager, skillService, settingsStore, projectStore,
    permissionConfig: config.permissionConfig,
    resolveProjectWorkspace: resolveSkillWorkspace,
    // ADR-126 §10: capability-гейт сессии — по capabilities её агента
    // (legacy-роль резолвится алиасом, как в рантайме оркестратора).
    resolveAgentCapabilities: (role) => {
      const resolved = role ? (resolveAgentRoleAlias(role) ?? role) : undefined;
      return resolved ? agentRegistry.get(resolved)?.capabilities : undefined;
    },
  }, {
    localOwnerResolver: deps.localOwnerResolver,
    // Смена скоупа скиллов сессии → `session.updated` в канал этой сессии
    // (паритет с `PUT /mcp/session/:sessionId`) + инстансное `skills.updated`.
    eventBus,
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));
  app.route('/api/v2/projects', createProjectSkillScopeRoutes(auth, {
    sessionManager, skillService, settingsStore, projectStore,
    permissionConfig: config.permissionConfig,
    resolveProjectWorkspace: resolveSkillWorkspace,
  }, {
    // ADR-042: проектный скоуп скиллов удалённого проекта — на сервере.
    // Managed backend опцию не передаёт (remote-ветки выключены).
    getRemoteClient: () => getClient(),
    // Проектный скоуп изменился → `project.updated` в канал проекта (ADR-162)
    // (тот же путь, что у `PUT /projects/:id`) + инстансное `skills.updated`
    // со `scope: 'project'`.
    onProjectChanged: (projectId) => publishProjectChange(projectId, 'updated'),
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));
  app.route('/api/v2/settings', createSkillSettingsRoutes(auth, {
    settingsStore,
    trustedProjectDirsDefaults: config.skillsConfig?.trustedProjectDirs ?? [],
  }, {
    onSkillsDisabledChange: (disabled) => orchestrator.setSkillsDisabled(disabled),
    // Instance-wide гейты/политика скиллов изменились → `skills.updated`.
    onSkillsChanged: skillsChangedPublisher(eventBus),
  }));

  // ADR-089: идентичности текущего пользователя (`GET/DELETE /api/v2/me/identities`).
  // Standalone — профиль `local` (id генерируется стором, не литерал `local`);
  // линковка только через claim-flow (`POST /api/v2/me/identities/claim`).
  // Анти-брутфорс одноразового кода — per-user fixed window 60 c (ключ — токен).
  const identityClaimRateLimiter = new KeyRateLimiter(60_000);
  const identityClaimRateLimitGuard = createMiddleware(async (c, next) => {
    const key = c.req.header('Authorization') || 'anonymous';
    if (!identityClaimRateLimiter.check(key, 10)) {
      return c.json(
        { error: { code: 'RATE_LIMITED', message: 'Превышен лимит запросов' } },
        429,
      );
    }
    await next();
  });
  app.route('/api/v2/me', createIdentityRoutes(auth, profilesStore, {
    resolveProfileId: async () => (await profilesStore.getOrCreateProfile({ username: 'local' })).id,
    claimStore: identityClaimStore,
    rateLimitGuard: identityClaimRateLimitGuard,
    // Инвариант 27: идентичности изменились (`identities.updated`, инстансный
    // канал) — панель профиля перечитывает список без перезагрузки страницы.
    onIdentitiesChanged: identitiesChangedPublisher(eventBus),
  }));

  // PROP-154 (Ф2): per-user настройки UI — закреплённые сессии, избранные
  // проекты, режим сортировки дерева. Только сам пользователь (запись
  // адресуется resolveUserId; ADMIN/LEAD сквозного обзора не получают).
  // Событие `user_settings.updated` — в личный канал пользователя (eventBus).
  app.route('/api/v2/user-settings', createUserSettingsRoutes(auth, {
    userSettings: deps.storageContext.userSettings,
    // ADR-043 (гибрид): per-user настройки — по личности запроса (cookie), а не
    // константе `local` (иначе «Избранное»/сортировка серверного пользователя
    // читались бы как чужие).
    resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
    eventBus: deps.eventBus,
  }));

  // ADR-118 §8: возможности инстанса (`GET /api/v2/meta`) — **без
  // аутентификации** (как `GET /health`): публичная информация о протоколе,
  // по ней клиент сверяет модель сообщений (fail-closed гейт транспорта).
  app.route(
    '/api/v2',
    createMetaRoutes({
      getAttachments: () => deps.attachmentsSettings.getConfig(),
      // `features.users` — признак, что инстанс обслуживает `/api/v2/users*`
      // (управление пользователями). В чистом standalone маршрута нет и
      // проксировать нечего → `false`. В гибриде локальный core проксирует
      // `/api/v2/users` на удалённый backend (`REMOTE_PROXY_PREFIXES`), и
      // прокси работает ровно тогда, когда удалённый backend подключён
      // (`getClient()` → `null`, пока нет сессии).
      getFeatures: () => ({ users: Boolean(getClient()) }),
    }),
  );

  // ADR-069 §9.3: read-only прозрачность проектных инструкций (session/project scope).
  // Резолвер — тот же core-модуль, что у оркестратора (Фаза 1/2a); доступ —
  // владелец|ADMIN по сессии, owner/LEAD/ADMIN по проекту.
  if (config.instructionsConfig) {
    const instructionsInfoResolver = createInstructionsInfoResolver(
      new ProjectInstructionsResolver({
        config: config.instructionsConfig,
        dictionaryStore: dictionaries,
        dataDir,
        trustedProjectDirs: deps.skillsTrustedProjectDirs,
        // ADR-069 R3: авто-trust workspace внутри workspacesRoot (как в оркестраторе).
        workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
        // ADR-077: `git rev-parse` — через порт исполнения (тот же, что у тулов).
        execution: deps.executionPort,
      }),
      config.instructionsConfig,
    );
    app.route('/api/v2/context', createContextRoutes(auth, {
      // ADR-043 (гибрид): личность запроса из cookie-сессии (см. sessions выше).
      resolveUserId: async (c) => (await auth.getCurrentUser(c))?.id ?? LOCAL_USER_ID,
      resolveInstructions: instructionsInfoResolver,
      // Фактически использованные инструкции (реестр движка) — для таблицы
      // «Статистики» после перезагрузки страницы (события не воспроизводятся).
      getInstructionsUsage: (sessionId) => orchestrator.getInstructionsUsage(sessionId),
      sessionManager,
      projectStore,
      resolveProjectWorkspace: resolveSkillWorkspace,
      localOwnerResolver: deps.localOwnerResolver,
      // ADR-042/ADR-069: `remote:`-сессия/проект — инструкции резолвит сервер
      // (локальная сущность — по-прежнему локальный core).
      getRemoteClient: () => getClient(),
      resolveContextWindow: (session) => {
        const model = session?.settings.model;
        return model ? modelWindowLoader(model) || undefined : undefined;
      },
    }));
  }
}
