/**
 * ADR-155 (аддендум): закрытие открытых tool-вызовов **в начале хода** с
 * переисполнением (`engine/orchestrator/turn-repair-replay.ts`).
 *
 * Контракты:
 *  - `replay`-тул переисполняется через `execute` (аргументы — из истории), и
 *    результат пишется с `repair: 'replayed'` / `recovery: 'replay'`;
 *  - `tombstone`-тул **не исполняется вовсе** — новый текст
 *    `tool.result_unknown_side_effects`;
 *  - `execute` бросил или вернул `null` → tombstone + `failed` (ход не ломается);
 *  - доменный резолвер (`resolve`) закрывает вызов без переисполнения;
 *  - вызов, закрытый параллельным путём, не переписывается (`skipped`);
 *  - идемпотентность: второй прогон — все нули, истории не касается;
 *  - порядок записей = порядок `toolCalls`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { EventBus } from '../../events/bus.js';
import { t as sm } from '../system-messages.js';
import { MemoryQuestionRepository } from '../../storage/memory/questions.js';
import { QuestionService } from '../question/service.js';
import type { QuestionItem } from '@itphx/synth-shared';
// Каталог стратегий восстановления наполняет `tools/index.ts` на композиционном
// корне: без него `read_file` выглядел бы «тулом вне каталога» и проверки шли бы
// по неверной причине.
import '../tools/index.js';
import { findOpenToolCalls, findOpenToolCallsInHistory } from './turn-repair.js';
import {
  repairOpenCallsBeforeTurn,
  type RepairToolCall,
} from './turn-repair-replay.js';
import { createQuestionResolver } from './turn-repair-resolvers.js';

/** assistant-сообщение с набором вызовов (формат провайдера: `{id, function}`). */
function makeAssistant(
  content: string,
  calls: Array<{ id: string; name: string; args?: Record<string, unknown> }> = [],
): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    ...(calls.length > 0
      ? {
        toolCalls: calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
        })),
      }
      : {}),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

function makeToolResult(toolCallId: string, content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    toolCallId,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

function makeUser(content: string): Message {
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
  };
}

