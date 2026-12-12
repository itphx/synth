/**
 * Фаза «финализация хода» цикла саб-агента (ADR-095, шаг K2e).
 *
 * Здесь живёт всё, чем прогон ребёнка **завершается**: durable-запись причины
 * остановки (ADR-150), отчёты исходов в `<task_result>` (отмена пользователем,
 * ошибка провайдера, серия обрезанных ответов, пустой финал, hard-остановка
 * doom-loop, лимит шагов и обычный успешный финал с QA-эскалацией ADR-034),
 * финализация дочерней сессии (расход, статус хода, снятие очереди инъекций
 * ADR-104) и публикация финальных событий при жёстком сбое.
 *
 * Инварианты, которые держит фаза:
 *
 * - **ADR-155.** Служебная durable-запись (`writeSubagentStopRecord`) пишется
 *   только там, где пары `tool_calls` → `tool` уже закрыты: батч тулов
 *   (`phases/execute-tools.ts`) пишет парный результат на каждый вызов, а
 *   провал до батча `assistant(toolCalls)` в историю не попал. Жёсткий сбой
 *   (`finalizeCrashedTurn`) записи **не** делает и парность не «чинит задним
 *   числом» — открытые вызовы закрывает шов `turn-repair`
 *   (`repairOpenCallsBeforeTurn`) при следующем прогоне ребёнка: сигнал
 *   остановки важнее, а томбстон вместо доигранного подтверждения — нет.
 * - **ADR-149.** Результат ребёнка возвращается **вызывающему** — значением
 *   `ToolResult` родителя; в историю родителя напрямую ничего не пишется (все
 *   записи фазы адресованы дочерней сессии).
 * - **«лимит с отчётом ≠ ошибка».** Прогон, остановленный по лимиту шагов,
 *   завершается статусом `completed` и маркерами `step_limit_reached` /
 *   `report_missing` — провалом (`isError`) считаются только реальные отказы:
 *   ошибка провайдера, исчерпанная серия обрезок, пустой финал, doom-loop.
 *
 * Ресурсы прогона (запись сообщений ребёнку, его финализация, снятие инъекций,
 * публикаторы) приходят значением в `FinalizeEnv` — замыканий на тело цикла у
 * фазы нет; изменяемые величины шага (`iteration`, флаги исхода) — явными
 * полями входов. Логика перенесена дословно: тела, порядок шагов и порядок
 * публикации событий не менялись — изменился только способ доступа к ресурсам
 * и добавленный `export`.
 */
import { nowISO, generateId, makeTextPart, MessageRole } from '@itphx/synth-shared';
import type {
  LlmFinishReason, Message, ReasoningBlock, TokenUsage, ToolResult, TurnStatus,
} from '@itphx/synth-shared';
import type { LLMMessage } from '../../../../providers/base.js';
import { isLlmErrorRecoverable, doomLoopStopText, retryAfterMsFromError } from '../../../llm-error.js';
import { appendStopRecord } from '../../../stop-record.js';
import type { StopRecordInput } from '../../../stop-reason.js';
import { t as sm, i18n as i18nMeta } from '../../../system-messages.js';
import { warning } from '../../../../logger.js';
import { MAX_OUTPUT_LIMIT_CONTINUATIONS } from '../../../output-limit-notice.js';
import { SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS } from '../retry-policy.js';
import { renderTodosSection } from '../../todo.js';
import type { AssistantMessageStatus } from '../../../orchestrator/persistence.js';
import type { PublishEvent } from '../../../orchestrator/turn-events.js';
import { readChildTodos, resetChildRecoveryBudget, todoMetadata } from './context.js';
import type { SubagentCycleState } from '../cycle-state.js';
import type { ContextMode, TaskExtra } from '../types.js';

/** Дозапись сообщения в историю дочерней сессии (`child-session.ts`). */
type AddChildMessage = (message: Message) => Promise<unknown>;

/** Метаданные assistant-сообщения ребёнка (`child-session.ts`). */
type BuildChildAssistantMetadata = (
  status: AssistantMessageStatus,
  extra: Record<string, unknown>,
  usage?: TokenUsage,
) => Record<string, unknown>;

