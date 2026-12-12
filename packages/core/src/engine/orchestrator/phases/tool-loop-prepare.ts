/**
 * ADR-095 (шаг O2): **первая фаза** цикла Tool Use — подготовка шага хода.
 *
 * Один шаг `_processMessage` начинается не с вызова провайдера, а с подготовки
 * запроса: проверка отмены, авто-сжатие контекста ПОСРЕДИ хода (ADR-119),
 * инъекции steering (ADR-104), предохранитель бюджета (ADR-157), одноразовая
 * ремарка о провале инструмента, признак финального шага-лимита, доставка медиа
 * (ADR-115) и сборка `stepMessages` с инструкцией «только текст» на шаге-лимите.
 *
 * Здесь это одна функция с явными входами (`ToolLoopPrepareInput`) и **явным
 * результатом** (`ToolLoopPrepareResult`): «ход надо остановить» возвращается
 * значением (`kind: 'stop'`), а не `break` изнутри фазы — решение об остановке
 * (`break` цикла, флаг `cancelledBeforeFinal`) остаётся за телом цикла, как и было.
 *
 * Логика перенесена дословно: порядок проверок, условия, тексты, комментарии и
 * обработка ошибок не менялись — изменились только способ доступа к среде
 * оркестратора (`deps.*` вместо `this._X`) и то, что обновлённые значения
 * состояния шага едут обратно в результате (цикл присваивает их сразу после
 * фазы, до следующей проверки условия `while`).
 *
 * Байты вложений по-прежнему доставляет **только** шов `prepareRequestMedia`
 * (инвариант 39): своего вызова провайдера у фазы нет — `.chat`/`.chatAsync`
 * остаётся в теле цикла, после этой фазы.
 */
import type { Session, ToolForLLM } from '@itphx/synth-shared';
import type {
  BaseProvider,
  CancellationToken,
  LLMMessage,
  SystemPromptPayload,
} from '../../../providers/base.js';
import type { ContextFileRepository } from '../../../storage/ports/context-file-repository.js';
import type { BudgetStepVerdict } from '../../../budgets/types.js';
import type { PrepareRequestMedia } from '../../attachments/prepare.js';
import { buildMaxStepsPrompt, maxStepsAssistantMessage } from '../../llm/max-steps.js';
import { t as sm } from '../../system-messages.js';
import { info, warning } from '../../../logger.js';

/**
 * ADR-119: сколько раз за ход основного цикла разрешено **посреди хода**
 * сжать контекст (граница шага, между вызовами инструментов). Сжатие не шаг:
 * лимит шагов агента (`maxSteps`) оно не расходует.
 *
 * Константа живёт здесь: единственное её чтение — условие этой фазы.
 */
export const MAX_MID_TURN_COMPRESSIONS = 2;

/** Публикатор события хода (`publishChunk` вызывающего). */
export type ToolLoopPublish = (event: string, data: Record<string, unknown>) => void;

/** Аргументы авто-сжатия контекста посреди хода (`_tryMidTurnCompression`). */
export interface MidTurnCompressionArgs {
  session: Session;
  cancelToken: CancellationToken;
  author: string;
  effectiveAgentRole: string | undefined;
  providerName: string;
  model: string;
  /** Сколько сжатий уже было за ход (потолок — `MAX_MID_TURN_COMPRESSIONS`). */
  attempts: number;
}

/** Зависимости фазы подготовки шага — среда оркестратора явно. */
export interface ToolLoopPrepareDeps {
  /**
   * Персистентный флаг отмены сессии (`isCancelRequested`): останавливает
   * многоитерационный Tool Use, когда живой `cancelToken` недоступен
   * (backoff/гонка). Не задан — смотрим только `cancelToken`.
   */
  isCancelRequested: ((sessionId: string) => Promise<boolean>) | null;
  /**
   * Снятие открытых вопросов сессии при отмене хода (этап 1 roadmap 0.13,
   * блок 3). Best-effort: ошибка не должна ронять отмену хода.
   */
  cancelSessionQuestions: (sessionId: string) => void;
  /** ADR-119: авто-сжатие контекста посреди хода; `null` — сжимать нечего. */
  tryMidTurnCompression: (args: MidTurnCompressionArgs) => Promise<LLMMessage[] | null>;
  /** ADR-104: применение очереди инъекций на границе шага. */
  applySteerInjections: (
    session: Session,
    currentMessages: LLMMessage[],
    publishChunk: ToolLoopPublish,
    effectiveAgentRole: string | undefined,
    author: string,
    streamId: string,
    turnId: string,
  ) => Promise<void>;
  /**
   * ADR-157: проверка бюджета на границе шага; `null` — лимитов нет
   * (шов не подключён) либо превышения нет.
   */
  checkBudgetStep: ((input: { sessionId: string }) => Promise<BudgetStepVerdict | null>) | null;
  /** ADR-115: единственный шов доставки медиа (сессия хода замкнута вызывающим). */
  prepareRequestMedia: PrepareRequestMedia;
  /** Оценка объёма промпта в символах (ADR-071 §2.6) — тот же расчёт, что у хода. */
  estimatePromptChars: (
    messages: LLMMessage[],
    systemPrompt: SystemPromptPayload | string | undefined,
    tools?: Record<string, unknown>[],
  ) => number;
  /** Каталог проектных инструкций — вход `buildMaxStepsPrompt` (ADR-069). */
  contextConfig: ContextFileRepository | null;
}

