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
 *  - проверка «вызов ещё открыт» и запись — **одна** мутация истории: два
 *    параллельных прохода дают один результат на вызов (второй — `skipped`),
 *    а служебный проход не двигает `updatedAt`;
 *  - `resumeOpenTaskCalls`: итог ребёнка пишется результатом **своего** вызова,
 *    ненайденный ребёнок → `task.repair_child_unknown`, прочие инструменты →
 *    tombstone по стратегии восстановления тула; порядок записей = порядок
 *    `toolCalls`.
 *
 * ADR-155 (аддендум): текст tombstone зависит от `ToolDefinition.recovery`:
 *  - `tombstone` (побочные эффекты) → `tool.result_unknown_side_effects`
 *    («вызов мог выполниться, проверь состояние») + `metadata.recovery`;
 *  - `replay` (read-only) и **неизвестный** тул → прежний `tool.result_lost`;
 *  - `task`/`question` — доменные резолверы, tombstone у них только страховка,
 *    поэтому текст тоже прежний.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MESSAGE_REPAIRED_METADATA_KEY,
  MessageRole,
  ORPHAN_TOOL_CALLS_REPAIRED,
  generateId,
  makeTextPart,
  nowISO,
  type BusEvent,
  type Message,
} from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { EventBus } from '../../events/bus.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { t as sm } from '../system-messages.js';
// ADR-155 (аддендум): шов берёт стратегию восстановления из каталога встроенных
// тулов, а каталог наполняет `tools/index.ts` на композиционном корне (в движке —
// при создании реестра). Тест грузит его явно: иначе `execute_shell` выглядел бы
// «неизвестным тулом» и проверка нового текста проходила бы по неверной причине.
import '../tools/index.js';
import {
  closeOpenToolCalls,
  findOpenToolCalls,
  findOpenToolCallsInHistory,
  resumeOpenTaskCalls,
  writeClosePlans,
  type ClosePlan,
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
    // `execute_shell` — побочные эффекты (`recovery: 'tombstone'`): повтор опасен,
    // поэтому текст не «результат потерян», а «вызов мог выполниться».
    expect(tool.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tool.metadata?.recovery).toBe('tombstone');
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

  // ── Гонка read-then-write: проверка «вызов открыт» и запись — одна мутация ──

  it('два параллельных закрытия дают один tombstone (второй проход ничего не пишет)', async () => {
    const sessionId = await makeOpenSession();

    const [a, b] = await Promise.all([
      closeOpenToolCalls({ sessionManager, eventBus, sessionId }),
      closeOpenToolCalls({ sessionManager, eventBus, sessionId }),
    ]);

    // Один проход дописал tombstone, второй увидел вызов закрытым под локом.
    expect(a.closed + b.closed).toBe(1);
    expect(Math.min(a.closed, b.closed)).toBe(0);
    const tools = (await sessionManager.getSession(sessionId))!.messages
      .filter((m) => m.role === MessageRole.TOOL);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.toolCallId).toBe('call_1');
    // Второго `message.added` нет: записи не было.
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('вызов, закрытый параллельным путём, пропускается (skipped) без второй записи', async () => {
    const sessionId = await makeOpenSession();
    const stamp = '2024-05-05T00:00:00.000Z';

    const result = await closeOpenToolCalls({
      sessionManager,
      eventBus,
      sessionId,
      resolve: async (call) => {
        // «Параллельный терминальный путь» закрывает вызов, пока готовился
        // результат: служебная запись не двигает `updatedAt`.
        await sessionManager.mutateHistory(sessionId, (session) => {
          session.messages.push(makeToolResult(call.id, 'закрыто параллельно'));
        }, { touchUpdatedAt: false });
        await sessionManager.mutateMeta(sessionId, (meta) => {
          meta.updatedAt = stamp;
        }, { touchUpdatedAt: false });
        return { content: 'не должно попасть в историю' };
      },
    });

    // Мутатор увидел свежий снимок: вызов уже закрыт — второго результата нет.
    expect(result).toEqual({ closed: 0, resolved: 0, tombstoned: 0, skipped: 1 });
    const tools = (await sessionManager.getSession(sessionId))!.messages
      .filter((m) => m.role === MessageRole.TOOL);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.content).toBe('закрыто параллельно');
    // `shouldWrite:false` + `touchUpdatedAt:false`: проход не записал ничего.
    expect((await sessionManager.getSessionMeta(sessionId))!.updatedAt).toBe(stamp);
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(0);
  });

  it('служебный проход не двигает updatedAt (запись в историю при этом есть)', async () => {
    const sessionId = await makeOpenSession();
    const stamp = '2024-06-06T00:00:00.000Z';
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.updatedAt = stamp;
    }, { touchUpdatedAt: false });

    const result = await closeOpenToolCalls({ sessionManager, eventBus, sessionId });

    expect(result).toEqual({ closed: 1, resolved: 0, tombstoned: 1 });
    expect((await sessionManager.getSession(sessionId))!.messages
      .filter((m) => m.role === MessageRole.TOOL)).toHaveLength(1);
    expect((await sessionManager.getSessionMeta(sessionId))!.updatedAt).toBe(stamp);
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
    // `execute_shell` — побочные эффекты: «проверь состояние» (повтор опасен).
    expect(tools[0]!.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tools[0]!.metadata?.recovery).toBe('tombstone');
    expect(tools[1]!.content).toBe('<task_result>итог</task_result>');
    expect(tools[1]!.metadata?.child_session_id).toBe(childId);
    // `read_file` — read-only (`recovery: 'replay'`): прежний текст «результат потерян».
    expect(tools[2]!.content).toBe(sm('tool.result_lost'));
    expect(tools[2]!.metadata?.recovery).toBe('replay');
  });

  /**
   * ADR-155 (аддендум B1): `question` boot **не** закрывает.
   *
   * Запись вопроса durable, а ожидание ответа — в памяти и рестарт не
   * переживает. Tombstone в boot победил бы резолвер начала хода, и агент
   * продолжил бы работу без ответа человека. Поэтому вызов остаётся открытым —
   * его закроет `repairOpenCallsBeforeTurn` (создав ожидание заново).
   */
  it('question-вызов остаётся открытым (его закроет резолвер в начале хода)', async () => {
    const parentId = await makeParent([
      { id: 'call_q', name: 'question' },
      { id: 'call_shell', name: 'execute_shell' },
    ]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: 'не должно вызываться' }),
    });

    // Закрыт только не-резолверный вызов.
    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 1 });
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([
      { id: 'call_q', name: 'question' },
    ]);
  });

  /**
   * ADR-155 (аддендум): два текста tombstone различаются **по стратегии тула**, а
   * не по пути восстановления. Кейс фиксирует границу: побочные эффекты →
   * «проверь состояние», read-only → «результат потерян», неизвестный тул
   * (MCP/плагин/удалённый) → прежний текст (fail-safe).
   */
  it('текст tombstone выбирается по recovery: tombstone / replay / неизвестный', async () => {
    const parentId = await makeParent([
      { id: 'call_shell', name: 'execute_shell' },
      { id: 'call_read', name: 'read_file' },
      { id: 'call_unknown', name: 'mcp_unknown_tool' },
    ]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: 'не должно вызываться' }),
    });

    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 3 });
    const tools = (await sessionManager.getSession(parentId))!.messages
      .filter((m) => m.role === MessageRole.TOOL);
    expect(tools.map((m) => m.toolCallId)).toEqual(['call_shell', 'call_read', 'call_unknown']);

    // Побочные эффекты: повтор опасен — сначала проверка состояния.
    expect(tools[0]!.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tools[0]!.metadata?.recovery).toBe('tombstone');
    // Read-only: переисполнение безопасно, но в этом слайсе его ещё нет.
    expect(tools[1]!.content).toBe(sm('tool.result_lost'));
    expect(tools[1]!.metadata?.recovery).toBe('replay');
    // Не из каталога встроенных: поведение до аддендума, без `recovery`.
    expect(tools[2]!.content).toBe(sm('tool.result_lost'));
    expect(tools[2]!.metadata?.recovery).toBeUndefined();
    // Общий маркер ремонта у всех трёх — прежний.
    for (const tool of tools) expect(tool.metadata?.repair).toBe('lost');
  });

  it('параллельные вызовы: один результат на вызов, второй проход пропускает', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    const childId = await makeChild(parentId, 'call_task');

    const resumeChild = async () => ({ content: '<task_result>итог</task_result>' });
    const [a, b] = await Promise.all([
      resumeOpenTaskCalls({ sessionManager, eventBus, sessionId: parentId, resumeChild }),
      resumeOpenTaskCalls({ sessionManager, eventBus, sessionId: parentId, resumeChild }),
    ]);

    // Ровно один результат записан: второй проход увидел вызов закрытым под локом.
    expect(a.resumed + b.resumed).toBe(1);
    expect(Math.min(a.resumed, b.resumed)).toBe(0);
    const tools = (await sessionManager.getSession(parentId))!.messages
      .filter((m) => m.role === MessageRole.TOOL && m.toolCallId === 'call_task');
    expect(tools).toHaveLength(1);
    expect(tools[0]!.metadata?.child_session_id).toBe(childId);
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('вызов, закрытый параллельным путём, не доигрывается: резолвер не вызывается', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    await makeChild(parentId, 'call_task');
    // Параллельный терминальный путь закрыл вызов tombstone'ом до доигрывания.
    await closeOpenToolCalls({ sessionManager, eventBus, sessionId: parentId });

    let calls = 0;
    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => {
        calls += 1;
        return { content: '<task_result>итог</task_result>' };
      },
    });

    expect(calls).toBe(0);
    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 0 });
    expect((await sessionManager.getSession(parentId))!.messages
      .filter((m) => m.role === MessageRole.TOOL)).toHaveLength(1);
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

  /**
   * Класс дефекта «устаревший `disabled` после доигрывания вызова» для `task`:
   * boot (`recoverStreamingMessages`) помечает шаг с открытым вызовом `disabled`
   * + `repaired='orphan_tool_calls'`; после того как `resumeOpenTaskCalls`
   * дописал итог ребёнка, маркер должен сняться — иначе `suppressDisabledTurns`
   * погасит и шаг, и сам результат.
   */
  it('доигранный task-вызов снимает устаревший disabled (boot-маркер orphan_tool_calls)', async () => {
    const parentId = await makeParent([{ id: 'call_task', name: 'task' }]);
    await makeChild(parentId, 'call_task');
    await sessionManager.mutateHistory(parentId, (session) => {
      const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
      step.disabled = true;
      step.metadata = { [MESSAGE_REPAIRED_METADATA_KEY]: ORPHAN_TOOL_CALLS_REPAIRED };
    });

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: '<task_result>итог</task_result>' }),
    });

    expect(result.resumed).toBe(1);
    const parent = (await sessionManager.getSession(parentId))!;
    const step = parent.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(false);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBeUndefined();
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_task');
  });

  // ── ADR-155 (аддендум B2): подтверждение прав как resume-исход ──

  /**
   * Durable-ожидание подтверждения для вызова.
   *
   * Гейт — **наличие записи с `callId`**, а не имя тула (`TURN_RESOLVER_TOOLS`):
   * подтверждение может запросить любой инструмент (`execute_shell`, `write_file`,
   * `task`, MCP), и список имён был бы неполным по определению.
   */
  function approvalRecord(
    callId: string | undefined,
    overrides: Partial<PendingApprovalRecord> = {},
  ): PendingApprovalRecord {
    return {
      approvalId: `approval_${callId ?? 'legacy'}`,
      sessionId: 'ignored',
      toolName: 'execute_shell',
      arguments: { command: 'ls' },
      reason: 'shell.* → ask',
      askedAt: new Date().toISOString(),
      timeoutMs: 5000,
      ...(callId ? { callId } : {}),
      ...overrides,
    };
  }

  it('вызов с durable-ожиданием остаётся открытым (его закроет резолвер начала хода)', async () => {
    const parentId = await makeParent([
      { id: 'call_shell', name: 'execute_shell' },
      { id: 'call_read', name: 'read_file' },
    ]);
    const records = new Map<string, PendingApprovalRecord>([
      ['call_shell', approvalRecord('call_shell')],
    ]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => ({ content: 'не должно вызываться' }),
      loadPendingApprovals: async () => records,
      dropPendingApproval: async (approvalId) => {
        for (const [key, record] of records) {
          if (record.approvalId === approvalId) records.delete(key);
        }
      },
    });

    // Закрыт только вызов без ожидания (`read_file` — read-only, `tool.result_lost`).
    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 1 });
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([
      { id: 'call_shell', name: 'execute_shell' },
    ]);
    // Запись ожидания не тронута: решение ещё не выдано.
    expect(records.size).toBe(1);
  });

  it('legacy-ожидание без callId → tombstone по стратегии тула', async () => {
    const parentId = await makeParent([{ id: 'call_shell', name: 'execute_shell' }]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => null,
      // Ровно то же правило, что у оркестратора: карта ключуется по `callId`,
      // а у legacy-записи (опубликована до ADR-155 B2) связки нет — её в карте
      // нет, и доигрывать нечего.
      loadPendingApprovals: async () => new Map<string, PendingApprovalRecord>(),
    });

    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 1 });
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([]);
    const tool = (await sessionManager.getSession(parentId))!.messages
      .find((m) => m.role === MessageRole.TOOL)!;
    // Побочные эффекты: неизвестно, исполнялся ли вызов — «проверь состояние».
    expect(tool.content).toBe(sm('tool.result_unknown_side_effects'));
  });

  it('истёкшее ожидание → отказ (инструмент не исполнялся), запись снимается', async () => {
    const parentId = await makeParent([{ id: 'call_shell', name: 'execute_shell' }]);
    const expired = approvalRecord('call_shell', {
      timeoutMs: 1000,
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const dropped: string[] = [];

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => null,
      loadPendingApprovals: async () =>
        new Map<string, PendingApprovalRecord>([['call_shell', expired]]),
      dropPendingApproval: async (approvalId) => {
        dropped.push(approvalId);
      },
    });

    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 0, expired: 1 });
    expect(dropped).toEqual(['approval_call_shell']);
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([]);
    const tool = (await sessionManager.getSession(parentId))!.messages
      .find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.content).toBe(sm('permission.repair_expired'));
    expect(tool.metadata?.repair).toBe('approval_expired');
    expect(tool.metadata?.is_error).toBe(true);
  });

  it('сбой чтения ожидания не ломает boot: вызов закрывается стратегией', async () => {
    const parentId = await makeParent([{ id: 'call_shell', name: 'execute_shell' }]);

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => null,
      loadPendingApprovals: async () => {
        throw new Error('порт недоступен');
      },
    });

    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 1 });
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([]);
  });

  /**
   * ADR-155 (аддендум B2): решение человека уже зафиксировано — boot его
   * **не трогает** (даже если срок истёк): исполнять решение — дело резолвера
   * начала хода, а не старта инстанса. Без этого правила ответ, пришедший позже
   * дедлайна, превратился бы в tombstone.
   */
  it('вызов с зафиксированным решением остаётся открытым даже при истёкшем сроке', async () => {
    const parentId = await makeParent([{ id: 'call_shell', name: 'execute_shell' }]);
    const decided = approvalRecord('call_shell', {
      timeoutMs: 1000,
      askedAt: new Date(Date.now() - 60_000).toISOString(),
      decision: 'allow',
      decidedAt: new Date().toISOString(),
    });
    let dropped = 0;

    const result = await resumeOpenTaskCalls({
      sessionManager,
      eventBus,
      sessionId: parentId,
      resumeChild: async () => null,
      loadPendingApprovals: async () =>
        new Map<string, PendingApprovalRecord>([['call_shell', decided]]),
      dropPendingApproval: async () => {
        dropped += 1;
      },
    });

    expect(result).toEqual({ resumed: 0, failed: 0, tombstoned: 0 });
    expect(dropped).toBe(0);
    expect(await findOpenToolCalls(sessionManager, parentId)).toEqual([
      { id: 'call_shell', name: 'execute_shell' },
    ]);
  });
});

