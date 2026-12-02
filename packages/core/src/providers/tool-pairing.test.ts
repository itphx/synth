/**
 * ADR-155: repair непарных tool-пар перед отправкой истории провайдеру.
 *
 * Регресс — подтверждённый дефект сессии `mx5wxqhp-1-wxc6abuu`: три вызова
 * `task` в одном assistant-сообщении, inline авто-resume записал три
 * `user`-сообщения итога **до** tool-результатов, и DeepSeek отвечал
 * `400 invalid_request_error: "An assistant message with 'tool_calls' must be
 * followed by tool messages responding to each 'tool_call_id'"`.
 */
import { describe, it, expect } from 'vitest';
import type { LLMMessage } from './base.js';
import { repairToolPairing } from './tool-pairing.js';

const USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function base(overrides: Partial<LLMMessage> & Pick<LLMMessage, 'role'>): LLMMessage {
  return {
    id: `${overrides.role}-${Math.random().toString(36).slice(2, 8)}`,
    content: '',
    usage: { ...USAGE },
    disabled: false,
    pinned: false,
    branchId: 'b1',
    ...overrides,
  };
}

/** assistant с tool_use: ids вызовов в порядке `toolUse`. */
function assistant(callIds: string[], content = ''): LLMMessage {
  return base({
    role: 'assistant',
    content,
    toolUse: callIds.map((id) => ({ id, type: 'function', function: { name: 'task', arguments: '{}' } })),
  });
}

/** tool-результат вызова. */
function tool(callId: string, content = 'ok'): LLMMessage {
  return base({ role: 'tool', toolCallId: callId, content });
}

function user(content: string): LLMMessage {
  return base({ role: 'user', content });
}

/** Краткая подпись сообщения для проверок порядка. */
function label(message: LLMMessage): string {
  if (message.role === 'tool') return `tool:${message.toolCallId}`;
  if (message.role === 'assistant' && message.toolUse) {
    return `assistant:${message.toolUse.map((call) => String(call.id)).join(',')}`;
  }
  return `${message.role}:${message.content}`;
}

