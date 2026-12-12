/**
 * Фаза «вызов провайдера и разбор ответа» цикла саб-агента (ADR-095, шаг K2c).
 *
 * Здесь живёт **один** вызов модели ребёнка: обёртка Gateway остаётся снаружи
 * (движок зовёт `effectiveProvider.chatAsync`, guard/аудит/rate-limit — не её
 * забота), а внутри — то, что раньше стояло прямо в `run-cycle.ts`:
 *
 * - стрим и агрегация дельт в накопленный ответ (текст, размышления этой
 *   итерации, блоки reasoning с подписями Anthropic);
 * - сборка `toolCalls` (кумулятивная — последний непустой `chunk.toolCalls`
 *   побеждает, без допущения о наличии `index` в аргументах);
 * - usage (`ADR-070 §2.6`: провайдеры отдают **накопительный** usage в каждом
 *   чанке — накапливается только финальный, иначе счётчик раздувается),
 *   стоимость шага (`ADR-102`) и `finishReason` (`ADR-041`);
 * - публикация прогресса: дельты/снимок живого шага **ребёнку** (`ADR-118 §4`),
 *   троттлинг дельт **родителю** (`subagent.progress`, ~300 мс, только
 *   приращение текста) и предел объёма дельт на прогон.
 *
 * Возвращается результат-union (`CallProviderResult`): успех, отмена или ошибка
 * с типом (классификация — `engine/llm-error.ts`, своей политики здесь нет).
 * Что делать с ошибкой — ретрай, эскалация, финализация — решает **цикл**:
 * retry-лестница, паузы и счётчики остались в `run-cycle.ts`, ровно как раньше.
 *
 * Логика перенесена дословно: тела, порядок ветвей и комментарии не менялись —
 * изменился только способ доступа к накоплениям (`stream.<поле>` вместо
 * локальных `let`, `st.<поле>` вместо замыканий, `progress.<счётчик>` вместо
 * локальных счётчиков прогона) и добавленный `export`.
 */
import { nowISO } from '@itphx/synth-shared';
import type { EffortLevel, LlmFinishReason, LLMReasoningBlock, TokenUsage } from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken, LLMMessage } from '../../../../providers/base.js';
import { buildChatOptions } from '../../../../providers/base.js';
import { computeUsageCost } from '../../../../providers/usage.js';
import { classifyLlmErrorFor } from '../../../llm-error.js';
import { debug } from '../../../../logger.js';
import {
  publishPartDelta,
  publishPartUpdated,
  reasoningPartId,
  textPartId,
  liveStepParts,
  type PublishEvent,
} from '../../../orchestrator/turn-events.js';
import { setLiveStreamSnapshot } from '../../../live-stream-snapshot.js';
import type { SubagentCycleState } from '../cycle-state.js';
import type { TaskExtra } from '../types.js';

/** Троттлинг live-статистики родителя (`subagent.progress`), мс. */
export const SUBAGENT_USAGE_THROTTLE_MS = 300;

/**
 * Предел суммарного объёма дельт прогресса на один прогон (символы ≈ байты
 * для UTF-8-текста). Выше — публикация прогресса прекращается (debug-лог):
 * гигантские кадры не должны блокировать транспорт. Итоговый отчёт и
 * `stream.usage` не зависят от этого предела.
 */
export const SUBAGENT_PROGRESS_MAX_CHARS = 200_000;

/**
 * Накопления **одной попытки** вызова провайдера.
 *
 * Поток создаётся на итерацию цикла и очищается в начале каждой попытки
 * (`resetSubagentStream`): провайдерский ретрай начинается с чистого ответа —
 * частичный контекст неудавшейся попытки не смешивается с новой (прежняя
 * семантика сброса локальных `let` в теле цикла).
 */
