/**
 * ADR-095 (шаг O5a): **план вызова инструмента** — первая фаза батча шага.
 *
 * Один вызов модели разбирается здесь дословно как прежде: аргументы
 * (`stripNullBytesDeep`, обрыв лимитом вывода — `tool.input_incomplete`),
 * определение тула и MCP-скоуп сессии (ADR-071 §2.1), хук `pre_tool_use`
 * (ADR-030), проверка прав (ADR-029/ADR-025/ADR-106) с записью в журнал
 * решений, учёт doom-loop (ADR-070), ожидание подтверждения (`ask`, ADR-106 Ф3,
 * PROP-127 T5) и сборка плана исполнения
 * (`execute`/`ask`/`resolved`/`short-circuit`).
 *
 * Решения по правам — не здесь: отказ (`applyPermissionDeny`), doom-loop
 * (`trackDoomLoop`) и запрос подтверждения (`buildPermissionApproval`) —
 * общие швы `tool-loop-permission.ts`; события и финальная обработка
 * результата — `tool-loop-result.ts`; фиксация результата и решения по
 * подтверждениям сегмента — `tool-loop-commit.ts`.
 *
 * Порядок side-effect'ов, условия, тексты и комментарии перенесены дословно.
 * Изменились способ доступа к среде оркестратора (`deps.*` вместо `this._X`) и
 * каркас: среда шага приходит аргументами, а решения по правам и
 * подтверждениям — значением из общих швов.
 */
import type {
  Message, Project, Session, SessionMode, PlanMode, PermissionConfig, PermissionDecision,
  PermissionPreview, SessionWorktree, ToolContext, AuthorityPrincipal,
  CommandAuditEntry,
} from '@itphx/synth-shared';
import type { AuthorityTurnContext } from '../../authority/turn.js';
import type { ProtectedPathsPolicy } from '../../security/protected-paths.js';
import { stripNullBytesDeep } from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken } from '../../../providers/base.js';
import type { PermissionCheckInput } from '../../permission/evaluator.js';
import type { ApprovalRequest, ApprovalWaiter } from '../../permission/approval.js';
import type { PermissionAuditSink } from '../../permission/permission-audit.js';
import type { ToolContextInput } from '../../orchestrator.js';
import type { EventType } from '@itphx/synth-shared';
import type { ToolRegistry } from '../../tools/registry.js';
import type { HookBus } from '../../hooks/hook-bus.js';
import type { RuntimeDeps } from '../../tools/runtime-deps.js';
import type { CommandAuditLog } from '../../security/command-audit.js';
import type {
  CommandPolicyInput,
  CommandPolicyProvider,
  CommandPolicyVerdict,
} from '../../security/command-policy.js';
import type { ExecutionProfileResolution } from '../../../execution/profile-binding.js';
import type { ComposerSkillsCatalog } from '../../skills/catalog.js';
import { inputIncompleteResult, isIncompleteToolCall } from '../../tools/incomplete-call.js';
import { sha256Hex } from '../../security/command-audit.js';
import { executeToolDef } from '../../tools/tool-execution.js';
import { warning } from '../../../logger.js';
import { t as sm, i18n as i18nMeta } from '../../system-messages.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';
import type {
  ToolCallEvents,
  ToolCallOutcome,
  ToolCallPlan,
  ToolCallRawExecution,
  ToolCallRuntime,
} from './tool-loop-result.js';
import { toolExecErrorResult } from './tool-loop-result.js';
import {
  applyPermissionDeny,
  buildPermissionApproval,
  trackDoomLoop,
} from './tool-loop-permission.js';

/** Permission-слой хода (структурный минимум — `check`). */
type PermissionEvaluatorLike = {
  check: (input: PermissionCheckInput) => PermissionDecision;
};

/** Определение агента — плану вызова нужны только возможности. */
type AgentDefinitionLike = { capabilities?: string[] };

