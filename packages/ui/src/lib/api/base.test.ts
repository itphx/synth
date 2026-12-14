import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { BASE_URL, fetchJSON, encodeFilePath, parseRetryAfterSeconds } from './base'

vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import { notifyMessage } from '@/hooks/useNotification'
import { __resetSessionPulseForTests } from './sessionPulse'
import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'

/**
 * Контракт общей обёртки API v2 (`lib/api/base.ts`, ADR-095). Это единственная
 * точка формирования заголовков и разбора ошибок для всех доменов — ошибка здесь
 * ломает весь HTTP-слой. Тесты герметичны: `fetch` замокан, сети нет.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    // `text()` — потому что обёртка читает тело ошибки текстом (не-JSON ответ
    // от прокси/адаптера не должен превращаться в «Request failed»).
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

/** Ответ с заголовками (нужен для `Retry-After`). */
function jsonResponseWithHeaders(
  body: unknown,
  status: number,
  headers: Record<string, string>,
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('base.fetchJSON — запрос и разбор ответа', () => {
  it('базовый URL API v2', () => {
    expect(BASE_URL).toBe('/api/v2')
  })

  it('GET: credentials=include, Content-Type=json, тело разобрано', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: 1 }))

    const result = await fetchJSON<{ ok: number }>('/api/v2/thing')

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/thing',
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      }),
    )
    expect(result).toEqual({ ok: 1 })
  })

  it('сливает пользовательские заголовки, сохраняя Content-Type', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))

    await fetchJSON('/api/v2/thing', { method: 'POST', headers: { 'X-Trace': 'abc' } })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/thing',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc' },
      }),
    )
  })

  it('пользователь может переопределить Content-Type (напр. text/plain)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))

    await fetchJSON('/api/v2/thing', { headers: { 'Content-Type': 'text/plain' } })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/thing',
      expect.objectContaining({ headers: { 'Content-Type': 'text/plain' } }),
    )
  })

  it('204 No Content → undefined без разбора тела (DELETE)', async () => {
    const json = vi.fn()
    fetchMock.mockResolvedValue({ ok: true, status: 204, json } as unknown as Response)

    await expect(fetchJSON('/api/v2/thing', { method: 'DELETE' })).resolves.toBeUndefined()
    expect(json).not.toHaveBeenCalled()
  })
})

describe('base.fetchJSON — формат ошибок проекта', () => {
  it('body.detail → текст ошибки', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Сессия не найдена' }, 404))

    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('Сессия не найдена')
  })

  it('body.error.error → текст ошибки (приоритет над error.message)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { error: 'ENQUEUE_FAILED', message: 'fallback' } }, 400),
    )

    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('ENQUEUE_FAILED')
  })

  it('body.error.message → текст ошибки, если нет detail/error.error', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'Плохой запрос' } }, 400))

    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('Плохой запрос')
  })

  it('тело без detail/error → фоллбек HTTP <status>', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 500))

    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('HTTP 500')
  })

  it('не-JSON тело ошибки → статус и начало тела (а не «Request failed»)', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => '<html><body><h1>502 Bad Gateway</h1></body></html>',
    } as unknown as Response)

    // HTML от ingress/прокси: видно и статус, и кто ответил (теги срезаны).
    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('HTTP 502: 502 Bad Gateway')
  })

  it('пустое тело ошибки → только статус', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => '',
    } as unknown as Response)

    await expect(fetchJSON('/api/v2/x')).rejects.toThrow('HTTP 500')
  })

  it('пробрасывает status и code (ADR-075: 409-подтверждение)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED', message: 'нужно подтверждение' } },
        409,
      ),
    )

    await expect(fetchJSON('/api/v2/x')).rejects.toMatchObject({
      message: 'нужно подтверждение',
      status: 409,
      code: 'WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED',
    })
  })

  it('code отсутствует в теле → code === undefined', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 400))

    await expect(fetchJSON('/api/v2/x')).rejects.toMatchObject({ status: 400, code: undefined })
  })

  it('пробрасывает details (ADR-076: 409 «путь занят» — occupied)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'git.repo_exists',
            error: 'Репозиторий занят',
            details: { path: 'taken', occupied: 'repo' },
          },
        },
        409,
      ),
    )

    await expect(fetchJSON('/api/v2/git/repos/clone')).rejects.toMatchObject({
      status: 409,
      code: 'git.repo_exists',
      details: { path: 'taken', occupied: 'repo' },
    })
  })

  it('details отсутствуют в теле → details === undefined', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 409))

    await expect(fetchJSON('/api/v2/x')).rejects.toMatchObject({ status: 409, details: undefined })
  })
})

