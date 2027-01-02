// @itphx/synth-core — ядро системы
// Содержит общую реализацию для standalone и backend режимов

export { FileStore } from './storage/file-store.js';
export type { StorageConfig } from './storage/file-store.js';
export { SessionManager } from './sessions/manager.js';
// PROP-141 (Часть D): единая модель переноса сессии между проектами.
export {
  SessionMoveService,
  SessionMoveError,
  attachedStateDetails,
  hasAttachedStateBlockers,
  summarizeAttachedState,
} from './sessions/move-service.js';
export type {
  AttachedState,
  AttachedStateEntry,
  AttachedStateGroup,
  AttachedStateKind,
  SessionMoveConsent,
  SessionMoveEffect,
  SessionMoveEffectAction,
  SessionMoveEffectKind,
  SessionMoveErrorCode,
  SessionMoveRequest,
  SessionMoveResult,
  SessionMoveScheduleStore,
  SessionMoveServiceDeps,
} from './sessions/move-service.js';
export { parseTtl, startEphemeralSweeper, DEFAULT_EPHEMERAL_SWEEP_INTERVAL_MS } from './sessions/ephemeral.js';
export { computeSessionStats, MAX_SUBAGENT_DEPTH } from './sessions/stats.js';
export type { SessionStatsDeps } from './sessions/stats.js';
// ADR-149: бюджет автовосстановления прерванных ходов (попытки + crash-loop).
export {
  evaluateRecovery,
  recordRecoveryAttempt,
  resetRecoveryState,
  MAX_RECOVERY_ATTEMPT_MARKERS,
} from './sessions/recovery.js';
export type {
  RecoveryBudgetConfig,
  RecoveryDecision,
  RecoveryDenyReason,
} from './sessions/recovery.js';
// ADR-149: планировщик автовосстановления при старте инстанса (boot) —
// чистый модуль: решение по списку сессий и бюджету, без доступа к хранилищу.
export {
  planBootRecovery,
  isChildSession,
  isReplayedByParent,
  resolveRecoveryBudget,
  resolveRecoveryBudgetFrom,
  DEFAULT_RECOVERY_BUDGET,
} from './sessions/recovery-boot.js';
export type { BootRecoveryPlan, BootRecoverySession } from './sessions/recovery-boot.js';
// ADR-155 п. 6: применение плана boot-восстановления (дерево от корня) — один
// шов на оба boot-контура (core `server/app/deps.ts`, backend `app/deps.ts`).
export {
  applyBootRecoveryPlan,
  buildBootRecoveryInput,
} from './sessions/recovery-boot-apply.js';
export type {
  BootRecoveryApplyDeps,
  BootRecoveryApplyParams,
  ReplayOpenTaskCallsResult,
} from './sessions/recovery-boot-apply.js';
// ADR-149 × ADR-150: единый шов авто-возобновления прерванного хода (info-блок
// `restart_resumed` + метка `superseded_by_resume` на записи остановки) — оба
// boot-контура (core `server/app/deps.ts`, backend `app/deps.ts`) зовут его,
// копий по месту больше нет. Наружу — одно действие: сборка связки
// (`appendRestartResumedNotice` — её идемпотентная часть, нужна только внутри).
export { resumeInterruptedTurn } from './sessions/restart-resume.js';
export type { ResumeInterruptedTurnParams } from './sessions/restart-resume.js';
// ADR-155 п. 3/4: шов доигрывания/закрытия открытых tool-вызовов.
export { closeOpenToolCalls, findOpenToolCalls, resumeOpenTaskCalls } from './engine/orchestrator/turn-repair.js';
export type {
  CloseOpenToolCallsResult,
  OpenToolCall,
  ResumeOpenTaskCallsResult,
  ToolCallResult,
  ToolCallResolver,
} from './engine/orchestrator/turn-repair.js';
// ADR-155 (аддендум): закрытие открытых вызовов в начале хода с переисполнением
// (`recovery: 'replay'`) — резолвер → replay → tombstone.
export { repairOpenCallsBeforeTurn } from './engine/orchestrator/turn-repair-replay.js';
export type {
  RepairOpenCallsDeps,
  RepairOpenCallsResult,
  RepairToolCall,
} from './engine/orchestrator/turn-repair-replay.js';
// ADR-092: «Стоп» хода сессии — единая семантика (`POST /:id/abort` и тул
// `synth_session_stop`): HTTP-роут и точка сборки backend'а используют один шов.
export { abortSessionTurn } from './sessions/turn-abort.js';
// PROP-154 (Ф2): сервис per-user настроек UI (закреплённые сессии/избранные проекты/сортировка дерева).
export { UserSettingsService } from './sessions/user-settings-service.js';
// PROP-154 (Ф1): preflight архивации (сессии/проекта) и отключение привязок проекта.
// `createArchiveLookups` — единая фабрика четырёх preflight-замыканий (таймеры/
// расписания/прогоны/терминалы): точки сборки (core и backend `app/deps.ts`) не
// держат собственных копий этого набора.
export {
  createArchiveLookups,
  createProjectArchiveLookups,
  sessionArchiveBlockers,
  projectArchiveBlockers,
  disableProjectBindings,
} from './sessions/archive-preflight.js';
export type {
  ArchiveBlocker,
  ArchiveBlockerKind,
  ArchiveLookupDeps,
  ArchiveLookups,
} from './sessions/archive-preflight.js';
export type { UserSettingsView, UserSettingsServiceOptions } from './sessions/user-settings-service.js';
// Инвариант 27 / ADR-148: единая публикация сводки сессии (`session.updated`
// без истории) — вместо копирования `serializeSession(…, SUMMARY_SERIALIZE_OPTS)`
// по роутам/тулам/очереди.
export { publishSessionSummary } from './sessions/session-events.js';
export type { SessionMetaSource } from './sessions/session-events.js';
export type { AbortSessionTurnDeps, AbortSessionTurnResult } from './sessions/turn-abort.js';
// F-P4 (REPORT.md): материализация унаследованных правил в детей при удалении
// сессии-родителя (ADR-029: живое наследование по `parentId`, fail-open резолва).
export { materializeInheritedPolicyForChildren } from './sessions/parent-policy.js';
export type {
  MaterializeInheritedPolicyParams,
  SessionManagerLike as ParentPolicySessionManagerLike,
} from './sessions/parent-policy.js';
export {
  EventBus, INSTANCE_EVENT_CHANNEL,
  // ADR-118: адресная доставка (`recipient`), нумерация событий (`eventSeq`),
  // журнал событий для догона и общий гейт модели сообщений транспорта.
  EVENT_JOURNAL_SIZE, MAX_JOURNAL_SESSIONS,
  MESSAGE_MODEL_QUERY_PARAM, MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE, MESSAGE_MODEL_UNSUPPORTED_REASON,
  // B1: истёкшая cookie-сессия — код закрытия долгоживущего канала (WS/SSE).
  SESSION_EXPIRED_CLOSE_CODE, SESSION_EXPIRED_CLOSE_REASON,
  parseMessageModelParam, isSupportedMessageModelParam, parseSinceParam,
} from './events/bus.js';
export type { PublishOptions, SubscribeOptions, SubscribeAllOptions } from './events/bus.js';
// Реестр агентов инстанса: единое событие `agents.updated` (инстансный канал) —
// общий шов для HTTP-роутов и тулов `synth_agent_*`.
export { publishAgentsUpdated, agentsChangedPublisher } from './events/agents-events.js';
export type {
  AgentChangedInfo,
  AgentsChangedHook,
  InstanceEventPublisherLike,
} from './events/agents-events.js';
// Реестр MCP-серверов инстанса: единое событие `mcp.updated` (инстансный
// канал) — общий шов для HTTP-роутов и тулов `synth_mcp_*`.
export { publishMcpUpdated, mcpChangedPublisher } from './events/mcp-events.js';
export type {
  McpChangedInfo,
  McpChangedHook,
  SessionEventPublisherLike,
} from './events/mcp-events.js';
// Реестр скиллов инстанса: единое событие `skills.updated` (инстансный канал) —
// общий шов для роутов скиллов/бандлов/скоупов.
export { publishSkillsUpdated, skillsChangedPublisher } from './events/skills-events.js';
export type { SkillsChangedInfo, SkillsChangedHook } from './events/skills-events.js';
// Каталог провайдеров/моделей инстанса: единое событие `models.updated`
// (инстансный канал) — общий шов роутов провайдеров и моделей.
export { publishModelsUpdated, modelsChangedPublisher } from './events/models-events.js';
export type { ModelsChangedInfo, ModelsChangedHook } from './events/models-events.js';
// Внешние доступы инстанса (ADR-105): единое событие `credentials.updated`
// (инстансный канал) — общий шов write-путей `createOAuthRoutes`.
export { publishCredentialsUpdated, credentialsChangedPublisher } from './events/credentials-events.js';
export type { CredentialsChangedInfo, CredentialsChangedHook } from './events/credentials-events.js';
// Слой секретов vault (ADR-151/PROP-145): единое событие `secrets.updated`
// (инстансный канал) — общий шов HTTP-контура `createSecretsRoutes` и тулов
// `synth_secret_*`.
export { publishSecretsUpdated, secretsChangedPublisher } from './events/secrets-events.js';
// Прогрев MCP-соединений при старте (`warmupMcpServers`) и подключение
// по включению (`connectMcpServers`) — общий шов standalone и managed backend
// (точка сборки backend вызывает тот же `warmupMcpServers`).
export { warmupMcpServers, connectMcpServers, collectWarmupMcpServerNames } from './server/app/mcp-warmup.js';
export type { McpWarmupDeps } from './server/app/mcp-warmup.js';
export type { SecretsChangedInfo, SecretsChangedHook } from './events/secrets-events.js';
// Каталог профилей исполнения (ADR-135): единое событие `execution.updated`
// (инстансный канал) — общий шов роутов настроек исполнения и роутов пулов.
export { publishExecutionUpdated, executionChangedPublisher } from './events/execution-events.js';
export type { ExecutionChangedInfo, ExecutionChangedHook } from './events/execution-events.js';
// Память инстанса (ADR-107): единое событие `memory.updated` (инстансный канал)
// — общий шов портала памяти и записи плагина памяти (`facade.memory`).
export { publishMemoryUpdated, memoryChangedPublisher } from './events/memory-events.js';
export type { MemoryChangedInfo, MemoryChangedHook } from './events/memory-events.js';
// Реестр webhooks инстанса (ADR-052, этап II): единое событие `webhooks.updated`
// (инстансный канал) — общий шов write-путей `createWebhookRoutes`.
export { publishWebhooksUpdated, webhooksChangedPublisher } from './events/webhooks-events.js';
export type { WebhooksChangedInfo, WebhooksChangedHook } from './events/webhooks-events.js';
// Словари классификации (ADR-034/ADR-035): единое событие `dictionaries.updated`
// (инстансный канал) — общий шов write-путей `createDictionaryRoutes`.
export { publishDictionariesUpdated, dictionariesChangedPublisher } from './events/dictionaries-events.js';
export type { DictionariesChangedInfo, DictionariesChangedHook } from './events/dictionaries-events.js';
// Реестр пакетов расширений (аддоны, ADR-086 §5): единое событие `packs.updated`
// (инстансный канал) — общий шов write-путей `createPacksRoutes`.
export { publishPacksUpdated, packsChangedPublisher } from './events/packs-events.js';
export type { PacksChangedInfo, PacksChangedHook } from './events/packs-events.js';
// Реестр плагинов слоя расширений (ADR-090): единое событие `plugins.updated`
// (инстансный канал) — общий шов write-путей `createPluginsRoutes` и
// `createPluginSettingsRoutes` (политика слоя, `action: 'policy'`).
export { publishPluginsUpdated, pluginsChangedPublisher } from './events/plugins-events.js';
export type { PluginsChangedInfo, PluginsChangedHook } from './events/plugins-events.js';
// Реестр сниппетов (`#`, ADR-126 §4): единое событие `snippets.updated`
// (инстансный канал) — общий шов write-путей `createSnippetRoutes`.
export { publishSnippetsUpdated, snippetsChangedPublisher } from './events/snippets-events.js';
export type { SnippetsChangedInfo, SnippetsChangedHook } from './events/snippets-events.js';
// Реестр приёма внешних событий (ADR-089): единое событие `events.updated`
// (инстансный канал) — общий шов write-путей `createEventRoutes` (привязки,
// их API-ключи и правила маршрутизации).
export { publishEventsUpdated, eventsChangedPublisher } from './events/events-events.js';
export type { EventsChangedInfo, EventsChangedHook } from './events/events-events.js';
// Идентичности пользователя (ADR-089): единое событие `identities.updated`
// (инстансный канал) — шов write-путей `createIdentityRoutes` (claim/отвязка).
export { publishIdentitiesUpdated, identitiesChangedPublisher } from './events/identities-events.js';
export type { IdentitiesChangedInfo, IdentitiesChangedHook } from './events/identities-events.js';
export { extractChildSessionId, extractCreatedSession } from './events/child-session.js';
export type { CreatedSessionTarget } from './events/child-session.js';
// ADR-115: части сообщения для live-событий (`message.added`/`message.injected`).
export { snapshotPartsForEvent, DEFAULT_EVENT_PART_TEXT_LIMIT } from './events/part-snapshot.js';
export type { EventPartSnapshot } from './events/part-snapshot.js';
export { HookBus, HOOK_ASYNC_TIMEOUT_MS } from './engine/hooks/index.js';
export type { HookHandler, HookRegistrationOptions, HookEmitResult } from './engine/hooks/index.js';
// ADR-090: загрузчик плагинов (`PluginHost`). Ф1: исполнение кода
// выключено по умолчанию (`plugins.executionEnabled=false`); Ф4а — `inline`
// загрузчик кода (`createInlinePluginLoader`).
export { PluginHost, DEFAULT_EXTENSION_CONTRACT_VERSION } from './engine/plugins/index.js';
export {
  PLUGIN_ACTIVATION_STEPS,
  PLUGIN_FACADE_ERROR_CODES,
  PluginFacadeError,
  PluginLoadError,
  computePluginContentHash,
  pluginLoadFailureReason,
  verifyPluginIntegrity,
  readExactHostExceptions,
  // PROP-047 §2.1: namespace памяти плагина и scoped-обёртка над портами.
  MEMORY_SECRET_REJECTED_CODE,
  MemorySecretRejectedError,
  PLUGIN_MEMORY_NAMESPACE_PREFIX,
  createScopedMemory,
  pluginMemoryNamespace,
  // ADR-160 Ф7: сервис секретов фасада (`facade.secrets`).
  createPluginSecretsService,
  // ADR-090 (WP-F): сервис эмбеддингов фасада и ридер настроек плагина.
  MAX_PLUGIN_EMBED_BATCH,
  MAX_PLUGIN_EMBED_TEXT_CHARS,
  MAX_PLUGIN_EMBED_TOTAL_CHARS,
  createPluginEmbedService,
  createPluginSettingsReader,
  writePluginSettings,
} from './engine/plugins/index.js';
export type {
  PluginHostOptions,
  PluginActivationDescriptor,
  PluginActivationHandle,
  PluginActivationResult,
  PluginActivationStep,
  PluginDeactivationResult,
  PluginDisposer,
  PluginEmbedFn,
  PluginEmbedOptions,
  WritePluginSettingsOptions,
  PluginFacade,
  PluginFacadeErrorCode,
  PluginLoadFailureReason,
  PluginLoader,
  PluginLogger,
  PluginMemoryPorts,
  PluginModule,
  PluginScanHook,
  PluginScanResult,
  PluginIntegrityVerdict,
  PluginSettingsReader,
  PluginSecretsConfig,
  PluginSecretsService,
  PluginToolDefinition,
  MemorySecretPolicy,
  ScopedMemoryOptions,
  PluginSecretValuesSource,
} from './engine/plugins/index.js';
// ADR-160: реестр провайдеров памяти — активные плагины с `provides.memory`,
// политика проекта и её резолвер.
export { MemoryProviderRegistry, resolveMemoryProvider } from './engine/memory/index.js';
export type {
  MemoryProviderInfo,
  MemoryProviderSource,
  MemoryProviderResolution,
  MemoryProviderSourceKind,
  MemoryProviderLookup,
} from './engine/memory/index.js';
// ADR-090 (Ф4а): загрузчик кода плагина из распакованного бандла.
export {
  DEFAULT_MAX_PLUGIN_BUNDLE_BYTES,
  DEFAULT_PLUGIN_ENTRY,
  PLUGIN_BUNDLE_EXTENSIONS,
  createInlinePluginLoader,
} from './engine/plugins/index.js';
export type { InlinePluginLoaderOptions } from './engine/plugins/index.js';
// ADR-090 (Ф4б-1/Ф4б-2): клиент wire-протокола, удалённый
// загрузчик, менеджер процесса и токен-файл инстанса.
export {
  DEFAULT_PLUGIN_HEALTH_TIMEOUT_MS,
  DEFAULT_PLUGIN_READY_TIMEOUT_MS,
  DEFAULT_PLUGIN_SERVER_ENTRY,
  DEFAULT_PLUGIN_STOP_TIMEOUT_MS,
  DEFAULT_REMOTE_PLUGIN_TIMEOUT_MS,
  LOOPBACK_PLUGIN_HOSTS,
  PLUGIN_TOKEN_FILE,
  PluginProcessManager,
  RemotePluginClient,
  RemotePluginUnavailableError,
  createRemotePluginLoader,
  pluginTokenPath,
} from './engine/plugins/index.js';
export type {
  PluginProcessHandle,
  PluginProcessManagerOptions,
  RemotePluginClientOptions,
  RemotePluginFetch,
  RemotePluginLoaderOptions,
  RemotePluginProcess,
  RemotePluginUnavailableReason,
} from './engine/plugins/index.js';
// ADR-090 (Ф5а): сервис установки/подтверждения/снятия плагина.
export {
  PluginInstaller,
  collectBundleFiles,
  readPluginManifest,
  resolvePluginEntry,
} from './engine/plugins/index.js';
export type {
  CollectedBundle,
  PluginInstallFromSourceRequest,
  PluginInstallOutcome,
  PluginInstallRequest,
  PluginInstallerDeps,
  PluginManifestReadResult,
  PluginRollbackOutcome,
  PluginUninstallResult,
  PluginUpdateOptions,
  PluginUpdateOutcome,
} from './engine/plugins/index.js';
// ADR-090 (Д1): свой tar-ридер и резолвинг dir/archive/npm/url.
export { extractPluginArchive, PluginArchiveError } from './engine/plugins/index.js';
export type { ExtractedArchive, TarExtractLimits } from './engine/plugins/index.js';
// ADR-090 Ф7: серверная политика плагинов в гибридном режиме (allow-list,
// статусы проверки сервером) — ядро enforcement'а.
export {
  resolvePluginServerPolicy,
  describePluginServerPolicy,
  pluginServerPolicyStatus,
} from './engine/plugins/hybrid-policy.js';
export {
  DEFAULT_PLUGIN_DOWNLOAD_MAX_BYTES,
  PLUGIN_INSTALL_SOURCE_KINDS,
  PluginSourceError,
  inferPluginSourceKind,
  isPluginInstallSourceKind,
  isValidNpmPackageName,
  resolvePluginSource,
} from './engine/plugins/index.js';
export type {
  PluginInstallSourceKind,
  PluginSourceContext,
  PluginSourceErrorCode,
  PluginSourceRequest,
  ResolvedPluginSource,
} from './engine/plugins/index.js';
// ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного,
// список со статусом активации, `dispose`.
export { PluginRuntime } from './engine/plugins/index.js';
export type { PluginRuntimeDeps, PluginRuntimeEntry } from './engine/plugins/index.js';
// PROP-068 §4.3 / ADR-090 (Ф2): статический сканер расширений — правила,
// квоты, `.skillignore`, кэш сканов и дефолтный хук скана.
export {
  BINARY_EXTENSIONS,
  EXECUTABLE_EXTENSIONS,
  INVISIBLE_UNICODE_PATTERNS,
  PLUGIN_IGNORE_FILE,
  PLUGIN_SCAN_RULES,
  PluginScanCache,
  createPluginScanHook,
  isBinaryContent,
  isExecutableFile,
  isIgnored,
  parseIgnorePatterns,
  scanPluginDirectory,
  scanPluginFiles,
} from './engine/plugins/scan/index.js';
export type {
  IgnorePattern,
  PluginScanEntry,
  PluginScanHookOptions,
  PluginScanOptions,
  PluginScanReport,
  ScanRule,
  ScanRuleContext,
} from './engine/plugins/scan/index.js';
// ADR-090 (Ф2): раскладка слоя плагинов на диске + карантин.
export {
  ensurePluginLayout,
  pluginBundleDirName,
  pluginInstalledDir,
  pluginQuarantineDir,
  preparePluginLayout,
  releaseFromQuarantine,
  resolvePluginLayout,
  stagePluginBundle,
} from './engine/plugins/layout.js';
export type {
  PluginBundleStageInput,
  PluginBundleStageResult,
  PluginIntegrityFile,
  PluginLayout,
  PreparePluginLayoutOptions,
} from './engine/plugins/layout.js';
export { QueueProcessor, QueueProcessorManager, enqueueUserMessage, enqueueSteerMessage, requeueMessages, reorderPendingMessages } from './queue/processor.js';
export type { ProcessMessageFn, SteerEnqueueResult, EnqueueOptions, ReorderPendingResult, RequeueMessagesOptions } from './queue/processor.js';

export {
  ProviderFactory,
  BaseProvider,
  buildChatOptions,
  OpenAIProvider,
  AnthropicProvider,
  OllamaProvider,
  RemoteProvider,
  DecisionProvider,
  setRemoteTokenProvider,
  clearRemoteTokenProviders,
  ProviderError,
  ContextLengthExceededError,
  RateLimitError,
  RemoteAuthExpiredError,
} from './providers/index.js';
export type { LLMMessage, CancellationToken, ChatOptions, ProviderConfig } from './providers/index.js';
export { syncProvidersFromEnv } from './providers/sync-from-env.js';

export {
  debug,
  info,
  warning,
  error,
  critical,
  setLevelForGroup,
  getAllGroups,
  setGroups,
  setAllGroups,
  resetGroupOverrides,
  LOG_LEVEL_NAMES,
} from './logger.js';

export { DebugCollector } from './debug.js';

export { ContextConfig, ContextBuilder, isInterviewCompleted } from './engine/context/index.js';
export { ContextOptimizer } from './engine/context/index.js';
export type { BuildSystemPromptParams, ContextBuilderOptions, SummarizationResult, SlidingWindowResult } from './engine/context/index.js';
// ADR-090 (Ф3а): реестр провайдеров блоков системного
// промпта — **один** экземпляр на инстанс (композер + фасад плагинов).
export { PromptBlockRegistrationError, PromptBlockRegistry } from './engine/context/index.js';
export type { PromptBlockRegistrationOptions, RegisteredPromptBlock } from './engine/context/index.js';
// ADR-101 §10: суженный «session-like» контракт Composer'а (шаг пайплайна — не сессия).
export type { ComposerSessionLike } from './engine/context/index.js';
// ADR-135/PROP-135: среда исполнения инструментов — вид блока `[СРЕДА ИСПОЛНЕНИЯ]`.
export { EXECUTION_ENVIRONMENT_KINDS, resolveExecutionEnvironmentKind } from './engine/context/index.js';
export type { ExecutionEnvironmentKind } from './engine/context/index.js';

