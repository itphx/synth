/**
 * PROP-154: архивная сессия — вкладка «Контекст» read-only.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner` (текст `archive.readOnly.session`);
 * - все мутирующие контролы disabled (тумблеры режимов, радио/числа, селекты
 *   политик инструментов, кнопки заметок);
 * - клики и ввод не уходят в API (`updateOptimization`/`updateSession`);
 * - активная сессия — как раньше: баннера нет, контролы активны.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getOptimization: vi.fn(),
  updateOptimization: vi.fn(),
  deleteStickyNote: vi.fn(),
  updateStickyNote: vi.fn(),
  updateSession: vi.fn(),
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  getToolsModeInfo: vi.fn(),
  summarizeSession: vi.fn(),
  clearSession: vi.fn(),
  getSessionMessages: vi.fn(),
  applyHistoryPage: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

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

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/stores/transportStore', () => ({
  applyHistoryPage: mocks.applyHistoryPage,
  isTransportConnected: () => false,
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ContextTab } from './ContextTab'
import { useUIStore } from '@/stores/useUIStore'
import { useChatStore } from '@/stores/chatStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const OPTIMIZATION = {
  context_optimization: 'summarization',
  sliding_window_mode: 'messages',
  sliding_window_message_limit: 10,
  sliding_window_token_threshold: 80,
  summarization_enabled: true,
  summarization_trigger_mode: 'messages',
  summarize_after_n: 10,
  summarize_token_threshold: 50,
  summarization_keep_tokens: 5000,
  compaction_keep_tokens: 15000,
  compaction_token_threshold: 85,
}

/** Установить значение контролируемого input так, как это делает React. */
function setNativeValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Выбрать опцию нативного селекта панели (`PanelSelect`). */
async function selectOption(select: HTMLSelectElement, label: string): Promise<void> {
  const option = [...select.options].find((o) => o.textContent?.trim().startsWith(label))
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
      select,
      option!.value,
    )
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function renderContext(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ContextTab />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

function setSession(extra: Record<string, unknown>) {
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: null, settings: { model: 'm' }, ...extra }],
  } as never)
}

beforeEach(() => {
  mocks.getOptimization.mockResolvedValue(OPTIMIZATION)
  mocks.updateOptimization.mockResolvedValue({})
  mocks.updateSession.mockResolvedValue({ id: 's1', name: 'S', project_id: null, settings: {} })
  mocks.updateStickyNote.mockResolvedValue({ notes: [] })
  mocks.deleteStickyNote.mockResolvedValue({ notes: [] })
  mocks.confirm.mockResolvedValue(true)
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'consistency', isOverridden: false, defaults: 'consistency' })
  mocks.getToolsModeInfo.mockResolvedValue({
    toolsMode: 'auto',
    modeThreshold: 100,
    maxLoaded: 30,
    isOverridden: false,
    defaults: { toolsMode: 'auto', modeThreshold: 100, maxLoaded: 30 },
  })
  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useChatStore.setState({
    stickyNotesBySession: {
      s1: [{ id: 'n1', content: 'заметка', disabled: false, created_at: '', updated_at: '' }],
    },
    streamFinishTickBySession: {},
  })
  setSession({})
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
})

describe('ContextTab — архивная сессия (PROP-154)', () => {
  it('показывает баннер и гасит все мутирующие контролы', async () => {
    setSession({ archived_at: '2026-01-01T00:00:00.000Z' })
    const container = await renderContext()

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner, 'баннер архива').not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.session'])

    const switches = [...container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    expect(switches).toHaveLength(3)
    expect(switches.every((s) => s.disabled)).toBe(true)

    const numbers = [...container.querySelectorAll<HTMLInputElement>('input[type="number"]')]
    expect(numbers.length).toBeGreaterThan(0)
    expect(numbers.every((i) => i.disabled)).toBe(true)

    const radios = [...container.querySelectorAll<HTMLButtonElement>('button[data-compact].rounded-full')]
    expect(radios.length).toBeGreaterThan(0)
    expect(radios.every((r) => r.disabled)).toBe(true)

    const selects = [...container.querySelectorAll<HTMLSelectElement>('select')]
    expect(selects.length).toBeGreaterThan(0)
    expect(selects.every((s) => s.disabled)).toBe(true)

    // Заметки: тумблер и удаление — тоже disabled.
    const noteButtons = [...container.querySelectorAll<HTMLButtonElement>('button[title]')].filter(
      (b) => b.getAttribute('title') === enDict['common.delete'],
    )
    expect(noteButtons.length).toBeGreaterThan(0)
    expect(noteButtons.every((b) => b.disabled)).toBe(true)
  })

  it('клики и ввод не уходят в API', async () => {
    setSession({ archived_at: '2026-01-01T00:00:00.000Z' })
    const container = await renderContext()

    const switches = [...container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    await act(async () => {
      switches[0].click()
    })
    const numbers = [...container.querySelectorAll<HTMLInputElement>('input[type="number"]')]
    await act(async () => {
      setNativeValue(numbers[0], '42')
    })
    const select = container.querySelector<HTMLSelectElement>('select')!
    await selectOption(select, 'Available only')
    const del = [...container.querySelectorAll<HTMLButtonElement>('button[title]')].find(
      (b) => b.getAttribute('title') === enDict['common.delete'],
    )!
    await act(async () => {
      del.click()
    })
    await act(async () => {})

    expect(mocks.updateOptimization).not.toHaveBeenCalled()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.deleteStickyNote).not.toHaveBeenCalled()
    expect(mocks.updateStickyNote).not.toHaveBeenCalled()
    // Ручных кнопок действий и блока очистки у архивной сессии нет.
    expect(container.querySelector('[data-testid="context-summarize-now"]')).toBeNull()
    expect(container.querySelector('[data-testid="context-compact-now"]')).toBeNull()
    expect(container.querySelector('[data-testid="context-clear-session"]')).toBeNull()
  })

  it('активная сессия — без баннера, контролы активны', async () => {
    const container = await renderContext()

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).toBeNull()
    const switches = [...container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    expect(switches.every((s) => !s.disabled)).toBe(true)
    const selects = [...container.querySelectorAll<HTMLSelectElement>('select')]
    expect(selects.every((s) => !s.disabled)).toBe(true)

    await act(async () => {
      switches[0].click()
    })
    await act(async () => {})
    expect(mocks.updateOptimization).toHaveBeenCalled()
  })
})
