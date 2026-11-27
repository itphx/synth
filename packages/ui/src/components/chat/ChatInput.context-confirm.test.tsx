/**
 * ChatInput: подтверждение отправки в почти переполненный контекст.
 *
 * Контракт (решения владельца):
 *   • ≥ 90 % — постоянная плашка (`ContextWarningPanel`), не диалог;
 *   • ≥ 95 % **и** окно модели известно из каталога — клик «Отправить» открывает
 *     диалог «Отмена / Компактизация / Всё равно отправить»;
 *   • окно — фоллбэк-оценка (`isEstimated`) — диалога нет;
 *   • «Отмена» ничего не отправляет (текст остаётся), «Компактизация» вызывает
 *     `POST /context/compact` и **не** отправляет, «Всё равно отправить» уходит
 *     с `allowOverContext: true`;
 *   • 409 `CONTEXT_WINDOW_EXCEEDED` от сервера открывает тот же диалог.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getCommands: vi.fn(),
  getModelGroups: vi.fn(),
  compactContext: vi.fn(),
  onSend: vi.fn(),
  onStop: vi.fn(),
  onCreateNote: vi.fn(),
  notifyMessage: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getCommands: mocks.getCommands,
    getModelGroups: mocks.getModelGroups,
    compactContext: mocks.compactContext,
  },
}))
vi.mock('@/lib/attachments/prepare', () => ({ prepareAttachmentFiles: vi.fn() }))
vi.mock('@/lib/api/attachments', () => ({
  uploadSessionAttachment: vi.fn(),
  attachmentContentUrl: (sessionId: string, partId: string) =>
    `/api/v2/sessions/${sessionId}/attachments/${partId}`,
  attachmentThumbnailUrl: (sessionId: string, partId: string) =>
    `/api/v2/sessions/${sessionId}/attachments/${partId}?variant=thumb`,
  attachmentContentUrlFromThumb: (thumbUrl: string) => {
    const suffix = '?variant=thumb'
    return thumbUrl.endsWith(suffix) ? thumbUrl.slice(0, -suffix.length) : undefined
  },
}))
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
import { clearAllComposerDrafts } from '@/lib/composer-drafts'
import { ChatInput } from './ChatInput'
import { CONTEXT_CONFIRM_PERCENT } from '@/hooks/useContextWindowUsage'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { useSkillsStore } from '@/stores/skillsStore'
import { useAttachmentsStore } from '@/stores/attachmentsStore'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SESSION = 's1'
const WINDOW = 200_000
const roots: Array<{ root: Root; container: HTMLElement }> = []

interface MountedInput {
  container: HTMLElement
  unmount: () => Promise<void>
}

async function renderInput(): Promise<MountedInput> {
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
        />
      </I18nProvider>,
    )
  })
  await flush()
  return {
    container,
    unmount: async () => {
      const index = roots.findIndex((entry) => entry.root === root)
      if (index >= 0) roots.splice(index, 1)
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {})
  }
}

function setTextareaValue(element: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

function textareaOf(container: HTMLElement): HTMLTextAreaElement {
  return container.querySelector('textarea') as HTMLTextAreaElement
}

/** Кнопка «Отправить» композера (вне активного хода подпись одна). */
function sendButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    (element) => element.getAttribute('title') === enDict['chat.input.send'],
  )
  expect(button, 'кнопка «Отправить» не найдена').toBeTruthy()
  return button as HTMLButtonElement
}

/** Диалог подтверждения (Radix рендерит его в портал на `document.body`). */
function confirmDialog(): HTMLElement | null {
  return document.body.querySelector('[data-testid="context-confirm-send-anyway"]')
    ? (document.body.querySelector('[role="dialog"]') as HTMLElement | null)
    : null
}

function byTestId(id: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${id}"]`)
}

/** Кнопка «Отмена» внутри диалога (у неё нет `data-testid`). */
function cancelButton(): HTMLElement | null {
  const dialog = document.body.querySelector('[role="dialog"]')
  if (!dialog) return null
  return (
    Array.from(dialog.querySelectorAll('button')).find(
      (element) => element.textContent === enDict['common.cancel'],
    ) ?? null
  )
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(element as HTMLElement).click()
  })
  await flush()
}

async function setDraft(container: HTMLElement, text: string): Promise<void> {
  const textarea = textareaOf(container)
  await act(async () => {
    setTextareaValue(textarea, text)
  })
  await flush()
}

