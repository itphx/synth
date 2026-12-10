import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { providersApi } from './providers'

/**
 * Домен `providers` (`lib/api/providers.ts`, ADR-095): проверка провайдера и его
 * удаление.
 *
 * Ценно: `POST /providers/:name/test` отдаёт **осмысленный результат и на 502** —
 * причину отказа (`reason`), HTTP-статус и очищенное от секретов сообщение.
 * Через обычный `fetchJSON` тело ошибки терялось и все отказы выглядели как
 * «HTTP 502». Удаление отвечает `200` со сводкой каскада.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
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

describe('providersApi.testProvider — результат проверки', () => {
  it('200: успех разбирается как есть, http_status из тела', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 'ok',
        reason: 'ok',
        http_status: 200,
        provider: 'itphx',
        models: ['m1'],
        chat: 'ok',
      }),
    )

    const result = await providersApi.testProvider('itphx')

    expect(result.status).toBe('ok')
    expect(result.reason).toBe('ok')
    expect(result.chat).toBe('ok')
    expect(result.models).toEqual(['m1'])
  })

  it('502: тело отказа не теряется (reason/message/http_status)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          status: 'error',
          reason: 'auth_failed',
          http_status: 502,
          provider: 'itphx',
          message: 'Unauthorized',
          catalog_error: { kind: 'auth_failed', status: 401, message: 'Unauthorized' },
        },
        502,
      ),
    )

    const result = await providersApi.testProvider('itphx')

    expect(result.status).toBe('error')
    expect(result.reason).toBe('auth_failed')
    expect(result.http_status).toBe(502)
    expect(result.message).toBe('Unauthorized')
    expect(result.catalog_error).toEqual({ kind: 'auth_failed', status: 401, message: 'Unauthorized' })
  })

  it('{chat:false} уходит телом, без опции — тело не отправляется', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok', reason: 'ok', chat: 'skipped' }))

    await providersApi.testProvider('itphx', { chat: false })
    let [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ chat: false })

    await providersApi.testProvider('itphx')
    ;[, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(init.body).toBeUndefined()
  })

  it('тело не разобралось — остаётся HTTP-статус и provider_error', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      headers: { get: () => null },
      json: async () => {
        throw new Error('not json')
      },
    } as unknown as Response)

    const result = await providersApi.testProvider('itphx')

    expect(result.status).toBe('error')
    expect(result.reason).toBe('provider_error')
    expect(result.http_status).toBe(502)
    expect(result.message).toBe('HTTP 502')
  })

  it('имя провайдера кодируется в пути', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok', reason: 'ok' }))

    await providersApi.testProvider('my provider')

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/providers/my%20provider/test')
  })
})

describe('providersApi.getProviderStatus — статус локального раннера', () => {
  it('ollama: загруженные модели, счётчик и no-store', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        loaded: [{ model: 'qwen2.5:7b', size: 4_700_000_000, sizeVram: 4_200_000_000, expiresAt: '2026-12-05T10:00:00Z' }],
        running: 1,
      }),
    )

    const status = await providersApi.getProviderStatus('local')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/providers/local/status')
    // Ответ сервер не кеширует — и клиент тоже не должен.
    expect(init.cache).toBe('no-store')
    expect(status.loaded).toHaveLength(1)
    expect(status.loaded[0]).toEqual({
      model: 'qwen2.5:7b',
      size: 4_700_000_000,
      sizeVram: 4_200_000_000,
      expiresAt: '2026-12-05T10:00:00Z',
    })
    expect(status.running).toBe(1)
    expect(status.unknown).toBeUndefined()
    expect(status.unsupported).toBeUndefined()
  })

  it('unknown/unsupported — состояние, а не ошибка (200 разбирается как есть)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ loaded: [], running: 0, unknown: true }))
    const unknown = await providersApi.getProviderStatus('local')
    expect(unknown).toEqual({ loaded: [], running: 0, unknown: true })

    fetchMock.mockResolvedValueOnce(jsonResponse({ loaded: [], running: 0, unsupported: true }))
    const unsupported = await providersApi.getProviderStatus('cloud')
    expect(unsupported).toEqual({ loaded: [], running: 0, unsupported: true })
  })

  it('битое/пустое тело — пустой список, а не исключение', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null))
    const status = await providersApi.getProviderStatus('local')
    expect(status).toEqual({ loaded: [], running: 0 })
  })

  it('имя провайдера кодируется в пути', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ loaded: [], running: 0 }))
    await providersApi.getProviderStatus('my runner')
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/providers/my%20runner/status')
  })
})

describe('providersApi — расширенные поля и running_models в ответах', () => {
  it('GET /providers отдаёт keep_alive/concurrency/extra_body как типизированные поля', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        providers: [{
          name: 'local',
          type: 'ollama',
          icon: '',
          url: 'http://127.0.0.1:11434',
          model: 'qwen2.5:7b',
          enabled: true,
          keep_alive: '30m',
          concurrency: 4,
          extra_body: { top_k: 40, seed: 7 },
        }],
        default_provider: 'local',
      }),
    )

    const { providers } = await providersApi.getProviders()

    // DTO без переупаковки: значения доходят до формы как есть (ключи — snake_case).
    expect(providers[0]).toMatchObject({ keep_alive: '30m', concurrency: 4, extra_body: { top_k: 40, seed: 7 } })
  })

  it('POST /providers/:name/test пробрасывает running_models', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 'ok',
        reason: 'ok',
        http_status: 200,
        running_models: [{ model: 'qwen2.5:7b', size: 100, sizeVram: 90, expiresAt: '' }],
      }),
    )

    const result = await providersApi.testProvider('local')

    expect(result.running_models).toEqual([
      { model: 'qwen2.5:7b', size: 100, sizeVram: 90, expiresAt: '' },
    ])
  })
})

describe('providersApi.deleteProvider — сводка каскада', () => {  it('200: removed_models и cleared_defaults возвращаются вызывающему', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ removed_models: 4, cleared_defaults: ['provider-default', 'instance-default'] }),
    )

    const summary = await providersApi.deleteProvider('itphx')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/providers/itphx')
    expect(init.method).toBe('DELETE')
    expect(summary).toEqual({
      removed_models: 4,
      cleared_defaults: ['provider-default', 'instance-default'],
    })
  })

  it('пустое тело (старое ядро) — нулевая сводка, а не исключение', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null, 204))

    const summary = await providersApi.deleteProvider('itphx')

    expect(summary).toEqual({ removed_models: 0, cleared_defaults: [] })
  })
})