export interface SubagentStream {
  /** Собранный текст ответа итерации. */
  content: string;
  /** Размышления итерации (провайдер отдаёт их кумулятивно). */
  reasoning: string;
  /** Вызовы инструментов ответа (`undefined` — модель их не вернула). */
  toolCalls: Record<string, unknown>[] | undefined;
  /**
   * Anthropic: подпись thinking-блока и opaque `redacted_thinking` этой
   * итерации — без возврата в историю провайдер отвергает следующий вызов.
   */
  reasoningSignature: string | undefined;
  reasoningRedacted: string[] | undefined;
  /** Anthropic: блоки reasoning этой итерации (каждый со своей подписью). */
  reasoningBlocks: LLMReasoningBlock[] | undefined;
  /**
   * ADR-102/ADR-118: расход **этого** вызова провайдера (последний
   * `chunk.usage` итерации; провайдеры отдают накопительный usage за итерацию —
   * суммировать по чанкам нельзя). В отличие от `st.subagentUsage` (сумма по
   * всем итерациям) это расход ровно своего шага.
   */
  usage: TokenUsage | undefined;
  /**
   * Нормализованная причина завершения ответа (`LLMChunk.finishReason`
   * финального чанка): отличает «модель промолчала» от «бюджет вывода
   * исчерпан» на пустом финале (`ADR-041`).
   */
  finishReason: LlmFinishReason | undefined;
  /** Модель/провайдер шага — в `step.finished` ребёнка. */
  model: string | undefined;
  provider: string | undefined;
  /**
   * Префиксы, уже опубликованные **ребёнку** (`part.delta`/`part.updated`).
   * Считаются независимо от троттлинга `subagent.progress`: у ребёнка дельты
   * не троттлятся (это его собственный UI — объём ограничен), и общий
   * «опубликованный» префикс дал бы дыры в тексте шага.
   */
  lastChildContent: string;
  lastChildReasoning: string;
}

/** Чистый поток попытки: пустой ответ, ничего не опубликовано. */
export function createSubagentStream(): SubagentStream {
  return {
    content: '',
    reasoning: '',
    toolCalls: [],
    reasoningSignature: undefined,
    reasoningRedacted: undefined,
    reasoningBlocks: undefined,
    usage: undefined,
    finishReason: undefined,
    model: undefined,
    provider: undefined,
    lastChildContent: '',
    lastChildReasoning: '',
  };
}

/**
 * Счётчики публикации прогресса — **прогона**, не попытки.
 *
 * Предел объёма дельт и троттлинг живут столько же, сколько прогон: сброс на
 * каждой попытке дал бы провайдерскому ретраю право повторно опубликовать уже
 * отправленное (и обнулил бы предел объёма).
 */
export interface SubagentProgress {
  /** Момент последней публикации `subagent.progress` (троттлинг). */
  lastPublishedAt: number;
  /** Сколько символов дельт уже опубликовано родителю за прогон. */
  charsPublished: number;
  /** Предел объёма превышен — прогресс больше не публикуется. */
  stopped: boolean;
}

/** Счётчики прогресса нового прогона. */
export function createSubagentProgress(): SubagentProgress {
  return { lastPublishedAt: 0, charsPublished: 0, stopped: false };
}

/**
 * Начать попытку с чистого потока: ответ, подписи, usage и опубликованные
 * префиксы итерации обнуляются (сброс частичного контекста неудавшейся
 * попытки — прежнее поведение цикла).
 */
export function resetSubagentStream(st: SubagentCycleState, stream: SubagentStream): void {
  stream.content = '';
  stream.reasoning = '';
  stream.toolCalls = [];
  stream.reasoningSignature = undefined;
  stream.reasoningRedacted = undefined;
  stream.reasoningBlocks = undefined;
  stream.usage = undefined;
  stream.finishReason = undefined;
  stream.model = undefined;
  stream.provider = undefined;
  stream.lastChildContent = '';
  stream.lastChildReasoning = '';
  // Шаг тоже начинается заново: расход/стоимость шага и опубликованные
  // префиксы родителя — состояния итерации, а не попытки.
  st.stepUsage = undefined;
  st.stepCost = null;
  st.lastPublishedReasoning = '';
  st.lastPublishedContent = '';
  st.iterationUsageCommitted = false;
}

