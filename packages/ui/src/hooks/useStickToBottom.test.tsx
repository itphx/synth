/**
 * `useStickToBottom` — «приклеен к низу» по **факту** изменения высоты.
 *
 * Регресс на репорт владельца (лента чата):
 *
 *  - завершение **каждого** вызова инструмента сдвигало ленту на 1–2px вверх:
 *    `tool_call.result` не меняет `text`/`raw` частей, поэтому автоскролл по
 *    объёму живого текста не срабатывал, а высота карточки уже выросла;
 *  - на этапе размышлений лента не доходила до низа на 1–2px и включала
 *    затенение снизу (`data-scroll-shadow`), которое снималось только
 *    следующим событием `scroll`.
 *
 * jsdom не считает лэйаут и не доставляет `ResizeObserver`: размеры задаются
 * моком (`installLayout`), а колбэк наблюдателя дёргается тестом (`fireResize`).
 * Это и есть проверка шва: рост высоты → `scrollTop` доведён до максимума →
 * состояние (маска/кнопка/флаг) пересчитано **сразу**, без события `scroll`.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { useStickToBottom, type StickToBottomApi } from './useStickToBottom'
import { clearChatScrollMemory, readChatScroll } from '@/lib/chatScrollMemory'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Подменённый `ResizeObserver`: запоминает колбэк и наблюдаемые узлы, а вызов
 * отдаёт тесту — в jsdom размеры не меняются сами.
 */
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

/** Доставить «изменение размеров» всем живым наблюдателям (как браузер — до отрисовки). */
async function fireResize(): Promise<void> {
  await act(async () => {
    for (const instance of [...ResizeObserverMock.instances]) {
      if (instance.targets.size > 0) instance.fire()
    }
  })
}

interface Layout {
  scrollHeight: number
  clientHeight: number
  scrollTop: number
}

/**
 * Подменить метрики прокрутки у конкретного узла (jsdom всегда отдаёт нули).
 *
 * `scrollTop` ведёт себя как в браузере — клипуется по фактическому максимуму,
 * поэтому «довели до низа» проверяется по значению, а не по числу присваиваний.
 */
function installLayout(
  el: HTMLElement,
  scrollHeight: number,
  clientHeight: number,
  initialTop?: number,
): Layout {
  const layout: Layout = {
    scrollHeight,
    clientHeight,
    scrollTop: Math.min(
      Math.max(0, initialTop ?? scrollHeight - clientHeight),
      Math.max(0, scrollHeight - clientHeight),
    ),
  }
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => layout.scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => layout.clientHeight })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => layout.scrollTop,
    set: (value: number) => {
      const max = Math.max(0, layout.scrollHeight - layout.clientHeight)
      layout.scrollTop = Math.min(Math.max(0, value), max)
    },
  })
  return layout
}

/** Мерки последнего рендера и доступ к API хука (тест — внешний потребитель). */
interface Probe {
  api?: StickToBottomApi
  autoScroll?: boolean
  showScrollBtn?: boolean
  restoringRef?: React.RefObject<boolean>
}

function Harness({ probe }: { probe: Probe }): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement>(null)
  const restoringRef = useRef(false)
  const api = useStickToBottom({ scrollRef, sessionId: 's1', restoringRef })
  probe.api = api
  probe.autoScroll = api.autoScroll
  probe.showScrollBtn = api.showScrollBtn
  probe.restoringRef = restoringRef
  return (
    <div ref={scrollRef} data-testid="scroller" onScroll={api.handleScroll}>
      <div ref={api.observeContent} data-testid="content" />
    </div>
  )
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function mount(probe: Probe): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Harness probe={probe} />)
  })
  const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]')
  if (!scroller) throw new Error('скролл-контейнер не найден')
  return scroller
}

/** Человек прокрутил ленту (реальное событие `scroll`). */
async function userScroll(el: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    el.scrollTop = top
    el.dispatchEvent(new Event('scroll'))
  })
}

/**
 * Маски **снизу** нет (сверху может остаться `top`: над лентой есть контент).
 *
 * Именно нижнее затенение включалось зря и «съедало» 1–2px у низа ленты.
 */
function expectNoBottomShadow(el: HTMLElement): void {
  const shadow = el.getAttribute('data-scroll-shadow')
  expect(shadow === null || shadow === 'top').toBe(true)
}

beforeEach(() => {
  ResizeObserverMock.instances = []
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverMock
  clearChatScrollMemory()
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
  ResizeObserverMock.instances = []
})

