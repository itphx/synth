/**
 * Автодогрузка страницы **раскрытой** группы проекта (репорт владельца).
 *
 * Симптом (живой инстанс): раскрытая группа проекта показывала только футер
 * «Показать ещё N / все N» и ни одной строки сессии, если сессии этого проекта
 * старше 100 самых свежих сессий инстанса. Причина: дерево строит группы из
 * **глобальной** первой страницы (`GET /sessions?limit=100`), а адресная
 * страница проекта (`loadSessionScope(projectId)`) грузилась только по клику
 * «Показать ещё» — до клика группа выглядела пустой.
 *
 * Решение: раскрытая группа сама тянет свою страницу **один раз** (ref-гард +
 * признак «страница уже грузилась» — `scopeNextOffset !== undefined`), поэтому
 * повторных запросов нет. Свёрнутая группа не грузит ничего (запрос уйдёт при
 * раскрытии), проект без сессий — тоже. Порядок строк не меняется: закреплённые
 * (`pinnedSessions`) остаются выше незакреплённых.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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
import { useUIStore } from '@/stores/useUIStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { ProjectsTab } from './ProjectsTab'
import { MAX_VISIBLE_SESSIONS } from './constants'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Старый проект: его сессии лежат дальше первой глобальной страницы. */
const OLD_PROJECT = 'p-old'
/** Свежий проект: его сессии и есть первая глобальная страница. */
const FRESH_PROJECT = 'p-new'
/** Проект без сессий: грузить нечего. */
const EMPTY_PROJECT = 'p-empty'

/** Строки старого проекта «на сервере» (9) и его серверный счёт основных (16). */
const OLD_MAIN_TOTAL = 16
const oldProjectRows: SessionData[] = Array.from({ length: 9 }, (_, i) =>
  // Разные `updated_at`: порядок незакреплённых — по свежести (old9 самый свежий).
  session(`old${i + 1}`, OLD_PROJECT, `2026-01-0${i + 1}T00:00:00.000Z`),
)
/** Строки свежего проекта — первая глобальная страница. */
const freshProjectRows = Array.from({ length: 3 }, (_, i) => session(`new${i + 1}`, FRESH_PROJECT))

function session(id: string, projectId: string | null, updatedAt = '2026-01-01T00:00:00.000Z'): SessionData {
  return {
    id,
    name: id,
    user_id: 'u1',
    owner_id: 'u1',
    project_id: projectId,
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
    updated_at: updatedAt,
  }
}

function project(id: string, mainSessionCount: number): ProjectData {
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
    main_session_count: mainSessionCount,
  }
}

/**
 * Ответ `GET /sessions`: глобальная страница (без `project_id`) отдаёт только
 * свежий проект, у каждой группы — своя адресная страница.
 */
function mockScopedSessions() {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const projectId = params?.project_id
    const limit = params?.limit ?? 100
    const offset = params?.offset ?? 0
    const rows =
      projectId === OLD_PROJECT
        ? oldProjectRows
        : projectId === FRESH_PROJECT
          ? freshProjectRows
          : projectId === undefined
            ? freshProjectRows
            : []
    const slice = rows.slice(offset, offset + limit)
    const nextOffset = offset + slice.length < rows.length ? offset + slice.length : null
    const mainTotal =
      projectId === OLD_PROJECT ? OLD_MAIN_TOTAL : projectId === EMPTY_PROJECT ? 0 : rows.length
    return {
      sessions: slice,
      total: rows.length,
      main_total: mainTotal,
      offset,
      limit,
      next_offset: nextOffset,
    }
  })
}

/** Запросы адресной страницы конкретной группы. */
function scopeCalls(projectId: string): number {
  return vi
    .mocked(synthApi.getSessionsPage)
    .mock.calls.filter((c) => c[0]?.project_id === projectId).length
}

