import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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

const mocks = vi.hoisted(() => ({
  getAgents: vi.fn(),
  getSessionMcpEffective: vi.fn(),
  updateSessionMcp: vi.fn(),
  getSecuritySettings: vi.fn(),
  updateSession: vi.fn(),
  getProviders: vi.fn(),
  getModels: vi.fn(),
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  notify: vi.fn(),
  // SessionSettingsTab зовёт `useCatalogModels` (полный каталог моделей для
  // селектора) — без мока `getModelGroups` загрузка повторяется на каждом
  // ререндере (`catalogLoaded` не встаёт) и тест повисает до таймаута.
  getModelGroups: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

beforeEach(() => {
  confirmMock.mockResolvedValue(true)
})
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('../chat/ModelSelector', () => ({
  ModelSelector: () => React.createElement('div', { 'data-testid': 'model-selector' }),
}))
// Пикер живёт в Popover: для теста логики сохранения раскрываем содержимое.
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { SessionSettingsTab } from './SessionSettingsTab'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

function effective(overrides: Record<string, unknown> = {}) {
  return {
    servers: [
      {
        name: 'sys',
        level: 'system',
        enabled: true,
        status: 'connected',
        origin: 'instance',
        trust: 'builtin',
        author: null,
        tools: [],
      },
      {
        name: 'proj',
        level: 'project',
        enabled: true,
        status: 'connected',
        origin: 'user',
        trust: 'community',
        author: { userId: 'u9', username: 'alice' },
        tools: [],
      },
    ],
    enabled: ['sys', 'proj'],
    disabled: [],
    mcpServers: ['sys', 'proj'],
    mcpDisabledServers: [],
    ...overrides,
  }
}

async function renderTab(locale: 'en' | 'ru' = 'en'): Promise<HTMLElement> {
  useI18nStore.setState({
    locale,
    dictionary: locale === 'ru' ? ruDict : enDict,
    loadingLocale: null,
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <SessionSettingsTab />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

/** Как `renderTab`, но под `StrictMode` (двойной прогон эффектов на монтировании). */
async function renderTabStrict(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <React.StrictMode>
        <I18nProvider>
          <TooltipProvider>
            <SessionSettingsTab />
          </TooltipProvider>
        </I18nProvider>
      </React.StrictMode>,
    )
  })
  await act(async () => {})
  return container
}

/** Открывает Base UI select и кликает опцию по подписи (опции рендерятся в portal). */
async function selectOption(trigger: HTMLElement, label: string): Promise<void> {
  // Нативные селекты кита правой панели (`PanelSelect`).
  if (trigger.tagName === 'SELECT') {
    const select = trigger as HTMLSelectElement
    const option = [...select.options].find((o) => o.textContent?.trim().startsWith(label))
    expect(option, `option "${label}"`).toBeTruthy()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        select,
        option!.value,
      )
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    return
  }
  await act(async () => {
    trigger.click()
  })
  // Закрытый popup может остаться в DOM до конца exit-анимации, поэтому ищем
  // опции только в listbox, связанном с триггером через aria-controls.
  const listId = trigger.getAttribute('aria-controls')
  const scope = listId ? document.getElementById(listId) ?? document.body : document.body
  const allOptions = [...scope.querySelectorAll('[role="option"]')]
  const option = allOptions.find(
    (o) => o.textContent?.trim().startsWith(label),
  ) as HTMLElement | undefined
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
}

beforeEach(() => {
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue(effective())
  mocks.updateSessionMcp.mockResolvedValue(effective())
  mocks.getSecuritySettings.mockResolvedValue({ askTimeoutMs: 30_000 })
  mocks.updateSession.mockImplementation(async (_id: string, data: { settings: Record<string, unknown> }) => ({
    id: 's1',
    name: 'S',
    project_id: null,
    settings: data.settings,
  }))
  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: null })
  mocks.getModels.mockResolvedValue([])
  // Полный каталог моделей для селектора: пустая последняя страница —
  // «каталога нет», повторных загрузок и догрузки страниц не будет.
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'consistency', isOverridden: false, defaults: 'consistency' })

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [
      {
        id: 's1',
        name: 'S',
        project_id: null,
        settings: { model: 'm', mcpServers: ['sys', 'proj'], mcpDisabledServers: [] },
      },
    ],
  } as never)
  useProvidersStore.setState({
    providers: [],
    models: [],
    selectedProviderName: null,
    selectedModelName: null,
  })
  useEntityEditStore.setState({ target: null })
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

/** Находит секцию с заголовком (PanelSection: корень `section`, заголовок — `[data-testid$="-title"]`). */
function findSection(container: HTMLElement, title: string): HTMLElement | undefined {
  return [...container.querySelectorAll('section')].find(
    (s) => s.querySelector('[data-testid$="-title"]')?.textContent?.trim() === title,
  ) as HTMLElement | undefined
}

/** Подраздел единого блока «Настройки» по ключу (`debug`, `micro`, `ask-timeout`, …). */
function findGroup(container: HTMLElement, group: string): HTMLElement {
  const el = container.querySelector(
    `[data-testid="session-settings-group-${group}"]`,
  ) as HTMLElement | null
  expect(el, `подраздел настроек ${group}`).toBeTruthy()
  return el!
}

