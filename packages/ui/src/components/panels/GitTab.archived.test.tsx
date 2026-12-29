/**
 * PROP-154 (U2b): вкладка «Git» — реестр репозиториев архивного проекта
 * read-only.
 *
 * Что закреплено:
 * - у архивного проекта скрыты действия реестра: добавить репозиторий
 *   (scan/clone/init), fetch, удалить;
 * - мутирующие API не вызываются;
 * - просмотр репозитория, изменений и файлов остаётся доступен;
 * - активный проект — поведение как раньше.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) пишет в localStorage — в Node/vitest его нет.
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
  listSshKeys: vi.fn(),
  scanGitRepos: vi.fn(),
  initGitRepo: vi.fn(),
  cloneGitRepo: vi.fn(),
  registerGitRepo: vi.fn(),
  removeGitRepo: vi.fn(),
  fetchGitRepo: vi.fn(),
  getGitStatus: vi.fn(),
  deleteEntry: vi.fn(),
  moveEntry: vi.fn(),
  getCommitLog: vi.fn(),
  getCommitDetail: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { LeftPanel } from './LeftPanel'
import { useProjectsStore } from '@/stores/projectsStore'
import { useGitStore } from '@/stores/gitStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const REPO = {
  id: 'r1',
  path: 'vendor/lib',
  name: 'VendorLib',
  url: 'git@example.com:lib.git',
  type: 'ssh' as const,
  defaultBranch: 'main',
  sshKeyId: 'k1',
  lastFetch: '2026-01-01T00:00:00Z',
}

const PROJECT = {
  id: 'p1',
  name: 'Proj',
  owner_id: 'u1',
  members: {},
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: '/ws/p1',
  repos: [REPO],
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderGitTab(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <LeftPanel />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await flush()
  return container
}

function buttonByTitle(container: HTMLElement, title: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll(`button[title="${title}"]`)) as HTMLButtonElement[]
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getProjects.mockResolvedValue([PROJECT])
  mocks.getProjectsPage.mockImplementation(async () => ({
    projects: (await mocks.getProjects()) as never[],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  }))
  mocks.getProject.mockResolvedValue(PROJECT)
  mocks.listSshKeys.mockResolvedValue([
    { id: 'k1', name: 'deploy-key', type: 'user', agentIds: [], createdAt: '' },
  ])
  mocks.fetchGitRepo.mockResolvedValue({ ok: true })
  mocks.removeGitRepo.mockResolvedValue({ ok: true })

  useUIStore.setState({
    leftPanelTab: 'git',
    centerTabs: [],
    activeCenterTabId: null,
    onlyActiveProject: false,
  })
  useProjectsStore.setState({ projects: [PROJECT] as never, loading: false, error: null })
  useGitStore.setState({
    reposByProject: {},
    commitsByRepo: {},
    expandedProjects: new Set(['p1']),
    expandedRepos: new Set(),
    statusByProject: {},
    loading: false,
    error: null,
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
  vi.restoreAllMocks()
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('GitTab — архивный проект (PROP-154)', () => {
  it('архивный проект: действия реестра скрыты, просмотр репозитория и файлов доступен', async () => {
    const archived = { ...PROJECT, archived_at: '2026-01-01T00:00:00Z' }
    mocks.getProjects.mockResolvedValue([archived])
    mocks.getProjectsPage.mockImplementation(async () => ({
      projects: [archived] as never[],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    }))
    useProjectsStore.setState({ projects: [archived] as never, loading: false, error: null })
    useGitStore.setState({
      expandedProjects: new Set(['p1']),
      expandedRepos: new Set(['p1::vendor/lib']),
      statusByProject: {
        p1: [
          {
            path: 'vendor/lib',
            branch: 'main',
            files: [{ path: 'src/a.ts', kind: 'modified', staged: false, unstaged: true }],
          },
        ],
      },
    })
    vi.spyOn(useGitStore.getState(), 'loadStatus').mockResolvedValue(undefined)

    const container = await renderGitTab()

    // Действия реестра репозиториев скрыты.
    expect(buttonByTitle(container, enDict['git.addRepo'])).toHaveLength(0)
    expect(buttonByTitle(container, enDict['git.fetchRepo'])).toHaveLength(0)
    expect(buttonByTitle(container, enDict['git.remove'])).toHaveLength(0)
    // Просмотр остался: запись репозитория и изменённый файл видны.
    expect(container.textContent ?? '').toContain('VendorLib')
    const fileNode = container.querySelector(
      '[data-tree-node="git-change:p1::vendor/lib:src/a.ts"]',
    ) as HTMLElement | null
    expect(fileNode).not.toBeNull()

    await act(async () => {
      fileNode!.click()
    })
    expect(useUIStore.getState().centerTabs[0]).toMatchObject({
      type: 'file-viewer',
      data: { projectId: 'p1', filePath: 'vendor/lib/src/a.ts', viewMode: 'diff' },
    })

    expect(mocks.fetchGitRepo).not.toHaveBeenCalled()
    expect(mocks.removeGitRepo).not.toHaveBeenCalled()
    expect(mocks.cloneGitRepo).not.toHaveBeenCalled()
    expect(mocks.initGitRepo).not.toHaveBeenCalled()
    expect(mocks.registerGitRepo).not.toHaveBeenCalled()
    expect(mocks.scanGitRepos).not.toHaveBeenCalled()
  })

  it('активный проект: кнопки реестра есть, fetch вызывает API', async () => {
    const container = await renderGitTab()

    expect(buttonByTitle(container, enDict['git.addRepo'])).toHaveLength(1)
    const fetchButtons = buttonByTitle(container, enDict['git.fetchRepo'])
    expect(fetchButtons).toHaveLength(1)
    expect(buttonByTitle(container, enDict['git.remove'])).toHaveLength(1)
    expect(fetchButtons[0]!.disabled).toBe(false)

    await act(async () => {
      fetchButtons[0]!.click()
    })
    await flush()
    expect(mocks.fetchGitRepo).toHaveBeenCalled()
    expect(mocks.fetchGitRepo.mock.calls[0]![0]).toBe('p1')
    expect(mocks.fetchGitRepo.mock.calls[0]![1]).toMatchObject({ id: 'r1' })
  })
})
