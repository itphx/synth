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
import { useMcpStore } from '@/stores/mcpStore'
import { useSkillsStore } from '@/stores/skillsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const promptInfo = {
  manifest: { totalChars: 100, estTokens: 25, staticPrefixChars: 40, entries: [] },
  history: {
    messages: { count: 7, chars: 1234, estTokens: 309 },
    stateMessages: [
      { type: 'mode_change', count: 2, chars: 300, estTokens: 75 },
      { type: 'plan_updated', count: 1, chars: 120, estTokens: 30 },
    ],
    excluded: { disabled: 1, hidden: 2, info: 3 },
    attachments: { count: 4, chars: 500 },
    secretPlaceholders: 5,
  },
  promptState: null,
  lastPromptMeta: null,
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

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
  // Дождаться резолва промисов из эффектов.
  await act(async () => {})
  return container
}

function findSection(container: HTMLElement, title: string): HTMLElement | null {
  return [...container.querySelectorAll('section')].find((s) =>
    s.firstElementChild?.querySelector('span.truncate')?.textContent === title) ?? null
}

/** Значение `StatCell` по его подписи (для точных проверок полей блока). */
function statValue(container: HTMLElement, label: string): string | null {
  for (const el of container.querySelectorAll('div')) {
    const spans = el.querySelectorAll(':scope > span')
    if (spans.length >= 2 && spans[0]!.textContent === label) return spans[1]!.textContent
  }
  return null
}

