/**
 * PROP-154: диалог переноса сессии в проект не предлагает архивные проекты
 * как цель (архивный проект read-only, сервер отклонил бы перенос).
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
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ isTouch: false, deviceType: 'desktop' }),
}))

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
  useSessionsStore.setState({ sessions: [], total: 0, listProjectId: null })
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

describe('ProjectsTab — диалог переноса сессии в проект (PROP-154)', () => {
  it('архивный проект не предлагается целью переноса', async () => {
    mockProjects([
      project('p1'),
      project('p-arch', { archived_at: '2026-02-01T00:00:00.000Z' }),
    ])
    mockSessions([session('s1', { project_id: 'p1' })])

    const container = await renderTree()
    const row = container.querySelector('[data-tree-node="session:s1"]')
    expect(row, 'строка сессии').not.toBeNull()

    // Открыть контекстное меню строки (триггер «⋮» — Radix Popover).
    const trigger = row!.querySelector('button[aria-haspopup="dialog"]')
    expect(trigger, 'триггер меню').not.toBeNull()
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const moveItem = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === enDict['leftPanel.moveSessionToProject'],
    )
    expect(moveItem, 'пункт «Перенести в проект»').not.toBeUndefined()
    await act(async () => {
      moveItem!.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const select = [...document.body.querySelectorAll<HTMLSelectElement>('select')].find(
      (el) => [...el.options].some((o) => o.value === 'p1'),
    )
    expect(select, 'селект цели переноса').not.toBeUndefined()
    const values = [...select!.options].map((o) => o.value)
    expect(values).toContain('p1')
    expect(values).not.toContain('p-arch')
  })
})
