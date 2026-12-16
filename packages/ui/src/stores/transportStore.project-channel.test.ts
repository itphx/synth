/**
 * ADR-162: проектные события приходят одним кадром в **проектный канал**
 * (`project:<id>`, в гибриде `remote:project:<id>`) вместо копии в канал каждой
 * сессии проекта. Здесь — контракт проектного канала на стороне UI:
 *
 *  - `project.updated` коалесится окном `PROJECT_REFRESH_DEBOUNCE_MS` по проекту
 *    и выполняет минимальную работу по виду `kind` (500 `log` подряд → ровно
 *    один запрос журнала и ноль детали/файлов/агентов/сессий);
 *  - смешанный набор `kind` в окне даёт объединение действий без дублей;
 *  - `plan.updated` проектного канала — один `getProject` после окна и ноль
 *    сессионных запросов;
 *  - обработчики берут `projectId` из payload/канала (в т.ч. гибридного
 *    `remote:project:<id>`), а не из `sid`;
 *  - `lastEventSeqBySession` проектный канал держит (нужен для `since`), а карты
 *    живости хода — нет (это не сессия).
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'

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
  getSessionMessages: vi.fn(),
  getProject: vi.fn(),
  getProjectsPage: vi.fn(),
  getSessionsPage: vi.fn(),
  getProjectLogPage: vi.fn(),
  listDirectory: vi.fn(),
  getAgents: vi.fn(),
  getModelGroups: vi.fn(),
  getProviders: vi.fn(),
  listWorktrees: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import {
  createDispatcher,
  __resetTreeRefreshForTests,
  lastEventAtBySession,
  lastTurnEventAtBySession,
  resetEventSeqTracking,
} from './transportStore'
import { lastEventSeqBySession, maxEventSeq } from './transport/event-seq'
import {
  PROJECT_REFRESH_DEBOUNCE_MS,
  __resetProjectSignalsForTests,
} from './transport/dispatcher/project-signals'
import { TREE_REFRESH_DEBOUNCE_MS } from './transport/dispatcher/support'
import { useProjectsStore } from './projectsStore'
import { useSessionsStore } from './sessionsStore'
import { useProjectLogStore } from './projectLogStore'
import { useFilesStore } from './filesStore'
import { useAgentsStore } from './agentsStore'
import { useProvidersStore } from './providersStore'
import { usePipelinesStore } from './pipelinesStore'
import { useGitStore } from './gitStore'
import { useWorktreesStore } from './worktreesStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(
  type: string,
  sessionId: string | undefined,
  data: Record<string, unknown>,
  eventSeq?: number,
): WSEvent {
  return {
    type,
    ...(sessionId ? { sessionId } : {}),
    data,
    ...(eventSeq != null ? { eventSeq } : {}),
  } as WSEvent
}

const flushProject = () => vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + 50)
const flushProjectAndTree = () =>
  vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + TREE_REFRESH_DEBOUNCE_MS + 50)

/** Микрозадачи после окна: `getProject` резолвится и вызывает `loadRepos`. */
const drain = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  __resetProjectSignalsForTests()
  __resetTreeRefreshForTests()
  resetEventSeqTracking()
  lastEventAtBySession.clear()
  lastTurnEventAtBySession.clear()

  mocks.getSession.mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] })
  mocks.getSessionMessages.mockResolvedValue({ session_id: 's1', messages: [] })
  mocks.getProject.mockResolvedValue({ id: 'p1', name: 'P', repos: [] })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [],
    total: 0,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
  mocks.listDirectory.mockResolvedValue({ entries: [] })
  mocks.getAgents.mockResolvedValue({ agents: [], default_agent: null })
  mocks.getModelGroups.mockResolvedValue({
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
  mocks.getProviders.mockResolvedValue({ providers: [] })
  mocks.listWorktrees.mockResolvedValue([])
  mocks.getProjectsPage.mockResolvedValue({ projects: [], total: 0, offset: 0, limit: 100, next_offset: null })
  mocks.getSessionsPage.mockResolvedValue({ sessions: [], total: 0, offset: 0, limit: 100, next_offset: null })

  useProjectsStore.setState({ projects: [], loading: false, error: null, total: 0, nextOffset: null, loadingMore: false })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: {} }],
  } as never)
  useProjectLogStore.setState({ byProject: {} })
  useFilesStore.setState({ treesByProject: {}, revisionByProject: {}, truncatedDirs: {} })
  useProvidersStore.setState({
    revision: 0,
    catalogLoadedByProject: { p1: true },
    catalogLoadingByProject: {},
    catalogModelsByProject: {},
  })
  useAgentsStore.setState({
    agents: [],
    activeAgentId: null,
    defaultAgentId: null,
    loading: false,
    revision: 0,
    lastQuery: { sessionId: 's1', projectId: 'p1' },
  })
  useWorktreesStore.setState({ byProject: {}, loadingByProject: {}, error: null })
})

