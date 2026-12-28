// Рабочая область центра: 1–2 колонки вкладок (PROP-165, этап 1).
//
// Десктоп/планшет: одна колонка на всю ширину или две рядом с перетаскиваемым
// разделителем (`ResizeHandle`); если места меньше 2×320 + разделитель —
// показывается только активная колонка (состояние второй сохраняется).
// Телефон: одна (активная) колонка + компактный переключатель-«пилюли» сверху
// и свайп влево/вправо по содержимому.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'

import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { normalizeCenterPanes } from '@/stores/centerTabs'
import { useDevice } from '@/hooks/useDevice'
import { verifyTerminalTabs } from '@/lib/terminalTabs'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  CENTER_PANE_COMPACT_WIDTH,
  CENTER_PANE_HANDLE_WIDTH,
  CENTER_PANE_MIN_WIDTH,
  CENTER_PANE_NARROW_WIDTH,
  CENTER_SWIPE_THRESHOLD,
  CENTER_TWO_PANE_MIN_WIDTH,
} from '@/lib/centerLayout'
import { Icon } from '../icon/Icon'
import { CenterPanel } from './CenterPanel'
import { DraggingTabOverlay } from './CenterTabs'
import { ResizeHandle } from './ResizeHandle'
import { CenterDndContext, type CenterDndHandlers } from './centerDnd'
import { CENTER_TAB_TYPES } from './centerTabTypes'
import { PaneDensityContext, type PaneDensity } from './PaneNarrowContext'

/** Идёт ли жест по элементу с горизонтальной прокруткой (свайп не перехватываем). */
function isInHorizontalScroller(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let el = target as HTMLElement | null
  while (el && el !== boundary) {
    if (el.scrollWidth > el.clientWidth) {
      const overflowX = window.getComputedStyle(el).overflowX
      if (overflowX === 'auto' || overflowX === 'scroll') return true
    }
    el = el.parentElement
  }
  return false
}