/** Сохранить финальный ответ/диагностику шага в историю дочерней сессии. */
type PersistChildAssistantMessage = (
  content: string,
  extraMeta?: Record<string, unknown>,
  messageId?: string,
  status?: AssistantMessageStatus,
  usage?: TokenUsage,
  stepIndex?: number,
  stepReasoning?: string,
) => Promise<void>;

/**
 * Ресурсы прогона для фазы финализации — собираются в цикле **один раз**.
 *
 * Всё, что здесь лежит, живёт столько же, сколько прогон, и не меняется между
 * ответами исходов; изменяемые величины шага (`iteration`, флаги) приходят
 * полями конкретного входа. Модель прогона (`subagentModel`) читается лениво:
 * её пишет фаза вызова провайдера на каждом чанке.
 */
export interface FinalizeEnv {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  extra: TaskExtra;
  /** Дочерняя сессия: история, события, расход. */
  childSessionId?: string | undefined;
  /** Роль саб-агента (метаданные, записи). */
  subagentType: string;
  /** Описание задачи (в `<summary>` результата). */
  description: string;
  /** Режим контекста прогона (метаданные результата). */
  contextMode: ContextMode;
  /** Момент старта прогона (`duration_ms` сообщений). */
  subagentStartedAt: number;
  /** Предел повторов прогона (метаданные ошибки провайдера). */
  retryMaxAttempts: number;
  /** Модель прогона — лениво: фаза вызова провайдера её пишет. */
  subagentModel: () => string | undefined;
  /** Накопить usage (aux-вызовы QA/эскалации — ADR-102). */
  accumulateUsage: (usage: TokenUsage | undefined) => void;
  addChildMessage: AddChildMessage;
  commitChildUsage: () => Promise<void>;
  finalizeChildSession: (status?: TurnStatus) => Promise<void>;
  dropChildSteerInjections: (reason?: 'turn_ended' | 'aborted') => Promise<void>;
  buildChildAssistantMetadata: BuildChildAssistantMetadata;
  /** Запись сообщения-отчёта/диагностики в историю ребёнка. */
  persistChildAssistantMessage: PersistChildAssistantMessage;
  writeStopRecord: (input: StopRecordInput) => Promise<void>;
}

/** Вход durable-записи причины остановки (ADR-150). */
export interface SubagentStopRecordRequest {
  extra: TaskExtra;
  subagentType: string;
  /** Имя провайдера прогона — дефолт поля `provider` записи. */
  providerName?: string | undefined;
  /** Модель прогона — дефолт поля `model` записи. */
  model?: string | undefined;
  /**
   * Ключ идемпотентности: повторный терминальный статус того же прогона
   * второй записи не добавляет.
   */
  dedupeKey: string;
  /** Дочерняя сессия: нет сессии — записи нет (писать некуда). */
  childSessionId?: string | undefined;
  input: StopRecordInput;
}

/** Вход финализации по отмене («Стоп» в родительской сессии). */
export interface FinalizeAbortedInput {
  iteration: number;
  /** Частичный текст оборванной итерации (`''` — текста не было). */
  partialContent: string;
  /** Частичные размышления оборванной итерации. */
  partialReasoning: string;
  /** ADR-102: usage оборванной итерации (если финальный чанк успел прийти). */
  partialUsage?: TokenUsage | undefined;
  /** Начало вызова LLM оборванной итерации (`step_duration_ms`). */
  iterationStartedAt?: number | undefined;
}

/** Вход отчёта о провале провайдера (после исчерпания ретраев). */
export interface FinalizeProviderErrorInput {
  iteration: number;
  /** Последняя ошибка retry-цикла: сама ошибка, её тип и номер попытки. */
  llmFailure: { error: unknown; errorType: string; attempts: number };
}

/** Вход отчёта об исчерпанной серии обрезанных ответов (ADR-041). */
export interface FinalizeOutputLimitInput {
  iteration: number;
  stepFinishReason: LlmFinishReason | undefined;
  /** `step_duration_ms` шага (замыкание цикла: момент последнего вызова). */
  stepDurationMeta: () => Record<string, unknown>;
  /** Срезанный хвост серии уже сохранён своим сообщением (отчёт есть). */
  partialSaved: boolean;
  /** Собранный текст всех попыток серии (`<partial_output>`). */
  outputLimitPrefix: string;
  /** «Reasoning-only» обрезка: видимого текста не было вовсе. */
  reasoningOnly: boolean;
  /** Расход размышлений последней попытки (диагностика). */
  stepReasoningTokens: number;
  /** Размышления шага — в сообщение диагностики, когда своего не было. */
  reasoning: string;
}

