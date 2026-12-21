/**
 * Императивный `scrollToAnchor` ленты и рейлы-навигаторы: прокрутка к группе по
 * ключу и к сообщению по id (невиртуализированная лента — меняет `scrollTop`),
 * `false` при отсутствии цели, появление рейлов с 1 якоря на рейл (MIN_RAIL_ANCHORS).
 *
 * jsdom не считает лэйаут: `scrollTop`/`scrollHeight`/`clientHeight`/`offsetTop`
 * задаются моком (как в `MessageList.scroll-memory.test.tsx`).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const env = vi.hoisted(() => {
  const dims = new WeakMap<Element, { scrollHeight: number; clientHeight: number }>()
  const tops = new WeakMap<Element, number>()
  const offsets = new WeakMap<Element, number>()
  const g = globalThis as unknown as Record<string, unknown>

  const lsData = new Map<string, string>()
  const ls = {
    getItem: (k: string) => lsData.get(k) ?? null,
    setItem: (k: string, v: string) => {
      lsData.set(k, v)
    },
    removeItem: (k: string) => {
      lsData.delete(k)
    },
    clear: () => {
      lsData.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }

  if (typeof g.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    g.ResizeObserver = ResizeObserverStub
  }

  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return dims.get(this)?.scrollHeight ?? 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return dims.get(this)?.clientHeight ?? 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return tops.get(this) ?? 0
    },
    set(value: number) {
      const layout = dims.get(this)
      const max = layout ? Math.max(0, layout.scrollHeight - layout.clientHeight) : 0
      const next = Number.isFinite(value) ? Math.min(Math.max(0, value), max) : 0
      tops.set(this, next)
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get() {
      return offsets.get(this) ?? 0
    },
  })
  ;(HTMLElement.prototype as unknown as { scrollTo: (arg: number | ScrollToOptions) => void }).scrollTo =
    function scrollTo(this: HTMLElement, arg: number | ScrollToOptions) {
      this.scrollTop = typeof arg === 'number' ? arg : (arg?.top ?? 0)
    }

  return {
    setLayout(el: Element, scrollHeight: number, clientHeight: number) {
      dims.set(el, { scrollHeight, clientHeight })
    },
    setOffset(el: Element, value: number) {
      offsets.set(el, value)
    },
    scrollTopOf(el: Element) {
      return tops.get(el) ?? 0
    },
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList, type MessageListHandle } from './MessageList'
import type { MessageData } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: 'ответ',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T00:00:00Z',
    ...partial,
  }
}

/** 3 промпта + 3 ответа → 6 групп (по 3 якоря на рейл). */
function threeTurns(): MessageData[] {
  const out: MessageData[] = []
  for (let i = 0; i < 3; i++) {
    out.push(
      msg({
        id: `u${i}`,
        index: i * 2,
        ord: i * 2 + 1,
        role: 'user',
        content: `вопрос ${i}`,
        author: 'alice',
      }),
      msg({
        id: `a${i}`,
        index: i * 2 + 1,
        ord: i * 2 + 2,
        role: 'assistant',
        turn_id: `t${i}`,
        content: `ответ ${i}`,
      }),
    )
  }
  return out
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderList(
  messages: MessageData[],
  handleRef?: React.RefObject<MessageListHandle | null>,
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MessageList
          ref={handleRef}
          messages={messages}
          turn={null}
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

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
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
  vi.clearAllMocks()
})

