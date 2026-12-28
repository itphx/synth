// `synthApi` — фасад/barrel API v2 (ADR-095).
// Методы разбиты по доменным модулям `lib/api/<домен>.ts`; публичный контракт
// (`synthApi.<method>` и экспортируемые типы) не изменился. Новый метод добавляется
// в доменный модуль, базовые `BASE_URL`/`fetchJSON` — в `lib/api/base.ts`.
import { fetchJSON } from './base'
import { healthApi } from './health'
import { projectsApi } from './projects'
import { sessionsApi } from './sessions'
import { messagesApi } from './messages'
import { metaApi } from './meta'
import { queueApi } from './queue'
import { filesApi } from './files'
import { workspaceApi } from './workspace'
import { gitApi } from './git'
import { sshKeysApi } from './ssh-keys'
import { agentsApi } from './agents'
import { providersApi } from './providers'
import { modelsApi } from './models'
import { modelGroupsApi } from './modelGroups'
import { contextApi } from './context'
import { debugApi } from './debug'
import { usersApi, getGroupsDirectory } from './users'
import { mcpApi } from './mcp'
import { securityApi } from './security'
import { settingsApi } from './settings'
import { skillsApi } from './skills'
import { snippetsApi } from './snippets'
import { scriptsApi } from './scripts'
import { commandsApi } from './commands'
import { skillBundlesApi } from './skill-bundles'
import { dictionariesApi } from './dictionaries'
import { eventsApi } from './events'
import { identitiesApi } from './identities'
import { decisionApi } from './decision'
import { schedulesApi } from './schedules'
import { serviceKeysApi } from './service-keys'
import { webhooksApi } from './webhooks'
import { oauthApi } from './oauth'
import { maintenanceApi } from './maintenance'
import { updatesApi } from './updates'
import { analyticsApi } from './analytics'
import { logsApi } from './logs'
import { egressApi } from './egress'
import { commandAuditApi } from './commandAudit'
import { proxyApi } from './proxy'
import { tlsApi } from './tls'
import { observabilityApi } from './observability'
import { attachmentsApi } from './settings-attachments'
import { agentsLimitsApi } from './agentsLimits'
import { requestLimitsApi } from './requestLimits'
// Лимиты и бюджеты расхода (`/settings/budgets`, `/settings/budgets/usage`).
import { budgetsApi } from './budgets'
// Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`) — runtime-настройка.
import { authSessionApi } from './authSession'
import { sshSettingsApi } from './settings-ssh'
import { hybridApi } from './hybrid'
import { instructionsApi } from './instructions'
import { packsApi } from './packs'
import { pipelinesApi } from './pipelines'
import { pipelineProjectApi } from './pipeline-project'
import { pluginsApi } from './plugins'
import { memoryApi } from './memory'
import { sessionMemoryApi } from './session-memory'
import { userSettingsApi } from './user-settings'
import { questionsApi } from './questions'
import { processesApi } from './processes'
import { backgroundSettingsApi } from './backgroundSettings'
import { recoverySettingsApi } from './settings-recovery'
import { securityAuditSettingsApi } from './securityAuditSettings'
import { permissionSettingsApi } from './permissionSettings'
import { worktreesApi } from './worktrees'
import { executionApi } from './execution'
import { terminalsApi } from './terminals'
import { terminalSettingsApi } from './terminalSettings'
import { timersApi } from './timers'
import { secretsApi } from './secrets'
import { searchApi } from './search'

