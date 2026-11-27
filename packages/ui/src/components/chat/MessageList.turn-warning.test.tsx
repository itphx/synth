/**
 * Событие `turn.warning` → нейтральная пометка в **блоке хода** (ADR-118 §1).
 *
 * Проверяется сквозной путь UI: событие шины → `transportStore` → `chatStore`
 * → плашка `TurnWarningNotice` внизу блока того хода, к которому относится
 * пометка. Чужие ходы пометку не получают.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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

// MessageList создаёт ResizeObserver, ScrollableOverlay проверяет его наличие.
vi.hoisted(() => {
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
})

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  useNotification: () => ({ notify: vi.fn() }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList } from './MessageList'
import { createDispatcher } from '@/stores/transportStore'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { resetChatStore } from '@/stores/testUtils'
import type { WSEvent } from '@/lib/api/transport'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const dispatch = createDispatcher()

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-10-30T00:00:00Z',
    ...partial,
  }
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderList(messages: MessageData[]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MessageList
          messages={messages}
          sessionId={SID}
          onCopy={() => {}}
          onToggle={() => {}}
          onPin={() => {}}
          onDelete={() => {}}
          onRetry={() => {}}
          onDebug={() => {}}
          onFork={() => {}}
        />
      </I18nProvider>,
    )
  })
  return container
}

function warningEvent(turnId: string): WSEvent {
  return { type: 'turn.warning', session_id: SID, data: { turnId, kind: 'no-action-after-error' } }
}

function turnMessages(): MessageData[] {
  return [
    msg({ id: 'u1', index: 0, ord: 1, role: 'user', turn_id: 't1', content: 'Вопрос' }),
    msg({
      id: 'a-step0',
      index: 1,
      ord: 2,
      turn_id: 't1',
      step_index: 0,
      status: 'completed',
      content: 'Проверяю результат',
    }),
    msg({
      id: 'a-final',
      index: 2,
      ord: 3,
      turn_id: 't1',
      step_index: 1,
      status: 'completed',
      content: 'Готово, всё сделано',
    }),
  ]
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  resetChatStore()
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

describe('MessageList: пометка хода по turn.warning', () => {
  it('событие → нейтральная плашка в блоке хода', async () => {
    await act(async () => {
      dispatch(warningEvent('t1'))
    })

    const container = await renderList(turnMessages())

    const block = container.querySelector('[data-testid="turn-block"]') as HTMLElement | null
    expect(block).not.toBeNull()
    const notice = block!.querySelector('[data-testid="turn-warning-notice"]') as HTMLElement | null
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('Check the result')
    // Пометка — внизу блока, после сегментов.
    expect(block!.lastElementChild?.querySelector('[data-testid="turn-warning-notice"]')).not.toBeNull()
  })

  it('без события плашки нет', async () => {
    const container = await renderList(turnMessages())
    expect(container.querySelector('[data-testid="turn-warning-notice"]')).toBeNull()
  })

  it('пометка чужого хода не появляется в этом блоке', async () => {
    await act(async () => {
      dispatch(warningEvent('t-other'))
    })

    const container = await renderList(turnMessages())
    expect(container.querySelector('[data-testid="turn-warning-notice"]')).toBeNull()
  })

  it('пометка живёт в сторе и переживает повторный рендер списка', async () => {
    await act(async () => {
      dispatch(warningEvent('t1'))
    })
    const first = await renderList(turnMessages())
    expect(first.querySelector('[data-testid="turn-warning-notice"]')).not.toBeNull()

    // Новый рендер (например, после перечитывания истории) — пометка на месте.
    const second = await renderList(turnMessages())
    expect(second.querySelector('[data-testid="turn-warning-notice"]')).not.toBeNull()
    expect(useChatStore.getState().turnWarningsBySession[SID]?.['t1']).toEqual(['no-action-after-error'])
  })
})
