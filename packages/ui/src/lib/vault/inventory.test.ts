import { describe, it, expect } from 'vitest'
import {
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_SECRET_KINDS,
  type VaultSecretMeta,
} from '@itphx/synth-shared/types'
import {
  EMPTY_INVENTORY_FILTERS,
  METRICS_TOKEN_SECRET_NAME,
  PLUGIN_TOKEN_SECRET_NAME,
  SECRET_CONSUMER_KINDS,
  buildConsumerGroups,
  isAutoCapturedSecret,
  matchesInventoryFilters,
  providerApiKeySecretName,
  sshKeySecretName,
  summarizeInventory,
  webhookSecretName,
  type InventoryConsumerSources,
  type InventoryFilters,
} from './inventory'

/** Метаданные записи vault (значения у них нет по определению модели). */
function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'gitverse',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: 'u1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    mask: 'mask:0123456789abcdef',
    hasRefresh: false,
    revealable: true,
    ...overrides,
  }
}

function filters(overrides: Partial<InventoryFilters> = {}): InventoryFilters {
  return { ...EMPTY_INVENTORY_FILTERS, ...overrides }
}

/** Источники потребителей с пустыми множествами (переопределяются в тестах). */
function sources(overrides: Partial<InventoryConsumerSources> = {}): InventoryConsumerSources {
  return {
    vaultNames: new Set<string>(),
    vaultSecretIds: new Set<string>(),
    ...overrides,
  }
}

/**
 * PROP-145 (фаза 5e): чистые правила блока «Инвентарь».
 *
 * Проверяются три вещи, на которых держится блок: клиентские фильтры
 * (вид/скоуп/«только авто»), сводка (всего/скоупы/авто/виды) и строки «где
 * используется» (покрытие vault выводится только из имён и id — значений
 * секретов в модели инвентаря нет).
 */
describe('inventory — фильтры (PROP-145 фаза 5e)', () => {
  it('пустые фильтры пропускают любую запись', () => {
    expect(matchesInventoryFilters(meta(), EMPTY_INVENTORY_FILTERS)).toBe(true)
    expect(
      matchesInventoryFilters(meta({ scope: 'project', projectId: 'p1' }), EMPTY_INVENTORY_FILTERS),
    ).toBe(true)
  })

  it('фильтр по виду отсеивает записи других видов', () => {
    expect(matchesInventoryFilters(meta({ kind: 'token' }), filters({ kind: 'token' }))).toBe(true)
    expect(matchesInventoryFilters(meta({ kind: 'token' }), filters({ kind: 'pem' }))).toBe(false)
  })

  it('фильтр по скоупу различает инстанс и проект', () => {
    const project = meta({ scope: 'project', projectId: 'p1' })
    expect(matchesInventoryFilters(project, filters({ scope: 'project' }))).toBe(true)
    expect(matchesInventoryFilters(project, filters({ scope: 'instance' }))).toBe(false)
    expect(matchesInventoryFilters(meta(), filters({ scope: 'instance' }))).toBe(true)
  })

  it('«только авто» оставляет записи авто-захвата обфускации', () => {
    const auto = meta({ createdBy: VAULT_AUTO_CAPTURE_CREATED_BY })
    expect(isAutoCapturedSecret(auto)).toBe(true)
    expect(isAutoCapturedSecret(meta({ createdBy: 'u1' }))).toBe(false)
    // Сессия без автора (`createdBy: null`) — тоже не авто-захват.
    expect(isAutoCapturedSecret(meta({ createdBy: null }))).toBe(false)

    expect(matchesInventoryFilters(auto, filters({ autoOnly: true }))).toBe(true)
    expect(matchesInventoryFilters(meta({ createdBy: 'u1' }), filters({ autoOnly: true }))).toBe(
      false,
    )
  })

  it('фильтры комбинируются (вид + скоуп + авто)', () => {
    const match = meta({
      scope: 'project',
      projectId: 'p1',
      kind: 'pem',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    })
    expect(matchesInventoryFilters(match, filters({ kind: 'pem', scope: 'project', autoOnly: true })))
      .toBe(true)
    // Достаточно одного несовпадения.
    expect(matchesInventoryFilters(match, filters({ kind: 'token', scope: 'project' }))).toBe(false)
    expect(matchesInventoryFilters(match, filters({ kind: 'pem', scope: 'instance' }))).toBe(false)
    expect(matchesInventoryFilters(match, filters({ scope: 'project', autoOnly: true }))).toBe(true)
  })
})

