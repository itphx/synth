/**
 * PROP-167, шаг 0: клавиатурная модель композера.
 *
 * - `Ctrl/Cmd+Enter` и `Alt+Enter` больше НЕ отправляют сообщение (отправка —
 *   только `Enter` без модификаторов);
 * - остановка хода — двойной `Esc` (окно 3 с): одиночный только взводит;
 * - `Esc` в открытом пикере закрывает только пикер и не трогает ход;
 * - IME-композиция — мимо.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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
  getCommands: vi.fn(),
  getSkills: vi.fn(),
  listSnippets: vi.fn(),
  listSessionScripts: vi.fn(),
  listSecrets: vi.fn(),
  getSession: vi.fn(),
  listDirectory: vi.fn(),
  onSend: vi.fn(),
  onStop: vi.fn(),
  onStopQueue: vi.fn(),
  onCreateNote: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getCommands: mocks.getCommands,
    getSkills: mocks.getSkills,
    listSnippets: mocks.listSnippets,
    listSessionScripts: mocks.listSessionScripts,
    listSecrets: mocks.listSecrets,
    getSession: mocks.getSession,
    listDirectory: mocks.listDirectory,
  },
}))
vi.mock('@/hooks/useDevice', () => ({ useDevice: () => ({ isTouch: false, deviceType: 'desktop' }) }))
vi.mock('../ui/OverlayScrollbar', () => ({ OverlayScrollbar: () => null }))
vi.mock('./ModelSelector', () => ({ ModelSelector: () => null }))
vi.mock('./AgentModeSelector', () => ({ AgentModeSelector: () => null }))
vi.mock('./PlanActModeToggle', () => ({ PlanActModeToggle: () => null }))
vi.mock('./ReasoningLevelSelector', () => ({ ReasoningLevelSelector: () => null }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatInput } from './ChatInput'
import { useChatStore } from '@/stores/chatStore'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import { useSkillsStore } from '@/stores/skillsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderInput(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatInput
          sessionId="s1"
          agents={[]}
          isStreaming={false}
          onSend={mocks.onSend}
          onStop={mocks.onStop}
          onStopQueue={mocks.onStopQueue}
          onCreateNote={mocks.onCreateNote}
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function pressKey(
  textarea: HTMLTextAreaElement,
  init: KeyboardEventInit & { keyCode?: number },
): Promise<void> {
  const { keyCode, ...rest } = init
  await act(async () => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...rest })
    if (keyCode !== undefined) {
      Object.defineProperty(event, 'keyCode', { value: keyCode, configurable: true })
    }
    textarea.dispatchEvent(event)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCommands.mockResolvedValue({
    commands: [
      { name: 'help', kind: 'builtin', description: 'Show help', available: true },
    ],
    diagnostics: [],
  })
  mocks.getSkills.mockResolvedValue({ skills: [], diagnostics: [] })
  mocks.listSnippets.mockResolvedValue({ snippets: [], diagnostics: [] })
  mocks.listSessionScripts.mockResolvedValue({ scripts: [], diagnostics: [] })
  mocks.listSecrets.mockResolvedValue({ secrets: [], total: 0, offset: 0, limit: 100, next_offset: null })
  mocks.getSession.mockResolvedValue({ id: 's1', name: 'S', user_id: 'u1', owner_id: 'u1' })
  mocks.listDirectory.mockResolvedValue({ path: '', entries: [] })
  mocks.onSend.mockResolvedValue(undefined)
  useChatStore.setState({ retryInputBySession: {} })
  useComposerDraftsStore.setState({ textBySession: {} })
  useSkillsStore.setState({
    commands: null,
    commandsLoading: false,
    commandsError: null,
    skills: [],
    skillsLoading: false,
    skillsError: null,
  })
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
  vi.restoreAllMocks()
})

describe('ChatInput — отправка только по Enter без модификаторов', () => {
  it('Ctrl+Enter, Cmd+Enter и Alt+Enter сообщение НЕ отправляют', async () => {
    const container = await renderInput()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'привет')
    })

    await pressKey(textarea, { key: 'Enter', ctrlKey: true })
    await pressKey(textarea, { key: 'Enter', metaKey: true })
    await pressKey(textarea, { key: 'Enter', altKey: true })
    await act(async () => {})
    expect(mocks.onSend).not.toHaveBeenCalled()

    // Обычный Enter — по-прежнему отправляет.
    await pressKey(textarea, { key: 'Enter', code: 'Enter' })
    await act(async () => {})
    expect(mocks.onSend).toHaveBeenCalledTimes(1)
  })
})

describe('ChatInput — двойной Esc = стоп хода', () => {
  it('одинарный Esc не вызывает onStop, второй в пределах 3 с — вызывает', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(100_000)
    const container = await renderInput()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement

    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).not.toHaveBeenCalled()
    expect(mocks.onStopQueue).not.toHaveBeenCalled()

    now.mockReturnValue(100_000 + 1500)
    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).toHaveBeenCalledTimes(1)
    expect(mocks.onStopQueue).toHaveBeenCalledTimes(1)

    // Метка сброшена: следующий одиночный Esc снова только взводит.
    now.mockReturnValue(102_000)
    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).toHaveBeenCalledTimes(1)
  })

  it('Esc после паузы > 3 с снова только взводит', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(200_000)
    const container = await renderInput()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement

    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    now.mockReturnValue(200_000 + 3500)
    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).not.toHaveBeenCalled()

    now.mockReturnValue(200_000 + 3500 + 2000)
    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).toHaveBeenCalledTimes(1)
  })

  it('Esc в пикере закрывает только пикер, ход не трогает', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(300_000)
    const container = await renderInput()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement

    await act(async () => {
      setTextareaValue(textarea, '/he')
    })
    await act(async () => {})
    expect(container.querySelector('[data-testid="command-autocomplete"]')).not.toBeNull()

    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(container.querySelector('[data-testid="command-autocomplete"]')).toBeNull()
    expect(mocks.onStop).not.toHaveBeenCalled()

    // После закрытия пикера Esc ещё не «взведён» — первый нажмёт только взведёт.
    now.mockReturnValue(300_500)
    await pressKey(textarea, { key: 'Escape', code: 'Escape' })
    expect(mocks.onStop).not.toHaveBeenCalled()
  })

  it('IME (isComposing/keyCode 229): Esc не останавливает ход', async () => {
    const container = await renderInput()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement

    await pressKey(textarea, { key: 'Escape', isComposing: true })
    await pressKey(textarea, { key: 'Escape', keyCode: 229 })
    await pressKey(textarea, { key: 'Escape', keyCode: 229 })

    expect(mocks.onStop).not.toHaveBeenCalled()
  })
})
