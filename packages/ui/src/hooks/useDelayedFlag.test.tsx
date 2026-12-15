import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { useDelayedFlag, PANEL_LOADING_DELAY_MS } from './useDelayedFlag'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Хост: рендерит значение хука в data-testid="flag". */
function Probe({ flag, delayMs }: { flag: boolean; delayMs?: number }) {
  const value = useDelayedFlag(flag, delayMs)
  return <span data-testid="flag">{value ? 'true' : 'false'}</span>
}

async function render(flag: boolean): Promise<{ container: HTMLElement; rerender: (next: boolean) => Promise<void> }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Probe flag={flag} />)
  })
  return {
    container,
    rerender: async (next: boolean) => {
      await act(async () => {
        root.render(<Probe flag={next} />)
      })
    },
  }
}

const value = (container: HTMLElement): string =>
  container.querySelector('[data-testid="flag"]')?.textContent ?? ''

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.useRealTimers()
})

describe('useDelayedFlag — отложенный индикатор', () => {
  it('быстрый флаг не показывается: снятие раньше задержки отменяет показ', async () => {
    const { container, rerender } = await render(false)
    expect(value(container)).toBe('false')

    await rerender(true)
    // Прошло меньше задержки — индикатор ещё скрыт.
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS - 10)
    })
    expect(value(container)).toBe('false')

    // Флаг снят до истечения задержки — таймер отменён, true не появляется.
    await rerender(false)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS * 2)
    })
    expect(value(container)).toBe('false')
  })

  it('долгий флаг показывается после задержки', async () => {
    const { container, rerender } = await render(false)
    await rerender(true)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS - 1)
    })
    expect(value(container)).toBe('false')

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(value(container)).toBe('true')
  })

  it('снятие флага немедленно скрывает индикатор', async () => {
    const { container, rerender } = await render(true)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS)
    })
    expect(value(container)).toBe('true')

    await rerender(false)
    expect(value(container)).toBe('false')
  })

  it('таймер очищается при размонтировании (без обновления состояния после unmount)', async () => {
    const { root } = await (async () => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      await act(async () => {
        root.render(<Probe flag />)
      })
      return { root }
    })()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await act(async () => {
      root.unmount()
    })
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS * 3)
    })
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})