export { ChatOrchestrator } from './engine/orchestrator.js';
export type { OrchestratorOptions, ProcessMessageResult, ModelPricing, PermissionGrantTrigger } from './engine/orchestrator.js';
// Правило «модель агента авторитетна»: пара `provider+model` агента резолвится
// целиком (недостающая половина — по каталогу/дефолту провайдера, а НЕ из
// сессии/родителя). Используется и движком, и саб-агентом, и точками приёма
// сообщений (пред-проверка доступности).
export { resolveAgentModelPair } from './engine/orchestrator/routing.js';
export type {
  AgentModelPairDeps,
  AgentModelPairFailure,
  AgentModelPairFailureCode,
  AgentModelPairInput,
  AgentModelPairResolution,
} from './engine/orchestrator/routing.js';
// ADR-150: причина остановки хода — нормализованный код, конверт и
// durable-запись служебного сообщения в истории (точки записи подключают
// модуль позже).
export { STOP_MESSAGE_TYPE, renderStopEnvelope, buildStopRecord } from './engine/stop-reason.js';
export type { StopReason, StopRecordInput } from './engine/stop-reason.js';
// ADR-150: общий писатель durable-записи причины остановки (идемпотентно,
// с обфускацией тела и публикацией `message.added`).
export { appendStopRecord, hasStopRecord, markLastStopRecordSuperseded } from './engine/stop-record.js';
export type { AppendStopRecordOptions, MarkStopRecordSupersededOptions } from './engine/stop-record.js';
export { runSubagentResume, validateSubagentResume, SubagentResumeError } from './engine/tools/task-resume.js';
export type { SubagentResumeDeps, SubagentResumeOptions, SubagentResumeResult, SubagentResumeErrorCode } from './engine/tools/task-resume.js';
export { SUBAGENT_MAX_ATTEMPTS, SUBAGENT_RETRY_DELAYS_MS } from './engine/tools/task.js';
export type { SubagentRetryConfig, SubagentRunConfig } from './engine/tools/task.js';

export { ModelRouter, ContentClassifier, ProviderPool, QualityChecker, DictionaryStore, toCoreProviderConfig, modelProvidersOf, DICTIONARY_LANGUAGES, DICTIONARY_MAX_KEYWORDS, DICTIONARY_MAX_TOOLS } from './engine/router/index.js';
export type { StoredDictionary, DictionaryLanguage } from './engine/router/index.js';
export type { RoutingRequest, RoutingDecision, ContentCategory, ClassifyRequest, ClassifyResult, QualityCheckInput, QualityCheckResult } from './engine/router/index.js';

export { createToolRegistry, ToolRegistry } from './engine/tools/index.js';
// ADR-151: агентские тулы секретов vault (`synth_secret_*`) — метаданные и
// ссылки (чтение), create/update/rotate/delete (запись; значение — только на
// вход, наружу не отдаётся). Экспорт — для сборок/тестов и внешних потребителей.
export {
  synthSecretListTool,
  synthSecretGetTool,
  synthSecretRefsTool,
  synthSecretCreateTool,
  synthSecretUpdateTool,
  synthSecretRotateTool,
  synthSecretDeleteTool,
  secretTools,
} from './engine/tools/instance-secrets.js';
export type { InstanceSecretsExtra } from './engine/tools/instance-secrets.js';
// ADR-151 / PROP-145: обратный индекс ссылок на запись vault и журнал мутаций —
// общий шов HTTP-фабрики `createSecretsRoutes` и тулов `synth_secret_*`.
export { collectVaultSecretRefs, describeVaultSecretRef } from './security/vault-refs-collect.js';
export type {
  VaultSecretRefSources,
} from './security/vault-refs-collect.js';
export { recordVaultAudit, vaultAuditSnapshot } from './security/vault-audit.js';
export type { VaultAuditInput } from './security/vault-audit.js';
// ADR-153 §5: переименование записи vault распространяется на историю сессий —
// общий шов HTTP-фабрики `createSecretsRoutes` и тула `synth_secret_update`.
export {
  SecretRenameService,
  SecretRenameError,
  createSecretRenameService,
  RENAME_MAX_SESSIONS,
  SECRET_RENAME_TOO_LARGE,
} from './security/secret-rename.js';
export type {
  RenameSessionHolder,
  SecretRenameEventSink,
  SecretRenamePreview,
  SecretRenameRequest,
  SecretRenameResult,
  SecretRenameSessions,
  SecretRenameServiceDeps,
  SecretRenameVolume,
} from './security/secret-rename.js';
// ADR-153 §6: перенос проектных секретов вместе с сессией (точка вызова —
// `SessionMoveService`, эффекты — в `effects[]` события `session.moved`).
export {
  SecretTransferService,
  SecretTransferError,
  createSecretTransferService,
  SECRET_TRANSFER_FORBIDDEN,
} from './sessions/secret-transfer.js';
export type {
  SecretTransferEffect,
  SecretTransferPermissions,
  SecretTransferRequest,
  SecretTransferResult,
  SecretTransferServiceDeps,
  SecretTransferSessions,
} from './sessions/secret-transfer.js';
export type { InstanceRuntimeMeta } from './engine/instance/meta.js';
// Этап 1 roadmap 0.13 (блок 3): подсистема «вопрос пользователю» (`ask_user`) —
// сервис (постановка/ожидание/ответ/отмена), retention-очистка и типизированные
// ошибки. Публично: managed-backend собирает тот же сервис (паритет core↔backend).
export {
  QuestionService,
  startQuestionPruner,
  validateAnswers,
  MAX_FREE_ANSWER_LENGTH,
  QUESTION_ERROR_CODES,
  QuestionError,
  QuestionNotFoundError,
  QuestionAlreadySettledError,
  QuestionInvalidAnswerError,
  recoverQuestionsOnBoot,
  createQuestionAnswerContinuation,
} from './engine/question/index.js';
export type {
  QuestionServiceOptions,
  QuestionLogger,
  QuestionPrunerOptions,
  QuestionAskInput,
  QuestionOutcome,
  QuestionListFilter,
  QuestionErrorCode,
  QuestionInvalidAnswerReason,
  QuestionBootRecoveryResult,
  QuestionAnswerContinuationDeps,
} from './engine/question/index.js';
// Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096 —
// фоновые саб-агенты, PROP-097 — фоновые шелл-процессы): сервис реестра,
// retention-очистка и типизированные ошибки. Публично: managed-backend собирает
// тот же сервис (паритет core↔backend).
export {
  BackgroundRunService,
  startBackgroundRunPruner,
  buildSubagentNotification,
  buildProcessNotification,
  createBackgroundParentNotifier,
  // ADR-150: durable-запись о прогоне, потерянном при рестарте (сессия-владелец).
  appendLostRunRecords,
  processLogPath,
  PROCESS_LOG_DIR,
  BACKGROUND_RUN_ID_PREFIX,
  BACKGROUND_TERMINAL_STATUSES,
  BACKGROUND_ERROR_CODES,
  BackgroundRunError,
  BackgroundLimitExceededError,
} from './engine/background/index.js';
export type {
  BackgroundRunServiceOptions,
  BackgroundRunPrunerOptions,
  BackgroundParentNotifierDeps,
  LostRunRecordOptions,
  BackgroundErrorCode,
  BackgroundFinalState,
  BackgroundFinishPatch,
  BackgroundLogger,
  BackgroundProcessInput,
  BackgroundRunLimits,
  BackgroundRunState,
  BackgroundSubagentInput,
} from './engine/background/index.js';
// ADR-111 §detach: реестр активных (блокирующих) прогонов сессии — публично,
// потому что его тип входит в контракт оркестратора (`ChatOrchestrator.activeRuns`)
// и в тесты backend (матрица доступа к `:id`-маршрутам).
export { ActiveRunRegistry } from './engine/background/index.js';
// ADR-111 §detach: авто-detach блокирующих прогонов при вмешательстве — общий
// шов для роутов (managed backend собирает его тем же кодом, что core).
export { autoDetachOnSteer } from './engine/background/auto-detach.js';
export type {
  ActiveRunDetachResult,
  ActiveRunFailure,
  ActiveRunFilter,
  ActiveRunHandle,
  ActiveRunKind,
  ActiveRunSummary,
} from './engine/background/index.js';
// PROP-097 (блок 5b): фоновые шелл-процессы — сервис запуска/остановки,
// retention-очистка логов и типизированные ошибки. Публично: managed-backend
// собирает тот же сервис (паритет core↔backend).
export {
  ProcessService,
  startProcessLogPruner,
  BackgroundUnsupportedError,
  ProcessError,
  PROCESS_ERROR_CODES,
  PROCESS_LOG_FLUSH_BYTES,
  PROCESS_LOG_FLUSH_INTERVAL_MS,
  PROCESS_LOG_TAIL_LIMIT,
  // Осиротевшие фоновые процессы: boot-контур гасит их по pid (SIGTERM → SIGKILL).
  // Публично: managed-backend собирает тот же boot-контур (паритет core↔backend).
  killOrphanProcesses,
  ORPHAN_KILL_GRACE_MS,
  ORPHAN_START_TOLERANCE_MS,
} from './engine/processes/index.js';
export type {
  ProcessLogPrunerOptions,
  ProcessErrorCode,
  ProcessLimits,
  ProcessLogger,
  ProcessLogsOptions,
  ProcessLogsResult,
  ProcessServiceOptions,
  ProcessSpawnInput,
  ProcessSpawnResult,
  OrphanKillDeps,
  OrphanKillResult,
} from './engine/processes/index.js';
// ADR-115: вложения сообщений — сервис (MIME по сигнатуре, лимиты, вычищение
// метаданных, content-addressed адресация) и GC осиротевших объектов. Публично:
// managed-backend собирает тот же сервис (паритет core↔backend).
export {
  AttachmentService,
  AttachmentError,
  isAttachmentPath,
  partTypeOf,
  sanitizeFileName,
  ATTACHMENT_DIR,
  ATTACHMENT_SIDECAR_SUFFIX,
  startAttachmentPruner,
  sniffMime,
  looksLikeSvg,
  normalizeMime,
  stripMetadata,
  ThumbnailService,
  THUMBNAIL_DIR,
  THUMBNAIL_SUFFIX,
  THUMBNAIL_MAX_WIDTH,
  THUMBNAIL_JPEG_QUALITY,
  THUMBNAIL_MAX_BYTES,
  jpegSize,
  parseFfmpegDurationMs,
  UploadSessionStore,
  UploadSessionError,
  UPLOAD_SESSION_TTL_MS,
  UPLOAD_SESSION_SIDECAR_SUFFIX,
  UPLOAD_SESSION_SIDECAR_VERSION,
} from './engine/attachments/index.js';
export type {
  AttachmentServiceDeps,
  AttachmentErrorCode,
  AttachmentPrunerOptions,
  AttachmentThumbnailMeta,
  AttachmentThumbnailProvider,
  AttachmentThumbnailView,
  BuiltMediaPart,
  ResolvedAttachment,
  ThumbnailInput,
  ThumbnailMeta,
  ThumbnailServiceDeps,
  ThumbnailView,
  UploadedAttachmentMeta,
  AppendedUploadChunk,
  CreatedUploadSession,
  CreateUploadSessionInput,
  UploadSessionErrorCode,
  UploadSessionScope,
  UploadSessionSidecar,
  UploadSessionStoreDeps,
} from './engine/attachments/index.js';
// ADR-115 × ADR-077: медиа-раннер — единая точка запуска `ffmpeg` (inline —
// локально, remote — на исполнителе в общем workspace).
export {
  createMediaRunner,
  MediaRunner,
  MEDIA_FFMPEG_TIMEOUT_MS,
  MEDIA_TMP_DIR_NAME,
  MEDIA_INPUT_NAME,
  MEDIA_MAX_STDOUT_BYTES,
  MEDIA_MAX_OUTPUT_BYTES,
  resolveArgs as resolveMediaArgs,
} from './engine/media/runner.js';
export type {
  MediaRunFailure,
  MediaRunRequest,
  MediaRunResult,
  MediaRunnerDeps,
  MediaRunnerFs,
  MediaRunnerLike,
  MediaSpawnInput,
  MediaSpawnResult,
  MediaSpawner,
} from './engine/media/runner.js';
// ADR-115 × ADR-077: уборка временных каталогов медиа-раннера
// (`{workspacesRoot}/.synth-media/*`) после жёсткого kill.
export {
  startMediaTempPruner,
  MEDIA_TEMP_TTL_MS,
  MEDIA_TEMP_PRUNE_INTERVAL_MS,
} from './engine/media/pruner.js';
export type {
  MediaTempEntry,
  MediaTempPrunerFs,
  MediaTempPrunerOptions,
} from './engine/media/pruner.js';
// ADR-115: обработка вложения моделью-обработчиком (aux) — текст вместо байтов.
export {
  deriveModalityText,
  deriveCacheKey,
  deriveCachePath,
  splitJpegFrames,
  DERIVE_CACHE_DIR,
  MAX_VIDEO_FRAMES,
  MAX_DERIVED_BYTES,
} from './engine/attachments/index.js';
export type {
  DeriveDeps,
  DeriveFailureReason,
  DeriveFamily,
  DeriveInput,
  DeriveResult,
} from './engine/attachments/index.js';
// ADR-090: единая точка исполнения тулов (`safeParse → execute → catch`) и
// сужение контекста для плагинных тулов. Публичны для managed-backend:
// портал памяти вызывает админ-тул плагина через реестр тулов (ADR-107, М2).
export { executeToolDef, narrowToolContext, buildDenyResult } from './engine/tools/tool-execution.js';
export type { SecurityMessageSource, BuildDenyResultParams } from './engine/tools/tool-execution.js';
// ADR-101/ADR-051: рантайм автоматизации для встроенных тулов
// (`pipeline_*`/`schedule_*`) — порты хранилища + движок пайплайнов и
// шедулер. Передаётся в тул через `ToolContext.extra.automation`.
export type { AutomationRuntime } from './engine/tools/automation-runtime.js';
// ADR-077 (шаг 1): порт исполнения команд — интерфейс домена + реализации.
// Домен (тулы shell/rg/git, inline-shell, детект зависимостей) ходит в порт,
// а не в `execFile` напрямую: физический исполнитель взаимозаменяем
// (inline — в процессе; remote — отдельный сервис, шаг 7 плана).
export {
  ExecutionError,
  isExecutionError,
  isExecutionPort,
  FsPathError,
  isFsPathError,
  ExecutionFsUnavailableError,
  isExecutionFsUnavailableError,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SHELL_BINARY,
  EXECUTION_BASE_CAPABILITIES,
  EXECUTION_BACKGROUND_UNSUPPORTED_CODE,
  EXECUTION_SECRETS_UNSUPPORTED_CODE,
  EXECUTION_PTY_UNSUPPORTED_CODE,
} from './execution/ports/index.js';
export type {
  ExecutionPort,
  ExecRequest,
  ExecResult,
  ExecCommand,
  ExecSecret,
  ExecFailureReason,
  ExecutionErrorInit,
  ExecutionCapabilitySummary, ExecutionPoolReadiness,
  ExecutionBaseCapability,
  // D1: встроенные browser-тулы (порт `browserCall` + форма результата).
  BrowserCallRequest,
  BrowserCallResult,
  // ADR-094: приёмник метрик исполнения (узкий интерфейс — без реестра).
  ExecutionMetricsOutcome,
  ExecutionMetricsSink,
  ExecBackgroundChunk,
  ExecBackgroundExit,
  ExecBackgroundProcess,
  // PROP-135 (Ф1): FS-часть контракта порта исполнения.
  ExecutionFs,
  FsStat,
  FsDirEntry,
  FsEntryKind,
  FsErrorCode,
  FsRawTextResult,
  FsTextOptions,
  FsTextPage,
  FsSniffResult,
  FsBytesResult,
  FsUploadMode,
  FsUploadOptions,
  // ADR-153: явные права файла у записи через порт (секретный режим `0600`).
  FsWriteOptions,
  // План терминалов (Ф1): контракт PTY-сессии.
  PtyForeground,
  PtyHandle,
  PtyOpenRequest,
} from './execution/ports/index.js';
// План терминалов (Ф1): провайдер PTY (нативный модуль node-pty) — общий
// шов для control plane и исполнителя (следующая фаза).
export {
  getPtyProvider,
  isPtyAvailable,
  PtyUnavailableError,
} from './execution/pty/provider.js';
// Протокол исполнителя 9: проба «что на переднем плане PTY-сессии»
// (`/proc/<pid>/stat` → `tpgid`, fallback `ps`).
export { inspectForeground } from './execution/pty/foreground.js';
export type { ForegroundProbeDeps } from './execution/pty/foreground.js';
export type {
  PtyProvider,
  PtySession,
  PtySpawnRequest,
} from './execution/pty/provider.js';
// План терминалов (PROP-132, Ф3а/Ф3б): сервис терминалов, его контракты и
// HTTP-фабрика. Реестр терминалов — в памяти процесса (ADR-096/ADR-116: порта
// хранения у терминалов нет — свойство, а не дефект).
export { TerminalService } from './engine/terminal/service.js';
export {
  createTerminalMetrics,
  normalizeTerminalMetricStatus,
  normalizeTerminalMetricOp,
} from './engine/terminal/metrics.js';
export type { TerminalMetricsHooks } from './engine/terminal/metrics.js';
export {
  createCommandAuditTerminalSink,
  createNoopTerminalAuditSink,
} from './engine/terminal/audit.js';
export type {
  TerminalAuditAction,
  TerminalAuditEntry,
  TerminalAuditSink,
  TerminalCloseReason,
} from './engine/terminal/audit.js';
export { TerminalRingBuffer, splitByUtf8Bytes, utf8AlignedSuffix } from './engine/terminal/ring-buffer.js';
export {
  DEFAULT_TERMINAL_LIMITS,
  TERMINAL_EVENT_TYPES,
  TerminalAlreadyRunningError,
  TerminalDisabledError,
  TerminalError,
  TerminalExitedError,
  TerminalForegroundAppError,
  TerminalInvalidRequestError,
  TerminalLimitError,
  TerminalNotFoundError,
  TerminalUnavailableError,
  isTerminalError,
  toTerminalDto,
  toTerminalDtoList,
} from './engine/terminal/types.js';
export type {
  TerminalCreateInput,
  TerminalDto,
  TerminalDtoOptions,
  TerminalErrorCode,
  TerminalEventType,
  TerminalLimits,
  TerminalListFilter,
  TerminalLogger,
  TerminalOutputChunk,
  TerminalOutputSnapshot,
  TerminalPortContext,
  TerminalPortResolver,
  TerminalRecord,
  TerminalServiceOptions,
  TerminalStatus,
  TerminalSubscribeOptions,
  TerminalSubscription,
  TerminalSubscriptionHandlers,
  TerminalTarget,
  TerminalTimerHandle,
  TerminalTimers,
} from './engine/terminal/types.js';
// PROP-132: снимки терминалов (ADR-096/ADR-116) — восстановление после
// рестарта ядра.
export {
  deleteTerminalSnapshot,
  listTerminalSnapshotIds,
  readTerminalSnapshot,
  readTerminalSnapshotOutput,
  TERMINAL_SNAPSHOT_OUTPUT_BYTES,
  TERMINAL_SNAPSHOT_PREFIX,
  TERMINAL_SNAPSHOT_VERSION,
  terminalSnapshotMetaPath,
  terminalSnapshotOutputPath,
  writeTerminalSnapshot,
} from './engine/terminal/snapshot.js';
export type { TerminalSnapshotMeta } from './engine/terminal/snapshot.js';
// PROP-132 (Ф5): запуски команд в терминале — реестр запусков, маркер
// завершения и сообщение-уведомление сессии (точка сборки — composition root).
export {
  buildTerminalRunNotification,
  buildRunMarkerCommand,
  scanRunMarkers,
  TerminalRunRegistry,
  TerminalRunBusyError,
  isTerminalRunBusyError,
} from './engine/terminal/runs.js';
export type {
  TerminalRunFinishedHandler,
  TerminalRunMarkerPart,
  TerminalRunMarkerScan,
  TerminalRunRecord,
  TerminalRunRegistryOptions,
  TerminalRunStartInput,
  TerminalRunStatus,
} from './engine/terminal/runs.js';
export {
  formatBackgroundContent,
  frameTerminalOutput,
  normalizeTerminalLineEndings,
  normalizeTerminalOutput,
  sanitizeTerminalAttributeValue,
  TERMINAL_CONTENT_CLOSE,
  TERMINAL_CONTENT_OPEN,
} from './engine/terminal/output.js';
// PROP-132: контекст терминала, приходящий с клиента вместе с вопросом
// (`POST /api/v2/sessions/:id/prompt`, поле `context`): служебное сообщение
// с выводом терминала, которое кладётся в историю **перед** вопросом.
export {
  buildTerminalContextMessage,
  parseTerminalContext,
  MAX_TERMINAL_CONTEXT_BYTES,
  TERMINAL_CONTEXT_STATUSES,
} from './engine/terminal/context-message.js';
export type {
  TerminalContextInput,
  TerminalContextParseResult,
  TerminalContextStatus,
} from './engine/terminal/context-message.js';
// PROP-132: рендер **видимого экрана** терминала (тул `terminal_snapshot`) —
// чистый рендер потока в сетку `cols × rows`, без I/O (headless-эмулятор xterm).
export { renderTerminalScreen } from './engine/terminal/screen.js';
export type {
  RenderTerminalScreenOptions,
  TerminalScreenSnapshot,
} from './engine/terminal/screen.js';
// PROP-135 (Ф1, слайс 2): общий читатель файлов — тем же кодом читает и
// исполнитель (точечный runtime-импорт), поэтому формат вывода не зависит
// от топологии.
export {
  looksBinary,
  sniffBinary,
  sniffFileHeadFromFile,
  readTextPageFromFile,
  readBytesFromFile,
  readRawTextFromFile,
  hashFileSha256,
  MAX_READ_LINES,
  MAX_READ_BYTES,
  BINARY_SNIFF_BYTES,
} from './execution/fs-text.js';
// PROP-135 (Ф2, слайс 3a): запись/создание каталога/удаление — общая
// реализация (тем же кодом пишет исполнитель, точечный runtime-импорт).
export {
  writeFileAtomic,
  writeTextFileAtomic,
  mkdirRecursive,
  removePath,
  renamePath,
  uploadBytes,
} from './execution/fs-atomic.js';
// PROP-135: периметр файловых операций (проверка симлинк-побега по реальным
// путям точки исполнения) — общий для читающих и записывающих тулов.
export { escapesWorkspace, FS_UNAVAILABLE_TEXT } from './execution/fs-perimeter.js';
export { InlineExecutionPort } from './execution/inline-execution-port.js';
export { resolveExecutionPort, EXECUTION_PORT_KEY } from './execution/tool-port.js';
// PROP-138 (Ф1, слайс 138a): узкий runtime плагинного тула — команды и
// файловые операции через порт исполнения сессии (`ctx.runtime`).
export {
  createPluginRuntime,
  isPluginRuntimeError,
  PluginRuntimeError,
  PLUGIN_RUNTIME_DEFAULT_MAX_READ_BYTES,
} from './execution/plugin-runtime.js';
export type { PluginRuntimeErrorCode } from './execution/plugin-runtime.js';
// ADR-077 (шаг 7b): выбор порта по режиму `execution.mode` — фабрика
// (`inline` → InlineExecutionPort, `remote` → удалённый порт из пакета
// `@itphx/synth-executor`, динамический `import()`, fail-closed).
export { createExecutionPortForConfig } from './execution/factory.js';
// PROP-135 Ф4b-1: instance-порт (при `provider: http` — ленивый порт на
// instance-пул, адрес которого даёт provisioner) + фабрика порта по пулу.
export { createInstanceExecutionPort, defaultPooledPortFactory } from './execution/factory.js';
// PROP-135 Ф4b-1: провайдеры пулов исполнения (`static` — из конфигурации,
// `http` — provisioner) и ключи пулов.
export {
  createExecutionPoolProvider,
  isExecutionPoolProvider,
  isValidImageRef,
  parsePoolKey,
  poolKeyString,
  ExecutionPoolProviderError,
  StaticExecutionPoolProvider,
  HttpExecutionPoolProvider,
  EXECUTION_IMAGE_REF_MAX_LENGTH,
  EXECUTION_WARM_IMAGES_MAX,
} from './execution/pool-provider.js';
export type {
  ExecutionImageWarmResult,
  ExecutionPoolClass,
  ExecutionPoolKey,
  ExecutionPoolProfileSpec,
  ExecutionPoolProvider,
  ExecutionPoolRef,
  ExecutionPoolScope,
  ExecutionProfileInfo,
  ExecutionProfileResourceList,
  ExecutionProfileResources,
  HttpExecutionPoolProviderOptions,
  PoolInfo,
} from './execution/pool-provider.js';
// PROP-135 Ф4b-1: ленивый порт на динамический пул (адрес пула — от
// provisioner'а, порт собирается при первом обращении).
export { createPooledExecutionPort } from './execution/pooled-port.js';
export type { PooledExecutionPortOptions } from './execution/pooled-port.js';
// PROP-135 Ф4a: роутер портов исполнения (пулы/профили) — порт по профилю
// сессии; порты профилей создаются на старте, роутер синхронен.
export {
  createExecutionRouter,
  isExecutionRouter,
  executionProfileCatalog,
  browserProfileCatalog,
  ExecutionProfileUnavailableError,
  POOL_REF_TTL_MS,
} from './execution/router.js';
export type {
  ExecutionPortTarget,
  ExecutionPoolRefInfo,
  ExecutionPoolRefTarget,
  ExecutionRouter,
  ExecutionRouterOptions,
} from './execution/router.js';
// PROP-135 Ф6a: binding профиля исполнения (сессия → агент → проект → дефолт).
export {
  resolveExecutionProfile,
  resolveBrowserProfile,
  isProfileAllowed,
} from './execution/profile-binding.js';
export type {
  ExecutionProfileBindingInput,
  ExecutionProfileCatalog,
  ExecutionProfileCeilings,
  ExecutionProfileResolution,
  ExecutionProfileSource,
} from './execution/profile-binding.js';
export {
  createRemoteExecutionPortFromConfig,
  createRemoteExecutionPortForPool,
  isExecutorPackageAvailable,
  readExecutorToken,
  RemoteExecutionUnavailableError,
} from './execution/remote.js';
// ADR-077 (шаг 3): проверка режима исполнения при старте процесса.
export {
  checkExecutionMode,
  assertExecutionModeSupported,
  resolveExecutionForStartup,
} from './execution/startup.js';
export type {
  ExecutionStartupCheck,
  ExecutionStartupIssue,
  ExecutionEnvironmentProbe,
  ExecutionStartupResolution,
} from './execution/startup.js';
// ADR-135: runtime-каталог профилей исполнения (admin-owned runtime-секция
// `/api/v2/settings/execution`; секция — параметр запуска, инвариант 24).
export { readExecutionRuntimeSettings } from './storage/runtime-settings.js';
export {
  applyExecutionRuntimeSettings,
  parseExecutionRuntimeSettings,
  executionRuntimeSettingsFromResolved,
  mergeExecutionRuntimeSettings,
  effectiveExecutionProfileNames,
  executionRuntimeFingerprint,
  executionRuntimeSettingsSchema,
  executionRuntimeProfileSchema,
} from '@itphx/synth-shared';
export type {
  ExecutionRuntimeSettings,
  ExecutionRuntimeProfile,
} from '@itphx/synth-shared';
export {
  detectRuntimeDeps,
  refreshRuntimeDeps,
  resetRuntimeDepsCache,
  isRuntimeDepAvailable,
  isFfmpegAvailable,
  runtimeDepUnavailableDetail,
  runtimeRequires,
  toolRuntimeRequires,
  probeBinary,
  ALL_RUNTIME_DEPS_AVAILABLE,
  RUNTIME_DEP_BINARY,
  RUNTIME_DEPENDENCIES,
  TOOL_RUNTIME_DEP,
} from './engine/tools/runtime-deps.js';
export type { RuntimeDeps, RuntimeDependency } from './engine/tools/runtime-deps.js';
export { createAgentRegistry, AgentRegistry, loadSystemAgentDefinitions, normalizeAgentModes, isModeApplicable, DEFAULT_AGENT_ID, registerStoredAgents, LEGACY_AGENT_ROLE_ALIASES, resolveAgentRoleAlias, migrateLegacyStoredAgents } from './engine/agents/index.js';
export { McpClient, McpManager, hiddenMcpServersForExecution } from './engine/mcp/index.js';
export type { McpToolDef, McpToolResult, McpAttachmentPayload, McpClientOptions } from './engine/mcp/index.js';
export { syncMcpManagerFromRegistry } from './engine/mcp/index.js';
export {
  McpCredentialError,
  createCredentialFetch,
  createRepositoryCredentialSource,
} from './engine/mcp/index.js';
export type {
  McpCredentialErrorCode,
  McpCredentialSource,
  RepositoryCredentialSourceDeps,
  CredentialFetchOptions,
} from './engine/mcp/index.js';
export { resolveMcpScope, resolveMcpProjectScope } from './engine/mcp/index.js';
export type { McpScopeServer, McpScopeSession, McpScopeDecision } from './engine/mcp/index.js';
export {
  evaluateMcpNetworkAccess,
  isIpInCidr,
  isHttpMcpConfig,
  isLocalHostname,
  isAddressRule,
  hostMatchesRule,
  findHostException,
  findAddressException,
  normalizeIp,
  mappedIpv4,
} from './engine/mcp/index.js';
export type { McpNetworkCheckResult, HostResolver } from './engine/mcp/index.js';
// PROP-135 слайс 5b-2: MCP-вызовы исполнителя — по проекту (браузерный пул).
export { createExecutorMcpPoolResolver } from './engine/mcp/index.js';
export type { ExecutorMcpPoolResolver } from './engine/mcp/index.js';

