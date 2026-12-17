import { describe, it, expect, beforeEach, vi } from 'vitest'

// Моки внешних зависимостей диспетчера: сетевых вызовов и toast быть не должно.
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 'parent', messages: [] }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
    getSessionInstructions: vi.fn().mockResolvedValue({ files: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { createDispatcher } from './transportStore'
import { useInstructionsStore } from './instructionsStore'
import { synthApi } from '@/lib/api/synthApi'
import { notifyMessage } from '@/hooks/useNotification'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

describe('transportStore dispatcher: context.instructions_loaded (ADR-069 §9.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useInstructionsStore.setState({
      infoBySession: {},
      loadingBySession: {},
      errorBySession: {},
      usedBySession: {},
      totalBySession: {},
    })
  })

  it('событие складывает фактически использованные файлы в срез «использовано»', () => {
    dispatch(
      makeEvent('context.instructions_loaded', 's1', {
        source: 'initial',
        agent: 'general',
        files: [
          { path: './AGENTS.md', chars: 120, truncated: false, scanned: true, blocked: false },
          { path: './packages/ui/AGENTS.md', chars: 40, truncated: true, scanned: true, blocked: false },
        ],
        total_chars: 160,
      }),
    )

    const state = useInstructionsStore.getState()
    expect(state.usedBySession['s1']).toEqual([
      {
        path: './AGENTS.md',
        chars: 120,
        truncated: false,
        blocked: false,
        source: 'initial',
      },
      {
        path: './packages/ui/AGENTS.md',
        chars: 40,
        truncated: true,
        blocked: false,
        source: 'initial',
      },
    ])
    expect(state.totalBySession['s1']).toBe(160)
    // Скан каталога событием больше не дёргается: он не знает, что выбрал движок.
    expect(synthApi.getSessionInstructions).not.toHaveBeenCalled()
  })

  it('ленивая подгрузка мержится по пути: последняя запись побеждает', () => {
    dispatch(
      makeEvent('context.instructions_loaded', 's1', {
        source: 'initial',
        files: [{ path: './AGENTS.md', chars: 120, truncated: false, blocked: false }],
        total_chars: 120,
      }),
    )
    dispatch(
      makeEvent('context.instructions_loaded', 's1', {
        source: 'lazy',
        tool: 'read_file',
        files: [
          { path: './AGENTS.md', chars: 200, truncated: true, blocked: false },
          { path: './packages/core/AGENTS.md', chars: 50, truncated: false, blocked: false },
        ],
        total_chars: 250,
      }),
    )

    const state = useInstructionsStore.getState()
    expect(state.usedBySession['s1']).toEqual([
      {
        path: './AGENTS.md',
        chars: 200,
        truncated: true,
        blocked: false,
        source: 'lazy',
        tool: 'read_file',
      },
      {
        path: './packages/core/AGENTS.md',
        chars: 50,
        truncated: false,
        blocked: false,
        source: 'lazy',
        tool: 'read_file',
      },
    ])
    expect(state.totalBySession['s1']).toBe(250)
  })

  it('битые записи файлов отбрасываются, сумма считается по файлам без total_chars', () => {
    dispatch(
      makeEvent('context.instructions_loaded', 's1', {
        source: 'initial',
        files: [
          { path: '', chars: 10 },
          { chars: 10 },
          { path: './AGENTS.md', chars: 30, truncated: false, blocked: true },
        ],
      }),
    )

    const state = useInstructionsStore.getState()
    expect(state.usedBySession['s1']).toHaveLength(1)
    expect(state.usedBySession['s1']![0]).toMatchObject({ path: './AGENTS.md', blocked: true })
    expect(state.totalBySession['s1']).toBe(30)
  })

  it('обрезка файла → стандартное уведомление (тост), без повтора на тот же набор', () => {
    const event = makeEvent('context.instructions_loaded', 's-toast', {
      source: 'initial',
      files: [{ path: './AGENTS.md', chars: 8_982, truncated: true, blocked: false }],
      total_chars: 8_982,
    })
    dispatch(event)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', category: 'system', sessionId: 's-toast' }),
    )

    // Тот же набор (тот же путь и размер) — повторного тоста нет.
    dispatch(event)
    expect(notifyMessage).toHaveBeenCalledTimes(1)

    // Файл изменился (другой размер) — новое уведомление.
    dispatch(
      makeEvent('context.instructions_loaded', 's-toast', {
        source: 'initial',
        files: [{ path: './AGENTS.md', chars: 9_100, truncated: true, blocked: false }],
        total_chars: 9_100,
      }),
    )
    expect(notifyMessage).toHaveBeenCalledTimes(2)
  })

  it('без обрезки тоста нет', () => {
    dispatch(
      makeEvent('context.instructions_loaded', 's-clean', {
        source: 'initial',
        files: [{ path: './AGENTS.md', chars: 120, truncated: false, blocked: false }],
        total_chars: 120,
      }),
    )
    expect(notifyMessage).not.toHaveBeenCalled()
  })
})
