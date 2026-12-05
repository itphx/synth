/**
 * «Повторить» после финальной ошибки хода — продолжение **того же** хода.
 *
 * Регрессия (репорт владельца): прежняя реализация комбинировала
 * `toggleMessage` (отключить упавшую user-реплику) + `enqueueMessage`
 * (отправить её текст заново). Отключённая реплика гасит **весь свой ход**
 * (`suppressDisabledTurns`), поэтому из контекста модели исчезали все уже
 * сделанные шаги и их tool-результаты, и агент выполнял работу заново —
 * «прерван после 100+ шагов, а повторяется последняя реплика».
 *
 * Новый контракт: один серверный вызов `POST /sessions/:id/recovery/retry`
 * (resume того же хода). Здесь проверяем:
 *  - «Повторить» зовёт `recoveryRetry` и НЕ трогает историю
 *    (`toggleMessage`/`enqueueMessage` не вызываются);
 *  - `202` → плашка снята, тост «повтор отправлен»;
 *  - `200 nothing_to_resume` → плашка снята (устарела) + информационный тост;
 *  - плашка не рендерится, если durable `last_turn` говорит «не ошибка».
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

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
}))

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
      dismissSessionError: vi.fn(),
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
const TAB: CenterTab = {
  id: 'chat-s1',
  type: 'chat',
  title: 'Сессия',
  data: { sessionId: SESSION },
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

function userMsg(id: string, ord: number, content: string, extra: Partial<MessageData> = {}): MessageData {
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
    ...extra,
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
    ...overrides,
  }
}

/** Сводка сессии в сторе — источник durable `status.last_turn`. */
function setSessionSummary(status: Record<string, unknown>): void {
  useSessionsStore.setState({
    sessions: [{
      id: SESSION,
      name: 'Сессия',
      project_id: null,
      session_origin: null,
      status,
    } as never],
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
  vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'retried', message_id: 'u-new', stream_id: 'stream-1' } as never)
  vi.mocked(synthApi.dismissSessionError).mockResolvedValue({ dismissed_turn_key: null } as never)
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

/** Смонтировать вкладку с готовой лентой и плашкой финальной ошибки. */
async function mountWith(
  messages: MessageData[],
  error: FinalStreamError | null,
  opts: { status?: Record<string, unknown> } = {},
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
  // Сводка сессии — **после** монтирования: загрузка детали кладёт свою копию
  // сессии в стор (`upsertSession`) и без `last_turn` обнулила бы исход хода.
  if (opts.status) {
    setSessionSummary(opts.status)
    await flush()
  }
  if (error) {
    await act(async () => {
      useChatStore.getState().setFinalStreamError(SESSION, error)
    })
  }
  await flush()
  return container
}

function retryButton(container: HTMLElement): HTMLButtonElement | undefined {
  const panel = container.querySelector<HTMLElement>('[data-testid="stream-error-panel"]')
  if (!panel) return undefined
  return Array.from(panel.querySelectorAll('button'))
    .find((b) => (b.textContent ?? '').trim() === 'Retry') as HTMLButtonElement | undefined
}

async function clickRetry(container: HTMLElement): Promise<void> {
  const button = retryButton(container)
  expect(button).toBeTruthy()
  await act(async () => {
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

describe('ChatTab — «Повторить» продолживает тот же ход (серверный resume)', () => {
  it('зовёт recoveryRetry и НЕ трогает историю (без toggleMessage/enqueueMessage)', async () => {
    const container = await mountWith(
      [userMsg('u-old', 1, 'давний вопрос'), assistantMsg('a-old', 2), userMsg('u-new', 3, 'текущий вопрос')],
      finalError({ messageId: 'u-new', turnId: 't2' }),
    )

    await clickRetry(container)

    expect(synthApi.recoveryRetry).toHaveBeenCalledTimes(1)
    expect(synthApi.recoveryRetry).toHaveBeenCalledWith(SESSION)
    // Ключевая регрессия: упавшая реплика НЕ отключается и текст заново не
    // отправляется — иначе модель теряет сделанные шаги хода.
    expect(synthApi.toggleMessage).not.toHaveBeenCalled()
    expect(synthApi.enqueueMessage).not.toHaveBeenCalled()
    // Плашка снята, тост «повтор отправлен».
    expect(useChatStore.getState().finalErrorBySession[SESSION]).toBeNull()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Request sent again',
    }))
  })

  it('nothing_to_resume → плашка снята (устарела) + информационный тост', async () => {
    vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'nothing_to_resume' } as never)
    const container = await mountWith(
      [userMsg('u-old', 1, 'давний вопрос'), assistantMsg('a-old', 2)],
      finalError({ messageId: 'u-new', turnId: 't2' }),
    )

    await clickRetry(container)

    expect(synthApi.toggleMessage).not.toHaveBeenCalled()
    expect(synthApi.enqueueMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().finalErrorBySession[SESSION]).toBeNull()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Nothing to retry: turn not found',
    }))
  })

  it('409 LOCKED → тост «сессия занята», плашка снята оптимистично', async () => {
    // Плашка снимается **сразу** при нажатии (иначе человек видел «кнопка не
    // нажалась» и жал повторно). 409 означает «ход уже идёт» — работа идёт,
    // красная плашка «Остановлено» соврала бы; вернуть её может только новый
    // терминальный исход (событие/сводка).
    vi.mocked(synthApi.recoveryRetry).mockRejectedValue(
      Object.assign(new Error('locked'), { status: 409, code: 'LOCKED' }),
    )
    const container = await mountWith(
      [userMsg('u-new', 1, 'текущий вопрос')],
      finalError({ messageId: 'u-new', turnId: 't2' }),
    )

    await clickRetry(container)

    expect(useChatStore.getState().finalErrorBySession[SESSION]).toBeNull()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Session is busy — try again after the turn finishes',
    }))
  })
})

