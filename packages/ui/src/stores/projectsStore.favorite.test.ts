/**
 * PROP-154 (Ф2): избранные проекты вне первой страницы списка (`limit=100`).
 *
 * `loadFavoriteProjects()` тянет `GET /projects?favorite=true` и **смешивает**
 * записи по `id` в сторе (`mergeProjectSummary`, новые — в конец); `total` и
 * `nextOffset` не меняет. `loadProjects()` вызывает догрузку, когда список
 * «Избранного» не пуст. Ошибки — тихие.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ProjectData } from '@/lib/api/synthApi'

// persist (zustand) захватывает localStorage при импорте useUIStore, а Node/vitest
// без --localstorage-file его не даёт — ставим заглушку до импорта стора.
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
  getProject: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  publishProject: vi.fn(),
  forkRemoteProject: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn(async () => true) }))

import { useProjectsStore } from './projectsStore'
import { useUserSettingsStore } from './userSettingsStore'

function project(id: string, extra: Partial<ProjectData> = {}): ProjectData {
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
    ...extra,
  }
}

function page(projects: ProjectData[], nextOffset: number | null = null, total = projects.length) {
  return { projects, total, offset: 0, limit: 100, next_offset: nextOffset }
}

const PLAN = {
  version: 2,
  updatedAt: '2026-01-01T00:00:00.000Z',
  columns: [{ id: 'c1', name: 'Backlog', order: 0 }],
  items: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  useUserSettingsStore.setState({ pinnedSessions: [], favoriteProjects: [], treeSortMode: 'updated' })
  useProjectsStore.setState({
    projects: [],
    loading: false,
    error: null,
    total: 0,
    nextOffset: null,
    loadingMore: false,
  })
})

describe('projectsStore.loadFavoriteProjects', () => {
  it('запрашивает favorite=true и смешивает записи по id (новые — в конец)', async () => {
    const loaded = project('p1', { name: 'Загруженный', plan: PLAN })
    useProjectsStore.setState({ projects: [loaded], total: 250, nextOffset: 100 })
    mocks.getProjectsPage.mockResolvedValue(
      page([project('p1', { name: 'Избранный (свежий)' }), project('p-fav', { name: 'Избранный вне страницы' })]),
    )

    await useProjectsStore.getState().loadFavoriteProjects()

    expect(mocks.getProjectsPage).toHaveBeenLastCalledWith({ favorite: true, include_archived: true })
    const state = useProjectsStore.getState()
    expect(state.projects.map((p) => p.id)).toEqual(['p1', 'p-fav'])
    expect(state.projects.find((p) => p.id === 'p1')!.name).toBe('Избранный (свежий)')
    // План уже загруженной детали сводка не затирает (`mergeProjectSummary`).
    expect(state.projects.find((p) => p.id === 'p1')!.plan).toEqual(PLAN)
    // Пагинация списка не тронута: это дополнение, а не страница.
    expect(state.total).toBe(250)
    expect(state.nextOffset).toBe(100)
  })

  it('ошибка тихая — стор и error не портятся', async () => {
    useProjectsStore.setState({ projects: [project('p1')], total: 1, error: null })
    mocks.getProjectsPage.mockRejectedValue(new Error('сеть'))

    await expect(useProjectsStore.getState().loadFavoriteProjects()).resolves.toBeUndefined()

    const state = useProjectsStore.getState()
    expect(state.projects.map((p) => p.id)).toEqual(['p1'])
    expect(state.error).toBeNull()
  })

  it('loadProjects с непустым «Избранным» догружает избранные проекты', async () => {
    useUserSettingsStore.setState({ favoriteProjects: ['p-fav'], pinnedSessions: [], treeSortMode: 'updated' })
    mocks.getProjectsPage.mockImplementation(async (params?: { favorite?: boolean }) => {
      if (params?.favorite === true) return page([project('p-fav', { name: 'Избранный вне страницы' })])
      return page([project('p1')], null, 1)
    })

    await useProjectsStore.getState().loadProjects()

    expect(mocks.getProjectsPage).toHaveBeenCalledWith({ favorite: true, include_archived: true })
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p1', 'p-fav'])
  })

  it('loadProjects без «Избранного» не делает лишнего запроса favorite', async () => {
    mocks.getProjectsPage.mockResolvedValue(page([project('p1')], null, 1))

    await useProjectsStore.getState().loadProjects()

    expect(mocks.getProjectsPage).toHaveBeenCalledTimes(1)
  })
})
