import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  modelsApi,
  groupModelsByProvider,
  mergeModelGroups,
  emptyModelAccessDraft,
  isModelAccessActive,
  modelAccessBody,
  modelAccessDraftOf,
  modelAccessKey,
  modelAccessSummaryOf,
} from './models'
import type { ProviderInfo } from './providers'

/**
 * Домен `models` (`lib/api/models.ts`, ADR-095): каталог моделей — **страница**
 * `{models,total,offset,limit,next_offset}` (C1). Ценно — формирование
 * query-параметров (поиск/фильтры/пагинация), нормализация camelCase → snake_case,
 * склейка метаданных провайдера и совместимость со старым ответом `{groups}`.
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

/** Провайдер для склейки метаданных. */
function makeProvider(name: string, extra: Partial<ProviderInfo> = {}): ProviderInfo {
  return { name, type: 'openai', icon: '', url: '', model: '', enabled: true, ...extra }
}

describe('modelsApi — страница каталога', () => {
  it('getModelsPage: без параметров — GET /models без query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ models: [], total: 0, offset: 0, limit: 100, next_offset: null }))

    await modelsApi.getModelsPage()

    expect(fetchMock).toHaveBeenCalledWith('/api/v2/models', expect.objectContaining({}))
  })

  it('getModelsPage: поиск/фильтры/пагинация уходят в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ models: [], total: 0, offset: 0, limit: 100, next_offset: null }))

    await modelsApi.getModelsPage({
      search: 'gpt 4o',
      provider: 'itphx',
      modality: 'image',
      enabled: true,
      limit: 500,
      offset: 100,
    })

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('search')).toBe('gpt 4o')
    expect(params.get('provider')).toBe('itphx')
    expect(params.get('modality')).toBe('image')
    expect(params.get('enabled')).toBe('true')
    expect(params.get('limit')).toBe('500')
    expect(params.get('offset')).toBe('100')
  })

  it('getModelsPage: пустые фильтры не попадают в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ models: [], total: 0, offset: 0, limit: 100, next_offset: null }))

    await modelsApi.getModelsPage({ search: '', provider: '', modality: '', enabled: false })

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.has('search')).toBe(false)
    expect(params.has('provider')).toBe(false)
    expect(params.has('modality')).toBe(false)
    // `enabled=false` — осмысленный фильтр («только выключенные»), его шлём.
    expect(params.get('enabled')).toBe('false')
  })

  it('getModelsPage: `project_id` уходит в query (п.13 — allowlist проекта)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ models: [], total: 0, offset: 0, limit: 100, next_offset: null }))

    await modelsApi.getModelsPage({ project_id: 'p1' })

    const url = fetchMock.mock.calls[0]![0] as string
    expect(new URLSearchParams(url.split('?')[1]).get('project_id')).toBe('p1')
  })

  it('getModelsPage: без `project_id` параметра нет (прежнее поведение)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ models: [], total: 0, offset: 0, limit: 100, next_offset: null }))

    await modelsApi.getModelsPage({ limit: 500 })

    const url = fetchMock.mock.calls[0]![0] as string
    expect(new URLSearchParams(url.split('?')[1]).has('project_id')).toBe(false)
  })

  it('getModelsPage: camelCase-поля нормализуются в snake_case', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        models: [
          { id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false, contextWindow: 1000, inputPrice: 2 },
        ],
        total: 1,
        offset: 0,
        limit: 100,
        next_offset: null,
      }),
    )

    const page = await modelsApi.getModelsPage()

    expect(page.models[0]!.context_window).toBe(1000)
    expect(page.models[0]!.input_price).toBe(2)
    expect((page.models[0] as unknown as Record<string, unknown>).contextWindow).toBeUndefined()
    expect(page.total).toBe(1)
    expect(page.next_offset).toBeNull()
  })

  it('getModelsPage: курсор следующей страницы сохраняется', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ models: [], total: 2095, offset: 100, limit: 100, next_offset: 200 }),
    )

    const page = await modelsApi.getModelsPage({ offset: 100 })

    expect(page.total).toBe(2095)
    expect(page.offset).toBe(100)
    expect(page.limit).toBe(100)
    expect(page.next_offset).toBe(200)
  })

  it('getModelsPage: legacy-ответ {groups} разворачивается в страницу', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        groups: [
          {
            provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: 'm' },
            models: [{ id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false }],
          },
        ],
      }),
    )

    const page = await modelsApi.getModelsPage()

    expect(page.models).toHaveLength(1)
    expect(page.models[0]!.name).toBe('m1')
    expect(page.total).toBe(1)
    expect(page.next_offset).toBeNull()
  })
})

