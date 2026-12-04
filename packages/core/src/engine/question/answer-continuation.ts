/**
 * «Ответ на вопрос → продолжение хода» (ADR-155, аддендум B1).
 *
 * Штатный путь вопроса: тул `question` ждёт ответа **внутри хода**, ответ
 * разрешает waiter, и ход идёт дальше. После рестарта инстанса возможна вторая
 * ситуация: ожидание перевзведено (boot), человек ответил — а процессора у
 * сессии нет (ход не возобновился: у прерванного хода не было in-flight
 * реплики, автоподъём очереди не сработал, ход уже завершился). Ответ в этом
 * случае закрывает запись, но разбудить нечего: агент так и не узнает ответ.
 *
 * Поэтому HTTP-роут ответа после `QuestionService.answer` зовёт этот шов: если
 * ход **не идёт**, а в хвосте истории всё ещё открыт вызов `question`, сессия
 * получает **служебную реплику-продолжение** через штатный funnel очереди
 * (`enqueueUserMessage`: очередь → `message.added` → автостарт процессора) —
 * ровно так же, как это делает `synth_session_resume` и автоподъём очереди при
 * старте. Никаких новых каналов и «тихих» запусков хода: продолжение — обычный
 * ход, который начинается с закрытия открытого вызова (резолвер `question`
 * возьмёт ответ из записи и запишет его tool-результатом).
 *
 * Почему именно funnel, а не `createProcessor(..., { resumeMessage })`:
 *  - `resumeMessage` — это **in-flight реплика пользователя**, которую recovery
 *    снял из очереди (её `metadata.resumed` подтверждает захват). Синтетическое
 *    сообщение пришлось бы подделывать под этот контракт, а модель получила бы
 *    в контекст текст, которого человек не писал;
 *  - funnel уже даёт всё нужное: запись в очередь, события `message.accepted`/
 *    `message.enqueued`/`message.added`, обфускацию (ADR-036) и автостарт
 *    процессора — то есть одно место, где решается «ход стартует».
 *
 * Реплика помечена автором `System` и `metadata.type`, поэтому в ленте это
 * служебная запись, а не реплика человека.
 */
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import { findOpenToolCalls } from '../orchestrator/turn-repair.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';

/** Зависимости шва — только то, что реально нужно для продолжения. */
export interface QuestionAnswerContinuationDeps {
  sessionManager: SessionManager;
  /** Идёт ли ход сессии (`QueueProcessorManager.isRunning`). */
  isTurnRunning: (sessionId: string) => boolean;
  /**
   * Постановка служебной реплики в очередь штатным funnel
   * (`enqueueUserMessage` в `queue/processor.ts`); `false` — очередь переполнена
   * либо сессии уже нет.
   */
  enqueueContinuation: (sessionId: string, message: Message) => Promise<boolean>;
}

/**
 * Создать шов «ответ принят → продолжить ход при необходимости».
 *
 * Возвращает `true`, если служебная реплика поставлена в очередь (ход будет
 * поднят), `false` — если продолжение не требовалось (ход идёт либо открытого
 * вызова `question` в истории нет) либо поставить её не удалось.
 *
 * Ошибки не пробрасываются наружу вызывающим роутом: ответ уже принят и
 * записан, сбой продолжения не должен превращать успешный ответ в 500.
 */
export function createQuestionAnswerContinuation(
  deps: QuestionAnswerContinuationDeps,
): (sessionId: string) => Promise<boolean> {
  return async (sessionId: string): Promise<boolean> => {
    // Контракт шва — «не бросает»: ответ уже принят и записан, сбой продолжения
    // не должен превратить успешный ответ в 500. Поэтому всё тело под `try`.
    try {
      // Ход идёт — ответ разбудил waiter, поставленный резолвером в начале хода
      // (`rearmPending`): продолжение произойдёт само, вмешиваться нельзя.
      if (deps.isTurnRunning(sessionId)) return false;
      // Открытого `question`-вызова в хвосте нет: результат уже записан (или
      // вопроса не было) — служебная реплика была бы фантомным ходом.
      const open = await findOpenToolCalls(deps.sessionManager, sessionId);
      if (!open.some((call) => call.name === 'question')) return false;

      const streamId = generateId();
      const notice = sm('question.answer.notice');
      const message: Message = {
        id: generateId(),
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(notice)],
        content: notice,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        // Служебная реплика: видна модели и в ленте, но это не слова человека.
        author: 'System',
        metadata: {
          type: 'question_answer_notice',
          stream_id: streamId,
          i18n: i18nMeta('question.answer.notice'),
        },
      };
      return await deps.enqueueContinuation(sessionId, message);
    } catch {
      // Диагностика — не дело этого шва: вызывающий роут так же оборачивает
      // вызов. Ответ остаётся принятым, история — валидной (вызов закроет
      // ближайший ход резолвером).
      return false;
    }
  };
}
