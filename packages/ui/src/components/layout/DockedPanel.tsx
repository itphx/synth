import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { PanelShell } from './PanelShell'

interface DockedPanelProps {
  side: 'left' | 'right'
  /** Уже порога `DOCK_FULL_WIDTH_MAX` — панель занимает экран, чат скрыт. */
  fullWidth: boolean
  onClose: () => void
  onTogglePin: () => void
  headerActions?: ReactNode
  children: ReactNode
}

/**
 * Ширина дока: на узком экране — весь экран (чат скрыт), иначе как у дровера.
 *
 * Вынесено из разметки, потому что jsdom не разбирает `min()` в inline-стиле и
 * ширину иначе не проверить тестом.
 */
export const dockPanelWidth = (fullWidth: boolean): string =>
  fullWidth ? '100%' : 'min(22.5rem, 86vw)'

/**
 * Закреплённая мобильная панель — **в потоке**, а не оверлеем: без backdrop и
 * без перехвата «назад»/Esc, чат остаётся рядом и продолжает жить. Ширина
 * повторяет дровер (`min(22.5rem, 86vw)`), чтобы переключение «док ↔ оверлей»
 * не меняло геометрию панели.
 */
export const DockedPanel: React.FC<DockedPanelProps> = ({
  side,
  fullWidth,
  onClose,
  onTogglePin,
  headerActions,
  children,
}) => {
  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col overflow-hidden bg-sidebar',
        side === 'left' ? 'border-r border-sidebar-border' : 'border-l border-sidebar-border'
      )}
      style={{
        width: dockPanelWidth(fullWidth),
        ...(fullWidth ? { minWidth: '100%' } : {}),
      }}
    >
      <PanelShell
        side={side}
        pinned
        onTogglePin={onTogglePin}
        onClose={onClose}
        headerActions={headerActions}
      >
        {children}
      </PanelShell>
    </aside>
  )
}
