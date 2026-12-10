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

describe('providersApi.deleteProvider — сводка каскада', () => {
  it('200: removed_models и cleared_defaults возвращаются вызывающему', async () => {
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
