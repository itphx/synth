/**
 * ADR-095 (шаг O8b): сборщики зависимостей швов — вложения, медиа и контекст тула.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела сборщиков
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции
 * `buildXxxDeps(source, …)`. Методы фасада остались тонкими делегатами с теми же
 * сигнатурами, поэтому публичная поверхность класса не меняется.
 *
 * Здесь: `OrchestratorDepsSource` (общий снимок) и медиа-конвейер вложений
 * (derive/compress/video-audio/aux/media-prepare). Фазы хода и сборка
 * `ToolContext` — `./deps-wiring-turn.js`.
 */


import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import type { BudgetGate } from '../../budgets/types.js';
import { DebugCollector } from '../../debug.js';
import type { EventBus } from '../../events/bus.js';
import type { ExecutionPort } from '../../execution/ports/index.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import type { ExecutionRouter } from '../../execution/router.js';
import { GitService } from '../../git/git-service.js';
import { warning } from '../../logger.js';;
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { ModelAccessHolder, ModelAccessPrincipal, ModelPairRef } from '../../models/model-access.js';
import type { ModelGroupAttemptsTracker, ModelGroupPairKey, ModelGroupResolution } from '../../models/model-groups.js';
import { ProviderFactory, resolveProviderCompatibility } from '../../providers/base.js';
import type { BaseProvider, CachePolicy, CancellationToken, LLMAttachment, LLMMessage, SystemPromptPayload } from '../../providers/base.js';
import { computeUsageCost } from '../../providers/usage.js';
import type { UsageCostBreakdown } from '../../providers/usage.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { VaultSecretRefSources } from '../../security/vault-refs-collect.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { SessionMoveService } from '../../sessions/move-service.js';
import type { RecoveryBudgetConfig } from '../../sessions/recovery.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { BlobStore } from '../../storage/ports/blob-store.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { PendingApprovalRecord, PendingApprovalRepository } from '../../storage/ports/pending-approval-repository.js';
import type { SecretPatternRepository } from '../../storage/ports/secret-pattern-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type { TimerRepository } from '../../storage/ports/timer-repository.js';
import type { LiveInstructionsLimits } from '../../storage/runtime-settings.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { AgentRegistry } from '../agents/registry.js';
import { AttachmentCompressor, resolveCompressTarget } from '../attachments/compress.js';
import type { AttachmentCompressTarget } from '../attachments/compress.js';
import { deriveModalityText, deriveVideoAudioText } from '../attachments/derive.js';
import type { DeriveDeps } from '../attachments/derive.js';
import type { DroppedAttachmentRef, HydrateDeps, HydrateOptions } from '../attachments/hydrate.js';
import { materializeAttachment } from '../attachments/materialize.js';
import type { MediaPrepareTarget, PrepareRequestOptions } from '../attachments/prepare.js';
import { AttachmentService } from '../attachments/service.js';
import { stripMetadata } from '../attachments/strip-metadata.js';
import type { AuthorityGateHook, AuthorityShadowHook } from '../authority/hook.js';
import { ActiveRunRegistry } from '../background/active-runs.js';
import type { BackgroundRunService } from '../background/service.js';
import { SystemPromptComposer } from '../context/composer.js';
import type { ComposerContext, ComposerInstructions, ComposerMcpServer, ComposerToolsCatalog } from '../context/composer.js';
import type { ProjectInstructionsResolver } from '../context/instructions.js';
import type { ExecutionEnvironmentKind } from '../context/environment.js';
import { LazyInstructionsLoader } from '../context/lazy-instructions.js';
import type { InstructionsUsageRegistry } from '../context/instructions-usage.js';
import { ContextOptimizer } from '../context/optimizer.js';
import type { UnavailableTool } from '../context/state-messages.js';
import type { RequestSessionService } from '../events/request-session.js';
import { AuditLogger, LlmFilterRegistry, ObfuscationMapStore, RateLimiter, SecretAutoCapture, SecretValuesCache } from '../gateway/index.js';;
import type { HookBus } from '../hooks/hook-bus.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import type { DoomLoopMode } from '../llm-error.js';
import type { ProviderLoadRegistry } from '../llm/concurrency.js';
import type { McpManager } from '../mcp/manager.js';
import type { MemoryProviderRegistry } from '../memory/providers.js';
import type { McpScopeDecision } from '../mcp/scope.js';
import { createMediaRunner } from '../media/runner.js';
import type { LocalCommandDescriptor } from './commands.js';
import type { LlmFailureContext } from './errors.js';
import type { OrchestratorOptions } from './options.js';
import type { AssistantMessageStatus, AssistantMessageStep, ExistingMessageRef } from './persistence.js';
import type { ProcessCommandArgs } from './phases/process-early.js';
import type { MemoryContextEntry, RepairTurnProvider } from './phases/process-setup.js';

