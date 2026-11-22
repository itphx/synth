/**
 * `context.summarization_applied` — ядро применило сжатие истории (обычный путь
 * и overflow `_forceCompressForOverflow`). UI обязан снять плашку ожидания и
 * перечитать **последнюю страницу** истории (мержем, а не авторитетной заменой —
 * догруженные старые страницы не теряются).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getSessionMessages: vi.fn().mockResolvedValue({ messages: [], session_id: 's1' }),
    getStickyNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))

import { synthApi } from '@/lib/api/synthApi'
import type { WSEvent } from '@/lib/api/transport'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { i18nText } from '@/lib/i18n/text'
import { notifyMessage } from '@/hooks/useNotification'
import { __resetHistoryMergeForTests, createDispatcher } from './transportStore'
import { useChatStore, type MessageData } from './chatStore'
import { resetChatStore } from './testUtils'

const dispatch = createDispatcher()
const getSession = vi.mocked(synthApi.getSession)
const getSessionMessages = vi.mocked(synthApi.getSessionMessages)

const SID = 's1'

function message(id: string, index: number, overrides: Partial<MessageData> = {}): MessageData {
  return {
    index,
    id,
    role: 'assistant',
    content: id,
    ord: index + 1,
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function event(data: Record<string, unknown> = {}): WSEvent {
  return { type: 'context.summarization_applied', session_id: SID, data }
}

function stepEvent(type: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: SID, data }
}

/** Ждём завершения асинхронного перечитывания истории. */
async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  // Окно коалесинга истории — модульное состояние: между тестами сбрасываем.
  __resetHistoryMergeForTests()
  getSession.mockResolvedValue({ id: SID } as never)
  getSessionMessages.mockResolvedValue({ messages: [], session_id: SID })
  useChatStore.getState().setSummarizationPending(SID, true)
})

