import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useFilesStore пишет в localStorage — мок для детерминизма.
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

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  searchFiles: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: mocks.getSession,
    searchFiles: mocks.searchFiles,
  },
}))

import {
  useChatMentionSearch,
  MENTION_FILES_LIMIT,
  MENTION_SEARCH_DEBOUNCE_MS,
  type ChatMentionSearch,
} from './useChatMentionSearch'
import { useFilesStore } from '@/stores/filesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionData } from '@/lib/api/sessions'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Хост: печатает состояние хука в data-testid="state". */
function Probe({ sessionId, query }: { sessionId: string; query: string | null }) {
  const state = useChatMentionSearch(sessionId, query)
  return <span data-testid="state">{JSON.stringify(state)}</span>
}

async function render(
  sessionId: string,
  query: string | null,
): Promise<{
  container: HTMLElement
  rerender: (nextSessionId: string, nextQuery: string | null) => Promise<void>
}> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  const draw = async (s: string, q: string | null) => {
    await act(async () => {
      root.render(<Probe sessionId={s} query={q} />)
    })
    await act(async () => {})
  }
  await draw(sessionId, query)
  return { container, rerender: draw }
}

function read(container: HTMLElement): ChatMentionSearch {
  const raw = container.querySelector('[data-testid="state"]')?.textContent ?? '{}'
  return JSON.parse(raw) as ChatMentionSearch
}

const FILES_P1 = [{ path: 'src/index.ts', kind: 'code' }]

