import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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

import React from 'react'

const confirmMock = vi.hoisted(() => vi.fn(async (_opts?: Record<string, unknown>) => true))

vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

// Тост отказа удаления проверяем моком уведомлений (react-toastify в тесте не
// нужен) — так же, как это делают остальные тесты панелей настроек.
const notifyMock = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: notifyMock }),
}))

const apiMock = vi.hoisted(() => ({
  getModels: vi.fn(),
  /**
   * Страница каталога моделей: группы + пагинация (ADR-095, C1).
   * Мок имитирует сервер: поиск/фильтры применяются к составу страницы,
   * ответ — `{groups, page:{models,total,offset,limit,next_offset}}`.
   */
  getModelGroups: vi.fn(async (query?: { search?: string; provider?: string; enabled?: boolean; offset?: number }) => {
    const groups = (await apiMock.getModels(query)) as Array<{
      provider: { name: string }
      models: Array<{
        id: string
        name: string
        provider: string
        enabled: boolean
        displayName?: string
      }>
    }>
    const search = query?.search?.trim().toLowerCase()
    const filtered = groups
      .map((g) => ({
        ...g,
        models: g.models.filter((m) => {
          if (query?.provider && m.provider !== query.provider) return false
          if (query?.enabled === true && !m.enabled) return false
          if (!search) return true
          // Сервер ищет подстрокой по id/имени/провайдеру **и** по отображаемому
          // имени (иначе модель, подписанная для человека, не находится).
          return (
            m.name.toLowerCase().includes(search) ||
            (m.displayName ?? '').toLowerCase().includes(search) ||
            m.id.toLowerCase().includes(search) ||
            m.provider.toLowerCase().includes(search)
          )
        }),
      }))
      .filter((g) => g.models.length > 0)
    const models = filtered.flatMap((g) => g.models)
    return {
      groups: filtered,
      page: { models, total: models.length, offset: 0, limit: 100, next_offset: null as number | null },
    }
  }),
  getDefaultModel: vi.fn(async (): Promise<{
    defaultModel: { provider: string; model: string } | null
    isOverridden: boolean
    defaults: { provider: string; model: string } | null
  }> => ({ defaultModel: null, isOverridden: false, defaults: null })),
  setDefaultModel: vi.fn(async (pair: { provider: string; model: string }) => ({ defaultModel: pair })),
  resetDefaultModel: vi.fn(async () => ({ status: 'restored', defaultModel: null, isOverridden: false, defaults: null })),
  fetchModels: vi.fn(async (): Promise<{
    fetched: number
    new: number
    enriched: number
    priced?: number
    limited?: number
    skipped_removed?: number
    removed?: number
    removed_ids?: string[]
    skipped_in_use?: string[]
    errors?: string[]
    error_details?: Array<{ provider: string; kind: string; status?: number; message: string }>
  }> => ({ fetched: 0, new: 0, enriched: 0 })),
  saveModel: vi.fn(async (_data: Record<string, unknown>) => ({})),
  // Правка модели — `PATCH /models/:id` (только изменённые поля).
  updateModel: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({})),
  deleteModel: vi.fn(async (_id: string, _opts?: { force?: boolean }) => undefined),
  // Массовое обновление каталога (`POST /models/bulk`) — один вызов на действие.
  bulkUpdateModels: vi.fn(async (_ids: string[], _patch: Record<string, unknown>) => ({
    updated: 0,
    ids: [] as string[],
    skipped: [] as Array<{ id: string; reason: string }>,
  })),
  // Признаки инстанса (`GET /api/v2/meta`): без `features.users` каталогов
  // пользователей/групп нет — ACL вводит id вручную (fail-closed).
  getInstanceCapabilities: vi.fn(async () => ({
    messageModel: 2,
    eventSeq: true,
    replay: true,
    version: '0.13.9',
    features: { users: false } as Record<string, boolean>,
  })),
  getDirectory: vi.fn(async () => ({
    users: [] as Array<{ id: string; username: string; display_name: string | null }>,
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null as number | null,
  })),
  getGroupsDirectory: vi.fn(async () => ({
    groups: [] as Array<{ name: string }>,
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null as number | null,
  })),
}))

// Мок должен сохранять прочие экспорты модуля (`mergeModelGroups` нужен
// автоподгрузке страниц), иначе реальный код получает `undefined`.
vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return { ...actual, synthApi: apiMock }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useProvidersStore } from '@/stores/providersStore'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { ModelsPanel } from './ModelsPanel'

/**
 * Базовая реализация мока "сервера" каталога (поиск/фильтры/страницы). Нужна,
 * чтобы вернуть её там, где предыдущий блок тестов подменил её через
 * `mockImplementation` (`vi.clearAllMocks()` реализацию не снимает).
 */
const defaultGetModelGroups = apiMock.getModelGroups.getMockImplementation()

// Radix Popover внутри использует floating-ui/ResizeObserver — в jsdom его нет.
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

// jsdom не считает layout (offsetHeight/offsetWidth = 0), а виртуализатор
// измеряет именно их; getBoundingClientRect мокаем тем же значением для
// позиционирования/совместимости. Высота скролл-контейнера ~560 → в окне
// рендерится первая порция строк, а не весь список.
const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')

// Скролл-контейнер списка моделей — тело панели настроек (ADR-072: один
// вертикальный скролл, у таблицы своего скролла нет). Виртуализатор меряет
// именно его, поэтому телу панели в mock достаётся высота окна (560).
const isScroller = (el: Element) => (el as HTMLElement).classList?.contains('settings-scroll-container')
const mockWidth = (el: Element) => (isScroller(el) ? 800 : 600)
const mockHeight = (el: Element) => (isScroller(el) ? 560 : 33)

function mockLayout() {
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    const width = mockWidth(this)
    const height = mockHeight(this)
    return {
      x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return mockHeight(this) },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) { return mockWidth(this) },
  })
}

function restoreLayout() {
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
}

/** Установить значение управляемого контрола так, как это делает человек. */
async function typeIntoField(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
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

async function renderPanel(opts: { showAdvanced?: boolean } = {}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({
    settingsShowAdvanced: opts.showAdvanced ?? true,
    settingsFocus: null,
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ModelsPanel />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  mockLayout()
  // Кэш стора обнуляем: панель показывает его сразу (cache-first) и иначе
  // протекал бы между тестами.
  useProvidersStore.setState({
    providers: [],
    modelGroups: [],
    models: [],
    selectedProviderName: null,
    selectedModelName: null,
  })
  // Кэш `/meta` (60 с) живёт на уровне модуля: между тестами его сбрасываем.
  useInstanceCapabilitiesStore.getState().resetForTests()
  apiMock.getModels.mockResolvedValue([
    {
      provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
      models: [
        {
          id: 'itphx/m1',
          name: 'm1',
          provider: 'itphx',
          enabled: true,
          isDefault: false,
          input_price: 3.28,
          output_price: 1.5,
          cache_read_price: 0.1,
          cache_write_price: 0.2,
          currency: 'USD',
        },
      ],
    },
  ])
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
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('ModelsPanel: валюта цен и инлайн-инпуты', () => {
  it('value числовых инпутов цен — сырое число без символа валюты (регрессия warning)', async () => {
    const container = await renderPanel()
    const inputs = (['in', 'out', 'cr', 'cw'] as const).map(
      (placeholder) => container.querySelector(`input[placeholder="${placeholder}"]`) as HTMLInputElement,
    )
    expect(inputs.every(Boolean)).toBe(true)
    expect(inputs.map((i) => i.value)).toEqual(['3.28', '1.5', '0.1', '0.2'])
    for (const input of inputs) {
      expect(input.value).not.toContain('$')
      expect(input.value).not.toContain('₽')
      expect(input.value).not.toContain('¥')
    }
  })

  it('кнопка валюты открывает поповер и сохраняет выбранную валюту через POST /models', async () => {
    const container = await renderPanel()
    const trigger = container.querySelector('button[aria-label="Price currency"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()

    await act(async () => {
      trigger.click()
    })
    const rubOption = [...document.body.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Ruble'),
    ) as HTMLButtonElement | undefined
    expect(rubOption).toBeTruthy()

    await act(async () => {
      rubOption!.click()
    })
    await act(async () => {})

    expect(apiMock.saveModel).toHaveBeenCalledWith({
      id: 'itphx/m1',
      currency: 'RUB',
    })
  })

  it('символ валюты кнопки наследуется от провайдера, если у модели не задан', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'RUB' },
        models: [
          { id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false },
        ],
      },
    ])
    const container = await renderPanel()
    const trigger = container.querySelector('button[aria-label="Price currency"]') as HTMLButtonElement
    expect(trigger.textContent).toContain('₽')
  })

  it('очистка поля цены отправляет null (сброс), а не пропускает поле', async () => {
    const container = await renderPanel()
    const input = container.querySelector('input[placeholder="in"]') as HTMLInputElement
    expect(input.value).toBe('3.28')

    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // updatePriceField сохраняет с debounce 500 мс.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 650))
    })

    expect(apiMock.saveModel).toHaveBeenCalledWith({
      id: 'itphx/m1',
      input_price: null,
    })
  })
})

