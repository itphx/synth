/**
 * usePointContextMenu: ПКМ, долгий тап (с подавлением click и дедупликацией
 * Android `contextmenu`), клавиатура (Shift+F10 / ContextMenu), `enabled: false`.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { usePointContextMenu } from './usePointContextMenu'
import type { ContextMenuEntry } from '@/components/ui/contextMenu'
import { __resetBackCloseForTests } from './useBackClose'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface PointerInit {
  clientX?: number
  clientY?: number
  button?: number
  pointerId?: number
  pointerType?: string
}

const PointerCtor: typeof PointerEvent | undefined =
  typeof PointerEvent !== 'undefined' ? PointerEvent : undefined

function pointerEvent(type: string, init: PointerInit = {}): Event {
  const base = {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  }
  const pointerId = init.pointerId ?? 1
  const pointerType = init.pointerType ?? 'touch'
  if (PointerCtor) {
    const event = new PointerCtor(type, { ...base, pointerId, pointerType })
    return event
  }
  // Фоллбэк для jsdom без PointerEvent: минимальный шим полей указателя.
  const event = new MouseEvent(type, base)
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  return event
}

interface HarnessProps {
  items?: ContextMenuEntry[]
  lazyItems?: () => ContextMenuEntry[]
  enabled?: boolean
  longPressMs?: number
  moveThreshold?: number
  onClick?: () => void
  onParentContextMenu?: () => void
  /** Вложить меню внутрь триггера (как в TreeNode/CenterTabs: портал — потомок в React-дереве). */
  nestMenu?: boolean
}

function Harness({
  items,
  lazyItems,
  enabled,
  longPressMs,
  moveThreshold,
  onClick,
  onParentContextMenu,
  nestMenu,
}: HarnessProps) {
  const { menu, triggerProps, isOpen } = usePointContextMenu({
    items: lazyItems ?? items ?? [{ label: 'Действие', onClick: () => {} }],
    enabled,
    testId: 'point-menu',
    ariaLabel: 'Меню действий',
    longPressMs,
    moveThreshold,
  })
  return (
    <div onContextMenu={onParentContextMenu}>
      <div data-testid="trigger" tabIndex={0} {...triggerProps} onClick={onClick}>
        <button data-testid="nested" type="button">
          Вложенная кнопка
        </button>
        Триггер
        {nestMenu ? menu : null}
      </div>
      <span data-testid="is-open">{isOpen ? 'open' : 'closed'}</span>
      {nestMenu ? null : menu}
    </div>
  )
}

async function mountHarness(props: HarnessProps = {}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Harness {...props} />)
  })
  return container
}

function triggerEl(container: HTMLElement): HTMLElement {
  const el = container.querySelector('[data-testid="trigger"]') as HTMLElement | null
  expect(el).not.toBeNull()
  return el!
}

function queryMenu(): HTMLElement | null {
  return document.querySelector('[data-testid="point-menu"]')
}

async function dispatch(target: EventTarget, event: Event): Promise<Event> {
  await act(async () => {
    target.dispatchEvent(event)
  })
  return event
}

async function pointer(
  target: EventTarget,
  type: string,
  init: PointerInit = {},
): Promise<Event> {
  return dispatch(target, pointerEvent(type, init))
}

async function contextMenu(target: EventTarget, clientX: number, clientY: number): Promise<MouseEvent> {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
  })
  await dispatch(target, event)
  return event
}

