/**
 * ADR-094 / ADR-157: метрика отказов приёма по бюджету.
 *
 * Каталог:
 * - `synth_admission_rejected_total{reason}` — сколько запросов не принято
 *   из-за бюджета; `reason` — `budget_hard` (жёсткий лимит: запрос не принят,
 *   `429 BUDGET_EXHAUSTED`) либо `budget_soft` (мягкий: ход доигран, следующий
 *   не стартует).
 *
 * ## Контракт ADR-094
 *
 * - имя — только `synth_*`;
 * - лейбл `reason` — из фиксированного набора, неизвестное значение → `other`;
 * - **никаких** `user_id`/`project_id`/`session_id` в лейблах: кардинальность
 *   взорвалась бы, а идентификаторы утекли бы в скрейп. Область (`user`/
 *   `project`) сознательно **не** лейбл — она видна в `details` ответа и в
 *   журнале, а метрика отвечает на вопрос «как часто упираемся в лимит».
 */
import type { MetricsRegistry } from '../registry.js';

/** Имя метрики отказов приёма. */
export const ADMISSION_REJECTED_METRIC = 'synth_admission_rejected_total';

/** Причины отказа (конечный набор лейбла `reason`). */
export const ADMISSION_REJECT_REASONS = ['budget_hard', 'budget_soft'] as const;
export type AdmissionRejectReason = (typeof ADMISSION_REJECT_REASONS)[number];

/** Приведение причины к конечному набору: неизвестное → `other`. */
export function normalizeAdmissionReason(value: string | undefined): string {
  if (!value) return 'other';
  return (ADMISSION_REJECT_REASONS as readonly string[]).includes(value) ? value : 'other';
}

/** Колбэк записи — его вызывает шов бюджета (`budgets/service.ts`). */
export type AdmissionRejectedRecorder = (reason: AdmissionRejectReason) => void;

/**
 * Зарегистрировать счётчик и вернуть рекордер.
 *
 * Ошибки метрики не должны влиять на решение о бюджете: запись обёрнута в
 * try/catch (реестр сам считает серии, но подстраховка дешёвая).
 */
export function createAdmissionMetrics(registry: MetricsRegistry): AdmissionRejectedRecorder {
  const counter = registry.counter(
    ADMISSION_REJECTED_METRIC,
    'Requests rejected by the admission seam (cost/token budgets, ADR-157)',
    ['reason'],
  );
  return (reason: AdmissionRejectReason) => {
    try {
      counter.inc({ reason: normalizeAdmissionReason(reason) });
    } catch {
      /* метрика не должна ломать приём */
    }
  };
}
