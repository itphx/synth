/**
 * Классификация ошибок LLM-провайдера для UI (B5–B8).
 *
 * Бэкенд (orchestrator/queue processor) помечает stream.error и tool_result
 * саб-агента полем error_type. UI решает по нему: показывать ли кнопку
 * «Повторить»/«Продолжить» или только текст (повтор бессмысленен).
 */

/**
 * Ошибки, при которых повторная отправка имеет смысл (транзиентные сбои
 * провайдера). Legacy-имена `network`/`auth` оставлены для старых ядер и
 * гибрида: актуальное ядро отдаёт `network_error`/`auth_error`
 * (`packages/core/src/engine/llm-error.ts`).
 */
export const RECOVERABLE_ERROR_TYPES = [
  'network', 'network_error', 'timeout', 'rate_limit', 'server_error',
  // `access_denied` (HTTP 403, аддендум ADR-041 2026-12-02): провайдер закрыл
  // доступ к **модели** (тариф/регион/временный бан), а не отверг ключ — это
  // не терминальный `auth_error`. Ядро (`isLlmErrorRecoverable`) ретраит такой
  // тип само, поэтому UI обязан давать ту же возможность.
  'access_denied',
  // `unknown` — согласовано с политикой ретраев ядра: `isLlmErrorRecoverable`
  // (`packages/core/src/engine/llm-error.ts`) считает неклассифицированную
  // ошибку восстановимой и ядро уже тратит на неё попытки (LLM_MAX_ATTEMPTS).
  // Без этого типа UI не показывал «Повторить» именно там, где ядро ретраило:
  // реальный сбой 504 с HTML-телом от CDN классифицировался как `unknown`, и
  // кнопка пропадала при живом (recoverable) сбое провайдера.
  'unknown',
] as const

/**
 * Ошибки, при которых повторная отправка без вмешательства человека
 * бессмысленна (`isRecoverableErrorType` = false). `remote_auth_expired` —
 * истёкшая сессия гибрида: нужен повторный вход, а не повтор запроса.
 *
 * Список **не** решает судьбу кнопки в одиночку: UI-путь — `canRetryAfterFix`
 * / `resolveStreamErrorAction`, где `USER_FIXABLE_ERROR_TYPES` даёт «Повторить»
 * тем же типам (`auth_error` и пр.) Поэтому часть типов здесь и там одновременно
 * — это два разных вопроса (ядро/человек), а не противоречие.
 *
 * `unknown` и `access_denied` сюда **не входят**: они recoverable
 * (см. `RECOVERABLE_ERROR_TYPES`).
 */
export const NON_RETRYABLE_ERROR_TYPES = [
  'context_length', 'auth', 'auth_error', 'remote_auth_expired',
  'model_not_found', 'provider_not_found', 'no_user_query', 'validation',
  'retry_cancelled', 'resume_failed', 'internal',
] as const

export type RecoverableErrorType = (typeof RECOVERABLE_ERROR_TYPES)[number]

/**
 * Ошибки, которые **само ядро** не ретраит (`isLlmErrorRecoverable` = false), но
 * где ручной повтор осмыслен: причина устраняется **человеком** (ключ, доступ к
 * модели, баланс, выбор другой пары), и после правки настроек естественное
 * действие — «Повторить», а не перенабор реплики.
 *
 * Зачем отдельный список: `NON_RETRYABLE_ERROR_TYPES` отвечает на вопрос «повтор
 * без вмешательства поможет?» (нет), а UI-кнопка — на другой вопрос: «может ли
 * человек сейчас исправить причину и повторить?» (да). Раньше оба вопроса решались
 * одним списком, и при живом `auth_error` кнопки не было, а **после перезагрузки**
 * она появлялась — durable-форма видит `reason: provider_error` и считает его
 * resumable (репорт владельца: `mx6dpptf-4g-lcwlc39v`, ошибка 403).
 */
export const USER_FIXABLE_ERROR_TYPES = [
  'auth', 'auth_error', 'quota_exceeded',
  'provider_disabled', 'model_disabled', 'model_not_found', 'provider_not_found',
  // `resume_failed` — провал resume (фоллбек-путь, см. `StopReason`): причина —
  // обычно временный сбой провайдера/сети, и повторная попытка возобновления
  // после него осмысленна (кнопка ведёт к новой попытке, а не к тому же
  // пределу, как у лимитов).
  'resume_failed',
] as const

/** true, если по ошибке такого типа имеет смысл показывать кнопку повтора. */
export function isRecoverableErrorType(errorType: string | null | undefined): boolean {
  if (!errorType) return false
  return (RECOVERABLE_ERROR_TYPES as readonly string[]).includes(errorType)
}

/**
 * Действие по финальной ошибке стрима (B6):
 * - 'retry' — показываем кнопку «Повторить»;
 * - 'info'  — только текст.
 *
 * `retry` — для восстановимых (транзиентных) ошибок **и** для тех, где повтор
 * осмыслен после действий человека (`USER_FIXABLE_ERROR_TYPES`): ключ, доступ к
 * модели, баланс. Это согласует живую форму плашки с durable-проекцией, которая
 * уже показывает «Повторить» для `provider_error`.
 */
export function resolveStreamErrorAction(errorType: string | null | undefined): 'retry' | 'info' {
  return canRetryAfterFix(errorType) ? 'retry' : 'info'
}

/** Показывать ли «Повторить»: транзиентная ошибка **или** устранимая человеком. */
export function canRetryAfterFix(errorType: string | null | undefined): boolean {
  if (!errorType) return false
  if (isRecoverableErrorType(errorType)) return true
  return (USER_FIXABLE_ERROR_TYPES as readonly string[]).includes(errorType)
}