describe('ModelsPanel: виртуализация списка и сворачивание крупных групп', () => {
  it('группа >50 моделей стартует свёрнутой, после раскрытия рендерится виртуальное окно', async () => {
    const models = Array.from({ length: 60 }, (_, i) => ({
      id: `big/m${i}`,
      name: `big-model-${i}`,
      provider: 'big',
      enabled: true,
      isDefault: false,
    }))
    apiMock.getModels.mockResolvedValue([
      { provider: { name: 'big', type: 'openai', icon: '', defaultModel: '' }, models },
    ])

    const container = await renderPanel()
    // Свёрнутая группа: строк моделей в DOM нет.
    expect(container.textContent).not.toContain('big-model-0')

    const toggle = container.querySelector('button[aria-label="big"]') as HTMLButtonElement
    expect(toggle).toBeTruthy()
    await act(async () => {
      toggle.click()
    })

    // Рендерится первая порция виртуального окна, а не все 60 строк.
    expect(container.textContent).toContain('big-model-0')
    const rowCount = container.querySelectorAll('input[placeholder="in"]').length
    expect(rowCount).toBeGreaterThan(0)
    expect(rowCount).toBeLessThan(60)
    expect(container.textContent).not.toContain('big-model-59')
    // Порционной кнопки «Показать ещё» больше нет.
    expect(container.querySelector('[data-testid="models-show-more-big"]')).toBeNull()
    // Полный список живёт в скролле: виртуальный слой выше окна > 1000px.
    const virtualList = container.querySelector('[data-testid="models-virtual-list"]') as HTMLDivElement
    expect(virtualList).toBeTruthy()
    expect(parseFloat(virtualList.style.height)).toBeGreaterThan(1000)
  })

  it('небольшая группа остаётся раскрытой', async () => {
    const container = await renderPanel()
    expect(container.querySelector('input[placeholder="in"]')).toBeTruthy()
  })

  it('крупная группа из кэша стора свёрнута уже в первом коммите (без эффекта)', async () => {
    const bigModels = Array.from({ length: 120 }, (_, i) => ({
      id: `cached/m${i}`,
      name: `cached-model-${i}`,
      provider: 'cached',
      enabled: true,
      isDefault: false,
    }))
    useProvidersStore.setState({
      modelGroups: [
        { provider: { name: 'cached', type: 'openai', icon: '', defaultModel: '' }, models: bigModels },
      ],
    })
    // Загрузка не завершается: проверяем именно первый коммит из кэша стора.
    apiMock.getModels.mockReturnValue(new Promise(() => {}))

    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    useUIStore.setState({ settingsShowAdvanced: true, settingsFocus: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })

    // Layout-эффект соседа выполняется после мутаций DOM первого коммита,
    // но до пассивных эффектов панели — видно, что реально попало на кадр.
    const rowCounts: number[] = []
    const Probe = () => {
      useLayoutEffect(() => {
        rowCounts.push(container.querySelectorAll('input[placeholder="in"]').length)
      })
      return null
    }

    await act(async () => {
      root.render(
        <I18nProvider>
          <ModelsPanel />
          <Probe />
        </I18nProvider>,
      )
    })

    expect(rowCounts[0]).toBe(0)
    // Заголовок группы при этом на месте — группа скрыта, а не потеряна.
    expect(container.textContent).toContain('cached')
  })
})

describe('ModelsPanel: модель по умолчанию', () => {
  it('показывает пару и активную кнопку сброса только при override', async () => {
    apiMock.getDefaultModel.mockResolvedValueOnce({
      defaultModel: { provider: 'itphx', model: 'm1' },
      isOverridden: true,
      defaults: null,
    })
    const container = await renderPanel()

    const providerTrigger = container.querySelector('[data-testid="default-model-provider"]')
    const modelTrigger = container.querySelector('[data-testid="default-model-model"]')
    expect(providerTrigger).toBeTruthy()
    expect(modelTrigger).toBeTruthy()
    expect(providerTrigger!.textContent).toContain('itphx')
    expect(modelTrigger!.textContent).toContain('m1')

    const reset = container.querySelector('[data-testid="default-model-reset"]') as HTMLButtonElement
    expect(reset).toBeTruthy()
    expect(reset.disabled).toBe(false)
  })

  it('сброс пары вызывает DELETE /settings/default-model', async () => {
    apiMock.getDefaultModel.mockResolvedValueOnce({
      defaultModel: { provider: 'itphx', model: 'm1' },
      isOverridden: true,
      defaults: null,
    })
    const container = await renderPanel()
    const reset = container.querySelector('[data-testid="default-model-reset"]') as HTMLButtonElement
    await act(async () => {
      reset.click()
    })
    await act(async () => {})
    expect(apiMock.resetDefaultModel).toHaveBeenCalled()
  })

  it('пушпин строки ставит пару через setDefaultModel', async () => {
    const container = await renderPanel()
    const pin = container.querySelector('button[aria-label="Make default model"]') as HTMLButtonElement
    expect(pin).toBeTruthy()
    await act(async () => {
      pin.click()
    })
    await act(async () => {})
    expect(apiMock.setDefaultModel).toHaveBeenCalledWith({ provider: 'itphx', model: 'm1' })
  })

  it('у выключенной модели пушпин disabled и не назначает её по умолчанию', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          { id: 'itphx/off', name: 'off', provider: 'itphx', enabled: false, isDefault: false },
        ],
      },
    ])
    const container = await renderPanel()

    const pin = container.querySelector(
      'button[aria-label="Enable the model before making it the default"]',
    ) as HTMLButtonElement | null
    expect(pin).toBeTruthy()
    expect(pin!.disabled).toBe(true)

    await act(async () => {
      pin!.click()
    })
    await act(async () => {})
    expect(apiMock.setDefaultModel).not.toHaveBeenCalled()
  })
})

