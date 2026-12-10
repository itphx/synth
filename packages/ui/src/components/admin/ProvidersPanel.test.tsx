import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async (_opts?: Record<string, unknown>) => true),
}))

// Подтверждения возвращают «да» без монтирования диалога; аргументы проверяем сами.
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

vi.mock('@/lib/i18n', () => ({
  // Параметры подмешиваем к ключу: тесты проверяют, что панель передала их
  // (например число моделей в предупреждении о каскаде).
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getProviders: vi.fn(async () => ({ providers: [] })),
    getModelsPage: vi.fn(async () => ({ models: [], total: 0, offset: 0, limit: 1, next_offset: null })),
    fetchProviderIcon: vi.fn(),
    createProvider: vi.fn(async () => ({})),
    updateProvider: vi.fn(async () => ({})),
    deleteProvider: vi.fn(async () => ({ removed_models: 0, cleared_defaults: [] })),
    testProvider: vi.fn(async () => ({ status: 'ok' })),
    // Статус локального раннера (`GET /providers/:name/status`).
    getProviderStatus: vi.fn(async () => ({ loaded: [], running: 0 })),
  },
}))

// imageIcon замокан: реальный canvas в jsdom недоступен, а нам нужен контроль
// над сжатием, чтобы проверить именно логику панели (когда/куда применяется результат).
vi.mock('@/lib/imageIcon', () => ({
  MAX_STORED_ICON_LENGTH: 8192,
  isOversizedIcon: (value: string | null | undefined, limit = 8192) =>
    typeof value === 'string' && value.startsWith('data:image/') && value.length > limit,
  downscaleIconDataUrl: vi.fn(async () => 'data:image/png;base64,SMALL'),
}))

import { synthApi, type ProviderInfo } from '@/lib/api/synthApi'
import { downscaleIconDataUrl } from '@/lib/imageIcon'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProvidersPanel } from './ProvidersPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { host: HTMLElement; root: Root }[] = []

async function renderPanel(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(
      <TooltipProvider>
        <ProvidersPanel />
      </TooltipProvider>,
    )
  })
  // load() в useEffect асинхронный — даём микротаскам завершиться
  await act(async () => {})
  return host
}

function findButton(host: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(label))
  expect(button).toBeTruthy()
  return button as HTMLButtonElement
}

function findButtonByLabel(host: HTMLElement, label: string): HTMLButtonElement {
  const button = host.querySelector(`button[aria-label="${label}"]`)
  expect(button).toBeTruthy()
  return button as HTMLButtonElement
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  vi.restoreAllMocks()
})

describe('ProvidersPanel: поле API-ключа провайдера не предлагается для сохранения', () => {
  it('размечено id/name/autocomplete и анти-атрибутами менеджеров паролей', async () => {
    const host = await renderPanel()
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })

    const input = host.querySelector('#admin-provider-api-key') as HTMLInputElement | null
    expect(input).toBeTruthy()
    expect(input!.tagName).toBe('INPUT')
    expect(input!.getAttribute('type')).toBe('password')

    // Браузер/менеджеры паролей не должны предлагать сохранить значение
    expect(input!.getAttribute('autocomplete')).toBe('off')
    expect(input!.getAttribute('name')).toBe('providerApiKey')
    expect(input!.getAttribute('data-1p-ignore')).toBe('')
    expect(input!.getAttribute('data-lpignore')).toBe('true')
    expect(input!.getAttribute('data-bwignore')).toBe('')
    expect(input!.getAttribute('data-form-type')).toBe('other')

    // name не выглядит как логин/пароль учётной записи
    const name = input!.getAttribute('name') ?? ''
    expect(name).not.toMatch(/password|username|login|account/i)

    // label связан с полем через htmlFor
    const label = host.querySelector('label[for="admin-provider-api-key"]')
    expect(label).toBeTruthy()
    expect((label as HTMLLabelElement).htmlFor).toBe(input!.id)
  })
})

describe('ProvidersPanel: провайдер не помечается как «по умолчанию»', () => {
  it('is_default из ответа API не рендерит бейдж', async () => {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [
        {
          name: 'itphx',
          type: 'openai',
          icon: '',
          url: 'https://api.example.com/v1',
          model: 'model',
          enabled: true,
          is_default: true,
        },
      ],
      default_provider: 'itphx',
    })
    const host = await renderPanel()

    expect(host.textContent).toContain('itphx')
    expect(host.textContent).not.toContain('admin.providers.default_2')
    expect(host.textContent).not.toContain('по умолчанию')
  })
})

describe('ProvidersPanel: иконка провайдера в форме показывается человекочитаемо', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  }

  function mockProviders(providers: ProviderInfo[]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    })
  }

  async function openEdit(host: HTMLElement) {
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
  }

  it('data:image base64 — подпись ключом iconImage, сырой base64 в тексте отсутствует', async () => {
    const longIcon = `data:image/png;base64,${'A'.repeat(600)}`
    mockProviders([{ ...baseProvider, icon: longIcon }])
    const host = await renderPanel()
    await openEdit(host)

    expect(host.textContent).toContain('admin.providers.iconImage')
    expect(host.textContent).not.toContain('base64')
    expect(host.textContent).not.toContain(longIcon)
  })

  it('brand — подпись равна исходному значению', async () => {
    mockProviders([{ ...baseProvider, icon: 'brand:ollama' }])
    const host = await renderPanel()
    await openEdit(host)

    expect(host.textContent).toContain('brand:ollama')
  })

  it('url — подпись host, полный URL в тексте не показывается', async () => {
    mockProviders([{ ...baseProvider, icon: 'https://openrouter.ai/api/v1' }])
    const host = await renderPanel()
    await openEdit(host)

    expect(host.textContent).toContain('openrouter.ai')
    expect(host.textContent).not.toContain('/api/v1')
  })
})

