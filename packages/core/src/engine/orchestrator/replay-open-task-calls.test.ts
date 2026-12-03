/**
 * ADR-155 п. 4/6: `orchestrator.replayOpenTaskCalls` — доигрывание открытых
 * `task`-вызовов сессии (дерево от корня при boot-восстановлении и ручном
 * «Продолжить»).
 *
 * Контракты:
 *  - итог ребёнка пишется `tool`-результатом **своего** вызова (тот же
 *    `tool_call_id`), конверт `<task_result>` + `<resumed>1</resumed>`;
 *  - занятый ребёнок → error-конверт `task.resume_failed` (`resume_failed` в
 *    метаданных), прогона нет;
 *  - ребёнок упал (агент/провайдер недоступен) → error-конверт run-статуса;
 *  - маркер `currentStream` ребёнка ставится на прогон и снимается после,
 *    блокировка освобождается;
 *  - повторный вызов ничего не доигрывает (идемпотентность);
 *  - без `sessionManager` — no-op без падения (урезанные сборки/тесты).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import type { ProviderConfig } from '@itphx/synth-shared';
import { ChatOrchestrator } from '../orchestrator.js';
import type { ContextBuilder } from '../context/builder.js';
import type { AgentRegistry } from '../agents/registry.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import { createToolRegistry } from '../tools/index.js';
import { BaseProvider, ProviderFactory } from '../../providers/base.js';
import type { LLMChunk, LLMResponse } from '@itphx/synth-shared';
import { t as sm } from '../system-messages.js';

/** Успешный провайдер resume: финальный ответ без tool-calls. */
class MockReplayOkProvider extends BaseProvider {
  constructor() {
    super({ url: '', apiKey: '', model: 'm', name: 'mockres', type: 'mockres' });
  }

  async chat(): Promise<LLMResponse> {
    return {
      content: 'REPLAYED OK',
      model: this.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    } as LLMResponse;
  }

  async *chatAsync(): AsyncGenerator<LLMChunk> {
    yield { isFinal: true, content: 'REPLAYED OK', toolCalls: [] } as LLMChunk;
  }

  getProviderName(): string { return 'mockres'; }
}

