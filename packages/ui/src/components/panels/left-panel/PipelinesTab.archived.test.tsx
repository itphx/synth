/**
 * PROP-154 (U2b): пайплайны архивного проекта — только чтение.
 *
 * Что закреплено:
 * - вкладка «Пайплайны» левой панели: у архивного проекта нет создания
 *   (кнопка скрыта), создание не уходит в API; открыть пайплайн на просмотр
 *   по-прежнему можно;
 * - диалог создания пайплайна архивного проекта: «Создать» disabled, guard;
 * - страница пайплайна (PipelineTab): баннер, save/publish/delete/run скрыты;
 * - страница прогона (PipelineRunTab): баннер, HITL/отмена скрыты;
 * - активный проект — поведение как раньше.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore/useAuthStore пишет в localStorage — в Node/vitest его нет.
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

  // Редактор пайплайна (React Flow) в jsdom: нужен ResizeObserver и прочие
  // заглушки геометрии (как в PipelineTab.test.tsx).
  class ResizeObserverStub {
    private callback: (entries: unknown[], observer: unknown) => void
    constructor(callback: (entries: unknown[], observer: unknown) => void) {
      this.callback = callback
    }
    observe(target: Element): void {
      queueMicrotask(() => {
        this.callback(
          [
            {
              target,
              contentRect: { width: 240, height: 76, top: 0, left: 0, right: 240, bottom: 76 },
            },
          ],
          this,
        )
      })
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
    Object.defineProperty(window.SVGElement.prototype, 'getBBox', {
      value: () => ({ x: 0, y: 0, width: 10, height: 10 }),
      configurable: true,
    })
    class DOMMatrixReadOnlyStub {
      m22 = 1
      constructor() {}
    }
    Object.defineProperty(window, 'DOMMatrixReadOnly', {
      value: DOMMatrixReadOnlyStub,
      configurable: true,
    })
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 240,
    })
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 76,
    })
  }
})

const mocks = vi.hoisted(() => ({
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getProjectPipelines: vi.fn(),
  getProjectPipelinesPage: vi.fn(),
  createProjectPipeline: vi.fn(),
  getProjectPipeline: vi.fn(),
  updateProjectPipeline: vi.fn(),
  publishProjectPipeline: vi.fn(),
  startPipelineRun: vi.fn(),
  deleteProjectPipeline: vi.fn(),
  listPipelineRuns: vi.fn(),
  listPipelineRunsPage: vi.fn(),
  getPipelineRun: vi.fn(),
  resumePipelineRun: vi.fn(),
  cancelPipelineRun: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { PipelinesTab } from './PipelinesTab'
import { CreatePipelineDialog } from '@/components/pipelines/CreatePipelineDialog'
import { PipelineTab } from '@/components/pipelines/PipelineTab'
import { PipelineRunTab } from '@/components/pipelines/PipelineRunTab'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { usePipelinesStore } from '@/stores/pipelinesStore'
import type { ProjectData, PipelineRunRecord } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const OWNER_PROJECT: ProjectData = {
  id: 'p1',
  name: 'Proj1',
  owner_id: 'u1',
  members: {},
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: '/ws/p1',
  repos: [],
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

const ARCHIVED_PROJECT: ProjectData = {
  ...OWNER_PROJECT,
  archived_at: '2026-01-01T00:00:00Z',
}

const PIPELINE = {
  id: 'pl1',
  name: 'Release',
  scope: 'project' as const,
  projectId: 'p1',
  draftVersion: 2,
  publishedVersion: 1,
  hasDraft: true,
  createdAt: '2026-10-20T10:00:00.000Z',
  updatedAt: '2026-10-20T11:00:00.000Z',
}

const SPEC = {
  id: 'pl1',
  name: 'Release',
  version: 2,
  status: 'draft' as const,
  mode: 'plan' as const,
  nodes: [{ id: 'step-1', kind: 'agent' as const, title: 'Draft', agent: 'assistant' }],
  exits: [{ kind: 'none' as const }],
}

const DETAIL = {
  pipeline: {
    id: 'pl1',
    name: 'Release',
    description: 'Release pipeline',
    scope: 'project' as const,
    projectId: 'p1',
    draftVersion: 2,
    publishedVersion: 1,
    hasDraft: true,
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T11:00:00.000Z',
    draft: SPEC,
  },
  published: {
    pipelineId: 'pl1',
    version: 1,
    spec: { ...SPEC, version: 1, status: 'published' as const },
    publishedAt: '2026-10-20T10:00:00.000Z',
  },
  versions: [
    {
      pipelineId: 'pl1',
      version: 1,
      spec: { ...SPEC, version: 1, status: 'published' as const },
      publishedAt: '2026-10-20T10:00:00.000Z',
    },
  ],
}

const PIPELINE_TAB: CenterTab = {
  id: 'pipeline-p1-pl1',
  type: 'pipeline',
  title: 'Release',
  data: { projectId: 'p1', pipelineId: 'pl1' },
}

const RUN_TAB: CenterTab = {
  id: 'pipeline-run-run1',
  type: 'pipeline-run',
  title: 'Run',
  data: { projectId: 'p1', pipelineId: 'pl1', runId: 'run1' },
}

const RUN_DETAIL = {
  run: {
    id: 'run1',
    pipelineId: 'pl1',
    version: 1,
    projectId: 'p1',
    status: 'awaiting_human',
    currentNode: 'gate',
    trigger: { kind: 'manual' },
    startedAt: '2026-10-20T12:00:00.000Z',
  },
  events: [],
}

function pipelinesPage(pipelines: unknown[], nextOffset: number | null = null) {
  return { pipelines, total: pipelines.length, offset: 0, limit: 100, next_offset: nextOffset }
}

function runsPage(runs: PipelineRunRecord[]) {
  return { runs, total: runs.length, offset: 0, limit: 100, next_offset: null }
}

async function mount(node: React.ReactElement): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

async function renderPipelinesTab(): Promise<HTMLElement> {
  return mount(<PipelinesTab />)
}

async function expandProject(container: HTMLElement, projectId: string): Promise<void> {
  const row = container.querySelector(
    `[data-tree-node="pipeline-project:${projectId}"]`,
  ) as HTMLElement
  expect(row, `узел проекта ${projectId}`).toBeTruthy()
  const arrow = row.querySelector('span') as HTMLElement
  await act(async () => {
    arrow.click()
  })
  await act(async () => {})
  await act(async () => {})
}

function createButtons(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('button[title="Create pipeline"]'))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getProjects.mockResolvedValue([OWNER_PROJECT])
  mocks.getProjectsPage.mockResolvedValue({
    projects: [OWNER_PROJECT],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getProjectPipelines.mockResolvedValue([PIPELINE])
  mocks.getProjectPipelinesPage.mockResolvedValue(pipelinesPage([PIPELINE]))
  mocks.createProjectPipeline.mockResolvedValue(PIPELINE)
  mocks.getProjectPipeline.mockResolvedValue(DETAIL)
  mocks.updateProjectPipeline.mockResolvedValue(DETAIL.pipeline)
  mocks.publishProjectPipeline.mockResolvedValue({
    pipeline: DETAIL.pipeline,
    published: DETAIL.published,
  })
  mocks.startPipelineRun.mockResolvedValue({
    id: 'run9',
    pipelineId: 'pl1',
    version: 1,
    status: 'pending',
  })
  mocks.deleteProjectPipeline.mockResolvedValue(undefined)
  mocks.listPipelineRuns.mockResolvedValue([])
  mocks.listPipelineRunsPage.mockResolvedValue(runsPage([]))
  mocks.getPipelineRun.mockResolvedValue(RUN_DETAIL)
  mocks.resumePipelineRun.mockResolvedValue(RUN_DETAIL.run)
  mocks.cancelPipelineRun.mockResolvedValue({ ...RUN_DETAIL.run, status: 'cancelled' })
  mocks.confirm.mockResolvedValue(true)

  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles: ['USER'] },
    deployment: 'managed',
    isAuthenticated: true,
  } as never)
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    onlyActiveProject: false,
    collapsedProjects: new Set(),
  })
  useProjectsStore.setState({ projects: [OWNER_PROJECT], loading: false, error: null })
  usePipelinesStore.setState({
    pipelinesByProject: {},
    loadedProjects: new Set<string>(),
    loadingProjects: new Set<string>(),
    loadingMoreProjects: new Set<string>(),
    runsByPipeline: {},
    runsFilterByPipeline: {},
    loadingMoreRuns: new Set<string>(),
    runDetail: {},
    runError: {},
    runSignal: {},
    loadingOlderEvents: new Set<string>(),
    error: null,
  })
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
  document.body.innerHTML = ''
})

describe('PipelinesTab — архивный проект (PROP-154)', () => {
  it('у архивного проекта нет создания пайплайна; открыть пайплайн можно', async () => {
    mocks.getProjects.mockResolvedValue([ARCHIVED_PROJECT])
    mocks.getProjectsPage.mockResolvedValue({
      projects: [ARCHIVED_PROJECT],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    useProjectsStore.setState({ projects: [ARCHIVED_PROJECT], loading: false, error: null })

    const container = await renderPipelinesTab()
    expect(createButtons(container)).toHaveLength(0)

    await expandProject(container, 'p1')
    // Пайплайн виден и открывается (чтение/просмотр не блокируются).
    expect(createButtons(container)).toHaveLength(0)
    const node = container.querySelector('[data-tree-node="pipeline:p1:pl1"]') as HTMLElement
    expect(node).not.toBeNull()
    await act(async () => {
      node.click()
    })
    expect(useUIStore.getState().centerTabs[0]).toMatchObject({
      type: 'pipeline',
      data: { projectId: 'p1', pipelineId: 'pl1' },
    })
    expect(mocks.createProjectPipeline).not.toHaveBeenCalled()
  })

  it('пустое состояние архивного проекта — без кнопки создания', async () => {
    mocks.getProjects.mockResolvedValue([ARCHIVED_PROJECT])
    mocks.getProjectsPage.mockResolvedValue({
      projects: [ARCHIVED_PROJECT],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mocks.getProjectPipelines.mockResolvedValue([])
    mocks.getProjectPipelinesPage.mockResolvedValue(pipelinesPage([]))
    useProjectsStore.setState({ projects: [ARCHIVED_PROJECT], loading: false, error: null })

    const container = await renderPipelinesTab()
    await expandProject(container, 'p1')

    expect(container.textContent ?? '').toContain(enDict['pipelines.emptyProject'])
    expect(createButtons(container)).toHaveLength(0)
  })

  it('диалог создания архивного проекта: «Создать» disabled, API не вызывается', async () => {
    await mount(<CreatePipelineDialog project={ARCHIVED_PROJECT} onClose={() => {}} onCreated={() => {}} />)

    const create = Array.from(document.body.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === enDict['pipelines.create'],
    ) as HTMLButtonElement | undefined
    expect(create, 'кнопка создания').toBeTruthy()
    expect(create!.disabled).toBe(true)

    await act(async () => {
      create!.click()
    })
    await act(async () => {})
    expect(mocks.createProjectPipeline).not.toHaveBeenCalled()
  })

  it('активный проект: кнопка создания есть, диалог открывается', async () => {
    const container = await renderPipelinesTab()
    await expandProject(container, 'p1')

    expect(createButtons(container)).toHaveLength(1)
    await act(async () => {
      createButtons(container)[0]!.click()
    })
    await act(async () => {})
    expect(document.body.textContent ?? '').toContain(enDict['pipelines.createTitle'])
  })
})

describe('PipelineTab / PipelineRunTab — архивный проект (PROP-154)', () => {
  const action = (container: HTMLElement, name: string): HTMLElement | null =>
    container.querySelector(`[data-action="${name}"]`)

  it('страница пайплайна: баннер, действия записи скрыты, чтение работает', async () => {
    useProjectsStore.setState({ projects: [ARCHIVED_PROJECT], loading: false, error: null })
    useUIStore.setState({ centerTabs: [PIPELINE_TAB], activeCenterTabId: PIPELINE_TAB.id })

    const container = await mount(<PipelineTab tab={PIPELINE_TAB} />)

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])
    expect(container.textContent ?? '').toContain('Release')

    for (const name of ['save-draft', 'publish', 'start-run', 'delete', 'view-json', 'view-visual']) {
      expect(action(container, name), name).toBeNull()
    }
    expect(mocks.updateProjectPipeline).not.toHaveBeenCalled()
    expect(mocks.publishProjectPipeline).not.toHaveBeenCalled()
    expect(mocks.startPipelineRun).not.toHaveBeenCalled()
    expect(mocks.deleteProjectPipeline).not.toHaveBeenCalled()
  })

  it('страница прогона: баннер, HITL-кнопки и отмена скрыты', async () => {
    useProjectsStore.setState({ projects: [ARCHIVED_PROJECT], loading: false, error: null })
    useUIStore.setState({ centerTabs: [RUN_TAB], activeCenterTabId: RUN_TAB.id })

    const container = await mount(<PipelineRunTab tab={RUN_TAB} />)

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])
    expect(action(container, 'approve')).toBeNull()
    expect(action(container, 'reject')).toBeNull()
    expect(action(container, 'cancel-run')).toBeNull()
    expect(mocks.resumePipelineRun).not.toHaveBeenCalled()
    expect(mocks.cancelPipelineRun).not.toHaveBeenCalled()
  })

  it('активный проект: действия записи на месте', async () => {
    useProjectsStore.setState({ projects: [OWNER_PROJECT], loading: false, error: null })
    useUIStore.setState({ centerTabs: [PIPELINE_TAB], activeCenterTabId: PIPELINE_TAB.id })

    const container = await mount(<PipelineTab tab={PIPELINE_TAB} />)

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).toBeNull()
    expect(action(container, 'save-draft')).not.toBeNull()
    expect(action(container, 'publish')).not.toBeNull()
    expect(action(container, 'start-run')).not.toBeNull()
    expect(action(container, 'delete')).not.toBeNull()
  })
})
