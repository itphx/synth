/**
 * ADR-157: типы бюджета — контракт между оценщиком (`evaluator.ts`), швом
 * доставки (`queue/processor.ts`, `server/app/deps.ts`), движком
 * (`engine/orchestrator.ts`) и HTTP-фасадом (`server/routes/settings-budgets.ts`).
 *
 * Модуль **без зависимостей** (только shared-типы): его импортирует оркестратор,
 * поэтому циклы (orchestrator → budgets → orchestrator) исключены.
 */
import type {
  BudgetCostLimit,
  BudgetExceeded,
  BudgetMode,
  BudgetPeriod,
  BudgetRule,
  BudgetScope,
  BudgetUsageAmounts,
  BudgetUsageReport,
} from '@itphx/synth-shared';

/** Окно периода лимита (календарные сутки/месяц UTC, границы включительно). */
export interface BudgetWindow {
  period: BudgetPeriod;
  /** Начало окна (`YYYY-MM-DD`, UTC). */
  from: string;
  /** Конец окна — текущие сутки (`YYYY-MM-DD`, UTC). */
  to: string;
}

/** Плоские детали отказа `429 BUDGET_EXHAUSTED` (без текста, ADR-157 §3). */
export interface BudgetRejectionDetails {
  scope: BudgetScope;
  period: BudgetPeriod;
  /** Порог, который исчерпан (`cost` — сумма в валюте, `tokens` — сумма токенов). */
  limit: number;
  /** Фактический расход по этому порогу за период. */
  used: number;
  /** Валюта порога (только для `cost`). */
  currency?: string;
}

/**
 * Код отказа приёма. Реестр кодов HTTP — `docs/API_V2.md` §5: `429` с
 * `details{scope, period, limit, used, currency?}`.
 */
export const BUDGET_ERROR_CODES = {
  exhausted: 'BUDGET_EXHAUSTED',
} as const;

/** Отказ приёма нового запроса (hard-режим). Бросается на общем шве доставки. */
export class BudgetExhaustedError extends Error {
  readonly code = BUDGET_ERROR_CODES.exhausted;
  readonly details: BudgetRejectionDetails;

  constructor(details: BudgetRejectionDetails, message?: string) {
    super(
      message
        ?? `budget exhausted (${details.scope}, ${details.period}): `
          + `${details.used} >= ${details.limit}${details.currency ? ` ${details.currency}` : ''}`,
    );
    this.name = 'BudgetExhaustedError';
    this.details = details;
  }
}

/** Расход области за окно. */
export interface BudgetScopeAmounts extends BudgetUsageAmounts {
  /** Разбивка стоимости по валютам (только реально потраченные). */
  costByCurrency: Record<string, number>;
}

/** Оценка одной области: правило, расход, вердикт. */
export interface BudgetScopeState {
  scope: BudgetScope;
  /** Значение оси (`userId`/`projectId`); `undefined` — ось не применима. */
  id?: string;
  rule: BudgetRule;
  mode: BudgetMode;
  window: BudgetWindow;
  used: BudgetScopeAmounts;
  limitCost?: BudgetCostLimit;
  limitTokens?: number;
  costExceeded: boolean;
  tokensExceeded: boolean;
  exceeded: BudgetExceeded;
  /** Роль из `bypassRoles` сняла лимит для этой области. */
  bypassed: boolean;
}

/** Итог оценки субъекта (пользователь + проект) на момент проверки. */
export interface BudgetDecision {
  /** Максимум по областям: `hard` > `soft` > `none`. */
  exceeded: BudgetExceeded;
  /** Лимиты сняты bypass-ролями или явным флагом (recovery/repair). */
  bypassed: boolean;
  /** Роллапы недоступны — вердикт вынесен fail-closed (ADR-157 §2). */
  degraded: boolean;
  /** Оценки областей (только те, у которых есть правило с порогами). */
  scopes: BudgetScopeState[];
  /** Область-виновник: первая с итоговым уровнем превышения. */
  reason?: BudgetScopeState;
  /** Окно периода (для отчётов/логов; у областей может различаться). */
  window?: BudgetWindow;
}

/** Субъект проверки: чей расход ограничиваем. */
export interface BudgetSubject {
  /** Ось `user` (владелец сессии — как в ACL моделей, ADR-029/ADR-156). */
  userId?: string;
  /** Ось `project`. */
  projectId?: string;
  /** Роли владельца (`GlobalRole`): `bypassRoles` снимает лимит. */
  roles?: readonly string[];
  /**
   * Безусловный bypass: восстановление/ремонт (`recovery/retry`,
   * `resume-subagent`, boot-доигрывание, `turn-repair`) не должно блокироваться
   * бюджетом — иначе останутся незакрытые `tool_call_id` (ADR-155).
   */
  bypass?: boolean;
}

/** Уведомление модели о мягком исчерпании бюджета (граница шага). */
export interface BudgetStepVerdict {
  exceeded: Exclude<BudgetExceeded, 'none'>;
  /** Текст уведомления для модели (en-шаблон движка, `shared/i18n`). */
  notice: string;
  /** Область-виновник и её лимит — для метрик/логов. */
  scope: BudgetScope;
  period: BudgetPeriod;
  limit: number;
  used: number;
  currency?: string;
}

/**
 * Шов бюджета, который видят вызывающие (очередь, HTTP, WS, движок).
 *
 * Реализация — `budgets/service.ts` (`createBudgetService`). Все точки приёма
 * нового запроса спрашивают `admit`, граница шага — `checkStep`, учёт —
 * `recordStepUsage`; своего правила не заводит никто (иначе лимит обходится).
 */
export interface BudgetGate {
  /** Приём нового запроса: `null` — принято, ошибка — отказ (hard). */
  admit(input: { sessionId: string; bypass?: boolean }): Promise<BudgetExhaustedError | null>;
  /** Граница шага: превышение (soft/hard) — уведомление; `null` — в пределах. */
  checkStep(input: { sessionId: string }): Promise<BudgetStepVerdict | null>;
  /** Учёт usage шага (дельта в памяти процесса; best-effort). */
  recordStepUsage(input: {
    sessionId: string;
    tokens?: number;
    costByCurrency?: Record<string, number>;
  }): void;
  /** Текущий расход за период (HTTP `GET /settings/budgets/usage`). */
  describeUsage(query: { userId?: string; projectId?: string }): Promise<BudgetUsageReport>;
}
