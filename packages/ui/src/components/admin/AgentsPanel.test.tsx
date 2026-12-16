import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const apiMock = vi.hoisted(() => ({
  getAllAgents: vi.fn(),
  getAgents: vi.fn(),
  getProviders: vi.fn(async (): Promise<{ providers: ProviderInfo[]; default_provider: string }> => ({ providers: [], default_provider: '' })),
  getModels: vi.fn(async () => []),
  // Каталог постраничен: форма агента догружает все страницы выбранного провайдера.
  getModelsPage: vi.fn(
    async (): Promise<ModelsPage> => ({
      models: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    }),
  ),
  getContextFiles: vi.fn(async () => ({ files: [] })),
  getAgentDetail: vi.fn(async () => ({})),
  saveAgent: vi.fn(async () => ({})),
  getExecutionProfiles: vi.fn(async () => ({
    provider: 'static',
    pooling: 'instance',
    defaultProfile: 'default',
    profiles: ['default'],
    browserProfiles: ['browser'],
    browserDefaultProfile: 'browser',
    details: [],
  })),
  toggleAgent: vi.fn(async () => undefined),
  deleteAgent: vi.fn(async () => undefined),
  getDefaultAgentInfo: vi.fn(async () => ({ defaultAgent: 'assistant', isOverridden: false, defaults: 'assistant' })),
  setDefaultAgent: vi.fn(async (id: string) => ({ defaultAgent: id })),
  resetDefaultAgent: vi.fn(async () => ({ status: 'restored', defaultAgent: 'assistant', isOverridden: false, defaults: 'assistant' })),
  listSshKeys: vi.fn(async () => []),
  // PROP-124: режим инстанса для SSH-ключей (`/settings/ssh`).
  getSshSettings: vi.fn(async () => ({
    mode: 'tools',
    saved: null,
    defaults: 'tools',
    source: 'config',
    envLocked: false,
    restartRequired: false,
  })),
  setSshMode: vi.fn(async () => ({
    mode: 'tools',
    saved: null,
    defaults: 'tools',
    source: 'runtime',
    envLocked: false,
    restartRequired: false,
  })),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: apiMock, MODELS_PAGE_LIMIT: 100 }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn(async () => true) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'
import { AgentsPanel } from './AgentsPanel'
import type { AgentInfo, ModelInfo, ModelsPage, ProviderInfo } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// jsdom не реализует scrollIntoView, а панель прокручивает форму после открытия
if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {}
}

const agent = (id: string, mode: AgentInfo['agent_mode']): AgentInfo => ({
  id,
  display_name: id,
  capabilities: [],
  enabled: true,
  icon: null,
  color: null,
  description: null,
  available: true,
  mode: 'simple',
  agent_mode: mode,
  reasoning_level: null,
  max_steps: 0,
  provider: null,
  model: null,
  context_file: null,
  allowed_profiles: [],
  allowed_browser_profiles: [],
  is_builtin: false,
  is_overridden: false,
})

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderPanel(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <AgentsPanel />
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
  const option = allOptions.find((o) => o.textContent?.trim().startsWith(label)) as HTMLElement | undefined
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('AgentsPanel — фильтр на Kit Tabs (ADR-072)', () => {
  beforeEach(() => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [agent('main', ['primary']), agent('sub', ['subagent'])],
      default_agent: null,
    })
  })

  it('рендерит tablist в теле и оставляет «Add» в шапке', async () => {
    const container = await renderPanel()

    const tablist = container.querySelector('[role="tablist"]')
    expect(tablist).not.toBeNull()
    expect(tablist!.getAttribute('aria-label')).toBe('Agents')
    expect(tablist!.closest('[data-testid="settings-header-meta"]')).toBeNull()

    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs).toHaveLength(4)
    expect(Array.from(tabs).map((t) => t.textContent)).toEqual(['All', 'Agents', 'Subagents', 'System'])
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')

    const addButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Add')
    expect(addButton).toBeDefined()
  })

  it('клик по вкладке Subagents фильтрует список', async () => {
    const container = await renderPanel()
    expect(container.textContent).toContain('main')
    expect(container.textContent).toContain('sub')

    const subagentsTab = container.querySelectorAll('[role="tab"]')[2] as HTMLButtonElement
    await act(async () => {
      subagentsTab.click()
    })
    await act(async () => {})

    expect(container.textContent).toContain('sub')
    expect(container.textContent).not.toContain('main')
  })

  it('без сабагентов/системных переключатель не показывается', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [agent('main', ['primary'])],
      default_agent: null,
    })
    const container = await renderPanel()
    expect(container.querySelector('[role="tablist"]')).toBeNull()
  })
})

