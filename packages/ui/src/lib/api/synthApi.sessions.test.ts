import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Домен `sessions` (`lib/api/sessions.ts`, ADR-095): сессии, ссылки/merge,
 * очередь промпта, sticky notes, оптимизация контекста. Проверяются пути,
 * методы, тела (snake_case-контракт + проброс camelCase-опций) и кодирование id.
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

describe('sessionsApi — список и карточка сессии', () => {
  it('getSessions(): без query, когда projectId не задан', async () => {
    // Контракт v2: список сессий — объект-страница `{sessions, total, ...}`.
    fetchMock.mockResolvedValue(jsonResponse({ sessions: [{ id: 's1' }], total: 1, offset: 0, limit: 100, next_offset: null }))
    const list = await synthApi.getSessions()
    expect(fetchMock).toHaveBeenCalledWith('/api/v2/sessions', expect.objectContaining({}))
    expect(list).toHaveLength(1)

    await synthApi.getSessions(null)
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v2/sessions', expect.objectContaining({}))
  })

  it('getSessions(projectId): добавляет project_id с кодированием', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ sessions: [], total: 0, offset: 0, limit: 100, next_offset: null }))
    await synthApi.getSessions('p/1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions?project_id=p%2F1',
      expect.objectContaining({}),
    )
  })

  it('getSessionsPage(): возвращает страницу с метаданными пагинации', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      sessions: [{ id: 's1' }],
      total: 42,
      offset: 10,
      limit: 25,
      next_offset: 35,
    }))

    const page = await synthApi.getSessionsPage({ limit: 25, offset: 10, project_id: 'p1' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions?project_id=p1&limit=25&offset=10',
      expect.objectContaining({}),
    )
    expect(page.total).toBe(42)
    expect(page.offset).toBe(10)
    expect(page.limit).toBe(25)
    expect(page.next_offset).toBe(35)
    expect(page.sessions).toHaveLength(1)
  })

  it('getSession: id кодируется (пробел → %20)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'a b' }))
    await synthApi.getSession('a b')
    expect(fetchMock).toHaveBeenCalledWith('/api/v2/sessions/a%20b', expect.objectContaining({}))
  })

  it('getSessionPrompt / getSessionStats: подпути /prompt и /stats', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))
    await synthApi.getSessionPrompt('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/prompt',
      expect.objectContaining({}),
    )

    await synthApi.getSessionStats('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/stats',
      expect.objectContaining({}),
    )
  })

  it('createSession / updateSession: POST и PATCH с телом', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's1' }))

    await synthApi.createSession({ name: 'N', project_id: 'p1' })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'N', project_id: 'p1' }) }),
    )

    await synthApi.updateSession('s1', { name: 'M', color: null })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'M', color: null }) }),
    )
  })

  it('updateSession: title — запрос перегенерации авто-названия', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's1', name: 'Новое название' }))

    await synthApi.updateSession('s1', { title: '' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ title: '' }) }),
    )
  })

  it('patchSessionMode: PATCH {mode} (ADR-025)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's1' }))
    await synthApi.patchSessionMode('s1', 'plan')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ mode: 'plan' }) }),
    )
  })

  it('deleteSession: DELETE /sessions/:id', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 204, json: async () => undefined } as unknown as Response)
    await expect(synthApi.deleteSession('s1')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/v2/sessions/s1', expect.objectContaining({ method: 'DELETE' }))
  })

  it('forkSession: POST /fork, тело по умолчанию "{}"', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's2' }))
    await synthApi.forkSession('s1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/fork',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    )

    await synthApi.forkSession('s1', { message_index: 3, title: 'T' })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/fork',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ message_index: 3, title: 'T' }) }),
    )
  })
})

