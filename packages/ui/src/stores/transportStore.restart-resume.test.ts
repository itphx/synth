/**
 * Репорт (живой инстанс, провайдер `ollama`): после рестарта инстанса ход был
 * **продолжен автоматически**, сервер показывал `status.blocked`/`current_stream`
 * (работа идёт), а в UI не было ни блока ответа, ни шапки шага, ни индикатора.
 *
 * Причина — границы живого хода в клиенте задаются событиями
 * `turn.started`/`step.started`, а журнал событий живёт в памяти процесса:
 * рестарт его не переживает, кадры повторно не приходят. Живой снимок из DTO
 * читался только при открытии вкладки (`ChatTab` → `restoreLiveTurnFromSession`),
 * поэтому продолженный ход стримил «в пустоту»: `part.delta` → `ensureLiveMessage`
 * → `undefined` → дельта молча отбрасывалась.
 *
 * Контракты (по частям репорта):
 *  A1. `session.updated` со снимком «ход идёт» восстанавливает живой ход, если
 *      локального `streaming`-хода нет; последующая дельта применяется.
 *  A2. реконнект (`resyncAfterReconnect`) читает `GET /sessions/:id` и
 *      восстанавливает ход по DTO (а не только по истории).
 *  A3. самолечение потерянного кадра: дельта без живого сообщения → один
 *      `GET /sessions/:id` (троттл на сессию), сама дельта не применяется;
 *      обычный поток (ход известен) запросов не делает; `turn.finished`
 *      снимает троттл.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// persist (zustand) захватывает localStorage при импорте сторов — заглушка до импорта.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  getSessionsPage: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: api }))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import {
  LIVE_RESTORE_THROTTLE_MS,
  __resetLiveRestoreThrottleForTests,
  __resetTransportResyncForTests,
  createDispatcher,
  resyncAfterReconnect,
} from './transportStore'
import { useChatStore, type MessageData } from './chatStore'
import { useSessionsStore } from './sessionsStore'
import { useUIStore } from './useUIStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const SESSION = 's1'
const dispatch = createDispatcher()

function event(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

function message(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    id: 'm1',
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-30T00:00:00Z',
    ...partial,
  }
}

/** Дождаться промисов, поставленных в очередь диспетчером (самолечение — async). */
async function flushAsync(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  __resetTransportResyncForTests()
  __resetLiveRestoreThrottleForTests()
  api.getSession.mockResolvedValue({ id: SESSION, status: {}, current_stream: null })
  api.getSessionMessages.mockResolvedValue({ session_id: SESSION, messages: [] })
  api.getSessionsPage.mockResolvedValue({ sessions: [{ id: SESSION }], total: 1 })
  useSessionsStore.setState({ sessions: [{ id: SESSION } as never], total: 1, loading: false, error: null })
  useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
})

describe('A1: session.updated со снимком «ход идёт» восстанавливает живой ход', () => {
  it('activity: busy без локального хода → ход восстановлен, следующая дельта применена', async () => {
    dispatch(event('session.updated', SESSION, {
      session_id: SESSION,
      activity: { type: 'busy', turnId: 'turn-9', streamId: 'stream-9' },
      current_stream: { turn_id: 'turn-9', stream_id: 'stream-9', agent_role: 'leader' },
      status: {},
    }))

    const turn = useChatStore.getState().turnBySession[SESSION]
    expect(turn).toMatchObject({ turnId: 'turn-9', status: 'streaming' })

    // Дельта продолженного хода теперь применяется: живое сообщение создаётся.
    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-live',
      partId: 'msg:text:0',
      field: 'text',
      delta: 'продолжаю',
    }))

    const live = useChatStore.getState().messagesBySession[SESSION]?.find((m) => m.id === 'm-live')
    expect(live?.status).toBe('streaming')
    expect(useChatStore.getState().partsBySession[SESSION]?.['m-live']?.['msg:text:0']?.text)
      .toBe('продолжаю')
    // Снимок берётся из самого патча — лишнего запроса нет.
    expect(api.getSession).not.toHaveBeenCalled()
  })

  it('status.blocked без current_stream → ход восстановлен по истории хода', () => {
    useChatStore.getState().setMessages(SESSION, [
      message({ id: 'm-user', role: 'user', content: 'запусти', ord: 1, status: 'completed' }),
      message({ id: 'm-step', ord: 2, turn_id: 'turn-7', step_index: 0, status: 'completed' }),
    ])

    dispatch(event('session.updated', SESSION, {
      session_id: SESSION,
      status: { blocked: { kind: 'permission' } },
      activity: { type: 'busy', turnId: 'turn-7' },
    }))

    expect(useChatStore.getState().turnBySession[SESSION]).toMatchObject({
      turnId: 'turn-7',
      status: 'streaming',
    })
  })

  it('снимок «хода нет» живой ход не открывает', () => {
    dispatch(event('session.updated', SESSION, {
      session_id: SESSION,
      activity: { type: 'idle' },
      status: {},
    }))

    expect(useChatStore.getState().turnBySession[SESSION]).toBeUndefined()
  })

  it('идущий локальный ход снимком не перетирается', () => {
    dispatch(event('stream.start', SESSION, { stream_id: 'st-1', turnId: 'turn-1' }))
    useChatStore.getState().patchTurn(SESSION, { messageId: 'm-step' })

    dispatch(event('session.updated', SESSION, {
      session_id: SESSION,
      activity: { type: 'busy', turnId: 'turn-9' },
      current_stream: { turn_id: 'turn-9' },
    }))

    // Границы идущего хода прежние (идемпотентность восстановления).
    expect(useChatStore.getState().turnBySession[SESSION]).toMatchObject({
      turnId: 'turn-1',
      messageId: 'm-step',
      status: 'streaming',
    })
  })
})

