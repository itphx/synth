/**
 * Показ плашки финальной ошибки (`StreamErrorPanel`) согласован с durable
 * исходом последнего хода (`status.last_turn`, `ChatTab.showFinalError`).
 *
 * Плашка — клиентское состояние, а истина об исходе хода — серверная. Правило:
 *  - `outcome === 'error'` → плашка есть (её видит и другое устройство);
 *  - `live: true` (ход упал в этом клиенте прямо сейчас) → плашка есть сразу, не
 *    дожидаясь серверной сводки;
 *  - durable «не ошибка» и `live` не поднят → плашки нет: старое `stream.error`,
 *    пришедшее догоном, не воскрешает её;
 *  - durable-записи нет (legacy) → плашка есть.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { useChatStore, type FinalStreamError, type MessageData } from '@/stores/chatStore'
import { resetChatStore } from '@/stores/testUtils'
import { useSessionsStore } from '@/stores/sessionsStore'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import type { CenterTab } from '@/stores/useUIStore'

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getSessionMessages: vi.fn(),
      getSessionMessage: vi.fn(),
      getAgents: vi.fn(),
      getSession: vi.fn(),
      toggleMessage: vi.fn(),
      enqueueMessage: vi.fn(),
      recoveryRetry: vi.fn(),
    },
  }
})

vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))
vi.mock('@/components/ui/OverlayScrollbar', () => ({ OverlayScrollbar: () => null }))
vi.mock('./ModelSelector', () => ({ ModelSelector: () => null }))
vi.mock('./AgentModeSelector', () => ({ AgentModeSelector: () => null }))
vi.mock('./PlanActModeToggle', () => ({ PlanActModeToggle: () => null }))
vi.mock('./ReasoningLevelSelector', () => ({ ReasoningLevelSelector: () => null }))

if (typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = () => {}
}
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION = 's1'
const TAB: CenterTab = { id: 'chat-s1', type: 'chat', title: 'Сессия', data: { sessionId: SESSION } }

const roots: Array<{ root: Root; container: HTMLElement }> = []

function userMsg(id: string, ord: number, content: string): MessageData {
  return {
    index: ord - 1,
    id,
    seq: ord,
    ord,
    role: 'user',
    content,
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-03T00:00:00.000Z',
  }
}

function assistantMsg(id: string, ord: number): MessageData {
  return {
    index: ord - 1,
    id,
    seq: ord,
    ord,
    role: 'assistant',
    content: 'ответ',
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-03T00:00:01.000Z',
  }
}

function finalError(overrides: Partial<FinalStreamError> = {}): FinalStreamError {
  return {
    streamId: 'stream-1',
    error: 'boom',
    errorType: 'network_error',
    // Плашка поставлена по durable-согласию (локального хода нет) — так выглядит
    // состояние после догона журнала или на другом устройстве.
    live: false,
    ...overrides,
  }
}

function setSessionSummary(status: Record<string, unknown>): void {
  useSessionsStore.setState({
    sessions: [{ id: SESSION, name: 'Сессия', project_id: null, session_origin: null, status } as never],
  })
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  setSessionSummary({ blocked: null })
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: null,
    pending_messages: [],
    sticky_notes: [],
    status: {},
    current_stream: null,
  } as never)
  vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'retried' } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

async function mountWith(
  messages: MessageData[],
  error: FinalStreamError,
  status: Record<string, unknown>,
): Promise<HTMLElement> {
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({
    messages,
    session_id: SESSION,
    has_more: false,
    next_before: null,
  } as never)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatTab tab={TAB} />
      </I18nProvider>,
    )
  })
  await flush()
  // Сводка — после монтирования: загрузка детали кладёт свою копию сессии в стор.
  setSessionSummary(status)
  await flush()
  await act(async () => {
    useChatStore.getState().setFinalStreamError(SESSION, error)
  })
  await flush()
  return container
}

function panel(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="stream-error-panel"]')
}

describe('ChatTab — плашка финальной ошибки vs durable `status.last_turn`', () => {
  it('durable-исход «error» → плашка отрисована (так её видит другое устройство)', async () => {
    const container = await mountWith(
      [userMsg('u-1', 1, 'вопрос')],
      finalError({ live: false }),
      { blocked: null, last_turn: { outcome: 'error', reason: 'provider_error', at: '2026-11-03T00:00:05.000Z' } },
    )
    expect(panel(container)).not.toBeNull()
  })

  it('durable-исход «completed» и плашка не живая → плашки нет', async () => {
    const container = await mountWith(
      [userMsg('u-1', 1, 'вопрос'), assistantMsg('a-1', 2)],
      finalError({ live: false }),
      { blocked: null, last_turn: { outcome: 'completed', at: '2026-11-03T00:00:20.000Z' } },
    )
    expect(panel(container)).toBeNull()
  })

  it.each(['limit', 'stopped', 'cancelled'])('durable-исход «%s» и плашка не живая → плашки нет', async (outcome) => {
    const container = await mountWith(
      [userMsg('u-1', 1, 'вопрос')],
      finalError({ live: false }),
      { blocked: null, last_turn: { outcome, at: '2026-11-03T00:00:20.000Z' } },
    )
    expect(panel(container)).toBeNull()
  })

  it('живая ошибка (`live: true`): durable ещё говорит «completed» → плашка есть сразу', async () => {
    // Финализатор пишет `status.last_turn` уже после `stream.error`: в этот
    // момент в сторе ещё прошлый ход. Живая ошибка показывается, не дожидаясь
    // сводки.
    const container = await mountWith(
      [userMsg('u-1', 1, 'вопрос'), assistantMsg('a-1', 2)],
      finalError({ live: true }),
      { blocked: null, last_turn: { outcome: 'completed', at: '2026-11-03T00:00:01.000Z' } },
    )
    expect(panel(container)).not.toBeNull()
  })

  it('исхода хода нет вовсе (legacy) → плашка есть', async () => {
    const container = await mountWith([userMsg('u-1', 1, 'вопрос')], finalError(), { blocked: null })
    expect(panel(container)).not.toBeNull()
  })

  it('ЗАПОЗДАВШИЙ ДОГОН: durable «completed», плашка не живая → плашки нет', async () => {
    // Старое `stream.error` пришло догоном после успешного продолжения хода:
    // `transportStore` ставит такую плашку с `live: false` (или не ставит вовсе),
    // durable-исход — `completed` → показывать нечего.
    const container = await mountWith(
      [userMsg('u-1', 1, 'вопрос'), assistantMsg('a-1', 2)],
      finalError({ live: false }),
      { blocked: null, last_turn: { outcome: 'completed', at: '2026-11-03T00:00:20.000Z' } },
    )
    expect(panel(container)).toBeNull()
  })
})
