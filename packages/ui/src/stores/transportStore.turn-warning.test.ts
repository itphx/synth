/**
 * Событие `turn.warning` (мягкий гейт «утверждает действие без tool-вызовов»)
 * доходит до стора и живёт по `turn_id`: блок хода рисует нейтральную пометку.
 *
 * Контракт:
 * - `kind` кладётся в `turnWarningsBySession[sessionId][turnId]`;
 * - повторная доставка того же `kind` дубля не даёт (идемпотентность шины);
 * - событие без `kind` игнорируется (не создаёт пустых пометок);
 * - без `turnId` в payload берётся активный ход сессии.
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

import { createDispatcher } from './transportStore'
import { useChatStore, type MessageData } from './chatStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()
const SID = 's1'

function makeEvent(type: string, data: Record<string, unknown>, sessionId = SID): WSEvent {
  return { type, session_id: sessionId, data }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
})

describe('turn.warning → пометка хода в сторе', () => {
  it('kind попадает в turnWarningsBySession по turn_id', () => {
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))

    expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
      t1: ['no-action-after-error'],
    })
  })

  it('повторная доставка того же kind не дублируется', () => {
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))

    expect(useChatStore.getState().turnWarningsBySession[SID]?.['t1']).toEqual([
      'no-action-after-error',
    ])
  })

  it('событие без kind игнорируется (пустых пометок не создаём)', () => {
    dispatch(makeEvent('turn.warning', { turnId: 't1' }))

    expect(useChatStore.getState().turnWarningsBySession[SID]).toBeUndefined()
  })

  it('без turnId в payload берётся активный ход сессии', () => {
    useChatStore.getState().startTurn(SID, { turnId: 't-active', status: 'streaming' })

    dispatch(makeEvent('turn.warning', { kind: 'no-action-after-error' }))

    expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
      't-active': ['no-action-after-error'],
    })
  })

  it('пометки разных ходов не смешиваются', () => {
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    dispatch(makeEvent('turn.warning', { turnId: 't2', kind: 'no-action-after-error' }))

    expect(Object.keys(useChatStore.getState().turnWarningsBySession[SID] ?? {}).sort()).toEqual([
      't1',
      't2',
    ])
  })
})

/**
 * Снятие пометок: пометка относится к **ходу**, а не к сообщению, поэтому её
 * надо убирать вместе с ходом — иначе после очистки/удаления истории плашка
 * «модель утверждала действие» висит на ходе, которого в ленте нет.
 */
function message(id: string, index: number, turnId = 't1'): MessageData {
  return {
    index,
    id,
    role: 'assistant',
    content: id,
    ord: index + 1,
    turn_id: turnId,
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2024-01-01T00:00:00.000Z',
  }
}

describe('turn.warning → пометка снимается вместе с историей', () => {
  it('очистка истории (`session.messages.cleared`) → пометок не остаётся', async () => {
    useChatStore.getState().setMessages(SID, [message('m-1', 0, 't1')])
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    expect(useChatStore.getState().turnWarningsBySession[SID]).toBeDefined()

    // Снимок после очистки — пустая история (мок `getSessionMessages`).
    dispatch(makeEvent('session.messages.cleared', {}))
    await vi.waitFor(() => {
      expect(useChatStore.getState().turnWarningsBySession[SID]).toBeUndefined()
    })
  })

  it('частичная очистка: пометки ходов, оставшихся в ленте, сохраняются', async () => {
    useChatStore.getState().setMessages(SID, [message('m-1', 0, 't1'), message('m-2', 1, 't2')])
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    dispatch(makeEvent('turn.warning', { turnId: 't2', kind: 'no-action-after-error' }))

    const { synthApi } = await import('@/lib/api/synthApi')
    vi.mocked(synthApi.getSessionMessages).mockResolvedValueOnce({
      session_id: SID,
      messages: [message('m-2', 1, 't2')],
    } as never)
    dispatch(makeEvent('session.messages.cleared', {}))

    await vi.waitFor(() => {
      expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
        t2: ['no-action-after-error'],
      })
    })
  })

  it('удаление последнего сообщения хода (`message.deleted`) → пометка хода снимается', () => {
    useChatStore.getState().setMessages(SID, [message('m-1', 0, 't1'), message('m-2', 1, 't2')])
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    dispatch(makeEvent('turn.warning', { turnId: 't2', kind: 'no-action-after-error' }))

    dispatch(makeEvent('message.deleted', { message_id: 'm-1' }))

    // Ход t1 остался без сообщений — пометка снята; у t2 сообщение на месте.
    expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
      t2: ['no-action-after-error'],
    })
  })

  it('удаление одного из сообщений хода пометку не снимает (ход ещё в ленте)', () => {
    useChatStore.getState().setMessages(SID, [
      message('m-1', 0, 't1'),
      message('m-2', 1, 't1'),
    ])
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))

    dispatch(makeEvent('message.deleted', { message_id: 'm-1' }))

    expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
      t1: ['no-action-after-error'],
    })
  })

  it('пометка живого хода остаётся, даже если его сообщений в ленте ещё нет', () => {
    // Живой ход: пометка может прийти раньше, чем его сообщения доедут в ленту.
    useChatStore.getState().startTurn(SID, { turnId: 't-live', status: 'streaming' })
    useChatStore.getState().setMessages(SID, [message('m-1', 0, 't1')])
    dispatch(makeEvent('turn.warning', { turnId: 't1', kind: 'no-action-after-error' }))
    dispatch(makeEvent('turn.warning', { turnId: 't-live', kind: 'no-action-after-error' }))

    dispatch(makeEvent('message.deleted', { message_id: 'm-1' }))

    // Снят только ход t1 (сообщений не осталось); живой t-live не тронут.
    expect(useChatStore.getState().turnWarningsBySession[SID]).toEqual({
      't-live': ['no-action-after-error'],
    })
  })
})