describe('ProvidersPanel: тяжёлая иконка сжимается перед сохранением', () => {
  it('fetch-icon с большим data-URL → применяется сжатая иконка, сырой строки в разметке нет', async () => {
    const bigIcon = `data:image/png;base64,${'B'.repeat(9000)}`
    vi.mocked(synthApi.fetchProviderIcon).mockResolvedValueOnce({
      icon: bigIcon,
      source: 'https://api.example.com/favicon.ico',
    })

    const host = await renderPanel()
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })

    const urlInput = host.querySelector('input[placeholder="https://api.example.com/v1"]') as HTMLInputElement
    expect(urlInput).toBeTruthy()
    await setInputValue(urlInput, 'https://api.example.com/v1')

    // Секция авто-определения свёрнута по умолчанию — раскрываем.
    await act(async () => {
      findButton(host, 'admin.providers.autoDetectFavicon').click()
    })

    await act(async () => {
      findButton(host, 'admin.providers.detect').click()
    })
    await act(async () => {})

    expect(synthApi.fetchProviderIcon).toHaveBeenCalledWith('https://api.example.com/v1')
    // Превью уже сжато, сырой data-URL в разметку не попадает.
    expect(host.innerHTML).not.toContain(bigIcon)

    await act(async () => {
      findButton(host, 'admin.providers.use').click()
    })
    await act(async () => {})

    expect(downscaleIconDataUrl).toHaveBeenCalledWith(bigIcon)
    expect(host.innerHTML).not.toContain(bigIcon)
    expect(host.textContent).toContain('admin.providers.iconImage')
    const srcs = Array.from(host.querySelectorAll('img')).map((img) => img.getAttribute('src'))
    expect(srcs).toContain('data:image/png;base64,SMALL')
  })

  function mockProviderWithIcon(icon: string) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [
        {
          name: 'itphx',
          type: 'openai',
          icon,
          url: 'https://api.example.com/v1',
          model: 'model',
          enabled: true,
        },
      ],
      default_provider: 'itphx',
    })
  }

  it('сжатие успешно → в форме лёгкий data-URL, хинта нет', async () => {
    const bigIcon = `data:image/png;base64,${'C'.repeat(9000)}`
    mockProviderWithIcon(bigIcon)

    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await act(async () => {})

    expect(downscaleIconDataUrl).toHaveBeenCalledWith(bigIcon)
    const srcs = Array.from(host.querySelectorAll('img')).map((img) => img.getAttribute('src'))
    expect(srcs).toContain('data:image/png;base64,SMALL')
    // После успешного сжатия в форме лёгкий data-URL — подсказка не нужна.
    expect(host.textContent).not.toContain('admin.providers.iconUncompressed')
  })

  it('сжатие не удалось → в форме тяжёлый data-URL и честный хинт', async () => {
    const bigIcon = `data:image/png;base64,${'F'.repeat(9000)}`
    // Мок возвращает вход как есть — эмулируем формат, который canvas не декодирует.
    vi.mocked(downscaleIconDataUrl).mockImplementationOnce(async (value: string) => value)
    mockProviderWithIcon(bigIcon)

    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await act(async () => {})

    expect(downscaleIconDataUrl).toHaveBeenCalledWith(bigIcon)
    expect(host.textContent).toContain('admin.providers.iconUncompressed')
    const srcs = Array.from(host.querySelectorAll('img')).map((img) => img.getAttribute('src'))
    expect(srcs).toContain(bigIcon)
  })

  it('выбор брендовой иконки сбрасывает хинт', async () => {
    const bigIcon = `data:image/png;base64,${'D'.repeat(9000)}`
    // Сжатие «не удалось» (например, нечитаемый ICO) — в форме остаётся тяжёлый data-URL.
    vi.mocked(downscaleIconDataUrl).mockImplementationOnce(async (value: string) => value)
    mockProviderWithIcon(bigIcon)

    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await act(async () => {})
    expect(host.textContent).toContain('admin.providers.iconUncompressed')

    // Раскрываем секцию «Брендовые» и выбираем лёгкую иконку.
    await act(async () => {
      findButton(host, 'admin.providers.brand').click()
    })
    const brandButton = host.querySelector('button[title="ollama"]') as HTMLButtonElement
    expect(brandButton).toBeTruthy()
    await act(async () => {
      brandButton.click()
    })

    expect(host.textContent).not.toContain('admin.providers.iconUncompressed')
    expect(host.textContent).toContain('brand:ollama')
  })

  it('«Сбросить» сбрасывает хинт', async () => {
    const bigIcon = `data:image/png;base64,${'E'.repeat(9000)}`
    vi.mocked(downscaleIconDataUrl).mockImplementationOnce(async (value: string) => value)
    mockProviderWithIcon(bigIcon)

    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await act(async () => {})
    expect(host.textContent).toContain('admin.providers.iconUncompressed')

    await act(async () => {
      findButton(host, 'admin.providers.reset').click()
    })

    expect(host.textContent).not.toContain('admin.providers.iconUncompressed')
    expect(host.textContent).toContain('admin.providers.notSelected')
  })
})

describe('ProvidersPanel: валюта провайдера', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  }

  function mockProviders(providers: ProviderInfo[]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    })
  }

  function findInputByLabel(host: HTMLElement, label: string): HTMLInputElement {
    const labelEl = Array.from(host.querySelectorAll('label')).find(
      (l) => (l.textContent ?? '').trim() === label,
    )
    expect(labelEl).toBeTruthy()
    const input = labelEl!.parentElement?.querySelector('input')
    expect(input).toBeTruthy()
    return input as HTMLInputElement
  }

  async function openCurrencySelect(host: HTMLElement): Promise<void> {
    const trigger = host.querySelector('[aria-label="admin.providers.currency"]') as HTMLElement | null
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger!.click()
    })
  }

  function currencyOptions(): HTMLElement[] {
    return [...document.body.querySelectorAll('[role="option"]')] as HTMLElement[]
  }

  async function save(host: HTMLElement): Promise<void> {
    const saveButton = host.querySelector('[data-testid="provider-save"]') as HTMLButtonElement | null
    expect(saveButton).toBeTruthy()
    await act(async () => {
      saveButton!.click()
    })
    await act(async () => {})
  }

  function createdCurrency(): unknown {
    const call = vi.mocked(synthApi.createProvider).mock.calls.at(-1)
    expect(call).toBeTruthy()
    return (call![0] as { currency?: unknown }).currency
  }

  function updatedCurrency(): unknown {
    const call = vi.mocked(synthApi.updateProvider).mock.calls.at(-1)
    expect(call).toBeTruthy()
    return (call![1] as { currency?: unknown }).currency
  }

  it('создание отправляет currency: USD по умолчанию, валюту не трогаем', async () => {
    mockProviders([])
    const host = await renderPanel()
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })
    await setInputValue(findInputByLabel(host, 'admin.providers.name'), 'new-provider')
    await save(host)

    expect(createdCurrency()).toBe('USD')
  })

  it('выбор RUB сохраняется в тело POST /providers', async () => {
    mockProviders([{ ...baseProvider, currency: 'USD' }])
    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })

    await openCurrencySelect(host)
    const option = currencyOptions().find((o) =>
      (o.textContent ?? '').includes('admin.providers.currency.RUB'),
    )
    expect(option).toBeTruthy()
    await act(async () => {
      option!.click()
    })
    await act(async () => {})
    await save(host)

    expect(updatedCurrency()).toBe('RUB')
  })

  it('в списке нет опции «Не задано» (currencyNone), USD помечен как по умолчанию', async () => {
    mockProviders([])
    const host = await renderPanel()
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })
    await openCurrencySelect(host)

    const options = currencyOptions()
    expect(options).toHaveLength(3)
    expect(options.some((o) => (o.textContent ?? '').includes('currencyNone'))).toBe(false)
    expect(options.some((o) => (o.textContent ?? '').includes('Не задано'))).toBe(false)

    const usd = options.find((o) => (o.textContent ?? '').includes('admin.providers.currency.USD'))
    expect(usd).toBeTruthy()
    expect(usd!.textContent).toContain('admin.providers.currencyDefault')

    const rub = options.find((o) => (o.textContent ?? '').includes('admin.providers.currency.RUB'))
    expect(rub).toBeTruthy()
    expect(rub!.textContent).not.toContain('admin.providers.currencyDefault')
  })

  it('редактирование с currency: RUB предзаполняет RUB', async () => {
    mockProviders([{ ...baseProvider, currency: 'RUB' }])
    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await save(host)

    expect(updatedCurrency()).toBe('RUB')
  })

  it('редактирование без валюты предзаполняет USD', async () => {
    mockProviders([{ ...baseProvider, currency: undefined }])
    const host = await renderPanel()
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
    await save(host)

    expect(updatedCurrency()).toBe('USD')
  })
})

