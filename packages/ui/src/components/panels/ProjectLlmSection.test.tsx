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

/**
 * п.13: секция «Модели и агенты» панели проекта.
 *
 * Контракт, который держат тесты:
 * - каталоги читаются **без** проектного контекста (`GET /agents/all` + полный
 *   каталог моделей): иначе настраивать allowlist было бы не из чего;
 * - в тело `PATCH /projects/:id` уходит **только** секция `llm`;
 * - «снять ограничения» — пустые значения внутри `llm` (поле `llm: null` схема
 *   сервера не принимает);
 * - `400` показывается построчно с путём поля из `details` (`role="alert"`);
 * - без права управления секция read-only (значения видны, контролов нет).
 */
const apiMock = vi.hoisted(() => ({
  getAllAgents: vi.fn(),
  updateProject: vi.fn(),
  getModelGroups: vi.fn(),
  getProviders: vi.fn(),
  updatePreferences: vi.fn(async () => ({})),
}))

vi.mock('@/lib/api/synthApi', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api/synthApi')
  return { ...actual, synthApi: apiMock }
})

const notifyMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: notifyMock }) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProjectLlmBlock, projectLlmBody, projectLlmErrorLines } from './ProjectLlmSection'
import { useProvidersStore } from '@/stores/providersStore'
import { useAgentsStore } from '@/stores/agentsStore'
import type { ProjectData } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PROJECT: ProjectData = {
  id: 'p1',
  name: 'Project P',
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
  llm: null,
  created_at: '',
  updated_at: '',
}

const AGENTS = {
  agents: [
    {
      id: 'assistant',
      display_name: 'Assistant',
      capabilities: [],
      enabled: true,
      icon: null,
      color: null,
      description: null,
      available: true,
      mode: 'simple',
      agent_mode: ['primary'],
      max_steps: null,
      provider: null,
      model: null,
      context_file: null,
      is_builtin: true,
      is_overridden: false,
    },
    {
      id: 'fixer',
      display_name: 'Fixer',
      capabilities: [],
      enabled: true,
      icon: null,
      color: null,
      description: null,
      available: true,
      mode: 'simple',
      agent_mode: ['primary', 'subagent'],
      max_steps: null,
      provider: null,
      model: null,
      context_file: null,
      is_builtin: true,
      is_overridden: false,
    },
  ],
  default_agent: 'assistant',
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

const byTestId = (id: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${id}"]`)

const click = async (el: Element | null | undefined) => {
  expect(el, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

/** Дождаться окна автосохранения (debounce 500 мс). */
const flushAuto = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 550))
  })
  await act(async () => {})
}

async function renderSection(opts: { canManage?: boolean; project?: ProjectData } = {}): Promise<void> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <ProjectLlmBlock
            project={opts.project ?? PROJECT}
            canManage={opts.canManage ?? true}
            onUpdated={() => {}}
          />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  apiMock.getAllAgents.mockResolvedValue(AGENTS)
  apiMock.updateProject.mockImplementation(async (_id: string, body: Record<string, unknown>) => ({
    ...PROJECT,
    llm: body.llm ?? null,
  }))
  apiMock.getModelGroups.mockResolvedValue(modelPage())
  apiMock.getProviders.mockResolvedValue({
    providers: [{ name: 'itphx', type: 'openai', icon: '', url: '', model: 'm1', enabled: true }],
    default_provider: 'itphx',
  })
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
  useAgentsStore.setState({ agents: [], activeAgentId: null, defaultAgentId: null, loading: false, revision: 0 })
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

