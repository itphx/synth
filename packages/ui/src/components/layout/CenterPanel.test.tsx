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

async function renderPanel(paneId?: string): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <CenterPanel paneId={paneId} />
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
