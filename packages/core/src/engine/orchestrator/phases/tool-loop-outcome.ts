/**
 * ADR-095 (шаг O6): **исход шага** — четвёртая фаза цикла Tool Use
 * (`_processMessage`): решение «что делать с шагом» и его фиксация.
 *
 * Фаза получает исход вызова (`ToolLoopCallResult`, шаг O4b) и решает ровно
 * то, что раньше решалось в теле цикла:
 *
 * - **прерывание генерации** (ADR-104): шаг закрывается сообщением с маркером
 *   `interrupted`, ход продолжается (`next-step`);
 * - **«Стоп»** (ADR-005): частичный текст сохраняется сообщением шага,
 *   публикуются `stream.cancelled`, `step.finished` и `turn.finished`
 *   (`terminal`, ход закрыт);
 * - **сбой вызова**: один принудительный повтор после сжатия контекста
 *   (`retry`), иначе — черновик закрывается ошибкой, шаг и ход получают
 *   `error`-статус (`failed`: контекст сбоя и durable-запись делает фасад);
 * - **лимит вывода** (ADR-041 × continuation): обрезанный ответ без вызовов
 *   инструментов — не финал: инструкция продолжить (`next-step`), «reasoning-
 *   only» обрезка и исчерпанная серия — терминальный исход `output_limit` с
 *   фоллбек-текстом (`final`);
 * - **финальный ответ** (вызовов нет): `st.finalContent`, черновик становится
 *   сообщением хода (`final` — дальше эпилог `process-finalize`);
 * - **шаг с вызовами**: сообщение шага фиксируется (`draft.finalize`), вызовы
 *   публикуются частями (`part.updated`), шаг закрывается `step.finished`
 *   (`step-done` — дальше батч тулов, шаг O5).
 *
 * Логика перенесена дословно: порядок публикаций, условия, тексты и
 * комментарии не менялись. Изменились способ доступа к среде оркестратора
 * (`deps.*` вместо `this._X`) и то, что решения едут наружу значением
 * (`ToolLoopOutcomeResult`): фасад по-прежнему исполняет их — `continue`
 * (`retry`/`next-step`), `break` (`final`), освобождение ресурсов прогона и
 * терминальный возврат (`terminal`/`failed`).
 *
 * Эпилог метода (`runProcessFinalize` и хвосты `catch`/`finally`) осознанно
 * остался в фасаде: он работает с ресурсами **прогона**, а не шага
 * (`turnStarted`, `_streamSessions`, `_cancellationTokens`), и его результат —
 * `ProcessMessageResult` самого `_processMessage`.
 */
import type {
  LLMReasoningBlock,
  PromptMeta,
  Session,
  TokenUsage,
} from '@itphx/synth-shared';
import { MessageRole, makeTextPart } from '@itphx/synth-shared';
import type {
  BaseProvider,
  CancellationToken,
  LLMMessage,
  SystemPromptPayload,
} from '../../../providers/base.js';
import { addTokenUsage } from '../usage.js';
import type { DebugCollector } from '../../../debug.js';
import type { UsageCost } from '../../../providers/usage.js';
import { info, warning } from '../../../logger.js';
import {
  MAX_OUTPUT_LIMIT_CONTINUATIONS,
  MAX_OUTPUT_LIMIT_STREAK,
  isOutputLimitFinish,
} from '../../output-limit-notice.js';
import { makeReasoningParts, toLlmReasoningBlocks } from '../../reasoning-blocks.js';
import { t as sm, i18n as i18nMeta } from '../../system-messages.js';
import type { SaveAssistantMessageFn } from '../persistence.js';
import {
  hasVisibleStepContent,
} from '../persistence.js';
import type { StreamMessageDraft } from '../stream-persistence.js';
import {
  publishPartUpdated,
  publishStepFinished,
  publishTurnFinished,
  toolCallPart,
  toolCallPartId,
} from '../turn-events.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';
import type { ToolLoopCallResult, ToolLoopCallStep } from './tool-loop-call.js';

/** Результат хода (структурно = `ProcessMessageResult` фасада). */
export interface ToolLoopStageResult {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
  retryAfterMs?: number;
}

/**
 * Решение по исходу шага.
 *
 * `terminal` — шаг и ход закрыты: фасад снимает ресурсы прогона и возвращает
 * `result`; `retry`/`next-step` — следующий LLM-вызов (`continue`); `final` —
 * финальный ответ, дальше эпилог; `step-done` — шаг с вызовами зафиксирован,
 * дальше батч тулов; `failed` — шаг закрыт ошибкой, терминальный исход
 * собирает фасад (durable-причина и `_handleLlmFailure` живут там).
 */
