/**
 * Черновик правил бюджета (`budget-draft.ts`) — чистые преобразования формы.
 *
 * Здесь проверяется то, что нельзя увидеть в UI: `BudgetRule ⇄ BudgetRuleDraft`
 * round-trip не теряет поля, «пустое» и `0` различаются, валидация ловит
 * отрицательные значения/пустую валюту/дробные токены, payload не засоряется
 * пустыми блоками, а `dirty` не врёт после загрузки.
 */
import { describe, it, expect } from 'vitest'

import {
  BUDGET_ROLE_OPTIONS,
  DEFAULT_BYPASS_ROLES,
  budgetsDraftDirty,
  emptyRuleDraft,
  fromBudgetsDraft,
  fromRuleDraft,
  overrideIdTaken,
  ruleHasLimit,
  toBudgetsDraft,
  toRuleDraft,
  validateRuleDraft,
} from './budget-draft'

describe('budget-draft: правило ⇄ форма', () => {
  it('пустое правило: период день (дефолт контракта), режим «оба», роли ADMIN/LEAD, пределов нет', () => {
    const draft = emptyRuleDraft()
    expect(draft).toEqual({
      period: 'day',
      amount: '',
      currency: 'USD',
      tokens: '',
      mode: 'both',
      bypassRoles: [...DEFAULT_BYPASS_ROLES],
    })
    expect(ruleHasLimit(draft)).toBe(false)
  })

  it('«лимита нет» (поля отсутствуют) ≠ нулевой лимит', () => {
    const draft = toRuleDraft({ period: 'day' })
    expect(draft.amount).toBe('')
    expect(draft.tokens).toBe('')
    // Пустые пределы в payload не попадают вовсе.
    expect(fromRuleDraft(draft)).toEqual({
      period: 'day',
      mode: 'both',
      bypassRoles: [...DEFAULT_BYPASS_ROLES],
    })
    // А `0` — это именно запрет: он остаётся в payload.
    const zero = fromRuleDraft({ ...draft, amount: '0', tokens: '0' })
    expect(zero.cost).toEqual({ amount: 0, currency: 'USD' })
    expect(zero.tokens).toBe(0)
  })

  it('round-trip правила не теряет полей и нормализует роли', () => {
    const rule = {
      period: 'month' as const,
      cost: { amount: 12.5, currency: 'RUB' },
      tokens: 1000,
      mode: 'hard' as const,
      bypassRoles: ['USER', 'ADMIN'],
    }
    const back = fromRuleDraft(toRuleDraft(rule))
    expect(back.period).toBe('month')
    expect(back.cost).toEqual({ amount: 12.5, currency: 'RUB' })
    expect(back.tokens).toBe(1000)
    expect(back.mode).toBe('hard')
    // Порядок ролей — по реестру формы (детерминированный payload).
    expect(back.bypassRoles).toEqual(['ADMIN', 'USER'])
  })

  it('роли вне реестра формы не теряются', () => {
    const back = fromRuleDraft(toRuleDraft({ period: 'day', bypassRoles: ['CUSTOM_ROLE'] }))
    expect(back.bypassRoles).toEqual(['CUSTOM_ROLE'])
    expect(BUDGET_ROLE_OPTIONS).not.toContain('CUSTOM_ROLE')
  })
})

