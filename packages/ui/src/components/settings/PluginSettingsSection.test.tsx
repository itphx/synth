import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// persist (zustand) в useUIStore/useAuthStore пишет в localStorage — в Node/vitest его нет.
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

const mocks = vi.hoisted(() => ({
  getPluginSettings: vi.fn(),
  updatePluginSettings: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { PackSettingsSchema } from '@itphx/synth-shared'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { usePluginsStore } from '@/stores/pluginsStore'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  PluginSettingsForm,
  PluginSettingsSection,
  buildSchemaDefaults,
  cleanSettingsValues,
  mergeSettingsWithDefaults,
} from './PluginSettingsSection'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const SCHEMA: PackSettingsSchema = {
  type: 'object',
  title: 'Настройки демо',
  properties: {
    enabled: { type: 'boolean', title: 'Включено', default: true },
    limit: { type: 'integer', title: 'Лимит', minimum: 1, maximum: 20, default: 6 },
    score: { type: 'number', title: 'Порог', minimum: 0, maximum: 1, default: 0.5 },
    model: { type: 'string', title: 'Модель', default: '' },
    mode: { type: 'string', title: 'Режим', enum: ['a', 'b'], default: 'a' },
    nested: {
      type: 'object',
      title: 'Вложенное',
      description: 'Группа полей',
      properties: {
        flag: { type: 'boolean', title: 'Флаг', default: false },
        count: { type: 'integer', title: 'Счётчик', minimum: 0, maximum: 10, default: 3 },
      },
    },
  },
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>{node}</TooltipProvider>
      </I18nProvider>,
    )
  })
  await flush()
  await flush()
  return container
}

async function typeInto(container: HTMLElement, testId: string, value: string): Promise<void> {
  const el = byTestId(container, testId) as HTMLInputElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function clickTestId(container: HTMLElement, testId: string): Promise<void> {
  const el = byTestId(container, testId)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
  await flush()
}

async function selectOption(container: HTMLElement, triggerTestId: string, optionText: string) {
  const trigger = byTestId(container, triggerTestId)
  expect(trigger, `триггер ${triggerTestId}`).toBeTruthy()
  await act(async () => {
    ;(trigger as HTMLElement).click()
  })
  const options = [...document.body.querySelectorAll('[role="option"]')] as HTMLElement[]
  const option = options.find((item) => item.textContent?.trim() === optionText)
  expect(option, `опция «${optionText}»`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
  await flush()
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  usePluginsStore.setState({ revision: 0 })
  mocks.getPluginSettings.mockResolvedValue({
    plugin: 'demo-plugin',
    settings: {},
    schema: SCHEMA,
  })
  mocks.updatePluginSettings.mockImplementation(
    async (_name: string, settings: Record<string, unknown>) => ({
      plugin: 'demo-plugin',
      settings,
    }),
  )
})

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
})

describe('PluginSettingsSection — вспомогательные функции', () => {
  it('дефолты строятся по схеме, включая вложенные объекты', () => {
    expect(buildSchemaDefaults(SCHEMA.properties)).toEqual({
      enabled: true,
      limit: 6,
      score: 0.5,
      model: '',
      mode: 'a',
      nested: { flag: false, count: 3 },
    })
  })

  it('сохранённые значения перекрывают дефолты, вложенные сливаются', () => {
    expect(
      mergeSettingsWithDefaults(SCHEMA, { limit: 10, nested: { count: 7 } }),
    ).toEqual({
      enabled: true,
      limit: 10,
      score: 0.5,
      model: '',
      mode: 'a',
      nested: { flag: false, count: 7 },
    })
  })

  it('cleanSettingsValues убирает undefined (в т.ч. вложенные)', () => {
    expect(cleanSettingsValues({ a: 1, b: undefined, nested: { c: undefined, d: 2 } })).toEqual({
      a: 1,
      nested: { d: 2 },
    })
  })
})

