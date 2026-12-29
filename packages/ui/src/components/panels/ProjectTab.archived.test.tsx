/**
 * PROP-154: архивный проект — вкладка «Проект» read-only.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner` (текст `archive.readOnly.project`);
 * - ключевые контролы заблокированы (имя/иконка проекта, рабочий каталог,
 *   исполнение, модели/агенты, лимиты инструкций, доступ, MCP, скиллы, план,
 *   инварианты, журнал, сниппеты, worktree);
 * - клики и ввод не уходят в API (`updateProject`/`updateProjectMcp`/
 *   `updateProjectSkills`/...);
 * - активный проект — как раньше: баннера нет, контролы активны.
 */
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
  getProject: vi.fn(),
  getProjectMcp: vi.fn(),
  updateProjectMcp: vi.fn(),
  getMcpRegistry: vi.fn(),
  addMcpRegistryEntry: vi.fn(),
  updateMcpRegistryEntry: vi.fn(),
  deleteMcpRegistryEntry: vi.fn(),
  getProjectSkills: vi.fn(),
  updateProjectSkills: vi.fn(),
  updateProject: vi.fn(),
  getExecutionProfiles: vi.fn(),
  getWorkspaceRoot: vi.fn(),
  listSecrets: vi.fn(),
  getProjectLogPage: vi.fn(),
  notify: vi.fn(),
  getAllAgents: vi.fn(),
  getProviders: vi.fn(),
  getModelGroups: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProjectTab } from './ProjectTab'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useMcpStore } from '@/stores/mcpStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const ARCHIVED_AT = '2026-02-01T00:00:00.000Z'

const PROJECT = {
  id: 'p1',
  name: 'P',
  owner_id: 'u1',
  members: { u1: 'owner' },
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  executor: { allowedProfiles: [] as string[], allowedBrowserProfiles: [] as string[] },
  created_at: '',
  updated_at: '',
}

const REGISTRY = [
  { id: 'e-sys', name: 'sys', origin: 'instance', scopeId: null, trust: 'builtin', config: { type: 'http', url: 'http://x' } },
  { id: 'e-prj', name: 'prj', origin: 'project', scopeId: 'p1', trust: 'community', config: { type: 'http', url: 'http://z' } },
]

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
          <ProjectTab />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function blurEl(el: Element) {
  await act(async () => {
    el.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
  })
}

function seed(archived: boolean) {
  const project = archived ? { ...PROJECT, archived_at: ARCHIVED_AT } : { ...PROJECT }
  mocks.getProject.mockResolvedValue(project)
  useProjectsStore.setState({ projects: [project] as never })
  return project
}

