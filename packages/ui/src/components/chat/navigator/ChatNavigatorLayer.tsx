import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useDevice } from '@/hooks/useDevice'
import type { ActiveTurn } from '@/stores/chatStore'
import type { MessageGroup } from '../messageGroups'
import { useChatAnchors, type ChatAnchor } from './useChatAnchors'
import { ChatNavigatorRail } from './ChatNavigatorRail'
import { ChatNavigatorPanel } from './ChatNavigatorPanel'

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])
/** Минимальный отступ рейла от края контейнера (0.75rem). */
const MIN_EDGE_PX = 12
/** Ширина колонки рейла (w-4). */
const RAIL_WIDTH_PX = 16
/** Зазор между колонкой сообщений и рейлом. */
const RAIL_GAP_PX = 8
/** Порог «приклеен к низу» для активного якоря. */
const BOTTOM_THRESHOLD_PX = 60
/** Задержки hover-открытия/закрытия панели. */
const HOVER_OPEN_DELAY_MS = 120
const HOVER_CLOSE_DELAY_MS = 180
/** Пин активного якоря после клика — чтобы подсветка не мигала. */
const PIN_DURATION_MS = 1700

export interface ChatNavigatorLayerProps {
  groups: MessageGroup[]
  turn?: ActiveTurn | null
  scrollRef: RefObject<HTMLElement | null>
  containerRef: RefObject<HTMLDivElement | null>
  chatZoneRef: RefObject<HTMLDivElement | null>
  onSelectAnchor: (anchor: ChatAnchor) => void
  hasOlder?: boolean
  onLoadOlder?: () => void | Promise<void>
  /** Скрыть слой (открыта панель развёрнутого ответа). */
  hidden?: boolean
}

/**
 * Активный якорь рейла по позиции прокрутки.
 *
 * «Приклеен к низу» — последний якорь. Иначе — первый, чей верх ≥ scrollTop
 * (или ближайший к верху видимой области). Позиции берутся из DOM-обёрток
 * групп (`data-group-key`); при виртуализации часть групп отсутствует — это
 * нормально, нужный якорь всегда в отрисованной окрестности.
 */
function computeActiveId(anchors: ChatAnchor[], scrollEl: HTMLElement | null): string | null {
  if (anchors.length === 0) return null
  if (!scrollEl) return anchors[anchors.length - 1]!.id
  const { scrollTop, clientHeight, scrollHeight } = scrollEl
  if (scrollTop + clientHeight >= scrollHeight - BOTTOM_THRESHOLD_PX) {
    return anchors[anchors.length - 1]!.id
  }
  const byKey = new Map<string, HTMLElement>()
  const nodes = scrollEl.querySelectorAll<HTMLElement>('[data-group-key]')
  for (const node of nodes) {
    const key = node.dataset.groupKey
    if (key) byKey.set(key, node)
  }
  const scrollRect = scrollEl.getBoundingClientRect()
  const positions: Array<{ id: string; top: number }> = []
  for (const anchor of anchors) {
    const el = byKey.get(anchor.groupKey)
    if (!el) continue
    const top = el.getBoundingClientRect().top - scrollRect.top + scrollTop
    positions.push({ id: anchor.id, top })
  }
  if (positions.length === 0) return anchors[anchors.length - 1]!.id
  for (const position of positions) {
    if (position.top >= scrollTop - 1) return position.id
  }
  let best = positions[0]!
  for (const position of positions) {
    if (Math.abs(position.top - scrollTop) < Math.abs(best.top - scrollTop)) best = position
  }
  return best.id
}

/**
 * Слой навигации поверх ленты: два рейла-минимапа (правый — промпты, левый —
 * ответы), панели-поповеры и шорткаты (`Alt+↑/↓`, `Alt+P`).
 */
