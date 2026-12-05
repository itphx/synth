/**
 * Плашка финальной ошибки как **проекция durable-состояния** (`ChatTab`).
 *
 * Прежнее поведение: `StreamErrorPanel` ставилась только событием `stream.error`,
 * а durable `status.last_turn` её лишь разрешала/снимала. Следствие — клиент, до
 * которого событие не дошло (свежая вкладка, другое устройство без догона
 * журнала), не видел ни плашки, ни кнопки «Повторить», хотя последний ход
 * сессии действительно упал и сервер умеет его продолжить.
 *
 * Новый контракт — плашка выводится из ЛЮБОГО источника:
 *  - (A) живая ошибка этого клиента (`finalErrorBySession`, включая `live: true`);
 *  - (B) durable-ошибка: `status.last_turn.outcome === 'error'` с **повторяемой**
 *    причиной (`provider_error`/`internal`/`empty` — паритет `lib/stopReason.ts`
 *    и серверного `RESUMABLE_TURN_ERROR_REASONS`), вне хода и без отметки о
 *    снятии. Приоритет — у (A): у неё есть текст и LLM-тип ошибки.
 *
 * Здесь проверяются: показ (B) без события, отсев неповторяемых причин и хода,
 * клик «Повторить», снятие по `nothing_to_resume` (до смены исхода) и приоритет
 * живой ошибки.
 *
 * Снятие плашки — сквозное: кроме локальной отметки
 * (`dismissedDurableErrorBySession`, мгновенный фидбек) есть серверная
 * `status.dismissed_error_turn_key` (`POST /sessions/:id/dismiss-error`), которую
 * видит любой клиент. Поэтому здесь же проверяются: скрытие плашки по серверной
 * метке текущего исхода, её недействительность при смене исхода и вызов сервера
 * из ветки `nothing_to_resume` (404 гибрида/старого ядра глушится — локальная
 * отметка остаётся фоллбеком).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ChatTab } from './ChatTab'
import { useChatStore, type FinalStreamError, type MessageData } from '@/stores/chatStore'
import { resetChatStore } from '@/stores/testUtils'
import { useSessionsStore } from '@/stores/sessionsStore'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import type { CenterTab } from '@/stores/useUIStore'

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getSessionMessages: vi.fn(),
      getSessionMessage: vi.fn(),
      getAgents: vi.fn(),
      getSession: vi.fn(),
      toggleMessage: vi.fn(),
      enqueueMessage: vi.fn(),
      recoveryRetry: vi.fn(),
      dismissSessionError: vi.fn(),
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
const TAB: CenterTab = { id: 'chat-s1', type: 'chat', title: 'Сессия', data: { sessionId: SESSION } }

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

/** Durable-исход последнего хода: ошибка с заданной причиной. */
function errorTurn(reason: string, at = '2026-11-03T00:00:05.000Z'): Record<string, unknown> {
  return { outcome: 'error', reason, at }
}

function setSessionSummary(status: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  useSessionsStore.setState({
    sessions: [{
      id: SESSION,
      name: 'Сессия',
      project_id: null,
      session_origin: null,
      status,
      ...extra,
    } as never],
  })
}

function finalError(overrides: Partial<FinalStreamError> = {}): FinalStreamError {
  return {
    streamId: 'stream-1',
    error: 'boom',
    errorType: 'network_error',
    live: true,
    ...overrides,
  }
}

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
  setSessionSummary({ blocked: null })
  vi.mocked(synthApi.getAgents).mockResolvedValue({ agents: [] as AgentInfo[], default_agent: 'assistant' })
  vi.mocked(synthApi.getSession).mockResolvedValue({
    id: SESSION,
    settings: {},
    session_origin: null,
    pending_messages: [],
    sticky_notes: [],
    status: {},
    current_stream: null,
  } as never)
  vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'retried' } as never)
  vi.mocked(synthApi.dismissSessionError).mockResolvedValue({ dismissed_turn_key: null } as never)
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
 * Смонтировать вкладку с durable-исходом и (опционально) живой ошибкой.
 *
 * Сводка сессии кладётся **после** монтирования: загрузка детали пишет в стор
 * свою копию сессии (`upsertSession`) и без `last_turn` обнулила бы исход.
 */
