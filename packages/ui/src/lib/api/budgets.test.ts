import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Домен `budgets` (`lib/api/budgets.ts`) — лимиты и бюджеты расхода.
 *
 * Ценно ровно то, от чего зависит форма:
 *  - пути/методы (`GET`/`PUT`/`DELETE /settings/budgets`, `GET …/usage`);
 *  - `PUT` уходит телом `{value}` и **только** им: `saved`/`defaults`/`source` —
 *    ответ сервера, их отправка позволила бы клиенту «назначить» себе источник;
 *  - разбор ответа: «лимита нет» (`cost`/`tokens` отсутствуют) не превращается
 *    в нулевой лимит, `null` в `saved` отличим от пустого набора;
 *  - расход по валютам не смешивается: `costByCurrency` остаётся картой, и
 *    мусор (отрицательные/нечисловые/пустые ключи) отбрасывается.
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
  vi.clearAllMocks()
})

const USER_RULE = { period: 'month' as const, cost: { amount: 20, currency: 'USD' }, mode: 'soft' as const }

const VIEW = {
  value: {
    defaults: { user: USER_RULE },
    users: { u1: { period: 'day' as const, tokens: 100000 } },
    projects: { p1: { period: 'month' as const, cost: { amount: 500, currency: 'RUB' } } },
  },
  saved: null,
  defaults: { defaults: { user: { period: 'month' as const } } },
  source: 'config' as const,
  envLocked: false,
  restartRequired: false,
}

describe('budgetsApi — лимиты и бюджеты', () => {
  it('getBudgets: GET /settings/budgets и разбор снимка', async () => {
    fetchMock.mockResolvedValue(jsonResponse(VIEW))

    await expect(synthApi.getBudgets()).resolves.toEqual(VIEW)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/settings/budgets',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('saveBudgets: PUT плоской секцией + зеркало `value`', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ...VIEW, source: 'runtime', saved: VIEW.value }))

    const result = await synthApi.saveBudgets(VIEW.value)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/settings/budgets')
    expect(init.method).toBe('PUT')
    // Сервер (`settings-budgets`) читает секцию из корня тела (как `PUT /settings/limits`),
    // а контракт раздела описывает её под `value` — отправляем оба вида.
    expect(JSON.parse(String(init.body))).toEqual({ ...VIEW.value, value: VIEW.value })
    expect(result.source).toBe('runtime')
  })

  it('saveBudgets: пустые блоки не уходят в payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse(VIEW))

    await synthApi.saveBudgets({ defaults: {}, users: {} })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ value: {} })
  })

  it('resetBudgets: DELETE /settings/budgets', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ...VIEW, saved: null, source: 'default' }))

    const result = await synthApi.resetBudgets()

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v2/settings/budgets')
    expect(init.method).toBe('DELETE')
    expect(result.saved).toBeNull()
  })

  it('getBudgetUsage: query-параметры и разбор расхода по валютам', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      user: {
        period: 'day',
        from: '2026-01-01',
        to: '2026-01-01',
        costByCurrency: { USD: 1.5, RUB: 90 },
        tokens: 1234,
        limitCost: { amount: 5, currency: 'USD' },
        limitTokens: 4000,
        exceeded: 'soft',
      },
    }))

    const usage = await synthApi.getBudgetUsage({ userId: 'u1', projectId: 'p1' })

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/settings/budgets/usage?userId=u1&projectId=p1')
    expect(usage.user).toEqual({
      period: 'day',
      from: '2026-01-01',
      to: '2026-01-01',
      costByCurrency: { USD: 1.5, RUB: 90 },
      tokens: 1234,
      limitCost: { amount: 5, currency: 'USD' },
      limitTokens: 4000,
      exceeded: 'soft',
    })
    // Область без правила опускается сервером — и не выдумывается клиентом.
    expect(usage.project).toBeUndefined()
    expect(usage.degraded).toBeUndefined()
  })

  it('getBudgetUsage: без параметров — без query-строки', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))

    const usage = await synthApi.getBudgetUsage()

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v2/settings/budgets/usage')
    expect(usage).toEqual({})
  })

  it('разбор терпим к мусору: нет периода/лимитов — безопасные значения', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      value: {
        // Правило без валидной валюты: денежного лимита нет, а не «0 USD».
        defaults: { user: { period: 'day', cost: { amount: 10, currency: '' } } },
        // Пустые ключи и мусорные значения отбрасываются.
        users: { '  ': { period: 'day' }, '': { period: 'day' } },
      },
      saved: {},
      defaults: {},
      source: 'неизвестно',
      envLocked: 'да',
      restartRequired: undefined,
    }))

    const settings = await synthApi.getBudgets()

    expect(settings.value).toEqual({ defaults: { user: { period: 'day' } } })
    // Пустой сохранённый набор — это `{}`, а не `null`: Reset доступен.
    expect(settings.saved).toEqual({})
    expect(settings.source).toBe('default')
    expect(settings.envLocked).toBe(false)
    expect(settings.restartRequired).toBe(false)
  })

  it('расход: отрицательные/нечисловые валюты отбрасываются, `exceeded` нормализуется', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      user: {
        period: 'month',
        costByCurrency: { USD: 1, BAD: -3, '': 5, RUB: 'много' },
        tokens: -1,
        exceeded: 'hard',
      },
      // Область с невалидным периодом — считать нечего.
      project: { period: 'nope', exceeded: 'nope' },
      degraded: true,
    }))

    const usage = await synthApi.getBudgetUsage({ userId: 'u1' })

    expect(usage.user?.costByCurrency).toEqual({ USD: 1 })
    expect(usage.user?.tokens).toBe(0)
    expect(usage.user?.exceeded).toBe('hard')
    expect(usage.project).toBeUndefined()
    // Роллапы недоступны — цифры могут быть неполными (лимит действует).
    expect(usage.degraded).toBe(true)
  })
})
