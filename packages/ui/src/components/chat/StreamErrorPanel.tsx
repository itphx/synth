import { useI18n } from '@/lib/i18n'
import { resolveStreamErrorAction } from '@/lib/streamErrors'
import { stopReasonInfo, type StopReason } from '@/lib/stopReason'
import { ComposerBanner } from './ComposerBanner'

interface StreamErrorPanelProps {
  /** Сырой текст ошибки от провайдера (есть только у живой формы). */
  error?: string
  /** Тип ошибки (payload.error_type события stream.error). */
  errorType?: string
  /**
   * Durable-причина остановки последнего хода (`status.last_turn.reason`) —
   * «durable-форма» плашки: у неё нет ни текста провайдера, ни LLM-типа ошибки,
   * только исход хода с сервера.
   */
  stopReason?: StopReason
  /** Повторная отправка последнего user-сообщения (кнопка видна только для recoverable). */
  onRetry?: () => void
  /**
   * Действие повторного входа в гибрид (`remote_auth_expired`): истекла
   * серверная сессия — повтор запроса бессмысленен, нужен logout/вход заново.
   */
  onHybridLogin?: () => void
}

/**
 * Плашка финальной ошибки провайдера над полем ввода (B6).
 * Стиль/поведение — общий `ComposerBanner` (вариант `error`): `mx-auto w-4/5`,
 * палитра destructive, опциональная кнопка «Повторить» (recoverable) либо
 * «Войти в гибрид заново» (`remote_auth_expired`).
 *
 * Две формы одного блока — потому что источников истины два:
 *  1. **живая ошибка** (`error`/`errorType`) — пришла событием `stream.error`
 *     этого клиента: у неё есть текст провайдера и LLM-тип, отсюда свой текст на
 *     тип, сырая подсказка и (для гибрида) повторный вход;
 *  2. **durable-проекция** (`stopReason`, ADR-118 §6) — плашка выводится из
 *     серверного исхода последнего хода (`status.last_turn.outcome === 'error'`).
 *     Событие до этого клиента могло не дойти вовсе (свежая вкладка, другое
 *     устройство без догона журнала) — тогда известна только причина остановки:
 *     ни текста провайдера, ни LLM-типа ошибки нет. Поэтому здесь один
 *     нейтральный заголовок (`chat.streamError.generic` — тот же текст, что у
 *     живой ошибки провайдера), «Повторить» — по `resumable` из общей таблицы
 *     причин (`lib/stopReason.ts`, паритет с серверным
 *     `RESUMABLE_TURN_ERROR_REASONS`), и **никакого** сырого текста/повторного
 *     входа: показывать нечего (ложная деталь хуже её отсутствия).
 */
export function StreamErrorPanel({
  error,
  errorType,
  stopReason,
  onRetry,
  onHybridLogin,
}: StreamErrorPanelProps) {
  const { t } = useI18n()

  // Форма выбирается по наличию живого типа ошибки: живая ошибка приоритетнее
  // durable-проекции (у неё больше данных), а без `errorType` плашка может быть
  // только durable.
  const durable = !errorType && !!stopReason

  // Локализованный текст вместо сырого сообщения провайдера.
  // `auth_error` — актуальный тип ядра, `auth` — legacy (старые ядра/гибрид).
  const text = durable
    ? t('chat.streamError.generic')
    : errorType === 'context_length'
      ? t('chat.streamError.contextLength')
      : errorType === 'auth_error' || errorType === 'auth'
        ? t('chat.streamError.authFailed')
        : errorType === 'remote_auth_expired'
          ? t('router.remote_auth_expired')
          : errorType === 'provider_disabled'
            ? t('chat.streamError.providerDisabled')
            : errorType === 'model_disabled'
              ? t('chat.streamError.modelDisabled')
              : t('chat.streamError.generic')

  const showRetry = durable
    // Durable-форма: «Повторить» осмыслен ровно у повторяемых причин (сбой
    // прогона); у лимитов и отказа кнопка вела бы к тому же пределу.
    ? (stopReason ? stopReasonInfo(stopReason).resumable : false) && !!onRetry
    : resolveStreamErrorAction(errorType ?? '') === 'retry' && !!onRetry
  const showHybridLogin = !durable && errorType === 'remote_auth_expired' && !!onHybridLogin

  // Сырой текст не показываем у локализованных без технической детали типов
  // (и в durable-форме его попросту нет).
  const showRawError = !durable
    && errorType !== 'context_length'
    && errorType !== 'auth_error'
    && errorType !== 'auth'
    && errorType !== 'remote_auth_expired'
    && errorType !== 'provider_disabled'
    && errorType !== 'model_disabled'

  return (
    <ComposerBanner
      variant="error"
      icon="error-warning"
      testId="stream-error-panel"
      title={text}
      action={showRetry ? (
        <button
          onClick={onRetry}
          className="shrink-0 rounded px-2 py-0.5 text-[0.6875rem] font-medium bg-destructive/15 text-destructive hover:bg-destructive/25 transition-colors"
        >
          {t('chat.streamError.retry')}
        </button>
      ) : showHybridLogin ? (
        <button
          onClick={onHybridLogin}
          className="shrink-0 rounded px-2 py-0.5 text-[0.6875rem] font-medium bg-destructive/15 text-destructive hover:bg-destructive/25 transition-colors"
        >
          {t('chat.streamError.hybridRelogin')}
        </button>
      ) : undefined}
    >
      {showRawError && error && (
        <span className="block truncate text-[0.625rem] text-muted-foreground" title={error}>
          {error}
        </span>
      )}
    </ComposerBanner>
  )
}