import type { ProviderOverrides, RouteProviderOptions, RouteProviderResult } from './routing.js';
import { StreamMessageDraft } from './stream-persistence.js';
import type { RepairOpenCallsResult } from './turn-repair-replay.js';
import type { InstructionsTurnMemoEntry, ModelPricing, PermissionGrantTrigger, ProcessMessageResult, RepairOpenCallsTurnInput, ResolvedProjectInstructions, ToolContextInput } from './types.js';
import { PermissionApprovalManager } from '../permission/approval.js';
import type { PermissionAuditSink } from '../permission/permission-audit.js';
import type { ProcessService } from '../processes/service.js';
import type { QuestionService } from '../question/service.js';
import type { ReasoningBlockLike } from '../reasoning-blocks.js';
import { toCoreProviderConfig } from '../router/index.js';
import { MicroPipeline } from '../router/micro/index.js';
import { ModelRouter } from '../router/router.js';
import type { ScriptService } from '../scripts/service.js';
import type { CommandPolicyInput, CommandPolicyProvider } from '../security/command-policy.js';
import type { InjectionPolicy } from '../security/prompt-injection.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { ComposerSkillsCatalog } from '../skills/catalog.js';
import type { SkillRuntime, SkillScopeOptions } from '../skills/types.js';
import type { SteerRequeueResult } from '../steering/apply.js';
import type { TerminalService } from '../terminal/service.js';
import type { TimerService } from '../timers/service.js';
import type { AutomationRuntime } from '../tools/automation-runtime.js';
import type { DiagnosticsDeps } from '../tools/instance-diagnostics.js';
import type { MaintenanceToolsDeps } from '../tools/instance-maintenance.js';
import type { SessionControlDeps } from '../tools/instance-sessions.js';
import type { ToolRegistry } from '../tools/registry.js';
import { isFfmpegAvailable } from '../tools/runtime-deps.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import type { AuxUsageInput } from '../usage-accounting.js';
import type { WorktreeService } from '../worktree/service.js';
import { MessageRole, attachmentsConfigSchema, makeMediaPart, nativeAudioFormatForMime } from '@itphx/synth-shared';
import type { AutoTitleConfig } from '@itphx/synth-shared/config';
import type { AgentDefinition, AttachmentFamily, AttachmentModality, AttachmentsConfig, AuthorityPrincipal, CommandAuditEntry, CommandRuntime, ContextWindowPolicy, DecisionConfig, LLMGatewayConfig, McpNetworkPolicy, McpServerEffective, MediaPartData, Message, ModelCompatibility, ModelConfig, Part, PermissionConfig, PermissionDecision, PermissionPreview, PlanMode, ProfileStore, Project, PromptMeta, ReasoningLevel, RouterConfig, SecurityConfig, Session, SessionMode, SessionWorktree, ProviderConfig as SharedProviderConfig, SkillsDisabledRequest, SshMode, TokenUsage, ToolContext, ToolsDisabledConfig, ToolsMode, ToolsPolicy, WorkspaceOutsideRootPolicy } from '@itphx/synth-shared';

/**
 * Снимок полей фасада `ChatOrchestrator`, из которого собираются
 * зависимости швов (ADR-095 шаг O8b).
 *
 * Поля — значения на момент вызова сборщика (снимок делается в фасаде,
 * `_depsSource()`); методы — привязанные к фасаду функции (`bind`), поэтому
 * вызов идёт с тем же `this`, что и раньше. Состав — ровно то, что читают
 * сборщики: ни одного лишнего поля «на будущее».
 */
