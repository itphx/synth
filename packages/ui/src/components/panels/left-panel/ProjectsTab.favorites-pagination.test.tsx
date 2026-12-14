/**
 * Догрузка сессий в секции «Избранное» (и «Архив») — тот же шов, что в дереве.
 *
 * Симптом (репорт на живом инстансе): у проекта в «Избранном» группа показывала
 * 5 строк и «ещё 5» — потолок ровно 10, кнопки «все N» не было, хотя у проекта
 * 84 основные сессии. В основном дереве тот же проект (та же группа) догружался.
 *
 * Причина: `renderSectionProject` рисовал `GroupNode` **без** адресной догрузки —
 * не передавал `scopeNextOffset`/`scopeLoading`/`onLoadScopePage`. Из-за этого
 * внутри группы `pagesExhausted === true`, `reachableTotal` падал до числа уже
 * загруженных строк, `canShowAll === false`, а «Показать ещё» добавляло только
 * скрытые загруженные строки.
 *
 * Здесь закреплено:
 * 1. «все N» есть в секции «Избранное» и клик реально тянет страницы проекта
 *    (`loadSessionScope`, `GET /sessions?project_id=…`);
 * 2. после догрузки потолок растёт — видимых строк становится больше 10, а не
 *    «залипает» на первой порции;
 * 3. регрессия: группа основного дерева по-прежнему получает догрузку;
 * 4. строки не дублируются: проект виден в двух секциях, но внутри группы
 *    каждый `id` встречается ровно один раз.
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
import { MAX_VISIBLE_SESSIONS, SESSIONS_SHOW_MORE_CHUNK } from './constants'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Избранный проект: у него 84 основные сессии, а в сторе — только первая порция. */
const FAV_PROJECT = 'p-fav'
const FAV_MAIN_TOTAL = 84
/** Размер мок-страницы адресной догрузки (реальный `limit` — 100, здесь меньше). */
const PAGE_SIZE = 10
/** Сколько строк уже лежит в сторе до первой догрузки. */
const LOADED_ROWS = 10
/** Курсор следующей страницы, посеянный в сторе (страница группы уже начиналась). */
const SEEDED_NEXT_OFFSET = LOADED_ROWS

function session(id: string, projectId: string | null): SessionData {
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
    updated_at: '2026-01-01T00:00:00.000Z',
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

/** Все основные сессии проекта «на сервере» — из них собираются страницы. */
const allRows = Array.from({ length: FAV_MAIN_TOTAL }, (_, i) => session(`fav${i + 1}`, FAV_PROJECT))

/**
 * Ответ `GET /sessions`:
 * - глобальная первая страница (без `project_id`) отдаёт только первую порцию строк
 *   (в сторе «загружено 10»), дальше строки живут на адресных страницах группы;
 * - `project_id=<fav>` — страницы группы по `PAGE_SIZE`, `main_total` = серверный счёт;
 * - `project_id=none` — пусто (группы «Без проекта» здесь нет).
 */
function mockScopedSessions() {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const projectId = params?.project_id
    const limit = params?.limit ?? PAGE_SIZE
    if (projectId === undefined) {
      const first = allRows.slice(0, LOADED_ROWS)
      return {
        sessions: first,
        total: FAV_MAIN_TOTAL,
        main_total: FAV_MAIN_TOTAL,
        offset: 0,
        limit,
        next_offset: LOADED_ROWS,
      }
    }
    if (projectId === 'none') {
      return { sessions: [], total: 0, main_total: 0, offset: 0, limit, next_offset: null }
    }
    const offset = params?.offset ?? 0
    const slice = allRows.slice(offset, offset + PAGE_SIZE)
    const nextOffset = offset + slice.length < allRows.length ? offset + slice.length : null
    return {
      sessions: slice,
      total: allRows.length,
      main_total: FAV_MAIN_TOTAL,
      offset,
      limit,
      next_offset: nextOffset,
    }
  })
}