/** Вход отчёта о пустом финальном ответе (ADR-041 × ADR-150). */
export interface FinalizeEmptyResponseInput {
  iteration: number;
  stepFinishReason: LlmFinishReason | undefined;
  /** `step_duration_ms` шага (замыкание цикла). */
  stepDurationMeta: () => Record<string, unknown>;
  /** Ответ срезан лимитом вывода (`max_tokens`/`length`) — иная диагностика. */
  truncated: boolean;
  /** Параметры текста причины (`limit`/`reasoning`). */
  limitParams: { limit: string; reasoning: string };
  /** Ключ i18n причины (`task.output_limit` | `task.empty_response`). */
  emptyI18nKey: 'task.output_limit' | 'task.empty_response';
  /** Размышления шага — в сообщение диагностики. */
  reasoning: string;
}

/** Вход hard-остановки по doom-loop (ADR-041). */
export interface FinalizeDoomStopInput {
  iteration: number;
  /** Сработавший предохранитель: инструмент и счётчик повторов. */
  doomHardStop: { tool: string; count: number };
}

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
 * Вход жёсткого сбоя прогона (внештатное исключение).
 *
 * Своего `FinalizeEnv` у этого пути нет: сбой может случиться до того, как
 * ресурсы фазы собраны (они живут в `try`), а нужны здесь только сессия,
 * роль, публикатор и снятие маркера.
 */
export interface FinalizeCrashedInput {
  extra: TaskExtra;
  /** Дочерняя сессия: маркер активности и события её канала. */
  childSessionId?: string | undefined;
  /** Роль саб-агента (текст ошибки). */
  subagentType: string;
  /** Исключение, вылетевшее из тела цикла. */
  error: unknown;
  /** `streamId` прогона — снимаем только свой маркер активности. */
  runStreamId: () => string;
  /** Публикатор в канал ребёнка (`turn.finished`). */
  publishChildEvent: PublishEvent;
}

/**
 * Durable-запись причины остановки прогона саб-агента (ADR-150).
 *
 * Запись живёт в истории **дочерней** сессии — там, где остановка и случилась:
 * без неё факт остановки виден только в tool_result родителя и пропадает после
 * reload. Формат записи — общий нормализатор (`engine/stop-reason.ts`), писатель
 * — общий (`engine/stop-record.ts`).
 *
 * Нет дочерней сессии (чистый `none`-контекст) — записи нет: писать некуда.
 * Ошибка записи **не ломает прогон** (остановка уже состоялась — её фиксация
 * best-effort).
 */
