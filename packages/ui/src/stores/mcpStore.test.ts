import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  useMcpStore,
  mcpRevisionForProjectScope,
  mcpRevisionForSessionScope,
} from './mcpStore'
import { synthApi } from '@/lib/api/synthApi'
import type { McpRegistryEntry } from '@itphx/synth-shared'

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getMcpRegistry: vi.fn(),
    addMcpRegistryEntry: vi.fn(),
    updateMcpRegistryEntry: vi.fn(),
    deleteMcpRegistryEntry: vi.fn(),
  },
}))

function makeEntry(name: string): McpRegistryEntry {
  return {
    schemaVersion: 2,
    id: `mcp_${name}`,
    name,
    config: { type: 'http', url: 'https://93.184.216.34/mcp' },
    origin: 'instance',
    scopeId: null,
    author: null,
    trust: 'builtin',
    enabled: true,
    enabledByDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as McpRegistryEntry
}

beforeEach(() => {
  vi.clearAllMocks()
  useMcpStore.setState({
    registry: null,
    loading: false,
    error: null,
    revision: 0,
    projectRevisions: {},
    sessionRevisions: {},
    instanceRevision: 0,
    toolSettings: null,
    toolSettingsLoading: false,
    toolSettingsError: null,
    networkPolicy: null,
    networkPolicyDefaults: null,
    networkPolicyLoading: false,
    networkPolicyError: null,
    toolsDisabled: null,
    toolsDisabledDefaults: null,
    toolsDisabledLoading: false,
    toolsDisabledError: null,
  })
})

/**
 * Событие шины `mcp.updated` в сторе.
 *
 * Баг: «панель MCP показывает старый состав серверов, пока не перезагрузишь
 * страницу» — правка реестра тулом из чата или из другой вкладки не доходила
 * до стора.
 */
describe('mcpStore.applyEvent (событие шины `mcp.updated`)', () => {
  it('поднимает revision и перечитывает реестр', async () => {
    vi.mocked(synthApi.getMcpRegistry).mockResolvedValue({ entries: [makeEntry('srv'), makeEntry('srv2')] })

    useMcpStore.getState().applyEvent()

    expect(useMcpStore.getState().revision).toBe(1)
    await vi.waitFor(() => {
      expect(useMcpStore.getState().registry?.map((entry) => entry.name)).toEqual(['srv', 'srv2'])
    })
    expect(synthApi.getMcpRegistry).toHaveBeenCalledTimes(1)
  })

  it('каждое событие увеличивает revision (панели реагируют на любое изменение)', () => {
    vi.mocked(synthApi.getMcpRegistry).mockResolvedValue({ entries: [] })

    useMcpStore.getState().applyEvent()
    useMcpStore.getState().applyEvent()

    expect(useMcpStore.getState().revision).toBe(2)
  })

  it('удалённый на сервере сервер исчезает из реестра (состояние не «висит»)', async () => {
    useMcpStore.setState({ registry: [makeEntry('srv'), makeEntry('srv2')] })
    // Пока панель была открыта, сервер удалили в другой вкладке.
    vi.mocked(synthApi.getMcpRegistry).mockResolvedValue({ entries: [makeEntry('srv')] })

    useMcpStore.getState().applyEvent()

    await vi.waitFor(() => {
      expect(useMcpStore.getState().registry?.map((entry) => entry.name)).toEqual(['srv'])
    })
    expect(useMcpStore.getState().revision).toBe(1)
  })

  it('ошибка перечитывания не сбрасывает revision и заполняет error', async () => {
    useMcpStore.setState({ registry: [makeEntry('srv')] })
    vi.mocked(synthApi.getMcpRegistry).mockRejectedValue(new Error('network'))

    useMcpStore.getState().applyEvent()

    await vi.waitFor(() => {
      expect(useMcpStore.getState().loading).toBe(false)
    })
    expect(useMcpStore.getState().revision).toBe(1)
    expect(useMcpStore.getState().error).toBe('network')
  })
})

/**
 * Транспортный статус MCP-сервера (`mcp.updated` с `action: 'status'`):
 * подключился/упал/заблокирован circuit breaker'ом/ещё не подключался.
 *
 * Реестр при этом не меняется — перечитывать `GET /mcp/registry` не нужно;
 * панели перечитывают эффективный скоуп по `instanceRevision`.
 */
describe('mcpStore.applyEvent — транспортный статус (`action: "status"`)', () => {
  it('не перечитывает реестр, но поднимает instanceRevision и revision', () => {
    useMcpStore.getState().applyEvent({ action: 'status', name: 'srv', status: 'connected' })

    expect(synthApi.getMcpRegistry).not.toHaveBeenCalled()
    expect(useMcpStore.getState().instanceRevision).toBe(1)
    expect(useMcpStore.getState().revision).toBe(1)
  })

  it('инстансное событие (без projectId/sessionId) поднимает instanceRevision', () => {
    vi.mocked(synthApi.getMcpRegistry).mockResolvedValue({ entries: [] })
    useMcpStore.getState().applyEvent({ action: 'add', name: 'srv' })

    expect(useMcpStore.getState().instanceRevision).toBe(1)
  })

  it('событие чужой сессии/проекта не поднимает instanceRevision', () => {
    vi.mocked(synthApi.getMcpRegistry).mockResolvedValue({ entries: [] })
    useMcpStore.getState().applyEvent({ action: 'enable', scope: 'session', sessionId: 's1' })
    useMcpStore.getState().applyEvent({ action: 'enable', scope: 'project', projectId: 'p1' })

    expect(useMcpStore.getState().instanceRevision).toBe(0)
    expect(useMcpStore.getState().sessionRevisions.s1).toBe(1)
    expect(useMcpStore.getState().projectRevisions.p1).toBe(1)
  })

  it('скоупные селекторы включают инстансные события (статус/реестр)', () => {
    useMcpStore.getState().applyEvent({ action: 'status', name: 'srv', status: 'error' })
    useMcpStore.getState().applyEvent({ action: 'enable', scope: 'session', sessionId: 's1' })
    useMcpStore.getState().applyEvent({ action: 'enable', scope: 'project', projectId: 'p1' })

    const state = useMcpStore.getState()
    // Сессия s1 в проекте p1 видит все три события.
    expect(mcpRevisionForSessionScope(state, 's1', 'p1')).toBe(3)
    // Сессия s2 (без проекта) — только инстансное.
    expect(mcpRevisionForSessionScope(state, 's2', null)).toBe(1)
    // Проект p1 — инстансное + своё проектное.
    expect(mcpRevisionForProjectScope(state, 'p1')).toBe(2)
    // Чужой проект p2 — только инстансное.
    expect(mcpRevisionForProjectScope(state, 'p2')).toBe(1)
  })
})

/**
 * PROP-146: скоуп записи реестра.
 *
 * Стор больше не фильтрует записи по автору (видимость считает сервер), а
 * `origin`/`projectId` — часть payload создания: instance-запись админ создаёт
 * без `projectId`, проектная — с `projectId`.
 */
describe('mcpStore — скоуп записи реестра (PROP-146)', () => {
  it('addRegistryEntry пробрасывает origin и projectId как есть', async () => {
    const created = makeEntry('mine')
    vi.mocked(synthApi.addMcpRegistryEntry).mockResolvedValue(created)

    await useMcpStore.getState().addRegistryEntry({
      name: 'mine',
      config: { type: 'http', url: 'https://93.184.216.34/mcp' },
      origin: 'project',
      projectId: 'p1',
    })

    expect(synthApi.addMcpRegistryEntry).toHaveBeenCalledWith({
      name: 'mine',
      config: { type: 'http', url: 'https://93.184.216.34/mcp' },
      origin: 'project',
      projectId: 'p1',
    })
    expect(useMcpStore.getState().registry?.map((entry) => entry.name)).toEqual(['mine'])
  })

  it('MCP_PROJECT_STDIO_FORBIDDEN показывается понятным текстом, а не машинным кодом', async () => {
    // Такой ответ возможен только при обходе формы: в проектной панели stdio не
    // предлагается, а сервер отвечает кодом (PROP-146).
    vi.mocked(synthApi.addMcpRegistryEntry).mockRejectedValue(
      Object.assign(new Error('stdio in project forbidden'), {
        status: 403,
        code: 'MCP_PROJECT_STDIO_FORBIDDEN',
      }),
    )

    await expect(
      useMcpStore.getState().addRegistryEntry({
        name: 'bad',
        config: { type: 'http', url: 'https://93.184.216.34/mcp' },
        origin: 'project',
        projectId: 'p1',
      }),
    ).rejects.toThrow()

    const error = useMcpStore.getState().error
    expect(error).toBeTruthy()
    expect(error).not.toContain('MCP_PROJECT_STDIO_FORBIDDEN')
    expect(error).toContain('stdio')
  })
})