/** Поле секунд таймаута подтверждения (в своём подразделе). */
const askTimeoutInput = (container: HTMLElement): HTMLInputElement =>
  findGroup(container, 'ask-timeout').querySelector('input[type="number"]') as HTMLInputElement

describe('SessionSettingsTab — имя сессии в блоке «Сессия»', () => {
  it('показывает имя над ID', async () => {
    const container = await renderTab()
    const section = findSection(container, 'Session')
    expect(section).toBeTruthy()

    const nameLabel = [...section!.querySelectorAll('span')].find((s) => s.textContent === 'Name')
    const idLabel = [...section!.querySelectorAll('span')].find((s) => s.textContent === 'ID')
    expect(nameLabel, 'поле Name').toBeTruthy()
    expect(idLabel, 'поле ID').toBeTruthy()
    // Значение имени — из фикстуры (name: 'S').
    expect(nameLabel!.parentElement?.textContent).toContain('S')
    // Имя идёт перед ID.
    expect(
      nameLabel!.compareDocumentPosition(idLabel!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('показывает прочерк, если имени нет', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: null, project_id: null, settings: { model: 'm' } },
      ],
    } as never)
    const container = await renderTab()
    const section = findSection(container, 'Session')
    const nameLabel = [...section!.querySelectorAll('span')].find((s) => s.textContent === 'Name')
    expect(nameLabel!.parentElement?.textContent).toContain('—')
  })
})

describe('SessionSettingsTab — MCP-скоуп сессии (ADR-071 §2.4)', () => {
  it('показывает уровень, статус-бейдж и причину отключения в тултипе бейджа', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        { name: 'sys', level: 'system', enabled: true, status: 'connected', origin: 'instance', trust: 'builtin', tools: [] },
        {
          name: 'proj',
          level: 'project',
          enabled: false,
          reason: 'session_optout',
          status: 'disabled',
          origin: 'user',
          trust: 'community',
          tools: [],
        },
      ],
      enabled: ['sys'],
      disabled: ['proj'],
    }))
    const container = await renderTab()

    const sysRow = container.querySelector('[data-testid="session-mcp-sys"]')!
    expect(sysRow.textContent).toContain('system')
    // Статус — бейдж в шапке карточки; «Подробностей» без описания нет.
    expect(sysRow.querySelector('[data-testid="session-mcp-sys-status"]')!.textContent).toBe('connected')
    expect(sysRow.querySelector('[data-testid="session-mcp-sys-details"]')).toBeNull()

    const projRow = container.querySelector('[data-testid="session-mcp-proj"]')!
    expect(projRow.textContent).toContain('project')
    const projStatus = projRow.querySelector('[data-testid="session-mcp-proj-status"]')!
    expect(projStatus.textContent).toBe('disabled')
    // Причина отключения — в title бейджа статуса.
    expect(projStatus.getAttribute('title')).toBe('session opt-out')
    expect(projRow.querySelector('[data-testid="session-mcp-proj-details"]')).toBeNull()
  })

  it('«Подробности» показывают создателя, время подключения и добавления', async () => {
    const connectedAt = '2026-11-02T10:30:00.000Z'
    const createdAt = '2026-11-01T08:00:00.000Z'
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        {
          name: 'proj',
          level: 'project',
          enabled: true,
          status: 'connected',
          origin: 'user',
          trust: 'community',
          author: { userId: 'u9', username: 'alice' },
          connectedAt,
          createdAt,
          tools: [],
        },
        {
          name: 'legacy',
          level: 'project',
          enabled: true,
          status: 'connected',
          origin: 'user',
          trust: 'community',
          author: { userId: 'u7' },
          tools: [],
        },
      ],
      enabled: ['proj', 'legacy'],
      disabled: [],
    }))
    const container = await renderTab()

    const details = container.querySelector(
      '[data-testid="session-mcp-proj-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['mcp.field.author'])
    expect(text).toContain('alice')
    expect(text).toContain(enDict['mcp.field.connectedAt'])
    expect(text).toContain(formatDateTime(connectedAt, 'en'))
    expect(text).toContain(enDict['mcp.field.createdAt'])
    expect(text).toContain(formatDateTime(createdAt, 'en'))

    // Автор без username — показывается userId.
    const legacyDetails = container.querySelector(
      '[data-testid="session-mcp-legacy-details"]',
    ) as HTMLDetailsElement
    expect(legacyDetails).toBeTruthy()
    expect(legacyDetails.textContent).toContain('u7')
  })

  it('в «Подробностях» — только описание сервера; без описания и меты блока нет', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, status: 'connected', origin: 'instance',
          trust: 'builtin', description: 'Ищет по базе знаний', error: 'backend offline', tools: [],
        },
        { name: 'proj', level: 'project', enabled: true, status: 'connected', origin: 'user', trust: 'community', tools: [] },
      ],
      enabled: ['sys', 'proj'],
      disabled: [],
    }))
    const container = await renderTab()

    const sysRow = container.querySelector('[data-testid="session-mcp-sys"]')!
    const sysDetails = sysRow.querySelector('[data-testid="session-mcp-sys-details"]') as HTMLDetailsElement
    expect(sysDetails).toBeTruthy()
    expect(sysDetails.open).toBe(false)
    await act(async () => {
      sysDetails.querySelector('summary')!.click()
    })
    expect(sysDetails.textContent).toContain('Ищет по базе знаний')
    expect(sysDetails.textContent?.replace('Details', '').trim()).toBe('Ищет по базе знаний')
    // Статус и ошибка в описание не подмешиваются: они в шапке/красной строке.
    expect(sysDetails.textContent).not.toContain('connected')
    expect(sysDetails.textContent).not.toContain('backend offline')
    expect(sysRow.querySelector('[data-testid="session-mcp-sys-error"]')!.textContent).toBe('backend offline')

    const projRow = container.querySelector('[data-testid="session-mcp-proj"]')!
    expect(projRow.querySelector('[data-testid="session-mcp-proj-details"]')).toBeNull()
    // Подписи под списком больше нет.
    expect(container.querySelector('[data-testid="session-mcp-list"] > p')).toBeNull()
  })

  it('opt-out системного сервера вызывает PUT с { name, enabled: false }', async () => {
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-mcp-sys"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    mocks.updateSessionMcp.mockResolvedValue(effective({
      servers: [
        { name: 'sys', level: 'system', enabled: false, reason: 'session_optout', status: 'disabled', origin: 'instance', trust: 'builtin', tools: [] },
        { name: 'proj', level: 'project', enabled: true, status: 'connected', origin: 'user', trust: 'community', tools: [] },
      ],
      enabled: ['proj'],
      disabled: ['sys'],
      mcpServers: ['proj'],
      mcpDisabledServers: ['sys'],
    }))

    await act(async () => {
      toggle.click()
    })

    expect(mocks.updateSessionMcp).toHaveBeenCalledWith('s1', { name: 'sys', enabled: false })
    // Эффективный список перечитан с сервера; причина — в title бейджа статуса.
    const updatedStatus = container.querySelector('[data-testid="session-mcp-sys-status"]')!
    expect(updatedStatus.textContent).toBe('disabled')
    expect(updatedStatus.getAttribute('title')).toBe('session opt-out')
  })

  it('тултип одиночного переключателя — «Виден агенту», aria-label прежний', async () => {
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-mcp-sys"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('title')).toBe(enDict['sessionSettings.scope.visibleToAgent'])
    expect(toggle.getAttribute('aria-label')).toBe(enDict['mcp.disable'])
  })

  it('включение отключённого сервера вызывает PUT с { name, enabled: true }', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        { name: 'sys', level: 'system', enabled: true, status: 'connected', origin: 'instance', trust: 'builtin', tools: [] },
        { name: 'proj', level: 'project', enabled: false, reason: 'not_default', status: 'disabled', origin: 'user', trust: 'community', tools: [] },
      ],
      enabled: ['sys'],
      disabled: ['proj'],
    }))
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-mcp-proj"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      toggle.click()
    })

    expect(mocks.updateSessionMcp).toHaveBeenCalledWith('s1', { name: 'proj', enabled: true })
  })
})

