/**
 * Пагинация дерева проектов — **адресная по группам** (репорт владельца).
 *
 * Симптом: «Показать ещё 11» добавляла 4 строки и задевала другие проекты.
 * Причина — глобальная догрузка `GET /sessions?offset=…` **без** `project_id`:
 * страница приносила сессии всех проектов (росли все группы), а текущая
 * получала только попавшее в неё. Поэтому:
 * - глобальной кнопки «Показать ещё сессии» (`load-more-sessions`) больше нет;
 * - догрузка идёт страницами своего проекта (`GET /sessions?project_id=<id>`);
 * - группа «Без проекта» получает свой серверный счёт основных сессий из
 *   страницы `project_id=none` (`main_total`) — бейдж не зависит от пагинации.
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
import { ProjectsTab } from './ProjectsTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Старый проект: его сессии лежат на дальних страницах глобального списка. */
const OLD_PROJECT = 'p-old'
/** Свежий проект: его сессии попадают в первую глобальную страницу. */
const FRESH_PROJECT = 'p-new'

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

/** Строки группы старого проекта «на сервере» и её счёт основных сессий. */
const oldProjectRows = Array.from({ length: 9 }, (_, i) => session(`old${i + 1}`, OLD_PROJECT))
const OLD_MAIN_TOTAL = 16
/** Строки свежего проекта — они и есть первая глобальная страница. */
const freshProjectRows = Array.from({ length: 3 }, (_, i) => session(`new${i + 1}`, FRESH_PROJECT))
/** Сессии без проекта и их серверный счёт основных (`main_total`). */
const noProjectRows = [session('none1', null), session('none2', null)]
const NO_PROJECT_MAIN_TOTAL = 7

/**
 * Ответ `GET /sessions` по параметрам: глобальная страница отдаёт только свежий
 * проект (старый лежит дальше по списку), у каждой группы — своя страница.
 */
function mockScopedSessions() {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const projectId = params?.project_id
    const limit = params?.limit ?? 100
    const offset = params?.offset ?? 0
    const rows =
      projectId === OLD_PROJECT
        ? oldProjectRows
        : projectId === 'none'
          ? noProjectRows
          : projectId === FRESH_PROJECT
            ? freshProjectRows
            : freshProjectRows
    const slice = rows.slice(offset, offset + limit)
    const nextOffset = offset + slice.length < rows.length ? offset + slice.length : null
    const mainTotal =
      projectId === 'none'
        ? NO_PROJECT_MAIN_TOTAL
        : projectId === OLD_PROJECT
          ? OLD_MAIN_TOTAL
          : rows.length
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

function button(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
}

async function click(el: HTMLButtonElement | undefined): Promise<void> {
  expect(el).toBeTruthy()
  await act(async () => {
    el!.click()
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** Строки конкретного проекта в дереве. */
function rowsOf(container: ParentNode, prefix: string): string[] {
  return [...container.querySelectorAll(`[data-tree-node^="session:${prefix}"]`)].map(
    (el) => el.getAttribute('data-tree-node')!,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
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

describe('ProjectsTab — адресная догрузка групп (scope)', () => {
  it('глобальной кнопки «Показать ещё сессии» в дереве нет', async () => {
    mockScopedSessions()

    const container = await renderTree()

    expect(container.querySelector('[data-testid="load-more-sessions"]')).toBeNull()
    // Групповые кнопки при этом на месте.
    expect(container.querySelector('[data-testid="group-show-more"]')).not.toBeNull()
  })

  it('«Показать ещё» в группе старого проекта грузит его страницу, а не глобальную', async () => {
    mockScopedSessions()
    // Раскрытая группа сама догружает свою страницу при маунте (см.
    // `ProjectsTab.group-autoload.test.tsx`). Здесь проверяется именно **клик**,
    // поэтому курсор группы помечен как уже начатый: автодогрузка не срабатывает,
    // а «Показать ещё» тянет страницу с того же места.
    //
    // Список сессий предзаполнен глобальной первой страницей: при пустом сторе
    // панель вызвала бы `loadSessions()`, а он при замене списка сбрасывает
    // `scopes` (инвалидация курсоров групп) — посеянный курсор был бы потерян и
    // группа ушла бы в автодогрузку.
    useSessionsStore.setState({
      sessions: freshProjectRows,
      total: freshProjectRows.length,
      scopes: {
        [OLD_PROJECT]: {
          nextOffset: 0,
          total: OLD_MAIN_TOTAL,
          mainTotal: OLD_MAIN_TOTAL,
          loading: false,
        },
      },
    })

    const container = await renderTree()
    // Старого проекта в первой глобальной странице нет вовсе.
    expect(rowsOf(container, 'old')).toHaveLength(0)
    expect(rowsOf(container, 'new')).toHaveLength(freshProjectRows.length)

    const groups = [...container.querySelectorAll<HTMLElement>('[data-tree-node="group:p-old"]')]
    expect(groups).toHaveLength(1)
    // Бейдж — серверный счёт основных сессий проекта.
    expect(groups[0]!.textContent).toContain(String(OLD_MAIN_TOTAL))
    // Кнопка группы старого проекта обещает его остаток (16 − 0 = 16).
    expect(button(container, '16 more')).toBeTruthy()

    await click(button(container, '16 more'))

    // Запрос — адресный, по проекту (второй вызов: при маунте грузится «Без проекта»).
    const calls = vi.mocked(synthApi.getSessionsPage).mock.calls.map((c) => c[0])
    expect(calls.some((c) => c?.project_id === OLD_PROJECT)).toBe(true)
    // Строки появились только в группе старого проекта.
    expect(rowsOf(container, 'old')).toHaveLength(oldProjectRows.length)
    expect(rowsOf(container, 'new')).toHaveLength(freshProjectRows.length)
    // Стор: своя scope-страница проекта, без глобального курсора.
    expect(useSessionsStore.getState().scopes[OLD_PROJECT]?.nextOffset).toBeNull()
  })

  it('бейдж группы «Без проекта» = main_total из страницы project_id=none', async () => {
    mockScopedSessions()

    const container = await renderTree()

    // При маунте панели грузится адресная страница «без проекта».
    const noneCall = vi.mocked(synthApi.getSessionsPage).mock.calls.find((c) => c[0]?.project_id === 'none')
    expect(noneCall).toBeTruthy()

    const noneGroup = container.querySelector('[data-tree-node="group:__none__"]')!
    // Счёт — серверный (`main_total` = 7), а не число загруженных строк (2).
    expect(noneGroup.textContent).toContain(String(NO_PROJECT_MAIN_TOTAL))
    expect(useSessionsStore.getState().scopes.__none__?.mainTotal).toBe(NO_PROJECT_MAIN_TOTAL)
  })
})