export interface OrchestratorDepsSource {
  readonly activeRuns: ActiveRunRegistry;
  readonly agentRegistry: AgentRegistry | null;
  readonly agentStore: DocumentRepository<AgentDefinition> | null;
  readonly analytics: AnalyticsRecorder | null;
  readonly appendOutputLimitNotice: (session: Session, language: string, currentMessages: LLMMessage[], streamId: string, params: { attempt: number; max: number; limit?: number; reasoning?: number; finishReason?: string }) => Promise<void>;
  readonly appendOutputLimitStopRecord: (session: Session, streamId: string, attempts: number, extra?: { reasoningOnly?: boolean; reasoningTokens?: number }) => Promise<void>;
  readonly applySessionModelPair: (args: {
    session: Session;
    groupId: string;
    provider: string;
    model: string;
  }) => Promise<void>;
  readonly applySteerInjections: (session: Session, currentMessages: LLMMessage[], publishChunk: (event: string, data: Record<string, unknown>) => void, agentRole: string | undefined, author: string, streamId: string, turnId?: string) => Promise<void>;
  readonly approvalManager: PermissionApprovalManager;
  /**
   * ADR-095 (шаг O9b): ленивые кэши портов вложений.
   *
   * Живут на фасаде (один объект на инстанс), а не в модуле: снимок полей
   * создаётся на каждый вызов, поэтому кэш в снимке не пережил бы и одного
   * обращения. Поля — ровно те, что раньше были приватными полями фасада
   * (`_attachmentHydrateDeps`/`_attachmentService`/`_attachmentBlobs`).
   */
  readonly attachmentCaches: AttachmentCaches;
  readonly attachmentsConfig: (() => AttachmentsConfig) | undefined;
  readonly attachmentsDroppedTemplate: (language: string) => string;
  readonly authorityGate: AuthorityGateHook | undefined;
  readonly authorityShadow: AuthorityShadowHook | undefined;
  /** ADR-070 §2.6: конфиг авто-именования сессии (секция `session.autoTitle`). */
  readonly autoTitle: AutoTitleConfig;
  readonly autoTitleAfterEarlyResponse: (session: Session) => void;
  readonly backgroundEnabled: boolean;
  readonly backgroundService: BackgroundRunService | null;
  readonly blobRefs: BlobRefRepository | null;
  /** ADR-115: blob-порт инъекции из контекста хранения (`StorageContext.blobs`). */
  readonly blobs: BlobStore | null;
  readonly browserProfileCatalog: ExecutionProfileCatalog | undefined;
  readonly budgets: Pick<BudgetGate, 'checkStep' | 'recordStepUsage'> | null;
  readonly buildCommandAuditBase: (params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    session: Session;
    workingDir: string;
    agentRole?: string | undefined;
    profile?: string | undefined;
    decision: PermissionDecision;
  }) => Promise<Omit<CommandAuditEntry, 'ts' | 'phase'> | null>;
  readonly buildCommandPolicyInput: (params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    workingDir: string;
  }) => CommandPolicyInput | null;
  readonly buildComposerContext: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    /** Корень проекта (`project.workspace`, абсолютный) — блок `session.info` (ADR-114). */
    projectRoot?: string | null;
    language: string;
    summaryContent?: string;
    toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
    mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
    toolsMode?: Exclude<ToolsMode, 'auto'>;
    toolsCatalog?: ComposerToolsCatalog;
    /** Режим сессии (`plan`/`act`/`yolo`) — mode-заметка каталога в `plan`. */
    sessionMode?: SessionMode;
    tokenRatio: number;
    mcpServers?: ComposerMcpServer[];
    project?: Project | null;
    toolSelection?: ReturnType<ToolRegistry['selectForSession']>;
    debugCollector?: DebugCollector;
    /** ADR-126 §5: каталог скиллов (stable/volatile-блоки). */
    skillsCatalog?: ComposerSkillsCatalog;
    /** ADR-069 §2.1/§3: проектные инструкции (merged chain AGENTS.md). */
    instructions?: ComposerInstructions;
    /** ADR-051: в сессии активно расписание — добавляет статическое описание Scheduler. */
    schedulerActive?: boolean;
    /** Интервью уместно в этом ходе (первое сообщение сессии от пользователя). */
    interviewEligible?: boolean;
    /** ADR-051: текущий ход инициирован планировщиком. */
    schedulerCurrentTurn?: boolean;
    /** ADR-090: «вопрос хода» (текст сообщения пользователя). */
    query?: string;
    /** ADR-090: идентификатор хода (`streamId`). */
    turnId?: string;
    /** Фоновая работа разрешена (`isBackgroundEnabled()`) — блок `background`. */
    backgroundAvailable?: boolean;
    /** ADR-160: выбранный провайдер памяти (`null` — памяти нет). */
    memoryProvider?: string | null;
    /** ADR-160: имена всех активных провайдеров памяти. */
    memoryProviders?: string[];
  }) => ComposerContext;
  readonly buildPermissionPreview: (toolName: string, args: Record<string, unknown>, workingDir: string, sessionId: string) => Promise<PermissionPreview | undefined>;
  readonly buildToolContext: (params: ToolContextInput) => ToolContext;
  readonly buildToolSelection: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    activeMcpServers: Iterable<string>;
    providerType?: string;
    sessionMode: SessionMode;
    planMode: PlanMode;
    planApproved: boolean;
    /** ADR-075: задан ли рабочий каталог проекта (гейт `workspace` для file/shell/git). */
    workspaceReady: boolean;
    /** ADR-071 §2.6: chars-per-token модели (калибровка); не задан — дефолт 4. */
    tokenRatio?: number;
  }) => {
    toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
    mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
    toolsMode: Exclude<ToolsMode, 'auto'>;
    /** Каталог deferred-тулов (только в режиме `search`). */
    toolsCatalog?: ComposerToolsCatalog;
    /** Ленивая выборка — вызывается, когда реестр уже содержит MCP-тулы сессии. */
    select: () => ReturnType<ToolRegistry['selectForSession']>;
  };
  readonly cachePolicy: CachePolicy;
  readonly calibrateTokenRatio: (model: string | undefined, promptChars: number, usage: TokenUsage | undefined, currentRatio: number | undefined) => Promise<void>;
  readonly cancellationTokens: Map<string, CancellationToken>;
  readonly collectComposerMcpServers: (decisions: McpScopeDecision[]) => ComposerMcpServer[] | undefined;
  readonly collectSkillsCatalog: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    permissionConfig: PermissionConfig;
    project?: Project | null;
  }) => Promise<ComposerSkillsCatalog | undefined>;
  readonly collectUnavailableTools: (session: Session, sessionMode: SessionMode, planMode: PlanMode, planApproved: boolean, agentDef: AgentDefinition | undefined, mcpServers?: Iterable<string>, include?: { builtin: boolean; mcp: boolean }, workspaceReady?: boolean) => UnavailableTool[];
  readonly commandAudit: OrchestratorOptions['commandAudit'] | null;
  readonly commandPolicy: CommandPolicyProvider | null;
  readonly commandRuntime: CommandRuntime | null;
  readonly composer: SystemPromptComposer;
  readonly computeMessageCost: (model: string | undefined, usage: TokenUsage | undefined) => ReturnType<typeof computeUsageCost>;
  readonly contextConfig: ContextFileRepository | null;
  readonly contextWindowPolicy: (() => ContextWindowPolicy) | undefined;
  /** Каталог данных инстанса — фоллбэк портов вложений без инъекции (тесты). */
  readonly dataDir: string;
  readonly decisionConfig: DecisionConfig | null;
  readonly defaultMaxOutputTokens: number;
  readonly defaultPlanMode: PlanMode;
  /** ADR-095 (шаг O9e): фоллбэк-каталог сессии без проекта — диагностика промпта. */
  readonly defaultWorkingDir: string;
  readonly diagnostics: DiagnosticsDeps | null;
  readonly dictionaryStore: DictionaryRepository;
  readonly doomLoopMode: DoomLoopMode;
  readonly effectivePermission: (session: Session) => Promise<PermissionConfig>;
  readonly environmentKind: ExecutionEnvironmentKind;
  readonly estimatePromptChars: (messages: LLMMessage[], systemPrompt: SystemPromptPayload | string | undefined, tools?: Record<string, unknown>[]) => number;
  readonly estimateUsage: (usage: TokenUsage | undefined, promptChars: number, outputChars: number) => { usage: TokenUsage; estimated: boolean };
  readonly eventBus: EventBus;
  readonly executionPort: ExecutionPort;
  readonly executionProfileCatalog: ExecutionProfileCatalog | undefined;
  readonly executionRouter: ExecutionRouter;
  readonly findForbiddenModelAccess: (session: Session, message: Message | undefined, pairs: readonly ModelPairRef[]) => Promise<ModelPairRef | undefined>;
  readonly finishLocalCommand: (session: Session, userMessage: Message, publishChunk: (event: string, data: Record<string, unknown>) => void, output: string, streamId: string, command?: LocalCommandDescriptor) => Promise<ProcessMessageResult>;
  readonly gatewayAudit: AuditLogger | null;
  readonly gatewayConfig: LLMGatewayConfig | null;
  readonly gatewayPatternStore: SecretPatternRepository | null;
  readonly gatewayPayloadLogPath: string | undefined;
  readonly gatewayRateLimiter: RateLimiter | null;
  readonly getAssistantSecrets: (sessionId: string, content: string) => Promise<Record<string, string>>;
  readonly getAttachmentHydrateDeps: () => HydrateDeps;
  readonly getAttachmentService: () => AttachmentService;
  readonly getAutomationRuntime: (() => AutomationRuntime | undefined) | null;
  readonly getBackgroundEnabled: (() => boolean) | undefined;
  readonly getMcpNetworkPolicy: (() => Promise<McpNetworkPolicy | undefined>) | null;
  readonly getMoveService: (() => SessionMoveService | undefined) | null;
  /**
   * ADR-036: карта обфускации сессии (плейсхолдер → значение) — маскирование
   * секретов в превью подтверждения (ADR-095 шаг O9c).
   */
  readonly getObfuscationMap: (sessionId: string) => Promise<Record<string, string>>;
  readonly getProtectedPaths: () => ProtectedPathsPolicy | null;
  readonly getProtectedPathsEnabled: () => boolean;
  readonly getProvider: (providerName: string, session: Session, reasoningLevel?: ReasoningLevel, overrides?: ProviderOverrides) => BaseProvider | null;
  readonly getRecoveryBudget: (() => RecoveryBudgetConfig) | undefined;
  readonly getRemoteClient: (() => RemoteBackendClient | null) | null;
  readonly getRequestSessionService: (() => RequestSessionService | undefined) | null;
  readonly getSshMode: (() => SshMode) | null;
  readonly getSubagentMaxInputTokens: (() => number) | undefined;
  readonly getTimerService: (() => TimerService | undefined) | null;
  readonly getWorkspaceOutsideRootPolicy: | (() => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>)
    | null;
  readonly gitLocalTimeoutMs: number | undefined;
  readonly gitNetworkTimeoutMs: number | undefined;
  readonly gitService: GitService;
  readonly grantRestoredSessionAllow: (session: Session, record: PendingApprovalRecord) => Promise<void>;
  /**
   * ADR-029: «Разрешить в сессии» с резолвом рабочего каталога и **эффективных**
   * правил (публичный шов фасада) — им пользуется восстановленное ожидание
   * (`grantRestoredSessionAllow`, ADR-095 шаг O9c).
   */
  readonly grantSessionAllowResolved: (session: Session, toolName: string, toolArgs: Record<string, unknown>, trigger?: PermissionGrantTrigger, actor?: string) => Promise<PermissionConfig>;
  readonly grantSessionToolAllow: (session: Session, toolName: string, toolArgs: Record<string, unknown>, workingDir: string, trigger?: PermissionGrantTrigger, actor?: string) => Promise<PermissionConfig>;
  readonly handleCommand: (args: ProcessCommandArgs) => Promise<ProcessMessageResult | null>;
  readonly handleDebugSystemMessage: (session: Session, message: Message, signal: AbortSignal, publishChunk: (event: string, data: Record<string, unknown>) => void, debugCollector: DebugCollector, streamId: string, reasoningLevel?: ReasoningLevel, attempt?: number) => Promise<ProcessMessageResult>;
  readonly handleDollarSkills: (args: ProcessCommandArgs) => Promise<ProcessMessageResult | null>;
  readonly handleInterruptedGeneration: (args: {
    session: Session;
    streamId: string;
    /** ADR-118 §1: ход, в котором прервана генерация. */
    turnId: string;
    draft: StreamMessageDraft;
    content: string;
    reasoning: string;
    /**
     * Anthropic: подпись thinking-блока и opaque `redacted_thinking` прерванной
     * генерации — без них следующая итерация tool-loop отвергается API (ход
     * продолжается, thinking обязан вернуться в историю).
     */
    reasoningMeta?: { signature?: string; redacted?: string[] };
    /**
     * Anthropic: блоки reasoning прерванной генерации (каждый со своей
     * подписью) — пишутся в `parts` сообщения.
     */
    reasoningBlocks?: ReasoningBlockLike[];
    model: string | undefined;
    providerName: string;
    agentRole: string | undefined;
    /** Расход текущей итерации (если провайдер успел прислать) — шага. */
    usage: TokenUsage | undefined;
    iteration: number;
    startedAt: number;
    /** Размер промпта итерации (символы) — для оценки usage. */
    promptChars: number;
    debugCollector: DebugCollector;
    promptMeta: PromptMeta | undefined;
    publishChunk: (event: string, data: Record<string, unknown>) => void;
  }) => Promise<void>;
  readonly handleLlmFailure: (sessionId: string, streamId: string, error: unknown, attempt?: number, ctx?: LlmFailureContext, opts?: { stopRecord?: boolean }) => Promise<ProcessMessageResult>;
  readonly handleScriptRun: (args: ProcessCommandArgs) => Promise<ProcessMessageResult | null>;
  readonly handleSummarization: (session: Session, message: Message, signal: AbortSignal, publishChunk: (event: string, data: Record<string, unknown>) => void, debugCollector: DebugCollector, streamId: string, attempt?: number) => Promise<ProcessMessageResult>;
  readonly hooks: HookBus | null;
  readonly instanceMeta: InstanceRuntimeMeta | null;
  readonly instructionsInjectionPolicy: () => { enabled: boolean; mode: InjectionPolicy };
  /**
   * ADR-095 (шаг O9e): резолвер проектных инструкций и мемо на ход
   * (`MAX_INSTRUCTIONS_TURN_MEMO`) — состояние живёт на фасаде (один объект на
   * инстанс), снимок полей его не переживёт.
   */
  readonly instructionsResolver: ProjectInstructionsResolver | null;
  readonly instructionsTurnMemo: Map<string, InstructionsTurnMemoEntry>;
  /** ADR-069: live-резолвер instance-wide лимитов проектных инструкций. */
  readonly instructionsLimits: LiveInstructionsLimits | null;
  readonly interviewEligible: (session: Session, message: Message | undefined, toolAccess: {
      agentDef: AgentDefinition | undefined;
      sessionMode: SessionMode;
      planMode: PlanMode;
      planApproved: boolean;
      workspaceReady: boolean;
    }) => boolean;
  readonly isBackgroundEnabled: () => boolean;
  readonly isCancelRequested: ((sessionId: string) => Promise<boolean>) | null;
  /** ADR-051: включённое расписание с целью-сессией (late-bound резолвер). */
  readonly isSchedulerActive: ((sessionId: string) => Promise<boolean>) | null;
  readonly lazyInstructions: LazyInstructionsLoader | null;
  /** Реестр фактически использованных инструкций (для `GET /context/instructions/used`). */
  readonly instructionsUsage: InstructionsUsageRegistry | null;
  readonly listModels: (() => Promise<ModelConfig[]>) | undefined;
  readonly llmFilters: LlmFilterRegistry;
  readonly llmMaxRetries: number | undefined;
  readonly loadProject: (session: Session) => Promise<Project | null>;
  readonly loadRegistry: ProviderLoadRegistry | null;
  readonly loadTokenRatio: (model: string | undefined) => Promise<number | undefined>;
  readonly maintenance: MaintenanceToolsDeps | null;
  readonly mcpManager: McpManager | null;
  readonly mcpPolicy: ToolsPolicy;
  readonly mcpRegistry: McpRegistryRepository | null;
  readonly metrics: MetricsRegistry | null;
  readonly microPipeline: MicroPipeline | null;
  readonly modelGroupAttempts: ModelGroupAttemptsTracker | null;
  readonly modelGroupHealth: | { record(provider: string, model: string, outcome: 'ok' | 'fail'): void }
    | null;
  readonly modelPriceLoader: ((modelName: string) => ModelPricing | null) | null;
  readonly obfMapStore: ObfuscationMapStore | null;
  readonly obfuscateUserMessageForHistory: (sessionId: string, message: Message) => Promise<Message>;
  readonly onMemoryContext: ((entries: readonly MemoryContextEntry[]) => void) | undefined;
  /** ADR-160: реестр активных провайдеров памяти (`provides.memory`). */
  readonly memoryProviders: MemoryProviderRegistry;
  /** ADR-160: инстансный дефолт провайдера памяти. */
  readonly memoryDefaultProvider: string;
  /** ADR-071 §2.6: сохранение калибровки chars-per-token (EWMA). */
  readonly onTokenRatioCalibrated: ((model: string, ratio: number) => void | Promise<void>) | undefined;
  readonly optimizer: ContextOptimizer | null;
  readonly pendingApprovalRepository: PendingApprovalRepository | null;
  readonly permissionAudit: PermissionAuditSink | null;
  readonly permissionConfig: PermissionConfig;
  readonly persistStepToolResults: (sessionId: string, messageId: string, toolResults: Array<Record<string, unknown>>) => Promise<void>;
  readonly persistToolResult: (sessionId: string, streamId: string, providerName: string, agentRole: string | undefined, model: string | undefined, toolName: string, toolArgs: Record<string, unknown>, toolCallId: string, toolResult: { content: string; isError?: boolean; metadata?: Record<string, unknown> }) => Promise<boolean>;
  readonly prepareRequestMedia: (messages: LLMMessage[], session: Session | undefined, target: MediaPrepareTarget) => Promise<LLMMessage[]>;
  readonly processService: ProcessService | null;
  readonly profilesStore: ProfileStore | null;
  readonly projectStore: ProjectStoreLike | null;
  /** ADR-095 (шаг O9e): бюджет символов плагинного блока промпта (долги Д3). */
  readonly promptBlockMaxChars: number | undefined;
  /**
   * ADR-036: ленивый кэш политики защищённых путей.
   *
   * Живёт на фасаде (один объект на инстанс), а не в модуле: снимок полей
   * создаётся на каждый вызов, поэтому кэш в снимке не пережил бы и одного
   * обращения (тот же приём, что у `AttachmentCaches`, ADR-095 шаг O9b).
   */
  readonly protectedPathsCache: ProtectedPathsCache;
  readonly providerAvailability: ((name: string) => 'ok' | 'missing' | 'disabled') | null;
  readonly providerLoader: (name: string) => SharedProviderConfig | null;
  readonly publishFsChange: (session: Session, toolName: string, toolResult: { isError?: boolean; metadata?: Record<string, unknown> }, workingDir: string, args?: Record<string, unknown>) => void;
  readonly publishLocalCompletion: (publishChunk: (event: string, data: Record<string, unknown>) => void, streamId: string, content: string, opts?: {
      model?: string;
      provider?: string;
      usage?: TokenUsage;
      durationMs?: number;
      metadata?: Record<string, unknown>;
      /** ADR-126 §14: index/id сохранённого assistant-сообщения — UI не плодит копии. */
      messageIndex?: number;
      messageId?: string;
    }) => void;
  readonly questionService: QuestionService | null;
  readonly recordAuxUsage: (input: AuxUsageInput) => Promise<void>;
  readonly recordDeriveUsage: (session: Session | undefined, ref: { provider: string; model: string }, usage: TokenUsage | undefined) => void;
  readonly registerCancelToken: (streamId: string, token: CancellationToken) => void;
  readonly repairOpenCalls: (turn: RepairOpenCallsTurnInput & RepairTurnProvider) => Promise<RepairOpenCallsResult>;
  readonly replayInFlight: Set<string>;
  readonly requeueSteerMessages: ((sessionId: string, messages: Message[], opts: { autostart: boolean }) => Promise<SteerRequeueResult | void>) | null;
  readonly resolveActiveMcpServers: (session: Session) => Promise<string[]>;
  readonly resolveAgentDefinition: (agentRole: string | undefined) => AgentDefinition | undefined;
  readonly resolveAssistantStatus: (isCancelled: boolean, metadataExtra?: Record<string, unknown>) => AssistantMessageStatus;
  readonly resolveAttachmentBlobs: () => BlobStore;
  readonly resolveContextFitReserve: (args: {
    session: Pick<Session, 'settings'>;
    providerName: string;
    modelName: string;
    windowTokens: number;
    estimatedTokens: number;
  }) => number;
  readonly resolveContextWindow: ((modelId: string) => number) | null;
  readonly resolveEffectiveAgentRole: (agentRole: string | undefined) => string | undefined;
  readonly resolveMcpDecisions: (session: Session, project: Project | null) => McpScopeDecision[];
  readonly resolveMcpServers: (session: Session) => Promise<McpServerEffective[]>;
  readonly resolveMessageModel: (chunkModel: string | undefined, finalModel: string | undefined, provider: BaseProvider | undefined, session: Session) => string | undefined;
  readonly resolveModalities: ((providerName: string, modelId: string) => AttachmentModality[] | undefined) | null;
  readonly resolveModelAccess: ((providerName: string, modelId: string) => ModelAccessHolder | null | undefined) | null;
  readonly resolveModelAccessPrincipal: ((session: Session, message?: Message) => Promise<ModelAccessPrincipal | null | undefined> | ModelAccessPrincipal | null | undefined) | null;
  readonly resolveModelCompatibility: ((providerName: string, modelId: string) => ModelCompatibility | undefined) | null;
  readonly resolveModelEnabled: ((providerName: string, modelId: string) => boolean | undefined) | null;
  readonly resolveModelGroupVariant: | ((args: {
      groupId: string;
      session: Session;
      exclude?: readonly ModelGroupPairKey[];
    }) => Promise<ModelGroupResolution> | ModelGroupResolution)
    | null;
  readonly resolveModelMaxOutputTokens: ((providerName: string, modelId: string) => number | undefined) | null;
  readonly resolveModelProviders: ((modelName: string) => string[]) | null;
  readonly resolveProjectInstructions: (args: {
    session: Session;
    project: Project | null;
    workingDir: string;
    model?: string;
    language: string;
    signal?: AbortSignal;
    /** ADR-069 §3.5/R5: id хода для мемоизации внутри хода. */
    turnId?: string;
  }) => Promise<ResolvedProjectInstructions | undefined>;
  readonly resolveProjectWorkspace: (session: Session, project?: Project | null) => Promise<string | null>;
  readonly resolveSchedulerActive: (session: Session) => Promise<boolean>;
  readonly resolveSessionWorkingDir: (session: Session, project?: Project | null) => Promise<{ workingDir: string; worktree?: SessionWorktree }>;
  readonly resolveToolPrincipal: (session: Session, turnPrincipal?: AuthorityPrincipal) => Promise<{ userId: string; roles: string[]; groups: string[] }>;
  readonly resolveWorkingDir: (session: Session, project?: Project | null) => Promise<string>;
  readonly routeProvider: (session: Session, message: Message, reasoningLevel?: ReasoningLevel, debugCollector?: DebugCollector, overrides?: ProviderOverrides, routeOptions?: RouteProviderOptions) => Promise<RouteProviderResult | null>;
  readonly router: ModelRouter | null;
  readonly routerConfig: RouterConfig | null;
  readonly runtimeDeps: RuntimeDeps;
  readonly saveAssistantMessage: (sessionId: string, content: string, streamId: string, agentRole: string | undefined, usage: TokenUsage, model: string | undefined, reasoning: string | undefined, debugCollector: DebugCollector, isCancelled: boolean, provider?: string, role?: MessageRole, summaryOf?: number[], skipEvent?: boolean, toolResults?: Array<Record<string, unknown>>, intermediateTextBlocks?: Array<{ text: string; iteration: number }>, qaPass?: boolean, qaReason?: string, metadataExtra?: Record<string, unknown>, promptMeta?: PromptMeta, precomputedCost?: ReturnType<typeof computeUsageCost>, existing?: ExistingMessageRef, extraParts?: Part[], reasoningMeta?: { signature?: string; redacted?: string[] }, reasoningBlocks?: ReasoningBlockLike[], step?: AssistantMessageStep, turnUsage?: TokenUsage, precomputedTurnCost?: ReturnType<typeof computeUsageCost> | null, turnCostByCurrency?: Record<string, number>, turnCostBreakdown?: UsageCostBreakdown) => Promise<string>;
  readonly schedulerCurrentTurn: (session: Session, message?: Message) => boolean;
  readonly scriptService: ScriptService | null;
  readonly secretAuthority: SecretUseAuthorityGate | undefined;
  readonly secretAutoCapture: SecretAutoCapture | null;
  readonly secretRefs: VaultSecretRefSources | undefined;
  readonly secretValues: SecretValuesCache | null;
  readonly securityAudit: SecurityAuditRepository | undefined;
  readonly securityConfig: SecurityConfig;
  readonly securityMessage: (decision: PermissionDecision, lang: string) => string | undefined;
  readonly sessionControl: SessionControlDeps | null;
  readonly sessionManager: SessionManager;
  readonly skillRuntime: SkillRuntime | null;
  readonly skillScopeFor: (session: Session, project: Project | null) => SkillScopeOptions;
  readonly skillsDisabled: SkillsDisabledRequest;
  readonly sshKeyStore: SSHKeyRepository | null;
  readonly streamPersistIntervalMs: number;
  readonly streamSessions: Map<string, string>;
  readonly subagentDepth: number;
  readonly subagentMaxInputTokens: number;
  readonly terminalService: TerminalService | null;
  readonly timerRepository: TimerRepository | null;
  /** ADR-071 §2.6: сохранённый chars-per-token модели (без дефолта). */
  readonly tokenRatioLoader: ((model: string) => Promise<number | undefined>) | undefined;
  readonly toolOutputLimits: { maxLines: number; maxBytes: number } | undefined;
  readonly toolRegistry: ToolRegistry | null;
  readonly toolsDisabled: ToolsDisabledConfig;
  readonly toolsPolicy: ToolsPolicy;
  /** Режим предъявления инструментов (`tools.mode`, дефолт `auto`). */
  readonly toolsMode: ToolsMode;
  /** Порог `auto` (`tools.modeThreshold`, дефолт 50 000 токенов). */
  readonly toolsModeThreshold: number;
  /** Потолок загруженных тулов (`tools.maxLoaded`, дефолт 30). */
  readonly toolsMaxLoaded: number;
  readonly tryMidTurnCompression: (args: {
    session: Session;
    cancelToken: CancellationToken;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    /** Сколько сжатий уже было за ход (потолок — `MAX_MID_TURN_COMPRESSIONS`). */
    attempts: number;
  }) => Promise<LLMMessage[] | null>;
  readonly tryOverflowRecovery: (args: {
    session: Session;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    currentMessages: LLMMessage[];
    baseLlmMessages: LLMMessage[];
  }) => Promise<boolean>;
  readonly unregisterCancelToken: (streamId: string) => void;
  readonly vaultSecrets: VaultSecretRepository | null;
  /**
   * Роли агентов, о неизвестности которых уже предупредили (один раз на роль
   * за жизнь процесса) — состояние живёт на фасаде, снимок его не переживёт.
   */
  readonly warnedUnknownAgentRoles: Set<string>;
  readonly workspaceManaged: boolean;
  readonly workspacesRoot: string;
  readonly worktreeService: WorktreeService | null;
  readonly wrapProviderWithGateway: (provider: BaseProvider) => BaseProvider;
  readonly wrapWithGateway: (provider: BaseProvider, session: Session) => BaseProvider;
}