// PROP-125: серверный MCP-сервер помечается бейджем, причина сбоя — в деталях.
describe('SessionSettingsTab — источник и причина сбоя MCP (PROP-125)', () => {
  it('серверный источник даёт бейдж, локальный — нет', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        { name: 'sys', level: 'system', enabled: true, status: 'connected', origin: 'instance', trust: 'builtin', source: 'server', tools: [] },
        { name: 'proj', level: 'project', enabled: true, status: 'connected', origin: 'user', trust: 'community', source: 'local', tools: [] },
      ],
      enabled: ['sys', 'proj'],
      disabled: [],
    }))

    const container = await renderTab()

    const sysRow = container.querySelector('[data-testid="session-mcp-sys"]')!
    expect(sysRow.textContent).toContain(enDict['sessionSettings.mcp.source.server'])
    const projRow = container.querySelector('[data-testid="session-mcp-proj"]')!
    expect(projRow.textContent).not.toContain(enDict['sessionSettings.mcp.source.server'])
  })

  it('ошибка сервера — красной строкой карточки, статус — error-бейдж', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, status: 'error', origin: 'instance',
          trust: 'builtin', source: 'server', error: 'backend offline', tools: [],
        },
      ],
      enabled: ['sys'],
      disabled: [],
    }))

    const container = await renderTab()

    const row = container.querySelector('[data-testid="session-mcp-sys"]')!
    expect(row.querySelector('[data-testid="session-mcp-sys-status"]')!.textContent).toBe('error')
    const errorLine = row.querySelector('[data-testid="session-mcp-sys-error"]')!
    expect(errorLine).toBeTruthy()
    expect(errorLine.textContent).toBe('backend offline')
    expect(errorLine.className).toContain('text-destructive')
    expect(row.querySelector('[data-testid="session-mcp-sys-details"]')).toBeNull()
  })

  it('у отключённого сервера причина — в title бейджа, ошибка — красной строкой', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        {
          name: 'sys', level: 'system', enabled: false, reason: 'system_disabled', status: 'disabled',
          origin: 'instance', trust: 'builtin', source: 'server', error: 'backend offline', tools: [],
        },
      ],
      enabled: [],
      disabled: ['sys'],
    }))

    const container = await renderTab()

    const row = container.querySelector('[data-testid="session-mcp-sys"]')!
    const status = row.querySelector('[data-testid="session-mcp-sys-status"]')!
    expect(status.textContent).toBe('disabled')
    expect(status.getAttribute('title')).toBe('disabled by administrator')
    expect(row.querySelector('[data-testid="session-mcp-sys-error"]')!.textContent).toBe('backend offline')
  })
})

