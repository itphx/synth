import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// persist (zustand) в filesStore пишет в localStorage — в Node его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

vi.mock('@/lib/api/fsProbe', () => ({
  FS_STAT_CHUNK_SIZE: 200,
  statFiles: vi.fn(),
}))

import { statFiles } from '@/lib/api/fsProbe'
import { useFilesStore } from '@/stores/filesStore'
import {
  ensureFileExistence,
  invalidateFileExistenceCache,
  subscribeFileExistence,
} from './fileExistence'

const statMock = vi.mocked(statFiles)

/** Ответ `statFiles`: помеченные `existing` — файлы, остальные отсутствуют. */
function respond(existing: Set<string>) {
  statMock.mockImplementation(async (_projectId, paths) =>
    paths.map((path) => ({
      path,
      exists: existing.has(path),
      isFile: existing.has(path),
      kind: null,
    })),
  )
}

beforeEach(() => {
  statMock.mockReset()
  invalidateFileExistenceCache()
  useFilesStore.setState({
    revisionByProject: {},
    fileRevisions: {},
    deletedFiles: {},
    draftContents: {},
  })
})

afterEach(() => {
  invalidateFileExistenceCache()
})

describe('fileExistence — ensureFileExistence', () => {
  it('батчинг: пути режутся на чанки по 200 и результаты склеиваются', async () => {
    respond(new Set())
    const paths = Array.from({ length: 250 }, (_, i) => `src/f${i}.ts`)

    const existing = await ensureFileExistence('p1', paths)

    expect(statMock).toHaveBeenCalledTimes(2)
    expect(statMock.mock.calls[0]![0]).toBe('p1')
    expect(statMock.mock.calls[0]![1]).toHaveLength(200)
    expect(statMock.mock.calls[1]![1]).toHaveLength(50)
    expect(existing.size).toBe(0)
  })

  it('возвращает только существующие файлы (isFile), каталоги и отсутствующие — нет', async () => {
    statMock.mockImplementation(async (_projectId, paths) =>
      paths.map((path) => ({
        path,
        exists: true,
        isFile: path !== 'src/dir',
        kind: null,
      })),
    )

    const existing = await ensureFileExistence('p1', ['src/app.ts', 'src/dir', 'README.md'])

    expect([...existing].sort()).toEqual(['README.md', 'src/app.ts'])
  })

  it('дедупликация: повторяющиеся пути уходят одним запросом', async () => {
    respond(new Set(['src/app.ts']))

    const existing = await ensureFileExistence('p1', [
      'src/app.ts',
      'src/app.ts',
      'src/app.ts',
    ])

    expect(statMock).toHaveBeenCalledTimes(1)
    expect(statMock.mock.calls[0]![1]).toEqual(['src/app.ts'])
    expect(existing.has('src/app.ts')).toBe(true)
  })

  it('кэш: повторный вызов не ходит в сеть, новые пути дозапрашиваются', async () => {
    respond(new Set(['src/app.ts', 'src/b.ts']))

    await ensureFileExistence('p1', ['src/app.ts'])
    expect(statMock).toHaveBeenCalledTimes(1)

    const second = await ensureFileExistence('p1', ['src/app.ts'])
    expect(second.has('src/app.ts')).toBe(true)
    expect(statMock).toHaveBeenCalledTimes(1)

    const third = await ensureFileExistence('p1', ['src/app.ts', 'src/b.ts'])
    expect(third.has('src/b.ts')).toBe(true)
    expect(statMock).toHaveBeenCalledTimes(2)
    expect(statMock.mock.calls[1]![1]).toEqual(['src/b.ts'])
  })

  it('ошибка сети не кэшируется: следующий вызов пробует снова', async () => {
    statMock.mockRejectedValueOnce(new Error('network'))
    const failed = await ensureFileExistence('p1', ['src/app.ts'])
    expect(failed.size).toBe(0)

    respond(new Set(['src/app.ts']))
    const retried = await ensureFileExistence('p1', ['src/app.ts'])
    expect(retried.has('src/app.ts')).toBe(true)
    expect(statMock).toHaveBeenCalledTimes(2)
  })
})

describe('fileExistence — инвалидация', () => {
  it('явная инвалидация проекта сбрасывает его кэш', async () => {
    respond(new Set(['src/app.ts']))
    await ensureFileExistence('p1', ['src/app.ts'])
    expect(statMock).toHaveBeenCalledTimes(1)

    invalidateFileExistenceCache('p1')
    await ensureFileExistence('p1', ['src/app.ts'])
    expect(statMock).toHaveBeenCalledTimes(2)
  })

  it('ревизия проекта (revisionByProject) сбрасывает кэш', async () => {
    respond(new Set(['src/app.ts']))
    await ensureFileExistence('p1', ['src/app.ts'])
    expect(statMock).toHaveBeenCalledTimes(1)

    useFilesStore.setState({ revisionByProject: { p1: 1 } })
    respond(new Set())
    const after = await ensureFileExistence('p1', ['src/app.ts'])

    expect(statMock).toHaveBeenCalledTimes(2)
    expect(after.size).toBe(0)
  })

  it('пер-файловая ревизия (fileRevisions) тоже сбрасывает кэш', async () => {
    respond(new Set(['src/app.ts']))
    await ensureFileExistence('p1', ['src/app.ts'])

    useFilesStore.setState({ fileRevisions: { 'p1::src/app.ts': 1 } })
    await ensureFileExistence('p1', ['src/app.ts'])

    expect(statMock).toHaveBeenCalledTimes(2)
  })

  it('смена ревизии другого проекта кэш p1 не сбрасывает', async () => {
    respond(new Set(['src/app.ts']))
    await ensureFileExistence('p1', ['src/app.ts'])

    useFilesStore.setState({ revisionByProject: { p2: 5 } })
    await ensureFileExistence('p1', ['src/app.ts'])

    expect(statMock).toHaveBeenCalledTimes(1)
  })

  it('подписка уведомляется при записи новых данных и инвалидации', async () => {
    respond(new Set(['src/app.ts']))
    const listener = vi.fn()
    const unsubscribe = subscribeFileExistence(listener)
    try {
      await ensureFileExistence('sub-p', ['src/app.ts'])
      expect(listener).toHaveBeenCalledTimes(1)

      // Повторный вызов по кэшу — без изменений, уведомления нет.
      await ensureFileExistence('sub-p', ['src/app.ts'])
      expect(listener).toHaveBeenCalledTimes(1)

      invalidateFileExistenceCache('sub-p')
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })
})
