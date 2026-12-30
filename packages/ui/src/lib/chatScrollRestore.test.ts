/**
 * `lib/chatScrollRestore` — отмена восстановления позиции **только реальным
 * вводом человека** и только там, где он прокручивает ленту.
 *
 * Регресс на репорт владельца: пока идёт restore (до ~2.2 с), нажатие
 * Space/стрелок в поле ввода (композер, поиск) или набор IME обрывало restore
 * (`keydown` висел на `document` без фильтра цели) → состояние фиксировалось на
 * неустоявшейся высоте (`autoScroll=false` + середина в памяти). Обычный клик
 * по сообщению (`pointerdown` с дочернего узла) тоже отменял restore, хотя
 * прокрутку не начинал.
 *
 * jsdom не считает лэйаут: метрики скролл-контейнера задаются моком, кадры
 * `requestAnimationFrame` прогоняются вручную.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { startChatScrollRestore } from './chatScrollRestore'
import type { ChatScrollState } from './chatScrollMemory'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Очередь кадров — под ручным управлением (восстановление идёт кадрами). */
const frames: FrameRequestCallback[] = []
const origRaf = globalThis.requestAnimationFrame
const origCancel = globalThis.cancelAnimationFrame

beforeEach(() => {
  frames.length = 0
  ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
    cb: FrameRequestCallback,
  ): number => {
    frames.push(cb)
    return frames.length
  }
  ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (): void => {}
})

afterEach(() => {
  ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = origRaf
  ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = origCancel
  document.body.innerHTML = ''
  frames.length = 0
})

/** Прогнать один кадр. */
function flushFrame(): void {
  const cb = frames.shift()
  if (cb) cb(0)
}

interface Fixture {
  el: HTMLElement
  groupEl: HTMLElement
  childEl: HTMLElement
  restoringRef: { current: boolean }
  state: { finish: number; cancel: number }
  setHeight: (scrollHeight: number) => void
  stop: () => void
}

/** Скролл-контейнер с группой и её дочерним узлом + управляемая высота. */
function setup(saved: ChatScrollState): Fixture {
  const el = document.createElement('div')
  el.className = 'chat-scroll-container'
  const groupEl = document.createElement('div')
  groupEl.dataset.groupKey = 'turn:t1:m1'
  const childEl = document.createElement('div')
  groupEl.appendChild(childEl)
  el.appendChild(groupEl)
  document.body.appendChild(el)

  let scrollHeight = 2000
  let scrollTop = 0
  const clientHeight = 500
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.min(Math.max(0, value), Math.max(0, scrollHeight - clientHeight))
    },
  })

  const restoringRef = { current: true }
  const state = { finish: 0, cancel: 0 }
  const stop = startChatScrollRestore({
    getScrollEl: () => el,
    saved,
    findGroupIndex: () => -1,
    isVirtualized: () => false,
    scrollToIndex: () => {},
    restoringRef,
    onFinish: () => {
      state.finish += 1
    },
    onCancel: () => {
      state.cancel += 1
    },
  })
  return {
    el,
    groupEl,
    childEl,
    restoringRef,
    state,
    setHeight: (next: number) => {
      scrollHeight = next
    },
    stop,
  }
}

/** Клавиша с необязательным `isComposing` (IME). */
function keyDown(target: EventTarget, key: string, isComposing = false): void {
  const event = new KeyboardEvent('keydown', { key, bubbles: true })
  if (isComposing) Object.defineProperty(event, 'isComposing', { value: true })
  target.dispatchEvent(event)
}

describe('chatScrollRestore — отмена только реальным вводом по ленте', () => {
  it('Space/стрелки из поля ввода и с body, IME-набор — restore продолжается', () => {
    const f = setup({ atBottom: true, scrollTop: 1500 })
    flushFrame()
    expect(f.el.scrollTop).toBe(1500)

    const input = document.createElement('input')
    f.el.appendChild(input)
    for (const key of [' ', 'ArrowDown', 'PageUp', 'Home', 'End']) keyDown(input, key)
    keyDown(document.body, 'ArrowDown')
    keyDown(f.groupEl, 'ArrowDown', true)

    // Restore не отменён и не завершён — лента ещё доводится.
    expect(f.state.cancel).toBe(0)
    expect(f.state.finish).toBe(0)
    expect(f.restoringRef.current).toBe(true)

    f.setHeight(4000)
    for (let i = 0; i < 10; i += 1) flushFrame()
    expect(f.el.scrollTop).toBe(3500)
    expect(f.state.finish).toBe(1)
  })

  it('клавиша прокрутки на элементе внутри ленты отменяет restore', () => {
    const f = setup({ atBottom: true, scrollTop: 1500 })
    flushFrame()

    keyDown(f.childEl, 'ArrowDown')

    expect(f.state.cancel).toBe(1)
    expect(f.restoringRef.current).toBe(false)
    f.setHeight(4000)
    for (let i = 0; i < 10; i += 1) flushFrame()
    expect(f.el.scrollTop).toBe(1500)
  })

  it('wheel и touchstart по любому узлу ленты отменяют restore', () => {
    for (const type of ['wheel', 'touchstart']) {
      const f = setup({ atBottom: true, scrollTop: 1500 })
      flushFrame()
      f.childEl.dispatchEvent(new Event(type, { bubbles: true }))
      expect(f.state.cancel).toBe(1)
      expect(f.restoringRef.current).toBe(false)
      f.stop()
      document.body.innerHTML = ''
    }
  })

  it('pointerdown по дочернему узлу (сообщение) restore не отменяет', () => {
    const f = setup({ atBottom: true, scrollTop: 1500 })
    flushFrame()

    f.childEl.dispatchEvent(new Event('pointerdown', { bubbles: true }))

    expect(f.state.cancel).toBe(0)
    expect(f.restoringRef.current).toBe(true)
    f.setHeight(4000)
    for (let i = 0; i < 10; i += 1) flushFrame()
    expect(f.el.scrollTop).toBe(3500)
  })

  it('pointerdown на самом скролл-контейнере (ползунок/плоскость) отменяет restore', () => {
    const f = setup({ atBottom: true, scrollTop: 1500 })
    flushFrame()

    f.el.dispatchEvent(new Event('pointerdown', { bubbles: true }))

    expect(f.state.cancel).toBe(1)
    expect(f.restoringRef.current).toBe(false)
    f.setHeight(4000)
    for (let i = 0; i < 10; i += 1) flushFrame()
    expect(f.el.scrollTop).toBe(1500)
  })

  it('после завершения restore слушатели ввода сняты', () => {
    const f = setup({ atBottom: true, scrollTop: 1500 })
    f.setHeight(4000)
    for (let i = 0; i < 10; i += 1) flushFrame()
    expect(f.state.finish).toBe(1)

    f.el.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    keyDown(f.childEl, 'ArrowDown')
    f.el.dispatchEvent(new Event('wheel', { bubbles: true }))

    expect(f.state.cancel).toBe(0)
    expect(f.state.finish).toBe(1)
  })
})
