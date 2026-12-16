/**
 * Склейка перечитывания дерева проектов/сессий (UI-гигиена после «дерево не
 * грузится»: серверные списки стали быстрыми, но клиент просил их чаще, чем
 * нужно).
 *
 * События дерева приходят **сериями** — каскадная архивация проекта,
 * массовый перенос сессий, серия `kind:'access'`. Раньше каждое событие давало
 * свою пару `GET /projects` + `GET /sessions`; теперь они складываются в одно
 * окно `TREE_REFRESH_DEBOUNCE_MS` и дают **одну** пару запросов.
 *
 * Проверяется именно результата на проводе (`getProjectsPage`/`getSessionsPage`
 * настоящих сторов), а не вызов внутренней функции.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// persist (zustand) в filesStore/gitStore пишет в localStorage — заглушка.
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
  getProject: vi.fn(),
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getSessions: vi.fn(),
  getSessionsPage: vi.fn(),
  getFileTree: vi.fn(),
  listRepos: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  notifyPendingActionSessions: vi.fn(),
}))

import {
  createDispatcher,
  __resetTreeRefreshForTests,
  TREE_REFRESH_DEBOUNCE_MS,
} from './transportStore'
import { PROJECT_REFRESH_DEBOUNCE_MS, __resetProjectSignalsForTests } from './transport/dispatcher/project-signals'
import { useProjectsStore } from './projectsStore'
import { useSessionsStore } from './sessionsStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data } as WSEvent
}

/**
 * Прогон окна коалесинга (+50 мс), чтобы таймер гарантированно сработал.
 * Для `project.updated` сначала истекает окно проектных сигналов (ADR-162),
 * которое затем само планирует перечитывание дерева — складываем оба окна.
 */
const flushWindow = () =>
  vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + TREE_REFRESH_DEBOUNCE_MS + 50)

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  __resetTreeRefreshForTests()
  __resetProjectSignalsForTests()
  mocks.getSession.mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] })
  mocks.getProject.mockResolvedValue({ id: 'p1', name: 'P' })
  mocks.getProjectsPage.mockResolvedValue({
    projects: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getSessionsPage.mockResolvedValue({
    sessions: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getFileTree.mockResolvedValue({ entries: [] })
  mocks.listRepos.mockResolvedValue([])
  useProjectsStore.setState({ projects: [], total: 0, loading: false, error: null, nextOffset: null })
  useSessionsStore.setState({
    sessions: [],
    total: 0,
    loading: false,
    error: null,
    listProjectId: null,
  })
})

afterEach(() => {
  __resetTreeRefreshForTests()
  __resetProjectSignalsForTests()
  vi.useRealTimers()
})

describe('transportStore: одно перечитывание дерева на серию событий', () => {
  it('5 × project.updated kind=archive → по одному запросу каждого списка', async () => {
    for (let i = 0; i < 5; i += 1) {
      dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'archive' }))
    }

    // Окно ещё не истекло — на провод ничего не ушло.
    expect(mocks.getProjectsPage).not.toHaveBeenCalled()
    expect(mocks.getSessionsPage).not.toHaveBeenCalled()

    await flushWindow()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)
  })

  it('пачка session.moved → один запрос каждого списка', async () => {
    for (let i = 0; i < 4; i += 1) {
      dispatch(makeEvent('session.moved', 's1', { session_id: 's1', project_id: 'p1' }))
    }

    await flushWindow()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)
  })

  it('одиночный project.updated kind=access → списки всё равно перечитываются', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'access' }))

    await flushWindow()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)
  })

  it('разные события в одном окне складываются в одно перечитывание', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'access' }))
    dispatch(makeEvent('session.moved', 's1', { session_id: 's1', project_id: 'p2' }))
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'unarchive' }))

    await flushWindow()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)
  })

  it('следующая серия после окна даёт следующее перечитывание', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'archive' }))
    await flushWindow()
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'unarchive' }))
    await flushWindow()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(2)
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(2)
  })

  it('project.updated без kind списки не трогает', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))

    await flushWindow()

    expect(mocks.getProjectsPage).not.toHaveBeenCalled()
    expect(mocks.getSessionsPage).not.toHaveBeenCalled()
  })
})
