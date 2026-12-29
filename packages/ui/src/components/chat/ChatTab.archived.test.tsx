/**
 * PROP-154 (этап U2a): чат архивной сессии — только чтение.
 *
 * Сервер отвечает `409 SESSION_ARCHIVED` на любой write в архивную сессию
 * (кроме whitelist: fork/archive/unarchive/PATCH `:id` и view-state-меток), а
 * кнопка, которая всегда даёт 409, — обман. Поэтому в архиве:
 *  - в области чата есть плашка `archive-readonly-banner` (`archive.readOnly.session`);
 *  - композер остаётся на экране, но только для чтения: поле ввода `disabled`,
 *    кнопки отправки/заметки/вложений погашены, селекторы композера `disabled`;
 *  - отправка не уходит в API (ни кнопкой, ни Enter);
 *  - у действий сообщений нет мутирующих кнопок (toggle/pin/delete/retry), а
 *    «Копировать» и «Создать ветку» остаются (fork разрешён архивным whitelist);
 *  - панель очереди: управление неактивно, у строк нет кнопок действий;
 *  - заметки: мутирующие кнопки скрыты, правка по двойному клику не входит;
 *  - плашка «сессия завершена»: «Снять отметку» скрыта (`POST /complete` → 409);
 *  - подтверждения прав и док вопросов не показываются;
 *  - активная сессия — прежнее поведение (ни плашки, ни блокировок).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import type { MessageData } from '@/stores/chatStore'
import { resetChatStore } from '@/stores/testUtils'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import { usePermissionStore } from '@/stores/permissionStore'
import { useQuestionStore } from '@/stores/questionStore'
import { synthApi, type AgentInfo, type StickyNoteData } from '@/lib/api/synthApi'
import { resetStickyNotesLimitsCache } from '@/lib/api/stickyNotesLimits'
import type { CenterTab } from '@/stores/useUIStore'
import { QuestionDock } from './QuestionDock'
import { PermissionRequestBar } from './PermissionRequestBar'

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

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
      toggleMessage: vi.fn(),
      pinMessage: vi.fn(),
      deleteMessage: vi.fn(),
      retryMessage: vi.fn(),
      clearQueue: vi.fn(),
      returnQueue: vi.fn(),
      steerQueue: vi.fn(),
      resumeQueue: vi.fn(),
      reorderQueue: vi.fn(),
      updateStickyNote: vi.fn(),
      deleteStickyNote: vi.fn(),
      listPendingPermissions: vi.fn(),
      list: vi.fn(),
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

/**
 * Селекторы композера — заглушки с `disabled` на кнопке: так проверяется, что
 * `ChatInput` прокидывает `readOnly` в `disabled` каждого селектора.
 */
vi.mock('./ModelSelector', () => ({
  ModelSelector: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" data-testid="model-selector" disabled={disabled} />
  ),
}))
vi.mock('./AgentModeSelector', () => ({
  AgentModeSelector: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" data-testid="agent-mode-selector" disabled={disabled} />
  ),
}))
vi.mock('./PlanActModeToggle', () => ({
  PlanActModeToggle: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" data-testid="plan-act-toggle" disabled={disabled} />
  ),
}))
vi.mock('./ReasoningLevelSelector', () => ({
  ReasoningLevelSelector: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" data-testid="reasoning-level-selector" disabled={disabled} />
  ),
}))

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
const ARCHIVED_AT = '2026-11-04T10:00:00.000Z'
const TAB: CenterTab = { id: 'chat-s1', type: 'chat', title: 'Сессия', data: { sessionId: SESSION } }

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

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
    created_at: '2026-11-03T00:00:00.000Z',
  }
}

function note(id: string): StickyNoteData {
  return {
    id,
    content: `заметка ${id}`,
    created_at: '2026-11-02T00:00:00.000Z',
    updated_at: '2026-11-02T00:00:00.000Z',
    disabled: false,
  }
}

