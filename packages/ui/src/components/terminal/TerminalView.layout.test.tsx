/**
 * `TerminalView` — геометрия терминала (PROP-132).
 *
 * Инвариант: **padding не должен жить на элементе, в который монтируется
 * xterm**. `FitAddon.proposeDimensions()` берёт `getComputedStyle(parent)
 * .height` — при `box-sizing: border-box` (Tailwind preflight) это значение
 * **включает padding родителя** и не вычитает его (вычитается только padding
 * самого `.xterm`). Итог: строк на одну больше, чем помещается, и последняя
 * строка обрезается краем `overflow-hidden` — ровно то, что видел владелец
 * («последняя строка уходит за нижнюю границу»).
 *
 * Поэтому зазор — на обёртке, а контейнер xterm — без padding.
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
  /** Элемент, в который `TerminalView` смонтировал xterm (аргумент `term.open`). */
  openedInto: null as HTMLElement | null,
  get: vi.fn(),
  outputSince: vi.fn(),
  input: vi.fn(),
  stream: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>
    buffer = { active: { viewportY: 0, baseY: 0, length: 0, getLine: () => undefined } }
    constructor(options: Record<string, unknown>) {
      this.options = { ...options }
    }
    loadAddon(): void {}
    open(el: HTMLElement): void {
      mocks.openedInto = el
    }
    attachCustomKeyEventHandler(): void {}
    onSelectionChange(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onBell(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onData(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onResize(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onScroll(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    write(_data: string, callback?: () => void): void {
      if (callback) setTimeout(callback, 0)
    }
    getSelection(): string {
      return ''
    }
    dispose(): void {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit(): void {}
    dispose(): void {}
  },
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    dispose(): void {}
  },
}))

vi.mock('./terminalStream', () => ({
  runTerminalStreamSession: (...args: unknown[]) => mocks.stream(...args),
}))

vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: mocks.notify,
  useNotification: () => ({ notify: mocks.notify }),
}))

vi.mock('@/contexts/useThemeSystem', () => ({
  useThemeSystem: () => ({ currentTheme: undefined }),
  useOptionalThemeSystem: () => ({ currentTheme: undefined }),
}))

vi.mock('@/lib/api/terminals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/terminals')>()
  return {
    ...actual,
    terminalsApi: {
      ...actual.terminalsApi,
      get: mocks.get,
      outputSince: mocks.outputSince,
      input: mocks.input,
    },
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import type { TerminalDto } from '@/lib/api/terminals'
import { TerminalView } from './TerminalView'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const TERMINAL_ID = 't1'
const TAB_ID = 'terminal-t1'

/** Утилиты отступа Tailwind (`p-2`, `px-3`, `pb-1.5`, …) — тот самый padding. */
const PADDING_UTILITY = /(?:^|\s)(?:p|px|py|pt|pr|pb|pl|ps|pe)-/

function makeTerminal(overrides: Partial<TerminalDto> = {}): TerminalDto {
  return {
    id: TERMINAL_ID,
    projectId: 'p1',
    sessionId: 's1',
    ownerId: null,
    cwd: '/workspace/demo',
    shell: '/bin/bash',
    status: 'running',
    cols: 80,
    rows: 24,
    title: 'Логи',
    can_write: true,
    attached_clients: 0,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    exitCode: null,
    signal: null,
    target: null,
    ...overrides,
  }
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function render(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const tab: CenterTab = {
    id: TAB_ID,
    type: 'terminal',
    title: 'Логи',
    data: { terminalId: TERMINAL_ID, projectId: 'p1' },
  }
  useUIStore.setState({ centerTabs: [tab], activeCenterTabId: TAB_ID })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TerminalView tab={tab} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.openedInto = null
  mocks.stream.mockResolvedValue(undefined)
  mocks.outputSince.mockResolvedValue({
    data: '',
    seq: 0,
    nextSeq: 0,
    truncated: false,
    totalBytes: 0,
    droppedBytes: 0,
  })
  useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
  useTerminalsStore.setState({
    terminalsById: { [TERMINAL_ID]: makeTerminal() },
    order: [TERMINAL_ID],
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
  document.body.innerHTML = ''
})

describe('TerminalView — геометрия (FitAddon)', () => {
  it('xterm монтируется в контейнер без padding (иначе обрезается последняя строка)', async () => {
    await render()

    const mount = mocks.openedInto
    expect(mount).not.toBeNull()
    expect(mount!.getAttribute('data-testid')).toBe('terminal-container')
    expect(mount!.className).not.toMatch(PADDING_UTILITY)
    expect(mount!.className).toContain('overflow-hidden')
  })

  it('зазор (padding) — на обёртке контейнера xterm', async () => {
    await render()

    const mount = mocks.openedInto
    expect(mount).not.toBeNull()
    const wrapper = mount!.parentElement
    expect(wrapper).not.toBeNull()
    expect(wrapper!.className).toMatch(PADDING_UTILITY)
    expect(wrapper!.className).toContain('h-full')
    expect(wrapper!.className).toContain('w-full')
  })
})
