/**
 * ADR-155 (аддендум): **доменные резолверы** открытых tool-вызовов —
 * «доиграть по durable-состоянию, а не писать tombstone».
 *
 * Шов `repairOpenCallsBeforeTurn` (`turn-repair-replay.ts`) закрывает открытые
 * вызовы в начале хода: сначала спрашивает резолвер, затем — стратегия
 * восстановления тула (`replay`) и только потом tombstone. Резолвер нужен там,
 * где результат вызова **уже существует** в durable-состоянии и его достаточно
 * прочитать: `task` (итог ребёнка по `Session.parentCallId`, доигрывает
 * `resumeOpenTaskCalls`) и `question` (запись вопроса — этот модуль).
 *
 * ## Почему `question` — резолвер, а не tombstone
 *
 * Вопрос пользователю ждёт ответа **вне хода** (запись `pending` в порту
 * `QuestionRepository`). Рестарт инстанса убивает ожидание в памяти, но не
 * сам вопрос: человек продолжает видеть его в доке (UI восстанавливает док по
 * `GET /sessions/:id/questions?status=pending`), отвечает — и запись получает
 * `answered` с ответами. Tombstone в этом месте — прямая ложь модели («результат
 * потерян») и потеря ответа человека: агент продолжал работу без ответа.
 *
 * Поэтому:
 *  - `answered` — результат берётся из записи (ждать нечего);
 *  - `pending` — ожидание **перевзводится** (`QuestionService.rearmPending`):
 *    ход встаёт и ждёт ответа, как будто рестарта не было;
 *  - `cancelled` — результат с причиной из записи (таймаут/отмена/прерывание);
 *  - записи нет — `null`: закрытие решит стратегия тула (`question` объявлен
 *    `tombstone` — получит tombstone, и это корректно: вопроса нет вовсе).
 *
 * Ошибка чтения/сервиса — `null` (fail-safe: вызов закроется tombstone'ом,
 * разрыв истории не останется, а ход не упадёт).
 *
 * Модуль расширяемый: в B2 сюда добавляется резолвер `approval` (ожидание
 * подтверждения) с той же формой — `create<X>Resolver(deps)` и одна точка
 * подключения в `orchestrator._repairOpenCalls`.
 */
import type { QuestionRecord } from '@itphx/synth-shared';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import type { QuestionOutcome } from '../question/types.js';
import { formatAnswers } from '../tools/question.js';
import type { ToolCallResult } from './turn-repair.js';
import type { RepairToolCall } from './turn-repair-replay.js';

/**
 * Зависимости резолвера `question`.
 *
 * `questionService` — только метод перевзвода (`rearmPending`): резолвер не
 * создаёт вопросы и не отвечает за них, он лишь ждёт исход durable-записи.
 * `findQuestionByCallId` — чтение записи по `tool_call_id` (в сервисе это
 * `list({ sessionId })`, в тестах/других сборках — что есть под рукой).
 */
export interface QuestionResolverDeps {
  questionService?: {
    rearmPending(id: string, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome | null>;
  };
  /** Порт/сервис для чтения записи по `toolCallId`. Нет — резолвер не работает. */
  findQuestionByCallId?: (
    sessionId: string,
    toolCallId: string,
  ) => Promise<QuestionRecord | null>;
}

/** Контекст вызова резолвера: сессия и сигнал отмены хода («Стоп»). */
export interface ResolverContext {
  sessionId: string;
  abortSignal?: AbortSignal;
}

/** Форма резолвера: результат закрывает вызов, `null` — решает стратегия тула. */
export type ToolCallResolverFn = (
  call: RepairToolCall,
  ctx: ResolverContext,
) => Promise<ToolCallResult | null>;

/** Результат «вопрос отвечен» — как у тула `question` (текст + метаданные). */
function answeredResult(
  record: QuestionRecord,
  answers: string[][],
): ToolCallResult {
  const summary = formatAnswers(record.questions, answers);
  return {
    content: sm('question.answered', { answers: summary }),
    metadata: {
      question_id: record.id,
      answers,
      // Доигрывание, а не переисполнение: ответ взялся из durable-записи.
      repair: 'resumed',
      i18n: i18nMeta('question.answered', { answers: summary }),
    },
  };
}

/** Результат «вопрос снят» — тот же текст, что отдаёт тул при отмене. */
function cancelledResult(record: QuestionRecord, reason: string): ToolCallResult {
  return {
    content: sm('question.cancelled', { reason }),
    metadata: {
      question_id: record.id,
      reason,
      // Как в туле: отмена — не успешный исход (`isError: true` у результата).
      is_error: true,
      repair: 'cancelled',
      i18n: i18nMeta('question.cancelled', { reason }),
    },
  };
}

/**
 * Создать резолвер `question` (ADR-155, аддендум B1).
 *
 * Правила — по состоянию durable-записи (см. заголовок модуля). Повторная
 * попытка закрыть тот же вызов после ответа безопасна: запись уже `answered`,
 * и результат отдаётся сразу, без ожидания.
 */
export function createQuestionResolver(deps: QuestionResolverDeps): ToolCallResolverFn {
  return async (call, ctx) => {
    const service = deps.questionService;
    const find = deps.findQuestionByCallId;
    if (!service || !find) return null;

    let record: QuestionRecord | null;
    try {
      record = await find(ctx.sessionId, call.id);
    } catch {
      // Чтение не удалось — fail-safe: вызов закроет tombstone (стратегия тула).
      return null;
    }
    if (!record) return null;

    if (record.status === 'answered') {
      return answeredResult(record, record.answers ?? []);
    }
    if (record.status === 'cancelled') {
      return cancelledResult(record, record.cancelReason ?? 'cancelled');
    }

    // Запись открыта — перевзводим ожидание и ждём ответа (как до рестарта).
    let outcome: QuestionOutcome | null;
    try {
      outcome = await service.rearmPending(
        record.id,
        ctx.abortSignal ? { signal: ctx.abortSignal } : undefined,
      );
    } catch {
      return null;
    }
    if (outcome) {
      return outcome.status === 'answered'
        ? answeredResult(outcome.question, outcome.answers)
        : cancelledResult(outcome.question, outcome.reason);
    }

    // `null` — запись закрыли между чтением и перевзводом (ответ/отмена уже
    // пришли): перечитываем один раз, чтобы не писать tombstone вместо ответа.
    let fresh: QuestionRecord | null;
    try {
      fresh = await find(ctx.sessionId, call.id);
    } catch {
      return null;
    }
    if (fresh?.status === 'answered') return answeredResult(fresh, fresh.answers ?? []);
    if (fresh?.status === 'cancelled') return cancelledResult(fresh, fresh.cancelReason ?? 'cancelled');
    return null;
  };
}