function makeAgentRegistry(): AgentRegistry {
  return {
    get: (id: string) => (id === 'explore'
      ? { id, agentMode: ['subagent'], maxSteps: 2 }
      : undefined),
    getSubagents: () => [{ id: 'explore' }],
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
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

function makeAssistant(calls: Array<{ id: string; name: string }>): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('батч')],
    content: 'батч',
    toolCalls: calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: '{}' },
    })),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('orchestrator.replayOpenTaskCalls (ADR-155 п. 4/6)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let orchestrator: ChatOrchestrator;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-replay-task-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    ProviderFactory.register('mockres', MockReplayOkProvider);
    orchestrator = new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: {
        buildSystemPrompt: async () => 'system prompt',
        buildBaseBlocks: async () => [
          { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
        ],
      } as unknown as ContextBuilder,
      providerLoader: (name: string) =>
        ({ name, type: name, baseUrl: '', apiKey: '', defaultModel: 'm' } as unknown as ProviderConfig),
      defaultWorkingDir: tmpDir,
      agentRegistry: makeAgentRegistry(),
      toolRegistry: createToolRegistry(),
    });
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('mockres');
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Родитель с открытым `task`-вызовом + ребёнок по durable-связке. */
  async function makeParentWithChild(opts?: {
    callId?: string;
    childAgentRole?: string;
    childProvider?: string;
  }): Promise<{ parentId: string; childId: string }> {
    const callId = opts?.callId ?? 'call_task';
    const parent = await sessionManager.createSession({
      title: 'Parent',
      settings: { provider: 'mockres', model: 'm' },
    });
    await sessionManager.addMessage(parent.id, makeUser('запусти задачу'));
    await sessionManager.addMessage(parent.id, makeAssistant([{ id: callId, name: 'task' }]));
    const child = await sessionManager.createSession({
      title: 'Subtask',
      parentId: parent.id,
      parentCallId: callId,
      sessionOrigin: 'subagent',
      settings: {
        provider: opts?.childProvider ?? 'mockres',
        model: 'm',
        agentRole: opts?.childAgentRole ?? 'explore',
      },
    });
    await sessionManager.addMessage(child.id, makeUser('проанализируй код'));
    return { parentId: parent.id, childId: child.id };
  }

  it('успешный resume: tool-результат с того же вызова, маркер снят, лок свободен', async () => {
    const { parentId, childId } = await makeParentWithChild();

    const result = await orchestrator.replayOpenTaskCalls(parentId);

    expect(result).toEqual({ resumed: 1, failed: 0, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_task');
    expect(tool.content).toContain('<task_result>');
    expect(tool.content).toContain('<resumed>1</resumed>');
    expect(tool.content).toContain('REPLAYED OK');
    expect(tool.metadata?.child_session_id).toBe(childId);
    expect(tool.metadata?.resumed).toBe(true);
    expect(tool.metadata?.resume_status).toBe('completed');

    // Маркер активности и блокировка ребёнка сняты (иначе UI видит «работает»).
    const child = await sessionManager.getSessionMeta(childId);
    expect(child?.currentStream).toBeUndefined();
    expect(await sessionManager.acquireLock(childId, 'after-replay')).toBe(true);
    await sessionManager.releaseLock(childId, 'after-replay');
    // Попытка хода ребёнка записывалась (`recovery`, ADR-149), а успешный
    // финал прогона её сбросил (`resetChildRecoveryBudget`: успешный ход не
    // должен копить попытки между прогонами).
    const afterLocks = await sessionManager.getSessionMeta(childId);
    expect(afterLocks?.status.recovery).toBeUndefined();
  });

  it('занятый ребёнок → error-конверт task.resume_failed, прогона нет', async () => {
    const { parentId, childId } = await makeParentWithChild();
    await sessionManager.mutateMeta(childId, (meta) => {
      meta.currentStream = {
        streamId: 'stream-busy',
        turnId: childId,
        message: 'работа',
        agentRole: 'explore',
        startedAt: nowISO(),
        cancelled: false,
        owner: 'other-instance',
      };
    });

    const result = await orchestrator.replayOpenTaskCalls(parentId);

    expect(result).toEqual({ resumed: 0, failed: 1, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.toolCallId).toBe('call_task');
    expect(tool.content).toContain('<status>error</status>');
    expect(tool.content).toContain('<resumable>true</resumable>');
    expect(tool.content).toContain(sm('task.resume_failed', { type: 'resume', error: 'resume unavailable' }));
    expect(tool.metadata?.resume_failed).toBe(true);
    expect(tool.metadata?.child_session_id).toBe(childId);
    // Чужой маркер не тронут: прогона не было.
    const child = await sessionManager.getSessionMeta(childId);
    expect(child?.currentStream?.streamId).toBe('stream-busy');
  });

  it('ребёнок упал (агент недоступен) → error-конверт статуса прогона', async () => {
    const { parentId, childId } = await makeParentWithChild({ childAgentRole: 'nope' });

    const result = await orchestrator.replayOpenTaskCalls(parentId);

    // Вызов закрыт реальным результатом resume-прогона (он состоялся и упал).
    expect(result).toEqual({ resumed: 1, failed: 0, tombstoned: 0 });
    const parent = (await sessionManager.getSession(parentId))!;
    const tool = parent.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(tool.content).toContain('<status>error</status>');
    expect(tool.metadata?.child_session_id).toBe(childId);
    expect(tool.metadata?.resume_status).toBe('failed');
    // Маркер снят и в этом исходе (finally).
    expect((await sessionManager.getSessionMeta(childId))?.currentStream).toBeUndefined();
    // Провал прогона попытку не сбрасывает — бюджет `recovery` учитывает её
    // (иначе авто-цикл «рестарт → доигрывание» был бы бесконечным).
    expect((await sessionManager.getSessionMeta(childId))?.status.recovery?.attempts).toBe(1);
  });

  it('идемпотентность: второй вызов ничего не доигрывает', async () => {
    const { parentId } = await makeParentWithChild();

    const first = await orchestrator.replayOpenTaskCalls(parentId);
    const before = (await sessionManager.getSession(parentId))!.messages.length;
    const second = await orchestrator.replayOpenTaskCalls(parentId);

    expect(first.resumed).toBe(1);
    expect(second).toEqual({ resumed: 0, failed: 0, tombstoned: 0 });
    expect((await sessionManager.getSession(parentId))!.messages.length).toBe(before);
  });

  it('параллельные запросы не дают второго tool-результата на тот же вызов', async () => {
    const { parentId } = await makeParentWithChild();

    const [a, b] = await Promise.all([
      orchestrator.replayOpenTaskCalls(parentId),
      orchestrator.replayOpenTaskCalls(parentId),
    ]);

    // Ровно один проход дошёл до ребёнка (второй пропущен встроенным guard'ом).
    expect(a.resumed + b.resumed).toBe(1);
    const tools = (await sessionManager.getSession(parentId))!.messages
      .filter((m) => m.role === MessageRole.TOOL && m.toolCallId === 'call_task');
    expect(tools).toHaveLength(1);
  });

  it('нет открытых вызовов → нули', async () => {    const session = await sessionManager.createSession({ title: 'Plain' });
    await sessionManager.addMessage(session.id, makeUser('привет'));
    await sessionManager.addMessage(session.id, makeAssistant([]));

    expect(await orchestrator.replayOpenTaskCalls(session.id)).toEqual({
      resumed: 0,
      failed: 0,
      tombstoned: 0,
    });
  });

  it('не-task-вызовы закрываются tombstone, доигрывание task идёт рядом', async () => {
    const parent = await sessionManager.createSession({
      title: 'Parent',
      settings: { provider: 'mockres', model: 'm' },
    });
    await sessionManager.addMessage(parent.id, makeAssistant([
      { id: 'call_shell', name: 'execute_shell' },
      { id: 'call_task', name: 'task' },
    ]));
    const child = await sessionManager.createSession({
      title: 'Subtask',
      parentId: parent.id,
      parentCallId: 'call_task',
      sessionOrigin: 'subagent',
      settings: { provider: 'mockres', model: 'm', agentRole: 'explore' },
    });
    await sessionManager.addMessage(child.id, makeUser('работай'));

    const result = await orchestrator.replayOpenTaskCalls(parent.id);

    expect(result).toEqual({ resumed: 1, failed: 0, tombstoned: 1 });
    const tools = (await sessionManager.getSession(parent.id))!.messages
      .filter((m) => m.role === MessageRole.TOOL);
    expect(tools.map((m) => m.toolCallId)).toEqual(['call_shell', 'call_task']);
    // ADR-155 (аддендум): `execute_shell` — побочные эффекты (`recovery: 'tombstone'`),
    // поэтому текст не «результат потерян», а «вызов мог выполниться».
    expect(tools[0]!.content).toBe(sm('tool.result_unknown_side_effects'));
    expect(tools[0]!.metadata?.recovery).toBe('tombstone');
  });

  it('без sessionManager — no-op без падения', async () => {
    const broken = new ChatOrchestrator({
      sessionManager: undefined as unknown as SessionManager,
      eventBus,
      contextBuilder: {
        buildSystemPrompt: async () => 'system prompt',
        buildBaseBlocks: async () => [],
      } as unknown as ContextBuilder,
      providerLoader: (name: string) =>
        ({ name, type: name, baseUrl: '', apiKey: '', defaultModel: 'm' } as unknown as ProviderConfig),
      defaultWorkingDir: tmpDir,
      agentRegistry: makeAgentRegistry(),
      toolRegistry: createToolRegistry(),
    });

    await expect(broken.replayOpenTaskCalls('any')).resolves.toEqual({
      resumed: 0,
      failed: 0,
      tombstoned: 0,
    });
  });
});
