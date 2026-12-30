import { useCallback, useRef } from 'react'
import { cn } from '@/lib/utils'

interface ResizeHandleProps {
  position: 'left' | 'right'
  onResize: (delta: number) => void
  onResizeStart?: () => void
  onResizeEnd?: () => void
  /** Ось перемещения разделителя: `x` — по горизонтали (по умолчанию), `y` — по вертикали. */
  direction?: 'x' | 'y'
  /** Подсказка при наведении (например, двойной клик — сменить ориентацию). */
  title?: string
  /** Двойной клик по разделителю. */
  onDoubleClick?: () => void
  /**
   * Доп. классы позиционирования/ширины. По умолчанию — полоса 3px у края
   * (боковые панели); сплиттер центра передаёт `inset-x-0 w-full`, чтобы
   * подсветка при наведении покрывала всю его ширину (PROP-165).
   */
  className?: string
  /**
   * «Грип» — три точки по центру разделителя (читается как интерактивный).
   * Декор (`aria-hidden`, `pointer-events-none`), drag не мешает.
   */
  grip?: boolean
}

export const ResizeHandle = ({
  position,
  onResize,
  onResizeStart,
  onResizeEnd,
  direction = 'x',
  title,
  onDoubleClick,
  className,
  grip = false,
}: ResizeHandleProps) => {
  const isResizingRef = useRef(false)
  const activePointerIdRef = useRef<number | null>(null)
  const lastPosRef = useRef(0)

  const handlePointerDown = useCallback(
    (event: React.PointerEvent) => {
      event.currentTarget.setPointerCapture(event.pointerId)
      activePointerIdRef.current = event.pointerId
      lastPosRef.current = direction === 'y' ? event.clientY : event.clientX
      isResizingRef.current = true
      onResizeStart?.()
      event.preventDefault()
    },
    [direction, onResizeStart]
  )

  const handlePointerMove = useCallback(
    (event: React.PointerEvent) => {
      if (!isResizingRef.current || activePointerIdRef.current !== event.pointerId) {
        return
      }

      const coord = direction === 'y' ? event.clientY : event.clientX
      const delta = coord - lastPosRef.current
      lastPosRef.current = coord
      // По вертикали первая секция — верхняя: движение вниз растёт её долю.
      const signedDelta = direction === 'y' ? delta : position === 'left' ? -delta : delta
      onResize(signedDelta)
    },
    [direction, position, onResize]
  )

  const handlePointerUp = useCallback(
    (event: React.PointerEvent) => {
      if (activePointerIdRef.current !== event.pointerId) return
      event.currentTarget.releasePointerCapture(event.pointerId)
      activePointerIdRef.current = null
      isResizingRef.current = false
      onResizeEnd?.()
    },
    [onResizeEnd]
  )

  return (
    <div
      className={cn(
        'absolute hover:bg-primary transition-colors',
        direction === 'y'
          ? 'left-0 top-0 h-[0.1875rem] w-full cursor-row-resize'
          : 'top-0 h-full w-[0.1875rem] cursor-col-resize',
        direction === 'x' && (position === 'right' ? 'right-0' : 'left-0'),
        className,
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={onDoubleClick}
      title={title}
      role="separator"
      aria-orientation={direction === 'y' ? 'horizontal' : 'vertical'}
    >
      {grip && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-0.5',
            direction === 'y' ? 'flex-row' : 'flex-col',
          )}
        >
          <span className="size-1 rounded-full bg-muted-foreground/60" />
          <span className="size-1 rounded-full bg-muted-foreground/60" />
          <span className="size-1 rounded-full bg-muted-foreground/60" />
        </span>
      )}
    </div>
  )
}