/**
 * ADR-095 (шаг O9f): ленивый кэш политики защищённых путей (см.
 * `protectedPathsCache`).
 *
 * `loaded: false` — политика ещё не читалась; после первой загрузки значение
 * (в т.ч. `null` при недоступности файлов) живёт до конца жизни инстанса.
 */
export interface ProtectedPathsCache {
  policy: ProtectedPathsPolicy | null;
  loaded: boolean;
}

/**
 * ADR-095 (шаг O9b): ленивые кэши портов вложений (см. `attachmentCaches`).
 *
 * `null` — ещё не создан: порт строится при первом обращении и живёт до конца
 * жизни инстанса (как прежние приватные поля фасада).
 */
export interface AttachmentCaches {
  hydrateDeps: HydrateDeps | null;
  service: AttachmentService | null;
  blobs: BlobStore | null;
}

/**
 * ADR-095 (шаг O9a): привязка модульной функции шва к снимку полей фасада.
 *
 * Модульные функции швов принимают первым аргументом `OrchestratorDepsSource`
 * (снимок полей фасада). Фасад отдаёт их в `_depsSource()` одной строкой —
 * `bindSource(fn, () => this._depsSource())` — вместо прежнего
 * `this._fn.bind(this)`. Снимок берётся **в момент вызова** (как и раньше:
 * поля фасада читаются при каждом обращении, а не при сборке снимка), поэтому
 * подмена значения поля (`setGatewayConfig` и пр.) видна следующему вызову.
 */