async function mountWith(opts: {
  status: Record<string, unknown>
  messages?: MessageData[]
  error?: FinalStreamError | null
  extraSession?: Record<string, unknown>
  /** Не класть сводку в стор — проверка «состояние сессии неизвестно». */
  skipSummary?: boolean
}): Promise<HTMLElement> {
  vi.mocked(synthApi.getSessionMessages).mockResolvedValue({
    messages: opts.messages ?? [userMsg('u-1', 1, 'вопрос')],
    session_id: SESSION,
    has_more: false,
    next_before: null,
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
  if (opts.skipSummary) {
    // Записи сессии в сторе нет вовсе (сбой/задержка загрузки детали, пустой
    // список): состояние сессии, включая архивность, неизвестно.
    useSessionsStore.setState({ sessions: [] })
  } else {
    setSessionSummary(opts.status, opts.extraSession)
  }
  await flush()
  if (opts.error) {
    await act(async () => {
      useChatStore.getState().setFinalStreamError(SESSION, opts.error!)
    })
    await flush()
  }
  return container
}

function panel(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="stream-error-panel"]')
}

/** Раскрыть «Детали» плашки (сырой текст провайдера живёт там). */
async function openDetails(el: HTMLElement): Promise<void> {
  const toggle = el.querySelector('[data-testid="stream-error-panel-details"]') as HTMLButtonElement | null
  expect(toggle).not.toBeNull()
  await act(async () => {
    toggle!.click()
  })
}

/** Кнопки-действия плашки (без переключателя «Детали»). */
function actionButtons(el: HTMLElement): HTMLButtonElement[] {
  return Array.from(el.querySelectorAll('button'))
    .filter((b) => b.getAttribute('data-testid') !== 'stream-error-panel-details')
}

function retryButton(container: HTMLElement): HTMLButtonElement | undefined {
  const el = panel(container)
  if (!el) return undefined
  return Array.from(el.querySelectorAll('button'))
    .find((b) => (b.textContent ?? '').trim() === 'Retry') as HTMLButtonElement | undefined
}

async function clickRetry(container: HTMLElement): Promise<void> {
  const button = retryButton(container)
  expect(button).toBeTruthy()
  await act(async () => {
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

describe('ChatTab — плашка из durable-состояния (без события stream.error)', () => {
  it('durable provider_error → плашка и «Повторить» есть, тоста нет', async () => {
    // Свежая вкладка/другое устройство: событие `stream.error` до клиента не
    // дошло вовсе (его нет в сторе), но серверный исход последнего хода — сбой.
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })

    expect(panel(container)).not.toBeNull()
    expect(panel(container)!.textContent).toContain(enDict['chat.streamError.generic'])
    expect(retryButton(container)).toBeDefined()
    // Тост — от события; его не было, значит и тоста быть не должно.
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it.each(['output_limit', 'steps_limit', 'denied', 'stopped_by_user'])(
    'durable reason «%s» (неповторяемая) → плашки нет',
    async (reason) => {
      const container = await mountWith({ status: { blocked: null, last_turn: errorTurn(reason) } })

      expect(panel(container)).toBeNull()
    },
  )

  it('durable-ошибка, но локальный ход стримится → плашки нет', async () => {
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })
    expect(panel(container)).not.toBeNull()

    // Ход пошёл (например, повтор уже запущен): durable `last_turn` обновится
    // только по финалу, и плашка висела бы всё продолжение хода.
    await act(async () => {
      useChatStore.getState().startTurn(SESSION, { turnId: 't2', status: 'streaming' })
    })
    await flush()

    expect(panel(container)).toBeNull()
  })

  it('durable-ошибка, но серверная активность busy → плашки нет', async () => {
    const container = await mountWith({
      status: { blocked: null, last_turn: errorTurn('provider_error') },
      extraSession: { activity: { type: 'busy' } },
    })

    expect(panel(container)).toBeNull()
  })

  it('клик «Повторить» в durable-плашке → recoveryRetry', async () => {
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })

    await clickRetry(container)

    expect(synthApi.recoveryRetry).toHaveBeenCalledTimes(1)
    expect(synthApi.recoveryRetry).toHaveBeenCalledWith(SESSION)
    // Прежний путь (отключить реплику + отправить заново) не используется.
    expect(synthApi.toggleMessage).not.toHaveBeenCalled()
    expect(synthApi.enqueueMessage).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      text: enDict['chat.streamError.retrySent'],
    }))
  })

  it('nothing_to_resume → плашка гаснет до смены исхода, после смены — снова видна', async () => {
    vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'nothing_to_resume' } as never)
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })
    expect(panel(container)).not.toBeNull()

    await clickRetry(container)

    // Повторять нечего, а `status.last_turn` сервер не поменял: без отметки
    // плашка вернулась бы следующим рендером (мёртвая кнопка «Повторить»).
    expect(panel(container)).toBeNull()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      text: enDict['chat.streamError.nothingToRetry'],
    }))

    // Тот же исход (тот же `turnKey`) — плашка не возвращается.
    setSessionSummary({ blocked: null, last_turn: errorTurn('provider_error') })
    await flush()
    expect(panel(container)).toBeNull()

    // Исход сменился (новый `at`) — новый шанс нажать «Повторить».
    setSessionSummary({
      blocked: null,
      last_turn: errorTurn('provider_error', '2026-11-03T00:10:00.000Z'),
    })
    await flush()
    expect(panel(container)).not.toBeNull()
  })

  it('серверная метка снятия для этого исхода → durable-плашки нет (другое устройство)', async () => {
    // Свежий клиент: локальной отметки нет вовсе, но сервер говорит, что этот
    // исход человек уже снял (`status.dismissed_error_turn_key === turnKey`).
    const lastTurn = errorTurn('provider_error')
    const container = await mountWith({
      status: {
        blocked: null,
        last_turn: lastTurn,
        dismissed_error_turn_key: `error|${lastTurn.at as string}`,
      },
    })

    expect(panel(container)).toBeNull()
  })

  it('метка снятия относится к прошлому исходу → плашка видна (смена исхода возвращает её)', async () => {
    const container = await mountWith({
      status: {
        blocked: null,
        last_turn: errorTurn('provider_error', '2026-11-03T00:10:00.000Z'),
        // Снят предыдущий исход (`at` другой) — новый требует своей отметки.
        dismissed_error_turn_key: 'error|2026-11-03T00:00:05.000Z',
      },
    })

    expect(panel(container)).not.toBeNull()
  })

  it('nothing_to_resume → снятие уходит на сервер (сквозная метка)', async () => {
    vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'nothing_to_resume' } as never)
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })

    await clickRetry(container)

    // Локальная отметка — мгновенный фидбек, серверная — сквозное снятие
    // (на другом устройстве/после перезагрузки плашки уже не будет).
    expect(synthApi.dismissSessionError).toHaveBeenCalledTimes(1)
    expect(synthApi.dismissSessionError).toHaveBeenCalledWith(SESSION)
    expect(useChatStore.getState().dismissedDurableErrorBySession[SESSION]).toBe(
      `error|2026-11-03T00:00:05.000Z`,
    )
  })

  it('404 от серверной метки (гибрид/старое ядро) → плашка всё равно снята локально', async () => {
    vi.mocked(synthApi.recoveryRetry).mockResolvedValue({ status: 'nothing_to_resume' } as never)
    vi.mocked(synthApi.dismissSessionError).mockRejectedValue(
      Object.assign(new Error('not found'), { status: 404, code: 'NOT_FOUND' }),
    )
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('provider_error') } })
    expect(panel(container)).not.toBeNull()

    await clickRetry(container)

    // Ошибку глушим: локальная отметка — фоллбек, тост об ошибке не нужен.
    expect(panel(container)).toBeNull()
    expect(mocks.notify).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
  })

  it('живая ошибка главнее durable: показывается свой текст и тип', async () => {
    const container = await mountWith({
      status: { blocked: null, last_turn: errorTurn('provider_error') },
      error: finalError({ errorType: 'network_error', error: 'boom' }),
    })

    // Одна плашка, и она живая: у живой ошибки видно сырой текст провайдера,
    // у durable-проекции его нет вовсе.
    expect(container.querySelectorAll('[data-testid="stream-error-panel"]')).toHaveLength(1)
    // Сырой текст провайдера — в «Деталях» (в строке он дублировал причину).
    await openDetails(panel(container)!)
    expect(panel(container)!.textContent).toContain('boom')
    expect(panel(container)!.textContent).toContain(enDict['chat.streamError.generic'])
  })

  it('durable-проекция не подставляет ни текста провайдера, ни повторного входа в гибрид', async () => {
    // Durable-проекция знает только причину: ни текста провайдера, ни
    // LLM-типа ошибки у неё нет, поэтому ни сырой строки, ни кнопки «Войти в
    // гибрид заново» в ней не появляется — только общий заголовок и «Повторить».
    const container = await mountWith({ status: { blocked: null, last_turn: errorTurn('internal') } })

    const el = panel(container)
    expect(el).not.toBeNull()
    expect(el!.textContent).toContain(enDict['chat.streamError.generic'])
    expect(el!.textContent).not.toContain(enDict['chat.streamError.hybridRelogin'])
    // Ровно одно действие — «Повторить» (`internal` — повторяемая причина);
    // переключатель «Детали» действием не считается.
    expect(actionButtons(el!)).toHaveLength(1)
  })
})

