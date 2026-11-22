/**
 * Живость хода (ADR-118 §5): «тишина» хода считается **только** по событиям
 * хода (`lastTurnEventAtBySession` → `sessionSilenceMs`), а не по любому кадру
 * канала сессии.
 *
 * Регресс владельца: после остановки хода (ошибка провайдера 504) точка в
 * дереве сессий продолжала мигать. Механика — метка живости писалась на
 * **каждом** событии канала, поэтому фоновые семейства (`process.*`, `child.*`,
 * `terminal.*`, `timer.*`, `fs.changed`) стирали тишину самим фактом своей
 * работы: `busy-live` мигал вечно, а сторож зависших ходов не срабатывал — его
 * предусловие «тишина > порога» не выполнялось никогда.
 *
 * Здесь зафиксирован контракт метки: события хода продлевают живость, события
 * фоновой работы и инстансные мутации — нет. Метка «любого кадра»
 * (`lastEventAtBySession`) при этом продолжает двигаться (она нужна решению по
 * чужому терминалу) — это тоже проверяется, иначе тест не отличил бы «событие
 * не пришло» от «событие пришло, но живость не продлило».
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  getStickyNotes: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: apiMocks.getSession,
    getSessionMessages: apiMocks.getSessionMessages,
    getStickyNotes: apiMocks.getStickyNotes,
    listProcesses: vi.fn().mockResolvedValue([]),
    listProcessesWithBlocking: vi.fn().mockResolvedValue({ runs: [], blocking: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import {
  createDispatcher,
  lastEventAtBySession,
  lastTurnEventAtBySession,
  sessionSilenceMs,
} from './transportStore'
import { useChatStore } from './chatStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const SESSION = 's1'
const dispatch = createDispatcher()

/** База времени: fake timers, чтобы тишина была детерминирована. */
const T0 = new Date('2026-11-20T10:00:00.000Z').getTime()
/** Тишина хода в тесте: заметная, но меньше порога сторожа. */
const GAP_MS = 90_000

function event(type: string, data: Record<string, unknown> = {}): WSEvent {
  return { type, session_id: SESSION, data }
}

/** Старт хода «как в жизни»: `stream.start` + `turn.started` в момент `T0`. */
function startTurn(turnId = 't-1', streamId = 'st-1'): void {
  dispatch(event('stream.start', { stream_id: streamId }))
  dispatch(event('turn.started', { turnId }))
}

function turn() {
  return useChatStore.getState().turnBySession[SESSION]
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  resetChatStore()
  // Обе метки живут между тестами — сбрасываем обе (иначе тишина «протечёт»).
  lastEventAtBySession.clear()
  lastTurnEventAtBySession.clear()
  apiMocks.getSession.mockResolvedValue({ id: SESSION, messages: [], activity: { type: 'idle' } })
  apiMocks.getSessionMessages.mockResolvedValue({ session_id: SESSION, messages: [] })
  apiMocks.getStickyNotes.mockResolvedValue({ notes: [] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('живость хода: события фоновой работы тишину не сбрасывают', () => {
  /** Событие пришло в канал сессии, но ход оно не продлевает. */
  const BACKGROUND_EVENTS: Array<[string, Record<string, unknown>]> = [
    ['process.started', {
      background_run_id: 'bgr_1',
      process_id: 'proc_1',
      command: 'npm run build',
      cwd: '/work',
    }],
    ['child.started', { background_run_id: 'bgr_2', child_session_id: 'child-1' }],
    ['terminal.updated', {
      terminal_id: 'term-1',
      session_id: SESSION,
      title: 'zsh',
      status: 'running',
    }],
    ['timer.fired', { timer_id: 'tmr-1', status: 'fired' }],
    // `fs.changed` без `project_id`: дальше по диспетчеру он ничего не делает,
    // нам важен только факт кадра в канале сессии.
    ['fs.changed', { scope: 'all', paths: ['src/a.ts'], op: 'write' }],
    // Снимок сервера с `turnId`/`streamId` **внутри** `activity` — не событие хода.
    ['session.updated', {
      session_id: SESSION,
      activity: { type: 'busy', turnId: 't-1', streamId: 'st-1' },
      status: { blocked: null },
    }],
    ['plan.updated', { session_id: SESSION, plan: null }],
    ['queue.state', { pendingCount: 1, steerCount: 0 }],
  ]

  for (const [type, payload] of BACKGROUND_EVENTS) {
    it(`${type}: метка хода не двигается, тишина растёт`, () => {
      startTurn()
      // Прошло 90 с: тишина хода (от старта) уже есть.
      vi.setSystemTime(T0 + GAP_MS)
      expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)

      dispatch(event(type, payload))

      // Кадр действительно пришёл — метка «любого события» сдвинулась.
      expect(lastEventAtBySession.get(SESSION)).toBe(T0 + GAP_MS)
      // …но живость хода он не продлил: метка осталась на старте хода, тишина прежняя.
      expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0)
      expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)
      expect(turn()?.status).toBe('streaming')
    })
  }
})

