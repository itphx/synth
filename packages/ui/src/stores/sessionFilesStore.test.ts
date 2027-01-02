/**
 * sessionFilesStore — live-хвост «файлов сессии» (`fs.changed`, scope:'file').
 *
 * Закреплено:
 * - маппинг операций: `write` → `changed`, `delete` → `deleted`,
 *   `move`: `from` → `deleted` + `to` → `changed`, `mkdir` — пропуск;
 * - игнор событий вне контракта: `scope:'all'`, без `session_id`, без `paths`;
 * - объединение операций в каноническом порядке без дублей, счётчик событий;
 * - слияние с серверным снимком: новый путь из live, объединение `ops`,
 *   `lastAt` = max, серверный `count` не растёт, сортировка как у сервера.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import type { SessionFileEntry } from '@itphx/synth-shared/types'
import {
  mergeSessionFileOps,
  mergeSessionFiles,
  useSessionFilesStore,
} from './sessionFilesStore'

const live = (sessionId: string) => useSessionFilesStore.getState().liveBySession[sessionId]

beforeEach(() => {
  useSessionFilesStore.setState({ liveBySession: {} })
})

describe('sessionFilesStore.applyFsChanged — маппинг операций', () => {
  it("scope:'file' + write → changed", () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'file',
      paths: ['src/a.ts'],
      op: 'write',
    })
    expect(live('s1')?.['src/a.ts']?.ops).toEqual(['changed'])
    expect(live('s1')?.['src/a.ts']?.count).toBe(1)
  })

  it('delete → deleted', () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'file',
      paths: ['src/b.ts'],
      op: 'delete',
    })
    expect(live('s1')?.['src/b.ts']?.ops).toEqual(['deleted'])
  })

  it('move: from → deleted, to → changed', () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'file',
      paths: ['old/a.ts', 'new/a.ts'],
      op: 'move',
      from: 'old/a.ts',
      to: 'new/a.ts',
    })
    expect(live('s1')?.['old/a.ts']?.ops).toEqual(['deleted'])
    expect(live('s1')?.['new/a.ts']?.ops).toEqual(['changed'])
  })

  it('move без to: только from → deleted', () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'file',
      paths: ['old/a.ts'],
      op: 'move',
      from: 'old/a.ts',
    })
    expect(Object.keys(live('s1') ?? {})).toEqual(['old/a.ts'])
    expect(live('s1')?.['old/a.ts']?.ops).toEqual(['deleted'])
  })

  it('mkdir пропускается (каталог — не файл)', () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'file',
      paths: ['src/newdir'],
      op: 'mkdir',
    })
    expect(live('s1')).toBeUndefined()
  })
})

describe('sessionFilesStore.applyFsChanged — события вне контракта', () => {
  it("scope:'all' игнорируется", () => {
    useSessionFilesStore.getState().applyFsChanged({
      session_id: 's1',
      scope: 'all',
      paths: ['src/a.ts'],
      op: 'write',
    })
    expect(live('s1')).toBeUndefined()
  })

  it('без session_id игнорируется (в т.ч. HTTP-мутация в проектный канал)', () => {
    useSessionFilesStore.getState().applyFsChanged({
      scope: 'file',
      paths: ['src/a.ts'],
      op: 'write',
    })
    expect(useSessionFilesStore.getState().liveBySession).toEqual({})
  })

  it('пустые paths и неизвестный op игнорируются', () => {
    const apply = useSessionFilesStore.getState().applyFsChanged
    apply({ session_id: 's1', scope: 'file', paths: [], op: 'write' })
    apply({ session_id: 's1', scope: 'file', paths: ['a.ts'], op: 'bogus' })
    apply({ session_id: 's1', scope: 'file', paths: ['a.ts'] })
    expect(live('s1')).toBeUndefined()
  })
})

describe('sessionFilesStore.applyFsChanged — объединение операций', () => {
  it('ops объединяются в каноническом порядке без дублей, count растёт', () => {
    const apply = useSessionFilesStore.getState().applyFsChanged
    apply({ session_id: 's1', scope: 'file', paths: ['src/a.ts'], op: 'delete' })
    apply({ session_id: 's1', scope: 'file', paths: ['src/a.ts'], op: 'write' })
    apply({ session_id: 's1', scope: 'file', paths: ['src/a.ts'], op: 'write' })
    const entry = live('s1')?.['src/a.ts']
    expect(entry?.ops).toEqual(['changed', 'deleted'])
    expect(entry?.count).toBe(3)
    expect(typeof entry?.lastAt).toBe('string')
  })

  it('mergeSessionFileOps: порядок mentioned, read, created, changed, deleted', () => {
    expect(mergeSessionFileOps(['deleted'], ['mentioned', 'read'], ['deleted', 'changed'])).toEqual(
      ['mentioned', 'read', 'changed', 'deleted'],
    )
  })

  it('clearLive сбрасывает хвост только указанной сессии', () => {
    const apply = useSessionFilesStore.getState().applyFsChanged
    apply({ session_id: 's1', scope: 'file', paths: ['a.ts'], op: 'write' })
    apply({ session_id: 's2', scope: 'file', paths: ['b.ts'], op: 'write' })
    useSessionFilesStore.getState().clearLive('s1')
    expect(live('s1')).toBeUndefined()
    expect(live('s2')?.['b.ts']?.ops).toEqual(['changed'])
  })
})

describe('mergeSessionFiles — слияние серверного снимка с live', () => {
  const serverEntry = (over: Partial<SessionFileEntry>): SessionFileEntry => ({
    path: 'src/a.ts',
    ops: ['read'],
    count: 4,
    lastAt: '2026-01-01T10:00:00.000Z',
    actor: 'agent',
    ...over,
  })

  it('новый путь из live добавляется карточкой; count и actor (неизвестен — null)', () => {
    const merged = mergeSessionFiles([serverEntry({})], {
      'new/b.ts': { ops: ['changed'], lastAt: '2026-01-01T12:00:00.000Z', count: 2 },
    })
    expect(merged.map((e) => e.path)).toEqual(['new/b.ts', 'src/a.ts'])
    expect(merged[0]).toMatchObject({
      path: 'new/b.ts',
      ops: ['changed'],
      count: 2,
      lastAt: '2026-01-01T12:00:00.000Z',
      actor: null,
    })
  })

  it('известный путь: ops объединяются, lastAt = max, count остаётся серверным', () => {
    const merged = mergeSessionFiles(
      [serverEntry({ ops: ['mentioned', 'read'], count: 4, lastAt: '2026-01-01T10:00:00.000Z' })],
      { 'src/a.ts': { ops: ['changed'], lastAt: '2026-01-01T12:00:00.000Z', count: 3 } },
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.ops).toEqual(['mentioned', 'read', 'changed'])
    // live-события не дублируют счётчик туловых операций
    expect(merged[0]?.count).toBe(4)
    expect(merged[0]?.lastAt).toBe('2026-01-01T12:00:00.000Z')
    expect(merged[0]?.actor).toBe('agent')
  })

  it('lastAt = max: более свежий серверный остаётся при более старом live', () => {
    const merged = mergeSessionFiles(
      [serverEntry({ lastAt: '2026-01-02T10:00:00.000Z' })],
      { 'src/a.ts': { ops: ['changed'], lastAt: '2026-01-01T12:00:00.000Z', count: 1 } },
    )
    expect(merged[0]?.lastAt).toBe('2026-01-02T10:00:00.000Z')
  })

  it('сортировка: lastAt desc (null в конце), затем path asc', () => {
    const merged = mergeSessionFiles(
      [
        serverEntry({ path: 'b.ts', lastAt: null }),
        serverEntry({ path: 'a.ts', lastAt: null }),
        serverEntry({ path: 'old.ts', lastAt: '2026-01-01T09:00:00.000Z' }),
      ],
      { 'z.ts': { ops: ['changed'], lastAt: '2026-01-01T09:00:00.000Z', count: 1 } },
    )
    // Равное время (`old.ts`/`z.ts`) — по пути asc; неизвестное время (null) — в конце.
    expect(merged.map((e) => e.path)).toEqual(['old.ts', 'z.ts', 'a.ts', 'b.ts'])
  })
})
