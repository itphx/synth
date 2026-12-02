/**
 * ADR-118 §4: правило «какой элемент очереди взят в работу» — по `queue_status`
 * с сервера, а не по позиции в массиве.
 *
 * Регрессия (репорт владельца, сессия mx4ymk92): позиционный срез
 * `pending.slice(1)` отбрасывал **реальную** строку очереди, когда in-flight
 * сообщения не было в `pending_messages` (восстановлено после рестарта) или оно
 * стояло не первым (перестановка очереди). При единственном сообщении панель
 * очереди исчезала целиком.
 */
import { describe, it, expect } from 'vitest'
import { splitQueueRows } from './queueRows'

describe('splitQueueRows — состав панели очереди (ADR-118 §4)', () => {
  it('in-flight в очереди: он отделяется, остальные — строки панели', () => {
    const { rows, starting } = splitQueueRows([
      { id: 'm1', queue_status: 'starting' },
      { id: 'm2', queue_status: 'queued' },
      { id: 'm3', queue_status: 'queued' },
    ])
    expect(starting?.id).toBe('m1')
    expect(rows.map((r) => r.id)).toEqual(['m2', 'm3'])
  })

  it('in-flight нет в очереди (восстановлено после рестарта): показываются все', () => {
    const { rows, starting } = splitQueueRows([{ id: 'm2', queue_status: 'queued' }])
    expect(starting).toBeNull()
    expect(rows.map((r) => r.id)).toEqual(['m2'])
  })

  it('очередь переставлена: in-flight не первый — показываются остальные', () => {
    const { rows, starting } = splitQueueRows([
      { id: 'm2', queue_status: 'queued' },
      { id: 'm1', queue_status: 'starting' },
    ])
    expect(starting?.id).toBe('m1')
    expect(rows.map((r) => r.id)).toEqual(['m2'])
  })

  it('хода нет: все элементы — строки панели', () => {
    const { rows, starting } = splitQueueRows([
      { id: 'm1', queue_status: 'queued' },
      { id: 'm2', queue_status: 'queued' },
    ])
    expect(starting).toBeNull()
    expect(rows.map((r) => r.id)).toEqual(['m1', 'm2'])
  })

  it('старое ядро без queue_status: ничего не теряется (все — строки)', () => {
    const { rows, starting } = splitQueueRows<{ id: string; queue_status?: string }>([
      { id: 'm1' },
      { id: 'm2' },
    ])
    expect(starting).toBeNull()
    expect(rows.map((r) => r.id)).toEqual(['m1', 'm2'])
  })

  it('пустая/отсутствующая очередь — пустые строки', () => {
    expect(splitQueueRows([])).toEqual({ rows: [], starting: null })
    expect(splitQueueRows(undefined)).toEqual({ rows: [], starting: null })
  })
})
