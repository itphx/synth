/**
 * Доводка прокрутки к группе ленты после `virtualizer.scrollToIndex`.
 *
 * Виртуализатор считает позицию по **оценкам** высот (`estimateSize`), поэтому
 * после отрисовки и замера группы скролл доводится до её фактического верха.
 * Если цель — конкретное сообщение внутри группы (блок хода из нескольких
 * сегментов), выравнивается само сообщение. Пока цель не отрисована или вне
 * окна — ждём кадр-другой (кап кадров).
 */

/** DOM-обёртка группы по ключу (для императивной прокрутки без CSS.escape). */
export function findGroupElement(root: HTMLElement, key: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>('[data-group-key]')
  for (const node of nodes) {
    if (node.dataset.groupKey === key) return node
  }
  return null
}

/** Элемент сообщения по `id` внутри группы (сегмент блока хода или пузырь). */
export function findMessageElement(root: HTMLElement, messageId: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>('[data-message-id]')
  for (const node of nodes) {
    if (node.dataset.messageId === messageId) return node
  }
  return null
}

/** Отступ от верха области прокрутки при выравнивании цели (px). */
export const SCROLL_TARGET_INSET = 12

/**
 * Довести скролл до сообщения `messageId` внутри группы (невиртуализированная
 * лента) по фактическому положению. В jsdom rect'ы нулевые — no-op (остаётся
 * прокрутка к группе).
 */
export function alignMessageInView(
  scrollEl: HTMLElement,
  groupEl: HTMLElement | null,
  messageId: string,
): void {
  const msgEl = findMessageElement(groupEl ?? scrollEl, messageId)
  if (!msgEl) return
  const rect = msgEl.getBoundingClientRect()
  if (rect.height === 0 && rect.top === 0) return
  const delta = rect.top - scrollEl.getBoundingClientRect().top - SCROLL_TARGET_INSET
  if (Math.abs(delta) > 4) scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta)
}

/** Сколько кадров ждём появления группы в окне виртуализатора. */
const SETTLE_MAX_FRAMES = 12

/**
 * Довести `scrollTop` до фактического верха группы `groupKey` (или сообщения
 * `messageId` внутри неё) после `scrollToIndex`. Ничего не делает, если группа
 * так и не появилась в окне.
 */
export function settleGroupScroll(scrollEl: HTMLElement, groupKey: string, messageId?: string): void {
  if (typeof requestAnimationFrame !== 'function') return
  let tries = 0
  const settle = () => {
    const groupEl = findGroupElement(scrollEl, groupKey)
    const box = scrollEl.getBoundingClientRect()
    const groupRect = groupEl?.getBoundingClientRect()
    const groupVisible = groupRect != null && groupRect.bottom > box.top && groupRect.top < box.bottom
    if (!groupEl || !groupRect || !groupVisible) {
      if (tries++ < SETTLE_MAX_FRAMES) requestAnimationFrame(settle)
      return
    }
    const msgEl = messageId ? findMessageElement(groupEl, messageId) : null
    const targetRect = msgEl?.getBoundingClientRect() ?? groupRect
    const delta = targetRect.top - box.top - SCROLL_TARGET_INSET
    if (Math.abs(delta) > 4) scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta)
  }
  requestAnimationFrame(settle)
}
