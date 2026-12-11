/**
 * п.13: пикер модели в чате и проектный allowlist.
 *
 * Контракт:
 * - в сессии проекта каталог запрашивается с `?project_id=` (сервер отдаёт
 *   пересечение с `project.llm.allowedModels`) — иначе список предлагал бы пару,
 *   которую приём промпта отклонит `403 MODEL_FORBIDDEN`;
 * - кеш — **по проекту**: другой проект требует свой запрос, возврат к
 *   загруженному — нет;
 * - событие (каталог/LLM-скоуп проекта) снимает кеш: список перечитывается;
 * - выбранная пара вне allowlist объясняется плашкой в пикере.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { ModelSelector } from './ModelSelector'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { ProviderInfo } from '@/lib/api/synthApi'

vi.mock('@/lib/i18n', () => ({
  // Ключ + параметры в тексте: тест видит, что в подсказку попала именно пара.
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${Object.values(params).join(' ')}` : key,
  }),
}))

/** Каталог: в контексте проекта `p1` доступна только `on/only-p1`. */
const getModelGroups = vi.hoisted(() =>
  vi.fn(async (query?: { project_id?: string }) => {
    const models: Array<{
      id: string
      name: string
      provider: string
      enabled: boolean
      isDefault: boolean
    }> =
      query?.project_id === 'p1'
        ? [{ id: 'on/only-p1', name: 'only-p1', provider: 'on', enabled: true, isDefault: false }]
        : [
            { id: 'on/m-a', name: 'm-a', provider: 'on', enabled: true, isDefault: false },
            { id: 'on/m-b', name: 'm-b', provider: 'on', enabled: true, isDefault: false },
          ]
    return {
      groups: [
        { provider: { name: 'on', type: 'openai', icon: '', defaultModel: '' }, models },
      ],
      page: {
        models,
        total: models.length,
        offset: 0,
        limit: query?.project_id ? 500 : 100,
        next_offset: null as number | null,
      },
    }
  }),
)

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
      getModelGroups,
      listModelGroups: vi.fn(async () => ({ groups: [], total: 0, offset: 0, limit: 200, next_offset: null })),
      updateSession: vi.fn(async () => ({})),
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
  { name: 'on', type: 'openai', icon: '', url: '', model: '', enabled: true },
]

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

async function mount(sessionId = 's1'): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ModelSelector sessionId={sessionId} />)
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

async function closeMenu(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await flush()
}

/** Сессии: `s1` живёт в проекте `projectId` (сессия без проекта — `null`). */
function setSessions(projectId: string | null): void {
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: projectId, settings: {} }],
  } as never)
}

beforeEach(() => {
  mockLayout()
  getModelGroups.mockClear()
  useProvidersStore.setState({
    providers: PROVIDERS,
    models: [],
    catalogModels: [],
    catalogModelsByProject: {},
    catalogLoadingByProject: {},
    catalogLoadedByProject: {},
    catalogLoaded: false,
    catalogLoading: false,
    modelsError: null,
    modelGroups: [],
    favorites: [],
    recents: [],
    revision: 0,
    selectedProviderName: 'on',
    selectedModelName: 'm-a',
  })
  setSessions('p1')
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

describe('ModelSelector — каталог в контексте проекта (п.13)', () => {
  it('в сессии проекта каталог запрашивается с `project_id`', async () => {
    const container = await mount()
    await openMenu(container)

    expect(getModelGroups).toHaveBeenCalled()
    const queries = getModelGroups.mock.calls.map((call) => call[0] ?? {})
    expect(queries.every((query) => query.project_id === 'p1')).toBe(true)
    expect(document.body.textContent).toContain('only-p1')
  })

  it('кеш по проекту: другой проект — новый запрос, возврат к загруженному — без запроса', async () => {
    const container = await mount()
    await openMenu(container)
    const afterFirst = getModelGroups.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    await closeMenu()

    // Сессия переехала в другой проект — свой allowlist, свой каталог.
    await act(async () => {
      setSessions('p2')
    })
    await flush()
    await openMenu(container)
    const afterSecond = getModelGroups.mock.calls.length
    expect(afterSecond).toBeGreaterThan(afterFirst)
    expect(getModelGroups.mock.calls.at(-1)![0]).toEqual(
      expect.objectContaining({ project_id: 'p2' }),
    )
    await closeMenu()

    // Возврат к `p1`: каталог уже в кеше — повторного запроса нет.
    await act(async () => {
      setSessions('p1')
    })
    await flush()
    await openMenu(container)
    expect(getModelGroups.mock.calls.length).toBe(afterSecond)
  })

  it('инвалидация по событию: каталог проекта перечитывается', async () => {
    const container = await mount()
    await openMenu(container)
    const before = getModelGroups.mock.calls.length
    await closeMenu()

    // Событие шины (`models.updated`/`project.updated`) снимает кеш проекта.
    await act(async () => {
      useProvidersStore.getState().invalidateProjectCatalog('p1')
    })
    await flush()

    await openMenu(container)
    expect(getModelGroups.mock.calls.length).toBeGreaterThan(before)
    expect(getModelGroups.mock.calls.at(-1)![0]).toEqual(
      expect.objectContaining({ project_id: 'p1' }),
    )
  })

  it('сессия без проекта работает по общему каталогу (без `project_id`)', async () => {
    setSessions(null)
    const container = await mount()
    await openMenu(container)

    const queries = getModelGroups.mock.calls.map((call) => call[0] ?? {})
    expect(queries.every((query) => !('project_id' in query))).toBe(true)
    expect(document.body.textContent).toContain('m-a')
  })

  it('выбранная пара вне allowlist проекта объясняется плашкой в пикере', async () => {
    // Проект ограничили позже: в настройках сессии осталась пара `on/m-a`,
    // а каталог проекта её уже не содержит.
    const container = await mount()
    await openMenu(container)

    const notice = document.querySelector('[data-testid="model-selector-project-notice"]')
    expect(notice).toBeTruthy()
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.textContent).toContain('chat.modelControls.projectModelForbidden')
    expect(notice?.textContent).toContain('on/m-a')
  })

  it('пара из allowlist проекта плашки не получает', async () => {
    useProvidersStore.setState({ selectedModelName: 'only-p1' })
    const container = await mount()
    await openMenu(container)

    expect(document.querySelector('[data-testid="model-selector-project-notice"]')).toBeNull()
    expect(document.body.textContent).toContain('only-p1')
  })
})
