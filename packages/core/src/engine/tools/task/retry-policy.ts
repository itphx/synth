/**
 * Политика повторов саб-агента: константы, разрешение retry-параметров прогона
 * и пауза backoff, прерываемая отменой.
 *
 * ADR-095 (шаг K1): вынесено из `task/run-cycle.ts` **без изменения поведения**.
 *
 * Классификация ошибок и эскалация пауз живут не здесь: их источник — единый
 * модуль политики (`engine/llm-error.ts`, ADR-041):
 *
 * - `classifyLlmError`/`classifyLlmErrorFor` — тип ошибки (`rate_limit`,
 *   `network_error`, `auth`, `empty_completion`, …);
 * - `isLlmErrorRecoverable` — ретраится ли класс ошибки (ADR-041);
 * - `retryDelayMs` — пауза: `Retry-After` провайдера приоритетнее лестницы,
 *   для `rate_limit` — нарастающая эскалация 5→15→45→120 с, иначе базовая
 *   лестница с jitter ±25 % («Стабильность провайдеров 1»);
 * - `retryAfterMsFromError` — разбор заголовка `Retry-After`.
 *
 * Своей копии этих правил здесь нет и быть не должно — иначе политика
 * разъедется с основным ходом. Этот модуль — только слой саб-агента поверх неё:
 * какие значения берёт прогон (`SubagentRetryConfig` → `LLM_*`-дефолты) и как
 * складывается пауза из классификации + `Retry-After` + лестницы.
 *
 * «Стабильность провайдеров 2» (автовозобновление после исчерпания ретраев под
 * бюджетом `recovery`, ADR-149) и «пустой ответ модели ≠ успех»
 * (`task.empty_response`, ADR-041 × ADR-150) держатся на этих константах:
 * `SUBAGENT_MAX_ATTEMPTS` исчерпан → провал с retryable-причиной уходит в
 * `auto-resume.ts`; `SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS` — **отдельный**
 * счётчик цикла для пустого финала.
 */
import {
  LLM_MAX_ATTEMPTS,
  LLM_RETRY_DELAYS_MS,
  clampMaxAttempts,
  retryAfterMsFromError,
  retryDelayMs,
} from '../../llm-error.js';
import type { SubagentRetryConfig } from './types.js';

/** Retry саб-агента: максимум попыток LLM-вызова (единая политика — LLM_MAX_ATTEMPTS). */
export const SUBAGENT_MAX_ATTEMPTS = LLM_MAX_ATTEMPTS;
/** Backoff между попытками (единая политика — LLM_RETRY_DELAYS_MS). */
export const SUBAGENT_RETRY_DELAYS_MS = LLM_RETRY_DELAYS_MS;
/**
 * Максимум попыток на **пустой финальный ответ** модели (ADR-041 × ADR-150).
 *
 * Отдельный счётчик (не `LLM_MAX_ATTEMPTS` провайдерного пути): пустой ответ —
 * не ошибка транспорта, а результат, который надо диагностировать и попросить
 * модель исправить. Повтор считается **циклом**, провайдерный retry-путь для
 * класса `empty_completion` не тратит попытки (иначе получилось бы 3×3 вызовов).
 */
export const SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS = LLM_MAX_ATTEMPTS;

/** Пауза backoff порциями с проверкой отмены. Возвращает true, если отмена. */
export async function sleepAbortable(ms: number, isAborted: () => boolean): Promise<boolean> {
  const SLICE_MS = 200;
  let waited = 0;
  while (waited < ms) {
    if (isAborted()) return true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(SLICE_MS, ms - waited)));
    waited += SLICE_MS;
  }
  return isAborted();
}

/**
 * Эффективные retry-параметры прогона саб-агента.
 *
 * Приоритет источников: явный `config.retry` → `extra.retry` (канал, который
 * заполняет оркестратор: durable-поле сессии → запись провайдера → глобальный
 * `llm.maxRetries` → `LLM_MAX_ATTEMPTS`) → дефолт политики. Лестница пауз —
 * единая (`LLM_RETRY_DELAYS_MS`), `delaysMs` записи работает, только когда задан
 * явно и непуст.
 *
 * Кламп попыток 0..10: 0 — без ретраев (терминальный отказ с первого сбоя), как
 * у основной сессии; прежнее `Math.max(1, …)` запрещало 0.
 */
export function resolveSubagentRetryPolicy(
  retry?: SubagentRetryConfig,
  extraRetry?: SubagentRetryConfig,
): { maxAttempts: number; delaysMs: number[] } {
  const retryCfg = retry ?? extraRetry
    ?? { maxRetries: LLM_MAX_ATTEMPTS, delaysMs: LLM_RETRY_DELAYS_MS };
  const maxAttempts = clampMaxAttempts(retryCfg.maxRetries ?? LLM_MAX_ATTEMPTS);
  const delaysMs = retryCfg.delaysMs && retryCfg.delaysMs.length > 0
    ? retryCfg.delaysMs
    : LLM_RETRY_DELAYS_MS;
  return { maxAttempts, delaysMs };
}

/**
 * Пауза перед повторной попыткой LLM-вызова саб-агента.
 *
 * Провайдер просил `Retry-After` — пауза ровно его (приоритетнее лестницы); для
 * `rate_limit` — нарастающая эскалация (5→15→45→120 с); иначе — базовая лестница
 * прогона (`baseDelaysMs`) с jitter ±25 %. Сами правила — в `retryDelayMs`
 * (`engine/llm-error.ts`, ADR-041): здесь только сборка входов из ошибки.
 */
export function subagentRetryDelayMs(opts: {
  attempt: number;
  errorType: string;
  error: unknown;
  baseDelaysMs: number[];
}): number {
  return retryDelayMs({
    attempt: opts.attempt,
    errorType: opts.errorType,
    retryAfterMs: retryAfterMsFromError(opts.error),
    baseDelaysMs: opts.baseDelaysMs,
  });
}