describe('ModelsPanel: базовые элементы (поиск, добавление) и один скролл', () => {
  it('поиск и «Добавить модель» видны без раскрытия дополнительных настроек', async () => {
    const container = await renderPanel({ showAdvanced: false })

    expect(container.querySelector('#models-search')).toBeTruthy()
    expect(container.querySelector('[data-testid="models-add-button"]')).toBeTruthy()
    // Дополнительные фильтры — под тумблером.
    expect(container.querySelector('[data-settings-section="models-filters-advanced"]')).toBeNull()
  })

  it('кнопка раскрытия дополнительных настроек — в шапке панели, до таблицы', async () => {
    const container = await renderPanel({ showAdvanced: false })

    const reveal = container.querySelector(
      '[data-testid="settings-advanced-reveal"]',
    ) as HTMLButtonElement
    expect(reveal).toBeTruthy()
    const header = container.querySelector('header') as HTMLElement
    expect(header.contains(reveal)).toBe(true)

    const table = container.querySelector('[data-testid="models-scroll"]') as HTMLElement
    expect(
      reveal.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('раскрытие дополнительных настроек открывает фильтры списка', async () => {
    const container = await renderPanel({ showAdvanced: false })
    const reveal = container.querySelector(
      '[data-testid="settings-advanced-reveal"]',
    ) as HTMLButtonElement

    await act(async () => {
      reveal.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(container.querySelector('[data-settings-section="models-filters-advanced"]')).toBeTruthy()
  })

  it('таблица — последний элемент тела панели и не создаёт второго скролла', async () => {
    const container = await renderPanel()

    const table = container.querySelector('[data-testid="models-scroll"]') as HTMLElement
    expect(table).toBeTruthy()
    // У таблицы нет собственного скролл-контейнера (ADR-072: скроллится тело).
    expect(table.className).not.toContain('overflow-auto')
    expect(table.className).not.toContain('overflow-y-')
    expect(table.className).not.toContain('max-h-')

    const body = container.querySelector('.settings-scroll-container') as HTMLElement
    const content = body.firstElementChild as HTMLElement
    expect(content.lastElementChild).toBe(table)
  })

  it('таблица виртуализируется: в DOM только окно строк, а не весь список', async () => {
    const models = Array.from({ length: 200 }, (_, i) => ({
      id: `virt/m${i}`,
      name: `virt-model-${i}`,
      provider: 'virt',
      enabled: true,
      isDefault: false,
    }))
    apiMock.getModels.mockResolvedValue([
      { provider: { name: 'virt', type: 'openai', icon: '', defaultModel: '' }, models },
    ])

    const container = await renderPanel()
    // Крупная группа свёрнута — раскрываем её.
    const toggle = container.querySelector('button[aria-label="virt"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })

    const rowCount = container.querySelectorAll('input[placeholder="in"]').length
    expect(rowCount).toBeGreaterThan(0)
    expect(rowCount).toBeLessThan(200)
  })
})

describe('ModelsPanel: телефон — карточка вместо таблицы', () => {
  const originalMatchMedia = window.matchMedia

  /** Эмулируем зону «телефон» (≤768px) для `useDevice`/`useMediaQuery`. */
  const mockPhoneViewport = () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 768px'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  }

  afterEach(() => {
    window.matchMedia = originalMatchMedia
  })

  it('строка перестраивается в карточку: все поля и все действия доступны', async () => {
    mockPhoneViewport()
    const container = await renderPanel()

    // Фиксированной ширины таблицы на телефоне нет — карточка тянется по месту.
    const table = container.querySelector('[data-testid="models-scroll"]') as HTMLElement
    const tableBody = table.firstElementChild as HTMLElement
    expect(tableBody.className).not.toContain('min-w-[35rem]')

    // Строка — карточка (колонка), а не строка таблицы.
    const card = [...container.querySelectorAll('[data-testid="models-virtual-list"] [data-index] > div')]
      .find((el) => el.querySelector('input[placeholder="in"]')) as HTMLElement
    expect(card).toBeTruthy()
    expect(card.className).toContain('flex-col')

    // Контекст и все четыре цены — на месте.
    expect(container.querySelector('input[type="number"]')).toBeTruthy()
    for (const placeholder of ['in', 'out', 'cr', 'cw']) {
      expect(container.querySelector(`input[placeholder="${placeholder}"]`)).toBeTruthy()
    }
    // Подписи полей (смысл цены без тултипа) и тумблер включения.
    expect(container.textContent).toContain('Context')
    expect(container.textContent).toContain('Prices /1M')
    expect(container.textContent).toContain('ON')
    // Действия строки: «по умолчанию» (пушпин) и удаление.
    expect(container.querySelector('button[aria-label="Make default model"]')).toBeTruthy()
    const del = container.querySelector('button[aria-label="Delete model"]') as HTMLElement
    expect(del).toBeTruthy()
    // Touch-таргет ≥40px (ADR-044, --control-height-touch).
    expect(del.className).toContain('control-height-touch')
  })

  it('на телефоне шапка — компактная легенда, горизонтального скролла нет', async () => {
    mockPhoneViewport()
    const container = await renderPanel()

    const table = container.querySelector('[data-testid="models-scroll"]') as HTMLElement
    // У таблицы и её содержимого нет ни собственного скролла, ни overflow.
    expect(table.className).not.toContain('overflow')
    expect(table.firstElementChild!.className).not.toContain('overflow')
    // Шапка колонок остаётся sticky и перечисляет поля карточки.
    const header = table.querySelector('div.sticky') as HTMLElement
    expect(header).toBeTruthy()
    expect(header.className).toContain('sticky')
    expect(header.textContent).toContain('Model')
    expect(header.textContent).toContain('Context')
    expect(header.textContent).toContain('Prices /1M')
  })

  it('на десктопе раскладка не меняется: та же таблица с фиксированной шириной', async () => {
    const container = await renderPanel()

    const table = container.querySelector('[data-testid="models-scroll"]') as HTMLElement
    const tableBody = table.firstElementChild as HTMLElement
    expect(tableBody.className).toContain('min-w-[35rem]')

    // Строка — обычная строка таблицы (не карточка).
    const row = [...container.querySelectorAll('[data-testid="models-virtual-list"] [data-index] > div')]
      .find((el) => el.querySelector('input[placeholder="in"]')) as HTMLElement
    expect(row).toBeTruthy()
    expect(row.className).toContain('flex')
    expect(row.className).not.toContain('flex-col')
    // Шапка — прежние шесть колонок; чекбокс «выбрать все» живёт **внутри**
    // колонки «Модель» (счётчик проверяем по прямым ячейкам шапки).
    const header = table.querySelector('div.sticky') as HTMLElement
    expect(header.className).toContain('px-4')
    expect(header.querySelectorAll(':scope > span').length).toBe(6)
    expect(header.querySelector('[data-testid="models-select-all"]')).toBeTruthy()
  })
})

describe('ModelsPanel: глобальный поиск по названию', () => {
  /** Установить значение управляемого input так, как это делает пользователь. */
  const typeInto = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {})
    // Поиск уходит на сервер с задержкой (debounce 300 мс) — ждём ответа.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400))
    })
  }

  beforeEach(() => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'alpha', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          { id: 'alpha/qwen', name: 'qwen-2.5', provider: 'alpha', enabled: true, isDefault: false },
          { id: 'alpha/llama', name: 'llama-3', provider: 'alpha', enabled: true, isDefault: false },
        ],
      },
      {
        provider: { name: 'beta', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          { id: 'beta/qwen-coder', name: 'qwen-coder', provider: 'beta', enabled: true, isDefault: false },
          { id: 'beta/mistral', name: 'mistral', provider: 'beta', enabled: true, isDefault: false },
        ],
      },
    ])
  })

  it('фильтрует по подстроке, раскрывает группы и показывает «shown из total»', async () => {
    const container = await renderPanel()
    expect(container.textContent).toContain('qwen-2.5')
    expect(container.textContent).toContain('llama-3')
    expect(container.textContent).toContain('mistral')

    const search = container.querySelector('#models-search') as HTMLInputElement
    expect(search).toBeTruthy()
    await typeInto(search, 'QWEN')

    // Обе группы имеют совпадения — обе видны, несовпавшие модели скрыты.
    expect(container.textContent).toContain('qwen-2.5')
    expect(container.textContent).toContain('qwen-coder')
    expect(container.textContent).not.toContain('llama-3')
    expect(container.textContent).not.toContain('mistral')
    // Счётчик в заголовке группы — число моделей в ней (поиск на сервере).
    expect(container.textContent).toContain('(1 models)')

    // Очистка поиска возвращает полный список.
    await typeInto(search, '')
    expect(container.textContent).toContain('llama-3')
    expect(container.textContent).toContain('mistral')
  })

  it('пустой результат поиска показывает сообщение с запросом', async () => {
    const container = await renderPanel()
    const search = container.querySelector('#models-search') as HTMLInputElement
    await typeInto(search, 'zzz')

    expect(container.textContent).toContain('No models match “zzz”')
    expect(container.querySelector('[data-testid="models-scroll"]')).toBeNull()
  })
})