describe('modelsApi — группировка и метаданные провайдера', () => {
  it('getModelGroups: страница + группы с метаданными провайдера', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v2/models')) {
        return jsonResponse({
          models: [
            { id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false },
            { id: 'itphx/m2', name: 'm2', provider: 'itphx', enabled: true, isDefault: false },
          ],
          total: 2,
          offset: 0,
          limit: 100,
          next_offset: null,
        })
      }
      return jsonResponse({
        providers: [
          { name: 'itphx', type: 'openai', icon: 'it', url: 'https://x', model: 'm1', enabled: true, currency: 'USD' },
        ],
        default_provider: 'itphx',
      })
    })

    const { groups, page } = await modelsApi.getModelGroups()

    expect(page.total).toBe(2)
    expect(groups).toHaveLength(1)
    expect(groups[0]!.provider).toEqual({
      name: 'itphx',
      type: 'openai',
      icon: 'it',
      defaultModel: 'm1',
      currency: 'USD',
      // Списки выбора фильтруют модели отключённых провайдеров — признак
      // включённости приходит в группе (каталог `GET /providers` → `enabled`).
      enabled: true,
    })
    expect(groups[0]!.models.map((m) => m.name)).toEqual(['m1', 'm2'])
  })

  it('getModels: совместимая обёртка — только группы страницы', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v2/models')) {
        return jsonResponse({
          models: [{ id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false }],
          total: 1,
          offset: 0,
          limit: 100,
          next_offset: null,
        })
      }
      return jsonResponse({ providers: [], default_provider: '' })
    })

    const groups = await modelsApi.getModels()

    expect(groups).toHaveLength(1)
    expect(groups[0]!.models[0]!.name).toBe('m1')
  })

  it('getModelGroups: модель неизвестного провайдера не теряется', () => {
    const groups = groupModelsByProvider(
      [{ id: 'x/m', name: 'm', provider: 'x', enabled: true, isDefault: false }],
      [makeProvider('other')],
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]!.provider.name).toBe('x')
    expect(groups[0]!.models).toHaveLength(1)
  })
})

describe('mergeModelGroups — догрузка страницы', () => {
  it('склеивает группы по провайдеру и модели по id (без дублей)', () => {
    const prev = [
      {
        provider: { name: 'a', type: 'openai', icon: '', defaultModel: '' },
        models: [{ id: 'a/1', name: '1', provider: 'a', enabled: true, isDefault: false }],
      },
    ]
    const next = [
      {
        provider: { name: 'a', type: 'openai', icon: '', defaultModel: '' },
        models: [
          { id: 'a/1', name: '1', provider: 'a', enabled: true, isDefault: false },
          { id: 'a/2', name: '2', provider: 'a', enabled: true, isDefault: false },
        ],
      },
      {
        provider: { name: 'b', type: 'openai', icon: '', defaultModel: '' },
        models: [{ id: 'b/1', name: '1', provider: 'b', enabled: true, isDefault: false }],
      },
    ]

    const merged = mergeModelGroups(prev, next)

    expect(merged).toHaveLength(2)
    expect(merged.find((g) => g.provider.name === 'a')!.models.map((m) => m.id)).toEqual(['a/1', 'a/2'])
    expect(merged.find((g) => g.provider.name === 'b')!.models).toHaveLength(1)
  })
})

