import type { Message, Session, ProviderConfig as SharedProviderConfig, AgentDefinition, ToolsPolicy, ToolsMode, ToolsDisabledConfig, McpServerEffective, McpNetworkPolicy, SkillsDisabledRequest, ProfileStore, AttachmentModality, AttachmentsConfig, ModelConfig, ModelCompatibility, ContextWindowPolicy } from '@itphx/synth-shared';
import { MessageRole, generateId } from '@itphx/synth-shared';;
import type { RouterConfig, PermissionConfig, PermissionRule, PlanMode, SecurityConfig, LLMGatewayConfig, InstructionsConfig, WorkspaceOutsideRootPolicy, DecisionConfig, SshMode } from '@itphx/synth-shared';
import type { AutoTitleConfig } from '@itphx/synth-shared/config';
import { autoTitleConfigSchema } from '@itphx/synth-shared/config';
import { join } from 'node:path';
import type { SessionManager } from '../sessions/manager.js';
// ADR-149: бюджет автовозобновления (резолвер передаётся в `TaskExtra` тула `task`).
import type { RecoveryBudgetConfig } from '../sessions/recovery.js';
// ADR-149: попытка хода ребёнка в доигрывании — тот же бюджет, что у boot-resume.
import type { EventBus } from '../events/bus.js';

import type { LLMMessage, CancellationToken, BaseProvider, CachePolicy } from '../providers/base.js';;
import { ContextBuilder } from './context/builder.js';
import { ContextOptimizer } from './context/optimizer.js';
import type { ContextFileRepository } from '../storage/ports/context-file-repository.js';
import { SystemPromptComposer } from './context/composer.js';
import { ProjectInstructionsResolver } from './context/instructions.js';
import { LazyInstructionsLoader } from './context/lazy-instructions.js';
import { InstructionsUsageRegistry } from './context/instructions-usage.js';
import type { InstructionsUsageSnapshot } from './context/instructions-usage.js';
import type { SkillRuntime } from './skills/types.js';
import type { CommandRuntime } from '@itphx/synth-shared';
import { estimateTokens } from './context/token-ratio.js';
// Решение «влезает ли промпт» — единый шов для приёма сообщения и старта хода
// (правило и источник окна — `context-fit.ts`; ADR-095 шаг O9d: реализация —
// `orchestrator/context-flow.ts`).
import type { ContextFitResult, ContextWindowProbe } from './context/context-fit.js';
import { DEFAULT_SUBAGENT_MAX_INPUT_TOKENS, DEFAULT_SUBAGENT_DEPTH } from '@itphx/synth-shared/config';
import { resolveExecutionEnvironmentKind, type ExecutionEnvironmentKind } from './context/environment.js';
import type { ToolRegistry } from './tools/registry.js';
import type { AutomationRuntime } from './tools/automation-runtime.js';
// ADR-091/ADR-092: зависимости тулов обслуживания инстанса — та же прокладка,
// что у `agentStore` (тулы не создают сервисов и контекстов хранения сами).
import type { MaintenanceToolsDeps } from './tools/instance-maintenance.js';
// ADR-092: зависимости тулов сессий инстанса (`synth_sessions_active`,
// `synth_session_stop`, `synth_session_resume`) — «Стоп» через тот же шов, что
// у `POST /:id/abort`, возобновление — через funnel очереди.
import type { SessionControlDeps } from './tools/instance-sessions.js';
import type { DiagnosticsDeps } from './tools/instance-diagnostics.js';
import type { AgentRegistry } from './agents/registry.js';
import type { McpManager } from './mcp/manager.js';
import { MemoryProviderRegistry } from './memory/providers.js';
import type { RemoteBackendClient } from '../remote/client.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
// ADR-151: источники обратного индекса ссылок на записи vault (`synth_secret_refs`).
import type { VaultSecretRefSources } from '../security/vault-refs-collect.js';
import type { SecretUseAuthorityGate } from '../security/can-use-secret.js';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import type { DocumentRepository } from '../storage/ports/document-repository.js';
import type { InstanceRuntimeMeta } from './instance/meta.js';
import { attachExecutorMcpFromDescriptor } from './mcp/executor-mcp-source.js';
import type { ExecutorMcpPoolResolver } from './mcp/executor-mcp-client.js';
import { info, warning } from '../logger.js';
import { ModelRouter } from './router/router.js';
import { ContentClassifier } from './router/content-classifier.js';
import { DecisionContentClassifier } from './router/decision-content-classifier.js';
import { ProviderPool } from './router/provider-pool.js';
import { QualityChecker } from './router/quality-checker.js';
import type { DictionaryRepository } from '../storage/ports/dictionary-repository.js';
import type { BlobStore } from '../storage/ports/blob-store.js';
import { MicroPipeline } from './router/micro/index.js';
import { TaskClassifier } from './router/micro/task-classifier.js';
import { RulesModel, EmbeddingModel, MicroLlmModel, DecisionModel } from './router/micro/models/index.js';
import type { MicroModel } from './router/micro/models/base.js';
import { PermissionApprovalManager, type PendingApproval, type PendingApprovalResolution } from './permission/approval.js';
import type { PermissionAuditSink } from './permission/permission-audit.js';
import type { PendingApprovalRepository } from '../storage/ports/pending-approval-repository.js';
import { emptyPermissionConfig } from './permission/derive.js';
import { createFileStorage } from '../storage/storage-context.js';
import type { LiveInstructionsLimits } from '../storage/runtime-settings.js';
import type { SSHKeyRepository } from '../storage/ports/ssh-key-repository.js';
import type { ProjectStoreLike } from '../storage/project-store.js';
import { GitService } from '../git/git-service.js';
import { DEFAULT_DOOM_LOOP_MODE, DoomLoopStopError, type DoomLoopMode } from './llm-error.js';
// Финальный шаг по лимиту шагов (общая механика opencode с циклом саб-агента)
// собирается фазой подготовки шага (`orchestrator/phases/tool-loop-prepare.ts`).
import type { WorktreeService } from './worktree/service.js';
// ADR-115: ссылки на вложения → байты: единственный шов перед вызовом провайдера
// (ADR-095 шаг O9b: реализация — `orchestrator/media.ts`).


// ADR-155 п. 4: конверт `<task_result>` продолжения ребёнка — один на все пути.
// ADR-155 п. 4/6: доигрывание открытых `task`-вызовов (шов `turn-repair`).
// `findOpenToolCallsInHistory` — тот же чистый поиск открытых вызовов, что у шва:
// им проверяется, есть ли исполнять что-то после ответа на восстановленное
// ожидание подтверждения (ADR-155, аддендум B2).
// ADR-155 (аддендум): результат закрытия открытых вызовов в начале хода — тот же
// тип, что отдаёт вынесенный шов (`orchestrator/resume-open-calls.ts`).
import { startSubagentResume, replayOpenTaskCalls, subagentResumeDeps } from './orchestrator/subagent-resume.js';

// ADR-155 (аддендум B2) × ADR-029: тип входа шва «Разрешить в сессии» для
// восстановленного ожидания — его получает прогон саб-агента через `extra`.
import type { HookBus } from './hooks/hook-bus.js';
import type { RequestSessionService } from './events/request-session.js';
// Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю».
import type { QuestionService } from './question/service.js';
// Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
import type { BackgroundRunService } from './background/service.js';
import type { TerminalService } from './terminal/service.js';
// PROP-141 (Часть D): сервис переноса сессии между проектами (единый шов).
import type { SessionMoveService } from '../sessions/move-service.js';
// PROP-141 (этап 6): движок таймеров/будильников — тулы `timer`/`alarm`.
import type { TimerService } from './timers/service.js';
// PROP-141 (этап 6): порт реестра таймеров (список/чтение записей, ADR-096).
import type { TimerRepository } from '../storage/ports/timer-repository.js';
// ADR-111 §detach: реестр активных (блокирующих) прогонов сессии.
import { ActiveRunRegistry } from './background/active-runs.js';
import type { ProcessService } from './processes/service.js';
// ADR-126 §5: реестр скриптов проекта (`!`-запуск).
import type { ScriptService } from './scripts/service.js';
import type { BlobRefRepository } from '../storage/ports/blob-ref-repository.js';

import { ALL_RUNTIME_DEPS_AVAILABLE, type RuntimeDeps } from './tools/runtime-deps.js';;;
import { InlineExecutionPort } from '../execution/inline-execution-port.js';
import type { ExecutionPort } from '../execution/ports/index.js';
import type { ExecutionRouter } from '../execution/router.js';
import { browserProfileCatalog, executionProfileCatalog } from '../execution/router.js';
// PROP-135: профили исполнения/браузера хода резолвит пролог
// (`orchestrator/phases/tool-loop-start.ts`); здесь остались типы каталогов.
import type { ExecutionProfileCatalog } from '../execution/profile-binding.js';
// PROP-136 (слайс 136a): append-only аудит исполнений shell/песочных команд.
import { DEFAULT_COMMAND_AUDIT_RETENTION_DAYS } from './security/command-audit.js';
// PROP-136b (слайс 136b-2a): зеркальный внешний чекер команд — ранний отказ/UX
// и запись вердикта в аудит исполнений (принуждение — на исполнителе).
import type { CommandPolicyProvider } from './security/command-policy.js';
import { AuditLogger, RateLimiter, ObfuscationMapStore, SecretAutoCapture, SecretValuesCache, DISABLED_GATEWAY_CONFIG, LlmFilterRegistry } from './gateway/index.js';
import type { SecretPatternRepository } from '../storage/ports/secret-pattern-repository.js';
import type { MetricsRegistry } from '../metrics/registry.js';
import type { ProviderLoadRegistry } from './llm/concurrency.js';
import type { AuthorityGateHook, AuthorityShadowHook } from './authority/hook.js';
import { t as sm } from './system-messages.js';
import { appendStopRecord } from './stop-record.js';
import type { BudgetGate } from '../budgets/types.js';
// ADR-041 × opencode `tool.input-incomplete`: аргументы tool-call'а, оборванные
// лимитом вывода, не исполняются — модели возвращается причина с подсказкой.
// ADR-095 (шаг 6a): вынесенные модули оркестратора (тонкие делегации).
import { computeMessageCost, resolveMessageModel, estimateUsage, estimatePromptChars as estimatePromptCharsFn } from './orchestrator/usage.js';
import { publishFsChange } from './orchestrator/fs-change.js';
import type { SteerRequeueResult } from './steering/apply.js';
import { saveAssistantMessage, getAssistantSecrets, resolveAssistantStatus } from './orchestrator/persistence.js';
// ADR-095 (шаг O9a): запись в историю по ходу (результаты вызовов/шага, метка
// хода, прерванная генерация, лимит вывода, state-сообщение смены режима).
import {
  appendModeChangeState,
  appendOutputLimitNotice,
  appendOutputLimitStopRecord,
  cancelTurnQuestions,
  handleInterruptedGeneration,
  markTurnUserMessage,
  persistStepToolResults,
  persistToolResult,
} from './orchestrator/persistence-turn.js';
// ADR-095 (шаг O1): единственная сборка `ToolContext` вызова тула — вынесена
// вместе со своими входами (`ToolContextDeps`). `resolveWorkspaceSubPath` —
// публичная точка входа фасада, реализация переехала туда же.
import { buildToolContext } from './orchestrator/tool-context.js';
// ADR-118 §1/§4: единая точка публикации `turn.*`/`step.*`/`part.*` и
// детерминированных идентификаторов частей (`msg:text:N`, `callId`).
import { publishTurnFinished, publishTurnStarted } from './orchestrator/turn-events.js';
import { wrapWithGateway, getProvider, routeProvider, modelGroupTurnKey } from './orchestrator/routing.js';;
// ACL модели: тот же резолвер доступа, что у HTTP-приёма, WS-канала и тула `task`.
import { type ModelAccessHolder, type ModelAccessPrincipal } from '../models/model-access.js';
// ADR-156: модель-группы (балансиры) — резолв варианта на границе хода.
import type { ModelGroupAttemptsTracker, ModelGroupPairKey, ModelGroupResolution } from '../models/model-groups.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from './orchestrator/max-output.js';
import { sessionMessagesToLlm as sessionMessagesToLlmFn, type CurrentModelPair, type LlmHistoryOptions } from './orchestrator/prompt-info.js';
import { publishLocalCompletion as publishLocalCompletionFn, finishLocalCommand as finishLocalCommandFn } from './orchestrator/commands.js';
import { handleDebugSystemMessage as handleDebugSystemMessageFn } from './orchestrator/debug.js';
import { handleSummarization as handleSummarizationFn } from './orchestrator/summarization.js';
import { runProcessFinalize } from './orchestrator/phases/process-finalize.js';
import { runProcessSetup, type MemoryContextEntry } from './orchestrator/phases/process-setup.js';
// ADR-095 (шаг O2): первая фаза цикла Tool Use — подготовка шага хода.
import { runToolLoopPrepare } from './orchestrator/phases/tool-loop-prepare.js';
// ADR-095 (шаг O3): пролог хода — принципал/проект/права/профили и ранние выходы.
import { runToolLoopStart } from './orchestrator/phases/tool-loop-start.js';
// ADR-095 (шаг O4a): состояние хода — единый объект накоплений (`st`).
import { createToolLoopState } from './orchestrator/tool-loop/cycle-state.js';
// ADR-095 (шаг O4b): вызов провайдера и стрим шага — ресурсы шага, окно
// контекста, накопление ответа и классификация исхода вызова.
import { runToolLoopCall } from './orchestrator/phases/tool-loop-call.js';
// ADR-095 (шаг O6): исход шага — persist шага/сообщения, публикации закрытия
// шага и хода, лимит вывода и фоллбеки; решение исполняет тело цикла.
import { runToolLoopOutcome } from './orchestrator/phases/tool-loop-outcome.js';
import type { AnalyticsRecorder } from '../analytics/recorder.js';
// ADR-095 (шаг O5a): исполнение батча тулов шага — план вызовов, права и
// подтверждения, исполнение и фиксация результатов (модули `tool-loop-*`).

import { runToolLoopExecute } from './orchestrator/phases/tool-loop-execute.js';

// ADR-095 (шаг O5b-1): ранний путь ввода — `/`-команды, `$name`-скиллы и
// `!name`-скрипты — вынесен вместе со своими хелперами (ADR-126).
import { handleCommand, handleDollarSkills, handleScriptRun } from './orchestrator/command-handlers.js';
// ADR-095 (шаг O5b-2): восстановление открытых tool-вызовов в начале хода
// (ADR-155) — доменные резолверы, переисполнение и tombstone.
import { repairOpenCalls } from './orchestrator/resume-open-calls.js';


// ADR-095 (шаг O8b): сборщики зависимостей швов вынесены (тонкие делегаты ниже).
import { type AttachmentCaches, type OrchestratorDepsSource, type ProtectedPathsCache } from './orchestrator/deps-wiring.js';
import { bindSource } from './orchestrator/deps-wiring.js';
// ADR-095 (шаг O9b): медиа и вложения — порты, инъекция, шов доставки и сжатие
// контекста посреди хода.
import {
  attachmentsDroppedTemplate,
  getAttachmentHydrateDeps,
  getAttachmentService,
  injectToolAttachments,
  prepareRequestMedia,
  recordDeriveUsage,
  resolveAttachmentBlobs,
  tryMidTurnCompression,
  tryOverflowRecovery,
} from './orchestrator/media.js';
// ADR-095 (шаг O9c): права и гранты — принципал хода, превью подтверждения,
// форма правил и выдача сессионного allow, фиксация пары модели хода.
import {
  applySessionModelPair,
  buildPermissionPreviewForTool,
  grantRestoredSessionAllow,
  grantSessionToolAllow as grantSessionToolAllowFn,
  resolveToolPrincipal,
} from './orchestrator/grants.js';
// ADR-095 (шаг O9d): контекст, overflow и steering — проверка окна, ручная
// компактизация, предупреждение о заполненности, остановка по бюджету и
// применение инъекций на границе шага.
import {
  applyBudgetStop,
  applySteerInjectionsFlow,
  checkContextFit as checkContextFitFn,
  compactSessionContext as compactSessionContextFn,
  publishContextLimitWarning,
  resolveContextFitReserve,
} from './orchestrator/context-flow.js';
// ADR-095 (шаг O9e): промпт и композер — сборка `ComposerContext`, выборка
// инструментов, проектные инструкции и read-only диагностика промпта.
import {
  buildComposerContext,
  buildToolSelection,
  collectComposerMcpServers,
  getPromptInfo as getPromptInfoFn,
  instructionsInjectionPolicy,
  resolveProjectInstructions,
} from './orchestrator/prompt.js';
// ADR-095 (шаг O9e/O9f): предикаты доступности, MCP-скоуп, сессионные хелперы,
// резолверы прав/проекта и терминальный исход хода — `orchestrator/misc.ts`.
import {
  calibrateTokenRatio,
  collectSkillsCatalog,
  collectUnavailableTools,
  effectivePermission,
  findForbiddenModelAccess,
  getProtectedPaths,
  getProtectedPathsEnabled,
  handleSessionLlmFailure,
  interviewEligible,
  loadProject,
  loadTokenRatio,
  recordAuxUsageForSession,
  resolveActiveMcpServers,
  resolveAgentDefinition,
  resolveEffectiveAgentRole,
  resolveMcpDecisions,
  resolveMcpServers,
  resolveSchedulerActive,
  schedulerCurrentTurn,
  securityMessage,
  skillScopeFor,
} from './orchestrator/misc.js';
// ADR-095 (шаг O9f): авто-именование сессии — `orchestrator/auto-title.ts`.
import { autoTitleAfterEarlyResponse, maybeAutoTitle, regenerateTitle } from './orchestrator/auto-title.js';
// ADR-095 (шаг O9f): обфускация и аудит исполнений — `orchestrator/security.ts`.
import {
  buildCommandAuditBase,
  buildCommandPolicyInput,
  getObfuscationMap,
  obfuscateUserMessageForHistory,
} from './orchestrator/security.js';
// ADR-095 (шаг O9f): ожидания подтверждения — `orchestrator/approvals.ts`.
import {
  answerRestoredApproval,
  clearPendingApproval,
  grantSessionToolAllow,
  holdPendingApproval,
  isOpenToolCall,
  listPendingApprovalCounts,
  listPendingApprovals,
  resolvePendingApproval,
  restorePendingApprovals,
} from './orchestrator/approvals.js';
import { buildCommandHandlerDeps, buildDebugSystemMessageDeps, buildFinishLocalCommandDeps, buildPersistenceDeps, buildProcessFinalizeDeps, buildProcessSetupDeps, buildRepairOpenCallsDeps, buildRoutingDeps, buildSubagentResumeDepsSource, buildSummarizationDeps, buildToolContextDeps, buildToolLoopCallDeps, buildToolLoopExecuteDeps, buildToolLoopOutcomeDeps, buildToolLoopPrepareDeps, buildToolLoopStartDeps } from './orchestrator/deps-wiring-turn.js';
// ADR-095 (шаг O9f): gateway-обвязка — `orchestrator/gateway.ts`.
import { decisionGatewayFactory, optimizerGatewayHooks, poolGatewayFactory } from './orchestrator/gateway.js';
// ADR-095 (шаг O9f): резолверы рабочего каталога — `orchestrator/workspace.ts`.
import { resolveProjectWorkspace, resolveSessionWorkingDir, resolveWorkingDir } from './orchestrator/workspace.js';