describe('AgentsPanel — температура агента: Auto (дефолт модели)', () => {
  const AGENT = agent('main', ['primary'])

  beforeEach(() => {
    apiMock.getAllAgents.mockResolvedValue({ agents: [AGENT], default_agent: null })
  })

  /** Открывает форму редактирования агента «main» через кнопку Edit. */
  async function openEditor(container: HTMLElement): Promise<void> {
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement | undefined
    expect(editButton).toBeDefined()
    await act(async () => {
      editButton!.click()
    })
    await act(async () => {})
  }

  const autoCheckbox = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-temperature-auto"]') as HTMLInputElement
  const slider = (container: HTMLElement) =>
    container.querySelector('input[type="range"]') as HTMLInputElement

  it('агент без температуры: включён Auto, слайдер заблокирован, сохраняется null', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    const checkbox = autoCheckbox(container)
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(true)

    const range = slider(container)
    expect(range.disabled).toBe(true)

    const save = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(apiMock.saveAgent).toHaveBeenCalledTimes(1)
    expect(apiMock.saveAgent).toHaveBeenCalledWith(expect.objectContaining({ temperature: null }))
  })

  it('агент с температурой: Auto снят, слайдер отправляет число', async () => {
    apiMock.getAgentDetail.mockResolvedValue({ temperature: 0.9 })
    const container = await renderPanel()
    await openEditor(container)

    const checkbox = autoCheckbox(container)
    expect(checkbox.checked).toBe(false)

    const range = slider(container)
    expect(range.disabled).toBe(false)
    expect(range.value).toBe('0.9')

    // Меняем значение слайдера (React слушает нативный input)
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!
    await act(async () => {
      setter.call(range, '0.5')
      range.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const save = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(apiMock.saveAgent).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.5 }))
  })

  it('выключение Auto подставляет 0.3, включение — снова сбрасывает в null', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    const checkbox = autoCheckbox(container)
    expect(checkbox.checked).toBe(true)

    await act(async () => {
      checkbox.click()
    })
    expect(autoCheckbox(container).checked).toBe(false)
    expect(slider(container).value).toBe('0.3')

    await act(async () => {
      autoCheckbox(container).click()
    })
    expect(autoCheckbox(container).checked).toBe(true)

    const save = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(apiMock.saveAgent).toHaveBeenCalledWith(expect.objectContaining({ temperature: null }))
  })
})