describe('ModelsPanel: расширенные параметры (совместимость)', () => {
  async function openAddForm(container: HTMLElement) {
    const add = container.querySelector('[data-testid="models-add-button"]') as HTMLButtonElement
    expect(add).toBeTruthy()
    await act(async () => {
      add.click()
    })
  }

  async function openEditForm(container: HTMLElement) {
    const edit = container.querySelector('button[aria-label="Edit model"]') as HTMLButtonElement | null
    expect(edit).toBeTruthy()
    await act(async () => {
      edit!.click()
    })
  }

  async function toggleCompatibility(container: HTMLElement) {
    const toggle = container.querySelector('[data-testid="compatibility-toggle"]') as HTMLElement
    expect(toggle).toBeTruthy()
    await act(async () => {
      toggle.click()
    })
  }

  async function pickOption(container: HTMLElement, triggerTestId: string, optionText: string) {
    const trigger = container.querySelector(`[data-testid="${triggerTestId}"]`) as HTMLElement | null
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger!.click()
    })
    const option = [...document.body.querySelectorAll('[role="option"]')].find((o) =>
      (o.textContent ?? '').trim() === optionText,
    ) as HTMLElement | undefined
    expect(option).toBeTruthy()
    await act(async () => {
      option!.click()
    })
    await act(async () => {})
  }

  async function save(container: HTMLElement) {
    const saveButton = container.querySelector('[data-testid="model-add-save"]') as HTMLButtonElement
    expect(saveButton).toBeTruthy()
    await act(async () => {
      saveButton.click()
    })
    await act(async () => {})
  }

  function lastSavedBody(): Record<string, unknown> {
    const call = apiMock.saveModel.mock.calls.at(-1)
    expect(call).toBeTruthy()
    return call![0] as Record<string, unknown>
  }

  /** Тело последнего `PATCH /models/:id` (правка формы идёт им, не `POST`). */
  function lastPatchedBody(): Record<string, unknown> {
    const call = apiMock.updateModel.mock.calls.at(-1)
    expect(call).toBeTruthy()
    return call![1] as Record<string, unknown>
  }

  it('создание модели уходит POST /models с displayName и комментарием', async () => {
    // Провайдер в списке формы берётся из стора (каталог `GET /providers`).
    useProvidersStore.setState({
      providers: [
        { name: 'itphx', type: 'openai', icon: '', url: '', model: '', enabled: true },
      ],
    })
    const container = await renderPanel()
    await openAddForm(container)

    // Селект внутри формы модели: в панели есть ещё один «Provider» (модель по
    // умолчанию), поэтому ищем в секции формы.
    const providerTrigger = container.querySelector(
      '[data-settings-section="models-add-manual"] [aria-label="Provider"]',
    ) as HTMLElement
    expect(providerTrigger).toBeTruthy()
    await act(async () => {
      providerTrigger.click()
    })
    const providerOption = [...document.body.querySelectorAll('[role="option"]')].find(
      (o) => (o.textContent ?? '').trim() === 'itphx',
    ) as HTMLElement | undefined
    expect(providerOption).toBeTruthy()
    await act(async () => {
      providerOption!.click()
    })
    await act(async () => {})

    await typeIntoField(
      container.querySelector('input[placeholder="gpt-4o"]') as HTMLInputElement,
      'm-new',
    )
    await typeIntoField(
      container.querySelector('[data-testid="model-display-name-input"]') as HTMLInputElement,
      'New model',
    )
    await typeIntoField(
      container.querySelector('[data-testid="model-description-input"]') as HTMLTextAreaElement,
      'a comment',
    )
    await save(container)

    const body = lastSavedBody()
    expect(body.id).toBe('itphx/m-new')
    expect(body.display_name).toBe('New model')
    expect(body.description).toBe('a comment')
    // Создание — именно POST (upsert), PATCH — только правка.
    expect(apiMock.updateModel).not.toHaveBeenCalled()
  })

  it('в форме создания блок свёрнут, в форме редактирования сохранённой модели — раскрыт', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'm1',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            compatibility: { reasoningField: 'reasoning', supportsToolChoice: false },
          },
        ],
      },
    ])
    const container = await renderPanel()

    await openAddForm(container)
    expect(container.querySelector('[data-testid="compatibility-panel"]')).toBeNull()
    expect(container.textContent).toContain('Advanced options')

    await act(async () => {
      (container.querySelector('[data-testid="model-add-cancel"]') as HTMLButtonElement).click()
    })

    await openEditForm(container)
    expect(container.querySelector('[data-testid="compatibility-panel"]')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="compatibility-reasoning-field"]')!.textContent,
    ).toContain('reasoning')
    expect(
      container.querySelector('[data-testid="compatibility-supports-tool-choice"]')!.textContent,
    ).toContain('No')
  })

  it('tri-state в редактировании: «Нет» уходит явным false', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await toggleCompatibility(container)
    await pickOption(container, 'compatibility-require-reasoning', 'No')
    await save(container)

    expect(lastPatchedBody().compatibility).toEqual({ requireReasoning: false })
  })

  it('всё «авто» в редактировании без сохранённых параметров → запроса нет', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await save(container)

    // Форма ничего не меняла — PATCH не отправляется (иначе писался бы пустой
    // патч), а `POST` (upsert всей записи) для правки больше не используется.
    expect('compatibility' in (apiMock.updateModel.mock.calls.at(-1)?.[1] ?? {})).toBe(false)
    expect(apiMock.saveModel).not.toHaveBeenCalled()
  })

  it('очистка у модели с сохранёнными параметрами отправляет compatibility: null', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'm1',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            compatibility: { requireReasoning: true },
          },
        ],
      },
    ])
    const container = await renderPanel()
    await openEditForm(container)
    await pickOption(container, 'compatibility-require-reasoning', 'Auto')
    await save(container)

    expect('compatibility' in lastPatchedBody()).toBe(true)
    expect(lastPatchedBody().compatibility).toBeNull()
  })

  it('в списке модель с сохранёнными параметрами помечена бейджем', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'm1',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            compatibility: { streamUsage: false },
          },
        ],
      },
    ])
    const container = await renderPanel()
    expect(container.querySelector('[data-testid="model-compatibility-badge"]')).toBeTruthy()
  })

  it('контролы нативных видео/аудио есть в блоке расширенных параметров', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await toggleCompatibility(container)

    expect(container.querySelector('[data-testid="compatibility-supports-native-video"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="compatibility-native-audio-formats"]')).toBeTruthy()
    // Мульти-селект форматов — только в режиме «Set list».
    expect(container.querySelector('[data-testid="compatibility-native-audio-format-wav"]')).toBeNull()
  })

  it('явный «No» по нативному видео уходит false, а не схлопывается в «Auto»', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await toggleCompatibility(container)

    await pickOption(container, 'compatibility-supports-native-video', 'No')
    await save(container)

    expect(lastPatchedBody().compatibility).toEqual({ supportsNativeVideo: false })
  })

  it('явный список нативных форматов аудио уходит массивом', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await toggleCompatibility(container)

    await pickOption(container, 'compatibility-native-audio-formats', 'Set list')
    const chip = container.querySelector('[data-testid="compatibility-native-audio-format-wav"]') as HTMLElement
    expect(chip).toBeTruthy()
    await act(async () => {
      chip.click()
    })
    await save(container)

    expect(lastPatchedBody().compatibility).toEqual({ nativeAudioFormats: ['wav'] })
  })

  it('«Not accepted natively» уходит пустым списком, а не «Auto»', async () => {
    const container = await renderPanel()
    await openEditForm(container)
    await toggleCompatibility(container)

    await pickOption(container, 'compatibility-native-audio-formats', 'Not accepted natively')
    await save(container)

    expect(lastPatchedBody().compatibility).toEqual({ nativeAudioFormats: [] })
  })

  it('сохранённые нативные параметры раскрываются в контролах', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'm1',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            compatibility: { supportsNativeVideo: false, nativeAudioFormats: ['wav'] },
          },
        ],
      },
    ])
    const container = await renderPanel()
    await openEditForm(container)

    expect(
      container.querySelector('[data-testid="compatibility-supports-native-video"]')!.textContent,
    ).toContain('No')
    const chip = container.querySelector('[data-testid="compatibility-native-audio-format-wav"]') as HTMLElement
    expect(chip).toBeTruthy()
    expect(chip.getAttribute('aria-pressed')).toBe('true')

    await save(container)
    expect(lastPatchedBody().compatibility).toEqual({
      supportsNativeVideo: false,
      nativeAudioFormats: ['wav'],
    })
  })
})

