/**
 * Короткая подсветка сообщения после перехода к нему (поиск, рейлы-навигаторы):
 * яркая рамка с плавным затуханием (`chat-message-flash` + keyframes в
 * `styles/index.css`).
 *
 * Работает императивно по DOM: лента виртуализирована, и после прокрутки
 * элемент цели может появиться только через несколько кадров — поэтому
 * несколько кадров ждём `[data-message-id]` и только потом вешаем класс.
 * Подсвечивается **пузырь** сообщения (`[data-bubble]`), у сегмента внутри
 * блока хода — сам блок (`turn-block`), иначе — контейнер сообщения.
 */

/** Класс анимации (см. `styles/index.css`). */
export const MESSAGE_FLASH_CLASS = 'chat-message-flash'

/** Длительность анимации (мс) — совпадает с `animation` в CSS. */
export const MESSAGE_FLASH_DURATION_MS = 1600

/** Сколько кадров ждём появления элемента цели (виртуализация/догрузка). */
const FLASH_MAX_FRAMES = 24

/** Элемент, который подсвечиваем: пузырь → блок хода → контейнер сообщения. */
function findFlashTarget(container: HTMLElement, messageId: string): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]')
  let messageEl: HTMLElement | null = null
  for (const node of nodes) {
    if (node.dataset.messageId === messageId) {
      messageEl = node
      break
    }
  }
  if (!messageEl) return null
  return (
    messageEl.querySelector<HTMLElement>('[data-bubble]') ??
    messageEl.closest<HTMLElement>('[data-testid="turn-block"]') ??
    messageEl
  )
}

/**
 * Подсветить сообщение `messageId` в контейнере ленты (рамка с затуханием).
 * Повторный вызов по тому же элементу перезапускает анимацию.
 */
export function flashMessage(container: HTMLElement | null, messageId: string): void {
  if (!container || !messageId) return
  if (typeof requestAnimationFrame !== 'function') return
  let frames = 0
  const tick = () => {
    const target = findFlashTarget(container, messageId)
    if (!target) {
      if (frames++ < FLASH_MAX_FRAMES) requestAnimationFrame(tick)
      return
    }
    target.classList.remove(MESSAGE_FLASH_CLASS)
    // Перезапуск CSS-анимации: сброс класса без reflow не запускает её заново.
    void target.offsetWidth
    target.classList.add(MESSAGE_FLASH_CLASS)
    window.setTimeout(() => target.classList.remove(MESSAGE_FLASH_CLASS), MESSAGE_FLASH_DURATION_MS)
  }
  requestAnimationFrame(tick)
}
