import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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
  listPlugins: vi.fn(),
  listPluginAudit: vi.fn(),
  getPlugin: vi.fn(),
  installPlugin: vi.fn(),
  approvePlugin: vi.fn(),
  enablePlugin: vi.fn(),
  disablePlugin: vi.fn(),
  removePlugin: vi.fn(),
  updatePlugin: vi.fn(),
  getOutdatedPlugins: vi.fn(),
  rollbackPlugin: vi.fn(),
  getPluginsSettings: vi.fn(),
  updatePluginsSettings: vi.fn(),
  resetPluginsSettings: vi.fn(),
  restartInstance: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { usePluginsStore } from '@/stores/pluginsStore'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PluginsSettings } from './PluginsSettings'
import { buildPolicyPatch, formatRegistryList, parseRegistryList } from './plugins-policy-draft'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PLUGIN = {
  name: 'demo-plugin',
  version: '1.2.3',
  source: 'npm',
  trustLevel: 'trusted' as const,
  scanVerdict: 'safe' as const,
  contentHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  installedAt: '2026-10-19T10:00:00.000Z',
  updatedAt: '2026-10-19T10:00:00.000Z',
  active: false,
  serverPolicy: 'allowed' as const,
}

const POLICY_DEFAULTS = {
  enabled: true,
  executionEnabled: false,
  runtimeInstall: 'deny' as const,
  trustFloor: 'trusted' as const,
  scan: 'enabled' as const,
  promptBlockMaxChars: 4000,
  llmFilterTimeoutMs: 1000,
}

