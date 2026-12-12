/**
 * Успешный финал прогона саб-агента (ADR-095, шаг K3a).
 *
 * Единственный исход фазы, который **не** является отказом: обычное завершение,
 * остановка по лимиту шагов с отчётом, детерминированный отчёт по бюджету
 * контекста. Здесь же — Quality check и эскалация на fallback-модель
 * (ADR-034 Фаза 4): это часть успешного пути, а не отдельная ветка.
 *
 * Логика перенесена дословно из `finalize-turn.ts` (K2e): тела, комментарии,
 * порядок шагов и порядок публикации событий не менялись.
 *
 * Единственный вызов провайдера в фазе — перевызов fallback-модели при провале
 * Quality check. Контекст и медиа для него собраны фазой подготовки хода
 * (`phases/prepare-turn.ts`, шов `extra.prepareRequestMedia`), своей сборки
 * контекста здесь нет — запись переписи `provider-call-census` `delegated`.
 */
import { MessageRole } from '@itphx/synth-shared';
import type { LlmFinishReason, ReasoningBlock, TokenUsage, ToolResult } from '@itphx/synth-shared';
import type { LLMMessage } from '../../../../../providers/base.js';
import { t as sm } from '../../../../system-messages.js';
import { renderTodosSection } from '../../../todo.js';
import { readChildTodos, resetChildRecoveryBudget, todoMetadata } from '../context.js';
import type { FinalizeEnv } from './env.js';

/** Вход успешного финала (в т.ч. остановки по лимиту шагов с отчётом). */
export interface FinalizeCompletedInput {
  iteration: number;
  /** Прогон остановлен по лимиту шагов. */
  stepLimitReached: boolean;
  /** Лимит шагов строкой (метка/текст результата). */
  stepLimitValue: string;
  /** Отчёт по лимиту шагов не получен (пустой/пробельный ответ). */
  reportMissing: boolean;
  /** Причина завершения последней пустой попытки (диагностика). */
  emptyFinishReason: LlmFinishReason | undefined;
  /** Расход последней пустой попытки (диагностика). */
  emptyUsage: TokenUsage | undefined;
  /** Сработал предохранитель бюджета контекста. */
  contextBudgetExceeded: boolean;
  /** Оценка промпта в токенах на момент срабатывания предохранителя. */
  contextBudgetTokens: number;
  /** Размышления прогона (метаданные результата). */
  subagentReasoning: string;
  /** Блоки размышлений прогона (метаданные результата). */
  allSubagentReasoning: ReasoningBlock[];
  /** Тексты промежуточных шагов (метаданные результата). */
  allSubagentIntermediateTexts: Array<{ text: string; iteration: number }>;
  /** Routing-решение прогона (QA/эскалация и `<routed_by>`). */
  routingDecisionInfo?: { providerName: string; modelName: string; strategy: string } | undefined;
  /** LLM-контекст прогона — для fallback-перевызова QA-эскалации. */
  messages: LLMMessage[];
  /** Системный промпт прогона (второй аргумент `chat`). */
  llmSystemPrompt: string;
  /** Температура прогона (fallback-модель пула — ADR-034). */
  temperature?: number | undefined;
  /** Sampling прогона: `topP` (fallback-модель пула). */
  topP?: number | undefined;
  /** Sampling прогона: `topK` (fallback-модель пула). */
  topK?: number | undefined;
}

/**
 * Успешный финал прогона (в т.ч. остановка по лимиту шагов **с отчётом** —
 * «лимит с отчётом ≠ ошибка»): фоллбек причины отказа прав, метка лимита шагов,
 * Quality check и эскалация на fallback-модель (ADR-034 Фаза 4), финализация
 * дочерней сессии (очередь инъекций, расход, статус, бюджет автовосстановления
 * ADR-149) и сборка `<task_result>`.
 */
