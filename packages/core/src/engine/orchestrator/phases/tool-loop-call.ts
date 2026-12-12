/**
 * ADR-095 (шаг O4b): **вызов провайдера и стрим шага** — третья фаза цикла
 * Tool Use (`_processMessage`).
 *
 * Один шаг цикла начинается не с запроса, а с ресурсов шага: индекс шага и
 * идентификатор его сообщения, тайминги (ADR-118 §4), черновик частичного
 * стрима (шаг 2б), `step.started` и серверный снимок живого шага (ADR-118 §5),
 * effort очередного вызова (ADR-117). Затем — предохранитель контекстного окна
 * (`assertContextFits`, окно только ИЗ КАТАЛОГА) и сам вызов
 * `provider.chatAsync`: накопление текста/размышлений/блоков reasoning,
 * usage и стоимости шага (ADR-102), `part.delta`/`part.updated`,
 * `finish_reason` шага и живой снимок после каждого чанка.
 *
 * Здесь это одна функция с явными входами (`ToolLoopCallArgs`) и **явным
 * результатом** — union (`ToolLoopCallResult`): `ok` (накопления шага),
 * `cancelled` («Стоп», ADR-005), `interrupted` (прерывание генерации,
 * ADR-104), `error` (сбой вызова). Решения об исходе (persist сообщения,
 * закрытие шага/хода, повтор после сжатия) принимает фаза исхода
 * (`phases/tool-loop-outcome.ts`, шаг O6) — как и прежде, тело цикла только
 * исполняет их (`continue`/`break`/возврат из `_processMessage`).
 *
 * Логика перенесена дословно: порядок публикаций (`step.started` →
 * `part.delta`/`part.updated` → снимок), условия отмены/прерывания, тексты,
 * комментарии и обработка ошибок не менялись — изменились только способ
 * доступа к среде оркестратора (`deps.*` вместо `this._X`) и то, что
 * накопления шага едут наружу значением.
 *
 * Вызов провайдера — по-прежнему `provider.chatAsync` из фазы подготовки:
 * Gateway-обёртка ставится **снаружи** (фасад, `wrapWithGateway`), медиа
 * доставляет единственный шов `prepareRequestMedia` (инвариант 39) — здесь
 * своего вызова `.chat`/`.chatAsync` в обход шва нет.
 */
import type {
  AgentDefinition,
  ContextWindowPolicy,
  LLMReasoningBlock,
  LlmFinishReason,
  Session,
  TokenUsage,
} from '@itphx/synth-shared';
import {
  MessageRole,
  appendReasoningBlock,
  effortForReasoningLevel,
  generateId,
  nowISO,
  stripNullBytes,
  stripNullBytesDeep,
} from '@itphx/synth-shared';
import type {
  BaseProvider,
  CancellationToken,
  LLMMessage,
  SystemPromptPayload,
} from '../../../providers/base.js';
import { buildChatOptions } from '../../../providers/base.js';
import { addTokenUsage } from '../usage.js';
import type { UsageCost } from '../../../providers/usage.js';
import type { SessionManager } from '../../../sessions/manager.js';
import type { BudgetGate } from '../../../budgets/types.js';
import { usageTokens } from '../../../budgets/evaluator.js';
import type { DebugCollector } from '../../../debug.js';
import { warning } from '../../../logger.js';
import { estimateTokens } from '../../context/token-ratio.js';
import {
  assertContextFits,
  resolveContextWindowInfo,
  type ContextWindowProbe,
} from '../../context/context-fit.js';
import { ContextLengthExceededError } from '../../../providers/exceptions.js';
import { classifyLlmError } from '../../llm-error.js';
import {
  liveStepParts,
  publishPartDelta,
  publishPartUpdated,
  publishStepStarted,
  reasoningPartId,
  textPartId,
} from '../turn-events.js';
import { setLiveStreamSnapshot } from '../../live-stream-snapshot.js';
import { StreamMessageDraft } from '../stream-persistence.js';
import { StreamTiming } from '../stream-stats.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';

/** Блок reasoning шага (Anthropic: у каждого блока своя подпись). */
export interface ToolLoopIterationBlock {
  text: string;
  signature?: string;
  redacted?: string;
}

/**
 * Накопления одного шага — то, что было локальными переменными тела `while`,
 * плюс созданные ресурсы шага. `content`/`reasoning`/`usage`/`finishReason` —
 * значения на момент возврата фазы (копии), `draft`/`stepTiming`/
 * `stepMessageId` — сами ресурсы шага (не копии).
 */
