import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — мок для детерминизма.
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
  getProject: vi.fn(),
  listWorktrees: vi.fn(),
  bindWorktree: vi.fn(),
  notify: vi.fn(),
  // SessionSettingsTab зовёт `useCatalogModels` (полный каталог моделей для
  // селектора) — без мока `getModelGroups` загрузка повторяется на каждом
  // ререндере (`catalogLoaded` не встаёт) и тест повисает до таймаута.
  getModelGroups: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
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
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SessionSettingsTab } from './SessionSettingsTab'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { useWorktreesStore } from '@/stores/worktreesStore'
import type { WorktreeSummary } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PROJECT = { id: 'p1', name: 'P', owner_id: 'u1', members: { u1: 'owner' } }

function makeWorktree(id: string, overrides: Partial<WorktreeSummary> = {}): WorktreeSummary {
  return {
    id,
    projectId: 'p1',
    directory: `/ws/.worktrees/p1/${id}`,
    branch: 'feature/x',
    name: id,
    strategy: 'git',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  } as WorktreeSummary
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

beforeEach(() => {
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue({
    servers: [],
    enabled: [],
    disabled: [],
    mcpServers: [],
    mcpDisabledServers: [],
  })
  mocks.updateSessionMcp.mockResolvedValue({
    servers: [],
    enabled: [],
    disabled: [],
    mcpServers: [],
    mcpDisabledServers: [],
  })
  mocks.getSessionSkills.mockResolvedValue({
    session_id: 's1',
    skills: [],
    enabled: [],
    disabled: [],
  })
  mocks.updateSessionSkills.mockResolvedValue({
    session_id: 's1',
    skills: [],
    enabled: [],
    disabled: [],
  })
  mocks.getSecuritySettings.mockResolvedValue({ askTimeoutMs: 30_000 })
  mocks.updateSession.mockImplementation(async (_id: string, data: { settings: Record<string, unknown> }) => ({
    id: 's1',
    name: 'S',
    project_id: 'p1',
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
  mocks.getProject.mockResolvedValue(PROJECT)
  mocks.listWorktrees.mockResolvedValue([
    makeWorktree('w1', { name: 'feature-x', branch: 'feature/x' }),
  ])
  mocks.bindWorktree.mockResolvedValue({
    id: 's1',
    name: 'S',
    project_id: 'p1',
    settings: {},
    worktree: {
      worktree_id: 'w1',
      project_id: 'p1',
      repo_path: null,
      directory: '/ws/.worktrees/p1/w1',
      branch: 'feature/x',
    },
  })

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [
      {
        id: 's1',
        name: 'S',
        project_id: 'p1',
        settings: { model: 'm' },
      },
    ],
  } as never)
  useProjectsStore.setState({ projects: [PROJECT] as never })
  useProvidersStore.setState({
    providers: [],
    models: [],
    selectedProviderName: null,
    selectedModelName: null,
  })
  useEntityEditStore.setState({ target: null })
  useWorktreesStore.setState({ byProject: {}, loadingByProject: {}, error: null })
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

describe('SessionSettingsTab — рабочий каталог сессии (ADR-114 §9)', () => {
  const toggleOf = (container: HTMLElement, testId: string) =>
    container.querySelector(`[data-testid="${testId}"] button[role="switch"]`) as HTMLButtonElement

  it('без проекта селектора нет — показан пустой блок', async () => {
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: null, settings: { model: 'm' } }],
    } as never)

    const container = await renderTab()

    expect(container.querySelector('[data-testid="session-worktrees"]')).toBeNull()
    expect(container.querySelector('[data-testid="session-worktrees-empty"]')).not.toBeNull()
  })

  it('карточки: «Каталог проекта» и worktree проекта (имя, ветка, путь в подробностях)', async () => {
    const container = await renderTab()

    const projectCard = container.querySelector('[data-testid="session-worktree-project"]')!
    expect(projectCard.textContent).toContain(enDict['worktrees.session.projectDir'])

    const worktreeCard = container.querySelector('[data-testid="session-worktree-w1"]')!
    expect(worktreeCard.textContent).toContain('feature-x')
    expect(worktreeCard.querySelector('[data-testid="session-worktree-w1-branch"]')!.textContent)
      .toBe('feature/x')
    // Старого выпадающего списка и подписи в потоке нет: подсказка — в тултипе.
    expect(container.querySelector('[data-testid="session-worktree-select"]')).toBeNull()
    expect(container.textContent).not.toContain(enDict['worktrees.session.hint'])
    const tooltip = container.querySelector('[role="img"][aria-label]') as HTMLElement | null
    const tooltips = [...container.querySelectorAll('[role="img"]')]
    expect(
      tooltips.some((el) => el.getAttribute('aria-label') === enDict['worktrees.session.hint']),
    ).toBe(true)
    expect(tooltip).not.toBeNull()

    const details = worktreeCard.querySelector('[data-testid="session-worktree-w1-details"]') as HTMLDetailsElement
    expect(details.open).toBe(false)
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    expect(details.textContent).toContain('/ws/.worktrees/p1/w1')
  })

  it('привязка worktree тумблером на карточке (bind с id)', async () => {
    const container = await renderTab()

    const toggle = toggleOf(container, 'session-worktree-w1')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.bindWorktree).toHaveBeenCalledWith('s1', 'w1')
  })

  it('у сессии без привязки включён «Каталог проекта», worktree — выключен', async () => {
    const container = await renderTab()

    expect(toggleOf(container, 'session-worktree-project').getAttribute('aria-checked')).toBe('true')
    expect(toggleOf(container, 'session-worktree-w1').getAttribute('aria-checked')).toBe('false')
  })

  it('активная worktree включена; её тумблер отвязывает сессию (bind с null)', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: 'p1',
          settings: { model: 'm' },
          worktree: {
            worktree_id: 'w1',
            project_id: 'p1',
            repo_path: null,
            directory: '/ws/.worktrees/p1/w1',
            branch: 'feature/x',
          },
        },
      ],
    } as never)
    const container = await renderTab()

    expect(toggleOf(container, 'session-worktree-project').getAttribute('aria-checked')).toBe('false')
    const toggle = toggleOf(container, 'session-worktree-w1')
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.bindWorktree).toHaveBeenCalledWith('s1', null)
  })

  it('тумблер «Каталог проекта» привязывает каталог проекта (bind с null)', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: 'p1',
          settings: { model: 'm' },
          worktree: {
            worktree_id: 'w1',
            project_id: 'p1',
            repo_path: null,
            directory: '/ws/.worktrees/p1/w1',
            branch: 'feature/x',
          },
        },
      ],
    } as never)
    const container = await renderTab()

    await act(async () => {
      toggleOf(container, 'session-worktree-project').click()
    })
    await act(async () => {})

    expect(mocks.bindWorktree).toHaveBeenCalledWith('s1', null)
  })

  it('инвентарь проекта без worktree' + "'ов — сообщение о пустоте", async () => {
    mocks.listWorktrees.mockResolvedValue([])

    const container = await renderTab()

    expect(container.querySelector('[data-testid="session-worktree-project"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-worktrees-empty"]')).not.toBeNull()
  })

  it('ошибка привязки — уведомление', async () => {
    mocks.bindWorktree.mockRejectedValue(new Error('boom'))
    const container = await renderTab()

    await act(async () => {
      toggleOf(container, 'session-worktree-w1').click()
    })
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: enDict['worktrees.session.bindError'].replace('{error}', 'boom'),
      }),
    )
  })
})
