/**
 * ADR-118 §5: решение по **чужому** терминалу — по метке **хода**, а не по метке
 * любого кадра канала.
 *
 * Механика бага: `closeTurnOnTerminal` (и ветка чужого `turnId` в
 * `turnfinished`) сравнивали тишину с `prevEventAt` — меткой **любого** события
 * сессии. Фоновая работа (`process.*`, `child.*`, `terminal.*`, `timer.*`,
 * `fs.changed`) идёт в том же канале и после остановки хода, поэтому метка
 * всегда «свежая», тишина почти нулевая → терминал чужого потока (то есть
 * потерянный собственный терминал хода) считался «опоздавшим кадром» и ход не
 * закрывался: индикатор «идёт» оставался навсегда.
 *
 * Контракт, который здесь зафиксирован:
 *
 * - тишина считается по `lastTurnEventAtBySession` (`prevTurnEventAt`) и метке
 *   старта хода — фон её не сбрасывает, значит потерянный терминал закрывает ход;
 * - свой ход, который **активно** шлёт события хода, чужим терминалом не
 *   закрывается (это опоздавший кадр предыдущего хода — догон после реконнекта);
 * - метка «любого события» (`lastEventAtBySession`) продолжает двигаться, но
 *   решений по терминалу на ней больше нет — она диагностическая;
 * - свой терминал (совпавший `stream_id`/`turnId`) закрывает ход, как раньше.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  getStickyNotes: vi.fn(),
  listProcesses: vi.fn(),
  listProcessesWithBlocking: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: apiMocks.getSession,
    getSessionMessages: apiMocks.getSessionMessages,
    getStickyNotes: apiMocks.getStickyNotes,
    listProcesses: apiMocks.listProcesses,
    listProcessesWithBlocking: apiMocks.listProcessesWithBlocking,
  },
}))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import {
  createDispatcher,
  lastEventAtBySession,
  lastTurnEventAtBySession,
  sessionSilenceMs,
  TURN_FOREIGN_TERMINAL_SILENCE_MS,
} from './transportStore'
import { useChatStore } from './chatStore'
import { resetChatStore } from './testUtils'
import type { WSEvent } from '@/lib/api/transport'

const SESSION = 's1'
const dispatch = createDispatcher()

/** База времени: fake timers, чтобы тишина была детерминирована. */
const T0 = new Date('2026-11-20T10:00:00.000Z').getTime()
/** Ход молчит дольше порога чужого терминала (заметно больше, чем порог). */
const GAP_MS = TURN_FOREIGN_TERMINAL_SILENCE_MS + 30_000

function event(type: string, data: Record<string, unknown> = {}): WSEvent {
  return { type, session_id: SESSION, data }
}

function turn() {
  return useChatStore.getState().turnBySession[SESSION]
}

/** Старт хода «как в жизни»: `stream.start` + `turn.started` в момент `T0`. */
function startTurn(turnId = 't-1', streamId = 'st-1'): void {
  dispatch(event('stream.start', { stream_id: streamId }))
  dispatch(event('turn.started', { turnId }))
}

/** Идущая фоновая работа в канале сессии: метка хода не двигается. */
function backgroundWork(): void {
  dispatch(event('process.started', {
    background_run_id: 'bgr_1',
    process_id: 'proc_1',
    command: 'npm run build',
    cwd: '/work',
  }))
  dispatch(event('terminal.updated', {
    terminal_id: 'term-1',
    session_id: SESSION,
    title: 'zsh',
    status: 'running',
  }))
}

function partDelta(): void {
  dispatch(event('part.delta', {
    turnId: 't-1',
    messageId: 'a-1',
    partId: 'msg:text:0',
    field: 'text',
    delta: 'ещё работаю',
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  resetChatStore()
  // Обе метки живут между тестами — сбрасываем обе.
  lastEventAtBySession.clear()
  lastTurnEventAtBySession.clear()
  apiMocks.getSession.mockResolvedValue({ id: SESSION, messages: [], activity: { type: 'idle' } })
  apiMocks.getSessionMessages.mockResolvedValue({ session_id: SESSION, messages: [] })
  apiMocks.getStickyNotes.mockResolvedValue({ notes: [] })
  apiMocks.listProcesses.mockResolvedValue([])
  apiMocks.listProcessesWithBlocking.mockResolvedValue({ runs: [], blocking: [] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('чужой терминал при идущей фоновой работе: ход закрывается', () => {
  it('stream.error чужого потока закрывает ход (метка хода старая, фон её не двигает)', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    // Фон идёт — метка «любого кадра» свежая, метка хода осталась на T0…
    backgroundWork()
    expect(lastEventAtBySession.get(SESSION)).toBe(T0 + GAP_MS)
    expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0)
    expect(sessionSilenceMs(SESSION)).toBe(GAP_MS)

    // …поэтому потерянный собственный терминал не маскируется фоном.
    dispatch(event('stream.error', {
      stream_id: 'st-other', error: 'provider exploded', error_type: 'provider',
    }))

    expect(turn()?.streamId).toBe('st-1')
    expect(turn()?.status).toBe('error')
  })

  it('stream.cancelled чужого потока закрывает ход при фоновой работе', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)
    backgroundWork()

    dispatch(event('stream.cancelled', { stream_id: 'st-other' }))

    expect(turn()?.status).toBe('cancelled')
  })
})

describe('чужой терминал при живом ходе: ход не закрывается', () => {
  it('свой ход шлёт события хода → stream.error чужого потока игнорируется', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    partDelta()
    expect(lastTurnEventAtBySession.get(SESSION)).toBe(T0 + GAP_MS)
    expect(sessionSilenceMs(SESSION)).toBe(0)

    dispatch(event('stream.error', {
      stream_id: 'st-other', error: 'boom', error_type: 'provider',
    }))

    expect(turn()?.turnId).toBe('t-1')
    expect(turn()?.status).toBe('streaming')
  })
})

describe('чужой turnId в turn.finished: тишина тоже по метке хода', () => {
  it('фоновая работа не маскирует потерянный терминал — ход закрывается', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)
    backgroundWork()

    dispatch(event('turn.finished', { turnId: 't-other', status: 'completed' }))

    expect(turn()?.turnId).toBe('t-1')
    expect(turn()?.status).toBe('completed')
  })

  it('свой ход шлёт события хода → чужой turn.finished игнорируется', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)

    partDelta()
    dispatch(event('turn.finished', { turnId: 't-other', status: 'completed' }))

    expect(turn()?.turnId).toBe('t-1')
    expect(turn()?.status).toBe('streaming')
  })
})

describe('регресс: свой терминал закрывает ход как раньше', () => {
  it('stream.error со своим stream_id закрывает ход даже при фоновой работе', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)
    backgroundWork()

    dispatch(event('stream.error', {
      stream_id: 'st-1', error: 'boom', error_type: 'provider',
    }))

    expect(turn()?.status).toBe('error')
  })

  it('turn.finished со своим turnId закрывает ход', () => {
    startTurn()
    vi.setSystemTime(T0 + GAP_MS)
    backgroundWork()

    dispatch(event('turn.finished', { turnId: 't-1', status: 'completed' }))

    expect(turn()?.turnId).toBe('t-1')
    expect(turn()?.status).toBe('completed')
  })
})
