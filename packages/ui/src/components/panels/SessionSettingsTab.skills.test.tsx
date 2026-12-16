import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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
  getSessionSkills: vi.fn(),
  updateSessionSkills: vi.fn(),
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
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
vi.mock('../chat/ModelSelector', () => ({
  ModelSelector: () => React.createElement('div', { 'data-testid': 'model-selector' }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SessionSettingsTab } from './SessionSettingsTab'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

function skillsEffective(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 's1',
    skills: [
      { name: 'api-review', description: 'Review API', level: 'system', scope: 'instance', trusted: true, available: true, enabled: true, disabled: false },
      { name: 'db-migration', description: 'Migrations', level: 'project', scope: 'project', trusted: true, available: false, unavailableReason: 'capabilities', missingCapabilities: ['pipeline'], enabled: false, disabled: false },
      { name: 'blocked', description: 'Blocked skill', level: 'system', scope: 'instance', trusted: true, available: true, enabled: false, disabled: true, disabledReason: 'system' },
    ],
    enabled: ['api-review'],
    disabled: ['blocked'],
    ...overrides,
  }
}

async function renderTab(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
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

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue({ servers: [], enabled: [], disabled: [], mcpServers: [], mcpDisabledServers: [] })
  mocks.updateSessionMcp.mockResolvedValue({ servers: [], enabled: [], disabled: [], mcpServers: [], mcpDisabledServers: [] })
  mocks.getSessionSkills.mockResolvedValue(skillsEffective())
  mocks.updateSessionSkills.mockResolvedValue(skillsEffective())
  mocks.getSecuritySettings.mockResolvedValue({ askTimeoutMs: 30_000 })
  mocks.updateSession.mockResolvedValue({})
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
        settings: { model: 'm' },
      },
    ],
  } as never)
  useProvidersStore.setState({ providers: [], models: [], selectedProviderName: null, selectedModelName: null })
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

describe('SessionSettingsTab — скиллы сессии (ADR-126 §11)', () => {
  it('рендерит список с уровнем/scope, unavailable и причиной system-disable', async () => {
    const container = await renderTab()
    expect(container.querySelector('[data-testid="session-skills-list"]')).not.toBeNull()
    // Подписи под списком больше нет (она удалена из словарей).
    expect(container.querySelector('[data-testid="session-skills-list"] > p')).toBeNull()

    const apiRow = container.querySelector('[data-testid="session-skill-api-review"]')!
    expect(apiRow.textContent).toContain('api-review')
    expect(apiRow.textContent).toContain('instance')
    expect(apiRow.textContent).toContain('system')

    const dbRow = container.querySelector('[data-testid="session-skill-db-migration"]')!
    expect(dbRow.textContent).toContain('Unavailable')
    // Причина недоступности — подсказкой бейджа (недостающие capability).
    const badge = dbRow.querySelector('[data-testid="session-skill-badge-unavailable"]')
    expect(badge?.getAttribute('title')).toBe('Agent is missing capabilities: pipeline')

    const blockedRow = container.querySelector('[data-testid="session-skill-blocked"]')!
    const blockedToggle = blockedRow.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(blockedToggle.disabled).toBe(true)
    // Причина блокировки — в раскрываемом контенте.
    const blockedDetails = blockedRow.querySelector('[data-testid="session-skill-blocked-details"]') as HTMLDetailsElement
    expect(blockedDetails).toBeTruthy()
    expect(blockedDetails.open).toBe(false)
    await act(async () => {
      blockedDetails.querySelector('summary')!.click()
    })
    expect(blockedDetails.open).toBe(true)
    expect(blockedDetails.textContent).toContain('disabled by administrator')
  })

  it('описание скилла скрыто по умолчанию и раскрывается по кату', async () => {
    const container = await renderTab()
    const details = container.querySelector('[data-testid="session-skill-api-review-details"]') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.open).toBe(false)

    await act(async () => {
      details.querySelector('summary')!.click()
    })
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('Review API')
    expect(details.textContent).toContain('enabled in this session')
  })

  it('включение скилла вызывает PUT { name, enabled: true }', async () => {
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-skill-db-migration"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    mocks.updateSessionSkills.mockResolvedValue(skillsEffective({
      skills: [
        { name: 'api-review', description: 'Review API', level: 'system', scope: 'instance', trusted: true, available: true, enabled: true, disabled: false },
        { name: 'db-migration', description: 'Migrations', level: 'session', scope: 'project', trusted: true, available: false, unavailableReason: 'capabilities', missingCapabilities: ['pipeline'], enabled: true, disabled: false },
      ],
      enabled: ['api-review', 'db-migration'],
    }))

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.updateSessionSkills).toHaveBeenCalledWith('s1', { name: 'db-migration', enabled: true })
    const updated = container.querySelector('[data-testid="session-skill-db-migration"]')!
    expect((updated.querySelector('button[role="switch"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
  })

  it('тултип одиночного переключателя — «Виден агенту», aria-label прежний', async () => {
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-skill-api-review"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('title')).toBe(enDict['sessionSettings.scope.visibleToAgent'])
    expect(toggle.getAttribute('aria-label')).toBe(enDict['sessionSettings.skills.disable'])
  })

  it('отключение включённого скилла вызывает PUT { name, enabled: false }', async () => {
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-skill-api-review"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      toggle.click()
    })

    expect(mocks.updateSessionSkills).toHaveBeenCalledWith('s1', { name: 'api-review', enabled: false })
  })

  it('ошибка toggle показывает уведомление', async () => {
    mocks.updateSessionSkills.mockRejectedValue(new Error('boom'))
    const container = await renderTab()
    const row = container.querySelector('[data-testid="session-skill-db-migration"]')!
    const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
  })
})

