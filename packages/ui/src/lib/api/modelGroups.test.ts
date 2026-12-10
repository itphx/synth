/**
 * Домен `modelGroups` (`lib/api/modelGroups.ts`, ADR-095/ADR-156).
 *
 * Ценно: адреса/методы запросов (страница, резолв, CRUD), нормализация ответа
 * резолва (у ядра две формы — `rejected` и `reasons`), клиентская валидация
 * черновика (slug, 1..16 вариантов, уникальные пары, границы priority/weight) и
 * сборка тела запроса (пустые необязательные тексты → `null`, пустые числа — не
 * передаются).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  modelGroupsApi,
  normalizeModelGroupResolution,
  validateModelGroupDraft,
  modelGroupDraftOf,
  modelGroupInputOf,
  modelGroupTitle,
  emptyModelGroupDraft,
  emptyVariantDraft,
  type ModelGroupDoc,
} from './modelGroups'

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

/** Запись группы, как её отдаёт сервер. */
function group(overrides: Partial<ModelGroupDoc> = {}): ModelGroupDoc {
  return {
    id: 'fast',
    displayName: 'Быстрая',
    enabled: true,
    strategy: 'priority',
    variants: [{ provider: 'itphx', model: 'gpt-4o' }],
    ...overrides,
  }
}

describe('modelGroupsApi — запросы', () => {
  it('listModelGroups: без параметров — GET без query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ groups: [], total: 0, offset: 0, limit: 0, next_offset: null }))

    await modelGroupsApi.listModelGroups()

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups')
  })

  it('listModelGroups: limit/offset/project_id уходят в query, страница нормализуется', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ groups: [group()], total: 7, offset: 5, limit: 5, next_offset: 10 }),
    )

    const page = await modelGroupsApi.listModelGroups({ limit: 5, offset: 5, projectId: 'p1' })

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('limit')).toBe('5')
    expect(params.get('offset')).toBe('5')
    expect(params.get('project_id')).toBe('p1')
    expect(page).toEqual({
      groups: [group()],
      total: 7,
      offset: 5,
      limit: 5,
      next_offset: 10,
    })
  })

  it('listModelGroups: битый ответ (нет группы/полей) не роняет список', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))

    await expect(modelGroupsApi.listModelGroups()).resolves.toEqual({
      groups: [],
      total: 0,
      offset: 0,
      limit: 0,
      next_offset: null,
    })
  })

  it('getModelGroup: id кодируется в пути, ответ разворачивается из {group}', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ group: group() }))

    await expect(modelGroupsApi.getModelGroup('a/b')).resolves.toEqual(group())
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups/a%2Fb')
  })

  it('resolveModelGroup: GET /:id/resolution и нормализованный результат', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        resolution: {
          ok: true,
          group: group(),
          variant: { provider: 'itphx', model: 'gpt-4o' },
          degraded: false,
          rejected: [{ provider: 'x', model: 'y', code: 'provider_disabled', reason: 'выключен' }],
        },
      }),
    )

    const resolution = await modelGroupsApi.resolveModelGroup('fast')

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups/fast/resolution')
    expect(resolution.ok).toBe(true)
    expect(resolution.variant).toEqual({ provider: 'itphx', model: 'gpt-4o' })
    expect(resolution.rejections).toEqual([
      { provider: 'x', model: 'y', code: 'provider_disabled', reason: 'выключен' },
    ])
  })

  it('saveModelGroup: POST с телом группы', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ group: group() }))

    await modelGroupsApi.saveModelGroup({
      id: 'fast',
      enabled: true,
      strategy: 'priority',
      variants: [{ provider: 'itphx', model: 'gpt-4o' }],
      access: null,
    })

    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      id: 'fast',
      enabled: true,
      strategy: 'priority',
      variants: [{ provider: 'itphx', model: 'gpt-4o' }],
      access: null,
    })
  })

  it('updateModelGroup: PATCH по id из пути', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ group: group({ enabled: false }) }))

    const updated = await modelGroupsApi.updateModelGroup('fast', { enabled: false })

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups/fast')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('PATCH')
    expect(updated.enabled).toBe(false)
  })

  it('deleteModelGroup: DELETE по id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null, 204))

    await modelGroupsApi.deleteModelGroup('fast')

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/model-groups/fast')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
  })
})

describe('normalizeModelGroupResolution', () => {
  it('исчерпание: причины приходят в `reasons`, а не `rejected`', () => {
    const resolution = normalizeModelGroupResolution({
      ok: false,
      code: 'model_group_exhausted',
      groupId: 'fast',
      total: 2,
      reasons: [
        { provider: 'a', model: 'm', code: 'model_disabled', reason: 'модель выключена' },
        { code: 'group_disabled', reason: 'группа выключена' },
      ],
    })

    expect(resolution.ok).toBe(false)
    expect(resolution.groupId).toBe('fast')
    expect(resolution.total).toBe(2)
    expect(resolution.rejections.map((r) => r.code)).toEqual(['model_disabled', 'group_disabled'])
    // У групповой причины пары нет — поля не подставляются пустыми строками.
    expect(resolution.rejections[1]).toEqual({ code: 'group_disabled', reason: 'группа выключена' })
  })

  it('деградация: `degraded` доходит, вариант сохраняется', () => {
    const resolution = normalizeModelGroupResolution({
      ok: true,
      groupId: 'fast',
      total: 1,
      variant: { provider: 'a', model: 'm', priority: 3 },
      degraded: true,
      rejected: [],
    })

    expect(resolution.degraded).toBe(true)
    expect(resolution.variant).toEqual({ provider: 'a', model: 'm', priority: 3 })
  })

  it('мусор в ответе не роняет разбор (пустой результат вместо исключения)', () => {
    expect(normalizeModelGroupResolution(null)).toEqual({
      ok: false,
      groupId: '',
      total: 0,
      degraded: false,
      rejections: [],
    })
    expect(
      normalizeModelGroupResolution({ ok: true, rejected: [{ reason: 'без кода' }, 'junk'] }).rejections,
    ).toEqual([])
  })
})