describe('useStickToBottom — рост высоты контента', () => {
  it('рост при «приклеен»: scrollTop доведён до максимума, маска снята сразу', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    const layout = installLayout(scroller, 1000, 300)
    // Внизу: лента открылась/прокручена до низа.
    expect(scroller.scrollTop).toBe(700)
    // Маска снизу «залипла» от предыдущего состояния (так вёл себя `handleScroll`).
    scroller.setAttribute('data-scroll-shadow', 'bottom')

    // Завершился вызов инструмента: карточка выросла (text/raw частей не менялись).
    layout.scrollHeight = 1004
    await fireResize()

    expect(scroller.scrollTop).toBe(704)
    expect(layout.scrollHeight - scroller.scrollTop - layout.clientHeight).toBe(0)
    // Затенение снизу снято сразу — без ожидания события `scroll`.
    expectNoBottomShadow(scroller)
    expect(probe.autoScroll).toBe(true)
    expect(probe.showScrollBtn).toBe(false)
  })

  it('рост в пределах допуска не дёргает прокрутку и не включает маску (нет цикла RO → скролл)', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    const layout = installLayout(scroller, 1000, 300)

    // Доля пикселя (масштаб UI): зазор меньше допуска — считаем «вплотную».
    layout.scrollHeight = 1001
    await fireResize()

    expect(scroller.scrollTop).toBe(700)
    expect(layout.scrollHeight - scroller.scrollTop - layout.clientHeight).toBeLessThanOrEqual(2)
    // Маска не мигает на 1px.
    expectNoBottomShadow(scroller)
  })

  it('человек оторвался от низа — коррекция не мешает, маска остаётся', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    const layout = installLayout(scroller, 1000, 300)

    await userScroll(scroller, 100)
    expect(probe.autoScroll).toBe(false)
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top-bottom')

    layout.scrollHeight = 1400
    await fireResize()

    expect(scroller.scrollTop).toBe(100)
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top-bottom')
  })

  it('во время восстановления позиции коррекция не вмешивается', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    const layout = installLayout(scroller, 1000, 300)

    probe.restoringRef!.current = true
    layout.scrollHeight = 1200
    await fireResize()

    // Позицию держит restore-цикл `MessageList`, не этот шов.
    expect(scroller.scrollTop).toBe(700)
  })

  it('пока идёт восстановление, scroll не меняет автоскролл/кнопку и не пишет память', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    installLayout(scroller, 1000, 300)
    probe.restoringRef!.current = true

    await act(async () => {
      scroller.scrollTop = 100
      probe.api!.handleScroll()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })

    // Программный сдвиг/клип во время restore — не повод снимать «приклеен»
    // и записывать транзитную середину в память сессии.
    expect(probe.autoScroll).toBe(true)
    expect(probe.showScrollBtn).toBe(false)
    expect(readChatScroll('s1')).toBeNull()
  })

  it('после restore syncScrollState(true) пишет итоговое состояние в память', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    installLayout(scroller, 1000, 300)
    probe.restoringRef!.current = true

    await act(async () => {
      scroller.scrollTop = 100
    })
    // Восстановление закончилось — состояние пересчитывается и пишется.
    probe.restoringRef!.current = false
    await act(async () => {
      probe.api!.syncScrollState(true)
    })

    let stored = readChatScroll('s1')
    for (let i = 0; i < 10 && !stored; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      stored = readChatScroll('s1')
    }
    expect(stored).toEqual({ atBottom: false, scrollTop: 100 })
  })
})

describe('useStickToBottom — точный scrollToBottom', () => {
  it('доводит до фактического максимума при нецелых размерах', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    const layout = installLayout(scroller, 1000.5, 300.5, 0)

    await act(async () => {
      probe.api!.scrollToBottom(false)
    })

    expect(scroller.scrollTop).toBe(700)
    expect(layout.scrollHeight - scroller.scrollTop - layout.clientHeight).toBe(0)
    expect(probe.autoScroll).toBe(true)
    expect(probe.showScrollBtn).toBe(false)
  })

  it('syncScrollState: зазор ≤ 2px — маски снизу нет, больше — включается', async () => {
    const probe: Probe = {}
    const scroller = await mount(probe)
    installLayout(scroller, 1000, 300, 698)

    // Зазор ровно 2px — «вплотную» (дробные размеры масштаба UI): только верхняя маска.
    await act(async () => {
      probe.api!.syncScrollState(false)
    })
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top')

    // Зазор 3px — уже не низ: затенение снизу обязано включиться.
    await act(async () => {
      scroller.scrollTop = 697
      probe.api!.syncScrollState(false)
    })
    expect(scroller.getAttribute('data-scroll-shadow')).toBe('top-bottom')
  })
})
