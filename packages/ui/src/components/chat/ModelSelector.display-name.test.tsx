/**
 * ModelSelector: **видимое имя модели** (`displayName`).
 *
 * `ModelConfig.name` — идентификатор модели у провайдера (уходит на провод),
 * `displayName` — подпись для человека. Правило UI: показываем `displayName`,
 * если он задан, иначе `name`; техническое имя — в подсказке и только когда оно
 * отличается от видимого (иначе тултип дублировал бы подпись).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { ModelSelector } from './ModelSelector'
import { useProvidersStore } from '@/stores/providersStore'
import type { ModelInfo, ProviderInfo } from '@/lib/api/synthApi'
import type { ModelsPage } from '@/lib/api/models'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
      getModelGroups: vi.fn(async () => ({
        groups: [],
        page: { models: [], total: 0, offset: 0, limit: 100, next_offset: null } satisfies ModelsPage,
      })),
      updateSession: vi.fn(async () => ({})),
      listModelGroups: vi.fn(async () => ({ groups: [], total: 0, offset: 0, limit: 200, next_offset: null })),
    },
  }
})

if (typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = () => {}
}
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROVIDERS: ProviderInfo[] = [
  { name: 'deepseek', type: 'openai', icon: '', url: '', model: '', enabled: true },
]

function model(name: string, displayName?: string): ModelInfo {
  return {
    id: `deepseek/${name}`,
    name,
    ...(displayName !== undefined ? { displayName } : {}),
    provider: 'deepseek',
    enabled: true,
    isDefault: false,
  }
}

const RENAMED = model('deepseek-v4.1-flash', 'DeepSeek Flash')
const PLAIN = model('deepseek-v4-pro')

const roots: Array<{ root: Root; container: HTMLElement }> = []

/**
 * Раскладка для виртуализатора: в jsdom все размеры нулевые, и строки списка
 * не рендерятся вовсе (виртуализатор считает, что вьюпорт пуст).
 */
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

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(compact = false): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ModelSelector compact={compact} />)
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

async function typeSearch(container: HTMLElement, text: string): Promise<void> {
  const input = document.body.querySelector('input[type="text"], input:not([type])') as HTMLInputElement
  expect(input).toBeTruthy()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

/** Строки тултипа из `data-title-tip-lines` (JSON-массив `{text, muted}`). */
function tooltipLines(container: HTMLElement): Array<{ text: string; muted?: boolean }> {
  const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
  const raw = trigger.getAttribute('data-title-tip-lines')
  return raw ? (JSON.parse(raw) as Array<{ text: string; muted?: boolean }>) : []
}

function setSelection(selected: ModelInfo): void {
  useProvidersStore.setState({
    providers: PROVIDERS,
    models: [RENAMED, PLAIN],
    catalogModels: [RENAMED, PLAIN],
    catalogLoaded: true,
    catalogLoading: false,
    modelsError: null,
    modelGroups: [],
    favorites: [],
    recents: [],
    selectedProviderName: selected.provider,
    selectedModelName: selected.name,
  })
}

beforeEach(() => {
  mockLayout()
  setSelection(RENAMED)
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

describe('ModelSelector: видимое имя модели (displayName)', () => {
  it('триггер показывает displayName, а не техническое имя', async () => {
    const container = await mount()
    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    expect(trigger.textContent).toContain('DeepSeek Flash')
    expect(trigger.textContent).not.toContain('deepseek-v4.1-flash')
  })

  it('compact-триггер тоже показывает displayName', async () => {
    const container = await mount(true)
    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    expect(trigger.textContent).toContain('DeepSeek Flash')
  })

  it('в подсказке — техническое имя, если оно отличается от видимого', async () => {
    const container = await mount()
    const lines = tooltipLines(container).map((line) => line.text)
    expect(lines).toContain('chat.modelControls.technicalName: deepseek-v4.1-flash')
  })

  it('без displayName подпись — техническое имя, строки «Техническое имя» нет', async () => {
    setSelection(PLAIN)
    const container = await mount()
    const trigger = container.querySelector('.model-selector-trigger') as HTMLElement
    expect(trigger.textContent).toContain('deepseek-v4-pro')
    const lines = tooltipLines(container).map((line) => line.text)
    expect(lines.some((line) => line.startsWith('chat.modelControls.technicalName'))).toBe(false)
  })

  it('строки списка показывают displayName, техническое имя — в title строки', async () => {
    const container = await mount()
    await openMenu(container)
    const row = document.body.querySelector('[data-testid="model-row-deepseek/deepseek-v4.1-flash"]') as HTMLElement
    expect(row).toBeTruthy()
    expect(row.textContent).toContain('DeepSeek Flash')
    expect(row.querySelector('[title="deepseek-v4.1-flash"]')).toBeTruthy()
  })

  it('поиск находит модель по видимому имени (displayName)', async () => {
    const container = await mount()
    await openMenu(container)
    await typeSearch(container, 'flash')
    expect(document.body.textContent).toContain('DeepSeek Flash')
  })

  it('поиск по техническому имени продолжает работать', async () => {
    const container = await mount()
    await openMenu(container)
    await typeSearch(container, 'v4-pro')
    expect(document.body.textContent).toContain('deepseek-v4-pro')
  })
})