export async function finalizeCompletedTurn(
  env: FinalizeEnv,
  input: FinalizeCompletedInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode } = env;
  const { accumulateUsage, commitChildUsage, finalizeChildSession, dropChildSteerInjections, writeStopRecord } = env;
  const subagentModel = env.subagentModel();
  const {
    iteration, stepLimitReached, stepLimitValue, reportMissing, emptyFinishReason, emptyUsage,
    contextBudgetExceeded, contextBudgetTokens, subagentReasoning, allSubagentReasoning,
    allSubagentIntermediateTexts, messages, llmSystemPrompt, temperature, topP, topK,
  } = input;
  let routingDecisionInfo = input.routingDecisionInfo;

  if (st.subagentDenied && !st.finalContent) {
    st.finalContent = sm('task.stopped_by_deny');
    // ADR-150: durable-запись причины остановки (`denied`) — отказ прав
    // остановил прогон (содержательного ответа модели нет). Запись идёт
    // после фоллбек-текста: лента читается сверху вниз.
    await writeStopRecord({ reason: 'denied' });
  }

  const output = st.finalContent || sm('task.empty_response');
  // `[steps_limit]` — страховка (модель могла проигнорировать требование):
  // короткая причина + лимит, идёт ПОСЛЕ отчёта и не дублирует его.
  const stepsLimitBlock = stepLimitReached
    ? `\n\n${sm('task.steps_limit', { limit: stepLimitValue })}`
    : '';

  // ─── Quality check результата саб-агента (ADR-034 Фаза 4) ─────
  let qaPass: boolean | undefined;
  let qaReason: string | undefined;
  let qualityOutput = output;
  const escalationCfg = extra.routerConfig?.escalation;
  const sessionEscalation = extra.parentSessionSettings?.routingEscalation;
  const escalationEnabled = sessionEscalation?.enabled ?? escalationCfg?.enabled ?? false;

  if (extra.modelRouter && escalationEnabled && st.finalContent && routingDecisionInfo && !contextBudgetExceeded) {
    try {
      const qaResult = await extra.modelRouter.checkQuality(st.finalContent, {
        providerName: routingDecisionInfo.providerName,
        modelName: routingDecisionInfo.modelName,
        reason: routingDecisionInfo.strategy,
        strategy: routingDecisionInfo.strategy,
      }, extra.parentSessionSettings);
      qaPass = qaResult.pass;
      qaReason = qaResult.reason;
      // ADR-102: self-check — aux-вызов саб-агента; включаем в его суммарный
      // usage (счётчики ребёнка и `subagent_usage` родителя), без отдельной
      // записи аналитики — иначе двойной счёт через `subagent_usage`.
      if (qaResult.usage) accumulateUsage(qaResult.usage);

      // Пометить QA-информацию в дочерней сессии
      if (childSessionId && extra.sessionManager) {
        try {
          // Снимок нужен только чтобы найти id последнего assistant-сообщения;
          // запись — точечная по `id` (`mutateMessage`), `updatedAt` двигается
          // (паритет с прежним `updateSession`). История не перезаписывается.
          const childSession = await extra.sessionManager.getSession(childSessionId);
          const lastAssistantMsg = childSession
            ? [...childSession.messages].reverse().find(m => m.role === MessageRole.ASSISTANT)
            : undefined;
          if (lastAssistantMsg) {
            await extra.sessionManager.mutateMessage(childSessionId, lastAssistantMsg.id, (target) => {
              target.qa_pass = qaResult.pass;
              target.qa_reason = qaResult.reason;
            });
          }
        } catch {
          // не фатально
        }
      }

      // Эскалация на fallback-модель при FAIL
      if (!qaResult.pass) {
        const fallbackProvider = sessionEscalation?.fallbackProvider || escalationCfg?.fallbackProvider;
        const fallbackModel = sessionEscalation?.fallbackModel || escalationCfg?.fallbackModel;
        if (fallbackProvider && fallbackModel && extra.modelRouter) {
          const fbDecision = {
            providerName: fallbackProvider,
            modelName: fallbackModel,
            reason: 'escalation_fallback',
            strategy: 'default',
          };
          // Без sampling — прежняя арность вызова пула.
          const fbEffectiveProvider = (topP !== undefined || topK !== undefined)
            ? extra.modelRouter.getProvider(
              fbDecision, temperature, undefined, undefined, undefined, topP, topK,
            )
            : extra.modelRouter.getProvider(fbDecision, temperature);
          if (fbEffectiveProvider) {
            try {
              // Перевызываем с fallback-моделью (только последний user-запрос);
              // system — вторым аргументом chat, в messages его нет (ADR-070 §1.5).
              const fbMessages: LLMMessage[] = [];
              const userMsg = messages.find(m => m.role === 'user');
              if (userMsg) fbMessages.push(userMsg);
              const fbResponse = await fbEffectiveProvider.chat(
                fbMessages,
                llmSystemPrompt || undefined,
                undefined,
                false,
              );
              if (fbResponse.content) {
                st.finalContent = fbResponse.content;
                qualityOutput = fbResponse.content;
                qaPass = true;
                qaReason = sm('router.escalation', { provider: fallbackProvider, model: fallbackModel, reason: qaResult.reason });
                // ADR-102: эскалация — ещё один aux-вызов саб-агента в его
                // суммарный usage (раньше терялся).
                if (fbResponse.usage) accumulateUsage(fbResponse.usage);
                routingDecisionInfo = {
                  providerName: fallbackProvider,
                  modelName: fallbackModel,
                  strategy: 'escalation_fallback',
                };
              }
            } catch {
              // fallback не удался, оставляем оригинальный ответ
            }
          }
        }
      }
    } catch {
      // QA не удался, не блокируем
    }
  }

  // ADR-104 (решение 2026-10-28): границы шага больше не будет — остаток
  // очереди инъекций ребёнка снимаем до финализации (общая точка для
  // обычного завершения, шаг-лимита и бюджета контекста).
  await dropChildSteerInjections();

  // Финализировать дочернюю сессию.
  await commitChildUsage();
  await finalizeChildSession('completed');

  // ADR-149: успешный финал закрывает ход ребёнка — бюджет
  // автовосстановления («попытки на ход») сбрасывается. Для провала/отмены
  // счётчик остаётся: ход не завершён, автовосстановление ещё имеет смысл.
  await resetChildRecoveryBudget(extra.sessionManager, childSessionId);

  // ─── Формирование результата tool_result ──────────────────────
  const qualityBlock = qaPass !== undefined
    ? `<quality pass="${qaPass}" reason="${qaReason || ''}"/>\n`
    : '';
  const routedByBlock = routingDecisionInfo && routingDecisionInfo.strategy !== 'default'
    ? `<routed_by strategy="${routingDecisionInfo.strategy}" provider="${routingDecisionInfo.providerName}" model="${routingDecisionInfo.modelName}"/>\n`
    : '';
  const qaWarningText = qaPass === false
    ? `\n\n⚠️ Response failed the quality check: ${qaReason || 'unknown reason'}`
    : '';
  // ID дочерней сессии в content — родительская модель может прочитать
  // историю саб-агента тулом read_session_reference.
  const childSessionBlock = childSessionId
    ? `<child_session_id>${childSessionId}</child_session_id>\n`
    : '';

  // ADR-039: актуальный список задач ребёнка — часть результата для
  // вызывающего агента. В content — markdown с капом (30 пунктов), в
  // metadata — полный массив (данные UI/аналитики).
  const resultTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const resultTodosSection = renderTodosSection(resultTodos);

  // ADR-030: `agent_completed` — неблокирующий эмит успешного завершения
  // саб-агента (result — итоговый ответ).
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_completed', {
      agentId: childSessionId,
      result: qualityOutput,
    });
  }

  return {
    content: `<task_result>\n<summary>${description}</summary>\n${qualityBlock}${routedByBlock}${childSessionBlock}\n${qualityOutput}${qaWarningText}${stepsLimitBlock}${resultTodosSection ? `\n\n${resultTodosSection}` : ''}\n</task_result>`,
    metadata: {
      subagent_type: subagentType,
      description: description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      // Этап 1 roadmap 0.13 (блок 4): саб-агент остановлен по лимиту шагов.
      ...(stepLimitReached ? { step_limit_reached: true, step_limit: Number(stepLimitValue) } : {}),
      // Отчёт по лимиту шагов не получен (пустой/пробельный ответ) — прогон
      // успешен, но текстового отчёта нет: для диагностики и родительской модели.
      ...(reportMissing ? { report_missing: true } : {}),
      // Пустой финальный ответ модели (ADR-041 × ADR-150). Если повтор
      // помог — прогон успешен, но диагностика остаётся в метаданных:
      // `empty_retries` и причина последней пустой попытки. Служебные
      // сообщения повтора в результат родителя не входят (они — история ребёнка).
      ...(st.emptyResponseAttempts > 0
        ? {
          empty_retries: st.emptyResponseAttempts,
          ...(emptyFinishReason ? { finish_reason: emptyFinishReason } : {}),
          ...(emptyUsage ? { usage: emptyUsage } : {}),
        }
        : {}),
      // ADR-041 × continuation: прогон всё-таки дописал ответ после N
      // продолжений по лимиту вывода — прогон успешен, но факт обрезки
      // остаётся в метаданных (паритет с `empty_retries`).
      ...(st.outputLimitStreak > 0 ? { output_limit_retries: st.outputLimitStreak } : {}),
      // Предохранитель бюджета контекста: прогон завершён детерминированным
      // отчётом (статус `completed`), работа частично сделана.
      ...(contextBudgetExceeded
        ? { context_budget_exceeded: true, context_budget_tokens: contextBudgetTokens }
        : {}),
      reasoning: subagentReasoning || undefined,
      reasoning_blocks: allSubagentReasoning.length > 0 ? allSubagentReasoning : undefined,
      intermediate_text_blocks: allSubagentIntermediateTexts.length > 0 ? allSubagentIntermediateTexts : undefined,
      tool_calls: st.allSubagentToolCalls.length > 0 ? st.allSubagentToolCalls : undefined,
      final_content: st.finalContent || undefined,
      qa_pass: qaPass,
      qa_reason: qaReason || undefined,
      routing_strategy: routingDecisionInfo?.strategy,
      routing_provider: routingDecisionInfo?.providerName,
      routing_model: routingDecisionInfo?.modelName,
      // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения).
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      ...todoMetadata(resultTodos),
    },
  };
}