describe('repairOpenCallsBeforeTurn (переисполнение в начале хода)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-repair-replay-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия с историей: assistant(tool_calls) без результатов. */
  async function makeOpenSession(
    calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>,
  ): Promise<string> {
    const session = await sessionManager.createSession({ title: 'Replay' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(session.id, makeAssistant('думаю', calls));
    return session.id;
  }

  function toolMessages(messages: readonly Message[]): Message[] {
    return messages.filter((m) => m.role === MessageRole.TOOL);
  }

  it('replay-тул переисполняется, результат записан с repair/recovery', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    ]);
    const executed: RepairToolCall[] = [];

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async (call) => {
        executed.push(call);
        return { content: 'содержимое файла', metadata: { from_tool: true } };
      },
    });

    expect(result).toEqual({ resolved: 0, replayed: 1, tombstoned: 0, failed: 0 });
    // Аргументы вызова восстановлены из истории — без них replay бесполезен.
    expect(executed).toHaveLength(1);
    expect(executed[0]!.args).toEqual({ path: 'a.txt' });

    const session = (await sessionManager.getSession(sessionId))!;
    const tool = toolMessages(session.messages)[0]!;
    expect(tool.toolCallId).toBe('call_read');
    expect(tool.content).toBe('содержимое файла');
    expect(tool.metadata?.type).toBe('tool_result');
    expect(tool.metadata?.repair).toBe('replayed');
    expect(tool.metadata?.recovery).toBe('replay');
    expect(tool.metadata?.tool_name).toBe('read_file');
    // Метаданные самого результата тула не теряются.
    expect(tool.metadata?.from_tool).toBe(true);
    expect(findOpenToolCallsInHistory(session.messages)).toEqual([]);
  });

  it('tombstone-тул не исполняется вовсе и получает новый текст', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_shell', name: 'execute_shell', args: { command: 'ls' } },
    ]);
    let executed = 0;

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async () => {
        executed += 1;
        return { content: 'не должно попасть в историю' };
      },
    });

    expect(result).toEqual({ resolved: 0, replayed: 0, tombstoned: 1, failed: 0 });
    // Побочные эффекты: повтор опасен — исполнения не было.
    expect(executed).toBe(0);
    const session = (await sessionManager.getSession(sessionId))!;
    const tool = toolMessages(session.messages)[0]!;
    expect(tool.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tool.metadata?.recovery).toBe('tombstone');
  });

  it('ошибка исполнения → tombstone с причиной, failed: 1, ход не падает', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    ]);

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async () => {
        throw new Error('исполнитель недоступен');
      },
    });

    expect(result).toEqual({ resolved: 0, replayed: 0, tombstoned: 0, failed: 1 });
    const session = (await sessionManager.getSession(sessionId))!;
    const tool = toolMessages(session.messages)[0]!;
    // Состояние побочных эффектов неизвестно — «проверь состояние», а не
    // «результат потерян».
    expect(tool.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tool.metadata?.repair).toBe('replay_failed');
    expect(tool.metadata?.recovery).toBe('tombstone');
    expect(String(tool.metadata?.error)).toContain('исполнитель недоступен');
    expect(findOpenToolCallsInHistory(session.messages)).toEqual([]);
  });

  it('исполнить нечем (`execute` вернул null — тула нет) → tombstone, failed: 1', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    ]);

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async () => null,
    });

    expect(result).toEqual({ resolved: 0, replayed: 0, tombstoned: 0, failed: 1 });
    const session = (await sessionManager.getSession(sessionId))!;
    const tool = toolMessages(session.messages)[0]!;
    expect(tool.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tool.metadata?.repair).toBe('replay_unavailable');
  });

  it('доменный резолвер закрывает вызов без переисполнения', async () => {
    const sessionId = await makeOpenSession([{ id: 'call_task', name: 'task' }]);
    let executed = 0;

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      resolve: async (call) =>
        (call.name === 'task' ? { content: '<task_result>готово</task_result>' } : null),
      execute: async () => {
        executed += 1;
        return { content: 'не должно попасть в историю' };
      },
    });

    expect(result).toEqual({ resolved: 1, replayed: 0, tombstoned: 0, failed: 0 });
    expect(executed).toBe(0);
    const session = (await sessionManager.getSession(sessionId))!;
    const tool = toolMessages(session.messages)[0]!;
    expect(tool.content).toBe('<task_result>готово</task_result>');
    expect(tool.metadata?.repair).toBe('resolved');
  });

  it('вызов, закрытый параллельным путём, не переписывается (skipped)', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    ]);

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async (call) => {
        // Пока «исполняли», терминальный путь (стоп-запись/ремонт) уже закрыл
        // вызов своим результатом.
        await sessionManager.addMessage(sessionId, makeToolResult(call.id, 'закрыто параллельно'));
        return { content: 'наш переисполненный результат' };
      },
    });

    expect(result).toEqual({
      resolved: 0,
      replayed: 0,
      tombstoned: 0,
      failed: 0,
      skipped: 1,
    });
    const session = (await sessionManager.getSession(sessionId))!;
    const tools = toolMessages(session.messages);
    // Второго результата на тот же `tool_call_id` не появилось.
    expect(tools).toHaveLength(1);
    expect(tools[0]!.content).toBe('закрыто параллельно');
  });

  it('идемпотентен: второй прогон даёт нули и историю не трогает', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    ]);
    const deps = {
      sessionId,
      sessionManager,
      eventBus,
      execute: async () => ({ content: 'ok' }),
    };

    await repairOpenCallsBeforeTurn(deps);
    const before = (await sessionManager.getSession(sessionId))!.messages.length;
    const second = await repairOpenCallsBeforeTurn(deps);

    expect(second).toEqual({ resolved: 0, replayed: 0, tombstoned: 0, failed: 0 });
    expect((await sessionManager.getSession(sessionId))!.messages.length).toBe(before);
    // Ничего не открыто — открытые вызовы закрывать нечего.
    expect(await findOpenToolCalls(sessionManager, sessionId)).toEqual([]);
  });

  it('порядок записей = порядок toolCalls (и исполнения тоже)', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_a', name: 'read_file', args: { path: 'a.txt' } },
      { id: 'call_b', name: 'execute_shell', args: { command: 'ls' } },
      { id: 'call_c', name: 'read_file', args: { path: 'c.txt' } },
    ]);
    const order: string[] = [];
    const seen: string[] = [];

    const result = await repairOpenCallsBeforeTurn({
      sessionId,
      sessionManager,
      eventBus,
      execute: async (call) => {
        order.push(call.id);
        return { content: `результат ${call.id}` };
      },
    });

    expect(result).toEqual({
      resolved: 0,
      replayed: 2,
      tombstoned: 1,
      failed: 0,
    });
    expect(order).toEqual(['call_a', 'call_c']);
    for (const tool of toolMessages((await sessionManager.getSession(sessionId))!.messages)) {
      seen.push(tool.toolCallId ?? '');
    }
    expect(seen).toEqual(['call_a', 'call_b', 'call_c']);
  });

  it('нет открытых вызовов — нули без обращений к исполнителю', async () => {
    const session = await sessionManager.createSession({ title: 'Чистая' });
    await sessionManager.addMessage(session.id, makeUser('привет'));
    await sessionManager.addMessage(session.id, makeAssistant('привет'));
    let executed = 0;

    const result = await repairOpenCallsBeforeTurn({
      sessionId: session.id,
      sessionManager,
      eventBus,
      execute: async () => {
        executed += 1;
        return null;
      },
    });

    expect(result).toEqual({ resolved: 0, replayed: 0, tombstoned: 0, failed: 0 });
    expect(executed).toBe(0);
  });
});

