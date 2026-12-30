import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

vi.mock('./CenterPanel', () => ({
  CenterPanel: ({ paneId }: { paneId?: string }) => <div data-testid={`panel-${paneId}`} />,
}))
vi.mock('./CenterTabs', () => ({ DraggingTabOverlay: () => null }))
vi.mock('@/lib/terminalTabs', () => ({ verifyTerminalTabs: async () => {} }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { parsePaneDropEdge } from '@/lib/centerLayout'
import { CenterWorkspace } from './CenterWorkspace'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

type Listener = () => void
const media = { phone: false }
const listeners = new Set<Listener>()

function installMatchMedia(): void {
  const matchMedia = (query: string) => ({
    media: query,
    matches: query.includes('max-width: 768px') ? media.phone : false,
    onchange: null,
    addEventListener: (_type: 'change', listener: Listener) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: Listener) => listeners.delete(listener),
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
    dispatchEvent: () => false,
  })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia })
}

let observedWidth = 0
let observedHeight = 0
class StubResizeObserver {
  private cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void
  constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
    this.cb = cb
  }
  observe(): void {
    this.cb([{ contentRect: { width: observedWidth, height: observedHeight } }])
  }
  unobserve(): void {}
  disconnect(): void {}
}

async function renderWorkspace(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <CenterWorkspace />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

const tab = (id: string, title: string): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

function setTwoPanes(): void {
  useUIStore.setState({
    centerTabs: [tab('a', 'Chat A'), tab('b', 'Chat B')],
    centerPanes: [
      { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
      { id: 'pane-2', tabIds: ['b'], activeTabId: 'b' },
    ],
    activePaneId: 'pane-1',
    activeCenterTabId: 'a',
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
  })
}

function setOnePane(): void {
  useUIStore.setState({
    centerTabs: [tab('a', 'Chat A')],
    centerPanes: [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
    activePaneId: 'pane-1',
    activeCenterTabId: 'a',
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
  })
}

function pointer(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    pointerId: 1,
    pointerType: 'touch',
    clientX: x,
    clientY: y,
  })
}

beforeEach(() => {
  media.phone = false
  listeners.clear()
  observedWidth = 0
  observedHeight = 0
  useUIStore.setState({ centerPaneAxis: 'row', centerPaneColumnRatio: 0.5 })
  installMatchMedia()
  vi.stubGlobal('ResizeObserver', StubResizeObserver)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
  listeners.clear()
  delete (window as unknown as { matchMedia?: unknown }).matchMedia
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('CenterWorkspace — раскладка колонок (PROP-165)', () => {
  it('одна колонка — на всю ширину, без разделителя и переключателя', async () => {
    setOnePane()
    const container = await renderWorkspace()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
  })

  it('две колонки на десктопе — рядом с разделителем', async () => {
    setTwoPanes()
    const container = await renderWorkspace()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).not.toBeNull()
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
  })

  it('узкий контейнер (< 2×320 + разделитель) — только активная колонка, состояние второй сохраняется', async () => {
    observedWidth = 500
    setTwoPanes()
    useUIStore.setState({ activePaneId: 'pane-2', activeCenterTabId: 'b' })
    const container = await renderWorkspace()

    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    // Вторая колонка не потеряна в состоянии.
    expect(useUIStore.getState().centerPanes).toHaveLength(2)
  })

  it('вертикальная ось (column) — секции стопкой, разделитель горизонтальный', async () => {
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    useUIStore.setState({ centerPaneAxis: 'column', centerPaneColumnRatio: 0.6 })
    const container = await renderWorkspace()

    const two = container.querySelector('[data-center-two-panes]') as HTMLElement
    expect(two).not.toBeNull()
    expect(two.getAttribute('data-pane-axis')).toBe('column')
    expect(two.getAttribute('data-pane-layout')).toBe('column')
    expect(two.className).toContain('flex-col')
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()

    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep).not.toBeNull()
    expect(sep.getAttribute('aria-orientation')).toBe('horizontal')
    expect(sep.className).toContain('cursor-row-resize')

    // Доля первой секции из centerPaneColumnRatio (60% высоты).
    const first = container.querySelector('[data-pane-column="pane-1"]') as HTMLElement
    expect(first.style.flexBasis).toBe('60%')
  })

  it('горизонтальная ось по умолчанию — data-pane-axis=row и flex-row', async () => {
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    const container = await renderWorkspace()
    const two = container.querySelector('[data-center-two-panes]') as HTMLElement
    expect(two.getAttribute('data-pane-axis')).toBe('row')
    expect(two.className).toContain('flex-row')
    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep.getAttribute('aria-orientation')).toBe('vertical')
    expect(sep.getAttribute('title')).toBe(enDict['center.splitHandleToggleHint'])
  })

  it('низкий контейнер при column (< 2×180 + разделитель) — только активная секция', async () => {
    observedWidth = 1000
    observedHeight = 300
    setTwoPanes()
    useUIStore.setState({ centerPaneAxis: 'column', activePaneId: 'pane-2', activeCenterTabId: 'b' })
    const container = await renderWorkspace()

    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(useUIStore.getState().centerPanes).toHaveLength(2)
  })

  it('двойной клик по разделителю переключает ось row ↔ column', async () => {
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    const container = await renderWorkspace()
    const sep = container.querySelector('[role="separator"]') as HTMLElement

    await act(async () => {
      sep.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {})
    expect(useUIStore.getState().centerPaneAxis).toBe('column')
    expect(
      container.querySelector('[data-center-two-panes]')?.getAttribute('data-pane-axis'),
    ).toBe('column')

    const sep2 = container.querySelector('[role="separator"]') as HTMLElement
    await act(async () => {
      sep2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {})
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
    // Состав секций сохраняется.
    expect(useUIStore.getState().centerPanes.map((p) => p.id)).toEqual(['pane-1', 'pane-2'])
  })
})

describe('CenterWorkspace — мобильный пейджер (PROP-165)', () => {
  it('на телефоне при двух колонках — пилюли и только активная колонка', async () => {
    media.phone = true
    setTwoPanes()
    const container = await renderWorkspace()

    const switcher = container.querySelector('[data-pane-switcher]') as HTMLElement
    expect(switcher).not.toBeNull()
    const pills = [...switcher.querySelectorAll('[data-pane-pill]')] as HTMLButtonElement[]
    expect(pills).toHaveLength(2)
    expect(pills[0].textContent).toContain('Chat A')
    expect(pills[1].textContent).toContain('Chat B')
    expect(pills[0].getAttribute('aria-pressed')).toBe('true')
    expect(pills[1].getAttribute('aria-pressed')).toBe('false')

    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-2"]')).toBeNull()
  })

  it('нажатие на пилюлю переключает колонку', async () => {
    media.phone = true
    setTwoPanes()
    const container = await renderWorkspace()

    const pill2 = container.querySelector('[data-pane-pill="pane-2"]') as HTMLButtonElement
    await act(async () => {
      pill2.click()
    })

    expect(useUIStore.getState().activePaneId).toBe('pane-2')
    expect(useUIStore.getState().activeCenterTabId).toBe('b')
    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).toBeNull()
  })

  it('свайп влево переключает на следующую колонку, свайп вправо — обратно', async () => {
    media.phone = true
    setTwoPanes()
    const container = await renderWorkspace()
    const pager = container.querySelector('[data-pane-pager]') as HTMLElement

    await act(async () => {
      pager.dispatchEvent(pointer('pointerdown', 200, 100))
      pager.dispatchEvent(pointer('pointermove', 120, 100))
      pager.dispatchEvent(pointer('pointerup', 120, 100))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-2')

    await act(async () => {
      pager.dispatchEvent(pointer('pointerdown', 100, 100))
      pager.dispatchEvent(pointer('pointermove', 180, 100))
      pager.dispatchEvent(pointer('pointerup', 180, 100))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-1')
  })

  it('короткий свайп (< 60 px) колонку не переключает', async () => {
    media.phone = true
    setTwoPanes()
    const container = await renderWorkspace()
    const pager = container.querySelector('[data-pane-pager]') as HTMLElement

    await act(async () => {
      pager.dispatchEvent(pointer('pointerdown', 200, 100))
      pager.dispatchEvent(pointer('pointermove', 170, 100))
      pager.dispatchEvent(pointer('pointerup', 170, 100))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-1')
  })

  it('свайп, начатый на горизонтально прокручиваемом элементе, не переключает колонку', async () => {
    media.phone = true
    setTwoPanes()
    const container = await renderWorkspace()
    const pager = container.querySelector('[data-pane-pager]') as HTMLElement

    const scroller = document.createElement('div')
    scroller.style.overflowX = 'auto'
    Object.defineProperty(scroller, 'scrollWidth', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'clientWidth', { value: 100, configurable: true })
    pager.appendChild(scroller)

    await act(async () => {
      scroller.dispatchEvent(pointer('pointerdown', 200, 100))
      scroller.dispatchEvent(pointer('pointermove', 100, 100))
      scroller.dispatchEvent(pointer('pointerup', 100, 100))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-1')
  })

  it('при одной колонке на телефоне переключателя и свайпа нет', async () => {
    media.phone = true
    setOnePane()
    const container = await renderWorkspace()
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
  })

  it('на телефоне при column — пилюли и свайп остаются горизонтальными', async () => {
    media.phone = true
    setTwoPanes()
    useUIStore.setState({ centerPaneAxis: 'column' })
    const container = await renderWorkspace()

    expect(container.querySelector('[data-pane-switcher]')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    const pager = container.querySelector('[data-pane-pager]') as HTMLElement
    await act(async () => {
      pager.dispatchEvent(pointer('pointerdown', 200, 100))
      pager.dispatchEvent(pointer('pointermove', 120, 100))
      pager.dispatchEvent(pointer('pointerup', 120, 100))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-2')
  })
})

describe('CenterWorkspace — грип центрального сплиттера', () => {
  it('у сплиттера 3 точки (aria-hidden, pointer-events-none), ось row → flex-col', async () => {
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    const container = await renderWorkspace()

    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep).not.toBeNull()
    const grip = sep.querySelector('[aria-hidden="true"]') as HTMLElement
    expect(grip).not.toBeNull()
    expect(grip.className).toContain('pointer-events-none')
    expect(grip.className).toContain('flex-col')
    expect(grip.children).toHaveLength(3)
  })

  it('ось column → контейнер точек flex-row', async () => {
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    useUIStore.setState({ centerPaneAxis: 'column' })
    const container = await renderWorkspace()

    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep).not.toBeNull()
    const grip = sep.querySelector('[aria-hidden="true"]') as HTMLElement
    expect(grip).not.toBeNull()
    expect(grip.className).toContain('flex-row')
    expect(grip.children).toHaveLength(3)
  })
})

describe('CenterWorkspace — drop-зоны кромок (разбор цели)', () => {
  it('верхняя кромка — новая секция первой (before), нижняя — второй (after)', () => {
    expect(parsePaneDropEdge('pane-drop-edge-top:pane-1')).toEqual({
      paneId: 'pane-1',
      placement: 'before',
    })
    expect(parsePaneDropEdge('pane-drop-edge-bottom:pane-1')).toEqual({
      paneId: 'pane-1',
      placement: 'after',
    })
    expect(parsePaneDropEdge('pane-drop:pane-1')).toBeNull()
    expect(parsePaneDropEdge('tab-a')).toBeNull()
  })
})
