import { describe, it, expect } from 'vitest'
import {
  collectFilePathCandidates,
  findPathMatchesInText,
  linkifyFilePaths,
  normalizeRelativeHref,
  relativizeFileAnchors,
  unwrapFileLinks,
  FILE_LINK_ATTR,
  FILE_LINK_CLASS,
} from './fileLinks'

function makeRoot(html: string): HTMLDivElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

function cleanup(root: HTMLElement): void {
  root.remove()
}

describe('findPathMatchesInText', () => {
  it('находит все вхождения путей, не схлопывая дубли', () => {
    const text = 'Правлю src/app.ts и src/app.ts снова'
    const hits = findPathMatchesInText(text)
    expect(hits.map((hit) => hit.path)).toEqual(['src/app.ts', 'src/app.ts'])
    for (const hit of hits) expect(text.slice(hit.index, hit.end)).toBe(hit.raw)
  })

  it('отрезает краевую пунктуацию, суффикс :line остаётся в raw', () => {
    const hits = findPathMatchesInText('(см. src/app.ts:12).')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.raw).toBe('src/app.ts:12')
    expect(hits[0]!.path).toBe('src/app.ts')
  })

  it('URL, абсолютные и ../ пути не считаются путями файла', () => {
    const hits = findPathMatchesInText(
      'https://example.com/a/b.ts /etc/passwd ../secret.txt mailto:a@b.c',
    )
    expect(hits).toEqual([])
  })
})

describe('linkifyFilePaths', () => {
  it('оборачивает существующий путь в текстовом узле, текст не меняется', () => {
    const root = makeRoot('<p>Открой src/app.ts и всё</p>')
    try {
      const wrapped = linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(wrapped).toBe(1)
      const links = root.querySelectorAll<HTMLAnchorElement>('a[data-file-path]')
      expect(links).toHaveLength(1)
      expect(links[0]!.getAttribute('href')).toBe('#')
      expect(links[0]!.getAttribute('data-file-path')).toBe('src/app.ts')
      expect(links[0]!.getAttribute(FILE_LINK_ATTR)).toBe('1')
      expect(links[0]!.className).toBe(FILE_LINK_CLASS)
      expect(links[0]!.textContent).toBe('src/app.ts')
      expect(root.textContent).toBe('Открой src/app.ts и всё')
    } finally {
      cleanup(root)
    }
  })

  it('два одинаковых пути в одном тексте оборачиваются оба', () => {
    const root = makeRoot('<p>src/a.ts и src/a.ts</p>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/a.ts']) })
      expect(root.querySelectorAll('a[data-file-path="src/a.ts"]')).toHaveLength(2)
      expect(root.textContent).toBe('src/a.ts и src/a.ts')
    } finally {
      cleanup(root)
    }
  })

  it('пунктуация вокруг пути остаётся снаружи ссылки', () => {
    const root = makeRoot('<p>(см. src/app.ts).</p>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(root.textContent).toBe('(см. src/app.ts).')
      expect(root.querySelector('a[data-file-path]')!.textContent).toBe('src/app.ts')
    } finally {
      cleanup(root)
    }
  })

  it('inline-код оборачивается, fenced pre по умолчанию — нет', () => {
    const root = makeRoot('<p><code>src/app.ts</code></p><pre><code>src/app.ts</code></pre>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      const links = root.querySelectorAll('a[data-file-path]')
      expect(links).toHaveLength(1)
      expect(root.querySelector('code a[data-file-path]')).not.toBeNull()
      expect(root.querySelector('pre a[data-file-path]')).toBeNull()
    } finally {
      cleanup(root)
    }
  })

  it('includePre: true — путь в pre становится ссылкой, но code внутри pre не трогаем', () => {
    const root = makeRoot('<pre>src/app.ts</pre><pre><code>src/app.ts</code></pre>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']), includePre: true })
      expect(root.querySelectorAll('a[data-file-path]')).toHaveLength(1)
      expect(root.querySelector('pre > a[data-file-path]')).not.toBeNull()
      expect(root.querySelector('pre code a[data-file-path]')).toBeNull()
    } finally {
      cleanup(root)
    }
  })

  it('несуществующие пути не оборачиваются', () => {
    const root = makeRoot('<p>missing.ts и src/nope.ts</p>')
    try {
      expect(linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })).toBe(0)
      expect(root.querySelector('a')).toBeNull()
      expect(root.textContent).toBe('missing.ts и src/nope.ts')
    } finally {
      cleanup(root)
    }
  })

  it('ссылки (a) не трогает: текст внутри ссылки не оборачивается повторно', () => {
    const root = makeRoot('<p><a href="https://example.com">src/app.ts</a></p>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(root.querySelectorAll('a')).toHaveLength(1)
      expect(root.querySelector('a[data-file-path]')).toBeNull()
    } finally {
      cleanup(root)
    }
  })

  it('повторный проход идемпотентен: двойной обёртки нет', () => {
    const root = makeRoot('<p>src/app.ts</p>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(root.querySelectorAll('a')).toHaveLength(1)
      expect(root.textContent).toBe('src/app.ts')
    } finally {
      cleanup(root)
    }
  })

  it('unwrapFileLinks возвращает текст и позволяет пересобрать ссылки', () => {
    const root = makeRoot('<p>src/app.ts</p>')
    try {
      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(root.querySelector('a')).not.toBeNull()

      unwrapFileLinks(root)
      expect(root.querySelector('a')).toBeNull()
      expect(root.textContent).toBe('src/app.ts')

      linkifyFilePaths(root, { existing: new Set(['src/app.ts']) })
      expect(root.querySelectorAll('a')).toHaveLength(1)
    } finally {
      cleanup(root)
    }
  })
})

