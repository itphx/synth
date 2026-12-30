/**
 * Восстановление позиции прокрутки ленты — **на сессию**.
 *
 * Регресс на баг владельца: открыта основная сессия, лента внизу; переход в
 * дочернюю сессию (саб-агент) и обратно оставлял ленту основной там, где её
 * оставили в дочерней (прокрутили начало прогона ребёнка — основная
 * открывалась вверху), а автоскролл вниз не срабатывал, потому что флаг
 * «приклеен к низу» (`autoScroll`) тоже был чужим.
 *
 * Причина в том, что вкладки чата переключаются **без размонтирования**
 * `MessageList` (`CenterPanel` рендерит `<ChatTab tab={…}>` без `key`): позиция
 * и флаг живут в компоненте, а не в сессии. Здесь это воспроизводится как
 * смена `sessionId` у того же экземпляра компонента.
 *
 * jsdom не считает лэйаут, поэтому размеры скролл-контейнера задаются моком
 * (`setLayout`), а кадры `requestAnimationFrame` прогоняются вручную — именно
 * на них держится «восстановить после фактической отрисовки».
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// zustand `persist` (useUIStore) пишет в localStorage — в Node/vitest его нет.
const env = vi.hoisted(() => {
  const dims = new WeakMap<Element, { scrollHeight: number; clientHeight: number }>()
  const tops = new WeakMap<Element, number>()
  const queue: FrameRequestCallback[] = []
  const cancelled = new Set<number>()
  const scrollQueue: HTMLElement[] = []
  const scrollQueued = new WeakSet<Element>()
  /** Абсолютные (в контенте) координаты групп для эмуляции rect'ов. */
  const groupAbs = new WeakMap<Element, { top: number; height: number; scrollEl: Element }>()
  let nextId = 1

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

  // MessageList/ScrollableOverlay проверяют наличие ResizeObserver.
  if (typeof g.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    g.ResizeObserver = ResizeObserverStub
  }

  // Кадры — под ручным управлением: на них держится восстановление позиции и
  // троттлинг записи в память.
  g.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextId
    nextId += 1
    queue.push((time) => {
      if (!cancelled.has(id)) cb(time)
    })
    return id
  }
  g.cancelAnimationFrame = (id: number): void => {
    cancelled.add(id)
  }

  function makeRect(top: number, height: number): DOMRect {
    return {
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 500,
      width: 500,
      x: 0,
      y: top,
      toJSON: () => {},
    } as DOMRect
  }

  function queueScroll(el: HTMLElement): void {
    if (scrollQueued.has(el)) return
    scrollQueued.add(el)
    scrollQueue.push(el)
  }

  // Прокрутка: `scrollHeight`/`clientHeight` задаёт тест, `scrollTop` ведёт себя
  // как в браузере — ограничивается фактической высотой, а **меняющее значение**
  // присваивание ставит событие `scroll` в очередь (как в браузере).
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
      const prev = tops.get(this) ?? 0
      tops.set(this, next)
      if (next !== prev && this instanceof HTMLElement) queueScroll(this)
    },
  })
  ;(HTMLElement.prototype as unknown as { scrollTo: (arg: number | ScrollToOptions) => void }).scrollTo =
    function scrollTo(this: HTMLElement, arg: number | ScrollToOptions) {
      this.scrollTop = typeof arg === 'number' ? arg : (arg?.top ?? 0)
    }
  // jsdom не считает лэйаут: rect'ы скролл-контейнера и групп задаёт тест.
  ;(HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
    function getBoundingClientRect(this: HTMLElement): DOMRect {
      const abs = groupAbs.get(this)
      if (abs) {
        const scrollTop = tops.get(abs.scrollEl) ?? 0
        return makeRect(abs.top - scrollTop, abs.height)
      }
      const layout = dims.get(this)
      if (layout && layout.clientHeight > 0) return makeRect(0, layout.clientHeight)
      return makeRect(0, 0)
    }

  return {
    setLayout(el: Element, scrollHeight: number, clientHeight: number) {
      dims.set(el, { scrollHeight, clientHeight })
    },
    dropLayout(el: Element) {
      dims.delete(el)
    },
    /**
     * Разложить группы по вертикали (абсолютные tops от начала контента):
     * rect группы в тесте = её абсолютный top минус текущий `scrollTop`.
     */
    setGroupLayout(scrollEl: Element, entries: Array<{ key: string; height: number }>) {
      let top = 0
      const nodes = scrollEl.querySelectorAll<HTMLElement>('[data-group-key]')
      for (const entry of entries) {
        for (const node of nodes) {
          if (node.dataset.groupKey === entry.key) {
            groupAbs.set(node, { top, height: entry.height, scrollEl })
            break
          }
        }
        top += entry.height
      }
    },
    scrollTopOf(el: Element) {
      return tops.get(el) ?? 0
    },
    queueScroll(el: HTMLElement) {
      queueScroll(el)
    },
    /**
     * Один кадр браузера: сначала доставляются накопленные события `scroll`
     * (программное присваивание `scrollTop` в браузере их тоже рождает), затем
     * один `requestAnimationFrame`-колбэк.
     */
    flushFrame() {
      while (scrollQueue.length > 0) {
        const el = scrollQueue.shift()!
        scrollQueued.delete(el)
        el.dispatchEvent(new Event('scroll'))
      }
      const cb = queue.shift()
      if (cb) cb(0)
    },
    pendingFrames() {
      return queue.length
    },
    resetFrames() {
      queue.length = 0
      cancelled.clear()
      scrollQueue.length = 0
    },
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList } from './MessageList'
import type { MessageData } from '@/stores/chatStore'
import { clearChatScrollMemory, readChatScroll, rememberChatScroll } from '@/lib/chatScrollMemory'
import { SCROLL_RESTORE_MAX_MS } from '@/lib/chatScrollRestore'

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

/** Лента основной сессии (4 сообщения / 2 хода). */
const MAIN_MESSAGES: MessageData[] = [
  msg({ id: 'm1', index: 0, role: 'user', content: 'привет', turn_id: 't1' }),
  msg({ id: 'm2', index: 1, content: 'ответ 1', turn_id: 't1' }),
  msg({ id: 'm3', index: 2, role: 'user', content: 'ещё', turn_id: 't2' }),
  msg({ id: 'm4', index: 3, content: 'ответ 2', turn_id: 't2' }),
]

/** Лента дочерней сессии (саб-агент) — короче основной. */
const CHILD_MESSAGES: MessageData[] = [
  msg({ id: 'c1', index: 0, role: 'user', content: 'задача', turn_id: 'ct1' }),
  msg({ id: 'c2', index: 1, content: 'шаг 1', turn_id: 'ct1' }),
]

interface ListHarness {
  root: Root
  container: HTMLElement
  /** Смена сессии у того же экземпляра компонента (как при переключении вкладок). */
  render: (sessionId: string, messages: MessageData[]) => Promise<void>
  unmount: () => Promise<void>
}

const harnesses: ListHarness[] = []

async function renderList(
  sessionId: string,
  messages: MessageData[],
): Promise<ListHarness> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const draw = async (sid: string, list: MessageData[]) => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <MessageList
            messages={list}
            turn={null}
            sessionId={sid}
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
  }
  const harness: ListHarness = {
    root,
    container,
    render: draw,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
  harnesses.push(harness)
  await draw(sessionId, messages)
  return harness
}

