/**
 * Причина остановки `budget_exhausted` (ADR-157) — плашка в ленте.
 *
 * Ядро объявило код в union `StopReason`, значит таблица `lib/stopReason.ts`
 * обязана дать ему человеческую подпись и тон **ограничителя**, а не сбоя:
 * ход доигран, новых запросов не будет до конца периода. «Продолжить» не
 * предлагается — повтор упрётся в тот же лимит.
 *
 * Перепись набора с ядром держит `stopReason.test.ts`; здесь — решения по
 * конкретной причине и наличие текстов в обоих словарях.
 */
import { describe, it, expect } from 'vitest'

import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { normalizeStopReason, stopReasonInfo } from './stopReason'

describe('stopReason: budget_exhausted', () => {
  it('лента получает подпись и тон предупреждения (не ошибку)', () => {
    const info = stopReasonInfo('budget_exhausted')
    expect(info.labelKey).toBe('chat.notice.stopReason.budget_exhausted')
    expect(info.severity).toBe('warning')
    // Ограничитель, а не сбой прогона: «Продолжить» не предлагается.
    expect(info.resumable).toBe(false)
    expect(info.showProviderBody).toBe(false)
  })

  it('причина распознаётся нормализатором (не деградирует на internal)', () => {
    expect(normalizeStopReason('budget_exhausted')).toBe('budget_exhausted')
  })

  it('ключ подписи есть в обоих словарях (ru/en)', () => {
    const info = stopReasonInfo('budget_exhausted')
    const en: Record<string, string> = enDict
    const ru: Record<string, string> = ruDict
    expect(en[info.labelKey]).toBeTruthy()
    expect(ru[info.labelKey]).toBeTruthy()
  })
})
