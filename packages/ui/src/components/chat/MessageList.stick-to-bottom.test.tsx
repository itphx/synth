/**
 * Лента чата: рост высоты контента при «приклеен к низу» **не** оставляет зазор
 * у низа и **не** включает затенение снизу.
 *
 * Регресс на репорт владельца: при завершении каждого вызова инструмента лента
 * сдвигалась на 1–2px вверх, а на этапе размышлений не доходила до низа и
 * включала нижнее затенение (`data-scroll-shadow`). Причина — автоскролл
 * реагировал только на объём текста (`livePartsSize`), а маска считалась только
 * по событию `scroll`; здесь проверяется шов `useStickToBottom`: `ResizeObserver`
 * контента ленты видит **факт** роста высоты и доводит прокрутку до максимума.
 *
 * jsdom не считает лэйаут: размеры скролл-контейнера задаёт тест, кадры
 * прогоняются вручную, `ResizeObserver` подменён управляемым моком.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// zustand `persist` (useUIStore) пишет в localStorage — в Node/vitest его нет.
const env = (() => {
  const dims = new WeakMap<Element, { scrollHeight: number; clientHeight: number }>()
  const tops = new WeakMap<Element, number>()
  const queue: FrameRequestCallback[] = []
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

  /** Управляемый `ResizeObserver`: колбэк дёргает тест (jsdom не меняет размеры). */
  class ResizeObserverMock {
    static instances: ResizeObserverMock[] = []
    readonly targets = new Set<Element>()
    private readonly cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
      ResizeObserverMock.instances.push(this)
    }
    observe(target: Element): void {
      this.targets.add(target)
    }
    unobserve(target: Element): void {
      this.targets.delete(target)
    }
    disconnect(): void {
      this.targets.clear()
    }
    /** Эмулировать изменение размеров наблюдаемых узлов. */
    fire(): void {
      this.cb([], this as unknown as ResizeObserver)
    }
  }
  g.ResizeObserver = ResizeObserverMock

  g.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    queue.push(cb)
    return queue.length
  }
  g.cancelAnimationFrame = (): void => {}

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
      tops.set(this, Number.isFinite(value) ? Math.min(Math.max(0, value), max) : 0)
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
    scrollTopOf(el: Element) {
      return tops.get(el) ?? 0
    },
    flushFrame() {
      const cb = queue.shift()
      if (cb) cb(0)
    },
    /** Эмулировать изменение размеров наблюдаемых узлов (как браузер — до отрисовки). */
    async fireResize() {
      await act(async () => {
        for (const instance of [...ResizeObserverMock.instances]) {
          if (instance.targets.size > 0) instance.fire()
        }
      })
    },
    reset() {
      ResizeObserverMock.instances = []
      queue.length = 0
    },
  }
})()

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList } from './MessageList'
import type { MessageData } from '@/stores/chatStore'
import { clearChatScrollMemory } from '@/lib/chatScrollMemory'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    id: 'm1',
    role: 'assistant',
    content: 'ответ',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-10-30T00:00:00Z',
    ...partial,
  }
}

const MESSAGES: MessageData[] = [
  msg({ id: 'm1', index: 0, role: 'user', content: 'привет', turn_id: 't1' }),
  msg({ id: 'm2', index: 1, content: 'ответ 1', turn_id: 't1' }),
]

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
          turn={null}
          retry={null}
          sessionId="s-stick"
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
  const scroller = container.querySelector<HTMLElement>('.chat-scroll-container')
  if (!scroller) throw new Error('скролл-контейнер ленты не найден')
  return scroller
}

/** Прогнать очередь кадров (каждый — в отдельном `act`). */
async function frames(count = 4): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      env.flushFrame()
    })
  }
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  clearChatScrollMemory()
  env.reset()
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
  env.reset()
  clearChatScrollMemory()
})

describe('MessageList — рост контента при «приклеен к низу»', () => {
  it('высота выросла → лента доведена до низа, затенения снизу нет', async () => {
    const scroller = await renderList(MESSAGES)
    env.setLayout(scroller, 4000, 500)
    await frames()

    // Первое открытие — внизу.
    expect(env.scrollTopOf(scroller)).toBe(3500)

    // Завершился вызов инструмента: карточка стала выше (текст частей не менялся).
    env.setLayout(scroller, 4004, 500)
    await env.fireResize()

    expect(env.scrollTopOf(scroller)).toBe(3504)
    expect(4004 - env.scrollTopOf(scroller) - 500).toBeLessThanOrEqual(2)
    // Нижнее затенение не включается: над лентой контент есть — это `top`.
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top')
  })

  it('лента оторвана от низа → рост контента её не тянет вниз', async () => {
    const scroller = await renderList(MESSAGES)
    env.setLayout(scroller, 4000, 500)
    await frames()
    await act(async () => {
      scroller.scrollTop = 1200
      scroller.dispatchEvent(new Event('scroll'))
    })

    env.setLayout(scroller, 4400, 500)
    await env.fireResize()

    expect(env.scrollTopOf(scroller)).toBe(1200)
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top-bottom')
  })
})
