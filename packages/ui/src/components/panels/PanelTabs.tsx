import { cn } from '@/lib/utils'
import { Icon, type IconName } from '@/components/icon/Icon'
import { useI18n } from '@/lib/i18n'

export interface PanelTabItem {
  id: string
  icon: IconName
  labelKey: string
}

interface PanelTabsProps {
  tabs: readonly PanelTabItem[]
  activeId: string
  onSelect: (id: string) => void
  /** Подписи не влезают — остаются только иконки (см. `useAdaptiveIcons`). */
  iconsOnly: boolean
  isDisabled?: (tab: PanelTabItem) => boolean
  /** Подсказка кнопки; по умолчанию — подпись вкладки. */
  titleFor?: (tab: PanelTabItem, disabled: boolean) => string
}

/**
 * Единственный переключатель вкладок панели — общий для левой и правой.
 *
 * Разметка и классы живут здесь, а не в каждой панели: две копии уже разъехались
 * (правая панель вешала `data-tab-id` и на телефоне получала 36px вместо 28px —
 * правило высоты написано для центральных вкладок). Поэтому атрибут свой —
 * `data-panel-tab`, и высоту тач-таргета задаёт отдельное правило в `index.css`.
 */
export function PanelTabs({
  tabs,
  activeId,
  onSelect,
  iconsOnly,
  isDisabled,
  titleFor,
}: PanelTabsProps) {
  const { t } = useI18n()

  return (
    <div data-tab-row className="flex w-full rounded-lg border border-sidebar-border overflow-hidden">
      {tabs.map((tab) => {
        const active = activeId === tab.id
        const disabled = isDisabled?.(tab) ?? false
        const label = t(tab.labelKey)
        return (
          <button
            key={tab.id}
            onClick={() => {
              if (disabled) return
              onSelect(tab.id)
            }}
            disabled={disabled}
            aria-disabled={disabled || undefined}
            title={titleFor ? titleFor(tab, disabled) : label}
            data-compact
            data-panel-tab={tab.id}
            className={cn(
              'flex flex-1 items-center justify-center gap-1.5 py-1.5 text-xs transition-colors',
              'border-r border-sidebar-border last:border-r-0',
              iconsOnly ? 'min-w-0 px-2' : 'min-w-[4.5rem] px-3',
              active
                ? 'bg-primary/15 text-foreground'
                : disabled
                  ? 'text-muted-foreground cursor-default opacity-50'
                  : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground'
            )}
          >
            <Icon name={tab.icon} className="h-4 w-4 shrink-0" />
            {!iconsOnly && (
              <span data-tab-label className="truncate">
                {label}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
