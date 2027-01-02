/**
 * Кликабельные пути к файлам в готовом DOM (markdown-ответы, результаты
 * файловых тулов).
 *
 * Правила распознавания — общие с ядром (`@itphx/synth-shared/utils`:
 * `normalizePathRef` / `isFileLikePathToken`); здесь только DOM-обвязка:
 *  - обход текстовых узлов (пропускаем `a`, `script`, `style`, `button`,
 *    `textarea`, шапку блока кода; `pre` — только при `includePre: true`,
 *    и никогда не трогаем `code` внутри `pre`);
 *  - кандидаты проверяются на существование вызывающим (`existing`) — ссылкой
 *    становится только существующий файл;
 *  - относительные markdown-ссылки (`<a href="docs/a.md">`) получают
 *    `data-file-path` и `href="#"`, если файл существует; внешние ссылки,
 *    якоря и `/api/…` не трогаются.
 *
 * Повторный проход идемпотентен: сгенерированные ссылки помечены
 * `data-file-link="1"` и не оборачиваются второй раз; `unwrapFileLinks`
 * возвращает текст перед пересборкой (при смене множества существующих).
 */
import { normalizePathRef } from '@itphx/synth-shared/utils'

/** CSS-класс ссылки-пути (оформление — `styles/index.css`). */
export const FILE_LINK_CLASS = 'md-file-link'

/** Маркер сгенерированной нами ссылки (чтобы отличать от прочих `a`). */
export const FILE_LINK_ATTR = 'data-file-link'

