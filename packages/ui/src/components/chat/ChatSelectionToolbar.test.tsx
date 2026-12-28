/**
 * ChatSelectionToolbar — плавающий тулбар режима выделения чата.
 *
 * Регресс (перенесён из `Header.bulk-delete.test.tsx`): защита от гонки
 * «снимок старше записи» (`ord > maxOrd` снимка) сохраняла удалённое **самое
 * новое** сообщение — после `batchMessages('delete')` снимок уже без него, и
 * `applyHistoryPage` возвращал его в ленту. Удаление адресуется явно по id,
 * до перечитывания истории.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  confirm: vi.fn(),
  getSessionMessages: vi.fn(),
  batchMessages: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSessionMessages: mocks.getSessionMessages,
    batchMessages: mocks.batchMessages,
    mergeMessages: vi.fn(),
    addSessionReference: vi.fn(),
  },
}))

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { useChatStore, type MessageData } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION = 's1'
const roots: Array<{ root: Root; container: HTMLElement }> = []

function message(id: string, ord: number, content: string): MessageData {
  return {
    id,
    index: ord - 1,
    seq: ord,
    ord,
    role: ord % 2 === 0 ? 'assistant' : 'user',
    content,
    status: 'completed',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T17:00:00.000Z',
  }
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderToolbar(selectionEnabled = true): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatSelectionToolbar sessionId={SESSION} selectionEnabled={selectionEnabled} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

const btn = (container: HTMLElement, testId: string): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!

function seed(messages: MessageData[], selected: string[], mode = true): void {
  useChatStore.setState({
    messagesBySession: { [SESSION]: messages },
    selectionBySession: mode ? { [SESSION]: { mode: true, ids: new Set(selected) } } : {},
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.confirm.mockResolvedValue(true)
  mocks.batchMessages.mockResolvedValue({ results: [] })
  mocks.getSessionMessages.mockResolvedValue({ messages: [], session_id: SESSION, has_more: false })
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

describe('ChatSelectionToolbar — пакетное удаление', () => {
  it('удаление самого нового сообщения убирает его, хотя снимок без него имеет меньший maxOrd', async () => {
    const first = message('m-1', 1, 'первое')
    const second = message('m-2', 2, 'второе')
    const newest = message('m-3', 3, 'самое новое')
    seed([first, second, newest], ['m-3'])
    // Снимок после DELETE: самого нового сообщения уже нет, maxOrd = 2.
    mocks.getSessionMessages.mockResolvedValueOnce({ messages: [first, second], session_id: SESSION })

    const container = await renderToolbar()
    await act(async () => {
      btn(container, 'chat-selection-delete').click()
    })
    await flush()

    expect(mocks.batchMessages).toHaveBeenCalledWith(SESSION, 'delete', ['m-3'])
    expect(useChatStore.getState().messagesBySession[SESSION]?.map((m) => m.id)).toEqual([
      'm-1',
      'm-2',
    ])
  })

  it('удаление среднего сообщения по-прежнему работает', async () => {
    const first = message('m-1', 1, 'первое')
    const middle = message('m-2', 2, 'среднее')
    const last = message('m-3', 3, 'последнее')
    seed([first, middle, last], ['m-2'])
    mocks.getSessionMessages.mockResolvedValueOnce({ messages: [first, last], session_id: SESSION })

    const container = await renderToolbar()
    await act(async () => {
      btn(container, 'chat-selection-delete').click()
    })
    await flush()

    expect(mocks.batchMessages).toHaveBeenCalledWith(SESSION, 'delete', ['m-2'])
    expect(useChatStore.getState().messagesBySession[SESSION]?.map((m) => m.id)).toEqual([
      'm-1',
      'm-3',
    ])
  })
})

describe('ChatSelectionToolbar — режим выделения', () => {
  it('в обычном режиме видна кнопка «Режим выделения», по клику включает режим и показывает действия', async () => {
    seed([message('m-1', 1, 'a')], [], false)

    const container = await renderToolbar()
    expect(useChatStore.getState().selectionBySession[SESSION]).toBeUndefined()
    // Обычный режим: одна кнопка входа, кнопок массовых действий нет.
    expect(container.querySelector('[data-testid="chat-selection-mode"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-delete"]')).toBeNull()

    await act(async () => {
      btn(container, 'chat-selection-mode').click()
    })

    expect(useChatStore.getState().selectionBySession[SESSION]?.mode).toBe(true)
    expect(container.querySelector('[data-testid="chat-selection-mode"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-exit"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-select-all"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-clear"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-pin"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-toggle"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-delete"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-forward"]')).not.toBeNull()
    // Счётчик выбранных/всего.
    expect(container.textContent).toContain('0/1')
  })

  it('триггер в углу (тач) открывает панель, из неё включается режим выделения', async () => {
    seed([message('m-1', 1, 'a')], [], false)

    const container = await renderToolbar()
    const panel = container.querySelector('[data-testid="chat-selection-toolbar"]')!
    expect(panel.parentElement?.dataset.open).toBe('false')

    await act(async () => {
      btn(container, 'chat-selection-toolbar-trigger').click()
    })
    expect(panel.parentElement?.dataset.open).toBe('true')

    await act(async () => {
      btn(container, 'chat-selection-mode').click()
    })
    expect(useChatStore.getState().selectionBySession[SESSION]?.mode).toBe(true)
  })

  it('в режиме выделения панель закреплена и открыта', async () => {
    seed([message('m-1', 1, 'a')], [])

    const container = await renderToolbar()
    const panel = container.querySelector('[data-testid="chat-selection-toolbar"]')!
    expect(panel.parentElement?.dataset.open).toBe('true')
    expect(panel.getAttribute('role')).toBe('toolbar')
    // Триггер при `pinned` не рендерится.
    expect(container.querySelector('[data-testid="chat-selection-toolbar-trigger"]')).toBeNull()
  })

  it('«Выделить всё» и «Снять» работают со стором', async () => {
    seed([message('m-1', 1, 'a'), message('m-2', 2, 'b')], [])

    const container = await renderToolbar()
    await act(async () => {
      btn(container, 'chat-selection-select-all').click()
    })
    expect([...(useChatStore.getState().selectionBySession[SESSION]?.ids ?? [])].sort()).toEqual([
      'm-1',
      'm-2',
    ])

    await act(async () => {
      btn(container, 'chat-selection-clear').click()
    })
    expect(useChatStore.getState().selectionBySession[SESSION]?.ids.size).toBe(0)
  })

  it('«Выйти» выключает режим выделения', async () => {
    seed([message('m-1', 1, 'a')], ['m-1'])

    const container = await renderToolbar()
    await act(async () => {
      btn(container, 'chat-selection-exit').click()
    })
    expect(useChatStore.getState().selectionBySession[SESSION]).toBeUndefined()
  })

  it('selectionEnabled=false: режима выделения нет, «Вид и плотность» остаётся', async () => {
    seed([message('m-1', 1, 'a')], [], false)

    const container = await renderToolbar(false)
    expect(container.querySelector('[data-testid="chat-selection-mode"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-selection-delete"]')).toBeNull()
    expect(container.querySelector('[data-testid="chat-view-controls"]')).not.toBeNull()
  })
})