/**
 * Архивная сессия (PROP-154): архив read-only, поэтому действие плашки, ведущее
 * в `409 SESSION_ARCHIVED`, не показывается.
 *
 *  - durable-плашки нет **вовсе**: повторять нечего, а причина уже видна
 *    durable-записью `execution_stopped` в ленте;
 *  - живая плашка есть (она описывает случившееся), но без кнопки «Повторить»;
 *  - метка снятия (`POST /:id/dismiss-error`) архив не нарушает — это view-state,
 *    такой же durable-флаг просмотра, как `viewedTurnKey` у `/:id/view`.
 */
describe('ChatTab — архивная сессия: плашка без действия', () => {
  const ARCHIVED_AT = '2026-11-04T10:00:00.000Z'

  it('архивная + durable-ошибка → плашки нет вовсе', async () => {
    const container = await mountWith({
      status: { blocked: null, last_turn: errorTurn('provider_error') },
      extraSession: { archived_at: ARCHIVED_AT },
    })

    expect(panel(container)).toBeNull()
  })

  it('архивная + живая ошибка → плашка есть, кнопки «Повторить» нет', async () => {
    const container = await mountWith({
      status: { blocked: null },
      extraSession: { archived_at: ARCHIVED_AT },
      error: finalError({ error: 'boom' }),
    })

    const el = panel(container)
    expect(el).not.toBeNull()
    // Текст ошибки виден (в «Деталях») — событие было, и оно о случившемся.
    await openDetails(el!)
    expect(el!.textContent).toContain('boom')
    // Действия нет: `POST /:id/recovery/retry` на архиве ответил бы 409.
    expect(retryButton(container)).toBeUndefined()
    expect(actionButtons(el!)).toHaveLength(0)
  })

  it('не архивная + живая ошибка → прежнее поведение (кнопка есть)', async () => {
    const container = await mountWith({
      status: { blocked: null },
      error: finalError({ error: 'boom' }),
    })

    expect(panel(container)).not.toBeNull()
    expect(retryButton(container)).toBeDefined()
  })
})