describe('MessageList — scrollToAnchor', () => {
  it('прокручивает к группе по groupKey и к сообщению по messageId (невиртуализированная лента)', async () => {
    const handleRef = React.createRef<MessageListHandle | null>()
    const container = await renderList(threeTurns(), handleRef)

    const scrollEl = container.querySelector<HTMLElement>('.chat-scroll-container')!
    env.setLayout(scrollEl, 2000, 500)
    const groupEls = Array.from(container.querySelectorAll<HTMLElement>('[data-group-key]'))
    expect(groupEls).toHaveLength(6)
    groupEls.forEach((el, i) => env.setOffset(el, 100 + i * 200))

    const handle = handleRef.current!
    expect(handle).not.toBeNull()

    let ok = false
    await act(async () => {
      ok = handle.scrollToAnchor({ groupKey: groupEls[2]!.dataset.groupKey! })
    })
    expect(ok).toBe(true)
    expect(env.scrollTopOf(scrollEl)).toBe(100 + 2 * 200 - 12)

    await act(async () => {
      ok = handle.scrollToAnchor({ messageId: 'a2' })
    })
    expect(ok).toBe(true)
    expect(env.scrollTopOf(scrollEl)).toBe(100 + 5 * 200 - 12)
  })

  it('подсвечивает цель перехода: пузырь сообщения получает класс chat-message-flash', async () => {
    const handleRef = React.createRef<MessageListHandle | null>()
    const container = await renderList(threeTurns(), handleRef)
    const scrollEl = container.querySelector<HTMLElement>('.chat-scroll-container')!
    env.setLayout(scrollEl, 2000, 500)
    const groupEls = Array.from(container.querySelectorAll<HTMLElement>('[data-group-key]'))
    groupEls.forEach((el, i) => env.setOffset(el, 100 + i * 200))

    await act(async () => {
      handleRef.current!.scrollToAnchor({ messageId: 'a2' })
    })
    // Класс вешается в requestAnimationFrame (элемент может дорисоваться позже).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
    })
    const bubble = container.querySelector('[data-message-id="a2"] [data-bubble]')
    expect(bubble).not.toBeNull()
    expect(bubble!.classList.contains('chat-message-flash')).toBe(true)
  })

  it('отсутствующая цель → false, позиция не меняется', async () => {    const handleRef = React.createRef<MessageListHandle | null>()
    const container = await renderList(threeTurns(), handleRef)
    const scrollEl = container.querySelector<HTMLElement>('.chat-scroll-container')!
    env.setLayout(scrollEl, 2000, 500)
    const groupEls = Array.from(container.querySelectorAll<HTMLElement>('[data-group-key]'))
    groupEls.forEach((el, i) => env.setOffset(el, 100 + i * 200))
    // Дать автоскроллу «приклеен к низу» отработать кадр — дальше позиция стабильна.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })

    const before = env.scrollTopOf(scrollEl)
    let ok = true
    await act(async () => {
      ok = handleRef.current!.scrollToAnchor({ groupKey: 'turn:nope' })
    })
    expect(ok).toBe(false)
    await act(async () => {
      ok = handleRef.current!.scrollToAnchor({ messageId: 'missing' })
    })
    expect(ok).toBe(false)
    expect(env.scrollTopOf(scrollEl)).toBe(before)
  })
})

describe('MessageList — рейлы навигатора', () => {
  it('при ≥1 якоре на рейл и курсоре у границы чата появляются оба рейла', async () => {
    const container = await renderList([
      msg({ id: 'u0', index: 0, ord: 1, role: 'user', content: 'вопрос 0', author: 'alice' }),
      msg({ id: 'a0', index: 1, ord: 2, role: 'assistant', turn_id: 't0', content: 'ответ 0' }),
    ])
    // Шкалы появляются только при приближении курсора к границе области чата:
    // в jsdom ширина контейнера нулевая, поэтому x=0 — и левая, и правая зоны.
    const area = container.querySelector<HTMLElement>('.relative.flex-1.overflow-hidden')!
    await act(async () => {
      area.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 100 }))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })

    expect(container.querySelector('[data-testid="chat-navigator-rail-prompt"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-navigator-rail-answer"]')).not.toBeNull()
    expect(
      container.querySelectorAll('[data-testid="chat-navigator-rail-prompt"] button[data-anchor-id]'),
    ).toHaveLength(1)
    expect(
      container.querySelectorAll('[data-testid="chat-navigator-rail-answer"] button[data-anchor-id]'),
    ).toHaveLength(1)
  })

  it('пустая лента — рейлов нет; при 1 ходе видны оба рейла', async () => {
    const empty = await renderList([])
    expect(empty.querySelector('[data-testid="chat-navigator-rail-prompt"]')).toBeNull()
    expect(empty.querySelector('[data-testid="chat-navigator-rail-answer"]')).toBeNull()

    const container = await renderList([
      msg({ id: 'u0', index: 0, ord: 1, role: 'user', content: 'вопрос 0' }),
      msg({ id: 'a0', index: 1, ord: 2, role: 'assistant', turn_id: 't0', content: 'ответ 0' }),
    ])
    const area = container.querySelector<HTMLElement>('.relative.flex-1.overflow-hidden')!
    await act(async () => {
      area.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 100 }))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })

    expect(container.querySelector('[data-testid="chat-navigator-rail-prompt"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-navigator-rail-answer"]')).not.toBeNull()
  })
})
