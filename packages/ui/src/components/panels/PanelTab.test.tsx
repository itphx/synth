import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { PanelTab, usePanelTabLoading } from './PanelTab'
import { PANEL_LOADING_DELAY_MS } from '@/hooks/useDelayedFlag'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(node)
  })
  return container
}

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

describe('PanelTab — каркас вкладки правой панели', () => {
  it('рендерит тело с прокруткой и переданным содержимым', async () => {
    const container = await render(
      <PanelTab>
        <span data-testid="content">hello</span>
      </PanelTab>,
    )
    const body = container.querySelector('[data-testid="panel-tab-body"]')
    expect(body).not.toBeNull()
    expect(body!.textContent).toContain('hello')
  })

  it('без footer не рендерит футер', async () => {
    const container = await render(
      <PanelTab>
        <span>body</span>
      </PanelTab>,
    )
    expect(container.querySelector('[data-testid="panel-tab-footer"]')).toBeNull()
  })

  it('с footer рендерит фиксированный футер с переданным содержимым', async () => {
    const container = await render(
      <PanelTab footer={<button type="button">Save</button>}>
        <span>body</span>
      </PanelTab>,
    )
    const footer = container.querySelector('[data-testid="panel-tab-footer"]')
    expect(footer).not.toBeNull()
    expect(footer!.textContent).toContain('Save')
  })

  it('пустой каркас (без children) рендерится — фоллбек Suspense', async () => {
    const container = await render(<PanelTab loading />)
    expect(container.querySelector('[data-testid="panel-tab-body"]')).not.toBeNull()
  })
})

describe('PanelTab — отложенная полоса загрузки вне потока', () => {
  async function renderWithRerender(node: React.ReactNode): Promise<{
    container: HTMLElement
    rerender: (next: React.ReactNode) => Promise<void>
  }> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(node)
    })
    return {
      container,
      rerender: async (next) => {
        await act(async () => {
          root.render(next)
        })
      },
    }
  }

  it('полоса абсолютная и не лежит в теле вкладки (не влияет на поток)', async () => {
    vi.useFakeTimers()
    const { container } = await renderWithRerender(<PanelTab loading>body</PanelTab>)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS)
    })
    const bar = container.querySelector('[data-testid="panel-loading-bar"]')
    expect(bar).not.toBeNull()
    const body = container.querySelector('[data-testid="panel-tab-body"]')
    expect(body!.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()
    expect(bar!.className).toContain('absolute')
    expect(bar!.className).toContain('pointer-events-none')
    expect(bar!.getAttribute('aria-hidden')).toBe('true')
  })

  it('полоса появляется только после задержки и снимается при loading=false', async () => {
    vi.useFakeTimers()
    const { container, rerender } = await renderWithRerender(<PanelTab loading>body</PanelTab>)
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS - 1)
    })
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).not.toBeNull()

    await rerender(<PanelTab loading={false}>body</PanelTab>)
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()
  })

  it('быстрый loading не показывает полосу', async () => {
    vi.useFakeTimers()
    const { container, rerender } = await renderWithRerender(<PanelTab loading>body</PanelTab>)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS - 1)
    })
    await rerender(<PanelTab loading={false}>body</PanelTab>)
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS * 2)
    })
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()
  })

  it('aria-busy отражает активную загрузку (корневую и секции)', async () => {
    vi.useFakeTimers()
    const { container, rerender } = await renderWithRerender(<PanelTab loading>body</PanelTab>)
    const body = container.querySelector('[data-testid="panel-tab-body"]')
    expect(body!.getAttribute('aria-busy')).toBe('true')

    await rerender(<PanelTab>body</PanelTab>)
    expect(body!.getAttribute('aria-busy')).toBeNull()
  })

  it('usePanelTabLoading(true) из ребёнка включает полосу и aria-busy', async () => {
    vi.useFakeTimers()

    function Child({ loading }: { loading: boolean }) {
      usePanelTabLoading(loading)
      return <span>child</span>
    }

    const { container, rerender } = await renderWithRerender(
      <PanelTab>
        <Child loading />
      </PanelTab>,
    )
    const body = container.querySelector('[data-testid="panel-tab-body"]')
    expect(body!.getAttribute('aria-busy')).toBe('true')

    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LOADING_DELAY_MS)
    })
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).not.toBeNull()

    await rerender(
      <PanelTab>
        <Child loading={false} />
      </PanelTab>,
    )
    expect(body!.getAttribute('aria-busy')).toBeNull()
    expect(container.querySelector('[data-testid="panel-loading-bar"]')).toBeNull()
  })

  it('usePanelTabLoading вне PanelTab — no-op', async () => {
    function Child() {
      usePanelTabLoading(true)
      return <span data-testid="child">ok</span>
    }
    const container = await render(<Child />)
    expect(container.querySelector('[data-testid="child"]')).not.toBeNull()
  })
})
