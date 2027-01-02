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

// Подсветка shiki в тесте ссылок не нужна.
vi.mock('@/lib/markdown/highlight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/markdown/highlight')>()
  return { ...actual, highlightCode: vi.fn(async () => null) }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { statFiles } from '@/lib/api/fsProbe'
import { invalidateFileExistenceCache } from '@/lib/chat/fileExistence'
import { useFilesStore } from '@/stores/filesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionData } from '@/lib/api/sessions'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { CENTER_PANE_1 } from '@/stores/centerTabs'
import { MarkdownContent } from './MarkdownContent'
import { ChatFileLinksProvider } from './fileLinksContext'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const statMock = vi.mocked(statFiles)

const EXISTING = new Set(['src/app.ts', 'docs/a.md'])

const roots: Array<{ root: Root; container: HTMLElement }> = []

function sessionFixture(id: string, projectId = 'p1', worktree = false): SessionData {
  return {
    id,
    name: null,
    user_id: null,
    owner_id: null,
    project_id: projectId,
    pending_messages: [],
    status: { blocked: null },
    settings: {},
    sticky_notes: [],
    summarization_pending: false,
    can_summarize: false,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    processor_running: null,
    created_at: '',
    updated_at: '',
    worktree: worktree
      ? {
          worktree_id: `w-${id}`,
          project_id: projectId,
          repo_path: null,
          directory: `/ws/.worktrees/${projectId}/${id}`,
          branch: 'feature/x',
        }
      : null,
  }
}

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

