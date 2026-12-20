import React, { useState } from 'react'
import { Icon } from '@/components/icon/Icon'
import { CreateProjectPopover } from '@/components/panels/CreateProjectPopover'
import { SessionCreateDialog } from '@/components/panels/SessionCreateDialog'
import { useSessionsTreeStore } from '@/stores/useSessionsTreeStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useUserSettingsStore, type TreeSortMode } from '@/stores/userSettingsStore'
import { useStorageMutationsBlocked } from '@/stores/storageHealthStore'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'

/**
 * Цикл режимов сортировки дерева: по добавлению → по имени → по обновлению.
 *
 * Единственный переключатель — иконка в тулбаре: текстовая кнопка в шапке
 * панели дублировала его и была убрана вместе с мёртвым `sortMode` стора
 * дерева (`useSessionsTreeStore`), который никто не читал.
 */
const TREE_SORT_MODE_CYCLE: ReadonlyArray<TreeSortMode> = ['added', 'alpha', 'updated'] as const

export const ProjectsTabToolbar: React.FC = () => {
  const { t } = useI18n()
  const { notify } = useNotification()
  const treeSortMode = useUserSettingsStore(s => s.treeSortMode)
  const setTreeSortMode = useUserSettingsStore(s => s.setTreeSortMode)
  const selectionMode = useSessionsTreeStore(s => s.selectionMode)
  const toggleSelectionMode = useSessionsTreeStore(s => s.toggleSelectionMode)
  const projects = useProjectsStore(s => s.projects)
  const collapsedProjects = useUIStore(s => s.collapsedProjects)
  // Панель поиска открыта: кнопка-лупа подсвечена, повторный клик закрывает панель.
  const chatSearchOpen = useUIStore(s => s.chatSearchOpen)
  // A3: создание проекта/сессии — запись в хранилище. При недоступном хранилище
  // кнопки неактивны, причина — в `title` (сервер всё равно ответил бы `503`).
  const storageBlocked = useStorageMutationsBlocked()
  const storageBlockedReason = storageBlocked ? t('storage.blocked.tooltip') : undefined

  const [sessionDialogOpen, setSessionDialogOpen] = useState(false)

  const cycleTreeSortMode = () => {
    const idx = TREE_SORT_MODE_CYCLE.indexOf(treeSortMode)
    void setTreeSortMode(TREE_SORT_MODE_CYCLE[(idx + 1) % TREE_SORT_MODE_CYCLE.length]!)
  }

  const handleToggleAll = () => {
    const { projects } = useProjectsStore.getState()
    const { collapsedProjects, toggleProjectCollapse } = useUIStore.getState()
    const allCollapsed = projects.every(p => collapsedProjects.has(p.id)) && collapsedProjects.has('__none__')
    for (const p of projects) {
      if (allCollapsed === collapsedProjects.has(p.id)) {
        toggleProjectCollapse(p.id)
      }
    }
    if (allCollapsed === collapsedProjects.has('__none__')) {
      toggleProjectCollapse('__none__')
    }
  }

  const allCollapsed = collapsedProjects.has('__none__') && projects.every(p => collapsedProjects.has(p.id))

  return (
    <div className="flex items-center gap-0.5 ml-auto">
      <button
        onClick={() => {
          const state = useUIStore.getState()
          if (state.chatSearchOpen) state.closeChatSearch()
          else state.openChatSearch()
        }}
        className={
          chatSearchOpen
            ? 'flex h-6 w-6 items-center justify-center rounded bg-interactive-hover text-primary transition-colors'
            : 'flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground'
        }
        title={chatSearchOpen ? t('chat.search.close') : t('chat.search.open')}
        aria-label={chatSearchOpen ? t('chat.search.close') : t('chat.search.open')}
        aria-pressed={chatSearchOpen}
        data-active={chatSearchOpen ? 'true' : undefined}
        data-testid="projects-search"
      >
        <Icon name="search" className="h-4 w-4" />
      </button>
      <div className="mx-0.5 h-4 w-px bg-sidebar-border" />
      <button
        onClick={handleToggleAll}
        className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
        title={allCollapsed ? t('leftPanel.expandAll') : t('leftPanel.collapseAll')}
      >
        <Icon name={allCollapsed ? 'arrow-down-s' : 'arrow-up-s'} className="h-4 w-4" />
      </button>
      <div className="mx-0.5 h-4 w-px bg-sidebar-border" />
      <CreateProjectPopover
        trigger={
          <button
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:opacity-40 disabled:cursor-default"
            title={storageBlockedReason ?? t('leftPanel.newProject')}
            disabled={storageBlocked}
          >
            <Icon name="folder-add" className="h-4 w-4" />
          </button>
        }
        onError={(err) => {
          const detail = err instanceof Error ? err.message : String(err)
          notify({
            text: t('createProject.error', { error: detail }),
            type: 'error',
            category: 'error',
          })
        }}
      />

      <button
        onClick={() => setSessionDialogOpen(true)}
        className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:opacity-40 disabled:cursor-default"
        title={storageBlockedReason ?? t('leftPanel.newSession')}
        disabled={storageBlocked}
        data-testid="projects-new-session"
      >
        <Icon name="chat-new" className="h-4 w-4" />
      </button>
      <SessionCreateDialog open={sessionDialogOpen} onOpenChange={setSessionDialogOpen} />

      <div className="mx-0.5 h-4 w-px bg-sidebar-border" />
      <button
        onClick={toggleSelectionMode}
        className={`flex h-6 w-6 items-center justify-center rounded transition-colors ${
          selectionMode
            ? 'bg-interactive-hover text-primary'
            : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground'
        }`}
        title={selectionMode ? t('leftPanel.exitSelection') : t('leftPanel.selectSessions')}
      >
        <Icon name="checkbox-multiple" className="h-4 w-4" />
      </button>
      <button
        onClick={cycleTreeSortMode}
        className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
        title={`${t('leftPanel.sortMode')}: ${t(`leftPanel.sortMode.${treeSortMode}`)}`}
        data-testid="tree-sort-mode"
      >
        <Icon name="expand-up-down" className="h-4 w-4" />
      </button>
    </div>
  )
}
