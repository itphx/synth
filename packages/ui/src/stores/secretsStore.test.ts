import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { VaultSecretMeta } from '@itphx/synth-shared'
import { synthApi } from '@/lib/api/synthApi'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { useI18nStore } from '@/lib/i18n/store'
import {
  SECRETS_INSTANCE_KEY,
  secretsErrorMessage,
  secretsScopeKey,
  useSecretsStore,
} from './secretsStore'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    listSecrets: vi.fn(),
    getSecret: vi.fn(),
    createSecret: vi.fn(),
    patchSecret: vi.fn(),
    rotateSecret: vi.fn(),
    deleteSecret: vi.fn(),
    getSecretRefs: vi.fn(),
    getSecretsStatus: vi.fn(),
    rotateMasterKey: vi.fn(),
  },
}))

const api = vi.mocked(synthApi)

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'alpha',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: 'u1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    mask: 'mask:0123456789abcdef',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Тексты берём из ru-словаря: словари грузятся лениво, в тесте ставим явно.
  useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  useSecretsStore.setState({
    items: {},
    refs: {},
    loading: {},
    error: {},
    status: null,
    statusLoading: false,
    statusError: null,
    revision: 0,
  })
})

describe('secretsStore — адресация скоупа', () => {
  it('ключ скоупа: instance и projectId', () => {
    expect(secretsScopeKey({ scope: 'instance', projectId: null })).toBe(SECRETS_INSTANCE_KEY)
    expect(secretsScopeKey({ scope: 'project', projectId: 'p1' })).toBe('p1')
  })

  it('fetchSecrets кладёт список в свой скоуп, не смешивая проекты', async () => {
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta()],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta({ id: 'sec_2', name: 'beta', scope: 'project', projectId: 'p1' })],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })
    await useSecretsStore.getState().fetchSecrets({ scope: 'project', projectId: 'p1' })

    const state = useSecretsStore.getState()
    expect(state.items[SECRETS_INSTANCE_KEY]?.map((s) => s.name)).toEqual(['alpha'])
    expect(state.items.p1?.map((s) => s.name)).toEqual(['beta'])
  })
})

describe('secretsStore — ошибки по машинному коду', () => {
  it('код → понятный i18n-текст, прочие ошибки — серверный текст', () => {
    const inUse = Object.assign(new Error('in use'), { code: 'SECRET_IN_USE' })
    expect(secretsErrorMessage(inUse)).toBe(ruDict['secrets.error.inUse'])

    const unsupported = Object.assign(new Error('rotation'), { code: 'ROTATION_UNSUPPORTED' })
    expect(secretsErrorMessage(unsupported)).toBe(ruDict['secrets.error.rotationUnsupported'])

    const conflict = Object.assign(new Error('dup'), { code: 'CONFLICT' })
    expect(secretsErrorMessage(conflict)).toBe(ruDict['secrets.error.conflict'])

    expect(secretsErrorMessage(new Error('boom'))).toBe('boom')
    expect(secretsErrorMessage(null)).toBe(ruDict['secrets.error.generic'])
  })

  it('ошибка чтения списка не затирает уже загруженные метаданные', async () => {
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta()],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })

    api.listSecrets.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'FORBIDDEN' }))
    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })

    const state = useSecretsStore.getState()
    expect(state.items[SECRETS_INSTANCE_KEY]?.map((s) => s.name)).toEqual(['alpha'])
    expect(state.error[SECRETS_INSTANCE_KEY]).toBe(ruDict['secrets.error.forbidden'])
  })
})