describe('ProjectLlmBlock — секция «Модели и агенты» (п.13)', () => {
  it('рендерит каталоги и пустое состояние («без ограничения»)', async () => {
    await renderSection()

    expect(byTestId('project-llm')).toBeTruthy()
    // Каталог агентов — админ-витрина реестра (не сужается allowlist'ом).
    expect(apiMock.getAllAgents).toHaveBeenCalled()
    expect(await byTestId('project-llm-allowed-agent-fixer')).toBeTruthy()
    // Каталог моделей — без проектного контекста.
    expect(apiMock.getModelGroups).toHaveBeenCalled()
    const modelsArgs = apiMock.getModelGroups.mock.calls.map((call) => call[0] ?? {})
    expect(modelsArgs.every((arg) => !('project_id' in arg))).toBe(true)

    // Пустая секция — «без ограничения»; кнопок сохранить/снять нет (автосейв).
    const body = document.body.textContent ?? ''
    expect(body).toContain(enDict['projectTab.llm.noLimits'])
    expect(byTestId('project-llm-save')).toBeNull()
    expect(byTestId('project-llm-revert')).toBeNull()
    expect(byTestId('project-llm-clear')).toBeNull()
  })

  it('сохраняет только изменённую секцию `llm` (автосейв через debounce)', async () => {
    await renderSection()

    // Отмечаем агента и модель — это и есть правка секции.
    await click(byTestId('project-llm-allowed-agent-fixer'))
    await click(byTestId('project-llm-model-itphx-m2'))
    await flushAuto()

    expect(apiMock.updateProject).toHaveBeenCalledTimes(1)
    const [projectId, body] = apiMock.updateProject.mock.calls[0] as [string, Record<string, unknown>]
    expect(projectId).toBe('p1')
    // В теле — только секция `llm` (никаких name/workspace/executor).
    expect(Object.keys(body)).toEqual(['llm'])
    expect(body.llm).toEqual({
      defaultAgent: null,
      defaultModel: null,
      allowedAgents: ['fixer'],
      allowedModels: [{ provider: 'itphx', model: 'm2' }],
    })
  })

  it('дефолт добавляется в непустой allowlist при сохранении', async () => {
    const project: ProjectData = {
      ...PROJECT,
      llm: { defaultModel: { provider: 'itphx', model: 'm1' }, allowedModels: [] },
    }
    await renderSection({ project })

    // Разрешаем другую модель — дефолт обязан остаться в списке.
    await click(byTestId('project-llm-model-itphx-m2'))
    await flushAuto()

    const [, body] = apiMock.updateProject.mock.calls[0] as [string, { llm: Record<string, unknown> }]
    expect(body.llm.allowedModels).toEqual([
      { provider: 'itphx', model: 'm2' },
      { provider: 'itphx', model: 'm1' },
    ])
  })

  it('снятие ограничений (пустые списки) автосохраняется без кнопок', async () => {
    const project: ProjectData = {
      ...PROJECT,
      llm: {
        allowedAgents: ['fixer'],
        allowedModels: [{ provider: 'itphx', model: 'm2' }],
      },
    }
    await renderSection({ project })

    await click(byTestId('project-llm-allowed-agent-fixer'))
    await click(byTestId('project-llm-model-itphx-m2'))
    await flushAuto()

    expect(apiMock.updateProject).toHaveBeenCalledTimes(1)
    const [, body] = apiMock.updateProject.mock.calls[0] as [string, { llm: Record<string, unknown> }]
    expect(body.llm).toEqual({
      defaultAgent: null,
      defaultModel: null,
      allowedAgents: [],
      allowedModels: [],
    })
  })

  it('ошибка 400 показывается построчно с путём поля (`role="alert"`)', async () => {
    await renderSection()
    apiMock.updateProject.mockRejectedValueOnce(
      Object.assign(new Error('Модели не найдены в каталоге'), {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: [{ path: ['llm', 'allowedModels'], message: 'Модели не найдены в каталоге: x/y' }],
      }),
    )

    await click(byTestId('project-llm-model-itphx-m2'))
    await flushAuto()

    const alert = byTestId('project-llm-error')
    expect(alert).toBeTruthy()
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent).toContain('llm.allowedModels')
    expect(alert?.textContent).toContain('Модели не найдены в каталоге: x/y')
    // Тост не дублирует текст ошибки — она в секции.
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['projectTab.llm.saveFailed'], type: 'error' }),
    )
  })

  it('без права управления — read-only: значения видны, контролов нет', async () => {
    const project: ProjectData = {
      ...PROJECT,
      llm: {
        defaultAgent: 'fixer',
        defaultModel: { provider: 'itphx', model: 'm2' },
        allowedAgents: ['fixer'],
        allowedModels: [{ provider: 'itphx', model: 'm2' }],
      },
    }
    await renderSection({ project, canManage: false })

    expect(byTestId('project-llm-readonly')).toBeTruthy()
    expect(byTestId('project-llm-save')).toBeNull()
    expect(byTestId('project-llm-clear')).toBeNull()
    expect(byTestId('project-llm-allowed-agent-fixer')).toBeNull()

    const body = byTestId('project-llm')?.textContent ?? ''
    expect(body).toContain('Fixer')
    expect(body).toContain('itphx/m2')
    expect(body).toContain(enDict['projectTab.llm.readOnly'])
  })
})

describe('projectLlmBody / projectLlmErrorLines', () => {
  it('пустой черновик даёт явные пустые значения (не undefined)', () => {
    expect(projectLlmBody({
      defaultAgent: '',
      defaultModel: null,
      allowedAgents: [],
      allowedModels: [],
    })).toEqual({
      defaultAgent: null,
      defaultModel: null,
      allowedAgents: [],
      allowedModels: [],
    })
  })

  it('дедуп пар и отбрасывание половины пары', () => {
    const body = projectLlmBody({
      defaultAgent: '',
      defaultModel: null,
      allowedAgents: ['a', 'a'],
      allowedModels: [
        { provider: 'p', model: 'm' },
        { provider: 'p', model: 'm' },
        { provider: 'p', model: '' },
      ],
    })
    expect(body.allowedAgents).toEqual(['a'])
    expect(body.allowedModels).toEqual([{ provider: 'p', model: 'm' }])
  })

  it('строки ошибки: путь из details, иначе текст исключения', () => {
    expect(projectLlmErrorLines(Object.assign(new Error('bad'), {
      details: { llm: 'дефолт вне allowlist' },
    }))).toEqual([{ path: 'llm', message: 'дефолт вне allowlist' }])
    expect(projectLlmErrorLines(new Error('просто текст')))
      .toEqual([{ path: '', message: 'просто текст' }])
    expect(projectLlmErrorLines(null)).toEqual([])
  })
})