describe('sessionsApi — ссылки и merge (snake_case + проброс опций)', () => {
  it('addSessionReference: source_session_id + camelCase-опции', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ reference: {} }))

    await synthApi.addSessionReference('s1', 'src-1', { label: 'L', messageRange: [1, 5] })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/references',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ source_session_id: 'src-1', label: 'L', messageRange: [1, 5] }),
      }),
    )
  })

  it('getSessionReferences / removeSessionReference: кодирование id', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ references: [] }))
    await synthApi.getSessionReferences('s 1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s%201/references',
      expect.objectContaining({}),
    )

    fetchMock.mockResolvedValue({ ok: true, status: 204, json: async () => undefined } as unknown as Response)
    await synthApi.removeSessionReference('s1', 'ref/2')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/references/ref%2F2',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('mergeMessages: source_session_id + source_range', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ messages: [] }))

    await synthApi.mergeMessages('s1', 'src', { sourceRange: [2, 4], position: 'after' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/messages/merge',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ source_session_id: 'src', source_range: [2, 4], sourceRange: [2, 4], position: 'after' }),
      }),
    )
  })
})

describe('sessionsApi — очередь промпта (прямой fetch)', () => {
  it('enqueueMessage: POST /prompt с телом content/stream/agent/messageId', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 202, json: async () => ({}) } as unknown as Response)

    await synthApi.enqueueMessage('s1', 'привет', { agentRole: 'assistant', streamId: 'sid-1' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/prompt',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет', stream: true, agent: 'assistant', messageId: 'sid-1' }),
      }),
    )
  })

  it('enqueueMessage: provider/model попадают в тело, пустые опции отброшены', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 202, json: async () => ({}) } as unknown as Response)

    await synthApi.enqueueMessage('s1', 'hi', { streamId: 'sid-2', provider: 'itphx', model: 'm1' })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)
    expect(body).toEqual({
      content: 'hi',
      stream: true,
      provider: 'itphx',
      model: 'm1',
      messageId: 'sid-2',
    })
    expect('agent' in body).toBe(false)
  })

  it('enqueueMessage: mode=steer уходит в тело, mode=queue не уходит (ADR-104)', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 202, json: async () => ({}) } as unknown as Response)

    await synthApi.enqueueMessage('s1', 'вмешательство', { streamId: 'sid-3', mode: 'steer' })
    let body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)
    expect(body.mode).toBe('steer')

    fetchMock.mockClear()
    await synthApi.enqueueMessage('s1', 'в очередь', { streamId: 'sid-4', mode: 'queue' })
    body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)
    expect('mode' in body).toBe(false)
  })

  it('enqueueMessage: вложения уходят в тело только непустым списком (ADR-115)', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 202, json: async () => ({}) } as unknown as Response)

    await synthApi.enqueueMessage('s1', 'файл', {
      streamId: 'sid-5',
      attachments: ['part-1', 'part-2'],
    })
    let body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)
    expect(body.attachments).toEqual(['part-1', 'part-2'])

    fetchMock.mockClear()
    await synthApi.enqueueMessage('s1', 'без файлов', { streamId: 'sid-6', attachments: [] })
    body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)
    expect('attachments' in body).toBe(false)
  })

  it('enqueueMessage: ошибка → Error из detail', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'сессия занята' }, 409))

    await expect(synthApi.enqueueMessage('s1', 'x')).rejects.toThrow('сессия занята')
  })

  it('stopGeneration / resumeSubagent: POST /abort и /resume-subagent', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as unknown as Response)
    await synthApi.stopGeneration('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/abort',
      expect.objectContaining({ method: 'POST' }),
    )

    fetchMock.mockResolvedValue(jsonResponse({ status: 'running' }))
    await synthApi.resumeSubagent('child-1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/child-1/resume-subagent',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('resumeSubagent без указаний: POST без тела (совместимость со старым сервером)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'running' }))

    await synthApi.resumeSubagent('child 1')

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/child%201/resume-subagent',
      expect.objectContaining({ method: 'POST' }),
    )
    // Тела нет — указаний не было. `Content-Type` ставит общий `fetchJSON`
    // (`lib/api/base.ts`) безусловно, поэтому проверяем именно тело.
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.body).toBeUndefined()
  })

  it('resumeSubagent с указаниями: тело — JSON (ADR-149)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'running' }))

    await synthApi.resumeSubagent('child-1', { prompt: 'продолжай', model: 'gpt-x', provider: 'openai' })

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/child-1/resume-subagent',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ prompt: 'продолжай', model: 'gpt-x', provider: 'openai' }),
      }),
    )
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
  })

  it('recoveryRetry: POST /recovery/retry и разбор статуса ответа', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'resumed', stream_id: 'st-1' }, 202))

    const result = await synthApi.recoveryRetry('s 1')

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s%201/recovery/retry',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(result.status).toBe('resumed')
    expect(result.stream_id).toBe('st-1')
  })

  it('recoveryRetry: «восстанавливать нечего» — 200 nothing_to_resume', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'nothing_to_resume' }))

    const result = await synthApi.recoveryRetry('s1')

    expect(result.status).toBe('nothing_to_resume')
  })

  it('recoveryRetry: занятая сессия → 409 LOCKED (Error с кодом)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { code: 'LOCKED', message: 'Сессия занята' } }, 409))

    await expect(synthApi.recoveryRetry('s1')).rejects.toThrow('Сессия занята')
  })
})

