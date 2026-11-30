/**
 * Дерево проектов: честный счёт сессий проекта и «Показать все» (репорт владельца).
 *
 * Симптом: у проекта в бейдже «98», а просмотреть все сессии нельзя — «Показать
 * ещё 93» добавляла ~16 строк (в группе рисовались только корневые сессии, а
 * обещание считалось по всем). Решение (гибридная схема):
 * - бейдж проекта = `main_session_count` из сводки проекта (считает сервер,
 *   не зависит от пагинации списка сессий);
 * - «Показать ещё N» добавляет порцию `SESSIONS_SHOW_MORE_CHUNK`;
 * - «Показать все (TOTAL)» догружает **все** страницы списка сессий.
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

const PROJECT_ID = 'p1'
/** Основные сессии проекта «на сервере»: 21 (77 саб-агентов не считаются). */
const MAIN_TOTAL = 21
/** Размер страницы списка сессий в моке (реальный `limit` — 100, здесь меньше). */
const PAGE_SIZE = 8

function session(id: string, projectId: string | null = PROJECT_ID): SessionData {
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

/** Все основные сессии проекта по порядку — из них собираются страницы. */
const allSessions = Array.from({ length: MAIN_TOTAL }, (_, i) => session(`s${i + 1}`))

/** Ответ `GET /sessions` по параметрам запроса (страницы одного списка с архивными). */
function mockPagedSessions() {
  vi.mocked(synthApi.getSessionsPage).mockImplementation(async (params) => {
    const offset = params?.offset ?? 0
    const page = allSessions.slice(offset, offset + PAGE_SIZE)
    const nextOffset = offset + PAGE_SIZE < allSessions.length ? offset + PAGE_SIZE : null
    return {
      sessions: page,
      total: allSessions.length,
      offset,
      limit: PAGE_SIZE,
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

function sessionRows(container: ParentNode): string[] {
  return [...container.querySelectorAll('[data-tree-node^="session:"]')].map(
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
    nextOffset: null,
    loadingMore: false,
    listProjectId: null,
  })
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

describe('ProjectsTab — «Показать все» и серверный счёт сессий проекта', () => {
  it('бейдж проекта — main_session_count из сводки, а не число загруженных строк', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [project(PROJECT_ID, MAIN_TOTAL)],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockPagedSessions()

    const container = await renderTree()

    const group = container.querySelector(`[data-tree-node="group:${PROJECT_ID}"]`)!
    expect(group.textContent).toContain(String(MAIN_TOTAL))
    // Загружена только первая страница — строк меньше, чем в бейдже.
    expect(sessionRows(container)).toHaveLength(5)
  })

  it('«Показать все» догружает все страницы списка и показывает все основные сессии проекта', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [project(PROJECT_ID, MAIN_TOTAL)],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockPagedSessions()

    const container = await renderTree()

    // Остаток считается по серверному счёту: 21 − 5 = 16 (а не «93» из репорта).
    expect(button(container, '16 more')).toBeTruthy()

    await click(button(container, `all ${MAIN_TOTAL}`))

    // Все страницы догружены (21 сессия = 3 запроса страниц), показаны все.
    expect(useSessionsStore.getState().nextOffset).toBeNull()
    expect(useSessionsStore.getState().sessions).toHaveLength(MAIN_TOTAL)
    expect(sessionRows(container)).toHaveLength(MAIN_TOTAL)
    // Всё показано — остаётся только «Свернуть».
    expect(button(container, '16 more')).toBeUndefined()
    expect(button(container, 'Show fewer')).toBeTruthy()
  })

  it('бейдж группы = активные + архивные основные сессии проекта', async () => {
    vi.mocked(synthApi.getProjectsPage).mockResolvedValue({
      projects: [project(PROJECT_ID, MAIN_TOTAL), { ...project('p2', 4), archived_session_count: 2 }],
      total: 2,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mockPagedSessions()

    const container = await renderTree()

    // Группа p1 без архивного счётчика — прежний серверный счёт.
    expect(container.querySelector('[data-tree-node="group:p1"]')!.textContent).toContain(String(MAIN_TOTAL))
    // Группа p2: 4 активных + 2 архивных — бейдж совпадает с числом строк группы.
    expect(container.querySelector('[data-tree-node="group:p2"]')!.textContent).toContain('6')
  })
})
