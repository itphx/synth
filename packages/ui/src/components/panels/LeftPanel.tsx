import React, { useRef } from 'react'
import { useUIStore } from '@/stores/useUIStore'
import { useAdaptiveIcons } from '@/hooks/useAdaptiveIcons'
import { PanelTabs } from './PanelTabs'
import { ProjectsTab } from './left-panel/ProjectsTab'
import { FilesTab } from './left-panel/FilesTab'
import { GitTab } from './left-panel/GitTab'
import { PipelinesTab } from './left-panel/PipelinesTab'

const LEFT_TABS = [
  { id: 'projects' as const, icon: 'folder-3' as const, labelKey: 'leftPanel.tab.projects' },
  { id: 'files' as const, icon: 'file-text' as const, labelKey: 'leftPanel.tab.files' },
  { id: 'git' as const, icon: 'git-branch' as const, labelKey: 'leftPanel.tab.git' },
  // ADR-101 (Э7): пайплайны проекта (дерево проект → пайплайн).
  { id: 'pipelines' as const, icon: 'links-line' as const, labelKey: 'leftPanel.tab.pipelines' },
]

// ---- LeftPanel ----

export const LeftPanel: React.FC = () => {
  const leftPanelTab = useUIStore(s => s.leftPanelTab)
  const setLeftPanelTab = useUIStore(s => s.setLeftPanelTab)

  const containerRef = useRef<HTMLDivElement>(null)
  const iconsOnly = useAdaptiveIcons(containerRef)

  return (
    <div className="flex h-full flex-col">
      <div ref={containerRef} className="left-tabs flex shrink-0 w-full items-center px-2 py-1">
        <PanelTabs
          tabs={LEFT_TABS}
          activeId={leftPanelTab}
          onSelect={setLeftPanelTab}
          iconsOnly={iconsOnly}
        />
      </div>
      <div className="flex flex-col flex-1 overflow-hidden">
        {leftPanelTab === 'projects' && <ProjectsTab />}
        {leftPanelTab === 'files' && <FilesTab />}
        {leftPanelTab === 'git' && <GitTab />}
        {leftPanelTab === 'pipelines' && <PipelinesTab />}
      </div>
    </div>
  )
}
