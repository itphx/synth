/**
 * PipelinesTab: одиночный клик по пайплайну открывает временную (preview)
 * вкладку, двойной клик — постоянную.
 */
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

const mocks = vi.hoisted(() => ({
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getProjectPipelines: vi.fn(),
  getProjectPipelinesPage: vi.fn(),
  createProjectPipeline: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { PipelinesTab } from './PipelinesTab'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'
import { usePipelinesStore } from '@/stores/pipelinesStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const OWNER_PROJECT = {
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

const PIPELINE = {
  id: 'pl1',
  name: 'Release',
  scope: 'project' as const,
  projectId: 'p1',
  draftVersion: 1,
  publishedVersion: 1,
  hasDraft: false,
  createdAt: '2026-10-20T10:00:00.000Z',
  updatedAt: '2026-10-20T11:00:00.000Z',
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
        <PipelinesTab />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})

  // Раскрыть проект: клик по стрелке узла (первый span строки).
  const row = container.querySelector('[data-tree-node="pipeline-project:p1"]') as HTMLElement
  await act(async () => {
    ;(row.querySelector('span') as HTMLElement).click()
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

function pipelineNode(container: HTMLElement): HTMLElement {
  const node = container.querySelector<HTMLElement>('[data-tree-node="pipeline:p1:pl1"]')
  expect(node).not.toBeNull()
  return node!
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
  mocks.getProjectPipelinesPage.mockResolvedValue({
    pipelines: [PIPELINE],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.confirm.mockResolvedValue(true)
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles: ['USER'] },
  })
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    onlyActiveProject: false,
    collapsedProjects: new Set(),
  })
  useProjectsStore.setState({ projects: [OWNER_PROJECT] as never, loading: false, error: null })
  usePipelinesStore.setState({
    pipelinesByProject: {},
    loadedProjects: new Set<string>(),
    loadingProjects: new Set<string>(),
    runsByPipeline: {},
    runDetail: {},
    runError: {},
    runSignal: {},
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
  document.body.innerHTML = ''
})

describe('PipelinesTab — preview по клику/двойному клику', () => {
  it('одиночный клик открывает пайплайн временной (preview) вкладкой', async () => {
    const container = await renderTab()
    await act(async () => {
      pipelineNode(container).click()
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'pipeline-p1-pl1')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBe(true)
  })

  it('двойной клик открывает пайплайн постоянной вкладкой', async () => {
    const container = await renderTab()
    await act(async () => {
      pipelineNode(container).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'pipeline-p1-pl1')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBeUndefined()
  })
})
