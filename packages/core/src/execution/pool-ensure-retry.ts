/**
 * Повтор `ensure` и расчёт интервала heartbeat пула (PROP-135).
 *
 * Вынесено из `pooled-port.ts` по бюджету размера файлов (ADR-095): повтор
 * получения/создания пула у провайдера (`ensureWithRetry`) и интервал
 * heartbeat (`poolTouchIntervalMs` = 1/3 idle-таймаута из лимитов).
 */

import { warning } from '../logger.js';
import { ExecutionPoolProviderError, poolKeyString } from './pool-provider.js';
import type {
  ExecutionPoolKey,
  ExecutionPoolProviderLimits,
  ExecutionPoolRef,
} from './pool-provider.js';

/** Минимальный контракт провайдера для повтора `ensure`. */
export interface EnsureRetryProvider {
  ensure(key: ExecutionPoolKey): Promise<ExecutionPoolRef>;
}

/** Пауза (мс) — общая для прогрева порта и повтора `ensure`. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Задержки повтора `ensure` при временных ошибках создания пула (мс):
 * до 3 повторов, ~12 с пауз. `ensure` у provisioner'а идемпотентен по
 * ключу, поэтому повтор безопасен; ошибки самой операции (`execute`)
 * по-прежнему не повторяются — только этап получения пула.
 */
const ENSURE_RETRY_DELAYS_MS = [2000, 5000, 5000] as const;

/**
 * Общий бюджет пауз между повторами `ensure`, мс.
 *
 * Сумма `ENSURE_RETRY_DELAYS_MS` — 12 с, но паузы — не единственная
 * составляющая: сам запрос ограничен таймаутом провайдера. Бюджет страхует
 * от роста пауз при изменении массива.
 */
const ENSURE_RETRY_BUDGET_MS = 30_000;

/**
 * «Долгая» попытка `ensure` (мс): запрос шёл близко к таймауту provisioner'а.
 *
 * После такой попытки (или если ошибка — таймаут сети) делается **не больше
 * одного** повтора: иначе «висящий» provisioner давал бы до четырёх долгих
 * попыток подряд (≈ 4 × таймаут) вместо ~2 × таймаут.
 */
const ENSURE_SLOW_ATTEMPT_MS = 10_000;

/** Коды сетевых ошибок, при которых `ensure` имеет смысл повторить. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * Ошибка этапа `ensure` временная (сеть/таймаут/5xx) — можно повторить.
 *
 * Не повторяются 4xx (400/401/404/429 — это не временный сбой: 429 — capacity,
 * 401 — авторизация), ошибка чтения токена и ошибки самой операции.
 */
function isRetryableEnsureError(err: unknown, depth = 0): boolean {
  if (err instanceof ExecutionPoolProviderError) {
    if (err.retryable !== undefined) return err.retryable;
    if (err.status !== undefined) return err.status >= 500;
    return true;
  }
  if (err === null || typeof err !== 'object' || depth > 4) return false;
  const record = err as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  const name = typeof record.name === 'string' ? record.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const code = typeof record.code === 'string' ? record.code : '';
  if (NETWORK_ERROR_CODES.has(code)) return true;
  const message = typeof record.message === 'string' ? record.message : '';
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|fetch failed|network error|timeout|timed out|aborted|AbortError|TimeoutError/i.test(
      message,
    )
  ) {
    return true;
  }
  return isRetryableEnsureError(record.cause, depth + 1);
}

/** Ошибка — таймаут сети/запроса (AbortError/TimeoutError в цепочке причин). */
function isTimeoutLikeEnsureError(err: unknown, depth = 0): boolean {
  if (err === null || typeof err !== 'object' || depth > 4) return false;
  const record = err as { name?: unknown; message?: unknown; cause?: unknown };
  const name = typeof record.name === 'string' ? record.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const message = typeof record.message === 'string' ? record.message : '';
  if (/timeout|timed out|aborted/i.test(message)) return true;
  return isTimeoutLikeEnsureError(record.cause, depth + 1);
}

/**
 * `ensure` с ограниченным повтором на временных ошибках (идемпотентен по ключу).
 *
 * Правила:
 * - повторяются только временные ошибки (`isRetryableEnsureError`): сеть/таймаут и
 *   `5xx`; конфигурационные ошибки (`retryable: false`) и `4xx` — сразу наружу;
 * - паузы — `ENSURE_RETRY_DELAYS_MS`, суммарно не больше `ENSURE_RETRY_BUDGET_MS`;
 * - «долгая» попытка (`≥ ENSURE_SLOW_ATTEMPT_MS`) или таймаут сети — не больше
 *   одного повтора (не более ~2 × таймаут вместо 4 подряд);
 * - каждый повтор пишется в лог (`warning('EXECUTION', …)`: номер попытки, ключ
 *   пула, профиль, причина; значение токена в текст не попадает).
 */
export async function ensureWithRetry(
  provider: EnsureRetryProvider,
  key: ExecutionPoolKey,
): Promise<ExecutionPoolRef> {
  let retries = 0;
  let pausedMs = 0;
  let slowRetries = 0;
  for (;;) {
    const started = Date.now();
    try {
      return await provider.ensure(key);
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - started);
      if (!isRetryableEnsureError(err) || retries >= ENSURE_RETRY_DELAYS_MS.length) throw err;
      const slow = durationMs >= ENSURE_SLOW_ATTEMPT_MS || isTimeoutLikeEnsureError(err);
      // Попытка шла почти весь таймаут — не больше одного повтора.
      if (slow && slowRetries >= 1) throw err;
      const delay = ENSURE_RETRY_DELAYS_MS[retries]!;
      if (pausedMs + delay > ENSURE_RETRY_BUDGET_MS) throw err;
      retries += 1;
      if (slow) slowRetries += 1;
      pausedMs += delay;
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      warning(
        'EXECUTION',
        `ensure pool retry ${retries}/${ENSURE_RETRY_DELAYS_MS.length}: pool=${poolKeyString(key)} ` +
          `profile="${key.profile}" attempt=${durationMs}ms reason=${reason}; pause ${delay}ms`,
      );
      await sleep(delay);
    }
  }
}

/** Интервал heartbeat пула (1/3 idle-таймаута) из лимитов provisioner'а. */
export function poolTouchIntervalMs(
  key: ExecutionPoolKey,
  limits: ExecutionPoolProviderLimits | undefined,
): number | undefined {
  if (limits === undefined) return undefined;
  const idle = key.scope === 'session' ? limits.sessionIdleTimeoutMs : limits.idleTimeoutMs;
  if (typeof idle !== 'number' || !Number.isFinite(idle) || idle <= 0) return undefined;
  const interval = Math.floor(idle / 3);
  return interval > 0 ? interval : undefined;
}