describe('ModelsPanel: автоподгрузка страниц при скролле', () => {
  type ObservedCallback = (entries: IntersectionObserverEntry[], observer: IntersectionObserver) => void
  const originalIO = (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver
  const observers: Array<{ callback: ObservedCallback; disconnect: () => void; trigger: () => void }> = []

  class FakeIntersectionObserver {
    root: Element | null = null
    rootMargin = ''
    thresholds: number[] = []
    private disconnected = false
    constructor(
      private callback: ObservedCallback,
      _options?: IntersectionObserverInit,
    ) {
      observers.push({
        callback,
        disconnect: () => { this.disconnected = true },
        trigger: () => this.trigger(),
      })
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { this.disconnected = true }
    takeRecords(): IntersectionObserverEntry[] { return [] }
    /** Тест сам «прокручивает» список до sentinel. */
    trigger(): void {
      if (this.disconnected) return
      this.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      )
    }
  }

  beforeEach(() => {
    observers.length = 0
    ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
      FakeIntersectionObserver
  })

  afterEach(() => {
    if (originalIO === undefined) {
      delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver
    } else {
      ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = originalIO
    }
  })

  it('sentinel догружает следующую страницу, кнопки «Показать ещё» нет', async () => {
    const pageModel = (name: string) => ({
      id: `itphx/${name}`,
      name,
      provider: 'itphx',
      enabled: true,
      isDefault: false,
    })
    apiMock.getModelGroups.mockImplementation(async (query?: { offset?: number }) => {
      const offset = query?.offset ?? 0
      const models = offset === 0 ? [pageModel('page-one')] : [pageModel('page-two')]
      return {
        groups: [
          {
            provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
            models,
          },
        ],
        page: {
          models,
          total: 2,
          offset,
          limit: 100,
          next_offset: (offset === 0 ? 1 : null) as number | null,
        },
      }
    })

    const container = await renderPanel()

    expect(container.textContent).toContain('page-one')
    // Старой кнопки догрузки больше нет — только sentinel.
    expect(container.querySelector('[data-testid="models-load-more"]')).toBeNull()
    expect(container.querySelector('[data-testid="models-auto-load-sentinel"]')).toBeTruthy()
    expect(observers.length).toBeGreaterThan(0)

    await act(async () => {
      observers.at(-1)!.trigger()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(apiMock.getModelGroups).toHaveBeenCalledWith(expect.objectContaining({ offset: 1 }))
    const names = useProvidersStore
      .getState()
      .modelGroups.flatMap((group) => group.models.map((m) => m.name))
    expect(names).toContain('page-two')
    // Последняя страница — sentinel больше не нужен.
    expect(container.querySelector('[data-testid="models-auto-load-sentinel"]')).toBeNull()
  })
})

describe('ModelsPanel: отображаемое имя и комментарий', () => {
  /**
   * Стандартная реализация «сервера» каталога: `vi.clearAllMocks()` в общем
   * `afterEach` не возвращает `mockImplementation`, а блок автоподгрузки его
   * переопределяет — в своих блоках возвращаем базовую.
   */
  const restoreServerSearch = () => {
    apiMock.getModelGroups.mockImplementation(defaultGetModelGroups!)
  }

  /** Установить значение управляемого контрола так, как это делает человек. */

  const openEdit = async (container: HTMLElement) => {
    const edit = container.querySelector('button[aria-label="Edit model"]') as HTMLButtonElement
    expect(edit).toBeTruthy()
    await act(async () => {
      edit.click()
    })
    await act(async () => {})
  }

  const save = async (container: HTMLElement) => {
    const button = container.querySelector('[data-testid="model-add-save"]') as HTMLButtonElement
    expect(button).toBeTruthy()
    await act(async () => {
      button.click()
    })
    await act(async () => {})
  }

  beforeEach(() => {
    restoreServerSearch()
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'gpt-4o-2024-08-06',
            provider: 'itphx',
            displayName: 'Workhorse',
            description: 'Main model for daily work',
            enabled: true,
            isDefault: false,
          },
        ],
      },
    ])
  })

  it('в строке — displayName, техническое имя остаётся видимым второй строкой', async () => {
    const container = await renderPanel()
    const title = container.querySelector('[data-testid="model-title"]')!
    expect(title.textContent).toBe('Workhorse')
    const technical = container.querySelector('[data-testid="model-technical-name"]')!
    expect(technical.textContent).toBe('gpt-4o-2024-08-06')
    // Комментарий виден иконкой с подсказкой.
    const description = container.querySelector('[data-testid="model-description"]')!
    expect(description.getAttribute('title')).toBe('Main model for daily work')
  })

  it('без displayName подпись — name, второй строки нет', async () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          { id: 'itphx/m1', name: 'plain-name', provider: 'itphx', enabled: true, isDefault: false },
        ],
      },
    ])
    const container = await renderPanel()
    expect(container.querySelector('[data-testid="model-title"]')!.textContent).toBe('plain-name')
    expect(container.querySelector('[data-testid="model-technical-name"]')).toBeNull()
  })

  it('поиск находит модель и по displayName, и по техническому имени', async () => {
    const container = await renderPanel()
    const search = container.querySelector('#models-search') as HTMLInputElement

    const typeSearch = async (value: string) => {
      await typeIntoField(search, value)
      // Поиск уходит на сервер с задержкой (debounce 300 мс).
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400))
      })
    }

    // По отображаемому имени: строка не должна отфильтроваться локально
    // (серверный haystack и локальная сверка знают displayName).
    await typeSearch('Workhorse')
    expect(container.querySelector('[data-testid="model-title"]')!.textContent).toBe('Workhorse')

    // По техническому имени — тоже находится.
    await typeSearch('gpt-4o')
    expect(container.querySelector('[data-testid="model-title"]')!.textContent).toBe('Workhorse')

    // Несовпадающий запрос — пусто.
    await typeSearch('zzz')
    expect(container.querySelector('[data-testid="model-title"]')).toBeNull()
  })

  it('правка уходит PATCH-ом и только с изменёнными полями', async () => {
    const container = await renderPanel()
    await openEdit(container)

    await typeIntoField(
      container.querySelector('[data-testid="model-display-name-input"]') as HTMLInputElement,
      'Renamed for humans',
    )
    await typeIntoField(
      container.querySelector('[data-testid="model-description-input"]') as HTMLTextAreaElement,
      'Updated comment',
    )
    await save(container)

    const call = apiMock.updateModel.mock.calls.at(-1)
    expect(call).toBeTruthy()
    expect(call![0]).toBe('itphx/m1')
    expect(call![1]).toEqual({
      displayName: 'Renamed for humans',
      description: 'Updated comment',
    })
    // Поля, которых нет в форме, не затираются upsert-ом.
    expect('name' in call![1]).toBe(false)
    expect('provider' in call![1]).toBe(false)
    expect('enabled' in call![1]).toBe(false)
    expect(apiMock.saveModel).not.toHaveBeenCalled()
  })

  it('очистка отображаемого имени сбрасывает подпись (displayName: null)', async () => {
    const container = await renderPanel()
    await openEdit(container)

    await typeIntoField(
      container.querySelector('[data-testid="model-display-name-input"]') as HTMLInputElement,
      '',
    )
    await save(container)

    expect(apiMock.updateModel.mock.calls.at(-1)![1]).toEqual({ displayName: null })
  })

  it('неизменённая форма не отправляет ни PATCH, ни POST', async () => {
    const container = await renderPanel()
    await openEdit(container)
    await save(container)

    expect(apiMock.updateModel).not.toHaveBeenCalled()
    expect(apiMock.saveModel).not.toHaveBeenCalled()
  })
})