export type { EntityOrigin } from './common'
export type {
  CreateProjectBody,
  UpdateProjectBody,
  ProjectData,
  ProjectListParams,
  ProjectListPage,
  ProjectStats,
  PublishProjectResult,
  PublishProgress,
  PublishProgressPhase,
  ProjectMcpResponse,
  ProjectExecutorState,
  ProjectExecutorUpdate,
  // PROP-133: состояние доступа к проекту (роли/видимость).
  ProjectAccessRole,
  ProjectAccessBody,
  ProjectVisibility,
} from './projects'
// PROP-054: точечные операции с планом, журналом и инвариантами проекта.
export type {
  ProjectPlanResponse,
  PlanItemPriority,
  PlanItemCreateBody,
  PlanItemPatchBody,
  PlanItemMoveBody,
  PlanColumnCreateBody,
  PlanColumnPatchBody,
  PlanColumnDeleteBody,
  PlanColumnsOrderBody,
  ProjectLogEntryDto,
  ProjectLogPage,
  ProjectLogListParams,
  ProjectLogEntryResponse,
  ProjectInvariantsResponse,
  ProjectInvariant,
} from './projects'
export type { SessionData, StickyNoteData, PromptInfoResponse } from './sessions'
export type { SessionWorktreeBinding } from './sessions'
// Контекст терминала в теле `POST /sessions/:id/prompt` (PROP-132, Ф4б).
export type { TerminalPromptContext } from './sessions'
// PROP-054: точечные операции с ToDo сессии.
export type {
  SessionTodosResponse,
  SessionTodoCreateBody,
  SessionTodoPatchBody,
  SessionTodoClearBody,
} from './sessions'
export type {
  BackgroundDetachFailure,
  BackgroundDetachItem,
  BackgroundDetachKind,
  BackgroundSessionResponse,
} from './sessions'
export type { MessageListResponse } from './messages'
export type { MessageDetailResponse } from './messages'
export type { MessagePageParams } from './messages'
export type {
  WorkspaceRootResponse,
  WorkspaceBrowseResponse,
  WorkspaceMkdirResult,
  WorkspacePolicyInfo,
} from './workspace'
export type { GitRepoConfigData } from './git'
export type { SSHKeyMetaData, SSHKeyCreateBody, SSHKeyUpdateBody, SSHKeyUsage } from './ssh-keys'
export type { AgentMode, AgentInfo, AgentSavePayload, AgentsListResponse } from './agents'
export type { ProviderInfo, ProviderFetchIconResult, ProviderGroupInfo } from './providers'
// Статус локального раннера (`GET /providers/:name/status`): загруженные
// модели, счётчик и два «не-ошибочных» состояния — `unknown`/`unsupported`.
export type { RunningModel, ProviderStatus } from './providers'
// Проверка провайдера (`POST /providers/:name/test`): причина отказа машинным
// кодом (`reason`) и очищенное от секретов сообщение приходят и на `502`.
// Удаление провайдера — сводка каскада (`removed_models`/`cleared_defaults`).
export type {
  ProviderProbeReason,
  ProviderProbeError,
  ProviderTestResult,
  ProviderDeleteResult,
} from './providers'
export type {
  ModelInfo,
  ModelGroup,
  ModelsPage,
  ModelsQuery,
  ModelGroupsPage,
  // `409 MODEL_IN_USE` → `details.refs` (кто ссылается на модель).
  ModelInUseRef,
  // Частичное обновление модели (`PATCH /models/:id`).
  ModelUpdatePatch,
  // Машинный вид ошибок синхронизации каталога (`POST /models/fetch`).
  ModelFetchErrorDetail,
  // ACL модели (кому доступна): DTO, черновик формы и сводка.
  ModelAccess,
  ModelAccessRole,
  ModelAccessDraft,
  ModelAccessSummary,
  // Массовое обновление каталога (`POST /models/bulk`).
  BulkModelUpdateResult,
  BulkModelUpdateSkip,
} from './models'
export {
  MODELS_PAGE_LIMIT,
  MAX_BULK_MODELS,
  MODEL_ACCESS_ROLES,
  mergeModelGroups,
  groupModelsByProvider,
  emptyModelAccessDraft,
  isModelAccessActive,
  modelAccessBody,
  modelAccessDraftOf,
  modelAccessKey,
  modelAccessSummaryOf,
} from './models'
// ADR-156: балансиры моделей (`/model-groups`) — реестр, резолв и CRUD.
// `ModelGroupDoc` — группа-балансир; имя отличается от `ModelGroup` каталога
// (`./models`), которая группирует модели по провайдеру.
export type {
  ModelGroupDoc,
  ModelGroupStrategy,
  ModelGroupVariant,
  ModelGroupsListPage,
  ModelGroupsQuery,
  ModelGroupInput,
  ModelGroupResolution,
  ModelGroupResolutionOutcome,
  ModelGroupRejection,
  ModelGroupRejectionCode,
  ModelGroupDraft,
  ModelGroupVariantDraft,
  ModelGroupDraftErrors,
} from './modelGroups'
export {
  emptyModelGroupDraft,
  emptyVariantDraft,
  modelGroupDraftOf,
  modelGroupInputOf,
  modelGroupTitle,
  normalizeModelGroupResolution,
  validateModelGroupDraft,
} from './modelGroups'
export type { ContextFileEntry } from './context'
export type { DebugConfigData } from './debug'
export type { UserInfo, UsersListResponse } from './users'
// PROP-133 §3.3: каталог пользователей для выбора участников проекта.
export type { DirectoryUser, UsersDirectoryPage, UsersDirectoryParams } from './users'
// ADR-140 Ф2: каталог групп инстанса — для грантов доступа по группам.
export type { GroupEntry, GroupsDirectoryPage, GroupsDirectoryParams } from './users'
export type {
  SessionMcpEffectiveResponse,
  McpProbedTool,
  McpModeAvailability,
  McpServerToolsSettings,
  McpSettingsPayload,
  McpRegistryAddInput,
  McpRegistryUpdateInput,
} from './mcp'
export type {
  SkillsListResponse,
  SkillFilesResponse,
  SkillFileResponse,
  EffectiveSkillEntry,
  SessionSkillsResponse,
  ProjectSkillsResponse,
  SkillsSettingsResponse,
  SkillsTrustedProjectDirsSource,
} from './skills'
export type { CommandsListResponse } from './commands'
// ADR-126 §4: сниппеты `#name` — уровни instance/project/user, раскрытие
// `#`-токенов в сообщении.
export type {
  Snippet,
  SnippetScope,
  SnippetDiagnostic,
  SnippetsListResponse,
  SnippetExpandResponse,
  SnippetListParams,
} from './snippets'
// ADR-126 §5: скрипты проекта (`!`-запуск) — реестр и запуск в контуре сессии.
export type {
  ScriptDiagnostic,
  ScriptRunResponse,
  ScriptSummary,
  SessionScriptsResponse,
  ListSessionScriptsOptions,
} from './scripts'
export type { SkillBundlesResponse } from './skill-bundles'
export type {
  LlmGatewaySettings,
  SecretPattern,
  SecuritySettings,
  SecuritySettingsPatch,
  SecuritySettingsView,
  SecuritySettingsResponse,
  PromptInjectionConfig,
  PromptInjectionSettings,
  PromptInjectionField,
  PromptInjectionMode,
  PromptInjectionSource,
  ProtectedPathsPolicy,
  ProtectedPathsRaw,
  SessionSecretsResponse,
} from './security'
export type { DefaultModelPair, DefaultModelInfo, ToolsModeInfo, ToolsModeSettings } from './settings'
export type { DictionaryEntry, DictionaryDetail } from './dictionaries'
export type {
  LogsResponse,
  AuditEntry,
  AuditListResponse,
  LlmPayloadEntry,
  LlmPayloadListResponse,
} from './logs'
export type {
  EgressCheckScope,
  EgressCheckResult,
  EgressPolicyInfo,
  AnyEgressPolicy,
  ConfiguredEgressPolicy,
  SecurityAuditListResponse,
  EgressLogListResponse,
} from './egress'
// PROP-136 (слайс 136a): журнал исполнений команд shell.
export type {
  CommandAuditDecision,
  CommandAuditEntry,
  CommandAuditQuery,
  CommandAuditListResponse,
  CommandAuditPruneResponse,
} from './commandAudit'
export type {
  ProxyAuthConfig,
  ProxyTlsConfig,
  ProxyProfileInput,
  ProxyRuleInput,
  ProxyConfigInput,
  ProxySettingsResponse,
  ProxySaveResponse,
  ProxyResetResponse,
  ProxyTlsMutationResponse,
  ProxyPasswordStatus,
  ProxyProfileStatus,
  ProxyStatusInfo,
  ProxyCheckResult,
  ProxyRouteInfo,
  ProxyRouteTestResult,
  ProxyMode,
  ProxyStatusRule,
  ProxySource,
} from './proxy'
export type {
  TlsSource,
  TlsStatus,
  TlsStatusCa,
  TlsStatusClient,
  TlsStatusMapping,
  TlsStatusParams,
  TlsGetResponse,
  TlsMutationResponse,
  TlsMappingMutationResponse,
  TlsUpdateInput,
  TlsMappingInput,
  TlsMappingUpdateInput,
  TlsValidateInput,
  TlsValidateResult,
} from './tls'
export type {
  MetricsSource,
  MetricsTokenSource,
  MetricsStorageState,
  MetricsStorageBackend,
  MetricsTokenStatus,
  MetricsEndpoints,
  MetricsTokenResponse,
  MetricsSettingsInfo,
  MetricsStatus,
} from './observability'
export type {
  AttachmentsSource,
  AttachmentsModalities,
  AttachmentsSettings,
  AttachmentsRuntimeSettings,
  AttachmentsSettingsInfo,
  AttachmentCompressionImageSettings,
  AttachmentCompressionVideoSettings,
  AttachmentCompressionAudioSettings,
  AttachmentsCompressionSettings,
  AttachmentsThumbnailSettings,
  CompressionRuntimePatch,
  ThumbnailRuntimePatch,
  ModalityFamily,
  ModalityModelRef,
  ModalityModels,
  ModalityModelsPatch,
} from './settings-attachments'
// ADR-115: канонический порядок семейств вложений (ключи `modalityModels`).
export { MODALITY_FAMILIES } from './settings-attachments'
export type {
  CreateEventBindingKeyInput,
  UpdateEventBindingKeyPatch,
  EventsSettings,
  EventsSettingsResponse,
  EventJournalEntry,
} from './events'
export type {
  DecisionSettings,
  DecisionSettingsResponse,
  DecisionAttemptStatus,
  DecisionModelMetrics,
  DecisionMetrics,
} from './decision'
export type {
  AnalyticsQuery,
  AnalyticsExportQuery,
  AnalyticsExportFile,
  AnalyticsDimension,
  AnalyticsExportFormat,
  AnalyticsReport,
  AnalyticsReportKind,
  AnalyticsSummary,
} from './analytics'
export type { HybridStatus } from './hybrid'
export type {
  OAuthFlowKind,
  OAuthFlowResponse,
  OAuthAuthorizationStart,
  OAuthFlowCompleted,
  OAuthFlowPending,
  OAuthCredentialCreateInput,
  OAuthCredentialBindResult,
  OAuthCredentialRevokeResult,
} from './oauth'
export type {
  MaintenanceStatus,
  MaintenanceBackupInfo,
  MaintenanceMigration,
  MaintenanceAuditEntry,
  ListAuditOptions,
  MigrationPlan,
  DoctorStatus,
  DoctorCheck,
  DoctorResult,
  PendingRestoreRequest,
  RestoreArchiveManifest,
  RestoreValidation,
  CreateBackupOptions,
  RestartMode,
  RestartStatus,
  RestartResponse,
} from './maintenance'
export type { AgentsLimitsSettings, AgentsLimitsSource } from './agentsLimits'
export type { RequestLimitsSettings, RequestLimitsSource } from './requestLimits'
export type {
  BudgetCostLimit,
  BudgetExceeded,
  BudgetMode,
  BudgetPeriod,
  BudgetRule,
  Budgets,
  BudgetsSettings,
  BudgetsSource,
  BudgetUsage,
  BudgetUsageEntry,
  BudgetUsageParams,
} from './budgets'
export type { AuthSessionSettings, AuthSessionSource } from './authSession'
export type { SshSettings, SshMode, SshModeSource } from './settings-ssh'
export type {
  InstructionFileStatus,
  InstructionSourceKind,
  InstructionScanInfo,
  InstructionFileInfo,
  InstructionDiagnostic,
  InstructionsInfo,
} from './instructions'
export type { McpServerConfig } from '@itphx/synth-shared'
export type { ToolsPolicy, ToolsMode } from '@itphx/synth-shared/types'
// ADR-071 §2.3: `ToolsPolicy` — общий контракт `@itphx/synth-shared/types`
// (импортирован и реэкспортирован выше).
export type { FileEntry, DirectoryListResult, FileReadResult } from '@itphx/synth-shared'
export type { RawFileProbe } from './files'
export type {
  PackInstallationStatus,
  PackProvides,
  PackAuthoritySummaryRole,
  PackAuthoritySummaryAction,
  PackAuthoritySummaryTarget,
  PackAuthoritySummaryAgent,
  PackAuthoritySummary,
  PackInstallation,
  PacksListResponse,
  PackApprovalResult,
  PackSecretPending,
  PackSecretBinding,
  // PROP-165 §3: UI-панели аддона (вкладки `addon-panel`).
  PackUiPanel,
  PackUiProvides,
  PackUiPanelScope,
} from './packs'
export type {
  PipelineInstanceStatus,
  PipelineStepStatus,
  PipelineStep,
  PipelineDefinition,
  PipelineStepState,
  PipelineTrigger,
  PipelineInstance,
  PipelineInstanceFilter,
  PipelinesListResponse,
  PipelineInstancesListResponse,
} from './pipelines'
// ADR-101 §5.35: пайплайны проекта, прогоны и шаблоны инстанса (Э7).
export type {
  PipelineProvenance,
  ProjectPipeline,
  PipelineVersion,
  ProjectPipelineDetail,
  ProjectPipelinesParams,
  ProjectPipelinesPage,
  PipelineRunRecord,
  PipelineRunEvent,
  PipelineRunDetail,
  PipelineRunsPage,
  PipelineTemplate,
  PipelineSpecBody,
  PipelineSpecInput,
  PipelineRunStartBody,
  PipelineRunResumeBody,
  PipelineTemplateInstantiateBody,
  PipelineRunsFilter,
} from './pipeline-project'
export type {
  PipelineSpec,
  PipelineNode,
  PipelineExit,
  PipelineMode,
  PipelineRunStatus,
} from '@itphx/synth-shared/types'
// ADR-090: слой плагинов (жизненный цикл и runtime-политика).
export type {
  PluginTrustLevel,
  PluginScanVerdict,
  PluginExecutionMode,
  PluginServerPolicyStatus,
  PluginInstallSourceKind,
  PluginRuntimeEntry,
  PluginsListResponse,
  PluginDetailResponse,
  PluginAuditAction,
  PluginAuditOutcome,
  PluginAuditEntry,
  PluginAuditListResponse,
  PluginAuditListOptions,
  PluginActivationSummary,
  PluginActivationResponse,
  PluginInstallInput,
  PluginInstallResult,
  PluginUpdateInput,
  PluginUpdateResult,
  PluginOutdatedItem,
  PluginsOutdatedResponse,
  PluginRollbackResult,
  PluginsPolicyValues,
  PluginsSettingsInfo,
  PluginsPolicyPatch,
  PluginSettingsResponse,
  PluginSettingsUpdateInput,
} from './plugins'
// ADR-107 / PROP-047: портал памяти — состояние, факты, индексы + операции с индексами.
export {
  MEMORY_FACTS_DEFAULT_LIMIT,
  MEMORY_CONSOLIDATION_THRESHOLD_MIN,
  MEMORY_CONSOLIDATION_THRESHOLD_MAX,
  MEMORY_CONSOLIDATION_THRESHOLD_DEFAULT,
  MEMORY_GRAPH_DEPTH_MIN,
  MEMORY_GRAPH_DEPTH_MAX,
  MEMORY_GRAPH_DEPTH_DEFAULT,
  MEMORY_GRAPH_LIMIT_MIN,
  MEMORY_GRAPH_LIMIT_MAX,
} from './memory'
export type {
  MemoryReadiness,
  MemoryProviderMode,
  MemoryFactStatus,
  MemoryFactStatusFilter,
  MemoryFactAudience,
  MemoryFactScope,
  MemoryIndexState,
  MemoryIndexScope,
  MemoryIndexSourceKind,
  MemoryFactProvenance,
  MemoryFact,
  MemoryIndex,
  MemoryIndexFingerprint,
  MemoryIndexSource,
  MemoryStatus,
  MemoryFactList,
  MemoryIndexList,
  MemoryFactListParams,
  MemoryIndexListParams,
  MemoryProviderInfo,
  MemoryProvidersResponse,
  MemoryProviderStats,
  MemoryProviderStatsFacts,
  MemoryProviderStatsIndexes,
  ClearProviderDataInput,
  MemoryProviderDataClearResult,
  MemoryFactPatch,
  CreateMemoryIndexInput,
  MemoryConsolidationCluster,
  MemoryConsolidationReport,
  ConsolidateMemoryInput,
  MemoryGraphNodeKind,
  MemoryGraphNode,
  MemoryGraphEdge,
  MemoryGraphStats,
  MemoryGraph,
  MemoryGraphParams,
} from './memory'
// ADR-107 / PROP-047: память в контексте сессии (последний ход, скоуп, индексы).
export type {
  SessionMemoryBlockStatus,
  SessionMemoryReadiness,
  SessionMemoryBlock,
  SessionMemoryLastContext,
  SessionMemoryIndexState,
  SessionMemoryIndexScope,
  SessionMemoryIndexItem,
  SessionMemoryIndexes,
  SessionProjectMemory,
  SessionMemoryResponse,
} from './session-memory'
// Этап 1 roadmap 0.13 (блок 3): вопросы пользователю (`ask_user`).
export type {
  QuestionListOptions,
  QuestionListResponse,
  QuestionResponse,
} from './questions'
// PROP-096/097: единый реестр фоновых прогонов (процессы и саб-агенты).
export type {
  BackgroundRunKind,
  BackgroundRunRecord,
  BackgroundRunStatus,
  BlockingRun,
  BlockingStopResponse,
  ProcessesListOptions,
  ProcessesListResponse,
  ProcessesWithBlockingResponse,
  ProcessLogStream,
  ProcessLogsOptions,
  ProcessLogsResponse,
  ProcessResponse,
  ProcessStopResponse,
} from './processes'
// Runtime-настройки фоновой работы (`/api/v2/settings/background`).
export type {
  BackgroundSettings,
  BackgroundSettingsField,
  BackgroundSettingsPatch,
  BackgroundSettingsSource,
  BackgroundSettingsValues,
} from './backgroundSettings'
// ADR-149: автовосстановление после рестарта (`/api/v2/settings/recovery`).
export type {
  RecoveryCrashLoop,
  RecoverySettings,
  RecoverySettingsField,
  RecoverySettingsPatch,
  RecoverySettingsSource,
  RecoverySettingsValues,
} from './settings-recovery'
// Журнал решений по правам (`/api/v2/settings/audit`).
export type {
  SecurityAuditSettings,
  SecurityAuditSettingsField,
  SecurityAuditSettingsPatch,
  SecurityAuditSettingsSource,
  SecurityAuditPermissionSettings,
  SecurityAuditPermissionPatch,
  SecurityAuditMode,
} from './securityAuditSettings'
// Правила подтверждений по умолчанию (`/api/v2/settings/permissions`).
export type {
  PermissionAction,
  PermissionRule,
  PermissionRulesSource,
  PermissionSettingsPatch,
  PermissionSettingsView,
} from './permissionSettings'
// ADR-114: инвентарь git-worktree проекта (per-session рабочий каталог).
export type {
  WorktreeRecord,
  WorktreeStrategy,
  WorktreeSummary,
  WorktreeUpdateAction,
  WorktreeCreateInput,
  WorktreeSetupResult,
  WorktreeCreateResult,
  WorktreePruneResult,
  WorktreeListResponse,
} from './worktrees'
// PROP-135: профили и пулы исполнения (admin-API, read-only DTO без секретов).
export type {
  ExecutionProviderKind,
  ExecutionPooling,
  ExecutionPoolState,
  ExecutionProfilesDto,
  ExecutionPoolInfo,
  ExecutionPoolsDto,
  ExecutionProfileClass,
  ExecutionProfileInfo,
  ExecutionProfileMcpServer,
  ExecutionProfileOrigin,
  ExecutionProfileResourceList,
  ExecutionProfileResources,
  ExecutionProfileToleration,
  ExecutionTolerationEffect,
  ExecutionTolerationOperator,
  ExecutionRuntimeProfile,
  ExecutionRuntimeSettings,
  ExecutionSettingsDto,
  ExecutionImagesWarmDto,
  ExecutionImageWarmResult,
} from './execution'
// PROP-132: терминалы (интерактивная shell-сессия, вкладка центральной области).
export type {
  TerminalStatus,
  TerminalDto,
  TerminalListOptions,
  TerminalListPage,
  CreateTerminalInput,
  TerminalPatch,
  TerminalOutputSnapshot,
  TerminalForeground,
} from './terminals'
// PROP-132: runtime-настройки терминалов (`/api/v2/settings/terminal`).
export type {
  TerminalSettings,
  TerminalSettingsDefaults,
  TerminalSettingsField,
  TerminalSettingsSource,
  TerminalSettingsPatch,
} from './terminalSettings'
// PROP-141: таймеры и будильники (отложенный возврат к работе).
export type {
  Timer,
  TimerFiring,
  TimerKind,
  TimerRepeat,
  TimerStatus,
  TimersListOptions,
  TimersListResponse,
  TimerFiringsListResponse,
  TimerCreateInput,
  TimerPatchInput,
} from './timers'
// PROP-145: единый слой секретов (vault) — метаданные наружу, значение write-only.
export type {
  SecretsPage,
  SecretsListParams,
  SecretCreateInput,
  SecretPatchInput,
  SecretErrorCode,
  VaultSecretRef,
  VaultSecretsStatus,
  RotateMasterKeyResult,
} from './secrets'
// PROP-145: метаданные записи секрета — общая модель shared (значения нет).
export type { VaultSecretMeta, VaultSecretKind, VaultSecretScopeRef } from '@itphx/synth-shared'