// PROP-145 (шаг 2a): шов «можно ли использовать секрет» и подстановка секрета
// vault в MCP-транспорт (значение остаётся в слое секретов).
export { canUseSecret } from './security/can-use-secret.js';
export type {
  SecretPrincipal,
  SecretAccessDeps,
  SecretConsumer,
  SecretPurpose,
  SecretUseDenyCode,
  SecretUseDecision,
  SecretUseAuthorityGate,
  SecretAuthorityOutcome,
  SecretAuthorityRequest,
  CanUseSecretInput,
} from './security/can-use-secret.js';
// PROP-145 (фаза 5d): Authority-слой как **сужающее** подкрепление шва
// `canUseSecret` (действие `use` × цель `secret`). Гейт собирается в точках
// сборки зависимостей (core/backend `app/deps.ts`) из уже существующего guard'а.
export { createSecretAuthorityGate, SECRET_USE_ACTION } from './security/secret-authority.js';
export type {
  SecretAuthorityGateOptions,
  SecretAuthorityGuardLike,
} from './security/secret-authority.js';
export {
  McpSecretError,
  buildSecretHeaders,
  createVaultMcpSecretSource,
} from './engine/mcp/index.js';
export type {
  McpSecretErrorCode,
  McpSecretSource,
  McpSecretHeadersRequest,
  VaultMcpSecretSourceDeps,
} from './engine/mcp/index.js';
// PROP-145 (шаг 3b): единый резолвер API-ключа LLM-провайдера (env > vault >
// legacy > none) + кэш для синхронного пути движка.
export {
  ProviderApiKeyCache,
  ProviderApiKeyError,
  linkProviderApiKey,
  maskProviderApiKey,
  providerApiKeyEnvNames,
  providerApiKeyErrorCode,
  providerApiKeySecretDescription,
  providerApiKeySecretName,
  removeProviderApiKey,
  resetProviderApiKeyLegacyWarnings,
  resolveProviderApiKey,
} from './security/provider-api-key.js';
export type {
  LinkProviderApiKeyInput,
  ProviderApiKeyCacheOptions,
  ProviderApiKeyDeps,
  ProviderApiKeyErrorCode,
  ProviderApiKeyRefLike,
  ProviderApiKeyResolution,
  ProviderApiKeySource,
  ProviderApiKeyTarget,
} from './security/provider-api-key.js';
// PROP-145: граница «секрет vault для MCP-записи» (реестр MCP + проектный скоуп).
export { createMcpSecretGuard } from './server/mcp-secret-guard.js';
export type {
  McpSecretGuard,
  McpSecretGuardMessages,
  McpSecretGuardOptions,
  McpSecretViolation,
} from './server/mcp-secret-guard.js';

// ADR-105 (Ф2/Ф3): OAuth-клиент, сервис слоя доступов, реестр провайдеров.
export {
  OAuthError,
  OAuthClient,
  OAuthCredentialService,
  OAuthProviderRegistry,
  PendingAuthorizationStore,
  DEFAULT_PENDING_AUTHORIZATION_TTL_MS,
  DEFAULT_PENDING_AUTHORIZATION_MAX_ENTRIES,
  registerOAuthProvidersFromConfig,
  resolveOAuthClientSecret,
  oauthClientSecretEnv,
  oauthClientSecretPath,
  evaluateCredentialBind,
  bindCredentialToConnector,
  CredentialConnectorBindError,
} from './engine/oauth/index.js';
export type {
  OAuthClientAuthMethod,
  OAuthProviderDescription,
  OAuthRevokeResult,
  OAuthTokenSet,
  OAuthErrorCode,
  DeviceAuthorization,
  ExchangeAndStoreInput,
  OAuthCredentialServiceDeps,
  RevokeResult,
  StoreTokensInput,
  OAuthProviderCatalogEntry,
  OAuthProviderRegistration,
  RegisterOAuthProvidersOptions,
  ResolveClientSecretOptions,
  CredentialBindActor,
  CredentialBindDecision,
  CredentialBindInput,
  BindCredentialToConnectorOptions,
  PendingAuthorization,
  PendingAuthorizationInput,
  PendingAuthorizationKind,
  PendingAuthorizationStoreOptions,
} from './engine/oauth/index.js';

// PROP-100 / ADR-071 §2.3.1: единый SSRF/egress-guard исходящих запросов
// (схема + DNS-резолв всех A/AAAA + приватные CIDR + проверка каждого хопа редиректа).
export {
  PRIVATE_EGRESS_POLICY,
  DEFAULT_EGRESS_MAX_HOPS,
  checkEgressUrl,
  fetchWithEgressGuard,
  sanitizeEgressTarget,
  EgressBlockedError,
  isBlockedHost,
  isBlockedIp,
} from './engine/net/egress-guard.js';
export type {
  EgressCheckResult,
  EgressCheckOptions,
  EgressFetchOptions,
  EgressLogEvent,
  EgressLogSink,
} from './engine/net/egress-guard.js';
export {
  isValidEgressRule,
  validateEgressPolicy,
  createEgressPolicyResolver,
  resolveEgressScope,
} from './engine/net/egress-policy.js';
export type {
  EgressPolicyResolver,
  EgressPolicyFallbacks,
  EgressPolicyValidation,
} from './engine/net/egress-policy.js';
export {
  configureEgressRuntime,
  getEgressRuntime,
  resetEgressRuntime,
  resolveToolsEgressPolicy,
  resolveWebhooksEgressPolicy,
  resolveMcpEgressPolicy,
  currentEgressLog,
} from './engine/net/egress-runtime.js';
export type { EgressRuntime } from './engine/net/egress-runtime.js';
export {
  createEgressLogSink,
  startEgressLogPruner,
  isEgressLogEnabled,
} from './engine/net/egress-log.js';
export type { EgressLogSinkOptions, EgressLogPrunerOptions } from './engine/net/egress-log.js';

export {
  PermissionEvaluator,
  PermissionApprovalManager,
  computePermissionDigest,
  parsePermissionPrincipal,
  deriveSubagentPermission,
  emptyPermissionConfig,
  getToolGroups,
  resolveEffectivePermission,
  MAX_PERMISSION_PARENT_DEPTH,
} from './engine/permission/index.js';
export type { PermissionCheckInput, ApprovalRequest, ApprovalDecision, PendingApproval } from './engine/permission/index.js';
export type {
  PermissionChainSession,
  ResolveEffectivePermissionParams,
} from './engine/permission/index.js';

// ADR-106 Ф3: реестр подтверждений (привязка к ходу + носитель покрывающего гранта).
export { ApprovalRegistry } from './engine/permission/approval.js';
export type {
  ApprovalBinding,
  ApprovalClaimReason,
  ApprovalClaimResult,
  ApprovalCoverageResolver,
  ApprovalRegistryOptions,
} from './engine/permission/approval.js';

// ADR-106 Ф3: покрытие подтверждения (роли инстанса, роль в проекте, политика).
export {
  approvalGrantsForProfile,
  buildApprovalResponderProfile,
  coversApproval,
  createApprovalCoverageResolver,
} from './engine/authority/approval.js';
export type {
  ApprovalProfileResolver,
  ApprovalProjectRole,
  ApprovalResponderProfile,
} from './engine/authority/approval.js';

// ADR-106 Ф1: движок Authority-слоя — резолвер решений «действие × цель».
export {
  AuthorityResolver,
  computeAuthorityApprovalDigest,
  deriveAuthorityTarget,
  authorityActionForTool,
  authorityTargetKindForTool,
  isCoreAuthorityAction,
  AUTHORITY_CORE_ACTIONS,
  compileAuthorityGrantsForTool,
  AuthorityShadowRecorder,
  AuthorityGuard,
} from './engine/authority/index.js';
export type {
  AuthorityAxis,
  AuthorityAxisSource,
  AuthorityApprovalOutcome,
  AuthorityApprovalReason,
  AuthorityDecideOptions,
  AuthorityDecision,
  AuthorityDecisionEffect,
  AuthorityDecisionReason,
  AuthorityEffective,
  AuthorityResolverOptions,
  AuthorityTargetInput,
  DerivedAuthorityTarget,
  AuthorityRuleCompilationInput,
  AuthorityShadowContext,
  AuthorityShadowHook,
  AuthorityShadowInput,
  AuthorityShadowRecorderOptions,
  AuthorityGateHook,
  AuthorityGateResult,
  AuthorityGuardOptions,
} from './engine/authority/index.js';

// ADR-106 Ф4: контекст хода и потолок хода (считаются один раз на ход).
export {
  createAuthorityTurnContext,
  deriveSessionParticipants,
  resolveParticipantRole,
} from './engine/authority/index.js';
export type { AuthorityTurnContext } from './engine/authority/index.js';

// ADR-106 Ф4 (шаг C): режим сессии как потолок — режим по принципалу.
export {
  resolveTurnMode,
  decideSessionModeScope,
  applySessionMode,
  DEFAULT_SESSION_MODE,
} from './engine/authority/mode.js';
export type {
  SessionModeScope,
  SessionModeScopeDecision,
  SessionModeScopeReason,
} from './engine/authority/mode.js';

// ADR-106 Ф4: принципал хода (фиксируется при приёме ввода).
export {
  principalRef,
  parsePrincipalRef,
  samePrincipal,
  sessionOwnerPrincipal,
  resolveTurnPrincipal,
  resolveUserPrincipal,
  userPrincipal,
  agentPrincipal,
  eventPrincipal,
  schedulerPrincipal,
} from './engine/authority/principal.js';

export {
  loadProtectedPaths,
  checkPath,
  clearProtectedPathsCache,
  ProtectedPathsStore,
} from './engine/security/index.js';
export type {
  ProtectedPathsPolicy,
  ProtectedPathCheckResult,
  ProtectedPathsOverride,
  ProtectedPathsStoreOptions,
  ProtectedPathsRaw,
} from './engine/security/index.js';

// PROP-136 (слайс 136a): append-only журнал исполнений команд.
export {
  CommandAuditLog,
  createCommandAuditLog,
  createScriptRunAuditFinisher,
  resolveCommandAuditConfig,
  redactCommand,
  prepareCommandForAudit,
  commandFromToolArgs,
  isCommandAuditTool,
  sha256Hex,
  truncateUtf8Bytes,
  COMMAND_AUDIT_FILE_NAME,
} from './engine/security/command-audit.js';
export type {
  CommandAuditLogOptions,
  CommandAuditListOptions,
  CommandAuditMetricsSink,
} from './engine/security/command-audit.js';

// PROP-136b (слайс 136b-2a): зеркальный внешний чекер команд (control plane).
export {
  createCommandPolicyProvider,
  COMMAND_POLICY_CACHE_MAX_ENTRIES,
  COMMAND_POLICY_DEFAULT_TTL_MS,
  COMMAND_POLICY_UNAVAILABLE_REASON,
  COMMAND_POLICY_UNAVAILABLE_OPEN_REASON,
} from './engine/security/command-policy.js';
export type {
  CommandPolicyInput,
  CommandPolicyProvider,
  CommandPolicyProviderDeps,
  CommandPolicyVerdict,
} from './engine/security/command-policy.js';

