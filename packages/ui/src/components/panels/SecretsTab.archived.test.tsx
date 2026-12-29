/**
 * PROP-154 (U2b): вкладка «Секреты» — архивный проект делает проектный скоуп
 * read-only.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner` (текст про проект) при видимом проектном
 *   скоупе;
 * - проектные «создать/ротировать/редактировать/отозвать/удалить» скрыты,
 *   мутирующие API не вызываются;
 * - инстансный скоуп архивом проекта НЕ блокируется;
 * - активный проект — поведение как раньше.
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

const query = (root: ParentNode, testId: string): HTMLElement | null =>
  root.querySelector(`[data-testid="${testId}"]`)

async function clickTestId(testId: string): Promise<void> {
  const el = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    el!.click()
  })
  await act(async () => {})
}

const server = {
  project: [meta()] as VaultSecretMeta[],
  instance: [meta({ id: 'sec_inst', name: 'inst-token', scope: 'instance', projectId: null })] as VaultSecretMeta[],
}

beforeEach(() => {
  vi.clearAllMocks()
  server.project = [meta()]
  server.instance = [
    meta({ id: 'sec_inst', name: 'inst-token', scope: 'instance', projectId: null }),
  ]
  useSecretsStore.setState({
    items: {},
    refs: {},
    loading: {},
    error: {},
    status: null,
    statusLoading: false,
    statusError: null,
    revision: 0,
  })
  useProjectsStore.setState({
    projects: [PROJECT_OWNER] as never,
    loading: false,
    error: null,
  })
  setUser(['ADMIN'])

  mocks.listSecrets.mockImplementation(async (ref: { scope: string }) =>
    ref.scope === 'instance' ? page(server.instance) : page(server.project),
  )
  mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })
  mocks.getSecretRefs.mockResolvedValue([])
  mocks.createSecret.mockResolvedValue(meta({ id: 'sec_new', name: 'new' }))
  mocks.patchSecret.mockResolvedValue(meta())
  mocks.rotateSecret.mockResolvedValue(meta())
  mocks.deleteSecret.mockResolvedValue(undefined)
  mocks.revokeSecret.mockResolvedValue(meta())
  mocks.restoreSecret.mockResolvedValue(meta())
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

describe('SecretsTab — архивный проект (PROP-154)', () => {
  it('архивный проект: баннер, проектные мутации скрыты и редактирование недоступно', async () => {
    useProjectsStore.setState({
      projects: [
        { ...PROJECT_OWNER, archived_at: '2026-01-01T00:00:00Z' },
      ] as never,
    })
    const container = await renderTab('p1')

    const banner = query(container, 'archive-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])

    // Проектный скоуп: «создать» и действия карточки скрыты.
    expect(query(container, 'secrets-panel-add')).toBeNull()
    expect(query(container, 'secrets-panel-proj-token')).not.toBeNull()
    for (const action of ['rotate', 'edit', 'revoke', 'delete']) {
      expect(query(container, `secrets-panel-proj-token-${action}`), action).toBeNull()
    }
    // Подсказка «недостаточно прав по роли» не показывается — роль есть, блокирует архив.
    expect(query(container, 'secrets-panel-readonly')).toBeNull()

    // Мутирующие вызовы не уходят.
    expect(mocks.createSecret).not.toHaveBeenCalled()
    expect(mocks.patchSecret).not.toHaveBeenCalled()
    expect(mocks.rotateSecret).not.toHaveBeenCalled()
    expect(mocks.deleteSecret).not.toHaveBeenCalled()
  })

  it('архивный проект: инстансный скоуп НЕ блокируется', async () => {
    useProjectsStore.setState({
      projects: [
        { ...PROJECT_OWNER, archived_at: '2026-01-01T00:00:00Z' },
      ] as never,
    })
    const container = await renderTab('p1')

    // Переключаемся на инстансный раздел — он вне проектного скоупа.
    await clickTestId('secrets-scope-instance')

    // Баннер про проектный скоуп в инстансном разделе не показывается.
    expect(query(container, 'archive-readonly-banner')).toBeNull()
    // Инстансные мутации доступны ADMIN'у.
    expect(query(container, 'secrets-panel-instance-add')).not.toBeNull()
    expect(query(container, 'secrets-panel-instance-inst-token-rotate')).not.toBeNull()
    expect(query(container, 'secrets-panel-instance-inst-token-edit')).not.toBeNull()
    expect(query(container, 'secrets-panel-instance-inst-token-delete')).not.toBeNull()
  })

  it('активный проект: без баннера, проектные мутации доступны', async () => {
    const container = await renderTab('p1')

    expect(query(container, 'archive-readonly-banner')).toBeNull()
    expect(query(container, 'secrets-panel-add')).not.toBeNull()
    expect(query(container, 'secrets-panel-proj-token-rotate')).not.toBeNull()
    expect(query(container, 'secrets-panel-proj-token-edit')).not.toBeNull()
    expect(query(container, 'secrets-panel-proj-token-revoke')).not.toBeNull()
    expect(query(container, 'secrets-panel-proj-token-delete')).not.toBeNull()
  })
})
