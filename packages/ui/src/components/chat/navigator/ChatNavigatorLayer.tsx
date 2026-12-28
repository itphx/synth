import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { useDevice } from '@/hooks/useDevice'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import type { ActiveTurn } from '@/stores/chatStore'
import type { MessageGroup } from '../messageGroups'
import { useChatAnchors, type ChatAnchor } from './useChatAnchors'
import { ChatNavigatorRail } from './ChatNavigatorRail'
import { ChatNavigatorPanel } from './ChatNavigatorPanel'
import { loadAuthorDirectory, resolveAuthorDisplayName } from './authorLabels'
import { isEditableEventTarget, matchShortcut } from '@/lib/shortcuts'
/** Отступ шкалы от края области чата (0.75rem). */
const RAIL_EDGE_PX = 12
/** Ширина колонки шкалы (w-4). */
const RAIL_WIDTH_PX = 16
/** Зазор между шкалой и окном (0.5rem). */
const PANEL_GAP_PX = 8
/** Зона у левой/правой границы области чата, в которой появляется шкала (px). */
export const RAIL_HOT_ZONE_PX = 48
/** Доля высоты области чата, которую занимает шкала (треть, по центру). */
export const RAIL_HEIGHT_FRACTION = 1 / 3
/** Минимум якорей на сторону, чтобы шкала (и окно) показывались: с первого якоря. */
export const MIN_RAIL_ANCHORS = 1
/** Порог «приклеен к низу» для активного якоря. */
const BOTTOM_THRESHOLD_PX = 60
/** Задержки hover-открытия/закрытия окна. */
const HOVER_OPEN_DELAY_MS = 120
const HOVER_CLOSE_DELAY_MS = 180
/** Пин активного якоря после выбора — чтобы подсветка не мигала. */
const PIN_DURATION_MS = 1700
/**
 * Сколько страниц истории шкала догружает сама, чтобы набрать якорей.
 *
 * Якоря строятся только по загруженному окну ленты (последняя страница).
 * В сессиях, где хвост — длинный автопрогон (таймеры/инструменты, без
 * реплик человека), в окне может не быть ни одного промпта → правая шкала
 * пропадала бы. Тогда шкала догружает старые страницы (с капом), пока не
 * наберётся по 1 якорю на сторону или история не кончится.
 */
export const NAV_AUTOLOAD_MAX_PAGES = 6

/** Вертикальная раскладка шкалы: треть высоты области чата, по центру. */
const RAIL_SLOT_VERTICAL: CSSProperties = {
  top: `${((1 - RAIL_HEIGHT_FRACTION) / 2) * 100}%`,
  height: `${RAIL_HEIGHT_FRACTION * 100}%`,
}

/** Горизонтальный отступ окна от края области чата (шкала + зазор). */
const PANEL_OFFSET_PX = RAIL_EDGE_PX + RAIL_WIDTH_PX + PANEL_GAP_PX

type Side = 'start' | 'end'

export interface ChatNavigatorLayerProps {
  groups: MessageGroup[]
  turn?: ActiveTurn | null
  scrollRef: RefObject<HTMLElement | null>
  containerRef: RefObject<HTMLDivElement | null>
  onSelectAnchor: (anchor: ChatAnchor) => void
  hasOlder?: boolean
  onLoadOlder?: () => void | Promise<void>
  /** Скрыть слой (открыта панель развёрнутого ответа). */
  hidden?: boolean
}

/**
 * Активный якорь шкалы по позиции прокрутки.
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
 * Слой навигации поверх ленты: две шкалы (правый — промпты, левый — ответы),
 * видны только когда курсор подходит к левой/правой границе области чата;
 * окно шкалы — на уровне курсора (центр — сообщение под курсором, ±3 соседа);
 * шорткаты `Alt+↑/↓`, `Alt+P`.
 */