export type ToolLoopOutcomeResult =
  | { kind: 'terminal'; result: ToolLoopStageResult; turnFinished: boolean }
  | { kind: 'retry' }
  | { kind: 'next-step' }
  | { kind: 'final' }
  | { kind: 'step-done' }
  | { kind: 'failed'; error: unknown };

/** Зависимости фазы — среда оркестратора явно (швы замыканиями фасада). */
export interface ToolLoopOutcomeDeps {
  /** Персист assistant-сообщения (тот же позиционный шов, что у финализатора). */
  saveAssistantMessage: SaveAssistantMessageFn;
  /** ADR-070 §2.6 (Bug 4): best-effort оценка usage при отмене/сбое. */
  estimateUsage: (
    usage: TokenUsage | undefined,
    promptChars: number,
    outputChars: number,
  ) => { usage: TokenUsage; estimated: boolean };
  /** Стоимость usage по цене модели (`null` — цен нет). */
  computeMessageCost: (
    model: string | undefined,
    usage: TokenUsage | undefined,
  ) => UsageCost | null;
  /** Модель сообщения: чанк → модель хода → провайдер → настройка сессии. */
  resolveMessageModel: (
    chunkModel: string | undefined,
    finalModel: string | undefined,
    provider: BaseProvider | undefined,
    session: Session,
  ) => string | undefined;
  /** ADR-119: повтор после переполнения — сжатие и пересборка запроса. */
  tryOverflowRecovery: (args: {
    session: Session;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    currentMessages: LLMMessage[];
    baseLlmMessages: LLMMessage[];
  }) => Promise<boolean>;
  /** Оценка объёма промпта в символах (пересчёт после сжатия). */
  estimatePromptChars: (
    messages: LLMMessage[],
    systemPrompt: SystemPromptPayload | string | undefined,
    tools?: Record<string, unknown>[],
  ) => number;
  /** ADR-104: прерванная генерация — сообщение шага, `step.finished`. */
  handleInterruptedGeneration: (args: {
    session: Session;
    streamId: string;
    turnId: string;
    draft: StreamMessageDraft;
    content: string;
    reasoning: string;
    reasoningMeta?: { signature?: string; redacted?: string[] };
    reasoningBlocks?: LLMReasoningBlock[];
    model: string | undefined;
    providerName: string;
    agentRole: string | undefined;
    usage: TokenUsage | undefined;
    iteration: number;
    startedAt: number;
    promptChars: number;
    debugCollector: DebugCollector;
    promptMeta: PromptMeta | undefined;
    publishChunk: (event: string, data: Record<string, unknown>) => void;
  }) => Promise<void>;
  /** ADR-041 × continuation: инструкция продолжить обрезанный ответ. */
  appendOutputLimitNotice: (
    session: Session,
    language: string,
    currentMessages: LLMMessage[],
    streamId: string,
    params: { attempt: number; max: number; limit?: number; reasoning?: number; finishReason?: string },
  ) => Promise<void>;
  /** ADR-041 × ADR-150: durable-причина исхода `output_limit`. */
  appendOutputLimitStopRecord: (
    session: Session,
    streamId: string,
    attempts: number,
    extra?: { reasoningOnly?: boolean; reasoningTokens?: number },
  ) => Promise<void>;
}

/** Входы фазы: состояние хода, исход вызова и контекст прогона. */
export interface ToolLoopOutcomeArgs {
  st: ToolLoopState;
  /** Исход вызова шага (фаза O4b). */
  called: ToolLoopCallResult;
  session: Session;
  provider: BaseProvider;
  providerName: string;
  streamId: string;
  turnId: string;
  /** Старт прогона — база длительности в ветке отмены (ADR-070 §2.6). */
  streamStartedAt: number;
  /** Маршрутная модель хода — фоллбек модели для цены шага. */
  modelName: string;
  language: string;
  effectiveAgentRole: string | undefined;
  /** Автор хода — вход сжатия при повторе после переполнения. */
  author: string;
  finalSystemPrompt: SystemPromptPayload;
  promptMeta: PromptMeta | undefined;
  debugCollector: DebugCollector;
  /** Живой токен отмены: сброс флага `interrupted` — часть исхода шага. */
  cancelToken: CancellationToken;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
}

/**
 * Решить исход шага и зафиксировать его.
 *
 * Возвращает решение (`ToolLoopOutcomeResult`); исполнение решения
 * (`continue`/`break`/возврат из `_processMessage`) — за телом цикла.
 */
