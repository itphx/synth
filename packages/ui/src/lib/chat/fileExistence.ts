/**
 * Кэш существования файлов workspace по проекту (для кликабельных путей в чате
 * и результатах файловых тулов).
 *
 * Инвалидация — без правки транспортного диспетчера: ревизия проекта берётся
 * из `useFilesStore` (`revisionByProject` растёт на полном refresh проекта,
 * `fileRevisions` — на точечных `fs.changed`). Ревизия не совпала с записанной
 * в кэше — кэш проекта сбрасывается, недостающие пути перепроверяются через
 * `statFiles`. Плюс явная инвалидация (`invalidateFileExistenceCache`) и
 * подписка для ре-рендера (`subscribeFileExistence` +
 * `useFileExistenceRevision`).
 */
import { useSyncExternalStore } from 'react'
import { FS_STAT_CHUNK_SIZE, statFiles } from '@/lib/api/fsProbe'
import { useFilesStore } from '@/stores/filesStore'

/** Размер батча путей, уходящего в один вызов `statFiles`. */
const STAT_BATCH_SIZE = FS_STAT_CHUNK_SIZE

interface ProjectExistenceCache {
  /** Ревизия проекта, для которой собраны записи. */
  revision: string
  /** Нормализованный путь → существует и является файлом (`isFile`). */
  entries: Map<string, boolean>
}

const caches = new Map<string, ProjectExistenceCache>()
const listeners = new Set<() => void>()
let revisionCounter = 0

interface RevisionSlice {
  revisionByProject: Record<string, number>
  fileRevisions: Record<string, number>
}

/**
 * Ревизия проекта: полный refresh (`revisionByProject`) + пер-файловые правки
 * (`fileRevisions`, ключи `${projectId}::${path}`).
 */
function projectRevisionOf(state: RevisionSlice, projectId: string): string {
  const base = state.revisionByProject[projectId] ?? 0
  const prefix = `${projectId}::`
  let touched = 0
  for (const [key, value] of Object.entries(state.fileRevisions)) {
    if (key.startsWith(prefix)) touched += value ?? 0
  }
  return `${base}:${touched}`
}

function currentRevision(projectId: string): string {
  return projectRevisionOf(useFilesStore.getState(), projectId)
}

/** Уведомить подписчиков: состав кэша изменился (или кэш сброшен). */
function emitChange(): void {
  revisionCounter += 1
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ошибка подписчика не должна ломать кэш и остальных подписчиков.
    }
  }
}

/** Кэш проекта; при смене ревизии проекта старый кэш сбрасывается. */
function cacheFor(projectId: string): ProjectExistenceCache {
  const revision = currentRevision(projectId)
  const cached = caches.get(projectId)
  if (cached && cached.revision === revision) return cached
  const next: ProjectExistenceCache = { revision, entries: new Map() }
  caches.set(projectId, next)
  return next
}

/** Подписка на изменения кэша существования (для ре-рендера). */
export function subscribeFileExistence(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Текущая ревизия кэша (монотонный счётчик, для `useSyncExternalStore`). */
export function getFileExistenceRevision(): number {
  return revisionCounter
}

/**
 * Убедиться, что существование путей известно, и вернуть множество
 * существующих **файлов** (не каталогов).
 *
 * Дубли отбрасываются, уже известные из кэша пути не запрашиваются; недостающие
 * уходят батчами по `STAT_BATCH_SIZE` через `statFiles`. Ошибка сети не
 * кэшируется (отсутствие ответа — не «файла нет»): такие пути просто не
 * попадают в множество в этом прогоне.
 */
export async function ensureFileExistence(projectId: string, paths: string[]): Promise<Set<string>> {
  if (!projectId) return new Set()
  const unique = [...new Set(paths.filter((path) => typeof path === 'string' && path.length > 0))]
  if (unique.length === 0) return new Set()

  let cache = cacheFor(projectId)
  const missing = unique.filter((path) => !cache.entries.has(path))
  let changed = false

  for (let start = 0; start < missing.length; start += STAT_BATCH_SIZE) {
    const batch = missing.slice(start, start + STAT_BATCH_SIZE)
    let entries: Awaited<ReturnType<typeof statFiles>>
    try {
      entries = await statFiles(projectId, batch)
    } catch {
      // Сеть/сервер недоступны: ошибку не кэшируем, идём дальше.
      continue
    }
    // Ревизия могла смениться, пока шёл запрос, — пишем в актуальный кэш.
    cache = cacheFor(projectId)
    for (const entry of entries) {
      if (!entry || typeof entry.path !== 'string' || !entry.path) continue
      const exists = entry.exists === true && entry.isFile === true
      if (cache.entries.get(entry.path) !== exists) changed = true
      cache.entries.set(entry.path, exists)
    }
  }

  if (changed) emitChange()

  const existing = new Set<string>()
  for (const path of unique) {
    if (cache.entries.get(path) === true) existing.add(path)
  }
  return existing
}

/** Явная инвалидация кэша: проекта или всего (без аргумента). */
export function invalidateFileExistenceCache(projectId?: string): void {
  if (projectId === undefined) caches.clear()
  else caches.delete(projectId)
  emitChange()
}

/**
 * Ревизия, от которой зависят эффекты разметки ссылок: меняется при правках
 * filesStore (fs.changed) и при изменении кэша существования.
 */
export function useFileExistenceRevision(projectId: string | null | undefined): string {
  const id = projectId ?? ''
  const storeRevision = useFilesStore((s) => (id ? projectRevisionOf(s, id) : ''))
  const cacheRevision = useSyncExternalStore(
    subscribeFileExistence,
    getFileExistenceRevision,
    getFileExistenceRevision,
  )
  return `${id}|${storeRevision}|${cacheRevision}`
}
