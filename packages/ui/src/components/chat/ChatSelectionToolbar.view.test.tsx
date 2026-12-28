/**
 * ChatSelectionToolbar — быстрый переключатель «Вид и плотность» ленты.
 *
 * Переключатель переехал из шапки (`Header.chat-view.test.tsx`) в плавающий
 * тулбар чата. Тест проверяет: кнопка есть в тулбаре, поповер открывается,
 * переключение вида/плотности сразу меняет стор и уезжает в профиль, а пока
 * поповер открыт — панель остаётся закреплённой.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// persist (zustand) в useUIStore пишет в localStorage — мок для детерминизма.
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

const mocks = vi.hoisted(() => ({
  syncChatViewModeToProfile: vi.fn().mockResolvedValue(undefined),
  syncChatDensityToProfile: vi.fn().mockResolvedValue(undefined),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/profileService', () => ({
  profileService: {
    syncChatViewModeToProfile: mocks.syncChatViewModeToProfile,
    syncChatDensityToProfile: mocks.syncChatDensityToProfile,
  },
}))
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSessionMessages: vi.fn(),
    batchMessages: vi.fn(),
    mergeMessages: vi.fn(),
    addSessionReference: vi.fn(),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { useUIStore } from '@/stores/useUIStore'
import { useChatStore, type MessageData } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION = 's1'
const roots: Array<{ root: Root; container: HTMLElement }> = []

function message(id: string, ord: number): MessageData {
  return {
    id,
    index: ord - 1,
    seq: ord,
    ord,
    role: ord % 2 === 0 ? 'assistant' : 'user',
    content: 'x',
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T17:00:00.000Z',
  }
}

async function renderToolbar(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatSelectionToolbar sessionId={SESSION} />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

/** Кнопка быстрого переключателя (по `data-testid`). */
function trigger(): HTMLButtonElement | null {
  return document.querySelector('[data-testid="chat-view-controls"]') as HTMLButtonElement | null
}

/** Кнопка-сегмент поповера по видимой подписи. */
function segment(label: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
    (b) => b.textContent === label,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useUIStore.setState({
    chatViewMode: 'detailed',
    chatDensity: 'normal',
  })
  useChatStore.setState({
    messagesBySession: { [SESSION]: [message('m-1', 1)] },
    selectionBySession: {},
  } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  // PopoverContent рендерится в портал (document.body) — чистим остатки.
  document.body.innerHTML = ''
})

describe('ChatSelectionToolbar: быстрый переключатель вида и плотности', () => {
  it('кнопка есть в плавающем тулбаре и открывает поповер', async () => {
    const container = await renderToolbar()

    const button = trigger()
    expect(button).not.toBeNull()
    expect(container.contains(button)).toBe(true)
    expect(button!.getAttribute('aria-haspopup')).toBe('dialog')

    await act(async () => {
      button!.click()
    })
    await act(async () => {})

    expect(segment('Detailed')).toBeTruthy()
    expect(segment('Feed')).toBeTruthy()
    expect(segment('Normal')).toBeTruthy()
    expect(segment('Compact')).toBeTruthy()
  })

  it('пока поповер открыт, панель остаётся открытой (pinned)', async () => {
    const container = await renderToolbar()
    const panel = container.querySelector('[data-testid="chat-selection-toolbar"]')!
    expect(panel.parentElement?.dataset.open).toBe('false')

    await act(async () => {
      trigger()!.click()
    })
    await act(async () => {})

    expect(panel.parentElement?.dataset.open).toBe('true')
  })

  it('переключение вида и плотности сразу меняет стор и уезжает в профиль', async () => {
    await renderToolbar()

    await act(async () => {
      trigger()!.click()
    })
    await act(async () => {})

    await act(async () => {
      segment('Feed')!.click()
    })
    await act(async () => {})

    expect(useUIStore.getState().chatViewMode).toBe('feed')
    expect(mocks.syncChatViewModeToProfile).toHaveBeenCalledWith('feed')

    await act(async () => {
      segment('Compact')!.click()
    })
    await act(async () => {})

    expect(useUIStore.getState().chatDensity).toBe('compact')
    expect(mocks.syncChatDensityToProfile).toHaveBeenCalledWith('compact')
  })

  it('переключатель виден и в режиме выделения', async () => {
    useChatStore.setState({
      messagesBySession: { [SESSION]: [message('m-1', 1)] },
      selectionBySession: { [SESSION]: { mode: true, ids: new Set<string>() } },
    } as never)

    const container = await renderToolbar()
    expect(container.querySelector('[data-testid="chat-selection-exit"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-view-controls"]')).not.toBeNull()
  })
})