describe('ProvidersPanel: модель по умолчанию провайдера', () => {
  it('подпись и подсказка объясняют смысл fallback-модели', async () => {
    const host = await renderPanel()
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })

    // i18n в этом тесте замокан: тексты — это ключи словаря.
    const label = Array.from(host.querySelectorAll('label')).find(
      (l) => (l.textContent ?? '').trim() === 'admin.providers.defaultModel',
    )
    expect(label).toBeTruthy()

    const tooltips = Array.from(host.querySelectorAll('[data-testid="settings-field-tooltip"]'))
    expect(tooltips.some((el) => el.getAttribute('aria-label') === 'admin.providers.defaultModelHint')).toBe(true)
  })
})

describe('ProvidersPanel: расширенные параметры (совместимость)', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  }

  function mockProviders(providers: ProviderInfo[]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    })
  }

  async function openAdd(host: HTMLElement) {
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })
  }

  async function openEdit(host: HTMLElement) {
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
  }

  async function toggleCompatibility(host: HTMLElement) {
    await act(async () => {
      (host.querySelector('[data-testid="compatibility-toggle"]') as HTMLElement).click()
    })
  }

  /** Выбрать пункт в select по data-testid триггера и подстроке текста пункта. */
  async function pickOption(host: HTMLElement, triggerTestId: string, optionText: string) {
    const trigger = host.querySelector(`[data-testid="${triggerTestId}"]`) as HTMLElement | null
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger!.click()
    })
    const option = [...document.body.querySelectorAll('[role="option"]')].find((o) =>
      (o.textContent ?? '').includes(optionText),
    ) as HTMLElement | undefined
    expect(option).toBeTruthy()
    await act(async () => {
      option!.click()
    })
    await act(async () => {})
  }

  async function save(host: HTMLElement) {
    const saveButton = host.querySelector('[data-testid="provider-save"]') as HTMLButtonElement | null
    expect(saveButton).toBeTruthy()
    await act(async () => {
      saveButton!.click()
    })
    await act(async () => {})
  }

  function createdBody(): Record<string, unknown> {
    const call = vi.mocked(synthApi.createProvider).mock.calls.at(-1)
    expect(call).toBeTruthy()
    return call![0] as Record<string, unknown>
  }

  function updatedBody(): Record<string, unknown> {
    const call = vi.mocked(synthApi.updateProvider).mock.calls.at(-1)
    expect(call).toBeTruthy()
    return call![1] as Record<string, unknown>
  }

  it('у новой сущности блок свёрнут, у сохранённой совместимости — раскрыт', async () => {
    mockProviders([{ ...baseProvider, compatibility: { reasoningField: 'reasoning' } }])
    const host = await renderPanel()

    await openAdd(host)
    expect(host.querySelector('[data-testid="compatibility-panel"]')).toBeNull()
    expect(host.textContent).toContain('admin.compatibility.title')

    await act(async () => {
      findButton(host, 'admin.providers.cancel').click()
    })
    await openEdit(host)
    // Сохранённые параметры видны сразу — не нужно искать по свёрнутому блоку.
    expect(host.querySelector('[data-testid="compatibility-panel"]')).toBeTruthy()
    const reasoningTrigger = host.querySelector('[data-testid="compatibility-reasoning-field"]')
    expect(reasoningTrigger!.textContent).toContain('reasoning')
  })

  it('сохранённые значения раскрываются в контролах и уходят обратно без изменений', async () => {
    mockProviders([{
      ...baseProvider,
      compatibility: { reasoningField: 'reasoning', requireReasoning: false },
    }])
    const host = await renderPanel()
    await openEdit(host)

    expect(
      host.querySelector('[data-testid="compatibility-require-reasoning"]')!.textContent,
    ).toContain('admin.compatibility.no')

    await save(host)
    expect(updatedBody().compatibility).toEqual({ reasoningField: 'reasoning', requireReasoning: false })
  })

  it('tri-state: «Нет» уходит явным false, «Авто» — поле отсутствует', async () => {
    mockProviders([])
    const host = await renderPanel()
    await openAdd(host)
    await setInputValue(
      host.querySelector('input[placeholder="https://api.example.com/v1"]') as HTMLInputElement,
      'https://api.example.com/v1',
    )
    const nameLabel = Array.from(host.querySelectorAll('label')).find(
      (l) => (l.textContent ?? '').trim() === 'admin.providers.name',
    )!
    await setInputValue(nameLabel.parentElement!.querySelector('input') as HTMLInputElement, 'new-provider')

    await toggleCompatibility(host)
    await pickOption(host, 'compatibility-require-reasoning', 'admin.compatibility.no')
    await save(host)

    expect(createdBody().compatibility).toEqual({ requireReasoning: false })
  })

  it('всё «авто» у новой сущности → поле compatibility не отправляется', async () => {
    mockProviders([])
    const host = await renderPanel()
    await openAdd(host)
    const nameLabel = Array.from(host.querySelectorAll('label')).find(
      (l) => (l.textContent ?? '').trim() === 'admin.providers.name',
    )!
    await setInputValue(nameLabel.parentElement!.querySelector('input') as HTMLInputElement, 'new-provider')
    await save(host)

    expect('compatibility' in createdBody()).toBe(false)
  })

  it('очистка всех полей у существующей сущности отправляет compatibility: null', async () => {
    mockProviders([{ ...baseProvider, compatibility: { requireReasoning: true } }])
    const host = await renderPanel()
    await openEdit(host)

    await pickOption(host, 'compatibility-require-reasoning', 'admin.compatibility.auto')
    await save(host)

    expect('compatibility' in updatedBody()).toBe(true)
    expect(updatedBody().compatibility).toBeNull()
  })

  it('произвольное имя поля рассуждений сохраняется через «своё значение»', async () => {
    mockProviders([{ ...baseProvider, compatibility: { reasoningField: 'reasoning_details' } }])
    const host = await renderPanel()
    await openEdit(host)

    // «Своё значение» выбрано автоматически, input заполнен сохранённым именем.
    const custom = host.querySelector('[data-testid="compatibility-reasoning-custom"]') as HTMLInputElement | null
    expect(custom).toBeTruthy()
    expect(custom!.value).toBe('reasoning_details')

    await save(host)
    expect(updatedBody().compatibility).toEqual({ reasoningField: 'reasoning_details' })
  })

  it('контролы нативных видео/аудио есть в блоке расширенных параметров', async () => {
    mockProviders([baseProvider])
    const host = await renderPanel()
    await openEdit(host)
    await toggleCompatibility(host)

    expect(host.querySelector('[data-testid="compatibility-supports-native-video"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="compatibility-native-audio-formats"]')).toBeTruthy()
    // Мульти-селект форматов — только в режиме «задать список».
    expect(host.querySelector('[data-testid="compatibility-native-audio-format-wav"]')).toBeNull()
  })

  it('явный «Нет» по нативному видео уходит false, а не схлопывается в «авто»', async () => {
    mockProviders([baseProvider])
    const host = await renderPanel()
    await openEdit(host)
    await toggleCompatibility(host)

    await pickOption(host, 'compatibility-supports-native-video', 'admin.compatibility.no')
    await save(host)

    expect(updatedBody().compatibility).toEqual({ supportsNativeVideo: false })
  })

  it('явный список нативных форматов аудио уходит массивом', async () => {
    mockProviders([baseProvider])
    const host = await renderPanel()
    await openEdit(host)
    await toggleCompatibility(host)

    await pickOption(host, 'compatibility-native-audio-formats', 'admin.compatibility.nativeAudioCustom')
    const chip = host.querySelector('[data-testid="compatibility-native-audio-format-wav"]') as HTMLElement
    expect(chip).toBeTruthy()
    await act(async () => {
      chip.click()
    })
    await save(host)

    expect(updatedBody().compatibility).toEqual({ nativeAudioFormats: ['wav'] })
  })

  it('«не принимает нативно» уходит пустым списком, а не «авто»', async () => {
    mockProviders([baseProvider])
    const host = await renderPanel()
    await openEdit(host)
    await toggleCompatibility(host)

    await pickOption(host, 'compatibility-native-audio-formats', 'admin.compatibility.nativeAudioNone')
    await save(host)

    expect(updatedBody().compatibility).toEqual({ nativeAudioFormats: [] })
  })

  it('сохранённые нативные параметры раскрываются в контролах', async () => {
    mockProviders([{
      ...baseProvider,
      compatibility: { supportsNativeVideo: false, nativeAudioFormats: ['wav'] },
    }])
    const host = await renderPanel()
    await openEdit(host)

    expect(
      host.querySelector('[data-testid="compatibility-supports-native-video"]')!.textContent,
    ).toContain('admin.compatibility.no')
    // Непустой список — режим «задать список»: чип формата уже нажат.
    const chip = host.querySelector('[data-testid="compatibility-native-audio-format-wav"]') as HTMLElement
    expect(chip).toBeTruthy()
    expect(chip.getAttribute('aria-pressed')).toBe('true')

    await save(host)
    expect(updatedBody().compatibility).toEqual({
      supportsNativeVideo: false,
      nativeAudioFormats: ['wav'],
    })
  })
})

