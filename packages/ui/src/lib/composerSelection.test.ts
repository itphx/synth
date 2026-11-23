/**
 * Единое правило значений композера (`lib/composerSelection`).
 *
 * Матрица приоритетов — контракт: **настройки сессии** → глобальный выбор →
 * дефолт. Показ (селекторы модели/агента/уровня/режима) и отправка идут через
 * эту функцию, поэтому расхождение «показали одно — отправили другое» ловится
 * здесь, а не в UI-тестах каждого компонента.
 */
import { describe, it, expect } from 'vitest'
import { resolveComposerSelection } from './composerSelection'

describe('resolveComposerSelection — приоритет источников', () => {
  const global = {
    agentRole: 'fixer',
    defaultAgentId: 'assistant',
    provider: 'global-provider',
    model: 'global-model',
  }

  it('настройки сессии перекрывают глобальный выбор (все три поля)', () => {
    const result = resolveComposerSelection(
      { agentRole: 'leader', provider: 'sess-provider', model: 'sess-model' },
      global,
    )
    expect(result.agentRole).toBe('leader')
    expect(result.provider).toBe('sess-provider')
    expect(result.model).toBe('sess-model')
  })

  it('сессия без настроек — берётся глобальный выбор', () => {
    const result = resolveComposerSelection({}, global)
    expect(result.agentRole).toBe('fixer')
    expect(result.provider).toBe('global-provider')
    expect(result.model).toBe('global-model')
  })

  it('сессии нет в сторе (null) — тоже глобальный выбор', () => {
    const result = resolveComposerSelection(null, global)
    expect(result.agentRole).toBe('fixer')
    expect(result.provider).toBe('global-provider')
  })

  it('частичные настройки: заполненные поля сессии, остальные — глобальные', () => {
    const result = resolveComposerSelection({ agentRole: 'leader' }, global)
    expect(result.agentRole).toBe('leader')
    expect(result.provider).toBe('global-provider')
    expect(result.model).toBe('global-model')
  })

  it('пустые/нестроковые значения не считаются заданными', () => {
    const result = resolveComposerSelection(
      { agentRole: '   ', provider: '', model: 42 },
      global,
    )
    expect(result.agentRole).toBe('fixer')
    expect(result.provider).toBe('global-provider')
    expect(result.model).toBe('global-model')
  })

  it('агент по умолчанию — последний фоллбек (нет ни сессии, ни глобального)', () => {
    const result = resolveComposerSelection(null, { defaultAgentId: 'assistant' })
    expect(result.agentRole).toBe('assistant')
    expect(result.provider).toBeUndefined()
    expect(result.model).toBeUndefined()
  })
})

describe('resolveComposerSelection — уровень и режим', () => {
  const global = {}

  it('уровень размышлений — свойство сессии, дефолт `default`', () => {
    expect(resolveComposerSelection({ reasoningLevel: 'high' }, global).reasoningLevel).toBe('high')
    expect(resolveComposerSelection({}, global).reasoningLevel).toBe('default')
  })

  it('режим — из сессии, дефолт `act` (серверный дефолт)', () => {
    expect(resolveComposerSelection({ mode: 'plan' }, global).mode).toBe('plan')
    expect(resolveComposerSelection({ mode: 'yolo' }, global).mode).toBe('yolo')
    expect(resolveComposerSelection({}, global).mode).toBe('act')
    // Неизвестное значение не протекает в UI как «режим».
    expect(resolveComposerSelection({ mode: 'weird' }, global).mode).toBe('act')
  })

  it('применимость переключателя режимов: только явный `false` выключает', () => {
    expect(resolveComposerSelection({ modeApplicable: false }, global).modeApplicable).toBe(false)
    expect(resolveComposerSelection({}, global).modeApplicable).toBe(true)
    expect(resolveComposerSelection({ modeApplicable: true }, global).modeApplicable).toBe(true)
  })
})