describe('AgentsPanel — агент по умолчанию (ADR-072)', () => {
  const AGENTS = [
    agent('main', ['primary']),
    agent('other', ['primary']),
    agent('sub', ['subagent']),
  ]

  beforeEach(() => {
    apiMock.getAllAgents.mockResolvedValue({ agents: AGENTS, default_agent: null })
    apiMock.getAgents.mockResolvedValue({ agents: AGENTS, default_agent: 'main' })
    apiMock.setDefaultAgent.mockResolvedValue({ defaultAgent: 'other' })
    apiMock.resetDefaultAgent.mockResolvedValue({
      status: 'restored', defaultAgent: 'assistant', isOverridden: false, defaults: 'assistant',
    })
    // Переопределено: текущий 'main', дефолт 'assistant' → Reset активен.
    apiMock.getDefaultAgentInfo.mockResolvedValue({
      defaultAgent: 'main', isOverridden: true, defaults: 'assistant',
    })
  })

  it('рендерит контрол; без изменений Save/Cancel неактивны', async () => {
    const container = await renderPanel()

    expect(container.textContent).toContain('Default agent')
    expect(container.querySelector('[role="combobox"]')).not.toBeNull()

    const save = container.querySelector('[data-testid="default-agent-save"]') as HTMLButtonElement
    const cancel = container.querySelector('[data-testid="default-agent-cancel"]') as HTMLButtonElement
    expect(save).not.toBeNull()
    expect(cancel).not.toBeNull()
    expect(save.disabled).toBe(true)
    expect(cancel.disabled).toBe(true)
  })

  it('выбор агента + Save вызывает setDefaultAgent(id) и обновляет список', async () => {
    const container = await renderPanel()

    const trigger = container.querySelector('[role="combobox"]') as HTMLElement
    await selectOption(trigger, 'other')

    const save = container.querySelector('[data-testid="default-agent-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(false)

    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(apiMock.setDefaultAgent).toHaveBeenCalledWith('other')
    expect(apiMock.getAgents).toHaveBeenCalled()
  })

  it('Reset вызывает resetDefaultAgent(), когда значение переопределено', async () => {
    const container = await renderPanel()

    const reset = container.querySelector('[data-testid="default-agent-reset"]') as HTMLButtonElement
    expect(reset).not.toBeNull()
    expect(reset.disabled).toBe(false)

    await act(async () => {
      reset.click()
    })
    await act(async () => {})

    expect(apiMock.resetDefaultAgent).toHaveBeenCalledTimes(1)
    expect(apiMock.getAgents).toHaveBeenCalled()
  })

  it('ошибка загрузки настройки не ломает панель', async () => {
    apiMock.getDefaultAgentInfo.mockRejectedValueOnce(new Error('boom'))
    const container = await renderPanel()

    // Секция настройки не рендерится, но список агентов на месте.
    expect(container.querySelector('[data-testid="default-agent-save"]')).toBeNull()
    expect(container.textContent).toContain('main')
  })

  it('при дефолтном значении Reset неактивен и серый', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [agent('assistant', ['primary'])],
      default_agent: null,
    })
    apiMock.getDefaultAgentInfo.mockResolvedValue({
      defaultAgent: 'assistant', isOverridden: false, defaults: 'assistant',
    })
    const container = await renderPanel()

    const reset = container.querySelector('[data-testid="default-agent-reset"]') as HTMLButtonElement
    expect(reset).not.toBeNull()
    expect(reset.disabled).toBe(true)
    expect(reset.className).toContain('border-muted-foreground')
  })
})

describe('AgentsPanel — усилие рассуждений (effort, ADR-117)', () => {
  /** Открывает форму редактирования агента через кнопку Edit. */
  async function openEditor(container: HTMLElement): Promise<void> {
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement | undefined
    expect(editButton).toBeDefined()
    await act(async () => {
      editButton!.click()
    })
    await act(async () => {})
  }

  const effortTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-effort"]') as HTMLElement

  const save = async (container: HTMLElement): Promise<Record<string, unknown>> => {
    const button = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      button.click()
    })
    await act(async () => {})
    expect(apiMock.saveAgent).toHaveBeenCalledTimes(1)
    const call = apiMock.saveAgent.mock.calls[0] as unknown as [Record<string, unknown>]
    return call[0]
  }

  it('«Авто» (тир не задан): поле в payload не отправляется', async () => {
    apiMock.getAllAgents.mockResolvedValue({ agents: [agent('main', ['primary'])], default_agent: null })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // «Авто» (пустое значение) — стартовое состояние у агента без сохранённого тира.
    expect(effortTrigger(container)).toBeTruthy()

    const payload = await save(container)
    expect('effort' in payload).toBe(false)
  })

  it('round-trip: сохранённый тир виден в форме, выбранный уходит в payload', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), effort: 'xhigh' }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(effortTrigger(container).textContent).toContain('xhigh')

    // `max` — только явный тир (из уровня размышлений не выводится).
    await selectOption(effortTrigger(container), 'max')

    const payload = await save(container)
    expect(payload.effort).toBe('max')
  })

  it('сброс сохранённого тира в «Авто» передаётся явным null', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), effort: 'high' }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    await selectOption(effortTrigger(container), 'Auto (from reasoning level)')

    const payload = await save(container)
    // `null` = «поле не задано» на сервере (как у temperature); без него
    // прежнее значение осталось бы в записи агента.
    expect(payload.effort).toBeNull()
  })
})

