/**
 * Левая панель: переключение вкладок не перечитывает списки дерева.
 *
 * Вкладки рендерятся по условию (`leftPanelTab === …`), то есть монтируются
 * заново на каждое переключение. До правки каждая вкладка несла свой
 * `useEffect(() => { loadProjects(); loadSessions() })`, и переключение давало
 * новую пару `GET /projects?limit=100` + `GET /sessions?limit=100` — в логе
 * сервиса это выглядело как «дерево не грузится» (списки были O(всей истории)).
 *
 * Теперь загрузка одна — по пустому стору (`useEnsureTreeLists`), данные
 * вкладки берут из стора:
 *  - пустой стор → загрузка происходит (открыл вкладку — вижу данные);
 *  - данные уже есть → ни одного повторного запроса при переключениях.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore/filesStore/gitStore пишет в localStorage,
// useAdaptiveIcons — ResizeObserver; в jsdom этого нет.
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
  if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = () => {}
  }
})

const mocks = vi.hoisted(() => ({
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getProject: vi.fn(),
  getSessions: vi.fn(),
  getSessionsPage: vi.fn(),
  listSshKeys: vi.fn(),
  getFileTree: vi.fn(),
  listDirectory: vi.fn(),
  getGitStatus: vi.fn(),
  getCommitLog: vi.fn(),
  listRepos: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
  notifyMessage: vi.fn(),
  notifyPendingActionSessions: vi.fn(),
}))
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { LeftPanel } from '@/components/panels/LeftPanel'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUIStore } from '@/stores/useUIStore'
import type { ProjectData, SessionData } from '@/lib/api/synthApi'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const P1: ProjectData = {
  id: 'p1',
  name: 'Proj1',
  owner_id: 'u1',
  members: {},
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  // Проект **с** workspace: вкладки Files/Git показывают такие проекты (и это
  // тот самый сценарий «открыл вкладку — вижу данные»), при этом деревья и
  // статусы отдаются моками — тест меряет только списки дерева.
  workspace: '/ws/p1',
  repos: null,
  status_messages: [],
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
}

const S1 = {
  id: 's1',
  name: 'Sess',
  user_id: 'u1',
  owner_id: 'u1',
  project_id: 'p1',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
} as unknown as SessionData

/** Рендер левой панели; `tab` — вкладка, с которой стартуем. */
async function renderPanel(tab: 'projects' | 'files' | 'git' | 'pipelines'): Promise<HTMLElement> {
  useUIStore.setState({ leftPanelTab: tab, centerTabs: [], activeCenterTabId: null })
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
  // Догрузка списков асинхронна (стор → mock API → setState → рендер).
  await act(async () => {})
  await act(async () => {})
  return container
}

/** Переключение вкладки так, как это делает клик по табу левой панели. */
async function switchTab(tab: 'projects' | 'files' | 'git' | 'pipelines'): Promise<void> {
  await act(async () => {
    useUIStore.getState().setLeftPanelTab(tab)
  })
  await act(async () => {})
  await act(async () => {})
}

beforeEach(() => {
  mocks.getProjects.mockResolvedValue([P1])
  mocks.getProjectsPage.mockImplementation(async () => ({
    projects: (await mocks.getProjects()) as never[],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  }))
  mocks.getProject.mockResolvedValue(P1)
  mocks.getSessions.mockResolvedValue([S1])
  mocks.getSessionsPage.mockImplementation(async () => ({
    sessions: (await mocks.getSessions()) as never[],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  }))
  mocks.listSshKeys.mockResolvedValue([])
  mocks.getFileTree.mockResolvedValue({ entries: [] })
  mocks.listDirectory.mockResolvedValue({ entries: [], truncated: false })
  mocks.getGitStatus.mockResolvedValue({ entries: [], truncated: false })
  mocks.getCommitLog.mockResolvedValue({ commits: [], total: 0, offset: 0, limit: 50, next_offset: null })
  mocks.listRepos.mockResolvedValue([])
  // Пустой стор: загрузка должна произойти на первой же вкладке.
  useProjectsStore.setState({ projects: [], total: 0, loading: false, error: null, nextOffset: null })
  useSessionsStore.setState({ sessions: [], total: 0, loading: false, error: null, listProjectId: null, scopes: {} })
  useUIStore.setState({ collapsedProjects: new Set(), onlyActiveProject: false })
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

describe('LeftPanel: списки дерева грузятся один раз', () => {
  /** Запросы общего списка сессий (без `project_id`). */
  const listCalls = (): number =>
    mocks.getSessionsPage.mock.calls.filter((c) => (c[0] as { project_id?: string } | undefined)?.project_id === undefined).length
  /** Запросы адресной страницы группы «Без проекта» (`project_id=none`). */
  const noneScopeCalls = (): number =>
    mocks.getSessionsPage.mock.calls.filter((c) => (c[0] as { project_id?: string } | undefined)?.project_id === 'none').length

  it('пустой стор → загрузка на первой вкладке, переключения не перезапрашивают', async () => {
    const container = await renderPanel('projects')

    // «Открыл вкладку — вижу данные»: загрузка состоялась, проект в дереве.
    // Список — один, плюс адресная страница группы «Без проекта» (её серверный счётчик).
    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(listCalls()).toBe(1)
    expect(noneScopeCalls()).toBe(1)
    expect(container.textContent).toContain('Proj1')

    await switchTab('files')
    await switchTab('git')
    await switchTab('pipelines')
    await switchTab('projects')

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(listCalls()).toBe(1)
    expect(noneScopeCalls()).toBe(1)
  })

  it('первая вкладка — Files: пустой стор тоже грузится (и ровно один раз)', async () => {
    const container = await renderPanel('files')

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(listCalls()).toBe(1)
    // Панель стартует на Files: адресная страница «Без проекта» (её рисует
    // вкладка проектов) ещё не запрашивалась.
    expect(noneScopeCalls()).toBe(0)
    expect(container.textContent).toContain('Proj1')

    await switchTab('projects')

    // Первое открытие вкладки — одна адресная страница для честного бейджа «Без проекта».
    expect(noneScopeCalls()).toBe(1)

    await switchTab('git')
    await switchTab('projects')

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
    expect(listCalls()).toBe(1)
    expect(noneScopeCalls()).toBe(1)
  })

  it('стор уже наполнен → переключения не делают ни одного запроса', async () => {
    useProjectsStore.setState({ projects: [P1], loading: false, error: null })
    // Scope группы «Без проекта» уже загружен (панель открывали раньше) —
    // адресная страница повторно не запрашивается. Страница группы проекта тоже
    // уже грузилась: раскрытая группа догружает её сама при маунте
    // (`GroupNode`, автодогрузка), и здесь проверяется именно отсутствие
    // повторных запросов при переключении вкладок.
    useSessionsStore.setState({
      sessions: [S1],
      loading: false,
      error: null,
      scopes: {
        __none__: { nextOffset: null, total: 0, mainTotal: 0, loading: false },
        p1: { nextOffset: null, total: 1, mainTotal: 1, loading: false },
      },
    })

    const container = await renderPanel('files')

    expect(container.textContent).toContain('Proj1')

    await switchTab('projects')
    await switchTab('git')
    await switchTab('pipelines')

    expect(mocks.getProjectsPage).not.toHaveBeenCalled()
    expect(mocks.getSessionsPage).not.toHaveBeenCalled()
  })
})
