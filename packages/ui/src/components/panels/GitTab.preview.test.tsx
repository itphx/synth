/**
 * GitTab: одиночные клики по «Все изменения», «Индекс», файлу и коммиту
 * открывают временные (preview) вкладки, двойные клики — постоянные.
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

  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getProject: vi.fn(),
  listSshKeys: vi.fn(),
  scanGitRepos: vi.fn(),
  initGitRepo: vi.fn(),
  cloneGitRepo: vi.fn(),
  registerGitRepo: vi.fn(),
  removeGitRepo: vi.fn(),
  fetchGitRepo: vi.fn(),
  deleteEntry: vi.fn(),
  moveEntry: vi.fn(),
  getCommitLog: vi.fn(),
  getCommitDetail: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { LeftPanel } from './LeftPanel'
import { useProjectsStore } from '@/stores/projectsStore'
import { useGitStore } from '@/stores/gitStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const REPO = {
  id: 'r1',
  path: 'vendor/lib',
  name: 'VendorLib',
  url: 'git@example.com:lib.git',
  type: 'ssh' as const,
  defaultBranch: 'main',
  sshKeyId: 'k1',
  lastFetch: '2026-01-01T00:00:00Z',
}

const PROJECT = {
  id: 'p1',
  name: 'Proj',
  owner_id: 'u1',
  members: {},
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: '/ws/p1',
  repos: [REPO],
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

const COMMIT = {
  hash: 'abc123',
  subject: 'Commit msg',
  author: 'A',
  relativeDate: '1d',
}

async function renderGitTab(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <LeftPanel />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  await act(async () => {})
  return container
}

function node(container: HTMLElement, id: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-tree-node="${id}"]`)
  expect(el, `узел ${id}`).not.toBeNull()
  return el!
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
  })
}

async function dblclick(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
}

/** Открыть вкладку кликом или двойным кликом и вернуть её из стора. */
function tabById(id: string) {
  return useUIStore.getState().centerTabs.find((t) => t.id === id)
}

beforeEach(() => {
  vi.clearAllMocks()
  confirmMock.mockResolvedValue(true)
  mocks.getProjects.mockResolvedValue([PROJECT])
  mocks.getProjectsPage.mockImplementation(async () => ({
    projects: [PROJECT] as never[],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  }))
  mocks.getProject.mockResolvedValue(PROJECT)
  mocks.listSshKeys.mockResolvedValue([])
  mocks.getCommitLog.mockResolvedValue({ commits: [COMMIT] })

  useUIStore.setState({
    leftPanelTab: 'git',
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    onlyActiveProject: false,
  })
  useProjectsStore.setState({ projects: [PROJECT] as never, loading: false, error: null })
  useGitStore.setState({
    reposByProject: { p1: [{ path: 'vendor/lib', name: 'VendorLib', isRepo: true }] },
    statusByProject: {
      p1: [
        {
          path: 'vendor/lib',
          branch: 'main',
          files: [{ path: 'src/a.ts', kind: 'modified', staged: true, unstaged: true }],
        },
      ],
    },
    commitsByRepo: {},
    expandedProjects: new Set(['p1']),
    expandedRepos: new Set(['p1::vendor/lib']),
    loading: false,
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

describe('GitTab — preview по клику/двойному клику', () => {
  it('«Все изменения»: клик — preview, двойной клик — постоянная', async () => {
    const container = await renderGitTab()
    const id = 'git-all-changes:p1::vendor/lib'
    await click(node(container, id))
    expect(tabById('git-diff-p1-vendor/lib-')?.preview).toBe(true)

    // Чистое состояние: двойной клик без предварительного клика.
    await act(async () => {
      useUIStore.setState({
        centerTabs: [],
        activeCenterTabId: null,
        centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
      })
    })
    await dblclick(node(container, id))
    const tab = tabById('git-diff-p1-vendor/lib-')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBeUndefined()
  })

  it('«Индекс»: клик — preview', async () => {
    const container = await renderGitTab()
    await click(node(container, 'git-index-changes:p1::vendor/lib'))
    expect(tabById('git-diff-p1-vendor/lib-staged')?.preview).toBe(true)
  })

  it('файл: клик — preview в режиме diff, двойной клик — постоянная', async () => {
    const container = await renderGitTab()
    const id = 'git-change:p1::vendor/lib:src/a.ts'
    await click(node(container, id))
    const previewTab = tabById('file-p1/vendor/lib/src/a.ts')
    expect(previewTab?.preview).toBe(true)
    expect(previewTab?.data.viewMode).toBe('diff')

    await act(async () => {
      useUIStore.setState({
        centerTabs: [],
        activeCenterTabId: null,
        centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
      })
    })
    await dblclick(node(container, id))
    const permanent = tabById('file-p1/vendor/lib/src/a.ts')
    expect(permanent).toBeTruthy()
    expect(permanent!.preview).toBeUndefined()
  })

  it('коммит: клик — preview, двойной клик — постоянная', async () => {
    const container = await renderGitTab()
    const id = 'commit:abc123'
    await click(node(container, id))
    expect(tabById('commit-p1-vendor/lib-abc123')?.preview).toBe(true)

    await act(async () => {
      useUIStore.setState({
        centerTabs: [],
        activeCenterTabId: null,
        centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
      })
    })
    await dblclick(node(container, id))
    const tab = tabById('commit-p1-vendor/lib-abc123')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBeUndefined()
  })
})
