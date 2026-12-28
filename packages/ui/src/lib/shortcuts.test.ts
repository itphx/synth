import { describe, it, expect, afterEach } from 'vitest'
import {
  DOUBLE_ESCAPE_WINDOW_MS,
  handleDoubleEscape,
  isEditableEventTarget,
  isImeEvent,
  isMacPlatform,
  matchShortcut,
} from './shortcuts'

function keyEvent(init: KeyboardEventInit & { keyCode?: number } = {}): KeyboardEvent {
  const { keyCode, ...rest } = init
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...rest })
  if (keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: keyCode, configurable: true })
  }
  return event
}

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform')

function setPlatform(value: string): void {
  Object.defineProperty(navigator, 'platform', { value, configurable: true })
}

afterEach(() => {
  if (originalPlatform) {
    Object.defineProperty(navigator, 'platform', originalPlatform)
  } else {
    // Свойства не было — убираем подмену.
    delete (navigator as unknown as { platform?: string }).platform
  }
})

describe('isMacPlatform', () => {
  it('MacIntel → true, Win32/Linux → false', () => {
    setPlatform('MacIntel')
    expect(isMacPlatform()).toBe(true)
    setPlatform('Win32')
    expect(isMacPlatform()).toBe(false)
    setPlatform('Linux x86_64')
    expect(isMacPlatform()).toBe(false)
  })
})