describe('PluginSettingsSection — форма из схемы', () => {
  it('рендерит все типы полей: boolean/number/string/enum/object', async () => {
    const container = await mount(
      <PluginSettingsSection pluginName="demo-plugin" />,
    )

    expect(mocks.getPluginSettings).toHaveBeenCalledWith('demo-plugin')
    expect(byTestId(container, 'plugin-settings-form')).toBeTruthy()

    // boolean → переключатель
    const toggle = container.querySelector('[role="switch"][aria-label="Включено"]')
    expect(toggle).toBeTruthy()
    expect(toggle?.getAttribute('aria-checked')).toBe('true')

    // integer/number → числовые поля со значениями дефолтов
    expect((byTestId(container, 'plugin-setting-limit') as HTMLInputElement).value).toBe('6')
    expect((byTestId(container, 'plugin-setting-score') as HTMLInputElement).value).toBe('0.5')
    expect((byTestId(container, 'plugin-setting-limit') as HTMLInputElement).min).toBe('1')
    expect((byTestId(container, 'plugin-setting-limit') as HTMLInputElement).max).toBe('20')

    // string → текстовое поле
    expect((byTestId(container, 'plugin-setting-model') as HTMLInputElement).value).toBe('')

    // string с enum → select
    expect(byTestId(container, 'plugin-setting-mode')).toBeTruthy()

    // object → группа с подзаголовком и вложенными полями
    const group = byTestId(container, 'plugin-setting-group-nested')
    expect(group).toBeTruthy()
    expect(group?.textContent).toContain('Вложенное')
    expect((byTestId(container, 'plugin-setting-nested.count') as HTMLInputElement).value).toBe('3')
    expect(
      container.querySelector('[role="switch"][aria-label="Флаг"]')?.getAttribute('aria-checked'),
    ).toBe('false')
  })

  it('сохранение шлёт PUT с введёнными значениями (boolean/number/string/enum/object)', async () => {
    const container = await mount(
      <PluginSettingsSection pluginName="demo-plugin" />,
    )

    // boolean: переключаем true → false
    const enabledToggle = container.querySelector(
      '[role="switch"][aria-label="Включено"]',
    ) as HTMLElement
    await act(async () => {
      enabledToggle.click()
    })
    await flush()

    // integer: 6 → 10; number остаётся дефолтом
    await typeInto(container, 'plugin-setting-limit', '10')
    // string: пусто → «model-x»
    await typeInto(container, 'plugin-setting-model', 'model-x')
    // enum: a → b
    await selectOption(container, 'plugin-setting-mode', 'b')
    // object: вложенное число 3 → 5
    await typeInto(container, 'plugin-setting-nested.count', '5')

    await clickTestId(container, 'plugin-settings-save')

    expect(mocks.updatePluginSettings).toHaveBeenCalledTimes(1)
    expect(mocks.updatePluginSettings).toHaveBeenCalledWith('demo-plugin', {
      enabled: false,
      limit: 10,
      score: 0.5,
      model: 'model-x',
      mode: 'b',
      nested: { flag: false, count: 5 },
    })
    // Успех: статус «Сохранено» и уведомление.
    expect(byTestId(container, 'plugin-settings-saved')).toBeTruthy()
    expect(mocks.notify).toHaveBeenCalled()
  })

  it('ошибка валидации сервера показывается в форме', async () => {
    mocks.updatePluginSettings.mockRejectedValue(
      Object.assign(new Error('VALIDATION_ERROR: limit: значение больше максимума (20)'), {
        status: 400,
        code: 'VALIDATION_ERROR',
      }),
    )
    const container = await mount(<PluginSettingsSection pluginName="demo-plugin" />)

    await typeInto(container, 'plugin-setting-limit', '100')
    await clickTestId(container, 'plugin-settings-save')

    const error = byTestId(container, 'plugin-settings-error')
    expect(error?.textContent).toContain('значение больше максимума')
    expect(byTestId(container, 'plugin-settings-saved')).toBeNull()
  })

  it('схемы нет — форма не показывается, выводится сообщение', async () => {
    mocks.getPluginSettings.mockResolvedValue({ plugin: 'demo-plugin', settings: {} })
    const container = await mount(<PluginSettingsSection pluginName="demo-plugin" />)

    expect(byTestId(container, 'plugin-settings-form')).toBeNull()
    expect(byTestId(container, 'plugin-settings-no-schema')).toBeTruthy()
  })

  it('ошибка загрузки настроек показывается в секции', async () => {
    mocks.getPluginSettings.mockRejectedValue(new Error('plugin.not_found'))
    const container = await mount(<PluginSettingsSection pluginName="demo-plugin" />)

    expect(byTestId(container, 'plugin-settings-load-error')?.textContent).toContain(
      'plugin.not_found',
    )
  })

  it('событие plugins.updated перечитывает настройки', async () => {
    const container = await mount(<PluginSettingsSection pluginName="demo-plugin" />)
    expect(mocks.getPluginSettings).toHaveBeenCalledTimes(1)

    mocks.getPluginSettings.mockResolvedValue({
      plugin: 'demo-plugin',
      settings: { limit: 15 },
      schema: SCHEMA,
    })
    await act(async () => {
      usePluginsStore.getState().applyEvent()
    })
    await flush()
    await flush()

    expect(mocks.getPluginSettings).toHaveBeenCalledTimes(2)
    expect((byTestId(container, 'plugin-setting-limit') as HTMLInputElement).value).toBe('15')
  })

  it('чистая форма вызывает onSave с отредактированными значениями', async () => {
    const onSave = vi.fn()
    const container = await mount(
      <PluginSettingsForm schema={SCHEMA} initial={{ limit: 4 }} onSave={onSave} />,
    )

    await typeInto(container, 'plugin-setting-limit', '8')
    await clickTestId(container, 'plugin-settings-save')

    expect(onSave).toHaveBeenCalledWith({
      enabled: true,
      limit: 8,
      score: 0.5,
      model: '',
      mode: 'a',
      nested: { flag: false, count: 3 },
    })
  })
})
