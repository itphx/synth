/**
 * FloatingCornerToolbar: угловая плавающая панель действий вкладки.
 *
 * Общий примитив для типов вкладок центральной панели (чат — первый
 * потребитель: `ChatSelectionToolbar`). Панель живёт в углу контейнера-предка
 * (предок обязан быть `relative`) и **не** занимает места в потоке страницы.
 *
 * Механика показа:
 *  - наведение: у самого угла лежит маленький невидимый сенсор
 *    (`pointer-events-auto`, `aria-hidden`) — он и только он ловит мышь;
 *    уход мыши за пределы корня (сенсор + панель + триггер) скрывает панель
 *    с небольшой задержкой, чтобы не мигало при переходе «сенсор → панель»;
 *  - фокус: панель остаётся в DOM (Tab по её кнопкам достижим), `onFocusCapture`
 *    открывает её, `onBlurCapture` с `relatedTarget` вне корня — закрывает;
 *  - тач: маленькая кнопка-триггер (`pointer-coarse:flex hidden`) в углу —
 *    либо вызывает `trigger.onClick`, либо переключает «залипание» (тап-режим,
 *    закрытие — по нажатию вне корня);
 *  - `pinned`: панель открыта всегда (состояния наведения/фокуса/тапа
 *    игнорируются), триггер не рендерится.
 *
 * Слой: `z-30` — выше ленты сообщений (`MessageList`, `z-20`) и скролла, ниже
 * модалок (`z-50`).
 */
import { useCallback, useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { Icon, type IconName } from '../icon/Icon'

export type FloatingCorner = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left'

export interface FloatingCornerToolbarProps {
  /** Угол контейнера (предок должен быть `relative`). По умолчанию `top-right`. */
  corner?: FloatingCorner
  /** Закрепить панель открытой (например, активен режим выделения). */
  pinned?: boolean
  /** Доступное имя панели (`role="toolbar"`), i18n-строка. */
  label: string
  /** Маленькая кнопка-триггер в углу (для тач-указателя и как точка входа). */
  trigger?: { icon: IconName; label: string; onClick?: () => void }
  /** Содержимое панели. */
  children: ReactNode
  testId?: string
  className?: string
}

/**
 * Позиция корня по углу контейнера + направление роста содержимого.
 *
 * `flex-col-reverse` у нижних углов держит триггер у самого угла, а панель
 * растит вверх/внутрь контейнера.
 */
const CORNER_CLASSES: Record<FloatingCorner, string> = {
  'top-right': 'top-1.5 right-1.5 items-end flex-col',
  'top-left': 'top-1.5 left-1.5 items-start flex-col',
  'bottom-right': 'bottom-1.5 right-1.5 items-end flex-col-reverse',
  'bottom-left': 'bottom-1.5 left-1.5 items-start flex-col-reverse',
}

/** Положение невидимого сенсора наведения внутри корня — ровно в углу. */
const CORNER_SENSOR_CLASSES: Record<FloatingCorner, string> = {
  'top-right': 'top-0 right-0',
  'top-left': 'top-0 left-0',
  'bottom-right': 'bottom-0 right-0',
  'bottom-left': 'bottom-0 left-0',
}

/**
 * Задержка скрытия после ухода мыши. Нужна, чтобы переход «сенсор → панель»
 * (сенсор и панель — разные узлы) не гасил панель на один кадр.
 */
const HIDE_DELAY_MS = 160

export function FloatingCornerToolbar({
  corner = 'top-right',
  pinned = false,
  label,
  trigger,
  children,
  testId,
  className,
}: FloatingCornerToolbarProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Открыто наведением (сенсор/панель). */
  const [hoverOpen, setHoverOpen] = useState(false)
  /** Открыто клавиатурным фокусом внутри корня. */
  const [focusOpen, setFocusOpen] = useState(false)
  /** Открыто «залипшим» тапом по триггеру (тач-режим). */
  const [tapOpen, setTapOpen] = useState(false)

  const open = pinned || hoverOpen || focusOpen || tapOpen

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  // Таймер скрытия не должен пережить компонент.
  useEffect(() => clearCloseTimer, [clearCloseTimer])

  // `pinned` — панель открыта всегда; hover/focus/tap-состояние сбрасываем,
  // чтобы после снятия залипания панель не осталась открытой «сама по себе».
  useEffect(() => {
    if (!pinned) return
    clearCloseTimer()
    setHoverOpen(false)
    setFocusOpen(false)
    setTapOpen(false)
  }, [pinned, clearCloseTimer])

  // Тап-режим: закрытие по нажатию вне корня.
  useEffect(() => {
    if (!tapOpen || pinned) return
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current
      if (root && event.target instanceof Node && root.contains(event.target)) return
      setTapOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [tapOpen, pinned])

  const handleMouseEnter = useCallback(() => {
    if (pinned) return
    clearCloseTimer()
    setHoverOpen(true)
  }, [pinned, clearCloseTimer])

  const handleMouseLeave = useCallback(() => {
    if (pinned) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHoverOpen(false)
    }, HIDE_DELAY_MS)
  }, [pinned, clearCloseTimer])

  const handleFocusCapture = useCallback(() => {
    if (pinned) return
    clearCloseTimer()
    setFocusOpen(true)
  }, [pinned, clearCloseTimer])

  const handleBlurCapture = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (pinned) return
      const next = event.relatedTarget as Node | null
      if (next && rootRef.current?.contains(next)) return
      setFocusOpen(false)
    },
    [pinned],
  )

  const handleTriggerClick = useCallback(() => {
    if (trigger?.onClick) {
      trigger.onClick()
      return
    }
    // Тап-режим: панель «залипает» открытой до нажатия вне корня.
    clearCloseTimer()
    setTapOpen((prev) => !prev)
  }, [trigger, clearCloseTimer])

  return (
    <div
      ref={rootRef}
      data-open={open ? 'true' : 'false'}
      className={cn('pointer-events-none absolute z-30 flex gap-1', CORNER_CLASSES[corner], className)}
      onMouseEnter={pinned ? undefined : handleMouseEnter}
      onMouseLeave={pinned ? undefined : handleMouseLeave}
      onFocusCapture={pinned ? undefined : handleFocusCapture}
      onBlurCapture={pinned ? undefined : handleBlurCapture}
    >
      {/*
        Невидимый сенсор у самого угла: только он ловит наведение (панель в
        закрытом виде `pointer-events-none`), остальной контент вкладки не
        перехватывается. В DOM — раньше панели/триггера, чтобы те забирали
        клики в перекрытии (оба `relative`).
      */}
      <div
        aria-hidden="true"
        data-testid={testId ? `${testId}-sensor` : undefined}
        className={cn('pointer-events-auto absolute h-10 w-10', CORNER_SENSOR_CLASSES[corner])}
        onMouseEnter={pinned ? undefined : handleMouseEnter}
      />

      {trigger && !pinned && (
        <button
          type="button"
          onClick={handleTriggerClick}
          aria-label={trigger.label}
          title={trigger.label}
          data-testid={testId ? `${testId}-trigger` : undefined}
          className="pointer-events-auto relative hidden h-8 w-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground shadow-md transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:flex"
        >
          <Icon name={trigger.icon} className="size-4" />
        </button>
      )}

      <div
        role="toolbar"
        aria-label={label}
        data-testid={testId}
        className={cn(
          'relative flex items-center gap-1 rounded-lg border border-border bg-card px-1.5 py-1 shadow-md transition-opacity duration-150',
          open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        {children}
      </div>
    </div>
  )
}