/**
 * Входы фазы: данные шага и текущие значения состояния хода.
 *
 * `currentMessages` — история запроса хода; фаза правит её **на месте**
 * (`length = 0` + `push`): ссылка стабильна, поэтому тело цикла и следующие
 * шаги видят пересобранный контекст без возврата массива наружу.
 */
export interface ToolLoopPrepareInput {
  session: Session;
  /** Провайдер шага (модель — для аргументов авто-сжатия). */
  provider: BaseProvider;
  publishChunk: ToolLoopPublish;
  streamId: string;
  turnId: string;
  effectiveAgentRole: string | undefined;
  author: string;
  cancelToken: CancellationToken;
  /** История запроса хода — единственный носитель контекста шага. */
  currentMessages: LLMMessage[];
  /**
   * База хода: при mid-turn сжатии пересобирается (`[...currentMessages]`) —
   * старый префикс покрыт резюме и в запросе больше не нужен.
   */
  baseLlmMessages: LLMMessage[];
  /** Номер шага агента (расходует лимит шагов). */
  agentSteps: number;
  /** Индекс шага хода (ADR-118 §1: шаг = один вызов LLM = одно сообщение). */
  toolIteration: number;
  /** Лимит шагов агента (может быть `Infinity`). */
  maxIterations: number;
  providerName: string;
  modelName: string;
  /** ADR-115: id модели шага для шва доставки медиа. */
  stepModelId: string;
  language: string;
  workingDir: string;
  /** ADR-075: рабочий каталог проекта задан — можно материализовать отброшенное. */
  workspaceReady: boolean;
  /** Системный промпт хода (оценка объёма промпта при сжатии). */
  finalSystemPrompt: SystemPromptPayload;
  tools: ToolForLLM[] | undefined;
  /** Шаг-лимит уже исполнялся (условие `while` ведёт тело цикла). */
  stepLimitStepDone: boolean;
  /** Шаг-лимит действительно исполнялся (эпилог подставляет отчёт). */
  stepLimitExecuted: boolean;
  /** ADR-157: исчерпанный на границе шага бюджет (заполняется один раз за ход). */
  budgetStop: BudgetStepVerdict | null;
  /** Одноразовая engine-ремарка о провале инструмента уже отправлена. */
  toolErrorRemarkSent: boolean;
  /** Ремарка ждёт следующего запроса (ставится после пачки тулов). */
  pendingToolErrorRemark: boolean;
  /** Сколько раз за ход уже сжали контекст посреди хода. */
  midTurnCompressions: number;
  /** Размер промпта последней итерации (символы) — переиспользуется в live-оценке. */
  lastIterationPromptChars: number;
}

/**
 * Исход подготовки шага.
 *
 * - `ready` — запрос собран, можно звать провайдера; обновлённые значения
 *   состояния хода возвращаются, потому что `let`-переменные живут в теле цикла;
 * - `stop`/`cancelled` — ход отменён («Стоп» или персистентный флаг) до вызова
 *   модели: тело цикла помечает `cancelledBeforeFinal` и выходит как раньше.
 */
export type ToolLoopPrepareResult =
  | {
    kind: 'ready';
    /** Финальный шаг-лимит: провайдеру запрещаются инструменты (`toolChoice: 'none'`). */
    stepLimitStep: boolean;
    /** Запрос шага (история + инъекции + медиа [+ префилл шага-лимита]). */
    stepMessages: LLMMessage[];
    stepLimitStepDone: boolean;
    stepLimitExecuted: boolean;
    budgetStop: BudgetStepVerdict | null;
    toolErrorRemarkSent: boolean;
    pendingToolErrorRemark: boolean;
    midTurnCompressions: number;
    lastIterationPromptChars: number;
    baseLlmMessages: LLMMessage[];
  }
  | { kind: 'stop'; reason: 'cancelled' };

