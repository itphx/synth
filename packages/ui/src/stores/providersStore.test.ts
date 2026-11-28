import { describe, it, expect, beforeEach, vi } from 'vitest'

// Каталог читается через API (`GET /models`), в тестах его заменяет мок:
// `ensureModelLoaded` делает точечный поиск модели по ссылке.
const apiMock = vi.hoisted(() => ({
  getModelGroups: vi.fn(),
  getModels: vi.fn(async () => []),
  getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
  updatePreferences: vi.fn(async () => ({})),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: apiMock,
  mergeModelGroups: (
    prev: Array<{ provider: { name: string }; models: Array<{ id: string }> }>,
    next: Array<{ provider: { name: string }; models: Array<{ id: string }> }>,
  ) => {
    const byName = new Map(prev.map((g) => [g.provider.name, { ...g, models: [...g.models] }]))
    for (const g of next) {
      const current = byName.get(g.provider.name)
      if (!current) {
        byName.set(g.provider.name, { provider: g.provider, models: [...g.models] })
        continue
      }
      const known = new Set(current.models.map((m) => m.id))
      for (const m of g.models) {
        if (known.has(m.id)) continue
        known.add(m.id)
        current.models.push(m)
      }
    }
    return [...byName.values()]
  },
}))

import { useProvidersStore } from './providersStore'
import type { ModelGroup, ModelGroupsPage, ModelInfo, ProviderInfo } from '@/lib/api/synthApi'

function provider(name: string, extra: Partial<ProviderInfo> = {}): ProviderInfo {
  return { name, type: 'openai', icon: '', url: '', model: '', enabled: true, ...extra }
}

function group(providerName: string, models: Array<{ name: string; enabled?: boolean; isDefault?: boolean }>): ModelGroup {
  return {
    provider: { name: providerName, type: 'openai', icon: '', defaultModel: '' },
    models: models.map((m) => ({
      id: `${providerName}/${m.name}`,
      name: m.name,
      provider: providerName,
      enabled: m.enabled !== false,
      isDefault: !!m.isDefault,
    })),
  }
}

beforeEach(() => {
  useProvidersStore.setState({
    providers: [],
    modelGroups: [],
    models: [],
    loading: false,
    error: null,
    selectedProviderName: null,
    selectedModelName: null,
    favorites: [],
    recents: [],
  })
  apiMock.getModelGroups.mockReset()
})

describe('providersStore.applyProviders', () => {
  it('не трогает валидный текущий выбор провайдера', () => {
    useProvidersStore.setState({ selectedProviderName: 'b' })
    useProvidersStore.getState().applyProviders(
      [provider('a'), provider('b'), provider('c')],
    )
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')
  })

  it('сбрасывает исчезнувший выбор на провайдера с непустым model', () => {
    useProvidersStore.setState({ selectedProviderName: 'gone' })
    useProvidersStore.getState().applyProviders([
      provider('a'),
      provider('b', { model: 'm' }),
    ])
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')
  })

  it('выбирает провайдера с непустым model, иначе первый enabled', () => {
    useProvidersStore.getState().applyProviders(
      [provider('a', { enabled: false }), provider('b', { model: 'm' }), provider('c')],
    )
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')

    useProvidersStore.setState({ selectedProviderName: null })
    useProvidersStore.getState().applyProviders(
      [provider('a', { enabled: false }), provider('b'), provider('c')],
    )
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')
  })

  it('отключённый провайдер с непустым model не выбирается по умолчанию', () => {
    useProvidersStore.getState().applyProviders([
      provider('off', { enabled: false, model: 'm' }),
      provider('on'),
    ])
    expect(useProvidersStore.getState().selectedProviderName).toBe('on')
  })

  it('пустой список очищает выбор', () => {
    useProvidersStore.setState({ selectedProviderName: 'a' })
    useProvidersStore.getState().applyProviders([])
    expect(useProvidersStore.getState().selectedProviderName).toBeNull()
  })
})

