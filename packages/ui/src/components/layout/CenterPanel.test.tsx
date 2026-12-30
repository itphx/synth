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

// Тяжёлые вкладки подменены заглушками: проверяется выбор активной вкладки
// колонки через реестр типов, а не содержимое вкладок.
vi.mock('../chat/ChatTab', () => ({
  ChatTab: ({ tab }: { tab: { title: string } }) => <div data-testid="chat-tab">{tab.title}</div>,
}))
vi.mock('../chat/FileViewerTab', () => ({
  FileViewerTab: ({ tab }: { tab: { title: string } }) => (
    <div data-testid="file-viewer-tab">{tab.title}</div>
  ),
}))
vi.mock('../chat/FileEditorTab', () => ({
  FileEditorTab: ({ tab }: { tab: { title: string } }) => (
    <div data-testid="file-editor-tab">{tab.title}</div>
  ),
}))
vi.mock('../chat/CommitDetailTab', () => ({ CommitDetailTab: () => <div data-testid="commit-tab" /> }))
vi.mock('../chat/GitDiffTab', () => ({ GitDiffTab: () => <div data-testid="git-diff-tab" /> }))
vi.mock('../pipelines/PipelineTab', () => ({ PipelineTab: () => <div data-testid="pipeline-tab" /> }))
vi.mock('../pipelines/PipelineRunTab', () => ({
  PipelineRunTab: () => <div data-testid="pipeline-run-tab" />,
}))
vi.mock('../terminal/TerminalView', () => ({ TerminalView: () => <div data-testid="terminal-tab" /> }))
vi.mock('../terminal/TerminalSessionView', () => ({
  TerminalSessionView: () => <div data-testid="terminal-session-tab" />,
}))
vi.mock('../processes/ProcessLogTab', () => ({
  ProcessLogTab: () => <div data-testid="process-log-tab" />,
}))
vi.mock('../processes/BlockingLogTab', () => ({
  BlockingLogTab: () => <div data-testid="blocking-log-tab" />,
}))
vi.mock('../chat/search/ChatSearchLayer', () => ({ ChatSearchLayer: () => null }))
// Вкладка аддона несёт iframe: проверяется фокус внутри iframe (pane-strict)
// и keep-alive такой вкладки в секции (iframe остаётся в DOM при переключении).
const addonMounts = vi.hoisted(() => ({ count: 0 }))
vi.mock('../addon/AddonPanelTab', () => ({
  AddonPanelTab: ({ tab }: { tab: { id: string; title: string } }) => {
    React.useEffect(() => {
      addonMounts.count += 1
    }, [])
    return <iframe title={tab.title} data-testid={`addon-iframe-${tab.id}`} />
  },
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CenterPanel } from './CenterPanel'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderPanel(paneId?: string, showActiveHighlight?: boolean): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <CenterPanel paneId={paneId} showActiveHighlight={showActiveHighlight} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

const chat = (id: string, title: string): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

const file = (id: string, title: string): CenterTab => ({
  id,
  type: 'file-viewer',
  title,
  data: { projectId: 'p1', filePath: title },
})

const addon = (id: string, title: string): CenterTab => ({
  id,
  type: 'addon-panel',
  title,
  data: { addonPack: 'pack', addonPanelId: 'panel' },
})

beforeEach(() => {
  useSessionsStore.setState({ sessions: [] } as never)
  useUIStore.setState({
    centerTabs: [chat('a', 'Chat A'), file('b', 'File B')],
    centerPanes: [
      { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
      { id: 'pane-2', tabIds: ['b'], activeTabId: 'b' },
    ],
    activePaneId: 'pane-1',
    activeCenterTabId: 'a',
  })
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
  vi.clearAllMocks()
})

describe('CenterPanel по paneId (PROP-165)', () => {
  it('рендерит активную вкладку своей колонки через реестр типов', async () => {
    const container = await renderPanel('pane-1')
    expect(container.querySelector('[data-testid="chat-tab"]')?.textContent).toBe('Chat A')
    expect(container.querySelector('[data-testid="file-viewer-tab"]')).toBeNull()
  })

  it('вторая колонка рендерит свою активную вкладку', async () => {
    const container = await renderPanel('pane-2')
    expect(container.querySelector('[data-testid="file-viewer-tab"]')?.textContent).toBe('File B')
    expect(container.querySelector('[data-testid="chat-tab"]')).toBeNull()
  })

  it('без paneId рендерит активную колонку', async () => {
    useUIStore.setState({ activePaneId: 'pane-2', activeCenterTabId: 'b' })
    const container = await renderPanel()
    expect(container.querySelector('[data-testid="file-viewer-tab"]')?.textContent).toBe('File B')
  })

  it('пустая колонка показывает EmptyState', async () => {
    useUIStore.setState({
      centerTabs: [],
      centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
      activePaneId: 'pane-1',
      activeCenterTabId: null,
    })
    const container = await renderPanel('pane-1')
    expect(container.textContent).toContain('No open tabs')
  })
})

describe('CenterPanel — drop-зоны кромок (вертикальный сплит)', () => {
  it('при одной секции рендерит верхнюю и нижнюю кромки', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A')],
      centerPanes: [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-1')
    expect(
      container.querySelector('[data-pane-drop-edge="pane-drop-edge-top:pane-1"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-pane-drop-edge="pane-drop-edge-bottom:pane-1"]'),
    ).not.toBeNull()
  })

  it('при двух секциях кромки не рендерятся', async () => {
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('[data-pane-drop-edge]')).toHaveLength(0)
  })
})

describe('CenterPanel — фокус секции и подсветка активной (pane-strict)', () => {
  it('pointerdown внутри неактивной секции переводит активность на неё', async () => {
    const container = await renderPanel('pane-2')
    const section = container.querySelector('[data-pane-panel="pane-2"]')
    expect(section?.getAttribute('data-pane-active')).toBe('false')

    await act(async () => {
      container
        .querySelector('[data-testid="file-viewer-tab"]')!
        .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })

    const state = useUIStore.getState()
    expect(state.activePaneId).toBe('pane-2')
    // Производный activeCenterTabId — активная вкладка новой активной секции.
    expect(state.activeCenterTabId).toBe('b')
    expect(section?.getAttribute('data-pane-active')).toBe('true')
  })

  it('focusin на iframe внутри секции переводит активность на неё', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A'), addon('x', 'Addon')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: ['x'], activeTabId: 'x' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-2')
    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()

    await act(async () => {
      iframe!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })

    expect(useUIStore.getState().activePaneId).toBe('pane-2')
    expect(useUIStore.getState().activeCenterTabId).toBe('x')
  })

  it('фокус в уже активной секции не пишет в стор повторно', async () => {
    const container = await renderPanel('pane-1')
    const before = useUIStore.getState()
    const target = container.querySelector('[data-testid="chat-tab"]')!

    await act(async () => {
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })

    expect(useUIStore.getState()).toBe(before)
  })

  it('подсвечивает активную секцию при двух секциях', async () => {
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('[data-pane-active-highlight]')).toHaveLength(1)
    expect(container.querySelector('[data-pane-panel="pane-1"]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-pane-panel="pane-1"]')!
        .querySelector('[data-pane-active-highlight]'),
    ).not.toBeNull()
  })

  it('не подсвечивает неактивную секцию', async () => {
    const container = await renderPanel('pane-2')
    expect(container.querySelectorAll('[data-pane-active-highlight]')).toHaveLength(0)
  })

  it('при одной секции подсветки нет', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A')],
      centerPanes: [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('[data-pane-active-highlight]')).toHaveLength(0)
  })

  it('showActiveHighlight=false (телефон) отключает подсветку', async () => {
    const container = await renderPanel('pane-1', false)
    expect(container.querySelectorAll('[data-pane-active-highlight]')).toHaveLength(0)
  })
})

