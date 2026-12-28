import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Icon } from '@/components/icon/Icon'
import type { IconName } from '@/components/icon/icons'
import { cn } from '@/lib/utils'
import { Divider } from '@/components/ui/Divider'

export interface ContextMenuItem {
  label: string
  icon?: IconName
  onClick: () => void
  destructive?: boolean
  disabled?: boolean
}

export type ContextMenuEntry = ContextMenuItem | 'separator'

interface ContextMenuProps {
  trigger: React.ReactNode
  items: ContextMenuEntry[]
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  trigger,
  items,
  align = 'end',
  sideOffset = 4,
  open,
  onOpenChange,
}) => {
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <PopoverPrimitive.Trigger asChild>
        {trigger}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
          className={cn(
            'z-50 min-w-[11.25rem] rounded-xl bg-popover text-popover-foreground p-1 ring-1 ring-foreground/10 shadow-lg',
          )}
        >
          {items.map((item, index) => {
            if (item === 'separator') {
              return <Divider key={`sep-${index}`} tone="raised" className="mx-2 my-1" />
            }
            return (
              <PopoverPrimitive.Close key={item.label + index} asChild>
                <button
                  // Radix Popover порталит контент в body, но React-события всё равно
                  // всплывают по дереву компонентов до родителя-триггера (например,
                  // строки дерева). Без stopPropagation клик по пункту меню вызывал
                  // onClick строки: на мобильном это закрывало левый дровер (openTab
                  // сбрасывает mobileLeftOpen), на десктопе — открывало вкладку сессии.
                  onClick={(e) => { e.stopPropagation(); item.onClick() }}
                  disabled={item.disabled}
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
              </PopoverPrimitive.Close>
            )
          })}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}

export const ContextMenuSep = () => 'separator'

export interface CursorMenuProps {
  /** Координаты курсора (clientX/clientY) в момент открытия меню. */
  x: number
  y: number
  items: ContextMenuEntry[]
  onClose: () => void
  /** Необязательный data-testid для поиска в тестах. */
  testId?: string
}

/**
 * Контекстное меню, позиционируемое по курсору (правый клик в любом месте —
 * вкладки, строки списка и т.п.). Переиспользуемый компонент: место открытия
 * задаёт координаты, содержимое — список пунктов (`ContextMenuItem`/`'separator'`).
 * Закрывается по Escape и по нажатию вне меню; у края вьюпорта сдвигается
 * внутрь, чтобы не обрезаться.
 */
export const CursorMenu: React.FC<CursorMenuProps> = ({ x, y, items, onClose, testId }) => {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))
    setPos({ left, top })
  }, [x, y, items.length])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-cursor-menu]')) return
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
      ref={ref}
      role="menu"
      data-cursor-menu
      data-testid={testId}
      className="fixed z-50 min-w-[11.25rem] rounded-xl bg-popover text-popover-foreground p-1 ring-1 ring-foreground/10 shadow-lg"
      style={{ left: pos.left, top: pos.top }}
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
