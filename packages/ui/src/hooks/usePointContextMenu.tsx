/**
 * Точка открытия контекстного меню (правый клик / долгий тап / клавиатура).
 *
 * Один хук даёт элементу-триггеру три способа открыть `CursorMenu` в точке и
 * сам рендерит меню (`menu` вставляется в разметку владельца):
 *
 * - ПКМ (`contextmenu`) — координаты события; нативное меню отменяется;
 * - долгий тап (touch/pen, `longPressMs`, отмена при сдвиге > `moveThreshold`
 *   и на отпускание/отмену указателя) — после срабатывания подавляется
 *   синтетический `click`, чтобы отпускание пальца не открыло сессию/не
 *   закрыло мобильный дровер; короткая вибрация, если `navigator.vibrate` есть;
 * - клавиатура (`Shift+F10` / `ContextMenu`) — у элемента-триггера, только
 *   когда в фокусе сам триггер (`e.target === e.currentTarget`), а не
 *   вложенная кнопка.
 *
 * Android Chrome на долгий тап тоже генерирует `contextmenu` — порядок событий
 * не фиксирован, поэтому дедупликация в обе стороны: пришедший `contextmenu`
 * отменяет наш таймер и открывает по координатам события, а `contextmenu`-эхо
 * после сработавшего таймера не переоткрывает меню (только `preventDefault`).
 *
 * `pointerdown` не вызывает `preventDefault()` — иначе ломаются прокрутка и
 * dnd-kit drag; выделение текста на строках гасится CSS (`styles/index.css`).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CursorMenu, type ContextMenuEntry } from '@/components/ui/contextMenu'

const DEFAULT_LONG_PRESS_MS = 500
const DEFAULT_MOVE_THRESHOLD = 10
/** Окно, в котором `contextmenu` считается эхом нашего long-press. */
const ECHO_WINDOW_MS = 1000
/** Через сколько снимается подавление `click` после long-press. */
const CLICK_SUPPRESS_RESET_MS = 1200
/** Короткая вибрация при срабатывании long-press (мс). */
const LONG_PRESS_VIBRATE_MS = 10

/** Пункты меню: готовый список или ленивый билдер (считается только при открытом меню). */
export type ContextMenuItems = ContextMenuEntry[] | (() => ContextMenuEntry[])

export interface UsePointContextMenuOptions {
  items: ContextMenuItems
  /** `false` — обработчики ничего не делают, меню не показывается. */
  enabled?: boolean
  testId?: string
  ariaLabel?: string
  /** Длительность долгого тапа, мс (по умолчанию 500). */
  longPressMs?: number
  /** Порог отмены долгого тапа при сдвиге, px (по умолчанию 10). */
  moveThreshold?: number
}

export interface UsePointContextMenuResult {
  /** `CursorMenu` или `null` — вставить в разметку владельца. */
  menu: React.ReactNode
  isOpen: boolean
  /** Открыть меню в точке (при открытом меню — обновить координаты). */
  openAt: (x: number, y: number) => void
  close: () => void
  triggerProps: {
    onContextMenu: React.MouseEventHandler<HTMLElement>
    onPointerDown: React.PointerEventHandler<HTMLElement>
    onPointerMove: React.PointerEventHandler<HTMLElement>
    onPointerUp: React.PointerEventHandler<HTMLElement>
    onPointerCancel: React.PointerEventHandler<HTMLElement>
    onClickCapture: React.MouseEventHandler<HTMLElement>
    onKeyDown: React.KeyboardEventHandler<HTMLElement>
  }
}

interface PressState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
}

interface Point {
  x: number
  y: number
}