export function CenterWorkspace() {
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const centerTabs = useUIStore((s) => s.centerTabs)
  const centerPanes = useUIStore((s) => s.centerPanes)
  const activePaneId = useUIStore((s) => s.activePaneId)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const centerPaneRatio = useUIStore((s) => s.centerPaneRatio)
  const uiScale = useUIStore((s) => s.uiScale)
  const setActivePane = useUIStore((s) => s.setActivePane)

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const panes = norm.centerPanes
  const activePane = panes.find((p) => p.id === norm.activePaneId) ?? panes[0]!
  const twoPanes = panes.length > 1
  const isPhone = deviceType === 'phone'

  const containerRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)

  // Терминалы живут в памяти процесса: после рестарта ядра сервер их не знает —
  // сохранённые вкладки терминала закрываем (один раз на область).
  const verifiedRef = useRef(false)
  useEffect(() => {
    if (verifiedRef.current) return
    verifiedRef.current = true
    void verifyTerminalTabs()
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          setWidth(entry.contentRect.width)
        }
      })
      ro.observe(el)
      return () => ro.disconnect()
    }
    const onResize = () => setWidth(el.getBoundingClientRect().width)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const narrow = twoPanes && width > 0 && width < CENTER_TWO_PANE_MIN_WIDTH
  const sideBySide = twoPanes && !isPhone && !narrow
  const showPager = isPhone && twoPanes

  const effectiveRatio = useMemo(() => {
    if (!sideBySide || width <= 0) return centerPaneRatio
    const minRatio = Math.min(0.5, CENTER_PANE_MIN_WIDTH / width)
    return Math.min(1 - minRatio, Math.max(minRatio, centerPaneRatio))
  }, [sideBySide, width, centerPaneRatio])

  // PROP-165: узкая колонка — композер переключается в мобильный режим
  // (ширина почти во всю колонку, тулбар в один ряд со скроллом, компактные
  // кнопки). Ширины колонок считаем из ширины области и доли разделителя.
  const paneWidths = useMemo(() => {
    if (!sideBySide || width <= 0) return null
    const first = width * effectiveRatio
    const second = Math.max(0, width - first - CENTER_PANE_HANDLE_WIDTH)
    return [first, second] as const
  }, [sideBySide, width, effectiveRatio])
  // PROP-165: ступенчатая компактность композера. Пороги — в «логических» px
  // (при uiScale = 1); масштаб интерфейса меняет корневой font-size (rem), а не
  // px, поэтому пороги умножаются на uiScale — иначе при уменьшенном масштабе
  // компактный режим включался бы позже, чем нужно.
  const paneDensity = (index: 0 | 1): PaneDensity => {
    if (paneWidths === null) return 'normal'
    const w = paneWidths[index]
    if (w < CENTER_PANE_COMPACT_WIDTH * uiScale) return 'compact'
    if (w < CENTER_PANE_NARROW_WIDTH * uiScale) return 'narrow'
    return 'normal'
  }

  const handleResize = useCallback((delta: number) => {
    const w = containerRef.current?.getBoundingClientRect().width ?? 0
    if (w <= 0) return
    const state = useUIStore.getState()
    state.setCenterPaneRatio(state.centerPaneRatio + delta / w)
  }, [])

  // --- Свайп между колонками на телефоне ---
  const swipeRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    ignore: boolean
  } | null>(null)
  const [dragX, setDragX] = useState(0)
  const [dragging, setDragging] = useState(false)

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!showPager) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      swipeRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        ignore: isInHorizontalScroller(e.target, e.currentTarget as HTMLElement),
      }
      setDragging(true)
    },
    [showPager],
  )

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const s = swipeRef.current
    if (!s || s.pointerId !== e.pointerId || s.ignore) return
    const dx = e.clientX - s.startX
    const dy = e.clientY - s.startY
    if (Math.abs(dx) > Math.abs(dy)) {
      setDragX(dx)
    }
  }, [])

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      const s = swipeRef.current
      if (!s || s.pointerId !== e.pointerId) return
      swipeRef.current = null
      setDragging(false)
      setDragX(0)
      if (s.ignore) return
      const dx = e.clientX - s.startX
      const dy = e.clientY - s.startY
      if (Math.abs(dx) < CENTER_SWIPE_THRESHOLD || Math.abs(dx) < Math.abs(dy)) return
      const idx = panes.findIndex((p) => p.id === activePane.id)
      const next = panes[dx < 0 ? idx + 1 : idx - 1]
      if (next) setActivePane(next.id)
    },
    [panes, activePane.id, setActivePane],
  )

  const handlePointerCancel = useCallback(() => {
    swipeRef.current = null
    setDragging(false)
    setDragX(0)
  }, [])

  // --- Общий DndContext: сортировка внутри колонки и перенос между колонками ---
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  )
  const [activeDragTab, setActiveDragTab] = useState<CenterTab | null>(null)

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const tab = useUIStore.getState().centerTabs.find((t) => t.id === event.active.id)
    if (tab) setActiveDragTab(tab)
  }, [])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    setActiveDragTab(null)
    const { active, over } = event
    if (!over) return
    const activeId = String(active.id)
    const overId = String(over.id)
    const state = useUIStore.getState()
    const current = normalizeCenterPanes(
      state.centerPanes,
      state.centerTabs,
      state.activeCenterTabId,
      state.activePaneId,
    )
    const source = current.centerPanes.find((p) => p.tabIds.includes(activeId))
    if (!source) return
    if (overId.startsWith('pane-drop:')) {
      const targetPaneId = overId.slice('pane-drop:'.length)
      if (targetPaneId !== source.id) state.moveTabToPane(activeId, targetPaneId)
      return
    }
    const target = current.centerPanes.find((p) => p.tabIds.includes(overId))
    if (!target) return
    if (target.id !== source.id) {
      state.moveTabToPane(activeId, target.id)
      return
    }
    const oldIdx = source.tabIds.indexOf(activeId)
    const newIdx = source.tabIds.indexOf(overId)
    if (oldIdx >= 0 && newIdx >= 0 && oldIdx !== newIdx) {
      state.reorderPaneTabs(source.id, oldIdx, newIdx)
    }
  }, [])

  const dndHandlers = useMemo<CenterDndHandlers>(
    () => ({
      sensors,
      onDragStart: handleDragStart,
      onDragEnd: handleDragEnd,
      activeDragTab,
    }),
    [sensors, handleDragStart, handleDragEnd, activeDragTab],
  )

  const pagerPills = showPager ? (
    <div
      data-pane-switcher
      className="flex shrink-0 items-center gap-1 border-b border-border bg-background px-2 py-1"
    >
      {panes.map((pane) => {
        const tab = pane.activeTabId
          ? centerTabs.find((tab) => tab.id === pane.activeTabId)
          : undefined
        const icon = tab ? CENTER_TAB_TYPES[tab.type].icon : 'layout-masonry'
        const active = pane.id === activePane.id
        return (
          <button
            key={pane.id}
            type="button"
            data-pane-pill={pane.id}
            aria-pressed={active}
            onClick={() => setActivePane(pane.id)}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition-colors',
              active
                ? 'bg-primary/15 text-foreground'
                : 'text-muted-foreground hover:bg-interactive-hover',
            )}
          >
            <Icon name={icon} className="size-3.5 shrink-0" />
            <span className="truncate">{tab?.title ?? t('center.paneSwitcher')}</span>
          </button>
        )
      })}
    </div>
  ) : null

  return (
    <main
      ref={containerRef}
      data-center-workspace
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <CenterDndContext.Provider value={dndHandlers}>
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
        >
          {sideBySide ? (
            <div data-center-two-panes className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <PaneDensityContext.Provider value={paneDensity(0)}>
                <div
                  data-pane-column={panes[0]!.id}
                  data-pane-narrow={paneDensity(0) !== 'normal' || undefined}
                  data-pane-density={paneDensity(0)}
                  className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                  style={{
                    flexBasis: `${effectiveRatio * 100}%`,
                    flexGrow: 0,
                    flexShrink: 0,
                  }}
                >
                  <CenterPanel paneId={panes[0]!.id} />
                </div>
              </PaneDensityContext.Provider>
              <div className="relative flex w-2 shrink-0 items-stretch justify-center bg-border/40">
                {/* Хэндл на всю ширину сплиттера: подсветка при наведении
                    симметрична (иначе 3px у правого края — «половина»). */}
                <ResizeHandle position="right" onResize={handleResize} className="inset-x-0 w-full" />
              </div>
              <PaneDensityContext.Provider value={paneDensity(1)}>
                <div
                  data-pane-column={panes[1]!.id}
                  data-pane-narrow={paneDensity(1) !== 'normal' || undefined}
                  data-pane-density={paneDensity(1)}
                  className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                >
                  <CenterPanel paneId={panes[1]!.id} />
                </div>
              </PaneDensityContext.Provider>
            </div>
          ) : (
            <>
              {pagerPills}
              <div
                data-pane-pager
                className={cn(
                  'relative flex min-h-0 min-w-0 flex-1 overflow-hidden',
                  !dragging && 'transition-transform duration-200',
                )}
                style={dragX ? { transform: `translateX(${dragX}px)` } : undefined}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerCancel}
              >
                <CenterPanel paneId={activePane.id} />
              </div>
            </>
          )}
          <DragOverlay>
            {activeDragTab && <DraggingTabOverlay tab={activeDragTab} />}
          </DragOverlay>
        </DndContext>
      </CenterDndContext.Provider>
    </main>
  )
}
