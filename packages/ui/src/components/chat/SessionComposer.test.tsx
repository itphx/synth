/**
 * SessionComposer: общий композер сессии (UI-1).
 *
 * Композер — единый блок «панель очереди + поле ввода» для чата и будущего
 * дока «Спросить агента» в терминале. Проверяем контракт компонента:
 *   - рендерит очередь и ввод, в развёрнутом виде — только ввод;
 *   - отправка уходит в транспорт (`POST /sessions/:id/prompt`);
 *   - «Вклинить» в очереди уходит в разрыв хода (`POST /queue/:id/steer`);
 *   - отказ отправки по коду `PROVIDER_DISABLED` даёт плашку, а не тост.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SessionComposer, type SessionComposerProps } from './SessionComposer'
import { useSessionComposer } from './useSessionComposer'
import { useChatStore } from '@/stores/chatStore'
import { resetChatStore } from '@/stores/testUtils'
import { useStorageHealthStore } from '@/stores/storageHealthStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      enqueueMessage: vi.fn(),
      getSession: vi.fn(),
      returnQueue: vi.fn(),
      steerQueue: vi.fn(),
      clearQueue: vi.fn(),
      resumeQueue: vi.fn(),
      reorderQueue: vi.fn(),
      addStickyNote: vi.fn(),
    },
  }
})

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
const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

/** Хост: контроллер (логика) + композер (разметка) — как в чате. */
function ComposerHarness(props: Partial<SessionComposerProps>) {
  const controller = useSessionComposer(SESSION)
  return (
    <SessionComposer
      controller={controller}
      agents={[]}
      isStreaming={false}
      {...props}
    />
  )
}

async function mount(props: Partial<SessionComposerProps> = {}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ComposerHarness {...props} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

async function send(container: HTMLElement, text = 'привет'): Promise<void> {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement
  expect(textarea).toBeTruthy()
  await act(async () => {
    setTextareaValue(textarea, text)
  })
  const button = Array.from(container.querySelectorAll('button')).find(
    (el) => el.getAttribute('title') === enDict['chat.input.send'],
  ) as HTMLButtonElement | undefined
  expect(button).toBeTruthy()
  await act(async () => {
    button!.click()
  })
  await flush()
}

/** Развернуть панель очереди (по умолчанию она свёрнута). */
async function expandQueue(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector('[data-testid="queue-header-toggle"]') as HTMLButtonElement | null
  expect(toggle).toBeTruthy()
  await act(async () => {
    toggle!.click()
  })
  await flush(2)
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStore()
  vi.mocked(synthApi.enqueueMessage).mockResolvedValue({
    messageId: 'm1',
    mode: 'queue',
    position: 1,
  } as never)
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    pending_messages: [],
  } as never)
  vi.mocked(synthApi.steerQueue).mockResolvedValue({ steered: true, pending_count: 0 } as never)
  vi.mocked(synthApi.returnQueue).mockResolvedValue({ texts: ['x'] } as never)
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

