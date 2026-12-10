/**
 * ADR-157: лимиты на пользователя/проект по стоимости и токенам.
 *
 * Публичные точки подсистемы: контракт (`types.ts`), оценщик расхода
 * (`evaluator.ts`, источник истины — роллапы аналитики + дельта текущих ходов) и
 * служба-шов (`service.ts`), которую спрашивают очередь, HTTP/WS-приём и движок.
 */
export * from './types.js';
export {
  BudgetEvaluator,
  budgetWindow,
  rollupTokens,
  usageTokens,
  readBudgetsConfig,
  type BudgetEvaluatorOptions,
} from './evaluator.js';
export {
  BudgetService,
  rejectionOf,
  verdictOf,
  type BudgetServiceOptions,
  type BudgetSessionLike,
} from './service.js';
