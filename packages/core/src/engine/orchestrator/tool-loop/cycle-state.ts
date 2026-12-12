/**
 * Состояние хода основного цикла (`_processMessage`) — ADR-095, шаг O4a.
 *
 * Тело хода — один `try` на несколько тысяч строк, и все мутабельные
 * накопления прогона/шага объявлены были россыпью прямо в нём. Пока это так,
 * ни одну фазу нельзя вынести в отдельный модуль: функция вне `_processMessage`
 * до таких переменных не достаёт, а передавать их по одной — это полсотни
 * параметров в каждой подписи (фазы O2/O3 уже принимают отдельные срезы этих
 * значений).
 *
 * Здесь — **только накопления** (`ToolLoopState`) и их начальные значения
 * (`createToolLoopState`), без поведения: модуль не знает ни про LLM, ни про
 * транспорт. Объект создаётся один раз на ход и живёт столько же, сколько ход;
 * значения присваиваются в теле там же, где были объявления (порядок и условия
 * — прежние), а обращения идут через `st`.
 *
 * Что сюда **не** входит (осознанно остаётся локальным в `_processMessage`):
 * флаг жизненного цикла хода `turnStarted` (`try`/`finally`, объявлен до
 * создания `st`), производные константы хода (`turnId`, `stepModelId`,
 * `provider`/`modelName`), ресурсы и хендлы (`cancelToken`,
 * `toolAbortController`, `permissionEvaluator`, `debugCollector`), контекст
 * хода (`authorityTurn`, `streamId`, `workingDir`) и чистые локальные величины
 * одной итерации, не пересекающие границу шага (`chunkModel`,
 * `iterationUsage`, `toolCalls`, `stepFinishReason`, …).
 */
import type {
  LlmFinishReason,
  Part,
  ReasoningBlock,
  TokenUsage,
  ToolForLLM,
} from '@itphx/synth-shared';
import type { LLMMessage } from '../../../providers/base.js';
import type { UsageCostBreakdown } from '../../../providers/usage.js';
import type { BudgetStepVerdict } from '../../../budgets/types.js';
import type { StreamMessageRef } from '../stream-persistence.js';
import type { StreamTiming } from '../stream-stats.js';
import type { i18n as i18nMeta } from '../../system-messages.js';

/**
 * Мутабельные накопления одного хода.
 *
 * Группы: история/инструменты шага, счётчики шагов и сжатий, аккумуляторы
 * финального ответа (текст, размышления, usage и стоимость хода, медиа),
 * исход хода (фоллбеки, deny-петля, doom-loop, отмена), записи шагов стрима и
 * предохранитель бюджета.
 */
