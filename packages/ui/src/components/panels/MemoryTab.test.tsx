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
  getSessionMemory: vi.fn(),
  getAgents: vi.fn(),
  getMemoryProviders: vi.fn(),
  getProviderStats: vi.fn(),
  getMemoryFacts: vi.fn(),
  patchMemoryFact: vi.fn(),
  clearProviderData: vi.fn(),
  updateProject: vi.fn(),
  createMemoryIndex: vi.fn(),
  setMemoryIndexEnabled: vi.fn(),
  rebuildMemoryIndex: vi.fn(),
  // Автоматизация памяти (ADR-101).
  getPipelineTemplates: vi.fn(),
  getProjectPipelines: vi.fn(),
  instantiatePipelineTemplate: vi.fn(),
  publishProjectPipeline: vi.fn(),
  startPipelineRun: vi.fn(),
  listPipelineRuns: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: mocks,
  MEMORY_FACTS_DEFAULT_LIMIT: 50,
}))

vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MemoryTab } from './MemoryTab'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { useMemoryStore } from '@/stores/memoryStore'
import { useAgentsStore } from '@/stores/agentsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Ответ `GET /sessions/:id/memory` по умолчанию (всё в порядке). */
function memoryPayload(overrides: Record<string, unknown> = {}) {
  return {
    provider: { name: 'synth-memory', active: true, readiness: 'ready' },
    scope: { projectId: 'p1' },
    lastContext: {
      facts: { chars: 1200, estTokens: 300, status: 'loaded', factIds: ['fact-1'] },
      recall: { chars: 400, estTokens: 100, status: 'truncated' },
    },
    facts: { active: 12 },
    indexes: { total: 5, project: 3, instance: 2, ready: 4, building: 1, failed: 0, items: [] },
    readiness: 'ready',
    projectMemory: { provider: 'synth-memory' },
    ...overrides,
  }
}

/** Индекс памяти в срезе сессии. */
function memoryIndex(overrides: Record<string, unknown> = {}) {
  return {
    id: 'idx-1',
    name: 'project-docs',
    scope: 'project' as const,
    state: 'ready' as const,
    enabled: true,
    projectId: 'p1',
    ...overrides,
  }
}

/** Встроенный шаблон пайплайна инстанса (`GET /pipeline-templates`). */
function memoryTemplate(id: string) {
  return {
    id,
    name: id,
    format: 'adr-101' as const,
    version: 1,
    installedBy: { pack: 'synth-memory', version: '0.1.0' },
  }
}

const ALL_TEMPLATES = [
  memoryTemplate('plugin:synth-memory:consolidation'),
  memoryTemplate('plugin:synth-memory:consolidate-facts'),
  memoryTemplate('plugin:synth-memory:reindex'),
]

/** Пайплайн проекта (`GET /projects/:id/pipelines`). */
function projectPipeline(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pl-1',
    name: 'Memory pipeline',
    scope: 'project' as const,
    projectId: 'p1',
    draftVersion: 1,
    hasDraft: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  }
}

/** Пайплайн из встроенного шаблона (с провенансом `templateId`). */
function pipelineFromTemplate(templateId: string, overrides: Record<string, unknown> = {}) {
  return projectPipeline({
    installedBy: { pack: 'synth-memory', version: '0.1.0', templateId },
    ...overrides,
  })
}

/** Ответ `GET /memory/providers` по умолчанию (два активных провайдера). */
function providersPayload(overrides: Record<string, unknown> = {}) {
  return {
    providers: [
      {
        name: 'synth-memory',
        title: 'Memory Synth',
        description: 'Facts, recall and indexes',
        capabilities: ['search', 'write'],
        version: '1.0.0',
      },
      {
        name: 'other-memory',
        title: 'Other Memory',
        description: 'Second provider',
        capabilities: ['search'],
        version: '0.5.0',
      },
    ],
    missing: [],
    ...overrides,
  }
}

/** Ответ `GET /memory/providers/:name/stats` по умолчанию. */
function providerStats(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'synth-memory',
    namespace: 'plugin:synth-memory',
    projectId: 'p1',
    facts: {
      total: 3,
      byStatus: { candidate: 0, active: 3, superseded: 0, retracted: 0 },
      byAudience: { agent: 1, shared: 2 },
      byScope: { project: 2, projects: 0, instance: 1 },
    },
    indexes: { total: 1, byState: { building: 0, ready: 1, stale: 0, failed: 0 } },
    ...overrides,
  }
}

/** Факт памяти (ADR-160: аудитория/скоуп/теги). */
function memoryFact(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fact-1',
    version: 1,
    text: 'Deploy to test goes through Fleet',
    kind: 'decision',
    projectId: 'p1',
    userId: 'u1',
    provenance: {
      sourceKind: 'session',
      sourceId: 's1',
      capturedAt: '2026-12-01T00:00:00.000Z',
    },
    confidence: 0.9,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    audience: 'shared',
    scope: 'project',
    tags: ['deploy'],
    ...overrides,
  }
}

/** Доводит отложенные промисы эффектов/обработчиков до завершения. */
async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

/** Параметры вызова `getMemoryFacts` (по умолчанию — последнего). */
function memoryFilterParams(index = -1): Record<string, unknown> {
  const calls = mocks.getMemoryFacts.mock.calls
  const call = index < 0 ? calls[calls.length - 1] : calls[index]
  return (call?.[0] ?? {}) as Record<string, unknown>
}

/** Значение контролируемого input — так, как это делает React. */
function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Выбор опции нативного `<select>` — так, как это делает React. */
async function setNativeSelect(el: HTMLSelectElement | null, value: string): Promise<void> {
  expect(el, 'нативный селект не найден').toBeTruthy()
  const select = el as HTMLSelectElement
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    setter.call(select, value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function renderMemory(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MemoryTab />
      </I18nProvider>,
    )
  })
  // Дождаться резолва промисов из эффектов.
  await act(async () => {})
  await flush(5)
  return container
}

