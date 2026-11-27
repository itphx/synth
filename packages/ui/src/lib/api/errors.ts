// Классификация сетевых ошибок (нет ответа сервера) — ADR-118/ADR-024.
//
// Нужна, чтобы отличать «сервер/сеть недоступны» (нет HTTP-ответа: таймаут,
// обрыв, DNS) от осмысленного HTTP-статуса (401/403/5xx). Гейт входа по этой
// разнице не должен превращать сетевую ошибку в «гостя» (форма входа с API-ключом
// на managed/OIDC-инстансе — именно этот баг).

/** Код отказа `POST /sessions/:id/prompt`: контекст не влезает в окно модели. */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'

/**
 * Машиночитаемые числа отказа переполнения (из `error.error.details`).
 *
 * Контракт ядра фиксирован не полностью (`used_tokens`/`max_tokens`), поэтому
 * разбор терпим к синонимам: нераспознанное поле просто не попадает в результат.
 * Нужен только для диалога (числа) — сам текст ошибки сервера не показываем.
 */
export interface ContextWindowExceededDetails {
  usedTokens?: number
  maxTokens?: number
  percent?: number
}

function readNumber(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

/**
 * Типобезопасный разбор `details` отказа переполнения контекста.
 *
 * `fetchJSON` прокидывает `status`/`code`/`details` в брошенную ошибку (`base.ts`),
 * поэтому код читается с самой ошибки, а не из текста сообщения.
 */
export function contextWindowExceededDetails(error: unknown): ContextWindowExceededDetails {
  const details = (error as { details?: unknown } | null)?.details
  if (!details || typeof details !== 'object') return {}
  const source = details as Record<string, unknown>
  const usedTokens = readNumber(source, ['used_tokens', 'usedTokens', 'input_tokens', 'tokens', 'used'])
  const maxTokens = readNumber(source, ['max_tokens', 'maxTokens', 'context_window', 'window', 'limit', 'max'])
  const percent = readNumber(source, ['percent', 'used_percent', 'percentage'])
  return {
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(percent !== undefined ? { percent } : {}),
  }
}

/**
 * Ошибка «контекст не влез» (`409 CONTEXT_WINDOW_EXCEEDED`).
 *
 * Признак — машиночитаемый `code` ошибки, не текст сообщения: по нему UI
 * открывает диалог подтверждения вместо тоста «ошибка отправки».
 */
export function isContextWindowExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { code?: unknown }).code === CONTEXT_WINDOW_EXCEEDED_CODE
}

/**
 * Ошибка «ответа не было»: `AbortError`/`TimeoutError` (наш дедлайн или
 * пользовательская отмена), `TypeError: Failed to fetch` (fetch не смог
 * установить соединение) и типовые сетевые сообщения браузеров.
 */
export function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false

  const name = (error as { name?: unknown }).name
  if (name === 'AbortError' || name === 'TimeoutError') return true

  // fetch отдаёт TypeError при сетевом сбое/CORS/обрыве соединения.
  if (error instanceof TypeError) return true

  const message = (error as { message?: unknown }).message
  if (typeof message === 'string') {
    return /failed to fetch|networkerror|network request failed|load failed|network error/i.test(message)
  }
  return false
}