describe('ModelsPanel: удаление модели', () => {
  beforeEach(() => {
    apiMock.getModelGroups.mockImplementation(defaultGetModelGroups!)
  })

  const clickDelete = async (container: HTMLElement, id = 'itphx/m1') => {
    const button = container.querySelector(`[data-testid="model-delete-${id}"]`) as HTMLButtonElement
    expect(button).toBeTruthy()
    await act(async () => {
      button.click()
    })
    await act(async () => {})
  }

  it('409 MODEL_IN_USE показывает ссылки по-человечески и повторяет удаление с force', async () => {
    apiMock.deleteModel.mockRejectedValueOnce(
      Object.assign(new Error('Модель используется'), {
        status: 409,
        code: 'MODEL_IN_USE',
        details: {
          refs: [
            { kind: 'agent', id: 'assistant' },
            { kind: 'provider-default', id: 'itphx' },
            { kind: 'instance-default', id: 'itphx/m1' },
          ],
        },
      }),
    )

    const container = await renderPanel()
    await clickDelete(container)

    // Первое подтверждение (удаление) + второе (конфликт ссылок).
    expect(confirmMock).toHaveBeenCalledTimes(2)
    const conflict = confirmMock.mock.calls[1]![0] as {
      title: string
      message: string
      confirmLabel?: string
    }
    expect(conflict.title).toBe('The model is in use')
    expect(conflict.message).toContain('agent «assistant»')
    expect(conflict.message).toContain('provider default «itphx»')
    expect(conflict.message).toContain('instance default «itphx/m1»')
    expect(conflict.confirmLabel).toBe('Delete anyway')

    expect(apiMock.deleteModel).toHaveBeenLastCalledWith('itphx/m1', { force: true })
    // Ошибки в панели нет — удаление прошло.
    expect(container.querySelector('[data-testid="models-delete-error"]')).toBeNull()
  })

  it('отказ от «удалить всё равно» оставляет модель и не показывает ошибку', async () => {
    apiMock.deleteModel.mockRejectedValueOnce(
      Object.assign(new Error('Модель используется'), {
        status: 409,
        code: 'MODEL_IN_USE',
        details: { refs: [{ kind: 'agent', id: 'assistant' }] },
      }),
    )
    confirmMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    const container = await renderPanel()
    await clickDelete(container)

    expect(apiMock.deleteModel).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="models-delete-error"]')).toBeNull()
  })

  it('прочие ошибки удаления видны блоком в панели (а не глотаются)', async () => {
    apiMock.deleteModel.mockRejectedValueOnce(new Error('Storage is read-only'))

    const container = await renderPanel()
    await clickDelete(container)

    const block = container.querySelector('[data-testid="models-delete-error"]')!
    expect(block).toBeTruthy()
    expect(block.textContent).toContain('Storage is read-only')
    // Повтор с force не отправлялся: это не 409 MODEL_IN_USE.
    expect(apiMock.deleteModel).toHaveBeenCalledTimes(1)
  })

  it('отказ удаления уходит тостом (виден там, где человек смотрит) и блоком', async () => {
    apiMock.deleteModel.mockRejectedValueOnce(new Error('Storage is read-only'))

    const container = await renderPanel()
    await clickDelete(container)

    // Тост — тот же текст, что в блоке: человек нажал «удалить» в строке
    // глубоко в списке и до блока над списком не доскроллил.
    expect(notifyMock).toHaveBeenCalledTimes(1)
    expect(notifyMock).toHaveBeenCalledWith({
      text: 'Storage is read-only',
      type: 'error',
      category: 'error',
    })
    expect(container.querySelector('[data-testid="models-delete-error"]')!.textContent).toContain(
      'Storage is read-only',
    )
  })

  it('404 NOT_FOUND и 403 FORBIDDEN получают понятную подпись, а не голый текст сервера', async () => {
    apiMock.deleteModel.mockRejectedValueOnce(
      Object.assign(new Error('Model not found'), { status: 404, code: 'NOT_FOUND' }),
    )

    const container = await renderPanel()
    await clickDelete(container)

    const text = (notifyMock.mock.calls[0]![0] as { text: string }).text
    expect(text).toContain('The model was not found')
    expect(text).toContain('Model not found')
    expect(container.querySelector('[data-testid="models-delete-error"]')!.textContent).toContain(
      'The model was not found',
    )

    // 403 — своя подпись (права), а не «не найдено».
    notifyMock.mockClear()
    apiMock.deleteModel.mockRejectedValueOnce(
      Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' }),
    )
    await clickDelete(container)

    const forbidden = (notifyMock.mock.calls[0]![0] as { text: string }).text
    expect(forbidden).toContain('Not enough permissions')
    expect(forbidden).not.toContain('was not found')
  })

  it('успешное удаление тоста не даёт', async () => {
    const container = await renderPanel()
    await clickDelete(container)

    expect(apiMock.deleteModel).toHaveBeenCalledTimes(1)
    expect(notifyMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="models-delete-error"]')).toBeNull()
  })

  it('блок отказа прокручивается в видимую область (иначе он над длинным списком)', async () => {
    // jsdom не реализует scrollIntoView — подставляем шпион, чтобы увидеть вызов.
    const scrollSpy = vi.fn()
    const proto = Element.prototype as unknown as { scrollIntoView?: unknown }
    const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'scrollIntoView')
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy

    try {
      apiMock.deleteModel.mockRejectedValueOnce(new Error('Storage is read-only'))
      const container = await renderPanel()
      await clickDelete(container)

      const block = container.querySelector('[data-testid="models-delete-error"]')!
      expect(block).toBeTruthy()
      expect(scrollSpy).toHaveBeenCalled()
      // `nearest` — не «прыжок наверх»: блок подтягивается минимально.
      expect(scrollSpy.mock.contexts).toContain(block)
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
    } finally {
      if (hadOwn) proto.scrollIntoView = original
      else delete proto.scrollIntoView
    }
  })
})

describe('ModelsPanel: осиротевшие модели', () => {
  beforeEach(() => {
    apiMock.getModelGroups.mockImplementation(defaultGetModelGroups!)
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'ghost', type: '', icon: '', defaultModel: '' },
        models: [
          {
            id: 'ghost/leftover',
            name: 'leftover',
            provider: 'ghost',
            enabled: true,
            isDefault: false,
            orphaned: true,
          },
        ],
      },
    ])
  })

  it('группа и строка помечены «Без провайдера», удаление и правка доступны', async () => {
    const container = await renderPanel()
    expect(container.querySelector('[data-testid="models-orphaned-group"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="model-orphaned-badge"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="model-delete-ghost/leftover"]')).toBeTruthy()
    expect(container.querySelector('button[aria-label="Edit model"]')).toBeTruthy()
  })

  it('в фильтре по провайдеру есть отдельный пункт для провайдера без записи', async () => {
    const container = await renderPanel({ showAdvanced: false })
    const reveal = container.querySelector(
      '[data-testid="settings-advanced-reveal"]',
    ) as HTMLButtonElement
    expect(reveal).toBeTruthy()
    await act(async () => {
      reveal.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const trigger = [...container.querySelectorAll('[aria-label="All providers"]')][0] as HTMLElement
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger.click()
    })
    const option = document.body.querySelector('[data-testid="models-filter-orphaned"]') as HTMLElement
    expect(option).toBeTruthy()
    expect(option.textContent).toContain('ghost')
    expect(option.textContent).toContain('no provider')
  })
})

