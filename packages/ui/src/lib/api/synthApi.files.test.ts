import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Домен `files` (`lib/api/files.ts`, ADR-095): FS API v2. Ценно — точное
 * формирование query-параметров, тела записи, FormData-загрузки и условного
 * `targetProjectId` переноса между проектами.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('filesApi — листинг и чтение', () => {
  it('listDirectory: обязательный project_id, опциональные path/includeHidden/maxDepth', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ entries: [] }))

    await synthApi.listDirectory('p1')
    expect(fetchMock).toHaveBeenCalledWith('/api/v2/fs?project_id=p1', expect.objectContaining({}))

    await synthApi.listDirectory('p1', 'src/sub', true, 3)
    const url = fetchMock.mock.calls[1]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('project_id')).toBe('p1')
    expect(params.get('path')).toBe('src/sub')
    expect(params.get('includeHidden')).toBe('true')
    expect(params.get('maxDepth')).toBe('3')
  })

  it('listDirectory: глубина режется до 3 (сервер режет так же)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ entries: [] }))

    await synthApi.listDirectory('p1', '', false, 10)

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('maxDepth')).toBe('3')
  })

  it('listDirectory: скрытые и maxDepth не передаются при false/0/undefined', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ entries: [] }))

    await synthApi.listDirectory('p1', '', false, 0)

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.has('path')).toBe(false)
    expect(params.has('includeHidden')).toBe(false)
    expect(params.has('maxDepth')).toBe(false)
  })

  it('searchFiles: GET /fs/search с project_id, q и опциональным limit', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ entries: [], truncated: false }))

    await synthApi.searchFiles('p1', 'ind')
    const url = fetchMock.mock.calls[0]![0] as string
    expect(url.startsWith('/api/v2/fs/search?')).toBe(true)
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('project_id')).toBe('p1')
    expect(params.get('q')).toBe('ind')
    expect(params.has('limit')).toBe(false)

    await synthApi.searchFiles('p1', '', 50)
    const withLimit = new URLSearchParams((fetchMock.mock.calls[1]![0] as string).split('?')[1])
    expect(withLimit.get('q')).toBe('')
    expect(withLimit.get('limit')).toBe('50')
  })

  it('readFile: GET /fs/read с project_id и path', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ content: 'x' }))

    await synthApi.readFile('p1', 'a/b.txt')

    const url = fetchMock.mock.calls[0]![0] as string
    expect(url.startsWith('/api/v2/fs/read?')).toBe(true)
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('project_id')).toBe('p1')
    expect(params.get('path')).toBe('a/b.txt')
  })

  it('writeFile: POST /fs/write с телом camelCase', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ content: 'x' }))

    await synthApi.writeFile('p1', 'a.txt', 'hello')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/fs/write',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ projectId: 'p1', path: 'a.txt', content: 'hello' }),
      }),
    )
  })

  it('uploadFile: FormData с project_id/path/file, credentials=include, без JSON-Content-Type', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ path: 'a/f.txt', name: 'f.txt' }))
    const file = new File(['data'], 'f.txt', { type: 'text/plain' })

    const result = await synthApi.uploadFile('p1', 'a', file)

    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('/api/v2/fs/upload')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.headers as Record<string, string> | undefined)?.['Content-Type']).toBeUndefined()
    const form = init.body as FormData
    expect(form.get('project_id')).toBe('p1')
    expect(form.get('path')).toBe('a')
    expect(form.get('file')).toBe(file)
    expect(result).toEqual({ path: 'a/f.txt', name: 'f.txt' })
  })

  it('uploadFile: ошибка → Error из detail/error.error', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { error: 'TOO_LARGE' } }, 413))

    await expect(synthApi.uploadFile('p1', '', new File(['x'], 'x'))).rejects.toThrow('TOO_LARGE')
  })
})

describe('filesApi — ссылки, создание, удаление, перенос', () => {
  it('downloadFile: собирает URL, не делает запрос', async () => {
    const url = synthApi.downloadFile('p1', 'a/b.txt')

    expect(fetchMock).not.toHaveBeenCalled()
    const params = new URLSearchParams(url.split('?')[1])
    expect(url.startsWith('/api/v2/fs/download?')).toBe(true)
    expect(params.get('project_id')).toBe('p1')
    expect(params.get('path')).toBe('a/b.txt')
  })

  it('createDirectory: POST /fs/mkdir с телом camelCase', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ created: true, path: 'a' }))

    await synthApi.createDirectory('p1', 'a')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/fs/mkdir',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ projectId: 'p1', path: 'a' }) }),
    )
  })

  it('deleteEntry: DELETE /fs?project_id=&path=', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ deleted: true, path: 'a' }))

    await synthApi.deleteEntry('p1', 'a')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/fs?project_id=p1&path=a',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('moveEntry: POST /fs/move без targetProjectId в теле при same-project переносе', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ moved: true }))

    await synthApi.moveEntry('p1', 'a.txt', 'dir/a.txt')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/fs/move',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ projectId: 'p1', sourcePath: 'a.txt', targetPath: 'dir/a.txt' }),
      }),
    )
  })

  it('moveEntry: межпроектный перенос добавляет targetProjectId', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ moved: true }))

    await synthApi.moveEntry('p1', 'a.txt', 'a.txt', 'p2')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/fs/move',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ projectId: 'p1', sourcePath: 'a.txt', targetPath: 'a.txt', targetProjectId: 'p2' }),
      }),
    )
  })
})

