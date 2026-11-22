/**
 * Политика перечитывания истории сессии (ADR-118 §4).
 *
 * `GET /sessions/:id/messages` на сервере читает **весь** документ сессии
 * (замер: 14 с на истории 3829 сообщений), а UI раньше дёргал его на каждое
 * событие хода: на живой сессии — 113 запросов за 30 минут. Здесь зафиксирован
 * контракт:
 *
 * - промежуточные события хода (`step.finished`, `tool_call.*`, `subagent.*`)
 *   перечитывания **не** вызывают — контент приходит догоном событий;
 * - терминальные события хода (`turn.finished`, терминальный `stream.error`,
 *   `streamended`) перечитывают историю, но **коалесцируются** окном
 *   `HISTORY_REFRESH_MIN_INTERVAL_MS` — пачка даёт один запрос;
 * - точечные пути (`message.deleted`, `session.messages.cleared`) по-прежнему
 *   обновляют ленту;
 * - неудачный запрос не превращается в цикл повторов (одна попытка на окно).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import { synthApi } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import {
  __resetHistoryMergeForTests,
  createDispatcher,
  HISTORY_REFRESH_MIN_INTERVAL_MS,
} from './transportStore'
import { useChatStore, type MessageData } from './chatStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()
const getSessionMessages = vi.mocked(synthApi.getSessionMessages)

const SID = 's1'

function makeEvent(type: string, data: Record<string, unknown>, sessionId = SID): WSEvent {
  return { type, session_id: sessionId, data }
}

/** Дождаться завершения асинхронных веток диспетчера (`void mergeHistory`). */
async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function serverMessage(overrides: Partial<MessageData> = {}): MessageData {
  return {
    index: 1,
    id: 'm1',
    ord: 2,
    turn_id: 't1',
    step_index: 0,
    status: 'completed',
    role: 'assistant',
    content: 'Готово.',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-10-30T00:00:01Z',
    ...overrides,
  }
}

