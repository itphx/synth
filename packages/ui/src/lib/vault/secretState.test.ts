import { describe, it, expect } from 'vitest'
import {
  resolveSecretState,
  secretStateActions,
  STATE_BADGE_CLASSES,
  STATE_HINT_KEYS,
  STATE_LABEL_KEYS,
} from './secretState'

/**
 * ADR-151: правила состояния записи vault для UI.
 *
 * Матрица «состояние → действия» — контракт карточки: она предлагает только то,
 * что сервер примет (`pending` без значения не ротируют и не отзывают,
 * `revoked` не отзывают повторно). Здесь проверяется именно матрица, а
 * отрисовка кнопок — в `SecretCard.test.tsx`.
 */
describe('secretState — действия по состоянию (ADR-151)', () => {
  it('pending: только «вписать значение» — ротация и отзыв недоступны', () => {
    expect(secretStateActions('pending')).toEqual({
      fillValue: true,
      rotate: false,
      edit: false,
      revoke: false,
      restore: false,
      extend: false,
    })
  })

  it('active: ротация, метаданные и отзыв', () => {
    expect(secretStateActions('active')).toEqual({
      fillValue: false,
      rotate: true,
      edit: true,
      revoke: true,
      restore: false,
      extend: false,
    })
  })

  it('expired: продление срока и замена значения (без отзыва/восстановления)', () => {
    expect(secretStateActions('expired')).toEqual({
      fillValue: false,
      rotate: true,
      edit: false,
      revoke: false,
      restore: false,
      extend: true,
    })
  })

  it('revoked: только восстановление — повторный отзыв не предлагается', () => {
    expect(secretStateActions('revoked')).toEqual({
      fillValue: false,
      rotate: false,
      edit: false,
      revoke: false,
      restore: true,
      extend: false,
    })
  })
})

describe('secretState — подписи, цвета и подсказки', () => {
  it('у каждого состояния есть подпись и свой цвет (смысл в тексте, не только в цвете)', () => {
    for (const state of ['pending', 'active', 'expired', 'revoked'] as const) {
      expect(STATE_LABEL_KEYS[state]).toBe(`secrets.state.${state}`)
      expect(STATE_BADGE_CLASSES[state]).toBeTruthy()
    }
    // Цвета различимы: состояния не выглядят одинаково.
    const colors = Object.values(STATE_BADGE_CLASSES)
    expect(new Set(colors).size).toBe(colors.length)
    // «Не работает» и «ждёт ввода» — разные предупреждающие смыслы.
    expect(STATE_BADGE_CLASSES.pending).toContain('status-caution')
    expect(STATE_BADGE_CLASSES.expired).toContain('status-warning')
    expect(STATE_BADGE_CLASSES.revoked).toContain('destructive')
  })

  it('подсказка есть только там, где использовать нельзя', () => {
    expect(STATE_HINT_KEYS.pending).toBe('secrets.hint.notInitialized')
    expect(STATE_HINT_KEYS.revoked).toBe('secrets.hint.revoked')
    expect(STATE_HINT_KEYS.active).toBeUndefined()
    expect(STATE_HINT_KEYS.expired).toBeUndefined()
  })
})

describe('secretState — устойчивость к ответу сервера', () => {
  it('известные состояния проходят как есть', () => {
    expect(resolveSecretState('pending')).toBe('pending')
    expect(resolveSecretState('active')).toBe('active')
    expect(resolveSecretState('expired')).toBe('expired')
    expect(resolveSecretState('revoked')).toBe('revoked')
  })

  it('неизвестное/отсутствующее состояние — `active` (старый сервер не ломает карточку)', () => {
    expect(resolveSecretState(undefined)).toBe('active')
    expect(resolveSecretState(null)).toBe('active')
    expect(resolveSecretState('')).toBe('active')
    expect(resolveSecretState('future_state')).toBe('active')
  })
})