function scrollEl(container: ParentNode): HTMLElement {
  const el = container.querySelector<HTMLElement>('.chat-scroll-container')
  if (!el) throw new Error('скролл-контейнер ленты не найден')
  return el
}

/** Прогнать очередь кадров (каждый — в отдельном `act`). */
async function frames(count = 8): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      env.flushFrame()
    })
  }
}

/**
 * Пользователь прокрутил ленту: присваивание `scrollTop` само ставит `scroll`
 * в очередь (как в браузере), дублировать `dispatchEvent` не нужно; если
 * значение не изменилось — событие всё равно доставляем (это действие человека).
 */
async function userScroll(el: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    el.scrollTop = top
    env.queueScroll(el)
  })
  await frames(8)
}

/**
 * Программный сдвиг в низ — клик по кнопке «вниз» (так лента возвращается к
 * низу после сбоя провайдера: `requestHistoryRefresh` → `mergeHistory` →
 * перезамер высоты, а позицию доводит `scrollToBottom`).
 */
async function clickScrollToBottom(container: ParentNode): Promise<void> {
  const button = container.querySelector<HTMLElement>('[data-testid="scroll-to-bottom"]')
  if (!button) throw new Error('кнопка «вниз» не отрисована')
  await act(async () => {
    button.click()
  })
  await frames(8)
}