describe('modelsApi — правка и удаление модели (admin)', () => {
  it('updateModel: PATCH /models?id= с телом изменённых полей', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ id: 'itphx/m1', name: 'm1', provider: 'itphx', displayName: 'Human', enabled: true }),
    )

    const model = await modelsApi.updateModel('itphx/m1', { displayName: 'Human', description: 'note' })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/models?id=itphx%2Fm1')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ displayName: 'Human', description: 'note' })
    expect(model.displayName).toBe('Human')
  })

  /**
   * id модели содержит `/` (`<provider>/<model>`), а у части провайдеров и
   * больше слэшей. В пути он кодируется `%2F`, и прокси с
   * `AllowEncodedSlashes Off` (дефолт Apache) отдаёт на такой путь свой 404 —
   * до приложения запрос не доходит. Поэтому id идёт **в query**: путь
   * `/models` без `%2F`, а id — в параметре.
   */
  it('updateModel: id с двумя слэшами — в query, в пути `%2F` нет', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'a/b/c', name: 'b/c', provider: 'a', enabled: true }))

    await modelsApi.updateModel('a/b/c', { enabled: false })

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    const [path, query] = url.split('?')
    expect(path).toBe('/api/v2/models')
    expect(path).not.toContain('%2F')
    expect(new URLSearchParams(query).get('id')).toBe('a/b/c')
  })

  it('deleteModel: без force — DELETE /models?id=', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null, 204))

    await modelsApi.deleteModel('itphx/m1')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/models?id=itphx%2Fm1')
    expect(init.method).toBe('DELETE')
  })

  it('deleteModel: force добавляет &force=1 и не прячет 409 MODEL_IN_USE', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'MODEL_IN_USE',
            message: 'used',
            details: { refs: [{ kind: 'agent', id: 'assistant' }] },
          },
        },
        409,
      ),
    )

    await expect(modelsApi.deleteModel('itphx/m1', { force: true })).rejects.toMatchObject({
      status: 409,
      code: 'MODEL_IN_USE',
      details: { refs: [{ kind: 'agent', id: 'assistant' }] },
    })
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/models?id=itphx%2Fm1&force=1')
  })

  it('deleteModel: id с двумя слэшами — в query, в пути `%2F` нет', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null, 204))

    await modelsApi.deleteModel('magnitude/hf:magnitudedev/Qwen4-32B.gguf')

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    const [path, query] = url.split('?')
    expect(path).toBe('/api/v2/models')
    expect(path).not.toContain('%2F')
    expect(new URLSearchParams(query).get('id')).toBe('magnitude/hf:magnitudedev/Qwen4-32B.gguf')
  })

  it('fetchModels: skipped_removed и error_details сохраняются', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        fetched: 2,
        new: 0,
        enriched: 1,
        skipped_removed: 3,
        errors: ['itphx: auth_failed: 401'],
        error_details: [{ provider: 'itphx', kind: 'auth_failed', status: 401, message: 'Unauthorized' }],
      }),
    )

    const result = await modelsApi.fetchModels()

    expect(result.skipped_removed).toBe(3)
    expect(result.error_details).toEqual([
      { provider: 'itphx', kind: 'auth_failed', status: 401, message: 'Unauthorized' },
    ])
  })
})