/**
 * Подготовить один шаг цикла Tool Use.
 *
 * Возвращает готовый запрос к провайдеру либо остановку с причиной; `break`
 * цикла и флаг `cancelledBeforeFinal` ставит вызывающее тело цикла.
 */
export async function runToolLoopPrepare(
  args: ToolLoopPrepareInput,
  deps: ToolLoopPrepareDeps,
): Promise<ToolLoopPrepareResult> {
  const {
    session,
    provider,
    publishChunk,
    streamId,
    turnId,
    effectiveAgentRole,
    author,
    cancelToken,
    currentMessages,
    agentSteps,
    toolIteration,
    maxIterations,
    providerName,
    modelName,
    stepModelId,
    language,
    workingDir,
    workspaceReady,
    finalSystemPrompt,
    tools,
  } = args;
  // Состояние шага, которое фаза может изменить: инициализируется текущими
  // значениями и уезжает обратно в результате (порядок наблюдений прежний —
  // цикл присваивает их сразу после фазы, до следующей проверки `while`).
  let stepLimitStepDone = args.stepLimitStepDone;
  let stepLimitExecuted = args.stepLimitExecuted;
  let budgetStop = args.budgetStop;
  let toolErrorRemarkSent = args.toolErrorRemarkSent;
  let pendingToolErrorRemark = args.pendingToolErrorRemark;
  let midTurnCompressions = args.midTurnCompressions;
  let lastIterationPromptChars = args.lastIterationPromptChars;
  let baseLlmMessages = args.baseLlmMessages;

  // Отмена до входа в итерацию (уже абортированный signal, «Стоп» на
  // стартовом stream.usage) — обрабатываем общей веткой отмены ниже.
  // Иначе пустой ход превращался бы в «ответ модели пуст» (error).
  // Дополнительно — персистентный флаг сессии (`isCancelRequested`):
  // останавливает многоитерационный Tool Use, когда живой cancelToken
  // недоступен (backoff/гонка); сбрасывает флаг процессор очереди.
  if (
    cancelToken.cancelled
    || (deps.isCancelRequested ? await deps.isCancelRequested(session.id) : false)
  ) {
    // Этап 1 roadmap 0.13 (блок 3): отмена хода снимает открытые
    // вопросы сессии — иначе вопрос остался бы ждать ответа.
    deps.cancelSessionQuestions(session.id);
    return { kind: 'stop', reason: 'cancelled' };
  }

  // ADR-104 (этап 2): прерывание, запрошенное ВО ВРЕМЯ шага (инструмент
  // выполнялся / ждали подтверждения прав) — применяем на ближайшей
  // границе: публикуем `stream.interrupted` и продолжаем ТОТ ЖЕ ход.
  // Генерацию прерывать нечего (её уже нет) — сообщение вплетается
  // инъекцией ниже, как при `steer`.
  if (cancelToken.interrupted) {
    cancelToken.interrupted = false;
    // ADR-118 §4: отдельного события прерывания больше нет — шаг, который
    // шёл, уже закрыт (`step.finished` со статусом `cancelled`), а
    // вмешательство пользователя приходит как `message.delivered`.
    // Граница шага: генерации в этот момент не было.
  }

  // ADR-119: авто-компактизация ПОСРЕДИ хода — на границе шага, между
  // вызовами инструментов. Иначе длинный ход (десятки шагов) съедает
  // контекстное окно целиком и следующий шаг упирается в overflow.
  //
  // Условия: не первый шаг хода (на старте контекст ещё не разросся),
  // не финальный шаг (шаг-лимит — шаг отчёта, сжимать перед ним
  // незачем). Сжатие не шаг: `toolIteration` не растёт.
  const isFinalStep = Number.isFinite(maxIterations) && agentSteps + 1 >= maxIterations;
  if (toolIteration > 0 && !isFinalStep && midTurnCompressions < MAX_MID_TURN_COMPRESSIONS) {
    const rebuilt = await deps.tryMidTurnCompression({
      session,
      cancelToken,
      author,
      effectiveAgentRole,
      providerName,
      model: provider.model || modelName || session.settings.model || '',
      attempts: midTurnCompressions,
    });
    if (rebuilt) {
      currentMessages.length = 0;
      currentMessages.push(...rebuilt);
      baseLlmMessages = [...currentMessages];
      lastIterationPromptChars = deps.estimatePromptChars(
        currentMessages,
        finalSystemPrompt,
        tools as Record<string, unknown>[] | undefined,
      );
      midTurnCompressions += 1;
      info(
        'CONTEXT',
        `Mid-turn compression applied: ${rebuilt.length} messages in request, session ${session.id}`,
      );
    }
    // Отмена во время сжатия — ход закрывается как отменённый. Проверка
    // ВНЕ `if (rebuilt)`: сжатие могло вернуть `null` (отмена внутри
    // сжатия) — иначе ход пошёл бы дальше с отменённым токеном.
    if (cancelToken.cancelled) {
      return { kind: 'stop', reason: 'cancelled' };
    }
  }

  // ADR-104: вычитка очереди инъекций — на границе шага (здесь же, где
  // проверяется отмена). Инъекция НИКОГДА не попадает внутрь шага:
  // результаты инструментов предыдущей итерации уже в `currentMessages`,
  // поэтому пары toolUse/toolResult не рвутся.
  await deps.applySteerInjections(
    session, currentMessages, publishChunk, effectiveAgentRole, author, streamId, turnId,
  );
  // ADR-157: бюджет проверяется на границе шага — рядом с `stepLimitStep` и
  // ДО сборки запроса. Ход не прерывается: превышение (soft **и** hard —
  // ход уже стартовал) превращается в уведомление модели «бюджет исчерпан,
  // заверши работу», чтобы она не тратила остаток впустую. Терминальная
  // запись (`budget_exhausted`) и `queueStopped` — после финала.
  if (!budgetStop && deps.checkBudgetStep) {
    try {
      const verdict = await deps.checkBudgetStep({ sessionId: session.id });
      if (verdict) {
        budgetStop = verdict;
        currentMessages.push({
          id: '',
          role: 'user',
          content: verdict.notice,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          disabled: false,
          pinned: false,
          branchId: '',
        });
        warning(
          'ORCHESTRATOR',
          `Бюджет исчерпан (${verdict.scope}, ${verdict.period}): `
            + `${verdict.used} >= ${verdict.limit}${verdict.currency ? ` ${verdict.currency}` : ''} — `
            + `ход доигрывается, следующий не стартует (${session.id})`,
        );
      }
    } catch (err) {
      // Проверка бюджета не должна ронять ход: ошибка чтения правил —
      // «лимита не знаем» на этом шаге (следующий шаг попробует снова).
      warning(
        'ORCHESTRATOR',
        `Проверка бюджета не удалась: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Мягкий гейт «утверждает действие без tool-вызовов»: в пачке
  // инструментов прошлого шага был результат с `isError` — добавляем
  // **одноразовую** engine-ремарку к этому запросу (после инъекций steer,
  // чтобы вклинивание пользователя осталось сразу за tool-результатом).
  // В историю не пишется: ремарка нужна только этому ходу и не копится.
  if (pendingToolErrorRemark) {
    pendingToolErrorRemark = false;
    toolErrorRemarkSent = true;
    currentMessages.push({
      id: '',
      role: 'user',
      content: sm('turn.tool_error_remark'),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false,
      pinned: false,
      branchId: '',
    });
  }
  // Лимит шагов агента исчерпан — этот шаг финальный (механика opencode):
  // инструменты остаются в запросе (кэшированный префикс провайдера),
  // вызов запрещается `toolChoice: 'none'`, инструкция «только текст»
  // вставляется assistant-сообщением в запрос (не в историю).
  const stepLimitStep = Number.isFinite(maxIterations) && agentSteps + 1 >= maxIterations;
  if (stepLimitStep) {
    stepLimitStepDone = true;
    stepLimitExecuted = true;
  }
  // ADR-115: **единственный шов** доставки медиа — прямо перед вызовом
  // провайдера, после всех перестроек контекста этого шага (steering,
  // mid-turn compression, recovery после overflow, медиа тулов). Сообщения
  // с `mediaRefs` (инъекция, пересобранный контекст, история) получают
  // байты; уже подготовленные не трогаются — префикс запроса остаётся
  // стабильным для кэша провайдера и повторных шагов.
  {
    const prepared = await deps.prepareRequestMedia([...currentMessages], {
      providerName,
      modelId: stepModelId,
      language,
      // Материализация отброшенного — только при готовом workspace:
      // адрес файла модели даём лишь тогда, когда его можно создать.
      workingDir: workspaceReady ? workingDir : '',
    });
    if (prepared !== currentMessages) {
      currentMessages.length = 0;
      currentMessages.push(...prepared);
    }
  }
  const stepMessages: LLMMessage[] = stepLimitStep
    ? [
      ...currentMessages,
      maxStepsAssistantMessage(buildMaxStepsPrompt(deps.contextConfig ?? undefined, language, maxIterations)),
    ]
    : currentMessages;

  return {
    kind: 'ready',
    stepLimitStep,
    stepMessages,
    stepLimitStepDone,
    stepLimitExecuted,
    budgetStop,
    toolErrorRemarkSent,
    pendingToolErrorRemark,
    midTurnCompressions,
    lastIterationPromptChars,
    baseLlmMessages,
  };
}
