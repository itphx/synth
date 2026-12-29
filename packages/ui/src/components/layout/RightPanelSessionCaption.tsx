// Подпись привязанной сессии в шапке правой панели (решение владельца 2026-12-29).
//
// Правая панель берёт сессию из активной секции (`activePaneId` → производный
// `activeCenterTabId`). При одной секции контекст очевиден, а при двух возникает
// неоднозначность — шапка показывает, к какой сессии (или проекту) привязана
// панель. Логика строгая (`pane-strict`): вкладка без явного `sessionId`
// (файл, аддон) сессии не даёт.

import { useMemo } from 'react'

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { normalizeCenterPanes } from '@/stores/centerTabs'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { Icon } from '../icon/Icon'

export function RightPanelSessionCaption() {
  const { t } = useI18n()
  const centerPanes = useUIStore((s) => s.centerPanes)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const activePaneId = useUIStore((s) => s.activePaneId)
  const selectedProjectId = useUIStore((s) => s.selectedProjectId)
  const sessions = useSessionsStore((s) => s.sessions)
  const projects = useProjectsStore((s) => s.projects)

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const twoPanes = norm.centerPanes.length > 1
  const activePane = norm.centerPanes.find((p) => p.id === norm.activePaneId)
  const activeTab = activePane?.activeTabId
    ? centerTabs.find((tab) => tab.id === activePane.activeTabId)
    : undefined
  // Строго: сессию даёт только вкладка с явным `sessionId`.
  const sessionId = activeTab?.data?.sessionId ?? null

  if (!twoPanes) return null

  const sessionName = sessionId
    ? sessions.find((session) => session.id === sessionId)?.name || sessionId
    : null
  const projectName = selectedProjectId
    ? projects.find((project) => project.id === selectedProjectId)?.name || selectedProjectId
    : null
  const label = sessionName ?? projectName

  return (
    <span
      data-testid="right-panel-session"
      data-session-id={sessionId ?? undefined}
      title={t('rightPanel.sessionCaptionHint')}
      className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
    >
      <Icon name="chat-ai-4-line" className="size-3.5 shrink-0" />
      <span className={cn('min-w-0 truncate', !label && 'text-muted-foreground/70')}>
        {label ?? t('rightPanel.noSession')}
      </span>
    </span>
  )
}
