/**
 * CursorMenu: портал в document.body, доступность (role/aria-label), клавиатурная
 * навигация, закрытие (Escape, клик вне, прокрутка, resize/blur, «назад»),
 * возврат фокуса, отмена нативного меню внутри меню.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { CursorMenu, type ContextMenuEntry } from './contextMenu'
import { __resetBackCloseForTests } from '@/hooks/useBackClose'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const items: ContextMenuEntry[] = [
  { label: 'Первый', onClick: () => {} },
  'separator',
  { label: 'Выключенный', onClick: () => {}, disabled: true },
  { label: 'Второй', onClick: () => {} },
]

async function mount(element: React.ReactElement): Promise<{ root: Root; container: HTMLElement }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(element)
  })
  return { root, container }
}

function menuEl(testId = 'cursor-menu'): HTMLElement {
  const menu = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
  expect(menu, 'меню отрендерено').not.toBeNull()
  return menu!
}

function menuItemButtons(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
}

async function keydown(target: EventTarget, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

let backSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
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
  vi.clearAllMocks()
})

describe('CursorMenu — разметка и портал', () => {
  it('рендерится порталом в document.body: role="menu", aria-label, data-testid, пункты role="menuitem"', async () => {
    const { container } = await mount(
      <CursorMenu
        x={50}
        y={60}
        items={items}
        onClose={() => {}}
        testId="cursor-menu"
        ariaLabel="Действия"
      />,
    )
    const menu = menuEl()
    // Портал: меню вне контейнера React-приложения, прямой ребёнок body.
    expect(container.contains(menu)).toBe(false)
    expect(menu.parentElement).toBe(document.body)
    expect(menu.getAttribute('role')).toBe('menu')
    expect(menu.getAttribute('aria-label')).toBe('Действия')
    expect(menu.hasAttribute('data-cursor-menu')).toBe(true)

    const buttons = menuItemButtons(menu)
    expect(buttons).toHaveLength(3)
    expect(buttons[0].textContent).toBe('Первый')
    // У disabled — aria-disabled, сама кнопка остаётся disabled.
    const disabled = buttons[1]
    expect(disabled.disabled).toBe(true)
    expect(disabled.getAttribute('aria-disabled')).toBe('true')
    expect(buttons[2].getAttribute('aria-disabled')).toBeNull()
  })
})

describe('CursorMenu — клавиатурная навигация', () => {
  it('фокус на первом активном пункте; стрелки циклически по активным, Home/End', async () => {
    await mount(
      <CursorMenu x={50} y={60} items={items} onClose={() => {}} testId="cursor-menu" />,
    )
    const menu = menuEl()
    const [first, disabled, second] = menuItemButtons(menu)
    expect(document.activeElement).toBe(first)

    // ArrowDown: пропускает disabled.
    await keydown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)

    // ArrowDown: цикл к первому.
    await keydown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(first)

    // ArrowUp: цикл к последнему активному.
    await keydown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(second)

    await keydown(document.activeElement!, { key: 'Home' })
    expect(document.activeElement).toBe(first)

    await keydown(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(second)

    expect(disabled.disabled).toBe(true)
  })

  it('Escape вызывает onClose', async () => {
    const onClose = vi.fn()
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)
    await keydown(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('Tab закрывает меню, не запирая фокус', async () => {
    const onClose = vi.fn()
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)
    await keydown(document.activeElement!, { key: 'Tab' })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('CursorMenu — закрытие', () => {
  it('pointerdown вне меню вызывает onClose, внутри — нет', async () => {
    const onClose = vi.fn()
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)
    const menu = menuEl()

    await act(async () => {
      menu.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      outside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('mousedown вне меню вызывает onClose', async () => {
    const onClose = vi.fn()
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('прокрутка (scroll capture) и resize/blur окна закрывают меню', async () => {
    const onClose = vi.fn()
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)

    await act(async () => {
      window.dispatchEvent(new Event('scroll'))
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(onClose).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('popstate (системная кнопка «назад») закрывает меню', async () => {
    const onClose = vi.fn()
    await mount(<CursorMenu x={50} y={60} items={items} onClose={onClose} testId="cursor-menu" />)
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('CursorMenu — пункты и фокус', () => {
  it('клик по активному пункту вызывает item.onClick и onClose', async () => {
    const onClose = vi.fn()
    const onFirst = vi.fn()
    const itemList: ContextMenuEntry[] = [{ label: 'Действие', onClick: onFirst }]
    await mount(
      <CursorMenu x={50} y={60} items={itemList} onClose={onClose} testId="cursor-menu" />,
    )
    const button = menuItemButtons(menuEl())[0]

    await act(async () => {
      button.click()
    })

    expect(onFirst).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('клик по disabled-пункту ничего не делает', async () => {
    const onClose = vi.fn()
    const onDisabled = vi.fn()
    const itemList: ContextMenuEntry[] = [{ label: 'Нельзя', onClick: onDisabled, disabled: true }]
    await mount(
      <CursorMenu x={50} y={60} items={itemList} onClose={onClose} testId="cursor-menu" />,
    )
    const button = menuItemButtons(menuEl())[0]

    await act(async () => {
      button.click()
    })

    expect(onDisabled).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('при закрытии фокус возвращается на элемент, бывший в фокусе до открытия', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })

    const render = async (open: boolean) => {
      await act(async () => {
        root.render(
          <>
            <button id="origin" type="button">
              Инициатор
            </button>
            {open && (
              <CursorMenu x={50} y={60} items={items} onClose={() => {}} testId="cursor-menu" />
            )}
          </>,
        )
      })
    }

    await render(false)
    const origin = container.querySelector('#origin') as HTMLButtonElement
    await act(async () => {
      origin.focus()
    })
    expect(document.activeElement).toBe(origin)

    await render(true)
    // Фокус ушёл в меню (на первый активный пункт).
    expect(document.activeElement).not.toBe(origin)
    expect(document.activeElement).toBe(menuItemButtons(menuEl())[0])

    await render(false)
    expect(document.activeElement).toBe(origin)
  })

  it('contextmenu внутри меню отменяется (нативное меню не открывается)', async () => {
    await mount(<CursorMenu x={50} y={60} items={items} onClose={() => {}} testId="cursor-menu" />)
    const menu = menuEl()
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    await act(async () => {
      menu.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
  })
})
