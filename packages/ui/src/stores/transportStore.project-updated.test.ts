/**
 * `project.updated` (PROP-054) + ADR-162: событие несёт `kind` (`log` |
 * `invariants` | `access` | `archive` | `unarchive` | `updated`) и приходит
 * одним кадром в **проектный канал** (старый формат — в канал сессии).
 *
 * UI перечитывает **деталь** проекта (`getProject`), а не список: список —
 * сводки без `plan`, он затирал бы открытую панель «Проект». Журнал
 * обновляется отдельно — своей страницей (`GET /projects/:id/log`). Работа
 * коалесится единым швом (`PROJECT_REFRESH_DEBOUNCE_MS`): на серию событий —
 * один запрос и только минимально нужное по виду сигнала.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'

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
  getProjectsPage: vi.fn(),
  getProjects: vi.fn(),
  getProjectLogPage: vi.fn(),
  listWorktrees: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import { createDispatcher, __resetTreeRefreshForTests, TREE_REFRESH_DEBOUNCE_MS } from './transportStore'
import { PROJECT_REFRESH_DEBOUNCE_MS, __resetProjectSignalsForTests } from './transport/dispatcher/project-signals'
import { useProjectsStore } from './projectsStore'
import { useSessionsStore } from './sessionsStore'
import { useProjectLogStore } from './projectLogStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string | undefined, data: Record<string, unknown>): WSEvent {
  return {
    type,
    ...(sessionId ? { session_id: sessionId } : {}),
    data,
  } as WSEvent
}

/** Прогон окна коалесинга проектных сигналов (+50 мс). */
const flushProject = () => vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + 50)
/** Прогон проектного окна и следующего за ним окна перечитывания дерева. */
const flushProjectAndTree = () =>
  vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + TREE_REFRESH_DEBOUNCE_MS + 50)

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  __resetProjectSignalsForTests()
  __resetTreeRefreshForTests()
  mocks.getSession.mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] })
  mocks.getProject.mockResolvedValue({ id: 'p1', name: 'P', plan: { version: 3 } })
  mocks.getProjectsPage.mockResolvedValue({
    projects: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [],
    total: 0,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
  useProjectsStore.setState({ projects: [], loading: false, error: null, total: 0, nextOffset: null, loadingMore: false })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: {} }],
  } as never)
  useProjectLogStore.setState({ byProject: {} })
})

afterEach(() => {
  __resetProjectSignalsForTests()
  __resetTreeRefreshForTests()
  vi.useRealTimers()
})

describe('transportStore: project.updated (PROP-054)', () => {
  it('перечитывает деталь проекта, а не список (после окна коалесинга)', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))

    // Окно ещё не истекло — на провод ничего не ушло.
    expect(mocks.getProject).not.toHaveBeenCalled()
    await flushProject()

    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(mocks.getProjectsPage).not.toHaveBeenCalled()
  })

  it('kind=log перечитывает страницу журнала', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'log' }))
    await flushProject()

    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
    // Минимальная работа: деталь проекта при `log` не перечитывается.
    expect(mocks.getProject).not.toHaveBeenCalled()
  })

  it('kind=invariants перечитывает деталь проекта (инварианты — в детали)', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'invariants' }))
    await flushProject()

    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(mocks.getProjectLogPage).not.toHaveBeenCalled()
  })

  it('без kind журнал не перечитывается', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    await flushProject()

    expect(mocks.getProjectLogPage).not.toHaveBeenCalled()
    expect(mocks.getProject).toHaveBeenCalledWith('p1')
  })

  it('событие без project_id ничего не делает', async () => {
    dispatch(makeEvent('project.updated', 's1', {}))
    await flushProject()

    expect(mocks.getProject).not.toHaveBeenCalled()
    expect(mocks.getProjectLogPage).not.toHaveBeenCalled()
  })
})