describe('AgentsPanel — профиль исполнения агента (PROP-135 Ф6a)', () => {
  const CATALOG = {
    provider: 'static' as const,
    pooling: 'instance' as const,
    defaultProfile: 'default',
    profiles: ['default', 'devops', 'sandbox'],
    // PROP-135 (браузерный контур): отдельный каталог браузерных профилей.
    browserProfiles: ['browser', 'browser-full'],
    browserDefaultProfile: 'browser',
    details: [],
  }

  async function openEditor(container: HTMLElement): Promise<void> {
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement | undefined
    expect(editButton).toBeDefined()
    await act(async () => {
      editButton!.click()
    })
    await act(async () => {})
  }

  const profileTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-executor-profile"]') as HTMLElement

  const allowedChip = (container: HTMLElement, name: string) =>
    container.querySelector(`[data-testid="agent-allowed-profiles-${name}"]`) as HTMLElement

  const save = async (container: HTMLElement): Promise<Record<string, unknown>> => {
    const button = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      button.click()
    })
    await act(async () => {})
    expect(apiMock.saveAgent).toHaveBeenCalledTimes(1)
    const call = apiMock.saveAgent.mock.calls[0] as unknown as [Record<string, unknown>]
    return call[0]
  }

  beforeEach(() => {
    apiMock.getAllAgents.mockResolvedValue({ agents: [agent('main', ['primary'])], default_agent: null })
    apiMock.getExecutionProfiles.mockResolvedValue(CATALOG)
  })

  it('рендерит select профиля и чекбоксы разрешённых профилей', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(profileTrigger(container)).toBeTruthy()
    expect(allowedChip(container, 'devops')).toBeTruthy()
    expect(apiMock.getExecutionProfiles).toHaveBeenCalled()
  })

  it('потолок не задан (null) — отмечен весь каталог, селект доступен', async () => {
    const noCeilings = { ...agent('main', ['primary']) } as Record<string, unknown>
    delete noCeilings.allowed_profiles
    delete noCeilings.allowed_browser_profiles
    apiMock.getAllAgents.mockResolvedValue({ agents: [noCeilings], default_agent: null })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(allowedChip(container, 'devops').getAttribute('aria-pressed')).toBe('true')
    expect((profileTrigger(container) as HTMLButtonElement).disabled).toBe(false)
  })

  it('выбор профиля и разрешённых уходит в payload (snake_case)', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // Сначала профиль в списке разрешённых — селект заблокирован при пустом
    // списке (ADR-135: пустой список = профилей нет).
    await act(async () => {
      allowedChip(container, 'devops').click()
    })
    await selectOption(profileTrigger(container), 'devops')

    const payload = await save(container)
    expect(payload.executor_profile).toBe('devops')
    expect(payload.allowed_profiles).toEqual(['devops'])
  })

  it('пустой список разрешённых: селект профиля заблокирован + «Нет разрешённых профилей»', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    const trigger = profileTrigger(container) as HTMLButtonElement
    expect(trigger.disabled).toBe(true)
    expect(
      container.querySelector('[data-testid="agent-allowed-profiles-empty"]')!.textContent,
    ).toContain('No allowed profiles')

    // Профиль в списке — селект разблокирован.
    await act(async () => {
      allowedChip(container, 'devops').click()
    })
    expect((profileTrigger(container) as HTMLButtonElement).disabled).toBe(false)
  })

  it('дефолт вне списка разрешённых — сохранение заблокировано (короткая ошибка)', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), allowed_profiles: ['devops'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // Профиль не задан → агент наследует профиль инстанса ('default'),
    // которого нет в списке.
    await act(async () => {
      (container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(apiMock.saveAgent).not.toHaveBeenCalled()
    expect(container.textContent).toContain('default')
    expect(container.textContent).toContain('must be in the allowed list')
  })

  it('выбранный профиль вне списка — сохранение заблокировано', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), executor_profile: 'devops', allowed_profiles: ['devops'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // Список изменили так, что профиль из него выпал.
    await act(async () => {
      allowedChip(container, 'devops').click()
    })
    await act(async () => {
      (container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(apiMock.saveAgent).not.toHaveBeenCalled()
    expect(container.textContent).toContain('must be in the allowed list')
  })

  it('«Сбросить» возвращает значения формы к сохранённым (данные не чистит)', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), executor_profile: 'sandbox', allowed_profiles: ['sandbox'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // Правка формы — значения отличаются от сохранённых.
    await act(async () => {
      allowedChip(container, 'sandbox').click()
    })
    expect(allowedChip(container, 'sandbox').getAttribute('aria-pressed')).toBe('false')

    await act(async () => {
      (container.querySelector('[data-testid="agent-reset"]') as HTMLButtonElement).click()
    })
    expect(allowedChip(container, 'sandbox').getAttribute('aria-pressed')).toBe('true')
  })

  it('round-trip: сохранённые значения видны в форме', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), executor_profile: 'sandbox', allowed_profiles: ['sandbox'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(profileTrigger(container).textContent).toContain('sandbox')
    expect(allowedChip(container, 'sandbox').getAttribute('aria-pressed')).toBe('true')
  })

  it('сброс: «наследовать» → null, пустой список → []', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), executor_profile: 'devops', allowed_profiles: ['devops'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    await selectOption(profileTrigger(container), 'Default (inherit)')
    await act(async () => {
      allowedChip(container, 'devops').click()
    })

    const payload = await save(container)
    expect(payload.executor_profile).toBeNull()
    expect(payload.allowed_profiles).toEqual([])
  })

  // PROP-135 (браузерный контур): вторые поля — профиль браузера и потолок.
  const browserTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-browser-profile"]') as HTMLElement
  const browserChip = (container: HTMLElement, name: string) =>
    container.querySelector(
      `[data-testid="agent-allowed-browser-profiles-${name}"]`,
    ) as HTMLElement

  it('браузерный контур: поля рендерятся из своего каталога', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(browserTrigger(container)).toBeTruthy()
    expect(browserChip(container, 'browser-full')).toBeTruthy()
  })

  it('браузерный контур: выбор уходит в payload отдельными полями', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    // Сначала профиль в списке разрешённых (селект заблокирован при пустом).
    await act(async () => {
      browserChip(container, 'browser-full').click()
    })
    await selectOption(browserTrigger(container), 'browser-full')

    const payload = await save(container)
    expect(payload.browser_profile).toBe('browser-full')
    expect(payload.allowed_browser_profiles).toEqual(['browser-full'])
    // exec-поля не подменяются браузерными значениями.
    expect(payload.executor_profile).toBeNull()
  })

  it('браузерный контур: round-trip и сброс («наследовать» → null)', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{
        ...agent('main', ['primary']),
        browser_profile: 'browser-full',
        allowed_browser_profiles: ['browser-full'],
      }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    const container = await renderPanel()
    await openEditor(container)

    expect(browserTrigger(container).textContent).toContain('browser-full')
    expect(browserChip(container, 'browser-full').getAttribute('aria-pressed')).toBe('true')

    await selectOption(browserTrigger(container), 'Default (inherit)')
    await act(async () => {
      browserChip(container, 'browser-full').click()
    })
    const payload = await save(container)
    expect(payload.browser_profile).toBeNull()
    expect(payload.allowed_browser_profiles).toEqual([])
  })

  it('inline: браузерные поля скрыты', async () => {
    apiMock.getAgentDetail.mockResolvedValue({})
    apiMock.getExecutionProfiles.mockResolvedValue({
      provider: 'inline',
      pooling: 'instance',
      defaultProfile: 'default',
      profiles: [],
      browserProfiles: [],
      browserDefaultProfile: '',
      details: [],
    })
    const container = await renderPanel()
    await openEditor(container)

    expect(browserTrigger(container)).toBeNull()
    expect(browserChip(container, 'browser-full')).toBeNull()
  })

  it('каталог недоступен: поля скрыты, панель работает, значения не затираются', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [{ ...agent('main', ['primary']), executor_profile: 'devops', allowed_profiles: ['devops'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    apiMock.getExecutionProfiles.mockRejectedValueOnce(new Error('boom'))
    const container = await renderPanel()
    // Панель не упала — список агентов на месте.
    expect(container.textContent).toContain('main')

    await openEditor(container)

    expect(profileTrigger(container)).toBeNull()
    expect(allowedChip(container, 'devops')).toBeNull()

    const payload = await save(container)
    // Поля не отправляются вовсе — сервер сохранит прежние значения.
    expect('executor_profile' in payload).toBe(false)
    expect('allowed_profiles' in payload).toBe(false)
  })
})