export function ChatNavigatorLayer({
  groups,
  turn,
  scrollRef,
  containerRef,
  chatZoneRef,
  onSelectAnchor,
  hasOlder,
  onLoadOlder,
  hidden = false,
}: ChatNavigatorLayerProps) {
  const { deviceType } = useDevice()
  const isPhone = deviceType === 'phone'
  const { prompts, answers, promptsTruncated, answersTruncated } = useChatAnchors(groups, turn)

  const [openSide, setOpenSide] = useState<'start' | 'end' | null>(null)
  const [activePromptId, setActivePromptId] = useState<string | null>(null)
  const [activeAnswerId, setActiveAnswerId] = useState<string | null>(null)
  const [pinned, setPinned] = useState<{ side: 'start' | 'end'; id: string } | null>(null)
  const [leftPx, setLeftPx] = useState(MIN_EDGE_PX)
  const [rightPx, setRightPx] = useState(MIN_EDGE_PX)

  const openTimerRef = useRef<number | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const pinTimerRef = useRef<number | null>(null)

  const clearHoverTimers = useCallback(() => {
    if (openTimerRef.current != null) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      clearHoverTimers()
      if (pinTimerRef.current != null) window.clearTimeout(pinTimerRef.current)
    }
  }, [clearHoverTimers])

  const scheduleOpen = useCallback(
    (side: 'start' | 'end') => {
      clearHoverTimers()
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null
        setOpenSide(side)
      }, HOVER_OPEN_DELAY_MS)
    },
    [clearHoverTimers],
  )

  const scheduleClose = useCallback(() => {
    clearHoverTimers()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpenSide(null)
    }, HOVER_CLOSE_DELAY_MS)
  }, [clearHoverTimers])

  const togglePanel = useCallback(
    (side: 'start' | 'end') => {
      clearHoverTimers()
      setOpenSide((prev) => (prev === side ? null : side))
    },
    [clearHoverTimers],
  )

  const selectAnchor = useCallback(
    (side: 'start' | 'end', anchor: ChatAnchor) => {
      onSelectAnchor(anchor)
      setPinned({ side, id: anchor.id })
      if (pinTimerRef.current != null) window.clearTimeout(pinTimerRef.current)
      pinTimerRef.current = window.setTimeout(() => {
        pinTimerRef.current = null
        setPinned(null)
      }, PIN_DURATION_MS)
    },
    [onSelectAnchor],
  )

  const recomputeActive = useCallback(() => {
    const el = scrollRef.current
    setActivePromptId(computeActiveId(prompts, el))
    setActiveAnswerId(computeActiveId(answers, el))
  }, [prompts, answers, scrollRef])

  // Пересчёт активного якоря при изменении состава ленты.
  useEffect(() => {
    if (hidden) return
    recomputeActive()
  }, [hidden, recomputeActive, groups])

  // rAF-троттлинг пересчёта на scroll контейнера ленты.
  useEffect(() => {
    if (hidden) return
    const el = scrollRef.current
    if (!el) return
    let raf: number | null = null
    const onScroll = () => {
      if (raf != null) return
      raf = requestAnimationFrame(() => {
        raf = null
        recomputeActive()
      })
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (raf != null) cancelAnimationFrame(raf)
    }
  }, [hidden, scrollRef, recomputeActive])

  // Позиция рейлов у края колонки сообщений.
  useEffect(() => {
    if (hidden) return
    const container = containerRef.current
    const zone = chatZoneRef.current
    if (!container || !zone) return
    const update = () => {
      const cw = container.clientWidth
      const zw = zone.clientWidth
      const zoneLeft = (cw - zw) / 2
      const zoneRight = zoneLeft + zw
      setLeftPx(Math.max(MIN_EDGE_PX, zoneLeft - RAIL_WIDTH_PX - RAIL_GAP_PX))
      setRightPx(Math.max(MIN_EDGE_PX, cw - zoneRight - RAIL_WIDTH_PX - RAIL_GAP_PX))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(container)
    observer.observe(zone)
    return () => observer.disconnect()
  }, [hidden, containerRef, chatZoneRef])

  // Шорткаты: Alt+↑/↓ — соседний промпт, Alt+P — панель правого рейла.
  useEffect(() => {
    if (hidden || isPhone) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || EDITABLE_TAGS.has(target.tagName))) return
      const active = document.activeElement as HTMLElement | null
      const inChat =
        !active || active === document.body || containerRef.current?.contains(active) === true
      if (!inChat) return

      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (prompts.length === 0) return
        event.preventDefault()
        const currentId = pinned?.side === 'end' ? pinned.id : activePromptId
        let index = prompts.findIndex((anchor) => anchor.id === currentId)
        if (index < 0) index = event.key === 'ArrowDown' ? -1 : prompts.length
        const nextIndex =
          event.key === 'ArrowDown'
            ? Math.min(prompts.length - 1, index + 1)
            : Math.max(0, index - 1)
        const anchor = prompts[nextIndex]
        if (anchor) selectAnchor('end', anchor)
        return
      }

      if (event.key.toLowerCase() === 'p' || event.code === 'KeyP') {
        event.preventDefault()
        togglePanel('end')
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [
    hidden,
    isPhone,
    prompts,
    activePromptId,
    pinned,
    containerRef,
    selectAnchor,
    togglePanel,
  ])

  const activePrompt = pinned?.side === 'end' ? pinned.id : activePromptId
  const activeAnswer = pinned?.side === 'start' ? pinned.id : activeAnswerId

  const showPrompts = !hidden && !isPhone && prompts.length >= 3
  const showAnswers = !hidden && !isPhone && answers.length >= 3

  if (hidden || isPhone) return null
  if (!showPrompts && !showAnswers) return null

  return (
    <div className="pointer-events-none absolute inset-0 z-10" data-testid="chat-navigator-layer">
      {showAnswers && (
        <div
          className="pointer-events-none absolute inset-y-3 w-4"
          style={{ left: leftPx }}
          data-testid="chat-navigator-slot-answer"
        >
          <ChatNavigatorRail
            side="start"
            anchors={answers}
            activeId={activeAnswer}
            onSelect={(anchor) => selectAnchor('start', anchor)}
            onOpenPanel={() => togglePanel('start')}
            onMouseEnter={() => scheduleOpen('start')}
            onMouseLeave={scheduleClose}
          />
          {openSide === 'start' && (
            <ChatNavigatorPanel
              side="start"
              anchors={answers}
              activeId={activeAnswer}
              truncated={answersTruncated}
              hasOlder={hasOlder}
              onLoadOlder={onLoadOlder}
              onSelect={(anchor) => selectAnchor('start', anchor)}
              onClose={() => setOpenSide(null)}
              onMouseEnter={clearHoverTimers}
              onMouseLeave={scheduleClose}
              className="absolute top-0 left-full ml-2"
            />
          )}
        </div>
      )}

      {showPrompts && (
        <div
          className="pointer-events-none absolute inset-y-3 w-4"
          style={{ right: rightPx }}
          data-testid="chat-navigator-slot-prompt"
        >
          <ChatNavigatorRail
            side="end"
            anchors={prompts}
            activeId={activePrompt}
            onSelect={(anchor) => selectAnchor('end', anchor)}
            onOpenPanel={() => togglePanel('end')}
            onMouseEnter={() => scheduleOpen('end')}
            onMouseLeave={scheduleClose}
          />
          {openSide === 'end' && (
            <ChatNavigatorPanel
              side="end"
              anchors={prompts}
              activeId={activePrompt}
              truncated={promptsTruncated}
              hasOlder={hasOlder}
              onLoadOlder={onLoadOlder}
              onSelect={(anchor) => selectAnchor('end', anchor)}
              onClose={() => setOpenSide(null)}
              onMouseEnter={clearHoverTimers}
              onMouseLeave={scheduleClose}
              className="absolute top-0 right-full mr-2"
            />
          )}
        </div>
      )}
    </div>
  )
}
