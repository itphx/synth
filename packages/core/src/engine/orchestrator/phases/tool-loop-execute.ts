/**
 * ADR-095 (шаг O5a): **исполнение батча вызовов шага** — центр батча тулов.
 *
 * Здесь живёт то, что в `_processMessage` было циклом по сегментам, и ничего
 * больше:
 *
 * - `step.tools.started`/`step.tools.finished` (ADR-118 §4) — смысловая граница
 *   «вызов LLM завершён, инструменты шага ещё работают»;
 * - три фазы на сегмент (PROP-127 T2/T5): **подготовка** (последовательно,
 *   порядок вызовов модели — `prepareToolCall`), **подтверждения** (все `ask`
 *   сегмента публикуются разом — `resolveSegmentApprovals`) и **исполнение**
 *   (параллельно, `runToolBatch`), затем **фиксация** (последовательно —
 *   `commitToolCall`); барьеры (`plan_*`, `project_*`) и грант «Разрешить в
 *   сессии» завершают сегмент, поэтому следующий готовится уже после их
 *   эффекта — ровно как в последовательном цикле;
 * - персист `metadata.tool_results` сообщения шага (ADR-118 §1) и
 *   `step.tools.finished` в `finally`: все терминальные ветки шага сходятся
 *   здесь, событие публикуется ровно один раз.
 *
 * Дословный перенос: порядок вызовов, публикаций и записей прежний. Изменились
 * способ доступа к среде оркестратора (`deps.*` вместо `this._X`) и каркас:
 * состояние хода, которое батч меняет (режим, проект, каталог, конфиг прав,
 * флаг смены режима), приходит аргументами и возвращается наружу
 * (`ToolLoopExecuteResult`) — в теле цикла это те же переменные, что и прежде.
 */
import type {
  AgentDefinition,
  Message,
  PermissionConfig,
  Project,
  Session,
  SessionMode,
  PlanMode,
  SessionWorktree,
} from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken, SystemPromptPayload } from '../../../providers/base.js';
import type { DebugCollector } from '../../../debug.js';
import { toLlmReasoningBlocks } from '../../reasoning-blocks.js';
import type { PermissionEvaluator } from '../../permission/evaluator.js';
import type { ComposerSkillsCatalog } from '../../skills/catalog.js';
import type { ExecutionProfileResolution } from '../../../execution/profile-binding.js';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
import type { AuthorityTurnContext } from '../../authority/turn.js';
import { runToolBatch, type ToolBatchOutcome } from '../../tools/tool-batch.js';
import { publishStepToolsFinished, publishStepToolsStarted } from '../turn-events.js';
import { warning } from '../../../logger.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';
import type { ToolLoopCallStep } from './tool-loop-call.js';
import {
  toolExecErrorResult,
  type ToolCallExecution,
  type ToolCallPlan,
  type ToolCallRuntime,
  type ToolCallRuntimeArgs,
  type ToolCallOutcome,
} from './tool-loop-result.js';
import {
  prepareToolCall as prepareToolCallFn,
  type ToolCallPlanDeps,
} from './tool-loop-plan.js';
import {
  commitToolCall as commitToolCallFn,
  resolveSegmentApprovals as resolveSegmentApprovalsFn,
  type ToolCallApprovalsDeps,
  type ToolCallCommitDeps,
  type ToolCallCommitResult,
} from './tool-loop-commit.js';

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


/** Входы батча шага: состояние хода, исход вызова LLM и контекст прогона. */
export interface ToolLoopExecuteArgs {
  st: ToolLoopState;
  /** Исход шага (фаза O4b): сообщение шага, вызовы, черновик. */
  step: ToolLoopCallStep;
  session: Session;
  message: Message;
  streamId: string;
  turnId: string;
  projectForState: Project | null;
  workingDir: string;
  projectRoot: string | null;
  workspaceReady: boolean;
  allowedRoots: string[] | undefined;
  sessionWorktree: SessionWorktree | undefined;
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  effectivePermissionConfig: PermissionConfig;
  permissionEvaluator: PermissionEvaluator;
  provider: BaseProvider;
  providerName: string;
  modelName: string;
  /** Идентичность хода для тулов проектов/сессий. */
  toolPrincipal: { userId: string; roles: string[]; groups: string[] };
  effectiveAgentRole: string | undefined;
  agentDef: AgentDefinition | undefined;
  language: string;
  projectInstructions?: { content: string };
  activeMcpServers: readonly string[];
  activeMcpSet: ReadonlySet<string>;
  skillsCatalog: ComposerSkillsCatalog | undefined;
  executionProfileResolution: ExecutionProfileResolution;
  browserProfileResolution: ExecutionProfileResolution;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  cancelToken: CancellationToken;
  toolAbortController: AbortController;
  debugCollector: DebugCollector;
  maxIterations: number;
  /** Системный промпт хода — пересборка набора тулов правит счётчик. */
  finalSystemPrompt: SystemPromptPayload;
  /** ADR-106 Ф4: принципал хода — контекст проверки прав. */
  turnPrincipal: AuthorityPrincipal;
  /** ADR-106 Ф4 (шаг B2): потолок хода — считается один раз на ход. */
  authorityTurn: AuthorityTurnContext;
  /** ADR-071 §2.6: chars-per-token модели хода (калибровка); не задан — дефолт 4. */
  tokenRatio?: number;
}