/** ADR-071 §2.6: таблицы инструментов/MCP свёрнуты — раскрываем через toggle. */
async function expandSection(container: HTMLElement, title: string): Promise<HTMLElement> {
  const section = findSection(container, title)
  expect(section).not.toBeNull()
  const toggle = section!.querySelector('button[aria-expanded]') as HTMLButtonElement
  expect(toggle).not.toBeNull()
  await act(async () => {
    toggle.click()
  })
  return section!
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
  // Секции памяти (ADR-107/ADR-160): без среза провайдера блоки не рисуются.
  mocks.getSessionMemory.mockResolvedValue(null)
  mocks.getProviderStats.mockResolvedValue(null)

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [
      {
        id: 's1',
        title: 'S',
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
  useAgentsStore.setState({ agents: [], revision: 0 })
  useMcpStore.setState({ revision: 0 })
  useSkillsStore.setState({ revision: 0 })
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

describe('StatsTab — секция «История» (ADR-070 §2.5)', () => {
  it('по умолчанию свёрнута: показана сводка, таблицы state-сообщений нет', async () => {
    const container = await renderStats()
    const text = container.textContent ?? ''

    expect(text).toContain('History')
    expect(text).toContain('Messages')
    expect(text).toContain('7')
    expect(text).toContain((1234).toLocaleString('en'))
    expect(text).toContain('~309')

    // Таблица state-сообщений и детали скрыты.
    expect(text).not.toContain('mode_change')
    expect(text).not.toContain('Excluded')
    expect(text).not.toContain('Attachments')

    const section = findSection(container, 'History')
    expect(section).not.toBeNull()
    const toggle = section!.querySelector('button[aria-expanded]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
  })

  it('раскрывается и показывает state-сообщения, исключённые, вложения и секреты', async () => {
    const container = await renderStats()
    const section = findSection(container, 'History')!
    const toggle = section.querySelector('button[aria-expanded]') as HTMLButtonElement

    await act(async () => {
      toggle.click()
    })

    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const text = container.textContent ?? ''
    expect(text).toContain('mode_change')
    expect(text).toContain('plan_updated')
    expect(text).toContain('Type')
    expect(text).toContain('Count')

    expect(text).toContain('Excluded')
    expect(text).toContain('disabled 1')
    expect(text).toContain('hidden 2')
    expect(text).toContain('info 3')

    expect(text).toContain('Attachments')
    expect(text).toContain('4 / 500')
    expect(text).toContain('Secrets')
    expect(text).toContain('5')
  })
})

describe('StatsTab — таблицы инструментов и MCP (ADR-071 §2.6)', () => {
  const toolsDetail = [
    { name: 'read_file', capabilities: ['file_read'], available: true, source: 'built-in' as const },
    { name: 'write_file', capabilities: ['file_write'], available: false, reason: 'mode' as const, source: 'built-in' as const },
    { name: 'git_commit', capabilities: ['git_write'], available: false, reason: 'role' as const, source: 'built-in' as const },
  ]

  function setPromptWithTools(toolsPolicy: 'consistency' | 'available'): void {
    mocks.getSessionPrompt.mockResolvedValue({
      ...promptInfo,
      manifest: { ...promptInfo.manifest, toolsPolicy },
      toolsDetail,
    })
  }

  it('рендерит таблицу «Встроенные инструменты»: имя, capability, доступность, источник', async () => {
    setPromptWithTools('consistency')
    const container = await renderStats()
    const section = await expandSection(container, 'Built-in tools')
    const text = section.textContent ?? ''
    expect(text).toContain('read_file')
    expect(text).toContain('file_read')
    expect(text).toContain('write_file')
    expect(text).toContain('available')
    expect(text).toContain('unavailable (mode)')
    expect(text).toContain('unavailable (role)')
    expect(text).toContain('built-in')
    expect(text).toContain('Source')
  })

  it('ADR-160: плагинный тул (source: plugin) виден в таблице с меткой «plugin»', async () => {
    mocks.getSessionPrompt.mockResolvedValue({
      ...promptInfo,
      manifest: { ...promptInfo.manifest, toolsPolicy: 'consistency' },
      toolsDetail: [
        ...toolsDetail,
        {
          name: 'plugin_synth_memory_memory_search',
          capabilities: ['memory'],
          available: true,
          source: 'plugin' as const,
          chars: 120,
          estTokens: 30,
          ratio: 4,
        },
      ],
    })
    const container = await renderStats()
    const section = await expandSection(container, 'Built-in tools')
    const row = container.querySelector('[data-testid="stats-tool-plugin_synth_memory_memory_search"]')
    expect(row).not.toBeNull()
    expect(row?.getAttribute('data-source')).toBe('plugin')
    expect(section.textContent).toContain('plugin_synth_memory_memory_search')
    expect(
      row?.querySelector('[data-testid="stats-tool-source-plugin"]')?.textContent,
    ).toBe('plugin')
    expect(section.textContent).toContain('built-in')
  })

  it('reason=dependency → отдельная подпись «нет зависимости» (ADR-078)', async () => {
    mocks.getSessionPrompt.mockResolvedValue({
      ...promptInfo,
      manifest: { ...promptInfo.manifest, toolsPolicy: 'consistency' },
      toolsDetail: [
        ...toolsDetail,
        { name: 'grep_files', capabilities: ['search'], available: false, reason: 'dependency' as const, source: 'built-in' as const },
      ],
    })
    const container = await renderStats()
    await expandSection(container, 'Built-in tools')
    // Строка dependency-тула несёт отдельную подпись, а не generic fallback.
    const dependencyRow = container.querySelector('[data-testid="stats-tool-grep_files"]')!
    expect(dependencyRow.textContent).toContain('unavailable (missing dependency)')
    expect(dependencyRow.textContent).not.toContain('unavailable (mode)')
    expect(dependencyRow.textContent).not.toContain('unavailable (role)')
  })

  it('в режиме available недоступные инструменты помечены как скрытые', async () => {
    setPromptWithTools('available')
    const container = await renderStats()
    const section = await expandSection(container, 'Built-in tools')
    const text = section.textContent ?? ''
    expect(text).toContain('hidden')
    expect(text).not.toContain('unavailable (mode)')
  })

  it('пустое состояние «Встроенные инструменты»', async () => {
    const container = await renderStats()
    const section = findSection(container, 'Built-in tools')!
    expect(section.textContent).toContain('No data')
  })

  it('рендерит таблицу «MCP» со всеми серверами, включая отключённый с причиной', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: ['echo', 'ping'],
        },
        {
          name: 'proj', level: 'project', enabled: false, reason: 'project_disabled', connected: false,
          status: 'disabled', origin: 'user', trust: 'community',
          author: { userId: 'u1', username: 'alice' }, tools: [],
        },
      ],
      enabled: ['sys'],
      disabled: ['proj'],
      mcpServers: [],
      mcpDisabledServers: [],
    })

    const container = await renderStats()
    const section = await expandSection(container, 'MCP')
    const text = section.textContent ?? ''
    // Активный сервер: уровень, статус, тулы.
    expect(text).toContain('sys')
    expect(text).toContain('system')
    expect(text).toContain('connected')
    expect(text).toContain('available')
    // Отключённый сервер не исчезает: причина и автор.
    expect(text).toContain('proj')
    expect(text).toContain('project')
    expect(text).toContain('disabled')
    expect(text).toContain('project disabled')
    expect(text).toContain('alice')
    // Список имён тулов в title.
    const toolsCell = container.querySelector('[data-testid="stats-mcp-sys"] td[title="echo, ping"]')
    expect(toolsCell).not.toBeNull()
  })

  it('таблицы «Встроенные инструменты» и «MCP» свёрнуты по умолчанию и раскрываются', async () => {
    setPromptWithTools('consistency')
    mocks.getSessionMcpEffective.mockResolvedValue({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: ['echo'],
        },
      ],
      enabled: ['sys'],
      disabled: [],
      mcpServers: [],
      mcpDisabledServers: [],
    })

    const container = await renderStats()
    const toolsSection = findSection(container, 'Built-in tools')!
    const mcpSection = findSection(container, 'MCP')!
    expect(toolsSection.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
    expect(mcpSection.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
    expect(toolsSection.textContent).not.toContain('read_file')
    expect(mcpSection.textContent).not.toContain('sys')

    await expandSection(container, 'Built-in tools')
    await expandSection(container, 'MCP')
    expect(findSection(container, 'Built-in tools')!.textContent).toContain('read_file')
    expect(findSection(container, 'MCP')!.textContent).toContain('sys')
  })

  it('колонка токенов: ~ при некалиброванном ratio, без ~ при калиброванном', async () => {
    mocks.getSessionPrompt.mockResolvedValue({
      ...promptInfo,
      manifest: { ...promptInfo.manifest, toolsPolicy: 'consistency' },
      toolsDetail: [
        { name: 'read_file', capabilities: ['file_read'], available: true, source: 'built-in' as const, chars: 326, estTokens: 82, ratio: 4 },
        { name: 'grep_files', capabilities: ['search'], available: true, source: 'built-in' as const, chars: 100, estTokens: 10, ratio: 2.5 },
      ],
    })
    const container = await renderStats()
    await expandSection(container, 'Built-in tools')

    const readRow = container.querySelector('[data-testid="stats-tool-read_file"]')!
    expect(readRow.textContent).toContain('~82')
    const grepRow = container.querySelector('[data-testid="stats-tool-grep_files"]')!
    expect(grepRow.textContent).toContain('10')
    expect(grepRow.textContent).not.toContain('~10')
  })

  it('admin-disabled тулы не показываются в таблице состава промпта', async () => {
    mocks.getSessionPrompt.mockResolvedValue({
      ...promptInfo,
      manifest: { ...promptInfo.manifest, toolsPolicy: 'consistency' },
      toolsDetail: [
        { name: 'read_file', capabilities: ['file_read'], available: true, source: 'built-in' as const },
        {
          name: 'git_status', capabilities: ['git_read'], available: false,
          reason: 'admin_disabled' as const, adminDisabled: true, source: 'built-in' as const,
        },
      ],
    })
    const container = await renderStats()
    const section = await expandSection(container, 'Built-in tools')
    expect(section.textContent).toContain('read_file')
    expect(section.textContent).not.toContain('git_status')
  })

  it('MCP: агрегат токенов по серверу и строки тулов при раскрытии', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: ['echo'],
          chars: 100, estTokens: 25, ratio: 4,
          toolDetails: [{ name: 'echo', chars: 100, estTokens: 25, ratio: 4 }],
        },
      ],
      enabled: ['sys'],
      disabled: [],
      mcpServers: [],
      mcpDisabledServers: [],
    })

    const container = await renderStats()
    await expandSection(container, 'MCP')
    const serverRow = container.querySelector('[data-testid="stats-mcp-sys"]')!
    expect(serverRow.textContent).toContain('~25')
    const toolRow = container.querySelector('[data-testid="stats-mcp-tool-sys-echo"]')!
    expect(toolRow.textContent).toContain('echo')
    expect(toolRow.textContent).toContain('~25')
  })

  // PROP-125: колонка «Источник» — локальный инстанс или сервер гибрида.
  it('колонка «Источник» и значения local/server', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: ['echo'], source: 'local',
        },
        {
          name: 'remote', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: [], source: 'server',
        },
      ],
      enabled: ['sys', 'remote'],
      disabled: [],
      mcpServers: [],
      mcpDisabledServers: [],
    })

    const container = await renderStats()
    const section = await expandSection(container, 'MCP')

    // Заголовок колонки есть.
    const headers = [...section.querySelectorAll('th')].map((th) => th.textContent?.trim())
    expect(headers).toContain(enDict['rightPanel.stats.colSource'])
    // Колонка «Источник» — сразу после «Уровень».
    expect(headers.indexOf(enDict['rightPanel.stats.colSource']))
      .toBe(headers.indexOf(enDict['rightPanel.stats.colLevel']) + 1)

    const sysRow = container.querySelector('[data-testid="stats-mcp-sys"]')!
    expect(sysRow.textContent).toContain(enDict['rightPanel.stats.mcpSource.local'])
    const remoteRow = container.querySelector('[data-testid="stats-mcp-remote"]')!
    expect(remoteRow.textContent).toContain(enDict['rightPanel.stats.mcpSource.server'])
  })

  // Строка тула повторяет колонки таблицы: 1–6 объединены, дальше токены и автор.
  it('строка тула по колонкам совпадает с таблицей (colSpan)', async () => {
    mocks.getSessionMcpEffective.mockResolvedValue({
      servers: [
        {
          name: 'sys', level: 'system', enabled: true, connected: true, status: 'connected',
          origin: 'instance', trust: 'builtin', author: null, tools: ['echo'],
          chars: 100, estTokens: 25, ratio: 4,
          toolDetails: [{ name: 'echo', chars: 100, estTokens: 25, ratio: 4 }],
        },
      ],
      enabled: ['sys'],
      disabled: [],
      mcpServers: [],
      mcpDisabledServers: [],
    })

    const container = await renderStats()
    const section = await expandSection(container, 'MCP')

    const columnCount = section.querySelectorAll('thead th').length
    expect(columnCount).toBe(8)

    const toolRow = container.querySelector('[data-testid="stats-mcp-tool-sys-echo"]')!
    const cells = toolRow.querySelectorAll('td')
    const span = Number(cells[0].getAttribute('colSpan') ?? '1')
    // 6 объединённых + токены + автор = 8 колонок.
    expect(span + cells.length - 1).toBe(columnCount)
  })

  it('пустое состояние «MCP»', async () => {
    const container = await renderStats()
    const section = findSection(container, 'MCP')!
    expect(section.textContent).toContain('No data')
  })

  it('перезапрашивает MCP-скоуп при инкременте streamFinishTick', async () => {
    await renderStats()
    const calls = mocks.getSessionMcpEffective.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useChatStore.setState((s) => ({
        streamFinishTickBySession: {
          ...s.streamFinishTickBySession,
          s1: (s.streamFinishTickBySession['s1'] ?? 0) + 1,
        },
      }))
    })
    await act(async () => {})

    expect(mocks.getSessionMcpEffective.mock.calls.length).toBe(calls + 1)
  })

  it('перезапрашивает MCP-скоуп при инкременте mcpStore.revision', async () => {
    await renderStats()
    const calls = mocks.getSessionMcpEffective.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useMcpStore.setState((s) => ({ revision: s.revision + 1 }))
    })
    await act(async () => {})

    expect(mocks.getSessionMcpEffective.mock.calls.length).toBe(calls + 1)
  })

  it('перезапрашивает MCP-скоуп при смене prompt-релевантной настройки сессии', async () => {
    await renderStats()
    const calls = mocks.getSessionMcpEffective.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useSessionsStore.setState({
        sessions: [
          {
            id: 's1',
            title: 'S',
            settings: { model: 'm', mcpServers: ['srv'] },
            input_tokens: 0,
            output_tokens: 0,
          },
        ],
      } as never)
    })
    await act(async () => {})

    expect(mocks.getSessionMcpEffective.mock.calls.length).toBe(calls + 1)
  })

})

