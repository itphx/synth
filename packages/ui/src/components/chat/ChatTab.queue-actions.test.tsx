/**
 * D3: строка очереди без серверного `id` не адресуется по индексу.
 * Обработчики «Удалить»/«В разрыв» не должны вызывать API с индексом —
 * вместо этого перечитывают очередь (локальный id мог потеряться).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { useChatStore } from '@/stores/chatStore'
import { useAttachmentsStore } from '@/stores/attachmentsStore'
import { DEFAULT_ATTACHMENT_LIMITS } from '@/lib/attachments/limits'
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
      returnQueue: vi.fn(),
      clearQueue: vi.fn(),
      steerQueue: vi.fn(),
      enqueueMessage: vi.fn(),
    },
  }
})

const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
const notify = vi.hoisted(() => vi.fn())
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
const TAB: CenterTab = {
  id: 'chat-s1',
  type: 'chat',
  title: 'Сессия',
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
  confirmMock.mockResolvedValue(true)
  resetChatStore()
  useAttachmentsStore.setState({ bySession: {} })
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({ messages: [], session_id: SESSION } as never)
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: null,
    pending_messages: [],
    sticky_notes: [],
  } as never)
  vi.mocked(synthApi.returnQueue).mockResolvedValue({ texts: ['x'] } as never)
  vi.mocked(synthApi.steerQueue).mockResolvedValue({ steered: true, pending_count: 0 } as never)
  vi.mocked(synthApi.enqueueMessage).mockResolvedValue(undefined as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('ChatTab — строка очереди без id', () => {
  async function mountWithRows(
    rows: Array<{ id?: string; content: string }>,
  ): Promise<HTMLElement> {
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
    // Состав очереди задаётся явно (как будто пришёл от API/POST).
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, rows)
      useChatStore.getState().updateQueueCount(SESSION, rows.length)
    })
    await flush(2)
    // Очередь по умолчанию свёрнута — разворачиваем, чтобы строки были в DOM.
    const toggle = container.querySelector('[data-testid="queue-header-toggle"]') as HTMLButtonElement | null
    expect(toggle).toBeTruthy()
    await act(async () => {
      toggle!.click()
    })
    await flush(2)
    return container
  }

  async function mountWithPending(id?: string): Promise<HTMLElement> {
    return mountWithRows([{ ...(id ? { id } : {}), content: id ? 'с id' : 'без id' }])
  }

  /** Клик по элементу панели очереди (строка/кнопка шапки). */
  async function clickIn(container: HTMLElement, testId: string): Promise<void> {
    const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
    expect(el).toBeTruthy()
    await act(async () => {
      el!.click()
    })
    await flush()
  }

  /** Кнопка шапки панели по подписи («Вернуть всё» / «Очистить»). */
  async function clickHeaderButton(container: HTMLElement, label: string): Promise<void> {
    const button = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent === label,
    )
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()
  }

  it('«Удалить»: API не вызывается, очередь перечитывается', async () => {
    const container = await mountWithPending()
    const before = vi.mocked(synthApi.getSession).mock.calls.length

    const button = container.querySelector('[data-testid="queue-remove-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()

    expect(synthApi.returnQueue).not.toHaveBeenCalled()
    expect(synthApi.steerQueue).not.toHaveBeenCalled()
    expect(vi.mocked(synthApi.getSession).mock.calls.length).toBeGreaterThan(before)
  })

  it('«В разрыв»: API не вызывается, очередь перечитывается', async () => {
    const container = await mountWithPending()
    // Кнопка steer видна только при активном ходе (ADR-118 §1).
    act(() => {
      useChatStore.setState((state) => ({
        turnBySession: {
          ...state.turnBySession,
          [SESSION]: { turnId: 't1', status: 'streaming' },
        },
      }))
    })
    await flush(2)
    const before = vi.mocked(synthApi.getSession).mock.calls.length

    const button = container.querySelector('[data-testid="queue-steer-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()

    expect(synthApi.steerQueue).not.toHaveBeenCalled()
    expect(vi.mocked(synthApi.getSession).mock.calls.length).toBeGreaterThan(before)
  })

  it('«Удалить»: строка с id → returnQueue({id}), только после подтверждения', async () => {
    const container = await mountWithPending('msg-1')

    const button = container.querySelector('[data-testid="queue-remove-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    confirmMock.mockResolvedValueOnce(false)
    await act(async () => {
      button!.click()
    })
    await flush()
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['chat.queue.removeConfirmTitle'],
        variant: 'danger',
      }),
    )
    expect(synthApi.returnQueue).not.toHaveBeenCalled()

    await act(async () => {
      button!.click()
    })
    await flush()

    expect(synthApi.returnQueue).toHaveBeenCalledWith(SESSION, { id: 'msg-1' })
    expect(synthApi.steerQueue).not.toHaveBeenCalled()
  })

  it('«Очистить»: без подтверждения clearQueue не вызывается; после — вызывается', async () => {
    vi.mocked(synthApi.clearQueue).mockResolvedValue({} as never)
    const container = await mountWithRows([{ id: 'm1', content: 'первое' }])

    confirmMock.mockResolvedValueOnce(false)
    await clickHeaderButton(container, enDict['chat.queue.clear'])
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['chat.queue.clearConfirmTitle'],
        variant: 'danger',
      }),
    )
    expect(synthApi.clearQueue).not.toHaveBeenCalled()

    await clickHeaderButton(container, enDict['chat.queue.clear'])
    expect(synthApi.clearQueue).toHaveBeenCalledWith(SESSION)
  })

  it('«Вернуть в поле ввода»: восстанавливает вложения в композер (ADR-115)', async () => {
    // Снимок возвращённого сообщения несёт `parts` — без него текст с маркером
    // `[image: …]` возвращался, а самого вложения в композере не было.
    vi.mocked(synthApi.returnQueue).mockResolvedValue({
      texts: ['смотри [image: photo.png]'],
      messages: [{
        id: 'msg-1',
        role: 'user',
        content: 'смотри [image: photo.png]',
        parts: [
          { id: 'text-1', type: 'text', data: 'смотри' },
          {
            id: 'part-1',
            type: 'image',
            data: {
              blobPath: 'attachments/ab/hash',
              sha256: 'hash',
              mime: 'image/png',
              size: 12,
              name: 'photo.png',
            },
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      }],
    } as never)

    const container = await mountWithPending('msg-1')
    const button = container.querySelector('[data-testid="queue-return-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()

    const restored = useAttachmentsStore.getState().bySession[SESSION] ?? []
    expect(restored).toHaveLength(1)
    expect(restored[0]).toMatchObject({
      blobPath: 'attachments/ab/hash',
      partId: 'attachments/ab/hash',
      upload: 'ready',
      name: 'photo.png',
    })
    expect(restored[0]!.previewUrl).toBe('/api/v2/sessions/s1/attachments/part-1?variant=thumb')
  })

  it('«В разрыв»: строка с id → steerQueue({id})', async () => {
    const container = await mountWithPending('msg-1')
    act(() => {
      useChatStore.setState((state) => ({
        turnBySession: {
          ...state.turnBySession,
          [SESSION]: { turnId: 't1', status: 'streaming' },
        },
      }))
    })
    await flush(2)

    const button = container.querySelector('[data-testid="queue-steer-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()

    expect(synthApi.steerQueue).toHaveBeenCalledWith(SESSION, { id: 'msg-1' })
  })

  /**
   * D7/D8: снятие строки — по серверному `id`. Порядок в панели к адресации
   * отношения не имеет: очередь переставляется (DnD/`queue.state`), и снятие
   * по позиции удаляло чужую реплику.
   */
  it('снятие идёт по id, даже если порядок строк не совпадает с серверным', async () => {
    vi.mocked(synthApi.returnQueue).mockResolvedValue({ texts: ['второе'] } as never)
    const container = await mountWithRows([
      { id: 'm1', content: 'первое' },
      { id: 'm2', content: 'второе' },
    ])
    // Сервер/локальный DnD переставил очередь: первая строка в панели — `m2`.
    act(() => {
      useChatStore.getState().reorderPending(SESSION, ['m2', 'm1'])
    })
    await flush(2)

    await clickIn(container, 'queue-remove-0')

    expect(synthApi.returnQueue).toHaveBeenCalledWith(SESSION, { id: 'm2' })
    expect(useChatStore.getState().pendingBySession[SESSION]?.map((row) => row.id)).toEqual(['m1'])
  })

  /**
   * D1-следствие: пустой ответ сервера не должен стирать локальную очередь —
   * иначе сообщения пропадают и из очереди, и из поля ввода, а тост врёт про успех.
   */
  it('«Вернуть всё» с пустым ответом не чистит очередь и сообщает «пусто»', async () => {
    vi.mocked(synthApi.returnQueue).mockResolvedValue({ texts: [], messages: [] } as never)
    const container = await mountWithRows([
      { id: 'm1', content: 'первое' },
      { id: 'm2', content: 'второе' },
    ])

    await clickHeaderButton(container, enDict['chat.queue.return'])

    expect(useChatStore.getState().pendingBySession[SESSION]?.map((row) => row.id)).toEqual(['m1', 'm2'])
    expect(useChatStore.getState().queueBySession[SESSION]?.pendingCount).toBe(2)
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.queue.empty'], type: 'info' }),
    )
    expect(notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.queue.returned'] }),
    )
  })

  /**
   * Решение владельца 2026-12-02: при возврате пачки сообщений **все** вложения
   * попадают в поле ввода, потолок черновика не применяется (лимит проверяется
   * на отправке). Иначе часть чипов терялась бы молча.
   */
  it('«Вернуть всё»: вложения всех сообщений восстанавливаются без потолка', async () => {
    const media = (index: number) => ({
      id: `part-${index}`,
      type: 'image',
      data: {
        blobPath: `attachments/ab/${index}`,
        sha256: `hash-${index}`,
        mime: 'image/png',
        size: 10,
        name: `photo-${index}.png`,
      },
    })
    vi.mocked(synthApi.returnQueue).mockResolvedValue({
      texts: ['первое', 'второе'],
      messages: [
        { id: 'm1', role: 'user', content: 'первое', parts: [media(1), media(2)] },
        { id: 'm2', role: 'user', content: 'второе', parts: [media(3), media(4)] },
      ],
    } as never)

    const container = await mountWithRows([{ id: 'm1', content: 'первое' }])
    // Лимит инстанса — 2 файла на сообщение; при возврате он не применяется.
    act(() => {
      useAttachmentsStore.setState({
        limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxFilesPerMessage: 2 },
      })
    })

    await clickHeaderButton(container, enDict['chat.queue.return'])

    expect(useAttachmentsStore.getState().bySession[SESSION] ?? []).toHaveLength(4)
  })

  /**
   * Коды отказа различаются текстом: `409 MESSAGE_RUNNING` — элемент взят в
   * работу, `404` — строки уже нет. Общий «ошибка возврата очереди» не
   * подсказывает человеку, что произошло.
   */
  it('409 MESSAGE_RUNNING → «сообщение уже выполняется в текущем ходе»', async () => {
    vi.mocked(synthApi.returnQueue).mockRejectedValue(
      Object.assign(new Error('running'), { status: 409, code: 'MESSAGE_RUNNING' }),
    )
    const container = await mountWithPending('msg-1')

    await clickIn(container, 'queue-remove-0')

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.error.queueMessageRunning'], type: 'error' }),
    )
  })

  it('404 по id → «сообщение не найдено в очереди»', async () => {
    vi.mocked(synthApi.returnQueue).mockRejectedValue(
      Object.assign(new Error('not found'), { status: 404 }),
    )
    const container = await mountWithPending('msg-1')

    await clickIn(container, 'queue-remove-0')

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.error.queueItemNotFound'], type: 'error' }),
    )
  })

  it('«В разрыв»: 409 MESSAGE_RUNNING → свой текст, очередь перечитывается', async () => {
    const container = await mountWithPending('msg-1')
    act(() => {
      useChatStore.setState((state) => ({
        turnBySession: {
          ...state.turnBySession,
          [SESSION]: { turnId: 't1', status: 'streaming' },
        },
      }))
    })
    await flush(2)
    vi.mocked(synthApi.steerQueue).mockRejectedValue(
      Object.assign(new Error('running'), { status: 409, code: 'MESSAGE_RUNNING' }),
    )
    const before = vi.mocked(synthApi.getSession).mock.calls.length

    await clickIn(container, 'queue-steer-0')

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['chat.error.queueMessageRunning'], type: 'error' }),
    )
    expect(vi.mocked(synthApi.getSession).mock.calls.length).toBeGreaterThan(before)
  })
})
