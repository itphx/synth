import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { agentsApi } from './agents'

/**
 * п.13: `GET /agents` принимает `?project_id=` — сервер отдаёт **пересечение**
 * реестра с `project.llm.allowedAgents`. Параметр обязан доехать до URL (иначе
 * селект агента в чате предлагал бы роль, которую приём промпта отклонит
 * `403 AGENT_FORBIDDEN`), а без него запрос остаётся прежним.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(jsonResponse({ agents: [], default_agent: null }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agentsApi.getAgents — проектный контекст (п.13)', () => {
  it('без аргументов — GET /agents без query', async () => {
    await agentsApi.getAgents()
    expect(fetchMock).toHaveBeenCalledWith('/api/v2/agents', expect.objectContaining({}))
  })

  it('session_id кодируется как раньше', async () => {
    await agentsApi.getAgents('s 1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/agents?session_id=s%201',
      expect.objectContaining({}),
    )
  })

  it('project_id уходит вместе с session_id', async () => {
    await agentsApi.getAgents('s1', { projectId: 'p 1' })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/agents?session_id=s1&project_id=p%201',
      expect.objectContaining({}),
    )
  })

  it('project_id без сессии — тоже валидный запрос', async () => {
    await agentsApi.getAgents(undefined, { projectId: 'p1' })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/agents?project_id=p1',
      expect.objectContaining({}),
    )
  })
})
