/**
 * ADR-095 (шаг O8b): сборщики зависимостей швов — фазы хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела сборщиков
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource` из `./deps-wiring.js`), сигнатуры методов — на функции
 * `buildXxxDeps(source, …)`. Методы фасада остались тонкими делегатами с теми же
 * сигнатурами, поэтому публичная поверхность класса не меняется.
 *
 * Здесь: сборка `ToolContext`, ранний пролог и подготовка/финал хода, обработчики
 * `/`/`$`/`!`-ввода, восстановление открытых вызовов, персисты, отладка,
 * суммаризация, маршрутизация, resume саб-агента и пять сборщиков цикла Tool Use.
 */


import type { AgentRegistry } from '../agents/registry.js';
import type { CommandHandlerDeps } from './command-handlers.js';
import type { DebugSystemMessageDeps } from './debug.js';
import type { EventType, PermissionDecision, Session } from '@itphx/synth-shared';
import type { FinishLocalCommandDeps } from './commands.js';
import type { GrantRestoredSessionAllowInput } from '../tools/task/types.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import type { ProcessEarlyDeps } from './phases/process-early.js';
import type { ProcessFinalizeDeps } from './phases/process-finalize.js';
import type { ProcessSetupDeps, RepairTurnProvider } from './phases/process-setup.js';
import type { RepairOpenCallsDeps } from './resume-open-calls.js';
import type { RepairOpenCallsTurnInput } from './types.js';
import type { RouteProviderDeps } from './routing.js';
import type { SaveAssistantMessageDeps } from './persistence.js';
import type { SubagentResumeDepsSource } from './subagent-resume.js';
import type { SummarizationDeps } from './summarization.js';
import type { ToolContextDeps } from './tool-context.js';
import type { ToolLoopCallDeps } from './phases/tool-loop-call.js';
import type { ToolLoopExecuteDeps } from './phases/tool-loop-execute.js';
import type { ToolLoopOutcomeDeps } from './phases/tool-loop-outcome.js';
import type { ToolLoopPrepareDeps } from './phases/tool-loop-prepare.js';
import type { ToolLoopStartDeps } from './phases/tool-loop-start.js';
import { PermissionEvaluator } from '../permission/evaluator.js';
import { resolveMcpPolicy, resolveToolsPolicy, sessionProviderType } from './prompt.js';

;


;;
import { createToolCallRuntime } from './phases/tool-loop-result.js';
;;
import { resolveAgentModelPair } from './routing.js';;;
;;

import { normalize } from 'node:path';;

import { publishLocalCompletion as publishLocalCompletionFn } from './commands.js';

import { refreshRuntimeDeps } from '../tools/runtime-deps.js';

import { runProcessEarly } from './phases/process-early.js';

export function buildCommandHandlerDeps(
  source: OrchestratorDepsSource,
): CommandHandlerDeps {
    return {
      commandRuntime: source.commandRuntime,
      skillRuntime: source.skillRuntime,
      scriptService: source.scriptService,
      commandAudit: source.commandAudit,
      permissionAudit: source.permissionAudit,
      eventBus: source.eventBus,
      executionPort: source.executionPort,
      runtimeDeps: source.runtimeDeps,
      sessionManager: source.sessionManager,
      optimizer: source.optimizer,
      resolveAgentDefinition: (agentRole) => source.resolveAgentDefinition(agentRole),
      effectivePermission: (session) => source.effectivePermission(session),
      loadProject: (session) => source.loadProject(session),
      publishFsChange: (session, toolName, toolResult, workingDir, toolArgs) =>
        source.publishFsChange(session, toolName, toolResult, workingDir, toolArgs),
      getProtectedPaths: () => source.getProtectedPaths(),
      getProtectedPathsEnabled: () => source.getProtectedPathsEnabled(),
      finishLocalCommand: (session, userMessage, publishChunk, output, streamId, command) =>
        source.finishLocalCommand(session, userMessage, publishChunk, output, streamId, command),
      handleSummarization: (session, message, signal, publishChunk, debugCollector, streamId, attempt) =>
        source.handleSummarization(session, message, signal, publishChunk, debugCollector, streamId, attempt),
      skillScopeFor: (session, project) => source.skillScopeFor(session, project),
    };
  }

export function buildFinishLocalCommandDeps(
  source: OrchestratorDepsSource,
): FinishLocalCommandDeps {
    return {
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      publishLocalCompletion: publishLocalCompletionFn,
    };
  }

