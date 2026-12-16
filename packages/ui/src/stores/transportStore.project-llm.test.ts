/**
 * п.13: `project.updated` снимает кеши каталога модели и реестра агентов **в
 * контексте проекта**.
 *
 * LLM-скоуп проекта (`project.llm.allowedAgents`/`allowedModels`) меняется тем
 * же событием (`kind: 'updated'`). Без инвалидации селекты в чате продолжали бы
 * предлагать значение, которое приём промпта отклонит `403 AGENT_FORBIDDEN` /
 * `MODEL_FORBIDDEN`, — до перезагрузки страницы.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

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
  getProjectLogPage: vi.fn(),
  listWorktrees: vi.fn(),
  getModelGroups: vi.fn(),
  getProviders: vi.fn(),
  getAgents: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import { createDispatcher, __resetTreeRefreshForTests } from './transportStore'
import { PROJECT_REFRESH_DEBOUNCE_MS, __resetProjectSignalsForTests } from './transport/dispatcher/project-signals'
import { useProvidersStore } from './providersStore'
import { useAgentsStore } from './agentsStore'
import { useProjectsStore } from './projectsStore'
import { useSessionsStore } from './sessionsStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string | undefined, data: Record<string, unknown>): WSEvent {
  return {
    type,
    ...(sessionId ? { session_id: sessionId } : {}),
    data,
  } as WSEvent
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  __resetProjectSignalsForTests()
  mocks.getProject.mockResolvedValue({ id: 'p1', name: 'P' })
  mocks.getSession.mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] })
  mocks.getProjectsPage.mockResolvedValue({
    projects: [], total: 0, offset: 0, limit: 100, next_offset: null,
  })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [], total: 0, offset: 0, limit: 50, next_offset: null,
  })
  mocks.listWorktrees.mockResolvedValue([])
  useProjectsStore.setState({ projects: [], loading: false, error: null, total: 0, nextOffset: null, loadingMore: false })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: {} }],
  } as never)
  useProvidersStore.setState({
    providers: [],
    catalogModels: [],
    catalogModelsByProject: { p1: [{ id: 'itphx/old', name: 'old', provider: 'itphx', enabled: true } as never] },
    catalogLoadingByProject: {},
    catalogLoadedByProject: { p1: true },
    catalogLoaded: false,
    catalogLoading: false,
    revision: 0,
    modelGroups: [],
    models: [],
    modelsError: null,
    favorites: [],
    recents: [],
  })
  useAgentsStore.setState({
    agents: [],
    activeAgentId: null,
    defaultAgentId: null,
    loading: false,
    revision: 0,
    lastQuery: { sessionId: 's1', projectId: 'p1' },
  })
  __resetTreeRefreshForTests()
})

afterEach(() => {
  __resetProjectSignalsForTests()
  __resetTreeRefreshForTests()
  vi.useRealTimers()
  vi.clearAllMocks()
})

/** Прогон окна коалесинга проектных сигналов (ADR-162). */
const flushProject = () => vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + 50)

describe('project.updated — инвалидация LLM-кешей проекта (п.13)', () => {
  it('снимает кеш каталога проекта: guard сброшен, revision поднят, повторная загрузка идёт с проектом', async () => {
    const revisionBefore = useProvidersStore.getState().revision
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    await flushProject()

    // Guard снят — следующий показ списка перечитает каталог (инвалидация не
    // ходит в сеть сама: перечитывают потребители по `revision`, как у
    // `models.updated`).
    expect(useProvidersStore.getState().catalogLoadedByProject.p1).toBe(false)
    expect(useProvidersStore.getState().revision).toBeGreaterThan(revisionBefore)
    expect(mocks.getModelGroups).not.toHaveBeenCalled()

    // Потребитель (селект модели) просит каталог — запрос уходит уже с проектом.
    mocks.getModelGroups.mockResolvedValue({
      page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
    })
    await useProvidersStore.getState().loadCatalogModels('p1')
    expect(mocks.getModelGroups).toHaveBeenCalled()
    expect(mocks.getModelGroups.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ project_id: 'p1' }),
    )
  })

  it('перечитывает реестр агентов в контексте того же проекта', async () => {
    mocks.getAgents.mockResolvedValue({ agents: [], default_agent: null })

    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    await flushProject()

    expect(mocks.getAgents).toHaveBeenCalledWith('s1', { projectId: 'p1' })
    expect(useAgentsStore.getState().revision).toBe(1)
  })

  it('чужой проект кеш агентов не трогает', async () => {
    mocks.getAgents.mockResolvedValue({ agents: [], default_agent: null })
    useAgentsStore.setState({ lastQuery: { sessionId: 's1', projectId: 'p2' } })

    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    await flushProject()

    expect(mocks.getAgents).not.toHaveBeenCalled()
  })
})
