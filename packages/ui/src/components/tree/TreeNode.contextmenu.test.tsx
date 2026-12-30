import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { initNativeContextMenuGuard } from '@/lib/nativeContextMenu'
import { TreeNode } from './TreeNode'
import type { TreeNodeBase } from './types'
import type { ContextMenuEntry } from './types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Touch-событие указателя (в jsdom есть PointerEvent — используем его). */
function touchPointer(type: string, init: { clientX?: number; clientY?: number } = {}): Event {
  const base = {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: 0,
  }
  if (typeof PointerEvent !== 'undefined') {
    return new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'touch' })
  }
  const event = new MouseEvent(type, base)
  Object.defineProperty(event, 'pointerId', { value: 1 })
  Object.defineProperty(event, 'pointerType', { value: 'touch' })
  return event
}

async function dispatch(target: EventTarget, event: Event): Promise<void> {
  await act(async () => {
    target.dispatchEvent(event)
  })
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

/**
 * Контекстное меню строки: ПКМ / долгий тап / Shift+F10 открывают `CursorMenu`
 * в точке (`usePointContextMenu`); долгий тап подавляет следующий click;
 * вложенная кнопка long-press не запускает; кнопка «⋮» остаётся fallback'ом
 * и доступна с клавиатуры.
 */
describe('TreeNode — контекстное меню (ПКМ / долгий тап / клавиатура)', () => {
  const menuItems: ContextMenuEntry[] = [{ label: 'Переименовать', onClick: () => {} }]

  async function renderMenuNode(props: Partial<TreeNodeBase> = {}): Promise<HTMLElement> {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(
        <I18nProvider>
          <TreeNode {...({ id: 'node-1', label: 'Node', contextItems: menuItems, ...props } as TreeNodeBase)} />
        </I18nProvider>,
      )
    })
    return container
  }

  function rowOf(container: HTMLElement): HTMLElement {
    const el = container.querySelector<HTMLElement>('[data-tree-node]')
    expect(el).not.toBeNull()
    return el!
  }

  function queryTreeMenu(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-testid="tree-node-menu"]')
  }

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

  it('ПКМ по строке открывает меню в точке и отменяет contextmenu', async () => {
    const container = await renderMenuNode()
    const row = rowOf(container)
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 130,
      clientY: 75,
    })

    await dispatch(row, event)

    expect(event.defaultPrevented).toBe(true)
    const menu = queryTreeMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('130px')
    expect(menu!.style.top).toBe('75px')
    expect(menu!.textContent).toContain('Переименовать')
  })

  it('долгий тап открывает меню и подавляет последующий click строки', async () => {
    const onClick = vi.fn()
    const container = await renderMenuNode({ onClick })
    const row = rowOf(container)

    vi.useFakeTimers()
    try {
      await dispatch(row, touchPointer('pointerdown', { clientX: 64, clientY: 48 }))
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const menu = queryTreeMenu()
      expect(menu).not.toBeNull()
      expect(menu!.style.left).toBe('64px')
      expect(menu!.style.top).toBe('48px')

      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      await dispatch(row, click)
      expect(click.defaultPrevented).toBe(true)
      expect(onClick).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('сдвиг больше порога и pointerup отменяют долгий тап', async () => {
    const container = await renderMenuNode()
    const row = rowOf(container)

    vi.useFakeTimers()
    try {
      await dispatch(row, touchPointer('pointerdown', { clientX: 100, clientY: 100 }))
      await dispatch(row, touchPointer('pointermove', { clientX: 111, clientY: 100 }))
      await act(async () => {
        vi.advanceTimersByTime(600)
      })
      expect(queryTreeMenu()).toBeNull()

      await dispatch(row, touchPointer('pointerdown', { clientX: 100, clientY: 100 }))
      await dispatch(row, touchPointer('pointerup', { clientX: 100, clientY: 100 }))
      await act(async () => {
        vi.advanceTimersByTime(600)
      })
      expect(queryTreeMenu()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('Shift+F10 на строке открывает меню у строки', async () => {
    const container = await renderMenuNode()
    const row = rowOf(container)
    stubRect(row)
    const event = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })

    await dispatch(row, event)

    expect(event.defaultPrevented).toBe(true)
    const menu = queryTreeMenu()
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('48px')
    expect(menu!.style.top).toBe('64px')
  })

  it('вложенная кнопка: долгий тап не стартует и Shift+F10 меню строки не открывает', async () => {
    const container = await renderMenuNode({
      actions: [
        { id: 'pin', icon: 'pushpin', title: 'Pin', alwaysVisible: true, onClick: () => {} },
      ],
    })
    const row = rowOf(container)
    const button = container.querySelector('button[title="Pin"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    stubRect(row)

    vi.useFakeTimers()
    try {
      await dispatch(button, touchPointer('pointerdown', { clientX: 30, clientY: 30 }))
      await act(async () => {
        vi.advanceTimersByTime(600)
      })
      expect(queryTreeMenu()).toBeNull()
    } finally {
      vi.useRealTimers()
    }

    const keyEvent = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    await dispatch(button, keyEvent)
    expect(keyEvent.defaultPrevented).toBe(false)
    expect(queryTreeMenu()).toBeNull()
  })

  it('кнопка «⋮» остаётся доступной: не скрыта в покое и имеет доступное имя', async () => {
    const container = await renderMenuNode()
    const button = container.querySelector('button[title="Actions"]') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    expect(button!.getAttribute('aria-label')).toBe('Actions')
    expect(button!.tabIndex).toBe(0)
    // Ни кнопка, ни её обёртка не display:none в покое (доступна Tab'ом).
    expect(button!.classList.contains('hidden')).toBe(false)
    const wrapper = button!.parentElement!
    expect(wrapper.classList.contains('hidden')).toBe(false)
    expect(wrapper.classList.contains('focus-within:w-4')).toBe(true)
    // Устойчивый якорь для touch-правил CSS (обёртка «⋮»).
    expect(wrapper.hasAttribute('data-tree-more')).toBe(true)
    // В покое обёртка сжата до нуля, но гасит лишний gap-1 кластера (одно из двух полей).
    expect(wrapper.classList.contains('w-0')).toBe(true)
    expect(wrapper.classList.contains('-mr-1')).toBe(true)
  })

  it('«⋮» по-прежнему открывает Radix-меню', async () => {
    const container = await renderMenuNode()
    const button = container.querySelector('button[title="Actions"]') as HTMLButtonElement
    expect(button).not.toBeNull()

    await click(button)

    expect(document.body.textContent).toContain('Переименовать')
    expect(queryTreeMenu()).toBeNull()
  })

  it('меню открыто по долгому тапу: клик по пункту вызывает его onClick, меню закрывается, строку не активирует', async () => {
    const onClick = vi.fn()
    const itemClick = vi.fn()
    const container = await renderMenuNode({
      onClick,
      contextItems: [{ label: 'Переименовать', onClick: itemClick }],
    })
    const row = rowOf(container)

    vi.useFakeTimers()
    try {
      await dispatch(row, touchPointer('pointerdown', { clientX: 64, clientY: 48 }))
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const menu = queryTreeMenu()
      expect(menu).not.toBeNull()
      expect(menu!.getAttribute('aria-label')).toBe('Actions')

      // Android может не прислать синтетический click на отпускание пальца: сразу
      // тапаем по пункту меню (подавление click ещё взведено).
      const item = menu!.querySelector('[role="menuitem"]') as HTMLButtonElement
      expect(item).not.toBeNull()
      await act(async () => {
        item.click()
      })
      expect(itemClick).toHaveBeenCalledTimes(1)
      expect(queryTreeMenu()).toBeNull()
      expect(onClick).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('клик по разделителю меню не активирует строку', async () => {
    const onClick = vi.fn()
    const container = await renderMenuNode({
      onClick,
      contextItems: [
        { label: 'Переименовать', onClick: () => {} },
        'separator',
        { label: 'Удалить', onClick: () => {} },
      ],
    })
    const row = rowOf(container)
    await dispatch(
      row,
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }),
    )
    const menu = queryTreeMenu()
    expect(menu).not.toBeNull()
    const separator = [...menu!.children].find(
      (child) => child.getAttribute('role') !== 'menuitem',
    ) as HTMLElement
    expect(separator).toBeTruthy()

    await dispatch(separator, new MouseEvent('click', { bubbles: true, cancelable: true }))

    expect(onClick).not.toHaveBeenCalled()
  })
})

/**
 * Touch-видимость fallback-кнопки «⋮»: на coarse-pointer/телефоне/планшете
 * hover нет, поэтому обёртка «⋮» показывается по атрибуту `data-tree-more`
 * (старые селекторы `.group-hover\:block` из разметки ушли). Проверяем сам
 * CSS-текст (jsdom геометрию и медиа-условия не считает).
 */
describe('TreeNode — «⋮» видна на touch (CSS)', () => {
  const css = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/index.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '')

  function bodyOf(selector: string): string {
    for (const chunk of css.split('}')) {
      const open = chunk.lastIndexOf('{')
      if (open < 0) continue
      const selectors = chunk.slice(0, open).split(',').map((s) => s.trim())
      if (selectors.includes(selector)) return chunk.slice(open + 1)
    }
    return ''
  }

  for (const selector of [
    'html.pointer-coarse [data-tree-node] [data-tree-more]',
    'html.device-phone [data-tree-node] [data-tree-more]',
    'html.device-tablet [data-tree-node] [data-tree-more]',
  ]) {
    it(`${selector} → показывает обёртку «⋮» в полную ширину`, () => {
      const body = bodyOf(selector)
      expect(body, `правило ${selector}`).not.toBe('')
      expect(body).toContain('width: calc(1rem * var(--padding-scale, 1))')
      expect(body).toContain('overflow: visible')
    })
  }

  it('мёртвых селекторов .group-hover\\:block в [data-tree-node] не осталось', () => {
    expect(css).not.toContain('[data-tree-node] .group-hover\\:block')
  })

  it('поля ввода в строке дерева сохраняют выделение текста (iOS)', () => {
    const inputBody = bodyOf('[data-tree-node] input')
    expect(inputBody).not.toBe('')
    expect(inputBody).toContain('user-select: text')
    expect(inputBody).toContain('-webkit-user-select: text')
  })
})

/**
 * Строка без пунктов контекстного меню: заголовки секций «Избранное»/«Архив»
 * (`renderSection` в `ProjectsTab` не передаёт `contextItems`) и группа
 * «Без проекта» (`GroupNode` без `projectContextItems`). Меню там не должно
 * открываться никаким способом — в частности, не должна появляться пустая
 * рамка `CursorMenu` (`hasContextMenu`/`showContextMenu` — строго булевы,
 * в хук не утекает `enabled: undefined`).
 */
describe('TreeNode — строка без контекстного меню (секции, «Без проекта»)', () => {
  let disposeGuard: (() => void) | null = null

  afterEach(() => {
    disposeGuard?.()
    disposeGuard = null
  })

  async function renderSectionRow(props: Partial<TreeNodeBase> = {}): Promise<HTMLElement> {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(
        <I18nProvider>
          <TreeNode
            {...({
              id: 'group:favorites',
              label: 'Favorites',
              hasChildren: true,
              isExpanded: true,
              count: 2,
              contextItems: undefined,
              ...props,
            } as TreeNodeBase)}
          />
        </I18nProvider>,
      )
    })
    return container
  }

  function menuInDocument(): HTMLElement | null {
    return (
      document.querySelector<HTMLElement>('[data-cursor-menu]') ??
      document.querySelector<HTMLElement>('[data-testid="tree-node-menu"]')
    )
  }

  /** Все три способа открытия меню: ни один не должен дать рамку меню. */
  async function expectNoMenuAnyWay(row: HTMLElement): Promise<void> {
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 20,
    })
    await dispatch(row, event)
    expect(menuInDocument()).toBeNull()

    vi.useFakeTimers()
    try {
      await dispatch(row, touchPointer('pointerdown', { clientX: 40, clientY: 40 }))
      await act(async () => {
        vi.advanceTimersByTime(700)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(menuInDocument()).toBeNull()

    const keyEvent = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    await dispatch(row, keyEvent)
    expect(menuInDocument()).toBeNull()
  }

  it('без contextItems (заголовок «Избранное»/«Архив»): меню не открывается, нативное погашено guard\'ом', async () => {
    const container = await renderSectionRow()
    const row = container.querySelector<HTMLElement>('[data-tree-node]')!
    expect(row).not.toBeNull()
    // Fallback-кнопки «⋮» тоже нет — меню у строки нет вовсе.
    expect(row.querySelector('button')).toBeNull()

    disposeGuard = initNativeContextMenuGuard()

    // ПКМ: нативное меню погашено глобальным guard'ом, наш CursorMenu не открыт.
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 20,
    })
    await dispatch(row, event)
    expect(event.defaultPrevented).toBe(true)
    expect(menuInDocument()).toBeNull()

    await expectNoMenuAnyWay(row)
  })

  it('с пустым contextItems: [] — то же самое (пустая рамка не рисуется)', async () => {
    const container = await renderSectionRow({ contextItems: [] })
    const row = container.querySelector<HTMLElement>('[data-tree-node]')!
    expect(row).not.toBeNull()
    expect(row.querySelector('button')).toBeNull()

    disposeGuard = initNativeContextMenuGuard()
    await expectNoMenuAnyWay(row)
  })

  it('с пунктами меню (есть contextItems) — ПКМ открывает меню (регрессия)', async () => {
    const container = await renderSectionRow({
      contextItems: [{ label: 'Переименовать', onClick: () => {} }],
    })
    const row = container.querySelector<HTMLElement>('[data-tree-node]')!
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 30,
      clientY: 40,
    })
    await dispatch(row, event)

    expect(event.defaultPrevented).toBe(true)
    const menu = document.querySelector<HTMLElement>('[data-testid="tree-node-menu"]')
    expect(menu).not.toBeNull()
    expect(menu!.textContent).toContain('Переименовать')
  })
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
