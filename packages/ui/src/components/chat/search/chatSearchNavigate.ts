// Навигация к сообщению по результату поиска: прокрутка + догрузка старых
// страниц истории, пока цель не окажется в загруженной ленте.
//
// Общий шов для панели поиска (через мост чата) и для `ChatTab`
// (`pendingMessageFocus` после перехода из глобального поиска).

/** Предел страниц истории, догружаемых ради одной цели (страховка от цикла). */
export const MAX_SEARCH_LOAD_PAGES = 20

/** Минимальный контракт цели прокрутки (совпадает с `ChatSearchBridge`). */
export interface MessageScrollTarget {
  scrollToMessage(messageId: string): boolean
  loadOlder(): Promise<void>
  hasOlder(): boolean
}

/**
 * Дождаться следующего кадра: после `loadOlder` лента перерисовывается, и
 * императивный handle (`scrollToAnchor`) обновляется только на рендере.
 */
export function waitForRender(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 0)
    }
  })
}

/**
 * Прокрутить к сообщению; если цели нет в загруженной ленте и есть старые
 * страницы — догружать их (не больше `maxPages`) и пробовать снова.
 * `true` — цель найдена и прокручена.
 */
export async function scrollToMessageWithLoad(
  target: MessageScrollTarget,
  messageId: string,
  options: { maxPages?: number; isCancelled?: () => boolean } = {},
): Promise<boolean> {
  const maxPages = options.maxPages ?? MAX_SEARCH_LOAD_PAGES
  const isCancelled = options.isCancelled ?? (() => false)
  if (target.scrollToMessage(messageId)) return true
  for (let page = 0; page < maxPages; page += 1) {
    if (isCancelled()) return false
    if (!target.hasOlder()) return false
    await target.loadOlder()
    if (isCancelled()) return false
    await waitForRender()
    if (isCancelled()) return false
    if (target.scrollToMessage(messageId)) return true
  }
  return false
}
