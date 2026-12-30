import { useRef, useEffect, useLayoutEffect, useCallback, useMemo, useState } from 'react'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  useDroppable,
  DragOverlay,
  type DragStartEvent,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { cn } from '@/lib/utils'
import { Icon, isIconName } from '../icon/Icon'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { isPinnedTab, isPreviewTab, normalizeCenterPanes } from '@/stores/centerTabs'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { useAddonUiCatalog } from '@/hooks/useAddonUiCatalog'
import { resolveIconName, resolveSessionIconColor } from '@/lib/entityIcon'
import { CENTER_TWO_PANE_MIN_WIDTH } from '@/lib/centerLayout'
import { paneMoveItem } from '@/lib/centerPaneMenu'
import { CENTER_TAB_TYPES } from './centerTabTypes'
import { CursorMenu, type ContextMenuEntry } from '../ui/contextMenu'
import { useCenterDnd } from './centerDnd'

/**
 * Иконка/цвет таба. Для чата берём сессию из стора (иконка/цвет сессии,
 * ADR-075); иначе — статическая иконка типа таба из реестра (fallback).
 */
function useTabIcon(tab: CenterTab): { icon: string; color?: string } {
  const session = useSessionsStore((s) =>
    tab.type === 'chat' && tab.data?.sessionId
      ? s.sessions.find((ses) => ses.id === tab.data.sessionId)
      : undefined,
  )
  // PROP-165 §3 / ADR-166 §3: иконка панели аддона — из каталога UI-панелей
  // (`GET /addons/ui-catalog`, доступен любому аутентифицированному), если имя
  // есть в реестре иконок Synth; иначе — иконка типа (`rocket`).
  const addonIcon = usePacksStore((s) =>
    tab.type === 'addon-panel' && tab.data?.addonPack
      ? s.uiCatalog
          ?.find((p) => p.name === tab.data.addonPack)
          ?.panels.find((p) => p.id === tab.data.addonPanelId)?.icon
      : undefined,
  )
  const resolved = resolveIconName(session?.icon)
  const fallback =
    session?.session_origin === 'subagent' ? 'cpu' : CENTER_TAB_TYPES[tab.type].icon
  const icon =
    tab.type === 'addon-panel'
      ? isIconName(addonIcon)
        ? addonIcon
        : fallback
      : (resolved ?? fallback)
  return {
    icon,
    // Сессионный таб по умолчанию — акцент открытой сессии; остальные табы без цвета.
    color: tab.type === 'chat' ? resolveSessionIconColor(session?.color) : undefined,
  }
}

const TAB_CONTENT_FLOOR = 160
const TAB_MAX_WIDTH = '12.5rem'

