/**
 * PROP-154 (Ф1): архив в дереве — раскладка по секциям и отсутствие дублей.
 *
 * Сервер по умолчанию архивные **скрывает**, поэтому дерево запрашивает
 * `include_archived=true` (проекты и сессии) и раскладывает записи само:
 * активные — в дерево, архивные — в секцию «Архив». С флагом сервер отдаёт
 * **оба** вида, так что без клиентского фильтра архивные проекты попадали бы и
 * в дерево, и в архив (дубль), а архивные сессии — в дерево проектов.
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

/** Ответ `GET /sessions` в зависимости от того, просят ли архив. */
function mockSessions(opts: { active?: SessionData[]; withArchived?: SessionData[] }) {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const list = params?.include_archived === true ? (opts.withArchived ?? []) : (opts.active ?? [])
    return { sessions: list, total: list.length, offset: 0, limit: 100, next_offset: null }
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
    archivedSessions: [],
    total: 0,
    nextOffset: null,
    loadingMore: false,
    archivedLoading: false,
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

describe('ProjectsTab — архив проектов не дублируется в дереве', () => {
  it('архивный проект — только в секции «Архив», активный — в дереве', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [
        project('p-active'),
        project('p-archived', { archived_at: '2026-02-01T00:00:00.000Z' }),
      ],
      total: 2,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockSessions({})

    const container = await renderTree()

    // Дерево: активный проект есть, архивный — нет.
    expect(nodeFor(container, 'group:p-active')).not.toBeNull()
    expect(nodeFor(container, 'group:p-archived')).toBeNull()
    // Секция «Архив» нарисована (свёрнута).
    expect(nodeFor(container, 'group:archive')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-archive-badge"]')).toBeNull()

    await toggleGroup(container, 'group:archive')

    // После раскрытия — архивный проект с бейджем, и он единственный экземпляр.
    const badges = container.querySelectorAll('[data-testid="project-archive-badge"]')
    expect(badges).toHaveLength(1)
    expect(container.textContent).toContain('p-archived')
  })

  it('запрос списка проектов идёт с include_archived=true (иначе архив не приедет)', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockSessions({})

    await renderTree()

    expect(synthApi.getProjectsPage).toHaveBeenCalledWith({ limit: 100, include_archived: true })
  })
})

describe('ProjectsTab — архив сессий грузится при монтировании', () => {
  it('пустой активный список, но архивная сессия: секция «Архив» достижима', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockSessions({
      active: [],
      withArchived: [
        session('s-archived', { archived_at: '2026-02-01T00:00:00.000Z' }),
        // С `include_archived` сервер отдаёт и активные — в архив попасть не должны.
        session('s-active'),
      ],
    })

    const container = await renderTree()

    // Список архива запрошен при маунте (а не только по раскрытию секции).
    expect(synthApi.getSessionsPage).toHaveBeenCalledWith({ include_archived: true, limit: 100 })
    expect(useSessionsStore.getState().archivedSessions.map((s) => s.id)).toEqual(['s-archived'])
    // Панель не считается пустой: секция «Архив» отрисована.
    expect(nodeFor(container, 'group:archive')).not.toBeNull()

    await toggleGroup(container, 'group:archive')

    expect(container.querySelectorAll('[data-testid="session-archive-badge"]')).toHaveLength(1)
    expect(container.textContent).toContain('s-archived')
  })

  it('архивная сессия из стора не показывается в дереве проектов (без дубля)', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [project('p1')],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    // Активный список пришёл со старой меткой архива (сессию только что архивировали).
    mockSessions({
      active: [session('s1', { project_id: 'p1', archived_at: '2026-02-01T00:00:00.000Z' })],
      withArchived: [session('s1', { project_id: 'p1', archived_at: '2026-02-01T00:00:00.000Z' })],
    })

    const container = await renderTree()
    await act(async () => {
      useUIStore.getState().toggleProjectCollapse('p1')
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // В дереве проекта строки нет.
    expect(nodeFor(container, 'session:s1')).toBeNull()

    await toggleGroup(container, 'group:archive')
    expect(nodeFor(container, 'session:s1')).not.toBeNull()
  })
})
