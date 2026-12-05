import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    resumeSubagent: vi.fn().mockResolvedValue({ status: 'started' }),
    stopGeneration: vi.fn().mockResolvedValue(undefined),
  },
}))

// Тосты наблюдаем моком: `nothing_to_resume` не должен давать тоста об ошибке.
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
  useNotification: () => ({ notify: vi.fn() }),
  notifyPendingActionSessions: vi.fn(),
}))

// useUIStore использует zustand persist (localStorage в jsdom-среде тестов
// недоступен в момент импорта модуля) — подменяем лёгким стабом вкладок.
vi.mock('@/stores/useUIStore', () => {
  const state = {
    centerTabs: [{ id: 'chat-parent', type: 'chat', title: 'Родитель', data: { sessionId: 'parent' } }],
    activeCenterTabId: 'chat-parent',
    openTab: vi.fn(),
  }
  const useUIStore = ((selector: (s: typeof state) => unknown) => selector(state)) as {
    (selector: (s: typeof state) => unknown): unknown
    getState: () => typeof state
    setState: (patch: Partial<typeof state>) => void
  }
  useUIStore.getState = () => state
  useUIStore.setState = (patch: Partial<typeof state>) => Object.assign(state, patch)
  return { useUIStore }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { SubagentPart, type SubagentPartData } from './SubagentPart'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/useUIStore'
import { notifyMessage } from '@/hooks/useNotification'
import { synthApi } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSubagent(partial: Partial<SubagentPartData>): SubagentPartData {
  return {
    name: 'researcher',
    sessionId: 'child-1234',
    callId: 'call-1',
    ...partial,
  }
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderSubagent(data: SubagentPartData, ownerSessionId: string): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SubagentPart subagent={data} />
      </I18nProvider>,
    )
  })
  void ownerSessionId
  return container
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  useChatStore.setState({
    subagentRetryBySession: {},
    subagentResumingBySession: {},
    childLastTurnBySession: {},
  })
  vi.mocked(synthApi.resumeSubagent).mockResolvedValue({
    status: 'started',
    child_session_id: 'child-1234',
    parent_session_id: 'parent',
    stream_id: 'st-1',
  })
  vi.mocked(notifyMessage).mockClear()
})

