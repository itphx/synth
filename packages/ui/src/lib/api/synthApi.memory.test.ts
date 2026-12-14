import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Домен `memory` (`lib/api/memory.ts`, ADR-107 / PROP-047): портал памяти —
 * состояние, факты и индексы плюс операции с индексами. Ценно — пути, дефолты
 * выборки (статус `active`, страница 50), тела мутаций и 204 без тела.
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
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const urlOf = (call: number): string => String(fetchMock.mock.calls[call]?.[0])

describe('memoryApi — портал памяти (ADR-107)', () => {
  it('getMemoryStatus: GET /memory/status', async () => {
    const status = {
      provider: { id: 'plugin:memory:rag', mode: 'inline' as const, active: true },
      readiness: 'ready' as const,
      namespace: 'plugin:synth-plugin-memory',
      facts: { total: 12, active: 9 },
      indexes: { total: 4, ready: 2, stale: 1, failed: 1, building: 0 },
    }
    fetchMock.mockResolvedValue(jsonResponse(status))

    await expect(synthApi.getMemoryStatus()).resolves.toEqual(status)
    expect(urlOf(0)).toBe('/api/v2/memory/status')
  })

  it('listMemoryFacts: дефолты — status=active, limit=50, offset=0', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [], total: 0, limit: 50, offset: 0 }))

    await synthApi.listMemoryFacts()

    expect(urlOf(0)).toBe('/api/v2/memory/facts?status=active&limit=50&offset=0')
  })

  it('listMemoryFacts: фильтры уходят в query-строку', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [], total: 0, limit: 50, offset: 50 }))

    await synthApi.listMemoryFacts({
      query: 'Fleet',
      kind: 'decision',
      status: 'superseded',
      projectId: 'project-1',
      limit: 50,
      offset: 50,
    })

    const url = urlOf(0)
    expect(url.startsWith('/api/v2/memory/facts?')).toBe(true)
    expect(url).toContain('query=Fleet')
    expect(url).toContain('kind=decision')
    expect(url).toContain('status=superseded')
    expect(url).toContain('projectId=project-1')
    expect(url).toContain('limit=50')
    expect(url).toContain('offset=50')
  })

  it('getMemoryFact: GET /memory/facts/:id, id кодируется', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'fact/1' }))

    await synthApi.getMemoryFact('fact/1')

    expect(urlOf(0)).toBe('/api/v2/memory/facts/fact%2F1')
  })

  it('listMemoryIndexes: GET /memory/indexes, фильтры опциональны', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [], total: 0 }))

    await synthApi.listMemoryIndexes()
    expect(urlOf(0)).toBe('/api/v2/memory/indexes')

    await synthApi.listMemoryIndexes({ projectId: 'project-1', state: 'failed' })
    expect(urlOf(1)).toBe('/api/v2/memory/indexes?projectId=project-1&state=failed')
  })

  it('listMemoryIndexes: фильтр по области уходит в query-строку', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [], total: 0 }))

    await synthApi.listMemoryIndexes({ scope: 'instance' })

    expect(urlOf(0)).toBe('/api/v2/memory/indexes?scope=instance')
  })

  it('404 по факту: ошибка несёт status и code для UI', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'MEMORY_FACT_NOT_FOUND', message: 'fact not found' } }, 404),
    )

    await expect(synthApi.getMemoryFact('missing')).rejects.toMatchObject({
      status: 404,
      code: 'MEMORY_FACT_NOT_FOUND',
    })
  })
})

