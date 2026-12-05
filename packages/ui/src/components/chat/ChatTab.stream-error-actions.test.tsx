/**
 * Действия плашки финальной ошибки по смыслу типа (аддендум ADR-041,
 * 2026-12-02): у тупиков «Повторить» нет — вместо неё осмысленное действие.
 *
 *  - `context_length` → «Сжать контекст»: `synthApi.compactContext(sessionId)`,
 *    на успехе — уведомление с `after_tokens` и обновление индикатора окна;
 *  - `output_limit` → «Настроить лимит вывода»: правая панель открывается на
 *    вкладке «Параметры» (`SessionSettingsTab` с `maxTokens`).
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
import { useUIStore } from '@/stores/useUIStore'
import { notifyMessage } from '@/hooks/useNotification'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import type { CenterTab } from '@/stores/useUIStore'

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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
      compactContext: vi.fn(),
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
const TAB: CenterTab = { id: 'chat-s1', type: 'chat', title: 'Session', data: { sessionId: SESSION } }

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
    created_at: '2026-12-02T00:00:00.000Z',
  }
}

function finalError(errorType: string, error: string): FinalStreamError {
  return { streamId: 'stream-1', error, errorType, live: true }
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mountWithError(error: FinalStreamError): Promise<HTMLElement> {
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({
    messages: [userMsg('u-1', 1, 'question')],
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
  await act(async () => {
    useChatStore.getState().setFinalStreamError(SESSION, error)
  })
  await flush()
  return container
}

function panelButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  const panel = container.querySelector<HTMLElement>('[data-testid="stream-error-panel"]')
  if (!panel) return undefined
  return Array.from(panel.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  useSessionsStore.setState({
    sessions: [{ id: SESSION, name: 'Session', project_id: null, session_origin: null, status: { blocked: null } } as never],
  })
  useUIStore.setState({ rightPanelTab: 'context' })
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

describe('ChatTab — действие плашки по смыслу типа ошибки', () => {
  it('context_length: «Compact context» вызывает compactContext и обновляет заполнение окна', async () => {
    vi.mocked(synthApi.compactContext).mockResolvedValue({
      compressed: true,
      before_tokens: 190_000,
      after_tokens: 40_000,
    } as never)
    const container = await mountWithError(finalError('context_length', 'context window exceeded'))

    // Тупик не получает «Повторить» — только смысловое действие.
    expect(panelButton(container, 'Retry')).toBeUndefined()
    const compact = panelButton(container, 'Compact context')
    expect(compact).toBeDefined()

    await act(async () => {
      compact!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(synthApi.compactContext).toHaveBeenCalledWith(SESSION)
    // Индикатор окна обновлён ответом сервера (как в диалоге подтверждения).
    expect(useChatStore.getState().contextUsageBySession[SESSION]?.tokens).toBe(40_000)
    // Уведомление об успехе — с числом токенов.
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', text: expect.stringContaining('40000') }),
    )
  })

  it('context_length: «сжимать нечего» → info-уведомление, без обновления окна', async () => {
    vi.mocked(synthApi.compactContext).mockResolvedValue({
      compressed: false,
      reason: 'too_short',
    } as never)
    const container = await mountWithError(finalError('context_length', 'context window exceeded'))

    const compact = panelButton(container, 'Compact context')
    await act(async () => {
      compact!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }))
    expect(useChatStore.getState().contextUsageBySession[SESSION]).toBeUndefined()
  })

  it('context_length: ошибка сервера → тост ошибки (плашка остаётся)', async () => {
    vi.mocked(synthApi.compactContext).mockRejectedValue(new Error('boom'))
    const container = await mountWithError(finalError('context_length', 'context window exceeded'))

    const compact = panelButton(container, 'Compact context')
    await act(async () => {
      compact!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    expect(container.querySelector('[data-testid="stream-error-panel"]')).not.toBeNull()
  })

  it('output_limit: «Adjust output limit» открывает правую панель на вкладке params', async () => {
    const container = await mountWithError(finalError('output_limit', 'finish_reason: length'))

    expect(panelButton(container, 'Retry')).toBeUndefined()
    const open = panelButton(container, 'Adjust output limit')
    expect(open).toBeDefined()

    await act(async () => {
      open!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    const ui = useUIStore.getState()
    expect(ui.rightPanelTab).toBe('params')
    expect(ui.rightPanel.isOpen).toBe(true)
  })

  it('access_denied: 403 остаётся повторяемым — «Retry» вызывает повтор хода', async () => {
    vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'retried' } as never)
    const container = await mountWithError(
      finalError('access_denied', 'OpenAI API error 403: 403 Forbidden'),
    )

    const retry = panelButton(container, 'Retry')
    expect(retry).toBeDefined()
    await act(async () => {
      retry!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(synthApi.recoveryRetry).toHaveBeenCalledWith(SESSION)
  })

  it('no_user_query: подсказка без кнопок — «Retry» не показывается', async () => {
    const container = await mountWithError(finalError('no_user_query', 'no user query found in messages'))
    const panel = container.querySelector<HTMLElement>('[data-testid="stream-error-panel"]')
    expect(panel).not.toBeNull()
    // Действий нет; переключатель «Детали» — не действие.
    expect(Array.from(panel!.querySelectorAll('button'))
      .filter((b) => b.getAttribute('data-testid') !== 'stream-error-panel-details')).toHaveLength(0)
    expect(panel!.textContent).toContain('Write a new message')
  })

  it('notifyMessage из композера не задействован (действие идёт через useNotification)', async () => {
    vi.mocked(synthApi.compactContext).mockResolvedValue({ compressed: true, after_tokens: 10 } as never)
    const container = await mountWithError(finalError('context_length', 'ctx'))
    const compact = panelButton(container, 'Compact context')
    await act(async () => {
      compact!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()
    expect(vi.mocked(notifyMessage)).not.toHaveBeenCalled()
  })
})