async function keydown(target: EventTarget, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  await dispatch(target, event)
  return event
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

let backSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  __resetBackCloseForTests()
  window.history.replaceState({}, '')
  backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {})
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
  __resetBackCloseForTests()
  window.history.replaceState({}, '')
  backSpy.mockRestore()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('usePointContextMenu — правый клик', () => {
  it('открывает меню в точке, отменяет contextmenu и не пускает его к родителю', async () => {
    const parentContextMenu = vi.fn()
    const container = await mountHarness({ onParentContextMenu: parentContextMenu })
    const trigger = triggerEl(container)

    const event = await contextMenu(trigger, 120, 140)

    expect(event.defaultPrevented).toBe(true)
    expect(parentContextMenu).not.toHaveBeenCalled()
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('120px')
    expect(menu!.style.top).toBe('140px')
    expect(container.querySelector('[data-testid="is-open"]')!.textContent).toBe('open')
  })

  it('повторное открытие в новой точке обновляет координаты, второго меню нет', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await contextMenu(trigger, 120, 140)
    await contextMenu(trigger, 200, 220)

    const menus = document.querySelectorAll('[data-testid="point-menu"]')
    expect(menus).toHaveLength(1)
    const menu = menus[0] as HTMLElement
    expect(menu.style.left).toBe('200px')
    expect(menu.style.top).toBe('220px')
  })
})

describe('usePointContextMenu — долгий тап', () => {
  it('срабатывает через longPressMs и открывает меню в точке последнего касания', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 110, pointerType: 'touch' })
    await advance(499)
    expect(queryMenu()).toBeNull()

    await advance(1)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('100px')
    expect(menu!.style.top).toBe('110px')
  })

  it('отменяется при движении больше moveThreshold, а движение в пределах порога обновляет точку', async () => {
    const container = await mountHarness({ moveThreshold: 10 })
    const trigger = triggerEl(container)

    // Сдвиг 11 px — отмена.
    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await pointer(trigger, 'pointermove', { clientX: 111, clientY: 100, pointerType: 'touch' })
    await advance(1000)
    expect(queryMenu()).toBeNull()

    // Сдвиг 5 px — не отмена, меню открывается в последних координатах.
    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await pointer(trigger, 'pointermove', { clientX: 104, clientY: 103, pointerType: 'touch' })
    await advance(500)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('104px')
    expect(menu!.style.top).toBe('103px')
  })

  it('отменяется при pointerup и pointercancel', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(200)
    await pointer(trigger, 'pointerup', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(1000)
    expect(queryMenu()).toBeNull()

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(200)
    await pointer(trigger, 'pointercancel', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(1000)
    expect(queryMenu()).toBeNull()
  })

  it('после срабатывания подавляет синтетический click, следующий клик проходит', async () => {
    const onClick = vi.fn()
    const container = await mountHarness({ onClick })
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(500)
    expect(queryMenu()).not.toBeNull()

    const suppressed = new MouseEvent('click', { bubbles: true, cancelable: true })
    await dispatch(trigger, suppressed)
    expect(suppressed.defaultPrevented).toBe(true)
    expect(onClick).not.toHaveBeenCalled()

    // Флаг сброшен — следующий настоящий клик доходит до обработчика.
    const real = new MouseEvent('click', { bubbles: true, cancelable: true })
    await dispatch(trigger, real)
    expect(real.defaultPrevented).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('обычный тап (pointerup до таймера) не подавляет click', async () => {
    const onClick = vi.fn()
    const container = await mountHarness({ onClick })
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(100)
    await pointer(trigger, 'pointerup', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await dispatch(trigger, new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(queryMenu()).toBeNull()
  })

  it('закрытие меню сбрасывает подавление click: следующий клик проходит сразу', async () => {
    const onClick = vi.fn()
    const container = await mountHarness({ onClick })
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(500)
    expect(queryMenu()).not.toBeNull()

    // Закрываем меню (Escape), не отпуская искусственно клик.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(queryMenu()).toBeNull()

    const real = new MouseEvent('click', { bubbles: true, cancelable: true })
    await dispatch(trigger, real)
    expect(real.defaultPrevented).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('мышиный pointerdown и pointerdown не-левой кнопкой таймер не запускают', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    await advance(1000)
    expect(queryMenu()).toBeNull()

    await pointer(trigger, 'pointerdown', { pointerType: 'touch', button: 2, clientX: 100, clientY: 100 })
    await advance(1000)
    expect(queryMenu()).toBeNull()
  })
})

describe('usePointContextMenu — дедупликация Android contextmenu', () => {
  it('contextmenu-эхо после срабатывания таймера не переоткрывает меню (только preventDefault)', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(500)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('100px')

    const echo = await contextMenu(trigger, 300, 320)
    expect(echo.defaultPrevented).toBe(true)
    // Меню осталось на месте (не переоткрылось в новой точке).
    expect(queryMenu()).toBe(menu)
    expect(queryMenu()!.style.left).toBe('100px')
  })

  it('contextmenu раньше таймера отменяет долгий тап и открывает по координатам события', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(200)
    const event = await contextMenu(trigger, 220, 230)
    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('220px')
    expect(menu!.style.top).toBe('230px')

    // Таймер отменён: после его срока меню не переоткрывается в точке касания.
    await advance(1000)
    expect(queryMenu()).toBe(menu)
    expect(queryMenu()!.style.left).toBe('220px')
  })
})

describe('usePointContextMenu — клавиатура', () => {
  function stubRect(el: HTMLElement): void {
    el.getBoundingClientRect = () =>
      ({
        left: 40,
        top: 20,
        right: 140,
        bottom: 60,
        width: 100,
        height: 40,
        x: 40,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect
  }

  it('Shift+F10 открывает меню у элемента (left + 8, bottom + 4)', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)
    stubRect(trigger)

    const event = await keydown(trigger, { key: 'F10', shiftKey: true })
    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('48px')
    expect(menu!.style.top).toBe('64px')
  })

  it('клавиша ContextMenu открывает меню у элемента', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)
    stubRect(trigger)

    const event = await keydown(trigger, { key: 'ContextMenu' })
    expect(event.defaultPrevented).toBe(true)
    expect(queryMenu()).not.toBeNull()
  })

  it('не срабатывает, когда фокус/цель — вложенная кнопка', async () => {
    const container = await mountHarness()
    const nested = container.querySelector('[data-testid="nested"]') as HTMLElement
    stubRect(triggerEl(container))

    const event = await keydown(nested, { key: 'F10', shiftKey: true })
    expect(event.defaultPrevented).toBe(false)
    expect(queryMenu()).toBeNull()
  })
})