/** Реестр агентов (`GET /agents`) по умолчанию. */
function agentsPayload(overrides: Record<string, unknown> = {}) {
  return {
    agents: [
      { id: 'general', display_name: 'General Assistant' },
      { id: 'devops', display_name: 'DevOps' },
    ],
    default_agent: 'general',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionMemory.mockResolvedValue(memoryPayload())
  mocks.getAgents.mockResolvedValue(agentsPayload())
  mocks.getMemoryProviders.mockResolvedValue(providersPayload())
  mocks.getProviderStats.mockResolvedValue(providerStats())
  mocks.getMemoryFacts.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
  mocks.patchMemoryFact.mockResolvedValue(memoryFact())
  mocks.clearProviderData.mockResolvedValue({
    provider: 'synth-memory',
    projectId: 'p1',
    deletedFacts: 2,
    deletedIndexes: 1,
  })
  mocks.updateProject.mockResolvedValue({})
  mocks.createMemoryIndex.mockResolvedValue({ index: memoryIndex() })
  mocks.setMemoryIndexEnabled.mockResolvedValue({ index: memoryIndex() })
  mocks.rebuildMemoryIndex.mockResolvedValue({ index: memoryIndex({ state: 'building' }) })
  mocks.getPipelineTemplates.mockResolvedValue([])
  mocks.getProjectPipelines.mockResolvedValue([])
  mocks.instantiatePipelineTemplate.mockResolvedValue(projectPipeline())
  mocks.publishProjectPipeline.mockResolvedValue({ pipeline: projectPipeline(), published: null })
  mocks.startPipelineRun.mockResolvedValue({})
  mocks.listPipelineRuns.mockResolvedValue([])
  mocks.confirm.mockResolvedValue(true)

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
    settingsPage: 'appearance',
    isSettingsDialogOpen: false,
    settingsShowAdvanced: false,
    scheduleDraft: null,
    rightPanelTab: 'context',
  })
  useAuthStore.setState({ user: { id: 'u1', username: 'admin', roles: ['ADMIN'] } as never })
  // Сигнал `memory.updated` — счётчик на модуль: между тестами обнуляем,
  // иначе эффект перечитывания сработает на монтировании.
  useMemoryStore.setState({ revision: 0 })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('MemoryTab — статус (ADR-107)', () => {
  it('рендерит статус (готовность, провайдер, проект)', async () => {
    const container = await renderMemory()
    const text = container.textContent ?? ''

    expect(mocks.getSessionMemory).toHaveBeenCalledWith('s1')

    // Статус: бейдж готовности, провайдер, проект.
    expect(container.querySelector('[data-testid="memory-readiness-badge"]')?.textContent).toBe('Ready')
    expect(container.querySelector('[data-testid="memory-provider-badge"]')?.textContent).toBe('Active')
    expect(text).toContain('p1')
  })

  it('статистики скоупа в «Индексах» нет (перенесена в «Статистику памяти»)', async () => {
    const container = await renderMemory()
    const section = container.querySelector('[data-testid="memory-indexes-section"]')
    expect(section).not.toBeNull()
    const text = section?.textContent ?? ''

    expect(text).not.toContain('Active facts')
    expect(text).not.toContain('Indexes total')
    expect(text).not.toContain('Project indexes')
    expect(text).not.toContain('Instance indexes')
    // На вкладке «Память» сводки «Активных фактов» нет.
    expect(container.textContent ?? '').not.toContain('Active facts')
  })
})

describe('MemoryTab — подсказки и ошибки', () => {
  it('indexes.failed > 0 → подсказка «пересоберите индексы»', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: { total: 5, project: 3, instance: 2, ready: 3, building: 1, failed: 1 },
      }),
    )

    const container = await renderMemory()

    expect(
      container.querySelector('[data-testid="memory-hint-failed-indexes"]')?.textContent,
    ).toBe('Some indexes failed — rebuild them')
  })

  it('ошибка API → баннер и кнопка «Повторить» перезапрашивают данные', async () => {
    mocks.getSessionMemory.mockRejectedValueOnce(new Error('boom'))

    const container = await renderMemory()

    const banner = container.querySelector('[data-testid="memory-error"]')
    expect(banner).not.toBeNull()
    expect(banner?.getAttribute('role')).toBe('alert')
    expect(banner?.textContent).toContain('boom')

    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    const retry = container.querySelector('[data-testid="memory-retry"]') as HTMLButtonElement
    expect(retry).not.toBeNull()
    await act(async () => {
      retry.click()
    })
    await act(async () => {})

    expect(mocks.getSessionMemory.mock.calls.length).toBe(2)
    expect(container.querySelector('[data-testid="memory-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-readiness-badge"]')).not.toBeNull()
  })

  it('таймаут сети → баннер «Сервер не ответил вовремя», без сырого текста AbortError', async () => {
    mocks.getSessionMemory.mockRejectedValue(
      Object.assign(new Error('signal is aborted without reason'), { name: 'AbortError' }),
    )

    const container = await renderMemory()

    const banner = container.querySelector('[data-testid="memory-error"]')
    expect(banner).not.toBeNull()
    const text = banner?.textContent ?? ''
    expect(text).toContain(enDict['rightPanel.memory.timeout'])
    expect(text).not.toContain('signal is aborted')
    expect(container.querySelector('[data-testid="memory-retry"]')).not.toBeNull()
  })
})

describe('MemoryTab — управление памятью проекта (ADR-160)', () => {
  it('проект без провайдера: селектор + «Включить» шлёт updateProject({memory.provider}) после подтверждения', async () => {
    const disabledPayload = memoryPayload({
      provider: { name: null, active: false, readiness: 'unavailable' },
      projectMemory: { provider: null },
      readiness: 'unavailable',
    })
    mocks.getSessionMemory
      .mockResolvedValueOnce(disabledPayload)
      .mockResolvedValue(memoryPayload())
    mocks.updateProject.mockResolvedValue({})

    const container = await renderMemory()

    const section = container.querySelector('[data-testid="memory-project-disabled"]')
    expect(section).not.toBeNull()
    expect(section?.textContent).toContain('Memory is disabled in the project')

    const select = container.querySelector(
      '[data-testid="memory-provider-select"]',
    ) as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.value).toBe('synth-memory')

    const enable = container.querySelector(
      '[data-testid="memory-provider-enable"]',
    ) as HTMLButtonElement
    expect(enable).not.toBeNull()
    expect(enable.disabled).toBe(false)
    const factsCallsBefore = mocks.getMemoryFacts.mock.calls.length

    await act(async () => {
      enable.click()
    })
    await act(async () => {})
    await flush(5)

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    const options = mocks.confirm.mock.calls[0]?.[0] as { message?: string } | undefined
    expect(options?.message).toContain('Data is not deleted')
    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      memory: { provider: 'synth-memory' },
    })
    expect(mocks.getSessionMemory.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(mocks.getMemoryFacts.mock.calls.length).toBeGreaterThan(factsCallsBefore)
  })

  it('missing-провайдер: предупреждение «не установлен» + выбор другого', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: 'legacy-memory', active: false, missing: true, readiness: 'unavailable' },
        projectMemory: { provider: 'legacy-memory' },
        readiness: 'unavailable',
      }),
    )

    const container = await renderMemory()

    const warning = container.querySelector('[data-testid="memory-provider-missing"]')
    expect(warning).not.toBeNull()
    expect(warning?.textContent).toContain('legacy-memory')
    // Селектор содержит и отсутствующего (с пометкой), и активного — можно выбрать другого.
    const select = container.querySelector(
      '[data-testid="memory-provider-select"]',
    ) as HTMLSelectElement
    expect(select.value).toBe('legacy-memory')
    expect(select.querySelector('option[value="synth-memory"]')).not.toBeNull()
    expect(select.querySelector('option[value="legacy-memory"]')?.textContent).toContain(
      'not installed',
    )
  })

  it('ошибка 403 при включении → inline-сообщение, данные не перечитываются', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: null, active: false, readiness: 'unavailable' },
        projectMemory: { provider: null },
        readiness: 'unavailable',
      }),
    )
    mocks.updateProject.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }))

    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-provider-enable"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    const errorBox = container.querySelector('[data-testid="memory-provider-error"]')
    expect(errorBox).not.toBeNull()
    expect(errorBox?.getAttribute('role')).toBe('alert')
    expect(errorBox?.textContent).toBe('Not enough rights to change memory')
    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(1)
  })

  it('сессия без проекта: память доступна (instance-дефолт), проектных действий нет', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({ scope: {}, projectMemory: null }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-no-project-notice"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-disconnect-project"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-clear-project"]')).toBeNull()
    // Управления провайдером проекта нет: ни селектора, ни кнопок; тумблера области тоже нет.
    expect(container.querySelector('[data-testid="memory-provider-select"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-enable"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-disable"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-change"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-show-instance"]')).toBeNull()
    // Факты запрашиваются в instance-скоупе и без projectId.
    expect(mocks.getMemoryFacts).toHaveBeenCalled()
    const params = mocks.getMemoryFacts.mock.calls[0]?.[0] as Record<string, unknown>
    expect(params.scope).toBe('instance')
    expect(params.projectId).toBeUndefined()
    // Подсказка «проект не выбран» под шапкой «Индексов» (форма закрыта).
    expect(container.textContent ?? '').toContain(
      enDict['rightPanel.memory.control.noProjectHint'],
    )
  })
})

