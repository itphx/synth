// Верхняя полоса секции в полноэкранном режиме (вместо шапки вкладок):
// иконка и название активной вкладки + кнопка сворачивания.

import { useMemo } from 'react'

import { useI18n } from '@/lib/i18n'
import { useAddonUiCatalog } from '@/hooks/useAddonUiCatalog'
import { useUIStore } from '@/stores/useUIStore'
import { normalizeCenterPanes } from '@/stores/centerTabs'
import { Icon } from '../icon/Icon'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { useTabIcon } from './useTabIcon'

interface PaneFullscreenBarProps {
  /** Секция, чья активная вкладка показана (по умолчанию — активная). */
  paneId?: string
}

export function PaneFullscreenBar({ paneId }: PaneFullscreenBarProps) {
  const { t } = useI18n()
  // ADR-166 §3: каталог UI-панелей нужен для иконки вкладки `addon-panel`.
  useAddonUiCatalog()
  const centerTabs = useUIStore((s) => s.centerTabs)
  const centerPanes = useUIStore((s) => s.centerPanes)
  const activePaneId = useUIStore((s) => s.activePaneId)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const setCenterFullscreenPane = useUIStore((s) => s.setCenterFullscreenPane)

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const pane =
    norm.centerPanes.find((p) => p.id === (paneId ?? norm.activePaneId)) ?? norm.centerPanes[0]
  const tab = pane?.activeTabId
    ? centerTabs.find((item) => item.id === pane.activeTabId)
    : undefined
  const { icon, color } = useTabIcon(tab)

  return (
    <div
      data-pane-fullscreen-bar
      className="flex shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 py-1.5"
    >
      <Icon name={icon} className="size-4 shrink-0" style={color ? { color } : undefined} />
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        {tab?.title ?? ''}
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <button
              type="button"
              data-action="exit-fullscreen"
              aria-label={t('center.exitFullscreen')}
              onClick={() => setCenterFullscreenPane(null)}
              className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            >
              <Icon name="fullscreen-exit" className="size-4" />
            </button>
          </span>
        </TooltipTrigger>
        <TooltipContent>{t('center.exitFullscreen')}</TooltipContent>
      </Tooltip>
    </div>
  )
}