describe('SessionComposer — композер сессии', () => {
  it('рендерит поле ввода и панель очереди', async () => {
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'q1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    const container = await mount()

    expect(container.querySelector('textarea')).toBeTruthy()
    expect(container.querySelector('[data-testid="queue-header-toggle"]')).toBeTruthy()
  })

  it('пустая очередь — панели очереди нет', async () => {
    const container = await mount()

    expect(container.querySelector('textarea')).toBeTruthy()
    expect(container.querySelector('[data-testid="queue-header-toggle"]')).toBeNull()
  })

  it('развёрнутый композер показывает только ввод', async () => {
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'q1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    const container = await mount({
      expanded: true,
      banner: <div data-testid="banner" />,
      children: <div data-testid="extra" />,
    })

    expect(container.querySelector('textarea')).toBeTruthy()
    expect(container.querySelector('[data-testid="queue-header-toggle"]')).toBeNull()
    expect(container.querySelector('[data-testid="banner"]')).toBeNull()
    expect(container.querySelector('[data-testid="extra"]')).toBeNull()
  })

  it('баннер и слот вызывающего — между очередью и вводом', async () => {
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'q1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    const container = await mount({
      banner: <div data-testid="banner" />,
      children: <div data-testid="extra" />,
    })

    expect(container.querySelector('[data-testid="banner"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="extra"]')).toBeTruthy()
  })

  it('отправка уходит в транспорт', async () => {
    const container = await mount()

    await send(container, 'привет')

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(synthApi.enqueueMessage).mock.calls[0][0]).toBe(SESSION)
    expect(vi.mocked(synthApi.enqueueMessage).mock.calls[0][1]).toBe('привет')
  })

  /**
   * Регресс: агент — свойство **сессии**, а не глобальный выбор клиента.
   * Глобальный `activeAgentId` переключается при открытии любой вкладки,
   * поэтому сообщение, отправленное сразу после смены сессии, уходило агенту
   * предыдущей (ответ подписан «Фиксер», части — «[лидер]»).
   */
  it('отправка идёт агенту сессии, а не глобально выбранному', async () => {
    const { useAgentsStore } = await import('@/stores/agentsStore')
    const { useSessionsStore } = await import('@/stores/sessionsStore')
    // Глобально выбран «fixer» (как после просмотра дочерней сессии).
    act(() => {
      useAgentsStore.getState().setActiveAgentId('fixer')
      useSessionsStore.setState({
        sessions: [{
          id: SESSION,
          name: 'Лидер',
          parent_id: null,
          session_origin: 'user',
          settings: { agentRole: 'leader' },
          pending_messages: [],
          sticky_notes: [],
        } as never],
      })
    })

    const container = await mount()
    await send(container, 'привет')

    const options = vi.mocked(synthApi.enqueueMessage).mock.calls[0]?.[2] as { agentRole?: string }
    expect(options?.agentRole).toBe('leader')
  })

  it('«Вклинить» в очереди уходит в разрыв хода', async () => {    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'msg-1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    // «Вклинить» доступно только при активном ходе (ADR-118 §1).
    const container = await mount({ isStreaming: true })
    await expandQueue(container)

    const button = container.querySelector('[data-testid="queue-steer-0"]') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    await act(async () => {
      button!.click()
    })
    await flush()

    expect(synthApi.steerQueue).toHaveBeenCalledWith(SESSION, { id: 'msg-1' })
  })

  it('отказ отправки по коду PROVIDER_DISABLED даёт плашку, а не тост', async () => {
    vi.mocked(synthApi.enqueueMessage).mockRejectedValueOnce(
      Object.assign(new Error('disabled'), {
        status: 400,
        code: 'PROVIDER_DISABLED',
        details: { provider: 'off' },
      }),
    )
    const container = await mount()

    await send(container)

    const panel = container.querySelector('[data-testid="send-blocked-panel"]')
    expect(panel).toBeTruthy()
    expect(panel!.textContent).toContain('off')
    expect(notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining(enDict['chat.error.sendFailed']) }),
    )
  })
})

/**
 * A3: недоступное хранилище — композер не отправляет.
 *
 * Плашка с причиной появляется над полем ввода, кнопка отправки неактивна, а
 * Enter ничего не делает: отправка либо упала бы с `503`, либо записалась бы в
 * файловый фоллбек и «потерялась» для БД.
 */
describe('SessionComposer — недоступное хранилище (A3)', () => {
  afterEach(() => {
    act(() => {
      useStorageHealthStore.getState().reset()
    })
  })

  it('плашка с причиной и неактивная отправка', async () => {
    act(() => {
      useStorageHealthStore.setState({ state: 'unavailable', reason: 'ECONNREFUSED' })
    })
    const container = await mount()

    const body = container.querySelector('[data-testid="composer-storage-blocked"]')
    expect(body).toBeTruthy()
    expect(body!.textContent).toContain(enDict['storage.blocked.composer'])

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'не сохранится')
    })
    const sendButton = Array.from(container.querySelectorAll('button')).find(
      (el) => el.getAttribute('title') === enDict['storage.blocked.composer'],
    ) as HTMLButtonElement | undefined
    expect(sendButton).toBeTruthy()
    expect(sendButton!.disabled).toBe(true)
  })

  it('Enter не отправляет сообщение, а текст остаётся в поле', async () => {
    act(() => {
      useStorageHealthStore.setState({ state: 'disconnected', reason: 'connection terminated' })
    })
    const container = await mount()
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, 'черновик')
    })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await flush(2)

    expect(synthApi.enqueueMessage).not.toHaveBeenCalled()
    expect(textarea.value).toBe('черновик')
  })

  it('режим recovery тоже блокирует отправку', async () => {
    act(() => {
      useStorageHealthStore.setState({ state: 'recovery', recovery: true })
    })
    const container = await mount()
    expect(container.querySelector('[data-testid="composer-storage-blocked"]')).toBeTruthy()
  })

  it('в норме плашки нет и отправка работает', async () => {
    const container = await mount()
    expect(container.querySelector('[data-testid="composer-storage-blocked"]')).toBeNull()

    await send(container, 'привет')
    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
  })
})

