import React, { useEffect } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useBackClose } from '@/hooks/useBackClose'
import { PanelShell } from './PanelShell'

interface MobileDrawerProps {
  side: 'left' | 'right'
  open: boolean
  onClose: () => void
  /** Панель закреплена — оверлей не перехватывает «назад»/Esc (док закрывают крестиком). */
  pinned: boolean
  onTogglePin: () => void
  children: React.ReactNode
  headerActions?: React.ReactNode
}

/**
 * Оверлей-дровер для phone/tablet зоны. Содержимое панели (LeftPanel/RightPanel)
 * переиспользуется как есть; дровер добавляет фиксированную обёртку с backdrop,
 * slide-in по стороне, закрытием по Esc/клику на backdrop.
 */
export const MobileDrawer: React.FC<MobileDrawerProps> = ({
  side,
  open,
  onClose,
  pinned,
  onTogglePin,
  children,
  headerActions,
}) => {
  const { t } = useI18n()

  // Кнопка «назад» закрывает дровер так же, как Esc и клик по backdrop.
  // Закреплённую панель «назад» не закрывает: она часть раскладки, а не оверлей.
  useBackClose(open && !pinned, onClose)

  useEffect(() => {
    if (!open || pinned) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, pinned, onClose])

  const hideLabel = side === 'left' ? t('header.hideLeftPanel') : t('header.hideRightPanel')

  return (
    <div
      className={cn(
        'mobile-drawer-root',
        side === 'left' ? 'mobile-drawer-left' : 'mobile-drawer-right',
        open && 'mobile-drawer-open'
      )}
      inert={!open}
    >
      <div className="mobile-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="mobile-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label={hideLabel}
      >
        <PanelShell
          side={side}
          pinned={pinned}
          onTogglePin={onTogglePin}
          onClose={onClose}
          headerActions={headerActions}
          insetTop
        >
          {children}
        </PanelShell>
      </aside>
    </div>
  )
}
