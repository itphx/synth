// Сборка зависимостей backend: хранилища, менеджеры, оркестратор, событийное
// ядро (ADR-089), планировщик (ADR-051), webhooks (ADR-052), скиллы/команды
// (ADR-126), runtime-настройки (ADR-005/023).
// Вынесено из `app.ts` (ADR-095, шаг 4b) — «вынос по швам», без изменения поведения.
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ProviderConfig, ModelConfig, ModelCompatibility, ToolsDisabledConfig, WebhooksConfig,
  SummarizationConfig, DecisionConfig, Message, BackgroundRunRecord,
} from '@itphx/synth-shared';
import {
  ensureDataDir, mergeModelCompatibility, parsePrincipalId, resolveDefaultWorkspace, resolveSecretKey, resolveStorageBackend,
  resolvePostgresConfig, resolvePostgresPassword, resolveDeprecatedDegradedMode, resolveStorageFallbackDir,
  resolveStorageRecovery,
  resolveExecutionConfig,
  readTlsRuntimeSettings,
  SYNTH_VERSION,
} from '@itphx/synth-shared';
// ADR-135: применение runtime-каталога профилей исполнения (runtime > config;
// env/CLI выше — их разрешает `resolveExecutionConfig`, ADR-023).
import { applyExecutionRuntimeSettings, resolvePromptInjection } from '@itphx/synth-shared/config';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, DEFAULT_TOOL_OUTPUT_MAX_LINES } from '@itphx/synth-shared/config';
import type { InstanceRuntimeMeta } from '@itphx/synth-core';
import {
  SessionManager, EventBus, QueueProcessorManager,
  ContextBuilder, ContextOptimizer, ChatOrchestrator,
  enqueueUserMessage,
  requeueMessages,
  // ADR-157: бюджеты — оценщик расхода (роллапы + дельта) и служба-шов.
  BudgetEvaluator,
  BudgetService,
  createAdmissionMetrics,
  createToolRegistry, createAgentRegistry, McpManager,
  // Планировщик обращений к провайдерам (п.9): единый реестр загрузки на процесс.
  ProviderLoadRegistry,
  hiddenMcpServersForExecution,
  // ADR-077: fail-closed проверка режима исполнения при старте (единственное
  // место в backend — `app.ts` секцию не разрешает повторно).
  checkExecutionMode,
  DEFAULT_AGENT_ID, registerStoredAgents, migrateLegacyStoredAgents,
  AuditLogger, mergeLlmGatewayConfig, mergeSecurityConfig,
  mergeEventsConfig, mergeDecisionConfig, mergePluginsConfig,
  // ADR-115: живое состояние runtime-настроек вложений (`/settings/attachments`).
  createLiveAttachmentsSettings,
  // Политика контекстного окна (`/settings/context-window`).
  createLiveContextWindowPolicy,
  // Бюджет промпта саб-агента (`/settings/agents-limits`).
  createLiveSubagentMaxInputTokens,
  // Лимит тяжёлых операций с сессиями (`/settings/limits`).
  createLiveSessionOpsPerMinute,
  // Дефолты оптимизации контекста новых сессий (`/settings/context-defaults`).
  createLiveContextDefaults,
  // Instance-wide лимиты заметок сессии (`/settings/sticky-notes`).
  createLiveStickyNotesLimits,
  // PROP-124: режим инстанса для SSH-ключей (`/settings/ssh`).
  createLiveSshMode,
  // Этап 1 roadmap 0.13 (блок 4): секция `background` (`/settings/background`).
  createLiveBackgroundSettings,
  createLiveAuditSettings,
  // Правила подтверждений по умолчанию (`/settings/permissions`).
  createLivePermissionSettings,
  // ADR-135: чтение runtime-каталога профилей исполнения (`/settings/execution`).
  readExecutionRuntimeSettings,
  createEgressPolicyResolver, createEgressLogSink,
  configureEgressRuntime, startEgressLogPruner,
  // ADR-105 (Ф3): источник access-токена для MCP-коннекторов + OAuth-сервис.
  OAuthCredentialService, OAuthProviderRegistry, registerOAuthProvidersFromConfig,
  createRepositoryCredentialSource,
  // PROP-145 (шаг 2a): подстановка секрета vault в MCP-транспорт.
  createVaultMcpSecretSource,
  SkillService, resolveProjectSkillSeed,
  CommandService,
  SnippetService,
  detectRuntimeDeps, syncProvidersFromEnv,
  // PROP-145 (шаг 3b): кэш разрешённых API-ключей провайдеров (env > vault > legacy).
  ProviderApiKeyCache,
  // ADR-115 × ADR-101: доступность `ffmpeg` — обработчик вложения aux-моделью шага.
  isFfmpegAvailable,
  HookBus,
  startEphemeralSweeper,
  assertInstanceDataNotTooNew,
  // PROP-137 Ф1: fail-closed проверка записи в каталог данных — до сборки
  // хранилища (общая реализация в core, ADR-096: хранилище — только порты).
  assertDataDirWritable,
  applyStartupMigrations,
  applyPendingRestore,
  // PROP-145 (фаза 5a): идемпотентный перенос материала SSH-ключей в vault
  // (best-effort при старте: поведение ключей не меняется) + лог-хелпер.
  applyStartupSshKeysMigration,
  // PROP-145 (фаза 5b): идемпотентный перенос signing-секретов webhook-подписок в
  // vault (best-effort при старте; паритет со standalone-core).
  applyStartupWebhookSecretsMigration,
  // PROP-145 (фаза 5c): bootstrap инстансных секретов (токен `/metrics`, пароли
  // прокси) — файл-материализация → запись vault (значения не логируются).
  bootstrapInstanceSecrets,
  proxyPasswordProfileNames,
  warning,
  EventRouter, RequestSessionService, EventIngress, eventToMessage,
  addEventAttachmentRefs, AttachmentService,
  ProjectRuleProvider, DecisionRuleProvider,
  PipelineTracker,
  SchedulerRuleProvider, SchedulerService, AlwaysLeader, FileLeader, SharedLeader,
  LeaderCoordinator,
  // PROP-141 (Часть B): движок таймеров/будильников + правило маршрутизации.
  TimerService, TimerRuleProvider, TIMER_EVENT_SOURCE, TIMER_EVENT_TYPE,
  // PROP-141 (Часть D): сервис переноса сессии между проектами.
  SessionMoveService,
  // ADR-092: «Стоп» сессии — единая семантика (`POST /:id/abort` и инстансный
  // тул `synth_session_stop`): прокладка тулов сессий собирается здесь же.
  abortSessionTurn,
  createExternalIdentityResolver,
  startEventJournalPruner,
  // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю + retention.
  QuestionService,
  startQuestionPruner,
  // ADR-155 (аддендум B1): boot-восстановление вопросов (снять «осиротевшие»,
  // перевзвести ожидание возобновляемых сессий) и шов «ответ → продолжение хода».
  recoverQuestionsOnBoot,
  createQuestionAnswerContinuation,
  // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов + retention.
  BackgroundRunService,
  startBackgroundRunPruner,
  createBackgroundParentNotifier,
  // ADR-150: durable-запись о прогоне, потерянном при рестарте.
  appendLostRunRecords,
  // PROP-097 (блок 5b): сервис фоновых шелл-процессов + retention логов.
  ProcessService,
  startProcessLogPruner,
  // PROP-097 × ADR-150: добивание осиротевших фоновых процессов по pid
  // (реестр пометил прогон `orphaned`, но сам процесс остался жить в ОС).
  killOrphanProcesses,
  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
  ScriptService,
  // ADR-115: GC осиротевших вложений сообщений.
  startAttachmentPruner,
  // ADR-115 × ADR-077: медиа-раннер (ffmpeg inline/remote) и серверные миниатюры.
  createMediaRunner,
  ThumbnailService,
  // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера
  // (`{workspacesRoot}/.synth-media/*`) — после жёсткого kill они остаются.
  startMediaTempPruner,
  // ADR-114: сервис worktree (per-session рабочий каталог) + публикация
  // `worktree.updated` в каналы сессий проекта.
  WorktreeService,
  publishWorktreeUpdated,
  startWorktreeSweeper,
  WebhookService, startWebhookDeliveryPruner,
  AnalyticsRecorder, attachAnalyticsActivityHooks, startAnalyticsRollupPruner, sessionAxes,
  createStorageContextAsync,
  initTlsTrust,
  applyStartupProxyConfig,
  attachBusMetrics,
  startSessionMetrics,
  startStorageMetrics,
  // ADR-094/PROP-047: метрики памяти (`synth_memory_*`).
  startMemoryMetrics,
  // ADR-107: телеметрия контекста памяти и recall (`synth_memory_context_*`,
  // `synth_memory_recall_*`).
  createMemoryTelemetry,
  registerDecisionMetrics,
  createSchedulerMetrics,
  // ADR-094/ADR-077: метрики пула исполнителей (`synth_executor_*`).
  createExecutorMetricsCollector,
  createWebhookMetrics,
  createEventMetrics,
  // PROP-141 (Часть B): метрики таймеров (`synth_timer_*`, ADR-094).
  createTimerMetrics,
  // ADR-094/ADR-115: метрики вложений (`synth_attachment_*`) + установка их
  // sink'а (сервис вложений собирается внутри фабрики роутов сессий).
  createAttachmentMetrics,
  setAttachmentMetricsHook,
  // ADR-106 Ф1/Ф2: счётчик решений Authority-слоя (`synth_authority_decisions_total`)
  // и guard-слоя (решение считается; в enforced-режиме — применяется).
  createAuthorityMetrics,
  // PROP-136 (слайс 136a): журнал исполнений команд + его метрики.
  createCommandAuditLog,
  createCommandAuditMetrics,
  // ADR-136/ADR-126 §5: парная запись `finished` по терминальному переходу
  // фонового скрипта.
  createScriptRunAuditFinisher,
  // PROP-136b (слайс 136b-2a): зеркальный чекер команд (провайдер + метрики).
  createCommandPolicyMetrics,
  createCommandPolicyProvider,
  AuthorityGuard,
  // PROP-145 (фаза 5d): Authority-слой как **сужающее** подкрепление шва
  // `canUseSecret` (действие `use` × цель `secret`) — гейт собирается из того же
  // guard'а, второго экземпляра слоя не появляется.
  createSecretAuthorityGate,
  // ADR-106 Ф3: реестр подтверждений + покрытие (носитель покрывающего гранта).
  ApprovalRegistry,
  // Журнал решений по подтверждениям прав (`scope:'permission'`): шов записи.
  createPermissionAuditSink,
  // F-P5 (REPORT.md): запись мутации правил в тот же журнал (best-effort).
  recordPermissionAudit,
  // F-P4 (REPORT.md): при удалении сессии её унаследованные правила
  // материализуются в живых детей (ADR-029: живое наследование по `parentId`).
  materializeInheritedPolicyForChildren,
  buildApprovalResponderProfile,
  createApprovalCoverageResolver,
  startEventJournalMetrics,
  // ADR-101 (Э5): движок пайплайнов, исполнители шагов, обработчики выходов.
  PipelineArtifactStore,
  PipelineEngine,
  // ADR-101: реестр активных прогонов (soft-lock + отмена) — общий экземпляр
  // для HTTP-роута пайплайнов и встроенных тулов агента.
  PipelineRunControl,
  createToolStepExecutor,
  createScriptStepExecutor,
  createHumanStepExecutor,
  createAgentStepExecutor,
  createPipelineExitHandler,
  createPipelineMetrics,
  // ADR-115 × ADR-101: вложения прогона — derive для text-only модели шага.
  createPipelineAttachmentDerive,
  ensureBuiltinPipelines,
  // ADR-101 §4 × `AgentDefinition`: провайдер агентского шага (код общий с core).
  resolvePipelineStepProvider,
  toCoreProviderConfig,
  ProviderFactory,
  // PROP-135 Ф4b-1: instance-порт (при `provider: http` — ленивый, на пул).
  createInstanceExecutionPort,
  // PROP-135 Ф4a: роутер портов исполнения (пулы/профили).
  createExecutionRouter,
  // PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула для вызовов
  // MCP-инструментов исполнителя.
  createExecutorMcpPoolResolver,
  // PROP-132 (Ф3в): сервис терминалов инстанса + настройки секции `terminal`
  // (env > runtime > config > default, по каждому полю).
  createTerminalService,
  resolveTerminalSettings,
  // PROP-135: порт терминала — тем же роутером, что и порт тулов.
  createTerminalPortResolver,
  // PROP-132 (Ф5): сообщение-уведомление о завершении запуска команды в
  // терминале (точка сборки — тот же нотификатор, что у фоновых процессов).
  buildTerminalRunNotification,
  // ADR-090 (Ф3а) / §5, §10 (Ф5б-1): общий реестр
  // блоков промпта (композер + фасад плагинов) и рантайм плагинов.
  PromptBlockRegistry,
  PluginRuntime,
  PluginProcessManager,
  PluginFacadeError,
  createInlinePluginLoader,
  createRemotePluginLoader,
  resolvePluginLayout,
  // ADR-149: бюджет автовосстановления + планировщик boot-восстановления.
  recordRecoveryAttempt,
  planBootRecovery,
  resolveRecoveryBudgetFrom,
  // ADR-155 п. 6: применение плана — дерево от корня (общий шов с core).
  applyBootRecoveryPlan,
  buildBootRecoveryInput,
  // ADR-149: тот же бюджет — для сводок в событиях `session.updated`.
  setSummaryRecoveryBudget,
  // ADR-150: durable-запись причины остановки хода (след отказа по бюджету).
  appendStopRecord,
  // ADR-149 × ADR-150: единый шов авто-возобновления прерванного хода
  // (info-блок `restart_resumed` + метка `superseded_by_resume`) — общий с core.
  resumeInterruptedTurn,
  // ADR-153 §6: перенос использованных проектных секретов при смене проекта сессии.
  createSecretTransferService,
  // PROP-154 (Ф1): preflight архивации (сессия/проект) + отключение привязок проекта.
  createArchiveLookups,
  createProjectArchiveLookups,
  sessionArchiveBlockers,
  projectArchiveBlockers,
  disableProjectBindings,
  // ADR-155 п. 9: проверка `tool-pairs` в doctor — история через порт сессий.
  createSessionRepositoryHistorySource,
  // Резолв пары агента: поиск провайдеров по имени модели (каталог инстанса).
  modelProvidersOf,
  // ACL моделей: принципал владельца сессии выводится единым резолвером ядра —
  // иначе HTTP/WS/движок разошлись бы в «кому доступна модель».
  resolveSessionModelAccessPrincipal,
} from '@itphx/synth-core';
import type { ArchiveLookupDeps } from '@itphx/synth-core';
import type { BootRecoveryPlan } from '@itphx/synth-core';
import type {
  DecisionAgentCandidate,
  EventsRuntimeSettings,
  MetricsRegistry,
  StorageContext,
  AutomationRuntime,
  BaseProvider,
  ModelAccessGate,
  ModelAccessHolder,
  ModelAccessPrincipal,
  PipelinePermissionDeps,
  PipelineRunRecord,
  PluginEmbedFn,
  StepExecutionContext,
} from '@itphx/synth-core';
import type { BackendConfig } from '../lib/app-config.js';
import { EventHub } from '../events/hub.js';
import { seedDebugTestUsers } from './bootstrap.js';

/**
 * ADR-096 (W2.4): единая точка сборки слоя хранения backend — `app.ts` строит
 * её до `auth` (реестр `serviceKeys` нужен резолверу ключа, `mcpRegistry` —
 * сидированию instance-серверов), а `createBackendDeps` переиспользует инстанс.
 */
export async function createBackendStorage(config: BackendConfig): Promise<StorageContext> {
  // ADR-099: единый механизм доверия TLS/CA — применяем **до** первого исходящего
  // запроса (сборка хранилища/PG, дискавери OIDC, сид провайдеров из env ниже).
  // Вызывается в начале `createBackendApp` (env-оверрайды уже выставлены).
  // Fail-closed: битый/отсутствующий CA останавливает старт (не тихий фоллбэк).
  // ADR-099: bootstrap runtime-настройки TLS читаются до подключения к PG и
  // передаются и в initTlsTrust, и драйверу (per-host mTLS по host БД).
  const tlsRuntime = readTlsRuntimeSettings(config.dataDir);
  await initTlsTrust(
    { security: config.synth.security, proxy: config.synth.proxy },
    process.env,
    { dataDir: config.dataDir, tlsRuntime: tlsRuntime ?? null },
  );
  const kind = resolveStorageBackend(config.synth, process.env);
  if (kind === 'memory') {
    console.warn('storage.backend=memory: данные не сохраняются на диск');
  }
  // PROP-137 Ф1: fail-closed проверка записи в каталог данных — **до** сборки
  // хранилища. Каталог нужен и при 'file' (все JSON-данные), и при
  // 'postgres' (секреты, мастер-ключ и blob-хранилище — ADR-116/ADR-097).
  // Без проверки EACCES всплывает позже и неясно (сессии/секреты/блобы),
  // а UI при этом отвечает 200 — «сайт открыт, данные не сохраняются».
  if (kind !== 'memory') {
    await assertDataDirWritable(config.dataDir);
  }
  const storage = await createStorageContextAsync(kind, {
    dataDir: config.dataDir,
    secretKey: resolveSecretKey(config.synth),
    env: process.env,
    postgres: resolvePostgresConfig(config.synth, process.env),
    postgresPassword: resolvePostgresPassword({ dataDir: config.dataDir }, process.env),
    ...(config.synth.security?.tls ? { security: { tls: config.synth.security.tls } } : {}),
    ...(tlsRuntime ? { tlsRuntime } : {}),
    degradedMode: resolveDeprecatedDegradedMode(config.synth, process.env),
    // A1 «Старт без БД»: явный recovery из env (у backend своего флага нет).
    ...(resolveStorageRecovery(process.env) ? { recovery: true } : {}),
    fallbackDir: resolveStorageFallbackDir(config.synth, process.env),
    dedupStore: config.synth.events.dedupStore,
    scheduleCrossProcess: config.synth.scheduler.crossProcessLocks,
    bundlesPath: config.synth.commands.bundlesPath,
    // ADR-090: путь lock-файла плагинов задаёт раскладка (композиционный
    // корень) — `<home>/plugin/plugins.lock.json` либо `{dataDir}/plugin/…`.
    // Резолвер один — `resolvePluginLayout` (его же использует `PluginRuntime`),
    // поэтому порт и каталоги установки согласованы.
    pluginLockPath: resolvePluginLayout({ dataDir: config.dataDir, env: process.env }).lockPath,
  });
  // ADR-099: второй шаг egress — runtime-override прокси после хранилища и до
  // создания deps/провайдеров (TLS/PG уже применены ранним `initTlsTrust`).
  await applyStartupProxyConfig(
    storage.settings,
    { proxy: config.synth.proxy },
    process.env,
    { dataDir: config.dataDir },
  );
  return storage;
}

/**
 * Собрать зависимости backend-приложения (хранилища/менеджеры/оркестратор/
 * событийное ядро/планировщик/webhooks). Роуты монтирует вызывающий
 * (`mountBackendRoutes`), поэтому здесь нет ни одного `app.*`-вызова.
 */
