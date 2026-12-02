/**
 * ADR-155 п. 9: чистка «серединных» разрывов tool-пар — **чистая функция**.
 *
 * Обоснование решения (в шапке `tool-pairs.ts`): порядок сообщений не меняется и
 * `ord` не перенумеровывается. Разрыв лечится сменой роли/типа (служебная запись
 * внутри батча, осиротевший/дублирующий `tool` → `role: INFO`, который полностью
 * исключается из LLM-истории) и дописыванием tombstone'а в **хвост**.
 *
 * Здесь проверяются правила и границы: инцидентная форма, настоящая реплика
 * человека (нефиксируемо), хвостовой и срединный разрывы, осиротевшие
 * результаты, дубликаты, валидная история и идемпотентность.
 */
import { describe, it, expect } from 'vitest';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import { repairMessagesToolPairs } from './tool-pairs.js';
import { t as sm } from '../engine/system-messages.js';

/** `user`-сообщение (обычная реплика человека). */
function userText(content: string, metadata?: Record<string, unknown>): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...(metadata ? { metadata } : {}),
  };
}

/** Служебная запись в истории (`role: user` + маркер типа — как `subagent_resumed_result`). */
function serviceRecord(content: string, type: string): Message {
  return userText(content, { type });
}

/** `assistant` с вызовами инструментов (`task`). */
function assistantWithCalls(...ids: string[]): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [],
    content: '',
    toolCalls: ids.map((id) => ({
      id,
      type: 'function',
      function: { name: 'task', arguments: '{}' },
    })),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

/** `assistant` с текстом и без вызовов (граница батча). */
function assistantText(content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

/** `tool`-результат вызова (`callId` не задан — результат без адреса). */
function toolResult(callId?: string): Message {
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('ok')],
    content: 'ok',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...(callId === undefined ? {} : { toolCallId: callId }),
  };
}

/** Проставить `ord`/`seq` по порядку — как это сделал бы порт хранения. */
function withOrdering(messages: Message[]): Message[] {
  return messages.map((message, index) => ({ ...message, seq: index + 1, ord: 100 + index }));
}

