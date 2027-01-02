import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const i18nMock = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

// `MarkdownContent` берёт из модуля ещё `i18nText`/`useI18nStore` — мок должен
// отдавать и их, иначе реальный markdown-пайплайн упадёт на импорте.
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: i18nMock.t, locale: 'ru', locales: ['ru'], setLocale: () => {} }),
  i18nText: (key: string) => key,
  useI18nStore: (selector: (s: { dictionary: Record<string, unknown> }) => unknown) =>
    selector({ dictionary: {} }),
}))

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  readFile: vi.fn(),
  // `sessionId` — третий аргумент: для session-вкладки он идёт в query.
  downloadFile: vi.fn(
    (projectId: string, path: string, sessionId?: string) =>
      `/api/v2/fs/download?project_id=${projectId}&path=${path}${sessionId ? `&session_id=${sessionId}` : ''}`,
  ),
  rawFileUrl: vi.fn(
    (projectId: string, path: string, sessionId?: string) =>
      `/api/v2/fs/raw?project_id=${projectId}&path=${path}${sessionId ? `&session_id=${sessionId}` : ''}`,
  ),
  probeRawFile: vi.fn(),
}))

// Подсветка кода в просмотрщике — тот же `MarkdownContent`, что в чате; shiki
// здесь не нужен, но факт вызова `highlightCode` проверяем (подсветка жива).
const highlight = vi.hoisted(() => ({ highlightCode: vi.fn(async () => null) }))

vi.mock('@/lib/markdown/highlight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/markdown/highlight')>()
  return { ...actual, highlightCode: highlight.highlightCode }
})

/** CodeMirror в jsdom не гоняем: мок отдаёт текст и признак readOnly. */
vi.mock('@/components/chat/CodeEditor', () => ({
  CodeEditor: ({
    value,
    filePath,
    readOnly,
    testId,
  }: {
    value: string
    filePath: string
    readOnly?: boolean
    testId?: string
  }) =>
    React.createElement(
      'pre',
      {
        'data-testid': testId ?? 'code-editor',
        'data-file-path': filePath,
        'data-readonly': readOnly ? 'true' : 'false',
      },
      value,
    ),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

// Стор UI в просмотрщике: нужен настоящий subscribe — иначе переключатель
// ширины не перерисует обёртку (мок без подписки не даёт React узнать об
// изменении состояния). Значение ширины — здесь же, в моке.
const uiStoreMock = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = {
    updateTabData: (id: string, data: Record<string, unknown>) => {
      state.lastUpdate = { id, data }
      for (const listener of listeners) listener()
    },
    lastUpdate: null as null | { id: string; data: Record<string, unknown> },
    fileViewerWidth: 'column' as 'column' | 'full',
    setFileViewerWidth: (width: 'column' | 'full') => {
      state.fileViewerWidth = width
      for (const listener of listeners) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return state
})

// Клик по ссылке на файл открывает center-tab — тот же `openTab`, что у дерева.
vi.mock('@/stores/useUIStore', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useUIStore: (selector: (state: Record<string, unknown>) => unknown) =>
      useSyncExternalStore(
        uiStoreMock.subscribe,
        () => selector({ ...uiStoreMock, openTab: mocks.openTab }),
      ),
  }
})

import { FileViewerTab } from './FileViewerTab'
import { HTML_PREVIEW_CSP } from '@/lib/htmlPreview'
import type { CenterTab } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(node)
  })
  await act(async () => {})
  return container
}

function fileTab(
  filePath: string,
  viewMode?: 'preview' | 'source' | 'diff',
  sessionId?: string,
): CenterTab {
  return {
    id: sessionId ? `file-s:${sessionId}/${filePath}` : `tab-${filePath}`,
    type: 'file-viewer',
    title: filePath.split('/').pop() ?? filePath,
    data: {
      projectId: 'p1',
      filePath,
      ...(sessionId ? { sessionId } : {}),
      ...(viewMode ? { viewMode } : {}),
    },
  }
}

function tooLargeError(reason: 'size' | 'binary' | 'preview_size', details?: Record<string, unknown>) {
  return Object.assign(new Error('Файл превышает лимит'), {
    status: 413,
    code: 'FILE_TOO_LARGE',
    details: {
      maxReadBytes: 5 * 1024 * 1024,
      size: 12 * 1024 * 1024,
      reason,
      ...details,
    },
  })
}