/**
 * Смена сессии с заранее известной высотой её ленты.
 *
 * Контейнер прокрутки при переключении вкладок чата — **тот же DOM-узел**
 * (компонент не размонтируется), а в браузере к моменту коммита высота уже
 * новая; поэтому размеры ставим до рендера, иначе старая (короткая) высота
 * обрежет восстанавливаемую позицию и исказит сценарий.
 */
async function switchSession(
  harness: ListHarness,
  sessionId: string,
  messages: MessageData[],
  layout: { scrollHeight: number; clientHeight: number },
): Promise<HTMLElement> {
  const el = scrollEl(harness.container)
  env.setLayout(el, layout.scrollHeight, layout.clientHeight)
  await harness.render(sessionId, messages)
  return el
}

/** Ключи групп `MAIN_MESSAGES` в порядке ленты (см. `messageGroups.ts`). */
const MAIN_GROUP_KEYS = ['turn:t1:m1', 'turn:t1:m2', 'turn:t2:m3', 'turn:t2:m4']

/** Разложить 4 группы `MAIN_MESSAGES` заданными высотами (в контенте, от 0). */
function layoutMainGroups(el: HTMLElement, heights: number[], clientHeight = 500): void {
  const total = heights.reduce((sum, h) => sum + h, 0)
  env.setLayout(el, total, clientHeight)
  env.setGroupLayout(
    el,
    MAIN_GROUP_KEYS.map((key, i) => ({ key, height: heights[i] ?? 0 })),
  )
}


beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  clearChatScrollMemory()
  env.resetFrames()
})

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!
    await harness.unmount()
  }
  // Дождаться debounce прокрутки `@tanstack/react-virtual` (`isScrollingResetDelay`,
  // 150 мс): его таймер не отменяется при unmount. Если дать ему сработать уже после
  // закрытия jsdom, React (`resolveUpdatePriority`) падает с `window is not defined`
  // и Vitest засчитывает это unhandled-ошибкой всему прогону.
  await new Promise((resolve) => setTimeout(resolve, 200))
  document.body.innerHTML = ''
  env.resetFrames()
  clearChatScrollMemory()
  vi.clearAllMocks()
})

