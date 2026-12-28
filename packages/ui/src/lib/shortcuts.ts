/**
 * Общий matcher клавиатурных сокращений (PROP-167, шаг 0).
 *
 * Комбинация — строка через `+`, ключ последним токеном, регистр не важен:
 * `'mod+f'`, `'mod+shift+enter'`, `'alt+arrowup'`, `'mod+alt+p'`,
 * `'ctrl+shift+enter'`, `'escape'`.
 *
 * - `mod` — `metaKey` на macOS и `ctrlKey` на остальных платформах;
 * - модификаторы строгие: лишний зажатый модификатор → `false`;
 * - IME-композиция и автоповтор (без `allowRepeat`) → `false`;
 * - при нелатинской раскладке (и Option-подстановке macOS) ключ резолвится
 *   из физической клавиши `event.code`.
 */

/** Модификаторы, которые понимает `matchShortcut`. */
const MODIFIER_TOKENS = new Set(['mod', 'ctrl', 'meta', 'alt', 'shift'])

/** Окно двойного `Esc` для остановки хода (PROP-167, шаг 0). */
export const DOUBLE_ESCAPE_WINDOW_MS = 3000

/**
 * Двойной `Esc` (PROP-167: окно 3 с) — стоп хода. Первое нажатие только
 * взводит ожидание (`event.preventDefault()` — клавиша обработана), второе в
 * пределах окна вызывает `onFire` и сбрасывает метку.
 */
export function handleDoubleEscape(
  event: KeyboardEvent,
  state: { armedAt: number | null },
  onFire: () => void,
  now: number = Date.now(),
): boolean {
  if (!matchShortcut(event, 'escape')) return false
  event.preventDefault()
  if (state.armedAt !== null && now - state.armedAt <= DOUBLE_ESCAPE_WINDOW_MS) {
    state.armedAt = null
    onFire()
    return true
  }
  state.armedAt = now
  return false
}

/** Поддерживаемые не-буквенные/не-цифровые физические клавиши. */
const CODE_TO_KEY: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Backslash: '\\',
  Space: 'space',
  Enter: 'enter',
  NumpadEnter: 'enter',
  Escape: 'escape',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'delete',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Insert: 'insert',
}

/** Типы `input`, которые не являются текстовым полем ввода. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'radio',
  'submit',
  'reset',
  'file',
])

export interface MatchShortcutOptions {
  /** Разрешить срабатывание при автоповторе (`event.repeat`). */
  allowRepeat?: boolean
}

/**
 * macOS ли платформа (читается при каждом вызове — тесты подменяют
 * `navigator.platform`).
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const source = [nav.userAgentData?.platform, nav.platform, nav.userAgent]
    .filter(Boolean)
    .join(' ')
  return /mac/i.test(source)
}

/** Идёт ли IME-композиция (ввод китайского/японского/корейского и т.п.). */
export function isImeEvent(event: KeyboardEvent): boolean {
  return event.isComposing === true || event.keyCode === 229
}

/**
 * Является ли цель события полем ввода текста.
 *
 * Кнопки/чекбоксы/радио — не текстовые поля (на них шорткат не ломается).
 * `contenteditable` проверяется и атрибутом: jsdom не реализует
 * `isContentEditable`.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable === true) return true
  if (
    typeof el.closest === 'function' &&
    el.closest('[contenteditable]:not([contenteditable="false"])') !== null
  ) {
    return true
  }
  return false
}

/** Разбор строки комбинации: ключ последним токеном, до него — модификаторы. */
function parseCombo(combo: string): { key: string; mods: Set<string> } | null {
  if (!combo) return null
  const tokens = combo
    .split('+')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
  if (tokens.length === 0) return null
  const key = tokens[tokens.length - 1]!
  if (MODIFIER_TOKENS.has(key)) return null
  const mods = new Set<string>()
  for (let i = 0; i < tokens.length - 1; i++) {
    const mod = tokens[i]!
    if (!MODIFIER_TOKENS.has(mod)) return null
    mods.add(mod)
  }
  return { key, mods }
}

/** Имя клавиши по физическому `event.code` (раскладко-независимо). */
function keyFromCode(code: string | undefined): string | null {
  if (!code) return null
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter) return letter[1]!.toLowerCase()
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) return digit[1]!
  return CODE_TO_KEY[code] ?? null
}

/**
 * Совпадает ли событие `event` с комбинацией `combo`.
 *
 * Строго проверяет модификаторы (лишние зажатые → `false`), игнорирует
 * IME-композицию и автоповтор (если не `{ allowRepeat: true }`).
 */
export function matchShortcut(
  event: KeyboardEvent,
  combo: string,
  options?: MatchShortcutOptions,
): boolean {
  if (isImeEvent(event)) return false
  if (event.repeat && !options?.allowRepeat) return false

  const parsed = parseCombo(combo)
  if (!parsed) return false
  const { key, mods } = parsed

  const isMac = isMacPlatform()
  const wantCtrl = mods.has('ctrl') || (mods.has('mod') && !isMac)
  const wantMeta = mods.has('meta') || (mods.has('mod') && isMac)
  const wantAlt = mods.has('alt')
  const wantShift = mods.has('shift')
  if (event.ctrlKey !== wantCtrl) return false
  if (event.metaKey !== wantMeta) return false
  if (event.altKey !== wantAlt) return false
  if (event.shiftKey !== wantShift) return false

  const eventKey = typeof event.key === 'string' ? event.key : ''
  if (eventKey) {
    const lower = eventKey.toLowerCase()
    // Не-ASCII (кириллица, Option-подстановка macOS) не сравниваем — идём в code.
    if (lower.charCodeAt(0) <= 127 && lower === key) return true
  }
  const fromCode = keyFromCode(event.code)
  return fromCode !== null && fromCode === key
}