const SETTINGS = {
  plugins: {},
  defaults: POLICY_DEFAULTS,
  isOverridden: false,
  restartRequired: true,
  running: POLICY_DEFAULTS,
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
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

/** Ввод в контролируемое поле: React слушает нативный `input`. */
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

/** Ввод в контролируемую textarea: React слушает нативный `input`. */
async function typeIntoTextarea(
  container: HTMLElement,
  testId: string,
  value: string,
): Promise<void> {
  const el = byTestId(container, testId) as HTMLTextAreaElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function renderSettings(roles: string[] = ['ADMIN']): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({ settingsShowAdvanced: true, settingsFocus: null })
  useAuthStore.setState({
    user: {
      id: 'user',
      username: 'user',
      email: null,
      roles,
    },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <PluginsSettings />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await flush()
  await flush()
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  // Сигнал события шины `pluginsupdated` — каждый тест начинает с нуля.
  usePluginsStore.setState({ revision: 0 })
  mocks.listPlugins.mockResolvedValue([])
  mocks.listPluginAudit.mockResolvedValue([])
  mocks.getPluginsSettings.mockResolvedValue(SETTINGS)
  mocks.getOutdatedPlugins.mockResolvedValue([])
  mocks.updatePluginsSettings.mockResolvedValue(SETTINGS)
  mocks.confirm.mockResolvedValue(true)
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
describe('PluginsSettings — реестры (хелперы)', () => {
  it('parseRegistryList чистит строки, пустые и дубликаты', () => {
    expect(parseRegistryList('').length).toBe(0)
    expect(parseRegistryList('  https://a.example.com  \n\nhttps://b.example.com\nhttps://a.example.com')).toEqual([
      'https://a.example.com',
      'https://b.example.com',
    ])
    expect(parseRegistryList([' https://a.example.com ', ' '])).toEqual(['https://a.example.com'])
  })

  it('formatRegistryList склеивает по одному URL в строке', () => {
    expect(formatRegistryList(undefined)).toBe('')
    expect(formatRegistryList(['https://a.example.com', 'https://b.example.com'])).toBe(
      'https://a.example.com\nhttps://b.example.com',
    )
  })

  it('buildPolicyPatch не отправляет пустой registry и нормализует trustedRegistries', () => {
    const patch = buildPolicyPatch({
      ...POLICY_DEFAULTS,
      registry: '  ',
      trustedRegistries: ['https://a.example.com', '', 'https://a.example.com '],
    })
    expect('registry' in patch).toBe(false)
    expect(patch.trustedRegistries).toEqual(['https://a.example.com'])
    // Остальные ключи политики остаются в патче как раньше.
    expect(patch.promptBlockMaxChars).toBe(4000)
  })
})

describe('PluginsSettings — доступные обновления', () => {
  it('плагин с available получает бейдж «Доступно обновление»', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockResolvedValue([
      {
        name: 'demo-plugin',
        current: '1.2.3',
        available: '1.3.0',
        registry: 'https://registry.npmjs.org',
      },
    ])
    const container = await renderSettings()

    expect(mocks.getOutdatedPlugins).toHaveBeenCalled()
    expect(byTestId(container, 'plugins-outdated-badge-demo-plugin')?.textContent).toBe(
      'Update available: 1.3.0',
    )
  })

  it('плагин без обновления (available: null) остаётся без бейджа', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockResolvedValue([
      { name: 'demo-plugin', current: '1.2.3', available: null },
    ])
    const container = await renderSettings()

    expect(byTestId(container, 'plugins-outdated-badge-demo-plugin')).toBeNull()
    expect(byTestId(container, 'plugins-item-demo-plugin')).toBeTruthy()
  })

  it('«Обновить» у плагина с доступной версией передаёт version и перечитывает outdated', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockResolvedValue([
      { name: 'demo-plugin', current: '1.2.3', available: '1.3.0' },
    ])
    mocks.updatePlugin.mockResolvedValue({
      outcome: 'updated',
      name: 'demo-plugin',
      version: '1.3.0',
      previousVersion: '1.2.3',
      contentHash: PLUGIN.contentHash,
    })
    const container = await renderSettings()

    expect(mocks.getOutdatedPlugins).toHaveBeenCalledTimes(1)

    await clickTestId(container, 'plugins-update-demo-plugin')

    expect(mocks.updatePlugin).toHaveBeenCalledWith({ name: 'demo-plugin', version: '1.3.0' })
    expect(mocks.listPlugins.mock.calls.length).toBeGreaterThan(1)
    expect(mocks.getOutdatedPlugins.mock.calls.length).toBeGreaterThan(1)
  })

  it('ошибка обновления не роняет список и тоже перечитывает его', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockResolvedValue([
      { name: 'demo-plugin', current: '1.2.3', available: '1.3.0' },
    ])
    mocks.updatePlugin.mockRejectedValue(
      Object.assign(new Error('runtimeInstall=deny'), {
        status: 403,
        code: 'PLUGINS_RUNTIME_INSTALL_DISABLED',
      }),
    )
    const container = await renderSettings()

    await clickTestId(container, 'plugins-update-demo-plugin')

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('runtimeInstall=deny'),
      }),
    )
    expect(mocks.listPlugins.mock.calls.length).toBeGreaterThan(1)
    expect(byTestId(container, 'plugins-item-demo-plugin')).toBeTruthy()
  })

  it('ошибка проверки обновлений не ломает список (best-effort)', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockRejectedValue(new Error('registry is unreachable'))
    const container = await renderSettings()

    expect(byTestId(container, 'plugins-item-demo-plugin')).toBeTruthy()
    expect(byTestId(container, 'plugins-error')).toBeNull()
    expect(byTestId(container, 'plugins-outdated-error')?.textContent).toContain(
      'registry is unreachable',
    )
  })

  it('ошибка реестра по одному плагину показывается подсказкой в его карточке', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    mocks.getOutdatedPlugins.mockResolvedValue([
      { name: 'demo-plugin', current: '1.2.3', available: null, error: 'npm 503' },
    ])
    const container = await renderSettings()

    expect(byTestId(container, 'plugins-outdated-item-error-demo-plugin')?.textContent).toContain(
      'npm 503',
    )
    expect(byTestId(container, 'plugins-outdated-badge-demo-plugin')).toBeNull()
  })

  it('кнопка «Проверить обновления» перечитывает статусы', async () => {
    mocks.listPlugins.mockResolvedValue([PLUGIN])
    const container = await renderSettings()

    expect(mocks.getOutdatedPlugins).toHaveBeenCalledTimes(1)

    await clickTestId(container, 'plugins-outdated-refresh')

    expect(mocks.getOutdatedPlugins).toHaveBeenCalledTimes(2)
  })
})