describe('StatsTab — инвалидация «Состава промпта»', () => {
  it('перезапрашивает промпт при инкременте mcpStore.revision', async () => {
    await renderStats()
    const calls = mocks.getSessionPrompt.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useMcpStore.setState((s) => ({ revision: s.revision + 1 }))
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(calls + 1)
  })

  it('перезапрашивает промпт при инкременте skillsStore.revision', async () => {
    await renderStats()
    const calls = mocks.getSessionPrompt.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useSkillsStore.setState((s) => ({ revision: s.revision + 1 }))
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(calls + 1)
  })

  it('перезапрашивает промпт при инкременте agentsStore.revision', async () => {
    await renderStats()
    const calls = mocks.getSessionPrompt.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useAgentsStore.setState((s) => ({ revision: s.revision + 1 }))
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(calls + 1)
  })

  it('перезапрашивает промпт при смене toolsPolicy в настройках сессии', async () => {
    await renderStats()
    const calls = mocks.getSessionPrompt.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useSessionsStore.setState({
        sessions: [
          {
            id: 's1',
            title: 'S',
            settings: { model: 'm', toolsPolicy: 'available' },
            input_tokens: 0,
            output_tokens: 0,
          },
        ],
      } as never)
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(calls + 1)
  })

  it('не перезапрашивает промпт при смене несвязанного поля сессии (name)', async () => {
    await renderStats()
    const calls = mocks.getSessionPrompt.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)

    await act(async () => {
      useSessionsStore.setState({
        sessions: [
          {
            id: 's1',
            title: 'S',
            name: 'Renamed',
            settings: { model: 'm' },
            input_tokens: 0,
            output_tokens: 0,
          },
        ],
      } as never)
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(calls)
  })
})

describe('StatsTab — блок «Сабагенты» в «Последнем ответе» (ADR-070 §2.6)', () => {
  const subagentBreakdown = {
    sessions: 1, input_tokens: 300, output_tokens: 30,
    cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0.00036,
  }

  function setLastAssistant(metadata?: Record<string, unknown>): void {
    useChatStore.setState({
      messagesBySession: {
        s1: [
          {
            id: 'm1',
            role: 'assistant',
            content: 'ok',
            disabled: false,
            hidden: false,
            usage: { input_tokens: 100, output_tokens: 10 },
            metadata: metadata ?? null,
          },
        ],
      },
    } as never)
  }

  it('показывает блок сабагентов из последнего сообщения (сессии/токены/стоимость) и подпись', async () => {
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [],
      users: [],
      subagents: subagentBreakdown,
    })
    setLastAssistant({ subagents: subagentBreakdown })

    const container = await renderStats()

    const section = findSection(container, 'Last answer')
    expect(section).not.toBeNull()
    expect(section!.textContent).toContain('Subagents')
    expect(section!.textContent).toContain('Sessions')
    expect(section!.textContent).toContain('300')
    expect(section!.textContent).toContain('Separate from the answer — not counted in the context window')
  })

  it('usage_estimated → префикс ~ у входных/выходных токенов последнего ответа', async () => {
    setLastAssistant({ usage_estimated: true })
    const container = await renderStats()
    const section = findSection(container, 'Last answer')
    expect(section).not.toBeNull()
    expect(section!.textContent).toContain('~100')
    expect(section!.textContent).toContain('~10')
  })

  it('без usage_estimated токены последнего ответа без ~', async () => {
    setLastAssistant({})
    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section.textContent).not.toContain('~100')
  })

  it('перезапрашивает статистику при инкременте streamFinishTick', async () => {
    const container = await renderStats()

    const promptCalls = mocks.getSessionPrompt.mock.calls.length
    const statsCalls = mocks.getSessionStats.mock.calls.length
    expect(promptCalls).toBeGreaterThanOrEqual(1)
    expect(statsCalls).toBeGreaterThanOrEqual(1)

    // Симуляция завершения хода: `turn.finished` увеличивает тик,
    // не меняя id assistant-сообщения.
    await act(async () => {
      useChatStore.setState((s) => ({
        streamFinishTickBySession: {
          ...s.streamFinishTickBySession,
          s1: (s.streamFinishTickBySession['s1'] ?? 0) + 1,
        },
      }))
    })
    await act(async () => {})

    expect(mocks.getSessionPrompt.mock.calls.length).toBe(promptCalls + 1)
    expect(mocks.getSessionStats.mock.calls.length).toBe(statsCalls + 1)
    expect(container.textContent).toContain('History')
  })

  it('перезапрашивает project stats при инкременте streamFinishTick', async () => {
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

    await renderStats()

    const projectCalls = mocks.getProjectStats.mock.calls.length
    expect(projectCalls).toBeGreaterThanOrEqual(1)
    expect(mocks.getProjectStats).toHaveBeenLastCalledWith('p1')

    await act(async () => {
      useChatStore.setState((s) => ({
        streamFinishTickBySession: {
          ...s.streamFinishTickBySession,
          s1: (s.streamFinishTickBySession['s1'] ?? 0) + 1,
        },
      }))
    })
    await act(async () => {})

    expect(mocks.getProjectStats.mock.calls.length).toBe(projectCalls + 1)
    expect(mocks.getProjectStats).toHaveBeenLastCalledWith('p1')
  })

  it('скрывает блок, если у последнего ответа нет сабагентов (даже при ненулевой сессионной сводке)', async () => {
    // Регрессия: раньше блок брался из sessionStats.subagents и висел после
    // ответов без сабагентов.
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [],
      users: [],
      subagents: subagentBreakdown,
    })
    setLastAssistant()

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section.textContent).not.toContain('Subagents')
    expect(section.textContent).not.toContain('Separate from the answer')
  })

  it('секция «Сессия» суммирует activeSession и sessionStats.subagents', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          title: 'S',
          settings: { model: 'm' },
          input_tokens: 1000,
          output_tokens: 100,
          cache_read_tokens: 500,
          cache_write_tokens: 50,
          reasoning_tokens: 20,
        },
      ],
    } as never)
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [],
      users: [],
      subagents: {
        sessions: 1, input_tokens: 300, output_tokens: 30,
        cache_read_tokens: 100, cache_write_tokens: 5, reasoning_tokens: 7, cost_usd: 0.001,
      },
    })
    setLastAssistant()

    const container = await renderStats()
    const section = findSection(container, 'Session')!
    const text = section.textContent ?? ''
    expect(text).toContain((1300).toLocaleString('en')) // input 1000 + 300
    expect(text).toContain('130') // output 100 + 30
    expect(text).toContain('600') // cache read 500 + 100
    expect(text).toContain('55') // cache write 50 + 5
    expect(text).toContain('27') // reasoning 20 + 7
    expect(text).toContain('46%') // 600 / 1300
    expect(text).toContain('including subagents')
  })
})

