/**
 * Подпись модели для человека: `displayName` (видимое имя) и `name`
 * (техническое, идентификатор у провайдера).
 *
 * Правило одно на весь UI: показываем `displayName`, если он задан, иначе
 * `name`; техническое имя — в подсказке и только когда отличается от видимого.
 */
import { describe, it, expect } from 'vitest'
import {
  modelHasDistinctDisplayName,
  modelTechnicalName,
  modelVisibleName,
} from './modelLabel'

describe('modelVisibleName', () => {
  it('displayName задан → видимое имя', () => {
    expect(modelVisibleName({ name: 'deepseek-v4-pro', displayName: 'DeepSeek Pro' })).toBe('DeepSeek Pro')
  })

  it('displayName пуст/пробельный → техническое имя', () => {
    expect(modelVisibleName({ name: 'deepseek-v4-pro', displayName: '' })).toBe('deepseek-v4-pro')
    expect(modelVisibleName({ name: 'deepseek-v4-pro', displayName: '   ' })).toBe('deepseek-v4-pro')
    expect(modelVisibleName({ name: 'deepseek-v4-pro' })).toBe('deepseek-v4-pro')
  })

  it('displayName обрезается по краям', () => {
    expect(modelVisibleName({ name: 'm', displayName: '  Имя  ' })).toBe('Имя')
  })

  it('модели нет → пустая строка (не «undefined» в подписи)', () => {
    expect(modelVisibleName(null)).toBe('')
    expect(modelVisibleName(undefined)).toBe('')
  })
})

describe('modelTechnicalName', () => {
  it('всегда техническое имя, даже когда задан displayName', () => {
    expect(modelTechnicalName({ name: 'deepseek-v4-pro', displayName: 'DeepSeek Pro' })).toBe('deepseek-v4-pro')
  })

  it('модели нет → пустая строка', () => {
    expect(modelTechnicalName(null)).toBe('')
  })
})

describe('modelHasDistinctDisplayName', () => {
  it('displayName отличается от name → true', () => {
    expect(modelHasDistinctDisplayName({ name: 'deepseek-v4-pro', displayName: 'DeepSeek Pro' })).toBe(true)
  })

  it('displayName совпадает с name → false (подсказка не дублирует подпись)', () => {
    expect(modelHasDistinctDisplayName({ name: 'deepseek-v4-pro', displayName: 'deepseek-v4-pro' })).toBe(false)
  })

  it('displayName пуст → false', () => {
    expect(modelHasDistinctDisplayName({ name: 'm', displayName: '' })).toBe(false)
    expect(modelHasDistinctDisplayName({ name: 'm' })).toBe(false)
  })
})