describe('modelsApi — ACL модели (access)', () => {
  it('updateModel: access уходит в теле PATCH как есть', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        id: 'itphx/m1',
        name: 'm1',
        provider: 'itphx',
        enabled: true,
        access: { allowRoles: ['USER'], allowUsers: ['u1'] },
      }),
    )

    const model = await modelsApi.updateModel('itphx/m1', {
      access: { allowRoles: ['USER'], allowUsers: ['u1'] },
    })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      access: { allowRoles: ['USER'], allowUsers: ['u1'] },
    })
    // Ответ отдаёт ACL обратно — админка рисует по нему бейдж.
    expect(model.access).toEqual({ allowRoles: ['USER'], allowUsers: ['u1'] })
  })

  it('updateModel: access: null — явное снятие ограничения', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'a/m', name: 'm', provider: 'a', enabled: true }))

    await modelsApi.updateModel('a/m', { access: null })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ access: null })
  })

  it('bulkUpdateModels: один POST /models/bulk с ids и patch', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        updated: 2,
        ids: ['itphx/m1', 'itphx/m2', 'itphx/gone'],
        skipped: [{ id: 'itphx/gone', reason: 'not_found' }],
      }),
    )

    const result = await modelsApi.bulkUpdateModels(['itphx/m1', 'itphx/m2', 'itphx/gone'], {
      enabled: false,
      access: { allowRoles: ['USER'] },
    })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/models/bulk')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      ids: ['itphx/m1', 'itphx/m2', 'itphx/gone'],
      patch: { enabled: false, access: { allowRoles: ['USER'] } },
    })
    expect(result).toEqual({
      updated: 2,
      ids: ['itphx/m1', 'itphx/m2', 'itphx/gone'],
      skipped: [{ id: 'itphx/gone', reason: 'not_found' }],
    })
  })

  it('bulkUpdateModels: 400 пробрасывается с details{id, reason} (атомарность)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'currency должен быть одним из: RUB, USD, CNY',
            details: { id: 'itphx/m2', reason: 'currency должен быть одним из: RUB, USD, CNY' },
          },
        },
        400,
      ),
    )

    await expect(
      modelsApi.bulkUpdateModels(['itphx/m2'], { currency: 'EUR' }),
    ).rejects.toMatchObject({
      status: 400,
      details: { id: 'itphx/m2' },
    })
  })

  it('bulkUpdateModels: терпим к отсутствию skipped/ids в ответе', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ updated: 1 }))

    const result = await modelsApi.bulkUpdateModels(['a/m'], { enabled: true })

    expect(result.updated).toBe(1)
    expect(result.ids).toEqual([])
    expect(result.skipped).toEqual([])
  })
})

describe('ACL модели — черновик и семантика', () => {
  it('пустой ACL ограничением не считается (модель доступна всем)', () => {
    expect(isModelAccessActive(undefined)).toBe(false)
    expect(isModelAccessActive(null)).toBe(false)
    expect(isModelAccessActive({})).toBe(false)
    expect(isModelAccessActive({ allowRoles: [] })).toBe(false)
    expect(modelAccessSummaryOf({})).toBeNull()
  })

  it('denyRoles делает ACL активным даже без allow*', () => {
    expect(isModelAccessActive({ denyRoles: ['USER'] })).toBe(true)
    expect(modelAccessSummaryOf({ denyRoles: ['USER'] })).toEqual({
      allowRoles: [],
      denyRoles: ['USER'],
      users: 0,
      groups: 0,
    })
  })

  it('черновик: строки тримятся, пустые и дубли отбрасываются', () => {
    const draft = modelAccessDraftOf({
      allowRoles: [' USER ', 'USER', ''],
      allowUsers: [' u1 ', 'u1'],
      denyRoles: null as unknown as string[],
    })
    expect(draft.allowRoles).toEqual(['USER'])
    expect(draft.allowUsers).toEqual(['u1'])
    expect(draft.denyRoles).toEqual([])
    expect(draft.allowGroups).toEqual([])
  })

  it('modelAccessBody: пустой черновик — null (снять ограничение), иначе объект', () => {
    expect(modelAccessBody(emptyModelAccessDraft())).toBeNull()
    expect(modelAccessBody({ ...emptyModelAccessDraft(), allowRoles: ['ADMIN'] })).toEqual({
      allowRoles: ['ADMIN'],
    })
  })

  it('modelAccessKey: порядок значений не делает форму «грязной»', () => {
    expect(modelAccessKey({ allowUsers: ['a', 'b'] })).toBe(
      modelAccessKey(modelAccessDraftOf({ allowUsers: ['b', 'a'] })),
    )
    expect(modelAccessKey({ allowUsers: ['a'] })).not.toBe(modelAccessKey({ allowUsers: ['a', 'b'] }))
  })
})
