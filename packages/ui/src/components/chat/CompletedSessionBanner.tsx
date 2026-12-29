import { useAuthStore } from '@/stores/authStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { Icon } from '@/components/icon/Icon'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { isArchived } from '@/lib/archive'

/**
 * PROP-154 (Ф3): плашка «сессия завершена» над композером (рядом с плашкой
 * «Обработка остановлена» из `chat-composer-zone`). Показывается, когда у
 * открытой сессии `completed_at` не null: «Вы» если отметку поставил текущий
 * пользователь (`completed_by` === id из authStore), иначе имя отметившего
 * (фолбэк — id, каталога имён в UI нет). Кнопка «Снять отметку» —
 * `POST /sessions/:id/complete {completed:false}` → merge ответа в sessionsStore.
 */
export function CompletedSessionBanner({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const session = useSessionsStore(s => s.sessions.find(x => x.id === sessionId))
  const currentUserId = useAuthStore(s => s.user?.id ?? null)
  const completedAt = session?.completed_at
  if (!completedAt) return null

  const isOwn = session.completed_by === currentUserId
  const text = isOwn
    ? t('chat.completedBanner.you')
    : t('chat.completedBanner.user', { name: session.completed_by ?? '' })
  /**
   * PROP-154: архивная сессия — только чтение: снятие отметки (`POST /complete`)
   * ответило бы `409 SESSION_ARCHIVED`. Сама плашка остаётся (она сообщает, кто
   * и когда отметил), кнопка действия — нет.
   */
  const archived = isArchived(session)

  const clear = () => {
    if (archived) return
    // Исход не важен: плашка гаснет сама — запись в сторе обновляется ответом
    // сервера (при отказе остаётся как есть).
    void useSessionsStore.getState().completeSession(sessionId, false)
  }

  return (
    <div
      data-testid="chat-completed-banner"
      className={cn(
        'mx-auto w-4/5 rounded-lg border border-status-success/20 bg-status-success/5',
        'flex items-center gap-2 px-3 py-1.5',
      )}
    >
      <Icon name="check" className="size-3.5 shrink-0 text-status-success" />
      <span className="min-w-0 flex-1 text-xs text-status-success">{text}</span>
      {!archived && (
        <button
          type="button"
          onClick={clear}
          data-testid="chat-completed-banner-clear"
          className="shrink-0 rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
        >
          {t('chat.completedBanner.clear')}
        </button>
      )}
    </div>
  )
}