describe('StatsTab — live-обновление (ADR-118 §1/§5)', () => {
  /**
   * ADR-118 §5: live-источник — активный ход (`turnBySession`) и «живое»
   * сообщение хода (`status: 'streaming'`). usage/cost/model живут в самом
   * сообщении (события `stream.usage`/`step.finished`), отдельного стрима нет.
   */
  function makeLiveMessage(overrides: Record<string, unknown> = {}) {
    return {
      id: 'live1',
      role: 'assistant',
      content: 'partial',
      disabled: false,
      hidden: false,
      status: 'streaming' as const,
      turn_id: 't1',
      step_index: 0,
      model: 'live-model',
      provider: 'prov',
      usage: {
        input_tokens: 2000, output_tokens: 300, total_tokens: 2300,
        cache_read_tokens: 1000, cache_write_tokens: 20, reasoning_tokens: 10,
      },
      metadata: { cost_usd: 0.05 } as Record<string, unknown> | null,
      ...overrides,
    }
  }

  function setLiveTurn(
    sessionId = 's1',
    turnId = 't1',
    overrides: Record<string, unknown> = {},
  ): void {
    useChatStore.setState((s) => ({
      messagesBySession: { ...s.messagesBySession, [sessionId]: [makeLiveMessage(overrides)] },
      turnBySession: {
        ...s.turnBySession,
        [sessionId]: { turnId, status: 'streaming', agentRole: 'coder' },
      },
    }) as never)
  }

  function setLiveSubagents(sessionId = 's1'): void {
    useChatStore.setState({
      liveSubagentUsageBySession: {
        [sessionId]: {
          usage: {
            input_tokens: 500, output_tokens: 50, total_tokens: 550,
            cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
          },
          costUsd: 0.002,
          estimated: false,
          byCall: {},
        },
      },
    } as never)
  }

  it('«Последний ответ» при активном ходе показывает live-значения и ~ при usage_estimated', async () => {
    useChatStore.setState({
      messagesBySession: {
        s1: [
          {
            id: 'm1', role: 'assistant', content: 'old', disabled: false, hidden: false,
            usage: { input_tokens: 100, output_tokens: 10 }, metadata: null,
          },
        ],
      },
    } as never)
    setLiveTurn('s1', 't1', {
      metadata: { cost_usd: 0.05, usage_estimated: true },
      usage: { input_tokens: 2000, output_tokens: 300, total_tokens: 2300 },
    })

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    const text = section.textContent ?? ''
    expect(text).toContain(`~${(2000).toLocaleString('en')}`)
    expect(text).toContain('~300')
    expect(text).toContain('live-model')
    expect(text).toContain('live')
  })

  it('«Последний ответ» без оценки не добавляет ~ к live-токенам', async () => {
    setLiveTurn('s1', 't1', {
      usage: { input_tokens: 2000, output_tokens: 300, total_tokens: 2300 },
    })
    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section.textContent).toContain((2000).toLocaleString('en'))
    expect(section.textContent).not.toContain(`~${(2000).toLocaleString('en')}`)
  })

  it('ход активен: streaming-шаг без usage — все поля из прошлого ответа (не «—»)', async () => {
    // Регрессия: токены брались из предыдущего ответа, а скорость/длительность/
    // стоимость/модель — из стримящегося placeholder'а без metadata → «—».
    useChatStore.setState({
      messagesBySession: {
        s1: [
          {
            id: 'm1', role: 'assistant', content: 'old', disabled: false, hidden: false,
            model: 'm-old',
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            metadata: { step_duration_ms: 2000, cost_usd: 0.03, cost_currency: 'USD' },
          },
          {
            id: 'live2', role: 'assistant', content: '', disabled: false, hidden: false,
            status: 'streaming', metadata: null, model: 'm-new',
          },
        ],
      },
      turnBySession: {
        s1: { turnId: 't1', status: 'streaming', agentRole: 'coder' },
      },
    } as never)

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(statValue(section, enDict['rightPanel.stats.inputTokens'])).toBe('100')
    expect(statValue(section, enDict['rightPanel.stats.outputTokens'])).toBe('20')
    expect(statValue(section, enDict['rightPanel.stats.speed'])).toBe('10 tok/s')
    expect(statValue(section, enDict['rightPanel.stats.duration'])).toBe('2s')
    expect(statValue(section, enDict['rightPanel.stats.cost'])).toBe('~ 0.03 $')
  })

  it('ход активен с live usage: live-значения, длительность «—»', async () => {
    setLiveTurn('s1', 't1', {
      usage: { input_tokens: 2000, output_tokens: 300, total_tokens: 2300 },
      metadata: { cost_usd: 0.05 },
    })

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(statValue(section, enDict['rightPanel.stats.inputTokens'])).toBe('2,000')
    expect(statValue(section, enDict['rightPanel.stats.outputTokens'])).toBe('300')
    expect(statValue(section, enDict['rightPanel.stats.duration'])).toBe('\u2014')
    expect(statValue(section, enDict['rightPanel.stats.speed'])).toBe('\u2014')
    expect(statValue(section, enDict['rightPanel.stats.cost'])).toBe('~ 0.05 $')
  })

  it('смена сессии сбрасывает sessionStats до ответа API (чужие сабагенты не прибавляются)', async () => {
    mocks.getSessionStats.mockImplementation((id: string) => {
      if (id === 's1') {
        return Promise.resolve({
          session_id: 's1',
          agents: [],
          users: [],
          subagents: {
            sessions: 1, input_tokens: 777, output_tokens: 77,
            cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
          },
        })
      }
      // Новая сессия ещё не ответила — проверяем состояние до ответа.
      return new Promise(() => {})
    })
    useSessionsStore.setState({
      sessions: [
        { id: 's1', title: 'S1', settings: { model: 'm' }, input_tokens: 0, output_tokens: 0 },
        { id: 's2', title: 'S2', settings: { model: 'm' }, input_tokens: 0, output_tokens: 0 },
      ],
    } as never)
    useChatStore.setState({
      messagesBySession: { s1: [], s2: [] },
      streamFinishTickBySession: {},
      turnBySession: {},
      liveSubagentUsageBySession: {},
    })

    const container = await renderStats()
    expect(findSection(container, 'Session')!.textContent).toContain('777')
    expect(findSection(container, 'Session')!.textContent).toContain('including subagents')

    await act(async () => {
      useUIStore.setState({
        activeCenterTabId: 'tab-1',
        centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's2' } }],
      })
    })
    await act(async () => {})

    const s2Text = findSection(container, 'Session')!.textContent ?? ''
    expect(s2Text).not.toContain('777')
    expect(s2Text).not.toContain('including subagents')
  })

  it('секция «Сессия» = серверные значения + live активного хода', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', title: 'S', settings: { model: 'm' }, input_tokens: 1000, output_tokens: 100 },
      ],
    } as never)
    setLiveTurn('s1', 't1', {
      usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
    })

    const container = await renderStats()
    const section = findSection(container, 'Session')!
    const text = section.textContent ?? ''
    expect(text).toContain((1200).toLocaleString('en')) // 1000 + 200
    expect(text).toContain('120') // 100 + 20
  })

  it('строка «Сабагенты» в «Сессии» растёт из liveSubagentUsageBySession и входит в итог', async () => {
    setLiveTurn('s1', 't1', { usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } })
    setLiveSubagents('s1')

    const container = await renderStats()
    const section = findSection(container, 'Session')!
    const text = section.textContent ?? ''
    expect(text).toContain('Subagents')
    expect(text).toContain('500')
    expect(text).toContain('50')
    expect(text).toContain('~ 0.002 $')
    // Итог включает live-сабагентов (серверных токенов нет).
    expect(text).toContain('500')
  })

  it('дочерняя сессия показывает live из своего сообщения хода без спец-условий', async () => {
    useUIStore.setState({
      activeCenterTabId: 'tab-1',
      centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Child', data: { sessionId: 'child' } }],
    })
    useSessionsStore.setState({
      sessions: [
        { id: 'child', title: 'Child', settings: { model: 'm' }, input_tokens: 0, output_tokens: 0 },
      ],
    } as never)
    useChatStore.setState({ messagesBySession: { child: [] } })
    setLiveTurn('child', 'tc', {
      usage: { input_tokens: 400, output_tokens: 40, total_tokens: 440 },
    })

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section.textContent).toContain('400')
  })

  it('после завершения хода live сбрасывается — панель снова из серверных/сообщения', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', title: 'S', settings: { model: 'm' }, input_tokens: 1000, output_tokens: 100 },
      ],
    } as never)
    setLiveTurn('s1', 't1', {
      usage: { input_tokens: 9999, output_tokens: 999, total_tokens: 10998 },
    })
    setLiveSubagents('s1')

    const container = await renderStats()
    // 1000 (сервер) + 9999 (live-ход) + 500 (live-сабагенты)
    expect(findSection(container, 'Session')!.textContent).toContain((11499).toLocaleString('en'))

    // ADR-118 §5: финал шага/хода — терминальный статус сообщения и хода.
    await act(async () => {
      useChatStore.getState().setMessageStatus('s1', 'live1', 'completed')
      useChatStore.getState().finishTurn('s1', 't1', 'completed')
    })
    await act(async () => {})

    const sessionSection = findSection(container, 'Session')!
    expect(sessionSection.textContent).not.toContain((11499).toLocaleString('en'))
    expect(sessionSection.textContent).not.toContain('Subagents')
    expect(sessionSection.textContent).toContain((1000).toLocaleString('en'))
  })
})

