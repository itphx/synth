/**
 * ADR-118 §4: live-подтверждение приёма — адресное `message.accepted`
 * (`messageId`/`mode`/`position`, **без текста и автора**), состояние очереди —
 * `queue.state` (только счётчики). UI адресует строку очереди по `id`
 * (`messageId`), а не по индексу.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { createDispatcher } from './transportStore'
import { useChatStore } from './chatStore'
import { resetChatStore } from './testUtils'
import { synthApi } from '@/lib/api/synthApi'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
})

describe('transportStore: message.accepted → id строки очереди (ADR-118 §4)', () => {
  it('строка заводится по messageId; текста в событии нет (утечка снята)', () => {
    // Содержания в адресном подтверждении нет — у неизвестной строки текст
    // пустой и заполнится из истории при доставке.
    dispatch(makeEvent('message.accepted', 's1', {
      messageId: 'msg-1',
      mode: 'queue',
      position: 2,
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ id: 'msg-1', content: '' })
  })

  it('текст и автор берутся из своей оптимистичной строки по тому же id (дедуп)', () => {
    // Оптимистичную строку создаёт `sendMessage` по ответу `202`.
    useChatStore.getState().upsertPendingMessage('s1', {
      id: 'msg-1',
      content: 'привет',
      agentRole: 'fixer',
    })

    dispatch(makeEvent('message.accepted', 's1', {
      messageId: 'msg-1',
      mode: 'queue',
      position: 2,
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ id: 'msg-1', content: 'привет', agentRole: 'fixer' })
  })

  it('без messageId строка не заводится (обработчики не уйдут по индексу)', () => {
    dispatch(makeEvent('message.accepted', 's1', { mode: 'queue', position: 1 }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending).toHaveLength(0)
  })
})

describe('transportStore: queue.state → счётчики очереди (ADR-118 §4)', () => {
  it('кладёт pendingCount/steerCount без текста и автора', () => {
    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 1 }))

    expect(useChatStore.getState().queueBySession['s1']).toMatchObject({
      pendingCount: 2,
      steerCount: 1,
    })
  })

  it('items задаёт статус строки: starting применяется по id', () => {
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'm1', content: 'первое' },
      { id: 'm2', content: 'второе' },
    ])

    dispatch(makeEvent('queue.state', 's1', {
      pendingCount: 2,
      steerCount: 0,
      items: [{ id: 'm1', status: 'starting' }, { id: 'm2', status: 'queued' }],
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending[0]).toMatchObject({ id: 'm1', status: 'starting' })
    expect(pending[1]).toMatchObject({ id: 'm2', status: 'queued' })
  })

  it('без items все строки считаются queued; мусор в items отбрасывается', () => {
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'm1', content: 'первое', status: 'starting' },
      { id: 'm2', content: 'второе' },
    ])

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0, items: [{}, null, 'm9'] }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending[0]?.status).toBe('queued')
    expect(pending[1]?.status).toBe('queued')
  })

  it('неизвестный id не заводит строку (тексты — только из API)', () => {
    useChatStore.getState().setPendingMessages('s1', [{ id: 'm1', content: 'первое' }])

    dispatch(makeEvent('queue.state', 's1', { items: [{ id: 'm-unknown', status: 'starting' }] }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ id: 'm1', status: 'queued' })
  })
})

/**
 * ADR-118 §4: состав панели очереди — по `queue_status` с сервера, а не по
 * позиции в массиве.
 *
 * Регрессия (репорт владельца, сессия mx4ymk92): `pending.slice(1)` отбрасывал
 * **реальную** строку, когда in-flight сообщения не было в `pending_messages`
 * (восстановлено после рестарта) или оно стояло не первым (перестановка
 * очереди). При единственном сообщении панель исчезала целиком.
 */
describe('transportStore: состав панели очереди — по queue_status (ADR-118 §4)', () => {
  function mockSession(pending: Array<Record<string, unknown>>): void {
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: 's1',
      messages: [],
      pending_messages: pending,
      pending_count: pending.length,
    } as never)
  }

  it('in-flight элемент не показывается, остальные — показываются', async () => {
    mockSession([
      { id: 'm1', content: 'в работе', queue_status: 'starting' },
      { id: 'm2', content: 'ждёт', queue_status: 'queued' },
    ])

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0 }))

    await vi.waitFor(() => {
      const pending = useChatStore.getState().pendingBySession['s1'] ?? []
      expect(pending.map((p) => p.id)).toEqual(['m2'])
    })
    expect(useChatStore.getState().startingBySession['s1']).toBe('m1')
  })

  it('in-flight нет в очереди — показываются все строки (позиционный срез терял первую)', async () => {
    mockSession([{ id: 'm2', content: 'ждёт', queue_status: 'queued' }])

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 1, steerCount: 0 }))

    await vi.waitFor(() => {
      const pending = useChatStore.getState().pendingBySession['s1'] ?? []
      expect(pending.map((p) => p.id)).toEqual(['m2'])
    })
    expect(useChatStore.getState().startingBySession['s1']).toBeNull()
  })

  it('очередь переставлена: in-flight не первый — показываются остальные', async () => {
    mockSession([
      { id: 'm2', content: 'ждёт', queue_status: 'queued' },
      { id: 'm1', content: 'в работе', queue_status: 'starting' },
    ])

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0 }))

    await vi.waitFor(() => {
      const pending = useChatStore.getState().pendingBySession['s1'] ?? []
      expect(pending.map((p) => p.id)).toEqual(['m2'])
    })
    expect(useChatStore.getState().startingBySession['s1']).toBe('m1')
  })
})
