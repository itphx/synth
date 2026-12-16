import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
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

const mocks = vi.hoisted(() => ({
  getMcpRegistry: vi.fn(),
  getMcpToolSettings: vi.fn(),
  getMcpNetworkPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  addMcpRegistryEntry: vi.fn(),
  updateMcpRegistryEntry: vi.fn(),
  deleteMcpRegistryEntry: vi.fn(),
  saveMcpToolSettings: vi.fn(),
  saveMcpNetworkPolicy: vi.fn(),
  saveMcpPolicy: vi.fn(),
  resetMcpSettings: vi.fn(),
  resetMcpNetworkPolicy: vi.fn(),
  resetMcpPolicy: vi.fn(),
  probeMcpServer: vi.fn(),
  checkEgress: vi.fn(),
  // PROP-145: подписи ссылок на секреты читаются стором из `GET /secrets`.
  listSecrets: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
// Стабильный notify (не в deps, но так предсказуемее).
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { TooltipProvider } from '@/components/ui/tooltip'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { McpSettings } from './McpSettings'
import { useMcpStore } from '@/stores/mcpStore'
import { useAuthStore } from '@/stores/authStore'
import { useSecretsStore } from '@/stores/secretsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const ENTRY_SYS = {
  schemaVersion: 2,
  id: 'e-sys',
  name: 'sys',
  config: { type: 'http', url: 'http://sys/mcp', description: 'System server' },
  origin: 'instance',
  scopeId: null,
  author: null,
  trust: 'builtin',
  enabled: true,
  enabledByDefault: true,
  createdAt: '',
  updatedAt: '',
}

const ENTRY_COMMUNITY = {
  schemaVersion: 2,
  id: 'e-com',
  name: 'community',
  config: { type: 'http', url: 'http://c/mcp', description: 'Community server' },
  origin: 'instance',
  scopeId: null,
  author: { userId: 'u1', username: 'alice' },
  trust: 'community',
  enabled: true,
  enabledByDefault: false,
  createdAt: '',
  updatedAt: '',
}

/** PROP-146: проектная запись — видна админу, но правится в панели проекта. */
const ENTRY_PROJECT = {
  schemaVersion: 2,
  id: 'e-prj',
  name: 'prj',
  config: { type: 'http', url: 'http://prj/mcp', description: 'Project server' },
  origin: 'project',
  scopeId: 'p1',
  author: { userId: 'u1', username: 'alice' },
  trust: 'community',
  enabled: true,
  enabledByDefault: false,
  createdAt: '',
  updatedAt: '',
}

/**
 * PROP-145: метаданные секрета vault, на которые ссылается запись реестра.
 * Значения секрета в метаданных нет и быть не может — только имя и вид.
 */
const SECRET_INSTANCE: VaultSecretMeta = {
  id: 'sec_inst',
  name: 'gitverse-token',
  scope: 'instance',
  projectId: null,
  kind: 'token',
  mask: 'mask:aaaaaaaaaaaa',
  hasRefresh: false,
  state: 'active',
  initialized: true,
  revealable: true,
  createdBy: 'u1',
  createdAt: '',
  updatedAt: '',
}

/** PROP-145: instance-запись реестра со ссылкой на секрет vault. */
const ENTRY_SECRET = {
  ...ENTRY_COMMUNITY,
  id: 'e-sec',
  name: 'vaulted',
  config: {
    type: 'http',
    url: 'http://v/mcp',
    description: 'Vault-backed server',
    auth: { kind: 'secret', secretId: 'sec_inst', scope: 'instance' },
  },
}

/** Ответ сервера с машинным кодом отказа (`base.fetchJSON` кладёт код в `code`). */
const apiError = (status: number, code: string, message = 'error'): Error =>
  Object.assign(new Error(message), { status, code })

/** Установить значение в React-инпут (native setter + input event). */
async function setInputValue(el: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function renderSettings(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({ settingsShowAdvanced: true, settingsFocus: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <McpSettings />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

/** Открывает Base UI select и кликает опцию по подписи (опции рендерятся в portal). */
async function selectOption(trigger: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    trigger.click()
  })
  const allOptions = [...document.body.querySelectorAll('[role="option"]')]
  const option = allOptions.find(
    (o) => o.textContent?.trim().startsWith(label),
  ) as HTMLElement | undefined
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
}

beforeEach(() => {
  mocks.getMcpRegistry.mockResolvedValue({ entries: [ENTRY_SYS, ENTRY_COMMUNITY, ENTRY_PROJECT] })
  mocks.getMcpToolSettings.mockResolvedValue({ servers: {} })
  mocks.getMcpNetworkPolicyInfo.mockResolvedValue({
    policy: { mode: 'deny', list: ['10.0.0.0/8'] },
    isOverridden: false,
    defaults: { mode: 'deny', list: ['10.0.0.0/8'] },
  })
  mocks.addMcpRegistryEntry.mockResolvedValue(ENTRY_COMMUNITY)
  mocks.updateMcpRegistryEntry.mockResolvedValue(ENTRY_COMMUNITY)
  mocks.deleteMcpRegistryEntry.mockResolvedValue({ success: true })
  mocks.saveMcpToolSettings.mockResolvedValue({ servers: {} })
  mocks.saveMcpNetworkPolicy.mockImplementation(async (p: unknown) => p)
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.saveMcpPolicy.mockImplementation(async (p: unknown) => p)
  mocks.resetMcpSettings.mockResolvedValue({ servers: {} })
  mocks.resetMcpNetworkPolicy.mockResolvedValue({ mode: 'deny', list: [] })
  mocks.resetMcpPolicy.mockResolvedValue('auto')
  mocks.probeMcpServer.mockResolvedValue({ name: 'sys', tools: [] })
  mocks.checkEgress.mockResolvedValue({
    allowed: true,
    addresses: ['93.184.216.34'],
    policy: { mode: 'deny', list: ['10.0.0.0/8'], exceptions: [] },
  })
  // PROP-145: метаданные секретов скоупа (значений тут нет по определению).
  mocks.listSecrets.mockImplementation(
    async (ref: { scope: string; projectId: string | null }) => {
      const secrets = ref.scope === 'project' ? [] : [SECRET_INSTANCE]
      return { secrets, total: secrets.length, offset: 0, limit: 50, next_offset: null }
    },
  )

  useMcpStore.setState({
    registry: null,
    loading: false,
    error: null,
    toolSettings: null,
    toolSettingsLoading: false,
    toolSettingsError: null,
    networkPolicy: null,
    networkPolicyDefaults: null,
    networkPolicyLoading: false,
    networkPolicyError: null,
  })
  useAuthStore.setState({ user: { id: 'u1', username: 'alice', roles: ['ADMIN'] } as never })
  // PROP-145: подписи секретов читаются из общего стора — снимок предыдущего
  // теста не должен перетекать в следующий (иначе запроса к `listSecrets` нет).
  useSecretsStore.setState({ items: {}, refs: {}, loading: {}, error: {}, revision: 0 })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
})

describe('McpSettings — реестр MCP (ADR-071 §2.5, PROP-146)', () => {
  it('показывает скоуп записи, trust и автора', async () => {
    const container = await renderSettings()
    const sysRow = container.querySelector('[data-testid="mcp-registry-sys"]')!
    expect(sysRow.textContent).toContain(enDict['mcp.origin.instance'])
    expect(sysRow.textContent).toContain('trusted')

    const comRow = container.querySelector('[data-testid="mcp-registry-community"]')!
    expect(comRow.textContent).toContain(enDict['mcp.origin.instance'])
    expect(comRow.textContent).toContain('community')
    expect(comRow.textContent).toContain('author: alice')

    // PROP-146: бейдж проектной записи и подсказка, где она правится.
    const prjRow = container.querySelector('[data-testid="mcp-registry-prj"]')!
    expect(prjRow.textContent).toContain(enDict['mcp.origin.project'])
    expect(prjRow.textContent).toContain(enDict['mcp.registry.projectManagedInProject'])
  })

  it('проектная запись: правка/удаление скрыты, тумблера «по умолчанию» нет', async () => {
    const container = await renderSettings()
    const prjRow = container.querySelector('[data-testid="mcp-registry-prj"]')!
    // Действия живут в панели проекта — там известно право редактирования проекта.
    expect(prjRow.querySelector('button[aria-label="Edit"]')).toBeNull()
    expect(prjRow.querySelector('button[aria-label="Delete"]')).toBeNull()
    // `enabledByDefault` — свойство instance-записи: у проектной его нет.
    expect(prjRow.querySelectorAll('button[role="switch"]')).toHaveLength(1)

    // У instance-записи оба тумблера и действия на месте.
    const sysRow = container.querySelector('[data-testid="mcp-registry-sys"]')!
    expect(sysRow.querySelectorAll('button[role="switch"]')).toHaveLength(2)
    expect(sysRow.querySelector('button[aria-label="Edit"]')).not.toBeNull()
  })

  it('ADMIN видит опцию stdio и не видит ограничение', async () => {
    const container = await renderSettings()
    expect(container.textContent).not.toContain('stdio servers can only be added by an administrator')
  })

  it('не-ADMIN видит пояснение, что stdio добавляет только администратор', async () => {
    useAuthStore.setState({ user: { id: 'u1', username: 'alice', roles: ['USER'] } as never })
    const container = await renderSettings()
    // Открыть форму добавления.
    const addButton = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add'))!
    await act(async () => {
      addButton.click()
    })
    expect(container.textContent).toContain('stdio servers can only be added by an administrator')
  })

  it('права: не-ADMIN не управляет instance-записями (авторство прав не даёт)', async () => {
    // PROP-146: после миграции `user` → `instance` автор legacy-записи не должен
    // управлять общей записью инстанса.
    useAuthStore.setState({ user: { id: 'u1', username: 'alice', roles: ['USER'] } as never })
    const container = await renderSettings()
    const comRow = container.querySelector('[data-testid="mcp-registry-community"]')!
    expect(comRow.querySelector('button[aria-label="Edit"]')).toBeNull()
    expect(comRow.querySelector('button[aria-label="Delete"]')).toBeNull()
    // Мастер-флаг тоже недоступен: правку делает ADMIN.
    expect((comRow.querySelector('button[role="switch"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('права: ADMIN управляет instance-записью', async () => {
    const container = await renderSettings()
    const comRow = container.querySelector('[data-testid="mcp-registry-community"]')!
    expect(comRow.querySelector('button[aria-label="Edit"]')).not.toBeNull()
    expect(comRow.querySelector('button[aria-label="Delete"]')).not.toBeNull()
  })

  it('мастер-тумблер enabled: выключение шлёт enabled: false', async () => {
    const container = await renderSettings()
    const row = container.querySelector('[data-testid="mcp-registry-sys"]')!
    const toggles = row.querySelectorAll('button[role="switch"]')
    expect(toggles).toHaveLength(2)
    const master = toggles[0] as HTMLButtonElement
    expect(master.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      master.click()
    })
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith('e-sys', { enabled: false })
  })

  it('мастер enabled и enabledByDefault сохраняются независимо', async () => {
    const container = await renderSettings()
    const row = container.querySelector('[data-testid="mcp-registry-community"]')!
    const defaultToggle = row.querySelectorAll('button[role="switch"]')[1] as HTMLButtonElement
    expect(defaultToggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      defaultToggle.click()
    })
    await act(async () => {})
    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith('e-com', { enabledByDefault: true })
    mocks.updateMcpRegistryEntry.mockClear()

    const master = container.querySelector(
      '[data-testid="mcp-registry-community"] button[role="switch"]',
    ) as HTMLButtonElement
    await act(async () => {
      master.click()
    })
    await act(async () => {})
    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith('e-com', { enabled: false })
  })

  it('форма реестра: мастер-тумблер сохраняется в enabled', async () => {
    const container = await renderSettings()
    const row = container.querySelector('[data-testid="mcp-registry-community"]')!
    await act(async () => {
      ;(row.querySelector('button[aria-label="Edit"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    expect(nameInput).toBeTruthy()
    const form = nameInput.closest('section')!
    // В форме — мастер `enabled` и `enabledByDefault` (два тумблера).
    const switches = form.querySelectorAll('button[role="switch"]')
    expect(switches.length).toBeGreaterThanOrEqual(2)
    const master = switches[0] as HTMLButtonElement
    expect(master.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      master.click()
    })
    const save = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    expect(save).toBeTruthy()
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith(
      'e-com',
      expect.objectContaining({ enabled: false }),
    )
  })
})

// PROP-125: режим доставки сервера в локальные сессии гибрида.
describe('McpSettings — режим доставки в гибрид (PROP-125)', () => {
  /** Открыть форму редактирования записи реестра. */
  async function openEdit(container: HTMLElement, name: string): Promise<HTMLElement> {
    const row = container.querySelector(`[data-testid="mcp-registry-${name}"]`)!
    const edit = row.querySelector('button[aria-label="Edit"]') as HTMLButtonElement
    await act(async () => {
      edit.click()
    })
    await act(async () => {})
    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    return nameInput.closest('section')!
  }

  it('смена режима на tools уходит в обновление записи', async () => {
    const container = await renderSettings()
    const form = await openEdit(container, 'community')

    const trigger = form.querySelector(`[aria-label="${enDict['mcp.remoteMode.label']}"]`) as HTMLElement
    expect(trigger).not.toBeNull()
    await selectOption(trigger, enDict['mcp.remoteMode.tools'])

    const save = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith(
      'e-com',
      expect.objectContaining({ remoteMode: 'tools' }),
    )
  })

  it('запись без remoteMode открывается в режиме auto', async () => {
    const container = await renderSettings()
    const form = await openEdit(container, 'sys')

    const trigger = form.querySelector(`[aria-label="${enDict['mcp.remoteMode.label']}"]`) as HTMLElement
    expect(trigger).not.toBeNull()
    expect(trigger.textContent).toContain(enDict['mcp.remoteMode.auto'])
  })

  it('сохранение без правки режима уходит с auto', async () => {
    const container = await renderSettings()
    const form = await openEdit(container, 'community')

    const save = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith(
      'e-com',
      expect.objectContaining({ remoteMode: 'auto' }),
    )
  })
})

describe('McpSettings — политика MCP (ADR-071 §2.3)', () => {
  it('ADMIN видит карточку «MCP policy» и сохраняет выбранное значение', async () => {
    const container = await renderSettings()

    expect(mocks.getMcpPolicyInfo).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('MCP policy')
    // Текущее значение подтянуто с сервера и видно в триггере селекта.
    expect(container.textContent).toContain('auto')

    const saveButton = container.querySelector('[data-testid="mcp-policy-save"]') as HTMLButtonElement
    expect(saveButton).not.toBeNull()
    // Политика на дефолте: Save/Cancel disabled, Reset — серая и disabled.
    expect(saveButton.disabled).toBe(true)
    const resetButton = container.querySelector('[data-testid="mcp-policy-reset"]') as HTMLButtonElement
    expect(resetButton.disabled).toBe(true)
    expect(resetButton.className).toContain('border-muted-foreground')

    // Меняем значение — появляется dirty.
    const card = saveButton.closest('section')!
    const trigger = card.querySelector('[role="combobox"]') as HTMLElement
    await selectOption(trigger, 'available')

    // Изменённое значение: Save/Cancel активны, Reset — цветная.
    expect(saveButton.disabled).toBe(false)
    expect(resetButton.disabled).toBe(false)
    expect(resetButton.className).toContain('border-primary')

    await act(async () => {
      saveButton.click()
    })
    await act(async () => {})

    expect(mocks.saveMcpPolicy).toHaveBeenCalledWith('available')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', category: 'system' }),
    )
  })

  it('использует шапку SettingsPage с заголовком «MCP Servers»', async () => {
    const container = await renderSettings()
    const header = container.querySelector('header')
    expect(header).not.toBeNull()
    expect(header!.textContent).toContain('MCP Servers')
    // Политика MCP описывается как относящаяся только к MCP-инструментам.
    expect(container.textContent).toContain('Applies to MCP tools only')
  })

  it('кнопка добавления вынесена в шапку (actions)', async () => {
    const container = await renderSettings()
    const header = container.querySelector('header')!
    const addButton = header.querySelector('[data-testid="mcp-admin-add"]') as HTMLButtonElement
    expect(addButton).not.toBeNull()
    expect(addButton.className).toContain('bg-primary')
  })

  it('все кнопки «Сохранить» — единый вид', async () => {
    const container = await renderSettings()
    const saveButtons = [...container.querySelectorAll('button')].filter(
      (b) => b.textContent?.trim() === 'Save',
    )
    expect(saveButtons.length).toBeGreaterThanOrEqual(3)
    for (const btn of saveButtons) {
      expect(btn.className).toContain('bg-primary')
      expect(btn.className).toContain('text-primary-foreground')
      expect(btn.className).toContain('text-xs')
      expect(btn.className).toContain('font-medium')
      expect(btn.className).toContain('rounded-lg')
      expect(btn.className).toContain('focus-visible:ring-2')
      expect(btn.className).not.toContain('active:scale-[0.96]')
      expect(btn.className).not.toContain('transition-[transform,opacity]')
    }
  })

  it('в блоках доступности, политики и сети есть Cancel', async () => {
    const container = await renderSettings()
    expect(container.querySelector('[data-testid="mcp-availability-cancel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="mcp-policy-cancel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="mcp-network-cancel"]')).not.toBeNull()
  })

  it('порядок блоков: реестр → доступность → политика → сеть', async () => {
    const container = await renderSettings()
    const registry = container.querySelector('[data-testid="mcp-registry-list"]')!
    const availability = container.querySelector('[data-testid="mcp-availability-save"]')!
    const policy = container.querySelector('[data-testid="mcp-policy-save"]')!
    const network = container.querySelector('[data-testid="mcp-network-policy"]')!
    expect(registry.compareDocumentPosition(availability) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(availability.compareDocumentPosition(policy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(policy.compareDocumentPosition(network) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('Cancel в блоке доступности откатывает черновик', async () => {
    const container = await renderSettings()
    const cancel = container.querySelector('[data-testid="mcp-availability-cancel"]') as HTMLButtonElement
    expect(cancel).not.toBeNull()
    const card = cancel.closest('section')!
    const toggles = card.querySelectorAll('[role="switch"]')
    expect(toggles.length).toBeGreaterThan(0)
    const firstToggle = toggles[0] as HTMLButtonElement
    const before = firstToggle.getAttribute('aria-checked')
    await act(async () => {
      firstToggle.click()
    })
    expect((toggles[0] as HTMLButtonElement).getAttribute('aria-checked')).not.toBe(before)

    await act(async () => {
      cancel.click()
    })
    expect((toggles[0] as HTMLButtonElement).getAttribute('aria-checked')).toBe(before)
  })
})

describe('McpSettings — сетевая политика (ADR-071 §2.3.1 / ADR-072)', () => {
  it('ADMIN видит секцию и сохраняет allow-режим со списком', async () => {
    mocks.getMcpNetworkPolicyInfo.mockResolvedValue({
      policy: { mode: 'allow', list: ['10.0.0.0/8'] },
      isOverridden: true,
      defaults: { mode: 'deny', list: [] },
    })
    const container = await renderSettings()
    const section = container.querySelector('[data-testid="mcp-network-policy"]')
    expect(section).not.toBeNull()

    // Нативный select заменён на Kit SelectField.
    expect(section!.querySelector('select')).toBeNull()
    expect(section!.querySelector('[aria-label="Mode"]')).not.toBeNull()

    const saveButton = section!.querySelector('[data-testid="mcp-network-save"]') as HTMLButtonElement
    expect(saveButton).not.toBeNull()
    // Без изменений Save неактивен (dirty).
    expect(saveButton.disabled).toBe(true)

    // Добавляем адрес в список — появляется несохранённая правка.
    const input = section!.querySelector('input[placeholder="10.0.0.0/8"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '192.168.0.0/16')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const addButton = [...section!.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Add',
    ) as HTMLButtonElement
    await act(async () => {
      addButton.click()
    })
    expect(saveButton.disabled).toBe(false)

    await act(async () => {
      saveButton.click()
    })
    await act(async () => {})

    expect(mocks.saveMcpNetworkPolicy).toHaveBeenCalledWith({
      mode: 'allow',
      list: ['10.0.0.0/8', '192.168.0.0/16'],
      exceptions: [],
    })
  })

  it('исключения (chips) сохраняются вместе с политикой', async () => {
    const container = await renderSettings()
    const section = container.querySelector('[data-testid="mcp-network-policy"]')!
    const exceptionsInput = section.querySelector(
      'input[placeholder="api.example.com"]',
    ) as HTMLInputElement
    expect(exceptionsInput).not.toBeNull()

    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(exceptionsInput, '*.internal.example.com')
      exceptionsInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const addButtons = [...section.querySelectorAll('button')].filter(
      (b) => b.textContent?.trim() === 'Add',
    ) as HTMLButtonElement[]
    expect(addButtons).toHaveLength(2)
    await act(async () => {
      addButtons[1].click()
    })

    const save = section.querySelector('[data-testid="mcp-network-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(false)
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.saveMcpNetworkPolicy).toHaveBeenCalledWith({
      mode: 'deny',
      list: ['10.0.0.0/8'],
      exceptions: ['*.internal.example.com'],
    })
  })

  it('«Проверить URL» вызывает checkEgress со scope=mcp и показывает результат', async () => {
    const container = await renderSettings()
    const section = container.querySelector('[data-testid="mcp-network-policy"]')!
    const urlInput = section.querySelector(
      '[data-testid="mcp-network-check-url"]',
    ) as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(urlInput, 'https://example.com/mcp')
      urlInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      ;(section.querySelector('[data-testid="mcp-network-check-button"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(mocks.checkEgress).toHaveBeenCalledWith('mcp', 'https://example.com/mcp')
    const result = section.querySelector('[data-testid="mcp-network-check-result"]')!
    expect(result.textContent).toContain('Allowed')
    expect(result.textContent).toContain('93.184.216.34')
  })

  it('не-ADMIN не видит секцию сетевой политики', async () => {
    useAuthStore.setState({ user: { id: 'u1', username: 'alice', roles: ['USER'] } as never })
    const container = await renderSettings()
    expect(container.querySelector('[data-testid="mcp-network-policy"]')).toBeNull()
  })

  it('Reset сетевой политики серый/неактивен на серверном дефолте и активен при изменениях', async () => {
    // Серверный дефолт — deny приватных диапазонов с непустым списком.
    const serverDefault = {
      mode: 'deny' as const,
      list: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
    }
    mocks.getMcpNetworkPolicyInfo.mockResolvedValue({
      policy: { mode: serverDefault.mode, list: [...serverDefault.list] },
      isOverridden: false,
      defaults: serverDefault,
    })
    const container = await renderSettings()
    const section = container.querySelector('[data-testid="mcp-network-policy"]')!
    const resetButton = section.querySelector('[data-testid="mcp-network-reset"]') as HTMLButtonElement
    const saveButton = section.querySelector('[data-testid="mcp-network-save"]') as HTMLButtonElement

    // Текущее значение равно серверному дефолту (непустой список) → Reset серый.
    expect(section.textContent).toContain('10.0.0.0/8')
    expect(resetButton.disabled).toBe(true)
    expect(resetButton.className).toContain('border-muted-foreground')
    expect(saveButton.disabled).toBe(true)

    const trigger = section.querySelector('[aria-label="Mode"]') as HTMLElement
    await selectOption(trigger, 'allow')

    expect(resetButton.disabled).toBe(false)
    expect(resetButton.className).toContain('border-primary')
    expect(saveButton.disabled).toBe(false)
  })
})

describe('McpSettings — reset через API (ADR-072)', () => {
  it('Reset доступности серый/неактивен на серверном дефолте и активен при изменениях', async () => {
    const container = await renderSettings()
    const resetButton = () =>
      container.querySelector('[data-testid="mcp-availability-reset"]') as HTMLButtonElement

    expect(resetButton().disabled).toBe(true)
    expect(resetButton().className).toContain('border-muted-foreground')

    const card = container.querySelector('[data-testid="mcp-availability-save"]')!.closest('section')!
    const firstToggle = () => card.querySelector('[role="switch"]') as HTMLButtonElement
    await act(async () => {
      firstToggle().click()
    })

    expect(resetButton().disabled).toBe(false)
    expect(resetButton().className).toContain('border-primary')

    // Возврат тумблера к дефолту гасит Reset: сравнение по эффективным значениям.
    await act(async () => {
      firstToggle().click()
    })
    expect(resetButton().disabled).toBe(true)
    expect(resetButton().className).toContain('border-muted-foreground')
  })

  it('Reset в блоках доступности, политики и сети вызывает reset-API', async () => {
    // Доступность, политика и сеть отличаются от дефолта — Reset цветные и активны.
    mocks.getMcpToolSettings.mockResolvedValue({
      servers: { sys: { default: { plan: true, act: true }, tools: {} } },
    })
    mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'available', isOverridden: true, defaults: 'auto' })
    mocks.getMcpNetworkPolicyInfo.mockResolvedValue({
      policy: { mode: 'allow', list: ['10.0.0.0/8'] },
      isOverridden: true,
      defaults: { mode: 'deny', list: [] },
    })
    const container = await renderSettings()

    const availabilityReset = container.querySelector('[data-testid="mcp-availability-reset"]') as HTMLButtonElement
    const policyReset = container.querySelector('[data-testid="mcp-policy-reset"]') as HTMLButtonElement
    const networkReset = container.querySelector('[data-testid="mcp-network-reset"]') as HTMLButtonElement
    expect(availabilityReset).not.toBeNull()
    expect(policyReset).not.toBeNull()
    expect(networkReset).not.toBeNull()

    confirmMock.mockResolvedValueOnce(false)
    await act(async () => { availabilityReset.click() })
    await act(async () => {})
    expect(mocks.resetMcpSettings).not.toHaveBeenCalled()

    await act(async () => { availabilityReset.click() })
    await act(async () => {})
    await act(async () => { policyReset.click() })
    await act(async () => {})
    await act(async () => { networkReset.click() })
    await act(async () => {})

    expect(mocks.resetMcpSettings).toHaveBeenCalledTimes(1)
    expect(mocks.resetMcpPolicy).toHaveBeenCalledTimes(1)
    expect(mocks.resetMcpNetworkPolicy).toHaveBeenCalledTimes(1)
  })
})

describe('McpSettings — каркас SettingsPanel (ADR-072)', () => {
  it('один вертикальный скролл, центрирование, без pr-2 и grid без grid-cols-1', async () => {
    const container = await renderSettings()
    expect(container.querySelector('.overflow-y-auto')).not.toBeNull()
    expect(container.querySelector('.max-w-3xl')).not.toBeNull()
    expect(container.innerHTML).not.toContain('pr-2')

    for (const el of container.querySelectorAll('[class*="grid"]')) {
      expect(el.className).toContain('grid-cols-1')
    }
  })

  it('счётчик серверов — в meta шапки панели, а не в шапке секции', async () => {
    const container = await renderSettings()

    const meta = container.querySelector('[data-testid="settings-header-meta"]')
    expect(meta).not.toBeNull()
    // Мок-реестр: sys + community + prj → 3 записи.
    expect(meta!.textContent).toContain('3 servers')

    // Счётчик встречается ровно один раз — только в meta панели, а не в шапке секции.
    const matches = container.textContent?.match(/3 servers/g) ?? []
    expect(matches).toHaveLength(1)
  })
})

// PROP-145: запись реестра может ссылаться на секрет vault — в списке видно
// только имя секрета (значения в UI нет и быть не может), а форма отправляет
// ссылку вместе со скоупом.
describe('McpSettings — ссылка на секрет vault (PROP-145)', () => {
  /** Открыть форму добавления записи реестра и вернуть её секцию. */
  async function openAddForm(container: HTMLElement): Promise<HTMLElement> {
    const add = container.querySelector('[data-testid="mcp-admin-add"]') as HTMLButtonElement
    expect(add, 'кнопка добавления сервера').not.toBeNull()
    await act(async () => {
      add.click()
    })
    await act(async () => {})
    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    expect(nameInput, 'форма записи реестра').toBeTruthy()
    return nameInput.closest('section')!
  }

  const saveButton = (form: HTMLElement): HTMLButtonElement =>
    [...form.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save') as HTMLButtonElement

  /** Выбрать вид авторизации «секрет vault» и сам секрет из прочитанного списка. */
  async function pickSecret(form: HTMLElement, secretName: string): Promise<void> {
    await selectOption(
      form.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )
    // Список секретов читается лениво — уже после выбора вида авторизации.
    await act(async () => {})
    const select = form.querySelector('[data-testid="mcp-auth-secret-select"]') as HTMLElement
    expect(select, 'селектор секретов').not.toBeNull()
    await selectOption(select, secretName)
  }

  it('подпись «секрет: <имя>» — имя из метаданных listSecrets', async () => {
    mocks.getMcpRegistry.mockResolvedValue({ entries: [ENTRY_SECRET] })
    const container = await renderSettings()
    await act(async () => {})

    // Метаданные читаются лениво — только для скоупа видимой ссылки.
    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'instance', projectId: null })
    const label = container.querySelector('[data-testid="mcp-registry-vaulted-secret"]')
    expect(label, 'подпись секрета в строке записи').not.toBeNull()
    expect(label!.textContent).toBe(
      enDict['mcp.auth.secretLabel'].replace('{name}', SECRET_INSTANCE.name),
    )
    // Значение секрета в подписи появиться не может — только имя.
    expect(container.innerHTML).not.toContain(SECRET_INSTANCE.mask)
  })

  it('секрет недоступен в списке скоупа — подпись «секрет vault»', async () => {
    // Секрет удалён (или нет прав на скоуп): имя неизвестно, но место подписи
    // не должно оставаться пустым — нейтральный текст вместо имени.
    mocks.getMcpRegistry.mockResolvedValue({ entries: [ENTRY_SECRET] })
    mocks.listSecrets.mockResolvedValue({
      secrets: [],
      total: 0,
      offset: 0,
      limit: 50,
      next_offset: null,
    })
    const container = await renderSettings()
    await act(async () => {})

    const label = container.querySelector('[data-testid="mcp-registry-vaulted-secret"]')!
    expect(label.textContent).toBe(enDict['mcp.auth.secretUnknown'])
  })

  it('сохранение формы со ссылкой на секрет: scope instance, без projectId', async () => {
    // Свежая запись в ответе: иначе стор добавил бы дубликат уже показанной.
    mocks.addMcpRegistryEntry.mockResolvedValue({
      ...ENTRY_SECRET,
      trust: 'community',
      origin: 'instance',
      scopeId: null,
      enabled: true,
      enabledByDefault: false,
      createdAt: '',
      updatedAt: '',
    })
    const container = await renderSettings()
    const form = await openAddForm(container)

    await setInputValue(
      form.querySelector('input[placeholder="my-server"]') as HTMLInputElement,
      'vaulted',
    )
    await pickSecret(form, SECRET_INSTANCE.name)

    await act(async () => {
      saveButton(form).click()
    })
    await act(async () => {})

    expect(mocks.addMcpRegistryEntry).toHaveBeenCalledTimes(1)
    const input = mocks.addMcpRegistryEntry.mock.calls[0][0]
    expect(input.name).toBe('vaulted')
    // Запись инстанса: ссылка без проекта — `projectId` не уходит вовсе.
    expect(input.config.auth).toEqual({
      kind: 'secret',
      secretId: SECRET_INSTANCE.id,
      scope: 'instance',
    })
    expect(input).not.toHaveProperty('projectId')
    expect(input.config).not.toHaveProperty('projectId')
  })

  it('MCP_SECRET_KIND_UNSUPPORTED показывается понятным текстом', async () => {
    // Такой ответ возможен при обходе формы (секрет другого вида): машинный код
    // переводится правилом стора, серверная строка до пользователя не доходит.
    mocks.addMcpRegistryEntry.mockRejectedValueOnce(
      apiError(422, 'MCP_SECRET_KIND_UNSUPPORTED', 'secret kind is not supported by connector'),
    )
    const container = await renderSettings()
    const form = await openAddForm(container)

    await setInputValue(
      form.querySelector('input[placeholder="my-server"]') as HTMLInputElement,
      'vaulted',
    )
    await pickSecret(form, SECRET_INSTANCE.name)

    await act(async () => {
      saveButton(form).click()
    })
    await act(async () => {})

    expect(container.textContent).toContain(enDict['mcp.auth.error.kindUnsupported'])
    expect(container.textContent).not.toContain('secret kind is not supported by connector')
  })
})
