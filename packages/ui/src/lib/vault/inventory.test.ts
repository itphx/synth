import { describe, it, expect } from 'vitest'
import {
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_SECRET_KINDS,
  type VaultSecretMeta,
} from '@itphx/synth-shared/types'
import {
  EMPTY_INVENTORY_FILTERS,
  isAutoCapturedSecret,
  matchesInventoryFilters,
  summarizeInventory,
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
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  }
}

function filters(overrides: Partial<InventoryFilters> = {}): InventoryFilters {
  return { ...EMPTY_INVENTORY_FILTERS, ...overrides }
}

/**
 * PROP-145 (фаза 5e): чистые правила блока «Инвентарь».
 *
 * Проверяются две вещи, на которых держится блок: клиентские фильтры
 * (вид/скоуп/«только авто») и сводка (всего/скоупы/авто/виды). Ссылок
 * потребителей в модели инвентаря нет — их показывает карточка секрета.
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

  it('фильтр по состоянию (ADR-151) различает pending/active/expired/revoked', () => {
    const pending = meta({ state: 'pending', initialized: false, mask: '' })
    const revoked = meta({ state: 'revoked', revokedAt: '2026-12-01T00:00:00.000Z' })

    expect(matchesInventoryFilters(pending, filters({ state: 'pending' }))).toBe(true)
    expect(matchesInventoryFilters(pending, filters({ state: 'active' }))).toBe(false)
    expect(matchesInventoryFilters(revoked, filters({ state: 'revoked' }))).toBe(true)
    expect(matchesInventoryFilters(revoked, filters({ state: 'expired' }))).toBe(false)
    // `all` — без отсева по состоянию.
    expect(matchesInventoryFilters(revoked, EMPTY_INVENTORY_FILTERS)).toBe(true)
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
      pending: 0,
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

  it('считает записи, ждущие значения (ADR-151): их нельзя использовать', () => {
    const summary = summarizeInventory([
      meta({ id: 'sec_1', state: 'pending', initialized: false, mask: '' }),
      meta({ id: 'sec_2', state: 'pending', initialized: false, mask: '' }),
      meta({ id: 'sec_3' }),
      meta({ id: 'sec_4', state: 'revoked', revokedAt: '2026-12-01T00:00:00.000Z' }),
    ])

    expect(summary.total).toBe(4)
    expect(summary.pending).toBe(2)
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
    // ADR-151: виды `text` и `kv` добавлены в конец (существующие не сдвинуты).
    expect(VAULT_SECRET_KINDS).toEqual([
      'token',
      'oauth2',
      'basic',
      'keypair',
      'pem',
      'dsn',
      'hash',
      'text',
      'kv',
    ])
  })
})
