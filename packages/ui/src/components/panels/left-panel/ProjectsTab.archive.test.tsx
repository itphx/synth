/**
 * PROP-154 (ревизия владельца): «Избранное» и «Архив» — секции ТОЛЬКО для
 * проектов, сессии живут строками внутри групп своих проектов.
 *
 * Что здесь закреплено:
 * - архивный состав приходит **тем же** списком сессий (`include_archived`),
 *   отдельного запроса архива и второй копии данных в сторе нет;
 * - архивный проект виден только в секции «Архив», но раскрывается группой со
 *   своими сессиями (у строки — бейдж «архив»);
 * - архивная сессия живого проекта остаётся в его группе с бейджем «архив»;
 * - «Избранное» = только избранные проекты: закреплённая сессия не выносится в
 *   отдельный список, а стоит первой строкой своей группы.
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

function session(id: string, extra: Partial<SessionData> = {}): SessionData {
  return {
    id,
    name: id,
    user_id: 'u1',
    owner_id: 'u1',
    project_id: null,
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

/** Ответ `GET /sessions`: список с `include_archived` отдаёт активные и архивные разом. */
function mockSessions(list: SessionData[]) {
  vi.mocked(synthApi.getSessionsPage).mockResolvedValue({
    sessions: list,
    total: list.length,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
}

function mockProjects(list: ProjectData[]) {
  vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
    projects: list,
    total: list.length,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
}

/**
 * «Избранное» панели грузит при маунте (`loadUserSettings`), поэтому мало
 * положить значения в стор — ответ сервера тоже должен их подтверждать,
 * иначе загрузка затрёт посев пустым списком.
 */
function seedUserSettings(pinnedSessions: string[], favoriteProjects: string[]) {
  useUserSettingsStore.setState({ pinnedSessions, favoriteProjects, treeSortMode: 'updated' })
  vi.mocked(synthApi.getUserSettings).mockResolvedValue({
    settings: {
      pinned_sessions: pinnedSessions,
      favorite_projects: favoriteProjects,
      tree_sort_mode: 'updated',
    },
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

const nodeFor = (container: ParentNode, id: string) =>
  container.querySelector(`[data-tree-node="${id}"]`)

/** Строки сессий в порядке отрисовки (секция «Избранное» идёт раньше дерева). */
function sessionRows(container: ParentNode): string[] {
  return [...container.querySelectorAll('[data-tree-node^="session:"]')].map(
    (el) => el.getAttribute('data-tree-node')!,
  )
}

/** Раскрыть/свернуть строку группы: клик по стрелке (строка группы не кликабельна). */
async function toggleGroup(container: ParentNode, groupId: string) {
  const row = nodeFor(container, groupId)
  expect(row).not.toBeNull()
  const arrow = row!.querySelector('span')
  await act(async () => {
    arrow!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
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

describe('ProjectsTab — единый список сессий с архивными', () => {
  it('список сессий запрашивается с include_archived=true (второго запроса архива нет)', async () => {
    mockProjects([])
    mockSessions([])

    await renderTree()

    expect(synthApi.getSessionsPage).toHaveBeenCalledWith({
      project_id: undefined,
      include_archived: true,
      limit: 100,
    })
    // Запросов ровно два: общий список и адресная страница группы «Без проекта»
    // (`project_id=none` — нужна для её серверного счётчика); второго запроса
    // архива нет ни в одном из них.
    const calls = vi.mocked(synthApi.getSessionsPage).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls.filter((c) => c[0]?.project_id === undefined)).toHaveLength(1)
    expect(calls.every((c) => c[0]?.include_archived === true)).toBe(true)
  })
})

describe('ProjectsTab — архив проектов', () => {
  it('архивный проект — только в секции «Архив», но раскрывается группой со своими сессиями', async () => {
    mockProjects([
      project('p-active'),
      project('p-archived', { archived_at: '2026-02-01T00:00:00.000Z', main_session_count: 1 }),
    ])
    mockSessions([
      session('s-archived', {
        project_id: 'p-archived',
        archived_at: '2026-02-01T00:00:00.000Z',
      }),
    ])

    const container = await renderTree()

    // Дерево: активный проект есть, архивный — нет.
    expect(nodeFor(container, 'group:p-active')).not.toBeNull()
    expect(nodeFor(container, 'group:p-archived')).toBeNull()
    // Секция «Архив» нарисована свёрнутой — строк проекта внутри нет.
    expect(nodeFor(container, 'group:archive')).not.toBeNull()
    expect(nodeFor(container, 'group:archive:p-archived')).toBeNull()
    expect(container.querySelector('[data-testid="project-archive-badge"]')).toBeNull()

    await toggleGroup(container, 'group:archive')

    // После раскрытия — архивный проект с бейджем, единственным экземпляром.
    expect(container.querySelectorAll('[data-testid="project-archive-badge"]')).toHaveLength(1)
    // Группа внутри секции свёрнута по умолчанию (решение владельца).
    expect(nodeFor(container, 'session:s-archived')).toBeNull()

    await toggleGroup(container, 'group:archive:p-archived')

    // Сессия архивного проекта видна внутри его группы с бейджем «архив».
    expect(nodeFor(container, 'session:s-archived')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-archive-badge"]')).not.toBeNull()
  })

  it('нет архивных проектов — секции «Архив» нет (секции только для проектов)', async () => {
    mockProjects([project('p1')])
    mockSessions([
      session('s1', { project_id: 'p1', archived_at: '2026-02-01T00:00:00.000Z' }),
    ])

    const container = await renderTree()

    expect(nodeFor(container, 'group:archive')).toBeNull()
  })
})

/**
 * PROP-154: разархивация сессии — только в живом проекте.
 *
 * Архив проекта замораживает всё его дерево: вернуть одну сессию в работу,
 * пока проект в архиве, нельзя (получилась бы «активная сессия в замороженном
 * проекте», сервер отвечает `409 PROJECT_ARCHIVED`). В меню такой строки пункта
 * «Разархивировать» нет — вместо него неактивная подсказка «Проект в архиве»,
 * чтобы отсутствие действия было объяснено, а не выглядело дефектом.
 */
describe('ProjectsTab — разархивация сессии архивного проекта', () => {
  /** Раскрыть секцию «Архив» и группу архивного проекта, вернуть строку сессии. */
  async function openArchivedSessionRow(container: ParentNode, projectId: string, sessionId: string) {
    await toggleGroup(container, 'group:archive')
    await toggleGroup(container, `group:archive:${projectId}`)
    const row = nodeFor(container, `session:${sessionId}`)
    expect(row).not.toBeNull()
    return row!
  }

  /** Открыть контекстное меню строки («⋮» — триггер Radix Popover) и отдать его текст. */
  async function openRowMenu(row: Element): Promise<string> {
    const trigger = row.querySelector('button[aria-haspopup="dialog"]')
    expect(trigger).not.toBeNull()
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // Меню рендерится в портале — вне строки, поэтому читаем весь документ.
    return document.body.textContent ?? ''
  }

  it('у архивной сессии архивного проекта в меню нет «Разархивировать»', async () => {
    mockProjects([
      project('p-archived', { archived_at: '2026-02-01T00:00:00.000Z', main_session_count: 1 }),
    ])
    mockSessions([
      session('s-archived', {
        project_id: 'p-archived',
        archived_at: '2026-02-01T00:00:00.000Z',
      }),
    ])

    const container = await renderTree()
    const row = await openArchivedSessionRow(container, 'p-archived', 's-archived')
    const menuText = await openRowMenu(row)

    expect(menuText).not.toContain(enDict['leftPanel.unarchive'])
    // Вместо действия — подсказка, объясняющая, почему разархивировать нельзя.
    expect(menuText).toContain(enDict['leftPanel.projectArchived'])
    // И она именно неактивна (`disabled` у пункта), а не «нажимается в никуда».
    const hint = [...document.body.querySelectorAll('button[disabled]')].find(
      (btn) => btn.textContent === enDict['leftPanel.projectArchived'],
    )
    expect(hint).not.toBeUndefined()
  })

  it('у архивной сессии активного проекта «Разархивировать» есть', async () => {
    mockProjects([project('p1')])
    mockSessions([
      session('s-arch', { project_id: 'p1', archived_at: '2026-02-01T00:00:00.000Z' }),
    ])

    const container = await renderTree()
    const row = nodeFor(container, 'session:s-arch')
    expect(row).not.toBeNull()
    const menuText = await openRowMenu(row!)

    expect(menuText).toContain(enDict['leftPanel.unarchive'])
    expect(menuText).not.toContain(enDict['leftPanel.projectArchived'])
  })
})

describe('ProjectsTab — архивная сессия живого проекта', () => {
  it('остаётся в группе своего проекта с бейджем «архив»', async () => {
    mockProjects([project('p1', { main_session_count: 2, archived_session_count: 1 })])
    mockSessions([
      session('s-live', { project_id: 'p1' }),
      session('s-arch', { project_id: 'p1', archived_at: '2026-02-01T00:00:00.000Z' }),
    ])

    const container = await renderTree()

    expect(sessionRows(container)).toEqual(['session:s-live', 'session:s-arch'])
    expect(container.querySelector('[data-testid="session-archive-badge"]')).not.toBeNull()
    // Бейдж группы = активные + архивные (2 + 1), иначе он расходился бы со строками.
    const group = nodeFor(container, 'group:p1')!
    expect(group.textContent).toContain('3')
  })
})

describe('ProjectsTab — «Избранное» только для проектов', () => {
  it('закреплённая сессия не выносится в секцию: она строка группы своего проекта', async () => {
    seedUserSettings(['s-pinned'], ['p-fav'])
    mockProjects([project('p-fav'), project('p2')])
    mockSessions([
      session('s-pinned', { project_id: 'p2' }),
      session('s-other', { project_id: 'p2', updated_at: '2025-01-01T00:00:00.000Z' }),
    ])

    const container = await renderTree()

    // «Избранное» — избранные проекты, только p-fav (и никаких строк сессий).
    expect(nodeFor(container, 'group:favorites')).not.toBeNull()
    expect(nodeFor(container, 'group:favorites:p-fav')).not.toBeNull()
    expect(nodeFor(container, 'group:favorites:p2')).toBeNull()

    // Сессии проекта p2 — две строки, и закреплённая идёт первой.
    const rows = sessionRows(container)
    expect(rows).toEqual(['session:s-pinned', 'session:s-other'])
  })

  it('у проекта из «Избранного» звезда всегда видна и окрашена жёлтым токеном темы', async () => {
    seedUserSettings([], ['p1'])
    mockProjects([project('p1')])
    mockSessions([])

    const container = await renderTree()

    // Иконка секции тоже жёлтая (inline-цвет из токена, не палитра Tailwind).
    const sectionIcon = nodeFor(container, 'group:favorites')!.querySelector('svg[style]')
    expect(sectionIcon?.getAttribute('style')).toContain('--status-attention')

    const star = nodeFor(container, 'group:p1')!.querySelector('button[title="Favorites"]')
    expect(star).not.toBeNull()
    // alwaysVisible: класс видимости пустой, базовая раскладка — inline-flex.
    expect(star!.classList.contains('hidden')).toBe(false)
    expect(star!.className).toContain('inline-flex')
    expect(star!.querySelector('svg')!.classList.contains('text-status-attention')).toBe(true)
  })
})
