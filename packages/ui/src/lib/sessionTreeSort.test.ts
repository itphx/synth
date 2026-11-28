import { describe, it, expect } from 'vitest'
import { compareTreeItems } from './sessionTreeSort'

const mk = (id: string, name: string, updated_at: string) => ({ id, name, updated_at })

describe('compareTreeItems (PROP-154, Ф2)', () => {
  it('updated: по updated_at DESC, стабильность при равенстве', () => {
    const a = mk('a', 'Поздняя', '2026-11-30T10:00:00Z')
    const b = mk('b', 'Ранняя', '2026-11-01T10:00:00Z')
    expect(compareTreeItems('updated', a, b)).toBeLessThan(0)
    expect(compareTreeItems('updated', b, a)).toBeGreaterThan(0)
    // Равные метки — 0 (стабильная сортировка сохраняет порядок списка).
    expect(compareTreeItems('updated', mk('a', 'A', '2026-11-30T10:00:00Z'), mk('b', 'B', '2026-11-30T10:00:00Z'))).toBe(0)
  })

  it('alpha: по имени (localeCompare ru), без учёта порядка добавления', () => {
    const a = mk('a', 'Яблоко', '2026-11-30T10:00:00Z')
    const b = mk('b', 'Арбуз', '2026-11-01T10:00:00Z')
    expect(compareTreeItems('alpha', a, b)).toBeGreaterThan(0)
    expect(compareTreeItems('alpha', b, a)).toBeLessThan(0)
    // Равные имена — 0.
    expect(compareTreeItems('alpha', mk('a', 'Арбуз', ''), mk('b', 'Арбуз', ''))).toBe(0)
  })

  it('added: pinned-порядок из списка Избранного, остальные по updated_at DESC', () => {
    const pinned = ['c', 'a', 'b']
    const a = mk('a', 'A', '2026-11-01T10:00:00Z')
    const b = mk('b', 'B', '2026-11-02T10:00:00Z')
    const c = mk('c', 'C', '2026-11-03T10:00:00Z')
    const d = mk('d', 'D', '2026-12-01T10:00:00Z') // не закреплён
    // Закреплённые — в порядке списка (c, a, b), незакреплённый d — по updated_at DESC.
    expect(compareTreeItems('added', c, a, pinned)).toBeLessThan(0)
    expect(compareTreeItems('added', a, b, pinned)).toBeLessThan(0)
    // Закреплённый всегда раньше незакреплённого, даже если у того свежее updated_at.
    expect(compareTreeItems('added', b, d, pinned)).toBeLessThan(0)
    expect(compareTreeItems('added', d, b, pinned)).toBeGreaterThan(0)
    // Два незакреплённых — по updated_at DESC (d новее e → d раньше).
    const e = mk('e', 'E', '2026-11-20T10:00:00Z')
    expect(compareTreeItems('added', d, e, pinned)).toBeLessThan(0)
    expect(compareTreeItems('added', e, d, pinned)).toBeGreaterThan(0)
  })

  it('added: без pinnedOrder — все по updated_at DESC (порядок списка не ломается)', () => {
    const a = mk('a', 'A', '2026-11-01T10:00:00Z')
    const b = mk('b', 'B', '2026-11-02T10:00:00Z')
    expect(compareTreeItems('added', a, b)).toBeGreaterThan(0)
  })

  it('стабильность: одинаковые элементы дают 0 во всех режимах', () => {
    const a = mk('a', 'Имя', '2026-11-30T10:00:00Z')
    const b = mk('b', 'Имя', '2026-11-30T10:00:00Z')
    for (const mode of ['added', 'alpha', 'updated'] as const) {
      expect(compareTreeItems(mode, a, b)).toBe(0)
    }
  })

  it('имя null/отсутствует — не падает (alpha: пустая строка)', () => {
    const a = mk('a', null as unknown as string, '2026-11-30T10:00:00Z')
    const b = mk('b', 'Арбуз', '2026-11-01T10:00:00Z')
    expect(typeof compareTreeItems('alpha', a, b)).toBe('number')
    expect(compareTreeItems('updated', a, b)).toBeLessThan(0)
  })
})