describe('A2: реконнект читает снимок сессии (журнал событий рестарт не переживает)', () => {
  it('активная chat-вкладка: GET /sessions/:id → restoreLiveTurnFromSession', async () => {
    useUIStore.setState({
      centerTabs: [{ id: `chat-${SESSION}`, type: 'chat', title: 's1' } as never],
      activeCenterTabId: `chat-${SESSION}`,
    })
    api.getSession.mockResolvedValue({
      id: SESSION,
      status: {},
      current_stream: { turn_id: 'turn-42', stream_id: 'stream-42', agent_role: 'leader' },
    })

    await resyncAfterReconnect()
    await flushAsync()

    expect(api.getSession).toHaveBeenCalledWith(SESSION)
    expect(useChatStore.getState().turnBySession[SESSION]).toMatchObject({
      turnId: 'turn-42',
      streamId: 'stream-42',
      status: 'streaming',
    })
  })

  it('ошибка снимка не ломает ресинк', async () => {
    useUIStore.setState({
      centerTabs: [{ id: `chat-${SESSION}`, type: 'chat', title: 's1' } as never],
      activeCenterTabId: `chat-${SESSION}`,
    })
    api.getSession.mockRejectedValueOnce(new Error('сеть'))

    await expect(resyncAfterReconnect()).resolves.toBeUndefined()
    expect(useChatStore.getState().turnBySession[SESSION]).toBeUndefined()
  })
})

describe('A3: самолечение потерянного кадра (дельта без живого сообщения)', () => {
  it('один GET /sessions/:id и восстановление; сама дельта не применяется', async () => {
    api.getSession.mockResolvedValue({
      id: SESSION,
      status: {},
      current_stream: { turn_id: 'turn-77', stream_id: 'stream-77' },
    })

    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-ghost',
      partId: 'msg:text:0',
      field: 'text',
      delta: 'кусок',
    }))
    await flushAsync()

    expect(api.getSession).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().turnBySession[SESSION]).toMatchObject({
      turnId: 'turn-77',
      status: 'streaming',
    })
    // Дельта не применена: накопленный текст придёт в снимке `live`.
    expect(useChatStore.getState().messagesBySession[SESSION]?.some((m) => m.id === 'm-ghost') ?? false)
      .toBe(false)
  })

  it('вторая дельта в окне троттла второго запроса не делает', async () => {
    // Снимок не подтверждает ход — состояние «живого сообщения нет» сохраняется,
    // и вторая дельта снова попадает в ветку самолечения.
    api.getSession.mockResolvedValue({ id: SESSION, status: {}, current_stream: null })

    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-ghost-1',
      partId: 'msg:text:0',
      delta: 'раз',
    }))
    await flushAsync()
    dispatch(event('part.updated', SESSION, {
      session_id: SESSION,
      messageId: 'm-ghost-2',
      partId: 'msg:text:0',
      part: { type: 'text', data: 'два' },
    }))
    await flushAsync()

    expect(api.getSession).toHaveBeenCalledTimes(1)
    expect(LIVE_RESTORE_THROTTLE_MS).toBeGreaterThan(0)
  })

  it('обычный поток (ход известен) запросов не делает: финальный сегмент — не повод', async () => {
    dispatch(event('stream.start', SESSION, { stream_id: 'st-1', turnId: 'turn-1' }))
    useChatStore.getState().setMessages(SESSION, [
      message({ id: 'm-done', turn_id: 'turn-1', ord: 1, status: 'completed', content: 'готово' }),
    ])

    // Дельта адресована финальному сообщению шага — мусор (ADR-118 §5), но
    // локальный ход идёт: восстанавливать нечего.
    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-done',
      partId: 'msg:text:0',
      delta: 'поздняя',
    }))
    await flushAsync()

    expect(api.getSession).not.toHaveBeenCalled()
  })

  it('turn.finished снимает троттл: следующий потерянный кадр снова запрашивает снимок', async () => {
    api.getSession.mockResolvedValue({ id: SESSION, status: {}, current_stream: null })

    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-ghost-1',
      partId: 'msg:text:0',
      delta: 'раз',
    }))
    await flushAsync()
    expect(api.getSession).toHaveBeenCalledTimes(1)

    dispatch(event('turn.finished', SESSION, { turn_id: 'turn-1', turnId: 'turn-1', status: 'completed' }))
    await flushAsync()
    // `turn.finished` сам сверяет состав очереди (`reconcileQueueFromApi`) —
    // это не самолечение хода: считаем запросы строго после него.
    api.getSession.mockClear()

    dispatch(event('part.delta', SESSION, {
      session_id: SESSION,
      messageId: 'm-ghost-2',
      partId: 'msg:text:0',
      delta: 'два',
    }))
    await flushAsync()

    // Троттл снят: окно не «съело» восстановление нового кадра.
    expect(api.getSession).toHaveBeenCalledTimes(1)
  })
})
