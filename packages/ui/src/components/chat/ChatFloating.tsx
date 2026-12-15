// ChatFloating: плавающие кнопки ленты — кнопка «Вниз» и «Терминал».
//
// Класс круглой кнопки — один на обе: раньше он жил в двух компонентах и
// разъехался (`pointer-coarse:p-2.5` был только у терминала, и на телефоне
// кнопки были разного размера — 38 против 34px). Позицию (absolute/bottom/
// left) каждая кнопка задаёт сама — она у них разная по замыслу: «Вниз» у
// нижнего края ленты, «Терминал» ровно над ней.

import type { ComponentPropsWithoutRef, ReactNode } from 'react'

import { cn } from '@/lib/utils'

/**
 * Визуальный класс круглой плавающей кнопки — один на обе кнопки ленты.
 *
 * `pointer-coarse:p-2.5` — крупнее тач-таргет на грубом указателе, поэтому
 * размер кнопки зависит от зоны устройства; позиционирование сюда не входит
 * (его задаёт конкретная кнопка).
 */
export const CHAT_FLOATING_BUTTON_CLASS =
  'pointer-events-auto flex items-center justify-center rounded-full border border-border bg-card p-2 pointer-coarse:p-2.5 text-muted-foreground shadow-md transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring animate-in fade-in slide-in-from-bottom-2'

interface ChatFloatingButtonProps extends Omit<ComponentPropsWithoutRef<'button'>, 'type'> {
  children: ReactNode
}

/** Круглая плавающая кнопка ленты чата (общий вид для «Вниз» и «Терминал»). */
export function ChatFloatingButton({ className, children, ...rest }: ChatFloatingButtonProps) {
  return (
    <button type="button" {...rest} className={cn(CHAT_FLOATING_BUTTON_CLASS, className)}>
      {children}
    </button>
  )
}