export { FileProfileStore } from './storage/profile-store.js';
export { JsonStore } from './storage/json-store.js';
export type { JsonStoreConfig, JsonStoreLike } from './storage/json-store.js';
// ADR-096 (W2.1): доменные порты слоя хранения + файловая реализация BlobStore.
export { FileBlobStore } from './storage/file-blob-store.js';
export type { FileBlobStoreConfig } from './storage/file-blob-store.js';
// ADR-115/ADR-116: корень blob-хранилища (`{dataDir}/blobs`) и его подготовка.
export { prepareBlobRoot, blobRootPath, BLOB_ROOT_DIR } from './storage/blob-root.js';
// ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища (файловая реализация).
export { FileBlobRefRepository } from './storage/file-blob-ref-repository.js';
export type { FileBlobRefRepositoryConfig } from './storage/file-blob-ref-repository.js';
// ADR-051/ADR-100: файловая реализация порта пайплайнов.
export { FilePipelineStore } from './storage/file-pipeline-store.js';
export type { FilePipelineStoreConfig } from './storage/file-pipeline-store.js';
// ADR-086 §5: файловая реализация порта реестра установок пакетов.
export { FilePackStore } from './storage/file-pack-store.js';
export type { FilePackStoreConfig } from './storage/file-pack-store.js';
// PROP-047 §2.1 (предпосылка A): файловые реализации портов памяти.
export { FileMemoryFactStore } from './storage/file-memory-fact-store.js';
export type { FileMemoryFactStoreConfig } from './storage/file-memory-fact-store.js';
export { FileMemoryIndexStore } from './storage/file-memory-index-store.js';
export type { FileMemoryIndexStoreConfig } from './storage/file-memory-index-store.js';
// Этап 1 roadmap 0.13: вопросы пользователю и реестр фоновых прогонов.
export { FileQuestionStore } from './storage/file-question-store.js';
export type { FileQuestionStoreConfig } from './storage/file-question-store.js';
export { FileBackgroundRunStore } from './storage/file-background-run-store.js';
export type { FileBackgroundRunStoreConfig } from './storage/file-background-run-store.js';
// Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
export { FileWorktreeStore } from './storage/file-worktree-store.js';
export type { FileWorktreeStoreConfig } from './storage/file-worktree-store.js';
// ADR-029: ожидания подтверждения прав — отдельный стор (`pending-approvals.json`).
export { FilePendingApprovalStore } from './storage/file-pending-approval-store.js';
export type { FilePendingApprovalStoreConfig } from './storage/file-pending-approval-store.js';
// PROP-141 (Часть B): реестр таймеров/будильников (`timers.json`) и
// append-only история их срабатываний (`timers/firings.jsonl`).
export { FileTimerStore } from './storage/file-timer-store.js';
export type { FileTimerStoreConfig } from './storage/file-timer-store.js';
export { FileTimerFiringStore } from './storage/file-timer-firing-store.js';
export type { FileTimerFiringStoreConfig } from './storage/file-timer-firing-store.js';
// Этап 1 roadmap 0.13 (блок 1.4.1b): сервис worktree (ADR-114) — git-операции,
// lifecycle инвентаря, детект secondary worktree.
export {
  WorktreeService,
  resolveWorktreeName,
  WORKTREE_ERROR_CODES,
  worktreeErrorHttpStatus,
  isWorktreeError,
  WorktreeError,
  WorktreeNotFoundError,
  WorktreeBusyError,
  WorktreeDirtyError,
  WorktreeBranchInvalidError,
  WorktreeNameInvalidError,
  WorktreeNotARepoError,
  WorktreePathExistsError,
  WorktreeGitFailedError,
} from './engine/worktree/index.js';
export type {
  WorktreeServiceOptions,
  WorktreeCreateResult,
  WorktreeSetupResult,
  WorktreeRemoveOptions,
  WorktreePruneResult,
  WorktreeSweepResult,
  WorktreeSecondaryInfo,
  WorktreeErrorCode,
} from './engine/worktree/index.js';
// ADR-114 §6: публикация `worktree.updated` в канал проекта (ADR-162).
export { publishWorktreeUpdated } from './engine/worktree/index.js';
export type { WorktreeEventDeps } from './engine/worktree/index.js';
// ADR-114 §7.4: стартовый sweep осиротевших записей worktree (фоново,
// без падения старта) — общий хук для core и backend.
export { startWorktreeSweeper } from './engine/worktree/index.js';
export type { WorktreeSweeperTarget } from './engine/worktree/index.js';
export type {
  SessionRepository,
  SessionFilter,
  SessionMeta,
  MutateMetaOptions,
  MutateMetaResult,
  MutateHistoryOptions,
  MutateHistoryResult,
  MutateMessageOptions,
  MutateMessageResult,
  // ADR-148 этап 2: страничное чтение истории без загрузки документа.
  MessagesPage,
  MessagesPageOptions,
  // Поиск по истории сессии (on-demand, без индекса).
  MessageSearchOptions,
  MessageSearchHit,
  MessageSearchPage,
  // ADR-148 этап 5: child-наборы сессии без загрузки истории (сводка `GET /:id`).
  SessionExtras,
  ProjectRepository,
  CreateProjectData,
  ProfileRepository,
  SettingsRepository,
  McpRegistryRepository,
  McpRegistryManagerMaps,
  ServiceKeyRepository,
  ServiceKeyResolution,
  EventApiKeyRepository,
  EventApiKeyResolution,
  EventBindingRepository,
  EventRouteRepository,
  EventJournalRepository,
  IdentityClaimRepository,
  WebhookRepository,
  WebhookDeliveryRepository,
  ScheduleRepository,
  JobRepository,
  MaintenanceAuditRepository,
  MaintenanceAuditListOptions,
  // ADR-090: журнал аудита плагинов (отдельный порт, не security-аудит).
  PluginAuditRepository,
  PluginAuditListOptions,
  // PROP-068 §4.4 / ADR-090: lock-файл плагинов (`plugins.lock.json`).
  PluginLockRepository,
  SecurityAuditRepository,
  SecurityAuditListOptions,
  EgressRequestLogRepository,
  EgressRequestLogListOptions,
  AnalyticsRollupRepository,
  DedupRepository,
  SecretPatternRepository,
  ProtectedPathsRepository,
  SkillRepository,
  SkillBundleRepository,
  DictionaryRepository,
  ContextFileRepository,
  SSHKeyRepository,
  // PROP-145 (фаза 5a): внутренняя операция хранилища SSH-ключей — ссылка
  // записи на vault-секрет с материалом (её ставит миграция и реализации при
  // смене материала; доменный порт `SSHKeyRepository` не расширяется).
  SshKeySecretRefWriter,
  // ADR-105 (Ф0/Ф1): внешние доступы (OAuth-креды к коннекторам).
  ExternalCredentialRepository,
  ExternalCredentialErrorCode,
  // ADR-105 (Ф4): ротация мастер-ключа для внешних доступов.
  RotateExternalCredentialKeyOptions,
  RotateExternalCredentialKeyResult,
  // ADR-105 (Ф4): журнал операций со слоем доступов (append-only).
  CredentialAuditRepository,
  CredentialAuditListOptions,
  // PROP-145 (шаг 1a): единый слой секретов (vault) — порт и входы.
  VaultSecretRepository,
  VaultSecretFilter,
  CreateVaultSecretInput,
  UpdateVaultSecretInput,
  RotateVaultSecretsKeyResult,
  BlobStore,
  DefaultsRepository,
  AppearanceDefaults,
  DocumentRepository,
  // ADR-051/ADR-100: пайплайны; ADR-086 §5: реестр установок пакетов.
  PipelineRepository,
  PipelineDefinitionRecord,
  PipelineInstanceRecord,
  PipelineInstanceFilter,
  PackRepository,
  PackInstallation,
  PackInstallationProvides,
  PackInstallationStatus,
  // ADR-101 (Pipeline Engine): спецификации пайплайнов, прогоны, журнал.
  ProjectPipelineRepository,
  PipelineRecord,
  PipelineVersionRecord,
  PipelineScope,
  PipelineProvenance,
  PipelineFilter,
  PipelineRunRepository,
  PipelineRunRecord,
  PipelineRunEventRecord,
  PipelineRunFilter,
  PipelineRunEventListOptions,
  // ADR-106 (Ф0/Ф1): порты Authority-слоя — политика инстанса и журнал решений.
  AuthorityPolicyRepository,
  AuthorityDecisionJournal,
  AuthorityDecisionListOptions,
  // PROP-047 §2.1 (предпосылка A): порты памяти — факты и индексы с чанками.
  MemoryFactRepository,
  MemoryFactRecord,
  MemoryFactQuery,
  MemoryFactStatus,
  MemoryFactAudience,
  MemoryFactScope,
  MemoryFactProvenance,
  MemoryFactRevision,
  MemoryIndexRepository,
  MemoryIndexRecord,
  MemoryIndexQuery,
  MemoryIndexScope,
  MemoryIndexState,
  MemoryIndexFingerprint,
  MemoryIndexSource,
  MemoryIndexStats,
  MemoryChunkRecord,
  // Этап 1 roadmap 0.13: вопросы пользователю и реестр фоновых прогонов.
  QuestionRepository,
  BackgroundRunRepository,
  // Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
  WorktreeRepository,
  // ADR-029: ожидания подтверждения прав (отдельный стор — не документ сессии).
  PendingApprovalRepository,
  PendingApprovalRecord,
  // PROP-141 (Часть B): порты таймеров/будильников и истории срабатываний.
  TimerRepository,
  TimerFiringRepository,
  // ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища (дедуп/GC).
  BlobRefRepository,
  BlobRef,
  BlobRefUsage,
  BlobOwnerKind,
  BlobStat,
  BlobReadRange,
} from './storage/ports/index.js';
// PROP-154 (Ф2): per-user настройки UI — порт слоя хранения.
export type {
  AddonRailPin, AddonRailPinSide, UserSettingsDoc, UserSettingsRecord, UserSettingsRepository,
} from './storage/ports/user-settings-repository.js';
export { USER_SETTINGS_LIST_MAX, USER_SETTINGS_DEFAULT_TREE_SORT_MODE } from './storage/ports/user-settings-repository.js';
// PROP-154 (Ф2): файловая реализация порта (`{dataDir}/user-settings/<userId>.json`).
export { FileUserSettingsStore } from './storage/user-settings-store.js';
// PROP-154 (Ф2): in-memory реализация порта.
export { MemoryUserSettingsRepository } from './storage/memory/index.js';
// ADR-105 (Ф0/Ф1): доменная ошибка хранилища внешних доступов — значение
// (не только тип): её бросают реализации порта, в т.ч. PostgreSQL-драйвер
// (`@itphx/synth-storage-postgres`) через ленивый `import()` core.
export { ExternalCredentialStoreError } from './storage/ports/external-credential-repository.js';
// PROP-145 (шаг 1a): доменная ошибка слоя секретов — значение (её бросают
// реализации порта, в т.ч. PG-драйвер через ленивый `import()` core).
export { VaultSecretStoreError } from './storage/ports/vault-secret-repository.js';
// ADR-096 (W2.2): in-memory реализации портов хранения (второй backend за единым слоем).
export {
  MemorySessionRepository,
  MemoryProjectRepository,
  MemoryProfileRepository,
  MemorySettingsRepository,
  MemoryDefaultsRepository,
  MemorySecretPatternRepository,
  MemoryProtectedPathsRepository,
  MemoryDictionaryRepository,
  MemoryEventBindingRepository,
  MemoryEventRouteRepository,
  MemoryEventJournalRepository,
  MemoryEventApiKeyRepository,
  MemoryIdentityClaimRepository,
  MemoryDedupRepository,
  MemoryMcpRegistryRepository,
  MemoryServiceKeyRepository,
  MemoryWebhookRepository,
  MemoryWebhookDeliveryRepository,
  MemoryScheduleRepository,
  MemoryJobRepository,
  MemoryMaintenanceAuditRepository,
  MemoryPluginAuditRepository,
  MemoryPluginLockRepository,
  MemorySecurityAuditRepository,
  MemoryEgressRequestLogRepository,
  MemoryAnalyticsRollupRepository,
  MemorySkillRepository,
  MemorySkillBundleRepository,
  MemoryContextFileRepository,
  MemoryBlobStore,
  MemorySSHKeyRepository,
  // ADR-051/ADR-100: пайплайны; ADR-086 §5: реестр установок пакетов.
  MemoryPipelineRepository,
  MemoryPackRepository,
  // ADR-101: спецификации пайплайнов, прогоны и журнал выполнения.
  MemoryProjectPipelineRepository,
  MemoryPipelineRunRepository,
  // ADR-105 (Ф1): внешние доступы (OAuth-креды к коннекторам).
  MemoryExternalCredentialRepository,
  MemoryCredentialAuditRepository,
  // PROP-145 (шаг 1a): единый слой секретов (vault).
  MemoryVaultSecretRepository,
  // Этап 1 roadmap 0.13: вопросы пользователю и реестр фоновых прогонов.
  MemoryQuestionRepository,
  MemoryBackgroundRunRepository,
  // Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
  MemoryWorktreeRepository,
  // ADR-029: ожидания подтверждения прав (отдельный стор).
  MemoryPendingApprovalRepository,
  // PROP-141 (Часть B): реестр таймеров/будильников и история срабатываний.
  MemoryTimerRepository,
  MemoryTimerFiringRepository,
  // ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища.
  MemoryBlobRefRepository,
} from './storage/memory/index.js';
// PROP-047 §2.1: in-memory реализации портов памяти. Имена классов совпадают с
// именами портов (`MemoryFactRepository`), поэтому в публичном API они
// экспортируются с суффиксом `Impl` (иначе — конфликт имён с типом порта).
export {
  MemoryFactRepository as MemoryFactRepositoryImpl,
  MemoryIndexRepository as MemoryIndexRepositoryImpl,
} from './storage/memory/index.js';
// ADR-096 (W2.4): generic-реализация конфигурационных словарей (провайдеры/модели/агенты).
export { MemoryDocumentRepository } from './storage/memory/document-repository.js';
// Tombstone удалённых моделей (`StorageContext.modelRemovals`): синхронизация
// каталога не воссоздаёт модель, удалённую вручную (этап 1 переработки настроек).
export type { RemovedModelRecord } from './storage/model-removals.js';
// ADR-096 (W2.3): умолчания оформления (перенесено из backend) — файловая реализация.
export { DefaultsStore, UI_SCALE_MIN, UI_SCALE_MAX, CHAT_SCALE_MIN, CHAT_SCALE_MAX } from './storage/defaults-store.js';
// ADR-096 (W2.3, аудит F13): встроенные умолчания оформления — один источник
// для standalone (`GET /auth/defaults` в core) и managed (backend).
export {
  BUILT_IN_APPEARANCE_DEFAULTS,
  resolveAppearanceDefaults,
} from './server/appearance-defaults.js';
export type {
  BuiltInAppearanceDefaults,
  ResolvedAppearanceDefaults,
} from './server/appearance-defaults.js';
// ADR-096 (W2.3): единый контекст слоя хранения + фабрики `file`/`memory`.
export {
  createFileStorage,
  createMemoryStorage,
  createStorageContext,
  createStorageContextAsync,
  createPostgresStorage,
  buildStorageContext,
  StorageBackendUnavailableError,
  StorageUnavailableError,
  isStorageUnavailableError,
} from './storage/storage-context.js';
export type {
  StorageContext,
  StorageContextConfig,
  StorageBackendKind,
  StorageLocks,
  StorageHealth,
  StorageSchemaMigrationResult,
  PostgresSchemaMode,
  PostgresStorageDriverConfig,
  BuildStorageContextOptions,
} from './storage/storage-context.js';
// ADR-099: единый механизм доверия TLS/CA исходящих соединений.
export {
  buildTlsTrust,
  buildTlsTrustProfiles,
  getTlsStatus,
  applyGlobalTlsTrust,
  initTlsTrust,
  configureEgressProxy,
  applyEgressProxyConfig,
  egressFetch,
  isTlsTrustConfigured,
  getTlsCaPath,
  getTlsTrustConfig,
  gitCaConfig,
  gitProxyConfig,
  getEgressProxyStatus,
  TlsDependencyUnavailableError,
  _resetTlsTrustForTests,
} from './security/tls.js';
export type {
  TlsTrust,
  TlsProfileTrust,
  TlsStatus,
  TlsStatusCa,
  TlsStatusClient,
  TlsStatusMapping,
  TlsStatusOptions,
  FetchLike as EgressFetchLike,
  LoadUndici,
  EgressFetchDeps,
  ApplyTlsTrustDeps,
  ApplyEgressProxyDeps,
} from './security/tls.js';
// ADR-099 (D1): HTTP/HTTPS-прокси egress-слоя (dispatcher грузится динамически
// из `security/tls.ts`, чтобы без прокси/доверия `undici` не тянулся).
export { checkProxyConnectivity, checkProxyTarget } from './security/proxy-check.js';
export type {
  ProxyTargetCheckOptions,
  ProxyTargetCheckResult,
  ProxyTargetRouteInfo,
} from './security/proxy-check.js';
export { applyStartupProxyConfig } from './security/proxy-startup.js';
export type { ProxySettingsSource } from './security/proxy-startup.js';
export {
  getProxyPasswordStatus,
  getProxyProfilePasswordStatus,
  proxyPasswordPath,
  proxySecretsDir,
  writeProxyPasswordFile,
  writeProxyProfilePasswordFile,
  removeProxyPasswordFile,
  removeProxyProfilePasswordFile,
  ProxyPasswordFileError,
} from './security/proxy-password.js';
export {
  PROXY_PROFILE_TLS_MATERIALS,
  ProxyTlsSecretFileError,
  proxyProfileSecretsDir,
  proxyProfileTlsFilePath,
  writeProxyProfileTlsFile,
  removeProxyProfileTlsFile,
} from './security/proxy-tls-secrets.js';
export type { ProxyProfileTlsMaterial } from './security/proxy-tls-secrets.js';
export { getEgressProxyConfig, shouldProxyUrl, proxyConfigFingerprint } from './security/proxy-state.js';
export type { EgressProxyStatus, ResolvedProxyConfig, ProxyCheckResult, ProxyPasswordStatus } from '@itphx/synth-shared';
// ADR-076 §T2: шифрование секретов at-rest и хранилище SSH-ключей.
export * as crypto from './security/crypto.js';
export {
  CryptoError,
  SecretDecryptionError,
  isEncrypted,
  encryptSecret,
  decryptSecret,
  resolveMasterKey,
  // PROP-145: поколение кэша мастер-ключа — порты шифрования (файловые и PG)
  // сверяют его, чтобы после ротации в том же процессе перечитать ключ.
  masterKeyCacheGenerationValue,
} from './security/crypto.js';
export type {
  CryptoErrorCode,
  ResolveMasterKeyOptions,
  MasterKeyResult,
} from './security/crypto.js';
export { SSHKeyStore, SSHKeyStoreError } from './storage/ssh-key-store.js';
export type {
  SSHKeyStoreConfig,
  SSHKeyStoreErrorCode,
  RotateMasterKeyOptions,
  RotateMasterKeyResult,
} from './storage/ssh-key-store.js';
// PROP-145 (фаза 5a): фасад vault для SSH-ключей — правила раскладки записи
// секрета с материалом ключа (`ssh-<id>`, `kind: 'keypair'`, passphrase — второй
// секрет). Экспортируется, потому что ими пользуется и PG-драйвер (через ленивый
// `loadCore()`): иначе правила разъехались бы по backend'ам, а миграция создавала
// бы записи, которые читает не каждый.
export {
  createSshKeyVaultSecret,
  readSshKeyVaultMaterial,
  updateSshKeyVaultMaterial,
  removeSshKeyVaultSecret,
  hasLegacySshKeyMaterial,
  isSshKeySecretRef,
  warnLegacySshKey,
  sshKeySecretName,
  sshKeySecretDescription,
} from './security/ssh-key-vault.js';
export type {
  SshKeyMaterial,
  SshKeyMaterialTarget,
  CreateSshKeyVaultSecretOptions,
  UpdateSshKeyVaultMaterialOptions,
} from './security/ssh-key-vault.js';
// PROP-145 (фаза 5a): идемпотентная миграция материала SSH-ключей в vault
// (записи без `secretRef` читаются прежним путём — перенос поведение не меняет).
export {
  migrateSshKeysToVault,
  applyStartupSshKeysMigration,
  countLegacySshKeys,
  isSshKeySecretRefWriter,
} from './security/ssh-keys-migrate.js';
export type {
  SshKeysMigrationReport,
  SshKeysMigrationError,
  MigrateSshKeysToVaultOptions,
  StartupSshKeysMigrationOptions,
  SSHKeyRepositoryWithSecretRef,
} from './security/ssh-keys-migrate.js';
// PROP-145 (фаза 5b): фасад vault для signing-секретов webhooks — материал живёт
// в едином слое секретов (`kind: 'token'`, `webhook-<id>`), в записи подписки —
// только `secretRef`. Экспортируется, потому что им пользуется и PG-драйвер
// (через ленивый `loadCore()`): иначе правила разъехались бы по backend'ам.
export {
  createWebhookVaultSecret,
  readWebhookVaultSecret,
  updateWebhookVaultSecret,
  removeWebhookVaultSecret,
  findWebhookVaultSecret,
  isWebhookSecretRef,
  warnLegacyWebhook,
  resetLegacyWebhookWarnings,
  webhookSecretName,
  webhookSecretDescription,
  WEBHOOK_SECRET_CREATED_BY,
  WEBHOOK_MIGRATION_CREATED_BY,
} from './security/webhook-vault.js';
export type {
  CreateWebhookVaultSecretOptions,
  UpdateWebhookVaultSecretOptions,
} from './security/webhook-vault.js';
// PROP-145 (фаза 5b): идемпотентная миграция signing-секретов webhooks в vault
// (подписки без `secretRef` читаются прежним путём — перенос поведение не меняет).
export {
  migrateWebhookSecretsToVault,
  applyStartupWebhookSecretsMigration,
  countLegacyWebhooks,
  isWebhookSecretRefWriter,
} from './security/webhook-secrets-migrate.js';
export type {
  WebhookSecretsMigrationReport,
  WebhookSecretsMigrationError,
  MigrateWebhookSecretsToVaultOptions,
  StartupWebhookSecretsMigrationOptions,
  WebhookRepositoryWithSecretRef,
} from './security/webhook-secrets-migrate.js';
// PROP-145 (фаза 5c): инвентарь `{dataDir}/secrets` — покрыто vault / осознанное
// исключение / должно переехать (чистая классификация по именам, без значений).
export { classifySecretsFile, classifySecretsInventory } from './security/secrets-inventory.js';
export type {
  SecretsInventoryCode,
  SecretsInventoryGroup,
  SecretsInventoryInput,
  SecretsInventoryItem,
  SecretsInventoryLegacyHint,
  SecretsInventoryResult,
} from './security/secrets-inventory.js';
// ADR-105 (Ф1): хранилище внешних доступов (OAuth-креды к коннекторам).
export {
  ExternalCredentialStore,
  EXTERNAL_CREDENTIALS_SCHEMA_VERSION,
  EXTERNAL_CREDENTIALS_SUBDIR,
  EXTERNAL_CREDENTIALS_FILENAME,
  EXTERNAL_CREDENTIAL_ID_PREFIX,
} from './storage/external-credential-store.js';
export type { ExternalCredentialStoreConfig } from './storage/external-credential-store.js';
// PROP-145 (шаг 1a): хранилище секретов (vault) — файловый шардинг по скоупу
// (`vault/instance.json`, `vault/project/<projectId>.json`).
export {
  VaultSecretStore,
  VAULT_DIRNAME,
  VAULT_INSTANCE_FILENAME,
  VAULT_PROJECT_SUBDIR,
  // PROP-145 (шаг 1b): общие хелперы реализаций порта секретов — их
  // переиспользует PG-драйвер (`packages/storage-postgres/src/ports/vault-secrets.ts`),
  // чтобы правила валидации/скоупа/ротации не дублировались в двух местах.
  validateVaultMaterial,
  // ADR-151 (обновление 2026-11-26): правила plaintext-значения по виду
  // (`text`/`kv`) — общая проверка всех реализаций порта и HTTP-контура.
  validateVaultPlainValue,
  // ADR-151: `kindSpec.keys` для `kv` выводится из значения (сервер — источник истины).
  withVaultKvKeys,
  // PROP-145 (шаг 2c): нормализация и лимит описания записи (500 символов).
  validateVaultDescription,
  // ADR-153 §1: имя записи — часть адреса ссылки (charset + длина), одно
  // правило для файлового, in-memory и SQL-бэкенда.
  validateVaultSecretName,
  assertVaultPatchMutable,
  resolveVaultScopeRef,
  resolveVaultScopeId,
  sortSecrets,
  sortSecretsAcrossScopes,
  matchesVaultFilter,
  cloneSecret,
  planFieldRotation,
  constantTimeStringEqual,
  mapCryptoError,
} from './storage/vault-secret-store.js';
export type { FieldRotation, VaultSecretStoreConfig } from './storage/vault-secret-store.js';
// ADR-076: one-shot ротация мастер-ключа секретов (SSH-ключи).
// PROP-145: `rotateStorageMasterKey` — storage-aware вариант через порты
// `StorageContext` (работает и в PG-контуре, где файловый путь оставил бы
// записи в БД под старым ключом).
export {
  rotateSecretsMasterKey,
  rotateStorageMasterKey,
  MasterKeyRotationError,
} from './security/rotate.js';
export type {
  RotateSecretsMasterKeyOptions,
  RotateSecretsMasterKeyResult,
  RotateStorageMasterKeyOptions,
  RotateStorageMasterKeyResult,
  StorageRotationPointSummary,
  StorageRotationPoints,
  MasterKeyRotationErrorCode,
  MasterKeySource,
} from './security/rotate.js';
// ADR-076 §T3: git-сервис ядра, SSH-окружение и фабрика git-роутов.
export { GitService, resolveRepoPath, deriveRepoName } from './git/git-service.js';
export type { GitEnvOptions, GitFetchOptions } from './git/git-service.js';
export {
  isSshUrl,
  createSshEnv,
  SshEnvError,
  SSH_TEMP_DIR_PREFIX,
  SSH_AGENT_PID_FILE,
  SSH_OWNER_PID_FILE,
  isProcessAlive,
  terminateProcess,
  readSshOwner,
} from './git/ssh-env.js';
export type {
  CreateSshEnvOptions,
  SshEnv,
  SshEnvErrorCode,
  ProcessKillTimeouts,
  SshOwnerInfo,
} from './git/ssh-env.js';
// PROP-124 §2: единый reaper каталогов SSH-материала (оба режима — inline и
// remote): критерий уборки — «жив ли владелец», а не «жив ли агент».
export {
  sweepStaleSshDirs,
  startSshSweep,
  ensureSshSweepStarted,
  STALE_SSH_DIR_TTL_MS,
  SSH_SWEEP_INTERVAL_MS,
} from './execution/ssh-sweep.js';
export type { SshSweepOptions, SshSweepTimerOptions } from './execution/ssh-sweep.js';
// PROP-124 §3: единый гейт доступа к SSH-ключам — единственное место, где
// вызывается `reveal()` (секрет раскрывается только здесь).
export { resolveSshAccess, SshAccessError, DEFAULT_SSH_PORT } from './engine/ssh/access.js';
export {
  resolveSshSecretsForExec,
  createSshSecretsResolver,
  MAX_SSH_EXEC_SECRETS,
} from './engine/ssh/access.js';
export type {
  SshAccessRequest,
  SshAccessResult,
  SshAccessErrorCode,
  SshPurpose,
  SshAccessLogger,
  SshSecretsForExecRequest,
  SshSecretsResolverParams,
} from './engine/ssh/access.js';
export { createGitRoutes } from './server/routes/git.js';
export type { GitRoutesAuth, GitProjectStore, GitRoutesOptions } from './server/routes/git.js';
// ADR-014/ADR-017/ADR-075: единая фабрика проектов (standalone и managed через opts).
export { createProjectRoutes } from './server/routes/projects.js';
export type {
  ProjectRoutesAuth,
  ProjectRoutesOptions,
  ProjectRouteMessages,
  ProjectStatsSource,
  ProjectChangeKind,
} from './server/routes/projects.js';
// PROP-054: точечные HTTP-операции плана/журнала/инвариантов (единая
// реализация для core и backend; RBAC — через opts).
export { createProjectPlanRoutes } from './server/routes/project-plan.js';
export type { ProjectPlanRoutesOptions } from './server/routes/project-plan.js';
export { createProjectLogRoutes } from './server/routes/project-log.js';
export type { ProjectLogRoutesOptions } from './server/routes/project-log.js';
// Переопределение лимитов проектных инструкций (`/projects/:id/instructions`).
export { createProjectInstructionsRoutes } from './server/routes/projects-instructions.js';
export type {
  ProjectInstructionsRoutesDeps,
  ProjectInstructionsRoutesOptions,
  ProjectInstructionsView,
  ProjectInstructionsLimitsView,
} from './server/routes/projects-instructions.js';
export { createSessionTodoRoutes } from './server/routes/session-todos.js';
export type { SessionTodoRoutesDeps } from './server/routes/session-todos.js';
export {
  createProjectWorkAccess,
  DEFAULT_PROJECT_WORK_MESSAGES,
} from './server/routes/project-work.js';
export type {
  ProjectWorkRoutesAuth,
  ProjectWorkRoutesOptions,
  ProjectWorkRouteMessages,
} from './server/routes/project-work.js';
// PROP-054: доменные сервисы плана/ToDo/журнала/инвариантов (общие для
// инструментов и HTTP-роутов).
export {
  PlanService,
  defaultPlan,
  getPlan,
  sortedColumns,
  sortedItems,
  normalizePlanOrder,
  assertMarkdownLimit,
  PlanItemNotFoundError,
  PlanColumnNotFoundError,
  PlanProjectNotFoundError,
  PlanVersionConflictError,
  PlanValidationError,
  PlanLimitExceededError,
  PLAN_ITEM_TITLE_MAX,
  PLAN_COLUMN_NAME_MAX,
} from './engine/plan/service.js';
export type {
  PlanStore,
  PlanItemCreateInput,
  PlanItemUpdateInput,
  PlanItemMoveInput,
  PlanColumnCreateInput,
  PlanColumnUpdateInput,
  PlanColumnDeleteInput,
  PlanColumnsOrderInput,
} from './engine/plan/service.js';
export { publishPlanUpdated } from './engine/plan/events.js';
export type { PlanEventDeps } from './engine/plan/events.js';
export {
  TodoService,
  toTodoItem,
  normalizeTodos,
  assertTodoContentLimit,
  TodoNotFoundError,
  TodoValidationError,
  TodoLimitExceededError,
  DEFAULT_TODO_PRIORITY,
  DEFAULT_TODO_CLEAR_STATUSES,
} from './engine/todo/service.js';
export type {
  TodoSessionManager,
  TodoCreateInput,
  TodoUpdateInput,
} from './engine/todo/service.js';
export {
  ProjectLogService,
  assertJournalTextLimit,
  ProjectLogEntryNotFoundError,
  ProjectLogLimitExceededError,
  ProjectLogProjectNotFoundError,
  ProjectLogValidationError,
} from './engine/project/log-service.js';
export type { ProjectWorkStore, ProjectLogAppendInput } from './engine/project/log-service.js';
export {
  ProjectInvariantsService,
  applyProjectInvariantsText,
  assertInvariantsLimit,
  assertInvariantItemLimit,
  ProjectInvariantsLimitExceededError,
  ProjectInvariantsNotFoundError,
  ProjectInvariantsValidationError,
  ProjectInvariantNotFoundError,
} from './engine/project/invariants-service.js';
export type { ProjectInvariantsState } from './engine/project/invariants-service.js';
export { publishProjectUpdated, publishProjectChanged, publishProjectFsChanged } from './engine/project/events.js';
export type { ProjectEventDeps, ProjectUpdateKind, ProjectChangeKindLike, ProjectEventPublisherLike, ProjectFsChangedInput } from './engine/project/events.js';
// ADR-089: единый хелпер видимости сессии (списки/доступ по id).
export { isSessionVisible } from './server/session-visibility.js';
export type { SessionOwnerCtx } from './server/session-visibility.js';
// ADR-089 (standalone): единая точка нормализации владельца локального пользователя
// при чтении (legacy-UUID профиля `local` → `local`; списки/доступ/WS-подписка).
export {
  createLocalOwnerResolver,
  LOCAL_USER_ID,
} from './server/local-owner.js';
export type { LocalOwnerResolver, CreateLocalOwnerResolverOptions } from './server/local-owner.js';
// ADR-075: единая project-aware фабрика FS-роутов (standalone + managed через opts).
export { createFsRoutes, DEFAULT_MAX_UPLOAD_BYTES } from './server/routes/fs.js';
export type { FsRoutesOptions, FsRoutesAuth } from './server/routes/fs.js';
export { createSessionFsScope, SessionFsHttpError, readFsSessionId } from './server/fs-session-scope.js';
export type { SessionFsScope, SessionFsScopeOptions, SessionFsTarget } from './server/fs-session-scope.js';
export type { FsSearchCacheOptions } from './server/routes/fs-search-index.js';
// FS-поиск и пакетная проверка путей — отдельная фабрика (`fs.ts` на потолке размера).
export { createFsSearchRoutes, type FsSearchRoutesOptions } from './server/routes/fs-search.js';
export { resolveProjectWorkspace, isTextFile } from './server/fs-workspace.js';
export type { ResolveProjectWorkspaceOptions } from './server/fs-workspace.js';
// ADR-076 §T5: SSH-ключи агентов (flat + nested-роуты).
export { createSshKeyRoutes, createAgentSshKeyRoutes } from './server/routes/ssh-keys.js';
export type { SshKeyRoutesAuth, SshKeyRoutesOptions } from './server/routes/ssh-keys.js';
export { ProjectStore } from './storage/project-store.js';
export type { ProjectStoreConfig, ProjectStoreLike } from './storage/project-store.js';
export { McpRegistryStore } from './storage/mcp-registry-store.js';
export {
  McpRegistryValidationError,
  assertNoMcpSecretHeaders,
  stripMcpSecretHeaders,
} from './storage/mcp-registry-store.js';
export type {
  McpRegistryStoreConfig,
  AddMcpRegistryEntryInput,
  UpdateMcpRegistryEntryInput,
} from './storage/mcp-registry-store.js';
// ADR-105 (Ф3): миграция plaintext-секретов из заголовков реестра в слой доступов.
export { migrateMcpRegistrySecrets } from './storage/mcp-registry-migration.js';
export type {
  MigrateMcpRegistrySecretsDeps,
  MigrateMcpRegistrySecretsResult,
} from './storage/mcp-registry-migration.js';
// ADR-089: реестр биндингов внешних событий и журнал обработки/решений Router.
export { EventBindingStore, EVENT_BINDINGS_SCHEMA_VERSION } from './storage/event-binding-store.js';
export type { EventBindingStoreConfig, UpsertEventBindingInput } from './storage/event-binding-store.js';
// ADR-089/ADR-052: реестр API-ключей привязок (приём событий по ключу).
export {
  EventApiKeyStore,
  EventApiKeyConflictError,
  EVENT_API_KEYS_SCHEMA_VERSION,
  EVENT_API_KEY_SECRET_PREFIX,
} from './storage/event-api-key-store.js';
export type {
  EventApiKeyStoreConfig,
  EventApiKeyRecord,
  CreateEventApiKeyInput,
  UpdateEventApiKeyPatch,
} from './storage/event-api-key-store.js';
// ADR-052 (этап I): service-key — реестр, scopes, проектная проекция, роуты.
export {
  ServiceApiKeyStore,
  ServiceApiKeyConflictError,
  SERVICE_API_KEYS_SCHEMA_VERSION,
  SERVICE_KEY_SECRET_PREFIX,
  isServiceKeySecret,
  applyBootstrapServiceKeys,
  BOOTSTRAP_CREATED_BY,
} from './storage/service-api-key-store.js';
export type {
  ServiceApiKeyStoreConfig,
  ServiceApiKeyRecord,
  ServiceKeyCredential,
  EnsureServiceKeyInput,
  ServiceKeyEnsureStatus,
  BootstrapServiceKeyEntry,
  // Ф7 (ADR-090): вход создания ключа с привязкой к плагину (Уровень 2).
  CreatePluginServiceKeyInput,
} from './storage/service-api-key-store.js';
export {
  requireScope,
  requireScopeOrAdminRole,
  checkServiceProjectProjection,
  checkProjectAccess,
  getServiceCredential,
  isProjectAllowed, PROJECT_FORBIDDEN_MESSAGE_KEY, setProjectForbiddenMessage,
  // Ф7 (ADR-090): server-scoped токен плагина (Уровень 2) — проверка привязки.
  checkPluginTokenBinding,
  requirePluginTokenBinding,
  PLUGIN_TOKEN_ERROR_CODES,
} from './server/service-scope.js';
export type {
  ScopeGuardFactory,
  ServiceProjectProjectionGuard,
  ProjectGuard,
} from './server/service-scope.js';
// Доступ к сессии как инвариант на префиксе роутера (IDOR-класс).
export { createSessionAccessGuard, createSessionAccessPredicate } from './server/session-access-guard.js';
export type {
  SessionAccessGuardOptions,
  SessionAccessPredicate,
  SessionAccessPredicateOptions,
  SessionAccessMessages,
  SessionAccessKind,
} from './server/session-access-guard.js';
// ADR-105 (Ф3): право привязки внешнего доступа к коннектору — на границе.
export { createCredentialBindGuard } from './server/credential-bind-guard.js';
export type {
  CredentialBindGuardMessages,
  CredentialBindGuardOptions,
  CredentialBindViolation,
} from './server/credential-bind-guard.js';
// ADR-036: привилегия карты обфускации при экспорте сессии — route-level guard
// (решение — в контексте Hono, в обработчике проверок доступа нет).
export {
  createSessionExportGuard,
  getSessionExportDecision,
  isSessionExportPath,
  SESSION_EXPORT_CONTEXT_KEY,
} from './server/session-export-guard.js';
export type {
  SessionExportGuardOptions,
  SessionExportDecision,
  SessionExportMessages,
} from './server/session-export-guard.js';
// ADR-106 Ф4 (шаг C): смена режима сессии — привилегия на границе (guard).
export {
  createSessionModeGuard,
  getSessionModeDecision,
  SESSION_MODE_CONTEXT_KEY,
} from './server/session-mode-guard.js';
export type {
  SessionModeGuardOptions,
  SessionModeDecision,
  SessionModeMessages,
} from './server/session-mode-guard.js';
// F-P2 (security-аудит): security-поля сессии (`permission`/`mcpToolSettings`/
// `executorProfile`/`browserProfile`) — привилегия на границе (guard).
export {
  createSessionSecurityFieldsGuard,
  changedSecurityFields,
  canonicalSettingsValue,
  SESSION_SECURITY_SETTINGS_FIELDS,
} from './server/session-security-fields-guard.js';
export type {
  SessionSecurityFieldsGuardOptions,
  SessionSecurityFieldsMessages,
  SessionSecuritySettingsField,
} from './server/session-security-fields-guard.js';
export { createServiceKeyRoutes } from './server/routes/service-keys.js';
export type {
  ServiceKeyRoutesAuth,
  ServiceKeyRoutesDeps,
  ServiceKeyRoutesOptions,
  ServiceKeyRouteMessages,
} from './server/routes/service-keys.js';
// ADR-052 (этап II): исходящие webhooks — реестр подписок и журнал доставок.
export {
  WebhookStore,
  WebhookConflictError,
  WebhookStoreError,
  WEBHOOKS_SCHEMA_VERSION,
} from './storage/webhook-store.js';
export type {
  WebhookStoreConfig,
  WebhookRecord,
  WebhookStoreErrorCode,
  RotateWebhookKeyOptions,
  RotateWebhookKeyResult,
} from './storage/webhook-store.js';
export { WebhookDeliveryStore } from './storage/webhook-delivery-store.js';
export type { WebhookDeliveryStoreConfig } from './storage/webhook-delivery-store.js';
export {
  WEBHOOK_SIGNATURE_VERSION,
  WEBHOOK_SIGNATURE_TOLERANCE_SEC,
  computeWebhookSignature,
  buildSignatureHeader,
  parseSignatureHeader,
  verifyWebhookSignature,
  evaluateWebhookTarget,
  WebhookService,
  computeBackoffMs,
  startWebhookDeliveryPruner,
} from './engine/webhooks/index.js';
export type {
  ParsedSignature,
  WebhookTargetCheckResult,
  WebhookTargetCheckOptions,
  WebhookServiceConfig,
  WebhookServiceDeps,
  WebhookDeliveryPrunerOptions,
} from './engine/webhooks/index.js';
export { createWebhookRoutes } from './server/routes/webhooks.js';
export type {
  WebhookRoutesAuth,
  WebhookRoutesDeps,
  WebhookRoutesOptions,
  WebhookRouteMessages,
} from './server/routes/webhooks.js';
// ADR-091/ADR-092: admin-API обслуживания инстанса (backup/restore/doctor/migrate).
export { createMaintenanceRoutes } from './server/routes/maintenance.js';
export type {
  MaintenanceRoutesAuth,
  MaintenanceRoutesDeps,
  MaintenanceRoutesOptions,
  MaintenanceRouteMessages,
} from './server/routes/maintenance.js';
// Restart из UI: graceful shutdown с кодом 75 + статус режима.
export {
  configureRestart,
  getProcessStartedAt,
  getRestartStatus,
  requestRestart,
  resetRestartForTests,
  resolveRestartMode,
  RESTART_EXIT_CODE,
  STORAGE_UNAVAILABLE_EXIT_CODE,
} from './server/restart.js';
export type {
  ConfigureRestartOptions,
  RestartMode,
  RestartRequestOutcome,
  RestartStatus,
} from './server/restart.js';
// A2 «Живой обрыв связи с БД»: состояние связи, детект обрыва, событие
// `storage.state`, проводка (проба восстановления + таймер рестарта) и метрики.
// Вынесено в корневой индекс (а не в subpath): шов нужен обоим приложениям —
// standalone и managed backend.
export {
  describeStorageError,
  getStorageRuntimeState,
  isStorageConnectionError,
  isStorageDisconnected,
  markConnected,
  markDisconnected,
  resetStorageRuntimeStateForTests,
  subscribeStorageRuntimeState,
  toStorageStateEventData,
  STORAGE_CONNECTION_ERROR_CODE,
} from './storage/storage-runtime-state.js';
export type {
  StorageRuntimeStateListener,
  StorageRuntimeStateSnapshot,
} from './storage/storage-runtime-state.js';
export {
  attachStorageStateEvents,
  publishStorageState,
} from './events/storage-events.js';
export {
  createStorageErrorHandler,
  INTERNAL_ERROR_CODE,
  INTERNAL_ERROR_MESSAGE,
  STORAGE_UNAVAILABLE_ERROR_CODE,
  STORAGE_UNAVAILABLE_MESSAGE,
} from './server/storage-error-handler.js';
export type { StorageErrorHandlerOptions } from './server/storage-error-handler.js';
export {
  StorageConnectionWatcher,
  STORAGE_PROBE_INTERVAL_MS,
} from './server/storage-connection-watcher.js';
export type {
  StorageConnectionWatcherDeps,
  StorageConnectionWatcherOptions,
  StorageRestartOutcome,
} from './server/storage-connection-watcher.js';
export {
  attachStorageRuntimeWiring,
  createStorageRestartRequester,
} from './server/storage-runtime-wiring.js';
export type {
  StorageRuntimeWiringHandle,
  StorageRuntimeWiringOptions,
} from './server/storage-runtime-wiring.js';
// ADR-091 (этап 2): HTTP-перенос проекта — скачать экспорт / импортировать архив.
export { createProjectPortableRoutes } from './server/routes/project-portable.js';
// ADR-042/ADR-052: перенос проекта между мирами (publish/fork-local; проекция service-key).
export { createProjectTransferRoutes } from './server/routes/project-transfer.js';
export type {
  ProjectPortableRoutesAuth,
  ProjectPortableRoutesDeps,
  ProjectPortableRoutesOptions,
  ProjectPortableRouteMessages,
} from './server/routes/project-portable.js';
export { EventJournalStore } from './storage/event-journal-store.js';
export type { EventJournalStoreConfig, EventJournalEntry } from './storage/event-journal-store.js';
// ADR-089: retention-очистка журнала событий (периодический pruner).
export { startEventJournalPruner } from './engine/events/journal-prune.js';
export type { EventJournalPrunerOptions } from './engine/events/journal-prune.js';
// ADR-089: реестр правил маршрутизации внешних событий.
export { RouteRuleStore, ROUTE_RULES_SCHEMA_VERSION } from './storage/route-rule-store.js';
export type { RouteRuleStoreConfig, UpsertRouteRuleInput } from './storage/route-rule-store.js';
// ADR-051 (срез) / ADR-089: реестр расписаний планировщика.
export { ScheduleStore, SCHEDULES_SCHEMA_VERSION } from './storage/schedule-store.js';
export type { ScheduleStoreConfig, ScheduleRunUpdate } from './storage/schedule-store.js';
// ADR-051: append-only история срабатываний расписаний.
export { JobStore } from './storage/job-store.js';
export type { JobStoreConfig, JobListOptions } from './storage/job-store.js';
// ADR-092 (остаток): аудит-журнал обслуживания инстанса — файловая реализация порта.
export { MaintenanceAuditStore } from './storage/maintenance-audit-store.js';
export type { MaintenanceAuditStoreConfig } from './storage/maintenance-audit-store.js';
// ADR-105 (Ф4): журнал операций со слоем доступов (append-only JSONL
// `audit/credentials.jsonl`).
export { FileCredentialAuditStore } from './storage/file-credential-audit-store.js';
export type { FileCredentialAuditStoreConfig } from './storage/file-credential-audit-store.js';
// ADR-090: журнал аудита плагинов (append-only JSONL `audit/plugins.jsonl`).
export { FilePluginAuditStore } from './storage/file-plugin-audit-store.js';
export type { FilePluginAuditStoreConfig } from './storage/file-plugin-audit-store.js';
// PROP-068 §4.4 / ADR-090: lock-файл плагинов (`plugins.lock.json`).
export { FilePluginLockStore, defaultPluginLockPath } from './storage/file-plugin-lock-store.js';
export type { FilePluginLockStoreConfig } from './storage/file-plugin-lock-store.js';
// Egress: аудит изменений security-политик и журнал внешних запросов.
export { SecurityAuditStore } from './storage/security-audit-store.js';
export type { SecurityAuditStoreConfig } from './storage/security-audit-store.js';
export { EgressRequestLogStore } from './storage/egress-request-log-store.js';
export type { EgressRequestLogStoreConfig } from './storage/egress-request-log-store.js';
// ADR-102: файловая реализация порта пред-агрегированных роллапов аналитики.
export { AnalyticsRollupStore, ANALYTICS_ROLLUPS_SCHEMA_VERSION } from './storage/analytics-rollup-store.js';
export type { AnalyticsRollupStoreConfig } from './storage/analytics-rollup-store.js';
// ADR-102 (волна 1): сервис чтения отчётов/сводки + дериваты на чтении.
export { AnalyticsService, AnalyticsValidationError, utcDay } from './analytics/service.js';
export type {
  AnalyticsPeriod,
  AnalyticsReportQuery,
  AnalyticsSummaryQuery,
  AnalyticsServiceOptions,
  AnalyticsValidationReason,
} from './analytics/service.js';
// ADR-102 §6: серверная выгрузка отчёта CSV/JSON (только данные).
export { toCsv, toJson } from './analytics/export.js';
// ADR-102 (волна 1): сборщики роллапов (write-path), hook-шов `activity` и retention.
export { AnalyticsRecorder, activityMeasureForMessage, sessionAxes } from './analytics/recorder.js';
export type {
  ActivityMeasure,
  ActivityRollupInput,
  AnalyticsAxes,
  AnalyticsRecorderOptions,
  DecisionMeasure,
  DecisionRollupAttempt,
  DecisionRollupInput,
  UsageMeasure,
  UsageRollupInput,
} from './analytics/recorder.js';
export { attachAnalyticsActivityHooks } from './analytics/hooks.js';
export type { AnalyticsActivityAxes, AttachAnalyticsHooksDeps } from './analytics/hooks.js';
export { analyticsRetentionCutoff, startAnalyticsRollupPruner } from './analytics/prune.js';
export type { AnalyticsRollupPrunerOptions } from './analytics/prune.js';
// ADR-102 §10: идемпотентный бэкфилл роллапов из истории (`synth analytics rebuild`).
export { rebuildAnalyticsRollups } from './analytics/rebuild.js';
export type {
  AnalyticsRebuildOptions,
  AnalyticsRebuildResult,
  RebuildableFamily,
} from './analytics/rebuild.js';
export { runAnalyticsRebuildCommand } from './analytics/rebuild-command.js';
export type { AnalyticsRebuildCommandOptions } from './analytics/rebuild-command.js';
// ADR-092: best-effort запись аудит-событий обслуживания из операций.
export { recordMaintenanceAudit } from './maintenance/audit.js';
export type { MaintenanceAuditRecord } from './maintenance/audit.js';
// ADR-089: ядро маршрутизации событий и единый funnel создания сессии.
export { EventRouter } from './engine/events/event-router.js';
export type { EventRouterDeps } from './engine/events/event-router.js';
// ADR-089 (claim-flow): одноразовые коды подтверждения владения идентичностью.
export { IdentityClaimStore, IDENTITY_CLAIMS_SCHEMA_VERSION, IDENTITY_CLAIM_TTL_SEC, IDENTITY_CLAIM_ALPHABET, IDENTITY_CLAIM_LENGTH } from './storage/identity-claim-store.js';
export type { IdentityClaimRecord, IdentityClaimStoreConfig } from './storage/identity-claim-store.js';
// ADR-051/ADR-089: источник дедупа (in-process / файловый межпроцессный).
export { MemoryDedupStore, FileDedupStore } from './engine/events/dedup-store.js';
export type { DedupStore, FileDedupStoreConfig } from './engine/events/dedup-store.js';
export { EventIngress } from './engine/events/ingest.js';
export type { EventIngestInput, EventIngressDeps } from './engine/events/ingest.js';
// ADR-115 × ADR-089: отказ валидации вложений события (на роуте — 400).
export { EventAttachmentError, EVENT_ATTACHMENTS_MAX_FILES } from './engine/events/ingest.js';
export type { EventAttachmentErrorReason } from './engine/events/ingest.js';
// ADR-089/ADR-052: контекст машинной аутентификации по API-ключу привязки.
export type { EventKeyCredential } from './engine/events/credential.js';
// ADR-089/ADR-052: in-memory per-key rate limiter приёма событий.
export { KeyRateLimiter } from './engine/events/key-rate-limiter.js';
export {
  RequestSessionService,
  eventToMessage,
  eventToMessageText,
  addEventAttachmentRefs,
} from './engine/events/request-session.js';
export type {
  RequestSessionOptions,
  RequestSessionServiceDeps,
  LlmDefaults,
} from './engine/events/request-session.js';
// ADR-089/ADR-051: учёт экземпляров пайплайна (ADR-100) — состояние
// автомата публикации в ядре, артефакт шага — по id.
export { PipelineTracker } from './engine/events/pipeline-tracker.js';
export { pipelineTriggerPayload, pipelineStepArtifact } from './engine/events/pipeline-tracker.js';
export type {
  PipelineTrackerDeps,
  PipelineTrackInput,
  PipelineTrackedInstance,
  PipelineEventArtifact,
  PipelineEventTrigger,
  PipelineEventStepState,
} from './engine/events/pipeline-tracker.js';
export type {
  EventDelivery,
  EventDeliveryContext,
  EventRouterConfig,
  RouteRuleInput,
  RouteRuleProvider,
  SessionResolution,
} from './engine/events/types.js';
// ADR-089: правило маршрутизации по матчу события и маппинг target→decision.
export { ProjectRuleProvider } from './engine/events/project-rule-provider.js';
// ADR-084 × ADR-089: decision-маршрутизация внешних событий (шаблон агента).
export {
  DecisionRuleProvider,
  DECISION_ROUTING_QUESTION_ID,
} from './engine/events/decision-rule-provider.js';
export type {
  DecisionAgentCandidate,
  DecisionRuleProviderDeps,
} from './engine/events/decision-rule-provider.js';
export { decisionFromTarget } from './engine/events/target-decision.js';
// ADR-051 (срез) / ADR-089: планировщик расписаний (cron/interval).
export {
  nextCronDate,
  isValidCron,
  parseDurationMs,
  isValidDuration,
  nextRunAt,
  SchedulerRuleProvider,
  SchedulerService,
  startScheduler,
  DEFAULT_SCHEDULER_TICK_MS,
  AlwaysLeader,
  FileLeader,
  SharedLeader,
  LeaderCoordinator,
  DEFAULT_LEADER_RETRY_MS,
} from './engine/scheduler/index.js';
export type {
  ScheduleTrigger,
  SchedulerServiceDeps,
  SchedulerLeader,
  FileLeaderOptions,
  LeaderCoordinatorOptions,
} from './engine/scheduler/index.js';
// PROP-141 (Часть B): движок таймеров и будильников (доставка — этап 4).
export {
  nextDailyFire,
  nextEveryFire,
  nextFireForRepeat,
  resolveFirstFire,
  isValidTimezone,
  TimerService,
  TIMER_SAFETY_TICK_MS,
  TIMER_CATCHUP_LAG_MS,
  TIMER_DEDUP_HISTORY,
  TIMER_ERROR_CODES,
  TimerError,
  TimerValidationError,
  TimerLimitExceededError,
  TimerRuleProvider,
  TIMER_EVENT_SOURCE,
  TIMER_EVENT_TYPE,
} from './engine/timers/index.js';
export type {
  TimerErrorCode,
  TimerIntent,
  TimerIntentRepeat,
  TimerUpdatePatch,
  TimerDeliveryMeta,
  TimerDeliver,
  TimerServiceDeps,
  TimerAuditAction,
  TimerEventType,
  TimerEventPublisher,
} from './engine/timers/index.js';
// ADR-051/ADR-089: файловый мьютекс (общий dataDir на одном хосте/FS).
export { FileMutex } from './storage/file-mutex.js';
export type { FileMutexOptions } from './storage/file-mutex.js';
// ADR-096: контракт межпроцессного мьютекса (file/PG) — общий шов координации.
export type { Mutex, LockOptions, MutexFactoryOptions, LeaderFactoryOptions } from './storage/mutex.js';
// ADR-126: скиллы (реестр/discovery/каталог/instance-запись/роуты).
export { SkillService } from './engine/skills/service.js';
export type { SkillServiceOptions, SkillListOptions } from './engine/skills/service.js';
export { SkillRegistry } from './engine/skills/registry.js';
export type { SkillRegistryOptions } from './engine/skills/registry.js';
export { buildSkillSources, scanSkillSource, mergeSkillScans } from './engine/skills/discovery.js';
export { buildSkillCatalog, formatSkillsCatalogBlock, toSkillSummary } from './engine/skills/catalog.js';
export type { ComposerSkillEntry, ComposerSkillsCatalog, BuildSkillCatalogOptions } from './engine/skills/catalog.js';
export { parseSkillFile } from './engine/skills/parser.js';
export { SkillWatcher } from './engine/skills/watcher.js';
export type {
  SkillSource,
  DiscoveredSkill,
  SkillScanResult,
  SkillCatalogOptions,
  SkillScopeOptions,
  LoadedSkill,
  SkillRuntime,
  SkillOrigin,
} from './engine/skills/types.js';
export { resolveProjectSkillSeed, resolveProjectMcpSeed } from './engine/skills/seed.js';
// ADR-126 §4: сниппеты (`#`) — домен (три уровня) + HTTP-контур.
export { SnippetService, SnippetError } from './engine/snippets/service.js';
export type {
  SnippetServiceOptions,
  SnippetScopeContext,
  SnippetWriteInput,
  SnippetErrorCode,
} from './engine/snippets/service.js';
export {
  SNIPPET_SCOPES,
  SNIPPET_NAME_REGEX,
  MAX_SNIPPET_EXPANSIONS,
  MAX_SNIPPET_BYTES,
} from './engine/snippets/types.js';
export type {
  Snippet,
  SnippetScope,
  SnippetDiagnostic,
  SnippetDiagnosticCode,
  SnippetDiagnosticLevel,
  SnippetSource,
  SnippetScanResult,
} from './engine/snippets/types.js';
export { expandSnippetMentions } from './engine/snippets/expand.js';
export type { ExpandSnippetsOptions, ExpandSnippetsResult } from './engine/snippets/expand.js';
export { createSnippetRoutes } from './server/routes/snippets.js';
export type {
  SnippetRoutesDeps,
  SnippetRoutesOptions,
  SnippetRoutesMessages,
  SnippetProjectStore,
} from './server/routes/snippets.js';
export { migrateSessionScopeSnapshots, SESSION_SCOPE_SNAPSHOT_MIGRATION } from './storage/migrations.js';
export type { SessionScopeMigrationDeps } from './storage/migrations.js';
// ADR-092: версионирование схемы данных инстанса, реестр миграций, guard совместимости.
export {
  SCHEMA_VERSION,
  MIGRATIONS,
  SESSION_SCOPE_SNAPSHOTS_MIGRATION_V1,
  InstanceDataTooNewError,
  readInstanceMeta,
  writeInstanceMeta,
  checkInstanceCompatibility,
  assertInstanceDataNotTooNew,
  runMigrations,
} from './storage/instance-meta.js';
export type { InstanceMeta, Migration, MigrationDeps, InstanceCompatibility } from './storage/instance-meta.js';
// PROP-137 Ф1: fail-closed проверка записи в каталог данных (проверка прав
// на том до инициализации хранилища — общая для standalone и managed).
export { assertDataDirWritable, DataDirNotWritableError } from './storage/data-dir-check.js';
export type { DataDirCheckOptions } from './storage/data-dir-check.js';
export { runMigrateCommand } from './maintenance/migrate.js';
export type { MigrateCommandOptions } from './maintenance/migrate.js';
// ADR-097 (волна 5): `synth storage migrate` — идемпотентный перенос данных инстанса между backend'ами (file ↔ postgres).
export { runStorageMigrateCommand, migrateStorageData, STORAGE_MIGRATION_ENTITIES } from './maintenance/storage-migrate.js';
export type {
  StorageMigrateCommandOptions,
  StorageMigrateTarget,
  StorageMigrationReport,
  StorageMigrationEntity,
  MigrateStorageDataOptions,
} from './maintenance/storage-migrate.js';
// ADR-092: `synth update` — проверка/обновление/откат пакета (`--to <version>`), паритет dev-CLI и публичного CLI (PROP-053).
export {
  runUpdateCommand,
  operationOf,
  // ADR-099 × ADR-133: единый резолвер доверия/прокси для дочернего npm.
  buildUpdateInstallArgs,
  formatNpmCommand,
  resolveNpmInstallEnvironment,
  resolveNpmVersion,
  describeNpmFailure,
  detectNpmTlsError,
  NPM_TLS_ERROR_CODES,
} from './maintenance/update.js';
export type {
  UpdateCommandOptions,
  UpdateCommandDeps,
  UpdateOperation,
  NpmFailureDescription,
} from './maintenance/update.js';
// ADR-133: каналы обновлений, admission-гейт self-update и фоновый планировщик.
export {
  checkForUpdates,
  checkForUpdatesBackground,
  readLastUpdateCheck,
  recomputeHasUpdate,
  markUpdateApplied,
  fetchAvailableVersions,
  fetchDistTags,
  fetchLatestVersion,
  isSemver,
  parseVersion,
  isNewer,
  compareVersions,
  resolveUpdateChannel,
  resolveUpdatesRegistry,
  packageMetadataUrl,
  DEFAULT_STABLE_REGISTRY,
  DEFAULT_BETA_REGISTRY,
  UPDATE_PACKAGE_NAME,
} from './update-checker.js';
export type {
  UpdateInfo,
  UpdateCheckOptions,
  UpdateChannel,
  UpdateChannelChoice,
  LastUpdateCheck,
  ReadLastUpdateCheckOptions,
  MarkUpdateAppliedOptions,
} from './update-checker.js';
export { startUpdateScheduler } from './update-scheduler.js';
export type { UpdateSchedulerOptions, UpdateSchedulerHandle } from './update-scheduler.js';
export { getSelfUpdateSupport, checkUserLevelPrefix, npmGlobalPrefix, isPathInside } from './maintenance/self-update.js';
export type { SelfUpdateSupport, SelfUpdateSupportDeps } from './maintenance/self-update.js';
// ADR-133: HTTP-контур обновлений (`/api/v2/updates`).
export { createUpdateRoutes } from './server/routes/updates.js';
export type {
  UpdateRoutesDeps,
  UpdateRoutesOptions,
  UpdateApplyBody,
  NpmInstallContext,
  NpmInstallOutcome,
} from './server/routes/updates.js';
// ADR-133: установка обновления — фоновая серверная операция (не привязана к SSE).
export {
  UpdateApplyService,
  applyStartEvent,
  isUpdateApplyFinished,
  UPDATE_APPLY_MAX_BYTES,
  UPDATE_APPLY_MAX_LINES,
} from './maintenance/apply-service.js';
export type {
  UpdateApplyEvent,
  UpdateApplyInput,
  UpdateApplyListener,
  UpdateApplyServiceDeps,
  UpdateApplySnapshot,
  UpdateApplyState,
  NpmChildProcess,
  NpmSpawn,
} from './maintenance/apply-service.js';
// ADR-092: авто-миграции при старте (обязательная страховочная копия, лок).
export { applyStartupMigrations, applyPendingRestore } from './maintenance/startup.js';
export type {
  ApplyStartupMigrationsOptions,
  ApplyPendingRestoreOptions,
} from './maintenance/startup.js';
// ADR-091/ADR-092: сервисный слой обслуживания инстанса для admin-API/UI —
// статус (схема/бэкапы/doctor), список/удаление бэкапов, проверка архива и
// отложенное восстановление (применяется при старте).
export {
  getMaintenanceStatus,
  listBackups,
  deleteBackup,
  validateRestoreArchive,
  scheduleRestore,
  getPendingRestore,
  cancelPendingRestore,
  stageUploadedArchive,
  sanitizeBackupName,
  isSafeBackupName,
} from './maintenance/service.js';
export type {
  MaintenanceStatus,
  MaintenanceBackupInfo,
  PendingRestoreRequest,
  RestoreArchiveManifest,
} from './maintenance/service.js';
// ADR-092: `synth uninstall` — сохранение/удаление данных инстанса.
export { runUninstallCommand, collectUninstallSummary } from './maintenance/uninstall.js';
export type { UninstallCommandOptions, UninstallSummary } from './maintenance/uninstall.js';
// ADR-091: `synth doctor` — health инстанса, целостность данных, ключи/мастер, провайдеры, dataDir, миграции.
export { runDoctor, renderDoctorResult, runDoctorCommand, inspectVaultSecrets } from './maintenance/doctor.js';
export type {
  DoctorStatus,
  DoctorCheck,
  DoctorResult,
  DoctorOptions,
  DoctorCommandOptions,
  VaultSecretsInspection,
} from './maintenance/doctor.js';
// ADR-155 п. 9: непарные tool-пары в истории — проверка `synth doctor`
// `tool-pairs`. Источник истории собирается из порта сессий (ADR-096).
export {
  analyzeToolPairs,
  createSessionRepositoryHistorySource,
  inspectToolPairs,
  TOOL_PAIRS_MAX_MESSAGES,
  TOOL_PAIRS_MAX_SESSIONS,
} from './maintenance/tool-pairs.js';
export type {
  SessionHistorySource,
  SessionRepositoryLike,
  ToolPairSummary,
} from './maintenance/tool-pairs.js';
// ADR-155 п. 9: чистка «серединных» разрывов tool-пар — понижение роли до `INFO`
// и tombstone в хвост, без перестановок и без изменения `ord`.
export {
  addToolPairRepairStats,
  emptyToolPairRepairStats,
  repairMessagesToolPairs,
} from './maintenance/tool-pairs.js';
export type {
  ToolPairRepairMark,
  ToolPairRepairResult,
  ToolPairRepairStats,
} from './maintenance/tool-pairs.js';
// ADR-155 п. 9: сервис ремонта (`synth doctor --fix`,
// `POST /api/v2/maintenance/tool-pairs/repair`) — по сессиям, одной мутацией.
export {
  countDemoted,
  repairToolPairs,
  TOOL_PAIR_REPAIR_MAX_SESSIONS,
} from './maintenance/tool-pairs-repair.js';
export type {
  RepairToolPairsOptions,
  ToolPairRepairReport,
  ToolPairRepairSessionReport,
} from './maintenance/tool-pairs-repair.js';
// PROP-145 (фаза 4b): обслуживание авто-секретов обфускации — TTL-чистка
// (`synth doctor`, `vault-auto-capture`). Значения не читаются и не возвращаются.
export {
  pruneAutoCapturedSecrets,
  DEFAULT_VAULT_AUTO_CAPTURE_TTL_DAYS,
  VAULT_GC_ACTOR,
} from './security/vault-gc.js';
export type {
  PruneAutoCapturedSecretsOptions,
  PruneAutoCapturedSecretsResult,
} from './security/vault-gc.js';
// PROP-145 (закрытие долга): DTO `GET /sessions/:id/secrets` — один шов для core и
// backend (плейсхолдеры с источником; значения только по `?with_secrets=1`).
export {
  buildSessionSecretsPayload,
  wantsSessionSecretValues,
  SESSION_SECRET_MASK,
} from './server/session-secrets.js';
export type {
  SessionSecretsPayload,
  SessionSecretPlaceholder,
  SessionSecretSource,
  BuildSessionSecretsPayloadOptions,
  SessionSecretsAccess,
  SessionSecretsPrincipal,
} from './server/session-secrets.js';
// ADR-151 (аудит F-4): привилегия карты обфускации сессии — route-level guard
// (маски: владелец|ADMIN|AUDITOR; значения: владелец|ADMIN). Решение — в
// контексте Hono, в обработчике проверок доступа нет.
export {
  createSessionSecretsGuard,
  getSessionSecretsDecision,
  SESSION_SECRETS_CONTEXT_KEY,
} from './server/session-secrets-guard.js';
export type {
  SessionSecretsGuardOptions,
  SessionSecretsDecision,
  SessionSecretsMessages,
} from './server/session-secrets-guard.js';
// PROP-145 (закрытие долга фазы 4b): обратный индекс «сессия → ссылки на vault»
// (`Session.obfuscationRefs`, только метаданные) — вход TTL-чистки авто-секретов.
export {
  collectSessionSecretRefs,
  findSessionsReferencingSecret,
  isObfuscationSecretRef,
} from './security/vault-refs.js';
export type {
  CollectSessionSecretRefsOptions,
  SessionSecretRefHolder,
  SessionSecretRefMatch,
  SessionSecretRefSource,
} from './security/vault-refs.js';
// ADR-091: `synth backup`/`restore` — архив каталога данных с манифестом,
// контрольными суммами, опциональными секретами и страховочной копией.
export {
  listFilesForArchive,
  writeTarGz,
  readTarGz,
  listTarGz,
  readFileFromTarGz,
  ArchivePathError,
  ArchiveLimitError,
} from './maintenance/archive.js';
export type { ArchiveEntryMeta, ArchiveSource, ReadTarGzEntry, ReadTarGzOptions } from './maintenance/archive.js';
export { createBackup, runBackupCommand, computeContentChecksum, safetyCopyPath } from './maintenance/backup.js';
export type { BackupManifest, CreateBackupOptions, BackupCommandOptions, SafetyCopyKind } from './maintenance/backup.js';
export { restoreBackup, runRestoreCommand, BackupChecksumError } from './maintenance/restore.js';
export type { RestoreOptions, RestoreCommandOptions } from './maintenance/restore.js';
// ADR-091 (этап 2): портативный экспорт/импорт проекта (`synth project export|import`).
export { exportProject, importProject, ProjectPortableError, DEFAULT_PROJECT_IMPORT_LIMITS } from './projects/portable.js';
export type {
  ExportProjectOptions,
  ExportProjectResult,
  ImportProjectOptions,
  ImportProjectResult,
  ProjectExportEntry,
  ProjectExportManifest,
  ProjectPortableErrorCode,
  ProjectImportLimits,
} from './projects/portable.js';
export { SkillStore } from './storage/skill-store.js';
export type { SkillStoreConfig, CreateSkillInput, UpdateSkillMarkdownInput } from './storage/skill-store.js';
export { createSkillRoutes } from './server/routes/skills.js';
export type { SkillRoutesDeps, SkillRoutesOptions, SkillRoutesMessages } from './server/routes/skills.js';
// ADR-069 §9.3: прозрачность проектных инструкций (резолвер снимка + API-роут).
export {
  ProjectInstructionsResolver,
  buildInstructionsInfo,
  createInstructionsInfoResolver,
  resolveInstructionsTrusted,
} from './engine/context/instructions.js';
export type {
  InstructionsTrustOptions,
  InstructionsInfo,
  InstructionsInfoQuery,
  InstructionsInfoResolver,
  InstructionsReportDiagnostic,
  InstructionsReportFile,
  InstructionsReportLevel,
} from './engine/context/instructions.js';
export { createContextRoutes } from './server/routes/context.js';
export type {
  ContextRoutesOptions,
  ContextRoutesMessages,
  ContextProjectStore,
} from './server/routes/context.js';
// ADR-126 §1: slash-команды и bundles.
export { CommandService } from './engine/commands/service.js';
export type { CommandServiceOptions, CommandSkillSource } from './engine/commands/service.js';
export { CommandRegistry } from './engine/commands/registry.js';
export { buildCommandSources, scanCommandSource, mergeCommandScans } from './engine/commands/discovery.js';
export { parseCommandFile } from './engine/commands/parser.js';
export { renderTemplate } from './engine/commands/template.js';
export { parseBundleFile, loadBundle } from './engine/commands/bundles.js';
export { parseCommandInput, resolveCatalog } from './engine/commands/resolver.js';
export { BUILTIN_COMMANDS, isBuiltinCommand, renderHelp, renderSkillsList, renderCommandsList } from './engine/commands/builtin.js';
export type {
  TemplateCommand,
  CommandSource,
  CommandScanResult,
  CommandConflictConfig,
  CommandRuntimeConfig,
  CommandContext,
  CommandSkillEntry,
  CommandCatalog,
  CommandEntry,
  LoadedBundle,
} from './engine/commands/types.js';
export { SkillBundleStore } from './storage/skill-bundle-store.js';
export type { SkillBundleStoreConfig } from './storage/skill-bundle-store.js';
export { createCommandRoutes } from './server/routes/commands.js';
export type { CommandRoutesDeps } from './server/routes/commands.js';
// ADR-126 §5: скрипты проекта (`!`-запуск) — реестр, запуск, HTTP-контур.
export { ScriptService } from './engine/scripts/service.js';
export type {
  ScriptServiceOptions,
  ScriptListContext,
  ScriptListResult,
  ScriptRunInput,
} from './engine/scripts/service.js';
export { ScriptError, SCRIPT_ERROR_CODES } from './engine/scripts/types.js';
export type { ScriptErrorCode, ScriptRuntimeConfig, TemplateScript } from './engine/scripts/types.js';
export {
  buildScriptSources,
  scanScriptSource,
  mergeScriptScans,
  listUndeclaredExecutables,
  PROJECT_SCRIPTS_DIR,
} from './engine/scripts/discovery.js';
export { splitScriptArguments } from './engine/scripts/args.js';
export { createSessionScriptRoutes } from './server/routes/session-scripts.js';
export type {
  SessionScriptRoutesDeps,
  SessionScriptRouteMessages,
} from './server/routes/session-scripts.js';
export { createSkillBundleRoutes } from './server/routes/skill-bundles.js';
export type { SkillBundleRoutesDeps, SkillBundleRoutesOptions, SkillBundleRoutesMessages } from './server/routes/skill-bundles.js';
export { createSessionSkillScopeRoutes, createProjectSkillScopeRoutes, createSkillSettingsRoutes } from './server/routes/skill-scope.js';
export type { SkillScopeRoutesDeps, SkillScopeRoutesOptions } from './server/routes/skill-scope.js';
export { RuntimeSettingsStore, mergeLlmGatewayConfig, mergeSecurityConfig, mergeMcpNetworkPolicy, mergeEgressPolicy, mergeEventsConfig, mergeDecisionConfig, mergePluginsConfig, resolveAttachmentsSettings, createLiveAttachmentsSettings, mergeModalityModels, resolveContextWindowPolicy, createLiveContextWindowPolicy, resolveSubagentMaxInputTokens, createLiveSubagentMaxInputTokens, resolveSessionOpsPerMinute, createLiveSessionOpsPerMinute, SESSION_OPS_PER_MINUTE_ENV, resolveSessionMaxAge, createLiveSessionMaxAge, SESSION_MAX_AGE_MINUTES_ENV, resolveBackgroundConfig, createLiveBackgroundSettings, DEFAULT_BACKGROUND_CONFIG, BACKGROUND_SETTINGS_FIELDS, resolveContextDefaults, createLiveContextDefaults, DEFAULT_CONTEXT_DEFAULTS, resolveStickyNotesLimits, createLiveStickyNotesLimits, DEFAULT_STICKY_NOTES_LIMITS, resolveInstructionsLimits, createLiveInstructionsLimits, DEFAULT_INSTRUCTIONS_LIMITS, resolveEffectiveInstructionsLimits, resolveSshMode, createLiveSshMode, SSH_MODE_ENV, SSH_MODE_VALUES, DEFAULT_SSH_MODE, resolveAuditSettings, createLiveAuditSettings, AUDIT_PERMISSION_MODES, DEFAULT_AUDIT_PERMISSION_MODE, DEFAULT_AUDIT_RETENTION_DAYS, AUDIT_RETENTION_DAYS_RANGE, AUDIT_PERMISSION_MODE_ENV, AUDIT_RETENTION_DAYS_ENV, AUDIT_SETTINGS_FIELDS, resolvePermissionRules, createLivePermissionSettings } from './storage/runtime-settings.js';
export type {
  AuditRuntimeSettings,
  AuditPermissionMode,
  AuditSettingsField,
  AuditSettingsSource,
  ResolvedAuditSettings,
  LiveAuditSettings,
  PermissionRuntimeSettings,
  PermissionRulesSource,
  ResolvedPermissionRules,
  LivePermissionSettings,
} from './storage/runtime-settings.js';
// Журнал решений по подтверждениям прав (`scope:'permission'`, ADR-029): единый
// шов записи — и менеджер ожиданий, и автоматические решения по правилам.
export {
  recordPermissionAudit,
  permissionDecisionSnapshot,
  createPermissionAuditSink,
} from './engine/permission/permission-audit.js';
// F-P5 (REPORT.md): маскирование кредов в команде перед записью в журнал.
export { redactAuditCommand, AUDIT_REDACTED } from './engine/permission/audit-redact.js';
export type {
  PermissionAuditOutcome,
  PermissionAuditGrant,
  PermissionDecisionAuditSnapshot,
  PermissionDecisionAuditEvent,
  PermissionRuleAuditEvent,
  PermissionAuditDeps,
  PermissionAuditSink,
} from './engine/permission/permission-audit.js';
export type {
  BackgroundRuntimeSettings,
  BackgroundSettingsField,
  BackgroundSettingsSource,
  ResolvedBackgroundConfig,
  LiveBackgroundSettings,
} from './storage/runtime-settings.js';
// ADR-149 (остаток п.2): runtime-секция `recovery` (бюджет автовосстановления).
export {
  resolveRecoverySettings,
  RECOVERY_SETTINGS_FIELDS,
  DEFAULT_RECOVERY_CONFIG,
} from './storage/runtime-settings.js';
export type {
  RecoveryRuntimeSettings,
  RecoverySettingsField,
  RecoverySettingsSource,
  RecoveryBudgetSettings,
  ResolvedRecoverySettings,
} from './storage/runtime-settings.js';
export type {
  LiveSshMode,
  ResolvedSshMode,
  SshModeSource,
} from './storage/runtime-settings.js';
export type { LiveSubagentMaxInputTokens, ResolvedSubagentMaxInputTokens, LiveSessionOpsPerMinute, ResolvedSessionOpsPerMinute, SessionOpsPerMinuteSource, LiveSessionMaxAge, ResolvedSessionMaxAge, SessionMaxAgeSource, AuthRuntimeSettings } from './storage/runtime-settings.js';
export type { RuntimeSettings, LlmGatewayRuntimeSettings, EventsRuntimeSettings, DecisionRuntimeSettings, MetricsRuntimeSettings, DefaultModelPair, AttachmentsSettings, AttachmentsConfigInput, AttachmentsRuntimeSettings, CompressionRuntimePatch, ThumbnailRuntimePatch, ModalityModelsRuntimePatch, AttachmentsSource, ResolvedAttachmentsSettings, LiveAttachmentsSettings, ContextWindowSource, ResolvedContextWindowPolicy, LiveContextWindowPolicy, ContextDefaultsSource, ResolvedContextDefaults, LiveContextDefaults, StickyNotesLimitsSource, ResolvedStickyNotesLimits, LiveStickyNotesLimits, InstructionsLimitsSource, ResolvedInstructionsLimits, LiveInstructionsLimits, EffectiveInstructionsLimitsSource, ResolvedEffectiveInstructionsLimits } from './storage/runtime-settings.js';
export { estimateTokens, calibrateCharsPerToken, RATIO_EWMA_ALPHA } from './engine/context/token-ratio.js';
export { createLocalAuth, hasSessionCookieHeader } from './auth/local.js';
export type { AuthKit, LocalAuthConfig, SessionCookiePayloadV3 } from './auth/local.js';
// Standalone: устойчивый локальный API-ключ ({dataDir}/secrets/api-key).
export { localApiKeyFilePath, resolveOrCreateLocalApiKey } from './auth/local-key.js';
export { createSettingsRoutes } from './server/routes/settings.js';
export type { SettingsRoutesDeps } from './server/routes/settings.js';
export { createAuditRoutes } from './server/routes/audit.js';
export type {
  AuditRoutesDeps,
  AuditRoutesOptions,
  AuditRoutesMessages,
  GatewayAuditDeps,
} from './server/routes/audit.js';
// ADR-036/ADR-095: HTTP-контур логов сервисов и payload-лога LLM — общий для core и backend.
export { createLogsRoutes, resolveLogDir } from './server/routes/logs.js';
export type {
  LogsRoutesAuth,
  LogsRoutesDeps,
  LogsRoutesOptions,
  LogsRouteMessages,
} from './server/routes/logs.js';
// ADR-036: HTTP-контур regex-паттернов детекции секретов — общий для core и backend.
export { createGatewayPatternsRoutes } from './server/routes/gateway-patterns.js';
export type {
  GatewayPatternsRoutesAuth,
  GatewayPatternsRoutesOptions,
  GatewayPatternsRouteMessages,
} from './server/routes/gateway-patterns.js';
// ADR-069/ADR-070: HTTP-контур файлов контекста/промптов — общий для core и backend.
export { createContextFileRoutes } from './server/routes/context-files.js';
export type {
  ContextFileRoutesAuth,
  ContextFileRoutesOptions,
  ContextFileRouteMessages,
} from './server/routes/context-files.js';
// HTTP-контур конфигурации групп логирования (debug-раздел админки) — общий для core и backend.
export { createDebugRoutes } from './server/routes/debug.js';
export type {
  DebugRoutesAuth,
  DebugRoutesOptions,
  DebugRouteMessages,
} from './server/routes/debug.js';
// ADR-102: HTTP-фабрика отчётов аналитики (только чтение) — общая для core и backend.
export { createAnalyticsRoutes } from './server/routes/analytics.js';
export type {
  AnalyticsRoutesAuth,
  AnalyticsRoutesDeps,
  AnalyticsRoutesOptions,
  AnalyticsRouteMessages,
} from './server/routes/analytics.js';
export { createDictionaryRoutes } from './server/routes/dictionaries.js';
export type { DictionaryRoutesAuth, DictionaryRoutesOptions } from './server/routes/dictionaries.js';
export { createProviderRoutes } from './server/routes/providers.js';
export type {
  ProviderRoutesAuth,
  ProviderRoutesOptions,
  ProviderRouteMessages,
  ProviderFetchIconOptions,
  // PROP-145 (шаг 3b): контур ключа провайдера (vault) — опции фабрики
  // (backend пробрасывает порт секретов/журнал/пересборку кэша ключей).
  ProviderApiKeyVaultOptions,
  // Этап 1 (модели/провайдеры): обвязка пробного чата проверки через LLM Gateway
  // и каскад моделей при удалении провайдера — backend принимает их параметром
  // фабрики и пробрасывает в core.
  ProviderProbeGatewayOptions,
  ProviderModelsCascadeOptions,
} from './server/routes/providers.js';
export { createModelRoutes } from './server/routes/models.js';
export type { ModelRoutesAuth, ModelRoutesOptions, ModelRouteMessages } from './server/routes/models.js';
// ACL моделей (п.2 «ограничение доступа к моделям»): единый резолвер доступа
// по ролям/пользователям/группам — им пользуются сервер, WS-канал, тул `task`
// и движок (fail-closed), чтобы правила не расходились.
export {
  canUseModel,
  filterModelsByAccess,
  findForbiddenModelAccess,
  findForbiddenModelPair,
  isModelAccessRestricted,
  LOCAL_OWNER_ROLES,
  normalizeModelAccess,
  resolveSessionModelAccessPrincipal,
  MODEL_ACCESS_BYPASS_ROLES,
} from './models/model-access.js';
export type {
  CanUseModelOptions,
  FindForbiddenModelAccessArgs,
  ModelAccessGate,
  ModelAccessHolder,
  ModelAccessLookup,
  ModelAccessOwnerSubject,
  ModelAccessPrincipal,
  ModelAccessPrincipalSnapshot,
  ModelPairRef,
  SessionModelAccessPrincipalArgs,
} from './models/model-access.js';
// п.13: проектные ограничения LLM (`project.llm`) — дефолтный агент/модель
// проекта и allowlist: один резолвер для HTTP-границы сессий, движка и фильтров
// каталога (`GET /models|/agents?project_id=…`), плюс общая сборка каталога для
// валидации `project.llm` — ею пользуются обе точки сборки (standalone/managed).
export {
  isAgentAllowedInProject,
  isModelAllowedInProject,
  normalizeProjectLlm,
  projectDefaultAgentIfAllowed,
  projectDefaultModelIfAllowed,
  projectPairKey,
  resolveProjectConstraints,
} from './models/project-llm.js';
export type { ProjectLlmConstraints, ProjectLlmPair } from './models/project-llm.js';
export { createProjectLlmCatalog } from './models/project-llm-catalog.js';
export type { ProjectLlmCatalogOptions } from './models/project-llm-catalog.js';
// ADR-156: модель-группы (балансиры) — резолв варианта, здоровье, сервис.
export {
  createModelGroupHealth,
  createModelGroupLoadProbe,
  createModelGroupService,
  createModelGroupAttempts,
  modelGroupExhaustedText,
  MODEL_GROUP_ATTEMPTS_MAX_TURNS,
  MODEL_GROUP_HEALTH_FAILURE_THRESHOLD,
  MODEL_GROUP_HEALTH_MAX_SAMPLES,
  MODEL_GROUP_HEALTH_WINDOW_MS,
  MODEL_GROUP_MAX_VARIANTS_PER_TURN,
  resetModelGroupRoundRobin,
  resolveGroupVariant,
} from './models/model-groups.js';
export type {
  ModelGroupAttemptsTracker,
  ModelGroupHealthTracker,
  ModelGroupLoadProbe,
  ModelGroupPairKey,
  ModelGroupRejectionCode,
  ModelGroupResolution,
  ModelGroupResolutionExhausted,
  ModelGroupResolutionOk,
  ModelGroupService,
  ModelGroupServiceDeps,
  ModelGroupVariantRejection,
  ResolveForSessionArgs,
  ResolveModelGroupContext,
} from './models/model-groups.js';
export { createModelGroupRoutes } from './server/routes/model-groups.js';
export type {
  ModelGroupRoutesAuth,
  ModelGroupRoutesOptions,
  ModelGroupRouteMessages,
} from './server/routes/model-groups.js';
export { createAgentRoutes } from './server/routes/agents.js';
export type {
  AgentRoutesAuth,
  AgentRoutesOptions,
  AgentRouteMessages,
  AgentRoleFiles,
  AgentRoleResult,
} from './server/routes/agents.js';
export { createMcpRoutes } from './server/routes/mcp.js';
export type { McpRoutesAuth, McpRoutesDeps, McpRouteMessages } from './server/routes/mcp.js';
// ADR-071 §2.5: единый реестр MCP-серверов — HTTP-фабрика в core (standalone
// и managed монтируют её одну; backend передаёт RBAC-guard'ы и i18n).
export { createMcpRegistryRoutes } from './server/routes/mcp-registry.js';
export type {
  McpRegistryRoutesAuth,
  McpRegistryRoutesOptions,
  McpRegistryRouteMessages,
} from './server/routes/mcp-registry.js';
// PROP-125 §1: серверный MCP-relay (режим `relay`) — фабрика в core,
// монтирует её только backend.
export { createMcpRelayRoutes, createRelayServer, toMcpContent } from './server/routes/mcp-relay.js';
export type {
  McpRelayRoutesAuth,
  McpRelayRoutesOptions,
} from './server/routes/mcp-relay.js';