describe('validateModelGroupDraft', () => {
  it('валидный черновик — пустой набор ошибок', () => {
    const errors = validateModelGroupDraft({
      ...emptyModelGroupDraft(),
      id: 'fast',
      variants: [{ provider: 'itphx', model: 'gpt-4o', priority: '1', weight: '' }],
    })
    expect(errors).toEqual({})
  })

  it('slug обязателен и проверяется (только при создании)', () => {
    expect(validateModelGroupDraft({ ...emptyModelGroupDraft(), id: '' }).id)
      .toBe('admin.modelGroups.error.idRequired')
    expect(validateModelGroupDraft({ ...emptyModelGroupDraft(), id: 'Fast Group' }).id)
      .toBe('admin.modelGroups.error.idFormat')
    // Правка: id изменить нельзя — поле не проверяется.
    const errors = validateModelGroupDraft(
      { ...emptyModelGroupDraft(), id: 'Что угодно', variants: [{ provider: 'a', model: 'm', priority: '', weight: '' }] },
      { allowIdEdit: false },
    )
    expect(errors.id).toBeUndefined()
  })

  it('пустой список вариантов и предел 16 — ошибки уровня секции', () => {
    expect(validateModelGroupDraft({ ...emptyModelGroupDraft(), id: 'x', variants: [] }).variants)
      .toBe('admin.modelGroups.error.variantsRequired')

    const many = Array.from({ length: 17 }, (_, i) => ({
      provider: 'p', model: `m${i}`, priority: '', weight: '',
    }))
    expect(validateModelGroupDraft({ ...emptyModelGroupDraft(), id: 'x', variants: many }).variants)
      .toBe('admin.modelGroups.error.variantsLimit')
  })

  it('ошибки по-строчно: пустой провайдер/модель и диапазоны чисел', () => {
    const errors = validateModelGroupDraft({
      ...emptyModelGroupDraft(),
      id: 'fast',
      variants: [
        { provider: '', model: '', priority: '', weight: '' },
        { provider: 'itphx', model: 'm', priority: '-1', weight: '0' },
      ],
    })

    expect(errors['variants.0.provider']).toBe('admin.modelGroups.error.providerRequired')
    expect(errors['variants.1.priority']).toBe('admin.modelGroups.error.priorityRange')
    expect(errors['variants.1.weight']).toBe('admin.modelGroups.error.weightRange')
  })

  it('дубликат пары — ошибка строки (не «вес»)', () => {
    const errors = validateModelGroupDraft({
      ...emptyModelGroupDraft(),
      id: 'fast',
      variants: [
        { provider: 'itphx', model: 'm', priority: '', weight: '' },
        { provider: 'itphx', model: 'm', priority: '', weight: '' },
      ],
    })

    expect(errors['variants.1.provider']).toBe('admin.modelGroups.error.duplicatePair')
    expect(errors['variants.0.provider']).toBeUndefined()
  })
})

describe('черновик ⇄ запись', () => {
  it('modelGroupDraftOf: незаданные priority/weight остаются пустыми (дефолт сервера)', () => {
    const draft = modelGroupDraftOf(group({ variants: [{ provider: 'a', model: 'm' }] }))

    expect(draft.id).toBe('fast')
    expect(draft.displayName).toBe('Быстрая')
    expect(draft.variants).toEqual([{ provider: 'a', model: 'm', priority: '', weight: '' }])
  })

  it('modelGroupDraftOf: заданные числа показываются строкой', () => {
    const draft = modelGroupDraftOf(
      group({ variants: [{ provider: 'a', model: 'm', priority: 0, weight: 2.5 }] }),
    )

    // Явный `0` — осмысленный приоритет, а не «не задано».
    expect(draft.variants[0]).toEqual({ provider: 'a', model: 'm', priority: '0', weight: '2.5' })
  })

  it('modelGroupInputOf: пустые тексты → null, пустые числа не передаются', () => {
    const input = modelGroupInputOf({
      ...emptyModelGroupDraft(),
      id: '  fast  ',
      displayName: '  ',
      description: '  описание  ',
      variants: [{ provider: ' itphx ', model: ' gpt-4o ', priority: ' 2 ', weight: '' }],
    })

    expect(input.id).toBe('fast')
    expect(input.displayName).toBeNull()
    expect(input.description).toBe('описание')
    expect(input.variants).toEqual([{ provider: 'itphx', model: 'gpt-4o', priority: 2 }])
  })

  it('modelGroupTitle: displayName, иначе id', () => {
    expect(modelGroupTitle({ id: 'fast', displayName: 'Быстрая' })).toBe('Быстрая')
    expect(modelGroupTitle({ id: 'fast', displayName: '   ' })).toBe('fast')
    expect(modelGroupTitle({ id: 'fast' })).toBe('fast')
  })

  it('emptyVariantDraft — пустая строка варианта', () => {
    expect(emptyVariantDraft()).toEqual({ provider: '', model: '', priority: '', weight: '' })
  })
})
