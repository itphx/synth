import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * Вкладка «Сессия»: единый вид строки-переключателя в `SessionSettingsBlock`.
 *
 * Требование владельца: краткая подпись слева (обычный размер текста, без
 * uppercase-каптиона), тумблер прижат к правому краю строки; никаких «Вкл» /
 * «Выкл» / «Включено» / «Выключено» рядом с тумблером. При `readOnly`
 * (архивная сессия) все тумблеры отключены.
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

const EMPTY_EFFECTIVE_MCP = {
  servers: [],
  enabled: [],
  disabled: [],
  mcpServers: [],
  mcpDisabledServers: [],
}

const EMPTY_EFFECTIVE_SKILLS = { session_id: 's1', skills: [], enabled: [], disabled: [] }

/** Настройки сессии: все подразделы раскрыты, чтобы все 9 строк были в DOM. */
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

/** Все 9 строк-переключателей: `data-testid` строки → ключ подписи. */
const TOGGLE_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['session-settings-row-ask-timeout', 'sessionSettings.askTimeout.toggle'],
  ['session-settings-row-micro', 'sessionSettings.micro.toggle'],
  ['session-settings-row-embedding', 'sessionSettings.micro.embedding.toggle'],
  ['session-decision-first', 'sessionSettings.micro.decision.toggle'],
  ['session-settings-row-routing', 'sessionSettings.routing.toggle'],
  ['session-settings-row-escalation', 'routing.escalation'],
  ['session-settings-row-cost', 'routing.cost'],
  ['session-settings-row-subagent', 'routing.subagent'],
  ['session-settings-row-debug', 'sessionSettings.debug.toggle'],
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

/** Элементы-строки переключателей единого блока настроек. */
function toggleRows(container: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = []
  for (const [testId, key] of TOGGLE_ROWS) {
    const row = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
    expect(row, `строка ${testId} (${key})`).not.toBeNull()
    rows.push(row!)
  }
  return rows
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
    groups: [], total: 0, offset: 0, limit: 200, next_offset: null,
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({
    policy: 'consistency', isOverridden: false, defaults: 'consistency',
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

describe('SessionSettingsBlock — строка-переключатель (подпись слева, тумблер справа)', () => {
  it('все 9 строк: подпись перед тумблером, без «Вкл/Выкл/Включено/Выключено»', async () => {
    const container = await renderTab()
    const rows = toggleRows(container)

    // Слова «состояния» больше не показываются рядом с тумблером.
    const stateTexts = [
      enDict['common.enabled'],
      enDict['common.disabled'],
      enDict['sessionSettings.debugOn'],
      enDict['sessionSettings.debugOff'],
      enDict['sessionSettings.askTimeoutEnabled'],
      enDict['sessionSettings.askTimeoutDisabled'],
    ]

    TOGGLE_ROWS.forEach(([testId, key], index) => {
      const row = rows[index]!
      const label = enDict[key as keyof typeof enDict]
      expect(row.tagName, testId).toBe('LABEL')
      expect(row.className, `${testId}: подпись и тумблер по краям`).toContain('justify-between')

      // Подпись слева — обычный `<span>` (не uppercase-каптион), текст — по ключу.
      const span = row.querySelector('span') as HTMLElement | null
      expect(span, `${testId}: подпись-<span>`).not.toBeNull()
      expect(span!.textContent?.trim(), `${testId}: текст подписи`).toBe(label)
      expect(span!.className, `${testId}: подпись без uppercase`).not.toContain('uppercase')

      // Тумблер — после подписи в DOM (прижат к правому краю строки).
      const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement | null
      expect(toggle, `${testId}: тумблер`).not.toBeNull()
      expect(toggle!.getAttribute('aria-label'), `${testId}: aria-label тумблера`).toBe(label)
      expect(
        span!.compareDocumentPosition(toggle!) & Node.DOCUMENT_POSITION_FOLLOWING,
        `${testId}: подпись перед тумблером`,
      ).toBeTruthy()
      expect(row.lastElementChild, `${testId}: тумблер — последний элемент строки`).toBe(toggle)

      // Нет слов состояния в тексте строки.
      for (const stateText of stateTexts) {
        expect(row.textContent, `${testId}: без «${stateText}»`).not.toContain(stateText)
      }
    })
  })

  it('readOnly (архивная сессия): все 9 тумблеров отключены, курсор без указателя', async () => {
    setSession(EXPANDED_SETTINGS, '2026-11-30T00:00:00Z')
    const container = await renderTab()
    const rows = toggleRows(container)

    TOGGLE_ROWS.forEach(([testId], index) => {
      const row = rows[index]!
      const toggle = row.querySelector('button[role="switch"]') as HTMLButtonElement
      expect(toggle.disabled, `${testId}: тумблер disabled`).toBe(true)
      expect(row.className, `${testId}: без cursor-pointer`).not.toContain('cursor-pointer')
      expect(row.className, `${testId}: cursor-default`).toContain('cursor-default')
    })
  })
})