/**
 * Состояние сессии **неизвестно** (записи в сторе нет, `archived_at` тоже).
 *
 * Durable-плашка — единственная форма, которая предлагает действие, ведущее в
 * `409 SESSION_ARCHIVED` на архивной сессии. Пока запись сессии не пришла,
 * архивность неизвестна (отсутствие поля и `null` неразличимы — частичный
 * `session.updated`/`PATCH`-эхо мог дать запись без сводки), поэтому плашку не
 * показываем: мигнуть кнопкой, которая гарантированно падает `409`, — обман.
 * Как только запись появилась (`archived_at: null` — серверный факт «активна»),
 * плашка законна: живая форма от этого гейта не страдает вовсе.
 */
describe('ChatTab — состояние сессии неизвестно: durable-плашки нет, пока запись не пришла', () => {
  it('записи нет → плашки нет; запись появилась (archived_at: null) → плашка есть', async () => {
    // Деталь сессии недоступна (сеть/5xx): компонент не кладёт запись в стор.
    vi.mocked(synthApi.getSession).mockRejectedValue(
      Object.assign(new Error('unavailable'), { status: 500 }),
    )

    const container = await mountWith({
      status: { blocked: null, last_turn: errorTurn('provider_error') },
      skipSummary: true,
    })

    expect(panel(container)).toBeNull()

    // Сводка доехала (список сессий или `session.updated`): `archived_at: null` —
    // серверный факт «сессия активна», значит действие законно.
    setSessionSummary(
      { blocked: null, last_turn: errorTurn('provider_error') },
      { archived_at: null },
    )
    await flush()

    expect(panel(container)).not.toBeNull()
    expect(retryButton(container)).toBeDefined()
  })

  it('запись появилась сразу архивной → плашки нет вовсе', async () => {
    vi.mocked(synthApi.getSession).mockRejectedValue(
      Object.assign(new Error('unavailable'), { status: 500 }),
    )

    const container = await mountWith({
      status: { blocked: null, last_turn: errorTurn('provider_error') },
      skipSummary: true,
    })
    expect(panel(container)).toBeNull()

    setSessionSummary(
      { blocked: null, last_turn: errorTurn('provider_error') },
      { archived_at: '2026-11-04T10:00:00.000Z' },
    )
    await flush()

    // Архив read-only: повтор ответил бы 409 — плашки нет.
    expect(panel(container)).toBeNull()
  })
})
