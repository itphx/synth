/**
 * ADR-118 §2/§4: `ord` шага приходит **событием** `step.finished`.
 *
 * Инцидент (живой инстанс, сессия `mwzz4cie`): сообщение, отправленное «в
 * разрыв» (steer), получило настоящий `ord = 725` при материализации
 * (`message.delivered`), а шаги хода жили **без `ord`** — история
 * перечитывается только на терминале хода, а ход шёл минутами. Компаратор
 * поднимал вклинивание над всеми шагами хода.
 *
 * Лечение: ядро сообщает `ord` сохранённой записи шага в `step.finished`
 * (`StepFinishedPayload.ord`) — клиент ставит шаг на его место сразу, без
 * `GET /messages`. Страховка — компаратор (`compareMessagesByOrd`): при `ord`
 * только у одной стороны время сначала **сравнивается** (клиентские часы шага
 * и клиентские часы оптимистичной вставки — одни и те же), и лишь когда
 * сравнить нельзя, незаписанная сторона считается новее.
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

import { __resetHistoryMergeForTests, createDispatcher } from './transportStore'
import { useChatStore, sortMessagesByOrd, type MessageData } from './chatStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()
const SID = 's1'

function makeEvent(type: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: SID, data }
}

/** Каркас сообщения ленты (ADR-118: `ord` — место, `index` — позиция в массиве). */
function msg(partial: Partial<MessageData> & { id: string; index: number }): MessageData {
  return {
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-28T00:00:00Z',
    ...partial,
  }
}

/** Шаг хода, живущий без `ord` (клиентское время — часы одной машины). */
function liveStep(id: string, index: number, at: string, partial: Partial<MessageData> = {}): MessageData {
  return msg({ id, index, ord: null, status: 'completed', created_at: at, time_origin: 'client', ...partial })
}

/** Реплика, материализованная внутри хода: настоящий `ord`, оптимистичная вставка. */
function materializedUser(id: string, index: number, ord: number, at: string): MessageData {
  return msg({ id, index, role: 'user', ord, status: 'completed', created_at: at, time_origin: 'client' })
}

const ids = (): Array<string | undefined> =>
  (useChatStore.getState().messagesBySession[SID] ?? []).map((m) => m.id)

beforeEach(() => {
  resetChatStore()
  __resetHistoryMergeForTests()
})

