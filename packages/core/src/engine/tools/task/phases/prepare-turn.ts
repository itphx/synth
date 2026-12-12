/**
 * Фаза «подготовка хода» цикла саб-агента (ADR-095, шаг K2b).
 *
 * Один шаг ребёнка начинается не с вызова провайдера, а с подготовки запроса, и
 * до этого шага вся подготовка стояла прямо в теле `while` `run-cycle.ts`:
 * идентичность шага (`stepMessageId`, `stepLimitStep`), начало шага для UI,
 * инъекции steering (`ADR-104`), авто-сжатие контекста ребёнка (`ADR-119`),
 * предохранитель бюджета (`agents.subagentMaxInputTokens`), доставка медиа
 * (`ADR-115`, единственный шов `prepareRequestMedia`) и сборка `requestMessages`
 * с инструкцией «только текст» на финальном шаге-лимите.
 *
 * Здесь это одна функция с явными входами (`PrepareTurnInput`) и **явным
 * результатом** (`PrepareTurnResult`): «прогон надо остановить» возвращается
 * значением (`kind: 'stop'`), а не `break` изнутри фазы — решение об остановке
 * (`break` цикла, флаги бюджета) остаётся за телом цикла, как и было.
 *
 * Логика перенесена дословно: тела, порядок проверок, комментарии и обработка
 * ошибок не менялись — изменились только способ доступа к величинам прогона
 * (`st.<поле>` живёт в `task/cycle-state.ts`, `messages` приходит ссылкой) и
 * добавленный `export`. Байты вложений по-прежнему доставляет **только**
 * `prepareRequestMedia` (инвариант 39): своего вызова провайдера у фазы нет.
 */
import { generateId } from '@itphx/synth-shared';
import type { TokenUsage, ToolForLLM } from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken, LLMMessage } from '../../../../providers/base.js';
import { estimatePromptChars, estimateTokens } from '../../../context/token-ratio.js';
import { buildMaxStepsPrompt, maxStepsAssistantMessage } from '../../../llm/max-steps.js';
import { t as sm } from '../../../system-messages.js';
import { info } from '../../../../logger.js';
import { publishStepStarted, type PublishEvent } from '../../../orchestrator/turn-events.js';
import {
  MAX_SUBAGENT_MID_TURN_COMPRESSIONS,
  tryCompactChildSession,
} from '../child-compaction.js';
// ADR-118 §5 (addendum «живость хода»): heartbeat хода ребёнка.
import {
  startTurnHeartbeat,
  TURN_HEARTBEAT_INTERVAL_MS,
  type TurnHeartbeatHandle,
} from '../../../turn-heartbeat.js';
import type { AssistantMessageStatus } from '../../../orchestrator/persistence.js';
import type { StopRecordInput } from '../../../stop-reason.js';
import type { SubagentCycleState } from '../cycle-state.js';
import type { TaskExtra } from '../types.js';

/**
 * Входы фазы «подготовка хода»: данные прогона/шага и замыкания цикла.
 *
 * Ресурсы и хендлы (cancel-токен, провайдер, `persistChildAssistantMessage`,
 * `writeStopRecord`, публикаторы) передаются явно — фаза не замыкается на тело
 * `runSubagent`, поэтому её можно читать и менять отдельно от цикла.
 */
