import React, { useRef } from 'react'
import { useUIStore } from '@/stores/useUIStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { useAdaptiveIcons } from '@/hooks/useAdaptiveIcons'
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

// PROP-154 (Ф2): циклический выбор режима сортировки дерева (added → alpha → updated).
const SORT_MODE_CYCLE: ReadonlyArray<import('@/stores/userSettingsStore').TreeSortMode> = ['added', 'alpha', 'updated'] as const

// ---- LeftPanel ----

export const LeftPanel: React.FC = () => {
  const { t } = useI18n()
  const leftPanelTab = useUIStore(s => s.leftPanelTab)
  const setLeftPanelTab = useUIStore(s => s.setLeftPanelTab)
  const treeSortMode = useUserSettingsStore(s => s.treeSortMode)
  const setTreeSortMode = useUserSettingsStore(s => s.setTreeSortMode)

  const containerRef = useRef<HTMLDivElement>(null)
  const iconsOnly = useAdaptiveIcons(containerRef)

  const cycleTreeSortMode = () => {
    const idx = SORT_MODE_CYCLE.indexOf(treeSortMode)
    const next = SORT_MODE_CYCLE[(idx + 1) % SORT_MODE_CYCLE.length]
    void setTreeSortMode(next)
  }

  return (
    <div className="flex h-full flex-col">
      <div ref={containerRef} className="left-tabs flex shrink-0 w-full items-center px-2 py-1">
        <div data-tab-row className="flex flex-1 min-w-0 rounded-lg border border-sidebar-border overflow-hidden">
          {LEFT_TABS.map((tab) => {
            const active = leftPanelTab === tab.id
            return (
              <button
                key={tab.id}
                onClick={() => setLeftPanelTab(tab.id)}
                title={t(tab.labelKey)}
                data-compact
                className={`flex items-center justify-center gap-1.5 py-1.5 text-xs transition-colors
                  border-r border-sidebar-border last:border-r-0
                  flex-1
                  ${iconsOnly ? 'min-w-0 px-2' : 'min-w-[4.5rem] px-3'}
                  ${active ? 'bg-primary/15 text-foreground' : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground'}
                `}
              >
                <Icon name={tab.icon} className="h-4 w-4 shrink-0" />
                {!iconsOnly && <span data-tab-label className="truncate">{t(tab.labelKey)}</span>}
              </button>
            )
          })}
        </div>
        {/* PROP-154 (Ф2): режим сортировки дерева — в верхней строке левой панели
          (рядом с табами, где реально видна в верхней строке). Подпись — текущий
          режим, тултип — семейство leftPanel.sortMode.*. */}
        <button
          type="button"
          onClick={cycleTreeSortMode}
          title={`${t('leftPanel.sortMode')}: ${t(`leftPanel.sortMode.${treeSortMode}`)}`}
          data-testid="tree-sort-mode"
          className="ml-1.5 shrink-0 rounded-lg border border-sidebar-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-interactive-hover hover:text-foreground transition-colors"
        >
          {t(`leftPanel.sortMode.${treeSortMode}`)}
        </button>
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
