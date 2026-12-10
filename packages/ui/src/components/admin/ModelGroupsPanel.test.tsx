/**
 * ADR-156: панель «Балансиры» (`ModelGroupsPanel`).
 *
 * Что закрываем:
 * 1. список: `displayName ?? id`, бейдж стратегии, число вариантов, признак
 *    «ограничена» (ACL группы непустая);
 * 2. «Проверить» — диагностика сервера: живой вариант и причины отказа
 *    остальных (`provider_disabled`/`model_missing`/…), а также состояние
 *    исчерпания и деградации;
 * 3. форма: создание и правка (id неизменяем), клиентская валидация
 *    (пустой slug, дубликат пары) — запрос при ошибке **не** уходит;
 * 4. секция «Доступ» — переиспользованный `ModelAccessFields` (тот же
 *    `data-testid`-префикс, что у формы модели).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// persist (zustand) в `useUIStore` пишет в localStorage — в Node/vitest его нет.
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

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const confirmMock = vi.hoisted(() => vi.fn(async () => true))

vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

const apiMock = vi.hoisted(() => ({
  listModelGroups: vi.fn(),
  getModelGroup: vi.fn(),
  resolveModelGroup: vi.fn(),
  saveModelGroup: vi.fn(),
  updateModelGroup: vi.fn(),
  deleteModelGroup: vi.fn(),
  getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
  getModelGroups: vi.fn(async () => ({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 100, next_offset: null },
  })),
  getUsersDirectory: vi.fn(),
  getGroupsDirectory: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return { ...actual, synthApi: apiMock }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore } from '@/stores/useUIStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { ModelGroupsPanel } from './ModelGroupsPanel'
import type { ModelGroupDoc } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

function group(overrides: Partial<ModelGroupDoc> = {}): ModelGroupDoc {
  return {
    id: 'fast',
    displayName: 'Быстрый чат',
    enabled: true,
    strategy: 'priority',
    variants: [
      { provider: 'itphx', model: 'gpt-4o' },
      { provider: 'local', model: 'qwen3' },
    ],
    ...overrides,
  }
}

async function renderPanel(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ModelGroupsPanel />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

/** Нажать кнопку по `data-testid` (внутри панели). */
async function click(container: HTMLElement, testId: string): Promise<void> {
  const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
  expect(el).toBeTruthy()
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {})
}

/** Ввести текст в управляемое поле (как человек). */
async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {})
}

function text(container: HTMLElement): string {
  return container.textContent ?? ''
}