function assistantMessage(totalTokens: number): MessageData {
  return {
    index: 0,
    id: 'm1',
    role: 'assistant',
    content: 'x',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T17:00:00.000Z',
    usage: { input_tokens: totalTokens, output_tokens: 0, total_tokens: totalTokens },
  } as MessageData
}

/** Заполнение окна: `tokens` из `WINDOW` (окно известно → не оценка). */
function setUsage(tokens: number, opts?: { windowInCatalog?: boolean }): void {
  useSessionsStore.setState({
    sessions: [{ id: SESSION, name: 'S', project_id: 'p1', settings: { model: 'mm' } }],
  } as never)
  useProvidersStore.setState({
    models: [
      opts?.windowInCatalog === false
        ? { id: 'mm', name: 'mm' }
        : { id: 'mm', name: 'mm', context_window: WINDOW },
    ],
    selectedModelName: null,
    modelGroups: [],
  } as never)
  useChatStore.setState({ messagesBySession: { [SESSION]: [assistantMessage(tokens)] } } as never)
}

function streamIdOf(callIndex: number): string | undefined {
  const call = mocks.onSend.mock.calls[callIndex] as unknown[] | undefined
  return (call?.[4] as { streamId?: string } | undefined)?.streamId
}

function allowOverContextOf(callIndex: number): boolean | undefined {
  const call = mocks.onSend.mock.calls[callIndex] as unknown[] | undefined
  return (call?.[4] as { allowOverContext?: boolean } | undefined)?.allowOverContext
}

/** vitest/jsdom в пакете не даёт localStorage — ставим in-memory заглушку. */
function installLocalStorage(): void {
  const data = new Map<string, string>()
  const storage = {
    get length(): number {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key)
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value))
    },
  } as Storage
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCommands.mockResolvedValue({ commands: [], diagnostics: [] })
  mocks.getModelGroups.mockResolvedValue({ page: { models: [], total: 0, next_offset: null } })
  mocks.compactContext.mockResolvedValue({ compressed: true, before_tokens: 190_000, after_tokens: 40_000 })
  mocks.onSend.mockResolvedValue(undefined)
  useChatStore.setState({ retryInputBySession: {}, contextUsageBySession: {} })
  useSkillsStore.setState({ commands: null, commandsLoading: false, commandsError: null })
  useAttachmentsStore.setState({ bySession: {} })
  installLocalStorage()
  clearAllComposerDrafts()
  useComposerDraftsStore.setState({ textBySession: {} })
  setUsage(0)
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
  useAttachmentsStore.setState({ bySession: {} })
  clearAllComposerDrafts()
  useComposerDraftsStore.setState({ textBySession: {} })
  vi.clearAllMocks()
})