export interface ToolLoopCallStep {
  stepIndex: number;
  stepMessageId: string;
  stepTiming: StreamTiming;
  stepStartedAt: number;
  iterationPromptChars: number;
  draft: StreamMessageDraft;
  content: string;
  reasoning: string;
  reasoningSignature: string | undefined;
  reasoningRedacted: string[] | undefined;
  /** Сырые блоки reasoning от провайдера (как пришли в чанках). */
  reasoningBlocks: LLMReasoningBlock[] | undefined;
  /** Блоки reasoning в форме записи сообщения (та же нормализация, что у persist). */
  iterationBlocks: ToolLoopIterationBlock[];
  toolCalls: Record<string, unknown>[] | undefined;
  chunkModel: string | undefined;
  usage: TokenUsage | undefined;
  finishReason: LlmFinishReason | undefined;
  /** Шаг-лимит: провайдеру были запрещены инструменты (`toolChoice: 'none'`). */
  stepLimitStep: boolean;
}

/**
 * Исход вызова шага.
 *
 * `ok` — стрим завершён, накопления шага готовы к решению об исходе;
 * `cancelled` — «Стоп» до финального сохранения (ADR-005); `interrupted` —
 * прерывание генерации без завершения хода (ADR-104); `error` — сбой вызова
 * (тип — по единственному классификатору `engine/llm-error.ts`, признак
 * переполнения контекста — для решения о повторе после сжатия).
 */
export type ToolLoopCallResult =
  | { kind: 'ok'; step: ToolLoopCallStep }
  | { kind: 'cancelled'; step: ToolLoopCallStep }
  | { kind: 'interrupted'; step: ToolLoopCallStep }
  | {
    kind: 'error';
    step: ToolLoopCallStep;
    /** Ошибка как пришла (фасад обрабатывает её общим путём). */
    error: unknown;
    /** Тип по `classifyLlmError` (`context_length`, `rate_limit`, …). */
    errorType: string;
    /** Переполнение контекста: свой класс ошибки либо `context_length`. */
    overflow: boolean;
  };

/**
 * Зависимости фазы — среда оркестратора явно.
 *
 * Снимки (`sessionManager`, `streamPersistIntervalMs`, `optimizer`, `budgets`)
 * читаются в момент вызова; функции-швы (оценки, классификация цены, окно
 * контекста) приходят замыканиями, поэтому модуль не знает класса и не держит
 * ссылки на него.
 */
export interface ToolLoopCallDeps {
  /** Порт сессий: запись черновика частичного стрима (шаг 2б) идёт через него. */
  sessionManager: SessionManager;
  /** Период троттлинга записи черновика (поле фасада). */
  streamPersistIntervalMs: number;
  /** Оценка объёма промпта в символах (ADR-071 §2.6) — тот же расчёт, что у хода. */
  estimatePromptChars: (
    messages: LLMMessage[],
    systemPrompt: SystemPromptPayload | string | undefined,
    tools?: Record<string, unknown>[],
  ) => number;
  /** Модель сообщения шага: чанк → модель хода → провайдер → настройка сессии. */
  resolveMessageModel: (
    chunkModel: string | undefined,
    finalModel: string | undefined,
    provider: BaseProvider | undefined,
    session: Session,
  ) => string | undefined;
  /** Стоимость usage по цене модели (`null` — цен нет, ADR-070 §2.6). */
  computeMessageCost: (
    model: string | undefined,
    usage: TokenUsage | undefined,
  ) => UsageCost | null;
  /** Политика контекстного окна (`enforce`/`warn`/`off`); нет — `warn`. */
  contextWindowPolicy: (() => ContextWindowPolicy) | undefined;
  /** Проба окна модели (каталог/справочник) — вход `resolveContextWindowInfo`. */
  optimizer: ContextWindowProbe | null;
  /** Резерв под вывод для проверки окна — единый расчёт инстанса. */
  resolveContextFitReserve: (args: {
    session: Pick<Session, 'settings'>;
    providerName: string;
    modelName: string;
    windowTokens: number;
    estimatedTokens: number;
  }) => number;
  /** ADR-157: дельта-учёт бюджета шага; `null` — лимитов нет. */
  budgets: Pick<BudgetGate, 'recordStepUsage'> | null;
}

