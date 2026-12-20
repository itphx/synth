/**
 * Модель якорей минимапа (`useChatAnchors`): промпты — реплики людей, ответы —
 * блоки с assistant-сегментом; вес — сумма длин текста, превью — первая строка,
 * статус — по последнему assistant-сообщению группы, кап — последние 300.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

import { userColor } from '@/lib/utils'
import { groupMessagesByTurn, type MessageGroup } from '../messageGroups'
import type { ActiveTurn, MessageData } from '@/stores/chatStore'
import {
  MAX_CHAT_ANCHORS,
  useChatAnchors,
  type ChatAnchorsResult,
} from './useChatAnchors'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T00:00:00Z',
    ...partial,
  }
}

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function renderAnchors(
  groups: MessageGroup[],
  turn?: ActiveTurn | null,
): Promise<{ current: () => ChatAnchorsResult; rerender: (g: MessageGroup[], t?: ActiveTurn | null) => Promise<void> }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  const holder: { current: ChatAnchorsResult | null } = { current: null }
  function Harness({ g, t }: { g: MessageGroup[]; t?: ActiveTurn | null }) {
    holder.current = useChatAnchors(g, t)
    return null
  }
  await act(async () => {
    root.render(React.createElement(Harness, { g: groups, t: turn }))
  })
  return {
    current: () => holder.current as ChatAnchorsResult,
    rerender: async (g, t) => {
      await act(async () => {
        root.render(React.createElement(Harness, { g, t }))
      })
    },
  }
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  document.body.innerHTML = ''
})

describe('useChatAnchors', () => {
  it('промпты — только человеческие реплики; служебные user-сообщения не попадают', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: 'Привет', author: 'alice' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'Здравствуйте' }),
      msg({
        id: 'n1',
        index: 2,
        ord: 3,
        role: 'user',
        content: 'Фоновый процесс завершён',
        metadata: { type: 'background_run_result' },
      }),
      msg({
        id: 'n2',
        index: 3,
        ord: 4,
        role: 'user',
        content: 'Таймер сработал',
        metadata: { type: 'timer_fired' },
      }),
      msg({
        id: 'n3',
        index: 4,
        ord: 5,
        role: 'user',
        content: 'Вложение тула',
        metadata: { source: 'tool-attachment' },
      }),
      // ADR-150: durable-запись причины остановки — служебная (не промпт).
      msg({
        id: 'n4',
        index: 5,
        ord: 6,
        role: 'user',
        content: '<execution_stopped reason="provider_error">…</execution_stopped>',
        author: 'System',
        metadata: { type: 'execution_stopped' },
      }),
      msg({ id: 'u2', index: 6, ord: 7, role: 'user', content: 'Второй вопрос', author: 'bob' }),
    ])

    const { current } = await renderAnchors(groups)
    const { prompts, answers } = current()

    expect(prompts.map((a) => a.preview)).toEqual(['Привет', 'Второй вопрос'])
    expect(prompts.map((a) => a.author)).toEqual(['alice', 'bob'])
    expect(prompts.map((a) => a.color)).toEqual([userColor('alice'), userColor('bob')])
    expect(answers).toHaveLength(1)
    expect(answers[0]!.preview).toBe('Здравствуйте')
  })

  it('ответы — группы с assistant-сегментом; системная команда (metadata.command) исключена', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: 'вопрос' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'ответ' }),
      msg({
        id: 'c1',
        index: 2,
        ord: 3,
        role: 'assistant',
        content: 'вывод команды',
        metadata: { command: true },
      }),
    ])

    const { current } = await renderAnchors(groups)
    const { answers } = current()

    expect(answers).toHaveLength(1)
    expect(answers[0]!.messageId).toBe('a1')
    expect(answers[0]!.kind).toBe('answer')
  })

  it('вес — сумма длин content блока (мин. 1), превью — первая непустая строка ≤160', async () => {
    const longLine = 'x'.repeat(300)
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: '\n\n   первая   строка   \nвторая' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'abc' }),
      msg({ id: 'a2', index: 2, ord: 3, role: 'assistant', turn_id: 't1', content: 'defgh' }),
      msg({ id: 'u2', index: 3, ord: 4, role: 'user', content: longLine }),
      msg({ id: 'u3', index: 4, ord: 5, role: 'user', content: '' }),
    ])

    const { current } = await renderAnchors(groups)
    const { prompts, answers } = current()

    expect(prompts[0]!.preview).toBe('первая строка')
    // Текст для тултипа — сообщение целиком, пробелы схлопнуты.
    expect(prompts[0]!.text).toBe('первая строка вторая')
    expect(prompts[0]!.weight).toBe('\n\n   первая   строка   \nвторая'.length)
    expect(prompts[1]!.preview).toHaveLength(160)
    // Пустой контент — вес всё равно минимум 1.
    expect(prompts[2]!.weight).toBe(1)
    // Ретраи/продолжения склеены в один блок: вес — сумма обоих сегментов.
    expect(answers).toHaveLength(1)
    expect(answers[0]!.weight).toBe('abc'.length + 'defgh'.length)
    // Текст ответа для тултипа — последнее assistant-сообщение блока.
    expect(answers[0]!.text).toBe('defgh')
    // Цель ответа — последний шаг блока (скролл на его начало + подсветка).
    expect(answers[0]!.messageId).toBe('a2')
  })

  it('отключённые (исключённые из контекста) якоря помечаются disabled', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: 'выключенный промпт', disabled: true }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'ответ', disabled: true }),
      msg({ id: 'u2', index: 2, ord: 3, role: 'user', content: 'живой промпт' }),
      msg({
        id: 'a2',
        index: 3,
        ord: 4,
        role: 'assistant',
        turn_id: 't2',
        content: 'ошибочный ответ',
        metadata: { status: 'error' },
      }),
    ])

    const { current } = await renderAnchors(groups)
    const { prompts, answers } = current()
    expect(prompts[0]!.disabled).toBe(true)
    expect(prompts[1]!.disabled).toBeUndefined()
    expect(answers[0]!.disabled).toBe(true)
    // error-ответ (исключён из контекста) — тоже зачёркнут
    expect(answers[1]!.disabled).toBe(true)
  })

  it('статус ответа — по последнему assistant-сообщению группы', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: '1' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'ошибка', status: 'error' }),
      msg({ id: 'u2', index: 2, ord: 3, role: 'user', content: '2' }),
      msg({ id: 'a2', index: 3, ord: 4, role: 'assistant', turn_id: 't2', content: 'стоп', status: 'cancelled' }),
      msg({ id: 'u3', index: 4, ord: 5, role: 'user', content: '3' }),
      msg({
        id: 'a3',
        index: 5,
        ord: 6,
        role: 'assistant',
        turn_id: 't3',
        content: 'лимит',
        status: 'completed',
        metadata: { status: 'limit' },
      }),
      msg({ id: 'u4', index: 6, ord: 7, role: 'user', content: '4' }),
      msg({
        id: 'a4',
        index: 7,
        ord: 8,
        role: 'assistant',
        turn_id: 't4',
        content: 'лимит вывода',
        status: 'error',
        metadata: { status: 'error', i18n: { key: 'session.output_limit' } },
      }),
      msg({ id: 'u5', index: 8, ord: 9, role: 'user', content: '5' }),
      msg({ id: 'a5', index: 9, ord: 10, role: 'assistant', turn_id: 't5', content: 'идёт', status: 'streaming' }),
      msg({ id: 'u6', index: 10, ord: 11, role: 'user', content: '6' }),
      msg({ id: 'a6', index: 11, ord: 12, role: 'assistant', turn_id: 't6', content: 'обычный', status: 'completed' }),
    ])

    const { current } = await renderAnchors(groups)
    const { answers } = current()

    expect(answers.map((a) => a.status)).toEqual([
      'error',
      'stopped',
      'limit',
      'limit',
      'streaming',
      null,
    ])
  })

  it('кап 300: берутся последние 300 якорей, флаг truncated', async () => {
    const messages: MessageData[] = []
    for (let i = 0; i < MAX_CHAT_ANCHORS + 5; i++) {
      messages.push(msg({ id: `u${i}`, index: i, ord: i + 1, role: 'user', content: `prompt ${i}` }))
    }
    const groups = groupMessagesByTurn(messages)

    const { current } = await renderAnchors(groups)
    const result = current()

    expect(result.prompts).toHaveLength(MAX_CHAT_ANCHORS)
    expect(result.prompts[0]!.preview).toBe('prompt 5')
    expect(result.prompts[result.prompts.length - 1]!.preview).toBe(`prompt ${MAX_CHAT_ANCHORS + 4}`)
    expect(result.promptsTruncated).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.answers).toHaveLength(0)
  })

  it('мемоизация: тот же массив групп — тот же результат', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: 'вопрос' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'ответ' }),
    ])

    const { current, rerender } = await renderAnchors(groups)
    const first = current()
    await rerender(groups)
    expect(current()).toBe(first)
  })

  it('agentRole/model ответа — из сообщения, фоллбек — из активного хода', async () => {
    const groups = groupMessagesByTurn([
      msg({ id: 'u1', index: 0, ord: 1, role: 'user', content: 'вопрос' }),
      msg({ id: 'a1', index: 1, ord: 2, role: 'assistant', turn_id: 't1', content: 'ответ' }),
    ])
    const turn: ActiveTurn = { turnId: 't1', status: 'streaming', agentRole: 'fixer', model: 'gpt-x' }

    const { current } = await renderAnchors(groups, turn)
    const { answers } = current()

    expect(answers[0]!.agentRole).toBe('fixer')
    expect(answers[0]!.model).toBe('gpt-x')
  })
})