describe('AgentsPanel — каталог профилей по событию execution.updated', () => {
  /**
   * Баг: «профиль, созданный в разделе "Исполнение", не виден в селекте профиля
   * агента до перезагрузки страницы» — селект читал каталог один раз при
   * монтировании. По событию шины панель перечитывает мету (`loadMeta`), где
   * приходит каталог профилей (PROP-135 Ф6a).
   */
  const CATALOG_V1 = {
    provider: 'static' as const,
    pooling: 'instance' as const,
    defaultProfile: 'default',
    profiles: ['default'],
    browserProfiles: ['browser'],
    browserDefaultProfile: 'browser',
    details: [],
  }
  // Каталог после создания профиля `gpu` в разделе «Исполнение».
  const CATALOG_V2 = {
    ...CATALOG_V1,
    profiles: ['default', 'gpu'],
  }

  async function openEditor(container: HTMLElement): Promise<void> {
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement | undefined
    expect(editButton).toBeDefined()
    await act(async () => {
      editButton!.click()
    })
    await act(async () => {})
  }

  const profileTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-executor-profile"]') as HTMLElement

  /** Подписи опций селекта: попап рендерится в portal, список адресуется через `aria-controls`. */
  function optionsOf(trigger: HTMLElement): string[] {
    const listId = trigger.getAttribute('aria-controls')
    if (!listId) return []
    const list = document.getElementById(listId)
    if (!list) return []
    return [...list.querySelectorAll('[role="option"]')].map((o) => (o.textContent ?? '').trim())
  }

  /** Открывает селект (попап монтируется по клику и остаётся в DOM закрытым). */
  async function openSelect(trigger: HTMLElement): Promise<void> {
    await act(async () => {
      trigger.click()
    })
  }

  beforeEach(() => {
    apiMock.getAllAgents.mockResolvedValue({
      // Селект профиля заблокирован при пустом списке разрешённых (ADR-135),
      // поэтому агент сразу имеет один разрешённый профиль — `default`.
      agents: [{ ...agent('main', ['primary']), allowed_profiles: ['default'] }],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
    apiMock.getExecutionProfiles.mockResolvedValue(CATALOG_V1)
    useExecutionProfilesStore.setState({ revision: 0 })
  })

  it('первый рендер грузит мету один раз (сигнал не дублирует загрузку)', async () => {
    await renderPanel()
    await act(async () => {})

    expect(apiMock.getExecutionProfiles).toHaveBeenCalledTimes(1)
  })

  it('после события каталог перечитывается — новый профиль виден в селекте', async () => {
    const container = await renderPanel()
    await act(async () => {})
    expect(apiMock.getExecutionProfiles).toHaveBeenCalledTimes(1)

    await openEditor(container)
    await openSelect(profileTrigger(container))
    // В списке именно каталог профилей исполнения (пункт «наследовать» — его
    // примета), а не другой селект панели.
    expect(optionsOf(profileTrigger(container))).toContain('Default (inherit)')
    expect(optionsOf(profileTrigger(container))).not.toContain('gpu')
    const agentListCallsBefore = apiMock.getAllAgents.mock.calls.length

    // Профиль создали в разделе «Исполнение» — в клиент пришло событие шины.
    apiMock.getExecutionProfiles.mockResolvedValue(CATALOG_V2)
    await act(async () => {
      useExecutionProfilesStore.getState().applyEvent()
    })
    await act(async () => {})

    expect(apiMock.getExecutionProfiles).toHaveBeenCalledTimes(2)
    expect(optionsOf(profileTrigger(container))).toContain('gpu')
    // Список агентов от этого события не перечитывается: мета и список —
    // разные пути (иначе на каждое событие — лишний `GET /agents`).
    expect(apiMock.getAllAgents.mock.calls.length).toBe(agentListCallsBefore)
  })

  it('открытая форма и её черновик событием не сбрасываются', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [
        { ...agent('main', ['primary']), executor_profile: 'default', allowed_profiles: ['default'] },
      ],
      default_agent: null,
    })
    const container = await renderPanel()
    await act(async () => {})
    await openEditor(container)

    expect(profileTrigger(container).textContent).toContain('default')

    apiMock.getExecutionProfiles.mockResolvedValue(CATALOG_V2)
    await act(async () => {
      useExecutionProfilesStore.getState().applyEvent()
    })
    await act(async () => {})

    // Форма на месте, выбранный профиль сохранён — перерисовался только каталог.
    expect(profileTrigger(container).textContent).toContain('default')
    expect(container.querySelector('[data-testid="agent-execution-section"]')).not.toBeNull()
  })
})