/** Ход открыт (`stream.start`) — «во время идущего хода». */
function startTurn(turnId = 't1'): void {
  dispatch(makeEvent('stream.start', { stream_id: 'st-1', turnId }))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  // Окно коалесинга — модульное состояние: между тестами сбрасываем, иначе
  // соседний тест с тем же id сессии попадёт в окно предыдущего.
  __resetHistoryMergeForTests()
  getSessionMessages.mockResolvedValue({ session_id: SID, messages: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('политика перечитывания истории сессии', () => {
  it('пачка step.finished во время идущего хода не вызывает перечитывания', async () => {
    startTurn()
    // Tool-loop: пять шагов одного хода, у каждого свой `step.finished`.
    for (let i = 0; i < 5; i += 1) {
      const messageId = `m${i + 1}`
      dispatch(makeEvent('step.started', { turnId: 't1', stepIndex: i, messageId }))
      dispatch(makeEvent('part.delta', {
        messageId,
        partId: 'msg:text:0',
        field: 'text',
        delta: `шаг ${i + 1}`,
      }))
      dispatch(makeEvent('step.finished', {
        turnId: 't1',
        stepIndex: i,
        messageId,
        status: 'completed',
      }))
    }

    await flush()

    // Ни одной загрузки истории: контент пришёл догоном событий (`part.delta`).
    expect(getSessionMessages).not.toHaveBeenCalled()
    // А текст шагов в ленте есть — live-части не снимаются на финале шага.
    const messages = useChatStore.getState().messagesBySession[SID] ?? []
    expect(messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    const parts = useChatStore.getState().partsBySession[SID]?.['m3']
    expect(parts?.['msg:text:0']?.text).toBe('шаг 3')
    // Статусы шагов — финальные сразу (индикатор гаснет в момент финала шага).
    expect(messages.every((m) => m.status === 'completed')).toBe(true)
  })

  it('turn.finished вызывает ровно одно перечитывание', async () => {
    startTurn()
    dispatch(makeEvent('step.started', { turnId: 't1', stepIndex: 0, messageId: 'm1' }))
    dispatch(makeEvent('part.delta', {
      messageId: 'm1',
      partId: 'msg:text:0',
      field: 'text',
      delta: 'Готово.',
    }))
    dispatch(makeEvent('step.finished', {
      turnId: 't1',
      stepIndex: 0,
      messageId: 'm1',
      status: 'completed',
    }))
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))

    await flush()

    expect(getSessionMessages).toHaveBeenCalledTimes(1)
    expect(getSessionMessages).toHaveBeenCalledWith(SID, { limit: MESSAGES_PAGE_LIMIT })
    // История свелась с живым состоянием: сообщение шага на месте.
    const messages = useChatStore.getState().messagesBySession[SID] ?? []
    expect(messages.map((m) => m.id)).toEqual(['m1'])
  })

  it('два терминальных события подряд в пределах окна → один запрос', async () => {
    getSessionMessages.mockResolvedValue({ session_id: SID, messages: [serverMessage()] })

    startTurn()
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))
    // Следом — второй терминал того же хода (канал дочерней сессии/legacy).
    dispatch(makeEvent('streamended', { stream_id: 'st-1' }))
    // И ещё один: окно держит пачку целиком.
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))

    await flush()

    expect(getSessionMessages).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messagesBySession[SID]?.map((m) => m.id)).toEqual(['m1'])
  })

  it('после окна следующий терминал перечитывает историю снова', async () => {
    startTurn()
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))
    await flush()
    expect(getSessionMessages).toHaveBeenCalledTimes(1)

    // Часы уходят за окно коалесинга — следующий ход обязан перечитать историю.
    const base = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base + HISTORY_REFRESH_MIN_INTERVAL_MS + 1)
    try {
      startTurn('t2')
      dispatch(makeEvent('turn.finished', { turnId: 't2', status: 'completed' }))
      await flush()
    } finally {
      nowSpy.mockRestore()
    }

    expect(getSessionMessages).toHaveBeenCalledTimes(2)
  })

  it('stream.error: can_retry: true (ретрай запланирован) не перечитывает, can_retry: false — перечитывает', async () => {
    startTurn()
    dispatch(makeEvent('stream.error', {
      stream_id: 'st-1',
      error: 'временная ошибка провайдера',
      error_type: 'provider',
      can_retry: true,
    }))

    await flush()
    // Ход продолжается, ретрай запланирован — история не нужна.
    expect(getSessionMessages).not.toHaveBeenCalled()
    expect(useChatStore.getState().turnBySession[SID]?.status).toBe('streaming')

    dispatch(makeEvent('stream.error', {
      stream_id: 'st-1',
      error: 'окончательная ошибка',
      error_type: 'provider',
      can_retry: false,
    }))

    await flush()
    expect(getSessionMessages).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().turnBySession[SID]?.status).toBe('error')
  })

  it('message.deleted и session.messages.cleared по-прежнему обновляют ленту', async () => {
    const chat = useChatStore.getState()
    chat.upsertMessage(SID, serverMessage({ id: 'm1' }))
    chat.upsertMessage(SID, serverMessage({ id: 'm2', index: 2, ord: 3 }))
    expect(useChatStore.getState().messagesBySession[SID]).toHaveLength(2)

    // Удаление в другом клиенте — по `id`, без загрузки истории.
    dispatch(makeEvent('message.deleted', { message_id: 'm1' }))
    expect(useChatStore.getState().messagesBySession[SID]?.map((m) => m.id)).toEqual(['m2'])
    expect(getSessionMessages).not.toHaveBeenCalled()

    // Очистка истории — авторитетный снимок (`setMessages`), а не мерж:
    // иначе удалённые на сервере сообщения остались бы в ленте.
    getSessionMessages.mockResolvedValue({ session_id: SID, messages: [] })
    dispatch(makeEvent('session.messages.cleared', {}))

    await flush()

    expect(getSessionMessages).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().messagesBySession[SID]).toHaveLength(0)
  })

  it('ошибка запроса не зацикливает перечитывания (одна попытка на окно)', async () => {
    getSessionMessages.mockRejectedValue(new Error('network down'))

    startTurn()
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))
    dispatch(makeEvent('streamended', { stream_id: 'st-1' }))
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))

    await flush()
    // Пачка терминалов = одна попытка: неудача не запускает повтор внутри окна.
    expect(getSessionMessages).toHaveBeenCalledTimes(1)

    // И вторая пачка в том же окне тоже не плодит запросов.
    dispatch(makeEvent('turn.finished', { turnId: 't1', status: 'completed' }))
    await flush()
    expect(getSessionMessages).toHaveBeenCalledTimes(1)
  })
})
