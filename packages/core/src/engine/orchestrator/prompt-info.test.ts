/**
 * ADR-095 (шаг 6a): собственные тесты модуля диагностики промпта.
 *
 * Проверяются контракты, а не реализация:
 *  - `sessionMessagesToLlm` — инвариант «нет осиротевших tool-сообщений»
 *    (ADR-070 §2.8/ADR-041): tool-результат валиден только после своего вызова
 *    в этой же выдаче, иначе уходит user-текстом с атрибуцией;
 *  - state-сообщения (`role: system`) → синтетический user `<system-state>`;
 *  - `buildPromptHistoryInfo` — read-only слой истории (зеркало отправки);
 *  - `lastPromptMeta` — promptMeta последнего ответа активного агента;
 *  - `instructionsMemoKey` — все входы резолва инструкций в ключе мемоизации.
 */

import { describe, it, expect } from 'vitest';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, PromptMeta, Session } from '@itphx/synth-shared';
import {
  sessionMessagesToLlm,
  buildPromptHistoryInfo,
  lastPromptMeta,
  instructionsMemoKey,
} from './prompt-info.js';
import { wrapStateContent } from '../context/state-messages.js';
import { DEFAULT_CHARS_PER_TOKEN } from '../context/token-ratio.js';

function msg(partial: Partial<Message> & { role: MessageRole; content: string }): Message {
  return {
    id: generateId(),
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(partial.content)],
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...partial,
  };
}

function assistantWithTool(content: string, toolCallId: string, agentRole?: string): Message {
  return msg({
    role: MessageRole.ASSISTANT,
    content,
    ...(agentRole ? { agentRole } : {}),
    toolCalls: [
      { id: toolCallId, type: 'function', function: { name: 'read_file', arguments: '{}' } },
    ],
  });
}

function makeSession(messages: Message[], extra: Partial<Session> = {}): Session {
  return {
    id: 's1',
    sessionOrigin: 'user',
    messages,
    pendingMessages: [],
    status: {},
    settings: {},
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    createdAt: nowISO(),
    updatedAt: nowISO(),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    ...extra,
  } as Session;
}