describe('normalizeRelativeHref и relativizeFileAnchors', () => {
  it('относительный href: query/hash отбрасываются, %-кодирование декодируется', () => {
    expect(normalizeRelativeHref('docs/a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('./src/app.ts:12')).toBe('src/app.ts')
    expect(normalizeRelativeHref('docs/a.md?plain=1#top')).toBe('docs/a.md')
    expect(normalizeRelativeHref('docs/guide%2Fintro.md')).toBe('docs/guide/intro.md')
  })

  it('внешние ссылки, якоря, абсолютные и /api/… — не относительные пути', () => {
    expect(normalizeRelativeHref('https://example.com/a.md')).toBeNull()
    expect(normalizeRelativeHref('http://example.com')).toBeNull()
    expect(normalizeRelativeHref('//cdn.example.com/a.md')).toBeNull()
    expect(normalizeRelativeHref('mailto:user@example.com')).toBeNull()
    expect(normalizeRelativeHref('#section')).toBeNull()
    expect(normalizeRelativeHref('/api/v2/fs/raw?path=a.md')).toBeNull()
    expect(normalizeRelativeHref('/abs/path.md')).toBeNull()
    expect(normalizeRelativeHref('')).toBeNull()
  })

  it('существующая относительная ссылка получает data-file-path и href="#"', () => {
    const root = makeRoot('<p><a href="docs/a.md">файл</a></p>')
    try {
      const marked = relativizeFileAnchors(root, new Set(['docs/a.md']))
      expect(marked).toBe(1)
      const link = root.querySelector<HTMLAnchorElement>('a')!
      expect(link.getAttribute('href')).toBe('#')
      expect(link.getAttribute('data-file-path')).toBe('docs/a.md')
      expect(link.textContent).toBe('файл')
      expect(link.classList.contains(FILE_LINK_CLASS)).toBe(true)
    } finally {
      cleanup(root)
    }
  })

  it('повторный проход с пустым множеством снимает нашу разметку и возвращает href', () => {
    const root = makeRoot('<p><a href="docs/a.md">файл</a></p>')
    try {
      relativizeFileAnchors(root, new Set(['docs/a.md']))
      const link = root.querySelector<HTMLAnchorElement>('a')!
      expect(link.getAttribute('href')).toBe('#')

      relativizeFileAnchors(root, new Set())
      expect(link.hasAttribute('data-file-path')).toBe(false)
      expect(link.getAttribute('href')).toBe('docs/a.md')
      expect(link.classList.contains(FILE_LINK_CLASS)).toBe(false)
    } finally {
      cleanup(root)
    }
  })

  it('несуществующая относительная ссылка не размечивается', () => {
    const root = makeRoot('<p><a href="docs/missing.md">файл</a></p>')
    try {
      expect(relativizeFileAnchors(root, new Set(['docs/a.md']))).toBe(0)
      const link = root.querySelector<HTMLAnchorElement>('a')!
      expect(link.getAttribute('href')).toBe('docs/missing.md')
      expect(link.hasAttribute('data-file-path')).toBe(false)
    } finally {
      cleanup(root)
    }
  })

  it('внешние ссылки и якоря не тронуты', () => {
    const root = makeRoot(
      '<a href="https://example.com/a.md">ext</a> <a href="#anchor">anchor</a> <a href="/api/v2/x">api</a>',
    )
    try {
      expect(relativizeFileAnchors(root, new Set(['a.md']))).toBe(0)
      const links = Array.from(root.querySelectorAll('a'))
      expect(links.every((link) => !link.hasAttribute('data-file-path'))).toBe(true)
      expect(links[0]!.getAttribute('href')).toBe('https://example.com/a.md')
      expect(links[1]!.getAttribute('href')).toBe('#anchor')
      expect(links[2]!.getAttribute('href')).toBe('/api/v2/x')
    } finally {
      cleanup(root)
    }
  })
})

describe('collectFilePathCandidates', () => {
  it('собирает пути текста, inline-кода и относительных ссылок; внешние пропускает', () => {
    const root = makeRoot(
      '<p>src/a.ts <code>src/b.ts</code> <a href="docs/c.md">c</a> <a href="https://x/y.ts">ext</a> <a href="docs/c.md#top">c2</a></p>' +
        '<pre><code>src/pre.ts</code></pre>',
    )
    try {
      const paths = collectFilePathCandidates(root)
      expect(paths.sort()).toEqual(['docs/c.md', 'src/a.ts', 'src/b.ts'])
    } finally {
      cleanup(root)
    }
  })
})
