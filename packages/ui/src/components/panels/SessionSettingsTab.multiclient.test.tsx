import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * Вкладка «Сессия» в **двух клиентах** (две вкладки браузера с одной сессией).
 *
 * Баг: вкладка держала локальную форму и считала правкой расхождение формы с
 * текущими `session.settings`. Когда первый клиент сохранял `microFirst: true`,
 * второй (с устаревшей формой) видел расхождение как свою правку и отправлял
 * полный снимок старых настроек — `microFirst: false` возвращался, и начинался
 * бесконечный пинг-понг PATCH (1872 запроса за ~15 с).
 *
 * Модель после фикса: правка = отличие формы от эталона (`baseline` — последний
 * синхронизированный снимок серверных значений). Внешнее изменение при
 * отсутствии локальных правок принимается без PATCH.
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
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  getProject: vi.fn(),
  listWorktrees: vi.fn(),
  getExecutionProfiles: vi.fn(),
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

/** Потолок PATCH в тесте: больше — это уже пинг-понг (баг), а не сохранение. */
const MAX_PATCHES = 5

/** «Серверное» состояние настроек сессии — живёт в замыкании теста. */
let serverSettings: Record<string, unknown> = {}
/** Сколько PATCH пришло на «сервер» (защита от бесконечного пинг-понга). */
let patchCount = 0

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

/** Два независимых экземпляра вкладки (два `createRoot`) — «два клиента». */
async function renderTwoTabs(): Promise<[HTMLElement, HTMLElement]> {
  const first = await renderTab()
  const second = await renderTab()
  await act(async () => {})
  return [first, second]
}

/** Тумблер «Быстрые ответы» в подразделе `micro`. */
const microToggle = (container: HTMLElement): HTMLButtonElement => {
  const el = container.querySelector(
    '[data-testid="session-settings-group-micro"] button[role="switch"]',
  ) as HTMLButtonElement | null
  expect(el, 'тумблер «Быстрые ответы»').toBeTruthy()
  return el!
}

/** Тумблер «Маршрутизация» в подразделе `routing`. */
const routingToggle = (container: HTMLElement): HTMLButtonElement => {
  const el = container.querySelector(
    '[data-testid="session-settings-group-routing"] button[role="switch"]',
  ) as HTMLButtonElement | null
  expect(el, 'тумблер «Маршрутизация»').toBeTruthy()
  return el!
}

/** Перекрывает окно debounce автосохранения и даёт выполниться промисам. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000))
  })
  await act(async () => {})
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

  // Как настоящий сервер: `settings` из PATCH — shallow merge поверх текущих
  // настроек сессии, ответ — обновлённая сессия целиком.
  serverSettings = { model: 'm' }
  patchCount = 0
  mocks.updateSession.mockImplementation(
    async (_id: string, data: { settings?: Record<string, unknown> }) => {
      patchCount += 1
      // Предохранитель от пинг-понга (баг): вместо бесконечного цикла запросов
      // «сервер» отказывает, и тест падает понятным ассертом, а не зависает.
      if (patchCount > MAX_PATCHES) throw new Error(`PATCH loop: ${patchCount}`)
      serverSettings = { ...serverSettings, ...(data.settings ?? {}) }
      return { id: 's1', name: 'S', project_id: null, settings: serverSettings }
    },
  )

  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: null })
  mocks.getModels.mockResolvedValue([])
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'consistency', isOverridden: false, defaults: 'consistency' })
  mocks.getProject.mockResolvedValue(null)
  mocks.listWorktrees.mockResolvedValue([])
  mocks.getExecutionProfiles.mockResolvedValue(CATALOG)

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
        settings: { ...serverSettings },
      },
    ],
  } as never)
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

describe('SessionSettingsTab — два клиента на одной сессии (baseline автосохранения)', () => {
  it('переключение тумблера в первом клиенте не запускает пинг-понг PATCH', async () => {
    const [first, second] = await renderTwoTabs()
    expect(microToggle(first).getAttribute('aria-checked')).toBe('false')
    expect(microToggle(second).getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      microToggle(first).click()
    })
    await settle()

    // Ровно один PATCH: второй клиент принимает внешнее изменение, а не спорит с ним.
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    expect(useSessionsStore.getState().sessions[0]!.settings.microFirst).toBe(true)
    // Оба экземпляра показывают включённый тумблер.
    expect(microToggle(first).getAttribute('aria-checked')).toBe('true')
    expect(microToggle(second).getAttribute('aria-checked')).toBe('true')
    expect(
      second.querySelector('[data-testid="session-settings-group-micro"]')!.textContent,
    ).toContain(enDict['sessionSettings.micro.toggle'])
  })

  it('внешнее изменение при отсутствии локальных правок принимается без PATCH', async () => {
    const [first, second] = await renderTwoTabs()
    expect(routingToggle(first).getAttribute('aria-checked')).toBe('false')

    // Другой клиент (или API) включил маршрутизацию — стор сессии обновился.
    await act(async () => {
      const current = useSessionsStore.getState().sessions[0]!
      useSessionsStore.getState().upsertSession({
        ...current,
        settings: { ...(current.settings as Record<string, unknown>), routingEnabled: true },
      })
    })
    await settle()

    // Форма приняла серверное значение, обратных PATCH нет.
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(routingToggle(first).getAttribute('aria-checked')).toBe('true')
    expect(routingToggle(second).getAttribute('aria-checked')).toBe('true')
  })

  it('локальная правка побеждает внешнее изменение, после сохранения эталон — из ответа', async () => {
    const [first] = await renderTwoTabs()
    const second = roots[1]!.container

    // Локальная правка в первом клиенте…
    await act(async () => {
      microToggle(first).click()
    })
    await act(async () => {})

    // …и одновременно внешнее изменение (другой клиент включил маршрутизацию).
    await act(async () => {
      const current = useSessionsStore.getState().sessions[0]!
      useSessionsStore.getState().upsertSession({
        ...current,
        settings: { ...(current.settings as Record<string, unknown>), routingEnabled: true },
      })
    })
    await settle()

    // Локальная правка ушла на сервер (last-writer-wins), после чего оба клиента
    // сошлись на серверном состоянии: и правка первого, и внешнее изменение.
    expect(useSessionsStore.getState().sessions[0]!.settings.microFirst).toBe(true)
    expect(microToggle(first).getAttribute('aria-checked')).toBe('true')
    expect(microToggle(second).getAttribute('aria-checked')).toBe('true')
    // Цикла нет: сохранение завершилось, а не повторяется на каждом рендере.
    const calls = mocks.updateSession.mock.calls.length
    await settle()
    expect(mocks.updateSession.mock.calls.length).toBe(calls)
  })
})