describe('matchShortcut — базовые комбинации', () => {
  it('mod+f: не-mac — ctrl, mac — meta', () => {
    setPlatform('Linux x86_64')
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true }), 'mod+f')).toBe(true)
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF', metaKey: true }), 'mod+f')).toBe(false)

    setPlatform('MacIntel')
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF', metaKey: true }), 'mod+f')).toBe(true)
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true }), 'mod+f')).toBe(false)
  })

  it('macOS: mod = только meta, ctrl + f не матчится без явного ctrl', () => {
    setPlatform('MacIntel')
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, metaKey: true }), 'mod+f')).toBe(false)
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, metaKey: true }), 'ctrl+mod+f'),
    ).toBe(true)
  })

  it('кириллическая раскладка: key «а», code KeyF → mod+f', () => {
    setPlatform('Linux x86_64')
    expect(
      matchShortcut(keyEvent({ key: 'а', code: 'KeyF', ctrlKey: true }), 'mod+f'),
    ).toBe(true)
  })

  it('несовпавший code — false (кириллица на другой клавише)', () => {
    setPlatform('Linux x86_64')
    expect(
      matchShortcut(keyEvent({ key: 'а', code: 'KeyG', ctrlKey: true }), 'mod+f'),
    ).toBe(false)
  })

  it('Option-подстановка macOS: altKey, key «ƒ», code KeyF → alt+f', () => {
    setPlatform('MacIntel')
    expect(
      matchShortcut(keyEvent({ key: 'ƒ', code: 'KeyF', altKey: true }), 'alt+f'),
    ).toBe(true)
  })

  it('mod+shift+enter, ctrl+shift+enter, escape', () => {
    expect(
      matchShortcut(keyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true, shiftKey: true }), 'mod+shift+enter'),
    ).toBe(true)
    expect(
      matchShortcut(keyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true, shiftKey: true }), 'ctrl+shift+enter'),
    ).toBe(true)
    expect(matchShortcut(keyEvent({ key: 'Escape', code: 'Escape' }), 'escape')).toBe(true)
  })

  it('alt+arrowup / alt+arrowdown', () => {
    expect(
      matchShortcut(keyEvent({ key: 'ArrowUp', code: 'ArrowUp', altKey: true }), 'alt+arrowup'),
    ).toBe(true)
    expect(
      matchShortcut(keyEvent({ key: 'ArrowDown', code: 'ArrowDown', altKey: true }), 'alt+arrowdown'),
    ).toBe(true)
  })

  it('mod+alt+p', () => {
    setPlatform('Linux x86_64')
    expect(
      matchShortcut(keyEvent({ key: 'p', code: 'KeyP', ctrlKey: true, altKey: true }), 'mod+alt+p'),
    ).toBe(true)
  })

  it('пунктуация и именованные клавиши через code', () => {
    expect(
      matchShortcut(keyEvent({ key: ';', code: 'Semicolon', ctrlKey: true }), 'mod+;'),
    ).toBe(true)
    expect(
      matchShortcut(keyEvent({ key: 'ж', code: 'Semicolon', ctrlKey: true }), 'mod+;'),
    ).toBe(true)
    expect(
      matchShortcut(keyEvent({ key: ' ', code: 'Space', ctrlKey: true }), 'mod+space'),
    ).toBe(true)
  })

  it('лишние модификаторы → false', () => {
    setPlatform('Linux x86_64')
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, shiftKey: true }), 'mod+f'),
    ).toBe(false)
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, altKey: true }), 'mod+f'),
    ).toBe(false)
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, metaKey: true }), 'mod+f'),
    ).toBe(false)
  })

  it('IME и автоповтор', () => {
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, isComposing: true }), 'mod+f'),
    ).toBe(false)
    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, keyCode: 229 }), 'mod+f'),
    ).toBe(false)
    expect(isImeEvent(keyEvent({ isComposing: true }))).toBe(true)
    expect(isImeEvent(keyEvent({ keyCode: 229 }))).toBe(true)
    expect(isImeEvent(keyEvent({ key: 'a' }))).toBe(false)

    expect(
      matchShortcut(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, repeat: true }), 'mod+f'),
    ).toBe(false)
    expect(
      matchShortcut(
        keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true, repeat: true }),
        'mod+f',
        { allowRepeat: true },
      ),
    ).toBe(true)
  })

  it('неизвестный модификатор в combo → false', () => {
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF' }), 'hyper+f')).toBe(false)
    expect(matchShortcut(keyEvent({ key: 'f', code: 'KeyF' }), '')).toBe(false)
  })

  it('окно двойного Esc — 3 с', () => {
    expect(DOUBLE_ESCAPE_WINDOW_MS).toBe(3000)
  })

  it('handleDoubleEscape: первое взводит, второе в окне вызывает onFire, после паузы — снова взводит', () => {
    const state = { armedAt: null as number | null }
    let fired = 0
    const onFire = () => {
      fired += 1
    }
    const esc = () => keyEvent({ key: 'Escape', code: 'Escape' })

    const first = esc()
    expect(handleDoubleEscape(first, state, onFire, 1000)).toBe(false)
    expect(first.defaultPrevented).toBe(true)
    expect(fired).toBe(0)

    expect(handleDoubleEscape(esc(), state, onFire, 4000)).toBe(true)
    expect(fired).toBe(1)
    expect(state.armedAt).toBeNull()

    // Пауза > окна — снова только взводит.
    expect(handleDoubleEscape(esc(), state, onFire, 10_000)).toBe(false)
    expect(handleDoubleEscape(esc(), state, onFire, 13_500)).toBe(false)
    expect(fired).toBe(1)

    // Не-Escape и Escape с модификатором — мимо.
    expect(handleDoubleEscape(keyEvent({ key: 'Escape', shiftKey: true }), state, onFire, 14_000)).toBe(false)
    expect(handleDoubleEscape(keyEvent({ key: 'Enter' }), state, onFire, 14_000)).toBe(false)
    expect(fired).toBe(1)
  })
})

describe('isEditableEventTarget', () => {
  it('input/textarea/select — поля ввода', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    expect(isEditableEventTarget(input)).toBe(true)
    expect(isEditableEventTarget(textarea)).toBe(true)
    expect(isEditableEventTarget(select)).toBe(true)
  })

  it('input кнопочных типов — не текстовое поле', () => {
    for (const type of ['button', 'checkbox', 'radio', 'submit', 'reset', 'file']) {
      const input = document.createElement('input')
      input.type = type
      expect(isEditableEventTarget(input), type).toBe(false)
    }
  })

  it('contenteditable (включая jsdom-фоллбек через атрибут)', () => {
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    expect(isEditableEventTarget(editable)).toBe(true)

    const inner = document.createElement('span')
    editable.appendChild(inner)
    expect(isEditableEventTarget(inner)).toBe(true)

    const notEditable = document.createElement('div')
    notEditable.setAttribute('contenteditable', 'false')
    expect(isEditableEventTarget(notEditable)).toBe(false)
  })

  it('обычный div и null — не поле ввода', () => {
    expect(isEditableEventTarget(document.createElement('div'))).toBe(false)
    expect(isEditableEventTarget(null)).toBe(false)
    expect(isEditableEventTarget(window)).toBe(false)
  })
})