describe('SessionSettingsTab — тумблер MCP: pending vs disabled', () => {
  it('во время in-flight запроса тумблер не disabled и помечен aria-busy', async () => {
    let resolveUpdate!: (value: unknown) => void
    mocks.updateSessionMcp.mockReturnValue(
      new Promise((resolve) => { resolveUpdate = resolve }),
    )

    const container = await renderTab()
    const toggle = container.querySelector(
      '[data-testid="session-mcp-sys"] button[role="switch"]',
    ) as HTMLButtonElement

    await act(async () => {
      toggle.click()
    })

    const pendingToggle = container.querySelector(
      '[data-testid="session-mcp-sys"] button[role="switch"]',
    ) as HTMLButtonElement
    expect(pendingToggle.disabled).toBe(false)
    expect(pendingToggle.getAttribute('aria-busy')).toBe('true')
    expect(pendingToggle.classList.contains('cursor-progress')).toBe(true)

    // Повторный клик во время запроса не порождает второй вызов (гасит обработчик).
    await act(async () => {
      pendingToggle.click()
    })
    expect(mocks.updateSessionMcp).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveUpdate(effective())
    })
    expect(
      container.querySelector('[data-testid="session-mcp-sys"] button[role="switch"]')!
        .getAttribute('aria-busy'),
    ).toBeNull()
  })

  it('при reason system_disabled/project_disabled — реально disabled, без aria-busy', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue(effective({
      servers: [
        { name: 'sys', level: 'system', enabled: false, reason: 'system_disabled', status: 'disabled', origin: 'instance', trust: 'builtin', tools: [] },
        { name: 'proj', level: 'project', enabled: false, reason: 'project_disabled', status: 'disabled', origin: 'user', trust: 'community', tools: [] },
      ],
      enabled: [],
      disabled: ['sys', 'proj'],
    }))

    const container = await renderTab()
    const sysToggle = container.querySelector(
      '[data-testid="session-mcp-sys"] button[role="switch"]',
    ) as HTMLButtonElement
    const projToggle = container.querySelector(
      '[data-testid="session-mcp-proj"] button[role="switch"]',
    ) as HTMLButtonElement

    expect(sysToggle.disabled).toBe(true)
    expect(projToggle.disabled).toBe(true)
    expect(sysToggle.getAttribute('aria-busy')).toBeNull()
    expect(projToggle.getAttribute('aria-busy')).toBeNull()
  })
})

describe('SessionSettingsTab — per-session политики инструментов (ADR-071 §2.3)', () => {
  const selectedLabel = (select: HTMLElement) =>
    (select as HTMLSelectElement).options[(select as HTMLSelectElement).selectedIndex]?.textContent ?? ''

  it('переопределяет обе политики (встроенные + MCP) и сохраняет их', async () => {
    const container = await renderTab()
    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement | null
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement | null
    expect(toolsTrigger).not.toBeNull()
    expect(mcpTrigger).not.toBeNull()
    // Наследование: «Глобальная (<короткое имя глобальной политики>)».
    expect(selectedLabel(toolsTrigger!)).toContain('Global')
    expect(selectedLabel(toolsTrigger!)).toContain('By provider')
    expect(selectedLabel(mcpTrigger!)).toContain('Global')
    expect(selectedLabel(mcpTrigger!)).toContain('Consistency')

    // Селекты автосохраняются сразу — кнопка Save не нужна.
    await selectOption(toolsTrigger!, 'Available only')
    await selectOption(mcpTrigger!, 'Consistency')

    expect(mocks.updateSession).toHaveBeenCalled()
    const settings = mocks.updateSession.mock.calls.at(-1)![1].settings
    expect(settings.toolsPolicy).toBe('available')
    expect(settings.mcpPolicy).toBe('consistency')
  })

  it('при ошибке запроса глобальных политик показывает фоллбек «Global»', async () => {
    mocks.getToolsPolicyInfo.mockRejectedValue(new Error('boom'))
    mocks.getMcpPolicyInfo.mockRejectedValue(new Error('boom'))
    const container = await renderTab()

    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement
    expect(selectedLabel(toolsTrigger)).toContain('Global')
    expect(selectedLabel(mcpTrigger)).toContain('Global')
    // Без скобки со значением — только фоллбек-метка.
    expect(selectedLabel(toolsTrigger)).not.toContain('(')
    expect(selectedLabel(mcpTrigger)).not.toContain('(')
  })

  it('подтягивает per-session переопределения обеих политик', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', toolsPolicy: 'consistency', mcpPolicy: 'available' },
        },
      ],
    } as never)
    const container = await renderTab()

    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement
    expect(selectedLabel(toolsTrigger)).toContain('Consistency')
    expect(selectedLabel(mcpTrigger)).toContain('Available only')
  })
})

