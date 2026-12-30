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

// Счётчик монтирований содержимого вкладки: вход/выход fullscreen не должен
// пересоздавать `ChatTab` (см. ключ обёртки секции в `CenterWorkspace`).
const chatMounts = vi.hoisted(() => ({ count: 0 }))

vi.mock('../chat/ChatTab', async () => {
  const React = await import('react')
  return {
    ChatTab: ({ tab }: { tab: { title: string } }) => {
      // Счётчик именно монтирований (эффект с пустыми зависимостями), а не рендеров.
      React.useEffect(() => {
        chatMounts.count += 1
      }, [])
      return React.createElement('div', { 'data-testid': 'chat-tab' }, tab.title)
    },
  }
})
vi.mock('../chat/FileViewerTab', () => ({ FileViewerTab: () => <div /> }))
vi.mock('../chat/FileEditorTab', () => ({ FileEditorTab: () => <div /> }))
vi.mock('../chat/CommitDetailTab', () => ({ CommitDetailTab: () => <div /> }))
vi.mock('../chat/GitDiffTab', () => ({ GitDiffTab: () => <div /> }))
vi.mock('../pipelines/PipelineTab', () => ({ PipelineTab: () => <div /> }))
vi.mock('../pipelines/PipelineRunTab', () => ({ PipelineRunTab: () => <div /> }))
vi.mock('../terminal/TerminalView', () => ({ TerminalView: () => <div /> }))
vi.mock('../terminal/TerminalSessionView', () => ({ TerminalSessionView: () => <div /> }))
vi.mock('../processes/ProcessLogTab', () => ({ ProcessLogTab: () => <div /> }))
vi.mock('../processes/BlockingLogTab', () => ({ BlockingLogTab: () => <div /> }))
vi.mock('../addon/AddonPanelTab', () => ({ AddonPanelTab: () => <div /> }))
vi.mock('../chat/search/ChatSearchLayer', () => ({ ChatSearchLayer: () => null }))
vi.mock('@/lib/terminalTabs', () => ({ verifyTerminalTabs: async () => {} }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CenterWorkspace } from './CenterWorkspace'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

type Listener = () => void
const listeners = new Set<Listener>()

function installMatchMedia(): void {
  const matchMedia = (query: string) => ({
    media: query,
    matches: false,
    onchange: null,
    addEventListener: (_type: 'change', listener: Listener) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: Listener) => listeners.delete(listener),
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
    dispatchEvent: () => false,
  })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia })
}

class StubResizeObserver {
  observe(): void {}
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
        <TooltipProvider>
          <CenterWorkspace />
        </TooltipProvider>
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
    centerExpandedPaneId: null,
    centerFullscreenPaneId: null,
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
    centerExpandedPaneId: null,
    centerFullscreenPaneId: null,
  })
}

function column(container: HTMLElement, paneId: string): HTMLElement {
  return container.querySelector(`[data-pane-column="${paneId}"]`) as HTMLElement
}

function panel(container: HTMLElement, paneId: string): HTMLElement {
  return container.querySelector(`[data-pane-panel="${paneId}"]`) as HTMLElement
}