describe('MemoryTab — управление провайдером в «Статусе» (ADR-160)', () => {
  it('память включена: «Выключить» активна, «Включить»/«Сменить» — нет; смена на другого провайдера', async () => {
    const container = await renderMemory()

    const select = container.querySelector(
      '[data-testid="memory-provider-select"]',
    ) as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.value).toBe('synth-memory')
    expect(
      (container.querySelector('[data-testid="memory-provider-enable"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="memory-provider-disable"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false)
    expect(
      (container.querySelector('[data-testid="memory-provider-change"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    await setNativeSelect(select, 'other-memory')

    const change = container.querySelector(
      '[data-testid="memory-provider-change"]',
    ) as HTMLButtonElement
    expect(change.disabled).toBe(false)

    await act(async () => {
      change.click()
    })
    await act(async () => {})
    await flush(5)

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    const options = mocks.confirm.mock.calls[0]?.[0] as { message?: string } | undefined
    expect(options?.message).toContain('Data is not deleted')
    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      memory: { provider: 'other-memory' },
    })
    // Смена провайдера не удаляет данные: очистка/удаление не вызываются.
    expect(mocks.clearProviderData).not.toHaveBeenCalled()
    expect(mocks.patchMemoryFact).not.toHaveBeenCalled()
  })

  it('«Выключить» — подтверждение и сброс на дефолт инстанса (provider: null)', async () => {
    const container = await renderMemory()

    await act(async () => {
      ;(
        container.querySelector('[data-testid="memory-provider-disable"]') as HTMLButtonElement
      ).click()
    })
    await act(async () => {})
    await flush(5)

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    const options = mocks.confirm.mock.calls[0]?.[0] as { message?: string } | undefined
    expect(options?.message).toContain('Data is not deleted')
    expect(mocks.updateProject).toHaveBeenCalledWith('p1', { memory: { provider: null } })
    expect(mocks.clearProviderData).not.toHaveBeenCalled()
    expect(mocks.getSessionMemory.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('отмена подтверждения — updateProject не вызывается', async () => {
    mocks.confirm.mockResolvedValue(false)
    const container = await renderMemory()

    await act(async () => {
      ;(
        container.querySelector('[data-testid="memory-provider-disable"]') as HTMLButtonElement
      ).click()
    })
    await act(async () => {})
    await flush(3)

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.updateProject).not.toHaveBeenCalled()
    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(1)
  })
})

describe('MemoryTab — создание индексов', () => {
  it('ADMIN: форма project+files шлёт корректный createMemoryIndex и перечитывает данные', async () => {
    const container = await renderMemory()

    const createButton = container.querySelector(
      '[data-testid="memory-create-index"]',
    ) as HTMLButtonElement
    expect(createButton).not.toBeNull()
    // Кнопка иконочная «+»: title/aria-label = createIndex, в шапке секции.
    expect(createButton.getAttribute('title')).toBe(
      enDict['rightPanel.memory.control.createIndex'],
    )
    expect(createButton.getAttribute('aria-label')).toBe(
      enDict['rightPanel.memory.control.createIndex'],
    )
    const headerTitle = container.querySelector('[data-testid="memory-indexes-section-title"]')
    expect(headerTitle?.parentElement?.parentElement?.contains(createButton)).toBe(true)
    await act(async () => {
      createButton.click()
    })

    const form = container.querySelector('[data-testid="memory-create-index-form"]')
    expect(form).not.toBeNull()
    // Форма — сразу под шапкой секции, до списка/пустого состояния.
    const sectionChildren = Array.from(
      container.querySelector('[data-testid="memory-indexes-section"]')!.children,
    )
    const formIdx = sectionChildren.findIndex(
      (el) => el.getAttribute('data-testid') === 'memory-create-index-form',
    )
    const emptyIdx = sectionChildren.findIndex(
      (el) => el.getAttribute('data-testid') === 'memory-index-empty',
    )
    expect(formIdx).toBeGreaterThanOrEqual(0)
    expect(emptyIdx).toBeGreaterThan(formIdx)
    const name = container.querySelector('[data-testid="memory-create-name"]') as HTMLInputElement
    // Осмысленное имя по умолчанию для индекса проекта.
    expect(name.value).toBe('project-memory')

    await act(async () => {
      setInputValue(name, 'docs-index')
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-create-submit"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(mocks.createMemoryIndex).toHaveBeenCalledWith({
      name: 'docs-index',
      source: { kind: 'files' },
      projectId: 'p1',
    })
    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-testid="memory-create-index-form"]')).toBeNull()
  })

  it('ADMIN: «+» в шапке — переключатель формы (повторный клик закрывает)', async () => {
    const container = await renderMemory()

    const createButton = container.querySelector(
      '[data-testid="memory-create-index"]',
    ) as HTMLButtonElement
    await act(async () => {
      createButton.click()
    })
    expect(container.querySelector('[data-testid="memory-create-index-form"]')).not.toBeNull()

    await act(async () => {
      createButton.click()
    })
    expect(container.querySelector('[data-testid="memory-create-index-form"]')).toBeNull()
  })

  it('ADMIN: форма instance+facts шлёт scope без projectId и показывает предупреждение для files', async () => {
    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-create-index"]') as HTMLButtonElement).click()
    })

    // instance + files — предупреждение о раскрытии workspace проекта.
    await setNativeSelect(
      container.querySelector('[data-testid="memory-create-scope"]') as HTMLSelectElement,
      'instance',
    )
    expect(
      container.querySelector('[data-testid="memory-create-instance-warning"]')?.textContent,
    ).toContain('visible to all users of the instance')

    await setNativeSelect(
      container.querySelector('[data-testid="memory-create-source"]') as HTMLSelectElement,
      'facts',
    )
    expect(container.querySelector('[data-testid="memory-create-instance-warning"]')).toBeNull()

    const name = container.querySelector('[data-testid="memory-create-name"]') as HTMLInputElement
    await act(async () => {
      setInputValue(name, 'facts-index')
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-create-submit"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(mocks.createMemoryIndex).toHaveBeenCalledWith({
      name: 'facts-index',
      source: { kind: 'facts' },
      scope: 'instance',
    })
  })

  it('не-ADMIN: кнопок создания/пересборки и переключателей индексов нет', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'user', roles: ['USER'] } as never })
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 1,
          instance: 0,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex()],
        },
      }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-create-index"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-index-rebuild-idx-1"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="memory-index-idx-1"] [role="switch"]'),
    ).toBeNull()
    // Действие «Отключить» во вкладке нет: оно только в админ-настройках «Память».
    expect(container.querySelector('[data-testid="memory-disconnect-project"]')).toBeNull()
  })
})

