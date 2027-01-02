import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore/filesStore пишет в localStorage — в Node его нет.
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

vi.mock('@/lib/api/fsProbe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/fsProbe')>()
  return { ...actual, statFiles: vi.fn() }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { statFiles } from '@/lib/api/fsProbe'
import { invalidateFileExistenceCache } from '@/lib/chat/fileExistence'
import { useFilesStore } from '@/stores/filesStore'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { CENTER_PANE_1 } from '@/stores/centerTabs'
import { ToolCallPart } from './ToolCallPart'
import { ChatFileLinksProvider } from './fileLinksContext'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const statMock = vi.mocked(statFiles)
const EXISTING = new Set(['src/app.ts'])

const roots: Array<{ root: Root; container: HTMLElement }> = []

const chatTab = (id: string): CenterTab => ({
  id,
  type: 'chat',
  title: id,
  data: { sessionId: id },
})

function resetUiStore(): void {
  useUIStore.setState({
    centerTabs: [chatTab('chat-s1'), chatTab('b')],
    activeCenterTabId: 'chat-s1',
    centerPanes: [{ id: CENTER_PANE_1, tabIds: ['chat-s1', 'b'], activeTabId: 'chat-s1' }],
    activePaneId: CENTER_PANE_1,
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
    selectedProjectId: null,
    mobileLeftOpen: false,
    mobileLeftPinned: false,
  })
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderTool(call: Record<string, unknown>): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatFileLinksProvider projectId="p1">
          <ToolCallPart toolCall={call as never} resultFirst />
        </ChatFileLinksProvider>
      </I18nProvider>,
    )
  })
  // Карточка раскрывается кликом по заголовку — только тогда рендерится тело.
  const toggle = container.querySelector('[data-tool-call-toggle="1"]') as HTMLElement | null
  if (toggle) {
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }
  await flush()
  return container
}

function toolCall(name: string, content: string) {
  return {
    name,
    args: { path: 'src/app.ts' },
    callId: 'call-1',
    iteration: 0,
    status: 'done',
    startedAt: '2026-11-18T00:00:00Z',
    completedAt: '2026-11-18T00:00:01Z',
    result: { content },
  }
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  statMock.mockReset()
  statMock.mockImplementation(async (_projectId, paths) =>
    paths.map((path) => ({
      path,
      exists: EXISTING.has(path),
      isFile: EXISTING.has(path),
      kind: null,
    })),
  )
  invalidateFileExistenceCache()
  useFilesStore.setState({ revisionByProject: {}, fileRevisions: {} })
  resetUiStore()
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
})

describe('ToolCallPart: кликабельные пути в результате файлового тула', () => {
  it('read_file: существующий путь → ссылка, клик открывает preview-вкладку', async () => {
    const container = await renderTool(toolCall('read_file', 'src/app.ts\nconst a = 1'))

    const result = container.querySelector<HTMLElement>('[data-testid="tool-call-result-text"]')!
    const link = result.querySelector<HTMLAnchorElement>('a[data-file-path="src/app.ts"]')
    expect(link).not.toBeNull()
    expect(link!.textContent).toBe('src/app.ts')
    expect(result.textContent).toContain('src/app.ts')

    await act(async () => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    const s = useUIStore.getState()
    const tabId = 'file-p1/src/app.ts'
    expect(s.centerPanes[0]!.tabIds).toEqual(['chat-s1', tabId, 'b'])
    expect(s.centerPanes[0]!.activeTabId).toBe(tabId)
    const tab = s.centerTabs.find((t) => t.id === tabId)
    expect(tab?.type).toBe('file-viewer')
    expect(tab?.preview).toBe(true)
  })

  it('read_file с несуществующим путём — ссылок нет', async () => {
    const container = await renderTool(toolCall('read_file', 'missing.ts'))

    const result = container.querySelector<HTMLElement>('[data-testid="tool-call-result-text"]')!
    expect(result.querySelector('a[data-file-path]')).toBeNull()
    expect(result.textContent).toBe('missing.ts')
  })

  it('execute_shell: путь в результате ссылкой не становится, statFiles не вызывается', async () => {
    const container = await renderTool(toolCall('execute_shell', 'src/app.ts\nok'))

    const result = container.querySelector<HTMLElement>('[data-testid="tool-call-result-text"]')!
    expect(result.querySelector('a[data-file-path]')).toBeNull()
    expect(result.textContent).toContain('src/app.ts')
    expect(statMock).not.toHaveBeenCalled()
  })
})
