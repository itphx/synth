/**
 * ChatTab: `409 CONTEXT_WINDOW_EXCEEDED` от `POST /prompt` — диалог, а не ошибка.
 *
 * Отказ приходит, когда окно кончилось между замером и ходом (гонка, нестандартный
 * клиент). UI обязан:
 *   • открыть тот же диалог подтверждения, что и при проактивном пороге;
 *   • не показывать технический текст сервера и тост «ошибка отправки»;
 *   • «Всё равно отправить» — повторить отправку с `allowOverContext: true`
 *     (флаг доходит до тела `POST /prompt`).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { resetChatStore } from '@/stores/testUtils'
import { useProvidersStore } from '@/stores/providersStore'
import { synthApi, type AgentInfo, type ProviderInfo } from '@/lib/api/synthApi'
import type { CenterTab } from '@/stores/useUIStore'

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getSessionMessages: vi.fn(),
      getAgents: vi.fn(),
      getSession: vi.fn(),
      enqueueMessage: vi.fn(),
    },
  }
})

const notify = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  useNotification: () => ({ notify }),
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

const provider: ProviderInfo = {
  name: 'on',
  type: 'openai',
  icon: '',
  url: '',
  model: '',
  enabled: true,
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(): Promise<{ container: HTMLElement }> {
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
  return { container }
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

async function send(container: HTMLElement, text = 'впритык'): Promise<void> {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement
  expect(textarea).toBeTruthy()
  await act(async () => {
    setTextareaValue(textarea, text)
  })
  const button = Array.from(container.querySelectorAll('button')).find(
    (element) => element.getAttribute('title') === enDict['chat.input.send'],
  ) as HTMLButtonElement | undefined
  expect(button).toBeTruthy()
  await act(async () => {
    button!.click()
  })
  await flush()
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(element as HTMLElement).click()
  })
  await flush()
}

const byTestId = (id: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${id}"]`)

/** Отказ сессии: контекст не влезает в окно модели. */
function contextOverflowError() {
  return Object.assign(new Error('context window exceeded'), {
    status: 409,
    code: 'CONTEXT_WINDOW_EXCEEDED',
    details: { used_tokens: 199_000, max_tokens: 200_000, percent: 100 },
  })
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  useProvidersStore.setState({
    providers: [provider],
    selectedProviderName: 'on',
    selectedModelName: 'good',
    models: [],
    modelGroups: [],
  })
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({ messages: [], session_id: SESSION } as never)
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: null,
    pending_messages: [],
    sticky_notes: [],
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

describe('ChatTab: 409 CONTEXT_WINDOW_EXCEEDED', () => {
  it('открывает диалог подтверждения и не показывает ошибку провайдера', async () => {
    vi.mocked(synthApi.enqueueMessage).mockRejectedValueOnce(contextOverflowError())
    const { container } = await mount()

    await send(container)

    expect(byTestId('context-confirm-send-anyway')).toBeTruthy()
    expect(byTestId('context-confirm-compact')).toBeTruthy()
    // Технический текст сервера не показан и тоста «ошибка отправки» нет.
    expect(document.body.textContent).not.toContain('context window exceeded')
    expect(notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining(enDict['chat.error.sendFailed']) }),
    )
    // Черновик остался в композере.
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('впритык')
  })

  it('«Всё равно отправить»: повтор уходит с allowOverContext', async () => {
    vi.mocked(synthApi.enqueueMessage)
      .mockRejectedValueOnce(contextOverflowError())
      .mockResolvedValueOnce({ messageId: 'm1', mode: 'queue', position: null })
    const { container } = await mount()

    await send(container)
    await click(byTestId('context-confirm-send-anyway'))

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(2)
    const firstOptions = vi.mocked(synthApi.enqueueMessage).mock.calls[0]![2] as
      | { allowOverContext?: boolean }
      | undefined
    const secondOptions = vi.mocked(synthApi.enqueueMessage).mock.calls[1]![2] as
      | { allowOverContext?: boolean }
      | undefined
    // Первая (неудавшаяся) попытка — без флага, подтверждённая — с флагом.
    expect(firstOptions?.allowOverContext).toBeUndefined()
    expect(secondOptions?.allowOverContext).toBe(true)
    expect(byTestId('context-confirm-send-anyway')).toBeNull()
    // Успешная отправка очищает черновик.
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  })
})
