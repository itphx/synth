/**
 * Плавающая панель поиска: рендер, переключение области, статусы
 * (idle/too-short/loading/ready/error), Enter/Shift+Enter/Esc, переход по
 * результатам (мост чата и глобальный список), клик по результату.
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
import { synthApi } from '@/lib/api/synthApi'
import { ChatSearchPanel } from './ChatSearchPanel'
import { registerChatSearchBridge } from './chatSearchBridge'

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

const searchSessionMessages = synthApi.searchSessionMessages as unknown as ReturnType<typeof vi.fn>
const searchGlobal = synthApi.searchGlobal as unknown as ReturnType<typeof vi.fn>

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function pressKey(target: Element, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))
  })
}

async function waitForSearch(): Promise<void> {
  await act(async () => {
    await sleep(260)
  })
}

const SESSION_HITS = {
  hits: [
    {
      message_id: 'm1',
      seq: 1,
      role: 'user',
      created_at: '2026-01-01T00:00:00Z',
      snippet: 'hello world',
      match_count: 2,
    },
    {
      message_id: 'm2',
      seq: 2,
      role: 'assistant',
      created_at: '2026-01-01T00:00:01Z',
      snippet: 'hello again',
      match_count: 1,
    },
  ],
  has_more: false,
  next_before: null,
}

const GLOBAL_RESULT = {
  projects: [{ id: 'p2', name: 'Проект два', description: 'описание', match_count: 1 }],
  sessions: [{ id: 's2', title: 'Сессия два', project_id: 'p1', updated_at: '2026-01-01T00:00:00Z', match_count: 1 }],
  messages: [
    {
      session_id: 's3',
      session_title: 'Сессия три',
      project_id: 'p1',
      message_id: 'm9',
      seq: 3,
      role: 'user',
      created_at: '2026-01-01T00:00:00Z',
      snippet: 'hello from message',
      match_count: 1,
    },
  ],
  has_more: false,
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({
    chatSearchScope: 'session',
    chatSearchOpen: false,
    chatSearchFocusRequest: 0,
    pendingMessageFocus: null,
    centerTabs: [],
    activeCenterTabId: null,
    selectedProjectId: null,
  })
  registerChatSearchBridge(null)
  vi.clearAllMocks()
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
  registerChatSearchBridge(null)
})

describe('ChatSearchPanel', () => {
  it('рендерит role=search, поле ввода и переключатель области', async () => {
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)

    expect(host.querySelector('[role="search"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="chat-search-input"]')).not.toBeNull()
    const sessionBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-search-scope-session"]')!
    expect(sessionBtn.disabled).toBe(false)
    expect(sessionBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('без сессии область «Сессия» недоступна, активна «Проект»', async () => {
    const host = await render(<ChatSearchPanel sessionId={null} projectId="p1" onClose={() => {}} />)

    const sessionBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-search-scope-session"]')!
    const projectBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-search-scope-project"]')!
    expect(sessionBtn.disabled).toBe(true)
    expect(projectBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('короткий запрос → статус «Слишком короткий запрос», запрос не уходит', async () => {
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'ab')
    await waitForSearch()

    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('Query too short')
    expect(searchSessionMessages).not.toHaveBeenCalled()
  })

  it('поиск по сессии: счётчик вхождений (хит × match_count)', async () => {
    searchSessionMessages.mockResolvedValue(SESSION_HITS)
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    expect(searchSessionMessages).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ q: 'hello', limit: 50 }),
    )
    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('1 of 3')
  })

  it('Enter → следующее совпадение, Shift+Enter → предыдущее', async () => {
    searchSessionMessages.mockResolvedValue(SESSION_HITS)
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()
    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('1 of 3')

    await pressKey(input, { key: 'Enter' })
    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('2 of 3')

    await pressKey(input, { key: 'Enter', shiftKey: true })
    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('1 of 3')
  })

  it('Esc закрывает панель', async () => {
    const onClose = vi.fn()
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={onClose} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await pressKey(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('пустой результат → «Ничего не найдено»', async () => {
    searchSessionMessages.mockResolvedValue({ hits: [], has_more: false, next_before: null })
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('Nothing found')
  })

  it('ошибка запроса → статус «Ошибка поиска»', async () => {
    searchSessionMessages.mockRejectedValue(new Error('boom'))
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    expect(host.querySelector('[data-testid="chat-search-status"]')!.textContent).toBe('Search error')
  })

  it('переход к сообщению идёт через мост чата', async () => {
    searchSessionMessages.mockResolvedValue(SESSION_HITS)
    const scrollToMessage = vi.fn(() => true)
    registerChatSearchBridge({
      sessionId: 's1',
      scrollToMessage,
      loadOlder: vi.fn(async () => {}),
      hasOlder: () => false,
    })
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    expect(scrollToMessage).toHaveBeenCalledWith('m1')
  })

  it('переключение области на «Проект» вызывает глобальный поиск', async () => {
    searchGlobal.mockResolvedValue(GLOBAL_RESULT)
    const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" onClose={() => {}} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()
    searchSessionMessages.mockClear()

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-search-scope-project"]')!.click()
    })
    await waitForSearch()

    expect(searchGlobal).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'hello', scope: 'project', projectId: 'p1', limit: 20 }),
    )
    expect(host.querySelector('[data-testid="chat-search-results"]')).not.toBeNull()
  })

  it('клик по сообщению в глобальном списке открывает вкладку и ставит pendingMessageFocus', async () => {
    searchGlobal.mockResolvedValue(GLOBAL_RESULT)
    const onClose = vi.fn()
    const host = await render(<ChatSearchPanel sessionId={null} projectId="p1" onClose={onClose} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    const row = host.querySelector<HTMLElement>('[data-testid="chat-search-result-message"]')!
    await act(async () => {
      row.click()
    })

    const state = useUIStore.getState()
    expect(state.centerTabs[0]?.id).toBe('chat-s3')
    expect(state.activeCenterTabId).toBe('chat-s3')
    expect(state.pendingMessageFocus).toEqual({ sessionId: 's3', messageId: 'm9' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('клик по проекту в глобальном списке выбирает проект', async () => {
    searchGlobal.mockResolvedValue(GLOBAL_RESULT)
    const onClose = vi.fn()
    const host = await render(<ChatSearchPanel sessionId={null} projectId="p1" onClose={onClose} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    const row = host.querySelector<HTMLElement>('[data-testid="chat-search-result-project"]')!
    await act(async () => {
      row.click()
    })

    expect(useUIStore.getState().selectedProjectId).toBe('p2')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('клик по сессии в глобальном списке открывает вкладку чата', async () => {
    searchGlobal.mockResolvedValue(GLOBAL_RESULT)
    const onClose = vi.fn()
    const host = await render(<ChatSearchPanel sessionId={null} projectId="p1" onClose={onClose} />)
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!

    await typeInto(input, 'hello')
    await waitForSearch()

    const row = host.querySelector<HTMLElement>('[data-testid="chat-search-result-session"]')!
    await act(async () => {
      row.click()
    })

    const state = useUIStore.getState()
    expect(state.centerTabs[0]?.id).toBe('chat-s2')
    expect(state.pendingMessageFocus).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('телефон: поле ввода — отдельной строкой над кнопками (не сжимается в одну строку)', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 768px)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
    try {
      const host = await render(<ChatSearchPanel sessionId="s1" projectId="p1" />)
      const input = host.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!
      const inputRow = input.parentElement!
      const scope = host.querySelector<HTMLElement>('[data-testid="chat-search-scope-session"]')!
      // Поле ввода и кнопки области — в разных строках: в строке ввода кнопок области нет.
      expect(inputRow.contains(scope)).toBe(false)
      // Закрытие — в строке ввода (на телефоне), навигация — в строке кнопок.
      expect(inputRow.querySelector('[data-testid="chat-search-close"]')).not.toBeNull()
      const controlsRow = scope.parentElement!.parentElement!
      expect(controlsRow.contains(input)).toBe(false)
      expect(controlsRow.querySelector('[data-testid="chat-search-next"]')).not.toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