/**
 * ADR-155 (аддендум B1): `question` закрывается **резолвером**, а не tombstone.
 *
 * После рестарта запись вопроса durable и может быть уже `answered` — тогда
 * результат берётся из записи (ждать нечего), а не подменяется tombstone'ом.
 * Без резолвера такой вызов получил бы `tool.result_unknown_side_effects`,
 * и модель продолжила бы работу без ответа человека.
 */
describe('repairOpenCallsBeforeTurn: резолвер `question`', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let questionService: QuestionService;
  let repository: MemoryQuestionRepository;

  const QUESTIONS: QuestionItem[] = [
    {
      question: 'Какой вариант?',
      header: 'Выбор',
      options: [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B' },
      ],
    },
  ];

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-repair-question-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    repository = new MemoryQuestionRepository();
    questionService = new QuestionService({ repository, eventBus, timeoutMs: 0 });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('answered-запись закрывает вызов результатом question.answered (не tombstone)', async () => {
    const session = await sessionManager.createSession({ title: 'Вопрос' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(
      session.id,
      makeAssistant('спрашиваю', [{ id: 'call_q', name: 'question' }]),
    );
    await repository.save({
      id: 'qst_1',
      sessionId: session.id,
      toolCallId: 'call_q',
      questions: QUESTIONS,
      status: 'answered',
      answers: [['b']],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const resolver = createQuestionResolver({
      questionService,
      findQuestionByCallId: async (sessionId, toolCallId) =>
        (await repository.list({ sessionId })).find((r) => r.toolCallId === toolCallId) ?? null,
    });
    let executed = 0;

    const result = await repairOpenCallsBeforeTurn({
      sessionId: session.id,
      sessionManager,
      eventBus,
      resolve: async (call, ctx) =>
        (call.name === 'question' ? resolver(call, ctx) : null),
      execute: async () => {
        executed += 1;
        return { content: 'не должно попасть в историю' };
      },
    });

    // Вызов закрыт **резолвером**, а не tombstone и не переисполнением.
    expect(result).toEqual({ resolved: 1, replayed: 0, tombstoned: 0, failed: 0 });
    expect(executed).toBe(0);
    const sessionAfter = (await sessionManager.getSession(session.id))!;
    const tool = sessionAfter.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_q');
    expect(tool.content).toBe(sm('question.answered', { answers: '"Какой вариант?"="b"' }));
    expect(tool.metadata?.repair).toBe('resumed');
    expect(tool.metadata?.question_id).toBe('qst_1');
    expect(tool.metadata?.answers).toEqual([['b']]);
    // История протокольно валидна: открытых вызовов не осталось.
    expect(findOpenToolCallsInHistory(sessionAfter.messages)).toEqual([]);
  });

  it('записи вопроса нет → вызов закрывается tombstone (стратегия тула)', async () => {
    const session = await sessionManager.createSession({ title: 'Без записи' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(
      session.id,
      makeAssistant('спрашиваю', [{ id: 'call_q', name: 'question' }]),
    );

    const resolver = createQuestionResolver({
      questionService,
      findQuestionByCallId: async () => null,
    });

    const result = await repairOpenCallsBeforeTurn({
      sessionId: session.id,
      sessionManager,
      eventBus,
      resolve: async (call, ctx) => resolver(call, ctx),
      execute: async () => null,
    });

    expect(result).toEqual({ resolved: 0, replayed: 0, tombstoned: 1, failed: 0 });
    const tool = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.role === MessageRole.TOOL)!;
    // `question` — тул с резолвером: tombstone-текст прежний (`tool.result_lost`),
    // без `recovery` — резолвер не нашёл записи, состояние вызова durable-неизвестно.
    expect(tool.content).toBe(sm('tool.result_lost'));
    expect(tool.metadata?.recovery).toBeUndefined();
  });
});