describe('context.summarization_applied', () => {
  it('снимает плашку, перечитывает последнюю страницу истории и обновляет сессию', async () => {
    getSessionMessages.mockResolvedValue({
      messages: [message('m-new', 5, { ord: 6 })],
      session_id: SID,
      has_more: true,
      next_before: 2,
    })

    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(true)

    dispatch(event({
      reason: 'threshold',
      mode: 'summarization',
      covered_indices: [1, 2],
      keep_from: 5,
    }))
    await flush()

    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(false)
    expect(getSessionMessages).toHaveBeenCalledTimes(1)
    expect(getSessionMessages).toHaveBeenCalledWith(SID, { limit: MESSAGES_PAGE_LIMIT })
    expect(getSession).toHaveBeenCalledWith(SID)

    const messages = useChatStore.getState().messagesBySession[SID] ?? []
    expect(messages.map((m) => m.id)).toContain('m-new')
  })

  it('страница мержится: догруженные старые сообщения не теряются', async () => {
    // Пользователь уже догрузил старую страницу (ord 1) и поднял курсор.
    useChatStore.setState({
      messagesBySession: { [SID]: [message('m-old', 0, { ord: 1, seq: 1 })] },
      historyPageBySession: {
        [SID]: { hasMore: true, nextBefore: 1, expanded: true },
      },
    } as never)

    getSessionMessages.mockResolvedValue({
      messages: [message('m-new', 5, { ord: 6, seq: 10 })],
      session_id: SID,
      has_more: true,
      next_before: 2,
    })

    dispatch(event({ mode: 'compaction' }))
    await flush()

    const messages = useChatStore.getState().messagesBySession[SID] ?? []
    expect(messages.map((m) => m.id).sort()).toEqual(['m-new', 'm-old'])
    // Курсор пагинации не «омолаживается» снимком последней страницы.
    expect(useChatStore.getState().historyPageBySession[SID]?.nextBefore).toBe(1)
  })

  it('ошибка перечитывания не оставляет плашку включённой', async () => {
    getSessionMessages.mockRejectedValue(new Error('boom'))

    dispatch(event())
    await flush()

    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(false)
  })

  /**
   * ADR-119: служебный шаг сжатия — не ответ ассистента. Его `usage` — расход
   * вызова сжатия (весь транскрипт на входе), а не занятость окна.
   */
  it('шаг сжатия (kind: compression) создаёт сообщение с ролью summary', () => {
    dispatch(stepEvent('step.started', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      kind: 'compression',
    }))

    const created = useChatStore.getState().messagesBySession[SID]?.find((m) => m.id === 'sum-1')
    expect(created?.role).toBe('summary')
  })

  it('step.finished шага сжатия: usage вызова сжатия не попадает в сообщение и в индикатор', () => {
    useChatStore.getState().setContextUsage(SID, { tokens: 20_000, limit: 200_000, estimated: false })

    dispatch(stepEvent('step.started', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      kind: 'compression',
    }))
    dispatch(stepEvent('step.finished', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      status: 'completed',
      kind: 'compression',
      usage: { inputTokens: 190_000, outputTokens: 2_000, totalTokens: 192_000 },
    }))

    const msg = useChatStore.getState().messagesBySession[SID]?.find((m) => m.id === 'sum-1')
    expect(msg?.usage).toBeUndefined()
    // Занятость контекста — серверная оценка, шаг сжатия её не двигает.
    expect(useChatStore.getState().contextUsageBySession[SID]).toEqual({
      tokens: 20_000,
      limit: 200_000,
      estimated: false,
    })
  })

  it('context_tokens из события уменьшают занятость сразу, даже если история не перечиталась', async () => {
    getSessionMessages.mockRejectedValue(new Error('boom'))
    useChatStore.getState().setContextUsage(SID, { tokens: 180_000, limit: 200_000, estimated: false })

    dispatch(event({
      mode: 'summarization',
      context_tokens: 20_000,
      context_limit: 200_000,
    }))

    // Значение из события — сразу, не дожидаясь перечитывания истории.
    expect(useChatStore.getState().contextUsageBySession[SID]).toEqual({
      tokens: 20_000,
      limit: 200_000,
      estimated: false,
    })

    await flush()

    // Повтор перечитывания (ошибка GET /messages) значение не затирает.
    expect(useChatStore.getState().contextUsageBySession[SID]).toEqual({
      tokens: 20_000,
      limit: 200_000,
      estimated: false,
    })
    // История перечитана с повтором (single-flight + один ретрай).
    expect(getSessionMessages.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

/**
 * ADR-119: шаг сжатия в историю ничего не пишет — историей для него служит
 * сама применённая запись резюме. Если содержимое шага в историю **не** попало
 * (провал или обрезка ответа лимитом вывода), живой сегмент в ленте — мусор: он
 * выглядит как ответ агента (начало сжатого резюме), а снимком его не убрать —
 * у сообщения нет `ord`, и `mergeServerMessages` его сохраняет. Ядро помечает
 * такой финал `discard: true`.
 */
describe('step.finished шага сжатия с discard', () => {
  /** Шаг сжатия с уже пришедшим текстом (`step.started` + `part.delta`). */
  function startCompressionStep(messageId = 'sum-1'): void {
    dispatch(stepEvent('step.started', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId,
      kind: 'compression',
    }))
    dispatch(stepEvent('part.delta', {
      messageId,
      partId: 'text:0',
      field: 'text',
      delta: 'Сжатое резюме: пользователь просил починить баг…',
    }))
  }

  it('discard: true убирает сообщение шага вместе с live-частями', async () => {
    startCompressionStep()
    expect(useChatStore.getState().messagesBySession[SID]?.map((m) => m.id)).toContain('sum-1')
    expect(useChatStore.getState().partsBySession[SID]?.['sum-1']?.['text:0']).toBeDefined()

    dispatch(stepEvent('step.finished', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      status: 'error',
      kind: 'compression',
      discard: true,
    }))

    expect(useChatStore.getState().messagesBySession[SID]?.map((m) => m.id) ?? []).not.toContain('sum-1')
    expect(useChatStore.getState().partsBySession[SID]?.['sum-1']).toBeUndefined()
    // Истории у шага нет — сверка с историей (`mergeHistory`) для него лишняя.
    await flush()
    expect(getSessionMessages).not.toHaveBeenCalled()
  })

  it('без discard прежнее поведение: сообщение остаётся и получает статус шага', async () => {
    startCompressionStep()

    dispatch(stepEvent('step.finished', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      status: 'completed',
      kind: 'compression',
    }))

    const msg = useChatStore.getState().messagesBySession[SID]?.find((m) => m.id === 'sum-1')
    expect(msg).toBeDefined()
    expect(msg?.status).toBe('completed')
    // Части остаются: карточки/текст шага живут до прихода истории.
    expect(useChatStore.getState().partsBySession[SID]?.['sum-1']?.['text:0']).toBeDefined()
    // `step.finished` историю не перечитывает (политика ADR-118 §4): запрос —
    // на терминал хода, а не на каждый шаг tool-loop.
    await flush()
    expect(getSessionMessages).not.toHaveBeenCalled()

    dispatch(stepEvent('turn.finished', { turnId: 't-sum', status: 'completed' }))
    await flush()
    expect(getSessionMessages).toHaveBeenCalled()
  })

  it('после discard индикатор хода не залипает: ход закрывается по turn.finished', async () => {
    startCompressionStep()

    dispatch(stepEvent('step.finished', {
      turnId: 't-sum',
      stepIndex: 0,
      messageId: 'sum-1',
      status: 'error',
      kind: 'compression',
      discard: true,
    }))

    // Живого сегмента, который держал бы точки «идёт», в ленте нет.
    const live = (useChatStore.getState().messagesBySession[SID] ?? [])
      .filter((m) => m.status === 'streaming')
    expect(live).toHaveLength(0)
    // Границы хода не тронуты — терминал закрывает ход как обычно.
    expect(useChatStore.getState().turnBySession[SID]?.status).toBe('streaming')

    dispatch(stepEvent('turn.finished', { turnId: 't-sum', status: 'error' }))
    await flush()

    expect(useChatStore.getState().turnBySession[SID]?.status).not.toBe('streaming')
    expect(useChatStore.getState().messagesBySession[SID] ?? []).toHaveLength(0)
  })
})

