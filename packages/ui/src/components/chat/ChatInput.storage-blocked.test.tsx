/**
 * ChatInput: отправка заблокирована на уровне приложения (A3).
 *
 * При недоступном хранилище (`unavailable`/`recovery`/`disconnected`) композер
 * не отправляет: кнопка «Отправить» неактивна, её `title` объясняет причину, а
 * Enter не отправляет сообщение. Черновик при этом остаётся в поле — текст не
 * теряется, пока хранилище недоступно.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getCommands: vi.fn(),
  onSend: vi.fn(),
  onStop: vi.fn(),
  onCreateNote: vi.fn(),
  notifyMessage: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: { getCommands: mocks.getCommands } }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: mocks.notifyMessage,
  useNotification: () => ({ notify: vi.fn() }),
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
import { useSkillsStore } from '@/stores/skillsStore'
import { useAttachmentsStore } from '@/stores/attachmentsStore'
import { useProvidersStore } from '@/stores/providersStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION = 's1'
const BLOCKED_REASON = 'Storage unavailable: changes will not be saved'
const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderInput(blockedReason: string | null): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatInput
          sessionId={SESSION}
          agents={[]}
          isStreaming={false}
          onSend={mocks.onSend}
          onStop={mocks.onStop}
          onCreateNote={mocks.onCreateNote}
          blockedReason={blockedReason}
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

function setTextareaValue(element: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Кнопка отправки — единственная с `title` отправки либо с причиной блокировки. */
function sendButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((element) => {
    const title = element.getAttribute('title') ?? ''
    return title === BLOCKED_REASON || title.startsWith('Send')
  })
  expect(button, 'кнопка отправки не найдена').toBeTruthy()
  return button as HTMLButtonElement
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCommands.mockResolvedValue({ commands: [], diagnostics: [] })
  useChatStore.setState({ retryInputBySession: {}, stickyNotesBySession: {} })
  useSkillsStore.setState({ commands: null, commandsLoading: false, commandsError: null })
  useProvidersStore.setState({
    models: [],
    selectedProviderName: null,
    selectedModelName: null,
    modelGroups: [],
  })
  useAttachmentsStore.setState({ bySession: {} })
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

describe('ChatInput — отправка заблокирована недоступным хранилищем', () => {
  it('кнопка отправки неактивна, причина — в title', async () => {
    const container = await renderInput(BLOCKED_REASON)
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'привет')
    })

    const send = sendButton(container)
    expect(send.disabled).toBe(true)
    expect(send.getAttribute('title')).toBe(BLOCKED_REASON)
    // Черновик не потерян: текст остаётся в поле после восстановления хранилища.
    expect(textarea.value).toBe('привет')
  })

  it('Enter не отправляет сообщение', async () => {
    const container = await renderInput(BLOCKED_REASON)
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'привет')
    })
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })

    expect(mocks.onSend).not.toHaveBeenCalled()
  })

  it('без блокировки отправка работает (правило не ломает норму)', async () => {
    const container = await renderInput(null)
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'привет')
    })

    const send = sendButton(container)
    expect(send.disabled).toBe(false)
    expect(send.getAttribute('title')).not.toBe(BLOCKED_REASON)

    await act(async () => {
      send.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(mocks.onSend).toHaveBeenCalledTimes(1)
  })
})
