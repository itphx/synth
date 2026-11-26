import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * PROP-145 (закрытие долга): `GET /sessions/:id/secrets` отдаёт **адреса**, а не
 * значения — плейсхолдеры с источником (`vault`/`legacy`); реальные значения
 * приходят только по явному `?with_secrets=1`.
 *
 * Ценно: клиент не запрашивает значения «по умолчанию» (иначе смысл масок
 * теряется) и разбирает новую форму ответа целиком.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const PAYLOAD = {
  sessionId: 's1',
  placeholders: [
    { placeholder: '⟦SYNTH_SECRET_1⟧', source: 'legacy' },
    { placeholder: '⟦SYNTH_SECRET_2⟧', source: 'vault', secretId: 'vs_1', scope: 'instance', projectId: null },
  ],
  secrets: { '⟦SYNTH_SECRET_1⟧': '•••' },
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('securityApi.getSessionSecrets — форма и раскрытие (PROP-145)', () => {
  it('по умолчанию — без `with_secrets` (только плейсхолдеры и маски)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(PAYLOAD))

    const res = await synthApi.getSessionSecrets('s 1')

    expect(fetchMock).toHaveBeenCalledWith('/api/v2/sessions/s%201/secrets', expect.objectContaining({}))
    expect(res.placeholders).toEqual(PAYLOAD.placeholders)
    expect(res.secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': '•••' })
  })

  it('withSecrets: true — запрос с `?with_secrets=1` и значения в ответе', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ ...PAYLOAD, secrets: { '⟦SYNTH_SECRET_1⟧': 'sk-real' } }),
    )

    const res = await synthApi.getSessionSecrets('s1', { withSecrets: true })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/sessions/s1/secrets?with_secrets=1',
      expect.objectContaining({}),
    )
    expect(res.secrets['⟦SYNTH_SECRET_1⟧']).toBe('sk-real')
  })

  it('withSecrets: false — без параметра (маски)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(PAYLOAD))

    await synthApi.getSessionSecrets('s1', { withSecrets: false })

    expect(fetchMock).toHaveBeenCalledWith('/api/v2/sessions/s1/secrets', expect.objectContaining({}))
  })
})
