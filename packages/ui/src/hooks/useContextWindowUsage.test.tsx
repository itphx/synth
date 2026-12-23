import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore/i18n пишет в localStorage — в Node/vitest его нет.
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
  policy: 'warn' as 'off' | 'warn' | 'enforce',
}))

vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
vi.mock('@/lib/api/contextWindowSettings', () => ({
  useContextWindowPolicy: () => mocks.policy,
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import {
  CONTEXT_BLOCK_PERCENT,
  CONTEXT_WARN_PERCENT,
  contextLevel,
  resetContextWindowWarningState,
  useContextWindowUsage,
  useContextWindowWarning,
  type ContextWindowUsage,
} from './useContextWindowUsage'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

let usage: ContextWindowUsage
let warnPercent = 0

function Probe({ sessionId }: { sessionId?: string }) {
  usage = useContextWindowUsage(sessionId)
  return null
}

function WarningProbe({
  sessionId,
  percent,
  active,
  ready = true,
}: {
  sessionId?: string
  percent: number
  active?: boolean
  ready?: boolean
}) {
  warnPercent = percent
  useContextWindowWarning(sessionId, percent, active, ready)
  return null
}

async function render(element: React.ReactElement): Promise<{ root: Root; container: HTMLElement }> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{element}</I18nProvider>)
  })
  await act(async () => {})
  return { root, container }
}

function message(overrides: Partial<MessageData> & { id: string }): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: 'x',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T17:00:00.000Z',
    ...overrides,
  } as MessageData
}

function withUsage(id: string, inputTokens: number, overrides: Partial<MessageData> = {}): MessageData {
  return message({
    id,
    usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
    ...overrides,
  })
}

function setMessages(messages: MessageData[], sessionId = 's1'): void {
  useChatStore.setState({ messagesBySession: { [sessionId]: messages } } as never)
}

/**
 * ADR-119: серверная оценка занятости контекста (деталь-DTO сессии или
 * событие `context.summarization_applied`).
 */
function setContextUsage(
  sessionId: string,
  usage: { tokens: number; limit: number; estimated: boolean },
): void {
  useChatStore.setState({ contextUsageBySession: { [sessionId]: usage } } as never)
}

function setModel(contextWindow?: number): void {
  useProvidersStore.setState({
    models: contextWindow === undefined
      ? [{ id: 'mm', name: 'mm' }]
      : [{ id: 'mm', name: 'mm', context_window: contextWindow }],
    selectedModelName: null,
  } as never)
}

/**
 * Полный каталог для селекторов (`catalogModels`) — основной источник окна.
 *
 * `contextWindow === undefined` — модель без `context_window` (окно неизвестно).
 */
function setCatalogModel(contextWindow?: number): void {
  useProvidersStore.setState({
    catalogModels: contextWindow === undefined
      ? [{ id: 'mm', name: 'mm', provider: 'mock', enabled: true, isDefault: false }]
      : [{ id: 'mm', name: 'mm', provider: 'mock', enabled: true, isDefault: false, context_window: contextWindow }],
    catalogLoaded: true,
  } as never)
}

beforeEach(() => {
  mocks.notify.mockClear()
  mocks.policy = 'warn'
  resetContextWindowWarningState()
  try {
    window.sessionStorage.clear()
  } catch {
    // нет storage в окружении — не критично
  }
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'mm' } }],
  } as never)
  setModel(200_000)
  // Полный каталог по умолчанию не задействован: окно берётся из страницы
  // (`models`). Тесты про `catalogModels` выставляют его сами
  // (`setCatalogModel`); `catalogLoaded: true` — чтобы фоновая догрузка каталога
  // не ходила в сеть там, где она не повод теста.
  useProvidersStore.setState({
    catalogModels: [],
    catalogLoaded: true,
    loadCatalogModels: async () => {},
  } as never)
  setMessages([])
  useChatStore.setState({ contextUsageBySession: {} } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
})