describe('ProvidersPanel: провайдер по умолчанию отключён', () => {
  const base: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
    is_default: true,
  }

  it('показывает предупреждение, если провайдер по умолчанию отключён', async () => {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [{ ...base, enabled: false }],
      default_provider: 'itphx',
    })
    const host = await renderPanel()

    const warning = host.querySelector('[data-testid="providers-default-disabled-warning"]')
    expect(warning).toBeTruthy()
    expect(warning!.textContent).toContain('admin.providers.defaultDisabledWarning')
  })

  it('не показывает предупреждение, если провайдер по умолчанию включён', async () => {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [base],
      default_provider: 'itphx',
    })
    const host = await renderPanel()
    expect(host.querySelector('[data-testid="providers-default-disabled-warning"]')).toBeNull()
  })
})

describe('ProvidersPanel: timeout/retry/num_ctx — индивидуальные параметры провайдера', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  };

  function mockProviders(providers: ProviderInfo[]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    });
  }

  async function openAdd(host: HTMLElement) {
    await act(async () => {
      findButton(host, 'admin.providers.add').click();
    });
  }

  async function openEdit(host: HTMLElement) {
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click();
    });
  }

  async function save(host: HTMLElement) {
    const saveButton = host.querySelector('[data-testid="provider-save"]') as HTMLButtonElement | null;
    expect(saveButton).toBeTruthy();
    await act(async () => {
      saveButton!.click();
    });
    await act(async () => {});
  }

  function createdBody(): Record<string, unknown> {
    const call = vi.mocked(synthApi.createProvider).mock.calls.at(-1);
    expect(call).toBeTruthy();
    return call![0] as Record<string, unknown>;
  }

  function updatedBody(): Record<string, unknown> {
    const call = vi.mocked(synthApi.updateProvider).mock.calls.at(-1);
    expect(call).toBeTruthy();
    return call![1] as Record<string, unknown>;
  }

  /** Поле по тексту лейбла (i18n замокан: t(key) → key). */
  function inputByLabel(host: HTMLElement, label: string): HTMLInputElement {
    const labelEl = Array.from(host.querySelectorAll('label')).find((l) => (l.textContent ?? '').trim() === label);
    expect(labelEl).toBeTruthy();
    const input = labelEl!.parentElement!.querySelector('input') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    return input!;
  }

  it('handleEdit предзаполняет форму фактическими значениями (600/5/131072), не дефолтами 120/3/пусто — регрессия затирания', async () => {
    mockProviders([{ ...baseProvider, timeout: 600, retry: { maxAttempts: 5 }, num_ctx: 131072 }]);
    const host = await renderPanel();
    await openEdit(host);

    expect(inputByLabel(host, 'admin.providers.timeout').value).toBe('600');
    const retriesTrigger = host.querySelector('[aria-label="admin.providers.retries"]') as HTMLElement | null;
    expect(retriesTrigger).toBeTruthy();
    expect(retriesTrigger!.textContent).toContain('5');
    expect(retriesTrigger!.textContent).not.toContain('3 (admin.providers.retriesDefault)');
    const numCtxInput = host.querySelector('input[placeholder="admin.providers.numCtxPlaceholder"]') as HTMLInputElement | null;
    expect(numCtxInput).toBeTruthy();
    expect(numCtxInput!.value).toBe('131072');
  });

  it('handleEdit без правок: сохранение не затирает timeout/retry (форма шлёт фактические 600/5)', async () => {
    mockProviders([{ ...baseProvider, timeout: 600, retry: { maxAttempts: 5 }, num_ctx: 131072 }]);
    const host = await renderPanel();
    await openEdit(host);
    await save(host);

    const body = updatedBody();
    expect(body.timeout).toBe(600);
    expect(body.retry).toEqual({ maxAttempts: 5 });
    expect(body.num_ctx).toBe(131072);
  });

  it('создание: timeout дефолт 120, retry не шлётся (retries 3 — дефолт), num_ctx не шлётся', async () => {
    mockProviders([]);
    const host = await renderPanel();
    await openAdd(host);
    await setInputValue(host.querySelector('input[placeholder="https://api.example.com/v1"]') as HTMLInputElement, 'https://api.example.com/v1');
    const nameLabel = Array.from(host.querySelectorAll('label')).find((l) => (l.textContent ?? '').trim() === 'admin.providers.name')!;
    await setInputValue(nameLabel.parentElement!.querySelector('input') as HTMLInputElement, 'new-provider');
    await save(host);

    const body = createdBody();
    expect(body.timeout).toBe(120);
    expect('retry' in body).toBe(false);
    expect('num_ctx' in body).toBe(false);
  });

  it('UI-валидация: timeout 1..3600 step 1; retries — 11 опций 0..10, у 3 подпись «по умолчанию»; num_ctx placeholder про «не задано»', async () => {
    mockProviders([baseProvider]);
    const host = await renderPanel();
    await openEdit(host);

    const timeoutInput = inputByLabel(host, 'admin.providers.timeout');
    expect(timeoutInput.type).toBe('number');
    expect(Number(timeoutInput.min)).toBe(1);
    expect(Number(timeoutInput.max)).toBe(3600);
    expect(Number(timeoutInput.step)).toBe(1);

    const retriesTrigger = host.querySelector('[aria-label="admin.providers.retries"]') as HTMLElement | null;
    expect(retriesTrigger).toBeTruthy();
    await act(async () => {
      retriesTrigger!.click();
    });
    const options = Array.from(document.body.querySelectorAll('[role="option"]')) as HTMLElement[];
    expect(options).toHaveLength(11);
    const texts = options.map((o) => o.textContent ?? '');
    // Опции 0..10 (у «3» подпись «по умолчанию» — текст длиннее одного символа).
    for (let i = 0; i <= 10; i++) {
      expect(texts.some((t) => t.trim().startsWith(String(i)))).toBe(true);
    }
    const third = options.find((o) => (o.textContent ?? '').trim().startsWith('3'))!;
    expect(third.textContent).toContain('admin.providers.retriesDefault');
    // У прочих опций подписи «по умолчанию» нет.
    for (const o of options) {
      if ((o.textContent ?? '').trim() !== '3 (admin.providers.retriesDefault)') {
        expect(o.textContent).not.toContain('admin.providers.retriesDefault');
      }
    }

    const numCtxInput = host.querySelector('input[placeholder="admin.providers.numCtxPlaceholder"]') as HTMLInputElement | null;
    expect(numCtxInput).toBeTruthy();
    expect(numCtxInput!.type).toBe('number');
  });
});

