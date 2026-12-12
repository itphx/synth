/**
 * Терминальные исходы прогона саб-агента (ADR-095, шаг K3a).
 *
 * Здесь живут все **провальные/прерванные** завершения, кроме жёсткого сбоя:
 * отмена пользователем (`stopped_by_user`), ошибка провайдера после ретраев
 * (`provider_error`), исчерпание серии обрезок (`output_limit`), пустой финал
 * (`empty`) и hard-остановка doom-loop (`internal`).
 *
 * Общий контракт исходов терминальной группы (порядок обязателен — он часть
 * наблюдаемого поведения):
 *  1. отчёт/диагностика в историю дочерней сессии (своим сообщением);
 *  2. durable-запись причины остановки (ADR-150) — после отчёта: лента
 *     читается сверху вниз, «что успело» → «почему оборвалось»;
 *  3. снятие очереди инъекций ребёнка (ADR-104) → расход → статус хода;
 *  4. неблокирующий эмит `agent_failed` (ADR-030);
 *  5. сборка `<task_result>` со `isError: true` и списком задач ребёнка.
 *
 * «Лимит с отчётом ≠ ошибка» — здесь только реальные отказы: успешный финал
 * (в т.ч. остановка по лимиту шагов) — `completed.ts`.
 *
 * Логика перенесена дословно из `finalize-turn.ts` (K2e): тела, комментарии,
 * порядок шагов и порядок публикации событий не менялись — изменился только
 * адрес модуля.
 */
import { nowISO, generateId, makeTextPart, MessageRole } from '@itphx/synth-shared';
import type { LlmFinishReason, TokenUsage, ToolResult } from '@itphx/synth-shared';
import { isLlmErrorRecoverable, doomLoopStopText, retryAfterMsFromError } from '../../../../llm-error.js';
import { t as sm, i18n as i18nMeta } from '../../../../system-messages.js';
import { MAX_OUTPUT_LIMIT_CONTINUATIONS } from '../../../../output-limit-notice.js';
import { SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS } from '../../retry-policy.js';
import { renderTodosSection } from '../../../todo.js';
import { readChildTodos, todoMetadata } from '../context.js';
import type { FinalizeEnv } from './env.js';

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