describe('StatsTab — мультивалютная стоимость (C2b)', () => {
  function agentStats(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      agent_role: 'developer',
      messages: 3,
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd: 2.13,
      cache_hit_rate: 0,
      duration_ms: 0,
      output_tps: 0,
      subagent_sessions: 0,
      subagent_tokens: 0,
      ...overrides,
    }
  }

  it('агрегат сессии и ячейка агента по двум валютам — раздельно, без суммирования', async () => {
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [agentStats({ cost_usd: 2.13, cost_by_currency: { USD: 0.03, RUB: 2.1 } })],
      users: [
        {
          author: 'u1', messages: 1, input_tokens: 10, output_tokens: 1,
          cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
          cost_usd: 2.13, cost_by_currency: { USD: 0.03, RUB: 2.1 }, cache_hit_rate: 0,
        },
      ],
      subagents: {
        sessions: 0, input_tokens: 0, output_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
      },
    })

    const container = await renderStats()
    const sessionText = findSection(container, 'Session')!.textContent ?? ''
    expect(sessionText).toContain('~ 0.03 $ · ~ 2.10 ₽')
    // Агрегат по валютам, а не арифметическая сумма 2.13 → нет ~ 2.13 $.
    expect(sessionText).not.toContain('~ 2.13 $')

    const agentsText = findSection(container, 'Agent stats')?.textContent ?? ''
    expect(agentsText).toContain('~ 0.03 $ · ~ 2.10 ₽')

    const usersText = findSection(container, 'User stats')?.textContent ?? ''
    expect(usersText).toContain('~ 0.03 $ · ~ 2.10 ₽')
  })

  it('старые данные без cost_by_currency → USD, как раньше', async () => {
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [agentStats({ cost_usd: 0.03 })],
      users: [],
      subagents: {
        sessions: 0, input_tokens: 0, output_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
      },
    })

    const container = await renderStats()
    expect(findSection(container, 'Session')!.textContent).toContain('~ 0.03 $')
    expect(findSection(container, 'Agent stats')!.textContent).toContain('~ 0.03 $')
  })

  it('live-дельта в своей валюте добавляется к серверной карте раздельно', async () => {
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [agentStats({ cost_usd: 0.03, cost_by_currency: { USD: 0.03 } })],
      users: [],
      subagents: {
        sessions: 0, input_tokens: 0, output_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
      },
    })
    useChatStore.setState((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        s1: [
          {
            id: 'live1', role: 'assistant', content: 'x', disabled: false, hidden: false,
            status: 'streaming', turn_id: 't1', step_index: 0,
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
            metadata: { cost_usd: 2.1, cost_currency: 'RUB' },
          },
        ],
      },
      turnBySession: {
        ...s.turnBySession,
        s1: { turnId: 't1', status: 'streaming', agentRole: 'coder' },
      },
    }) as never)

    const container = await renderStats()
    expect(findSection(container, 'Session')!.textContent).toContain('~ 0.03 $ · ~ 2.10 ₽')
  })

  it('«Сессия»: пустая карта стоимости → «—», а не фальшивый ~ 0 $; RUB — из карты', async () => {
    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [agentStats({ cost_usd: 0 })],
      users: [],
      subagents: {
        sessions: 0, input_tokens: 0, output_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
      },
    })

    const container = await renderStats()
    const section = findSection(container, 'Session')!
    expect(statValue(section, enDict['rightPanel.stats.cost'])).toBe('\u2014')
    expect(section.textContent).not.toContain('~ 0 $')

    mocks.getSessionStats.mockResolvedValue({
      session_id: 's1',
      agents: [agentStats({ cost_usd: 35, cost_by_currency: { RUB: 35 } })],
      users: [],
      subagents: {
        sessions: 0, input_tokens: 0, output_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost_usd: 0,
      },
    })
    const container2 = await renderStats()
    expect(statValue(findSection(container2, 'Session')!, enDict['rightPanel.stats.cost']))
      .toBe('~ 35.00 \u20bd')
  })

  it('«Сессия»: попадание в кэш считается от общей базы, а не из cache_hit_rate', async () => {
    useSessionsStore.setState({
      sessions: [{
        id: 's1', title: 'S', settings: { model: 'm' },
        input_tokens: 1000, output_tokens: 10,
        cache_read_tokens: 200, cache_write_tokens: 0, reasoning_tokens: 0,
        cache_hit_rate: 0.99,
      }],
    } as never)

    const container = await renderStats()
    const section = findSection(container, 'Session')!
    expect(statValue(section, enDict['rightPanel.stats.cacheHitRate'])).toBe('20%')
  })
})