export async function runToolLoopOutcome(
  args: ToolLoopOutcomeArgs,
  deps: ToolLoopOutcomeDeps,
): Promise<ToolLoopOutcomeResult> {
  const {
    st, called, session, provider, providerName, streamId, turnId,
    streamStartedAt, modelName, language, effectiveAgentRole, author,
    finalSystemPrompt, promptMeta, debugCollector, cancelToken, publishChunk,
  } = args;
  // Накопления шага — те же имена, что были локальными переменными цикла.
  const step: ToolLoopCallStep = called.step;
  const {
    stepIndex, stepMessageId, stepTiming, stepStartedAt, iterationPromptChars, draft,
    content: accumulatedContent,
    reasoning: accumulatedReasoning,
    reasoningSignature: accumulatedReasoningSignature,
    reasoningRedacted: accumulatedReasoningRedacted,
    reasoningBlocks: iterationReasoningBlocks,
    iterationBlocks,
    toolCalls,
    chunkModel,
    usage: iterationUsage,
    finishReason: stepFinishReason,
    stepLimitStep,
  } = step;
  // ── Сбой вызова: повтор после сжатия либо терминальная ошибка шага ──
  if (called.kind === 'error') {
    const e = called.error;
    // `rawErrorText`/`isOverflow` посчитаны фазой вызова (объявленная
    // замена): классификация — единственный шов `engine/llm-error.ts`.
    if (called.overflow && !st.overflowRecoveryAttempted) {
      st.overflowRecoveryAttempted = true;
      // Частичный текст уже записан — порядок не восстановить безопасно.
      if (draft.ref() === null) {
        const recovered = await deps.tryOverflowRecovery({
          session,
          author,
          effectiveAgentRole,
          providerName,
          model: provider.model || modelName || session.settings.model || '',
          currentMessages: st.currentMessages,
          baseLlmMessages: st.baseLlmMessages,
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
          st.toolIteration += 1;
          // Повтор после сжатия — шаг агента (прежнее поведение: лимит
          // шагов такой повтор расходует).
          st.agentSteps += 1;
          // Следующая итерация должна оценивать уже сжатый промпт.
          st.lastIterationPromptChars = deps.estimatePromptChars(
            st.currentMessages,
            finalSystemPrompt,
            st.tools as Record<string, unknown>[] | undefined,
          );
          warning('ORCHESTRATOR', 'Контекст сжатия применён после context_length — повтор шага');
          return { kind: 'retry' };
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

    // ADR-118 §4: ход закрыт ошибкой — терминальный исход собирает
    // фасад (`_handleLlmFailure`): ошибка едет в решении как есть.
    return { kind: 'failed', error: e };
  }

  // ── Прерывание генерации (`interrupt`): ход продолжается ──
  // ADR-104 (этап 2): прерывание генерации (`interrupt`) — ход НЕ
  // завершается и НЕ отменяется («Стоп» — отдельный механизм, ADR-005):
  // частичный ответ сохраняется отдельным сообщением с маркером
  // `interrupted`, публикуется `stream.interrupted`, цикл продолжается —
  // на ближайшей границе шага вплетается сообщение пользователя.
  if (called.kind === 'interrupted') {
    cancelToken.interrupted = false;
    // Модель текущей итерации: до прерывания `finalModel` ещё от
    // прошлой итерации — иначе финальное сообщение хода (ход НЕ
    // завершается) увидит не ту модель.
    st.finalModel = chunkModel ?? st.finalModel;
    await deps.handleInterruptedGeneration({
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
      model: st.finalModel,
      providerName,
      agentRole: effectiveAgentRole,
      usage: iterationUsage,
      iteration: st.toolIteration,
      startedAt: streamStartedAt,
      promptChars: iterationPromptChars,
      debugCollector,
      promptMeta,
      publishChunk,
    });
    return { kind: 'next-step' };
  }

  // ── «Стоп»: шаг и ход закрываются отменой ──
  if (called.kind === 'cancelled') {
    // Bug 2: модель для cost — провайдеры отдают `model` только в финале,
    // поэтому fallback на provider.model/session.settings.model.
    const cancelModel = deps.resolveMessageModel(chunkModel, st.finalModel, provider, session);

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
    const cancelStepUsage = deps.estimateUsage(
      iterationUsage,
      iterationPromptChars,
      partialContent.length,
    );
    const cancelTurnUsage = addTokenUsage(st.turnUsage, cancelStepUsage.usage);
    const cancelCost = deps.computeMessageCost(cancelModel, cancelStepUsage.usage);
    const cancelTurnCost = deps.computeMessageCost(cancelModel, cancelTurnUsage);
    // ADR-102: стоимость отменённого шага — в общую стоимость хода.
    if (cancelCost) {
      st.turnCostByCurrency[cancelCost.currency] =
        (st.turnCostByCurrency[cancelCost.currency] ?? 0) + cancelCost.costUsd;
      st.turnCostBreakdown.input += cancelCost.breakdown.input;
      st.turnCostBreakdown.output += cancelCost.breakdown.output;
      st.turnCostBreakdown.cacheRead += cancelCost.breakdown.cacheRead;
      st.turnCostBreakdown.cacheWrite += cancelCost.breakdown.cacheWrite;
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
    await deps.saveAssistantMessage(
      session.id, partialContent, streamId, effectiveAgentRole,
      cancelStepUsage.usage, cancelModel, accumulatedReasoning, debugCollector, true, providerName,
      MessageRole.ASSISTANT, undefined, false, st.allToolCalls, undefined,
      undefined, undefined,
      {
        duration_ms: cancelDurationMs,
        step_duration_ms: st.lastStepDurationMs ?? Math.max(0, Date.now() - stepStartedAt),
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
      st.turnCostByCurrency,
      st.turnCostBreakdown,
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
    return { kind: 'terminal', result: {}, turnFinished: true };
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
      st.outputLimitStreak += 1;
      const truncatedModel = chunkModel ?? st.finalModel;
      const truncatedUsage = iterationUsage ?? st.finalUsage;
      const truncatedCost = deps.computeMessageCost(truncatedModel, truncatedUsage);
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
      st.toolIteration += 1;

      // «Reasoning-only» — исключение из серии: продолжать нечего
      // (модель не начала ответ, бюджет уже израсходован на
      // размышления), инструкция продолжения только повторила бы тот же
      // вызов. Сразу терминальный исход с объяснением, что изменить.
      if (reasoningOnly) {
        info(
          'ORCHESTRATOR',
          `Ответ обрезан лимитом вывода и весь ушёл в размышления (${stepReasoningTokens} токенов) — продолжения не делаем, ход завершается исходом output_limit`,
        );
        st.finalContent = sm('session.output_limit_reasoning', {
          tokens: String(stepReasoningTokens),
        });
        st.fallbackI18n = i18nMeta('session.output_limit_reasoning', {
          tokens: String(stepReasoningTokens),
        });
        await deps.appendOutputLimitStopRecord(session, streamId, st.outputLimitStreak, {
          reasoningOnly: true,
          reasoningTokens: stepReasoningTokens,
        });
        return { kind: 'final' };
      }

      if (st.outputLimitStreak < MAX_OUTPUT_LIMIT_STREAK) {
        // Инструкция продолжения — в историю и в контекст следующего
        // вызова (`attempt` = номер продолжения 1…
        // `MAX_OUTPUT_LIMIT_CONTINUATIONS`).
        await deps.appendOutputLimitNotice(session, language, st.currentMessages, streamId, {
          attempt: st.outputLimitStreak,
          max: MAX_OUTPUT_LIMIT_CONTINUATIONS,
          ...(iterationUsage
            ? {
              limit: iterationUsage.outputTokens,
              reasoning: iterationUsage.reasoningTokens ?? 0,
              }
            : {}),
          finishReason: stepFinishReason,
        });
        return { kind: 'next-step' };
      }

      // Серия исчерпана: третий обрезанный ответ — не финальный ответ.
      info(
        'ORCHESTRATOR',
        `Серия обрезанных ответов (${st.outputLimitStreak}) — ход завершается исходом output_limit`,
      );
      st.finalContent = sm('session.output_limit_exhausted');
      st.fallbackI18n = i18nMeta('session.output_limit_exhausted');
      await deps.appendOutputLimitStopRecord(session, streamId, st.outputLimitStreak);
      return { kind: 'final' };
    }
    st.finalContent = accumulatedContent;
    // ADR-102: расход финальной итерации уже в `turnUsage` (накопление
    // выше) — в финальное сообщение уйдёт сумма расходов всех шагов.
    // Шаг 2б: дожидаемся последней записи, запоминаем черновик — финальное
    // сообщение обновит его (не добавит второй assistant в историю).
    await draft.flush();
    st.currentDraft = draft.ref();
    await draft.dispose();
    // ADR-118 §4: `step.finished` финального шага публикует эпилог
    // (`process-finalize`) — там уже известны вложения ответа, отладочные
    // данные и тайминги.
    return { kind: 'final' };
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
  const toolStepModel = chunkModel ?? st.finalModel;
  const toolStepUsage = iterationUsage ?? st.finalUsage;
  const toolStepCost = deps.computeMessageCost(toolStepModel, toolStepUsage);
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
  if (stepLimitStep) st.stepLimitStepRecord = finalizedStepRef;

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

  return { kind: 'step-done' };
}