/** Состояние хода после батча — те же переменные цикла, что и прежде. */
export interface ToolLoopExecuteResult {
  workingDir: string;
  sessionWorktree: SessionWorktree | undefined;
  projectForState: Project | null;
  projectRoot: string | null;
  workspaceReady: boolean;
  allowedRoots: string[] | undefined;
  sessionMode: SessionMode;
  planApproved: boolean;
  effectivePermissionConfig: PermissionConfig;
  permissionEvaluator: PermissionEvaluator;
  /** ADR-070 §2.8: `mode_change` ждёт конца батча. */
  modeChangePending: boolean;
}

/** Зависимости батча шага — среды соседних швов и швы фасада. */
export interface ToolLoopExecuteDeps {
  /** Сборка рантайма вызова (события, фильтр контента, lazy-инструкции). */
  createRuntime: (args: ToolCallRuntimeArgs) => ToolCallRuntime;
  /** Среда плана вызова (`tool-loop-plan.ts`). */
  plan: ToolCallPlanDeps;
  /** Среда фиксации результата (`tool-loop-commit.ts`). */
  commit: ToolCallCommitDeps;
  /** Среда решений по подтверждениям (`tool-loop-commit.ts`). */
  approvals: ToolCallApprovalsDeps;
  /** ADR-118 §1: `metadata.tool_results` сообщения шага. */
  persistStepToolResults: (
    sessionId: string,
    messageId: string,
    toolResults: Array<Record<string, unknown>>,
  ) => Promise<void>;
}

/**
 * Исполнить батч вызовов шага и зафиксировать исходы.
 *
 * Возвращает состояние хода, которое батч мог изменить; `st` — тот же объект,
 * что пришёл на вход (накопления шага живут в нём).
 */
