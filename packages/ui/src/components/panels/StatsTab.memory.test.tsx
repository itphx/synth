import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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
  getModels: vi.fn(),
  getProjectStats: vi.fn(),
  getSessionStats: vi.fn(),
  getSessionPrompt: vi.fn(),
  getSessionMcpEffective: vi.fn(),
  getSessionSkills: vi.fn(),
  getSessionMemory: vi.fn(),
  getProviderStats: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { StatsTab } from './StatsTab'
import { useChatStore } from '@/stores/chatStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useMemoryStore } from '@/stores/memoryStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const promptInfo = {
  manifest: { totalChars: 100, estTokens: 25, staticPrefixChars: 40, entries: [] },
  history: {
    messages: { count: 1, chars: 10, estTokens: 3 },
    stateMessages: [],
    excluded: { disabled: 0, hidden: 0, info: 0 },
    attachments: { count: 0, chars: 0 },
    secretPlaceholders: 0,
  },
  promptState: null,
  lastPromptMeta: null,
}

/** Ответ `GET /sessions/:id/memory` (ADR-107/ADR-160). */
function memoryPayload(overrides: Record<string, unknown> = {}) {
  return {
    provider: { name: 'synth-memory', active: true, readiness: 'ready' },
    scope: { projectId: 'p1' },
    lastContext: {
      facts: { chars: 1200, estTokens: 300, status: 'loaded', factIds: ['fact-1'] },
      recall: {
        chars: 400,
        estTokens: 100,
        status: 'truncated',
        itemCount: 3,
      },
    },
    facts: { active: 12 },
    indexes: { total: 5, project: 3, instance: 2, ready: 4, building: 1, failed: 0, items: [] },
    readiness: 'ready',
    projectMemory: { provider: 'synth-memory' },
    ...overrides,
  }
}

/** Ответ `GET /memory/providers/:name/stats`. */
function providerStats(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'synth-memory',
    namespace: 'plugin:synth-memory',
    projectId: 'p1',
    facts: {
      total: 3,
      byStatus: { candidate: 0, active: 3, superseded: 0, retracted: 0 },
      byAudience: { agent: 1, shared: 2 },
      byScope: { project: 2, projects: 0, instance: 1 },
    },
    indexes: {
      total: 1,
      byState: { building: 0, ready: 1, stale: 0, failed: 0 },
      byScope: { project: 1, instance: 0 },
    },
    ...overrides,
  }
}

async function renderStats(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <StatsTab />
      </I18nProvider>,
    )
  })
  // Дождаться резолва промисов из эффектов (включая цепочку «срез → статистика»).
  await act(async () => {})
  await act(async () => {})
  return container
}

function headings(container: HTMLElement): string[] {
  return [...container.querySelectorAll('h4, section > div:first-child span.truncate')].map(
    (el) => el.textContent ?? '',
  )
}

function headingIndex(container: HTMLElement, title: string): number {
  return headings(container).indexOf(title)
}

beforeEach(() => {
  mocks.getModels.mockResolvedValue([])
  mocks.getProjectStats.mockResolvedValue(null)
  mocks.getSessionStats.mockResolvedValue(null)
  mocks.getSessionPrompt.mockResolvedValue(promptInfo)
  mocks.getSessionMcpEffective.mockResolvedValue({
    servers: [],
    enabled: [],
    disabled: [],
    mcpServers: [],
    mcpDisabledServers: [],
  })
  mocks.getSessionSkills.mockResolvedValue({ session_id: 's1', skills: [] })
  mocks.getSessionMemory.mockResolvedValue(null)
  mocks.getProviderStats.mockResolvedValue(providerStats())

  useMemoryStore.setState({ revision: 0 })
  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [
      {
        id: 's1',
        title: 'S',
        project_id: 'p1',
        settings: { model: 'm' },
        input_tokens: 0,
        output_tokens: 0,
      },
    ],
  } as never)
  useChatStore.setState({
    messagesBySession: { s1: [] },
    streamFinishTickBySession: {},
    turnBySession: {},
    liveSubagentUsageBySession: {},
  })
  useAgentsStore.setState({ agents: [] })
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