describe('secretsStore — мутации и инвалидация', () => {
  it('createSecret добавляет запись в скоуп проекта и поднимает revision', async () => {
    api.createSecret.mockResolvedValueOnce(
      meta({ id: 'sec_2', name: 'beta', scope: 'project', projectId: 'p1' }),
    )

    await useSecretsStore.getState().createSecret({
      name: 'beta',
      scope: 'project',
      project_id: 'p1',
      kind: 'token',
      value: 'secret-value',
    })

    const state = useSecretsStore.getState()
    expect(state.items.p1?.map((s) => s.name)).toEqual(['beta'])
    expect(state.revision).toBe(1)
    // Значения в состоянии стора нет и быть не может (только маска).
    expect(JSON.stringify(state.items)).not.toContain('secret-value')
  })

  it('rotateSecret обновляет запись (rotatedAt виден сразу)', async () => {
    useSecretsStore.setState({ items: { [SECRETS_INSTANCE_KEY]: [meta()] } })
    api.rotateSecret.mockResolvedValueOnce(
      meta({ rotatedAt: '2026-11-26T10:00:00.000Z', mask: 'mask:fedcba9876543210' }),
    )

    await useSecretsStore
      .getState()
      .rotateSecret({ scope: 'instance', projectId: null }, 'sec_1', 'new-value')

    const updated = useSecretsStore.getState().items[SECRETS_INSTANCE_KEY]?.[0]
    expect(updated?.rotatedAt).toBe('2026-11-26T10:00:00.000Z')
    expect(updated?.mask).toBe('mask:fedcba9876543210')
    expect(api.rotateSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_1',
      'new-value',
    )
  })

  it('deleteSecret убирает запись и её ссылки; ошибка SECRET_IN_USE пробрасывается', async () => {
    useSecretsStore.setState({
      items: { [SECRETS_INSTANCE_KEY]: [meta()] },
      refs: { sec_1: [{ kind: 'mcp', name: 'srv', scopeId: null, origin: 'instance' }] },
    })
    api.deleteSecret.mockRejectedValueOnce(Object.assign(new Error('in use'), { code: 'SECRET_IN_USE' }))

    await expect(
      useSecretsStore.getState().deleteSecret({ scope: 'instance', projectId: null }, 'sec_1'),
    ).rejects.toThrow('in use')
    // Отказ не удаляет запись из состояния.
    expect(useSecretsStore.getState().items[SECRETS_INSTANCE_KEY]).toHaveLength(1)

    api.deleteSecret.mockResolvedValueOnce(undefined)
    await useSecretsStore
      .getState()
      .deleteSecret({ scope: 'instance', projectId: null }, 'sec_1')
    const state = useSecretsStore.getState()
    expect(state.items[SECRETS_INSTANCE_KEY]).toEqual([])
    expect(state.refs.sec_1).toBeUndefined()
  })

  it('fetchRefs: отказ чтения ссылок не ломает карточку (пустой список)', async () => {
    api.getSecretRefs.mockRejectedValueOnce(new Error('boom'))
    await expect(
      useSecretsStore.getState().fetchRefs({ scope: 'instance', projectId: null }, 'sec_1'),
    ).resolves.toEqual([])
    expect(useSecretsStore.getState().refs.sec_1).toEqual([])
  })

  it('rotateMasterKey возвращает сводку и перечитывает состояние vault', async () => {
    api.rotateMasterKey.mockResolvedValueOnce({ rotated: 3, skipped: 1 })
    api.getSecretsStatus.mockResolvedValueOnce({
      counts: { instance: 3, projects: 1 },
      masterKeySource: 'file',
      doctor: { status: 'ok', detail: null },
      plaintextFindings: [],
    })

    const result = await useSecretsStore.getState().rotateMasterKey()
    expect(result).toEqual({ rotated: 3, skipped: 1 })
    // `fetchStatus` вызывается без ожидания — даём микротаске завершиться.
    await Promise.resolve()
    expect(api.getSecretsStatus).toHaveBeenCalled()
  })
})

describe('secretsStore — страницы списка', () => {
  it('fetchSecrets сохраняет total и next_offset скоупа', async () => {
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta()],
      total: 120,
      offset: 0,
      limit: 100,
      next_offset: 100,
    })

    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })

    expect(useSecretsStore.getState().pageMeta[SECRETS_INSTANCE_KEY]).toEqual({
      total: 120,
      nextOffset: 100,
      loadingMore: false,
    })
  })

  it('loadMoreSecrets просит offset = nextOffset и дописывает записи без дубликатов', async () => {
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta({ id: 'sec_1', name: 'alpha' })],
      total: 2,
      offset: 0,
      limit: 1,
      next_offset: 1,
    })
    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })

    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta({ id: 'sec_2', name: 'beta' })],
      total: 2,
      offset: 1,
      limit: 1,
      next_offset: null,
    })
    await useSecretsStore.getState().loadMoreSecrets({ scope: 'instance', projectId: null })

    expect(api.listSecrets).toHaveBeenLastCalledWith(
      { scope: 'instance', projectId: null },
      { offset: 1 },
    )
    const state = useSecretsStore.getState()
    expect(state.items[SECRETS_INSTANCE_KEY]?.map((s) => s.name)).toEqual(['alpha', 'beta'])
    expect(state.pageMeta[SECRETS_INSTANCE_KEY]).toEqual({
      total: 2,
      nextOffset: null,
      loadingMore: false,
    })
  })

  it('loadMoreSecrets без следующей страницы не шлёт запрос', async () => {
    api.listSecrets.mockResolvedValueOnce({
      secrets: [meta()],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    await useSecretsStore.getState().fetchSecrets({ scope: 'instance', projectId: null })
    api.listSecrets.mockClear()

    await useSecretsStore.getState().loadMoreSecrets({ scope: 'instance', projectId: null })

    expect(api.listSecrets).not.toHaveBeenCalled()
  })
})