describe('sessionMessagesToLlm — фильтрация и инвариант tool-chain', () => {
  it('ADR-126: user-directed новее триггера не уходит в текущий ход, старше — уходит', () => {
    const older = msg({
      role: MessageRole.USER,
      content: '@bob ранее',
      ord: 1,
      metadata: { userDirected: true },
    });
    const trigger = msg({ role: MessageRole.USER, content: 'сделай X', ord: 2 });
    const newer = msg({
      role: MessageRole.USER,
      content: '@alice проверь',
      ord: 3,
      metadata: { userDirected: true },
    });

    const llm = sessionMessagesToLlm([older, trigger, newer], undefined, 'user', undefined, {
      trigger,
    });
    const text = llm.map((message) => message.content).join('\n');
    expect(text).toContain('@bob ранее');
    expect(text).toContain('сделай X');
    expect(text).not.toContain('@alice проверь');
  });

  it('disabled/hidden/INFO не уходят в LLM', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'видно', author: 'user' }),
      msg({ role: MessageRole.USER, content: 'скрыто', disabled: true }),
      msg({ role: MessageRole.USER, content: 'hidden', hidden: true }),
      msg({ role: MessageRole.INFO, content: 'info' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm.map((m) => m.content)).toEqual(['видно']);
  });

  it('assistant с metadata.status=error не является частью диалога (ADR-041)', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'вопрос', author: 'user' }),
      msg({
        role: MessageRole.ASSISTANT,
        content: 'Timeout or connection drop',
        agentRole: 'fixer',
        metadata: { status: 'error' },
      }),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ', agentRole: 'fixer' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm.map((m) => m.content)).toEqual(['вопрос', 'ответ']);
  });

  it('state-сообщение (role system) → user с обёрткой <system-state> и без атрибуции', () => {
    const messages = [
      msg({
        role: MessageRole.SYSTEM,
        content: '[MODE] act',
        metadata: { type: 'mode_change', state: true },
      }),
      msg({ role: MessageRole.SYSTEM, content: 'без type', metadata: { state: true } }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm[0]).toMatchObject({ role: 'user', content: wrapStateContent('mode_change', '[MODE] act') });
    expect(llm[1]!.content).toBe(wrapStateContent('state', 'без type'));
    expect(llm[1]!.content).not.toContain('[anonymous]');
  });

  it('assistant(toolCalls) → assistant+toolUse, парный tool → role tool с toolCallId', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      assistantWithTool('', 'call_1', 'fixer'),
      msg({ role: MessageRole.TOOL, content: 'результат', toolCallId: 'call_1', agentRole: 'fixer' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm[1]!.role).toBe('assistant');
    expect(llm[1]!.toolUse).toHaveLength(1);
    expect(llm[2]).toMatchObject({ role: MessageRole.TOOL, toolCallId: 'call_1', content: 'результат' });
  });

  it('внутренний index tool_calls не попадает в историю LLM (служебный ключ сборки стрима)', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      msg({
        role: MessageRole.ASSISTANT,
        content: '',
        agentRole: 'fixer',
        toolCalls: [
          { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      }),
      msg({ role: MessageRole.TOOL, content: 'результат', toolCallId: 'call_1', agentRole: 'fixer' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    const toolUse = llm[1]!.toolUse!;
    expect(toolUse).toHaveLength(1);
    expect(toolUse[0]).not.toHaveProperty('index');
    expect(toolUse[0]).toMatchObject({ id: 'call_1', type: 'function' });
  });

  it('осиротевший tool (нет вызова выше) уходит user-текстом с атрибуцией', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      msg({ role: MessageRole.TOOL, content: 'осиротевший', toolCallId: 'call_x', agentRole: 'fixer' }),
      msg({ role: MessageRole.TOOL, content: 'без toolCallId' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm[1]).toMatchObject({ role: 'user', content: '[fixer]: осиротевший' });
    expect(llm[1]!.toolCallId).toBeUndefined();
    expect(llm[2]).toMatchObject({ role: 'user', content: '[anonymous]: без toolCallId' });
  });

  it('disabled-assistant не регистрирует свои toolCallId — его tool-результат не становится парным', () => {
    const messages = [
      assistantWithTool('', 'call_1', 'fixer'),
      msg({ role: MessageRole.TOOL, content: 'результат', toolCallId: 'call_1', agentRole: 'fixer' }),
    ];
    messages[0]!.disabled = true;

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm).toHaveLength(1);
    expect(llm[0]!.role).toBe('user');
    expect(llm[0]!.toolCallId).toBeUndefined();
  });

  it('assistant с toolCalls чужого агента сохраняет toolUse и получает префикс атрибуции только при непустом content', () => {
    const messages = [
      assistantWithTool('текст чужого агента', 'call_1', 'researcher'),
      msg({ role: MessageRole.TOOL, content: 'ok', toolCallId: 'call_1', agentRole: 'researcher' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm[0]).toMatchObject({
      role: 'assistant',
      content: '[researcher]: текст чужого агента',
    });
    expect(llm[0]!.toolUse).toHaveLength(1);
    // tool-результат остаётся парным, несмотря на «чужой» assistant
    expect(llm[1]).toMatchObject({ role: MessageRole.TOOL, toolCallId: 'call_1' });
  });

  it('пустой content у чужого assistant с toolCalls — без префикса атрибуции', () => {
    const llm = sessionMessagesToLlm([assistantWithTool('', 'call_1', 'researcher')], 'fixer', 'user');
    expect(llm[0]!.content).toBe('');
  });

  it('reasoning прокидывается только для своего assistant', () => {
    const messages = [
      msg({ role: MessageRole.ASSISTANT, content: 'свой', agentRole: 'fixer', reasoning: 'r-own' }),
      msg({ role: MessageRole.ASSISTANT, content: 'чужой', agentRole: 'researcher', reasoning: 'r-foreign' }),
      msg({ role: MessageRole.ASSISTANT, content: 'легаси без agentRole', reasoning: 'r-legacy' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm[0]!.reasoning).toBe('r-own');
    expect(llm[1]!.reasoning).toBeUndefined();
    // пустой agentRole = «своё» (легаси/сабагент) — иначе такие assistant порождали бы сирот
    expect(llm[2]!.reasoning).toBe('r-legacy');
    expect(llm[2]!.role).toBe('assistant');
  });

  it('чужой user (другой автор) → user с атрибуцией; свой user — без', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'мой', author: 'user' }),
      msg({ role: MessageRole.USER, content: 'чужой', author: 'telegram' }),
      msg({ role: MessageRole.USER, content: 'чужой-агент', author: 'x', agentRole: 'researcher' }),
      msg({ role: MessageRole.USER, content: 'без автора' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');
    expect(llm.map((m) => m.content)).toEqual([
      'мой',
      '{telegram}: чужой',
      '[researcher]: чужой-агент',
      '[anonymous]: без автора',
    ]);
  });
});

describe('ADR-155 п. 8: ремонт tool-пар на маппинге истории', () => {
  /** tool-результат как `Message` истории. */
  function toolResult(content: string, toolCallId: string): Message {
    return msg({ role: MessageRole.TOOL, content, toolCallId, agentRole: 'fixer' });
  }

  it('вклинившийся user между assistant(toolCalls) и результатом → assistant → tool → user', () => {
    // Реальная форма инцидента ADR-155: авто-возобновление ребёнка записало
    // user-сообщение в открытый батч родителя.
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      assistantWithTool('', 'call_1', 'fixer'),
      msg({ role: MessageRole.USER, content: 'subagent_resumed_result', author: 'system' }),
      toolResult('результат', 'call_1'),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');

    expect(llm.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(llm[1]!.toolUse).toHaveLength(1);
    expect(llm[2]).toMatchObject({ role: 'tool', toolCallId: 'call_1', content: 'результат' });
    // Вклинившееся сообщение не потеряно — оно уходит после блока вызова.
    expect(llm[3]!.content).toContain('subagent_resumed_result');
  });

  it('незакрытый вызов получает tombstone-результат (пара не остаётся разорванной)', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      assistantWithTool('', 'call_1', 'fixer'),
      msg({ role: MessageRole.USER, content: 'новое сообщение человека', author: 'user' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');

    expect(llm.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(llm[2]!.toolCallId).toBe('call_1');
    // Системные тексты ядра в LLM-канал — английские (`tool.result_lost`).
    expect(llm[2]!.content).toContain('is lost');
  });

  it('валидная история не меняется (ремонт идемпотентен)', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'задача', author: 'user' }),
      assistantWithTool('', 'call_1', 'fixer'),
      toolResult('результат', 'call_1'),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ', agentRole: 'fixer' }),
    ];

    const llm = sessionMessagesToLlm(messages, 'fixer', 'user');

    expect(llm.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(llm.map((m) => m.content)).toEqual(['задача', '', 'результат', 'ответ']);
  });
});

describe('ADR-126 §2 (addendum): хвост текущего хода — по ссылке, а не по порядку', () => {
  // `ord` выдаётся при материализации (ADR-118 §2): хвост пишется в историю
  // сразу, триггер — когда начнётся ход, поэтому у хвоста `ord` **меньше**.
  // Принадлежность ходу определяется ссылкой `metadata.userDirectedFor`.
  const makeTail = (content: string, ord: number, forId?: string): Message => msg({
    role: MessageRole.USER,
    content,
    ord,
    metadata: forId === undefined
      ? { userDirected: true }
      : { userDirected: true, userDirectedFor: forId },
  });

  it('(i) хвост со ссылкой на текущий триггер исключён (хотя его ord меньше)', () => {
    const trigger = msg({ role: MessageRole.USER, content: 'сделай X', ord: 2, id: 'trig-1' });
    const tail = makeTail('@alice проверь', 1, 'trig-1');

    const llm = sessionMessagesToLlm([tail, trigger], undefined, 'user', undefined, { trigger });
    const text = llm.map((message) => message.content).join('\n');
    expect(text).toContain('сделай X');
    expect(text).not.toContain('@alice проверь');
  });

  it('(ii) хвост со ссылкой на другой (старый) триггер включён', () => {
    const trigger = msg({ role: MessageRole.USER, content: 'сделай X', ord: 2, id: 'trig-2' });
    // Ссылка на прошлый ход: хвост принадлежит ему, а не текущему — значит для
    // текущего он уже история и в контекст идёт, хотя нумерован позже триггера
    // (прежнее правило по `ord` исключило бы его).
    const tail = makeTail('@alice проверь', 3, 'trig-1');

    const llm = sessionMessagesToLlm([trigger, tail], undefined, 'user', undefined, { trigger });
    const text = llm.map((message) => message.content).join('\n');
    expect(text).toContain('сделай X');
    expect(text).toContain('@alice проверь');
  });

  it('(iii) legacy-хвост без ссылки — прежнее правило «новее триггера»', () => {
    const trigger = msg({ role: MessageRole.USER, content: 'сделай X', ord: 2, id: 'trig-3' });
    const older = makeTail('@bob ранее', 1);
    const newer = makeTail('@alice проверь', 3);

    const llm = sessionMessagesToLlm([older, trigger, newer], undefined, 'user', undefined, { trigger });
    const text = llm.map((message) => message.content).join('\n');
    expect(text).toContain('@bob ранее');
    expect(text).not.toContain('@alice проверь');
  });

  it('(iv) user-directed реплика не выбирается триггером хода по умолчанию', () => {
    // Хвост без ссылки и с большим `ord`: если бы триггером стала сама
    // user-directed реплика, она попала бы в контекст (сравнение с собой — 0).
    const agent = msg({ role: MessageRole.USER, content: 'сделай X', ord: 1, author: 'user' });
    const tail = makeTail('@alice проверь', 2);
    const info = buildPromptHistoryInfo(makeSession([agent, tail], { userId: 'user' }), 'fixer');

    // Триггер по умолчанию — агентская реплика ('сделай X'); хвост новее и не
    // имеет ссылки → исключён legacy-правилом.
    expect(info.messages.count).toBe(1);
  });
});

describe('sessionMessagesToLlm — thinking только своей пары provider+model (ADR-117)', () => {  const ownPair = { provider: 'anthropic', model: 'claude-sonnet-4-5' };

  function assistantWithThinking(extra: Partial<Message> = {}): Message {
    return msg({
      role: MessageRole.ASSISTANT,
      content: 'ответ',
      agentRole: 'fixer',
      reasoning: 'мысль',
      reasoningSignature: 'sig-legacy',
      reasoningRedacted: ['opaque-legacy'],
      parts: [
        makeTextPart('ответ'),
        { id: 'r1', type: 'reasoning', data: 'блок A', metadata: { signature: 'sig-a' } },
      ],
      ...extra,
    });
  }

  const ownPairMessage = () => assistantWithThinking({ ...ownPair });

  it('сообщение той же пары — reasoning и блоки прокидываются', () => {
    const llm = sessionMessagesToLlm([ownPairMessage()], 'fixer', 'user', ownPair);

    expect(llm[0]!.reasoning).toBe('мысль');
    expect(llm[0]!.reasoningSignature).toBe('sig-legacy');
    expect(llm[0]!.reasoningRedacted).toEqual(['opaque-legacy']);
    expect(llm[0]!.reasoningBlocks).toEqual([{ text: 'блок A', signature: 'sig-a' }]);
  });

  it('смена модели у того же агента — thinking не прокидывается, контент остаётся', () => {
    const llm = sessionMessagesToLlm([ownPairMessage()], 'fixer', 'user', {
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    expect(llm[0]!.role).toBe(MessageRole.ASSISTANT);
    expect(llm[0]!.content).toBe('ответ');
    expect(llm[0]!.reasoning).toBeUndefined();
    expect(llm[0]!.reasoningBlocks).toBeUndefined();
    expect(llm[0]!.reasoningSignature).toBeUndefined();
    expect(llm[0]!.reasoningRedacted).toBeUndefined();
  });

  it('смена только провайдера или только модели — thinking не прокидывается', () => {
    const otherProvider = sessionMessagesToLlm([ownPairMessage()], 'fixer', 'user', {
      provider: 'openrouter',
      model: ownPair.model,
    });
    const otherModel = sessionMessagesToLlm([ownPairMessage()], 'fixer', 'user', {
      provider: ownPair.provider,
      model: 'claude-haiku-4-5',
    });

    expect(otherProvider[0]!.reasoningBlocks).toBeUndefined();
    expect(otherModel[0]!.reasoningBlocks).toBeUndefined();
  });

  it('legacy-сообщение без provider/model — блоки сохраняются (совместимость round-trip)', () => {
    const legacy = assistantWithThinking();
    const llm = sessionMessagesToLlm([legacy], 'fixer', 'user', {
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    expect(llm[0]!.reasoning).toBe('мысль');
    expect(llm[0]!.reasoningBlocks).toEqual([{ text: 'блок A', signature: 'sig-a' }]);
  });

  it('неполная пара сообщения (известен только provider) — блоки сохраняются', () => {
    const llm = sessionMessagesToLlm(
      [assistantWithThinking({ provider: 'anthropic' })],
      'fixer',
      'user',
      { provider: 'deepseek', model: 'deepseek-flash' },
    );

    expect(llm[0]!.reasoningBlocks).toBeDefined();
  });

  it('текущая пара не задана — прежнее поведение (блоки есть)', () => {
    const llm = sessionMessagesToLlm([ownPairMessage()], 'fixer', 'user');

    expect(llm[0]!.reasoning).toBe('мысль');
    expect(llm[0]!.reasoningBlocks).toBeDefined();
  });

  it('чужой агент при совпадающей паре — thinking всё равно не прокидывается', () => {
    const foreign = assistantWithThinking({ agentRole: 'researcher', ...ownPair });
    const llm = sessionMessagesToLlm([foreign], 'fixer', 'user', ownPair);

    expect(llm[0]!.reasoning).toBeUndefined();
    expect(llm[0]!.reasoningBlocks).toBeUndefined();
    expect(llm[0]!.reasoningSignature).toBeUndefined();
    expect(llm[0]!.reasoningRedacted).toBeUndefined();
  });

  it('фильтр пары не ломает tool-chain: assistant(toolCalls) чужой модели остаётся парным', () => {
    const assistant = assistantWithTool('', 'call_1', 'fixer');
    assistant.provider = 'anthropic';
    assistant.model = 'claude-sonnet-4-5';
    const tool = msg({
      role: MessageRole.TOOL,
      content: 'результат',
      toolCallId: 'call_1',
      agentRole: 'fixer',
    });

    const llm = sessionMessagesToLlm([assistant, tool], 'fixer', 'user', {
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    expect(llm[0]).toMatchObject({ role: MessageRole.ASSISTANT });
    expect(llm[0]!.toolUse).toHaveLength(1);
    expect(llm[1]).toMatchObject({ role: MessageRole.TOOL, toolCallId: 'call_1' });
  });
});

describe('buildPromptHistoryInfo — read-only слой истории', () => {
  it('messages.count совпадает с реальной отправкой, disabled/hidden/info — в excluded', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'вопрос', author: 'user' }),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ', agentRole: 'fixer' }),
      msg({ role: MessageRole.USER, content: 'off', disabled: true }),
      msg({ role: MessageRole.USER, content: 'hid', hidden: true }),
      msg({ role: MessageRole.INFO, content: 'info' }),
    ];
    const session = makeSession(messages, { userId: 'user' });

    const info = buildPromptHistoryInfo(session, 'fixer');
    const sent = sessionMessagesToLlm(messages, 'fixer', 'user');

    expect(info.messages.count).toBe(sent.length);
    expect(info.excluded).toEqual({ disabled: 1, hidden: 1, info: 1 });
  });

  it('отключённая user-реплика выключает весь свой ход в истории промпта', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'q1', author: 'user' }),
      msg({ role: MessageRole.ASSISTANT, content: 'a1', agentRole: 'fixer' }),
      msg({ role: MessageRole.USER, content: 'q2', author: 'user', disabled: true }),
      msg({
        role: MessageRole.ASSISTANT,
        content: 'a2',
        agentRole: 'fixer',
        toolCalls: [{ id: 't1', function: { name: 'read_file' } }],
      }),
      msg({ role: MessageRole.TOOL, content: 'result', toolCallId: 't1' }),
      msg({ role: MessageRole.USER, content: 'q3', author: 'user' }),
      msg({ role: MessageRole.ASSISTANT, content: 'a3', agentRole: 'fixer' }),
    ];
    const session = makeSession(messages, { userId: 'user' });

    const info = buildPromptHistoryInfo(session, 'fixer');

    // q2 + её assistant + tool-результат.
    expect(info.excluded.disabled).toBe(3);
    expect(info.messages.count).toBe(4);
  });

  it('chars включает content + JSON(toolUse) + reasoning; estTokens — по ratio', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'вопрос', author: 'user' }),
      msg({
        role: MessageRole.ASSISTANT,
        content: 'текст',
        agentRole: 'fixer',
        reasoning: 'мысль',
        toolCalls: [{ id: 'c1', function: { name: 'read_file' } }],
      }),
      // Пара закрыта результатом: иначе ремонт tool-пар (ADR-155 п. 8) добавит
      // tombstone и «съест» смысл замера chars.
      msg({ role: MessageRole.TOOL, content: 'результат', toolCallId: 'c1' }),
    ];
    const session = makeSession(messages, { userId: 'user' });

    const info = buildPromptHistoryInfo(session, 'fixer', DEFAULT_CHARS_PER_TOKEN);
    const expectedChars =
      'вопрос'.length
      + 'текст'.length
      + JSON.stringify([{ id: 'c1', function: { name: 'read_file' } }]).length
      + 'мысль'.length
      + 'результат'.length;

    expect(info.messages.chars).toBe(expectedChars);
    expect(info.messages.estTokens).toBe(Math.ceil(expectedChars / DEFAULT_CHARS_PER_TOKEN));
  });

  it('state-сообщения группируются по type, сортировка — по chars убыв.', () => {
    const messages = [
      msg({ role: MessageRole.SYSTEM, content: 'a', metadata: { type: 'mode_change', state: true } }),
      msg({ role: MessageRole.SYSTEM, content: 'bbbbb', metadata: { type: 'mode_change', state: true } }),
      msg({ role: MessageRole.SYSTEM, content: 'c', metadata: { type: 'todos_updated', state: true } }),
      msg({ role: MessageRole.SYSTEM, content: 'disabled', metadata: { type: 'todos_updated', state: true }, disabled: true }),
    ];
    const session = makeSession(messages);

    const info = buildPromptHistoryInfo(session, 'fixer');
    expect(info.stateMessages.map((s) => s.type)).toEqual(['mode_change', 'todos_updated']);
    expect(info.stateMessages[0]!.count).toBe(2);
    expect(info.stateMessages[1]!.count).toBe(1);
  });

  it('нетекстовые части отправляемых сообщений считаются вложениями', () => {
    const withAttachment = msg({ role: MessageRole.USER, content: '', author: 'user' });
    withAttachment.parts = [
      { id: 'p1', type: 'text', data: null },
      { id: 'p2', type: 'tool_result', data: { a: 1 } },
    ];
    const skipped = msg({ role: MessageRole.USER, content: '', disabled: true });
    skipped.parts = [{ id: 'p3', type: 'tool_result', data: { b: 2 } }];
    const session = makeSession([withAttachment, skipped], { userId: 'user' });

    const info = buildPromptHistoryInfo(session, 'fixer');
    expect(info.attachments.count).toBe(1);
    expect(info.attachments.chars).toBe(JSON.stringify({ a: 1 }).length);
  });

  it('плейсхолдеры секретов ⟦SYNTH_SECRET_N⟧ в отправляемых сообщениях считаются', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'ключ ⟦SYNTH_SECRET_1⟧ и ⟦SYNTH_SECRET_2⟧', author: 'user' }),
      msg({ role: MessageRole.USER, content: 'выключено ⟦SYNTH_SECRET_3⟧', disabled: true }),
    ];
    const session = makeSession(messages, { userId: 'user' });

    const info = buildPromptHistoryInfo(session, 'fixer');
    expect(info.secretPlaceholders).toBe(2);
  });
});