beforeEach(() => {
  useUIStore.setState({ settingsShowAdvanced: true, settingsFocus: null })
  useInstanceCapabilitiesStore.getState().resetForTests()
  useProvidersStore.setState({
    providers: [
      { name: 'itphx', type: 'openai', icon: '', url: '', model: '', enabled: true },
      { name: 'local', type: 'ollama', icon: '', url: '', model: '', enabled: true },
    ],
    catalogModels: [
      { id: 'itphx/gpt-4o', name: 'gpt-4o', provider: 'itphx', enabled: true, isDefault: false },
      { id: 'local/qwen3', name: 'qwen3', provider: 'local', enabled: true, isDefault: false },
    ],
    catalogLoaded: true,
    selectedProviderName: 'itphx',
    selectedModelName: 'gpt-4o',
  })
  apiMock.listModelGroups.mockReset()
  apiMock.listModelGroups.mockResolvedValue({
    groups: [group()],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  apiMock.resolveModelGroup.mockReset()
  apiMock.saveModelGroup.mockReset()
  apiMock.saveModelGroup.mockResolvedValue(group())
  apiMock.updateModelGroup.mockReset()
  apiMock.updateModelGroup.mockResolvedValue(group())
  apiMock.deleteModelGroup.mockReset()
  apiMock.deleteModelGroup.mockResolvedValue(undefined)
  apiMock.getUsersDirectory.mockReset()
  apiMock.getUsersDirectory.mockRejectedValue(new Error('no users feature'))
  apiMock.getGroupsDirectory.mockReset()
  apiMock.getGroupsDirectory.mockRejectedValue(new Error('no users feature'))
  confirmMock.mockClear()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ModelGroupsPanel — список', () => {
  it('показывает displayName, бейдж стратегии и число вариантов', async () => {
    const container = await renderPanel()

    expect(container.querySelector('[data-testid="model-group-title-fast"]')?.textContent)
      .toBe('Быстрый чат')
    expect(container.querySelector('[data-testid="model-group-strategy-badge-fast"]')?.textContent)
      .toBe('By priority')
    expect(container.querySelector('[data-testid="model-group-variants-count-fast"]')?.textContent)
      .toBe('2 variants')
    // Состав — в строке под названием (подсказка/состав группы).
    expect(container.querySelector('[data-testid="model-group-variants-fast"]')?.textContent)
      .toBe('itphx/gpt-4o, local/qwen3')
  })

  it('без displayName показывает id', async () => {
    apiMock.listModelGroups.mockResolvedValue({
      groups: [group({ id: 'fallback', displayName: undefined })],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    const container = await renderPanel()

    expect(container.querySelector('[data-testid="model-group-title-fallback"]')?.textContent)
      .toBe('fallback')
  })

  it('группа с ACL помечена «ограничена», без ACL — нет', async () => {
    apiMock.listModelGroups.mockResolvedValue({
      groups: [
        group(),
        group({ id: 'closed', access: { allowRoles: ['ADMIN'], denyRoles: [], allowUsers: [], allowGroups: [] } }),
      ],
      total: 2,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    const container = await renderPanel()

    expect(container.querySelector('[data-testid="model-group-restricted-fast"]')).toBeNull()
    expect(container.querySelector('[data-testid="model-group-restricted-closed"]')).not.toBeNull()
  })

  it('пустой реестр — понятный текст вместо списка', async () => {
    apiMock.listModelGroups.mockResolvedValue({
      groups: [], total: 0, offset: 0, limit: 100, next_offset: null,
    })
    const container = await renderPanel()

    expect(container.querySelector('[data-testid="model-groups-empty"]')).not.toBeNull()
  })

  it('ошибка загрузки — role="alert" с текстом', async () => {
    apiMock.listModelGroups.mockRejectedValue(new Error('boom'))
    const container = await renderPanel()

    const alert = container.querySelector('[data-testid="model-groups-load-error"]')
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent).toContain('boom')
  })
})

describe('ModelGroupsPanel — «Проверить» (диагностика резолва)', () => {
  it('показывает живой вариант и причины отказа остальных', async () => {
    apiMock.resolveModelGroup.mockResolvedValue({
      ok: true,
      groupId: 'fast',
      total: 2,
      variant: { provider: 'local', model: 'qwen3' },
      degraded: false,
      rejections: [
        { provider: 'itphx', model: 'gpt-4o', code: 'provider_disabled', reason: 'выключен' },
        { provider: 'gone', model: 'x', code: 'model_missing', reason: 'нет в каталоге' },
      ],
    })
    const container = await renderPanel()

    await click(container, 'model-group-probe-fast')

    expect(apiMock.resolveModelGroup).toHaveBeenCalledWith('fast')
    const block = container.querySelector('[data-testid="model-group-resolution-fast"]')
    expect(block?.textContent).toContain('local/qwen3')
    // Коды причин переведены (i18n), а не показаны сырыми.
    expect(block?.textContent).toContain('provider is disabled')
    expect(block?.textContent).toContain('model is not in the catalog')
    expect(container.querySelectorAll('[data-testid^="model-group-rejection-fast-"]').length).toBe(2)
  })

  it('исчерпание — отдельный текст (не «сервер недоступен»)', async () => {
    apiMock.resolveModelGroup.mockResolvedValue({
      ok: false,
      groupId: 'fast',
      total: 1,
      degraded: false,
      rejections: [{ provider: 'a', model: 'm', code: 'access_denied', reason: 'ACL' }],
    })
    const container = await renderPanel()

    await click(container, 'model-group-probe-fast')

    const block = container.querySelector('[data-testid="model-group-resolution-fast"]')
    expect(block?.textContent).toContain('No live variants')
    expect(block?.textContent).toContain('model is not available by ACL')
    // Кнопка помечена как нажатая — понятно, чей это блок.
    expect(
      container.querySelector('[data-testid="model-group-probe-fast"]')?.getAttribute('aria-pressed'),
    ).toBe('true')
  })

  it('деградация показывается отдельной строкой', async () => {
    apiMock.resolveModelGroup.mockResolvedValue({
      ok: true,
      groupId: 'fast',
      total: 1,
      variant: { provider: 'itphx', model: 'gpt-4o' },
      degraded: true,
      rejections: [],
    })
    const container = await renderPanel()

    await click(container, 'model-group-probe-fast')

    expect(
      container.querySelector('[data-testid="model-group-resolution-fast"]')?.textContent,
    ).toContain('degraded')
  })

  it('повторный клик закрывает диагностику', async () => {
    apiMock.resolveModelGroup.mockResolvedValue({
      ok: true, groupId: 'fast', total: 1, degraded: false, rejections: [],
    })
    const container = await renderPanel()

    await click(container, 'model-group-probe-fast')
    expect(container.querySelector('[data-testid="model-group-resolution-fast"]')).not.toBeNull()

    await click(container, 'model-group-probe-fast')
    expect(container.querySelector('[data-testid="model-group-resolution-fast"]')).toBeNull()
  })
})

describe('ModelGroupsPanel — форма', () => {
  it('создание: валидный черновик уходит в POST с вариантами и ACL', async () => {
    const container = await renderPanel()

    await click(container, 'model-groups-add')
    const idInput = container.querySelector('[data-testid="model-group-id-input"]') as HTMLInputElement
    expect(idInput).toBeTruthy()
    await typeInto(idInput, 'new-group')

    // Строка варианта №1 заполняется через каскад «провайдер → модель» — здесь
    // достаточно проверить, что пустая пара не даёт отправить форму.
    await click(container, 'model-group-save')
    expect(apiMock.saveModelGroup).not.toHaveBeenCalled()
    expect(text(container)).toContain('Choose a provider')

    // Валидный вариант (первая строка) — через клик по пункту селекта.
    await selectProviderAndModel(container, 0, 'itphx', 'gpt-4o')
    await click(container, 'model-group-save')

    expect(apiMock.saveModelGroup).toHaveBeenCalledTimes(1)
    expect(apiMock.saveModelGroup.mock.calls[0]![0]).toMatchObject({
      id: 'new-group',
      enabled: true,
      strategy: 'priority',
      variants: [{ provider: 'itphx', model: 'gpt-4o' }],
    })
  })

  it('валидация: пустой slug — ошибка, запрос не уходит', async () => {
    const container = await renderPanel()

    await click(container, 'model-groups-add')
    await click(container, 'model-group-save')

    expect(apiMock.saveModelGroup).not.toHaveBeenCalled()
    expect(text(container)).toContain('Enter an identifier')
  })

  it('валидация: дубликат пары — по-строчная ошибка', async () => {
    const container = await renderPanel()

    await click(container, 'model-groups-add')
    await typeInto(
      container.querySelector('[data-testid="model-group-id-input"]') as HTMLInputElement,
      'dup',
    )
    await selectProviderAndModel(container, 0, 'itphx', 'gpt-4o')
    await click(container, 'model-group-variant-add')
    await selectProviderAndModel(container, 1, 'itphx', 'gpt-4o')
    await click(container, 'model-group-save')

    expect(apiMock.saveModelGroup).not.toHaveBeenCalled()
    expect(
      container.querySelector('[data-testid="model-group-variant-1-error"]')?.textContent,
    ).toContain('already in the group')
  })

  it('правка: id заблокирован, сохранение идёт PATCH-ем без id в теле', async () => {
    const container = await renderPanel()

    await click(container, 'model-group-edit-fast')
    const idInput = container.querySelector('[data-testid="model-group-id-input"]') as HTMLInputElement
    expect(idInput.value).toBe('fast')
    expect(idInput.disabled).toBe(true)

    await click(container, 'model-group-save')

    expect(apiMock.updateModelGroup).toHaveBeenCalledTimes(1)
    const [id, patch] = apiMock.updateModelGroup.mock.calls[0]!
    expect(id).toBe('fast')
    expect(patch).not.toHaveProperty('id')
    expect(patch).toMatchObject({ enabled: true, strategy: 'priority' })
  })

  it('секция «Доступ» переиспользует ModelAccessFields (тот же ACL, что у модели)', async () => {
    const container = await renderPanel()

    await click(container, 'model-groups-add')

    // Префикс `data-testid` секции — из общего компонента (`ModelAccessFields`).
    expect(container.querySelector('[data-testid="model-group-access"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="model-group-access-allow-role-ADMIN"]'),
    ).not.toBeNull()
  })

  it('серверный отказ по каталогу показывается в форме (роль/пара)', async () => {
    apiMock.saveModelGroup.mockRejectedValue(
      Object.assign(new Error('Модели x/y нет в каталоге'), {
        details: { field: 'variants', provider: 'x', model: 'y' },
      }),
    )
    const container = await renderPanel()

    await click(container, 'model-groups-add')
    await typeInto(
      container.querySelector('[data-testid="model-group-id-input"]') as HTMLInputElement,
      'bad',
    )
    await selectProviderAndModel(container, 0, 'itphx', 'gpt-4o')
    await click(container, 'model-group-save')

    const error = container.querySelector('[data-testid="model-groups-form-error"]')
    expect(error?.getAttribute('role')).toBe('alert')
    expect(error?.textContent).toContain('Модели x/y нет в каталоге')
    expect(error?.textContent).toContain('x/y')
  })
})

describe('ModelGroupsPanel — удаление', () => {
  it('после подтверждения удаляет и перечитывает список', async () => {
    const container = await renderPanel()

    await click(container, 'model-group-delete-fast')

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(apiMock.deleteModelGroup).toHaveBeenCalledWith('fast')
    // Перечитывание реестра после удаления (первый вызов — начальная загрузка).
    expect(apiMock.listModelGroups).toHaveBeenCalledTimes(2)
  })

  it('отказ в подтверждении — запроса нет', async () => {
    confirmMock.mockResolvedValueOnce(false)
    const container = await renderPanel()

    await click(container, 'model-group-delete-fast')

    expect(apiMock.deleteModelGroup).not.toHaveBeenCalled()
  })
})

/**
 * Выбрать провайдера и модель в строке варианта через Radix-селект.
 *
 * Селекты кита — Radix, а его список живёт в портале `document.body`. После
 * выбора список **остаётся в DOM**, поэтому искать пункт по всему документу
 * нельзя: у двух строк формы одинаковые подписи провайдеров, и второй клик
 * попал бы в пункт первой строки. Скоуп берём по `aria-controls` триггера.
 */
async function selectProviderAndModel(
  container: HTMLElement,
  index: number,
  provider: string,
  model: string,
): Promise<void> {
  await selectOption(container, `model-group-variant-${index}-provider`, provider)
  await selectOption(container, `model-group-variant-${index}-model`, model)
}

/** Открыть селект по `data-testid` триггера и выбрать пункт с подписью. */
async function selectOption(container: HTMLElement, testId: string, label: string): Promise<void> {
  const trigger = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
  expect(trigger, `триггер ${testId} не найден`).toBeTruthy()
  await act(async () => {
    trigger!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger!.click()
  })
  await act(async () => {})

  // Скоуп — список, которым управляет **этот** триггер.
  const listId = trigger!.getAttribute('aria-controls')
  const scope = (listId ? document.getElementById(listId) : null) ?? document.body
  const items = Array.from(scope.querySelectorAll('[role="option"]')) as HTMLElement[]
  const item = items.find((el) => (el.textContent ?? '').trim() === label)
  expect(
    item,
    `опция «${label}» не найдена в ${testId}: ${items.map((el) => el.textContent).join('|')}`,
  ).toBeTruthy()
  await act(async () => {
    item!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    item!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    item!.click()
  })
  await act(async () => {})
}