describe('FileViewerTab — предпросмотр файла по семейству (fileKind)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readFile.mockResolvedValue({ path: 'x', content: '', size: 0, encoding: 'utf-8' })
    mocks.probeRawFile.mockResolvedValue({ ok: true, status: 200, size: 10 })
    // Ширина чтения — дефолт «колонка» (как в сторе).
    uiStoreMock.fileViewerWidth = 'column'
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const { root, container } = roots.pop()!
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('markdown → рендер через `.markdown-content`, «Исходник» даёт CodeMirror', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: '# Заголовок',
      size: 14,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('README.md')} />)

    expect(container.querySelector('.markdown-content')).not.toBeNull()
    expect(container.querySelector('h1')?.textContent).toBe('Заголовок')

    const sourceButton = container.querySelector<HTMLElement>('[data-testid="file-view-mode-source"]')
    expect(sourceButton).not.toBeNull()
    await act(async () => {
      sourceButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // Режим — данные вкладки: просмотрщик пишет `viewMode` через updateTabData.
    expect(uiStoreMock.lastUpdate).toEqual({
      id: 'tab-README.md',
      data: { viewMode: 'source' },
    })

    // С переданным `viewMode: 'source'` markdown показывается исходником.
    const asSource = await render(<FileViewerTab tab={fileTab('README.md', 'source')} />)
    expect(asSource.querySelector('.markdown-content')).toBeNull()
    const code = asSource.querySelector<HTMLElement>('[data-testid="file-code-viewer"]')
    expect(code).not.toBeNull()
    expect(code!.textContent).toContain('# Заголовок')
    expect(code!.getAttribute('data-readonly')).toBe('true')
  })

  it('markdown: ширина чтения — колонка по умолчанию, переключатель даёт полную ширину и обратно', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: '# Заголовок\n\nТекст.',
      size: 22,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('README.md')} />)

    // Обёртка markdown-превью — родитель `.markdown-content`.
    const wrapper = () =>
      container.querySelector('.markdown-content')!.parentElement as HTMLElement
    const button = (testId: string) =>
      container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!

    // Дефолт — колонка: контент ограничен по ширине и отцентрован.
    expect(wrapper().classList.contains('max-w-[108ch]')).toBe(true)
    expect(wrapper().classList.contains('mx-auto')).toBe(true)
    expect(wrapper().classList.contains('max-w-full')).toBe(false)

    const columnButton = button('file-width-column')
    const fullButton = button('file-width-full')
    expect(columnButton.getAttribute('aria-pressed')).toBe('true')
    expect(fullButton.getAttribute('aria-pressed')).toBe('false')

    await act(async () => {
      fullButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(wrapper().classList.contains('max-w-full')).toBe(true)
    expect(wrapper().classList.contains('max-w-[108ch]')).toBe(false)
    expect(wrapper().classList.contains('mx-auto')).toBe(false)
    expect(fullButton.getAttribute('aria-pressed')).toBe('true')
    expect(columnButton.getAttribute('aria-pressed')).toBe('false')
    // Состояние — в сторе (оно персистится между вкладками).
    expect(uiStoreMock.fileViewerWidth).toBe('full')

    await act(async () => {
      columnButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(wrapper().classList.contains('max-w-[108ch]')).toBe(true)
    expect(wrapper().classList.contains('mx-auto')).toBe(true)
    expect(uiStoreMock.fileViewerWidth).toBe('column')
  })

  it('markdown с таблицей и кодом → панель не расширяется, скролл внутри блоков', async () => {
    const content = [
      '| имя | значение | ещё колонка |',
      '| --- | --- | --- |',
      '| 1 | очень-длинное-значение-которое-тянется-дальше-ширины-экрана | 3 |',
      '',
      '```ts',
      'const a = 1',
      '```',
    ].join('\n')
    mocks.readFile.mockResolvedValue({
      path: 'docs/wide.md',
      content,
      size: content.length,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('docs/wide.md')} />)
    await act(async () => {})

    // Корень вкладки — flex-item в контейнере вкладок: без `min-w-0` широкий
    // markdown распирал панель, а `overflow-hidden` родителя обрезал правую часть.
    const root = container.querySelector<HTMLElement>('[data-testid="file-viewer-root"]')
    expect(root).not.toBeNull()
    expect(root!.classList.contains('min-w-0')).toBe(true)
    expect(root!.classList.contains('w-full')).toBe(true)

    // Обёртка рендера markdown тоже не должна сжиматься/расширяться сверх панели.
    const markdown = container.querySelector<HTMLElement>('.markdown-content')
    expect(markdown).not.toBeNull()
    const wrapper = markdown!.parentElement as HTMLElement
    expect(wrapper.classList.contains('min-w-0')).toBe(true)
    expect(wrapper.classList.contains('w-full')).toBe(true)
    // Ширина чтения по умолчанию — колонка: контент ограничен `108ch` и
    // отцентрован, панель при этом не расширяется (`w-full` + `min-w-0`).
    expect(wrapper.classList.contains('mx-auto')).toBe(true)
    expect(wrapper.classList.contains('max-w-[108ch]')).toBe(true)

    // Шапка «Просмотр / Исходник» переносится на узком экране, а не вылезает.
    const toolbar = root!.firstElementChild as HTMLElement | null
    expect(toolbar?.classList.contains('flex-wrap')).toBe(true)

    // Таблица и блок кода — со своей горизонтальной прокруткой (внутри себя).
    expect(container.querySelector('.md-table-wrap')).not.toBeNull()
    const code = container.querySelector<HTMLElement>('.md-code')
    expect(code).not.toBeNull()
    expect(code!.getAttribute('data-lang')).toBe('ts')
    expect(code!.querySelector('.md-code-pre')).not.toBeNull()

    // Подсветку делает тот же `MarkdownContent`, что и в чате.
    expect(highlight.highlightCode).toHaveBeenCalledWith('const a = 1', 'ts')
  })

  it('text: только «Исходник» и «Изменения», без «Просмотра»; контент — в CodeMirror', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'notes.txt',
      content: 'просто текст',
      size: 11,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('notes.txt')} />)

    expect(container.querySelector('[data-testid="file-view-mode-preview"]')).toBeNull()
    expect(container.querySelector('[data-testid="file-view-mode-source"]')).not.toBeNull()
    // Снимка статуса нет — «Изменения» не прячем (баг «кнопка после перезахода»).
    expect(container.querySelector('[data-testid="file-view-mode-diff"]')).not.toBeNull()

    const code = container.querySelector<HTMLElement>('[data-testid="file-code-viewer"]')
    expect(code).not.toBeNull()
    expect(code!.textContent).toContain('просто текст')
    expect(code!.getAttribute('data-readonly')).toBe('true')
    expect(code!.getAttribute('data-file-path')).toBe('notes.txt')
  })

  it('markdown: режимы «Просмотр», «Исходник» и «Изменения»', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: '# Заголовок',
      size: 14,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('README.md')} />)

    expect(container.querySelector('[data-testid="file-view-mode-preview"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="file-view-mode-source"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="file-view-mode-diff"]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="file-view-mode-preview"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true')
  })

  it('image → `<img>` с src из `/fs/raw`', async () => {
    const container = await render(<FileViewerTab tab={fileTab('pictures/cat.png')} />)

    const img = container.querySelector('img') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('/fs/raw')
    expect(img!.getAttribute('src')).toContain('path=pictures/cat.png')
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it('video → `<video preload="metadata">`', async () => {
    const container = await render(<FileViewerTab tab={fileTab('clips/demo.mp4')} />)

    const video = container.querySelector('video') as HTMLVideoElement | null
    expect(video).not.toBeNull()
    expect(video!.getAttribute('preload')).toBe('metadata')
    expect(video!.getAttribute('src')).toContain('/fs/raw')
  })

  it('pdf → `<iframe>` с src из `/fs/raw`', async () => {
    const container = await render(<FileViewerTab tab={fileTab('docs/report.pdf')} />)

    const frame = container.querySelector('iframe') as HTMLIFrameElement | null
    expect(frame).not.toBeNull()
    expect(frame!.getAttribute('src')).toContain('/fs/raw')
  })

  it('бинарный отказ 413 {reason:"binary"} → видна кнопка «Скачать» (регресс)', async () => {
    mocks.readFile.mockRejectedValue(tooLargeError('binary'))

    const container = await render(<FileViewerTab tab={fileTab('data/blob.bin')} />)

    expect(container.textContent).toContain('file.binaryNotReadable')
    const link = container.querySelector('a[download]') as HTMLAnchorElement | null
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toContain('/fs/download')
  })

  it('413 {reason:"preview_size"} для медиа → сообщение и «Скачать»', async () => {
    mocks.probeRawFile.mockResolvedValue({
      ok: false,
      status: 413,
      size: 150 * 1024 * 1024,
      limit: 100 * 1024 * 1024,
      reason: 'preview_size',
    })

    const container = await render(<FileViewerTab tab={fileTab('video/huge.mp4')} />)

    expect(container.textContent).toContain('file.previewTooLarge')
    expect(container.textContent).toContain('150.0 MiB')
    expect(container.textContent).toContain('100.0 MiB')
    expect(container.querySelector('video')).toBeNull()
    const link = container.querySelector('a[download]') as HTMLAnchorElement | null
    expect(link).not.toBeNull()
  })

  it('ошибка показа изображения → «не удалось показать» + «Скачать»', async () => {
    const container = await render(<FileViewerTab tab={fileTab('broken.png')} />)

    const img = container.querySelector('img') as HTMLImageElement
    await act(async () => {
      img.dispatchEvent(new Event('error'))
    })

    expect(container.querySelector('[data-testid="file-preview-failed"]')).not.toBeNull()
    expect(container.querySelector('a[download]')).not.toBeNull()
  })

  it('относительные картинки/ссылки в markdown резолвятся от каталога файла', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'docs/README.md',
      content: '![pic](pictures/cat.png)\n\n[файл](a.md)',
      size: 42,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('docs/README.md')} />)
    await act(async () => {})

    // Картинка идёт через `/fs/raw` (workspace), а не от origin приложения.
    const img = container.querySelector<HTMLImageElement>('.markdown-content img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('/fs/raw')
    expect(img!.getAttribute('src')).toContain('path=docs/pictures/cat.png')

    // Ссылка на файл — `data-file-path`, клик открывает вкладку.
    // В `data-file-path` — путь из markdown, вкладка открывается после резолва
    // от каталога документа (`docs` + `a.md` → `docs/a.md`).
    const link = container.querySelector<HTMLAnchorElement>('a[data-file-path]')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('data-file-path')).toBe('a.md')
    expect(link!.getAttribute('href')).toBe('#')

    await act(async () => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(mocks.openTab).toHaveBeenCalledWith({
      id: 'file-p1/docs/a.md',
      type: 'file-viewer',
      title: 'a.md',
      data: { filePath: 'docs/a.md', projectId: 'p1' },
    })
  })

  it('относительная картинка из корня workspace и внешняя ссылка не резолвятся в файл', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: '![a](img.png)\n\n[внешняя](https://example.com/a)',
      size: 42,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('README.md')} />)
    await act(async () => {})

    const img = container.querySelector<HTMLImageElement>('.markdown-content img')
    expect(img!.getAttribute('src')).toContain('path=img.png')

    const external = container.querySelector<HTMLAnchorElement>('.markdown-content a')
    expect(external!.hasAttribute('data-file-path')).toBe(false)
    await act(async () => {
      external!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('сырой HTML в README (`<picture>`/`<img>`) → картинки идут через `/fs/raw`', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: [
        '<p align="center">',
        '  <picture>',
        '    <source srcset="docs/resources/synth-logo-dark.svg" media="(prefers-color-scheme: dark)">',
        '    <img src="docs/resources/synth-logo-light.svg" alt="Synth" width="96">',
        '  </picture>',
        '</p>',
        '',
        '<p align="center">',
        '  <img src="docs/resources/screens/app-dark.png" alt="Synth" width="100%"/>',
        '</p>',
      ].join('\n'),
      size: 500,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('README.md')} />)
    await act(async () => {})

    const images = Array.from(container.querySelectorAll<HTMLImageElement>('.markdown-content img'))
    expect(images.length).toBe(2)
    for (const img of images) {
      expect(img.getAttribute('src')).toContain('/fs/raw')
    }
    expect(images[0]!.getAttribute('src')).toContain('path=docs/resources/synth-logo-light.svg')
    expect(images[0]!.getAttribute('width')).toBe('96')
    expect(images[1]!.getAttribute('src')).toContain('path=docs/resources/screens/app-dark.png')

    const source = container.querySelector<HTMLElement>('.markdown-content source')
    expect(source).not.toBeNull()
    expect(source!.getAttribute('srcset')).toContain('/fs/raw')
    expect(source!.getAttribute('media')).toBe('(prefers-color-scheme: dark)')
  })

  it('отказ проверки предпросмотра (404) → текст ошибки и «Скачать»', async () => {
    mocks.probeRawFile.mockResolvedValue({ ok: false, status: 404, size: 0, message: 'Файл не найден' })

    const container = await render(<FileViewerTab tab={fileTab('pictures/missing.png')} />)

    expect(container.textContent).toContain('Файл не найден')
    const link = container.querySelector('a[download]') as HTMLAnchorElement | null
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toContain('/fs/download')
  })

  // --- HTML: sandbox-iframe + meta-CSP (без нового API и серверного эндпоинта) ---

  async function rerender(node: React.ReactNode): Promise<void> {
    const last = roots[roots.length - 1]
    await act(async () => {
      last.root.render(node)
    })
    await act(async () => {})
  }

  /** HTML-файл читается текстом; содержимое зависит от пути (для смены файла). */
  function mockHtmlFiles(docs: Record<string, string>): void {
    mocks.readFile.mockImplementation(async (_projectId: string, path: string) => ({
      path,
      content: docs[path] ?? `<p>${path}</p>`,
      size: 10,
      encoding: 'utf-8',
    }))
  }

  it('html → sandbox-iframe с meta-CSP, никаких скриптов/same-origin', async () => {
    const html = '<!DOCTYPE html>\n<html><body><h1>Отчёт</h1><script>alert(1)</script></body></html>'
    mockHtmlFiles({ 'reports/audit.html': html })

    const container = await render(<FileViewerTab tab={fileTab('reports/audit.html')} />)
    await act(async () => {})

    const frame = container.querySelector<HTMLIFrameElement>('[data-testid="html-preview"]')
    expect(frame).not.toBeNull()

    // Граница изоляции — ровно этот набор разрешений.
    const sandbox = frame!.getAttribute('sandbox')
    expect(sandbox).toBe('allow-popups allow-popups-to-escape-sandbox')
    expect(sandbox).not.toContain('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')
    expect(sandbox).not.toContain('allow-forms')
    expect(sandbox).not.toContain('allow-top-navigation')

    // Документ приходит только через `srcDoc` — ни `src`, ни blob:/data:.
    expect(frame!.hasAttribute('src')).toBe(false)
    expect(frame!.getAttribute('referrerpolicy')).toBe('no-referrer')

    const srcDoc = frame!.getAttribute('srcdoc') ?? ''
    expect(srcDoc).toContain('http-equiv="Content-Security-Policy"')
    expect(srcDoc).toContain(HTML_PREVIEW_CSP)
    expect(srcDoc).toContain('<h1>Отчёт</h1>')
    expect(srcDoc.indexOf('Content-Security-Policy')).toBeLessThan(srcDoc.indexOf('<h1>'))

    // Подсказка и «Скачать» (для печати/офлайна) — в том же тулбаре.
    expect(container.textContent).toContain('file.htmlSandboxed')
    expect(container.textContent).toContain('file.viewMode.preview')
    expect(container.textContent).toContain('file.viewMode.source')
    const link = container.querySelector('a[download]') as HTMLAnchorElement | null
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toContain('/fs/download')
  })

  it('html «Исходник» → iframe убирается, показывается исходный текст', async () => {
    const html = '<!DOCTYPE html><html><body><p>raw</p></body></html>'
    mockHtmlFiles({ 'index.html': html })

    const container = await render(<FileViewerTab tab={fileTab('index.html', 'source')} />)
    await act(async () => {})

    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull()
    const code = container.querySelector<HTMLElement>('[data-testid="file-code-viewer"]')
    expect(code).not.toBeNull()
    expect(code!.textContent).toContain('<!DOCTYPE html>')
    expect(code!.textContent).toContain('<p>raw</p>')
  })

  it('html: режим — данные вкладки, новый файл открывается в «Просмотре»', async () => {
    mockHtmlFiles({ 'a.html': '<!DOCTYPE html><html><body>A</body></html>', 'b.html': '<p>B</p>' })

    const container = await render(<FileViewerTab tab={fileTab('a.html', 'source')} />)
    await act(async () => {})
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull()

    // Режим не «залипает» локально: у новой вкладки файла нет `viewMode` —
    // значит, режим по умолчанию (просмотр).
    await rerender(<FileViewerTab tab={fileTab('b.html')} />)

    const frame = container.querySelector<HTMLIFrameElement>('[data-testid="html-preview"]')
    expect(frame).not.toBeNull()
    expect(frame!.getAttribute('srcdoc')).toContain('<p>B</p>')
  })

  it('html: 413 FILE_TOO_LARGE → прежний блок причины и «Скачать»', async () => {
    mocks.readFile.mockRejectedValue(tooLargeError('size'))

    const container = await render(<FileViewerTab tab={fileTab('reports/huge.html')} />)

    expect(container.textContent).toContain('file.tooLarge')
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull()
    expect(container.querySelector('a[download]')).not.toBeNull()
  })
})