describe('ChatTab — плашка согласована с durable-исходом последнего хода', () => {
  it('последний ход завершился успешно позже ошибки → плашки нет', async () => {
    // Догон журнала (ADR-118 §6) принёс старое `stream.error`, а durable-исход
    // последнего хода — `completed` (ход успешно продолжился).
    const container = await mountWith(
      [userMsg('u-new', 1, 'текущий вопрос'), assistantMsg('a-new', 2)],
      finalError({ messageId: 'u-new', turnId: 't2' }),
      {
        status: {
          blocked: null,
          last_turn: { outcome: 'completed', at: '2026-11-03T00:00:20.000Z' },
        },
      },
    )

    expect(container.querySelector('[data-testid="stream-error-panel"]')).toBeNull()
  })

  it('durable-исход — ошибка → плашка есть', async () => {
    const container = await mountWith(
      [userMsg('u-new', 1, 'текущий вопрос')],
      finalError({ messageId: 'u-new', turnId: 't2' }),
      {
        status: {
          blocked: null,
          last_turn: { outcome: 'error', reason: 'provider_error', at: '2026-11-03T00:00:05.000Z' },
        },
      },
    )

    expect(container.querySelector('[data-testid="stream-error-panel"]')).not.toBeNull()
  })

  it('durable-запись «completed», но ошибка живая (`live: true`) → плашку показываем сразу', async () => {
    // Финализатор ещё не переписал исход: в сторе последний ход — прошлый
    // (`completed`), а упал текущий. Живая ошибка показывается, не дожидаясь
    // серверной сводки.
    const container = await mountWith(
      [userMsg('u-new', 1, 'текущий вопрос')],
      finalError({ messageId: 'u-new', turnId: 't2', live: true }),
      {
        status: {
          blocked: null,
          last_turn: { outcome: 'completed', at: '2026-11-03T00:00:01.000Z' },
        },
      },
    )

    expect(container.querySelector('[data-testid="stream-error-panel"]')).not.toBeNull()
  })
})

/**
 * Пока идёт цикл автоповтора, красная плашка «Остановлено» не показывается.
 *
 * Репорт владельца: нажал «Повторить», идёт 3/5, а баннер с кнопкой на месте.
 * В окне backoff ход ещё не открыт (`turn.finished` прошлого хода пришёл,
 * `turn.started` новой попытки — нет), поэтому `turnRunning` ложно говорил
 * «ход не идёт», и durable-плашка (проекция `status.last_turn`) показывалась
 * рядом с жёлтым баннером повтора.
 */
describe('ChatTab — плашка ошибки и активный автоповтор', () => {
  it('идёт повтор → durable-плашки нет (ошибка уже обрабатывается)', async () => {
    const container = await mountWith(
      [userMsg('u-new', 1, 'текущий вопрос')],
      null,
      {
        // Серверный исход последнего хода — ошибка (durable-проекция плашки).
        status: { last_turn: { outcome: 'error', at: '2026-12-05T08:00:00.000Z' } },
      },
    )
    // До повтора плашка есть.
    expect(container.querySelector('[data-testid="stream-error-panel"]')).not.toBeNull()

    act(() => {
      useChatStore.getState().setStreamRetry(SESSION, {
        attempt: 3,
        maxRetries: 5,
        retryInMs: 5000,
        retryAt: Date.now() + 5000,
      })
    })

    expect(container.querySelector('[data-testid="stream-error-panel"]')).toBeNull()
  })
})