describe('useContextWindowUsage — токены и окно', () => {
  it('берёт usage последнего assistant-сообщения', async () => {
    setMessages([withUsage('m1', 195_593)])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(195_603)
    expect(usage.percent).toBe(98)
    expect(usage.windowTokens).toBe(200_000)
    expect(usage.isEstimated).toBe(false)
  })

  it('сообщение без usage в конце не сбрасывает процент в 0', async () => {
    setMessages([
      withUsage('m1', 195_593),
      message({ id: 'm2', content: '' }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(195_603)
    expect(usage.percent).toBe(98)
  })

  it('пропускает disabled/hidden сообщения с usage', async () => {
    setMessages([
      withUsage('m1', 100_000),
      withUsage('m2', 195_593, { disabled: true }),
      withUsage('m3', 195_593, { hidden: true }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(100_010)
    expect(usage.percent).toBe(50)
  })

  it('live-usage стримящегося сообщения больше last → берётся live', async () => {
    setMessages([
      withUsage('m1', 10_000),
      message({ id: 'live', status: 'streaming', usage: { input_tokens: 150_000, output_tokens: 0, total_tokens: 150_000 } }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(150_000)
    expect(usage.percent).toBe(75)
    expect(usage.level).toBe('warning')
  })

  it('последний завершённый ответ больше live → берётся он', async () => {
    setMessages([
      withUsage('m1', 120_000),
      message({ id: 'live', status: 'streaming' }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(120_010)
  })

  it('окно берётся из модели сессии (поиск по id или name)', async () => {
    setModel(100_000)
    setMessages([withUsage('m1', 50_000)])
    await render(<Probe sessionId="s1" />)
    expect(usage.windowTokens).toBe(100_000)
    expect(usage.percent).toBe(50)
    expect(usage.isEstimated).toBe(false)
  })

  it('у модели нет context_window → фолбэк 200 000 и isEstimated', async () => {
    setModel(undefined)
    setMessages([withUsage('m1', 50_000)])
    await render(<Probe sessionId="s1" />)
    expect(usage.windowTokens).toBe(200_000)
    expect(usage.isEstimated).toBe(true)
    expect(usage.percent).toBe(25)
  })

  it('процент клампится в 0..100', async () => {
    setMessages([withUsage('m1', 400_000)])
    await render(<Probe sessionId="s1" />)
    expect(usage.percent).toBe(100)
  })

  it('без сессии/сообщений — ноль', async () => {
    await render(<Probe />)
    expect(usage.inputTokens).toBe(0)
    expect(usage.percent).toBe(0)
    expect(usage.level).toBe('ok')
    // Без сессии готовности нет (и тост на 80% при sessionId === undefined молчит).
    expect(usage.ready).toBe(false)
  })

  it('ready: false без загруженных сообщений/серверной оценки; true после истории или serverUsage', async () => {
    // Без сообщений и без serverUsage (сессия есть, данных ещё нет).
    useChatStore.setState({ messagesBySession: {}, contextUsageBySession: {} } as never)
    await render(<Probe sessionId="s1" />)
    expect(usage.ready).toBe(false)

    await act(async () => {
      setMessages([withUsage('m1', 10_000)])
    })
    expect(usage.ready).toBe(true)

    // Серверная оценка делает сессию ready и без загруженной истории.
    await act(async () => {
      useChatStore.setState({ messagesBySession: {}, contextUsageBySession: {} } as never)
    })
    expect(usage.ready).toBe(false)

    await act(async () => {
      setContextUsage('s1', { tokens: 20_000, limit: 200_000, estimated: false })
    })
    expect(usage.ready).toBe(true)
  })

  it('реагирует на новое сообщение без пересоздания компонента', async () => {
    setMessages([withUsage('m1', 10_000)])
    const { root } = await render(<Probe sessionId="s1" />)
    expect(usage.percent).toBe(5)

    await act(async () => {
      setMessages([withUsage('m1', 10_000), withUsage('m2', 180_000)])
    })
    expect(usage.percent).toBe(90)
    expect(usage.level).toBe('critical')

    await act(async () => {
      root.render(
        <I18nProvider>
          <Probe sessionId="s1" />
        </I18nProvider>,
      )
    })
  })
})

/**
 * ADR-119: индикатор занятости контекста после компактизации.
 *
 * Клиентский расчёт по `usage` последнего assistant-сообщения после сжатия
 * не годится: замер ДО резюме неактуален (core, M2), а usage служебного шага
 * сжатия — это расход вызова сжатия, а не занятость окна. Поэтому источник
 * истины — серверная оценка (`context_usage` / `context_tokens`).
 */
describe('useContextWindowUsage — после компактизации (ADR-119)', () => {
  it('резюме последним: usage до него не берётся (индикатор не остаётся до-сжатым)', async () => {
    setMessages([
      withUsage('m1', 195_593),
      message({ id: 'sum', role: 'summary', content: 'итог беседы' }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(0)
    expect(usage.percent).toBe(0)
  })

  it('резюме последним + серверная оценка: индикатор показывает её', async () => {
    setContextUsage('s1', { tokens: 20_000, limit: 200_000, estimated: false })
    setMessages([
      withUsage('m1', 195_593),
      message({ id: 'sum', role: 'summary', content: 'итог беседы' }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(20_000)
    expect(usage.windowTokens).toBe(200_000)
    expect(usage.percent).toBe(10)
  })

  it('свежий замер ПОСЛЕ резюме важнее серверной оценки (после сжатия ход продолжается)', async () => {
    setContextUsage('s1', { tokens: 20_000, limit: 200_000, estimated: false })
    setMessages([
      withUsage('m1', 195_593),
      message({ id: 'sum', role: 'summary', content: 'итог беседы' }),
      withUsage('m3', 40_000),
    ])
    await render(<Probe sessionId="s1" />)
    // Замер после резюме — свежий, он и есть занятость контекста.
    expect(usage.inputTokens).toBe(40_010)
    expect(usage.percent).toBe(20)
  })

  it('шаг сжатия (agent_role: summary) не является источником usage', async () => {
    setMessages([withUsage('m1', 195_593, { agent_role: 'summary' })])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(0)
    expect(usage.percent).toBe(0)
  })

  it('сообщение auto_summary не является источником usage', async () => {
    setMessages([withUsage('m1', 195_593, { metadata: { type: 'auto_summary' } })])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(0)
    expect(usage.percent).toBe(0)
  })

  it('свежий клиентский замер важнее серверной оценки, а окно — из серверной', async () => {
    setContextUsage('s1', { tokens: 20_000, limit: 50_000, estimated: false })
    setMessages([withUsage('m1', 25_000)])
    await render(<Probe sessionId="s1" />)
    // Замер последнего assistant после резюме — источник занятости.
    expect(usage.inputTokens).toBe(25_010)
    // Окно модели — из серверной оценки (окно одно и то же).
    expect(usage.windowTokens).toBe(50_000)
    expect(usage.percent).toBe(50)
    expect(usage.isEstimated).toBe(false)
  })

  /**
   * Осознанное изменение поведения (решение владельца): серверная оценка окна
   * больше не перекрывает окно, известное каталогу. Кэш записи сессии хранит
   * `contextWindow: 0` → `estimated: true`, и сам не восстанавливается — при
   * старом правиле индикатор навсегда показывал фолбэк 200 000 при реальном
   * 1 000 000 (лечил только повторный выбор модели).
   */
  it('сервер отдал оценку окна — окно берётся из каталога, isEstimated снимается', async () => {
    setContextUsage('s1', { tokens: 40_000, limit: 200_000, estimated: true })
    setMessages([withUsage('m1', 195_593)])
    await render(<Probe sessionId="s1" />)
    // Источник занятости — свежий клиентский замер, окно — из каталога (200 000,
    // его знает модель сессии), оценка сервера не используется.
    expect(usage.inputTokens).toBe(195_603)
    expect(usage.windowTokens).toBe(200_000)
    expect(usage.percent).toBe(98)
    expect(usage.isEstimated).toBe(false)
  })

  it('сообщение без usage в конце по-прежнему не сбрасывает индикатор в 0', async () => {
    setMessages([
      withUsage('m1', 195_593),
      message({ id: 'm2', content: '' }),
    ])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(195_603)
    expect(usage.percent).toBe(98)
  })
})

/**
 * Смена модели сессии: `usage` последнего assistant снят **другой** моделью
 * (окно у неё другое), поэтому клиентский замер неприменим — занятость берётся
 * из серверной оценки `context_usage`, посчитанной по текущей модели.
 */
describe('useContextWindowUsage — после смены модели (ADR-119)', () => {
  it('замер другой модели не применяется — источник серверная оценка', async () => {
    // Каталог окна не знает (модель вне каталога) — окно и оценка серверные.
    setModel(undefined)
    setContextUsage('s1', { tokens: 42_000, limit: 1_000_000, estimated: true })
    setMessages([withUsage('m1', 195_593, { model: 'old-model' })])
    await render(<Probe sessionId="s1" />)
    // Замер прежней модели (195 603) против окна 1M дал бы 20% «наугад».
    expect(usage.inputTokens).toBe(42_000)
    expect(usage.windowTokens).toBe(1_000_000)
    expect(usage.percent).toBe(4)
    expect(usage.isEstimated).toBe(true)
  })

  it('провайдер другой модели тоже отсекает замер', async () => {
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'mm', provider: 'mock' } }],
    } as never)
    setContextUsage('s1', { tokens: 42_000, limit: 1_000_000, estimated: false })
    setMessages([withUsage('m1', 195_593, { provider: 'other-provider' })])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(42_000)
  })

  it('серверной оценки нет — прежнее поведение (замер не обнуляется)', async () => {
    setMessages([withUsage('m1', 195_593, { model: 'old-model' })])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(195_603)
    expect(usage.percent).toBe(98)
  })

  it('замер своей модели по-прежнему важнее серверной оценки', async () => {
    setContextUsage('s1', { tokens: 42_000, limit: 200_000, estimated: false })
    setMessages([withUsage('m1', 100_000, { model: 'mm', provider: 'mock' })])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(100_010)
  })
})

/**
 * Окно из **полного** каталога (`catalogModels`).
 *
 * Кэш записи сессии (`context_usage`) сам не восстанавливается: если ход
 * закончился, когда окно модели было неизвестно, он хранит `estimated: true`
 * с фолбэком `DEFAULT_CONTEXT_WINDOW`. Известное каталогу окно (1 000 000 у
 * `GigaChat/…`) должно побеждать серверную оценку, иначе индикатор навсегда
 * показывал бы «≈200 000 (100%)» и «окно модели не задано».
 */
describe('useContextWindowUsage — окно из полного каталога', () => {
  it('сервер отдал оценку окна, а каталог знает 1 000 000 → окно каталога, isEstimated: false', async () => {
    setCatalogModel(1_000_000)
    setContextUsage('s1', { tokens: 222_014, limit: 200_000, estimated: true })
    setMessages([])
    await render(<Probe sessionId="s1" />)
    expect(usage.inputTokens).toBe(222_014)
    expect(usage.windowTokens).toBe(1_000_000)
    expect(usage.percent).toBe(22)
    expect(usage.isEstimated).toBe(false)
  })

  it('каталог окна не знает + сервер отдал оценку → прежнее поведение (200 000 / true)', async () => {
    setModel(undefined)
    setContextUsage('s1', { tokens: 222_014, limit: 200_000, estimated: true })
    setMessages([])
    await render(<Probe sessionId="s1" />)
    expect(usage.windowTokens).toBe(200_000)
    expect(usage.isEstimated).toBe(true)
    // Переполнение клампится — ровно то, что видел владелец.
    expect(usage.percent).toBe(100)
  })

  it('серверное окно известно → оно главнее каталога (одна пара, один источник)', async () => {
    setCatalogModel(200_000)
    setContextUsage('s1', { tokens: 20_000, limit: 50_000, estimated: false })
    setMessages([])
    await render(<Probe sessionId="s1" />)
    expect(usage.windowTokens).toBe(50_000)
    expect(usage.isEstimated).toBe(false)
  })

  it('окно не загруженного полного каталога догружается (один раз, идемпотентно)', async () => {
    const loadCatalogModels = vi.fn(async () => {})
    useProvidersStore.setState({ catalogLoaded: false, loadCatalogModels } as never)
    setContextUsage('s1', { tokens: 222_014, limit: 200_000, estimated: true })
    setMessages([])
    await render(<Probe sessionId="s1" />)
    expect(loadCatalogModels).toHaveBeenCalledTimes(1)
  })

  it('окно каталога не запрашивается, когда сервер его знает', async () => {
    const loadCatalogModels = vi.fn(async () => {})
    useProvidersStore.setState({ catalogLoaded: false, loadCatalogModels } as never)
    setContextUsage('s1', { tokens: 20_000, limit: 50_000, estimated: false })
    setMessages([])
    await render(<Probe sessionId="s1" />)
    expect(loadCatalogModels).not.toHaveBeenCalled()
  })
})

describe('useContextWindowUsage — модель агента (agent_model)', () => {
  it('agent_model важнее настроек сессии и глобального выбора: окно модели агента', async () => {
    useSessionsStore.setState({
      sessions: [{
        id: 's1',
        name: 'S',
        project_id: 'p1',
        settings: { model: 'deepseek-flash', provider: 'deepseek' },
        agent_model: { provider: 'nvidia', model: 'nemotron', failure: null },
      }],
    } as never)
    useProvidersStore.setState({
      models: [
        { id: 'deepseek-flash', name: 'deepseek-flash', provider: 'deepseek', context_window: 1_000_000 },
        { id: 'nemotron', name: 'nemotron', provider: 'nvidia', context_window: 128_000 },
      ],
      selectedModelName: 'deepseek-flash',
      catalogModels: [],
      catalogLoaded: true,
      loadCatalogModels: async () => {},
    } as never)
    // Серверный context_usage ещё со старым окном (deepseek-flash, 1M).
    setContextUsage('s1', { tokens: 40_000, limit: 1_000_000, estimated: false })
    setMessages([withUsage('m1', 40_000, { model: 'nemotron', provider: 'nvidia' })])
    await render(<Probe sessionId="s1" />)
    expect(usage.windowTokens).toBe(128_000)
    expect(usage.isEstimated).toBe(false)
    expect(usage.inputTokens).toBe(40_010)
  })

  it('замер assistant-сообщения с моделью агента не отсекается', async () => {
    useSessionsStore.setState({
      sessions: [{
        id: 's1',
        name: 'S',
        project_id: 'p1',
        settings: { model: 'deepseek-flash', provider: 'deepseek' },
        agent_model: { provider: 'nvidia', model: 'nemotron', failure: null },
      }],
    } as never)
    useProvidersStore.setState({
      models: [
        { id: 'deepseek-flash', name: 'deepseek-flash', provider: 'deepseek', context_window: 1_000_000 },
        { id: 'nemotron', name: 'nemotron', provider: 'nvidia', context_window: 128_000 },
      ],
      selectedModelName: 'deepseek-flash',
      catalogModels: [],
      catalogLoaded: true,
      loadCatalogModels: async () => {},
    } as never)
    setContextUsage('s1', { tokens: 10_000, limit: 1_000_000, estimated: false })
    setMessages([withUsage('m1', 50_000, { model: 'nemotron', provider: 'nvidia' })])
    await render(<Probe sessionId="s1" />)
    // Замер снят моделью агента — он применим и важнее серверной оценки.
    expect(usage.inputTokens).toBe(50_010)
    expect(usage.windowTokens).toBe(128_000)
  })
})

describe('contextLevel — пороги', () => {
  it('ok < 50, notice 50..74, warning 75..89, critical ≥ 90', () => {
    expect(contextLevel(0)).toBe('ok')
    expect(contextLevel(49)).toBe('ok')
    expect(contextLevel(50)).toBe('notice')
    expect(contextLevel(74)).toBe('notice')
    expect(contextLevel(75)).toBe('warning')
    expect(contextLevel(89)).toBe('warning')
    expect(contextLevel(90)).toBe('critical')
    expect(contextLevel(100)).toBe('critical')
  })

  it('пороги предупреждений — 80 (тост) и 90 (блок)', () => {
    expect(CONTEXT_WARN_PERCENT).toBe(80)
    expect(CONTEXT_BLOCK_PERCENT).toBe(90)
  })
})

describe('useContextWindowWarning — тост на 80%', () => {
  it('не показывает тост ниже порога', async () => {
    await render(<WarningProbe sessionId="s1" percent={79} />)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('показывает тост при первом реальном наблюдении ≥80 (открытие полной сессии) и не дублирует', async () => {
    // Решение владельца: «При открытии сессии ≥80% тост показываем».
    const { root } = await render(<WarningProbe sessionId="s1" percent={80} />)
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      type: 'warning',
      category: 'queue',
      sessionId: 's1',
    })

    // Повторный рендер/рост процента — не дублирует (edge: prev ≥ 80).
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={95} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(warnPercent).toBe(95)

    // Ниже порога — разоружаем, затем реальный переход: второй тост.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={70} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={80} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(2)
    expect(mocks.notify.mock.calls[1]![0]).toMatchObject({ type: 'warning', category: 'queue', sessionId: 's1' })
  })

  it('ready=false (данные грузятся) не тостит и не фиксирует prev; затем ready=true, 85 — один тост', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={0} ready={false} />)
    expect(mocks.notify).not.toHaveBeenCalled()

    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={85} ready />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      type: 'warning',
      category: 'queue',
      sessionId: 's1',
    })
  })

  it('не-загруженный ноль не сбрасывает ключ дедупликации (перезагрузка/переоткрытие вкладки)', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={85} />)
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(window.sessionStorage.getItem('ctx-warn:s1:80')).not.toBeNull()

    // Монтирование/перезагрузка: сообщения ещё не загружены → percent = 0.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={0} ready={false} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(window.sessionStorage.getItem('ctx-warn:s1:80')).not.toBeNull()

    // Загрузка истории: тот же эпизод ≥80% — второго тоста нет.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={93} ready />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)
  })

  it('ready=false с процентом ≥80 не тостит; ready=true с тем же ≥80 — один тост', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={90} ready={false} active />)
    expect(mocks.notify).not.toHaveBeenCalled()

    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={90} ready active />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({ sessionId: 's1' })
  })

  it('пересчёт без изменения процента (событие каталога после сохранения провайдера) не тостит', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={70} />)
    expect(mocks.notify).not.toHaveBeenCalled()
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={85} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Имитация каскада events: хук пересчитывается с тем же процентом
    // (рендер с теми же пропсами — эффект перезапускается, prev остаётся 85).
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={85} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={85} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)
  })

  it('неактивная вкладка не тостит даже на переходе (фоновая сессия)', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={70} active={false} />)
    expect(mocks.notify).not.toHaveBeenCalled()
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={90} active={false} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).not.toHaveBeenCalled()

    // Переход произошёл в фоне; активация вкладки без нового перехода — тоста нет.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={90} active />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('после падения ниже порога предупреждение снова вооружается (компактизация → рост)', async () => {
    const { root } = await render(<WarningProbe sessionId="s1" percent={70} />)
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={85} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Компактизация: процент упал ниже 80 — ключ снят.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={40} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Следующий реальный переход — снова тост.
    await act(async () => {
      root!.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={88} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(2)
  })

  it('отдельный ключ на сессию', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'S', project_id: 'p1', settings: { model: 'mm' } },
        { id: 's2', name: 'S2', project_id: 'p1', settings: { model: 'mm' } },
      ],
    } as never)
    // Один экземпляр хука на всю последовательность (edge-trigger: переход
    // должен наблюдаться в одном экземпляре, не между разными рендерами).
    const { root } = await render(<WarningProbe sessionId="s1" percent={70} />)
    expect(mocks.notify).not.toHaveBeenCalled()

    await act(async () => {
      root.render(
        <I18nProvider>
          <WarningProbe sessionId="s1" percent={80} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.render(
        <I18nProvider>
          <WarningProbe sessionId="s2" percent={70} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.render(
        <I18nProvider>
          <WarningProbe sessionId="s2" percent={80} />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(2)
  })

  it('политика off — тоста нет', async () => {
    mocks.policy = 'off'
    await render(<WarningProbe sessionId="s1" percent={95} />)
    expect(mocks.notify).not.toHaveBeenCalled()
  })
})