describe('inventory — сводка', () => {
  it('пустой инвентарь даёт нули и пустую разбивку', () => {
    expect(summarizeInventory([])).toEqual({
      total: 0,
      instance: 0,
      project: 0,
      auto: 0,
      byKind: [],
    })
  })

  it('считает всего, скоупы, авто-записи и виды', () => {
    const summary = summarizeInventory([
      meta({ id: 'sec_1', kind: 'token' }),
      meta({ id: 'sec_2', kind: 'token', createdBy: VAULT_AUTO_CAPTURE_CREATED_BY }),
      meta({ id: 'sec_3', kind: 'pem', scope: 'project', projectId: 'p1' }),
      meta({ id: 'sec_4', kind: 'hash', scope: 'project', projectId: 'p2' }),
    ])

    expect(summary.total).toBe(4)
    expect(summary.instance).toBe(2)
    expect(summary.project).toBe(2)
    expect(summary.auto).toBe(1)
    expect(summary.byKind).toEqual([
      { kind: 'token', count: 2 },
      { kind: 'pem', count: 1 },
      { kind: 'hash', count: 1 },
    ])
  })

  it('виды с нулём не показываются, порядок — канонический', () => {
    const summary = summarizeInventory([
      meta({ id: 'sec_1', kind: 'hash' }),
      meta({ id: 'sec_2', kind: 'oauth2' }),
    ])

    expect(summary.byKind.map((entry) => entry.kind)).toEqual(['oauth2', 'hash'])
    // Нулевые виды остаются только в фильтре, в сводке их нет.
    expect(summary.byKind.map((entry) => entry.kind)).not.toContain('pem')
    // Канонический порядок — из shared (источник истины для UI и ядра).
    expect(VAULT_SECRET_KINDS).toEqual(['token', 'oauth2', 'basic', 'keypair', 'pem', 'dsn', 'hash'])
  })
})

describe('inventory — имена записей у потребителей', () => {
  it('конвенции имён совпадают с ядром (сверка «материал уже в vault»)', () => {
    expect(providerApiKeySecretName('openrouter')).toBe('openrouter-api-key')
    expect(sshKeySecretName('k1')).toBe('ssh-k1')
    expect(webhookSecretName('wh1')).toBe('webhook-wh1')
    expect(METRICS_TOKEN_SECRET_NAME).toBe('metrics-token')
    expect(PLUGIN_TOKEN_SECRET_NAME).toBe('plugin-token')
  })
})

