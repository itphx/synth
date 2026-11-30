/**
 * PROP-154 (Ф3): управление отметкой «сессия завершена» из дерева.
 *
 * Раньше отметку можно было только снять плашкой в чате: в строке дерева не
 * было ни действия, ни пункта меню. Здесь закреплено:
 * - у активной сессии есть действие «Complete» (по hover) и пункт меню рядом с
 *   «Архивировать»;
 * - отказ сервера на неполный ToDo-список (`409 SESSION_NOT_COMPLETABLE`) не
 *   молчит: уходит тост с отдельным текстом, а не общим «не удалось».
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
      completeSession: vi.fn(),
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
import { useUIStore } from '@/stores/useUIStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { ProjectsTab } from './ProjectsTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

/** Кнопка действия строки сессии по подсказке (title). */
function sessionActionButton(container: ParentNode, title: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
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
    nextOffset: null,
    loadingMore: false,
    listProjectId: null,
    error: null,
  })
  useNotificationStore.setState({ history: [] })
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

describe('ProjectsTab — отметка «сессия завершена» из дерева', () => {
  it('у активной сессии есть действие «Complete» (по hover) и оно вызывает сервер', async () => {
    vi.mocked(synthApi.completeSession).mockResolvedValue(
      session('s1', { completed_at: '2026-02-02T00:00:00.000Z', completed_by: 'u1' }),
    )

    const container = await renderTree([session('s1')])

    const action = sessionActionButton(container, 'Complete')
    expect(action).not.toBeNull()
    // Не alwaysVisible: на десктопе кнопка появляется по наведению.
    expect(action!.classList.contains('hidden')).toBe(true)

    await click(action!)

    expect(synthApi.completeSession).toHaveBeenCalledWith('s1', true)
    // Ответ сервера применён: в строке появилась галочка «завершена».
    expect(container.querySelector('[data-testid="session-completed-badge"]')).not.toBeNull()
  })

  /**
   * PROP-154 (Ф3, ревизия владельца): отметка «завершена» — состояние, а не
   * действие по наведению. Если галочка живёт только в hover, то в спокойном
   * дереве (и на телефоне) завершённая сессия ничем не отличается от активной.
   * Поэтому у завершённой кнопка видна всегда (как булавка «Избранного»), а у
   * незавершённой остаётся прежнее hover-поведение.
   */
  it('завершённая — кнопка видна всегда, у незавершённой скрыта до hover', async () => {
    const container = await renderTree([
      session('s-done', { completed_at: '2026-02-02T00:00:00.000Z', completed_by: 'u1' }),
      session('s-open'),
    ])

    const doneAction = sessionActionButton(container, enDict['leftPanel.uncompleteSession'])
    expect(doneAction).not.toBeNull()
    // alwaysVisible: класса скрытия нет, базовая раскладка — inline-flex.
    expect(doneAction!.classList.contains('hidden')).toBe(false)
    expect(doneAction!.className).toContain('inline-flex')
    expect(doneAction!.className).not.toContain('group-hover:inline-flex')

    const openAction = sessionActionButton(container, enDict['leftPanel.completeSession'])
    expect(openAction).not.toBeNull()
    // Незавершённая — как раньше: до наведения кнопки не видно.
    expect(openAction!.classList.contains('hidden')).toBe(true)
    expect(openAction!.className).toContain('group-hover:inline-flex')
  })

  it('у завершённой сессии действие снимает отметку', async () => {
    vi.mocked(synthApi.completeSession).mockResolvedValue(
      session('s1', { completed_at: null, completed_by: null }),
    )

    const container = await renderTree([
      session('s1', { completed_at: '2026-02-02T00:00:00.000Z', completed_by: 'u1' }),
    ])

    const action = sessionActionButton(container, enDict['leftPanel.uncompleteSession'])
    expect(action).not.toBeNull()

    await click(action!)

    expect(synthApi.completeSession).toHaveBeenCalledWith('s1', false)
    expect(container.querySelector('[data-testid="session-completed-badge"]')).toBeNull()
  })

  it('409 SESSION_NOT_COMPLETABLE — отдельный тост вместо общего текста ошибки', async () => {
    vi.mocked(synthApi.completeSession).mockRejectedValue(
      Object.assign(new Error('ToDo list is not closed'), {
        status: 409,
        code: 'SESSION_NOT_COMPLETABLE',
      }),
    )

    const container = await renderTree([session('s1')])

    await click(sessionActionButton(container, 'Complete')!)

    const texts = useNotificationStore.getState().history.map((entry) => entry.text)
    expect(texts).toContain(enDict['leftPanel.completeSessionBlocked'])
    expect(texts).not.toContain(
      enDict['leftPanel.completeSessionFailed'].replace('{error}', 'ToDo list is not closed'),
    )
  })

  it('у архивной сессии управления отметкой нет (read-only)', async () => {
    const container = await renderTree([
      session('s1', { archived_at: '2026-02-01T00:00:00.000Z' }),
    ])

    expect(sessionActionButton(container, 'Complete')).toBeNull()
  })
})