describe('ModelsPanel: модели, созданные вручную', () => {
  beforeEach(() => {
    apiMock.getModelGroups.mockImplementation(defaultGetModelGroups!)
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '' },
        models: [
          {
            id: 'itphx/handmade',
            name: 'handmade',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            origin: 'manual',
          },
          {
            id: 'itphx/from-catalog',
            name: 'from-catalog',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            origin: 'catalog',
          },
        ],
      },
    ])
  })

  /**
   * `origin: 'manual'` — запись создана руками, синхронизация каталога её не
   * удаляет. Без бейджа человек не понимает, почему одна модель переживает
   * «Обновить каталог», а соседняя исчезает.
   */
  it('бейдж «вручную» рендерится только для `origin: manual`', async () => {
    const container = await renderPanel()

    const badges = container.querySelectorAll('[data-testid="model-manual-badge"]')
    expect(badges).toHaveLength(1)
    expect(badges[0]!.textContent).toBe('manual')
    expect(badges[0]!.getAttribute('title')).toContain('created manually')
  })
})

describe('ModelsPanel: результат синхронизации каталога', () => {
  beforeEach(() => {
    apiMock.getModelGroups.mockImplementation(defaultGetModelGroups!)
  })

  it('показывает пропущенные удалённые модели и причины отказа провайдеров', async () => {
    apiMock.fetchModels.mockResolvedValueOnce({
      fetched: 3,
      new: 1,
      enriched: 0,
      skipped_removed: 2,
      errors: ['itphx: auth_failed: 401'],
      error_details: [
        { provider: 'itphx', kind: 'auth_failed', status: 401, message: 'Unauthorized' },
      ],
    })

    const container = await renderPanel()
    const syncAll = [...container.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Sync all'),
    ) as HTMLButtonElement
    expect(syncAll).toBeTruthy()
    await act(async () => {
      syncAll.click()
    })
    await act(async () => {})

    expect(container.textContent).toContain('manually removed skipped: 2')
    expect(container.textContent).toContain('key rejected')
    expect(container.textContent).toContain('HTTP 401')
    expect(container.textContent).toContain('Unauthorized')
  })

  /**
   * Prune каталога: модели, которых провайдер больше не отдаёт, удаляются
   * жёстко. Человек должен видеть это в сообщении о синхронизации — иначе
   * «Synced N models» выглядит полным успехом, а каталог молча поредел.
   */
  it('показывает число удалённых и пропущенные занятые модели', async () => {
    apiMock.fetchModels.mockResolvedValueOnce({
      fetched: 5,
      new: 0,
      enriched: 0,
      removed: 3,
      removed_ids: ['p1/gone', 'p1/old', 'p1/stale'],
      skipped_in_use: ['p1/default-model'],
    })

    const container = await renderPanel()
    const syncAll = [...container.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Sync all'),
    ) as HTMLButtonElement
    expect(syncAll).toBeTruthy()
    await act(async () => {
      syncAll.click()
    })
    await act(async () => {})

    expect(container.textContent).toContain('removed: 3')
    expect(container.textContent).toContain('skipped (in use): p1/default-model')
  })
})

describe('ModelsPanel: ACL модели (секция «Доступ»)', () => {
  /** Открыть форму модели кнопкой строки. */
  const openEdit = async (container: HTMLElement) => {
    const edit = container.querySelector('button[aria-label="Edit model"]') as HTMLButtonElement
    expect(edit).toBeTruthy()
    await act(async () => {
      edit.click()
    })
    await act(async () => {})
  }

  const save = async (container: HTMLElement) => {
    const button = container.querySelector('[data-testid="model-add-save"]') as HTMLButtonElement
    expect(button).toBeTruthy()
    await act(async () => {
      button.click()
    })
    await act(async () => {})
  }

  const click = async (el: Element | null | undefined) => {
    expect(el, 'элемент для клика не найден').toBeTruthy()
    await act(async () => {
      ;(el as HTMLElement).click()
    })
    await act(async () => {})
  }

  /** Enter в поле id — добавление в ACL (оба каталога в тестах выключены). */
  const pressEnter = async (input: HTMLInputElement) => {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await act(async () => {})
  }

  const singleModel = (access?: Record<string, unknown>) => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [
          {
            id: 'itphx/m1',
            name: 'm1',
            provider: 'itphx',
            enabled: true,
            isDefault: false,
            ...(access ? { access } : {}),
          },
        ],
      },
    ])
  }

  it('секция рендерится с пояснением семантики и сохраняет роли/пользователей через PATCH', async () => {
    singleModel()
    const container = await renderPanel()
    await openEdit(container)

    const section = container.querySelector('[data-testid="model-access"]')
    expect(section).toBeTruthy()
    // Подсказка-пояснение: «пусто — доступна всем … запрет сильнее …».
    expect(section!.textContent).toContain('Empty means the model is available to everyone')
    expect(section!.textContent).toContain('Administrators and leads always see the model')

    // Роль — чип из фиксированного набора; пользователь — id по Enter
    // (каталог недоступен: `features.users` в тесте выключен).
    await click(container.querySelector('[data-testid="model-access-allow-role-USER"]'))
    const userId = container.querySelector('[data-testid="model-access-user-input"]') as HTMLInputElement
    expect(userId).toBeTruthy()
    await typeIntoField(userId, 'u1')
    await pressEnter(userId)
    expect(container.querySelector('[data-testid="model-access-user-u1"]')).toBeTruthy()

    await save(container)

    const call = apiMock.updateModel.mock.calls.at(-1)
    expect(call).toBeTruthy()
    expect(call![0]).toBe('itphx/m1')
    expect(call![1]).toEqual({ access: { allowRoles: ['USER'], allowUsers: ['u1'] } })
  })

  it('полная очистка отправляет access: null (снять ограничение)', async () => {
    singleModel({ allowRoles: ['USER'], allowUsers: ['u1'] })
    const container = await renderPanel()
    await openEdit(container)

    // Сохранённые значения предзаполнены: чип роли нажат, пользователь в списке.
    const roleChip = container.querySelector('[data-testid="model-access-allow-role-USER"]')
    expect(roleChip!.getAttribute('aria-pressed')).toBe('true')
    await click(roleChip)
    await click(container.querySelector('[data-testid="model-access-user-u1"]'))

    await save(container)

    const call = apiMock.updateModel.mock.calls.at(-1)
    expect(call![0]).toBe('itphx/m1')
    expect(call![1]).toEqual({ access: null })
  })

  it('неизменённый ACL не попадает в патч', async () => {
    singleModel({ allowRoles: ['USER'] })
    const container = await renderPanel()
    await openEdit(container)
    await save(container)
    // Ни одной правки — запроса нет вовсе (форма сравнивает черновик с записью).
    expect(apiMock.updateModel).not.toHaveBeenCalled()
  })

  it('бейдж «ограничена» в строке с тултипом, перечисляющим ограничение', async () => {
    singleModel({ allowRoles: ['USER'], allowUsers: ['u1', 'u2'], allowGroups: ['admins'] })
    const container = await renderPanel()

    const badge = container.querySelector('[data-testid="model-access-badge"]')
    expect(badge).toBeTruthy()
    const label = badge!.getAttribute('aria-label') ?? ''
    expect(label).toBe('restricted: roles only: USER; users: 2; groups: 1')
    expect(badge!.getAttribute('title')).toBe(label)
  })

  it('у модели без ACL бейджа нет', async () => {
    singleModel()
    const container = await renderPanel()
    expect(container.querySelector('[data-testid="model-access-badge"]')).toBeNull()
  })
})

