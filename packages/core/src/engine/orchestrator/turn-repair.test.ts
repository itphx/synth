/**
 * ADR-155 п. 3/4: шов «доигрывание/закрытие открытых tool-вызовов»
 * (`engine/orchestrator/turn-repair.ts`).
 *
 * Контракты:
 *  - открытый вызов = `tool_call_id` из **последнего** `assistant` с непустым
 *    `toolCalls`, для которого после него нет `tool`-сообщения;
 *  - закрытие — точечная запись `tool` с тем же `toolCallId` + события
 *    `message.added`/`session.updated`;
 *  - закрытие идемпотентно (повтор → `closed: 0`);
 *  - `resumeOpenTaskCalls`: итог ребёнка пишется результатом **своего** вызова,
 *    ненайденный ребёнок → `task.repair_child_unknown`, прочие инструменты →
 *    tombstone `tool.result_lost`; порядок записей = порядок `toolCalls`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type BusEvent, type Message } from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { EventBus } from '../../events/bus.js';
import { t as sm } from '../system-messages.js';
import {
  closeOpenToolCalls,
  findOpenToolCalls,
  findOpenToolCallsInHistory,
  resumeOpenTaskCalls,
} from './turn-repair.js';

/** assistant-сообщение с набором вызовов (формат провайдера: `{id, function}`). */
function makeAssistant(content: string, calls: Array<{ id: string; name: string }> = []): Message {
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
          function: { name: call.name, arguments: '{}' },
        })),
      }
      : {}),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

/** `tool`-результат вызова. */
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

describe('findOpenToolCallsInHistory (чистая функция)', () => {
  it('находит единственный незакрытый вызов', () => {
    const messages = [
      makeUser('сделай'),
      makeAssistant('думаю', [{ id: 'call_1', name: 'execute_shell' }]),
    ];
    expect(findOpenToolCallsInHistory(messages)).toEqual([{ id: 'call_1', name: 'execute_shell' }]);
  });

  it('находит несколько незакрытых в порядке toolCalls', () => {
    const messages = [
      makeAssistant('батч', [
        { id: 'call_b', name: 'task' },
        { id: 'call_a', name: 'task' },
        { id: 'call_c', name: 'read_file' },
      ]),
    ];
    expect(findOpenToolCallsInHistory(messages).map((c) => c.id)).toEqual(['call_b', 'call_a', 'call_c']);
  });

  it('закрытая пара открытых вызовов не даёт', () => {
    const messages = [
      makeUser('сделай'),
      makeAssistant('вызов', [{ id: 'call_1', name: 'execute_shell' }]),
      makeToolResult('call_1', 'готово'),
    ];
    expect(findOpenToolCallsInHistory(messages)).toEqual([]);
  });

  it('закрывает только незакрытую часть батча', () => {
    const messages = [
      makeAssistant('батч', [
        { id: 'call_1', name: 'execute_shell' },
        { id: 'call_2', name: 'execute_shell' },
      ]),
      makeToolResult('call_1', 'первый готов'),
    ];
    expect(findOpenToolCallsInHistory(messages)).toEqual([{ id: 'call_2', name: 'execute_shell' }]);
  });

  it('берёт именно хвостовой assistant-блок при последующих ходах', () => {
    const messages = [
      // Закрытый батч в середине истории.
      makeAssistant('старый батч', [{ id: 'call_old', name: 'execute_shell' }]),
      makeToolResult('call_old', 'ок'),
      makeUser('дальше'),
      // Хвостовой батч открыт, после него — ещё один ход без вызовов.
      makeAssistant('новый батч', [{ id: 'call_new', name: 'read_file' }]),
      makeUser('а что там?'),
      makeAssistant('отвечаю текстом'),
    ];
    expect(findOpenToolCallsInHistory(messages)).toEqual([{ id: 'call_new', name: 'read_file' }]);
  });

  it('история без вызовов и пустая история — пусто', () => {
    expect(findOpenToolCallsInHistory([])).toEqual([]);
    expect(findOpenToolCallsInHistory([makeUser('привет'), makeAssistant('привет')])).toEqual([]);
  });

  it('вызов без id пропускается (сопоставить результат не с чем)', () => {
    const broken = makeAssistant('сломанный вызов');
    broken.toolCalls = [{ type: 'function', function: { name: 'execute_shell', arguments: '{}' } }];
    expect(findOpenToolCallsInHistory([broken])).toEqual([]);
  });
});

