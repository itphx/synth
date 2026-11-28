/**
 * Порядок ленты: место сообщения не должно зависеть от **отсутствия** полей.
 *
 * Регрессия по репорту владельца (сессия, открытая вторым клиентом посреди
 * хода): реплика человека пришла из снимка истории с `ord` и серверным временем
 * в `timestamp` (поля `created_at` в DTO нет), а шаги ответа жили с `ord: null`
 * и клиентским временем. Старый компаратор при «ord только у одной стороны»
 * требовал `created_at` у обеих и падал в тай-брейк по `id` — реплика человека
 * уезжала **под шаги ответа**.
 *
 * Модель: `created_at` заполняется из `timestamp` для REST-сообщений
 * (`withServerTime`, `time_origin: 'server'`); живые записи создаются с
 * клиентским временем (`time_origin: 'client'`). Время сравнивается только
 * внутри одного происхождения, `status` в решении о порядке не участвует.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import {
  useChatStore,
  compareMessagesByOrd,
  sortMessagesByOrd,
  withServerTime,
  type MessageData,
} from './chatStore'
import { mergeServerMessages } from './transportStore'
import { resetChatStore } from './testUtils'

const SID = 's1'

beforeEach(() => {
  resetChatStore()
})

/** Минимальный MessageData-каркас (ADR-118: `index` — позиция, `id` — идентичность). */
function msg(partial: Partial<MessageData> & { index: number }): MessageData {
  return {
    role: 'user',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-28T07:42:47.000Z',
    ...partial,
  }
}

/**
 * Реплика человека из **снимка истории**: `ord` есть, серверное время пришло в
 * `timestamp`, `created_at` в DTO отсутствует (нормализуется `withServerTime`).
 */
function historyUserMessage(overrides: Partial<MessageData> = {}): MessageData {
  return {
    index: 1,
    id: 'stream-attempt-4-1795851766048',
    ord: 1,
    role: 'user',
    content: 'Нужно реализовать следующий функционал: ...',
    status: null,
    // В DTO REST-снимка поля `created_at` нет — оно приходит в `timestamp`.
    created_at: undefined as unknown as string,
    timestamp: '2026-11-28T07:42:47.000Z',
    time_origin: 'server',
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  } as unknown as MessageData
}

/** Живой/незаписанный шаг хода: `ord` не выдан, время — клиентское. */
function liveStep(partial: Partial<MessageData> & { index: number; id: string }): MessageData {
  return msg({
    ord: null,
    role: 'assistant',
    content: '',
    status: 'completed',
    created_at: '2026-11-28T07:43:01.000Z',
    time_origin: 'client',
    ...partial,
  })
}

const ids = (list: MessageData[]): Array<string | undefined> => list.map((m) => m.id)

