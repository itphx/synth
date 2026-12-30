/**
 * FilesTab: одиночный клик по файлу открывает временную (preview) вкладку,
 * двойной клик — сразу постоянную.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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
  if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
  }
})

const i18nMock = vi.hoisted(() => ({ t: (key: string) => key }))

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: i18nMock.t, locale: 'ru', locales: ['ru'], setLocale: () => {} }),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: { downloadFile: vi.fn(() => '/dl') } }))
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))
vi.mock('@/hooks/useActiveProject', () => ({
  useActiveProject: () => ({ projectId: 'p1', source: 'session' }),
}))

const gitState = vi.hoisted(() => ({
  statusByProject: {} as Record<string, unknown[]>,
  loadStatus: vi.fn(async (_projectId: string, _opts?: { force?: boolean }) => {}),
}))

vi.mock('@/stores/gitStore', () => ({
  useGitStore: Object.assign(
    (selector: (s: typeof gitState) => unknown) => selector(gitState),
    { getState: () => gitState },
  ),
}))

import { FilesTab } from './FilesTab'
import { useUIStore } from '@/stores/useUIStore'
import { useFilesStore } from '@/stores/filesStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderTree(): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<FilesTab />)
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'Project', workspace: '/w' }] as never,
    loadProjects: vi.fn(async () => {}),
  })
  useSessionsStore.setState({ loadSessions: vi.fn(async () => {}) })
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
  })
  useFilesStore.setState({
    treesByProject: {
      p1: [{ name: 'a.txt', path: 'a.txt', isDirectory: false, size: 3, modifiedAt: 0 }],
    },
    expandedProjects: new Set(['p1']),
    expandedDirs: new Set<string>(),
    showHidden: false,
  })
  gitState.statusByProject = {}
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

function fileNode(container: HTMLElement): HTMLElement {
  const node = container.querySelector<HTMLElement>('[data-tree-node="p1::a.txt"]')
  expect(node).not.toBeNull()
  return node!
}

describe('FilesTab — preview по клику/двойному клику', () => {
  it('одиночный клик открывает файл временной (preview) вкладкой', async () => {
    const container = await renderTree()
    await act(async () => {
      fileNode(container).click()
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'file-p1/a.txt')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBe(true)
  })

  it('двойной клик открывает файл постоянной вкладкой', async () => {
    const container = await renderTree()
    await act(async () => {
      fileNode(container).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'file-p1/a.txt')
    expect(tab).toBeTruthy()
    expect(tab!.preview).toBeUndefined()
  })
})
