import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * Вкладка «Сессия» → блок «Маршрутизация»: выборы **чат-моделей** — те же
 * управляемые `ModelSelector`, что в области ввода (как в карточке «Проект»).
 *
 * Контракт, который держат тесты:
 * - у каждого поля остаётся видимая подпись (подпись + контрол, `PanelField`);
 * - выбор/сброс модели меняет состояние формы и уходит в тело
 *   `PATCH /sessions/:id` (`settings.routingContent.<кат>`, `routingEscalation`,
 *   `routingCost`, `subagentRouting`), но не глобальный выбор стора провайдеров;
 * - старый `<PanelSelect>` саб-агентов с полным списком `<option>` убран —
 *   в блоке остаётся единственный нативный селект (стратегия маршрутизации).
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

  // jsdom не знает ResizeObserver (его использует `MobileMenuSheet`/виртуализатор).
  if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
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

vi.mock('@/lib/api/synthApi', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api/synthApi')
  return { ...actual, synthApi: mocks }
})
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
// Пикер профилей живёт в Popover: для теста логики сохранения раскрываем содержимое.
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

/** Каталог моделей: две пары одного провайдера. */
function modelPage(): unknown {
  const models = [
    { id: 'itphx/m1', name: 'm1', provider: 'itphx', enabled: true, isDefault: true },
    { id: 'itphx/m2', name: 'm2', provider: 'itphx', enabled: true, isDefault: false },
  ]
  return {
    groups: [{ provider: { name: 'itphx', type: 'openai', icon: '', defaultModel: '' }, models }],
    page: { models, total: models.length, offset: 0, limit: 500, next_offset: null },
  }
}

const EMPTY_MCP = {
  servers: [],
  enabled: [],
  disabled: [],
  mcpServers: [],
  mcpDisabledServers: [],
}

const EMPTY_SKILLS = { session_id: 's1', skills: [], enabled: [], disabled: [] }

/** Настройки сессии по умолчанию: все подразделы маршрутизации раскрыты. */
const BASE_SETTINGS: Record<string, unknown> = {
  model: 'm',
  routingEnabled: true,
  routingEscalation: { enabled: true, minLength: 10 },
  routingCost: { enabled: true, maxCheapTokens: 500 },
  subagentRouting: { enabled: true },
}

let serverSettings: Record<string, unknown> = { ...BASE_SETTINGS }

// jsdom не считает размеры/позиции — виртуализатору списка моделей нужен макет.
const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')

function mockLayout(): void {
  Element.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 560, width: 600, height: 560,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return 560 } })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return 600 } })
}

function restoreLayout(): void {
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
}

/** Прогон нескольких макротиков: промисы загрузок и `setTimeout(0)` виртуализатора. */
async function flush(ticks = 6): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

const byTestId = (id: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${id}"]`)

const routingGroup = (container: HTMLElement): HTMLElement => {
  const el = container.querySelector('[data-testid="session-settings-group-routing"]') as HTMLElement | null
  expect(el, 'подраздел «Маршрутизация»').toBeTruthy()
  return el!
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
  await flush(8)
  return container
}

/** Открыть Radix-дропдаун: он раскрывается по `pointerdown` (как в браузере). */
async function openMenu(trigger: HTMLElement | null): Promise<void> {
  expect(trigger, 'триггер селектора модели не найден').toBeTruthy()
  await act(async () => {
    trigger!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
  })
  await flush(6)
}

/** Выбрать модель в открытом дропдауне `ModelSelector` по её id каталога. */
async function selectModel(testId: string, modelId: string): Promise<void> {
  await openMenu(byTestId(testId))
  const row = document.body.querySelector(`[data-testid="model-row-${modelId}"]`) as HTMLElement | null
  expect(row, `строка каталога ${modelId}`).not.toBeNull()
  await act(async () => {
    ;(row!.firstElementChild as HTMLElement).click()
  })
  await flush(6)
}

/** Сброс значения (`allowClear`) кнопкой в шапке дропдауна. */
async function resetModel(testId: string): Promise<void> {
  await openMenu(byTestId(testId))
  const clear = document.body.querySelector('[data-testid="models-clear"]') as HTMLElement | null
  expect(clear, 'кнопка сброса модели').not.toBeNull()
  await act(async () => {
    clear!.click()
  })
  await flush(6)
}

/** Тело `settings` последнего вызова `PATCH /sessions/:id`. */
const lastPatchBody = (): Record<string, unknown> => {
  expect(mocks.updateSession).toHaveBeenCalled()
  const calls = mocks.updateSession.mock.calls
  const [, payload] = calls[calls.length - 1] as [string, { settings: Record<string, unknown> }]
  return payload.settings
}

function setSessionSettings(settings: Record<string, unknown>): void {
  serverSettings = { ...settings }
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: null, settings: { ...serverSettings } }],
  } as never)
}

