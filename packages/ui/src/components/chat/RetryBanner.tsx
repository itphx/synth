/**
 * Жёлтый баннер автоповтора над полем ввода (решение владельца 2026-12-05).
 *
 * Почему баннер, а не плашка в ленте: плашка жила «своей жизнью» — её якорь
 * (реплика до первого чанка / низ последнего сегмента после) зависел от того,
 * успел ли прийти контент, а сам якорь терялся при повторах (каждая попытка
 * открывает новый ход). Баннер над композером не привязан к ленте: он виден
 * всегда, независимо от прокрутки и от того, где сейчас сегмент ответа.
 *
 * Содержимое — ровно то, что было в плашке: одна строка (счётчик/«Повтор
 * выполняется…» + кнопки «Повторить сейчас»/«Отменить»), причина и техника —
 * в свёрнутом блоке «Детали» (`ComposerBanner.details`).
 */
import { useCallback } from 'react'
import { ComposerBanner } from './ComposerBanner'
import { Icon } from '../icon/Icon'
import { useI18n } from '@/lib/i18n'
import { useChatStore } from '@/stores/chatStore'
import { synthApi } from '@/lib/api/synthApi'
import { useNotification } from '@/hooks/useNotification'
import { retryReasonKey } from '@/lib/streamErrors'
import { useRetryCountdown } from '@/lib/retryCountdown'

export function RetryBanner({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const retry = useChatStore((s) => s.retryBySession[sessionId] || null)
  const setStreamRetry = useChatStore((s) => s.setStreamRetry)
  const { secondsLeft, expired } = useRetryCountdown(retry?.retryAt)

  const handleRetryNow = useCallback(async () => {
    try {
      await synthApi.retryQueueNow(sessionId)
      // Стрим снова «работает»: статус снимем по следующему кадру ретрая
      // (если снова упадёт) или по финалу хода.
      setStreamRetry(sessionId, null)
    } catch {
      notify({ text: t('chat.error.retryNow'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, setStreamRetry, notify, t])

  const handleCancelRetry = useCallback(async () => {
    try {
      await synthApi.cancelQueueRetry(sessionId)
      setStreamRetry(sessionId, null)
    } catch {
      notify({ text: t('chat.error.cancelRetry'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, setStreamRetry, notify, t])

  if (!retry) return null

  /**
   * Причина одной строкой: перевод по типу, иначе сырой ответ провайдера,
   * иначе идентификатор типа. `null` — причины нет (старое ядро).
   */
  const reasonKey = retry.errorType ? retryReasonKey(retry.errorType) : null
  const translated = reasonKey ? t(reasonKey) : null
  const localizedReason = translated && translated !== reasonKey ? translated : null
  const reasonText = localizedReason ?? retry.error ?? retry.errorType ?? null
  /** Показывать ли «Детали»: без причины и типа там нечего показывать. */
  const hasDetails = reasonText != null || !!retry.errorType

  // Дедлайн неизвестен (`retryAt` нет) — «повтор идёт»: длительность удалена
  // из контракта, выдумывать число нельзя.
  const title = expired || retry.retryAt == null
    ? t('chat.retry.inFlight')
    : t('chat.retry.inProgress', {
        current: String(retry.attempt),
        max: String(retry.maxRetries),
        sec: String(secondsLeft),
      })

  return (
    <ComposerBanner
      variant="warning"
      icon="refresh"
      testId="retry-banner"
      title={title}
      action={(
        <div className="flex items-center gap-1">
          <button
            onClick={handleRetryNow}
            title={t('chat.retry.now')}
            className="rounded p-1 text-status-notice hover:bg-status-notice/10 transition-colors"
          >
            <Icon name="refresh" className="size-3.5" />
          </button>
          <button
            onClick={handleCancelRetry}
            title={t('chat.retry.cancel')}
            className="rounded p-1 text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      )}
      detailsInline
      {...(hasDetails ? {
        details: {
          summary: t('chat.retry.details'),
          content: (
            <div className="space-y-0.5 text-[0.6875rem] text-muted-foreground">
              {reasonText && (
                <div data-testid="retry-reason" className="break-words">{reasonText}</div>
              )}
              {retry.errorType && (
                <div data-testid="retry-details-type">
                  {t('chat.retry.detailsType', { type: retry.errorType })}
                </div>
              )}
              {retry.error && retry.error !== reasonText && (
                <div data-testid="retry-details-error" className="break-words">
                  {t('chat.retry.detailsError', { error: retry.error })}
                </div>
              )}
            </div>
          ),
        },
      } : {})}
    />
  )
}