// ADR-105 (Ф4): HTTP-контур слоя внешних доступов.
export { createOAuthRoutes, OAuthBindError } from './server/routes/oauth.js';
export type {
  OAuthRoutesAuth,
  OAuthRoutesDeps,
  OAuthRoutesOptions,
  OAuthRouteMessages,
} from './server/routes/oauth.js';
// PROP-145 (шаг 2b): HTTP-контур единого слоя секретов (vault) — раздел API
// «Секреты». Значение не отдаётся ни одним ответом (`VaultSecretMeta` + маска).
export { createSecretsRoutes } from './server/routes/secrets.js';
export type {
  SecretsRoutesAuth,
  SecretsRoutesOptions,
  SecretsRouteMessages,
  VaultSecretRefInfo,
  VaultSecretsStatus,
} from './server/routes/secrets.js';
export { createEventRoutes } from './server/routes/events.js';
export type {
  EventRoutesAuth,
  EventRoutesDeps,
  EventRoutesOptions,
  EventRouteMessages,
} from './server/routes/events.js';
export {
  createPublicOpenApiApp,
  getPublicOpenApiDocument,
  publicErrorSchema,
} from './server/openapi/public-openapi.js';
export type { PublicError } from './server/openapi/public-openapi.js';
// ADR-101 (Pipeline Engine): движок пайплайнов (второй движок рядом с оркестратором).
export {
  PipelineEngine,
  PipelineEngineError,
  NoopPipelineExitHandler,
  PIPELINE_ERROR_CODES,
  buildPipelineStepContext,
  buildShellCommand,
  buildStepUserMessage,
  buildToolContext,
  checkPipelineToolPermission,
  createAgentStepExecutor,
  createHumanStepExecutor,
  createPipelineExitHandler,
  createScriptStepExecutor,
  createToolStepExecutor,
  evaluateCondition,
  executeAgentStep,
  executeScriptStep,
  executeToolStep,
  findTool,
  gateDecisionResult,
  gateRejectedResult,
  gateTimeoutResult,
  humanGate,
  humanStepExecutor,
  isStepGateOutcome,
  nextNodeId,
  MAX_PIPELINE_TRANSITIONS,
  resolveSpecVars,
  resolveStepInput,
  resolvePathValue,
  resolvePipelinePath,
  sanitizeRecord,
  sanitizeTrigger,
  sanitizeValue,
  SHELL_TOOL_NAME,
  startGateTimeout,
  stepWorkingDir,
  // ADR-101: управление активными прогонами (soft-lock + отмена) —
  // общий экземпляр для HTTP-роута и встроенных тулов агента.
  PipelineRunControl,
  // ADR-101: авторские операции над пайплайном проекта (черновик/публикация/
  // удаление) — общие для HTTP-роута и встроенных тулов агента.
  createPipelineDraft,
  updatePipelineDraft,
  publishPipeline,
  deletePipeline,
  PipelineAuthoringError,
  // ADR-101: шаблоны инстанса — список и инстанцирование (общие для
  // HTTP-роута и встроенных тулов агента).
  listPipelineTemplates,
  instantiatePipelineFromTemplate,
  // ADR-101 §9 / ADR-116: артефакты прогонов — blob-порт + `blob_refs`
  // (`ownerKind: 'pipeline-run'`); отдельного хранилища артефактов нет.
  DEFAULT_PIPELINE_ARTIFACT_MAX_BYTES,
  isPipelineArtifactPath,
  PIPELINE_ARTIFACT_DIR,
  PipelineArtifactError,
  PipelineArtifactStore,
  sanitizeArtifactName,
  sanitizeRunId,
  // ADR-115 × ADR-101: вложения прогона (проверка ссылок, сбор для шага,
  // гидратация общим путём, derive для text-only модели).
  collectStepAttachmentRefs,
  createPipelineAttachmentDerive,
  hydrateStepAttachments,
  PIPELINE_ATTACHMENTS_MAX_FILES,
  PipelineAttachmentError,
  validatePipelineAttachments,
  // ADR-101 §4 × `AgentDefinition`: провайдер агентского шага — общий
  // резолвер точек сборки (core/backend).
  PipelineStepProviderError,
  resolvePipelineStepProvider,
} from './engine/pipelines/index.js';
export type {
  PipelineArtifactEntry,
  PipelineArtifactErrorCode,
  PipelineArtifactInput,
  PipelineArtifactStoreDeps,
  PipelineAttachmentDeriveDeps,
  PipelineAttachmentErrorReason,
  PipelineAttachmentRef,
  PipelineAttachmentSource,
  PipelineStepAgentProviderFields,
  PipelineStepProviderConfigLike,
  PipelineStepProviderDeps,
  StepAttachmentHydrationOptions,
} from './engine/pipelines/index.js';
export type {
  AgentStepExecutorOptions,
  AgentStepState,
  ConditionContext,
  PipelineAgentRegistryLike,
  PipelineEngineDeps,
  PipelineEngineLogger,
  PipelineErrorCode,
  PipelineEventPublisher,
  PipelineExitContext,
  PipelineExitDeps,
  PipelineExitEventBusLike,
  PipelineExitHandler,
  PipelineExitIngressLike,
  PipelineExitNotifyFn,
  PipelineExitResult,
  PipelineExitSessionManagerLike,
  PipelineGate,
  PipelineGateDecision,
  PipelineGateKind,
  PipelineInstructionsResolverLike,
  PipelineLlmDefaults,
  PipelineMcpManagerLike,
  PipelinePermissionDecision,
  PipelinePermissionDeps,
  PipelinePathContext,
  PipelineProjectStoreLike,
  PipelineRunOptions,
  PipelineRunStartOptions,
  PipelineRunStartResult,
  PipelineSkillsCatalogLike,
  PipelineStepContext,
  PipelineStepContextDeps,
  PipelineStepAttachments,
  PipelineStepLlmRuntime,
  PipelineAttachmentDerive,
  PipelineToolLookup,
  PipelineToolPermissionCheck,
  PipelineToolRegistryLike,
  PlannerContext,
  ScriptStepExecutorOptions,
  StepExecutionContext,
  StepExecutor,
  StepGateOutcome,
  StepOutcome,
  ToolStepExecutorOptions,
} from './engine/pipelines/index.js';
export type {
  PipelineDraftSpecInput,
  PipelineTemplateInstantiation,
  PipelineTemplateSummary,
} from './engine/pipelines/index.js';
// ADR-101 (авторство) × ADR-118 (инвариант 27): `pipeline.updated` — сущность
// пайплайна проекта изменилась; событие идёт в канал проекта (ADR-162)
// (общий шов HTTP-роутов и тулов авторства, как `worktree.updated`).
export { publishPipelineUpdated } from './engine/pipelines/index.js';
export type {
  PipelineEventDeps,
  PipelineEventPublisherLike,
  PipelineUpdatedInput,
} from './engine/pipelines/index.js';
// ADR-160 (Ф10): шаблоны пайплайнов плагинов инстанса (синхронизация с активациями).
export { syncPluginPipelines } from './engine/pipelines/index.js';
export type {
  SyncPluginPipelinesDeps,
  SyncPluginPipelinesResult,
} from './engine/pipelines/index.js';
export { createSchedulerRoutes } from './server/routes/schedules.js';
export type {
  SchedulerRoutesAuth,
  SchedulerRoutesDeps,
  SchedulerRoutesOptions,
  SchedulerRouteMessages,
} from './server/routes/schedules.js';
// PROP-141 (этап 5, B-2): HTTP-контур таймеров и будильников.
export { createTimerRoutes } from './server/routes/timers.js';
export type {
  TimerRoutesAuth,
  TimerRoutesDeps,
  TimerRoutesOptions,
  TimerRouteMessages,
} from './server/routes/timers.js';
// ADR-051/ADR-100: API пайплайнов (определения/экземпляры/ручной запуск).
export { createPipelinesRoutes } from './server/routes/pipelines.js';
export type {
  PipelinesRoutesAuth,
  PipelinesRoutesDeps,
  PipelinesRoutesOptions,
  PipelinesRouteMessages,
} from './server/routes/pipelines.js';
// ADR-101 (Э6): API пайплайнов проекта, прогонов, HITL и шаблонов инстанса.
export {
  createPipelineProjectRoutes,
  legacyDefinitionToPipelineSpec,
} from './server/routes/pipeline-project-routes.js';
export type {
  PipelineProjectRoutesAuth,
  PipelineProjectRoutesDeps,
  PipelineProjectRoutesOptions,
  PipelineProjectRouteMessages,
} from './server/routes/pipeline-project-routes.js';
// PROP-096/097: HTTP-контур единого реестра фоновых прогонов (список,
// деталь, лог, остановка, удаление).
export { createProcessRoutes, toBlockingRunDto } from './server/routes/processes.js';
export type { BlockingRunDto } from './server/routes/processes.js';
// PROP-132 (Ф3б): HTTP-контур интерактивных терминалов (список, создание,
// снимок, правка, закрытие, вывод, NDJSON-поток, ввод, размер).
export { createTerminalRoutes } from './server/routes/terminals.js';
export type {
  TerminalRouteMessages,
  TerminalRoutesAuth,
  TerminalRoutesDeps,
  TerminalRoutesOptions,
} from './server/routes/terminals.js';
// PROP-132 (Ф3б): сборка терминального сервиса для инстанса (общая для
// standalone-core и managed backend).
export { createTerminalService } from './server/app/terminal-service.js';
export type { TerminalServiceWiring } from './server/app/terminal-service.js';
// PROP-132 (Ф3в): настройки терминалов — приоритет источников
// (env > runtime > config > default, по каждому полю), границы и
// HTTP-контур runtime-настройки.
export {
  DEFAULT_TERMINAL_AUDIT_INPUT,
  DEFAULT_TERMINAL_AUTO_RESTORE,
  DEFAULT_TERMINAL_ENABLED,
  DEFAULT_TERMINAL_IDLE_MINUTES,
  DEFAULT_TERMINAL_MAX_PER_INSTANCE,
  DEFAULT_TERMINAL_MAX_PER_PROJECT,
  TERMINAL_AUDIT_INPUT_ENV,
  TERMINAL_AUTO_RESTORE_ENV,
  TERMINAL_ENABLED_ENV,
  TERMINAL_IDLE_MINUTES_ENV,
  TERMINAL_IDLE_MINUTES_RANGE,
  TERMINAL_MAX_PER_INSTANCE_ENV,
  TERMINAL_MAX_PER_INSTANCE_RANGE,
  TERMINAL_MAX_PER_PROJECT_ENV,
  TERMINAL_MAX_PER_PROJECT_RANGE,
  TERMINAL_SHELL_ENV,
  TERMINAL_SHELL_PATTERN,
  parseTerminalEnvAutoRestore,
  parseTerminalEnvEnabled,
  resolveTerminalAutoRestore,
  resolveTerminalEnabled,
  resolveTerminalSettings,
} from './engine/terminal/config.js';
export type {
  ResolvedTerminalAutoRestore,
  ResolvedTerminalEnabled,
  ResolvedTerminalSettings,
  TerminalEnabledSource,
  TerminalEnvLock,
  TerminalNumericBounds,
  TerminalSettingsDefaults,
  TerminalSettingsField,
  TerminalSettingsSources,
} from './engine/terminal/config.js';
// PROP-135: порт терминала — тот же роутер, что у тулов (профиль/пул).
export { createTerminalPortResolver, resolveTerminalWorkspaceSubPath } from './server/app/terminal-port.js';
export type {
  TerminalPortAgents,
  TerminalPortProjects,
  TerminalPortResolverDeps,
  TerminalPortSessions,
} from './server/app/terminal-port.js';
export { createTerminalSettingsRoutes } from './server/routes/settings-terminal.js';
export type {
  TerminalSettingsDeps,
  TerminalSettingsMessages,
  TerminalSettingsOptions,
  TerminalSettingsView,
} from './server/routes/settings-terminal.js';
// PROP-135 Ф6b-1: admin-API профилей и пулов исполнения
// (`/api/v2/execution/profiles|pools*`) — диагностика и `drain`/`release`.
export { createExecutionRoutes } from './server/routes/execution.js';
export type {
  ExecutionProfilesDto,
  ExecutionPoolsDto,
  ExecutionImagesWarmDto,
  ExecutionProviderKind,
  ExecutionRoutesDeps,
  ExecutionRoutesMessages,
  ExecutionRoutesOptions,
} from './server/routes/execution.js';
// ADR-115: HTTP-контур вложений (загрузка multipart + раздача байтов с Range).
export { createAttachmentRoutes } from './server/routes/attachments.js';
export type {
  AttachmentRoutesDeps,
  AttachmentRoutesOptions,
  AttachmentRouteMessages,
  AttachmentUploadForm,
} from './server/routes/attachments.js';
// ADR-115: staging-загрузка без сессии (шлюзы/пайплайны) — `POST /api/v2/attachments`.
export { createStagingAttachmentRoutes } from './server/routes/attachments-staging.js';
export type {
  StagingAttachmentAuditInfo,
  StagingAttachmentRoutesAuth,
  StagingAttachmentRoutesDeps,
  StagingAttachmentRoutesOptions,
} from './server/routes/attachments-staging.js';
// ADR-115: админ-раздел «Вложения» — runtime-настройки `/api/v2/settings/attachments`.
export { createAttachmentsSettingsRoutes, createModalityModelLookup } from './server/routes/settings-attachments.js';
export type { ModalityModelLookup, ModalityModelCatalogEntry } from './server/routes/settings-attachments.js';
export type {
  AttachmentsSettingsDeps,
  AttachmentsSettingsOptions,
  AttachmentsSettingsMessages,
  AttachmentsSettingsView,
} from './server/routes/settings-attachments.js';
// Политика ограничения контекстного окна — `/api/v2/settings/context-window`.
export { createContextWindowSettingsRoutes } from './server/routes/settings-context-window.js';
export type {
  ContextWindowSettingsDeps,
  ContextWindowSettingsOptions,
  ContextWindowSettingsMessages,
  ContextWindowSettingsView,
} from './server/routes/settings-context-window.js';
// Пределы саб-агентов — `/api/v2/settings/agents-limits`.
export { createAgentsLimitsSettingsRoutes } from './server/routes/settings-agents-limits.js';
export type {
  AgentsLimitsSettingsDeps,
  AgentsLimitsSettingsOptions,
  AgentsLimitsSettingsMessages,
  AgentsLimitsSettingsView,
} from './server/routes/settings-agents-limits.js';
// Лимиты операций с сессиями — `/api/v2/settings/limits`.
export { createRequestLimitsSettingsRoutes } from './server/routes/settings-limits.js';
// ADR-157: бюджеты на пользователя/проект по стоимости и токенам — HTTP-фасад,
// оценщик расхода и шов принуждения (queue/HTTP/WS/движок).
export { createBudgetSettingsRoutes } from './server/routes/settings-budgets.js';
export {
  BudgetEvaluator,
  BudgetService,
  BudgetExhaustedError,
  BUDGET_ERROR_CODES,
  budgetWindow,
  usageTokens,
  type BudgetDecision,
  type BudgetGate,
  type BudgetRejectionDetails,
  type BudgetScopeState,
  type BudgetStepVerdict,
  type BudgetSubject,
} from './budgets/index.js';
// Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`) — runtime-настройка из админки.
export { createAuthSessionSettingsRoutes } from './server/routes/settings-auth.js';
export type {
  RequestLimitsSettingsDeps,
  RequestLimitsSettingsOptions,
  RequestLimitsSettingsMessages,
  RequestLimitsSettingsView,
} from './server/routes/settings-limits.js';
// Дефолты оптимизации контекста для новых сессий — `/api/v2/settings/context-defaults`.
export { createContextDefaultsSettingsRoutes } from './server/routes/settings-context-defaults.js';
export type {
  ContextDefaultsSettingsDeps,
  ContextDefaultsSettingsOptions,
  ContextDefaultsSettingsMessages,
  ContextDefaultsSettingsView,
} from './server/routes/settings-context-defaults.js';
// Instance-wide лимиты заметок сессии — `/api/v2/settings/sticky-notes`.
export { createStickyNotesSettingsRoutes } from './server/routes/settings-sticky-notes.js';
export type {
  StickyNotesSettingsDeps,
  StickyNotesSettingsOptions,
  StickyNotesSettingsMessages,
  StickyNotesSettingsView,
} from './server/routes/settings-sticky-notes.js';
// Instance-wide лимиты проектных инструкций — `/api/v2/settings/instructions`.
export { createInstructionsSettingsRoutes } from './server/routes/settings-instructions.js';
export type {
  InstructionsSettingsDeps,
  InstructionsSettingsOptions,
  InstructionsSettingsMessages,
  InstructionsSettingsView,
} from './server/routes/settings-instructions.js';
// Этап 1 roadmap 0.13 (блок 4): настройки секции `background` (реестр фоновых
// прогонов) — `/api/v2/settings/background`.
export { createBackgroundSettingsRoutes } from './server/routes/settings-background.js';
export type {
  BackgroundSettingsDeps,
  BackgroundSettingsOptions,
  BackgroundSettingsMessages,
  BackgroundSettingsView,
} from './server/routes/settings-background.js';
// ADR-149 (остаток п.2): настройки секции `recovery` (бюджет автовосстановления
// прерванных ходов) — `/api/v2/settings/recovery`.
export { createRecoverySettingsRoutes } from './server/routes/settings-recovery.js';
export type {
  RecoverySettingsDeps,
  RecoverySettingsOptions,
  RecoverySettingsMessages,
  RecoverySettingsView,
} from './server/routes/settings-recovery.js';
// Журнал решений по подтверждениям прав: настройки секции `audit`
// (`mode`/`retentionDays`) — `/api/v2/settings/audit`.
export { createAuditSettingsRoutes } from './server/routes/settings-audit.js';
export type {
  AuditSettingsDeps,
  AuditSettingsOptions,
  AuditSettingsMessages,
  AuditSettingsView,
} from './server/routes/settings-audit.js';
// Правила подтверждений по умолчанию (`permission.rules`, runtime) —
// `/api/v2/settings/permissions`.
export { createPermissionSettingsRoutes } from './server/routes/settings-permissions.js';
export type {
  PermissionSettingsDeps,
  PermissionSettingsOptions,
  PermissionSettingsMessages,
  PermissionSettingsView,
} from './server/routes/settings-permissions.js';
// PROP-124: режим инстанса для SSH-ключей — `/api/v2/settings/ssh`.
export { createSshSettingsRoutes } from './server/routes/settings-ssh.js';
export type {
  SshSettingsDeps,
  SshSettingsOptions,
  SshSettingsMessages,
  SshSettingsView,
} from './server/routes/settings-ssh.js';
// Проверка «влезает ли промпт в окно модели» — оркестратор перед LLM-вызовом.
export { checkContextWindowWindow } from './engine/context/window-guard.js';
export type {
  ContextWindowCheckInput,
  ContextWindowCheckResult,
  ContextWindowGuardAction,
  ContextWindowGuardReason,
} from './engine/context/window-guard.js';
export type {
  ProcessRoutesAuth,
  ProcessRoutesDeps,
  ProcessRoutesOptions,
  ProcessRouteMessages,
} from './server/routes/processes.js';
// ADR-086 §5: установка пакетов расширений и реестр установок.
export { createPacksRoutes } from './server/routes/packs.js'; export { createAddonUiRoutes, mountAddonUiRoutes } from './server/routes/addon-ui.js'; export { createAddonUiAwareCors, isAddonUiDeferredAuthRequest } from './server/routes/addon-ui-cors.js'; export type { AddonUiRoutesAuth, AddonUiRoutesDeps, AddonUiRoutesOptions, AddonUiMountDeps, AddonUiRouteMessages } from './server/routes/addon-ui.js';
export type {
  PacksRoutesAuth,
  PacksRoutesDeps,
  PacksRoutesOptions,
  PacksRouteMessages,
  PackSkillsPort,
  PackRoleFiles,
  PackAgentsPort,
  PackInstallResult,
} from './server/routes/packs.js';
// ADR-090 (Ф5б-2): управление плагинами и runtime-настройки слоя.
export {
  createPluginsRoutes,
  createPluginSettingsRoutes,
  pluginsSettingsPatchSchema,
  httpStatusForRejection,
  PLUGIN_REASON_HTTP,
} from './server/routes/plugins.js';
export type {
  PluginsRoutesAuth,
  PluginsRoutesDeps,
  PluginsRoutesOptions,
  PluginsRouteMessages,
  PluginSettingsRoutesDeps,
  PluginSettingsRoutesOptions,
  PluginSettingsStoreLike,
} from './server/routes/plugins.js';
// ADR-107 / PROP-047 §2.1: портал памяти в ядре (чтение фактов/индексов +
// мутации индексов через админ-тул плагина, М2).
export {
  createMemoryRoutes,
  MEMORY_FACT_STATUSES,
  MEMORY_INDEX_STATES,
  MEMORY_INDEX_SCOPES,
  MEMORY_PORTAL_TOOL_LOCALS,
  memoryPortalToolName,
  MemoryProviderUnavailableError,
} from './server/routes/memory.js';
export type {
  MemoryRoutesAuth,
  MemoryRoutesOptions,
  MemoryRoutesPorts,
  MemoryRouteMessages,
  MemoryFactStatusFilter,
  MemoryIndexStateFilter,
  MemoryPortalReadiness,
  MemoryStatusView,
  MemoryFactsSummary,
  MemoryIndexesSummary,
  MemoryFactsPage,
  MemoryIndexesPage,
  MemoryConsolidationItem,
  MemoryConsolidationReport,
  MemoryGraphNode,
  MemoryGraphNodeKind,
  MemoryGraphEdge,
  MemoryGraph,
  MemoryIndexSourceKind,
  MemoryPortalProject,
  MemoryToolInvokeInput,
  MemoryToolInvoker,
} from './server/routes/memory.js';
export { createIdentityRoutes } from './server/routes/identities.js';
export type {
  IdentityRoutesAuth,
  IdentityRoutesOptions,
  IdentityRouteMessages,
} from './server/routes/identities.js';
export { createExternalIdentityResolver } from './engine/events/external-identity.js';
// ADR-089 (этап 5): эффективные роли внешнего отправителя (профиль ∩ identity.roles).
export { resolveEffectiveRoles, normalizeRole } from './engine/events/identity-roles.js';
export type { EffectiveRoles } from './engine/events/identity-roles.js';
export { createMessageRoutes } from './server/routes/messages.js';
export type { MessageRoutesAuth, MessageRoutesOptions, MessageRouteMessages } from './server/routes/messages.js';
export { createQueueRoutes } from './server/routes/queue.js';
export type { QueueRoutesAuth, QueueRoutesOptions, QueueRouteMessages } from './server/routes/queue.js';
export { createSessionRoutes } from './server/routes/sessions.js';
// Поиск по истории сессии (`GET /sessions/:id/messages/search`) и глобальный
// поиск (`GET /search`) — серверный, on-demand, без индекса.
export { createSessionSearchRoutes } from './server/routes/sessions-search.js';
export type {
  SessionSearchRoutesDeps,
  SessionSearchRouteMessages,
} from './server/routes/sessions-search.js';
export { createSearchRoutes } from './server/routes/search.js';
export type { SearchRoutesDeps } from './server/routes/search.js';
// PROP-154 (Ф2): HTTP-контур per-user настроек UI (`/api/v2/user-settings`).
// Маппинг контракта (`docToWire`/`wireToDoc`) — тоже здесь: `POST /projects/:id/favorite`
// и `POST /sessions/:id/pin` отвечают той же wire-формой (snake_case), что GET/PUT.
export {
  createUserSettingsRoutes,
  docToWire,
  wireToDoc,
  userSettingsEventPublisher,
  userSettingsUpdatedPayload,
} from './server/routes/user-settings.js';
export type {
  UserSettingsRoutesAuth,
  UserSettingsRoutesDeps,
  UserSettingsRoutesOptions,
  UserSettingsRouteMessages,
  UserSettingsEventBusLike,
  UserSettingsWireDoc,
  UserSettingsWireParse,
  UserSettingsTreeSortMode,
} from './server/routes/user-settings.js';
export type { SessionRoutesAuth, SessionRoutesDeps, SessionRoutesOptions, SessionRouteMessages } from './server/routes/sessions.js';
// ADR-094: наблюдаемость — мини-реестр метрик Prometheus, `/metrics`, `/ready`,
// HTTP/процессные коллекторы. Доменные коллекторы подключаются отдельной задачей.
export {
  MetricsRegistry,
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  DEFAULT_HISTOGRAM_BUCKETS,
  DEFAULT_MAX_SERIES_PER_METRIC,
  SERIES_DROPPED_METRIC,
  renderMetrics,
  escapeHelp,
  escapeLabelValue,
  formatNumber,
  createHttpMetricsMiddleware,
  normalizeRouteTemplate,
  registerProcessMetrics,
  metricsTokenPath,
  writeMetricsToken,
  removeMetricsToken,
  MIN_METRICS_TOKEN_LENGTH,
  // PROP-145 (фаза 5c): токен `/metrics` — в vault (env > vault > файл).
  resolveMetricsTokenAsync,
  getMetricsTokenStatusAsync,
  materializeMetricsTokenFile,
  metricsTokenDescriptor,
  bootstrapMetricsToken,
} from './metrics/index.js';
// PROP-145 (фаза 5c): инстансные секреты «vault + материализация файла»
// (токен `/metrics`, токен плагинов, пароли прокси).
export {
  readInstanceSecret,
  inspectInstanceSecret,
  writeInstanceSecret,
  removeInstanceSecret,
  findInstanceSecretMeta,
  bootstrapInstanceSecret,
  INSTANCE_SECRET_SCOPE_REF,
  INSTANCE_SECRET_CREATED_BY,
  INSTANCE_SECRET_KIND,
} from './security/instance-secrets.js';
export type {
  InstanceSecretDescriptor,
  InstanceSecretValue,
  InstanceSecretStatus,
  InstanceSecretBootstrapResult,
} from './security/instance-secrets.js';
// PROP-145 (фаза 5c): bootstrap инстансных секретов при старте (файл-материализация
// → запись vault) — один шов для standalone-core и managed backend.
export { bootstrapInstanceSecrets, proxyPasswordProfileNames } from './security/instance-secrets-bootstrap.js';
export type {
  BootstrapInstanceSecretsOptions,
  BootstrapInstanceSecretsReport,
} from './security/instance-secrets-bootstrap.js';
export type {
  MetricLabels,
  MetricSnapshot,
  MetricSnapshotSeries,
  MetricType,
  MetricsRegistryOptions,
  HttpMetricsOptions,
  ProcessMetricsHandle,
  MetricsTokenSource,
  MetricsTokenStatus,
} from './metrics/index.js';
export { createMetricsRoutes } from './server/routes/metrics.js';
export type { MetricsRoutesOptions } from './server/routes/metrics.js';
export { createMetricsSettingsRoutes, resolveMetricsEnabled, parseMetricsEnvEnabled } from './server/routes/metrics-settings.js';
export type {
  MetricsSettingsDeps,
  MetricsSettingsOptions,
  MetricsSettingsMessages,
  MetricsSource,
  MetricsReadiness,
} from './server/routes/metrics-settings.js';
// ADR-133: runtime-тумблер автопроверки обновлений (`/api/v2/settings/updates`).
export { createUpdatesSettingsRoutes } from './server/routes/settings-updates.js';
export type {
  UpdatesSettingsDeps,
  UpdatesSettingsOptions,
  UpdatesSettingsMessages,
  UpdatesSettingsView,
} from './server/routes/settings-updates.js';
export {
  UPDATES_CHECK_ENV,
  parseUpdatesCheckEnv,
  resolveUpdatesCheck,
} from './storage/runtime-settings.js';
export type {
  UpdatesRuntimeSettings,
  UpdatesCheckSource,
  ResolvedUpdatesCheck,
} from './storage/runtime-settings.js';
// ADR-094: доменные коллекторы — проводка в `createStandaloneDeps`/`app.ts`
// (шина сессий, сессии/очередь, хранилище, decision-слой, гибрид, readiness).
export {
  attachBusMetrics,
  startSessionMetrics,
  startStorageMetrics,
  // ADR-094/PROP-047: метрики памяти (`synth_memory_*`).
  startMemoryMetrics,
  // ADR-107: телеметрия контекста памяти и recall.
  createMemoryTelemetry,
  normalizeMemoryContextBlock,
  normalizeMemoryContextStatus,
  normalizeMemoryRecallKind,
  normalizeMemoryRecallOutcome,
  registerDecisionMetrics,
  createSchedulerMetrics,
  createWebhookMetrics,
  createEventMetrics,
  // PROP-141 (Часть B): метрики таймеров (`synth_timer_*`).
  createTimerMetrics,
  createPipelineMetrics,
  // ADR-094/ADR-157: отказы приёма по бюджету (`synth_admission_rejected_total`).
  createAdmissionMetrics,
  normalizeAdmissionReason,
  ADMISSION_REJECTED_METRIC,
  // ADR-094/ADR-115: метрики вложений сообщений (`synth_attachment_*`).
  createAttachmentMetrics,
  setAttachmentMetricsHook,
  getAttachmentMetricsHook,
  normalizeAttachmentKind,
  normalizeAttachmentUploadOutcome,
  normalizeAttachmentDownloadOutcome,
  ATTACHMENT_UPLOAD_BYTES_BUCKETS,
  // ADR-106 Ф1: решения Authority-слоя (`synth_authority_decisions_total`).
  createAuthorityMetrics,
  normalizeAuthorityAction,
  normalizeAuthorityEffect,
  normalizeAuthoritySource,
  normalizePipelineRunStatus,
  normalizePipelineStepOutcome,
  normalizePipelineNodeKind,
  normalizePipelineGateKind,
  normalizePipelineTriggerSource,
  startEventJournalMetrics,
  attachHybridMetrics,
  setSynthReady,
  createLlmCallRecorder,
  normalizeRemoteOp,
  // ADR-094/ADR-077: метрики пула исполнителей (`synth_executor_*`).
  createExecutorMetricsCollector,
  normalizeExecutorOutcome,
  EXECUTOR_WAIT_BUCKETS,
  // PROP-136 (слайс 136a): метрики журнала исполнений команд.
  createCommandAuditMetrics,
  normalizeCommandAuditPhase,
  normalizeCommandAuditTool,
  // PROP-136b (слайс 136b-2a): метрики зеркального чекера команд.
  createCommandPolicyMetrics,
  normalizeCommandPolicyOutcome,
  normalizeCommandPolicyProvider,
  DATADIR_KINDS,
  SESSIONS_METRICS_INTERVAL_MS,
  STORAGE_RECORDS_INTERVAL_MS,
  STORAGE_BYTES_INTERVAL_MS,
  EVENT_JOURNAL_INTERVAL_MS,
  PIPELINE_RUN_DURATION_BUCKETS,
  PIPELINE_STEP_DURATION_BUCKETS,
  PIPELINE_WAIT_DURATION_BUCKETS,
} from './metrics/index.js';
export type {
  TurnOutcome,
  StorageMetricsSources,
  MemoryMetricsSources,
  // ADR-107: телеметрия памяти.
  MemoryTelemetryRecorder,
  MemoryContextBlockLabel,
  MemoryContextStatusLabel,
  MemoryRecallKindLabel,
  MemoryRecallOutcomeLabel,
  HybridMetricsHooks,
  RemoteRequestInfo,
  SchedulerJobInfo,
  SchedulerJobMetrics,
  WebhookDeliveryInfo,
  WebhookDeliveryMetrics,
  WebhookDeliveryOutcome,
  EventMetricsHooks,
  // ADR-094/ADR-115: хуки метрик вложений.
  AttachmentDownloadOutcome,
  AttachmentMetricKind,
  AttachmentMetricsHooks,
  AttachmentUploadOutcome,
  // ADR-106 Ф1: хуки метрик Authority-слоя.
  AuthorityMetricAction,
  AuthorityMetricEffect,
  AuthorityMetricSource,
  AuthorityMetricsHooks,
  PipelineGateMetricKind,
  PipelineMetricsHooks,
  PipelineNodeMetricKind,
  PipelineRunMetricStatus,
  PipelineStepMetricOutcome,
  PipelineTriggerMetricSource,
  LlmCallInfo,
  LlmCallOutcome,
  // PROP-136 (слайс 136a): sink метрик журнала исполнений команд.
  CommandAuditMetricPhase,
  CommandAuditMetricTool,
  CommandAuditMetrics,
} from './metrics/index.js';export { createHealthRoutes } from './server/routes/health.js';
export type { HealthRoutesOptions, ReadinessState } from './server/routes/health.js';
// ADR-118 §8: возможности инстанса (`GET /api/v2/meta`).
export { createMetaRoutes, instanceCapabilities } from './server/routes/meta.js';
export type { MetaRoutesDeps } from './server/routes/meta.js';
export { createStandaloneApp } from './server/app.js';
export type { StandaloneConfig } from './server/app.js';
// Node HTTP-адаптер: `IncomingMessage` → web `Request` (с сигналом отключения
// клиента) и прокачка тела ответа с отменой читателя. Один контракт на
// standalone (`createStandaloneHttpServer`) и managed backend
// (`packages/backend/src/app/listen.ts`) — иначе отмена стримов/подписок
// расходится между сборками (утечка `attached_clients` терминалов, SSE).
export { createStandaloneHttpServer, toWebRequest, pumpBody } from './server/app/http-server.js';
export type { StandaloneHttpServerOptions } from './server/app/http-server.js';
// F6 (аудит §6.1): allowlist публичных путей `/api/v2/*` — общий для core
// (standalone) и managed backend (ADR-017/ADR-018: общая логика HTTP — в core).
export { PUBLIC_API_V2_PATHS, isPublicApiV2Path } from './server/app/public-routes.js';
export type { PublicApiRoute } from './server/app/public-routes.js';
// Единый маппинг `SynthConfig` → опции `createStandaloneApp` (обе точки входа
// standalone: core-`main.ts` и публичный CLI `@itphx/synth`).
export { buildStandaloneOptions } from './server/app/standalone-options.js';
export type { StandaloneOptionsInput } from './server/app/standalone-options.js';
// ADR-090 (Ф5б-1): единый шов старт-активации плагинов (core `main.ts`,
// managed backend и публичный CLI `@itphx/synth`).
export { startupPlugins } from './server/app/plugin-startup.js';
export type { PluginStartupRuntime, StartupPluginsInput } from './server/app/plugin-startup.js';
export {
  serializeSession,
  // Сводка без истории — для событий `session.updated` (см. `serialize.ts`).
  SUMMARY_SERIALIZE_OPTS,
  // ADR-149: бюджет автовосстановления для сводок (boot-контур задаёт один раз).
  setSummaryRecoveryBudget,
  getSummaryRecoveryBudget,
  // DTO сессии: резолвер пары агента и fallback реестра (`agent_model`) — boot-контур.
  setAgentModelResolver, getAgentModelResolver, setSerializeAgentRegistry,
  serializeMessage,
  serializeProject,
  serializeProjectArchive,
  deserializeLogEntry,
  serializeProjectSummary,
} from './server/serialize.js';
// Общий контракт постраничной выдачи (ADR-118 §4) — переиспользуется в
// managed backend (каталог пользователей, PROP-133 §3.3).
export { parseBoundedInt, paginate } from './server/pagination.js';
export type { Page } from './server/pagination.js';