describe('живость хода: события хода тишину сбрасывают', () => {
  const TURN_EVENTS: Array<[string, Record<string, unknown>]> = [
    ['part.delta', {
      turnId: 't-1',
      messageId: 'a-1',
      partId: 'msg:text:0',
      field: 'text',
      delta: 'привет',
    }],
    ['step.started', { turnId: 't-1', messageId: 'a-1', stepIndex: 1 }],
    ['tool_call.started', {
      stream_id: 'st-1',
      call_id: 'call-1',
      name: 'read_file',
      arguments: {},
      iteration: 0,
    }],
    // `subagent.progress` приходит в канал родителя с его `stream_id`
    // (блокирующий саб-агент); после detach публикации нет (detachable.ts).
    ['subagent.progress', {
      stream_id: 'st-1',
      parent_call_id: 'call-1',
      content_delta: 'работаю',
      iteration: 0,
    }],
    // Алиас со подчёркиванием: старое имя того же семейства.
    ['tool_call_started', {
      stream_id: 'st-1',
      call_id: 'call-2',
      name: 'glob',
      arguments: {},
      iteration: 0,
    }],
  ]

  for (const [type, payload] of TURN_EVENTS) {
    it(`${type}: тишина хода обнуляется`, () => {
      startTurn()
      vi.setSystemTime(T0 + GAP_MS)
      expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)

      dispatch(event(type, payload))

      expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0 + GAP_MS)
      expect(sessionSilenceMs(SESSION)).toBe(0)
    })
  }

  it('turn.started/stream.start (старт хода) — тоже события хода', () => {
    startTurn()

    expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0)
    expect(sessionSilenceMs(SESSION)).toBe(0)
  })
})

describe('живость хода: правило «совпал turn_id/stream_id»', () => {
  it('message.delivered без идентичности хода живость не продлевает', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    // Реплика другого клиента: тип `message.*` сам по себе — не доказательство,
    // что наш ход жив.
    dispatch(event('message.delivered', {
      session_id: SESSION,
      message_id: 'm-other',
      messageId: 'm-other',
      role: 'user',
      author: 'u2',
    }))

    expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)
  })

  it('message.delivered со stream_id текущего хода — продлевает', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    dispatch(event('message.delivered', {
      session_id: SESSION,
      message_id: 'a-1',
      stream_id: 'st-1',
      ord: 3,
    }))

    expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0 + GAP_MS)
    expect(sessionSilenceMs(SESSION)).toBe(0)
  })

  it('message.delivered со stream_id чужого потока — не продлевает', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    dispatch(event('message.delivered', {
      session_id: SESSION,
      message_id: 'a-1',
      stream_id: 'st-other',
      ord: 3,
    }))

    expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)
  })
})

describe('sessionSilenceMs: границы', () => {
  it('нет ни события хода, ни метки старта — бесконечная тишина', () => {
    expect(sessionSilenceMs('s-unknown')).toBe(Number.POSITIVE_INFINITY)
  })

  it('метка старта хода считается, даже если событий хода не было', () => {
    useChatStore.getState().startTurn(SESSION, { turnId: 't-1', status: 'streaming' })
    vi.setSystemTime(T0 + 12_000)

    expect(sessionSilenceMs(SESSION)).toBe(12_000)
  })
})
