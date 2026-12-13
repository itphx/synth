/**
 * Регрессия (репорт владельца): в новой сессии после отправки первого сообщения
 * над областью ввода висела панель очереди с «В очереди: 0»; перезагрузка
 * страницы её снимала.
 *
 * Причина — нарушение инварианта `splitQueueRows` на **живом** пути: элемент,
 * взятый в работу (`status: 'starting'`), строкой панели не является (он уже в
 * ленте), но `setQueueItems` либо перекрашивал существующую строку в `starting`,
 * либо заводил для него строку-заглушку. Счётчик шапки такие строки не считает
 * (`QueuePanel`: `waitingCount`), поэтому панель показывала «В очереди: 0» и
 * сама не снималась: смена статуса не считается изменением состава, сверка
 * `reconcileQueueFromApi` не запускалась, а её устаревший ответ мог вернуть
 * снятую строку обратно.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn(),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { useChatStore } from './chatStore'
import { resetChatStore } from './testUtils'
import { reconcileQueueFromApi } from './transport/queue'
import { synthApi } from '@/lib/api/synthApi'

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
})

describe('setQueueItems: элемент «в работе» не становится строкой панели', () => {
  it('строка, взятая в работу, снимается из панели (а не перекрашивается)', () => {
    const sid = 's1'
    useChatStore.getState().setQueueRows(sid, [{ id: 'm1', content: 'первое' }], null)

    const compositionChanged = useChatStore.getState()
      .setQueueItems(sid, [{ id: 'm1', status: 'starting' }])

    // Строки нет: элемент уже в ленте, панели показывать нечего.
    expect(useChatStore.getState().pendingBySession[sid]).toEqual([])
    // Состав изменился — вызывающий перечитает DTO (тексты/счётчики).
    expect(compositionChanged).toBe(true)
  })

  it('неизвестный id со статусом starting не заводит строку-заглушку', () => {
    const sid = 's2'

    const compositionChanged = useChatStore.getState()
      .setQueueItems(sid, [{ id: 'm-unknown', status: 'starting' }])

    expect(useChatStore.getState().pendingBySession[sid] ?? []).toEqual([])
    // Заводить нечего — и перечитывать DTO незачем.
    expect(compositionChanged).toBe(false)
  })

  it('ждущая строка остаётся, взятая в работу — снимается', () => {
    const sid = 's3'
    useChatStore.getState().setQueueRows(sid, [
      { id: 'm1', content: 'в работе' },
      { id: 'm2', content: 'ждёт' },
    ], null)

    useChatStore.getState().setQueueItems(sid, [
      { id: 'm1', status: 'starting' },
      { id: 'm2', status: 'queued' },
    ])

    const pending = useChatStore.getState().pendingBySession[sid] ?? []
    expect(pending.map((row) => row.id)).toEqual(['m2'])
    expect(pending[0]).toMatchObject({ id: 'm2', status: 'queued' })
  })
})

describe('reconcileQueueFromApi: элемент «в работе» не возвращается в панель', () => {
  it('устаревший снимок (queue_status: queued) не воскрешает строку, известную как starting', async () => {
    const sid = 's4'
    // Клиент уже знает, что элемент взят в работу (`stream.start`/`queue.state`).
    useChatStore.getState().setQueueRows(sid, [], 'm1')
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      // Снимок до claim'а: сервер ещё показывает элемент ждущим.
      pending_messages: [
        { id: 'm1', content: 'в работе', queue_status: 'queued' },
        { id: 'm2', content: 'ждёт', queue_status: 'queued' },
      ],
    } as never)

    await expect(reconcileQueueFromApi(sid)).resolves.toBe(true)

    const pending = useChatStore.getState().pendingBySession[sid] ?? []
    expect(pending.map((row) => row.id)).toEqual(['m2'])
    // Маркер «в работе» переживает сверку: без него реордер очереди отправил бы
    // серверу неполный порядок (409 QUEUE_CHANGED).
    expect(useChatStore.getState().startingBySession[sid]).toBe('m1')
  })

  it('в снимке только элемент «в работе» — панель закрывается целиком', async () => {
    const sid = 's5'
    useChatStore.getState().setQueueRows(sid, [], 'm1')
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: sid,
      messages: [],
      pending_messages: [{ id: 'm1', content: 'в работе', queue_status: 'queued' }],
    } as never)

    await expect(reconcileQueueFromApi(sid)).resolves.toBe(true)

    expect(useChatStore.getState().pendingBySession[sid]).toBeUndefined()
    expect(useChatStore.getState().queueBySession[sid]).toBeUndefined()
  })
})
