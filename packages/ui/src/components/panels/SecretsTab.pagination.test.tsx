/**
 * SecretsTab — пагинация списков секретов.
 *
 * Молчаливое обрезание: сервер отдаёт страницы, а панель показывает только
 * первую. Проверяется кит пагинации (`usePanelPagination` + `PanelListFooter`)
 * на секциях «Проект» и «Инстанс», а также то, что клиентский фильтр не
 * ломает итог (итог отфильтрованного неизвестен — «все» без числа).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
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
})

const mocks = vi.hoisted(() => ({
  listSecrets: vi.fn(),
  getSessionSecrets: vi.fn(),
  getSecret: vi.fn(),
  createSecret: vi.fn(),
  patchSecret: vi.fn(),
  rotateSecret: vi.fn(),
  deleteSecret: vi.fn(),
  revokeSecret: vi.fn(),
  restoreSecret: vi.fn(),
  getSecretRefs: vi.fn(),
  getSecretsStatus: vi.fn(),
  rotateMasterKey: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { useUIStore } from '@/stores/useUIStore'
import { SecretsTab } from './SecretsTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PROJECT_OWNER = {
  id: 'p1',
  name: 'Alpha project',
  owner_id: 'u1',
  members: { u1: 'owner' },
  origin: 'local',
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_p1',
    name: 'proj-token',
    scope: 'project',
    projectId: 'p1',
    kind: 'token',
    createdBy: 'u1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    mask: 'mask:0123456789abcdef',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  }
}

/** Серверное состояние теста: списки скоупов. */
const server = {
  projects: {} as Record<string, VaultSecretMeta[]>,
  instance: [] as VaultSecretMeta[],
}

function page(secrets: VaultSecretMeta[]) {
  return { secrets, total: secrets.length, offset: 0, limit: 100, next_offset: null }
}

function setUser(roles: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    deployment: 'managed',
    isAuthenticated: true,
  } as never)
}

