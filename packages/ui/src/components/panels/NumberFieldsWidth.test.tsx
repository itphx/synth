/**
 * Ширина числовых полей правой панели — единый эталон вкладки «Контекст»
 * (`ContextTab.tsx`, `NumberSetting`/`RadioSetting`): контрол `w-20` (80px),
 * значение выровнено вправо (`text-right`). Числовые поля «Сессии»
 * (`SessionSettingsBlock`), «Проекта» (`ProjectInstructionsLimits`) и
 * редактора таймера (`TimerEditorDialog`) обязаны быть той же ширины —
 * иначе строки «подпись слева — число справа» разъезжаются по панели.
 *
 * Проверка — по DOM после рендера: итоговые классы ширины даёт `cn`/twMerge
 * (`w-20` перебивает базовый `w-full` китовых контролов), поэтому проверяется
 * именно `classList` элемента ввода, а не исходник компонента.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  getSessions: vi.fn(),
  createTimer: vi.fn(),
  patchTimer: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('../chat/ModelSelector', () => ({
  ModelSelector: (props: { disabled?: boolean; testId?: string }) =>
    React.createElement('button', {
      type: 'button',
      'data-testid': props.testId ?? 'model-selector',
      disabled: props.disabled,
    }),
}))
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})
// Селект сессии редактора таймера тянет свой API — в тесте ширины он не нужен.
vi.mock('@/components/settings/entity-selects', () => ({
  SessionSelect: (props: { label?: string; testId?: string }) =>
    React.createElement('div', { 'data-testid': props.testId ?? 'session-select' }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SessionSettingsTab } from './SessionSettingsTab'
import { ProjectInstructionsLimits } from './project/ProjectInstructionsLimits'
import { TimerEditorDialog } from './automation/TimerEditorDialog'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'
import {
  DEFAULT_PROJECT_INSTRUCTIONS_LIMITS,
  type ProjectInstructionsLimits as Limits,
} from '@/lib/api/projectInstructions'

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

const EMPTY_EFFECTIVE_MCP = {
  servers: [],
  enabled: [],
  disabled: [],
  mcpServers: [],
  mcpDisabledServers: [],
}

const EMPTY_EFFECTIVE_SKILLS = { session_id: 's1', skills: [], enabled: [], disabled: [] }

/** Настройки сессии со всеми подразделами: рисуются все числовые поля блока. */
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

const PROJECT_LIMITS: Limits = { maxChars: 40_000, lazyMaxChars: 8_000 }

/** Стаб `fetch`: GET/PUT/DELETE настроек инструкций проекта. */
function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        limits: PROJECT_LIMITS,
        saved: { ...PROJECT_LIMITS },
        defaults: DEFAULT_PROJECT_INSTRUCTIONS_LIMITS,
        source: 'project',
        restartRequired: false,
      }),
    })),
  )
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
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
  return container
}

/** Все числовые поля области: `w-20` (80px), значение вправо, без иной ширины. */
function expectNumberWidths(scope: ParentNode, label: string): HTMLInputElement[] {
  const inputs = [...scope.querySelectorAll<HTMLInputElement>('input[type="number"]')]
  for (const input of inputs) {
    const name =
      input.getAttribute('data-testid') ??
      input.getAttribute('aria-label') ??
      input.id ??
      'number-input'
    const classes = input.classList
    expect(classes.contains('w-20'), `${label} / ${name}: ширина w-20 (классы: ${input.className})`).toBe(true)
    expect(classes.contains('text-right'), `${label} / ${name}: значение вправо`).toBe(true)
    expect(classes.contains('w-24'), `${label} / ${name}: без w-24`).toBe(false)
    expect(classes.contains('w-16'), `${label} / ${name}: без w-16`).toBe(false)
    expect(classes.contains('w-full'), `${label} / ${name}: без w-full`).toBe(false)
  }
  return inputs
}

function setSession(settings: Record<string, unknown>): void {
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'S', project_id: null, settings: { ...settings } },
    ],
  } as never)
}

function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue(EMPTY_EFFECTIVE_MCP)
  mocks.updateSessionMcp.mockResolvedValue(EMPTY_EFFECTIVE_MCP)
  mocks.getSessionSkills.mockResolvedValue(EMPTY_EFFECTIVE_SKILLS)
  mocks.updateSessionSkills.mockResolvedValue(EMPTY_EFFECTIVE_SKILLS)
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
  mocks.getSessions.mockResolvedValue([])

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
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('Числовые поля правой панели — единая ширина w-20 (80px)', () => {
  it('SessionSettingsBlock: таймаут подтверждения, лимит ответа, эскалация, порог стоимости', async () => {
    const container = await mount(<SessionSettingsTab />)
    const inputs = expectNumberWidths(container, 'SessionSettingsBlock')

    // Все четыре числовых поля блока действительно отрисованы.
    expect(inputs.length).toBe(4)
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="session-max-tokens"]')?.classList.contains(
        'w-20',
      ),
    ).toBe(true)
  })

  it('ProjectInstructionsLimits: оба лимита инструкций проекта', async () => {
    stubFetch()
    const container = await mount(
      <ProjectInstructionsLimits projectId="p1" canManage />,
    )
    const inputs = expectNumberWidths(container, 'ProjectInstructionsLimits')

    expect(inputs.length).toBe(2)
    expect(container.querySelector('#project-instructions-maxChars')).not.toBeNull()
    expect(container.querySelector('#project-instructions-lazyMaxChars')).not.toBeNull()
  })

  it('TimerEditorDialog: интервал и задержка', async () => {
    await mount(
      <TimerEditorDialog
        open
        kind="timer"
        timer={null}
        defaultSessionId="s1"
        onClose={() => {}}
      />,
    )
    // Диалог рендерится в портал `document.body`.
    const delay = document.body.querySelector<HTMLInputElement>('[data-testid="timer-delay"]')
    expect(delay, 'поле задержки').not.toBeNull()
    expectNumberWidths(document.body, 'TimerEditorDialog (delay)')
    expect(delay!.classList.contains('w-20')).toBe(true)

    const repeat = document.body.querySelector<HTMLSelectElement>('#timer-repeat')
    expect(repeat, 'селект повтора').not.toBeNull()
    await act(async () => {
      setSelectValue(repeat!, 'every')
    })
    await flush()

    const interval = document.body.querySelector<HTMLInputElement>('[data-testid="timer-interval"]')
    expect(interval, 'поле интервала').not.toBeNull()
    expectNumberWidths(document.body, 'TimerEditorDialog (interval)')
    expect(interval!.classList.contains('w-20')).toBe(true)
  })
})
