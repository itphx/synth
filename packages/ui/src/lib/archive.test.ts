import { describe, it, expect } from 'vitest'

import { isArchived, isProjectArchived, isSessionArchived } from './archive'

describe('isArchived — единый признак архива (PROP-154)', () => {
  it('пустая/отсутствующая сущность — не архив', () => {
    expect(isArchived(null)).toBe(false)
    expect(isArchived(undefined)).toBe(false)
    expect(isArchived({})).toBe(false)
  })

  it('archived_at: null / пустая строка — не архив', () => {
    expect(isArchived({ archived_at: null })).toBe(false)
    expect(isArchived({ archived_at: '' })).toBe(false)
  })

  it('непустая ISO-метка — архив', () => {
    expect(isArchived({ archived_at: '2026-01-01T00:00:00.000Z' })).toBe(true)
  })

  it('алиасы — тот же предикат', () => {
    expect(isSessionArchived({ archived_at: '2026-01-01T00:00:00.000Z' })).toBe(true)
    expect(isProjectArchived({ archived_at: '2026-01-01T00:00:00.000Z' })).toBe(true)
    expect(isProjectArchived({ archived_at: null })).toBe(false)
  })
})