/** Сводка сессии в сторе: архивность — серверный факт (`archived_at`). */
function setSessionSummary(archived: boolean, extra: Record<string, unknown> = {}): void {
  useSessionsStore.setState({
    sessions: [{
      id: SESSION,
      name: 'Сессия',
      project_id: null,
      session_origin: 'user',
      archived_at: archived ? ARCHIVED_AT : null,
      status: { blocked: null },
      settings: {},
      ...extra,
    } as never],
  })
}

interface MountOptions {
  archived?: boolean
  messages?: MessageData[]
  /** Очередь сессии (DTO `pending_messages`). */
  pending?: Array<Record<string, unknown>>
  /** Заметки сессии (DTO `sticky_notes`). */
  stickyNotes?: StickyNoteData[]
  /** Доп. поля сводки сессии в сторе (например `completed_at`). */
  sessionExtra?: Record<string, unknown>
  /** Завершённая сессия: отметка в сводке. */
  completed?: boolean
}

async function mountChat(opts: MountOptions = {}): Promise<HTMLElement> {
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({
    messages: opts.messages ?? [userMsg('u-1', 1, 'вопрос')],
    session_id: SESSION,
    has_more: false,
    next_before: null,
  } as never)
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: 'user',
    pending_messages: opts.pending ?? [],
    sticky_notes: opts.stickyNotes ?? [],
    status: {},
    current_stream: null,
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
  // Сводка кладётся **после** монтирования: загрузка детали пишет в стор свою
  // копию сессии (`upsertSession`) и без `archived_at` сбросила бы архивность.
  setSessionSummary(opts.archived === true, {
    ...(opts.completed
      ? { completed_at: '2026-11-05T10:00:00.000Z', completed_by: 'local' }
      : {}),
    ...opts.sessionExtra,
  })
  await flush()
  return container
}

/** Кнопка по `title` (подписи действий композера/сообщений). */
function buttonByTitle(container: HTMLElement, title: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)
}

function sendButton(container: HTMLElement): HTMLButtonElement | null {
  return buttonByTitle(container, enDict['chat.input.send'])
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  resetStickyNotesLimitsCache({ maxCount: 5, maxChars: 2000 })
  usePermissionStore.setState({ requestsBySession: {} })
  useQuestionStore.setState({ bySession: {} })
  useComposerDraftsStore.getState().clearText(SESSION)
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.listPendingPermissions).mockResolvedValue([])
  vi.mocked(synthApi.list).mockResolvedValue({ questions: [] })
  vi.mocked(synthApi.enqueueMessage).mockResolvedValue({
    messageId: 'm1',
    mode: 'queue',
    position: 1,
  } as never)
  vi.mocked(synthApi.returnQueue).mockResolvedValue({ texts: [] } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  useSessionsStore.setState({ sessions: [] })
  resetStickyNotesLimitsCache()
  document.body.innerHTML = ''
})