describe('inventory — строки «где используется»', () => {
  it('без источников групп нет', () => {
    expect(buildConsumerGroups(sources())).toEqual([])
  })

  it('MCP: только серверы со ссылкой на vault, покрытие — по id записей', () => {
    const groups = buildConsumerGroups(
      sources({
        vaultSecretIds: new Set(['sec_auth']),
        mcp: [
          {
            name: 'registry-main',
            config: { auth: { kind: 'secret', secretId: 'sec_auth' } },
          },
          {
            name: 'partial',
            config: {
              auth: { kind: 'secret', secretId: 'sec_auth' },
              envSecrets: { TOKEN: { secretId: 'sec_env_missing' } },
            },
          },
          // Ссылок на vault нет — сервер в инвентарь не попадает.
          { name: 'plain', config: { auth: { kind: 'header' } } },
        ],
      }),
    )

    expect(groups).toHaveLength(1)
    const group = groups[0]!
    expect(group.kind).toBe('mcp')
    expect(group.rows.map((row) => row.id)).toEqual(['mcp:registry-main', 'mcp:partial'])
    expect(group.rows[0]).toMatchObject({ name: 'registry-main', inVault: true, tags: ['auth'] })
    // Часть ссылок не найдена — материал покрыт не полностью.
    expect(group.rows[1]).toMatchObject({ name: 'partial', inVault: false, envRefs: 1 })
  })

  it('MCP: пустые/битые ссылки не считаются ссылками', () => {
    const groups = buildConsumerGroups(
      sources({
        mcp: [
          { name: 'empty', config: { auth: { kind: 'secret', secretId: '' }, envSecrets: {} } },
          { name: 'none', config: null },
        ],
      }),
    )
    expect(groups).toEqual([])
  })

  it('SSH-ключи: все ключи, покрытие по записи ssh-<id>', () => {
    const groups = buildConsumerGroups(
      sources({
        vaultNames: new Set([sshKeySecretName('k1')]),
        sshKeys: [
          { id: 'k1', name: 'deploy', usages: ['git', 'ssh'] },
          { id: 'k2', name: 'read-only' },
        ],
      }),
    )

    const group = groups.find((entry) => entry.kind === 'sshKey')!
    expect(group.rows).toHaveLength(2)
    expect(group.rows[0]).toMatchObject({ name: 'deploy', inVault: true, tags: ['git', 'ssh'] })
    expect(group.rows[1]).toMatchObject({ name: 'read-only', inVault: false })
    expect(group.rows[1]!.tags).toBeUndefined()
  })

  it('провайдеры: показываются только те, у кого ключ уже в vault', () => {
    const groups = buildConsumerGroups(
      sources({
        vaultNames: new Set([providerApiKeySecretName('openrouter')]),
        providers: [{ name: 'openrouter' }, { name: 'openai' }],
      }),
    )

    const group = groups.find((entry) => entry.kind === 'provider')!
    expect(group.rows).toEqual([
      { id: 'provider:openrouter', name: 'openrouter', inVault: true },
    ])
  })

  it('webhooks: все подписки, покрытие по записи webhook-<id>', () => {
    const groups = buildConsumerGroups(
      sources({
        vaultNames: new Set([webhookSecretName('wh1')]),
        webhooks: [
          { id: 'wh1', label: 'CI' },
          { id: 'wh2', label: 'Alerts' },
        ],
      }),
    )

    const group = groups.find((entry) => entry.kind === 'webhook')!
    expect(group.rows.map((row) => row.name)).toEqual(['CI', 'Alerts'])
    expect(group.rows[0]!.inVault).toBe(true)
    expect(group.rows[1]!.inVault).toBe(false)
  })

  it('метрики: источник токена и наличие записи метрик-токена', () => {
    const withStatus = buildConsumerGroups(sources({ metricsToken: 'env' }))
    expect(withStatus[0]!.rows[0]).toEqual({
      id: 'metrics',
      name: METRICS_TOKEN_SECRET_NAME,
      tokenSource: 'env',
      inVault: false,
    })

    // Статус не читали, но запись в vault есть — строка остаётся (без источника).
    const vaultOnly = buildConsumerGroups(
      sources({ vaultNames: new Set([METRICS_TOKEN_SECRET_NAME]) }),
    )
    expect(vaultOnly[0]!.rows[0]).toEqual({
      id: 'metrics',
      name: METRICS_TOKEN_SECRET_NAME,
      inVault: true,
    })

    // Ни статуса, ни записи — строки нет.
    expect(buildConsumerGroups(sources())).toEqual([])
  })

  it('плагин: строка только при наличии записи plugin-token', () => {
    expect(buildConsumerGroups(sources())).toEqual([])

    const groups = buildConsumerGroups(sources({ vaultNames: new Set([PLUGIN_TOKEN_SECRET_NAME]) }))
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('plugin')
    expect(groups[0]!.rows[0]).toEqual({
      id: 'plugin',
      name: PLUGIN_TOKEN_SECRET_NAME,
      inVault: true,
    })
  })

  it('порядок групп — канонический (коннекторы, затем инфраструктура)', () => {
    const groups = buildConsumerGroups(
      sources({
        vaultNames: new Set([
          sshKeySecretName('k1'),
          providerApiKeySecretName('openrouter'),
          webhookSecretName('wh1'),
          METRICS_TOKEN_SECRET_NAME,
          PLUGIN_TOKEN_SECRET_NAME,
        ]),
        vaultSecretIds: new Set(['sec_auth']),
        mcp: [{ name: 'registry-main', config: { auth: { kind: 'secret', secretId: 'sec_auth' } } }],
        sshKeys: [{ id: 'k1', name: 'deploy' }],
        providers: [{ name: 'openrouter' }],
        webhooks: [{ id: 'wh1', label: 'CI' }],
        metricsToken: 'file',
      }),
    )

    expect(groups.map((group) => group.kind)).toEqual([...SECRET_CONSUMER_KINDS])
  })
})