export function buildProcessEarlyDeps(
  source: OrchestratorDepsSource,
): ProcessEarlyDeps {
    return {
      handleSummarization: (session, message, signal, publishChunk, debugCollector, streamId, attempt) =>
        source.handleSummarization(session, message, signal, publishChunk, debugCollector, streamId, attempt),
      handleDebugSystemMessage: (session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt) =>
        source.handleDebugSystemMessage(session, message, signal, publishChunk, debugCollector, streamId, reasoningLevel, attempt),
      handleCommand: (args) => source.handleCommand(args),
      handleDollarSkills: (args) => source.handleDollarSkills(args),
      handleScriptRun: (args) => source.handleScriptRun(args),
      microPipeline: source.microPipeline,
      decisionConfig: source.decisionConfig,
      publishLocalCompletion: (publishChunk, streamId, content, opts) =>
        source.publishLocalCompletion(publishChunk, streamId, content, opts),
      sessionManager: source.sessionManager,
      recordAuxUsage: (input) => source.recordAuxUsage(input),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
    };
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

export function buildToolContextDeps(
  source: OrchestratorDepsSource,
  session: Session,
  providerType?: string,
): ToolContextDeps {
    // ADR-071 §2.3: эффективные политики слоёв хода (`auto` → по типу
    // провайдера) — те же резолверы, что у выборки тулов/диагностики.
    const resolvedProviderType = providerType ?? sessionProviderType(source, session);
    return {
      llmMaxRetries: source.llmMaxRetries,
      agentRegistry: source.agentRegistry,
      agentStore: source.agentStore,
      maintenance: source.maintenance,
      sessionControl: source.sessionControl,
      diagnostics: source.diagnostics,
      sessionManager: source.sessionManager,
      getRequestSessionService: source.getRequestSessionService,
      getAutomationRuntime: source.getAutomationRuntime,
      projectStore: source.projectStore,
      profilesStore: source.profilesStore,
      workspacesRoot: source.workspacesRoot,
      gitService: source.gitService,
      gitLocalTimeoutMs: source.gitLocalTimeoutMs,
      gitNetworkTimeoutMs: source.gitNetworkTimeoutMs,
      toolOutputLimits: source.toolOutputLimits,
      toolsDisabled: source.toolsDisabled,
      toolsMaxLoaded: source.toolsMaxLoaded,
      toolsPolicy: resolveToolsPolicy(source, session, resolvedProviderType),
      mcpPolicy: resolveMcpPolicy(source, session, resolvedProviderType),
      workspaceManaged: source.workspaceManaged,
      getWorkspaceOutsideRootPolicy: source.getWorkspaceOutsideRootPolicy,
      sshKeyStore: source.sshKeyStore,
      getSshMode: source.getSshMode,
      eventBus: source.eventBus,
      hooks: source.hooks,
      optimizer: source.optimizer,
      saveAssistantMessage: source.saveAssistantMessage,
      skillRuntime: source.skillRuntime,
      questionService: source.questionService,
      backgroundService: source.backgroundService,
      getBackgroundEnabled: source.getBackgroundEnabled,
      backgroundEnabled: source.backgroundEnabled,
      getSubagentMaxInputTokens: source.getSubagentMaxInputTokens,
      subagentMaxInputTokens: source.subagentMaxInputTokens,
      subagentDepth: source.subagentDepth,
      getRecoveryBudget: source.getRecoveryBudget,
      doomLoopMode: source.doomLoopMode,
      activeRuns: source.activeRuns,
      processService: source.processService,
      scriptService: source.scriptService,
      commandAudit: source.commandAudit,
      terminalService: source.terminalService,
      getMoveService: source.getMoveService,
      getTimerService: source.getTimerService,
      timerRepository: source.timerRepository,
      getAttachmentService: () => source.getAttachmentService(),
      attachmentsConfig: source.attachmentsConfig,
      prepareRequestMedia: (messages, target) => source.prepareRequestMedia(messages, session, target),
      resolveModalities: source.resolveModalities,
      listModels: source.listModels,
      resolveModelAccess: source.resolveModelAccess,
      findForbiddenModelAccess: (session, message, pairs) => source.findForbiddenModelAccess(session, message, pairs),
      toolRegistry: source.toolRegistry,
      blobRefs: source.blobRefs,
      worktreeService: source.worktreeService,
      registerCancelToken: (streamId, token) => source.registerCancelToken(streamId, token),
      unregisterCancelToken: (streamId) => source.unregisterCancelToken(streamId),
      skillScopeFor: (session, project) => source.skillScopeFor(session, project),
      mcpManager: source.mcpManager,
      getRemoteClient: source.getRemoteClient,
      mcpRegistry: source.mcpRegistry,
      vaultSecrets: source.vaultSecrets,
      secretRefs: source.secretRefs,
      securityAudit: source.securityAudit,
      secretAuthority: source.secretAuthority,
      secretValues: source.secretValues,
      getMcpNetworkPolicy: source.getMcpNetworkPolicy,
      instanceMeta: source.instanceMeta,
      resolveMcpServers: (target) => source.resolveMcpServers(target),
      router: source.router,
      routerConfig: source.routerConfig,
      providerLoader: source.providerLoader,
      resolveModelCompatibility: source.resolveModelCompatibility,
      resolveContextWindow: source.resolveContextWindow,
      wrapProviderWithGateway: (provider) => source.wrapProviderWithGateway(provider),
      contextConfig: source.contextConfig,
      environmentKind: source.environmentKind,
      securityConfig: source.securityConfig,
      dictionaryStore: source.dictionaryStore,
      permissionAudit: source.permissionAudit,
      pendingApprovalRepository: source.pendingApprovalRepository,
      grantRestoredSessionAllow: (target, record) => source.grantRestoredSessionAllow(target, record),
      runtimeDeps: source.runtimeDeps,
      executionRouter: source.executionRouter,
      browserProfileCatalog: source.browserProfileCatalog,
      executionProfileCatalog: source.executionProfileCatalog,
      getProtectedPaths: () => source.getProtectedPaths(),
      getProtectedPathsEnabled: () => source.getProtectedPathsEnabled(),
      modelPriceLoader: source.modelPriceLoader,
      loadTokenRatio: (model) => source.loadTokenRatio(model),
      analytics: source.analytics,
    };
  }

export function buildRepairOpenCallsDeps(
  source: OrchestratorDepsSource,
): RepairOpenCallsDeps {
    return {
      resolveMcpDecisions: (session, project) => source.resolveMcpDecisions(session, project),
      getToolDef: (name) => source.toolRegistry?.get(name),
      buildToolContext: (params) => source.buildToolContext(params),
      securityConfig: source.securityConfig,
      dictionaryStore: source.dictionaryStore,
      questionService: source.questionService,
      approvals: {
        listByCallId: (sessionId) => source.approvalManager.listByCallId(sessionId),
        rearmPending: (record, opts) => source.approvalManager.rearmPending(record, opts),
        removePending: (approvalId) => source.approvalManager.removeRestored(approvalId),
      },
      grantRestoredSessionAllow: (session, record) => source.grantRestoredSessionAllow(session, record),
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      getProtectedPaths: () => source.getProtectedPaths(),
      getProtectedPathsEnabled: () => source.getProtectedPathsEnabled(),
      runtimeDeps: source.runtimeDeps,
    };
  }

export function buildProcessSetupDeps(
  source: OrchestratorDepsSource,
  repairTurn?: RepairOpenCallsTurnInput,
): ProcessSetupDeps {
    return {
      routeProvider: (session, message, reasoningLevel, debugCollector, overrides) =>
        source.routeProvider(session, message, reasoningLevel, debugCollector, overrides),
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        source.handleLlmFailure(sessionId, streamId, error, attempt, ctx),
      ...(source.providerAvailability ? { providerAvailability: source.providerAvailability } : {}),
      ...(source.resolveModelEnabled ? { resolveModelEnabled: source.resolveModelEnabled } : {}),
      // ACL модели: fail-closed по принципалу владельца сессии — тот же резолвер,
      // что у HTTP-приёма/WS/тула `task` (пути не должны расходиться).
      ...(source.resolveModelAccess ? { resolveModelAccess: source.resolveModelAccess } : {}),
      ...(source.resolveModelAccessPrincipal
        ? { resolveModelAccessPrincipal: source.resolveModelAccessPrincipal }
        : {}),
      // Пара агента авторитетна: половина пары резолвится по каталогу/реестру (та
      // же функция, что в `routeProvider`/`task`), а не из сессии/сообщения.
      resolveAgentPair: (pair) => resolveAgentModelPair(pair, {
        providerLoader: source.providerLoader,
        ...(source.resolveModelProviders
          ? { resolveModelProviders: source.resolveModelProviders }
          : {}),
      }),
      contextConfig: source.contextConfig,
      permissionConfig: source.permissionConfig,
      cachePolicy: source.cachePolicy,
      resolveMcpDecisions: (session, project) => source.resolveMcpDecisions(session, project),
      buildToolSelection: (args) => source.buildToolSelection(args),
      collectUnavailableTools: (
        session, sessionMode, planMode, planApproved, agentDef, mcpServers, include, workspaceReady,
      ) => source.collectUnavailableTools(
        session, sessionMode, planMode, planApproved, agentDef, mcpServers, include, workspaceReady,
      ),
      collectSkillsCatalog: (args) => source.collectSkillsCatalog(args),
      resolveProjectInstructions: (args) => source.resolveProjectInstructions(args),
      resolveSchedulerActive: (session) => source.resolveSchedulerActive(session),
      buildComposerContext: (args) => source.buildComposerContext(args),
      isBackgroundEnabled: () => source.isBackgroundEnabled(),
      collectComposerMcpServers: (decisions) => source.collectComposerMcpServers(decisions),
      interviewEligible: (session, message, toolAccess) =>
        source.interviewEligible(session, message, toolAccess),
      schedulerCurrentTurn: (session, message) => source.schedulerCurrentTurn(session, message),
      composer: source.composer,
      optimizer: source.optimizer,
      mcpManager: source.mcpManager,
      toolRegistry: source.toolRegistry,
      lazyInstructions: source.lazyInstructions,
      instructionsUsage: source.instructionsUsage,
      eventBus: source.eventBus,
      sessionManager: source.sessionManager,
      loadTokenRatio: (model) => source.loadTokenRatio(model),
      registerCancelToken: (streamId, token) => {
        source.cancellationTokens.set(streamId, token);
      },
      // ADR-107: телеметрия блоков памяти в промпте хода.
      ...(source.onMemoryContext ? { onMemoryContext: source.onMemoryContext } : {}),
      // ADR-160: политика памяти проекта — реестр активных провайдеров и
      // инстансный дефолт (фильтрация блоков/тулов по выбранному провайдеру).
      memoryProviders: source.memoryProviders,
      memoryDefaultProvider: source.memoryDefaultProvider,
      // ADR-155 (аддендум): закрытие открытых вызовов в начале хода. Ход даёт
      // контекст исполнения, шаг подготовки — выбранного провайдера: без
      // реестра тулов переисполнять нечем (шаг не подключается).
      ...(repairTurn && source.toolRegistry
        ? {
          repairOpenCalls: (turn: RepairTurnProvider) =>
            source.repairOpenCalls({ ...repairTurn, ...turn }),
        }
        : {}),
    };
  }

export function buildProcessFinalizeDeps(
  source: OrchestratorDepsSource,
  media: {
    session: Session;
    language: string;
    workingDir: string;
    workspaceReady: boolean;
  },
): ProcessFinalizeDeps {
    return {
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      router: source.router,
      agentRegistry: source.agentRegistry,
      optimizer: source.optimizer,
      // ADR-115: fallback-эскалация отправляет текущий контекст — медиа проходит
      // тот же шов, что у цикла (правила доставки в одном месте).
      prepareRequestMedia: (messages, target) => source.prepareRequestMedia(messages, media.session, {
        providerName: target.providerName,
        modelId: target.modelId,
        language: media.language,
        workingDir: media.workspaceReady ? media.workingDir : '',
      }),
      resolveMessageModel: (chunkModel, finalModel, provider, session) =>
        source.resolveMessageModel(chunkModel, finalModel, provider, session),
      estimateUsage: (usage, promptChars, outputChars) =>
        source.estimateUsage(usage, promptChars, outputChars),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
      saveAssistantMessage: source.saveAssistantMessage,
      persistStepToolResults: (sessionId, messageId, toolResults) =>
        source.persistStepToolResults(sessionId, messageId, toolResults),
      resolveAssistantStatus: (isCancelled, metadataExtra) =>
        source.resolveAssistantStatus(isCancelled, metadataExtra),
      getAssistantSecrets: (sessionId, content) => source.getAssistantSecrets(sessionId, content),
      calibrateTokenRatio: (model, promptChars, usage, currentRatio) =>
        source.calibrateTokenRatio(model, promptChars, usage, currentRatio),
      getProvider: (providerName, session, reasoningLevel, overrides) =>
        source.getProvider(providerName, session, reasoningLevel, overrides),
      unregister: (streamId) => {
        source.cancellationTokens.delete(streamId);
      },
      recordAuxUsage: (input) => source.recordAuxUsage(input),
      // ADR-150: обфускация тела durable-записи причины остановки (ADR-036).
      obfuscate: (sessionId, message) => source.obfuscateUserMessageForHistory(sessionId, message),
      ...(source.requeueSteerMessages
        ? { requeueSteerMessages: source.requeueSteerMessages }
        : {}),
    };
  }

export function buildToolLoopPrepareDeps(
  source: OrchestratorDepsSource,
  session: Session,
): ToolLoopPrepareDeps {
    const budgets = source.budgets;
    return {
      isCancelRequested: source.isCancelRequested,
      cancelSessionQuestions: (sessionId: string) => {
        // Этап 1 roadmap 0.13 (блок 3): отмена хода снимает открытые вопросы
        // сессии — иначе вопрос остался бы ждать ответа.
        if (!source.questionService) return;
        void source.questionService.cancelSession(sessionId, 'aborted').catch(() => {
          // Снятие вопросов не должно ронять отмену хода.
        });
      },
      tryMidTurnCompression: (args) => source.tryMidTurnCompression(args),
      applySteerInjections: (
        target, currentMessages, publishChunk, agentRole, author, streamId, turnId,
      ) => source.applySteerInjections(
        target, currentMessages, publishChunk, agentRole, author, streamId, turnId,
      ),
      checkBudgetStep: budgets ? (input) => budgets.checkStep(input) : null,
      prepareRequestMedia: (messages, target) => source.prepareRequestMedia(messages, session, target),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        source.estimatePromptChars(messages, systemPrompt, tools),
      contextConfig: source.contextConfig,
    };
  }

export function buildToolLoopStartDeps(
  source: OrchestratorDepsSource,
): ToolLoopStartDeps {
    return {
      resolveEffectiveAgentRole: (agentRole) => source.resolveEffectiveAgentRole(agentRole),
      resolveToolPrincipal: (session, turnPrincipal) => source.resolveToolPrincipal(session, turnPrincipal),
      projectStore: source.projectStore,
      publish: (sessionId, event, data) => source.eventBus.publish(sessionId, event, data),
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        source.handleLlmFailure(sessionId, streamId, error, attempt, ctx),
      resolveSessionWorkingDir: (session, project) => source.resolveSessionWorkingDir(session, project),
      resolveProjectWorkspace: (session, project) => source.resolveProjectWorkspace(session, project),
      resolveAllowedRoots: (workingDir, projectRoot) => resolveAllowedRoots(workingDir, projectRoot),
      defaultPlanMode: source.defaultPlanMode,
      hooks: source.hooks,
      effectivePermission: (session) => source.effectivePermission(session),
      createPermissionEvaluator: (config) => new PermissionEvaluator(config, {
        authorityShadow: source.authorityShadow,
        authorityGate: source.authorityGate,
      }),
      resolveAgentDefinition: (agentRole) => source.resolveAgentDefinition(agentRole),
      executionProfileCatalog: source.executionProfileCatalog,
      browserProfileCatalog: source.browserProfileCatalog,
      refreshRuntimeDeps: async () => {
        await refreshRuntimeDeps(source.runtimeDeps, source.executionPort);
      },
      runProcessEarly: (earlyArgs) => runProcessEarly(earlyArgs, buildProcessEarlyDeps(source, )),
      autoTitleAfterEarlyResponse: (session) => source.autoTitleAfterEarlyResponse(session),
    };
  }

export function buildToolLoopCallDeps(
  source: OrchestratorDepsSource,
): ToolLoopCallDeps {
    return {
      sessionManager: source.sessionManager,
      streamPersistIntervalMs: source.streamPersistIntervalMs,
      estimatePromptChars: (messages, systemPrompt, tools) =>
        source.estimatePromptChars(messages, systemPrompt, tools),
      resolveMessageModel: (chunkModel, finalModel, p, targetSession) =>
        source.resolveMessageModel(chunkModel, finalModel, p, targetSession),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
      contextWindowPolicy: source.contextWindowPolicy,
      optimizer: source.optimizer,
      resolveContextFitReserve: (args) => source.resolveContextFitReserve(args),
      budgets: source.budgets,
    };
  }

export function buildToolLoopOutcomeDeps(
  source: OrchestratorDepsSource,
): ToolLoopOutcomeDeps {
    return {
      saveAssistantMessage: source.saveAssistantMessage,
      estimateUsage: (usage, promptChars, outputChars) =>
        source.estimateUsage(usage, promptChars, outputChars),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
      resolveMessageModel: (chunkModel, finalModel, p, targetSession) =>
        source.resolveMessageModel(chunkModel, finalModel, p, targetSession),
      tryOverflowRecovery: (args) => source.tryOverflowRecovery(args),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        source.estimatePromptChars(messages, systemPrompt, tools),
      handleInterruptedGeneration: (args) => source.handleInterruptedGeneration(args),
      appendOutputLimitNotice: (targetSession, language, currentMessages, stream, params) =>
        source.appendOutputLimitNotice(targetSession, language, currentMessages, stream, params),
      appendOutputLimitStopRecord: (targetSession, stream, attempts, extra) =>
        source.appendOutputLimitStopRecord(targetSession, stream, attempts, extra),
    };
  }

export function buildToolLoopExecuteDeps(
  source: OrchestratorDepsSource,
): ToolLoopExecuteDeps {
    const publish = (sessionId: string, event: EventType, data: Record<string, unknown>): void => {
      source.eventBus.publish(sessionId, event, data);
    };
    const securityMessage = (decision: PermissionDecision, lang: string): string | undefined =>
      source.securityMessage(decision, lang);
    return {
      createRuntime: (args) => createToolCallRuntime(args, {
        promptInjection: source.securityConfig.promptInjection,
        dictionaryStore: source.dictionaryStore,
        lazyInstructions: source.lazyInstructions,
        instructionsUsage: source.instructionsUsage,
        instructionsLimits: source.instructionsLimits,
        instructionsInjectionPolicy: () => source.instructionsInjectionPolicy(),
        publish,
      }),
      plan: {
        toolRegistry: source.toolRegistry,
        hooks: source.hooks,
        permissionAudit: source.permissionAudit,
        securityMessage,
        buildPermissionPreview: (toolName, toolArgs, workingDir, sessionId) =>
          source.buildPermissionPreview(toolName, toolArgs, workingDir, sessionId),
        prepareWaiter: (sessionId, request, timeoutMs, signal) =>
          source.approvalManager.prepareWaiter(sessionId, request, timeoutMs, signal),
        publish,
        doomLoopMode: source.doomLoopMode,
        getProtectedPaths: () => source.getProtectedPaths(),
        getProtectedPathsEnabled: () => source.getProtectedPathsEnabled(),
        runtimeDeps: source.runtimeDeps,
        buildToolContext: (params) => source.buildToolContext(params),
        buildCommandAuditBase: (params) => source.buildCommandAuditBase(params),
        buildCommandPolicyInput: (params) => source.buildCommandPolicyInput(params),
        commandAudit: source.commandAudit ?? null,
        commandPolicy: source.commandPolicy,
      },
      commit: {
        persistToolResult: (
          sessionId, streamId, providerName, agentRole, model, toolName, toolArgs, toolCallId,
          toolResult,
        ) => source.persistToolResult(
          sessionId, streamId, providerName, agentRole, model, toolName, toolArgs, toolCallId,
          toolResult,
        ),
        sessionManager: source.sessionManager,
        loadProject: (session) => source.loadProject(session),
        resolveSessionWorkingDir: (session, project) =>
          source.resolveSessionWorkingDir(session, project),
        resolveProjectWorkspace: (session, project) =>
          source.resolveProjectWorkspace(session, project),
        resolveAllowedRoots: (workingDir, projectRoot) =>
          resolveAllowedRoots(workingDir, projectRoot),
        buildToolSelection: (args) => source.buildToolSelection(args),
        publishFsChange: (session, toolName, toolResult, workingDir, args) =>
          source.publishFsChange(session, toolName, toolResult, workingDir, args),
        hooks: source.hooks,
        publish,
        securityMessage,
        toolRegistry: source.toolRegistry,
        memoryProviders: source.memoryProviders,
        memoryDefaultProvider: source.memoryDefaultProvider,
      },
      approvals: {
        publishWaiters: (waiters) => source.approvalManager.publishWaiters(waiters),
        grantSessionToolAllow: (session, toolName, toolArgs, workingDir, trigger) =>
          source.grantSessionToolAllow(session, toolName, toolArgs, workingDir, trigger),
        effectivePermission: (session) => source.effectivePermission(session),
        createPermissionEvaluator: (config) => new PermissionEvaluator(config, {
          authorityShadow: source.authorityShadow,
          authorityGate: source.authorityGate,
        }),
        publish,
        securityMessage,
        hooks: source.hooks,
      },
      persistStepToolResults: (sessionId, messageId, toolResults) =>
        source.persistStepToolResults(sessionId, messageId, toolResults),
    };
  }

export function buildSubagentResumeDepsSource(
  source: OrchestratorDepsSource,
): SubagentResumeDepsSource {
    return {
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      agentRegistry: source.agentRegistry ?? ({ get: () => undefined } as unknown as AgentRegistry),
      toolRegistry: source.toolRegistry ?? undefined,
      // ADR-155 (аддендум B1/B2): восстановление открытых вызовов resumed-ребёнка
      // идёт теми же резолверами — вопрос по durable-записи, подтверждение по
      // durable-ожиданию (хранилище то же, что у менеджера ожиданий).
      questionService: source.questionService ?? undefined,
      pendingApprovalRepository: source.pendingApprovalRepository ?? undefined,
      grantRestoredSessionAllow: async (input: GrantRestoredSessionAllowInput) => {
        const target = await source.sessionManager.getSession(input.sessionId);
        if (!target) throw new Error(`Session ${input.sessionId} not found`);
        await source.grantRestoredSessionAllow(target, input.record);
      },
      contextConfig: source.contextConfig ?? undefined,
      contextOptimizer: source.optimizer ?? undefined,
      // ADR-119: авто-компактификация дочерней сессии в resume-прогоне —
      // тот же шов сохранения резюме, что у обычного `task`.
      saveAssistantMessage: source.saveAssistantMessage,
      routerConfig: source.routerConfig ?? undefined,
      securityConfig: source.securityConfig,
      permissionConfig: source.permissionConfig,
      // Предохранитель по объёму промпта resumed-саб-агента (как у `task`).
      getSubagentMaxInputTokens: () => source.getSubagentMaxInputTokens?.() ?? source.subagentMaxInputTokens,
      subagentMaxInputTokens: source.subagentMaxInputTokens,
      // ADR-070 §2.9.1: dependency-гейт и `[НЕДОСТУПНЫЕ ТУЛЫ]` resumed-саб-агента.
      runtimeDeps: source.runtimeDeps,
      getProtectedPaths: () => source.getProtectedPaths(),
      getProtectedPathsEnabled: () => source.getProtectedPathsEnabled(),
      // ADR-070: live-стоимость resumed-саб-агента тем же загрузчиком цен.
      modelPriceLoader: source.modelPriceLoader ?? undefined,
      // ADR-102: aux-расход (fork summary) — в аналитику дочерней сессии.
      analytics: source.analytics ?? undefined,
      // ADR-071: калиброванный chars-per-token resumed-саб-агента.
      loadTokenRatio: (model) => source.loadTokenRatio(model),
      // ADR-115: единственный шов доставки медиа — resumed-прогон ребёнка
      // собирает свой запрос сам (своя модель/язык/каталог), правила доставки
      // (aux-модели, сжатие, материализация) берёт здесь.
      prepareRequestMedia: (messages, session, target) => source.prepareRequestMedia(messages, session, target),
      // ADR-126 §5: каталог скиллов resumed-саб-агенту + тул `skill`.
      skillRuntime: source.skillRuntime ?? undefined,
      // ADR-075/ADR-076: проектные зависимости resumed-саб-агента — те же, что у
      // обычного пути `task` (проектные тулы, workspace-политика, SSH-окружение).
      projectStore: source.projectStore ?? undefined,
      // Онбординг: resumed-саб-агент получает тот же profilesStore для `profile_update`.
      profilesStore: source.profilesStore ?? undefined,
      workspacesRoot: source.workspacesRoot,
      sshKeyStore: source.sshKeyStore ?? undefined,
      gitService: source.gitService,
      // ADR-076: таймауты git-тулов по классу операции (локальные/сетевые).
      gitLocalTimeoutMs: source.gitLocalTimeoutMs,
      gitNetworkTimeoutMs: source.gitNetworkTimeoutMs,
      // Общий предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`).
      toolOutputLimits: source.toolOutputLimits,
      workspaceManaged: source.workspaceManaged,
      getWorkspaceOutsideRootPolicy: source.getWorkspaceOutsideRootPolicy ?? undefined,
      // ADR-069 §7: резолвим проектные инструкции для ребёнка в оркестраторе
      // (в самом resume повторного резолва нет).
      resolveProjectInstructions: (args) => source.resolveProjectInstructions(args),
      // Пара прогона — из клона настроек ребёнка; sampling агента — overrides.
      getProvider: (providerName, session, reasoningLevel, overrides) =>
        source.getProvider(providerName, session, reasoningLevel, overrides),
      resolveWorkingDir: (session, project) => source.resolveWorkingDir(session, project),
      // ADR-075: workspace-гейт resumed-саб-агента — по проекту дочерней сессии.
      resolveProjectWorkspace: (session, project) => source.resolveProjectWorkspace(session, project),
      // Режим doom-loop (`llm.doomLoop.mode`): resumed-прогон ведёт себя так же,
      // как обычный — в `hard` он тоже останавливается с причиной `internal`.
      doomLoopMode: source.doomLoopMode,
      // Швы композиционного корня (не доменные — модуль не знает класса).
      approvalManager: source.approvalManager,
      replayInFlight: source.replayInFlight,
      registerCancelToken: (streamId, token) => source.registerCancelToken(streamId, token),
      unregisterCancelToken: (streamId) => source.unregisterCancelToken(streamId),
      streamSessions: source.streamSessions,
      resolveActiveMcpServers: (parent) => source.resolveActiveMcpServers(parent),
    };
  }

export function buildDebugSystemMessageDeps(
  source: OrchestratorDepsSource,
): DebugSystemMessageDeps {
    return {
      getProvider: (providerName, session, reasoningLevel) =>
        source.getProvider(providerName, session, reasoningLevel),
      cancellationTokens: source.cancellationTokens,
      // ADR-150: debug-эхо — вспомогательный LLM-вызов: ход пользователя он
      // не останавливает, поэтому durable-запись причины остановки не пишется.
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        source.handleLlmFailure(sessionId, streamId, error, attempt, ctx, { stopRecord: false }),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        source.estimatePromptChars(messages, systemPrompt, tools),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
      saveAssistantMessage: source.saveAssistantMessage,
      sessionManager: source.sessionManager,
    };
  }

export function buildSummarizationDeps(
  source: OrchestratorDepsSource,
): SummarizationDeps {
    return {
      optimizer: source.optimizer,
      cancellationTokens: source.cancellationTokens,
      // ADR-150: сжатие контекста — вспомогательный LLM-вызов: провал сжатия
      // не останавливает ход пользователя, поэтому durable-запись причины
      // остановки не пишется (иначе она съела бы ключ дедупликации хода).
      handleLlmFailure: (sessionId, streamId, error, attempt, ctx) =>
        source.handleLlmFailure(sessionId, streamId, error, attempt, ctx, { stopRecord: false }),
      estimatePromptChars: (messages, systemPrompt, tools) =>
        source.estimatePromptChars(messages, systemPrompt, tools),
      computeMessageCost: (model, usage) => source.computeMessageCost(model, usage),
      saveAssistantMessage: source.saveAssistantMessage,
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
    };
  }

export function buildRoutingDeps(
  source: OrchestratorDepsSource,
): RouteProviderDeps {
    return {
      providerLoader: source.providerLoader,
      optimizer: source.optimizer,
      router: source.router,
      // ADR-156: модель-группа (балансир) — резолв варианта на границе хода и
      // фиксация фактической пары в настройках сессии.
      ...(source.resolveModelGroupVariant
        ? { resolveModelGroupVariant: source.resolveModelGroupVariant }
        : {}),
      // ADR-156: реестр опробованных вариантов — повтор шага уходит на следующий живой.
      ...(source.modelGroupAttempts ? { modelGroupAttempts: source.modelGroupAttempts } : {}),
      applyModelPair: (args) => source.applySessionModelPair(args),
      // Thinking-модели DeepSeek: явный override из каталога моделей.
      ...(source.resolveModelCompatibility
        ? { resolveModelCompatibility: source.resolveModelCompatibility }
        : {}),
      // Каталог для резолва половины пары агента («модель без провайдера»).
      ...(source.resolveModelProviders
        ? { resolveModelProviders: source.resolveModelProviders }
        : {}),
      ...(source.resolveModelMaxOutputTokens
        ? { resolveModelMaxOutputTokens: source.resolveModelMaxOutputTokens }
        : {}),
      defaultMaxOutputTokens: source.defaultMaxOutputTokens,
      gateway: {
        gatewayConfig: source.gatewayConfig,
        gatewayPatternStore: source.gatewayPatternStore,
        obfMapStore: source.obfMapStore,
        // PROP-145 (шаг 4a): значения vault в guard + ссылки вместо значений.
        secretValues: source.secretValues,
        // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
        secretAutoCapture: source.secretAutoCapture,
        gatewayAudit: source.gatewayAudit,
        gatewayRateLimiter: source.gatewayRateLimiter,
        gatewayPayloadLogPath: source.gatewayPayloadLogPath,
        metrics: source.metrics ?? undefined,
        filters: source.llmFilters,
        // Планировщик обращений к провайдерам (п.9): один реестр на процесс.
        ...(source.loadRegistry ? { loadRegistry: source.loadRegistry } : {}),
        // ADR-156: исход вызова — в окно здоровья вариантов модель-групп.
        ...(source.modelGroupHealth ? { modelGroupHealth: source.modelGroupHealth } : {}),
      },
    };
  }

export function buildPersistenceDeps(
  source: OrchestratorDepsSource,
): SaveAssistantMessageDeps {
    return {
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      obfMapStore: source.obfMapStore,
      modelPriceLoader: source.modelPriceLoader,
      analytics: source.analytics ?? undefined,
      // ADR-115 (outbound): ссылки на объекты вложений ответа — иначе GC
      // удалит их по TTL, хотя сообщение на них ссылается.
      blobRefs: source.blobRefs ?? undefined,
    };
  }