describe('MemoryTab — список индексов', () => {
  it('переключатель проектного индекса шлёт setMemoryIndexEnabled(id,false) и перечитывает данные', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 1,
          instance: 0,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex()],
        },
      }),
    )

    const container = await renderMemory()

    const toggle = container.querySelector(
      '[data-testid="memory-index-idx-1"] [role="switch"]',
    ) as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    expect(mocks.setMemoryIndexEnabled).toHaveBeenCalledWith('idx-1', false)
    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(2)
  })

  it('409 MEMORY_INDEX_NOT_TOGGLEABLE → понятное inline-сообщение', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 1,
          instance: 0,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex()],
        },
      }),
    )
    mocks.setMemoryIndexEnabled.mockRejectedValue(
      Object.assign(new Error('not toggleable'), {
        status: 409,
        code: 'MEMORY_INDEX_NOT_TOGGLEABLE',
      }),
    )

    const container = await renderMemory()

    await act(async () => {
      ;(
        container.querySelector(
          '[data-testid="memory-index-idx-1"] [role="switch"]',
        ) as HTMLButtonElement
      ).click()
    })
    await act(async () => {})

    const errorBox = container.querySelector('[data-testid="memory-index-error"]')
    expect(errorBox).not.toBeNull()
    expect(errorBox?.getAttribute('role')).toBe('alert')
    expect(errorBox?.textContent).toBe('This index cannot be disabled')
  })

  it('instance-индекс: бейдж «не отключается», переключателя нет', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 0,
          instance: 1,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex({ id: 'idx-inst', name: 'shared', scope: 'instance' })],
        },
      }),
    )

    const container = await renderMemory()

    const locked = container.querySelector('[data-testid="memory-index-locked-idx-inst"]')
    expect(locked?.textContent).toContain('Shared · cannot be disabled')
    expect(
      container.querySelector('[data-testid="memory-index-idx-inst"] [role="switch"]'),
    ).toBeNull()
  })

  it('выключенный индекс помечен и переключатель снят', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 1,
          instance: 0,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex({ enabled: false })],
        },
      }),
    )

    const container = await renderMemory()

    const row = container.querySelector('[data-testid="memory-index-idx-1"]') as HTMLElement
    expect(row.getAttribute('data-enabled')).toBe('false')
    expect(
      container.querySelector('[data-testid="memory-index-status-idx-1"]')?.textContent,
    ).toContain('not used in recall')
    expect(
      container
        .querySelector('[data-testid="memory-index-idx-1"] [role="switch"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
  })

  it('ADMIN: «Пересобрать» у индекса вызывает rebuildMemoryIndex и перечитывает данные', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        indexes: {
          total: 1,
          project: 1,
          instance: 0,
          ready: 1,
          building: 0,
          failed: 0,
          items: [memoryIndex()],
        },
      }),
    )

    const container = await renderMemory()

    const rebuild = container.querySelector(
      '[data-testid="memory-index-rebuild-idx-1"]',
    ) as HTMLButtonElement
    expect(rebuild).not.toBeNull()
    await act(async () => {
      rebuild.click()
    })
    await act(async () => {})

    expect(mocks.rebuildMemoryIndex).toHaveBeenCalledWith('idx-1')
    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(2)
  })
})

describe('MemoryTab — без нижней кнопки настроек', () => {
  it('футера и кнопки «Настройки памяти» нет (ADMIN)', async () => {
    const container = await renderMemory()

    expect(container.querySelector('[data-testid="panel-tab-footer"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-open-settings"]')).toBeNull()
  })
})

