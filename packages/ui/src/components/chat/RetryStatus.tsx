import { useEffect, useState } from 'react'
import { Icon } from '../icon/Icon'
import { useI18n } from '@/lib/i18n'
import { retryReasonKey } from '@/lib/streamErrors'
import { cn } from '@/lib/utils'
import type { StreamRetry } from '@/stores/chatStore'

/**
 * Обратный отсчёт до повторной попытки.
 *
 * Считается **от дедлайна** (`retryAt`, epoch ms), а не от длительности: остаток
 * = `retryAt - Date.now()`, тик раз в секунду. Поэтому перемонтирование
 * (переключение вкладки и обратно) продолжает отсчёт с реального остатка, а не
 * начинает его заново с полной паузы — именно это давало вечное «5→0» в блоке
 * `task` (репорт владельца).
 *
 * `retryAt` нет (старое ядро) — прежнее поведение от `retryInMs`: старт с полной
 * паузы и убывание до нуля. `expired` в этом режиме всегда `false`: без
 * дедлайна нельзя сказать, идёт ли повтор, и подменять текст было бы догадкой.
 */
export interface RetryCountdown {
  /** Секунд до попытки (0 — дедлайн прошёл или отсчёт дошёл до нуля). */
  secondsLeft: number
  /** Дедлайн прошёл, а повтора всё нет — плашка показывает «Повтор выполняется…». */
  expired: boolean
}

export function useRetryCountdown(retryAt: number | undefined, retryInMs: number): RetryCountdown {
  const [msLeft, setMsLeft] = useState(() =>
    retryAt != null ? Math.max(0, retryAt - Date.now()) : Math.max(0, retryInMs),
  )

  useEffect(() => {
    // Остаток считается заново от текущего времени (а не убыванием счётчика):
    // так перемонтирование и смена дедлайна дают правдивое значение.
    const tick = (): number =>
      retryAt != null ? Math.max(0, retryAt - Date.now()) : Math.max(0, retryInMs)
    // Пересчёт сразу при монтировании/смене дедлайна: значение из стора могло
    // устареть, пока блок был размонтирован.
    setMsLeft(tick())
    const timer = setInterval(() => {
      setMsLeft((prev) => {
        // Без дедлайна (старое ядро) — прежнее убывание от длительности.
        if (retryAt == null) return prev > 0 ? Math.max(0, prev - 1000) : 0
        return tick()
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [retryAt, retryInMs])

  return {
    secondsLeft: Math.ceil(msLeft / 1000),
    expired: retryAt != null && msLeft <= 0,
  }
}

/**
 * Плашка автоповтора: счётчик попыток + **причина** в строке, свёрнутые детали
 * (`<details>`) и кнопки-иконки «Повторить сейчас» / «Отменить».
 *
 * Место плашки — по матрице показа (docs/MESSAGE_FLOW.md §6.2): запрос не ушёл
 * провайдеру — в реплике, ответ уже начался — внизу блока ответа. Выбор якоря
 * делает `MessageList` (`segmentRetry`/`retryById`), компонент от места не
 * зависит.
 *
 * Что где:
 *   • строка — счётчик (`chat.retry.inProgress`) и локализованная причина по
 *     `errorType` (`retryReasonKey` — общий маппинг, не копия);
 *   • детали (`data-testid="retry-details"`, нативный `<details>` со стрелкой
 *     как в `ProcessesTab`/`DebugModal`) — тип ошибки, **сырой** ответ
 *     провайдера (`retry.error`; обфускацию делает ядро) и интервал повтора.
 *
 * Сырой текст провайдера живёт **только** в деталях: в строке он занимал бы
 * всю ширину ленты и дублировал причину техническим шумом.
 */
export function RetryStatus({
  retry,
  onRetryNow,
  onCancelRetry,
  className,
}: {
  retry: StreamRetry
  onRetryNow?: () => void
  onCancelRetry?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const { secondsLeft, expired } = useRetryCountdown(retry.retryAt, retry.retryInMs)
  /**
   * Причина — по типу ошибки из кадра `stream.retry` (или из durable
   * `activity.retry`).
   *
   * `t()` возвращает **сам ключ**, если перевода нет: en-словарь намеренно не
   * дублирует движковые ключи (`router.*` живут в `core/system-messages.ts`,
   * в en UI они деградируют на `content`). В плашке `content` нет — поэтому
   * фоллбек явный: сырой текст ошибки провайдера (ядро его уже обфусцировало).
   * Так EN-пользователь видит английский текст провайдера, а не `router.xxx`.
   */
  const reasonKey = retry.errorType ? retryReasonKey(retry.errorType) : null
  const translated = reasonKey ? t(reasonKey) : null
  const localizedReason = translated && translated !== reasonKey ? translated : null
  const reason = localizedReason ?? (retry.errorType ? retry.errorType : null) ?? null
  const intervalSec = Math.max(1, Math.ceil(retry.retryInMs / 1000))

  return (
    <div
      data-testid="retry-status"
      className={cn('mt-2 border-t border-status-warning/20 pt-1.5', className)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Icon name="refresh" className="size-3.5 shrink-0 text-status-warning" />
        <span className="text-xs text-status-warning">
          {/* Дедлайн прошёл, а нового кадра нет — повтор уже идёт: «через 0 с»
              было бы враньём (и висело бы вечно). Без `retryAt` (старое ядро)
              — прежний текст со счётчиком. */}
          {expired
            ? t('chat.retry.inFlight')
            : t('chat.retry.inProgress', {
                current: String(retry.attempt),
                max: String(retry.maxRetries),
                sec: String(secondsLeft),
              })}
        </span>
          {reason && (
            <span data-testid="retry-reason" className="min-w-0 text-xs text-muted-foreground">
              {localizedReason ?? retry.error ?? reason}
            </span>
          )}
        <div className="ml-auto flex items-center gap-1">
          <button
            onClick={onRetryNow}
            title={t('chat.retry.now')}
            className="rounded p-1 text-status-warning hover:bg-status-warning/10 transition-colors"
          >
            <Icon name="refresh" className="size-3.5" />
          </button>
          <button
            onClick={onCancelRetry}
            title={t('chat.retry.cancel')}
            className="rounded p-1 text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      </div>

      {/*
        Детали — нативный `<details>`: клавиатура и фокус «из коробки», состояние
        раскрытия локально и не требует стора. Стрелка: свёрнуто — вправо,
        раскрыто — вниз (`group-open:rotate-90`, как в `ProcessesTab`).
      */}
      <details className="group mt-0.5 min-w-0" data-testid="retry-details">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded text-[0.6875rem] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Icon
            name="arrow-right-s"
            className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
          />
          {t('chat.retry.details')}
        </summary>
        <div className="mt-1 space-y-0.5 text-[0.6875rem] text-muted-foreground">
          {reason && (
            <div data-testid="retry-details-type">
              {t('chat.retry.detailsType', { type: localizedReason ?? retry.error ?? retry.errorType ?? '' })}
            </div>
          )}
          {retry.error && retry.error !== localizedReason && (
            // Сырой ответ провайдера: `break-words` — иначе длинный JSON
            // распирает плашку по ширине ленты. Не дублируем его, если он уже
            // показан как причина (когда перевода нет — см. `localizedReason`).
            <div data-testid="retry-details-error" className="break-words">
              {t('chat.retry.detailsError', { error: retry.error })}
            </div>
          )}
          <div data-testid="retry-details-interval">
            {t('chat.retry.detailsInterval', { sec: String(intervalSec) })}
          </div>
        </div>
      </details>
    </div>
  )
}
