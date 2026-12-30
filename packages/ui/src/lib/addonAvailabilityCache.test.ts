import { describe, it, expect, beforeEach } from 'vitest'

import {
  ADDON_READY_CACHE_TTL_MS,
  invalidateAddonCheckCache,
  isAddonCheckReady,
  markAddonCheckFailed,
  markAddonCheckReady,
  resetAddonCheckCache,
  syncAddonCheckCatalog,
} from './addonAvailabilityCache'

describe('кэш проверки доступности панели аддона', () => {
  beforeEach(() => {
    resetAddonCheckCache()
  })

  it('markAddonCheckReady → isAddonCheckReady по тому же ключу', () => {
    const now = 1_000_000
    expect(isAddonCheckReady('pack|1|panel', now)).toBe(false)
    markAddonCheckReady('pack|1|panel', now)
    expect(isAddonCheckReady('pack|1|panel', now + 1000)).toBe(true)
    // Другой ключ — не готов.
    expect(isAddonCheckReady('pack|1|other', now)).toBe(false)
  })

  it('запись протухает через TTL (5 минут)', () => {
    const now = 1_000_000
    markAddonCheckReady('k', now)
    expect(isAddonCheckReady('k', now + ADDON_READY_CACHE_TTL_MS)).toBe(true)
    expect(isAddonCheckReady('k', now + ADDON_READY_CACHE_TTL_MS + 1)).toBe(false)
    // Протухшая запись удалена — повторная проверка не видит готовности.
    expect(isAddonCheckReady('k', now + ADDON_READY_CACHE_TTL_MS + 2)).toBe(false)
  })

  it('markAddonCheckFailed снимает готовность ключа', () => {
    markAddonCheckReady('k')
    expect(isAddonCheckReady('k')).toBe(true)
    markAddonCheckFailed('k')
    expect(isAddonCheckReady('k')).toBe(false)
  })

  it('invalidateAddonCheckCache сбрасывает всё', () => {
    markAddonCheckReady('a')
    markAddonCheckReady('b')
    invalidateAddonCheckCache()
    expect(isAddonCheckReady('a')).toBe(false)
    expect(isAddonCheckReady('b')).toBe(false)
  })

  it('syncAddonCheckCatalog: тот же каталог — кэш цел, новый объект — инвалидация', () => {
    const first = [{ name: 'p' }]
    syncAddonCheckCatalog(first)
    markAddonCheckReady('k')

    // Тот же объект каталога (перемонтирование вкладки) — кэш остаётся.
    syncAddonCheckCatalog(first)
    expect(isAddonCheckReady('k')).toBe(true)

    // Каталог перечитан (новый массив) — кэш сброшен.
    syncAddonCheckCatalog([{ name: 'p' }])
    expect(isAddonCheckReady('k')).toBe(false)
  })
})