export async function writeSubagentStopRecord(request: SubagentStopRecordRequest): Promise<void> {
  const { extra, subagentType, providerName, model, dedupeKey, childSessionId, input } = request;
  const sessionManager = extra.sessionManager;
  if (!childSessionId || !sessionManager) return;
  try {
    await appendStopRecord({
      sessionManager,
      ...(extra.eventBus ? { eventBus: extra.eventBus } : {}),
      sessionId: childSessionId,
      input: {
        ...input,
        provider: input.provider ?? providerName,
        model: input.model ?? model,
        agentRole: input.agentRole ?? subagentType,
        // Ход ребёнка = id дочерней сессии (так же, как в `turn.started`/
        // `step.started` ребёнка).
        turnId: childSessionId,
        streamId: extra.streamId,
      },
      dedupeKey,
    });
  } catch (err) {
    warning(
      'SUBAGENT',
      `Не удалось записать причину остановки: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Завершение по отмене (Стоп в родительской сессии): сохранить частичный
 * текст (если есть), поставить маркер прерывания в историю дочерней сессии,
 * финализировать её (без статуса completed) и вернуть родителю tool_result с
 * маркером остановки, частичным ответом и списком шагов.
 */
export async function finalizeAbortedTurn(
  env: FinalizeEnv,
  input: FinalizeAbortedInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode, subagentStartedAt } = env;
  const {
    accumulateUsage, addChildMessage, commitChildUsage, finalizeChildSession,
    dropChildSteerInjections, buildChildAssistantMetadata, writeStopRecord,
  } = env;
  const subagentModel = env.subagentModel();
  const { iteration, partialContent, partialReasoning, partialUsage, iterationStartedAt } = input;

  // 1. Частичный стрим оборванной итерации — в историю дочерней сессии
  if (partialContent || partialUsage) {
    if (partialUsage && !st.iterationUsageCommitted) {
      accumulateUsage(partialUsage);
      st.iterationUsageCommitted = true;
    }
    await addChildMessage({
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(partialContent)],
      content: partialContent,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      agentRole: subagentType,
      model: subagentModel,
      // ADR-102: расход своего шага; сумма по сообщениям прогона =
      // счётчики ребёнка (`commitChildUsage`).
      ...(partialUsage ? { usage: partialUsage } : {}),
      ...(partialReasoning ? { reasoning: partialReasoning } : {}),
      metadata: buildChildAssistantMetadata('cancelled', {
        stream_id: extra.streamId,
        duration_ms: Date.now() - subagentStartedAt,
        ...(iterationStartedAt !== undefined
          ? { step_duration_ms: Math.max(0, Date.now() - iterationStartedAt) }
          : {}),
        partial: true,
        interrupted: true,
      }, partialUsage),
    });
  }

  // 2. ADR-150: durable-запись причины остановки (`stopped_by_user`) —
  // вместо прежнего INFO-сообщения «Task stopped by the user»: причина
  // остаётся в истории ребёнка после reload и доходит до модели в виде
  // машиночитаемого конверта. Запись идёт **после** частичного ответа
  // (ADR-150 §«Остаточные технические вопросы»): лента и контекст
  // читаются сверху вниз — сначала «что успело», потом «почему оборвалось».
  // Ключ дедупликации — прогон: повторный вызов `finishAborted` второй
  // записи не добавляет.
  await writeStopRecord({ reason: 'stopped_by_user' });

  // 3. Финализация дочерней сессии
  // ADR-104: очередь инъекций ребёнка снимается и на отмене («Стоп») —
  // остаток не должен «протечь» в следующий ход ребёнка.
  await dropChildSteerInjections('aborted');
  await commitChildUsage();
  // Ход ребёнка прерван «Стопом» — терминальный статус `cancelled`.
  await finalizeChildSession('cancelled');

  // 4. tool_result родителю: маркер отмены + частичный текст + шаги + id сессии
  const stepsCompleted = st.allSubagentToolCalls.length > 0
    ? st.allSubagentToolCalls.map((t) => t.name).join(', ')
    : 'none';
  // ADR-039: актуальный список задач ребёнка — тоже часть результата
  // (частичный вывод при отмене): заголовок + капнутый рендер.
  const childTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const todosSection = renderTodosSection(childTodos);
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      '<status>stopped_by_user</status>',
      ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
      ...(partialContent ? [`<partial_output>\n${partialContent}\n</partial_output>`] : []),
      `<steps_completed>${stepsCompleted}</steps_completed>`,
      ...(todosSection ? [todosSection] : []),
      sm('task.stopped_before_completion'),
      '</task_result>',
    ].join('\n'),
    metadata: {
      subagent_type: subagentType,
      description: description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      stopped_by: 'user',
      interrupted: true,
      // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения).
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      tool_calls: st.allSubagentToolCalls.length > 0 ? st.allSubagentToolCalls : undefined,
      partial_output: partialContent || undefined,
      ...todoMetadata(childTodos),
    },
  };
}

/**
 * Ошибка провайдера внутри саб-агента (после retry-цикла): фиксируем в истории
 * дочерней сессии, финализируем её и возвращаем родителю tool_result с описанием
 * ошибки, счётчиком попыток и child_session_id.
 */
export async function finalizeProviderErrorTurn(
  env: FinalizeEnv,
  input: FinalizeProviderErrorInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode, retryMaxAttempts } = env;
  const { commitChildUsage, finalizeChildSession, dropChildSteerInjections, writeStopRecord } = env;
  const subagentModel = env.subagentModel();
  const { iteration, llmFailure } = input;

  // Ошибка провайдера внутри саб-агента (после retry-цикла): фиксируем
  // в истории дочерней сессии, финализируем её и возвращаем родителю
  // tool_result с описанием ошибки, счётчиком попыток и child_session_id.
  const attempts = llmFailure.attempts;
  const errParams = { type: subagentType, error: String(llmFailure.error) };
  const errKey = attempts > 1
    ? 'task.subagent_exec_error_after_retries' as const
    : 'task.subagent_exec_error' as const;
  const errText = attempts > 1
    ? sm(errKey, { ...errParams, attempts: String(attempts) })
    : sm(errKey, errParams);
  // Повторяемость причины — считается **один раз**: значение уходит и в
  // durable-запись остановки (ADR-150), и в metadata результата вызова
  // `task` (`retryable`). Карточка саб-агента в родителе решает по нему,
  // показывать ли «Продолжить»: тип ошибки (`unknown` — восстановимый)
  // сам по себе не отвечает на вопрос «повторять ли» (решение — по тексту
  // ошибки + типу, `isLlmErrorRecoverable`), а UI не должен повторять
  // эту классификацию у себя.
  const retryable = isLlmErrorRecoverable(
    llmFailure.error,
    String(llmFailure.error),
    llmFailure.errorType,
  );
  // `Retry-After` провайдера (429) — аддитивное поле результата: авто-
  // возобновление после исчерпания ретраев (`task/auto-resume.ts`) считает
  // паузу по той же политике (`retryDelayMs`), что и retry-цикл выше, и
  // не может восстановить значение из одного текста ошибки.
  const retryAfterMs = retryAfterMsFromError(llmFailure.error);
  // ADR-150: durable-запись причины остановки (`provider_error`) —
  // вместо прежнего сообщения `role: 'error'`: причина остановки после
  // reload остаётся в истории ребёнка и доходит до модели в виде
  // машиночитаемого конверта (`engine/stop-reason.ts`). Запись идёт
  // **до** финализации сессии — в ленте она встаёт сразу после упавшего
  // шага. Ошибка записи прогон не роняет (best-effort).
  await writeStopRecord({
    reason: 'provider_error',
    errorType: llmFailure.errorType,
    retryable,
    attempts,
    maxRetries: retryMaxAttempts,
    error: String(llmFailure.error),
  });
  // ADR-104: ошибка провайдера — тоже терминальный путь прогона: очередь
  // инъекций ребёнка снимается, остаток не «протекает» в следующий ход.
  await dropChildSteerInjections('turn_ended');
  await commitChildUsage();
  // Ошибка провайдера — терминальный статус хода ребёнка `error`.
  await finalizeChildSession('error');
  // ADR-030: `agent_failed` — неблокирующий эмит терминальной ошибки
  // саб-агента после исчерпания ретраев.
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: errText,
      retries: attempts,
    });
  }
  // ADR-039: список задач ребёнка на момент сбоя — часть результата.
  const failureTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const failureTodosSection = renderTodosSection(failureTodos);
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      '<status>error</status>',
      ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
      `<attempts>${attempts}</attempts>`,
      ...(failureTodosSection ? [failureTodosSection] : []),
      errText,
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      subagent_type: subagentType,
      description: description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      error: true,
      attempts,
      max_retries: retryMaxAttempts,
      error_type: llmFailure.errorType,
      // Та же величина, что ушла в durable-запись остановки: разрешает ли
      // ядро повтор этого сбоя. Поле **аддитивное** — старые записи его
      // не имеют, клиент тогда падает на таблицу `RECOVERABLE_ERROR_TYPES`
      // (`packages/ui/src/lib/streamErrors.ts`).
      retryable,
      // Пауза провайдера (`Retry-After`), если он её назвал — аддитивно.
      ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
      // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения).
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      tool_calls: st.allSubagentToolCalls.length > 0 ? st.allSubagentToolCalls : undefined,
      ...todoMetadata(failureTodos),
    },
  };
}

/**
 * Продолжения обрезанного ответа исчерпаны (или продолжать заведомо
 * бессмысленно — «reasoning-only»): прогон **провален** исходом `output_limit`
 * (третий обрезок, выданный за готовый ответ, скрывал бы, что работа не
 * дописана).
 */
export async function finalizeOutputLimitTurn(
  env: FinalizeEnv,
  input: FinalizeOutputLimitInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode } = env;
  const {
    persistChildAssistantMessage, commitChildUsage, finalizeChildSession,
    dropChildSteerInjections, writeStopRecord,
  } = env;
  const subagentModel = env.subagentModel();
  const {
    iteration, stepFinishReason, stepDurationMeta, partialSaved, outputLimitPrefix,
    reasoningOnly, stepReasoningTokens, reasoning,
  } = input;

  // Продолжения исчерпаны (или продолжать заведомо бессмысленно —
  // «reasoning-only») — прогон **провален** исходом `output_limit`
  // (третий обрезок, выданный за готовый ответ, скрывал бы, что работа
  // не дописана). Текст причины нейтрален к типу сессии и локализован в
  // UI: `session.output_limit_exhausted` — серия исчерпана,
  // `session.output_limit_reasoning` — бюджет ушёл на размышления;
  // цифры расхода — в метаданных и в самой инструкции продолжения выше.
  const limitKey = reasoningOnly
    ? 'session.output_limit_reasoning' as const
    : 'session.output_limit_exhausted' as const;
  const limitParams = reasoningOnly ? { tokens: String(stepReasoningTokens) } : undefined;
  st.finalContent = sm(limitKey, limitParams);
  // Диагностика — отдельной записью: срезанный хвост последней попытки
  // (если он есть) уже сохранён выше своим сообщением, а `usage` и
  // размышления принадлежат ему — здесь они дали бы дубль в счётчиках
  // сессии и в ленте.
  await persistChildAssistantMessage(st.finalContent, {
    ...stepDurationMeta(),
    output_limit: true,
    output_limit_attempts: st.outputLimitStreak,
    attempts: st.outputLimitStreak,
    max_attempts: MAX_OUTPUT_LIMIT_CONTINUATIONS,
    ...(reasoningOnly
      ? { reasoning_only: true, reasoning_tokens: stepReasoningTokens }
      : {}),
    ...(stepFinishReason ? { finish_reason: stepFinishReason } : {}),
    // Видимого текста не было вовсе — отчёта нет (тот же маркер, что у
    // пустого финала: машиночитаемо для аналитики/UI).
    ...(partialSaved ? {} : { report_missing: true }),
    i18n: i18nMeta(limitKey, limitParams),
  }, partialSaved ? undefined : st.stepMessageId, 'error',
  partialSaved ? undefined : st.stepUsage,
  iteration,
  partialSaved ? undefined : reasoning);

  // ADR-150: durable-запись причины остановки (`output_limit`) — серия
  // обрезанных ответов не должна выглядеть успехом после reload.
  // «Reasoning-only» помечается аддитивно (`metadata.reasoning_only`).
  await writeStopRecord({
    reason: 'output_limit',
    ...(stepFinishReason ? { finishReason: stepFinishReason } : {}),
    attempts: st.outputLimitStreak,
    maxRetries: MAX_OUTPUT_LIMIT_CONTINUATIONS,
    ...(reasoningOnly
      ? { reasoningOnly: true, reasoningTokens: stepReasoningTokens }
      : {}),
  });

  // Терминальный путь провала — как у ошибки провайдера и пустого
  // финала: очередь инъекций снимается, расход фиксируется, ход ребёнка
  // закрывается статусом `error`, родитель получает `<status>error</status>`.
  await dropChildSteerInjections('turn_ended');
  await commitChildUsage();
  await finalizeChildSession('error');
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: st.finalContent,
      retries: st.outputLimitStreak,
    });
  }
  const limitTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const limitTodosSection = renderTodosSection(limitTodos);
  // Собранный текст серии — все фрагменты, включая последний (он уже
  // добавлен в `outputLimitPrefix` выше).
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      '<status>error</status>',
      ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
      `<attempts>${st.outputLimitStreak}</attempts>`,
      ...(limitTodosSection ? [limitTodosSection] : []),
      // Собранный текст всех попыток — родитель видит, что успело
      // написать (в истории ребёнка фрагменты лежат своими сообщениями).
      ...(partialSaved ? [`<partial_output>\n${outputLimitPrefix}\n</partial_output>`] : []),
      st.finalContent,
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      subagent_type: subagentType,
      description: description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      error: true,
      output_limit: true,
      output_limit_attempts: st.outputLimitStreak,
      attempts: st.outputLimitStreak,
      max_attempts: MAX_OUTPUT_LIMIT_CONTINUATIONS,
      // Видимого текста в последней попытке не было — отчёта нет (тот
      // же маркер, что у пустого финала/лимита шагов).
      ...(partialSaved ? {} : { report_missing: true }),
      ...(reasoningOnly
        ? { reasoning_only: true, reasoning_tokens: stepReasoningTokens }
        : {}),
      ...(stepFinishReason ? { finish_reason: stepFinishReason } : {}),
      ...(st.stepUsage ? { usage: st.stepUsage } : {}),
      final_content: st.finalContent,
      i18n: i18nMeta(limitKey, limitParams),
      // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения).
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      ...todoMetadata(limitTodos),
    },
  };
}

/**
 * Попытки пустого финального ответа исчерпаны — прогон **провален** (а не
 * «успешен с плейсхолдером», ADR-041 × ADR-150).
 */
export async function finalizeEmptyResponseTurn(
  env: FinalizeEnv,
  input: FinalizeEmptyResponseInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode } = env;
  const {
    persistChildAssistantMessage, commitChildUsage, finalizeChildSession,
    dropChildSteerInjections, writeStopRecord,
  } = env;
  const subagentModel = env.subagentModel();
  const { iteration, stepFinishReason, stepDurationMeta, truncated, limitParams, emptyI18nKey, reasoning } = input;

  // Попытки исчерпаны — прогон **провален** (а не «успешен с плейсхолдером»).
  await persistChildAssistantMessage(st.finalContent, {
    ...stepDurationMeta(),
    empty_response: true,
    ...(stepFinishReason ? { finish_reason: stepFinishReason } : {}),
    ...(st.stepUsage ? { usage: st.stepUsage } : {}),
    attempts: st.emptyResponseAttempts,
    max_attempts: SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS,
    // `report_missing` — «текстового отчёта нет»: тот же маркер, что у
    // пустого отчёта шага-лимита (машиночитаемо для аналитики/UI).
    report_missing: true,
    i18n: i18nMeta(emptyI18nKey, truncated ? limitParams : {}),
  }, st.stepMessageId, 'error', st.stepUsage, iteration, reasoning);

  // ADR-150: durable-запись причины остановки (`empty`) — пустой финал
  // не должен выглядеть успехом после reload. Запись идёт после
  // ответа: лента читается сверху вниз.
  await writeStopRecord({
    reason: 'empty',
    ...(stepFinishReason ? { finishReason: stepFinishReason } : {}),
    attempts: st.emptyResponseAttempts,
    maxRetries: SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS,
  });

  // Терминальный путь провала — как у ошибки провайдера: снимаем
  // очередь инъекций, фиксируем расход, закрываем ход ребёнка
  // статусом `error` и отдаём родителю `<status>error</status>`.
  await dropChildSteerInjections('turn_ended');
  await commitChildUsage();
  await finalizeChildSession('error');
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: st.finalContent,
      retries: st.emptyResponseAttempts,
    });
  }
  const emptyTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const emptyTodosSection = renderTodosSection(emptyTodos);
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      '<status>error</status>',
      ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
      `<attempts>${st.emptyResponseAttempts}</attempts>`,
      ...(emptyTodosSection ? [emptyTodosSection] : []),
      st.finalContent,
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      subagent_type: subagentType,
      description: description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      error: true,
      empty_response: true,
      report_missing: true,
      attempts: st.emptyResponseAttempts,
      max_attempts: SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS,
      ...(stepFinishReason ? { finish_reason: stepFinishReason } : {}),
      ...(st.stepUsage ? { usage: st.stepUsage } : {}),
      final_content: st.finalContent,
      i18n: i18nMeta(emptyI18nKey, truncated ? limitParams : {}),
      // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения).
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      ...todoMetadata(emptyTodos),
    },
  };
}

/**
 * Doom-loop в hard-режиме: прогон останавливается. Мягкий режим ограничился
 * парным `tool.doom_loop`-результатом (фаза батча) и продолжает цикл; жёсткий —
 * терминальный исход: парный tool-результат уже записан (контракт провайдера не
 * рвётся), а причина остановки — `internal` (она `resumable` в таблице причин:
 * человек/родитель продолжает «Продолжить»/resume). `metadata.doom_loop` —
 * диагностика.
 */
export async function finalizeDoomStopTurn(
  env: FinalizeEnv,
  input: FinalizeDoomStopInput,
): Promise<ToolResult> {
  const { st, extra, childSessionId, subagentType, description, contextMode } = env;
  const { commitChildUsage, finalizeChildSession, dropChildSteerInjections, writeStopRecord } = env;
  const subagentModel = env.subagentModel();
  const { iteration, doomHardStop } = input;

  const doomText = doomLoopStopText(doomHardStop.count);
  await writeStopRecord({ reason: 'internal', error: doomText, retryable: true, doomLoop: doomHardStop });
  await dropChildSteerInjections('turn_ended');
  await commitChildUsage();
  await finalizeChildSession('error');
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: doomText,
    });
  }
  const doomTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const doomTodosSection = renderTodosSection(doomTodos);
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      '<status>error</status>',
      ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
      ...(doomTodosSection ? [doomTodosSection] : []),
      doomText,
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      subagent_type: subagentType,
      description,
      context_mode: contextMode,
      steps: iteration,
      child_session_id: childSessionId,
      error: true,
      error_type: 'internal',
      // Причина остановки — та же, что у durable-записи (`writeStopRecord`).
      stop_reason: 'internal',
      // Повтор осмыслен (ребёнок продолжается resume-путём), но
      // автоматического ретрая нет: следующий прогон начинает счётчик
      // doom-loop заново — это отдельный ход.
      retryable: true,
      doom_loop: { ...doomHardStop },
      subagent_usage: st.subagentUsage,
      subagent_model: subagentModel,
      tool_calls: st.allSubagentToolCalls.length > 0 ? st.allSubagentToolCalls : undefined,
      ...todoMetadata(doomTodos),
    },
  };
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

/**
 * Жёсткий сбой вне штатных веток: дочерняя сессия не финализировалась, но
 * live-ход в UI нужно закрыть и маркер активности снять — иначе открытая
 * дочерняя сессия навсегда осталась бы «идёт» (ADR-118 §10).
 *
 * Записи причины остановки здесь **нет** намеренно (ADR-155): парность
 * `tool_calls` → `tool` могла не закрыться, а служебная запись пишется только
 * после закрытия открытых вызовов. Их закрывает шов `turn-repair`
 * (`repairOpenCallsBeforeTurn`) на входе следующего прогона ребёнка.
 */
export async function finalizeCrashedTurn(input: FinalizeCrashedInput): Promise<ToolResult> {
  const { extra, childSessionId, subagentType, error: err, runStreamId, publishChildEvent } = input;

  // Жёсткий сбой вне штатных веток: дочерняя сессия не финализировалась, но
  // live-ход в UI нужно закрыть и маркер активности снять — иначе открытая
  // дочерняя сессия навсегда осталась бы «идёт» (ADR-118 §10).
  publishChildEvent('turn.finished', { turnId: childSessionId ?? '', status: 'error' });
  if (childSessionId && extra.sessionManager) {
    try {
      // Снимаем только свой маркер (ADR-118 §10). Условие — внутри мутатора,
      // запись — только при реальном изменении; `touchUpdatedAt:false` —
      // маркер служебный (паритет с прежним `saveSession`).
      await extra.sessionManager.mutateMeta(childSessionId, (meta) => {
        if (meta.currentStream?.streamId !== runStreamId()) return false;
        meta.currentStream = undefined;
        return true;
      }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
    } catch {
      // маркер не снялся — терминальное событие уже опубликовано
    }
  }
  if (childSessionId && extra.eventBus) {
    extra.eventBus.publish(childSessionId, 'stream.ended', {
      session_id: childSessionId,
      stream_id: extra.streamId,
    });
  }
  // ADR-030: `agent_failed` — неблокирующий эмит жёсткого сбоя саб-агента.
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: String(err),
    });
  }
  // ADR-039: список задач ребёнка на момент жёсткого сбоя — часть результата
  // (ошибка не должна скрывать, что осталось недоделанным).
  const crashTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const crashTodosSection = renderTodosSection(crashTodos);
  return {
    content: `${sm('task.subagent_exec_error', { type: subagentType, error: String(err) })}${crashTodosSection ? `\n\n${crashTodosSection}` : ''}`,
    isError: true,
    metadata: { subagent_type: subagentType, ...todoMetadata(crashTodos) },
  };
}
