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

/**
 * Ключ локализованной **причины** по типу ошибки — единый маппинг для плашки
 * автоповтора (`RetryStatus`, строка и детали) и баннера (`StreamErrorPanel`).
 *
 * Зачем отдельная функция: причина нужна в двух местах плашки (в строке и в
 * свёрнутом блоке деталей), а копия `switch`/`?:`-цепочки в компонентах
 * разъехалась бы с `StreamErrorPanel` при первом же новом типе ошибки.
 *
 * Приоритет — существующие ключи (`chat.streamError.*` — тексты плашки,
 * `router.*` — классификация LLM-ошибок ядра); выдумывать новые причины для
 * типов без своего текста нельзя — там честный `chat.streamError.generic`
 * («ошибка провайдера»). Ключи с параметрами (`{provider}`/`{model}`) сюда
 * **не** попадают: у ретрая под рукой нет ни провайдера, ни модели — вместо
 * «Провайдер  не найден» показываем общий текст.
 */
export function retryReasonKey(errorType: string | null | undefined): string {
  switch (errorType) {
    case 'rate_limit':
      return 'router.rate_limit_exceeded'
    case 'timeout':
      return 'router.timeout'
    case 'network':
    case 'network_error':
      return 'router.network_error'
    case 'auth':
    case 'auth_error':
      return 'chat.streamError.authFailed'
    case 'access_denied':
      return 'router.access_denied'
    case 'quota_exceeded':
      return 'router.quota_exceeded'
    case 'context_length':
      return 'router.context_length_exceeded'
    case 'output_limit':
      return 'router.output_limit'
    case 'provider_disabled':
      return 'chat.streamError.providerDisabled'
    case 'model_disabled':
      return 'chat.streamError.modelDisabled'
    case 'remote_auth_expired':
      return 'router.remote_auth_expired'
    case 'validation':
      return 'chat.streamError.validationHint'
    // `server_error`, `unknown`, legacy-значения и пустой тип: транзиентный сбой
    // без собственного текста — общий заголовок ошибки провайдера (тот же, что
    // у баннера в durable-форме).
    default:
      return 'chat.streamError.generic'
  }
}
