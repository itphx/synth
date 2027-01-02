/**
 * Файловые инструменты: в их результате пути к файлам workspace кликабельны
 * (открываются во вкладке просмотра). Остальные тулы (shell, git, web, …)
 * ссылок на файлы не получают — их вывод произвольный текст.
 */
export const FILE_LINK_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'patch',
  'glob',
  'grep_files',
  'list_directory',
  'create_directory',
  'delete_file',
  'save_attachment',
  'attach_workspace_file',
])

/** Файловый ли тул (его результат можно размечать ссылками на файлы). */
export function isFileLinkTool(name: string | null | undefined): boolean {
  return typeof name === 'string' && FILE_LINK_TOOLS.has(name)
}
