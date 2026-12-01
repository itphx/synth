import { describe, it, expect, beforeEach, vi } from 'vitest'

// Моки внешних зависимостей диспетчера: сетевых вызовов и тостов быть не должно.
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] }),
    getProjectsPage: vi.fn().mockResolvedValue({
      projects: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    }),
    listProcesses: vi.fn().mockResolvedValue([]),
    listProcessesWithBlocking: vi.fn().mockResolvedValue({ runs: [], blocking: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  notifyPendingActionSessions: vi.fn(),
  useNotification: () => ({ notify: vi.fn() }),
}))

import { createDispatcher } from './transportStore'
import { useChatStore } from './chatStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

/** Кадр события шины (WS/SSE): тип с точками + `session_id` канала (родитель). */
function makeEvent(type: string, sessionId: string | undefined, data: Record<string, unknown>): WSEvent {
  return {
    type,
    ...(sessionId ? { session_id: sessionId } : {}),
    data,
  } as WSEvent
}

/** Сводка ребёнка в payload `child.sessionupdated` (форма `serializeSession`). */
function childSummary(childId: string, lastTurn?: { outcome: string; reason?: string; at?: string }) {
  return {
    session: {
      id: childId,
      title: 'Subtask',
      messages: [],
      status: {
        blocked: null,
        ...(lastTurn ? { last_turn: lastTurn } : {}),
      },
    },
  }
}

describe('transportStore dispatcher: durable-исход ребёнка (child.sessionupdated)', () => {
  beforeEach(() => {
    useChatStore.setState({ childLastTurnBySession: {} })
  })

  it('child.sessionupdated кладёт исход ребёнка в карту (ключ — id ребёнка)', () => {
    dispatch(makeEvent('child.sessionupdated', 'parent-1', childSummary('child-1', {
      outcome: 'completed',
      at: '2026-01-01T00:00:00.000Z',
    })))

    expect(useChatStore.getState().childLastTurnBySession['child-1']).toEqual({
      outcome: 'completed',
      at: '2026-01-01T00:00:00.000Z',
    })
    // Ключ родителя не заводится: карта живёт по id ребёнка.
    expect(useChatStore.getState().childLastTurnBySession['parent-1']).toBeUndefined()
  })

  it('без точек в имени события (child.session.updated) — тот же обработчик', () => {
    dispatch(makeEvent('child.session.updated', 'parent-1', childSummary('child-2', {
      outcome: 'error',
      reason: 'provider_error',
      at: '2026-01-02T00:00:00.000Z',
    })))

    expect(useChatStore.getState().childLastTurnBySession['child-2']).toEqual({
      outcome: 'error',
      reason: 'provider_error',
      at: '2026-01-02T00:00:00.000Z',
    })
  })

  it('сводка без last_turn → явный null (исхода нет)', () => {
    dispatch(makeEvent('child.sessionupdated', 'parent-1', childSummary('child-3')))

    expect(useChatStore.getState().childLastTurnBySession['child-3']).toBeNull()
  })

  it('повторная сводка перезаписывает исход (сбой → успешное продолжение)', () => {
    dispatch(makeEvent('child.sessionupdated', 'parent-1', childSummary('child-4', {
      outcome: 'error',
      at: '2026-01-03T00:00:00.000Z',
    })))
    expect(useChatStore.getState().childLastTurnBySession['child-4']?.outcome).toBe('error')

    dispatch(makeEvent('child.sessionupdated', 'parent-1', childSummary('child-4', {
      outcome: 'completed',
      at: '2026-01-03T00:01:00.000Z',
    })))
    expect(useChatStore.getState().childLastTurnBySession['child-4']?.outcome).toBe('completed')
  })

  it('прочие child.*-события карту не трогают', () => {
    dispatch(makeEvent('child.message.added', 'parent-1', {
      child_session_id: 'child-5',
      session_id: 'child-5',
      message: { id: 'm1', role: 'user', content: 'x' },
      index: 0,
    }))

    expect(useChatStore.getState().childLastTurnBySession).toEqual({})
  })

  it('сброс сессии ребёнка убирает его запись из карты', () => {
    dispatch(makeEvent('child.sessionupdated', 'parent-1', childSummary('child-6', {
      outcome: 'error',
      at: '2026-01-04T00:00:00.000Z',
    })))

    useChatStore.getState().clearSession('child-6')

    expect(useChatStore.getState().childLastTurnBySession['child-6']).toBeUndefined()
  })
})