describe('ProvidersPanel: результат проверки провайдера (status/reason)', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  }

  async function openPanelWithProviders() {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [baseProvider],
      default_provider: baseProvider.name,
    })
    const host = await renderPanel()
    const testButton = host.querySelector('[data-testid="provider-test-itphx"]') as HTMLButtonElement
    expect(testButton).toBeTruthy()
    return { host, testButton }
  }

  async function clickTest(host: HTMLElement) {
    const button = host.querySelector('[data-testid="provider-test-itphx"]') as HTMLButtonElement
    await act(async () => {
      button.click()
    })
    await act(async () => {})
  }

  /** Каждой причине — своё состояние и подсказка (не общий «error»). */
  it.each([
    ['ok', 'success', 'admin.providers.testOk'],
    ['degraded', 'notice', 'admin.providers.testDegraded'],
    ['auth_failed', 'error', 'admin.providers.testAuthFailed'],
    ['unreachable', 'error', 'admin.providers.testUnreachable'],
    ['timeout', 'error', 'admin.providers.testTimeout'],
    ['bad_response', 'error', 'admin.providers.testBadResponse'],
    ['not_supported', 'notice', 'admin.providers.testNotSupported'],
    ['provider_error', 'error', 'admin.providers.testProviderError'],
  ])('reason=%s → состояние %s, подпись %s', async (reason, tone, titleKey) => {
    vi.mocked(synthApi.testProvider).mockResolvedValueOnce({
      status: reason === 'ok' ? 'ok' : 'error',
      reason,
      http_status: reason === 'ok' ? 200 : 502,
      message: `provider said ${reason}`,
    })

    const { host } = await openPanelWithProviders()
    await clickTest(host)

    const block = host.querySelector('[data-testid="providers-test-result"]') as HTMLElement
    expect(block).toBeTruthy()
    expect(block.getAttribute('data-tone')).toBe(tone)
    expect(block.getAttribute('data-reason')).toBe(reason)
    expect(block.textContent).toContain(titleKey)
    // Текст причины (уже очищенный бэкендом) и HTTP-статус видны.
    expect(block.textContent).toContain(`provider said ${reason}`)
    expect(block.textContent).toContain(reason === 'ok' ? '200' : '502')
  })

  it('degraded показывает текст chat_error и подсказку про пробный вызов', async () => {
    vi.mocked(synthApi.testProvider).mockResolvedValueOnce({
      status: 'error',
      reason: 'degraded',
      http_status: 502,
      message: 'catalog fine',
      chat: 'failed',
      chat_error: { kind: 'provider_error', message: 'model call failed' },
    })

    const { host } = await openPanelWithProviders()
    await clickTest(host)

    const block = host.querySelector('[data-testid="providers-test-result"]') as HTMLElement
    expect(block.textContent).toContain('model call failed')
    expect(block.textContent).toContain('admin.providers.testChatFailed')
  })

  it('пробный вызов модели по умолчанию включён; отключение шлёт {chat:false}', async () => {
    const { host } = await openPanelWithProviders()

    await clickTest(host)
    expect(vi.mocked(synthApi.testProvider)).toHaveBeenLastCalledWith('itphx', { chat: true })

    // Тумблер «проверять вызовом модели» — по aria-label подписи.
    const toggle = host.querySelector(
      '[aria-label="admin.providers.testChat"]',
    ) as HTMLButtonElement
    expect(toggle).toBeTruthy()
    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    await clickTest(host)
    expect(vi.mocked(synthApi.testProvider)).toHaveBeenLastCalledWith('itphx', { chat: false })
    // Подсказка про расход рядом с тумблером.
    expect(host.textContent).toContain('admin.providers.testChatHint')
  })

  it('кнопка «Проверить» заблокирована на время запроса (повтор не уходит)', async () => {
    let resolveTest: ((value: unknown) => void) | undefined
    vi.mocked(synthApi.testProvider).mockImplementationOnce(
      () => new Promise((resolve) => { resolveTest = resolve }) as never,
    )

    const { host, testButton } = await openPanelWithProviders()
    await act(async () => {
      testButton.click()
    })

    // Пока запрос висит — кнопка disabled и виден индикатор проверки.
    expect(testButton.disabled).toBe(true)
    expect(host.querySelector('[data-testid="providers-test-progress"]')).toBeTruthy()

    await act(async () => {
      testButton.click()
    })
    expect(vi.mocked(synthApi.testProvider)).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveTest?.({ status: 'ok', reason: 'ok', http_status: 200 })
    })
    await act(async () => {})
    expect(testButton.disabled).toBe(false)
    expect(host.querySelector('[data-testid="providers-test-progress"]')).toBeNull()
  })

  it('сеть без ответа инстанса — своя подсказка, а не текст браузера', async () => {
    vi.mocked(synthApi.testProvider).mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const { host } = await openPanelWithProviders()
    await clickTest(host)

    const block = host.querySelector('[data-testid="providers-test-result"]') as HTMLElement
    expect(block.textContent).toContain('admin.providers.testNetworkError')
    expect(block.textContent).not.toContain('Failed to fetch')
  })
})

