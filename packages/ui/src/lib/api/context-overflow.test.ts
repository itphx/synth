/**
 * API-слой: контракт «переполнение контекста».
 *
 * Проверяется то, что UI не может проверить через компоненты:
 *   • типобезопасный разбор `409 CONTEXT_WINDOW_EXCEEDED` (`code` + `details`);
 *   • `allowOverContext` действительно попадает в тело `POST /prompt`;
 *   • `compactContext` ходит в `POST /sessions/:id/context/compact` и возвращает
 *     типизированный ответ (`compressed`/`before_tokens`/`after_tokens`/`reason`).
 *
 * Тесты герметичны: `fetch` замокан, сети нет.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  contextWindowExceededDetails,
  isContextWindowExceededError,
} from './errors'
import { sessionsApi } from './sessions'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

/** Ошибка в форме `fetchJSON`: `detail` + `error.{code,details}`. */
function errorResponse(status: number, code: string, details?: unknown): Response {
  return jsonResponse(
    {
      detail: 'context window exceeded',
      error: { code, ...(details !== undefined ? { details } : {}) },
    },
    status,
  )
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('errors: разбор 409 CONTEXT_WINDOW_EXCEEDED', () => {
  it('код отказа — по машиночитаемому полю, не по тексту', () => {
    expect(CONTEXT_WINDOW_EXCEEDED_CODE).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(isContextWindowExceededError({ code: 'CONTEXT_WINDOW_EXCEEDED' })).toBe(true)
    expect(isContextWindowExceededError({ code: 'PROVIDER_DISABLED' })).toBe(false)
    expect(isContextWindowExceededError(new Error('context window exceeded'))).toBe(false)
    expect(isContextWindowExceededError(null)).toBe(false)
    expect(isContextWindowExceededError(undefined)).toBe(false)
  })

  it('details: основные поля', () => {
    expect(
      contextWindowExceededDetails({
        code: 'CONTEXT_WINDOW_EXCEEDED',
        details: { used_tokens: 199_000, max_tokens: 200_000, percent: 100 },
      }),
    ).toEqual({ usedTokens: 199_000, maxTokens: 200_000, percent: 100 })
  })

  it('details: синонимы полей и мусор не ломают разбор', () => {
    expect(
      contextWindowExceededDetails({ details: { input_tokens: 10, context_window: 20 } }),
    ).toEqual({ usedTokens: 10, maxTokens: 20 })
    expect(contextWindowExceededDetails({ details: { used_tokens: 'много' } })).toEqual({})
    expect(contextWindowExceededDetails({ details: null })).toEqual({})
    expect(contextWindowExceededDetails({})).toEqual({})
    expect(contextWindowExceededDetails(undefined)).toEqual({})
  })

  it('ошибка `fetchJSON` распознаётся как переполнение', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(409, 'CONTEXT_WINDOW_EXCEEDED', { used_tokens: 5 }))

    const error = await sessionsApi
      .enqueueMessage('s1', 'привет')
      .then(() => null)
      .catch((e: unknown) => e)

    expect(isContextWindowExceededError(error)).toBe(true)
    expect(contextWindowExceededDetails(error)).toEqual({ usedTokens: 5 })
  })
})

describe('sessionsApi: allowOverContext и компактизация', () => {
  it('без подтверждения поле allowOverContext в теле не появляется', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ messageId: 'm1', mode: 'queue', position: null }))

    await sessionsApi.enqueueMessage('s1', 'привет')

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(body).not.toHaveProperty('allowOverContext')
  })

  it('подтверждённая отправка несёт allowOverContext: true', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ messageId: 'm1', mode: 'queue', position: null }))

    await sessionsApi.enqueueMessage('s1', 'привет', { allowOverContext: true })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/v2/sessions/s1/prompt')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toMatchObject({
      content: 'привет',
      allowOverContext: true,
    })
  })

  it('compactContext: POST на роут сессии, ответ — типизированный', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ compressed: true, before_tokens: 190_000, after_tokens: 40_000 }),
    )

    const result = await sessionsApi.compactContext('s1')

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/v2/sessions/s1/context/compact')
    expect(init.method).toBe('POST')
    expect(result).toEqual({ compressed: true, before_tokens: 190_000, after_tokens: 40_000 })
  })

  it('compactContext: «сжимать нечего» — compressed: false с причиной', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ compressed: false, reason: 'nothing_to_compact' }))

    await expect(sessionsApi.compactContext('s1')).resolves.toEqual({
      compressed: false,
      reason: 'nothing_to_compact',
    })
  })
})
