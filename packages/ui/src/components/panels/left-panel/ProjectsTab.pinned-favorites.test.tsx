/**
 * PROP-154 (Ф2): закреплённые сессии и избранные проекты вне глобальной первой
 * страницы (`limit=100`) + регресс Synth ADD (пустая группа без кнопок).
 *
 * Дерево строится из глобальной первой страницы списков, поэтому:
 * - закреплённая сессия старше первой сотни в стор не попадала — её не было
 *   первой строкой группы. Теперь `loadPinnedSessions()` (`GET /sessions?pinned=true`)
 *   догружает её и сортировка ставит её выше остальных;
 * - избранный проект вне первой страницы проектов — не попадал в секцию
 *   «Избранное» (`loadFavoriteProjects()` → `GET /projects?favorite=true`);
 * - после замены списка `loadSessions()` курсоры групп (`scopes`) сбрасываются
 *   (иначе группа Synth ADD с `nextOffset: null` считала себя исчерпанной и
 *   оставалась пустой без кнопок) — группа заново автодогружает свою страницу.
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

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Старый проект: его строки приходят только адресной страницей группы. */
const OLD_PROJECT = 'p-old'
/** Свежий проект: его строки и есть глобальная первая страница. */
const FRESH_PROJECT = 'p-new'
/** «Synth ADD» — группа с 0 строк в глобальной странице и одной основной сессией. */
const ADD_PROJECT = 'p-add'
/** Избранный проект вне первой страницы списка проектов. */
const FAV_PROJECT = 'p-fav'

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

const freshRows = [session('new1', FRESH_PROJECT), session('new2', FRESH_PROJECT)]
const oldRows = Array.from({ length: 8 }, (_, i) =>
  session(`old${i + 1}`, OLD_PROJECT, `2026-01-0${i + 1}T00:00:00.000Z`),
)
/** Закреплённая сессия старого проекта: в адресную страницу группы не входит. */
const pinnedOld = session('pinOld', OLD_PROJECT, '2025-01-01T00:00:00.000Z')
const addRows = [session('add1', ADD_PROJECT)]

function mockSessions() {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const limit = params?.limit ?? 100
    const offset = params?.offset ?? 0
    if (params?.pinned === true) {
      return {
        sessions: [pinnedOld],
        total: 1,
        main_total: 1,
        offset: 0,
        limit: 1,
        next_offset: null,
      }
    }
    const rows =
      params?.project_id === OLD_PROJECT
        ? oldRows
        : params?.project_id === ADD_PROJECT
          ? addRows
          : params?.project_id === undefined
            ? freshRows
            : []
    const slice = rows.slice(offset, offset + limit)
    return {
      sessions: slice,
      total: rows.length,
      main_total: rows.length,
      offset,
      limit,
      next_offset: offset + slice.length < rows.length ? offset + slice.length : null,
    }
  })
}

function mockProjects() {
  vi.mocked(synthApi.getProjectsPage).mockImplementation(async (params) => {
    if (params?.favorite === true) {
      return {
        projects: [project(FAV_PROJECT, 0)],
        total: 1,
        offset: 0,
        limit: 100,
        next_offset: null,
      }
    }
    return {
      projects: [
        project(OLD_PROJECT, oldRows.length + 1),
        project(FRESH_PROJECT, freshRows.length),
        project(ADD_PROJECT, addRows.length),
      ],
      total: 3,
      offset: 0,
      limit: 100,
      next_offset: null,
    }
  })
}

function callsOf(projectId: string): number {
  return vi
    .mocked(synthApi.getSessionsPage)
    .mock.calls.filter((c) => c[0]?.project_id === projectId).length
}

function rowsOf(container: ParentNode, prefix: string): string[] {
  return [...container.querySelectorAll(`[data-tree-node^="session:${prefix}"]`)].map(
    (el) => el.getAttribute('data-tree-node')!,
  )
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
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
  await flush()
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mockSessions()
  mockProjects()
  vi.mocked(synthApi.getUserSettings).mockResolvedValue({
    settings: {
      pinned_sessions: [pinnedOld.id],
      favorite_projects: [FAV_PROJECT],
      tree_sort_mode: 'updated',
    },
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

describe('ProjectsTab — закреплённые сессии и избранные проекты вне первой страницы', () => {
  it('закреплённая сессия вне глобальной страницы встаёт первой строкой своей группы', async () => {
    const container = await renderTree()

    // Запрос закреплённых ушёл (`GET /sessions?pinned=true`).
    const pinnedCalls = vi
      .mocked(synthApi.getSessionsPage)
      .mock.calls.filter((c) => c[0]?.pinned === true)
    expect(pinnedCalls.length).toBeGreaterThanOrEqual(1)

    const rows = [...container.querySelectorAll('[data-tree-node^="session:"]')]
      .map((el) => el.getAttribute('data-tree-node')!)
      .filter((id) => id === 'session:pinOld' || id.startsWith('session:old'))
    // Закреплённая — первой (она старше остальных по updated_at и в адресную
    // страницу группы не входит), остальные — по свежести.
    expect(rows[0]).toBe('session:pinOld')
    expect(rows[1]).toBe('session:old8')
  })

  it('избранный проект вне первой страницы виден в секции «Избранное»', async () => {
    const container = await renderTree()

    const favoriteCall = vi
      .mocked(synthApi.getProjectsPage)
      .mock.calls.find((c) => c[0]?.favorite === true)
    expect(favoriteCall).toBeTruthy()
    // Секция «Избранное» содержит группу избранного проекта.
    const group = container.querySelector(`[data-tree-node="group:favorites:${FAV_PROJECT}"]`)
    expect(group).not.toBeNull()
    // И нет бесконечного цикла: повторный запрос избранного не крутится.
    const count = vi.mocked(synthApi.getProjectsPage).mock.calls.length
    await flush()
    await flush()
    expect(vi.mocked(synthApi.getProjectsPage).mock.calls.length).toBe(count)
  })

  it('регресс Synth ADD: после замены списка (`loadSessions`) группа снова показывает строку', async () => {
    const container = await renderTree()

    // До замены списка: автодогрузка принесла строку группы (одна основная сессия).
    expect(rowsOf(container, 'add')).toHaveLength(1)
    expect(callsOf(ADD_PROJECT)).toBe(1)
    expect(useSessionsStore.getState().scopes[ADD_PROJECT]?.nextOffset).toBeNull()

    // Реконнект/обновление дерева: глобальная первая страница заменяет список
    // (строк Synth ADD в ней нет) и сбрасывает курсоры групп.
    await act(async () => {
      await useSessionsStore.getState().loadSessions()
    })
    await flush()
    await flush()

    // Курсоры сброшены, группа заново автодогрузила свою страницу — строка на месте.
    expect(callsOf(ADD_PROJECT)).toBe(2)
    expect(rowsOf(container, 'add')).toHaveLength(1)
    expect(useSessionsStore.getState().scopes[ADD_PROJECT]?.nextOffset).toBeNull()
  })
})