describe('lastPromptMeta', () => {
  const meta = (agentRole?: string): PromptMeta => ({
    ...(agentRole ? { agentRole } : {}),
    generation: 1,
    expected: 'miss',
    cachedTokens: 0,
    validated: true,
  });

  it('возвращает promptMeta последнего ответа; null если их нет', () => {
    const withMeta = msg({ role: MessageRole.ASSISTANT, content: 'a', agentRole: 'fixer', promptMeta: meta('fixer') });
    const session = makeSession([
      msg({ role: MessageRole.USER, content: 'q', author: 'user' }),
      withMeta,
    ]);

    expect(lastPromptMeta(session, 'fixer')).toBe(withMeta.promptMeta);
    expect(lastPromptMeta(session)).toBe(withMeta.promptMeta);
    expect(lastPromptMeta(makeSession([]))).toBeNull();
  });

  it('пропускает promptMeta другого агента, но принимает записи без agentRole', () => {
    const legacy = msg({ role: MessageRole.ASSISTANT, content: 'l', promptMeta: meta() });
    const other = msg({ role: MessageRole.ASSISTANT, content: 'o', promptMeta: meta('researcher') });
    const session = makeSession([legacy, other]);

    // Последняя запись принадлежит другому агенту — она пропускается, берётся предыдущая
    expect(lastPromptMeta(session, 'fixer')).toBe(legacy.promptMeta);
    // Запись без agentRole считается «своей» для любого агента (легаси/сабагент)
    expect(lastPromptMeta(makeSession([legacy, legacy]))).toBe(legacy.promptMeta);
    expect(lastPromptMeta(session, 'researcher')).toBe(other.promptMeta);
    expect(lastPromptMeta(session)).toBe(other.promptMeta);
  });
});