describe('base — Retry-After (429 RATE_LIMITED)', () => {
  it('число секунд из заголовка уходит в error.retryAfterSeconds', async () => {
    fetchMock.mockResolvedValue(
      jsonResponseWithHeaders(
        { error: { code: 'RATE_LIMITED', message: 'Слишком много попыток входа' } },
        429,
        { 'Retry-After': '30' },
      ),
    )

    await expect(fetchJSON('/api/v2/auth/login')).rejects.toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      retryAfterSeconds: 30,
    })
  })

  it('без заголовка → retryAfterSeconds === null', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { code: 'RATE_LIMITED' } }, 429))

    await expect(fetchJSON('/api/v2/x')).rejects.toMatchObject({ status: 429, retryAfterSeconds: null })
  })

  it('parseRetryAfterSeconds: секунды, HTTP-дата, мусор', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')

    expect(parseRetryAfterSeconds('30')).toBe(30)
    expect(parseRetryAfterSeconds(' 30 ')).toBe(30)
    expect(parseRetryAfterSeconds(new Date(now + 45_000).toUTCString(), now)).toBe(45)
    // Прошедшая дата/ноль/мусор не дают «отрицательного ожидания».
    expect(parseRetryAfterSeconds(new Date(now - 5_000).toUTCString(), now)).toBeNull()
    expect(parseRetryAfterSeconds('0')).toBeNull()
    expect(parseRetryAfterSeconds('скоро')).toBeNull()
    expect(parseRetryAfterSeconds(null)).toBeNull()
    expect(parseRetryAfterSeconds('')).toBeNull()
  })
})

describe('base.fetchJSON — дедлайн и внешний signal', () => {
  it('без внешнего signal ставит собственный AbortSignal (дедлайн)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: 1 }))

    await fetchJSON('/api/v2/thing')

    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('внешний signal без timeoutMs уходит в fetch как есть (отмена клона)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: 1 }))
    const controller = new AbortController()

    await fetchJSON('/api/v2/thing', { signal: controller.signal })

    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.signal).toBe(controller.signal)
  })

  it('внешний signal + timeoutMs → комбинированный signal, внешняя отмена срабатывает', async () => {
    const controller = new AbortController()
    let sawAbort = false
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          sawAbort = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        if (init.signal?.aborted) onAbort()
        else init.signal?.addEventListener('abort', onAbort)
      })
    })

    const pending = fetchJSON('/api/v2/thing', { signal: controller.signal, timeoutMs: 5_000 }).catch(
      (err: unknown) => err,
    )
    controller.abort()

    await expect(pending).resolves.toMatchObject({ name: 'AbortError' })
    expect(sawAbort).toBe(true)
  })

  it('POST без timeoutMs дефолтным дедлайном не обрывается (долгие мутации)', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(() => {
      return new Promise((resolve) => {
        setTimeout(() => resolve(jsonResponse({ ok: 1 })), 20_000)
      })
    })

    let settled = false
    const pending = fetchJSON<{ ok: number }>('/api/v2/thing', { method: 'POST' }).then((value) => {
      settled = true
      return value
    })
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.signal).toBeUndefined()

    await vi.advanceTimersByTimeAsync(15_000)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(5_000)
    await expect(pending).resolves.toEqual({ ok: 1 })
  })

  it('явный timeoutMs работает и для POST', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    })

    const pending = fetchJSON('/api/v2/thing', { method: 'POST', timeoutMs: 3_000 }).catch(
      (err: unknown) => err,
    )
    await vi.advanceTimersByTimeAsync(3_000)

    await expect(pending).resolves.toMatchObject({ name: 'AbortError' })
  })

  it('дедлайн обрывает зависший запрос (AbortError до ответа)', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    })

    const pending = fetchJSON('/api/v2/thing', { timeoutMs: 5_000 }).catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(5_000)

    await expect(pending).resolves.toMatchObject({ name: 'AbortError' })
  })
})

