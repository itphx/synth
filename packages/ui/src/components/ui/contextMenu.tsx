import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Icon } from '@/components/icon/Icon'
import type { IconName } from '@/components/icon/icons'
import { cn } from '@/lib/utils'
import { useBackClose } from '@/hooks/useBackClose'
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
  /** Доступное имя меню (`aria-label` контейнера) — для скринридеров. */
  ariaLabel?: string
}

/** Отступ меню от края вьюпорта при клампинге. */
const VIEWPORT_MARGIN = 8

/** Активные (не `disabled`) пункты меню в порядке разметки. */
function enabledMenuItems(menu: HTMLElement | null): HTMLButtonElement[] {
  if (!menu) return []
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(
    (button) => !button.disabled,
  )
}

/**
 * Контекстное меню, позиционируемое по курсору (правый клик в любом месте —
 * вкладки, строки списка и т.п.). Переиспользуемый компонент: место открытия
 * задаёт координаты, содержимое — список пунктов (`ContextMenuItem`/`'separator'`).
 *
 * Рендерится порталом в `document.body` (в мобильном дровере меню иначе
 * обрезается/перекрывается стеком контейнера). Закрывается по Escape, по
 * нажатию вне меню, по прокрутке, resize/blur окна и системной кнопкой «назад»
 * (`useBackClose`); у края вьюпорта сдвигается внутрь. Фокус при открытии —
 * на первый активный пункт, при закрытии возвращается на прежний элемент.
 */
export const CursorMenu: React.FC<CursorMenuProps> = ({
  x,
  y,
  items,
  onClose,
  testId,
  ariaLabel,
}) => {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const onCloseRef = useRef(onClose)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const skipFocusRestoreRef = useRef(false)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const closeStable = useCallback(() => onCloseRef.current(), [])
  // Аппаратная кнопка «назад» (Android/PWA) закрывает меню, а не уводит по истории.
  useBackClose(true, closeStable)

  // Клампинг к вьюпорту; пересчёт при смене координат/состава и размера меню.
  useLayoutEffect(() => {
    const update = () => {
      const el = ref.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN)
      const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN)
      setPos({
        left: Math.max(VIEWPORT_MARGIN, Math.min(x, maxLeft)),
        top: Math.max(VIEWPORT_MARGIN, Math.min(y, maxTop)),
      })
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [x, y, items.length])

  // Фокус при открытии — на первый активный пункт (или на контейнер), при
  // закрытии — обратно на элемент, который был в фокусе до открытия.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    previousFocusRef.current = prev
    const first = enabledMenuItems(ref.current)[0]
    if (first) first.focus()
    else ref.current?.focus()
    return () => {
      if (skipFocusRestoreRef.current) return
      const prevEl = previousFocusRef.current
      if (prevEl && prevEl !== document.body && document.contains(prevEl)) {
        prevEl.focus()
      }
    }
  }, [])

  // Закрытие: Escape, указатель вне меню, прокрутка, resize и blur окна.
  useEffect(() => {
    const close = () => onCloseRef.current()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) close()
    }
    const onOutsideDown = (e: Event) => {
      const target = e.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('[data-cursor-menu]')) {
        return
      }
      close()
    }
    const onScroll = (e: Event) => {
      const target = e.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('[data-cursor-menu]')) {
        return
      }
      close()
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onOutsideDown)
    document.addEventListener('mousedown', onOutsideDown)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onOutsideDown)
      document.removeEventListener('mousedown', onOutsideDown)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCloseRef.current()
      return
    }
    if (e.key === 'Tab') {
      // Меню не запирает фокус: Tab закрывает его и передаёт фокус дальше,
      // поэтому возврат фокуса на инициатора здесь не делаем.
      skipFocusRestoreRef.current = true
      onCloseRef.current()
      return
    }
    const enabled = enabledMenuItems(ref.current)
    if (enabled.length === 0) return
    const current = document.activeElement as HTMLElement | null
    const index = current ? enabled.indexOf(current as HTMLButtonElement) : -1
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      enabled[index < 0 ? 0 : (index + 1) % enabled.length]!.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      enabled[index < 0 ? enabled.length - 1 : (index - 1 + enabled.length) % enabled.length]!.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      enabled[0]!.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      enabled[enabled.length - 1]!.focus()
    }
  }

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={ariaLabel}
      data-cursor-menu
      data-testid={testId}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      // Меню — портал в `body`, но в React-дереве остаётся потомком триггера
      // (строка дерева, вкладка): клик по разделителю или padding меню иначе
      // всплывал бы в `onClick` строки/вкладки (активация под открытым меню).
      // `pointerdown`/`mousedown` не трогаем — на них «закрытие по клику вне».
      onClick={(e) => e.stopPropagation()}
      className="fixed z-50 min-w-[11.25rem] rounded-xl bg-popover text-popover-foreground p-1 ring-1 ring-foreground/10 shadow-lg outline-none"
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
            aria-disabled={item.disabled ? 'true' : undefined}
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
    </div>,
    document.body,
  )
}
