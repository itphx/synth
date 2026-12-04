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

  it('без items статусы строк не понижаются: состав уточняет DTO, а не догадка', () => {
    // Старое ядро `items` не присылает вовсе, новый `starting` строки — не
    // повод перекрашивать её в «В очереди»: понижение — это шум на кадр
    // (мини-версия дефекта). Снятие/раскраска — дело сверки состава.
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'm1', content: 'первое', status: 'starting' },
      { id: 'm2', content: 'второе' },
    ])
    // Серверные счётчики уже известны клиенту — сам по себе этот кадр счётчики не меняет.
    useChatStore.getState().setQueueCounts('s1', 2, 0)

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0 }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending.map((p) => p.id)).toEqual(['m1', 'm2'])
    expect(pending[0]?.status).toBe('starting')
    expect(pending[1]?.status).toBe('queued')
    expect(vi.mocked(synthApi.getSession)).not.toHaveBeenCalled()
  })

  it('мусор в items отбрасывается: строки не заводятся и не перекрашиваются', () => {
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'm1', content: 'первое' },
      { id: 'm2', content: 'второе' },
    ])

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0, items: [{}, null, 'm9'] }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending.map((p) => p.id)).toEqual(['m1', 'm2'])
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

  /**
   * Регрессия (репорт владельца): у элемента очереди **два** идентификатора.
   * `id` — элемент очереди (`Message.id`, как `pending_messages[].id` — по нему
   * UI хранит строку панели), `streamId` — поток (`metadata.stream_id`).
   * Совпадают они только у реплики, принятой по HTTP; у отчёта фонового
   * саб-агента (`background_run_result`) `stream_id` выдаёт
   * `enqueueUserMessage` через `generateStreamId()` — и он другой.
   *
   * Пока ядро отдавало в `items[].id` именно `stream_id`, строка панели статус
   * не находила и выполняемое сообщение висело «В очереди» весь длинный ход.
   */
  it('id ≠ streamId (уведомление саб-агента): строка получает starting и уходит из «В очереди»', () => {
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'msg-notify', content: 'отчёт саб-агента' },
    ])
    useChatStore.getState().updateQueueCount('s1', 1)

    dispatch(makeEvent('queue.state', 's1', {
      pendingCount: 1,
      steerCount: 0,
      items: [{ id: 'msg-notify', streamId: 'stream-42', status: 'starting' }],
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ id: 'msg-notify', status: 'starting' })
  })

  it('claim сообщения не понижает строку: `starting` без совпадения остаётся `starting`', () => {
    // В момент claim сообщение уходит из `pendingMessages`, а синтетический
    // элемент приходит с `id` = `streamId` — строки с таким id нет. Понижение
    // `starting → queued` мигало бы «В очереди» на каждый такой кадр.
    useChatStore.getState().setPendingMessages('s1', [
      { id: 'msg-notify', content: 'отчёт саб-агента', status: 'starting' },
    ])
    useChatStore.getState().updateQueueCount('s1', 1)

    dispatch(makeEvent('queue.state', 's1', {
      pendingCount: 1,
      steerCount: 0,
      items: [{ id: 'stream-42', streamId: 'stream-42', status: 'starting' }],
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending[0]).toMatchObject({ id: 'msg-notify', status: 'starting' })
  })

  it('синтетический starting (id = streamId, строки нет) не трогает и не снимает чужие строки', async () => {
    const sid = 's-synthetic'
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      pending_messages: [{ id: 'm2', content: 'ждёт', queue_status: 'queued' }],
    } as never)
    useChatStore.getState().setPendingMessages(sid, [{ id: 'm2', content: 'ждёт' }])
    useChatStore.getState().updateQueueCount(sid, 1)
    useChatStore.getState().setQueueCounts(sid, 2, 0)

    dispatch(makeEvent('queue.state', sid, {
      pendingCount: 2,
      steerCount: 0,
      items: [
        { id: 'stream-live', streamId: 'stream-live', status: 'starting' },
        { id: 'm2', streamId: 'stream-2', status: 'queued' },
      ],
    }))

    // Строка `m2` ни перекрашена, ни снята: синтетический элемент адресует
    // поток, а не строку панели.
    const pending = useChatStore.getState().pendingBySession[sid] ?? []
    expect(pending.map((p) => p.id)).toEqual(['m2'])
    expect(pending[0]).toMatchObject({ id: 'm2', status: 'queued' })
    // Состав при этом сверяется (локально «в работе» никого нет) и остаётся тем же.
    await vi.waitFor(() => {
      expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
    })
    expect(useChatStore.getState().pendingBySession[sid]?.map((p) => p.id)).toEqual(['m2'])
    expect(useChatStore.getState().startingBySession[sid]).toBeNull()
  })

  /**
   * Защита от залипания состава: переход `queued → starting` счётчики **не**
   * меняет (`pendingCount` считает и in-flight элемент), поэтому состав панели
   * перечитывается ещё и при расхождении наборов id. Повторный `queue.state` с
   * тем же набором второй запрос не запускает — иначе получился бы шторм
   * `GET /sessions/:id` на каждом событии.
   */
  it('расхождение набора id перечитывает состав; повтор того же набора — без запроса', async () => {
    function mockSession(pending: Array<Record<string, unknown>>): void {
      vi.mocked(synthApi.getSession).mockResolvedValue({
        id: 's1',
        messages: [],
        pending_messages: pending,
        pending_count: pending.length,
      } as never)
    }
    mockSession([{ id: 'm2', content: 'ждёт', queue_status: 'queued' }])
    useChatStore.getState().setPendingMessages('s1', [{ id: 'm2', content: 'ждёт' }])
    useChatStore.getState().updateQueueCount('s1', 1)
    // Серверные счётчики уже известны клиенту — значит сам по себе этот
    // `queue.state` счётчики не меняет (как при взятии сообщения в работу).
    useChatStore.getState().setQueueCounts('s1', 2, 0)

    const items = [
      { id: 'stream-live', streamId: 'stream-live', status: 'starting' },
      { id: 'm2', streamId: 's2', status: 'queued' },
    ]

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0, items }))
    await vi.waitFor(() => {
      expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
    })

    // Тот же набор повторно (догон/дубль события) — новых запросов нет.
    dispatch(makeEvent('queue.state', 's1', { pendingCount: 2, steerCount: 0, items }))
    await Promise.resolve()
    expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
  })

  /**
   * Антишторм — не «запомнили набор навсегда», а флаг в полёте + подпись по
   * **успешному** ответу: один неудачный `GET /sessions/:id` (реконнект, 502,
   * отмена) глушится в `reconcileQueueFromApi`, и если бы подпись писалась до
   * запроса, набор навсегда остался бы «сверенным» — дефект (`queued →
   * starting`, счётчики не меняются) вернулся бы и висел до следующего
   * изменения состава.
   */
  it('ошибка сверки не запоминает набор: следующий кадр с тем же набором запрашивает снова', async () => {
    const sid = 's-reconcile-error'
    vi.mocked(synthApi.getSession)
      .mockRejectedValueOnce(new Error('502 Bad Gateway'))
      .mockResolvedValue({
        id: sid,
        messages: [],
        pending_messages: [{ id: 'm1', content: 'ждёт', queue_status: 'queued' }],
      } as never)
    useChatStore.getState().setPendingMessages(sid, [{ id: 'm1', content: 'ждёт' }])
    useChatStore.getState().updateQueueCount(sid, 1)
    useChatStore.getState().setQueueCounts(sid, 2, 0)

    const items = [
      { id: 'stream-live', streamId: 'stream-live', status: 'starting' },
      { id: 'm1', streamId: 'stream-1', status: 'queued' },
    ]

    dispatch(makeEvent('queue.state', sid, { pendingCount: 2, steerCount: 0, items }))
    await vi.waitFor(() => {
      expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
    })
    // Даём цепочке `.catch(() => false) → then(снять флаг)` доиграть макротакт.
    await new Promise((resolve) => setTimeout(resolve, 0))

    dispatch(makeEvent('queue.state', sid, { pendingCount: 2, steerCount: 0, items }))
    await vi.waitFor(() => {
      expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(2)
    })
  })

  it('успешная сверка запоминает набор: повторный кадр с ним запроса не делает', async () => {
    const sid = 's-reconcile-ok'
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      pending_messages: [{ id: 'm1', content: 'ждёт', queue_status: 'queued' }],
    } as never)
    useChatStore.getState().setPendingMessages(sid, [{ id: 'm1', content: 'ждёт' }])
    useChatStore.getState().updateQueueCount(sid, 1)
    useChatStore.getState().setQueueCounts(sid, 2, 0)

    // Набор **устойчиво** не сходится (синтетический `starting` — id = streamId,
    // строки панели у него нет) — только подпись не даёт шторму `GET /sessions/:id`.
    const items = [
      { id: 'stream-live', streamId: 'stream-live', status: 'starting' },
      { id: 'm1', streamId: 'stream-1', status: 'queued' },
    ]

    dispatch(makeEvent('queue.state', sid, { pendingCount: 2, steerCount: 0, items }))
    await vi.waitFor(() => {
      expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    dispatch(makeEvent('queue.state', sid, { pendingCount: 2, steerCount: 0, items }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(vi.mocked(synthApi.getSession)).toHaveBeenCalledTimes(1)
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

/**
 * D7/D8 + ADR-118 §4: строка очереди снимается **по адресу**, а не по позиции.
 *
 * Адресов у строки два, и они не предполагаются равными:
 * - `Message.id` (`pending_messages[].id`) — точный адрес строки панели, его
 *   событие `stream.start` несёт как `messageId`;
 * - поток сообщения (`metadata.stream_id`) — его событие несёт как `stream_id`,
 *   а строка хранит своим `streamId`.
 *
 * Совпадение адресов — случайность реплики, принятой по HTTP (клиент присылает
 * `streamId: messageId`, ADR-118 §3). У служебных сообщений
 * (`background_run_result` — отчёт фонового саб-агента, `requeue` steer-остатка)
 * `stream_id` выдаёт `enqueueUserMessage`/`requeueMessages` через
 * `generateStreamId()`, и снятие по `id` такую строку не находило: она висела
 * «В очереди» весь ход, пока её не снимала сверка состава.
 *
 * Позиционное снятие (`removeFirstPending`) удаляло **чужую** реплику: in-flight
 * может отсутствовать в списке (восстановлен после рестарта) или стоять не
 * первым (перестановка очереди), а стрим суммаризации к очереди пользователя не
 * относится вовсе.
 */
describe('transportStore: stream.start снимает строку очереди по адресу (D7/D8)', () => {
  interface SeedRow {
    id: string
    /** `metadata.stream_id` строки (нет — метаданных нет, как у старого ядра). */
    streamId?: string
  }

  function rows(): Array<string | undefined> {
    return (useChatStore.getState().pendingBySession['s1'] ?? []).map((row) => row.id)
  }

  function count(): number | undefined {
    return useChatStore.getState().queueBySession['s1']?.pendingCount
  }

  function seed(items: SeedRow[]): void {
    useChatStore.getState().setPendingMessages('s1', items.map(({ id, streamId }) => ({
      id,
      ...(streamId ? { streamId } : {}),
      content: `текст ${id}`,
    })))
    useChatStore.getState().updateQueueCount('s1', items.length)
  }

  it('служебное сообщение (id ≠ streamId): снимается по потоку, соседние строки живы', () => {
    seed([
      { id: 'msg-notify', streamId: 'stream-42' },
      { id: 'm2', streamId: 'stream-2' },
    ])

    // `messageId` в событии не совпал (другой id), совпал `stream_id` —
    // строку находит второй адрес.
    dispatch(makeEvent('stream.start', 's1', {
      messageId: 'msg-other',
      stream_id: 'stream-42',
    }))

    expect(rows()).toEqual(['m2'])
    expect(count()).toBe(1)
  })

  it('служебное сообщение: поток в событии и есть его адрес (ядро без messageId)', () => {
    seed([
      { id: 'msg-notify', streamId: 'stream-42' },
      { id: 'm2', streamId: 'stream-2' },
    ])

    // Старое ядро `messageId` не присылает вовсе — снимаем по потоку строки.
    dispatch(makeEvent('stream.start', 's1', { stream_id: 'stream-42' }))

    expect(rows()).toEqual(['m2'])
    expect(count()).toBe(1)
  })

  it('обычная HTTP-реплика (id == streamId) снимается как раньше', () => {
    seed([
      { id: 'm1', streamId: 'm1' },
      { id: 'm2', streamId: 'm2' },
    ])

    // Порядок взятия в работу не совпадает с порядком в панели (перестановка).
    dispatch(makeEvent('stream.start', 's1', { messageId: 'm2', stream_id: 'm2' }))

    expect(rows()).toEqual(['m1'])
    expect(count()).toBe(1)
  })

  it('поток строки неизвестен (старое ядро): поведение прежнее, по потоку никого не снимаем', () => {
    seed([{ id: 'm1' }, { id: 'm2' }])

    // Строки без `streamId` второй адрес не даёт: `stream_id` = 'm2' ни с чем
    // не совпадает — случайное снятие по «похожему» id невозможно.
    dispatch(makeEvent('stream.start', 's1', { stream_id: 'm2' }))

    expect(rows()).toEqual(['m1', 'm2'])
    expect(count()).toBe(2)
  })

  it('поток строки неизвестен, но id в событии есть: снятие по id работает', () => {
    seed([{ id: 'm1' }, { id: 'm2' }])

    dispatch(makeEvent('stream.start', 's1', { messageId: 'm2', stream_id: 'stream-9' }))

    expect(rows()).toEqual(['m1'])
    expect(count()).toBe(1)
  })

  it('чужой stream_id (суммаризация) очередь пользователя не трогает', () => {
    seed([{ id: 'm1', streamId: 'm1' }])

    dispatch(makeEvent('stream.start', 's1', {
      stream_id: 'summary-1',
      metadata: { type: 'summary' },
    }))

    expect(rows()).toEqual(['m1'])
    expect(count()).toBe(1)
  })

  it('повторный stream.start не снимает вторую строку (счётчик не «уезжает»)', () => {
    seed([
      { id: 'm1', streamId: 'stream-1' },
      { id: 'm2', streamId: 'stream-2' },
    ])

    dispatch(makeEvent('stream.start', 's1', { messageId: 'm1', stream_id: 'stream-1' }))
    dispatch(makeEvent('stream.start', 's1', { messageId: 'm1', stream_id: 'stream-1' }))

    expect(rows()).toEqual(['m2'])
    expect(count()).toBe(1)
  })

  it('снятие последней строки закрывает состояние очереди', () => {
    seed([{ id: 'm1', streamId: 'stream-1' }])

    dispatch(makeEvent('stream.start', 's1', { messageId: 'm1', stream_id: 'stream-1' }))

    expect(useChatStore.getState().pendingBySession['s1']).toBeUndefined()
    expect(useChatStore.getState().queueBySession['s1']).toBeUndefined()
  })

  it('счётчик равен числу оставшихся строк и не уходит в минус на чужом событии', () => {
    seed([
      { id: 'm1', streamId: 'stream-1' },
      { id: 'm2', streamId: 'stream-2' },
      { id: 'm3', streamId: 'stream-3' },
    ])

    // Ни один адрес не совпал — счётчик не двигается (арифметика «минус один»
    // дала бы «−1 в очереди»).
    dispatch(makeEvent('stream.start', 's1', { stream_id: 'stream-unknown' }))
    expect(count()).toBe(3)

    dispatch(makeEvent('stream.start', 's1', { messageId: 'm2', stream_id: 'stream-2' }))
    expect(rows()).toEqual(['m1', 'm3'])
    expect(count()).toBe(2)
  })

  it('начало хода снимает «очередь стоит» (isStalled)', () => {
    seed([
      { id: 'm1', streamId: 'stream-1' },
      { id: 'm2', streamId: 'stream-2' },
    ])
    useChatStore.getState().setQueueStalled('s1', 2)

    dispatch(makeEvent('stream.start', 's1', { messageId: 'm1', stream_id: 'stream-1' }))

    expect(useChatStore.getState().queueBySession['s1']).toMatchObject({
      pendingCount: 1,
      isStalled: false,
    })
  })

  it('поток строки уточняется событием queue.state (DTO ещё не пришёл)', () => {
    seed([{ id: 'm1' }, { id: 'm2' }])

    // `queue.state.items[].streamId` — уточнение адреса: ответ API с
    // `metadata.stream_id` ещё в пути.
    dispatch(makeEvent('queue.state', 's1', {
      pendingCount: 2,
      steerCount: 0,
      items: [
        { id: 'm1', streamId: 'stream-1', status: 'queued' },
        { id: 'm2', streamId: 'stream-7', status: 'queued' },
      ],
    }))

    const pending = useChatStore.getState().pendingBySession['s1'] ?? []
    expect(pending.map((p) => p.streamId)).toEqual(['stream-1', 'stream-7'])

    // Теперь снятие идёт по уточнённому адресу.
    dispatch(makeEvent('stream.start', 's1', { stream_id: 'stream-7' }))
    expect(rows()).toEqual(['m1'])
  })

  it('поток строки берётся из DTO (pending_messages[].metadata.stream_id)', async () => {
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: 's1',
      messages: [],
      pending_messages: [{
        id: 'msg-notify',
        content: 'отчёт саб-агента',
        queue_status: 'queued',
        metadata: { stream_id: 'stream-42' },
      }],
      pending_count: 1,
    } as never)

    // Сверка состава (счётчики изменились) — состав и адреса строк из API.
    dispatch(makeEvent('queue.state', 's1', { pendingCount: 1, steerCount: 0 }))

    await vi.waitFor(() => {
      const pending = useChatStore.getState().pendingBySession['s1'] ?? []
      expect(pending.map((p) => p.streamId)).toEqual(['stream-42'])
    })

    // `stream.start` называет поток — строка служебного сообщения снимается им.
    dispatch(makeEvent('stream.start', 's1', { messageId: 'msg-notify', stream_id: 'stream-42' }))
    expect(useChatStore.getState().pendingBySession['s1']).toBeUndefined()
  })

  it('замена состава не оставляет «фантомных» потоков от прежних строк', async () => {
    seed([{ id: 'm1', streamId: 'stream-1' }])

    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: 's1',
      messages: [],
      // Другое сообщение без метаданных: чужой поток (stream-1) ему не достаётся.
      pending_messages: [{ id: 'm9', content: 'новое', queue_status: 'queued' }],
      pending_count: 1,
    } as never)

    dispatch(makeEvent('queue.state', 's1', { pendingCount: 1, steerCount: 0 }))

    await vi.waitFor(() => {
      const pending = useChatStore.getState().pendingBySession['s1'] ?? []
      expect(pending.map((p) => p.id)).toEqual(['m9'])
    })
    expect(useChatStore.getState().pendingBySession['s1']?.[0]?.streamId).toBeUndefined()
  })
})