describe('SessionSettingsTab — автосохранение настроек', () => {
  it('тумблер Debug сохраняется сразу, без кнопки Save', async () => {
    const container = await renderTab()
    // Кнопки Save в футере больше нет.
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === 'Save')).toBeUndefined()

    const section = findGroup(container, 'debug')!
    const toggle = section.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    const [sessionId, payload] = mocks.updateSession.mock.calls[0]!
    expect(sessionId).toBe('s1')
    expect(payload.settings.debugEnabled).toBe(true)
  })

  it('инпут таймаута сохраняется с debounce (~500 мс)', async () => {
    const container = await renderTab()
    const input = askTimeoutInput(container)
    expect(input).toBeTruthy()

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '45')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Сразу после ввода запроса ещё нет — срабатывает debounce.
    expect(mocks.updateSession).not.toHaveBeenCalled()

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    const body = mocks.updateSession.mock.calls[0]![1].settings
    expect(body.permission.askTimeoutMs).toBe(45_000)
  })

  it('пустой permission: {} не пишется при изменении другого поля', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', permission: {} },
        },
      ],
    } as never)
    const container = await renderTab()
    const toggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    const settings = mocks.updateSession.mock.calls[0]![1].settings
    expect(settings.debugEnabled).toBe(true)
    // «Мусорный» пустой permission не создаётся.
    expect('permission' in settings).toBe(false)
  })

  it('непустой askTimeout-override при permission: {} всё ещё пишется', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', permission: {} },
        },
      ],
    } as never)
    const container = await renderTab()
    const input = askTimeoutInput(container)
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

    await act(async () => {
      setter.call(input, '45')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    const body = mocks.updateSession.mock.calls[0]![1].settings
    expect(body.permission).toEqual({ askTimeoutMs: 45_000 })
  })

  it('при смене сессии дофлашивает отложенное сохранение (best-effort)', async () => {
    const container = await renderTab()
    const input = askTimeoutInput(container)
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, '45')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Debounce ещё не сработал.
    expect(mocks.updateSession).not.toHaveBeenCalled()

    // Переключаемся на другую сессию до срабатывания debounce.
    await act(async () => {
      useSessionsStore.setState((state) => ({
        sessions: [
          ...state.sessions,
          { id: 's2', name: 'S2', project_id: null, settings: { model: 'm2' } },
        ],
      }) as never)
      useUIStore.setState({
        activeCenterTabId: 'tab-2',
        centerTabs: [
          { id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } },
          { id: 'tab-2', type: 'chat', title: 'Chat', data: { sessionId: 's2' } },
        ],
      })
    })

    // Несохранённый ввод ушёл в API для прежней сессии.
    expect(mocks.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      settings: expect.objectContaining({
        permission: expect.objectContaining({ askTimeoutMs: 45_000 }),
      }),
    }))
  })

  it('выключение таймаута не порождает повторных запросов', async () => {
    const container = await renderTab()
    const toggle = findGroup(container, 'ask-timeout')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    expect(mocks.updateSession.mock.calls[0]![1].settings.permission.askTimeoutMs).toBe(0)

    // Дольше debounce: повторных запросов из-за расхождения секунд быть не должно.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
  })

  it('включение таймаута из выключенного состояния сохраняется по дефолту', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', permission: { askTimeoutMs: 0 } },
        },
      ],
    } as never)
    const container = await renderTab()
    const toggle = findGroup(container, 'ask-timeout')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      toggle.click()
    })
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    // Включение подставляет глобальный дефолт → override не пишем.
    expect(mocks.updateSession.mock.calls[0]![1].settings.permission?.askTimeoutMs).toBeUndefined()

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
  })

  it('во время запроса pending только у изменённого тумблера', async () => {
    let resolveUpdate!: (value: unknown) => void
    mocks.updateSession.mockReturnValue(
      new Promise((resolve) => { resolveUpdate = resolve }),
    )

    const container = await renderTab()
    const debugToggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    await act(async () => {
      debugToggle.click()
    })

    const pendingToggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    expect(pendingToggle.disabled).toBe(false)
    expect(pendingToggle.getAttribute('aria-busy')).toBe('true')
    expect(pendingToggle.classList.contains('cursor-progress')).toBe(true)

    // Соседний тумблер (таймаут подтверждения) не подсвечивается как pending.
    const otherToggle = findGroup(container, 'ask-timeout')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    expect(otherToggle.getAttribute('aria-busy')).toBeNull()

    await act(async () => {
      resolveUpdate({ id: 's1', name: 'S', project_id: null, settings: { model: 'm', debugEnabled: true } })
    })
    expect(
      findGroup(container, 'debug')!.querySelector('button[role="switch"]')!.getAttribute('aria-busy'),
    ).toBeNull()
  })

  it('успешный автосейв даёт единый success-тост, повторный в окне — троттлится', async () => {
    const container = await renderTab()
    const debugToggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    const microToggle = findGroup(container, 'micro')!
      .querySelector('button[role="switch"]') as HTMLButtonElement

    await act(async () => {
      debugToggle.click()
    })
    await act(async () => {})
    await act(async () => {
      microToggle.click()
    })
    await act(async () => {})

    const successCalls = mocks.notify.mock.calls.filter(
      (call) => (call[0] as { type?: string })?.type === 'success',
    )
    expect(successCalls).toHaveLength(1)
    expect(successCalls[0]![0]).toMatchObject({ text: enDict['panel.saved'] })
  })

  it('при ошибке автосейва форма откатывается к серверному состоянию', async () => {
    mocks.updateSession.mockRejectedValueOnce(new Error('boom'))
    const container = await renderTab()
    const debugToggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    expect(debugToggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      debugToggle.click()
    })
    await act(async () => {})

    const after = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    expect(after.getAttribute('aria-checked')).toBe('false')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saveError'], type: 'error' }),
    )
  })
})

