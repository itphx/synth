import { useMemo } from 'react'
import { useDroppable } from '@dnd-kit/core'

import { useUIStore } from '@/stores/useUIStore'
import { normalizeCenterPanes } from '@/stores/centerTabs'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { SynthLogo } from '../ui/SynthLogo'
import { CenterTabs } from './CenterTabs'
import { CENTER_TAB_TYPES } from './centerTabTypes'
import { useCenterDnd } from './centerDnd'
import { ChatSearchLayer } from '../chat/search/ChatSearchLayer'

function EmptyState() {
  const { t } = useI18n()
  return (
    <div className="flex flex-1 items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-4">
        <div className="relative isolate">
          {/* Мягкое свечение вокруг логотипа; не перекрывает контент и не влияет на лейаут */}
          <div
            className="pointer-events-none absolute inset-0 -z-10 rounded-full bg-primary/20 blur-3xl"
            aria-hidden="true"
          />
          <SynthLogo width={120} height={120} className="text-primary" />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{t('app.title')}</h1>
        <p className="text-muted-foreground">{t('app.subtitle')}</p>
        <p className="text-xs text-muted-foreground/60 mt-4">{t('center.noTabs')}</p>
      </div>
    </div>
  )
}

interface CenterPanelProps {
  /** Колонка, чью активную вкладку рендерить (по умолчанию — активная). */
  paneId?: string
}

export function CenterPanel({ paneId }: CenterPanelProps) {
  const centerTabs = useUIStore((s) => s.centerTabs)
  const centerPanes = useUIStore((s) => s.centerPanes)
  const activePaneId = useUIStore((s) => s.activePaneId)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const sharedDnd = useCenterDnd()

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const pane =
    norm.centerPanes.find((p) => p.id === (paneId ?? norm.activePaneId)) ?? norm.centerPanes[0]
  const activeTab = pane?.activeTabId
    ? centerTabs.find((t) => t.id === pane.activeTabId)
    : undefined
  const isActivePane = pane?.id === norm.activePaneId

  // Зона сброса для переноса вкладки из соседней колонки (общий DndContext).
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `pane-drop:${pane?.id ?? 'none'}`,
    disabled: !sharedDnd,
  })

  const def = activeTab ? CENTER_TAB_TYPES[activeTab.type] : undefined
  const content = activeTab && def ? def.render(activeTab) : <EmptyState />

  return (
    <section
      data-pane-panel={pane?.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <CenterTabs paneId={pane?.id} />
      <div
        ref={setDropRef}
        className={cn(
          'relative flex min-h-0 flex-1 overflow-hidden',
          isOver && sharedDnd && 'ring-2 ring-inset ring-primary/40',
        )}
      >
        {content}
        {/* Плавающая панель поиска поверх контента (любая вкладка) — одна на область. */}
        {isActivePane && <ChatSearchLayer />}
      </div>
    </section>
  )
}
