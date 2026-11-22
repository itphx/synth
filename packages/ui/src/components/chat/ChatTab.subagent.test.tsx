/**
 * ChatTab: вкладка дочерней сессии (саб-агента).
 *
 * Решение владельца: **пользовательский ввод в дочернюю сессию запрещён**
 * (UI + ядро). В дочернюю сессию пишет только родительский агент (тул `task`,
 * `delivery: steer|queue`); человек в неё не пишет, ядро отвечает
 * `403 SUBAGENT_INPUT_BLOCKED`.
 *
 * Поэтому в дочерней сессии:
 *  - композера нет — вместо него плашка «Только чтение — это сессия сабагента»;
 *  - действия ленты (переключить/закрепить/удалить/повторить) скрыты.
 *
 * Служебные пути при этом **работают**: плашка «Продолжить»
 * (`SubagentResumeBar`) у сбоя прогона зовёт `resumeSubagent` — служебный
 * путь восстановления, его запрет ввода не ломает.
 *
 * PROP-143: durable-запись остановки (`metadata.type='execution_stopped'`) —
 * причина показа плашки «Продолжить»: кнопка есть только у сбоев прогона
 * (`provider_error`/`internal`/`empty`); у причин-ограничителей
 * (`steps_limit`/`context_budget`/`output_limit`) и у `stopped_by_user` её нет —
 * продолжение идёт новым сообщением. Причину показывает служебный блок в ленте,
 * плашка — только действие (текст причины не дублируется).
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
  // Стор сессий — источник истины о происхождении; чистим, чтобы состояние
  // одного теста не влияло на следующий.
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
 * Durable-запись остановки хода (PROP-143): служебное user-сообщение с
 * `metadata.type='execution_stopped'` и причиной в `metadata.reason`.
 */
function stopRecord(reason: string) {
  return {
    index: 1,
    id: 'msg-stop',
    role: 'user',
    content: `<execution_stopped reason="${reason}">\nтекст провайдера\n</execution_stopped>`,
    author: 'System',
    metadata: { type: 'execution_stopped', reason },
    disabled: false,
    pinned: false,
  }
}

/**
 * Обычное сообщение ленты (реплика родителя/агента) — на нём видны действия
 * (`MessageActions`), которые в дочерней сессии должны быть скрыты.
 */
function userMessage(id = 'msg-user', content = 'сделай вот это') {
  return {
    index: 1,
    id,
    role: 'user',
    content,
    author: 'Agent',
    metadata: {},
    disabled: false,
    pinned: false,
  }
}

/** Вкладка дочерней сессии; при `reason` — с записью остановки в истории. */
async function mountSubagent(reason?: string): Promise<HTMLElement> {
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

  if (reason) {
    act(() => {
      useChatStore.getState().setMessages(SESSION, [stopRecord(reason)] as never)
    })
    await flush(2)
  }
  return container
}

/** Кнопка «Продолжить» плашки остановки. */
function resumeButton(container: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Resume',
  )
}

/** Заголовки кнопок действий ленты (`MessageActions`). */
function actionTitles(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.message-actions button')).map(
    (b) => b.getAttribute('title') || '',
  )
}