describe('SessionSettingsTab — decision-уровень сессии (ADR-084)', () => {
  beforeEach(() => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', microFirst: true, decisionFirst: true },
        },
      ],
    } as never)
  })

  it('показывает тумблер decision-уровня в секции «Quick answers»', async () => {
    const container = await renderTab()

    const toggle = container.querySelector(
      '[data-testid="session-decision-first"] button[role="switch"]',
    ) as HTMLButtonElement
    expect(toggle).not.toBeNull()
    // decisionFirst=true из сессии → тумблер включён.
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('выключение decisionFirst сохраняется как opt-out (false)', async () => {
    const container = await renderTab()

    const toggle = container.querySelector(
      '[data-testid="session-decision-first"] button[role="switch"]',
    ) as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(mocks.updateSession).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        settings: expect.objectContaining({ decisionFirst: false, microFirst: true }),
      }),
    )
  })

  it('активный decisionFirst не пишется в settings (наследование глобального)', async () => {
    const container = await renderTab()

    // Меняем другой тумблер (не decisionFirst) — decisionFirst остаётся активным.
    const microToggle = findGroup(container, 'micro')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    await act(async () => {
      microToggle.click()
    })
    await act(async () => {})

    const call = mocks.updateSession.mock.calls[0] as [string, { settings: Record<string, unknown> }]
    expect(call[1].settings).not.toHaveProperty('decisionFirst')
  })
})

describe('SessionSettingsTab — клик по имени/иконке открывает центральный диалог', () => {
  it('триггер встроен в строку «Имя» секции «Сессия», отдельной секции пикера нет', async () => {
    const container = await renderTab()
    const section = findSection(container, 'Session')!
    const nameLabel = [...section.querySelectorAll('span')].find((s) => s.textContent === 'Name')
    expect(nameLabel, 'поле Name').toBeTruthy()
    expect(
      nameLabel!.parentElement!.querySelector('[data-testid="session-edit-trigger"]'),
      'триггер редактирования в строке «Имя»',
    ).not.toBeNull()
    expect(findSection(container, 'Icon & color'), 'отдельная секция «Иконка и цвет»').toBeUndefined()
  })

  it('клик открывает EntityEditDialog с данными сессии', async () => {
    const container = await renderTab()
    const trigger = container.querySelector('[data-testid="session-edit-trigger"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    await act(async () => { trigger.click() })

    expect(useEntityEditStore.getState().target).toMatchObject({
      kind: 'session',
      id: 's1',
      name: 'S',
    })
  })

  it('при пустом session.color иконка рендерится акцентом --primary', async () => {
    const container = await renderTab()
    const svg = container.querySelector('[data-testid="session-edit-trigger"] svg') as SVGElement
    expect(svg).not.toBeNull()
    expect(svg.style.color).toBe('var(--primary)')
  })

  it('заданный session.color определяет цвет иконки', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          color: 'a7',
          settings: { model: 'm' },
        },
      ],
    } as never)
    const container = await renderTab()
    const svg = container.querySelector('[data-testid="session-edit-trigger"] svg') as SVGElement
    expect(svg.style.color).toBe('var(--palette-7)')
  })
})

describe('SessionSettingsTab — StrictMode: монтирование не запускает автосохранение', () => {
  // Сессия с не-дефолтными настройками: до фикса двойной прогон эффектов в StrictMode
  // видел «устаревшую» (дефолтную) форму vs session.settings и сохранял её.
  beforeEach(() => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', debugEnabled: true, toolsPolicy: 'auto', microFirst: true },
        },
      ],
    } as never)
  })

  it('монтирование вкладки без действий не вызывает updateSession и не шлёт panel.saved', async () => {
    await renderTabStrict()
    // С запасом перекрываем debounce-окно автосейва.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    expect(mocks.updateSession).not.toHaveBeenCalled()
    const successCalls = mocks.notify.mock.calls.filter(
      (call) => (call[0] as { type?: string })?.type === 'success',
    )
    expect(successCalls).toHaveLength(0)
  })

  it('реальное изменение пользователем по-прежнему автосохраняется', async () => {
    const container = await renderTabStrict()
    const toggle = findGroup(container, 'debug')!
      .querySelector('button[role="switch"]') as HTMLButtonElement
    // Гидратация подтянула session.settings (debugEnabled: true).
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    expect(mocks.updateSession.mock.calls[0]![1].settings.debugEnabled).toBe(false)
  })
})

