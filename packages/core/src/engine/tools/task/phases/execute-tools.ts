/**
 * Фаза «батч тулов» цикла саб-агента (ADR-095, шаг K2d).
 *
 * Здесь живёт всё, что происходит между ответом модели с `tool_calls` и
 * следующим LLM-вызовом: подготовка вызовов к исполнению, approvals
 * (ADR-106/PROP-127 T5), исполнение батча, таймауты инструментов (ADR-143),
 * doom-loop (ADR-041) и фиксация парных `tool`-результатов (ADR-155).
 *
 * PROP-127 (этап T3): вызовы инструментов одного assistant-сообщения ребёнка
 * исполняются **параллельно**, а порядок вызовов модели остаётся значимым.
 * Фаза разбита на три шага (как в основной сессии, этап T2):
 *  1. **Подготовка** (последовательно, порядок вызовов модели): разбор
 *     аргументов, учёт doom-loop, публикация `tool_call.started`, проверка
 *     прав, ожидание подтверждения (`ask`) и сборка `ToolContext` каждого
 *     вызова. Здесь живут все счётчики и флаги прогона — они по определению
 *     последовательны («N одинаковых вызовов подряд», «вызов N+1 видит грант
 *     из вызова N»).
 *  2. **Исполнение** (параллельно): вызовы сегмента стартуют одновременно
 *     (`runToolBatch`), каждый со своим контекстом; исключение тула — результат
 *     тула (`tool.exec_error`), а не падение прогона.
 *  3. **Фиксация** (последовательно, порядок вызовов модели): публикация
 *     `tool_call.result`, `st.allSubagentToolCalls`, tool-сообщение в
 *     LLM-контексте ребёнка и запись результата в историю дочерней сессии.
 *
 * **Барьер.** Состояние, которое читают следующие вызовы этого цикла, — только
 * правила прав ребёнка (`derivedPermission.rules` и запись
 * `child.settings.permission`): их меняет ответ пользователя «Разрешить в
 * сессии» (`approval.once === false`) в ветке `ask`. Вызов, получивший такой
 * грант, завершает сегмент: следующий вызов готовится уже после его фиксации —
 * ровно как в последовательном цикле.
 *
 * Остальные «меняющие состояние» тулы здесь **не** барьер (вывод из кода, а не
 * по аналогии с основной сессией):
 *  - `plan_enter`/`plan_exit`/`task`/`question` саб-агенту запрещены правилом
 *    `deny` (`deriveSubagentPermission`, `engine/permission/derive.ts`) — они не
 *    исполняются вовсе, а `childSessionMode`/`childPlanMode`/`childPlanApproved`
 *    читаются циклом из снимка, снятого **до** цикла;
 *  - `project_*` меняют состояние **родительской** сессии/проекта
 *    (`extra.sessionId` — родитель; тулы читают его первым), а `todo_*` — список
 *    ребёнка (`extra.todoSessionId`); цикл читает снимок `ctx.workingDir`/
 *    `ctx.allowedRoots`, снятый до цикла, — их эффект следующим вызовам этого
 *    цикла не виден (как и в последовательном цикле).
 *
 * Логика перенесена дословно: тела, порядок фаз, порядок публикации событий и
 * порядок вызовов модели не менялись — изменился только способ доступа к
 * ресурсам прогона (поля `ExecuteToolsInput`, разобранные в локальные имена с
 * теми же именами, что были в замыкании тела цикла) и добавленный `export`.
 *
 * Ранних выходов **прогона** внутри батча нет: единственный `return null`
 * (`prepareSubagentToolCall`) — прежний пропуск «кривого» вызова без имени
 * тула, а терминальные исходы, наступающие после батча (hard-остановка
 * doom-loop, отчёт по лимиту шагов), — исходы фазы финализации (K2e), они
 * остались в теле цикла.
 */
import { generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import type {
  AgentDefinition, LlmFinishReason, McpServerToolSettings, Message, PermissionConfig,
  PlanMode, SessionMode, ToolContext, ToolDefinition, ToolResult,
} from '@itphx/synth-shared';
import type { LLMMessage } from '../../../../providers/base.js';
import { appendChildMessage } from '../child-session.js';
import { buildDenyResult, executeToolDef } from '../../tool-execution.js';
import { errorText } from '../../error-text.js';
import { runToolBatch, type ToolBatchOutcome } from '../../tool-batch.js';
import { inputIncompleteResult, isIncompleteToolCall } from '../../incomplete-call.js';
import { MAX_DOOM_LOOP_COUNT, type DoomLoopMode } from '../../../llm-error.js';
import { isPlanRestricted, type PermissionEvaluator, type PermissionCheckInput } from '../../../permission/evaluator.js';
import type { ApprovalRequest, PermissionApprovalManager } from '../../../permission/approval.js';
import { buildPermissionPreview } from '../../../permission/preview.js';
import { t as sm, i18n as i18nMeta } from '../../../system-messages.js';
import { warning } from '../../../../logger.js';
import { TOOL_PROGRESS_INTERVAL_MS } from '../../../turn-heartbeat.js';
import { applySubagentContentFilter, loadSubagentSecretsMap } from './context.js';
import type { SubagentCycleState, SubagentToolCallRecord } from '../cycle-state.js';
import type { SubagentToolEvents, SubagentToolExecution, SubagentToolPlan } from './tool-plan.js';
import type { TaskExtra } from '../types.js';

/**
 * Входы фазы «батч тулов».
 *
 * Мутабельные накопления прогона (`st`), история запроса (`messages` — фаза
 * дописывает в неё парные `tool`-результаты) и счётчик doom-loop (`doomTracker`,
 * общий на прогон) приходят объектами; ресурсы прогона (`childEvaluator`,
 * `childApprovalManager`) — значениями; производные конфигурации
 * (`derivedPermission`, `stepLimitValue`, снимок настроек ребёнка) — тоже
 * значениями, поэтому замыканий на тело цикла у фазы нет.
 */
export interface ExecuteToolsInput {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  /** LLM-контекст ребёнка: фаза дописывает в него парные `tool`-результаты. */
  messages: LLMMessage[];
  /** Вызовы модели этого шага (в порядке ответа) — вход фазы подготовки. */
  toolCalls: Record<string, unknown>[];
  /** Номер шага агента (события, записи вызовов, `metadata.tool_results`). */
  stepIteration: number;
  /** Причина завершения ответа шага — обрезанные аргументы (ADR-041). */
  stepFinishReason: LlmFinishReason | undefined;
  /** Лимит шагов строкой — текст отказа `tool.disabled_by_step_limit`. */
  stepLimitValue: string;
  /** Счётчик одинаковых вызовов за прогон (`tool:args` → сколько раз). */
  doomTracker: Map<string, number>;
  /** Режим защиты от зацикливания (`llm.doomLoop.mode`). */
  doomMode: DoomLoopMode;
  extra: TaskExtra;
  /** Контекст исполнения родителя (копируется на каждый вызов). */
  ctx: ToolContext;
  /** Дочерняя сессия: история результатов, события её канала, гранты. */
  childSessionId?: string | undefined;
  /** Сессия-владелец истории для дозаписи (`appendChildMessage`). */
  parentSessionId: string;
  /** Эффективные правила прав ребёнка (грант «в сессии» пишется сюда). */
  derivedPermission: PermissionConfig;
  /** Проверка прав ребёнка (ADR-029) — решение по каждому вызову. */
  childEvaluator: PermissionEvaluator;
  /** Ожидания подтверждений ребёнка (публикация/решение, ADR-106). */
  childApprovalManager: PermissionApprovalManager;
  /** Определение роли саб-агента (capabilities/SSH-ACL/браузерный профиль). */
  subagentDef?: AgentDefinition | undefined;
  /** Режим дочерней сессии (plan/act/yolo) — вход проверки прав. */
  childSessionMode: SessionMode;
  /** Режим плана дочерней сессии. */
  childPlanMode: PlanMode;
  /** План ребёнка утверждён. */
  childPlanApproved: boolean;
  /** Настройки MCP-тулов ребёнка — вход проверки прав. */
  childMcpToolSettings?: Record<string, McpServerToolSettings> | undefined;
  /** PROP-135: браузерный профиль прогона ребёнка. */
  childBrowserProfile?: string | undefined;
  /** Роль саб-агента (запись вызовов/события). */
  subagentType: string;
  /** Публикатор события инструмента в оба канала (родитель + ребёнок). */
  publishToolEvent: (
    type: 'tool_call.started' | 'tool_call.result' | 'tool_call.progress',
    data: Record<string, unknown>,
  ) => void;
}

/**
 * Фаза «батч тулов» одного шага: подготовка (последовательно) → исполнение
 * (параллельно, `runToolBatch`) → фиксация (последовательно) → запись
 * результатов вызовов в сообщение **своего** шага.
 *
 * Ничего не возвращает: результаты и события фиксируются на месте (как и
 * раньше), а терминальные исходы прогона решает цикл по накоплениям
 * (`st.doomHardStop`, `st.subagentDenied`, `st.stepLimitStep`).
 */
export async function executeToolBatch(input: ExecuteToolsInput): Promise<void> {
  const {
    st, messages, toolCalls, stepIteration, stepFinishReason, stepLimitValue,
    doomTracker, doomMode, extra, ctx, childSessionId, parentSessionId,
    derivedPermission, childEvaluator, childApprovalManager, subagentDef,
    childSessionMode, childPlanMode, childPlanApproved, childMcpToolSettings,
    childBrowserProfile, subagentType, publishToolEvent,
  } = input;


/**
 * ADR-118 §1 / ADR-144: `metadata.tool_results` сообщения **своего** шага
 * дочерней сессии — вызовы этой итерации (та же форма, что у
 * `st.allSubagentToolCalls`: `name`/`args`/`id`/`result`/`started_at`/
 * `completed_at`/`iteration`). Карточки инструментов живут на своём шаге,
 * а не в финальном агрегате: UI скрывает assistant-шаг без видимого текста
 * (`tool_chain`), пока у него нет `tool_results` — без этой записи в ленте
 * ребёнка был виден только последний шаг.
 *
 * Запись — **точечная** и **под локом сессии** (`withLock`, как
 * `_persistStepToolResults` оркестратора): история целиком не
 * переписывается, параллельные append/update не теряются. Идемпотентно
 * (тот же массив — без записи), best-effort: ошибка хранилища прогон не
 * роняет; сообщения нет — no-op.
 */
const persistChildStepToolResults = async (
  messageId: string,
  toolResults: SubagentToolCallRecord[],
): Promise<void> => {
  if (toolResults.length === 0) return;
  if (!childSessionId || !extra.sessionManager) return;
  const sessionId = childSessionId;
  const manager = extra.sessionManager;
  try {
    await manager.withLock(sessionId, async (s) => {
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
      await manager.updateMessage(sessionId, {
        ...target,
        metadata: { ...(target.metadata ?? {}), tool_results: toolResults },
      });
    });
  } catch (err) {
    warning(
      'SUBAGENT',
      `Не удалось записать результаты вызовов в сообщение шага ${messageId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
};

  /**
   * Запись tool-результата в историю дочерней сессии (best-effort):
   * ошибка записи не роняет прогон — результат всё равно уходит модели.
   */
  const persistSubagentToolMessage = async (
    tcId: string,
    toolName: string,
    content: string,
    args: Record<string, unknown>,
    extraMetadata?: Record<string, unknown>,
  ): Promise<void> => {
    if (!childSessionId || !extra.sessionManager) return;
    try {
      const toolResultMsg: Message = {
        id: generateId(),
        role: MessageRole.TOOL,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(content)],
        content,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        toolCallId: tcId,
        metadata: {
          ...(extraMetadata ?? {}),
          stream_id: extra.streamId,
          tool_chain: true,
          tool_name: toolName,
          args,
        },
      };
      // ADR-148 (этап 1): tool-результат шага ребёнка — точечно, без чтения истории.
      await appendChildMessage(
        extra.sessionManager, extra.eventBus, parentSessionId, childSessionId, toolResultMsg,
      );
    } catch {
      // не фатально
    }
  };

  /**
   * Исполнение вызова в фазе исполнения батча.
   *
   * Исключение тула — результат тула (`tool.exec_error`), а не падение
   * прогона: ровно так же, как `executeToolDef` отдаёт ошибку исполнения
   * сама (пара assistant(tool_calls) → tool не рвётся), и так же, как в
   * основном цикле сессии (PROP-127, этап T2).
   */
  const runSubagentTool = async (
    toolDef: ToolDefinition | undefined,
    toolName: string,
    toolArgs: Record<string, unknown>,
    toolExecContext: ToolContext,
  ): Promise<ToolResult> => {
    if (!toolDef) {
      return {
        content: sm('tool.not_found', { tool: toolName }),
        isError: true,
        metadata: { i18n: i18nMeta('tool.not_found', { tool: toolName }) },
      };
    }
    try {
      return await executeToolDef(toolDef, toolArgs, toolExecContext, toolName);
    } catch (execError) {
      const errText = errorText(execError);
      return {
        content: sm('tool.exec_error', { tool: toolName, error: errText }),
        isError: true,
        metadata: { i18n: i18nMeta('tool.exec_error', { tool: toolName, error: errText }) },
      };
    }
  };

  /**
   * PROP-127 (этап T3): подготовка вызова — последовательно, в порядке
   * вызовов модели. Возвращает `null` для «кривого» вызова (без имени
   * тула) — такой вызов пропускается целиком (поведение прежнее).
   */
  const prepareSubagentToolCall = async (
    tc: Record<string, unknown>,
  ): Promise<SubagentToolPlan | null> => {
    const tcId = (tc.id as string) || `subcall_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const func = tc.function as { name: string; arguments: string | Record<string, unknown> } | undefined;
    /** Что уже опубликовано по этому вызову (ADR-118). */
    const events: SubagentToolEvents = { started: false, result: false };
    /**
     * ADR-118: обёртка исполнения вызова — события по факту.
     *
     * `started` — в момент фактического старта (вызов батча), затем вызов
     * исполняется, проходит IPI-обёртку и только тогда публикуется
     * `result`: быстрый вызов больше не висит «выполняется» всё время
     * работы медленного соседа (например `task` рядом с `plan_write`).
     *
     * ADR-118 §5 (addendum «живость хода»): пока вызов исполняется, раз в
     * `TOOL_PROGRESS_INTERVAL_MS` в оба канала уходит `tool_call.progress`
     * (в дочерний — обычной карточкой, без `parent_call_id`). Таймер гасится
     * в `finally`: публикаций после `result` нет.
     */
    const instrumentRun = (
      name: string,
      args: Record<string, unknown>,
      execute: () => Promise<ToolResult>,
    ): (() => Promise<SubagentToolExecution>) => async () => {
      if (!events.started) {
        events.started = true;
        publishToolEvent('tool_call.started', {
          stream_id: extra.streamId,
          session_id: extra.sessionId,
          call_id: tcId,
          name,
          arguments: args,
          iteration: stepIteration,
          // Вложенность внутренних вызовов саб-агента под блоком `task`
          // в родительском стриме (UI строит дерево по parent_call_id).
          parent_call_id: extra.callId,
        });
      }
      const startedAt = Date.now();
      const progressTimer = setInterval(() => {
        publishToolEvent('tool_call.progress', {
          stream_id: extra.streamId,
          session_id: extra.sessionId,
          call_id: tcId,
          name,
          iteration: stepIteration,
          elapsed_ms: Date.now() - startedAt,
          parent_call_id: extra.callId,
        });
      }, TOOL_PROGRESS_INTERVAL_MS);
      // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
      if (typeof progressTimer.unref === 'function') progressTimer.unref();
      try {
        const raw = await execute();
        // IPI-защита: тот же слой, что в основном ходе, — ДО публикации и
        // персиста, чтобы UI и история видели одинаковый контент.
        const result = applySubagentContentFilter(extra, name, args, raw, ctx);
        if (!events.result) {
          events.result = true;
          publishToolEvent('tool_call.result', {
            stream_id: extra.streamId,
            session_id: extra.sessionId,
            call_id: tcId,
            name,
            result,
            iteration: stepIteration,
            parent_call_id: extra.callId,
          });
        }
        return { result, finalized: true };
      } finally {
        clearInterval(progressTimer);
      }
    };

    // Шаг-лимит (паритет с opencode): вызов запрещён `toolChoice: 'none'`,
    // но провайдер его вернул. Не исполняем — пишем парный error-результат,
    // чтобы assistant(tool_calls) не остался без `tool`.
    if (st.stepLimitStep) {
      const toolName = func?.name || 'unknown';
      const limitParams = { tool: toolName, limit: stepLimitValue };
      const limited: ToolResult = {
        content: sm('tool.disabled_by_step_limit', limitParams),
        isError: true,
        metadata: {
          i18n: i18nMeta('tool.disabled_by_step_limit', limitParams),
          isError: true,
        },
      };
      return {
        kind: 'step-limit',
        tcId,
        name: toolName,
        args: {},
        events,
        startedAt: new Date().toISOString(),
        result: limited,
        grantsSession: false,
      };
    }

    // «Кривой» вызов модели (без имени инструмента) — пропускаем целиком:
    // ни `tool_call.started`, ни парного tool-результата (в отличие от
    // цикла основной сессии — здесь поведение прежнее).
    if (!func?.name) return null;

    const toolName = func.name;
    let toolArgs: Record<string, unknown>;
    if (typeof func.arguments === 'string') {
      // ADR-041 × opencode `tool.input-incomplete`: ответ оборван лимитом
      // вывода (`finish_reason: length`) — JSON аргументов может быть
      // недописан. Такой вызов НЕ исполняем (пустые args дали бы модели
      // «malformed JSON»/ошибку схемы), а пишем парный error-результат
      // с причиной и подсказкой.
      if (isIncompleteToolCall(stepFinishReason, func.arguments)) {
        return {
          kind: 'short-circuit',
          tcId,
          name: toolName,
          args: {},
          events,
          startedAt: new Date().toISOString(),
          result: inputIncompleteResult(toolName),
          grantsSession: false,
        };
      }
      try { toolArgs = JSON.parse(func.arguments); } catch { toolArgs = {}; }
    } else {
      toolArgs = func.arguments || {};
    }

    const tcStartedAt = new Date().toISOString();

    // Защита от зацикливания: одинаковый вызов с одинаковыми аргументами.
    // Счётчик общий на весь прогон, поэтому считается последовательно, в
    // порядке вызовов модели (фаза подготовки).
    const doomKey = `${toolName}:${JSON.stringify(toolArgs)}`;
    const doomCount = (doomTracker.get(doomKey) || 0) + 1;
    doomTracker.set(doomKey, doomCount);

    if (doomCount >= MAX_DOOM_LOOP_COUNT) {
      // Hard-режим: прогон завершается после фиксации этого вызова (ниже).
      // Счётчик/инструмент нужны и для durable-записи (`metadata.doom_loop`),
      // и для конверта `task_result` родителю.
      if (doomMode === 'hard') st.doomHardStop = { tool: toolName, count: doomCount };
      return {
        kind: 'doom',
        tcId,
        name: toolName,
        args: toolArgs,
        events,
        startedAt: tcStartedAt,
        content: sm('tool.doom_loop', { tool: toolName, count: String(doomCount) }),
        grantsSession: false,
      };
    }

    // ADR-118: `tool_call.started` здесь НЕ публикуется — событие ушло в
    // обёртку исполнения (`instrumentRun`): подготовка идёт последовательно
    // по всему сегменту, а вызов стартует позже и может ждать подтверждения.

    const toolDef = extra.toolRegistry?.get(toolName);
    // Контекст исполнения тула — свой на каждый вызов (PROP-127): собирается
    // на фазе подготовки (последовательно) и используется только этим
    // вызовом.
    const toolExecContext: ToolContext = {
      ...ctx,
      abortSignal: ctx.abortSignal,
      // Сессия тула ребёнка — **его собственная** (реестр блокирующих и
      // фоновых прогонов, лог процесса, audit исполнений, терминалы,
      // egress-журнал): `execute_shell`/`ssh_exec`/`script_run` внутри
      // сабагента принадлежат ребёнку (`POST /sessions/<child>/background`
      // отвязывает их, `detachAll(parent)` — нет). `extra.sessionId`
      // остаётся родительским (события/permission/проектный и
      // automation-скоуп, обфускация Gateway) — см. аудит в
      // `packages/core/AGENTS.md`. Без дочерней сессии — как было.
      ...(childSessionId ? { sessionId: childSessionId } : {}),
      // PROP-124 §2: ключи SSH — по роли **ребёнка**, а не родителя:
      // `agentIds` — ACL ключа, и ключ родителя (другой роли) сабагенту
      // не принадлежит. Сборка — копия extra (объект родителя не меняем);
      // без сборщика — fail-closed (ключи не выдаются вовсе).
      extra: {
        ...(extra as unknown as Record<string, unknown>),
        // ADR-029/ADR-126 §5: правила прав **ребёнка** — эффективные правила
        // прогона (резолв по цепочке `parentId` + `deny`-дополнения роли):
        // собственные правила сессии ребёнка больше не содержат копии
        // правил родителя (chain-no-copy). Это нужно тулу `script_list`
        // (скрытие deny-скриптов) и не дублирует enforcement
        // permission-слоя (`childEvaluator`).
        permissionConfig: derivedPermission,
        // ADR-039: todo-тулы ребёнка меняют **его** список, а не список
        // родителя. `sessionId` в extra остаётся родительским (события,
        // permission.ask/replied, проектный/automation-скоуп).
        todoSessionId: childSessionId,
        // PROP-135 (браузерный контур): профиль ребёнка — его роль/проект.
        executionBrowserProfile: childBrowserProfile,
        sshSecrets: extra.sshSecretsFor
          ? extra.sshSecretsFor({
              agentRole: subagentDef?.id ?? subagentType,
              isPlan: isPlanRestricted(childSessionMode, childPlanMode, childPlanApproved),
            })
          : async () => [],
      },
    };

    // ADR-029: permission-check саб-агента — permissions дочерней сессии
    // (родитель + deny-дополнения) применяются к каждому tool_call.
    //
    // PROP-127 (этап T5): вход проверки сохраняем — после гранта
    // «Разрешить в сессии» его можно переоценить (соседний запрос,
    // покрытый новым правилом, одобряется без нового вопроса).
    const checkInput: PermissionCheckInput = {
      toolName,
      params: toolArgs,
      workingDir: ctx.workingDir,
      // ADR-114: периметр дочерней сессии тот же, что у родителя (она
      // наследует рабочий каталог worktree) — корень проекта тоже «свой».
      ...(ctx.allowedRoots && ctx.allowedRoots.length > 0 ? { allowedRoots: ctx.allowedRoots } : {}),
      capabilities: toolDef?.capabilities,
      agentCapabilities: subagentDef?.capabilities,
      sessionMode: childSessionMode,
      planMode: childPlanMode,
      planApproved: childPlanApproved,
      mcpToolSettings: childMcpToolSettings,
      shellPolicy: extra.shellPolicy ?? undefined,
      protectedPaths: extra.protectedPaths ?? undefined,
      protectedPathsEnabled: extra.protectedPathsEnabled,
      // ADR-070 §2.9.1: зависимость окружения (git/rg/sh) — как у родителя.
      runtimeDeps: extra.runtimeDeps,
      // ADR-075: гейт рабочего каталога проекта — как у родителя.
      workspaceReady: extra.workspaceReady,
    };
    const permissionDecision = childEvaluator.check(checkInput);

    // Журнал решений по правам (`scope:'permission'`): в режиме
    // `audit.permission.mode='all'` пишется и **автоматическое** решение по
    // правилу (`outcome:'rule'`); `ask` решением не является (его исход
    // пишет шов ожидания подтверждения), в `decisions` записи нет —
    // фильтр режима внутри шва. Сессия записи — родительская
    // (`extra.sessionId`): туда же публикуются ask'и ребёнка.
    if (permissionDecision.action !== 'ask' && extra.sessionId) {
      extra.permissionAudit?.rule({
        sessionId: extra.sessionId,
        toolName,
        action: permissionDecision.action,
        ...(permissionDecision.matchedRule
          ? { matchedRule: permissionDecision.matchedRule }
          : {}),
        callId: tcId,
        ...(extra.streamId ? { turnId: extra.streamId } : {}),
        ...(toolName === 'execute_shell' && typeof toolArgs.command === 'string'
          ? { command: toolArgs.command }
          : {}),
      });
    }

    if (permissionDecision.action === 'deny') {
      return {
        kind: 'resolved',
        tcId,
        name: toolName,
        args: toolArgs,
        events,
        startedAt: tcStartedAt,
        result: buildDenyResult({
          reason: permissionDecision.reason,
          matchedRule: permissionDecision.matchedRule,
          messageId: permissionDecision.messageId,
          params: permissionDecision.params as Record<string, string> | undefined,
          contextConfig: extra.contextConfig,
        }),
        userDenied: false,
        grantsSession: false,
      };
    }

    if (permissionDecision.action === 'ask') {
      // ask публикуется в родительскую сессию (extra.sessionId) —
      // пользователь основной сессии видит запрос и отвечает.
      const approvalAskReason = extra.contextConfig && permissionDecision.messageId
        ? (extra.contextConfig.getSecurityMessage(permissionDecision.messageId, 'en', permissionDecision.params)
          ?? permissionDecision.reason)
        : permissionDecision.reason;
      // ADR-029 (аддитивно): превью изменений — как в основном ходе:
      // пользователь видит, ЧТО именно саб-агент собирается изменить.
      const preview = await buildPermissionPreview({
        toolName,
        args: toolArgs,
        workingDir: ctx.workingDir,
        secretsMap: await loadSubagentSecretsMap(extra),
      });
      const approval: ApprovalRequest = {
        approvalId: `approval_${tcId}`,
        callId: tcId,
        // Миграция 056: вызов лежит в истории **ребёнка** (`childSessionId`),
        // хотя ask публикуется в сессию родителя (см. `prepareWaiter` ниже).
        // Значение передаётся явно — здесь владелец истории известен; без него
        // ответ на восстановленное подтверждение искал бы открытый вызов
        // обходом дерева сессий. Прогон без дочерней сессии (`context_mode:
        // none`) историю не пишет вовсе — тогда поля нет, и запись остаётся
        // legacy-формой (доигрывать такой вызов всё равно неоткуда).
        ...(childSessionId ? { callSessionId: childSessionId } : {}),
        toolName,
        arguments: toolArgs,
        reason: approvalAskReason,
        ...(preview ? { preview } : {}),
        // Структурная причина ask'а («виновник») — как в основном ходе.
        trigger: {
          ...(permissionDecision.messageId ? { messageId: permissionDecision.messageId } : {}),
          ...(permissionDecision.params ? { params: permissionDecision.params } : {}),
          ...(permissionDecision.matchedRule ? { matchedRule: permissionDecision.matchedRule } : {}),
          ...(permissionDecision.askKind ? { askKind: permissionDecision.askKind } : {}),
        },
      };
      // PROP-127 (этап T5): ожидание готовится здесь, публикуется и
      // ждётся в параллельной фазе — несколько `ask` одного шага висят
      // одновременно.
      const waiter = childApprovalManager.prepareWaiter(
        extra.sessionId!,
        approval,
        derivedPermission.askTimeoutMs,
        // «Стоп» родителя снимает ожидание подтверждения (иначе тул
        // висел бы до ask-таймаута).
        ctx.abortSignal,
      );
      return {
        kind: 'ask',
        tcId,
        name: toolName,
        args: toolArgs,
        events,
        startedAt: tcStartedAt,
        waiter,
        approval,
        checkInput,
        permissionDecision,
        run: instrumentRun(toolName, toolArgs, () =>
          runSubagentTool(toolDef, toolName, toolArgs, toolExecContext)),
        grantsSession: false,
      };
    }

    // allow — обычное выполнение
    return {
      kind: 'execute',
      tcId,
      name: toolName,
      args: toolArgs,
      events,
      startedAt: tcStartedAt,
      run: instrumentRun(toolName, toolArgs, () =>
        runSubagentTool(toolDef, toolName, toolArgs, toolExecContext)),
      grantsSession: false,
    };
  };

  /**
   * PROP-127 (этап T3): фиксация вызова — последовательно, в порядке
   * вызовов модели. Здесь `messages` (LLM-контекст ребёнка), история
   * дочерней сессии и `st.allSubagentToolCalls` получают результаты в том же
   * порядке, что и вызовы модели: провайдерский контракт требует одного
   * tool-результата на каждый `tool_call` (ADR-117).
   */
  const commitSubagentToolCall = async (
    plan: SubagentToolPlan,
    execution?: SubagentToolExecution,
  ): Promise<void> => {
    // Защита от зацикливания: в `tool_calls` вызов не попадает — в историю
    // пишется только парный tool-результат (поведение прежнее).
    // ADR-118: событийная пара публикуется здесь (вызов не исполнялся,
    // но без неё UI оставил бы карточку без результата).
    if (plan.kind === 'doom') {
      if (!plan.events.started) {
        plan.events.started = true;
        publishToolEvent('tool_call.started', {
          stream_id: extra.streamId,
          session_id: extra.sessionId,
          call_id: plan.tcId,
          name: plan.name,
          arguments: plan.args,
          iteration: stepIteration,
          parent_call_id: extra.callId,
        });
      }
      if (!plan.events.result) {
        plan.events.result = true;
        publishToolEvent('tool_call.result', {
          stream_id: extra.streamId,
          session_id: extra.sessionId,
          call_id: plan.tcId,
          name: plan.name,
          result: { content: plan.content, isError: true },
          iteration: stepIteration,
          parent_call_id: extra.callId,
        });
      }
      messages.push({
        id: '', role: 'tool',
        content: plan.content,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false, pinned: false, branchId: '',
        toolCallId: plan.tcId,
      });
      await persistSubagentToolMessage(plan.tcId, plan.name, plan.content, plan.args);
      return;
    }

    // Ожидание подтверждения решено в параллельной фазе — сюда попасть
    // не должно (план `ask` превращается в `execute`/`resolved`).
    if (plan.kind === 'ask') return;

    // Шаг-лимит и обрезанный вызов: аргументы в истории пустые
    // (результат известен без исполнения), а признак ошибки —
    // принудительный (поведение прежнее).
    const isStepLimit = plan.kind === 'step-limit';
    /** Аргументы недоступны: вызов не исполнялся (`step-limit`/`short-circuit`). */
    const argsUnavailable = isStepLimit || plan.kind === 'short-circuit';
    let toolResult: ToolResult;
    /** Результат уже обёрнут IPI-слоем в фазе исполнения. */
    let finalized = false;
    if (plan.kind === 'execute') {
      // Результат приходит из батча; запасной вариант — тот же
      // error-результат тула (исполнитель не отдал результат).
      toolResult = execution?.result ?? {
        content: sm('tool.exec_error', { tool: plan.name, error: 'unknown error' }),
        isError: true,
        metadata: { i18n: i18nMeta('tool.exec_error', { tool: plan.name, error: 'unknown error' }) },
      };
      finalized = execution?.finalized === true;
    } else {
      toolResult = plan.result;
    }

    // IPI-защита: единый слой фильтрации контента инструментов (та же
    // логика, что в основном ходе и шаге пайплайна) — обёртка по матрице
    // доверия, экранирование маркеров блока, словарная детекция и политика
    // flag/sanitize/block. В обычном ходе обёртка сделана фазой исполнения
    // (вместе с публикацией `tool_call.result`) — здесь она нужна только
    // неисполняемым вызовам и сбою батча.
    if (!finalized) {
      toolResult = applySubagentContentFilter(
        extra,
        plan.name,
        argsUnavailable ? {} : plan.args,
        toolResult,
        ctx,
      );
    }

    if (!plan.events.started) {
      // Вызов не дошёл до обёртки исполнения (отказ прав/подтверждения) —
      // «старт» фиктивный, но событийная пара нужна.
      plan.events.started = true;
      publishToolEvent('tool_call.started', {
        stream_id: extra.streamId,
        session_id: extra.sessionId,
        call_id: plan.tcId,
        name: plan.name,
        arguments: argsUnavailable ? {} : plan.args,
        iteration: stepIteration,
        parent_call_id: extra.callId,
      });
    }
    if (!plan.events.result) {
      plan.events.result = true;
      publishToolEvent('tool_call.result', {
        stream_id: extra.streamId,
        session_id: extra.sessionId,
        call_id: plan.tcId,
        name: plan.name,
        result: toolResult,
        iteration: stepIteration,
        parent_call_id: extra.callId,
      });
    }

    // ADR-118 §1: одна запись — в сводку прогона (`task`-результат) и в
    // аккумулятор **своего** шага (`metadata.tool_results` сообщения шага).
    const toolCallRecord: SubagentToolCallRecord = {
      name: plan.name,
      args: argsUnavailable ? {} : plan.args,
      id: plan.tcId,
      result: { content: toolResult.content, isError: argsUnavailable ? true : toolResult.isError },
      started_at: plan.startedAt,
      completed_at: new Date().toISOString(),
      iteration: stepIteration,
    };
    st.allSubagentToolCalls.push(toolCallRecord);
    st.stepToolResults.push(toolCallRecord);

    messages.push({
      id: '', role: 'tool',
      content: toolResult.content,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false, pinned: false, branchId: '',
      toolCallId: plan.tcId,
    });

    await persistSubagentToolMessage(
      plan.tcId,
      plan.name,
      toolResult.content,
      argsUnavailable ? {} : plan.args,
      plan.kind === 'step-limit' || plan.kind === 'short-circuit' ? plan.result.metadata : undefined,
    );

    // ADR-029 (обновлено 2026-10-29): отказ (в т.ч. ask→deny) больше не
    // обрывает цикл — модель получает `tool_result` и может выбрать другой
    // инструмент. Флаг нужен только для фоллбек-текста `task.stopped_by_deny`,
    // если содержательного ответа не будет.
    if (plan.kind === 'resolved' && plan.userDenied) {
      st.subagentDenied = true;
    }
  };

  /**
   * PROP-127 (этап T3): один сегмент батча — исполнение (параллельно)
   * и фиксация (последовательно). Подготовка сегмента уже выполнена.
   */
  const runSubagentToolSegment = async (segment: SubagentToolPlan[]): Promise<void> => {
    // Фаза 2a — подтверждения (PROP-127 T5): все `ask` сегмента
    // публикуются **разом** — несколько подтверждений висят одновременно,
    // а отказ по любому гасит остальные (каскад). Решения обрабатываются
    // по порядку вызовов модели.
    const askPlans = segment.filter(
      (plan): plan is Extract<SubagentToolPlan, { kind: 'ask' }> => plan.kind === 'ask',
    );
    childApprovalManager.publishWaiters(askPlans.map((plan) => plan.waiter));

    const resolved: SubagentToolPlan[] = [];
    let grantIndex = -1;
    for (const plan of segment) {
      if (plan.kind !== 'ask') {
        resolved.push(plan);
        continue;
      }
      const approval = await plan.waiter.decision;
      if (approval.approved) {
        let grantsSession = false;
        if (approval.once === false) {
          // «Разрешить в сессии» — allow-правило в permissions дочерней
          // сессии. Правило меняется **до** исполнения вызова, и следующие
          // вызовы батча обязаны его видеть — поэтому такой вызов
          // заканчивает сегмент (барьер).
          derivedPermission.rules[plan.name] = 'allow';
          grantsSession = true;
          if (childSessionId && extra.sessionManager) {
            try {
              // Грант «в сессии» — точечно: полная запись снимка затирала
              // параллельные точечные записи истории. `updatedAt` двигается
              // (паритет с прежним `updateSession`); правило ставится по
              // свежему документу внутри мутатора.
              await extra.sessionManager.mutateMeta(childSessionId, (meta) => {
                meta.settings = {
                  ...meta.settings,
                  permission: { ...derivedPermission },
                };
              });
            } catch {
              // не фатально
            }
          }
          if (grantIndex < 0) grantIndex = resolved.length;
          // Переоценка ожидающих подтверждений (паритет с opencode, ветка
          // `always`): новое правило может разрешить соседний запрос — он
          // одобряется без нового вопроса пользователю.
          for (const other of askPlans) {
            if (other.waiter.settled) continue;
            // Переоценка идёт с ТЕМ ЖЕ входом, что и исходная проверка в
            // фазе подготовки. Для цикла саб-агента это не меняет ничего:
            // слой Authority к проверке прав ребёнка не подключён вовсе
            // (`childEvaluator` — без `authorityGate`), контекста хода в
            // проверке нет. Правило едино для обоих циклов: переоценка не
            // должна видеть прав БОЛЬШЕ, чем видела исходная проверка.
            const recheck = childEvaluator.check({ ...other.checkInput });
            if (recheck.action === 'allow') {
              other.waiter.resolve({ approved: true, action: 'allow' });
              // Событие — UI убирает карточку подтверждения (пользователь
              // её не отвечал: решение принято грантом по соседнему
              // запросу).
              extra.eventBus?.publish(extra.sessionId!, 'permission.replied', {
                approval_id: other.approval.approvalId,
                session_id: extra.sessionId!,
                approved: true,
                action: 'allow',
                auto_approved: true,
              });
            }
          }
        }
        resolved.push({
          kind: 'execute',
          tcId: plan.tcId,
          name: plan.name,
          args: plan.args,
          events: plan.events,
          startedAt: plan.startedAt,
          run: plan.run,
          grantsSession,
        });
        continue;
      }
      const why = approval.timeout
        ? sm('permission.ask_timeout')
        : approval.cancelled
          ? sm('permission.ask_cancelled')
          : approval.noSubscribers
            ? sm('permission.ask_no_subscribers')
            : sm('permission.ask_denied');
      resolved.push({
        kind: 'resolved',
        tcId: plan.tcId,
        name: plan.name,
        args: plan.args,
        events: plan.events,
        startedAt: plan.startedAt,
        result: buildDenyResult({
          reason: plan.permissionDecision.reason,
          matchedRule: plan.permissionDecision.matchedRule,
          messageId: plan.permissionDecision.messageId,
          params: plan.permissionDecision.params as Record<string, string> | undefined,
          contextConfig: extra.contextConfig,
          contentSuffix: ` (${why})`,
          defaultI18n: false,
        }),
        // Отказ пользователя (не таймаут и не «нет подписчиков»).
        userDenied: !approval.timeout && !approval.noSubscribers && !approval.cancelled,
        grantsSession: false,
      });
    }

    // Фаза 2b — исполнение (параллельно): вызовы сегмента стартуют до
    // завершения первого; ошибка одного вызова не роняет остальные.
    // Грант «Разрешить в сессии» — барьер: вызовы после него исполняются
    // отдельным батчем (как в последовательном цикле, где грант завершал
    // сегмент).
    const execEntries: Array<{
      plan: Extract<SubagentToolPlan, { kind: 'execute' }>;
      index: number;
    }> = [];
    resolved.forEach((plan, index) => {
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

    const outcomes = new Map<string, ToolBatchOutcome<SubagentToolExecution>>();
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
    for (const plan of resolved) {
      if (plan.kind !== 'execute') {
        await commitSubagentToolCall(plan);
        continue;
      }
      const outcome = outcomes.get(plan.tcId);
      if (outcome?.ok) {
        await commitSubagentToolCall(plan, outcome.value);
        continue;
      }
      // Батч не падает целиком: упавший вызов — его слот. Результат —
      // обычный error-результат тула, прогон продолжается, а пара
      // assistant(tool_calls) → tool не рвётся.
      const errText = outcome && !outcome.ok ? errorText(outcome.error) : 'unknown error';
      await commitSubagentToolCall(plan, {
        result: {
          content: sm('tool.exec_error', { tool: plan.name, error: errText }),
          isError: true,
          metadata: { i18n: i18nMeta('tool.exec_error', { tool: plan.name, error: errText }) },
        },
        // Обёртка не отработала — IPI-слой применит фаза фиксации.
        finalized: false,
      });
    }
  };

  // Фаза 1 — подготовка (последовательно, порядок вызовов модели).
  // Подтверждения (`ask`) не ждут здесь — они публикуются и ждутся в
  // параллельной фазе (PROP-127 T5): несколько подтверждений одного шага
  // висят одновременно.
  const toolSegment: SubagentToolPlan[] = [];
  for (const tc of toolCalls) {
    const plan = await prepareSubagentToolCall(tc);
    // «Кривой» вызов (без имени тула) — пропускаем целиком (поведение
    // прежнее): ни событий, ни парного результата.
    if (!plan) continue;
    toolSegment.push(plan);
  }
  if (toolSegment.length > 0) {
    await runSubagentToolSegment(toolSegment);
  }
  // ADR-118 §1/ADR-144: результаты вызовов шага — точечно в сообщение
  // **своего** шага (под локом, без перезаписи истории). Именно эта запись
  // делает шаг видимым в ленте ребёнка (`tool_chain` без `tool_results`
  // UI скрывает). Шаг без вызовов (и ветки без батча — отчёт по лимиту,
  // отмена, ошибка провайдера) записи не делает: массив пуст.
  if (st.stepToolResults.length > 0) {
    await persistChildStepToolResults(st.stepMessageId, st.stepToolResults);
  }
}