/** Сумма двух usage (running total саб-агента + точный/оценочный текущей итерации). */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: (a.inputTokens || 0) + (b.inputTokens || 0),
    outputTokens: (a.outputTokens || 0) + (b.outputTokens || 0),
    totalTokens: (a.totalTokens || 0) + (b.totalTokens || 0),
    ...(a.cacheReadTokens || b.cacheReadTokens
      ? { cacheReadTokens: (a.cacheReadTokens || 0) + (b.cacheReadTokens || 0) }
      : {}),
    ...(a.cacheWriteTokens || b.cacheWriteTokens
      ? { cacheWriteTokens: (a.cacheWriteTokens || 0) + (b.cacheWriteTokens || 0) }
      : {}),
    ...(a.reasoningTokens || b.reasoningTokens
      ? { reasoningTokens: (a.reasoningTokens || 0) + (b.reasoningTokens || 0) }
      : {}),
  };
}

/**
 * Live-usage саб-агента: накопленный `st.subagentUsage` (завершённые итерации)
 * + точный usage текущего чанка либо best-effort оценка текущей итерации.
 * Финальный чанк уже включён в `st.subagentUsage` (accumulateUsage вызван до).
 *
 * Точным считаем usage с output>0/reasoning (ADR-070 §2.6, как в оркестраторе).
 * Anthropic отдаёт input/cache в `message_start` (output ещё 0): сохраняем
 * точный input/cache, но output оцениваем из накопленного текста, пока не
 * придёт `message_delta` с output. Полностью нулевой usage — оценка обоих.
 *
 * `estimatePromptChars` — замыкание цикла (оценка размера промпта в символах):
 * у фазы нет истории запроса целиком, а своей копии формулы здесь быть не должно.
 */
export function buildLiveSubagentUsage(
  st: SubagentCycleState,
  chunk: { usage?: TokenUsage; isFinal: boolean },
  accumulatedContent: string,
  reasoning: string,
  estimatePromptChars: () => number,
): { usage: TokenUsage; estimated: boolean } {
  const usage = chunk.usage;
  const hasExactOutput = !!usage
    && (usage.outputTokens > 0 || (usage.reasoningTokens ?? 0) > 0);
  if (hasExactOutput) {
    if (chunk.isFinal) return { usage: { ...st.subagentUsage }, estimated: false };
    return { usage: addUsage(st.subagentUsage, usage!), estimated: false };
  }

  const outputChars = accumulatedContent.length + reasoning.length;
  const estOutput = Math.ceil(outputChars / 4);
  if (usage && usage.inputTokens > 0) {
    // Точный input/cache + оценка output текущей итерации.
    const current: TokenUsage = {
      ...usage,
      outputTokens: estOutput,
      totalTokens: (usage.inputTokens || 0) + estOutput,
    };
    return { usage: addUsage(st.subagentUsage, current), estimated: true };
  }

  const promptChars = estimatePromptChars();
  const estInput = Math.ceil(promptChars / 4);
  return {
    usage: addUsage(st.subagentUsage, {
      inputTokens: estInput,
      outputTokens: estOutput,
      totalTokens: estInput + estOutput,
    }),
    estimated: true,
  };
}

/**
 * Входы фазы вызова провайдера.
 *
 * Провайдер и параметры запроса приходят значениями; накопления попытки
 * (`stream`) и прогона (`st`, `progress`) — мутируемыми объектами; побочные
 * эффекты цикла (публикаторы, накопление usage, модель прогона, проверка
 * отмены) — замыканиями.
 */
