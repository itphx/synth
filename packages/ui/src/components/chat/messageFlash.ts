/**
 * Короткая подсветка сообщения после перехода к нему (поиск, шкала ленты):
 * яркая рамка с плавным затуханием (`chat-message-flash` + keyframes в
 * `styles/index.css`).
 *
 * Работает императивно по DOM: лента виртуализирована, и после прокрутки
 * элемент цели может появиться только через несколько кадров — поэтому
 * несколько кадров ждём `[data-message-id]` и только потом вешаем класс.
 *
 * Цель подсветки:
 * - сообщение/промпт (`flashMessage`) — пузырь сообщения (`[data-bubble]`),
 *   у сегмента внутри блока хода — сам блок (`turn-block`), иначе контейнер;
 * - ответ агента (`flashAnswer`): в подробном виде — граница пузыря (блок хода
 *   или пузырь одиночного ответа), в «Ленте» — разделитель над последним шагом
 *   (в ленте пузыря нет, ответ — плоская проза).
 */

/** Класс анимации (см. `styles/index.css`). */
export const MESSAGE_FLASH_CLASS = 'chat-message-flash'

/** Длительность анимации (мс) — совпадает с `animation` в CSS. */
export const MESSAGE_FLASH_DURATION_MS = 1600

/** Сколько кадров ждём появления элемента цели (виртуализация/догрузка). */
const FLASH_MAX_FRAMES = 24

/** Вид отображения ленты (`chatViewMode` в `useUIStore`). */
export type ChatViewModeLike = 'detailed' | 'feed'

function findMessageElement(container: HTMLElement, messageId: string): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]')
  for (const node of nodes) {
    if (node.dataset.messageId === messageId) return node
  }
  return null
}

/** Элемент, который подсвечиваем у сообщения/промпта: пузырь → блок → контейнер. */
function findMessageFlashTarget(messageEl: HTMLElement): HTMLElement {
  return (
    messageEl.querySelector<HTMLElement>('[data-bubble]') ??
    messageEl.closest<HTMLElement>('[data-testid="turn-block"]') ??
    messageEl
  )
}

/**
 * Разделитель шага **над** сообщением (`[data-step-divider]` — прямой сиблиг
 * сегмента внутри блока хода). Разделитель попытки (`data-attempt-divider`)
 * может стоять между ним и сегментом — пропускаем.
 */
function findStepDividerAbove(messageEl: HTMLElement): HTMLElement | null {
  let prev = messageEl.previousElementSibling
  while (prev) {
    if (prev.hasAttribute('data-step-divider')) return prev as HTMLElement
    if (prev.hasAttribute('data-attempt-divider')) {
      prev = prev.previousElementSibling
      continue
    }
    return null
  }
  return null
}

/**
 * Цель подсветки ответа агента: в подробном виде — пузырь (блок хода, иначе
 * пузырь одиночного ответа), в «Ленте» — разделитель над последним шагом
 * (если у ответа один шаг и разделителя нет — сам шаг).
 */
export function findAnswerFlashTarget(messageEl: HTMLElement, viewMode: ChatViewModeLike): HTMLElement {
  if (viewMode === 'feed') {
    return (
      findStepDividerAbove(messageEl) ??
      messageEl.querySelector<HTMLElement>('[data-bubble]') ??
      messageEl
    )
  }
  return (
    messageEl.closest<HTMLElement>('[data-testid="turn-block"]') ??
    messageEl.querySelector<HTMLElement>('[data-bubble]') ??
    messageEl
  )
}

function applyFlash(target: HTMLElement): void {
  target.classList.remove(MESSAGE_FLASH_CLASS)
  // Перезапуск CSS-анимации: сброс класса без reflow не запускает её заново.
  void target.offsetWidth
  target.classList.add(MESSAGE_FLASH_CLASS)
  window.setTimeout(() => target.classList.remove(MESSAGE_FLASH_CLASS), MESSAGE_FLASH_DURATION_MS)
}

function scheduleFlash(
  container: HTMLElement | null,
  messageId: string,
  pickTarget: (messageEl: HTMLElement) => HTMLElement,
): void {
  if (!container || !messageId) return
  if (typeof requestAnimationFrame !== 'function') return
  let frames = 0
  const tick = () => {
    const messageEl = findMessageElement(container, messageId)
    if (!messageEl) {
      if (frames++ < FLASH_MAX_FRAMES) requestAnimationFrame(tick)
      return
    }
    applyFlash(pickTarget(messageEl))
  }
  requestAnimationFrame(tick)
}

/**
 * Подсветить сообщение `messageId` в контейнере ленты (рамка с затуханием).
 * Повторный вызов по тому же элементу перезапускает анимацию.
 */
export function flashMessage(container: HTMLElement | null, messageId: string): void {
  scheduleFlash(container, messageId, findMessageFlashTarget)
}

/**
 * Подсветить ответ агента (`messageId` — его последний шаг): в подробном виде —
 * граница пузыря, в «Ленте» — разделитель над последним шагом.
 */
export function flashAnswer(
  container: HTMLElement | null,
  messageId: string,
  viewMode: ChatViewModeLike,
): void {
  scheduleFlash(container, messageId, (messageEl) => findAnswerFlashTarget(messageEl, viewMode))
}
