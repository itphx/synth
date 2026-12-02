import { describe, it, expect } from 'vitest'
import {
  RECOVERABLE_ERROR_TYPES,
  USER_FIXABLE_ERROR_TYPES,
  canRetryAfterFix,
  isRecoverableErrorType,
  resolveStreamErrorAction,
} from './streamErrors'

describe('isRecoverableErrorType (B6 resolve-логика: какие ошибки показывают кнопку «Повторить»)', () => {
  it('recoverable-типы → true', () => {
    for (const t of RECOVERABLE_ERROR_TYPES) {
      expect(isRecoverableErrorType(t)).toBe(true)
    }
  })

  it('network/network_error/timeout/rate_limit/server_error/unknown → true', () => {
    expect(isRecoverableErrorType('network')).toBe(true)
    expect(isRecoverableErrorType('network_error')).toBe(true)
    expect(isRecoverableErrorType('timeout')).toBe(true)
    expect(isRecoverableErrorType('rate_limit')).toBe(true)
    expect(isRecoverableErrorType('server_error')).toBe(true)
    // `unknown` восстановим по политике ядра (`isLlmErrorRecoverable`): ядро
    // ретраит неклассифицированную ошибку, и UI должен давать ту же возможность
    // (раньше для реального 504 с HTML-телом кнопки «Повторить» не было).
    expect(isRecoverableErrorType('unknown')).toBe(true)
  })

  it('context_length/auth/auth_error/remote_auth_expired → false (повтор бессмысленен)', () => {
    expect(isRecoverableErrorType('context_length')).toBe(false)
    expect(isRecoverableErrorType('auth')).toBe(false)
    expect(isRecoverableErrorType('auth_error')).toBe(false)
    expect(isRecoverableErrorType('remote_auth_expired')).toBe(false)
    expect(isRecoverableErrorType('provider_not_found')).toBe(false)
    expect(isRecoverableErrorType('no_user_query')).toBe(false)
    expect(isRecoverableErrorType('validation')).toBe(false)
    expect(isRecoverableErrorType('retry_cancelled')).toBe(false)
  })

  it('internal/resume_failed/пустые типы → false', () => {
    expect(isRecoverableErrorType('internal')).toBe(false)
    expect(isRecoverableErrorType('resume_failed')).toBe(false)
    expect(isRecoverableErrorType('')).toBe(false)
    expect(isRecoverableErrorType(null)).toBe(false)
    expect(isRecoverableErrorType(undefined)).toBe(false)
  })
})

describe('resolveStreamErrorAction (B6: действие по финальной ошибке стрима)', () => {
  it('recoverable → retry (кнопка «Повторить»)', () => {
    expect(resolveStreamErrorAction('network')).toBe('retry')
    expect(resolveStreamErrorAction('network_error')).toBe('retry')
    expect(resolveStreamErrorAction('timeout')).toBe('retry')
    expect(resolveStreamErrorAction('rate_limit')).toBe('retry')
    expect(resolveStreamErrorAction('server_error')).toBe('retry')
  })

  it("unknown → retry: неклассифицированный сбой провайдера тоже повторяем", () => {
    // Согласовано с ядром: `isLlmErrorRecoverable('unknown') === true`
    // (`packages/core/src/engine/llm-error.ts`).
    expect(resolveStreamErrorAction('unknown')).toBe('retry')
  })

  it('context_length/remote_auth_expired/no_user_query → info (повтор бессмыслен)', () => {
    expect(resolveStreamErrorAction('context_length')).toBe('info')
    expect(resolveStreamErrorAction('remote_auth_expired')).toBe('info')
    expect(resolveStreamErrorAction('no_user_query')).toBe('info')
  })

  /**
   * Репорт владельца (`mx6dpptf-4g-lcwlc39v`, 403): при **живом** `auth_error`
   * кнопки «Повторить» не было, а после перезагрузки страницы она появлялась —
   * durable-форма видит `reason: provider_error` и считает его resumable.
   * Причины, которые человек устраняет сам (ключ, доступ к модели, баланс),
   * обязаны давать «Повторить» в обеих формах плашки.
   */
  it('auth/auth_error/quota/provider_disabled/model_* → retry (человек правит настройки и повторяет)', () => {
    // Список — из самого модуля: новое «устранимое человеком» ошибка без
    // обновления этого теста не пройдёт незамеченной.
    expect(USER_FIXABLE_ERROR_TYPES).toContain('auth_error')
    for (const type of USER_FIXABLE_ERROR_TYPES) {
      expect(resolveStreamErrorAction(type)).toBe('retry')
      expect(canRetryAfterFix(type)).toBe(true)
    }
  })

  it('canRetryAfterFix: транзиентные тоже true, неисправимые — false', () => {
    expect(canRetryAfterFix('rate_limit')).toBe(true)
    expect(canRetryAfterFix('unknown')).toBe(true)
    expect(canRetryAfterFix('context_length')).toBe(false)
    expect(canRetryAfterFix('no_user_query')).toBe(false)
    expect(canRetryAfterFix(null)).toBe(false)
  })

  it('отсутствие типа → info', () => {
    expect(resolveStreamErrorAction(undefined)).toBe('info')
    expect(resolveStreamErrorAction(null)).toBe('info')
  })
})