describe('StatsTab — «Контекстное окно» из общего хука (как в шапке)', () => {
  function assistant(inputTokens?: number) {
    return {
      index: 0,
      id: inputTokens === undefined ? 'no-usage' : 'm1',
      role: 'assistant',
      content: 'x',
      disabled: false,
      pinned: false,
      hidden: false,
      created_at: '2026-11-01T17:00:00.000Z',
      ...(inputTokens === undefined
        ? {}
        : { usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 } }),
    }
  }

  it('98% и те же числа, даже если последнее сообщение без usage', async () => {
    useProvidersStore.setState({
      models: [{ id: 'm', name: 'm', context_window: 200_000 }],
      selectedModelName: null,
    } as never)
    useChatStore.setState({
      messagesBySession: { s1: [assistant(195_593), assistant(undefined)] },
    } as never)

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section).not.toBeNull()
    const context = section.querySelector('[data-testid="stats-context"]') as HTMLElement
    expect(context).not.toBeNull()
    expect(context.textContent).toContain('195,603')
    expect(context.textContent).toContain('200,000')
    expect(context.textContent).toContain('(98%)')
    expect(context.dataset.level).toBe('critical')
    // Предупреждение согласовано с новой шкалой (порог 90%).
    expect(section.textContent).toContain('Context limit is near')
  })

  it('окно модели не задано — оценка 200 000 и пометка ≈', async () => {
    useProvidersStore.setState({
      models: [{ id: 'm', name: 'm' }],
      selectedModelName: null,
    } as never)
    useChatStore.setState({ messagesBySession: { s1: [assistant(50_000)] } } as never)

    const container = await renderStats()
    const context = findSection(container, 'Last answer')!.querySelector('[data-testid="stats-context"]') as HTMLElement
    expect(context.textContent).toContain('≈200,000')
    expect(context.textContent).toContain('(25%)')
    expect(context.dataset.level).toBe('ok')
  })

  it('ниже 90% предупреждения нет', async () => {
    useProvidersStore.setState({
      models: [{ id: 'm', name: 'm', context_window: 200_000 }],
      selectedModelName: null,
    } as never)
    useChatStore.setState({ messagesBySession: { s1: [assistant(100_000)] } } as never)

    const container = await renderStats()
    const section = findSection(container, 'Last answer')!
    expect(section.textContent).not.toContain('Context limit is near')
    expect((section.querySelector('[data-testid="stats-context"]') as HTMLElement).textContent).toContain('(50%)')
  })
})