describe('MessageList — позиция прокрутки на сессию', () => {
  it('был внизу → ушёл в дочернюю сессию → вернулся → лента снова внизу', async () => {
    const harness = await renderList('s-main', MAIN_MESSAGES)
    let el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()

    // Первое открытие — как раньше: лента внизу.
    expect(env.scrollTopOf(el)).toBe(3500)
    await userScroll(el, 3500)
    expect(readChatScroll('s-main')).toEqual({ atBottom: true, scrollTop: 3500 })

    // Переход в дочернюю сессию: тот же экземпляр компонента, другой sessionId.
    el = await switchSession(harness, 's-child', CHILD_MESSAGES, { scrollHeight: 800, clientHeight: 500 })
    await frames()
    // В дочерней ленте человек ушёл в начало прогона — «приклеенности» к низу нет.
    await userScroll(el, 0)
    expect(readChatScroll('s-child')).toEqual({ atBottom: false, scrollTop: 0 })

    // Возврат в основную: позиция — из памяти основной сессии, а не из дочерней.
    el = await switchSession(harness, 's-main', MAIN_MESSAGES, { scrollHeight: 4000, clientHeight: 500 })
    await frames()

    expect(env.scrollTopOf(el)).toBe(3500)
  })

  it('был в середине ленты → вернулся → та же позиция (а не низ)', async () => {
    const harness = await renderList('s-main', MAIN_MESSAGES)
    let el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()

    await userScroll(el, 1200)
    expect(readChatScroll('s-main')).toEqual({ atBottom: false, scrollTop: 1200 })

    el = await switchSession(harness, 's-child', CHILD_MESSAGES, { scrollHeight: 800, clientHeight: 500 })
    await frames()

    el = await switchSession(harness, 's-main', MAIN_MESSAGES, { scrollHeight: 4000, clientHeight: 500 })
    await frames()

    expect(env.scrollTopOf(el)).toBe(1200)
  })

  it('середина → программный сдвиг в низ → возврат → лента внизу (а не в середине)', async () => {
    const harness = await renderList('s-main', MAIN_MESSAGES)
    let el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()

    // Человек ушёл в середину ленты — именно это и запоминается.
    await userScroll(el, 1200)
    expect(readChatScroll('s-main')).toEqual({ atBottom: false, scrollTop: 1200 })

    // Программный сдвиг в низ (кнопка «вниз»): событий `scroll` от него нет,
    // поэтому память обязана получить **целевое** состояние, а не старую середину.
    await clickScrollToBottom(harness.container)
    expect(env.scrollTopOf(el)).toBe(3500)

    el = await switchSession(harness, 's-child', CHILD_MESSAGES, { scrollHeight: 800, clientHeight: 500 })
    await frames()

    el = await switchSession(harness, 's-main', MAIN_MESSAGES, { scrollHeight: 4000, clientHeight: 500 })
    await frames()

    expect(env.scrollTopOf(el)).toBe(3500)
  })

  it('уменьшение высоты во время восстановления не обрывает его', async () => {
    // Запомнена середина ленты.
    rememberChatScroll('s-main', { atBottom: false, scrollTop: 1200 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames(2)
    expect(env.scrollTopOf(el)).toBe(1200)

    // Высота просела (перезамер виртуализатора) — браузер клипует позицию.
    // Это не ручная прокрутка: восстановление обязано продолжиться.
    env.setLayout(el, 1000, 500)
    el.scrollTop = 1200
    await frames(2)
    expect(env.scrollTopOf(el)).toBe(500)

    // Высота вернулась — позиция доведена до запомненной, а не брошена на клипе.
    env.setLayout(el, 4000, 500)
    await frames(2)
    expect(env.scrollTopOf(el)).toBe(1200)
  })

  it('позиция восстанавливается после фактической отрисовки ленты (пустой контейнер — не повод прыгать)', async () => {
    // Запоминаем «приклеен к низу» на первой ленте.
    const first = await renderList('s-main', MAIN_MESSAGES)
    let el = scrollEl(first.container)
    env.setLayout(el, 4000, 500)
    await frames()
    await userScroll(el, 3500)
    await first.unmount()

    // Возврат: сообщения ещё не отрисованы (высота ленты нулевая).
    const second = await renderList('s-main', [])
    el = scrollEl(second.container)
    await frames(3)
    expect(env.scrollTopOf(el)).toBe(0)

    // Лента отрисовалась — только теперь позиция доводится до низа.
    env.setLayout(el, 4000, 500)
    await frames()
    expect(env.scrollTopOf(el)).toBe(3500)
  })

  it('запомненная позиция ограничивается фактической высотой ленты', async () => {
    // В памяти — позиция с большой ленты (например, до перезагрузки данных).
    rememberChatScroll('s-main', { atBottom: false, scrollTop: 9000 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()

    expect(env.scrollTopOf(el)).toBe(3500)
  })

  it('новое сообщение при «приклеен к низу» прокручивает ленту вниз', async () => {
    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()
    await userScroll(el, 3500)

    // Новое сообщение — лента выросла.
    await harness.render('s-main', [...MAIN_MESSAGES, msg({ id: 'm5', index: 4, content: 'ответ 3', turn_id: 't3' })])
    env.setLayout(el, 4600, 500)
    await frames()

    expect(env.scrollTopOf(el)).toBe(4100)
  })

  it('незнакомая сессия открывается внизу и после восстановления запоминает итог', async () => {
    const harness = await renderList('s-new', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames()

    // Нет записи в памяти — лента всё равно открывается внизу.
    expect(env.scrollTopOf(el)).toBe(3500)
    // Завершение restore пишет в память **итоговое** состояние (раньше здесь
    // оставался null до первого `scroll`/cleanup).
    expect(readChatScroll('s-new')).toEqual({ atBottom: true, scrollTop: 3500 })
  })

  it('restore в низ: высота растёт, scroll-события идут — лента внизу, autoScroll=true', async () => {
    rememberChatScroll('s-main', { atBottom: true, scrollTop: 1500 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 2000, 500)
    await frames(1)

    // Высота растёт в нескольких кадрах (как мерит виртуализатор); программные
    // присваивания `scrollTop` рождают `scroll` — они не должны сбрасывать
    // autoScroll и писать транзитный снимок в память.
    let height = 2000
    for (const next of [2400, 2800, 3200, 3600, 4000]) {
      height = next
      env.setLayout(el, height, 500)
      await frames(1)
      // Транзитный зазор между кадрами restore не показывает кнопку «вниз»
      // (в браузере присваивание scrollTop рождает scroll на каждом кадре).
      expect(harness.container.querySelector('[data-testid="scroll-to-bottom"]')).toBeNull()
    }
    await frames(10)

    expect(env.scrollTopOf(el)).toBe(3500)
    expect(readChatScroll('s-main')).toEqual({ atBottom: true, scrollTop: 3500 })
    // autoScroll остался true: новое сообщение и рост высоты тянут ленту вниз.
    await harness.render('s-main', [
      ...MAIN_MESSAGES,
      msg({ id: 'm5', index: 4, role: 'user', content: 'ещё', turn_id: 't3' }),
    ])
    env.setLayout(el, 4600, 500)
    await frames(10)
    expect(env.scrollTopOf(el)).toBe(4100)
  })

  it('restore в середину: высота растёт, scroll-события идут — позиция по якорю, autoScroll=false', async () => {
    rememberChatScroll('s-main', {
      atBottom: false,
      scrollTop: 1200,
      anchor: { groupKey: 'turn:t1:m2', offset: -200 },
    })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    layoutMainGroups(el, [700, 700, 700, 700])
    await frames(1)
    for (const heights of [
      [900, 800, 800, 800],
      [1200, 900, 900, 900],
    ]) {
      layoutMainGroups(el, heights)
      await frames(1)
    }
    layoutMainGroups(el, [1500, 1000, 1000, 1000])
    await frames(10)

    // Группа `turn:t1:m2` теперь на 1500 в контенте; offset −200 → 1700.
    expect(env.scrollTopOf(el)).toBe(1700)
    const saved = readChatScroll('s-main')
    expect(saved?.atBottom).toBe(false)
    expect(saved?.scrollTop).toBe(1700)
    expect(saved?.anchor).toEqual({ groupKey: 'turn:t1:m2', offset: -200 })
    // autoScroll=false: рост высоты и новое сообщение ленту не тянут.
    await harness.render('s-main', [
      ...MAIN_MESSAGES,
      msg({ id: 'm5', index: 4, role: 'user', content: 'ещё', turn_id: 't3' }),
    ])
    env.setLayout(el, 4800, 500)
    await frames(8)
    expect(env.scrollTopOf(el)).toBe(1700)
  })

  it('правка scrollTop извне (эмуляция resizeItem) не обрывает restore', async () => {
    rememberChatScroll('s-main', { atBottom: false, scrollTop: 1200 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames(1)
    expect(env.scrollTopOf(el)).toBe(1200)

    // Между кадрами виртуализатор/браузер сдвинул `scrollTop` без ввода человека.
    await act(async () => {
      el.scrollTop = 1150
    })
    await frames(10)

    expect(env.scrollTopOf(el)).toBe(1200)
    expect(readChatScroll('s-main')).toEqual({ atBottom: false, scrollTop: 1200 })
  })

  it('wheel во время restore прекращает его — позиция остаётся за пользователем', async () => {
    rememberChatScroll('s-main', { atBottom: true, scrollTop: 1500 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 2000, 500)
    await frames(2)
    expect(env.scrollTopOf(el)).toBe(1500)

    // Человек начал крутить колесо — restore обязан замолчать и не доводить
    // ленту по кадрам на выросшую высоту.
    await act(async () => {
      el.dispatchEvent(new Event('wheel'))
    })
    env.setLayout(el, 4000, 500)
    await frames(8)
    expect(env.scrollTopOf(el)).toBe(1500)
  })

  it('якорь: сверху вставили сообщения — возврат ставит ту же группу с тем же offset', async () => {
    const older: MessageData[] = [
      msg({ id: 'm0', index: 0, role: 'user', content: 'ранее', turn_id: 't0', ord: 1 }),
      msg({ id: 'm0a', index: 1, content: 'ранее ответ', turn_id: 't0', ord: 2 }),
    ]
    const base: MessageData[] = [
      msg({ id: 'm1', index: 2, role: 'user', content: 'привет', turn_id: 't1', ord: 10 }),
      msg({ id: 'm2', index: 3, content: 'ответ 1', turn_id: 't1', ord: 11 }),
    ]
    const baseKeys = ['turn:t1:m1', 'turn:t1:m2']

    const harness = await renderList('s-main', base)
    let el = scrollEl(harness.container)
    env.setLayout(el, 2000, 500)
    env.setGroupLayout(el, [
      { key: baseKeys[0]!, height: 1000 },
      { key: baseKeys[1]!, height: 1000 },
    ])
    await frames(8)
    // Человек остановился на середине: сверху видна группа `turn:t1:m1` с offset −600.
    await userScroll(el, 600)
    const stored = readChatScroll('s-main')
    expect(stored).toEqual({
      atBottom: false,
      scrollTop: 600,
      anchor: { groupKey: 'turn:t1:m1', offset: -600 },
    })

    await switchSession(harness, 's-child', CHILD_MESSAGES, { scrollHeight: 800, clientHeight: 500 })
    await frames(8)

    // Вернулись, а сверху уже догружены/вставлены два сообщения (2 группы 400+500).
    const withOlder = [...older, ...base]
    el = await switchSession(harness, 's-main', withOlder, { scrollHeight: 2900, clientHeight: 500 })
    env.setGroupLayout(el, [
      { key: 'turn:t0:m0', height: 400 },
      { key: 'turn:t0:m0a', height: 500 },
      { key: baseKeys[0]!, height: 1000 },
      { key: baseKeys[1]!, height: 1000 },
    ])
    await frames(10)

    // Старый абсолютный px (600) указывал бы на другое место; якорь ставит ту же
    // группу с тем же offset: 900 (её новый top) + 600 = 1500.
    expect(env.scrollTopOf(el)).toBe(1500)
    const restored = readChatScroll('s-main')
    expect(restored?.scrollTop).toBe(1500)
    expect(restored?.anchor).toEqual({ groupKey: 'turn:t1:m1', offset: -600 })
  })

  it('unmount во время restore не пишет транзитное состояние в память', async () => {
    rememberChatScroll('s-main', { atBottom: false, scrollTop: 1200 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames(1)

    // Высота просела, браузер клипует scrollTop — приходит `scroll`.
    env.setLayout(el, 1000, 500)
    await act(async () => {
      el.scrollTop = 1200
    })
    await frames(1)
    await harness.unmount()

    // Транзитный клип (500, «внизу») в память не попал — осталось сохранённое.
    expect(readChatScroll('s-main')).toEqual({ atBottom: false, scrollTop: 1200 })
  })

  it('unmount после restore пишет в память итоговое состояние', async () => {
    rememberChatScroll('s-main', {
      atBottom: false,
      scrollTop: 1200,
      anchor: { groupKey: 'turn:t1:m2', offset: -200 },
    })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    layoutMainGroups(el, [1500, 1000, 1000, 1000])
    await frames(10)
    expect(env.scrollTopOf(el)).toBe(1700)

    await harness.unmount()
    expect(readChatScroll('s-main')).toEqual({
      atBottom: false,
      scrollTop: 1700,
      anchor: { groupKey: 'turn:t1:m2', offset: -200 },
    })
  })

  it('таймаут restore при atBottom: true — лента остаётся приклеенной к низу', async () => {
    const realNow = Date.now()
    let now = realNow
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      rememberChatScroll('s-main', { atBottom: true, scrollTop: 1500 })
      const harness = await renderList('s-main', MAIN_MESSAGES)
      const el = scrollEl(harness.container)
      let height = 2000
      env.setLayout(el, height, 500)
      await frames(1)

      // Высота растёт дольше старого капа в 30 кадров (бюджет по времени ещё не исчерпан).
      for (let i = 0; i < 110; i += 1) {
        now += 10
        height += 50
        env.setLayout(el, height, 500)
        await frames(1)
      }
      // Время вышло — таймаут обязан довести до фактического низа.
      now += SCROLL_RESTORE_MAX_MS + 1000
      await frames(12)

      expect(env.scrollTopOf(el)).toBe(height - 500)
      expect(readChatScroll('s-main')).toEqual({ atBottom: true, scrollTop: height - 500 })

      // autoScroll=true: новое сообщение снова тянет ленту к низу.
      await harness.render('s-main', [
        ...MAIN_MESSAGES,
        msg({ id: 'm5', index: 4, role: 'user', content: 'ещё', turn_id: 't3' }),
      ])
      env.setLayout(el, height + 300, 500)
      await frames(10)
      expect(env.scrollTopOf(el)).toBe(height + 300 - 500)
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('старые записи памяти без anchor восстанавливаются по scrollTop', async () => {
    // Формат до появления `anchor` — поле отсутствует.
    rememberChatScroll('s-main', { atBottom: false, scrollTop: 1200 })
    expect(readChatScroll('s-main')).toEqual({ atBottom: false, scrollTop: 1200 })

    const harness = await renderList('s-main', MAIN_MESSAGES)
    const el = scrollEl(harness.container)
    env.setLayout(el, 4000, 500)
    await frames(10)
    expect(env.scrollTopOf(el)).toBe(1200)
  })
})