describe('findOpenToolCalls / closeOpenToolCalls на сессии', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: BusEvent[];
  let unsubscribe: () => void;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-turn-repair-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribe = eventBus.subscribeAll((e) => events.push(e));
  });

  afterEach(async () => {
    unsubscribe();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия с историей: assistant(tool_calls) без результатов. */
  async function makeOpenSession(
    calls: Array<{ id: string; name: string }> = [{ id: 'call_1', name: 'execute_shell' }],
    withResult?: string,
  ): Promise<string> {
    const session = await sessionManager.createSession({ title: 'Repair' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(session.id, makeAssistant('думаю', calls));
    if (withResult) await sessionManager.addMessage(session.id, makeToolResult(withResult, 'готово'));
    return session.id;
  }

  it('closeOpenToolCalls пишет tool с тем же toolCallId и публикует события', async () => {
    const sessionId = await makeOpenSession();

    const result = await closeOpenToolCalls({ sessionManager, eventBus, sessionId });

    expect(result).toEqual({ closed: 1, resolved: 0, tombstoned: 1 });
    const session = (await sessionManager.getSession(sessionId))!;
    const tool = session.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_1');
    expect(tool.content).toBe(sm('tool.result_lost'));
    expect(tool.metadata?.type).toBe('tool_result');
    expect(tool.metadata?.tool_name).toBe('execute_shell');
    // Ремонт больше нечего закрывать.
    expect(await findOpenToolCalls(sessionManager, sessionId)).toEqual([]);

    const added = events.filter((e) => e.type === 'message.added');
    expect(added).toHaveLength(1);
    expect((added[0]!.data as { message?: { id?: string } }).message?.id).toBe(tool.id);
    // Инвариант 27: сводка сессии ушла в канал (без истории).
    const updated = events.filter((e) => e.type === 'session.updated');
    expect(updated).toHaveLength(1);
    expect((updated[0]!.data as { messages?: unknown[] }).messages ?? []).toEqual([]);
  });

  it('идемпотентен: второй вызов даёт closed: 0 и новых записей не делает', async () => {
    const sessionId = await makeOpenSession();
    await closeOpenToolCalls({ sessionManager, eventBus, sessionId });
    const before = (await sessionManager.getSession(sessionId))!.messages.length;

    const second = await closeOpenToolCalls({ sessionManager, eventBus, sessionId });

    expect(second).toEqual({ closed: 0, resolved: 0, tombstoned: 0 });
    expect((await sessionManager.getSession(sessionId))!.messages.length).toBe(before);
  });

  it('резолвер: результат пишется как resolved, null и исключение — tombstone', async () => {
    const sessionId = await makeOpenSession([
      { id: 'call_ok', name: 'task' },
      { id: 'call_null', name: 'task' },
      { id: 'call_boom', name: 'task' },
    ]);

    const result = await closeOpenToolCalls({
      sessionManager,
      eventBus,
      sessionId,
      resolve: async (call) => {
        if (call.id === 'call_ok') return { content: '<task_result>итог</task_result>' };
        if (call.id === 'call_boom') throw new Error('resume упал');
        return null;
      },
    });

    expect(result).toEqual({ closed: 3, resolved: 1, tombstoned: 2 });
    const session = (await sessionManager.getSession(sessionId))!;
    const tools = session.messages.filter((m) => m.role === MessageRole.TOOL);
    // Порядок записей — порядок toolCalls исходного assistant.
    expect(tools.map((m) => m.toolCallId)).toEqual(['call_ok', 'call_null', 'call_boom']);
    expect(tools[0]!.content).toBe('<task_result>итог</task_result>');
    expect(tools[1]!.content).toBe(sm('tool.result_lost'));
    expect(tools[2]!.content).toBe(sm('tool.result_lost'));
  });
});

describe('resumeOpenTaskCalls', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: BusEvent[];
  let unsubscribe: () => void;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-turn-repair-task-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribe = eventBus.subscribeAll((e) => events.push(e));
  });

  afterEach(async () => {
    unsubscribe();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Родитель + assistant с открытыми вызовами; ребёнок создаётся по `parentCallId`. */
  async function makeParent(calls: Array<{ id: string; name: string }>): Promise<string> {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    await sessionManager.addMessage(parent.id, makeUser('запусти задачи'));
    await sessionManager.addMessage(parent.id, makeAssistant('батч', calls));
    return parent.id;
  }

  async function makeChild(parentId: string, parentCallId: string): Promise<string> {
    const child = await sessionManager.createSession({
      title: 'Child',
      parentId,
      parentCallId,
      sessionOrigin: 'subagent',
    });
    return child.id;
  }

  it('успех: итог ребёнка пишется результатом своего вызова', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    const childId = await makeChild(parentId, 'call_task');
    const seen: string[] = [];

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async (id) => {
        seen.push(id);
        return { content: '<task_result>\nготово\n</task_result>' };
      },
    });

    expect(result).toEqual({ resumed: 1, failed: 0, tombstoned: 0 });
    expect(seen).toEqual([childId]);
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_task');
    expect(tool.content).toContain('<task_result>');
    expect(tool.metadata?.type).toBe('tool_result');
    expect(tool.metadata?.child_session_id).toBe(childId);
    expect(tool.metadata?.resumed).toBe(true);
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('резолвер вернул null — error-конверт с task.resume_failed', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    const childId = await makeChild(parentId, 'call_task');

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => null,
    });

    expect(result).toEqual({ resumed: 0, failed: 1, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.content).toContain('<status>error</status>');
    expect(tool.content).toContain('<resumable>true</resumable>');
    expect(tool.content).toContain(sm('task.resume_failed', { type: 'resume', error: 'resume unavailable' }));
    expect(tool.metadata?.child_session_id).toBe(childId);
    expect(tool.metadata?.resume_failed).toBe(true);
  });

  it('резолвер бросил — error-конверт с текстом ошибки', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    await makeChild(parentId, 'call_task');

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => {
        throw new Error('провайдер недоступен');
      },
    });

    expect(result).toEqual({ resumed: 0, failed: 1, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.content).toContain('провайдер недоступен');
    expect(tool.content).toContain('<resumable>true</resumable>');
    expect(tool.metadata?.resume_failed).toBe(true);
  });

  it('ребёнок не найден — task.repair_child_unknown', async () => {
    const parentId = await makeParent([{ id: 'call_orphan', name: 'task' }]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: 'не должно вызываться' }),
    });

    expect(result).toEqual({ resumed: 0, failed: 1, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.content).toContain(sm('task.repair_child_unknown', { id: 'call_orphan' }));
    expect(tool.content).toContain('<status>error</status>');
    expect(tool.metadata?.repair).toBe('child_unknown');
  });

  it('не-task-вызовы закрываются tombstone, порядок записей — порядок toolCalls', async () => {
    const parentId = await makeParent([
      { id: 'call_shell', name: 'execute_shell' },
      { id: 'call_task', name: 'task' },
      { id: 'call_read', name: 'read_file' },
    ]);
    const childId = await makeChild(parentId, 'call_task');

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: '<task_result>итог</task_result>' }),
    });

    expect(result).toEqual({ resumed: 1, failed: 0, tombstoned: 2 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tools = parent.messages.filter((m) => m.role === MessageRole.TOOL);
    expect(tools.map((m) => m.toolCallId)).toEqual(['call_shell', 'call_task', 'call_read']);
    expect(tools[0]!.content).toBe(sm('tool.result_lost'));
    expect(tools[1]!.content).toBe('<task_result>итог</task_result>');
    expect(tools[1]!.metadata?.child_session_id).toBe(childId);
    expect(tools[2]!.content).toBe(sm('tool.result_lost'));
  });

  it('идемпотентен: повторного доигрывания нет', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    await makeChild(parentId, 'call_task');
    let calls = 0;
    const resumeChild = async () => {
      calls += 1;
      return { content: '<task_result>итог</task_result>' };
    };

    await resumeOpenTaskCalls({ sessionManager, eventBus, sessionId: parentId, resumeChild });
    const second = await resumeOpenTaskCalls({ sessionManager, eventBus, sessionId: parentId, resumeChild });

    expect(calls).toBe(1);
    expect(second).toEqual({ resumed: 0, failed: 0, tombstoned: 0 });
  });
});
