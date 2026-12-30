// Рабочая область центра: 1–2 секции вкладок (PROP-165, этап 1).
//
// Десктоп/планшет: одна секция на всю ширину или две с перетаскиваемым
// разделителем (`ResizeHandle`): ось `row` — рядом, `column` — стопкой.
// Двойной клик по разделителю меняет ориентацию. Если места меньше порога
// (ширина 2×320 + разделитель или высота 2×180 + разделитель) — показывается
// только активная секция (состояние второй сохраняется).
// Телефон: одна (активная) секция + компактный переключатель-«пилюли» сверху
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
  CENTER_PANE_MIN_HEIGHT,
  CENTER_PANE_MIN_WIDTH,
  CENTER_SWIPE_THRESHOLD,
  CENTER_TWO_PANE_MIN_HEIGHT,
  CENTER_TWO_PANE_MIN_WIDTH,
  parsePaneDropEdge,
} from '@/lib/centerLayout'
import { Icon } from '../icon/Icon'
import { CenterPanel } from './CenterPanel'
import { DraggingTabOverlay } from './CenterTabs'
import { ResizeHandle } from './ResizeHandle'
import { CenterDndContext, type CenterDndHandlers } from './centerDnd'
import { CENTER_TAB_TYPES } from './centerTabTypes'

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
  const centerPaneAxis = useUIStore((s) => s.centerPaneAxis)
  const centerPaneColumnRatio = useUIStore((s) => s.centerPaneColumnRatio)
  const centerExpandedPaneId = useUIStore((s) => s.centerExpandedPaneId)
  const centerFullscreenPaneId = useUIStore((s) => s.centerFullscreenPaneId)
  const setActivePane = useUIStore((s) => s.setActivePane)
  const setCenterPaneAxis = useUIStore((s) => s.setCenterPaneAxis)

  const norm = useMemo(
    () => normalizeCenterPanes(centerPanes, centerTabs, activeCenterTabId, activePaneId),
    [centerPanes, centerTabs, activeCenterTabId, activePaneId],
  )
  const panes = norm.centerPanes
  const activePane = panes.find((p) => p.id === norm.activePaneId) ?? panes[0]!
  const twoPanes = panes.length > 1
  const isPhone = deviceType === 'phone'

  // Временные режимы показа секций (стор): полноэкранный — одна секция на всё
  // окно приложения; expanded — одна секция на всю центральную область при двух
  // секциях. Секции остаются смонтированными (невидимые — CSS `hidden`).
  const fullscreenPane = centerFullscreenPaneId
    ? panes.find((p) => p.id === centerFullscreenPaneId)
    : undefined
  const expandedPane =
    !fullscreenPane && twoPanes && centerExpandedPaneId
      ? panes.find((p) => p.id === centerExpandedPaneId)
      : undefined
  const singlePaneMode: 'fullscreen' | 'expanded' | null = fullscreenPane
    ? 'fullscreen'
    : expandedPane
      ? 'expanded'
      : null
  const singlePaneId = (fullscreenPane ?? expandedPane)?.id ?? null
  const fullscreenActive = Boolean(fullscreenPane)

  const containerRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [height, setHeight] = useState(0)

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
          setHeight(entry.contentRect.height)
        }
      })
      ro.observe(el)
      return () => ro.disconnect()
    }
    const onResize = () => {
      const rect = el.getBoundingClientRect()
      setWidth(rect.width)
      setHeight(rect.height)
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Escape — выход из полноэкранного режима (только пока он активен).
  useEffect(() => {
    if (!fullscreenActive) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      useUIStore.getState().setCenterFullscreenPane(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [fullscreenActive])

  const vertical = centerPaneAxis === 'column'
  // По оси не помещается: для `row` — ширина, для `column` — высота.
  const narrow =
    twoPanes &&
    (vertical
      ? height > 0 && height < CENTER_TWO_PANE_MIN_HEIGHT
      : width > 0 && width < CENTER_TWO_PANE_MIN_WIDTH)
  const sideBySide = twoPanes && !isPhone && !narrow && !singlePaneMode
  const showPager = isPhone && twoPanes && !singlePaneMode

  const effectiveRatio = useMemo(() => {
    const ratio = vertical ? centerPaneColumnRatio : centerPaneRatio
    const size = vertical ? height : width
    if (!sideBySide || size <= 0) return ratio
    const minSize = vertical ? CENTER_PANE_MIN_HEIGHT : CENTER_PANE_MIN_WIDTH
    const minRatio = Math.min(0.5, minSize / size)
    return Math.min(1 - minRatio, Math.max(minRatio, ratio))
  }, [sideBySide, vertical, height, width, centerPaneRatio, centerPaneColumnRatio])

  const handleResize = useCallback((delta: number) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return
    const state = useUIStore.getState()
    if (state.centerPaneAxis === 'column') {
      if (rect.height <= 0) return
      state.setCenterPaneColumnRatio(state.centerPaneColumnRatio + delta / rect.height)
    } else {
      if (rect.width <= 0) return
      state.setCenterPaneRatio(state.centerPaneRatio + delta / rect.width)
    }
  }, [])

  const togglePaneAxis = useCallback(() => {
    setCenterPaneAxis(centerPaneAxis === 'column' ? 'row' : 'column')
  }, [centerPaneAxis, setCenterPaneAxis])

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
    // Кромка содержимого единственной секции: верх — новая секция сверху,
    // низ — вторая (снизу), вертикальная ось.
    const edge = parsePaneDropEdge(overId)
    if (edge) {
      if (current.centerPanes.length !== 1 || current.centerPanes[0]?.id !== edge.paneId) return
      const tab = state.centerTabs.find((t) => t.id === activeId)
      if (tab) state.openInOtherPane(tab, { axis: 'column', placement: edge.placement })
      return
    }
    if (overId.startsWith('pane-drop:')) {
      const targetPaneId = overId.slice('pane-drop:'.length)
      if (targetPaneId !== source.id) state.moveTabToPane(activeId, targetPaneId)
      return
    }
    // Сброс на панель вкладок соседней колонки (пустое место стрипа/промежуток).
    if (overId.startsWith('pane-tabs:')) {
      const targetPaneId = overId.slice('pane-tabs:'.length)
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
          {singlePaneMode ? (
            <div
              data-center-single-pane
              data-pane-mode={singlePaneMode}
              className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
            >
              {panes.map((pane) => {
                const visible = pane.id === singlePaneId
                return (
                  <div
                    key={pane.id}
                    data-pane-column={pane.id}
                    className={cn(
                      'min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                      visible ? 'flex' : 'hidden',
                    )}
                  >
                    <CenterPanel
                      paneId={pane.id}
                      showActiveHighlight={false}
                      fullscreen={singlePaneMode === 'fullscreen' && visible}
                    />
                  </div>
                )
              })}
            </div>
          ) : sideBySide ? (
            <div
              data-center-two-panes
              data-pane-axis={centerPaneAxis}
              data-pane-layout={centerPaneAxis}
              className={cn(
                'flex min-h-0 min-w-0 flex-1 overflow-hidden',
                vertical ? 'flex-col' : 'flex-row',
              )}
            >
              <div
                key={panes[0]!.id}
                data-pane-column={panes[0]!.id}
                className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                style={{
                  flexBasis: `${effectiveRatio * 100}%`,
                  flexGrow: 0,
                  flexShrink: 0,
                }}
              >
                <CenterPanel paneId={panes[0]!.id} showActiveHighlight />
              </div>
              <div
                key="split-handle"
                className={cn(
                  'relative flex shrink-0 items-stretch justify-center bg-border/40',
                  vertical ? 'h-2 w-full' : 'w-2',
                )}
              >
                {/* Хэндл на всю толщину разделителя: подсветка при наведении
                    симметрична (иначе 3px у края — «половина»). */}
                <ResizeHandle
                  position="right"
                  direction={vertical ? 'y' : 'x'}
                  onResize={handleResize}
                  onDoubleClick={togglePaneAxis}
                  title={t('center.splitHandleToggleHint')}
                  className={vertical ? 'inset-y-0 h-full' : 'inset-x-0 w-full'}
                  grip
                />
              </div>
              <div
                key={panes[1]!.id}
                data-pane-column={panes[1]!.id}
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              >
                <CenterPanel paneId={panes[1]!.id} showActiveHighlight />
              </div>
            </div>
          ) : (
            // Пейджер: одна (активная) секция; обёртка секции — тот же ключ и
            // уровень вложенности, что в single-режиме (вход/выход fullscreen не
            // размонтирует содержимое вкладки).
            <div
              data-pane-pager
              className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
            >
              {pagerPills}
              <div
                key={activePane.id}
                data-pane-column={activePane.id}
                className={cn(
                  'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                  !dragging && 'transition-transform duration-200',
                )}
                style={dragX ? { transform: `translateX(${dragX}px)` } : undefined}
              >
                <CenterPanel paneId={activePane.id} showActiveHighlight={false} />
              </div>
            </div>
          )}
          <DragOverlay>
            {activeDragTab && <DraggingTabOverlay tab={activeDragTab} />}
          </DragOverlay>
        </DndContext>
      </CenterDndContext.Provider>
    </main>
  )
}
