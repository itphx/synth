/**
 * Идентификаторы и открытие файловых вкладок.
 *
 * Id — единый ключ вкладки: дерево файлов, Git-вкладка, ссылки из markdown и
 * просмотрщик должны открывать **одну и ту же** вкладку (иначе на один файл
 * появляется несколько панелей с расходящимся состоянием).
 */
import type { FileKind } from '@itphx/synth-shared/types'
import type { CenterTab } from '@/stores/useUIStore'

/**
 * Режим файловой вкладки (`CenterTab.data.viewMode`).
 *
 * `preview` — рендер markdown/HTML, `source` — текст с номерами строк и
 * подсветкой, `diff` — изменения файла в рабочем дереве. Режим — данные
 * вкладки, а не локальное состояние: «открыть в diff» из дерева/панели Git
 * переключает уже открытую вкладку через `updateTabData`.
 */
export type FileViewMode = 'preview' | 'source' | 'diff'

/** Все режимы (для валидации данных, пришедших из сохранённого состояния). */
export const FILE_VIEW_MODES: readonly FileViewMode[] = ['preview', 'source', 'diff']

/**
 * Id вкладки просмотра файла.
 *
 * Проектная вкладка — `file-<project>/<path>`; session-scoped (путь от
 * рабочего каталога сессии/worktree) — `file-s:<sessionId>/<path>`, чтобы
 * проектная и worktree-версия одного пути не схлопывались в одну вкладку.
 */
export function fileViewerTabId(projectId: string, filePath: string, sessionId?: string): string {
  return sessionId ? `file-s:${sessionId}/${filePath}` : `file-${projectId}/${filePath}`
}

/** Id вкладки редактора файла (`edit-<project>/<path>` / `edit-s:<sessionId>/<path>`). */
export function fileEditorTabId(projectId: string, filePath: string, sessionId?: string): string {
  return sessionId ? `edit-s:${sessionId}/${filePath}` : `edit-${projectId}/${filePath}`
}

/** Имя файла из пути — заголовок вкладки. */
export function fileNameOf(filePath: string): string {
  return filePath.split('/').pop() ?? filePath
}

/**
 * Режим по умолчанию по семейству файла: разметка — превью, всё остальное
 * (текст, код, неизвестное) — исходник.
 */
export function defaultFileViewMode(kind: FileKind): FileViewMode {
  return kind === 'markdown' || kind === 'html' ? 'preview' : 'source'
}

/** Нормализация режима из данных вкладки (сохранённое/чужое значение — `null`). */
export function parseFileViewMode(value: unknown): FileViewMode | null {
  return typeof value === 'string' && (FILE_VIEW_MODES as readonly string[]).includes(value)
    ? (value as FileViewMode)
    : null
}

/** Опции открытия вкладки: `insertAfterActive` — вставить новую сразу справа от активной. */
export interface OpenTabOptions {
  insertAfterActive?: boolean
}

export type OpenTab = (tab: CenterTab, options?: OpenTabOptions) => void

export interface FileTabTarget {
  projectId: string
  /** Путь файла относительно корня рабочего каталога (для сессии — его worktree). */
  filePath: string
  /**
   * Сессия: путь резолвится от её рабочего каталога (`session_id` в API), а id
   * вкладки отличается от проектной вкладки того же пути.
   */
  sessionId?: string
  viewMode?: FileViewMode
  /** Открыть временной (preview) вкладкой — одиночный клик в дереве. */
  preview?: boolean
}

/** Вкладка просмотра файла (без открытия) — тот же id/`data`, что у `openFileTab`. */
export function fileViewerTab(target: FileTabTarget): CenterTab {
  const { projectId, filePath, sessionId, viewMode, preview } = target
  return {
    id: fileViewerTabId(projectId, filePath, sessionId),
    type: 'file-viewer',
    title: fileNameOf(filePath),
    data: {
      projectId,
      filePath,
      ...(sessionId ? { sessionId } : {}),
      ...(viewMode ? { viewMode } : {}),
    },
    ...(preview === true ? { preview: true } : {}),
  }
}

/** Открыть (или активировать) вкладку просмотра файла. */
export function openFileTab(openTab: OpenTab, target: FileTabTarget): void {
  openTab(fileViewerTab(target))
}

/**
 * Открыть файл сразу в режиме «Изменения» — та же вкладка `file-viewer`
 * (не отдельная `git-diff`): переключение режима, а не новая панель.
 */
export function openFileDiffTab(openTab: OpenTab, target: Omit<FileTabTarget, 'viewMode'>): void {
  openFileTab(openTab, { ...target, viewMode: 'diff' })
}

/** Открыть (или активировать) вкладку редактора файла (всегда постоянная). */
export function openFileEditorTab(openTab: OpenTab, target: Omit<FileTabTarget, 'viewMode'>): void {
  const { projectId, filePath, sessionId } = target
  openTab({
    id: fileEditorTabId(projectId, filePath, sessionId),
    type: 'file-editor',
    title: fileNameOf(filePath),
    data: { projectId, filePath, ...(sessionId ? { sessionId } : {}) },
  })
}

/** Открыть файл временной (preview) вкладкой сразу справа от активной вкладки. */
export function openFilePreviewTab(
  open: OpenTab,
  target: { projectId: string; filePath: string; sessionId?: string },
): void {
  open(
    fileViewerTab({
      projectId: target.projectId,
      filePath: target.filePath,
      sessionId: target.sessionId,
      preview: true,
    }),
    { insertAfterActive: true },
  )
}