export {
  GatewayProvider,
  ObfuscationMapStore,
  stripSessionSecrets,
  AuditLogger,
  RateLimiter,
  runInputGuard,
  runOutputGuard,
  detectSecrets,
  maskSecret,
  DEFAULT_PATTERNS,
  SecretPatternStore,
  obfuscateSecrets,
  deobfuscateSecrets,
  restoreSecrets,
  PLACEHOLDER_PATTERN,
  readAuditLog,
  writePayloadLog,
  readPayloadLog,
  LlmFilterRegistry,
  LlmFilterRegistrationError,
  canVetoLlmFilter,
  defaultLlmFilterFailMode,
  LLM_FILTER_VETO_TRUST_LEVEL,
  // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
  SecretAutoCapture,
  autoCaptureScopeLabel,
  autoSecretName,
  isAutoCapturedSecret,
  resolveAutoCaptureScopeRef,
  secretFingerprint,
} from './engine/gateway/index.js';
export type {
  GatewayProviderOptions,
  InputGuardResult,
  InputGuardMeta,
  OutputGuardResult,
  AuditEventType,
  AuditEntry,
  AuditLogQuery,
  ObfuscateResult,
  SecretPattern,
  SecretDetectorPattern,
  LlmPayloadEntry,
  PayloadLogQuery,
  LlmFilterAuditEvent,
  LlmFilterRegistrationOptions,
  LlmFilterRegistryOptions,
  RegisteredLlmFilter,
  SecretAutoCaptureOptions,
} from './engine/gateway/index.js';

