import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * Домен `processes` (`lib/api/processes.ts`): тяжёлые чтения реестра и логов
 * получают **явный** дедлайн (`timeoutMs`), а не общий 15-секундный дефолт
 * `fetchJSON` для `GET`. На длинной сессии `GET /processes?include=blocking`
 * (перечисление сессий-кандидатов + правило доступа на каждую) выходит за
 * дефолт — и панель «Процессы» получала обрыв (`AbortError`) при живых данных.
 */

const mocks = vi.hoisted(() => ({ fetchJSON: vi.fn() }))

vi.mock('./base', () => ({
  BASE_URL: '/api/v2',
  DEFAULT_REQUEST_TIMEOUT_MS: 15_000,
  fetchJSON: mocks.fetchJSON,
}))

import { processesApi } from './processes'

/** Дедлайн, который считается «длиннее общего дефолта» (15 с). */
const LONG_TIMEOUT_MS = 30_000

/** Опции вызова `fetchJSON` (второй аргумент). */
function callOptions(index: number): { timeoutMs?: number } {
  return (mocks.fetchJSON.mock.calls[index]?.[1] ?? {}) as { timeoutMs?: number }
}

describe('processesApi — дедлайны чтений', () => {
  beforeEach(() => {
    mocks.fetchJSON.mockReset()
    mocks.fetchJSON.mockResolvedValue({ runs: [], blocking: [] })
  })

  it('list передаёт явный длинный timeoutMs', async () => {
    await processesApi.list({ sessionId: 's1' })

    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1)
    expect(mocks.fetchJSON.mock.calls[0]?.[0]).toBe('/api/v2/processes?sessionId=s1')
    expect(callOptions(0).timeoutMs).toBeGreaterThanOrEqual(LONG_TIMEOUT_MS)
  })

  it('listWithBlocking передаёт явный длинный timeoutMs', async () => {
    await processesApi.listWithBlocking({ projectId: 'p1' })

    expect(mocks.fetchJSON.mock.calls[0]?.[0]).toBe('/api/v2/processes?projectId=p1&include=blocking')
    expect(callOptions(0).timeoutMs).toBeGreaterThanOrEqual(LONG_TIMEOUT_MS)
  })

  it('list ставит offset в query-строку', async () => {
    await processesApi.list({ sessionId: 's1', limit: 20, offset: 40 })

    expect(mocks.fetchJSON.mock.calls[0]?.[0]).toBe(
      '/api/v2/processes?sessionId=s1&limit=20&offset=40',
    )
  })

  it('listWithBlocking отдаёт total/nextOffset и фоллбеки старого сервера', async () => {
    mocks.fetchJSON.mockResolvedValue({
      runs: [{ id: 'r1' }, { id: 'r2' }],
      blocking: [],
      total: 5,
      offset: 2,
      limit: 2,
      next_offset: 4,
    })
    const paged = await processesApi.listWithBlocking({ offset: 2 })
    expect(paged.total).toBe(5)
    expect(paged.nextOffset).toBe(4)
    expect(mocks.fetchJSON.mock.calls[0]?.[0]).toBe(
      '/api/v2/processes?offset=2&include=blocking',
    )

    mocks.fetchJSON.mockResolvedValue({ runs: [{ id: 'r1' }], blocking: [] })
    const legacy = await processesApi.listWithBlocking()
    expect(legacy.total).toBe(1)
    expect(legacy.nextOffset).toBeNull()
  })

  it('logs и blockingLogs читаются с запасом по времени (лог бывает большим)', async () => {
    await processesApi.logs('bgr_1', { offset: 0, limit: 1024 })
    await processesApi.blockingLogs('blk_1', { sessionId: 's1' })

    expect(callOptions(0).timeoutMs).toBeGreaterThanOrEqual(LONG_TIMEOUT_MS)
    expect(callOptions(1).timeoutMs).toBeGreaterThanOrEqual(LONG_TIMEOUT_MS)
  })
})
