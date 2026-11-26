/**
 * ChatTab: плашка **основной** сессии «Ход остановлен: исчерпан бюджет
 * автовосстановления» (ADR-149, остаток п.1).
 *
 * Контекст: автовосстановление прерванного хода ограничено бюджетом попыток
 * (`background.recovery`); когда бюджет исчерпан (или включён crash-loop),
 * инстанс больше не возобновляет ход сам. Durable-факт остановки показывает
 * лента (`execution_stopped`), а плашка — **действие**: ручной повтор
 * восстановления (`POST /sessions/:id/recovery/retry`), который сбрасывает
 * бюджет и запускает восстановление заново.
 *
 * Проверяется:
 *  - флаг `recovery_exhausted: false` → плашки нет (регресс: обычная сессия);
 *  - `true` + простой → плашка есть, клик зовёт `recoveryRetry` и перечитывает
 *    сессию (штатный путь обновления состояния);
 *  - `true`, но ход идёт (`activity: busy`) → плашки нет: сессия занята.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { useSessionsStore } from '@/stores/sessionsStore'
import { resetChatStore } from '@/stores/testUtils'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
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
      resumeSubagent: vi.fn(),
      recoveryRetry: vi.fn(),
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

const SESSION = 'main-1'
const TAB: CenterTab = {
  id: `chat-${SESSION}`,
  type: 'chat',
  title: 'Основная',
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

/**
 * DTO основной сессии: `status.recovery`/`recovery_exhausted` — аддитивные
 * поля ядра (ADR-149), `activity` — занятость сессии.
 */
function mainSession(opts: {
  exhausted: boolean
  attempts?: number
  activity?: 'idle' | 'busy' | 'retry'
}) {
  return {
    id: SESSION,
    name: 'Основная',
    settings: {},
    session_origin: 'user',
    parent_id: null,
    pending_messages: [],
    sticky_notes: [],
    status: {
      blocked: null,
      recovery: {
        attempts: opts.attempts ?? 0,
        attempts_at: [],
        last_at: null,
      },
      recovery_exhausted: opts.exhausted,
    },
    activity: { type: opts.activity ?? 'idle' },
  }
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  useSessionsStore.setState({ sessions: [] } as never)
  // История непустая — иначе основная сессия показывает центральный композер
  // (пустое состояние) и композерной зоны с плашками нет вовсе.
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({
    messages: [{
      index: 1,
      id: 'msg-1',
      role: 'user',
      content: 'привет',
      author: 'User',
      metadata: {},
      disabled: false,
      pinned: false,
    }],
    session_id: SESSION,
  } as never)
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue(mainSession({ exhausted: true, attempts: 2 }) as never)
  vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'resumed', stream_id: 'st-1' } as never)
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

async function mountMain(): Promise<HTMLElement> {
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
  return container
}

/** Плашка восстановления основной сессии. */
function banner(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-testid="chat-recovery-banner"]')
}

/** Кнопка «Повторить восстановление» (`RecoveryRetryButton`). */
function retryButton(container: HTMLElement): HTMLButtonElement | undefined {
  const el = container.querySelector('[data-testid="chat-recovery-retry"]')
  return (el as HTMLButtonElement | null) ?? undefined
}

describe('ChatTab — плашка повтора восстановления основной сессии (ADR-149)', () => {
  it('recovery_exhausted=false → плашки нет (регресс)', async () => {
    vi.mocked(synthApi.getSession).mockResolvedValue(mainSession({ exhausted: false }) as never)

    const container = await mountMain()

    expect(banner(container)).toBeNull()
    expect(retryButton(container)).toBeUndefined()
    expect(container.textContent).not.toContain('auto-recovery budget is exhausted')
  })

  it('recovery_exhausted=true + простой → плашка с числом попыток, клик зовёт recoveryRetry', async () => {
    const container = await mountMain()

    const panel = banner(container)
    expect(panel).not.toBeNull()
    // Тон — предупреждение (ограничитель, не сбой), см. `lib/stopReason.ts`.
    expect(panel!.className).toContain('status-warning')
    expect(panel!.textContent).toContain('Turn stopped: the auto-recovery budget is exhausted')
    expect(panel!.textContent).toContain('Automatic recovery attempts: 2')

    const btn = retryButton(container)
    expect(btn).toBeDefined()
    expect(btn!.textContent).toBe(enDict['chat.recovery.retry'])

    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush(2)

    expect(synthApi.recoveryRetry).toHaveBeenCalledTimes(1)
    expect(synthApi.recoveryRetry).toHaveBeenCalledWith(SESSION)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      text: enDict['chat.recovery.started'],
    }))
    // Штатное перечитывание: сессия запрошена при монтировании и после повтора.
    expect(vi.mocked(synthApi.getSession).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('recovery_exhausted=true, но ход идёт (activity=busy) → плашки нет', async () => {
    vi.mocked(synthApi.getSession).mockResolvedValue(
      mainSession({ exhausted: true, attempts: 3, activity: 'busy' }) as never,
    )

    const container = await mountMain()

    expect(banner(container)).toBeNull()
    expect(retryButton(container)).toBeUndefined()
    expect(synthApi.recoveryRetry).not.toHaveBeenCalled()
  })
})