/** Дождаться асинхронного прохода разметки ссылок (statFiles → emit → эффект). */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderMarkdown(
  content: string,
  opts: { withProvider?: boolean; projectId?: string; sessionId?: string } = {},
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  const withProvider = opts.withProvider !== false
  const tree = withProvider ? (
    <I18nProvider>
      <ChatFileLinksProvider projectId={opts.projectId ?? 'p1'} sessionId={opts.sessionId}>
        <MarkdownContent content={content} />
      </ChatFileLinksProvider>
    </I18nProvider>
  ) : (
    <I18nProvider>
      <MarkdownContent content={content} />
    </I18nProvider>
  )
  await act(async () => {
    root.render(tree)
  })
  await flush()
  return container
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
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
  useSessionsStore.setState({ sessions: [] })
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

describe('MarkdownContent: кликабельные пути к файлам', () => {
  it('существующий путь в тексте → ссылка; клик открывает preview-вкладку справа от активной', async () => {
    const container = await renderMarkdown('Открой src/app.ts и проверь')

    const link = container.querySelector<HTMLAnchorElement>('a[data-file-path="src/app.ts"]')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe('#')
    expect(link!.textContent).toBe('src/app.ts')
    expect(link!.classList.contains('md-file-link')).toBe(true)

    await click(link!)

    const s = useUIStore.getState()
    const tabId = 'file-p1/src/app.ts'
    expect(s.centerPanes[0]!.tabIds).toEqual(['chat-s1', tabId, 'b'])
    expect(s.centerPanes[0]!.activeTabId).toBe(tabId)
    expect(s.activeCenterTabId).toBe(tabId)
    const tab = s.centerTabs.find((t) => t.id === tabId)
    expect(tab).toBeDefined()
    expect(tab!.type).toBe('file-viewer')
    expect(tab!.preview).toBe(true)
    expect(tab!.title).toBe('app.ts')
    expect(tab!.data).toMatchObject({ projectId: 'p1', filePath: 'src/app.ts' })
  })

  it('существующий путь в inline-коде → ссылка внутри code', async () => {
    const container = await renderMarkdown('Смотри `src/app.ts`')

    const link = container.querySelector<HTMLAnchorElement>('code a[data-file-path="src/app.ts"]')
    expect(link).not.toBeNull()
    expect(link!.textContent).toBe('src/app.ts')
    expect(container.textContent?.trim()).toBe('Смотри src/app.ts')
  })

  it('markdown-ссылка с относительным href на существующий файл → data-file-path + href="#"', async () => {
    const container = await renderMarkdown('Открыть [файл](docs/a.md)')

    const link = container.querySelector<HTMLAnchorElement>('a')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('data-file-path')).toBe('docs/a.md')
    expect(link!.getAttribute('href')).toBe('#')
    expect(link!.textContent).toBe('файл')

    await click(link!)
    const s = useUIStore.getState()
    expect(s.centerPanes[0]!.tabIds).toEqual(['chat-s1', 'file-p1/docs/a.md', 'b'])
    expect(s.centerPanes[0]!.activeTabId).toBe('file-p1/docs/a.md')
  })

  it('несуществующий путь ссылкой не становится (текст и md-ссылка не тронуты)', async () => {
    const container = await renderMarkdown('Открой missing.ts и [файл](missing.md)')

    expect(container.querySelector('a[data-file-path]')).toBeNull()
    expect(container.textContent).toContain('missing.ts')
    const mdLink = container.querySelector<HTMLAnchorElement>('a')
    expect(mdLink).not.toBeNull()
    expect(mdLink!.getAttribute('href')).toBe('missing.md')
    expect(mdLink!.hasAttribute('data-file-path')).toBe(false)
  })

  it('существующий и несуществующий пути в одной реплике: ссылка только у существующего', async () => {
    const container = await renderMarkdown('Есть src/app.ts, нет missing.ts')

    const links = container.querySelectorAll<HTMLAnchorElement>('a[data-file-path]')
    expect(links).toHaveLength(1)
    expect(links[0]!.getAttribute('data-file-path')).toBe('src/app.ts')
    expect(container.textContent?.trim()).toBe('Есть src/app.ts, нет missing.ts')
  })

  it('без провайдера ссылки не создаются, statFiles не вызывается', async () => {
    const container = await renderMarkdown('Открой src/app.ts', { withProvider: false })

    expect(container.querySelector('a[data-file-path]')).toBeNull()
    expect(container.textContent?.trim()).toBe('Открой src/app.ts')
    expect(statMock).not.toHaveBeenCalled()
  })

  it('worktree-сессия: statFiles с session_id, клик открывает вкладку с data.sessionId', async () => {
    useSessionsStore.setState({ sessions: [sessionFixture('s1', 'p1', true)] })
    const container = await renderMarkdown('Открой src/app.ts', { sessionId: 's1' })

    // Проверка существования идёт по рабочему каталогу сессии (`session_id`).
    expect(statMock).toHaveBeenCalled()
    expect(statMock.mock.calls[0]![2]).toBe('s1')

    const link = container.querySelector<HTMLAnchorElement>('a[data-file-path="src/app.ts"]')
    expect(link).not.toBeNull()
    await click(link!)

    const s = useUIStore.getState()
    const tabId = 'file-s:s1/src/app.ts'
    expect(s.centerPanes[0]!.tabIds).toEqual(['chat-s1', tabId, 'b'])
    expect(s.activeCenterTabId).toBe(tabId)
    const tab = s.centerTabs.find((t) => t.id === tabId)
    expect(tab).toBeDefined()
    expect(tab!.preview).toBe(true)
    expect(tab!.data).toMatchObject({
      projectId: 'p1',
      filePath: 'src/app.ts',
      sessionId: 's1',
    })
    // Проектная вкладка того же пути не создаётся (нет коллизии).
    expect(s.centerTabs.find((t) => t.id === 'file-p1/src/app.ts')).toBeUndefined()
  })

  it('сессия без worktree: statFiles без session_id, клик открывает проектную вкладку', async () => {
    useSessionsStore.setState({ sessions: [sessionFixture('s1', 'p1', false)] })
    const container = await renderMarkdown('Открой src/app.ts', { sessionId: 's1' })

    // Обычная сессия: рабочий каталог — project.workspace, session_id не уходит.
    expect(statMock).toHaveBeenCalled()
    expect(statMock.mock.calls[0]![2]).toBeUndefined()

    const link = container.querySelector<HTMLAnchorElement>('a[data-file-path="src/app.ts"]')
    expect(link).not.toBeNull()
    await click(link!)

    const s = useUIStore.getState()
    expect(s.centerPanes[0]!.tabIds).toEqual(['chat-s1', 'file-p1/src/app.ts', 'b'])
    expect(s.activeCenterTabId).toBe('file-p1/src/app.ts')
    const tab = s.centerTabs.find((t) => t.id === 'file-p1/src/app.ts')
    expect(tab).toBeDefined()
    expect(tab!.data).toMatchObject({ projectId: 'p1', filePath: 'src/app.ts' })
    expect(tab!.data.sessionId).toBeUndefined()
  })
})
