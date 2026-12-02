import { describe, it, expect } from 'vitest'
import { groupMessagesByTurn } from './MessageList'
import type { MessageData } from '@/stores/chatStore'

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-09-19T00:00:00Z',
    ...partial,
  }
}

/**
 * ADR-118 §1 + репорт владельца: группировка ленты в визуальные блоки.
 *
 * Единица рендера — блок: сегменты цепи ответа склеиваются (заголовок
 * агента/модели — только у первого). Граница блока — **реплика человека**
 * (а не `turn_id`): автоповтор/продолжение после сбоя дают новый ход, но
 * остаются тем же ответом. Порядок — по `ord` (тай-брейк по `id`).
 */
describe('groupMessagesByTurn', () => {
  it('склеивает сегменты одного хода в одну группу', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1', step_index: 0 }),
      msg({ id: 'a2', index: 2, ord: 11, turn_id: 't1', step_index: 1 }),
      msg({ id: 'a3', index: 3, ord: 12, turn_id: 't1', step_index: 2 }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]!.turnId).toBe('t1')
    expect(groups[0]!.messages.map((m) => m.id)).toEqual(['a1', 'a2', 'a3'])
  })

  it('сортирует сообщения по ord, а не по порядку массива', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'b', index: 3, ord: 20, turn_id: 't2' }),
      msg({ id: 'a', index: 1, ord: 15, turn_id: 't1' }),
      msg({ id: 'u', index: 2, ord: 16, role: 'user', turn_id: 't2', content: 'дальше' }),
      msg({ id: 'c', index: 4, ord: 21, turn_id: 't2' }),
    ])

    expect(groups.map((g) => g.turnId)).toEqual(['t1', 't2', 't2'])
    expect(groups[2]!.messages.map((m) => m.id)).toEqual(['b', 'c'])
  })

  it('при равном ord — тай-брейк по id', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'zzz', index: 2, ord: 5, turn_id: 't1' }),
      msg({ id: 'aaa', index: 1, ord: 5, turn_id: 't1' }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]!.messages.map((m) => m.id)).toEqual(['aaa', 'zzz'])
  })

  it('вставленная user-реплика разделяет сегменты хода', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1', role: 'assistant' }),
      msg({ id: 'u1', index: 2, ord: 11, turn_id: 't1', role: 'user' }),
      msg({ id: 'a2', index: 3, ord: 12, turn_id: 't1', role: 'assistant' }),
    ])

    expect(groups).toHaveLength(3)
    expect(groups.map((g) => g.messages.map((m) => m.id))).toEqual([['a1'], ['u1'], ['a2']])
    // Первый сегмент каждой группы — с заголовком, остальные «компактные».
    expect(groups.map((g) => g.messages[0]!.id)).toEqual(['a1', 'u1', 'a2'])
  })

  it('цепь не склеивается через уведомление о фоне (role user — разделитель)', () => {
    // Регресс-барьер: служебные записи приходят с `role:'user'` и остаются
    // разделителями для любого вида (человек, фон, таймер, планировщик).
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1' }),
      msg({
        id: 'n1',
        index: 2,
        ord: 11,
        role: 'user',
        turn_id: null,
        content: 'Фоновый процесс завершён',
        metadata: { type: 'background_run_result' },
      }),
      msg({ id: 'a2', index: 3, ord: 12, turn_id: 't2' }),
    ])

    expect(groups).toHaveLength(3)
    expect(groups.map((g) => g.messages.map((m) => m.id))).toEqual([['a1'], ['n1'], ['a2']])
  })

  it('restart_resumed приклеивается к предыдущему блоку (часть E)', () => {
    // Ядро пишет запись в **хвост** истории: без склейки она висела последней
    // строкой ленты вместо своего хода.
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1' }),
      msg({
        id: 'r1',
        index: 2,
        ord: 11,
        role: 'info',
        turn_id: null,
        content: 'Ход прерван рестартом и продолжен',
        metadata: { type: 'restart_resumed' },
      }),
      msg({ id: 'a2', index: 3, ord: 12, turn_id: 't2' }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]!.messages.map((m) => m.id)).toEqual(['a1', 'r1', 'a2'])
    expect(groups[0]!.turnIds).toEqual(['t1', 't2'])
  })

  it('restart_resumed без предыдущего блока — своя группа', () => {
    const groups = groupMessagesByTurn([
      msg({
        id: 'r1',
        index: 1,
        ord: 10,
        role: 'info',
        turn_id: null,
        content: 'Ход прерван рестартом',
        metadata: { type: 'restart_resumed' },
      }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]!.messages.map((m) => m.id)).toEqual(['r1'])
  })

  it('сообщения без turn_id не склеиваются', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'm1', index: 0, ord: 1, role: 'user' }),
      msg({ id: 'm2', index: 1, ord: 2, role: 'assistant' }),
    ])

    expect(groups).toHaveLength(2)
    expect(groups.every((g) => g.turnId === null)).toBe(true)
  })

  it('разные ходы через реплику человека — разные блоки', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1' }),
      msg({ id: 'u1', index: 2, ord: 11, role: 'user', turn_id: 't2', content: 'дальше' }),
      msg({ id: 'a2', index: 3, ord: 12, turn_id: 't2' }),
    ])

    expect(groups).toHaveLength(3)
    expect(groups.map((g) => g.turnId)).toEqual(['t1', 't2', 't2'])
  })

  /**
   * Смена правила группировки (репорт владельца).
   *
   * Раньше соседние сегменты склеивались только при **равном** `turn_id`
   * поэтому каждый автоповтор (движок открывает новый ход) начинал новый блок:
   * своя шапка (агент·модель·время) и свой ряд действий, ответ «разваливался»   * Теперь граница блока — реплика человека: цепь ответа склеивается через
   * смену `turn_id`, а все ходы цепи видны в `turnIds`.
   */
  it('ретрай (новый turn_id без реплики) — одна группа-цепь', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'a1', index: 1, ord: 10, turn_id: 't1' }),
      msg({ id: 'a2', index: 2, ord: 11, turn_id: 't2' }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]!.turnIds).toEqual(['t1', 't2'])
    // `turnId` остаётся первым ходом группы (для «чей заголовок/время»).
    expect(groups[0]!.turnId).toBe('t1')
  })

  it('уведомление о фоновом процессе не уезжает под ответ агента', () => {
    // Порядок в БД верный: ord=138 (уведомление) → ord=139 (ответ агента).
    // На клиенте уведомление пришло без `ord` и стоит в серверном массиве
    // дальше ответа — смешение `ord` и `index` уводило его под ответ.
    const groups = groupMessagesByTurn([
      msg({ id: 'answer', index: 5, ord: 139, role: 'assistant', created_at: '2026-09-19T00:00:05Z' }),
      msg({ id: 'notice', index: 9, ord: null, role: 'user', created_at: '2026-09-19T00:00:00Z' }),
    ])

    expect(groups.map((g) => g.messages[0]!.id)).toEqual(['notice', 'answer'])
  })

  it('живое сообщение (без ord и created_at) — в конце ленты', () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'live', index: 3, ord: null, created_at: '' }),
      msg({ id: 'saved', index: 1, ord: 7 }),
    ])

    expect(groups.map((g) => g.messages[0]!.id)).toEqual(['saved', 'live'])
  })
})
