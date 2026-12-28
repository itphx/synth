import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) пишет в localStorage, useAdaptiveIcons создаёт ResizeObserver —
// в Node/vitest их нет.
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
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getProject: vi.fn(),
  getSessions: vi.fn(),
  getSessionsPage: vi.fn(),
  listSshKeys: vi.fn(),
  getFileTree: vi.fn(),
  readFile: vi.fn(),
  getOptimization: vi.fn(),
  getSessionMemory: vi.fn(),
  getSchedules: vi.fn(),
  listTimers: vi.fn(),
  listSecrets: vi.fn(),
  getSessionSecrets: vi.fn(),
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  getToolsModeInfo: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
// ADR-166 §3: `PanelTabs` остаётся на телефоне/планшете — рейка заменяет его на десктопе.
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: 'phone', isTouch: true }),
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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { LeftPanel } from './LeftPanel'
import { RightPanel } from './RightPanel'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { usePacksStore } from '@/stores/packsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderPanel(node: React.ReactNode): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  await act(async () => {})
  return container
}

/** Кнопка вкладки панели по id (атрибут общий для обеих панелей). */
const tabButton = (container: HTMLElement, id: string): HTMLButtonElement =>
  container.querySelector(`[data-panel-tab="${id}"]`) as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'consistency', isOverridden: false, defaults: 'consistency' })
  mocks.getToolsModeInfo.mockResolvedValue({
    toolsMode: 'auto',
    modeThreshold: 100,
    maxLoaded: 30,
    isOverridden: false,
    defaults: { toolsMode: 'auto', modeThreshold: 100, maxLoaded: 30 },
  })
  mocks.getProjects.mockResolvedValue([])
  mocks.getProjectsPage.mockResolvedValue({
    projects: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getSessions.mockResolvedValue([])
  mocks.getSessionsPage.mockResolvedValue({
    sessions: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.listSshKeys.mockResolvedValue([])
  mocks.getFileTree.mockResolvedValue({ entries: [] })
  mocks.getOptimization.mockResolvedValue({
    context_optimization: 'none',
    sliding_window_mode: 'none',
    sliding_window_message_limit: 0,
    sliding_window_token_threshold: 0,
    summarization_enabled: false,
    summarization_trigger_mode: 'none',
    summarize_after_n: 0,
    summarize_token_threshold: 0,
    summarize_head_messages: 0,
    summarize_tail_messages: 0,
  })
  mocks.getSessionMemory.mockResolvedValue({
    provider: { active: true },
    scope: { projectId: 'p1' },
    lastContext: null,
    facts: { active: 0 },
    indexes: { total: 0, project: 0, instance: 0, ready: 0, building: 0, failed: 0 },
    readiness: 'ready',
  })
  mocks.getSchedules.mockResolvedValue({ schedules: [] })
  mocks.listTimers.mockResolvedValue({ timers: [], total: 0, offset: 0, limit: 50, next_offset: null })
  mocks.listSecrets.mockResolvedValue({
    secrets: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })

  useUIStore.setState({
    leftPanelTab: 'projects',
    rightPanelTab: 'context',
    selectedProjectId: null,
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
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
})

/**
 * Главный гейт бага: переключатели вкладок обеих панелей — один класс.
 *
 * Раньше правая панель вешала `data-tab-id` и попадала под правило высоты
 * центральных вкладок (36px), а левая оставалась 28px. Теперь разметка одна
 * (`PanelTabs`), и совпадение `className` у неактивной вкладки — доказательство,
 * что панели не разъедутся снова.
 */
describe('PanelTabs — паритет левой и правой панели', () => {
  it('неактивные вкладки обеих панелей имеют одинаковый className', async () => {
    const left = await renderPanel(<LeftPanel />)
    const right = await renderPanel(<RightPanel />)

    // Активные вкладки по умолчанию: слева «Проекты», справа «Контекст».
    const leftTab = tabButton(left, 'files')
    const rightTab = tabButton(right, 'params')

    expect(leftTab).toBeTruthy()
    expect(rightTab).toBeTruthy()
    expect(leftTab.className).toBe(rightTab.className)
  })

  it('обе панели используют общий атрибут data-panel-tab, а не data-tab-id', async () => {
    const left = await renderPanel(<LeftPanel />)
    const right = await renderPanel(<RightPanel />)

    expect(left.querySelectorAll('[data-panel-tab]').length).toBeGreaterThan(0)
    expect(right.querySelectorAll('[data-panel-tab]').length).toBeGreaterThan(0)
    expect(left.querySelector('[data-tab-id]')).toBeNull()
    expect(right.querySelector('[data-tab-id]')).toBeNull()
  })
})