describe('SessionSettingsTab — сессионные shell-одобрения (ADR-029)', () => {
  /** Сессия с готовыми allow-правилами в `settings.permission.rules`. */
  function setPermissionRules(rules: Record<string, unknown>, meta?: unknown[]): void {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: {
            model: 'm',
            permission: { rules },
            ...(meta ? { permissionRuleMeta: meta } : {}),
          },
        },
      ],
    } as never)
  }

  it('правило «весь execute_shell» читается как «Shell — все команды сессии»', async () => {
    setPermissionRules({ execute_shell: 'allow' })
    const container = await renderTab('ru')

    const section = findSection(container, 'Сессионные одобрения')
    expect(section).toBeTruthy()
    // Правило — карточкой списка (PanelCard), текст правила — в mono.
    const list = section!.querySelector('[data-testid="session-allow-list"]')!
    expect(list.tagName).toBe('UL')
    const card = list.querySelector('[data-testid="session-allow-execute_shell"]')!
    expect(card.tagName).toBe('LI')
    expect(card.textContent).toContain('Shell — все команды сессии')
    expect(card.querySelector('.font-mono')).toBeTruthy()
  })

  it('паттерн-правило читается как «Shell — команда «git status *»»', async () => {
    setPermissionRules({ execute_shell: { 'git status *': 'allow' } })
    const container = await renderTab('ru')

    const section = findSection(container, 'Сессионные одобрения')
    expect(section).toBeTruthy()
    expect(section!.textContent).toContain('Shell — команда «git status *»')
    expect(section!.textContent).not.toContain('Shell — все команды сессии')
    expect(
      section!.querySelector('[data-testid="session-allow-execute_shell-git status *"]'),
    ).not.toBeNull()
  })

  it('пустой список одобрений — PanelSectionEmpty', async () => {
    const container = await renderTab('ru')
    const section = findSection(container, 'Сессионные одобрения')!
    const empty = section.querySelector('[data-testid="session-allow-empty"]')!
    expect(empty).toBeTruthy()
    expect(empty.textContent).toContain('Нет одобренных инструментов')
    expect(empty.textContent).toContain('Allow-правила появляются после')
  })

  it('удаление паттерн-правила чистит ключ execute_shell в settings.permission.rules', async () => {
    setPermissionRules({ execute_shell: { 'git status *': 'allow' } })
    const container = await renderTab('ru')

    const section = findSection(container, 'Сессионные одобрения')!
    // Действие карточки — иконочная кнопка с подписью «Удалить» (aria-label).
    const removeButton = section.querySelector('button[aria-label="Удалить"]') as HTMLButtonElement | null
    expect(removeButton, 'кнопка «Удалить»').toBeTruthy()

    confirmMock.mockResolvedValueOnce(false)
    await act(async () => {
      removeButton!.click()
    })
    await act(async () => {})

    // Без подтверждения правило не снимается.
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: ruDict['sessionSettings.allow.removeConfirmTitle'],
        variant: 'danger',
      }),
    )
    expect(mocks.updateSession).not.toHaveBeenCalled()

    await act(async () => {
      removeButton!.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    const body = mocks.updateSession.mock.calls[0]![1] as {
      settings: { permission: { rules: Record<string, unknown> } }
    }
    expect(body.settings.permission.rules).toEqual({})
  })

  it('«Подробнее» карточки: без меты показывает «—» (автор/время), инструмент и путь', async () => {
    setPermissionRules({ read_file: { '/a': 'allow' } })
    const container = await renderTab('ru')
    const card = container.querySelector('[data-testid="session-allow-read_file-/a"]')!
    expect(card).toBeTruthy()
    const details = card.querySelector('[data-testid="session-allow-read_file-/a-details"]')
    expect(details).toBeTruthy()
    const row = (key: string) =>
      details!.querySelector(`[data-testid="session-allow-read_file-/a-${key}"]`)!.textContent ?? ''
    expect(row('by')).toContain('Выдал')
    expect(row('by')).toContain('—')
    expect(row('at')).toContain('Выдано')
    expect(row('at')).toContain('—')
    expect(row('tool')).toContain('read_file')
    expect(row('path')).toContain('/a')
  })

  it('«Подробнее» карточки: мета показывает автора и время выдачи', async () => {
    const at = '2026-05-01T10:00:00.000Z'
    setPermissionRules(
      { read_file: { '/a': 'allow' } },
      [{ tool: 'read_file', pattern: '/a', by: 'user-1', at }],
    )
    const container = await renderTab('ru')
    const details = container.querySelector('[data-testid="session-allow-read_file-/a-details"]')!
    const byRow = details.querySelector('[data-testid="session-allow-read_file-/a-by"]')!.textContent ?? ''
    const atRow = details.querySelector('[data-testid="session-allow-read_file-/a-at"]')!.textContent ?? ''
    expect(byRow).toContain('user-1')
    expect(byRow).not.toContain('—')
    expect(atRow).toContain(formatDateTime(at, 'ru'))
  })

  it('«Подробнее»: для паттерн-правила берётся tool-wide мета, если нет точной', async () => {
    const at = '2026-05-01T10:00:00.000Z'
    setPermissionRules(
      { execute_shell: { 'git status *': 'allow' } },
      [{ tool: 'execute_shell', by: 'user-2', at }],
    )
    const container = await renderTab('ru')
    const details = container.querySelector(
      '[data-testid="session-allow-execute_shell-git status *-details"]',
    )!
    expect(details.querySelector('[data-testid="session-allow-execute_shell-git status *-by"]')!.textContent)
      .toContain('user-2')
    expect(details.querySelector('[data-testid="session-allow-execute_shell-git status *-path"]')!.textContent)
      .toContain('git status *')
  })

  it('обновление сессии (session.updated) с новой метой обновляет «Подробнее»', async () => {
    setPermissionRules({ read_file: { '/a': 'allow' } })
    const container = await renderTab('ru')
    const byRow = () =>
      container.querySelector('[data-testid="session-allow-read_file-/a-by"]')!.textContent ?? ''
    expect(byRow()).toContain('—')

    const at = '2026-05-02T12:00:00.000Z'
    await act(async () => {
      const current = useSessionsStore.getState().sessions[0]!
      useSessionsStore.getState().upsertSession({
        ...current,
        settings: {
          ...current.settings,
          permissionRuleMeta: [{ tool: 'read_file', pattern: '/a', by: 'user-3', at }],
        },
      } as typeof current)
    })
    expect(byRow()).toContain('user-3')
    expect(byRow()).not.toContain('—')
  })
})