describe('memoryApi — операции с индексами', () => {
  const index = { id: 'index-1', name: 'project', state: 'building' }

  it('createMemoryIndex: POST /memory/indexes с телом', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ index }, 202))

    await expect(
      synthApi.createMemoryIndex({
        name: 'project',
        source: { kind: 'files' },
        projectId: 'project-1',
      }),
    ).resolves.toEqual({ index })

    expect(urlOf(0)).toBe('/api/v2/memory/indexes')
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'project',
      source: { kind: 'files' },
      projectId: 'project-1',
    })
  })

  it('createMemoryIndex: область видимости уходит в тело', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ index }, 202))

    await synthApi.createMemoryIndex({
      name: 'shared',
      source: { kind: 'facts' },
      scope: 'instance',
    })

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'shared',
      source: { kind: 'facts' },
      scope: 'instance',
    })
  })

  it('rebuildMemoryIndex: POST /memory/indexes/:id/rebuild, id кодируется', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ index }, 202))

    await synthApi.rebuildMemoryIndex('index 1')
    expect(urlOf(0)).toBe('/api/v2/memory/indexes/index%201/rebuild')
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({})

    await synthApi.rebuildMemoryIndex('index-1', { force: true })
    expect(urlOf(1)).toBe('/api/v2/memory/indexes/index-1/rebuild')
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      force: true,
    })
  })

  it('deleteMemoryIndex: DELETE /memory/indexes/:id — 204 без тела', async () => {
    fetchMock.mockResolvedValue(jsonResponse(undefined, 204))

    await expect(synthApi.deleteMemoryIndex('index 1')).resolves.toBeUndefined()

    expect(urlOf(0)).toBe('/api/v2/memory/indexes/index%201')
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('DELETE')
  })

  it('409 по провайдеру: ошибка несёт status и code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'MEMORY_PROVIDER_UNAVAILABLE', message: 'provider is not active' } },
        409,
      ),
    )

    await expect(synthApi.rebuildMemoryIndex('index-1')).rejects.toMatchObject({
      status: 409,
      code: 'MEMORY_PROVIDER_UNAVAILABLE',
      message: 'provider is not active',
    })
  })

  it('422 по сборке: ошибка несёт status и текст сервера', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'MEMORY_INDEX_FAILED', message: 'embedding provider is not configured' } },
        422,
      ),
    )

    await expect(synthApi.createMemoryIndex({ name: 'project' })).rejects.toMatchObject({
      status: 422,
      code: 'MEMORY_INDEX_FAILED',
      message: 'embedding provider is not configured',
    })
  })
})

describe('memoryApi — консолидация фактов', () => {
  const report = {
    clusters: 2,
    superseded: 3,
    kept: 4,
    items: [{ keptId: 'fact-1', supersededIds: ['fact-2', 'fact-3'], similarity: 0.93 }],
  }

  it('consolidateMemory: POST /memory/consolidate с телом', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ report }))

    await expect(
      synthApi.consolidateMemory({ projectId: 'project-1', threshold: 0.9, dryRun: true }),
    ).resolves.toEqual({ report })

    expect(urlOf(0)).toBe('/api/v2/memory/consolidate')
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      projectId: 'project-1',
      threshold: 0.9,
      dryRun: true,
    })
  })

  it('consolidateMemory: без параметров — пустое тело; 409 несёт status и code', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ report }))

    await synthApi.consolidateMemory()
    expect(urlOf(0)).toBe('/api/v2/memory/consolidate')
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({})

    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'MEMORY_PROVIDER_UNAVAILABLE', message: 'provider is not active' } },
        409,
      ),
    )

    await expect(synthApi.consolidateMemory({ threshold: 0.9 })).rejects.toMatchObject({
      status: 409,
      code: 'MEMORY_PROVIDER_UNAVAILABLE',
      message: 'provider is not active',
    })
  })
})

describe('memoryApi — граф памяти', () => {
  const graph = {
    nodes: [
      { id: 'entity-fleet', kind: 'entity', name: 'Fleet' },
      {
        id: 'fact-1',
        kind: 'fact',
        factId: 'fact-1',
        text: 'Деплой в test идёт через Fleet.',
        entity: 'Fleet',
      },
    ],
    edges: [{ from: 'entity-fleet', to: 'fact-1', relation: 'mentions' }],
    stats: { entities: 1, facts: 1, edges: 1 },
  }

  it('getMemoryGraph: GET /memory/graph — фильтры уходят в query-строку', async () => {
    fetchMock.mockResolvedValue(jsonResponse(graph))

    await expect(
      synthApi.getMemoryGraph({ entity: 'Fleet', depth: 2, limit: 50, projectId: 'project-1' }),
    ).resolves.toEqual(graph)

    const url = urlOf(0)
    expect(url.startsWith('/api/v2/memory/graph?')).toBe(true)
    expect(url).toContain('entity=Fleet')
    expect(url).toContain('depth=2')
    expect(url).toContain('limit=50')
    expect(url).toContain('projectId=project-1')
  })

  it('getMemoryGraph: без фильтров — пустой query; 422 несёт status и code', async () => {
    fetchMock.mockResolvedValue(jsonResponse(graph))

    await synthApi.getMemoryGraph()
    expect(urlOf(0)).toBe('/api/v2/memory/graph')

    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'MEMORY_GRAPH_FAILED', message: 'graph build failed' } },
        422,
      ),
    )

    await expect(synthApi.getMemoryGraph({ depth: 3 })).rejects.toMatchObject({
      status: 422,
      code: 'MEMORY_GRAPH_FAILED',
      message: 'graph build failed',
    })
  })
})