/** Входы плана вызова — снимок состояния шага на момент вызова. */
export interface ToolCallPlanArgs {
  st: ToolLoopState;
  session: Session;
  message: Message;
  streamId: string;
  projectForState: Project | null;
  /** Рабочий каталог хода (его меняет вызов `project_*` того же батча). */
  workingDir: string;
  allowedRoots?: string[];
  sessionWorktree?: SessionWorktree;
  provider: BaseProvider;
  providerName: string;
  modelName: string;
  toolPrincipal: { userId: string; roles: string[]; groups: string[] };
  effectiveAgentRole: string | undefined;
  projectInstructions?: { content: string };
  activeMcpServers: readonly string[];
  activeMcpSet: ReadonlySet<string>;
  executionProfileResolution: ExecutionProfileResolution;
  browserProfileResolution: ExecutionProfileResolution;
  workspaceReady: boolean;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  toolAbortController: AbortController;
  permissionEvaluator: PermissionEvaluatorLike;
  effectivePermissionConfig: PermissionConfig;
  cancelToken: CancellationToken;
  agentDef: AgentDefinitionLike | undefined;
  skillsCatalog: ComposerSkillsCatalog | undefined;
  stepLimitStep: boolean;
  maxIterations: number;
  stepFinishReason: string | undefined;
  authorityTurn: AuthorityTurnContext;
  turnPrincipal: AuthorityPrincipal;
  /** Рантайм вызова: события и финальная обработка результата. */
  runtime: ToolCallRuntime;
}

/** Зависимости плана вызова — среда оркестратора явно (швы замыканиями). */
export interface ToolCallPlanDeps {
  /** Реестр инструментов: определение тула, его источник и capability. */
  toolRegistry: ToolRegistry | null;
  /** ADR-030: шина хуков жизненного цикла (`pre_tool_use`). */
  hooks: HookBus | null;
  /** Журнал решений по правам (`scope:'permission'`, инвариант 34). */
  permissionAudit: PermissionAuditSink | null;
  /** Локализованный текст политики по решению permission-слоя. */
  securityMessage: (decision: PermissionDecision, lang: string) => string | undefined;
  /** ADR-029: превью изменений для запроса подтверждения. */
  buildPermissionPreview: (
    toolName: string,
    args: Record<string, unknown>,
    workingDir: string,
    sessionId: string,
  ) => Promise<PermissionPreview | undefined>;
  /** ADR-106 Ф3: ожидание подтверждения (публикуется в параллельной фазе). */
  prepareWaiter: (
    sessionId: string,
    request: ApprovalRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => ApprovalWaiter;
  /** Событие в канал сессии (`skill.invoked`, ADR-126 §12). */
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
  /** Режим doom-loop хода (`llm.doomLoop.mode`). */
  doomLoopMode: 'soft' | 'hard';
  getProtectedPaths: () => ProtectedPathsPolicy | null;
  getProtectedPathsEnabled: () => boolean;
  /** PROP-135: доступность внешних программ для проверки прав. */
  runtimeDeps: RuntimeDeps;
  /** Единственная сборка `ToolContext` вызова (шаг O1). */
  buildToolContext: (params: ToolContextInput) => ToolContext;
  /** PROP-136 (слайс 136a): база записи журнала исполнений команды. */
  buildCommandAuditBase: (params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    session: Session;
    workingDir: string;
    agentRole?: string | undefined;
    profile?: string | undefined;
    decision: PermissionDecision;
  }) => Promise<Omit<CommandAuditEntry, 'ts' | 'phase'> | null>;
  /** PROP-136b (слайс 136b-2a): вход зеркального чекера команд. */
  buildCommandPolicyInput: (params: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    workingDir: string;
  }) => CommandPolicyInput | null;
  /** PROP-136 (слайс 136a): журнал исполнений команд. */
  commandAudit: CommandAuditLog | null;
  /** PROP-136b: внешний чекер команд. */
  commandPolicy: CommandPolicyProvider | null;
}

/**
 * Подготовить вызов: разобрать аргументы, пройти хук/права/doom-loop и собрать
 * план исполнения.
 *
 * Аргументы и среда приходят явно (снимок шага и швы оркестратора), решения —
 * значением (`ToolCallPlan`): исполнение, ожидание подтверждения и фиксация
 * живут в соседних фазах батча.
 */