import type { OrchestratorOptions } from './orchestrator/options.js';
import type {
  InstructionsTurnMemoEntry,
  ModelPricing,
  PermissionGrantTrigger,
  ProcessMessageResult,
  PromptDiagnostics,
  RestoredApprovalOutcome,
} from './orchestrator/types.js';

// ADR-095 (шаг O8a): типы и публичные объявления вынесены в
// `orchestrator/types.ts`; реэкспорт сохраняет прежнюю публичную поверхность
// модуля (`core/src/index.ts`, `server/app/*`, тесты) — те же имена, те же
// сигнатуры.
export type { OrchestratorOptions } from './orchestrator/options.js';
export type {
  AssistantMessageStatus,
  MemoryContextEntry,
  ModelPricing,
  PermissionGrantTrigger,
  ProcessMessageResult,
  PromptDiagnostics,
  RepairOpenCallsTurnInput,
  RestoredApprovalOutcome,
  ToolContextInput,
} from './orchestrator/types.js';

/**
 * PROP-135 Ф4b-2b-2a: относительный путь рабочего каталога внутри корня
 * workspace'ов — `workspaceSubPath` для provisioner'а (per-project монтирование
 * PVC: пул видит **только** каталог проекта, а не весь том).
 *
 * Возвращается путь в posix-виде (`proj-slug`, `proj-slug/.worktrees/feature`) —
 * ровно то, что принимает provisioner (`isValidWorkspaceSubPath`: без
 * абсолютного пути, `..`, `.`, пустых сегментов и обратных слэшей).
 *
 * `undefined` — subPath не задаём, provisioner смонтирует PVC целиком. Это
 * ограничение standalone: каталог проекта там выбирается вручную и может лежать
 * вне `workspacesRoot` (managed всегда создаёт проект под корнем, worktree —
 * `{workspacesRoot}/.worktrees/<id>`). Отдавать наружу абсолютный путь нельзя —
 * вне корня он означал бы чужой каталог на томе.
 *
 * Правило — **одно** на всех: ход сессии и терминал
 * (`server/app/terminal-port.ts`).
 *
 * ADR-095 (шаг O8a): реализация живёт рядом со сборкой `ToolContext`
 * (`orchestrator/tool-context.ts`) — там же её читает порт исполнения; здесь —
 * публичная точка входа фасада (реэкспорт без обёртки).
 */
export { resolveWorkspaceSubPath } from './orchestrator/tool-context.js';

/**
 * Предел обхода дерева сессий при поиске открытого вызова под восстановленное
 * ожидание подтверждения (ADR-155, аддендум B2).
 *
 * **Только legacy-путь** (записи ожиданий без `callSessionId`, опубликованные до
 * миграции 056): у новых записей владелец истории известен, и обход не нужен.
 *
 * Глубина вложенности саб-агентов ограничена отдельно (`agents.subagentDepth`),
 * здесь — предохранитель от зацикливания на повреждённых данных (`parentId` на
 * себя); реальные деревья на порядки мельче.
 */


/**
 * Дефолтная секция `security` (когда `OrchestratorOptions.securityConfig` не
 * задан). Значения — дефолты схемы `securityConfigSchema`, включая
 * `commandAudit` (PROP-136: журнал исполнений выключен, если не включён явно).
 */
function defaultSecurityConfig(): SecurityConfig {
  return {
    promptInjection: { enabled: true, wrapContent: true, mode: 'flag' },
    protectedPaths: { enabled: true },
    secretKey: '',
    commandAudit: { enabled: false, retentionDays: DEFAULT_COMMAND_AUDIT_RETENTION_DAYS, path: '' },
    // PROP-136b: зеркальный чекер команд — выключен (провайдер не создаётся,
    // поведение прежнее); приходит через `OrchestratorOptions.commandPolicy`.
    commandPolicy: {
      enabled: false,
      provider: 'http',
      url: '',
      tokenSecret: '',
      failMode: 'open',
      timeoutMs: 2_000,
      opaPath: '/v1/data/synth/exec/decision',
    },
  };
}

/**
 * Подготовленный resume-прогон дочерней сессии (`_beginSubagentResumeRun`):
 * `streamId`/сигнал отмены для прогона и идемпотентное завершение.
 */
/**
 * ChatOrchestrator — единый оркестратор обработки чат-сообщений.
 * Предоставляет processMessage callback для QueueProcessor.
 */

