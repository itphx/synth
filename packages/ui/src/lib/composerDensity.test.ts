import { describe, it, expect } from 'vitest'
import {
  COMPOSER_DENSITY_SAFETY_PX,
  composerContentFits,
  nextComposerDensity,
  type ComposerDensity,
} from './composerDensity'

describe('composerContentFits — запас переключения (PROP-165)', () => {
  it('впритык не считается «помещается» — нужен запас', () => {
    expect(composerContentFits(600, 600)).toBe(false)
    expect(composerContentFits(600 - COMPOSER_DENSITY_SAFETY_PX, 600)).toBe(true)
    expect(composerContentFits(600 - COMPOSER_DENSITY_SAFETY_PX + 1, 600)).toBe(false)
  })
})

describe('nextComposerDensity — ступени компактности композера (PROP-165)', () => {
  it('помещается с запасом на normal — остаётся normal', () => {
    expect(nextComposerDensity('normal', 500, 600, {})).toBe('normal')
  })

  it('не помещается с запасом на normal — поднимается до narrow', () => {
    // 590 + 12 > 600 — переключаемся раньше предела
    expect(nextComposerDensity('normal', 590, 600, {})).toBe('narrow')
  })

  it('не помещается на narrow — поднимается до compact', () => {
    expect(nextComposerDensity('narrow', 500, 450, {})).toBe('compact')
  })

  it('на compact не опускается, пока на narrow не помещается с запасом', () => {
    expect(nextComposerDensity('compact', 300, 450, { narrow: 500 })).toBe('compact')
  })

  it('на compact опускается до narrow, когда на narrow помещается с запасом', () => {
    expect(nextComposerDensity('compact', 300, 450, { narrow: 400 })).toBe('narrow')
  })

  it('на narrow опускается до normal, когда на normal помещается с запасом', () => {
    expect(nextComposerDensity('narrow', 400, 600, { normal: 500 })).toBe('normal')
  })

  it('на narrow не опускается до normal, пока на normal не помещается с запасом', () => {
    expect(nextComposerDensity('narrow', 400, 600, { normal: 595 })).toBe('narrow')
  })

  it('неизвестный замер нижней ступени — пробует опуститься (замер запомнится)', () => {
    expect(nextComposerDensity('compact', 300, 450, {})).toBe('narrow')
    expect(nextComposerDensity('narrow', 400, 600, {})).toBe('normal')
  })

  it('не осциллирует: после подъёма с замером «не помещается» остаётся на ступени', () => {
    const contentByLevel: Partial<Record<ComposerDensity, number>> = {}
    // narrow не помещается (500 + запас > 450) → compact
    let d = nextComposerDensity('narrow', 500, 450, contentByLevel)
    expect(d).toBe('compact')
    contentByLevel.narrow = 500
    // на compact помещается (300 ≤ 450), но narrow — нет → остаётся compact
    d = nextComposerDensity('compact', 300, 450, contentByLevel)
    expect(d).toBe('compact')
  })
})