/** Входы фазы: состояние хода, шаг и ресурсы вызова. */
export interface ToolLoopCallArgs {
  /** Состояние хода: шаг пишет в него те же накопления, что и раньше. */
  st: ToolLoopState;
  session: Session;
  provider: BaseProvider;
  providerName: string;
  modelName: string;
  streamId: string;
  turnId: string;
  /** Старт прогона — база таймингов шага и длительности хода (ADR-070 §2.6). */
  streamStartedAt: number;
  effectiveAgentRole: string | undefined;
  agentDef: AgentDefinition | undefined;
  /** Доля токенов на символ (загруженная калибровка, ADR-071 §2.6). */
  loadedTokenRatio: number | undefined;
  finalSystemPrompt: SystemPromptPayload;
  debugCollector: DebugCollector;
  cancelToken: CancellationToken;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  /** Шаг-лимит: инструменты запрещены (`toolChoice: 'none'`). */
  stepLimitStep: boolean;
  /** Запрос шага — собран фазой подготовки (шаг O2). */
  stepMessages: LLMMessage[];
  /** Решение пользователя `allowOverContext`: превышение окна разрешено. */
  turnContextOverride: boolean;
}

/**
 * Вызвать провайдера на шаге цикла и накопить ответ.
 *
 * Возвращает исход вызова: `ok` с накоплениями шага, `cancelled`,
 * `interrupted` либо `error`. Ни одно терминальное решение не принимается
 * здесь: persist, публикации закрытия шага/хода и повторы — за фазой исхода.
 */
