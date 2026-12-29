import { describe, it, expect } from 'vitest'
import {
  changedFormKeys,
  formValuesFromSettings,
  sameFormValues,
  type SessionFormValues,
} from './settingsForm'

/** Слепок формы по умолчанию (сессия без настроек, дефолт таймаута 30 с). */
const base = (): SessionFormValues => formValuesFromSettings({ model: 'm' }, 30_000)

describe('settingsForm — сравнение формы с эталоном автосохранения (baseline)', () => {
  it('changedFormKeys: одинаковые слепки — правок нет', () => {
    expect(changedFormKeys(base(), base())).toEqual([])
  })

  it('changedFormKeys: правка одного поля возвращает ровно его ключ', () => {
    const form = { ...base(), microFirst: true }
    expect(changedFormKeys(form, base())).toEqual(['microFirst'])
  })

  it('changedFormKeys: несколько правок — все ключи', () => {
    const form = { ...base(), debugEnabled: true, maxTokens: '2048' }
    expect(new Set(changedFormKeys(form, base()))).toEqual(new Set(['debugEnabled', 'maxTokens']))
  })

  it('changedFormKeys: выключенный таймаут с пустыми и нулевыми секундами — не правка', () => {
    const baseline: SessionFormValues = {
      ...base(),
      askTimeoutEnabled: false,
      askTimeoutSec: '0',
    }
    const form: SessionFormValues = { ...baseline, askTimeoutSec: '' }
    expect(changedFormKeys(form, baseline)).toEqual([])
  })

  it('changedFormKeys: включение таймаута с нулевыми секундами не считается изменением', () => {
    // «Включено с 0 секунд» эквивалентно выключенному (см. normalizeAskTimeout).
    const baseline: SessionFormValues = { ...base(), askTimeoutEnabled: false, askTimeoutSec: '' }
    const form: SessionFormValues = { ...baseline, askTimeoutEnabled: true, askTimeoutSec: '0' }
    expect(changedFormKeys(form, baseline)).toEqual([])
  })

  it('changedFormKeys: изменение секунд таймаута — правка', () => {
    const baseline = base()
    const form: SessionFormValues = { ...baseline, askTimeoutSec: '45' }
    expect(changedFormKeys(form, baseline)).toEqual(['askTimeoutSec'])
  })

  it('changedFormKeys: невалидный лимит ответа не считается правкой (значение не сохраняется)', () => {
    const baseline: SessionFormValues = { ...base(), maxTokens: '4096' }
    const form: SessionFormValues = { ...baseline, maxTokens: '999999' }
    expect(changedFormKeys(form, baseline)).toEqual([])
  })

  it('changedFormKeys: пустая строка лимита равна нулю (авто)', () => {
    const baseline: SessionFormValues = { ...base(), maxTokens: '0' }
    expect(changedFormKeys({ ...baseline, maxTokens: '' }, baseline)).toEqual([])
    expect(changedFormKeys({ ...baseline, maxTokens: '2048' }, baseline)).toEqual(['maxTokens'])
  })

  it('sameFormValues: по-полевое равенство без нормализации', () => {
    const values = base()
    expect(sameFormValues(values, { ...values })).toBe(true)
    expect(sameFormValues(values, { ...values, microFirst: !values.microFirst })).toBe(false)
    // Нормализация здесь не применяется: «0» и «» — разные значения.
    expect(sameFormValues({ ...values, askTimeoutSec: '0' }, { ...values, askTimeoutSec: '' })).toBe(false)
  })
})