describe('PluginsSettings — реестр и доверенные реестры', () => {
  const DEFAULTS_WITH_REGISTRY = {
    ...POLICY_DEFAULTS,
    registry: 'https://registry.npmjs.org',
    trustedRegistries: ['https://npm.example.com'],
  }
  const SETTINGS_WITH_REGISTRY = {
    ...SETTINGS,
    plugins: {},
    defaults: DEFAULTS_WITH_REGISTRY,
    running: DEFAULTS_WITH_REGISTRY,
  }

  it('поля показывают сохранённые значения', async () => {
    mocks.getPluginsSettings.mockResolvedValue(SETTINGS_WITH_REGISTRY)
    const container = await renderSettings()

    const registry = byTestId(container, 'plugins-policy-registry') as HTMLInputElement
    expect(registry.value).toBe('https://registry.npmjs.org')
    const trusted = byTestId(
      container,
      'plugins-policy-trusted-registries',
    ) as HTMLTextAreaElement
    expect(trusted.value).toBe('https://npm.example.com')
  })

  it('PUT уходит с registry и trustedRegistries (по одному URL в строке → массив)', async () => {
    mocks.getPluginsSettings.mockResolvedValue(SETTINGS_WITH_REGISTRY)
    const container = await renderSettings()

    await typeInto(container, 'plugins-policy-registry', 'https://npm.example.org')
    await typeIntoTextarea(
      container,
      'plugins-policy-trusted-registries',
      'https://a.example.com\n\nhttps://b.example.com\n',
    )
    await clickTestId(container, 'plugins-policy-save')

    expect(mocks.updatePluginsSettings).toHaveBeenCalled()
    const patch = mocks.updatePluginsSettings.mock.calls[0][0] as Record<string, unknown>
    expect(patch.registry).toBe('https://npm.example.org')
    expect(patch.trustedRegistries).toEqual(['https://a.example.com', 'https://b.example.com'])
    // Остальные поля политики сохраняются в том же патче.
    expect(patch.promptBlockMaxChars).toBe(4000)
    expect(patch.enabled).toBe(true)
  })

  it('пустое поле реестра не отправляется (Zod-схема роута не принимает пустой URL)', async () => {
    mocks.getPluginsSettings.mockResolvedValue(SETTINGS_WITH_REGISTRY)
    const container = await renderSettings()

    await typeInto(container, 'plugins-policy-registry', '   ')
    await clickTestId(container, 'plugins-policy-save')

    expect(mocks.updatePluginsSettings).toHaveBeenCalled()
    const patch = mocks.updatePluginsSettings.mock.calls[0][0] as Record<string, unknown>
    expect('registry' in patch).toBe(false)
  })

  it('пустой список доверенных реестров отправляется как []', async () => {
    mocks.getPluginsSettings.mockResolvedValue(SETTINGS_WITH_REGISTRY)
    const container = await renderSettings()

    await typeIntoTextarea(container, 'plugins-policy-trusted-registries', '\n\n')
    await clickTestId(container, 'plugins-policy-save')

    const patch = mocks.updatePluginsSettings.mock.calls[0][0] as Record<string, unknown>
    expect(patch.trustedRegistries).toEqual([])
  })

  it('ошибка сервера при сохранении показывается уведомлением', async () => {
    mocks.getPluginsSettings.mockResolvedValue(SETTINGS_WITH_REGISTRY)
    mocks.updatePluginsSettings.mockRejectedValue(
      Object.assign(new Error('Ожидается абсолютный http(s)-URL реестра npm'), {
        status: 400,
        code: 'VALIDATION_ERROR',
      }),
    )
    const container = await renderSettings()

    await typeInto(container, 'plugins-policy-registry', 'not a url')
    await clickTestId(container, 'plugins-policy-save')

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Ожидается абсолютный http(s)-URL'),
      }),
    )
  })
})