// Планировщик обращений к провайдерам (п.9): реестр загрузки «физических»
// моделей (`provider:model:num_ctx`), приоритеты, boot-throttle.
export {
  ProviderLoadRegistry,
  ProviderQueueCancelledError,
  providerLoadKey,
  createBootStartGate,
} from './engine/llm/concurrency.js';
export type {
  ProviderLoadKeyInput,
  ProviderLoadPriority,
  ProviderLoadRegistryOptions,
  ProviderLoadSnapshot,
  ProviderSlotLease,
  ProviderQueueToken,
  AcquireProviderSlotOptions,
  BootStartGate,
  BootStartGateOptions,
} from './engine/llm/concurrency.js';

export {
  RemoteBackendClient,
  discover,
  startDeviceFlow,
  pollDeviceToken,
  refreshAccessToken,
  loadCredentials,
  saveCredentials,
  clearCredentials,
  RemoteSession,
  RemoteError,
  RemoteEventBridge,
  // F-P6 (security-аудит): проверка remote-ref нужна backend-импорту сессии
  // (`parent_id` из тела): для удалённой ссылки доступ проверяет своя сторона.
  isRemoteRef,
} from './remote/index.js';
export type {
  Origin,
  RemoteAuthType,
  RemoteCredentials,
  RemoteErrorCode,
  RemoteUser,
  RemoteClientOptions,
  RemoteAuthStatus,
  RequestOptions,
  DeviceFlowDiscovery,
  DeviceFlowSession,
  DeviceTokenResult,
  RefreshTokenResult,
  RemoteSessionOptions,
  RemoteSessionAuthStatus,
  DeviceCodeInfo,
  RemoteConfig,
  RemoteEventBridgeOptions,
} from './remote/index.js';
export {
  TransferProgressRegistry,
  computeTransferPercent,
  emptyTransferProgress,
  transferProgressKey,
  TRANSFER_PROGRESS_TTL_MS,
} from './remote/index.js';
export type {
  TransferProgress,
  TransferPhase,
  TransferProgressPatch,
  TransferPercentInput,
  TransferProgressRegistryOptions,
} from './remote/index.js';

export {
  getProfilesPath,
  profileIdForUrl,
  loadProfiles,
  listProfiles,
  getLastProfile,
  findProfileByUrl,
  ensureProfile,
  removeProfile,
} from './profiles.js';
export type { ProfileMeta, ProfilesFile } from './profiles.js';
