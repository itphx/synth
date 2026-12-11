import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useAgentsStore } from './agentsStore'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'

/**
 * п.13: реестр агентов в контексте проекта.
 *
 * `loadAgents(sessionId, projectId)` запрашивает `GET /agents?project_id=`
 * (сервер отдаёт пересечение с `project.llm.allowedAgents`), а
 * `invalidateProject` перечитывает **тот же** контекст — иначе после изменения
 * LLM-скоупа проекта список вернулся бы к инстансному и селект показал бы роли
 * вне allowlist'а.
 */
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getAgents: vi.fn(),
  },
}))

function makeAgent(id: string): AgentInfo {
  return {
    id,
    display_name: id,
    capabilities: [],
    enabled: true,
    icon: null,
    color: null,
    description: null,
    available: true,
    mode: 'simple',
    agent_mode: null,
    max_steps: null,
    provider: null,
    model: null,
    context_file: null,
    is_builtin: true,
    is_overridden: false,
  }
}

const AGENTS = [makeAgent('assistant'), makeAgent('fixer')]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: AGENTS, default_agent: 'assistant' })
  useAgentsStore.setState({
    agents: [],
    activeAgentId: null,
    defaultAgentId: null,
    loading: false,
    revision: 0,
    lastQuery: {},
  })
})

describe('agentsStore — проектный контекст (п.13)', () => {
  it('loadAgents с проектом передаёт project_id в API', async () => {
    await useAgentsStore.getState().loadAgents('s1', 'p1')

    expect(synthApi.getAgents).toHaveBeenCalledWith('s1', { projectId: 'p1' })
    expect(useAgentsStore.getState().lastQuery).toEqual({ sessionId: 's1', projectId: 'p1' })
  })

  it('loadAgents без проекта — прежний вызов (без второго аргумента)', async () => {
    await useAgentsStore.getState().loadAgents('s1')

    expect(synthApi.getAgents).toHaveBeenCalledWith('s1', undefined)
    expect(useAgentsStore.getState().lastQuery).toEqual({ sessionId: 's1' })
  })

  it('applyEvent перечитывает тот же контекст (проект не теряется)', async () => {
    await useAgentsStore.getState().loadAgents('s1', 'p1')
    vi.mocked(synthApi.getAgents).mockClear()

    useAgentsStore.getState().applyEvent()

    expect(synthApi.getAgents).toHaveBeenCalledWith('s1', { projectId: 'p1' })
    expect(useAgentsStore.getState().revision).toBe(1)
  })

  it('invalidateProject: свой проект — перечитывание, чужой — нет', async () => {
    await useAgentsStore.getState().loadAgents('s1', 'p1')
    vi.mocked(synthApi.getAgents).mockClear()

    // Чужой проект списка не касается (его allowlist другой).
    useAgentsStore.getState().invalidateProject('p2')
    expect(synthApi.getAgents).not.toHaveBeenCalled()

    useAgentsStore.getState().invalidateProject('p1')
    expect(synthApi.getAgents).toHaveBeenCalledWith('s1', { projectId: 'p1' })
    expect(useAgentsStore.getState().revision).toBe(1)
  })

  it('invalidateProject без проектного контекста ничего не перечитывает', async () => {
    await useAgentsStore.getState().loadAgents('s1')
    vi.mocked(synthApi.getAgents).mockClear()

    useAgentsStore.getState().invalidateProject('p1')

    expect(synthApi.getAgents).not.toHaveBeenCalled()
  })
})
