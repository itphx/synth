import { useCallback, useRef, useState } from 'react'
import { synthApi } from '@/lib/api/synthApi'
import { useNotification } from '@/hooks/useNotification'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/**
 * ADR-149 (остаток п.1): **ручной повтор восстановления** после отказа
 * автовосстановления по бюджету.
 *
 * Один обработчик ответов на все точки UI (дочерняя сессия — плашка
 * `SubagentResumeBar`, основная — баннер в `ChatTab`, «Процессы» — карточка
 * прогона). Контракт сервера (`POST /sessions/:id/recovery/retry`):
 *
 * - `202 {status:'started'|'resumed'|'queued'}` — восстановление запущено:
 *   тост «Восстановление запущено» + перечитывание сессии/истории штатным
 *   путём (`onStarted`) — флаг бюджета сброшен, состояние хода обновилось;
 * - `200 {status:'nothing_to_resume'}` — восстанавливать нечего: **не ошибка**,
 *   информационный тост (кнопку человек нажал осознанно — молчать нельзя);
 * - `409 LOCKED` — сессия занята (идёт ход): тост «занята», бюджет не тронут;
 * - сеть/5xx — тост ошибки с текстом причины.
 *
 * Повторный вызов, пока запрос в полёте, игнорируется (кнопка disabled —
 * страховка для двойного клика и для гонки двух клиентов).
 */
export interface RecoveryRetryHandle {
  /** Идёт запрос: кнопка disabled, подпись «Восстановление…». */
  retrying: boolean
  /** Запустить ручной повтор восстановления сессии. */
  retry: () => Promise<void>
}

/**
 * @param sessionId сессия, чьё восстановление повторяем (дочерняя — цикл
 *   саб-агента, основная — продолжение хода/запуск процессора очереди).
 * @param onStarted перечитать сессию и историю после успешного запуска.
 */
export function useRecoveryRetry(
  sessionId: string,
  onStarted?: () => void | Promise<void>,
): RecoveryRetryHandle {
  const { t } = useI18n()
  const { notify } = useNotification()
  const [retrying, setRetrying] = useState(false)
  // Ref, а не только state: между кликом и перерисовкой `disabled` второй
  // клик успевает пройти, а лишний POST — не идемпотентная операция.
  const inFlight = useRef(false)

  const retry = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    setRetrying(true)
    try {
      const result = await synthApi.recoveryRetry(sessionId)
      if (result?.status === 'nothing_to_resume') {
        notify({
          text: t('chat.recovery.nothingToResume'),
          type: 'info',
          category: 'system',
          sessionId,
        })
        return
      }
      notify({
        text: t('chat.recovery.started'),
        type: 'success',
        category: 'system',
        sessionId,
      })
      // Перечитывание — вспомогательное: его сбой не отменяет уже запущенного
      // восстановления (тост «запущено» показан, состояние догонит шина).
      try {
        await onStarted?.()
      } catch {
        // см. комментарий выше
      }
    } catch (e) {
      // 409 — сессия занята ходом: не ошибка сети, а состояние (сервер не
      // сбросил бюджет, повтор возможен после завершения хода).
      const status = (e as { status?: number } | null)?.status
      const code = (e as { code?: string } | null)?.code
      if (status === 409 || code === 'LOCKED') {
        notify({
          text: t('chat.recovery.locked'),
          type: 'warning',
          category: 'system',
          sessionId,
        })
        return
      }
      notify({
        text: `${t('chat.recovery.error')}: ${(e as Error).message}`,
        type: 'error',
        category: 'system',
        sessionId,
      })
    } finally {
      inFlight.current = false
      setRetrying(false)
    }
  }, [sessionId, notify, t, onStarted])

  return { retrying, retry }
}

interface RecoveryRetryButtonProps {
  recovery: RecoveryRetryHandle
  /** Классы тона/размера — от вызывающей плашки (общий ритм `chat.css`). */
  className?: string
}

/**
 * Кнопка «Повторить восстановление» (ADR-149): подпись меняется на время
 * запроса, повторный запрос заблокирован. Показывается **только** при
 * исчерпанном бюджете — решение о показе принимает вызывающая сторона.
 */
export function RecoveryRetryButton({ recovery, className }: RecoveryRetryButtonProps) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      onClick={() => void recovery.retry()}
      disabled={recovery.retrying}
      data-testid="chat-recovery-retry"
      className={cn(
        'shrink-0 rounded px-2 py-0.5 text-[0.6875rem] font-medium transition-colors',
        'disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    >
      {recovery.retrying ? t('chat.recovery.retrying') : t('chat.recovery.retry')}
    </button>
  )
}
