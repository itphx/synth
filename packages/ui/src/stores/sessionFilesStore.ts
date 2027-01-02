// sessionFilesStore: live-хвост «файлов сессии» (раздел «Файлы» вкладки «Ссылки»).
//
// Источник истины — серверный агрегат `GET /api/v2/sessions/:id/files`
// (разбор истории: упоминания в репликах, чтения и мутации инструментами).
// Снимок не видит того, что произошло после последнего перечитывания, а
// перечитывание — агрегация по всей истории. Поэтому мутации ФС (`fs.changed`
// с `scope:'file'`) складываются сюда live-хвостом по сессиям, а раздел «Файлы»
// сливает хвост с серверным снимком (`mergeSessionFiles`).
//
// Шум чтения (`glob`/`grep_files`/`list_directory`) сюда не попадает: ядро
// публикует `fs.changed` только для мутирующих тулов, а `mkdir` — каталог, а не
// файл, поэтому пропускается.

import { create } from 'zustand'
import type { SessionFileEntry, SessionFileOp } from '@itphx/synth-shared/types'

/** Канонический порядок операций (контракт DTO `SessionFileEntry.ops`). */
export const SESSION_FILE_OP_ORDER: readonly SessionFileOp[] = [
  'mentioned',
  'read',
  'created',
  'changed',
  'deleted',
]

/** Live-запись по пути: операции, время последнего события и число событий. */
export interface SessionFileLiveEntry {
  ops: SessionFileOp[]
  /** ISO-время последнего live-события по пути. */
  lastAt: string
  /** Число live-событий по пути. */
  count: number
}

/** Поля payload события `fs.changed`, нужные live-хвосту (`applyFsChanged`). */
export interface FsChangedForFilesPayload {
  session_id?: unknown
  scope?: unknown
  paths?: unknown
  op?: unknown
  from?: unknown
  to?: unknown
}

/** Объединить операции в каноническом порядке, без дублей. */
export function mergeSessionFileOps(
  ...groups: ReadonlyArray<ReadonlyArray<SessionFileOp> | undefined>
): SessionFileOp[] {
  const seen = new Set<SessionFileOp>()
  for (const group of groups) {
    for (const op of group ?? []) seen.add(op)
  }
  return SESSION_FILE_OP_ORDER.filter((op) => seen.has(op))
}

/** Непустая строка либо `null`. */
function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Разобрать `fs.changed` в операции по путям.
 *
 * Правила маппинга:
 * - `write` → `changed`, `delete` → `deleted` (по всем `paths`);
 * - `move` → `from` — `deleted`, `to` (если есть) — `changed`;
 * - `mkdir` и неизвестные/отсутствующие операции — не файловые, пропускаем.
 *
 * Пустая карта — событие не относится к файлам сессии.
 */
export function mapFsChangedToFileOps(
  payload: FsChangedForFilesPayload,
  paths: readonly string[],
): Map<string, SessionFileOp[]> {
  const result = new Map<string, SessionFileOp[]>()
  const add = (path: string | null, fileOp: SessionFileOp): void => {
    if (!path) return
    const list = result.get(path)
    if (list) list.push(fileOp)
    else result.set(path, [fileOp])
  }
  const op = payload.op
  if (op === 'write') {
    for (const path of paths) add(path, 'changed')
  } else if (op === 'delete') {
    for (const path of paths) add(path, 'deleted')
  } else if (op === 'move') {
    add(nonEmpty(payload.from), 'deleted')
    add(nonEmpty(payload.to), 'changed')
  }
  return result
}

/**
 * Сравнение записей как у сервера: `lastAt` desc (неизвестное время — в конец),
 * затем `path` asc.
 */
export function compareSessionFiles(a: SessionFileEntry, b: SessionFileEntry): number {
  const aMs = a.lastAt ? Date.parse(a.lastAt) : Number.NaN
  const bMs = b.lastAt ? Date.parse(b.lastAt) : Number.NaN
  const aOk = !Number.isNaN(aMs)
  const bOk = !Number.isNaN(bMs)
  if (aOk && bOk && aMs !== bMs) return bMs - aMs
  if (aOk !== bOk) return aOk ? -1 : 1
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/**
 * Слить серверный снимок с live-хвостом сессии.
 *
 * - путь, которого нет на сервере, добавляется карточкой из live;
 * - у известного пути объединяются `ops`, берётся более поздний `lastAt`,
 *   а `count` остаётся **серверным**: live-события — уточнение хвоста, а не
 *   повторный счёт уже учтённых туловых операций;
 * - итог отсортирован как у сервера (`lastAt` desc → `path` asc).
 */
export function mergeSessionFiles(
  server: readonly SessionFileEntry[],
  live: Readonly<Record<string, SessionFileLiveEntry>> | undefined,
): SessionFileEntry[] {
  const byPath = new Map<string, SessionFileEntry>()
  for (const entry of server) byPath.set(entry.path, entry)
  for (const [path, liveEntry] of Object.entries(live ?? {})) {
    const known = byPath.get(path)
    if (!known) {
      byPath.set(path, {
        path,
        ops: mergeSessionFileOps(liveEntry.ops),
        count: liveEntry.count,
        lastAt: liveEntry.lastAt,
        // Кто был последним, live-событие не несёт — узнаем из снимка сервера.
        actor: null,
      })
      continue
    }
    const knownMs = known.lastAt ? Date.parse(known.lastAt) : Number.NaN
    const liveMs = Date.parse(liveEntry.lastAt)
    const liveLater = Number.isNaN(knownMs) || (!Number.isNaN(liveMs) && liveMs > knownMs)
    byPath.set(path, {
      ...known,
      ops: mergeSessionFileOps(known.ops, liveEntry.ops),
      lastAt: liveLater ? liveEntry.lastAt : known.lastAt,
    })
  }
  return [...byPath.values()].sort(compareSessionFiles)
}

interface SessionFilesState {
  /** Live-хвост по сессиям: `sessionId → path → запись`. */
  liveBySession: Record<string, Record<string, SessionFileLiveEntry>>
  /** Применить событие `fs.changed` (только `scope:'file'` и непустые пути). */
  applyFsChanged: (payload: FsChangedForFilesPayload) => void
  /** Сбросить live-хвост сессии (например, после полного перечитывания). */
  clearLive: (sessionId: string) => void
}

export const useSessionFilesStore = create<SessionFilesState>()((set) => ({
  liveBySession: {},

  applyFsChanged: (payload) => {
    if (!payload || typeof payload !== 'object') return
    const sessionId = nonEmpty(payload.session_id)
    if (!sessionId) return
    if (payload.scope !== 'file') return
    const paths = Array.isArray(payload.paths)
      ? payload.paths.map(nonEmpty).filter((path): path is string => path !== null)
      : []
    if (paths.length === 0) return
    const opsByPath = mapFsChangedToFileOps(payload, paths)
    if (opsByPath.size === 0) return
    const now = new Date().toISOString()
    set((s) => {
      const prev = s.liveBySession[sessionId] ?? {}
      const next: Record<string, SessionFileLiveEntry> = { ...prev }
      for (const [path, ops] of opsByPath) {
        const existing = next[path]
        next[path] = {
          ops: mergeSessionFileOps(existing?.ops, ops),
          lastAt: now,
          count: (existing?.count ?? 0) + 1,
        }
      }
      return { liveBySession: { ...s.liveBySession, [sessionId]: next } }
    })
  },

  clearLive: (sessionId) => {
    set((s) => {
      if (!(sessionId in s.liveBySession)) return s
      const next = { ...s.liveBySession }
      delete next[sessionId]
      return { liveBySession: next }
    })
  },
}))