/**
 * ADR-128: провал сжатия контекста виден пользователю — плашка ожидания
 * снимается, показывается предупреждение с текстом ошибки ядра.
 */
describe('context.summarization_failed', () => {
  function failedEvent(data: Record<string, unknown>): WSEvent {
    return { type: 'context.summarization_failed', session_id: SID, data }
  }

  /** Последний тост (аргумент `notifyMessage`). */
  function lastNotify(): { text: string; type: string; category: string; sessionId?: string } {
    const calls = (notifyMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
    return calls[calls.length - 1]![0] as { text: string; type: string; category: string; sessionId?: string }
  }

  it('снимает плашку ожидания и показывает текст ошибки ядра', () => {
    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(true)

    dispatch(failedEvent({
      reason: 'validation',
      message: 'Сжатие не удалось: ответ не по шаблону',
      mode: 'compaction',
      phase: 'mid_turn',
    }))

    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(false)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    const notify = lastNotify()
    expect(notify.type).toBe('warning')
    expect(notify.category).toBe('error')
    expect(notify.sessionId).toBe(SID)
    expect(notify.text).toContain('Сжатие не удалось')
  })

  it('без текста в payload — дефолтное уведомление', () => {
    dispatch(failedEvent({ reason: 'error', mode: 'compaction' }))

    expect(notifyMessage).toHaveBeenCalledTimes(1)
    const notify = lastNotify()
    expect(notify.type).toBe('warning')
    expect(notify.text.length).toBeGreaterThan(0)
    expect(notify.text).not.toBe('undefined')
  })

  /**
   * `reason: 'output_limit'` — ответ сжатия обрезан лимитом вывода. Причина
   * преодолимая, поэтому пользователь видит подсказку с действием, а не
   * технический текст ядра («ответ обрезан лимитом»).
   */
  it('reason: output_limit — отдельный понятный текст вместо технического', () => {
    dispatch(failedEvent({
      reason: 'output_limit',
      message: 'Compression response was cut off by the output limit',
      mode: 'compaction',
      phase: 'mid_turn',
    }))

    expect(useChatStore.getState().summarizationPendingBySession[SID]).toBe(false)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    const notify = lastNotify()
    expect(notify.type).toBe('warning')
    expect(notify.category).toBe('error')
    expect(notify.sessionId).toBe(SID)
    expect(notify.text).toBe(i18nText('notify.compactionFailed.outputLimit'))
    expect(notify.text).not.toBe('Compression response was cut off by the output limit')
  })
})
