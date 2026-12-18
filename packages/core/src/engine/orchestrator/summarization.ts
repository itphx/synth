/**
 * ADR-095 (шаг 6a): суммаризация контекста вручную/по запросу (ADR-070 §2.6).
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения. Класс
 * `ChatOrchestrator` сохраняет делегацию `_handleSummarization`.
 */
import type { Message, Session, TokenUsage } from '@itphx/synth-shared';
import { MessageRole, generateId } from '@itphx/synth-shared';
import type { CancellationToken, LLMMessage, SystemPromptPayload } from '../../providers/base.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { CompressionMode, CompressionPlan } from '../context/optimizer.js';
import { compressionFinishReasonError, compressionShortenPrompt, CompressionOutputLimitError, CompressionValidationError, isCompressionOutputLimit, validateCompressionContent } from '../context/optimizer.js';
import { compressionFailureReason, disableCompressedMessages, publishCompressionFailure } from './compression.js';
import type { CompressionFailureReason } from './compression.js';
import type { DebugCollector } from '../../debug.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { UsageCost } from '../../providers/usage.js';
import { warning } from '../../logger.js';
import type { SaveAssistantMessageFn } from './persistence.js';
import type { LlmFailureContext } from './errors.js';
// Расход попыток сжатия суммируется (ответ повтора не затирает расход первого).
import { addTokenUsage } from './usage.js';
import { StreamTiming } from './stream-stats.js';
// ADR-119: занятость контекста «прямо сейчас» — тот же счётчик и то же окно,
// что у триггера сжатия и у индикатора в UI.
import { computeContextUsage } from '../context/context-usage.js';
// ADR-118 §4: суммаризация — ход из одного шага (вызов LLM).
import {
  publishPartDelta,
  publishPartUpdated,
  publishStepFinished,
  publishStepStarted,
  publishTurnFinished,
  publishTurnStarted,
  reasoningPartId,
  textPartId,
} from './turn-events.js';

/** Зависимости `handleSummarization`. */
export interface SummarizationDeps {
  optimizer: ContextOptimizer | null;
  cancellationTokens: Map<string, CancellationToken>;
  handleLlmFailure: (
    sessionId: string,
    streamId: string,
    error: unknown,
    attempt: number | undefined,
    ctx: LlmFailureContext | undefined,
  ) => Promise<{ error?: string; errorType?: string; canRetry?: boolean }>;
  estimatePromptChars: (
    messages: LLMMessage[],
    systemPrompt: SystemPromptPayload | string | undefined,
    tools?: Record<string, unknown>[],
  ) => number;
  computeMessageCost: (model: string | undefined, usage: TokenUsage | undefined) => UsageCost | null;
  saveAssistantMessage: SaveAssistantMessageFn;
  sessionManager: SessionManager;
  eventBus: EventBus;
}