export async function runToolLoopCall(
  args: ToolLoopCallArgs,
  deps: ToolLoopCallDeps,
): Promise<ToolLoopCallResult> {
  const {
    st, session, provider, providerName, modelName, streamId, turnId,
    streamStartedAt, effectiveAgentRole, agentDef, loadedTokenRatio,
    finalSystemPrompt, debugCollector, cancelToken, publishChunk,
    stepLimitStep, stepMessages, turnContextOverride,
  } = args;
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
  const iterationPromptChars = st.toolIteration === 0
    ? st.lastIterationPromptChars
    : deps.estimatePromptChars(
      stepMessages, finalSystemPrompt, st.tools as Record<string, unknown>[] | undefined,
    );
  st.lastIterationPromptChars = iterationPromptChars;

  // ADR-118 §1: шаг = один вызов LLM = одно assistant-сообщение.
  // Идентификатор сообщения шага известен ДО первого чанка — по нему
  // публикуются `step.started`, `part.delta` и `part.updated`.
  const stepIndex = st.toolIteration;
  const stepMessageId = generateId();
  // Тайминги шага (число чанков, моменты первого/последнего) — в
  // `step.finished.timings` (ADR-118 §4).
  const stepTiming = new StreamTiming(streamStartedAt);
  st.lastStepTiming = stepTiming;
  st.lastStepMessageId = stepMessageId;
  // ADR-102: начало вызова LLM — для `metadata.step_duration_ms`
  // (длительность **своего** шага; `duration_ms` остаётся длительностью хода).
  const stepStartedAt = Date.now();
  st.lastStepStartedAt = stepStartedAt;
  // Шаг 2б: черновик частичного стрима этой итерации. Запись создаётся
  // при первом непустом контенте/рассуждении и далее обновляется с
  // троттлингом — стрим не блокируется.
  const draft = new StreamMessageDraft({
    sessionManager: deps.sessionManager,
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
      model: deps.resolveMessageModel(undefined, st.finalModel, provider, session),
      // ADR-118 §1/§5: сообщение шага несёт ход и индекс шага; статус
      // `streaming` меняется на терминальный в финале шага.
      turnId,
      stepIndex,
      status: 'streaming',
      metadata: { stream_id: streamId },
    },
    intervalMs: deps.streamPersistIntervalMs,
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

  /**
   * Блоки reasoning итерации: провайдер отдаёт их со своими подписями
   * (мульти-блочный ответ Anthropic), иначе — legacy fallback на одно поле
   * подписи (OpenAI-совместимые провайдеры, старые чанки). Заполняется
   * после стрима; снимок шага читает её на любом исходе.
   */
  let iterationBlocks: ToolLoopIterationBlock[] = [];

  /**
   * Снимок накоплений шага для решения об исходе (шаг O6) и для
   * терминальных ветвей фасада: те же значения, что были локальными
   * переменными цикла.
   */
  const makeStep = (): ToolLoopCallStep => ({
    stepIndex,
    stepMessageId,
    stepTiming,
    stepStartedAt,
    iterationPromptChars,
    draft,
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
  });

  try {
    // Политика `enforce`: не отправляем LLM-вызов, если оценка промпта не
    // влезает в окно модели за вычетом резерва на вывод. `warn`/`off` не
    // блокируют, «примерное» окно (справочник/фоллбэк) — тоже: блокировка
    // возможна только по окну ИЗ КАТАЛОГА (`assertContextFits`). Ошибка уходит
    // общим путём (`_handleLlmFailure` → `error_type: 'context_length'`,
    // ключ `router.context_length_exceeded`).
    const windowPolicy = deps.contextWindowPolicy?.() ?? 'warn';
    if (windowPolicy !== 'off') {
      const windowInfo = resolveContextWindowInfo(deps.optimizer, modelName);
      const windowTokens = windowInfo.windowTokens;
      const estimatedTokens = estimateTokens(iterationPromptChars, loadedTokenRatio);
      // Резерв на вывод — адаптивный: лимит ужимается до свободного места
      // в окне (паритет с лимитом, который реально уходит провайдеру).
      // `requireReasoning` обязателен: reasoning-пол входит в фактический
      // `max_tokens` запроса, и `allowLimit` без него завышается.
      // `measured` здесь нет: точный usage прошлого вызова — забота
      // провайдера, а предохранитель работает по оценке текущего промпта.
      const reserveTokens = deps.resolveContextFitReserve({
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
      st.tools as Record<string, unknown>[] | undefined,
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
        st.finalUsage = chunk.usage;
        iterationUsage = chunk.usage;
      }
      if (chunk.model) chunkModel = chunk.model;
      // Причина завершения (финальный чанк): `max_tokens` — ответ срезан
      // лимитом вывода, даже если текст пуст.
      if (chunk.finishReason) {
        st.finalFinishReason = chunk.finishReason;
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
    // Классификация — тот же единственный шов (`engine/llm-error.ts`),
    // решение о повторе после сжатия контекста принимает фаза исхода.
    return {
      kind: 'error',
      step: makeStep(),
      error: e,
      errorType: classifyLlmError(rawErrorText),
      overflow: e instanceof ContextLengthExceededError
        || classifyLlmError(rawErrorText) === 'context_length',
    };
  }

  // Стрим итерации завершён — фиксируем модель до возможной отмены
  // (в т.ч. во время исполнения тулов ниже).
  st.lastChunkModel = chunkModel;
  // ADR-102: длительность **своего** вызова (без инструментов/QA/эскалации).
  st.lastStepDurationMs = Math.max(0, Date.now() - stepStartedAt);
  // ADR-102: `finalUsage` — расход **текущей** итерации. Если провайдер
  // не прислал usage, не оставляем значение прошлого шага (иначе
  // сообщение шага получило бы чужой расход).
  st.finalUsage = iterationUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  if (cancelToken.cancelled) {
    return { kind: 'cancelled', step: makeStep() };
  }

  // ADR-104 (этап 2): прерывание генерации (`interrupt`) — ход НЕ
  // завершается: шаг закрывается отдельным сообщением с маркером
  // `interrupted`, сообщение пользователя вплетается на границе шага.
  if (cancelToken.interrupted) {
    return { kind: 'interrupted', step: makeStep() };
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
    st.turnUsage = addTokenUsage(st.turnUsage, iterationUsage);
    // ADR-102: стоимость шага — по модели **этого** вызова (не финальной).
    const stepCost = deps.computeMessageCost(chunkModel ?? st.finalModel, iterationUsage);
    if (stepCost) {
      st.turnCostByCurrency[stepCost.currency] =
        (st.turnCostByCurrency[stepCost.currency] ?? 0) + stepCost.costUsd;
      st.turnCostBreakdown.input += stepCost.breakdown.input;
      st.turnCostBreakdown.output += stepCost.breakdown.output;
      st.turnCostBreakdown.cacheRead += stepCost.breakdown.cacheRead;
      st.turnCostBreakdown.cacheWrite += stepCost.breakdown.cacheWrite;
    }
    // ADR-157: дельта-учёт бюджета — расход шага учитывается **сразу**, не
    // дожидаясь записи роллапа аналитики (иначе лимит не видит расход
    // текущего хода и один длинный ход перерасходует порог). Значения —
    // инкремент шага, не кумулятив хода.
    if (deps.budgets) {
      try {
        deps.budgets.recordStepUsage({
          sessionId: session.id,
          tokens: usageTokens(iterationUsage),
          ...(stepCost ? { costByCurrency: { [stepCost.currency]: stepCost.costUsd } } : {}),
        });
      } catch {
        // учёт — производная: ошибка не должна ломать шаг
      }
    }
  }

  st.finalModel = chunkModel ?? st.finalModel;

  // Блоки reasoning итерации: провайдер отдаёт их со своими подписями
  // (мульти-блочный ответ Anthropic), иначе — legacy fallback на одно поле
  // подписи (OpenAI-совместимые провайдеры, старые чанки).
  iterationBlocks =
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
      st.allReasoning = appendReasoningBlock(st.allReasoning, block.text, st.toolIteration, {
        ...(block.signature !== undefined ? { signature: block.signature } : {}),
        ...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
      });
    }
  }

  return { kind: 'ok', step: makeStep() };
}