afterEach(() => {
  __resetProjectSignalsForTests()
  __resetTreeRefreshForTests()
  resetEventSeqTracking()
  vi.useRealTimers()
})

describe('ADR-162: коалесинг project.updated', () => {
  it('500 × kind=log подряд → ровно 1 запрос журнала и 0 детали/файлов/агентов/сессий', async () => {
    // Дерево и реестр агентов «загружены» — если бы полный набор запустился,
    // нашлись бы вызовы `listDirectory`/`getAgents`.
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })

    for (let i = 0; i < 500; i += 1) {
      dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    }
    // До истечения окна — ни одного запроса.
    expect(mocks.getProjectLogPage).not.toHaveBeenCalled()
    expect(mocks.getProject).not.toHaveBeenCalled()

    await flushProject()
    await drain()

    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
    expect(mocks.getProject).not.toHaveBeenCalled()
    expect(mocks.listDirectory).not.toHaveBeenCalled()
    expect(mocks.getAgents).not.toHaveBeenCalled()
    expect(mocks.getModelGroups).not.toHaveBeenCalled()
    expect(mocks.getSession).not.toHaveBeenCalled()
    // Каталог провайдеров не инвалидирован (revision не рос).
    expect(useProvidersStore.getState().revision).toBe(0)
    expect(useProvidersStore.getState().catalogLoadedByProject.p1).toBe(true)
  })

  it('смешанный набор log + updated в одном окне → 1 запрос журнала + 1 общий набор', async () => {
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })
    const loadReposSpy = vi
      .spyOn(useGitStore.getState(), 'loadRepos')
      .mockImplementation(async () => {})

    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'updated' }))
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'updated' }))

    await flushProject()
    await drain()

    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(mocks.listDirectory).toHaveBeenCalledWith('p1', '', false)
    expect(mocks.getAgents).toHaveBeenCalledTimes(1)
    expect(useProvidersStore.getState().revision).toBe(1)
    expect(useAgentsStore.getState().revision).toBe(1)
    expect(loadReposSpy).toHaveBeenCalledWith('p1', [])
    loadReposSpy.mockRestore()
  })

  it('kind=invariants → только getProject (без журнала, файлов, агентов, каталога)', async () => {
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })

    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'invariants' }))
    await flushProject()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(mocks.getProjectLogPage).not.toHaveBeenCalled()
    expect(mocks.listDirectory).not.toHaveBeenCalled()
    expect(mocks.getAgents).not.toHaveBeenCalled()
    expect(useProvidersStore.getState().revision).toBe(0)
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('kind=access → getProject + перечитывание дерева (один раз на серию)', async () => {
    const loadProjectsSpy: MockInstance<() => Promise<void>> = vi
      .spyOn(useProjectsStore.getState(), 'loadProjects')
      .mockImplementation(async () => {})
    const loadSessionsSpy: MockInstance<() => Promise<void>> = vi
      .spyOn(useSessionsStore.getState(), 'loadSessions')
      .mockImplementation(async () => {})

    for (let i = 0; i < 5; i += 1) {
      dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'access' }))
    }
    await flushProjectAndTree()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(loadProjectsSpy).toHaveBeenCalledTimes(1)
    expect(loadSessionsSpy).toHaveBeenCalledTimes(1)
    loadProjectsSpy.mockRestore()
    loadSessionsSpy.mockRestore()
  })

  it('разные проекты коалесятся независимо', async () => {
    mocks.getProject.mockImplementation(async (id: string) => ({ id, name: id, repos: [] }))

    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    dispatch(makeEvent('project.updated', 'project:p2', { project_id: 'p2', kind: 'log' }))
    await flushProject()
    await drain()

    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p2', { limit: 50, offset: 0 })

    mocks.getProjectLogPage.mockClear()
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    await flushProject()
    await drain()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
  })

  it('в окне не продлевается таймер (поток событий чаще окна не откладывает работу)', async () => {
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    await vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS - 50)
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }))
    await vi.advanceTimersByTimeAsync(100)
    await drain()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
  })
})