function sessionFixture(id: string, projectId = 'p1', worktree = true): SessionData {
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

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue({
    id: 's1',
    project_id: 'p1',
    participants: [{ user_id: 'alice', role: 'owner' }],
  })
  mocks.searchFiles.mockResolvedValue({ entries: FILES_P1, truncated: false })
  useFilesStore.setState({ revisionByProject: {} })
  useSessionsStore.setState({
    sessions: [sessionFixture('s1', 'p1', true), sessionFixture('s2', 'p2', true)],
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
  vi.useRealTimers()
})

describe('useChatMentionSearch — данные `@`-пикера', () => {
  it('закрытый пикер не ищет файлы: участники и проект приходят из снимка сессии', async () => {
    const { container } = await render('s1', null)

    expect(mocks.getSession).toHaveBeenCalledWith('s1')
    expect(read(container)).toMatchObject({
      users: [{ id: 'alice', label: 'alice' }],
      projectId: 'p1',
      files: [],
    })
    expect(mocks.searchFiles).not.toHaveBeenCalled()
  })

  it('открытие пикера ищет сразу (без debounce) с лимитом выдачи', async () => {
    const { container, rerender } = await render('s1', null)
    await rerender('s1', '')

    expect(mocks.searchFiles).toHaveBeenCalledTimes(1)
    // Поиск идёт по рабочему каталогу сессии: `session_id` — четвёртый аргумент.
    expect(mocks.searchFiles).toHaveBeenCalledWith('p1', '', MENTION_FILES_LIMIT, 's1')
    expect(read(container)).toMatchObject({
      files: [{ path: 'src/index.ts', label: 'src/index.ts' }],
      loading: false,
    })
  })

  it('ввод после `@` ищет с задержкой — запрос не на каждый символ', async () => {
    const { rerender } = await render('s1', null)
    await rerender('s1', '')
    expect(mocks.searchFiles).toHaveBeenCalledTimes(1)

    await rerender('s1', 's')
    await rerender('s1', 'sr')
    await rerender('s1', 'src')
    // Окно debounce ещё не истекло — промежуточных запросов нет.
    expect(mocks.searchFiles).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(MENTION_SEARCH_DEBOUNCE_MS)
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)
    expect(mocks.searchFiles).toHaveBeenLastCalledWith('p1', 'src', MENTION_FILES_LIMIT, 's1')
  })

  it('во время запроса держатся предыдущие результаты (без мигания)', async () => {
    const { container, rerender } = await render('s1', '')
    expect(read(container).files).toHaveLength(1)

    mocks.searchFiles.mockImplementationOnce(() => new Promise(() => {}))
    await rerender('s1', 'other')
    await act(async () => {
      vi.advanceTimersByTime(MENTION_SEARCH_DEBOUNCE_MS)
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)
    const state = read(container)
    expect(state.loading).toBe(true)
    expect(state.files).toEqual([{ path: 'src/index.ts', label: 'src/index.ts' }])
  })

  it('обгоняющий ответ не перетирает последний запрос', async () => {
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    mocks.searchFiles
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

    const { container, rerender } = await render('s1', '')
    await rerender('s1', 'index')
    await act(async () => {
      vi.advanceTimersByTime(MENTION_SEARCH_DEBOUNCE_MS)
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond({ entries: [{ path: 'src/index.ts', kind: 'code' }], truncated: false })
    })
    await act(async () => {
      resolveFirst({ entries: [{ path: 'old.ts', kind: 'code' }], truncated: false })
    })
    expect(read(container).files).toEqual([{ path: 'src/index.ts', label: 'src/index.ts' }])
  })

  it('ошибка поиска не ломает пикер: файлы пусты, участники на месте', async () => {
    mocks.searchFiles.mockRejectedValueOnce(new Error('fs unavailable'))
    const { container } = await render('s1', '')

    expect(read(container)).toMatchObject({
      files: [],
      loading: false,
      users: [{ id: 'alice', label: 'alice' }],
      projectId: 'p1',
    })
  })

  it('ошибка снимка сессии: следующее открытие пикера повторяет запрос', async () => {
    mocks.getSession.mockRejectedValueOnce(new Error('session unavailable'))
    const { container, rerender } = await render('s1', null)

    // Снимок не получен — пользователей и проекта нет.
    expect(read(container)).toMatchObject({ users: [], projectId: null, files: [] })
    expect(mocks.getSession).toHaveBeenCalledTimes(1)

    // Открытие пикера повторяет снимок: данные сессии и файлы появляются.
    await rerender('s1', '')
    expect(mocks.getSession).toHaveBeenCalledTimes(2)
    expect(read(container)).toMatchObject({
      users: [{ id: 'alice', label: 'alice' }],
      projectId: 'p1',
      files: [{ path: 'src/index.ts', label: 'src/index.ts' }],
    })

    // Успешный снимок грузится один раз: повторные открытия запрос не повторяют.
    await rerender('s1', null)
    await rerender('s1', '')
    expect(mocks.getSession).toHaveBeenCalledTimes(2)
  })

  it('закрытие пикера обесценивает летящий ответ поиска', async () => {
    const { container, rerender } = await render('s1', '')
    expect(read(container).files).toEqual([{ path: 'src/index.ts', label: 'src/index.ts' }])

    let resolvePending!: (value: unknown) => void
    mocks.searchFiles.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePending = resolve }),
    )
    await rerender('s1', 'other')
    await act(async () => {
      vi.advanceTimersByTime(MENTION_SEARCH_DEBOUNCE_MS)
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)
    expect(read(container).loading).toBe(true)

    // Пикер закрыт — полоса загрузки снята, летящий ответ уже не актуален.
    await rerender('s1', null)
    expect(read(container).loading).toBe(false)

    await act(async () => {
      resolvePending({ entries: [{ path: 'late.ts', kind: 'code' }], truncated: false })
    })
    // Ответ, пришедший после закрытия, состояние не перетёр.
    expect(read(container)).toMatchObject({
      files: [{ path: 'src/index.ts', label: 'src/index.ts' }],
      loading: false,
    })
  })

  it('смена сессии сбрасывает файлы и участников и ищет по новому проекту', async () => {
    const { container, rerender } = await render('s1', '')
    expect(read(container).files).toHaveLength(1)

    // Поиск по новой сессии ещё висит — старый список не должен залипнуть.
    mocks.searchFiles.mockImplementationOnce(() => new Promise(() => {}))
    mocks.getSession.mockResolvedValueOnce({
      id: 's2',
      project_id: 'p2',
      participants: [{ user_id: 'bob', role: 'owner' }],
    })
    await rerender('s2', '')

    const state = read(container)
    expect(state).toMatchObject({
      users: [{ id: 'bob', label: 'bob' }],
      projectId: 'p2',
      files: [],
    })
    expect(mocks.searchFiles).toHaveBeenLastCalledWith('p2', '', MENTION_FILES_LIMIT, 's2')
  })

  it('сессия без worktree: поиск без session_id (по project.workspace)', async () => {
    useSessionsStore.setState({
      sessions: [sessionFixture('s1', 'p1', false)],
    })
    const { container } = await render('s1', '')

    expect(mocks.searchFiles).toHaveBeenCalledTimes(1)
    expect(mocks.searchFiles).toHaveBeenCalledWith('p1', '', MENTION_FILES_LIMIT)
    expect(mocks.searchFiles.mock.calls[0]![3]).toBeUndefined()
    expect(read(container).files).toHaveLength(1)
  })

  it('fs.changed (ревизия проекта) перезапрашивает файлы только при открытом пикере', async () => {
    const { container, rerender } = await render('s1', '')
    expect(mocks.searchFiles).toHaveBeenCalledTimes(1)

    mocks.searchFiles.mockResolvedValueOnce({
      entries: [{ path: 'docs/new.md', kind: 'markdown' }],
      truncated: false,
    })
    await act(async () => {
      useFilesStore.setState({ revisionByProject: { p1: 1 } })
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)
    expect(read(container).files).toEqual([{ path: 'docs/new.md', label: 'docs/new.md' }])

    // Пикер закрыт — ревизия новые запросы не плодит.
    await rerender('s1', null)
    await act(async () => {
      useFilesStore.setState({ revisionByProject: { p1: 2 } })
    })
    expect(mocks.searchFiles).toHaveBeenCalledTimes(2)
  })
})
