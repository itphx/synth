import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import type { ChatAnchor, ChatAnchorStatus } from './useChatAnchors'

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])
/** Сколько сообщений окна показывается выше и ниже центрального (якорь на курсоре). */
export const CHAT_NAV_WINDOW_RADIUS = 3
/** Вертикальный отступ окна от края области чата при прижатии (px). */
const EDGE_PAD_PX = 8

export interface ChatNavigatorPanelProps {
  side: 'start' | 'end'
  anchors: ChatAnchor[]
  /** Якорь в центре окна — на который наведён курсор на шкале (или выбран с клавиатуры). */
  centerId: string | null
  /** Координата курсора по вертикали относительно области чата (px). */
  anchorY: number
  truncated?: boolean
  hasOlder?: boolean
  onLoadOlder?: () => void | Promise<void>
  onSelect: (anchor: ChatAnchor) => void
  /** Смена центра окна с клавиатуры (↑↓/Home/End). */
  onCenterChange?: (anchor: ChatAnchor) => void
  onClose: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  /** Горизонтальная привязка окна (`left`/`right`) — задаёт слой. */
  style?: CSSProperties
  className?: string
}

function statusLabel(status: ChatAnchorStatus, t: (key: string) => string): string {
  if (status === 'error') return t('chat.navigator.status.error')
  if (status === 'limit') return t('chat.navigator.status.limit')
  if (status === 'stopped') return t('chat.navigator.status.stopped')
  return ''
}

function statusClass(status: ChatAnchorStatus): string {
  if (status === 'error') return 'text-destructive'
  if (status === 'limit') return 'text-status-warning'
  return 'text-muted-foreground'
}

/** Текст тултипа окна: для промпта — «автор: текст», для ответа — текст. */
function tooltipText(anchor: ChatAnchor, isPrompts: boolean): string {
  const text = anchor.text || anchor.preview
  return isPrompts && anchor.author ? `${anchor.author}: ${text}` : text
}

/**
 * Окно шкалы ленты: показывается на уровне курсора; в центре — сообщение, на
 * полоску которого наведён курсор (или выбранное с клавиатуры), выше и ниже по
 * `CHAT_NAV_WINDOW_RADIUS` соседей (если есть — у краёв окно короче).
 * Тултип с полным текстом — при наведении на сообщение в окне (не на полоску).
 */
