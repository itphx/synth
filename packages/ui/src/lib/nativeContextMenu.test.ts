/**
 * Глобальный guard нативного контекстного меню: обычные поверхности гасят
 * `contextmenu`, исключения (поля ввода, contenteditable, CodeMirror, xterm,
 * `data-native-context-menu`, непустое выделение) — нет; `data-native-context-menu="off"`
 * запрещает нативное меню всегда (даже при выделении); init идемпотентен.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { isNativeContextMenuAllowed, initNativeContextMenuGuard } from './nativeContextMenu'

let disposers: Array<() => void> = []

function dispatchContextMenu(target: EventTarget): MouseEvent {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

function freshElement(tag = 'div', attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value)
  document.body.appendChild(el)
  return el
}

function selectText(el: HTMLElement, text: string): void {
  el.textContent = text
  const range = document.createRange()
  range.selectNodeContents(el)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

afterEach(() => {
  for (const dispose of disposers) dispose()
  disposers = []
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ''
})

describe('isNativeContextMenuAllowed', () => {
  it('обычный div — нативное меню не разрешено', () => {
    const el = freshElement()
    expect(isNativeContextMenuAllowed(el)).toBe(false)
  })

  it('поля ввода и contenteditable — разрешено', () => {
    const input = freshElement('input')
    const textarea = freshElement('textarea')
    const editable = freshElement('div', { contenteditable: 'true' })
    expect(isNativeContextMenuAllowed(input)).toBe(true)
    expect(isNativeContextMenuAllowed(textarea)).toBe(true)
    expect(isNativeContextMenuAllowed(editable)).toBe(true)
  })

  it('CodeMirror и xterm (включая потомков) — разрешено', () => {
    const cm = freshElement('div', { class: 'cm-editor' })
    const cmChild = document.createElement('div')
    cm.appendChild(cmChild)
    const xterm = freshElement('div', { class: 'xterm' })
    const xtermChild = document.createElement('span')
    xterm.appendChild(xtermChild)

    expect(isNativeContextMenuAllowed(cmChild)).toBe(true)
    expect(isNativeContextMenuAllowed(xtermChild)).toBe(true)
  })

  it('элемент с data-native-context-menu или его потомок — разрешено', () => {
    const host = freshElement('div', { 'data-native-context-menu': '' })
    const child = document.createElement('span')
    host.appendChild(child)

    expect(isNativeContextMenuAllowed(host)).toBe(true)
    expect(isNativeContextMenuAllowed(child)).toBe(true)
  })

  it('непустое выделение текста — разрешено, пустое — нет', () => {
    const el = freshElement()
    el.textContent = 'выделенный текст'
    expect(isNativeContextMenuAllowed(el)).toBe(false)

    selectText(el, 'выделенный текст')
    expect(window.getSelection()?.toString().trim()).not.toBe('')
    expect(isNativeContextMenuAllowed(el)).toBe(true)

    window.getSelection()?.removeAllRanges()
    expect(isNativeContextMenuAllowed(el)).toBe(false)
  })

  it('data-native-context-menu="off" на элементе и предке запрещает меню даже при выделении', () => {
    const host = freshElement('div', { 'data-native-context-menu': 'off' })
    host.textContent = 'текст уведомления'
    const child = document.createElement('span')
    child.textContent = 'строка'
    host.appendChild(child)

    // Без выделения и с выделением — запрещено.
    expect(isNativeContextMenuAllowed(host)).toBe(false)
    expect(isNativeContextMenuAllowed(child)).toBe(false)
    // Выделяем самим диапазоном (без перезаписи textContent — потомок остаётся в DOM).
    const range = document.createRange()
    range.selectNodeContents(host)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    expect(window.getSelection()?.toString().trim()).not.toBe('')
    expect(isNativeContextMenuAllowed(host)).toBe(false)
    expect(isNativeContextMenuAllowed(child)).toBe(false)
  })

  it('data-native-context-menu (без off) по-прежнему разрешает — даже рядом с off-значением', () => {
    const on = freshElement('div', { 'data-native-context-menu': '' })
    const onTrue = freshElement('div', { 'data-native-context-menu': 'true' })
    expect(isNativeContextMenuAllowed(on)).toBe(true)
    expect(isNativeContextMenuAllowed(onTrue)).toBe(true)
  })
})

describe('initNativeContextMenuGuard', () => {
  it('гасит contextmenu на обычном div, но не на исключениях', () => {
    disposers.push(initNativeContextMenuGuard())

    const plain = freshElement()
    const prevented = dispatchContextMenu(plain)
    expect(prevented.defaultPrevented).toBe(true)

    const input = freshElement('input')
    expect(dispatchContextMenu(input).defaultPrevented).toBe(false)

    const textarea = freshElement('textarea')
    expect(dispatchContextMenu(textarea).defaultPrevented).toBe(false)

    const editable = freshElement('div', { contenteditable: 'true' })
    expect(dispatchContextMenu(editable).defaultPrevented).toBe(false)

    const cm = freshElement('div', { class: 'cm-editor' })
    expect(dispatchContextMenu(cm).defaultPrevented).toBe(false)

    const xterm = freshElement('div', { class: 'xterm' })
    expect(dispatchContextMenu(xterm).defaultPrevented).toBe(false)

    const native = freshElement('div', { 'data-native-context-menu': '' })
    expect(dispatchContextMenu(native).defaultPrevented).toBe(false)
  })

  it('не гасит contextmenu при непустом выделении текста', () => {
    disposers.push(initNativeContextMenuGuard())
    const el = freshElement()
    selectText(el, 'копируемый текст')
    expect(dispatchContextMenu(el).defaultPrevented).toBe(false)
  })

  it('data-native-context-menu="off": гасит contextmenu и при выделении, и на вложенном элементе', () => {
    disposers.push(initNativeContextMenuGuard())
    const host = freshElement('div', { 'data-native-context-menu': 'off' })
    host.textContent = 'уведомление'
    const child = document.createElement('span')
    host.appendChild(child)

    expect(dispatchContextMenu(host).defaultPrevented).toBe(true)
    expect(dispatchContextMenu(child).defaultPrevented).toBe(true)

    // Выделяем диапазоном по host (потомок остаётся в DOM).
    const range = document.createRange()
    range.selectNodeContents(host)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    expect(window.getSelection()?.toString().trim()).not.toBe('')
    expect(dispatchContextMenu(child).defaultPrevented).toBe(true)

    // А без off тот же текст с выделением — нативное меню разрешено.
    window.getSelection()?.removeAllRanges()
    const allowed = freshElement('div', { 'data-native-context-menu': '' })
    expect(dispatchContextMenu(allowed).defaultPrevented).toBe(false)
  })

  it('идемпотентен: двойной init не плодит слушатели, отписка снимает guard', () => {
    const dispose1 = initNativeContextMenuGuard()
    const dispose2 = initNativeContextMenuGuard()
    disposers.push(dispose1, dispose2)

    const el = freshElement()
    expect(dispatchContextMenu(el).defaultPrevented).toBe(true)

    dispose1()
    // Второй вызов init использовал тот же слушатель; после отписки guard снят.
    expect(dispatchContextMenu(el).defaultPrevented).toBe(false)

    // Повторная отписка безопасна.
    expect(() => dispose1()).not.toThrow()
    expect(() => dispose2()).not.toThrow()
  })

  it('после отписки guard можно установить снова', () => {
    disposers.push(initNativeContextMenuGuard())
    const el = freshElement()
    expect(dispatchContextMenu(el).defaultPrevented).toBe(true)
    for (const dispose of disposers) dispose()
    disposers = []
    expect(dispatchContextMenu(el).defaultPrevented).toBe(false)

    disposers.push(initNativeContextMenuGuard())
    expect(dispatchContextMenu(el).defaultPrevented).toBe(true)
  })
})
