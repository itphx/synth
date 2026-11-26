import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'
import { secretErrorCode, secretsScopeQuery } from './secrets'

/**
 * PROP-145: домен секретов (`lib/api/secrets.ts`).
 *
 * Ценно — **адрес скоупа** и write-only-контракт: `instance` не отправляет
 * `project_id` (сервер отвечает `SCOPE_MISMATCH`), `project` — обязан; значение
 * уходит только в теле создания и ротации. Ошибка здесь — «секрет не туда» или
 * лишний запрос с материалом.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const META = {
  id: 'sec_1',
  name: 'gitverse',
  scope: 'instance',
  projectId: null,
  kind: 'token',
  createdBy: 'u1',
  createdAt: '2026-11-25T10:00:00.000Z',
  updatedAt: '2026-11-25T10:00:00.000Z',
  mask: 'mask:0123456789abcdef',
  hasRefresh: false,
  state: 'active',
  initialized: true,
  revealable: true,
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('secretsApi — адрес скоупа', () => {
  it('instance: query без project_id, project: с project_id', () => {
    expect(secretsScopeQuery({ scope: 'instance', projectId: null })).toBe('scope=instance')
    expect(secretsScopeQuery({ scope: 'project', projectId: 'p1' })).toBe(
      'scope=project&project_id=p1',
    )
  })

  it('listSecrets — страница по скоупу с фильтрами', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ secrets: [META], total: 1, offset: 0, limit: 100, next_offset: null }),
    )
    const page = await synthApi.listSecrets({ scope: 'project', projectId: 'p1' }, { kind: 'token' })
    expect(page.total).toBe(1)
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets?scope=project&project_id=p1&kind=token',
      expect.objectContaining({}),
    )
  })

  it('getSecret/getSecretRefs — id кодируется, скоуп в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse(META))
    await synthApi.getSecret({ scope: 'instance', projectId: null }, 'sec/1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets/sec%2F1?scope=instance',
      expect.objectContaining({}),
    )

    fetchMock.mockResolvedValue(jsonResponse({ refs: [{ kind: 'mcp', name: 'srv', scopeId: null, origin: 'instance' }] }))
    const refs = await synthApi.getSecretRefs({ scope: 'project', projectId: 'p1' }, 'sec_1')
    expect(refs).toEqual([{ kind: 'mcp', name: 'srv', scopeId: null, origin: 'instance' }])
  })
})

describe('secretsApi — мутации (значение write-only)', () => {
  it('createSecret — scope и project_id в теле, значение только на входе', async () => {
    fetchMock.mockResolvedValue(jsonResponse(META, 201))
    const meta = await synthApi.createSecret({
      name: 'gitverse',
      scope: 'project',
      project_id: 'p1',
      kind: 'token',
      value: 'secret-value',
      kind_spec: { header: 'Authorization', prefix: 'Bearer ' },
      expires_at: '2027-01-01',
    })
    expect(meta.mask).toBe('mask:0123456789abcdef')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'gitverse',
          scope: 'project',
          project_id: 'p1',
          kind: 'token',
          value: 'secret-value',
          kind_spec: { header: 'Authorization', prefix: 'Bearer ' },
          expires_at: '2027-01-01',
        }),
      }),
    )
    // Ответ не содержит значения — только маску (PROP-145).
    expect(JSON.stringify(meta)).not.toContain('secret-value')
  })

  it('patchSecret — только метаданные (без значения), скоуп в query', async () => {
    fetchMock.mockResolvedValue(jsonResponse(META))
    await synthApi.patchSecret({ scope: 'instance', projectId: null }, 'sec_1', {
      name: 'renamed',
      expires_at: '2027-01-01',
    })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets/sec_1?scope=instance',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed', expires_at: '2027-01-01' }),
      }),
    )
  })

  it('rotateSecret — POST /rotate с { value }', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ...META, rotatedAt: '2026-11-26T10:00:00.000Z' }))
    const meta = await synthApi.rotateSecret({ scope: 'instance', projectId: null }, 'sec_1', 'new-value')
    expect(meta.rotatedAt).toBe('2026-11-26T10:00:00.000Z')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets/sec_1/rotate?scope=instance',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ value: 'new-value' }) }),
    )
  })

  it('deleteSecret — DELETE по скоупу, 204 без тела', async () => {
    fetchMock.mockResolvedValue(jsonResponse(undefined, 204))
    await expect(
      synthApi.deleteSecret({ scope: 'project', projectId: 'p1' }, 'sec_1'),
    ).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets/sec_1?scope=project&project_id=p1',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('getSecretsStatus / rotateMasterKey — сводка и {confirm:true}', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        counts: { instance: 2, projects: 3 },
        masterKeySource: 'file',
        doctor: { status: 'ok', detail: null },
        plaintextFindings: [],
      }),
    )
    const status = await synthApi.getSecretsStatus()
    expect(status.counts).toEqual({ instance: 2, projects: 3 })
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v2/secrets/status', expect.objectContaining({}))

    fetchMock.mockResolvedValue(jsonResponse({ rotated: 5, skipped: 1 }))
    const result = await synthApi.rotateMasterKey()
    expect(result).toEqual({ rotated: 5, skipped: 1 })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v2/secrets/rotate-master-key',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ confirm: true }) }),
    )
  })
})

describe('secretsApi — машинные коды отказа', () => {
  it('code ответа кладётся в Error (`SECRET_IN_USE`, `ROTATION_UNSUPPORTED`)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'SECRET_IN_USE', message: 'in use' } }, 409),
    )
    const inUse = await synthApi
      .deleteSecret({ scope: 'instance', projectId: null }, 'sec_1')
      .catch((err: unknown) => err)
    expect(secretErrorCode(inUse)).toBe('SECRET_IN_USE')

    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'ROTATION_UNSUPPORTED', message: 'no' } }, 409),
    )
    const unsupported = await synthApi.rotateMasterKey().catch((err: unknown) => err)
    expect(secretErrorCode(unsupported)).toBe('ROTATION_UNSUPPORTED')
    // Тексты отказа значения секрета не содержат.
    expect((unsupported as Error).message).not.toContain('secret-value')
  })

  it('CONFLICT (занятое имя) и PROJECT_REQUIRED видны по коду', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { code: 'CONFLICT', message: 'dup' } }, 409))
    const dup = await synthApi
      .createSecret({ name: 'a', scope: 'instance', kind: 'token', value: 'v' })
      .catch((err: unknown) => err)
    expect(secretErrorCode(dup)).toBe('CONFLICT')

    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'PROJECT_REQUIRED', message: 'need project' } }, 400),
    )
    const noProject = await synthApi
      .listSecrets({ scope: 'project', projectId: '' })
      .catch((err: unknown) => err)
    expect(secretErrorCode(noProject)).toBe('PROJECT_REQUIRED')
  })
})
