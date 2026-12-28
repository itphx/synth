import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) пишет в localStorage; Dialog/popper — ResizeObserver; в jsdom нет.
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
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  getProjectPlan: vi.fn(),
  getSessionTodos: vi.fn(),
  getProjectLogPage: vi.fn(),
  getProjectInvariants: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getProjectPlan: mocks.getProjectPlan,
    getSessionTodos: mocks.getSessionTodos,
    getProjectLogPage: mocks.getProjectLogPage,
    getProjectInvariants: mocks.getProjectInvariants,
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: 'desktop', isTouch: false }),
}))
vi.mock('@/hooks/useTerminalLauncher', () => ({
  useTerminalLauncher: () => ({
    liveTerminal: undefined,
    sessionTerminals: [],
    hasTerminal: false,
    open: vi.fn(),
    createAnother: vi.fn(),
    busy: false,
  }),
}))
vi.mock('@/lib/api/profileService', () => ({
  profileService: {
    syncChatViewModeToProfile: vi.fn().mockResolvedValue(undefined),
    syncChatDensityToProfile: vi.fn().mockResolvedValue(undefined),
  },
}))
// Тяжёлые соседи шапки — заглушки: тест про запрос WorkModal из рейки.
vi.mock('./AnalyticsButton', () => ({ AnalyticsButton: () => null }))
vi.mock('./NotificationPopup', () => ({ NotificationPopup: () => null }))
vi.mock('./GlobalTransportIndicator', () => ({ GlobalTransportIndicator: () => null }))
vi.mock('./HybridStatusIndicator', () => ({ HybridStatusIndicator: () => null }))
vi.mock('./PwaInstallButton', () => ({ PwaInstallButton: () => null }))
vi.mock('../auth/QuickSettingsPopup', () => ({ QuickSettingsPopup: () => null }))
vi.mock('../chat/ChatViewControls', () => ({ ChatViewControls: () => null }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { Header } from './Header'
import { useUIStore } from '@/stores/useUIStore'
import { useWorkModalStore } from '@/stores/workModalStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderHeader(): Promise<void> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <Header onSettingsClick={() => {}} />
      </I18nProvider>,
    )
  })
  await act(async () => {})
}

const modalBody = (tab: string): HTMLElement | null =>
  document.querySelector(`[data-testid="work-modal-body-${tab}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
  await act(async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getProjectPlan.mockResolvedValue({ plan: null })
  mocks.getSessionTodos.mockResolvedValue({ todos: [] })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [],
    total: 0,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
  mocks.getProjectInvariants.mockResolvedValue({ invariants: '', items: [] })
  useWorkModalStore.setState({ request: null })
  useUIStore.setState({
    centerTabs: [{ id: 'chat-s1', type: 'chat', title: 'S', data: { sessionId: 's1' } }],
    centerPanes: [{ id: 'pane-1', tabIds: ['chat-s1'], activeTabId: 'chat-s1' }],
    activePaneId: 'pane-1',
    activeCenterTabId: 'chat-s1',
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1' }],
  } as never)
  useProjectsStore.setState({ projects: [] } as never)
  useAuthStore.setState({ user: { id: 'u1', username: 'admin', roles: ['ADMIN'] } as never })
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

describe('Header — запрос «Канбан» из рейки: WorkModal открывается на board (ADR-166 §3)', () => {
  it('повторный запрос снова показывает board, даже если внутри окна переключились на другую вкладку', async () => {
    await renderHeader()

    await act(async () => {
      useWorkModalStore.getState().requestWorkModal('board')
    })
    await flush()
    expect(modalBody('board')).not.toBeNull()

    // Пользователь переключился на «Журнал» внутри открытого окна.
    const journalTab = [...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (b) => b.textContent === enDict['work.modal.tab.journal'],
    )
    expect(journalTab).toBeTruthy()
    await act(async () => {
      journalTab!.click()
    })
    await flush()
    expect(modalBody('journal')).not.toBeNull()
    expect(modalBody('board')).toBeNull()

    // Повторное нажатие «Канбан» из рейки — снова board.
    await act(async () => {
      useWorkModalStore.getState().requestWorkModal('board')
    })
    await flush()
    expect(modalBody('board')).not.toBeNull()
    expect(modalBody('journal')).toBeNull()
  })
})