describe('instructionsMemoKey', () => {
  const base = {
    workingDir: '/w',
    contextWindow: 1000,
    model: 'm',
    language: 'ru',
    projectId: 'p1',
    injection: { enabled: true, mode: 'flag' as const },
  };

  it('детерминирован и нормализует отсутствующий projectId в пустую строку', () => {
    expect(instructionsMemoKey(base)).toBe(instructionsMemoKey({ ...base }));
    const withoutProject = {
      workingDir: base.workingDir,
      contextWindow: base.contextWindow,
      model: base.model,
      language: base.language,
      injection: base.injection,
    };
    expect(instructionsMemoKey(withoutProject)).toBe(
      instructionsMemoKey({ ...base, projectId: undefined }),
    );
  });

  it('изменение любого входа меняет ключ', () => {
    const key = instructionsMemoKey(base);
    const variants = [
      { ...base, workingDir: '/other' },
      { ...base, contextWindow: 2000 },
      { ...base, model: 'm2' },
      { ...base, language: 'en' },
      { ...base, projectId: 'p2' },
      { ...base, injection: { enabled: false, mode: 'flag' as const } },
      { ...base, injection: { enabled: true, mode: 'block' as const } },
    ];
    for (const variant of variants) {
      expect(instructionsMemoKey(variant)).not.toBe(key);
    }
  });
});
