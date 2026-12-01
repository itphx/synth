/**
 * Правила «приклеен к низу» — **дробные пиксели** и затенение краёв.
 *
 * Регресс на репорт владельца (лента чата): на масштабе UI 85%/100%
 * (`--chat-scale`/`--ui-scale`) размеры ленты приходят нецелыми, и зазор
 * `scrollHeight - scrollTop - clientHeight` в 1–2px включал маску снизу и
 * оставлял ленту «чуть-чуть не внизу». Здесь проверяется именно арифметика
 * порогов — без React и без `MessageList`.
 */
import { describe, it, expect } from 'vitest'
import {
  SCROLL_EDGE_EPSILON,
  applyScrollShadow,
  isAtScrollBottom,
  scrollGap,
  scrollMax,
  snapToBottom,
} from './chatStickToBottom'

/**
 * Элемент с заданными размерами и браузерным поведением `scrollTop`:
 * значение клипуется по фактическому максимуму.
 *
 * `clipMax` — эмуляция браузера, который держит `scrollTop` с точностью до
 * device-pixel и не пускает ровно на максимум (см. «дробные размеры»).
 */
function makeScrollElement(
  scrollHeight: number,
  clientHeight: number,
  options: { initialTop?: number; clipMax?: number } = {},
): { el: HTMLElement; writes: number[] } {
  const el = document.createElement('div')
  const writes: number[] = []
  const max = Math.max(0, scrollHeight - clientHeight)
  const clipMax = options.clipMax ?? max
  let top = Math.min(Math.max(0, options.initialTop ?? 0), clipMax)

  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      writes.push(value)
      top = Math.min(Math.max(0, value), clipMax)
    },
  })
  return { el, writes }
}

describe('chatStickToBottom — пороги прокрутки', () => {
  it('максимум прокрутки — scrollHeight - clientHeight, включая дробные размеры', () => {
    expect(scrollMax({ scrollHeight: 1000.5, clientHeight: 300.5, scrollTop: 0 })).toBe(700)
    expect(scrollMax({ scrollHeight: 400, clientHeight: 500, scrollTop: 0 })).toBe(0)
  })

  it('зазор до низа и «фактически внизу» — с допуском на дробные пиксели', () => {
    expect(scrollGap({ scrollHeight: 1000.5, clientHeight: 300.5, scrollTop: 698.5 })).toBe(1.5)
    expect(isAtScrollBottom({ scrollHeight: 1000.5, clientHeight: 300.5, scrollTop: 698.5 })).toBe(
      true,
    )
    // Ровно на допуске — ещё «внизу»: маска не должна мигать на 1px.
    expect(isAtScrollBottom({ scrollHeight: 1000, clientHeight: 300, scrollTop: 698 })).toBe(true)
    // Отрыв больше допуска — уже не внизу.
    expect(isAtScrollBottom({ scrollHeight: 1000, clientHeight: 300, scrollTop: 697 })).toBe(false)
  })

  it('snapToBottom доводит до фактического максимума при нецелых размерах', () => {
    const { el } = makeScrollElement(1000.5, 300.5)
    snapToBottom(el)
    expect(el.scrollTop).toBe(700)
    expect(scrollGap(el)).toBe(0)
  })

  it('snapToBottom сверяет результат: браузерный клип по доли пикселя доводится повторно', () => {
    // Браузер не пускает на «идеальный» максимум: остаётся зазор 0.6px.
    const { el, writes } = makeScrollElement(1000.5, 300.5, { clipMax: 699.4 })
    snapToBottom(el)
    // Первая установка + сверка (`max - scrollTop = 0.6 > SCROLL_SNAP_EPSILON`).
    expect(writes).toHaveLength(2)
    expect(el.scrollTop).toBe(699.4)
    expect(scrollGap(el)).toBeLessThanOrEqual(SCROLL_EDGE_EPSILON)
  })
})

describe('chatStickToBottom — затенение краёв (data-scroll-shadow)', () => {
  it('зазор ≤ 2px — маски снизу нет', () => {
    const { el } = makeScrollElement(1000, 300, { initialTop: 698 })
    expect(applyScrollShadow(el)).toBe('top')
    expect(el.getAttribute('data-scroll-shadow')).toBe('top')
  })

  it('зазор > 2px — маска снизу включается', () => {
    const { el } = makeScrollElement(1000, 300, { initialTop: 0 })
    expect(applyScrollShadow(el)).toBe('bottom')
    expect(el.getAttribute('data-scroll-shadow')).toBe('bottom')
  })

  it('оба края — top-bottom, вплотную с обоих — атрибута нет', () => {
    const middle = makeScrollElement(1000, 300, { initialTop: 400 })
    expect(applyScrollShadow(middle.el)).toBe('top-bottom')

    const whole = makeScrollElement(300, 500, { initialTop: 0 })
    expect(applyScrollShadow(whole.el)).toBeNull()
    expect(whole.el.hasAttribute('data-scroll-shadow')).toBe(false)
  })

  it('снятие маски после доводки до низа (зазор 0)', () => {
    const { el } = makeScrollElement(1000.5, 300.5, { initialTop: 300 })
    expect(applyScrollShadow(el)).toBe('top-bottom')
    snapToBottom(el)
    expect(applyScrollShadow(el)).toBe('top')
    expect(scrollGap(el)).toBe(0)
  })
})
