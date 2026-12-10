/**
 * ModelSelector: балансиры модели-группы (ADR-156).
 *
 * Требования владельца к селекту чата:
 * - секция «Балансиры» — **одна** строка на группу (варианты не перечисляются:
 *   их выбирает движок на границе хода), после избранного/недавних и до
 *   группировки по провайдерам; в поиске фильтруется по имени/`id` группы;
 * - выбор группы и выбор явной пары **взаимоисключающие**: уходит `modelGroup`
 *   с очищенной парой либо пара с очищенным `modelGroup`;
 * - триггер показывает имя группы, а вторичной подписью — фактическую пару
 *   (`session.settings.provider/model`), которую пишет движок, либо «пара
 *   определится после первого хода».
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const api = vi.hoisted(() => ({
  getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
  getModelGroups: vi.fn(async () => ({ groups: [], page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null } })),
  listModelGroups: vi.fn(async () => ({ groups: [] as unknown[], total: 0, offset: 0, limit: 200, next_offset: null })),
  updateSession: vi.fn(async () => ({})),
}))

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ deviceType: 'desktop', isTouch: false }) }))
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
import { useSessionsStore } from '@/stores/sessionsStore'
import type { ModelGroupDoc, ModelInfo, ProviderInfo, SessionData } from '@/lib/api/synthApi'

const PROVIDERS: ProviderInfo[] = [
  { name: 'on', type: 'openai', icon: '', url: '', model: '', enabled: true },
  { name: 'gw', type: 'openai', icon: '', url: '', model: '', enabled: true },
]

function model(providerName: string, name: string): ModelInfo {
  return { id: `${providerName}/${name}`, name, provider: providerName, enabled: true, isDefault: false }
}

/** Балансир с отображаемым именем и без него (второй показывается по `id`). */
const BALANCERS: ModelGroupDoc[] = [
  {
    id: 'fast-chat',
    displayName: 'Быстрый чат',
    enabled: true,
    strategy: 'priority',
    variants: [
      { provider: 'on', model: 'alpha' },
      { provider: 'gw', model: 'alpha-x' },
    ],
  },
  {
    id: 'cheap',
    enabled: true,
    strategy: 'least_busy',
    variants: [{ provider: 'on', model: 'beta' }],
  },
]

/** jsdom не считает layout, а виртуализатор измеряет скролл-контейнер. */
const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')

function mockLayout(): void {
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    return {
      x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 560, width: 600, height: 560,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { return 560 },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() { return 600 },
  })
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

async function mount(): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ModelSelector sessionId="s1" />)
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