export interface ToolLoopState {
  /**
   * Начальная выборка сообщений хода. После mid-turn сжатия она
   * пересобирается (`baseLlmMessages = [...currentMessages]`): старый префикс
   * покрыт резюме и в запросе больше не нужен.
   */
  baseLlmMessages: LLMMessage[];
  /** Выборка инструментов хода (пересобирается при смене проекта/workspace). */
  tools: ToolForLLM[] | undefined;
  /** Запрос текущего шага — единственный носитель контекста в цикле шага. */
  currentMessages: LLMMessage[];
  /** Индекс шага хода (ADR-118 §1: шаг = один вызов LLM = одно сообщение). */
  toolIteration: number;
  /**
   * ADR-041 × continuation: счётчик **шагов агента** — то, что расходует
   * лимит шагов (`AgentDefinition.maxSteps`).
   *
   * Отличается от `toolIteration` (индекс шага) ровно на продолжения
   * обрезанных ответов: продолжение — новый вызов LLM и новый `stepIndex`
   * (два сообщения с одним `stepIndex` в одном ходе сломали бы адресацию
   * шага в UI), но **не** шаг агента: серия `length` не должна съедать
   * бюджет `maxSteps` агента и превращать ход в `session.steps_limit`.
   */
  agentSteps: number;
  /**
   * ADR-041 × continuation: сколько assistant-ответов **подряд** завершились
   * лимитом вывода (`finish: 'length'`/`max_tokens`) без вызовов инструментов.
   * Серия ограничена `MAX_OUTPUT_LIMIT_STREAK`: до предела — продолжение
   * (`output_limit_notice`), на пределе — исход `output_limit` (durable-запись
   * причины, ADR-150).
   */
  outputLimitStreak: number;
  /**
   * Один принудительный повтор после переполнения контекста за ход.
   * Второй `context_length` (или неудачное сжатие) — штатная ошибка.
   */
  overflowRecoveryAttempted: boolean;
  /**
   * ADR-119: сколько раз за ход уже сжали контекст ПОСРЕДИ хода (граница
   * шага). Потолок — `MAX_MID_TURN_COMPRESSIONS`; сжатие не шаг, лимит шагов
   * агента оно не расходует.
   */
  midTurnCompressions: number;
  /**
   * ADR-115 (outbound): медиа-части ответа хода — их складывает тул
   * `send_attachment`, а к финальному сообщению добавляет финализация
   * (оттуда — в `stream.done.attachments`). Живёт ровно один ход.
   */
  outboundParts: Part[];
  /** Счётчик повторов инструмента за ход (doom-loop, `llm.doomLoop`). */
  doomLoopTracker: Map<string, number>;
  /**
   * Doom-loop в `hard`-режиме (`llm.doomLoop.mode`): инструмент и счётчик
   * повторов, на котором исчерпан порог. Заполняется в фазе подготовки
   * вызова, терминальный исход — после фиксации шага (парный tool-результат к
   * вызову уже записан — контракт провайдера не рвётся).
   */
  doomHardStop: { tool: string; count: number } | undefined;
  /** Собранный текст финального ответа хода. */
  finalContent: string;
  /** Блоки размышлений (reasoning) финального ответа — части сообщения хода. */
  allReasoning: ReasoningBlock[];
  /**
   * Мягкий гейт «утверждает действие без tool-вызовов».
   *
   * `toolErrorRemarkSent` — одноразовость engine-ремарки: она добавляется в
   * следующий запрос НЕ более одного раза за ход, иначе цикл ошибок получил
   * бы нарастающий хвост одинаковых замечаний (и сам раздувал бы контекст).
   */
  toolErrorRemarkSent: boolean;
  /**
   * Ремарка о провале инструмента ждёт **следующего** запроса (ставится после
   * пачки тулов, вставляется на границе следующего шага — после инъекций
   * steer, чтобы вклинивание пользователя оставалось сразу за результатом
   * инструмента).
   */
  pendingToolErrorRemark: boolean;
  /**
   * Legacy: сводка текстов промежуточных шагов. Для сообщений **хода**
   * (`step.turnId` задан) она не пишется — тексты шагов живут в сообщениях
   * своих шагов (ADR-118 §1). Основной ход её не собирает (мёртвый сбор);
   * осталась для legacy-путей (сообщения без хода).
   */
  allIntermediateTexts: Array<{ text: string; iteration: number }>;
  /** Usage последнего чанка провайдера (расход последней итерации). */
  finalUsage: TokenUsage;
  /**
   * ADR-102: расход **хода** — сумма расходов всех шагов (итераций) хода.
   *
   * С ADR-118 шаг = отдельный вызов LLM, поэтому `finalUsage` (последний usage
   * от провайдера) — это расход только последней итерации: в финальное
   * сообщение, счётчики сессии и аналитику попадала лишь его часть, а расход
   * промежуточных шагов терялся.
   *
   * Накопление — ровно один раз за итерацию (`iterationUsage` — последний
   * usage, присланный провайдером в этой итерации): провайдеры шлют usage в
   * разных чанках, суммировать по чанкам нельзя (двойной счёт).
   */
  turnUsage: TokenUsage;
  /**
   * ADR-102: стоимость хода по **каждому шагу его моделью** (валюта → сумма)
   * и компонентная разбивка для счётчиков сессии. `turnUsage` считает токены;
   * цена шага зависит от модели этого шага (смена модели/эскалация).
   */
  turnCostByCurrency: Record<string, number>;
  turnCostBreakdown: UsageCostBreakdown;
  /** Модель финального ответа хода. */
  finalModel: string | undefined;
  /**
   * Причина завершения финального ответа (нормализованный словарь
   * `LlmFinishReason`). Нужна эпилогу, чтобы отличить «модель ничего не
   * ответила» от «ответ срезан лимитом вывода» (`max_tokens`): у
   * reasoning-моделей весь бюджет `max_tokens` может уйти в thinking, и
   * `content` приходит пустым.
   */
  finalFinishReason: LlmFinishReason | undefined;
  /**
   * Модель последнего завершённого стрима итерации: нужна ветке отмены во
   * время тула, где `chunkModel` уже вне области видимости, а `finalModel` ещё
   * не обновлён (ADR-070 §2.6, Bug 2).
   */
  lastChunkModel: string | undefined;
  /** Сводка вызовов инструментов хода (для сообщения/метаданных хода). */
  allToolCalls: Array<Record<string, unknown>>;
  /** metadata.i18n подставленного финального фоллбека (лимит итераций / deny / пустой ответ). */
  fallbackI18n: ReturnType<typeof i18nMeta> | undefined;
  /** Были ли deny-отказы за цикл (для осмысленного fallback пустого ответа). */
  hadDeny: boolean;
  /**
   * Был ли отказ именно **ролевой** (`matchedRule: 'role.unavailable'`): тул не
   * для этого агента, а не нарушение политики. Ход **не** останавливается —
   * модель получает `tool_result` с причиной и может выбрать другой
   * инструмент. Флаг нужен только для фоллбек-текста
   * (`session.role_tool_blocked`), если содержательного ответа так и не
   * последовало.
   */
  roleBlocked: boolean;
  /**
   * Защита от бесконечного повтора одинаковых deny-вызовов. Doom-loop
   * намеренно не трогает deny (каждая попытка получает объяснение), а у агента
   * может не быть лимита шагов (`DEFAULT_MAX_ITERATIONS` — `Infinity`). После
   * `MAX_REPEATED_DENY_COUNT` одинаковых отказов подряд ход завершается
   * фоллбек-текстом (`session.denied_blocked`).
   */
  denyRepeatKey: string | undefined;
  denyRepeatCount: number;
  denyLoopExceeded: boolean;
  roleBlockedTool: string | undefined;
  roleBlockedAgent: string | undefined;
  /**
   * Отмена до финального сохранения (до входа в итерацию, во время тула) —
   * завершать обработку как отмену, а не как пустой ответ.
   */
  cancelledBeforeFinal: boolean;
  /**
   * Шаг 2б: ссылка на черновик последней **незавершённой** итерации. Если
   * итерация закончилась без toolCalls — финальное сообщение обновляет
   * черновик (без дубля); если с toolCalls (зафиксирован как tool_chain) или
   * чанков не было (`ref() === null`) — финал добавляется как раньше.
   */
  currentDraft: StreamMessageRef | null;
  /**
   * ADR-118 §1: запись сообщения **шага-лимита** (шаг с вызовами инструментов)
   * — уже сохранена; финализация хода её дополняет (статус/usage/metadata), а
   * не создаёт вторую запись с тем же текстом.
   */
  stepLimitStepRecord: StreamMessageRef | null;
  /** ADR-118 §4: тайминги последнего шага хода — в `step.finished` финального шага. */
  lastStepTiming: StreamTiming | undefined;
  /** ADR-118 §1: идентификатор сообщения последнего шага хода. */
  lastStepMessageId: string | undefined;
  /** ADR-102: начало последнего вызова LLM (для ветки отмены). */
  lastStepStartedAt: number | undefined;
  /** ADR-102: длительность последнего вызова LLM (для `step_duration_ms`). */
  lastStepDurationMs: number | undefined;
  /**
   * ADR-071 §2.6: размер промпта последней итерации (символы) — стартовая
   * оценка сразу после сборки сообщений и пересчёт на входе каждой итерации;
   * переиспользуется в live-оценке и путях отмены.
   */
  lastIterationPromptChars: number;
  /**
   * Условие цикла: обычные шаги до лимита агента + ОДИН дополнительный
   * шаг-лимит (механика opencode). `DEFAULT_MAX_ITERATIONS` — `Infinity`,
   * лимит наступает только при явном `maxSteps` агента.
   */
  stepLimitStepDone: boolean;
  /**
   * Шаг-лимит действительно исполнялся (в запросе был синтетический
   * assistant-префилл). Эпилог по этому флагу подставляет отчёт
   * `session.steps_limit` и помечает `step_limit_reached` — иначе пустой ответ
   * отдавался бы как «лимит итераций» без связи с реальным шагом.
   */
  stepLimitExecuted: boolean;
  /**
   * ADR-157: исчерпанный на границе шага бюджет (soft/hard). Ход НЕ рвётся —
   * модель получает уведомление «заверши работу», а после финала пишутся
   * durable-причина `budget_exhausted` и `status.queueStopped`. Заполняется
   * один раз за ход (повторные уведомления копились бы в контексте).
   */
  budgetStop: BudgetStepVerdict | null;
}

