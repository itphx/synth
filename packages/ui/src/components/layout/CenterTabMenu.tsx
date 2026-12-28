import { useEffect } from 'react'
import { Icon } from '../icon/Icon'
import type { ContextMenuItem } from '../ui/contextMenu'
import { cn } from '@/lib/utils'

export type CenterTabMenuEntry = ContextMenuItem | 'separator'

interface CenterTabMenuProps {
  x: number
  y: number
  items: CenterTabMenuEntry[]
  onClose: () => void
}

/**
 * Контекстное меню вкладки центра (правый клик): позиционируется по курсору.
 * Закрывается по Escape и клику вне меню.
 */
export function CenterTabMenu({ x, y, items, onClose }: CenterTabMenuProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-center-tab-menu]')) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  return (
    <div
      data-center-tab-menu
      role="menu"
      className="fixed z-50 min-w-[11.25rem] rounded-xl bg-popover text-popover-foreground p-1 ring-1 ring-foreground/10 shadow-lg"
      style={{ left: x, top: y }}
    >
      {items.map((item, index) => {
        if (item === 'separator') {
          return <div key={`sep-${index}`} className="mx-2 my-1 h-px bg-border" />
        }
        return (
          <button
            key={item.label + index}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={(e) => {
              e.stopPropagation()
              onClose()
              item.onClick()
            }}
            className={cn(
              'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-left outline-none transition-colors',
              '[&>svg]:size-3.5',
              item.destructive
                ? 'text-status-error hover:bg-status-error/15 focus:bg-status-error/15'
                : 'text-popover-foreground hover:bg-interactive-hover focus:bg-interactive-hover',
              item.disabled && 'opacity-50 pointer-events-none',
            )}
          >
            {item.icon && <Icon name={item.icon} />}
            <span>{item.label}</span>
          </button>
        )
      })}
    </div>
  )
}
