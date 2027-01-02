import { describe, it, expect, vi } from 'vitest'
import {
  defaultFileViewMode,
  fileEditorTabId,
  fileViewerTab,
  fileViewerTabId,
  openFileDiffTab,
  openFileEditorTab,
  openFilePreviewTab,
  openFileTab,
  parseFileViewMode,
} from './fileTabs'

describe('lib/fileTabs — id и открытие файловых вкладок', () => {
  it('id вкладок: просмотр и редактор — разные префиксы, один путь', () => {
    expect(fileViewerTabId('p1', 'src/a.ts')).toBe('file-p1/src/a.ts')
    expect(fileEditorTabId('p1', 'src/a.ts')).toBe('edit-p1/src/a.ts')
  })

  it('режим по умолчанию: разметка — превью, текст/код/неизвестное — исходник', () => {
    expect(defaultFileViewMode('markdown')).toBe('preview')
    expect(defaultFileViewMode('html')).toBe('preview')
    expect(defaultFileViewMode('code')).toBe('source')
    expect(defaultFileViewMode('text')).toBe('source')
    expect(defaultFileViewMode('binary')).toBe('source')
  })

  it('parseFileViewMode отбрасывает неизвестные значения', () => {
    expect(parseFileViewMode('diff')).toBe('diff')
    expect(parseFileViewMode('preview')).toBe('preview')
    expect(parseFileViewMode('nope')).toBeNull()
    expect(parseFileViewMode(undefined)).toBeNull()
    expect(parseFileViewMode(42)).toBeNull()
  })

  it('openFileTab: один id на файл, заголовок — имя файла', () => {
    const openTab = vi.fn()
    openFileTab(openTab, { projectId: 'p1', filePath: 'docs/README.md' })

    expect(openTab).toHaveBeenCalledWith({
      id: 'file-p1/docs/README.md',
      type: 'file-viewer',
      title: 'README.md',
      data: { projectId: 'p1', filePath: 'docs/README.md' },
    })
  })

  it('openFileDiffTab: та же вкладка file-viewer с viewMode=diff', () => {
    const openTab = vi.fn()
    openFileDiffTab(openTab, { projectId: 'p1', filePath: 'src/a.ts' })

    expect(openTab).toHaveBeenCalledWith({
      id: 'file-p1/src/a.ts',
      type: 'file-viewer',
      title: 'a.ts',
      data: { projectId: 'p1', filePath: 'src/a.ts', viewMode: 'diff' },
    })
  })

  it('openFileEditorTab: вкладка редактора', () => {
    const openTab = vi.fn()
    openFileEditorTab(openTab, { projectId: 'p1', filePath: 'src/a.ts' })

    expect(openTab).toHaveBeenCalledWith({
      id: 'edit-p1/src/a.ts',
      type: 'file-editor',
      title: 'a.ts',
      data: { projectId: 'p1', filePath: 'src/a.ts' },
    })
  })
})

