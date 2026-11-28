import { describe, it, expect, beforeEach } from 'vitest'
import type { QuestionRecord } from '@itphx/synth-shared/types'
import { useQuestionStore, pendingFor, type QuestionDraft } from './questionStore'

function makeRecord(id: string, overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id,
    sessionId: 's1',
    status: 'pending',
    questions: [
      {
        question: 'Какой вариант?',
        header: 'Выбор',
        options: [{ value: 'a', label: 'A' }],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('questionStore', () => {
  beforeEach(() => {
    useQuestionStore.setState({ bySession: {}, drafts: {} })
  })

  it('добавляет записи вопросов в сессию', () => {
    useQuestionStore.getState().add('s1', makeRecord('q1'))

    const records = useQuestionStore.getState().bySession['s1']
    expect(records).toHaveLength(1)
    expect(records![0]!.id).toBe('q1')
  })

  it('add дедуплицирует по id', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('q1'))
    store.add('s1', makeRecord('q1'))

    expect(useQuestionStore.getState().bySession['s1']).toHaveLength(1)
  })

  it('upsert заменяет запись с тем же id', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('q1'))
    store.upsert('s1', makeRecord('q1', { status: 'answered' }))

    const records = useQuestionStore.getState().bySession['s1']
    expect(records).toHaveLength(1)
    expect(records![0]!.status).toBe('answered')
  })

  it('pending — первыми, внутри группы свежие первыми', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('old', { createdAt: '2026-01-01T00:00:00.000Z' }))
    store.add('s1', makeRecord('new', { createdAt: '2026-02-01T00:00:00.000Z' }))
    store.add('s1', makeRecord('done', { status: 'answered' }))

    const records = useQuestionStore.getState().bySession['s1']!
    expect(records.map((r) => r.id)).toEqual(['new', 'old', 'done'])
  })

  it('remove убирает запись и чистит пустую сессию', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('q1'))
    store.remove('s1', 'q1')

    expect(useQuestionStore.getState().bySession['s1']).toBeUndefined()
  })

  it('remove несуществующей записи ничего не меняет', () => {
    useQuestionStore.getState().add('s1', makeRecord('q1'))
    useQuestionStore.getState().remove('s1', 'other')

    expect(useQuestionStore.getState().bySession['s1']).toHaveLength(1)
  })

  it('clearSession очищает записи сессии', () => {
    useQuestionStore.getState().add('s1', makeRecord('q1'))
    useQuestionStore.getState().add('s2', makeRecord('q2'))
    useQuestionStore.getState().clearSession('s1')

    expect(useQuestionStore.getState().bySession['s1']).toBeUndefined()
    expect(useQuestionStore.getState().bySession['s2']).toHaveLength(1)
  })

  it('setAll заменяет набор записей сессии (восстановление после перезагрузки)', () => {
    useQuestionStore.getState().add('s1', makeRecord('stale'))
    useQuestionStore.getState().setAll('s1', [makeRecord('q1'), makeRecord('q2')])

    const records = useQuestionStore.getState().bySession['s1']!
    expect(records.map((r) => r.id).sort()).toEqual(['q1', 'q2'])
  })

  it('pendingFor отдаёт только записи со статусом pending', () => {
    useQuestionStore.getState().setAll('s1', [
      makeRecord('q1'),
      makeRecord('q2', { status: 'answered' }),
      makeRecord('q3', { status: 'cancelled' }),
    ])

    expect(pendingFor('s1').map((q) => q.id)).toEqual(['q1'])
  })

  it('pendingFor для сессии без вопросов — пустой список', () => {
    expect(pendingFor('unknown')).toEqual([])
  })

  it('saveDraft/getDraft пишут и читают черновик по ключу sessionId:recordId', () => {
    const store = useQuestionStore.getState()
    const draft: QuestionDraft = {
      step: 2,
      selected: { 0: ['a'], 1: ['b', 'c'] },
      custom: { 1: 'свой ответ' },
      customOpen: { 1: true },
      phase: 'reviewing',
      collapsed: true,
      attempted: true,
    }

    store.saveDraft('s1', 'qst_1', draft)
    expect(store.getDraft('s1', 'qst_1')).toEqual(draft)
  })

  it('saveDraft перезаписывает черновик той же записи, не трогая чужие', () => {
    const store = useQuestionStore.getState()
    store.saveDraft('s1', 'qst_1', {
      step: 0,
      selected: { 0: ['a'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })
    store.saveDraft('s1', 'qst_2', {
      step: 1,
      selected: {},
      custom: { 0: 'текст' },
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    store.saveDraft('s1', 'qst_1', {
      step: 0,
      selected: { 0: ['b'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    expect(store.getDraft('s1', 'qst_1')?.selected).toEqual({ 0: ['b'] })
    expect(store.getDraft('s1', 'qst_2')?.custom).toEqual({ 0: 'текст' })
  })

  it('getDraft без записи/сессии возвращает undefined', () => {
    const store = useQuestionStore.getState()
    store.saveDraft('s1', 'qst_1', {
      step: 0,
      selected: {},
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    expect(store.getDraft('s1', 'missing')).toBeUndefined()
    expect(store.getDraft('missing', 'qst_1')).toBeUndefined()
    expect(store.getDraft('', 'qst_1')).toBeUndefined()
    expect(store.getDraft('s1', '')).toBeUndefined()
  })

  it('clearDraft убирает черновик одной записи, чужие остаются', () => {
    const store = useQuestionStore.getState()
    store.saveDraft('s1', 'qst_1', {
      step: 0,
      selected: { 0: ['a'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })
    store.saveDraft('s1', 'qst_2', {
      step: 0,
      selected: {},
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    store.clearDraft('s1', 'qst_1')

    expect(store.getDraft('s1', 'qst_1')).toBeUndefined()
    expect(store.getDraft('s1', 'qst_2')).toEqual(
      expect.objectContaining({ step: 0 }),
    )
    // Повторный вызов — без ошибки и без побочных эффектов.
    store.clearDraft('s1', 'qst_1')
    expect(store.getDraft('s1', 'qst_2')).toEqual(
      expect.objectContaining({ step: 0 }),
    )
  })

  it('clearSessionDrafts чистит черновики сессии, чужие сессии не трогает', () => {
    const store = useQuestionStore.getState()
    store.saveDraft('s1', 'qst_1', {
      step: 0,
      selected: { 0: ['a'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })
    store.saveDraft('s1', 'qst_2', {
      step: 1,
      selected: {},
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })
    store.saveDraft('s2', 'qst_1', {
      step: 2,
      selected: {},
      custom: {},
      customOpen: {},
      phase: 'reviewing',
      collapsed: false,
      attempted: false,
    })

    store.clearSessionDrafts('s1')

    expect(store.getDraft('s1', 'qst_1')).toBeUndefined()
    expect(store.getDraft('s1', 'qst_2')).toBeUndefined()
    expect(store.getDraft('s2', 'qst_1')).toEqual(
      expect.objectContaining({ step: 2 }),
    )
    // Пустая сессия — без ошибок.
    store.clearSessionDrafts('missing')
  })

  it('clearSession убирает и записи, и черновики сессии', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('q1'))
    store.saveDraft('s1', 'q1', {
      step: 0,
      selected: { 0: ['a'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })
    store.saveDraft('s2', 'q1', {
      step: 0,
      selected: {},
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    store.clearSession('s1')

    expect(store.bySession['s1']).toBeUndefined()
    expect(store.getDraft('s1', 'q1')).toBeUndefined()
    expect(store.getDraft('s2', 'q1')).toEqual(expect.objectContaining({ step: 0 }))
  })

  it('remove записи снимает и её черновик', () => {
    const store = useQuestionStore.getState()
    store.add('s1', makeRecord('q1'))
    store.saveDraft('s1', 'q1', {
      step: 0,
      selected: { 0: ['a'] },
      custom: {},
      customOpen: {},
      phase: 'answer',
      collapsed: false,
      attempted: false,
    })

    store.remove('s1', 'q1')

    expect(store.getDraft('s1', 'q1')).toBeUndefined()
  })
})
