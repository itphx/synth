/**
 * Сценарий владельца для плашки финальной ошибки (`finalErrorBySession`):
 * «ход упал → пришло `stream.error` → ход продолжили (успешный
 * `turn.started`/`stream.start`/`turn.finished`) → на клиент пришло **старое**
 * `stream.error` догоном журнала» (ADR-118 §6).
 *
 * Проверяем два порядка доставки догона:
 *  - **хронологический** (как отдаёт журнал: старые кадры раньше новых) —
 *    плашки в итоге нет;
 *  - **запоздавший** (старый `stream.error` приходит уже после успешного хода,
 *    когда durable-исход — `completed`) — плашки нет вовсе: решение принимается
 *    в момент установки (`transportStore`) по `turn_id` и `status.last_turn`, а
 *    не по времени прихода события (у догона оно всегда «сейчас»).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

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
function setSessionLastTurn(outcome: string): void {
  useSessionsStore.setState({
    sessions: [{
      id: SESSION,
      name: 'Сессия',
      project_id: null,
      session_origin: null,
      status: { blocked: null, last_turn: { outcome, at: '2026-11-03T00:00:20.000Z' } },
    } as never],
  })
}

/** Терминальный `stream.error` упавшего хода `t-old` (поток `st-old`). */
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

describe('плашка финальной ошибки: догон после успешного продолжения хода', () => {
  it('хронологический догон: плашки в итоге нет', () => {
    // 1. Первая доставка шла по **живому** ходу этого клиента: плашка встала.
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()
    expect(finalError()?.live).toBe(true)

    // 2. Реконнект → догон журнала в порядке номеров событий: сначала старое
    //    `stream.error` (локального хода уже нет — гейт «запоздавший догон»),
    //    затем успешное продолжение того же хода (тот же `stream_id`, новый
    //    `turn_id`).
    dispatch(failedTurnError())
    dispatch(event('turn.started', { turnId: 't-new', messageId: 'u-1' }))
    dispatch(event('stream.start', { stream_id: 'st-old', agent_role: 'assistant' }))
    dispatch(event('step.finished', { stream_id: 'st-old', turnId: 't-new', content: 'ответ' }))
    dispatch(event('turn.finished', { turnId: 't-new', status: 'completed' }))

    expect(finalError()).toBeNull()
  })

  it('догон завершается сводкой `session.updated` с durable «completed»', () => {
    dispatch(event('turn.started', { turnId: 't-old', messageId: 'u-1' }))
    dispatch(failedTurnError())
    expect(finalError()).not.toBeNull()

    dispatch(event('turn.started', { turnId: 't-new', messageId: 'u-1' }))
    dispatch(event('stream.start', { stream_id: 'st-old', agent_role: 'assistant' }))
    dispatch(event('turn.finished', { turnId: 't-new', status: 'completed' }))
    // Сводка хода — последний кадр журнала (её публикует процессор после
    // терминального события).
    dispatch(event('session.updated', {
      id: SESSION,
      activity: { type: 'idle' },
      status: {
        blocked: null,
        last_turn: { outcome: 'completed', at: new Date().toISOString() },
      },
    }))

    expect(finalError()).toBeNull()
  })

  it('запоздавший догон (durable «completed», живого хода нет) → плашки нет', () => {
    // Стор сессий уже несёт durable-исход прошлого хода (обычное состояние
    // открытой вкладки до прихода сводки).
    setSessionLastTurn('completed')
    // Успешное продолжение уже отработало…
    dispatch(event('turn.started', { turnId: 't-new', messageId: 'u-1' }))
    dispatch(event('stream.start', { stream_id: 'st-old', agent_role: 'assistant' }))
    dispatch(event('turn.finished', { turnId: 't-new', status: 'completed' }))
    dispatch(event('session.updated', {
      id: SESSION,
      activity: { type: 'idle' },
      status: {
        blocked: null,
        last_turn: { outcome: 'completed', at: '2026-11-03T00:00:20.000Z' },
      },
    }))
    expect(finalError()).toBeNull()

    // …а затем приходит **старое** `stream.error` (догон). Живого хода нет,
    // durable-исход — `completed`, значит ошибка устарела: плашку не ставим.
    dispatch(failedTurnError())

    expect(finalError()).toBeNull()
  })
})
