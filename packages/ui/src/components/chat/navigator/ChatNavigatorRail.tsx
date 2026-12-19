import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import type { ChatAnchor } from './useChatAnchors'

export interface ChatNavigatorRailProps {
  /** `end` — правый рейл (промпты), `start` — левый (ответы). */
  side: 'start' | 'end'
  anchors: ChatAnchor[]
  activeId: string | null
  onSelect: (anchor: ChatAnchor) => void
  /** Клик по колонке — открыть/закрыть панель. */
  onOpenPanel: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}

/** Свой автор? В standalone свои реплики приходят как `local`/`user`. */
function isOwnAuthor(author?: string): boolean {
  if (!author) return true
  const normalized = author.trim().toLowerCase()
  if (normalized === 'local' || normalized === 'user') return true
  const username = useAuthStore.getState().user?.username
  return (
    typeof username === 'string' &&
    username.length > 0 &&
    normalized === username.toLowerCase()
  )
}

function promptBarClass(anchor: ChatAnchor, active: boolean): string {
  const own = isOwnAuthor(anchor.author)
  return cn(own ? 'opacity-100' : 'opacity-45', active && 'opacity-100')
}

function answerBarClass(anchor: ChatAnchor, active: boolean): string {
  if (anchor.status === 'error') return 'bg-destructive'
  if (anchor.status === 'limit') return 'bg-status-warning'
  if (anchor.status === 'stopped') return 'bg-muted-foreground/30'
  return active ? 'bg-muted-foreground' : 'bg-muted-foreground/40'
}

/**
 * Один рейл-минимап: вертикальная колонка полосок, пропорциональных длине
 * блоков. Полоски — кнопки: клик прокручивает ленту к якорю.
 */
export function ChatNavigatorRail({
  side,
  anchors,
  activeId,
  onSelect,
  onOpenPanel,
  onMouseEnter,
  onMouseLeave,
}: ChatNavigatorRailProps) {
  const { t } = useI18n()
  const isPrompts = side === 'end'
  const label = isPrompts ? t('chat.navigator.promptsRail') : t('chat.navigator.answersRail')

  return (
    <div
      role="navigation"
      aria-label={label}
      data-testid={isPrompts ? 'chat-navigator-rail-prompt' : 'chat-navigator-rail-answer'}
      className={cn(
        'pointer-events-auto flex h-full w-4 flex-col gap-[2px] overflow-hidden',
        isPrompts ? 'items-end' : 'items-start',
      )}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={onOpenPanel}
    >
      {anchors.map((anchor) => {
        const active = anchor.id === activeId
        return (
          <button
            key={anchor.id}
            type="button"
            data-anchor-id={anchor.id}
            data-active={active ? 'true' : undefined}
            aria-label={anchor.preview || label}
            title={
              isPrompts && anchor.author
                ? `${anchor.author}: ${anchor.preview}`
                : anchor.preview
            }
            onClick={(event) => {
              event.stopPropagation()
              onSelect(anchor)
            }}
            className={cn(
              'block shrink-0 rounded-full transition-[width,background-color,opacity]',
              active ? 'w-4' : 'w-3',
              isPrompts ? promptBarClass(anchor, active) : answerBarClass(anchor, active),
            )}
            style={{
              flexGrow: anchor.weight,
              flexBasis: 0,
              minHeight: 2,
              ...(isPrompts && anchor.color ? { backgroundColor: anchor.color } : {}),
            }}
          />
        )
      })}
    </div>
  )
}
