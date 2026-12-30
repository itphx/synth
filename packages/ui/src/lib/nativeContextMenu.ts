/**
 * Глобальный guard нативного контекстного меню браузера.
 *
 * В UI правый клик и долгий тап открывают собственное меню (`CursorMenu`),
 * поэтому браузерное `contextmenu` гасится на `document`. Исключения — там,
 * где нативное меню (и выделение) нужно пользователю:
 * - поля ввода и `contenteditable` (`isEditableEventTarget` из `@/lib/shortcuts`);
 * - редактор CodeMirror (`.cm-editor`) и терминал xterm (`.xterm`);
 * - непустое выделение текста (`window.getSelection()`) — правый клик отдаётся
 *   браузеру («Копировать»);
 * - элемент с атрибутом `data-native-context-menu` (или его предок) — точка
 *   расширения для отдельных поверхностей.
 *
 * Собственные обработчики наших поверхностей (ПКМ по строке/вкладке) сами
 * вызывают `preventDefault` — guard лишь страхует всё остальное.
 */
import { isEditableEventTarget } from '@/lib/shortcuts'

/** Селекторы зон, где нативное меню остаётся (редактор, терминал, расширение). */
const NATIVE_MENU_SELECTOR = '.cm-editor, .xterm, [data-native-context-menu]'

/** Есть ли непустое выделение текста (тогда правый клик отдаём браузеру). */
function hasTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const selection = window.getSelection()
  if (!selection) return false
  return selection.toString().trim() !== ''
}

/**
 * Разрешено ли показывать нативное меню для цели события `contextmenu`.
 */
export function isNativeContextMenuAllowed(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  if (isEditableEventTarget(target)) return true
  const el = target as Element
  if (typeof el.closest === 'function' && el.closest(NATIVE_MENU_SELECTOR) !== null) return true
  return hasTextSelection()
}

let guardListener: ((event: Event) => void) | null = null

/**
 * Вешает глобальный слушатель `contextmenu` на `document`.
 *
 * Идемпотентен: повторный вызов не плодит слушатели (та же функция-обработчик).
 * Возвращает отписку; вызов отписки снимает слушатель.
 */
export function initNativeContextMenuGuard(): () => void {
  if (typeof document === 'undefined') return () => {}
  if (!guardListener) {
    guardListener = (event: Event) => {
      if (isNativeContextMenuAllowed(event.target)) return
      event.preventDefault()
    }
    document.addEventListener('contextmenu', guardListener)
  }
  const listener = guardListener
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (guardListener !== listener) return
    document.removeEventListener('contextmenu', listener)
    guardListener = null
  }
}