async function clickTestId(testId: string, scope: ParentNode = document.body): Promise<void> {
  const el = scope.querySelector(`[data-testid="${testId}"]`)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function setInputValue(testId: string, value: string): Promise<void> {
  const el = document.body.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Рендер вкладки «Секреты» в контексте сессии `s1` проекта `p1`. */
async function renderTab(projectId: string | null = 'p1'): Promise<HTMLElement> {
  useUIStore.setState({
    rightPanelTab: 'secrets',
    selectedProjectId: null,
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: projectId, settings: { model: 'm' } }],
  } as never)
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <SecretsTab />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  server.projects = { p1: [meta()] }
  server.instance = []
  useSecretsStore.setState({
    items: {},
    pageMeta: {},
    refs: {},
    loading: {},
    error: {},
    status: null,
    statusLoading: false,
    statusError: null,
    revision: 0,
  })
  useProjectsStore.setState({ projects: [PROJECT_OWNER] as never, loading: false, error: null })
  setUser(['USER'])
  mocks.listSecrets.mockImplementation(async (ref: { scope: string; projectId: string | null }) =>
    ref.scope === 'instance'
      ? page(server.instance)
      : page(server.projects[ref.projectId ?? ''] ?? []),
  )
  mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })
  mocks.getSecretRefs.mockResolvedValue([])
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('SecretsTab — пагинация списков', () => {
  it('длинный список показывает порцию 20, счётчик секции — серверный total, «ещё» раскрывает', async () => {
    setUser(['USER'])
    server.projects.p1 = Array.from({ length: 25 }, (_, i) =>
      meta({ id: `sec_${i}`, name: `sec-${String(i).padStart(2, '0')}` }),
    )
    const container = await renderTab('p1')

    // Загружено 25, показано 20 — остальное за «ещё».
    expect(container.querySelectorAll('[data-testid="secrets-panel-items"] > li')).toHaveLength(20)
    expect(
      container.querySelector('[data-testid="secrets-section-project-count"]')?.textContent,
    ).toBe('25')
    expect(container.querySelector('[data-testid="secrets-project-footer"]')).toBeTruthy()

    await clickTestId('secrets-project-more', container)
    expect(container.querySelectorAll('[data-testid="secrets-panel-items"] > li')).toHaveLength(25)
    expect(container.querySelector('[data-testid="secrets-project-more"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-project-collapse"]')).toBeTruthy()

    await clickTestId('secrets-project-collapse', container)
    expect(container.querySelectorAll('[data-testid="secrets-panel-items"] > li')).toHaveLength(20)
  })

  it('«ещё» догружает следующую страницу с сервера и дописывает карточки', async () => {
    setUser(['USER'])
    const first = Array.from({ length: 20 }, (_, i) =>
      meta({ id: `sec_a${i}`, name: `a-${String(i).padStart(2, '0')}` }),
    )
    const second = Array.from({ length: 20 }, (_, i) =>
      meta({ id: `sec_b${i}`, name: `b-${String(i).padStart(2, '0')}` }),
    )
    mocks.listSecrets.mockImplementation(
      async (ref: { scope: string }, params?: { offset?: number }) => {
        if (ref.scope === 'instance') return page([])
        if (params?.offset) {
          return { secrets: second, total: 40, offset: 20, limit: 20, next_offset: null }
        }
        return { secrets: first, total: 40, offset: 0, limit: 20, next_offset: 20 }
      },
    )
    const container = await renderTab('p1')

    expect(container.querySelectorAll('[data-testid="secrets-panel-items"] > li')).toHaveLength(20)
    expect(
      container.querySelector('[data-testid="secrets-section-project-count"]')?.textContent,
    ).toBe('40')
    expect(container.querySelector('[data-testid="secrets-project-all"]')?.textContent).toContain(
      '40',
    )

    await clickTestId('secrets-project-more', container)

    expect(mocks.listSecrets).toHaveBeenCalledWith(
      { scope: 'project', projectId: 'p1' },
      { offset: 20 },
    )
    expect(container.querySelectorAll('[data-testid="secrets-panel-items"] > li')).toHaveLength(40)
    expect(container.querySelector('[data-testid="secrets-panel-b-00"]')).toBeTruthy()
  })

  it('при активном клиентском фильтре итог неизвестен — «все» без числа', async () => {
    setUser(['USER'])
    const first = Array.from({ length: 20 }, (_, i) =>
      meta({ id: `sec_a${i}`, name: `a-${String(i).padStart(2, '0')}` }),
    )
    mocks.listSecrets.mockImplementation(async (ref: { scope: string }) =>
      ref.scope === 'instance'
        ? page([])
        : { secrets: first, total: 120, offset: 0, limit: 20, next_offset: 20 },
    )
    const container = await renderTab('p1')

    // Фильтр по имени — клиентский (сервер так искать не умеет).
    await setInputValue('secrets-search', 'a-0')
    await act(async () => {})

    // Отфильтрованное подмножество, но страницы на сервере ещё есть —
    // итог отфильтрованного неизвестен, кит рисует «все» без числа.
    const all = container.querySelector('[data-testid="secrets-project-all"]')
    expect(all?.textContent).toBe(enDict['rightPanel.list.showAllNoCount'])
    // Счётчик секции при фильтре — длина отфильтрованного загруженного.
    const visibleCount = container.querySelectorAll('[data-testid="secrets-panel-items"] > li')
      .length
    expect(
      container.querySelector('[data-testid="secrets-section-project-count"]')?.textContent,
    ).toBe(String(visibleCount))
  })

  it('секция «Инстанс» пагинируется своим скипом и тестидом', async () => {
    setUser(['ADMIN'])
    server.instance = Array.from({ length: 25 }, (_, i) =>
      meta({
        id: `sec_i${i}`,
        name: `inst-${String(i).padStart(2, '0')}`,
        scope: 'instance',
        projectId: null,
      }),
    )
    const container = await renderTab('p1')

    const list = (): number =>
      container.querySelectorAll('[data-testid="secrets-panel-instance-items"] > li').length
    expect(list()).toBe(20)
    expect(
      container.querySelector('[data-testid="secrets-section-instance-count"]')?.textContent,
    ).toBe('25')
    expect(container.querySelector('[data-testid="secrets-instance-footer"]')).toBeTruthy()

    await clickTestId('secrets-instance-more', container)
    expect(list()).toBe(25)
  })
})