describe('ProvidersPanel: удаление провайдера с каскадом', () => {
  const baseProvider: ProviderInfo = {
    name: 'itphx',
    type: 'openai',
    icon: '',
    url: 'https://api.example.com/v1',
    model: 'model',
    enabled: true,
  }

  async function openPanel() {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [baseProvider],
      default_provider: baseProvider.name,
    })
    const host = await renderPanel()
    const button = host.querySelector('[data-testid="provider-delete-itphx"]') as HTMLButtonElement
    expect(button).toBeTruthy()
    return { host, button }
  }

  it('до удаления предупреждает числом моделей и сбросом дефолтов', async () => {
    vi.mocked(synthApi.getModelsPage).mockResolvedValueOnce({
      models: [],
      total: 7,
      offset: 0,
      limit: 1,
      next_offset: null,
    })

    const { host, button } = await openPanel()
    await act(async () => {
      button.click()
    })
    await act(async () => {})

    expect(vi.mocked(synthApi.getModelsPage)).toHaveBeenCalledWith({ provider: 'itphx', limit: 1 })
    const opts = mocks.confirm.mock.calls.at(-1)![0] as { title: string; message: string }
    expect(opts.title).toContain('admin.providers.confirmDelete')
    expect(opts.message).toContain('admin.providers.deleteCascade')
    expect(opts.message).toContain('"count":7')
    expect(host.querySelector('[data-testid="providers-delete-error"]')).toBeNull()
  })

  it('после успеха показывает сводку каскада (модели и очищенные дефолты)', async () => {
    vi.mocked(synthApi.getModelsPage).mockResolvedValueOnce({
      models: [],
      total: 3,
      offset: 0,
      limit: 1,
      next_offset: null,
    })
    vi.mocked(synthApi.deleteProvider).mockResolvedValueOnce({
      removed_models: 3,
      cleared_defaults: ['provider-default', 'instance-default'],
    })

    const { host, button } = await openPanel()
    await act(async () => {
      button.click()
    })
    await act(async () => {})

    const summary = host.querySelector('[data-testid="providers-delete-summary"]') as HTMLElement
    expect(summary).toBeTruthy()
    expect(summary.textContent).toContain('admin.providers.deleteSummaryTitle')
    expect(summary.textContent).toContain('"count":3')
    expect(summary.textContent).toContain('admin.providers.deleteDefaultProviderDefault')
    expect(summary.textContent).toContain('admin.providers.deleteDefaultInstanceDefault')
  })

  it('ошибку удаления показывает блоком в панели, а не глотает', async () => {
    vi.mocked(synthApi.getModelsPage).mockResolvedValueOnce({
      models: [],
      total: 0,
      offset: 0,
      limit: 1,
      next_offset: null,
    })
    vi.mocked(synthApi.deleteProvider).mockRejectedValueOnce(new Error('provider is busy'))

    const { host, button } = await openPanel()
    await act(async () => {
      button.click()
    })
    await act(async () => {})

    const block = host.querySelector('[data-testid="providers-delete-error"]') as HTMLElement
    expect(block).toBeTruthy()
    expect(block.textContent).toContain('provider is busy')
    expect(host.querySelector('[data-testid="providers-delete-summary"]')).toBeNull()
  })

  it('отказ в подтверждении не удаляет провайдера', async () => {
    mocks.confirm.mockResolvedValueOnce(false)

    const { host, button } = await openPanel()
    await act(async () => {
      button.click()
    })
    await act(async () => {})

    expect(vi.mocked(synthApi.deleteProvider)).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="providers-delete-summary"]')).toBeNull()
  })
})

