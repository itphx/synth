import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useDroppable } from '@dnd-kit/core'

import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { normalizeCenterPanes } from '@/stores/centerTabs'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { PANE_DROP_EDGE_BOTTOM_PREFIX, PANE_DROP_EDGE_TOP_PREFIX } from '@/lib/centerLayout'
import { SynthLogo } from '../ui/SynthLogo'
import { CenterTabs } from './CenterTabs'
import { PaneFullscreenBar } from './PaneFullscreenBar'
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
  /**
   * Подсвечивать ли активную секцию. По умолчанию — когда секций две
   * (виден вертикальный/горизонтальный сплит); при одной секции и в режимах
   * одной секции (полный экран, расширение, узкий контейнер) подсветки нет
   * (решение владельца 2026-12-29, pane-strict; на телефоне и планшете секции
   * тоже видны обе — подсветку передаёт `CenterWorkspace`).
   */
  showActiveHighlight?: boolean
  /**
   * Секция развёрнута на весь экран приложения: вместо шапки вкладок —
   * полоса с иконкой/названием активной вкладки и кнопкой сворачивания.
   */
  fullscreen?: boolean
}

export function CenterPanel({ paneId, showActiveHighlight, fullscreen }: CenterPanelProps) {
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

  // Фокус секции: `activePaneId` — источник контекста правой/левой панели
  // (через производный `activeCenterTabId`). Клик или фокус внутри содержимого
  // секции переводит активность на неё. Секция уже активна — стор не трогаем
  // (иначе лишний setState на каждый клик).
  const sectionRef = useRef<HTMLElement>(null)
  const paneKey = pane?.id
  const activatePane = useCallback(() => {
    if (!paneKey) return
    const state = useUIStore.getState()
    if (state.activePaneId === paneKey) return
    state.setActivePane(paneKey)
  }, [paneKey])

  // Фокус внутри iframe приходит в родительский документ событием `focusin`
  // на элементе `iframe` (его ловит `onFocusCapture` секции ниже) — страховка
  // на `window`-`blur`: если активный элемент стал iframe внутри этой секции.
  // Слушатель ограничен своей секцией и снимается при размонтировании.
  useEffect(() => {
    const section = sectionRef.current
    if (!section) return
    const onWindowBlur = () => {
      const active = document.activeElement
      if (!active || active.tagName !== 'IFRAME') return
      if (!section.contains(active)) return
      activatePane()
    }
    window.addEventListener('blur', onWindowBlur)
    return () => window.removeEventListener('blur', onWindowBlur)
  }, [activatePane])

  // Зона сброса для переноса вкладки из соседней секции (общий DndContext).
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `pane-drop:${pane?.id ?? 'none'}`,
    disabled: !sharedDnd,
  })
  // Кромки содержимого — только при одной секции (сброс создаёт вторую
  // вертикальную секцию сверху/снизу).
  const singlePane = norm.centerPanes.length === 1
  const edgePaneId = pane?.id ?? 'none'
  const topEdgeId = `${PANE_DROP_EDGE_TOP_PREFIX}${edgePaneId}`
  const bottomEdgeId = `${PANE_DROP_EDGE_BOTTOM_PREFIX}${edgePaneId}`
  const { setNodeRef: setTopEdgeRef, isOver: isTopEdgeOver } = useDroppable({
    id: topEdgeId,
    disabled: !sharedDnd || !singlePane,
  })
  const { setNodeRef: setBottomEdgeRef, isOver: isBottomEdgeOver } = useDroppable({
    id: bottomEdgeId,
    disabled: !sharedDnd || !singlePane,
  })

  const def = activeTab ? CENTER_TAB_TYPES[activeTab.type] : undefined
  /** Активная вкладка типа с keep-alive: рендерится из списка keep-alive (ниже). */
  const activeKeepAlive = def?.keepAlive === true
  // Keep-alive вкладки секции (`addon-panel`): неактивные остаются в DOM, но
  // скрыты (`hidden` → `display: none`), чтобы iframe панели аддона не
  // перезагружался и не терял состояние при переключении вкладок. Активная
  // вкладка идёт через **тот же** список и ту же позицию — переключение
  // «addon ↔ addon» тоже не пересоздаёт iframe. Порядок — по `pane.tabIds`
  // (стабильный): вкладка ушла из секции/закрыта — исчезает из списка и
  // размонтируется.
  const keepAliveTabs = (pane?.tabIds ?? [])
    .map((id) => centerTabs.find((t) => t.id === id))
    .filter((t): t is CenterTab => Boolean(t) && CENTER_TAB_TYPES[t!.type]?.keepAlive === true)
  const content =
    activeTab && def && !activeKeepAlive ? (
      def.render(activeTab)
    ) : activeKeepAlive ? null : (
      <EmptyState />
    )
  // Подсветка активной секции: только когда секций действительно две и
  // активная секция видна (`showActiveHighlight` передаёт `CenterWorkspace`;
  // при одной секции и в режимах одной секции подсветки нет).
  const highlight = isActivePane && (showActiveHighlight ?? !singlePane)

  return (
    <section
      ref={sectionRef}
      data-pane-panel={pane?.id}
      data-pane-active={isActivePane ? 'true' : 'false'}
      onPointerDownCapture={activatePane}
      onFocusCapture={activatePane}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {fullscreen ? (
        <PaneFullscreenBar paneId={pane?.id} />
      ) : (
        <CenterTabs paneId={pane?.id} />
      )}
      <div
        ref={setDropRef}
        className={cn(
          'relative flex min-h-0 flex-1 overflow-hidden',
          isOver && sharedDnd && 'ring-2 ring-inset ring-primary/40',
        )}
      >
        {content}
        {keepAliveTabs.map((tab) => (
          <div
            key={tab.id}
            data-keepalive-tab={tab.id}
            data-keepalive-hidden={tab.id === activeTab?.id ? undefined : 'true'}
            // Активная — `display: contents` (бокса нет, раскладка как у прямого
            // потомка), неактивная — `display: none` (скрыта, но смонтирована).
            className={tab.id === activeTab?.id ? 'contents' : 'hidden'}
          >
            {CENTER_TAB_TYPES[tab.type].render(tab)}
          </div>
        ))}
        {/* Плавающая панель поиска поверх контента (любая вкладка) — одна на область. */}
        {isActivePane && <ChatSearchLayer />}
        {/* Акцентная линия по верхнему краю содержимого активной секции:
            абсолютная, не сдвигает layout и не перехватывает события. */}
        {highlight && (
          <div
            data-pane-active-highlight
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-primary/60"
          />
        )}
        {singlePane && (
          <>
            <div
              ref={setTopEdgeRef}
              data-pane-drop-edge={topEdgeId}
              className={cn(
                'pointer-events-none absolute inset-x-0 top-0 z-20 h-6',
                isTopEdgeOver && sharedDnd && 'bg-primary/10 ring-2 ring-inset ring-primary/40',
              )}
            />
            <div
              ref={setBottomEdgeRef}
              data-pane-drop-edge={bottomEdgeId}
              className={cn(
                'pointer-events-none absolute inset-x-0 bottom-0 z-20 h-6',
                isBottomEdgeOver && sharedDnd && 'bg-primary/10 ring-2 ring-inset ring-primary/40',
              )}
            />
          </>
        )}
      </div>
    </section>
  )
}