describe('CenterPanel — keep-alive вкладок addon-panel', () => {
  beforeEach(() => {
    addonMounts.count = 0
    useUIStore.setState({
      centerTabs: [addon('x', 'Addon X'), addon('y', 'Addon Y')],
      centerPanes: [{ id: 'pane-1', tabIds: ['x', 'y'], activeTabId: 'x' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'x',
    })
  })

  it('переключение двух addon-panel вкладок не размонтирует скрытую (iframe остаётся в DOM)', async () => {
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('iframe')).toHaveLength(2)
    expect(addonMounts.count).toBe(2)
    // Активная — видима (`display: contents`), неактивная — скрыта (`hidden`).
    expect(container.querySelector('[data-keepalive-tab="x"]')?.className).toContain('contents')
    expect(container.querySelector('[data-keepalive-tab="y"]')?.className).toContain('hidden')

    await act(async () => {
      useUIStore.getState().setActiveCenterTab('y')
    })

    expect(container.querySelectorAll('iframe')).toHaveLength(2)
    expect(container.querySelector('[data-keepalive-tab="x"]')?.className).toContain('hidden')
    expect(container.querySelector('[data-keepalive-tab="y"]')?.className).toContain('contents')
    // Переключение — только смена видимости: iframe не пересоздавались.
    expect(addonMounts.count).toBe(2)

    // Обратно — тоже без перемонтирования.
    await act(async () => {
      useUIStore.getState().setActiveCenterTab('x')
    })
    expect(container.querySelectorAll('iframe')).toHaveLength(2)
    expect(addonMounts.count).toBe(2)
  })

  it('addon-panel вкладка остаётся смонтированной рядом с обычной (chat) вкладкой', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A'), addon('x', 'Addon X')],
      centerPanes: [{ id: 'pane-1', tabIds: ['a', 'x'], activeTabId: 'a' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-1')
    expect(container.querySelector('[data-testid="chat-tab"]')?.textContent).toBe('Chat A')
    // Скрытый iframe аддона уже в DOM.
    expect(container.querySelectorAll('iframe')).toHaveLength(1)
    expect(container.querySelector('[data-keepalive-tab="x"]')?.className).toContain('hidden')

    await act(async () => {
      useUIStore.getState().setActiveCenterTab('x')
    })
    // chat-вкладка (не keep-alive) размонтируется, как и раньше.
    expect(container.querySelector('[data-testid="chat-tab"]')).toBeNull()
    expect(container.querySelector('[data-keepalive-tab="x"]')?.className).toContain('contents')
    expect(addonMounts.count).toBe(1)

    await act(async () => {
      useUIStore.getState().setActiveCenterTab('a')
    })
    expect(container.querySelector('[data-testid="chat-tab"]')?.textContent).toBe('Chat A')
    expect(container.querySelectorAll('iframe')).toHaveLength(1)
    expect(addonMounts.count).toBe(1)
  })

  it('обычные вкладки (не addon-panel) ведут себя как раньше: рендерится только активная', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A'), chat('b', 'Chat B')],
      centerPanes: [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('[data-testid="chat-tab"]')).toHaveLength(1)
    expect(container.querySelector('[data-testid="chat-tab"]')?.textContent).toBe('Chat A')

    await act(async () => {
      useUIStore.getState().setActiveCenterTab('b')
    })
    expect(container.querySelectorAll('[data-testid="chat-tab"]')).toHaveLength(1)
    expect(container.querySelector('[data-testid="chat-tab"]')?.textContent).toBe('Chat B')
    // Keep-alive обёрток нет.
    expect(container.querySelectorAll('[data-keepalive-tab]')).toHaveLength(0)
  })

  it('закрытие addon-panel вкладки размонтирует её (keep-alive ≠ вечная жизнь)', async () => {
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('iframe')).toHaveLength(2)

    await act(async () => {
      useUIStore.getState().closeTab('y')
    })
    expect(container.querySelectorAll('iframe')).toHaveLength(1)
    expect(container.querySelector('[data-keepalive-tab="y"]')).toBeNull()
  })

  it('вкладка другой секции не рендерится в этой (keep-alive в пределах своей секции)', async () => {
    useUIStore.setState({
      centerTabs: [chat('a', 'Chat A'), addon('x', 'Addon X')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: ['x'], activeTabId: 'x' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'a',
    })
    const container = await renderPanel('pane-1')
    expect(container.querySelectorAll('iframe')).toHaveLength(0)
    expect(container.querySelector('[data-keepalive-tab="x"]')).toBeNull()
  })
})