export const synthApi = {
  fetchJSON,
  ...healthApi,
  ...projectsApi,
  ...sessionsApi,
  ...messagesApi,
  ...metaApi,
  ...queueApi,
  ...filesApi,
  ...workspaceApi,
  ...gitApi,
  ...sshKeysApi,
  ...agentsApi,
  ...providersApi,
  ...modelsApi,
  // ADR-156: балансиры — имена с префиксом домена (`getModelGroups`/`getModels`
  // в барреле заняты каталогом моделей).
  ...modelGroupsApi,
  ...contextApi,
  ...debugApi,
  ...usersApi,
  // ADR-140 Ф2: каталог групп (`GET /api/v2/users/groups`) — отдельная
  // функция домена, в баррель попадает под своим именем (короткое `getGroups`
  // занято плагинами).
  getGroupsDirectory,
  ...mcpApi,
  ...securityApi,
  ...settingsApi,
  ...skillsApi,
  ...snippetsApi,
  // ADR-126 §5: скрипты проекта (`!`-запуск) — имена с префиксом домена,
  // чтобы не переопределить короткие `list`/`run` соседних доменов.
  ...scriptsApi,
  ...commandsApi,
  ...skillBundlesApi,
  ...dictionariesApi,
  ...eventsApi,
  ...identitiesApi,
  ...decisionApi,
  ...schedulesApi,
  ...serviceKeysApi,
  ...webhooksApi,
  ...oauthApi,
  ...maintenanceApi,
  ...updatesApi,
  ...agentsLimitsApi,
  // Лимит тяжёлых операций с сессиями: имена домена уникальны (`getRequestLimits` и т.д.).
  ...requestLimitsApi,
  // Лимиты и бюджеты: имена домена уникальны (`getBudgets`/`saveBudgets`/
  // `resetBudgets`/`getBudgetUsage`) — префикс домена вместо коротких `get`.
  ...budgetsApi,
  // Время жизни cookie-сессии: имена домена уникальны (`getAuthSession` и т.д.).
  ...authSessionApi,
  ...sshSettingsApi,
  ...analyticsApi,
  ...logsApi,
  ...egressApi,
  ...commandAuditApi,
  ...proxyApi,
  ...tlsApi,
  ...observabilityApi,
  // ADR-115: runtime-настройки вложений — имена с префиксом домена, чтобы не
  // переопределить короткие `get`/`update`/`reset` соседних доменов.
  ...attachmentsApi,
  ...hybridApi,
  ...instructionsApi,
  ...packsApi,
  ...pipelinesApi,
  ...pipelineProjectApi,
  ...pluginsApi,
  ...memoryApi,
  ...sessionMemoryApi,
  ...questionsApi,
  // ADR-114: worktree — имена домена уникальны (`list`/`get` уже заняты).
  ...worktreesApi,
  // PROP-135: профили/пулы исполнения — имена с префиксом домена.
  ...executionApi,
  // PROP-096/097: реестр фоновых прогонов. Короткие имена домена (`list`,
  // `get`) в barrel уже заняты (вопросы, метрики) — домен раскладывается
  // под своими префиксами, чтобы не переопределить чужие методы.
  ...{
    listProcesses: processesApi.list,
    // ADR-111 §detach: реестр + блокирующие прогоны и live-лог/остановка
    // блокирующего прогона — имена с префиксом домена.
    listProcessesWithBlocking: processesApi.listWithBlocking,
    stopBlockingRun: processesApi.stopBlocking,
    getBlockingLogs: processesApi.blockingLogs,
    getProcess: processesApi.get,
    getProcessLogs: processesApi.logs,
    stopProcess: processesApi.stop,
    removeProcess: processesApi.remove,
  },
  // Настройки фоновой работы — имена с префиксом домена (`get`/`update`/`reset`
  // в barrel заняты соседними доменами).
  ...backgroundSettingsApi,
  // ADR-149: настройки автовосстановления после рестарта — имена с префиксом
  // домена (`get`/`update`/`reset` в barrel заняты соседними доменами).
  ...recoverySettingsApi,
  // Журнал решений по правам (`/settings/audit`) — имена с префиксом домена.
  ...securityAuditSettingsApi,
  // Правила подтверждений по умолчанию (`/settings/permissions`) — имена
  // с префиксом домена (`get`/`save`/`reset` в barrel заняты соседями).
  ...permissionSettingsApi,
  // PROP-132: терминалы — имена с префиксом домена (`list`/`get`/`close`
  // в barrel уже заняты соседними доменами).
  ...{
    listTerminals: terminalsApi.list,
    getTerminal: terminalsApi.get,
    createTerminal: terminalsApi.create,
    sendTerminalInput: terminalsApi.input,
    resizeTerminal: terminalsApi.resize,
    updateTerminal: terminalsApi.update,
    closeTerminal: terminalsApi.close,
    getTerminalOutput: terminalsApi.outputSince,
    getTerminalForeground: terminalsApi.getForeground,
    restartTerminal: terminalsApi.restart,
  },
  // PROP-132: runtime-настройки терминалов.
  ...{
    getTerminalSettings: terminalSettingsApi.getTerminalSettings,
    updateTerminalSettings: terminalSettingsApi.updateTerminalSettings,
    resetTerminalSettings: terminalSettingsApi.resetTerminalSettings,
  },
  // PROP-141: таймеры и будильники — имена с префиксом домена (`list`/`create`
  // в barrel уже заняты соседними доменами).
  ...{
    listTimers: timersApi.list,
    createTimer: timersApi.create,
    patchTimer: timersApi.patch,
    stopTimer: timersApi.stop,
    pauseTimer: timersApi.pause,
    resumeTimer: timersApi.resume,
    removeTimer: timersApi.remove,
    getTimerFirings: timersApi.firings,
  },
  // PROP-145: секреты vault — имена с префиксом домена (`list`/`get`/`create`
  // в barrel заняты соседними доменами).
  ...secretsApi,
  // PROP-154 (Ф2): per-user настройки UI (закреплённые сессии/избранные
  // проекты/режим сортировки дерева) — имена с префиксом домена.
  ...userSettingsApi,
  // Серверный полнотекстовый поиск: имена домена уникальны
  // (`searchSessionMessages`/`searchGlobal`).
  ...searchApi,
}