export interface PrepareTurnInput {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  /**
   * История запроса ребёнка — **единственный** носитель контекста прогона.
   *
   * Фаза правит её на месте (`messages.length = 0` + `push` при сжатии и
   * подготовке медиа): ссылка стабильна, поэтому следующие шаги и фазы видят
   * пересобранный контекст без возврата массива наружу.
   */
  messages: LLMMessage[];
  /** Номер шага агента (индекс шага в событиях/сообщениях). */
  iteration: number;
  /** Лимит шагов агента (может быть `Infinity`). */
  effectiveMaxSteps: number;
  /** Финальный шаг-лимит уже выполнен (условие `while` ведёт тело цикла). */
  stepLimitStepDone: boolean;
  /**
   * Предохранитель по объёму промпта (`agents.subagentMaxInputTokens`; `0` —
   * без ограничения). Считается в цикле один раз на прогон.
   */
  subagentMaxInputTokens: number;
  /** Дочерняя сессия (нет — чистый `none`-контекст: события/записи пропускаются). */
  childSessionId?: string;
  /** Тип саб-агента (роль в событиях и записях). */
  subagentType: string;
  /** Описание задачи — «незавершённая работа» в детерминированном отчёте. */
  description: string;
  /** Провайдер прогона (для авто-сжатия контекста ребёнка). */
  provider: BaseProvider;
  /** Модель routing-решения прогона (`routingDecisionInfo?.modelName`). */
  modelName?: string | undefined;
  /** Рабочий каталог вызова (профили медиа/исполнения). */
  workingDir: string;
  /** Живой сигнал отмены прогона (связан с сигналом родителя). */
  cancelToken: CancellationToken;
  extra: TaskExtra;
  /** Прогон отменён («Стоп» родителя) — фаза возвращает `stop`/`aborted`. */
  isAborted: () => boolean;
  /**
   * ADR-104: применение очереди инъекций дочерней сессии на границе шага
   * (замыкание цикла: очередь ребёнка, запись в историю, `message.delivered`).
   */
  applyChildSteerInjections: () => Promise<void>;
  /** Оценка объёма промпта в токенах (`0` — данных нет, fail-open). */
  estimatePromptTokens: () => Promise<number>;
  /**
   * Сохранение assistant-сообщения ребёнка (отчёт предохранителя бюджета) —
   * общий путь цикла: `messageId`/статус/usage по умолчанию его.
   */
  persistChildAssistantMessage: (
    content: string,
    extraMeta?: Record<string, unknown>,
    messageId?: string,
    status?: AssistantMessageStatus,
    usage?: TokenUsage,
    stepIndex?: number,
    stepReasoning?: string,
  ) => Promise<void>;
  /** ADR-150: durable-запись причины остановки прогона (best-effort). */
  writeStopRecord: (input: StopRecordInput) => Promise<void>;
  /** Публикатор в канал **ребёнка** (`turn.started`/`step.*`/деltas). */
  publishChildEvent: PublishEvent;
  /** Публикатор родителя (`extra.publish`: `subagent.*` в блоке `task`). */
  publish?: (type: string, data: Record<string, unknown>) => void;
}

/**
 * Исход подготовки хода.
 *
 * - `ready` — запрос собран, можно звать провайдера; `stepLimitStepDone`
 *   возвращается, потому что условие `while` живёт в теле цикла;
 * - `stop`/`aborted` — прогон отменён («Стоп» родителя) до вызова модели;
 * - `stop`/`context_budget` — сработал предохранитель объёма промпта: отчёт уже
 *   записан фазой, цикл останавливает прогон и фиксирует метаданные срабатывания.
 */
export type PrepareTurnResult =
  | {
    kind: 'ready';
    /** Готовый запрос к провайдеру (история ребёнка + инъекции + медиа). */
    requestMessages: LLMMessage[];
    /** Финальный шаг-лимит выполнен (второй раз в него не заходим). */
    stepLimitStepDone: boolean;
  }
  | { kind: 'stop'; reason: 'aborted' }
  | { kind: 'stop'; reason: 'context_budget'; tokens: number };

/**
 * Незавершённые задачи для отчёта: последнее todo-состояние дочерней сессии
 * (если есть), иначе — описание задачи. Результаты инструментов не
 * пересказываются: отчёт детерминированный и не выдумывает фактов.
 *
 * Перенесено из тела `runSubagent` дословно; входы — явные (менеджер, сессия
 * ребёнка, описание), потому что замыкание на локальные переменные цикла не
 * дало бы вынести предохранитель бюджета в фазу.
 */