describe('base.encodeFilePath — кодирование пути supporting-файла', () => {
  it('кодирует сегменты, сохраняя разделители /', () => {
    expect(encodeFilePath('scripts/my file.sh')).toBe('scripts/my%20file.sh')
  })

  it('кодирует пробелы/спецсимволы в каждом сегменте', () => {
    expect(encodeFilePath('a b/c&d/e#f')).toBe('a%20b/c%26d/e%23f')
  })

  it('пустая строка не ломается', () => {
    expect(encodeFilePath('')).toBe('')
  })

  it('вложенные каталоги и юникод', () => {
    expect(encodeFilePath('docs/файл.md')).toBe('docs/%D1%84%D0%B0%D0%B9%D0%BB.md')
  })
})

/**
 * B2: `401` — это истёкшая сессия, а не «обычная ошибка запроса». Без этого
 * UI продолжал частично работать: живой WS обновлял данные, REST молча падал
 * `401`, формы входа не было. Тесты закрепляют: разлогин ровно один (дедуп), и
 * только там, где `401` действительно означает протухшую сессию.
 */
describe('base.fetchJSON — 401 как истёкшая сессия (B2)', () => {
  const realSessionExpired = useAuthStore.getState().sessionExpired
  const realDisconnect = useTransportStore.getState().disconnect
  let sessionExpiredSpy: ReturnType<typeof vi.fn>
  let disconnectSpy: ReturnType<typeof vi.fn>

  function expireSessionMock(): void {
    // Обёртка над настоящей реализацией: состояние реально сбрасывается (на нём
    // держится дедуп), но и вызов можно пересчитать.
    sessionExpiredSpy = vi.fn(realSessionExpired)
    useAuthStore.setState({ sessionExpired: sessionExpiredSpy as typeof realSessionExpired })
    disconnectSpy = vi.fn(realDisconnect)
    useTransportStore.setState({ disconnect: disconnectSpy as typeof realDisconnect })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetSessionPulseForTests()
    useAuthStore.setState({
      user: { id: 'u1', username: 'dev', email: null, roles: ['USER'] },
      isAuthenticated: true,
      authPhase: 'authenticated',
    })
    expireSessionMock()
  })

  afterEach(() => {
    useAuthStore.setState({ sessionExpired: realSessionExpired, authPhase: 'checking' })
    useTransportStore.setState({ disconnect: realDisconnect })
    __resetSessionPulseForTests()
  })

  it('401 от /api/v2/sessions → sessionExpired и disconnect(auth) ровно один раз на N параллельных 401', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'Unauthorized' } }, 401))

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => fetchJSON('/api/v2/sessions')),
    )

    // Ошибка по-прежнему пробрасывается вызывающему (статус на месте).
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(sessionExpiredSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledWith('auth')
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', category: 'connection' }),
    )
    expect(useAuthStore.getState().authPhase).toBe('guest')
  })

  it('401 от POST /api/v2/auth/login — ошибка формы, а не истёкшая сессия', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'Неверный ключ' } }, 401))

    await expect(
      fetchJSON('/api/v2/auth/login', { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ status: 401, message: 'Неверный ключ' })

    expect(sessionExpiredSpy).not.toHaveBeenCalled()
    expect(notifyMessage).not.toHaveBeenCalled()
    expect(useAuthStore.getState().authPhase).toBe('authenticated')
  })

  it('401 от POST /api/v2/auth/spa-login и /api/v2/auth/logout — не разлогинивает', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'Invalid API key' } }, 401))

    await expect(
      fetchJSON('/api/v2/auth/spa-login', { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ status: 401 })
    await expect(
      fetchJSON('/api/v2/auth/logout', { method: 'POST' }),
    ).rejects.toMatchObject({ status: 401 })

    expect(sessionExpiredSpy).not.toHaveBeenCalled()
  })

  it('401 от публичных путей (/api/v2/health, /api/v2/meta, /api/v2/i18n/…) — не разлогинивает', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'nope' } }, 401))

    for (const url of ['/api/v2/health', '/api/v2/meta', '/api/v2/i18n/ru']) {
      await expect(fetchJSON(url)).rejects.toMatchObject({ status: 401 })
    }

    expect(sessionExpiredSpy).not.toHaveBeenCalled()
    expect(useAuthStore.getState().authPhase).toBe('authenticated')
  })

  it('401 у гостя (сессии и не было) — без уведомления и без стора', async () => {
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false, user: null })
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'Unauthorized' } }, 401))

    await expect(fetchJSON('/api/v2/sessions')).rejects.toMatchObject({ status: 401 })

    expect(sessionExpiredSpy).not.toHaveBeenCalled()
    expect(notifyMessage).not.toHaveBeenCalled()
  })
})
