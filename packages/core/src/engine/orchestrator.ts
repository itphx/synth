import type { Message, Project, Session, ProviderConfig as SharedProviderConfig, TokenUsage, AgentDefinition, PromptMeta, PromptManifest, PromptState, PromptHistoryInfo, PromptToolDetail, ToolsPolicy, ToolsDisabledConfig, McpServerEffective, McpToolDetail, McpNetworkPolicy, SkillsDisabledRequest, ProfileStore, MessageReceivedKind, SessionWorktree, AttachmentModality, AttachmentFamily, AttachmentsConfig, ModelConfig, MediaPartData, Part, ToolAttachmentRef, ModelCompatibility, LLMReasoningBlock, LlmFinishReason, ReasoningBlock, ContextWindowPolicy, ToolContext, ToolDefinition, CommandAuditEntry, CommandAuditTool, AuthorityPrincipal } from '@itphx/synth-shared';
import { MessageRole, nowISO, generateId, makeMediaPart, makeTextPart, generateStreamId, stripNullBytes, stripNullBytesDeep, STEER_INTERRUPTED_METADATA_KEY, appendReasoningBlock, attachmentsConfigSchema, appendMediaPlaceholders, mediaTypeOfMime, effortForReasoningLevel, nativeAudioFormatForMime } from '@itphx/synth-shared';
import type { RouterConfig, PermissionConfig, PermissionRule, PlanMode, SessionMode, SecurityConfig, LLMGatewayConfig, ReasoningLevel, PermissionDecision, PermissionPreview, Currency, InstructionsConfig, WorkspaceOutsideRootPolicy, DecisionConfig, SshMode } from '@itphx/synth-shared';
import type { AutoTitleConfig } from '@itphx/synth-shared/config';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import { autoTitleConfigSchema } from '@itphx/synth-shared/config';
import { autoTitleSession } from '../sessions/auto-title.js';
import { isServiceUserMessage } from '../sessions/user-messages.js';
import { join, isAbsolute, normalize, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolvePath } from './tools/path-utils.js';
import { mkdir, stat } from 'node:fs/promises';
import type { SessionManager } from '../sessions/manager.js';
// ADR-149: бюджет автовозобновления (резолвер передаётся в `TaskExtra` тула `task`).
import type { RecoveryBudgetConfig } from '../sessions/recovery.js';
// ADR-149: попытка хода ребёнка в доигрывании — тот же бюджет, что у boot-resume.
import { recordRecoveryAttempt } from '../sessions/recovery.js';
import type { EventBus } from '../events/bus.js';
import { DebugCollector } from '../debug.js';

import { computeUsageCost } from '../providers/usage.js';
import type { UsageCostBreakdown } from '../providers/usage.js';

import type { LLMMessage, LLMAttachment, CancellationToken, BaseProvider, SystemPromptPayload, CachePolicy } from '../providers/base.js';
import { ProviderFactory, resolveProviderCompatibility, buildChatOptions } from '../providers/base.js';
import { ContextBuilder } from './context/builder.js';
import { ContextOptimizer } from './context/optimizer.js';
import type { ContextOptimizerGatewayHooks, CompressionMode } from './context/optimizer.js';
import type { ContextFileRepository } from '../storage/ports/context-file-repository.js';
import { SystemPromptComposer, type ComposerContext, type ComposerInstructions, type ComposerMcpServer, type ComposerMcpServerStatus } from './context/composer.js';
import type { PromptBlockRegistry } from './context/prompt-block-registry.js';
import { ProjectInstructionsResolver, type InstructionsFileInfo } from './context/instructions.js';
import { LazyInstructionsLoader } from './context/lazy-instructions.js';
import { isMemoryPromptAvailable } from './context/memory-availability.js';
import { MEMORY_PLUGIN_NAME } from './plugins/memory-namespace.js';
import type { ComposerSkillsCatalog } from './skills/catalog.js';
import type { SkillRuntime, SkillScopeOptions } from './skills/types.js';
import type { CommandRuntime } from '@itphx/synth-shared';
import { calibrateCharsPerToken, estimateTokens, DEFAULT_CHARS_PER_TOKEN } from './context/token-ratio.js';
// Решение «влезает ли промпт» — единый шов для приёма сообщения и старта хода
// (правило и источник окна — `context-fit.ts`).
import { assertContextFits, resolveContextWindowInfo } from './context/context-fit.js';
import type { ContextFitResult, ContextWindowProbe } from './context/context-fit.js';
// ADR-119: занятость контекста — тот же расчёт, что у `context_usage` в DTO.
import { computeContextUsage } from './context/context-usage.js';
import { DEFAULT_SUBAGENT_MAX_INPUT_TOKENS, DEFAULT_SUBAGENT_DEPTH } from '@itphx/synth-shared/config';
import { agentKeyOf } from './context/prompt-state.js';
import {
  resolveExecutionEnvironmentKind,
  type ExecutionEnvironmentKind,
} from './context/environment.js';
import { createStateMessage, findLastStateMessage, buildModeChangeContent, buildPlanUpdatedContent, wrapStateContent, type UnavailableTool } from './context/state-messages.js';
import { toLlmReasoningBlocks, makeReasoningParts, type ReasoningBlockLike } from './reasoning-blocks.js';
// ADR-118 §5 (addendum «живость хода»): период heartbeat'а исполняемого вызова.
import { TOOL_PROGRESS_INTERVAL_MS } from './turn-heartbeat.js';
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
import { DEFAULT_AGENT_ID, resolveAgentRoleAlias } from './agents/index.js';
import type { McpManager } from './mcp/manager.js';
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
import { resolveMcpScope, type McpScopeDecision } from './mcp/scope.js';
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
import { PermissionEvaluator, extractPaths, isPlanRestricted, resolveScriptRule, type PermissionCheckInput } from './permission/evaluator.js';
import { computeToolAvailability } from './permission/availability.js';
import {
  PermissionApprovalManager,
  toRestoredPendingApproval,
  type ApprovalRegistry,
  type ApprovalRequest,
  type ApprovalWaiter,
  type PendingApproval,
  type PendingApprovalResolution,
} from './permission/approval.js';
import type { PermissionAuditSink } from './permission/permission-audit.js';
import type {
  PendingApprovalRecord,
  PendingApprovalRepository,
} from '../storage/ports/pending-approval-repository.js';
import { buildPermissionPreview } from './permission/preview.js';
import { emptyPermissionConfig } from './permission/derive.js';
import { resolveEffectivePermission } from './permission/effective.js';
import { createFileStorage } from '../storage/storage-context.js';
import type { SSHKeyRepository } from '../storage/ports/ssh-key-repository.js';
import { createSshSecretsResolver } from './ssh/access.js';
import type { ProjectStoreLike } from '../storage/project-store.js';
import { GitService } from '../git/git-service.js';
import { DEFAULT_DOOM_LOOP_MODE, DoomLoopStopError, MAX_DOOM_LOOP_COUNT, LLM_MAX_ATTEMPTS, LLM_RETRY_DELAYS_MS, clampMaxAttempts, type DoomLoopMode } from './llm-error.js';
// Финальный шаг по лимиту шагов (общая механика opencode с циклом саб-агента):
// инструкция «только текст» — assistant-сообщением в запрос.
import { buildMaxStepsPrompt, maxStepsAssistantMessage } from './llm/max-steps.js';
import { WorktreeDirectoryMissingError } from './worktree/errors.js';
import type { WorktreeService } from './worktree/service.js';
// ADR-115: ссылки на вложения → байты: единственный шов перед вызовом провайдера.
import { createHydrateDeps, type DroppedAttachmentRef, type HydrateDeps, type HydrateOptions } from './attachments/hydrate.js';
import {
  hasPendingMedia,
  prepareRequestMessages,
  type MediaPrepareTarget,
  type PrepareRequestMedia,
  type PrepareRequestOptions,
} from './attachments/prepare.js';
import { deriveModalityText, deriveVideoAudioText, type DeriveDeps } from './attachments/derive.js';
import { AttachmentCompressor, resolveCompressTarget, type AttachmentCompressTarget } from './attachments/compress.js';
import { createMediaRunner } from './media/runner.js';
import { materializeAttachment } from './attachments/materialize.js';
import { AttachmentService, isAttachmentPath } from './attachments/service.js';
import { serializeMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../server/serialize.js';
import { stripMetadata } from './attachments/strip-metadata.js';
import { runSubagentResume, validateSubagentResume, SubagentResumeError, type SubagentResumeDeps, type ValidatedResume } from './tools/task-resume.js';
// ADR-155 п. 4: конверт `<task_result>` продолжения ребёнка — один на все пути.
import { buildResumeEnvelope, buildResumeFailureEnvelope } from './tools/task/resume-envelope.js';
// ADR-155 п. 4/6: доигрывание открытых `task`-вызовов (шов `turn-repair`).
// `findOpenToolCallsInHistory` — тот же чистый поиск открытых вызовов, что у шва:
// им проверяется, есть ли исполнять что-то после ответа на восстановленное
// ожидание подтверждения (ADR-155, аддендум B2).
import {
  findOpenToolCallsInHistory,
  resumeOpenTaskCalls,
  type ToolCallResult,
} from './orchestrator/turn-repair.js';
// ADR-155 (аддендум): закрытие открытых вызовов в начале хода с переисполнением
// (`recovery: 'replay'`) — вынесенный шов (`orchestrator/turn-repair-replay.ts`).
import { repairOpenCallsBeforeTurn, type RepairOpenCallsResult, type RepairToolCall } from './orchestrator/turn-repair-replay.js';
// ADR-155 (аддендум B1/B2): доменные резолверы открытых вызовов (`question` —
// durable-запись вопроса, `approval` — durable-ожидание подтверждения). Задача —
// доиграть по состоянию, а не вписать tombstone в разрыв истории. Сборка —
// **единая фабрика** (`turn-repair-resolvers.ts`): её же использует прогон
// саб-агента, иначе резолверы ребёнка разошлись бы с родительскими.
import { createTurnRepairResolvers } from './orchestrator/turn-repair-resolvers.js';
// ADR-155 (аддендум B2): единый исполнитель восстановленного вызова
// (гейт прав → исполнение → фильтр контента) — общий у родителя и ребёнка.
import { createTurnRepairToolRunner } from './tools/repair-tool-runner.js';
// ADR-155 (аддендум B2) × ADR-029: тип входа шва «Разрешить в сессии» для
// восстановленного ожидания — его получает прогон саб-агента через `extra`.
import type { GrantRestoredSessionAllowInput } from './tools/task/types.js';
import { buildDenyResult, executeToolDef } from './tools/tool-execution.js';
// PROP-127 (этап T2): параллельное исполнение батча вызовов инструментов.
import { runToolBatch, type ToolBatchOutcome } from './tools/tool-batch.js';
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
// ADR-126 §5: коды ошибок доменного слоя скриптов → локальный ответ.
import { ScriptError, type ScriptErrorCode } from './scripts/types.js';
// ADR-126 §5: разбор аргументов скрипта (число аргументов — только для аудита).
import { splitScriptArguments } from './scripts/args.js';
import type { BlobRefRepository } from '../storage/ports/blob-ref-repository.js';

import { ALL_RUNTIME_DEPS_AVAILABLE, RUNTIME_DEP_BINARY, TOOL_RUNTIME_DEP, isFfmpegAvailable, refreshRuntimeDeps, type RuntimeDeps } from './tools/runtime-deps.js';
import { InlineExecutionPort } from '../execution/inline-execution-port.js';
import type { ExecutionPort } from '../execution/ports/index.js';
import type { ExecutionRouter } from '../execution/router.js';
import { browserProfileCatalog, executionProfileCatalog } from '../execution/router.js';
import { resolveBrowserProfile, resolveExecutionProfile, type ExecutionProfileCatalog, type ExecutionProfileResolution } from '../execution/profile-binding.js';
import { applyToolContentFilter } from './security/tool-content.js';
import type { InjectionPolicy } from './security/prompt-injection.js';
import { loadProtectedPaths } from './security/protected-paths.js';
import type { ProtectedPathsPolicy } from './security/protected-paths.js';
import { shellGrantPlan } from './security/shell-guard.js';
// PROP-136 (слайс 136a): append-only аудит исполнений shell/песочных команд.
import {
  DEFAULT_COMMAND_AUDIT_RETENTION_DAYS,
  commandFromToolArgs,
  isCommandAuditTool,
  prepareCommandForAudit,
  sha256Hex,
} from './security/command-audit.js';
import type { CommandAuditLog } from './security/command-audit.js';
// PROP-136b (слайс 136b-2a): зеркальный внешний чекер команд — ранний отказ/UX
// и запись вердикта в аудит исполнений (принуждение — на исполнителе).
import type {
  CommandPolicyInput,
  CommandPolicyProvider,
  CommandPolicyVerdict,
} from './security/command-policy.js';
import { GatewayProvider, AuditLogger, RateLimiter, ObfuscationMapStore, SecretAutoCapture, SecretValuesCache, obfuscateSecrets, maskSecret, DISABLED_GATEWAY_CONFIG, LlmFilterRegistry } from './gateway/index.js';
import type { SessionSecretValues } from './gateway/index.js';
import type { SecretPatternRepository } from '../storage/ports/secret-pattern-repository.js';
import type { MetricsRegistry } from '../metrics/registry.js';
import type { ProviderLoadRegistry } from './llm/concurrency.js';
import type { AuthorityGateHook, AuthorityShadowHook } from './authority/hook.js';
import { authorityActionForTool } from './authority/actions.js';
import { deriveAuthorityTarget } from './authority/target.js';
import { resolveTurnPrincipal } from './authority/principal.js';
import { deriveSessionParticipants } from './authority/participants.js';
import { resolveTurnMode } from './authority/mode.js';
import { createAuthorityTurnContext, type AuthorityTurnContext } from './authority/turn.js';
import { t as sm, i18n as i18nMeta } from './system-messages.js';
import {
  buildOutputLimitNotice,
  OUTPUT_LIMIT_NOTICE_TYPE,
  MAX_OUTPUT_LIMIT_CONTINUATIONS,
  MAX_OUTPUT_LIMIT_STREAK,
  isOutputLimitFinish,
} from './output-limit-notice.js';
import { appendStopRecord } from './stop-record.js';
import type { BudgetGate, BudgetStepVerdict } from '../budgets/types.js';
import { usageTokens } from '../budgets/evaluator.js';
// ADR-041 × opencode `tool.input-incomplete`: аргументы tool-call'а, оборванные
// лимитом вывода, не исполняются — модели возвращается причина с подсказкой.
import { inputIncompleteResult, isIncompleteToolCall } from './tools/incomplete-call.js';
import { runInlineShell } from './commands/inline-shell.js';
import { TEMPLATE_SHELL_MAX_BYTES } from './commands/template.js';
// ADR-126 §3: единственный пользовательский вызов скилла — `$name` в тексте
// сообщения (резолвер `engine/commands/dollar-skills.ts`; `/skill-name` удалён).
import { resolveDollarSkills } from './commands/dollar-skills.js';
import { parseInput } from './input-surface/parser.js';
// ADR-095 (шаг 6a): вынесенные модули оркестратора (тонкие делегации).
import { computeMessageCost, resolveMessageModel, estimateUsage, estimatePromptChars as estimatePromptCharsFn, aggregateSubagentStats, addTokenUsage } from './orchestrator/usage.js';
import { recordAuxUsage, type AuxUsageInput } from './usage-accounting.js';
import { publishFsChange } from './orchestrator/fs-change.js';
import { applySteerInjections } from './steering/apply.js';
import type { SteerRequeueResult } from './steering/apply.js';
import { saveAssistantMessage, getAssistantSecrets, resolveAssistantStatus, hasVisibleStepContent, type SaveAssistantMessageDeps, type AssistantMessageStatus, type AssistantMessageStep, type ExistingMessageRef } from './orchestrator/persistence.js';
import { StreamMessageDraft, type StreamMessageRef } from './orchestrator/stream-persistence.js';
import { StreamTiming } from './orchestrator/stream-stats.js';
// ADR-118 §1/§4: единая точка публикации `turn.*`/`step.*`/`part.*` и
// детерминированных идентификаторов частей (`msg:text:N`, `callId`).
import {
  publishPartDelta,
  publishPartUpdated,
  publishStepFinished,
  publishStepStarted,
  publishStepToolsFinished,
  publishStepToolsStarted,
  publishTurnFinished,
  publishTurnStarted,
  reasoningPartId,
  textPartId,
  toolCallPart,
  toolCallPartId,
  liveStepParts,
} from './orchestrator/turn-events.js';
import { setLiveStreamSnapshot } from './live-stream-snapshot.js';
import { formatLlmError, errorTypeI18n, handleLlmFailure, type LlmFailureContext } from './orchestrator/errors.js';
import {
  compressionFailureReason,
  createCompressionSummarySaver,
  forceCompression,
  publishCompressionFailure,
  type ForceCompressionResult,
} from './orchestrator/compression.js';
import { buildOverflowRetryMessages } from './orchestrator/overflow.js';
import { classifyLlmError } from './llm-error.js';
import { resolveModelContextWindow, getEffectiveModel, wrapWithGateway, getProvider, routeProvider, modelGroupTurnKey, resolveAgentModelPair, type ProviderOverrides, type RouteProviderDeps, type RouteProviderOptions, type RouteProviderResult } from './orchestrator/routing.js';
// ACL модели: тот же резолвер доступа, что у HTTP-приёма, WS-канала и тула `task`.
import { findForbiddenModelPair, type ModelAccessHolder, type ModelAccessPrincipal, type ModelPairRef } from '../models/model-access.js';
// ADR-156: модель-группы (балансиры) — резолв варианта на границе хода.
import type { ModelGroupAttemptsTracker, ModelGroupPairKey, ModelGroupResolution } from '../models/model-groups.js';
import {
  isAgentAllowedInProject,
  projectDefaultAgentIfAllowed,
  resolveProjectConstraints,
} from '../models/project-llm.js';
import { DEFAULT_MAX_OUTPUT_TOKENS, resolveMaxOutputTokens } from './orchestrator/max-output.js';
import { ContextLengthExceededError } from '../providers/exceptions.js';
import { sessionMessagesToLlm as sessionMessagesToLlmFn, buildPromptHistoryInfo as buildPromptHistoryInfoFn, lastPromptMeta as lastPromptMetaFn, instructionsMemoKey as instructionsMemoKeyFn, resolveTurnQuery as resolveTurnQueryFn, type CurrentModelPair, type LlmHistoryOptions } from './orchestrator/prompt-info.js';
import { resolveHistoryNormalization } from './orchestrator/history-normalize.js';
import { publishLocalCompletion as publishLocalCompletionFn, finishLocalCommand as finishLocalCommandFn, type FinishLocalCommandDeps, type LocalCommandDescriptor } from './orchestrator/commands.js';
import { handleDebugSystemMessage as handleDebugSystemMessageFn, type DebugSystemMessageDeps } from './orchestrator/debug.js';
import { handleSummarization as handleSummarizationFn, type SummarizationDeps } from './orchestrator/summarization.js';
import { runProcessEarly, type ProcessEarlyDeps, type ProcessCommandArgs } from './orchestrator/phases/process-early.js';
import { runProcessFinalize, type ProcessFinalizeDeps } from './orchestrator/phases/process-finalize.js';
import { runProcessSetup, withoutMemoryPluginTools, type ProcessSetupDeps, type MemoryContextEntry, type RepairTurnProvider } from './orchestrator/phases/process-setup.js';
import type { AnalyticsRecorder } from '../analytics/recorder.js';
import { toCoreProviderConfig } from './router/index.js';

const DEFAULT_MAX_ITERATIONS = Number.POSITIVE_INFINITY;
/**
 * ADR-119: сколько раз за ход основного цикла разрешено **посреди хода**
 * сжать контекст (граница шага, между вызовами инструментов). Сжатие не
 * шаг: лимит шагов агента (`maxSteps`) оно не расходует.
 */
const MAX_MID_TURN_COMPRESSIONS = 2;
/**
 * Порог одинаковых deny-вызовов подряд, после которого ход завершается
 * (deny не обрывает ход, но и бесконечно повторяться не должен).
 */
const MAX_REPEATED_DENY_COUNT = 5;
/** Порог заполненности контекстного окна (%), после которого публикуем context.limit_warning. */
const CONTEXT_LIMIT_WARNING_PERCENT = 90;

/**
 * ADR-126 §5: префикс вызова скрипта в локальном ответе (`!name`).
 *
 * Имя команды в `metadata.commandName` — с префиксом, чтобы UI отрисовал
 * вызов как команду, а не как текст.
 */
const SCRIPT_COMMAND_PREFIX = '!';

/**
 * ADR-126 §5: ключи локального ответа по `!`-скрипту.
 *
 * Ответ всегда локальный (ход LLM не запускается) — ключ берётся из
 * `shared/i18n` (ADR-041).
 */
type ScriptReplyKey =
  | 'script.plan_blocked'
  | 'script.gateway_unsupported'
  | 'script.tool.deps_unavailable'
  | 'script.not_found'
  | 'script.untrusted'
  | 'script.denied'
  | 'script.args_not_allowed'
  | 'script.args_invalid'
  | 'script.cwd_outside'
  | 'script.background_disabled';

/**
 * ADR-126 §5: таблица кодов доменной ошибки скриптов → ключ локального ответа.
 *
 * Единственное место маппинга: сервис знает коды, но не знает форму ответа.
 */
const SCRIPT_ERROR_I18N: Record<ScriptErrorCode, ScriptReplyKey> = {
  script_not_found: 'script.not_found',
  script_untrusted: 'script.untrusted',
  script_args_not_allowed: 'script.args_not_allowed',
  script_args_invalid: 'script.args_invalid',
  script_cwd_outside: 'script.cwd_outside',
  script_background_disabled: 'script.background_disabled',
};

/**
 * ADR-136: число аргументов скрипта — только для аудита (сами аргументы не
 * пишутся).
 *
 * Разбор лексером скриптов: неразобранные аргументы дают `0` — сервис вернёт
 * ошибку разбора отдельно.
 */
function countScriptArguments(args: string | undefined): number {
  if (!args || !args.trim()) return 0;
  try {
    return splitScriptArguments(args).length;
  } catch {
    return 0;
  }
}

/**
 * PROP-127 (этап T2): инструменты, меняющие состояние сессии, — **барьер** батча.
 *
 * `plan_enter`/`plan_exit` меняют режим (`sessionMode`/`planApproved`), а
 * `project_create`/`project_attach`/`project_workspace_set` — рабочий каталог,
 * периметр и состав тулов. Эффект такого вызова обязан быть виден вызовам,
 * идущим после него, поэтому вызов завершает сегмент: следующий сегмент
 * готовится уже после фиксации барьера — ровно как в последовательном цикле.
 */
const TOOL_BATCH_BARRIER_TOOLS: ReadonlySet<string> = new Set([
  'plan_enter',
  'plan_exit',
  'project_create',
  'project_attach',
  'project_workspace_set',
]);

/**
 * Тулы, для которых doom-loop **не** срабатывает.
 *
 * Это чисто **наблюдающие** тулы: повторный «посмотреть список» — нормальная
 * практика мониторинга (агент смотрит, появился ли терминал/процесс/сессия), а
 * не признак зацикливания. Прерывать такой ход нельзя: агент теряет
 * возможность дождаться результата.
 *
 * `terminal_write` — **ввод**, а не действие: повтор одного и того же нажатия
 * нормален (префикс tmux `Ctrl-b`, стрелки/навигация в TUI, макросы, повторная
 * отправка символа). Эвристика одинаковых аргументов применяется к «действиям»
 * (файлы, команды, сеть), где повтор означает застревание; для keystroke-тула
 * одинаковые аргументы — обычная последовательность нажатий. Мутирующие
 * тулы-действия в список **не** входят — для них doom-loop остаётся защитой.
 * (`terminal_run`/`execute_shell` остаются под защитой.)
 *
 * `terminal_read`/`terminal_snapshot` — **наблюдение/keystroke — не действия**:
 * агент опрашивает экран и вывод с одинаковыми аргументами, пока идёт работа в
 * TUI (сборка, тесты, установка). Опрос «тем же вызовом» — это ожидание
 * результата, а не застревание; прерывать ход нельзя.
 *
 * `terminal_signal` — тоже **не действие-мутация**, хотя и меняет состояние
 * терминала: повторный `INT`/`QUIT`/`TSTP` — нормальная реакция агента («ещё
 * раз прервать», «повторить Ctrl+C», «приостановить»), а не зацикливание;
 * повторная отправка того же сигнала ничего не «застревает» и не выполняется
 * заново как команда. (`terminal_run`/`execute_shell` остаются под защитой.)
 */
/**
 * PROP-141: read-only действия тулов с `action` — не считаются зацикливанием.
 *
 * `timer list`/`alarm list`/`show` в длинном ходе — это мониторинг состояния
 * (как `process_list`), а не повтор одного и того же действия: третий
 * одинаковый вызов не должен «ломать цикл».
 */
const READ_ONLY_TOOL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  timer: new Set(['list', 'show']),
  alarm: new Set(['list', 'show']),
};

/** Read-only вызов тула (`list`/`show` у автоматизаций). */
function isReadOnlyToolCall(toolName: string, args: unknown): boolean {
  const actions = READ_ONLY_TOOL_ACTIONS[toolName];
  if (!actions) return false;
  if (!args || typeof args !== 'object') return false;
  const action = (args as { action?: unknown }).action;
  return typeof action === 'string' && actions.has(action);
}

const DOOM_LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'terminal_list',
  'terminal_read',
  'terminal_snapshot',
  'terminal_write',
  'terminal_signal',
  'process_list',
  'list_sessions',
]);

/**
 * PROP-127 (этап T2): результат вызова инструмента в том виде, в котором его
 * видит цикл шага.
 *
 * Именно type-alias (не interface): алиас объектного типа получает неявную
 * индексную сигнатуру — результат тула остаётся совместим с
 * `Record<string, unknown>` (например, для debug-коллектора).
 */
type ToolCallOutcome = {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
};

/**
 * PROP-127 (этап T2): исход исполнения вызова — результат тула и признак
 * отмены, зафиксированный **сразу после** его завершения (как в
 * последовательном цикле, где проверка отмены шла вплотную к исполнению).
 */
interface ToolCallExecution {
  result: ToolCallOutcome;
  cancelled: boolean;
  /**
   * Результат уже прошёл финальную обработку (IPI-обёртка, ленивые
   * инструкции) в фазе исполнения — фиксации остаётся только запись.
   * `false` — результат пришёл извне исполнения (сбой батча): финальную
   * обработку делает фаза фиксации, как прежде.
   */
  finalized: boolean;
}

/**
 * Сырой исход исполнения вызова (до финальной обработки): его отдаёт
 * исполнитель, обёртка исполнения (`instrumentToolRun`) доводит его до
 * `ToolCallExecution`.
 */
type ToolCallRawExecution = Omit<ToolCallExecution, 'finalized'>;

/**
 * ADR-118: события вызова публикуются по факту, а не по фазам шага.
 *
 * `tool_call.started` — вызов **реально стартовал** (обёртка исполнения),
 * `tool_call.result` — готов **исход этого вызова** (там же). Вызовы, которые
 * не исполняются вовсе (`short-circuit`, отказ прав, отказ в подтверждении),
 * получают событийную пару в фазе фиксации: «старт» у них фиктивный, но без
 * пары UI оставил бы карточку без результата.
 */
interface ToolCallEvents {
  started: boolean;
  result: boolean;
}

/**
 * PROP-127 (этап T2): общие поля плана **исполняемого** вызова.
 *
 * Вызов с `kind: 'ask'` — тот же исполняемый вызов, но с ожиданием
 * подтверждения: решение приходит в параллельной фазе (PROP-127 T5).
 */
interface ToolCallExecBase {
  tcId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  toolDef: ToolDefinition | undefined;
  /** Исполнитель вызова: свой контекст, свои аргументы. */
  run: () => Promise<ToolCallExecution>;
  /** Что уже опубликовано по этому вызову (см. `ToolCallEvents`). */
  events: ToolCallEvents;
  /** Момент начала вызова — в `allToolCalls.started_at`. */
  startedAt: string;
  /** Замер длительности вызова для `post_tool_use`. */
  startedMs: number;
  /** Тул исполнен — хук `post_tool_use` эмитится. */
  executed: boolean;
  /**
   * Снимок прав вызова на момент подготовки.
   *
   * Грант «Разрешить в сессии» обновляет снимок у вызовов, идущих **после**
   * него (в последовательном цикле они готовились уже после гранта) — снимок
   * хранится по ссылке, поэтому обновление видно и в контексте вызова.
   */
  permissionRef: { config: PermissionConfig };
}

/**
 * PROP-127 (этап T2): план одного вызова инструмента.
 *
 * - `short-circuit` — вызов, который не исполняется и не проходит хвост фазы
 *   фиксации (лимит шагов, «кривой» вызов, doom-loop): результат публикуется
 *   и пишется в историю как есть.
 * - `resolved` — вызов, решённый без исполнения (отказ прав, блокировка
 *   хуком `pre_tool_use`): результат известен, но вызов проходит общий хвост
 *   фазы фиксации (в `allToolCalls` он попадает).
 * - `ask` — вызов, ждущий подтверждения пользователя: решение принимается в
 *   параллельной фазе (PROP-127 T5), затем вызов становится `execute`
 *   (одобрен) или `resolved` (отказ/таймаут/каскад).
 * - `execute` — вызов, который исполняется в фазе исполнения батча; у него
 *   свой `ToolContext` и свой исполнитель.
 */
type ToolCallPlan =
  | {
      kind: 'short-circuit';
      tcId: string;
      /** Имя тула в событии и истории (`unknown` — для «кривого» вызова). */
      name: string;
      /** Аргументы вызова в истории (у «кривого»/лимит-шагов — пустые). */
      args: Record<string, unknown>;
      result: ToolCallOutcome;
      /** События — пара публикуется фазой фиксации (вызов не исполнялся). */
      events: ToolCallEvents;
    }
  | {
      kind: 'resolved';
      tcId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolDef: ToolDefinition | undefined;
      result: ToolCallOutcome;
      /** Что уже опубликовано по этому вызову (см. `ToolCallEvents`). */
      events: ToolCallEvents;
      /** Момент начала вызова — в `allToolCalls.started_at`. */
      startedAt: string;
      /** Замер длительности вызова для `post_tool_use`. */
      startedMs: number;
      /** Отмена зафиксирована в момент решения по правам. */
      cancelled: boolean;
      /** Тул не исполнялся — хук `post_tool_use` не эмитится. */
      executed: false;
    }
  | (ToolCallExecBase & {
      kind: 'ask';
      /** Ожидание подтверждения (публикуется и ждётся в параллельной фазе). */
      waiter: ApprovalWaiter;
      /** Запрос подтверждения — публикуется как `permission.asked`. */
      approval: ApprovalRequest;
      /** Вход проверки прав — переоценка после гранта «в сессии». */
      checkInput: PermissionCheckInput;
      /** Решение permission-слоя — из него собирается текст отказа. */
      permissionDecision: PermissionDecision;
    })
  | (ToolCallExecBase & { kind: 'execute' });

/**
 * PROP-127 (этап T2): результат тула для исключения исполнения — тот же
 * `tool.exec_error`, что и у обёртки вызова в цикле шага. Исключение тула не
 * роняет шаг и не роняет остальные вызовы батча.
 */
function toolExecErrorResult(toolName: string, errorText: string): ToolCallOutcome {
  const params = { tool: toolName, error: errorText };
  return {
    content: sm('tool.exec_error', params),
    isError: true,
    metadata: { i18n: i18nMeta('tool.exec_error', params) },
  };
}

/**
 * PROP-127 (этап T2): делит вызовы шага на **сегменты** по барьерам.
 *
 * Сегмент — максимальная серия вызовов без смены состояния, в конце которой
 * может стоять один barrier-вызов. Сегменты обрабатываются строго по порядку:
 * подготовка → исполнение → фиксация. Поэтому смена режима/проекта видна
 * следующим вызовам так же, как в последовательном цикле.
 */
function splitToolCallSegments(toolCalls: Record<string, unknown>[]): Record<string, unknown>[][] {
  const segments: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  for (const tc of toolCalls) {
    current.push(tc);
    const func = tc.function as { name?: string } | undefined;
    if (func?.name && TOOL_BATCH_BARRIER_TOOLS.has(func.name)) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/**
 * ADR-115 §«Медиа из инструментов»: сколько вложений тулов вставляется в ход.
 *
 * Предел защищает контекст: один `web_fetch` по пяти URL или MCP-сервер с
 * десятком скриншотов не должен раздувать промпт. Лишние ссылки отбрасываются
 * с логом — модель всё равно видит текст результата тула.
 */
const MAX_TOOL_ATTACHMENTS_PER_TURN = 4;
/**
 * ADR-115 §«Медиа из инструментов»: бюджет инъекции, если
 * `attachments.maxBytesPerMessage` не задан (20 МиБ — как общий предел
 * base64-вложений запроса, `MAX_ATTACHMENT_BASE64_BYTES`).
 */
const DEFAULT_TOOL_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** `sha256` ссылки на объект: ровно 64 hex-символа (content-addressed адрес). */
const TOOL_ATTACHMENT_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * ADR-115 §«Медиа из инструментов»: проверка ссылки, которую вернул тул.
 *
 * Недоверенный ввод (MCP-сервер/плагин/веб-контент): `blobPath` обязан быть
 * объектом вложений (`attachments/`, без `..`), `sha256` — 64 hex, `mime`
 * непустой, `size` > 0. Иначе ссылка отбрасывается — иначе тул мог бы подсунуть
 * модели произвольный blob (лог процесса, артефакт, чужой объект).
 */
function isToolAttachmentRefValid(ref: ToolAttachmentRef): boolean {
  if (!ref || typeof ref !== 'object') return false;
  if (typeof ref.blobPath !== 'string' || !isAttachmentPath(ref.blobPath)) return false;
  if (typeof ref.sha256 !== 'string' || !TOOL_ATTACHMENT_SHA256_RE.test(ref.sha256)) return false;
  if (typeof ref.mime !== 'string' || ref.mime.trim() === '') return false;
  if (typeof ref.size !== 'number' || !Number.isFinite(ref.size) || ref.size <= 0) return false;
  if (ref.name !== undefined && typeof ref.name !== 'string') return false;
  return true;
}

/**
 * Периметр файловых/shell/git-тулов сессии: рабочий каталог **или** корень
 * проекта.
 *
 * Зачем: сессия, привязанная к git-worktree (ADR-114), работает в каталоге
 * worktree, а основной checkout проекта (`project.workspace`) лежит вне его —
 * но остаётся «своим» (как в opencode: `FileAccess.resolve` считает internal
 * и `location.directory`, и project worktree). Иначе агент в worktree не мог бы
 * прочитать файл основной копии без подтверждения на каждый путь.
 *
 * Возвращает `undefined`, когда дополнительный корень не нужен или дублирует
 * `workingDir` (обычная сессия без worktree — поведение не меняется).
 */
function resolveAllowedRoots(workingDir: string, projectRoot: string | null): string[] | undefined {
  if (!projectRoot) return undefined;
  const root = normalize(projectRoot);
  if (root === normalize(workingDir)) return undefined;
  return [root];
}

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
 * Правило — **одно** на всех: ход сессии (здесь) и терминал
 * (`server/app/terminal-port.ts`).
 */
export function resolveWorkspaceSubPath(
  workspacesRoot: string,
  workingDir: string,
): string | undefined {
  const root = (workspacesRoot ?? '').trim();
  const dir = (workingDir ?? '').trim();
  if (root === '' || dir === '') return undefined;
  const rel = relative(root, dir);
  // Пусто — рабочий каталог и есть корень; абсолютный путь — разные диски/тома.
  if (rel === '' || isAbsolute(rel)) return undefined;
  // Обратный слэш — не разделитель Linux-пути, а подозрительный символ.
  if (rel.includes('\\')) return undefined;
  const segments = rel.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  return rel;
}

/**
 * ADR-070 §2.6: статус ответа ассистента для строки статистики в UI.
 * - `completed` — нормальный ответ (без префикса);
 * - `cancelled` — отменён пользователем;
 * - `stopped` — остановлен (отказ в туле / блокировка);
 * - `error` — ошибка/пустой ответ LLM;
 * - `limit` — достигнут лимит итераций.
 *
 * ADR-095 (шаг 6a): тип и валидация вынесены в `orchestrator/persistence.ts`;
 * реэкспорт сохраняет прежний публичный контракт (`orchestrator.js`).
 */
export type { AssistantMessageStatus } from './orchestrator/persistence.js';

/**
 * ADR-107: блок памяти, ушедший в промпт хода (для телеметрии памяти).
 *
 * Публикуется из оркестратора: composition root подключает сюда запись
 * метрик (`synth_memory_context_*`), плагин памяти — через фасад.
 */
export type { MemoryContextEntry } from './orchestrator/phases/process-setup.js';

/**
 * ADR-029: структурная причина ask'а («виновник») для расчёта сессионного
 * гранта — те же поля, что у `ApprovalRequest.trigger`, но без
 * служебных (`messageId`/`matchedRule`): нужны только параметры подстановки и
 * вид ask'а.
 *
 * Для `execute_shell` грант **без** trigger'а не выдаётся (fail-closed):
 * паттерн «на всю команду» шире одобренного. Живая ветка всегда передаёт
 * trigger (решение permission-слоя); восстановленная после рестарта — снимок
 * trigger'а из хранилища ожиданий, а у старых записей его нет → гранта нет.
 */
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

export type PermissionGrantTrigger = {
  /** Параметры подстановки виновника (`{ path }`/`{ code }`/`{ command }`). */
  params?: Record<string, string>;
  /** Вид ask'а от shell-guard. */
  askKind?: 'dynamic' | 'protected' | 'mutation' | 'cwd' | 'external';
  /** Внешние пути проверки (`ShellCheckResult.askPaths`) — для `external`. */
  paths?: string[];
};

export interface ModelPricing {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** Валюта цен модели; отсутствует → USD (обратная совместимость). */
  currency?: Currency;
}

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

export interface OrchestratorOptions {
  sessionManager: SessionManager;
  eventBus: EventBus;
  /**
   * ADR-030: ядровая шина хуков — эмиты жизненного цикла агента
   * (`pre/post_tool_use`, `permission_denied`, `plan_approved`, ...). Не задана —
   * хуки не выполняются, поведение оркестратора не меняется.
   */
  hooks?: HookBus;
  /**
   * ADR-102: сборщик суточных роллапов аналитики (`usage`/`decision`). Не задан —
   * запись не выполняется, поведение оркестратора не меняется.
   */
  analytics?: AnalyticsRecorder;
  /**
   * ADR-157: шов бюджета — граница шага (`checkStep`) и дельта-учёт расхода
   * (`recordStepUsage`). Не задан — лимитов нет, поведение не меняется.
   *
   * Проверка **не рвёт** ход: при превышении модель получает уведомление
   * «бюджет исчерпан, заверши работу», а после финала пишутся durable-причина
   * `budget_exhausted` и `status.queueStopped` (следующий ход не стартует без
   * человека). Жёсткий отказ новым запросам — на общем шве доставки
   * (`queue/processor.ts`), не здесь.
   */
  budgets?: Pick<BudgetGate, 'checkStep' | 'recordStepUsage'>;
  contextBuilder: ContextBuilder;
  providerLoader: (name: string) => SharedProviderConfig | null;
  contextOptimizer?: ContextOptimizer;
  contextConfig?: ContextFileRepository;
  modelPriceLoader?: (modelName: string) => ModelPricing | null;
  dataDir?: string;
  /**
   * Пакет «индивидуальные параметры провайдера»: глобальный дефолт числа
   * попыток хода (`llm.maxRetries` из конфига инстанса, env `SYNTH_LLM_MAX_RETRIES`).
   * Не задан — `LLM_MAX_ATTEMPTS` (прежнее поведение).
   */
  llmMaxRetries?: number;
  toolRegistry?: ToolRegistry;
  agentRegistry?: AgentRegistry;
  /**
   * Реестр агентов как порт хранения (`DocumentRepository<AgentDefinition>`) —
   * источник записей для тулов `synth_agent_*` (тот же, что у HTTP-роутов).
   * Не задан — write/read-тулы реестра вернут `agent.deps_unavailable`.
   */
  agentStore?: DocumentRepository<AgentDefinition>;
  /**
   * ADR-091/ADR-092: зависимости тулов обслуживания инстанса
   * (`synth_maintenance_status|doctor|audit`, `synth_backup_*`,
   * `synth_restore_*`, `synth_restart_request`) — каталог данных, мастер-ключ,
   * аудит-журнал обслуживания и backend хранения. Не заданы — тулы вернут
   * `maintenance.deps_unavailable`.
   */
  maintenance?: MaintenanceToolsDeps;
  /**
   * ADR-092: зависимости тулов сессий инстанса (`synth_sessions_active`,
   * `synth_session_stop`, `synth_session_resume`) — «Стоп» (`abortSessionTurn`),
   * возобновление сабагента/очереди и счётчики фоновой работы. Не заданы — тулы
   * вернут `session.tool.deps_unavailable`.
   */
  sessionControl?: SessionControlDeps;
  /**
   * Диагностика сессии из чата (только чтение): `synth_session_inspect`,
   * `synth_permission_journal`, `synth_session_pending`,
   * `synth_session_history` — порты журнала решений (`securityAudit`) и
   * ожиданий подтверждения (`pendingApprovals`) плюс база правил инстанса.
   * Не задана — тулы ответят `diagnostics.tool.deps_unavailable` (в
   * деградированном режиме порты не передаются — fail-closed).
   */
  diagnostics?: DiagnosticsDeps;
  mcpManager?: McpManager;
  /**
   * Workstream A1: клиент удалённого backend (гибрид) — read-only merge
   * проектов/сессий в инструментах. `null` — гибрид не подключён.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * Workstream A1: реестр MCP-серверов (порт `McpRegistryRepository`) — для
   * read-only тулов `synth_mcp_list`/`synth_mcp_test`. Не задан — тулы вернут
   * понятную ошибку зависимостей.
   */
  mcpRegistry?: McpRegistryRepository;
  /**
   * PROP-145 (шаг 2a): порт секретов vault — write-тулы `synth_mcp_add`/
   * `synth_mcp_update` проверяют право использовать секрет (`auth.kind:'secret'`).
   * Не задан — тулы вернут понятную ошибку зависимостей.
   */
  vaultSecrets?: VaultSecretRepository;
  /**
   * ADR-151: источники обратного индекса ссылок на записи vault для тулов
   * `synth_secret_refs`/`synth_secret_delete` — ровно те порты, что получает
   * HTTP-фабрика `createSecretsRoutes` (реестр MCP, SSH-ключи, подписки
   * webhooks, конфиги провайдеров, метаданные сессий). Не заданы — тул видит
   * только ссылки по конвенции имени и `session`-ссылки из того, что есть
   * (fail-closed по удалению: ошибка источника — отказ тула).
   */
  secretRefs?: VaultSecretRefSources;
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) для шва
   * `canUseSecret` — используется кэшем значений обфускации и write-тулами
   * MCP (то же правило, что у HTTP-границы). Не задан/слой выключен —
   * решение остаётся базовым.
   */
  secretAuthority?: SecretUseAuthorityGate;
  /**
   * PROP-145 (фаза 4b): порт журнала security-политик — авто-захват пишет в него
   * создание авто-секрета (`scope:'vault'`, `action:'create'`, `actor:'system:obfuscation'`).
   *
   * Не задан (или деградированный режим хранения) — авто-секреты создаются без
   * записи в журнал (поведение слоя обфускации не меняется, но атрибуция
   * теряется — в проде точка сборки передаёт порт).
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * Workstream A1: эффективная сетевая политика MCP (ADR-071 §2.3.1) — читается
   * на каждый вызов (runtime-настройка), без копирования в снимок.
   */
  getMcpNetworkPolicy?: () => Promise<McpNetworkPolicy | undefined>;
  /**
   * Workstream A1: снимок метаданных инстанса для `synth_info` (без секретов).
   * Не задан — поля инстанса в ответе будут `null`.
   */
  instanceMeta?: InstanceRuntimeMeta;
  routerConfig?: RouterConfig;
  /**
   * ADR-084: конфигурация decision-слоя (config.yaml `decision`). Не задана/
   * `enabled:false` — decision-уровень микро-каскада выключен.
   * Runtime-обновление — `setDecisionConfig` (Ф5).
   */
  decisionConfig?: DecisionConfig;
  projectStore?: ProjectStoreLike;
  /**
   * Онбординг: хранилище профилей для тула `profile_update` (сохранение ответов
   * интервью, завершение онбординга). Не задано — тул вернёт
   * `profile.deps_unavailable`.
   */
  profilesStore?: ProfileStore;
  /**
   * ADR-076 §T6: хранилище SSH-ключей для сетевых git-тулов (`git_push`/`git_pull`).
   * Не задано — создаётся лениво из `dataDir` (+ env); без `dataDir` — git
   * использует ambient ssh (реестр/ключи недоступны).
   */
  sshKeyStore?: SSHKeyRepository;
  /**
   * ADR-115/ADR-116: blob-порт для гидратации вложений сообщений (blob → base64
   * перед LLM-вызовом). Продакшн передаёт `StorageContext.blobs`; не задан —
   * фоллбэк по `dataDir` (тесты/прямое конструирование, см.
   * `_getAttachmentHydrateDeps`).
   */
  blobs?: BlobStore;
  /**
   * ADR-115: модальности модели из её конфига (`ModelConfig.modalities`).
   *
   * Резолвер задаётся точкой сборки (по `modelCache`): конфиг модели —
   * единственный источник истины (каталог провайдера при синхронизации либо
   * ручной override); справочника модальностей в ядре нет.
   * Не задан или вернул `undefined` — модальности неизвестны, гидратация
   * вложений их **не** фильтрует (решение 2026-10-27).
   */
  resolveModelModalities?: (providerName: string, modelId: string) => AttachmentModality[] | undefined;
  /**
   * Совместимость протокола по каталогу: слияние `provider.compatibility` и
   * `model.compatibility` (включая shorthand `requiresReasoning`).
   * `undefined` — явных значений нет, работают эвристики провайдера
   * (deepseek/mistral/Ollama). Резолвер задаёт точка сборки по кешам.
   */
  resolveModelCompatibility?: (providerName: string, modelId: string) => ModelCompatibility | undefined;
  /**
   * Окно контекста модели из каталога (`ModelConfig.contextWindow`) — fallback
   * для `provider.numCtx` в тех путях, что собирают провайдера мимо пула
   * (`task`-резерв, aux-модели вложений). Нужен, чтобы `num_ctx` не расходился
   * между вызовами: локальный раннер перезагружает модель при смене окна.
   * `0`/`undefined` — неизвестно.
   */
  resolveContextWindow?: (modelId: string) => number;
  /**
   * Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`).
   * `undefined`/`0` — неизвестен: резолв идёт по сессии/конфигу/дефолту.
   */
  resolveModelMaxOutputTokens?: (providerName: string, modelId: string) => number | undefined;
  /**
   * Доступность провайдера по каталогу (`disabled` — отключён администратором).
   * Используется подготовкой хода, чтобы вернуть понятную ошибку
   * `provider_disabled` вместо `provider_not_found`.
   */
  providerAvailability?: (name: string) => 'ok' | 'missing' | 'disabled';
  /**
   * Включена ли модель по каталогу (`false` — отключена). `undefined` —
   * записи нет/неизвестно, не блокируем.
   */
  resolveModelEnabled?: (providerName: string, modelId: string) => boolean | undefined;
  /**
   * ACL модели: запись каталога по паре (`ModelConfig.access`) — тот же
   * резолвер, что у HTTP-приёма, WS-канала и списка каталога. Не задан —
   * проверки доступа нет (поведение прежних версий, герметичные тесты).
   *
   * Проверка стоит в подготовке хода **после** финального выбора пары и до
   * первого LLM-вызова — поэтому покрывает все пути исполнения (ход,
   * cron/таймеры, фон, steering, `task`).
   */
  resolveModelAccess?: (providerName: string, modelId: string) => ModelAccessHolder | null | undefined;
  /**
   * Принципал владельца сессии для ACL (`resolveSessionModelAccessPrincipal`).
   * `null` — владельца нет, не блокируем. Не задан — принципал не выводится
   * (ACL считается выполненным: `canUseModel` без принципала разрешает).
   *
   * `message` — сообщение хода: его принципал (ADR-140 Ф2) несёт снимок
   * ролей/групп человека на момент приёма ввода — без него движок потерял бы
   * группы и отказывал бы обычному ходу владельца ограничения «только по группам».
   */
  resolveModelAccessPrincipal?: (
    session: Session,
    message?: Message,
  ) => Promise<ModelAccessPrincipal | null | undefined> | ModelAccessPrincipal | null | undefined;
  /**
   * Провайдеры каталога, у которых есть модель с таким именем (`ModelConfig.name`)
   * — резолв половины пары агента «модель без провайдера». Пара агента
   * авторитетна: недостающая половина берётся из каталога, а не из сессии.
   * Не задан — пара не резолвится (отказ `agent_model_unknown`).
   */
  resolveModelProviders?: (modelName: string) => string[];
  /**
   * ADR-156: резолв варианта модель-группы (балансира) — `settings.modelGroup`
   * выбран в сессии. Вызывается на границе хода (до первого LLM-вызова) один
   * раз: выбранная пара фиксируется в `settings.provider`/`model`, поэтому в
   * историю, счётчики и события идёт фактическая пара.
   *
   * Не задан — группы не разрешаются (поведение потребителей без реестра групп).
   *
   * `exclude` — пары, уже опробованные в текущем ходу: повтор шага идёт
   * следующим живым вариантом (failover), а не в тот же лимит.
   */
  resolveModelGroupVariant?: (
    args: { groupId: string; session: Session; exclude?: readonly ModelGroupPairKey[] },
  ) => Promise<ModelGroupResolution> | ModelGroupResolution;
  /**
   * `llm.maxTokens` — лимит вывода по умолчанию для новых сессий и моделей
   * без `maxOutputTokens`. Не задан — `DEFAULT_MAX_OUTPUT_TOKENS`.
   */
  defaultMaxOutputTokens?: number;
  /**
   * ADR-115: live-конфиг вложений (`attachments.*`, runtime-настройки поверх
   * config). Читается **на каждый ход** — изменение `workspaceFallback`
   * применяется без рестарта.
   *
   * `workspaceFallback: false` — отброшенное вложение **не** сохраняется в
   * `<workspace>/attachments/`: в блоке `[ATTACHMENTS NOT DELIVERED]` остаётся
   * только причина, без `path`. Не задан (или `true`) — материализация включена
   * (поведение по умолчанию).
   */
  attachmentsConfig?: () => AttachmentsConfig;
  /**
   * Политика ограничения контекстного окна (`context.windowPolicy`,
   * `off` | `warn` | `enforce`). Live-getter: читается **перед каждым**
   * LLM-вызовом основного цикла (изменение в админке применяется без
   * рестарта). Не задан — `warn` (сервер только предупреждает).
   *
   * `enforce` блокирует вызов, если оценка промпта не влезает в окно модели
   * за вычетом резерва на вывод; окно неизвестно (`0`) — блокировки нет.
   */
  contextWindowPolicy?: () => ContextWindowPolicy;
  /**
   * ADR-115: каталог моделей инстанса для агента (тул `list_models`).
   *
   * Отдаёт все модели инстанса (`ModelConfig` из каталога провайдеров/ручных
   * override) — тул фильтрует их по модальности/провайдеру и показывает
   * назначения `attachments.modalityModels`. Не задан — тул недоступен
   * (`models.list.deps_unavailable`): дампа каталога «из ниоткуда» нет.
   */
  listModels?: () => Promise<ModelConfig[]>;
  /**
   * ADR-034/ADR-035: порт словарей классификации (микро-слой, threat-scan,
   * проектные инструкции). Продакшн передаёт `StorageContext.dictionaries`;
   * не задан — собирается из `dataDir` для прямого конструирования (тесты),
   * TODO(ADR-096): убрать фоллбэк, брать обязательным портом.
   */
  dictionaryStore?: DictionaryRepository;
  defaultWorkingDir?: string;
  /**
   * Корень каталога workspaces: `join(dataDir, 'workspaces')` по умолчанию
   * (аналог resolveWorkspacesRoot). Относительные `project.workspace` резолвятся
   * относительно этого корня (ADR-014).
   */
  workspacesRoot?: string;
  /**
   * ADR-075/ADR-076: git-сервис для тулов управления репозиториями проекта.
   * Не задан — создаётся лениво из `workspacesRoot`.
   */
  gitService?: GitService;
  /**
   * ADR-076: таймауты сетевых git-операций (`git.cloneTimeoutMs`/
   * `git.fetchTimeoutMs`) для git-сервиса по умолчанию. Не заданы — дефолт
   * сервиса (5 минут); `0` — без таймаута. `gitService` приоритетнее.
   */
  gitCloneTimeoutMs?: number;
  gitFetchTimeoutMs?: number;
  /**
   * Предел локальных изменяющих git-операций тулов (`git_commit`/`git_checkout`/
   * `git_stash`), мс. Не задан — дефолт тула (2 минуты); `0` — без таймаута.
   */
  gitLocalTimeoutMs?: number;
  /**
   * Предел сетевых git-операций тулов (`git_push`/`git_pull`), мс. Не задан —
   * дефолт тула (5 минут); `0` — без таймаута.
   */
  gitNetworkTimeoutMs?: number;
  /**
   * Общий предел вывода инструментов (`tools.outputMaxLines`/
   * `tools.outputMaxBytes`): результат тула длиннее лимита усекается с
   * пояснением «показано N из M строк». Не задан — дефолт секции `tools`
   * (2000 строк / 51200 байт).
   */
  toolOutputLimits?: { maxLines: number; maxBytes: number };
  /**
   * ADR-075: managed-режим проекта (backend): включает строгую проверку явного
   * workspace (deny вне root) в тулах проекта.
   */
  workspaceManaged?: boolean;
  /**
   * ADR-075: политика абсолютного workspace вне `workspacesRoot` для тулов проекта.
   * Не задана — `confirm`.
   */
  getWorkspaceOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>;
  /** Глобальная секция permission из config.yaml (ADR-029). */
  permissionConfig?: PermissionConfig;
  /**
   * PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер.
   *
   * `tools` (дефолт) — ключ в окружение команд не попадает; `agent` — ключи
   * роли агента выдаются вызову `execute_shell` (эфемерный `ssh-agent`).
   * Геттер, а не значение: runtime-настройка (`/api/v2/settings/ssh`)
   * применяется без рестарта.
   *
   * Не задан — режим `tools` (fail-closed): секреты в вызовы не выдаются.
   */
  getSshMode?: () => SshMode;
  /** Строгость цикла Plan→Build по умолчанию из config.yaml session.planMode (ADR-028). */
  defaultPlanMode?: PlanMode;
  /**
   * Секция `session.autoTitle` из config.yaml — авто-именование сессии
   * (генерация заголовка по первому сообщению/диалогу). Не задана — дефолты
   * схемы (включено, отсрочка на приветствии, 2 попытки).
   */
  autoTitle?: AutoTitleConfig;
  /** Секция безопасности (защита от Indirect Prompt Injection). */
  securityConfig?: SecurityConfig;
  /**
   * PROP-136 (слайс 136a): append-only журнал **исполнений** команд
   * (`execute_shell`/`sandbox_exec`).
   *
   * Задан — на каждый запуск пишутся две записи (`started` до запуска,
   * `finished` после) с обезличенной командой. Сбой записи `started`
   * **блокирует** исполнение команды (журнал включён — наблюдаемость
   * обязательна); сбой `finished` — только warning (команда уже выполнена).
   *
   * Не задан (или журнал выключен в конфиге) — поведение прежнее.
   */
  commandAudit?: CommandAuditLog;
  /**
   * PROP-136b (слайс 136b-2a): **зеркальный** внешний чекер команд
   * (`security.commandPolicy`). Задан — в точке исполнения `execute_shell`/
   * `sandbox_exec` (до аудита `started` и до запуска) спрашивается вердикт:
   * `deny` → tool-результат с ошибкой, команда **не** исполняется; `allow` →
   * исполнение продолжается. Вердикт попадает в журнал исполнений
   * (`decidedBy: 'policy'`, `provider`).
   *
   * Не задан — поведение прежнее (`decidedBy: 'permission'`). Принуждение
   * остаётся на исполнителе (там проверка до `spawn`), здесь — ранний отказ/UX.
   */
  commandPolicy?: CommandPolicyProvider;
  /** LLM Gateway (ADR-036): глобальный тумблер и конфиг. Выключен по умолчанию. */
  gatewayConfig?: LLMGatewayConfig;
  /** Путь к JSONL полного лога запросов/ответов LLM ({dataDir}/audit/llm-payloads.jsonl). */
  gatewayPayloadLogPath?: string;
  /** Аудит LLM Gateway — если создаётся снаружи (backend/runner). Иначе создаётся внутри. */
  gatewayAuditLogger?: AuditLogger;
  /** Хранилище кастомных regex-паттернов детекции секретов (override ?? дефолт). */
  gatewayPatternStore?: SecretPatternRepository;
  /**
   * ADR-090: **мутабельный** реестр фильтров LLM-вызовов.
   * Единый экземпляр на инстанс: через него `GatewayProvider` (все точки:
   * ход сессии, пул, decision, суммаризация) видит фильтры, а фасад плагинов
   * (`PluginHost`, часть 2) регистрирует/снимает их при активации/деактивации.
   *
   * Не задан — реестр создаётся здесь пустым (`getLlmFilters()`); пустой реестр
   * поведения не меняет (ADR-090: без фильтров — прежний ход вызова).
   */
  llmFilters?: LlmFilterRegistry;
  /**
   * ADR-090: бюджет времени на один вызов фильтра по
   * умолчанию, мс (`plugins.llmFilterTimeoutMs`). Действует, если фильтр не
   * задал свой `timeoutMs`. Применяется только к реестру, созданному здесь.
   */
  llmFilterTimeoutMs?: number;
  /**
   * ADR-090: бюджет символов **на блок** системного
   * промпта от плагина (`plugins.promptBlockMaxChars`, дефолт 4 000).
   *
   * Ранее ключ конфигурации не доходил до композера — бюджет всегда оставался
   * дефолтным (долги Д3). Живое изменение — `setPromptBlockMaxChars`.
   */
  promptBlockMaxChars?: number;
  /**
   * ADR-090: реестр провайдеров блоков системного
   * промпта — **тот же** экземпляр, в который регистрирует вклады фасад
   * плагинов (`PluginRuntime`/`PluginHost`).
   *
   * Не задан — композер создаёт собственный пустой реестр: блоки плагинов в
   * промпт сессии не попадут (прежнее поведение), вклады плагинов уйдут в
   * другой экземпляр. Поэтому composition root обязан передать сюда общий
   * реестр (`server/app/deps.ts`, `backend/app/deps.ts`).
   */
  promptBlocks?: PromptBlockRegistry;
  /**
   * ADR-094: реестр метрик — LLM-вызовы учитываются и при выключенном gateway
   * (`synth_llm_requests_total`/`..._duration_seconds`/`..._tokens_total`).
   */
  metrics?: MetricsRegistry;
  /**
   * Планировщик обращений к провайдерам (п.9): реестр загрузки «физических»
   * моделей (`provider:model:numCtx`). Один экземпляр на процесс — создаётся в
   * точке сборки (`server/app/deps.ts`, `backend/app/deps.ts`) и передаётся сюда;
   * отсюда — во все швы создания `GatewayProvider` (шов вызова).
   *
   * Не задан — ограничения одновременности нет (прежнее поведение); в тестах
   * стаб приходит именно так.
   */
  loadRegistry?: ProviderLoadRegistry;
  /**
   * ADR-156: окно здоровья вариантов модель-групп (in-memory, на процесс).
   * Оркестратор только пишет исходы через шов создания `GatewayProvider`
   * (`onCallOutcome`); решение о деградации принимает резолвер группы.
   * Не задано — деградация не отслеживается (поведение прежних версий).
   */
  modelGroupHealth?: { record(provider: string, model: string, outcome: 'ok' | 'fail'): void };
  /**
   * ADR-156: реестр опробованных в ходу вариантов модель-группы — топливо для
   * failover на повторе шага (in-memory, на процесс; один экземпляр создаётся
   * в `deps` рядом с окном здоровья). Не задан — failover не работает (каждый
   * повтор резолвит вариант заново, поведение прежних версий).
   */
  modelGroupAttempts?: ModelGroupAttemptsTracker;
  /**
   * ADR-107: телеметрия блоков памяти, ушедших в промпт хода (метрики
   * `synth_memory_context_injected_total`/`synth_memory_context_chars`).
   *
   * Не задана — телеметрия не ведётся; ошибка колбэка не влияет на ход.
   */
  onMemoryContext?: (entries: readonly MemoryContextEntry[]) => void;
  /**
   * ADR-106 Ф1: шов shadow-наблюдения Authority-слоя. Задан — решения
   * permission-слоя дополнительно считаются моделью «действие × цель» и
   * пишутся в журнал решений; **решение прав не меняется**.
   *
   * @deprecated ADR-106 Ф2: используйте `authorityGate` — он же считает
   *   решение, ведёт журнал и (в enforced-режиме) **применяет** решение.
   */
  authorityShadow?: AuthorityShadowHook;
  /**
   * ADR-106 Ф2: шов решения Authority-слоя (guard).
   *
   * Задан — решения permission-слоя считаются моделью «действие × цель» и
   * пишутся в журнал решений. При `authority.enabled` **без**
   * `authority.shadow` решение **применяется**: `deny`/`ask` сужают решение
   * permission-слоя, а потолок сессии не снимается режимом `yolo`.
   */
  authorityGate?: AuthorityGateHook;
  /**
   * ADR-106 Ф3: реестр подтверждений. Задан — запросы подтверждения
   * **привязываются** к `(принципал, ход, действие, цель, отпечаток)`: ответ
   * принимает только носитель покрывающего гранта, повторный ответ — отказ.
   *
   * Не задан — поведение прежнее (слой Authority выключен или shadow).
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * ADR-029: **отдельное хранилище ожиданий подтверждения** (ADR-096).
   *
   * Порт из `StorageContext.pendingApprovals`: персистентная копия ожидания,
   * переживающая рестарт инстанса (живой реестр — в памяти процесса).
   *
   * Не документ сессии: запись в документ — полная замена истории, а
   * результаты параллельных тулов пишутся точечно (`appendMessage`,
   * ADR-118 §4) → полная запись затирала бы их (гонка lost update).
   *
   * Не задан — ожидания живут только в памяти процесса (поведение до
   * ADR-029): переживать рестарт они не будут.
   */
  pendingApprovalRepository?: PendingApprovalRepository;
  /**
   * Журнал **решений по подтверждениям прав** (`scope:'permission'`
   * security-аудита).
   *
   * Шов исполнения собирается в точке сборки (`createPermissionAuditSink`) и
   * передаётся сюда и в менеджер ожиданий: решение по подтверждению пишет он
   * (`onDecision`), автоматические решения по правилам — цикл хода
   * (`sink.rule`, только в режиме `all`). Не задан — журнала решений нет
   * (деградированный инстанс/тесты).
   */
  permissionAudit?: PermissionAuditSink;
  /** ADR-070 §2.2: политика prompt-cache (config llm.cache). Дефолт — auto. */
  cachePolicy?: CachePolicy;
  /**
   * ADR-071 §2.3: глобальная админская политика включения **встроенных**
   * инструментов (config.yaml tools.policy). Дефолт — `auto`. Per-session
   * override — `session.settings.toolsPolicy`.
   */
  toolsPolicy?: ToolsPolicy;
  /**
   * ADR-071 §2.3: глобальная админская политика включения **MCP**-инструментов
   * (config.yaml mcp.policy). Дефолт — `auto`. Независима от `toolsPolicy`;
   * per-session override — `session.settings.mcpPolicy`.
   */
  mcpPolicy?: ToolsPolicy;
  /**
   * ADR-071 §2.6: instance-wide жёсткое отключение инструментов (config.yaml
   * `tools.disabled`). Runtime-значение приходит через `setToolsDisabled`.
   */
  toolsDisabled?: ToolsDisabledConfig;
  /**
   * ADR-126 §11: системный hard-gate скиллов (категории/группы/имена) из
   * runtime-настроек. Runtime-обновление — `setSkillsDisabled`.
   */
  skillsDisabled?: SkillsDisabledRequest;
  /**
   * ADR-070 §2.9.1: доступность внешних программ окружения (git/rg/sh) —
   * детекция `detectRuntimeDeps()`. Не задана — fail-open (все доступны).
   *
   * Это **живой** снимок: перед каждым ходом он перечитывается
   * (`refreshRuntimeDeps`, запись по месту), поэтому объект разделяется с
   * другими потребителями снимка из точки сборки (permission-слой шагов
   * пайплайнов) — не заменять ссылку. Ручная подстановка — `setRuntimeDeps`
   * (живёт до ближайшего перечитывания снимка).
   */
  runtimeDeps?: RuntimeDeps;
  /**
   * ADR-077: порт исполнения команд. Не задан — inline-реализация (исполнение
   * в процессе, прежнее поведение). Задаётся при сборке приложения: режим
   * исполнения — параметр запуска, а не runtime-настройка (инвариант 24).
   */
  executionPort?: ExecutionPort;
  /**
   * PROP-135 Ф4a: роутер портов исполнения (профиль сессии → порт).
   *
   * Не задан — порт сессии равен instance-порту (`executionPort`), поведение
   * прежнее. Задан — порт тулов выбирается по профилю сессии
   * (`session.settings.executorProfile`); instance-level потребление порта
   * (inline-shell, медиа-раннер, worktree/process/MCP, детект зависимостей)
   * остаётся на общем порте — это остаток следующих слайсов.
   */
  executionRouter?: ExecutionRouter;
  /**
   * ADR-135/PROP-135: эффективная секция `execution` (режим + режим пула).
   *
   * Из неё выводится вид среды исполнения (`inline` / `remote-instance` /
   * `remote-project`) — системный блок `[СРЕДА ИСПОЛНЕНИЯ]` в промпте. Не задана
   * — среда `inline` (безопасный дефолт для standalone).
   */
  executionConfig?: ResolvedExecutionConfig;
  /**
   * PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
   * вызовов MCP-инструментов исполнителя.
   *
   * Передаётся в MCP-источник, который оркестратор поднимает по дескриптору
   * удалённого порта (managed-backend). Не задан — вызовы идут с инстанс-пула
   * (прежнее поведение). Резолвер строит сборка приложения из роутера
   * (`createExecutorMcpPoolResolver`).
   */
  executorMcpResolvePool?: ExecutorMcpPoolResolver;
  /**
   * ADR-071 §2.6: chars-per-token модели из runtime-настроек (калибровка).
   * Не задан/нет значения — дефолт `DEFAULT_CHARS_PER_TOKEN`.
   */
  tokenRatioLoader?: (model: string) => Promise<number | undefined>;
  /** ADR-071 §2.6: сохранение откалиброванного chars-per-token после ответа. */
  onTokenRatioCalibrated?: (model: string, ratio: number) => void | Promise<void>;
  /**
   * ADR-126 §5: рантайм скиллов (SkillService) — каталог в промпт и тул `skill`.
   * Не задан — скиллы не участвуют в промпте/тулах.
   */
  skillRuntime?: SkillRuntime;
  /**
   * ADR-126 §1: рантайм `/`-команд (CommandService). Не задан — `/`-команды не
   * резолвятся (сообщение уходит в LLM как есть).
   */
  commandRuntime?: CommandRuntime;
  /**
   * ADR-069 Фаза 1: конфигурация проектных инструкций (`AGENTS.md`). Не задана/
   * `enabled:false` — проектные инструкции не грузятся.
   */
  instructionsConfig?: InstructionsConfig;
  /**
   * ADR-069 Фаза 2a: `config.skills.trustedProjectDirs` — project-trust гейт
   * инструкций (недоверенный проект виден в диагностике, но не грузится).
   */
  instructionsTrustedProjectDirs?: readonly string[];
  /**
   * ADR-089: late-bound доступ к funnel создания сессий (`RequestSessionService`).
   * Прокидывается в `TaskExtra` — тул `task` создаёт дочернюю сессию через
   * `request` (единые правила/аудит), с fallback на прямой `createSession`.
   * Геттер нужен, т.к. сервис создаётся в приложении после оркестратора.
   */
  getRequestSessionService?: () => RequestSessionService | undefined;
  /**
   * ADR-101/ADR-051: late-bound рантайм автоматизации (пайплайны, расписания)
   * для встроенных тулов (`pipeline_*`/`schedule_*`).
   *
   * Геттер нужен, т.к. движок пайплайнов и шедулер создаются в приложении
   * **после** оркестратора; в момент хода отдаётся актуальный снимок
   * зависимостей (`engine/tools/automation-runtime.ts`).
   */
  getAutomationRuntime?: () => AutomationRuntime | undefined;
  /**
   * ADR-051: late-bound резолвер «активно ли расписание для сессии» (в сессии есть
   * включённое расписание с целью-сессией). Прокидывается в Composer-контекст:
   * при `true` в системный промпт добавляется статическое описание `Scheduler`.
   * Геттер late-bound, т.к. `ScheduleStore` создаётся в приложении после
   * оркестратора.
   */
  isSchedulerActive?: (sessionId: string) => Promise<boolean>;
  /**
   * «Стоп»: late-bound проверка персистентного флага отмены сессии
   * (`session.status.cancelRequested`). Не задана — проверка не выполняется
   * (поведение прежнее). На границе итерации Tool Use позволяет остановить
   * длинный прогон, когда живой cancelToken недоступен (backoff/гонка).
   */
  isCancelRequested?: (sessionId: string) => Promise<boolean>;
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
   *
   * Не задан — тул `question` возвращает `question.deps_unavailable`
   * (вопросы в этой сборке не работают).
   */
  questionService?: QuestionService;
  /**
   * Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
   *
   * Не задан — фоновый запуск саб-агента (`task` с `background: true`)
   * недоступен (`task.background_disabled`).
   */
  backgroundService?: BackgroundRunService;
  /**
   * PROP-132 (Ф5): сервис интерактивных терминалов инстанса.
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/terminals*` (один на
   * процесс). Не задан — тулы `terminal_*` недоступны
   * (`terminal.tool.deps_unavailable`).
   */
  terminalService?: TerminalService;
  /**
   * PROP-141 (Часть D): сервис переноса сессии между проектами.
   *
   * Тот же экземпляр, что у HTTP-роутов `PATCH /sessions/:id { project_id }`
   * (единый шов). Передаётся **late-bound** (геттером): сервис собирается
   * позже оркестратора (ему нужен движок таймеров), а extra тулов читается
   * на каждом вызове.
   *
   * Не задан — тулы `project_attach`/`project_create` переносят сессию без
   * проверки привязанного состояния (прежнее поведение).
   */
  getMoveService?: () => SessionMoveService | undefined;
  /**
   * PROP-141 (этап 6): движок таймеров/будильников — тулы `timer`/`alarm`.
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/timers*` (один на процесс).
   * Передаётся **late-bound** (геттером): сервис собирается позже
   * оркестратора (ему нужны шина событий и порты хранилища), а extra тулов
   * читается на каждом вызове.
   *
   * Не задан — тулы `timer`/`alarm` недоступны
   * (`timer.tool.deps_unavailable`).
   */
  getTimerService?: () => TimerService | undefined;
  /**
   * PROP-141 (этап 6): порт реестра таймеров/будильников (ADR-096) — список
   * и чтение записей для тулов `timer`/`alarm`.
   *
   * Не задан — список автоматизаций недоступен
   * (`timer.tool.deps_unavailable`).
   */
  timerRepository?: TimerRepository;
  /**
   * ADR-104 × ADR-111/ADR-113: вернуть в очередь **все** сообщения, оставшиеся
   * в steer-очереди к концу хода (ни пользовательский ввод, ни уведомления
   * фоновых прогонов теряться не должны). `opts.autostart` — поднять ли ход:
   * обычное завершение — да, «Стоп» — нет.
   * Не задан — возврат в `pendingMessages` без автозапуска.
   */
  requeueSteerMessages?: (
    sessionId: string,
    messages: Message[],
    opts: { autostart: boolean },
  ) => Promise<SteerRequeueResult | void>;
  /**
   * Этап 1 roadmap 0.13 (блок 4): фоновые прогоны разрешены инстансом
   * (`background.enabled`). `false` — тул `task` с `background: true`
   * отказывает (`task.background_disabled`). По умолчанию — разрешены.
   */
  backgroundEnabled?: boolean;
  /**
   * Живой геттер мастер-выключателя фоновой работы
   * (`LiveBackgroundSettings.isEnabled`). Читается **при сборке контекста
   * каждого вызова** инструмента, поэтому runtime-настройка
   * (`/api/v2/settings/background`) применяется без рестарта и без ожидания
   * следующего хода. Не задан — снимок `backgroundEnabled`.
   */
  getBackgroundEnabled?: () => boolean;
  /**
   * Предохранитель по объёму промпта саб-агента (`agents.subagentMaxInputTokens`):
   * оценка промпта проверяется перед каждым LLM-вызовом, при превышении прогон
   * завершается детерминированным отчётом. `0` — без ограничения; не задано —
   * дефолт секции `agents` (`DEFAULT_SUBAGENT_MAX_INPUT_TOKENS`).
   */
  subagentMaxInputTokens?: number;
  /**
   * Live-геттер предохранителя `agents.subagentMaxInputTokens` (runtime-настройка
   * инстанса). Приоритетнее `subagentMaxInputTokens`; читается при сборке
   * `task` extra — изменения из UI применяются к следующим прогонам без рестарта.
   */
  getSubagentMaxInputTokens?: () => number;
  /**
   * Лимит глубины вложенности саб-агентов (`agents.subagentDepth`): глубина
   * считается по цепочке `parentId` сессий (текущая — 0, родитель — 1, …).
   * При превышении тул `task` отказывает до создания дочерней сессии.
   * `0` — без ограничения; не задано — дефолт секции `agents`
   * (`DEFAULT_SUBAGENT_DEPTH`).
   */
  subagentDepth?: number;
  /**
   * ADR-149: резолвер бюджета автовозобновления (`recovery.*`, env/runtime/
   * `config.yaml` — собирает `server/app/deps.ts`, `resolveRecoveryBudgetFrom`).
   *
   * Передаётся в `TaskExtra` тула `task` (`getRecoveryBudget`): провал
   * саб-агента по восстановимой причине делает **одну** авто-попытку
   * возобновления под этим бюджетом. Не задан — авто-возобновление выключено
   * (fail-open: ошибка родителю + «Продолжить» у человека).
   */
  getRecoveryBudget?: () => RecoveryBudgetConfig;
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`, `config.yaml`/env
   * `SYNTH_LLM_DOOM_LOOP_MODE`): `soft` (дефолт) — прежнее поведение, `hard` —
   * терминальная остановка хода с причиной `internal` и возможностью
   * продолжить («Продолжить»/resume). Runtime-настройки у ключа нет.
   */
  doomLoopMode?: DoomLoopMode;
  /**
   * PROP-097 (блок 5b): сервис фоновых шелл-процессов.
   *
   * Не задан — тул `execute_shell` с `background: true` отказывает
   * (`process.deps_unavailable`).
   */
  processService?: ProcessService;
  /**
   * ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/sessions/:id/scripts*`.
   * Не задан — тулы `script_list`/`script_run` недоступны
   * (`script.tool.deps_unavailable`).
   */
  scriptService?: ScriptService;
  /**
   * ADR-115: порт учёта ссылок на объекты blob-хранилища (`StorageContext.blobRefs`).
   *
   * Нужен инъекции вложений из `ToolResult.attachments`: сообщение хода
   * ссылается на объект, и без записи ссылки GC счёл бы объект сиротой по TTL.
   * Не задан — ссылка не пишется (best-effort, вложение работает).
   */
  blobRefs?: BlobRefRepository;
  /**
   * ADR-114: сервис worktree — тулы `git_worktree_*`.
   *
   * Не задан — тулы worktree недоступны (`worktree.tool.deps_unavailable`).
   */
  worktreeService?: WorktreeService;
  /**
   * Шаг 2б: интервал (мс) персистентности частичного стрима. Черновик
   * assistant-сообщения создаётся сразу при первом непустом чанке, далее
   * обновляется не чаще интервала (или при приросте ≥4096 символов).
   * По умолчанию 1000; в тестах — 1–5 мс.
   */
  streamPersistIntervalMs?: number;
}

export interface ProcessMessageResult {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
  /**
   * `Retry-After` провайдера, мс (`retryAfterMsFromError`). Аддитивное поле: по
   * нему `QueueProcessor` считает паузу повтора (`retryDelayMs`) — иначе 429
   * лечился бы жёсткой лестницей и повтор попадал бы в тот же лимит.
   */
  retryAfterMs?: number;
}

/**
 * ADR-069 §2.1/§7: результат резолва проектных инструкций для текущего хода —
 * composer-блок, «сырой» контент (для саб-агентов) и провенанс файлов (для
 * события `context.instructions_loaded` и seed lazy-реестра).
 */
interface ResolvedProjectInstructions {
  instructions: ComposerInstructions;
  content: string;
  files: InstructionsFileInfo[];
}

/**
 * ADR-069 §3.5/R5: запись мемоизации проектных инструкций на время хода —
 * хранится только последний ход на сессию, `key` — входы, влияющие на результат.
 */
interface InstructionsTurnMemoEntry {
  turnId: string;
  key: string;
  result: ResolvedProjectInstructions | undefined;
}

/**
 * Подготовленный resume-прогон дочерней сессии (`_beginSubagentResumeRun`):
 * `streamId`/сигнал отмены для прогона и идемпотентное завершение.
 */
interface SubagentResumeRun {
  streamId: string;
  abortSignal: AbortSignal;
  finish: () => Promise<void>;
}

/** Верхняя граница числа сессий в мемо инструкций (простая FIFO-эвикция). */
const MAX_INSTRUCTIONS_TURN_MEMO = 256;

/** ADR-084: безопасный дефолт gateway-конфига для decision-провайдеров (см. `DISABLED_GATEWAY_CONFIG`). */
const DEFAULT_DECISION_GATEWAY_CONFIG: LLMGatewayConfig = DISABLED_GATEWAY_CONFIG;

/** ADR-070 §2.5: read-only диагностика промпта для `GET /sessions/:id/prompt`. */
export interface PromptDiagnostics {  manifest: PromptManifest;
  /** ADR-070 §2.5: состав слоя истории (`messages`), зеркалит реальную отправку. */
  history: PromptHistoryInfo;
  /** Состояние промпта активного агента (null, если ещё не собирался). */
  promptState: PromptState | null;
  /** `promptMeta` последнего ответа активного агента (null, если нет). */
  lastPromptMeta: PromptMeta | null;
  /** ADR-071 §2.6: строки таблицы «Встроенные инструменты» (имя/capability/доступность). */
  toolsDetail: PromptToolDetail[];
}

/**
 * ChatOrchestrator — единый оркестратор обработки чат-сообщений.
 * Предоставляет processMessage callback для QueueProcessor.
 */
/**
 * Входы сборки `ToolContext` вызова тула (`_buildToolContext`).
 *
 * Все значения известны на момент подготовки вызова: провайдер хода выбран,
 * принципал/режим зафиксированы на сообщении, рабочий каталог и профили
 * контура исполнения разрешены один раз на ход (PROP-135).
 */
export interface ToolContextInput {
  session: Session;
  message: Message;
  streamId: string;
  projectForState: Project | null;
  workingDir: string;
  allowedRoots?: string[];
  sessionWorktree?: SessionWorktree;
  provider: BaseProvider;
  providerName: string;
  modelName: string;
  /** Идентичность хода для тулов проектов/сессий (владелец + роли + группы). */
  toolPrincipal: { userId: string; roles: string[]; groups: string[] };
  effectiveAgentRole: string | undefined;
  /** ADR-069 §7: уже резолвленные проектные инструкции (в `extra`). */
  projectInstructions?: { content: string };
  /** ADR-071 §2.1: MCP-серверы эффективного набора сессии (саб-агент наследует). */
  activeMcpServers: readonly string[];
  /** PROP-135 Ф6a: эффективный профиль исполнения хода. */
  executionProfileResolution: ExecutionProfileResolution;
  /** PROP-135 (браузерный контур): эффективный браузерный профиль хода. */
  browserProfileResolution: ExecutionProfileResolution;
  workspaceReady: boolean;
  /** Публикация событий хода (`publishChunk` вызывающего). */
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  /** ID собственного tool-вызова (вложенность вызовов саб-агента). */
  tcId: string;
  /** Снимок прав вызова (PROP-127 T5, по ссылке). */
  permissionRef: { config: PermissionConfig };
  /** Коллектор медиа-частей ответа хода (ADR-115 outbound). */
  outboundParts: Part[];
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  /**
   * Сигнал отмены инструментов хода («Стоп» прерывает и исполняющийся тул).
   * В цикле шага — свой контроллер хода, у переисполнения — контроллер,
   * привязанный к сигналу хода.
   */
  toolAbortController: AbortController;
}

/**
 * Входы переисполнения открытых tool-вызовов в начале хода (`_repairOpenCalls`).
 *
 * Это всё, что нужно обычному вызову тула, кроме полей самого вызова:
 * `ToolContext` собирается тем же `_buildToolContext`, поэтому переисполнение
 * идёт в том же контексте, что и исходная попытка (рабочий каталог, worktree,
 * профили контура исполнения, принципал).
 */
export interface RepairOpenCallsTurnInput extends Omit<
  ToolContextInput,
  | 'provider'
  | 'providerName'
  | 'modelName'
  | 'tcId'
  | 'projectInstructions'
  | 'permissionRef'
  | 'outboundParts'
  | 'activeMcpServers'
  | 'toolAbortController'
> {
  /** Сигнал хода: «Стоп» прерывает и переисполнение. */
  signal: AbortSignal;
  /** Permission-слой хода — тот же, что у вызовов шага. */
  permissionEvaluator: PermissionEvaluator;
  /** Эффективный конфиг прав хода (сессия → инстанс). */
  permissionConfig: PermissionConfig;
  agentDef: AgentDefinition | undefined;
  /** ADR-106 Ф4: принципал хода — для `authorityContext` проверки. */
  turnPrincipal: AuthorityPrincipal;
  /** ADR-106 Ф4 (шаг B2): потолок хода — считается один раз на ход. */
  authorityTurn: AuthorityTurnContext;
}

/**
 * Исход ответа на **восстановленное** ожидание подтверждения
 * (ADR-155, аддендум B2).
 *
 * Решение человека становится durable и исполняется резолвером начала хода;
 * вызывающий (HTTP-роут) по исходу решает, что ответить клиенту и нужно ли
 * применять прежнюю семантику гранта.
 */
export type RestoredApprovalOutcome =
  | { kind: 'deferred'; record: PendingApprovalRecord }
  | { kind: 'already_decided'; record: PendingApprovalRecord }
  | { kind: 'legacy'; record: PendingApprovalRecord }
  | { kind: 'not_replayable' }
  | { kind: 'not_recorded' };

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
   * ADR-115: порты чтения вложений для гидратации (лениво — поверх blob-порта
   * по `dataDir`, как ssh-ключи/словари ниже). `null` — ещё не созданы.
   */
  private _attachmentHydrateDeps: HydrateDeps | null = null;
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
   * ADR-115: сервис вложений для тула `attach_workspace_file` (лениво — поверх
   * blob-порта, как гидратация: отдельный экземпляр не создаёт состояния).
   */
  private _attachmentService: AttachmentService | null = null;
  /**
   * ADR-115: blob-порт для обработки вложения aux-моделью (кэш результата и
   * производные объекты). Тот же порт, что у гидратации; фоллбэк по `dataDir`
   * создаётся один раз.
   */
  private _attachmentBlobs: BlobStore | null = null;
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
  private _providerPool: ProviderPool | null;
  /** Политика защищённых путей (СКВОЗНАЯ проверка файловых тулов + shell) — ленивая загрузка с кэшем. */
  private _protectedPaths: ProtectedPathsPolicy | null = null;
  private _protectedPathsLoaded = false;
  /** ADR-102: сборщик роллапов аналитики (`null` — запись выключена). */
  private readonly _analytics: AnalyticsRecorder | null;
  /** ADR-157: шов бюджета (граница шага + дельта-учёт); `null` — лимитов нет. */
  private readonly _budgets: Pick<BudgetGate, 'checkStep' | 'recordStepUsage'> | null;

  /** Публичный доступ к реестру агентов (для сериализации modeApplicable). */
  get agentRegistry(): AgentRegistry | null {
    return this._agentRegistry;
  }

  /**
   * Эффективная роль агента с учётом алиасов прежнего набора ролей.
   *
   * У старых сессий `settings.agentRole` может хранить id роли, которой в
   * текущем наборе нет (`pm`, `developer`, `qa`, `analyst`, `auditor`): набор
   * заменён на `leader`/`fixer`/`tester`/`researcher`/`security-auditor`, но
   * метка в сессии историческая и не переписывается. Правило:
   *  - роль не задана — как есть;
   *  - реестр знает роль — как есть;
   *  - иначе алиас (`pm` → `leader`) существует и целевой агент есть в
   *    реестре — возвращается алиас (промпт, capabilities, лимиты — целевого
   *    агента);
   *  - иначе исходная роль: дальше сработает прежний фоллбек `assistant`
   *    (`_resolveAgentDefinition` с предупреждением).
   */
  private _resolveEffectiveAgentRole(agentRole: string | undefined): string | undefined {
    if (!agentRole || !this._agentRegistry) return agentRole;
    if (this._agentRegistry.get(agentRole)) return agentRole;
    const alias = resolveAgentRoleAlias(agentRole);
    if (alias && this._agentRegistry.get(alias)) return alias;
    return agentRole;
  }

  /**
   * Принципал хода для тулов проектов/сессий (`list_projects`, `get_project`,
   * `list_sessions`, …): id пользователя, роли профиля и группы.
   *
   * Владелец сессии — человек: `ownerId` → `userId` → `local` (standalone).
   * Роли читаются из профиля (`loadProfile`); нет стора/профиля/ошибка чтения —
   * пустой набор (fail-closed: elevated-права не выдаются «по умолчанию»).
   *
   * ADR-140 Ф2: **группы** берутся из принципала хода (`turnPrincipal`) —
   * это снимок, зафиксированный при приёме ввода (ADR-106 Ф4); из профиля
   * они не читаются (в core источника групп нет).
   */
  private async _resolveToolPrincipal(
    session: Session,
    turnPrincipal?: AuthorityPrincipal,
  ): Promise<{ userId: string; roles: string[]; groups: string[] }> {
    const userId = session.ownerId || session.userId || 'local';
    const groups = [...(turnPrincipal?.groups ?? [])];
    if (!this._profilesStore) return { userId, roles: [], groups };
    try {
      const profile = await this._profilesStore.loadProfile(userId);
      return { userId, roles: profile?.roles ?? [], groups };
    } catch {
      return { userId, roles: [], groups };
    }
  }

  /**
   * Определение агента по роли с фоллбеком на агента по умолчанию.
   *
   * В инстансах с историей `settings.agentRole` может ссылаться на роль,
   * которой больше нет в наборе (например, удалённая роль из прежнего набора
   * `pm`/`developer`/`qa`/…). Сначала пробуется алиас прежней роли
   * (`resolveAgentRoleAlias`: `pm` → `leader`), и только если его нет в
   * реестре — **определение агента по умолчанию** (`DEFAULT_AGENT_ID` —
   * `assistant`) с предупреждением в лог. Ход не должен ни падать, ни
   * оставаться без ограничений роли (иначе неизвестная роль = «агент без
   * ограничений», fail-open). Строка `effectiveAgentRole` при фоллбеке остаётся
   * прежней (attribution, аналитика, `promptStates` — историческая метка).
   *
   * Предупреждение печатается один раз на роль за жизнь процесса (см.
   * `_warnedUnknownAgentRoles`), иначе старые сессии писали бы его на каждом ходе.
   * Без реестра агентов фоллбека нет — поведение прежнее (`undefined`).
   */
  private _resolveAgentDefinition(agentRole: string | undefined): AgentDefinition | undefined {
    if (!agentRole || !this._agentRegistry) return undefined;
    const found = this._agentRegistry.get(agentRole);
    if (found) return found;
    // Алиас прежней роли: не ошибка и не повод для предупреждения.
    const alias = resolveAgentRoleAlias(agentRole);
    if (alias) {
      const aliased = this._agentRegistry.get(alias);
      if (aliased) return aliased;
    }
    if (!this._warnedUnknownAgentRoles.has(agentRole)) {
      this._warnedUnknownAgentRoles.add(agentRole);
      warning(
        'AGENTS',
        `Неизвестная роль агента «${agentRole}» — используется роль по умолчанию «${DEFAULT_AGENT_ID}»`,
      );
    }
    return this._agentRegistry.get(DEFAULT_AGENT_ID);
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
   * Стоимость usage сообщения по цене модели (в валюте pricing). `null` — цен
   * нет (в этом случае `metadata.cost_usd`/`cost_currency` не пишутся).
   */
  private _computeMessageCost(
    model: string | undefined,
    usage: TokenUsage | undefined,
  ): ReturnType<typeof computeUsageCost> {
    return computeMessageCost(model, usage, this._modelPriceLoader);
  }

  /**
   * ADR-070 §2.6: fallback-цепочка модели сообщения. Провайдеры выставляют
   * `model` только в финальном чанке (`isFinal`), поэтому при отмене/сбое
   * `chunkModel`/`finalModel` пусты — берём модель провайдера или настройку
   * сессии, иначе `_computeMessageCost` вернёт null и `cost_usd` потеряется.
   */
  private _resolveMessageModel(
    chunkModel: string | undefined,
    finalModel: string | undefined,
    provider: BaseProvider | undefined,
    session: Session,
  ): string | undefined {
    return resolveMessageModel(chunkModel, finalModel, provider, session);
  }

  /**
   * ADR-070 §2.6 (Bug 4): best-effort оценка usage, когда провайдер не успел
   * отдать финальный чанк (отмена/сбой). Эвристика `chars / 4` (как в
   * `estTokens`): input — из размера промпта, output — из накопленного
   * контента. Реальные значения не перетираются; при любой дозаполненной
   * части `estimated = true` (вызывающий пишет `metadata.usage_estimated`).
   */
  private _estimateUsage(
    usage: TokenUsage | undefined,
    promptChars: number,
    outputChars: number,
  ): { usage: TokenUsage; estimated: boolean } {
    return estimateUsage(usage, promptChars, outputChars);
  }

  /**
   * Оценка размера промпта (символы) для best-effort input-токенов: сообщения
   * (content + toolUse + reasoning) + system prompt + JSON тулов. Зеркалит
   * отправку в провайдер, не мутирует данные.
   */
  private _estimatePromptChars(
    messages: LLMMessage[],
    systemPrompt: SystemPromptPayload | string | undefined,
    tools?: Record<string, unknown>[],
  ): number {
    return estimatePromptCharsFn(messages, systemPrompt, tools);
  }

  /**
   * ADR-118 §4: live-публикация расхода шага удалена вместе с `stream.usage` —
   * расход несёт `step.finished` (usage/модель/стоимость шага), а метрики
   * (`synth_llm_cost_total`) читают его оттуда.
   */

  /**
   * ADR-070 §2.6: агрегация per-message статистики сабагентов из tool-результатов
   * `task` (`result.metadata.subagent_usage`/`subagent_model`). Возвращает
   * breakdown для `metadata.subagents` финального assistant-сообщения; `cost_usd`
   * — номинальная сумма, `cost_by_currency` — разбивка по валютам. `undefined`,
   * если в сообщении нет ни одного task-результата с usage/child_session_id.
   */
  private _aggregateSubagentStats(
    toolResults: Array<Record<string, unknown>>,
  ): {
    sessions: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    cost_usd: number;
    cost_by_currency: Record<string, number>;
  } | undefined {
    return aggregateSubagentStats(toolResults, (model, usage) => this._computeMessageCost(model, usage));
  }

  /**
   * Политика защищённых путей: системный дефолт definitions/protected-paths.json
   * + override {dataDir}/security/protected-paths.json (каскад add/remove)
   * + динамические префиксы инстанса `{dataDir}/secrets` и `{dataDir}/security`.
   * Ленивая загрузка с кэшем; при недоступности dataDir/файлов — системный дефолт.
   */
  private _getProtectedPaths(): ProtectedPathsPolicy | null {
    if (this._protectedPathsLoaded) return this._protectedPaths;
    this._protectedPathsLoaded = true;
    try {
      this._protectedPaths = loadProtectedPaths({
        overridePath: join(this._dataDir, 'security', 'protected-paths.json'),
        dataDir: this._dataDir,
      });
    } catch {
      this._protectedPaths = null;
    }
    return this._protectedPaths;
  }

  /** Включена ли защита защищённых путей (тумблер полного отключения). */
  private _getProtectedPathsEnabled(): boolean {
    return this._securityConfig.protectedPaths?.enabled ?? true;
  }

  /**
   * Локализованный текст сообщения безопасности для model/UI. Для решений с
   * messageId (защищённые пути, запрещённые команды) берётся из промпт-файла;
   * иначе — обычный reason. Текст включает префикс "Permission denied/required".
   */
  private _securityMessage(decision: PermissionDecision, lang: string): string | undefined {
    if (!decision.messageId) return undefined;
    return this._contextConfig?.getSecurityMessage(decision.messageId, lang, decision.params) ?? undefined;
  }

  /**
   * ADR-029 (аддитивно): превью изменений для запроса подтверждения —
   * unified diff по файлам, которые тул собирается изменить
   * (`write_file`/`edit_file`/`patch`).
   *
   * Считается «по возможности»: бинарный/огромный файл, неоднозначная правка
   * или сбой расчёта → превью просто отсутствует, запрос подтверждения от
   * этого не ломается. Секреты в диффе маскируются плейсхолдерами карты
   * обфускации сессии (ADR-036).
   */
  private async _buildPermissionPreview(
    toolName: string,
    args: Record<string, unknown>,
    workingDir: string,
    sessionId: string,
  ): Promise<PermissionPreview | undefined> {
    try {
      const secretsMap = await this._getObfuscationMap(sessionId);
      return await buildPermissionPreview({ toolName, args, workingDir, secretsMap });
    } catch {
      return undefined;
    }
  }

  /** Карта обфускации сессии (ADR-036): плейсхолдер → реальное значение. */
  private async _getObfuscationMap(sessionId: string): Promise<Record<string, string>> {
    try {
      const store = this._obfMapStore ?? new ObfuscationMapStore(this._sessionManager, this._secretValues);
      return await store.get(sessionId);
    } catch {
      return {};
    }
  }

  /**
   * PROP-136 (слайс 136a): общая часть записи журнала исполнений команды.
   *
   * Команда **обезличивается** (карта обфускации сессии + редакция значений
   * секретов) и обрезается до 4 КиБ; `commandHash` — от полной обезличенной
   * строки. `cwd` — абсолютный (из аргументов, иначе рабочий каталог сессии).
   *
   * Возвращает `null`, если аудит выключен, тул не из журналируемых или
   * команды в аргументах нет (нечего писать).
   */
  private async _buildCommandAuditBase(params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    session: Session;
    workingDir: string;
    agentRole?: string | undefined;
    profile?: string | undefined;
    decision: PermissionDecision;
  }): Promise<Omit<CommandAuditEntry, 'ts' | 'phase'> | null> {
    const log = this._commandAudit;
    if (!log || !log.enabled || !isCommandAuditTool(params.toolName)) return null;
    const command = commandFromToolArgs(params.toolName, params.toolArgs);
    if (!command) return null;
    const secretsMap = await this._getObfuscationMap(params.session.id);
    const prepared = prepareCommandForAudit(command, { secretsMap });
    const cwd = this._resolveCommandCwd(params.toolArgs, params.workingDir);
    const actor = params.session.ownerId ?? params.session.userId;
    return {
      id: randomUUID(),
      sessionId: params.session.id,
      ...(params.session.projectId ? { projectId: params.session.projectId } : {}),
      ...(actor ? { actor } : {}),
      ...(params.agentRole ? { agentRole: params.agentRole } : {}),
      ...(params.profile ? { profile: params.profile } : {}),
      tool: params.toolName as CommandAuditTool,
      command: prepared.command,
      commandHash: prepared.commandHash,
      cwd,
      background: params.toolArgs.background === true,
      decision: params.decision.action,
      decidedBy: 'permission',
      ...(params.decision.matchedRule ? { matchedRule: params.decision.matchedRule } : {}),
    };
  }

  /**
   * Рабочий каталог команды из аргументов тула: `cwd` (если задан и
   * резолвится) либо рабочий каталог сессии. Общий шов журнала исполнений
   * (PROP-136a) и зеркального чекера команд (PROP-136b) — вход у них один.
   */
  private _resolveCommandCwd(toolArgs: Record<string, unknown>, workingDir: string): string {
    const rawCwd = typeof toolArgs.cwd === 'string' ? toolArgs.cwd.trim() : '';
    if (rawCwd === '') return workingDir;
    try {
      return resolvePath(rawCwd, workingDir);
    } catch {
      return workingDir;
    }
  }

  /**
   * PROP-136b (слайс 136b-2a): вход зеркального чекера команд.
   *
   * `null` — тул не из shell-класса (проверяется только `execute_shell`/
   * `sandbox_exec`: у прочих тулов команды нет) или команда пуста. `cwd` —
   * тот же, что попадает в журнал; таймаут — подсказка политике (`timeout`
   * у `execute_shell` и `sandbox_exec`).
   */
  private _buildCommandPolicyInput(params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    workingDir: string;
  }): CommandPolicyInput | null {
    if (!isCommandAuditTool(params.toolName)) return null;
    const command = commandFromToolArgs(params.toolName, params.toolArgs);
    if (!command) return null;
    // Параметр `timeout` у обоих тулов — в **секундах**; чекер команд ждёт
    // миллисекунды (перевод на границе).
    const rawTimeout = params.toolArgs.timeout;
    const timeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout * 1000
        : undefined;
    return {
      command,
      cwd: this._resolveCommandCwd(params.toolArgs, params.workingDir),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(params.toolArgs.background === true ? { background: true } : {}),
    };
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
    this._optimizer?.setGatewayHooks(this._optimizerGatewayHooks());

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
          })
        : null;
    // Фабрика обёртки для пула: у пула нет сессии, поэтому оборачиваем с пустой
    // картой обфускации (защита от утечки секретов работает, карта не персистится).
    const pool = new ProviderPool(
      options.providerLoader,
      gatewayConfig ?? undefined,
      gatewayConfig || this._metrics ? this._poolGatewayFactory(gatewayConfig ?? DISABLED_GATEWAY_CONFIG) : undefined,
      this._decisionGatewayFactory(),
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
   * ADR-036/ADR-119: gateway-обвязка суммаризации. Задаётся **всегда**
   * (инвариант 3: любой LLM-вызов — через `GatewayProvider`): при выключенном
   * gateway берётся `DISABLED_GATEWAY_CONFIG` — вызов идёт passthrough
   * (guard/обфускация no-op), но учитывается метриками и виден фильтрам при
   * включении gateway. `AuditLogger` ленив: файл создаётся только при записи,
   * а при `enabled:false` записей нет.
   */
  private _optimizerGatewayHooks(): ContextOptimizerGatewayHooks {
    const config = this._gatewayConfig ?? DISABLED_GATEWAY_CONFIG;
    const audit = this._gatewayAudit
      ?? new AuditLogger(join(this._dataDir, 'audit', 'llm-gateway.jsonl'));
    const rateLimiter = this._gatewayRateLimiter
      ?? new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const obfMapStore = this._obfMapStore
      ?? new ObfuscationMapStore(this._sessionManager, this._secretValues);
    return {
      config,
      audit,
      rateLimiter,
      obfMapStore,
      // PROP-145 (шаг 4a): значения доступных сессии секретов vault —
      // маскировка значений и ссылка вместо значения (суммаризация).
      secretValues: this._secretValues,
      // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault —
      // суммаризация идёт тем же gateway-контуром.
      secretAutoCapture: this._secretAutoCapture,
      // ADR-090: суммаризация — тоже LLM-вызов, фильтры
      // фазы `pre_request` видят и её (порядок — тот же gateway-контур).
      filters: this._llmFilters,
      ...(this._metrics ? { metrics: this._metrics } : {}),
      ...(this._loadRegistry ? { loadRegistry: this._loadRegistry } : {}),
    };
  }

  /**
   * ADR-036: фабрика gateway-обёртки для ProviderPool — единая точка (конструктор
   * и live-переключение). У пула нет сессии, поэтому карта обфускации пустая:
   * защита от утечки секретов работает, карта не персистится.
   *
   * ADR-090: тот же реестр фильтров — так embedding-фаза
   * видит эмбеддинги микро-слоя (`router/micro/models/embedding-model.ts` берёт
   * провайдера из пула, а пул оборачивает его в `GatewayProvider`).
   */
  private _poolGatewayFactory(gatewayConfig: LLMGatewayConfig = this._gatewayConfig ?? DISABLED_GATEWAY_CONFIG): (inner: BaseProvider) => BaseProvider {
    return (inner) => new GatewayProvider(inner, gatewayConfig, {
      getMap: async () => ({}),
      saveMap: async () => {},
      getAudit: () => this._gatewayAudit!,
      getRateLimiter: () => this._gatewayRateLimiter!,
      payloadLogPath: this._gatewayPayloadLogPath,
      sessionId: '',
      userId: '',
      metrics: this._metrics ?? undefined,
      filters: this._llmFilters,
      ...(this._loadRegistry ? { loadRegistry: this._loadRegistry } : {}),
    });
  }

  /**
   * ADR-084: фабрика обвязки decision-провайдеров — оборачиваем **всегда**
   * (инвариант №3), в отличие от chat. Если LLM Gateway выключен, берём
   * безопасный дефолт: guard no-op, безлимитный rate limiter и audit-логгер
   * по стандартному пути (обёртка не падает и не требует `gateway.enabled`).
   */
  private _decisionGatewayFactory(): (inner: BaseProvider) => BaseProvider {
    const config = this._gatewayConfig ?? DEFAULT_DECISION_GATEWAY_CONFIG;
    const audit = this._gatewayAudit
      ?? new AuditLogger(join(this._dataDir, 'audit', 'llm-gateway.jsonl'));
    const rateLimiter = this._gatewayRateLimiter
      ?? new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const patternStore = this._gatewayPatternStore;
    return (inner) => new GatewayProvider(inner, config, {
      getMap: async () => ({}),
      saveMap: async () => {},
      getAudit: () => audit,
      getRateLimiter: () => rateLimiter,
      getPatterns: patternStore ? () => patternStore.getPatterns() : undefined,
      payloadLogPath: this._gatewayPayloadLogPath,
      sessionId: '',
      userId: '',
      metrics: this._metrics ?? undefined,
      filters: this._llmFilters,
      ...(this._loadRegistry ? { loadRegistry: this._loadRegistry } : {}),
    });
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
    this._optimizer?.setGatewayHooks(this._optimizerGatewayHooks());

    // ADR-036: пул кешировал провайдеров без новой обёртки — сбрасываем кеш
    // и обновляем фабрику (по образцу конструктора, с пустой картой обфускации).
    this._providerPool?.setGateway(
      gatewayConfig,
      gatewayConfig || this._metrics
        ? this._poolGatewayFactory(gatewayConfig ?? DISABLED_GATEWAY_CONFIG)
        : null,
    );
    // ADR-084: decision-обвязка обновляется всегда (guard активен и при выключенном gateway).
    this._providerPool?.setDecisionGatewayFactory(this._decisionGatewayFactory());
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
   * ADR-029: ожидающие ответа подтверждения сессии.
   *
   * Источник истины для восстановления полосы подтверждения после
   * перезагрузки страницы: HTTP-роут `GET /api/v2/sessions/:id/permissions`
   * отдаёт список ожиданий сессии (`PendingApproval`).
   *
   * Состояние — **в памяти процесса**: после рестарта инстанса живой реестр
   * пуст. Персистентная копия — в **отдельном хранилище ожиданий**
   * (`PendingApprovalRepository`, ADR-096); её читает `GET /:id/permissions`
   * и счётчик DTO (восстановленные ожидания помечены `restored: true`).
   */
  listPendingApprovals(sessionId: string): PendingApproval[] {
    return this._approvalManager.listPending(sessionId);
  }

  /**
   * ADR-029: число ожидающих ответа подтверждений **по сессиям** (счётчик).
   *
   * Источник для DTO сессии (`pending_approvals`): дерево сессий должно знать
   * о висящем запросе и **после перезагрузки страницы** — живой стор клиента
   * (`usePermissionStore`) в этот момент пуст.
   *
   * Один проход по реестру ожиданий (`Map<sessionId, count>`), а не перебор
   * списков по каждой сессии.
   */
  listPendingApprovalCounts(): Map<string, number> {
    return this._approvalManager.listPendingCounts();
  }

  /**
   * ADR-029: найти ожидание подтверждения сессии — с указанием его вида.
   *
   * Виды:
   * - `live` — живое ожидание (реестр в памяти процесса): отвечающий
   *   waiter есть, ответ будит прежний вызов;
   * - `settled` — запрос был опубликован **этим** процессом и уже закрыт
   *   (ответ/таймаут/отмена): повторный ответ обязан быть отказом
   *   (`already_consumed`), грантом он быть не может;
   * - `restored` — ожидание **восстановлено после рестарта инстанса**
   *   (снимок из хранилища ожиданий, живого waiter'а нет). Ответ **фиксируется
   *   durable** (`record.decision`) и исполняется на ближайшем ходе
   *   (ADR-155 аддендум B2); `decided` говорит, зафиксировано ли решение уже.
   *
   * `undefined` — такого ожидания у сессии нет.
   */
  resolvePendingApproval(
    session: Session,
    approvalId: string,
  ): PendingApprovalResolution | undefined {
    // Живое ожидание — из реестра в памяти процесса (восстановленные
    // ожидания сюда не попадают: у них отвечающего waiter'а нет).
    const live = this._approvalManager.getLive(approvalId);
    if (live && live.sessionId === session.id) return { kind: 'live', pending: live };
    if (this._approvalManager.isPublished(approvalId)) return { kind: 'settled' };
    // Восстановленное ожидание — снимок из хранилища ожиданий (ADR-029).
    const restored = this._approvalManager.getRestored(approvalId);
    if (restored && restored.sessionId === session.id) {
      return { kind: 'restored', record: restored, decided: restored.decision !== undefined };
    }
    return undefined;
  }

  /**
   * Есть ли вызов в **открытом** хвосте истории сессии (ADR-155, аддендум B2).
   *
   * Нужно роуту ответа на восстановленное ожидание: если открытого вызова
   * нет (его закрыл другой терминальный путь), исполнить решение нечего —
   * и запись незачем оставлять «до следующего хода».
   */
  isOpenToolCall(session: Session, callId: string): boolean {
    return findOpenToolCallsInHistory(session.messages).some((call) => call.id === callId);
  }

  /**
   * Открыт ли вызов durable-ожидания подтверждения (ADR-155, аддендум B2).
   *
   * Источник истины — **запись ожидания**: в ней есть `callId` (какой вызов
   * ждёт) и `callSessionId` (в чьей истории он записан, миграция 056). Поэтому
   * проверка точечная: одна сессия — та, что записана в ожидании, — и разбор её
   * незакрытых вызовов. `getSessionMeta` здесь не годится: открытость вызова
   * определяется историей, а не метаданными.
   *
   * Свою сессию повторно не читаем: вызывающий уже передал её загруженной.
   *
   * Запись без `callSessionId` (до миграции 056) считается **непроверяемой**:
   * обход дерева удалён (решение владельца 2026-12-05 — никаких legacy-fallback'ов).
   * Такое ожидание снимается резолвером как «исполнять нечем» — это честнее, чем
   * угадывать владельца истории по дереву (дорого, хрупко и могло закрыть не
   * свой вызов при совпадении `tool_call_id`).
   */
  private async isOpenCallForApproval(
    session: Session,
    record: PendingApprovalRecord,
  ): Promise<boolean> {
    // Вызывается только с заданным `callId` (иначе ожидание доигрывать нечем).
    const callId = record.callId;
    if (!callId) return false;
    const callSessionId = record.callSessionId?.trim() ?? '';
    // Владельца истории нет (запись до миграции 056) — проверить нечем.
    if (callSessionId === '') return false;
    if (callSessionId === session.id) return this.isOpenToolCall(session, callId);
    let owner: Session | null;
    try {
      owner = await this._sessionManager.getSession(callSessionId);
    } catch {
      // Недоступная сессия не может «подтвердить» открытость вызова (fail-closed:
      // запись снимается, история не остаётся с разрывом).
      return false;
    }
    return owner ? this.isOpenToolCall(owner, callId) : false;
  }

  /**
   * ADR-029: снять **восстановленное** ожидание подтверждения.
   *
   * Вызывается HTTP-роутом при ответе на восстановленное ожидание **без**
   * применимого решения (legacy-запись, вызов уже закрыт) и резолвером начала
   * хода после исполнения. Снимает запись и в реестре, и в **хранилище
   * ожиданий**. Идемпотентно.
   */
  async clearPendingApproval(sessionId: string, approvalId: string): Promise<void> {
    await this._approvalManager.removeRestored(approvalId);
  }

  /**
   * ADR-155 (аддендум B2): ответ на **восстановленное** ожидание.
   *
   * Решение человека становится **durable** (`record.decision`) и исполняется
   * резолвером начала хода (`_repairOpenCalls`) — исполнение ровно один раз и
   * с исходным `tool_call_id`. Гранта в сессии здесь **нет**: грант покрывает
   * любые будущие вызовы инструмента, а человек одобрил конкретный вызов —
   * раньше из-за этого открытый вызов закрывался tombstone'ом, а одобренный
   * инструмент не исполнялся вовсе (исход зависел от того, успел ли человек
   * ответить до старта хода).
   *
   * Почему не запускаем ход сами: ход — это запрос модели, его инициирует
   * человек или очередь (ADR-155 п. 2 — единственный канал доставки), а
   * «автоход» на ответ в карточке был бы фантомным прогоном без запроса. Пока
   * хода нет, запись и открытый вызов ждут: ближайший ход (`process-setup`)
   * исполнит решение, а UI уже убрал карточку по `permission.replied`.
   *
   * Исходы:
   * - `deferred` — решение зафиксировано, исполнит ближайший ход;
   * - `already_decided` — решение уже было (двойной клик/два клиента): первое в силе;
   * - `legacy` — запись **без** `callId` (опубликована до B2): доигрывать нечего →
   *   прежнее поведение (грант в сессии + снятие) решает вызывающий;
   * - `not_replayable` — связка есть, но вызова в истории уже нет: исполнить
   *   нечего, ответить человеку надо честно.
   *
   * `opts.once === false` («Разрешить в сессии») пишется в запись: грант выдаст
   * резолвер начала хода **после** исполнения — тем же швом, что живой путь
   * (`grantSessionToolAllow`). Намерение durable, иначе перевзведённое ожидание
   * исполняло инструмент, но правило не писало, и следующий такой же вызов
   * спрашивал заново (ADR-155, аддендум B2).
   *
   * Решение journal-ится здесь же (`scope:'permission'`, инвариант 34):
   * восстановленное ожидание не проходит через `finish` живого waiter'а, поэтому
   * без этой записи ответ человека исчезал бы из журнала решений. Актор —
   * **запросивший** (`decidedBy`), а не владелец сессии: журнал атрибутирует
   * действие тому, кто ответил.
   */
  async answerRestoredApproval(
    session: Session,
    approvalId: string,
    decision: 'allow' | 'deny',
    opts: { decidedBy?: string; once?: boolean } = {},
  ): Promise<RestoredApprovalOutcome> {
    const record = this._approvalManager.getRestored(approvalId);
    if (!record) return { kind: 'not_replayable' };

    // Legacy-запись (до B2): связки «ожидание ↔ вызов» нет — доигрывать
    // нечего, поэтому остаётся прежняя семантика (грант в сессии).
    if (!record.callId) return { kind: 'legacy', record };

    // Вызов уже закрыт (терминальный путь, другой процесс): решение исполнять
    // не на чем — запись снимаем, чтобы карточка и счётчик не висели вечно.
    //
    // Смотрим не только «свою» сессию: ask саб-агента публикуется в сессию
    // **родителя** (там его видит человек), значит карточка адресует ответ
    // родительской сессии, а сам открытый вызов лежит в истории ребёнка
    // (ADR-155, аддендум B2 × ADR-029). Где именно — сказано в самой записи
    // (`callSessionId`, миграция 056): проверка точечная, по одной сессии.
    // Обход дерева остался только legacy-путём для записей без этого поля.
    if (!(await this.isOpenCallForApproval(session, record))) {
      await this._approvalManager.removeRestored(approvalId);
      return { kind: 'not_replayable' };
    }

    const result = await this._approvalManager.recordPendingDecision(approvalId, decision, {
      sessionId: session.id,
      ...(opts.decidedBy ? { decidedBy: opts.decidedBy } : {}),
      ...(opts.once !== undefined ? { once: opts.once } : {}),
    });
    // Сохранить не удалось (хранилище отказало) — отвечать «принято» нельзя:
    // после рестарта решение бы исчезло, а вызов закрылся бы tombstone'ом.
    if (!result) return { kind: 'not_recorded' };

    // Журнал решений: запись делается по **зафиксированному** решению (`result.record`),
    // поэтому повторный ответ (`already_decided`) её не дублирует.
    if (result.applied) this._auditRestoredApprovalDecision(result.record);

    return result.applied
      ? { kind: 'deferred', record: result.record }
      : { kind: 'already_decided', record: result.record };
  }

  /**
   * Записать решение по восстановленному ожиданию в журнал решений
   * (`scope:'permission'`, инвариант 34).
   *
   * Данные записи — из durable-записи ожидания (`PendingApprovalRecord`):
   * тул, «виновник» (`trigger`), выбранный режим (`once`), замаскированная
   * команда (`audit-redact.ts` — маскирование внутри снимка). Аргументы вызова
   * в журнал не попадают.
   *
   * Актор — **запросивший** (`decidedBy`): ответ мог дать ADMIN/LEAD или
   * участник проекта, и журнал должен атрибутировать решение ему, а не
   * владельцу сессии (дефолт шва).
   *
   * Fire-and-forget: ошибка журнала не ломает ответ (как у остальных решений).
   */
  private _auditRestoredApprovalDecision(record: PendingApprovalRecord): void {
    const auditor = this._permissionAudit;
    if (!auditor) return;
    try {
      const pending = toRestoredPendingApproval(record);
      auditor.decision({
        sessionId: record.sessionId,
        request: pending.request,
        decision: {
          approved: record.decision === 'allow',
          ...(record.decision ? { action: record.decision } : {}),
          ...(record.once !== undefined ? { once: record.once } : {}),
        },
        ...(record.decidedBy ? { actor: record.decidedBy } : {}),
      });
    } catch (err) {
      warning(
        'PERMISSION',
        `Аудит решения по восстановленному подтверждению ${record.approvalId} не записан: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * ADR-155 (аддендум B2): «остановить таймер» для восстановленного ожидания.
   *
   * У живого ожидания пауза снимает таймер в памяти, а у восстановленного
   * таймера нет — он вычисляется при перевзводе из `askedAt` + `timeoutMs`.
   * Поэтому пауза пишется durable (`timeoutMs: 0`), иначе `hold` был бы пустым
   * обещанием: ближайший ход снял бы ожидание отказом по истёкшему сроку.
   */
  async holdPendingApproval(sessionId: string, approvalId: string): Promise<boolean> {
    return (await this._approvalManager.holdRestored(approvalId, { sessionId })) !== null;
  }

  /**
   * ADR-029: восстановить ожидания подтверждения из **хранилища ожиданий**.
   *
   * Вызывается один раз при старте инстанса (рядом с
   * `questionService.recoverOnStart()` — тот же паттерн «восстановление после
   * рестарта»): живой реестр ожиданий после рестарта пуст, а вопрос
   * пользователю ещё актуален.
   *
   * Ошибка чтения не роняет старт (ожидания просто не восстановятся).
   */
  async restorePendingApprovals(): Promise<number> {
    return this._approvalManager.restoreFromRepository();
  }

  /**
   * ADR-029: «Разрешить в сессии» для **восстановленного** ожидания.
   *
   * После рестарта инстанса живого ожидания нет (waiter мёртв) — разбудить
   * прежний вызов нечем. Поэтому ответ «Разрешить» на восстановленное
   * ожидание применяется как **allow-правило в правилах сессии** — ровно тем
   * же механизмом, что «Разрешить в сессии» у живого ожидания: продолженный
   * ход, который задаст тот же вопрос, будет одобрен без нового вопроса.
   *
   * Публичный метод — HTTP-роут `POST /:id/permissions/:approvalId` вызывает
   * его для ожидания, которого нет в живом реестре.
   *
   * `trigger` — структурная причина ask'а («виновник») из снимка ожидания:
   * без неё грант для `execute_shell` **не выдаётся** (fail-closed — паттерн
   * «на всю команду» шире одобренного, ADR-029); для остальных тулов грант по
   * путям прежний.
   */
  async grantSessionToolAllow(
    session: Session,
    toolName: string,
    toolArgs: Record<string, unknown>,
    trigger?: PermissionGrantTrigger,
  ): Promise<PermissionConfig> {
    // Рабочий каталог нужен для вычисления абсолютных путей (file-тулы).
    // Каталог привязки недоступен — грант считаем от рабочего каталога по
    // умолчанию (для shell-тулов каталог не влияет на выдачу гранта).
    let workingDir = this._defaultWorkingDir;
    try {
      workingDir = await this._resolveWorkingDir(session);
    } catch (err) {
      warning(
        'PERMISSION',
        `Не удалось разрезолвить рабочий каталог сессии ${session.id} для гранта ${toolName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const granted = await this._grantSessionToolAllow(session, toolName, toolArgs, workingDir, trigger);
    // ADR-029 (chain-no-copy): наружу — **эффективные** правила (собственные,
    // с грантом, поверх унаследованных по цепочке `parentId`). Без резолва
    // вызывающий получил бы конфиг без правил родителя.
    return this._effectivePermission({
      ...session,
      settings: { ...session.settings, permission: granted },
    });
  }

  /**
   * ADR-155 (аддендум B2): «Разрешить в сессии» для **восстановленного**
   * ожидания — по durable-записи, а не по снимку в памяти.
   *
   * Вызывается резолвером начала хода **после** исполнения подтверждённого
   * вызова (порядок «исполнение → грант → снятие записи»): человек ответил
   * `once: false`, и его намерение выдать правило доводится до правил сессии тем
   * же швом, что живой путь (`grantSessionToolAllow`) — иначе перевзведённое
   * ожидание исполняло инструмент, но правило не писало, и следующий такой же
   * вызов спрашивал заново.
   *
   * `trigger` — структурный «виновник» из снимка ожидания (`record.trigger`):
   * только `params`/`askKind`, ровно как у legacy-ветки HTTP-ответа. `paths`
   * (внешние пути проверки) не durable; для `external` шов берёт путь из
   * `params.path`, поэтому грант остаётся тем же, что показали человеку. Для
   * `execute_shell` без trigger'а грант **не выдаётся** — fail-closed внутри шва
   * (паттерн «на всю команду» шире одобренного, ADR-029).
   */
  private async _grantRestoredSessionAllow(
    session: Session,
    record: PendingApprovalRecord,
  ): Promise<void> {
    const trigger: PermissionGrantTrigger | undefined = record.trigger?.askKind
      || record.trigger?.params
      ? {
        ...(record.trigger.params ? { params: record.trigger.params } : {}),
        ...(record.trigger.askKind ? { askKind: record.trigger.askKind } : {}),
      }
      : undefined;
    await this.grantSessionToolAllow(
      session,
      record.toolName,
      record.arguments ?? {},
      trigger,
    );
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
    return this._poolGatewayFactory()(provider);
  }

  /**
   * ADR-071 §2.6: тул жёстко отключён администратором (`tools.disabled`) — по
   * capability или по имени. `runtime` неотключаем (защита на API + здесь).
   */
  private _isAdminDisabled(tool: { name: string; capabilities: readonly string[] }): boolean {
    const disabled = this._toolsDisabled;
    if (disabled.capabilities.length === 0 && disabled.tools.length === 0) return false;
    // Ядро сессии (plan/todo/project/reference/classify) неотключаемо.
    if (tool.capabilities.includes('runtime')) return false;
    if (disabled.tools.includes(tool.name)) return true;
    return tool.capabilities.some((cap) => disabled.capabilities.includes(cap));
  }

  /**
   * ADR-071 §2.6: сохранённый chars-per-token модели (без дефолта).
   * `undefined` — калибровки нет (первый семпл EWMA берётся как есть).
   */
  private async _loadTokenRatio(model: string | undefined): Promise<number | undefined> {
    if (!model || !this._tokenRatioLoader) return undefined;
    try {
      const ratio = await this._tokenRatioLoader(model);
      if (typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0) return ratio;
    } catch {
      // ошибка чтения runtime-настроек не должна ломать сборку промпта
    }
    return undefined;
  }

  /**
   * ADR-071 §2.6: chars-per-token модели. Нет калибровки — дефолт 4.
   */
  private async _resolveTokenRatio(model: string | undefined): Promise<number> {
    return (await this._loadTokenRatio(model)) ?? DEFAULT_CHARS_PER_TOKEN;
  }

  /**
   * ADR-071 §2.6: калибровка chars-per-token после успешного ответа
   * (`promptChars / usage.inputTokens`). EWMA + границы/порог — в
   * `calibrateCharsPerToken`. Ошибка сохранения не влияет на ход.
   *
   * `currentRatio` — уже загруженное в этом ходе значение (без дефолта):
   * повторно `_tokenRatioLoader` не читаем, а пустое значение корректно даёт
   * первый семпл EWMA «как есть».
   */
  private async _calibrateTokenRatio(
    model: string | undefined,
    promptChars: number,
    usage: TokenUsage | undefined,
    currentRatio: number | undefined,
  ): Promise<void> {
    if (!model || !usage || !this._onTokenRatioCalibrated) return;
    const next = calibrateCharsPerToken(promptChars, usage.inputTokens, currentRatio);
    if (next == null) return;
    try {
      await this._onTokenRatioCalibrated(model, next);
    } catch (e) {
      warning('ORCHESTRATOR', `Не удалось сохранить калибровку chars-per-token: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * ADR-071 §2.3/§2.6: единый предикат тулов для `selectForSession`.
   * Всегда исключает admin-disabled; в режиме `available` дополнительно
   * фильтрует по доступности (mode/role/mcpToolSettings).
   */
  private _toolPredicate(
    availability?: (tool: { name: string; capabilities: readonly string[] }) => boolean,
  ): (tool: { name: string; capabilities: readonly string[] }) => boolean {
    return (tool) => {
      if (this._isAdminDisabled(tool)) return false;
      if (availability && !availability(tool)) return false;
      return true;
    };
  }

  /**
   * ADR-071 §2.3/§2.6: единый резолвинг политик и выборки инструментов сессии.
   * Используется и при сборке запроса (`_processMessage`), и в диагностике
   * (`getPromptInfo`) — состав tools/mcp.tools не должен расходиться.
   */
  private _buildToolSelection(args: {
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
  }): {
    toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
    mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
    /** Ленивая выборка — вызывается, когда реестр уже содержит MCP-тулы сессии. */
    select: () => ReturnType<ToolRegistry['selectForSession']>;
  } {
    const {
      session, agentDef, effectiveAgentRole, activeMcpServers,
      providerType, sessionMode, planMode, planApproved, workspaceReady,
    } = args;
    const toolsPolicy = this._resolveToolsPolicy(session, providerType);
    const mcpPolicy = this._resolveMcpPolicy(session, providerType);
    // ADR-071 §2.3: встроенные и MCP фильтруются независимо — своя политика на слой.
    const availabilityPredicate = (toolsPolicy === 'available' || mcpPolicy === 'available')
      ? this._availabilityPredicate(session, sessionMode, planMode, planApproved, agentDef, workspaceReady)
      : undefined;
    // ADR-071 §2.6: admin-disabled исключаются всегда, независимо от политики.
    // ADR-090: плагинные инструменты — инстанс-локальный слой;
    // политика у них та же, что у встроенных (`tools.policy`), отдельного
    // `plugins.policy` нет. Admin-отключение (`tools.disabled`) действует всегда.
    const toolPredicates = {
      builtin: this._toolPredicate(toolsPolicy === 'available' ? availabilityPredicate : undefined),
      plugin: this._toolPredicate(toolsPolicy === 'available' ? availabilityPredicate : undefined),
      mcp: this._toolPredicate(mcpPolicy === 'available' ? availabilityPredicate : undefined),
    };
    const select = (): ReturnType<ToolRegistry['selectForSession']> =>
      (this._toolRegistry && agentDef && effectiveAgentRole
        ? this._toolRegistry.selectForSession(activeMcpServers, toolPredicates)
        : { builtin: [], plugin: [], mcp: [] });
    return { toolsPolicy, mcpPolicy, select };
  }

  /**
   * ADR-107: нужна ли агенту инструкция по памяти в системном промпте.
   *
   * Доступность — не «вообще плагин установлен», а **в этой сессии**:
   * - память проекта не выключена (`project.memory.enabled !== false`);
   * - у агента есть capability `memory` (иначе тулы ему не предназначены);
   * - в реестре есть хотя бы один не отключённый админом тул плагина памяти.
   */
  private _memoryPromptAvailable(
    project: Project | null | undefined,
    agentDef: AgentDefinition | undefined,
  ): boolean {
    return isMemoryPromptAvailable({
      project,
      agentCapabilities: agentDef?.capabilities,
      tools: this._toolRegistry?.listPlugin(MEMORY_PLUGIN_NAME) ?? [],
      isAdminDisabled: (tool) => this._isAdminDisabled(tool),
    });
  }

  /**
   * ADR-070 §2.1/§2.5: единая сборка `ComposerContext` для `compose`/`manifest`.
   * `toolSelection` (для манифеста `tools`/`plugin.tools`/`mcp.tools`)
   * передаётся только диагностикой; `project` — уже загруженный проект
   * (ADR-071 §2.4).
   */
  private _buildComposerContext(args: {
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
  }): ComposerContext {
    const {
      session, agentDef, effectiveAgentRole, workingDir, projectRoot, language, summaryContent,
      toolsPolicy, mcpPolicy, tokenRatio, mcpServers, project, toolSelection, debugCollector,
      skillsCatalog, instructions, schedulerActive, interviewEligible, schedulerCurrentTurn,
      query, turnId, backgroundAvailable,
    } = args;
    return {
      session,
      agentDef,
      agentRole: effectiveAgentRole,
      agentContextFile: agentDef?.contextFile,
      workingDir,
      // ADR-114: корень проекта — в `session.info` рядом с рабочим каталогом
      // сессии, если сессия работает в worktree.
      ...(projectRoot ? { projectRoot } : {}),
      language,
      routingEnabled: !!this._router && session.settings.routingEnabled !== false,
      gatewayEnabled: !!this._gatewayConfig,
      // Блок `content.rules` — правила защиты от prompt injection: гейт
      // повторяет включённость защиты (`security.promptInjection.enabled`).
      // Набор инструментов в запросе **не** гейт: в основном ходе composer
      // собирается до `select()`, и блок иначе не попадал в промпт.
      contentRulesEnabled: this._securityConfig.promptInjection.enabled !== false,
      historyMessages: session.messages,
      userId: session.userId,
      showInterview: session.settings.showInterview,
      interviewEligible,
      memoryAvailable: this._memoryPromptAvailable(project, agentDef),
      backgroundAvailable: backgroundAvailable ?? false,
      stickyNotes: session.stickyNotes,
      summaryContent: summaryContent || undefined,
      tools: toolSelection
        ? toolSelection.builtin as unknown as Array<Record<string, unknown>>
        : undefined,
      // ADR-090: слой плагинных тулов (volatile, вне stable-префикса) — та же
      // выборка, что уходит в запрос (`process-setup`: builtin → plugin → mcp).
      // Мок/внешняя реализация реестра может не отдавать слой `plugin`.
      pluginTools: toolSelection && toolSelection.plugin && toolSelection.plugin.length > 0
        ? toolSelection.plugin as unknown as Array<Record<string, unknown>>
        : undefined,
      mcpTools: toolSelection
        ? toolSelection.mcp as unknown as Array<Record<string, unknown>>
        : undefined,
      toolsPolicy,
      mcpPolicy,
      // Долги Д3: бюджет символов плагинного блока (иначе — дефолт композера).
      ...(this._promptBlockMaxChars !== undefined
        ? { promptBlockMaxChars: this._promptBlockMaxChars }
        : {}),
      adminDisabled: this._toolsDisabled,
      envDeps: this._runtimeDeps,
      // ADR-135/PROP-135: среда исполнения — блок `[СРЕДА ИСПОЛНЕНИЯ]`.
      environmentKind: this._environmentKind,
      tokenRatio,
      mcpServers,
      project,
      debugCollector,
      skillsCatalog,
      instructions,
      schedulerActive,
      schedulerCurrentTurn,
      ...(query ? { query } : {}),
      ...(turnId ? { turnId } : {}),
    };
  }

  /**
   * ADR-051: текущий ход инициирован планировщиком. При явном `message` — по его
   * метаданным (`metadata.scheduler === true`); без него (диагностика
   * `getPromptInfo`) — по последнему «разговорному» сообщению (user|assistant).
   */
  private _schedulerCurrentTurn(session: Session, message?: Message): boolean {
    if (message) return message.metadata?.scheduler === true;
    const last = this._lastConversationalMessage(session);
    return last?.metadata?.scheduler === true;
  }

  /**
   * PROP-083: доступность онбординг-тула `profile_update` текущему агенту — гейт
   * инжекта блока `[INTERVIEW]`. Источник доступности единый: реестр (`get`) +
   * admin-отключение (`_isAdminDisabled`) + `_availabilityPredicate`
   * (`computeToolAvailability`: роль/mode/dependency/workspace), без дублирования
   * логики. Нет реестра/тула — fail-closed (интервью не инжектим).
   */
  private _profileUpdateAvailable(
    session: Session,
    agentDef: AgentDefinition | undefined,
    sessionMode: SessionMode,
    planMode: PlanMode,
    planApproved: boolean,
    workspaceReady: boolean,
  ): boolean {
    const tool = this._toolRegistry?.get('profile_update');
    if (!tool) return false;
    if (this._isAdminDisabled(tool)) return false;
    return this._availabilityPredicate(
      session, sessionMode, planMode, planApproved, agentDef, workspaceReady,
    )(tool);
  }

  /**
   * Интервью уместно, только если это первое сообщение сессии И от пользователя
   * (не Scheduler и не системное) И текущий агент реально может сохранить ответы
   * (`profile_update` доступен — capability `user`, тул не admin-disabled).
   * При явном `message` (реальный ход) — оно само и есть проверяемое: среди
   * «разговорных» (user|assistant) не должно быть других, кроме него. Без
   * `message` (диагностика `getPromptInfo`) — «разговорных» ровно одно и это
   * user-сообщение от пользователя.
   *
   * Служебные user-сообщения (контекст терминала PROP-132, уведомление фонового
   * прогона, steer-инъекция, сообщение шедулера, вложение тула) репликами
   * человека не являются (`sessions/user-messages.ts`) и разговорными не
   * считаются: иначе служебный контекст, доставленный **перед** вопросом,
   * «съедал» бы право на интервью у первого настоящего вопроса сессии.
   */
  private _interviewEligible(
    session: Session,
    message: Message | undefined,
    toolAccess: {
      agentDef: AgentDefinition | undefined;
      sessionMode: SessionMode;
      planMode: PlanMode;
      planApproved: boolean;
      workspaceReady: boolean;
    },
  ): boolean {
    if (
      !this._profileUpdateAvailable(
        session,
        toolAccess.agentDef,
        toolAccess.sessionMode,
        toolAccess.planMode,
        toolAccess.planApproved,
        toolAccess.workspaceReady,
      )
    ) {
      return false;
    }
    const conversational = session.messages.filter((m) => this._isDialogueMessage(m));
    if (message) {
      if (!this._isUserMessage(message)) return false;
      return conversational.every((m) => m.id === message.id);
    }
    return conversational.length === 1 && this._isUserMessage(conversational[0]!);
  }

  /**
   * «Разговорное» сообщение: ответ агента или реплика человека.
   *
   * Служебные user-сообщения (фон, steer, шедулер, контекст терминала,
   * вложение тула) репликами человека не являются — см.
   * `sessions/user-messages.ts` (`isServiceUserMessage`).
   */
  private _isDialogueMessage(message: Message): boolean {
    if (message.role === MessageRole.ASSISTANT) return true;
    if (message.role !== MessageRole.USER) return false;
    return !isServiceUserMessage(message);
  }

  /** Сообщение «от пользователя»: role user, не Scheduler и без метки планировщика. */
  private _isUserMessage(message: Message): boolean {
    return message.role === MessageRole.USER
      && message.metadata?.scheduler !== true
      && message.author !== 'Scheduler';
  }

  /**
   * Последнее «разговорное» сообщение (user|assistant) в истории сессии.
   *
   * Служебные user-сообщения (контекст терминала, фон, steer, вложение тула)
   * разговорными не считаются и не маскируют последнее разговорное сообщение.
   * Сообщение планировщика — исключение: оно служебное, но именно его маркер
   * `metadata.scheduler` проверяет `_schedulerCurrentTurn` (ADR-051).
   */
  private _lastConversationalMessage(session: Session): Message | undefined {
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i]!;
      if (msg.role === MessageRole.ASSISTANT) return msg;
      if (msg.role !== MessageRole.USER) continue;
      if (msg.metadata?.scheduler === true) return msg;
      if (!isServiceUserMessage(msg)) return msg;
    }
    return undefined;
  }

  /**
   * ADR-051: активность расписания в сессии — есть ли в истории сообщение
   * планировщика (`metadata.scheduler === true`) или (если задан резолвер)
   * включённое расписание с целью-сессией. Первое — дешёвая проверка по уже
   * загруженной истории; второе — late-bound `ScheduleStore.hasEnabledTargetFor`.
   * Ошибка резолвера не роняет ход — трактуется как «неактивно».
   */
  private async _resolveSchedulerActive(session: Session): Promise<boolean> {
    if (session.messages.some((message) => message.metadata?.scheduler === true)) {
      return true;
    }
    if (this._isSchedulerActive) {
      try {
        return await this._isSchedulerActive(session.id);
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * ADR-069 §5.2: политика threat-scan проектных инструкций — та же, что у
   * tool-контента (ADR-036), с учётом runtime-тумблера безопасности.
   */
  private _instructionsInjectionPolicy(): { enabled: boolean; mode: InjectionPolicy } {
    const injection = this._securityConfig.promptInjection;
    return {
      enabled: injection?.enabled ?? true,
      mode: (injection?.mode ?? 'flag') as InjectionPolicy,
    };
  }

  /**
   * ADR-069 §2.1/§7: резолвит проектные инструкции для сессии.
   *
   * - только при `project.workspace` (ADR-040: сессия без проекта инструкции не грузит);
   * - `session.settings.systemPrompt` override → инструкции не добавляются (как
   *   каталог скиллов ADR-126);
   * - кап — от окна модели (ADR-069 §5.1), окно резолвится как в провайдере;
   * - ADR-069 §3.5/R5: при заданном `turnId` результат мемоизируется на время
   *   хода (последний ход на сессию; ключ включает workspace/модель/язык/
   *   injection/projectId) — повторные вызовы внутри хода не дёргают резолвер.
   */
  private async _resolveProjectInstructions(args: {
    session: Session;
    project: Project | null;
    workingDir: string;
    model?: string;
    language: string;
    signal?: AbortSignal;
    /** ADR-069 §3.5/R5: id хода для мемоизации внутри хода. */
    turnId?: string;
  }): Promise<ResolvedProjectInstructions | undefined> {
    const resolver = this._instructionsResolver;
    if (!resolver) return undefined;
    // ADR-040: без project.workspace проектный контекст недоступен.
    if (!args.project?.workspace) return undefined;
    // ADR-126 §5/ADR-069 §9.2: override заменяет system prompt целиком.
    if (args.session.settings.systemPrompt?.trim()) return undefined;

    const model = args.model || args.session.settings.model || '';
    const input = {
      workingDir: args.workingDir,
      contextWindow: this._resolveModelContextWindow(model),
      model,
      language: args.language,
      projectId: args.session.projectId ?? args.project.id,
      injection: this._instructionsInjectionPolicy(),
      signal: args.signal,
    };

    if (!args.turnId) return this._resolveProjectInstructionsUncached(resolver, input);

    const memoKey = this._instructionsMemoKey(input);
    const memo = this._instructionsTurnMemo.get(args.session.id);
    if (memo && memo.turnId === args.turnId && memo.key === memoKey) return memo.result;

    const result = await this._resolveProjectInstructionsUncached(resolver, input);
    if (
      this._instructionsTurnMemo.size >= MAX_INSTRUCTIONS_TURN_MEMO &&
      !this._instructionsTurnMemo.has(args.session.id)
    ) {
      const oldest = this._instructionsTurnMemo.keys().next().value;
      if (oldest !== undefined) this._instructionsTurnMemo.delete(oldest);
    }
    this._instructionsTurnMemo.set(args.session.id, { turnId: args.turnId, key: memoKey, result });
    return result;
  }

  /** Ключ мемоизации хода — все входы, влияющие на результат. */
  private _instructionsMemoKey(input: {
    workingDir: string;
    contextWindow: number;
    model: string;
    language: string;
    projectId?: string;
    injection: { enabled: boolean; mode: InjectionPolicy };
  }): string {
    return instructionsMemoKeyFn(input);
  }

  /** Резолв без per-turn мемоизации (кэш уровня резолвера при этом работает). */
  private async _resolveProjectInstructionsUncached(
    resolver: ProjectInstructionsResolver,
    input: {
      workingDir: string;
      contextWindow: number;
      language: string;
      projectId?: string;
      injection: { enabled: boolean; mode: InjectionPolicy };
      signal?: AbortSignal;
    },
  ): Promise<ResolvedProjectInstructions | undefined> {
    let result;
    try {
      result = await resolver.resolve({
        workspace: input.workingDir,
        contextWindow: input.contextWindow,
        language: input.language,
        projectId: input.projectId,
        signal: input.signal,
        injection: input.injection,
      });
    } catch (e) {
      warning('ORCHESTRATOR', `Не удалось загрузить проектные инструкции: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    if (!result.content) return undefined;

    const loaded = result.files.filter((file) => !file.blocked);
    const provenance = loaded.map((file) => file.path).join(', ') || undefined;
    const status = loaded.some((file) => file.truncated) ? 'truncated' : 'loaded';
    return {
      instructions: { content: result.content, provenance, status },
      content: result.content,
      files: result.files,
    };
  }

  /**
   * ADR-126 §1: раннее разрешение `/`-команды до micro-first/LLM.
   *
   * - builtin/unknown/denied/unavailable — локальный ответ (user+assistant
   *   помечаются `ephemeral`, исключаются из LLM-контекста), ранний возврат;
   * - template/skill/bundle — рендер подставляется в пользовательское сообщение
   *   как явный контекст, управление возвращается обычному пути (LLM);
   * - `/summary` — прямая ручная суммаризация; `null` — не команда.
   */
  private async _handleCommand(args: {
    session: Session;
    message: Message;
    signal: AbortSignal;
    publishChunk: (event: string, data: Record<string, unknown>) => void;
    debugCollector: DebugCollector;
    streamId: string;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    /** ADR-114: периметр сессии (рабочий каталог + корень проекта). */
    allowedRoots?: readonly string[];
    /** ADR-126 §15: evaluator для inline shell — тот же, что в tool-loop. */
    permissionEvaluator: PermissionEvaluator;
    sessionMode: SessionMode;
    planMode: PlanMode;
    planApproved: boolean;
    attempt?: number;
    /**
     * ADR-106 Ф4 (шаг B2): контекст хода (потолок + оси, посчитанные один раз
     * на ход) — для inline shell (тот же permission-слой, тот же потолок).
     */
    authorityTurn?: AuthorityTurnContext;
  }): Promise<ProcessMessageResult | null> {
    if (!this._commandRuntime) return null;
    const { session, message, signal, publishChunk, debugCollector, streamId, effectiveAgentRole, workingDir, allowedRoots, permissionEvaluator, sessionMode, planMode, planApproved, attempt, authorityTurn } = args;
    const input = (message.content ?? '').trim();
    if (!input.startsWith('/')) return null;

    const agentDef = this._resolveAgentDefinition(effectiveAgentRole);
    const permissionConfig = await this._effectivePermission(session);

    // ADR-126 §15: inline shell `` !`cmd` `` исполняется только через
    // PermissionEvaluator (ADR-029) — как обычный `execute_shell`. allow —
    // исполняем; deny/ask — отказ БЕЗ интерактива: inline shell не поднимает
    // диалог одобрения, а молчаливый auto-approve `ask` был бы обходом прав.
    // Аудит — событие `command.inline_shell` (рядом с `command.invoked`).
    const runShell = async (command: string): Promise<{ output: string; isError: boolean }> => {
      const decision = permissionEvaluator.check({
        toolName: 'execute_shell',
        params: { command },
        workingDir,
        // ADR-114: тот же периметр, что у обычных тулов (worktree + корень проекта).
        ...(allowedRoots ? { allowedRoots } : {}),
        sessionMode,
        planMode,
        planApproved,
        // ADR-106 Ф1: контекст хода для shadow-наблюдения (на решение не влияет).
        authorityContext: {
          sessionId: session.id,
          // ADR-106 Ф4: принципал хода — зафиксирован при приёме ввода
          // (на сообщении); для старых сообщений — владелец сессии.
          principal: resolveTurnPrincipal(session, args.message),
          ...(effectiveAgentRole ? { agentId: effectiveAgentRole } : {}),
          turnId: streamId,
          // ADR-106 Ф4 (шаг B2): потолок хода — один раз на ход.
          ...(authorityTurn ? { turnContext: authorityTurn } : {}),
        },
        shellPolicy: this._getProtectedPaths() ?? undefined,
        protectedPaths: this._getProtectedPaths() ?? undefined,
        protectedPathsEnabled: this._getProtectedPathsEnabled(),
        runtimeDeps: this._runtimeDeps,
      });
      // Журнал решений по правам (`scope:'permission'`, режим `all`): inline
      // shell решается **только** правилами (интерактива нет), поэтому это
      // решение по правилу (`outcome:'rule'`). `ask` записью не является: он
      // здесь и не является решением (ниже трактуется как отказ).
      if (decision.action !== 'ask') {
        this._permissionAudit?.rule({
          sessionId: session.id,
          toolName: 'execute_shell',
          action: decision.action,
          ...(decision.matchedRule ? { matchedRule: decision.matchedRule } : {}),
          turnId: streamId,
          command,
        });
      }
      if (decision.action !== 'allow') {
        this._eventBus.publish(session.id, 'command.inline_shell', {
          session_id: session.id,
          command,
          denied: true,
          reason: decision.reason,
        });
        return {
          output: sm('command.inline_shell_denied', { command, reason: decision.reason }),
          isError: true,
        };
      }
      const exec = await runInlineShell({ command, workingDir, abortSignal: signal, execution: this._executionPort });
      this._eventBus.publish(session.id, 'command.inline_shell', {
        session_id: session.id,
        command,
        exitCode: exec.exitCode,
        truncated: Buffer.byteLength(exec.output, 'utf-8') > TEMPLATE_SHELL_MAX_BYTES,
        ...(exec.isError ? { failed: true } : {}),
      });
      // fs.changed: inline shell мог изменить файлы workspace — обновляем UI.
      if (!exec.isError) {
        this._publishFsChange(session, 'execute_shell', { isError: false }, workingDir, { command });
      }
      return { output: exec.output, isError: exec.isError };
    };

    let result;
    try {
      result = await this._commandRuntime.resolve(input, {
        projectWorkspace: workingDir,
        capabilities: agentDef?.capabilities,
        agent: { id: effectiveAgentRole, groups: agentDef?.groups },
        sessionEnabled: session.settings.skills,
        sessionDisabled: session.settings.skillsDisabled,
        permissionConfig,
        runShell,
      });
    } catch {
      return null;
    }
    if (!result) return null;

    this._eventBus.publish(session.id, 'command.invoked', {
      session_id: session.id,
      command: result.name,
      args: result.args,
      actor: message.source === 'cli' ? 'cli' : 'user',
    });

    // `/summary` и `/compact` — ручной запуск сжатия контекста (ADR-119).
    // Профиль задан командой (`compressionMode`): `summarization` — итоги
    // беседы, `compaction` — рабочее состояние по коду/проекту (ADR-126 §1).
    if (result.status === 'summarization') {
      const mode: CompressionMode = result.compressionMode === 'compaction' ? 'compaction' : 'summarization';
      if (!this._canRunManualCompression(session, mode)) {
        const unavailableKey = mode === 'compaction'
          ? 'command.compact_unavailable' as const
          : 'command.summary_unavailable' as const;
        return this._finishLocalCommand(
          session,
          message,
          publishChunk,
          sm(unavailableKey),
          streamId,
          { name: result.name, args: result.args, i18nKey: unavailableKey },
        );
      }
      const sysMsg: Message = {
        id: generateId(),
        role: MessageRole.SYSTEM,
        seq: 0,
        origin: 'local',
        parts: [{ id: generateId(), type: 'text', data: '' }],
        content: '',
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        metadata: { type: 'summarization_request', reason: 'manual', mode, stream_id: streamId },
      };
      return this._handleSummarization(session, sysMsg, signal, publishChunk, debugCollector, streamId, attempt);
    }

    // template/skill/bundle: инжектируем рендер в пользовательское сообщение.
    if (result.prompt !== undefined) {
      message.content = result.prompt;
      message.parts = [makeTextPart(result.prompt)];
      message.metadata = {
        ...(message.metadata ?? {}),
        command: { name: result.name, kind: result.kind, args: result.args },
      };
      const idx = session.messages.findIndex((m) => m.id === message.id);
      if (idx >= 0) session.messages[idx] = { ...session.messages[idx]!, ...message };
      // Точечная запись реплики (только `content`/`parts`/`metadata`): полная
      // запись снимка теряла параллельные точки истории. `updatedAt` двигается
      // (паритет с прежним `updateSession`) — инжект команды меняет сообщение.
      await this._sessionManager.mutateMessage(session.id, message.id, (target) => {
        target.content = message.content;
        target.parts = message.parts;
        target.metadata = message.metadata;
      }).catch(() => {});
      for (const skillName of result.skills ?? []) {
        this._eventBus.publish(session.id, 'skill.invoked', {
          session_id: session.id,
          name: skillName,
          source: 'user',
          ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
          ...(result.kind === 'bundle' ? { bundle: result.name } : {}),
        });
      }
      return null;
    }

    return this._finishLocalCommand(session, message, publishChunk, result.output ?? '', streamId, {
      name: result.name,
      args: result.args,
    });
  }

  /**
   * ADR-126 §3: пользовательский вызов скиллов через `$name`.
   *
   * Тело скилла (`<skill_content>`) добавляется к user-сообщению; исходный
   * текст пользователя сохраняется. Гейты — ADR-126 §9 (trust), §11 (scope),
   * §9 (binding), §10 (capabilities, `permission.rules.skill`): недоверенный,
   * отключённый scope'ом, не привязанный к агенту или не покрытый capabilities
   * скилл не грузится (имя — в `unavailable`).
   *
   * Вызывается только для обычного сообщения пользователя: в `/`-шаблонах
   * `$ARGUMENTS`/`$1` — не токен скилла (ADR-126 §3).
   */
  private async _handleDollarSkills(args: ProcessCommandArgs): Promise<ProcessMessageResult | null> {
    if (!this._skillRuntime) return null;
    const { session, message, effectiveAgentRole, workingDir } = args;
    const text = message.content ?? '';
    if (!text) return null;
    // `$`-токенов нет — резолвер не зовём (обычный текст — обычный путь).
    if (parseInput(text).skills.length === 0) return null;

    const agentDef = this._resolveAgentDefinition(effectiveAgentRole);
    const permissionConfig = await this._effectivePermission(session);
    const project = await this._loadProject(session);

    const result = await resolveDollarSkills({
      text,
      projectWorkspace: workingDir,
      capabilities: agentDef?.capabilities,
      agent: { id: effectiveAgentRole, groups: agentDef?.groups },
      sessionEnabled: session.settings.skills,
      sessionDisabled: session.settings.skillsDisabled,
      permissionConfig,
      skillRuntime: this._skillRuntime,
      scope: this._skillScopeFor(session, project),
    });

    if (result.unavailable.length > 0) {
      const details = Object.entries(result.reasons ?? {})
        .map(([name, reason]) => `${name}:${reason}`)
        .join(', ');
      warning(
        'ORCHESTRATOR',
        `ADR-126: скиллы по $ недоступны — ${details || result.unavailable.join(', ')}`,
      );
    }
    if (!result.prompt || result.skills.length === 0) return null;

    // Блок скилла — перед исходным текстом; текст пользователя не меняется.
    const content = `${result.prompt}\n\n${text}`;
    message.content = content;
    message.parts = replaceTextPart(message.parts, content);
    message.metadata = {
      ...(message.metadata ?? {}),
      dollarSkills: { names: result.skills },
    };
    const idx = session.messages.findIndex((m) => m.id === message.id);
    if (idx >= 0) session.messages[idx] = { ...session.messages[idx]!, ...message };
    // Точечная запись реплики (только `content`/`parts`/`metadata`); `updatedAt`
    // двигается — паритет с прежним `updateSession`.
    await this._sessionManager.mutateMessage(session.id, message.id, (target) => {
      target.content = message.content;
      target.parts = message.parts;
      target.metadata = message.metadata;
    }).catch(() => {});

    for (const skillName of result.skills) {
      this._eventBus.publish(session.id, 'skill.invoked', {
        session_id: session.id,
        name: skillName,
        source: 'user',
        ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
      });
    }
    return null;
  }

  /**
   * ADR-126 §5: запуск объявленного скрипта проекта по `!name args`.
   *
   * Резолвинг — **в core** (ранний путь, рядом с `/` и `$`), а не в UI:
   * иначе CLI, гибрид и шлюзы увидели бы разное поведение.
   *
   * Ход LLM не запускается: ответ — локальный (`finishLocalCommand`), в ленте
   * он помечен `ephemeral` + `commandPrompt` (реплика пользователя не уходит
   * в историю как обычный текст).
   *
   * Гейты (все — локальный ответ, без хода LLM):
   * - **режим плана** — скрипты не запускаются (доступен только список);
   * - **внешний канал** (мессенджер/шедулер) — `!` это действие человека в
   *   UI: ограничение по источнику сообщения, а не по тексту;
   * - **нет сервиса скриптов** — контур недоступен в этой сборке.
   */
  private async _handleScriptRun(args: ProcessCommandArgs): Promise<ProcessMessageResult | null> {
    const {
      session, message, publishChunk, streamId, workingDir, allowedRoots,
      sessionMode, planMode, planApproved,
    } = args;
    const text = message.content ?? '';
    if (!text) return null;

    // ADR-126 §5: `!name` — первый непробельный токен сообщения; `!` в
    // середине текста — обычный символ (токена нет → обычный путь).
    const scriptRun = parseInput(text).scriptRun;
    if (!scriptRun) return null;

    const { name } = scriptRun;
    const scriptArgs = scriptRun.args;

    /** Локальный ответ по ключу i18n (ADR-041) + имя/аргументы команды. */
    const reply = (
      key: ScriptReplyKey,
      params?: Record<string, string>,
    ): Promise<ProcessMessageResult> => this._finishLocalCommand(
      session,
      message,
      publishChunk,
      sm(key, params),
      streamId,
      {
        name: `${SCRIPT_COMMAND_PREFIX}${name}`,
        args: scriptArgs,
        i18nKey: key,
        ...(params ? { i18nParams: params } : {}),
        metadata: { script: name },
      },
    );

    // В режиме плана скрипты не запускаются (ADR-126 §5: «в `plan` — только
    // список»). Явный режим сессии — всегда; строгий режим (`strict`) — пока
    // план не утверждён (ADR-025).
    if (sessionMode === 'plan' || (planMode === 'strict' && !planApproved)) {
      return reply('script.plan_blocked');
    }

    // ADR-126 §5: `!` из мессенджеров не исполняется — действие человека в
    // UI. Признак внешнего источника — metadata сообщения (ADR-089/ADR-051).
    const metadata = message.metadata;
    if (
      metadata?.principal_id
      || metadata?.chat_key
      || metadata?.thread_key
      || metadata?.scheduler
    ) {
      return reply('script.gateway_unsupported');
    }

    const service = this._scriptService;
    if (!service) {
      return reply('script.tool.deps_unavailable');
    }

    const detail = await service.get(name, { projectWorkspace: workingDir });
    if (!detail) {
      return reply('script.not_found', { name });
    }
    // Недоверенный каталог источника: скрипт виден, но не запускается
    // (ADR-126 §9) — причина «trusted», отдельная от запрета правилом прав.
    if (detail.trusted === false) {
      return reply('script.untrusted', { name });
    }
    // Право `permission.rules.script = deny` (ADR-029) — скрипт запрещён.
    const permissionConfig = await this._effectivePermission(session);
    const denied = resolveScriptRule(permissionConfig, name)?.action === 'deny'
      || detail.available === false;
    if (denied) {
      return reply('script.denied', { name });
    }

    // ADR-136: журнал исполнений — запись `started` **до** запуска (пара
    // `started`/`finished` одним `execution_id`). Только метаданные: имя
    // скрипта, cwd, число аргументов, origin.
    //
    // `execution_id` — один на пару: тот же id уходит в запись реестра прогона
    // (`metadata.audit_id`), по нему терминальный переход дописывает парную
    // запись `finished`.
    //
    // В отличие от HTTP-роута (`server/routes/session-scripts.ts`) ошибка
    // записи **не** превращается в отказ запуска: это контур сессии, а не
    // HTTP-ответ (503 там — fail-closed по контракту роута). Здесь след в логе
    // обязателен, запуск продолжается.
    const audit = this._commandAudit;
    let auditId: string | undefined;
    if (audit && audit.enabled) {
      const executionId = randomUUID();
      auditId = executionId;
      const description = `script.run name=${name} args=${countScriptArguments(scriptArgs)} origin=user`;
      try {
        await audit.append({
          id: executionId,
          ts: new Date().toISOString(),
          sessionId: session.id,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          ...(session.ownerId ?? session.userId
            ? { actor: session.ownerId ?? session.userId }
            : {}),
          tool: 'script.run',
          command: description,
          commandHash: sha256Hex(description),
          cwd: workingDir,
          background: true,
          decision: 'allow',
          decidedBy: 'permission',
          phase: 'started',
        });
      } catch (auditErr) {
        const reason = auditErr instanceof Error ? auditErr.message : String(auditErr);
        warning(
          'ORCHESTRATOR',
          `Command audit write failed for script "${name}": ${reason} — script run continues`,
        );
      }
    }

    try {
      const result = await service.run({
        name,
        args: scriptArgs,
        sessionId: session.id,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        workingDir,
        ...(allowedRoots ? { allowedRoots: [...allowedRoots] } : {}),
        // ADR-126 §5: запуск человеком — origin `user` (агент не будится).
        origin: 'user',
        projectWorkspace: workingDir,
        ...(auditId ? { auditId } : {}),
      });
      return this._finishLocalCommand(
        session,
        message,
        publishChunk,
        sm('script.started', { name, run: result.log_path }),
        streamId,
        {
          name: `${SCRIPT_COMMAND_PREFIX}${name}`,
          args: scriptArgs,
          i18nKey: 'script.started',
          i18nParams: { name, run: result.log_path },
          metadata: { script: name },
        },
      );
    } catch (err) {
      // Неизвестная ошибка — пробросить как есть (не подменять «не найден»).
      if (!(err instanceof ScriptError)) throw err;
      return reply(SCRIPT_ERROR_I18N[err.code], { name });
    }
  }

  /**
   * ADR-119: доступен ли ручной запуск сжатия контекста в указанном профиле.
   *
   * Профиль задан явно (`/summary` — `summarization`, `/compact` —
   * `compaction`, ADR-126 §1), поэтому проверка **не зависит** от
   * авто-стратегии сессии (`contextOptimization`): явная команда пользователя
   * работает всегда, когда есть что покрывать, и не меняет настройки сессии.
   * Провайдер/модель нужны для вызова сжатия — без них сжимать нечем.
   */
  private _canRunManualCompression(session: Session, mode: CompressionMode): boolean {
    const optimizer = this._optimizer;
    if (!optimizer) return false;
    if (!session.settings.provider || !session.settings.model) return false;
    if (typeof optimizer.canCompress === 'function') {
      return optimizer.canCompress(session, mode);
    }
    // Старый оптимизатор без mode-aware проверки — прежний гейт.
    return optimizer.canSummarize(session);
  }

  /**
   * ADR-126 §14: завершение локального ответа (builtin/команда/micro-first) теми
   * же событиями, что обычный стрим — `stream.chunk` + `stream.done`, иначе
   * SSE-цикл `POST /sessions/:id/prompt` не закрывается (ждёт `stream.done`).
   */
  private _publishLocalCompletion(
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    streamId: string,
    content: string,
    opts?: {
      model?: string;
      provider?: string;
      usage?: TokenUsage;
      durationMs?: number;
      metadata?: Record<string, unknown>;
      /** ADR-126 §14: index/id сохранённого assistant-сообщения — UI не плодит копии. */
      messageIndex?: number;
      messageId?: string;
    },
  ): void {
    publishLocalCompletionFn(publishChunk, streamId, content, opts);
  }

  /** Зависимости локального ответа команды (ADR-095 шаг 6a). */
  private _finishLocalCommandDeps(): FinishLocalCommandDeps {
    return {
      sessionManager: this._sessionManager,
      eventBus: this._eventBus,
      publishLocalCompletion: publishLocalCompletionFn,
    };
  }

  /** ADR-095 (шаг 6b-1): зависимости вынесенного раннего пролога `_processMessage`. */
  private _processEarlyDeps(): ProcessEarlyDeps {
    return {
      handleSummarization: (session, message, signal, publishChunk, debugCollector, streamId, attempt) =>
        this._handleSummarization(session, message, signal, publishChunk, debugCollector, streamId, attempt),
      handleDebugSystemMessage: (session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt) =>
        this._handleDebugSystemMessage(session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt),
      handleCommand: (args) => this._handleCommand(args),
      handleDollarSkills: (args) => this._handleDollarSkills(args),
      handleScriptRun: (args) => this._handleScriptRun(args),
      microPipeline: this._microPipeline,
      decisionConfig: this._decisionConfig,
      publishLocalCompletion: (publishChunk, streamId, content, opts) =>
        this._publishLocalCompletion(publishChunk, streamId, content, opts),
      sessionManager: this._sessionManager,
      recordAuxUsage: (input) => this._recordAuxUsage(input),
      computeMessageCost: (model, usage) => this._computeMessageCost(model, usage),
    };
  }

  /**
   * ADR-115: порты чтения вложений. Порт приходит инъекцией из контекста
   * хранения (`StorageContext.blobs`, ADR-096/ADR-116); фоллбэк по `dataDir` —
   * только для тестов и прямого конструирования без порта.
   */
  private _getAttachmentHydrateDeps(): HydrateDeps {
    if (!this._attachmentHydrateDeps) {
      this._attachmentHydrateDeps = createHydrateDeps(
        this._blobs
          ?? createFileStorage({ dataDir: this._dataDir, env: process.env }).blobs,
      );
    }
    return this._attachmentHydrateDeps;
  }

  /**
   * ADR-115: сервис вложений для тула `attach_workspace_file`.
   *
   * Тот же blob-порт, что у гидратации (`StorageContext.blobs`, ADR-096/ADR-116);
   * конфиг — live-резолвер `attachments.*` (runtime-настройки применяются без
   * рестарта). Фоллбэк по `dataDir` — только для тестов/прямого конструирования.
   */
  private _getAttachmentService(): AttachmentService {
    if (!this._attachmentService) {
      this._attachmentService = new AttachmentService({
        blobs: this._blobs
          ?? createFileStorage({ dataDir: this._dataDir, env: process.env }).blobs,
        config: () => this._attachmentsConfig?.() ?? attachmentsConfigSchema.parse({}),
      });
    }
    return this._attachmentService;
  }

  /**
   * ADR-115 §«Медиа из инструментов»: вставить медиа-результаты тулов итерации
   * в **текущий** ход.
   *
   * Тул возвращает ссылки (`ToolResult.attachments`), а не байты. Каждая
   * ссылка становится отдельной user-репликой (`author: 'Tool'`,
   * `metadata.source: 'tool-attachment'`, при известной роли —
   * `metadata.agent_role`), которая:
   *  - персистится в историю (`addMessage`) и публикуется (`message.added`,
   *    `session.updated`) — чат UI видит вложение сразу;
   *  - учитывается в `blob_refs` (`ownerKind: 'message'`) — иначе GC счёл бы
   *    объект сиротой (best-effort);
   *  - маппится в LLM-сообщение со ссылками на вложения (`mediaRefs`) и
   *    дописывается в `currentMessages` **после** tool-результатов. Байты
   *    доставит шов подготовки следующего шага (`_prepareRequestMedia`) — тот
   *    же, что и для остальной истории: правила доставки в одном месте.
   *
   * Порядок обязателен: assistant(tool_use) → tool(tool_result) → user(media).
   * Anthropic собирает все tool_result итерации в одно user-сообщение, поэтому
   * media-реплика идёт отдельным сообщением строго после буфера — пары
   * `tool_use`/`tool_result` не рвутся.
   *
   * Сообщение — **служебное** (`isServiceUserMessage`): не реплика человека для
   * авто-заголовка, не граница автора в статистике и не граница хода в
   * `suppressDisabledTurns`. В UI оно рисуется системным блоком с подписью
   * «Агент · <имя> · вложение» (ADR-115), а не user-пузырём: `author: 'Tool'` —
   * системный актор, имя агента передаётся в `metadata.agent_role`.
   */
  private async _injectToolAttachments(args: {
    session: Session;
    /** Все tool-вызовы хода (фильтруются по `iteration`). */
    toolCalls: Array<Record<string, unknown>>;
    iteration: number;
    currentMessages: LLMMessage[];
    providerName: string;
    modelId: string;
    language: string;
    workingDir: string;
    workspaceReady: boolean;
    agentRole?: string;
    author?: string;
    publishChunk: (event: string, data: Record<string, unknown>) => void;
  }): Promise<void> {
    const config = this._attachmentsConfig?.() ?? attachmentsConfigSchema.parse({});
    const maxBytes = config.maxBytesPerMessage ?? DEFAULT_TOOL_ATTACHMENT_MAX_BYTES;
    const picked: Array<{ ref: ToolAttachmentRef; tool: string; callId: string }> = [];
    const seen = new Set<string>();
    let totalBytes = 0;

    // Сбор — в порядке tool-результатов итерации; дубли по `blobPath` схлопываются
    // (один и тот же объект из двух тулов — одно вложение), бюджет хода общий.
    for (const call of args.toolCalls) {
      if (call.iteration !== args.iteration) continue;
      const result = call.result as { attachments?: unknown; isError?: boolean } | undefined;
      // Ошибка тула — вложений не берём: результат не считается доставленным.
      if (!result || result.isError === true) continue;
      if (!Array.isArray(result.attachments)) continue;
      for (const ref of result.attachments as ToolAttachmentRef[]) {
        if (!isToolAttachmentRefValid(ref)) {
          warning(
            'ATTACHMENTS',
            `вложение тула ${String(call.name ?? '?')} отброшено: невалидная ссылка `
            + `(${JSON.stringify({ blobPath: ref?.blobPath, mime: ref?.mime, size: ref?.size })})`,
          );
          continue;
        }
        if (seen.has(ref.blobPath)) continue;
        if (picked.length >= MAX_TOOL_ATTACHMENTS_PER_TURN) {
          warning(
            'ATTACHMENTS',
            `вложение ${ref.blobPath} отброшено: предел ${MAX_TOOL_ATTACHMENTS_PER_TURN} вложений тулов за ход`,
          );
          continue;
        }
        if (totalBytes + ref.size > maxBytes) {
          warning(
            'ATTACHMENTS',
            `вложение ${ref.blobPath} отброшено: бюджет хода ${maxBytes} Б превышен `
            + `(уже ${totalBytes} Б + ${ref.size} Б)`,
          );
          continue;
        }
        seen.add(ref.blobPath);
        totalBytes += ref.size;
        picked.push({ ref, tool: String(call.name ?? ''), callId: String(call.id ?? '') });
      }
    }
    if (picked.length === 0) return;

    for (const item of picked) {
      const { ref } = item;
      try {
        const data: MediaPartData = {
          blobPath: ref.blobPath,
          sha256: ref.sha256,
          mime: ref.mime,
          size: ref.size,
          ...(ref.name ? { name: ref.name } : {}),
        };
        const parts = [makeMediaPart(mediaTypeOfMime(ref.mime), data)];
        const message: Message = {
          id: generateId(),
          role: MessageRole.USER,
          seq: 0,
          origin: 'local',
          parts,
          content: appendMediaPlaceholders('', parts),
          createdAt: nowISO(),
          disabled: false,
          pinned: false,
          hidden: false,
          author: 'Tool',
          metadata: {
            source: 'tool-attachment',
            tool: item.tool,
            call_id: item.callId,
            ...(args.agentRole ? { agent_role: args.agentRole } : {}),
          },
        };

        const updated = await this._sessionManager.addMessage(args.session.id, message);
        if (updated) {
          const index = updated.messages.length - 1;
          args.publishChunk('message.added', {
            message: serializeMessage(updated.messages[index]!, index),
            index,
          });
          args.publishChunk('session.updated', serializeSession(updated, SUMMARY_SERIALIZE_OPTS));
        }
        // Учёт ссылки: без него GC удалил бы объект по TTL, хотя сообщение на
        // него ссылается. Best-effort — вложение уже в истории.
        if (this._blobRefs) {
          try {
            await this._blobRefs.add({
              blobPath: ref.blobPath,
              ownerKind: 'message',
              ownerId: message.id,
            });
          } catch {
            // учёт ссылок — производная: не отменяет вложение и не роняет ход
          }
        }

        const llm = sessionMessagesToLlmFn([message], args.agentRole, args.author, {
          provider: args.providerName,
          model: args.modelId,
        });
        // ADR-115: вложения — ссылками (`mediaRefs`); байты доставит шов
        // подготовки запроса на следующем шаге (`_prepareRequestMedia`) — с теми
        // же настройками (модальности/derive/сжатие/материализация), что и
        // остальная история. Гидратации по месту больше нет: иначе правила
        // доставки в двух точках расходились бы.
        args.currentMessages.push(...llm);
      } catch (err) {
        // Инъекция вложения — вспомогательный шаг: текст результата тула у
        // модели уже есть, поэтому ошибка не отменяет ход.
        warning(
          'ATTACHMENTS',
          `вложение тула ${ref.blobPath} не вставлено: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * ADR-115: шаблон блока «вложения не доставлены» для LLM-сообщения
   * (`prompts/system/ATTACHMENTS_DROPPED.{lang}.md`). Файла нет / порт его не
   * отдаёт — пустая строка: гидратация возьмёт техническую строку (en).
   */
  private _attachmentsDroppedTemplate(language: string): string {
    return this._contextConfig?.getAttachmentsDroppedTemplate(language) ?? '';
  }

  /**
   * ADR-041 × continuation: служебное сообщение «продолжай, ответ обрезан
   * лимитом вывода» — в историю хода и в контекст следующего вызова.
   *
   * Роль `user`, автор `System`, `metadata.type: 'output_limit_notice'`:
   * сообщение видно модели и в ленте, но репликой человека не считается
   * (`sessions/user-messages.ts`), ход пользователя не открывает и в текст
   * результата для родителя не попадает.
   *
   * Best-effort: сбой записи не должен ронять ход (продолжение важнее).
   */
  private async _appendOutputLimitNotice(
    session: Session,
    language: string,
    currentMessages: LLMMessage[],
    streamId: string,
    params: { attempt: number; max: number; limit?: number; reasoning?: number; finishReason?: string },
  ): Promise<void> {
    const content = buildOutputLimitNotice(this._contextConfig, language, {
      attempt: params.attempt,
      max: params.max,
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
    });
    // Следующий вызов обязан увидеть инструкцию — иначе повтор уйдёт с тем же
    // промптом и упрётся в тот же лимит.
    currentMessages.push({
      id: '',
      role: 'user',
      content,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false,
      pinned: false,
      branchId: '',
    });
    const message: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'System',
      metadata: {
        type: OUTPUT_LIMIT_NOTICE_TYPE,
        attempt: params.attempt,
        max_attempts: params.max,
        ...(params.finishReason ? { finish_reason: params.finishReason } : {}),
        stream_id: streamId,
      },
    };
    try {
      // ADR-148 (этап 1): точечная дозапись — позиция записи = выданный портом
      // `seq` (он позиционный, `1..n`); полная история для этого не читается.
      const saved = await this._sessionManager.appendMessage(session.id, message);
      session.messages.push(message);
      const idx = Math.max(0, saved.seq - 1);
      this._eventBus.publish(session.id, 'message.added', {
        message: serializeMessage(saved, idx),
        index: idx,
      });
    } catch {
      // служебное сообщение не должно ломать ход
    }
  }

  /**
   * ADR-041 × continuation: исход `output_limit` — серия обрезанных ответов
   * исчерпала продолжения. Пишет durable-запись причины остановки (ADR-150)
   * с ключом дедупликации хода; ошибка записи ход не ломает.
   *
   * `extra.reasoningOnly` — обрезка «reasoning-only» (весь бюджет вывода ушёл
   * на размышления, видимого текста нет): причина та же (`output_limit`), но в
   * `metadata` аддитивно пишутся `reasoning_only`/`reasoning_tokens` — клиент
   * по ним отличает «модель думала и не ответила» от «ответ обрезан после
   * продолжений». Конверт `execution_stopped` при этом не меняется.
   */
  private async _appendOutputLimitStopRecord(
    session: Session,
    streamId: string,
    attempts: number,
    extra?: { reasoningOnly?: boolean; reasoningTokens?: number },
  ): Promise<void> {
    try {
      await appendStopRecord({
        sessionManager: this._sessionManager,
        eventBus: this._eventBus,
        sessionId: session.id,
        input: {
          reason: 'output_limit',
          attempts,
          maxRetries: MAX_OUTPUT_LIMIT_CONTINUATIONS,
          streamId,
          ...(extra?.reasoningOnly !== undefined ? { reasoningOnly: extra.reasoningOnly } : {}),
          ...(extra?.reasoningTokens !== undefined
            ? { reasoningTokens: extra.reasoningTokens }
            : {}),
        },
        dedupeKey: streamId,
      });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось записать причину остановки output_limit: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * ADR-115: blob-порт обработки вложения (кэш результата aux-модели и
   * производные объекты). Тот же порт, что у гидратации; фоллбэк по `dataDir`
   * — только для тестов/прямого конструирования без порта.
   */
  private _resolveAttachmentBlobs(): BlobStore {
    if (!this._attachmentBlobs) {
      this._attachmentBlobs = this._blobs
        ?? createFileStorage({ dataDir: this._dataDir, env: process.env }).blobs;
    }
    return this._attachmentBlobs;
  }

  /**
   * ADR-115 §«Модели обработки по модальностям»: колбэк обработки вложения
   * aux-моделью для гидратации (native → aux-текст → отброс).
   *
   * Модель сессии **не меняется**: aux — отдельный вызов через
   * `GatewayProvider` (ADR-036), а в диалог попадает текст результата. Модель
   * обработки резолвится по семейству из live-настроек
   * (`attachments.modalityModels`), поэтому включение/смена модели в админке
   * действует без рестарта. Настройки нет — `undefined` (прежний путь
   * «отброшено + материализация»).
   *
   * Ошибки не пробрасываются: `null` + предупреждение в лог — гидратация тогда
   * идёт обычным путём отброса (ход не падает).
   */
  private _buildAttachmentDerive(
    session: Session | undefined,
    language: string,
  ): ((input: {
    blobPath: string;
    mime: string;
    name?: string;
    family: AttachmentFamily;
  }) => Promise<string | null>) | undefined {
    const configured = this._attachmentsConfig?.().modalityModels;
    if (!configured || Object.keys(configured).length === 0) return undefined;

    return async (input) => {
      // Резолвим на каждом вызове: семейство могло быть снято/переназначено
      // после включения настройки (live-резолвер, без рестарта).
      const target = this._attachmentsConfig?.().modalityModels?.[input.family];
      if (!target) return null;

      try {
        // Часть собирает тот же сервис, что и загрузку: blobPath/mime/имя +
        // sidecar-метаданные (для видео — длительность кадров).
        const built = await this._getAttachmentService().buildMediaPart(input.blobPath);
        if (!built) {
          warning('ATTACHMENTS', `Вложение ${input.blobPath} не разрешено для обработки`);
          return null;
        }
        // `hasFfmpeg` в derive синхронный: пробу через порт (ADR-077) делаем
        // заранее — она кэшируется по инстансу порта на TTL.
        const hasFfmpeg = await isFfmpegAvailable(this._executionPort).catch(() => false);
        const deps = this._buildAuxDeriveDeps(session, target, hasFfmpeg);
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

  /**
   * ADR-115: сжатие вложения **перед отправкой** провайдеру.
   *
   * Оригинал в blob не меняется (content-addressed байты), сжатая копия живёт
   * в `attachments/.derived/compress/`; `save_attachment` и раздача через API
   * по-прежнему отдают оригинал. Применяется только на нативном пути:
   * `image` — всегда, `video` — если транспорт принимает видеофайл
   * (`supportsNativeVideo`), `audio` — если транспорт принимает целевой
   * контейнер (`audioFormat`). Иначе работают существующие derive/отброс.
   *
   * Мастер-выключатель `attachments.compression.enabled` (live-резолвер) —
   * `undefined` (сжатие не создаётся вовсе).
   */
  private _buildAttachmentCompress(
    _session: Session | undefined,
    target: AttachmentCompressTarget,
  ): HydrateOptions['compress'] | undefined {
    if (!this._attachmentsConfig?.().compression?.enabled) return undefined;
    const blobs = this._resolveAttachmentBlobs();
    const compressor = new AttachmentCompressor({
      blobs,
      // ADR-115 × ADR-077: ffmpeg — только через медиа-раннер; в split-режиме
      // команда уходит исполнителю (общий workspace, requires: ['ffmpeg']).
      runner: createMediaRunner({
        blobs,
        executionPort: this._executionPort,
        workspacesRoot: this._workspacesRoot,
      }),
      config: () => this._attachmentsConfig?.().compression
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

  /**
   * ADR-115: транскрипт аудиодорожки видео для гидратации.
   *
   * `video`-модальность доставляет **только кадры**, поэтому для модели с
   * `video`, но без `audio`, дорожка извлекается `ffmpeg` и уходит aux-модели
   * аудио (`attachments.modalityModels.audio`); текст дописывается в `content`
   * рядом с видео. Модель сессии не меняется; aux не назначена — `undefined`
   * (прежнее поведение: видео нативно, без транскрипта).
   */
  private _buildVideoAudioDerive(
    session: Session | undefined,
    language: string,
  ): ((input: {
    blobPath: string;
    mime: string;
    name?: string;
  }) => Promise<string | null>) | undefined {
    if (!this._attachmentsConfig?.().modalityModels?.audio) return undefined;

    return async (input) => {
      // Резолвим на каждом вызове: aux-модель аудио могли снять/сменить.
      const target = this._attachmentsConfig?.().modalityModels?.audio;
      if (!target) return null;
      try {
        const hasFfmpeg = await isFfmpegAvailable(this._executionPort).catch(() => false);
        const deps = this._buildAuxDeriveDeps(session, target, hasFfmpeg);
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

  /**
   * ADR-115: зависимости aux-вызова модели обработки — общий шов `derive` и
   * транскрипта дорожки видео: провайдер через `GatewayProvider` (инвариант 3),
   * чтение blob, промпт-шаблон и учёт расхода отдельным бакетом аналитики.
   * `null` — модель обработки не найдена в каталоге провайдеров.
   */
  private _buildAuxDeriveDeps(
    session: Session | undefined,
    target: { provider: string; model: string },
    hasFfmpeg: boolean,
  ): DeriveDeps | null {
    const sharedConfig = this._providerLoader(target.provider);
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
        this._resolveModelCompatibility?.(target.provider, target.model),
        // Окно модели — то же правило, что у шага агента (`resolveNumCtx`):
        // aux-вызов без `num_ctx` заставляет локальный раннер перезагрузить
        // модель с чужим (дефолтным) контекстом.
        this._optimizer?.getContextWindow(target.model),
      ),
    );
    // Инвариант 3: LLM-вызов только через GatewayProvider. Обёртка с
    // привязкой к сессии (карта обфускации/аудит), без сессии — пул-вариант.
    const provider = session
      ? this._wrapWithGateway(rawProvider, session)
      : this.wrapProviderWithGateway(rawProvider);
    const blobs = this._resolveAttachmentBlobs();
    return {
      blobs,
      hasFfmpeg: () => hasFfmpeg,
      // ADR-115 × ADR-077: запуск ffmpeg — через медиа-раннер; в split-режиме
      // команда уходит исполнителю, у которого есть ffmpeg (общий workspace).
      executionPort: this._executionPort,
      workspacesRoot: this._workspacesRoot,
      promptTemplate: (lang) => this._contextConfig?.getMediaDeriveTemplate(lang) ?? '',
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
        this._recordDeriveUsage(session, target, response.usage);
        return { text: response.content };
      },
    };
  }

  /** Единая запись aux-расхода (счётчики сессии + роллап `usage`). */
  private _recordAuxUsage(input: AuxUsageInput): Promise<void> {
    return recordAuxUsage(
      {
        sessionManager: this._sessionManager,
        analytics: this._analytics,
        modelPriceLoader: this._modelPriceLoader,
      },
      input,
    );
  }

  /**
   * ADR-102: расход aux-вызова обработки вложения (best-effort).
   *
   * Учитывается общим швом `recordAuxUsage`: счётчики сессии **и** роллап
   * `usage` (оси aux-модели, `requests=1`, без `messages`) — один раз.
   * Стоимость — провайдерская (`usage.cost`) либо каталожная.
   */
  private _recordDeriveUsage(
    session: Session | undefined,
    ref: { provider: string; model: string },
    usage: TokenUsage | undefined,
  ): void {
    if (!session || !usage) return;
    void recordAuxUsage(
      {
        sessionManager: this._sessionManager,
        analytics: this._analytics,
        modelPriceLoader: this._modelPriceLoader,
      },
      {
        sessionId: session.id,
        provider: ref.provider,
        model: ref.model,
        usage,
        source: 'attachment-derive',
      },
    );
  }

  /**
   * Принудительное сжатие для overflow — только в цикле LLM-вызова (после
   * `context_length`). Ошибки сжатия не валят ход: возвращается `null`
   * (вызывающий деградирует к штатной обработке ошибки LLM).
   */
  private async _forceCompressForOverflow(
    session: Session,
    opts: { reason: 'overflow'; minKeepFromIndex?: number },
  ): Promise<Session | null> {
    if (!this._optimizer) return null;
    try {
      const result: ForceCompressionResult = await forceCompression(
        session,
        {
          optimizer: this._optimizer,
          sessionManager: this._sessionManager,
          eventBus: this._eventBus,
          saveSummary: createCompressionSummarySaver(this._saveAssistantMessage.bind(this)),
        },
        opts,
      );
      return result.session;
    } catch (e) {
      warning(
        'CONTEXT',
        `Forced compression failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      // Провал виден пользователю: сжатие не сняло переполнение окна —
      // сигнал `context.summarization_failed` (фаза `overflow`).
      // Публикация — best-effort: диагностика не должна менять исходную
      // ошибку хода (иначе `context_length` превратится в `unknown`).
      try {
        const reason = compressionFailureReason(e);
        const mode = typeof this._optimizer?.effectiveMode === 'function'
          ? (this._optimizer.effectiveMode(session) ?? 'compaction')
          : 'compaction';
        publishCompressionFailure(this._eventBus, session.id, {
          // Причина не теряется: обрезка лимитом вывода (даже после
          // shorten-повтора) — честный `output_limit`, а не общий `overflow`.
          // Прочие причины — прежнее поведение (`overflow`, кроме собственно
          // `error`).
          reason: reason === 'error' || reason === 'output_limit' ? reason : 'overflow',
          message: e instanceof Error ? e.message : String(e),
          mode,
          phase: 'overflow',
        });
      } catch (publishError) {
        warning(
          'CONTEXT',
          `Не удалось опубликовать провал сжатия: ${publishError instanceof Error ? publishError.message : String(publishError)}`,
        );
      }
      return null;
    }
  }

  /**
   * Собрать `currentMessages` для повтора после overflow: сжать сессию,
   * перечитать её, взять живой хвост и чекпоинт. `false` — повтор невозможен
   * (нечего сжимать / разорваны tool-пары) — вызывающий отдаёт исходную ошибку.
   */
  private async _tryOverflowRecovery(args: {
    session: Session;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    currentMessages: LLMMessage[];
    baseLlmMessages: LLMMessage[];
  }): Promise<boolean> {
    if (!this._optimizer) return false;

    const updated = await this._forceCompressForOverflow(args.session, { reason: 'overflow' });
    if (!updated) return false;

    const summary = [...updated.messages]
      .reverse()
      .find((m) => m.role === MessageRole.SUMMARY && !m.disabled)
      ?.content ?? '';
    if (!summary.trim()) return false;

    const live = this._optimizer
      .getMessagesForLlm(updated)
      .filter((m) => m.role !== MessageRole.SUMMARY);
    const tail = sessionMessagesToLlmFn(live, args.effectiveAgentRole, args.author, {
      provider: args.providerName,
      model: args.model,
    });

    // Текущий ход: с его user-реплики (последняя в baseLlmMessages) и до
    // текущего момента. Пересечение с хвостом схлопывает helper.
    const turnStart = Math.max(0, args.baseLlmMessages.length - 1);
    const currentTurn = args.currentMessages.slice(turnStart);

    const rebuilt = buildOverflowRetryMessages({ summary, tail, currentTurn });
    if (!rebuilt) return false;

    args.currentMessages.length = 0;
    args.currentMessages.push(...rebuilt);
    return true;
  }

  /**
   * ADR-119: авто-компактизация ПОСРЕДИ хода — на границе шага.
   *
   * Сжатие применяется к живой сессии (покрытые сообщения отключаются,
   * резюме сохраняется), а в текущий запрос подставляется **пересобранная**
   * выборка: `[CONTEXT CHECKPOINT] + живой хвост`. Системный промпт не
   * пересобирается — резюме едет чекпоинтом в `currentMessages`.
   *
   * Текущий ход **не защищён** (`minKeepFromIndex` не передаётся): иначе
   * длинный ход не сжать. Хвост срезан по шагу (уже сделано в оптимизаторе),
   * поэтому пары tool-вызовов не рвутся.
   *
   * `null` — сжатие не состоялось (нет триггера / cooldown / потолок
   * попыток / отмена / ошибка). Тогда ход продолжается как обычно.
   */
  private async _tryMidTurnCompression(args: {
    session: Session;
    cancelToken: CancellationToken;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    /** Сколько сжатий уже было за ход (потолок — `MAX_MID_TURN_COMPRESSIONS`). */
    attempts: number;
  }): Promise<LLMMessage[] | null> {
    const optimizer = this._optimizer;
    if (!optimizer) return null;
    if (args.attempts >= MAX_MID_TURN_COMPRESSIONS) return null;
    if (
      typeof optimizer.isCompressionCoolingDown === 'function'
      && optimizer.isCompressionCoolingDown(args.session.id)
    ) {
      return null;
    }

    try {
      const fresh = await this._sessionManager.getSession(args.session.id);
      if (!fresh) return null;
      if (!optimizer.shouldCompress(fresh).triggered) return null;
      if (typeof optimizer.canCompress === 'function' && !optimizer.canCompress(fresh)) return null;

      const result: ForceCompressionResult = await forceCompression(
        fresh,
        {
          optimizer,
          sessionManager: this._sessionManager,
          eventBus: this._eventBus,
          saveSummary: createCompressionSummarySaver(this._saveAssistantMessage.bind(this)),
        },
        { reason: 'auto', cancelToken: args.cancelToken, phase: 'mid_turn' },
      );
      const updated = result.session;

      const summary = [...updated.messages]
        .reverse()
        .find((m) => m.role === MessageRole.SUMMARY && !m.disabled)
        ?.content ?? '';
      if (!summary.trim()) {
        warning('CONTEXT', `Mid-turn compression: пустое резюме, сессия ${args.session.id}`);
        return null;
      }

      const live = optimizer
        .getMessagesForLlm(updated)
        .filter((m) => m.role !== MessageRole.SUMMARY);
      const tail = sessionMessagesToLlmFn(live, args.effectiveAgentRole, args.author, {
        provider: args.providerName,
        model: args.model,
      });

      // Текущий ход уже в хвосте (шаги и результаты тулов персистятся), поэтому
      // отдельный `currentTurn` не нужен — иначе он бы продублировался.
      const rebuilt = buildOverflowRetryMessages({ summary, tail, currentTurn: [] });
      if (!rebuilt) {
        warning(
          'CONTEXT',
          `Mid-turn compression: не удалось пересобрать контекст (разорваны tool-пары), сессия ${args.session.id}`,
        );
        return null;
      }

      // Прогресс-гард: сжатие обязано снять порог триггера. Если порог остался
      // — сжатие не помогло: cooldown, чтобы авто-триггер не звал LLM по кругу.
      if (optimizer.shouldCompress(updated, { ignoreCooldown: true }).triggered) {
        if (typeof optimizer.noteCompressionFailure === 'function') {
          optimizer.noteCompressionFailure(fresh.id);
        }
        warning(
          'CONTEXT',
          `Mid-turn compression не снял порог триггера, сессия ${args.session.id}`,
        );
      }

      return rebuilt;
    } catch (e) {
      // Отмена хода — не провал сжатия: cooldown не ставим (иначе следующий
      // ход не сможет сжаться ещё 10 минут).
      if (args.cancelToken.cancelled) return null;
      if (typeof optimizer.noteCompressionFailure === 'function') {
        optimizer.noteCompressionFailure(args.session.id);
      }
      warning(
        'CONTEXT',
        `Mid-turn compression failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      // Провал виден пользователю: сжатие на границе шага не состоялось —
      // событие `context.summarization_failed` (фаза `mid_turn`).
      // Публикация — best-effort: диагностика не должна менять исходную
      // ошибку хода.
      try {
        const mode = typeof optimizer?.effectiveMode === 'function'
          ? (optimizer.effectiveMode(args.session) ?? 'compaction')
          : 'compaction';
        publishCompressionFailure(this._eventBus, args.session.id, {
          reason: compressionFailureReason(e),
          message: e instanceof Error ? e.message : String(e),
          mode,
          phase: 'mid_turn',
        });
      } catch (publishError) {
        warning(
          'CONTEXT',
          `Не удалось опубликовать провал сжатия: ${publishError instanceof Error ? publishError.message : String(publishError)}`,
        );
      }
      return null;
    }
  }

/**
 * ADR-095/ADR-090/PROP-135: **единственная** сборка `ToolContext` вызова тула.
 *
 * Вынесена из цикла шага без изменения поведения (тот же объект, тот же порядок
 * полей): контекст собирается на каждый вызов (PROP-127) и живёт только в нём.
 * Входы — то, что известно на момент подготовки вызова (провайдер хода,
 * принципал, снимок прав, рабочий каталог/worktree, профили контура исполнения).
 *
 * Переиспользуется доигрыванием открытых вызовов в начале хода
 * (`_repairOpenCallsDeps`): переисполнение обязано идти в том же контексте, что
 * и обычный вызов тула, иначе результат отличался бы от исходного (вторая копия
 * сборки разъехалась бы с этой на первом же новом поле `extra`).
 */
  private _buildToolContext(params: ToolContextInput): ToolContext {
    const {
      session,
      message,
      streamId,
      projectForState,
      workingDir,
      allowedRoots,
      sessionWorktree,
      provider,
      providerName,
      modelName,
      toolPrincipal,
      effectiveAgentRole,
      projectInstructions,
      activeMcpServers,
      executionProfileResolution,
      browserProfileResolution,
      workspaceReady,
      publishChunk,
      tcId,
      permissionRef,
      outboundParts,
      sessionMode,
      planMode,
      planApproved,
      toolAbortController,
    } = params;
    // п.13: ограничения проекта — один резолв на сборку extra (агент/модель).
    const taskProjectLlm = resolveProjectConstraints(projectForState);
    return {
      sessionId: session.id,
      messageId: (message.metadata?.stream_id as string) || streamId,
      // Проект сессии — метаданные хода: плагинный тул (память)
      // ограничивает себя данными проекта (ADR-107).
      ...(session.projectId ? { projectId: session.projectId } : {}),
      // Живой сигнал отмены: абортится как по /abort (cancel()),
      // так и по cancelRetry (внешний signal). Без этого тулы
      // (task/сабагент) не узнают о «Стоп» до своего завершения.
      abortSignal: toolAbortController.signal,
      agentRole: effectiveAgentRole,
      workingDir,
      // ADR-114: perimeter сессии — containment по рабочему каталогу
      // worktree **и** корню проекта; относительные пути — от worktree.
      ...(allowedRoots ? { allowedRoots } : {}),
      // ADR-114: привязка к worktree — containment от каталога
      // worktree (git-тулы: `repo_path` только `.`) и поиск записи
      // реестра `project.repos` по `worktreeRepoPath` (каталог
      // worktree лежит вне `project.workspace`).
      ...(sessionWorktree
        ? {
          worktreeId: sessionWorktree.worktreeId,
          // Репозиторий worktree относительно `project.workspace`;
          // `.` — репозиторий в корне workspace.
          worktreeRepoPath: sessionWorktree.repoPath ?? '.',
        }
        : {}),
      extra: {
        provider,
        // Пакет «индивидуальные параметры провайдера»: саб-агент получает
        // эффективное число попыток хода (durable-поле сессии, записанное
        // процессором на старте хода → запись провайдера → глобальный
        // `llm.maxRetries` → `LLM_MAX_ATTEMPTS`); лестница пауз — единая
        // (`LLM_RETRY_DELAYS_MS`), `delaysMs` записи — когда задан явно.
        // Канал `extra.retry` существовал (config.retry ?? extra.retry в
        // run-cycle), но никто его не заполнял — теперь заполнен.
        retry: {
          maxRetries: clampMaxAttempts(
            session.retryPolicy?.maxAttempts ?? provider?.retry?.maxAttempts ?? this._llmMaxRetries ?? LLM_MAX_ATTEMPTS,
          ),
          delaysMs: provider?.retry?.delaysMs ?? LLM_RETRY_DELAYS_MS,
        },
        agentRegistry: this._agentRegistry,
        // Реестр агентов как порт хранения: тулы `synth_agent_*` читают и
        // пишут те же записи, что HTTP-роуты (`createAgentRoutes`).
        agentStore: this._agentStore ?? undefined,
        // ADR-091/ADR-092: обслуживание инстанса (`synth_maintenance_*`,
        // `synth_backup_*`, `synth_restore_*`, `synth_restart_request`) —
        // каталог данных, аудит-журнал и backend хранения из точки сборки.
        maintenance: this._maintenance ?? undefined,
        // ADR-092: сессии инстанса (`synth_sessions_active`,
        // `synth_session_stop`, `synth_session_resume`) — прокладка на
        // точки сборки (тот же шов «Стоп», что у HTTP-роута).
        sessionControl: this._sessionControl ?? undefined,
        // Диагностика сессии (только чтение): порты журнала решений и
        // ожиданий подтверждения + база правил инстанса. В деградированном
        // режиме порты не передаются (fail-closed).
        diagnostics: this._diagnostics ?? undefined,
        sessionManager: this._sessionManager,
        // ADR-089: funnel создания дочерней сессии (late-bound, если подключён).
        getRequestSessionService: this._getRequestSessionService ?? undefined,
        // ADR-101/ADR-051: рантайм пайплайнов/расписаний (late-bound).
        automation: this._getAutomationRuntime?.() ?? undefined,
        projectStore: this._projectStore ?? undefined,
        // Онбординг: тул `profile_update` сохраняет ответы интервью.
        profilesStore: this._profilesStore ?? undefined,
        // Проекты/сессии: принципал хода и elevated-признак для
        // видимости (чужие проекты не показываются, ADMIN/LEAD видят всё).
        principal: toolPrincipal,
        isElevatedPrincipal: toolPrincipal.roles.some(
          (role) => role.toUpperCase() === 'ADMIN' || role.toUpperCase() === 'LEAD',
        ),
        workspacesRoot: this._workspacesRoot,
        // ADR-075/ADR-076: тулы управления проектом (workspace, репозитории).
        gitService: this._gitService,
        // ADR-076: таймауты git-тулов по классу операции (локальные
        // изменяющие / сетевые). Не заданы — дефолт тула.
        ...(this._gitLocalTimeoutMs !== undefined
          ? { gitLocalTimeoutMs: this._gitLocalTimeoutMs }
          : {}),
        ...(this._gitNetworkTimeoutMs !== undefined
          ? { gitNetworkTimeoutMs: this._gitNetworkTimeoutMs }
          : {}),
        // Общий предел вывода тулов (`tools.outputMaxLines`/
        // `tools.outputMaxBytes`) — применяется в `executeToolDef`.
        ...(this._toolOutputLimits !== undefined
          ? { toolOutputLimits: this._toolOutputLimits }
          : {}),
        workspaceManaged: this._workspaceManaged,
        getWorkspaceOutsideRootPolicy: this._getWorkspaceOutsideRootPolicy ?? undefined,
        // ADR-076 §T6: сетевые git-тулы резолвят SSH-ключ по реестру проекта.
        sshKeyStore: this._sshKeyStore ?? undefined,
        // PROP-124 §2: секреты вызова для `execute_shell` (режим
        // `ssh-агента`): ключи роли агента уходят в вызов **значением**
        // (эфемерный `ssh-agent` у точки исполнения). Политика —
        // здесь (режим инстанса, роль агента, plan-режим); тул только
        // спрашивает список ключей. В plan-режиме ключ не выдаётся.
        sshSecrets: createSshSecretsResolver({
          ...(this._sshKeyStore ? { store: this._sshKeyStore } : {}),
          getMode: () => this._getSshMode?.() ?? 'tools',
          // Роль — геттер: читается в момент вызова (ACL ключа —
          // `agentIds`, привязка к роли **исполняющего** вызов).
          agentRole: () => effectiveAgentRole,
          isPlan: () => isPlanRestricted(sessionMode, planMode, planApproved),
        }),
        // Сборка резолвера для **другой** роли: сабагент исполняет
        // вызовы от своего лица, ключ родителя ему не принадлежит
        // (`engine/tools/task/run-cycle.ts`).
        sshSecretsFor: (opts: { agentRole?: string; isPlan?: boolean }) =>
          createSshSecretsResolver({
            ...(this._sshKeyStore ? { store: this._sshKeyStore } : {}),
            getMode: () => this._getSshMode?.() ?? 'tools',
            agentRole: () => opts.agentRole,
            isPlan: () => opts.isPlan === true,
          }),
        eventBus: this._eventBus,
        // ADR-030: шина хуков — `task`/`task-resume` эмитят
        // agent_spawned/agent_completed/agent_failed в саб-агенте.
        hooks: this._hooks ?? undefined,
        contextOptimizer: this._optimizer ?? undefined,
        // ADR-119: авто-компактификация дочерней сессии саб-агента
        // (граница шага) — резюме сохраняется тем же швом, что у
        // основного цикла (usage/счётчики сессии ребёнка).
        saveSummary: createCompressionSummarySaver(this._saveAssistantMessage.bind(this)),
        // ADR-126 §5: тул `skill` получает рантайм через ToolContext.extra
        // (в ToolContext нет dataDir); саб-агенты — тот же объект.
        skillRuntime: this._skillRuntime ?? undefined,
        // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю —
        // тул `question` задаёт вопрос и ждёт ответа.
        questionService: this._questionService ?? undefined,
        // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов —
        // тул `task` с `background: true` регистрирует фонового
        // саб-агента и возвращает управление сразу.
        backgroundService: this._backgroundService ?? undefined,
        // Живой геттер: контекст собирается на **каждый** вызов
        // инструмента, поэтому тумблер `background.enabled` из
        // админки действует без рестарта (снимок — fallback).
        backgroundEnabled: this._getBackgroundEnabled
          ? this._getBackgroundEnabled()
          : this._backgroundEnabled,
        // Предохранитель по объёму промпта саб-агента (не окно модели).
        subagentMaxInputTokens: this._getSubagentMaxInputTokens?.() ?? this._subagentMaxInputTokens,
        // Лимит глубины вложенности саб-агентов (`agents.subagentDepth`).
        subagentDepth: this._subagentDepth,
        // ADR-149 (авто): бюджет автовозобновления саб-агента — тот же,
        // что у boot-recovery; без него авто-возобновление выключено.
        ...(this._getRecoveryBudget ? { getRecoveryBudget: this._getRecoveryBudget } : {}),
        // Режим doom-loop (`llm.doomLoop.mode`) — цикл саб-агента
        // останавливается в `hard` так же, как основная сессия.
        doomLoopMode: this._doomLoopMode,
        // ADR-111 §detach: реестр активных (блокирующих) прогонов —
        // `task` регистрирует в нём хэндл, `POST /sessions/:id/background`
        // переводит прогон в фон.
        activeRuns: this.activeRuns,
        // PROP-097 (блок 5b): сервис фоновых шелл-процессов —
        // тул `execute_shell` с `background: true` запускает команду
        // в фоне и возвращает управление сразу.
        processService: this._processService ?? undefined,
        // ADR-126 §5: сервис реестра скриптов проекта — тулы
        // `script_list`/`script_run` (`!`-запуск).
        scriptService: this._scriptService ?? undefined,
        // ADR-136: журнал исполнений — запись `script.run`
        // (только метаданные) из тула `script_run`.
        commandAudit: this._commandAudit ?? undefined,
        // ADR-126 §5: правила прав сессии — deny-скрипты скрываются
        // из списка (резолвер тот же, что у permission-слоя).
        // Снимок по ссылке — см. `get permissionConfig()` выше.
        // PROP-132 (Ф5): сервис интерактивных терминалов — тулы
        // `terminal_list`/`terminal_open`/`terminal_read`/
        // `terminal_write`/`terminal_close`.
        terminalService: this._terminalService ?? undefined,
        // PROP-141 (Часть D): сервис переноса сессии между проектами
        // (единый шов для `project_attach`/`project_create`).
        moveService: this._getMoveService?.() ?? undefined,
        // PROP-141 (этап 6): движок таймеров/будильников и порт
        // реестра — тулы `timer`/`alarm` (создание/правка/отмена/список).
        timerService: this._getTimerService?.() ?? undefined,
        timers: this._timerRepository ?? undefined,
        // ADR-115: привязка файла из workspace к диалогу — сервис
        // вложений, live-конфиг (ранние проверки), доставка
        // user-сообщения (очередь + автоход) и учёт ссылок на blob.
        attachmentService: this._getAttachmentService(),
        attachmentsConfig: this._attachmentsConfig ?? undefined,
        // ADR-115: единственный шов доставки медиа перед вызовом
        // провайдера — цикл саб-агента зовёт его сам (своя модель,
        // свой язык и рабочий каталог), правила доставки — здесь.
        prepareRequestMedia: ((messages, target) =>
          this._prepareRequestMedia(messages, session, target)) satisfies PrepareRequestMedia,
        // ADR-115: модальности **текущей** модели хода — тул
        // `attach_workspace_file` не доставляет заведомо отбрасываемое
        // вложение (иначе модель повторяла привязку и уходила в цикл).
        // Источник тот же, что у гидратации; `undefined` — модальности
        // неизвестны (фильтра нет).
        modelModalities: this._resolveModalities?.(
          providerName,
          provider.model || modelName || session.settings.model || '',
        ),
        // ADR-115 (outbound): коллектор медиа-частей ответа хода —
        // тул `send_attachment` кладёт часть, финализация добавляет её
        // к финальному сообщению. Не отправка сразу: при отмене/ошибке
        // хода ничего не уходит (объект остаётся в blob до GC).
        outboundAttachments: {
          add: (part: Part) => {
            outboundParts.push(part);
          },
        },
        // ADR-115: каталог моделей инстанса — тул `list_models`
        // (модальности, текущая пара, назначения aux-моделей) и
        // валидация явной пары `task({provider, model})` (TaskExtra).
        listModels: this._listModels ?? undefined,
        // ACL модели: `task` проверяет пару саб-агента (после
        // `resolveSubagentProvider` и явных `params.provider/model`) **до**
        // создания ребёнка — принципал тот же (владелец сессии), иначе остался
        // бы «пустой» ребёнок и ход, который упадёт уже в движке.
        ...(this._resolveModelAccess
          ? {
              canUseModel: (pair: ModelPairRef) =>
                this._findForbiddenModelAccess(session, message, [pair]),
            }
          : {}),
        blobRefs: this._blobRefs ?? undefined,
        // ADR-114: сервис worktree — тулы `git_worktree_*`.
        worktreeService: this._worktreeService ?? undefined,
        // Регистрация cancel-токена фонового прогона: `POST
        // /sessions/<child>/abort` останавливает фонового ребёнка
        // через общую карту токенов оркестратора (по streamId).
        registerCancelToken: (id: string, token: CancellationToken) => {
          this.registerCancelToken(id, token);
        },
        unregisterCancelToken: (id: string) => {
          this.unregisterCancelToken(id);
        },
        // ADR-126 §11: scope-гейты скиллов (система/проект/сессия).
        skillScope: this._skillScopeFor(session, projectForState),
        // ADR-069 §7: уже резолвленные проектные инструкции — в extra,
        // чтобы `task`/`task-resume` не резолвили их повторно в ребёнке.
        projectInstructions: projectInstructions?.content,
        // п.13: агент/модель вне списков проекта — тот же резолвер, что у хода и
        // HTTP-границы. `task` спрашивает `allowedAgents` до создания ребёнка
        // (дефект аудита 0.14.0: саб-агент запускался агентом, исключённым из
        // проекта, — проверка жила только на ходе родителя).
        ...(taskProjectLlm ? { projectLlmConstraints: taskProjectLlm } : {}),
        callerAgentRole: effectiveAgentRole,
        parentSessionSettings: session.settings,
        // ADR-071 §2.1: саб-агент наследует MCP-скоуп родителя.
        mcpServers: activeMcpServers,
        // Workstream A1: read-only тулы инстанса/MCP — реестр, статусы,
        // эффективный scope и сетевая политика (без секретов).
        mcpManager: this._mcpManager ?? undefined,
        getRemoteClient: this._getRemoteClient ?? undefined,
        mcpRegistry: this._mcpRegistry ?? undefined,
        vaultSecrets: this._vaultSecrets ?? undefined,
        // ADR-151: тулы `synth_secret_*` — источники обратного индекса
        // ссылок и журнал безопасности (`scope:'vault'`).
        ...(this._secretRefs ? { secretRefs: this._secretRefs } : {}),
        ...(this._securityAudit ? { securityAudit: this._securityAudit } : {}),
        // PROP-145 (фаза 5d): сужающий слой Authority — тот же шов
        // `canUseSecret`, что у HTTP-границы и кэша значений.
        secretAuthority: this._secretAuthority ?? undefined,
        // PROP-145 (шаг 4a): кэш значений vault — тулы восстанавливают
        // плейсхолдеры-ссылки в точках потребления; без кэша — только
        // прямое чтение порта (адаптер-резолвер в `tools/obfuscation`).
        secretValues: this._secretValues ?? undefined,
        getMcpNetworkPolicy: this._getMcpNetworkPolicy ?? undefined,
        instanceMeta: this._instanceMeta ?? undefined,
        resolveMcpServers: () => this.resolveMcpServers(session),
        resolveMcpServersFor: (target: Session) => this.resolveMcpServers(target),
        modelRouter: this._router ?? undefined,
        routerConfig: this._routerConfig ?? undefined,
        // Резервный резолв явной пары `task({provider, model})`: пул
        // роутера спрашивается первым, а при `null` провайдер
        // собирается напрямую из реестра (`providerLoader`). Без этого
        // при выключенном роутере любая не-родительская пара с
        // работающей моделью отвергалась как «провайдер не настроен».
        providerLoader: this._providerLoader,
        resolveModelCompatibility: this._resolveModelCompatibility ?? undefined,
        // Окно модели — резервный путь `task` собирает провайдера мимо пула:
        // без `num_ctx` локальный раннер подставил бы дефолтный контекст.
        resolveContextWindow: this._resolveContextWindow ?? undefined,
        // Инвариант 3: провайдер, собранный в обход пула, всё равно
        // идёт через `GatewayProvider` (та же пул-обвязка, без сессии).
        wrapProviderWithGateway: (provider: BaseProvider) => this.wrapProviderWithGateway(provider),
        contextConfig: this._contextConfig ?? undefined,
        // ADR-135/PROP-135: среда исполнения — саб-агент получает тот же
        // блок `[СРЕДА ИСПОЛНЕНИЯ]`, что и основная сессия.
        environmentKind: this._environmentKind,
        securityConfig: this._securityConfig,
        // IPI: словарь детекции — цикл саб-агента применяет тот же слой
        // фильтрации контента, что и основной ход.
        dictionaryStore: this._dictionaryStore,
        language: session.settings.language || 'ru',
        publish: (type: string, data: Record<string, unknown>) =>
          publishChunk(type as never, data),
        streamId,
        sessionId: session.id,
        // ID собственного tool-вызова — для вложенности вызовов
        // саб-агента под блоком `task` в родительском стриме.
        callId: tcId,
        toolRegistry: this._toolRegistry,
        // Права вызова — снимок на момент подготовки вызова: грант
        // «Разрешить в сессии» из вызова N+1 не должен попасть в
        // контекст вызова N (как в последовательном цикле).
        // PROP-127 (этап T5): значение читается из снимка по ссылке —
        // грант обновляет снимок у вызовов, идущих после него.
        get permissionConfig() { return permissionRef.config; },
        // Журнал решений по правам (`scope:'permission'`) — тот же шов,
        // что у основного цикла: тул `task` отдаёт его менеджеру
        // ожиданий саб-агента (`onDecision`) и его permission-слою
        // (`rule`, режим `all`). Не задан — журнала у ребёнка нет.
        permissionAudit: this._permissionAudit ?? undefined,
        // ADR-029/ADR-155 (аддендум B2): хранилище ожиданий подтверждения —
        // менеджер ожиданий саб-агента пишет туда durable-копию ask'а (ask
        // публикуется в сессию родителя, поэтому и запись живёт в её скоупе).
        // Без него ожидание ребёнка не переживает рестарт: резолверу начала
        // хода нечего перевзводить, и открытый вызов закрывался бы tombstone'ом.
        pendingApprovalRepository: this._pendingApprovalRepository ?? undefined,
        // ADR-155 (аддендум B2) × ADR-029: «Разрешить в сессии» для
        // восстановленного ожидания — **тот же** шов, что у основного хода
        // (`grantSessionToolAllow`: пути, shell-паттерны по `trigger`,
        // fail-closed для `execute_shell` без виновника). Саб-агент передаёт
        // сессию ребёнка — правило пишется туда (и наследуется родителем через
        // `parentId` там же, внутри шва).
        grantRestoredSessionAllow: async (input: GrantRestoredSessionAllowInput) => {
          const target = await this._sessionManager.getSession(input.sessionId);
          if (!target) throw new Error(`Session ${input.sessionId} not found`);
          await this._grantRestoredSessionAllow(target, input.record);
        },
        // ADR-070 §2.9.1: доступность внешних программ (git/rg/sh) —
        // в permission-слой саб-агента (enforce `dependency`) и его
        // `[НЕДОСТУПНЫЕ ТУЛЫ]`.
        runtimeDeps: this._runtimeDeps,
        // ADR-077: порт исполнения команд — тулы (shell/rg/git)
        // ходят в него вместо прямого `execFile`.
        // PROP-135 Ф4a: порт выбирает роутер по профилю сессии
        // (`session.settings.executorProfile`); без роутера —
        // instance-порт.
        // PROP-135 Ф4b-1: при `provider: http` роутер строит ключ
        // пула по области (`projectId`/`sessionId`) — без них пул
        // не адресуем (фоллбэк решает роутер).
        executionPort: this._executionRouter.portFor({
          // PROP-135 Ф6a: профиль вычислен по binding'у хода
          // (сессия → агент → проект → дефолт), а не сырой
          // `session.settings.executorProfile`; allowlist проверен,
          // пустое значение — роутер возьмёт профиль по умолчанию.
          profile: executionProfileResolution.profile || undefined,
          projectId: session.projectId,
          sessionId: session.id,
          // PROP-135 Ф4b-2b-2a: per-project монтирование PVC — пул
          // получает только каталог проекта (или каталог worktree,
          // если сессия к нему привязана). Рабочий каталог вне
          // `workspacesRoot` (standalone с ручным выбором) даёт
          // `undefined` → provisioner монтирует том целиком.
          workspaceSubPath: resolveWorkspaceSubPath(
            this._workspacesRoot,
            workingDir,
          ),
        }),
        // PROP-135 слайс 5a: роутер портов — тулам, которые выбирают
        // порт **по своему классу пула**, а не по профилю сессии
        // (`sandbox_exec` → класс `sandbox`). Без роутера такой тул
        // отказывает понятной ошибкой, а не уходит в inline.
        executionRouter: this._executionRouter,
        // PROP-135 Ф6a: эффективный профиль исполнения хода (exec) —
        // его показывают тулы, читающие среду исполнения сессии
        // (`get_session_info`). Пусто — профилей нет (потолки
        // отклонили всех кандидатов).
        executionProfile: executionProfileResolution.profile || undefined,
        // PROP-135 (браузерный контур): эффективный браузерный
        // профиль хода — его прокидывает тул `browser_*` в
        // `portFor({class:'browser'})`. Не задан — роутер берёт
        // `execution.remote.browserProfile` (прежнее поведение).
        executionBrowserProfile: browserProfileResolution.profile || undefined,
        // Каталог браузерных профилей — саб-агент проверяет профиль
        // по нему до создания дочерней сессии (как `task` для exec).
        ...(this._browserProfileCatalog
          ? { executionBrowserProfileCatalog: this._browserProfileCatalog }
          : {}),
        // PROP-135 Ф6a: каталог профилей — тул `task` проверяет явный
        // `executor_profile` до создания дочерней сессии (существование
        // в `execution.remote.profiles`; allowlist проекта/агента — там же).
        ...(this._executionProfileCatalog
          ? { executionProfileCatalog: this._executionProfileCatalog }
          : {}),
        // Тот же subPath, что у порта сессии: песочный пул монтируется
        // в тот же каталог проекта/worktree (класс пула в ключ входит,
        // subPath — нет).
        executionWorkspaceSubPath: resolveWorkspaceSubPath(
          this._workspacesRoot,
          workingDir,
        ),
        // ADR-075: гейт `workspace` наследуется саб-агентом —
        // его permission-слой не даёт обойти отсутствие рабочего каталога.
        workspaceReady,
        shellPolicy: this._getProtectedPaths() ?? undefined,
        protectedPaths: this._getProtectedPaths() ?? undefined,
        protectedPathsEnabled: this._getProtectedPathsEnabled(),
        // ADR-070: live-стоимость саб-агента тем же загрузчиком цен.
        modelPriceLoader: this._modelPriceLoader ?? undefined,
        // ADR-071: калиброванный chars-per-token модели — бюджет
        // промпта саб-агента оценивается тем же ratio, что у родителя.
        loadTokenRatio: (model: string | undefined) => this._loadTokenRatio(model),
        // ADR-102: aux-расход fork-summary — в аналитику дочерней сессии.
        analytics: this._analytics ?? undefined,
      },
    };
  }

  /**
   * ADR-155 (аддендум): закрыть открытые tool-вызовы в начале хода — доменный
   * резолвер → переисполнение (`recovery: 'replay'`) → tombstone.
   *
   * Место выбрано осознанно: в boot переисполнение заблокировало бы старт
   * инстанса (`web_fetch` до 30 с, `ssh_exec` до 120 с), а здесь уже есть
   * таймауты инструментов и живой сигнал хода («Стоп» прерывает и replay).
   *
   * Исполнение — **обычный путь тула**: определение из реестра, тот же
   * permission-слой (действие, отличное от `allow`, переисполнять не даёт:
   * `ask` в начале хода подтверждать некому — вызов закрывается tombstone'ом) и
   * тот же `ToolContext` (`_buildToolContext`) с контроллером отмены, привязанным
   * к сигналу хода. Переисполняются только read-only инструменты, поэтому журнал
   * исполнений команд и внешний чекер здесь не применяются (депт: события
   * вызова `tool_call.started/result` для replay не публикуются — это служебная
   * запись восстановления, а не шаг хода).
   */
  private async _repairOpenCalls(
    turn: RepairOpenCallsTurnInput & RepairTurnProvider,
  ): Promise<RepairOpenCallsResult> {
    const session = turn.session;
    // Свой контроллер на проход: `executeToolDef` и тулы видят `abortSignal`,
    // а «Стоп»/истечение хода абортят его через сигнал хода.
    const toolAbortController = new AbortController();
    const onAbort = (): void => toolAbortController.abort();
    if (turn.signal.aborted) onAbort();
    else turn.signal.addEventListener('abort', onAbort, { once: true });

    // ADR-071 §2.1: MCP-тул вне активного набора сессии недоступен и при
    // переисполнении — тот же per-session скоуп, что у цикла шага.
    const activeMcpServers = this._resolveMcpDecisions(session, turn.projectForState)
      .filter((decision) => decision.enabled)
      .map((decision) => decision.name);
    const activeMcpSet = new Set(activeMcpServers);

    /**
     * Оценка прав вызова — **тот же вход** проверки, что у вызова шага.
     *
     * Один вход на два потребителя (переисполнение `recovery: 'replay'` и
     * исполнение подтверждённого вызова): второй сборки быть не должно — иначе
     * пути расходятся в правах (`ADR-025/ADR-029`).
     */
    const evaluateCall = (
      call: RepairToolCall,
      toolDef: ToolDefinition,
    ): PermissionDecision => turn.permissionEvaluator.check({
      toolName: call.name,
      params: call.args,
      workingDir: turn.workingDir,
      ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
      capabilities: toolDef.capabilities,
      authorityContext: {
        sessionId: session.id,
        principal: turn.turnPrincipal,
        ...(turn.effectiveAgentRole ? { agentId: turn.effectiveAgentRole } : {}),
        turnId: turn.streamId,
        turnContext: turn.authorityTurn,
      },
      toolSource: toolDef.source,
      agentCapabilities: turn.agentDef?.capabilities,
      sessionMode: turn.sessionMode,
      planMode: turn.planMode,
      planApproved: turn.planApproved,
      mcpToolSettings: session.settings.mcpToolSettings,
      shellPolicy: this._getProtectedPaths() ?? undefined,
      protectedPaths: this._getProtectedPaths() ?? undefined,
      protectedPathsEnabled: this._getProtectedPathsEnabled(),
      runtimeDeps: this._runtimeDeps,
      workspaceReady: turn.workspaceReady,
    });

    /**
     * Исполнение вызова при восстановлении хода — **тот же шов**, что у
     * ребёнка (`createTurnRepairToolRunner`, ADR-155 аддендум B2).
     *
     * Внутри одна цепочка «реестр → MCP-скоуп → переоценка прав → `ToolContext`
     * хода → исполнение → фильтр контента (ADR-146)». Различия циклов передаются
     * данными (`getToolDef`/`evaluate`/`buildContext`/`filter`), а не второй
     * копией правил: копия уже расходилась бы в правах и в IPI-обёртке.
     */
    const runTool = createTurnRepairToolRunner({
      getToolDef: (name) => this._toolRegistry?.get(name),
      // ADR-071 §2.1: MCP-тул вне активного набора сессии недоступен и при
      // переисполнении — тот же per-session скоуп, что у цикла шага.
      isAvailable: (toolDef) => toolDef.source !== 'mcp'
        || (toolDef.mcpServer != null && activeMcpSet.has(toolDef.mcpServer)),
      evaluate: evaluateCall,
      buildContext: (call) => this._buildToolContext({
        session,
        message: turn.message,
        streamId: turn.streamId,
        projectForState: turn.projectForState,
        workingDir: turn.workingDir,
        ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
        ...(turn.sessionWorktree ? { sessionWorktree: turn.sessionWorktree } : {}),
        provider: turn.provider,
        providerName: turn.providerName,
        modelName: turn.modelName,
        toolPrincipal: turn.toolPrincipal,
        effectiveAgentRole: turn.effectiveAgentRole,
        activeMcpServers,
        executionProfileResolution: turn.executionProfileResolution,
        browserProfileResolution: turn.browserProfileResolution,
        workspaceReady: turn.workspaceReady,
        publishChunk: turn.publishChunk,
        // id вызова — тот же, что в истории: вложенность событий и
        // `extra.callId` у саб-агента остаются привязанными к нему.
        tcId: call.id,
        permissionRef: { config: turn.permissionConfig },
        // Коллектор исходящих частей (вложения ответа) принадлежит **ходу**,
        // которого после рестарта нет. Поэтому тулы, которым он нужен
        // (`send_attachment`), в доигрывании не участвуют вовсе — резолвер
        // подтверждения отвечает «повтори вызов» (`RESUME_UNSUPPORTED_TOOLS`),
        // а не отправляет половину. Для остальных тулов коллектор не нужен,
        // и пустой массив — точное значение, а не заглушка.
        outboundParts: [],
        sessionMode: turn.sessionMode,
        planMode: turn.planMode,
        planApproved: turn.planApproved,
        toolAbortController,
      }),
      filter: {
        // ADR-146: результат инструмента проходит **единый** слой фильтрации
        // контента — тот же, что у цикла шага. Резолвер подтверждения исполняет
        // ЛЮБОЙ тул (`execute_shell`, `web_fetch`, MCP), его вывод — недоверенный.
        promptInjection: this._securityConfig.promptInjection,
        ...(this._dictionaryStore ? { dictionaryStore: this._dictionaryStore } : {}),
        language: session.settings.language || 'ru',
        workingDir: turn.workingDir,
        ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
      },
    });

    /**
     * Разрешение вызова доигрыванием (ADR-155, аддендум B2): `question` — запись
     * вопроса, `approval` — ожидание подтверждения (вызов ждёт ответа/исполняется
     * после `approved`). Сборка — **единая фабрика**: ровно её же использует
     * прогон саб-агента, поэтому `send_attachment`, порядок «вопрос →
     * подтверждение» и поиск записи по `tool_call_id` у циклов не расходятся.
     */
    const resolveCall = createTurnRepairResolvers({
      ...(this._questionService ? { questionService: this._questionService } : {}),
      approvals: {
        listByCallId: (sessionId) => this._approvalManager.listByCallId(sessionId),
        rearmPending: (record, opts) => this._approvalManager.rearmPending(record, opts),
        removePending: (approvalId) => this._approvalManager.removeRestored(approvalId),
      },
      executeApprovedCall: (call) => runTool(call, 'approved'),
      // ADR-155 (аддендум B2): ответ «Разрешить в сессии» (`once: false`)
      // доводится до правила в сессии тем же швом, что живой путь. Иначе
      // перевзведённое ожидание исполняло инструмент, но правило не писало, и
      // следующий такой же вызов спрашивал заново.
      grantSessionAllow: (record) => this._grantRestoredSessionAllow(session, record),
    });

    try {
      return await repairOpenCallsBeforeTurn({
        sessionId: session.id,
        sessionManager: this._sessionManager,
        eventBus: this._eventBus,
        // ADR-029/ADR-025: тот же permission-слой, что у вызова шага (внутри
        // `runTool`: вход проверки один на оба пути — переисполнение и
        // исполнение подтверждённого вызова, ADR-155 B2).
        execute: (call: RepairToolCall) => runTool(call, 'replay'),
        // ADR-155 (аддендум B1/B2): доменные резолверы. `question` — запись
        // вопроса durable: ход **ждёт** ответа (ожидание перевзводится
        // `rearmPending`), а не пишет tombstone. `approval` — durable-ожидание
        // подтверждения: `approved` → исполнение ровно один раз (`executeApprovedCall`
        // = `runTool`, гейт повторно не спрашивается), `denied` → отказ с причиной,
        // не решено → ждём. Остальные имена — `null`, решает стратегия `recovery`
        // (`task` доигрывается в boot/`run-cycle`).
        resolve: resolveCall,
        abortSignal: toolAbortController.signal,
      });
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Первая **запрещённая** пара по ACL модели для владельца сессии
   * (`undefined` — доступ есть). Один шов на все точки принуждения внутри движка:
   * подготовка хода и тул `task` спрашивают его, а не каждый своё правило.
   */
  private async _findForbiddenModelAccess(
    session: Session,
    message: Message | undefined,
    pairs: readonly ModelPairRef[],
  ): Promise<ModelPairRef | undefined> {
    if (!this._resolveModelAccess) return undefined;
    const principal = this._resolveModelAccessPrincipal
      ? await this._resolveModelAccessPrincipal(session, message)
      : null;
    return findForbiddenModelPair(pairs, this._resolveModelAccess, principal);
  }

  /**
   * ADR-095 (шаг 6b-1): зависимости вынесенной подготовки запроса
   * `_processMessage`. Аргумент оставлен для совместимости вызова (подготовка
   * больше не гидратирует вложения — это делает шов `_prepareRequestMedia`).
   */
  private _processSetupDeps(repairTurn?: RepairOpenCallsTurnInput): ProcessSetupDeps {
    return {
      routeProvider: (session, message, reasoningLevel, debugCollector, overrides) =>
        this._routeProvider(session, message, reasoningLevel, debugCollector, overrides),
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        this._handleLlmFailure(sessionId, streamId, error, attempt, ctx),
      ...(this._providerAvailability ? { providerAvailability: this._providerAvailability } : {}),
      ...(this._resolveModelEnabled ? { resolveModelEnabled: this._resolveModelEnabled } : {}),
      // ACL модели: fail-closed по принципалу владельца сессии — тот же резолвер,
      // что у HTTP-приёма/WS/тула `task` (пути не должны расходиться).
      ...(this._resolveModelAccess ? { resolveModelAccess: this._resolveModelAccess } : {}),
      ...(this._resolveModelAccessPrincipal
        ? { resolveModelAccessPrincipal: this._resolveModelAccessPrincipal }
        : {}),
      // Пара агента авторитетна: половина пары резолвится по каталогу/реестру (та
      // же функция, что в `routeProvider`/`task`), а не из сессии/сообщения.
      resolveAgentPair: (pair) => resolveAgentModelPair(pair, {
        providerLoader: this._providerLoader,
        ...(this._resolveModelProviders
          ? { resolveModelProviders: this._resolveModelProviders }
          : {}),
      }),
      contextConfig: this._contextConfig,
      permissionConfig: this._permissionConfig,
      cachePolicy: this._cachePolicy,
      resolveMcpDecisions: (session, project) => this._resolveMcpDecisions(session, project),
      buildToolSelection: (args) => this._buildToolSelection(args),
      collectUnavailableTools: (
        session, sessionMode, planMode, planApproved, agentDef, mcpServers, include, workspaceReady,
      ) => this._collectUnavailableTools(
        session, sessionMode, planMode, planApproved, agentDef, mcpServers, include, workspaceReady,
      ),
      collectSkillsCatalog: (args) => this._collectSkillsCatalog(args),
      resolveProjectInstructions: (args) => this._resolveProjectInstructions(args),
      resolveSchedulerActive: (session) => this._resolveSchedulerActive(session),
      buildComposerContext: (args) => this._buildComposerContext(args),
      isBackgroundEnabled: () => this.isBackgroundEnabled(),
      collectComposerMcpServers: (decisions) => this._collectComposerMcpServers(decisions),
      interviewEligible: (session, message, toolAccess) =>
        this._interviewEligible(session, message, toolAccess),
      schedulerCurrentTurn: (session, message) => this._schedulerCurrentTurn(session, message),
      composer: this._composer,
      optimizer: this._optimizer,
      mcpManager: this._mcpManager,
      toolRegistry: this._toolRegistry,
      lazyInstructions: this._lazyInstructions,
      eventBus: this._eventBus,
      sessionManager: this._sessionManager,
      loadTokenRatio: (model) => this._loadTokenRatio(model),
      registerCancelToken: (streamId, token) => {
        this._cancellationTokens.set(streamId, token);
      },
      // ADR-107: телеметрия блоков памяти в промпте хода.
      ...(this._onMemoryContext ? { onMemoryContext: this._onMemoryContext } : {}),
      // ADR-155 (аддендум): закрытие открытых вызовов в начале хода. Ход даёт
      // контекст исполнения, шаг подготовки — выбранного провайдера: без
      // реестра тулов переисполнять нечем (шаг не подключается).
      ...(repairTurn && this._toolRegistry
        ? {
          repairOpenCalls: (turn: RepairTurnProvider) =>
            this._repairOpenCalls({ ...repairTurn, ...turn }),
        }
        : {}),
    };
  }

  /**
   * ADR-115: опции доставки медиа для конкретного запроса хода.
   *
   * Здесь собраны все входы гидратации: модальности модели и её модальности для
   * блока «не доставлено», модальность/транспортный фильтр, aux-модели
   * (`derive`/`deriveVideoAudio`), сжатие и материализация отброшенного в
   * workspace. Вызывается из **единственного шва** (`_prepareRequestMedia`) —
   * и основным циклом, и циклом саб-агента (через `prepareRequestMedia` в
   * `ToolContext.extra`). Дублировать эти правила в цикле недопустимо: иначе
   * режимы доставки разъедутся.
   */
  private _buildMediaPrepareOptions(
    session: Session | undefined,
    target: MediaPrepareTarget,
  ): PrepareRequestOptions {
    const workspaceFallback = this._attachmentsConfig?.().workspaceFallback !== false;
    const modalities = this._resolveModalities?.(target.providerName, target.modelId);
    // ADR-115: модальность не принята — сначала aux-модель семейства, и
    // только затем прежний путь (отброс + материализация). Не настроено —
    // `undefined` (derive не вызывается).
    const derive = this._buildAttachmentDerive(session, target.language);
    // ADR-115 × ADR-117: транспортные возможности провайдера (контейнеры
    // аудио/видео) — **данные** слоя совместимости, а не host-проверка.
    // Модальность в каталоге может включать `audio`/`video`, но протокол не
    // умеет конкретный контейнер (ogg у Anthropic, видео у официального
    // OpenAI) — тогда вложение идёт через aux или помечается недоставленным,
    // а не теряется молча.
    //
    // Резолв — тот же, что у провайдера хода: явное значение модели →
    // явное значение провайдера → эвристика (тип протокола/хост) → дефолт.
    const providerConfig = this._providerLoader(target.providerName);
    const compatibility = providerConfig
      ? resolveProviderCompatibility({
          type: providerConfig.type,
          name: providerConfig.name,
          url: providerConfig.baseUrl,
          model: target.modelId,
          compatibility: this._resolveModelCompatibility?.(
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
    const deriveVideoAudio = this._buildVideoAudioDerive(session, target.language);
    // ADR-115: сжатие вложения перед отправкой — только нативный путь
    // (image всегда; video — если транспорт принимает видеофайл; audio —
    // если принимает целевой контейнер). Выключено — не создаём.
    const compress = this._buildAttachmentCompress(
      session,
      resolveCompressTarget(
        compatibility ?? { nativeAudioFormats: [], supportsNativeVideo: false },
      ),
    );
    return {
      modalities,
      ...(canDeliverNative ? { canDeliverNative } : {}),
      noticeTemplate: this._attachmentsDroppedTemplate(target.language),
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
              read: (blobPath) => this._getAttachmentHydrateDeps().read(blobPath),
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

  /**
   * ADR-115: единственный шов доставки медиа перед вызовом провайдера.
   *
   * Ошибка подготовки не роняет ход: сообщения уходят без новых байтов
   * (плейсхолдеры `[image: …]` в тексте уже есть), в лог — предупреждение.
   * Повторный вызов в следующей итерации бесплатен (идемпотентность шва).
   */
  private async _prepareRequestMedia(
    messages: LLMMessage[],
    session: Session | undefined,
    target: MediaPrepareTarget,
  ): Promise<LLMMessage[]> {
    // Быстрый путь: готовить нечего — не строим зависимости шва (сервис
    // вложений, лоадер провайдера, derive/сжатие). Иначе каждый шаг любого
    // хода платил бы за это, хотя медиа в запросе нет вовсе.
    if (!hasPendingMedia(messages)) return messages;
    try {
      return await prepareRequestMessages(
        messages,
        this._getAttachmentHydrateDeps(),
        this._buildMediaPrepareOptions(session, target),
      );
    } catch (err) {
      warning(
        'ATTACHMENTS',
        `Не удалось подготовить вложения запроса: ${err instanceof Error ? err.message : String(err)}`,
      );
      return messages;
    }
  }

  /** ADR-095 (шаг 6b-1): зависимости вынесенного эпилога `_processMessage`. */
  private _processFinalizeDeps(media: {
    session: Session;
    language: string;
    workingDir: string;
    workspaceReady: boolean;
  }): ProcessFinalizeDeps {
    return {
      sessionManager: this._sessionManager,
      eventBus: this._eventBus,
      router: this._router,
      agentRegistry: this._agentRegistry,
      optimizer: this._optimizer,
      // ADR-115: fallback-эскалация отправляет текущий контекст — медиа проходит
      // тот же шов, что у цикла (правила доставки в одном месте).
      prepareRequestMedia: (messages, target) => this._prepareRequestMedia(messages, media.session, {
        providerName: target.providerName,
        modelId: target.modelId,
        language: media.language,
        workingDir: media.workspaceReady ? media.workingDir : '',
      }),
      resolveMessageModel: (chunkModel, finalModel, provider, session) =>
        this._resolveMessageModel(chunkModel, finalModel, provider, session),
      estimateUsage: (usage, promptChars, outputChars) =>
        this._estimateUsage(usage, promptChars, outputChars),
      computeMessageCost: (model, usage) => this._computeMessageCost(model, usage),
      saveAssistantMessage: this._saveAssistantMessage.bind(this),
      persistStepToolResults: (sessionId, messageId, toolResults) =>
        this._persistStepToolResults(sessionId, messageId, toolResults),
      resolveAssistantStatus: (isCancelled, metadataExtra) =>
        this._resolveAssistantStatus(isCancelled, metadataExtra),
      getAssistantSecrets: (sessionId, content) => this._getAssistantSecrets(sessionId, content),
      calibrateTokenRatio: (model, promptChars, usage, currentRatio) =>
        this._calibrateTokenRatio(model, promptChars, usage, currentRatio),
      getProvider: (providerName, session, reasoningLevel, overrides) =>
        this._getProvider(providerName, session, reasoningLevel, overrides),
      unregister: (streamId) => {
        this._cancellationTokens.delete(streamId);
      },
      recordAuxUsage: (input) => this._recordAuxUsage(input),
      // ADR-150: обфускация тела durable-записи причины остановки (ADR-036).
      obfuscate: (sessionId, message) => this.obfuscateUserMessageForHistory(sessionId, message),
      ...(this._requeueSteerMessages
        ? { requeueSteerMessages: this._requeueSteerMessages }
        : {}),
    };
  }

  /**
   * Авто-именование сессии (ранний триггер): вызывается сразу после
   * подготовки запроса (провайдер уже выбран роутером) — до `turn.started`.
   *
   * Fire-and-forget: LLM-вызов заголовка не блокирует ход. План (первое
   * сообщение / диалог / пропуск) считает `shouldAutoTitle`; приветствие
   * первого сообщения LLM не зовёт вовсе.
   */
  private _maybeAutoTitle(session: Session, provider: BaseProvider, providerName: string): void {
    const cfg = this._autoTitle;
    if (!cfg.enabled) return;
    const titleAgentDef = this._agentRegistry?.get('title');
    let titleProvider = provider;
    // Температура/размышления title-агента применяются и без своего
    // reasoningLevel. Gateway-обёртка уже есть в обоих случаях (инвариант 3).
    if (
      titleAgentDef
      && (titleAgentDef.reasoningLevel || titleAgentDef.temperature !== undefined)
      && providerName
    ) {
      const tp = this._getProvider(
        providerName, session, titleAgentDef.reasoningLevel,
        { temperature: titleAgentDef.temperature },
      );
      if (tp) titleProvider = tp;
    }
    void autoTitleSession(session, this._sessionManager, titleProvider, {
      config: cfg,
      onUsage: (usage, meta) => this._recordAuxUsage({
        sessionId: session.id,
        usage,
        ...(meta?.provider ? { provider: meta.provider } : {}),
        ...(meta?.model ? { model: meta.model } : {}),
        agent: 'title',
        source: 'title',
      }),
    })
      .then((title) => {
        if (title) {
          this._eventBus.publish(session.id, 'session.updated', {
            session_id: session.id,
            name: title,
          });
        }
      })
      .catch(() => {});
  }

  /**
   * Ручная регенерация заголовка сессии (`PATCH /api/v2/sessions/:id {title:""}`).
   *
   * Заголовок строится по диалогу (force) и **перетирает** текущий — в том
   * числе заданный пользователем. Возвращает обновлённую сессию; `null` —
   * сессии нет либо заголовок сформировать не удалось.
   */
  async regenerateTitle(sessionId: string): Promise<Session | null> {
    const session = await this._sessionManager.getSession(sessionId);
    if (!session) return null;
    const providerName = session.settings.provider ?? '';
    const titleAgentDef = this._agentRegistry?.get('title');
    const provider = this._getProvider(
      providerName, session, titleAgentDef?.reasoningLevel,
      { temperature: titleAgentDef?.temperature },
    );
    if (!provider) return null;
    const title = await autoTitleSession(session, this._sessionManager, provider, {
      config: this._autoTitle,
      force: true,
      onUsage: (usage, meta) => this._recordAuxUsage({
        sessionId: session.id,
        usage,
        ...(meta?.provider ? { provider: meta.provider } : {}),
        ...(meta?.model ? { model: meta.model } : {}),
        agent: 'title',
        source: 'title',
      }),
    });
    if (!title) return null;
    return this._sessionManager.getSession(sessionId);
  }

  /**
   * Локальный ответ команды: user сообщение — `ephemeral`, ассистент — `ephemeral`.
   *
   * `command` (ADR-126 §14) — имя/аргументы системной (builtin) команды: уходят в
   * `metadata` ассистента, чтобы UI отрисовал нейтральный system-блок, а не ответ
   * агента (бейдж/статистику). `model`/`provider` = `command` — тот же признак для
   * live-стрима. Для `/summary`-нотиса (недоступна суммаризация) передаётся
   * `{ name: 'summary' }`.
   */
  private async _finishLocalCommand(
    session: Session,
    userMessage: Message,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    output: string,
    streamId: string,
    command?: LocalCommandDescriptor,
  ): Promise<ProcessMessageResult> {
    return finishLocalCommandFn(
      session,
      userMessage,
      publishChunk,
      output,
      streamId,
      command,
      this._finishLocalCommandDeps(),
    );
  }

  /**
   * ADR-126 §5: каталог скиллов для промпта (аналог `_collectComposerMcpServers`).
   * Учитывает project-trust, binding агента, capability-aware и permission-deny
   * (`deny` скрывает). Ошибка discovery не должна ломать ход — возвращаем
   * `undefined` (блоки не добавляются).
   */
  private async _collectSkillsCatalog(args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    permissionConfig: PermissionConfig;
    project?: Project | null;
  }): Promise<ComposerSkillsCatalog | undefined> {
    if (!this._skillRuntime) return undefined;
    const { session, agentDef, effectiveAgentRole, workingDir, permissionConfig, project } = args;
    try {
      return await this._skillRuntime.buildCatalog({
        projectWorkspace: workingDir,
        agent: { id: effectiveAgentRole, groups: agentDef?.groups },
        capabilities: agentDef?.capabilities,
        permissionConfig,
        ...this._skillScopeFor(session, project ?? null),
      });
    } catch {
      return undefined;
    }
  }

  /**
   * ADR-126 §11: scope-гейты скиллов сессии (система/проект/сессия) — единый
   * объект для каталога промпта и тула `skill` (в т.ч. у саб-агентов).
   */
  private _skillScopeFor(session: Session, project: Project | null): SkillScopeOptions {
    return {
      // Проект без `skills` — гейт не задан (legacy, доступно всё).
      projectEnabled: project?.skills ? project.skills.enabled : undefined,
      defaultOn: session.settings.skillsDefaultOn,
      systemDisabled: this._skillsDisabled,
      sessionEnabled: session.settings.skills,
      sessionDisabled: session.settings.skillsDisabled,
    };
  }

  /**
   * ADR-071 §2.3: резолвит эффективную политику **встроенных** инструментов для
   * сессии. Приоритет: `session.settings.toolsPolicy` → глобальная
   * (`tools.policy`). `auto` разрешается по провайдеру запроса: локальные
   * (`ollama`) → `available`, облачные → `consistency`. Флага локальности у
   * провайдера/модели нет, поэтому признак — тип провайдера `ollama`
   * (см. ADR-071 §2.3, решение зафиксировано).
   */
  private _resolveToolsPolicy(
    session: Session,
    providerType?: string,
  ): Exclude<ToolsPolicy, 'auto'> {
    return this._resolvePolicy(session.settings.toolsPolicy ?? this._toolsPolicy, providerType);
  }

  /**
   * ADR-071 §2.3: резолвит эффективную политику **MCP**-инструментов для сессии.
   * Приоритет: `session.settings.mcpPolicy` → глобальная (`mcp.policy`).
   * Независима от `_resolveToolsPolicy`; `auto` разрешается так же — по
   * провайдеру запроса (`ollama` → `available`, иначе `consistency`).
   */
  private _resolveMcpPolicy(
    session: Session,
    providerType?: string,
  ): Exclude<ToolsPolicy, 'auto'> {
    return this._resolvePolicy(session.settings.mcpPolicy ?? this._mcpPolicy, providerType);
  }

  /** ADR-071 §2.3: общий резолв `auto` по типу провайдера для обеих политик. */
  private _resolvePolicy(
    requested: ToolsPolicy,
    providerType?: string,
  ): Exclude<ToolsPolicy, 'auto'> {
    if (requested === 'auto') {
      return providerType === 'ollama' ? 'available' : 'consistency';
    }
    return requested;
  }

  /**
   * ADR-071 §2.3: тип провайдера сессии для резолва `auto` в read-only
   * диагностике (`getPromptInfo`), где нет объекта провайдера запроса.
   */
  private _sessionProviderType(session: Session): string | undefined {
    const name = session.settings.provider;
    if (!name) return undefined;
    return this._providerLoader(name)?.type;
  }

  /**
   * ADR-071 §2.3: предикат доступности тула для режима `available` — тот же
   * `computeToolAvailability`, что использует permission-слой (ADR-070 §2.9.1).
   * В запрос попадают только тулы с `available: true`.
   */
  private _availabilityPredicate(
    session: Session,
    sessionMode: SessionMode,
    planMode: PlanMode,
    planApproved: boolean,
    agentDef: AgentDefinition | undefined,
    workspaceReady: boolean,
  ): (tool: { name: string; capabilities: readonly string[] }) => boolean {
    const opts = {
      sessionMode,
      planMode,
      planApproved,
      mcpToolSettings: session.settings.mcpToolSettings,
      agentCapabilities: agentDef?.capabilities,
      runtimeDeps: this._runtimeDeps,
      workspaceReady,
      // PROP-124 §0: режим инстанса для SSH-ключей — в слое доступности
      // (адресные ssh-тулы недоступны в режиме `agent`).
      getSshMode: () => this._getSshMode?.() ?? 'tools',
      // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`) —
      // live (runtime-настройка), поэтому геттер, а не снимок.
      getTerminalEnabled: () => this._terminalService?.isEnabled() ?? true,
    };
    return (tool) => computeToolAvailability(tool.name, tool.capabilities, opts).available;
  }

  /**
   * ADR-036: обфусцирует user-сообщение при сохранении в историю (до отправки в LLM).
   *
   * PROP-145 (закрытие долга): маскировка идёт **тем же путём**, что у input
   * guard — не только паттерн-детектом, но и по значениям секретов vault,
   * доступных сессии (`knownSecrets`). Иначе значение из vault без узнаваемого
   * префикса уезжало в историю открытым текстом.
   *
   * Носители (`ObfuscationMapStore`):
   * - значение **из vault** → ссылка в `obfuscationRefs` (`setWithRefs`), самого
   *   значения в документе сессии нет;
   * - паттерн-детект без vault-совпадения → прежняя legacy-карта
   *   `obfuscationMap` (значение, как и раньше).
   *
   * `message.metadata.secrets` (раскрытие в UI кликом) заполняется **только**
   * legacy-значениями: значения vault в историю/метаданные не пишутся.
   * Gateway выключен, порта секретов нет или секретов не найдено — сообщение
   * возвращается без изменений (обратная совместимость).
   */
  async obfuscateUserMessageForHistory(sessionId: string, message: Message): Promise<Message> {
    if (!this._gatewayConfig || !this._obfMapStore) return message;
    try {
      const map = await this._obfMapStore.get(sessionId);
      const refs = await this._obfMapStore.getRefs(sessionId);
      // PROP-145: значения доступных сессии секретов vault (маскируются даже без
      // паттерна) + ссылка на запись по значению. `resolveForSession` читает
      // только владельца и проект сессии — историю не тянем (ADR-148).
      let vaultValues: SessionSecretValues | null = null;
      if (this._secretValues) {
        const meta = await this._sessionManager.getSessionMeta(sessionId);
        if (meta) vaultValues = await this._secretValues.resolveForSession(meta);
      }
      const { text, map: newMap, refs: newRefs, found } = obfuscateSecrets(message.content, map, {
        ...(vaultValues ? { knownSecrets: vaultValues.values, refsByValue: vaultValues.refsByValue } : {}),
        refs,
      });
      if (found.length === 0) return message;
      // Одна точечная мутация метаданных (инвариант 2): карта + ссылки.
      await this._obfMapStore.setWithRefs(sessionId, newMap, newRefs);
      // ADR-036: аудит обфускации user-сообщения (секреты — только маской,
      // плейсхолдеры — без значений). Не должен ронять обфускацию.
      try {
        await this._gatewayAudit?.append({
          ts: nowISO(),
          type: 'obfuscated',
          sessionId,
          userId: message.author || undefined,
          provider: message.provider,
          model: message.model,
          secretsFound: found.map((s) => maskSecret(s)),
          placeholders: [
            ...Object.keys(newMap).filter((key) => !(key in map)),
            ...Object.keys(newRefs).filter((key) => !(key in refs)),
          ],
        });
      } catch (e) {
        warning('ORCHESTRATOR', `Ошибка аудита обфускации: ${e instanceof Error ? e.message : String(e)}`);
      }
      const metadata = { ...(message.metadata || {}) };
      const secrets: Record<string, string> = { ...(metadata.secrets as Record<string, string> | undefined) };
      for (const ph of Object.keys(newMap)) {
        // Значение vault в метаданные не попадает: у ссылки значения нет.
        if (ph in newRefs) continue;
        if (text.includes(ph)) secrets[ph] = newMap[ph]!;
      }
      if (Object.keys(secrets).length > 0) metadata.secrets = secrets;
      // ADR-115: обфускация не должна терять **части-вложения**.
      //
      // Раньше `parts` заменялся единственной текстовой частью, и картинка/файл,
      // приложенные к реплике, исчезали из истории — в ленте их было видно только
      // до материализации (из staging-состояния композера), а в сохранённом
      // сообщении оставался голый текст с маркером `[image: …]`. Порядок частей —
      // как в ADR-115: сначала текст, затем вложения.
      const mediaParts = message.parts.filter((part) => part.type !== 'text');
      return { ...message, content: text, parts: [makeTextPart(text), ...mediaParts], metadata };
    } catch (e) {
      warning('ORCHESTRATOR', `Ошибка обфускации user-сообщения: ${e instanceof Error ? e.message : String(e)}`);
      return message;
    }
  }

  /**
   * Рабочий каталог проекта (ADR-075): абсолютный путь `project.workspace`
   * (абсолютный — как есть; относительный — от `workspacesRoot`) с гарантированным
   * созданием каталога, либо `null`, если проекта/workspace нет. Отдельно от
   * `_resolveWorkingDir`, чтобы permission-слой мог отличить «workspace задан»
   * от fallback-каталога.
   */
  private async _resolveProjectWorkspace(session: Session, project?: Project | null): Promise<string | null> {
    let resolved: Project | null;
    if (project !== undefined) {
      resolved = project;
    } else {
      resolved = null;
      if (session.projectId && this._projectStore) {
        try {
          resolved = await this._projectStore.load(session.projectId);
        } catch {
          // проект не загрузился — workspace отсутствует
        }
      }
    }
    if (!resolved?.workspace) return null;
    // Абсолютный workspace — как есть (normalize); относительный —
    // резолвим относительно workspacesRoot (ADR-014).
    const dir = isAbsolute(resolved.workspace)
      ? normalize(resolved.workspace)
      : resolve(this._workspacesRoot, resolved.workspace);
    // ADR-075: каталог проектного workspace гарантированно создаётся к моменту
    // работы инструмента.
    await mkdir(dir, { recursive: true }).catch(() => {});
    return dir;
  }

  /**
   * ADR-114 §3.3: привязка сессии к worktree.
   *
   * Приоритет: собственная привязка сессии → привязка **родителя** (саб-агент
   * наследует рабочий каталог родителя). Наследование — **одноуровневое**:
   * читается ровно одна сессия родителя (`sessionStore`), без рекурсии глубже.
   *
   * Привязка **наследуется, а не копируется**: в дочерней сессии своё поле
   * `worktree` не появляется — ребёнок может получить собственную привязку
   * позже (тогда она и станет приоритетной).
   */
  private async _resolveSessionWorktree(session: Session): Promise<SessionWorktree | undefined> {
    if (session.worktree) return session.worktree;
    const parentId = session.parentId;
    if (!parentId) return undefined;
    try {
      // ADR-148: нужна только `worktree` родителя — метаданные.
      const parent = await this._sessionManager.getSessionMeta(parentId);
      return parent?.worktree;
    } catch {
      // Родитель не прочитан — привязки нет (обычный путь резолва).
      return undefined;
    }
  }

  /**
   * ADR-114 §3.1–§3.2: рабочий каталог сессии.
   *
   * Приоритет: `session.worktree.directory` (привязка к worktree) →
   * `project.workspace` (ADR-075) → `defaultWorkingDir`.
   *
   * Каталог привязки отсутствует или не является каталогом — **fail-closed**:
   * бросается {@link WorktreeDirectoryMissingError} (i18n-ключ
   * `worktree.directory_missing`). Тихий фоллбек в `project.workspace`
   * запрещён (ADR-114 §3.2): он перенёс бы правки сессии в чужое дерево.
   *
   * `project` можно передать уже загруженным (ADR-071 §2.4) — тогда повторного
   * чтения `projectStore` не происходит; `undefined` — загрузить, `null` — проекта нет.
   */
  private async _resolveWorkingDir(session: Session, project?: Project | null): Promise<string> {
    const resolved = await this._resolveSessionWorkingDir(session, project);
    return resolved.workingDir;
  }

  /**
   * ADR-114 §3: рабочий каталог сессии **и** её привязка (одним чтением).
   *
   * Вызывающий, которому нужны оба значения (сборка `ToolContext`), берёт их
   * отсюда — иначе привязка родителя читалась бы дважды за ход.
   */
  private async _resolveSessionWorkingDir(
    session: Session,
    project?: Project | null,
  ): Promise<{ workingDir: string; worktree?: SessionWorktree }> {
    const binding = await this._resolveSessionWorktree(session);
    if (binding) {
      const directory = normalize(binding.directory);
      // Каталог привязки создаёт сервис worktrees — резолв только проверяет.
      const stats = await stat(directory).catch(() => null);
      if (!stats?.isDirectory()) {
        throw new WorktreeDirectoryMissingError(directory, binding.worktreeId);
      }
      return { workingDir: directory, worktree: binding };
    }
    const projectWorkspace = await this._resolveProjectWorkspace(session, project);
    if (projectWorkspace) return { workingDir: projectWorkspace };
    const dir = this._defaultWorkingDir;
    await mkdir(dir, { recursive: true }).catch(() => {});
    return { workingDir: dir };
  }

  /**
   * ADR-070 §2.9.1: собирает недоступные сейчас тулы реестра с причиной
   * (`mode`/`role`) для chronological-сообщений `mode_change`/`agent_switch`.
   * Список tool-дефинишенов постоянен — фильтрация по режиму/роли здесь только
   * для информирования модели, а не для скрытия тулов.
   */
  private _collectUnavailableTools(
    session: Session,
    sessionMode: SessionMode,
    planMode: PlanMode,
    planApproved: boolean,
    agentDef: AgentDefinition | undefined,
    mcpServers: Iterable<string> = [],
    /**
     * ADR-071 §2.3: какие слои включать в подсказки. Слой с политикой
     * `available` в запросе уже сужен до доступных — подсказки о его
     * недоступных тулах не нужны.
     */
    include: { builtin: boolean; mcp: boolean } = { builtin: true, mcp: true },
    /**
     * ADR-075: задан ли рабочий каталог проекта. `false` — file/shell/git-тулы
     * помечаются причиной `workspace` в подсказках модели.
     */
    workspaceReady = true,
  ): UnavailableTool[] {
    if (!this._toolRegistry) return [];
    const unavailable: UnavailableTool[] = [];
    // ADR-071 §2.1: MCP-тулы вне активных серверов сессии не подсказываем —
    // глобальный реестр держит их постоянно, но скоуп сессии фильтруется.
    const activeMcp = new Set(mcpServers);
    for (const tool of this._toolRegistry.list()) {
      const source = tool.source ?? 'builtin';
      if (source === 'mcp') {
        if (!include.mcp) continue;
        if (tool.mcpServer == null || !activeMcp.has(tool.mcpServer)) continue;
      } else if (!include.builtin) {
        continue;
      }
      // ADR-071 §2.6: admin-disabled — не подсказываем (ограничение администратора,
      // а не режим/роль).
      if (this._isAdminDisabled(tool)) continue;
      const availability = computeToolAvailability(tool.name, tool.capabilities, {
        sessionMode,
        planMode,
        planApproved,
        mcpToolSettings: session.settings.mcpToolSettings,
        agentCapabilities: agentDef?.capabilities,
        runtimeDeps: this._runtimeDeps,
        workspaceReady,
        // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`).
        getSshMode: () => this._getSshMode?.() ?? 'tools',
        // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`).
        getTerminalEnabled: () => this._terminalService?.isEnabled() ?? true,
      });
      if (!availability.available && availability.reason) {
        const dep = availability.reason === 'dependency' ? TOOL_RUNTIME_DEP[tool.name] : undefined;
        unavailable.push({
          name: tool.name,
          reason: availability.reason,
          ...(dep ? { binary: RUNTIME_DEP_BINARY[dep] } : {}),
          // ADR-077: деталь недоступности (состав пула исполнителей).
          ...(availability.detail ? { detail: availability.detail } : {}),
        });
      }
    }
    return unavailable;
  }

  /** ADR-071 §2.4: загрузка проекта сессии (для проектного MCP-скоупа). */
  private async _loadProject(session: Session): Promise<Project | null> {
    if (!session.projectId || !this._projectStore) return null;
    try {
      return await this._projectStore.load(session.projectId);
    } catch {
      return null;
    }
  }

  /**
   * fs.changed: после успешного мутирующего тула публикуем событие для UI
   * (дерево Files, открытые редакторы, Git-вкладка). Read-only тулы и
   * неуспешные операции событий не дают (`resolveFsChange` → null).
   */
  private _publishFsChange(
    session: Session,
    toolName: string,
    toolResult: { isError?: boolean; metadata?: Record<string, unknown> },
    workingDir: string,
    args?: Record<string, unknown>,
  ): void {
    publishFsChange(session, toolName, toolResult, workingDir, this._eventBus, args);
  }

  /**
   * ADR-071 §2.4 + PROP-146: решения по эффективному набору MCP. Модель per-item:
   * системный мастер (`systemEnabled`) → проектный hard-gate (`project.enabled`)
   * → сессионный opt-out → снапшот/явное включение. Проектные записи реестра
   * (`scopeId` = id проекта сессии) видны только в своём проекте и не проходят
   * проектный allow-list. Системный мастер — только реестровое `enabled`
   * (`config.enabled` — сид, не гейт). Уровень по приоритету
   * `system > project`. Чистый резолвинг — I/O только загрузка проекта
   * (передаётся снаружи, чтобы не читать дважды).
   */
  private _resolveMcpDecisions(session: Session, project: Project | null): McpScopeDecision[] {
    const manager = this._mcpManager;
    if (!manager) return [];
    const config = manager.getConfig();
    const servers = Object.keys(config).map((name) => ({
      name,
      origin: manager.getServerOrigin(name),
      // PROP-146: скоуп записи реестра — им резолв отсекает проектные записи
      // чужих проектов (у runtime-серверов исполнителя/гибрида его нет).
      scopeId: manager.getServerScopeId(name),
      systemEnabled: manager.isServerSystemEnabled(name),
      // ADR-077 (шаг B2): серверы пула исполнителей — system-level runtime-записи.
      ...(manager.isExecutorServer?.(name) === true ? { executor: true } : {}),
    }));
    // ADR-077 (шаг B2): серверы исполнителя включены по умолчанию (их состав
    // задаёт оператор топологии в конфигурации исполнителя); сессионный
    // opt-out (`mcpDisabledServers`) по-прежнему работает.
    const executorNames = manager.getExecutorServerNames?.() ?? [];
    return resolveMcpScope(servers, project, {
      enabled: [...(session.settings.mcpServers ?? []), ...executorNames],
      disabled: session.settings.mcpDisabledServers,
      defaultOn: session.settings.mcpDefaultOn,
    });
  }

  /**
   * ADR-071 §2.2: статус MCP-сервера для API/промпта. Отключённый сервер —
   * `disabled`; иначе — состояние менеджера (`circuit-open`/`connected`/`error`).
   */
  private _resolveMcpServerStatus(name: string, enabled: boolean): ComposerMcpServerStatus {
    if (!enabled) return 'disabled';
    const raw = this._mcpManager?.getServerStatus(name);
    return raw === 'circuit-open' ? 'circuit-open' : raw === 'connected' ? 'connected' : 'error';
  }

  /**
   * ADR-071 §2.1: имена активных MCP-серверов сессии (эффективный скоуп).
   * Используется для наследования MCP-скоупа resumed-саб-агентом от родителя.
   */
  private async _resolveActiveMcpServers(session: Session): Promise<string[]> {
    if (!this._mcpManager) return [];
    const project = await this._loadProject(session);
    return this._resolveMcpDecisions(session, project).filter((d) => d.enabled).map((d) => d.name);
  }

  /**
   * ADR-071 §2.4: эффективный список MCP-серверов сессии (включая отключённые с
   * причиной) — единый источник для API `GET /sessions/:id/mcp` и промпта.
   */
  async resolveMcpServers(session: Session): Promise<McpServerEffective[]> {
    const manager = this._mcpManager;
    if (!manager) return [];
    const project = await this._loadProject(session);
    const decisions = this._resolveMcpDecisions(session, project);
    // ADR-071 §2.6: единый ratio для оценок токенов (калибровка модели сессии).
    const tokenRatio = await this._resolveTokenRatio(session.settings.model);
    return decisions.map((d) => {
      const status = this._resolveMcpServerStatus(d.name, d.enabled);
      const rawTools = manager.getServerTools(d.name) ?? [];
      // ADR-071 §2.6: пер-тульные chars/estTokens — по тому же JSON-определению,
      // что уходит в слой `mcp.tools` (имя с префиксом сервера + [MCP:...]).
      const toolDetails: McpToolDetail[] = rawTools.map((tool) => {
        const fullName = `${d.name}_${tool.name}`;
        const chars = JSON.stringify({
          type: 'function',
          function: {
            name: fullName,
            description: `[MCP:${d.name}] ${tool.description}`,
            parameters: tool.inputSchema,
          },
        }).length;
        const adminDisabled = this._isAdminDisabled({ name: fullName, capabilities: ['mcp'] });
        return {
          name: tool.name,
          chars,
          estTokens: estimateTokens(chars, tokenRatio),
          ratio: tokenRatio,
          ...(adminDisabled ? { adminDisabled: true } : {}),
        };
      });
      const chars = toolDetails.reduce((sum, t) => sum + t.chars, 0);
      // PROP-125: причина недоступности/деградации сервера (без секретов) —
      // чтобы `GET /sessions/:id/mcp` и промпт показывали не «просто error».
      const error = manager.getServerError?.(d.name);
      return {
        name: d.name,
        level: d.level,
        enabled: d.enabled,
        ...(d.reason ? { reason: d.reason } : {}),
        connected: status === 'connected',
        status,
        origin: d.origin,
        trust: manager.getServerTrust(d.name),
        author: manager.getServerAuthor(d.name),
        // PROP-125: источник сервера — локальный инстанс или сервер гибрида.
        source: manager.isRemoteServer?.(d.name) === true ? 'server' : 'local',
        ...(error ? { error } : {}),
        tools: rawTools.map((tool) => tool.name),
        chars,
        estTokens: estimateTokens(chars, tokenRatio),
        ratio: tokenRatio,
        toolDetails,
      };
    });
  }

  /**
   * ADR-071 §2.2: данные MCP-серверов для промпта (`mcp.servers` — stable,
   * `mcp.status` — volatile). Возвращает **все** настроенные серверы, включая
   * отключённые (с уровнем и причиной), чтобы состав был наблюдаем.
   * `undefined`, если менеджера нет или список серверов пуст (тогда блоков нет).
   */
  private _collectComposerMcpServers(decisions: McpScopeDecision[]): ComposerMcpServer[] | undefined {
    const manager = this._mcpManager;
    if (!manager) return undefined;
    if (decisions.length === 0) return undefined;

    return decisions.map((decision) => {
      const name = decision.name;
      const status = this._resolveMcpServerStatus(name, decision.enabled);

      const description = manager.getServerDescription(name);
      const instructions = manager.getServerInstructions(name);
      const tools = manager.getServerTools(name) ?? [];
      // PROP-125: причина недоступности/деградации сервера (без секретов) —
      // попадает в блок `mcp.status` промпта.
      const error = manager.getServerError?.(name);
      // Advisory: признаки prompt injection в контенте MCP (детектор в менеджере);
      // в промпт идёт только WARN-строка, сам контент не меняется.
      const serverFlags = manager.getServerContentFlags?.(name);

      return {
        name,
        level: decision.level,
        ...(description ? { description } : {}),
        ...(instructions ? { instructions } : {}),
        tools: tools.map((tool) => {
          const toolFlags = manager.getToolContentFlags?.(`${name}_${tool.name}`);
          return {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            ...(toolFlags ? { suspicious: { matches: toolFlags.matches } } : {}),
          };
        }),
        status,
        ...(decision.reason ? { disabledReason: decision.reason } : {}),
        ...(error ? { error } : {}),
        ...(serverFlags ? { suspicious: { matches: serverFlags.matches } } : {}),
      };
    });
  }

  /**
   * ADR-070 §2.8: смена режима в середине хода — добавляет durable
   * `mode_change` state-сообщение в историю и синтетическое user-сообщение с
   * обёрткой `<system-state>` в текущий LLM-диалог (для последующих итераций).
   * System prompt не пересобирается — смена режима его не меняет.
   */
  private async _appendModeChangeState(
    session: Session,
    sessionMode: SessionMode,
    planMode: PlanMode,
    planApproved: boolean,
    language: string,
    currentMessages: LLMMessage[],
    unavailableTools: UnavailableTool[] = [],
  ): Promise<void> {
    const content = buildModeChangeContent(
      sessionMode, planMode, planApproved, language, this._contextConfig, unavailableTools,
    );
    if (!content) return;
    // Идемпотентно: не дублируем mode_change, если состояние не изменилось
    // (например, plan_enter при уже активном plan-режиме).
    const last = findLastStateMessage(session.messages, 'mode_change');
    if (last && last.content === content) return;
    const stateMsg = createStateMessage('mode_change', content);
    // ADR-148 (этап 1): дозапись без чтения всей истории (она здесь не нужна).
    await this._sessionManager.appendMessage(session.id, stateMsg);
    session.messages.push(stateMsg);
    currentMessages.push({
      id: '',
      role: 'user',
      content: wrapStateContent('mode_change', content),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false,
      pinned: false,
      branchId: '',
    });
  }

  /**
   * ADR-070 §2.5: read-only диагностика состава системного промпта для API/UI.
   * Возвращает манифест (тот же обход, что и `compose`), состояние промпта
   * активного агента и `promptMeta` последнего ответа. Побочных эффектов нет:
   * `promptStates` не пишется, `captureSystemPromptParts` не вызывается.
   */
  async getPromptInfo(session: Session): Promise<PromptDiagnostics> {
    const effectiveAgentRole = this._resolveEffectiveAgentRole(session.settings.agentRole);
    const agentDef = this._resolveAgentDefinition(effectiveAgentRole);
    // ADR-071 §2.4: проект загружаем один раз — для рабочего каталога и Composer.
    const project = await this._loadProject(session);
    // ADR-114 §3.2: диагностика **не** должна падать из-за исчезнувшего
    // каталога worktree (ход — fail-closed, здесь только read-only отчёт):
    // показываем fallback-каталог, а каталог привязки — в подсказке.
    let workingDir: string;
    try {
      workingDir = await this._resolveWorkingDir(session, project);
    } catch (e) {
      if (!(e instanceof WorktreeDirectoryMissingError)) throw e;
      workingDir = this._defaultWorkingDir;
    }
    const projectRoot = await this._resolveProjectWorkspace(session, project);
    const workspaceReady = projectRoot !== null;
    const language = session.settings.language || 'ru';

    const optimizedMessages = this._optimizer
      ? this._optimizer.getMessagesForLlm(session)
      : session.messages;
    const summaryContentRaw = optimizedMessages
      .filter((m) => m.role === MessageRole.SUMMARY)
      .map((m) => m.content)
      .join('\n\n');
    // ADR-119: манифест отражает реальные слои запроса — резюме уходит из
    // системного блока в user-чекпоинт, когда хвост начинается с assistant
    // (см. `process-setup`).
    const summaryContent = resolveHistoryNormalization({
      messages: optimizedMessages,
      summaryContent: summaryContentRaw,
    }).summaryContent;

    // ADR-071 §2.1/§2.3/§2.4: тот же per-session список инструментов, что уходит в
    // запрос (`_processMessage`) — встроенные + MCP эффективного набора сессии
    // (instance defaultOn ∪ project defaultOn ∪ session enabled − opt-out);
    // в режиме `available` — только доступные (mode/role/mcpToolSettings).
    const mcpDecisions = this._resolveMcpDecisions(session, project);
    const activeMcpServers = mcpDecisions.filter((d) => d.enabled).map((d) => d.name);
    const planMode: PlanMode = session.settings.planMode ?? this._defaultPlanMode ?? 'auto';
    const sessionMode: SessionMode = session.mode ?? 'act';
    const planApproved = Boolean(session.planApproved);
    const providerType = this._sessionProviderType(session);
    const { toolsPolicy, mcpPolicy, select } = this._buildToolSelection({
      session, agentDef, effectiveAgentRole, activeMcpServers, providerType,
      sessionMode, planMode, planApproved, workspaceReady,
    });
    const toolSelection = select();
    // ADR-071 §2.6: chars-per-token модели (калибровка) для оценок токенов.
    const tokenRatio = await this._resolveTokenRatio(session.settings.model);

    // ADR-070 §2.5 + ADR-071 §2.1/§2.3 + ADR-090: манифест отражает реальные
    // слои запроса — `tools` (встроенные), `plugin.tools` (плагинные тулы) и
    // `mcp.tools` (MCP сессии); тир `tools` зависит от `tools.policy`, слои
    // `plugin.tools`/MCP всегда volatile.
    // ADR-126 §5: каталог скиллов — тем же путём, что и в запросе.
    const skillsCatalog = await this._collectSkillsCatalog({
      session,
      agentDef,
      effectiveAgentRole,
      workingDir,
      permissionConfig: await this._effectivePermission(session),
      project,
    });
    // ADR-069 Фаза 1: те же проектные инструкции, что и в запросе (манифест).
    const projectInstructions = await this._resolveProjectInstructions({
      session,
      project,
      workingDir,
      model: session.settings.model,
      language,
    });
    const schedulerActive = await this._resolveSchedulerActive(session);
    const ctx: ComposerContext = this._buildComposerContext({
      session, agentDef, effectiveAgentRole, workingDir, projectRoot, language, summaryContent,
      toolsPolicy, mcpPolicy, tokenRatio,
      // ADR-071 §2.2: блоки `mcp.servers`/`mcp.status` — все серверы эффективного набора.
      mcpServers: this._collectComposerMcpServers(mcpDecisions),
      project,
      toolSelection,
      skillsCatalog,
      instructions: projectInstructions?.instructions,
      schedulerActive,
      // Интервью-блок в диагностике — по истории сессии (нет явного хода).
      interviewEligible: this._interviewEligible(session, undefined, {
        agentDef, sessionMode, planMode, planApproved, workspaceReady,
      }),
      schedulerCurrentTurn: this._schedulerCurrentTurn(session),
      // ADR-090: в диагностике «вопрос хода» — последнее
      // пользовательское сообщение истории (явного хода нет).
      query: resolveTurnQueryFn(session),
      // Манифест отражает реальный промпт: то же правило фоновой работы.
      backgroundAvailable: this.isBackgroundEnabled(),
    });

    const manifest = await this._composer.manifest(ctx);
    const promptState = session.promptStates?.[agentKeyOf(effectiveAgentRole)] ?? null;
    const lastPromptMeta = this._lastPromptMeta(session, effectiveAgentRole);
    const history = this._buildPromptHistoryInfo(session, effectiveAgentRole, tokenRatio);
    // ADR-071 §2.6: per-tool данные встроенных инструментов для таблицы статистики.
    // Доступность считается тем же `computeToolAvailability`, что и в запросе;
    // admin-disabled помечается отдельной причиной и имеет приоритет.
    const toolsDetail: PromptToolDetail[] = (this._toolRegistry?.listBuiltin() ?? []).map((tool) => {
      const availability = computeToolAvailability(tool.name, tool.capabilities, {
        sessionMode,
        planMode,
        planApproved,
        mcpToolSettings: session.settings.mcpToolSettings,
        agentCapabilities: agentDef?.capabilities,
        runtimeDeps: this._runtimeDeps,
        workspaceReady,
        // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`).
        getSshMode: () => this._getSshMode?.() ?? 'tools',
        // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`).
        getTerminalEnabled: () => this._terminalService?.isEnabled() ?? true,
      });
      const adminDisabled = this._isAdminDisabled(tool);
      // chars = JSON.stringify LLM-определения (тот же расчёт, что слой `tools`).
      const chars = JSON.stringify(this._toolRegistry!.toLLM(tool)).length;
      const reason: PromptToolDetail['reason'] = adminDisabled
        ? 'admin_disabled'
        : availability.reason;
      return {
        name: tool.name,
        capabilities: [...tool.capabilities],
        available: !adminDisabled && availability.available,
        ...(reason ? { reason } : {}),
        source: 'built-in' as const,
        chars,
        estTokens: estimateTokens(chars, tokenRatio),
        ratio: tokenRatio,
        ...(adminDisabled ? { adminDisabled: true } : {}),
      };
    });
    return { manifest, history, promptState, lastPromptMeta, toolsDetail };
  }

  /**
   * ADR-070 §2.5: состав слоя истории (`messages`) — read-only. Зеркалит
   * реальную отправку через тот же `_sessionMessagesToLlm`, что и
   * `_processMessage`, чтобы статистика не расходилась с запросом.
   */
  private _buildPromptHistoryInfo(
    session: Session,
    agentRole?: string,
    tokenRatio: number = DEFAULT_CHARS_PER_TOKEN,
  ): PromptHistoryInfo {
    return buildPromptHistoryInfoFn(session, agentRole, tokenRatio);
  }

  /** `promptMeta` последнего assistant-сообщения активного агента. */
  private _lastPromptMeta(session: Session, agentRole?: string): PromptMeta | null {
    return lastPromptMetaFn(session, agentRole);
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

  async _processMessage(
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    attempt?: number,
  ): Promise<ProcessMessageResult> {
    const streamId = (message.metadata?.stream_id as string) || 'unknown';
    let effectiveAgentRole = this._resolveEffectiveAgentRole(
      message.agentRole || session.settings.agentRole,
    );
    const author = message.author || 'unknown';
    // ADR-106 Ф4: принципал хода — зафиксирован **при приёме ввода**
    // (постановка сообщения в очередь). При исполнении из `pendingMessages`
    // он не пересчитывается «от текущего» владельца сессии; для старых
    // сообщений без принципала — совместимый fallback (владелец сессии).
    const turnPrincipal = resolveTurnPrincipal(session, message);
    // Идентичность для тулов проектов/сессий (list_projects/get_project/
    // list_sessions): владелец сессии, роли профиля и группы принципала хода.
    // Elevated (ADMIN/LEAD) расширяет видимость; нет профиля — пустые роли
    // (fail-closed). ADR-140 Ф2: группы — снимок из принципала хода.
    const toolPrincipal = await this._resolveToolPrincipal(session, turnPrincipal);
    // ADR-071 §2.4: проект сессии — носитель project-скоупа MCP; загружаем один
    // раз: нужен рабочему каталогу, state-сообщениям, резолвингу MCP и Composer.
    let projectForState: Project | null = null;
    if (session.projectId && this._projectStore) {
      try {
        projectForState = await this._projectStore.load(session.projectId);
      } catch {
        projectForState = null;
      }
    }
    // п.13: агент вне проектного allowlist (`project.llm.allowedAgents`).
    //
    // Список могли сузить уже после создания сессии — тогда следующей ход
    // должен либо тихо уйти на дефолт проекта (если он задан и сам разрешён),
    // либо **не начаться** (`agent_forbidden`, fail-closed): иначе ограничение
    // проекта обходилось бы любой старой сессией.
    //
    // Место — здесь, а не в `process-setup`: агент определяет промпт, набор
    // тулов и лимиты шагов, поэтому подмена/отказ возможны только до сборки
    // хода. Правило — тот же резолвер, что у HTTP-границы (`resolveProjectConstraints`).
    const projectLlmConstraints = resolveProjectConstraints(projectForState);
    if (
      projectLlmConstraints
      && !isAgentAllowedInProject(projectLlmConstraints, effectiveAgentRole)
    ) {
      const requestedAgent = effectiveAgentRole;
      const fallbackAgent = projectDefaultAgentIfAllowed(projectLlmConstraints);
      if (fallbackAgent) {
        effectiveAgentRole = this._resolveEffectiveAgentRole(fallbackAgent);
        warning(
          'ORCHESTRATOR',
          `агент ${requestedAgent ?? '(default)'} не разрешён в проекте — применён дефолт проекта ${effectiveAgentRole}`,
        );
        this._eventBus.publish(session.id, 'session.policy.model_substituted', {
          session_id: session.id,
          project_id: session.projectId,
          // Вид подмены — `agent`: пара в `requested`/`applied` пустая (`null`),
          // чтобы payload читался одинаково для обоих видов
          // (`SessionPolicySubstitutedEventData`).
          kind: 'agent',
          requested: { agent: requestedAgent ?? null, provider: null, model: null },
          applied: { agent: effectiveAgentRole ?? null, provider: null, model: null },
          source: 'project',
        });
      } else {
        return this._handleLlmFailure(
          session.id,
          streamId,
          new Error(sm('router.agent_forbidden', { agent: requestedAgent ?? DEFAULT_AGENT_ID })),
          attempt,
          {
            durationMs: 0,
            model: session.settings.model,
            providerName: session.settings.provider ?? '',
            agentRole: requestedAgent,
            errorType: 'agent_forbidden',
          },
        );
      }
    }
    // ADR-106 Ф4 (шаг B2): контекст хода — **один раз на ход**. Вместе с
    // принципалом (шаг A) он несёт участников сессии и роль принципала среди
    // них: потолок сессии зависит от роли, а считается один раз на ход —
    // сообщение другого участника потолок начатого хода не меняет.
    // PROP-133 §1: проект сессии — по нему роль принципала считает единый
    // резолвер доступа (гранты по группе, режим «всем пользователям»).
    const authorityTurn: AuthorityTurnContext = createAuthorityTurnContext({
      sessionId: session.id,
      principal: turnPrincipal,
      turnId: streamId,
      ...(effectiveAgentRole ? { agentId: effectiveAgentRole } : {}),
      participants: deriveSessionParticipants(session, projectForState),
      project: projectForState,
      // ADR-140 Ф2: группы пользователя — снимок из принципала хода
      // (у старых принципалов поля нет — «групп нет», fail-closed).
      groups: turnPrincipal.groups ?? [],
    });
    // ADR-070 §2.6: старт прогона — для per-message duration_ms (полная
    // длительность у финального сообщения потока, включая tool-chain).
    const streamStartedAt = Date.now();
    // ADR-118 §4: тайминги шага (число чанков, моменты первого/последнего) —
    // в `step.finished.timings`. Счётчик заводится на каждый шаг хода.
    const debugCollector = new DebugCollector(session.settings.debugEnabled);
    // ADR-114 §3: рабочий каталог сессии и её привязка к worktree (одним
    // чтением). Привязка нужна тулам (containment от каталога worktree,
    // поиск записи реестра git), каталог — permission-слою и file/shell-тулам.
    let workingDir: string;
    let sessionWorktree: SessionWorktree | undefined;
    try {
      ({ workingDir, worktree: sessionWorktree } = await this._resolveSessionWorkingDir(session, projectForState));
    } catch (e) {
      // ADR-114 §3.2: каталог привязанного worktree исчез — ход **не стартует**
      // (тихий фоллбек в `project.workspace` запрещён), и повтор не поможет:
      // ошибка уходит через общий обработчик сбоя хода (`canRetry: false`).
      if (!(e instanceof WorktreeDirectoryMissingError)) throw e;
      return this._handleLlmFailure(session.id, streamId, e, attempt, {
        durationMs: Date.now() - streamStartedAt,
        model: session.settings.model,
        providerName: session.settings.provider,
        agentRole: effectiveAgentRole,
      });
    }
    // ADR-075: permission-гейт `workspace` — file/shell/git-тулы блокируются,
    // пока у проекта не задан рабочий каталог. `workingDir` при этом всё равно
    // резолвится (fallback default) — он нужен промпту/контексту, но путь
    // инструментов остаётся невалидным до появления workspace.
    let projectRoot = await this._resolveProjectWorkspace(session, projectForState);
    let workspaceReady = projectRoot !== null;
    // Периметр сессии (ADR-114): сессия в worktree считает «своими» и рабочий
    // каталог worktree, и корень проекта (`project.workspace`) — как в opencode
    // (`FileAccess.resolve`: internal = location.directory ИЛИ project worktree).
    let allowedRoots = resolveAllowedRoots(workingDir, projectRoot);

    // ADR-025: режим Plan/Act — runtime-состояние сессии + строгость из настроек
    const planMode: PlanMode = session.settings.planMode ?? this._defaultPlanMode ?? 'auto';
    // ADR-106 Ф4 (шаг C): режим — свойство **принципала хода**: переопределение
    // участника (`modeByPrincipal`) → базовый режим сессии. `yolo`, выставленный
    // одним участником, действует только на его ходы и не снимает подтверждения
    // у других (прежнее поведение — базовый режим сессии).
    let sessionMode: SessionMode = resolveTurnMode(session, turnPrincipal);
    let planApproved = Boolean(session.planApproved);

    // ADR-030 (Ф0 ADR-090): `message_received` — входящее сообщение в сессии.
    // Один эмит на сообщение: только первая попытка (`attempt` 1-based; ретраи
    // в `QueueProcessor` переиспользуют то же сообщение) и только `role: user`.
    // Внутренние системные сообщения хода (суммаризация/отладка) и
    // state-сообщения имеют `role: system` — «входящими» не считаются и хука
    // не эмитят. Текст сообщения не передаётся (утечка содержимого диалога).
    if (
      (!attempt || attempt <= 1)
      && message.role === MessageRole.USER
      // Восстановленное после рестарта сообщение — не новое входящее: хук не
      // эмитим (иначе плагины/интеграции сработали бы повторно).
      && message.metadata?.resumed !== true
      && this._hooks?.count('message_received')
    ) {
      const messageSource = typeof message.metadata?.source === 'string'
        ? message.metadata.source
        : undefined;
      const messageType = typeof message.metadata?.type === 'string'
        ? message.metadata.type
        : undefined;
      const kind: MessageReceivedKind = message.metadata?.scheduler === true || author === 'Scheduler'
        ? 'scheduler'
        : messageSource !== undefined
          ? 'external'
          : 'user';
      this._hooks.emitAsync('message_received', {
        sessionId: session.id,
        ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
        mode: sessionMode,
        kind,
        ...(messageSource ? { source: messageSource } : {}),
        ...(messageType ? { type: messageType } : {}),
      });
    }

    // ADR-029: permissions — сессионный override приоритетнее глобального конфига.
    // Конфиг может быть расширен «разрешить в сессии» (once:false) в процессе
    // обработки, поэтому ссылка и эвалуатор пересоздаются.
    let effectivePermissionConfig = await this._effectivePermission(session);
    let permissionEvaluator = new PermissionEvaluator(effectivePermissionConfig, {
      authorityShadow: this._authorityShadow,
      authorityGate: this._authorityGate,
    });

    const agentDef = this._resolveAgentDefinition(effectiveAgentRole);
    const agentMaxSteps = agentDef?.maxSteps;
    const maxIterations = (agentMaxSteps !== undefined && agentMaxSteps > 0)
      ? agentMaxSteps
      : DEFAULT_MAX_ITERATIONS;

    // Уровень размышлений агента: если агент не задал — берём настройку сессии
    const effectiveReasoningLevel = agentDef?.reasoningLevel ?? session.settings.reasoningLevel;

    // PROP-135 Ф6a: эффективный профиль исполнения хода — один раз на ход
    // (сессия → агент → проект → `defaultProfile`). Проект уже загружен для
    // state/промпта, агент — по эффективной роли; лишних чтений на каждый тул
    // нет. Запрещённый потолком профиль не выбирается: откат на дефолт и
    // предупреждение в журнал (fail-closed, без секретов).
    const executionProfileResolution = resolveExecutionProfile({
      sessionProfile: session.settings.executorProfile,
      agentProfile: agentDef?.executorProfile,
      agentAllowed: agentDef?.allowedProfiles,
      projectProfile: projectForState?.executor?.profile,
      projectAllowed: projectForState?.executor?.allowedProfiles,
      defaultProfile: this._executionProfileCatalog?.defaultProfile ?? '',
      knownProfiles: this._executionProfileCatalog?.profiles,
    });
    if (executionProfileResolution.warning) {
      warning('ORCHESTRATOR', executionProfileResolution.warning);
    }

    // PROP-135 (браузерный контур): эффективный браузерный профиль хода —
    // отдельный контур (сессия → агент → проект → `browserProfile` инстанса).
    // Каталог — `execution.remote.browserProfiles`; exec-имена сюда не попадают.
    const browserProfileResolution = resolveBrowserProfile({
      sessionProfile: session.settings.browserProfile,
      agentProfile: agentDef?.browserProfile,
      agentAllowed: agentDef?.allowedBrowserProfiles,
      projectProfile: projectForState?.executor?.browserProfile,
      projectAllowed: projectForState?.executor?.allowedBrowserProfiles,
      defaultProfile: this._browserProfileCatalog?.defaultProfile ?? '',
      knownProfiles: this._browserProfileCatalog?.profiles,
    });
    if (browserProfileResolution.warning) {
      warning('ORCHESTRATOR', browserProfileResolution.warning);
    }

    // ADR-070 §2.9.1/ADR-077: перечитать доступность внешних программ (git/rg/sh)
    // перед ходом. Снимок на старте устаревает: в split-режиме состав пула
    // появляется не мгновенно (раскатка поднимает control plane раньше
    // исполнителя), и ложный negative («sh отсутствует») иначе залипал бы до
    // перезапуска процесса. Перечитывание дешево: `detectRuntimeDeps` кэширует
    // результат на `RUNTIME_DEPS_CACHE_TTL_MS`.
    await refreshRuntimeDeps(this._runtimeDeps, this._executionPort);

    // --- ADR-095 (шаг 6b-1): ранние выходы (системные сообщения, `/`-команды,
    // micro-first) вынесены в `orchestrator/phases/process-early.ts`; порядок
    // проверок и side-effect'ов прежний. `null` — идём обычным путём (LLM).
    const earlyResult = await runProcessEarly({
      session, message, signal, publishChunk, debugCollector, streamId,
      effectiveAgentRole, effectiveReasoningLevel, workingDir, attempt,
      ...(allowedRoots ? { allowedRoots } : {}),
      permissionEvaluator, sessionMode, planMode, planApproved, streamStartedAt,
      // Пара агента авторитетна: с объявленной парой микро-слой не перехватывает ход.
      agentModelPairDeclared: Boolean(agentDef?.provider?.trim() || agentDef?.model?.trim()),
      authorityTurn,
    }, this._processEarlyDeps());
    if (earlyResult) {
      // Ранний ответ (микро-слой/локальная команда): провайдера хода ещё нет —
      // резолвим его из сессии для авто-имени. Гарды `shouldAutoTitle`
      // отсекают приветствие, служебные сообщения и `/`-команды.
      const earlyTitleAgentDef = this._agentRegistry?.get('title');
      const earlyProviderName = session.settings.provider ?? '';
      const earlyProvider = this._getProvider(
        earlyProviderName, session, earlyTitleAgentDef?.reasoningLevel,
        { temperature: earlyTitleAgentDef?.temperature },
      );
      if (earlyProvider) this._maybeAutoTitle(session, earlyProvider, earlyProviderName);
      return earlyResult;
    }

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
      }, this._processSetupDeps({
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
          this._estimatePromptChars(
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
      this._maybeAutoTitle(session, setup.state.provider, setup.state.providerName);
      // ADR-118 §1/§10: реплика, с которой ход начался, получает `turnId` — по
      // нему UI группирует сегменты хода, а `disabled-turns` гасит ход.
      // Обновление одно на ход (до `turn.started`), уже размеченное не трогаем.
      await this._markTurnUserMessage(session.id, message, turnId);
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
       * Начальная выборка сообщений хода. После mid-turn сжатия она
       * пересобирается (`baseLlmMessages = [...currentMessages]`): старый
       * префикс покрыт резюме и в запросе больше не нужен.
       */
      let baseLlmMessages: LLMMessage[] = setup.state.baseLlmMessages;
      let tools = setup.state.tools;

      // 6. Tool loop — stream LLM, execute tools, continue until no tool calls
      /** Индекс шага хода (ADR-118 §1: шаг = один вызов LLM = одно сообщение). */
      let toolIteration = 0;
      /**
       * ADR-041 × continuation: счётчик **шагов агента** — то, что расходует
       * лимит шагов (`AgentDefinition.maxSteps`).
       *
       * Отличается от `toolIteration` (индекс шага) ровно на продолжения
       * обрезанных ответов: продолжение — новый вызов LLM и новый `stepIndex`
       * (два сообщения с одним `stepIndex` в одном ходе сломали бы адресацию
       * шага в UI), но **не** шаг агента: серия `length` не должна съедать
       * бюджет `maxSteps` агента и превращать ход в `session.steps_limit`.
       */
      let agentSteps = 0;
      /**
       * ADR-041 × continuation: сколько assistant-ответов **подряд**
       * завершились лимитом вывода (`finish: 'length'`/`max_tokens`) без
       * вызовов инструментов. Серия ограничена `MAX_OUTPUT_LIMIT_STREAK`:
       * до предела — продолжение (`output_limit_notice`), на пределе — исход
       * `output_limit` (durable-запись причины, ADR-150).
       */
      let outputLimitStreak = 0;
      /**
       * Один принудительный повтор после переполнения контекста за ход.
       * Второй `context_length` (или неудачное сжатие) — штатная ошибка.
       */
      let overflowRecoveryAttempted = false;
      /**
       * ADR-119: сколько раз за ход уже сжали контекст ПОСРЕДИ хода (граница
       * шага). Потолок — `MAX_MID_TURN_COMPRESSIONS`; сжатие не шаг, лимит
       * шагов агента оно не расходует.
       */
      let midTurnCompressions = 0;
      const currentMessages: LLMMessage[] = [...baseLlmMessages];
      // ADR-115 (outbound): медиа-части ответа хода — их складывает тул
      // `send_attachment`, а к финальному сообщению добавляет финализация
      // (оттуда — в `stream.done.attachments`). Живёт ровно один ход.
      const outboundParts: Part[] = [];
      const doomLoopTracker: Map<string, number> = new Map();
      /**
       * Doom-loop в `hard`-режиме (`llm.doomLoop.mode`): инструмент и счётчик
       * повторов, на котором исчерпан порог. Заполняется в фазе подготовки
       * вызова, терминальный исход — после фиксации шага (парный tool-результат
       * к вызову уже записан — контракт провайдера не рвётся).
       */
      let doomHardStop: { tool: string; count: number } | undefined;
      let finalContent = '';
      let allReasoning: ReasoningBlock[] = [];
      /**
       * Мягкий гейт «утверждает действие без tool-вызовов».
       *
       * `toolErrorRemarkSent` — одноразовость engine-ремарки: она добавляется в
       * следующий запрос НЕ более одного раза за ход, иначе цикл ошибок получил
       * бы нарастающий хвост одинаковых замечаний (и сам раздувал бы контекст).
       */
      let toolErrorRemarkSent = false;
      /**
       * Ремарка о провале инструмента ждёт **следующего** запроса (ставится после
       * пачки тулов, вставляется на границе следующего шага — после инъекций
       * steer, чтобы вклинивание пользователя оставалось сразу за результатом
       * инструмента).
       */
      let pendingToolErrorRemark = false;
      /**
       * Legacy: сводка текстов промежуточных шагов. Для сообщений **хода**
       * (`step.turnId` задан) она не пишется — тексты шагов живут в сообщениях
       * своих шагов (ADR-118 §1). Основной ход её не собирает (мёртвый
       * сбор); осталась для legacy-путей (сообщения без хода).
       */
      const allIntermediateTexts: Array<{ text: string; iteration: number }> = [];
      let finalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      /**
       * ADR-102: расход **хода** — сумма расходов всех шагов (итераций) хода.
       *
       * С ADR-118 шаг = отдельный вызов LLM, поэтому `finalUsage` (последний
       * usage от провайдера) — это расход только последней итерации: в
       * финальное сообщение, счётчики сессии и аналитику попадала лишь его
       * часть, а расход промежуточных шагов терялся.
       *
       * Накопление — ровно один раз за итерацию (`iterationUsage` — последний
       * usage, присланный провайдером в этой итерации): провайдеры шлют usage
       * в разных чанках, суммировать по чанкам нельзя (двойной счёт).
       */
      let turnUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      /**
       * ADR-102: стоимость хода по **каждому шагу его моделью** (валюта → сумма)
       * и компонентная разбивка для счётчиков сессии. `turnUsage` считает
       * токены; цена шага зависит от модели этого шага (смена модели/эскалация).
       */
      const turnCostByCurrency: Record<string, number> = {};
      const turnCostBreakdown: UsageCostBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      let finalModel: string | undefined;
      /**
       * Причина завершения финального ответа (нормализованный словарь
       * `LlmFinishReason`). Нужна эпилогу, чтобы отличить «модель ничего не
       * ответила» от «ответ срезан лимитом вывода» (`max_tokens`): у
       * reasoning-моделей весь бюджет `max_tokens` может уйти в thinking, и
       * `content` приходит пустым.
       */
      let finalFinishReason: LlmFinishReason | undefined;
      // Модель последнего завершённого стрима итерации: нужна ветке отмены
      // во время тула, где `chunkModel` уже вне области видимости, а
      // `finalModel` ещё не обновлён (ADR-070 §2.6, Bug 2).
      let lastChunkModel: string | undefined;
      const allToolCalls: Array<Record<string, unknown>> = [];
      /** metadata.i18n подставленного финального фоллбека (лимит итераций / deny / пустой ответ). */
      let fallbackI18n: ReturnType<typeof i18nMeta> | undefined;
      /** Были ли deny-отказы за цикл (для осмысленного fallback пустого ответа). */
      let hadDeny = false;
      /**
       * Был ли отказ именно **ролевой** (`matchedRule: 'role.unavailable'`):
       * тул не для этого агента, а не нарушение политики. Ход **не**
       * останавливается — модель получает `tool_result` с причиной и может
       * выбрать другой инструмент. Флаг нужен только для фоллбек-текста
       * (`session.role_tool_blocked`), если содержательного ответа так и не
       * последовало.
       */
      let roleBlocked = false;
      /**
       * Защита от бесконечного повтора одинаковых deny-вызовов. Doom-loop
       * намеренно не трогает deny (каждая попытка получает объяснение), а
       * у агента может не быть лимита шагов (`DEFAULT_MAX_ITERATIONS` —
       * `Infinity`). После {@link MAX_REPEATED_DENY_COUNT} одинаковых отказов
       * подряд ход завершается фоллбек-текстом (`session.denied_blocked`).
       */
      let denyRepeatKey: string | undefined;
      let denyRepeatCount = 0;
      let denyLoopExceeded = false;
      let roleBlockedTool: string | undefined;
      let roleBlockedAgent: string | undefined;
      /** Отмена до финального сохранения (до входа в итерацию, во время тула) —
       *  завершать обработку как отмену, а не как пустой ответ. */
      let cancelledBeforeFinal = false;
      /**
       * Шаг 2б: ссылка на черновик последней **незавершённой** итерации. Если
       * итерация закончилась без toolCalls — финальное сообщение обновляет
       * черновик (без дубля); если с toolCalls (зафиксирован как tool_chain) или
       * чанков не было (`ref() === null`) — финал добавляется как раньше.
       */
      let currentDraft: StreamMessageRef | null = null;
      /**
       * ADR-118 §1: запись сообщения **шага-лимита** (шаг с вызовами
       * инструментов) — уже сохранена; финализация хода её дополняет
       * (статус/usage/metadata), а не создаёт вторую запись с тем же текстом.
       */
      let stepLimitStepRecord: StreamMessageRef | null = null;
      // ADR-118 §4: тайминги последнего шага хода — в `step.finished` финального
      // шага (эпилог `process-finalize`).
      let lastStepTiming: StreamTiming | undefined;
      // ADR-118 §1: идентификатор сообщения последнего шага хода.
      let lastStepMessageId: string | undefined;
      /** ADR-102: начало последнего вызова LLM (для ветки отмены). */
      let lastStepStartedAt: number | undefined;
      /** ADR-102: длительность последнего вызова LLM (для `step_duration_ms`). */
      let lastStepDurationMs: number | undefined;

      // ADR-118 §4: live-статистика расхода удалена вместе с `stream.usage` —
      // расход шага публикуется в `step.finished` (usage/модель/стоимость).

      // Стартовая оценка input сразу после сборки сообщений — чтобы панель
      // статистики не пустовала до первого чанка провайдера.
      // ADR-071 §2.6: размер промпта считаем один раз при старте и на входе
      // каждой итерации; переиспользуем в live-оценке и путях отмены.
      let lastIterationPromptChars = this._estimatePromptChars(
        currentMessages, finalSystemPrompt, tools as Record<string, unknown>[] | undefined,
      );

      // ADR-115: id модели хода для шва доставки медиа (`_prepareRequestMedia`) —
      // тот же приоритет, что у провайдера хода: модель провайдера → имя модели
      // маршрута → настройка сессии.
      const stepModelId = provider.model || modelName || session.settings.model || '';
      // Предупреждение о заполненности контекстного окна (fire-and-forget, не блокирует вызов)
      this._publishContextLimitWarning(session.id, modelName, messagesForLlm);

      // Условие цикла: обычные шаги до лимита агента + ОДИН дополнительный
      // шаг-лимит (механика opencode). `DEFAULT_MAX_ITERATIONS` — Infinity,
      // лимит наступает только при явном `maxSteps` агента.
      let stepLimitStepDone = false;
      /**
       * Шаг-лимит действительно исполнялся (в запросе был синтетический
       * assistant-префилл). Эпилог по этому флагу подставляет отчёт
       * `session.steps_limit` и помечает `step_limit_reached` — иначе пустой
       * ответ отдавался бы как «лимит итераций» без связи с реальным шагом.
       */
      let stepLimitExecuted = false;
      /**
       * ADR-157: исчерпанный на границе шага бюджет (soft/hard). Ход НЕ рвётся —
       * модель получает уведомление «заверши работу», а после финала пишутся
       * durable-причина `budget_exhausted` и `status.queueStopped`. Заполняется
       * один раз за ход (повторные уведомления копились бы в контексте).
       */
      let budgetStop: BudgetStepVerdict | null = null;
      while (agentSteps < maxIterations || !stepLimitStepDone) {
        // Отмена до входа в итерацию (уже абортированный signal, «Стоп» на
        // стартовом stream.usage) — обрабатываем общей веткой отмены ниже.
        // Иначе пустой ход превращался бы в «ответ модели пуст» (error).
        // Дополнительно — персистентный флаг сессии (`isCancelRequested`):
        // останавливает многоитерационный Tool Use, когда живой cancelToken
        // недоступен (backoff/гонка); сбрасывает флаг процессор очереди.
        if (
          cancelToken.cancelled
          || (this._isCancelRequested ? await this._isCancelRequested(session.id) : false)
        ) {
          // Этап 1 roadmap 0.13 (блок 3): отмена хода снимает открытые
          // вопросы сессии — иначе вопрос остался бы ждать ответа.
          if (this._questionService) {
            void this._questionService.cancelSession(session.id, 'aborted').catch(() => {
              // Снятие вопросов не должно ронять отмену хода.
            });
          }
          cancelledBeforeFinal = true;
          break;
        }

        // ADR-104 (этап 2): прерывание, запрошенное ВО ВРЕМЯ шага (инструмент
        // выполнялся / ждали подтверждения прав) — применяем на ближайшей
        // границе: публикуем `stream.interrupted` и продолжаем ТОТ ЖЕ ход.
        // Генерацию прерывать нечего (её уже нет) — сообщение вплетается
        // инъекцией ниже, как при `steer`.
        if (cancelToken.interrupted) {
          cancelToken.interrupted = false;
          // ADR-118 §4: отдельного события прерывания больше нет — шаг, который
          // шёл, уже закрыт (`step.finished` со статусом `cancelled`), а
          // вмешательство пользователя приходит как `message.delivered`.
          // Граница шага: генерации в этот момент не было.
        }

        // ADR-119: авто-компактизация ПОСРЕДИ хода — на границе шага, между
        // вызовами инструментов. Иначе длинный ход (десятки шагов) съедает
        // контекстное окно целиком и следующий шаг упирается в overflow.
        //
        // Условия: не первый шаг хода (на старте контекст ещё не разросся),
        // не финальный шаг (шаг-лимит — шаг отчёта, сжимать перед ним
        // незачем). Сжатие не шаг: `toolIteration` не растёт.
        const isFinalStep = Number.isFinite(maxIterations) && agentSteps + 1 >= maxIterations;
        if (toolIteration > 0 && !isFinalStep && midTurnCompressions < MAX_MID_TURN_COMPRESSIONS) {
          const rebuilt = await this._tryMidTurnCompression({
            session,
            cancelToken,
            author,
            effectiveAgentRole,
            providerName,
            model: provider.model || modelName || session.settings.model || '',
            attempts: midTurnCompressions,
          });
          if (rebuilt) {
            currentMessages.length = 0;
            currentMessages.push(...rebuilt);
            baseLlmMessages = [...currentMessages];
            lastIterationPromptChars = this._estimatePromptChars(
              currentMessages,
              finalSystemPrompt,
              tools as Record<string, unknown>[] | undefined,
            );
            midTurnCompressions += 1;
            info(
              'CONTEXT',
              `Mid-turn compression applied: ${rebuilt.length} messages in request, session ${session.id}`,
            );
          }
          // Отмена во время сжатия — ход закрывается как отменённый. Проверка
          // ВНЕ `if (rebuilt)`: сжатие могло вернуть `null` (отмена внутри
          // сжатия) — иначе ход пошёл бы дальше с отменённым токеном.
          if (cancelToken.cancelled) {
            cancelledBeforeFinal = true;
            break;
          }
        }

        // ADR-104: вычитка очереди инъекций — на границе шага (здесь же, где
        // проверяется отмена). Инъекция НИКОГДА не попадает внутрь шага:
        // результаты инструментов предыдущей итерации уже в `currentMessages`,
        // поэтому пары toolUse/toolResult не рвутся.
        await this._applySteerInjections(
          session, currentMessages, publishChunk, effectiveAgentRole, author, streamId, turnId,
        );
        // ADR-157: бюджет проверяется на границе шага — рядом с `stepLimitStep` и
        // ДО сборки запроса. Ход не прерывается: превышение (soft **и** hard —
        // ход уже стартовал) превращается в уведомление модели «бюджет исчерпан,
        // заверши работу», чтобы она не тратила остаток впустую. Терминальная
        // запись (`budget_exhausted`) и `queueStopped` — после финала.
        if (!budgetStop && this._budgets) {
          try {
            const verdict = await this._budgets.checkStep({ sessionId: session.id });
            if (verdict) {
              budgetStop = verdict;
              currentMessages.push({
                id: '',
                role: 'user',
                content: verdict.notice,
                usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                disabled: false,
                pinned: false,
                branchId: '',
              });
              warning(
                'ORCHESTRATOR',
                `Бюджет исчерпан (${verdict.scope}, ${verdict.period}): `
                  + `${verdict.used} >= ${verdict.limit}${verdict.currency ? ` ${verdict.currency}` : ''} — `
                  + `ход доигрывается, следующий не стартует (${session.id})`,
              );
            }
          } catch (err) {
            // Проверка бюджета не должна ронять ход: ошибка чтения правил —
            // «лимита не знаем» на этом шаге (следующий шаг попробует снова).
            warning(
              'ORCHESTRATOR',
              `Проверка бюджета не удалась: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        // Мягкий гейт «утверждает действие без tool-вызовов»: в пачке
        // инструментов прошлого шага был результат с `isError` — добавляем
        // **одноразовую** engine-ремарку к этому запросу (после инъекций steer,
        // чтобы вклинивание пользователя осталось сразу за tool-результатом).
        // В историю не пишется: ремарка нужна только этому ходу и не копится.
        if (pendingToolErrorRemark) {
          pendingToolErrorRemark = false;
          toolErrorRemarkSent = true;
          currentMessages.push({
            id: '',
            role: 'user',
            content: sm('turn.tool_error_remark'),
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            disabled: false,
            pinned: false,
            branchId: '',
          });
        }
        // Лимит шагов агента исчерпан — этот шаг финальный (механика opencode):
        // инструменты остаются в запросе (кэшированный префикс провайдера),
        // вызов запрещается `toolChoice: 'none'`, инструкция «только текст»
        // вставляется assistant-сообщением в запрос (не в историю).
        const stepLimitStep = Number.isFinite(maxIterations) && agentSteps + 1 >= maxIterations;
        if (stepLimitStep) {
          stepLimitStepDone = true;
          stepLimitExecuted = true;
        }
        // ADR-115: **единственный шов** доставки медиа — прямо перед вызовом
        // провайдера, после всех перестроек контекста этого шага (steering,
        // mid-turn compression, recovery после overflow, медиа тулов). Сообщения
        // с `mediaRefs` (инъекция, пересобранный контекст, история) получают
        // байты; уже подготовленные не трогаются — префикс запроса остаётся
        // стабильным для кэша провайдера и повторных шагов.
        {
          const prepared = await this._prepareRequestMedia([...currentMessages], session, {
            providerName,
            modelId: stepModelId,
            language,
            // Материализация отброшенного — только при готовом workspace:
            // адрес файла модели даём лишь тогда, когда его можно создать.
            workingDir: workspaceReady ? workingDir : '',
          });
          if (prepared !== currentMessages) {
            currentMessages.length = 0;
            currentMessages.push(...prepared);
          }
        }
        const stepMessages: LLMMessage[] = stepLimitStep
          ? [
            ...currentMessages,
            maxStepsAssistantMessage(buildMaxStepsPrompt(this._contextConfig ?? undefined, language, maxIterations)),
          ]
          : currentMessages;

        let accumulatedContent = '';
        let accumulatedReasoning = '';
        // Anthropic: подпись thinking-блока и opaque `redacted_thinking` этой
        // итерации. Подпись валидна ровно для своего текста, поэтому копится
        // вместе с `accumulatedReasoning` и персистится тем же сообщением.
        let accumulatedReasoningSignature: string | undefined;
        let accumulatedReasoningRedacted: string[] | undefined;
        /** Anthropic: блоки reasoning этой итерации (каждый со своей подписью). */
        let iterationReasoningBlocks: LLMReasoningBlock[] | undefined;
        let toolCalls: Record<string, unknown>[] | undefined = [];
        let chunkModel: string | undefined;
        // ADR-118 §4: последний опубликованный текст рассуждений шага —
        // чтобы не публиковать `part.updated` на каждый кумулятивный чанк.
        let publishedReasoning: string | undefined;
        // ADR-070: usage текущей итерации (running total от провайдера) для live.
        let iterationUsage: TokenUsage | undefined;
        /**
         * ADR-041 × continuation: причина завершения **этого** шага.
         *
         * `finalFinishReason` живёт весь ход (его читает эпилог), поэтому
         * решение «продолжать или финализировать» берёт собственную причину
         * шага: иначе шаг без `finish_reason` унаследовал бы `length` прошлого
         * шага и ход «продолжался» бы по чужой причине.
         */
        let stepFinishReason: LlmFinishReason | undefined;

        // Размер промпта этой итерации (символы) — считаем один раз и
        // переиспользуем для best-effort оценки input, пока нет точных токенов.
        // Для первой итерации берём стартовое значение (сообщения не менялись).
        const iterationPromptChars = toolIteration === 0
          ? lastIterationPromptChars
          : this._estimatePromptChars(
            stepMessages, finalSystemPrompt, tools as Record<string, unknown>[] | undefined,
          );
        lastIterationPromptChars = iterationPromptChars;

        // ADR-118 §1: шаг = один вызов LLM = одно assistant-сообщение.
        // Идентификатор сообщения шага известен ДО первого чанка — по нему
        // публикуются `step.started`, `part.delta` и `part.updated`.
        const stepIndex = toolIteration;
        const stepMessageId = generateId();
        // Тайминги шага (число чанков, моменты первого/последнего) — в
        // `step.finished.timings` (ADR-118 §4).
        const stepTiming = new StreamTiming(streamStartedAt);
        lastStepTiming = stepTiming;
        lastStepMessageId = stepMessageId;
        // ADR-102: начало вызова LLM — для `metadata.step_duration_ms`
        // (длительность **своего** шага; `duration_ms` остаётся длительностью хода).
        const stepStartedAt = Date.now();
        lastStepStartedAt = stepStartedAt;
        // Шаг 2б: черновик частичного стрима этой итерации. Запись создаётся
        // при первом непустом контенте/рассуждении и далее обновляется с
        // троттлингом — стрим не блокируется.
        const draft = new StreamMessageDraft({
          sessionManager: this._sessionManager,
          sessionId: session.id,
          id: stepMessageId,
          base: {
            role: MessageRole.ASSISTANT,
            origin: 'local',
            disabled: false,
            pinned: false,
            hidden: false,
            provider: providerName,
            agentRole: effectiveAgentRole,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            model: this._resolveMessageModel(undefined, finalModel, provider, session),
            // ADR-118 §1/§5: сообщение шага несёт ход и индекс шага; статус
            // `streaming` меняется на терминальный в финале шага.
            turnId,
            stepIndex,
            status: 'streaming',
            metadata: { stream_id: streamId },
          },
          intervalMs: this._streamPersistIntervalMs,
        });
        publishStepStarted(publishChunk, { turnId, stepIndex, messageId: stepMessageId });
        // ADR-118 §5: серверный снимок живого шага. По нему открытая посреди
        // хода сессия рисует содержимое до текущего момента, не дожидаясь
        // следующего чанка (`current_stream.live` в DTO).
        setLiveStreamSnapshot(session.id, {
          streamId,
          turnId,
          messageId: stepMessageId,
          stepIndex,
          content: '',
          parts: [],
          updatedAt: nowISO(),
        });

        // ADR-117: effort считается на каждый LLM-вызов из **актуальных**
        // настроек: `agent.effort` → `session.settings.effort` → тир уровня
        // размышлений (`agent.reasoningLevel` → `session.settings.reasoningLevel`).
        // Смена настройки между шагами/ходами подхватывается без пересоздания
        // провайдера (effort едет в опциях).
        const llmEffort = agentDef?.effort
          ?? session.settings.effort
          ?? effortForReasoningLevel(
            agentDef?.reasoningLevel ?? session.settings.reasoningLevel,
          );

        try {
          // Политика `enforce`: не отправляем LLM-вызов, если оценка промпта не
          // влезает в окно модели за вычетом резерва на вывод. `warn`/`off` не
          // блокируют, «примерное» окно (справочник/фоллбэк) — тоже: блокировка
          // возможна только по окну ИЗ КАТАЛОГА (`assertContextFits`). Ошибка уходит
          // общим путём (`_handleLlmFailure` → `error_type: 'context_length'`,
          // ключ `router.context_length_exceeded`).
          const windowPolicy = this._contextWindowPolicy?.() ?? 'warn';
          if (windowPolicy !== 'off') {
            const windowInfo = resolveContextWindowInfo(this._optimizer, modelName);
            const windowTokens = windowInfo.windowTokens;
            const estimatedTokens = estimateTokens(iterationPromptChars, loadedTokenRatio);
            // Резерв на вывод — адаптивный: лимит ужимается до свободного места
            // в окне (паритет с лимитом, который реально уходит провайдеру).
            // `requireReasoning` обязателен: reasoning-пол входит в фактический
            // `max_tokens` запроса, и `allowLimit` без него завышается.
            // `measured` здесь нет: точный usage прошлого вызова — забота
            // провайдера, а предохранитель работает по оценке текущего промпта.
            const reserveTokens = this._resolveContextFitReserve({
              session,
              providerName,
              modelName,
              windowTokens,
              estimatedTokens,
            });
            const decision = assertContextFits({
              policy: windowPolicy,
              estimatedTokens,
              windowTokens,
              reserveTokens,
              windowSource: windowInfo.windowSource,
              ...(modelName ? { model: modelName } : {}),
            });
            // Решение пользователя `allowOverContext`: ход идёт вопреки
            // превышению (он принял риск осознанно), авторетраи у такого хода
            // отключены (`QueueProcessor` + `retry_suppressed` в §записи).
            if (!decision.ok && turnContextOverride) {
              warning(
                'ORCHESTRATOR',
                `Контекстное окно превышено, но продолжение разрешено пользователем `
                  + `(context_override): оценка ${decision.details.estimatedTokens} > лимит ${decision.details.allowLimit} `
                  + `(окно ${decision.details.windowTokens})`,
              );
            }
            if (!decision.ok && !turnContextOverride) {
              const details = decision.details;
              warning(
                'ORCHESTRATOR',
                `Контекстное окно превышено (policy=enforce, окно из каталога): оценка ${details.estimatedTokens} > лимит ${details.allowLimit} `
                  + `(окно ${details.windowTokens}, резерв ${reserveTokens}, превышение ${details.overBy}) — LLM-вызов не отправлен`,
              );
              throw new ContextLengthExceededError();
            }
          }
          for await (const chunk of provider.chatAsync(
            stepMessages,
            finalSystemPrompt,
            tools as Record<string, unknown>[] | undefined,
            debugCollector,
            cancelToken,
            buildChatOptions(llmEffort, stepLimitStep ? 'none' : undefined),
          )) {
            if (cancelToken.cancelled) break;
            // ADR-104 (этап 2): прерывание генерации (`interrupt`) — стрим
            // обрывается, ход НЕ завершается: выходим из цикла чанков,
            // частичный текст сохраняется, сообщение вплетается на границе.
            if (cancelToken.interrupted) break;

            // U+0000 в ответе модели/стрима ломает запись в PostgreSQL
            // (`text`/`jsonb`), поэтому чистим чанк до накопления и публикации.
            if (typeof chunk.content === 'string') chunk.content = stripNullBytes(chunk.content);
            if (typeof chunk.reasoning === 'string') chunk.reasoning = stripNullBytes(chunk.reasoning);
            if (chunk.toolCalls) chunk.toolCalls = stripNullBytesDeep(chunk.toolCalls);

            if (chunk.isFinal) {
              accumulatedContent = chunk.content || accumulatedContent;
            } else {
              accumulatedContent += chunk.content;
            }
            if (chunk.reasoning) accumulatedReasoning = chunk.reasoning;
            if (chunk.reasoningSignature !== undefined) {
              accumulatedReasoningSignature = chunk.reasoningSignature;
            }
            if (chunk.reasoningRedacted?.length) {
              accumulatedReasoningRedacted = chunk.reasoningRedacted;
            }
            if (chunk.reasoningBlocks?.length) {
              iterationReasoningBlocks = chunk.reasoningBlocks;
            }
            if (chunk.usage) {
              finalUsage = chunk.usage;
              iterationUsage = chunk.usage;
            }
            if (chunk.model) chunkModel = chunk.model;
            // Причина завершения (финальный чанк): `max_tokens` — ответ срезан
            // лимитом вывода, даже если текст пуст.
            if (chunk.finishReason) {
              finalFinishReason = chunk.finishReason;
              stepFinishReason = chunk.finishReason;
            }

            // Шаг 2б: частичный стрим в историю (не блокирует цикл чанков).
            draft.push(accumulatedContent, accumulatedReasoning, chunkModel, {
              signature: accumulatedReasoningSignature,
              redacted: accumulatedReasoningRedacted,
            });

            // ADR-118 §4: live-статистика расхода удалена вместе с
            // `stream.usage` — расход шага публикуется в `step.finished`
            // (usage/модель/стоимость шага).

            if (chunk.toolCalls && chunk.toolCalls.length > 0) {
              toolCalls = chunk.toolCalls;
            }

            // ADR-118 §1/§4: текст шага — дельтами (`part.delta`) с
            // детерминированным `partId` (`msg:text:N`); полный текст шага не
            // публикуется (его несёт финальное сообщение).
            stepTiming.next();
            if (!chunk.isFinal && chunk.content) {
              publishPartDelta(publishChunk, {
                messageId: stepMessageId,
                partId: textPartId(0),
                field: 'text',
                delta: chunk.content,
              });
            }
            // Рассуждения — целой частью (`part.updated`): провайдер шлёт их
            // кумулятивно, дельта здесь бессмысленна.
            if (chunk.reasoning && chunk.reasoning !== publishedReasoning) {
              publishedReasoning = chunk.reasoning;
              publishPartUpdated(publishChunk, {
                messageId: stepMessageId,
                partId: reasoningPartId(0),
                part: { id: reasoningPartId(0), type: 'reasoning', data: chunk.reasoning },
              });
            }

            // ADR-118 §5: обновляем серверный снимок шага (in-memory). Снимок
            // читает `GET /sessions/:id` — открытие сессии не зависит от того,
            // успел ли клиент получить дельты.
            setLiveStreamSnapshot(session.id, {
              streamId,
              turnId,
              messageId: stepMessageId,
              stepIndex,
              content: accumulatedContent,
              ...(accumulatedReasoning ? { reasoning: accumulatedReasoning } : {}),
              parts: liveStepParts(accumulatedContent, accumulatedReasoning, toolCalls),
              updatedAt: nowISO(),
            });
          }
        } catch (e) {
          const rawErrorText = e instanceof Error ? e.message : String(e);
          // Переполнение контекста: один принудительный повтор после сжатия.
          // System prompt не пересобираем — чекпоинт и хвост идут в `stepMessages`.
          const isOverflow = e instanceof ContextLengthExceededError
            || classifyLlmError(rawErrorText) === 'context_length';
          if (isOverflow && !overflowRecoveryAttempted) {
            overflowRecoveryAttempted = true;
            // Частичный текст уже записан — порядок не восстановить безопасно.
            if (draft.ref() === null) {
              const recovered = await this._tryOverflowRecovery({
                session,
                author,
                effectiveAgentRole,
                providerName,
                model: provider.model || modelName || session.settings.model || '',
                currentMessages,
                baseLlmMessages,
              });
              if (recovered) {
                await draft.dispose();
                // ADR-118 §4: на каждый `step.started` — `step.finished`.
                // Неудавшийся шаг закрываем ошибкой, повтор идёт с новым
                // индексом (без двух шагов с одинаковым `stepIndex`).
                publishStepFinished(publishChunk, {
                  turnId,
                  stepIndex,
                  messageId: stepMessageId,
                  status: 'error',
                  ...(iterationUsage ? { usage: iterationUsage } : {}),
                  provider: providerName,
                  ...(chunkModel ? { model: chunkModel } : {}),
                  ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
                });
                toolIteration += 1;
                // Повтор после сжатия — шаг агента (прежнее поведение: лимит
                // шагов такой повтор расходует).
                agentSteps += 1;
                // Следующая итерация должна оценивать уже сжатый промпт.
                lastIterationPromptChars = this._estimatePromptChars(
                  currentMessages,
                  finalSystemPrompt,
                  tools as Record<string, unknown>[] | undefined,
                );
                warning('ORCHESTRATOR', 'Контекст сжатия применён после context_length — повтор шага');
                continue;
              }
            }
          }

          const errMsg = String(e);
          warning('ORCHESTRATOR', `LLM stream error: ${errMsg}`);

          // Шаг 2б: частичный текст сохраняется с interrupted/status='error',
          // таймер останавливается; семантика handleLlmFailure не меняется.
          await draft.abort(errMsg, 'error');

          // ADR-118 §4: шаг закрыт ошибкой, ход — тоже.
          publishStepFinished(publishChunk, {
            turnId,
            stepIndex,
            messageId: stepMessageId,
            status: 'error',
            // ADR-118 §2: `ord` сохранённой записи шага — место в истории
            // известно клиенту сразу (`abort` дополняет ссылку номером).
            ...(draft.ref()?.ord != null ? { ord: draft.ref()!.ord } : {}),
            ...(iterationUsage ? { usage: iterationUsage } : {}),
            provider: providerName,
            ...(chunkModel ? { model: chunkModel } : {}),
            ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
          });
          publishTurnFinished(publishChunk, { turnId, status: 'error' });
          turnStarted = false;

          this._cancellationTokens.delete(streamId);
          return this._handleLlmFailure(session.id, streamId, e, attempt, {
            durationMs: Date.now() - streamStartedAt,
            // ADR-102: расход неудавшегося вызова оценивается в обработчике и
            // пишется как aux `llm-error`; счётчики получают предыдущие шаги
            // (`turnUsage`) + этот вызов.
            usage: iterationUsage,
            turnUsage,
            model: this._resolveMessageModel(chunkModel, finalModel, provider, session),
            providerName,
            agentRole: effectiveAgentRole,
            content: accumulatedContent,
            promptChars: iterationPromptChars,
          });
        }

        // Стрим итерации завершён — фиксируем модель до возможной отмены
        // (в т.ч. во время исполнения тулов ниже).
        lastChunkModel = chunkModel;
        // ADR-102: длительность **своего** вызова (без инструментов/QA/эскалации).
        lastStepDurationMs = Math.max(0, Date.now() - stepStartedAt);
        // ADR-102: `finalUsage` — расход **текущей** итерации. Если провайдер
        // не прислал usage, не оставляем значение прошлого шага (иначе
        // сообщение шага получило бы чужой расход).
        finalUsage = iterationUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

        if (cancelToken.cancelled) {
          // Bug 2: модель для cost — провайдеры отдают `model` только в финале,
          // поэтому fallback на provider.model/session.settings.model.
          const cancelModel = this._resolveMessageModel(chunkModel, finalModel, provider, session);

          // Завершённые итерации и их tool-результаты уже записаны пошагово
          // (шаг 2а) — повторная персистенция tool-chain не нужна.

          // ADR-118 §1: в сообщении отмены — только текст **текущей**
          // итерации. Тексты завершённых шагов уже сохранены их сообщениями
          // (шаг = сообщение), поэтому склейка всех итераций дублировала бы
          // их в ленте (текст шага + текст финала).
          const partialContent = accumulatedContent;

          // Bug 3/4: usage/duration/cost в событии отмены; при пустом usage —
          // best-effort оценка (metadata.usage_estimated) из размера промпта и
          // накопленного текста.
          //
          // ADR-102/ADR-118: два расхода — расход **шага** (`step.finished` и
          // сообщение отмены: метрики Prometheus считают по шагам, сумма их
          // равна расходу хода) и расход **хода** (счётчики сессии и
          // аналитика: сумма завершённых шагов + этот шаг). Расход текущей
          // итерации в `turnUsage` ещё не накоплен (накопление — после
          // стрима), поэтому шаг оценивается отдельно, а ход — как
          // `turnUsage + cancelStepUsage` (без потерь и без двойного счёта).
          const cancelDurationMs = Date.now() - streamStartedAt;
          const cancelStepUsage = this._estimateUsage(
            iterationUsage,
            iterationPromptChars,
            partialContent.length,
          );
          const cancelTurnUsage = addTokenUsage(turnUsage, cancelStepUsage.usage);
          const cancelCost = this._computeMessageCost(cancelModel, cancelStepUsage.usage);
          const cancelTurnCost = this._computeMessageCost(cancelModel, cancelTurnUsage);
          // ADR-102: стоимость отменённого шага — в общую стоимость хода.
          if (cancelCost) {
            turnCostByCurrency[cancelCost.currency] =
              (turnCostByCurrency[cancelCost.currency] ?? 0) + cancelCost.costUsd;
            turnCostBreakdown.input += cancelCost.breakdown.input;
            turnCostBreakdown.output += cancelCost.breakdown.output;
            turnCostBreakdown.cacheRead += cancelCost.breakdown.cacheRead;
            turnCostBreakdown.cacheWrite += cancelCost.breakdown.cacheWrite;
          }

          // Шаг 2б: останавливаем таймер/дожидаемся записи; черновик этой
          // итерации станет финальным сообщением отмены (без дубля). Если
          // чанков не было (`ref() === null`) — append как раньше.
          await draft.dispose();
          const cancelledDraft = draft.ref();

          // При отмене НЕ кладём allIntermediateTexts в metadata
          // (intermediate_text_blocks): они уже вошли в partialContent, иначе
          // UI (режим 'bottom') склеит их с content повторно — дубль.
          // Сообщение сохраняем ВСЕГДА, даже если контент пуст: иначе теряются
          // статус «Остановлено», usage/duration/cost и сам ход в истории.
          await this._saveAssistantMessage(
            session.id, partialContent, streamId, effectiveAgentRole,
            cancelStepUsage.usage, cancelModel, accumulatedReasoning, debugCollector, true, providerName,
            MessageRole.ASSISTANT, undefined, false, allToolCalls, undefined,
            undefined, undefined,
            {
              duration_ms: cancelDurationMs,
              step_duration_ms: lastStepDurationMs ?? Math.max(0, Date.now() - stepStartedAt),
              ...(cancelStepUsage.estimated ? { usage_estimated: true } : {}),
            },
            promptMeta,
            // Стоимость **сообщения** (своего шага) — не хода: usage сообщения
            // теперь расход своего вызова (`cancelStepUsage`).
            cancelCost,
            cancelledDraft ?? undefined,
            // ADR-115: медиа-частей ответа в ветке отмены нет.
            undefined,
            // Anthropic: подпись thinking-блока текущей итерации — сообщение
            // отмены персистится тем же путём, что и обычный ответ.
            { signature: accumulatedReasoningSignature, redacted: accumulatedReasoningRedacted },
            // Блоки с подписями: при мульти-блочном ответе подпись у каждого своя.
            toLlmReasoningBlocks([
              ...(accumulatedReasoningRedacted ?? []).map((data) => ({ text: '', redacted: data })),
              ...(accumulatedReasoning || accumulatedReasoningSignature !== undefined
                ? [{
                  text: accumulatedReasoning,
                  ...(accumulatedReasoningSignature !== undefined
                    ? { signature: accumulatedReasoningSignature }
                    : {}),
                }]
                : []),
            ]),
            // ADR-118 §1/§5: сообщение остаётся сообщением шага — тот же
            // `messageId`, что у `step.started`/`step.finished`, и ход на нём.
            { turnId, stepIndex, status: 'cancelled', messageId: stepMessageId },
            // ADR-102: счётчики/аналитика — расход хода.
            cancelTurnUsage,
            cancelTurnCost,
            turnCostByCurrency,
            turnCostBreakdown,
          );

          publishChunk('stream.cancelled', {
            stream_id: streamId,
            content: partialContent,
            status: 'cancelled',
            model: cancelModel,
            provider: providerName,
            usage: cancelTurnUsage,
            duration_ms: cancelDurationMs,
            ...(cancelTurnCost ? { cost_usd: cancelTurnCost.costUsd, cost_currency: cancelTurnCost.currency } : {}),
            ...(cancelStepUsage.estimated ? { usage_estimated: true } : {}),
          });

          // ADR-118 §4: шаг закрыт отменой, ход — тоже.
          publishStepFinished(publishChunk, {
            turnId,
            stepIndex,
            messageId: stepMessageId,
            status: 'cancelled',
            // ADR-118 §4/ADR-102: `step.finished` несёт расход **своего
            // шага** (не хода) — сумма по шагам = расход хода (метрики
            // Prometheus не меняются).
            usage: cancelStepUsage.usage,
            provider: providerName,
            model: cancelModel,
            ...(cancelCost ? { costUsd: cancelCost.costUsd, costCurrency: cancelCost.currency } : {}),
            ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
          });
          publishTurnFinished(publishChunk, { turnId, status: 'cancelled' });
          turnStarted = false;

          this._cancellationTokens.delete(streamId);
          return {};
        }

        // ADR-104 (этап 2): прерывание генерации (`interrupt`) — ход НЕ
        // завершается и НЕ отменяется («Стоп» — отдельный механизм, ADR-005):
        // частичный ответ сохраняется отдельным сообщением с маркером
        // `interrupted`, публикуется `stream.interrupted`, цикл продолжается —
        // на ближайшей границе шага вплетается сообщение пользователя.
        if (cancelToken.interrupted) {
          cancelToken.interrupted = false;
          // Модель текущей итерации: до прерывания `finalModel` ещё от
          // прошлой итерации — иначе финальное сообщение хода (ход НЕ
          // завершается) увидит не ту модель.
          finalModel = chunkModel ?? finalModel;
          await this._handleInterruptedGeneration({
            session,
            streamId,
            turnId,
            draft,
            content: accumulatedContent,
            reasoning: accumulatedReasoning,
            reasoningMeta: {
              signature: accumulatedReasoningSignature,
              redacted: accumulatedReasoningRedacted,
            },
            reasoningBlocks: iterationReasoningBlocks
              ?? toLlmReasoningBlocks([
                ...(accumulatedReasoningRedacted ?? []).map((data) => ({ text: '', redacted: data })),
                ...(accumulatedReasoning || accumulatedReasoningSignature !== undefined
                  ? [{
                    text: accumulatedReasoning,
                    ...(accumulatedReasoningSignature !== undefined
                      ? { signature: accumulatedReasoningSignature }
                      : {}),
                  }]
                  : []),
              ]),
            model: finalModel,
            providerName,
            agentRole: effectiveAgentRole,
            usage: iterationUsage,
            iteration: toolIteration,
            startedAt: streamStartedAt,
            promptChars: iterationPromptChars,
            debugCollector,
            promptMeta,
            publishChunk,
          });
          continue;
        }

        // ADR-102: расход текущей итерации (шага) — в расход хода. Ровно один
        // раз за итерацию: `iterationUsage` — последний usage, присланный
        // провайдером в этой итерации (суммировать по чанкам нельзя —
        // провайдеры шлют usage в разных чанках).
        //
        // Прерванная генерация (`cancelToken.interrupted` выше) сюда не
        // доходит: её расход уже записан в сообщение прерванного шага —
        // иначе двойной счёт (и в счётчиках сессии, и в аналитике).
        if (iterationUsage) {
          turnUsage = addTokenUsage(turnUsage, iterationUsage);
          // ADR-102: стоимость шага — по модели **этого** вызова (не финальной).
          const stepCost = this._computeMessageCost(chunkModel ?? finalModel, iterationUsage);
          if (stepCost) {
            turnCostByCurrency[stepCost.currency] =
              (turnCostByCurrency[stepCost.currency] ?? 0) + stepCost.costUsd;
            turnCostBreakdown.input += stepCost.breakdown.input;
            turnCostBreakdown.output += stepCost.breakdown.output;
            turnCostBreakdown.cacheRead += stepCost.breakdown.cacheRead;
            turnCostBreakdown.cacheWrite += stepCost.breakdown.cacheWrite;
          }
          // ADR-157: дельта-учёт бюджета — расход шага учитывается **сразу**, не
          // дожидаясь записи роллапа аналитики (иначе лимит не видит расход
          // текущего хода и один длинный ход перерасходует порог). Значения —
          // инкремент шага, не кумулятив хода.
          if (this._budgets) {
            try {
              this._budgets.recordStepUsage({
                sessionId: session.id,
                tokens: usageTokens(iterationUsage),
                ...(stepCost ? { costByCurrency: { [stepCost.currency]: stepCost.costUsd } } : {}),
              });
            } catch {
              // учёт — производная: ошибка не должна ломать шаг
            }
          }
        }

        finalModel = chunkModel ?? finalModel;

        // Блоки reasoning итерации: провайдер отдаёт их со своими подписями
        // (мульти-блочный ответ Anthropic), иначе — legacy fallback на одно поле
        // подписи (OpenAI-совместимые провайдеры, старые чанки).
        const iterationBlocks: Array<{ text: string; signature?: string; redacted?: string }> =
          iterationReasoningBlocks && iterationReasoningBlocks.length > 0
            ? iterationReasoningBlocks.map((block) => ({
              text: block.text,
              ...(block.signature !== undefined ? { signature: block.signature } : {}),
              ...(block.redactedData ? { redacted: block.redactedData } : {}),
            }))
            : [
              ...(accumulatedReasoningRedacted ?? []).map((data) => ({ text: '', redacted: data })),
              ...(accumulatedReasoning || accumulatedReasoningSignature !== undefined
                ? [{
                  text: accumulatedReasoning,
                  ...(accumulatedReasoningSignature !== undefined
                    ? { signature: accumulatedReasoningSignature }
                    : {}),
                }]
                : []),
            ];
        if (iterationBlocks.length > 0) {
          for (const block of iterationBlocks) {
            // Накопление через общий с UI хелпер: провайдер шлёт reasoning
            // кумулятивно, повтор в новой итерации не должен дать дубль.
            allReasoning = appendReasoningBlock(allReasoning, block.text, toolIteration, {
              ...(block.signature !== undefined ? { signature: block.signature } : {}),
              ...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
            });
          }
        }

        // Шаг-лимит: ответ мог прийти нестандартным — с `toolCalls`, хотя
        // `toolChoice: 'none'` вызов запрещает. Вызовы НЕ исполняются, но и не
        // выбрасываются: ниже на каждый пишется парный `tool`-результат с
        // ошибкой `tool.disabled_by_step_limit` (паритет с opencode) — иначе
        // assistant(tool_calls) остался бы без пары.

        // No tool calls — final response
        if (!toolCalls || toolCalls.length === 0) {
          /**
           * ADR-041 × continuation: ответ **обрезан лимитом вывода**
           * (`finish_reason: length`/`max_tokens`) и вызовов инструментов в
           * шаге нет — это не финал хода: модели отдаётся инструкция продолжить
           * (`prompts/system/OUTPUT_LIMIT.{lang}.md`), ход идёт следующим
           * LLM-вызовом без нового пользовательского ввода (паритет с opencode
           * `CONTINUE_AFTER_OUTPUT_LIMIT`).
           *
           * Серия ограничена `MAX_OUTPUT_LIMIT_STREAK` (3 обрезанных ответа
           * подряд): до предела — продолжение, на пределе — исход
           * `output_limit` (durable-запись причины, ADR-150) с объяснением,
           * что делать.
           *
           * Шаг-лимит (`toolChoice: 'none'`) не продолжаем: его отчёт
           * финализируется прежним путём (фоллбек `session.steps_limit`).
           * Обрезанный ответ **с текстом** — не пустой ответ: текст шага
           * остаётся в ленте своим сообщением (черновик → `finalize`), а не
           * выбрасывается.
           */
          if (isOutputLimitFinish(stepFinishReason) && !stepLimitStep) {
            outputLimitStreak += 1;
            const truncatedModel = chunkModel ?? finalModel;
            const truncatedUsage = iterationUsage ?? finalUsage;
            const truncatedCost = this._computeMessageCost(truncatedModel, truncatedUsage);
            // P4: «reasoning-only» обрезка — видимого текста нет вовсе, а
            // размышления были: весь бюджет вывода ушёл в thinking
            // (`reasoningTokens ≈ outputTokens`, `content === ''`). Продолжения
            // с тем же промптом и лимитом заведомо бесполезны — пользователь
            // увидел бы три пустых ответа подряд и тот же `output_limit`.
            // Поэтому такой шаг терминален сразу (причина та же —
            // `output_limit`), без серии продолжений.
            const stepReasoningTokens = iterationUsage?.reasoningTokens ?? 0;
            const reasoningOnly = accumulatedContent.trim() === ''
              && (stepReasoningTokens > 0 || accumulatedReasoning.trim() !== '');
            // Обрезанный шаг закрывается терминальным статусом: запись
            // черновика иначе осталась бы `streaming` до конца хода.
            await draft.finalize({
              content: accumulatedContent,
              parts: [makeTextPart(accumulatedContent), ...makeReasoningParts(iterationBlocks)],
              reasoning: accumulatedReasoning || undefined,
              model: truncatedModel,
              usage: truncatedUsage,
              metadata: {
                stream_id: streamId,
                step_duration_ms: Date.now() - stepStartedAt,
                finish_reason: stepFinishReason,
                output_limit_truncated: true,
                ...(truncatedCost
                  ? {
                    cost_usd: truncatedCost.costUsd,
                    cost_currency: truncatedCost.currency,
                    cost_breakdown: truncatedCost.breakdown,
                    }
                  : {}),
              },
              status: 'completed',
            });
            // ADR-118 §4: на каждый `step.started` — `step.finished`.
            publishStepFinished(publishChunk, {
              turnId,
              stepIndex,
              messageId: stepMessageId,
              status: 'completed',
              usage: truncatedUsage,
              provider: providerName,
              ...(truncatedModel ? { model: truncatedModel } : {}),
              ...(truncatedCost
                ? { costUsd: truncatedCost.costUsd, costCurrency: truncatedCost.currency }
                : {}),
              ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
              timings: stepTiming.snapshot(),
            });
            // Следующий вызов — новый шаг хода (уникальный `stepIndex`), но НЕ
            // шаг агента: `agentSteps` не растёт, лимит `maxSteps` продолжение
            // не расходует.
            toolIteration += 1;

            // «Reasoning-only» — исключение из серии: продолжать нечего
            // (модель не начала ответ, бюджет уже израсходован на
            // размышления), инструкция продолжения только повторила бы тот же
            // вызов. Сразу терминальный исход с объяснением, что изменить.
            if (reasoningOnly) {
              info(
                'ORCHESTRATOR',
                `Ответ обрезан лимитом вывода и весь ушёл в размышления (${stepReasoningTokens} токенов) — продолжения не делаем, ход завершается исходом output_limit`,
              );
              finalContent = sm('session.output_limit_reasoning', {
                tokens: String(stepReasoningTokens),
              });
              fallbackI18n = i18nMeta('session.output_limit_reasoning', {
                tokens: String(stepReasoningTokens),
              });
              await this._appendOutputLimitStopRecord(session, streamId, outputLimitStreak, {
                reasoningOnly: true,
                reasoningTokens: stepReasoningTokens,
              });
              break;
            }

            if (outputLimitStreak < MAX_OUTPUT_LIMIT_STREAK) {
              // Инструкция продолжения — в историю и в контекст следующего
              // вызова (`attempt` = номер продолжения 1…
              // `MAX_OUTPUT_LIMIT_CONTINUATIONS`).
              await this._appendOutputLimitNotice(session, language, currentMessages, streamId, {
                attempt: outputLimitStreak,
                max: MAX_OUTPUT_LIMIT_CONTINUATIONS,
                ...(iterationUsage
                  ? {
                    limit: iterationUsage.outputTokens,
                    reasoning: iterationUsage.reasoningTokens ?? 0,
                    }
                  : {}),
                finishReason: stepFinishReason,
              });
              continue;
            }

            // Серия исчерпана: третий обрезанный ответ — не финальный ответ.
            info(
              'ORCHESTRATOR',
              `Серия обрезанных ответов (${outputLimitStreak}) — ход завершается исходом output_limit`,
            );
            finalContent = sm('session.output_limit_exhausted');
            fallbackI18n = i18nMeta('session.output_limit_exhausted');
            await this._appendOutputLimitStopRecord(session, streamId, outputLimitStreak);
            break;
          }
          finalContent = accumulatedContent;
          // ADR-102: расход финальной итерации уже в `turnUsage` (накопление
          // выше) — в финальное сообщение уйдёт сумма расходов всех шагов.
          // Шаг 2б: дожидаемся последней записи, запоминаем черновик — финальное
          // сообщение обновит его (не добавит второй assistant в историю).
          await draft.flush();
          currentDraft = draft.ref();
          await draft.dispose();
          // ADR-118 §4: `step.finished` финального шага публикует эпилог
          // (`process-finalize`) — там уже известны вложения ответа, отладочные
          // данные и тайминги.
          break;
        }

        // ADR-118 §1: текст шага с вызовами уже сохранён его сообщением
        // (черновик → `draft.finalize` ниже) — сводка промежуточных текстов для
        // сообщений хода не нужна (и не собирается).

        // Шаг 2а/2б: сразу фиксируем assistant-сообщение итерации с toolCalls (до
        // исполнения тулов) — падение/отмена в середине хода не должны терять
        // уже полученный ответ модели. Черновик частичного стрима превращается
        // в промежуточное сообщение шага (metadata заменяется целиком,
        // streaming убирается); пара tool-сообщений пишется ниже
        // (`_persistToolResult`) по мере готовности результатов.
        //
        // `tool_chain` — маркер «служебное сообщение, скрыть в транскрипте».
        // Ставим его ТОЛЬКО когда у шага нет видимого текста: шаг с текстом —
        // реальный ответ агента, и после перезагрузки страницы он обязан
        // остаться в истории (иначе ответ «исчезает»).
        // ADR-118 §1: шаг с вызовами инструментов **виден** (даже без текста):
        // на нём рисуются карточки инструментов (`metadata.tool_results`),
        // которые иначе дублировались бы в финале хода.
        const stepParts = [makeTextPart(accumulatedContent), ...makeReasoningParts(iterationBlocks)];
        const stepVisible = hasVisibleStepContent(accumulatedContent, stepParts)
          || toolCalls.length > 0;
        // ADR-102/ADR-118: расход **своего** шага — в сообщение шага и
        // `step.finished`; стоимость сообщения — от этого же usage.
        const toolStepModel = chunkModel ?? finalModel;
        const toolStepUsage = iterationUsage ?? finalUsage;
        const toolStepCost = this._computeMessageCost(toolStepModel, toolStepUsage);
        const finalizedStepRef = await draft.finalize({
          content: accumulatedContent,
          parts: stepParts,
          reasoning: accumulatedReasoning || undefined,
          toolCalls,
          model: toolStepModel,
          usage: toolStepUsage,
          metadata: {
            stream_id: streamId,
            ...(stepVisible ? {} : { tool_chain: true }),
            // ADR-102: длительность **своего** вызова (TPS последнего шага).
            step_duration_ms: Date.now() - stepStartedAt,
            ...(toolStepCost
              ? {
                  cost_usd: toolStepCost.costUsd,
                  cost_currency: toolStepCost.currency,
                  cost_breakdown: toolStepCost.breakdown,
                }
              : {}),
          },
          // ADR-118 §5: шаг завершён — статус сообщения терминальный.
          status: 'completed',
        });
        /**
         * ADR-118 §1: **шаг-лимит** — запись шага с вызовами уже сохранена и
         * несёт текст ответа. Финализация хода её **дополняет** (статус/usage/
         * metadata), а не создаёт вторую запись с тем же текстом (в ленте был
         * дубль «шаг + финал»). Для обычных шагов запись не переиспользуется:
         * ход продолжается следующим шагом.
         */
        if (stepLimitStep) stepLimitStepRecord = finalizedStepRef;

        // ADR-118 §1/§4: вызовы инструментов — части сообщения шага
        // (`part.updated`, `partId` = `callId` провайдера).
        for (const tc of toolCalls) {
          const callId = typeof tc.id === 'string' ? tc.id : '';
          if (!callId) continue;
          publishPartUpdated(publishChunk, {
            messageId: stepMessageId,
            partId: toolCallPartId(callId),
            part: toolCallPart(callId, tc),
          });
        }
        // ADR-118 §4/§2: шаг закрыт (ответ с вызовами инструментов). `ord`
        // сохранённой записи шага идёт в событие — иначе клиент до конца хода
        // не знает места шага в истории, и материализованное внутри хода
        // сообщение (вклинивание) встаёт выше шагов, записанных раньше него.
        publishStepFinished(publishChunk, {
          turnId,
          stepIndex,
          messageId: stepMessageId,
          status: 'completed',
          usage: toolStepUsage,
          provider: providerName,
          ...(toolStepModel ? { model: toolStepModel } : {}),
          ...(toolStepCost
            ? { costUsd: toolStepCost.costUsd, costCurrency: toolStepCost.currency }
            : {}),
          ...(effectiveAgentRole ? { agentRole: effectiveAgentRole } : {}),
          timings: stepTiming.snapshot(),
          ...(finalizedStepRef?.ord != null ? { ord: finalizedStepRef.ord } : {}),
        });

        // Tool calls detected — execute them
        debugCollector.captureRawModelResponse(
          `[tool_calls iteration ${toolIteration}]: ${JSON.stringify(toolCalls)}`,
        );

        // Add assistant message with tool calls to currentMessages
        currentMessages.push({
          id: '',
          role: 'assistant',
          content: accumulatedContent || '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          disabled: false,
          pinned: false,
          branchId: '',
          toolUse: toolCalls,
          // Anthropic: в tool-loop thinking обязан вернуться в историю вместе
          // с подписью — иначе следующий запрос отвергается API. Блоки — со
          // своими подписями (`reasoningBlocks`), legacy-поля — fallback.
          reasoning: accumulatedReasoning || undefined,
          reasoningBlocks: toLlmReasoningBlocks(iterationBlocks),
          reasoningSignature: accumulatedReasoningSignature,
          reasoningRedacted: accumulatedReasoningRedacted,
          agentRole: effectiveAgentRole,
        });

        if (stepLimitStep && toolCalls.length > 0) {
          warning('ORCHESTRATOR', `Шаг-лимит: провайдер вернул ${toolCalls.length} tool call(s) при toolChoice='none' — вызовы не исполняются`);
        }

        // Execute each tool call
        // ADR-070 §2.8: durable state-сообщение о смене режима (plan_enter/
        // plan_exit) вставляется **после всего батча** tool-вызовов итерации —
        // иначе оно встало бы между tool-результатами батча и разорвало
        // цепочку assistant(tool_calls) → tool.
        //
        // ADR-118 §4 (аддитивно): `step.finished` выше — «вызов LLM завершён»,
        // а здесь начинается исполнение инструментов шага. `step.tools.started`
        // снимает смысловой разрыв «шаг completed, а тулы ещё работают»;
        // `callIds` — в порядке модели.
        const stepToolCallIds = toolCalls
          .map((tc) => (typeof tc.id === 'string' ? tc.id : ''))
          .filter((id) => id !== '');
        publishStepToolsStarted(publishChunk, {
          turnId,
          stepIndex,
          messageId: stepMessageId,
          callIds: stepToolCallIds,
        });
        let modeChangePending = false;
        /**
         * PROP-127 (этап T2): вызовы инструментов одного шага исполняются
         * **параллельно**, но порядок вызовов модели остаётся значимым.
         *
         * Цикл разбит на три фазы:
         *  1. **Подготовка** (последовательно, порядок вызовов модели): разбор
         *     аргументов, хук `pre_tool_use`, проверка прав, учёт doom-loop и
         *     повторяющихся отказов, ожидание подтверждения (`ask`) и сборка
         *     `ToolContext` каждого вызова. Здесь живут все счётчики и флаги
         *     шага — они по определению последовательны («N отказов подряд»,
         *     «вызов N+1 видит грант из вызова N»). Событий вызова здесь нет.
         *  2. **Исполнение** (параллельно): вызовы сегмента стартуют
         *     одновременно (`runToolBatch`), каждый со своим контекстом;
         *     исключение тула — результат тула (`tool.exec_error`), а не
         *     падение шага. Обёртка исполнения публикует `tool_call.started`
         *     в момент фактического старта и `tool_call.result` — сразу как
         *     готов исход **этого** вызова (вместе с IPI-обёрткой и ленивыми
         *     инструкциями): быстрый вызов больше не ждёт медленного соседа
         *     по батчу (им был `task` рядом с `plan_write`).
         *  3. **Фиксация** (последовательно, порядок вызовов модели): персист
         *     результата, смена режима/проекта, `post_tool_use`, `fs.changed`,
         *     `allToolCalls` и tool-сообщение в `currentMessages`. Порядок
         *     публикации событий с порядком записи больше не совпадает — и не
         *     должен: историю задаёт порядок вызовов модели (ADR-118 §1);
         *     неисполняемые вызовы (`short-circuit`, отказ) получают
         *     событийную пару здесь.
         *
         * **Барьеры.** Вызов, меняющий состояние, от которого зависят следующие
         * вызовы батча (`plan_enter`/`plan_exit` — режим; `project_*` —
         * рабочий каталог/периметр/состав тулов), завершает сегмент: следующий
         * сегмент готовится уже после его фиксации — ровно как в
         * последовательном цикле.
         *
         * PROP-127 (этап T5): ожидание подтверждения (`ask`) вынесено из фазы
         * подготовки в фазу исполнения: подготовка только **готовит** запрос,
         * а публикуются и ждутся они все **разом** (несколько `ask` одного
         * шага висят одновременно). Решение по каждому приходит независимо.
         */

        /**
         * ADR-030/ADR-029: отказ по правам — событие сессии, неблокирующий хук
         * аудита безопасности, счётчики шага и error-результат для модели.
         *
         * Общая точка для обоих источников отказа: политика (решение принято
         * в фазе подготовки) и пользователь (решение пришло в параллельной
         * фазе) — иначе правила разошлись бы.
         */
        const applyPermissionDeny = (args: {
          tcId: string;
          toolName: string;
          toolArgs: Record<string, unknown>;
          decision: PermissionDecision;
          reason: string;
        }): ToolCallOutcome => {
          this._eventBus.publish(session.id, 'permission.denied', {
            session_id: session.id,
            call_id: args.tcId,
            tool: args.toolName,
            arguments: args.toolArgs,
            reason: args.reason,
            matched_rule: args.decision.matchedRule,
          });
          // ADR-030: `permission_denied` — неблокирующий эмит рядом с событием
          // сессии (аудит безопасности/уведомления ИБ).
          this._hooks?.emitAsync('permission_denied', {
            tool: args.toolName,
            input: args.toolArgs,
            ...(args.reason ? { reason: args.reason } : {}),
          });
          const denyResult = buildDenyResult({
            reason: args.reason,
            content: args.reason || sm('tool.permission_denied_default'),
            matchedRule: args.decision.matchedRule,
            messageId: args.decision.messageId,
            params: args.decision.params as Record<string, string> | undefined,
          });
          hadDeny = true;
          // ADR-070 §2.9.1 (обновлено 2026-10-29): отказ — ролевой,
          // пользовательский или политики — возвращается модели как обычный
          // `tool_result`; следующая LLM-итерация запускается штатно, модель
          // может выбрать другой инструмент. Ролевой отказ запоминаем только
          // для фоллбек-текста, если содержательного ответа не будет.
          if (args.decision.matchedRule === 'role.unavailable') {
            roleBlocked = true;
            roleBlockedTool = args.toolName;
            roleBlockedAgent = effectiveAgentRole;
          }
          // Предохранитель от бесконечного повтора одного и того же
          // deny-вызова (doom-loop такие вызовы намеренно не считает).
          const denyKey = `${args.toolName}:${JSON.stringify(args.toolArgs)}`;
          denyRepeatCount = denyRepeatKey === denyKey ? denyRepeatCount + 1 : 1;
          denyRepeatKey = denyKey;
          if (denyRepeatCount >= MAX_REPEATED_DENY_COUNT) {
            denyLoopExceeded = true;
          }
          return denyResult;
        };

        /**
         * ADR-118: `tool_call.started` — вызов **реально стартовал**.
         *
         * Публикуется обёрткой исполнения конкретного вызова, а не фазой
         * подготовки: иначе быстрый вызов висел «выполняется» всё время работы
         * медленного соседа по батчу (PROP-127 T2).
         */
        const publishToolCallStarted = (
          callId: string,
          name: string,
          args: Record<string, unknown>,
        ): void => {
          publishChunk('tool_call.started', {
            stream_id: streamId,
            session_id: session.id,
            call_id: callId,
            name,
            arguments: args,
            iteration: toolIteration,
          });
        };

        /** ADR-118: `tool_call.result` — готов **исход этого вызова**. */
        const publishToolCallResult = (
          callId: string,
          name: string,
          result: ToolCallOutcome,
        ): void => {
          publishChunk('tool_call.result', {
            stream_id: streamId,
            session_id: session.id,
            call_id: callId,
            name,
            result,
            iteration: toolIteration,
          });
        };

        /**
         * ADR-118 §5 (addendum «живость хода»): `tool_call.progress` — вызов ещё
         * **исполняется** (heartbeat длительности, не терминальное событие).
         *
         * Зачем: между `tool_call.started` и `tool_call.result` событий хода нет
         * по построению (идёт `await execute()`), а легальная тишина
         * foreground-инструмента — до 10 минут (`TIMEOUT_FG_MAX_SEC`). Без этого
         * кадра индикатор работы гас на 120-й секунде (`STALE_TURN_SILENCE_MS` в
         * UI) — ровно на легальной работе.
         */
        const publishToolCallProgress = (
          callId: string,
          name: string,
          elapsedMs: number,
        ): void => {
          publishChunk('tool_call.progress', {
            stream_id: streamId,
            session_id: session.id,
            call_id: callId,
            name,
            iteration: toolIteration,
            elapsed_ms: elapsedMs,
          });
        };

        /**
         * Очередь lazy-догрузки инструкций (ADR-069 §4).
         *
         * Состояние загрузчика (`loaded`/`claims`) — per-session и рассчитано
         * на последовательный резолв («один раз на assistant-сообщение»,
         * sha256-дедуп). С переносом финальной обработки в фазу исполнения
         * вызовы одного батча доходят до неё параллельно — очередь сохраняет
         * прежнюю семантику без гонок.
         */
        let lazyQueue: Promise<void> = Promise.resolve();

        /**
         * Финальная обработка результата вызова: IPI-обёртка (ADR-146) и
         * ленивые вложенные инструкции (ADR-069 §4).
         *
         * Живёт в фазе исполнения: `tool_call.result` публикуется сразу, как
         * только исход **этого** вызова готов, и несёт ровно тот контент,
         * который ляжет в историю (`metadata.tool_results` и tool-сообщение).
         *
         * IPI-обёртка идемпотентна и не имеет общего состояния; lazy-догрузка
         * сериализуется очередью (см. `lazyQueue`).
         */
        const finalizeToolResult = async (
          toolName: string,
          toolDef: ToolDefinition | undefined,
          toolArgs: Record<string, unknown>,
          raw: ToolCallOutcome,
        ): Promise<ToolCallOutcome> => {
          let toolResult = raw;
          // IPI-защита: единый слой фильтрации контента инструментов
          // (`engine/security/tool-content.ts`) — матрица доверия, экранирование
          // маркеров блока, словарная детекция и политика flag/sanitize/block.
          // Один и тот же слой применяют цикл саб-агента и шаг пайплайна.
          if (this._securityConfig.promptInjection.enabled) {
            const filtered = applyToolContentFilter({
              toolName,
              toolDef,
              args: toolArgs,
              content: toolResult.content,
              isError: toolResult.isError === true,
              metadata: toolResult.metadata,
              workingDir,
              // ADR-114: периметр доверия — рабочий каталог + корень проекта.
              allowedRoots,
              config: this._securityConfig.promptInjection,
              dictionaryStore: this._dictionaryStore,
              language: session.settings.language || 'ru',
            });
            // Прочие поля результата (`attachments` ADR-115 и др.) сохраняются.
            toolResult = {
              ...toolResult,
              content: filtered.content,
              isError: filtered.isError,
              ...(filtered.metadata !== undefined ? { metadata: filtered.metadata } : {}),
            };
          }

          // ADR-069 §4: lazy-догрузка вложенных проектных инструкций в результат
          // file/shell-тула. Контент инструкций сканируется внутри загрузчика
          // (ADR-036) и вставляется ПОСЛЕ IPI-обёртки базового tool-контента —
          // сам базовый контент под обёрткой, скан не обходится.
          if (!toolResult.isError && this._lazyInstructions) {
            const previous = lazyQueue;
            let release!: () => void;
            lazyQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
            await previous;
            try {
              const lazy = await this._lazyInstructions.resolve({
                sessionId: session.id,
                messageId: streamId,
                toolName,
                toolArgs,
                toolResultMetadata: toolResult.metadata,
                workspace: workingDir,
                language,
                injection: this._instructionsInjectionPolicy(),
              });
              if (lazy.block) {
                toolResult = {
                  ...toolResult,
                  content: `${toolResult.content}\n\n${lazy.block}`,
                  metadata: {
                    ...toolResult.metadata,
                    instructions_loaded: lazy.files.filter((f) => !f.blocked).map((f) => f.path),
                  },
                };
                this._eventBus.publish(session.id, 'context.instructions_loaded', {
                  session_id: session.id,
                  source: 'lazy',
                  tool: toolName,
                  agent: effectiveAgentRole,
                  files: lazy.files,
                });
              }
            } catch (e) {
              warning('ORCHESTRATOR', `Lazy-инструкции не загружены: ${e instanceof Error ? e.message : String(e)}`);
            } finally {
              release();
            }
          }

          return toolResult;
        };

        /**
         * Обёртка исполнения вызова: события — по факту, а не по фазам шага.
         *
         * `started` — в момент фактического старта (вызов батча), `result` —
         * сразу как готов исход **этого** вызова (после IPI-обёртки и ленивых
         * инструкций, тем же контентом, что уйдёт в историю). Отменённый вызов
         * не оборачивается — фиксация отмены пишет результат как есть, как и
         * прежде.
         *
         * ADR-118 §5 (addendum «живость хода»): пока вызов исполняется, раз в
         * `TOOL_PROGRESS_INTERVAL_MS` публикуется `tool_call.progress` — иначе
         * долгий инструмент был бы «тишиной» и индикатор работы гас. Таймер гасится
         * в `finally` (успех, ошибка, отмена): публикаций после `result` нет.
         */
        const instrumentToolRun = (
          call: {
            tcId: string;
            toolName: string;
            toolArgs: Record<string, unknown>;
            toolDef: ToolDefinition | undefined;
          },
          events: ToolCallEvents,
          execute: () => Promise<ToolCallRawExecution>,
        ): (() => Promise<ToolCallExecution>) => async () => {
          if (!events.started) {
            events.started = true;
            publishToolCallStarted(call.tcId, call.toolName, call.toolArgs);
          }
          const startedAt = Date.now();
          const progressTimer = setInterval(() => {
            publishToolCallProgress(call.tcId, call.toolName, Date.now() - startedAt);
          }, TOOL_PROGRESS_INTERVAL_MS);
          // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
          if (typeof progressTimer.unref === 'function') progressTimer.unref();
          try {
            const execution = await execute();
            const result = execution.cancelled
              ? execution.result
              : await finalizeToolResult(call.toolName, call.toolDef, call.toolArgs, execution.result);
            if (!events.result) {
              events.result = true;
              publishToolCallResult(call.tcId, call.toolName, result);
            }
            return { result, cancelled: execution.cancelled, finalized: !execution.cancelled };
          } finally {
            clearInterval(progressTimer);
          }
        };

        const prepareToolCall = async (tc: Record<string, unknown>): Promise<ToolCallPlan> => {
          const tcId = (tc.id as string) || `call_${Date.now()}`;
          /** Что уже опубликовано по этому вызову (ADR-118, см. `ToolCallEvents`). */
          const events: ToolCallEvents = { started: false, result: false };
          const func = tc.function as { name: string; arguments: string | Record<string, unknown> } | undefined;

          // Шаг-лимит (паритет с opencode): вызов запрещён `toolChoice: 'none'`,
          // но провайдер его вернул. Не исполняем, а отвечаем модели парным
          // error-результатом — assistant(tool_calls) не должен осиротеть.
          if (stepLimitStep) {
            const limitParams = { tool: func?.name || 'unknown', limit: String(maxIterations) };
            const limited = {
              content: sm('tool.disabled_by_step_limit', limitParams),
              isError: true,
              metadata: {
                i18n: i18nMeta('tool.disabled_by_step_limit', limitParams),
                isError: true,
              },
            };
            return {
              kind: 'short-circuit',
              tcId,
              name: limitParams.tool,
              args: {},
              result: limited,
              events,
            };
          }

          if (!func?.name) {
            // «Кривой» вызов модели (нет имени инструмента): пропустить его
            // нельзя — assistant(tool_calls) остался бы без парного tool, и
            // следующий LLM-вызов упал бы у провайдера («tool_calls must be
            // followed by tool messages»). Пишем error-результат и продолжаем.
            const malformed = {
              content: sm('tool.malformed_call', { tool: 'unknown', id: tcId }),
              isError: true,
              metadata: {
                i18n: i18nMeta('tool.malformed_call', { tool: 'unknown', id: tcId }),
              },
            };
            return {
              kind: 'short-circuit',
              tcId,
              name: 'unknown',
              args: {},
              result: malformed,
              events,
            };
          }

          const toolName = func.name;
          let toolArgs: Record<string, unknown>;

          if (typeof func.arguments === 'string') {
            // ADR-041 × opencode `tool.input-incomplete`: ответ оборван лимитом
            // вывода (`finish_reason: length`) — JSON аргументов может быть
            // недописан. Такой вызов НЕ исполняем (пустые args дали бы модели
            // невнятную ошибку схемы), а возвращаем причину с подсказкой:
            // разбить payload на меньшие вызовы и повторить полностью.
            if (isIncompleteToolCall(stepFinishReason, func.arguments)) {
              return {
                kind: 'short-circuit',
                tcId,
                name: toolName,
                args: {},
                result: inputIncompleteResult(toolName),
                events,
              };
            }
            try {
              toolArgs = JSON.parse(func.arguments);
            } catch {
              toolArgs = {};
            }
          } else {
            toolArgs = func.arguments || {};
          }
          // Аргументы могли прийти из JSON-escape `\u0000` — после парсинга это
          // уже реальный NUL в строках (ломает запись `tool_calls`/`metadata.args`).
          toolArgs = stripNullBytesDeep(toolArgs);

          const resolvedToolDef = this._toolRegistry?.get(toolName);
          // ADR-071 §2.1: MCP-тул вне активных серверов сессии недоступен —
          // глобальный реестр держит тулы постоянно, но executor подчиняется
          // per-session скоупу (иначе модель могла бы вызвать чужой MCP-тул).
          const toolDef = resolvedToolDef?.source === 'mcp'
            && (resolvedToolDef.mcpServer == null || !activeMcpSet.has(resolvedToolDef.mcpServer))
            ? undefined
            : resolvedToolDef;

          // ADR-030: `pre_tool_use` — синхронный хук ДО проверки permission и
          // исполнения тула. Блокировка (`{block:true}`) отменяет исполнение,
          // модель получает ошибку-результат `hook.blocked`. Без зарегистрированных
          // обработчиков `emit` не блокирует — поведение не меняется.
          const preHook = this._hooks
            ? await this._hooks.emit('pre_tool_use', {
              tool: toolName,
              input: toolArgs,
              ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
            })
            : null;
          const hookBlocked = preHook?.blocked === true;

          /**
           * Снимок прав вызова на момент подготовки (PROP-127 T5).
           *
           * Хранится по ссылке: грант «Разрешить в сессии» обновляет снимок у
           * вызовов, идущих **после** него (в последовательном цикле они
           * готовились уже после гранта и видели новое правило).
           */
          const permissionRef = { config: effectivePermissionConfig };

          // ADR-029: гранулярные permissions — проверяем ДО doom loop, чтобы
          // deny-повторы не блокировались безликим «Цикл прерван», а получали
          // полноценный feedback (tool_call.result) с объяснением политики.
          // ADR-025: учитываем текущий режим Plan/Act и строгость плана.
          //
          // PROP-127 (этап T5): вход проверки сохраняем — после гранта
          // «Разрешить в сессии» его можно переоценить (соседний запрос,
          // покрытый новым правилом, одобряется без нового вопроса).
          const checkInput: PermissionCheckInput = {
            toolName,
            params: toolArgs,
            workingDir,
            // ADR-114: периметр сессии — рабочий каталог + корень проекта
            // (сессия в worktree). Внутри него путь не считается внешним.
            ...(allowedRoots ? { allowedRoots } : {}),
            capabilities: toolDef?.capabilities,
            // ADR-106 Ф1: контекст хода для shadow-наблюдения (на решение не влияет).
            authorityContext: {
              sessionId: session.id,
              // ADR-106 Ф4: принципал хода — зафиксирован при приёме ввода
              // (на сообщении); для старых сообщений — владелец сессии.
              principal: turnPrincipal,
              ...(effectiveAgentRole ? { agentId: effectiveAgentRole } : {}),
              turnId: streamId,
              // ADR-106 Ф4 (шаг B2): потолок хода — один раз на ход.
              turnContext: authorityTurn,
            },
            // ADR-090: источник тула — плагинные инструменты
            // адресуются группой `plugin` в permission-правилах.
            toolSource: toolDef?.source,
            agentCapabilities: agentDef?.capabilities,
            sessionMode,
            planMode,
            planApproved,
            mcpToolSettings: session.settings.mcpToolSettings,
            shellPolicy: this._getProtectedPaths() ?? undefined,
            protectedPaths: this._getProtectedPaths() ?? undefined,
            protectedPathsEnabled: this._getProtectedPathsEnabled(),
            runtimeDeps: this._runtimeDeps,
            workspaceReady,
          };
          const permissionDecision = permissionEvaluator.check(checkInput);

          // Журнал решений по правам (`scope:'permission'`): в режиме
          // `audit.permission.mode='all'` пишется и **автоматическое** решение по
          // правилу (`outcome:'rule'`); `ask` решением не является (его исход
          // пишет шов ожидания подтверждения), в `decisions` записи нет.
          if (permissionDecision.action !== 'ask') {
            this._permissionAudit?.rule({
              sessionId: session.id,
              toolName,
              action: permissionDecision.action,
              ...(permissionDecision.matchedRule
                ? { matchedRule: permissionDecision.matchedRule }
                : {}),
              callId: tcId,
              turnId: streamId,
              ...(toolName === 'execute_shell' && typeof toolArgs.command === 'string'
                ? { command: toolArgs.command }
                : {}),
            });
          }

          // Doom loop detection — только для вызовов, НЕ заблокированных
          // политикой. Deny-вызовы исключены: каждая попытка должна получать
          // понятный feedback с объяснением причины запрета, а не «Цикл
          // прерван». Механика для повторяющихся легальных вызовов сохраняется.
          // Чисто наблюдающие тулы (`terminal_list`/`terminal_read`/
          // `terminal_snapshot`/`process_list`/`list_sessions`), keystroke-тул
          // `terminal_write` и `terminal_signal` исключены: повторный «посмотреть
          // список/экран/вывод» — мониторинг (ожидание результата в TUI), повтор
          // нажатия (tmux-префикс, стрелки, макросы) — ввод, а повтор сигнала
          // (INT/QUIT/TSTP) — обычная реакция, а не зацикливание. Мутации
          // терминала (`terminal_run`/`terminal_open`/`terminal_close`) остаются
          // под защитой.
          if (
            !hookBlocked
            && permissionDecision.action !== 'deny'
            && !DOOM_LOOP_EXEMPT_TOOLS.has(toolName)
            && !isReadOnlyToolCall(toolName, toolArgs)
          ) {
            const doomKey = `${toolName}:${JSON.stringify(toolArgs)}`;
            const doomCount = (doomLoopTracker.get(doomKey) || 0) + 1;
            doomLoopTracker.set(doomKey, doomCount);

            if (doomCount >= MAX_DOOM_LOOP_COUNT) {
              warning('ORCHESTRATOR', `Doom loop detected: ${toolName} called ${doomCount} times with same args`);
              const doomParams = { tool: toolName, count: String(doomCount) };
              // Hard-режим: ход завершается после фиксации этого вызова (ниже по
              // циклу) — `short-circuit`-результат пишется в историю как обычно,
              // чтобы пара assistant(tool_calls) → tool не порвалась.
              if (this._doomLoopMode === 'hard') doomHardStop = { tool: toolName, count: doomCount };
              const doomResult = {
                content: sm('tool.doom_loop', doomParams),
                isError: true,
                metadata: { i18n: i18nMeta('tool.doom_loop', doomParams) },
              };
              return {
                kind: 'short-circuit',
                tcId,
                name: toolName,
                args: toolArgs,
                result: doomResult,
                events,
              };
            }
          }

          const tcStartedAt = new Date().toISOString();
          // ADR-030: `Date.now()`-замер длительности тула для `post_tool_use`.
          const tcStartedMs = Date.now();

          // ADR-118: `tool_call.started` здесь НЕ публикуется — событие ушло в
          // обёртку исполнения (`instrumentToolRun`): подготовка идёт
          // последовательно по всему сегменту, а вызов стартует позже и может
          // ждать соседа по батчу и подтверждения пользователя.

          // ADR-126 §12: `skill.invoked` — рядом с моментом вызова
          // (аудит/метрики/UI-подсветка).
          if (toolName === 'skill' && typeof toolArgs.name === 'string') {
            const skillName = toolArgs.name;
            const skillEntry = skillsCatalog?.stable.find((e) => e.name === skillName)
              ?? skillsCatalog?.session.find((e) => e.name === skillName);
            this._eventBus.publish(session.id, 'skill.invoked', {
              session_id: session.id,
              name: skillName,
              source: 'model',
              ...(skillEntry?.scope ? { scope: skillEntry.scope } : {}),
              ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
              ...(typeof toolArgs.file_path === 'string' ? { file_path: toolArgs.file_path } : {}),
            });
          }

          const executeTool = !hookBlocked && permissionDecision.action === 'allow';
          let deniedReason: string | undefined;
          /**
           * PROP-127 (этап T5): ожидание подтверждения. Ответ **не ждётся**
           * здесь — подготовка фазы последовательная, а ожидание живёт в
           * параллельной фазе (несколько `ask` висят одновременно).
           */
          let askWaiter: ApprovalWaiter | undefined;
          let approvalRequest: ApprovalRequest | undefined;

          if (!hookBlocked && permissionDecision.action === 'deny') {
            deniedReason = this._securityMessage(permissionDecision, 'en')
              ?? `Permission denied: ${permissionDecision.reason}`;
          } else if (!hookBlocked && permissionDecision.action === 'ask') {
            // ADR-106 Ф3: пара «действие × цель» для привязки подтверждения.
            // Задана — запрос привязан к ходу, и ответ принимает только
            // носитель покрывающего гранта (реестр подтверждений).
            const bindingTarget = deriveAuthorityTarget({
              toolName,
              params: toolArgs,
              workingDir,
              sessionId: session.id,
              ...(toolDef?.capabilities ? { capabilities: toolDef.capabilities } : {}),
              ...(toolDef?.source ? { toolSource: toolDef.source } : {}),
            }).target;
            const bindingAction = authorityActionForTool(toolName, toolDef?.capabilities);
            // ADR-029 (аддитивно): превью изменений — пользователь подтверждает
            // запись и должен видеть, ЧТО именно изменится. Не посчиталось →
            // превью нет, запрос подтверждения работает как прежде.
            const preview = await this._buildPermissionPreview(toolName, toolArgs, workingDir, session.id);
            // План сессионного shell-гранта. Для `execute_shell` поля `save`/
            // `saveDirectories` передаются всегда: пустые массивы — сигнал
            // «в сессии сохранить нельзя» (кнопка «Разрешить в сессии» не
            // показывается). Грант строится по сегменту-виновнику: для
            // непроверяемой динамики командный паттерн не выдаётся, вместо него
            // — каталог (`external_directory`); `protected`/`mutation`/`cwd` не
            // снимаются грантом вовсе.
            const isShellTool = toolName === 'execute_shell';
            // База для каталогов гранта — то же, что `shellCwd` shell-policy:
            // `cwd` тула (относительно рабочего каталога) или рабочий каталог.
            const grantCwd = typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() !== ''
              ? resolvePath(toolArgs.cwd, workingDir)
              : workingDir;
            const grantPlan = isShellTool && typeof toolArgs.command === 'string'
              ? shellGrantPlan(toolArgs.command, {
                params: permissionDecision.params,
                askKind: permissionDecision.askKind,
                ...(permissionDecision.askPaths ? { paths: permissionDecision.askPaths } : {}),
              }, { cwd: grantCwd })
              : null;
            approvalRequest = {
              approvalId: `approval_${tcId}`,
              callId: tcId,
              // Миграция 056: вызов этого запроса лежит в истории хода — в сессии,
              // которую обрабатывает оркестратор. Значение пишется в запись
              // ожидания durable, чтобы ответ на восстановленное подтверждение
              // проверял открытость вызова **точечно**, а не обходом дерева.
              callSessionId: session.id,
              toolName,
              arguments: toolArgs,
              reason: this._securityMessage(permissionDecision, 'en')
                ?? permissionDecision.reason,
              // ADR-106 Ф0: принципал и ход запроса (аддитивные поля
              // события `permission.asked`). ADR-106 Ф4: принципал хода —
              // зафиксированный при приёме ввода (на сообщении), а не
              // «текущий владелец сессии».
              principal: turnPrincipal,
              turnId: streamId,
              // ADR-106 Ф3: привязка к действию и цели.
              ...(bindingAction ? { action: bindingAction } : {}),
              ...(bindingTarget ? { target: bindingTarget } : {}),
              // ADR-029: превью изменений (дифф по файлам).
              ...(preview ? { preview } : {}),
              // Паттерны/каталоги shell-гранта и точные сегменты — для полосы
              // подтверждения. Для неcнимаемых ask'ов оба массива пусты.
              ...(isShellTool
                ? {
                  save: grantPlan?.patterns ?? [],
                  commands: grantPlan?.commands ?? [],
                  ...(grantPlan && grantPlan.directories.length > 0
                    ? { saveDirectories: grantPlan.directories }
                    : {}),
                }
                : {}),
              // Структурная причина ask'а («виновник»): id сообщения +
              // параметры + вид ask'а — UI показывает, ЧТО вызвало вопрос.
              trigger: {
                ...(permissionDecision.messageId ? { messageId: permissionDecision.messageId } : {}),
                ...(permissionDecision.params ? { params: permissionDecision.params } : {}),
                ...(permissionDecision.matchedRule ? { matchedRule: permissionDecision.matchedRule } : {}),
                ...(permissionDecision.askKind ? { askKind: permissionDecision.askKind } : {}),
              },
            };
            // Ожидание готовится здесь, публикуется и ждётся в параллельной
            // фазе: так несколько `ask` одного шага висят одновременно.
            const waiter = this._approvalManager.prepareWaiter(
              session.id,
              approvalRequest,
              effectivePermissionConfig.askTimeoutMs,
              // «Стоп» снимает ожидание подтверждения (иначе инструмент висел
              // бы до ask-таймаута): отмена хода резолвит `cancelled:true`.
              toolAbortController.signal,
            );
            askWaiter = waiter;
          }

          // Отмена на момент решения по правам — как в последовательном цикле,
          // где проверка отмены шла вплотную к решению (без `await` между ними).
          const decisionCancelled = cancelToken.cancelled || toolAbortController.signal.aborted;

          if (hookBlocked) {
            // ADR-030: pre_tool_use заблокировал тул — исполнение не выполняется,
            // модель получает ошибку-результат `hook.blocked` (как прочие ошибки
            // тулов), цикл продолжается.
            const hookReason = preHook?.reason ?? '';
            return {
              kind: 'resolved',
              tcId,
              toolName,
              toolArgs,
              toolDef,
              result: {
                content: sm('hook.blocked', { hook: 'pre_tool_use', reason: hookReason }),
                isError: true,
                metadata: {
                  i18n: i18nMeta('hook.blocked', { hook: 'pre_tool_use', reason: hookReason }),
                },
              },
              startedAt: tcStartedAt,
              startedMs: tcStartedMs,
              events,
              cancelled: decisionCancelled,
              executed: false,
            };
          }

          if (!executeTool && !askWaiter) {
            // ADR-030/ADR-029: отказ — событие сессии и неблокирующий хук
            // аудита безопасности; дальше — обычный error-результат для модели.
            const denyResult = applyPermissionDeny({
              tcId,
              toolName,
              toolArgs,
              decision: permissionDecision,
              reason: deniedReason ?? '',
            });
            return {
              kind: 'resolved',
              tcId,
              toolName,
              toolArgs,
              toolDef,
              result: denyResult,
              startedAt: tcStartedAt,
              startedMs: tcStartedMs,
              events,
              cancelled: decisionCancelled,
              executed: false,
            };
          }

          // Вызов разрешён и исполняется — прогресс есть, счётчик
          // повторяющихся отказов сбрасываем. Для вызова с подтверждением
          // сброс — после решения (в параллельной фазе).
          if (!askWaiter) {
            denyRepeatKey = undefined;
            denyRepeatCount = 0;
          }

          if (toolDef) {
            // Исключение тула — это результат тула, а не падение хода:
            // модель получает error-результат и продолжает (как у deny).
            // Пара assistant(tool_calls) → tool при этом не рвётся.
            const runTool = async (
              exec: () => Promise<ToolCallOutcome>,
            ): Promise<ToolCallOutcome> => {
              try {
                return await exec();
              } catch (execErr) {
                const errorText = execErr instanceof Error ? execErr.message : String(execErr);
                warning('ORCHESTRATOR', `Tool "${toolName}" execution failed: ${errorText}`);
                return toolExecErrorResult(toolName, errorText);
              }
            };
            // Права вызова — снимок на момент подготовки: «Разрешить в сессии»
            // в вызове N меняет конфиг уже после подготовки N (как раньше —
            // контекст вызова N собирался до ожидания подтверждения N+1).
            //
            // PROP-127 (этап T5): снимок — по ссылке (`permissionRef`): грант
            // «Разрешить в сессии» обновляет его у вызовов, идущих **после**
            // него (в последовательном цикле они готовились уже после гранта).
            // Контекст вызова — свой на каждый вызов (PROP-127): собирается
            // на фазе подготовки (последовательно) и используется только этим
            // вызовом. Сбой сборки — результат тула (`tool.exec_error`), а не
            // падение шага (как у `executeToolDef`).
            let builtContext: ToolContext | undefined;
            let contextError: unknown;
            try {
              builtContext = this._buildToolContext({
                session, message, streamId, projectForState, workingDir, allowedRoots,
                sessionWorktree, provider, providerName, modelName, toolPrincipal,
                effectiveAgentRole, projectInstructions, activeMcpServers,
                executionProfileResolution, browserProfileResolution, workspaceReady,
                publishChunk, tcId, permissionRef, outboundParts, sessionMode, planMode,
                planApproved, toolAbortController,
              });
            } catch (err) {
              contextError = err;
            }
            const toolContext = builtContext;
            const callToolDef = toolDef;

            const execPlan = {
              tcId,
              toolName,
              toolArgs,
              toolDef: callToolDef,
              startedAt: tcStartedAt,
              startedMs: tcStartedMs,
              executed: true,
              permissionRef,
              events,
              run: instrumentToolRun(
                { tcId, toolName, toolArgs, toolDef: callToolDef },
                events,
                async (): Promise<ToolCallRawExecution> => {
                // PROP-136 (слайс 136a): append-only аудит исполнений shell.
                // Единственная точка исполнения tool-call: обезличенная команда
                // пишется **до** запуска — при включённом журнале сбой записи
                // блокирует команду (наблюдаемость обязательна), а после
                // завершения дописывается факт исполнения (размер/hash/код).
                const auditBase = await this._buildCommandAuditBase({
                  toolName,
                  toolArgs,
                  session,
                  workingDir,
                  agentRole: effectiveAgentRole,
                  profile: executionProfileResolution.profile || undefined,
                  decision: permissionDecision,
                });
                // PROP-136b (слайс 136b-2a): зеркальная проверка команды внешним
                // чекером — **до** аудита `started` и до запуска. Это ранний
                // отказ/UX (принуждение — на исполнителе, до `spawn`): `deny`
                // не даёт команде уйти в исполнение вовсе.
                let policyVerdict: CommandPolicyVerdict | undefined;
                if (this._commandPolicy) {
                  const policyInput = this._buildCommandPolicyInput({
                    toolName,
                    toolArgs,
                    workingDir,
                  });
                  if (policyInput) {
                    try {
                      policyVerdict = await this._commandPolicy.check(policyInput);
                    } catch (policyErr) {
                      // Провайдер сам обрабатывает ошибки (failMode): исключение
                      // здесь — дефект реализации; команду не блокируем.
                      const reason =
                        policyErr instanceof Error ? policyErr.message : String(policyErr);
                      warning(
                        'ORCHESTRATOR',
                        `Command policy check failed for "${toolName}": ${reason}`,
                      );
                    }
                  }
                }
                if (policyVerdict?.action === 'deny') {
                  const policyReason = policyVerdict.reason ?? 'denied by policy';
                  // Одна запись аудита: попытки исполнения не было — `finished`
                  // с `durationMs: 0` и решением чекера.
                  if (auditBase && this._commandAudit) {
                    try {
                      await this._commandAudit.append({
                        ...auditBase,
                        ts: new Date().toISOString(),
                        phase: 'finished',
                        decision: 'deny',
                        decidedBy: 'policy',
                        ...(policyVerdict.ruleId ? { matchedRule: policyVerdict.ruleId } : {}),
                        durationMs: 0,
                        reason: policyReason,
                        provider: {
                          kind: policyVerdict.kind,
                          ...(policyVerdict.ruleId ? { ruleId: policyVerdict.ruleId } : {}),
                          latencyMs: policyVerdict.latencyMs,
                          action: 'deny',
                        },
                      });
                    } catch (auditErr) {
                      // Команда и так не исполняется — отказ не превращаем в сбой
                      // записи аудита, но след в логе обязателен.
                      const reason =
                        auditErr instanceof Error ? auditErr.message : String(auditErr);
                      warning(
                        'ORCHESTRATOR',
                        `Command audit write failed (policy deny) for "${toolName}": ${reason}`,
                      );
                    }
                  }
                  return {
                    result: {
                      content: `Command denied by policy: ${policyReason}`,
                      isError: true,
                      metadata: {
                        command_policy: 'deny',
                        ...(policyVerdict.ruleId
                          ? { command_policy_rule: policyVerdict.ruleId }
                          : {}),
                      },
                    },
                    cancelled: false,
                  };
                }
                // Вердикт чекера попал в журнал: решение — `policy`, поля чекера
                // (`kind`/`ruleId`/`latencyMs`) сохраняются в обеих записях.
                let auditEntryBase = auditBase;
                if (auditBase && policyVerdict) {
                  auditEntryBase = {
                    ...auditBase,
                    decidedBy: 'policy',
                    // Причина чекера (например, `command policy unavailable
                    // (fail-open)`) — след в журнале, без секретов.
                    ...(policyVerdict.reason ? { reason: policyVerdict.reason } : {}),
                    provider: {
                      kind: policyVerdict.kind,
                      ...(policyVerdict.ruleId ? { ruleId: policyVerdict.ruleId } : {}),
                      latencyMs: policyVerdict.latencyMs,
                      action: policyVerdict.action,
                    },
                  };
                }
                const runStartedMs = Date.now();
                if (auditEntryBase && this._commandAudit) {
                  try {
                    await this._commandAudit.append({
                      ...auditEntryBase,
                      ts: new Date().toISOString(),
                      phase: 'started',
                    });
                  } catch (auditErr) {
                    const reason = auditErr instanceof Error ? auditErr.message : String(auditErr);
                    warning(
                      'ORCHESTRATOR',
                      `Command audit write failed for "${toolName}": ${reason} — command not executed`,
                    );
                    return {
                      result: {
                        content:
                          'Command audit is enabled but the entry could not be written '
                          + `(${reason}); the command was not executed. `
                          + 'Fix the audit log path/storage or disable security.commandAudit and retry.',
                        isError: true,
                        metadata: { command_audit_failed: true },
                      },
                      cancelled: false,
                    };
                  }
                }
                const result = toolContext
                  ? await runTool(() => executeToolDef(callToolDef, toolArgs, toolContext, toolName))
                  : await runTool(async () => { throw contextError; });
                if (auditEntryBase && this._commandAudit) {
                  const content = result.content ?? '';
                  const exitCode = result.metadata?.['exitCode'];
                  try {
                    await this._commandAudit.append({
                      ...auditEntryBase,
                      ts: new Date().toISOString(),
                      phase: 'finished',
                      durationMs: Date.now() - runStartedMs,
                      ...(typeof exitCode === 'number' ? { exitCode } : {}),
                      bytesOut: Buffer.byteLength(content, 'utf8'),
                      truncated: result.metadata?.['truncated'] === true,
                      outputSha256: sha256Hex(content),
                    });
                  } catch (auditErr) {
                    // Команда уже выполнена — результат не ломаем, только журнал.
                    const reason = auditErr instanceof Error ? auditErr.message : String(auditErr);
                    warning(
                      'ORCHESTRATOR',
                      `Command audit write failed (finished) for "${toolName}": ${reason}`,
                    );
                  }
                }
                return {
                  result,
                  cancelled: cancelToken.cancelled || toolAbortController.signal.aborted,
                };
                },
              ),
            };
            // PROP-127 (этап T5): вызов с подтверждением — тот же исполняемый
            // план, но ждущий ответа пользователя (решение — в параллельной
            // фазе).
            if (askWaiter && approvalRequest) {
              return {
                ...execPlan,
                kind: 'ask',
                waiter: askWaiter,
                approval: approvalRequest,
                checkInput,
                permissionDecision,
              };
            }
            return { ...execPlan, kind: 'execute' };
          }

          // Тул не найден в реестре — результат-ошибка (как у отказа): модель
          // получает понятный ответ, шаг не падает.
          const notFoundPlan = {
            tcId,
            toolName,
            toolArgs,
            toolDef: undefined,
            startedAt: tcStartedAt,
            startedMs: tcStartedMs,
            executed: true,
            permissionRef,
            events,
            run: instrumentToolRun(
              { tcId, toolName, toolArgs, toolDef: undefined },
              events,
              async (): Promise<ToolCallRawExecution> => ({
                result: {
                  content: sm('tool.not_found', { tool: toolName }),
                  isError: true,
                  metadata: { i18n: i18nMeta('tool.not_found', { tool: toolName }) },
                },
                cancelled: cancelToken.cancelled || toolAbortController.signal.aborted,
              }),
            ),
          };
          if (askWaiter && approvalRequest) {
            return {
              ...notFoundPlan,
              kind: 'ask',
              waiter: askWaiter,
              approval: approvalRequest,
              checkInput,
              permissionDecision,
            };
          }
          return { ...notFoundPlan, kind: 'execute' };
        };

        /**
         * PROP-127 (этап T2): фиксация результата вызова — последовательно, в
         * порядке вызовов модели. Здесь `currentMessages` и `allToolCalls`
         * получают tool-результаты в том же порядке, что и вызовы модели:
         * провайдерский контракт требует одного tool-результата на каждый
         * `tool_call` (ADR-117).
         */
        const commitToolCall = async (
          plan: ToolCallPlan,
          result: ToolCallOutcome,
          cancelled: boolean,
          /** Результат уже прошёл финальную обработку в фазе исполнения. */
          finalized = false,
        ): Promise<void> => {
          if (plan.kind === 'short-circuit') {
            // Лимит шагов / «кривой» вызов / doom-loop: результат публикуется
            // и пишется в историю как есть. Хвост фазы фиксации (IPI-обёртка,
            // ленивые инструкции, смена режима/проекта, `allToolCalls`) для них
            // не выполняется — как и в последовательном цикле.
            //
            // Событийная пара публикуется здесь: вызов не исполнялся, но без
            // `tool_call.started` UI оставил бы карточку только на закрытии (а
            // без `result` — висящей вовсе).
            if (!plan.events.started) {
              plan.events.started = true;
              publishToolCallStarted(plan.tcId, plan.name, plan.args);
            }
            currentMessages.push({
              id: '',
              role: 'tool',
              content: plan.result.content,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              disabled: false,
              pinned: false,
              branchId: '',
              toolCallId: plan.tcId,
            });
            if (!plan.events.result) {
              plan.events.result = true;
              publishToolCallResult(plan.tcId, plan.name, plan.result);
            }
            // Пара assistant(tool_calls) → tool обязана попасть в историю:
            // иначе первый же LLM-вызов следующего хода падает у провайдера
            // («tool_calls must be followed by tool messages»).
            await this._persistToolResult(
              session.id, streamId, providerName, effectiveAgentRole,
              chunkModel ?? finalModel, plan.name, plan.args, plan.tcId, plan.result,
            );
            return;
          }

          const { toolName, toolArgs, toolDef } = plan;
          let toolResult = result;

          // Отмена пришла ВО ВРЕМЯ исполнения тула (например task/сабагент).
          // Фиксируем результат (цепочка тулов сохранится в истории), публикуем
          // tool_call.result (UI видит, чем тул завершился) и прекращаем
          // дальнейшие тулы/итерации — обработка завершится как отмена (ниже),
          // а не как обычное завершение с «ответ модели пуст».
          if (cancelled) {
            allToolCalls.push({
              name: toolName,
              args: toolArgs,
              id: plan.tcId,
              result: toolResult,
              started_at: plan.startedAt,
              completed_at: new Date().toISOString(),
              iteration: toolIteration,
            });
            // События — если вызов не дошёл до обёртки исполнения (отказ в
            // подтверждении с отменой): пара в порядке публикации.
            if (!plan.events.started) {
              plan.events.started = true;
              publishToolCallStarted(plan.tcId, toolName, toolArgs);
            }
            if (!plan.events.result) {
              plan.events.result = true;
              publishToolCallResult(plan.tcId, toolName, toolResult);
            }
            // Шаг 2а: результат тула сразу в истории (пара к уже записанному
            // assistant(tool_calls)) — отмена ниже не должна его потерять.
            await this._persistToolResult(
              session.id, streamId, providerName, effectiveAgentRole,
              chunkModel ?? finalModel, toolName, toolArgs, plan.tcId, toolResult,
            );
            cancelledBeforeFinal = true;
            return;
          }

          // Финальная обработка результата (IPI-обёртка и ленивые инструкции)
          // по умолчанию живёт в фазе исполнения — там же, где публикуется
          // `tool_call.result` (см. `finalizeToolResult`). Сюда она доходит
          // только для исходов, которые фаза исполнения не видела: отказ прав,
          // блокировка хуком, сбой батча.
          if (!finalized) {
            toolResult = await finalizeToolResult(toolName, toolDef, toolArgs, toolResult);
          }

          // Публикуем результат ПОСЛЕ финальной обработки: живой UI
          // (tool_call.result) должен получать тот же контент, что сохраняется
          // в историю (metadata.tool_results и tool-chain tool-сообщения),
          // иначе при перезагрузке вид результата меняется. В обычном ходе
          // событие уже опубликовано фазой исполнения — сразу по готовности
          // этого вызова, не дожидаясь медленных соседей по батчу.
          if (!plan.events.started) {
            // Вызов не дошёл до обёртки исполнения (отказ прав, блокировка
            // хуком, сбой батча): «старт» фиктивный, но событийная пара нужна.
            plan.events.started = true;
            publishToolCallStarted(plan.tcId, toolName, toolArgs);
          }
          if (!plan.events.result) {
            plan.events.result = true;
            publishToolCallResult(plan.tcId, toolName, toolResult);
          }

          // Шаг 2а: сразу сохраняем tool-результат (пара к assistant(tool_calls)).
          // До `allToolCalls.push` и state-сообщений (plan_enter/plan_exit и др.),
          // чтобы порядок в истории был assistant(tool_calls) → tool → state.
          await this._persistToolResult(
            session.id, streamId, providerName, effectiveAgentRole,
            chunkModel ?? finalModel, toolName, toolArgs, plan.tcId, toolResult,
          );

          // classify_conversation: сохраняем категорию в настройках сессии (ADR-034).
          // Этап 2b-1: точечная мутация метаданных (`settings.routingCategory`),
          // история не переписывается. Паритет: `updatedAt` не менялся →
          // `touchUpdatedAt:false`; писал всегда (ранних return нет).
          if (toolName === 'classify_conversation' && !toolResult.isError) {
            const cat = (toolResult.metadata?.routingCategory as string) || undefined;
            if (cat && (cat === 'coding' || cat === 'chat' || cat === 'research')) {
              await this._sessionManager.mutateMeta(session.id, (meta) => {
                meta.settings.routingCategory = cat as 'coding' | 'chat' | 'research';
              }, { touchUpdatedAt: false });
              this._eventBus.publish(session.id, 'session.routing_category', {
                category: cat,
                source: 'model',
              });
            }
          }

          // ADR-025/ADR-070 §2.8: после plan_enter/plan_exit обновляем локальный
          // режим; durable mode_change state-сообщение вставляется **после всего
          // батча** tool-вызовов итерации (ниже) — иначе оно разрывало бы пары
          // assistant(tool_calls) → tool. System prompt mid-turn больше не
          // пересобирается (смена режима его не меняет).
          if (!toolResult.isError && toolName === 'plan_enter') {
            sessionMode = 'plan';
            modeChangePending = true;
          } else if (!toolResult.isError && toolName === 'plan_exit') {
            planApproved = true;
            sessionMode = 'act';
            modeChangePending = true;
            // ADR-030: `plan_approved` — неблокирующий эмит после утверждения
            // плана. planContent читаем из свежего проекта только при наличии
            // обработчиков (иначе лишний диск-IO и поведение не меняется).
            if (this._hooks?.count('plan_approved')) {
              const approvedProject = await this._loadProject(session);
              this._hooks.emitAsync('plan_approved', {
                sessionId: session.id,
                planContent: buildPlanUpdatedContent(approvedProject?.plan ?? null),
              });
            }
          } else if (toolResult.isError && toolName === 'plan_exit') {
            // ADR-030 (Ф0 ADR-090): `plan_rejected` — утверждение плана не
            // удалось (`plan_exit` вернул ошибку): план не утверждён, сессия
            // остаётся в plan-режиме. Отдельного «отклонить план» в коде нет,
            // поэтому точка — неудачное утверждение (ближайшая по смыслу).
            if (this._hooks?.count('plan_rejected')) {
              this._hooks.emitAsync('plan_rejected', {
                sessionId: session.id,
                reason: 'plan_exit_failed',
              });
            }
          }

          // ADR-075: смена рабочего каталога проекта в ходе (project_create/
          // project_attach/project_workspace_set) разблокирует file/shell/git-тулы
          // без прерывания хода: перечитываем проект, пересчитываем `workspaceReady`
          // и пересобираем выборку инструментов для следующих итераций. System
          // prompt mid-turn не пересобирается (как у plan_enter/plan_exit).
          if (
            !toolResult.isError
            && (toolName === 'project_create' || toolName === 'project_attach' || toolName === 'project_workspace_set')
          ) {
            // FileStore.load возвращает новый объект, а `attachSessionToProject`
            // через sessionManager.withLock меняет projectId (и сбрасывает
            // planApproved) в свежей копии — локальный `session` остаётся старым.
            // Синхронизируем только поля, которые меняют эти тулы, не трогая
            // локальные накопления (messages и т.п.).
            // ADR-148: синхронизируются только `projectId`/`planApproved`/`worktree`
            // — метаданные; история локальной сессии не затрагивается.
            const refreshed = await this._sessionManager.getSessionMeta(session.id);
            if (refreshed) {
              session.projectId = refreshed.projectId;
              session.planApproved = refreshed.planApproved;
              // ADR-114: привязка к worktree принадлежит проекту — при смене
              // проекта она снимается (attachSessionToProject сбрасывает поле).
              session.worktree = refreshed.worktree;
              planApproved = Boolean(refreshed.planApproved);
            }
            projectForState = await this._loadProject(session);
            // ADR-114: привязка могла смениться — резолвим каталог и привязку
            // вместе (одним чтением).
            ({
              workingDir,
              worktree: sessionWorktree,
            } = await this._resolveSessionWorkingDir(session, projectForState));
            projectRoot = await this._resolveProjectWorkspace(session, projectForState);
            workspaceReady = projectRoot !== null;
            // Периметр мог измениться вместе с каталогом/проектом (ADR-114).
            allowedRoots = resolveAllowedRoots(workingDir, projectRoot);
            const rebuilt = this._buildToolSelection({
              session, agentDef, effectiveAgentRole, activeMcpServers, providerType: provider.type,
              sessionMode, planMode, planApproved, workspaceReady,
            });
            const rebuiltSelection = rebuilt.select();
            // ADR-107: политика памяти проекта действует и после смены
            // проекта/workspace в ходе — тулы плагина памяти не возвращаются.
            const rebuiltPlugin = projectForState?.memory?.enabled === false
              ? withoutMemoryPluginTools(rebuiltSelection.plugin ?? [])
              : (rebuiltSelection.plugin ?? []);
            tools = this._toolRegistry
              ? [
                ...rebuiltSelection.builtin,
                ...rebuiltPlugin,
                ...rebuiltSelection.mcp,
              ]
              : undefined;
            finalSystemPrompt.stableToolCount = rebuiltSelection.builtin.length;
          }

          // ADR-030: `post_tool_use` — событие «После выполнения тула». Эмитим
          // только при реальном исполнении (deny и hook-блокировка не эмитят:
          // для отказа есть `permission_denied`, блокировку фиксирует
          // `pre_tool_use`), до `fs.changed`.
          if (plan.executed && toolDef) {
            this._hooks?.emitAsync('post_tool_use', {
              tool: toolName,
              input: toolArgs,
              output: toolResult,
              duration: Date.now() - plan.startedMs,
              // ADR-102: оси атрибуции активности (`tool_calls`) — значения
              // сессии уже под рукой, подписчику не нужно её читать.
              sessionId: session.id,
              ...(session.userId ? { userId: session.userId } : {}),
              ...(session.projectId ? { projectId: session.projectId } : {}),
            });
          }

          // fs.changed: уведомляем UI об успешной мутации (после мид-ходового
          // refresh workspace — projectId/workingDir актуальны).
          this._publishFsChange(session, toolName, toolResult, workingDir, toolArgs);

          allToolCalls.push({
            name: toolName,
            args: toolArgs,
            id: plan.tcId,
            result: toolResult,
            started_at: plan.startedAt,
            completed_at: new Date().toISOString(),
            iteration: toolIteration,
          });

          debugCollector.captureToolCall(toolName, toolArgs, toolResult as Record<string, unknown>);

          currentMessages.push({
            id: '',
            role: 'tool',
            content: toolResult.content,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            disabled: false,
            pinned: false,
            branchId: '',
            toolCallId: plan.tcId,
          });
        };

        /**
         * PROP-127 (этап T5): разрешение подтверждений сегмента.
         *
         * Все запросы `ask` сегмента публикуются **разом** — несколько
         * подтверждений висят одновременно, и пользователь отвечает на любой
         * из них (отказ по одному гасит остальные — каскад). Решения
         * обрабатываются **по порядку вызовов модели**.
         *
         * Возвращает планы вызовов (запрос → `execute`/`resolved`) и индекс
         * вызова, получившего грант «Разрешить в сессии» (`-1` — гранта не
         * было): грант — **барьер**, вызовы после него исполняются отдельно
         * (как в последовательном цикле, где грант завершал сегмент).
         */
        const resolveSegmentApprovals = async (
          plans: ToolCallPlan[],
        ): Promise<{ plans: ToolCallPlan[]; grantIndex: number }> => {
          const askPlans = plans.filter(
            (plan): plan is Extract<ToolCallPlan, { kind: 'ask' }> => plan.kind === 'ask',
          );
          // Публикация — разом: к этому моменту все запросы сегмента готовы,
          // значит ни один ответ не придёт «в пустоту».
          this._approvalManager.publishWaiters(askPlans.map((plan) => plan.waiter));

          const resolved: ToolCallPlan[] = [];
          let grantIndex = -1;

          for (const plan of plans) {
            if (plan.kind !== 'ask') {
              resolved.push(plan);
              continue;
            }
            const approval = await plan.waiter.decision;
            if (approval.approved) {
              if (approval.once === false) {
                // «Разрешить в сессии» (once:false) — allow-правило для тула в
                // permission-конфиг сессии, чтобы не спрашивать повторно.
                // ADR-029 (chain-no-copy): эффективная база хода — собственные
                // правила сессии (с грантом) поверх унаследованных от родителя.
                const grantedConfig = await this._grantSessionToolAllow(
                  session,
                  plan.toolName,
                  plan.toolArgs,
                  workingDir,
                  {
                    params: plan.permissionDecision.params,
                    askKind: plan.permissionDecision.askKind,
                    ...(plan.permissionDecision.askPaths
                      ? { paths: plan.permissionDecision.askPaths }
                      : {}),
                  },
                );
                effectivePermissionConfig = await this._effectivePermission({
                  ...session,
                  settings: { ...session.settings, permission: grantedConfig },
                });
                permissionEvaluator = new PermissionEvaluator(effectivePermissionConfig, {
                  authorityShadow: this._authorityShadow,
                  authorityGate: this._authorityGate,
                });
                if (grantIndex < 0) grantIndex = resolved.length;
                // Барьер гранта: вызовы, идущие после него, видят новое
                // правило (снимок прав обновляется — как в последовательном
                // цикле, где они готовились уже после гранта).
                for (const later of plans.slice(resolved.length + 1)) {
                  if (later.kind === 'ask' || later.kind === 'execute') {
                    later.permissionRef.config = effectivePermissionConfig;
                  }
                }
                // Переоценка ожидающих подтверждений (паритет с opencode,
                // ветка `always`): новое правило может разрешить соседний
                // запрос — он одобряется без нового вопроса пользователю.
                for (const other of askPlans) {
                  if (other.waiter.settled) continue;
                  // Переоценка идёт с ТЕМ ЖЕ контекстом Authority, что и
                  // исходная проверка в фазе подготовки. Без `authorityContext`
                  // guard посчитал бы потолок заново и **без роли участника**:
                  // участник с правом только на чтение (`viewer`, ADR-106 Ф4)
                  // потерял бы потолок «read-only», и такой вызов одобрялся бы
                  // грантом соседа без нового вопроса пользователю. Потолок
                  // при этом не пересчитывается: контекст хода кэширует его
                  // (`AuthorityGuard._turnState`), т.е. «списывается один раз»
                  // — но с правильной ролью.
                  const recheck = permissionEvaluator.check({ ...other.checkInput });
                  if (recheck.action === 'allow') {
                    other.waiter.resolve({ approved: true, action: 'allow' });
                    // Событие — UI убирает карточку подтверждения (пользователь
                    // её не отвечал: решение принято грантом по соседнему
                    // запросу).
                    this._eventBus.publish(session.id, 'permission.replied', {
                      approval_id: other.approval.approvalId,
                      session_id: session.id,
                      approved: true,
                      action: 'allow',
                      auto_approved: true,
                    });
                  }
                }
              }
              // Счётчик повторяющихся отказов сбрасываем (вызов разрешён).
              denyRepeatKey = undefined;
              denyRepeatCount = 0;
              resolved.push({
                kind: 'execute',
                tcId: plan.tcId,
                toolName: plan.toolName,
                toolArgs: plan.toolArgs,
                toolDef: plan.toolDef,
                startedAt: plan.startedAt,
                startedMs: plan.startedMs,
                executed: true,
                permissionRef: plan.permissionRef,
                events: plan.events,
                run: plan.run,
              });
              continue;
            }
            // `cancelled` — снято отменой хода, а не ответом пользователя:
            // это не отказ пользователя, ход завершит штатная отмена.
            const why = approval.cancelled
              ? sm('permission.ask_cancelled')
              : approval.timeout
                ? sm('permission.ask_timeout')
                : approval.noSubscribers
                  ? sm('permission.ask_no_subscribers')
                  : sm('permission.ask_denied');
            const baseDeny = this._securityMessage(plan.permissionDecision, 'en')
              ?? `Permission denied: ${plan.permissionDecision.reason}`;
            const denyResult = applyPermissionDeny({
              tcId: plan.tcId,
              toolName: plan.toolName,
              toolArgs: plan.toolArgs,
              decision: plan.permissionDecision,
              reason: `${baseDeny} (${why})`,
            });
            resolved.push({
              kind: 'resolved',
              tcId: plan.tcId,
              toolName: plan.toolName,
              toolArgs: plan.toolArgs,
              toolDef: plan.toolDef,
              result: denyResult,
              startedAt: plan.startedAt,
              startedMs: plan.startedMs,
              events: plan.events,
              cancelled: cancelToken.cancelled || toolAbortController.signal.aborted,
              executed: false,
            });
          }

          return { plans: resolved, grantIndex };
        };

        for (const segment of splitToolCallSegments(toolCalls)) {
          // Фаза 1 — подготовка (последовательно, порядок вызовов модели).
          const plans: ToolCallPlan[] = [];
          for (const tc of segment) {
            plans.push(await prepareToolCall(tc));
          }

          // Фаза 2a — подтверждения: все `ask` сегмента публикуются разом и
          // ждут ответов (PROP-127 T5).
          const { plans: finalPlans, grantIndex } = await resolveSegmentApprovals(plans);

          // Фаза 2b — исполнение (параллельно): все вызовы сегмента стартуют
          // до завершения первого; ошибка одного вызова не роняет остальные.
          // Грант «Разрешить в сессии» — барьер: вызовы после него исполняются
          // отдельным батчем (как в последовательном цикле, где грант завершал
          // сегмент).
          const execEntries: Array<{
            plan: Extract<ToolCallPlan, { kind: 'execute' }>;
            index: number;
          }> = [];
          finalPlans.forEach((plan, index) => {
            if (plan.kind === 'execute') execEntries.push({ plan, index });
          });
          const groups: Array<typeof execEntries> = [];
          let group: typeof execEntries = [];
          for (const entry of execEntries) {
            group.push(entry);
            if (grantIndex >= 0 && entry.index === grantIndex) {
              groups.push(group);
              group = [];
            }
          }
          if (group.length > 0) groups.push(group);

          const outcomes = new Map<string, ToolBatchOutcome<ToolCallExecution>>();
          for (const batchGroup of groups) {
            const batch = await runToolBatch(
              batchGroup.map((entry) => ({ id: entry.plan.tcId, run: entry.plan.run })),
            );
            batch.outcomes.forEach((outcome, index) => {
              const entry = batchGroup[index];
              if (entry) outcomes.set(entry.plan.tcId, outcome);
            });
          }

          // Фаза 3 — фиксация (последовательно, порядок вызовов модели).
          for (const plan of finalPlans) {
            if (plan.kind === 'short-circuit') {
              await commitToolCall(plan, plan.result, false);
              continue;
            }
            if (plan.kind === 'resolved') {
              await commitToolCall(plan, plan.result, plan.cancelled);
              continue;
            }
            if (plan.kind === 'ask') {
              // Ожидание решено в фазе 2a — сюда попасть не должно.
              continue;
            }
            const outcome = outcomes.get(plan.tcId);
            if (outcome?.ok) {
              await commitToolCall(
                plan,
                outcome.value.result,
                outcome.value.cancelled,
                outcome.value.finalized,
              );
              continue;
            }
            // Батч не падает целиком: упавший вызов — его слот. Результат —
            // обычный error-результат тула, шаг продолжается.
            const errorText = outcome && !outcome.ok && outcome.error instanceof Error
              ? outcome.error.message
              : String(outcome && !outcome.ok ? outcome.error : 'unknown error');
            await commitToolCall(plan, toolExecErrorResult(plan.toolName, errorText), false);
          }

          // Отмена завершает ход: следующие сегменты не готовятся и не
          // исполняются (уже исполненные вызовы сегмента зафиксированы выше).
          if (cancelledBeforeFinal) break;
        }

        // ADR-118 §1: результаты вызовов шага — в сообщении шага
        // (`metadata.tool_results`), вызовы **этой** итерации: карточки
        // инструментов рисуются на своём шаге и не дублируются в финале
        // хода. Запись — после исполнения всех вызовов итерации (в т.ч. при
        // шаг-лимите/отмене/deny) и до следующего LLM-вызова.
        //
        // ADR-118 §4: `step.tools.finished` — исполнение инструментов шага
        // завершено (результаты записаны). Все терминальные ветки шага
        // (обычное завершение, отмена, deny-цикл, шаг-лимит) сходятся здесь,
        // поэтому событие публикуется ровно один раз; `finally` — гарантия и
        // при сбое записи результатов.
        try {
          await this._persistStepToolResults(
            session.id,
            stepMessageId,
            allToolCalls.filter((tc) => tc.iteration === toolIteration),
          );
        } finally {
          publishStepToolsFinished(publishChunk, {
            turnId,
            stepIndex,
            messageId: stepMessageId,
            callIds: stepToolCallIds,
          });
        }

        // ─── Doom-loop в hard-режиме: ход останавливается ──────────────
        // Мягкий режим ограничился парным `tool.doom_loop`-результатом (выше) и
        // продолжил цикл. Жёсткий — терминальный исход: ошибка уходит в
        // штатную обработку (`reason: 'internal'`, `metadata.doom_loop`),
        // человек продолжает ход кнопкой «Продолжить»/resume.
        if (doomHardStop) {
          throw new DoomLoopStopError(doomHardStop.tool, doomHardStop.count);
        }

        // Шаг-лимит: вызовы не исполнялись — ход завершается сразу после
        // парных tool-результатов. Текст ответа модели (если был) становится
        // отчётом; пустой — `session.steps_limit` (см. process-finalize).
        if (stepLimitStep) {
          finalContent = accumulatedContent;
          break;
        }

        // ADR-070 §2.8: durable `mode_change` — после ВСЕХ tool-результатов
        // итерации (пары assistant(tool_calls) → tool не разорваны) и до
        // следующего LLM-вызова. Синтетическое user-сообщение с
        // `<system-state>` тоже дописывается здесь — в текущий диалог.
        if (modeChangePending) {
          await this._appendModeChangeState(
            session, sessionMode, planMode, planApproved, language, currentMessages,
            this._collectUnavailableTools(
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
        const stepToolError = allToolCalls.some((call) => {
          if (call.iteration !== toolIteration) return false;
          const result = call.result as { isError?: boolean } | undefined;
          return result?.isError === true;
        });
        if (stepToolError) {
          if (!toolErrorRemarkSent) pendingToolErrorRemark = true;
        }

        // Отмена между тулами итерации (например во время IPI-обработки) —
        // тоже завершаем как отмену, а не идём на следующую LLM-итерацию.
        // «Стоп» приоритетнее любого deny: ход завершается как отмена.
        if (cancelToken.cancelled || toolAbortController.signal.aborted) {
          cancelledBeforeFinal = true;
          break;
        }

        // Защита от бесконечного повтора одинаковых deny-вызовов: tool_result
        // итерации уже в истории (пары assistant(tool_use) → tool не рвутся),
        // следующую LLM-итерацию не запускаем. Финальный текст — фоллбек
        // `session.denied_blocked` (hadDeny), см. process-finalize.
        if (denyLoopExceeded) {
          warning(
            'ORCHESTRATOR',
            `Повторяющиеся deny-вызовы (${denyRepeatCount} подряд) — ход завершается`,
          );
          break;
        }

        // ADR-115 §«Медиа из инструментов»: вложения результатов тулов этой
        // итерации — отдельной user-репликой в текущий ход (после tool-сообщений,
        // до следующего LLM-вызова). Отменённый ход следующую итерацию не
        // запускает — инъекция не нужна; deny-результаты вложений не несут.
        await this._injectToolAttachments({
          session,
          // Накопленные результаты хода (`allToolCalls`), а не сырые
          // `toolCalls` ответа модели: у последних нет ни `result`, ни
          // `iteration` — инъекция не увидела бы ни одного вложения.
          toolCalls: allToolCalls,
          iteration: toolIteration,
          currentMessages,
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
          iteration: toolIteration,
          total_tool_calls: toolCalls.length,
        });

        toolIteration++;
        agentSteps++;
      }

      // Этап 1 roadmap 0.13 (блок 3): конец хода — снимаем вопросы **этого**
      // хода (оставшиеся `pending`). Вопросы других ходов/сессий не трогаем.
      await this._cancelTurnQuestions(session.id, streamId);

      // ADR-095 (шаг 6b-1): эпилог (ветка отмены до финального сохранения,
      // фоллбек-тексты, quality-check/escalation, персист tool-chain, финальное
      // сообщение, `stream.done`, авто-тайтл, триггеры оптимизации контекста)
      // вынесен в `orchestrator/phases/process-finalize.ts`.
      const finalizeOutcome = await runProcessFinalize(
        { session, streamId, publishChunk, debugCollector, streamStartedAt, streamTiming: lastStepTiming },
        {
          cancelledBeforeFinal, lastChunkModel, finalModel, finalUsage, finalContent, fallbackI18n,
          // Причина завершения финального ответа: `max_tokens` при пустом
          // `content` — исчерпанный лимит вывода, а не пустой ответ модели.
          finishReason: finalFinishReason,
          // ADR-102: расход хода (сумма шагов) — в счётчики сессии и аналитику;
          // `finalUsage` — расход последнего вызова.
          turnUsage,
          turnCostByCurrency,
          turnCostBreakdown,
          hadDeny, toolIteration, maxIterations, stepLimitExecuted,
          roleBlocked, roleBlockedTool, roleBlockedAgent,
          lastIterationPromptChars, allReasoning, allIntermediateTexts, allToolCalls,
          currentMessages, promptMeta, loadedTokenRatio, routingDecision,
          provider, providerName, effectiveAgentRole, effectiveReasoningLevel, finalSystemPrompt,
          currentDraft,
          // ADR-118 §1/§4: ход и финальный шаг (сообщение/индекс).
          turnId,
          finalStepIndex: toolIteration,
          finalStepMessageId: lastStepMessageId,
          finalStepStartedAt: lastStepStartedAt,
          finalStepDurationMs: lastStepDurationMs,
          // ADR-118 §1: запись шага-лимита (если шаг закрыт вызовами) —
          // финализация дополняет её, а не создаёт дубль с тем же текстом.
          stepLimitStepRecord,
          // ADR-115 (outbound): медиа-части ответа (`send_attachment`).
          outboundParts,
        },
        this._processFinalizeDeps({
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
      if (budgetStop) {
        await this._applyBudgetStop({
          sessionId: session.id,
          streamId,
          turnId,
          providerName,
          model: finalModel ?? session.settings.model,
          agentRole: effectiveAgentRole,
          verdict: budgetStop,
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
      return this._handleLlmFailure(session.id, streamId, e, attempt, {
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
  /**
   * ADR-157: зафиксировать исчерпание бюджета после финала хода.
   *
   * Два действия, оба best-effort:
   * 1. **Durable-причина** `budget_exhausted` (`appendStopRecord`) — следующая
   *    модель видит, почему ход оборвался, а UI рисует плашку по `metadata.reason`.
   * 2. **`status.queueStopped`** — следующий ход не стартует сам: очередь ждёт
   *    человека (`POST /queue/:id/resume`) или нового ввода. Без этого очередь
   *    запускала бы ходы подряд, каждый из которых не мог бы пройти лимит.
   *
   * Дедупликация — `streamId` хода: повторный терминальный статус записи не
   * добавляет. Ошибки не пробрасываются (финализация уже завершена).
   */
  private async _applyBudgetStop(args: {
    sessionId: string;
    streamId: string;
    turnId: string;
    providerName?: string;
    model?: string;
    agentRole?: string;
    verdict: BudgetStepVerdict;
  }): Promise<void> {
    const { verdict } = args;
    try {
      await appendStopRecord({
        sessionManager: this._sessionManager,
        eventBus: this._eventBus,
        sessionId: args.sessionId,
        input: {
          reason: 'budget_exhausted',
          limit: verdict.limit,
          budgetScope: verdict.scope,
          budgetPeriod: verdict.period,
          budgetUsed: verdict.used,
          ...(verdict.currency ? { budgetCurrency: verdict.currency } : {}),
          turnId: args.turnId,
          streamId: args.streamId,
          ...(args.providerName ? { provider: args.providerName } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(args.agentRole ? { agentRole: args.agentRole } : {}),
        },
        dedupeKey: args.streamId,
        obfuscate: (m) => this.obfuscateUserMessageForHistory(args.sessionId, m),
      });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось записать причину остановки (budget_exhausted): `
          + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      await this._sessionManager.mutateMeta(args.sessionId, (meta) => {
        meta.status.queueStopped = true;
        meta.status.queueStoppedAt = nowISO();
      }, { touchUpdatedAt: false });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось остановить очередь после исчерпания бюджета: `
          + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async _markTurnUserMessage(
    sessionId: string,
    message: Message,
    turnId: string,
  ): Promise<void> {
    if (message.role !== MessageRole.USER) return;
    try {
      // ADR-118 §10: метка хода в `currentStream` — UI восстанавливает ход
      // после перезагрузки страницы (`current_stream.turn_id` в DTO).
      // `shouldWrite` — только при реальной смене метки: иначе безобидный
      // повторный вход переписывал бы строку сессии впустую.
      await this._sessionManager.mutateMeta(sessionId, (meta) => {
        if (!meta.currentStream || meta.currentStream.turnId === turnId) return false;
        meta.currentStream.turnId = turnId;
        return true;
      }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });

      // Реплику с уже проставленным turnId не перезаписываем (повторный вход в
      // тот же ход) — метка `currentStream` при этом обновляется.
      if (message.turnId) return;
      const marked = await this._sessionManager.mutateMessage(sessionId, message.id, (target) => {
        if (target.turnId) return false;
        target.turnId = turnId;
        return true;
      }, { touchUpdatedAt: false });
      // В памяти — как раньше: метка появляется только у реально записанной
      // реплики (`found:false` — сообщения нет, объект не трогаем).
      if (marked.found && marked.value) message.turnId = turnId;
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось проставить turnId реплике пользователя: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Этап 1 roadmap 0.13 (блок 3): снять открытые вопросы **этого хода**.
   *
   * Вопросы других ходов не трогаем (фильтр по `turnId`): снятие вопроса
   * соседнего хода сломало бы его ожидание ответа. Ошибки не роняют ход.
   */
  private async _cancelTurnQuestions(sessionId: string, turnId: string): Promise<void> {
    const service = this._questionService;
    if (!service) return;
    try {
      const pending = await service.listPending(sessionId);
      for (const record of pending) {
        if (record.turnId !== turnId) continue;
        try {
          await service.cancel(record.id, 'turn_ended');
        } catch {
          // Уже закрыт (ответ пришёл гонкой) — не мешает.
        }
      }
    } catch (err) {
      warning('ORCHESTRATOR', `Не удалось снять вопросы хода: ${String(err)}`);
    }
  }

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
    const deps = this._subagentResumeDeps();
    const { child, parent } = await validateSubagentResume(deps, childSessionId);
    // ADR-071 §2.1: resumed-саб-агент наследует MCP-скоуп родительской сессии.
    deps.mcpServers = await this._resolveActiveMcpServers(parent);

    // Блокировка, маркер `currentStream` и cancel-токен — общий шов с
    // доигрыванием открытых `task`-вызовов (ADR-155 п. 4): второй копии
    // порядка «захват → маркер → снятие» быть не должно.
    const run = await this._beginSubagentResumeRun({
      childSessionId,
      parentSessionId: parent.id,
      parentProjectId: parent.projectId ?? null,
    });

    // ADR-149: смена пары прогона ребёнка — точечная правка настроек
    // (`mutateMeta`, ADR-144; `touchUpdatedAt:false` — служебная смена, время
    // сессии не двигается). Запись — только при реальном изменении.
    // Валидацию пары здесь не дублируем: резолвер провайдера в
    // `runSubagentResume` отработает и вернёт обычный failed-путь.
    const explicitProvider = opts?.provider?.trim() || undefined;
    const explicitModel = opts?.model?.trim() || undefined;
    if (explicitProvider || explicitModel) {
      try {
        await this._sessionManager.mutateMeta(childSessionId, (meta) => {
          let changed = false;
          if (explicitProvider && meta.settings.provider !== explicitProvider) {
            meta.settings.provider = explicitProvider;
            changed = true;
          }
          if (explicitModel && meta.settings.model !== explicitModel) {
            meta.settings.model = explicitModel;
            changed = true;
          }
          if (changed) {
            // ADR-148 (этап 5): кэш занятости контекста посчитан для окна
            // прежней модели — после смены пары он неверен (замер чужой
            // модели против нового окна). Сброс — в той же точечной мутации
            // (ADR-144); DTO `context_usage` пересчитается по новой модели.
            delete meta.contextTokens;
            delete meta.contextWindow;
          }
          return changed;
        }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
      } catch {
        // Правка настроек не удалась — продолжаем с прежней парой (резолвер
        // провайдера возьмёт фактическую).
      }
    }

    const freshChild = (await this._sessionManager.getSession(childSessionId)) ?? child;

    void runSubagentResume(deps, {
      child: freshChild,
      parent,
      streamId: run.streamId,
      abortSignal: run.abortSignal,
      // ADR-149: указания для ребёнка (текст) — обычное user-сообщение
      // в его истории; без текста — служебный маркер resume.
      ...(opts?.prompt !== undefined ? { prompt: opts.prompt } : {}),
    })
      .catch((err) => {
        warning('ORCHESTRATOR', `subagent resume failed: ${err instanceof Error ? err.message : String(err)}`);
        this._eventBus.publish(childSessionId, 'stream.error', {
          stream_id: run.streamId,
          error: String(err),
          error_type: 'resume_failed',
          can_retry: false,
        });
      })
      .finally(() => run.finish());

    return {
      status: 'started',
      child_session_id: childSessionId,
      parent_session_id: parent.id,
      stream_id: run.streamId,
    };
  }

  /**
   * ADR-149/ADR-155: подготовка resume-прогона дочерней сессии — атомарный
   * захват блокировки, маркер `currentStream` (UI видит идущий resume, сессия
   * abort-совместима) и cancel-токен.
   *
   * Шов **один** на все resume-пути: «Продолжить» (`startSubagentResume`),
   * авто-возобновление и доигрывание открытых `task`-вызовов
   * (`replayOpenTaskCalls`). Копии расходились бы в порядке «снять маркер —
   * освободить блокировку», а разъехавшийся маркер оставляет сессию «занятой».
   *
   * `finish` идемпотентен: снимает **свой** маркер (в сессии мог начаться новый
   * ход с другим `streamId`), освобождает блокировку и уведомляет UI родителя об
   * изменениях workspace (resume-ребёнок пишет файлы/git/shell — как свежий
   * `task`).
   */
  private async _beginSubagentResumeRun(params: {
    childSessionId: string;
    parentSessionId: string;
    parentProjectId: string | null;
  }): Promise<SubagentResumeRun> {
    const { childSessionId, parentSessionId, parentProjectId } = params;
    const streamId = generateStreamId();
    const processId = `resume:${streamId}`;

    // Атомарный захват — защита от гонки параллельных resume-запросов
    const acquired = await this._sessionManager.acquireLock(childSessionId, processId);
    if (!acquired) {
      throw new SubagentResumeError('LOCKED', sm('task.resume_locked', { id: childSessionId }));
    }

    // currentStream — маркер активности для UI и abort-механики. Точечная
    // метамутация без `touchUpdatedAt`: маркер служебный, время изменения
    // сессии не сдвигается (паритет с прежним `saveSession`).
    try {
      await this._sessionManager.mutateMeta(childSessionId, (meta) => {
        meta.currentStream = {
          streamId,
          // ADR-118 §10: id хода в UI ребёнка (совпадает с `turn.started` цикла).
          turnId: childSessionId,
          message: sm('task.resume_marker'),
          agentRole: meta.settings.agentRole,
          startedAt: nowISO(),
          cancelled: false,
          // Владелец маркера — процесс инстанса (recovery после рестарта).
          owner: this._sessionManager.instanceId,
        };
      }, { touchUpdatedAt: false });
    } catch (err) {
      // Маркер не выставлен — блокировку держать незачем: иначе при сбое записи
      // сессия осталась бы «занятой» навсегда.
      await this._sessionManager.releaseLock(childSessionId, processId).catch(() => false);
      throw err;
    }

    // Отмена: orchestrator.cancel(streamId) → resumeAbort.abort() →
    // runSubagent видит отмену (стрим + backoff-пауза) → finishAborted.
    const resumeAbort = new AbortController();
    const cancelToken: CancellationToken = {
      cancelled: false,
      cancel: () => {
        cancelToken.cancelled = true;
        resumeAbort.abort();
      },
    };
    this.registerCancelToken(streamId, cancelToken);
    // «Ход → сессия»: resume-прогон тоже ход ребёнка — без записи `cancelAll`
    // не знал бы его сессию, а маркер `currentStream` остался бы после
    // остановки инстанса (снимается в `finish`).
    this._streamSessions.set(streamId, childSessionId);

    let finished = false;
    const finish = async (): Promise<void> => {
      if (finished) return;
      finished = true;
      // Resume-саб-агент писал файлы/git/shell — сообщаем UI об изменениях
      // workspace родительской сессии (как свежий `task`). Публикуем всегда,
      // даже при частичном/ошибочном прогоне: файлы могли измениться, а
      // лишний refresh безопасен (UI игнорирует `project_id: null`).
      this._eventBus.publish(parentSessionId, 'fs.changed', {
        session_id: parentSessionId,
        project_id: parentProjectId,
        scope: 'all',
        tool: 'task_resume',
      });
      this.unregisterCancelToken(streamId);
      this._streamSessions.delete(streamId);
      try {
        // Снимаем только свой маркер (ADR-118 §10): в сессии мог уже
        // начаться новый ход с другим `streamId`. Условие — внутри мутатора
        // (решение по свежему документу), запись — только при реальном
        // изменении; `touchUpdatedAt:false` — маркер служебный.
        await this._sessionManager.mutateMeta(childSessionId, (meta) => {
          if (meta.currentStream && meta.currentStream.streamId !== streamId) return false;
          const changed = meta.currentStream !== undefined || meta.retry !== undefined;
          meta.currentStream = undefined;
          // Прогон завершён — состояние ретрая (если было) неактуально.
          meta.retry = undefined;
          return changed;
        }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
      } catch { /* сессия могла быть удалена */ }
      try {
        await this._sessionManager.releaseLock(childSessionId, processId);
      } catch { /* ignore */ }
    };

    return { streamId, abortSignal: resumeAbort.signal, finish };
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
    if (this._replayInFlight.has(sessionId)) {
      warning('ORCHESTRATOR', `доигрывание вызовов ${sessionId} уже идёт — запрос пропущен`);
      return { resumed: 0, failed: 0, tombstoned: 0 };
    }
    this._replayInFlight.add(sessionId);
    try {
      return await resumeOpenTaskCalls({
        sessionManager: this._sessionManager,
        eventBus: this._eventBus,
        sessionId,
        resumeChild: (childSessionId) => this._replayChildResume(sessionId, childSessionId),
        // ADR-155 (аддендум B2): вызов с durable-ожиданием подтверждения boot не
        // закрывает — его закроет резолвер начала хода (`approved` → исполнение,
        // `denied` → отказ, не решено → ждёт). Истёкшее ожидание — отказ, а не
        // tombstone: гейт до исполнения означает, что инструмент не исполнялся.
        // Записи читаются **одной картой** на проход (а не поиском на каждый вызов).
        loadPendingApprovals: () => this._approvalManager.listByCallId(sessionId),
        dropPendingApproval: (approvalId) => this._approvalManager.removeRestored(approvalId),
      });
    } finally {
      this._replayInFlight.delete(sessionId);
    }
  }

  /**
   * Возобновление ребёнка в рамках доигрывания вызова: полный проход resume с
   * **ожиданием** итога (в отличие от фонового `startSubagentResume`).
   *
   * Возвращает результат вызова или `null` — «доиграть не удалось» (turn-repair
   * закроет вызов error-конвертом `task.resume_failed` с `resume_failed: true`).
   * Наружу ничего не бросает: доигрывание — часть восстановления, его сбой не
   * должен ломать boot или ручной повтор.
   */
  private async _replayChildResume(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<ToolCallResult | null> {
    const deps = this._subagentResumeDeps();

    // 1. Валидация: ребёнок существует, он дочерний, родитель жив, ребёнок
    // свободен (`currentStream`/`blocked`). Занят — доигрывать нечего: его
    // результат придёт своим путём, а вызов закроется error-конвертом.
    let validated: ValidatedResume;
    try {
      validated = await validateSubagentResume(deps, childSessionId);
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `доигрывание вызова: ребёнок ${childSessionId} не продолжается — ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    const { child, parent } = validated;
    // ADR-071 §2.1: resumed-саб-агент наследует MCP-скоуп родительской сессии.
    deps.mcpServers = await this._resolveActiveMcpServers(parent);

    // 2. Бюджет `recovery` — та же политика, что у boot-восстановления: попытка
    // хода ребёнка считается (иначе авто-цикл «рестарт → доигрывание» не
    // ограничен). Сбой записи счётчика прогон не блокирует: от петли рестартов
    // защищает crash-loop инстанса, а не эта запись.
    try {
      await recordRecoveryAttempt(this._sessionManager, childSessionId);
    } catch { /* счётчик не записан — доигрывание продолжаем */ }

    // 3. Блокировка + маркер активности — тот же шов, что у «Продолжить».
    let run: SubagentResumeRun;
    try {
      run = await this._beginSubagentResumeRun({
        childSessionId,
        parentSessionId: parent.id,
        parentProjectId: parent.projectId ?? null,
      });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `доигрывание вызова: ребёнок ${childSessionId} занят или недоступен — ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }

    try {
      // 4. Ожидание итога: результат ребёнка станет результатом **своего**
      // tool-вызова (ADR-155 п. 4) — итог-конверт собирает общий хелпер.
      const resumed = await runSubagentResume(deps, {
        child,
        parent,
        streamId: run.streamId,
        abortSignal: run.abortSignal,
      });
      const envelope = buildResumeEnvelope({ childSessionId: child.id, resumed });
      return { content: envelope.content, metadata: envelope.metadata };
    } catch (err) {
      // Непредвиденная ошибка (не `SubagentResumeError` — его resume-путь
      // возвращает статусом `failed`): вызов закрывается error-конвертом,
      // наружу не бросаем.
      const reason = err instanceof Error ? err.message : String(err);
      warning('ORCHESTRATOR', `доигрывание вызова ${childSessionId} завершилось ошибкой: ${reason}`);
      const envelope = buildResumeFailureEnvelope({
        childSessionId: child.id,
        reason: sm('task.resume_failed', { type: 'resume', error: reason }),
      });
      return { content: envelope.content, metadata: envelope.metadata };
    } finally {
      await run.finish();
    }
  }

  /** Зависимости resume из приватных резолверов оркестратора. */
  private _subagentResumeDeps(): SubagentResumeDeps {
    return {
      sessionManager: this._sessionManager,
      eventBus: this._eventBus,
      agentRegistry: this._agentRegistry ?? ({ get: () => undefined } as unknown as AgentRegistry),
      toolRegistry: this._toolRegistry ?? undefined,
      // ADR-155 (аддендум B1/B2): восстановление открытых вызовов resumed-ребёнка
      // идёт теми же резолверами — вопрос по durable-записи, подтверждение по
      // durable-ожиданию (хранилище то же, что у менеджера ожиданий).
      questionService: this._questionService ?? undefined,
      pendingApprovalRepository: this._pendingApprovalRepository ?? undefined,
      grantRestoredSessionAllow: async (input: GrantRestoredSessionAllowInput) => {
        const target = await this._sessionManager.getSession(input.sessionId);
        if (!target) throw new Error(`Session ${input.sessionId} not found`);
        await this._grantRestoredSessionAllow(target, input.record);
      },
      contextConfig: this._contextConfig ?? undefined,
      contextOptimizer: this._optimizer ?? undefined,
      // ADR-119: авто-компактификация дочерней сессии в resume-прогоне —
      // тот же шов сохранения резюме, что у обычного `task`.
      saveSummary: createCompressionSummarySaver(this._saveAssistantMessage.bind(this)),
      routerConfig: this._routerConfig ?? undefined,
      securityConfig: this._securityConfig,
      permissionConfig: this._permissionConfig,
      // Предохранитель по объёму промпта resumed-саб-агента (как у `task`).
      subagentMaxInputTokens: this._getSubagentMaxInputTokens?.() ?? this._subagentMaxInputTokens,
      // ADR-070 §2.9.1: dependency-гейт и `[НЕДОСТУПНЫЕ ТУЛЫ]` resumed-саб-агента.
      runtimeDeps: this._runtimeDeps,
      shellPolicy: this._getProtectedPaths() ?? undefined,
      protectedPaths: this._getProtectedPaths() ?? undefined,
      protectedPathsEnabled: this._getProtectedPathsEnabled(),
      // ADR-070: live-стоимость resumed-саб-агента тем же загрузчиком цен.
      modelPriceLoader: this._modelPriceLoader ?? undefined,
      // ADR-102: aux-расход (fork summary) — в аналитику дочерней сессии.
      analytics: this._analytics ?? undefined,
      // ADR-071: калиброванный chars-per-token resumed-саб-агента.
      loadTokenRatio: (model) => this._loadTokenRatio(model),
      // ADR-115: единственный шов доставки медиа — resumed-прогон ребёнка
      // собирает свой запрос сам (своя модель/язык/каталог), правила доставки
      // (aux-модели, сжатие, материализация) берёт здесь.
      prepareRequestMedia: (messages, target) => this._prepareRequestMedia(messages, undefined, target),
      // ADR-126 §5: каталог скиллов resumed-саб-агенту + тул `skill`.
      skillRuntime: this._skillRuntime ?? undefined,
      // ADR-075/ADR-076: проектные зависимости resumed-саб-агента — те же, что у
      // обычного пути `task` (проектные тулы, workspace-политика, SSH-окружение).
      projectStore: this._projectStore ?? undefined,
      // Онбординг: resumed-саб-агент получает тот же profilesStore для `profile_update`.
      profilesStore: this._profilesStore ?? undefined,
      workspacesRoot: this._workspacesRoot,
      sshKeyStore: this._sshKeyStore ?? undefined,
      gitService: this._gitService,
      // ADR-076: таймауты git-тулов по классу операции (локальные/сетевые).
      ...(this._gitLocalTimeoutMs !== undefined
        ? { gitLocalTimeoutMs: this._gitLocalTimeoutMs }
        : {}),
      ...(this._gitNetworkTimeoutMs !== undefined
        ? { gitNetworkTimeoutMs: this._gitNetworkTimeoutMs }
        : {}),
      // Общий предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`).
      ...(this._toolOutputLimits !== undefined
        ? { toolOutputLimits: this._toolOutputLimits }
        : {}),
      workspaceManaged: this._workspaceManaged,
      getWorkspaceOutsideRootPolicy: this._getWorkspaceOutsideRootPolicy ?? undefined,
      // ADR-069 §7: резолвим проектные инструкции для ребёнка в оркестраторе
      // (в самом resume повторного резолва нет).
      getProjectInstructions: async (child, parent, workingDir) => {
        if (!parent.projectId) return undefined;
        let project: Project | null = null;
        if (this._projectStore) {
          try {
            project = await this._projectStore.load(parent.projectId);
          } catch {
            project = null;
          }
        }
        const resolved = await this._resolveProjectInstructions({
          session: child,
          project,
          workingDir,
          model: child.settings.model,
          language: child.settings.language || 'ru',
        });
        return resolved?.content;
      },
      // Пара прогона — из клона настроек ребёнка; sampling агента — overrides.
      getProvider: (child, overrides) => this._getProvider(
        child.settings.provider || '',
        child,
        child.settings.reasoningLevel,
        { topP: overrides?.topP, topK: overrides?.topK },
      ),
      getWorkingDir: (child) => this._resolveWorkingDir(child),
      // ADR-075: workspace-гейт resumed-саб-агента — по проекту дочерней сессии.
      getWorkspaceReady: async (child) => (await this._resolveProjectWorkspace(child)) !== null,
      // Режим doom-loop (`llm.doomLoop.mode`): resumed-прогон ведёт себя так же,
      // как обычный — в `hard` он тоже останавливается с причиной `internal`.
      doomLoopMode: this._doomLoopMode,
    };
  }

  private _debugSystemMessageDeps(): DebugSystemMessageDeps {
    return {
      getProvider: (providerName, session, reasoningLevel) =>
        this._getProvider(providerName, session, reasoningLevel),
      cancellationTokens: this._cancellationTokens,
      // ADR-150: debug-эхо — вспомогательный LLM-вызов: ход пользователя он
      // не останавливает, поэтому durable-запись причины остановки не пишется.
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        this._handleLlmFailure(sessionId, streamId, error, attempt, ctx, { stopRecord: false }),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        this._estimatePromptChars(messages, systemPrompt, tools),
      computeMessageCost: (model, usage) => this._computeMessageCost(model, usage),
      saveAssistantMessage: this._saveAssistantMessage.bind(this),
      sessionManager: this._sessionManager,
    };
  }

  private async _handleDebugSystemMessage(
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    debugCollector: DebugCollector,
    streamId: string,
    reasoningLevel?: ReasoningLevel,
    attempt?: number,
  ): Promise<ProcessMessageResult> {
    return handleDebugSystemMessageFn(
      session, message, signal, publishChunk, debugCollector, streamId,
      reasoningLevel, attempt, this._debugSystemMessageDeps(),
    );
  }

  private _summarizationDeps(): SummarizationDeps {
    return {
      optimizer: this._optimizer,
      cancellationTokens: this._cancellationTokens,
      // ADR-150: сжатие контекста — вспомогательный LLM-вызов: провал сжатия
      // не останавливает ход пользователя, поэтому durable-запись причины
      // остановки не пишется (иначе она съела бы ключ дедупликации хода).
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        this._handleLlmFailure(sessionId, streamId, error, attempt, ctx, { stopRecord: false }),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        this._estimatePromptChars(messages, systemPrompt, tools),
      computeMessageCost: (model, usage) => this._computeMessageCost(model, usage),
      saveAssistantMessage: this._saveAssistantMessage.bind(this),
      sessionManager: this._sessionManager,
      eventBus: this._eventBus,
    };
  }

  private async _handleSummarization(
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    debugCollector: DebugCollector,
    streamId: string,
    attempt?: number,
  ): Promise<ProcessMessageResult> {
    return handleSummarizationFn(
      session, message, signal, publishChunk, debugCollector, streamId,
      attempt, this._summarizationDeps(),
    );
  }

  /** Зависимости routing/gateway (ADR-095 шаг 6a: заглушка для делегаций). */
  private _routingDeps(): RouteProviderDeps {
    return {
      providerLoader: this._providerLoader,
      optimizer: this._optimizer,
      router: this._router,
      // ADR-156: модель-группа (балансир) — резолв варианта на границе хода и
      // фиксация фактической пары в настройках сессии.
      ...(this._resolveModelGroupVariant
        ? { resolveModelGroupVariant: this._resolveModelGroupVariant }
        : {}),
      // ADR-156: реестр опробованных вариантов — повтор шага уходит на следующий живой.
      ...(this._modelGroupAttempts ? { modelGroupAttempts: this._modelGroupAttempts } : {}),
      applyModelPair: (args) => this._applySessionModelPair(args),
      // Thinking-модели DeepSeek: явный override из каталога моделей.
      ...(this._resolveModelCompatibility
        ? { resolveModelCompatibility: this._resolveModelCompatibility }
        : {}),
      // Каталог для резолва половины пары агента («модель без провайдера»).
      ...(this._resolveModelProviders
        ? { resolveModelProviders: this._resolveModelProviders }
        : {}),
      ...(this._resolveModelMaxOutputTokens
        ? { resolveModelMaxOutputTokens: this._resolveModelMaxOutputTokens }
        : {}),
      defaultMaxOutputTokens: this._defaultMaxOutputTokens,
      gateway: {
        gatewayConfig: this._gatewayConfig,
        gatewayPatternStore: this._gatewayPatternStore,
        obfMapStore: this._obfMapStore,
        // PROP-145 (шаг 4a): значения vault в guard + ссылки вместо значений.
        secretValues: this._secretValues,
        // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
        secretAutoCapture: this._secretAutoCapture,
        gatewayAudit: this._gatewayAudit,
        gatewayRateLimiter: this._gatewayRateLimiter,
        gatewayPayloadLogPath: this._gatewayPayloadLogPath,
        metrics: this._metrics ?? undefined,
        filters: this._llmFilters,
        // Планировщик обращений к провайдерам (п.9): один реестр на процесс.
        ...(this._loadRegistry ? { loadRegistry: this._loadRegistry } : {}),
        // ADR-156: исход вызова — в окно здоровья вариантов модель-групп.
        ...(this._modelGroupHealth ? { modelGroupHealth: this._modelGroupHealth } : {}),
      },
    };
  }

  private _getProvider(
    providerName: string,
    session: Session,
    reasoningLevel?: ReasoningLevel,
    overrides: ProviderOverrides = {},
  ) {
    return getProvider(providerName, session, reasoningLevel, this._routingDeps(), overrides);
  }

  /**
   * Размер контекстного окна модели: приоритет у сохранённого значения
   * (ModelConfig.contextWindow через оптимизатор), иначе справочник.
   */
  private _resolveModelContextWindow(modelName: string): number {
    return resolveModelContextWindow(modelName, this._optimizer);
  }

  /**
   * Требует ли модель обязательного reasoning (adaptive thinking в том же
   * `max_tokens`).
   *
   * Источник ровно тот же, что у создания провайдера
   * (`routing.ts: callMaxOutputTokens`): явное значение модели в каталоге →
   * явное значение провайдера → эвристика протокола/хоста. Нужен везде, где
   * считается резерв под вывод (предохранитель окна, pre-flight приёма
   * сообщения): reasoning-пол `REASONING_MIN_OUTPUT_TOKENS` — часть резерва, и
   * без него `allowLimit` завышается.
   */
  private _resolveRequiresReasoning(providerName: string, modelName: string): boolean {
    const providerConfig = this._providerLoader(providerName);
    if (!providerConfig) return false;
    try {
      return resolveProviderCompatibility({
        type: providerConfig.type,
        name: providerConfig.name,
        url: providerConfig.baseUrl,
        model: modelName,
        compatibility: this._resolveModelCompatibility?.(providerName, modelName)
          ?? providerConfig.compatibility,
      }).requireReasoning;
    } catch {
      // Эвристика сломаться не должна, но резерв без пола — не повод падать.
      return false;
    }
  }

  /**
   * Резерв под вывод для проверки окна — единый расчёт для предохранителя в
   * шаге цикла и для pre-flight приёма сообщения.
   *
   * В шаге цикла есть только оценка промпта (точный `usage` предыдущего вызова
   * — забота провайдера), поэтому `inputMeasuredTokens` не передаётся.
   * `requireReasoning` обязателен: у reasoning-модели пол
   * `REASONING_MIN_OUTPUT_TOKENS` входит в фактический `max_tokens` запроса, и
   * `allowLimit` без него завышается ровно на эту разницу.
   */
  private _resolveContextFitReserve(args: {
    session: Pick<Session, 'settings'>;
    providerName: string;
    modelName: string;
    windowTokens: number;
    estimatedTokens: number;
  }): number {
    return resolveMaxOutputTokens({
      sessionMax: args.session.settings.maxTokens,
      modelMax: this._resolveModelMaxOutputTokens?.(args.providerName, args.modelName),
      configMax: this._defaultMaxOutputTokens,
      requireReasoning: this._resolveRequiresReasoning(args.providerName, args.modelName),
      ...(args.windowTokens > 0 ? { contextWindow: args.windowTokens } : {}),
      ...(args.estimatedTokens > 0 ? { inputEstimatedTokens: args.estimatedTokens } : {}),
    });
  }

  /**
   * Pre-flight проверка объёма промпта относительно окна модели — **единый
   * шов** (`assertContextFits`) для приёма сообщения (`POST /sessions/:id/prompt`)
   * и страховки на старте хода.
   *
   * Оценка: база — либо готовая (`estimatedTokens` — вызывающий уже посчитал
   * по истории), либо кэш занятости сессии (`contextTokens`, ADR-148 этап 5:
   * то же значение `estimatePromptTokens`, записанное в конце хода), плюс
   * оценка новых символов сообщения тем же chars-per-token, что у промпта
   * (`estimateTokens`).
   *
   * Блокировка — только реальное превышение по окну ИЗ КАТАЛОГА и только при
   * политике `enforce` (решение владельца); «примерное» окно не блокирует.
   */
  async checkContextFit(input: {
    session: Pick<Session, 'settings' | 'contextTokens'>;
    /** Готовая оценка промпта (токены) — если посчитана по истории. */
    estimatedTokens?: number;
    /** Дополнительные символы нового сообщения (оценка `chars / ratio`). */
    incomingChars?: number;
  }): Promise<ContextFitResult> {
    const policy = this._contextWindowPolicy?.() ?? 'warn';
    const modelName = input.session.settings.model ?? '';
    const providerName = input.session.settings.provider ?? '';
    const windowInfo = resolveContextWindowInfo(this._optimizer, modelName);

    let estimatedTokens = input.estimatedTokens ?? input.session.contextTokens ?? 0;
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) estimatedTokens = 0;
    const incomingChars = input.incomingChars ?? 0;
    if (incomingChars > 0) {
      const ratio = await this._resolveTokenRatio(modelName);
      estimatedTokens += estimateTokens(incomingChars, ratio);
    }

    const reserveTokens = this._resolveContextFitReserve({
      session: input.session,
      providerName,
      modelName,
      windowTokens: windowInfo.windowTokens,
      estimatedTokens,
    });

    return assertContextFits({
      policy,
      estimatedTokens,
      windowTokens: windowInfo.windowTokens,
      reserveTokens,
      windowSource: windowInfo.windowSource,
      ...(modelName ? { model: modelName } : {}),
    });
  }

  /**
   * Ручная компактизация контекста сессии (`POST /sessions/:id/context/compact`).
   *
   * Вызов **не отправляет сообщение** и не начинает ход: это служебная
   * операция обслуживания контекста (кнопка «Сжать контекст»). Работа идёт
   * через тот же `forceCompression`, что у overflow-восстановления — второго
   * пути сжатия не появляется.
   *
   * После успеха: кэш занятости (`contextTokens`/`contextWindow`, ADR-148 этап
   * 5) обновляется точечной мутацией метаданных и в канал сессии уходит
   * `session.updated` **без истории** (инвариант 27) — иначе DTO показывал бы
   * до-сжатый уровень до финализации следующего хода.
   *
   * Ошибки сжатия (нечего сжимать, выключенный режим, недоступный провайдер,
   * обрезка лимитом вывода) — не 500: возвращается штатный ответ с
   * `compressed: false` и машинной причиной.
   */
  async compactSessionContext(sessionId: string): Promise<{
    compressed: boolean;
    before_tokens?: number;
    after_tokens?: number;
    reason?: string;
  }> {
    const optimizer = this._optimizer;
    if (!optimizer) return { compressed: false, reason: 'unavailable' };

    const session = await this._sessionManager.getSession(sessionId);
    if (!session) return { compressed: false, reason: 'not_found' };

    const beforeUsage = computeContextUsage(optimizer, session);
    // M4: выключенный режим сжатия — честная причина, без вызова LLM.
    if (!optimizer.effectiveMode(session)) {
      return { compressed: false, before_tokens: beforeUsage.tokens, reason: 'mode_disabled' };
    }

    try {
      const result = await forceCompression(
        session,
        {
          optimizer,
          sessionManager: this._sessionManager,
          eventBus: this._eventBus,
          saveSummary: createCompressionSummarySaver(this._saveAssistantMessage.bind(this)),
        },
        { reason: 'manual' },
      );

      const afterUsage = computeContextUsage(optimizer, result.session);
      // ADR-148 этап 5: кэш занятости — точечная мутация метаданных (ADR-144),
      // значения те же, что у `context_usage` в DTO (`computeContextUsage`).
      await this._sessionManager.mutateMeta(sessionId, (s) => {
        s.contextTokens = afterUsage.tokens;
        // `estimated` — окно модели неизвестно: в кэш пишем `0` (= неизвестно),
        // и DTO снова отдаст фолбэк-оценку и `estimated: true`.
        s.contextWindow = afterUsage.estimated ? 0 : afterUsage.limit;
      }, { touchUpdatedAt: false });

      // Инвариант 27: занятость контекста видна другому клиенту — сводка без
      // истории (`SUMMARY_SERIALIZE_OPTS` = `includeMessages: false`).
      const meta = await this._sessionManager.getSessionMeta(sessionId);
      if (meta) {
        this._eventBus.publish(
          sessionId,
          'session.updated',
          serializeSession(meta, SUMMARY_SERIALIZE_OPTS),
        );
      }

      return { compressed: true, before_tokens: beforeUsage.tokens, after_tokens: afterUsage.tokens };
    } catch (e) {
      // Штатный ответ вместо 500: «сжать нечего», гонка с авто-сжатием,
      // недоступный провайдер — ожидаемые исходы ручной операции.
      const reason = compressionFailureReason(e);
      warning(
        'CONTEXT',
        `Manual compaction failed (${reason}): ${e instanceof Error ? e.message : String(e)}`,
      );
      return { compressed: false, before_tokens: beforeUsage.tokens, reason };
    }
  }

  /**
   * Публикует context.limit_warning, когда оценка токенов контекста достигла
   * порога (CONTEXT_LIMIT_WARNING_PERCENT) от окна модели. Уведомление не
   * блокирует вызов LLM — это fire-and-forget сигнал для UI.
   */
  private _publishContextLimitWarning(sessionId: string, modelName: string, messages: Message[]): void {
    if (!this._optimizer) return;
    const contextWindow = this._resolveModelContextWindow(modelName);
    if (!(contextWindow > 0)) return;

    const estimatedTokens = this._optimizer.estimateTokens(messages);
    if (estimatedTokens <= 0) return;

    const percent = Math.round((estimatedTokens / contextWindow) * 100);
    if (percent >= CONTEXT_LIMIT_WARNING_PERCENT) {
      this._eventBus.publish(sessionId, 'context.limit_warning', {
        percent,
        context_window: contextWindow,
        estimated_tokens: estimatedTokens,
      });
    }
  }

  /**
   * ADR-036: оборачивает провайдер в GatewayProvider с привязкой к сессии.
   * Если gateway выключен — возвращает провайдер как есть (обратная совместимость).
   */
  private _wrapWithGateway(provider: BaseProvider, session: Session): BaseProvider {
    return wrapWithGateway(provider, session, this._routingDeps().gateway);
  }

  private _getEffectiveModel(session: Session, providerName: string): string {
    return getEffectiveModel(session, providerName, this._providerLoader);
  }

  /**
   * Выбор провайдера и модели через роутер (ADR-034).
   * Если роутер недоступен — fallback на _getProvider().
   * `overrides` — явный выбор/сэмплинг агента (см. `ProviderOverrides`).
   */
  private async _routeProvider(
    session: Session,
    message: Message,
    reasoningLevel?: ReasoningLevel,
    debugCollector?: DebugCollector,
    overrides: ProviderOverrides = {},
    routeOptions: RouteProviderOptions = {},
  ): Promise<RouteProviderResult | null> {
    return routeProvider(
      session, message, reasoningLevel, debugCollector, this._routingDeps(), overrides, routeOptions,
    );
  }

  /**
   * ADR-156: зафиксировать **фактическую** пару хода в настройках сессии.
   *
   * Группа (балансир) выбирает вариант на границе хода; в историю, счётчики и
   * события обязана попасть именно эта пара, а `settings.modelGroup` остаётся
   * id группы. Запись — точечная (`mutateMeta`, ADR-144; `touchUpdatedAt:false` —
   * служебная смена, время сессии не двигается) и только при реальном
   * изменении. Кэш занятости контекста сбрасывается: он посчитан для окна
   * прежней модели (ADR-148).
   */
  private async _applySessionModelPair(args: {
    session: Session;
    groupId: string;
    provider: string;
    model: string;
  }): Promise<void> {
    const { session, provider, model } = args;
    const changed = session.settings.provider !== provider || session.settings.model !== model;
    // Живой объект сессии обновляется всегда: остаток хода читает настройки
    // отсюда (иначе собрали бы запрос «старой» парой).
    session.settings.provider = provider;
    session.settings.model = model;
    if (!changed) return;
    try {
      await this._sessionManager.mutateMeta(session.id, (meta) => {
        meta.settings.provider = provider;
        meta.settings.model = model;
        delete meta.contextTokens;
        delete meta.contextWindow;
        return true;
      }, { touchUpdatedAt: false, shouldWrite: () => true });
    } catch (e) {
      // Правка не удалась — ход продолжается фактической парой (она уже в
      // живом объекте сессии); отказ здесь был бы хуже ответа.
      warning('ORCHESTRATOR', `не удалось сохранить пару группы ${args.groupId}: ${e}`);
    }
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
   * ADR-036: возвращает реальные значения секретов для плейсхолдеров
   * ⟦SYNTH_SECRET_N⟧ в тексте сообщения (из карты обфускации сессии).
   * Пустой объект если карты нет, плейсхолдеров нет или gateway выключен.
   */
  private async _getAssistantSecrets(sessionId: string, content: string): Promise<Record<string, string>> {
    return getAssistantSecrets(sessionId, content, this._obfMapStore);
  }

  /** Зависимости персистентности сообщений (ADR-095 шаг 6a: заглушка делегаций). */
  private _persistenceDeps(): SaveAssistantMessageDeps {
    return {
      sessionManager: this._sessionManager,
      eventBus: this._eventBus,
      obfMapStore: this._obfMapStore,
      modelPriceLoader: this._modelPriceLoader,
      analytics: this._analytics ?? undefined,
      // ADR-115 (outbound): ссылки на объекты вложений ответа — иначе GC
      // удалит их по TTL, хотя сообщение на них ссылается.
      blobRefs: this._blobRefs ?? undefined,
    };
  }

  /**
   * ADR-104 (этап 2): обрыв генерации по запросу `interrupt`.
   *
   * Отличие от «Стоп» (`cancel`, ADR-005): ход НЕ завершается и НЕ
   * отменяется — обрывается только текущая генерация. Частичный ответ
   * сохраняется отдельным сообщением со статусом `interrupted`
   * (`metadata.interrupted`), публикуется `stream.interrupted` (а НЕ
   * `stream.cancelled`), а цикл Tool Use продолжает работу: на ближайшей
   * границе шага вплетается сообщение пользователя.
   *
   * Пары `toolUse`/`toolResult` не рвутся: прерванная генерация не дала
   * результата (вызов инструмента не выполнялся), поэтому assistant с
   * `toolCalls` в историю не пишется — «висячей» пары не возникает.
   * Результаты уже выполненных инструментов в usage/аналитику прерванного
   * сообщения НЕ включаются: ход продолжается, их usage посчитает итоговое
   * сообщение хода (иначе — двойной счёт).
   */
  private async _handleInterruptedGeneration(args: {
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
  }): Promise<void> {
    const {
      session, streamId, turnId, draft, content, reasoning, model, providerName, agentRole,
      usage, iteration, startedAt, promptChars, debugCollector, promptMeta, publishChunk,
      reasoningMeta, reasoningBlocks,
    } = args;

    // Частичный текст уже лежит в черновике — дожидаемся записи и заменяем её
    // финальным сообщением (без дубля в истории).
    await draft.dispose();
    const interruptedDraft = draft.ref();

    const durationMs = Date.now() - startedAt;
    // Провайдер при обрыве не отдаёт usage — оцениваем best-effort (как при
    // отмене): input — из размера промпта, output — из накопленного текста.
    const estimated = this._estimateUsage(usage, promptChars, content.length);
    const cost = this._computeMessageCost(model, estimated.usage);

    // Пустой ответ без черновика — сообщение не создаём (иначе в истории
    // появится пустой assistant). Событие `stream.interrupted` всё равно
    // публикуется — ход продолжается.
    if (content || interruptedDraft) {
      await this._saveAssistantMessage(
        session.id, content, streamId, agentRole,
        estimated.usage, model, reasoning, debugCollector,
        // `isCancelled = false`: прерывание — не отмена хода (ADR-005 «Стоп»).
        false, providerName,
        MessageRole.ASSISTANT, undefined, false,
        // `toolResults` не передаём — итоговое сообщение хода посчитает их usage.
        undefined, undefined, undefined, undefined,
        {
          // Маркер прерванной генерации (ADR-104): UI рисует его отдельным
          // бейджем, а `resolveAssistantStatus` даёт статус `interrupted`.
          [STEER_INTERRUPTED_METADATA_KEY]: true,
          duration_ms: durationMs,
          ...(estimated.estimated ? { usage_estimated: true } : {}),
        },
        promptMeta,
        cost,
        interruptedDraft ?? undefined,
        // ADR-115: медиа-частей ответа в ветке прерывания нет.
        undefined,
        // Anthropic: подпись thinking-блока прерванной генерации — ход
        // продолжается, следующий запрос обязан вернуть thinking в историю.
        reasoningMeta,
        reasoningBlocks,
        // ADR-118 §1/§5: прерванная генерация — сообщение шага (`step.finished`
        // публикуется со статусом `cancelled` ниже) и часть того же хода.
        { turnId, stepIndex: iteration, status: 'cancelled', messageId: draft.messageId() },
      );
    }

    // ADR-118 §4: прерывание генерации = шаг закрыт статусом `cancelled`
    // (замена удалённого `stream.interrupted`); ход продолжается.
    publishStepFinished(publishChunk, {
      turnId,
      stepIndex: iteration,
      messageId: draft.messageId(),
      status: 'cancelled',
      usage: estimated.usage,
      provider: providerName,
      ...(model ? { model } : {}),
      ...(cost ? { costUsd: cost.costUsd, costCurrency: cost.currency } : {}),
      ...(agentRole ? { agentRole } : {}),
    });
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

  /**
   * ADR-104: применить очередь инъекций (steering) на границе шага.
   *
   * Вызывается в начале итерации цикла Tool Use — МЕЖДУ шагами: результаты
   * инструментов предыдущей итерации к этому моменту уже дописаны в
   * `currentMessages`, поэтому пары `toolUse`/`toolResult` не рвутся и модель
   * получает цепочку инструментов без «висячих» вызовов.
   *
   * Инъекция персистится как обычное user-сообщение с `metadata.steer=true`
   * (автор, время) — значит, она видна в истории и попадает в LLM-контекст
   * следующих ходов штатно. Текущий ход получает её через `currentMessages`.
   */
  private async _applySteerInjections(
    session: Session,
    currentMessages: LLMMessage[],
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    agentRole: string | undefined,
    author: string,
    streamId: string,
    turnId?: string,
  ): Promise<void> {
    // Общая точка применения инъекций (ADR-104) — её же использует цикл
    // саб-агента (`engine/tools/task/run-cycle.ts`): семантика инъекции
    // (лимит, порядок, маркеры, payload событий) не должна расходиться
    // между основной сессией и дочерней.
    //
    // ADR-118 §4: `message.injected` удалён без dual-emit — материализация
    // сообщения в истории публикуется как `message.delivered` (id, `ord`,
    // роль, автор; без текста — текст в канал сессии не уходит).
    let deliveredOrd: number | undefined;
    await applySteerInjections({
      sessionManager: this._sessionManager,
      sessionId: session.id,
      llmMessages: currentMessages,
      toLlmMessages: (message) => sessionMessagesToLlmFn([message], agentRole, author),
      persist: async (message) => {
        const stored = await this._sessionManager
          .appendMessage(session.id, message)
          .catch(() => null);
        // ADR-118 §2: `ord` — монотонный порядок записи в истории.
        deliveredOrd = stored?.ord ?? message.ord;
        // Позиция сообщения в истории (0-based) — как в `GET /:id/messages`,
        // чтобы UI мог добавить его в ленту без полной перезагрузки.
        return { index: (stored?.seq ?? message.seq) - 1 };
      },
      publishInjected: (event) => {
        publishChunk('message.delivered', {
          messageId: event.message_id,
          ord: deliveredOrd ?? 0,
          role: MessageRole.USER,
          ...(event.author ? { author: event.author } : {}),
          // ADR-118 §4 (аддитивно): ход, в который вмешались, — клиент
          // привязывает инъекцию к нему (группировка по `turn_id`).
          ...(turnId ? { turnId } : {}),
        });
      },
      publishDropped: (event) => publishChunk('steer.dropped', event),
      streamId,
    });
  }

  /**
   * Пошаговая персистентность tool-результата (шаг 2а): пишется сразу после
   * готового результата (IPI-обёртка/ленивые инструкции уже применены),
   * до `allToolCalls.push` и state-сообщений (`plan_enter`/`plan_exit` и др.),
   * чтобы порядок в истории был assistant(tool_calls) → tool → state.
   */
  private async _persistToolResult(
    sessionId: string,
    streamId: string,
    providerName: string,
    agentRole: string | undefined,
    model: string | undefined,
    toolName: string,
    toolArgs: Record<string, unknown>,
    toolCallId: string,
    toolResult: { content: string; isError?: boolean; metadata?: Record<string, unknown> },
  ): Promise<boolean> {
    // Сессия могла исчезнуть (гонка с удалением): для tool-результата это
    // диагностика, а не падение шага — мягкий `null` (`appendMessage` бросает).
    const saved = await this._sessionManager
      .appendMessage(sessionId, {
        id: generateId(),
        role: MessageRole.TOOL,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(toolResult.content)],
        content: toolResult.content,
        toolCallId,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        model,
        provider: providerName,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        agentRole,
        metadata: {
          ...(toolResult.metadata ?? {}),
          stream_id: streamId,
          tool_chain: true,
          tool_name: toolName,
          args: toolArgs,
        },
      })
      .catch(() => null);
    if (!saved) {
      // Диагностика: цепочка tool-пар могла остаться разорванной — следующий
      // ход вылечит её `recoverStreamingMessages`, но факт нужно видеть в логе.
      warning(
        'ORCHESTRATOR',
        `tool_result для вызова ${toolCallId} (${toolName}) не сохранён в истории сессии ${sessionId}`,
      );
      return false;
    }
    return true;
  }

  /**
   * ADR-118 §1: `metadata.tool_results` сообщения **шага** — вызовы этой
   * итерации (`name`/`args`/`id`/`result`/`started_at`/`completed_at`/
   * `iteration`, как в `allToolCalls`). Карточки инструментов рисуются на
   * своём шаге; в финале хода их нет (финал = последний шаг).
   *
   * Запись — **точечная** и **под локом сессии** (`withLock`, как
   * `_markTurnUserMessage`): история целиком не переписывается, поэтому
   * параллельные append/update других сообщений не теряются. Меняется
   * только `metadata.tool_results` сообщения с нужным `id`; если ничего не
   * изменилось — записи нет. Best-effort: ошибка хранилища ход не роняет.
   * Идемпотентно — повторная запись пишет тот же массив.
   *
   * Полная перезапись сессии (`saveSession`) здесь не годится: она писала бы
   * всю историю на каждом шаге (лишняя загрузка/запись) и затирала бы
   * параллельные точечные записи других сообщений.
   *
   * ⚠️ Окно между `step.finished` шага и этой записью: `step.finished` для
   * шага с вызовами публикуется **до** запуска тулов (контракт UI: карточка
   * инструмента остаётся видимой, результат приходит позже через
   * `tool_call.result` — `packages/ui/AGENTS.md`, «Чат: рендер хода»).
   * Поэтому после перезагрузки страницы в этом окне карточка тула ещё не
   * подтянута из истории — live-часть (`tool_call.result`) её показывает.
   */
  private async _persistStepToolResults(
    sessionId: string,
    messageId: string,
    toolResults: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (toolResults.length === 0) return;
    try {
      await this._sessionManager.withLock(sessionId, async (s) => {
        const target = s.messages.find((m) => m.id === messageId);
        if (!target) return;
        const current = target.metadata?.tool_results;
        // Идемпотентно: тот же набор — перезаписи нет.
        if (
          Array.isArray(current)
          && current.length === toolResults.length
          && current.every((item, index) => item === toolResults[index])
        ) {
          return;
        }
        // Точечная запись одного сообщения (порт): историю целиком не
        // переписываем — параллельные append/update не теряются.
        await this._sessionManager.updateMessage(sessionId, {
          ...target,
          metadata: { ...(target.metadata ?? {}), tool_results: toolResults },
        });
      });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось записать результаты вызовов в сообщение шага ${messageId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * ADR-070 §2.6: статус ответа по данным сохранения. Централизованно, чтобы
   * ни один путь (`_saveAssistantMessage`) не пропустил поле `metadata.status`.
   */
  private _resolveAssistantStatus(
    isCancelled: boolean,
    metadataExtra?: Record<string, unknown>,
  ): AssistantMessageStatus {
    return resolveAssistantStatus(isCancelled, metadataExtra);
  }

  private async _saveAssistantMessage(
    sessionId: string,
    content: string,
    streamId: string,
    agentRole: string | undefined,
    usage: TokenUsage,
    model: string | undefined,
    reasoning: string | undefined,
    debugCollector: DebugCollector,
    isCancelled: boolean,
    provider?: string,
    role: MessageRole = MessageRole.ASSISTANT,
    summaryOf?: number[],
    skipEvent = false,
    toolResults?: Array<Record<string, unknown>>,
    intermediateTextBlocks?: Array<{ text: string; iteration: number }>,
    qaPass?: boolean,
    qaReason?: string,
    /** Дополнительные поля metadata (например metadata.i18n фоллбек-статусов). */
    metadataExtra?: Record<string, unknown>,
    /** ADR-070 §2.4: предсказание prompt-cache; cachedTokens/validated — из usage. */
    promptMeta?: PromptMeta,
    /**
     * ADR-070 §2.6: уже посчитанная стоимость сообщения (если вызывающая сторона
     * считала её для события) — избегаем повторного `_computeMessageCost`.
     */
    precomputedCost?: ReturnType<typeof computeUsageCost>,
    /**
     * Шаг 2б: обновить существующий черновик частичного стрима вместо append.
     * ADR-118 §1: `keepContent` — «дополнить существующее сообщение» (шаг-лимит:
     * содержимое записи шага не перезаписывается).
     */
    existing?: ExistingMessageRef,
    /** ADR-115 (outbound): медиа-части ответа хода (после текста). */
    extraParts?: Part[],
    /** Anthropic: подпись thinking-блока и opaque `redacted_thinking`. */
    reasoningMeta?: { signature?: string; redacted?: string[] },
    /** Anthropic: все блоки reasoning ответа (пишутся в `parts`). */
    reasoningBlocks?: ReasoningBlockLike[],
    /**
     * ADR-118 §1/§5: ход, шаг и статус сообщения шага. Передаётся **последним**
     * аргументом — в той же позиции, что и у `persistence.saveAssistantMessage`;
     * без этого поля `Message.turnId`/`stepIndex`/`status` оставались `null`.
     */
    step?: AssistantMessageStep,
    /** ADR-102: расход хода (счётчики/аналитика) — отдельно от usage сообщения. */
    turnUsage?: TokenUsage,
    /** ADR-102: стоимость расхода хода (если уже посчитана). */
    precomputedTurnCost?: ReturnType<typeof computeUsageCost> | null,
    /** ADR-102: стоимость хода по шагам (валюта → сумма). */
    turnCostByCurrency?: Record<string, number>,
    /** ADR-102: компонентная разбивка стоимости хода для счётчиков. */
    turnCostBreakdown?: UsageCostBreakdown,
  ): Promise<string> {
    return saveAssistantMessage(
      this._persistenceDeps(),
      sessionId,
      content,
      streamId,
      agentRole,
      usage,
      model,
      reasoning,
      debugCollector,
      isCancelled,
      provider,
      role,
      summaryOf,
      skipEvent,
      toolResults,
      intermediateTextBlocks,
      qaPass,
      qaReason,
      metadataExtra,
      promptMeta,
      precomputedCost,
      existing,
      extraParts,
      reasoningMeta,
      reasoningBlocks,
      step,
      turnUsage,
      precomputedTurnCost,
      turnCostByCurrency,
      turnCostBreakdown,
    );
  }

  /**
   * Человекочитаемое описание ошибки LLM (таймаут/обрыв соединения, сетевая
   * ошибка). Для остальных ошибок — исходный текст. `i18n` — ключ ADR-041 для
   * metadata (UI локализует сам).
   */
  private _formatLlmError(error: unknown): { text: string; i18n?: ReturnType<typeof i18nMeta> } {
    return formatLlmError(error);
  }

  /** i18n-ключ по типу ошибки (ADR-041) для metadata assistant-сообщения об ошибке. */
  private _errorTypeI18n(errorType: string): ReturnType<typeof i18nMeta> | undefined {
    return errorTypeI18n(errorType);
  }

  /**
   * Единая обработка ошибки LLM-стрима основной сессии: пишет last_error в
   * user-сообщение (по stream_id), учитывает расход неудавшегося вызова как
   * aux `llm-error` (когда повтор невозможен/исчерпан) и возвращает
   * ProcessMessageResult. Assistant-сообщение об ошибке **не создаётся**
   * (решение владельца 2026-11-06): в ленте её показывает временная плашка
   * `stream.error`, после reload в истории ничего не остаётся. Публикация
   * финального исхода (stream.retry для recoverable / stream.error для
   * non-recoverable) — зона ответственности QueueProcessor, чтобы не было
   * двойной публикации stream.error. Если ошибка recoverable — session
   * разблокируется на уровне QueueProcessor после исчерпания попыток; сессия
   * не остаётся заблокированной навсегда.
   *
   * ADR-150: при терминальном исходе пишется durable-запись причины
   * остановки (`engine/stop-record.ts`) — служебное сообщение
   * `execution_stopped` в истории. `opts.stopRecord === false` отключает её
   * для вспомогательных LLM-вызовов (сжатие контекста, debug-эхо): они ход
   * пользователя **не** останавливают, и запись для них была бы ложной.
   */
  private async _handleLlmFailure(
    sessionId: string,
    streamId: string,
    error: unknown,
    attempt?: number,
    ctx?: LlmFailureContext,
    opts?: { stopRecord?: boolean },
  ): Promise<ProcessMessageResult> {
    const withStopRecord = opts?.stopRecord !== false;
    return handleLlmFailure(sessionId, streamId, error, attempt, ctx, {
      sessionManager: this._sessionManager,
      recordUsage: (input) => this._recordAuxUsage(input),
      ...(withStopRecord
        ? {
          eventBus: this._eventBus,
          obfuscate: (sid: string, message: Message) => this.obfuscateUserMessageForHistory(sid, message),
        }
        : {}),
      ...(this._llmMaxRetries !== undefined ? { globalMaxRetries: this._llmMaxRetries } : {}),
    });
  }

  /**
   * ADR-029 (chain-no-copy): эффективные правила прав сессии.
   *
   * Живой резолв по цепочке `parentId` (`resolveEffectivePermission`):
   * собственные правила сессии (гранты, `deny`-дополнения роли) поверх
   * унаследованных от родителей, `fallback` — конфиг инстанса. Копии правил
   * родителя в сессии нет, поэтому грант, выданный или отозванный у родителя,
   * виден ребёнку со следующей проверки.
   *
   * Для корневой сессии (`parentId` нет) резолв не делает ни одного чтения
   * хранилища — это обычный merge с `_permissionConfig`.
   */
  private async _effectivePermission(session: Session): Promise<PermissionConfig> {
    return resolveEffectivePermission({
      session,
      getSession: (id) => this._sessionManager.getSession(id),
      fallback: this._permissionConfig,
    });
  }

  /** Строит permission-конфиг с добавленным грантом для заданной базы правил. */
  /**
   * Shell-грант паттернами (`execute_shell: { "git status *": "allow" }`).
   * Строка `allow` (весь инструмент) не понижается; строка `deny` — грант
   * не выдаётся вовсе (запрет одобрением не перебивается).
   */
  private _applyShellAllow(
    cfg: PermissionConfig | undefined,
    patterns: string[],
  ): PermissionConfig {
    const base = cfg ?? {
      rules: { ...this._permissionConfig.rules },
      askTimeoutMs: this._permissionConfig.askTimeoutMs,
    };
    const rules = { ...base.rules };
    const current = rules.execute_shell;
    if (current !== 'allow' && current !== 'deny') {
      const existing = (typeof current === 'object' && current)
        ? { ...(current as Record<string, string>) }
        : {};
      // Строковое `ask` при конвертации в объект теряло catch-all: неодобренные
      // команды проваливались в дефолт `allow` — это шире одобренного.
      // Поэтому переносим `ask` в `'*': 'ask'`: одобренные паттерны
      // разрешены, остальные спрашиваются дальше.
      if (current === 'ask') existing['*'] = 'ask';
      for (const pattern of patterns) existing[pattern] = 'allow';
      rules.execute_shell = existing as PermissionRule;
    }
    return { ...base, rules };
  }

  private _applyToolAllow(
    cfg: PermissionConfig | undefined,
    toolName: string,
    paths: string[],
  ): PermissionConfig {
    const base = cfg ?? {
      rules: { ...this._permissionConfig.rules },
      askTimeoutMs: this._permissionConfig.askTimeoutMs,
    };
    const rules = { ...base.rules };
    if (paths.length > 0) {
      if (rules[toolName] !== 'allow') {
        const existing = (typeof rules[toolName] === 'object' && rules[toolName])
          ? { ...(rules[toolName] as Record<string, string>) }
          : {};
        for (const p of paths) existing[p] = 'allow';
        rules[toolName] = existing as PermissionRule;
      }
    } else {
      rules[toolName] = 'allow';
    }
    return { ...base, rules };
  }

  /**
   * Грант каталогом (`permission.rules.external_directory`): `'<dir>/*' → allow'`
   * и `'<dir>' → allow` (сам каталог).
   *
   * Строковый `allow` уже разрешает всё — не понижаем; строковый `deny` грантом
   * не перебивается. Существующие ключи объекта сохраняются, строковый `ask`
   * переносится в catch-all `'*': 'ask'` (как у shell-гранта), чтобы
   * неодобренные внешние пути продолжали спрашиваться.
   *
   * Точный паттерн каталога обязателен: `*` не пересекает `/`, поэтому `<dir>/*`
   * покрывает только **содержимое** каталога. Когда виновник ask'а — сам каталог
   * (`ls <dir>`, `cd <dir>`, совпадение глоба-каталог), одного `<dir>/*` не
   * хватало: человек нажимал «Разрешить в сессии», а вопрос возвращался (цикл
   * одобрений). Гранулярность гранта при этом не расширяется — разрешается
   * ровно тот каталог, который был одобрен, и его непосредственное содержимое.
   */
  private _applyDirectoryAllow(
    cfg: PermissionConfig | undefined,
    directories: readonly string[],
  ): PermissionConfig {
    const base = cfg ?? {
      rules: { ...this._permissionConfig.rules },
      askTimeoutMs: this._permissionConfig.askTimeoutMs,
    };
    const rules = { ...base.rules };
    const current = rules.external_directory;
    if (directories.length > 0 && current !== 'allow' && current !== 'deny') {
      const existing = (typeof current === 'object' && current)
        ? { ...(current as Record<string, string>) }
        : {};
      if (current === 'ask') existing['*'] = 'ask';
      for (const dir of directories) {
        const normalized = normalize(dir);
        existing[normalized] = 'allow';
        const pattern = normalized.endsWith('/') ? `${normalized}*` : `${normalized}/*`;
        existing[pattern] = 'allow';
      }
      rules.external_directory = existing as PermissionRule;
    }
    return { ...base, rules };
  }

  /**
   * ADR-029: «Разрешить в сессии» (once:false). Если у вызова есть файловые
   * параметры — одобряет КОНКРЕТНЫЕ абсолютные пути (правило-объект
   * `rules[tool] = { path: 'allow' }`), иначе (shell/task/mcp) — весь тул.
   * Если тул уже разрешён полностью ('allow') — не понижает до пути.
   *
   * Для shell-гранта `trigger` (вид ask'а + параметры виновника) задаётся
   * вызывающим, у которого есть решение permission-слоя:
   *  - `dynamic` — грант **каталогом** (`external_directory`, `<dir>/*`);
   *  - `protected`/`mutation`/`cwd` — жёсткий слой выше правил (ADR-029),
   *    грант не выдаётся вообще (`save: []`, без каталогов).
   *
   * **Без `trigger` грант для `execute_shell` не выдаётся** (fail-closed):
   * виновник неизвестен, а паттерн «на всю команду» (legacy `shellSavePatterns`)
   * шире одобренного — для `rm -rf /srv/data` это вечный `rm *`. Такой случай
   * — восстановленное после рестарта ожидание, у которого снимок trigger'а
   * отсутствует (запись старше её появления): одобрение снимает вопрос, но
   * правило в сессию не пишется. Для не-shell тулов поведение прежнее (грант
   * по путям).
   *
   * Инвариант ADR-029: грант **не** снимает `deny`, `approvalPaths`,
   * `protected`/`mutation`/`cwd` (жёсткий слой выше правил) и не расширяет
   * периметр: динамика покрывается каталогом виновника, а не всей командой.
   */
  private async _grantSessionToolAllow(
    session: Session,
    toolName: string,
    toolArgs: Record<string, unknown>,
    workingDir: string,
    trigger?: PermissionGrantTrigger,
  ): Promise<PermissionConfig> {
    const paths = extractPaths(toolName, toolArgs, workingDir);
    const isShellTool = toolName === 'execute_shell';
    const shellCommand = isShellTool && typeof toolArgs.command === 'string'
      ? toolArgs.command
      : null;
    // `execute_shell` без команды — грант не выдаём (fail-closed): правило
    // «по путям» (`_applyToolAllow` пишет ключ-путь, напр. `cwd`) permission-слой
    // для shell читает как разрешение **всех** команд в этом каталоге — это
    // шире одобренного. Штатно у shell-вызова команда есть всегда.
    if (isShellTool && shellCommand === null) {
      return session.settings.permission ?? this._permissionConfig;
    }
    // База для каталогов гранта — то же, что `shellCwd` shell-policy: `cwd`
    // тула (относительно рабочего каталога) или рабочий каталог сессии.
    const grantCwd = typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() !== ''
      ? resolvePath(toolArgs.cwd, workingDir)
      : workingDir;
    // План гранта по сегменту-виновнику (ADR-029): без trigger'а (или при
    // askKind ≠ 'dynamic') план пуст — грант не выдаётся.
    const grantPlan = shellCommand !== null
      ? shellGrantPlan(shellCommand, trigger, { cwd: grantCwd })
      : null;
    const shellPatterns = grantPlan !== null && grantPlan.patterns.length > 0
      ? grantPlan.patterns
      : null;
    const shellDirectories = grantPlan?.directories ?? [];
    // Shell-грант выдаётся ТОЛЬКО паттернами/каталогами: если команда
    // нерезолвима (`null`) или ни паттернов, ни каталогов нет,
    // `execute_shell: 'allow'` выдавать нельзя — это шире одобренного. Текущий
    // вызов уже одобрен один раз, будущие спросят снова; конфиг не меняем и
    // зря не сохраняем/паблишим.
    if (shellCommand !== null
      && (shellPatterns === null || shellPatterns.length === 0)
      && shellDirectories.length === 0) {
      return session.settings.permission ?? this._permissionConfig;
    }
    const apply = (cfg: PermissionConfig | undefined): PermissionConfig => {
      if (shellCommand === null) return this._applyToolAllow(cfg, toolName, paths);
      let next = cfg;
      if (shellPatterns !== null && shellPatterns.length > 0) {
        next = this._applyShellAllow(next, shellPatterns);
      }
      if (shellDirectories.length > 0) next = this._applyDirectoryAllow(next, shellDirectories);
      return next ?? this._permissionConfig;
    };
    // База правила читается **внутри мутатора** (`meta` — свежий документ из
    // хранилища), а не из `session`: у живого хода и у HTTP-ответа на
    // восстановленное ожидание это снимок на момент вызова. Грант от снимка
    // затирал более свежие правила — при нескольких одобрениях подряд в
    // «Сессионных одобрениях» оставался только последний пункт.
    // `touchUpdatedAt:false` — выдача разрешения не «оживляет» сессию в списках
    // (паритет с прежним `saveSession`).
    let next: PermissionConfig = session.settings.permission ?? this._permissionConfig;

    const granted = await this._sessionManager.mutateMeta(session.id, (meta) => {
      const applied = apply(meta.settings.permission);
      meta.settings = { ...meta.settings, permission: applied };
      // Настройки возвращаем из мутатора — событие несёт свежий документ.
      return { next: applied, settings: meta.settings };
    }, { touchUpdatedAt: false });
    // Паритет с прежним `withLock`+`saveSession`: отсутствие сессии — ошибка,
    // а не молчаливый пропуск гранта (вызывающий считает правило записанным).
    if (!granted.found) throw new Error(`Session ${session.id} not found`);
    next = granted.value.next;
    this._eventBus.publish(session.id, 'session.updated', {
      session_id: session.id,
      settings: granted.value.settings,
    });

    // Аудит выдачи shell-гранта больше не пишется отдельным событием
    // `action:'grant'`: решение «Разрешить в сессии» попадает в журнал решений
    // (`scope:'permission'`) одним из двух путей — по ответу пользователя
    // (`onDecision` менеджера ожиданий, `after.granted` из плана гранта),
    // либо, если ожидание разрешено переоценкой по новому правилу, — по решению
    // по правилу. Дубля `grant`+`allow` нет.

    // ADR-029: «Разрешить в сессии» для сабагентской (дочерней) сессии
    // распространяется и на родителя (parentId): путь в правиле — абсолютный
    // канонический, поэтому грант совпадёт при чтении того же файла и родителем,
    // и ребёнком. Родительский грант обновляет и effectivePermissionConfig, и
    // PermissionEvaluator при следующей обработке (сессия сохраняется в store).
    if (session.parentId) {
      const parentId = session.parentId;
      const parentGranted = await this._sessionManager.mutateMeta(parentId, (meta) => {
        const applied = apply(meta.settings.permission);
        meta.settings = { ...meta.settings, permission: applied };
        return { settings: meta.settings };
      }, { touchUpdatedAt: false });
      // Паритет с прежним `withLock`: нет родителя — ошибка (грант ребёнка уже
      // записан, но молча «половина» правила хуже явного сбоя).
      if (!parentGranted.found) throw new Error(`Session ${parentId} not found`);
      this._eventBus.publish(parentId, 'session.updated', {
        session_id: parentId,
        settings: parentGranted.value.settings,
      });
    }

    return next;
  }
}

/**
 * Заменяет текстовую часть сообщения, сохраняя медиа-части (ADR-115):
 * вложение — отдельная часть, её нельзя терять при подстановке блока
 * скилла в текст сообщения (ADR-126 §3).
 */
function replaceTextPart(parts: Part[] | undefined, content: string): Part[] {
  const list = parts ?? [];
  const index = list.findIndex((p) => p.type === 'text');
  if (index === -1) return [makeTextPart(content), ...list];
  const next = [...list];
  next[index] = { ...next[index]!, data: content };
  return next;
}
