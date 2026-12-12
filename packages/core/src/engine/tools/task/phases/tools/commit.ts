/**
 * Шаг 3/3 фазы «батч тулов»: **фиксация** результата (ADR-095, шаг K3b).
 *
 * Выполняется последовательно, в порядке вызовов модели — ровно так, как
 * требует контракт провайдера: один `tool`-результат на каждый `tool_call`
 * (ADR-117), пары `tool_calls` → `tool` не рвутся даже на отказе/таймауте/
 * doom-loop (ADR-155). Здесь же событийная пара `tool_call.started`/
 * `tool_call.result` для вызовов, которые **не** дошли до обёртки исполнения
 * (ADR-118), запись `st.allSubagentToolCalls` (сводка `task`-результата),
 * `st.stepToolResults` и `metadata.tool_results` сообщения **своего** шага
 * (ADR-118 §1 / ADR-144 — точечно, под локом, без перезаписи истории).
 *
 * IPI-обёртка (ADR-146) применяется здесь только к неисполнявшимся вызовам и
 * сбою батча: у обычного вызова её уже сделал шаг исполнения — до публикации
 * `tool_call.result`, чтобы UI и история видели одинаковый контент.
 *
 * Логика перенесена дословно из `phases/execute-tools.ts` (K2d).
 */
import { generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import type { Message, ToolResult } from '@itphx/synth-shared';
import { appendChildMessage } from '../../child-session.js';
import { warning } from '../../../../../logger.js';
import { t as sm, i18n as i18nMeta } from '../../../../system-messages.js';
import { applySubagentContentFilter } from '../context.js';
import type { SubagentToolCallRecord } from '../../cycle-state.js';
import type { SubagentToolExecution, SubagentToolPlan } from '../tool-plan.js';
import type { ExecuteToolsInput } from './input.js';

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
export const persistChildStepToolResults = async (
  input: ExecuteToolsInput,
  messageId: string,
  toolResults: SubagentToolCallRecord[],
): Promise<void> => {
  const { childSessionId, extra } = input;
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
export const persistSubagentToolMessage = async (
  input: ExecuteToolsInput,
  tcId: string,
  toolName: string,
  content: string,
  args: Record<string, unknown>,
  extraMetadata?: Record<string, unknown>,
): Promise<void> => {
  const { childSessionId, extra, parentSessionId } = input;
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
 * PROP-127 (этап T3): фиксация вызова — последовательно, в порядке
 * вызовов модели. Здесь `messages` (LLM-контекст ребёнка), история
 * дочерней сессии и `st.allSubagentToolCalls` получают результаты в том же
 * порядке, что и вызовы модели: провайдерский контракт требует одного
 * tool-результата на каждый `tool_call` (ADR-117).
 */
export const commitSubagentToolCall = async (
  input: ExecuteToolsInput,
  plan: SubagentToolPlan,
  execution?: SubagentToolExecution,
): Promise<void> => {
  const {
    st, messages, stepIteration, extra, ctx, publishToolEvent,
  } = input;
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
    await persistSubagentToolMessage(input, plan.tcId, plan.name, plan.content, plan.args);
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

  await persistSubagentToolMessage(input, 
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