describe('ChatTab — архивная сессия: плашка и композер только для чтения', () => {
  it('архивная сессия: плашка архива над композером и неактивный ввод', async () => {
    const container = await mountChat({ archived: true })

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.session'])

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.disabled).toBe(true)
    // Подсказка неактивного поля — причина, а не обычный placeholder.
    expect(textarea.getAttribute('placeholder')).toBe(enDict['chat.input.readOnlyArchived'])

    // Кнопки «Создать заметку» и «Отправить» погашены и объясняют причину
    // (общий `title` = `chat.input.readOnlyArchived`).
    const readOnlyButtons = container.querySelectorAll<HTMLButtonElement>(
      `button[title="${enDict['chat.input.readOnlyArchived']}"]`,
    )
    expect(readOnlyButtons.length).toBeGreaterThanOrEqual(2)
    for (const button of readOnlyButtons) {
      expect(button.disabled).toBe(true)
    }
    // Кнопка вложений неактивна (`AttachmentButton` получает `disabled`).
    const attach = buttonByTitle(container, enDict['chat.attachments.attach'])
    expect(attach).not.toBeNull()
    expect(attach!.disabled).toBe(true)

    // Селекторы композера — `disabled`.
    for (const id of [
      'model-selector',
      'agent-mode-selector',
      'plan-act-toggle',
      'reasoning-level-selector',
    ]) {
      const el = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(el, `селектор ${id}`).not.toBeNull()
      expect(el!.disabled).toBe(true)
    }
  })

  it('пустая архивная сессия: та же плашка и неактивный композер', async () => {
    const container = await mountChat({ archived: true, messages: [] })

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).not.toBeNull()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.disabled).toBe(true)
    const blocked = container.querySelector<HTMLButtonElement>(
      `button[title="${enDict['chat.input.readOnlyArchived']}"]`,
    )
    expect(blocked).not.toBeNull()
    expect(blocked!.disabled).toBe(true)
  })

  it('архивная сессия: отправка не уходит в API (ни кнопкой, ни Enter)', async () => {
    const container = await mountChat({ archived: true })

    // Черновик есть — без read-only отправка была бы доступна.
    act(() => {
      useComposerDraftsStore.getState().setText(SESSION, 'привет из архива')
    })
    await flush(2)

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('привет из архива')
    expect(textarea.disabled).toBe(true)
    // Даже с текстом кнопка отправки неактивна (обычный title «Send»).
    expect(sendButton(container)).toBeNull()
    const blocked = [
      ...container.querySelectorAll<HTMLButtonElement>(
        `button[title="${enDict['chat.input.readOnlyArchived']}"]`,
      ),
    ]
    expect(blocked.length).toBeGreaterThanOrEqual(2)
    for (const button of blocked) {
      expect(button.disabled).toBe(true)
      await act(async () => {
        button.click()
      })
    }
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await flush(2)

    expect(synthApi.enqueueMessage).not.toHaveBeenCalled()
  })

  it('архивная сессия: у действий сообщений нет мутирующих кнопок', async () => {
    const container = await mountChat({ archived: true })

    // Форк и копия разрешены (fork — в архивном whitelist, копия — чтение).
    expect(buttonByTitle(container, enDict['chat.actions.copyHint'])).not.toBeNull()
    expect(buttonByTitle(container, enDict['chat.actions.fork'])).not.toBeNull()
    // Мутирующие действия скрыты (`readOnly` у `MessageActions`).
    for (const title of [
      enDict['chat.actions.toggleOff'],
      enDict['chat.actions.toggleOn'],
      enDict['chat.actions.pin'],
      enDict['chat.actions.unpin'],
      enDict['chat.actions.delete'],
      enDict['chat.actions.retry'],
    ]) {
      expect(buttonByTitle(container, title), `кнопка «${title}»`).toBeNull()
    }
  })

  it('активная сессия: плашки архива нет, композер активен, действия сообщений на месте', async () => {
    const container = await mountChat({ archived: false })

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).toBeNull()

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.disabled).toBe(false)

    // Селекторы композера не заблокированы.
    for (const id of ['model-selector', 'agent-mode-selector', 'plan-act-toggle', 'reasoning-level-selector']) {
      const el = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(el, `селектор ${id}`).not.toBeNull()
      expect(el!.disabled).toBe(false)
    }

    // Черновик есть — кнопка отправки активна (title «Send»).
    act(() => {
      useComposerDraftsStore.getState().setText(SESSION, 'обычное сообщение')
    })
    await flush(2)
    const send = sendButton(container)
    expect(send).not.toBeNull()
    expect(send!.disabled).toBe(false)

    // Мутирующие действия сообщений видны (как раньше).
    expect(buttonByTitle(container, enDict['chat.actions.toggleOff'])).not.toBeNull()
    expect(buttonByTitle(container, enDict['chat.actions.pin'])).not.toBeNull()
    expect(buttonByTitle(container, enDict['chat.actions.delete'])).not.toBeNull()
    expect(buttonByTitle(container, enDict['chat.actions.retry'])).not.toBeNull()
  })
})