export async function prepareToolCall(
  tc: Record<string, unknown>,
  args: ToolCallPlanArgs,
  deps: ToolCallPlanDeps,
): Promise<ToolCallPlan> {
  const {
    st, session, message, streamId, projectForState, workingDir, allowedRoots, sessionWorktree,
    provider, providerName, modelName, toolPrincipal, effectiveAgentRole, projectInstructions,
    activeMcpServers, activeMcpSet, executionProfileResolution, browserProfileResolution,
    workspaceReady, publishChunk, sessionMode, planMode, planApproved, toolAbortController,
    permissionEvaluator, effectivePermissionConfig, cancelToken, agentDef, skillsCatalog,
    stepLimitStep, maxIterations, stepFinishReason, authorityTurn, turnPrincipal, runtime,
  } = args;
  const {
    toolRegistry, hooks, permissionAudit, securityMessage, buildPermissionPreview, prepareWaiter,
    publish, doomLoopMode, getProtectedPaths, getProtectedPathsEnabled, runtimeDeps,
    buildToolContext, buildCommandAuditBase, buildCommandPolicyInput, commandAudit, commandPolicy,
  } = deps;
  // Обёртка исполнения (ADR-118: события по факту) — из рантайма вызова.
  const instrumentToolRun = runtime.instrument;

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

    const resolvedToolDef = toolRegistry?.get(toolName);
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
    const preHook = hooks
      ? await hooks.emit('pre_tool_use', {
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
      shellPolicy: getProtectedPaths() ?? undefined,
      protectedPaths: getProtectedPaths() ?? undefined,
      protectedPathsEnabled: getProtectedPathsEnabled(),
      runtimeDeps: runtimeDeps,
      workspaceReady,
    };
    const permissionDecision = permissionEvaluator.check(checkInput);

    // Журнал решений по правам (`scope:'permission'`): в режиме
    // `audit.permission.mode='all'` пишется и **автоматическое** решение по
    // правилу (`outcome:'rule'`); `ask` решением не является (его исход
    // пишет шов ожидания подтверждения), в `decisions` записи нет.
    if (permissionDecision.action !== 'ask') {
      permissionAudit?.rule({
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

  // Doom loop detection — только для вызовов, НЕ заблокированных политикой и
  // хуком (сам учёт и порог — `trackDoomLoop`, см `tool-loop-permission.ts`):
  // deny-вызовы исключены, чтобы каждая попытка получала понятный feedback.
  if (!hookBlocked && permissionDecision.action !== 'deny') {
    const doomResult = trackDoomLoop({ st, toolName, toolArgs }, { doomLoopMode });
    if (doomResult) {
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
      publish(session.id, 'skill.invoked', {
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
      deniedReason = securityMessage(permissionDecision, 'en')
        ?? `Permission denied: ${permissionDecision.reason}`;
  } else if (!hookBlocked && permissionDecision.action === 'ask') {
    // ADR-106 Ф3 + ADR-029: запрос подтверждения (пара «действие × цель»,
    // превью изменений, план сессионного shell-гранта, причина ask'а) собирает
    // общий шов — см `buildPermissionApproval` в `tool-loop-permission.ts`.
    const approval = await buildPermissionApproval({
      session,
      streamId,
      tcId,
      toolName,
      toolArgs,
      workingDir,
      toolDef,
      decision: permissionDecision,
      principal: turnPrincipal,
      timeoutMs: effectivePermissionConfig.askTimeoutMs,
      signal: toolAbortController.signal,
    }, { buildPermissionPreview, prepareWaiter, securityMessage });
    // Ожидание готовится здесь, публикуется и ждётся в параллельной фазе:
    // так несколько `ask` одного шага висят одновременно.
    askWaiter = approval.waiter;
    approvalRequest = approval.request;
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
        st,
        session,
        agentRole: effectiveAgentRole,
        tcId,
        toolName,
        toolArgs,
        decision: permissionDecision,
        reason: deniedReason ?? '',
      }, { hooks, publish });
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
      st.denyRepeatKey = undefined;
      st.denyRepeatCount = 0;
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
        builtContext = buildToolContext({
          session, message, streamId, projectForState, workingDir, allowedRoots,
          sessionWorktree, provider, providerName, modelName, toolPrincipal,
          effectiveAgentRole, projectInstructions, activeMcpServers,
          executionProfileResolution, browserProfileResolution, workspaceReady,
          publishChunk, tcId, permissionRef, outboundParts: st.outboundParts, sessionMode, planMode,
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
          const auditBase = await buildCommandAuditBase({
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
          if (commandPolicy) {
            const policyInput = buildCommandPolicyInput({
              toolName,
              toolArgs,
              workingDir,
            });
            if (policyInput) {
              try {
                policyVerdict = await commandPolicy.check(policyInput);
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
            if (auditBase && commandAudit) {
              try {
                await commandAudit.append({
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
          if (auditEntryBase && commandAudit) {
            try {
              await commandAudit.append({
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
          if (auditEntryBase && commandAudit) {
            const content = result.content ?? '';
            const exitCode = result.metadata?.['exitCode'];
            try {
              await commandAudit.append({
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
}
