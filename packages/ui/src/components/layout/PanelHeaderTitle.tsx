// ADR-166 §3: имя открытой вкладки в шапке панели (левой/правой).
//
// На десктопе переключатель вкладок — рейка иконок у края окна, подписи вкладок
// видны только в тултипах; шапка панели показывает название активной вкладки
// (тот же labelKey, что у `PanelTabs` и рейки). На мобильном шапка — `PanelShell`.

import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { panelTabLabelKey } from './panelTabsConfig'

export interface PanelHeaderTitleProps {
  side: 'left' | 'right'
}

export function PanelHeaderTitle({ side }: PanelHeaderTitleProps) {
  const { t } = useI18n()
  const tabId = useUIStore((s) => (side === 'left' ? s.leftPanelTab : s.rightPanelTab))
  const labelKey = panelTabLabelKey(side, tabId)
  if (!labelKey) return null
  return (
    <span
      data-testid={`panel-header-title-${side}`}
      className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
    >
      {t(labelKey)}
    </span>
  )
}