describe('ChatInput — подтверждение отправки при переполненном контексте', () => {
  it('порог подтверждения — 95 %', () => {
    expect(CONTEXT_CONFIRM_PERCENT).toBe(95)
  })

  it('94 %: диалога нет, отправка идёт', async () => {
    setUsage(188_000) // 94 %
    const { container } = await renderInput()
    await setDraft(container, 'привет')

    await click(sendButton(container))

    expect(confirmDialog()).toBeNull()
    expect(mocks.onSend).toHaveBeenCalledTimes(1)
    expect(allowOverContextOf(0)).toBeUndefined()
  })

  it('95 % + окно из каталога: диалог, отправки нет', async () => {
    setUsage(190_000) // 95 %
    const { container } = await renderInput()
    await setDraft(container, 'привет')

    await click(sendButton(container))

    expect(mocks.onSend).not.toHaveBeenCalled()
    const dialog = confirmDialog()
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain(enDict['chat.context.confirmTitle'])
    // Числа диалога — те же, что в плашке: занято/окно и процент.
    expect(dialog!.textContent).toContain('190,000')
    expect(dialog!.textContent).toContain('200,000')
    expect(dialog!.textContent).toContain('95')
    // Три действия.
    expect(cancelButton()).toBeTruthy()
    expect(byTestId('context-confirm-compact')).toBeTruthy()
    expect(byTestId('context-confirm-send-anyway')).toBeTruthy()
  })

  it('95 %, но окно — фоллбэк-оценка: диалога нет, отправка идёт', async () => {
    setUsage(190_000, { windowInCatalog: false }) // 95 % от оценки 200 000
    const { container } = await renderInput()
    await setDraft(container, 'привет')

    await click(sendButton(container))

    expect(confirmDialog()).toBeNull()
    expect(mocks.onSend).toHaveBeenCalledTimes(1)
  })

  it('«Отмена»: ничего не отправлено, текст остался в композере', async () => {
    setUsage(190_000)
    const { container } = await renderInput()
    await setDraft(container, 'не потеряй меня')

    await click(sendButton(container))
    await click(cancelButton())

    expect(mocks.onSend).not.toHaveBeenCalled()
    expect(confirmDialog()).toBeNull()
    expect(textareaOf(container).value).toBe('не потеряй меня')
  })

  it('«Всё равно отправить»: отправка с allowOverContext, черновик очищен', async () => {
    setUsage(190_000)
    const { container } = await renderInput()
    await setDraft(container, 'отправь так')

    await click(sendButton(container))
    await click(byTestId('context-confirm-send-anyway'))

    expect(mocks.onSend).toHaveBeenCalledTimes(1)
    expect(mocks.onSend.mock.calls[0]![0]).toBe('отправь так')
    expect(allowOverContextOf(0)).toBe(true)
    expect(streamIdOf(0)).toBeTruthy()
    expect(confirmDialog()).toBeNull()
    expect(textareaOf(container).value).toBe('')
  })

  it('«Компактизация»: вызван compact, отправки нет, диалог закрыт, текст на месте', async () => {
    setUsage(190_000)
    const { container } = await renderInput()
    await setDraft(container, 'после сжатия')

    await click(sendButton(container))
    await click(byTestId('context-confirm-compact'))

    expect(mocks.compactContext).toHaveBeenCalledWith(SESSION)
    expect(mocks.onSend).not.toHaveBeenCalled()
    expect(confirmDialog()).toBeNull()
    // Сообщение остаётся в композере: автоотправки нет.
    expect(textareaOf(container).value).toBe('после сжатия')
    // Успех компактизации — тост, занятость окна обновлена из `after_tokens`.
    expect(mocks.notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.context.compactionDone'], type: 'success' }),
    )
    expect(useChatStore.getState().contextUsageBySession[SESSION]).toEqual({
      tokens: 40_000,
      limit: WINDOW,
      estimated: false,
    })
  })

  it('ошибка компактизации: тост об ошибке, диалог остаётся, текст на месте', async () => {
    setUsage(190_000)
    mocks.compactContext.mockRejectedValueOnce(new Error('boom'))
    const { container } = await renderInput()
    await setDraft(container, 'останься')

    await click(sendButton(container))
    await click(byTestId('context-confirm-compact'))

    expect(mocks.onSend).not.toHaveBeenCalled()
    expect(confirmDialog()).toBeTruthy()
    expect(textareaOf(container).value).toBe('останься')
    expect(mocks.notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.context.compactionFailed'], type: 'error' }),
    )
  })

  it('компактизация не потребовалась: сообщение об этом, диалог остаётся', async () => {
    setUsage(190_000)
    mocks.compactContext.mockResolvedValueOnce({ compressed: false, reason: 'too_short' })
    const { container } = await renderInput()
    await setDraft(container, 'всё равно не влезет')

    await click(sendButton(container))
    await click(byTestId('context-confirm-compact'))

    expect(mocks.onSend).not.toHaveBeenCalled()
    expect(confirmDialog()).toBeTruthy()
    expect(textareaOf(container).value).toBe('всё равно не влезет')
    expect(mocks.notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.context.compactionNothing'], type: 'info' }),
    )
  })

  it('409 CONTEXT_WINDOW_EXCEEDED от сервера открывает тот же диалог', async () => {
    setUsage(0) // досрочной проверки нет — отказ приходит от сервера
    mocks.onSend.mockRejectedValueOnce(
      Object.assign(new Error('context window exceeded'), {
        status: 409,
        code: 'CONTEXT_WINDOW_EXCEEDED',
        details: { used_tokens: 199_000, max_tokens: WINDOW },
      }),
    )
    const { container } = await renderInput()
    await setDraft(container, 'впритык')

    await click(sendButton(container))

    expect(mocks.onSend).toHaveBeenCalledTimes(1)
    const dialog = confirmDialog()
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain(enDict['chat.context.confirmTitle'])
    // Числа — серверные из `details` (свежее локального замера).
    expect(dialog!.textContent).toContain('199,000')
    expect(dialog!.textContent).toContain('200,000')
    expect(dialog!.textContent).toContain('100')
    // Технический текст ошибки сервера не показывается.
    expect(document.body.textContent).not.toContain('context window exceeded')
    // Черновик не потерян: пользователь выбирает действие.
    expect(textareaOf(container).value).toBe('впритык')
  })
})