describe('MemoryTab — автоматизация памяти (ADR-101)', () => {
  it('ADMIN + проект: три действия; у извлечения нет расписания', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-automation-list"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-automation-row-extract"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-automation-row-dedupe"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-automation-row-reindex"]')).not.toBeNull()

    expect(
      container.querySelector('[data-testid="memory-automation-schedule-extract"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="memory-automation-schedule-dedupe"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="memory-automation-schedule-reindex"]'),
    ).not.toBeNull()
  })

  it('не-ADMIN: секции автоматизации нет', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'user', roles: ['USER'] } as never })
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-automation-list"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-automation-row-extract"]')).toBeNull()
    expect(mocks.getPipelineTemplates).not.toHaveBeenCalled()
  })

  it('«Подготовить пайплайн»: instantiate с ensure + publish, затем reload', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.instantiatePipelineTemplate.mockResolvedValue(
      projectPipeline({ id: 'pl-new', name: 'Merged facts' }),
    )

    const container = await renderMemory()
    const prepare = container.querySelector(
      '[data-testid="memory-automation-prepare-dedupe"]',
    ) as HTMLButtonElement
    expect(prepare).not.toBeNull()

    await act(async () => {
      prepare.click()
    })
    await flush()

    expect(mocks.instantiatePipelineTemplate).toHaveBeenCalledWith(
      'plugin:synth-memory:consolidate-facts',
      { projectId: 'p1', ensure: true },
    )
    expect(mocks.publishProjectPipeline).toHaveBeenCalledWith('p1', 'pl-new')
    // Секция перечитывает шаблоны/пайплайны после подготовки.
    expect(mocks.getPipelineTemplates.mock.calls.length).toBeGreaterThan(1)
  })

  it('«Запустить сейчас» для извлечения: payload {sessionId}', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.getProjectPipelines.mockResolvedValue([
      pipelineFromTemplate('plugin:synth-memory:consolidation', {
        id: 'pl-cons',
        publishedVersion: 1,
      }),
    ])

    const container = await renderMemory()
    const run = container.querySelector(
      '[data-testid="memory-automation-run-extract"]',
    ) as HTMLButtonElement
    expect(run.disabled).toBe(false)

    await act(async () => {
      run.click()
    })
    await flush()

    expect(mocks.startPipelineRun).toHaveBeenCalledWith('p1', 'pl-cons', {
      trigger: { kind: 'manual', payload: { sessionId: 's1' } },
    })
    expect(mocks.listPipelineRuns).toHaveBeenCalledWith('p1', 'pl-cons', { limit: 1 })
  })

  it('«Запустить сейчас» для слияния дублей: без payload', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.getProjectPipelines.mockResolvedValue([
      pipelineFromTemplate('plugin:synth-memory:consolidate-facts', {
        id: 'pl-dedupe',
        publishedVersion: 2,
      }),
    ])

    const container = await renderMemory()
    const run = container.querySelector(
      '[data-testid="memory-automation-run-dedupe"]',
    ) as HTMLButtonElement

    await act(async () => {
      run.click()
    })
    await flush()

    expect(mocks.startPipelineRun).toHaveBeenCalledWith('p1', 'pl-dedupe', {
      trigger: { kind: 'manual' },
    })
  })

  it('«Расписание»: deep-link — setScheduleDraft и вкладка scheduler', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.getProjectPipelines.mockResolvedValue([
      pipelineFromTemplate('plugin:synth-memory:consolidate-facts', {
        id: 'pl-dedupe',
        publishedVersion: 2,
      }),
    ])

    const container = await renderMemory()
    const schedule = container.querySelector(
      '[data-testid="memory-automation-schedule-dedupe"]',
    ) as HTMLButtonElement
    expect(schedule.disabled).toBe(false)

    await act(async () => {
      schedule.click()
    })
    await flush()

    expect(useUIStore.getState().scheduleDraft).toEqual({
      name: 'Memory: merge duplicate facts',
      projectId: 'p1',
      pipelineId: 'pl-dedupe',
      cron: '0 3 * * *',
    })
    expect(useUIStore.getState().rightPanelTab).toBe('automation')
    expect(mocks.startPipelineRun).not.toHaveBeenCalled()
  })

  it('шаблон отсутствует → «шаблон не найден», подготовка disabled', async () => {
    mocks.getPipelineTemplates.mockResolvedValue([])

    const container = await renderMemory()

    const row = container.querySelector('[data-testid="memory-automation-row-extract"]')!
    expect(row.textContent).toContain('template not found')
    expect(
      (container.querySelector('[data-testid="memory-automation-prepare-extract"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (container.querySelector('[data-testid="memory-automation-run-extract"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true)
  })

  it('последний прогон отображается бейджем статуса и временем', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.getProjectPipelines.mockResolvedValue([
      pipelineFromTemplate('plugin:synth-memory:consolidation', {
        id: 'pl-cons',
        publishedVersion: 1,
      }),
    ])
    mocks.listPipelineRuns.mockResolvedValue([
      {
        id: 'run-1',
        pipelineId: 'pl-cons',
        version: 1,
        status: 'done',
        createdAt: '2026-10-01T10:00:00.000Z',
      },
    ])

    const container = await renderMemory()
    const lastRun = container.querySelector('[data-testid="memory-automation-lastrun-extract"]')!

    expect(lastRun.textContent).toContain('completed')
    expect(lastRun.textContent).toContain('2026')
  })

  it('ошибка подготовки — inline alert внутри строки', async () => {
    mocks.getPipelineTemplates.mockResolvedValue(ALL_TEMPLATES)
    mocks.instantiatePipelineTemplate.mockRejectedValue(new Error('boom'))

    const container = await renderMemory()
    const prepare = container.querySelector(
      '[data-testid="memory-automation-prepare-dedupe"]',
    ) as HTMLButtonElement

    await act(async () => {
      prepare.click()
    })
    await flush()

    const errorBox = container.querySelector(
      '[data-testid="memory-automation-action-error-dedupe"]',
    )
    expect(errorBox).not.toBeNull()
    expect(errorBox?.getAttribute('role')).toBe('alert')
    expect(errorBox?.textContent).toContain('Failed to prepare pipeline')
    expect(errorBox?.textContent).toContain('boom')
  })

  it('ошибка загрузки — inline alert с «Повторить»', async () => {
    mocks.getPipelineTemplates.mockRejectedValueOnce(new Error('templates down'))

    const container = await renderMemory()

    const banner = container.querySelector('[data-testid="memory-automation-error"]')
    expect(banner).not.toBeNull()
    expect(banner?.getAttribute('role')).toBe('alert')
    expect(banner?.textContent).toContain('templates down')

    mocks.getPipelineTemplates.mockResolvedValue([])
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-automation-retry"]') as HTMLButtonElement).click()
    })
    await flush()

    expect(container.querySelector('[data-testid="memory-automation-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-automation-list"]')).not.toBeNull()
  })
})

describe('MemoryTab — гибрид (remote-сессия)', () => {
  it('remote-сессия: успешный ответ без баннера, шаблоны — с project_id', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({ scope: { projectId: 'remote:p1' } }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-error"]')).toBeNull()
    expect(mocks.getSessionMemory).toHaveBeenCalledWith('s1')
    expect(mocks.getPipelineTemplates).toHaveBeenCalledWith('remote:p1')
    expect(mocks.getProjectPipelines).toHaveBeenCalledWith('remote:p1')
    // Удалённая сессия: управления провайдером проекта нет (только строка статуса).
    expect(container.querySelector('[data-testid="memory-remote-notice"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-select"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-enable"]')).toBeNull()
  })
})

describe('MemoryTab — три состояния (ADR-160 §UI)', () => {
  it('на инстансе нет активных провайдеров → «память недоступна» + переход в «Плагины»', async () => {
    mocks.getMemoryProviders.mockResolvedValue({ providers: [], missing: [] })

    const container = await renderMemory()

    const empty = container.querySelector('[data-testid="memory-no-providers"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toContain('Memory unavailable')
    // Секций подключённого провайдера нет.
    expect(container.querySelector('[data-testid="memory-facts-section"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-select"]')).toBeNull()

    const open = container.querySelector(
      '[data-testid="memory-open-plugins-settings"]',
    ) as HTMLButtonElement
    expect(open).not.toBeNull()
    await act(async () => {
      open.click()
    })
    expect(useUIStore.getState().settingsPage).toBe('plugins')
    expect(useUIStore.getState().isSettingsDialogOpen).toBe(true)
  })

  it('провайдеры есть, в проекте не подключены → уведомление + селектор + «Включить»', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: null, active: false, readiness: 'unavailable' },
        projectMemory: { provider: null },
        readiness: 'unavailable',
      }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-project-disabled"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-select"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-enable"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-facts-section"]')).toBeNull()
  })

  it('подключён → секции провайдера: статус, факты, индексы (без секций-переездов в «Статистику»)', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [memoryFact()],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-readiness-badge"]')?.textContent).toBe('Ready')
    expect(container.querySelector('[data-testid="memory-provider-badge"]')?.textContent).toBe('Active')
    expect(container.querySelector('[data-testid="memory-facts-list"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-index-list"]')).toBeNull() // items пустые в payload
    expect(container.querySelector('[data-testid="memory-index-empty"]')).not.toBeNull()
    // Секции «последний ход» и «статистика провайдера» переезжают в «Статистику».
    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-block-facts"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-block-recall"]')).toBeNull()
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })
})