describe('sessionsApi — sticky notes и оптимизация контекста', () => {
  it('sticky notes: add/get/patch/delete с кодированием noteId', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ notes: [] }))

    await synthApi.addStickyNote('s1', 'текст')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/notes',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ content: 'текст' }) }),
    )

    await synthApi.updateStickyNote('s1', 'n/1', { disabled: true })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/notes/n%2F1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ disabled: true }) }),
    )

    await synthApi.deleteStickyNote('s1', 'n1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/notes/n1',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('getOptimization / updateOptimization: GET и PATCH /optimization', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ context_optimization: 'none' }))
    await synthApi.getOptimization('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/optimization',
      expect.objectContaining({}),
    )

    fetchMock.mockResolvedValue(jsonResponse({ id: 's1' }))
    await synthApi.updateOptimization('s1', { summarization_enabled: true })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/optimization',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ summarization_enabled: true }),
      }),
    )
  })

  it('summarizeSession / cancelSummarization: POST-подпути', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'started' }))
    await synthApi.summarizeSession('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/summarize',
      expect.objectContaining({ method: 'POST' }),
    )
    // Без `mode` тело не уходит — сервер берёт `summarization` по умолчанию.
    expect((fetchMock.mock.calls[0]![1] as RequestInit).body).toBeUndefined()

    await synthApi.summarizeSession('s1', 'compaction')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/summarize',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ mode: 'compaction' }) }),
    )

    await synthApi.summarizeSession('s1', 'summarization')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/summarize',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ mode: 'summarization' }) }),
    )

    await synthApi.cancelSummarization('s1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/sessions/s1/optimization/cancel-summarization',
      expect.objectContaining({ method: 'POST' }),
    )
  })
})

describe('sessionsApi — перевод идущего прогона в фон (ADR-111 §detach)', () => {
  it('backgroundSession: POST /background без тела, когда тип не задан', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ sessionId: 's1', detached: [] }))

    const response = await synthApi.backgroundSession('s1')

    const [, init] = fetchMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/background',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(init.body).toBeUndefined()
    expect(response).toEqual({ sessionId: 's1', detached: [] })
  })

  it('backgroundSession: id кодируется, `type` уходит в тело', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      sessionId: 's 1',
      detached: [{ id: 'child-1', kind: 'subagent', title: 'researcher' }],
    }))

    const response = await synthApi.backgroundSession('s 1', { type: 'subagent' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s%201/background',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ type: 'subagent' }) }),
    )
    expect(response.detached).toHaveLength(1)
    expect(response.detached[0]).toMatchObject({ id: 'child-1', kind: 'subagent' })
  })

  it('backgroundSession: ошибка API пробрасывается с текстом detail', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'detach unsupported', error: { code: 'DETACH_UNSUPPORTED' } }, 400))

    await expect(synthApi.backgroundSession('s1')).rejects.toThrow('detach unsupported')
  })
})