describe('usePointContextMenu — клики внутри меню (портал-потомок триггера)', () => {
  it('после долгого тапа первый клик по пункту меню не подавляется', async () => {
    const onClick = vi.fn()
    const itemClick = vi.fn()
    const container = await mountHarness({
      onClick,
      nestMenu: true,
      items: [
        { label: 'Действие', onClick: itemClick },
        'separator',
      ],
    })
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(500)
    const menu = queryMenu()
    expect(menu).not.toBeNull()

    const item = menu!.querySelector('[role="menuitem"]') as HTMLButtonElement
    expect(item).not.toBeNull()
    await act(async () => {
      item.click()
    })

    expect(itemClick).toHaveBeenCalledTimes(1)
    expect(queryMenu()).toBeNull()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('клик по разделителю меню не доходит до onClick триггера', async () => {
    const onClick = vi.fn()
    const container = await mountHarness({
      onClick,
      nestMenu: true,
      items: [{ label: 'Действие', onClick: () => {} }, 'separator'],
    })
    const trigger = triggerEl(container)

    await contextMenu(trigger, 100, 100)
    const menu = queryMenu()
    expect(menu).not.toBeNull()

    // Разделитель — не кнопка-пункт: берём его из разметки меню.
    const separator = [...menu!.children].find(
      (child) => child.getAttribute('role') !== 'menuitem',
    ) as HTMLElement
    expect(separator).toBeTruthy()
    await act(async () => {
      separator.click()
    })

    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('usePointContextMenu — Android contextmenu и сброс эха', () => {
  it('contextmenu раньше таймера (touch) взводит подавление click до отпускания пальца', async () => {
    const onClick = vi.fn()
    const container = await mountHarness({ onClick })
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(200)
    const contextEvent = await contextMenu(trigger, 220, 230)
    expect(contextEvent.defaultPrevented).toBe(true)
    expect(queryMenu()).not.toBeNull()

    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    await dispatch(trigger, click)
    expect(click.defaultPrevented).toBe(true)
    expect(onClick).not.toHaveBeenCalled()

    // Следующий настоящий клик проходит (флаг сброшен).
    const real = new MouseEvent('click', { bubbles: true, cancelable: true })
    await dispatch(trigger, real)
    expect(real.defaultPrevented).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('закрытие меню сбрасывает окно эха: следующий contextmenu открывает меню', async () => {
    const container = await mountHarness()
    const trigger = triggerEl(container)

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(500)
    expect(queryMenu()).not.toBeNull()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(queryMenu()).toBeNull()

    // Реальный ПКМ в пределах секунды после long-press — меню открывается в новой точке.
    const event = await contextMenu(trigger, 260, 270)
    expect(event.defaultPrevented).toBe(true)
    const menu = queryMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('260px')
    expect(menu!.style.top).toBe('270px')
  })
})

describe('usePointContextMenu — ленивые items', () => {
  it('билдер не вызывается, пока меню закрыто, и вызывается при открытии', async () => {
    const factory = vi.fn(() => [{ label: 'Ленивый пункт', onClick: () => {} }])
    const container = await mountHarness({ lazyItems: factory })
    const trigger = triggerEl(container)

    expect(factory).not.toHaveBeenCalled()

    await contextMenu(trigger, 120, 140)
    expect(queryMenu()).not.toBeNull()
    expect(factory).toHaveBeenCalled()
    expect(queryMenu()!.textContent).toContain('Ленивый пункт')

    // Перерисовка при закрытом меню билдер не дёргает.
    const callsAfterOpen = factory.mock.calls.length
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(queryMenu()).toBeNull()
    expect(factory.mock.calls.length).toBe(callsAfterOpen)
  })
})

describe('usePointContextMenu — пустой список пунктов', () => {
  it('items: [] — меню не открывается и contextmenu не перехватывается', async () => {
    const container = await mountHarness({ items: [] })
    const trigger = triggerEl(container)

    const contextEvent = await contextMenu(trigger, 120, 140)
    expect(contextEvent.defaultPrevented).toBe(false)
    expect(queryMenu()).toBeNull()
    expect(container.querySelector('[data-testid="is-open"]')!.textContent).toBe('closed')

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(1000)
    expect(queryMenu()).toBeNull()

    const keyEvent = await keydown(trigger, { key: 'ContextMenu' })
    expect(keyEvent.defaultPrevented).toBe(false)
    expect(queryMenu()).toBeNull()
  })

  it('ленивый билдер вернул [] — пустая рамка не рисуется, isOpen сбрасывается', async () => {
    const container = await mountHarness({ lazyItems: () => [] })
    const trigger = triggerEl(container)

    await contextMenu(trigger, 120, 140)

    expect(queryMenu()).toBeNull()
    expect(container.querySelector('[data-testid="is-open"]')!.textContent).toBe('closed')
  })
})

describe('usePointContextMenu — enabled: false', () => {
  it('ПКМ не отменяется, меню не открывается; long-press и клавиатура тоже молчат', async () => {
    const container = await mountHarness({ enabled: false })
    const trigger = triggerEl(container)

    const contextEvent = await contextMenu(trigger, 120, 140)
    expect(contextEvent.defaultPrevented).toBe(false)
    expect(queryMenu()).toBeNull()

    await pointer(trigger, 'pointerdown', { clientX: 100, clientY: 100, pointerType: 'touch' })
    await advance(1000)
    expect(queryMenu()).toBeNull()

    const keyEvent = await keydown(trigger, { key: 'ContextMenu' })
    expect(keyEvent.defaultPrevented).toBe(false)
    expect(queryMenu()).toBeNull()
  })
})
