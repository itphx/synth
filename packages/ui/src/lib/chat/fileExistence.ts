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

/** Предел числа записей кэша (проектные + session-записи), вытеснение — по LRU. */
const MAX_CACHES = 32

interface ProjectExistenceCache {
  /** Проект записи — по нему идёт инвалидация проекта вместе с его сессиями. */
  projectId: string
  /** Ревизия проекта, для которой собраны записи. */
  revision: string
  /** Нормализованный путь → существует и является файлом (`isFile`). */
  entries: Map<string, boolean>
  /** Монотонный счётчик последнего обращения (для вытеснения LRU). */
  lastUsed: number
}

const caches = new Map<string, ProjectExistenceCache>()
const listeners = new Set<() => void>()
let revisionCounter = 0
let useTick = 0

/** Ключ кэша с префиксом пространства имён (`p:`/`s:`) — id проекта и сессии не смешиваются. */
function cacheKeyOf(projectId: string, sessionId?: string): string {
  return sessionId ? `s:${sessionId}` : `p:${projectId}`
}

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

/** Вытеснить самую давно неиспользованную запись, пока размер кэша не станет < MAX_CACHES. */
function evictOldest(): void {
  while (caches.size >= MAX_CACHES) {
    let oldestKey: string | null = null
    let oldestTick = Infinity
    for (const [key, entry] of caches) {
      if (entry.lastUsed < oldestTick) {
        oldestTick = entry.lastUsed
        oldestKey = key
      }
    }
    if (oldestKey === null) return
    caches.delete(oldestKey)
  }
}

/** Кэш проекта/сессии; при смене ревизии проекта старый кэш сбрасывается. */
function cacheFor(projectId: string, sessionId?: string): ProjectExistenceCache {
  const revision = currentRevision(projectId)
  const cacheKey = cacheKeyOf(projectId, sessionId)
  const cached = caches.get(cacheKey)
  if (cached && cached.revision === revision) {
    cached.lastUsed = ++useTick
    return cached
  }
  const next: ProjectExistenceCache = {
    projectId,
    revision,
    entries: new Map(),
    lastUsed: ++useTick,
  }
  // Новый ключ при полном кэше вытесняет самую старую запись (LRU).
  if (!cached) evictOldest()
  caches.set(cacheKey, next)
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
export async function ensureFileExistence(
  projectId: string,
  paths: string[],
  sessionId?: string,
): Promise<Set<string>> {
  if (!projectId) return new Set()
  const unique = [...new Set(paths.filter((path) => typeof path === 'string' && path.length > 0))]
  if (unique.length === 0) return new Set()

  // Проектная и worktree-версия одного пути — раздельные записи кэша (`p:`/`s:`).
  let cache = cacheFor(projectId, sessionId)
  const missing = unique.filter((path) => !cache.entries.has(path))
  let changed = false

  for (let start = 0; start < missing.length; start += STAT_BATCH_SIZE) {
    const batch = missing.slice(start, start + STAT_BATCH_SIZE)
    let entries: Awaited<ReturnType<typeof statFiles>>
    try {
      entries = await statFiles(projectId, batch, sessionId)
    } catch {
      // Сеть/сервер недоступны: ошибку не кэшируем, идём дальше.
      continue
    }
    // Ревизия могла смениться, пока шёл запрос, — пишем в актуальный кэш.
    cache = cacheFor(projectId, sessionId)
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

/**
 * Явная инвалидация кэша.
 *
 * - без аргументов — весь кэш;
 * - `projectId` — проектная запись проекта **и все его session-записи**;
 * - `(projectId, sessionId)` — только запись этой сессии (если `projectId`
 *   задан, проверяется принадлежность записи проекту).
 */
export function invalidateFileExistenceCache(projectId?: string, sessionId?: string): void {
  if (projectId === undefined && sessionId === undefined) {
    caches.clear()
  } else if (sessionId !== undefined) {
    const key = cacheKeyOf(projectId ?? '', sessionId)
    const entry = caches.get(key)
    if (!entry || projectId === undefined || entry.projectId === projectId) caches.delete(key)
  } else {
    for (const [key, entry] of [...caches]) {
      if (entry.projectId === projectId) caches.delete(key)
    }
  }
  emitChange()
}

/**
 * Ревизия, от которой зависят эффекты разметки ссылок: меняется при правках
 * filesStore (fs.changed) и при изменении кэша существования.
 */
export function useFileExistenceRevision(
  projectId: string | null | undefined,
  sessionId?: string,
): string {
  const id = projectId ?? ''
  const storeRevision = useFilesStore((s) => (id ? projectRevisionOf(s, id) : ''))
  const cacheRevision = useSyncExternalStore(
    subscribeFileExistence,
    getFileExistenceRevision,
    getFileExistenceRevision,
  )
  return `${id}|${sessionId ?? ''}|${storeRevision}|${cacheRevision}`
}