describe('MemoryTab — действия провайдера только в админ-настройках (ADR-160)', () => {
  it('подключённый провайдер: «Отключить»/«Очистить» во вкладке не рендерятся', async () => {
    const container = await renderMemory()

    // Само состояние провайдера и секции вкладки на месте.
    expect(container.querySelector('[data-testid="memory-readiness-badge"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-facts-section"]')).not.toBeNull()

    // Действий провайдера во вкладке нет: они живут в «Настройки → Память».
    expect(container.querySelector('[data-testid="memory-provider-actions"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-disconnect-project"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-clear-project"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-clear-instance"]')).toBeNull()
    expect(mocks.updateProject).not.toHaveBeenCalled()
    expect(mocks.clearProviderData).not.toHaveBeenCalled()
  })

  it('проект без провайдера: селектор и «Включить» остаются во вкладке', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: null, active: false, readiness: 'unavailable' },
        projectMemory: { provider: null },
        readiness: 'unavailable',
      }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-provider-select"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-enable"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-provider-actions"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-clear-instance"]')).toBeNull()
  })
})

describe('MemoryTab — факты: скоупы, теги и фильтры (ADR-160)', () => {
  it('список фактов показывает аудиторию, область, агента и теги', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [
        memoryFact({
          id: 'f-agent',
          audience: 'agent',
          scope: 'instance',
          agentRole: 'devops',
          tags: ['deploy', 'fleet'],
        }),
      ],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()

    const row = container.querySelector('[data-testid="memory-fact-f-agent"]')!
    expect(row.textContent).toContain('Deploy to test goes through Fleet')
    expect(row.textContent).toContain('active')
    expect(
      container.querySelector('[data-testid="memory-fact-status-f-agent"]')?.textContent,
    ).toBe('active')
    expect(
      container.querySelector('[data-testid="memory-fact-audience-f-agent"]')?.textContent,
    ).toContain('agent')
    expect(
      container.querySelector('[data-testid="memory-fact-scope-f-agent"]')?.textContent,
    ).toContain('instance')
    expect(container.querySelector('[data-testid="memory-fact-agent-f-agent"]')?.textContent).toContain(
      'devops',
    )
    expect(
      container.querySelector('[data-testid="memory-fact-tags-f-agent"]')?.textContent,
    ).toContain('#deploy #fleet')
  })

  it('фильтры: дефолт — проектные факты «В промпте» активные (ids из lastContext)', async () => {
    await renderMemory()

    expect(memoryFilterParams()).toEqual({
      provider: 'synth-memory',
      projectId: 'p1',
      scope: ['project', 'projects'],
      status: 'active',
      ids: ['fact-1'],
      limit: 50,
      offset: 0,
    })
    // Чип «В промпте» нажат по умолчанию.
    expect(
      document.querySelector('[data-testid="memory-filter-in-prompt"]')?.getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      document.querySelector('[data-testid="memory-status-active"]')?.getAttribute('aria-pressed'),
    ).toBe('true')
  })

  it('тумблер «Show instance» расширяет scope до instance и снимается обратно', async () => {
    const container = await renderMemory()

    expect(memoryFilterParams().scope).toEqual(['project', 'projects'])
    const toggle = container.querySelector(
      '[data-testid="memory-show-instance"]',
    ) as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      toggle.click()
    })
    await act(async () => {})

    let params = memoryFilterParams()
    expect(params.scope).toEqual(['project', 'projects', 'instance'])
    expect(params.projectId).toBe('p1')
    expect(
      container.querySelector('[data-testid="memory-show-instance"]')?.getAttribute('aria-checked'),
    ).toBe('true')

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-show-instance"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    params = memoryFilterParams()
    expect(params.scope).toEqual(['project', 'projects'])
    expect(
      container.querySelector('[data-testid="memory-show-instance"]')?.getAttribute('aria-checked'),
    ).toBe('false')
  })

  it('снятие «В промпте» убирает ids из запроса', async () => {
    const container = await renderMemory()

    expect(memoryFilterParams().ids).toEqual(['fact-1'])

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-filter-in-prompt"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    const params = memoryFilterParams()
    expect(params.ids).toBeUndefined()
    expect(
      container.querySelector('[data-testid="memory-filter-in-prompt"]')?.getAttribute('aria-pressed'),
    ).toBe('false')
  })

  it('статус-чип «Заменённые» → status: superseded, повторный клик сбрасывает в all', async () => {
    const container = await renderMemory()

    await act(async () => {
      ;(
        container.querySelector('[data-testid="memory-status-superseded"]') as HTMLButtonElement
      ).click()
    })
    await act(async () => {})
    expect(memoryFilterParams().status).toBe('superseded')

    await act(async () => {
      ;(
        container.querySelector('[data-testid="memory-status-superseded"]') as HTMLButtonElement
      ).click()
    })
    await act(async () => {})
    expect(memoryFilterParams().status).toBe('all')
  })

  it('чип аудитории «Агент» → audience: agent', async () => {
    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-audience-agent"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    expect(memoryFilterParams().audience).toBe('agent')
  })

  it('фильтры tags/agentRole уходят в getMemoryFacts; сброс возвращает дефолты', async () => {
    const container = await renderMemory()

    const tagsInput = container.querySelector(
      '[data-testid="memory-facts-filter-tags"]',
    ) as HTMLInputElement
    await act(async () => {
      setInputValue(tagsInput, 'deploy, fleet')
    })
    await act(async () => {})
    expect(memoryFilterParams().tags).toEqual(['deploy', 'fleet'])

    const agentSelect = container.querySelector(
      '[data-testid="memory-facts-filter-agent-role"]',
    ) as HTMLSelectElement
    expect(agentSelect.tagName).toBe('SELECT')
    expect(agentSelect.value).toBe('')
    // Селектор агентов: первая опция «Все агенты», далее — агенты реестра.
    expect(agentSelect.querySelector('option[value=""]')?.textContent).toBe('All agents')
    expect(agentSelect.querySelector('option[value="devops"]')?.textContent).toBe('DevOps')

    await setNativeSelect(agentSelect, 'devops')
    await act(async () => {})
    expect(memoryFilterParams().agentRole).toBe('devops')

    // Возврат на «Все агенты» — agentRole из запроса уходит.
    await setNativeSelect(agentSelect, '')
    await act(async () => {})
    expect(memoryFilterParams().agentRole).toBeUndefined()

    // Снова выбираем агента — проверим, что сброс фильтров его гасит.
    await setNativeSelect(agentSelect, 'devops')
    await act(async () => {})
    expect(memoryFilterParams().agentRole).toBe('devops')

    // Тумблер области включаем вручную — сброс обязан его выключить.
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-show-instance"]') as HTMLButtonElement).click()
    })
    await act(async () => {})
    expect(memoryFilterParams().scope).toEqual(['project', 'projects', 'instance'])

    // Кнопка сброса — иконочная: текста нет, подпись в title/aria-label.
    const resetButton = container.querySelector(
      '[data-testid="memory-facts-filter-reset"]',
    ) as HTMLButtonElement
    expect(resetButton.textContent?.trim()).toBe('')
    expect(resetButton.getAttribute('title')).toBe('Reset filters')
    expect(resetButton.getAttribute('aria-label')).toBe('Reset filters')

    // Сброс фильтров возвращает дефолты: проектные, в промпте, активные.
    await act(async () => {
      resetButton.click()
    })
    await act(async () => {})
    const params = memoryFilterParams()
    expect(params.audience).toBeUndefined()
    expect(params.tags).toBeUndefined()
    expect(params.agentRole).toBeUndefined()
    expect(params.scope).toEqual(['project', 'projects'])
    expect(params.ids).toEqual(['fact-1'])
    expect(params.status).toBe('active')
    expect(
      container.querySelector('[data-testid="memory-show-instance"]')?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(
      (container.querySelector('[data-testid="memory-facts-filter-agent-role"]') as HTMLSelectElement)
        .value,
    ).toBe('')
  })

  it('селектор агентов: удалённая роль показывается опцией с пометкой «не найден»', async () => {
    mocks.getAgents.mockResolvedValue(agentsPayload())
    const container = await renderMemory()

    const select = container.querySelector(
      '[data-testid="memory-facts-filter-agent-role"]',
    ) as HTMLSelectElement
    await setNativeSelect(select, 'devops')
    await act(async () => {})
    expect(memoryFilterParams().agentRole).toBe('devops')

    // Агента выключили/удалили — ревизия реестра перечитывает список без него.
    mocks.getAgents.mockResolvedValue(
      agentsPayload({ agents: [{ id: 'general', display_name: 'General Assistant' }] }),
    )
    await act(async () => {
      useAgentsStore.setState({ revision: 1 })
    })
    await flush()

    const unknown = select.querySelector('option[value="devops"]')
    expect(unknown?.textContent).toContain('devops — not found')
    expect(select.value).toBe('devops')
  })

  it('раскладка фильтров: строка 1 — аудитория + тумблер справа, строка 2 — статусы, строка 3 — теги/агент/сброс', async () => {
    const container = await renderMemory()

    const audience = container.querySelector('[data-testid="memory-audience-filter"]')!
    const scope = container.querySelector('[data-testid="memory-scope-filter"]')!
    const row1 = audience.parentElement!
    expect(row1.contains(scope)).toBe(true)
    expect(scope.className).toContain('ml-auto')

    const row2 = container.querySelector('[data-testid="memory-status-filter"]')!
    expect(row1.contains(row2)).toBe(false)
    const filterRows = Array.from(row1.parentElement!.children)
    expect(filterRows.indexOf(row1)).toBeLessThan(filterRows.indexOf(row2))

    const tags = container.querySelector('[data-testid="memory-facts-filter-tags"]')!
    const agent = container.querySelector('[data-testid="memory-facts-filter-agent-role"]')!
    const reset = container.querySelector('[data-testid="memory-facts-filter-reset"]')!
    const row3 = tags.parentElement!
    expect(row3.contains(agent)).toBe(true)
    expect(row3.contains(reset)).toBe(true)
    expect(tags.className).toContain('flex-1')
    expect(agent.parentElement!.className).toContain('flex-1')
    expect(reset.className).toContain('shrink-0')
    expect(row2.contains(tags)).toBe(false)
    expect(filterRows.indexOf(row2)).toBeLessThan(filterRows.indexOf(row3))
  })

  it('нет factIds в lastContext при «В промпте» → подсказка, запроса с ids нет', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        lastContext: {
          facts: { chars: 0, estTokens: 0, status: 'empty' },
        },
      }),
    )

    const container = await renderMemory()

    expect(container.querySelector('[data-testid="memory-facts-empty-prompt"]')?.textContent).toContain(
      'Nothing has gone into the prompt yet',
    )
    expect(mocks.getMemoryFacts).not.toHaveBeenCalled()
  })

  it('карточка факта: текст + статус-бейдж, подробности, правка внутри карточки', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [
        memoryFact({
          id: 'fact-1',
          status: 'candidate',
          scope: 'projects',
          projectIds: ['p1'],
          tags: ['deploy', 'fleet'],
        }),
      ],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()

    const card = container.querySelector('[data-testid="memory-fact-fact-1"]')!
    expect(card.textContent).toContain('Deploy to test goes through Fleet')
    expect(
      container.querySelector('[data-testid="memory-fact-status-fact-1"]')?.textContent,
    ).toBe('candidate')
    expect(
      container.querySelector('[data-testid="memory-fact-scope-fact-1"]')?.textContent,
    ).toContain('projects')
    expect(
      container.querySelector('[data-testid="memory-fact-tags-fact-1"]')?.textContent,
    ).toContain('#deploy #fleet')

    // «Видимость» открывает форму внутри карточки.
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-fact-1"]') as HTMLButtonElement).click()
    })
    expect(
      container.querySelector('[data-testid="memory-fact-fact-1"] [data-testid="memory-fact-edit-form"]'),
    ).not.toBeNull()

    const callsBefore = mocks.getMemoryFacts.mock.calls.length
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})
    await flush(3)

    expect(mocks.patchMemoryFact).toHaveBeenCalled()
    expect(mocks.getMemoryFacts.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(container.querySelector('[data-testid="memory-fact-edit-form"]')).toBeNull()
  })

  it('текст факта: 3 строки с переносами, клик раскрывает и сворачивает обратно', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [
        memoryFact({
          id: 'fact-long',
          text: 'Строка 1\nСтрока 2\nСтрока 3\nСтрока 4',
        }),
      ],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()

    const button = container.querySelector(
      '[data-testid="memory-fact-text-fact-long"]',
    ) as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.getAttribute('aria-expanded')).toBe('false')

    // Свёрнутый вид: не больше 3 строк + переносы строк из оригинала сохранены
    // (бейджи плавают в верхней строке — их подписи в textContent тоже входят).
    const collapsed = button.querySelector('span')!
    expect(collapsed.className).toContain('line-clamp-3')
    expect(collapsed.className).toContain('whitespace-pre-line')
    expect(collapsed.textContent).toContain('Строка 1\nСтрока 2\nСтрока 3\nСтрока 4')

    // Клик — полный текст без ограничения строк.
    await act(async () => {
      button.click()
    })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(button.querySelector('span')!.className).not.toContain('line-clamp-3')
    expect(button.querySelector('span')!.className).toContain('whitespace-pre-line')

    // Повторный клик — снова 3 строки.
    await act(async () => {
      button.click()
    })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.querySelector('span')!.className).toContain('line-clamp-3')
  })

  it('фильтры и секция «Факты» — отдельные блоки верхнего уровня (без mt-костыля)', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [memoryFact()],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()
    const filters = container.querySelector('[data-testid="memory-filters"]')!
    const section = container.querySelector('[data-testid="memory-facts-section"]')!
    // Фрагмент не создаёт DOM-обёртки: оба блока — прямые дети тела вкладки,
    // межсекционный зазор 16px даёт `PanelTab` (`space-y-4`).
    expect(filters.parentElement?.getAttribute('data-testid')).toBe('panel-tab-body')
    expect(section.parentElement?.getAttribute('data-testid')).toBe('panel-tab-body')
    expect(section.className).not.toContain('mt-2')
  })

  it('«ещё» дозагружает по offset текущей страницы', async () => {
    const firstPage = Array.from({ length: 20 }, (_, i) => memoryFact({ id: `f${i + 1}` }))
    const secondPage = Array.from({ length: 20 }, (_, i) => memoryFact({ id: `f${i + 21}` }))
    mocks.getMemoryFacts
      .mockResolvedValueOnce({
        items: firstPage,
        total: 40,
        limit: 50,
        offset: 0,
      })
      .mockResolvedValue({
        items: secondPage,
        total: 40,
        limit: 50,
        offset: 20,
      })

    const container = await renderMemory()
    // По умолчанию видна первая порция кита — 20 строк.
    expect(container.querySelector('[data-testid="memory-fact-f20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-fact-f21"]')).toBeNull()

    const more = container.querySelector('[data-testid="memory-facts-more"]') as HTMLButtonElement
    expect(more).not.toBeNull()
    expect(more.textContent).toContain('20 more')
    await act(async () => {
      more.click()
    })
    await act(async () => {})
    await act(async () => {})

    expect(memoryFilterParams().offset).toBe(20)
    expect(container.querySelector('[data-testid="memory-fact-f21"]')).not.toBeNull()
  })

  it('секция «Статус» рендерится ниже остальных', async () => {
    mocks.getMemoryFacts.mockResolvedValue({
      items: [memoryFact()],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()
    const order = Array.from(
      container.querySelectorAll('[data-testid]'),
    ).map((el) => el.getAttribute('data-testid'))
    const indexOf = (id: string): number => order.indexOf(id)

    const facts = indexOf('memory-facts-section')
    const indexes = indexOf('memory-indexes-section')
    const readiness = indexOf('memory-readiness-badge')
    expect(facts).toBeGreaterThanOrEqual(0)
    expect(indexes).toBeGreaterThan(facts)
    // «Статус» — в самом низу вкладки (после фактов и индексов).
    expect(readiness).toBeGreaterThan(indexes)
  })
})