/**
 * Ритм композерной зоны: вертикальные расстояния задаёт **контейнер**
 * (`flex flex-col gap-2` + `pt-2`), а не сами плашки.
 *
 * Проверяем структурно (по классам и `data-testid`, не по пикселям):
 *   - все блоки зоны — прямые дети одного контейнера ритма;
 *   - ни у одной плашки нет собственных `mt-*`/`mb-*`/`my-*`;
 *   - когда блоков нет, ритм не добавляет пустых элементов.
 */
describe('SessionComposer — ритм композерной зоны', () => {
  /** Плашки зоны: прямые дети контейнера, кроме самого поля ввода. */
  function zoneBlocks(zone: HTMLElement): HTMLElement[] {
    return Array.from(zone.children).filter(
      (el) => !el.classList.contains('chat-composer'),
    ) as HTMLElement[]
  }

  /** Корень панели очереди (по якорю в шапке). */
  function queueBlock(zone: HTMLElement): HTMLElement | null {
    const found = Array.from(zone.children).find(
      (el) => el.querySelector('[data-testid="queue-header-toggle"]') !== null,
    )
    return (found as HTMLElement | undefined) ?? null
  }

  it('два слота рендерятся в контейнере ритма, без собственных отступов', async () => {
    const container = await mount({
      banner: <div data-testid="banner" className="mx-auto w-4/5" />,
      children: <div data-testid="extra" />,
    })

    const zone = container.querySelector('[data-testid="session-composer"]') as HTMLElement
    expect(zone).toBeTruthy()
    // Контейнер ритма: столбец с единым gap и верхним зазором зоны.
    expect(zone.className).toContain('flex')
    expect(zone.className).toContain('flex-col')
    expect(zone.className).toContain('gap-2')
    expect(zone.className).toContain('pt-2')

    const banner = container.querySelector('[data-testid="banner"]') as HTMLElement
    const extra = container.querySelector('[data-testid="extra"]') as HTMLElement
    // Оба блока — прямые дети одного контейнера: расстояние между ними = gap.
    expect(banner.parentElement).toBe(zone)
    expect(extra.parentElement).toBe(zone)
    expect(zoneBlocks(zone)).toHaveLength(2)
  })

  it('три блока (очередь + плашка отправки + слот) — все в контейнере ритма', async () => {
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'q1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    // Плашка «отправка заблокирована» — реальный участник зоны.
    vi.mocked(synthApi.enqueueMessage).mockRejectedValueOnce(
      Object.assign(new Error('disabled'), {
        status: 400,
        code: 'PROVIDER_DISABLED',
        details: { provider: 'off' },
      }),
    )

    const container = await mount({ children: <div data-testid="extra" /> })
    await send(container)

    const zone = container.querySelector('[data-testid="session-composer"]') as HTMLElement
    const blocks = zoneBlocks(zone)
    expect(blocks).toHaveLength(3)

    // Все три — прямые дети контейнера (значит между ними ровно один gap).
    const queue = queueBlock(zone)
    const blocked = container.querySelector('[data-testid="send-blocked-panel"]') as HTMLElement
    const extra = container.querySelector('[data-testid="extra"]') as HTMLElement
    expect(queue).not.toBeNull()
    expect(blocked.parentElement).toBe(zone)
    expect(extra.parentElement).toBe(zone)
    // Собственных вертикальных отступов у блоков нет — их даёт контейнер.
    for (const block of [queue!, blocked, extra]) {
      expect(block.className).not.toMatch(/(^|\s)(mt|mb|my)-/)
    }
  })

  it('блоков нет — контейнер содержит только поле ввода (пустых отступов нет)', async () => {
    const container = await mount()

    const zone = container.querySelector('[data-testid="session-composer"]') as HTMLElement
    // Единственный ребёнок — поле ввода: `gap` действует только между
    // фактическими элементами, поэтому пустого зазора не появляется.
    expect(zone.children).toHaveLength(1)
    expect((zone.firstElementChild as HTMLElement).classList.contains('chat-composer')).toBe(true)
    expect(zoneBlocks(zone)).toHaveLength(0)
  })

  it('развёрнутый композер: контейнер ритма, но без единой плашки', async () => {
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'q1', content: 'в очереди' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    const container = await mount({
      expanded: true,
      banner: <div data-testid="banner" />,
      children: <div data-testid="extra" />,
    })

    const zone = container.querySelector('[data-testid="session-composer"]') as HTMLElement
    expect(zoneBlocks(zone)).toHaveLength(0)
    expect(container.querySelector('[data-testid="banner"]')).toBeNull()
    expect(container.querySelector('[data-testid="extra"]')).toBeNull()
    expect(container.querySelector('[data-testid="queue-header-toggle"]')).toBeNull()
  })
})