describe('ADR-162: plan.updated проектного канала', () => {
  it('один getProject после окна, 0 getSession; несколько событий — один запрос', async () => {
    dispatch(makeEvent('plan.updated', 'project:p1', { project_id: 'p1', version: 1 }))
    dispatch(makeEvent('plan.updated', 'project:p1', { project_id: 'p1', version: 2 }))
    dispatch(makeEvent('plan.updated', 'project:p1', { project_id: 'p1', version: 3 }))

    expect(mocks.getProject).not.toHaveBeenCalled()
    expect(mocks.getSession).not.toHaveBeenCalled()

    await flushProject()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('projectId берётся из канала, если payload пуст', async () => {
    dispatch(makeEvent('plan.updated', 'project:p1', { version: 1 }))
    await flushProject()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
  })
})

describe('ADR-162: гибридный и проектный канал в обработчиках', () => {
  it('project.updated в гибридном канале remote:project:p1 → проект remote:p1, без сессий', async () => {
    mocks.getProject.mockResolvedValue({ id: 'remote:p1', name: 'RP', repos: [] })

    dispatch(makeEvent('project.updated', 'remote:project:p1', { project_id: 'remote:p1', kind: 'invariants' }))
    await flushProject()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(mocks.getProject).toHaveBeenCalledWith('remote:p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('plan.updated гибридного канала без payload берёт remote:p1 из канала', async () => {
    mocks.getProject.mockResolvedValue({ id: 'remote:p1', name: 'RP', repos: [] })

    dispatch(makeEvent('plan.updated', 'remote:project:p1', { version: 2 }))
    await flushProject()
    await drain()

    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    expect(mocks.getProject).toHaveBeenCalledWith('remote:p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('fs.changed проектного канала: scheduleRefresh по project_id из payload, без getSession', async () => {
    const scheduleSpy = vi
      .spyOn(useFilesStore.getState(), 'scheduleRefresh')
      .mockImplementation(() => {})

    dispatch(makeEvent('fs.changed', 'project:p1', { project_id: 'p1', scope: 'file', paths: ['a.txt'] }))

    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'file',
      paths: ['a.txt'],
      workspaceChanged: false,
      op: undefined,
    })
    expect(mocks.getSession).not.toHaveBeenCalled()
    scheduleSpy.mockRestore()
  })

  it('fs.changed проектного канала без project_id в payload берёт проект из канала', async () => {
    const scheduleSpy = vi
      .spyOn(useFilesStore.getState(), 'scheduleRefresh')
      .mockImplementation(() => {})

    dispatch(makeEvent('fs.changed', 'project:p1', { scope: 'all' }))

    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'all',
      paths: undefined,
      workspaceChanged: false,
      op: undefined,
    })
    expect(mocks.getSession).not.toHaveBeenCalled()
    scheduleSpy.mockRestore()
  })

  it('worktree.updated проектного канала (attached): инвентарь проекта, без сессионного API', async () => {
    const refreshSpy = vi
      .spyOn(useWorktreesStore.getState(), 'refresh')
      .mockResolvedValue(undefined)

    dispatch(
      makeEvent('worktree.updated', 'project:p1', { project_id: 'p1', action: 'attached', worktree_id: 'wt1' }),
    )
    await drain()

    expect(refreshSpy).toHaveBeenCalledWith('p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
    refreshSpy.mockRestore()
  })

  it('worktree.updated проектного канала без project_id в payload берёт проект из канала', async () => {
    const refreshSpy = vi
      .spyOn(useWorktreesStore.getState(), 'refresh')
      .mockResolvedValue(undefined)

    dispatch(makeEvent('worktree.updated', 'project:p1', { action: 'created' }))
    await drain()

    expect(refreshSpy).toHaveBeenCalledWith('p1')
    refreshSpy.mockRestore()
  })

  it('project.deleted проектного канала убирает проект, не трогая сессионный API', () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1' }, { id: 'p2' }] as never,
      loading: false,
      error: null,
    })

    dispatch(makeEvent('project.deleted', 'project:p1', { project_id: 'p1' }))

    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p2'])
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('pipeline.updated проектного канала инвалидирует проект из payload', () => {
    const invalidateSpy = vi
      .spyOn(usePipelinesStore.getState(), 'invalidateProject')
      .mockImplementation(() => {})

    dispatch(makeEvent('pipeline.updated', 'project:p1', { pipelineId: 'pl1', projectId: 'p1', action: 'save' }))

    expect(invalidateSpy).toHaveBeenCalledWith('p1')
    expect(mocks.getSession).not.toHaveBeenCalled()
    invalidateSpy.mockRestore()
  })
})

describe('ADR-162: точка догона и метки живости для проектного канала', () => {
  it('lastEventSeqBySession держит проектный канал, maxEventSeq его учитывает', () => {
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }, 7))
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }, 9))
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }, 5))

    expect(lastEventSeqBySession.get('project:p1')).toBe(9)
    expect(maxEventSeq()).toBe(9)
  })

  it('гибридный проектный канал тоже держит точку догона', () => {
    dispatch(makeEvent('project.updated', 'remote:project:p1', { project_id: 'remote:p1', kind: 'log' }, 4))

    expect(lastEventSeqBySession.get('remote:project:p1')).toBe(4)
    expect(maxEventSeq()).toBe(4)
  })

  it('метки живости (любого кадра/хода) для проектного канала не пишутся', () => {
    dispatch(makeEvent('project.updated', 'project:p1', { project_id: 'p1', kind: 'log' }, 3))
    dispatch(makeEvent('plan.updated', 'project:p1', { project_id: 'p1', version: 1 }, 4))

    expect(lastEventAtBySession.has('project:p1')).toBe(false)
    expect(lastTurnEventAtBySession.has('project:p1')).toBe(false)
    expect(lastEventSeqBySession.get('project:p1')).toBe(4)
  })
})