describe('ChatTab — архивная сессия: очередь, заметки, завершение, доки', () => {
  it('панель очереди: управление неактивно, у строк нет кнопок действий', async () => {
    const container = await mountChat({
      archived: true,
      pending: [{ id: 'q1', content: 'в очереди', queue_status: 'queued' }],
    })

    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="queue-header-toggle"]')
    expect(toggle).not.toBeNull()
    // Кнопки управления очередью погашены.
    for (const id of ['queue-resume', 'queue-return-all', 'queue-clear']) {
      const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(btn, `кнопка ${id}`).not.toBeNull()
      expect(btn!.disabled).toBe(true)
    }

    // Раскрываем панель: у строк очереди нет действий (вернуть/убрать/в разрыв).
    await act(async () => {
      toggle!.click()
    })
    await flush(2)
    expect(container.querySelector('[data-testid="queue-item-0"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="queue-return-0"]')).toBeNull()
    expect(container.querySelector('[data-testid="queue-remove-0"]')).toBeNull()
    expect(container.querySelector('[data-testid="queue-steer-0"]')).toBeNull()

    // И клики по погашенным кнопкам ничего не отправляют.
    const clear = container.querySelector<HTMLButtonElement>('[data-testid="queue-clear"]')!
    await act(async () => {
      clear.click()
    })
    await flush(2)
    expect(synthApi.clearQueue).not.toHaveBeenCalled()
    expect(synthApi.returnQueue).not.toHaveBeenCalled()
  })

  it('заметки: мутирующие кнопки скрыты, правка по двойному клику не входит', async () => {
    const noteContent = 'заметка n1'
    const container = await mountChat({
      archived: true,
      stickyNotes: [{ ...note('n1'), content: noteContent }],
    })

    const counter = container.querySelector('[data-testid="sticky-notes-counter"]')
    expect(counter).not.toBeNull()
    const panel = counter!.closest('.shrink-0') as HTMLElement
    expect(panel).not.toBeNull()
    // Раскрываем панель.
    await act(async () => {
      counter!.closest('button')!.click()
    })
    await flush(2)

    // В панели осталась только кнопка-сворачивание: переключить/удалить нельзя.
    expect(panel.querySelectorAll('button')).toHaveLength(1)
    const content = [...panel.querySelectorAll('span')].find(
      (el) => el.textContent === noteContent,
    ) as HTMLElement | undefined
    expect(content).toBeTruthy()
    await act(async () => {
      content!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await flush(2)
    expect(panel.querySelector('textarea')).toBeNull()
    expect(synthApi.updateStickyNote).not.toHaveBeenCalled()
    expect(synthApi.deleteStickyNote).not.toHaveBeenCalled()
  })

  it('плашка «сессия завершена»: «Снять отметку» скрыта', async () => {
    const container = await mountChat({ archived: true, completed: true })

    expect(container.querySelector('[data-testid="chat-completed-banner"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-completed-banner-clear"]')).toBeNull()
  })

  it('активная сессия: кнопка «Снять отметку» на месте', async () => {
    const container = await mountChat({ archived: false, completed: true })

    expect(container.querySelector('[data-testid="chat-completed-banner"]')).not.toBeNull()
    const clear = container.querySelector<HTMLButtonElement>('[data-testid="chat-completed-banner-clear"]')
    expect(clear).not.toBeNull()
    expect(clear!.disabled).toBe(false)
  })

  it('подтверждения прав и док вопросов в архиве не показываются', async () => {
    vi.mocked(synthApi.listPendingPermissions).mockResolvedValue([
      {
        approvalId: 'apr_1',
        toolName: 'read_file',
        params: { path: '/tmp/a' },
        reason: 'нужно прочитать',
        askedAt: new Date().toISOString(),
        timeoutMs: 30_000,
      },
    ] as never)
    vi.mocked(synthApi.list).mockResolvedValue({
      questions: [
        {
          id: 'qst_1',
          sessionId: SESSION,
          status: 'pending',
          questions: [{ question: 'Какой вариант?', header: 'Выбор', options: [] }],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    } as never)

    const container = await mountChat({ archived: true })

    expect(container.querySelector('.permission-bar')).toBeNull()
    expect(container.querySelector('[data-question-dock="true"]')).toBeNull()
  })

  it('активная сессия: полоса прав и док вопросов показываются (как раньше)', async () => {
    vi.mocked(synthApi.listPendingPermissions).mockResolvedValue([
      {
        approvalId: 'apr_1',
        toolName: 'read_file',
        params: { path: '/tmp/a' },
        reason: 'нужно прочитать',
        askedAt: new Date().toISOString(),
        timeoutMs: 30_000,
      },
    ] as never)
    vi.mocked(synthApi.list).mockResolvedValue({
      questions: [
        {
          id: 'qst_1',
          sessionId: SESSION,
          status: 'pending',
          questions: [{ question: 'Какой вариант?', header: 'Выбор', options: [] }],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    } as never)

    const container = await mountChat({ archived: false })

    expect(container.querySelector('.permission-bar')).not.toBeNull()
    expect(container.querySelector('[data-question-dock="true"]')).not.toBeNull()
  })
})

/**
 * Guard'ы самих доков (PROP-154): даже если их смонтировать в архивной сессии
 * в обход `ChatTab`, они не показываются и не зовут `answer`/reply.
 */
describe('Доки композера — guard архивной сессии на компоненте', () => {
  async function render(child: ReactNode): Promise<HTMLElement> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(<I18nProvider>{child}</I18nProvider>)
    })
    await flush(2)
    return container
  }

  it('PermissionRequestBar в архиве не рендерится', async () => {
    setSessionSummary(true)
    usePermissionStore.getState().addRequest(SESSION, {
      approvalId: 'apr_1',
      toolName: 'read_file',
      params: { path: '/tmp/a' },
      reason: 'нужно прочитать',
      askedAt: new Date().toISOString(),
      timeoutMs: 30_000,
    })

    const container = await render(<PermissionRequestBar sessionId={SESSION} />)

    expect(container.querySelector('.permission-bar')).toBeNull()
  })

  it('QuestionDock в архиве не рендерится', async () => {
    setSessionSummary(true)
    const records = [{
      id: 'qst_1',
      sessionId: SESSION,
      status: 'pending',
      questions: [{ question: 'Какой вариант?', header: 'Выбор', options: [] }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }]
    useQuestionStore.getState().setAll(SESSION, records as never)
    vi.mocked(synthApi.list).mockResolvedValue({ questions: records } as never)

    const container = await render(<QuestionDock sessionId={SESSION} />)

    expect(container.querySelector('[data-question-dock="true"]')).toBeNull()
  })

  it('активная сессия: оба дока рендерятся', async () => {
    setSessionSummary(false)
    const questions = [{
      id: 'qst_1',
      sessionId: SESSION,
      status: 'pending',
      questions: [{ question: 'Какой вариант?', header: 'Выбор', options: [] }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }]
    usePermissionStore.getState().addRequest(SESSION, {
      approvalId: 'apr_1',
      toolName: 'read_file',
      params: { path: '/tmp/a' },
      reason: 'нужно прочитать',
      askedAt: new Date().toISOString(),
      timeoutMs: 30_000,
    })
    useQuestionStore.getState().setAll(SESSION, questions as never)
    vi.mocked(synthApi.list).mockResolvedValue({ questions } as never)

    const container = await render(
      <>
        <PermissionRequestBar sessionId={SESSION} />
        <QuestionDock sessionId={SESSION} />
      </>,
    )

    expect(container.querySelector('.permission-bar')).not.toBeNull()
    expect(container.querySelector('[data-question-dock="true"]')).not.toBeNull()
  })
})
