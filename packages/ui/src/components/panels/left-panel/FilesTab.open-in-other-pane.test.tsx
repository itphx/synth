/**
 * PROP-165 (этап 2): «Открыть в соседней колонке» из дерева файлов.
 *
 * Проверяем:
 * - у файла в контекстном меню есть пункт «Открыть в соседней колонке»;
 * - он открывает ту же вкладку `file-viewer` (`file-<project>/<path>`), что и
 *   обычный клик, но во второй колонке (первая не тронута);
 * - у каталога такого пункта нет (каталог — не вкладка).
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

const mocks = vi.hoisted(() => ({
  downloadFile: vi.fn(() => '/api/v2/fs/download'),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: { downloadFile: mocks.downloadFile } }))

vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))
vi.mock('@/hooks/useActiveProject', () => ({
  useActiveProject: () => ({ projectId: 'p1', source: 'session' }),
}))

/** Стор Git: снимок статуса и приёмник вызовов поллинга. */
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
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useFilesStore } from '@/stores/filesStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { CENTER_PANE_1, CENTER_PANE_2 } from '@/stores/centerTabs'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const OPEN_IN_OTHER_PANE = 'center.moveToPaneRight'
const OPEN_BELOW = 'center.openBelow'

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

/** Открыть контекстное меню узла дерева (кнопка «⋮» — последняя в строке). */
async function openNodeMenu(container: HTMLElement, nodeId: string): Promise<void> {
  const node = container.querySelector<HTMLElement>(`[data-tree-node="${nodeId}"]`)!
  const buttons = node.querySelectorAll('button')
  await act(async () => {
    ;(buttons[buttons.length - 1] as HTMLButtonElement).click()
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** Пункты открытого меню (портал — в `document.body`). */
function menuItems(): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"], button')]
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'Project', workspace: '/w' }] as never,
    loadProjects: vi.fn(async () => {}),
  })
  useSessionsStore.setState({ loadSessions: vi.fn(async () => {}) })
  useUIStore.setState({
    centerTabs: [fileTab('file-p1/existing.txt')],
    activeCenterTabId: 'file-p1/existing.txt',
    centerPanes: [{ id: CENTER_PANE_1, tabIds: ['file-p1/existing.txt'], activeTabId: 'file-p1/existing.txt' }],
    activePaneId: CENTER_PANE_1,
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
  })
  useFilesStore.setState({
    treesByProject: {
      p1: [
        { name: 'a.txt', path: 'a.txt', isDirectory: false, size: 3, modifiedAt: 0 },
        { name: 'dir', path: 'dir', isDirectory: true, size: 0, modifiedAt: 0 },
      ],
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

/** Вкладка существующего файла — чтобы в первой колонке было что оставить. */
function fileTab(id: string): CenterTab {
  return {
    id,
    type: 'file-viewer',
    title: 'existing.txt',
    data: { projectId: 'p1', filePath: 'existing.txt' },
  }
}

describe('FilesTab — «Открыть в соседней колонке» (PROP-165, этап 2)', () => {
  it('у файла есть пункт, он открывает ту же вкладку во второй колонке', async () => {
    const container = await renderTree()

    await openNodeMenu(container, 'p1::a.txt')
    expect(menuItems().map((b) => (b.textContent ?? '').trim())).toContain(OPEN_IN_OTHER_PANE)

    const item = menuItems().find((b) => (b.textContent ?? '').trim() === OPEN_IN_OTHER_PANE)!
    await act(async () => {
      item.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const s = useUIStore.getState()
    // Первая колонка не тронута, вкладка файла — во второй (и активна).
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['file-p1/existing.txt'], activeTabId: 'file-p1/existing.txt' },
      { id: CENTER_PANE_2, tabIds: ['file-p1/a.txt'], activeTabId: 'file-p1/a.txt' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('file-p1/a.txt')
    // Та же вкладка, что и при обычном клике: id/title/data совпадают.
    expect(s.centerTabs.find((t) => t.id === 'file-p1/a.txt')).toEqual({
      id: 'file-p1/a.txt',
      type: 'file-viewer',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt' },
    })
  })

  it('у каталога пункта «Открыть в соседней колонке» нет', async () => {
    const container = await renderTree()

    await openNodeMenu(container, 'p1::dir')

    const labels = menuItems().map((b) => (b.textContent ?? '').trim())
    expect(labels).toContain('file.move')
    expect(labels).not.toContain(OPEN_IN_OTHER_PANE)
    expect(labels).not.toContain(OPEN_BELOW)
  })

  it('«Открыть внизу» открывает файл во второй секции по вертикальной оси', async () => {
    const container = await renderTree()

    await openNodeMenu(container, 'p1::a.txt')
    expect(menuItems().map((b) => (b.textContent ?? '').trim())).toContain(OPEN_BELOW)

    const item = menuItems().find((b) => (b.textContent ?? '').trim() === OPEN_BELOW)!
    await act(async () => {
      item.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['file-p1/existing.txt'], activeTabId: 'file-p1/existing.txt' },
      { id: CENTER_PANE_2, tabIds: ['file-p1/a.txt'], activeTabId: 'file-p1/a.txt' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.centerPaneAxis).toBe('column')
  })
})