beforeEach(() => {
  vi.clearAllMocks()
  confirmMock.mockResolvedValue(true)
  mocks.getAllAgents.mockResolvedValue({ agents: [], default_agent: null })
  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: '' })
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
  mocks.getProjectMcp.mockResolvedValue({
    enabled: [],
    defaultOn: [],
    knownServers: ['sys', 'prj'],
  })
  mocks.getMcpRegistry.mockResolvedValue({ entries: REGISTRY })
  mocks.getProjectSkills.mockResolvedValue({
    project_id: 'p1',
    skills: [
      { name: 'alpha', scope: 'project', trusted: true, description: 'demo' },
    ],
    enabled: [],
    defaultOn: [],
  })
  mocks.updateProject.mockResolvedValue(PROJECT)
  mocks.getExecutionProfiles.mockResolvedValue({
    provider: 'http',
    pooling: 'project',
    defaultProfile: 'default',
    profiles: ['default', 'devops'],
    browserProfiles: ['browser'],
    browserDefaultProfile: 'browser',
  })
  mocks.getWorkspaceRoot.mockResolvedValue({ root: '/ws', entries: [] })
  mocks.listSecrets.mockResolvedValue({ secrets: [], total: 0, offset: 0, limit: 50, next_offset: null })
  mocks.getProjectLogPage.mockResolvedValue({ entries: [], total: 0, offset: 0, limit: 50, next_offset: null })
  // Лимиты инструкций читаются напрямую через `fetch` (`lib/api/projectInstructions`).
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        limits: { maxChars: 10000, lazyMaxChars: 3000 },
        source: 'default',
      }),
    })) as unknown as typeof fetch,
  )

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'm' } }],
  } as never)
  useAuthStore.setState({ user: { id: 'u1', username: 'owner', roles: [] }, deployment: null } as never)
  useEntityEditStore.setState({ target: null })
  useMcpStore.setState({ registry: null, loading: false, error: null })
  useSecretsStore.setState({ items: {}, refs: {}, loading: {}, error: {}, revision: 0 })
  seed(true)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ProjectTab — архивный проект (PROP-154)', () => {
  it('баннер и заблокированные ключевые контролы', async () => {
    const container = await renderTab()

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner, 'баннер архива').not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])

    // Имя/иконка проекта — триггер диалога заблокирован.
    expect(
      (container.querySelector('[data-testid="project-edit-trigger"]') as HTMLButtonElement).disabled,
    ).toBe(true)

    // Рабочий каталог — поле read-only, кнопки выбора нет.
    const ws = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    expect(ws.readOnly).toBe(true)
    expect(container.querySelector('[data-testid="project-workspace-browse"]')).toBeNull()

    // Исполнение — селект disabled, каталог профилей не читается, вид read-only.
    expect(
      (container.querySelector('[data-testid="project-executor-profile"]') as HTMLSelectElement).disabled,
    ).toBe(true)
    expect(container.querySelector('[data-testid="project-executor-readonly"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-executor-reset"]')).toBeNull()

    // Модели и агенты — read-only вид (контролов нет).
    expect(container.querySelector('[data-testid="project-llm-readonly"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-llm-default-agent"]')).toBeNull()

    // Лимиты инструкций — read-only вид.
    expect(container.querySelector('[data-testid="project-instructions-readonly"]')).not.toBeNull()

    // MCP: тумблеры disabled, создания/правки проектной записи нет.
    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')!
    const sysToggles = [...sysRow.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    expect(sysToggles).toHaveLength(2)
    expect(sysToggles.every((t) => t.disabled)).toBe(true)
    expect(container.querySelector('[data-testid="project-mcp-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-prj-edit"]')).toBeNull()

    // Скиллы: тумблеры disabled.
    const skillRow = container.querySelector('[data-testid="project-skill-alpha"]')!
    const skillToggles = [...skillRow.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    expect(skillToggles).toHaveLength(2)
    expect(skillToggles.every((t) => t.disabled)).toBe(true)

    // План/инварианты/журнал/сниппеты: кнопок создания нет.
    expect(container.querySelector('[data-testid="plan-summary-create"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-invariants-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-journal-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-snippets-add"]')).toBeNull()
  })

  it('клики и ввод не вызывают API проекта', async () => {
    const container = await renderTab()

    await act(async () => {
      ;(container.querySelector('[data-testid="project-edit-trigger"]') as HTMLButtonElement).click()
    })
    expect(useEntityEditStore.getState().target).toBeNull()

    const ws = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    await setInputValue(ws, '/home/user/ws')
    await blurEl(ws)

    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')!
    await act(async () => {
      ;(sysRow.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[0]).click()
    })

    const skillRow = container.querySelector('[data-testid="project-skill-alpha"]')!
    await act(async () => {
      ;(skillRow.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[0]).click()
    })
    await act(async () => {})

    expect(mocks.updateProject).not.toHaveBeenCalled()
    expect(mocks.updateProjectMcp).not.toHaveBeenCalled()
    expect(mocks.updateProjectSkills).not.toHaveBeenCalled()
    expect(mocks.getExecutionProfiles).not.toHaveBeenCalled()
  })

  it('сессия без проекта: архивный проект не предлагается целью привязки', async () => {
    useProjectsStore.setState({
      projects: [
        { ...PROJECT, archived_at: ARCHIVED_AT },
        { ...PROJECT, id: 'p2', name: 'Active' },
      ] as never,
    })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: null, settings: { model: 'm' } }],
    } as never)

    const container = await renderTab()
    const select = container.querySelector(
      `select[aria-label="${enDict['projectTab.noProject.attachPlaceholder']}"]`,
    ) as HTMLSelectElement | null
    expect(select, 'селект привязки к проекту').not.toBeNull()
    const values = [...select!.options].map((o) => o.value)
    expect(values).toContain('p2')
    expect(values).not.toContain('p1')
  })

  it('активный проект — без баннера, контролы активны', async () => {
    const container = await (async () => {
      seed(false)
      return renderTab()
    })()

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).toBeNull()
    expect(
      (container.querySelector('[data-testid="project-edit-trigger"]') as HTMLButtonElement).disabled,
    ).toBe(false)
    const ws = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    expect(ws.readOnly).toBe(false)
    expect(container.querySelector('[data-testid="project-workspace-browse"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-add"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="plan-summary-create"]')).not.toBeNull()
  })
})