/** Краевая пунктуация токена (зеркало `packages/shared/src/utils/path-refs.ts`). */
const LEADING_PUNCTUATION = new Set(['(', '[', '{', '<', "'", '"', '`'])
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', "'", '"', '`'])

/** Узлы, внутри которых пути ссылками не становятся. */
const SKIP_CLOSEST = 'a, script, style, textarea, button, .md-code-head'

/** Схема URL (`http:`, `mailto:`, `data:`, …) — не относительный путь. */
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

export interface PathMatchInText {
  /** Исходный срез (например `src/app.ts:12`) — он и станет текстом ссылки. */
  raw: string
  /** Нормализованный путь файла (без `./`, `:line(:col)` и краевой пунктуации). */
  path: string
  index: number
  end: number
}

/**
 * Найти **все** вхождения путей в тексте (в отличие от `extractPathRefs`, дубли
 * не схлопываются — каждый токен оборачивается отдельно).
 */
export function findPathMatchesInText(text: string): PathMatchInText[] {
  const hits: PathMatchInText[] = []
  if (!text) return hits
  const tokenRe = /\S+/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    const token = match[0]
    let start = 0
    let end = token.length
    let changed = true
    while (changed) {
      changed = false
      while (start < end && LEADING_PUNCTUATION.has(token[start]!)) {
        start++
        changed = true
      }
      while (end > start && TRAILING_PUNCTUATION.has(token[end - 1]!)) {
        end--
        changed = true
      }
    }
    if (start >= end) continue
    const raw = token.slice(start, end)
    const path = normalizePathRef(raw)
    if (!path) continue
    hits.push({ raw, path, index: match.index + start, end: match.index + end })
  }
  return hits
}

interface WalkOptions {
  includePre?: boolean
  visit: (node: Text) => void
}

/** Обойти текстовые узлы, пригодные для разметки путей. */
function walkTextNodes(root: HTMLElement, { includePre = false, visit }: WalkOptions): void {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text)
  }
  for (const node of nodes) {
    const parent = node.parentElement
    if (!parent) continue
    if (parent.closest(SKIP_CLOSEST)) continue
    const pre = parent.closest('pre')
    if (pre) {
      // `pre` — только по явному запросу, и код внутри него не трогаем никогда.
      if (!includePre) continue
      if (parent.closest('pre code')) continue
    }
    visit(node)
  }
}

/**
 * Относительный `href` → путь файла (`null` — не относительная ссылка:
 * схема, protocol-relative, якорь, абсолютный путь/`/api/…`, пустой).
 * Query/hash отбрасываются, `%`-кодирование декодируется.
 */
export function normalizeRelativeHref(href: string | null | undefined): string | null {
  if (!href) return null
  const value = href.trim()
  if (!value) return null
  if (value.startsWith('#') || value.startsWith('/')) return null
  if (value.startsWith('//')) return null
  if (URL_SCHEME_RE.test(value)) return null
  const cut = value.search(/[?#]/)
  const raw = cut >= 0 ? value.slice(0, cut) : value
  if (!raw) return null
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    // Битый процент — оставляем как есть, не бросаем.
  }
  return normalizePathRef(decoded)
}

/** Путь ссылки: уже размеченный `data-file-path` или относительный `href`. */
function anchorPath(anchor: HTMLAnchorElement): string | null {
  const dataPath = anchor.getAttribute('data-file-path')
  if (dataPath) return normalizePathRef(dataPath)
  return normalizeRelativeHref(anchor.getAttribute('href'))
}

/**
 * Собрать кандидатов-пути из DOM: токены текстовых узлов (включая inline
 * `code`, но не `pre` без `includePre`) и относительные `a[href]`.
 */
export function collectFilePathCandidates(
  root: HTMLElement,
  opts: { includePre?: boolean } = {},
): string[] {
  const paths = new Set<string>()
  walkTextNodes(root, {
    includePre: opts.includePre === true,
    visit: (node) => {
      for (const hit of findPathMatchesInText(node.data)) paths.add(hit.path)
    },
  })
  for (const anchor of Array.from(root.querySelectorAll<HTMLAnchorElement>('a'))) {
    if (anchor.getAttribute(FILE_LINK_ATTR) === '1') continue
    const path = anchorPath(anchor)
    if (path) paths.add(path)
  }
  return [...paths]
}

/** Создать ссылку-путь с исходным текстом (текст пользователя не меняется). */
function createFileAnchor(doc: Document, raw: string, path: string): HTMLAnchorElement {
  const anchor = doc.createElement('a')
  anchor.setAttribute('href', '#')
  anchor.setAttribute('data-file-path', path)
  anchor.setAttribute(FILE_LINK_ATTR, '1')
  anchor.className = FILE_LINK_CLASS
  anchor.textContent = raw
  return anchor
}

/**
 * Обернуть вхождения существующих путей в ссылки `<a data-file-path>`.
 * Возвращает число созданных ссылок. Уже обёрнутые (внутри `a`) не трогаются,
 * поэтому повторный проход не ломает разметку.
 */
export function linkifyFilePaths(
  root: HTMLElement,
  opts: { existing: Set<string>; includePre?: boolean },
): number {
  const { existing } = opts
  if (existing.size === 0) return 0
  const doc = root.ownerDocument
  let wrapped = 0
  walkTextNodes(root, {
    includePre: opts.includePre === true,
    visit: (node) => {
      const text = node.data
      const hits = findPathMatchesInText(text).filter((hit) => existing.has(hit.path))
      if (hits.length === 0) return
      const fragment = doc.createDocumentFragment()
      let lastIndex = 0
      for (const hit of hits) {
        if (hit.index > lastIndex) {
          fragment.appendChild(doc.createTextNode(text.slice(lastIndex, hit.index)))
        }
        fragment.appendChild(createFileAnchor(doc, hit.raw, hit.path))
        lastIndex = hit.end
        wrapped += 1
      }
      if (lastIndex < text.length) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex)))
      }
      node.parentNode?.replaceChild(fragment, node)
    },
  })
  return wrapped
}

/**
 * Снять сгенерированные нами ссылки-пути, вернув исходный текст (перед
 * пересборкой при смене множества существующих файлов).
 */
export function unwrapFileLinks(root: HTMLElement): void {
  const doc = root.ownerDocument
  for (const anchor of Array.from(
    root.querySelectorAll<HTMLAnchorElement>(`a[${FILE_LINK_ATTR}="1"]`),
  )) {
    const parent = anchor.parentNode
    if (!parent) continue
    parent.replaceChild(doc.createTextNode(anchor.textContent ?? ''), anchor)
  }
}

/**
 * Разметить относительные markdown-ссылки: если цель — существующий файл,
 * проставить `data-file-path` и убрать переход (`href="#"`). Внешние ссылки,
 * якоря, `/api/…` и несуществующие цели остаются как есть.
 */
export function relativizeFileAnchors(root: HTMLElement, existing: Set<string>): number {
  let marked = 0
  for (const anchor of Array.from(root.querySelectorAll<HTMLAnchorElement>('a'))) {
    if (anchor.getAttribute(FILE_LINK_ATTR) === '1') continue
    const path = anchorPath(anchor)
    if (!path) continue
    if (!existing.has(path)) {
      // Наша прежняя разметка (файл удалён) — снимаем ссылку, возвращая href.
      if (anchor.hasAttribute('data-file-path') && anchor.classList.contains(FILE_LINK_CLASS)) {
        anchor.removeAttribute('data-file-path')
        anchor.classList.remove(FILE_LINK_CLASS)
        const original = anchor.getAttribute('data-file-href')
        if (original !== null) {
          anchor.setAttribute('href', original)
          anchor.removeAttribute('data-file-href')
        }
      }
      continue
    }
    const href = anchor.getAttribute('href')
    // Исходный относительный href — чтобы вернуть его, если файл исчезнет.
    if (href !== null && !anchor.hasAttribute('data-file-href')) {
      anchor.setAttribute('data-file-href', href)
    }
    if (anchor.hasAttribute('href')) anchor.setAttribute('href', '#')
    anchor.setAttribute('data-file-path', path)
    anchor.classList.add(FILE_LINK_CLASS)
    marked += 1
  }
  return marked
}
