import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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

// Тяжёлые вкладки — заглушки: проверяется привязка подписи к активной
// секции, а не содержимое вкладок.
vi.mock('../chat/ChatTab', () => ({
  ChatTab: ({ tab }: { tab: { id: string; title: string } }) => (
    <div data-testid={`chat-tab-${tab.id}`}>{tab.title}</div>
  ),
}))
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
vi.mock('../chat/search/ChatSearchLayer', () => ({ ChatSearchLayer: () => null }))
vi.mock('../addon/AddonPanelTab', () => ({
  AddonPanelTab: () => <iframe title="addon" data-testid="addon-iframe" />,
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CenterPanel } from './CenterPanel'
import { RightPanelSessionCaption } from './RightPanelSessionCaption'
import { Sidebar } from './Sidebar'
import { DockedPanel } from './DockedPanel'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>{element}</TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

const chatTab = (id: string, sessionId: string, title = 'Chat'): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId },
})

const addonTab = (id: string): CenterTab => ({
  id,
  type: 'addon-panel',
  title: 'Addon',
  data: { addonPack: 'pack', addonPanelId: 'panel' },
})

const captionOf = (container: HTMLElement) =>
  container.querySelector('[data-testid="right-panel-session"]')

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'Session One' },
      { id: 's2', name: 'Session Two' },
    ],
  } as never)
  useProjectsStore.setState({ projects: [{ id: 'p1', name: 'Project One' }] } as never)
  useUIStore.setState({
    centerTabs: [chatTab('chat-s1', 's1', 'Chat One'), chatTab('chat-s2', 's2', 'Chat Two')],
    centerPanes: [
      { id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
      { id: 'pane-2', tabIds: ['chat-s2'], activeTabId: 'chat-s2' },
    ],
    activePaneId: 'pane-1',
    activeCenterTabId: 'chat-s1',
    selectedProjectId: null,
    leftPanelTab: 'projects',
    rightPanelTab: 'context',
  })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => root.unmount())
    container.remove()
  }
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('RightPanelSessionCaption — подпись привязанной сессии (pane-strict)', () => {
  it('при двух секциях показывает сессию активной секции', async () => {
    const container = await render(<RightPanelSessionCaption />)
    const caption = captionOf(container)
    expect(caption).not.toBeNull()
    expect(caption!.textContent).toBe('Session One')
    expect(caption!.getAttribute('data-session-id')).toBe('s1')
    expect(caption!.getAttribute('title')).toBe(enDict['rightPanel.sessionCaptionHint'])
  })

  it('активная вкладка addon-panel без sessionId не даёт сессии — «Нет сессии»', async () => {
    useUIStore.setState({
      centerTabs: [chatTab('chat-s1', 's1', 'Chat One'), addonTab('addon-1')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
        { id: 'pane-2', tabIds: ['addon-1'], activeTabId: 'addon-1' },
      ],
      activePaneId: 'pane-2',
      activeCenterTabId: 'addon-1',
    })
    const container = await render(<RightPanelSessionCaption />)
    const caption = captionOf(container)
    expect(caption!.textContent).toBe(enDict['rightPanel.noSession'])
    expect(caption!.getAttribute('data-session-id')).toBeNull()
  })

  it('при выделенном проекте показывает название проекта', async () => {
    useUIStore.setState({
      centerTabs: [chatTab('chat-s1', 's1', 'Chat One'), addonTab('addon-1')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
        { id: 'pane-2', tabIds: ['addon-1'], activeTabId: 'addon-1' },
      ],
      activePaneId: 'pane-2',
      activeCenterTabId: 'addon-1',
      selectedProjectId: 'p1',
    })
    const container = await render(<RightPanelSessionCaption />)
    expect(captionOf(container)!.textContent).toBe('Project One')
  })

  it('при одной секции подписи нет', async () => {
    useUIStore.setState({
      centerTabs: [chatTab('chat-s1', 's1', 'Chat One')],
      centerPanes: [{ id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'chat-s1',
    })
    const container = await render(<RightPanelSessionCaption />)
    expect(captionOf(container)).toBeNull()
  })

  it('неизвестная сессия — fallback на sessionId', async () => {
    useUIStore.setState({
      centerTabs: [chatTab('chat-s1', 's1', 'Chat One'), chatTab('chat-s9', 's9', 'Chat 9')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
        { id: 'pane-2', tabIds: ['chat-s9'], activeTabId: 'chat-s9' },
      ],
      activePaneId: 'pane-2',
      activeCenterTabId: 'chat-s9',
    })
    const container = await render(<RightPanelSessionCaption />)
    expect(captionOf(container)!.textContent).toBe('s9')
  })

  it('подпись стоит в шапке десктопной и мобильной правой панели (и не в левой)', async () => {
    const desktop = await render(
      <Sidebar side="right" width={360} isOpen onWidthChange={() => {}}>
        <div />
      </Sidebar>,
    )
    expect(captionOf(desktop)?.textContent).toBe('Session One')

    const mobile = await render(
      <DockedPanel side="right" fullWidth={false} onClose={() => {}} onTogglePin={() => {}}>
        <div />
      </DockedPanel>,
    )
    expect(captionOf(mobile)?.textContent).toBe('Session One')

    const left = await render(
      <Sidebar side="left" width={360} isOpen onWidthChange={() => {}}>
        <div />
      </Sidebar>,
    )
    expect(captionOf(left)).toBeNull()
  })
})

describe('Фокус второй секции переводит правую панель на её сессию', () => {
  it('pointerdown внутри второй секции → activeCenterTabId = вкладка s2, подпись показывает s2', async () => {
    const container = await render(
      <div>
        <CenterPanel paneId="pane-1" />
        <CenterPanel paneId="pane-2" />
        <RightPanelSessionCaption />
      </div>,
    )
    expect(useUIStore.getState().activePaneId).toBe('pane-1')
    expect(captionOf(container)!.textContent).toBe('Session One')

    const second = container.querySelector('[data-testid="chat-tab-chat-s2"]')!
    await act(async () => {
      second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })

    const state = useUIStore.getState()
    expect(state.activePaneId).toBe('pane-2')
    expect(state.activeCenterTabId).toBe('chat-s2')
    expect(captionOf(container)!.textContent).toBe('Session Two')
    expect(captionOf(container)!.getAttribute('data-session-id')).toBe('s2')
  })

  it('фокус внутри iframe второй секции переключает подпись на её сессию', async () => {
    useUIStore.setState({
      centerTabs: [chatTab('chat-s1', 's1', 'Chat One'), addonTab('addon-1')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
        { id: 'pane-2', tabIds: ['addon-1'], activeTabId: 'addon-1' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'chat-s1',
    })
    const container = await render(
      <div>
        <CenterPanel paneId="pane-1" />
        <CenterPanel paneId="pane-2" />
        <RightPanelSessionCaption />
      </div>,
    )
    const iframe = container.querySelector('iframe')!
    await act(async () => {
      iframe.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    expect(useUIStore.getState().activePaneId).toBe('pane-2')
    expect(useUIStore.getState().activeCenterTabId).toBe('addon-1')
    expect(captionOf(container)!.textContent).toBe(enDict['rightPanel.noSession'])
  })
})