export function ChatNavigatorLayer({
  groups,
  turn,
  scrollRef,
  containerRef,
  onSelectAnchor,
  hasOlder,
  onLoadOlder,
  hidden = false,
}: ChatNavigatorLayerProps) {
  const { deviceType } = useDevice()
  const isPhone = deviceType === 'phone'
  const { prompts, answers, promptsTruncated, answersTruncated } = useChatAnchors(groups, turn)

  // Отображаемые имена авторов промптов (не логины): каталог пользователей,
  // если инстанс его объявляет (`features.users`; в standalone его нет).
  const capabilities = useInstanceCapabilitiesStore((state) => state.capabilities)
  const usersFeature = capabilities?.features?.users === true
  const [authorDirectory, setAuthorDirectory] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!capabilities) {
      void useInstanceCapabilitiesStore.getState().load()
      return
    }
    if (!usersFeature) return
    let cancelled = false
    void loadAuthorDirectory().then((map) => {
      if (!cancelled) setAuthorDirectory(map)
    })
    return () => {
      cancelled = true
    }
  }, [capabilities, usersFeature])
  const resolveAuthorLabel = useCallback(
    (author?: string) => resolveAuthorDisplayName(author, authorDirectory),
    [authorDirectory],
  )

  const [openSide, setOpenSide] = useState<Side | null>(null)
  const [centerId, setCenterId] = useState<string | null>(null)
  const [anchorY, setAnchorY] = useState(0)
  const [nearStart, setNearStart] = useState(false)
  const [nearEnd, setNearEnd] = useState(false)
  const [activePromptId, setActivePromptId] = useState<string | null>(null)
  const [activeAnswerId, setActiveAnswerId] = useState<string | null>(null)
  const [pinned, setPinned] = useState<{ side: Side; id: string } | null>(null)

  const openTimerRef = useRef<number | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const pinTimerRef = useRef<number | null>(null)
  /** Открытая сторона для обработчиков без пересоздания колбэков. */
  const openSideRef = useRef<Side | null>(null)
  openSideRef.current = openSide
  const anchorYRef = useRef(anchorY)
  anchorYRef.current = anchorY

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

  // Скрытый слой (развёрнутый ответ) — окно закрываем.
  useEffect(() => {
    if (!hidden) return
    clearHoverTimers()
    setOpenSide(null)
  }, [hidden, clearHoverTimers])

  const scheduleOpen = useCallback(
    (side: Side) => {
      if (closeTimerRef.current != null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      if (openSideRef.current === side || openTimerRef.current != null) return
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null
        setOpenSide(side)
      }, HOVER_OPEN_DELAY_MS)
    },
    [],
  )

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current != null) return
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpenSide(null)
    }, HOVER_CLOSE_DELAY_MS)
  }, [])

  /** Курсор движется по шкале: якорь под ним — центр окна. */
  const handleHoverAnchor = useCallback(
    (side: Side, anchor: ChatAnchor) => {
      setCenterId(anchor.id)
      if (closeTimerRef.current != null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      scheduleOpen(side)
    },
    [scheduleOpen],
  )

  const togglePanel = (side: Side) => {
    clearHoverTimers()
    if (openSide === side) {
      setOpenSide(null)
      return
    }
    const list = side === 'end' ? prompts : answers
    if (list.length < MIN_RAIL_ANCHORS) return
    // Без курсора у края (Alt+P) окно ставим по центру области чата.
    const container = containerRef.current
    const near = side === 'end' ? nearEnd : nearStart
    if (!near && container) setAnchorY(container.clientHeight / 2)
    const activeId = side === 'end' ? activePromptId : activeAnswerId
    const center = list.find((anchor) => anchor.id === activeId) ?? list[list.length - 1]
    if (center) setCenterId(center.id)
    setOpenSide(side)
  }

  const selectAnchor = useCallback(
    (side: Side, anchor: ChatAnchor) => {
      setCenterId(anchor.id)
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

  // Курсор у левой/правой границы области чата → показываем шкалу этой стороны.
  useEffect(() => {
    if (hidden || isPhone) return
    const container = containerRef.current
    if (!container) return
    let raf: number | null = null
    let last: MouseEvent | null = null
    const apply = () => {
      raf = null
      const event = last
      if (!event) return
      const rect = container.getBoundingClientRect()
      const x = event.clientX - rect.left
      const start = x <= RAIL_HOT_ZONE_PX
      const end = x >= rect.width - RAIL_HOT_ZONE_PX
      // Уровень курсора — только пока он у края: движение по окну не должно
      // утаскивать окно за собой.
      if (start || end) setAnchorY(event.clientY - rect.top)
      setNearStart(start)
      setNearEnd(end)
    }
    const onMove = (event: MouseEvent) => {
      last = event
      if (raf == null) raf = requestAnimationFrame(apply)
    }
    const onLeave = () => {
      last = null
      setNearStart(false)
      setNearEnd(false)
    }
    container.addEventListener('mousemove', onMove)
    container.addEventListener('mouseleave', onLeave)
    return () => {
      container.removeEventListener('mousemove', onMove)
      container.removeEventListener('mouseleave', onLeave)
      if (raf != null) cancelAnimationFrame(raf)
    }
  }, [hidden, isPhone, containerRef])

  // Шорткаты: Alt+↑/↓ — соседний промпт, Alt+P — окно правой шкалы.
  useEffect(() => {
    if (hidden || isPhone) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const isUp = matchShortcut(event, 'alt+arrowup', { allowRepeat: true })
      const isDown = matchShortcut(event, 'alt+arrowdown', { allowRepeat: true })
      const isToggle = matchShortcut(event, 'alt+p')
      if (!isUp && !isDown && !isToggle) return
      const active = document.activeElement as HTMLElement | null
      if (isEditableEventTarget(event.target) || isEditableEventTarget(active)) return
      const inChat =
        !active || active === document.body || containerRef.current?.contains(active) === true
      if (!inChat) return

      if (isUp || isDown) {
        if (prompts.length === 0) return
        event.preventDefault()
        const currentId = pinned?.side === 'end' ? pinned.id : activePromptId
        let index = prompts.findIndex((anchor) => anchor.id === currentId)
        if (index < 0) index = isDown ? -1 : prompts.length
        const nextIndex =
          isDown
            ? Math.min(prompts.length - 1, index + 1)
            : Math.max(0, index - 1)
        const anchor = prompts[nextIndex]
        if (anchor) selectAnchor('end', anchor)
        return
      }

      if (isToggle) {
        event.preventDefault()
        if (openSideRef.current === 'end') {
          setOpenSide(null)
          return
        }
        const list = prompts
        if (list.length < MIN_RAIL_ANCHORS) return
        const center = list.find((anchor) => anchor.id === activePromptId) ?? list[list.length - 1]
        if (center) setCenterId(center.id)
        setAnchorY(anchorYRef.current)
        setOpenSide('end')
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
  ])

  // Догрузка старых страниц, если в загруженном окне не набралось якорей
  // (хвост сессии — автопрогон без реплик человека и т.п.): с капом страниц.
  // Следующая страница — когда предзагрузка изменила число якорей (эффект
  // перезапускается по их длине); счётчик не даёт зациклиться.
  const autoLoadedPagesRef = useRef(0)
  useEffect(() => {
    if (hidden || isPhone) return
    if (!hasOlder || !onLoadOlder) return
    if (prompts.length >= MIN_RAIL_ANCHORS && answers.length >= MIN_RAIL_ANCHORS) return
    if (autoLoadedPagesRef.current >= NAV_AUTOLOAD_MAX_PAGES) return
    autoLoadedPagesRef.current += 1
    void onLoadOlder()
  }, [hidden, isPhone, hasOlder, onLoadOlder, prompts.length, answers.length])

  const activePrompt = pinned?.side === 'end' ? pinned.id : activePromptId
  const activeAnswer = pinned?.side === 'start' ? pinned.id : activeAnswerId

  if (hidden || isPhone) return null

  const hasPromptRail = prompts.length >= MIN_RAIL_ANCHORS
  const hasAnswerRail = answers.length >= MIN_RAIL_ANCHORS
  const showPromptRail = hasPromptRail && (nearEnd || openSide === 'end')
  const showAnswerRail = hasAnswerRail && (nearStart || openSide === 'start')
  if (!hasPromptRail && !hasAnswerRail) return null

  const promptCenter = openSide === 'end' ? (prompts.find((a) => a.id === centerId) ?? null) : null
  const answerCenter = openSide === 'start' ? (answers.find((a) => a.id === centerId) ?? null) : null

  return (
    <div className="pointer-events-none absolute inset-0 z-10" data-testid="chat-navigator-layer">
      {showAnswerRail && (
        <div
          className="pointer-events-none absolute w-4"
          style={{ left: RAIL_EDGE_PX, ...RAIL_SLOT_VERTICAL }}
          data-testid="chat-navigator-slot-answer"
        >
          <ChatNavigatorRail
            side="start"
            anchors={answers}
            activeId={openSide === 'start' && centerId ? centerId : activeAnswer}
            onSelect={(anchor) => selectAnchor('start', anchor)}
            onHoverAnchor={(anchor) => handleHoverAnchor('start', anchor)}
            onOpenPanel={() => togglePanel('start')}
            onMouseEnter={() => scheduleOpen('start')}
            onMouseLeave={scheduleClose}
          />
        </div>
      )}
      {openSide === 'start' && hasAnswerRail && (
        <ChatNavigatorPanel
          side="start"
          anchors={answers}
          centerId={answerCenter?.id ?? centerId}
          anchorY={anchorY}
          truncated={answersTruncated}
          hasOlder={hasOlder}
          onLoadOlder={onLoadOlder}
          onSelect={(anchor) => selectAnchor('start', anchor)}
          onCenterChange={(anchor) => setCenterId(anchor.id)}
          onClose={() => setOpenSide(null)}
          onMouseEnter={clearHoverTimers}
          onMouseLeave={scheduleClose}
          resolveAuthorLabel={resolveAuthorLabel}
          style={{ left: PANEL_OFFSET_PX }}
        />
      )}

      {showPromptRail && (
        <div
          className="pointer-events-none absolute w-4"
          style={{ right: RAIL_EDGE_PX, ...RAIL_SLOT_VERTICAL }}
          data-testid="chat-navigator-slot-prompt"
        >
          <ChatNavigatorRail
            side="end"
            anchors={prompts}
            activeId={openSide === 'end' && centerId ? centerId : activePrompt}
            onSelect={(anchor) => selectAnchor('end', anchor)}
            onHoverAnchor={(anchor) => handleHoverAnchor('end', anchor)}
            onOpenPanel={() => togglePanel('end')}
            onMouseEnter={() => scheduleOpen('end')}
            onMouseLeave={scheduleClose}
          />
        </div>
      )}
      {openSide === 'end' && hasPromptRail && (
        <ChatNavigatorPanel
          side="end"
          anchors={prompts}
          centerId={promptCenter?.id ?? centerId}
          anchorY={anchorY}
          truncated={promptsTruncated}
          hasOlder={hasOlder}
          onLoadOlder={onLoadOlder}
          onSelect={(anchor) => selectAnchor('end', anchor)}
          onCenterChange={(anchor) => setCenterId(anchor.id)}
          onClose={() => setOpenSide(null)}
          onMouseEnter={clearHoverTimers}
          onMouseLeave={scheduleClose}
          resolveAuthorLabel={resolveAuthorLabel}
          style={{ right: PANEL_OFFSET_PX }}
        />
      )}
    </div>
  )
}