describe('repairMessagesToolPairs — чистка разрывов tool-пар (ADR-155 п. 9)', () => {
  it('инцидент mx5wxqhp: служебная запись внутри батча понижается, порядок и `ord` прежние', () => {
    const history = withOrdering([
      userText('нагрузочный тест'),
      assistantWithCalls('call_00', 'call_01', 'call_02'),
      serviceRecord('<task_result>…</task_result>', 'subagent_resumed_result'),
      toolResult('call_00'),
      toolResult('call_01'),
      toolResult('call_02'),
    ]);
    const orderBefore = history.map((message) => message.id);
    const ordBefore = history.map((message) => message.ord);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(true);
    // Порядок и `ord` не тронуты — решение владельца.
    expect(result.messages.map((message) => message.id)).toEqual(orderBefore);
    expect(result.messages.map((message) => message.ord)).toEqual(ordBefore);
    // Служебная запись стала `INFO` с машинной пометкой причины; контент цел.
    const demoted = result.messages[2]!;
    expect(demoted.role).toBe(MessageRole.INFO);
    expect(demoted.metadata?.repair).toBe('interleaved');
    expect(demoted.content).toBe('<task_result>…</task_result>');
    expect(result.stats).toEqual({
      demotedInterleaved: 1,
      demotedOrphans: 0,
      demotedDuplicates: 0,
      appendedTombstones: 0,
      unfixable: 0,
    });
    // Вход не мутирован: функция чистая.
    expect(history[2]!.role).toBe(MessageRole.USER);
  });

  it('настоящая реплика человека внутри батча — нефиксируемо, ничего не тронуто', () => {
    const history = withOrdering([
      assistantWithCalls('call_00'),
      userText('а что там с результатом?'),
      toolResult('call_00'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(false);
    // Тот же массив: менять нечего (переставлять запрещено, понижать человека нельзя).
    expect(result.messages).toBe(history);
    expect(result.messages[1]!.role).toBe(MessageRole.USER);
    expect(result.stats.unfixable).toBe(1);
    expect(result.stats.demotedInterleaved).toBe(0);
  });

  it('хвостовой незакрытый вызов — tombstone дописан в конец истории', () => {
    const history = withOrdering([
      userText('go'),
      assistantWithCalls('call_00', 'call_01'),
      toolResult('call_00'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(4);
    const tombstone = result.messages[3]!;
    expect(tombstone.role).toBe(MessageRole.TOOL);
    expect(tombstone.toolCallId).toBe('call_01');
    // Форма — паритет с `turn-repair`/`stop-record` (один текст и маркеры).
    expect(tombstone.content).toBe(sm('tool.result_lost'));
    expect(tombstone.metadata).toEqual({
      type: 'tool_result',
      tool_chain: true,
      repair: 'lost',
    });
    expect(tombstone.author).toBeUndefined();
    expect(result.stats.appendedTombstones).toBe(1);
    // Прежние записи не сдвинуты.
    expect(result.messages.slice(0, 3).map((message) => message.id))
      .toEqual(history.map((message) => message.id));
    expect(result.messages.slice(0, 3).map((message) => message.ord))
      .toEqual(history.map((message) => message.ord));
  });

  it('разрыв посреди истории (блок не хвостовой) — нефиксируемо', () => {
    const history = withOrdering([
      assistantWithCalls('call_00', 'call_01'),
      toolResult('call_00'),
      assistantText('продолжаю'),
      userText('дальше'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(false);
    expect(result.stats.unfixable).toBe(1);
    expect(result.stats.appendedTombstones).toBe(0);
  });

  it('разрыв в хвосте, но после блока уже есть история — тоже нефиксируемо', () => {
    const history = withOrdering([assistantWithCalls('call_00'), userText('после')]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(false);
    expect(result.stats.unfixable).toBe(1);
    expect(result.stats.appendedTombstones).toBe(0);
  });

  it('осиротевший `tool` и `tool` без `toolCallId` → INFO с причиной `orphaned`', () => {
    const history = withOrdering([
      toolResult('чужой'),
      assistantWithCalls('call_00'),
      toolResult(),
      toolResult('call_00'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(true);
    expect(result.messages[0]!.role).toBe(MessageRole.INFO);
    expect(result.messages[0]!.metadata?.repair).toBe('orphaned');
    expect(result.messages[2]!.role).toBe(MessageRole.INFO);
    expect(result.messages[2]!.metadata?.repair).toBe('orphaned');
    // Пара закрыта своим результатом — он остаётся `tool`.
    expect(result.messages[3]!.role).toBe(MessageRole.TOOL);
    expect(result.stats.demotedOrphans).toBe(2);
    expect(result.stats.unfixable).toBe(0);
  });

  it('дубликат результата на один `tool_call_id` → INFO с причиной `duplicate`', () => {
    const history = withOrdering([
      assistantWithCalls('call_00'),
      toolResult('call_00'),
      toolResult('call_00'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(true);
    expect(result.messages[1]!.role).toBe(MessageRole.TOOL);
    expect(result.messages[2]!.role).toBe(MessageRole.INFO);
    expect(result.messages[2]!.metadata?.repair).toBe('duplicate');
    expect(result.stats.demotedDuplicates).toBe(1);
  });

  it('валидная история → changed:false, тот же массив, счётчики нулевые', () => {
    const history = withOrdering([
      userText('go'),
      assistantWithCalls('call_00', 'call_01'),
      toolResult('call_00'),
      toolResult('call_01'),
      userText('спасибо'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(false);
    expect(result.messages).toBe(history);
    expect(result.stats).toEqual({
      demotedInterleaved: 0,
      demotedOrphans: 0,
      demotedDuplicates: 0,
      appendedTombstones: 0,
      unfixable: 0,
    });
  });

  it('идемпотентность: повторный прогон по результату ничего не меняет', () => {
    const history = withOrdering([
      userText('нагрузочный тест'),
      assistantWithCalls('call_00', 'call_01'),
      serviceRecord('resumed', 'subagent_resumed_result'),
      toolResult('call_00'),
    ]);

    const first = repairMessagesToolPairs(history);
    expect(first.changed).toBe(true);
    expect(first.stats.demotedInterleaved).toBe(1);
    expect(first.stats.appendedTombstones).toBe(1);

    const second = repairMessagesToolPairs(first.messages);
    expect(second.changed).toBe(false);
    expect(second.messages).toBe(first.messages);
    expect(second.stats).toEqual({
      demotedInterleaved: 0,
      demotedOrphans: 0,
      demotedDuplicates: 0,
      appendedTombstones: 0,
      unfixable: 0,
    });
  });

  it('батч уже закрыт результатами — записи после него не считаются «внутри»', () => {
    // Человек написал уже после закрытия батча: это обычная история, не разрыв.
    const history = withOrdering([
      assistantWithCalls('call_00'),
      toolResult('call_00'),
      userText('дальше'),
    ]);

    const result = repairMessagesToolPairs(history);

    expect(result.changed).toBe(false);
    expect(result.messages).toBe(history);
    expect(result.stats.unfixable).toBe(0);
  });
});
