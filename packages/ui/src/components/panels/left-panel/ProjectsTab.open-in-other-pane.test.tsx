/**
 * PROP-165 (этап 2): «Открыть в соседней колонке» из дерева сессий.
 *
 * Проверяем:
 * - у строки сессии в контекстном меню есть пункт «Открыть в соседней колонке»;
 * - он открывает тот же `chat`-таб (`chat-<sessionId>`), что и обычный клик,
 *   но во второй колонке — первая остаётся со своими вкладками.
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
  if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = () => {}
  }
})

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getSessionsPage: vi.fn(),
      getProjectsPage: vi.fn(),
      getUserSettings: vi.fn(),
    },
  }
})
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { synthApi, type ProjectData, type SessionData } from '@/lib/api/synthApi'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { CENTER_PANE_1, CENTER_PANE_2 } from '@/stores/centerTabs'
import { ProjectsTab } from './ProjectsTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []
const OPEN_IN_OTHER_PANE = enDict['center.moveToPaneRight']

function project(id: string): ProjectData {
  return {
    id,
    name: id,
    owner_id: 'u1',
    members: {},
    description: '',
    current_task: '',
    invariants: '',
    icon: null,
    color: null,
    workspace: null,
    repos: null,
    status_messages: [],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

function session(id: string, extra: Partial<SessionData> = {}): SessionData {
  return {
    id,
    name: id,
    user_id: 'u1',
    owner_id: 'u1',
    project_id: 'p1',
    pending_messages: [],
    status: { blocked: null },
    settings: {},
    sticky_notes: [],
    summarization_pending: false,
    can_summarize: false,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    processor_running: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** Уже открытая вкладка первой колонки — её вторая колонка трогать не должна. */
const EXISTING: CenterTab = {
  id: 'chat-other',
  type: 'chat',
  title: 'Другая',
  data: { sessionId: 'other' },
}

async function renderTree(sessions: SessionData[]): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
    projects: [project('p1')],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  vi.mocked(synthApi.getSessionsPage).mockResolvedValue({
    sessions,
    total: sessions.length,
    offset: 0,
    limit: 100,
    next_offset: null,
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ProjectsTab />
      </I18nProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return container
}

/** Открыть контекстное меню строки сессии (кнопка «⋮» — последняя в строке). */
async function openSessionMenu(container: HTMLElement, sessionId: string): Promise<void> {
  const node = container.querySelector<HTMLElement>(`[data-tree-node="session:${sessionId}"]`)!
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

async function clickMenuItem(label: string): Promise<void> {
  const item = menuItems().find((b) => (b.textContent ?? '').trim() === label)
  expect(item, `пункт меню «${label}» не найден`).toBeTruthy()
  await act(async () => {
    item!.click()
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(synthApi.getUserSettings).mockResolvedValue({
    settings: { pinned_sessions: [], favorite_projects: [], tree_sort_mode: 'updated' },
  })
  useProjectsStore.setState({
    projects: [],
    loading: false,
    error: null,
    total: 0,
    nextOffset: null,
    loadingMore: false,
  })
  useSessionsStore.setState({
    sessions: [],
    total: 0,
    listProjectId: null,
    error: null,
  })
  useNotificationStore.setState({ history: [] })
  useUserSettingsStore.setState({ pinnedSessions: [], favoriteProjects: [], treeSortMode: 'updated' })
  useUIStore.setState({
    collapsedProjects: new Set<string>(),
    centerTabs: [EXISTING],
    activeCenterTabId: EXISTING.id,
    centerPanes: [{ id: CENTER_PANE_1, tabIds: [EXISTING.id], activeTabId: EXISTING.id }],
    activePaneId: CENTER_PANE_1,
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
    selectedProjectId: 'p1',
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

describe('ProjectsTab — «Открыть в соседней колонке» (PROP-165, этап 2)', () => {
  it('сессия открывается во второй колонке той же вкладкой chat-<id>', async () => {
    const container = await renderTree([session('s1')])

    await openSessionMenu(container, 's1')
    expect(menuItems().map((b) => (b.textContent ?? '').trim())).toContain(OPEN_IN_OTHER_PANE)

    await clickMenuItem(OPEN_IN_OTHER_PANE)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: [EXISTING.id], activeTabId: EXISTING.id },
      { id: CENTER_PANE_2, tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('chat-s1')
    // Тот же таб, что и при обычном клике по строке.
    expect(s.centerTabs.find((t) => t.id === 'chat-s1')).toEqual({
      id: 'chat-s1',
      type: 'chat',
      title: 's1',
      data: { sessionId: 's1', projectId: 'p1' },
    })
    // Chat с sessionId снимает выделение проекта (как у обычного открытия).
    expect(s.selectedProjectId).toBeNull()
  })

  it('«Открыть внизу» открывает сессию во второй секции по вертикальной оси', async () => {
    const container = await renderTree([session('s1')])

    await openSessionMenu(container, 's1')
    const openBelow = enDict['center.openBelow']
    expect(menuItems().map((b) => (b.textContent ?? '').trim())).toContain(openBelow)

    await clickMenuItem(openBelow)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: [EXISTING.id], activeTabId: EXISTING.id },
      { id: CENTER_PANE_2, tabIds: ['chat-s1'], activeTabId: 'chat-s1' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.centerPaneAxis).toBe('column')
  })

  it('подписи меню зависят от оси: при column — «вниз» и «внизу»', async () => {
    useUIStore.setState({ centerPaneAxis: 'column' })
    const container = await renderTree([session('s1')])

    await openSessionMenu(container, 's1')
    const labels = menuItems().map((b) => (b.textContent ?? '').trim())
    expect(labels).toContain(enDict['center.moveToPaneDown'])
    expect(labels).toContain(enDict['center.openBelow'])
    expect(labels).not.toContain(enDict['center.moveToPaneRight'])
  })
})