describe('memoryApi — ADR-160: провайдеры, статистика, очистка, фильтры, патч', () => {
  it('getMemoryProviders: GET /memory/providers', async () => {
    const body = {
      providers: [
        { name: 'synth-memory', title: 'Память', capabilities: ['search'], version: '1.0.0' },
      ],
      missing: ['legacy-memory'],
    }
    fetchMock.mockResolvedValue(jsonResponse(body))

    await expect(synthApi.getMemoryProviders()).resolves.toEqual(body)
    expect(urlOf(0)).toBe('/api/v2/memory/providers')
  })

  it('getProviderStats: GET /memory/providers/:name/stats с projectId и без', async () => {
    const stats = {
      provider: 'synth-memory',
      namespace: 'plugin:synth-memory',
      projectId: 'p1',
      facts: {
        total: 2,
        byStatus: { candidate: 0, active: 2, superseded: 0, retracted: 0 },
        byAudience: { agent: 1, shared: 1 },
        byScope: { project: 1, projects: 0, instance: 1 },
      },
      indexes: { total: 1, byState: { building: 0, ready: 1, stale: 0, failed: 0 } },
    }
    fetchMock.mockResolvedValue(jsonResponse(stats))

    await expect(synthApi.getProviderStats('synth-memory', 'p1')).resolves.toEqual(stats)
    expect(urlOf(0)).toBe('/api/v2/memory/providers/synth-memory/stats?projectId=p1')

    await synthApi.getProviderStats('synth-memory')
    expect(urlOf(1)).toBe('/api/v2/memory/providers/synth-memory/stats')
  })

  it('clearProviderData: DELETE с projectId либо scope=instance', async () => {
    const cleared = { provider: 'synth-memory', projectId: 'p1', deletedFacts: 2, deletedIndexes: 1 }
    fetchMock.mockResolvedValue(jsonResponse(cleared))

    await expect(synthApi.clearProviderData('synth-memory', { projectId: 'p1' })).resolves.toEqual(
      cleared,
    )
    expect(urlOf(0)).toBe('/api/v2/memory/providers/synth-memory/data?projectId=p1')
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('DELETE')

    await synthApi.clearProviderData('synth-memory', { scope: 'instance' })
    expect(urlOf(1)).toBe('/api/v2/memory/providers/synth-memory/data?scope=instance')
  })

  it('getMemoryFacts: ADR-160-фильтры уходят в query-строку', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [], total: 0, limit: 50, offset: 0 }))

    await synthApi.getMemoryFacts({
      projectId: 'p1',
      provider: 'synth-memory',
      audience: 'agent',
      scope: 'projects',
      agentRole: 'devops',
      tags: ['deploy', 'fleet'],
    })

    const url = urlOf(0)
    expect(url).toContain('projectId=p1')
    expect(url).toContain('provider=synth-memory')
    expect(url).toContain('audience=agent')
    expect(url).toContain('scope=projects')
    expect(url).toContain('agentRole=devops')
    expect(url).toContain('tags=deploy%2Cfleet')
    expect(url).toContain('status=active')
  })

  it('patchMemoryFact: PATCH /memory/facts/:id с телом и кодированием id', async () => {
    const updated = { id: 'fact/1', text: 't' }
    fetchMock.mockResolvedValue(jsonResponse(updated))

    await expect(
      synthApi.patchMemoryFact('fact/1', {
        audience: 'shared',
        scope: 'projects',
        projectIds: ['p1', 'p2'],
        tags: ['deploy'],
      }),
    ).resolves.toEqual(updated)

    expect(urlOf(0)).toBe('/api/v2/memory/facts/fact%2F1')
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(String(init.body))).toEqual({
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
      tags: ['deploy'],
    })
  })

  it('patchMemoryFact: 400/403 несут status и code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'VALIDATION_ERROR', message: 'bad tags' } }, 400),
    )
    await expect(synthApi.patchMemoryFact('f1', { tags: ['BAD TAG'] })).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
    })

    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403),
    )
    await expect(synthApi.patchMemoryFact('f1', { scope: 'instance' })).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    })
  })
})