describe('FileViewerTab — session-scoped вкладка (worktree)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readFile.mockResolvedValue({
      path: 'README.md',
      content: '# Заголовок\n\n![pic](pictures/cat.png)',
      size: 42,
      encoding: 'utf-8',
    })
    mocks.probeRawFile.mockResolvedValue({ ok: true, status: 200, size: 10 })
    uiStoreMock.fileViewerWidth = 'column'
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const { root, container } = roots.pop()!
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('чтение, скачивание и ресурсы markdown идут с session_id', async () => {
    const container = await render(<FileViewerTab tab={fileTab('docs/README.md', undefined, 's1')} />)
    await act(async () => {})

    expect(mocks.readFile).toHaveBeenCalledWith('p1', 'docs/README.md', 's1')
    expect(mocks.downloadFile).toHaveBeenCalledWith('p1', 'docs/README.md', 's1')
    const download = container.querySelector<HTMLAnchorElement>('[data-testid="file-download"]')
    expect(download!.getAttribute('href')).toContain('session_id=s1')

    // Относительная картинка markdown — тоже от рабочего каталога сессии.
    const img = container.querySelector<HTMLImageElement>('.markdown-content img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('/fs/raw')
    expect(img!.getAttribute('src')).toContain('session_id=s1')
  })

  it('медиа: probeRawFile и rawFileUrl с session_id', async () => {
    const container = await render(<FileViewerTab tab={fileTab('pictures/cat.png', undefined, 's1')} />)
    await act(async () => {})

    expect(mocks.probeRawFile).toHaveBeenCalledWith('p1', 'pictures/cat.png', 's1')
    const img = container.querySelector('img') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('session_id=s1')
  })

  it('ссылка на файл в markdown и «Редактировать» открывают session-вкладки', async () => {
    mocks.readFile.mockResolvedValue({
      path: 'docs/README.md',
      content: '[файл](a.md)',
      size: 10,
      encoding: 'utf-8',
    })

    const container = await render(<FileViewerTab tab={fileTab('docs/README.md', undefined, 's1')} />)
    await act(async () => {})

    const link = container.querySelector<HTMLAnchorElement>('a[data-file-path]')
    expect(link).not.toBeNull()
    await act(async () => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(mocks.openTab).toHaveBeenCalledWith({
      id: 'file-s:s1/docs/a.md',
      type: 'file-viewer',
      title: 'a.md',
      data: { projectId: 'p1', filePath: 'docs/a.md', sessionId: 's1' },
    })

    mocks.openTab.mockClear()
    const edit = container.querySelector<HTMLElement>('[data-testid="file-edit"]')
    expect(edit).not.toBeNull()
    await act(async () => {
      edit!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(mocks.openTab).toHaveBeenCalledWith({
      id: 'edit-s:s1/docs/README.md',
      type: 'file-editor',
      title: 'README.md',
      data: { projectId: 'p1', filePath: 'docs/README.md', sessionId: 's1' },
    })
  })

  it('переключатель «Изменения» (git-diff) для session-вкладки скрыт', async () => {
    const container = await render(<FileViewerTab tab={fileTab('README.md', undefined, 's1')} />)
    await act(async () => {})

    expect(container.querySelector('[data-testid="file-view-mode-diff"]')).toBeNull()
    expect(container.querySelector('[data-testid="file-view-mode-source"]')).not.toBeNull()
  })

  it('без sessionId: session_id в URL нет (прежнее поведение)', async () => {
    const container = await render(<FileViewerTab tab={fileTab('pictures/cat.png')} />)
    await act(async () => {})

    const img = container.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toContain('/fs/raw')
    expect(img.getAttribute('src')).not.toContain('session_id')
  })
})