export function ChatNavigatorPanel({
  side,
  anchors,
  centerId,
  anchorY,
  truncated,
  hasOlder,
  onLoadOlder,
  onSelect,
  onCenterChange,
  onClose,
  onMouseEnter,
  onMouseLeave,
  style,
  className,
}: ChatNavigatorPanelProps) {
  const { t } = useI18n()
  const isPrompts = side === 'end'
  const title = isPrompts ? t('chat.navigator.prompts') : t('chat.navigator.answers')
  const panelRef = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(anchorY)
  const [hover, setHover] = useState<{ index: number; centerY: number } | null>(null)

  const centerIndex = (() => {
    if (centerId) {
      const index = anchors.findIndex((anchor) => anchor.id === centerId)
      if (index >= 0) return index
    }
    return anchors.length - 1
  })()
  const centerAnchor = anchors[centerIndex]
  const windowStart = Math.max(0, centerIndex - CHAT_NAV_WINDOW_RADIUS)
  const windowEnd = Math.min(anchors.length, centerIndex + CHAT_NAV_WINDOW_RADIUS + 1)
  const windowAnchors = anchors.slice(windowStart, windowEnd)

  // Окно — на уровне курсора: строка-центр (сообщение под курсором) на `anchorY`,
  // с прижатием к краям области чата (шапка окна выше центра не учитывается).
  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return
    const host = (el.offsetParent as HTMLElement | null) ?? null
    const hostHeight = host?.clientHeight ?? 0
    const panelHeight = el.offsetHeight ?? 0
    if (hostHeight <= 0 || panelHeight <= 0) {
      setTop(anchorY)
      return
    }
    const centerRow = el.querySelector<HTMLElement>('[data-center="true"]')
    const panelRect = el.getBoundingClientRect()
    const rowRect = centerRow?.getBoundingClientRect()
    const rowCenter = rowRect ? rowRect.top - panelRect.top + rowRect.height / 2 : panelHeight / 2
    const desired = anchorY - rowCenter
    const max = Math.max(EDGE_PAD_PX, hostHeight - panelHeight - EDGE_PAD_PX)
    setTop(Math.min(Math.max(desired, EDGE_PAD_PX), max))
  }, [anchorY, windowAnchors.length, centerIndex, side])

  // Центр сменился — наведение на строку сбрасываем (тултип — про свою строку).
  useEffect(() => {
    setHover(null)
  }, [centerIndex, anchors])

  // Клавиатура окна: слушаем документ, чтобы работать и без фокуса в окне.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      const editable =
        !!target && (target.isContentEditable || EDITABLE_TAGS.has(target.tagName))
      if (editable && !panelRef.current?.contains(target)) return

      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (anchors.length === 0) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const next = anchors[Math.min(anchors.length - 1, Math.max(0, centerIndex + delta))]
        if (next && next.id !== centerAnchor?.id) onCenterChange?.(next)
        return
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault()
        const next = event.key === 'Home' ? anchors[0] : anchors[anchors.length - 1]
        if (next && next.id !== centerAnchor?.id) onCenterChange?.(next)
        return
      }
      if (event.key === 'Enter') {
        if (centerAnchor) {
          event.preventDefault()
          onSelect(centerAnchor)
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [anchors, centerAnchor, centerIndex, onCenterChange, onClose, onSelect])

  const hoverAnchor = hover ? anchors[hover.index] : null

  return (
    <div
      ref={panelRef}
      data-testid={isPrompts ? 'chat-navigator-panel-prompt' : 'chat-navigator-panel-answer'}
      className={cn('pointer-events-auto absolute w-80', className)}
      style={{ ...style, top }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg">
        <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3 py-2 text-xs font-medium text-muted-foreground">
          <span>{title}</span>
          <span className="flex items-center gap-2 text-[11px] font-normal">
            {truncated && (
              <span>{t('chat.navigator.truncated', { count: anchors.length })}</span>
            )}
            {hasOlder && onLoadOlder && (
              <button
                type="button"
                data-testid="chat-navigator-load-older"
                onClick={() => {
                  void onLoadOlder()
                }}
                className="rounded border border-border/60 px-1.5 py-0.5 transition-colors hover:bg-accent hover:text-foreground"
              >
                {t('chat.navigator.loadOlder')}
              </button>
            )}
          </span>
        </div>

        <div
          role="listbox"
          aria-label={title}
          className="py-1"
          onMouseLeave={() => setHover(null)}
        >
          {windowAnchors.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {t('chat.navigator.empty')}
            </div>
          ) : (
            windowAnchors.map((anchor, offset) => {
              const index = windowStart + offset
              const isCenter = index === centerIndex
              return (
                <div
                  key={anchor.id}
                  role="option"
                  aria-selected={isCenter}
                  data-anchor-id={anchor.id}
                  data-anchor-index={index}
                  data-center={isCenter ? 'true' : undefined}
                  onClick={() => onSelect(anchor)}
                  onMouseEnter={(event) => {
                    const panelRect = panelRef.current?.getBoundingClientRect()
                    const rowRect = event.currentTarget.getBoundingClientRect()
                    const centerY = panelRect ? rowRect.top - panelRect.top + rowRect.height / 2 : 0
                    setHover({ index, centerY })
                  }}
                  className={cn(
                    'flex h-12 cursor-pointer flex-col justify-center gap-0.5 px-3',
                    isCenter && 'bg-accent',
                  )}
                >
                  <div className="truncate text-xs">{anchor.preview || '—'}</div>
                  <div className="flex items-center gap-2 truncate text-[11px] text-muted-foreground">
                    {isPrompts ? (
                      anchor.author ? (
                        <span title={t('chat.navigator.author')}>{anchor.author}</span>
                      ) : null
                    ) : (
                      <>
                        {anchor.agentRole && <span>{anchor.agentRole}</span>}
                        {anchor.model && <span>{anchor.model}</span>}
                        {anchor.status && anchor.status !== 'streaming' && (
                          <span className={statusClass(anchor.status)}>
                            {statusLabel(anchor.status, t)}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>

      {hoverAnchor && (
        <div
          data-testid="chat-navigator-tooltip"
          role="tooltip"
          className={cn(
            'pointer-events-none absolute z-20 w-max max-w-[20rem] rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs break-words text-popover-foreground shadow-lg',
            isPrompts ? 'right-full mr-2' : 'left-full ml-2',
          )}
          style={{ top: hover?.centerY ?? 0, transform: 'translateY(-50%)' }}
        >
          {tooltipText(hoverAnchor, isPrompts)}
        </div>
      )}
    </div>
  )
}