describe('transportStore: `ord` шага в step.finished (ADR-118 §2)', () => {
  it('step.finished с ord ставит ord сообщению шага и пересортировывает ленту', () => {
    // Шаг создан `step.started`/`part.delta` — без `ord`, клиентское время
    // *позже* вклинивания: до события место шага в истории неизвестно.
    useChatStore.getState().setMessages(SID, [
      msg({ id: 'user-664', index: 0, role: 'user', ord: 664, created_at: '2026-11-28T18:53:59Z', time_origin: 'client' }),
      materializedUser('inject-725', 1, 725, '2026-11-28T18:59:13Z'),
      liveStep('step-665', 2, '2026-11-28T19:00:00Z'),
    ])
    expect(ids()).toEqual(['user-664', 'inject-725', 'step-665'])

    dispatch(makeEvent('step.finished', {
      turnId: 't1',
      stepIndex: 0,
      messageId: 'step-665',
      status: 'completed',
      ord: 665,
    }))

    const store = useChatStore.getState()
    const step = store.messagesBySession[SID]!.find((m) => m.id === 'step-665')!
    expect(step.ord).toBe(665)
    // Место шага — по `ord` (665 < 725): выше вклинивания, как на сервере.
    expect(ids()).toEqual(['user-664', 'step-665', 'inject-725'])
  })

  it('без ord в payload поведение прежнее: `ord` шага остаётся null', () => {
    useChatStore.getState().setMessages(SID, [
      msg({ id: 'user-664', index: 0, role: 'user', ord: 664, created_at: '2026-11-28T18:53:59Z', time_origin: 'client' }),
      liveStep('step-665', 1, '2026-11-28T19:00:00Z'),
    ])

    dispatch(makeEvent('step.finished', {
      turnId: 't1',
      stepIndex: 0,
      messageId: 'step-665',
      status: 'completed',
    }))

    expect(useChatStore.getState().messagesBySession[SID]!.find((m) => m.id === 'step-665')!.ord).toBeNull()
    expect(ids()).toEqual(['user-664', 'step-665'])
  })

  it('регресс инцидента: шаги хода выше вклинивания, после ord — вклинивание остаётся между 725 и 726', () => {
    // Серверный порядок (живой инстанс): ord 664 user, 665…724 шаги хода,
    // 725 — вклинивание, 726… — шаги после него.
    useChatStore.getState().setMessages(SID, [
      msg({ id: 'user-664', index: 0, role: 'user', ord: 664, created_at: '2026-11-28T18:53:59Z', time_origin: 'client' }),
      liveStep('step-665', 1, '2026-11-28T18:54:10Z'),
      liveStep('step-700', 2, '2026-11-28T18:56:00Z'),
      materializedUser('inject-725', 3, 725, '2026-11-28T18:59:13Z'),
      // Шаг, начатый уже после вклинивания, — `ord` тоже ещё не пришёл.
      liveStep('step-726', 4, '2026-11-28T19:05:00Z'),
    ])

    // До событий: шаги без `ord`, но их клиентское время раньше вклинивания —
    // они **выше** него (страховка компаратора), хотя шаг после вклинивания
    // стоит по времени ниже.
    expect(ids()).toEqual(['user-664', 'step-665', 'step-700', 'inject-725', 'step-726'])

    dispatch(makeEvent('step.finished', { turnId: 't1', stepIndex: 0, messageId: 'step-665', status: 'completed', ord: 665 }))
    dispatch(makeEvent('step.finished', { turnId: 't1', stepIndex: 1, messageId: 'step-700', status: 'completed', ord: 700 }))
    dispatch(makeEvent('step.finished', { turnId: 't1', stepIndex: 2, messageId: 'step-726', status: 'completed', ord: 726 }))

    // Порядок — серверный: 664 → 665 → 700 → 725 (вклинивание) → 726.
    expect(ids()).toEqual(['user-664', 'step-665', 'step-700', 'inject-725', 'step-726'])
    const list = useChatStore.getState().messagesBySession[SID]!
    expect(list.map((m) => m.ord)).toEqual([664, 665, 700, 725, 726])
  })
})

describe('компаратор: `ord` только у одной стороны (страховка)', () => {
  it('вклинивание (ord 725, клиентское 18:59) vs шаг без ord (клиентское 18:56) — шаг выше', () => {
    const inject = materializedUser('inject-725', 1, 725, '2026-11-28T18:59:13Z')
    const step = liveStep('step-open', 2, '2026-11-28T18:56:00Z')

    expect(sortMessagesByOrd([inject, step]).map((m) => m.id)).toEqual(['step-open', 'inject-725'])
    expect(sortMessagesByOrd([step, inject]).map((m) => m.id)).toEqual(['step-open', 'inject-725'])
  })

  it('вклинивание (ord 725, клиентское 18:59) vs шаг без ord (клиентское 19:05) — вклинивание выше', () => {
    const inject = materializedUser('inject-725', 1, 725, '2026-11-28T18:59:13Z')
    const step = liveStep('step-later', 2, '2026-11-28T19:05:00Z')

    expect(sortMessagesByOrd([step, inject]).map((m) => m.id)).toEqual(['inject-725', 'step-later'])
  })

  it('время разного происхождения не сравнивается: незаписанная сторона новее', () => {
    // Серверное время записанной записи и клиентское время шага — разные часы.
    const saved = msg({
      id: 'saved',
      index: 0,
      role: 'user',
      ord: 725,
      created_at: '2026-11-28T10:00:00Z',
      time_origin: 'server',
    })
    const step = liveStep('step-open', 1, '2026-11-28T09:00:00Z')

    expect(sortMessagesByOrd([step, saved]).map((m) => m.id)).toEqual(['saved', 'step-open'])
  })
})