/** Начальное состояние хода: пустые накопления, нулевые счётчики. */
export function createToolLoopState(): ToolLoopState {
  return {
    baseLlmMessages: [],
    tools: undefined,
    currentMessages: [],
    toolIteration: 0,
    agentSteps: 0,
    outputLimitStreak: 0,
    overflowRecoveryAttempted: false,
    midTurnCompressions: 0,
    outboundParts: [],
    doomLoopTracker: new Map(),
    doomHardStop: undefined,
    finalContent: '',
    allReasoning: [],
    toolErrorRemarkSent: false,
    pendingToolErrorRemark: false,
    allIntermediateTexts: [],
    finalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    turnUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    turnCostByCurrency: {},
    turnCostBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalModel: undefined,
    finalFinishReason: undefined,
    lastChunkModel: undefined,
    allToolCalls: [],
    fallbackI18n: undefined,
    hadDeny: false,
    roleBlocked: false,
    denyRepeatKey: undefined,
    denyRepeatCount: 0,
    denyLoopExceeded: false,
    roleBlockedTool: undefined,
    roleBlockedAgent: undefined,
    cancelledBeforeFinal: false,
    currentDraft: null,
    stepLimitStepRecord: null,
    lastStepTiming: undefined,
    lastStepMessageId: undefined,
    lastStepStartedAt: undefined,
    lastStepDurationMs: undefined,
    lastIterationPromptChars: 0,
    stepLimitStepDone: false,
    stepLimitExecuted: false,
    budgetStop: null,
  };
}