describe('writeClosePlans: снятие устаревшего disabled после доигрывания', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: BusEvent[];
  let unsubscribeAll: () => void;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-turn-repair-disabled-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribeAll = eventBus.subscribeAll((e) => events.push(e));
  });

  afterEach(async () => {
    unsubscribeAll();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Assistant-шаг с boot-маркером «осиротевшие вызовы» (как ставит recovery). */
  function makeDisabledOrphanStep(calls: Array<{ id: string; name: string }>): Message {
    const step = makeAssistant('батч', calls);
    step.disabled = true;
    step.metadata = { [MESSAGE_REPAIRED_METADATA_KEY]: ORPHAN_TOOL_CALLS_REPAIRED };
    return step;
  }

  /** Сессия: user + disabled-шаг с вызовами; уже закрытые вызовы — в истории. */
  async function makeSession(
    calls: Array<{ id: string; name: string }>,
    preClosed: Array<{ id: string; content: string }> = [],
  ): Promise<string> {
    const session = await sessionManager.createSession({ title: 'Disabled' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(session.id, makeDisabledOrphanStep(calls));
    for (const closed of preClosed) {
      await sessionManager.addMessage(session.id, makeToolResult(closed.id, closed.content));
    }
    return session.id;
  }

  function plan(callId: string): ClosePlan {
    return {
      call: { id: callId, name: 'execute_shell' },
      content: 'готово',
      metadata: { repair: 'repaired' },
      kind: 'resolved',
    };
  }

  it('два вызова, закрыт один → disabled остаётся', async () => {
    const sessionId = await makeSession([
      { id: 'call_1', name: 'execute_shell' },
      { id: 'call_2', name: 'execute_shell' },
    ]);

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    const session = (await sessionManager.getSession(sessionId))!;
    const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(true);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBe(ORPHAN_TOOL_CALLS_REPAIRED);
  });

  it('два вызова, закрыты оба → disabled снимается', async () => {
    const sessionId = await makeSession(
      [
        { id: 'call_1', name: 'execute_shell' },
        { id: 'call_2', name: 'execute_shell' },
      ],
      [{ id: 'call_1', content: 'первый готов' }],
    );

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_2')]);

    const session = (await sessionManager.getSession(sessionId))!;
    const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(false);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBeUndefined();
  });

  it('disabled без маркера orphan_tool_calls (ручное отключение) не снимается', async () => {
    const sessionId = await makeSession([{ id: 'call_1', name: 'execute_shell' }]);
    await sessionManager.mutateHistory(sessionId, (session) => {
      const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
      step.disabled = true;
      step.metadata = { user_disabled: true };
    });

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    const session = (await sessionManager.getSession(sessionId))!;
    const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(true);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBeUndefined();
    expect(step.metadata?.user_disabled).toBe(true);
  });

  it('опустевший metadata удаляется целиком (без пустого объекта)', async () => {
    const sessionId = await makeSession([{ id: 'call_1', name: 'execute_shell' }]);

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    const session = (await sessionManager.getSession(sessionId))!;
    const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(false);
    // Metadata содержал только маркер `repaired` — после удаления его нет вовсе.
    expect(step.metadata).toBeUndefined();
  });

  it('прочие поля metadata сохраняются при снятии маркера', async () => {
    const sessionId = await makeSession([{ id: 'call_1', name: 'execute_shell' }]);
    await sessionManager.mutateHistory(sessionId, (session) => {
      const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
      step.metadata = {
        [MESSAGE_REPAIRED_METADATA_KEY]: ORPHAN_TOOL_CALLS_REPAIRED,
        tool_chain: true,
        stream_id: 's1',
      };
    });

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    const session = (await sessionManager.getSession(sessionId))!;
    const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(false);
    expect(step.metadata).toEqual({ tool_chain: true, stream_id: 's1' });
  });

  // ── Инвариант 27: снятие `disabled` — видимая мутация → событие ──

  it('снятие disabled публикует message.updated с message_id и полным DTO шага', async () => {
    const sessionId = await makeSession([{ id: 'call_1', name: 'execute_shell' }]);

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    const step = (await sessionManager.getSession(sessionId))!.messages
      .find((m) => m.role === MessageRole.ASSISTANT)!;
    const updatedEvents = events.filter((e) => e.type === 'message.updated');
    expect(updatedEvents).toHaveLength(1);
    const data = updatedEvents[0]!.data as {
      message_id?: string;
      disabled?: boolean;
      message?: { disabled?: boolean; metadata?: Record<string, unknown> | null };
    };
    expect(data.message_id).toBe(step.id);
    // Полный DTO: бейдж «Шаг не отправлен модели» читает `disabled`/`metadata.repaired`.
    expect(data.message?.disabled).toBe(false);
    expect(data.message?.metadata?.repaired).toBeUndefined();
    // Плоское `disabled` — то, что читает UI (`isExcludedFromContext`): без него
    // шаг остался бы зачёркнутым («не уходит модели»), хотя сервер его не гасит.
    expect(data.disabled).toBe(false);
  });

  it('частичное закрытие (один из двух вызовов) не публикует message.updated', async () => {
    const sessionId = await makeSession([
      { id: 'call_1', name: 'execute_shell' },
      { id: 'call_2', name: 'execute_shell' },
    ]);

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    expect(events.filter((e) => e.type === 'message.updated')).toHaveLength(0);
    // Закрытый вызов по-прежнему публикует своё `message.added`.
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('ручное отключение (маркер не orphan_tool_calls) не публикует message.updated', async () => {
    const sessionId = await makeSession([{ id: 'call_1', name: 'execute_shell' }]);
    await sessionManager.mutateHistory(sessionId, (session) => {
      const step = session.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
      step.disabled = true;
      step.metadata = { user_disabled: true };
    });

    await writeClosePlans({ sessionManager, eventBus }, sessionId, [plan('call_1')]);

    expect(events.filter((e) => e.type === 'message.updated')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });
});