describe('порядок ленты: реплика из истории не уезжает под шаги ответа', () => {
  it('(а) реплика с ord без created_at — выше двух завершённых шагов (ord: null, клиентское время)', () => {
    const user = historyUserMessage()
    const step1 = liveStep({ index: 5, id: 'mx03rw9t-2xd-x5eo4h6k', created_at: '2026-11-28T07:43:01.000Z' })
    const step2 = liveStep({ index: 9, id: 'mx03sbud-2xp-17jx0im8', created_at: '2026-11-28T07:43:11.000Z' })

    // Порядок не зависит от порядка вставки в массив.
    expect(ids(sortMessagesByOrd([step2, user, step1]))).toEqual([
      'stream-attempt-4-1795851766048',
      'mx03rw9t-2xd-x5eo4h6k',
      'mx03sbud-2xp-17jx0im8',
    ])
    expect(ids(sortMessagesByOrd([user, step2, step1]))).toEqual([
      'stream-attempt-4-1795851766048',
      'mx03rw9t-2xd-x5eo4h6k',
      'mx03sbud-2xp-17jx0im8',
    ])
  })

  it('(а2) то же через снимок истории: `timestamp` → `created_at`, происхождение — server', () => {
    mergeServerMessages(SID, [historyUserMessage()])
    // Шаги пришли живыми событиями (клиентское время, `ord` не выдан).
    useChatStore.getState().upsertMessage(SID, liveStep({ index: 5, id: 'step-1' }))
    useChatStore.getState().upsertMessage(SID, liveStep({ index: 6, id: 'step-2' }))

    const list = useChatStore.getState().messagesBySession[SID] ?? []
    expect(ids(list)).toEqual(['stream-attempt-4-1795851766048', 'step-1', 'step-2'])
    // `created_at` заполнен из серверного `timestamp` — сортировка больше не
    // зависит от наличия поля.
    const user = list.find((m) => m.id === 'stream-attempt-4-1795851766048')!
    expect(user.created_at).toBe('2026-11-28T07:42:47.000Z')
    expect(user.time_origin).toBe('server')
  })

  it('(б) то же, когда у реплики есть created_at', () => {
    const user = historyUserMessage({ created_at: '2026-11-28T07:42:47.000Z' })
    const step1 = liveStep({ index: 5, id: 'step-1' })
    const step2 = liveStep({ index: 9, id: 'step-2' })

    expect(ids(sortMessagesByOrd([step2, user, step1]))).toEqual([
      'stream-attempt-4-1795851766048',
      'step-1',
      'step-2',
    ])
  })

  it('(в) то же, когда у шагов есть ord', () => {
    const user = historyUserMessage()
    const step1 = liveStep({ index: 5, id: 'step-1', ord: 5 })
    const step2 = liveStep({ index: 9, id: 'step-2', ord: 9 })

    expect(ids(sortMessagesByOrd([step2, user, step1]))).toEqual([
      'stream-attempt-4-1795851766048',
      'step-1',
      'step-2',
    ])
  })

  it('(г) переход step.finished (streaming → completed) не меняет позицию сообщения', () => {
    const store = useChatStore.getState()
    store.setMessages(SID, [
      historyUserMessage({ created_at: '2026-11-28T07:42:47.000Z' }),
      liveStep({ index: 2, id: 'step-1', status: 'streaming' }),
      liveStep({ index: 3, id: 'step-2', status: 'streaming' }),
    ])
    const before = ids(useChatStore.getState().messagesBySession[SID] ?? [])

    store.setMessageStatus(SID, 'step-1', 'completed')
    store.setMessageStatus(SID, 'step-2', 'completed')
    const after = ids(useChatStore.getState().messagesBySession[SID] ?? [])

    expect(before).toEqual(['stream-attempt-4-1795851766048', 'step-1', 'step-2'])
    // Статус — не ключ порядка: лента та же (корень дефекта — статус менял
    // класс записи, хотя её место не менялось).
    expect(after).toEqual(before)
  })

  it('(д) уведомление о завершении фонового прогона не уходит под ответ агента', () => {
    // В БД порядок верный: ord=138 (уведомление) → ord=139 (ответ агента).
    // На клиенте уведомление пришло без `ord` и стоит в серверном массиве
    // дальше ответа — по `index` оно вставало ниже.
    const answer = liveStep({
      index: 5,
      id: 'answer',
      ord: 139,
      created_at: '2026-10-30T10:00:05Z',
      time_origin: 'server',
    })
    const notice = msg({
      index: 9,
      id: 'notice',
      ord: null,
      role: 'user',
      metadata: { type: 'background_run_result' },
      created_at: '2026-10-30T10:00:00Z',
      time_origin: 'server',
    })

    expect(ids(sortMessagesByOrd([answer, notice]))).toEqual(['notice', 'answer'])
  })

  it('(е) вклинивание остаётся последним даже при серверном времени', () => {
    const user = historyUserMessage({ created_at: '2026-11-28T07:42:47.000Z' })
    const steer = msg({
      index: 7,
      id: 'steer',
      ord: null,
      steerPending: true,
      created_at: '2026-11-28T07:40:00.000Z',
      time_origin: 'server',
    })

    // Даже «старое» по времени вклинивание — последнее: это самая свежая
    // реплика пользователя (ADR-118 §4), поведение не менялось.
    expect(ids(sortMessagesByOrd([steer, user]))).toEqual(['stream-attempt-4-1795851766048', 'steer'])
  })

  it('(ж) серверная запись с ord: null против записи с ord — по времени, а не по id', () => {
    // `id` подобран так, что тай-брейк по нему дал бы обратный порядок.
    const legacy = msg({
      index: 4,
      id: 'zzz-legacy',
      ord: null,
      role: 'assistant',
      created_at: '2026-10-30T10:00:00Z',
      time_origin: 'server',
    })
    const saved = msg({
      index: 5,
      id: 'aaa-saved',
      ord: 139,
      role: 'assistant',
      created_at: '2026-10-30T10:00:05Z',
      time_origin: 'server',
    })

    expect(compareMessagesByOrd(legacy, saved)).toBeLessThan(0)
    expect(compareMessagesByOrd(saved, legacy)).toBeGreaterThan(0)
    expect(ids(sortMessagesByOrd([saved, legacy]))).toEqual(['zzz-legacy', 'aaa-saved'])
  })

  it('(з) частичный снимок не обнуляет уже известный ord/status/turn_id', () => {
    const store = useChatStore.getState()
    store.upsertMessage(
      SID,
      msg({ index: 0, id: 'm1', role: 'assistant', ord: 7, status: 'completed', turn_id: 't1', content: 'ответ' }),
    )
    // `message.enqueued`-подобный частичный снимок: порядок/ход/статус не несёт.
    store.upsertMessage(
      SID,
      msg({ index: 0, id: 'm1', ord: null, status: null, turn_id: null, content: '' }),
    )

    const m = (useChatStore.getState().messagesBySession[SID] ?? [])[0]!
    expect(m.ord).toBe(7)
    expect(m.status).toBe('completed')
    expect(m.turn_id).toBe('t1')
    // Контент тоже не теряется (усечённый/пустой снимок не затирает полный).
    expect(m.content).toBe('ответ')
  })
})

describe('withServerTime: время REST-снимка', () => {
  it('заполняет created_at из timestamp и помечает происхождение server', () => {
    const rest = { index: 0, id: 'm1', role: 'user', content: 'привет', timestamp: '2026-11-28T07:42:47.000Z' } as MessageData
    const normalized = withServerTime(rest)
    expect(normalized.created_at).toBe('2026-11-28T07:42:47.000Z')
    expect(normalized.time_origin).toBe('server')
  })

  it('клиентское происхождение не переписывает (живой сегмент в мерже остаётся клиентским)', () => {
    const live = msg({ index: 0, id: 'm1', ord: null, time_origin: 'client', created_at: '2026-11-28T00:00:00.000Z' })
    expect(withServerTime(live)).toBe(live)
  })

  it('идемпотентен: уже серверная и заполненная запись возвращается тем же объектом', () => {
    const server = msg({ index: 0, id: 'm1', time_origin: 'server', created_at: '2026-11-28T07:42:47.000Z' })
    expect(withServerTime(server)).toBe(server)
  })
})