export interface CallProviderInput {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  /** Поток **этой** попытки: фаза наполняет его ответом модели. */
  stream: SubagentStream;
  /** Счётчики публикации прогресса прогона (троттлинг/предел объёма). */
  progress: SubagentProgress;
  /** Номер шага агента (в событиях и `subagent.progress`). */
  iteration: number;
  /** Провайдер прогона (обёртка Gateway уже снаружи — здесь транспорт). */
  provider: BaseProvider;
  /** Готовый запрос (собран фазой подготовки хода — вместе с медиа). */
  requestMessages: LLMMessage[];
  /** Системный промпт — второй аргумент `chatAsync` (ADR-070 §1.5). */
  systemPrompt?: string | undefined;
  /** Определения тулов в запросе (на шаге-лимите остаются, вызов запрещён). */
  tools?: Record<string, unknown>[] | undefined;
  /** Отмена прогона (связана с сигналом родителя). */
  cancelToken: CancellationToken;
  /** ADR-117: тир усилия (считается циклом на каждый вызов). */
  effort: EffortLevel | undefined;
  /** `'none'` на финальном шаге-лимите (инструменты в запросе, вызов запрещён). */
  toolChoice?: 'none' | undefined;
  /** Дочерняя сессия: события её живого шага публикуются только при наличии. */
  childSessionId?: string | undefined;
  extra: TaskExtra;
  /** Публикатор родителя (`extra.publish`: `subagent.progress`/`subagent.retry`). */
  publish?: ((type: string, data: Record<string, unknown>) => void) | undefined;
  /** Публикатор в канал ребёнка (дельты/снимок шага). */
  publishChildEvent: PublishEvent;
  /** Накопить usage финального чанка в `st.subagentUsage` (замыкание цикла). */
  accumulateUsage: (usage: TokenUsage | undefined) => void;
  /** Оценка размера промпта в символах (best-effort input-токены). */
  estimatePromptChars: () => number;
  /** Модель прогона: чтение (fallback live-model) и запись (`chunk.model`). */
  getSubagentModel: () => string | undefined;
  setSubagentModel: (model: string) => void;
  /** Живой сигнал отмены. */
  isAborted: () => boolean;
  /** `streamId` прогона (чужой маркер живого шага не перетираем). */
  runStreamId: () => string;
}

/**
 * Исход одного вызова провайдера.
 *
 * `stream` возвращается во всех ветках: частичный ответ неудавшейся попытки
 * остаётся накоплениями попытки (как и прежние локальные `let` цикла) — цикл
 * сам решает, публиковать ли его (отмена) или сбросить (ретрай).
 */
export type CallProviderResult =
  | { kind: 'success'; stream: SubagentStream }
  | { kind: 'aborted'; stream: SubagentStream }
  | { kind: 'error'; stream: SubagentStream; error: unknown; errorType: string };

/**
 * Вызвать провайдера и разобрать стрим ответа (одна попытка).
 *
 * Возвращает результат значением, а не бросает: ошибка провайдера уже
 * классифицирована (`classifyLlmErrorFor`, ADR-041), отмена распознана — и то,
 * и другое решает цикл (ретрай/эскалация/финализация). Попытка начинается с
 * чистого потока (`resetSubagentStream`).
 */
