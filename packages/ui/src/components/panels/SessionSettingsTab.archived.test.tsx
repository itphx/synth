import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * PROP-154: архивная сессия — read-only. Вкладка «Сессия»:
 * - показывает плашку «Сессия в архиве — настройки доступны только для чтения»;
 * - отключает все контролы (тумблеры, поля, селекты, пару моделей, кнопку имени);
 * - не запускает автосохранение и не шлёт `PATCH /sessions/:id`;
 * - при гонке (сессию заархивировали, пока вкладка открыта) 409 SESSION_ARCHIVED
 *   даёт понятный тост вместо общего «Не удалось сохранить настройки».
 */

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
  getSessionSkills: vi.fn(),
  updateSessionSkills: vi.fn(),
  getSecuritySettings: vi.fn(),
  updateSession: vi.fn(),
  getProviders: vi.fn(),
  getModels: vi.fn(),
  getModelGroups: vi.fn(),
  listModelGroups: vi.fn(),
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  getProject: vi.fn(),
  listWorktrees: vi.fn(),
  getExecutionProfiles: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
// Управляемый `ModelSelector` в блоке настроек: пробрасываем `disabled` в
// кнопку, чтобы тест видел блокировку (реальный компонент в jsdom тяжёл).
vi.mock('../chat/ModelSelector', () => ({
  ModelSelector: (props: { disabled?: boolean; testId?: string }) =>
    React.createElement('button', {
      type: 'button',
      'data-testid': props.testId ?? 'model-selector',
      disabled: props.disabled,
    }),
}))
// Пикер живёт в Popover: для теста логики сохранения раскрываем содержимое.
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SessionSettingsTab } from './SessionSettingsTab'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const CATALOG = {
  provider: 'static',
  pooling: 'instance',
  defaultProfile: 'default',
  profiles: ['default'],
  browserProfiles: ['browser'],
  browserDefaultProfile: 'browser',
}

const EFFECTIVE_MCP = {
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
  ],
  enabled: ['sys'],
  disabled: [],
  mcpServers: ['sys'],
  mcpDisabledServers: [],
}

const EFFECTIVE_SKILLS = {
  session_id: 's1',
  skills: [
    {
      name: 'deploy',
      description: 'Deploy helper',
      enabled: true,
      available: true,
      trusted: true,
      scope: 'project',
      level: 'project',
    },
  ],
  enabled: ['deploy'],
  disabled: [],
}

/** Настройки сессии: все подразделы раскрыты, чтобы контролы были в DOM. */
const EXPANDED_SETTINGS: Record<string, unknown> = {
  model: 'm',
  microFirst: true,
  embeddingEnabled: true,
  decisionFirst: true,
  routingEnabled: true,
  routingEscalation: { enabled: true },
  routingCost: { enabled: true },
  subagentRouting: { enabled: true },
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
  await act(async () => {})
  return container
}

function setSession(settings: Record<string, unknown>, archivedAt?: string): void {
  useSessionsStore.setState({
    sessions: [
      {
        id: 's1',
        name: 'S',
        project_id: null,
        settings: { ...settings },
        ...(archivedAt ? { archived_at: archivedAt } : {}),
      },
    ],
  } as never)
}

