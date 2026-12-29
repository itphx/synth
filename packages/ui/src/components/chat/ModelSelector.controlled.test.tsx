/**
 * ModelSelector: управляемый режим (`value`/`onChange`) — для панелей, где
 * селектор задаёт значение, а не настройку сессии (проектные умолчания,
 * маршрутизация моделей).
 *
 * Контракт:
 * - значение берётся из `value` (произвольная пара, не `selectedGroupId`);
 * - выбор → только `onChange({ provider, model })`, `synthApi.updateSession`
 *   не зовётся, глобальный выбор `providersStore` не меняется;
 * - `allowClear` — пункт «не задано» в начале списка (`onChange(null)`) и
 *   действие «сбросить» в шапке;
 * - пустое значение показывает `placeholder`;
 * - секция «Балансиры» не запрашивается и не показывается;
 * - `projectId` — контекст каталога (как у сессии).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const device = vi.hoisted(() => ({ type: 'desktop' as 'desktop' | 'phone' | 'tablet' }))
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: device.type, isTouch: device.type !== 'desktop' }),
}))

const api = vi.hoisted(() => ({
  getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
  getModelGroups: vi.fn(async () => ({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null as number | null },
  })),
  listModelGroups: vi.fn(async () => ({
    groups: [{ id: 'fast', enabled: true, strategy: 'priority', variants: [{ provider: 'on', model: 'alpha' }] }],
    total: 1,
    offset: 0,
    limit: 200,
    next_offset: null,
  })),
  updateSession: vi.fn(async () => ({})),
}))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return { ...actual, synthApi: { ...actual.synthApi, ...api } }
})

if (typeof Element.prototype.scrollTo !== 'function') Element.prototype.scrollTo = () => {}
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { ModelSelector } from './ModelSelector'
import { useProvidersStore } from '@/stores/providersStore'
import type { ModelInfo, ProviderInfo } from '@/lib/api/synthApi'

const PROVIDERS: ProviderInfo[] = [
  { name: 'on', type: 'openai', icon: '', url: '', model: '', enabled: true },
]

const ALPHA: ModelInfo = {
  id: 'on/alpha',
  name: 'alpha',
  displayName: 'Альфа',
  provider: 'on',
  enabled: true,
  isDefault: false,
}

const BETA: ModelInfo = {
  id: 'on/beta',
  name: 'beta',
  provider: 'on',
  enabled: true,
  isDefault: false,
}

const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')

function mockLayout(): void {
  Element.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 560, width: 600, height: 560,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return 560 } })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return 600 } })
}

function restoreLayout(): void {
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(props: Parameters<typeof ModelSelector>[0]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ModelSelector {...props} />)
  })
  await flush()
  return container
}

async function openMenu(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
  expect(trigger).toBeTruthy()
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
  })
  await flush()
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  mockLayout()
  vi.clearAllMocks()
  device.type = 'desktop'
  useProvidersStore.setState({
    providers: PROVIDERS,
    models: [],
    catalogModels: [ALPHA, BETA],
    catalogLoaded: true,
    catalogLoading: false,
    catalogModelsByProject: {},
    catalogLoadedByProject: {},
    catalogRetryAtByProject: {},
    modelGroups: [],
    favorites: [],
    recents: [],
    loading: false,
    error: null,
    modelsError: null,
    // Глобальный выбор — «чужие» значения: управляемый режим не имеет права их трогать.
    selectedProviderName: 'stored-prov',
    selectedModelName: 'stored-model',
  })
})

afterEach(async () => {
  restoreLayout()
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ModelSelector: управляемый режим', () => {
  it('показывает видимое имя из value; выбор модели → onChange без записи в сессию и без смены стора', async () => {
    const onChange = vi.fn()
    const container = await mount({
      value: { provider: 'on', model: 'alpha' },
      onChange,
    })

    expect(container.querySelector('.model-selector-trigger')!.textContent).toContain('Альфа')

    await openMenu(container)
    const row = document.querySelector('[data-testid="model-row-on/beta"]') as HTMLElement
    expect(row).not.toBeNull()
    await click(row.firstElementChild as HTMLElement)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({ provider: 'on', model: 'beta' })
    expect(api.updateSession).not.toHaveBeenCalled()
    const state = useProvidersStore.getState()
    expect(state.selectedModelName).toBe('stored-model')
    expect(state.selectedProviderName).toBe('stored-prov')
  })

  it('allowClear: пункт «не задано» в начале списка → onChange(null), в шапке — «сбросить»', async () => {
    const onChange = vi.fn()
    const container = await mount({
      value: { provider: 'on', model: 'alpha' },
      onChange,
      allowClear: true,
    })

    await openMenu(container)
    // Действие «сбросить» вместо «сбросить на модель по умолчанию».
    expect(document.querySelector('[data-testid="models-clear"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="models-reset-default"]')).toBeNull()

    const clear = document.querySelector('[data-testid="model-selector-clear"]') as HTMLElement
    expect(clear).not.toBeNull()
    await click(clear.firstElementChild as HTMLElement)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(null)
    expect(api.updateSession).not.toHaveBeenCalled()
  })

  it('пустое значение показывает placeholder (по умолчанию «—»)', async () => {
    const custom = await mount({ value: null, onChange: vi.fn(), placeholder: 'Не задано' })
    expect(custom.querySelector('.model-selector-trigger')!.textContent).toContain('Не задано')

    const fallback = await mount({ value: null, onChange: vi.fn() })
    expect(fallback.querySelector('.model-selector-trigger')!.textContent).toContain('—')
  })

  it('секция «Балансиры» не запрашивается и не показывается', async () => {
    const container = await mount({
      value: { provider: 'on', model: 'alpha' },
      onChange: vi.fn(),
    })

    await openMenu(container)

    expect(api.listModelGroups).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('chat.modelControls.balancers')
  })

  it('мобильная ветка: список открывается листом, выбор → onChange', async () => {
    device.type = 'phone'
    const onChange = vi.fn()
    const container = await mount({
      value: { provider: 'on', model: 'alpha' },
      onChange,
    })

    await openMenu(container)
    expect(document.body.querySelector('[data-testid="mobile-menu-sheet"]')).not.toBeNull()

    const row = document.body.querySelector('[data-testid="model-row-on/beta"]') as HTMLElement | null
    expect(row).not.toBeNull()
    await click(row!.firstElementChild as HTMLElement)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({ provider: 'on', model: 'beta' })
    expect(api.updateSession).not.toHaveBeenCalled()
  })

  it('projectId — контекст каталога: запрос идёт с project_id', async () => {
    useProvidersStore.setState({
      catalogModels: [],
      catalogLoaded: false,
      catalogModelsByProject: {},
      catalogLoadedByProject: {},
    })

    const container = await mount({
      value: { provider: 'on', model: 'alpha' },
      onChange: vi.fn(),
      projectId: 'p1',
    })
    await openMenu(container)

    const calls = api.getModelGroups.mock.calls as Array<[Record<string, unknown>?]>
    expect(calls.some((call) => call[0]?.project_id === 'p1')).toBe(true)
  })
})
