import { useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import type { ChatAnchor, ChatAnchorStatus } from './useChatAnchors'

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])
/** Фильтр-инпут появляется, когда якорей больше этого порога. */
const FILTER_THRESHOLD = 20

export interface ChatNavigatorPanelProps {
  side: 'start' | 'end'
  anchors: ChatAnchor[]
  activeId: string | null
  truncated?: boolean
  hasOlder?: boolean
  onLoadOlder?: () => void | Promise<void>
  onSelect: (anchor: ChatAnchor) => void
  onClose: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  className?: string
}

function optionId(side: 'start' | 'end', anchorId: string): string {
  return `chat-nav-${side}-${anchorId.replace(/[^a-zA-Z0-9_-]/g, '-')}`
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

/**
 * Панель-поповер рейла: список якорей с превью, фильтром (при >20), догрузкой
 * старых и клавиатурой (↑↓/Home/End/Enter/Esc).
 */
export function ChatNavigatorPanel({
  side,
  anchors,
  activeId,
  truncated,
  hasOlder,
  onLoadOlder,
  onSelect,
  onClose,
  onMouseEnter,
  onMouseLeave,
  className,
}: ChatNavigatorPanelProps) {
  const { t } = useI18n()
  const isPrompts = side === 'end'
  const title = isPrompts ? t('chat.navigator.prompts') : t('chat.navigator.answers')
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(() => {
    const idx = anchors.findIndex((anchor) => anchor.id === activeId)
    return idx >= 0 ? idx : 0
  })
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const showFilter = anchors.length > FILTER_THRESHOLD
  const filtered = useMemo(() => {
    const query = filter.trim().toLowerCase()
    if (!query) return anchors
    return anchors.filter((anchor) => {
      const haystack = [anchor.preview, anchor.author, anchor.agentRole, anchor.model]
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [anchors, filter])

  // Смена фильтра/состава — сброс подсветки на начало списка.
  useEffect(() => {
    setHighlight(0)
  }, [filter, anchors])

  // Подсветка не должна выйти за пределы отфильтрованного списка.
  useEffect(() => {
    setHighlight((current) => Math.min(current, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  // Клавиатура панели: слушаем документ, чтобы работать и без фокуса в панели.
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
      if (filtered.length === 0) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlight((current) => Math.min(filtered.length - 1, current + 1))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlight((current) => Math.max(0, current - 1))
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        setHighlight(0)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        setHighlight(filtered.length - 1)
        return
      }
      if (event.key === 'Enter') {
        const anchor = filtered[highlight]
        if (anchor) {
          event.preventDefault()
          onSelect(anchor)
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [filtered, highlight, onClose, onSelect])

  // Подсвеченная строка — в видимую область списка.
  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-anchor-index="${highlight}"]`,
    )
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' })
    }
  }, [highlight])

  const activeOption = filtered[highlight]

  return (
    <div
      ref={panelRef}
      data-testid={isPrompts ? 'chat-navigator-panel-prompt' : 'chat-navigator-panel-answer'}
      className={cn(
        'pointer-events-auto flex max-h-[min(100%,24rem)] w-80 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg',
        className,
      )}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3 py-2 text-xs font-medium text-muted-foreground">
        <span>{title}</span>
        {truncated && (
          <span className="text-[11px] font-normal">
            {t('chat.navigator.truncated', { count: anchors.length })}
          </span>
        )}
      </div>

      {hasOlder && onLoadOlder && (
        <div className="border-b border-border/50 p-2">
          <button
            type="button"
            data-testid="chat-navigator-load-older"
            onClick={() => {
              void onLoadOlder()
            }}
            className="w-full rounded-md border border-border/60 bg-card px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {t('chat.navigator.loadOlder')}
          </button>
        </div>
      )}

      {showFilter && (
        <div className="border-b border-border/50 p-2">
          <input
            type="text"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('chat.navigator.filterPlaceholder')}
            aria-label={t('chat.navigator.filterPlaceholder')}
            data-testid="chat-navigator-filter"
            className="w-full rounded-md border border-border/60 bg-background px-2 py-1 text-xs outline-none focus:border-ring"
          />
        </div>
      )}

      <div
        ref={listRef}
        role="listbox"
        aria-label={title}
        aria-activedescendant={activeOption ? optionId(side, activeOption.id) : undefined}
        className="min-h-0 flex-1 overflow-y-auto py-1"
      >
        {filtered.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-muted-foreground">
            {t('chat.navigator.empty')}
          </div>
        ) : (
          filtered.map((anchor, index) => {
            const selected = anchor.id === activeId
            const highlighted = index === highlight
            return (
              <div
                key={anchor.id}
                id={optionId(side, anchor.id)}
                role="option"
                aria-selected={selected}
                data-anchor-id={anchor.id}
                data-anchor-index={index}
                data-highlighted={highlighted ? 'true' : undefined}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => onSelect(anchor)}
                className={cn(
                  'cursor-pointer px-3 py-1.5 text-xs',
                  highlighted && 'bg-accent',
                  selected && 'font-medium text-foreground',
                )}
              >
                <div className="truncate">{anchor.preview || '—'}</div>
                <div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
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
  )
}
