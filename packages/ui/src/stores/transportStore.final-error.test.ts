/**
 * Плашка финальной ошибки — правило установки (`transportStore`) и согласование
 * с durable-исходом хода.
 *
 * Регрессия (репорт владельца): плашка `finalErrorBySession` ставится любым
 * терминальным `stream.error`, в том числе пришедшим **догоном** журнала после
 * реконнекта (ADR-118 §6) — уже после того, как ход успешно продолжился.
 * Персиста у плашки нет, но в открытой вкладке другого устройства она
 * «залипала».
 *
 * Теперь решение принимается **в момент установки** по идентичности хода, а не
 * по времени прихода события:
 *  - `live: true` — ошибка текущего хода клиента (`turn_id` совпал с локальным
 *    живым) либо событие без `turn_id` (legacy-ядро, «вне ходовые» ошибки);
 *  - `live: false` — плашка поставлена по durable-согласию: локального хода нет,
 *    но `status.last_turn.outcome === 'error'` (ход упал на другом устройстве);
 *  - запоздавший догон (`turn_id` есть, локального хода нет, durable-исход не
 *    ошибка) не ставится вовсе;
 *  - `session.updated` с не-`error` исходом и `turn.finished` более нового хода
 *    снимают уже стоящую плашку.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// persist (zustand) в `useUIStore` пишет в localStorage — в Node/vitest его нет,
// а диспетчер на `session.updated` обновляет заголовок вкладки (`updateTabTitle`).
// Без заглушки ошибка `setItem of undefined` ловится диспетчером и попадает в
// stderr прогона (тесты при этом зелёные, но шум маскирует настоящие сбои).
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

// Моки внешних зависимостей диспетчера: сетевых вызовов и toast быть не должно.
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
    listProcesses: vi.fn().mockResolvedValue([]),
    listProcessesWithBlocking: vi.fn().mockResolvedValue({ runs: [], blocking: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { createDispatcher } from './transportStore'
import { useChatStore } from './chatStore'
import { useSessionsStore } from './sessionsStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

const SESSION = 's1'

function event(type: string, data: Record<string, unknown> = {}): WSEvent {
  return { type, session_id: SESSION, data }
}

function finalError() {
  return useChatStore.getState().finalErrorBySession[SESSION] ?? null
}

/** Durable-исход последнего хода в сторе сессий (источник истины для плашки). */
function setSessionLastTurn(outcome: string, reason?: string): void {
  useSessionsStore.setState({
    sessions: [{
      id: SESSION,
      name: 'Сессия',
      project_id: null,
      session_origin: null,
      status: {
        blocked: null,
        last_turn: { outcome, ...(reason ? { reason } : {}), at: '2026-11-03T00:00:20.000Z' },
      },
    } as never],
  })
}

/** Терминальный `stream.error` хода `t-old` (поток `st-old`). */
function failedTurnError(): WSEvent {
  return event('stream.error', {
    stream_id: 'st-old',
    error: 'provider exploded',
    error_type: 'provider_error',
    can_retry: false,
    message_id: 'u-1',
    turn_id: 't-old',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  useSessionsStore.setState({ sessions: [] })
})

describe('transportStore: правило установки плашки финальной ошибки', () => {
  it('живая ошибка текущего хода (turn_id совпал) → плашка с live:true', () => {
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())

    expect(finalError()).toMatchObject({
      streamId: 'st-old',
      error: 'provider exploded',
      errorType: 'provider_error',
      messageId: 'u-1',
      turnId: 't-old',
      live: true,
    })
  })

  it('durable «error», локального хода нет → плашка с live:false', () => {
    // Ход упал на другом устройстве: локального живого хода тут нет, но
    // серверная запись говорит «ошибка» — плашка нужна («Повторить» осмыслен).
    setSessionLastTurn('error', 'provider_error')

    dispatch(failedTurnError())

    expect(finalError()).toMatchObject({ errorType: 'provider_error', live: false })
  })

  it('событие без turn_id (legacy-ядро, «вне ходовые» ошибки) → плашка с live:true', () => {
    dispatch(event('stream.error', {
      stream_id: 'st-cancel',
      error: 'retry cancelled',
      error_type: 'retry_cancelled',
      can_retry: false,
    }))

    expect(finalError()).toMatchObject({ errorType: 'retry_cancelled', live: true })
  })

  it('запоздавший догон (durable «completed», живого хода нет) → плашки нет', () => {
    setSessionLastTurn('completed')

    dispatch(failedTurnError())

    expect(finalError()).toBeNull()
  })

  it('durable-исхода нет вовсе и живого хода нет → запоздавший догон не ставим', () => {
    // Стор сессий пуст (сессию ещё не загрузили): подтвердить ошибку нечем, а
    // событие адресовано ходу, которого локально нет — это догон.
    dispatch(failedTurnError())

    expect(finalError()).toBeNull()
  })
})

describe('transportStore: снятие стоящей плашки', () => {
  it('durable last_turn=completed снимает плашку', () => {
    // Плашка стоит (ход упал на этом клиенте)…
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()

    // …и приходит серверная сводка: последний ход завершился **не** ошибкой.
    dispatch(event('session.updated', {
      id: SESSION,
      activity: { type: 'idle' },
      status: { blocked: null, last_turn: { outcome: 'completed', at: '2026-11-03T00:00:20.000Z' } },
    }))

    expect(finalError()).toBeNull()
  })

  it('session.updated с last_turn=error плашку не снимает', () => {
    setSessionLastTurn('error', 'provider_error')
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()

    dispatch(event('session.updated', {
      id: SESSION,
      activity: { type: 'idle' },
      status: { blocked: null, last_turn: { outcome: 'error', reason: 'provider_error', at: '2026-11-03T00:00:20.000Z' } },
    }))

    expect(finalError()).not.toBeNull()
  })

  it('частичный session.updated без last_turn плашку не трогает', () => {
    setSessionLastTurn('error', 'provider_error')
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()

    dispatch(event('session.updated', { id: SESSION, name: 'Переименована' }))

    expect(finalError()).not.toBeNull()
  })

  it('turn.finished более нового хода снимает плашку прошлого', () => {
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()

    // Следующий ход завершился — ошибка прошлого хода устарела.
    dispatch(event('turn.finished', { turnId: 't-new', status: 'completed' }))

    expect(finalError()).toBeNull()
  })

  it('turn.finished того же (упавшего) хода плашку не снимает', () => {
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())

    dispatch(event('turn.finished', { turnId: 't-old', status: 'error' }))

    expect(finalError()).not.toBeNull()
  })

  it('stream.error чужого turn_id при живом локальном ходе плашку не ставит (даже при durable «error»)', () => {
    // Прошлый ход упал (durable «error»), человек отправил новое сообщение —
    // локально идёт `t-live`…
    setSessionLastTurn('error', 'provider_error')
    dispatch(event('turn.started', { turnId: 't-live', messageId: 'u-live' }))
    dispatch(event('stream.start', { stream_id: 'st-live', agent_role: 'assistant' }))
    // …а догон приносит ошибку уже завершившегося `t-old`.
    dispatch(failedTurnError())

    expect(finalError()).toBeNull()
    // Живой ход не закрыт (чужой поток игнорируется по тишине).
    expect(useChatStore.getState().turnBySession[SESSION]?.status).toBe('streaming')
  })
})