async function typeSearch(value: string): Promise<void> {
  const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
  expect(input).toBeTruthy()
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function click(element: Element | null): Promise<void> {
  expect(element).toBeTruthy()
  await act(async () => {
    element!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

function row(groupId: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="balancer-row-${groupId}"]`)
}

/** Сессия в сторе: настройки — единственный источник «как выбрано» в чате. */
function setSessionSettings(settings: Record<string, unknown>): void {
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'Сессия', user_id: 'u1', owner_id: 'u1', project_id: null, settings } as unknown as SessionData],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockLayout()
  api.listModelGroups.mockResolvedValue({
    groups: BALANCERS,
    total: BALANCERS.length,
    offset: 0,
    limit: 200,
    next_offset: null,
  })
  useProvidersStore.setState({
    providers: PROVIDERS,
    models: [],
    catalogModels: [model('on', 'alpha'), model('gw', 'alpha-x'), model('on', 'beta')],
    catalogLoaded: true,
    catalogLoading: false,
    modelsError: null,
    modelGroups: [],
    favorites: [],
    recents: [],
    loading: false,
    error: null,
    selectedProviderName: 'on',
    selectedModelName: 'alpha',
  })
  setSessionSettings({})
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

describe('ModelSelector: секция «Балансиры»', () => {
  it('рендерит строку группы: имя, метку «балансир» и состав в подсказке', async () => {
    const container = await mount()
    await openMenu(container)

    expect(api.listModelGroups).toHaveBeenCalled()
    expect(document.body.textContent).toContain('chat.modelControls.balancers')

    const fastChat = row('fast-chat')
    expect(fastChat).not.toBeNull()
    // Имя — `displayName`; у группы без имени — `id`.
    expect(fastChat!.textContent).toContain('Быстрый чат')
    expect(fastChat!.textContent).toContain('chat.modelControls.balancerBadge')
    expect(row('cheap')!.textContent).toContain('cheap')
    // Состав — в `title` (подсказка строки).
    expect(fastChat!.getAttribute('title')).toBe('on/alpha, gw/alpha-x')

    // Секция стоит **до** группировки по провайдерам.
    const text = document.body.textContent ?? ''
    expect(text.indexOf('chat.modelControls.balancers')).toBeLessThan(text.indexOf('alpha-x'))
  })

  it('галочка выбора — у группы из настроек сессии', async () => {
    setSessionSettings({ modelGroup: 'fast-chat' })
    const container = await mount()
    await openMenu(container)

    const selected = row('fast-chat')!
    expect(selected.querySelector('.text-primary')).not.toBeNull()
    expect(row('cheap')!.querySelector('.text-primary')).toBeNull()
  })

  it('поиск фильтрует группы по имени и по id', async () => {
    const container = await mount()
    await openMenu(container)

    await typeSearch('Быстрый')
    expect(row('fast-chat')).not.toBeNull()
    expect(row('cheap')).toBeNull()

    await typeSearch('chea')
    expect(row('fast-chat')).toBeNull()
    expect(row('cheap')).not.toBeNull()
  })
})

describe('ModelSelector: выбор балансира и обратно', () => {
  it('выбор группы → PATCH settings.modelGroup с очисткой пары', async () => {
    const container = await mount()
    await openMenu(container)

    await click(row('fast-chat'))

    expect(api.updateSession).toHaveBeenCalledWith('s1', {
      settings: { modelGroup: 'fast-chat', provider: '', model: '' },
    })
  })

  it('выбор модели после группы → явная пара с очисткой modelGroup', async () => {
    setSessionSettings({ modelGroup: 'fast-chat' })
    const container = await mount()
    await openMenu(container)

    await click(document.body.querySelector('[data-testid="model-row-gw/alpha-x"] > div'))

    expect(api.updateSession).toHaveBeenCalledWith('s1', {
      settings: { modelGroup: '', provider: 'gw', model: 'alpha-x' },
    })
  })
})

describe('ModelSelector: триггер при выбранном балансире', () => {
  it('до загрузки реестра показывает id группы, после — её имя', async () => {
    setSessionSettings({ modelGroup: 'fast-chat' })
    const container = await mount()

    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    expect(trigger.textContent).toContain('fast-chat')

    await openMenu(container)
    expect(trigger.textContent).toContain('Быстрый чат')
  })

  it('вторичная подпись — «пара определится после первого хода», пока пары нет', async () => {
    setSessionSettings({ modelGroup: 'fast-chat' })
    const container = await mount()
    await openMenu(container)

    const caption = container.querySelector('[data-testid="model-selector-group-caption"]')
    expect(caption).not.toBeNull()
    expect(caption!.textContent).toBe('chat.modelControls.groupPairPending')
    // Глобальная пара не выдаётся за фактическую.
    expect(caption!.textContent).not.toContain('on/')
  })

  it('после резолва показывает фактическую пару и состав в подсказке', async () => {
    setSessionSettings({ modelGroup: 'fast-chat' })
    const container = await mount()
    await openMenu(container)

    // Движок записал фактическую пару на границе хода.
    await act(async () => {
      setSessionSettings({ modelGroup: 'fast-chat', provider: 'gw', model: 'alpha-x' })
    })
    await flush()

    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    const caption = container.querySelector('[data-testid="model-selector-group-caption"]')
    expect(caption!.textContent).toBe('gw/alpha-x')
    expect(trigger.textContent).toContain('Быстрый чат')
    // Подсказка триггера: имя, метка, статус пары и состав группы.
    const title = trigger.getAttribute('title') ?? ''
    expect(title).toContain('Быстрый чат')
    expect(title).toContain('chat.modelControls.balancerBadge')
    expect(title).toContain('gw/alpha-x')
    expect(title).toContain('on/alpha, gw/alpha-x')
  })

  it('обычная модель в триггере — прежняя подпись, без подписи группы', async () => {
    const container = await mount()

    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    expect(trigger.textContent).toContain('alpha')
    expect(container.querySelector('[data-testid="model-selector-group-caption"]')).toBeNull()
  })
})