describe('SessionSettingsTab — тумблер скилла: pending vs disabled', () => {
  it('во время in-flight запроса тумблер не disabled и помечен aria-busy', async () => {
    let resolveUpdate!: (value: unknown) => void
    mocks.updateSessionSkills.mockReturnValue(
      new Promise((resolve) => { resolveUpdate = resolve }),
    )

    const container = await renderTab()
    const toggle = container.querySelector(
      '[data-testid="session-skill-db-migration"] button[role="switch"]',
    ) as HTMLButtonElement

    await act(async () => {
      toggle.click()
    })

    const pendingToggle = container.querySelector(
      '[data-testid="session-skill-db-migration"] button[role="switch"]',
    ) as HTMLButtonElement
    expect(pendingToggle.disabled).toBe(false)
    expect(pendingToggle.getAttribute('aria-busy')).toBe('true')
    expect(pendingToggle.classList.contains('cursor-progress')).toBe(true)

    // Повторный клик во время запроса не порождает второй вызов (гасит обработчик).
    await act(async () => {
      pendingToggle.click()
    })
    expect(mocks.updateSessionSkills).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveUpdate(skillsEffective())
    })
    expect(
      container.querySelector('[data-testid="session-skill-db-migration"] button[role="switch"]')!
        .getAttribute('aria-busy'),
    ).toBeNull()
  })

  it('при disabledReason system/project — реально disabled, без aria-busy', async () => {
    mocks.getSessionSkills.mockResolvedValue(skillsEffective({
      skills: [
        { name: 'sys', description: '', level: 'system', scope: 'instance', trusted: true, available: true, enabled: false, disabled: true, disabledReason: 'system' },
        { name: 'prj', description: '', level: 'project', scope: 'project', trusted: true, available: true, enabled: false, disabled: true, disabledReason: 'project' },
      ],
    }))

    const container = await renderTab()
    const sysToggle = container.querySelector(
      '[data-testid="session-skill-sys"] button[role="switch"]',
    ) as HTMLButtonElement
    const prjToggle = container.querySelector(
      '[data-testid="session-skill-prj"] button[role="switch"]',
    ) as HTMLButtonElement

    expect(sysToggle.disabled).toBe(true)
    expect(prjToggle.disabled).toBe(true)
    expect(sysToggle.getAttribute('aria-busy')).toBeNull()
    expect(prjToggle.getAttribute('aria-busy')).toBeNull()
  })
})

describe('SessionSettingsTab — пагинация скоупа скиллов', () => {
  it('список скиллов листается китовым футером (порция 20)', async () => {
    const skills = Array.from({ length: 25 }, (_, i) => ({
      name: `skill-${i + 1}`,
      description: '',
      level: 'system',
      scope: 'instance',
      trusted: true,
      available: true,
      enabled: true,
      disabled: false,
    }))
    mocks.getSessionSkills.mockResolvedValue(skillsEffective({ skills, enabled: [] }))
    const container = await renderTab()

    expect(container.querySelector('[data-testid="session-skill-skill-20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-skill-skill-21"]')).toBeNull()
    expect(container.querySelector('[data-testid="session-skills-footer"]')).not.toBeNull()
    const more = container.querySelector('[data-testid="session-skills-more"]') as HTMLButtonElement
    const all = container.querySelector('[data-testid="session-skills-all"]') as HTMLButtonElement
    expect(more.textContent).toContain('5')
    expect(all.textContent).toContain('25')

    await act(async () => {
      more.click()
    })
    expect(container.querySelector('[data-testid="session-skill-skill-25"]')).not.toBeNull()
  })
})