describe('budget-draft: валидация', () => {
  const base = emptyRuleDraft()

  it('отрицательная сумма и отрицательные токены — ошибки', () => {
    expect(validateRuleDraft({ ...base, amount: '-1' })).toEqual({ amount: 'amountInvalid' })
    expect(validateRuleDraft({ ...base, tokens: '-10' })).toEqual({ tokens: 'tokensInvalid' })
  })

  it('пустая валюта при заданной сумме — ошибка (лимит без валюты неоднозначен)', () => {
    expect(validateRuleDraft({ ...base, amount: '10', currency: '' })).toEqual({
      currency: 'currencyRequired',
    })
    // Без суммы валюта ни на что не влияет.
    expect(validateRuleDraft({ ...base, currency: '' })).toEqual({})
  })

  it('дробные и нечисловые токены — ошибка, дробная сумма — допустима', () => {
    expect(validateRuleDraft({ ...base, tokens: '1.5' })).toEqual({ tokens: 'tokensInvalid' })
    expect(validateRuleDraft({ ...base, tokens: 'много' })).toEqual({ tokens: 'tokensInvalid' })
    expect(validateRuleDraft({ ...base, amount: '0.35' })).toEqual({})
  })

  it('дробная сумма с пустой валютой всё равно требует валюту', () => {
    expect(validateRuleDraft({ ...base, amount: '0.5', currency: '  ' })).toEqual({
      currency: 'currencyRequired',
    })
  })

  it('невалидные значения не попадают в payload', () => {
    const rule = fromRuleDraft({ ...base, amount: '-5', tokens: '1.5' })
    expect(rule.cost).toBeUndefined()
    expect(rule.tokens).toBeUndefined()
  })
})

describe('budget-draft: набор', () => {
  it('пустые блоки не создаются', () => {
    expect(fromBudgetsDraft(toBudgetsDraft({}))).toEqual({})
    expect(fromBudgetsDraft(toBudgetsDraft({ users: {} }))).toEqual({})
  })

  it('дефолт без пределов в payload не попадает, с пределом — попадает', () => {
    const draft = toBudgetsDraft({})
    const withLimit = { ...draft, project: { ...draft.project, tokens: '500' } }
    expect(fromBudgetsDraft(withLimit)).toEqual({
      defaults: { project: expect.objectContaining({ period: 'day', tokens: 500 }) },
    })
  })

  it('переопределения сохраняют порядок и отбрасывают пустые id', () => {
    const draft = toBudgetsDraft({})
    const withOverrides = {
      ...draft,
      users: [
        { id: 'b', rule: { ...draft.user, amount: '1' } },
        { id: '  ', rule: { ...draft.user, amount: '9' } },
        { id: 'a', rule: { ...draft.user, amount: '2' } },
      ],
    }
    const payload = fromBudgetsDraft(withOverrides)
    expect(Object.keys(payload.users ?? {})).toEqual(['b', 'a'])
  })

  it('dirty: после загрузки формы изменений нет, после правки — есть', () => {
    const saved = {
      defaults: { user: { period: 'month' as const, cost: { amount: 20, currency: 'USD' } } },
      users: { u1: { period: 'day' as const, tokens: 100 } },
    }
    const draft = toBudgetsDraft(saved)
    expect(budgetsDraftDirty(draft, saved)).toBe(false)
    expect(budgetsDraftDirty({ ...draft, user: { ...draft.user, amount: '21' } }, saved)).toBe(true)
    expect(
      budgetsDraftDirty({ ...draft, users: [...draft.users, { id: 'u2', rule: draft.user }] }, saved),
    ).toBe(true)
  })

  it('dirty не зависит от «эха» полей, которых не было в ответе', () => {
    // Сервер отдал правило без mode/bypassRoles — форма подставит дефолты,
    // но это не изменение.
    const saved = { defaults: { user: { period: 'day' as const, tokens: 10 } } }
    expect(budgetsDraftDirty(toBudgetsDraft(saved), saved)).toBe(false)
  })

  it('overrideIdTaken: сравнение без учёта регистра и пробелов', () => {
    const entries = [{ id: 'u1', rule: emptyRuleDraft() }]
    expect(overrideIdTaken(entries, ' u1 ')).toBe(true)
    expect(overrideIdTaken(entries, 'U1')).toBe(true)
    expect(overrideIdTaken(entries, 'u2')).toBe(false)
    expect(overrideIdTaken(entries, '')).toBe(false)
    // Правка той же записи не считается дублем.
    expect(overrideIdTaken(entries, 'u1', 'u1')).toBe(false)
  })
})