describe('ProvidersPanel: расширенные параметры провайдера (keep_alive/concurrency/extra_body)', () => {
  const ollama: ProviderInfo = {
    name: 'local',
    type: 'ollama',
    icon: '',
    url: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    enabled: true,
  }

  function mockProviders(providers: ProviderInfo[]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    })
  }

  async function openAdd(host: HTMLElement) {
    await act(async () => {
      findButton(host, 'admin.providers.add').click()
    })
  }

  async function openEdit(host: HTMLElement) {
    await act(async () => {
      findButtonByLabel(host, 'admin.providers.edit').click()
    })
  }

  /** Раскрыть блок «Расширенные» (у сохранённых параметров он раскрыт сразу). */
  async function openAdvanced(host: HTMLElement) {
    const toggle = host.querySelector('[data-testid="provider-advanced-toggle"]') as HTMLElement
    expect(toggle).toBeTruthy()
    if (toggle.getAttribute('aria-expanded') !== 'true') {
      await act(async () => {
        toggle.click()
      })
    }
  }

  async function pickType(host: HTMLElement, label: string) {
    const trigger = host.querySelector('[aria-label="admin.providers.type"]') as HTMLElement
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger.click()
    })
    const option = [...document.body.querySelectorAll('[role="option"]')].find(
      (o) => (o.textContent ?? '').trim() === label,
    ) as HTMLElement | undefined
    expect(option).toBeTruthy()
    await act(async () => {
      option!.click()
    })
    await act(async () => {})
  }

  async function save(host: HTMLElement) {
    const saveButton = host.querySelector('[data-testid="provider-save"]') as HTMLButtonElement
    expect(saveButton).toBeTruthy()
    await act(async () => {
      saveButton.click()
    })
    await act(async () => {})
  }

  function updatedBody(): Record<string, unknown> {
    const call = vi.mocked(synthApi.updateProvider).mock.calls.at(-1)
    expect(call).toBeTruthy()
    return call![1] as Record<string, unknown>
  }

  function input(host: HTMLElement, testId: string): HTMLInputElement {
    const element = host.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null
    expect(element).toBeTruthy()
    return element!
  }

  it('секция «Расширенные» рендерится: раннер только у ollama, concurrency/extra_body — у всех', async () => {
    mockProviders([{ ...ollama, type: 'openai', name: 'cloud' }])
    const host = await renderPanel()
    await openAdd(host)
    await openAdvanced(host)

    // Новый провайдер по умолчанию — generic: секции раннера нет.
    expect(host.querySelector('[data-testid="provider-advanced-panel"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="provider-advanced-runner"]')).toBeNull()
    expect(host.querySelector('[data-testid="provider-advanced-performance"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="provider-extra-body"]')).toBeTruthy()

    // Смена типа на ollama — появляется секция раннера (keep_alive + быстрый выбор).
    await pickType(host, 'Ollama')
    expect(host.querySelector('[data-testid="provider-advanced-runner"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="provider-keep-alive"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="provider-keep-alive-quick"]')).toBeTruthy()
    // Поля раннера — с подсказкой (кит-контролы, единая высота).
    expect(input(host, 'provider-keep-alive').className).toContain('h-[var(--control-height)]')
    expect(input(host, 'provider-concurrency').className).toContain('h-[var(--control-height)]')

    // Обратно на openai — секция раннера скрывается, прочие остаются.
    await pickType(host, 'OpenAI')
    expect(host.querySelector('[data-testid="provider-advanced-runner"]')).toBeNull()
    expect(host.querySelector('[data-testid="provider-concurrency"]')).toBeTruthy()
  })

  it('незатронутые поля в payload не уходят: сохранение не затирает keep_alive/concurrency/extra_body', async () => {
    mockProviders([{
      ...ollama,
      keepAlive: '30m',
      concurrency: 4,
      extraBody: { top_k: 40 },
    }])
    const host = await renderPanel()
    await openEdit(host)
    await save(host)

    const body = updatedBody()
    expect('keep_alive' in body).toBe(false)
    expect('concurrency' in body).toBe(false)
    expect('extra_body' in body).toBe(false)
  })

  it('изменённые keep_alive и concurrency уходят в payload (snake_case)', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await setInputValue(input(host, 'provider-keep-alive'), '30m')
    await setInputValue(input(host, 'provider-concurrency'), '4')
    await save(host)

    const body = updatedBody()
    expect(body.keep_alive).toBe('30m')
    expect(body.concurrency).toBe(4)
    expect('extra_body' in body).toBe(false)
  })

  it('пустое значение снимает поле — в payload уходит явный null', async () => {
    mockProviders([{ ...ollama, keepAlive: '30m', concurrency: 4 }])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await setInputValue(input(host, 'provider-keep-alive'), '')
    await setInputValue(input(host, 'provider-concurrency'), '')
    await save(host)

    const body = updatedBody()
    expect(body.keep_alive).toBeNull()
    expect(body.concurrency).toBeNull()
  })

  it('extra_body: строки редактора собираются в объект, значение разбирается как JSON', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await act(async () => {
      (host.querySelector('[data-testid="provider-extra-body-add"]') as HTMLElement).click()
    })
    await act(async () => {
      (host.querySelector('[data-testid="provider-extra-body-add"]') as HTMLElement).click()
    })
    await setInputValue(input(host, 'provider-extra-body-key-0'), 'top_k')
    await setInputValue(input(host, 'provider-extra-body-value-0'), '40')
    await setInputValue(input(host, 'provider-extra-body-key-1'), 'stop')
    await setInputValue(input(host, 'provider-extra-body-value-1'), '["END", "STOP"]')
    await save(host)

    // Число — числом, массив — массивом, строка — строкой.
    expect(updatedBody().extra_body).toEqual({ top_k: 40, stop: ['END', 'STOP'] })
  })

  it('extra_body: удаление строки убирает поле; полная очистка → null', async () => {
    mockProviders([{ ...ollama, extraBody: { top_k: 40 } }])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    expect(input(host, 'provider-extra-body-key-0').value).toBe('top_k')
    await act(async () => {
      (host.querySelector('[data-testid="provider-extra-body-remove-0"]') as HTMLElement).click()
    })
    await save(host)

    expect(updatedBody().extra_body).toBeNull()
  })

  it('клиентская валидация: зарезервированный ключ не даёт сохранить и объясняет причину', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await act(async () => {
      (host.querySelector('[data-testid="provider-extra-body-add"]') as HTMLElement).click()
    })
    await setInputValue(input(host, 'provider-extra-body-key-0'), 'messages')
    await setInputValue(input(host, 'provider-extra-body-value-0'), 'x')

    const rowError = host.querySelector('[data-testid="provider-extra-body-error-0"]') as HTMLElement
    expect(rowError).toBeTruthy()
    expect(rowError.getAttribute('role')).toBe('alert')
    expect(rowError.textContent).toContain('admin.providers.advanced.extraBodyForbiddenKey')

    await save(host)
    // Запрос не ушёл вовсе, а причина видна в форме.
    expect(vi.mocked(synthApi.updateProvider)).not.toHaveBeenCalled()
    const formError = host.querySelector('[data-testid="provider-form-error"]') as HTMLElement
    expect(formError).toBeTruthy()
    expect(formError.getAttribute('role')).toBe('alert')
    expect(formError.textContent).toContain('admin.providers.advanced.extraBodyForbiddenKey')
  })

  it('клиентская валидация: набор больше 4 КБ не отправляется', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await act(async () => {
      (host.querySelector('[data-testid="provider-extra-body-add"]') as HTMLElement).click()
    })
    await setInputValue(input(host, 'provider-extra-body-key-0'), 'seed')
    await setInputValue(input(host, 'provider-extra-body-value-0'), `"${'x'.repeat(5000)}"`)

    const shared = host.querySelector('[data-testid="provider-extra-body-error"]') as HTMLElement
    expect(shared).toBeTruthy()
    expect(shared.getAttribute('role')).toBe('alert')
    expect(shared.textContent).toContain('admin.providers.advanced.extraBodyTooLarge')

    await save(host)
    expect(vi.mocked(synthApi.updateProvider)).not.toHaveBeenCalled()
  })

  it('невалидный keep_alive (слишком длинная строка) блокирует сохранение', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await setInputValue(input(host, 'provider-keep-alive'), 'x'.repeat(40))
    await save(host)

    expect(vi.mocked(synthApi.updateProvider)).not.toHaveBeenCalled()
    expect(host.textContent).toContain('admin.providers.advanced.keepAliveInvalid')
  })

  it('concurrency вне 1..64 блокирует сохранение', async () => {
    mockProviders([ollama])
    const host = await renderPanel()
    await openEdit(host)
    await openAdvanced(host)

    await setInputValue(input(host, 'provider-concurrency'), '100')
    await save(host)

    expect(vi.mocked(synthApi.updateProvider)).not.toHaveBeenCalled()
    expect(host.textContent).toContain('admin.providers.advanced.concurrencyInvalid')
  })

  it('у сохранённых расширенных параметров блок раскрыт сразу', async () => {
    mockProviders([{ ...ollama, keepAlive: '30m' }])
    const host = await renderPanel()
    await openEdit(host)

    expect(host.querySelector('[data-testid="provider-advanced-panel"]')).toBeTruthy()
    expect(input(host, 'provider-keep-alive').value).toBe('30m')
  })
})