/**
 * ADR-118 §3: сквозная идемпотентность отправки.
 *
 * Композер (`ChatInput`) держит id попытки и передаёт его в транспорт, транспорт
 * кладёт его в тело `POST /sessions/:id/prompt` как `messageId`. Проверяем
 * именно сквозной путь (кнопка → контроллер → транспорт → API), а не отдельные
 * звенья:
 *   • повторное нажатие во время отправки не даёт второго запроса;
 *   • повтор после ошибки уходит с **тем же** `messageId` (сервер дедуплицирует
 *     приём и не создаёт второе сообщение);
 *   • после успеха новый текст получает **новый** `messageId`.
 */
describe('SessionComposer — идемпотентность отправки (ADR-118 §3)', () => {
  /** `messageId` из N-го вызова `enqueueMessage` — id попытки отправки. */
  function attemptIdOf(callIndex: number): string | undefined {
    const call = vi.mocked(synthApi.enqueueMessage).mock.calls[callIndex] as unknown[] | undefined
    const options = call?.[2] as { streamId?: string } | undefined
    return options?.streamId
  }

  /** Ввод текста и Enter на композере (путь, который не блокируется disabled-кнопкой). */
  async function typeAndEnter(container: HTMLElement, text: string): Promise<void> {
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, text)
    })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await flush(2)
  }

  it('повторный Enter во время отправки: один запрос, без дубля', async () => {
    let resolveSend!: () => void
    vi.mocked(synthApi.enqueueMessage).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = () =>
            resolve({ messageId: 'm1', mode: 'queue', position: 1 } as never)
        }) as never,
    )

    const container = await mount()
    await typeAndEnter(container, 'привет')

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)

    // Ещё два Enter, пока запрос в полёте — композер игнорирует повторы.
    await typeAndEnter(container, 'привет')
    await typeAndEnter(container, 'привет')
    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSend()
    })
    await flush()
    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
  })

  it('ошибка: повтор идёт с тем же messageId, новый текст — с новым', async () => {
    vi.mocked(synthApi.enqueueMessage).mockRejectedValueOnce(new Error('network'))

    const container = await mount()
    await typeAndEnter(container, 'не потеряй')

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
    const firstAttempt = attemptIdOf(0)
    expect(firstAttempt).toBeTruthy()

    // Черновик сохранён при ошибке — повторяем ту же попытку.
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('не потеряй')
    await typeAndEnter(container, 'не потеряй')
    await flush()

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(2)
    expect(attemptIdOf(1)).toBe(firstAttempt)

    // Успешная попытка очистила композер: следующий текст — новая попытка.
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
    await typeAndEnter(container, 'другое сообщение')
    await flush()

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(3)
    expect(attemptIdOf(2)).toBeTruthy()
    expect(attemptIdOf(2)).not.toBe(firstAttempt)
  })
})

/**
 * `@`-упоминание агента в тексте сообщения.
 *
 * Регресс (2d226828): `handleSend` брал агента хода только из правила показа
 * (`lib/composerSelection` — настройки сессии → глобальный выбор) и терял
 * параметр `agentRole` из `ChatInput.splitMessageWithTags`: `@fixer …` молча
 * уходил агенту сессии, а сам тег оставался в промпте.
 *
 * Приоритет: `@agent`-упоминание → агент сессии → глобальный выбор.
 * Проверяем сквозной путь (поле ввода → контроллер → транспорт → API), а также
 * очередь и «вернуть в редактор»: роль обязана пережить оба круга.
 */