describe('filesApi — проверка предпросмотра (HEAD /fs/raw)', () => {
  /** Ответ без тела (HEAD) с произвольными заголовками. */
  function probeResponse(status: number, headers: Record<string, string> = {}): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      json: async () => {
        throw new Error('no body')
      },
    } as unknown as Response
  }

  it('probeRawFile: HEAD → method/credentials, размер из content-length', async () => {
    fetchMock.mockResolvedValue(probeResponse(200, { 'content-length': '42' }))

    const probe = await synthApi.probeRawFile('p1', 'a/b.png')

    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(url.startsWith('/api/v2/fs/raw?')).toBe(true)
    expect(new URLSearchParams(url.split('?')[1]).get('path')).toBe('a/b.png')
    expect(init.method).toBe('HEAD')
    expect(probe).toEqual({ ok: true, status: 200, size: 42 })
  })

  it('probeRawFile: 413 без тела — причина и размеры из заголовков', async () => {
    fetchMock.mockResolvedValue(
      probeResponse(413, {
        'x-synth-preview-reason': 'preview_size',
        'x-synth-preview-max-bytes': '104857600',
        'x-synth-preview-size': '157286400',
      }),
    )

    const probe = await synthApi.probeRawFile('p1', 'video.mp4')

    expect(probe).toMatchObject({
      ok: false,
      status: 413,
      reason: 'preview_size',
      limit: 104857600,
      size: 157286400,
    })
    // Тела нет — «HTTP 413» не подставляем, UI берёт i18n-ключ.
    expect(probe.message).toBeUndefined()
  })

  it('probeRawFile: 413 без тела и заголовков — всё равно preview_size', async () => {
    fetchMock.mockResolvedValue(probeResponse(413))

    const probe = await synthApi.probeRawFile('p1', 'video.mp4')

    expect(probe.status).toBe(413)
    expect(probe.reason).toBe('preview_size')
    expect(probe.size).toBe(0)
    expect(probe.limit).toBeUndefined()
  })

  it('probeRawFile: тело ошибки важнее заголовков', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 413,
      headers: new Headers({ 'x-synth-preview-reason': 'preview_size', 'x-synth-preview-size': '1' }),
      json: async () => ({
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'Файл превышает лимит предпросмотра',
          details: { maxPreviewBytes: 16, size: 100, reason: 'preview_size' },
        },
      }),
    } as unknown as Response)

    const probe = await synthApi.probeRawFile('p1', 'big.mp4')

    expect(probe).toMatchObject({ size: 100, limit: 16, reason: 'preview_size' })
    expect(probe.message).toBe('Файл превышает лимит предпросмотра')
  })
})

describe('filesApi — session_id (рабочий каталог сессии / worktree)', () => {
  it('readFile/listDirectory/searchFiles/probeRawFile/downloadFile/rawFileUrl — session_id в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ content: 'x', entries: [], truncated: false }))

    await synthApi.readFile('p1', 'a.txt', 's1')
    const readParams = new URLSearchParams((fetchMock.mock.calls[0]![0] as string).split('?')[1])
    expect(readParams.get('project_id')).toBe('p1')
    expect(readParams.get('path')).toBe('a.txt')
    expect(readParams.get('session_id')).toBe('s1')

    await synthApi.listDirectory('p1', '', false, 0, 's1')
    const listParams = new URLSearchParams((fetchMock.mock.calls[1]![0] as string).split('?')[1])
    expect(listParams.get('session_id')).toBe('s1')

    await synthApi.searchFiles('p1', 'ind', 50, 's1')
    const searchParams = new URLSearchParams((fetchMock.mock.calls[2]![0] as string).split('?')[1])
    expect(searchParams.get('session_id')).toBe('s1')
    expect(searchParams.get('q')).toBe('ind')

    expect(synthApi.downloadFile('p1', 'a.txt', 's1')).toContain('session_id=s1')
    expect(synthApi.rawFileUrl('p1', 'a.png', 's1')).toContain('session_id=s1')
    // Без sessionId параметра нет (прежнее поведение).
    expect(synthApi.rawFileUrl('p1', 'a.png')).not.toContain('session_id')
  })

  it('probeRawFile: HEAD с session_id', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '7' }),
      json: async () => ({}),
    } as unknown as Response)

    await synthApi.probeRawFile('p1', 'a/b.png', 's1')

    const url = fetchMock.mock.calls[0]![0] as string
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('path')).toBe('a/b.png')
    expect(params.get('session_id')).toBe('s1')
  })

  it('POST/DELETE-роуты: session_id тоже в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ content: 'x' }))

    await synthApi.writeFile('p1', 'a.txt', 'hello', 's1')
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/fs/write?session_id=s1')
    expect(fetchMock.mock.calls[0]![1]).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ projectId: 'p1', path: 'a.txt', content: 'hello' }),
      }),
    )

    await synthApi.createDirectory('p1', 'a', 's1')
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/v2/fs/mkdir?session_id=s1')

    await synthApi.moveEntry('p1', 'a.txt', 'b.txt', undefined, 's1')
    expect(fetchMock.mock.calls[2]![0]).toBe('/api/v2/fs/move?session_id=s1')

    await synthApi.deleteEntry('p1', 'a', 's1')
    const deleteUrl = fetchMock.mock.calls[3]![0] as string
    expect(deleteUrl.startsWith('/api/v2/fs?')).toBe(true)
    expect(new URLSearchParams(deleteUrl.split('?')[1]).get('session_id')).toBe('s1')

    const file = new File(['data'], 'f.txt', { type: 'text/plain' })
    fetchMock.mockResolvedValue(jsonResponse({ path: 'a/f.txt', name: 'f.txt' }))
    await synthApi.uploadFile('p1', 'a', file, 's1')
    expect(fetchMock.mock.calls[4]![0]).toBe('/api/v2/fs/upload?session_id=s1')
  })
})
