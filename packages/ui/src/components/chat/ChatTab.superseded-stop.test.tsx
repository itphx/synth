/**
 * ADR-149 × ADR-150: **помеченная остановка — не ошибка** (правило —
 * `lib/stopRecord.ts`).
 *
 * Репорт, из которого выросло правило: после рестарта ход продолжен
 * автоматически, в ленте появилась строка «Работа восстановлена после
 * рестарта», а метка `superseded_by_resume` ставилась только ядром —
 * потребители UI её либо читали сами (`ChatMessage`), либо не читали вовсе
 * (`ChatTab.lastSessionError`). Второе работало **по совпадению**: последним в
 * истории обычно идёт `restart_resumed`, и до плашки «Продолжить» дело не
 * доходило. Здесь проверяется именно помеченная запись, стоящая **последней**:
 *
 *  - кнопки «Продолжить» нет (иначе сервер ответил бы `409 LOCKED` — ход уже
 *    идёт);
 *  - сессия не выглядит сбойной: блок в ленте — компактная info-строка, не
 *    красная карточка ошибки.
 *
 * Второй тест — контрастный (без метки плашка обязана быть): без него первый
 * проходил бы и при полностью отключённом `SubagentResumeBar`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { useChatStore } from '@/stores/chatStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { resetChatStore } from '@/stores/testUtils'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import type { CenterTab } from '@/stores/useUIStore'
import type { MessageData } from '@/stores/chatStore'

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getSessionMessages: vi.fn(),
      getAgents: vi.fn(),
      getSession: vi.fn(),
      resumeSubagent: vi.fn(),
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

const SESSION = 'child-1'
const TAB: CenterTab = {
  id: 'chat-child-1',
  type: 'chat',
  title: 'Сабагент',
  data: { sessionId: SESSION },
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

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
  useSessionsStore.setState({ sessions: [] } as never)
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({ messages: [], session_id: SESSION } as never)
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: 'subagent',
    pending_messages: [],
    sticky_notes: [],
  } as never)
  vi.mocked(synthApi.resumeSubagent).mockResolvedValue({ status: 'started' } as never)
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

/**
 * Durable-запись остановки (ADR-150) — `role:'user'`, маркер в metadata.
 *
 * `superseded: true` — ту же запись ядро пометило `superseded_by_resume`
 * (ход продолжен автоматически после рестарта).
 */
function stopRecord(superseded: boolean): MessageData {
  return {
    index: 1,
    id: 'msg-stop',
    role: 'user',
    content: '<execution_stopped reason="provider_error" error_type="unknown">\nThis operation was aborted\n</execution_stopped>',
    author: 'System',
    created_at: '2026-11-30T10:00:00Z',
    metadata: {
      type: 'execution_stopped',
      reason: 'provider_error',
      error_type: 'unknown',
      ...(superseded
        ? { superseded_by_resume: true, resumed_message_id: 'm-resume', resumed_at: '2026-11-30T10:00:05Z' }
        : {}),
    },
    disabled: false,
    pinned: false,
    hidden: false,
  }
}

/** Дочерняя сессия с единственной (последней) записью остановки в истории. */
async function mountChildWithStop(superseded: boolean): Promise<HTMLElement> {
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
  act(() => {
    useChatStore.getState().setMessages(SESSION, [stopRecord(superseded)] as never)
  })
  await flush(2)
  return container
}

/** Кнопка «Продолжить» плашки остановки. */
function resumeButton(container: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === enDict['chat.subagent.resume'],
  )
}

/** Классы блока записи остановки в ленте (тон). */
function stopBoxClass(container: HTMLElement): string {
  return container.querySelector('[role="group"]')?.className ?? ''
}

describe('помеченная остановка (superseded_by_resume) — не ошибка', () => {
  it('последняя запись помечена → кнопки «Продолжить» нет, лента нейтральна', async () => {
    const container = await mountChildWithStop(true)

    // Правило сработало в плашке: продолжать нечего, ход уже идёт.
    expect(resumeButton(container)).toBeUndefined()
    // И в ленте: это справка о продолжении, а не красная карточка сбоя.
    expect(container.textContent).toContain('resumed after restart')
    expect(stopBoxClass(container)).not.toContain('bg-destructive')
    expect(container.textContent).not.toContain('This operation was aborted')
  })

  it('контраст: без метки та же запись даёт «Продолжить» (тест не вакуумный)', async () => {
    const container = await mountChildWithStop(false)

    expect(resumeButton(container)).toBeTruthy()
    expect(container.textContent).toContain('Stopped: provider error')
    expect(stopBoxClass(container)).toContain('bg-destructive')
  })
})