describe('StatsTab — секции памяти (ADR-160)', () => {
  it('грузит срез памяти активной сессии', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    await renderStats()
    expect(mocks.getSessionMemory).toHaveBeenCalledWith('s1')
  })

  it('«Последний ответ»: пункты «Факты памяти»/«Recall памяти» в сетке метрик (числа, статус, тултип)', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    const container = await renderStats()

    // Секции «В контексте последнего хода» больше нет.
    expect(headingIndex(container, 'In the last turn context')).toBe(-1)
    expect(container.querySelector('[data-testid="memory-block-facts"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-block-recall"]')).toBeNull()

    const factsCell = container.querySelector('[data-testid="stats-memory-facts"]')
    expect(factsCell).not.toBeNull()
    expect(factsCell!.textContent).toContain('Memory facts')
    expect(factsCell!.textContent).toContain('1 · ≈300 tok')
    // status=loaded — подписи статуса в значении нет.
    expect(factsCell!.textContent).not.toContain('(loaded)')
    expect(factsCell!.getAttribute('title')).toContain('Chars: 1,200')
    expect(factsCell!.getAttribute('title')).toContain('≈300 tok')
    expect(factsCell!.getAttribute('title')).toContain('Block passed in full')

    const recallCell = container.querySelector('[data-testid="stats-memory-recall"]')!
    expect(recallCell.textContent).toContain('Memory recall')
    expect(recallCell.textContent).toContain('3 · ≈100 tok. (truncated)')
    expect(recallCell.getAttribute('title')).toContain('Block was truncated by the context budget')
  })

  it('факты без factIds берут itemCount; без числа — только токены', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        lastContext: {
          facts: { chars: 500, estTokens: 120, status: 'loaded', itemCount: 2 },
        },
      }),
    )
    let container = await renderStats()
    expect(
      container.querySelector('[data-testid="stats-memory-facts"]')?.textContent,
    ).toContain('2 · ≈120 tok')
    // Блока recall в промпте не было — пункт показывает «—» (как прочие метрики).
    expect(
      container.querySelector('[data-testid="stats-memory-recall"]')?.textContent,
    ).toContain('—')

    await act(async () => {
      while (roots.length > 0) {
        const { root, container: c } = roots.pop()!
        await act(async () => {
          root.unmount()
        })
        c.remove()
      }
    })
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        lastContext: {
          facts: { chars: 500, estTokens: 120, status: 'loaded' },
          recall: { chars: 50, estTokens: 10, status: 'loaded' },
        },
      }),
    )
    container = await renderStats()
    expect(
      container.querySelector('[data-testid="stats-memory-facts"]')?.textContent,
    ).toContain('≈120 tok')
    expect(
      container.querySelector('[data-testid="stats-memory-recall"]')?.textContent,
    ).toContain('≈10 tok')
  })

  it('нет блока «Память в промпте» при lastContext=null или без блоков', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload({ lastContext: null }))
    let container = await renderStats()
    expect(container.querySelector('[data-testid="stats-memory-facts"]')).toBeNull()

    await act(async () => {
      while (roots.length > 0) {
        const { root, container: c } = roots.pop()!
        await act(async () => {
          root.unmount()
        })
        c.remove()
      }
    })
    mocks.getSessionMemory.mockResolvedValue(memoryPayload({ lastContext: {} }))
    container = await renderStats()
    expect(container.querySelector('[data-testid="stats-memory-facts"]')).toBeNull()
  })

  it('«Статистика памяти» после «Состава промпта», свёрнута по умолчанию, тоггл раскрывает детали', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    const container = await renderStats()

    const promptIdx = headingIndex(container, 'Prompt composition')
    const statsIdx = headingIndex(container, 'Memory statistics')
    const builtinIdx = headingIndex(container, 'Built-in tools')
    expect(promptIdx).toBeGreaterThanOrEqual(0)
    expect(statsIdx).toBeGreaterThan(promptIdx)
    expect(builtinIdx).toBeGreaterThan(statsIdx)

    // Сводка видна всегда, детали — скрыты.
    expect(container.querySelector('[data-testid="memory-stats"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-by-status"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-details"]')).toBeNull()
    const toggle = container.querySelector(
      '[data-testid="memory-stats-toggle"]',
    ) as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    // Статистика провайдера запрошена по скоупу проекта сессии.
    expect(mocks.getProviderStats).toHaveBeenCalledWith('synth-memory', 'p1')

    await act(async () => {
      toggle.click()
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-testid="memory-stats-details"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-by-status"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-by-audience"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-by-scope"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-indexes"]')).not.toBeNull()
    expect(container.textContent).toContain('By status')
  })

  it('видимая сводка: активные факты и индексы по областям (project/instance)', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    mocks.getProviderStats.mockResolvedValue(
      providerStats({
        facts: {
          total: 7,
          byStatus: { candidate: 1, active: 4, superseded: 1, retracted: 1 },
          byAudience: { agent: 2, shared: 5 },
          byScope: { project: 3, projects: 1, instance: 3 },
        },
        indexes: {
          total: 5,
          byState: { building: 1, ready: 3, stale: 0, failed: 1 },
          byScope: { project: 3, instance: 2 },
        },
      }),
    )
    const container = await renderStats()

    const grid = container.querySelector('[data-testid="memory-stats"] .grid')!
    expect(grid).not.toBeNull()
    const rows = [...grid.children]
    const valueOf = (label: string): string | undefined =>
      rows.find((row) => row.children[0]?.textContent === label)?.children[1]?.textContent ??
      undefined
    expect(valueOf('Facts total')).toBe('7')
    expect(valueOf('Indexes total')).toBe('5')
    expect(valueOf('Active facts')).toBe('4')
    expect(valueOf('Project indexes')).toBe('3')
    expect(valueOf('Instance indexes')).toBe('2')
  })

  it('старый сервер без indexes.byScope: сводка не падает и показывает 0', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    mocks.getProviderStats.mockResolvedValue(
      providerStats({
        indexes: { total: 1, byState: { building: 0, ready: 1, stale: 0, failed: 0 } },
      }),
    )
    const container = await renderStats()

    const grid = container.querySelector('[data-testid="memory-stats"] .grid')!
    const rows = [...grid.children]
    const valueOf = (label: string): string | undefined =>
      rows.find((row) => row.children[0]?.textContent === label)?.children[1]?.textContent ??
      undefined
    expect(valueOf('Project indexes')).toBe('0')
    expect(valueOf('Instance indexes')).toBe('0')
  })

  it('провайдера нет (provider.name=null) → статистики памяти нет, статистика не запрашивается', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: null, active: false, readiness: 'unavailable' },
        projectMemory: { provider: null },
        readiness: 'unavailable',
        lastContext: null,
      }),
    )
    const container = await renderStats()

    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(container.querySelector('[data-testid="stats-memory-facts"]')).toBeNull()
    expect(headingIndex(container, 'Memory statistics')).toBe(-1)
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })

  it('провайдер неактивен (provider.active=false) → блока статистики памяти нет и статистика не запрашивается', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: 'synth-memory', active: false },
        lastContext: null,
      }),
    )
    const container = await renderStats()

    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(headingIndex(container, 'Memory statistics')).toBe(-1)
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })

  it('провайдер помечен missing → блока статистики памяти нет и статистика не запрашивается', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: 'synth-memory', active: true, missing: true },
        lastContext: null,
      }),
    )
    const container = await renderStats()

    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(headingIndex(container, 'Memory statistics')).toBe(-1)
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })

  it('активный провайдер (active=true, без missing) → блок статистики есть', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({
        provider: { name: 'synth-memory', active: true, readiness: 'ready' },
      }),
    )
    const container = await renderStats()

    expect(container.querySelector('[data-testid="memory-stats"]')).not.toBeNull()
    expect(mocks.getProviderStats).toHaveBeenCalledWith('synth-memory', 'p1')
  })

  it('ошибка загрузки среза (503) → блоков памяти нет, статистика не запрашивается', async () => {
    mocks.getSessionMemory.mockRejectedValue(new Error('503'))
    const container = await renderStats()

    expect(container.querySelector('[data-testid="stats-memory-facts"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })

  it('remote-проект → «Память в промпте» есть, статистики памяти нет', async () => {
    mocks.getSessionMemory.mockResolvedValue(
      memoryPayload({ scope: { projectId: 'remote:p1' } }),
    )
    const container = await renderStats()

    expect(container.querySelector('[data-testid="stats-memory-facts"]')).not.toBeNull()
    expect(headingIndex(container, 'Memory statistics')).toBe(-1)
    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(mocks.getProviderStats).not.toHaveBeenCalled()
  })

  it('событие memory.updated → срез и статистика перечитываются', async () => {
    mocks.getSessionMemory.mockResolvedValue(memoryPayload())
    await renderStats()

    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(1)
    expect(mocks.getProviderStats).toHaveBeenCalledTimes(1)
    expect(mocks.getSessionMemory).toHaveBeenLastCalledWith('s1')
    expect(mocks.getProviderStats).toHaveBeenLastCalledWith('synth-memory', 'p1')

    await act(async () => {
      useMemoryStore.getState().applyEvent()
    })
    await act(async () => {})
    await act(async () => {})

    expect(mocks.getSessionMemory).toHaveBeenCalledTimes(2)
    expect(mocks.getProviderStats).toHaveBeenCalledTimes(2)
  })
})
