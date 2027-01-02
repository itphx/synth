// Пакетная проверка существования путей в workspace (`GET /api/v2/fs/stat`).
//
// Клиент повторяет транспорт `lib/api/files.ts` (`BASE_URL` + `fetchJSON`):
// сервер принимает повторяемый `path` (не больше 200 за запрос), поэтому
// длинный список режется на чанки по `FS_STAT_CHUNK_SIZE` и результаты
// склеиваются.

import type { FsStatEntry, FsStatResponse } from '@itphx/synth-shared/types'
import { BASE_URL, fetchJSON } from './base'

/** Максимум путей в одном запросе `fs/stat` (предел сервера). */
export const FS_STAT_CHUNK_SIZE = 200

/**
 * Проверить существование файлов в workspace проекта.
 *
 * Возвращает записи `FsStatEntry` (пути в порядке ответа сервера); пустой
 * вход — пустой результат без запроса. Чанки режутся по `FS_STAT_CHUNK_SIZE`.
 */
export async function statFiles(
  projectId: string,
  paths: string[],
  sessionId?: string,
): Promise<FsStatEntry[]> {
  if (!projectId) return []
  const unique = [...new Set(paths.filter((path) => typeof path === 'string' && path.length > 0))]
  if (unique.length === 0) return []

  const entries: FsStatEntry[] = []
  for (let start = 0; start < unique.length; start += FS_STAT_CHUNK_SIZE) {
    const chunk = unique.slice(start, start + FS_STAT_CHUNK_SIZE)
    const params = new URLSearchParams({ project_id: projectId })
    // `session_id` — пути проверяются в рабочем каталоге сессии (worktree).
    if (sessionId) params.set('session_id', sessionId)
    for (const path of chunk) params.append('path', path)
    const response = await fetchJSON<FsStatResponse>(`${BASE_URL}/fs/stat?${params.toString()}`)
    if (Array.isArray(response?.entries)) entries.push(...response.entries)
  }
  return entries
}