export async function handleSummarization(
  session: Session,
  message: Message,
  signal: AbortSignal,
  publishChunk: (event: string, data: Record<string, unknown>) => void,
  debugCollector: DebugCollector,
  streamId: string,
  attempt: number | undefined,
  deps: SummarizationDeps,
): Promise<{ error?: string; errorType?: string; canRetry?: boolean }> {
  if (!deps.optimizer) {
    return { error: 'ContextOptimizer not available', errorType: 'internal', canRetry: false };
  }

  // ADR-070 §2.6: длительность этого прогона суммаризации.
  const startedAt = Date.now();
  // T14: тайминги стрима (`seq`/`t_ms` у чанков, сводка в `stream.done`).
  const streamTiming = new StreamTiming(startedAt);
  const lang = session.settings.language || 'ru';

  let plan: CompressionPlan;

  try {
    // Новый движок: единый план сжатия (профиль — по `contextOptimization`).
    // Легаси-мок/старая реализация оптимизатора без `prepareCompression` —
    // тонкий адаптер над `prepareSummarizationForOrchestrator`.
    if (typeof deps.optimizer.prepareCompression === 'function') {
      // NIT: `metadata.mode` из system-сообщения очереди — приоритетный профиль
      // (эффективный режим на момент постановки), валидируем значение.
      const requestedMode = message.metadata?.mode;
      const modeOpt: { mode?: CompressionMode } = requestedMode === 'summarization'
        || requestedMode === 'compaction'
        ? { mode: requestedMode }
        : {};
      plan = deps.optimizer.prepareCompression(session, lang, modeOpt);
    } else {
      const legacy = deps.optimizer.prepareSummarizationForOrchestrator(session, lang);
      plan = {
        mode: 'summarization',
        provider: legacy.provider,
        llmMessages: legacy.llmMessages,
        systemPrompt: legacy.summarizerPrompt,
        messagesToCompress: legacy.messagesToSummarize,
        coveredIndices: legacy.indices,
        keepFromIndex: -1,
        keepMessages: [],
      };
    }
  } catch (e) {
    return { error: String(e), errorType: 'summarization_prep_failed', canRetry: false };
  }

  const mode: CompressionMode = plan.mode;
  const provider = plan.provider;
  const providerName = (message.provider as string) || session.settings.provider || '';

  debugCollector.captureSessionInfo(session.id, provider.model, providerName, {
    provider_type: provider.type,
    debug_enabled: session.settings.debugEnabled,
    context_optimization: mode,
  });

  // Стрим от LLM суммаризатора
  let accumulatedContent = '';
  let accumulatedReasoning = '';
  let finalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let finalModel: string | undefined;
  let finalFinishReason: import('@itphx/synth-shared').LlmFinishReason | undefined;
  // ADR-118 §1: суммаризация — ход из одного шага.
  const turnId = `turn_${streamId}`;
  const stepMessageId = generateId();
  let publishedReasoning: string | undefined;
  publishTurnStarted(publishChunk, { turnId, messageId: message.id });
  // ADR-119: `kind: 'compression'` — служебный шаг сжатия (не ответ агента:
  // его usage — расход вызова сжатия, а не занятость контекстного окна).
  publishStepStarted(publishChunk, {
    turnId,
    stepIndex: 0,
    messageId: stepMessageId,
    kind: 'compression',
  });

  const cancelToken: CancellationToken = {
    cancelled: false,
    cancel: () => { cancelToken.cancelled = true; },
  };
  deps.cancellationTokens.set(streamId, cancelToken);

  signal.addEventListener('abort', () => cancelToken.cancel(), { once: true });

  /**
   * Бюджет повторов попытки сжатия: не больше **одного** дополнительного
   * LLM-вызова (либо shorten-повтор после обрезки, либо повтор невалидного
   * ответа) — иначе одна попытка = три вызова, как в `completeCompression`.
   */
  let retryUsed = false;

  /**
   * Один потоковый вызов сжатия: накопление ответа и публикация частей шага
   * (ADR-118 §4). Вынесено, чтобы shorten-повтор после обрезки шёл тем же
   * путём (накопление + дельты + рассуждения), без копии цикла.
   */
  const streamCompression = async (systemPrompt: string): Promise<void> => {
    // Повтор начинает ответ заново: накопленное прошлого ответа не смешиваем,
    // а причина завершения не должна «залипнуть» от предыдущей попытки.
    accumulatedContent = '';
    accumulatedReasoning = '';
    publishedReasoning = undefined;
    finalFinishReason = undefined;
    // Расход этого вызова: провайдер отдаёт usage снапшотом (в финальном
    // чанке), поэтому внутри попытки — присваивание, в общий счёт — добавление.
    let attemptUsage: TokenUsage | undefined;
    try {
      for await (const chunk of provider.chatAsync(plan.llmMessages, systemPrompt, undefined, debugCollector, cancelToken)) {
        if (cancelToken.cancelled) break;
        if (chunk.isFinal) accumulatedContent = chunk.content;
        else accumulatedContent += chunk.content;
        if (chunk.usage) attemptUsage = chunk.usage;
        if (chunk.model) finalModel = chunk.model;
        if (chunk.reasoning) accumulatedReasoning = chunk.reasoning;
        if (chunk.finishReason) finalFinishReason = chunk.finishReason;

        // ADR-118 §4: текст шага — дельтами (`part.delta`), рассуждения — частью
        // (`part.updated`).
        streamTiming.next();
        if (!chunk.isFinal && chunk.content) {
          publishPartDelta(publishChunk, {
            messageId: stepMessageId,
            partId: textPartId(0),
            field: 'text',
            delta: chunk.content,
          });
        }
        if (chunk.reasoning && chunk.reasoning !== publishedReasoning) {
          publishedReasoning = chunk.reasoning;
          publishPartUpdated(publishChunk, {
            messageId: stepMessageId,
            partId: reasoningPartId(0),
            part: { id: reasoningPartId(0), type: 'reasoning', data: chunk.reasoning },
          });
        }
      }
    } finally {
      // Расход короткого обрезанного вызова (и его shorten-повтора) не теряется:
      // иначе в счётчиках/аналитике остался бы только последний вызов.
      if (attemptUsage) finalUsage = addTokenUsage(finalUsage, attemptUsage);
    }
  };

  try {
    await streamCompression(plan.systemPrompt);
    // Обрезка лимитом вывода: **один** shorten-повтор с требованием сократить
    // резюме (бюджет — не больше одного дополнительного LLM-вызова на попытку).
    // Обрезанный ответ в историю не попадает, поэтому при повторе текст шага
    // публикуется целиком (m7: дельты обрезанного ответа клиент уже получил).
    if (!cancelToken.cancelled && isCompressionOutputLimit(finalFinishReason)) {
      warning(
        'ORCHESTRATOR',
        `Compression (${mode}): ответ обрезан лимитом вывода — повтор с сокращением резюме`,
      );
      retryUsed = true;
      await streamCompression(compressionShortenPrompt(plan.systemPrompt, mode));
      publishPartUpdated(publishChunk, {
        messageId: stepMessageId,
        partId: textPartId(0),
        part: { id: textPartId(0), type: 'text', data: accumulatedContent },
      });
    }
  } catch (e) {
    warning('ORCHESTRATOR', `Summarization stream error: ${e}`);
    deps.cancellationTokens.delete(streamId);
    // Шага в истории нет — закрываем его с `discard` (клиент удаляет живой
    // сегмент), иначе он остаётся «живым» в ленте.
    publishStepFinished(publishChunk, {
      turnId,
      stepIndex: 0,
      messageId: stepMessageId,
      status: 'error',
      kind: 'compression',
      provider: providerName,
      agentRole: 'summary',
      discard: true,
    });
    const failure = await deps.handleLlmFailure(session.id, streamId, e, attempt, {
      durationMs: Date.now() - startedAt,
      usage: finalUsage,
      model: finalModel ?? provider.model ?? session.settings.model,
      providerName,
      agentRole: 'summary',
      content: accumulatedContent,
      promptChars: deps.estimatePromptChars(plan.llmMessages, plan.systemPrompt),
    });
    // Провал виден пользователю: событие сжатия + текст той же ошибки, что
    // ушёл в `handleLlmFailure`.
    publishCompressionFailure(deps.eventBus, session.id, {
      reason: 'error',
      message: failure.error ?? (e instanceof Error ? e.message : String(e)),
      mode,
    });
    return failure;
  }

  if (cancelToken.cancelled) {
    publishChunk('stream.cancelled', { stream_id: streamId, content: accumulatedContent, status: 'cancelled' });
    // ADR-118 §4: ход закрыт отменой. Резюме не сохранено — шаг в историю не
    // попал, поэтому `discard` (клиент снимает живой сегмент).
    publishStepFinished(publishChunk, {
      turnId,
      stepIndex: 0,
      messageId: stepMessageId,
      status: 'cancelled',
      kind: 'compression',
      provider: providerName,
      agentRole: 'summary',
      discard: true,
    });
    publishTurnFinished(publishChunk, { turnId, status: 'cancelled' });
    deps.cancellationTokens.delete(streamId);
    return {};
  }

  // Обрезка лимитом вывода, оставшаяся и после shorten-повтора — терминально.
  // Причина — не формат ответа, а исчерпанный бюджет вывода: повтор того же
  // запроса бессмысленен (подсказку уже сокращали), поэтому `output_limit`,
  // а не `validation`.
  if (isCompressionOutputLimit(finalFinishReason)) {
    warning('ORCHESTRATOR', `Compression (${mode}): ответ остался обрезанным лимитом вывода`);
    const outputLimitText = compressionFinishReasonError(mode, finalFinishReason) ?? '';
    publishStepFinished(publishChunk, {
      turnId,
      stepIndex: 0,
      messageId: stepMessageId,
      status: 'error',
      kind: 'compression',
      provider: providerName,
      agentRole: 'summary',
      discard: true,
    });
    publishTurnFinished(publishChunk, { turnId, status: 'error' });
    deps.cancellationTokens.delete(streamId);
    // Cooldown и на этой причине: сжатие не состоялось (бюджет вывода исчерпан)
    // — без него авто-триггер снова зовёт LLM и снова упирается в лимит.
    if (typeof deps.optimizer.noteCompressionFailure === 'function') {
      deps.optimizer.noteCompressionFailure(session.id);
    }
    const failure = await deps.handleLlmFailure(
      session.id,
      streamId,
      new CompressionOutputLimitError(outputLimitText),
      attempt,
      {
        durationMs: Date.now() - startedAt,
        usage: finalUsage,
        model: finalModel ?? provider.model ?? session.settings.model,
        providerName,
        agentRole: 'summary',
        content: accumulatedContent,
        promptChars: deps.estimatePromptChars(plan.llmMessages, plan.systemPrompt),
        errorType: 'output_limit',
      },
    );
    publishCompressionFailure(deps.eventBus, session.id, {
      reason: 'output_limit',
      message: failure.error ?? outputLimitText,
      mode,
    });
    return failure;
  }

  // Валидация ответа сжатия: непустое резюме (≥20 символов) / обязательный
  // шаблон компактизации. При провале — один непотоковый повтор **без**
  // внутреннего nudge (иначе одна попытка = три LLM-вызова). Если бюджет
  // повторов уже израсходован shorten-повтором (обрезка), третьего вызова нет.
  const finishError = compressionFinishReasonError(mode, finalFinishReason);
  let validationError = finishError;
  // Объект ошибки повторного вызова: нужен, чтобы отличить провал валидации
  // (`CompressionValidationError`) от сетевой/провайдерской ошибки.
  let retryError: unknown = null;
  if (!validationError) {
    // Деградированный режим: содержательное резюме в свободном формате
    // (модель не держала шаблон) — принимаем, лучше сжатие, чем рост контекста.
    const validation = validateCompressionContent(mode, accumulatedContent, {
      allowDegraded: true,
    });
    if (validation.ok && validation.degraded) {
      warning(
        'ORCHESTRATOR',
        `Compression (${mode}): ответ без шаблона, но содержательный `
          + `(${accumulatedContent.trim().length} симв.) — резюме принято в свободном формате`,
      );
    } else if (!validation.ok) {
      if (retryUsed) {
        // Бюджет повторов попытки уже израсходован shorten-повтором: третьего
        // вызова не делаем — ответ невалиден и после сокращения.
        validationError = validation.reason;
        retryError = new CompressionValidationError(validation.reason);
      } else {
        try {
          const retry = await deps.optimizer.completeCompression(plan, { nudge: false });
          accumulatedContent = retry.content;
          // Расход повтора **добавляем** к расходу первого вызова: повтор идёт
          // после невалидного ответа, и его usage не должен вытеснить первый из
          // счётчиков сессии/аналитики.
          if (retry.response.usage) finalUsage = addTokenUsage(finalUsage, retry.response.usage);
          if (retry.response.model) finalModel = retry.response.model;
          // m7: клиент уже получил дельты первого (невалидного) ответа —
          // публикуем полную текстовую часть, чтобы лента совпала с историей.
          publishPartUpdated(publishChunk, {
            messageId: stepMessageId,
            partId: textPartId(0),
            part: { id: textPartId(0), type: 'text', data: retry.content },
          });
        } catch (e) {
          validationError = String(e);
          retryError = e;
        }
      }
    }
  }
  if (validationError) {
    warning('ORCHESTRATOR', `Compression validation failed (${mode}): ${validationError}`);
    // Резюме не сохранено — шаг в историю не попал: `discard` снимает живой
    // сегмент в ленте.
    publishStepFinished(publishChunk, {
      turnId,
      stepIndex: 0,
      messageId: stepMessageId,
      status: 'error',
      kind: 'compression',
      provider: providerName,
      agentRole: 'summary',
      discard: true,
    });
    publishTurnFinished(publishChunk, { turnId, status: 'error' });
    deps.cancellationTokens.delete(streamId);
    // Причина провала: провал **валидации** (шаблон/длина/finish-reason) или
    // обрезка лимитом вывода — терминальны: повтор того же запроса не поможет
    // (подсказку уже сокращали). Для них — cooldown + `errorType` из
    // UNRECOVERABLE_TYPES (очередь не ретраит служебное сообщение сжатия).
    // Прочее (сеть/провайдер) — обычная классификация `canRetry`, без cooldown.
    //
    // Провал повтора классифицируется по **объекту** ошибки
    // (`compressionFailureReason`), а не только по тексту: `classifyLlmError`
    // видит в «…cut off by the output limit» подстроку `limit` и уводит причину
    // в `rate_limit` (восстановимо) — очередь ретраила бы служебное сообщение
    // сжатия по кругу, а история получала бы `provider_error` вместо `limit`.
    const failureReason: CompressionFailureReason | null = finishError !== null
      ? 'validation'
      : retryError !== null
        ? compressionFailureReason(retryError)
        : null;
    if (failureReason === 'validation' || failureReason === 'output_limit') {
      if (typeof deps.optimizer.noteCompressionFailure === 'function') {
        deps.optimizer.noteCompressionFailure(session.id);
      }
      const failure = await deps.handleLlmFailure(
        session.id,
        streamId,
        retryError instanceof Error ? retryError : new Error(validationError),
        attempt,
        {
          durationMs: Date.now() - startedAt,
          usage: finalUsage,
          model: finalModel ?? provider.model ?? session.settings.model,
          providerName,
          agentRole: 'summary',
          content: accumulatedContent,
          promptChars: deps.estimatePromptChars(plan.llmMessages, plan.systemPrompt),
          errorType: failureReason,
        },
      );
      // Провал сжатия виден пользователю (событие + текст той же ошибки,
      // что ушёл в `handleLlmFailure`).
      publishCompressionFailure(deps.eventBus, session.id, {
        reason: failureReason,
        message: failure.error ?? validationError,
        mode,
      });
      return failure;
    }
    // Сетевая/провайдерская ошибка повторного вызова — обычная классификация
    // (`canRetry` по errorType), без cooldown: сжатие «не помогло» — не факт.
    const failure = await deps.handleLlmFailure(
      session.id,
      streamId,
      retryError instanceof Error ? retryError : new Error(validationError),
      attempt,
      {
        durationMs: Date.now() - startedAt,
        usage: finalUsage,
        model: finalModel ?? provider.model ?? session.settings.model,
        providerName,
        agentRole: 'summary',
        content: accumulatedContent,
        promptChars: deps.estimatePromptChars(plan.llmMessages, plan.systemPrompt),
      },
    );
    publishCompressionFailure(deps.eventBus, session.id, {
      reason: 'error',
      message: failure.error ?? validationError,
      mode,
    });
    return failure;
  }

  // Сохранить summary-сообщение (без message.added — UI получит его через stream.done)
  const durationMs = Date.now() - startedAt;
  const messageCost = deps.computeMessageCost(finalModel, finalUsage);
  await deps.saveAssistantMessage(
    session.id, accumulatedContent, streamId, 'summary',
    finalUsage, finalModel, accumulatedReasoning, debugCollector, false, providerName,
    MessageRole.SUMMARY, plan.coveredIndices, true,
    undefined, undefined, undefined, undefined,
    {
      duration_ms: durationMs,
      type: 'auto_summary',
      mode,
      ...(plan.keepFromId ? { keepFrom: plan.keepFromId } : {}),
    },
    undefined, undefined, undefined,
    // ADR-115: медиа-частей ответа в суммаризации нет.
    undefined,
    // Anthropic: подпись thinking-блока и блоки reasoning — не передаются.
    undefined,
    undefined,
    // ADR-118 §1/§5: ход, шаг и статус сообщения.
    { turnId, stepIndex: 0, status: 'completed', messageId: stepMessageId },
  );

  // Отключить только покрытые сообщения (pinned и хвост не трогаем).
  await disableCompressedMessages(deps, session.id, plan);

  // ADR-119: снимок сессии ПОСЛЕ сжатия — оценка занятости контекста должна
  // учитывать отключённые покрытые сообщения, иначе индикатор «залипнет» на
  // до-сжатом уровне.
  const updatedSession = await deps.sessionManager.getSession(session.id);
  const contextUsage = computeContextUsage(deps.optimizer, updatedSession ?? session);

  // Прогресс-гард: сжатие обязано снять порог триггера. Если порог остался —
  // сжатие не помогло: включаем cooldown (следующий авто-триггер не зовёт
  // LLM) и помечаем это в событии. Cooldown игнорируем: иначе активный
  // cooldown маскировал бы «сжатие не помогло».
  const insufficient = updatedSession !== null
    && typeof deps.optimizer.shouldCompress === 'function'
    && deps.optimizer.shouldCompress(updatedSession, { ignoreCooldown: true }).triggered;
  if (insufficient) {
    if (typeof deps.optimizer.noteCompressionFailure === 'function') {
      deps.optimizer.noteCompressionFailure(session.id);
    }
  } else if (typeof deps.optimizer.clearCompressionFailure === 'function') {
    deps.optimizer.clearCompressionFailure(session.id);
  }

  // UI перечитывает историю: сжатие применено (не только overflow-путь).
  const rawReason = message.metadata?.reason;
  const appliedReason = rawReason === 'manual' ? 'manual' : 'auto';
  deps.eventBus.publish(session.id, 'context.summarization_applied', {
    session_id: session.id,
    reason: appliedReason,
    mode,
    covered_indices: plan.coveredIndices,
    keep_from: plan.keepFromId ?? null,
    ...(finalUsage ? { usage: finalUsage } : {}),
    /**
     * ADR-119: занятость контекста ПОСЛЕ сжатия (аддитивно). `usage` выше —
     * расход вызова сжатия, а не занятость окна: UI обновляет индикатор по
     * `context_tokens`/`context_limit`, не дожидаясь перечитывания истории.
     */
    context_tokens: contextUsage.tokens,
    context_limit: contextUsage.limit,
    /**
     * Аддитивно: сжатие применилось, но порог триггера не снят — контекст
     * по-прежнему переполнен. UI может показать, что сжатие не помогло.
     */
    ...(insufficient ? { insufficient: true } : {}),
  });

  const chunkStats = streamTiming.snapshot();
  // ADR-118 §4: `stream.done` удалён — шаг закрывает `step.finished`, ход —
  // `turn.finished`.
  publishStepFinished(publishChunk, {
    turnId,
    stepIndex: 0,
    messageId: stepMessageId,
    status: 'completed',
    kind: 'compression',
    usage: finalUsage,
    provider: providerName,
    ...(finalModel ? { model: finalModel } : {}),
    ...(messageCost ? { costUsd: messageCost.costUsd, costCurrency: messageCost.currency } : {}),
    agentRole: 'summary',
    timings: chunkStats,
  });
  publishTurnFinished(publishChunk, { turnId, status: 'completed' });

  // Обновить canSummarize.
  //
  // Этап 2b-1: `canSummarize` считается по **свежему** снимку (нужна история),
  // запись флага — точечная мутация метаданных (история не переписывается).
  // Паритет: старый код `updatedAt` не менял → `touchUpdatedAt:false`;
  // писал всегда (ранних return нет).
  if (updatedSession) {
    const snapshot = await deps.sessionManager.getSession(session.id);
    const canSummarize = deps.optimizer!.canSummarize(snapshot ?? session);
    // ADR-148 (этап 5): кэш занятости контекста обновляется здесь же —
    // после успешной компактизации `context_usage` в DTO (`GET /sessions/:id`)
    // должен отражать **после-сжатое** состояние (`contextUsage` выше), а не
    // считаться заново по истории на каждом чтении. Значения — те же, что у
    // `computeContextUsage` (ADR-119): `estimatePromptTokens`/`getContextWindow`.
    await deps.sessionManager.mutateMeta(session.id, (s) => {
      s.canSummarize = canSummarize;
      s.contextTokens = contextUsage.tokens;
      // `estimated` — окно модели неизвестно: в кэш пишем `0` (= неизвестно),
      // DTO снова отдаст фолбэк-оценку и `estimated: true`.
      s.contextWindow = contextUsage.estimated ? 0 : contextUsage.limit;
      // Режим предъявления тулов `search`: суммаризация сбрасывает загруженный
      // набор deferred-тулов (схемы снова скрыты до `tool_search`).
      s.settings.deferredToolsLoaded = undefined;
    }, { touchUpdatedAt: false });

    const freshSession = await deps.sessionManager.getSession(session.id);

    deps.eventBus.publish(session.id, 'session.updated', {
      session_id: session.id,
      mode,
      summarization_pending: false,
      can_summarize: freshSession?.canSummarize ?? false,
      input_tokens: freshSession?.inputTokens ?? 0,
      output_tokens: freshSession?.outputTokens ?? 0,
      total_tokens: freshSession?.totalTokens ?? 0,
      cache_read_tokens: freshSession?.cacheReadTokens ?? 0,
      cache_write_tokens: freshSession?.cacheWriteTokens ?? 0,
      reasoning_tokens: freshSession?.reasoningTokens ?? 0,
      cache_hit_rate: freshSession?.cacheHitRate ?? 0,
      input_cost: freshSession?.inputCost ?? 0,
      output_cost: freshSession?.outputCost ?? 0,
      cache_read_cost: freshSession?.cacheReadCost ?? 0,
      cache_write_cost: freshSession?.cacheWriteCost ?? 0,
    });
  }

  deps.cancellationTokens.delete(streamId);
  return {};
}