export async function createBackendDeps(
  config: BackendConfig,
  storage?: StorageContext,
  metrics?: MetricsRegistry,
  /**
   * ADR-077: эффективная секция `execution` (режим исполнения + параметры
   * удалённого исполнителя). Не задана — резолвится из конфигу инстанса.
   */
  executionConfig?: ResolvedExecutionConfig,
) {
  // Хранилища
  const dataDir = config.dataDir;
  await ensureDataDir(dataDir);

  // ADR-091: отложенное восстановление из бэкапа (паритет со standalone-core) —
  // офлайн-операция при старте **до** миграций и до использования стораджей.
  // Fail-closed: невалидный запрос останавливает старт, запрос не удаляется.
  await applyPendingRestore({ dataDir });

  // ADR-092: guard совместимости схемы данных (паритет со standalone-core):
  // данные новее Synth → отказ старта (fail-fast); устаревшая схема → авто-миграции
  // с обязательной страховочной копией ниже (`applyStartupMigrations`).
  await assertInstanceDataNotTooNew(dataDir);

  // ADR-096 (W2.3/W2.4): единый контекст хранения — домен получает порты из
  // одного места. По умолчанию собирается `createBackendStorage`, готовый можно
  // передать (паритет с `app.ts`, где `serviceKeys`/`mcpRegistry` нужны до `auth`).
  const storageContext = storage ?? (await createBackendStorage(config));
  // ADR-098 (W5): деградированное хранилище (postgres недоступен → файловый
  // фоллбек, read-only). Фоновые писатели отключаются (split-brain): миграции,
  // провайдеры из env, шедулер, webhooks, sweeper/ephemeral, retention-прунеры.
  const storageDegraded = storageContext.degraded !== undefined;
  const {
    settings: settingsStore,
    defaults: defaultsStore,
    secretPatterns: patternStore,
    protectedPaths: protectedPathsStore,
    sessions: fileStore,
    projects: projectStore,
    profiles: profilesStore,
    sshKeys: sshKeyStore,
    contextFiles: contextConfig,
    providers: providerStore,
    models: modelStore,
    agents: agentStore,
    dictionaries: dictionaryStore,
    serviceKeys: serviceApiKeyStore,
    webhooks: webhookStore,
    securityAudit,
    egressRequests,
    webhookDeliveries: webhookDeliveryStore,
    eventBindings: eventBindingStore,
    eventApiKeys: eventApiKeyStore,
    eventJournal,
    eventRoutes: routeRuleStore,
    identityClaims: identityClaimStore,
    dedup: dedupStore,
    schedules: scheduleStore,
    jobs: jobStore,
    skillBundles: bundleStore,
    mcpRegistry: mcpRegistryStore,
    analyticsRollups,
    // ADR-051/ADR-100: реестр пайплайнов; ADR-086 §5: реестр установок пакетов.
    pipelines: pipelineStore,
    packs: packStore,
  } = storageContext;

  // ADR-101: реестр активных прогонов пайплайнов — **один на процесс**.
  // Его получают и HTTP-роут пайплайнов, и встроенные тулы агента: поэтому
  // soft-lock «не запустить второй прогон того же пайплайна» и отмена
  // идущего прогона работают одинаково для обоих контуров.
  const pipelineRunControl = new PipelineRunControl();

  // ADR-101/ADR-051: рантайм автоматизации для встроенных тулов
  // (`pipeline_*`/`schedule_*`). Движок пайплайнов и шедулер создаются
  // **ниже** (после оркестратора), поэтому объект заполняется по мере сборки,
  // а оркестратор получает late-bound геттер (`engine/tools/automation-runtime.ts`).
  const automationRuntime: AutomationRuntime = {
    pipelines: storageContext.projectPipelines,
    runs: storageContext.pipelineRuns,
    runControl: pipelineRunControl,
    templates: pipelineStore,
    schedules: scheduleStore,
    jobs: jobStore,
  };

  // ADR-030: ядровая шина хуков — общий инстанс для SessionManager и оркестратора.
  const hooks = new HookBus();
  // Дефолты оптимизации контекста для новых сессий (`context.defaults`):
  // runtime-патч поверх config.yaml; применяются без рестарта.
  const contextDefaultsSettings = createLiveContextDefaults({
    config: config.synth.context?.defaults,
    runtime: await settingsStore.getContextDefaults(),
  });
  // Instance-wide лимиты заметок сессии (`context.stickyNotes`): runtime-патч
  // поверх config.yaml; применятся без рестарта (резолвер читается на операцию).
  const stickyNotesLimitsSettings = createLiveStickyNotesLimits({
    config: config.synth.context?.stickyNotes,
    runtime: await settingsStore.getStickyNotesLimits(),
  });
  // PROP-124: режим инстанса для SSH-ключей (`ssh.mode`): приоритет
  // env > runtime > config.yaml > `tools`; применяется без рестарта.
  const sshModeSettings = createLiveSshMode({
    config: config.synth.ssh?.mode,
    runtime: await settingsStore.getSshMode(),
  });
  // Этап 1 roadmap 0.13 (блок 4): секция `background` (реестр фоновых
  // прогонов) — приоритет env > runtime > config.yaml > default. Один
  // экземпляр на процесс: сервисы/прунеры/оркестратор читают его на каждый
  // запуск/тик, поэтому runtime-настройка применяется без рестарта.
  const backgroundSettings = createLiveBackgroundSettings({
    store: settingsStore,
    config: config.synth.background,
  });
  await backgroundSettings.refresh();
  // Журнал **решений по подтверждениям прав** (`scope:'permission'`):
  // runtime-секция `audit` (режим + retention), env > runtime > default.
  const auditSettings = createLiveAuditSettings({ store: settingsStore });
  await auditSettings.refresh();
  // Правила подтверждений **по умолчанию** (`settings.json`/PG → `permission`):
  // runtime > `config.synth.permission.rules` > пустая карта, runtime заменяет
  // карту целиком. Один экземпляр на процесс: оркестратор получает правила
  // дефолтом (и на `PUT`/`DELETE` `/api/v2/settings/permissions` —
  // `setDefaultPermissionRules`), поэтому правка из админки live.
  // `askTimeoutMs` секцией не управляется (`/settings/security`).
  const permissionSettings = createLivePermissionSettings({
    store: settingsStore,
    config: config.synth.permission,
  });
  await permissionSettings.refresh();
  // Retention-прогон на старте — best-effort (см. core-сборку).
  if (!storageDegraded && typeof securityAudit.prune === 'function') {
    try {
      const removed = await securityAudit.prune(auditSettings.getRetentionDays());
      if (removed > 0) {
        console.info(`[permission] retention журнала решений: удалено ${removed} записей`);
      }
    } catch (err) {
      console.warn(
        `[permission] retention журнала решений не выполнен: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Шов журнала решений: один на процесс — оркестратор (`permissionAudit`) и
  // его менеджер ожиданий (`onDecision`).
  const permissionAuditSink = createPermissionAuditSink({
    ...(storageDegraded ? {} : { repository: securityAudit }),
    // ADR-148: аудиту решения нужен только владелец сессии — метаданные.
    actorOf: async (sessionId) =>
      (await sessionManager.getSessionMeta(sessionId))?.ownerId ?? 'local',
    mode: () => auditSettings.getMode(),
  });
  // ADR-102: сборщик роллапов аналитики (write-path) — только через порт слоя
  // хранения; в деградации выключен (не пишем домен в файловый фоллбек).
  const analytics = storageDegraded ? undefined : new AnalyticsRecorder({ repo: analyticsRollups });
  // PROP-141 (Часть B): каскад удаления сессии — снятие её таймеров/будильников.
  // Сервис таймеров собирается ниже (после ingress'а), поэтому ссылка
  // late-bound: шов один — `SessionManager.deleteSession` (инвариант 16).
  const timerServiceRef: { service?: TimerService } = {};
  // PROP-141 (Часть D): сервис переноса сессии — late-bound (собирается после
  // движка таймеров, а оркестратор/extra тулов читают его на лету).
  const moveServiceRef: { service?: SessionMoveService } = {};
  // F-P4 (REPORT.md): шина событий собирается ниже (после менеджера сессий), а
  // хук удаления обязан опубликовать `session.updated` изменённым детям —
  // ссылка late-bound (инвариант 27: мутация видна другим клиентам).
  const sessionDeleteEventBusRef: { bus?: EventBus } = {};
  const sessionManager = new SessionManager(fileStore, {
    projectStore,
    hooks,
    // PROP-141: удаление сессии снимает её автоматизации (таймеры/будильники).
    onSessionDeleted: async (sessionId: string) => {
      await timerServiceRef.service?.onSessionDeleted(sessionId);
    },
    // F-P4 (REPORT.md): удаление сессии не должно молча снимать унаследованную
    // политику с живых детей (ADR-029: на висячем родителе резолв fail-open).
    // Материализуем правила предков в детей снимком на момент удаления;
    // каждому изменённому ребёнку — событие и запись в журнал решений.
    // Актор — `local`: действие системное, не пользовательское (та же
    // конвенция, что в `permission-audit.ts`/`move-service.ts`).
    onSessionDeleting: async (sessionId: string) => {
      await materializeInheritedPolicyForChildren({
        sessionManager,
        parentId: sessionId,
        onApplied: async (childId, settings) => {
          sessionDeleteEventBusRef.bus?.publish(childId, 'session.updated', {
            session_id: childId,
            settings,
          });
          await recordPermissionAudit(
            { repository: storageDegraded ? undefined : securityAudit },
            {
              action: 'update',
              actor: 'local',
              before: null,
              after: {
                reason: 'parent_deleted',
                parentId: sessionId,
                sessionId: childId,
                rules: settings.permission?.rules ?? {},
              },
            },
          );
        },
      });
    },
    // ADR-153 §6: форк наследует ссылки на записи vault (дефект «ветвление теряет
    // адреса»); порт нужен, чтобы отбросить ссылки на удалённые записи.
    ...(storageDegraded ? {} : { vaultSecrets: storageContext.secrets }),
    // Дефолты оптимизации контекста новых сессий (`context.defaults` + runtime).
    contextDefaults: () => contextDefaultsSettings.getDefaults(),
    // ADR-102: точка персиста сообщений (`messages_assistant`/`messages_tool`).
    analytics,
    // ADR-071 §2.4 / ADR-126 §11: системные дефолты для сессий без проекта.
    systemDefaultsProvider: async () => ({
      mcpDefaultOn: await mcpRegistryStore.toDefaultServers(),
      skillsDefaultOn: (await resolveProjectSkillSeed(
        skillService,
        await settingsStore.getSkillsDisabledForNewProjects(),
      )).enabled,
    }),
  });
  // ADR-089: авто-архивация ephemeral-сессий по TTL (таймер `unref`).
  // Остановка — через хэндл `stopEphemeralSweeper` на graceful shutdown.
  const stopEphemeralSweeper = storageDegraded ? () => {} : startEphemeralSweeper(sessionManager);
  // ADR-102: шов записи `activity` через hook-шину (ADR-030) + retention суточных
  // роллапов (prune на старте и каждые 6 ч, таймер `unref`).
  const detachAnalyticsHooks = analytics
    ? attachAnalyticsActivityHooks(hooks, {
        recorder: analytics,
        // ADR-148: оси аналитики — только `userId`/`projectId` из метаданных.
        resolveSessionAxes: async (sessionId) =>
          sessionAxes(await sessionManager.getSessionMeta(sessionId)),
      })
    : () => {};
  const stopAnalyticsRollupPruner =
    storageDegraded || !analytics
      ? () => {}
      : startAnalyticsRollupPruner(analyticsRollups, {
          getRetentionDays: () => config.synth.analytics.retentionDays,
        });

  // ADR-036/ADR-005: паттерны секретов и runtime-настройки («workspace/mcp»,
  // умолчания оформления) — из контекста хранения (собраны выше).
  // ADR-075: дефолтный рабочий каталог — runtime-override `settings/workspace`
  // приоритетнее config/env (`resolveDefaultWorkspace`), каталог создаётся
  // заранее (как в core `server/app.ts`), чтобы инструменты не падали.
  const runtimeWorkspace = await settingsStore.getWorkspace();
  const defaultWorkingDir = runtimeWorkspace ?? resolveDefaultWorkspace(config.synth);
  await mkdir(defaultWorkingDir, { recursive: true });
  // Агент по умолчанию (админка «Агенты»): runtime-настройка поверх DEFAULT_AGENT_ID.
  const getDefaultAgentId = async (): Promise<string> =>
    (await settingsStore.getDefaultAgent()) ?? DEFAULT_AGENT_ID;

  // MCP: единый источник истины — реестр `McpRegistryStore` (ADR-071 §2.5).
  // Legacy `YamlMcpConfigStore` удалён: instance-серверы из config.mcp.servers
  // сидируются в реестр при старте (seed без дублирования по имени).
  const mcpManager = new McpManager({
    // Advisory-детекция prompt injection в описаниях/`instructions` MCP
    // (ru+en словарь `injection`) — только пометка в промпте, без блокировки.
    dictionaryStore,
    ...(metrics ? { metrics } : {}),
  });
  await mcpRegistryStore.seedFromConfig(config.synth.mcp.servers);
  // Одно чтение реестра на все карты менеджера (вместо пяти).
  const mcpMaps = await mcpRegistryStore.toManagerMaps();
  mcpManager.setConfig(mcpMaps.servers);
  mcpManager.setServerOrigins(mcpMaps.origins);
  mcpManager.setServerTrusts(mcpMaps.trusts);
  mcpManager.setServerAuthors(mcpMaps.authors);
  mcpManager.setDefaultServers(mcpMaps.defaults);
  // ADR-071 §2.4: системный мастер-флаг серверов (реестр `enabled`).
  mcpManager.setServerSystemEnabled(mcpMaps.systemEnabled);
  // Egress: живой резолвер политики (settings.json → config.yaml → дефолт) и
  // журнал внешних запросов. Резолвер читает стор на каждый запрос (live).
  const egressResolver = createEgressPolicyResolver(settingsStore, {
    tools: config.synth.egress.tools,
    webhooks: config.synth.egress.webhooks,
    mcp: config.synth.mcp.networkPolicy,
  });
  const egressLogConfig = config.synth.egress.log;
  const egressLog = createEgressLogSink(egressRequests, { enabled: () => egressLogConfig.enabled });
  configureEgressRuntime({ resolver: egressResolver, log: egressLog });
  // ADR-115: живое состояние настроек вложений. Приоритет env > runtime
  // (`settings.json`/PG) > config.yaml > defaults; мутации — админ-API
  // `/api/v2/settings/attachments`. Резолвер синхронный: сервис вложений,
  // промпт и GC читают его на каждый вызов (применение без рестарта).
  const attachmentsSettings = createLiveAttachmentsSettings({
    config: config.synth.attachments,
    runtime: await settingsStore.getAttachments(),
  });

  // Политика ограничения контекстного окна (`context.windowPolicy`):
  // приоритет env > runtime > config.yaml > default; применяется сразу.
  const contextWindowSettings = createLiveContextWindowPolicy({
    config: config.synth.context?.windowPolicy,
    runtime: await settingsStore.getContextWindowPolicy(),
  });

  // Предохранитель объёма промпта саб-агента (`agents.subagentMaxInputTokens`):
  // приоритет env > runtime > config.yaml > 0; читается при сборке `task` extra.
  const subagentMaxInputTokensSettings = createLiveSubagentMaxInputTokens({
    config: config.synth.agents.subagentMaxInputTokens,
    runtime: await settingsStore.getSubagentMaxInputTokens(),
  });
  // Лимит тяжёлых операций ресурса сессий (`limits.sessionOpsPerMinute`):
  // приоритет env > runtime > config.yaml > 10; `0` — без лимита. Лимитеры
  // читают значение на каждый запрос — runtime-настройка применяется без рестарта.
  const sessionOpsPerMinuteSettings = createLiveSessionOpsPerMinute({
    config: config.synth.limits.sessionOpsPerMinute,
    runtime: await settingsStore.getSessionOpsPerMinute(),
  });
  const stopEgressLogPruner = storageDegraded || !egressLogConfig.enabled
    ? () => {}
    : startEgressLogPruner(egressRequests, { getRetentionDays: () => egressLogConfig.retentionDays });

  // ADR-071 §2.3.1: политика сетевого доступа HTTP-серверов (SSRF/egress)
  // резолвится при каждом connect/probe (live; без стартового снимка).
  mcpManager.setNetworkPolicyResolver(() => egressResolver.resolveMcp());

  // ADR-105 (Ф3): коннекторы с `auth.kind='credential'` авторизуются токеном
  // из слоя доступов (подстановка в транспорт, refresh при 401).
  const oauthProviders = new OAuthProviderRegistry();
  // Каталог OAuth-провайдеров из конфига инстанса (`oauth.providers`): без него
  // refresh живого доступа не работает — провайдера не найти.
  await registerOAuthProvidersFromConfig(oauthProviders, config.synth.oauth.providers, {
    dataDir,
  });
  const oauthCredentialService = new OAuthCredentialService({
    repo: storageContext.externalCredentials,
    clientFor: (provider: string) => oauthProviders.clientFor(provider),
    // ADR-105 (Ф4): журнал операций со слоем доступов (append-only).
    audit: storageContext.credentialAudit,
  });
  mcpManager.setCredentialSource(
    createRepositoryCredentialSource({
      repo: storageContext.externalCredentials,
      refresh: async (credentialId: string) => {
        await oauthCredentialService.refresh(credentialId);
      },
      // ADR-105 (Ф4): подстановка токена в транспорт журналируется (`use`).
      audit: storageContext.credentialAudit,
    }),
  );

  // PROP-145 (шаг 2a): коннекторы с `auth.kind='secret'` авторизуются секретом
  // vault — значение подставляется в рантайм-транспорт (в реестре — ссылка),
  // подстановка журналируется в security-аудит (`scope:'mcp'`, `action:'use'`).
  mcpManager.setSecretSource(
    createVaultMcpSecretSource({
      secrets: storageContext.secrets,
      audit: storageContext.securityAudit,
    }),
  );

  // Сидирование тестовых пользователей (debug mode) — до построения рантайма
  // (паритет с прежним `app.ts`: сид стоял между хранилищами и рантаймом).
  seedDebugTestUsers(profilesStore, config.auth);

  const eventBus = new EventBus();
  // F-P4: хук удаления сессии опубликует `session.updated` детям (ссылка
  // late-bound — шина создаётся после менеджера сессий).
  sessionDeleteEventBusRef.bus = eventBus;
  const queueManager = new QueueProcessorManager();
  // ADR-102: пользовательские сообщения персистит процессор — мера `messages_user`.
  queueManager.setAnalytics(analytics);

  // ADR-157: бюджеты (лимиты по стоимости/токенам) — один оценщик и одна служба
  // на процесс (кеш расхода 30 с + дельта текущих ходов общие для HTTP, WS,
  // cron/таймеров и движка). В managed-режиме права разграничивает backend
  // (ADMIN/LEAD на чтение, ADMIN на запись), а решение о лимите — общее ядро.
  const admissionMetrics = metrics ? createAdmissionMetrics(metrics) : undefined;
  const budgetEvaluator = new BudgetEvaluator({
    repo: analyticsRollups,
    log: (message) => console.warn(message),
  });
  const budgetService = new BudgetService({
    evaluator: budgetEvaluator,
    settings: settingsStore,
    sessionMeta: async (sessionId) => {
      try {
        const meta = await sessionManager.getSessionMeta(sessionId);
        if (!meta) return null;
        return {
          ...(meta.ownerId ? { ownerId: meta.ownerId } : {}),
          ...(meta.userId ? { userId: meta.userId } : {}),
          ...(meta.projectId ? { projectId: meta.projectId } : {}),
        };
      } catch {
        return null;
      }
    },
    ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
    ...(admissionMetrics ? { onRejected: admissionMetrics } : {}),
  });
  /**
   * ADR-157: шов hard-бюджета — до постановки в очередь (HTTP, WS, cron,
   * таймеры, фоновые уведомления). Bypass — восстановление/ремонт
   * (`metadata.resumed`): это не новый запрос человека, а доигрывание
   * принятого хода, иначе остались бы незакрытые `tool_call_id` (ADR-155).
   */
  const budgetAdmission = async (sessionId: string, message?: Message): Promise<Error | null> => {
    try {
      if (message?.metadata?.resumed === true) return null;
      return await budgetService.admit({ sessionId });
    } catch (err) {
      console.warn(
        `[budgets] проверка не удалась (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };
  queueManager.setAdmission((sessionId, message) => budgetAdmission(sessionId, message));

  // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
  //
  // Паритет с standalone-core: тот же порт записи (ADR-096), тот же срок
  // ожидания ответа из конфигурации `questions.timeoutMs` (`0` — без
  // таймаута). Один инстанс на процесс: его получают и оркестратор (тул
  // `question`), и HTTP-роуты сессий.
  const questionService = storageDegraded
    ? undefined
    : new QuestionService({
        repository: storageContext.questions,
        eventBus,
        timeoutMs: config.synth.questions.timeoutMs,
      });
  // Старт: открытые вопросы прошлого процесса не пережили рестарт (ожидание
  // в памяти) — их судьбу решает **boot-восстановление** (ADR-155, аддендум B1):
  // вопросы возобновляемых сессий снимать нельзя — иначе агент продолжит работу
  // без ответа человека. Поэтому `recoverOnStart` вызывается не здесь, а вместе
  // с boot-планом (ниже), с `keepSessionIds`.
  // Retention-очистка терминальных записей вопросов (сразу + каждые 6 ч).
  const stopQuestionPruner = storageDegraded
    ? () => {}
    : startQuestionPruner(storageContext.questions, {
        getRetentionDays: () => config.synth.questions.retentionDays,
      });

  // Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
  //
  // Паритет с standalone-core: тот же порт записи (ADR-096), те же лимиты из
  // конфигурации `background.*`. Один инстанс на процесс: его получают тул
  // `task` (фоновый запуск саб-агента) и HTTP-точки обслуживания реестра.
  //
  // Уведомление родителя о завершении фонового прогона (ADR-111): ОДИН путь —
  // постановка в очередь (`enqueueUserMessage`); процессор добавит сообщение в
  // историю сам и опубликует `message.added` (двух копий больше нет).
  // `processMessage` собирается ниже (после оркестратора) — нотификатор
  // создаётся лениво, при первом вызове колбэка (он приходит только из
  // фонового прогона, т.е. уже после старта).
  let backgroundNotifier: ReturnType<typeof createBackgroundParentNotifier> | null = null;
  /**
   * ADR-111/ADR-113: идёт ли ход в сессии (одна функция на нотификатор и
   * матрицу ретрансляции результата из дочерней сессии).
   */
  const isBackgroundTurnActive = async (sid: string): Promise<boolean> => {
    if (queueManager.isRunning(sid)) return true;
    // ADR-148: признак хода — `currentStream`/`status` из метаданных.
    const current = await sessionManager.getSessionMeta(sid);
    const stream = current?.currentStream;
    if (!stream || stream.cancelled) return false;
    return current?.status?.cancelRequested !== true;
  };

  /**
   * Корень дерева сессий (обход `parentId` вверх, глубина ≤ 5, защита от
   * циклов). Ошибка/нет сессии → `null` (fail-safe: доставим владельцу).
   */
  const resolveRootSession = async (
    sessionId: string,
  ): Promise<{ id: string; title?: string } | null> => {
    // ADR-148: обход дерева — `id`/`title`/`parentId` из метаданных.
    let current = await sessionManager.getSessionMeta(sessionId);
    if (!current) return null;
    const seen = new Set<string>([current.id]);
    for (let depth = 0; depth < 5 && current.parentId; depth += 1) {
      if (seen.has(current.parentId)) break;
      const parent = await sessionManager.getSessionMeta(current.parentId);
      if (!parent) break;
      seen.add(parent.id);
      current = parent;
    }
    return { id: current.id, ...(current.title ? { title: current.title } : {}) };
  };

  const notifyBackgroundParent = async (
    sessionId: string,
    message: Message,
  ): Promise<void> => {
    backgroundNotifier ??= createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager: queueManager,
      processMessage,
      isTurnActive: isBackgroundTurnActive,
    });
    await backgroundNotifier(sessionId, message);
  };

  /**
   * ADR-111/ADR-113 × ADR-104: остаток steer-очереди в конце хода возвращается
   * в обычную очередь (`autostart` — нормальное завершение; после «Стопа» — нет).
   */
  /**
   * ADR-104 × ADR-111/ADR-113: остаток steer-очереди в конце хода не теряется —
   * **все** сообщения возвращаются в `pendingMessages`; `autostart` поднимает
   * ход (нормальное завершение), при «Стопе» — нет.
   * `processMessage` объявлен ниже — вызов происходит уже в рантайме.
   */
  const requeueSteerMessages = async (
    sessionId: string,
    messages: Message[],
    autostart: boolean,
  ): Promise<{ requeued: number; dropped: number }> => {
    return requeueMessages({
      sessionManager,
      eventBus,
      sessionId,
      messages,
      ...(autostart
        ? { autostart: { processorManager: queueManager, processMessage, eventBus } }
        : {}),
    });
  };
  const backgroundService = storageDegraded
    ? undefined
    : new BackgroundRunService({
        repository: storageContext.backgroundRuns,
        eventBus,
        // Снимок — fallback; живой резолвер читается на каждый запуск
        // (runtime-настройка применяется без рестарта).
        limits: {
          maxSubagentsPerSession: config.synth.background.maxSubagentsPerSession,
          // PROP-097: лимит одновременных фоновых шелл-процессов на сессию.
          maxProcessesPerSession: config.synth.background.maxProcessesPerSession,
          maxRunsPerSession: config.synth.background.maxRunsPerSession,
        },
        getLimits: () => backgroundSettings.getLimits(),
        // Точка сборки уведомления — здесь (глобальных синглтонов нет).
        //
        // ADR-036: обфускация user-сообщений НЕ применяется — уведомление
        // системное (автор `Subagent`/`Process`), а не пользовательский ввод;
        // секреты в исходящих LLM-запросах обфусцирует сам Gateway.
        onNotifyParent: notifyBackgroundParent,
        // ADR-111/ADR-113: матрица доставки — прогон из дочерней сессии без
        // активного хода ретранслируется в корень (дочернюю не будим).
        isTurnActive: isBackgroundTurnActive,
        resolveRootSessionId: resolveRootSession,
        // «Стоп» сессии останавливает и живые прогоны детей (ADR-111 §detach,
        // решение 2026-10-28): дерево обходит сам сервис (глубина ≤ 5).
        getChildSessionIds: async (parentId) =>
          (await sessionManager.getChildren(parentId, { light: true })).map((s) => s.id),
      });
  // Старт: прогоны прошлого процесса не пережили рестарт (хэндлы отмены — в
  // памяти) — помечаем их `orphaned`. Best-effort: ошибка не роняет старт.
  if (backgroundService) {
    let recovered: BackgroundRunRecord[] = [];
    try {
      recovered = await backgroundService.recoverOnStart();
    } catch (err) {
      console.warn(
        `[background] восстановление фоновых прогонов не удалось: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // ADR-150 п.3: факт прерывания возвращается в историю сессии-владельца
    // (durable-запись `execution_stopped`) — иначе о потере прогона знает только
    // реестр, а не человек/родитель. Ход не запускается — только дозапись.
    if (recovered.length) {
      try {
        const written = await appendLostRunRecords({
          sessionManager,
          eventBus,
          records: recovered,
          logger: { warn: (message: string) => console.warn(message) },
        });
        console.log(
          `[background] фоновые прогоны прерваны рестартом: осиротело ${recovered.length}, записей в историю добавлено ${written}`,
        );
      } catch (err) {
        console.warn(
          `[background] записи о прерванных прогонах не добавлены: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // PROP-097 × ADR-150: реестр пометил прогоны `orphaned`, но **сами процессы**
    // остались жить в ОС (PID не убивался) — они держат порты и пишут в лог.
    // Гасим по pid с проверкой идентичности (SIGTERM → пауза → SIGKILL);
    // чужой/переиспользованный PID не трогаем. Best-effort: ошибка не роняет старт.
    if (recovered.length) {
      try {
        const killed = await killOrphanProcesses(recovered);
        if (killed.killed > 0 || killed.failed > 0) {
          console.log(
            `[background] осиротевшие процессы: погашено ${killed.killed}, пропущено ${killed.skipped}, ошибок ${killed.failed}`,
          );
        }
      } catch (err) {
        console.warn(
          `[background] добивание осиротевших процессов не выполнено: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  // Session-маркеры хода/блокировки переживают рестарт: процесс, убитый при
  // rolling update, не успевает снять `currentStream`/`status.blocked`, а
  // процессор очереди такую сессию считает занятой и не стартует — UI вечно
  // показывает активность. Восстановление отложено на 60 с, чтобы старый под
  // успел умереть, а живые маркеры работающего процесса не были сняты.
  // В деградации хранилище read-only — ничего не пишем и не запускаем.
  //
  // ADR-149: автовосстановление — **под бюджетом** (попытки на ход +
  // детект crash-loop). Бюджет собирается из **всех** слоёв: env > runtime
  // (`settings.json`/PG, `PUT /api/v2/settings/recovery`) > `config.yaml`
  // `recovery.*` > дефолт схемы (инвариант 10). Читается **один раз** при
  // старте — runtime-значение вступает в силу со следующего рестарта
  // (`restartRequired: true` в API, инвариант 24).
  const recoveryBudget = resolveRecoveryBudgetFrom({
    config: config.synth,
    runtime: await settingsStore.getRecovery(),
    env: process.env,
  });
  // ADR-149: тот же бюджет — для **сводок** в событиях `session.updated`
  // (UI мержит событие поверх записи сессии и иначе теряет плашку повтора).
  setSummaryRecoveryBudget(recoveryBudget);
  /**
   * Отказ по бюджету автовосстановления: след в истории (ADR-150) —
   * durable-запись `execution_stopped` с причиной `orphaned`. Запись
   * идемпотентна по `dedupeKey` (ход/сессия), ошибка записи не ломает boot.
   */
  const recordRecoveryDenied = async (
    sessionId: string,
    reason: string,
    dedupeKey: string,
  ): Promise<void> => {
    try {
      await appendStopRecord({
        sessionManager,
        eventBus,
        sessionId,
        input: { reason: 'orphaned', error: `recovery budget exhausted (${reason})` },
        dedupeKey,
      });
    } catch (err) {
      console.warn(
        `[sessions] запись об отказе восстановления не добавлена: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.warn(`[sessions] восстановление ${sessionId} запрещено бюджетом (${reason})`);
  };
  if (!storageDegraded) {
    const bootRecovery = setTimeout(() => {
      void sessionManager.recoverInterruptedSessions()
        .then(async (recovered) => {
          // ADR-155 п. 6: решения принимаются **до** применения (иначе доигрывание
          // вызова родителем сделало бы ребёнка из этого же набора «сиротой»
          // уже после успешного resume). ADR-148: решения нужны только
          // `parentId`/`sessionOrigin`/`parentCallId`/`status.recovery`.
          let bootPlans: BootRecoveryPlan[] = [];
          try {
            bootPlans = planBootRecovery({
              sessions: await Promise.all(recovered.map((r) => buildBootRecoveryInput({
                sessionManager,
                sessionId: r.sessionId,
                warn: (message) => console.warn(message),
              }))),
              config: recoveryBudget,
            });
          } catch (err) {
            console.warn(
              `[sessions] план восстановления не собран: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          // ADR-155 (аддендум B1): вопросы — **после** планирования. Вопросы
          // возобновляемых сессий остаются `pending` (ожидание перевзводится),
          // прочие снимаются с `interrupted` (прежнее поведение). Плана нет —
          // набор пуст, то есть ровно прежнее «снять всё».
          if (questionService) {
            try {
              const questions = await recoverQuestionsOnBoot({
                questionService,
                plans: bootPlans,
                warn: (message) => console.warn(message),
              });
              if (questions.cancelled > 0 || questions.rearmed > 0) {
                console.info(
                  `[questions] восстановление вопросов: снято ${questions.cancelled}, оставлено ${questions.kept}, перевзведено ${questions.rearmed}`,
                );
              }
            } catch (err) {
              console.warn(
                `[questions] восстановление открытых вопросов не удалось: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          for (let index = 0; index < recovered.length; index += 1) {
            const r = recovered[index]!;
            eventBus.publish(r.sessionId, 'turn.finished', {
              turn_id: r.turnId,
              turnId: r.turnId,
              stream_id: r.streamId,
              status: 'stopped',
            });
            eventBus.publish(r.sessionId, 'session.updated', { session_id: r.sessionId });
            // Одна сессия не должна ломать boot.
            try {
              const plan = bootPlans[index];
              if (!plan) continue;
              await applyBootRecoveryPlan({
                sessionId: r.sessionId,
                plan,
                ...(r.resumeMessage ? { resumeMessage: r.resumeMessage } : {}),
                ...(r.streamId ? { streamId: r.streamId } : {}),
                ...(r.turnId ? { turnId: r.turnId } : {}),
                deps: {
                  sessionManager,
                  eventBus,
                  // ADR-155 п. 4: дерево от корня — дети доигрываются вызовами.
                  replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
                  resumeMain: (sessionId, resumeMessage) => {
                    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
                      resumeMessage,
                    });
                  },
                  recordRecoveryDenied,
                  warn: (message) => console.warn(message),
                },
              });
            } catch (err) {
              console.warn(
                `[sessions] восстановление сессии не выполнено: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          if (recovered.length) {
            console.log(`[sessions] сняты маркеры прерванных ходов: ${recovered.length}`);
          }
          // Автозапуск очередей, переживших рестарт: pending без активного хода
          // и без осознанной остановки (`queueStopped`). Сессии саб-агентов не
          // продолжаем — решение за родителем. `light`-список не подходит:
          // он очищает `pendingMessages`.
          try {
            // `light`: без истории (`messages`/`checkpoints`) — полный список
            // сессий с историями давал пик heap и OOM на инстансах с сотнями
            // сессий. Очередь (`pendingMessages`) в light сохраняется.
            const sessions = await sessionManager.listSessions(undefined, {
              includeArchived: false,
            });
            let queueCandidates = 0;
            let inFlightResumed = 0;
            for (const s of sessions) {
              if (s.archivedAt || s.sessionOrigin === 'subagent') continue;
              if (s.currentStream || s.status.blocked) continue;
              if (s.pendingMessages.length === 0) continue;
              queueCandidates += 1;
              try {
                // ADR-149: бюджет автовосстановления — до любых действий
                // (в т.ч. `queue.stalled`): при отказе очередь не трогаем, след
                // в истории оставляем.
                const plan = planBootRecovery({
                  sessions: [
                    {
                      id: s.id,
                      ...(s.parentId ? { parentId: s.parentId } : {}),
                      ...(s.sessionOrigin ? { sessionOrigin: s.sessionOrigin } : {}),
                      ...(s.status.recovery ? { recovery: s.status.recovery } : {}),
                    },
                  ],
                  config: recoveryBudget,
                })[0];
                if (plan?.action === 'deny') {
                  await recordRecoveryDenied(s.id, plan.reason, `recovery:queue:${s.id}`);
                  continue;
                }
                // ADR-155 п. 6: самостоятельно продолжается только **корень**
                // (паритет с core-контуром: ребёнка доигрывает родитель).
                if (plan?.action !== 'resume-main') continue;
                if (s.status.queueStopped) {
                  eventBus.publish(s.id, 'queue.stalled', {
                    pending_count: s.pendingMessages.length,
                  });
                  continue;
                }
                // Маркеры мог снять прошлый recovery, а сообщение осталось и в
                // истории, и в очереди. Это прерванный in-flight ход: продолжаем
                // его как resume (info-блок + метка `resumed`), а не как новую
                // очередь — иначе сообщение материализуется в историю повторно.
                const resume = await sessionManager.takePendingInFlight(s.id);
                if (resume) {
                  inFlightResumed += 1;
                  // Ход продолжается тем же швом, что и boot-план (`resume-main`):
                  // попытка бюджета, info-блок `restart_resumed`, метка
                  // `superseded_by_resume` на прежней остановке, запуск прогона
                  // (единый шов в core, копий в контурах нет).
                  await resumeInterruptedTurn({
                    sessionManager,
                    eventBus,
                    sessionId: s.id,
                    resumeMessage: resume,
                    resumeMain: (sessionId, resumeMessage) => {
                      queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
                        resumeMessage,
                      });
                    },
                    warn: (message) => console.warn(message),
                  });
                  continue;
                }
                await recordRecoveryAttempt(sessionManager, s.id);
                queueManager.createProcessor(s.id, sessionManager, eventBus, processMessage);
              } catch (err) {
                console.warn(
                  `[sessions] автозапуск очереди не выполнен: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            if (queueCandidates > 0) {
              // Только счётчики: ни id, ни содержимого сессий/сообщений.
              console.log(
                `[sessions] автозапуск очередей: кандидатов ${queueCandidates}, in-flight продолжено ${inFlightResumed}`,
              );
            }
          } catch (err) {
            console.warn(
              `[sessions] автозапуск очередей после рестарта: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        })
        .catch((err) => {
          console.warn(
            `[sessions] восстановление прерванных ходов: ${err instanceof Error ? err.message : String(err)}`,
          );
          // Планирование недоступно (сбой чтения прерванных ходов) — прежнее
          // поведение: открытые вопросы снимаются целиком. В core-контуре этот
          // случай закрыт повтором (`runBootRecovery`), здесь повтора нет, и
          // оставлять вопросы `pending` без хода нельзя (агент их не увидит).
          if (!questionService) return;
          void questionService.recoverOnStart().catch((recoverErr: unknown) => {
            console.warn(
              `[questions] восстановление открытых вопросов не удалось: ${
                recoverErr instanceof Error ? recoverErr.message : String(recoverErr)
              }`,
            );
          });
        });
    }, 60_000);
    bootRecovery.unref?.();
  }
  // Retention-очистка терминальных записей реестра (сразу + каждые 6 ч).
  const stopBackgroundRunPruner = storageDegraded
    ? () => {}
    : startBackgroundRunPruner(storageContext.backgroundRuns, {
        // Живой резолвер: retention-настройка применяется на каждом тике.
        getRetentionDays: () => backgroundSettings.getRetentionDays(),
      });
  // PROP-097 (блок 5b): retention логов фоновых процессов. Создаётся **до**
  // pruner'а записей реестра: лог удаляется, пока его запись ещё видна.
  const stopProcessLogPruner = storageDegraded
    ? () => {}
    : startProcessLogPruner(storageContext.backgroundRuns, storageContext.blobs, {
        // Живой резолвер: retention-настройка применяется на каждом тике.
        getRetentionDays: () => backgroundSettings.getRetentionDays(),
      });
  // ADR-094/ADR-115: метрики вложений (`synth_attachment_*`) — создаются до GC,
  // чтобы счётчик удалённых объектов был доступен при первом прогоне.
  const attachmentMetrics = metrics ? createAttachmentMetrics(metrics) : undefined;
  // ADR-115: GC осиротевших вложений (нет ссылок `blob_refs` + объект старше
  // `attachments.gcDays`; `<= 0` — без ограничения).
  const stopAttachmentPruner = storageDegraded
    ? () => {}
    : startAttachmentPruner({
        blobs: storageContext.blobs,
        blobRefs: storageContext.blobRefs,
        gcDays: () => attachmentsSettings.getConfig().gcDays,
        ...(attachmentMetrics ? { metrics: attachmentMetrics } : {}),
      });

  // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера
  // (`{workspacesRoot}/.synth-media/<uuid>`). После жёсткого kill раннер не
  // успевает убрать каталог (`finally` не выполняется) — такие каталоги
  // копятся на общем томе. TTL 1 ч, интервал 6 ч, best-effort: каталога нет —
  // нечего убирать (создавать его не надо). В деградированном режиме
  // хранилища уборка не нужна (медиа не обрабатывается).
  const stopMediaTempPruner = storageDegraded
    ? () => {}
    : startMediaTempPruner({ workspacesRoot: config.workspacesRoot });

  // ADR-094: доменные коллекторы. `metrics` приходит только при
  // `metrics.enabled=true` — иначе реестр остаётся пустым (`/metrics` → 404).
  // Фоновые таймеры `unref`-ятся; остановка — `stopMetricsCollectors` на
  // graceful shutdown (`app.ts`/`main.ts`).
  const stopMetricsCollectors: Array<() => void> = [];
  // ADR-094: доменные хуки (колбэки сервисов) — создаются только при включённых метриках.
  const schedulerJobMetrics = metrics ? createSchedulerMetrics(metrics) : undefined;
  const webhookDeliveryMetrics = metrics ? createWebhookMetrics(metrics) : undefined;
  const eventMetrics = metrics ? createEventMetrics(metrics) : undefined;
  // ADR-106 Ф1: решения Authority-слоя (`synth_authority_decisions_total`) —
  // лейблы только `action`/`effect`/`source`, без id (ADR-094).
  const authorityMetrics = metrics ? createAuthorityMetrics(metrics) : undefined;
  // PROP-136 (слайс 136a): append-only журнал исполнений `execute_shell`/
  // `sandbox_exec`. Managed-профиль включает его по умолчанию
  // (`security.commandAudit.enabled`, `loadBackendConfig`).
  const commandAuditMetrics = metrics ? createCommandAuditMetrics(metrics) : undefined;
  const commandAuditLog = createCommandAuditLog({
    dataDir,
    ...(config.synth.security?.commandAudit ? { config: config.synth.security.commandAudit } : {}),
    ...(commandAuditMetrics ? { metrics: commandAuditMetrics } : {}),
  });
  if (metrics) {
    // ADR-115: сервис вложений собирается внутри фабрики роутов сессий, куда
    // метрики не прокинуть — ставим хуки в sink коллектора (снимается на stop).
    stopMetricsCollectors.push(setAttachmentMetricsHook(attachmentMetrics ?? null));
    stopMetricsCollectors.push(attachBusMetrics(metrics, eventBus));
    stopMetricsCollectors.push(startSessionMetrics(metrics, sessionManager));
    stopMetricsCollectors.push(
      startStorageMetrics(metrics, {
        sessions: fileStore,
        projects: projectStore,
        providers: providerStore,
        models: modelStore,
        agents: agentStore,
        webhooks: webhookStore,
        schedules: scheduleStore,
        eventBindings: eventBindingStore,
        eventRoutes: routeRuleStore,
        dataDir,
        backend: storageContext.kind,
        degraded: () => Boolean(storageContext.degraded),
      }),
    );
    stopMetricsCollectors.push(registerDecisionMetrics(metrics));
    // ADR-094: размер журнала внешних событий (фон, раз в 5 минут).
    stopMetricsCollectors.push(startEventJournalMetrics(metrics, eventJournal));
    // ADR-094/PROP-047: метрики памяти (`synth_memory_*`) — пересчёт на скрейпе.
    stopMetricsCollectors.push(startMemoryMetrics(metrics, {
      facts: storageContext.memoryFacts,
      indexes: storageContext.memoryIndexes,
    }));
  }

  // ADR-107: телеметрия памяти — блоки памяти в промпте хода и recall-запросы
  // плагина памяти. Метрики выключены — телеметрии нет (плагин и ход работают
  // как раньше).
  const memoryTelemetry = metrics ? createMemoryTelemetry(metrics) : undefined;

  // ADR-052 (этап II): исходящие webhooks — реестр подписок (signing-секрет
  // `whsec_…` шифруется at-rest мастер-ключом), append-only журнал доставок и
  // движок над той же шиной `EventBus`, что обслуживает сессии/SSE. Движок
  // подписывается на ВСЕ события шины (`subscribeAll`) — паритет с core
  // `server/app.ts`; `webhooks.enabled: false` (дефолт) глушит диспетчеризацию.
  const webhooksConfig: WebhooksConfig = config.synth.webhooks;
  const webhookService = new WebhookService({
    store: webhookStore,
    deliveryStore: webhookDeliveryStore,
    eventBus,
    // ADR-094: исходящие доставки (ok/error/blocked + retries/duration).
    onDelivery: webhookDeliveryMetrics,
    config: {
      ...webhooksConfig,
      // Отдельный экземпляр политики (граница доверия не смешивается с tools).
      resolvePolicy: () => egressResolver.resolveWebhooks(),
    },
  });
  if (!storageDegraded) webhookService.start();
  // Retention-очистка журнала доставок: сразу при старте + каждые 6 ч (unref).
  const stopWebhookDeliveryPruner = storageDegraded
    ? () => {}
    : startWebhookDeliveryPruner(webhookDeliveryStore, {
        getRetentionDays: () => webhooksConfig.deliveryRetentionDays,
      });

  // Context builder
  const contextBuilder = new ContextBuilder(contextConfig, {
    profilesStore,
    projectDataDir: `${dataDir}/projects`,
    defaultLanguage: 'ru',
  });

  // Provider loader
  const providerLoader = (name: string): ProviderConfig | null => {
    // При старте загружаем все конфиги — JsonStore.list() не подходит для быстрого lookup
    // поэтому кешируем провайдеров в Map
    const provider = providerCache.get(name);
    // Fail-closed: отключённый администратором провайдер не создаётся ни в чате,
    // ни в ретраях, ни в пайплайнах/эмбеддингах/суммаризации.
    if (!provider || provider.enabled === false) return null;
    // PROP-145 (шаг 3b): `apiKey` в отдаваемом конфиге — уже разрешённое
    // значение (env > vault > legacy); при неразрешимой ссылке — ошибка с
    // машинным кодом (fail-closed вместо вызова API без ключа).
    return providerApiKeys.apply(provider);
  };

  // ADR-038: синхронизация провайдеров/моделей из переменных окружения (общая
  // core-реализация). Вызывается ПОСЛЕ создания providerStore/modelStore, но ДО
  // заполнения кэшей, чтобы env-провайдеры попали в providerCache/modelCache.
  // ADR-098 (W5): в деградации не пишем в фоллбек.
  if (!storageDegraded) await syncProvidersFromEnv(providerStore, modelStore);

  // Кеш провайдеров (заполняется при старте)
  const providerCache = new Map<string, ProviderConfig>();
  (await providerStore.list()).forEach((p) => {
    providerCache.set(p.name, p);
  });

  // Кеш моделей (заполняется при старте)
  const modelCache = new Map<string, ModelConfig>();
  (await modelStore.list()).forEach((m) => {
    modelCache.set(m.id, m);
  });

  // PROP-145 (шаг 3b): ключи провайдеров живут в vault (или в env), а не
  // plaintext в `providers/<name>.json`. Движок получает провайдера
  // **синхронно** (`providerLoader` → `toCoreProviderConfig`), поэтому ключи
  // разрешаются заранее единым резолвером (`resolveProviderApiKey`:
  // env > vault > legacy > none), а провайдер с неразрешимой ссылкой отказывает
  // fail-closed при первой попытке вызова (машинный код, не пустой ключ).
  // Пересборка — после мутаций каталога (`onApiKeysChanged` роутов провайдеров).
  const providerApiKeys = new ProviderApiKeyCache({
    load: (name) => providerCache.get(name) ?? null,
    names: () => [...providerCache.keys()],
    secrets: storageContext.secrets,
    env: process.env,
  });
  await providerApiKeys.refreshAll();

  // Загрузчик сохранённого контекстного окна модели (ModelConfig.contextWindow)
  const modelWindowLoader = (modelName: string): number => {
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 0;
      }
    }
    return 0;
  };

  // Резолв модели по id или имени (для LLM Proxy — гибридный режим).
  const modelLoader = (model: string): ModelConfig | null => {
    const byId = modelCache.get(model);
    if (byId) return byId;
    for (const m of modelCache.values()) {
      if (m.name === model) return m;
    }
    return null;
  };

  // ContextOptimizer
  const summarizationConfig: SummarizationConfig = config.synth.summarization;
  const contextOptimizer = new ContextOptimizer(contextConfig, providerLoader, summarizationConfig, modelWindowLoader, {
    // Вызов сжатия создаётся мимо `getProvider` — лимит вывода проводим сюда
    // же (та же политика, что у шага агента): каталог модели → `llm.maxTokens`.
    // Резолвер определён ниже; вызов ленивый (на момент сжатия он готов).
    resolveModelMaxOutputTokens: (providerName, modelId) => resolveModelMaxOutputTokens(providerName, modelId),
    defaultMaxOutputTokens: config.synth.llm.maxTokens,
  });

  // Set ContextOptimizer on QueueProcessorManager
  queueManager.setContextOptimizer(contextOptimizer);

  // Model price loader
  const modelPriceLoader = (modelName: string) => {
    // Поиск по имени модели в кэше (сначала по полному ID, потом по name)
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return {
          inputPrice: m.inputPrice,
          outputPrice: m.outputPrice,
          cacheReadPrice: m.cacheReadPrice,
          cacheWritePrice: m.cacheWritePrice,
          // Валюта: модель → провайдер → USD (обратная совместимость).
          currency: m.currency ?? providerCache.get(m.provider)?.currency ?? 'USD',
        };
      }
    }
    return null;
  };

  // LLM Gateway: общий AuditLogger создаётся снаружи, чтобы эндпоинт
  // GET /api/v2/audit и оркестратор писали/читали один и тот же JSONL-файл.
  const gatewayAuditLogger = new AuditLogger(
    config.synth.llmGateway.audit.logPath || join(dataDir, 'audit', 'llm-gateway.jsonl'),
  );

  // Полный лог запросов/ответов LLM (после обфускации) — один JSONL-файл для
  // записи (оркестратор) и чтения (GET /api/v2/logs/llm).
  const gatewayPayloadLogPath = config.synth.llmGateway.payloadLogPath
    || join(dataDir, 'audit', 'llm-payloads.jsonl');

  // ADR-036: runtime-настройка LLM Gateway (тумблер из UI, {dataDir}/settings.json)
  // приоритетнее config.yaml — мёржим при старте, чтобы шлюз применялся к оркестратору.
  const runtimeGateway = await settingsStore.getLlmGatewaySettings();
  const gatewayConfig = mergeLlmGatewayConfig(config.synth.llmGateway, runtimeGateway);

  // ADR-040: runtime-настройка защищённых путей (тумблер из UI, {dataDir}/settings.json)
  // приоритетнее config.yaml — мёржим при старте, чтобы защита применялась к оркестратору.
  const runtimeSecurity = await settingsStore.getSecuritySettings();
  const securityConfig = mergeSecurityConfig(config.synth.security, runtimeSecurity);
  if (securityConfig) {
    // ADR-023: env `SYNTH_SECURITY_PROMPT_INJECTION_*` перекрывает runtime и
    // config.yaml (приоритет env > runtime > config > default, по полю).
    securityConfig.promptInjection = resolvePromptInjection(
      config.synth.security?.promptInjection,
      runtimeSecurity.promptInjection,
    ).config;
  }
  // PROP-136b (слайс 136b-2a): зеркальный чекер команд (`security.commandPolicy`).
  // Managed-профиль поднимает `failMode` до `closed` (`loadBackendConfig`);
  // `enabled: true` без адреса — ошибка старта (fail-closed).
  const commandPolicyMetrics = metrics ? createCommandPolicyMetrics(metrics) : undefined;
  const commandPolicyProvider = securityConfig?.commandPolicy
    ? createCommandPolicyProvider(securityConfig.commandPolicy, {
        ...(commandPolicyMetrics ? { metrics: commandPolicyMetrics } : {}),
      })
    : null;
  // ADR-071 §2.3: runtime-политика встроенных инструментов (админка) приоритетнее config.yaml
  const runtimeToolsPolicy = await settingsStore.getToolsPolicy();
  const toolsPolicy = runtimeToolsPolicy ?? config.synth.tools.policy;
  // ADR-071 §2.3: runtime-политика MCP-инструментов (админка) приоритетнее config.yaml
  const runtimeMcpPolicy = await settingsStore.getMcpPolicy();
  const mcpPolicy = runtimeMcpPolicy ?? config.synth.mcp.policy;
  // ADR-071 §2.6: runtime-отключение инструментов (админка) приоритетнее config.yaml
  const runtimeToolsDisabled = await settingsStore.getToolsDisabled();
  const toolsDisabled: ToolsDisabledConfig =
    runtimeToolsDisabled ?? config.synth.tools.disabled ?? { capabilities: [], tools: [] };
  // ADR-126 §11: runtime-отключение скиллов (админка) — hard-gate системного уровня.
  const skillsDisabled = (await settingsStore.getSkillsDisabled())
    ?? { categories: [], groups: [], skills: [] };
  // ADR-126/ADR-069: project-trust гейт скиллов/команд/инструкций. Runtime
  // (`settings.json`/PG) приоритетнее `config.yaml`; применяется при старте —
  // `restartRequired` в API, инвариант 24.
  const effectiveSkillsTrustedProjectDirs =
    (await settingsStore.getSkillsTrustedProjectDirs())
    ?? config.synth.skills.trustedProjectDirs
    ?? [];
  // ADR-084: runtime/эффективный конфиг decision-слоя (админка) приоритетнее
  // config.yaml `decision`. Live-применяется ко всем трём потребителям
  // (микро-каскад, роутер, события ADR-089) через `live.setDecision`.
  const runtimeDecision = await settingsStore.getDecision();
  let effectiveDecisionSettings = mergeDecisionConfig(config.synth.decision, runtimeDecision);

  // Orchestrator
  const toolRegistry = createToolRegistry();
  const agentRegistry = createAgentRegistry(toolRegistry, join(dataDir, 'agents'));

  // ADR-090 (Ф3а): **один** реестр провайдеров блоков
  // системного промпта на инстанс — композер добавляет блоки в промпт сессии,
  // фасад плагинов (`PluginRuntime` → `PluginHost`) их регистрирует.
  const promptBlocks = new PromptBlockRegistry();

  // Набор ролей прежней поставки (`pm`/`developer`/`qa`/`analyst`/`auditor`)
  // заменён на `leader`/`fixer`/`tester`/`researcher`/`security-auditor`, но в
  // сторе остаются полные копии прежних встроенных агентов. Без миграции в
  // списке живут две роли сразу, а старая несёт подменённый `contextFile` при
  // прежней идентичности/правах (агент получает чужую роль с чужими правами).
  // Переносим пользовательские настройки в целевого встроенного агента,
  // устаревшую запись удаляем; идемпотентно.
  try {
    const migratedAgents = await migrateLegacyStoredAgents(agentStore);
    if (migratedAgents.length > 0) {
      console.info(`[agents] миграция устаревших агентов: ${migratedAgents.join(', ')}`);
    }
  } catch (err) {
    console.warn(
      `[agents] не удалось мигрировать устаревших агентов: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ADR-096 + ADR-086 §5: агенты из **стора** — в реестр при старте.
  // `createAgentRegistry` читает только файловый каталог `{dataDir}/agents`,
  // а при `storage.backend=postgres` стор агентов — это БД: агент, поставленный
  // пакетом расширения, после рестарта не попадал в реестр → Router не
  // резолвил `agentTemplate` (`resolveAgentTemplate` → `null`) и сессия не
  // создавалась. Merge — как в `GET /api/v2/agents` (override выигрывает).
  try {
    registerStoredAgents(agentRegistry, await agentStore.list());
  } catch (err) {
    console.warn(
      `[agents] не удалось загрузить агентов из стора: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ADR-126: сервис скиллов (discovery + instance-запись + каталог промпта).
  // ADR-116: instance-скиллы — порт слоя хранения (`storageContext.skills`):
  // при `storage.backend=postgres` это метаданные в SQL + содержимое в blobs.
  const skillService = new SkillService({
    dataDir,
    store: storageContext.skills,
    configPaths: config.synth.skills.paths,
    urls: config.synth.skills.urls,
    trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    toolsets: config.synth.skills.toolsets,
  });

  // ADR-126 §4: сервис сниппетов (`#`) — три уровня (`instance`/`project`/`user`),
  // discovery + запись файлов + раскрытие (mirror core).
  const snippetService = new SnippetService({
    dataDir,
    trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
  });

  // ADR-126 §1: slash-команды и bundles (mirror core).
  const commandService = new CommandService({
    config: {
      dataDir,
      commandsPaths: config.synth.commands.paths,
      bundlesPath: config.synth.commands.bundlesPath,
      conflict: config.synth.commands.conflict,
      maxArgumentsLength: config.synth.commands.maxArgumentsLength,
      maxRenderedBytes: config.synth.commands.maxRenderedBytes,
      toolsets: config.synth.skills.toolsets,
      trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
      inlineShell: config.synth.skills.inlineShell ?? false,
    },
    skillRuntime: skillService,
    skillSource: skillService,
    bundleStore,
  });

  // ADR-077: порт исполнения команд. Режим (`inline`/`remote`) — параметр
  // запуска процесса (инвариант 24), поэтому порт собирается здесь, при старте.
  // Тот же порт получают оркестратор (тулы, inline-shell, детект зависимостей)
  // и резолвер проектных инструкций.
  //
  // ADR-135: поверх config-уровня применяется **runtime-каталог профилей
  // исполнения** (`settings.json`/PG). Приоритет — **env/CLI > runtime >
  // config.yaml** (env/CLI разрешаются внутри `resolveExecutionConfig`,
  // ADR-023); каталог `profiles` runtime-секции **заменяет** каталог
  // config.yaml целиком. Секция `execution` — параметр запуска: порты пулов и
  // роутер создаются на старте, поэтому изменение требует рестарта
  // (`restartRequired` в `/api/v2/settings/execution`). Хранилище может быть
  // недоступно (деградация, ADR-098) — тогда действует config-уровень.
  const baseExecution = executionConfig ?? resolveExecutionConfig(config.synth, process.env);
  const runtimeExecution = await readExecutionRuntimeSettings(settingsStore);
  const execution = applyExecutionRuntimeSettings(baseExecution, runtimeExecution);
  // ADR-077: fail-closed проверка режима исполнения — **единственное** место
  // (backend `app.ts` разрешение секции не дублирует): неверный
  // `mode`/`failMode` — ошибка; `remote` без адресов/пакета исполнителя/
  // читаемого токена — старт прерывается, а не «молча уходит в inline».
  // Runtime-каталог профилей проверку не меняет (общий адрес секции и режим
  // остаются config/env-уровня).
  const executionCheck = await checkExecutionMode(execution);
  if (!executionCheck.ok) {
    throw new Error(executionCheck.message);
  }
  // PROP-135 D1/D2: браузерный MCP-сервер исполнителя (дефолт `playwright`)
  // остаётся подключённым — его вызывает `ExecutionPort.browserCall` напрямую
  // (`POST /mcp/call`), — но его инструменты не регистрируются: модели нужны
  // встроенные `browser_*`, а `playwright_*` были дублями в реестре/промпте.
  // `inline`/пустое имя → скрытых нет (прежнее поведение).
  mcpManager.setHiddenServers(hiddenMcpServersForExecution(execution));
  // ADR-094/ADR-077: метрики пула исполнителей (`synth_executor_*`) — приёмник
  // для клиента удалённого порта (очередь, занятость, ожидание, исход).
  const executorMetrics = metrics ? createExecutorMetricsCollector(metrics) : undefined;
  // PROP-135 Ф4b-1: при `provider: http` адреса исполнителей приходят от
  // provisioner'а — instance-порт собирается **лениво** (на instance-пул),
  // статический `execution.remote.url` не требуется.
  const executionPort = await createInstanceExecutionPort(
    execution,
    executorMetrics ? { metricsSink: executorMetrics } : undefined,
  );

  // PROP-135 Ф4a: роутер портов исполнения (пулы/профили). Порты профилей
  // создаются **на старте** (инвариант 24: `execution.*` — параметр запуска),
  // поэтому роутер синхронен: `portFor(profile)` отдаёт порт профиля.
  // Instance-порт переиспользуется (второй клиент удалённого пула не нужен).
  const executionRouter = await createExecutionRouter({
    config: execution,
    ...(executorMetrics ? { metricsSink: executorMetrics } : {}),
    instancePort: executionPort,
  });

  // PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
  // вызовов MCP-инструментов исполнителя (`project:<id>:browser:<profile>`).
  // Роутер не умеет отдавать ссылку (`poolRefFor` нет — `inline`/вырожденный
  // роутер) → резолвера нет: вызовы идут с инстанс-пула (прежнее поведение).
  const executorMcpResolvePool = createExecutorMcpPoolResolver(executionRouter);

  // PROP-132 (Ф3в): сервис терминалов инстанса — **один экземпляр на процесс**
  // (реестр живых терминалов, поток вывода, ввод, лимиты, аудит, метрики).
  //
  // Жизненный цикл — здесь, а не в `mount-routes.ts`: сервис гасится на
  // graceful shutdown (`stopTerminalService`), а мастер-выключатель
  // `terminal.enabled` применяется **live** (`setEnabled`): живые терминалы
  // закрываются, создание новых запрещается — рестарт не нужен.
  //
  // PROP-135: порт терминала выбирается **тем же** роутером, что и порт тулов
  // (профиль по binding'у + область пула + `workspaceSubPath`) — терминал живёт
  // на той же точке исполнения, что и ход сессии.
  const terminalPortResolver = createTerminalPortResolver({
    router: executionRouter,
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    projects: { load: (id: string) => projectStore.load(id) },
    agents: { get: (role: string) => agentRegistry.get(role) },
    workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
  });
  // Эффективные настройки секции `terminal` (env > runtime > config > default,
  // по каждому полю): читаются **до** сборки сервиса — параметры выполнения,
  // оболочка новых терминалов и журналирование ввода приезжают стартовыми
  // значениями, дальше меняются live из `/api/v2/settings/terminal`.
  const terminalRuntime = await settingsStore.getTerminal();
  const terminalSettings = resolveTerminalSettings({
    ...(config.synth.terminal ? { config: config.synth.terminal } : {}),
    runtime: terminalRuntime,
    env: process.env,
  });
  const terminalService = createTerminalService({
    port: executionPort,
    resolvePort: terminalPortResolver,
    blobs: storageContext.blobs,
    eventBus,
    commandAuditLog,
    ...(metrics ? { metrics } : {}),
    // ADR-148: правило idle терминала смотрит только `currentStream`.
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    limits: {
      idleMs: terminalSettings.idleMinutes * 60_000,
      maxPerProject: terminalSettings.maxPerProject,
      maxPerInstance: terminalSettings.maxPerInstance,
    },
    defaultShell: terminalSettings.shell,
    auditInput: terminalSettings.auditInput,
    // PROP-132 (Ф5): результат запуска команды в терминале приходит в сессию
    // **сообщением** — тем же нотификатором, что у фоновых шелл-процессов
    // (ADR-113): ровно одна копия (steer при активном ходе, иначе очередь).
    onRunFinished: async (run, terminal) => {
      const sessionId = terminal?.sessionId ?? run.sessionId;
      if (!sessionId) {
        // Терминал без привязки к сессии — уведомлять некуда (только лог).
        console.warn(
          `[terminal] терминал ${run.terminalId} не привязан к сессии — результат запуска ${run.runId} не доставлен`,
        );
        return;
      }
      await notifyBackgroundParent(sessionId, buildTerminalRunNotification(run));
    },
  });
  // PROP-132: восстановление терминалов из снимков — тот же порядок
  // приоритета. Значение применяется **до** восстановления: выключенное
  // восстановление → снимки не поднимаются (их уберёт reaper).
  terminalService.setAutoRestore(terminalSettings.autoRestore);
  // Снимки терминалов поднимаются **до** применения мастер-выключателя:
  // восстановление поднимает **процесс** (новый PTY) для терминалов, живых на
  // момент остановки, — при выключенном контуре они сразу закрываются
  // (`setEnabled(false)`), при включённом возвращаются с сохранённой историей
  // вывода.
  const restoredTerminals = await terminalService.restoreFromSnapshots();
  if (restoredTerminals > 0) {
    console.log(`[terminal] восстановлено терминалов из снимков: ${restoredTerminals}`);
  }
  terminalService.setEnabled(terminalSettings.enabled);

  // PROP-097 (блок 5b): сервис фоновых шелл-процессов (паритет с standalone).
  //
  // Тот же порт исполнения, что у тулов (ADR-077): фон — это лишь способ
  // ожидания, а не отдельный путь исполнения. Учёт прогона — общий реестр
  // фоновых прогонов (`kind: 'process'`), лог — blob-хранилище (ADR-096).
  // В деградированном режиме хранилища сервиса нет (писать некуда).
  //
  // Логгер сервиса: предупреждения — в вывод процесса (в journal — консоль).
  const processLogger = { warn: (message: string) => console.warn(message) };
  const processService = backgroundService
    ? new ProcessService({
        executionPort,
        background: backgroundService,
        blobs: storageContext.blobs,
        eventBus,
        // Снимок — fallback; живой предел лога читается при создании лога.
        limits: { maxLogBytes: config.synth.background.logMaxBytes },
        getMaxLogBytes: () => backgroundSettings.getMaxLogBytes(),
        logger: processLogger,
        // ADR-136/ADR-126 §5: терминальный переход фонового процесса
        // дописывает в журнал исполнений парную запись `finished`
        // (только метаданные — вывод процесса не пишется).
        onFinished: createScriptRunAuditFinisher({
          audit: commandAuditLog,
          logger: processLogger,
        }),
      })
    : undefined;

  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) — mirror core.
  //
  // Тот же экземпляр получают HTTP-роуты `/api/v2/sessions/:id/scripts*` и
  // тулы `script_list`/`script_run`. Создаётся только вместе с
  // `processService`: запускать скрипты негде (фоновые процессы в
  // деградированном режиме хранилища не создаются).
  const scriptService = processService
    ? new ScriptService({
        config: {
          dataDir,
          scriptsPaths: config.synth.scripts.paths,
          trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
        },
        processService,
      })
    : undefined;

  // ADR-114: сервис worktree (per-session рабочий каталог).
  //
  // Один инстанс на процесс: его получают HTTP-роуты проектов
  // (`/projects/:id/worktrees*`), тулы `git_worktree_*` и привязка сессии
  // (`PATCH /sessions/:id { worktreeId }`). Порт инвентаря — из контекста
  // хранения (ADR-096); git-команды — через порт исполнения (ADR-077);
  // `onUpdated` публикует `worktree.updated` в каналы сессий проекта
  // (ADR-114 §6, ADR-024). В деградированном режиме хранилища сервиса нет
  // (писать некуда — split-brain).
  const worktreeService = storageDegraded
    ? undefined
    : new WorktreeService({
        repository: storageContext.worktrees,
        workspacesRoot: config.workspacesRoot,
        execution: executionPort,
        defaultWorkingDir,
        // Привязанная живая сессия — по полю `session.worktree` (ADR-114 §1.3).
        resolveAttachedSession: async (worktreeId: string) => {
          const sessions = await sessionManager.listSessions(undefined);
          return sessions.find((s) => s.worktree?.worktreeId === worktreeId)?.id;
        },
        onUpdated: (projectId: string, detail) => {
          void publishWorktreeUpdated({ eventBus, sessionStore: sessionManager }, {
            projectId,
            ...(detail.worktreeId !== undefined ? { worktreeId: detail.worktreeId } : {}),
            action: detail.action,
          });
        },
      });

  // ADR-114 §7.4: sweep осиротевших записей worktree при старте процесса
  // (записи без каталога — их чистит и prune проекта, §7.3). Фоново: старт
  // **не блокируется**, ошибка — в лог, процесс продолжает жить. В деградированном
  // режиме хранилища сервиса нет — вычищать нечего.
  if (worktreeService) startWorktreeSweeper(worktreeService);

  // ADR-070 §2.9.1/ADR-101: зависимости окружения (git/rg/sh) — детекция при
  // старте, fail-open при ошибке. Общий для оркестратора и движка пайплайнов
  // (контекст шага, ADR-101 §10).
  //
  // ADR-077: проба бинарников идёт **через порт исполнения** — в split-режиме
  // они ищутся в окружении исполнителя. Порт передаётся здесь: кэш детекции
  // модульный, порт берётся из первого вызова (fail-closed в remote-режиме).
  const runtimeDeps = await detectRuntimeDeps(executionPort);

  // ADR-106 Ф1/Ф2: Authority-слой. Решение считается и пишется в журнал
  // (`{dataDir}/audit/authority.jsonl` через порт). При `authority.enabled`
  // **без** `authority.shadow` решение **применяется** (Ф2): `deny`/`ask`
  // сужают решение permission-слоя. Секция `authority` выключена по умолчанию:
  // слой считает решения только когда его явно включили.
  const authorityPolicy = (await storageContext.authorityPolicy?.getPolicy()) ?? null;
  const authorityGuard = config.synth.authority?.enabled
    ? new AuthorityGuard({
        enabled: true,
        shadow: config.synth.authority.shadow,
        journal: storageContext.authorityDecisions,
        policy: authorityPolicy,
        // ADR-094: счётчик решений Authority-слоя (`synth_authority_decisions_total`).
        onDecision: authorityMetrics?.onDecision,
      })
    : undefined;

  // PROP-145 (фаза 5d): шов `canUseSecret` получает **сужающий** слой Authority.
  // Гейт собирается из того же guard'а (один экземпляр слоя на инстанс):
  // `deny`/`ask` сужают базовое право использовать секрет, `allow` не добавляет
  // ничего; слой выключен — гейта нет, поведение прежнее.
  const secretAuthority = authorityGuard
    ? createSecretAuthorityGate({ guard: authorityGuard })
    : undefined;

  // ADR-106 Ф3: реестр подтверждений. Задаётся **только** в enforced-режиме
  // (слой Authority применяет решения): ответ на `permission_reply` принимает
  // лишь носитель покрывающего гранта — не «кто видит сессию» (дыра
  // «`VIEWER` подтверждает мутирующий тул»).
  const approvalRegistry = authorityGuard?.enforced
    ? new ApprovalRegistry({
        coverage: createApprovalCoverageResolver({
          policy: authorityPolicy,
          profile: async (sessionId, principal) => {
            // ADR-148: профилю отвечающего нужны только атрибуты доступа сессии
            // (`ownerId`/`userId`) — метаданные без истории.
            const session = await sessionManager.getSessionMeta(sessionId);
            const project = session?.projectId
              ? await projectStore.load(session.projectId)
              : null;
            return buildApprovalResponderProfile({
              principal,
              sources: { session, project },
            });
          },
        }),
      })
    : undefined;

  /**
   * ADR-115: модальности модели — только из её конфига (каталог провайдера при
   * синхронизации моделей либо ручной override). Справочника модальностей в
   * ядре нет (решение 2026-10-27): не нашли — `undefined`, и гидратация
   * вложений их не фильтрует (ошибку модальности вернёт провайдер).
   *
   * Один резолвер на инстанс: тот же нужен шагам пайплайна (ADR-115 × ADR-101),
   * иначе сессии и прогоны разошлись бы по фильтру модальностей.
   */
  const resolveModelModalities = (
    providerName: string,
    modelId: string,
  ): ModelConfig['modalities'] => {
    const direct = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (direct?.modalities?.length) return direct.modalities;
    let prefixMatch: ModelConfig['modalities'];
    for (const model of modelCache.values()) {
      if (model.provider !== providerName || !model.modalities?.length) continue;
      if (model.name === modelId) return model.modalities;
      // В сессии имя может нести суффикс (например, `-1017`).
      if (!prefixMatch && modelId.startsWith(model.name)) prefixMatch = model.modalities;
    }
    return prefixMatch;
  };

  /**
   * Совместимость протокола по каталогу: `provider.compatibility` (JSON
   * провайдера) + shorthand `ModelConfig.requiresReasoning` +
   * `model.compatibility` (каталог/ручной override). Порядок слоёв —
   * provider → shorthand → модель (модель перекрывает).
   * `undefined` — явных значений нет, работают эвристики провайдера.
   */
  const resolveModelCompatibility = (
    providerName: string,
    modelId: string,
  ): ModelCompatibility | undefined => {
    const providerCompat = providerCache.get(providerName)?.compatibility;
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    const shorthand: ModelCompatibility | undefined = model?.requiresReasoning !== undefined
      ? { requireReasoning: model.requiresReasoning }
      : undefined;
    if (!providerCompat && !shorthand && !model?.compatibility) return undefined;
    return mergeModelCompatibility(providerCompat, shorthand, model?.compatibility);
  };

  /**
   * Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`): кап для
   * резолва `max_tokens` и источник значения при авто-лимите сессии.
   * `undefined` — у модели лимит неизвестен (или не положителен).
   */
  const resolveModelMaxOutputTokens = (
    providerName: string,
    modelId: string,
  ): number | undefined => {
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    return typeof model?.maxOutputTokens === 'number' && model.maxOutputTokens > 0
      ? model.maxOutputTokens
      : undefined;
  };

  /** Доступность провайдера для понятной ошибки хода (`provider_disabled`). */
  const providerAvailability = (name: string): 'ok' | 'missing' | 'disabled' => {
    const provider = providerCache.get(name);
    if (!provider) return 'missing';
    return provider.enabled === false ? 'disabled' : 'ok';
  };

  /** Включена ли модель (`false` — отключена); нет записи — `undefined`. */
  const resolveModelEnabled = (providerName: string, modelId: string): boolean | undefined => {
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    return model ? model.enabled !== false : undefined;
  };

  /**
   * Запись каталога по паре — тот же поиск, что у `resolveModelEnabled`
   * (`<provider>/<model>`, id модели, затем по `ModelConfig.name`): один разбор
   * пары на все проверки каталога.
   */
  const findCatalogModel = (providerName: string, modelId: string): ModelConfig | undefined => {
    const direct = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (direct) return direct;
    for (const candidate of modelCache.values()) {
      if (candidate.provider !== providerName) continue;
      if (candidate.name === modelId) return candidate;
    }
    return undefined;
  };

  /**
   * ACL модели по каталогу (`ModelConfig.access`): `undefined` — записи нет,
   * не блокируем (как и у `resolveModelEnabled`). Тот же резолвер получают
   * HTTP-приём промпта, WS-канал, список каталога и движок.
   */
  const resolveModelAccess = (
    providerName: string,
    modelId: string,
  ): ModelAccessHolder | undefined => findCatalogModel(providerName, modelId);

  /**
   * Шов ACL моделей для точек входа (HTTP-фабрики, WS-канал, движок): каталог
   * по паре + роли владельца из профиля — один объект, чтобы правила доступа не
   * разъехались между путями (инвариант 16: принципал выводится в core, а не в
   * каждом обработчике).
   *
   * `ownerRoles` — роли из профиля владельца (`ProfileStore.loadProfile`): нужны
   * путям без снимка запроса — cron/таймеры/фон и «чужой» ADMIN в сессии
   * пользователя. Групп у владельца вне снимка нет (их взять неоткуда —
   * fail-closed, осознанно).
   */
  const modelAccessGate: ModelAccessGate = {
    lookup: resolveModelAccess,
    ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
    // Локального владельца standalone в managed нет: иначе `local`-сессии из
    // импортированных данных получали бы `ADMIN`-bypass ACL в многопользовательском
    // инстансе (`MODEL_ACCESS_BYPASS_ROLES`).
    isLocalOwner: () => false,
  };

  /**
   * Принципал владельца сессии для ACL моделей
   * (`resolveSessionModelAccessPrincipal`) — **единственное** правило «кого
   * проверяем»: снимок ролей/групп сообщения (ADR-140 Ф2, зафиксирован при
   * приёме ввода), иначе роли профиля владельца через тот же гейт.
   */
  const resolveModelAccessPrincipal = async (
    session: { ownerId?: string; userId?: string },
    message?: Message,
  ): Promise<ModelAccessPrincipal | null> => resolveSessionModelAccessPrincipal({
    session,
    ...(message?.principal ? { snapshot: message.principal } : {}),
    gate: modelAccessGate,
  });

  // Workstream A1: снимок метаданных инстанса для read-only тула `synth_info`
  // (managed). Секретов нет: только флаги наличия ключей/настроек.
  const authDebug = config.auth.debugMode === true;
  const oidcEnabled = config.auth.oidc?.enabled === true;
  const apiKeyConfigured = Boolean(config.auth.apiKey || process.env.SYNTH_API_KEY);
  const instanceMeta: InstanceRuntimeMeta = {
    mode: 'managed',
    server: { port: config.port },
    auth: {
      mode: authDebug ? 'debug' : oidcEnabled ? 'oidc' : apiKeyConfigured ? 'api-key' : 'unknown',
      localKeyPresent: existsSync(join(dataDir, 'secrets/api-key')),
      apiKeyConfigured,
      oidcEnabled,
      debug: authDebug,
    },
    storage: {
      backend: resolveStorageBackend(config.synth, process.env),
      degraded: storageDegraded,
    },
    features: {
      mcp: true,
      metrics: config.synth.metrics.enabled === true,
      memory: true,
      restartMode: process.env.SYNTH_RESTART_MODE ?? 'disabled',
    },
  };

  /**
   * Планировщик обращений к провайдерам (п.9): **один** реестр загрузки на
   * процесс (ключ `provider:model:num_ctx`, лимит — `ProviderConfig.concurrency`
   * → `llm.defaultConcurrency` по типу провайдера → без ограничения).
   * Менеджер и standalone-контур собирают его так же — второй экземпляр дал бы
   * два независимых лимита на одного провайдера.
   */
  const providerLoadRegistry = new ProviderLoadRegistry({
    defaultLimits: config.synth.llm.defaultConcurrency ?? { ollama: 1 },
    waitTimeoutMs: config.synth.llm.queueWaitTimeoutMs ?? 300_000,
    ...(metrics ? { metrics } : {}),
  });

  // Явная аннотация: замыкания `sessionControl` ниже читают сам оркестратор
  // (лениво, в момент вызова тула) — без неё вывод типа зацикливается.
  const orchestrator: ChatOrchestrator = new ChatOrchestrator({
    sessionManager,
    eventBus,
    hooks,
    // ADR-106 Ф1/Ф2: шов решения Authority-слоя (считает, журналит и —
    // в enforced-режиме — применяет решение).
    authorityGate: authorityGuard?.gate,
    // PROP-145 (фаза 5d): тот же слой — сужающий гейт для решений
    // `canUseSecret` в тулах и кэше значений обфускации.
    ...(secretAuthority ? { secretAuthority } : {}),
    // ADR-106 Ф3: реестр подтверждений (привязка к ходу + носитель гранта).
    ...(approvalRegistry ? { approvalRegistry } : {}),
    // ADR-029: отдельное хранилище ожиданий подтверждения (ADR-096) —
    // персистентная копия ожидания, переживающая рестарт инстанса. Документ
    // сессии не трогаем: запись в него — полная замена истории, а результаты
    // параллельных тулов пишутся точечно (`appendMessage`, ADR-118 §4).
    ...(storageDegraded ? {} : { pendingApprovalRepository: storageContext.pendingApprovals }),
    // ADR-077: порт исполнения команд (inline — исполнение в процессе).
    executionPort,
    // PROP-135 Ф4a: роутер портов — порт тулов выбирается по профилю
    // сессии (`session.settings.executorProfile`).
    executionRouter,
    // ADR-135/PROP-135: эффективная секция `execution` — из неё выводится вид
    // среды исполнения (блок `[СРЕДА ИСПОЛНЕНИЯ]` в системном промпте).
    executionConfig: execution,
    // PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
    // вызовов MCP-инструментов исполнителя: по `projectId` цели — адреса и
    // токен пула `project:<id>:browser:<profile>`. Роутер не умеет отдавать
    // ссылку (`poolRefFor` нет) → резолвера нет, вызовы идут с инстанс-пула
    // (прежнее поведение).
    ...(executorMcpResolvePool ? { executorMcpResolvePool } : {}),
    // ADR-102: сборщик `usage`/`decision` роллапов (write-path).
    analytics,
    // ADR-157: бюджет — граница шага + дельта-учёт расхода шага.
    budgets: budgetService,
    // Журнал решений по подтверждениям прав (`scope:'permission'`): цикл хода
    // пишет автоматические решения по правилам (режим `all`), менеджер
    // ожиданий — все исходы подтверждения (`onDecision` внутри оркестратора).
    permissionAudit: permissionAuditSink,
    contextBuilder,
    contextConfig,
    providerLoader,
    contextOptimizer,
    modelPriceLoader,
    dataDir,
    toolRegistry,
    agentRegistry,
    // Реестр агентов как порт хранения — тулы `synth_agent_*` (тот же store,
    // что у HTTP-роутов `createAgentRoutes`).
    agentStore,
    // ADR-091/ADR-092: тулы обслуживания инстанса (`synth_maintenance_*`,
    // `synth_backup_*`, `synth_restore_*`, `synth_restart_request`) — те же
    // зависимости, что у HTTP-фабрики `createMaintenanceRoutes` (без второго
    // контекста хранения: проба БД и план миграций идут через `storageContext`).
    // Прав на инстанс это не даёт: write-тулы закрыты ADMIN-гейтом
    // (`isInstanceAdmin`), а plan-режим блокирует их permission-слоем.
    maintenance: {
      dataDir,
      secretKey: resolveSecretKey(config.synth),
      env: process.env,
      audit: storageContext.maintenanceAudit,
      storageBackend: resolveStorageBackend(config.synth, process.env),
      ...(storageContext.health
        ? { dbHealth: () => storageContext.health!() }
        : {}),
      ...(storageContext.schemaMigrations
        ? { schemaMigrations: (o?: { dryRun?: boolean }) => storageContext.schemaMigrations!(o) }
        : {}),
      // ADR-155 п. 9: проверка `tool-pairs` — история через порт сессий.
      ...(storageDegraded ? {} : { sessionHistory: createSessionRepositoryHistorySource(storageContext.sessions) }),
      // Этап «модель агента авторитетна»: `agent-model-prefix` — записи агентов
      // и имена провайдеров через порты документов (не файлы напрямую).
      ...(storageDegraded ? {} : { agents: storageContext.agents, providers: storageContext.providers }),
    },
    // ADR-092: сессии инстанса из чата (`synth_sessions_active`,
    // `synth_session_stop`, `synth_session_resume`). «Стоп» — тот же шов, что у
    // роута `POST /:id/abort` (`sessions/turn-abort.ts`), возобновление —
    // штатный funnel очереди (`enqueueUserMessage`, ADR-089/ADR-118); счётчики
    // фоновой работы — одним проходом по реестрам. Замыкания ленивые:
    // `orchestrator`/`processMessage` читаются в момент вызова тула, а не при
    // сборке контекста.
    sessionControl: {
      abortTurn: (sessionId, session) => abortSessionTurn(
        { sessionManager, orchestrator, queueManager, eventBus },
        sessionId,
        session,
      ),
      resumeSubagent: (sessionId, note) => orchestrator.startSubagentResume(
        sessionId,
        note !== undefined ? { prompt: note } : undefined,
      ),
      enqueueContinuation: async (sessionId, message) => Boolean(await enqueueUserMessage(
        sessionManager,
        eventBus,
        sessionId,
        message,
        queueManager,
        processMessage,
        // ADR-036: обфускация user-сообщения до записи в историю — паритет с
        // prompt-путём (сообщение-продолжение пишется как user-реплика).
        (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
      )),
      isProcessorRunning: (sessionId) => queueManager.isRunning(sessionId),
      approvalCounts: () => orchestrator.listPendingApprovalCounts(),
      // PROP-132: живые терминалы привязаны к сессии; непривязанные в снимок
      // сессий не попадают.
      terminals: () => {
        const counts = new Map<string, number>();
        for (const record of terminalService.list()) {
          if (!record.sessionId) continue;
          counts.set(record.sessionId, (counts.get(record.sessionId) ?? 0) + 1);
        }
        return counts;
      },
      ...(backgroundService
        ? {
          // ADR-111/ADR-113: только идущие прогоны (терминальные — история).
          backgroundRuns: async () => {
            const counts = new Map<string, number>();
            for (const run of await backgroundService.list({ status: 'running' })) {
              counts.set(run.sessionId, (counts.get(run.sessionId) ?? 0) + 1);
            }
            return counts;
          },
        }
        : {}),
    },
    // ADR-090: тот же реестр, что у фасада плагинов
    // (ниже, `PluginRuntime`) — блоки плагинов попадают в промпт сессии.
    promptBlocks,
    // Диагностика сессии из чата (только чтение): `synth_session_inspect`,
    // `synth_permission_journal`, `synth_session_pending`,
    // `synth_session_history`. Порты — те же, что у HTTP-чтений (журнал
    // решений — `securityAudit`, ожидания — `StorageContext.pendingApprovals`),
    // база правил — конфиг инстанса. В деградированном режиме порты не
    // передаются (fail-closed, ADR-098).
    diagnostics: {
      ...(storageDegraded ? {} : { securityAudit, pendingApprovals: storageContext.pendingApprovals }),
      getInstancePermission: () => config.synth.permission,
    },
    mcpManager,
    // Workstream A1: реестр MCP и снимок инстанса — read-only тулы
    // `synth_info`/`synth_mcp_list`/`synth_mcp_test`. Политика читается live.
    mcpRegistry: mcpRegistryStore,
    // PROP-145 (шаг 2a): порт секретов — `synth_mcp_add`/`synth_mcp_update`
    // проверяют право использовать секрет vault (`auth.kind: 'secret'`).
    vaultSecrets: storageContext.secrets,
    // ADR-151: тулы `synth_secret_*` — источники обратного индекса ссылок на
    // записи vault: ровно те порты, что получает HTTP-фабрика
    // `createSecretsRoutes` (реестр MCP, SSH-ключи, подписки webhooks, конфиги
    // провайдеров, метаданные сессий).
    secretRefs: {
      mcpRegistry: mcpRegistryStore,
      sshKeys: storageContext.sshKeys,
      webhooks: storageContext.webhooks,
      providers: providerStore,
      sessions: sessionManager,
    },
    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault пишет
    // атрибутированную запись журнала (`scope:'vault'`); в деградированном
    // режиме порт не передаётся (fail-closed, ADR-098 — как у diagnostics).
    ...(storageDegraded ? {} : { securityAudit }),
    getMcpNetworkPolicy: () => egressResolver.resolveMcp(),
    instanceMeta,
    projectStore,
    // Онбординг: тул `profile_update` сохраняет ответы интервью в профиль.
    profilesStore,
    // ADR-076 §T6: тот же store, что у git/ssh-роутов — без дублей инстансов.
    sshKeyStore,
    // ADR-076: таймауты сетевых git-операций (`git.cloneTimeoutMs`/`fetchTimeoutMs`)
    // для git-сервиса тулов `project_repo_*`; git-роуты получают те же значения.
    ...(config.synth.git?.cloneTimeoutMs !== undefined
      ? { gitCloneTimeoutMs: config.synth.git.cloneTimeoutMs }
      : {}),
    ...(config.synth.git?.fetchTimeoutMs !== undefined
      ? { gitFetchTimeoutMs: config.synth.git.fetchTimeoutMs }
      : {}),
    // Таймауты git-тулов по классу операции: локальные изменяющие и сетевые.
    ...(config.synth.git?.localTimeoutMs !== undefined
      ? { gitLocalTimeoutMs: config.synth.git.localTimeoutMs }
      : {}),
    ...(config.synth.git?.networkTimeoutMs !== undefined
      ? { gitNetworkTimeoutMs: config.synth.git.networkTimeoutMs }
      : {}),
    // ADR-096 (W2.4): словари классификации — порт из контекста хранения.
    dictionaryStore,
    // ADR-115/ADR-116: blob-порт гидратации вложений — из контекста хранения
    // (managed: тот же корень, что у раздачи/записи blob'ов).
    blobs: storageContext.blobs,
    // ADR-115: модальности модели — из её конфига (общий резолвер инстанса,
    // выше: им же пользуются шаги пайплайнов).
    resolveModelModalities,
    // Совместимость протокола (provider+model) из каталога.
    resolveModelCompatibility,
    // Лимит вывода модели из каталога (кап `max_tokens`) + дефолт `llm.maxTokens`.
    resolveModelMaxOutputTokens,
    // Понятные ошибки движка: провайдер/модель отключены — fail-closed.
    providerAvailability,
    resolveModelEnabled,
    // ACL модели: запись каталога по паре + принципал владельца сессии
    // (fail-closed на шаге подготовки хода: cron/таймеры/фон/steering/`task`
    // идут им же — правило одно на HTTP, WS и движок).
    resolveModelAccess,
    resolveModelAccessPrincipal,
    // Пара агента авторитетна: половина пары резолвится по каталогу, а не из
    // сессии/родителя.
    resolveModelProviders: (modelName: string) => modelProvidersOf(modelCache.values(), modelName),
    defaultMaxOutputTokens: config.synth.llm.maxTokens,
    // ADR-115: `attachments.workspaceFallback` — материализация отброшенных
    // вложений в workspace; live-конфиг (проверяется на каждый ход).
    attachmentsConfig: () => attachmentsSettings.getConfig(),
    // Политика контекстного окна — live-геттер (перед каждым LLM-вызовом).
    contextWindowPolicy: () => contextWindowSettings.getPolicy(),
    // Бюджет промпта саб-агента — live-геттер (runtime-настройка из UI).
    getSubagentMaxInputTokens: () => subagentMaxInputTokensSettings.getValue(),
    // ADR-149: бюджет автовосстановления — тот же, что у boot-плана
    // (`recoveryBudget` выше): авто-возобновление упавшего саб-агента и
    // crash-loop считаются по одной политике в обоих профилях (standalone/managed).
    getRecoveryBudget: () => recoveryBudget,
    // Режим doom-loop (soft — прежнее поведение, hard — остановка с
    // возможностью продолжить): config.yaml/env, применяется при старте.
    doomLoopMode: config.synth.llm.doomLoop?.mode,
    // ADR-115: каталог моделей инстанса для агента (тул `list_models`):
    // тот же `modelStore`, что у `GET /api/v2/models` (каталог провайдеров +
    // ручные override), поэтому модальности совпадают с UI.
    listModels: () => modelStore.list(),
    // ADR-115: порт ссылок на blob-объекты — для инъекции вложений тулов
    // (`ToolResult.attachments`, включая `attach_workspace_file`).
    blobRefs: storageContext.blobRefs,
    workspacesRoot: config.workspacesRoot,
    // ADR-075: backend — managed-режим, workspace вне workspacesRoot запрещён.
    workspaceManaged: true,
    // ADR-075: без defaultWorkingDir сессия без проекта получала бы
    // {dataDir}/workspaces/default мимо runtime-override settings/workspace.
    defaultWorkingDir,
    routerConfig: config.synth.router,
    // ADR-084: decision-слой микро-каскада (config.decision).
    decisionConfig: effectiveDecisionSettings,
    permissionConfig: permissionSettings.getConfig(),
    defaultPlanMode: config.synth.session.planMode,
    // Секция `session.autoTitle` — авто-именование сессии (ранний триггер).
    ...(config.synth.session?.autoTitle ? { autoTitle: config.synth.session.autoTitle } : {}),
    securityConfig,
    gatewayConfig,
    // PROP-136 (слайс 136a): журнал исполнений команд — тот же экземпляр
    // читает `GET /api/v2/audit/commands`.
    commandAudit: commandAuditLog,
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд (нет — прежнее поведение).
    ...(commandPolicyProvider ? { commandPolicy: commandPolicyProvider } : {}),
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    gatewayPatternStore: patternStore,
    // ADR-090: бюджет времени фильтров LLM-вызовов
    // (`plugins.llmFilterTimeoutMs`); реестр — `orchestrator.getLlmFilters()`.
    llmFilterTimeoutMs: config.synth.plugins?.llmFilterTimeoutMs,
    // ADR-094: реестр метрик (только при `metrics.enabled`) — LLM-вызовы
    // сессий учитываются и при выключенном LLM Gateway.
    metrics,
    // Планировщик обращений к провайдерам (п.9): единый реестр загрузки.
    loadRegistry: providerLoadRegistry,
    // ADR-107: телеметрия блоков памяти в промпте хода
    // (`synth_memory_context_*`).
    ...(memoryTelemetry ? { onMemoryContext: memoryTelemetry.recordContext } : {}),
    cachePolicy: config.synth.llm.cache,
    toolsPolicy,
    mcpPolicy,
    toolsDisabled,
    // ADR-126 §11: системный hard-gate скиллов (runtime-настройка).
    skillsDisabled,
    // ADR-070 §2.9.1: зависимости окружения (git/rg/sh) — детекция при старте.
    // Проба бинарников — через тот же порт исполнения (ADR-077).
    runtimeDeps: await detectRuntimeDeps(executionPort),
    // ADR-071 §2.6: калибровка chars-per-token по модели (runtime-настройки).
    tokenRatioLoader: (model) => settingsStore.getTokenRatio(model),
    onTokenRatioCalibrated: (model, ratio) => settingsStore.setTokenRatio(model, ratio),
    // ADR-126 §5: каталог скиллов в промпт + тул `skill`.
    skillRuntime: skillService,
    // ADR-126 §1: резолвинг `/`-команд до LLM.
    commandRuntime: commandService,
    // ADR-069 Фаза 1: проектные инструкции (merged chain AGENTS.md).
    instructionsConfig: config.synth.instructions,
    // ADR-069 Фаза 2a: project-trust гейт инструкций (config.skills.trustedProjectDirs).
    instructionsTrustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    // ADR-089: late-bound funnel создания сессий для тула `task` (саб-агент).
    // Сервис создаётся ниже (после оркестратора) — геттер читает его в рантайме.
    getRequestSessionService: () => requestSessionService,
    // ADR-051: late-bound резолвер активности расписания в сессии (ScheduleStore
    // создаётся ниже) — включает статический блок `Scheduler` в промпт.
    isSchedulerActive: (sid) => scheduleStore.hasEnabledTargetFor(sid),
    // PROP-141 (Часть D): сервис переноса сессии (late-bound — собирается
    // после движка таймеров) → extra тулов `project_attach`/`project_create`.
    getMoveService: () => moveServiceRef.service,
    // PROP-141 (этап 6): движок таймеров/будильников (late-bound — тот же
    // экземпляр, что у HTTP-роутов `/api/v2/timers*`) и порт реестра →
    // extra тулов `timer`/`alarm`.
    getTimerService: () => timerServiceRef.service,
    timerRepository: storageContext.timers,
    // ADR-101/ADR-051: late-bound рантайм автоматизации для встроенных тулов
    // (`pipeline_*`/`schedule_*`) — движок пайплайнов и шедулер создаются ниже,
    // поэтому геттер отдаёт актуальный снимок в момент хода.
    getAutomationRuntime: () => automationRuntime,
    // «Стоп»: персистентный флаг отмены сессии — прерывает длинный
    // многоитерационный Tool Use на границе итерации (backoff/гонка).
    // ADR-148: флаг — в метаданных (`status`), история не читается.
    isCancelRequested: async (sid) =>
      (await sessionManager.getSessionMeta(sid))?.status.cancelRequested === true,
    // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» — тул
    // `question` задаёт вопрос и ждёт ответа пользователя.
    ...(questionService ? { questionService } : {}),
    // Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов — тул
    // `task` с `background: true` регистрирует фонового саб-агента и
    // возвращает управление сразу (PROP-096).
    ...(backgroundService ? { backgroundService } : {}),
    // ADR-104 × ADR-111/ADR-113: остаток steer-очереди в конце хода — в очередь.
    requeueSteerMessages: (sessionId, messages, opts) =>
      requeueSteerMessages(sessionId, messages, opts.autostart),
    // PROP-097: сервис фоновых шелл-процессов — тот же экземпляр, что у
    // реестра и тула `execute_shell` (через `ctx.extra.processService`).
    ...(processService ? { processService } : {}),
    // ADR-126 §5: реестр скриптов проекта — тулы `script_list`/`script_run`
    // (через `ctx.extra.scriptService`) и HTTP-роут `/sessions/:id/scripts*`.
    ...(scriptService ? { scriptService } : {}),
    // PROP-132 (Ф5): сервис интерактивных терминалов — тот же экземпляр, что у
    // HTTP-роутов `/api/v2/terminals*` (через `ctx.extra.terminalService`).
    terminalService,
    // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер:
    // runtime-настройка (`/api/v2/settings/ssh`) применяется без рестарта.
    // `tools` (дефолт) — ключ в окружение команд не попадает; `agent` — ключи
    // роли агента выдаются вызову `execute_shell` (эфемерный `ssh-agent`).
    getSshMode: () => sshModeSettings.getMode(),
    // ADR-114: сервис worktree — тулы `git_worktree_*` (инвентарь
    // per-session рабочих каталогов проекта).
    ...(worktreeService ? { worktreeService } : {}),
    // Снимок — fallback; живой геттер читается при сборке контекста каждого
    // вызова (runtime-тумблер `background.enabled` действует без рестарта).
    backgroundEnabled: config.synth.background.enabled,
    getBackgroundEnabled: () => backgroundSettings.isEnabled(),
    // Предохранитель по объёму промпта саб-агента (`agents.subagentMaxInputTokens`).
    subagentMaxInputTokens: config.synth.agents.subagentMaxInputTokens,
    // Лимит глубины вложенности саб-агентов (`agents.subagentDepth`): при
    // превышении тул `task` отказывает до создания дочерней сессии.
    subagentDepth: config.synth.agents.subagentDepth,
    // Общий предел вывода инструментов (`tools.outputMaxLines`/
    // `tools.outputMaxBytes`) — усечение результата тула с пояснением.
    toolOutputLimits: {
      maxLines: config.synth.tools.outputMaxLines ?? DEFAULT_TOOL_OUTPUT_MAX_LINES,
      maxBytes: config.synth.tools.outputMaxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
    },
  });

  // ADR-029: восстановление ожиданий подтверждения после рестарта инстанса.
  //
  // Живой реестр ожиданий живёт в памяти процесса и после рестарта пуст, а
  // вопрос пользователю — ещё актуально. Персистентная копия лежит в
  // **отдельном хранилище ожиданий** (`storage.pendingApprovals`, ADR-096) —
  // в документе сессии её быть не может (гонка lost update с точечной
  // записью истории, ADR-118 §4).
  //
  // Паттерн — тот же, что у `questionService.recoverOnStart()`: best-effort,
  // ошибка не роняет старт.
  if (!storageDegraded) {
    try {
      await orchestrator.restorePendingApprovals();
    } catch (err) {
      console.warn(
        `[permission] восстановление ожиданий подтверждения не удалось: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // ADR-090 (Ф5б-2): эффективный конфиг слоя = config.yaml (+env) поверх
  // runtime-настроек (`settings.json`/PG): админка `/api/v2/settings/plugins`
  // пишет runtime, рантайм собирается при старте (применение — рестартом,
  // инвариант 24), поэтому слияние делается **здесь**, а не в рантайме.
  const effectivePluginsConfig = mergePluginsConfig(
    config.synth.plugins,
    await settingsStore.getPlugins(),
  );

  // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
  // (`plugins.lock.json` — источник истины), список со статусом активации и
  // точки `activate`/`deactivate` для HTTP API/CLI (Ф5б-2/3). Реестры — **те же**
  // экземпляры, что у оркестратора (`promptBlocks`, `getLlmFilters()`, `toolRegistry`).
  // `plugins.executionEnabled=false` (дефолт) → `activateInstalled()` — no-op.
  // Ф4б-2: транспорты исполнения плагина (`inline` — в процессе core,
  // `remote` — отдельный процесс на loopback). Менеджер процессов гасится в
  // `PluginRuntime.dispose()` при остановке инстанса.
  const pluginProcessManager = new PluginProcessManager({
    secretsDir: join(dataDir, 'secrets'),
    // PROP-145 (фаза 5c): токен плагинов — в vault (источник истины), файл
    // `secrets/plugin-token` — материализация для реплик на общем PVC.
    secrets: storageContext.secrets,
    logger: { warn: (message: string) => console.warn(`[plugin-process] ${message}`) },
  });

  // ADR-090 (WP-F): сервис эмбеддингов фасада (`facade.embed`).
  //
  // Эмбеддинги плагина идут **тем же** путём, что и остальные LLM-вызовы:
  // провайдер создаётся `ProviderFactory`, оборачивается в `GatewayProvider`
  // (`orchestrator.wrapProviderWithGateway`) — значит, работают guard'ы,
  // обфускация, rate-limit, аудит и embedding-фаза фильтров `llmFilters`
  // (инвариант 3, ADR-036). Плагин провайдера напрямую не достаёт.
  //
  // Провайдер/модель приходят из фасада: конфиг инстанса
  // (`plugins.embeddingProvider`/`plugins.embeddingModel`) с перекрытием
  // аргументом вызова. `GatewayProvider.embed` принимает **одну** строку —
  // батча в v1 нет, поэтому цикл по текстам.
  const pluginEmbed: PluginEmbedFn = async (texts, opts) => {
    const providerName = opts?.provider?.trim() ?? '';
    if (!providerName) {
      throw new PluginFacadeError(
        'plugin.embedding_not_configured',
        'Эмбеддинги не сконфигурированы: задайте plugins.embeddingProvider ' +
          '(или передайте провайдера в вызове facade.embed).',
      );
    }
    const sharedConfig = providerLoader(providerName);
    if (!sharedConfig) {
      throw new PluginFacadeError(
        'plugin.embedding_not_configured',
        `Провайдер «${providerName}» не найден в инстансе — эмбеддинги недоступны.`,
      );
    }
    const model = opts?.model?.trim() || sharedConfig.defaultModel || '';
    const provider = orchestrator.wrapProviderWithGateway(
      ProviderFactory.create(
        providerName,
        toCoreProviderConfig(sharedConfig, model, undefined, resolveModelCompatibility(providerName, model)),
      ),
    );
    const vectors: number[][] = [];
    for (const text of texts) {
      vectors.push(await provider.embed(text));
    }
    return vectors;
  };

  const pluginRuntime = new PluginRuntime({
    layout: resolvePluginLayout({ dataDir, env: process.env }),
    config: effectivePluginsConfig,
    hostVersion: SYNTH_VERSION,
    audit: storageContext.pluginAudit,
    lock: storageContext.pluginLock,
    promptBlocks,
    llmFilters: orchestrator.getLlmFilters(),
    tools: toolRegistry,
    // PROP-047 §2.1: порты памяти инстанса — фасад плагина отдаёт **scoped**
    // доступ (namespace навязывает хост). Порты обязательны в
    // `StorageContext`, поэтому сервис доступен всегда.
    memory: {
      memoryFacts: storageContext.memoryFacts,
      memoryIndexes: storageContext.memoryIndexes,
    },
    loaders: {
      inline: createInlinePluginLoader(),
      remote: createRemotePluginLoader({ processManager: pluginProcessManager }),
    },
    processManager: pluginProcessManager,
    // ADR-090 (WP-F): сервис эмбеддингов фасада — через Gateway (инвариант 3).
    embed: pluginEmbed,
    // ADR-107: телеметрия recall/search-запросов памяти
    // (`synth_memory_recall_*`).
    ...(memoryTelemetry ? { memoryTelemetry: memoryTelemetry.recordRecall } : {}),
    // Инвариант 27: мутации памяти плагином публикуют `memory.updated`
    // (chokepoint — scoped-обёртка портов, `engine/plugins/scoped-memory.ts`).
    memoryEvents: eventBus,
  });

  const processMessage = orchestrator.createProcessMessage();

  /**
   * ADR-155 (аддендум B1): «ответ на вопрос → продолжение хода» — паритет с
   * core-контуром: если хода нет, а вызов `question` в истории открыт, ответ
   * человека надо довести до модели — служебной репликой штатного funnel'а
   * очереди (`enqueueUserMessage`: очередь + автостарт процессора).
   */
  const resumeAfterQuestion = questionService
    ? createQuestionAnswerContinuation({
        sessionManager,
        isTurnRunning: (sessionId) => queueManager.isRunning(sessionId),
        enqueueContinuation: async (sessionId, message) => Boolean(await enqueueUserMessage(
          sessionManager,
          eventBus,
          sessionId,
          message,
          queueManager,
          processMessage,
          // ADR-036: обфускация user-сообщения до записи в историю.
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
        )),
      })
    : undefined;

  // ADR-089: ядро маршрутизации внешних событий и единый funnel создания сессий.
  // Funnel подключён к `POST /sessions` и тулу `task` (Этап 5); приём внешних
  // событий — на следующих этапах. Сторы bindings/ключей/журнала/правил/claim,
  // дедуп и расписания/jobs — из единого контекста хранения (собраны выше).
  // ADR-089 (Блок 3): runtime-настройки «События» (админка) поверх config.yaml.
  const runtimeEvents = await settingsStore.getEvents();
  const effectiveEvents = mergeEventsConfig(config.synth.events, runtimeEvents);
  let effectiveEventsSettings = effectiveEvents;
  const eventRouter = new EventRouter({
    bindingStore: eventBindingStore,
    journal: eventJournal,
    hooks,
    dedupStore,
    // ADR-094: решения Router (kind; `bind` → `bound`).
    metrics: eventMetrics,
    config: {
      allowedSources: effectiveEvents.allowedSources,
      defaultMode: effectiveEvents.defaultMode,
      defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
      autoBind: effectiveEvents.autoBind,
      autoBindAgentTemplate: effectiveEvents.autoBindAgentTemplate,
    },
  });
  // ADR-089 (Блок 2): retention-очистка журнала событий (сразу + каждые 6 ч).
  const stopEventJournalPruner = storageDegraded
    ? () => {}
    : startEventJournalPruner(eventJournal, {
        getRetentionDays: () => effectiveEventsSettings.journalRetentionDays,
      });
  // ADR-051 (срез) / ADR-089: правило маршрутизации cron-событий по расписанию
  // (паритет с core `server/app.ts`; store без дублей).
  eventRouter.registerRuleProvider(
    new SchedulerRuleProvider(scheduleStore, effectiveEvents.ephemeralTtl),
  );
  // PROP-141 (Часть B): правило маршрутизации срабатываний таймеров/будильников.
  // Источник свой (`timer`), тип свой (`timer_fired`) — правила cron и внешних
  // событий не затрагиваются.
  eventRouter.registerRuleProvider(new TimerRuleProvider());
  // ADR-089: правила маршрутизации по матчу события (после scheduler).
  eventRouter.registerRuleProvider(
    new ProjectRuleProvider(routeRuleStore, effectiveEvents.ephemeralTtl),
  );
  // ADR-084 × ADR-089: decision-маршрутизация при промахе декларативных правил
  // (opt-in `events.decisionRouting`). Паритет с core `server/app.ts`.
  eventRouter.registerRuleProvider(
    new DecisionRuleProvider({
      resolver: {
        getDecisionProvider: (name, model) => orchestrator.getDecisionProvider(name, model),
      },
      getEventsConfig: () => ({
        decisionRouting: effectiveEventsSettings.decisionRouting,
        defaultEphemeralTtl: effectiveEventsSettings.ephemeralTtl,
      }),
      getDecisionConfig: () => effectiveDecisionSettings,
      getAgentCandidates: (): DecisionAgentCandidate[] =>
        agentRegistry.list().map((agent) => ({
          id: agent.id,
          displayName: agent.displayName,
          description: agent.description,
        })),
      // ADR-102: персистентные decision-метрики (ось provider/model).
      analytics,
    }),
  );
  // ADR-089: резолвинг `agentTemplate` (события/правила) через `AgentRegistry`:
  // неизвестный или отключённый агент → `null`.
  const resolveAgentTemplate = (template: string): string | null => {
    const agent = agentRegistry.get(template);
    return agent && agent.enabled ? agent.id : null;
  };
  // EventHub — центральный диспетчер подписок. Создаётся до funnel: колбэк
  // `onSessionMaterialized` подписывает клиентов владельца на сессии,
  // созданные после их подключения (`subscribeToSession`, ADR-089).
  // PROP-133 §6: проекты — чтобы подписка покрывала сессии всех видимых
  // проектов (не только свои).
  const eventHub = new EventHub(eventBus, sessionManager, projectStore);
  // ADR-089: резолвер внешнего отправителя (профиль `identities`, principalId) в
  // пользователя инстанса; override `identityMap` — приоритетнее профиля.
  // `getIdentityMap` читает актуальное значение — `onEventsChange` обновляет
  // runtime-настройку live. Вынесен в локальную константу: переиспользуется
  // в `deps` и в `deliver` (attribution: `displayName` приоритетнее `payload.from`).
  const resolveExternalIdentity = createExternalIdentityResolver({
    profiles: profilesStore,
    getIdentityMap: () => effectiveEventsSettings.identityMap,
  });
  // ADR-089/ADR-051: учёт экземпляров пайплайна (ADR-100) — состояние
  // автомата публикации живёт в ядре (решение владельца), add-on отдаёт
  // артефакт по id. Трекер работает через порт `storage.pipelines`.
  const pipelineTracker = new PipelineTracker({ repository: pipelineStore });
  // ADR-089: дефолтные `provider`/`model` инстанса — общий seam для funnel'а
  // сессий и движка пайплайнов (ADR-101): приоритет — runtime-пара «Модели»
  // (provider+model), затем config.yaml (llm.defaultProvider/defaultModel).
  const resolveLlmDefaults = async (): Promise<{ provider?: string; model?: string }> => {
    const pair = await settingsStore.getDefaultModel();
    if (pair) return { provider: pair.provider, model: pair.model };
    return {
      provider: config.synth.llm.defaultProvider,
      model: config.synth.llm.defaultModel,
    };
  };
  const requestSessionService = new RequestSessionService({
    sessionManager,
    eventRouter,
    bindingStore: eventBindingStore,
    hooks,
    config: {
      defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
      unknownAgentTemplate: effectiveEvents.unknownAgentTemplate,
    },
    resolveAgentTemplate,
    // ADR-089: маппинг идентичности внешнего отправителя на владельца сессии
    // (`events.identityMap`) — напр. Telegram-чат → человек.
    identityMap: effectiveEvents.identityMap,
    // ADR-089: резолвинг внешнего отправителя → владелец сессии.
    resolveExternalIdentity,
    // ADR-089 (claim-flow): неизвестному отправителю выдаём одноразовый код
    // подтверждения владения идентичностью (`provider`/`externalId` — из
    // серверного разбора `identity.principalId`).
    issueIdentityClaim: async (event) => {
      const principalId = event.identity?.principalId;
      if (!principalId) return null;
      const parsed = parsePrincipalId(principalId);
      if (!parsed) return null;
      const claim = await identityClaimStore.create({
        provider: parsed.provider,
        externalId: parsed.externalId,
        ...(event.identity?.chatKey ? { chatKey: event.identity.chatKey } : {}),
        principalId,
      });
      return { code: claim.code, expiresAt: claim.expiresAt };
    },
    // ADR-089: подписка хаба на сессию владельца сразу после материализации —
    // чтобы клиент, подключённый до создания сессии (events-funnel), получал
    // её события. `subscribeToSession` синхронно ставит подписки, поэтому
    // последующая доставка события не теряется.
    onSessionMaterialized: (session) => {
      const owner = session.ownerId || session.userId;
      if (!owner) return;
      void eventHub.subscribeToSession(owner, session.id).catch((e: unknown) =>
        console.warn('subscribeToSession failed:', e),
      );
    },
    // ADR-089: дефолтные provider/model инстанса (llm.defaultProvider/defaultModel)
    // — для сессий из внешних событий (materialize ephemeral/bind), чтобы агент
    // мог ответить без ручной простановки модели. Приоритет: runtime-пара
    // «Модели» (provider+model), затем config.
    resolveLlmDefaults,
    // ADR-089: агент по умолчанию инстанса — чтобы сессия из внешнего события
    // (auto-bind/bind/ephemeral) фиксировала `settings.agentRole` и UI рисовал
    // бейдж агента (паритет с `POST /api/v2/sessions`). Источник — админка
    // «Агенты» (`getDefaultAgentId`) поверх `DEFAULT_AGENT_ID`.
    resolveDefaultAgent: getDefaultAgentId,
    // п.13: дефолтный агент/модель проекта (`project.llm`) — приоритет выше
    // инстансных дефолтов и ниже явного запроса. Читается best-effort (проекта
    // нет/секции нет — инстансный дефолт).
    resolveProjectLlm: async (projectId: string) =>
      (await projectStore.load(projectId).catch(() => null))?.llm,
    // ADR-089/ADR-051: учёт экземпляров пайплайна (ADR-100) — решение с
    // `pipeline: {id, step}` продвигает автомат пайплайна; учёт best-effort.
    pipelineTracker,
    // ADR-089: UI-событие после материализации внешнего события.
    publish: (type, sessionId, data) => eventBus.publish(sessionId, type, data),
    deliver: async (sessionId, event, mode, context) => {
      // ADR-051: cron-сообщение — от системного пользователя `Scheduler`, текст
      // задания — чистый контент сообщения (описание Scheduler — в system-блоке).
      let message = eventToMessage(event);
      // ADR-089: для слинкованного человека `displayName` из резолвера приоритетнее
      // имени из `payload.from` (tg-имя). Cron (`Scheduler`) не переопределяем.
      // PROP-141: таймер — системный автор `Timer`, его не переопределяем.
      if (
        event.source !== 'cron'
        && event.source !== TIMER_EVENT_SOURCE
        && event.identity?.principalId
      ) {
        try {
          const linked = await resolveExternalIdentity(event.identity);
          if (linked?.displayName) message.author = linked.displayName;
        } catch {
          // attribution не критична — оставляем автора из `eventToMessage`
        }
      }
      // ADR-089 (этап 5): эффективные роли отправителя — в metadata хода.
      if (context) {
        message.metadata = {
          ...(message.metadata ?? {}),
          effective_roles: context.roles,
          identity_linked: context.linked,
        };
      }
      if (mode === 'run') {
        // ADR-036: обфускация user-сообщения ДО сохранения в историю (паритет с
        // prompt-путём — core routes/sessions.ts).
        const queued = await enqueueUserMessage(
          sessionManager, eventBus, sessionId, message, queueManager, processMessage,
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
        );
        // ADR-115 × ADR-089: ссылки на вложения события — только после успешной
        // постановки (иначе GC удалит объект, на который сообщение не ссылается).
        if (queued) {
          await addEventAttachmentRefs(storageContext.blobRefs, event, message.id);
        }
      } else if (mode === 'steer') {
        // PROP-141 (Часть B, «Доставка»): доставка срабатывания таймера —
        // **как завершение фонового процесса** (ADR-113/ADR-104): ход идёт —
        // вклинивание в него на границе шага, хода нет — обычная очередь с
        // автоходом, фоллбек — запись в историю. Ровно одна копия в истории
        // гарантирует сам нотификатор (`createBackgroundParentNotifier`).
        //
        // Ошибка доставки **пробрасывается наружу**: движок таймеров по ней
        // ставит `outcome:'error'` (и `lastError` у записи).
        await notifyBackgroundParent(sessionId, message);
      } else {
        // ADR-036: `defer` тоже кладёт сообщение в историю — обфусцируем до
        // постановки. Старт процессора не выполняем (только очередь владельца).
        message = await orchestrator.obfuscateUserMessageForHistory(sessionId, message);
        const queued = await sessionManager.addPendingMessage(sessionId, message);
        if (queued) {
          await addEventAttachmentRefs(storageContext.blobRefs, event, message.id);
        }
      }
    },
  });

  // ADR-089: ingress-точка приёма внешних событий (Этап 6).
  // ADR-115 × ADR-089: сервис вложений проверяет ссылки `attachments[]` события
  // (объект есть, метаданные совпадают со sidecar) и даёт лимиты
  // `attachments.maxFilesPerMessage`/`maxBytesPerFile` (runtime-настройки — живые).
  // ADR-115 × ADR-077: медиа-раннер — единая точка запуска ffmpeg. Inline —
  // локально, remote — на исполнителе в общем workspace (`requires: ['ffmpeg']`).
  const mediaRunner = createMediaRunner({
    blobs: storageContext.blobs,
    executionPort,
    workspacesRoot: config.workspacesRoot,
    log: (message) => console.warn(message),
  });
  // ADR-115: серверные миниатюры вложений (content-addressed `.thumbs`).
  // Настройки (`attachments.thumbnail`: enabled/maxWidthPx) — тот же live-резолвер,
  // что у `AttachmentService` (runtime-патч применяется без рестарта).
  const attachmentThumbnails = new ThumbnailService({
    blobs: storageContext.blobs,
    runner: mediaRunner,
    config: () => attachmentsSettings.getConfig().thumbnail,
    log: (message) => console.warn(message),
  });
  const eventAttachmentService = new AttachmentService({
    blobs: storageContext.blobs,
    config: () => attachmentsSettings.getConfig(),
    thumbnails: attachmentThumbnails,
  });
  const eventIngress = new EventIngress({
    requestSessionService,
    metrics: eventMetrics,
    attachments: eventAttachmentService,
  });

  // ADR-101 (Э5): движок пайплайнов — второй движок рядом с оркестратором
  // (ADR-101 §1). Собирается в точке сборки (никаких глобальных синглтонов):
  // шаг пайплайна не сессия, но окружение то же — порты хранилища (ADR-096),
  // permission-слой (ADR-029), промпт (ADR-070), Gateway (ADR-036).
  //
  // HTTP-роутов у движка нет (Э6): он живёт в `deps` и используется
  // вызывающим кодом (запуск прогона/возобновление — Э6).
  const pipelinePermissions: PipelinePermissionDeps = {
    permissionConfig: permissionSettings.getConfig(),
    runtimeDeps,
    // Журнал решений по правам (`scope:'permission'`) — тот же шов, что у
    // оркестратора: решения по правилам шага видны в общем журнале инстанса.
    audit: permissionAuditSink,
  };
  // ADR-036/ADR-101: провайдер шага — **всегда** через `GatewayProvider`
  // (обёртка оркестратора: та же точка, что у пула провайдеров). Провайдер
  // не кэшируется — обёртка подхватывает live-конфиг LLM Gateway.
  // ADR-101 §4 × `AgentDefinition`: провайдер/модель/температура/sampling
  // агента шага (`ctx.step.agent`) приоритетнее дефолтов инстанса — резолвер
  // общий с core-точкой сборки (`resolvePipelineStepProvider`).
  const resolvePipelineProvider = (ctx: StepExecutionContext): Promise<BaseProvider | null> =>
    resolvePipelineStepProvider(ctx, {
      resolveLlmDefaults,
      loadProviderConfig: providerLoader,
      // Пара агента шага авторитетна (тот же шов, что у хода/саб-агента):
      // «модель без провайдера» резолвится по каталогу моделей инстанса.
      resolveModelProviders: (modelName: string) => modelProvidersOf(modelCache.values(), modelName),
      toProviderConfig: (shared, model) =>
        toCoreProviderConfig(shared, model, undefined, resolveModelCompatibility(shared.name, model)),
      createProvider: (name, config, temperature, topP, topK) =>
        ProviderFactory.create(name, config, temperature, topP, topK),
      wrapProvider: (provider) => orchestrator.wrapProviderWithGateway(provider),
      // ADR-101 §4 × (ACL/allowlist/`MODEL_DISABLED`): пара и агент шага
      // проверяются **до** создания провайдера — теми же резолверами, что у хода
      // (принципал — владелец проекта прогона). Иначе шаг ходил бы в LLM мимо
      // запретов, которые ход соблюдает.
      access: {
        resolveModelEnabled,
        modelAccess: modelAccessGate,
      },
    });
  // ADR-101 §9 / ADR-116: артефакты прогонов — байты в общем blob-порте
  // (отдельного хранилища артефактов нет). Тот же инстанс получают выход `file`
  // (запись) и HTTP-раздача артефактов прогона (`GET
  // /pipeline-runs/:runId/artifacts/:name`), иначе route отдавал бы 404.
  const pipelineArtifacts = new PipelineArtifactStore({
    blobs: storageContext.blobs,
    blobRefs: storageContext.blobRefs,
  });
  const pipelineEngine = new PipelineEngine({
    // ADR-096: порты спецификаций пайплайнов и прогонов — из контекста хранения.
    pipelines: storageContext.projectPipelines,
    runs: storageContext.pipelineRuns,
    // ADR-101 §4: исполнители видов шага (tool/script/human/agent).
    executors: [
      createToolStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
      createScriptStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
      createHumanStepExecutor(),
      createAgentStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
    ],
    // ADR-101 §9: выходы пайплайна — сессия/файл/шлюз/none.
    exits: [
      createPipelineExitHandler({
        sessionManager,
        projectStore,
        eventBus,
        ingress: eventIngress,
        // ADR-155 п. 2: результат шага — только каналом доставки (тот же
        // нотификатор, что у фоновых прогонов): ход идёт — steer, иначе
        // очередь + автоход. Прямой записи в историю нет.
        notify: notifyBackgroundParent,
        // ADR-116: выход `file` дополнительно кладёт байты в blob-порт —
        // артефакт прогона переживает очистку workspace.
        artifacts: pipelineArtifacts,
        workspacesRoot: config.workspacesRoot,
        resolveLlmDefaults,
        // ADR-089: владелец сессии, созданной выходом, — владелец проекта
        // прогона (резолвится в обработчике выхода). Без проекта владельца нет:
        // сессия инстансная (видима ADMIN/LEAD) — права уточняются в Э6.
        onSessionMaterialized: (session) => {
          const owner = session.ownerId || session.userId;
          if (!owner) return;
          void eventHub.subscribeToSession(owner, session.id).catch((e: unknown) =>
            console.warn('subscribeToSession failed:', e),
          );
        },
      }),
    ],
    // ADR-101 §2.12: инстансные события прогона (новая шина не заводится).
    eventBus,
    // ADR-094: метрики прогонов (`synth_pipeline_*`).
    metrics: metrics ? createPipelineMetrics(metrics) : undefined,
    // ADR-101 §4/ADR-070: промпт шага — тем же сборщиком, что у сессий.
    composer: orchestrator.getComposer(),
    // IPI шага (ADR-101): тот же фильтр контента тулов, что у хода и
    // саб-агента. Конфиг — **живой** геттер оркестратора (runtime-настройка
    // безопасности применяется без рестарта), словари — порт инстанса.
    securityContentFilter: {
      getConfig: () => orchestrator.getSecurityConfig(),
      dictionaryStore,
    },
    // ADR-135/PROP-135: среда исполнения шага — та же, что у сессий.
    environmentKind: orchestrator.getEnvironmentKind(),
    resolveProvider: resolvePipelineProvider,
    resolveLlmDefaults,
    // ADR-115 × ADR-101: вложения прогона — тот же сервис вложений, что у
    // приёма событий (чтение `attachments/…`, sidecar-метаданные, лимиты) и
    // тот же blob-порт артефактов, что у HTTP-раздачи (`artifacts/…`).
    attachments: eventAttachmentService,
    artifacts: pipelineArtifacts,
    resolveModalities: resolveModelModalities,
    deriveAttachment: createPipelineAttachmentDerive({
      config: () => attachmentsSettings.getConfig(),
      attachments: eventAttachmentService,
      blobs: storageContext.blobs,
      // Инвариант 3: LLM-вызов только через gateway — провайдер aux-модели
      // обёрнут той же обвязкой, что и провайдер шага.
      resolveProvider: async (provider, model) => {
        try {
          const sharedConfig = providerLoader(provider);
          if (!sharedConfig) return null;
          return orchestrator.wrapProviderWithGateway(
            ProviderFactory.create(
              provider,
              toCoreProviderConfig(sharedConfig, model, undefined, resolveModelCompatibility(provider, model)),
            ),
          );
        } catch {
          return null;
        }
      },
      hasFfmpeg: () => isFfmpegAvailable(executionPort).catch(() => false),
      executionPort,
      workspacesRoot: config.workspacesRoot,
      promptTemplate: (language) => contextConfig.getMediaDeriveTemplate(language),
      language: 'ru',
      log: (message) => console.warn(message),
    }),
    attachmentsNoticeTemplate: (language) => contextConfig.getAttachmentsDroppedTemplate(language),
    // ADR-101 §10: контекст шага — те же объекты, что собраны для сессий.
    projectStore,
    toolRegistry,
    mcpManager,
    instructionsResolver: orchestrator.getInstructionsResolver(),
    agentRegistry,
    skillsCatalog: skillService,
    runtimeDeps,
    workspacesRoot: config.workspacesRoot,
    // ADR-077/PROP-135: контур исполнения шага — те же порт и роутер, что у
    // сессий: плагинный тул получает `ctx.runtime` (PROP-138), `sandbox_exec`
    // находит пул по классу `sandbox`, а per-project монтирование PVC —
    // `executionWorkspaceSubPath` (движок считает его от `workspacesRoot`).
    executionPort,
    executionRouter,
  });

  // ADR-101/ADR-051: движок пайплайнов появился — отдаём его тулам
  // `pipeline_*` через рантайм автоматизации (late-bound).
  automationRuntime.engine = pipelineEngine;

  // ADR-101: встроенные шаблоны пайплайнов инстанса (сид при старте).
  // Идемпотентно: существующий шаблон не перезаписывается. Ошибка сидирования
  // **не** роняет старт — только предупреждение в лог. В деградированном
  // режиме (ADR-098) хранилище read-only — запись не выполняется вовсе.
  if (!storageDegraded) {
    try {
      await ensureBuiltinPipelines({
        pipelines: storageContext.projectPipelines,
        logger: {
          info: (message) => console.log(message),
          warn: (message) => console.warn(message),
        },
      });
    } catch (err) {
      console.warn(
        `[pipelines] не удалось засеять встроенные шаблоны: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ADR-051 (срез) / ADR-089: планировщик публикует cron-события через ingress.
  // `start()` гейтится конфигом (`scheduler.enabled: false` — тикер не стартует),
  // ошибки старта логируются и не роняют процесс; остановка — `stopScheduler`.
  const schedulerTickMs = config.synth.scheduler.tickSec * 1000;
  // ADR-097: `leaderElection=postgres` требует advisory-локов backend'а
  // (`storage.backend=postgres`); иначе — предупреждение и AlwaysLeader.
  if (config.synth.scheduler.leaderElection === 'postgres' && !storageContext.locks) {
    console.warn(
      '[scheduler] leaderElection=postgres, но backend не предоставляет advisory-локи ' +
        '(нужен storage.backend=postgres) — используется AlwaysLeader',
    );
  }
  // ADR-051/ADR-089 + PROP-141: **общий** лидер-выбор для шедулера и движка
  // таймеров. Второй лок означал бы двух владельцев (тик расписаний в одной
  // реплике, таймеров — в другой), а `FileMutex` повторно не захватывается тем
  // же экземпляром. `SharedLeader` — один лок на оба тикера.
  //
  // ADR-051 (дополнение): выбор лидера — **периодический** процесс с ретраем и
  // heartbeat (`LeaderCoordinator`), а не однократный `acquire()` на старте.
  // Иначе под, проигравший гонку за advisory-лок при rolling update, оставался
  // не-лидером навсегда: тикеров нет, ретрая нет — хотя лок уже свободен.
  const leaderElection = config.synth.scheduler.leaderElection;
  const leaderName =
    leaderElection === 'postgres' && storageContext.locks
      ? 'postgres'
      : leaderElection === 'file'
        ? 'file'
        : 'always';
  const leader = new LeaderCoordinator({
    inner: new SharedLeader(
      leaderElection === 'file'
        ? new FileLeader({ dataDir, tickMs: schedulerTickMs })
        : leaderElection === 'postgres' && storageContext.locks
          ? storageContext.locks.createLeader({ name: 'scheduler/leader', tickMs: schedulerTickMs })
          : new AlwaysLeader(),
    ),
    tickMs: schedulerTickMs,
    name: leaderName,
  });
  // Старт цикла не роняет процесс: ошибка попытки — warn, дальше цикл ретраит.
  void leader.start().catch((err) => {
    console.warn(
      `[leader] не удалось запустить выбор лидера: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  const schedulerService = new SchedulerService({
    scheduleStore,
    ingress: eventIngress,
    jobStore,
    tickMs: schedulerTickMs,
    defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
    catchUp: config.synth.scheduler.catchUp,
    jobRetentionDays: config.synth.scheduler.jobRetentionDays,
    // ADR-030 (Ф0 ADR-090): хук `schedule_fired` (async, метаданные расписания).
    hooks,
    // ADR-094: завершённые Job (outcome + дрейф cron).
    onJob: schedulerJobMetrics,
    // ADR-101: цель расписания `mode:'pipeline'` — прямой запуск прогона.
    // Прогон идёт в фоне: ждём только `onStarted` (id прогона), не конца.
    runPipeline: async ({ projectId, pipelineId, version, payload, dedupKey }) => {
      const started = new Promise<PipelineRunRecord>((resolve, reject) => {
        const p = pipelineEngine.run({
          projectId,
          pipelineId,
          ...(version !== undefined ? { version } : {}),
          trigger: { kind: 'schedule', source: 'cron', type: 'schedule_fired', payload, dedupKey },
          onStarted: resolve,
        });
        // Ошибка до старта — reject (Job → error). Ошибка после старта — в журнале
        // прогона; обработчик снимает unhandled rejection, `reject` уже не сработает.
        p.catch(reject);
      });
      const run = await started;
      return { runId: run.id };
    },
    // ADR-051/ADR-089/ADR-096: лидер-выбор — `LeaderCoordinator` (ретрай +
    // heartbeat). `file` — файловый лок на общем dataDir, `postgres` —
    // session-level advisory-lock драйвера (доступен только при PG-backend).
    // PROP-141: тот же лидер-выбор — и у шедулера, и у таймеров.
    leader,
  });
  // PROP-141: бэкфилл `projectId` у легаси-расписаний (идемпотентно).
  //
  // Выполняется **до** старта шедулера: инстансных автоматизаций нет, каждое
  // расписание принадлежит проекту. Проект выводится из цели (`pipeline`/
  // `ephemeral` — из самой цели, `bound`/`queue` — у сессии-цели); вывести
  // нельзя — запись остаётся в реестре, но отключается (`project_required`)
  // и не срабатывает. Ошибка бэкфилла не роняет старт (запись не теряется).
  try {
    const backfill = await storageContext.schedules.backfillProjectIds?.();
    if (backfill && (backfill.backfilled > 0 || backfill.disabled > 0)) {
      console.warn(
        `[scheduler] бэкфилл проектов расписаний: проект проставлен у ${backfill.backfilled}, `
          + `отключено ${backfill.disabled}`,
      );
    }
  } catch (err) {
    console.warn(
      `[scheduler] бэкфилл проектов расписаний не удался: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (config.synth.scheduler.enabled !== false && !storageDegraded) {
    void schedulerService.start().catch((err) => {
      console.warn(`[scheduler] не удалось запустить: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // PROP-141 (Часть B, «Доставка»): движок таймеров/будильников.
  //
  // Доставка — **гибрид** (PROP-141, «Доставка»): журнал и дедуп — через
  // событийный контур (`EventIngress` → Router → `TimerRuleProvider`), сама
  // доставка в сессию — как завершение фонового процесса (ADR-113/ADR-104):
  // вклинивание в текущий ход, иначе очередь, иначе запись в историю.
  const timerMetrics = metrics ? createTimerMetrics(metrics) : undefined;
  const timerService = storageDegraded
    ? undefined
    : new TimerService({
        // ADR-096: порты реестра таймеров и истории срабатываний.
        timers: storageContext.timers,
        firings: storageContext.timerFirings,
        // Ошибка доставки пробрасывается наружу — движок ставит `outcome:'error'`.
        deliver: async (timer, firing, meta) => {
          const result = await eventIngress.ingest({
            source: TIMER_EVENT_SOURCE,
            type: TIMER_EVENT_TYPE,
            payload: {
              sessionId: timer.sessionId,
              timerId: timer.id,
              kind: timer.kind,
              repeat: timer.repeat.mode,
              comment: timer.comment,
              ...(timer.name ? { name: timer.name } : {}),
              scheduledFor: firing.scheduledFor,
              firedAt: firing.firedAt,
              catchup: meta.catchup,
            },
            // Дедуп по (таймер, плановое время) — повторный тик и смена лидера
            // не дают двух сообщений.
            dedupKey: `timer:${timer.id}:${firing.scheduledFor}`,
            identity: { principalId: timer.ownerId },
          });
          if (result.error) throw new Error(result.error);
        },
        // PROP-141: лидер тот же, что у шедулера (второго тикера нет).
        leader,
        // ADR-094: метрики `synth_timer_*`.
        metrics: timerMetrics,
        // Аудит `scope:'timer'` (создание/правка/срабатывание/отмена).
        audit: securityAudit,
        // Live-события в канале сессии (ADR-009/ADR-024; новых каналов нет).
        onEvent: (sessionId, type, data) => {
          eventBus.publish(sessionId, type, data);
        },
      });
  timerServiceRef.service = timerService;
  if (timerService) {
    void timerService.start().catch((err) => {
      console.warn(`[timers] не удалось запустить: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // PROP-141 (Часть D): сервис переноса сессии между проектами — единый шов
  // для HTTP-роута `PATCH /sessions/:id { project_id }` и агентских
  // `project_attach`/`project_create`.
  const moveService = storageDegraded
    ? undefined
    : new SessionMoveService({
        sessionManager,
        backgroundRuns: storageContext.backgroundRuns,
        ...(backgroundService ? { backgroundService } : {}),
        ...(processService ? { processService } : {}),
        terminalService,
        ...(timerService ? { timerService } : {}),
        timers: storageContext.timers,
        scheduleStore,
        isTurnActive: isBackgroundTurnActive,
        eventBus,
        // ADR-155: служебная запись `session_moved` — INFO-сообщение в корне
        // (видна человеку, не идёт в LLM-контекст и не поднимает ход).
        ...(securityAudit ? { audit: securityAudit } : {}),
        // ADR-153 §6: использованные проектные секреты переезжают в целевой
        // проект (эффекты `secret.{copied|reused|renamed}` в `effects[]`).
        ...(storageDegraded ? {} : {
          secretTransfer: createSecretTransferService({
            secrets: storageContext.secrets,
            sessions: sessionManager,
            eventBus,
            ...(securityAudit ? { audit: securityAudit } : {}),
          }),
        }),
      });
  moveServiceRef.service = moveService;

  // ADR-101/ADR-051: шедулер появился — отдаём его тулам `schedule_*`
  // через рантайм автоматизации (late-bound).
  automationRuntime.scheduler = schedulerService;

  // ADR-092: авто-миграции схемы данных при старте (паритет со standalone-core) —
  // обязательная страховочная копия + межпроцессный лок. Миграция снапшотов скоупа —
  // зарегистрированная миграция реестра (`session-scope-snapshots-v1`), отдельный
  // прямой вызов больше не нужен. Fail-closed: ошибка не глушится.
  // ADR-098 (W5): в деградации миграции не применяем (фоллбек-каталог пуст —
  // страховочная копия/миграция были бы доменной записью в фоллбек).
  if (!storageDegraded) {
    await applyStartupMigrations({
      dataDir,
      settingsStore,
      sessionManager,
      projectStore,
      // ADR-097: под PG — advisory-лок драйвера вместо файлового `{dataDir}/migrate`.
      ...(storageContext.locks
        ? { mutex: storageContext.locks.createMutex({ name: 'startup-migrate' }) }
        : {}),
      resolveSystemDefaults: async () => ({
        mcpDefaultOn: await mcpRegistryStore.toDefaultServers(),
        skillsDefaultOn: (await resolveProjectSkillSeed(
          skillService,
          await settingsStore.getSkillsDisabledForNewProjects(),
        )).enabled,
      }),
    });
  }

  // PROP-145 (фаза 5a): материал SSH-ключей переезжает в единый слой секретов
  // (в записи ключа остаётся ссылка `secretRef`). Идёт ПОСЛЕ миграций схемы и
  // best-effort: legacy-материал читается прежним путём (с предупреждением), поэтому
  // сбой шага не должен останавливать старт (состояние покажет `synth doctor`).
  // ADR-098: в деградации не пишем в фоллбек-каталог.
  if (!storageDegraded) {
    await applyStartupSshKeysMigration({
      sshKeys: storageContext.sshKeys,
      secrets: storageContext.secrets,
      // Лог без значений: только счётчики и имена/id ключей — отчёт фасада.
      log: (message) => warning('SSH', message),
    });

    // PROP-145 (фаза 5b): signing-секреты webhook-подписок переезжают в vault
    // (`secretRef` в записи подписки). Best-effort и идемпотентно (паритет со
    // standalone-core): legacy-значение читается прежним путём, поэтому сбой шага
    // не останавливает старт (состояние покажет `synth doctor` — `webhooks-vault`).
    await applyStartupWebhookSecretsMigration({
      webhooks: storageContext.webhooks,
      secrets: storageContext.secrets,
      log: (message) => warning('WEBHOOKS', message),
    });

    // PROP-145 (фаза 5c): инстансные секреты, жившие только файлами (токен
    // `/metrics`, пароли прокси), получают запись в vault — файл остаётся
    // материализацией. Идемпотентно, значения не логируются.
    await bootstrapInstanceSecrets({
      dataDir,
      secrets: storageContext.secrets,
      proxyProfileNames: proxyPasswordProfileNames(config.synth.proxy),
      log: (message) => warning('SECRETS', message),
    });
  }

  // PROP-154 (Ф1): источники preflight'а архивации — один набор для сессии и
  // проекта (фабрика `sessions/archive-preflight.ts`), чтобы четыре замыкания
  // не расползались копиями по точкам сборки.
  const archiveDeps = {
    timers: storageContext.timers,
    schedules: storageContext.schedules,
    backgroundRuns: storageContext.backgroundRuns,
    countSessionTerminals: (id: string) => terminalService.countLiveTerminalsForSession(id),
  } satisfies ArchiveLookupDeps;
  const archiveLookups = createArchiveLookups(archiveDeps);
  const archiveProjectLookups = createProjectArchiveLookups({
    ...archiveDeps,
    // Второй параметр пробрасывается как есть: `disableProjectBindings` просит
    // `includeArchived: true` (привязки гасятся по всем сессиям проекта).
    listSessions: (filter, options) => sessionManager.listSessions(filter, options),
    listSchedules: () => storageContext.schedules.list(),
  });

  return {
    dataDir,
    // PROP-135 Ф6a: роутер портов исполнения — каталог профилей для
    // валидации `project.executor`/`settings.executorProfile` в роутах.
    executionRouter,
    // PROP-135 Ф6b-1: эффективная секция `execution` — admin-API профилей и
    // пулов (`/api/v2/execution/*`): `provider`/`pooling`/каталог профилей.
    executionConfig: execution,
    // ADR-135: секция `execution` **config-уровня** (без runtime) — база для
    // runtime-каталога профилей в `/api/v2/settings/execution` («дефолты»).
    fallbackExecutionConfig: baseExecution,
    // ADR-106 Ф3: реестр подтверждений (enforced-режим Authority-слоя).
    approvalRegistry,
    // PROP-145 (фаза 5d): сужающий гейт Authority для решений `canUseSecret` —
    // HTTP-граница (реестр MCP, проектный скоуп) берёт его отсюда, чтобы слой
    // не собирался второй раз.
    secretAuthority,
    // ADR-096: контекст хранения инстанса — для операций, которым нужен
    // целиком (напр. портативный экспорт/импорт проекта, ADR-091).
    storageContext,
    // ADR-094: реестр метрик (доменные коллекторы подключаются выше) и
    // остановка фоновых коллекторов на graceful shutdown.
    metrics,
    stopMetricsCollectors,
    projectStore,
    sessionManager,
    // ADR-089: остановка sweeper'а авто-архивации ephemeral-сессий.
    stopEphemeralSweeper,
    sshKeyStore,
    providerStore,
    modelStore,
    agentStore,
    // ADR-096 (W2.4): конфигурационные словари и реестр service-key — из контекста.
    dictionaries: dictionaryStore,
    serviceApiKeyStore,
    contextConfig,
    profilesStore,
    patternStore,
    settingsStore,
    defaultsStore,
    defaultWorkingDir,
    getDefaultAgentId,
    /**
     * ADR-126/ADR-069: эффективный project-trust гейт скиллов/команд/инструкций
     * (runtime > config), снятый на старте; нужен резолверу инструкций в
     * `mount-routes`.
     */
    skillsTrustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    egressResolver,
    egressLogConfig,
    securityAudit,
    egressRequests,
    // PROP-136 (слайс 136a): журнал исполнений команд — роуты
    // `/api/v2/audit/commands` читают тот же экземпляр, что пишет оркестратор.
    commandAuditLog,
    // PROP-132 (Ф3в): сервис терминалов инстанса (один на процесс) + его
    // остановка на graceful shutdown (`dispose()` закрывает живые терминалы).
    terminalService,
    stopTerminalService: () => terminalService.dispose(),
    // PROP-154 (Ф2): per-user стор настроек UI (core-фабрика pin/favorite).
    userSettings: storageContext.userSettings,
    // PROP-154 (Ф2): per-user стор настроек UI (core-фабрика pin/favorite).
    // PROP-141 (Часть D): сервис переноса сессии между проектами (роуты
    // `PATCH /sessions/:id { project_id }`).
    moveService,
    // PROP-154 (Ф1): preflight архивации сессии (таймеры/расписания/процессы/терминалы).
    // Чистая логика в core `sessions/archive-preflight.ts`; здесь только замыкания
    // над портами/сервисом (без зависимостей у модуля).
    archivePreflight: (sessionId: string) => sessionArchiveBlockers(sessionId, archiveLookups),
    // PROP-154 (Ф1): preflight архивации проекта (агрегация блокеров по сессиям проекта).
    archiveProjectPreflight: (projectId: string) => projectArchiveBlockers(projectId, archiveProjectLookups),
    // PROP-154 (Ф1): отключение привязок проекта при архивации (расписания/будильники/таймеры; флаг).
    disableProjectBindings: (projectId: string) =>
      disableProjectBindings(projectId, archiveProjectLookups, {
        timers: storageContext.timers,
        schedules: storageContext.schedules,
      }),
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд — для тестов/UI.
    commandPolicyProvider,
    // ADR-102 (волна 1): порт пред-агрегированных роллапов аналитики — для роутов отчётов.
    analyticsRollups,
    // ADR-157: бюджеты — служба (`/settings/budgets/usage`) и шов принуждения.
    budgetService,
    budgetAdmission,
    // ADR-102: write-path — сборщик роллапов (+ остановка hook-подписки и pruner'а).
    analytics,
    detachAnalyticsHooks,
    stopAnalyticsRollupPruner,
    stopEgressLogPruner,
    mcpManager,
    mcpRegistryStore,
    // ADR-105 (Ф3/Ф4): реестр описаний OAuth-провайдеров и сервис слоя доступов
    // (HTTP-контур `/api/v2/oauth/credentials`).
    oauthProviders,
    oauthCredentialService,
    // ADR-051/ADR-100: порт реестра пайплайнов (определения + экземпляры).
    pipelines: pipelineStore,
    // ADR-101 (Э5): движок пайплайнов (второй движок) — HTTP-роутов нет (Э6).
    pipelineEngine,
    // ADR-101 §9/ADR-116: хранилище артефактов прогонов поверх blob-порта —
    // получает HTTP-раздача `GET /pipeline-runs/:runId/artifacts/:name`.
    pipelineArtifacts,
    // ADR-115 × ADR-101: сервис вложений — проверка `attachments[]` в теле
    // запуска прогона (тот же экземпляр, что у приёма событий).
    pipelineAttachments: eventAttachmentService,
    // ADR-115: провайдер серверных миниатюр (`?variant=thumb` в роутах вложений).
    attachmentThumbnails,
    // ADR-101: реестр активных прогонов — общий для HTTP-роута пайплайнов и
    // встроенных тулов агента (soft-lock + отмена идущего прогона).
    pipelineRunControl,
    // ADR-086 §5: порт реестра установок пакетов расширений.
    packs: packStore,
    eventBus,
    queueManager,
    // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю (+ pruner).
    questionService,
    stopQuestionPruner,
    // ADR-155 (аддендум B1): ответ на вопрос поднимает ход, если его никто не ждёт.
    ...(resumeAfterQuestion ? { resumeAfterQuestion } : {}),
    // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов (+ pruner).
    backgroundService,
    stopBackgroundRunPruner,
    // PROP-097 (блок 5b): сервис фоновых шелл-процессов (+ pruner логов).
    processService,
    stopProcessLogPruner,
    // ADR-126 §5: сервис реестра скриптов проекта (HTTP-контур `/scripts*`).
    scriptService,
    // ADR-115: GC осиротевших вложений сообщений.
    stopAttachmentPruner,
    // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера.
    stopMediaTempPruner,
    // ADR-115: живое состояние настроек вложений (сервис/промпт/GC + админ-API).
    attachmentsSettings,
    // Политика ограничения контекстного окна (live, админ-API).
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    // Лимит тяжёлых операций с сессиями (live, админ-API `/settings/limits`).
    sessionOpsPerMinuteSettings,
    // Дефолты оптимизации контекста новых сессий (live, админ-API).
    contextDefaultsSettings,
    // Instance-wide лимиты заметок сессии (live, админ-API).
    stickyNotesLimitsSettings,
    // PROP-124: режим инстанса для SSH-ключей (live, админ-API).
    sshModeSettings,
    // Этап 1 roadmap 0.13 (блок 4): живое состояние секции `background`
    // (сервисы/прунеры/оркестратор + админ-API `/settings/background`).
    backgroundSettings,
    // ADR-149: собранный бюджет автовосстановления (env > runtime > config >
    // дефолт) — boot-план и производное поле DTO `status.recovery_exhausted`.
    recoveryBudget,
    // Журнал решений по подтверждениям прав: живое состояние секции `audit`
    // (режим + retention) и шов записи — для мутаций правил вне хода.
    auditSettings,
    // Правила подтверждений по умолчанию: живое состояние `permission`
    // (карта правил) — оркестратор берёт его дефолтом при сборке хода; роут
    // `/settings/permissions` обновляет и вызывает `refresh()`.
    permissionSettings,
    permissionAuditSink,
    // ADR-114: сервис worktree — HTTP-контур проектов и привязка сессии.
    worktreeService,
    webhookStore,
    webhookDeliveryStore,
    webhookService,
    stopWebhookDeliveryPruner,
    webhooksConfig,
    providerLoader,
    providerCache,
    // PROP-145 (шаг 3b): кэш разрешённых ключей провайдеров (env > vault >
    // legacy) — пересобирается роутами каталога после мутации ключа/ссылки.
    providerApiKeys,
    modelCache,
    modelLoader,
    modelWindowLoader,
    // ACL моделей (п.2 «ограничение доступа к моделям»): тот же шов, что у
    // оркестратора — HTTP-фабрики (`GET /models`, приём промпта, PATCH пары) и
    // WS-канал получают его из `mount-routes`/`app.ts`, правил у себя не держат.
    modelAccessGate,
    contextOptimizer,
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    gatewayConfig,
    protectedPathsStore,
    toolRegistry,
    agentRegistry,
    skillService,
    bundleStore,
    commandService,
    // ADR-126 §4: сервис сниппетов (`#`) — HTTP-контур `/api/v2/snippets`.
    snippetService,
    orchestrator,
    // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
    // (`app.ts`/`main.ts`) и точки для HTTP API/CLI (Ф5б-2/3). `host`+`installer` внутри.
    pluginRuntime,
    // ADR-077: порт исполнения — тот же инстанс, что у оркестратора и тулов
    // (резолвер проектных инструкций берёт его для `git rev-parse`).
    executionPort,
    processMessage,
    eventBindingStore,
    eventApiKeyStore,
    eventJournal,
    routeRuleStore,
    identityClaimStore,
    eventRouter,
    stopEventJournalPruner,
    scheduleStore,
    jobStore,
    // ADR-092: аудит-журнал обслуживания — порт слоя хранения (ADR-096).
    maintenanceAudit: storageContext.maintenanceAudit,
    resolveAgentTemplate,
    eventHub,
    requestSessionService,
    eventIngress,
    schedulerService,
    // PROP-141 (Часть B): движок таймеров/будильников + его остановка
    // (graceful shutdown — рядом с `stopScheduler`).
    timerService,
    stopTimerService: () => timerService?.stop(),
    // ADR-051 (дополнение): остановка цикла выбора лидера — он единственный
    // владелец лока, поэтому освобождение лок-а только здесь (graceful
    // shutdown: после сервисов, до закрытия хранилища).
    stopLeader: () => leader.stop(),
    /**
     * Живые (мутируемые) эффективные настройки — аксессоры, а не значения:
     * обновляются админкой в рантайме (`mountBackendRoutes`), читаются
     * потребителями через замыкания (ADR-071 §2.3.1 / ADR-084 / ADR-089).
     */
    live: {
      /** ADR-089: runtime-настройки «События» (`enabled`/per-key лимит — роуты). */
      getEvents: (): EventsRuntimeSettings => effectiveEventsSettings,
      /** ADR-089: live-применение runtime-настроек «События» — Router/funnel/pruner. */
      setEvents: (effective: EventsRuntimeSettings): void => {
        effectiveEventsSettings = effective;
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
      /** ADR-084: live-применение runtime-настроек decision-слоя (микро-каскад/роутер). */
      setDecision: (effective: DecisionConfig): void => {
        effectiveDecisionSettings = effective;
        orchestrator.setDecisionConfig(effective);
      },
    },
  };
}

/** Зависимости backend-приложения (то, что вернул `createBackendDeps`). */
export type BackendDeps = Awaited<ReturnType<typeof createBackendDeps>>;