/**
 * Пара «провайдер/модель» (п.10): значение селекта — имя модели
 * (`ModelConfig.name`), а не id каталога `<provider>/<modelId>`; сброс в
 * «По умолчанию» уходит явным `null`; каталог догружается страницами.
 */
describe('AgentsPanel — пара «провайдер/модель» (п10)', () => {
  const PROVIDERS: ProviderInfo[] = [
    { name: 'openai', type: 'openai', icon: '', url: '', model: 'gpt-4o-mini', enabled: true },
    { name: 'anthropic', type: 'anthropic', icon: '', url: '', model: 'claude-sonnet', enabled: true },
  ]

  const modelInfo = (name: string, provider = 'openai', enabled = true): ModelInfo => ({
    id: `${provider}/${name}`,
    name,
    provider,
    enabled,
    isDefault: false,
  })

  const catalogPage = (models: ModelInfo[], offset = 0, nextOffset: number | null = null) => ({
    models,
    total: models.length,
    offset,
    limit: 100,
    next_offset: nextOffset,
  })

  /** Агент с сохранённой парой провайдер/модель. */
  const agentWithPair = (provider: string | null, model: string | null): AgentInfo => ({
    ...agent('main', ['primary']),
    provider,
    model,
  })

  async function openEditor(container: HTMLElement): Promise<void> {
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Edit',
    ) as HTMLButtonElement | undefined
    expect(editButton).toBeDefined()
    await act(async () => {
      editButton!.click()
    })
    await act(async () => {})
  }

  const providerTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-provider"]') as HTMLElement
  const modelTrigger = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-model"]') as HTMLElement

  async function openOptions(trigger: HTMLElement): Promise<string[]> {
    await act(async () => {
      trigger.click()
    })
    return [...document.body.querySelectorAll('[role="option"]')]
      .map((o) => o.textContent?.trim() ?? '')
  }

  async function save(container: HTMLElement): Promise<Record<string, unknown>> {
    const button = container.querySelector('[data-testid="agent-save"]') as HTMLButtonElement
    await act(async () => {
      button.click()
    })
    await act(async () => {})
    expect(apiMock.saveAgent).toHaveBeenCalledTimes(1)
    const call = apiMock.saveAgent.mock.calls[0] as unknown as [Record<string, unknown>]
    return call[0]
  }

  beforeEach(() => {
    apiMock.getProviders.mockResolvedValue({ providers: PROVIDERS, default_provider: 'openai' })
    apiMock.getModelsPage.mockResolvedValue(
      catalogPage([modelInfo('gpt-4o'), modelInfo('gpt-4o-mini'), modelInfo('legacy-model', 'openai', false)]),
    )
    apiMock.getAllAgents.mockResolvedValue({
      agents: [agentWithPair('openai', 'gpt-4o')],
      default_agent: null,
    })
    apiMock.getAgentDetail.mockResolvedValue({})
  })

  it('сохранённая модель видна в селекте; в payload уходит имя, а не id каталога', async () => {
    const container = await renderPanel()
    await openEditor(container)

    expect(modelTrigger(container).textContent).toContain('gpt-4o')

    await selectOption(modelTrigger(container), 'gpt-4o-mini')
    const payload = await save(container)

    expect(payload.provider).toBe('openai')
    expect(payload.model).toBe('gpt-4o-mini')
    // `openai/gpt-4o-mini` (id каталога) — именно то, что ломало провайдера.
    expect(String(payload.model)).not.toContain('/')
  })

  it('отключённая модель не предлагается в опциях', async () => {
    const container = await renderPanel()
    await openEditor(container)

    const opts = await openOptions(modelTrigger(container))
    expect(opts.some((o) => o.startsWith('legacy-model'))).toBe(false)
    expect(opts.some((o) => o.startsWith('gpt-4o-mini'))).toBe(true)
  })

  it('каталог догружается страницами: модель со второй страницы есть в опциях', async () => {
    apiMock.getModelsPage
      .mockResolvedValueOnce(catalogPage([modelInfo('gpt-4o')], 0, 1))
      .mockResolvedValueOnce(catalogPage([modelInfo('second-page-model')], 1, null))

    const container = await renderPanel()
    await openEditor(container)

    expect(apiMock.getModelsPage).toHaveBeenCalledTimes(2)
    expect(apiMock.getModelsPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'openai', offset: 1 }),
    )

    const opts = await openOptions(modelTrigger(container))
    expect(opts.some((o) => o.startsWith('second-page-model'))).toBe(true)
  })

  it('сохранённая модель вне каталога остаётся в опциях и в триггере', async () => {
    apiMock.getAllAgents.mockResolvedValue({
      agents: [agentWithPair('openai', 'gone-model')],
      default_agent: null,
    })
    apiMock.getModelsPage.mockResolvedValue(catalogPage([modelInfo('gpt-4o')]))

    const container = await renderPanel()
    await openEditor(container)

    expect(modelTrigger(container).textContent).toContain('gone-model')
    const opts = await openOptions(modelTrigger(container))
    expect(opts.some((o) => o.startsWith('gone-model'))).toBe(true)
  })

  it('«По умолчанию» у модели отправляет явный null (очистка override)', async () => {
    const container = await renderPanel()
    await openEditor(container)

    await selectOption(modelTrigger(container), 'Default')
    const payload = await save(container)

    expect(payload.model).toBeNull()
    // Провайдер не менялся — остаётся строкой.
    expect(payload.provider).toBe('openai')
  })

  it('смена провайдера сбрасывает модель — в payload уходит null', async () => {
    const container = await renderPanel()
    await openEditor(container)

    await selectOption(providerTrigger(container), 'anthropic')
    const payload = await save(container)

    expect(payload.provider).toBe('anthropic')
    expect(payload.model).toBeNull()
    // Каталог нового провайдера догружается.
    expect(apiMock.getModelsPage).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'anthropic' }),
    )
  })

  it('«По умолчанию» у провайдера сбрасывает и провайдера, и модель', async () => {
    const container = await renderPanel()
    await openEditor(container)

    await selectOption(providerTrigger(container), 'Default')
    const payload = await save(container)

    expect(payload.provider).toBeNull()
    expect(payload.model).toBeNull()
  })

  it('ошибка загрузки детали агента не открывает форму (параметры не затираются)', async () => {
    apiMock.getAgentDetail.mockRejectedValue(new Error('boom'))
    const container = await renderPanel()

    await openEditor(container)

    // Форма не открыта: селектов модели/провайдера нет, ошибка видна.
    expect(modelTrigger(container)).toBeNull()
    expect(container.textContent).toContain('boom')
    expect(apiMock.saveAgent).not.toHaveBeenCalled()
  })
})