export function usePointContextMenu(options: UsePointContextMenuOptions): UsePointContextMenuResult {
  const { items, enabled = true, testId, ariaLabel } = options
  const longPressMs = options.longPressMs ?? DEFAULT_LONG_PRESS_MS
  const moveThreshold = options.moveThreshold ?? DEFAULT_MOVE_THRESHOLD

  // Статический пустой список пунктов — открывать нечего: меню не рисуем и
  // событие не перехватываем (пустая рамка `CursorMenu` не появляется, а
  // `contextmenu` остаётся глобальному guard'у). Ленивый билдер в закрытом
  // состоянии не вызывается — его пустой результат закрывает меню при открытии.
  const staticItemsEmpty = typeof items !== 'function' && items.length === 0
  const active = enabled && !staticItemsEmpty

  const [point, setPoint] = useState<Point | null>(null)
  const pointRef = useRef<Point | null>(null)
  const enabledRef = useRef(active)
  enabledRef.current = active
  const optionsRef = useRef({ longPressMs, moveThreshold })
  optionsRef.current = { longPressMs, moveThreshold }

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pressRef = useRef<PressState | null>(null)
  const suppressClickRef = useRef(false)
  const suppressResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const echoUntilRef = useRef(0)

  const cancelLongPress = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pressRef.current = null
  }, [])

  const openAt = useCallback((x: number, y: number) => {
    if (!enabledRef.current) return
    pointRef.current = { x, y }
    setPoint({ x, y })
  }, [])

  /** Взводит подавление следующего `click` (как после long-press/Android-эха). */
  const armClickSuppression = useCallback(() => {
    suppressClickRef.current = true
    if (suppressResetTimerRef.current !== null) clearTimeout(suppressResetTimerRef.current)
    suppressResetTimerRef.current = setTimeout(() => {
      suppressResetTimerRef.current = null
      suppressClickRef.current = false
    }, CLICK_SUPPRESS_RESET_MS)
  }, [])

  const close = useCallback(() => {
    pointRef.current = null
    setPoint(null)
    // Снимаем взведённое подавление `click` и его таймер: иначе флаг, оставшийся
    // после выбора пункта/закрытия меню, «съест» следующий настоящий клик по строке.
    suppressClickRef.current = false
    if (suppressResetTimerRef.current !== null) {
      clearTimeout(suppressResetTimerRef.current)
      suppressResetTimerRef.current = null
    }
    // Закрытое меню не должно гасить эхо долгого тапа: иначе реальный ПКМ мышью
    // в пределах окна эха остался бы без меню (нативное погашено, наше — нет).
    echoUntilRef.current = 0
  }, [])

  // `enabled: false` (или пустой список пунктов) — сбрасываем незавершённое
  // нажатие и закрываем меню.
  useEffect(() => {
    if (active) return
    cancelLongPress()
    close()
  }, [active, cancelLongPress, close])

  // Чистим таймеры при размонтировании.
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      if (suppressResetTimerRef.current !== null) clearTimeout(suppressResetTimerRef.current)
    },
    [],
  )

  const onContextMenu = useCallback<React.MouseEventHandler<HTMLElement>>(
    (e) => {
      if (!enabledRef.current) return
      if (echoUntilRef.current > Date.now()) {
        // Эхо нашего же долгого тапа (Android Chrome): только гасим нативное меню.
        e.preventDefault()
        return
      }
      // `contextmenu` пришёл раньше/во время нашего таймера (Android): отменяем таймер.
      // Был активный touch-кандидат → после отпускания пальца может прилететь
      // синтетический `click`, поэтому взводим то же подавление, что и после
      // сработавшего long-press.
      const hadTouchPress = pressRef.current !== null
      cancelLongPress()
      if (hadTouchPress) armClickSuppression()
      e.preventDefault()
      e.stopPropagation()
      openAt(e.clientX, e.clientY)
    },
    [armClickSuppression, cancelLongPress, openAt],
  )

  const onPointerDown = useCallback<React.PointerEventHandler<HTMLElement>>(
    (e) => {
      if (!enabledRef.current) return
      if (e.button !== 0) return
      if (e.pointerType === 'mouse') return
      if (pointRef.current) return
      cancelLongPress()
      const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0
      pressRef.current = {
        pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const press = pressRef.current
        pressRef.current = null
        if (!press || !enabledRef.current) return
        echoUntilRef.current = Date.now() + ECHO_WINDOW_MS
        armClickSuppression()
        try {
          navigator.vibrate?.(LONG_PRESS_VIBRATE_MS)
        } catch {
          // Вибрация недоступна (jsdom, запрет политики) — не критично.
        }
        openAt(press.lastX, press.lastY)
      }, optionsRef.current.longPressMs)
    },
    [armClickSuppression, cancelLongPress, openAt],
  )

  const onPointerMove = useCallback<React.PointerEventHandler<HTMLElement>>(
    (e) => {
      const press = pressRef.current
      if (!press || timerRef.current === null) return
      const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0
      if (pointerId !== press.pointerId) {
        cancelLongPress()
        return
      }
      const dx = e.clientX - press.startX
      const dy = e.clientY - press.startY
      press.lastX = e.clientX
      press.lastY = e.clientY
      const threshold = optionsRef.current.moveThreshold
      if (dx * dx + dy * dy > threshold * threshold) cancelLongPress()
    },
    [cancelLongPress],
  )

  const onPointerUp = useCallback<React.PointerEventHandler<HTMLElement>>(
    () => cancelLongPress(),
    [cancelLongPress],
  )

  const onPointerCancel = useCallback<React.PointerEventHandler<HTMLElement>>(
    () => cancelLongPress(),
    [cancelLongPress],
  )

  const onClickCapture = useCallback<React.MouseEventHandler<HTMLElement>>((e) => {
    if (!suppressClickRef.current) return
    // Клик внутри самого меню (`CursorMenu` — портал, но в React-дереве потомок
    // триггера) подавлять нельзя: иначе первый тап по пункту после долгого тапа
    // «съедается» и `item.onClick()` не вызывается. Флаг не сбрасываем: меню
    // при выборе пункта закрывается (`close`) и сам снимает подавление, а если
    // оно останется открытым — следующий клик по строке всё ещё нужно погасить.
    const target = e.target as Element | null
    if (target && typeof target.closest === 'function' && target.closest('[data-cursor-menu]')) {
      return
    }
    suppressClickRef.current = false
    if (suppressResetTimerRef.current !== null) {
      clearTimeout(suppressResetTimerRef.current)
      suppressResetTimerRef.current = null
    }
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const onKeyDown = useCallback<React.KeyboardEventHandler<HTMLElement>>(
    (e) => {
      if (!enabledRef.current) return
      const isContextKey = (e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu'
      if (!isContextKey) return
      if (e.target !== e.currentTarget) return
      e.preventDefault()
      e.stopPropagation()
      const el = e.currentTarget
      const rect =
        typeof el.getBoundingClientRect === 'function'
          ? el.getBoundingClientRect()
          : { left: 0, bottom: 0 }
      openAt(rect.left + 8, rect.bottom + 4)
    },
    [openAt],
  )

  const triggerProps = useMemo(
    () => ({
      onContextMenu,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClickCapture,
      onKeyDown,
    }),
    [onContextMenu, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture, onKeyDown],
  )

  // Ленивые пункты: билдер вызывается только для открытого меню (и пересчитывается
  // при перерисовке, пока оно открыто), в закрытом состоянии — ни одного вызова.
  const resolvedItems = useMemo<ContextMenuEntry[]>(() => {
    if (!active || !point) return []
    return typeof items === 'function' ? items() : items
  }, [active, point, items])

  // Ленивый билдер вернул пустой список (или список опустел, пока меню открыто) —
  // закрываем меню: рамка без пунктов не должна оставаться на экране.
  useEffect(() => {
    if (point && resolvedItems.length === 0) close()
  }, [point, resolvedItems.length, close])

  const menu =
    active && point && resolvedItems.length > 0 ? (
      <CursorMenu
        x={point.x}
        y={point.y}
        items={resolvedItems}
        onClose={close}
        testId={testId}
        ariaLabel={ariaLabel}
      />
    ) : null

  return {
    menu,
    isOpen: point !== null && resolvedItems.length > 0,
    openAt,
    close,
    triggerProps,
  }
}