beforeEach(() => {
  mockLayout()
  vi.clearAllMocks()
  mocks.getAgents.mockResolvedValue({ agents: [] })
  mocks.getSessionMcpEffective.mockResolvedValue(EMPTY_MCP)
  mocks.updateSessionMcp.mockResolvedValue(EMPTY_MCP)
  mocks.getSessionSkills.mockResolvedValue(EMPTY_SKILLS)
  mocks.updateSessionSkills.mockResolvedValue(EMPTY_SKILLS)
  mocks.getSecuritySettings.mockResolvedValue({ askTimeoutMs: 30_000 })
  // Как настоящий сервер: `settings` из PATCH — shallow merge поверх текущих настроек.
  serverSettings = { ...BASE_SETTINGS }
  mocks.updateSession.mockImplementation(
    async (_id: string, data: { settings?: Record<string, unknown> }) => {
      serverSettings = { ...serverSettings, ...(data.settings ?? {}) }
      return { id: 's1', name: 'S', project_id: null, settings: serverSettings }
    },
  )
  mocks.getProviders.mockResolvedValue({
    providers: [{ name: 'itphx', type: 'openai', icon: '', url: '', model: 'm1', enabled: true }],
    default_provider: 'itphx',
  })
  mocks.getModels.mockResolvedValue([])
  mocks.getModelGroups.mockResolvedValue(modelPage())
  mocks.listModelGroups.mockResolvedValue({
    groups: [], total: 0, offset: 0, limit: 200, next_offset: null,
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
  setSessionSettings(BASE_SETTINGS)
  useProjectsStore.setState({ projects: [] })
  useProvidersStore.setState({
    providers: [],
    modelGroups: [],
    models: [],
    catalogModels: [],
    catalogModelsByProject: {},
    catalogLoadingByProject: {},
    catalogLoadedByProject: {},
    catalogLoading: false,
    catalogLoaded: false,
    modelsLoading: false,
    modelsError: null,
    loading: false,
    error: null,
    selectedProviderName: null,
    selectedModelName: null,
    favorites: [],
    recents: [],
    revision: 0,
  })
  useEntityEditStore.setState({ target: null })
})

afterEach(async () => {
  restoreLayout()
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
})

describe('SessionSettingsTab — маршрутизация: селекторы моделей как в композере', () => {
  it('все выборы чат-моделей — управляемые ModelSelector с подписью поля и триггером-кнопкой', async () => {
    const container = await renderTab()
    const group = routingGroup(container)

    // Подписи полей видны (подпись + контрол), как и раньше.
    for (const key of [
      'routing.content.coding',
      'routing.content.chat',
      'routing.content.research',
      'routing.escalation.fallback',
      'routing.cost.cheap',
      'routing.subagent.model',
    ]) {
      expect(group.textContent, key).toContain(enDict[key as keyof typeof enDict])
    }

    // Пустой выбор показывает плейсхолдер, доступное имя — имя поля.
    const fields: Array<[string, string, string]> = [
      ['routing-model-coding', 'routing.content.coding', 'routing.modelNotSet'],
      ['routing-model-chat', 'routing.content.chat', 'routing.modelNotSet'],
      ['routing-model-research', 'routing.content.research', 'routing.modelNotSet'],
      ['routing-model-escalation-fallback', 'routing.escalation.fallback', 'routing.modelNotSet'],
      ['routing-model-cost-cheap', 'routing.cost.cheap', 'routing.modelNotSet'],
      ['routing-model-subagent', 'routing.subagent.model', 'routing.subagent.modelAuto'],
    ]
    for (const [testId, labelKey, placeholderKey] of fields) {
      const trigger = byTestId(testId)
      expect(trigger, testId).not.toBeNull()
      expect(trigger!.tagName).toBe('BUTTON')
      expect(trigger!.getAttribute('aria-label')).toBe(enDict[labelKey as keyof typeof enDict])
      expect(trigger!.textContent).toContain(enDict[placeholderKey as keyof typeof enDict])
      expect(group.contains(trigger!), `${testId} в подразделе маршрутизации`).toBe(true)
    }

    // Старый список `<option>` саб-агентов убран: нативный селект остался один — стратегия.
    const selects = group.querySelectorAll('select')
    expect(selects).toHaveLength(1)
    expect(selects[0]!.getAttribute('aria-label')).toBe(enDict['routing.strategy'])
    // Балансиры в управляемом режиме не показываются.
    expect(mocks.listModelGroups).not.toHaveBeenCalled()
  })

  it('контентная маршрутизация: выбор coding/chat/research уходит в тело PATCH', async () => {
    await renderTab()

    await selectModel('routing-model-coding', 'itphx/m2')
    expect(lastPatchBody().routingContent).toEqual({
      coding: { provider: 'itphx', model: 'm2' },
      chat: { provider: '', model: '' },
      research: { provider: '', model: '' },
    })

    await selectModel('routing-model-chat', 'itphx/m2')
    expect(lastPatchBody().routingContent).toEqual({
      coding: { provider: 'itphx', model: 'm2' },
      chat: { provider: 'itphx', model: 'm2' },
      research: { provider: '', model: '' },
    })

    await selectModel('routing-model-research', 'itphx/m2')
    expect(lastPatchBody().routingContent).toEqual({
      coding: { provider: 'itphx', model: 'm2' },
      chat: { provider: 'itphx', model: 'm2' },
      research: { provider: 'itphx', model: 'm2' },
    })

    // Управляемый режим: глобальный выбор стора провайдеров не меняется.
    expect(useProvidersStore.getState().selectedModelName).toBe('m')
  })

  it('сброс контентной модели (allowClear) отправляет пустые строки provider/model', async () => {
    setSessionSettings({
      ...BASE_SETTINGS,
      routingContent: { coding: { provider: 'itphx', model: 'm2' } },
    })
    await renderTab()

    // Выбранная модель видна в триггере.
    expect(byTestId('routing-model-coding')!.textContent).toContain('m2')

    await resetModel('routing-model-coding')

    expect(lastPatchBody().routingContent).toEqual({
      coding: { provider: '', model: '' },
      chat: { provider: '', model: '' },
      research: { provider: '', model: '' },
    })
    // После сброса триггер снова показывает плейсхолдер «не задано».
    expect(byTestId('routing-model-coding')!.textContent).toContain(enDict['routing.modelNotSet'])
  })

  it('эскалация и стоимость: выбор и сброс fallback/дешёвой модели уходят в тело PATCH', async () => {
    await renderTab()

    await selectModel('routing-model-escalation-fallback', 'itphx/m2')
    expect(lastPatchBody().routingEscalation).toEqual(expect.objectContaining({
      enabled: true,
      fallbackProvider: 'itphx',
      fallbackModel: 'm2',
    }))

    await selectModel('routing-model-cost-cheap', 'itphx/m2')
    expect(lastPatchBody().routingCost).toEqual(expect.objectContaining({
      enabled: true,
      cheapProvider: 'itphx',
      cheapModel: 'm2',
    }))

    await resetModel('routing-model-escalation-fallback')
    expect(lastPatchBody().routingEscalation).toEqual(expect.objectContaining({
      fallbackProvider: '',
      fallbackModel: '',
    }))

    await resetModel('routing-model-cost-cheap')
    expect(lastPatchBody().routingCost).toEqual(expect.objectContaining({
      cheapProvider: '',
      cheapModel: '',
    }))
  })

  it('саб-агенты: выбор модели уходит в subagentRouting, сброс — «авто» (пустые provider/model)', async () => {
    await renderTab()

    await selectModel('routing-model-subagent', 'itphx/m2')
    expect(lastPatchBody().subagentRouting).toEqual({
      enabled: true,
      model: 'm2',
      provider: 'itphx',
    })
    expect(byTestId('routing-model-subagent')!.textContent).toContain('m2')

    await resetModel('routing-model-subagent')
    const body = lastPatchBody().subagentRouting as Record<string, unknown>
    expect(body.model).toBe('')
    expect(body.provider).toBeUndefined()
    expect(body.enabled).toBe(true)
    // Пустой выбор снова показывает «Авто» (плейсхолдер).
    expect(byTestId('routing-model-subagent')!.textContent).toContain(
      enDict['routing.subagent.modelAuto'],
    )
  })
})