describe('repairToolPairing', () => {
  it('регресс: assistant(tool_calls ×3) → user ×3 → tool ×3 даёт assistant → tool ×3 → user ×3', () => {
    const input: LLMMessage[] = [
      assistant(['a', 'b', 'c']),
      user('итог возобновления 1'),
      user('итог возобновления 2'),
      user('итог возобновления 3'),
      tool('a', 'результат a'),
      tool('b', 'результат b'),
      tool('c', 'результат c'),
    ];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.repaired).toBe(true);
    expect(repair.synthetic).toBe(0);
    expect(repair.droppedToolResults).toBe(0);
    expect(repair.movedInterleaved).toBe(3);
    expect(messages.map(label)).toEqual([
      'assistant:a,b,c',
      'tool:a',
      'tool:b',
      'tool:c',
      'user:итог возобновления 1',
      'user:итог возобновления 2',
      'user:итог возобновления 3',
    ]);
    // Все id на месте и результаты — свои (не перепутаны по порядку).
    expect(messages[1]!.content).toBe('результат a');
    expect(messages[2]!.content).toBe('результат b');
    expect(messages[3]!.content).toBe('результат c');
  });

  it('вход не мутируется: исходный массив и сообщения остаются прежними', () => {
    const input: LLMMessage[] = [
      assistant(['a']),
      user('между'),
      tool('a'),
    ];
    const snapshot = input.map(label);

    repairToolPairing(input);

    expect(input.map(label)).toEqual(snapshot);
  });

  it('отсутствующий результат → синтетический tool-результат с tool.result_lost', () => {
    const input: LLMMessage[] = [assistant(['a', 'b']), tool('a', 'результат a')];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.repaired).toBe(true);
    expect(repair.synthetic).toBe(1);
    expect(messages.map(label)).toEqual(['assistant:a,b', 'tool:a', 'tool:b']);
    const synthetic = messages[2]!;
    expect(synthetic.role).toBe('tool');
    expect(synthetic.toolCallId).toBe('b');
    expect(synthetic.content).toContain('interrupted');
    expect(synthetic.usage).toEqual(USAGE);
    expect(synthetic.disabled).toBe(false);
  });

  it('дубликат результата отбрасывается (считается в droppedToolResults)', () => {
    const input: LLMMessage[] = [
      assistant(['a']),
      tool('a', 'первый'),
      tool('a', 'второй'),
    ];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.repaired).toBe(true);
    expect(repair.droppedToolResults).toBe(1);
    expect(repair.synthetic).toBe(0);
    expect(messages.map(label)).toEqual(['assistant:a', 'tool:a']);
    expect(messages[1]!.content).toBe('первый');
  });

  it('валидная история возвращается без изменений (repaired: false, метрики по нулям)', () => {
    const input: LLMMessage[] = [
      user('привет'),
      assistant(['a', 'b']),
      tool('a'),
      tool('b'),
      assistant([], 'готово'),
      user('спасибо'),
    ];

    const { messages, repair } = repairToolPairing(input);

    expect(repair).toEqual({
      repaired: false,
      movedInterleaved: 0,
      synthetic: 0,
      droppedToolResults: 0,
    });
    // Ничего не копируется: тот же массив (вход не mutated).
    expect(messages).toBe(input);
  });

  it('два assistant-блока подряд: первый получает синтетический результат, второй — свой', () => {
    const input: LLMMessage[] = [
      assistant(['a']),
      assistant(['b']),
      tool('b', 'результат b'),
    ];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.synthetic).toBe(1);
    expect(messages.map(label)).toEqual(['assistant:a', 'tool:a', 'assistant:b', 'tool:b']);
    expect(messages[1]!.content).toContain('interrupted');
    expect(messages[3]!.content).toBe('результат b');
  });

  it('осиротевший tool без вызова отброшен (провайдер не получит `tool` без пары)', () => {
    const input: LLMMessage[] = [
      user('привет'),
      tool('ghost', 'результат без вызова'),
      assistant(['a']),
      tool('a'),
    ];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.repaired).toBe(true);
    expect(repair.droppedToolResults).toBe(1);
    expect(messages.map(label)).toEqual(['user:привет', 'assistant:a', 'tool:a']);
  });

  it('tool с чужим id внутри промежутка отбрасывается (на проводе он невалиден)', () => {
    const input: LLMMessage[] = [
      assistant(['a']),
      tool('other', 'результат другого вызова'),
      tool('a', 'результат a'),
    ];

    const { messages, repair } = repairToolPairing(input);

    // `other` не относится к текущему assistant-блоку: сразу после `assistant(['a'])`
    // провайдер отверг бы запрос целиком, поэтому результат отброшен (в хранилище
    // сообщение остаётся — слой правит только payload запроса).
    expect(messages.map(label)).toEqual(['assistant:a', 'tool:a']);
    expect(repair.droppedToolResults).toBe(1);
  });

  it('пустая история и история без tool-пар — без изменений', () => {
    expect(repairToolPairing([]).repair.repaired).toBe(false);
    const plain: LLMMessage[] = [user('a'), base({ role: 'assistant', content: 'b' })];
    const { messages, repair } = repairToolPairing(plain);
    expect(repair.repaired).toBe(false);
    expect(messages).toBe(plain);
  });

  it('идемпотентность: повторный ремонт починенной истории ничего не меняет', () => {
    const input: LLMMessage[] = [
      assistant(['a', 'b']),
      user('между'),
      tool('a'),
    ];

    const first = repairToolPairing(input);
    const second = repairToolPairing(first.messages);

    expect(second.repair.repaired).toBe(false);
    expect(second.messages).toBe(first.messages);
  });

  it('вызов без строкового id не участвует в парах и не роняет ремонт', () => {
    const withoutId: LLMMessage = base({
      role: 'assistant',
      toolUse: [{ type: 'function', function: { name: 'task', arguments: '{}' } }],
    });
    const input: LLMMessage[] = [withoutId, user('привет')];

    const { messages, repair } = repairToolPairing(input);

    expect(repair.repaired).toBe(false);
    expect(messages).toBe(input);
  });
});