/** Посев стора: первая порция строк + начатый курсор страницы группы. */
function seedStore() {
  useSessionsStore.setState({
    sessions: allRows.slice(0, LOADED_ROWS),
    total: FAV_MAIN_TOTAL,
    scopes: {
      [FAV_PROJECT]: {
        nextOffset: SEEDED_NEXT_OFFSET,
        total: FAV_MAIN_TOTAL,
        mainTotal: FAV_MAIN_TOTAL,
        loading: false,
      },
    },
    listProjectId: null,
  })
}

/**
 * «Избранное» панели грузит при маунте (`loadUserSettings`), поэтому мало
 * положить значения в стор — ответ сервера тоже должен их подтверждать,
 * иначе загрузка затрёт посев пустым списком.
 */
function seedUserSettings(favoriteProjects: string[]) {
  useUserSettingsStore.setState({ pinnedSessions: [], favoriteProjects, treeSortMode: 'updated' })
  vi.mocked(synthApi.getUserSettings).mockResolvedValue({
    settings: { pinned_sessions: [], favorite_projects: favoriteProjects, tree_sort_mode: 'updated' },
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
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return container
}

/**
 * Поддерево группы: `GroupNode` рисует обёртку `<div>` со строкой группы
 * (`TreeNode`) и содержимым (`TreeChildren`). Секций две, поэтому ищем кнопки
 * и строки **внутри** нужной группы, а не по всему дереву.
 */
function groupScope(container: ParentNode, groupId: string): HTMLElement {
  const row = container.querySelector(`[data-tree-node="${groupId}"]`)
  expect(row, `строка группы ${groupId} не нарисована`).not.toBeNull()
  const scope = row!.parentElement as HTMLElement | null
  expect(scope).not.toBeNull()
  return scope!
}

/** Кнопка по `data-testid` внутри поддерева группы. */
function buttonOf(scope: ParentNode, testId: string): HTMLButtonElement | null {
  return scope.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)
}

/** id строк сессий внутри поддерева группы (в порядке отрисовки). */
function rowIds(scope: ParentNode): string[] {
  return [...scope.querySelectorAll('[data-tree-node^="session:"]')].map(
    (el) => el.getAttribute('data-tree-node')!.replace(/^session:/, ''),
  )
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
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
    projects: [project(FAV_PROJECT, FAV_MAIN_TOTAL)],
    total: 1,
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

describe('ProjectsTab — догрузка в секции «Избранное»', () => {
  it('у избранного проекта есть «все 84», и клик тянет страницы его группы', async () => {
    mockScopedSessions()
    seedStore()
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const favorites = groupScope(container, `group:favorites:${FAV_PROJECT}`)

    // Первая порция строк — как и в основном дереве.
    expect(rowIds(favorites)).toHaveLength(MAX_VISIBLE_SESSIONS)
    // Было (баг): «ещё 5» и никакого «все N» — потолок упирался в загруженные 10.
    expect(buttonOf(favorites, 'group-show-all')).not.toBeNull()
    expect(buttonOf(favorites, 'group-show-all')!.textContent).toContain(String(FAV_MAIN_TOTAL))
    // Порция «Показать ещё» считается по остатку серверного счёта, а не по загруженному.
    expect(buttonOf(favorites, 'group-show-more')!.textContent).toContain(
      String(SESSIONS_SHOW_MORE_CHUNK),
    )

    await click(buttonOf(favorites, 'group-show-all'))

    // Догрузка адресная — страницы именно этого проекта (не глобальный список).
    const scopedCalls = vi
      .mocked(synthApi.getSessionsPage)
      .mock.calls.map((c) => c[0])
      .filter((p) => p?.project_id === FAV_PROJECT)
    expect(scopedCalls.length).toBeGreaterThan(0)
    expect(scopedCalls[0]?.offset).toBe(SEEDED_NEXT_OFFSET)
    // Все страницы вычерпаны: курсор закрыт, в сторе — весь серверный состав.
    expect(useSessionsStore.getState().scopes[FAV_PROJECT]?.nextOffset).toBeNull()
    expect(useSessionsStore.getState().sessions).toHaveLength(FAV_MAIN_TOTAL)
    // В секции «Избранное» показаны все 84 строки (потолок больше не 10).
    const shownIds = rowIds(favorites)
    expect(shownIds).toHaveLength(FAV_MAIN_TOTAL)
    // Дублей строк нет: каждая сессия — ровно одна строка группы.
    expect(new Set(shownIds).size).toBe(FAV_MAIN_TOTAL)
  })

  it('после догрузки потолок растёт: видимых строк становится больше первой порции', async () => {
    mockScopedSessions()
    seedStore()
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const favorites = groupScope(container, `group:favorites:${FAV_PROJECT}`)
    expect(rowIds(favorites)).toHaveLength(MAX_VISIBLE_SESSIONS)

    // «Показать ещё 20»: строк не хватает — группа сама догружает свою страницу.
    await click(buttonOf(favorites, 'group-show-more'))

    // До бага потолок оставался на числе загруженных (10): рост прекращался.
    // Теперь порция добавляется вместе с догруженными страницами: 5 + 20 = 25.
    expect(rowIds(favorites)).toHaveLength(MAX_VISIBLE_SESSIONS + SESSIONS_SHOW_MORE_CHUNK)
    expect(rowIds(favorites).length).toBeGreaterThan(LOADED_ROWS)
    // Строки догружены адресно и без дублей.
    const ids = rowIds(favorites)
    expect(new Set(ids).size).toBe(ids.length)
    expect(
      vi.mocked(synthApi.getSessionsPage).mock.calls.some((c) => c[0]?.project_id === FAV_PROJECT),
    ).toBe(true)
  })

  it('регрессия: группа основного дерева догружается так же', async () => {
    mockScopedSessions()
    seedStore()
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const mainTree = groupScope(container, `group:${FAV_PROJECT}`)
    expect(rowIds(mainTree)).toHaveLength(MAX_VISIBLE_SESSIONS)

    await click(buttonOf(mainTree, 'group-show-all'))

    expect(rowIds(mainTree)).toHaveLength(FAV_MAIN_TOTAL)
    expect(useSessionsStore.getState().scopes[FAV_PROJECT]?.nextOffset).toBeNull()
  })

  it('граница: в сторе нет строк проекта — группа всё равно может их догрузить', async () => {
    mockScopedSessions()
    // Стор без строк этого проекта (например, его сессии не попали в первую
    // страницу), но серверный счёт и курсор известны.
    useSessionsStore.setState({
      sessions: [],
      total: FAV_MAIN_TOTAL,
      scopes: {
        [FAV_PROJECT]: { nextOffset: 0, total: FAV_MAIN_TOTAL, mainTotal: FAV_MAIN_TOTAL, loading: false },
      },
      listProjectId: null,
    })
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const favorites = groupScope(container, `group:favorites:${FAV_PROJECT}`)

    // Пустого состояния «нет сессий» нет: остаток известен, значит есть что грузить.
    expect(buttonOf(favorites, 'group-show-all')).not.toBeNull()
    await click(buttonOf(favorites, 'group-show-all'))

    expect(rowIds(favorites)).toHaveLength(FAV_MAIN_TOTAL)
    // Догрузка началась с нуля — первой страницей группы.
    const firstScopedCall = vi
      .mocked(synthApi.getSessionsPage)
      .mock.calls.map((c) => c[0])
      .find((p) => p?.project_id === FAV_PROJECT)
    expect(firstScopedCall?.offset).toBe(0)
  })

  it('граница: страниц больше нет (`next_offset: null`) — «все N» не обещается', async () => {
    mockScopedSessions()
    useSessionsStore.setState({
      sessions: allRows.slice(0, LOADED_ROWS),
      total: LOADED_ROWS,
      scopes: {
        [FAV_PROJECT]: { nextOffset: null, total: LOADED_ROWS, mainTotal: LOADED_ROWS, loading: false },
      },
      listProjectId: null,
    })
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const favorites = groupScope(container, `group:favorites:${FAV_PROJECT}`)

    // Обещать нечего: показываем только загруженное, лишних страниц не тянем.
    expect(buttonOf(favorites, 'group-show-all')).toBeNull()
    const callsBefore = vi.mocked(synthApi.getSessionsPage).mock.calls.length

    await click(buttonOf(favorites, 'group-show-more'))

    expect(rowIds(favorites)).toHaveLength(LOADED_ROWS)
    expect(vi.mocked(synthApi.getSessionsPage).mock.calls.length).toBe(callsBefore)
  })

  it('один и тот же проект в двух секциях не даёт дублей строк внутри группы', async () => {
    mockScopedSessions()
    seedStore()
    seedUserSettings([FAV_PROJECT])

    const container = await renderTree()
    const favorites = groupScope(container, `group:favorites:${FAV_PROJECT}`)
    const mainTree = groupScope(container, `group:${FAV_PROJECT}`)

    // Скелет строк общий: `sessionsByProject[project.id]` собирается с
    // дедупликацией по `id`, а страницы группы стор мёржит по `id`
    // (`loadSessionScope` → `byId`). `GroupNode` получает уже готовый список,
    // поэтому в пределах группы каждый id — один раз, до и после догрузки.
    for (const scope of [favorites, mainTree]) {
      const ids = rowIds(scope)
      expect(ids).toHaveLength(MAX_VISIBLE_SESSIONS)
      expect(new Set(ids).size).toBe(ids.length)
    }

    // Раскрываем «всё» в «Избранном»: строки приходят в общий стор, но в каждой
    // группе остаётся по одному экземпляру на сессию.
    await click(buttonOf(favorites, 'group-show-all'))

    const favIds = rowIds(favorites)
    expect(favIds).toHaveLength(FAV_MAIN_TOTAL)
    expect(new Set(favIds).size).toBe(FAV_MAIN_TOTAL)
    // Основное дерево показывает прежнюю порцию (своё локальное состояние
    // «сколько показано») — тоже без повторов.
    const mainIds = rowIds(mainTree)
    expect(mainIds).toHaveLength(MAX_VISIBLE_SESSIONS)
    expect(new Set(mainIds).size).toBe(mainIds.length)
    // Состав строк — тот же проект, а не «вторая копия» списка.
    expect(mainIds.every((id) => favIds.includes(id))).toBe(true)
  })
})

describe('ProjectsTab — догрузка в секции «Архив»', () => {
  it('у архивного проекта тоже есть «все N» (пропы единообразны)', async () => {
    mockScopedSessions()
    seedStore()
    seedUserSettings([])
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [
        {
          ...project('p-arch', FAV_MAIN_TOTAL),
          archived_at: '2026-02-01T00:00:00.000Z',
          main_session_count: FAV_MAIN_TOTAL,
        },
      ],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    // Строки архивного проекта — тот же состав, что отдаёт мок адресной страницы.
    useSessionsStore.setState({
      sessions: allRows
        .slice(0, LOADED_ROWS)
        .map((s) => ({ ...s, project_id: 'p-arch', archived_at: '2026-02-01T00:00:00.000Z' })),
      total: FAV_MAIN_TOTAL,
      scopes: {
        'p-arch': {
          nextOffset: SEEDED_NEXT_OFFSET,
          total: FAV_MAIN_TOTAL,
          mainTotal: FAV_MAIN_TOTAL,
          loading: false,
        },
      },
      listProjectId: null,
    })

    const container = await renderTree()
    // Секция «Архив» свёрнута по умолчанию — раскрываем её и группу проекта.
    await click(container.querySelector('[data-tree-node="group:archive"] span'))
    await click(container.querySelector('[data-tree-node="group:archive:p-arch"] span'))

    const scope = groupScope(container, 'group:archive:p-arch')
    expect(buttonOf(scope, 'group-show-all')).not.toBeNull()
  })
})
