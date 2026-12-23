/**
 * Регрессия (репорт владельца): панель очереди («В очереди: 1») висела весь
 * ход, хотя сообщение уже взято в работу.
 *
 * Причина — гонка сверки состава: `message.accepted` (ядро всегда шлёт
 * `mode: 'queue'`) заводил строку и запускал `GET /sessions/:id`; процессор
 * забирал сообщение (`stream.start` + `queue.state(starting)`), а устаревший
 * ответ GET (снимок «до захвата», `queue_status: 'queued'`) воскрешал строку.
 * Маркер `startingBySession` жил только из DTO и стирался живыми событиями,
 * поэтому `splitQueueRows(pending, startingBySession[sid])` не срабатывал.
 *
 * Здесь же — инварианты маркера: живой `queue.state`/`stream.start` его ставят,
 * сверка его сохраняет, терминал хода сбрасывает, а `message.accepted` для
 * реплики, уже показанной в ленте, строку очереди не заводит.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn(),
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
import { reconcileQueueFromApi } from './transport/queue'
import { synthApi } from '@/lib/api/synthApi'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

function rowIds(sid: string): Array<string | undefined> {
  return (useChatStore.getState().pendingBySession[sid] ?? []).map((row) => row.id)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
})

describe('гонка сверки очереди после stream.start', () => {
  it('устаревший снимок (queued) после stream.start + queue.state(starting) не воскрешает строку', async () => {
    const sid = 's1'
    let resolveGet!: (v: unknown) => void
    const getPromise = new Promise((res) => { resolveGet = res })
    vi.mocked(synthApi.getSession).mockReturnValue(getPromise as never)

    // 1. message.accepted (mode=queue) — как при первом сообщении в idle-сессии.
    dispatch(makeEvent('message.accepted', sid, { messageId: 'm1', mode: 'queue', position: 1 }))
    // 2. queue.state (queued) — пришёл сразу после постановки в очередь.
    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 1,
      steerCount: 0,
      items: [{ id: 'm1', streamId: 'm1', status: 'queued' }],
    }))
    expect(rowIds(sid)).toEqual(['m1'])
    // 3. элемент взят в работу: stream.start снимает строку и ставит маркер.
    dispatch(makeEvent('stream.start', sid, { stream_id: 'm1', messageId: 'm1' }))
    expect(rowIds(sid)).toEqual([])
    // 4. queue.state (starting) — элемент «в работе».
    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 1,
      steerCount: 0,
      items: [{ id: 'm1', streamId: 'm1', status: 'starting' }],
    }))
    // 5. Приходит устаревший ответ GET (снимок ДО claim'а): queue_status queued.
    resolveGet({
      id: sid,
      messages: [],
      pending_messages: [
        { id: 'm1', content: 'привет', queue_status: 'queued', metadata: { stream_id: 'm1' } },
      ],
    })
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))

    // Строки нет (идёт активный ход), маркер «в работе» пережил сверку.
    expect(rowIds(sid)).toEqual([])
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')
  })

  it('queue.state: starting ставит маркер и снимает строку; без starting (или synthetic) — сбрасывает', () => {
    const sid = 's2'
    vi.mocked(synthApi.getSession).mockResolvedValue({ id: sid, messages: [] } as never)
    useChatStore.getState().setPendingMessages(sid, [
      { id: 'm1', content: 'первое' },
      { id: 'm2', content: 'второе' },
    ])

    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 2,
      steerCount: 0,
      items: [{ id: 'm1', status: 'starting' }, { id: 'm2', status: 'queued' }],
    }))
    expect(rowIds(sid)).toEqual(['m2'])
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')

    // Без starting-элемента маркер сбрасывается.
    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 1,
      steerCount: 0,
      items: [{ id: 'm2', status: 'queued' }],
    }))
    expect(useChatStore.getState().startingBySession[sid]).toBeNull()

    // Синтетический starting (живой стрим без сообщения в очереди) маркер не ставит.
    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 2,
      steerCount: 0,
      items: [
        { id: 'stream-live', streamId: 'stream-live', status: 'starting', synthetic: true },
        { id: 'm2', status: 'queued' },
      ],
    }))
    expect(useChatStore.getState().startingBySession[sid]).toBeNull()
  })

  it('stream.start: по найденной строке ставит маркер, без строки (восстановленное) — не ставит', () => {
    const sid = 's3'
    useChatStore.getState().setPendingMessages(sid, [
      { id: 'm1', streamId: 'stream-1', content: 'первое' },
      { id: 'm2', streamId: 'stream-2', content: 'второе' },
    ])
    useChatStore.getState().updateQueueCount(sid, 2)

    dispatch(makeEvent('stream.start', sid, { messageId: 'm1', stream_id: 'stream-1' }))
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')
    expect(rowIds(sid)).toEqual(['m2'])

    // Восстановленное после рестарта сообщение: строки в `pendingMessages` нет —
    // маркер не ставим (иначе реордер подставил бы чужой id и получил 409).
    const restored = 's3-restored'
    dispatch(makeEvent('stream.start', restored, { messageId: 'm-restored', stream_id: 'stream-r' }))
    expect(useChatStore.getState().startingBySession[restored] ?? null).toBeNull()
  })

  it('message.accepted (mode queue) для реплики в ленте не заводит строку и не дёргает getSession', () => {
    const sid = 's4'
    useChatStore.getState().upsertMessage(sid, {
      index: 0,
      id: 'm1',
      role: 'user',
      content: 'привет',
      disabled: false,
      pinned: false,
      hidden: false,
      created_at: '2026-12-13T00:00:00Z',
    })

    dispatch(makeEvent('message.accepted', sid, { messageId: 'm1', mode: 'queue', position: 1 }))

    expect(rowIds(sid)).toEqual([])
    expect(vi.mocked(synthApi.getSession)).not.toHaveBeenCalled()
  })

  it('finishTurn сбрасывает маркер; устаревший снимок после терминала его не возвращает', async () => {
    const sid = 's5'
    useChatStore.getState().setQueueRows(sid, [], 'm1')
    useChatStore.getState().startTurn(sid, { turnId: 't1', streamId: 'm1', status: 'streaming' })
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')

    useChatStore.getState().finishTurn(sid, 't1', 'completed')
    expect(useChatStore.getState().startingBySession[sid]).toBeNull()

    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      current_stream: { stream_id: 'm1' },
      pending_messages: [{ id: 'm1', content: 'в работе', queue_status: 'starting' }],
    } as never)

    await expect(reconcileQueueFromApi(sid)).resolves.toBe(true)
    expect(useChatStore.getState().startingBySession[sid]).toBeNull()
    expect(rowIds(sid)).toEqual([])
  })

  it('снимок с starting принимается только для живого хода с тем же потоком', async () => {
    const sid = 's6'
    useChatStore.getState().startTurn(sid, { turnId: 't1', streamId: 'stream-1', status: 'streaming' })
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      current_stream: { stream_id: 'stream-1' },
      pending_messages: [{ id: 'm1', content: 'в работе', queue_status: 'starting' }],
    } as never)
    await expect(reconcileQueueFromApi(sid)).resolves.toBe(true)
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')

    // Чужой поток в снимке — маркер не принимаем (сохраняем известный).
    const foreign = 's6-foreign'
    useChatStore.getState().startTurn(foreign, { turnId: 't2', streamId: 'stream-2', status: 'streaming' })
    useChatStore.getState().setQueueRows(foreign, [], 'm-old')
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: foreign,
      messages: [],
      current_stream: { stream_id: 'stream-other' },
      pending_messages: [{ id: 'm-new', content: 'в работе', queue_status: 'starting' }],
    } as never)
    await expect(reconcileQueueFromApi(foreign)).resolves.toBe(true)
    expect(useChatStore.getState().startingBySession[foreign]).toBe('m-old')
  })

  it('upsertPendingMessage/addPendingMessage не заводят строку для id, известного как «в работе»', () => {
    const sid = 's7'
    useChatStore.getState().setQueueRows(sid, [], 'm1')

    useChatStore.getState().upsertPendingMessage(sid, { id: 'm1', content: 'поздний 202' })
    useChatStore.getState().addPendingMessage(sid, { id: 'm1', content: 'поздний 202' })

    expect(rowIds(sid)).toEqual([])
  })
})