export function bindSource<A extends unknown[], R>(
  fn: (source: OrchestratorDepsSource, ...args: A) => R,
  getSource: () => OrchestratorDepsSource,
): (...args: A) => R {
  return (...args) => fn(getSource(), ...args);
}

export function buildAttachmentDerive(
  source: OrchestratorDepsSource,
  session: Session | undefined,
    language: string,
): ((input: {
    blobPath: string;
    mime: string;
    name?: string;
    family: AttachmentFamily;
  }) => Promise<string | null>) | undefined {
    const configured = source.attachmentsConfig?.().modalityModels;
    if (!configured || Object.keys(configured).length === 0) return undefined;

    return async (input) => {
      // Резолвим на каждом вызове: семейство могло быть снято/переназначено
      // после включения настройки (live-резолвер, без рестарта).
      const target = source.attachmentsConfig?.().modalityModels?.[input.family];
      if (!target) return null;

      try {
        // Часть собирает тот же сервис, что и загрузку: blobPath/mime/имя +
        // sidecar-метаданные (для видео — длительность кадров).
        const built = await source.getAttachmentService().buildMediaPart(input.blobPath);
        if (!built) {
          warning('ATTACHMENTS', `Вложение ${input.blobPath} не разрешено для обработки`);
          return null;
        }
        // `hasFfmpeg` в derive синхронный: пробу через порт (ADR-077) делаем
        // заранее — она кэшируется по инстансу порта на TTL.
        const hasFfmpeg = await isFfmpegAvailable(source.executionPort).catch(() => false);
        const deps = buildAuxDeriveDeps(source, session, target, hasFfmpeg);
        if (!deps) return null;
        const result = await deriveModalityText(
          {
            family: input.family,
            mime: input.mime,
            ...(input.name ? { name: input.name } : {}),
            blobPath: input.blobPath,
            part: makeMediaPart(built.type, built.data),
            provider: target.provider,
            model: target.model,
            language: language === 'en' ? 'en' : 'ru',
          },
          deps,
        );
        return result.ok ? result.text : null;
      } catch (err) {
        warning(
          'ATTACHMENTS',
          `Обработка вложения ${input.blobPath} (${input.family}) не удалась: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    };
  }

export function buildAttachmentCompress(
  source: OrchestratorDepsSource,
  _session: Session | undefined,
    target: AttachmentCompressTarget,
): HydrateOptions['compress'] | undefined {
    if (!source.attachmentsConfig?.().compression?.enabled) return undefined;
    const blobs = source.resolveAttachmentBlobs();
    const compressor = new AttachmentCompressor({
      blobs,
      // ADR-115 × ADR-077: ffmpeg — только через медиа-раннер; в split-режиме
      // команда уходит исполнителю (общий workspace, requires: ['ffmpeg']).
      runner: createMediaRunner({
        blobs,
        executionPort: source.executionPort,
        workspacesRoot: source.workspacesRoot,
      }),
      config: () => source.attachmentsConfig?.().compression
        ?? attachmentsConfigSchema.parse({}).compression,
      log: (message) => warning('ATTACHMENTS', message),
    });
    return (input) => compressor.compress(
      {
        blobPath: input.blobPath,
        mime: input.mime,
        family: input.family,
        size: input.size,
        ...(input.width !== undefined ? { width: input.width } : {}),
        ...(input.height !== undefined ? { height: input.height } : {}),
        // Длительность (из sidecar) — адаптивный битрейт видео: длинный
        // ролик иначе не влезает в лимит base64 и отбрасывается по `limit`.
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      },
      target,
    );
  }

export function buildVideoAudioDerive(
  source: OrchestratorDepsSource,
  session: Session | undefined,
    language: string,
): ((input: {
    blobPath: string;
    mime: string;
    name?: string;
  }) => Promise<string | null>) | undefined {
    if (!source.attachmentsConfig?.().modalityModels?.audio) return undefined;

    return async (input) => {
      // Резолвим на каждом вызове: aux-модель аудио могли снять/сменить.
      const target = source.attachmentsConfig?.().modalityModels?.audio;
      if (!target) return null;
      try {
        const hasFfmpeg = await isFfmpegAvailable(source.executionPort).catch(() => false);
        const deps = buildAuxDeriveDeps(source, session, target, hasFfmpeg);
        if (!deps) return null;
        const result = await deriveVideoAudioText(
          {
            mime: input.mime,
            ...(input.name ? { name: input.name } : {}),
            blobPath: input.blobPath,
            provider: target.provider,
            model: target.model,
            language: language === 'en' ? 'en' : 'ru',
          },
          deps,
        );
        return result.ok ? result.text : null;
      } catch (err) {
        warning(
          'ATTACHMENTS',
          `Транскрипт аудиодорожки ${input.blobPath} не удался: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    };
  }

export function buildAuxDeriveDeps(
  source: OrchestratorDepsSource,
  session: Session | undefined,
    target: { provider: string; model: string },
    hasFfmpeg: boolean,
): DeriveDeps | null {
    const sharedConfig = source.providerLoader(target.provider);
    if (!sharedConfig) {
      warning(
        'ATTACHMENTS',
        `Модель обработки "${target.provider}/${target.model}" не найдена`,
      );
      return null;
    }
    const rawProvider = ProviderFactory.create(
      target.provider,
      toCoreProviderConfig(
        sharedConfig,
        target.model,
        undefined,
        source.resolveModelCompatibility?.(target.provider, target.model),
        // Окно модели — то же правило, что у шага агента (`resolveNumCtx`):
        // aux-вызов без `num_ctx` заставляет локальный раннер перезагрузить
        // модель с чужим (дефолтным) контекстом.
        source.optimizer?.getContextWindow(target.model),
      ),
    );
    // Инвариант 3: LLM-вызов только через GatewayProvider. Обёртка с
    // привязкой к сессии (карта обфускации/аудит), без сессии — пул-вариант.
    const provider = session
      ? source.wrapWithGateway(rawProvider, session)
      : source.wrapProviderWithGateway(rawProvider);
    const blobs = source.resolveAttachmentBlobs();
    return {
      blobs,
      hasFfmpeg: () => hasFfmpeg,
      // ADR-115 × ADR-077: запуск ffmpeg — через медиа-раннер; в split-режиме
      // команда уходит исполнителю, у которого есть ffmpeg (общий workspace).
      executionPort: source.executionPort,
      workspacesRoot: source.workspacesRoot,
      promptTemplate: (lang) => source.contextConfig?.getMediaDeriveTemplate(lang) ?? '',
      log: (message) => warning('ATTACHMENTS', message),
      chat: async (parts, prompt) => {
        const attachments: LLMAttachment[] = [];
        for (const part of parts) {
          const data = part.data as Partial<MediaPartData> | undefined;
          if (!data || typeof data.blobPath !== 'string' || data.blobPath === '') continue;
          const bytes = await blobs.read(data.blobPath);
          if (!bytes) continue;
          const mime = typeof data.mime === 'string' ? data.mime : 'application/octet-stream';
          attachments.push({
            mime,
            ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
            // ADR-115 §«Приватность»: aux-модель получает байты без
            // EXIF/метаданных (в blob лежит оригинал).
            base64: stripMetadata(bytes, mime).toString('base64'),
          });
        }
        if (attachments.length === 0) {
          throw new Error('aux-вызов: нет читаемых частей вложения');
        }
        const response = await provider.chat([{
          id: 'attachment-derive',
          role: 'user',
          content: prompt,
          attachments,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          disabled: false,
          pinned: false,
          branchId: '',
        }]);
        // Учёт расхода aux-вызова (ADR-102): отдельный бакет по осям
        // aux-модели — не смешивается с моделью сессии.
        source.recordDeriveUsage(session, target, response.usage);
        return { text: response.content };
      },
    };
  }

export function buildMediaPrepareOptions(
  source: OrchestratorDepsSource,
  session: Session | undefined,
    target: MediaPrepareTarget,
): PrepareRequestOptions {
    const workspaceFallback = source.attachmentsConfig?.().workspaceFallback !== false;
    const modalities = source.resolveModalities?.(target.providerName, target.modelId);
    // ADR-115: модальность не принята — сначала aux-модель семейства, и
    // только затем прежний путь (отброс + материализация). Не настроено —
    // `undefined` (derive не вызывается).
    const derive = buildAttachmentDerive(source, session, target.language);
    // ADR-115 × ADR-117: транспортные возможности провайдера (контейнеры
    // аудио/видео) — **данные** слоя совместимости, а не host-проверка.
    // Модальность в каталоге может включать `audio`/`video`, но протокол не
    // умеет конкретный контейнер (ogg у Anthropic, видео у официального
    // OpenAI) — тогда вложение идёт через aux или помечается недоставленным,
    // а не теряется молча.
    //
    // Резолв — тот же, что у провайдера хода: явное значение модели →
    // явное значение провайдера → эвристика (тип протокола/хост) → дефолт.
    const providerConfig = source.providerLoader(target.providerName);
    const compatibility = providerConfig
      ? resolveProviderCompatibility({
          type: providerConfig.type,
          name: providerConfig.name,
          url: providerConfig.baseUrl,
          model: target.modelId,
          compatibility: source.resolveModelCompatibility?.(
            target.providerName,
            target.modelId,
          ) ?? providerConfig.compatibility,
        })
      : undefined;
    const nativeAudioFormats = new Set(compatibility?.nativeAudioFormats ?? []);
    const canDeliverNative = providerConfig && compatibility
      ? (mime: string) => {
          const format = nativeAudioFormatForMime(mime);
          if (format) return nativeAudioFormats.has(format);
          return mime.toLowerCase().startsWith('video/')
            && compatibility.supportsNativeVideo;
        }
      : undefined;
    // ADR-115: транскрипт аудиодорожки видео — `video`-модальность
    // доставляет только кадры, звук модели не доходит. Для модели с
    // `video`, но без `audio`, дорожка уходит aux-модели аудио, текст
    // дописывается рядом с видео. Нет aux — прежнее поведение.
    const deriveVideoAudio = buildVideoAudioDerive(source, session, target.language);
    // ADR-115: сжатие вложения перед отправкой — только нативный путь
    // (image всегда; video — если транспорт принимает видеофайл; audio —
    // если принимает целевой контейнер). Выключено — не создаём.
    const compress = buildAttachmentCompress(source, 
      session,
      resolveCompressTarget(
        compatibility ?? { nativeAudioFormats: [], supportsNativeVideo: false },
      ),
    );
    return {
      modalities,
      ...(canDeliverNative ? { canDeliverNative } : {}),
      noticeTemplate: source.attachmentsDroppedTemplate(target.language),
      // Модель сессии и её модальности — для блока «не доставлено»: модель
      // видит, чего не хватает, и может предложить другую (тул `list_models`).
      modelLabel: `${target.providerName}/${target.modelId}`,
      ...(modalities && modalities.length > 0 ? { modelModalities: modalities } : {}),
      ...(derive ? { derive } : {}),
      ...(deriveVideoAudio ? { deriveVideoAudio } : {}),
      ...(compress ? { compress } : {}),
      // Пустой `workingDir` (workspace не готов) — материализация вернёт null:
      // путь модели не сообщается.
      ...(workspaceFallback
        ? {
            materialize: (ref: DroppedAttachmentRef) => materializeAttachment({
              read: (blobPath) => source.getAttachmentHydrateDeps().read(blobPath),
              blobPath: ref.blobPath,
              name: ref.name,
              mime: ref.mime,
              workingDir: target.workingDir,
            }),
          }
        : {}),
      log: (message) => warning('ATTACHMENTS', message),
    };
  }