describe('MemoryTab — правка видимости факта (ADR-160)', () => {
  function factsResponse() {
    return {
      items: [
        memoryFact({ id: 'fact-1', audience: 'shared', scope: 'project', tags: ['deploy'] }),
      ],
      total: 1,
      limit: 50,
      offset: 0,
    }
  }

  it('форма правки шлёт PATCH с audience/scope/projectIds/tags и закрывается', async () => {
    mocks.getMemoryFacts.mockResolvedValue(factsResponse())
    mocks.patchMemoryFact.mockResolvedValue(
      memoryFact({ audience: 'shared', scope: 'projects', projectIds: ['p1', 'p2'] }),
    )

    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-fact-1"]') as HTMLButtonElement).click()
    })
    const form = container.querySelector('[data-testid="memory-fact-edit-form"]')
    expect(form).not.toBeNull()

    await setNativeSelect(
      container.querySelector('[data-testid="memory-fact-edit-audience"]') as HTMLSelectElement,
      'shared',
    )
    await setNativeSelect(
      container.querySelector('[data-testid="memory-fact-edit-scope"]') as HTMLSelectElement,
      'projects',
    )
    const projectIds = container.querySelector(
      '[data-testid="memory-fact-edit-projectids"]',
    ) as HTMLInputElement
    expect(projectIds).not.toBeNull()
    await act(async () => {
      setInputValue(projectIds, 'p1, p2')
    })
    const tags = container.querySelector('[data-testid="memory-fact-edit-tags"]') as HTMLInputElement
    await act(async () => {
      setInputValue(tags, 'deploy, fleet')
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})
    await flush(5)

    expect(mocks.patchMemoryFact).toHaveBeenCalledWith('fact-1', {
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
      tags: ['deploy', 'fleet'],
    })
    expect(container.querySelector('[data-testid="memory-fact-edit-form"]')).toBeNull()
  })

  it('scope=projects без projectIds → клиентская ошибка, PATCH не вызывается', async () => {
    mocks.getMemoryFacts.mockResolvedValue(factsResponse())
    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-fact-1"]') as HTMLButtonElement).click()
    })
    await setNativeSelect(
      container.querySelector('[data-testid="memory-fact-edit-scope"]') as HTMLSelectElement,
      'projects',
    )
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-save"]') as HTMLButtonElement).click()
    })

    const errorBox = container.querySelector('[data-testid="memory-fact-edit-error"]')
    expect(errorBox?.textContent).toContain('Specify at least one project ID')
    expect(mocks.patchMemoryFact).not.toHaveBeenCalled()
  })

  it('403 при сохранении → понятная ошибка прав в форме', async () => {
    mocks.getMemoryFacts.mockResolvedValue(factsResponse())
    mocks.patchMemoryFact.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }))
    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-fact-1"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    const errorBox = container.querySelector('[data-testid="memory-fact-edit-error"]')
    expect(errorBox?.textContent).toBe('Not enough rights to edit this fact')
    expect(container.querySelector('[data-testid="memory-fact-edit-form"]')).not.toBeNull()
  })

  it('400 при сохранении → показывается текст ошибки сервера', async () => {
    mocks.getMemoryFacts.mockResolvedValue(factsResponse())
    mocks.patchMemoryFact.mockRejectedValue(
      Object.assign(new Error('invalid tags'), { status: 400, code: 'VALIDATION_ERROR' }),
    )
    const container = await renderMemory()

    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-fact-1"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="memory-fact-edit-save"]') as HTMLButtonElement).click()
    })
    await act(async () => {})

    const errorBox = container.querySelector('[data-testid="memory-fact-edit-error"]')
    expect(errorBox?.textContent).toContain('invalid tags')
  })

  it('не-ADMIN не редактирует instance-факт (кнопки правки нет)', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'user', roles: ['USER'] } as never })
    mocks.getMemoryFacts.mockResolvedValue({
      items: [memoryFact({ id: 'f-inst', audience: 'shared', scope: 'instance', projectId: undefined })],
      total: 1,
      limit: 50,
      offset: 0,
    })

    const container = await renderMemory()
    expect(container.querySelector('[data-testid="memory-fact-edit-f-inst"]')).toBeNull()
  })
})

describe('MemoryTab — live-обновление (memory.updated)', () => {
  it('событие шины перечитывает срез сессии и факты', async () => {
    const container = await renderMemory()

    const memoryCalls = mocks.getSessionMemory.mock.calls.length
    const factsCalls = mocks.getMemoryFacts.mock.calls.length

    await act(async () => {
      useMemoryStore.getState().applyEvent()
    })
    await flush(5)

    expect(mocks.getSessionMemory.mock.calls.length).toBe(memoryCalls + 1)
    expect(mocks.getMemoryFacts.mock.calls.length).toBe(factsCalls + 1)
    expect(container).toBeTruthy()
  })
})