describe('SessionComposer — @-упоминание агента', () => {
  /** Минимально достаточный агент для `@`-разбора (`agents` в `ChatInput`). */
  const FIXER: AgentInfo = {
    id: 'fixer',
    display_name: 'Fixer',
    capabilities: [],
    enabled: true,
    icon: null,
    color: null,
    description: null,
    available: true,
    mode: 'simple',
    agent_mode: ['primary'],
    max_steps: null,
    provider: null,
    model: null,
    context_file: null,
    is_builtin: true,
    is_overridden: false,
  }

  /** Сессия `SESSION` с заданным агентом в настройках. */
  function setSessionAgent(agentRole?: string): void {
    act(() => {
      useSessionsStore.setState({
        sessions: [{
          id: SESSION,
          name: 'Сессия',
          parent_id: null,
          session_origin: 'user',
          settings: agentRole ? { agentRole } : {},
          pending_messages: [],
          sticky_notes: [],
        } as never],
      })
    })
  }

  /** Опции N-го вызова `enqueueMessage` (`третий аргумент` — тело `POST /prompt`). */
  function optionsOf(callIndex = 0): { agentRole?: string } {
    const call = vi.mocked(synthApi.enqueueMessage).mock.calls[callIndex] as unknown[] | undefined
    return (call?.[2] ?? {}) as { agentRole?: string }
  }

  /** Сторы сессий/агентов/черновиков живут между тестами — чистим за собой. */
  afterEach(() => {
    act(() => {
      useSessionsStore.setState({ sessions: [] })
      useAgentsStore.setState({ activeAgentId: null, defaultAgentId: null })
      useComposerDraftsStore.getState().clearText(SESSION)
    })
  })

  it('@agent сильнее агента сессии', async () => {
    // Сессия настроена на «leader», глобально тоже «leader»: переключить
    // может только упоминание.
    useAgentsStore.setState({ activeAgentId: 'leader', defaultAgentId: 'leader' })
    setSessionAgent('leader')

    const container = await mount({ agents: [FIXER] })
    await send(container, '@fixer почини')

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
    // Текст части сохраняет тег (пользователь видит, к кому обратился).
    expect(vi.mocked(synthApi.enqueueMessage).mock.calls[0]?.[1]).toContain('@fixer')
    expect(optionsOf(0).agentRole).toBe('fixer')
  })

  it('@-тег выключенного агента не переключает агента сессии', async () => {
    // Глобально выбран «fixer», сессия — «leader», но агент выключен:
    // `splitMessageWithTags` не даёт части, уходит агент сессии.
    useAgentsStore.setState({ activeAgentId: 'fixer', defaultAgentId: 'fixer' })
    setSessionAgent('leader')

    const container = await mount({ agents: [{ ...FIXER, enabled: false }] })
    await send(container, '@fixer почини')

    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
    expect(optionsOf(0).agentRole).toBe('leader')
  })

  it('очередь: строка очереди несёт agentRole упоминания', async () => {
    setSessionAgent('leader')
    // Ход идёт: отправка встаёт в очередь, а не в ленту (ADR-118 §1).
    act(() => {
      useChatStore.getState().startTurn(SESSION, { turnId: 't1', status: 'streaming' })
    })

    const container = await mount({ agents: [FIXER] })
    await send(container, '@fixer почини')

    expect(optionsOf(0).agentRole).toBe('fixer')
    const rows = useChatStore.getState().pendingBySession[SESSION] ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0].agentRole).toBe('fixer')
    expect(rows[0].content).toContain('@fixer')
  })

  it('«Вернуть в редактор»: текст с @тегом снова уходит упомянутому агенту', async () => {
    setSessionAgent('leader')
    act(() => {
      useChatStore.getState().setPendingMessages(SESSION, [{ id: 'msg-1', content: '@fixer почини' }])
      useChatStore.getState().updateQueueCount(SESSION, 1)
    })
    vi.mocked(synthApi.returnQueue).mockResolvedValueOnce({
      texts: ['@fixer почини'],
      messages: [],
    } as never)

    const container = await mount({ agents: [FIXER] })
    await expandQueue(container)

    const returnAll = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent === enDict['chat.queue.return'],
    ) as HTMLButtonElement | undefined
    expect(returnAll).toBeTruthy()
    await act(async () => {
      returnAll!.click()
    })
    await flush()

    // Текст вернулся в поле ввода вместе с `@тегом`.
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toContain('@fixer почини')

    // Повторная отправка снова адресует сообщение упомянутому агенту.
    await send(container, textarea.value)
    expect(synthApi.enqueueMessage).toHaveBeenCalledTimes(1)
    expect(optionsOf(0).agentRole).toBe('fixer')
  })
})
