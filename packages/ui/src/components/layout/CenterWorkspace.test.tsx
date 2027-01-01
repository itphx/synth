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
const media = { phone: false, tablet: false }
const listeners = new Set<Listener>()

function installMatchMedia(): void {
  const matchMedia = (query: string) => ({
    media: query,
    matches: query.includes('max-width: 768px')
      ? media.phone
      : query.includes('(min-width: 769px)')
        ? media.tablet
        : false,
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

beforeEach(() => {
  media.phone = false
  media.tablet = false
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

describe('CenterWorkspace — мобильный режим: только стопка (ADR-166 §3)', () => {
  it('телефон, две секции: ось column (стопка), обе секции, разделитель горизонтальный', async () => {
    media.phone = true
    observedWidth = 400
    observedHeight = 800
    setTwoPanes() // в сторе сохранена десктопная ось row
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
    // Подсказка переключения оси на мобильном не показывается.
    expect(sep.getAttribute('title')).toBeNull()

    // Старого мобильного пейджера (пилюли/свайп) нет.
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
    expect(container.querySelector('[data-pane-pill]')).toBeNull()
    // Сохранённая десктопная ось не перезаписана.
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
  })

  it('планшет, две секции: та же стопка (ось column), вертикального разделителя нет', async () => {
    media.tablet = true
    observedWidth = 1000
    observedHeight = 800
    setTwoPanes()
    const container = await renderWorkspace()

    const two = container.querySelector('[data-center-two-panes]') as HTMLElement
    expect(two).not.toBeNull()
    expect(two.getAttribute('data-pane-axis')).toBe('column')
    expect(two.className).toContain('flex-col')
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()

    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep.getAttribute('aria-orientation')).toBe('horizontal')
    expect(sep.className).not.toContain('cursor-col-resize')
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
  })

  it('телефон: двойной клик по разделителю ось в сторе не меняет', async () => {
    media.phone = true
    observedWidth = 400
    observedHeight = 800
    setTwoPanes()
    const container = await renderWorkspace()
    const sep = container.querySelector('[role="separator"]') as HTMLElement

    await act(async () => {
      sep.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {})

    expect(useUIStore.getState().centerPaneAxis).toBe('row')
    expect(
      container.querySelector('[data-center-two-panes]')?.getAttribute('data-pane-axis'),
    ).toBe('column')
  })

  it('телефон, низкий контейнер (300 px): только активная секция, без переключателя', async () => {
    media.phone = true
    observedWidth = 400
    observedHeight = 300
    setTwoPanes()
    useUIStore.setState({ activePaneId: 'pane-2', activeCenterTabId: 'b' })
    const container = await renderWorkspace()

    expect(container.querySelector('[data-pane-narrow]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
    expect(container.querySelector('[data-pane-pill]')).toBeNull()
    // Вторая секция не потеряна в состоянии.
    expect(useUIStore.getState().centerPanes).toHaveLength(2)
  })

  it('телефон, одна секция: без разделителя и переключателя', async () => {
    media.phone = true
    setOnePane()
    const container = await renderWorkspace()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(container.querySelector('[data-pane-switcher]')).toBeNull()
    expect(container.querySelector('[data-testid="panel-pane-1"]')).not.toBeNull()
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
