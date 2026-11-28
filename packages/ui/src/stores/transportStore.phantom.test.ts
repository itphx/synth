/**
 * Фантомы ленты: запись шага, созданная на клиенте из live-событий
 * (`step.started`/`part.delta` → `ensureLiveMessage`), которую сервер в историю
 * так и не записал (`ord == null`).
 *
 * Снимок истории — источник истины по **составу** ленты (ADR-118 §4/§7), но
 * прежнее правило удаления требовало `ord != null` — фантом не удалялся никогда
 * и жил в ленте до перезагрузки страницы. Уборка сделана семантически
 * (`isPhantomStepMessage`): происхождение времени, отсутствие `ord`,
 * роль шага, отсутствие в снимке, не-живой сегмент и не-вклинивание.
 * Эвристик по времени/количеству нет.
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

import { mergeServerMessages } from './transportStore'
import { useChatStore, type MessageData } from './chatStore'
import { resetChatStore } from './testUtils'

const SID = 's1'

function message(overrides: Partial<MessageData> & { index: number; id: string }): MessageData {
  return {
    role: 'assistant',
    content: '',
    ord: null,
    turn_id: null,
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-28T00:00:00.000Z',
    ...overrides,
  }
}

function ids(messages: MessageData[]): string[] {
  return messages.map((m) => m.id ?? `index:${m.index}`)
}

beforeEach(() => {
  resetChatStore()
})

describe('mergeServerMessages: фантом — локальная запись шага, которую сервер не подтвердил', () => {
  it('фантом шага удаляется из ленты, когда ход не активен', () => {
    // Прямая ситуация бага: `step.started`/`part.delta` дошли, а персиста шага
    // не случилось (записи в истории нет, `ord` не выдан). Ход уже закрыт —
    // удалять по снимку нужно именно такую запись, иначе она живёт до
    // перезагрузки страницы. Статус `streaming` — худший вариант: сегмент
    // «печатается», хотя сервер о нём не знает.
    const user = message({ index: 0, id: 'm-user', role: 'user', content: 'привет', ord: 1 })
    const phantom = message({
      index: 1,
      id: 'm-phantom',
      content: 'шаг без персиста',
      status: 'streaming',
      ord: null,
      turn_id: 'turn-1',
      time_origin: 'client',
    })
    useChatStore.getState().setMessages(SID, [user, phantom])

    mergeServerMessages(SID, [{ ...user }])

    expect(ids(useChatStore.getState().messagesBySession[SID] ?? [])).toEqual(['m-user'])
  })

  it('живой сегмент активного хода сохраняется, даже если его нет в снимке', () => {
    // Персист живого шага отстаёт (троттлинг/гонка) — правило фантома его не
    // трогает: id совпадает с `turnBySession[sid].messageId`.
    const live = message({
      index: 0,
      id: 'm-live-step',
      content: 'печатается',
      status: 'streaming',
      ord: null,
      turn_id: 'turn-1',
      time_origin: 'client',
    })
    useChatStore.getState().setMessages(SID, [live])
    useChatStore.getState().startTurn(SID, {
      turnId: 'turn-1',
      messageId: 'm-live-step',
      status: 'streaming',
    })

    mergeServerMessages(SID, [])

    expect(ids(useChatStore.getState().messagesBySession[SID] ?? [])).toEqual(['m-live-step'])
  })

  it('оптимистичная реплика пользователя не удаляется (её подтверждает message.delivered)', () => {
    // `role: 'user'` исключена из правила фантома намеренно: реплика
    // отправляется до материализации на сервере, снимок мог быть снят раньше —
    // удаление «съело» бы только что отправленный текст.
    const optimistic = message({
      index: 0,
      id: 'm-user-optimistic',
      role: 'user',
      content: 'только что отправлено',
      ord: null,
      status: 'completed',
      time_origin: 'client',
    })
    useChatStore.getState().setMessages(SID, [optimistic])

    mergeServerMessages(SID, [])

    expect(ids(useChatStore.getState().messagesBySession[SID] ?? [])).toEqual(['m-user-optimistic'])
  })

  it('запись из снимка с локальным ord: null не удаляется, а мержится и получает серверные ord/время', () => {
    const local = message({
      index: 0,
      id: 'm-step',
      content: 'частичный текст',
      status: 'streaming',
      ord: null,
      turn_id: 'turn-1',
      time_origin: 'client',
      created_at: '2026-11-28T00:00:00.000Z',
    })
    useChatStore.getState().setMessages(SID, [local])

    mergeServerMessages(SID, [
      message({
        index: 0,
        id: 'm-step',
        content: 'финальный текст',
        status: 'completed',
        ord: 5,
        turn_id: 'turn-1',
        created_at: '2026-11-28T07:42:47.000Z',
        timestamp: '2026-11-28T07:42:47.000Z',
      }),
    ])

    const merged = useChatStore.getState().messagesBySession[SID] ?? []
    expect(ids(merged)).toEqual(['m-step'])
    // Серверная запись — источник истины: `ord` из снимка, происхождение
    // времени серверное (сравнивать клиентское с серверным нельзя).
    expect(merged[0]!.ord).toBe(5)
    expect(merged[0]!.time_origin).toBe('server')
    expect(merged[0]!.created_at).toBe('2026-11-28T07:42:47.000Z')
  })

  it('вклинивание (steerPending) не удаляется этим правилом', () => {
    // У вклиниваний свой жизненный цикл (`message.delivered`/`steer.dropped`),
    // снимок истории о них не знает. Роль — `assistant`, чтобы проверялось
    // именно условие `steerPending`, а не исключение пользовательских реплик.
    const steer = message({
      index: 0,
      id: 'm-steer',
      role: 'assistant',
      content: 'вклинивание',
      ord: null,
      status: 'completed',
      time_origin: 'client',
      steerPending: true,
    })
    useChatStore.getState().setMessages(SID, [steer])

    mergeServerMessages(SID, [])

    expect(ids(useChatStore.getState().messagesBySession[SID] ?? [])).toEqual(['m-steer'])
  })

  it('регресс: запись с ord, удалённая на сервере, по-прежнему исчезает из ленты', () => {
    // Синхронизация удалений между клиентами (инвариант 27) не ослаблена:
    // удалённое сообщение имеет `ord` меньше максимального в снимке.
    const first = message({ index: 0, id: 'm-first', role: 'user', content: 'первое', ord: 1 })
    const deleted = message({ index: 1, id: 'm-deleted', content: 'удалено', ord: 2 })
    const last = message({ index: 2, id: 'm-last', content: 'последнее', ord: 3 })
    useChatStore.getState().setMessages(SID, [first, deleted, last])

    mergeServerMessages(SID, [first, last])

    expect(ids(useChatStore.getState().messagesBySession[SID] ?? [])).toEqual(['m-first', 'm-last'])
  })
})