describe('SessionSettingsTab — структура вкладки: порядок разделов и единый блок настроек', () => {
  it('разделы идут в заданном порядке; блок «Доступные агенты» убран, у настроек нет заголовка', async () => {
    const container = await renderTab()
    // Заголовок секции — самостоятельный `[data-testid$="-title"]` (у блока настроек его нет).
    const titles = [...container.querySelectorAll('section')]
      .map((s) => s.querySelector('[data-testid$="-title"]')?.textContent?.trim() ?? null)
      .filter((title) => title !== null)
    expect(titles).toEqual([
      'Session',
      'ToDo',
      'Working directory',
      'Project instructions',
      'Session approvals',
      'MCP servers',
    ])
    expect(container.querySelector('[data-testid="session-settings-title"]')).toBeNull()
    expect(container.textContent).not.toContain('Available agents')
    // Загрузки списка агентов больше нет.
    expect(mocks.getAgents).not.toHaveBeenCalled()
  })

  it('настройки — один PanelBlock с подразделами в заданном порядке', async () => {
    const container = await renderTab()
    const settings = container.querySelector('[data-testid="session-settings"]')!
    expect(settings).toBeTruthy()
    // Это один блок (секция-карточка), а не отдельные секции.
    expect(container.querySelectorAll('[data-testid="session-settings"]')).toHaveLength(1)
    const groups = [...settings.querySelectorAll('[data-testid^="session-settings-group-"]')]
      .map((g) => g.getAttribute('data-testid'))
    expect(groups).toEqual([
      'session-settings-group-provider-model',
      'session-settings-group-execution',
      'session-settings-group-ask-timeout',
      'session-settings-group-max-tokens',
      'session-settings-group-micro',
      'session-settings-group-routing',
      'session-settings-group-debug',
      'session-settings-group-tools-policy',
      'session-settings-group-mcp-policy',
    ])
    // Поля и их data-testid сохранены.
    expect(settings.querySelector('[data-testid="session-max-tokens"]')).not.toBeNull()
    expect(settings.querySelector('[data-testid="model-selector"]')).not.toBeNull()
    expect(settings.querySelector('select[aria-label="Global built-in tools policy"]')).not.toBeNull()
    expect(settings.querySelector('select[aria-label="Global MCP policy"]')).not.toBeNull()
  })

  it('пояснения-комментарии перенесены в тултипы (строк в потоке нет)', async () => {
    // Включаем «Быстрые ответы», чтобы отрисовались и вложенные Embedding/Decision.
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'S', project_id: null, settings: { model: 'm', microFirst: true } },
      ],
    } as never)
    const container = await renderTab()
    const settings = container.querySelector('[data-testid="session-settings"]')!
    const tooltipLabels = [...settings.querySelectorAll('[role="img"]')].map(
      (el) => el.getAttribute('aria-label'),
    )
    for (const key of [
      'sessionSettings.maxTokensHint',
      'sessionSettings.micro.tooltip',
      'sessionSettings.micro.embeddingHint',
      'sessionSettings.micro.decisionHint',
      'sessionSettings.routing.tooltip',
      'toolsPolicy.sessionHelp',
      'mcpPolicy.sessionHelp',
      'sessionSettings.executor.inheritHint',
      'sessionSettings.browserProfile.inheritHint',
    ]) {
      expect(tooltipLabels, key).toContain(enDict[key as keyof typeof enDict])
    }
    // Самих подсказок текстом в блоке нет.
    expect(settings.textContent).not.toContain(enDict['sessionSettings.maxTokensHint'])
    expect(settings.textContent).not.toContain(enDict['toolsPolicy.sessionHelp'])
    expect(settings.textContent).not.toContain(enDict['mcpPolicy.sessionHelp'])
  })
})

describe('SessionSettingsTab — пагинация MCP-скоупа', () => {
  it('список серверов листается китовым футером (порция 20)', async () => {
    const servers = Array.from({ length: 25 }, (_, i) => ({
      name: `srv-${i + 1}`,
      level: 'system',
      enabled: true,
      status: 'connected',
      origin: 'instance',
      trust: 'builtin',
      author: null,
      tools: [],
    }))
    mocks.getSessionMcpEffective.mockResolvedValue(effective({ servers }))
    const container = await renderTab()

    expect(container.querySelector('[data-testid="session-mcp-srv-20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-mcp-srv-21"]')).toBeNull()
    expect(container.querySelector('[data-testid="session-mcp-footer"]')).not.toBeNull()
    const more = container.querySelector('[data-testid="session-mcp-more"]') as HTMLButtonElement
    const all = container.querySelector('[data-testid="session-mcp-all"]') as HTMLButtonElement
    expect(more.textContent).toContain('5')
    expect(all.textContent).toContain('25')

    await act(async () => {
      more.click()
    })
    expect(container.querySelector('[data-testid="session-mcp-srv-25"]')).not.toBeNull()
  })
})