export class ChatOrchestrator {
  private readonly _sessionManager: SessionManager;
  private readonly _eventBus: EventBus;
  /**
   * ADR-155 п. 4/6: сессии, по которым сейчас идёт доигрывание открытых
   * `task`-вызовов.
   *
   * Защита от двойного доигрывания внутри процесса: boot (`resume-main`) и
   * ручное «Продолжить» (`POST /:id/recovery/retry`) могут прийти одновременно,
   * и второй проход записал бы **второй** tool-результат на тот же
   * `tool_call_id` (протокол требует ровно один). Мультиреплика — вне объёма
   * (ADR-149 «Границы»).
   */
  private readonly _replayInFlight = new Set<string>();
  /** ADR-030: шина хуков жизненного цикла (null — эмиты не выполняются). */
  private readonly _hooks: HookBus | null;
  private readonly _contextBuilder: ContextBuilder;
  private readonly _providerLoader: (name: string) => SharedProviderConfig | null;
  private readonly _optimizer: ContextOptimizer | null;
  private readonly _modelPriceLoader: ((modelName: string) => ModelPricing | null) | null;
  private readonly _toolRegistry: ToolRegistry | null;
  private readonly _agentRegistry: AgentRegistry | null;
  /** Порт стора агентов для тулов `synth_agent_*` (null — тулы недоступны). */
  private readonly _agentStore: DocumentRepository<AgentDefinition> | null;
  /** ADR-091/ADR-092: зависимости тулов обслуживания инстанса (null — нет). */
  private readonly _maintenance: MaintenanceToolsDeps | null;
  /** ADR-092: прокладка тулов сессий инстанса (null — тулы недоступны). */
  private readonly _sessionControl: SessionControlDeps | null;
  /**
   * Прокладка тулов диагностики сессии (`synth_session_inspect`,
   * `synth_permission_journal`, `synth_session_pending`,
   * `synth_session_history`) — порты журнала/ожиданий и база правил инстанса.
   * `null` — тулы ответят `diagnostics.tool.deps_unavailable`.
   */
  private readonly _diagnostics: DiagnosticsDeps | null;
  /**
   * Роли, для которых уже предупреждали о фоллбеке на агента по умолчанию
   * (`_resolveAgentDefinition`): у старых сессий `settings.agentRole` может
   * ссылаться на удалённую роль (алиасы прежнего набора — `pm` → `leader` —
   * сюда не попадают: они резолвятся штатно), и предупреждение не должно
   * литься в лог на каждом ходе.
   */
  private readonly _warnedUnknownAgentRoles = new Set<string>();
  private readonly _mcpManager: McpManager | null;
  /** Workstream A1: клиент удалённого backend (гибрид) для тулов. */
  private readonly _getRemoteClient: (() => RemoteBackendClient | null) | null;
  /** Workstream A1: реестр MCP и снимок инстанса для read-only тулов. */
  private readonly _mcpRegistry: McpRegistryRepository | null;
  /** PROP-145: порт секретов vault для write-тулов реестра MCP. */
  private readonly _vaultSecrets: VaultSecretRepository | null;
  /**
   * ADR-151: источники обратного индекса ссылок на записи vault
   * (`synth_secret_refs`/`synth_secret_delete`).
   */
  private readonly _secretRefs: VaultSecretRefSources | undefined;
  /**
   * PROP-145 (фаза 4b)/ADR-151: журнал безопасности (авто-захват обфускации и
   * мутации vault из тулов `synth_secret_*`).
   */
  private readonly _securityAudit: SecurityAuditRepository | undefined;
  /** PROP-145 (фаза 5d): сужающий слой Authority для `canUseSecret`. */
  private readonly _secretAuthority: SecretUseAuthorityGate | undefined;
  private readonly _getMcpNetworkPolicy: (() => Promise<McpNetworkPolicy | undefined>) | null;
  private readonly _instanceMeta: InstanceRuntimeMeta | null;
  private readonly _cancellationTokens = new Map<string, CancellationToken>();
  private readonly _router: ModelRouter | null;
  private readonly _routerConfig: RouterConfig | null;
  /** ADR-084: конфиг decision-слоя (runtime-изменяемая, гейт микро-каскада). */
  private _decisionConfig: DecisionConfig | null;
  private readonly _microPipeline: MicroPipeline | null;
  private readonly _contextConfig: ContextFileRepository | null;
  private readonly _projectStore: ProjectStoreLike | null;
  /** Онбординг: хранилище профилей (тул `profile_update`, сохранение интервью). */
  private readonly _profilesStore: ProfileStore | null;
  /** ADR-076 §T6: хранилище SSH-ключей (сетевые git-тулы); null — без dataDir. */
  private readonly _sshKeyStore: SSHKeyRepository | null;
  /**
   * PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер
   * (runtime-настройка применяется без рестарта). null — режим не задан,
   * тогда ключи в окружение команд не выдаются (fail-closed, `tools`).
   */
  private readonly _getSshMode: (() => SshMode) | null;
  private readonly _gitService: GitService;
  /** Таймауты git-тулов по классу операции (ADR-076; `undefined` — дефолт тула). */
  private readonly _gitLocalTimeoutMs: number | undefined;
  private readonly _gitNetworkTimeoutMs: number | undefined;
  /** Общий предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`). */
  private readonly _toolOutputLimits: { maxLines: number; maxBytes: number } | undefined;
  private readonly _workspaceManaged: boolean;
  private readonly _getWorkspaceOutsideRootPolicy:
    | (() => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>)
    | null;
  private readonly _composer: SystemPromptComposer;
  private readonly _defaultWorkingDir: string;
  private readonly _workspacesRoot: string;
  private _permissionConfig: PermissionConfig;
  /**
   * PROP-136 (слайс 136a): append-only журнал исполнений команд. Не задан —
   * аудита нет (поведение прежнее).
   */
  private readonly _commandAudit: OrchestratorOptions['commandAudit'] | null;
  /**
   * PROP-136b (слайс 136b-2a): зеркальный чекер команд. Не задан — проверки нет
   * (поведение прежнее, `decidedBy: 'permission'`).
   */
  private readonly _commandPolicy: CommandPolicyProvider | null;
  private readonly _approvalManager: PermissionApprovalManager;
  /**
   * ADR-029/ADR-155 (аддендум B2): **отдельное хранилище** ожиданий
   * подтверждения — то же, что получает менеджер ожиданий оркестратора.
   *
   * Прокидывается в прогон саб-агента (`ToolContext.extra`): ask'ы ребёнка
   * публикуются в сессию родителя, и без хранилища их durable-копии не
   * существовало бы — после рестарта ожидание ребёнка нечем перевзвести, и
   * открытый вызов закрывался бы tombstone'ом вместо доигрывания.
   */
  private readonly _pendingApprovalRepository: PendingApprovalRepository | null;
  /**
   * Журнал решений по подтверждениям прав (`scope:'permission'`): шов
   * исполнения (`createPermissionAuditSink`). Не задан — журнала нет.
   */
  private readonly _permissionAudit: PermissionAuditSink | null;
  private readonly _defaultPlanMode: PlanMode;
  /**
   * Секция `session.autoTitle` — авто-именование сессии (ранний триггер:
   * сразу после подготовки запроса, до `turn.started`).
   */
  private readonly _autoTitle: AutoTitleConfig;
  private _securityConfig: SecurityConfig;
  private readonly _dictionaryStore: DictionaryRepository;
  private _gatewayConfig: LLMGatewayConfig | null;
  private _obfMapStore: ObfuscationMapStore | null;
  /**
   * PROP-145 (шаг 4a): кэш значений доступных сессии секретов vault.
   *
   * Живёт независимо от тумблера gateway (это свойство vault, а не обфускации):
   * по нему guard маскирует значения из vault и пишет **ссылку** вместо
   * значения, а деобфускация (`ObfuscationMapStore`) по ссылке получает
   * значение обратно. `null` — порт секретов не подключён: работает только
   * паттерн-детект (прежнее поведение).
   */
  private readonly _secretValues: SecretValuesCache | null;
  /**
   * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
   *
   * Настройка — секция `security.obfuscation` (стартовая, инвариант 24):
   * применяется при сборке оркестратора, runtime-тумблера нет. `null` — порт
   * секретов не подключён: значение остаётся в legacy-карте (прежнее поведение).
   */
  private readonly _secretAutoCapture: SecretAutoCapture | null;
  private _gatewayAudit: AuditLogger | null;
  private _gatewayRateLimiter: RateLimiter | null;
  private readonly _gatewayPatternStore: SecretPatternRepository | null;
  /** ADR-094: реестр метрик (LLM-вызовы; временные метрики подключаются приложением). */
  private readonly _metrics: MetricsRegistry | null;
  /** Планировщик обращений к провайдерам (п.9): реестр загрузки (не задан — без ограничения). */
  private readonly _loadRegistry: ProviderLoadRegistry | null;
  /** ADR-156: окно здоровья вариантов модель-групп (записывается швом gateway). */
  private readonly _modelGroupHealth:
    | { record(provider: string, model: string, outcome: 'ok' | 'fail'): void }
    | null;
  /** ADR-107: телеметрия блоков памяти в промпте хода (метрики `synth_memory_context_*`). */
  private readonly _onMemoryContext: ((entries: readonly MemoryContextEntry[]) => void) | undefined;
  /** ADR-160: реестр активных провайдеров памяти (политика проекта). */
  private readonly _memoryProviderRegistry: MemoryProviderRegistry;
  /** ADR-160: инстансный дефолт провайдера памяти (`plugins.memory.defaultProvider`). */
  private readonly _memoryDefaultProvider: string;
  /** ADR-106 Ф1: шов shadow-наблюдения Authority-слоя (не меняет решения прав). */
  private readonly _authorityShadow: AuthorityShadowHook | undefined;
  /** ADR-106 Ф2: шов решения Authority-слоя (считает, журналит и применяет). */
  private readonly _authorityGate: AuthorityGateHook | undefined;
  /**
   * ADR-090: реестр фильтров LLM-вызовов (мутабельный;
   * общий для всех gateway-точек — см. `getLlmFilters()`).
   */
  private readonly _llmFilters: LlmFilterRegistry;
  /** Бюджет символов на блок плагина; мутабелен (runtime-настройка). */
  private _promptBlockMaxChars: number | undefined;
  private readonly _dataDir: string;
  /**
   * ADR-115/ADR-116: blob-порт для гидратации вложений (инъекция из контекста
   * хранения). `null` — порт не передан: фоллбэк по `dataDir` собирается
   * лениво в `_getAttachmentHydrateDeps` (не создаём каталог данных в
   * конструкторе).
   */
  private readonly _blobs: BlobStore | null;
  /**
   * ADR-115: модальности модели из её конфига (`ModelConfig.modalities` —
   * каталог провайдера или ручной override). `undefined` — у модели значение
   * не задано (модальности неизвестны): вложения не фильтруются.
   */
  private readonly _resolveModalities: ((providerName: string, modelId: string) => AttachmentModality[] | undefined) | null;
  /**
   * Совместимость протокола по каталогу (provider+model); `undefined` —
   * автоопределение в провайдере эвристиками.
   */
  private readonly _resolveModelCompatibility: ((providerName: string, modelId: string) => ModelCompatibility | undefined) | null;
  /** Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`). */
  private readonly _resolveModelMaxOutputTokens: ((providerName: string, modelId: string) => number | undefined) | null;
  /** Окно контекста модели из каталога — fallback для `num_ctx` (см. `resolveNumCtx`). */
  private readonly _resolveContextWindow: ((modelId: string) => number) | null;
  /** Доступность провайдера по каталогу (`disabled` — отключён). */
  private readonly _providerAvailability: ((name: string) => 'ok' | 'missing' | 'disabled') | null;
  /** Включённость модели по каталогу (`false` — отключена). */
  private readonly _resolveModelEnabled: ((providerName: string, modelId: string) => boolean | undefined) | null;
  /** ACL модели по каталогу (`ModelConfig.access`); `null` — проверки нет. */
  private readonly _resolveModelAccess: ((providerName: string, modelId: string) => ModelAccessHolder | null | undefined) | null;
  /** Принципал владельца сессии для ACL модели (`null` — владельца нет). */
  private readonly _resolveModelAccessPrincipal: ((session: Session, message?: Message) => Promise<ModelAccessPrincipal | null | undefined> | ModelAccessPrincipal | null | undefined) | null;
  /** Провайдеры каталога с моделью такого имени — резолв пары агента (этап «модель агента»). */
  private readonly _resolveModelProviders: ((modelName: string) => string[]) | null;
  /**
   * ADR-156: резолв варианта модель-группы (балансира). `null` — группы не
   * разрешаются (сессии с `settings.modelGroup` идут прежним путём).
   */
  private readonly _resolveModelGroupVariant:
    | ((args: {
      groupId: string;
      session: Session;
      exclude?: readonly ModelGroupPairKey[];
    }) => Promise<ModelGroupResolution> | ModelGroupResolution)
    | null;
  /**
   * ADR-156: реестр опробованных в ходу вариантов (failover на повторе шага).
   * `null` — failover не работает (поведение прежних версий).
   */
  private readonly _modelGroupAttempts: ModelGroupAttemptsTracker | null;
  /** `llm.maxTokens` — дефолт лимита вывода (`0`/не задан — константа ядра). */
  private readonly _defaultMaxOutputTokens: number;
  /**
   * ADR-115: live-конфиг вложений (runtime-настройки поверх config).
   * `undefined` — резолвер не задан: `workspaceFallback` считается включённым
   * (поведение по умолчанию), материализация отброшенных вложений выполняется.
   */
  private readonly _attachmentsConfig?: () => AttachmentsConfig;
  /**
   * Политика ограничения контекстного окна (live). `undefined` — `warn`
   * (сервер только предупреждает, блокировки нет).
   */
  private readonly _contextWindowPolicy?: () => ContextWindowPolicy;
  /**
   * ADR-115: каталог моделей инстанса для агента (`list_models`).
   * `undefined` — резолвер не задан: тул отвечает
   * `models.list.deps_unavailable` (дампа каталога «из ниоткуда» нет).
   */
  private readonly _listModels?: () => Promise<ModelConfig[]>;
  /**
   * ADR-115: ленивые кэши портов вложений (гидратация, сервис вложений,
   * blob-порт обработки). Один объект на инстанс — снимок полей фасада
   * (`_depsSource()`) создаётся на каждый вызов, поэтому кэш живёт здесь
   * (ADR-095 шаг O9b: сами порты — `orchestrator/media.ts`).
   */
  private readonly _attachmentCaches: AttachmentCaches = {
    hydrateDeps: null,
    service: null,
    blobs: null,
  };
  /** Путь к JSONL полного лога запросов/ответов LLM (передаётся в GatewayProvider). */
  private readonly _gatewayPayloadLogPath: string | undefined;
  /** Внешний audit-logger (backend/runner) — переиспользуется при live-включении gateway. */
  private readonly _gatewayAuditExternal: AuditLogger | null;
  /** ADR-070 §2.2: политика prompt-cache (auto | none) из config llm.cache. */
  private readonly _cachePolicy: CachePolicy;
  /** ADR-071 §2.3: глобальная политика включения встроенных инструментов (runtime-изменяемая). */
  private _toolsPolicy: ToolsPolicy;
  /** ADR-071 §2.3: глобальная политика включения MCP-инструментов (runtime-изменяемая). */
  private _mcpPolicy: ToolsPolicy;
  /** Режим предъявления инструментов (`tools.mode`, дефолт `auto`). */
  private _toolsMode: ToolsMode;
  /** Порог `auto` (`tools.modeThreshold`, дефолт 50 000 токенов). */
  private _toolsModeThreshold: number;
  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`, дефолт 30). */
  private _toolsMaxLoaded: number;
  /** ADR-071 §2.6: instance-wide отключение инструментов (runtime-изменяемая, admin). */
  private _toolsDisabled: ToolsDisabledConfig;
  /** ADR-126 §11: системный hard-gate скиллов (runtime-изменяемая, admin). */
  private _skillsDisabled: SkillsDisabledRequest;
  /** ADR-070 §2.9.1: доступность внешних программ окружения (runtime-изменяемая). */
  private _runtimeDeps: RuntimeDeps;
  /**
   * ADR-077: порт исполнения команд (inline по умолчанию; в split-режиме —
   * удалённый исполнитель). Режим — параметр запуска процесса, поэтому порт
   * задаётся при сборке приложения и не переинициализируется на лету.
   */
  private readonly _executionPort: ExecutionPort;
  /**
   * PROP-135 Ф4a: роутер портов исполнения (профиль сессии → порт).
   *
   * Не задан — роутер отдаёт instance-порт (`_executionPort`), поведение
   * прежнее. Instance-level потребление порта (inline-shell, медиа-раннер,
   * worktree/process/MCP, детект зависимостей) остаётся на `_executionPort` —
   * профильный порт получают только тулы хода.
   */
  private readonly _executionRouter: ExecutionRouter;
  /**
   * ADR-135/PROP-135: вид среды исполнения (`inline` / `remote-instance` /
   * `remote-project`) — выведен из эффективной секции `execution` при сборке
   * оркестратора. Константа процесса (топология — параметр запуска).
   */
  private readonly _environmentKind: ExecutionEnvironmentKind;
  /**
   * PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула для вызовов
   * MCP-инструментов исполнителя. `undefined` — вызовы идут с инстанс-пула.
   */
  private readonly _executorMcpResolvePool: ExecutorMcpPoolResolver | undefined;
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (снимок `execution.remote` на
   * старте). `undefined` — роутер не знает каталога (`inline`/instance-пул):
   * binding работает без проверки существования профиля.
   */
  private readonly _executionProfileCatalog: ExecutionProfileCatalog | undefined;
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей (снимок
   * `execution.remote.browserProfiles`/`browserProfile`). `undefined` — каталог
   * неизвестен (`inline`/instance-пул): binding не проверяет существование.
   */
  private readonly _browserProfileCatalog: ExecutionProfileCatalog | undefined;
  /** ADR-071 §2.6: загрузчик chars-per-token модели (калибровка). */
  private readonly _tokenRatioLoader: ((model: string) => Promise<number | undefined>) | undefined;
  /** ADR-071 §2.6: сохранение калибровки chars-per-token после ответа. */
  private readonly _onTokenRatioCalibrated: ((model: string, ratio: number) => void | Promise<void>) | undefined;
  /** ADR-126 §5: рантайм скиллов (каталог промпта + тул `skill`). */
  private readonly _skillRuntime: SkillRuntime | null;
  /** ADR-126 §1: рантайм `/`-команд (резолвинг до LLM). */
  private readonly _commandRuntime: CommandRuntime | null;
  /** ADR-089: late-bound funnel создания сессий для тула `task` (null — не задан). */
  private readonly _getRequestSessionService: (() => RequestSessionService | undefined) | null;
  /** ADR-101/ADR-051: late-bound рантайм автоматизации (null — не задан). */
  private readonly _getAutomationRuntime: (() => AutomationRuntime | undefined) | null;
  /** ADR-051: late-bound резолвер активности расписания в сессии (null — не задан). */
  private readonly _isSchedulerActive: ((sessionId: string) => Promise<boolean>) | null;
  /**
   * «Стоп»: late-bound проверка персистентного флага `status.cancelRequested`
   * (null — не задан). Позволяет прервать длинный многоитерационный прогон на
   * границе цикла Tool Use даже без живого cancelToken (backoff/гонка).
   */
  private readonly _isCancelRequested: ((sessionId: string) => Promise<boolean>) | null;
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (null — не задан).
   */
  private readonly _questionService: QuestionService | null;
  /**
   * Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов (null — не задан:
   * фоновый запуск саб-агента недоступен).
   */
  private readonly _backgroundService: BackgroundRunService | null;
  /**
   * PROP-132 (Ф5): сервис интерактивных терминалов (null — не задан: тулы
   * `terminal_*` недоступны, `terminal.tool.deps_unavailable`).
   */
  private readonly _terminalService: TerminalService | null;
  /**
   * PROP-141 (Часть D): late-bound доступ к сервису переноса сессии
   * (null — сервис не задан).
   */
  private readonly _getMoveService: (() => SessionMoveService | undefined) | null;
  /**
   * PROP-141 (этап 6): late-bound доступ к движку таймеров/будильников
   * (null — сервис не задан: тулы `timer`/`alarm` недоступны).
   */
  private readonly _getTimerService: (() => TimerService | undefined) | null;
  /**
   * PROP-141 (этап 6): порт реестра таймеров (null — не задан).
   */
  private readonly _timerRepository: TimerRepository | null;
  /**
   * ADR-104 × ADR-111/ADR-113: возврат остатка steer-очереди в обычную очередь
   * (ни ввод пользователя, ни уведомления фоновых прогонов не теряются).
   * `null` — не задан (локальный возврат без автозапуска).
   */
  private readonly _requeueSteerMessages:
    ((sessionId: string, messages: Message[], opts: { autostart: boolean }) => Promise<SteerRequeueResult | void>) | null;
  /**
   * ADR-111 §detach: реестр активных (блокирующих) прогонов сессии —
   * `POST /api/v2/sessions/:id/background` переводит их в фон.
   *
   * Живёт в памяти процесса control plane (хэндл detach непереносим; PROP-105 —
   * будущее). Один экземпляр на оркестратор: `task` регистрирует хэндл, роут
   * зовёт `detachAll`.
   */
  readonly activeRuns = new ActiveRunRegistry();
  /** Этап 1 roadmap 0.13 (блок 4): фоновые прогоны разрешены инстансом. */
  private readonly _backgroundEnabled: boolean;
  /** Живой геттер мастер-выключателя фоновой работы (не задан — снимок). */
  private readonly _getBackgroundEnabled?: () => boolean;
  /** Предохранитель по объёму промпта саб-агента (0 — без ограничения). */
  private readonly _subagentMaxInputTokens: number;
  private readonly _getSubagentMaxInputTokens?: () => number;
  /** Лимит глубины вложенности саб-агентов (0 — без ограничения). */
  private readonly _subagentDepth: number;
  /**
   * ADR-149: резолвер бюджета автовозобновления хода — **тот же** источник, что у
   * boot-recovery (собирает `server/app/deps.ts`, `resolveRecoveryBudgetFrom`).
   *
   * Пробрасывается в `TaskExtra` тула `task`: провал саб-агента с retryable-
   * причиной делает одну авто-попытку возобновления. Не задан (managed-backend
   * без проводки) — авто-возобновление выключено (fail-open на прежнее
   * поведение).
   */
  private readonly _getRecoveryBudget?: () => RecoveryBudgetConfig;
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`): `soft` — сообщение
   * `tool.doom_loop` и продолжение хода, `hard` — терминальная остановка
   * (`reason: 'internal'`, «Продолжить» у человека).
   */
  private readonly _doomLoopMode: DoomLoopMode;
  /**
   * Пакет «индивидуальные параметры провайдера»: глобальный дефолт числа
   * попыток хода (`llm.maxRetries` из конфига инстанса) — реальный дефолт,
   * когда у записи провайдера нет `retry.maxAttempts`. Не задан — константа.
   */
  private readonly _llmMaxRetries?: number;
  /**
   * PROP-097 (блок 5b): сервис фоновых шелл-процессов (null — не задан:
   * режим `background: true` у `execute_shell` недоступен).
   */
  private readonly _processService: ProcessService | null;
  /**
   * ADR-126 §5: сервис реестра скриптов проекта (`null` — не задан: тулы
   * `script_list`/`script_run` недоступны).
   */
  private readonly _scriptService: ScriptService | null;
  /**
   * ADR-115: порт учёта ссылок на blob-объекты (`StorageContext.blobRefs`);
   * `null` — не задан (ссылка сообщения не пишется — best-effort).
   */
  private readonly _blobRefs: BlobRefRepository | null;
  /**
   * ADR-114: сервис worktree (null — не задан: тулы `git_worktree_*`
   * недоступны).
   */
  private readonly _worktreeService: WorktreeService | null;
  /**
   * Этап 1 roadmap 0.13 (блок 3): соответствие «ход (`streamId`) → сессия».
   *
   * Нужно для «Стопа»: `cancel(streamId)` знает только ход, а снимать открытые
   * вопросы нужно у сессии.
   */
  private readonly _streamSessions = new Map<string, string>();
  /** Шаг 2б: интервал персистентности частичного стрима (мс). */
  private readonly _streamPersistIntervalMs: number;
  /** ADR-069 Фаза 1: конфиг проектных инструкций (null — выключено/не задано). */
  private readonly _instructionsConfig: InstructionsConfig | null;
  /** ADR-069 Фаза 1: резолвер merged chain `AGENTS.md` (null — выключено). */
  private readonly _instructionsResolver: ProjectInstructionsResolver | null;
  /** ADR-069 §3.5/R5: мемоизация инструкций на время хода (последний ход на сессию). */
  private readonly _instructionsTurnMemo = new Map<string, InstructionsTurnMemoEntry>();
  /** ADR-069 Фаза 2b: lazy-догрузка вложенных инструкций в tool result. */
  private readonly _lazyInstructions: LazyInstructionsLoader | null;
  /** Реестр фактически использованных инструкций (для `GET /context/instructions/used`). */
  private readonly _instructionsUsage = new InstructionsUsageRegistry();

  /**
   * Снимок **фактически использованных** инструкций сессии (реестр движка) —
   * для `GET /api/v2/context/instructions/used` (таблица «Статистики» после
   * перезагрузки страницы: события не воспроизводятся).
   */
  getInstructionsUsage(sessionId: string): InstructionsUsageSnapshot | null {
    return this._instructionsUsage.get(sessionId);
  }
  /** ADR-069: live-резолвер instance-wide лимитов проектных инструкций. */
  private readonly _instructionsLimits: LiveInstructionsLimits | null;
  private _providerPool: ProviderPool | null;
  /**
   * Политика защищённых путей (СКВОЗНАЯ проверка файловых тулов + shell) —
   * ленивая загрузка с кэшем. Держатель, а не два поля: снимок полей фасада
   * (`_depsSource()`) создаётся на каждый вызов, поэтому мутация кэша в снимке
   * не пережила бы и одного обращения (тот же приём, что у `AttachmentCaches`).
   */
  private readonly _protectedPathsCache: ProtectedPathsCache = { policy: null, loaded: false };
  /** ADR-102: сборщик роллапов аналитики (`null` — запись выключена). */
  private readonly _analytics: AnalyticsRecorder | null;
  /** ADR-157: шов бюджета (граница шага + дельта-учёт); `null` — лимитов нет. */
  private readonly _budgets: Pick<BudgetGate, 'checkStep' | 'recordStepUsage'> | null;

  /** Публичный доступ к реестру агентов (для сериализации modeApplicable). */
  get agentRegistry(): AgentRegistry | null {
    return this._agentRegistry;
  }

  /**
   * ADR-095 (шаг O8b): снимок полей фасада для сборщиков зависимостей
   * (`orchestrator/deps-wiring*.ts`). Поля читаются в момент вызова сборщика —
   * ровно тогда же, когда их читал прежний сборщик; методы отдаются
   * привязанными (`bind`), поэтому `this` внутри них тот же.
   */
  private _depsSource(): OrchestratorDepsSource {
    return {
      activeRuns: this.activeRuns,
      agentRegistry: this._agentRegistry,
      agentStore: this._agentStore,
      analytics: this._analytics,
      appendOutputLimitNotice: bindSource(appendOutputLimitNotice, () => this._depsSource()),
      appendOutputLimitStopRecord: bindSource(appendOutputLimitStopRecord, () => this._depsSource()),
      applySessionModelPair: bindSource(applySessionModelPair, () => this._depsSource()),
      applySteerInjections: bindSource(applySteerInjectionsFlow, () => this._depsSource()),
      approvalManager: this._approvalManager,
      attachmentCaches: this._attachmentCaches,
      attachmentsConfig: this._attachmentsConfig,
      attachmentsDroppedTemplate: bindSource(attachmentsDroppedTemplate, () => this._depsSource()),
      authorityGate: this._authorityGate,
      authorityShadow: this._authorityShadow,
      autoTitle: this._autoTitle,
      autoTitleAfterEarlyResponse: bindSource(autoTitleAfterEarlyResponse, () => this._depsSource()),
      backgroundEnabled: this._backgroundEnabled,
      backgroundService: this._backgroundService,
      blobRefs: this._blobRefs,
      blobs: this._blobs,
      browserProfileCatalog: this._browserProfileCatalog,
      budgets: this._budgets,
      buildCommandAuditBase: bindSource(buildCommandAuditBase, () => this._depsSource()),
      buildCommandPolicyInput: bindSource(buildCommandPolicyInput, () => this._depsSource()),
      buildComposerContext: bindSource(buildComposerContext, () => this._depsSource()),
      buildPermissionPreview: bindSource(buildPermissionPreviewForTool, () => this._depsSource()),
      buildToolContext: (params) => buildToolContext(params, buildToolContextDeps(this._depsSource(), params.session, params.provider.type)),
      buildToolSelection: bindSource(buildToolSelection, () => this._depsSource()),
      cachePolicy: this._cachePolicy,
      calibrateTokenRatio: bindSource(calibrateTokenRatio, () => this._depsSource()),
      cancellationTokens: this._cancellationTokens,
      collectComposerMcpServers: bindSource(collectComposerMcpServers, () => this._depsSource()),
      collectSkillsCatalog: bindSource(collectSkillsCatalog, () => this._depsSource()),
      collectUnavailableTools: bindSource(collectUnavailableTools, () => this._depsSource()),
      commandAudit: this._commandAudit,
      commandPolicy: this._commandPolicy,
      commandRuntime: this._commandRuntime,
      composer: this._composer,
      computeMessageCost: (model, usage) => computeMessageCost(model, usage, this._modelPriceLoader),
      contextConfig: this._contextConfig,
      contextWindowPolicy: this._contextWindowPolicy,
      dataDir: this._dataDir,
      decisionConfig: this._decisionConfig,
      defaultMaxOutputTokens: this._defaultMaxOutputTokens,
      defaultPlanMode: this._defaultPlanMode,
      defaultWorkingDir: this._defaultWorkingDir,
      diagnostics: this._diagnostics,
      dictionaryStore: this._dictionaryStore,
      doomLoopMode: this._doomLoopMode,
      effectivePermission: bindSource(effectivePermission, () => this._depsSource()),
      environmentKind: this._environmentKind,
      estimatePromptChars: estimatePromptCharsFn,
      estimateUsage,
      eventBus: this._eventBus,
      executionPort: this._executionPort,
      executionProfileCatalog: this._executionProfileCatalog,
      executionRouter: this._executionRouter,
      findForbiddenModelAccess: bindSource(findForbiddenModelAccess, () => this._depsSource()),
      finishLocalCommand: (session, userMessage, publishChunk, output, streamId, command) =>
        finishLocalCommandFn(session, userMessage, publishChunk, output, streamId, command, buildFinishLocalCommandDeps(this._depsSource())),
      gatewayAudit: this._gatewayAudit,
      gatewayConfig: this._gatewayConfig,
      gatewayPatternStore: this._gatewayPatternStore,
      gatewayPayloadLogPath: this._gatewayPayloadLogPath,
      gatewayRateLimiter: this._gatewayRateLimiter,
      getAssistantSecrets: (sessionId, content) => getAssistantSecrets(sessionId, content, this._obfMapStore),
      getAttachmentHydrateDeps: bindSource(getAttachmentHydrateDeps, () => this._depsSource()),
      getAttachmentService: bindSource(getAttachmentService, () => this._depsSource()),
      getAutomationRuntime: this._getAutomationRuntime,
      getBackgroundEnabled: this._getBackgroundEnabled,
      getMcpNetworkPolicy: this._getMcpNetworkPolicy,
      getMoveService: this._getMoveService,
      getObfuscationMap: bindSource(getObfuscationMap, () => this._depsSource()),
      getProtectedPaths: bindSource(getProtectedPaths, () => this._depsSource()),
      getProtectedPathsEnabled: bindSource(getProtectedPathsEnabled, () => this._depsSource()),
      getProvider: (providerName, session, reasoningLevel, overrides) =>
        getProvider(providerName, session, reasoningLevel, buildRoutingDeps(this._depsSource()), overrides),
      getRecoveryBudget: this._getRecoveryBudget,
      getRemoteClient: this._getRemoteClient,
      getRequestSessionService: this._getRequestSessionService,
      getSshMode: this._getSshMode,
      getSubagentMaxInputTokens: this._getSubagentMaxInputTokens,
      getTimerService: this._getTimerService,
      getWorkspaceOutsideRootPolicy: this._getWorkspaceOutsideRootPolicy,
      gitLocalTimeoutMs: this._gitLocalTimeoutMs,
      gitNetworkTimeoutMs: this._gitNetworkTimeoutMs,
      gitService: this._gitService,
      grantRestoredSessionAllow: bindSource(grantRestoredSessionAllow, () => this._depsSource()),
      grantSessionAllowResolved: bindSource(grantSessionToolAllow, () => this._depsSource()),
      grantSessionToolAllow: bindSource(grantSessionToolAllowFn, () => this._depsSource()),
      handleCommand: (args) => handleCommand(args, buildCommandHandlerDeps(this._depsSource())),
      handleDebugSystemMessage: (session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt) =>
        handleDebugSystemMessageFn(session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt, buildDebugSystemMessageDeps(this._depsSource())),
      handleDollarSkills: (args) => handleDollarSkills(args, buildCommandHandlerDeps(this._depsSource())),
      handleInterruptedGeneration: bindSource(handleInterruptedGeneration, () => this._depsSource()),
      handleLlmFailure: bindSource(handleSessionLlmFailure, () => this._depsSource()),
      handleScriptRun: (args) => handleScriptRun(args, buildCommandHandlerDeps(this._depsSource())),
      handleSummarization: (session, message, signal, publishChunk, debugCollector, streamId, attempt) =>
        handleSummarizationFn(session, message, signal, publishChunk, debugCollector, streamId, attempt, buildSummarizationDeps(this._depsSource())),
      hooks: this._hooks,
      instanceMeta: this._instanceMeta,
      instructionsInjectionPolicy: bindSource(instructionsInjectionPolicy, () => this._depsSource()),
      instructionsResolver: this._instructionsResolver,
      instructionsTurnMemo: this._instructionsTurnMemo,
      instructionsLimits: this._instructionsLimits,
      interviewEligible: bindSource(interviewEligible, () => this._depsSource()),
      isBackgroundEnabled: this.isBackgroundEnabled.bind(this),
      isCancelRequested: this._isCancelRequested,
      isSchedulerActive: this._isSchedulerActive,
      lazyInstructions: this._lazyInstructions,
      instructionsUsage: this._instructionsUsage,
      listModels: this._listModels,
      llmFilters: this._llmFilters,
      llmMaxRetries: this._llmMaxRetries,
      loadProject: bindSource(loadProject, () => this._depsSource()),
      loadRegistry: this._loadRegistry,
      loadTokenRatio: bindSource(loadTokenRatio, () => this._depsSource()),
      maintenance: this._maintenance,
      mcpManager: this._mcpManager,
      mcpPolicy: this._mcpPolicy,
      mcpRegistry: this._mcpRegistry,
      metrics: this._metrics,
      microPipeline: this._microPipeline,
      modelGroupAttempts: this._modelGroupAttempts,
      modelGroupHealth: this._modelGroupHealth,
      modelPriceLoader: this._modelPriceLoader,
      obfMapStore: this._obfMapStore,
      obfuscateUserMessageForHistory: bindSource(obfuscateUserMessageForHistory, () => this._depsSource()),
      onMemoryContext: this._onMemoryContext,
      memoryProviders: this._memoryProviderRegistry,
      memoryDefaultProvider: this._memoryDefaultProvider,
      onTokenRatioCalibrated: this._onTokenRatioCalibrated,
      optimizer: this._optimizer,
      pendingApprovalRepository: this._pendingApprovalRepository,
      permissionAudit: this._permissionAudit,
      permissionConfig: this._permissionConfig,
      persistStepToolResults: bindSource(persistStepToolResults, () => this._depsSource()),
      persistToolResult: bindSource(persistToolResult, () => this._depsSource()),
      prepareRequestMedia: bindSource(prepareRequestMedia, () => this._depsSource()),
      processService: this._processService,
      profilesStore: this._profilesStore,
      projectStore: this._projectStore,
      promptBlockMaxChars: this._promptBlockMaxChars,
      protectedPathsCache: this._protectedPathsCache,
      providerAvailability: this._providerAvailability,
      providerLoader: this._providerLoader,
      publishFsChange: (session, toolName, toolResult, workingDir, args) =>
        publishFsChange(session, toolName, toolResult, workingDir, this._eventBus, args),
      publishLocalCompletion: publishLocalCompletionFn,
      questionService: this._questionService,
      recordAuxUsage: bindSource(recordAuxUsageForSession, () => this._depsSource()),
      recordDeriveUsage: bindSource(recordDeriveUsage, () => this._depsSource()),
      registerCancelToken: this.registerCancelToken.bind(this),
      repairOpenCalls: (turn) => repairOpenCalls(turn, buildRepairOpenCallsDeps(this._depsSource())),
      replayInFlight: this._replayInFlight,
      requeueSteerMessages: this._requeueSteerMessages,
      resolveActiveMcpServers: bindSource(resolveActiveMcpServers, () => this._depsSource()),
      resolveAgentDefinition: bindSource(resolveAgentDefinition, () => this._depsSource()),
      resolveAssistantStatus,
      resolveAttachmentBlobs: bindSource(resolveAttachmentBlobs, () => this._depsSource()),
      resolveContextFitReserve: bindSource(resolveContextFitReserve, () => this._depsSource()),
      resolveContextWindow: this._resolveContextWindow,
      resolveEffectiveAgentRole: bindSource(resolveEffectiveAgentRole, () => this._depsSource()),
      resolveMcpDecisions: bindSource(resolveMcpDecisions, () => this._depsSource()),
      resolveMcpServers: bindSource(resolveMcpServers, () => this._depsSource()),
      resolveMessageModel,
      resolveModalities: this._resolveModalities,
      resolveModelAccess: this._resolveModelAccess,
      resolveModelAccessPrincipal: this._resolveModelAccessPrincipal,
      resolveModelCompatibility: this._resolveModelCompatibility,
      resolveModelEnabled: this._resolveModelEnabled,
      resolveModelGroupVariant: this._resolveModelGroupVariant,
      resolveModelMaxOutputTokens: this._resolveModelMaxOutputTokens,
      resolveModelProviders: this._resolveModelProviders,
      resolveProjectInstructions: bindSource(resolveProjectInstructions, () => this._depsSource()),
      resolveProjectWorkspace: bindSource(resolveProjectWorkspace, () => this._depsSource()),
      resolveSchedulerActive: bindSource(resolveSchedulerActive, () => this._depsSource()),
      resolveSessionWorkingDir: bindSource(resolveSessionWorkingDir, () => this._depsSource()),
      resolveToolPrincipal: bindSource(resolveToolPrincipal, () => this._depsSource()),
      resolveWorkingDir: bindSource(resolveWorkingDir, () => this._depsSource()),
      routeProvider: (session, message, reasoningLevel, debugCollector, overrides, routeOptions) =>
        routeProvider(session, message, reasoningLevel, debugCollector, buildRoutingDeps(this._depsSource()), overrides, routeOptions),
      router: this._router,
      routerConfig: this._routerConfig,
      runtimeDeps: this._runtimeDeps,
      saveAssistantMessage: (...args) =>
        saveAssistantMessage(buildPersistenceDeps(this._depsSource()), ...args),
      schedulerCurrentTurn: bindSource(schedulerCurrentTurn, () => this._depsSource()),
      scriptService: this._scriptService,
      secretAuthority: this._secretAuthority,
      secretAutoCapture: this._secretAutoCapture,
      secretRefs: this._secretRefs,
      secretValues: this._secretValues,
      securityAudit: this._securityAudit,
      securityConfig: this._securityConfig,
      securityMessage: bindSource(securityMessage, () => this._depsSource()),
      sessionControl: this._sessionControl,
      sessionManager: this._sessionManager,
      skillRuntime: this._skillRuntime,
      skillScopeFor: bindSource(skillScopeFor, () => this._depsSource()),
      skillsDisabled: this._skillsDisabled,
      sshKeyStore: this._sshKeyStore,
      streamPersistIntervalMs: this._streamPersistIntervalMs,
      streamSessions: this._streamSessions,
      subagentDepth: this._subagentDepth,
      subagentMaxInputTokens: this._subagentMaxInputTokens,
      terminalService: this._terminalService,
      timerRepository: this._timerRepository,
      tokenRatioLoader: this._tokenRatioLoader,
      toolOutputLimits: this._toolOutputLimits,
      toolRegistry: this._toolRegistry,
      toolsDisabled: this._toolsDisabled,
      toolsPolicy: this._toolsPolicy,
      toolsMode: this._toolsMode,
      toolsModeThreshold: this._toolsModeThreshold,
      toolsMaxLoaded: this._toolsMaxLoaded,
      tryMidTurnCompression: bindSource(tryMidTurnCompression, () => this._depsSource()),
      tryOverflowRecovery: bindSource(tryOverflowRecovery, () => this._depsSource()),
      unregisterCancelToken: this.unregisterCancelToken.bind(this),
      vaultSecrets: this._vaultSecrets,
      warnedUnknownAgentRoles: this._warnedUnknownAgentRoles,
      workspaceManaged: this._workspaceManaged,
      workspacesRoot: this._workspacesRoot,
      worktreeService: this._worktreeService,
      wrapProviderWithGateway: this.wrapProviderWithGateway.bind(this),
      wrapWithGateway: (provider, session) =>
        wrapWithGateway(provider, session, buildRoutingDeps(this._depsSource()).gateway),
    };
  }


  /**
   * ADR-070 §2.6: цены модели для расчёта стоимости сообщений/статистики.
   * Публичный доступ, чтобы роут `/sessions/:id/stats` переиспользовал тот же
   * загрузчик, что и оркестратор (backend не конструирует его повторно).
   */
  getModelPricing(modelName: string): ModelPricing | null {
    return this._modelPriceLoader?.(modelName) ?? null;
  }

  /**
   * Ручная регенерация заголовка сессии (`PATCH /api/v2/sessions/:id {title:""}`).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/auto-title.ts`
   * (`regenerateTitle`); здесь — публичная точка входа фасада с прежней
   * сигнатурой.
   */
  async regenerateTitle(sessionId: string): Promise<Session | null> {
    return regenerateTitle(this._depsSource(), sessionId);
  }

  constructor(options: OrchestratorOptions) {
    this._sessionManager = options.sessionManager;
    this._eventBus = options.eventBus;
    this._hooks = options.hooks ?? null;
    this._contextBuilder = options.contextBuilder;
    this._providerLoader = options.providerLoader;
    this._optimizer = options.contextOptimizer ?? null;
    this._modelPriceLoader = options.modelPriceLoader ?? null;
    this._analytics = options.analytics ?? null;
    this._budgets = options.budgets ?? null;
    this._toolRegistry = options.toolRegistry ?? null;
    this._agentRegistry = options.agentRegistry ?? null;
    this._agentStore = options.agentStore ?? null;
    this._maintenance = options.maintenance ?? null;
    this._sessionControl = options.sessionControl ?? null;
    this._diagnostics = options.diagnostics ?? null;
    this._mcpManager = options.mcpManager ?? null;
    this._getRemoteClient = options.getRemoteClient ?? null;
    this._mcpRegistry = options.mcpRegistry ?? null;
    this._vaultSecrets = options.vaultSecrets ?? null;
    this._secretRefs = options.secretRefs;
    this._securityAudit = options.securityAudit;
    this._secretAuthority = options.secretAuthority;
    this._getMcpNetworkPolicy = options.getMcpNetworkPolicy ?? null;
    this._instanceMeta = options.instanceMeta ?? null;
    this._routerConfig = options.routerConfig ?? null;
    this._decisionConfig = options.decisionConfig ?? null;
    this._contextConfig = options.contextConfig ?? null;
    this._projectStore = options.projectStore ?? null;
    // PROP-145 (шаг 4a): кэш значений секретов vault, доступных сессии.
    // Отбор — шов `canUseSecret` (то же правило, что у HTTP-границы и
    // MCP-тулов): проектные — право изменения проекта, instance — сквозной
    // доступ, в standalone владелец инстанса — ADMIN (инвариант 19).
    // Без порта секретов кэша нет: остаётся паттерн-детект (прежнее поведение).
    this._secretValues = options.vaultSecrets
      ? new SecretValuesCache({
          secrets: options.vaultSecrets,
          instanceMode: options.instanceMeta?.mode,
          ...(options.secretAuthority ? { authority: options.secretAuthority } : {}),
          loadProject: (projectId: string) =>
            this._projectStore ? this._projectStore.load(projectId) : Promise.resolve(null),
        })
      : null;
    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault —
    // рядом с кэшем значений. Скоуп — из эффективной секции
    // `security.obfuscation` (env-оверрайды уже применены `loadConfig`),
    // стартовая настройка: runtime-тумблера нет (инвариант 24).
    this._secretAutoCapture = options.vaultSecrets
      ? new SecretAutoCapture({
          secrets: options.vaultSecrets,
          config: options.securityConfig?.obfuscation,
          audit: options.securityAudit ?? null,
        })
      : null;
    this._profilesStore = options.profilesStore ?? null;
    // ADR-076 §T6: хранилище SSH-ключей для git-тулов. Явный порт (продакшн)
    // приоритетнее; иначе — из файлового контекста хранения по `dataDir`
    // (прямое конструирование/тесты).
    // TODO(ADR-096): убрать фоллбэк, сделать порт обязательным.
    this._sshKeyStore = options.sshKeyStore
      ?? (options.dataDir
        ? createFileStorage({ dataDir: options.dataDir, env: process.env }).sshKeys
        : null);
    // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`).
    this._getSshMode = options.getSshMode ?? null;
    // ADR-070 §2.1: единая точка сборки системного промпта (идемпотентно).
    // ADR-090: реестр блоков промпта — **один** экземпляр
    // на инстанс (его же получает фасад плагинов); второй не создаём.
    this._composer = new SystemPromptComposer({
      contextBuilder: this._contextBuilder,
      contextConfig: this._contextConfig,
      projectStore: this._projectStore,
      ...(options.promptBlocks ? { promptBlocks: options.promptBlocks } : {}),
    });
    this._defaultWorkingDir = options.defaultWorkingDir ?? join(options.dataDir || '/var/synth/data', 'workspaces', 'default');
    this._workspacesRoot = options.workspacesRoot ?? join(options.dataDir || '/var/synth/data', 'workspaces');
    // ADR-077: порт исполнения — inline по умолчанию (прежнее поведение).
    // Собирается до git-сервиса: GitService исполняет git через тот же порт
    // (в remote-режиме — на исполнителе, ADR-077).
    this._executionPort = options.executionPort ?? new InlineExecutionPort();
    // PROP-135 Ф4a: роутер портов — профиль сессии выбирает порт тулов.
    // Без роутера — instance-порт (прежнее поведение).
    this._executionRouter = options.executionRouter ?? { portFor: () => this._executionPort };
    // ADR-135/PROP-135: вид среды исполнения — из эффективной секции `execution`
    // (режим + режим пула). Секция не задана — среда `inline` (safe default).
    this._environmentKind = options.executionConfig
      ? resolveExecutionEnvironmentKind(
          options.executionConfig.mode,
          options.executionConfig.remote.pooling,
        )
      : 'inline';
    // PROP-135 слайс 5b-2: резоллер проектного (браузерного) пула для вызовов
    // MCP-инструментов исполнителя (задаётся сборкой приложения).
    this._executorMcpResolvePool = options.executorMcpResolvePool;
    // PROP-135 Ф6a: снимок каталога профилей — его читают binding профиля и
    // тул `task` (проверка `executor_profile` до создания дочерней сессии).
    this._executionProfileCatalog = executionProfileCatalog(this._executionRouter);
    // PROP-135 (браузерный контур): отдельный каталог профилей браузера —
    // имена браузерных профилей не входят в exec-каталог.
    this._browserProfileCatalog = browserProfileCatalog(this._executionRouter);
    // ADR-075/ADR-076: git-сервис и режим/политика workspace для тулов управления
    // проектом. gitService по умолчанию — над тем же workspacesRoot и портом.
    this._gitService =
      options.gitService
      ?? new GitService(this._workspacesRoot, {
        execution: this._executionPort,
        ...(options.gitCloneTimeoutMs !== undefined ? { cloneTimeoutMs: options.gitCloneTimeoutMs } : {}),
        ...(options.gitFetchTimeoutMs !== undefined ? { fetchTimeoutMs: options.gitFetchTimeoutMs } : {}),
      });
    // ADR-076: таймауты git-тулов по классу операции (локальные/сетевые) —
    // в `extra` тулов; не заданы — дефолт тула.
    this._gitLocalTimeoutMs = options.gitLocalTimeoutMs;
    this._gitNetworkTimeoutMs = options.gitNetworkTimeoutMs;
    // Общий предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`) —
    // в `extra` тулов; не задан — дефолт секции `tools`.
    this._toolOutputLimits = options.toolOutputLimits;
    this._workspaceManaged = options.workspaceManaged === true;
    this._getWorkspaceOutsideRootPolicy = options.getWorkspaceOutsideRootPolicy ?? null;
    this._permissionConfig = options.permissionConfig ?? emptyPermissionConfig();
    this._permissionAudit = options.permissionAudit ?? null;
    // PROP-136 (слайс 136a): журнал исполнений команд — один экземпляр на
    // инстанс: его же читает `GET /api/v2/audit/commands` (иначе файлы разные).
    this._commandAudit = options.commandAudit ?? null;
    this._commandPolicy = options.commandPolicy ?? null;
    this._approvalManager = new PermissionApprovalManager(this._eventBus, {
      ...(options.approvalRegistry ? { registry: options.approvalRegistry } : {}),
      // ADR-029: живой реестр ожиданий живёт в памяти процесса — после
      // рестарта инстанса он пуст. Персистентная копия — в **отдельном
      // хранилище ожиданий** (ADR-096), а не в документе сессии: запись в
      // документ — полная замена истории и затирала бы точечные записи
      // результатов параллельных тулов (ADR-118 §4, гонка lost update).
      ...(options.pendingApprovalRepository
        ? { repository: options.pendingApprovalRepository }
        : {}),
      // Журнал решений по подтверждениям (`scope:'permission'`): **один** шов
      // записи на все исходы ожидания (ответ/таймаут/каскад/отмена/переоценка
      // грантом) — дубля `grant`+`allow` больше нет.
      ...(options.permissionAudit
        ? { onDecision: (event) => options.permissionAudit!.decision(event) }
        : {}),
    });
    // ADR-155 (аддендум B2): то же хранилище ожиданий уходит в прогон
    // саб-агента — durable-копия ожидания ребёнка иначе не пишется вовсе
    // (ask ребёнка публикуется в сессию родителя, а хранилища у его менеджера
    // не было: после рестарта перевзводить было нечего).
    this._pendingApprovalRepository = options.pendingApprovalRepository ?? null;
    this._defaultPlanMode = options.defaultPlanMode ?? 'auto';
    // Авто-именование сессии: конфиг секции `session.autoTitle` (дефолты схемы).
    this._autoTitle = options.autoTitle ?? autoTitleConfigSchema.parse({});
    this._securityConfig = options.securityConfig
      ?? defaultSecurityConfig();
    this._dataDir = options.dataDir || '/var/synth/data';
    // ADR-115/ADR-116: в проде blob-порт приходит инъекцией
    // (`StorageContext.blobs`); фоллбэк для тестов — в `_getAttachmentHydrateDeps`.
    this._blobs = options.blobs ?? null;
    // ADR-115: модальности из конфига модели приоритетнее справочника.
    this._resolveModalities = options.resolveModelModalities ?? null;
    // Совместимость протокола (provider+model) из каталога.
    this._resolveModelCompatibility = options.resolveModelCompatibility ?? null;
    // Лимит вывода: каталог модели (он же кап) и конфиг `llm.maxTokens`.
    this._resolveModelMaxOutputTokens = options.resolveModelMaxOutputTokens ?? null;
    this._resolveContextWindow = options.resolveContextWindow ?? null;
    this._providerAvailability = options.providerAvailability ?? null;
    this._resolveModelEnabled = options.resolveModelEnabled ?? null;
    // ACL модели: проверяется в подготовке хода (после выбора пары) —
    // принципал — владелец сессии.
    this._resolveModelAccess = options.resolveModelAccess ?? null;
    this._resolveModelAccessPrincipal = options.resolveModelAccessPrincipal ?? null;
    // Резолв пары агента «модель без провайдера» — по каталогу, не из сессии.
    this._resolveModelProviders = options.resolveModelProviders ?? null;
    // ADR-156: резолв варианта модель-группы (балансира) на границе хода.
    this._resolveModelGroupVariant = options.resolveModelGroupVariant ?? null;
    this._defaultMaxOutputTokens = options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    // ADR-115: live-конфиг вложений — проверяется на каждый ход в
    // `_prepareRequestMedia` (шов доставки вложений) без рестарта.
    if (options.attachmentsConfig) this._attachmentsConfig = options.attachmentsConfig;
    // Политика контекстного окна — live-геттер (читается перед каждым LLM-вызовом).
    if (options.contextWindowPolicy) this._contextWindowPolicy = options.contextWindowPolicy;
    // ADR-115: каталог моделей для тула `list_models` (live — читается на вызов).
    if (options.listModels) this._listModels = options.listModels;
    this._gatewayPayloadLogPath = options.gatewayPayloadLogPath
      ?? join(options.dataDir || '/var/synth/data', 'audit', 'llm-payloads.jsonl');
    this._cachePolicy = options.cachePolicy ?? 'auto';
    // ADR-071 §2.3: глобальные политики встроенных/MCP-инструментов (независимы);
    // per-session override — в сессии.
    this._toolsPolicy = options.toolsPolicy ?? 'auto';
    this._mcpPolicy = options.mcpPolicy ?? 'auto';
    // Режим предъявления инструментов (`tools.mode`): дефолт `auto` (порог
    // 50 000 токенов, потолок загруженных 30).
    this._toolsMode = options.toolsMode ?? 'auto';
    this._toolsModeThreshold = options.toolsModeThreshold ?? 50_000;
    this._toolsMaxLoaded = options.toolsMaxLoaded ?? 30;
    // ADR-071 §2.6: instance-wide отключение инструментов (admin) + калибровка ratio.
    this._toolsDisabled = options.toolsDisabled ?? { capabilities: [], tools: [] };
    this._skillsDisabled = options.skillsDisabled ?? { categories: [], groups: [], skills: [] };
    // ADR-070 §2.9.1: зависимости окружения (git/rg/sh) — fail-open по умолчанию.
    this._runtimeDeps = options.runtimeDeps ?? { ...ALL_RUNTIME_DEPS_AVAILABLE };
    // ADR-077 (шаг B2): в split-режиме MCP-серверы живут в исполнителе, а
    // удалённый порт несёт дескриптор пула. Оркестратор поднимает источник —
    // так managed-backend получает это без отдельной проводки в своей сборке
    // `McpManager` (идемпотентно: если источник уже подключён — no-op).
    //
    // PROP-135 слайс 5b-2: источнику передаётся резолвер проектного
    // (браузерного) пула — вызовы MCP-инструментов идут в пул проекта, а
    // discovery остаётся с инстанс-пула.
    if (this._mcpManager) {
      attachExecutorMcpFromDescriptor(this._mcpManager, this._executionPort.executorMcp, {
        ...(this._executorMcpResolvePool ? { resolvePool: this._executorMcpResolvePool } : {}),
      });
    }
    this._tokenRatioLoader = options.tokenRatioLoader;
    this._onTokenRatioCalibrated = options.onTokenRatioCalibrated;
    this._skillRuntime = options.skillRuntime ?? null;
    this._commandRuntime = options.commandRuntime ?? null;
    this._getRequestSessionService = options.getRequestSessionService ?? null;
    this._getAutomationRuntime = options.getAutomationRuntime ?? null;
    this._isSchedulerActive = options.isSchedulerActive ?? null;
    this._isCancelRequested = options.isCancelRequested ?? null;
    // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю.
    this._questionService = options.questionService ?? null;
    // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов + тумблер инстанса.
    this._backgroundService = options.backgroundService ?? null;
    // PROP-132 (Ф5): сервис интерактивных терминалов.
    this._terminalService = options.terminalService ?? null;
    // PROP-141 (Часть D): сервис переноса сессии (late-bound).
    this._getMoveService = options.getMoveService ?? null;
    // PROP-141 (этап 6): движок таймеров (late-bound) + порт реестра.
    this._getTimerService = options.getTimerService ?? null;
    this._timerRepository = options.timerRepository ?? null;
    this._requeueSteerMessages = options.requeueSteerMessages ?? null;
    this._backgroundEnabled = options.backgroundEnabled ?? true;
    this._getBackgroundEnabled = options.getBackgroundEnabled;
    this._subagentMaxInputTokens = options.subagentMaxInputTokens ?? DEFAULT_SUBAGENT_MAX_INPUT_TOKENS;
    this._getSubagentMaxInputTokens = options.getSubagentMaxInputTokens;
    this._subagentDepth = options.subagentDepth ?? DEFAULT_SUBAGENT_DEPTH;
    this._getRecoveryBudget = options.getRecoveryBudget;
    this._doomLoopMode = options.doomLoopMode ?? DEFAULT_DOOM_LOOP_MODE;
    this._llmMaxRetries = options.llmMaxRetries;
    // PROP-097 (блок 5b): сервис фоновых шелл-процессов.
    this._processService = options.processService ?? null;
    // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
    this._scriptService = options.scriptService ?? null;
    // ADR-114: сервис worktree (тулы `git_worktree_*`).
    this._worktreeService = options.worktreeService ?? null;
    // ADR-115: порт ссылок на blob-объекты (инъекция вложений тулов).
    this._blobRefs = options.blobRefs ?? null;
    this._streamPersistIntervalMs = options.streamPersistIntervalMs ?? 1000;

    // ADR-036: LLM Gateway — включается только при gatewayConfig.enabled=true.
    // ObfuscationMapStore живёт в сессии, RateLimiter и AuditLogger — общие.
    this._gatewayAuditExternal = options.gatewayAuditLogger ?? null;
    const gatewayConfig = options.gatewayConfig?.enabled ? options.gatewayConfig : null;
    this._gatewayConfig = gatewayConfig;
    if (gatewayConfig) {
      // PROP-145 (шаг 4a): резолвер значений по ссылкам — деобфускация
      // подставляет значение vault в точке потребления (тулы/shell/MCP).
      this._obfMapStore = new ObfuscationMapStore(this._sessionManager, this._secretValues);
      this._gatewayAudit = options.gatewayAuditLogger ?? new AuditLogger(
        gatewayConfig.audit.logPath || join(options.dataDir || '/var/synth/data', 'audit', 'llm-gateway.jsonl'),
      );
      this._gatewayRateLimiter = new RateLimiter(
        gatewayConfig.rateLimit.userPerMinute,
        gatewayConfig.rateLimit.providerPerMinute,
      );
    } else {
      this._obfMapStore = null;
      this._gatewayAudit = options.gatewayAuditLogger ?? null;
      this._gatewayRateLimiter = null;
    }
    this._gatewayPatternStore = options.gatewayPatternStore ?? null;
    this._metrics = options.metrics ?? null;
    this._loadRegistry = options.loadRegistry ?? null;
    // ADR-156: здоровье вариантов модель-групп — пишется хуком GatewayProvider.
    this._modelGroupHealth = options.modelGroupHealth ?? null;
    // ADR-156: опробованные в ходу варианты — основа failover на повторе шага.
    this._modelGroupAttempts = options.modelGroupAttempts ?? null;
    this._onMemoryContext = options.onMemoryContext;
    // ADR-160: реестр активных провайдеров памяти и инстансный дефолт —
    // политика проекта (`resolveMemoryProvider`) читает их.
    this._memoryProviderRegistry = new MemoryProviderRegistry(
      options.memoryProviders ?? { listActivations: () => [] },
    );
    this._memoryDefaultProvider = options.memoryDefaultProvider ?? '';
    // ADR-106 Ф1: shadow-наблюдение Authority-слоя (решение прав не меняется).
    this._authorityShadow = options.authorityShadow;
    // ADR-106 Ф2: шов решения Authority-слоя (guard) — считает, журналит и
    // применяет решение (в enforced-режиме).
    this._authorityGate = options.authorityGate;
    // ADR-090: реестр фильтров LLM-вызовов. Экземпляр
    // может прийти извне (общий с фасадом плагинов); иначе создаём пустой —
    // бюджет времени из `plugins.llmFilterTimeoutMs`.
    this._llmFilters = options.llmFilters
      ?? new LlmFilterRegistry(
        options.llmFilterTimeoutMs !== undefined
          ? { defaultTimeoutMs: options.llmFilterTimeoutMs }
          : {},
      );
    // Долги Д3: бюджет символов блока плагина (`plugins.promptBlockMaxChars`)
    // обязан доходить до композера — иначе плагинный блок молча обрезался бы
    // по дефолту (4 000) при любом конфиге.
    this._promptBlockMaxChars = options.promptBlockMaxChars;

    // ADR-036: суммаризация (ContextOptimizer) создаёт провайдера напрямую —
    // передаём ему общую gateway-обвязку, чтобы эта точка тоже была защищена.
    // ADR-094/ADR-119: обвязка ставится **всегда**; при выключенном gateway —
    // disabled-конфиг (passthrough, но учёт вызовов и общий контур фильтров).
    this._optimizer?.setGatewayHooks(optimizerGatewayHooks(this._depsSource()));

    // DictionaryStore и ProviderPool создаём всегда (нужны микро-слою и роутеру).
    // Продакшн передаёт порт; фоллбэк — файловый контекст по `dataDir`.
    // TODO(ADR-096): убрать фоллбэк, сделать порт обязательным.
    const dictionaryStore = options.dictionaryStore
      ?? createFileStorage({ dataDir: options.dataDir || '/var/synth/data' }).dictionaries;
    this._dictionaryStore = dictionaryStore;
    // ADR-069 Фаза 1: резолвер проектных инструкций (merged chain AGENTS.md).
    // Threat-scan использует тот же DictionaryStore, что и tool-контент (ADR-036).
    this._instructionsConfig = options.instructionsConfig ?? null;
    this._instructionsResolver =
      this._instructionsConfig?.enabled
        ? new ProjectInstructionsResolver({
            config: this._instructionsConfig,
            dictionaryStore: this._dictionaryStore,
            dataDir: options.dataDir,
            trustedProjectDirs: options.instructionsTrustedProjectDirs,
            // ADR-069 R3: workspace внутри workspacesRoot доверяется автоматически.
            workspacesRoot: this._workspacesRoot,
            // ADR-077: `git rev-parse` (корень merged chain) — через тот же
            // порт исполнения, что и тулы; иначе в split-режиме поиск корня
            // репозитория шёл бы в control plane, а не в исполнителя.
            execution: this._executionPort,
          })
        : null;
    // ADR-069 Фаза 2b: lazy-загрузчик подкаталогов (те же словарь/политики, что
    // у резолвера; состояние `loaded`/`claims` — per-session).
    this._lazyInstructions =
      this._instructionsConfig?.enabled
        ? new LazyInstructionsLoader({
            config: this._instructionsConfig.lazy,
            claudeCompat: this._instructionsConfig.claudeCompat,
            contextCompat: this._instructionsConfig.contextCompat,
            headRatio: this._instructionsConfig.headRatio,
            tailRatio: this._instructionsConfig.tailRatio,
            dictionaryStore: this._dictionaryStore,
            // ADR-069 R1: общий trust-гейт с system-chain (project-trust + workspacesRoot).
            trustedProjectDirs: options.instructionsTrustedProjectDirs,
            workspacesRoot: this._workspacesRoot,
            truncatedNotice: (lang) =>
              this._contextConfig?.getInstructionsTruncatedNotice(lang) ?? '',
          })
        : null;
    // ADR-069: live-резолвер instance-wide лимитов инструкций (runtime-настройка
    // из админки применяется на следующий ход, без рестарта).
    this._instructionsLimits = options.instructionsLimits ?? null;
    // Фабрика обёртки для пула: у пула нет сессии, поэтому оборачиваем с пустой
    // картой обфускации (защита от утечки секретов работает, карта не персистится).
    const pool = new ProviderPool(
      options.providerLoader,
      gatewayConfig ?? undefined,
      gatewayConfig || this._metrics ? poolGatewayFactory(this._depsSource(), gatewayConfig ?? DISABLED_GATEWAY_CONFIG) : undefined,
      decisionGatewayFactory(this._depsSource()),
      options.resolveModelCompatibility,
    );
    this._providerPool = pool;

    // ADR-035: Micro-first pipeline — создаём всегда, не зависит от роутера
    const microClassifier = new TaskClassifier(dictionaryStore);
    const microModels: MicroModel[] = [
      new RulesModel(microClassifier),
      new EmbeddingModel(pool),
      // ADR-084: decision-модель пытается перед локальной LLM; `micro_llm`
      // остаётся фоллбеком. Конфиг читается геттером — runtime-обновление
      // возможно без пересоздания модели (setDecisionConfig).
      new DecisionModel(pool, () => this._decisionConfig ?? undefined, this._analytics ?? undefined),
      new MicroLlmModel(pool),
    ];
    this._microPipeline = new MicroPipeline(microClassifier, microModels);

    // ADR-034: Router — только если включён в конфиге
    if (options.routerConfig && options.routerConfig.enabled) {
      const classifier = new ContentClassifier(dictionaryStore);
      const qualityChecker = new QualityChecker();
      // ADR-084 × ADR-034: decision-классификатор категории — срабатывает только
      // когда keyword-классификатор неуверен и нет `routingCategory`. Конфиг
      // читается геттером — gated по `enabled` самим классификатором.
      const decisionClassifier = new DecisionContentClassifier(
        pool,
        () => this._decisionConfig ?? undefined,
        this._analytics ?? undefined,
      );
      this._router = new ModelRouter(classifier, pool, qualityChecker, options.routerConfig, decisionClassifier);
    } else {
      this._router = null;
    }
  }

  /**
   * ADR-036: live-переключение LLM Gateway (runtime-настройка из UI).
   * config === null/undefined или enabled:false → выключить (убрать обвязку).
   * enabled:true → создать ObfuscationMapStore/AuditLogger/RateLimiter, обновить
   * фабрику ProviderPool, обновить hooks суммаризации.
   */
  setGatewayConfig(config: LLMGatewayConfig | null | undefined): void {
    const gatewayConfig = config?.enabled ? config : null;
    this._gatewayConfig = gatewayConfig;
    if (gatewayConfig) {
      // Карта обфускации живёт в сессиях (Session.obfuscationMap) — не теряется,
      // поэтому store не пересоздаём, если он уже есть.
      this._obfMapStore = this._obfMapStore
        ?? new ObfuscationMapStore(this._sessionManager, this._secretValues);
      // Внешний audit-logger (backend/runner) переиспользуем; иначе создаём по пути runtime-конфига.
      this._gatewayAudit = this._gatewayAuditExternal
        ?? new AuditLogger(gatewayConfig.audit.logPath || join(this._dataDir, 'audit', 'llm-gateway.jsonl'));
      // Лимиты могли поменяться — RateLimiter пересоздаём всегда.
      this._gatewayRateLimiter = new RateLimiter(
        gatewayConfig.rateLimit.userPerMinute,
        gatewayConfig.rateLimit.providerPerMinute,
      );
    } else {
      this._obfMapStore = null;
      this._gatewayAudit = null;
      this._gatewayRateLimiter = null;
    }

    // ADR-036: суммаризация (ContextOptimizer) — обновляем gateway-обвязку.
    this._optimizer?.setGatewayHooks(optimizerGatewayHooks(this._depsSource()));

    // ADR-036: пул кешировал провайдеров без новой обёртки — сбрасываем кеш
    // и обновляем фабрику (по образцу конструктора, с пустой картой обфускации).
    this._providerPool?.setGateway(
      gatewayConfig,
      gatewayConfig || this._metrics
        ? poolGatewayFactory(this._depsSource(), gatewayConfig ?? DISABLED_GATEWAY_CONFIG)
        : null,
    );
    // ADR-084: decision-обвязка обновляется всегда (guard активен и при выключенном gateway).
    this._providerPool?.setDecisionGatewayFactory(decisionGatewayFactory(this._depsSource()));
  }

  /** ADR-036: включён ли LLM Gateway (runtime-тумблер / конфиг). */
  isGatewayEnabled(): boolean {
    return !!this._gatewayConfig;
  }

  /**
   * Этап 1 roadmap 0.13 (блок 4): живое значение мастер-выключателя фоновой
   * работы (`background.enabled`).
   *
   * Читает живой геттер настроек (runtime-тумблер `/api/v2/settings/background`
   * применяется без рестарта); нет геттера — снимок конфига.
   */
  isBackgroundEnabled(): boolean {
    return this._getBackgroundEnabled
      ? this._getBackgroundEnabled()
      : this._backgroundEnabled;
  }

  /**
   * ADR-090: реестр фильтров LLM-вызовов инстанса.
   *
   * Тот же экземпляр, что видят все gateway-точки (ход сессии, пул провайдеров,
   * decision, суммаризация). Фасад плагинов регистрирует в нём фильтры при
   * активации и снимает при деактивации — реестр **мутабельный**, поэтому
   * пересборка провайдеров не нужна.
   */
  getLlmFilters(): LlmFilterRegistry {
    return this._llmFilters;
  }

  /**
   * ADR-090 (долги Д3): живое применение `plugins.promptBlockMaxChars`.
   *
   * `undefined` — вернуться к дефолту композера (`DEFAULT_PROMPT_BLOCK_MAX_CHARS`).
   * Действует со следующего хода: бюджет читается при сборке промпта.
   */
  setPromptBlockMaxChars(maxChars: number | undefined): void {
    this._promptBlockMaxChars = maxChars;
  }

  /**
   * ADR-090 (долги Д3): живое применение бюджета фильтров
   * (`plugins.llmFilterTimeoutMs`). Действует на **последующие** регистрации
   * фильтров: у уже зарегистрированных бюджет зафиксирован при регистрации
   * (политика плагина не переписывается на лету).
   */
  setLlmFilterTimeoutMs(timeoutMs: number): void {
    this._llmFilters.setDefaultTimeoutMs(timeoutMs);
  }

  /**
   * Live-переключение секции «Безопасность» (runtime-настройка из UI).
   * Обновляет тумблер защищённых путей без рестарта сервера.
   */
  setSecurityConfig(config: SecurityConfig | null | undefined): void {
    this._securityConfig = config
      ?? defaultSecurityConfig();
  }

  /**
   * Текущая секция «Безопасность» инстанса — **read-only** геттер для
   * потребителей вне оркестратора (шаги пайплайнов: фильтр контента и гейт
   * блока `content.rules`). Живое значение: runtime-настройка применяется без
   * рестарта, поэтому вызывающий не должен кэшировать результат.
   *
   * Возвращается сам объект конфигурации (не копия) — менять его нельзя:
   * это состояние инстанса, а не снимок вызывающего.
   */
  getSecurityConfig(): SecurityConfig {
    return this._securityConfig;
  }

  /**
   * ADR-029: live-применение глобального таймаута подтверждения (runtime-настройка
   * из UI, раздел «Безопасность»). Обновляет дефолтный permission-конфиг, который
   * наследуют сессии без собственного пер-сессионного permission-конфига.
   */
  setDefaultPermissionTimeout(askTimeoutMs: number): void {
    this._permissionConfig = { ...this._permissionConfig, askTimeoutMs };
  }

  /**
   * ADR-029: live-применение правил подтверждений **по умолчанию**
   * (runtime-настройка из UI — `PUT /api/v2/settings/permissions`).
   *
   * Обновляет только `rules` дефолтного permission-конфига (`askTimeoutMs`
   * не трогает — им управляет `PUT /api/v2/settings/security`). Новые правила
   * действуют на сессии **без** собственного `settings.permission` и как
   * `fallback`-слой резолва прав; снимок `settings.permission` существующих
   * сессий не перезаписывается (ADR-029, chain-no-copy).
   */
  setDefaultPermissionRules(rules: Record<string, PermissionRule>): void {
    this._permissionConfig = { ...this._permissionConfig, rules: { ...rules } };
  }

  /**
   * ADR-029: ожидающие ответа подтверждения сессии (живой реестр процесса).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`listPendingApprovals`); здесь — публичная точка входа фасада с прежней
   * сигнатурой.
   */
  listPendingApprovals(sessionId: string): PendingApproval[] {
    return listPendingApprovals(this._depsSource(), sessionId);
  }

  /**
   * ADR-029: число ожидающих ответа подтверждений по сессиям (счётчик DTO).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`listPendingApprovalCounts`); здесь — публичная точка входа фасада.
   */
  listPendingApprovalCounts(): Map<string, number> {
    return listPendingApprovalCounts(this._depsSource());
  }

  /**
   * ADR-029: найти ожидание подтверждения сессии с указанием его вида
   * (`live`/`settled`/`restored`).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`resolvePendingApproval`); здесь — публичная точка входа фасада.
   */
  resolvePendingApproval(
    session: Session,
    approvalId: string,
  ): PendingApprovalResolution | undefined {
    return resolvePendingApproval(this._depsSource(), session, approvalId);
  }

  /**
   * Есть ли вызов в **открытом** хвосте истории сессии (ADR-155, аддендум B2).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`isOpenToolCall`); здесь — публичная точка входа фасада.
   */
  isOpenToolCall(session: Session, callId: string): boolean {
    return isOpenToolCall(this._depsSource(), session, callId);
  }

  /**
   * ADR-029: снять **восстановленное** ожидание подтверждения (идемпотентно).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`clearPendingApproval`); здесь — публичная точка входа фасада.
   */
  async clearPendingApproval(sessionId: string, approvalId: string): Promise<void> {
    return clearPendingApproval(this._depsSource(), sessionId, approvalId);
  }

  /**
   * ADR-155 (аддендум B2): ответ на **восстановленное** ожидание — durable
   * решение, исполняемое резолвером начала хода ровно один раз.
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`answerRestoredApproval`); здесь — публичная точка входа фасада.
   */
  async answerRestoredApproval(
    session: Session,
    approvalId: string,
    decision: 'allow' | 'deny',
    opts: { decidedBy?: string; once?: boolean } = {},
  ): Promise<RestoredApprovalOutcome> {
    return answerRestoredApproval(this._depsSource(), session, approvalId, decision, opts);
  }

  /**
   * ADR-155 (аддендум B2): «остановить таймер» для восстановленного ожидания.
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`holdPendingApproval`); здесь — публичная точка входа фасада.
   */
  async holdPendingApproval(sessionId: string, approvalId: string): Promise<boolean> {
    return holdPendingApproval(this._depsSource(), sessionId, approvalId);
  }

  /**
   * ADR-029: восстановить ожидания подтверждения из хранилища ожиданий
   * (один раз при старте инстанса).
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`restorePendingApprovals`); здесь — публичная точка входа фасада.
   */
  async restorePendingApprovals(): Promise<number> {
    return restorePendingApprovals(this._depsSource());
  }

  /**
   * ADR-029: «Разрешить в сессии» для **восстановленного** ожидания.
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/approvals.ts`
   * (`grantSessionToolAllow`); здесь — публичная точка входа фасада с прежней
   * сигнатурой (резолв каталога и эффективных правил — внутри модуля).
   */
  async grantSessionToolAllow(
    session: Session,
    toolName: string,
    toolArgs: Record<string, unknown>,
    trigger?: PermissionGrantTrigger,
    actor?: string,
  ): Promise<PermissionConfig> {
    return grantSessionToolAllow(this._depsSource(), session, toolName, toolArgs, trigger, actor);
  }

  /**
   * ADR-071 §2.3: live-применение глобальной политики включения **встроенных**
   * инструментов (runtime-настройка из админки). Per-session override в сессии
   * приоритетнее.
   */
  setToolsPolicy(policy: ToolsPolicy): void {
    this._toolsPolicy = policy;
  }

  /**
   * Режим предъявления инструментов (`tools.mode`) — live-применение
   * runtime-настройки из админки. Per-session override в сессии приоритетнее.
   */
  setToolsMode(mode: ToolsMode): void {
    this._toolsMode = mode;
  }

  /** Порог `auto` (`tools.modeThreshold`) — live-применение runtime-настройки. */
  setToolsModeThreshold(threshold: number): void {
    this._toolsModeThreshold = threshold;
  }

  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`) — live-применение. */
  setToolsMaxLoaded(maxLoaded: number): void {
    this._toolsMaxLoaded = maxLoaded;
  }

  /**
   * ADR-071 §2.3: live-применение глобальной политики включения **MCP**-инструментов
   * (runtime-настройка из админки). Независима от `setToolsPolicy`; per-session
   * override в сессии приоритетнее.
   */
  setMcpPolicy(policy: ToolsPolicy): void {
    this._mcpPolicy = policy;
  }

  /**
   * ADR-071 §2.6: live-применение instance-wide отключения инструментов
   * (runtime-настройка из админки). Жёсткое исключение из запроса независимо от
   * `tools.policy`; `runtime`-capability неотключаема (валидируется на API).
   */
  setToolsDisabled(config: ToolsDisabledConfig): void {
    this._toolsDisabled = {
      capabilities: [...(config.capabilities ?? [])],
      tools: [...(config.tools ?? [])],
    };
  }

  /**
   * ADR-126 §11: live-применение системного hard-gate скиллов (runtime-настройка).
   * Отключённые скиллы не попадают в каталог промпта и не грузятся тулом `skill`.
   */
  setSkillsDisabled(config: SkillsDisabledRequest): void {
    this._skillsDisabled = {
      categories: [...(config.categories ?? [])],
      groups: [...(config.groups ?? [])],
      skills: [...(config.skills ?? [])],
    };
  }

  /**
   * ADR-070 §2.9.1: live-применение доступности внешних программ окружения
   * (git/rg/sh). Вызывается один раз при старте (детекция) или при обновлении;
   * не задано — fail-open (`ALL_RUNTIME_DEPS_AVAILABLE`).
   */
  setRuntimeDeps(deps: RuntimeDeps): void {
    this._runtimeDeps = { ...deps };
  }

  /**
   * ADR-084: live-применение конфига decision-слоя (микро-каскад). Модель читает
   * конфиг геттером, поэтому достаточно обновить поле — пересоздание не нужно.
   */
  setDecisionConfig(config: DecisionConfig | null): void {
    this._decisionConfig = config;
  }

  /**
   * ADR-084: decision-провайдер по имени из пула (`ProviderPool.getDecisionProvider`
   * — всегда обёрнут в `GatewayProvider`). Нужен decision-маршрутизации внешних
   * событий (ADR-089): провайдеры не дёргаются напрямую, инвариант №3 сохранён.
   */
  getDecisionProvider(providerName: string, modelName: string): BaseProvider | null {
    return this._providerPool?.getDecisionProvider(providerName, modelName) ?? null;
  }

  /**
   * ADR-101: сборщик системного промпта (ADR-070) — **тот же инстанс**, что у
   * сессий. Движок пайплайнов использует его для agent-шага: шаг ≠ сессия
   * (ADR-101 §1), но промпт собирается той же подсистемой (иначе разойдутся
   * блоки, политики и кэш-маркеры).
   */
  getComposer(): SystemPromptComposer {
    return this._composer;
  }

  /**
   * ADR-135/PROP-135: вид среды исполнения инструментов — тот же, что в блоке
   * `[СРЕДА ИСПОЛНЕНИЯ]` основного промпта. Нужен контурам вне сессии
   * (агентский шаг пайплайна, саб-агент), чтобы они описывали ту же среду.
   */
  getEnvironmentKind(): ExecutionEnvironmentKind {
    return this._environmentKind;
  }

  /**
   * ADR-101/ADR-069: резолвер проектных инструкций — тот же инстанс, что у
   * сессий (политика trust/dedup/лимиты — общие). `null` — инструкции
   * инстанса выключены.
   */
  getInstructionsResolver(): ProjectInstructionsResolver | null {
    return this._instructionsResolver;
  }

  /**
   * ADR-036/ADR-101: обернуть провайдера в `GatewayProvider` — общая точка
   * обвязки для движков вне сессии (шаг пайплайна — не сессия, поэтому карта
   * обфускации пустая, как у пула провайдеров). Инвариант «любой LLM-вызов
   * через gateway» сохраняется.
   */
  wrapProviderWithGateway(provider: BaseProvider): BaseProvider {
    return poolGatewayFactory(this._depsSource())(provider);
  }

  /**
   * ADR-095 (шаг O5b-1): зависимости вынесенных обработчиков команд и скриптов
   * (`orchestrator/command-handlers.ts`).
   *
   * Собираются на каждый вызов: значения читаются здесь и сейчас, поэтому
   * позднее связывание (живые права сессии, тумблеры, каталог скриптов)
   * ведёт себя ровно как прежнее обращение к `this._X` внутри метода.
   * Функции-швы приходят замыканиями, чтобы модуль не знал класса.
   */

  /**
   * ADR-095 (шаг O1): зависимости сборки `ToolContext` — вынесенной в
   * `orchestrator/tool-context.ts` (`buildToolContext`).
   *
   * Собираются на каждый вызов: значения читаются здесь и сейчас, поэтому
   * позднее связывание (тумблеры фоновых прогонов, живые секреты, счётчики
   * саб-агентов) ведёт себя ровно как прежнее обращение к `this._X` внутри
   * метода. Функции-швы приходят замыканиями, чтобы модуль не знал класса.
   */


  /**
   * ADR-095 (шаг O5b-2): зависимости вынесенного восстановления открытых вызовов
   * (`orchestrator/resume-open-calls.ts`).
   *
   * Собираются на каждый проход: значения читаются здесь и сейчас, поэтому
   * позднее связывание (живой реестр тулов, права сессии, порты ожиданий) ведёт
   * себя ровно как прежнее обращение к `this._X` внутри метода. Функции-швы
   * приходят замыканиями, чтобы модуль не знал класса.
   */

  /**
   * ADR-070 §2.5: read-only диагностика состава системного промпта для API/UI.
   *
   * ADR-095 (шаг O9e): тело вынесено в `orchestrator/prompt.ts` (`getPromptInfo`);
   * здесь — публичная точка входа фасада с прежней сигнатурой.
   */
  /**
   * ADR-036: обфусцирует user-сообщение при сохранении в историю (до отправки
   * в LLM) — паттерн-детект + значения секретов vault, ссылки вместо значений.
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/security.ts`
   * (`obfuscateUserMessageForHistory`); здесь — публичная точка входа фасада с
   * прежней сигнатурой.
   */
  async obfuscateUserMessageForHistory(sessionId: string, message: Message): Promise<Message> {
    return obfuscateUserMessageForHistory(this._depsSource(), sessionId, message);
  }

  /**
   * ADR-071 §2.4: эффективный список MCP-серверов сессии (включая отключённые с
   * причиной) — единый источник для API `GET /sessions/:id/mcp` и промпта.
   *
   * ADR-095 (шаг O9f): тело вынесено в `orchestrator/misc.ts`
   * (`resolveMcpServers`); здесь — публичная точка входа фасада с прежней
   * сигнатурой.
   */
  async resolveMcpServers(session: Session): Promise<McpServerEffective[]> {
    return resolveMcpServers(this._depsSource(), session);
  }

  /**
   * Подключить MCP-серверы (best-effort, вне хода) — например, сразу после
   * включения сервера в сессии (`PUT /sessions/:id/mcp`) или появления его в
   * `project.mcp.defaultOn`: панель «MCP-серверы» показывает `подключён`
   * сразу, а не после первого хода. Статусы уходят клиентам слушателем
   * `McpManager` (`mcp.updated`, `action: 'status'`).
   */
  async ensureMcpServersConnected(names: readonly string[]): Promise<void> {
    const source = this._depsSource();
    const { mcpManager, toolRegistry } = source;
    if (!mcpManager || !toolRegistry || names.length === 0) return;
    try {
      await mcpManager.ensureToolsLoaded([...names], toolRegistry);
    } catch (err) {
      warning('MCP', `Подключение MCP-серверов по запросу не удалось: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async getPromptInfo(session: Session): Promise<PromptDiagnostics> {
    return getPromptInfoFn(this._depsSource(), session);
  }

  /**
   * processMessage callback для QueueProcessor.
   */
  createProcessMessage(): (
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    /** Номер попытки (1-based) для решения о терминальности сбоя (ADR-070 §2.6). */
    attempt?: number,
  ) => Promise<ProcessMessageResult> {
    return async (session, message, signal, publishChunk, attempt) => {
      const result = await this._processMessage(session, message, signal, publishChunk, attempt);
      // ADR-156: успешный конец хода освобождает список опробованных вариантов
      // модель-группы — failover живёт ровно один ход. Неуспешный (в т.ч.
      // recoverable-повтор) запись не снимает: она и есть основа следующего
      // выбора варианта; от следующего хода её отделяет ключ (`stream_id`).
      if (!result.error && this._modelGroupAttempts) {
        this._modelGroupAttempts.clear(session.id, modelGroupTurnKey(message, session));
      }
      return result;
    };
  }

  /**
   * ADR-095 (шаг O2): зависимости фазы подготовки шага цикла Tool Use
   * (`orchestrator/phases/tool-loop-prepare.ts`).
   *
   * Тот же приём, что у сборки `ToolContext`: живые значения читаются в момент
   * вызова (`_isCancelRequested`, `_budgets`), функции-швы приходят замыканиями
   * (снятие вопросов, авто-сжатие, steering, медиа, оценка промпта), поэтому
   * фаза не знает класса и не держит ссылки на него.
   */

  /**
   * ADR-095 (шаг O3): зависимости пролога хода
   * (`orchestrator/phases/tool-loop-start.ts`).
   *
   * Тот же приём, что у фаз подготовки: значения-снимки читаются в момент
   * вызова (`projectStore`, каталоги профилей, `defaultPlanMode`, `hooks`),
   * функции-швы приходят замыканиями (резолверы роли/принципала, права,
   * каталог/worktree, доступность внешних программ, ранние выходы, авто-имя),
   * поэтому фаза не знает класса и не держит ссылки на него.
   */

  /**
   * ADR-095 (шаг O4b): зависимости фазы вызова провайдера
   * (`orchestrator/phases/tool-loop-call.ts`).
   *
   * Тот же приём, что у прочих фаз: снимки читаются в момент вызова (порт
   * сессий, период персиста черновика, проба окна, бюджеты), функции-швы
   * приходят замыканиями — фаза не знает класса и не держит ссылки на него.
   */

  /**
   * ADR-095 (шаг O6): зависимости фазы исхода шага
   * (`orchestrator/phases/tool-loop-outcome.ts`).
   *
   * Персист сообщения, оценка/цена usage, повтор после переполнения,
   * прерванная генерация и записи `output_limit` — те же методы фасада
   * замыканиями: порядок side-effect'ов и тексты не меняются, модуль класса
   * не знает.
   */


  /**
   * ADR-095 (шаг O5a): зависимости исполнения батча тулов
   * (`orchestrator/phases/tool-loop-execute.ts`).
   *
   * Тот же приём, что у прочих фаз: снимки читаются в момент вызова (журнал
   * исполнений команд, зеркальный чекер, реестр инструментов, шина хуков),
   * функции-швы приходят замыканиями — модуль класса не знает и ссылок на него
   * не держит. Среды соседних швов (`plan`/`commit`/`approvals`) собираются
   * один раз на шаг: значения-снимки (реестр, хуки, аудит) за шаг не меняются.
   */

  async _processMessage(
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    attempt?: number,
  ): Promise<ProcessMessageResult> {
    // ADR-095 (шаг O3): пролог хода — принципал и проектный allowlist агента,
    // authority-контекст, каталог/worktree и периметр сессии, режимы, хук
    // `message_received`, права, профили исполнения/браузера, доступность
    // внешних программ и ранние выходы (системные сообщения, `/`-команды,
    // micro-first) — вынесен в `orchestrator/phases/tool-loop-start.ts`;
    // порядок резолвов и side-effect'ов прежний.
    const start = await runToolLoopStart(
      { session, message, signal, publishChunk, attempt },
      buildToolLoopStartDeps(this._depsSource()),
    );
    if (start.kind === 'stop') return start.result;
    const {
      streamId, effectiveAgentRole, author, turnPrincipal, toolPrincipal,
      authorityTurn, streamStartedAt, debugCollector, planMode, agentDef,
      maxIterations, effectiveReasoningLevel, executionProfileResolution,
      browserProfileResolution,
    } = start.state;
    // Каталог/worktree, проект и права ход переопределяет дальше (тулы
    // `project_*`/`worktree`, выдача гранта в сессии) — здесь они `let`, как и
    // в прежнем прологе: фаза отдаёт их стартовые значения.
    let { workingDir, sessionWorktree } = start.state;
    let projectForState = start.state.projectForState;
    let projectRoot = start.state.projectRoot;
    let workspaceReady = start.state.workspaceReady;
    let allowedRoots = start.state.allowedRoots;
    let sessionMode = start.state.sessionMode;
    let planApproved = start.state.planApproved;
    let effectivePermissionConfig = start.state.effectivePermissionConfig;
    let permissionEvaluator = start.state.permissionEvaluator;

    // ADR-118 §1: ход = последовательность шагов. Идентификатор хода стабилен
    // для всех шагов хода; `turn.started`/`turn.finished` открывают и закрывают
    // ход в канале сессии.
    const turnId = `turn_${generateId()}`;
    /** `turn.started` опубликован (значит, ход нужно закрыть `turn.finished`). */
    let turnStarted = false;

    try {
      // Этап 1 roadmap 0.13 (блок 3): «ход → сессия» — нужно для «Стопа»:
      // `cancel(streamId)` знает только ход, а снимать открытые вопросы нужно
      // у сессии. Запись снимается в `finally` ниже.
      this._streamSessions.set(streamId, session.id);
      // ADR-095 (шаг 6b-1): подготовка запроса (провайдер → MCP-скоуп →
      // state-сообщения → промпт Composer'ом → инструменты → cancel-токен)
      // вынесена в `orchestrator/phases/process-setup.ts`; порядок прежний.
      const setup = await runProcessSetup({
        session, message, signal, streamStartedAt, debugCollector, streamId,
        projectForState, workingDir, projectRoot, workspaceReady, agentDef, effectiveAgentRole,
        effectiveReasoningLevel, sessionMode, planMode, planApproved, author, attempt,
      }, buildProcessSetupDeps(this._depsSource(), {
        // ADR-155 (аддендум): контекст хода для закрытия открытых вызовов в
        // начале хода — те же значения, что у цикла шага (провайдер добавит
        // сама подготовка после выбора маршрута).
        session, message, signal, streamId, projectForState, workingDir,
        ...(allowedRoots ? { allowedRoots } : {}),
        ...(sessionWorktree ? { sessionWorktree } : {}),
        toolPrincipal, effectiveAgentRole, executionProfileResolution, browserProfileResolution,
        workspaceReady, publishChunk, sessionMode, planMode, planApproved,
        permissionEvaluator, permissionConfig: effectivePermissionConfig,
        agentDef, turnPrincipal, authorityTurn,
      }));
      if (setup.failed) return setup.result;

      // ADR-118 §1/§10: реплика, с которой ход начался, получает `turnId` — по
      // решению пользователя (override) ход идёт даже при превышении окна: он
      // принимает риск осознанно (`allowOverContext`). Блокировка в таком ходе
      // снята и здесь, и в шаге цикла — иначе кнопка «Всё равно отправить»
      // вела бы в тот же отказ, но уже без решения пользователя.
      const turnContextOverride = message.metadata?.context_override === true;
      if (!turnContextOverride && message.role === MessageRole.USER
        && (this._contextWindowPolicy?.() ?? 'warn') !== 'off') {
        // Модель хода — фактическая (резолвер установки), а не только настройка.
        const modelForCheck = setup.state.modelName || session.settings.model || '';
        // Сообщение об ошибке — тот же ключ, что у 409 приёма (ADR-041).
        const turnEstimate = estimateTokens(
          estimatePromptCharsFn(
            setup.state.baseLlmMessages,
            setup.state.finalSystemPrompt,
            setup.state.tools as Record<string, unknown>[] | undefined,
          ),
          setup.state.loadedTokenRatio,
        );
        const fit = await this.checkContextFit({ session, estimatedTokens: turnEstimate });
        // Источник, который не различает каталог и справочник (частичный мок/
        // альтернативная реализация), блокировку на СТАРТЕ не даёт: шаг цикла
        // ниже продолжает работать по прежнему правилу. Предохранитель старта —
        // новая строгая проверка, и она должна быть уверена, что окно — факт
        // из каталога, а не оценка.
        const sourceKnowsCatalog = typeof (this._optimizer as ContextWindowProbe | null)
          ?.getCatalogContextWindow === 'function';
        if (sourceKnowsCatalog && !fit.ok) {
          const overText = sm('session.context_window_exceeded', {
            estimated: String(fit.details.estimatedTokens),
            model: fit.details.model ?? session.settings.model ?? '-',
            window: String(fit.details.windowTokens),
            needed: String(fit.details.allowLimit),
          });
          warning(
            'ORCHESTRATOR',
            `Промпт хода не влезает в окно модели: оценка ${fit.details.estimatedTokens} > лимит ${fit.details.allowLimit} `
              + `(окно ${fit.details.windowTokens}, превышение ${fit.details.overBy}) — LLM-вызов не отправлен`,
          );
          // ADR-150: durable-запись причины (`context_budget`) — тот же писатель,
          // что у цикла сабагента (`tokens`/`steps` уже есть в формате).
          try {
            await appendStopRecord({
              sessionManager: this._sessionManager,
              eventBus: this._eventBus,
              sessionId: session.id,
              input: {
                reason: 'context_budget',
                tokens: fit.details.estimatedTokens,
                steps: 0,
                ...(setup.state.providerName ? { provider: setup.state.providerName } : {}),
                ...(modelForCheck ? { model: modelForCheck } : {}),
                ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
                streamId,
                ...(turnContextOverride ? { retrySuppressed: true } : {}),
              },
              dedupeKey: streamId,
              obfuscate: (m) => this.obfuscateUserMessageForHistory(session.id, m),
            });
          } catch (recordError) {
            warning(
              'ORCHESTRATOR',
              `Не удалось записать причину остановки (context_budget): ${recordError instanceof Error ? recordError.message : String(recordError)}`,
            );
          }
          // `last_error` — служебная пометка реплики хода (точечно, без
          // `touchUpdatedAt`): UI показывает плашку по тому же ключу.
          try {
            const triggerMessage = session.messages.find(
              (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
            );
            if (triggerMessage) {
              await this._sessionManager.mutateMessage(session.id, triggerMessage.id, (target) => {
                target.metadata = { ...(target.metadata ?? {}), last_error: overText };
              }, { touchUpdatedAt: false });
            }
          } catch (markError) {
            warning(
              'ORCHESTRATOR',
              `Не удалось записать last_error: ${markError instanceof Error ? markError.message : String(markError)}`,
            );
          }
          // Терминальный исход без обращения к провайдеру: очередь снимает
          // сообщение и публикует сводку, клиент получает `stream.error` без
          // `can_retry` (кнопки «Повторить» нет).
          return { error: overText, errorType: 'context_length', canRetry: false };
        }
      }

      // Авто-именование сессии — сразу после подготовки запроса (провайдер уже
      // выбран роутером), до `turn.started`. Fire-and-forget: ход не ждёт LLM.
      maybeAutoTitle(this._depsSource(), session, setup.state.provider, setup.state.providerName);
      // ADR-118 §1/§10: реплика, с которой ход начался, получает `turnId` — по
      // нему UI группирует сегменты хода, а `disabled-turns` гасит ход.
      // Обновление одно на ход (до `turn.started`), уже размеченное не трогаем.
      await markTurnUserMessage(this._depsSource(), session.id, message, turnId);
      // ADR-118 §4: ход начался (реплика пользователя — id её сообщения).
      // Агент/провайдер/модель — аддитивно: `stream.start` несёт их только на
      // первой попытке, а повтор открывает **новый** ход — без этих полей
      // шапка ответа-повтора пуста до первого assistant-сообщения.
      publishTurnStarted(publishChunk, {
        turnId,
        messageId: message.id,
        ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
        ...(setup.state.providerName ? { provider: setup.state.providerName } : {}),
        ...(setup.state.modelName ? { model: setup.state.modelName } : {}),
      });
      turnStarted = true;
      const {
        provider, providerName, modelName, routingDecision, language,
        activeMcpServers, activeMcpSet, toolsPolicy, mcpPolicy,
        finalSystemPrompt, promptMeta,
        skillsCatalog, projectInstructions, loadedTokenRatio, messagesForLlm,
        cancelToken, toolAbortController,
      } = setup.state;
      /**
       * ADR-095 (шаг O4a): состояние хода — накопления прогона и шага (история
       * и инструменты шага, счётчики шагов и сжатий, аккумуляторы финального
       * ответа, исход хода, записи шагов стрима, предохранитель бюджета) —
       * `orchestrator/tool-loop/cycle-state.ts` (`ToolLoopState`).
       * Объявлений этих переменных в теле больше нет: обращение — через `st`;
       * ниже — те же присваивания в прежнем порядке и с прежними значениями.
       */
      const st = createToolLoopState();

      st.baseLlmMessages = setup.state.baseLlmMessages;
      st.tools = setup.state.tools;

      // 6. Tool loop — stream LLM, execute tools, continue until no tool calls
      st.toolIteration = 0;
      st.agentSteps = 0;
      st.outputLimitStreak = 0;
      st.overflowRecoveryAttempted = false;
      st.midTurnCompressions = 0;
      st.currentMessages = [...st.baseLlmMessages];
      st.outboundParts = [];
      st.doomLoopTracker = new Map();
      st.finalContent = '';
      st.allReasoning = [];
      st.toolErrorRemarkSent = false;
      st.pendingToolErrorRemark = false;
      st.allIntermediateTexts = [];
      st.finalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      st.turnUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      st.turnCostByCurrency = {};
      st.turnCostBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      st.allToolCalls = [];
      st.hadDeny = false;
      st.roleBlocked = false;
      st.denyRepeatCount = 0;
      st.denyLoopExceeded = false;
      st.cancelledBeforeFinal = false;
      st.currentDraft = null;
      st.stepLimitStepRecord = null;

      // ADR-118 §4: live-статистика расхода удалена вместе с `stream.usage` —
      // расход шага публикуется в `step.finished` (usage/модель/стоимость).

      st.lastIterationPromptChars = estimatePromptCharsFn(
        st.currentMessages, finalSystemPrompt, st.tools as Record<string, unknown>[] | undefined,
      );

      // ADR-115: id модели хода для шва доставки медиа (`_prepareRequestMedia`) —
      // тот же приоритет, что у провайдера хода: модель провайдера → имя модели
      // маршрута → настройка сессии.
      const stepModelId = provider.model || modelName || session.settings.model || '';
      // Предупреждение о заполненности контекстного окна (fire-and-forget, не блокирует вызов)
      publishContextLimitWarning(this._depsSource(), session.id, modelName, messagesForLlm);

      st.stepLimitStepDone = false;
      st.stepLimitExecuted = false;
      st.budgetStop = null;
      while (st.agentSteps < maxIterations || !st.stepLimitStepDone) {
        // ADR-095 (шаг O2): первая фаза хода — проверка отмены, авто-сжатие
        // посреди хода, инъекции steering, бюджет, ремарка о провале тула,
        // шаг-лимит, медиа (ADR-115) и сборка запроса — вынесена в
        // `orchestrator/phases/tool-loop-prepare.ts`; порядок прежний.
        const prepared = await runToolLoopPrepare({
          session, provider, publishChunk, streamId, turnId,
          effectiveAgentRole, author, cancelToken, currentMessages: st.currentMessages, baseLlmMessages: st.baseLlmMessages,
          agentSteps: st.agentSteps, toolIteration: st.toolIteration, maxIterations,
          providerName, modelName, stepModelId, language, workingDir, workspaceReady,
          finalSystemPrompt, tools: st.tools,
          stepLimitStepDone: st.stepLimitStepDone, stepLimitExecuted: st.stepLimitExecuted, budgetStop: st.budgetStop,
          toolErrorRemarkSent: st.toolErrorRemarkSent, pendingToolErrorRemark: st.pendingToolErrorRemark, midTurnCompressions: st.midTurnCompressions,
          lastIterationPromptChars: st.lastIterationPromptChars,
        }, buildToolLoopPrepareDeps(this._depsSource(), session));
        if (prepared.kind === 'stop') {
          // Отмена хода: прежний `break` из головы цикла — тот же исход.
          st.cancelledBeforeFinal = true;
          break;
        }
        // Фаза вернула обновлённое состояние шага: те же значения, что получила
        // на входе, плюс изменения этого шага (сжатие/бюджет/ремарка/шаг-лимит).
        st.stepLimitStepDone = prepared.stepLimitStepDone;
        st.stepLimitExecuted = prepared.stepLimitExecuted;
        st.budgetStop = prepared.budgetStop;
        st.toolErrorRemarkSent = prepared.toolErrorRemarkSent;
        st.pendingToolErrorRemark = prepared.pendingToolErrorRemark;
        st.midTurnCompressions = prepared.midTurnCompressions;
        st.lastIterationPromptChars = prepared.lastIterationPromptChars;
        st.baseLlmMessages = prepared.baseLlmMessages;
        const stepLimitStep = prepared.stepLimitStep;
        const stepMessages: LLMMessage[] = prepared.stepMessages;

        // ADR-095 (шаг O4b): вызов провайдера и стрим шага (ресурсы шага —
        // идентификатор сообщения, тайминги, черновик; предохранитель
        // контекстного окна; сам вызов и накопление ответа) вынесены в
        // `orchestrator/phases/tool-loop-call.ts`; порядок прежний.
        const called = await runToolLoopCall({
          st, session, provider, providerName, modelName, streamId, turnId,
          streamStartedAt, effectiveAgentRole, agentDef, loadedTokenRatio,
          finalSystemPrompt, debugCollector, cancelToken, publishChunk,
          stepLimitStep, stepMessages, turnContextOverride,
        }, buildToolLoopCallDeps(this._depsSource()));
        // ADR-095 (шаг O6): решение по исходу шага и его фиксация (прерывание
        // генерации, отмена, сбой с повтором после сжатия, лимит вывода,
        // финальный ответ, persist шага с вызовами) — вынесены в
        // `orchestrator/phases/tool-loop-outcome.ts`; порядок прежний.
        const outcome = await runToolLoopOutcome({
          st, called, session, provider, providerName, streamId, turnId,
          streamStartedAt, modelName, language, effectiveAgentRole, author,
          finalSystemPrompt, promptMeta, debugCollector, cancelToken, publishChunk,
        }, buildToolLoopOutcomeDeps(this._depsSource()));
        if (outcome.kind === 'failed') {
          // Сбой вызова: шаг и ход уже закрыты фазой (`step.finished`/`turn.finished`),
          // терминальный исход (durable-причина + `stream.error`) — общий
          // обработчик сбоя, как и прежде.
          turnStarted = false;
          this._cancellationTokens.delete(streamId);
          return handleSessionLlmFailure(this._depsSource(), session.id, streamId, outcome.error, attempt, {
            durationMs: Date.now() - streamStartedAt,
            // ADR-102: расход неудавшегося вызова оценивается в обработчике и
            // пишется как aux `llm-error`; счётчики получают предыдущие шаги
            // (`turnUsage`) + этот вызов.
            usage: called.step.usage,
            turnUsage: st.turnUsage,
            model: resolveMessageModel(called.step.chunkModel, st.finalModel, provider, session),
            providerName,
            agentRole: effectiveAgentRole,
            content: called.step.content,
            promptChars: called.step.iterationPromptChars,
          });
        }
        if (outcome.kind === 'terminal') {
          // Шаг и ход закрыты отменой: снимаем ресурсы прогона и возвращаем
          // результат хода (прежний порядок: `turnStarted` → токен → возврат).
          if (outcome.turnFinished) turnStarted = false;
          this._cancellationTokens.delete(streamId);
          return outcome.result;
        }
        // `retry` — повтор шага после сжатия контекста (переполнение);
        // `next-step` — следующий LLM-вызов (прерванная генерация либо
        // инструкция продолжить обрезанный ответ).
        if (outcome.kind === 'retry' || outcome.kind === 'next-step') continue;
        // Финальный ответ (вызовов нет): финал хода собирает эпилог метода.
        if (outcome.kind === 'final') break;

        // ADR-095 (шаг O5a): батч тулов шага — план вызовов (аргументы, хуки,
        // права, подтверждения), исполнение, решения по подтверждениям и
        // фиксация (события `tool_call.*`, tool-сообщения, метаданные шага,
        // смена режима/проекта, пересборка набора тулов) — вынесен в
        // `orchestrator/phases/tool-loop-execute.ts`; порядок прежний.
        const batch = await runToolLoopExecute({
          st, step: called.step, session, message, streamId, turnId,
          projectForState, workingDir, projectRoot, workspaceReady, allowedRoots, sessionWorktree,
          sessionMode, planMode, planApproved, effectivePermissionConfig, permissionEvaluator,
          provider, providerName, modelName, toolPrincipal, effectiveAgentRole, agentDef,
          language, projectInstructions, activeMcpServers, activeMcpSet, skillsCatalog,
          executionProfileResolution, browserProfileResolution, finalSystemPrompt,
          publishChunk, cancelToken, toolAbortController, debugCollector, maxIterations,
          turnPrincipal, authorityTurn,
          ...(loadedTokenRatio !== undefined ? { tokenRatio: loadedTokenRatio } : {}),
        }, buildToolLoopExecuteDeps(this._depsSource()));
        // Решения батча, меняющие состояние хода (смена режима/проекта, грант
        // «Разрешить в сессии», пересборка набора тулов), — те же переменные
        // цикла, что и прежде: фаза отдаёт их значения.
        ({
          workingDir, sessionWorktree, projectForState, projectRoot, workspaceReady, allowedRoots,
          sessionMode, planApproved, effectivePermissionConfig, permissionEvaluator,
        } = batch);
        // Входы хвоста шага: вызовы ответа модели (для `tool_call.loop`) и
        // текст шага — те же значения, что и прежде (флаг шаг-лимита живёт в
        // `prepared.stepLimitStep`).
        const toolCalls = called.step.toolCalls ?? [];
        const accumulatedContent = called.step.content;
        // ADR-070 §2.8: durable `mode_change` вставляется после ВСЕХ
        // tool-результатов итерации — флаг пришёл из фазы фиксации.
        const modeChangePending = batch.modeChangePending;


        // ─── Doom-loop в hard-режиме: ход останавливается ──────────────
        // Мягкий режим ограничился парным `tool.doom_loop`-результатом (выше) и
        // продолжил цикл. Жёсткий — терминальный исход: ошибка уходит в
        // штатную обработку (`reason: 'internal'`, `metadata.doom_loop`),
        // человек продолжает ход кнопкой «Продолжить»/resume.
        if (st.doomHardStop) {
          throw new DoomLoopStopError(st.doomHardStop.tool, st.doomHardStop.count);
        }

        // Шаг-лимит: вызовы не исполнялись — ход завершается сразу после
        // парных tool-результатов. Текст ответа модели (если был) становится
        // отчётом; пустой — `session.steps_limit` (см. process-finalize).
        if (stepLimitStep) {
          st.finalContent = accumulatedContent;
          break;
        }

        // ADR-070 §2.8: durable `mode_change` — после ВСЕХ tool-результатов
        // итерации (пары assistant(tool_calls) → tool не разорваны) и до
        // следующего LLM-вызова. Синтетическое user-сообщение с
        // `<system-state>` тоже дописывается здесь — в текущий диалог.
        if (modeChangePending) {
          await appendModeChangeState(
            this._depsSource(),
            session, sessionMode, planMode, planApproved, language, st.currentMessages,
            collectUnavailableTools(
              this._depsSource(),
              session, sessionMode, planMode, planApproved, agentDef, activeMcpServers,
              { builtin: toolsPolicy !== 'available', mcp: mcpPolicy !== 'available' },
              workspaceReady,
            ),
          );
        }

        // Мягкий гейт «утверждает действие без tool-вызовов»: в пачке
        // инструментов был результат с `isError` — модель часто отвечает текстом
        // «я всё сделал», не исправив вызов. Сама ремарка добавляется на
        // **границе следующего шага** (`pendingToolErrorRemark`), после инъекций
        // steer: она уходит только в запрос, а история не правится.
        const stepToolError = st.allToolCalls.some((call) => {
          if (call.iteration !== st.toolIteration) return false;
          const result = call.result as { isError?: boolean } | undefined;
          return result?.isError === true;
        });
        if (stepToolError) {
          if (!st.toolErrorRemarkSent) st.pendingToolErrorRemark = true;
        }

        // Отмена между тулами итерации (например во время IPI-обработки) —
        // тоже завершаем как отмену, а не идём на следующую LLM-итерацию.
        // «Стоп» приоритетнее любого deny: ход завершается как отмена.
        if (cancelToken.cancelled || toolAbortController.signal.aborted) {
          st.cancelledBeforeFinal = true;
          break;
        }

        // Защита от бесконечного повтора одинаковых deny-вызовов: tool_result
        // итерации уже в истории (пары assistant(tool_use) → tool не рвутся),
        // следующую LLM-итерацию не запускаем. Финальный текст — фоллбек
        // `session.denied_blocked` (hadDeny), см. process-finalize.
        if (st.denyLoopExceeded) {
          warning(
            'ORCHESTRATOR',
            `Повторяющиеся deny-вызовы (${st.denyRepeatCount} подряд) — ход завершается`,
          );
          break;
        }

        // ADR-115 §«Медиа из инструментов»: вложения результатов тулов этой
        // итерации — отдельной user-репликой в текущий ход (после tool-сообщений,
        // до следующего LLM-вызова). Отменённый ход следующую итерацию не
        // запускает — инъекция не нужна; deny-результаты вложений не несут.
        await injectToolAttachments(this._depsSource(), {
          session,
          // Накопленные результаты хода (`allToolCalls`), а не сырые
          // `toolCalls` ответа модели: у последних нет ни `result`, ни
          // `iteration` — инъекция не увидела бы ни одного вложения.
          toolCalls: st.allToolCalls,
          iteration: st.toolIteration,
          currentMessages: st.currentMessages,
          providerName,
          modelId: provider.model || modelName || session.settings.model || '',
          language,
          workingDir,
          workspaceReady,
          agentRole: effectiveAgentRole,
          author,
          publishChunk,
        });

        publishChunk('tool_call.loop', {
          stream_id: streamId,
          session_id: session.id,
          iteration: st.toolIteration,
          total_tool_calls: toolCalls.length,
        });

        st.toolIteration++;
        st.agentSteps++;
      }

      // Этап 1 roadmap 0.13 (блок 3): конец хода — снимаем вопросы **этого**
      // хода (оставшиеся `pending`). Вопросы других ходов/сессий не трогаем.
      await cancelTurnQuestions(this._depsSource(), session.id, streamId);

      // ADR-095 (шаг 6b-1): эпилог (ветка отмены до финального сохранения,
      // фоллбек-тексты, quality-check/escalation, персист tool-chain, финальное
      // сообщение, `stream.done`, авто-тайтл, триггеры оптимизации контекста)
      // вынесен в `orchestrator/phases/process-finalize.ts`.
      const finalizeOutcome = await runProcessFinalize(
        { session, streamId, publishChunk, debugCollector, streamStartedAt, streamTiming: st.lastStepTiming },
        {
          cancelledBeforeFinal: st.cancelledBeforeFinal, lastChunkModel: st.lastChunkModel, finalModel: st.finalModel, finalUsage: st.finalUsage, finalContent: st.finalContent, fallbackI18n: st.fallbackI18n,
          // Причина завершения финального ответа: `max_tokens` при пустом
          // `content` — исчерпанный лимит вывода, а не пустой ответ модели.
          finishReason: st.finalFinishReason,
          // ADR-102: расход хода (сумма шагов) — в счётчики сессии и аналитику;
          // `finalUsage` — расход последнего вызова.
          turnUsage: st.turnUsage,
          turnCostByCurrency: st.turnCostByCurrency,
          turnCostBreakdown: st.turnCostBreakdown,
          hadDeny: st.hadDeny, toolIteration: st.toolIteration, maxIterations, stepLimitExecuted: st.stepLimitExecuted,
          roleBlocked: st.roleBlocked, roleBlockedTool: st.roleBlockedTool, roleBlockedAgent: st.roleBlockedAgent,
          lastIterationPromptChars: st.lastIterationPromptChars, allReasoning: st.allReasoning, allIntermediateTexts: st.allIntermediateTexts, allToolCalls: st.allToolCalls,
          currentMessages: st.currentMessages, promptMeta, loadedTokenRatio, routingDecision,
          provider, providerName, effectiveAgentRole, effectiveReasoningLevel, finalSystemPrompt,
          currentDraft: st.currentDraft,
          // ADR-118 §1/§4: ход и финальный шаг (сообщение/индекс).
          turnId,
          finalStepIndex: st.toolIteration,
          finalStepMessageId: st.lastStepMessageId,
          finalStepStartedAt: st.lastStepStartedAt,
          finalStepDurationMs: st.lastStepDurationMs,
          // ADR-118 §1: запись шага-лимита (если шаг закрыт вызовами) —
          // финализация дополняет её, а не создаёт дубль с тем же текстом.
          stepLimitStepRecord: st.stepLimitStepRecord,
          // ADR-115 (outbound): медиа-части ответа (`send_attachment`).
          outboundParts: st.outboundParts,
        },
        buildProcessFinalizeDeps(this._depsSource(), {
          session,
          language,
          workingDir,
          workspaceReady,
        }),
      );
      // ADR-157: мягкий/жёсткий лимит бюджета — durable-причина **после** финала
      // (лента и контекст читаются сверху вниз: сначала «что успели», потом
      // «почему остановилось») и `queueStopped`, чтобы следующий ход не
      // стартовал без человека. Ошибки записи финализацию не отменяют.
      if (st.budgetStop) {
        await applyBudgetStop(this._depsSource(), {
          sessionId: session.id,
          streamId,
          turnId,
          providerName,
          model: st.finalModel ?? session.settings.model,
          agentRole: effectiveAgentRole,
          verdict: st.budgetStop,
        });
      }
      return finalizeOutcome;
    } catch (e) {
      const errMsg = String(e);
      warning('ORCHESTRATOR', `Unexpected error: ${errMsg}`);
      this._cancellationTokens.delete(streamId);
      // ADR-118 §4: ход, начатый публикацией `turn.started`, закрывается
      // терминальным статусом (иначе клиент ждёт конца хода бесконечно).
      if (turnStarted) {
        publishTurnFinished(publishChunk, { turnId, status: 'error' });
        turnStarted = false;
      }
      // Внешний catch может сработать до инициализации локальных переменных
      // (usage/model/prompt) — берём безопасный минимум.
      return handleSessionLlmFailure(this._depsSource(), session.id, streamId, e, attempt, {
        durationMs: Date.now() - streamStartedAt,
        model: session.settings.model,
        providerName: session.settings.provider,
        agentRole: effectiveAgentRole,
        // Doom-loop (hard): причина исхода — `internal` (не ошибка провайдера):
        // `handleLlmFailure` пишет durable-запись с `reason: 'internal'` и
        // `metadata.doom_loop`, авторетраи выключает (“Продолжить” — за человеком).
        ...(e instanceof DoomLoopStopError ? { errorType: 'internal' } : {}),
      });
    } finally {
      this._streamSessions.delete(streamId);
    }
  }

  /**
   * ADR-118 §1/§10: метка хода на реплике пользователя, с которого ход начался.
   *
   * UI группирует сегменты хода по `turn_id`, а подавление отключённых реплик
   * (`engine/context/disabled-turns.ts`) гасит ход именно по `turnId` — без
   * метки на user-сообщении работает только legacy-фоллбек «по соседству».
   * Обновление одно на ход — двумя точечными мутациями (`currentStream`, затем
   * само сообщение по `id`); реплику с уже проставленным `turnId` не
   * перезаписываем. Обе записи идут **без** `touchUpdatedAt`: метка хода —
   * служебная и не должна сдвигать время изменения сессии (паритет с прежним
   * `saveSession`, который его не бампил). Best-effort: сбой записи ход не
   * роняет (метка нужна UI и подавлению, а не самому ответу).
   */
  cancel(streamId: string): void {
    const token = this._cancellationTokens.get(streamId);
    if (token) token.cancel();
    // Этап 1 roadmap 0.13 (блок 3): «Стоп» снимает открытые вопросы сессии —
    // иначе вопрос остался бы ждать ответа уже после отмены хода. Сигнал
    // отмены тула (`toolAbortController`) снимает вопрос сам, но сигнал может
    // не дойти (вопрос задан вне выполняющегося тула) — снимаем явно.
    const sessionId = this._streamSessions.get(streamId);
    if (sessionId && this._questionService) {
      void this._questionService.cancelSession(sessionId, 'aborted').catch(() => {
        // Отмена вопросов не должна ронять «Стоп».
      });
    }
  }

  /**
   * Отменить **все** активные ходы (graceful shutdown).
   *
   * Семантика — та же, что у `cancel(streamId)`: сигнал отмены токена + снятие
   * открытых вопросов сессии. Возвращает число отменённых стримов; повторный
   * вызов — `0` (токены снимаются самими ходами в `finally`). Не бросает:
   * сбой отмены одного хода не должен оставить остальные живыми.
   *
   * `reason` — только для журнала (у `cancel` причины нет: отмена одна).
   */
  cancelAll(reason?: string): number {
    const streamIds = [...this._cancellationTokens.keys()];
    let cancelled = 0;
    for (const streamId of streamIds) {
      try {
        this.cancel(streamId);
        cancelled++;
      } catch (err) {
        warning(
          'ORCHESTRATOR',
          `отмена хода ${streamId} не выполнена: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (cancelled > 0) {
      info('ORCHESTRATOR', `отменено активных ходов: ${cancelled}${reason ? ` (${reason})` : ''}`);
    }
    return cancelled;
  }

  /**
   * Сессии с активными ходами (для graceful shutdown: после `cancelAll` нужно
   * дождаться снятия маркера `currentStream` и закрыть историю залипших).
   *
   * Источник — карта «ход → сессия»: она заполняется в начале хода и
   * очищается в `finally`, поэтому покрывает и ходы, до регистрации токена
   * которых дело не дошло.
   */
  activeSessionIds(): string[] {
    return [...new Set(this._streamSessions.values())];
  }

  /**
   * Регистрация внешнего cancel-токена (resume саб-агента): позволяет отменить
   * фоновый прогон обычным путём — orchestrator.cancel(streamId) из
   * POST /sessions/:id/abort (токен ищется в общей карте по streamId).
   */
  registerCancelToken(streamId: string, token: CancellationToken): void {
    this._cancellationTokens.set(streamId, token);
  }

  unregisterCancelToken(streamId: string): void {
    this._cancellationTokens.delete(streamId);
  }

  /**
   * B2: возобновление прерванной/ошибочной дочерней сессии саб-агента.
   * Валидация и захват блокировки — синхронно (ошибки маппятся route-ом в
   * 400/404/409), выполнение — фоновое (mimo очереди: у дочерней сессии нет
   * своего QueueProcessor). Защита от двойного resume — acquireLock +
   * currentStream (последний также делает сессию abort-совместимой).
   *
   * ADR-149: `opts.prompt` — новые указания (в историю ребёнка пишется
   * обычное user-сообщение вместо служебного маркера), `opts.model`/
   * `opts.provider` — смена пары прогона ребёнка (настройки сессии).
   */
  async startSubagentResume(childSessionId: string, opts?: {
    prompt?: string;
    model?: string;
    provider?: string;
  }): Promise<{
    status: 'started';
    child_session_id: string;
    parent_session_id: string;
    stream_id: string;
  }> {
    return startSubagentResume(
      subagentResumeDeps(buildSubagentResumeDepsSource(this._depsSource())),
      childSessionId,
      opts,
    );
  }

  /**
   * ADR-155 п. 4/6: доиграть открытые `task`-вызовы сессии — возобновить детей и
   * записать их итоги tool-результатами с теми же `tool_call_id`.
   *
   * Восстановление — **деревом от корня**: сначала оживает корень (boot
   * `resume-main` или ручное «Продолжить»), и только он закрывает свои открытые
   * вызовы, доигрывая детей. Дети, чей вызов у родителя уже закрыт («сиротские»),
   * так не поднимаются никогда — их просит человек (`task.resume_session_id`).
   *
   * Итог каждого вызова: доигранный ребёнок (`resumed`), error-конверт
   * `task.resume_failed` (`failed` — ребёнок занят/недоступен) или tombstone
   * `tool.result_lost` для прочих инструментов (`tombstoned`). Идемпотентно:
   * закрытые вызовы в следующий раз не находятся, поэтому boot и ручной повтор
   * могут звать метод подряд без двойного прогона ребёнка.
   *
   * Без `sessionManager` (оркестратор собран без хранилища — тестовые/урезанные
   * сборки) — no-op: читать историю нечем, а падать на восстановлении нельзя.
   */
  async replayOpenTaskCalls(sessionId: string): Promise<{
    resumed: number;
    failed: number;
    tombstoned: number;
    expired?: number;
  }> {
    if (!this._sessionManager) return { resumed: 0, failed: 0, tombstoned: 0 };
    // Уже идёт (boot и ручной повтор одновременно) — второй проход записал бы
    // второй tool-результат на тот же вызов (протокол — ровно один).
    return replayOpenTaskCalls(
      subagentResumeDeps(buildSubagentResumeDepsSource(this._depsSource())),
      sessionId,
    );
  }

  /**
   * ADR-095 (шаг O7): источник зависимостей resume-пути — приватные резолверы
   * фасада (значения читаются в момент вызова; bound-методы/замыкания не
   * вычисляются при сборке — порядок вычисления как у прежнего `_subagentResumeDeps`).
   */




  /**
   * Pre-flight проверка объёма промпта относительно окна модели — **единый
   * шов** (`assertContextFits`) для приёма сообщения (`POST /sessions/:id/prompt`)
   * и страховки на старте хода.
   *
   * ADR-095 (шаг O9d): тело вынесено в `orchestrator/context-flow.ts`
   * (`checkContextFit`); здесь — публичная точка входа фасада с прежней
   * сигнатурой.
   */
  async checkContextFit(input: {
    session: Pick<Session, 'settings' | 'contextTokens'>;
    /** Готовая оценка промпта (токены) — если посчитана по истории. */
    estimatedTokens?: number;
    /** Дополнительные символы нового сообщения (оценка `chars / ratio`). */
    incomingChars?: number;
  }): Promise<ContextFitResult> {
    return checkContextFitFn(this._depsSource(), input);
  }

  /**
   * Ручная компактизация контекста сессии (`POST /sessions/:id/context/compact`).
   *
   * ADR-095 (шаг O9d): тело вынесено в `orchestrator/context-flow.ts`
   * (`compactSessionContext`); здесь — публичная точка входа фасада с прежней
   * сигнатурой.
   */
  async compactSessionContext(sessionId: string): Promise<{
    compressed: boolean;
    before_tokens?: number;
    after_tokens?: number;
    reason?: string;
  }> {
    return compactSessionContextFn(this._depsSource(), sessionId);
  }

  static _sessionMessagesToLlm(
    messages: Message[],
    currentAgentRole?: string,
    currentAuthor?: string,
    currentPair?: CurrentModelPair,
    options?: LlmHistoryOptions,
  ): LLMMessage[] {
    return sessionMessagesToLlmFn(messages, currentAgentRole, currentAuthor, currentPair, options);
  }

  /**
   * ADR-104 (этап 2): прервать текущую генерацию, НЕ завершая ход.
   *
   * В отличие от `cancel` («Стоп», ADR-005): ход продолжается — обрывается
   * только генерация, а сообщение пользователя вплетается на ближайшей
   * границе шага. Выполняющийся инструмент НЕ прерывается
   * (`toolAbortController` не трогаем) — необратимые операции не бросаются
   * на полпути.
   *
   * @param streamId — id живого стрима (`session.currentStream.streamId`).
   * @returns `true`, если стрим найден и прерывание запрошено.
   */
  interrupt(streamId: string): boolean {
    const token = this._cancellationTokens.get(streamId);
    if (!token) return false;
    // `interrupt()` провайдера дополнительно обрывает сетевой запрос
    // генерации; без него (провайдер без обёртки) — только флаг.
    if (token.interrupt) token.interrupt();
    else token.interrupted = true;
    return true;
  }

}
