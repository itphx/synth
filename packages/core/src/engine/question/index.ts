/**
 * Подсистема «вопрос пользователю» (`ask_user`, этап 1 roadmap 0.13 — блок 3).
 *
 * Сервис (`service.ts`) — единственное место, где живёт жизненный цикл
 * вопроса: постановка → ожидание ответа → ответ/отмена. Хранилище — порт
 * `QuestionRepository` (ADR-096), транспорт — шина событий сессии (ADR-009).
 */
export { QuestionService, validateAnswers, MAX_FREE_ANSWER_LENGTH } from './service.js';
export type { QuestionServiceOptions, QuestionLogger } from './service.js';
// ADR-155 (аддендум B1): boot-восстановление вопросов (снять «осиротевшие»,
// перевзвести ожидание возобновляемых) и шов «ответ → продолжение хода».
export { recoverQuestionsOnBoot } from './boot-recovery.js';
export type { QuestionBootRecoveryResult } from './boot-recovery.js';
export { createQuestionAnswerContinuation } from './answer-continuation.js';
export type { QuestionAnswerContinuationDeps } from './answer-continuation.js';
export { startQuestionPruner } from './prune.js';
export type { QuestionPrunerOptions } from './prune.js';
export {
  QUESTION_ERROR_CODES,
  QuestionError,
  QuestionNotFoundError,
  QuestionAlreadySettledError,
  QuestionInvalidAnswerError,
} from './types.js';
export type {
  QuestionAskInput,
  QuestionOutcome,
  QuestionListFilter,
  QuestionErrorCode,
  QuestionInvalidAnswerReason,
} from './types.js';
