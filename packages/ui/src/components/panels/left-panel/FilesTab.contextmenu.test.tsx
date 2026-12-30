/**
 * FilesTab: контекстное меню строки проекта («Новый файл» / «Новая папка» /
 * «Загрузить файл» — тот же набор, что у кнопок-действий строки; ПКМ, долгий
 * тап, Shift+F10), а также строки-заголовки «Другие проекты» — без меню и без
 * пустой «заготовки» на ПКМ.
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

/** Активный проект (хук `useActiveProject`): переключаем по тесту. */
const activeProjectState = vi.hoisted(() => ({
  projectId: 'p1' as string | null,
  source: 'session' as string | null,
}))

vi.mock('@/hooks/useActiveProject', () => ({
  useActiveProject: () => ({
    projectId: activeProjectState.projectId,
    source: activeProjectState.source,
  }),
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
import { useUIStore, OTHER_PROJECTS_COLLAPSE_KEY } from '@/stores/useUIStore'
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

function projectRow(container: HTMLElement, projectId: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(`[data-tree-node="file-project:${projectId}"]`)
  expect(node, `строка проекта ${projectId}`).not.toBeNull()
  return node!
}

function queryMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="tree-node-menu"]')
}

function menuLabels(menu: HTMLElement): string[] {
  return [...menu.querySelectorAll('[role="menuitem"]')].map((b) => (b.textContent ?? '').trim())
}

async function contextMenuOn(el: HTMLElement, clientX = 130, clientY = 75): Promise<MouseEvent> {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
  })
  await act(async () => {
    el.dispatchEvent(event)
  })
  return event
}

function touchPointer(type: string, init: { clientX?: number; clientY?: number } = {}): Event {
  const base = {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: 0,
  }
  if (typeof PointerEvent !== 'undefined') {
    return new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'touch' })
  }
  const event = new MouseEvent(type, base)
  Object.defineProperty(event, 'pointerId', { value: 1 })
  Object.defineProperty(event, 'pointerType', { value: 'touch' })
  return event
}

beforeEach(() => {
  vi.clearAllMocks()
  activeProjectState.projectId = 'p1'
  activeProjectState.source = 'session'
  useProjectsStore.setState({
    projects: [
      { id: 'p1', name: 'Project', workspace: '/w' },
      { id: 'p2', name: 'Other', workspace: '/w2' },
    ] as never,
    loadProjects: vi.fn(async () => {}),
  })
  useSessionsStore.setState({ loadSessions: vi.fn(async () => {}) })
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    collapsedProjects: new Set<string>(),
    onlyActiveProject: false,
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

describe('FilesTab — контекстное меню строки проекта', () => {
  it('ПКМ открывает меню в точке события: «Новый файл», «Новая папка», «Загрузить файл»', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p1')

    const event = await contextMenuOn(row, 130, 75)

    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('130px')
    expect(menu!.style.top).toBe('75px')
    expect(menu!.getAttribute('aria-label')).toBe('common.moreActions')
    expect(menuLabels(menu!)).toEqual(['files.newFile', 'file.newFolder', 'file.upload'])
  })

  it('клик по «Новый файл» открывает поповер имени файла', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p1')
    await contextMenuOn(row)

    const item = [...queryMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (b) => b.textContent === 'files.newFile',
    )!
    await act(async () => {
      item.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(queryMenu()).toBeNull()
    expect(document.body.querySelector('input[placeholder="file.fileName"]')).not.toBeNull()
  })

  it('клик по «Новая папка» открывает поповер имени папки', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p1')
    await contextMenuOn(row)

    const item = [...queryMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (b) => b.textContent === 'file.newFolder',
    )!
    await act(async () => {
      item.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(document.body.querySelector('input[placeholder="file.folderName"]')).not.toBeNull()
  })

  it('клик по «Загрузить файл» запускает выбор файла (скрытый input)', async () => {
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {})
    try {
      const container = await renderTree()
      const row = projectRow(container, 'p1')
      await contextMenuOn(row)

      const item = [...queryMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (b) => b.textContent === 'file.upload',
      )!
      await act(async () => {
        item.click()
      })

      expect(clickSpy).toHaveBeenCalledTimes(1)
      const input = clickSpy.mock.instances[0] as unknown as HTMLInputElement
      expect(input.type).toBe('file')
    } finally {
      clickSpy.mockRestore()
    }
  })

  it('Shift+F10 на строке проекта открывает меню у строки', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p1')
    row.getBoundingClientRect = () =>
      ({
        left: 40,
        top: 20,
        right: 140,
        bottom: 60,
        width: 100,
        height: 40,
        x: 40,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect

    const event = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      row.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('48px')
    expect(menu!.style.top).toBe('64px')
    expect(menuLabels(menu!)).toEqual(['files.newFile', 'file.newFolder', 'file.upload'])
  })

  it('долгий тап по строке проекта открывает меню', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p1')

    vi.useFakeTimers()
    try {
      await act(async () => {
        row.dispatchEvent(touchPointer('pointerdown', { clientX: 64, clientY: 48 }))
      })
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const menu = queryMenu()
      expect(menu).not.toBeNull()
      expect(menu!.style.left).toBe('64px')
      expect(menu!.style.top).toBe('48px')
    } finally {
      vi.useRealTimers()
    }
  })

  it('строка проекта в «Другие проекты» тоже открывает меню', async () => {
    const container = await renderTree()
    const row = projectRow(container, 'p2')

    const event = await contextMenuOn(row, 50, 60)

    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menuLabels(menu!)).toEqual(['files.newFile', 'file.newFolder', 'file.upload'])
  })

  it('фоллбек без текущего проекта: строка проекта открывает меню', async () => {
    activeProjectState.projectId = null
    activeProjectState.source = 'session'
    const container = await renderTree()
    const row = projectRow(container, 'p1')

    const event = await contextMenuOn(row, 15, 25)

    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menuLabels(menu!)).toEqual(['files.newFile', 'file.newFolder', 'file.upload'])
  })
})

describe('FilesTab — заголовок «Другие проекты» без контекстного меню', () => {
  it('ПКМ по строке-заголовку не даёт пустой «заготовки» меню', async () => {
    const container = await renderTree()
    const header = container.querySelector<HTMLElement>(
      `[data-tree-node="group:${OTHER_PROJECTS_COLLAPSE_KEY}"]`,
    )
    expect(header, 'строка-заголовок «Другие проекты»').not.toBeNull()

    const event = await contextMenuOn(header!, 20, 30)

    // Наше меню не открыто (ни рамки `CursorMenu`, ни `tree-node-menu`).
    expect(document.querySelector('[data-cursor-menu]')).toBeNull()
    expect(queryMenu()).toBeNull()
    // И сама строка-заголовок не имеет пунктов меню (у неё нет ни действий, ни contextItems).
    expect(header!.querySelector('button')).toBeNull()
    void event
  })
})