describe('SubagentPart: плашка ошибки внизу блока (B7)', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('isError + recoverable (server_error) → «Сабагент остановлен…» + кнопка «Продолжить»', async () => {
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'server_error' },
    }), 'parent')
    expect(container.textContent).toContain('Сабагент остановлен: ошибка провайдера')
    expect(container.textContent).toContain('попыток: 3/3')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()
  })

  it('клик «Продолжить» вызывает resumeSubagent по child_session_id', async () => {
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'rate_limit' },
    }), 'parent')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(synthApi.resumeSubagent).toHaveBeenCalledWith('child-1234')
  })

  it('context_length (повтор бессмыслен) → бара нет вовсе', async () => {
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 1, maxRetries: 3, errorType: 'context_length' },
    }), 'parent')
    // Бар — действие, а не справка: неповторяемую причину он не показывает
    // (факт сбоя остаётся durable-записью `execution_stopped` в ленте ребёнка).
    expect(container.textContent).not.toContain('Сабагент остановлен')
    expect(container.textContent).not.toContain('Продолжить')
  })

  it('retryable:false из metadata → бара нет (ядро само решило «не повторять»)', async () => {
    const container = await renderSubagent(makeSubagent({
      // `unknown` в таблице UI — recoverable, но ядро по тексту ошибки решило
      // иначе; приоритет у `metadata.retryable`.
      errorInfo: { isError: true, attempts: 1, maxRetries: 3, errorType: 'unknown', retryable: false },
    }), 'parent')
    expect(container.textContent).not.toContain('Сабагент остановлен')
    expect(container.textContent).not.toContain('Продолжить')
  })

  it('retryable:true перекрывает неклассифицированный errorType → бар с кнопкой', async () => {
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 1, maxRetries: 3, errorType: 'quota_exceeded', retryable: true },
    }), 'parent')
    expect(container.textContent).toContain('Сабагент остановлен')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()
  })

  it('durable-исход ребёнка `completed` → историческая пометка сбоя бар не поднимает', async () => {
    // Прогон продолжили и он завершился успешно: `metadata.tool_results`
    // вызова `task` остался с `isError: true` (его никто не переписывает), но
    // durable-исход ребёнка — `completed`.
    useChatStore.setState({
      childLastTurnBySession: { 'child-1234': { outcome: 'completed', at: '2026-01-01T00:00:00.000Z' } },
    })
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'server_error', retryable: true },
    }), 'parent')
    expect(container.textContent).not.toContain('Сабагент остановлен')
    expect(container.textContent).not.toContain('Продолжить')
  })

  it('durable-исход ребёнка `error` → бар с кнопкой есть', async () => {
    useChatStore.setState({
      childLastTurnBySession: { 'child-1234': { outcome: 'error', reason: 'provider_error', at: '2026-01-01T00:00:00.000Z' } },
    })
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'server_error', retryable: true },
    }), 'parent')
    expect(container.textContent).toContain('Сабагент остановлен')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()
  })

  it('durable-исход ребёнка `stopped` → бар погашен', async () => {
    useChatStore.setState({
      childLastTurnBySession: { 'child-1234': { outcome: 'stopped', reason: 'stopped_by_user', at: '2026-01-01T00:00:00.000Z' } },
    })
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 1, maxRetries: 3, errorType: 'server_error', retryable: true },
    }), 'parent')
    expect(container.textContent).not.toContain('Сабагент остановлен')
  })

  it('данных о ребёнке нет (старое ядро) → прежнее поведение: бар с кнопкой', async () => {
    const container = await renderSubagent(makeSubagent({
      // Ни `retryable`, ни `childLastTurnBySession` — legacy-запись.
      errorInfo: { isError: true, attempts: 2, maxRetries: 3, errorType: 'network_error' },
    }), 'parent')
    expect(container.textContent).toContain('Сабагент остановлен')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()
  })

  it('nothing_to_resume → бар гаснет, тоста об ошибке нет', async () => {
    vi.mocked(synthApi.resumeSubagent).mockResolvedValueOnce({
      status: 'nothing_to_resume',
      child_session_id: 'child-1234',
      parent_session_id: 'parent',
      stream_id: '',
    })
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'server_error', retryable: true },
    }), 'parent')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(btn).toBeDefined()

    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      // Микрозадачи промиса resume отрабатывают внутри act.
      await Promise.resolve()
    })

    expect(synthApi.resumeSubagent).toHaveBeenCalledWith('child-1234')
    // Тостов об ошибке нет: продолжать нечего — это не сбой.
    expect(notifyMessage).not.toHaveBeenCalled()
    // Бар — проекция durable-состояния: оно записано локально, бар погашен.
    expect(useChatStore.getState().childLastTurnBySession['child-1234']?.outcome)
      .toBe('completed')
  })

  it('без ошибки плашки нет', async () => {
    const container = await renderSubagent(makeSubagent({}), 'parent')
    expect(container.textContent).not.toContain('Сабагент остановлен')
    expect(container.textContent).not.toContain('Продолжить')
  })

  it('resume.started (child_session_id блока) → статусов нет, кнопки «Продолжить» нет', async () => {
    useChatStore.setState({
      subagentResumingBySession: {
        parent: { childSessionId: 'child-1234', parentSessionId: 'parent', streamId: 'st-r' },
      },
    })
    const container = await renderSubagent(makeSubagent({
      errorInfo: { isError: true, attempts: 3, maxRetries: 3, errorType: 'server_error' },
    }), 'parent')
    // Решение владельца: возобновлённый прогон — обычный живой ход, отдельных
    // плашек/статусов «Возобновление…» в карточке нет.
    expect(container.textContent).not.toContain('Возобновление…')
    expect(container.textContent).not.toContain('Остановить')
    const resumeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Продолжить',
    )
    expect(resumeBtn).toBeUndefined()
  })

  it('subagent.retry (тот же callId, live-блок) → «Повторная попытка 2/3»', async () => {
    useChatStore.setState({
      subagentRetryBySession: {
        parent: { callId: 'call-1', childSessionId: 'child-1234', attempt: 2, maxRetries: 3, retryInMs: 15000 },
      },
    })
    const container = await renderSubagent(makeSubagent({
      live: true,
    }), 'parent')
    expect(container.textContent).toContain('Повторная попытка 2/3')
  })

  it('дедлайн повтора прошёл → «Повтор выполняется…» без числа (не «через 0 с»)', async () => {
    // Репорт: счётчик доходил до 0 и застывал — плашка врала «через 0 с» вечно.
    // Дедлайн в прошлом означает «повтор уже идёт», точного остатка не знаем.
    useChatStore.setState({
      subagentRetryBySession: {
        parent: {
          callId: 'call-1',
          childSessionId: 'child-1234',
          attempt: 1,
          maxRetries: 3,
          retryInMs: 5000,
          retryAt: Date.now() - 1000,
        },
      },
    })
    const container = await renderSubagent(makeSubagent({ live: true }), 'parent')
    expect(container.textContent).toContain('Повтор выполняется')
    expect(container.textContent).not.toContain('через 0 с')
  })

  it('дедлайн в будущем → счётчик показывает остаток от дедлайна', async () => {
    useChatStore.setState({
      subagentRetryBySession: {
        parent: {
          callId: 'call-1',
          childSessionId: 'child-1234',
          attempt: 2,
          maxRetries: 3,
          retryInMs: 5000,
          retryAt: Date.now() + 4000,
        },
      },
    })
    const container = await renderSubagent(makeSubagent({ live: true }), 'parent')
    expect(container.textContent).toContain('Повторная попытка 2/3')
    expect(container.textContent).not.toContain('Повтор выполняется')
  })

  it('subagent.retry другого callId не показывается в этом блоке', async () => {
    useChatStore.setState({
      subagentRetryBySession: {
        parent: { callId: 'call-other', attempt: 2, maxRetries: 3, retryInMs: 15000 },
      },
    })
    const container = await renderSubagent(makeSubagent({ live: true }), 'parent')
    expect(container.textContent).not.toContain('Повторная попытка')
  })

  it('retry-статус не показывается в историческом (не live) блоке', async () => {
    useChatStore.setState({
      subagentRetryBySession: {
        parent: { callId: 'call-1', attempt: 2, maxRetries: 3, retryInMs: 15000 },
      },
    })
    const container = await renderSubagent(makeSubagent({ live: false }), 'parent')
    expect(container.textContent).not.toContain('Повторная попытка')
  })

  it('не содержит <button> внутри <button> (валидный DOM)', async () => {
    const container = await renderSubagent(makeSubagent({}), 'parent')
    const buttons = Array.from(container.querySelectorAll('button'))
    expect(buttons.length).toBeGreaterThan(0)
    for (const btn of buttons) {
      expect(btn.parentElement?.closest('button')).toBeNull()
    }
  })

  it('клик «Открыть» открывает вкладку и не переключает expanded', async () => {
    const container = await renderSubagent(makeSubagent({}), 'parent')
    const header = container.querySelector('[role="button"][aria-expanded]') as HTMLElement
    expect(header).not.toBeNull()
    expect(header.getAttribute('aria-expanded')).toBe('false')

    const openBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Открыть',
    )
    expect(openBtn).toBeDefined()

    const openTab = useUIStore.getState().openTab as unknown as ReturnType<typeof vi.fn>
    openTab.mockClear()
    await act(async () => {
      openBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(openTab).toHaveBeenCalledTimes(1)
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })

  it('клик по заголовку переключает expanded', async () => {
    const container = await renderSubagent(makeSubagent({}), 'parent')
    const header = container.querySelector('[role="button"][aria-expanded]') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      header.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(header.getAttribute('aria-expanded')).toBe('true')
  })

  it('Enter на заголовке переключает expanded', async () => {
    const container = await renderSubagent(makeSubagent({}), 'parent')
    const header = container.querySelector('[role="button"][aria-expanded]') as HTMLElement
    await act(async () => {
      header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(header.getAttribute('aria-expanded')).toBe('true')
  })
})