describe('ModelsPanel: массовое редактирование (POST /models/bulk)', () => {
  const click = async (el: Element | null | undefined) => {
    expect(el, 'элемент для клика не найден').toBeTruthy()
    await act(async () => {
      ;(el as HTMLElement).click()
    })
    await act(async () => {})
  }

  const byTestId = (container: HTMLElement, id: string): HTMLElement | null =>
    container.querySelector(`[data-testid="${id}"]`)

  const threeModels = () => {
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: ['m1', 'm2', 'm3'].map((name) => ({
          id: `itphx/${name}`,
          name,
          provider: 'itphx',
          enabled: true,
          isDefault: false,
        })),
      },
    ])
  }

  beforeEach(() => {
    threeModels()
  })

  it('выбор двух строк → панель со счётчиком → «Отключить» → один вызов bulkUpdateModels', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    await click(byTestId(container, 'model-select-itphx/m2'))
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 2')

    await click(byTestId(container, 'models-bulk-disable'))

    expect(apiMock.bulkUpdateModels).toHaveBeenCalledTimes(1)
    expect(apiMock.bulkUpdateModels.mock.calls[0]).toEqual([
      ['itphx/m1', 'itphx/m2'],
      { enabled: false },
    ])
  })

  it('«выбрать все на странице» отмечает все видимые строки, повтор снимает выбор', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'models-select-all'))
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 3')
    expect(byTestId(container, 'models-select-all')!.getAttribute('aria-checked')).toBe('true')

    await click(byTestId(container, 'models-select-all'))
    expect(byTestId(container, 'models-bulk-count')).toBeNull()
    expect(byTestId(container, 'models-select-all')!.getAttribute('aria-checked')).toBe('false')
  })

  it('результат показывает «обновлено N, пропущено M» с причиной и сбрасывает выбор', async () => {
    apiMock.bulkUpdateModels.mockResolvedValueOnce({
      updated: 1,
      ids: ['itphx/m1', 'itphx/m2'],
      skipped: [{ id: 'itphx/m2', reason: 'not_found' }],
    })
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    await click(byTestId(container, 'model-select-itphx/m2'))
    await click(byTestId(container, 'models-bulk-enable'))

    const result = byTestId(container, 'models-bulk-result')
    expect(result).toBeTruthy()
    expect(result!.getAttribute('role')).toBe('status')
    expect(result!.textContent).toContain('Updated: 1, skipped: 1')
    expect(byTestId(container, 'models-bulk-skipped-itphx/m2')!.textContent).toContain(
      'no such model in the catalog',
    )
    // Успех — выбор сброшен, панель действий скрылась.
    expect(byTestId(container, 'models-bulk-count')).toBeNull()
  })

  it('400 (атомарность: ничего не записано) сохраняет выбор и показывает id с причиной', async () => {
    apiMock.bulkUpdateModels.mockRejectedValueOnce(
      Object.assign(new Error('Bad Request'), {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { id: 'itphx/m2', reason: 'currency должен быть одним из: RUB, USD, CNY' },
      }),
    )
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    await click(byTestId(container, 'model-select-itphx/m2'))
    await click(byTestId(container, 'models-bulk-enable'))

    const error = byTestId(container, 'models-bulk-error')
    expect(error).toBeTruthy()
    expect(error!.getAttribute('role')).toBe('alert')
    expect(error!.textContent).toContain('«itphx/m2»')
    expect(error!.textContent).toContain('currency должен быть одним из')
    // Выбор на месте: человек правит и повторяет.
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 2')
  })

  it('событие models.updated перечитывает список и сохраняет выбор по id', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m2'))
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 1')

    // Каталог изменился на сервере (другой клиент/тул из чата): панель
    // перечитывает страницу своим эффектом по `revision`.
    await act(async () => {
      useProvidersStore.getState().applyEvent()
    })
    await act(async () => {})

    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 1')
    expect(byTestId(container, 'model-select-itphx/m2')!.getAttribute('aria-checked')).toBe('true')
  })

  it('исчезнувшая из каталога модель выпадает из выбора', async () => {
    const container = await renderPanel()
    await click(byTestId(container, 'model-select-itphx/m2'))
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 1')

    // Модель удалили: следующее перечитывание её уже не отдаёт.
    apiMock.getModels.mockResolvedValue([
      {
        provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '', currency: 'USD' },
        models: [{ id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: false }],
      },
    ])
    await act(async () => {
      useProvidersStore.getState().applyEvent()
    })
    await act(async () => {})

    expect(byTestId(container, 'models-bulk-count')).toBeNull()
  })

  it('Shift-клик выбирает диапазон по видимому порядку строк', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    const third = byTestId(container, 'model-select-itphx/m3')
    await act(async () => {
      third!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    })
    await act(async () => {})

    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 3')
  })

  it('режим «Выбранные поля»: пустая форма не отправляет запрос, выбор сохраняется', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    await click(byTestId(container, 'models-bulk-currency'))

    // Пустые поля не отправляются — «нечего применять» показываем до запроса.
    await click(document.body.querySelector('[data-testid="models-bulk-apply"]'))
    expect(apiMock.bulkUpdateModels).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-testid="models-bulk-error"]')!.textContent).toContain(
      'Choose at least one field',
    )
    expect(byTestId(container, 'models-bulk-count')!.textContent).toBe('Selected: 1')
  })

  it('режим «Выбранные поля»: включение и валюта уходят одним патчем', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    // «Валюта…» открывает тот же диалог сразу в режиме «Выбранные поля».
    await click(byTestId(container, 'models-bulk-currency'))

    await click(document.body.querySelector('[data-testid="models-bulk-enabled"]'))
    const onOption = [...document.body.querySelectorAll('[role="option"]')].find(
      (option) => option.textContent === 'Enable',
    )
    await click(onOption)

    await click(document.body.querySelector('[data-testid="models-bulk-currency-select"]'))
    const rubOption = [...document.body.querySelectorAll('[role="option"]')].find((option) =>
      (option.textContent ?? '').includes('Ruble'),
    )
    expect(rubOption).toBeTruthy()
    await click(rubOption)

    await click(document.body.querySelector('[data-testid="models-bulk-apply"]'))

    expect(apiMock.bulkUpdateModels).toHaveBeenCalledTimes(1)
    expect(apiMock.bulkUpdateModels.mock.calls[0]).toEqual([
      ['itphx/m1'],
      { enabled: true, currency: 'RUB' },
    ])
  })

  it('диалог «Доступ…» отправляет access из черновика (роль + пользователь по id)', async () => {
    const container = await renderPanel()

    await click(byTestId(container, 'model-select-itphx/m1'))
    await click(byTestId(container, 'models-bulk-access'))

    // Диалог рендерится порталом в `document.body`, а не в контейнер панели.
    const dialog = document.body.querySelector('[data-testid="models-bulk-dialog"]') as HTMLElement | null
    expect(dialog).toBeTruthy()

    await click(document.body.querySelector('[data-testid="models-bulk-access-field-allow-role-AUDITOR"]'))
    const userId = document.body.querySelector(
      '[data-testid="models-bulk-access-field-user-input"]',
    ) as HTMLInputElement
    expect(userId).toBeTruthy()
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(userId, 'u7')
      userId.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      userId.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await act(async () => {})

    await click(document.body.querySelector('[data-testid="models-bulk-apply"]'))

    expect(apiMock.bulkUpdateModels).toHaveBeenCalledTimes(1)
    expect(apiMock.bulkUpdateModels.mock.calls[0]).toEqual([
      ['itphx/m1'],
      { access: { allowRoles: ['AUDITOR'], allowUsers: ['u7'] } },
    ])
  })
})