export async function runToolLoopExecute(
  args: ToolLoopExecuteArgs,
  deps: ToolLoopExecuteDeps,
): Promise<ToolLoopExecuteResult> {
  const {
    st, step, session, message, streamId, turnId, provider, providerName, modelName,
    toolPrincipal, effectiveAgentRole, agentDef, language, projectInstructions,
    activeMcpServers, activeMcpSet, skillsCatalog, executionProfileResolution,
    browserProfileResolution, publishChunk, cancelToken, toolAbortController, debugCollector,
    maxIterations, planMode, turnPrincipal, authorityTurn, finalSystemPrompt,
  } = args;
  // Шаг-лимит: вызовы не исполняются (паритет с opencode) — флаг шага.
  const stepLimitStep = step.stepLimitStep;
  // Состояние хода, которое меняет батч (смена режима/проекта, грант прав) —
  // те же переменные цикла, что и прежде; наружу отдаются в результате.
  let {
    workingDir, sessionWorktree, projectForState, projectRoot, workspaceReady, allowedRoots,
    sessionMode, planApproved, effectivePermissionConfig, permissionEvaluator,
  } = args;
  const runtime = deps.createRuntime({
    st, session, streamId, publishChunk, agentRole: effectiveAgentRole, language,
    workingDir: () => workingDir,
    allowedRoots: () => allowedRoots,
    project: () => projectForState,
  });

  // Шаг с вызовами зафиксирован фазой исхода (`draft.finalize`,
  // `part.updated` вызовов, `step.finished`) — дальше батч тулов.
  // Входы батча — те же имена, что были локальными переменными шага.
  const stepIndex = step.stepIndex;
  const stepMessageId = step.stepMessageId;
  const toolCalls: Record<string, unknown>[] = step.toolCalls ?? [];
  const chunkModel = step.chunkModel;
  /** Причина завершения шага — вход `isIncompleteToolCall` (ADR-041). */
  const stepFinishReason = step.finishReason;
  const accumulatedContent = step.content;
  const accumulatedReasoning = step.reasoning;
  const accumulatedReasoningSignature = step.reasoningSignature;
  const accumulatedReasoningRedacted = step.reasoningRedacted;
  const iterationBlocks = step.iterationBlocks;


  // Tool calls detected — execute them
  debugCollector.captureRawModelResponse(
    `[tool_calls iteration ${st.toolIteration}]: ${JSON.stringify(toolCalls)}`,
  );

  // Add assistant message with tool calls to currentMessages
  st.currentMessages.push({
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
   * План вызова (фаза 1): среда шага читается **в момент вызова** — грант
   * «Разрешить в сессии» и смена проекта предыдущего сегмента к этому моменту
   * уже применены, как в последовательном цикле.
   */
  const prepareToolCall = (tc: Record<string, unknown>): Promise<ToolCallPlan> =>
    prepareToolCallFn(tc, {
      st, session, message, streamId, projectForState, workingDir, allowedRoots, sessionWorktree,
      provider, providerName, modelName, toolPrincipal, effectiveAgentRole, projectInstructions,
      activeMcpServers, activeMcpSet, executionProfileResolution, browserProfileResolution,
      workspaceReady, publishChunk, sessionMode, planMode, planApproved, toolAbortController,
      permissionEvaluator, effectivePermissionConfig, cancelToken, agentDef, skillsCatalog,
      stepLimitStep: step.stepLimitStep, maxIterations, stepFinishReason,
      authorityTurn, turnPrincipal, runtime,
    }, deps.plan);

  /**
   * Решения по подтверждениям сегмента (фаза 2a): пересобранные права хода
   * возвращаются наружу — следующий сегмент готовится уже с новым правилом.
   */
  const resolveSegmentApprovals = async (
    plans: ToolCallPlan[],
  ): Promise<{ plans: ToolCallPlan[]; grantIndex: number }> => {
    const resolved = await resolveSegmentApprovalsFn(plans, {
      st, session, workingDir, effectiveAgentRole, cancelToken, toolAbortController,
      effectivePermissionConfig, permissionEvaluator,
    }, deps.approvals);
    effectivePermissionConfig = resolved.effectivePermissionConfig;
    permissionEvaluator = resolved.permissionEvaluator;
    return { plans: resolved.plans, grantIndex: resolved.grantIndex };
  };

  /**
   * Фиксация результата (фаза 3): состояние хода, изменённое вызовом
   * (`plan_enter`/`plan_exit`, `project_*` и пересборка набора тулов),
   * присваивается тем же переменным цикла.
   */
  const commitToolCall = async (
    plan: ToolCallPlan,
    result: ToolCallOutcome,
    cancelled: boolean,
    finalized = false,
  ): Promise<void> => {
    const next: ToolCallCommitResult = await commitToolCallFn(plan, result, cancelled, finalized, {
      st, session, streamId, providerName, effectiveAgentRole, chunkModel,
      planMode, agentDef, provider, activeMcpServers,
      projectForState, workingDir, sessionWorktree, projectRoot, workspaceReady, allowedRoots,
      sessionMode, planApproved, modeChangePending, finalSystemPrompt, runtime, debugCollector,
      ...(args.tokenRatio !== undefined ? { tokenRatio: args.tokenRatio } : {}),
    }, deps.commit);
    ({
      workingDir, sessionWorktree, projectForState, projectRoot, workspaceReady, allowedRoots,
      sessionMode, planApproved, modeChangePending,
    } = next);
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
    if (st.cancelledBeforeFinal) break;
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
    await deps.persistStepToolResults(
      session.id,
      stepMessageId,
      st.allToolCalls.filter((tc) => tc.iteration === st.toolIteration),
    );
  } finally {
    publishStepToolsFinished(publishChunk, {
      turnId,
      stepIndex,
      messageId: stepMessageId,
      callIds: stepToolCallIds,
    });
  }

  return {
    workingDir,
    sessionWorktree,
    projectForState,
    projectRoot,
    workspaceReady,
    allowedRoots,
    sessionMode,
    planApproved,
    effectivePermissionConfig,
    permissionEvaluator,
    modeChangePending,
  };
}