/**
 * ADR-140 Ф2: состав доступа проекта меняется — список проектов (проект мог
 * появиться/исчезнуть из выдачи) и список сессий (сессии проекта появляются и
 * исчезают вместе с доступом) должны перечитываться. Остальные `kind`
 * (`log`, `invariants`, без kind) поведение списков не меняют.
 */
describe('transportStore: project.updated kind=access (ADR-140 Ф2)', () => {
  let loadProjectsSpy: MockInstance<() => Promise<void>>
  let loadSessionsSpy: MockInstance<() => Promise<void>>

  beforeEach(() => {
    loadProjectsSpy = vi
      .spyOn(useProjectsStore.getState(), 'loadProjects')
      .mockImplementation(async () => {})
    loadSessionsSpy = vi
      .spyOn(useSessionsStore.getState(), 'loadSessions')
      .mockImplementation(async () => {})
  })

  afterEach(() => {
    loadProjectsSpy.mockRestore()
    loadSessionsSpy.mockRestore()
  })

  it('kind=access перечитывает список проектов и список сессий', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'access' }))

    // Перечитывание склеено окнами проектных сигналов и дерева: до истечения
    // обоих — запросов нет, после — ровно один.
    expect(loadProjectsSpy).not.toHaveBeenCalled()
    await flushProjectAndTree()

    expect(loadProjectsSpy).toHaveBeenCalledTimes(1)
    expect(loadSessionsSpy).toHaveBeenCalledTimes(1)
    // Деталь проекта обновляется тем же сигналом.
    expect(mocks.getProject).toHaveBeenCalledWith('p1')
  })

  it('без kind списки не перечитываются', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    await flushProjectAndTree()

    expect(loadProjectsSpy).not.toHaveBeenCalled()
    expect(loadSessionsSpy).not.toHaveBeenCalled()
  })

  it('kind=log списки не перечитываются', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'log' }))
    await flushProjectAndTree()

    expect(loadProjectsSpy).not.toHaveBeenCalled()
    expect(loadSessionsSpy).not.toHaveBeenCalled()
  })
})

/**
 * PROP-154: архив/разархивация проекта каскадно переводит в архив всё его
 * сессии, но per-session события при каскаде **не** шлются (решение владельца —
 * один `project.updated` вместо шторма `session.updated`). Значит, состав списка
 * сессий изменился молча: без перечитывания дерево показывало бы живой проект с
 * «замороженными» строками либо архивный проект с активными.
 */
describe('transportStore: project.updated kind=archive|unarchive (PROP-154)', () => {
  let loadProjectsSpy: MockInstance<() => Promise<void>>
  let loadSessionsSpy: MockInstance<() => Promise<void>>

  beforeEach(() => {
    loadProjectsSpy = vi
      .spyOn(useProjectsStore.getState(), 'loadProjects')
      .mockImplementation(async () => {})
    loadSessionsSpy = vi
      .spyOn(useSessionsStore.getState(), 'loadSessions')
      .mockImplementation(async () => {})
  })

  afterEach(() => {
    loadProjectsSpy.mockRestore()
    loadSessionsSpy.mockRestore()
  })

  it('kind=archive перечитывает список проектов и список сессий', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'archive' }))
    await flushProjectAndTree()

    expect(loadProjectsSpy).toHaveBeenCalledTimes(1)
    expect(loadSessionsSpy).toHaveBeenCalledTimes(1)
  })

  it('kind=unarchive перечитывает список проектов и список сессий', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'unarchive' }))
    await flushProjectAndTree()

    expect(loadProjectsSpy).toHaveBeenCalledTimes(1)
    expect(loadSessionsSpy).toHaveBeenCalledTimes(1)
  })

  it('неизвестный kind обработчик не ломает и списки не трогает', async () => {
    expect(() => {
      dispatch(makeEvent('project.updated', 's1', { project_id: 'p1', kind: 'brand-new-kind' }))
    }).not.toThrow()
    await flushProjectAndTree()

    expect(loadProjectsSpy).not.toHaveBeenCalled()
    expect(loadSessionsSpy).not.toHaveBeenCalled()
  })
})