export async function collectUnfinishedTasks(
  sessionManager: TaskExtra['sessionManager'],
  childSessionId: string | undefined,
  description: string,
): Promise<string> {
  if (childSessionId && sessionManager) {
    try {
      // ADR-148: нужен только список задач — метаданные без истории.
      const child = await sessionManager.getSessionMeta(childSessionId);
      const pending = (child?.todos ?? [])
        .filter((t) => t.status !== 'completed' && t.status !== 'cancelled')
        .map((t) => t.content.trim())
        .filter((item) => item.length > 0);
      if (pending.length > 0) return pending.slice(0, 10).join('; ');
    } catch {
      // сессия могла быть удалена — падать из-за отчёта нельзя
    }
  }
  return description || '—';
}

/**
 * Оценка объёма промпта саб-агента в токенах — мемоизированный шов прогона.
 *
 * `0` — данных нет (`fail-open`: пустой промпт не блокируем). Калиброванный
 * chars-per-token модели (`ADR-071`) читается **один раз на прогон**: нет
 * калибровки или ошибка загрузчика — дефолт 4 (`estimateTokens`).
 *
 * Мемоизация живёт в замыкании фабрики: цикл создаёт оценщик один раз на
 * прогон (`promptTokenRatioResolved`/`promptTokenRatio` были ровно этим), а
 * фаза зовёт его на каждом шаге. `messages`/`systemPrompt`/`tools` берутся
 * ссылками цикла — массив истории стабилен (меняется на месте).
 */
export function createPromptTokenEstimator(input: {
  messages: LLMMessage[];
  systemPrompt?: string | undefined;
  tools?: ReadonlyArray<ToolForLLM> | undefined;
  loadTokenRatio?: TaskExtra['loadTokenRatio'];
  modelName: () => string | undefined;
}): () => Promise<number> {
  /**
   * ADR-071: калиброванный chars-per-token модели прогона — один раз на
   * прогон. Нет калибровки/ошибка загрузчика → `undefined` (дефолт 4,
   * fail-open).
   */
  let promptTokenRatio: number | undefined;
  let promptTokenRatioResolved = false;
  const resolvePromptTokenRatio = async (): Promise<number | undefined> => {
    if (promptTokenRatioResolved) return promptTokenRatio;
    promptTokenRatioResolved = true;
    try {
      const loaded = await input.loadTokenRatio?.(input.modelName());
      if (typeof loaded === 'number' && Number.isFinite(loaded) && loaded > 0) {
        promptTokenRatio = loaded;
      }
    } catch {
      // fail-open: оценка по дефолту 4
    }
    return promptTokenRatio;
  };

  /** Best-effort оценка промпта саб-агента в токенах (`0` — данных нет). */
  return async (): Promise<number> => {
    const chars = estimatePromptChars(input.messages, input.systemPrompt || undefined, input.tools);
    return chars > 0 ? estimateTokens(chars, await resolvePromptTokenRatio()) : 0;
  };
}

/**
 * ADR-118 §5 (addendum «живость хода»): heartbeat хода **ребёнка**.
 *
 * Открытая вкладка саб-агента живёт по тем же правилам, что и основной чат:
 * точка мигает, только пока события хода не старше порога тишины. Долгий
 * инструмент или молчащий вызов модели ребёнка — такая же легальная пауза (до
 * 10 минут), поэтому в канал **ребёнка** (тот же, куда идут его
 * `turn.started`/`step.started`) раз в `TURN_HEARTBEAT_INTERVAL_MS` уходит
 * `turnheartbeat` — и только когда по существу событий нет
 * (`EventBus.lastPublishAt`).
 *
 * Живёт ровно один прогон: гасится в `finally` цикла на любом терминальном
 * пути. `null` — дочерней сессии/шины нет (чистый `none`-контекст).
 */
export function startChildHeartbeat(
  publishChildEvent: PublishEvent,
  extra: TaskExtra,
  childSessionId: string | undefined,
): TurnHeartbeatHandle | null {
  return childSessionId && extra.eventBus
    ? startTurnHeartbeat({
      publish: () => {
        publishChildEvent('turnheartbeat', {
          stream_id: extra.streamId,
          session_id: childSessionId,
          turn_id: childSessionId,
        });
      },
      isQuiet: () => {
        const last = extra.eventBus!.lastPublishAt(childSessionId);
        return last === undefined || Date.now() - last >= TURN_HEARTBEAT_INTERVAL_MS;
      },
    })
    : null;
}