describe('ProvidersPanel: статус локального раннера (Загружено сейчас)', () => {
  const ollama: ProviderInfo = {
    name: 'local',
    type: 'ollama',
    icon: '',
    url: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    enabled: true,
  }

  async function openPanel(providers: ProviderInfo[] = [ollama]) {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers,
      default_provider: providers[0]?.name ?? '',
    })
    const host = await renderPanel()
    return host
  }

  function runner(host: HTMLElement): HTMLElement | null {
    return host.querySelector('[data-testid="provider-runner-status"]') as HTMLElement | null
  }

  it('loaded: список моделей с VRAM и временем жизни, счётчик running', async () => {
    vi.mocked(synthApi.getProviderStatus).mockResolvedValueOnce({
      loaded: [
        {
          model: 'qwen2.5:7b',
          size: 4_700_000_000,
          sizeVram: 4_294_967_296,
          expiresAt: '2026-12-05T10:00:00Z',
        },
      ],
      running: 1,
    })

    const host = await openPanel()
    await act(async () => {})

    expect(vi.mocked(synthApi.getProviderStatus)).toHaveBeenCalledWith('local')
    const block = runner(host)!
    expect(block.getAttribute('data-state')).toBe('loaded')
    expect(block.textContent).toContain('admin.providers.runner.title')
    expect(block.textContent).toContain('qwen2.5:7b')
    // VRAM в человекочитаемом виде (4 GiB).
    expect(host.querySelector('[data-testid="provider-runner-model-vram"]')!.textContent).toContain('4 GB')
    // Время жизни — человекочитаемо, а не сырой ISO.
    const expires = host.querySelector('[data-testid="provider-runner-model-expires"]')!
    expect(expires.textContent).toContain('admin.providers.runner.expiresAt')
    expect(expires.textContent).not.toContain('2026-12-05T10:00:00Z')
    expect(host.querySelector('[data-testid="provider-runner-count"]')!.textContent).toContain('"count":1')
  })

  it('пустой список — «модели не загружены», это не ошибка', async () => {
    vi.mocked(synthApi.getProviderStatus).mockResolvedValueOnce({ loaded: [], running: 0 })

    const host = await openPanel()
    await act(async () => {})

    const block = runner(host)!
    expect(block.getAttribute('data-state')).toBe('empty')
    expect(block.textContent).toContain('admin.providers.runner.empty')
    expect(block.getAttribute('role')).toBeNull()
  })

  it('unknown — «раннер не отвечает», без аварийного тона', async () => {
    vi.mocked(synthApi.getProviderStatus).mockResolvedValueOnce({
      loaded: [],
      running: 0,
      unknown: true,
    })

    const host = await openPanel()
    await act(async () => {})

    const block = runner(host)!
    expect(block.getAttribute('data-state')).toBe('unknown')
    const text = host.querySelector('[data-testid="provider-runner-unknown"]') as HTMLElement
    expect(text.textContent).toBe('admin.providers.runner.unknown')
    expect(text.getAttribute('role')).toBeNull()
    expect(block.className).not.toContain('status-error')
  })

  it('unsupported — отдельное нейтральное состояние', async () => {
    vi.mocked(synthApi.getProviderStatus).mockResolvedValueOnce({
      loaded: [],
      running: 0,
      unsupported: true,
    })

    const host = await openPanel()
    await act(async () => {})

    const block = runner(host)!
    expect(block.getAttribute('data-state')).toBe('unsupported')
    expect(
      host.querySelector('[data-testid="provider-runner-unsupported"]')!.textContent,
    ).toBe('admin.providers.runner.unsupported')
    // Счётчик моделей у неприменимого статуса не показывается.
    expect(host.querySelector('[data-testid="provider-runner-count"]')).toBeNull()
  })

  it('после проверки провайдера статус обновляется автоматически', async () => {
    const host = await openPanel()
    await act(async () => {})
    expect(vi.mocked(synthApi.getProviderStatus)).toHaveBeenCalledTimes(1)

    const testButton = host.querySelector('[data-testid="provider-test-local"]') as HTMLButtonElement
    await act(async () => {
      testButton.click()
    })
    await act(async () => {})

    expect(vi.mocked(synthApi.testProvider)).toHaveBeenCalledWith('local', { chat: true })
    expect(vi.mocked(synthApi.getProviderStatus)).toHaveBeenCalledTimes(2)
  })

  it('«Обновить» — ручной запрос, кнопка занята на время запроса (aria-busy)', async () => {
    const host = await openPanel()
    await act(async () => {})

    let resolveStatus: ((value: unknown) => void) | undefined
    vi.mocked(synthApi.getProviderStatus).mockImplementationOnce(
      () => new Promise((resolve) => { resolveStatus = resolve }) as never,
    )

    const refresh = host.querySelector('[data-testid="provider-runner-refresh"]') as HTMLButtonElement
    expect(refresh).toBeTruthy()
    await act(async () => {
      refresh.click()
    })

    expect(refresh.getAttribute('aria-busy')).toBe('true')
    expect(refresh.disabled).toBe(true)

    await act(async () => {
      resolveStatus?.({ loaded: [], running: 0 })
    })
    await act(async () => {})

    expect(refresh.getAttribute('aria-busy')).toBeNull()
    expect(refresh.disabled).toBe(false)
    // Опроса нет: без действий человека новых запросов не появляется.
    expect(vi.mocked(synthApi.getProviderStatus)).toHaveBeenCalledTimes(2)
  })

  it('у провайдера не-раннера блока статуса нет и запрос не уходит', async () => {
    const host = await openPanel([{ ...ollama, name: 'cloud', type: 'openai' }])
    await act(async () => {})

    expect(runner(host)).toBeNull()
    expect(vi.mocked(synthApi.getProviderStatus)).not.toHaveBeenCalled()
  })

  it('отказ запроса статуса — понятный текст вместо адреса/сети браузера', async () => {
    vi.mocked(synthApi.getProviderStatus).mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const host = await openPanel()
    await act(async () => {})

    const error = host.querySelector('[data-testid="provider-runner-error"]') as HTMLElement
    expect(error.textContent).toBe('admin.providers.runner.networkError')
    expect(host.textContent).not.toContain('Failed to fetch')
  })
})

describe('ProvidersPanel: смена типа провайдера и keep_alive', () => {
  const base: ProviderInfo = {
    name: 'local',
    type: 'ollama',
    icon: '',
    url: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    enabled: true,
  }

  it('ушли с ollama — скрытое keep_alive не уходит в запрос', async () => {
    vi.mocked(synthApi.getProviders).mockResolvedValueOnce({
      providers: [base],
      default_provider: base.name,
    })
    const host = await renderPanel()
    await act(async () => {
      (host.querySelector('button[aria-label="admin.providers.edit"]') as HTMLElement).click()
    })
    await act(async () => {})

    // Блок «Расширенные» у провайдера без сохранённых параметров — свёрнут.
    await act(async () => {
      (host.querySelector('[data-testid="provider-advanced-toggle"]') as HTMLElement).click()
    })

    // Задали keep_alive у ollama…
    const keepAlive = host.querySelector('[data-testid="provider-keep-alive"]') as HTMLInputElement
    expect(keepAlive).toBeTruthy()
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(keepAlive, '30m')
      keepAlive.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // …и переключили тип на OpenAI: секция раннера скрыта, значение не отправляется.
    const typeTrigger = host.querySelector('[aria-label="admin.providers.type"]') as HTMLElement
    await act(async () => {
      typeTrigger.click()
    })
    const openai = [...document.body.querySelectorAll('[role="option"]')].find(
      (o) => (o.textContent ?? '').trim() === 'OpenAI',
    ) as HTMLElement
    await act(async () => {
      openai.click()
    })
    await act(async () => {})
    expect(host.querySelector('[data-testid="provider-keep-alive"]')).toBeNull()

    const saveButton = host.querySelector('[data-testid="provider-save"]') as HTMLButtonElement
    await act(async () => {
      saveButton.click()
    })
    await act(async () => {})

    const body = vi.mocked(synthApi.updateProvider).mock.calls.at(-1)![1] as Record<string, unknown>
    expect('keep_alive' in body).toBe(false)
    expect(body.type).toBe('openai')
  })
})