async function renderTree(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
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

/** Строки конкретного проекта в дереве (в порядке отрисовки). */
function rowsOf(container: ParentNode, prefix: string): string[] {
  return [...container.querySelectorAll(`[data-tree-node^="session:${prefix}"]`)].map(
    (el) => el.getAttribute('data-tree-node')!,
  )
}

/** Раскрыть/свернуть группу так, как это делает клик по стрелке строки. */
async function toggleGroup(projectId: string): Promise<void> {
  await act(async () => {
    useUIStore.getState().toggleProjectCollapse(projectId)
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
    scopes: {},
    listProjectId: null,
  })
  useUserSettingsStore.setState({ pinnedSessions: [], favoriteProjects: [], treeSortMode: 'updated' })
  useUIStore.setState({ collapsedProjects: new Set<string>() })
  vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
    projects: [project(OLD_PROJECT, OLD_MAIN_TOTAL), project(FRESH_PROJECT, freshProjectRows.length)],
    total: 2,
    offset: 0,
    limit: 100,
    next_offset: null,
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

describe('ProjectsTab — автодогрузка страницы раскрытой группы', () => {
  it('раскрытая группа старого проекта сама грузит свою страницу: до 5 строк без клика', async () => {
    mockScopedSessions()

    const container = await renderTree()

    // Адресный запрос ушёл сам — по проекту, без клика по «Показать ещё».
    expect(scopeCalls(OLD_PROJECT)).toBe(1)
    // Строки появились: первая порция группы (5), а не пустая группа с футером.
    expect(rowsOf(container, 'old')).toHaveLength(MAX_VISIBLE_SESSIONS)
    // Свежий проект не тронут: его строки пришли глобальной первой страницей.
    expect(rowsOf(container, 'new')).toHaveLength(freshProjectRows.length)
    // Курсор группы определён — признак «страница грузилась» для повторного входа.
    expect(useSessionsStore.getState().scopes[OLD_PROJECT]?.nextOffset).not.toBeUndefined()
  })

  it('свёрнутая группа запрос не делает; после раскрытия — делает', async () => {
    mockScopedSessions()
    useUIStore.setState({ collapsedProjects: new Set<string>([OLD_PROJECT]) })

    const container = await renderTree()

    // Свёрнутая группа ничего не показывает — страницу не грузим.
    expect(scopeCalls(OLD_PROJECT)).toBe(0)
    expect(rowsOf(container, 'old')).toHaveLength(0)

    await toggleGroup(OLD_PROJECT)

    // Раскрыли — группа догрузила свою страницу и показала первые строки.
    expect(scopeCalls(OLD_PROJECT)).toBe(1)
    expect(rowsOf(container, 'old')).toHaveLength(MAX_VISIBLE_SESSIONS)
  })

  it('повторных запросов нет: один вызов на группу, даже после сворачивания/раскрытия', async () => {
    mockScopedSessions()

    const container = await renderTree()
    expect(scopeCalls(OLD_PROJECT)).toBe(1)

    // Свернули и раскрыли снова: страница группы уже грузилась
    // (`scopeNextOffset` определён) — второго запроса нет.
    await toggleGroup(OLD_PROJECT)
    await toggleGroup(OLD_PROJECT)

    expect(scopeCalls(OLD_PROJECT)).toBe(1)
    expect(rowsOf(container, 'old')).toHaveLength(MAX_VISIBLE_SESSIONS)
  })

  it('закреплённая сессия остаётся выше незакреплённых и после автодогрузки', async () => {
    mockScopedSessions()
    // Закреплена сессия, которая по свежести не первая (свежее всех — old9).
    useUserSettingsStore.setState({ pinnedSessions: ['old7'], favoriteProjects: [], treeSortMode: 'updated' })
    vi.mocked(synthApi.getUserSettings).mockResolvedValue({
      settings: { pinned_sessions: ['old7'], favorite_projects: [], tree_sort_mode: 'updated' },
    })

    const container = await renderTree()

    const rows = rowsOf(container, 'old')
    expect(rows).toHaveLength(MAX_VISIBLE_SESSIONS)
    // Закреплённая — первой, остальные — по свежести (old9, old8, …).
    expect(rows[0]).toBe('session:old7')
    expect(rows[1]).toBe('session:old9')
  })

  it('проект без сессий (main_session_count = 0) — запроса нет', async () => {
    mockScopedSessions()
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [project(EMPTY_PROJECT, 0)],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    const container = await renderTree()

    expect(scopeCalls(EMPTY_PROJECT)).toBe(0)
    expect(rowsOf(container, 'empty')).toHaveLength(0)
  })

  it('группа «Без проекта» не даёт двойного запроса (маунт панели + автодогрузка)', async () => {
    mockScopedSessions()

    await renderTree()

    // Страницу `project_id=none` просит либо автодогрузка группы, либо эффект
    // панели — но не оба: `loadSessionScope` синхронно ставит `loading`, и
    // второй вход становится no-op.
    expect(scopeCalls('none')).toBe(1)
  })
})