/** Подраздел единого блока «Настройки» по ключу (`micro`, `routing`, …). */
function findGroup(container: HTMLElement, group: string): HTMLElement {
  const el = container.querySelector(
    `[data-testid="session-settings-group-${group}"]`,
  ) as HTMLElement | null
  expect(el, `подраздел настроек ${group}`).toBeTruthy()
  return el!
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue(EFFECTIVE_MCP)
  mocks.updateSessionMcp.mockResolvedValue(EFFECTIVE_MCP)
  mocks.getSessionSkills.mockResolvedValue(EFFECTIVE_SKILLS)
  mocks.updateSessionSkills.mockResolvedValue(EFFECTIVE_SKILLS)
  mocks.getSecuritySettings.mockResolvedValue({ askTimeoutMs: 30_000 })
  mocks.updateSession.mockImplementation(
    async (_id: string, data: { settings: Record<string, unknown> }) => ({
      id: 's1',
      name: 'S',
      project_id: null,
      settings: { model: 'm', ...data.settings },
    }),
  )
  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: null })
  mocks.getModels.mockResolvedValue([])
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
  mocks.listModelGroups.mockResolvedValue({
    groups: [],
    total: 0,
    offset: 0,
    limit: 200,
    next_offset: null,
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({
    policy: 'consistency',
    isOverridden: false,
    defaults: 'consistency',
  })
  mocks.getProject.mockResolvedValue(null)
  mocks.listWorktrees.mockResolvedValue([])
  mocks.getExecutionProfiles.mockResolvedValue(CATALOG)

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  setSession(EXPANDED_SETTINGS)
  useProjectsStore.setState({ projects: [] })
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

describe('SessionSettingsTab — архивная сессия (read-only)', () => {
  it('показывает плашку и отключает все контролы, клики не запускают сохранение', async () => {
    setSession(EXPANDED_SETTINGS, '2026-11-30T00:00:00Z')
    const container = await renderTab()

    // Плашка read-only.
    const banner = container.querySelector('[data-testid="session-settings-archived"]')
    expect(banner, 'плашка «Сессия в архиве»').not.toBeNull()
    expect(banner!.textContent).toContain(enDict['sessionSettings.archived.readOnly'])

    // Тумблеры «Быстрые ответы» / «Маршрутизация» отключены.
    const microToggle = findGroup(container, 'micro').querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement
    const routingToggle = findGroup(container, 'routing').querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement
    expect(microToggle.disabled).toBe(true)
    expect(routingToggle.disabled).toBe(true)

    // Поле лимита ответа и поле секунд таймаута отключены.
    const maxTokensInput = container.querySelector('[data-testid="session-max-tokens"]') as HTMLInputElement
    expect(maxTokensInput.disabled).toBe(true)
    const askTimeoutInput = findGroup(container, 'ask-timeout').querySelector(
      'input[type="number"]',
    ) as HTMLInputElement
    expect(askTimeoutInput.disabled).toBe(true)

    // Селект стратегии маршрутизации, профили исполнения/браузера отключены.
    const routingSelect = findGroup(container, 'routing').querySelector(
      'select',
    ) as HTMLSelectElement
    expect(routingSelect.disabled).toBe(true)
    expect(
      (container.querySelector('[data-testid="session-executor-profile"]') as HTMLSelectElement).disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="session-browser-profile-select"]') as HTMLSelectElement).disabled,
    ).toBe(true)

    // Пара embedding-моделей отключена (оба селектора).
    const embeddingTriggers = findGroup(container, 'embedding').querySelectorAll(
      '[data-slot="select-trigger"]',
    )
    expect(embeddingTriggers.length).toBe(2)
    for (const trigger of embeddingTriggers) {
      expect((trigger as HTMLButtonElement).disabled).toBe(true)
    }

    // MCP и скилл-переключатели отключены.
    const mcpToggle = container.querySelector(
      '[data-testid="session-mcp-sys"] button[role="switch"]',
    ) as HTMLButtonElement
    expect(mcpToggle.disabled).toBe(true)
    const skillToggle = container.querySelector(
      '[data-testid="session-skill-deploy"] button[role="switch"]',
    ) as HTMLButtonElement
    expect(skillToggle.disabled).toBe(true)

    // Кнопка-триггер редактирования имени отключена и не открывает диалог.
    const editTrigger = container.querySelector('[data-testid="session-edit-trigger"]') as HTMLButtonElement
    expect(editTrigger.disabled).toBe(true)
    await act(async () => {
      editTrigger.click()
    })
    expect(useEntityEditStore.getState().target).toBeNull()

    // Клик по тумблеру «Быстрые ответы» не сохраняет (и форма не уезжает).
    await act(async () => {
      microToggle.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(
      findGroup(container, 'micro').querySelector('button[role="switch"]')!.getAttribute('aria-checked'),
    ).toBe('true')
  })

  it('не архивная сессия: плашки нет, тумблер по-прежнему сохраняется', async () => {
    const container = await renderTab()

    expect(container.querySelector('[data-testid="session-settings-archived"]')).toBeNull()
    const microToggle = findGroup(container, 'micro').querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement
    expect(microToggle.disabled).toBe(false)

    await act(async () => {
      microToggle.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    expect(mocks.updateSession.mock.calls[0]![1].settings.microFirst).toBe(false)
  })

  it('гонка: 409 SESSION_ARCHIVED даёт понятный тост, а не общий panel.saveError', async () => {
    mocks.updateSession.mockRejectedValueOnce(
      Object.assign(new Error('Сессия в архиве — изменения запрещены'), {
        status: 409,
        code: 'SESSION_ARCHIVED',
      }),
    )
    const container = await renderTab()

    // Текущая модель поведения: сессия в локальном сторе ещё не архивная,
    // меняем тумблер «Отладка» (сохраняется сразу).
    const debugToggle = findGroup(container, 'debug').querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement
    await act(async () => {
      debugToggle.click()
    })
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['sessionSettings.archived.saveError'],
        type: 'error',
      }),
    )
    const errorTexts = mocks.notify.mock.calls
      .map((call) => call[0] as { text?: string; type?: string })
      .filter((n) => n.type === 'error')
      .map((n) => n.text)
    expect(errorTexts).not.toContain(enDict['panel.saveError'])
    expect(errorTexts).toContain(enDict['sessionSettings.archived.saveError'])

    // Форма откатилась к серверному состоянию (архив ничего не поменял).
    expect(
      findGroup(container, 'debug').querySelector('button[role="switch"]')!.getAttribute('aria-checked'),
    ).toBe('false')
  })

  it('сессию заархивировали при открытой вкладке: контролы блокируются без перезагрузки', async () => {
    const container = await renderTab()
    expect(container.querySelector('[data-testid="session-settings-archived"]')).toBeNull()

    await act(async () => {
      setSession(EXPANDED_SETTINGS, '2026-11-30T00:00:00Z')
    })
    await act(async () => {})

    expect(container.querySelector('[data-testid="session-settings-archived"]')).not.toBeNull()
    const microToggle = findGroup(container, 'micro').querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement
    expect(microToggle.disabled).toBe(true)
    await act(async () => {
      microToggle.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })
})