describe('ChatTab — вкладка дочерней сессии (PROP-142/143)', () => {
  it('дочерняя сессия: композера нет, заглушка «только чтение» на месте', async () => {
    const container = await mountSubagent()

    // Поля ввода нет — ввод пользователя в ребёнка запрещён.
    expect(container.querySelector('textarea')).toBeNull()
    // Плашка read-only с текстом про сабагента (не про недоступную сессию).
    expect(container.textContent).toContain('Read-only — this is a subagent session')
    expect(container.textContent).not.toContain('Session is unavailable')
    expect(container.querySelector('[data-testid="chat-readonly-zone"]')).not.toBeNull()
  })

  it('обычная сессия: композер на месте (регресс)', async () => {
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: SESSION,
      settings: {},
      session_origin: 'user',
      parent_id: null,
      pending_messages: [],
      sticky_notes: [],
    } as never)

    const container = await mountSubagent()

    expect(container.querySelector('textarea')).not.toBeNull()
    expect(container.textContent).not.toContain('Read-only — this is a subagent session')
  })

  it('дочерняя сессия: действия ленты скрыты (toggle/pin/delete/retry нет)', async () => {
    const container = await mountSubagent()
    act(() => {
      useChatStore.getState().setMessages(SESSION, [userMessage()] as never)
    })
    await flush(2)

    const titles = actionTitles(container)
    // Копирование и форк остаются (они не меняют состояние сессии).
    expect(titles).toContain(enDict['chat.actions.copyHint'])
    expect(titles).toContain(enDict['chat.actions.fork'])
    // Изменяющие действия скрыты.
    expect(titles).not.toContain(enDict['chat.actions.toggleOff'])
    expect(titles).not.toContain(enDict['chat.actions.pin'])
    expect(titles).not.toContain(enDict['chat.actions.delete'])
    expect(titles).not.toContain(enDict['chat.actions.retry'])
  })

  it('обычная сессия: действия ленты на месте (регресс)', async () => {
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: SESSION,
      settings: {},
      session_origin: 'user',
      parent_id: null,
      pending_messages: [],
      sticky_notes: [],
    } as never)

    const container = await mountSubagent()
    act(() => {
      useChatStore.getState().setMessages(SESSION, [userMessage()] as never)
    })
    await flush(2)

    const titles = actionTitles(container)
    expect(titles).toContain(enDict['chat.actions.toggleOff'])
    expect(titles).toContain(enDict['chat.actions.pin'])
    expect(titles).toContain(enDict['chat.actions.delete'])
    expect(titles).toContain(enDict['chat.actions.retry'])
  })

  it('execution_stopped (provider_error) → плашка «Продолжить», клик зовёт resumeSubagent', async () => {
    const container = await mountSubagent('provider_error')

    // Причина — в служебном блоке ленты, а не в плашке.
    expect(container.textContent).toContain('Stopped: provider error')
    expect(container.textContent).not.toContain('Subagent stopped')
    const btn = resumeButton(container)
    expect(btn).toBeTruthy()

    await act(async () => {
      btn!.click()
    })
    await flush()

    expect(synthApi.resumeSubagent).toHaveBeenCalledTimes(1)
    expect(synthApi.resumeSubagent).toHaveBeenCalledWith(SESSION)
  })

  it('execution_stopped (stopped_by_user) → плашки нет, «Продолжить» нет', async () => {
    const container = await mountSubagent('stopped_by_user')

    expect(container.textContent).toContain('Interrupted: stopped by the user')
    expect(resumeButton(container)).toBeUndefined()
    expect(synthApi.resumeSubagent).not.toHaveBeenCalled()
  })

  /**
   * Регресс: происхождение берётся из **стора сессий** (список уже несёт
   * `session_origin`), а не только из локального состояния, заполняемого
   * после `await` детали. Если деталь не загрузилась (сеть/5xx), в основной
   * сессии не должно остаться чужое `'subagent'` — иначе композер пропадал
   * бы до перезагрузки страницы.
   */
  it('после дочерней сессии ввод в основной не пропадает при сбое детали', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })

    // 1. Открываем дочернюю сессию: локальное состояние становится 'subagent'.
    await act(async () => {
      root.render(<I18nProvider><ChatTab tab={TAB} /></I18nProvider>)
    })
    await flush()
    expect(container.querySelector('textarea')).toBeNull()

    // 2. Переключаемся на основную; деталь сессии падает (5xx), поэтому
    //    локальное `sessionOrigin` обновиться не может. Стор знает, что
    //    сессия обычная — ввод обязан вернуться.
    const MAIN = 'main-2'
    vi.mocked(synthApi.getSession).mockRejectedValue({ status: 500 } as never)
    useSessionsStore.setState({
      sessions: [{
        id: MAIN,
        name: 'Основная',
        parent_id: null,
        session_origin: 'user',
        settings: {},
        pending_messages: [],
        sticky_notes: [],
      } as never],
    })
    await act(async () => {
      root.render(
        <I18nProvider>
          <ChatTab tab={{ ...TAB, id: `chat-${MAIN}`, title: 'Основная', data: { sessionId: MAIN } }} />
        </I18nProvider>,
      )
    })
    await flush()

    expect(container.querySelector('textarea')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-readonly-zone"]')).toBeNull()
  })

  it('без записи остановки плашки нет', async () => {
    const container = await mountSubagent()

    expect(resumeButton(container)).toBeUndefined()
  })

  /**
   * Регресс: состояние происхождения принадлежит сессии, а не инстансу
   * компонента. `CenterPanel` рендерит `<ChatTab>` с `key` по вкладке, но и
   * без перемонтирования смена `sessionId` обязана сбрасывать прежний
   * `sessionOrigin`: иначе после дочерней сессии композер оставался бы
   * заблокированным в основной до перезагрузки страницы.
   */
  it('смена сессии на обычную возвращает композер (тот же инстанс)', async () => {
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
    // Дочерняя сессия — композера нет.
    expect(container.querySelector('textarea')).toBeNull()

    // Тот же инстанс получает вкладку **другой** (обычной) сессии.
    const MAIN = 'main-1'
    vi.mocked(synthApi.getSession).mockResolvedValue({
      id: MAIN,
      settings: {},
      session_origin: 'user',
      parent_id: null,
      pending_messages: [],
      sticky_notes: [],
    } as never)
    await act(async () => {
      root.render(
        <I18nProvider>
          <ChatTab tab={{ ...TAB, id: `chat-${MAIN}`, title: 'Основная', data: { sessionId: MAIN } }} />
        </I18nProvider>,
      )
    })
    await flush()

    expect(container.querySelector('textarea')).not.toBeNull()
    expect(container.textContent).not.toContain('Read-only — this is a subagent session')
  })
})
