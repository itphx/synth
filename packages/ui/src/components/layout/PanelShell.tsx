import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Icon } from '../icon/Icon'
import { useI18n } from '@/lib/i18n'
import { PanelHeaderTitle } from './PanelHeaderTitle'
import { RightPanelSessionCaption } from './RightPanelSessionCaption'

interface PanelShellProps {
  side: 'left' | 'right'
  pinned: boolean
  onTogglePin: () => void
  onClose: () => void
  headerActions?: ReactNode
  /** Отступ safe-area сверху нужен только оверлею-дроверу (док живёт внутри уже отступленного контейнера). */
  insetTop?: boolean
  children: ReactNode
}

/**
 * Общая оболочка мобильной панели: шапка (закрыть/закрепить + действия вкладки)
 * и тело. Одна на дровер и док — иначе у двух представлений одной панели
 * разъезжаются кнопки и отступы.
 */
export const PanelShell: React.FC<PanelShellProps> = ({
  side,
  pinned,
  onTogglePin,
  onClose,
  headerActions,
  insetTop,
  children,
}) => {
  const { t } = useI18n()

  const hideLabel = side === 'left' ? t('header.hideLeftPanel') : t('header.hideRightPanel')
  const pinLabel = pinned ? t('header.unpinPanel') : t('header.pinPanel')

  const closeButton = (
    <button
      onClick={onClose}
      className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
      title={hideLabel}
    >
      <Icon name="close" className="h-5 w-5" />
    </button>
  )
  const pinButton = (
    <button
      onClick={onTogglePin}
      aria-pressed={pinned}
      className={cn(
        'rounded-lg p-2 transition-colors hover:bg-interactive-hover',
        pinned ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
      )}
      title={pinLabel}
    >
      <Icon name="pushpin" className="h-5 w-5" />
    </button>
  )

  return (
    <>
      <div
        className={cn(
          'flex shrink-0 items-center gap-1 border-b border-sidebar-border px-2',
          insetTop && 'pt-safe',
        )}
      >
        {/* «Закрыть» всегда в наружном углу панели, «закрепить» — ближе к
            середине: у левой панели угол левый (порядок close→pin), у правой —
            правый, поэтому там кнопки идут наоборот (pin→close). Имя открытой
            вкладки — между кнопками и действиями вкладки (ADR-166 §3). */}
        {side === 'right' ? (
          <>
            <PanelHeaderTitle side="right" />
            <RightPanelSessionCaption />
            {headerActions}
            {pinButton}
            {closeButton}
          </>
        ) : (
          <>
            {closeButton}
            {pinButton}
            <PanelHeaderTitle side="left" />
            {headerActions}
          </>
        )}
      </div>
      <div className="flex flex-col flex-1 overflow-hidden pb-safe">{children}</div>
    </>
  )
}