function TabTooltipLabel({ tab }: { tab: CenterTab }) {
  const { t } = useI18n()
  const projects = useProjectsStore((s) => s.projects)
  const project = tab.data.projectId ? projects.find((p) => p.id === tab.data.projectId) : undefined
  const projectName = project?.name

  if (tab.type === 'chat') {
    return projectName
      ? t('center.tabTooltip.chat', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.chat', { title: tab.title })
  }
  if (tab.type === 'file-viewer') {
    return projectName
      ? t('center.tabTooltip.fileViewer', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.fileViewer', { title: tab.title })
  }
  if (tab.type === 'commit-detail') {
    return projectName
      ? t('center.tabTooltip.commitDetail', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.commitDetail', { title: tab.title })
  }
  if (tab.type === 'pipeline') {
    return projectName
      ? t('center.tabTooltip.pipeline', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.pipeline', { title: tab.title })
  }
  if (tab.type === 'pipeline-run') {
    return projectName
      ? t('center.tabTooltip.pipelineRun', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.pipelineRun', { title: tab.title })
  }
  if (tab.type === 'terminal') {
    return projectName
      ? t('center.tabTooltip.terminal', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.terminal', { title: tab.title })
  }
  if (tab.type === 'process-log') {
    return projectName
      ? t('center.tabTooltip.processLog', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.processLog', { title: tab.title })
  }
  if (tab.type === 'git-diff') {
    return projectName
      ? t('center.tabTooltip.gitDiff', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.gitDiff', { title: tab.title })
  }
  if (tab.type === 'addon-panel') {
    return projectName
      ? t('center.tabTooltip.addonPanel', { title: tab.title, project: projectName })
      : t('center.tabTooltip.noProject.addonPanel', { title: tab.title })
  }
  return projectName
    ? t('center.tabTooltip.fileEditor', { title: tab.title, project: projectName })
    : t('center.tabTooltip.noProject.fileEditor', { title: tab.title })
}

function SortableTab({
  tab,
  isActive,
  onClose,
  onContextMenu,
}: {
  tab: CenterTab
  isActive: boolean
  onClose: (id: string) => void
  onContextMenu: (event: React.MouseEvent, id: string) => void
}) {
  const setActiveCenterTab = useUIStore((s) => s.setActiveCenterTab)
  const { icon, color } = useTabIcon(tab)
  const { t } = useI18n()
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: tab.id,
  })

  const measureRef = useRef<HTMLDivElement>(null)
  const [effectiveMinWidth, setEffectiveMinWidth] = useState<number | undefined>(80)
  // Тултип вкладки: при открытии контекстного меню (ПКМ) прячем его, чтобы
  // он не висел поверх меню; подавление снимается, когда курсор уходит с вкладки.
  const [tipOpen, setTipOpen] = useState(false)
  const [tipSuppressed, setTipSuppressed] = useState(false)

  const combinedRef = useCallback((el: HTMLDivElement | null) => {
    setNodeRef(el)
    if (el) measureRef.current = el
  }, [setNodeRef])

  useLayoutEffect(() => {
    if (measureRef.current) {
      const width = measureRef.current.scrollWidth
      if (width > TAB_CONTENT_FLOOR) {
        setEffectiveMinWidth(TAB_CONTENT_FLOOR)
      } else {
        setEffectiveMinWidth(undefined)
      }
    }
  }, [tab.title, tab.type])

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    maxWidth: TAB_MAX_WIDTH,
    minWidth: effectiveMinWidth,
    flexBasis: 'auto',
    flexShrink: 1,
  }

  /**
   * PROP-167 (шаг 0, п 6): клавиатура вкладки.
   *
   * Enter/Space активируют вкладку (то же, что клик); стрелки влево/вправо
   * листают вкладки на уровне `tablist` (`CenterTabs`). События кнопки закрытия
   * (вложенная `<button>`) не перехватываем — у неё свой Enter/Space.
   */
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      setActiveCenterTab(tab.id)
    }
  }

  return (
    <Tooltip
      open={tipOpen && !tipSuppressed}
      onOpenChange={(next) => {
        if (!tipSuppressed) setTipOpen(next)
      }}
    >
      <TooltipTrigger asChild>
        <div
          ref={combinedRef}
          style={style}
          {...attributes}
          {...listeners}
          // PROP-167 (шаг 0, п 6): вкладка — `role="tab"` с roving tabindex (0
          // у активной, -1 у остальных). Атрибуты идут ПОСЛЕ `attributes`
          // dnd-kit (`role="button"`, `tabIndex=0`) и перекрывают их.
          role="tab"
          aria-selected={isActive}
          tabIndex={isActive ? 0 : -1}
          data-tab-id={tab.id}
          className={cn(
            'group flex shrink items-center gap-1.5 rounded-t-md px-3 py-1.5 cursor-pointer select-none',
            isActive
              ? 'bg-card text-foreground border-x border-t border-border'
              : 'text-muted-foreground hover:text-foreground hover:bg-interactive-hover',
            isDragging && 'opacity-50',
          )}
          onKeyDown={handleTabKeyDown}
          onClick={() => setActiveCenterTab(tab.id)}
          onDoubleClick={(e) => {
            // Двойной клик по вкладке делает временную (preview) постоянной;
            // клики по вложенным кнопкам (крестик) сюда не относятся.
            if ((e.target as HTMLElement | null)?.closest('button')) return
            useUIStore.getState().makeTabPermanent(tab.id)
          }}
          onContextMenu={(e) => {
            setTipOpen(false)
            setTipSuppressed(true)
            onContextMenu(e, tab.id)
          }}
          onPointerLeave={() => setTipSuppressed(false)}
          onMouseDown={(e) => {
            if (e.button === 1) {
              // Закреплённая вкладка средним кликом не закрывается.
              if (isPinnedTab(tab)) return
              e.preventDefault()
              onClose(tab.id)
            }
          }}
        >
          <Icon name={icon} className="size-4 shrink-0" style={color ? { color } : undefined} />
          <span className={cn('text-xs font-medium truncate', isPreviewTab(tab) && 'italic')}>
            {tab.title}
          </span>
          {isPinnedTab(tab) ? (
            // У закреплённой вкладки вместо кнопки закрытия — некликабельная
            // иконка булавки (закрыть её можно только открепив).
            <span
              className="ml-0.5 rounded-sm p-0.5 shrink-0 text-muted-foreground"
              title={t('center.pinnedTab')}
              aria-label={t('center.pinnedTab')}
              data-testid="tab-pinned-icon"
            >
              <Icon name="pushpin" className="size-3" />
            </span>
          ) : (
            <button
              // PROP-167 (шаг 0, п 6): кнопка достижима Tab, поэтому при фокусе с
              // клавиатуры она должна быть видна (hover-подсветка тут не участвует).
              className="ml-0.5 rounded-sm p-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-interactive-hover transition-opacity shrink-0"
              onClick={(e) => {
                e.stopPropagation()
                onClose(tab.id)
              }}
              title={t('center.closeTab')}
            >
              <Icon name="close" className="size-3" />
            </button>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent>
        <TabTooltipLabel tab={tab} />
      </TooltipContent>
    </Tooltip>
  )
}

export function DraggingTabOverlay({ tab }: { tab: CenterTab }) {
  const { icon, color } = useTabIcon(tab)
  return (
    <div
      className="flex shrink-0 items-center gap-1.5 rounded-t-md px-3 py-1.5 bg-card text-foreground border-x border-t border-border shadow-lg opacity-90"
      style={{ maxWidth: TAB_MAX_WIDTH }}
    >
      <Icon name={icon} className="size-4 shrink-0" style={color ? { color } : undefined} />
      <span className={cn('text-xs font-medium truncate', isPreviewTab(tab) && 'italic')}>
        {tab.title}
      </span>
      <Icon name={isPinnedTab(tab) ? 'pushpin' : 'close'} className="size-3 ml-0.5" />
    </div>
  )
}

interface CenterTabsProps {
  /** Колонка, чьи вкладки рендерить (по умолчанию — активная). */
  paneId?: string
}

export function CenterTabs({ paneId }: CenterTabsProps) {
  const { t } = useI18n()
  // ADR-166 §3: каталог UI-панелей нужен для иконки вкладки `addon-panel`.
  useAddonUiCatalog()
  const uiCatalog = usePacksStore((s) => s.uiCatalog)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const centerPanes = useUIStore((s) => s.centerPanes)
  const activePaneId = useUIStore((s) => s.activePaneId)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const centerPaneAxis = useUIStore((s) => s.centerPaneAxis)
  const closeTab = useUIStore((s) => s.closeTab)
  const setTabPinned = useUIStore((s) => s.setTabPinned)
  const reorderPaneTabs = useUIStore((s) => s.reorderPaneTabs)
  const splitPane = useUIStore((s) => s.splitPane)
  const openTabInOtherPane = useUIStore((s) => s.openTabInOtherPane)
  const closePane = useUIStore((s) => s.closePane)
  const setCenterPaneAxis = useUIStore((s) => s.setCenterPaneAxis)
  const setActiveCenterTab = useUIStore((s) => s.setActiveCenterTab)
  const sharedDnd = useCenterDnd()
  const scrollRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [localDragTab, setLocalDragTab] = useState<CenterTab | null>(null)
  const [stripWidth, setStripWidth] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; tabId: string } | null>(null)

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const pane =
    norm.centerPanes.find((p) => p.id === (paneId ?? norm.activePaneId)) ?? norm.centerPanes[0]
  const paneIndex = pane ? norm.centerPanes.findIndex((p) => p.id === pane.id) : -1
  const tabs = useMemo(() => {
    if (!pane) return []
    const byId = new Map(centerTabs.map((tab) => [tab.id, tab]))
    return pane.tabIds
      .map((id) => byId.get(id))
      .filter((tab): tab is CenterTab => Boolean(tab))
  }, [pane, centerTabs])
  const activeTabId = pane?.activeTabId ?? null

  // PROP-165: панель вкладок — тоже зона сброса (перенос вкладки в другую
  // колонку работает и при отпускании на таб-стрип, а не только на область
  // просмотра). Вкладки внутри стрипа — вложенные droppable и выигрывают у
  // стрипа, поэтому сортировка/наведение на вкладку работают как раньше.
  const { setNodeRef: setStripDropRef, isOver: isStripOver } = useDroppable({
    id: `pane-tabs:${pane?.id ?? 'none'}`,
    disabled: !sharedDnd,
  })
  const setRootRef = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el
      setStripDropRef(el)
    },
    [setStripDropRef],
  )

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  )

  const handleDragStart = useCallback((event: DragStartEvent) => {
    if (sharedDnd) return
    const tab = tabs.find((t) => t.id === event.active.id)
    if (tab) setLocalDragTab(tab)
  }, [tabs, sharedDnd])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    if (sharedDnd) return
    setLocalDragTab(null)
    const { active, over } = event
    if (!over || active.id === over.id || !pane) return
    const oldIdx = pane.tabIds.indexOf(String(active.id))
    const newIdx = pane.tabIds.indexOf(String(over.id))
    if (oldIdx >= 0 && newIdx >= 0) {
      reorderPaneTabs(pane.id, oldIdx, newIdx)
    }
  }, [pane, reorderPaneTabs, sharedDnd])

  const handleClose = useCallback((tabId: string) => {
    const tab = useUIStore.getState().centerTabs.find((t) => t.id === tabId)
    // Подтверждаем только несохранённые изменения (saving/saved/error — без вопроса).
    if (tab?.editingState === 'dirty') {
      void confirm({
        title: t('center.closeTab'),
        message: t('file.unsavedChanges'),
        variant: 'warning',
      }).then((ok) => {
        if (ok) closeTab(tabId)
      })
      return
    }
    closeTab(tabId)
  }, [closeTab, t])

  /**
   * Закрытие набора вкладок (текущей секции): один `confirm`, если среди них
   * есть несохранённые (`dirty`), иначе — сразу. Закрываем последовательно
   * через `closeTab`: он сам чистит черновики файлов и нормализует секции.
   */
  const handleCloseMany = useCallback((tabIds: string[], title: string, activateId?: string) => {
    if (tabIds.length === 0) return
    const hasDirty = tabIds.some((id) => {
      const tab = useUIStore.getState().centerTabs.find((t) => t.id === id)
      return tab?.editingState === 'dirty'
    })
    const closeAll = () => {
      for (const id of tabIds) closeTab(id)
      // «Закрыть другие»: выбранная вкладка становится активной.
      if (activateId && useUIStore.getState().centerTabs.some((t) => t.id === activateId)) {
        useUIStore.getState().setActiveCenterTab(activateId)
      }
    }
    if (hasDirty) {
      void confirm({
        title,
        message: t('file.unsavedChanges'),
        variant: 'warning',
      }).then((ok) => {
        if (ok) closeAll()
      })
      return
    }
    closeAll()
  }, [closeTab, t])

  const handleScroll = useCallback(() => {
    if (!scrollRef.current) return
    const { scrollLeft, scrollWidth, clientWidth } = scrollRef.current
    const hasLeft = scrollLeft > 1
    const hasRight = scrollWidth - scrollLeft - clientWidth > 1
    const el = scrollRef.current
    if (hasLeft && hasRight) {
      el.setAttribute('data-scroll-shadow', 'left-right')
    } else if (hasLeft) {
      el.setAttribute('data-scroll-shadow', 'left')
    } else if (hasRight) {
      el.setAttribute('data-scroll-shadow', 'right')
    } else {
      el.removeAttribute('data-scroll-shadow')
    }
  }, [])

  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft += e.deltaY
    }
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    handleScroll()
    el.addEventListener('scroll', handleScroll, { passive: true })
    return () => el.removeEventListener('scroll', handleScroll)
  }, [handleScroll])

  useEffect(() => {
    if (activeTabId && scrollRef.current) {
      const el = scrollRef.current.querySelector(`[data-tab-id="${activeTabId}"]`)
      el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
    }
  }, [activeTabId])

  // Ширина стрипа: «Разделить» недоступна, если две колонки не помещаются.
  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setStripWidth(entry.contentRect.width)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const handleTabContextMenu = useCallback((event: React.MouseEvent, tabId: string) => {
    event.preventDefault()
    setMenu({ x: event.clientX, y: event.clientY, tabId })
  }, [])

  const closeMenu = useCallback(() => setMenu(null), [])

  /** Фокус на вкладку по id (программный фокус работает и с `tabIndex={-1}`). */
  const focusTabById = useCallback((tabId: string) => {
    const strip = scrollRef.current
    if (!strip) return
    const el = Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-id]'))
      .find((node) => node.getAttribute('data-tab-id') === tabId)
    el?.focus({ preventScroll: true })
  }, [])

  /**
   * PROP-167 (шаг 0, п 6): стрелки на `tablist` переключают вкладки (фокус +
   * активация). Реагируем только когда фокус на самой вкладке: у вложенной
   * кнопки закрытия стрелки вкладки не листают (у неё своя семантика). Без
   * заворота по краям — на крайней вкладке стрелка наружу ничего не делает.
   */
  const handleTablistKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return
    const target = e.target as HTMLElement | null
    if (!target || target.getAttribute('role') !== 'tab') return
    const activeIndex = tabs.findIndex((tab) => tab.id === activeTabId)
    if (activeIndex < 0) return
    const nextIndex =
      e.key === 'ArrowLeft' ? activeIndex - 1
        : e.key === 'ArrowRight' ? activeIndex + 1
          : e.key === 'Home' ? 0
            : tabs.length - 1
    const next = tabs[nextIndex]
    if (!next) return
    e.preventDefault()
    if (next.id === activeTabId) return
    setActiveCenterTab(next.id)
    focusTabById(next.id)
  }, [activeTabId, focusTabById, setActiveCenterTab, tabs])

  if (!pane || tabs.length === 0) {
    return null
  }

  const canSplit =
    tabs.length >= 2 &&
    norm.centerPanes.length < 2 &&
    (stripWidth === 0 || stripWidth >= CENTER_TWO_PANE_MIN_WIDTH)
  // PROP-165: в режиме разделения (две колонки) кнопка меняет назначение —
  // закрывает колонку целиком (вкладки переезжают в оставшуюся колонку).
  const twoPanes = norm.centerPanes.length > 1
  // Направление переноса вкладки в соседнюю секцию: из первой — во вторую
  // (справа/ниже), из второй — в первую (слева/выше); при одной секции
  // вторая создаётся после текущей.
  const moveSide = paneIndex === 0 ? 'right' : 'left'
  const moveItem = paneMoveItem(centerPaneAxis, moveSide)

  // ADR-166 §3: для вкладки панели аддона — закрепление на рейке
  // («Закрепить слева/справа», «Открепить»). У пака с `singleTab` целевая
  // панель пина — entry (`panels[0]`): закрепление с рейки и из меню вкладки
  // согласовано (на рейке — одна кнопка entry-панели).
  const menuTab = menu ? tabs.find((tab) => tab.id === menu.tabId) : undefined
  const menuAddonPack =
    menuTab?.type === 'addon-panel' ? menuTab.data.addonPack : undefined
  const menuAddonCatalog =
    menuAddonPack ? uiCatalog?.find((p) => p.name === menuAddonPack) : undefined
  const menuAddonPanelId =
    menuAddonCatalog?.singleTab === true
      ? menuAddonCatalog.panels?.[0]?.id
      : menuTab?.data.addonPanelId
  const addonPinTarget = menuAddonPack && menuAddonPanelId
    ? { pack: menuAddonPack, panel: menuAddonPanelId }
    : null
  const addonPinItems: ContextMenuEntry[] = addonPinTarget
    ? [
        'separator',
        {
          label: t('panelRail.pin.left'),
          icon: 'contract-left-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'left')
          },
        },
        {
          label: t('panelRail.pin.right'),
          icon: 'contract-right-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'right')
          },
        },
        {
          label: t('panelRail.pin.none'),
          icon: 'pushpin',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'none')
          },
        },
      ]
    : []

  const menuTabIndex = menu ? tabs.findIndex((tab) => tab.id === menu.tabId) : -1
  const menuTabPinned = menuTab ? isPinnedTab(menuTab) : false
  // «Закрыть другие»: все незакреплённые вкладки секции, кроме выбранной.
  const closeOthersIds = menu
    ? tabs.filter((tab) => tab.id !== menu.tabId && !isPinnedTab(tab)).map((tab) => tab.id)
    : []
  // «Закрыть вкладки справа»: правее выбранной, закреплённые не трогаем.
  const tabsToRightIds = menuTabIndex >= 0
    ? tabs.slice(menuTabIndex + 1).filter((tab) => !isPinnedTab(tab)).map((tab) => tab.id)
    : []
  // «Закрыть все вкладки»: только незакреплённые вкладки этой секции.
  const closableIds = tabs.filter((tab) => !isPinnedTab(tab)).map((tab) => tab.id)

  const menuItems: ContextMenuEntry[] = menu
    ? [
        {
          label: menuTabPinned ? t('center.unpinTab') : t('center.pinTab'),
          icon: 'pushpin',
          onClick: () => setTabPinned(menu.tabId, !menuTabPinned),
        },
        {
          label: t(moveItem.labelKey),
          icon: moveItem.icon,
          onClick: () => openTabInOtherPane(menu.tabId),
        },
        ...addonPinItems,
        'separator',
        ...(menuTabPinned
          ? []
          : [
              {
                label: t('center.closeTab'),
                icon: 'close' as const,
                onClick: () => handleClose(menu.tabId),
              },
            ]),
        {
          label: t('center.closeOtherTabs'),
          icon: 'close',
          disabled: closeOthersIds.length === 0,
          onClick: () => handleCloseMany(closeOthersIds, t('center.closeOtherTabs'), menu.tabId),
        },
        {
          label: t('center.closeTabsRight'),
          icon: 'close',
          disabled: tabsToRightIds.length === 0,
          onClick: () => handleCloseMany(tabsToRightIds, t('center.closeTabsRight')),
        },
        'separator',
        {
          label: t('center.closeAllTabs'),
          icon: 'close',
          destructive: true,
          disabled: closableIds.length === 0,
          onClick: () => handleCloseMany(closableIds, t('center.closeAllTabs')),
        },
        ...(paneIndex > 0
          ? [
              'separator' as const,
              {
                label: t('center.closePane'),
                icon: 'close' as const,
                destructive: true,
                onClick: () => closePane(pane.id),
              },
            ]
          : []),
      ]
    : []

  const strip = (
    <SortableContext items={tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
      <div
        ref={scrollRef}
        role="tablist"
        onWheel={handleWheel}
        onKeyDown={handleTablistKeyDown}
        className="tab-scroll-container flex flex-1 items-center gap-0.5 overflow-x-auto scrollbar-none"
      >
        {tabs.map((tab) => (
          <SortableTab
            key={tab.id}
            tab={tab}
            isActive={tab.id === activeTabId}
            onClose={handleClose}
            onContextMenu={handleTabContextMenu}
          />
        ))}
      </div>
    </SortableContext>
  )

  return (
    <div
      ref={setRootRef}
      data-pane-tabs={pane.id}
      className={cn(
        'flex shrink-0 items-center border-b border-border bg-background px-1 transition-colors',
        sharedDnd && isStripOver && 'bg-primary/10',
      )}
    >
      {sharedDnd ? (
        strip
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
        >
          {strip}
          <DragOverlay>
            {localDragTab && <DraggingTabOverlay tab={localDragTab} />}
          </DragOverlay>
        </DndContext>
      )}
      {/* Кнопки только там, где они однозначны: в режиме разделения — у правой
          секции переключатель ориентации и «Закрыть секцию», в одной секции —
          две кнопки разделения (вертикально / горизонтально). */}
      {(!twoPanes || paneIndex > 0) && (
        <div className="ml-1 flex shrink-0 items-center gap-0.5">
          {twoPanes ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <button
                      type="button"
                      data-action="toggle-pane-axis"
                      aria-label={t(
                        centerPaneAxis === 'row'
                          ? 'center.paneAxisToColumn'
                          : 'center.paneAxisToRow',
                      )}
                      onClick={() =>
                        setCenterPaneAxis(centerPaneAxis === 'column' ? 'row' : 'column')
                      }
                      className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
                    >
                      <Icon
                        name={
                          centerPaneAxis === 'row' ? 'layout-row-fill' : 'layout-column-fill'
                        }
                        className="size-4"
                      />
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {t(
                    centerPaneAxis === 'row'
                      ? 'center.paneAxisToColumn'
                      : 'center.paneAxisToRow',
                  )}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <button
                      type="button"
                      data-action="close-pane"
                      aria-label={t('center.closePane')}
                      onClick={() => closePane(pane.id)}
                      className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
                    >
                      <Icon name="close" className="size-4" />
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{t('center.closePane')}</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <button
                      type="button"
                      data-action="split-pane"
                      aria-label={t('center.splitPane')}
                      disabled={!canSplit}
                      onClick={() => splitPane()}
                      className={cn(
                        'flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors',
                        canSplit
                          ? 'hover:bg-interactive-hover hover:text-foreground'
                          : 'opacity-40',
                      )}
                    >
                      <Icon name="layout-column-fill" className="size-4" />
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {canSplit ? t('center.splitPane') : t('center.splitPaneHint')}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <button
                      type="button"
                      data-action="split-pane-column"
                      aria-label={t('center.splitPaneHorizontal')}
                      disabled={!canSplit}
                      onClick={() => splitPane(undefined, 'column')}
                      className={cn(
                        'flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors',
                        canSplit
                          ? 'hover:bg-interactive-hover hover:text-foreground'
                          : 'opacity-40',
                      )}
                    >
                      <Icon name="layout-row-fill" className="size-4" />
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {canSplit ? t('center.splitPaneHorizontal') : t('center.splitPaneHint')}
                </TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      )}
      {menu && (
        <CursorMenu x={menu.x} y={menu.y} items={menuItems} onClose={closeMenu} testId="center-tab-menu" />
      )}
    </div>
  )
}
