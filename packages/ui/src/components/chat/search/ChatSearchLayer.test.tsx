/**
 * Слой поиска: шорткат Ctrl+F/Cmd+F на вкладке чата (фокус не в поле ввода),
 * рендер панели поверх контента и доступность области «Сессия» по вкладке.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore } from '@/stores/useUIStore'
import { ChatSearchLayer } from './ChatSearchLayer'

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      searchSessionMessages: vi.fn(),
      searchGlobal: vi.fn(),
    },
  }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  return host
}

async function pressCtrlF(target: EventTarget): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }),
    )
  })
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({
    chatSearchOpen: false,
    chatSearchFocusRequest: 0,
    chatSearchScope: 'session',
    pendingMessageFocus: null,
    centerTabs: [{ id: 'chat-s1', type: 'chat', title: 'Сессия', data: { sessionId: 's1' } }],
    activeCenterTabId: 'chat-s1',
    selectedProjectId: null,
  })
})

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  document.body.innerHTML = ''
})

describe('ChatSearchLayer', () => {
  it('Ctrl+F на вкладке чата открывает панель поиска', async () => {
    const host = await render(<ChatSearchLayer />)
    expect(host.querySelector('[data-testid="chat-search-panel"]')).toBeNull()

    await pressCtrlF(document)

    expect(useUIStore.getState().chatSearchOpen).toBe(true)
    expect(host.querySelector('[data-testid="chat-search-panel"]')).not.toBeNull()
  })

  it('кириллическая раскладка: key «а», code KeyF → открывает панель', async () => {
    await render(<ChatSearchLayer />)

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'а',
          code: 'KeyF',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })

    expect(useUIStore.getState().chatSearchOpen).toBe(true)
  })

  it('Ctrl+F в поле ввода не перехватывается', async () => {
    await render(<ChatSearchLayer />)
    const input = document.createElement('input')
    document.body.appendChild(input)

    await pressCtrlF(input)

    expect(useUIStore.getState().chatSearchOpen).toBe(false)
  })

  it('Ctrl+F на вкладке не-чата не открывает панель', async () => {
    useUIStore.setState({
      centerTabs: [{ id: 'file-p1/a.ts', type: 'file-viewer', title: 'a.ts', data: { projectId: 'p1', filePath: 'a.ts' } }],
      activeCenterTabId: 'file-p1/a.ts',
    })
    await render(<ChatSearchLayer />)

    await pressCtrlF(document)

    expect(useUIStore.getState().chatSearchOpen).toBe(false)
  })

  it('на вкладке не-чата область «Сессия» недоступна', async () => {
    useUIStore.setState({
      chatSearchOpen: true,
      centerTabs: [{ id: 'file-p1/a.ts', type: 'file-viewer', title: 'a.ts', data: { projectId: 'p1', filePath: 'a.ts' } }],
      activeCenterTabId: 'file-p1/a.ts',
    })
    const host = await render(<ChatSearchLayer />)

    const sessionBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-search-scope-session"]')!
    expect(sessionBtn.disabled).toBe(true)
  })
})