export async function callProvider(input: CallProviderInput): Promise<CallProviderResult> {
  const {
    st, stream, progress, iteration, provider, requestMessages, systemPrompt, tools,
    cancelToken, effort, toolChoice, childSessionId, extra, publish, publishChildEvent,
    accumulateUsage, estimatePromptChars, getSubagentModel, setSubagentModel, isAborted,
    runStreamId,
  } = input;

  // Провайдерский ретрай начинается с чистого ответа: частичный контекст
  // неудавшейся попытки не смешивается с новой.
  resetSubagentStream(st, stream);

  try {
    for await (const chunk of provider.chatAsync(
      requestMessages,
      systemPrompt,
      tools,
      undefined,
      cancelToken,
      buildChatOptions(effort, toolChoice),
    )) {
      if (isAborted()) break;
      if (chunk.isFinal) {
        stream.content = chunk.content;
        stream.reasoning = chunk.reasoning || stream.reasoning;
      } else {
        stream.content += chunk.content;
        const chunkReasoning = chunk.reasoning;
        if (chunkReasoning) stream.reasoning = chunkReasoning;
      }
      if (chunk.toolCalls && chunk.toolCalls.length > 0) {
        stream.toolCalls = chunk.toolCalls;
      }
      if (chunk.reasoningSignature !== undefined) stream.reasoningSignature = chunk.reasoningSignature;
      if (chunk.reasoningRedacted?.length) stream.reasoningRedacted = chunk.reasoningRedacted;
      if (chunk.reasoningBlocks?.length) stream.reasoningBlocks = chunk.reasoningBlocks;
      // ADR-070 §2.6: usage и модель саб-агента для статистики родителя.
      // Провайдеры отдают в каждом чанке НАКОПИТЕЛЬНЫЙ usage (running total),
      // поэтому суммируем только финальный чанк итерации — иначе usage
      // многократно раздувается. Каждый вызов chatAsync в финальном чанке
      // несёт итог своей итерации.
      if (chunk.isFinal) {
        accumulateUsage(chunk.usage);
        if (chunk.usage) st.iterationUsageCommitted = true;
      }
      // ADR-102: расход своего вызова — для сообщения шага/`step.finished`.
      if (chunk.usage) stream.usage = chunk.usage;
      // ADR-041: причина завершения — финальный чанк ответа.
      if (chunk.finishReason) stream.finishReason = chunk.finishReason;
      if (chunk.model) setSubagentModel(chunk.model);

      // ADR-070: live-usage = накопленное + точный/оценка текущей итерации;
      // стоимость — по ценам модели, если загрузчик передан в extra.
      const liveUsage = buildLiveSubagentUsage(
        st, chunk, stream.content, stream.reasoning, estimatePromptChars,
      );
      const liveModel = getSubagentModel() || provider.model || undefined;
      const liveProvider = provider.name || undefined;
      const liveCost = liveModel && extra.modelPriceLoader
        ? computeUsageCost(liveUsage.usage, extra.modelPriceLoader(liveModel))
        : null;
      // Последние значения итерации — для `step.finished` ребёнка (публикуется
      // после завершения LLM-вызова, вне троттлинга дельт). `st.stepUsage` —
      // расход **своего** шага (`stream.usage`), не накопленный.
      st.stepUsage = stream.usage;
      st.stepCost = stream.usage && liveModel && extra.modelPriceLoader
        ? computeUsageCost(stream.usage, extra.modelPriceLoader(liveModel))
        : null;
      stream.model = liveModel;
      stream.provider = liveProvider;
      const liveReasoning = stream.reasoning || '';
      const liveContent = stream.content || '';

      // Дельты с прошлой публикации. Провайдер отдаёт текст накопительно
      // (в т.ч. `isFinal`-чанк с полным текстом итерации), поэтому дельта —
      // это хвост, которого ещё не было. Префикс не совпал (рестарт/новый
      // текст) — публикуем весь текст: потребитель допишет его к блоку.
      const reasoningDelta = liveReasoning.startsWith(st.lastPublishedReasoning)
        ? liveReasoning.slice(st.lastPublishedReasoning.length)
        : liveReasoning;
      const contentDelta = liveContent.startsWith(st.lastPublishedContent)
        ? liveContent.slice(st.lastPublishedContent.length)
        : liveContent;

      // ADR-118 §4: живой ход **дочерней** сессии — дельта текста шага и
      // снапшот reasoning (провайдер отдаёт его кумулятивно). Без
      // троттлинга: это UI самого ребёнка, объём ограничен одним шагом.
      if (childSessionId) {
        const childContentDelta = liveContent.startsWith(stream.lastChildContent)
          ? liveContent.slice(stream.lastChildContent.length)
          : liveContent;
        if (childContentDelta) {
          stream.lastChildContent = liveContent;
          publishPartDelta(
            publishChildEvent,
            {
              messageId: st.stepMessageId,
              partId: textPartId(0),
              field: 'text',
              delta: childContentDelta,
            },
          );
        }
        if (liveReasoning && liveReasoning !== stream.lastChildReasoning) {
          stream.lastChildReasoning = liveReasoning;
          const partId = reasoningPartId(0);
          publishPartUpdated(
            publishChildEvent,
            {
              messageId: st.stepMessageId,
              partId,
              part: { id: partId, type: 'reasoning', data: liveReasoning },
            },
          );
        }
        // ADR-118 §5: снимок живого шага ребёнка — открытая вкладка
        // саб-агента видит текущий шаг целиком, не дожидаясь дельт.
        setLiveStreamSnapshot(childSessionId, {
          streamId: runStreamId(),
          turnId: childSessionId,
          messageId: st.stepMessageId,
          stepIndex: iteration,
          content: liveContent,
          ...(liveReasoning ? { reasoning: liveReasoning } : {}),
          parts: liveStepParts(liveContent, liveReasoning, stream.toolCalls),
          updatedAt: nowISO(),
        });
      }

      // Стримим размышления/промежуточный текст (и usage) саб-агента
      // РОДИТЕЛЮ, чтобы в блоке `task` (по parent_call_id) всё было видно
      // во время работы. Троттлинг ~300 мс. Пустые дельты (например,
      // финальный чанк, где текст не изменился) событие не порождают.
      const nowLive = Date.now();
      if (
        (reasoningDelta.length > 0 || contentDelta.length > 0)
        && nowLive - progress.lastPublishedAt >= SUBAGENT_USAGE_THROTTLE_MS
      ) {
        progress.lastPublishedAt = nowLive;
        st.lastPublishedReasoning = liveReasoning;
        st.lastPublishedContent = liveContent;

        const deltaChars = reasoningDelta.length + contentDelta.length;
        if (progress.charsPublished + deltaChars > SUBAGENT_PROGRESS_MAX_CHARS) {
          if (!progress.stopped) {
            progress.stopped = true;
            debug(
              'ORCHESTRATOR',
              `SUBAGENT progress publishing stopped: > ${SUBAGENT_PROGRESS_MAX_CHARS} chars `
              + `(child_session_id=${childSessionId ?? '-'}, call_id=${extra.callId ?? '-'})`,
            );
          }
        } else {
          progress.charsPublished += deltaChars;

          if (publish) {
            publish('subagent.progress', {
              stream_id: extra.streamId,
              session_id: extra.sessionId,
              parent_call_id: extra.callId,
              reasoning_delta: reasoningDelta,
              content_delta: contentDelta,
              iteration,
              usage: liveUsage.usage,
              ...(liveCost ? { cost_usd: liveCost.costUsd, cost_currency: liveCost.currency, cost_breakdown: liveCost.breakdown } : {}),
              ...(liveModel ? { model: liveModel } : {}),
              ...(liveProvider ? { provider: liveProvider } : {}),
              estimated: liveUsage.estimated,
            });
          }
          // ADR-118 §4: `step.finished` ребёнка публикуется **после**
          // завершения LLM-вызова итерации (ниже, вне троттлинга) —
          // троттлинг влияет только на `subagent.progress`.
        }
      }
    }
  } catch (err) {
    // Прерывание пользователем во время стрима (провайдер бросил AbortError) —
    // не ошибка: цикл обработает отмену своим путём (`finishAborted`).
    if (isAborted()) return { kind: 'aborted', stream };
    return { kind: 'error', stream, error: err, errorType: classifyLlmErrorFor(err) };
  }

  if (isAborted()) return { kind: 'aborted', stream };
  return { kind: 'success', stream };
}