beforeEach(() => {
  chatMounts.count = 0
  listeners.clear()
  installMatchMedia()
  vi.stubGlobal('ResizeObserver', StubResizeObserver)
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useSessionsStore.setState({ sessions: [] } as never)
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

describe('CenterWorkspace — режим expanded (временное расширение секции)', () => {
  it('одна секция на всю область, соседняя hidden, сплиттера нет, шапка (CenterTabs) осталась', async () => {
    setTwoPanes()
    useUIStore.setState({ centerExpandedPaneId: 'pane-1' })
    const container = await renderWorkspace()

    const single = container.querySelector('[data-center-single-pane]') as HTMLElement
    expect(single).not.toBeNull()
    expect(single.getAttribute('data-pane-mode')).toBe('expanded')

    expect(column(container, 'pane-1').classList.contains('hidden')).toBe(false)
    expect(column(container, 'pane-1').classList.contains('flex')).toBe(true)
    expect(column(container, 'pane-2').classList.contains('hidden')).toBe(true)

    // Сплиттера нет; переключателя/пейджера нет.
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(container.querySelector('[data-center-two-panes]')).toBeNull()

    // Шапка вкладок осталась (не fullscreen): кнопки шапки и вкладка на месте.
    expect(panel(container, 'pane-1').querySelector('[data-action="pane-expand"]')).not.toBeNull()
    expect(panel(container, 'pane-1').querySelector('[data-tab-id="a"]')).not.toBeNull()
    expect(container.querySelector('[data-pane-fullscreen-bar]')).toBeNull()

    // Невидимая секция смонтирована (hidden), а не удалена.
    expect(panel(container, 'pane-2')).not.toBeNull()
    expect(panel(container, 'pane-2').querySelector('[data-testid="chat-tab"]')?.textContent).toBe(
      'Chat B',
    )
  })

  it('expanded у второй секции: видима вторая, первая hidden', async () => {
    setTwoPanes()
    useUIStore.setState({ centerExpandedPaneId: 'pane-2' })
    const container = await renderWorkspace()

    const single = container.querySelector('[data-center-single-pane]') as HTMLElement
    expect(single.getAttribute('data-pane-mode')).toBe('expanded')
    expect(column(container, 'pane-2').classList.contains('hidden')).toBe(false)
    expect(column(container, 'pane-1').classList.contains('hidden')).toBe(true)
    expect(container.querySelector('[role="separator"]')).toBeNull()
    expect(panel(container, 'pane-2').querySelector('[data-testid="chat-tab"]')?.textContent).toBe(
      'Chat B',
    )
  })
})

describe('CenterWorkspace — режим fullscreen', () => {
  it('одна секция на всю область, полоса показывает title активной вкладки, шапки вкладок нет', async () => {
    setTwoPanes()
    // Полноэкранная секция — pane-2 (активна при этом pane-1: режим сам по себе
    // определяет видимую секцию).
    useUIStore.setState({ centerFullscreenPaneId: 'pane-2' })
    const container = await renderWorkspace()

    const single = container.querySelector('[data-center-single-pane]') as HTMLElement
    expect(single).not.toBeNull()
    expect(single.getAttribute('data-pane-mode')).toBe('fullscreen')

    expect(column(container, 'pane-2').classList.contains('hidden')).toBe(false)
    expect(column(container, 'pane-1').classList.contains('hidden')).toBe(true)
    expect(container.querySelector('[role="separator"]')).toBeNull()

    const visible = panel(container, 'pane-2')
    const bar = visible.querySelector('[data-pane-fullscreen-bar]') as HTMLElement
    expect(bar).not.toBeNull()
    expect(bar.textContent).toContain('Chat B')
    expect(bar.querySelector('svg')).not.toBeNull()

    // Вместо шапки вкладок — полоса fullscreen.
    expect(visible.querySelector('[data-tab-id]')).toBeNull()
    expect(visible.querySelector('[data-action="pane-expand"]')).toBeNull()

    // Кнопка выхода присутствует.
    expect(bar.querySelector('[data-action="exit-fullscreen"]')).not.toBeNull()
  })

  it('клик exit-fullscreen сбрасывает centerFullscreenPaneId', async () => {
    setTwoPanes()
    useUIStore.setState({ centerFullscreenPaneId: 'pane-2' })
    const container = await renderWorkspace()

    const exit = panel(container, 'pane-2').querySelector(
      '[data-action="exit-fullscreen"]',
    ) as HTMLButtonElement
    expect(exit).not.toBeNull()

    await act(async () => {
      exit.click()
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
    expect(container.querySelector('[data-center-single-pane]')).toBeNull()
    expect(container.querySelector('[data-center-two-panes]')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).not.toBeNull()
  })

  it('Escape сбрасывает fullscreen', async () => {
    setTwoPanes()
    useUIStore.setState({ centerFullscreenPaneId: 'pane-2' })
    await renderWorkspace()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
  })

  it('Escape с defaultPrevented не сбрасывает fullscreen', async () => {
    setTwoPanes()
    useUIStore.setState({ centerFullscreenPaneId: 'pane-2' })
    await renderWorkspace()

    await act(async () => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      event.preventDefault()
      expect(event.defaultPrevented).toBe(true)
      window.dispatchEvent(event)
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBe('pane-2')
  })

  it('Escape при неактивном fullscreen — no-op', async () => {
    setOnePane()
    await renderWorkspace()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })

    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
  })

  it('одна секция: вход/выход fullscreen не пересоздаёт содержимое вкладки', async () => {
    setOnePane()
    const container = await renderWorkspace()

    const tabBefore = container.querySelector('[data-testid="chat-tab"]') as HTMLElement
    const sectionBefore = panel(container, 'pane-1')
    expect(tabBefore).not.toBeNull()
    expect(chatMounts.count).toBe(1)

    await act(async () => {
      useUIStore.getState().togglePaneFullscreen('pane-1')
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBe('pane-1')
    expect(container.querySelector('[data-pane-fullscreen-bar]')).not.toBeNull()
    expect(chatMounts.count).toBe(1)
    expect(panel(container, 'pane-1')).toBe(sectionBefore)
    expect(container.querySelector('[data-testid="chat-tab"]')).toBe(tabBefore)

    await act(async () => {
      ;(
        container.querySelector('[data-action="exit-fullscreen"]') as HTMLButtonElement
      ).click()
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
    expect(container.querySelector('[data-pane-fullscreen-bar]')).toBeNull()
    expect(panel(container, 'pane-1').querySelector('[data-tab-id="a"]')).not.toBeNull()
    expect(chatMounts.count).toBe(1)
    expect(panel(container, 'pane-1')).toBe(sectionBefore)
    expect(container.querySelector('[data-testid="chat-tab"]')).toBe(tabBefore)
  })

  it('две секции: вход/выход fullscreen не пересоздаёт содержимое вкладок', async () => {
    setTwoPanes()
    const container = await renderWorkspace()

    const tabA = panel(container, 'pane-1').querySelector('[data-testid="chat-tab"]')
    const tabB = panel(container, 'pane-2').querySelector('[data-testid="chat-tab"]')
    const sectionB = panel(container, 'pane-2')
    expect(chatMounts.count).toBe(2)

    await act(async () => {
      useUIStore.getState().togglePaneFullscreen('pane-2')
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBe('pane-2')
    expect(chatMounts.count).toBe(2)
    expect(panel(container, 'pane-2')).toBe(sectionB)
    expect(panel(container, 'pane-2').querySelector('[data-testid="chat-tab"]')).toBe(tabB)
    expect(panel(container, 'pane-1').querySelector('[data-testid="chat-tab"]')).toBe(tabA)

    await act(async () => {
      useUIStore.getState().setCenterFullscreenPane(null)
    })
    await act(async () => {})

    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
    expect(chatMounts.count).toBe(2)
    expect(panel(container, 'pane-2').querySelector('[data-pane-fullscreen-bar]')).toBeNull()
    expect(panel(container, 'pane-2').querySelector('[data-tab-id="b"]')).not.toBeNull()
    expect(panel(container, 'pane-2')).toBe(sectionB)
  })
})
