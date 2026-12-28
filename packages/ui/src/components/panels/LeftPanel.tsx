import React, { useRef } from 'react'
import { useUIStore } from '@/stores/useUIStore'
import { useAdaptiveIcons } from '@/hooks/useAdaptiveIcons'
import { useDevice } from '@/hooks/useDevice'
import { PanelTabs } from './PanelTabs'
import { ProjectsTab } from './left-panel/ProjectsTab'
import { FilesTab } from './left-panel/FilesTab'
import { GitTab } from './left-panel/GitTab'
import { PipelinesTab } from './left-panel/PipelinesTab'
import { PanelRailAddonButtons } from '../layout/PanelRail'
import { LEFT_TABS } from '../layout/panelTabsConfig'

export { LEFT_TABS }

// ---- LeftPanel ----

export const LeftPanel: React.FC = () => {
  const leftPanelTab = useUIStore(s => s.leftPanelTab)
  const setLeftPanelTab = useUIStore(s => s.setLeftPanelTab)
  const { deviceType } = useDevice()
  // ADR-166 §3: на десктопе переключатель вкладок — рейка у края окна;
  // `PanelTabs` остаётся для телефона/планшета (горизонтальные ряды).
  const isDesktop = deviceType === 'desktop'

  const containerRef = useRef<HTMLDivElement>(null)
  const iconsOnly = useAdaptiveIcons(containerRef)

  return (
    <div className="flex h-full flex-col">
      {!isDesktop && (
        <div ref={containerRef} className="left-tabs flex shrink-0 w-full flex-col gap-1 items-stretch px-2 py-1">
          <PanelTabs
            tabs={LEFT_TABS}
            activeId={leftPanelTab}
            onSelect={setLeftPanelTab}
            iconsOnly={iconsOnly}
          />
          {/* ADR-166 §3: на мобильном реек нет — панели аддонов левой стороны
              идут рядом после системных вкладок. */}
          <PanelRailAddonButtons side="left" layout="row" />
        </div>
      )}
      <div className="flex flex-col flex-1 overflow-hidden">
        {leftPanelTab === 'projects' && <ProjectsTab />}
        {leftPanelTab === 'files' && <FilesTab />}
        {leftPanelTab === 'git' && <GitTab />}
        {leftPanelTab === 'pipelines' && <PipelinesTab />}
      </div>
    </div>
  )
}
