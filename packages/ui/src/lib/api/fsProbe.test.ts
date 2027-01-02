import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { FS_STAT_CHUNK_SIZE, statFiles } from './fsProbe'

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('lib/api/fsProbe — statFiles', () => {
  it('режет пути на чанки по 200, кодирует повторяющийся path и склеивает ответы', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const params = new URLSearchParams(url.split('?')[1] ?? '')
      const paths = params.getAll('path')
      return jsonResponse({
        entries: paths.map((path) => ({ path, exists: true, isFile: true, kind: null })),
      })
    })
    const paths = Array.from({ length: FS_STAT_CHUNK_SIZE + 5 }, (_, i) => `src/file ${i}.ts`)

    const entries = await statFiles('p1', paths)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstUrl = fetchMock.mock.calls[0]![0] as string
    expect(firstUrl).toContain('/api/v2/fs/stat?')
    expect(firstUrl).toContain('project_id=p1')
    // Пробел кодируется, повторяющийся ключ `path` идёт отдельными параметрами.
    expect(firstUrl).toContain('path=src%2Ffile+0.ts')
    const firstParams = new URLSearchParams(firstUrl.split('?')[1]!)
    expect(firstParams.getAll('path')).toHaveLength(FS_STAT_CHUNK_SIZE)
    expect(entries).toHaveLength(FS_STAT_CHUNK_SIZE + 5)
    expect(entries[entries.length - 1]!.path).toBe(`src/file ${FS_STAT_CHUNK_SIZE + 4}.ts`)
  })

  it('пустой список — без запроса', async () => {
    expect(await statFiles('p1', [])).toEqual([])
    expect(await statFiles('', ['src/a.ts'])).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('дубли путей отбрасываются до запроса', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ entries: [{ path: 'src/a.ts', exists: true, isFile: true, kind: null }] }),
    )

    const entries = await statFiles('p1', ['src/a.ts', 'src/a.ts'])

    const params = new URLSearchParams((fetchMock.mock.calls[0]![0] as string).split('?')[1]!)
    expect(params.getAll('path')).toEqual(['src/a.ts'])
    expect(entries).toHaveLength(1)
  })
})

describe('lib/api/fsProbe — statFiles с session_id', () => {
  it('session_id уходит query-параметром; без него — прежний URL', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ entries: [{ path: 'src/a.ts', exists: true, isFile: true, kind: null }] }),
    )

    await statFiles('p1', ['src/a.ts'], 's1')
    const withSession = new URLSearchParams(
      (fetchMock.mock.calls[0]![0] as string).split('?')[1]!,
    )
    expect(withSession.get('project_id')).toBe('p1')
    expect(withSession.get('session_id')).toBe('s1')
    expect(withSession.getAll('path')).toEqual(['src/a.ts'])

    await statFiles('p1', ['src/a.ts'])
    const params = new URLSearchParams((fetchMock.mock.calls[1]![0] as string).split('?')[1]!)
    expect(params.has('session_id')).toBe(false)
  })
})
