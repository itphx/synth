// Подсветка результатов поиска в ленте чата через CSS Custom Highlight API.
//
// Термины нормализуются так же, как на сервере (`normalizeSearchQuery`):
// split по пробелам, длина ≥ 3, lowercase, dedupe. Диапазоны ищутся по
// текстовым узлам DOM (TreeWalker), поэтому подсветка не ломает разметку и
// перерисовывается при виртуализации ленты (DOM меняется — вызывающий
// пересчитывает диапазоны заново).

const MIN_TERM_LENGTH = 3
const HIGHLIGHT_NAME = 'chat-search'
const CURRENT_HIGHLIGHT_NAME = 'chat-search-current'

/** Термины запроса для подсветки: ≥3 символов, lowercase, без дублей. */
export function toHighlightTerms(query: string): string[] {
  if (typeof query !== 'string') return []
  const seen = new Set<string>()
  const terms: string[] = []
  for (const raw of query.trim().split(/\s+/)) {
    const term = raw.toLowerCase()
    if (term.length < MIN_TERM_LENGTH) continue
    if (seen.has(term)) continue
    seen.add(term)
    terms.push(term)
  }
  return terms
}

/** Теги, текст которых не подсвечиваем (служебные/невидимые). */
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA'])

/**
 * Найти все вхождения терминов в текстовых узлах `root` (case-insensitive).
 * Диапазоны возвращаются в порядке документа.
 */
export function findTermRanges(root: Element, terms: string[]): Range[] {
  if (!root || terms.length === 0) return []
  const doc = root.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc) return []
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const ranges: Range[] = []
  let node = walker.nextNode()
  while (node) {
    const textNode = node as Text
    const parent = textNode.parentElement
    if (parent && !SKIP_TAGS.has(parent.tagName)) {
      const text = textNode.data
      const lower = text.toLowerCase()
      if (lower.length > 0) {
        for (const term of terms) {
          if (!term) continue
          let from = 0
          while (from <= lower.length - term.length) {
            const idx = lower.indexOf(term, from)
            if (idx < 0) break
            const range = doc.createRange()
            range.setStart(textNode, idx)
            range.setEnd(textNode, idx + term.length)
            ranges.push(range)
            from = idx + term.length
          }
        }
      }
    }
    node = walker.nextNode()
  }
  if (ranges.length > 1 && typeof Range !== 'undefined') {
    ranges.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b))
  }
  return ranges
}

function hasHighlightSupport(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Highlight' in window &&
    typeof CSS !== 'undefined' &&
    'highlights' in CSS
  )
}

/**
 * Отрисовать подсветку: все вхождения — `chat-search`, текущее — `chat-search-current`
 * (priority 1). Без поддержки CSS Custom Highlight API — no-op.
 */
export function paintSearchHighlights(all: Range[], current: Range[]): void {
  if (!hasHighlightSupport()) return
  const registry = CSS.highlights
  if (all.length === 0) {
    registry.delete(HIGHLIGHT_NAME)
  } else {
    registry.set(HIGHLIGHT_NAME, new Highlight(...all))
  }
  if (current.length === 0) {
    registry.delete(CURRENT_HIGHLIGHT_NAME)
  } else {
    const highlight = new Highlight(...current)
    highlight.priority = 1
    registry.set(CURRENT_HIGHLIGHT_NAME, highlight)
  }
}

/** Снять подсветку поиска (закрытие панели/смена области/пустой запрос). */
export function clearSearchHighlights(): void {
  if (!hasHighlightSupport()) return
  CSS.highlights.delete(HIGHLIGHT_NAME)
  CSS.highlights.delete(CURRENT_HIGHLIGHT_NAME)
}