describe('providersStore.applyModelGroups', () => {
  it('выбирает модель из пары (isDefault), если выбора ещё нет', () => {
    useProvidersStore.setState({ selectedProviderName: 'a' })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }, { name: 'a2' }]),
      group('b', [{ name: 'b1', isDefault: true }, { name: 'b2' }]),
    ])
    expect(useProvidersStore.getState().selectedModelName).toBe('b1')
    expect(useProvidersStore.getState().models.map((m) => m.name)).toEqual(['a1', 'a2', 'b1', 'b2'])
  })

  it('при выборе пары выставляет и провайдера, и модель', () => {
    useProvidersStore.setState({ selectedProviderName: 'a', selectedModelName: null })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }]),
      group('b', [{ name: 'b1', isDefault: true }]),
    ])
    // Модель `b1` принадлежит провайдеру `b` — провайдер тоже переключается, иначе
    // отправка ушла бы с парой `a` + `b1`.
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')
    expect(useProvidersStore.getState().selectedModelName).toBe('b1')
  })

  it('модель с тем же именем у другого провайдера не считается валидной', () => {
    useProvidersStore.setState({ selectedProviderName: 'b', selectedModelName: 'a2' })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }, { name: 'a2' }]),
      group('b', [{ name: 'b1' }, { name: 'b2' }]),
    ])
    expect(useProvidersStore.getState().selectedProviderName).toBe('b')
    expect(useProvidersStore.getState().selectedModelName).toBe('b1')
  })

  it('не перезаписывает существующий валидный выбор', () => {
    useProvidersStore.setState({ selectedProviderName: 'a', selectedModelName: 'a2' })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }, { name: 'a2' }]),
      group('b', [{ name: 'b1', isDefault: true }]),
    ])
    expect(useProvidersStore.getState().selectedModelName).toBe('a2')
  })

  it('сбрасывает исчезнувшую/выключенную модель на дефолтную', () => {
    useProvidersStore.setState({ selectedProviderName: 'a', selectedModelName: 'a2' })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }, { name: 'a2', enabled: false }]),
      group('b', [{ name: 'b1', isDefault: true }]),
    ])
    expect(useProvidersStore.getState().selectedModelName).toBe('b1')
  })

  it('без пары берёт первую enabled модель выбранного провайдера', () => {
    useProvidersStore.setState({ selectedProviderName: 'b', selectedModelName: null })
    useProvidersStore.getState().applyModelGroups([
      group('a', [{ name: 'a1' }]),
      group('b', [{ name: 'b1', enabled: false }, { name: 'b2' }]),
    ])
    expect(useProvidersStore.getState().selectedModelName).toBe('b2')
  })
})

/**
 * Ссылка на модель бывает **namespaced**: имя `GigaChat/GigaChat-4-708B-A41`
 * (провайдер при этом — `cloud-ru`). Разбор «provider/name по первой косой
 * черте» давал провайдера `GigaChat` — такого нет → поиск пуст → модель не
 * попадала в `models`, окно контекста оставалось неизвестным (фолбэк 200 000
 * при реальном 1 000 000 в каталоге). Поэтому ссылка ищется **целиком**, а
 * разбор по косой — только как резервный вариант.
 */
describe('providersStore.ensureModelLoaded — namespaced имя модели', () => {
  const gigachat: ModelInfo = {
    id: 'uuid-gigachat-4',
    name: 'GigaChat/GigaChat-4-708B-A41',
    provider: 'cloud-ru',
    enabled: true,
    isDefault: false,
    context_window: 1_000_000,
  }

  function page(models: ModelInfo[]): ModelGroupsPage {
    return {
      groups: models.length > 0
        ? [{ provider: { name: 'cloud-ru', type: 'openai', icon: '', defaultModel: '' }, models }]
        : [],
      page: { models, total: models.length, offset: 0, limit: 5, next_offset: null },
    }
  }

  it('находит модель по имени целиком — без фильтра provider: GigaChat', async () => {
    apiMock.getModelGroups.mockResolvedValue(page([gigachat]))

    const found = await useProvidersStore
      .getState()
      .ensureModelLoaded('GigaChat/GigaChat-4-708B-A41')

    // Один запрос — по ссылке целиком, без выдуманного провайдера.
    expect(apiMock.getModelGroups).toHaveBeenCalledTimes(1)
    expect(apiMock.getModelGroups).toHaveBeenCalledWith({
      search: 'GigaChat/GigaChat-4-708B-A41',
      limit: 5,
    })
    expect(found?.name).toBe('GigaChat/GigaChat-4-708B-A41')
    // Модель попала в загруженный список — окно контекста теперь известно.
    expect(
      useProvidersStore
        .getState()
        .models.find((m) => m.id === 'uuid-gigachat-4')?.context_window,
    ).toBe(1_000_000)
  })

  it('ссылка provider/name по-прежнему работает (резервный разбор по первой косой)', async () => {
    apiMock.getModelGroups
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([gigachat]))

    const found = await useProvidersStore
      .getState()
      .ensureModelLoaded('cloud-ru/GigaChat/GigaChat-4-708B-A41')

    expect(apiMock.getModelGroups).toHaveBeenNthCalledWith(1, {
      search: 'cloud-ru/GigaChat/GigaChat-4-708B-A41',
      limit: 5,
    })
    expect(apiMock.getModelGroups).toHaveBeenNthCalledWith(2, {
      search: 'GigaChat/GigaChat-4-708B-A41',
      provider: 'cloud-ru',
      limit: 5,
    })
    expect(found?.name).toBe('GigaChat/GigaChat-4-708B-A41')
  })

  it('модели нет в каталоге → null (без исключения)', async () => {
    apiMock.getModelGroups.mockResolvedValue(page([]))

    const found = await useProvidersStore.getState().ensureModelLoaded('нет/такой-модели')

    expect(found).toBeNull()
  })

  it('уже загруженная модель — без запроса к API', async () => {
    useProvidersStore.getState().applyModelGroups([
      {
        provider: { name: 'cloud-ru', type: 'openai', icon: '', defaultModel: '' },
        models: [gigachat],
      },
    ])
    apiMock.getModelGroups.mockClear()

    const found = await useProvidersStore
      .getState()
      .ensureModelLoaded('GigaChat/GigaChat-4-708B-A41')

    expect(found?.id).toBe('uuid-gigachat-4')
    expect(apiMock.getModelGroups).not.toHaveBeenCalled()
  })
})