/**
 * Подготовить ход саб-агента: идентичность шага, инъекции, сжатие контекста,
 * предохранитель бюджета, доставка медиа и сборка запроса к провайдеру.
 *
 * Порядок и условия — прежние (перенесены из тела `while` дословно):
 * шаг-лимит имеет приоритет и над сжатием, и над предохранителем бюджета;
 * инъекции применяются до сборки запроса; медиа доставляются после инъекций и
 * сжатия (вплетённое сообщение и пересобранный контекст несут медиа в том же
 * шаге). Остановка возвращается результатом — `break` цикла делает вызывающий.
 */
export async function prepareTurn(input: PrepareTurnInput): Promise<PrepareTurnResult> {
  const {
    st, messages, iteration, effectiveMaxSteps, subagentMaxInputTokens,
    childSessionId, subagentType, description, provider, modelName, workingDir,
    cancelToken, extra, isAborted, applyChildSteerInjections, estimatePromptTokens,
    persistChildAssistantMessage, writeStopRecord, publishChildEvent, publish,
  } = input;
  let stepLimitStepDone = input.stepLimitStepDone;

  if (isAborted()) return { kind: 'stop', reason: 'aborted' };

  // Лимит исчерпан — этот шаг финальный: инструменты остаются в запросе
  // (кэшированный префикс провайдера), но вызов запрещён `toolChoice`.
  st.stepLimitStep = Number.isFinite(effectiveMaxSteps) && iteration + 1 >= effectiveMaxSteps;
  if (st.stepLimitStep) stepLimitStepDone = true;
  // ADR-118 §4: id сообщения шага. Assistant-сообщение шага создаётся
  // уже во время стрима (`step.finished` несёт его `messageId`), поэтому
  // id выдаётся ЗДЕСЬ, до LLM-вызова, и переиспользуется при записи
  // сообщения в историю ребёнка.
  st.stepMessageId = generateId();
  /**
   * ADR-118 §1: результаты вызовов **этого** шага — аккумулятор итерации
   * (создаётся свежим на каждом шаге рядом со `st.stepMessageId`).
   * `commitSubagentToolCall` кладёт запись и в сводку прогона
   * (`st.allSubagentToolCalls` — `task`-результат), и сюда; после батча они
   * точечно пишутся в сообщение шага
   * (`persistChildStepToolResults`).
   */
  st.stepToolResults = [];
  // ADR-118 §1/§4: шаг ребёнка начался — его UI создаёт assistant-сообщение
  // шага (`status: 'streaming'`) и держит индикатор до `step.finished`.
  publishStepStarted(
    publishChildEvent,
    { turnId: childSessionId ?? '', stepIndex: iteration, messageId: st.stepMessageId },
  );
  // ADR-104: инъекции в дочернюю сессию применяются на границе шага —
  // ДО формирования запроса к LLM, поэтому сообщение попадает в текущую
  // итерацию. Результаты инструментов предыдущей итерации уже в
  // `messages`, поэтому пары `toolUse`/`toolResult` не рвутся.
  await applyChildSteerInjections();

  // ─── ADR-119: авто-компактификация дочерней сессии (граница шага) ──
  // Длинный прогон ребёнка без сжатия упирается в окно модели (или в
  // предохранитель `agents.subagentMaxInputTokens`, который завершает
  // прогон детерминированным отчётом). Сжатие подставляет в запрос
  // пересобранный контекст (`[CONTEXT CHECKPOINT]` + живой хвост);
  // предохранитель бюджета ниже работает уже по сокращённому `messages`.
  //
  // Шаг-лимит имеет приоритет: финальный шаг-отчёт opencode не сжимаем.
  // Сжатие — не шаг: `iteration`/`toolIteration` не растут.
  if (!st.stepLimitStep && st.childCompactions < MAX_SUBAGENT_MID_TURN_COMPRESSIONS) {
    const rebuilt = await tryCompactChildSession({
      extra,
      childSessionId,
      subagentType,
      provider,
      cancelToken,
      attempts: st.childCompactions,
      isAborted,
    });
    if (rebuilt) {
      messages.length = 0;
      messages.push(...rebuilt);
      st.childCompactions += 1;
      info(
        'CONTEXT',
        `Subagent compression applied: ${rebuilt.length} messages in request, `
          + `session ${childSessionId ?? '-'}`,
      );
      // Отмена во время сжатия — прогон закрывается как отменённый
      // (обычный break-путь цикла).
      if (isAborted()) return { kind: 'stop', reason: 'aborted' };
    }
  }

  // ─── Предохранитель бюджета контекста (agents.subagentMaxInputTokens) ──
  // Шаг-лимит имеет приоритет: финальный шаг-отчёт механики opencode не
  // считается превышением бюджета (иначе отчёт вообще не был бы получен).
  if (!st.stepLimitStep && subagentMaxInputTokens > 0) {
    const estimatedTokens = await estimatePromptTokens();
    // Оценка недоступна/пуста — не блокируем (fail-open).
    if (estimatedTokens > 0 && estimatedTokens > subagentMaxInputTokens) {
      const unfinished = await collectUnfinishedTasks(
        extra.sessionManager, childSessionId, description,
      );
      // Детерминированный отчёт (без LLM): выполняем шаги и незавершённые
      // задачи, без пересказа результатов инструментов.
      st.finalContent = sm('task.context_budget', {
        tokens: String(estimatedTokens),
        steps: String(iteration),
        tasks: unfinished,
      });
      // Отчёт — обычный assistant-ответ дочерней сессии (статус `completed`:
      // работа частично сделана), с метаданными срабатывания.
      await persistChildAssistantMessage(st.finalContent, {
        context_budget_exceeded: true,
        context_budget_tokens: estimatedTokens,
        steps: iteration,
      }, st.stepMessageId);
      // ADR-150: durable-запись причины остановки (`context_budget`) —
      // предохранитель сработал, прогон завершён без LLM. Запись идёт
      // после отчёта: лента читается сверху вниз.
      await writeStopRecord({
        reason: 'context_budget',
        tokens: estimatedTokens,
        steps: iteration,
      });
      // Родителю/UI — сигнал срабатывания предохранителя.
      publish?.('subagent.context_budget', {
        child_session_id: childSessionId,
        tokens: estimatedTokens,
        steps: iteration,
      });
      return { kind: 'stop', reason: 'context_budget', tokens: estimatedTokens };
    }
  }

  // ─── ADR-115: единственный шов доставки медиа (перед вызовом LLM) ──
  // Цикл ребёнка собирает запрос сам, но правила доставки (модальности
  // модели, aux-модели семейств, сжатие, материализация отброшенного)
  // живут в одном месте — их даёт шов оркестратора. Подготовка идёт после
  // инъекций steering и сжатия — значит и вплетённое сообщение, и
  // пересобранный контекст несут медиа в том же шаге. Идемпотентно:
  // уже подготовленные сообщения (`attachments` без `mediaRefs`) повторно
  // не читаются, префикс запроса остаётся стабильным.
  if (extra.prepareRequestMedia) {
    const prepared = await extra.prepareRequestMedia(messages, {
      providerName: provider.name ?? '',
      modelId: provider.model ?? modelName ?? '',
      language: extra.language ?? 'ru',
      workingDir,
    });
    if (prepared !== messages) {
      messages.length = 0;
      messages.push(...prepared);
    }
  }

  // Инструкция «только текст» — assistant-сообщением в запрос, не в историю.
  const requestMessages = st.stepLimitStep
    ? [
      ...messages,
      maxStepsAssistantMessage(
        buildMaxStepsPrompt(
          extra.contextConfig,
          extra.parentSessionSettings?.language ?? 'ru',
          effectiveMaxSteps,
        ),
      ),
    ]
    : messages;

  return { kind: 'ready', requestMessages, stepLimitStepDone };
}