describe('lib/fileTabs — preview (одиночный/двойной клик)', () => {
  it('fileViewerTab: preview: true попадает во вкладку только при target.preview === true', () => {
    expect(fileViewerTab({ projectId: 'p1', filePath: 'a.ts', preview: true }).preview).toBe(true)
    expect('preview' in fileViewerTab({ projectId: 'p1', filePath: 'a.ts' })).toBe(false)
    expect('preview' in fileViewerTab({ projectId: 'p1', filePath: 'a.ts', preview: false })).toBe(false)
  })

  it('openFileTab: пробрасывает preview', () => {
    const openTab = vi.fn()
    openFileTab(openTab, { projectId: 'p1', filePath: 'src/a.ts', preview: true })
    expect(openTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-p1/src/a.ts', preview: true }),
    )
    openTab.mockClear()
    // Без флага (двойной клик) — вкладка постоянная.
    openFileTab(openTab, { projectId: 'p1', filePath: 'src/a.ts' })
    expect(openTab.mock.calls[0]![0]).not.toHaveProperty('preview')
  })

  it('openFileDiffTab: пробрасывает preview', () => {
    const openTab = vi.fn()
    openFileDiffTab(openTab, { projectId: 'p1', filePath: 'src/a.ts', preview: true })
    expect(openTab).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'file-p1/src/a.ts',
        preview: true,
        data: { projectId: 'p1', filePath: 'src/a.ts', viewMode: 'diff' },
      }),
    )
  })

  it('openFileEditorTab: всегда постоянная — preview игнорируется', () => {
    const openTab = vi.fn()
    openFileEditorTab(openTab, { projectId: 'p1', filePath: 'src/a.ts', preview: true })
    expect(openTab.mock.calls[0]![0]).not.toHaveProperty('preview')
  })

  it('openFilePreviewTab: preview-вкладка с insertAfterActive', () => {
    const openTab = vi.fn()
    openFilePreviewTab(openTab, { projectId: 'p1', filePath: 'docs/README.md' })
    expect(openTab).toHaveBeenCalledWith(
      {
        id: 'file-p1/docs/README.md',
        type: 'file-viewer',
        title: 'README.md',
        data: { projectId: 'p1', filePath: 'docs/README.md' },
        preview: true,
      },
      { insertAfterActive: true },
    )
  })
})

describe('lib/fileTabs — session-scoped вкладки (worktree)', () => {
  it('id различает проектный и session-scoped варианты одного пути', () => {
    expect(fileViewerTabId('p1', 'src/a.ts', 's1')).toBe('file-s:s1/src/a.ts')
    expect(fileEditorTabId('p1', 'src/a.ts', 's1')).toBe('edit-s:s1/src/a.ts')
    expect(fileViewerTabId('p1', 'src/a.ts', 's1')).not.toBe(fileViewerTabId('p1', 'src/a.ts'))
    expect(fileEditorTabId('p1', 'src/a.ts', 's1')).not.toBe(fileEditorTabId('p1', 'src/a.ts'))
  })

  it('openFileTab: sessionId в id и data', () => {
    const openTab = vi.fn()
    openFileTab(openTab, { projectId: 'p1', filePath: 'src/a.ts', sessionId: 's1' })

    expect(openTab).toHaveBeenCalledWith({
      id: 'file-s:s1/src/a.ts',
      type: 'file-viewer',
      title: 'a.ts',
      data: { projectId: 'p1', filePath: 'src/a.ts', sessionId: 's1' },
    })
  })

  it('openFilePreviewTab: sessionId кладётся в data и в id', () => {
    const openTab = vi.fn()
    openFilePreviewTab(openTab, { projectId: 'p1', filePath: 'docs/README.md', sessionId: 's1' })

    expect(openTab).toHaveBeenCalledWith(
      {
        id: 'file-s:s1/docs/README.md',
        type: 'file-viewer',
        title: 'README.md',
        data: { projectId: 'p1', filePath: 'docs/README.md', sessionId: 's1' },
        preview: true,
      },
      { insertAfterActive: true },
    )
  })

  it('openFileEditorTab: sessionId в id и data', () => {
    const openTab = vi.fn()
    openFileEditorTab(openTab, { projectId: 'p1', filePath: 'src/a.ts', sessionId: 's1' })

    expect(openTab).toHaveBeenCalledWith({
      id: 'edit-s:s1/src/a.ts',
      type: 'file-editor',
      title: 'a.ts',
      data: { projectId: 'p1', filePath: 'src/a.ts', sessionId: 's1' },
    })
  })

  it('без sessionId data его не содержит', () => {
    expect('sessionId' in fileViewerTab({ projectId: 'p1', filePath: 'a.ts' }).data).toBe(false)
    const openTab = vi.fn()
    openFileEditorTab(openTab, { projectId: 'p1', filePath: 'a.ts' })
    expect('sessionId' in (openTab.mock.calls[0]![0] as { data: object }).data).toBe(false)
  })
})
