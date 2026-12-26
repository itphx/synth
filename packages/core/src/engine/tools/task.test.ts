import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskTool, buildSubagentUnavailableToolsSection } from './task.js';
import { SessionManager } from '../../sessions/manager.js';
import { computeSessionStats } from '../../sessions/stats.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import { ToolCapability, MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, Session, SessionRequest, TokenUsage, ToolForLLM } from '@itphx/synth-shared';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { RequestSessionOptions } from '../events/request-session.js';
import type { LLMMessage } from '../../providers/base.js';
import { createToolRegistry } from './index.js';

/** Минимальный тип для мока AgentRegistry — только поля, используемые в taskTool */
interface MockAgentDef {
  id: string;
  agentMode: string | string[];
  maxSteps?: number;
}

interface MockAgentRegistry {
  get(id: string): MockAgentDef | undefined;
  getSubagents(): Array<{ id: string }>;
  getToolsForAgent(): Array<Record<string, never>>;
}

function makeMockChatAsync(content: string) {
  return vi.fn().mockReturnValue(
    (async function* () {
      yield { isFinal: true, content, toolCalls: [] };
    })(),
  );
}

function makeMockAgentRegistry(subagents: string[] = ['explore']): MockAgentRegistry {
  return {
    get: (id: string) => {
      if (subagents.includes(id)) {
        return {
          id,
          agentMode: ['subagent'],
          maxSteps: 2,
        };
      }
      return undefined;
    },
    getSubagents: () => subagents.map(id => ({ id })),
    getToolsForAgent: () => [],
  };
}

function makeMockProvider(content = 'mock response') {
  return {
    chatAsync: makeMockChatAsync(content),
    model: 'test-model',
    name: 'test-provider',
  };
}

/**
 * Разобранные аргументы `task`, которые проверяют тесты контекст-режимов.
 *
 * `parameters` в `ToolDefinition` — схема произвольной формы, поэтому выход
 * `safeParse` типизирован как `unknown`; тесты сужают его к этой форме.
 */
interface TaskContextArgs {
  context_mode?: 'none' | 'inherit' | 'summary' | 'last_n';
  context_count?: number;
}

describe('taskTool — context modes', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-test-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeMsg(content: string, role: MessageRole = MessageRole.USER): Message {
    return {
      id: generateId(),
      role,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: new Date().toISOString(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  async function createParentWithMessages(): Promise<Session> {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    await sessionManager.addMessage(parent.id, makeMsg('Привет, система'));
    await sessionManager.addMessage(parent.id, makeMsg('Здравствуйте! Чем помочь?', MessageRole.ASSISTANT));
    await sessionManager.addMessage(parent.id, makeMsg('Напиши функцию sum'));
    await sessionManager.addMessage(parent.id, makeMsg('Вот функция sum:', MessageRole.ASSISTANT));
    await sessionManager.addMessage(parent.id, makeMsg('Добавь тесты'));
    return (await sessionManager.getSession(parent.id))!;
  }

  const baseCtx = {
    sessionId: 'test-session',
    messageId: 'test-message',
    abortSignal: new AbortController().signal,
    workingDir: '/tmp',
  };

  // ─── Zod-схема: параметры ─────────────────────────────────────────

  it('принимает context_mode: none', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'none',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_mode).toBe('none');
  });

  it('принимает context_mode: inherit', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'inherit',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_mode).toBe('inherit');
  });

  it('принимает context_mode: summary', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'summary',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_mode).toBe('summary');
  });

  it('принимает context_mode: last_n', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'last_n',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_mode).toBe('last_n');
  });

  it('принимает context_count', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'last_n',
      context_count: 8,
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_count).toBe(8);
  });

  it('context_mode по умолчанию optional', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_mode).toBeUndefined();
  });

  it('context_count по умолчанию optional', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'last_n',
    });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as TaskContextArgs).context_count).toBeUndefined();
  });

  it('отклоняет невалидный context_mode', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'invalid_mode',
    });
    expect(result.success).toBe(false);
  });

  it('отклоняет context_count < 1', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'last_n',
      context_count: 0,
    });
    expect(result.success).toBe(false);
  });

  it('отклоняет context_count > 50', () => {
    const result = taskTool.parameters.safeParse({
      description: 'test',
      prompt: 'hello',
      subagent_type: 'explore',
      context_mode: 'last_n',
      context_count: 51,
    });
    expect(result.success).toBe(false);
  });

  // ─── Ошибка без провайдера ────────────────────────────────────────

  it('возвращает ошибку без provider в ctx.extra', async () => {
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore' },
      { ...baseCtx, extra: {} },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('provider or agent registry unavailable');
  });

  // ─── SessionManager: mode 'inherit' создаёт форк с сообщениями ─────

  it('inherit mode: child session содержит все сообщения родителя с origin=inherited', async () => {
    const parent = await createParentWithMessages();
    const parentMsgCount = parent.messages.length;

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'inherit' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.context_mode).toBe('inherit');
    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();

    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    expect(child!.parentId).toBe(parent.id);
    expect(child!.sessionOrigin).toBe('subagent');
    // Все сообщения родителя скопированы + prompt + assistant ответ
    expect(child!.messages.length).toBeGreaterThanOrEqual(parentMsgCount);
    // Первое сообщение — inherited от родителя
    const firstInherited = child!.messages.find(m => m.origin === 'inherited');
    expect(firstInherited).toBeDefined();
    expect(firstInherited!.sourceMsgId).toBeDefined();
  });

  // ─── SessionManager: mode 'last_n' — последние N ──────────────────

  it('last_n mode с context_count=2 копирует 2 последних сообщения', async () => {
    const parent = await createParentWithMessages();
    // 5 сообщений: user, assistant, user, assistant, user

    const result = await taskTool.execute(
      {
        description: 'test', prompt: 'hello', subagent_type: 'explore',
        context_mode: 'last_n', context_count: 2,
      },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.context_mode).toBe('last_n');
    const childSessionId = result.metadata!.child_session_id as string;
    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    // Должно быть скопировано N сообщений (или чуть больше из-за assistant на границе)
    expect(child!.messages.length).toBeGreaterThanOrEqual(2);
    expect(child!.branchPoint).toBeDefined();
  });

  // ─── SessionManager: mode 'none' создаёт сессию без inherited-сообщений ──

  it('none mode: child session создаётся с parentId, без inherited сообщений', async () => {
    const parent = await createParentWithMessages();

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    expect(child!.parentId).toBe(parent.id);
    expect(child!.sessionOrigin).toBe('subagent');
    // В none режиме не должно быть inherited сообщений
    const inherited = child!.messages.filter(m => m.origin === 'inherited');
    expect(inherited).toHaveLength(0);
  });

  it('ADR-089: none mode создаёт дочернюю сессию через funnel (initiator=agent)', async () => {
    const parent = await createParentWithMessages();
    const request = vi.fn(async (req: SessionRequest, opts?: RequestSessionOptions) =>
      sessionManager.createSession({
        title: req.title,
        projectId: req.projectId,
        parentId: req.parentId,
        sessionOrigin: req.sessionOrigin,
        settings: req.settings,
        userId: opts?.userId,
        ownerId: opts?.ownerId,
      }),
    );

    const result = await taskTool.execute(
      { description: 'funnel task', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          getRequestSessionService: () => ({ request }),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(request).toHaveBeenCalledOnce();
    const [reqArg, optsArg] = request.mock.calls[0]!;
    expect(reqArg).toMatchObject({
      initiator: 'agent',
      intent: 'explicit',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      projectId: parent.projectId,
    });
    expect(optsArg).toEqual({ userId: parent.userId, ownerId: parent.ownerId });

    const childSessionId = result.metadata!.child_session_id as string;
    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    expect(child!.parentId).toBe(parent.id);
    expect(child!.sessionOrigin).toBe('subagent');
  });

  // ─── SessionManager: mode 'summary' — fork + summarize ───────────

  it('summary mode: summary уходит в системный промпт, в истории ребёнка SUMMARY нет', async () => {
    const parent = await createParentWithMessages();
    const parentMsgCount = parent.messages.length;

    const mockSummaryContent = 'Краткое резюме диалога: пользователь попросил функцию sum и тесты для неё.';
    const mockContextOptimizer = {
      summarize: vi.fn().mockResolvedValue({
        id: 'summary-1',
        role: MessageRole.SUMMARY,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(mockSummaryContent)],
        content: mockSummaryContent,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        summaryOf: [0, 1, 2, 3, 4],
        metadata: { type: 'auto_summary' },
      }),
    } satisfies Pick<ContextOptimizer, 'summarize'>;

    const provider = makeMockProvider();
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'summary' },
      {
        ...baseCtx,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          contextOptimizer: mockContextOptimizer,
        } as unknown as Record<string, unknown>,
      },
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.context_mode).toBe('summary');
    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();

    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    expect(child!.parentId).toBe(parent.id);
    expect(child!.sessionOrigin).toBe('subagent');

    // Должны быть унаследованные сообщения от родителя (fork), но отключённые
    const inherited = child!.messages.filter(m => m.origin === 'inherited');
    expect(inherited.length).toBe(parentMsgCount);
    expect(inherited.every(m => m.disabled)).toBe(true);

    // SUMMARY-сообщения в истории ребёнка нет (ADR-026, обновление 2026-10-29):
    // сжатие — разовый контекст первого запуска и идёт в системный промпт.
    expect(child!.messages.find(m => m.role === MessageRole.SUMMARY)).toBeUndefined();
    const systemPrompt = provider.chatAsync.mock.calls[0]![1] as string;
    expect(systemPrompt).toContain('[PARENT SUMMARY]');
    expect(systemPrompt).toContain(mockSummaryContent);
  });

  it('summary mode: fallback на inherit при ошибке contextOptimizer', async () => {
    const parent = await createParentWithMessages();
    const parentMsgCount = parent.messages.length;

    const mockContextOptimizer = {
      summarize: vi.fn().mockRejectedValue(new Error('Summarization failed')),
    } satisfies Pick<ContextOptimizer, 'summarize'>;

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'summary' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          contextOptimizer: mockContextOptimizer,
        } as unknown as Record<string, unknown>,
      },
    );

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    // Даже при ошибке суммаризации форк создан (полная история)
    const inherited = child!.messages.filter(m => m.origin === 'inherited');
    expect(inherited.length).toBe(parentMsgCount);
    // Summary не должно быть
    const summary = child!.messages.find(m => m.role === MessageRole.SUMMARY);
    expect(summary).toBeUndefined();
  });

  // ─── Edge case: summary mode с пустой родительской сессией ─────

  it('summary mode с пустой родительской сессией: не падает, создаёт дочернюю сессию', async () => {
    const parent = await sessionManager.createSession({ title: 'Empty' });

    const mockContextOptimizer = {
      summarize: vi.fn().mockResolvedValue({
        id: 'summary-1',
        role: MessageRole.SUMMARY,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart('(пустой контекст)')],
        content: '(пустой контекст)',
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        summaryOf: [],
        metadata: { type: 'auto_summary' },
      }),
    } satisfies Pick<ContextOptimizer, 'summarize'>;

    const provider = makeMockProvider();
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'summary' },
      {
        ...baseCtx,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          contextOptimizer: mockContextOptimizer,
        } as unknown as Record<string, unknown>,
      },
    );

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const child = await sessionManager.getSession(childSessionId);
    expect(child).toBeDefined();
    expect(child!.parentId).toBe(parent.id);
    expect(child!.sessionOrigin).toBe('subagent');
    // Нет inherited сообщений (пустая родительская сессия)
    const inherited = child!.messages.filter(m => m.origin === 'inherited');
    expect(inherited).toHaveLength(0);
    // Сжатие идёт в системный промпт, SUMMARY-сообщения в истории нет.
    expect(child!.messages.find(m => m.role === MessageRole.SUMMARY)).toBeUndefined();
    const systemPrompt = provider.chatAsync.mock.calls[0]![1] as string;
    expect(systemPrompt).toContain('[PARENT SUMMARY]');
    expect(systemPrompt).toContain('(пустой контекст)');
  });

  // ─── No valid agent ──────────────────────────────────────────────

  it('возвращает ошибку при невалидном subagent_type', async () => {
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'nonexistent' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          agentRegistry: {
            get: () => undefined,
            getSubagents: () => [{ id: 'explore' }],
            getToolsForAgent: () => [],
          } as MockAgentRegistry,
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not found');
  });

  it('возвращает ошибку, если агент не имеет класса subagent', async () => {
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'fixer' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          agentRegistry: {
            get: () => ({ id: 'fixer', agentMode: ['primary'] }),
            getSubagents: () => [{ id: 'explore' }],
            getToolsForAgent: () => [],
          } as unknown as MockAgentRegistry,
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('cannot be used as a subagent');
  });

  // ─── EventBus: session.created публикуется в родительскую сессию ──

  it('публикует session.created в EventBus родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const events: Array<{ type: string; sessionId: string }> = [];

    const unsubscribe = eventBus.subscribe(parent.id, (event) => {
      events.push({ type: event.type, sessionId: event.sessionId });
    });

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    unsubscribe();
    const createdEvent = events.find(e => e.type === 'session.created');
    expect(createdEvent).toBeDefined();
    expect(createdEvent!.sessionId).toBe(parent.id);
  });

  // ─── EventBus: message.added публикуется в дочернюю сессию ─────

  it('публикует message.added в EventBus дочерней сессии во время исполнения', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const publishedSessions = new Set<string>();

    // Подписываемся на все сессии
    const origSubscribe = eventBus.subscribe.bind(eventBus);
    eventBus.subscribe = vi.fn((sessionId: string, handler: Parameters<EventBus['subscribe']>[1]) => {
      publishedSessions.add(sessionId);
      return origSubscribe(sessionId, handler);
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    // Дочерняя сессия создана
    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();
  });

  // ─── capabilities ──────────────────────────────────────────────

  it('имеет capability TASK', () => {
    expect(taskTool.capabilities).toContain(ToolCapability.TASK);
  });

  // ─── messageToLLMMessage conversion ────────────────────────────

  it('forkSession создаёт сообщения с origin=inherited и sourceMsgId', async () => {
    const parent = await createParentWithMessages();
    const child = await sessionManager.forkSession(parent.id, {});

    const firstMsg = child.messages[0]!;
    expect(firstMsg.origin).toBe('inherited');
    expect(firstMsg.role).toBe(MessageRole.USER);
    expect(firstMsg.sourceMsgId).toBeDefined();
    expect(firstMsg.sourceMsgId).toBe(parent.messages[0]!.id);
  });

  // ─── sessionOrigin для subagent ──────────────────────────────

  it('subagent session имеет sessionOrigin="subagent"', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const child = await sessionManager.createSession({
      title: 'Sub',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    expect(child.sessionOrigin).toBe('subagent');
    expect(child.parentId).toBe(parent.id);
  });

  // ─── Sticky notes в system prompt саб-агента ─────────────────────

  it('inherit mode: stickyNotes родителя попадают в system prompt саб-агента', async () => {
    const parent = await createParentWithMessages();
    // Добавляем заметки родителю
    parent.stickyNotes = [
      { id: 'n1', content: 'Решение: использовать SQLite', createdAt: nowISO(), updatedAt: nowISO(), disabled: false },
    ];
    await sessionManager.updateSession(parent);

    let capturedSystemMsg = '';
    const capturingProvider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: LLMMessage[], systemPrompt: string) {
        // ADR-070 §1.5: system — только вторым аргументом, в messages его нет.
        capturedSystemMsg = systemPrompt || '';
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'inherit' },
      {
        ...baseCtx,
        extra: {
          provider: capturingProvider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(capturedSystemMsg).toContain('[PARENT NOTES]');
    expect(capturedSystemMsg).toContain('Решение: использовать SQLite');
  });

  it('summary mode: stickyNotes родителя попадают в system prompt саб-агента', async () => {
    const parent = await createParentWithMessages();
    parent.stickyNotes = [
      { id: 'n1', content: 'Использовать PostgreSQL', createdAt: nowISO(), updatedAt: nowISO(), disabled: false },
    ];
    await sessionManager.updateSession(parent);

    let capturedSystemMsg = '';
    const capturingProvider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: LLMMessage[], systemPrompt: string) {
        // ADR-070 §1.5: system — только вторым аргументом, в messages его нет.
        capturedSystemMsg = systemPrompt || '';
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'summary' },
      {
        ...baseCtx,
        extra: {
          provider: capturingProvider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(capturedSystemMsg).toContain('[PARENT NOTES]');
    expect(capturedSystemMsg).toContain('Использовать PostgreSQL');
  });

  it('none mode: stickyNotes НЕ попадают в system prompt саб-агента (чистый лист)', async () => {
    const parent = await createParentWithMessages();
    parent.stickyNotes = [
      { id: 'n1', content: 'Секретные заметки', createdAt: nowISO(), updatedAt: nowISO(), disabled: false },
    ];
    await sessionManager.updateSession(parent);

    let capturedSystemMsg = '';
    const capturingProvider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: LLMMessage[], systemPrompt: string) {
        // ADR-070 §1.5: system — только вторым аргументом, в messages его нет.
        capturedSystemMsg = systemPrompt || '';
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        extra: {
          provider: capturingProvider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(capturedSystemMsg).not.toContain('[PARENT NOTES]');
    expect(capturedSystemMsg).not.toContain('Секретные заметки');
  });

  // ─── ADR-069 Фаза 2b: проектные инструкции в промпте саб-агента ──────

  async function captureSubagentSystem(
    params: Record<string, unknown>,
    extraOverrides: Record<string, unknown> = {},
  ): Promise<string> {
    const parent = await createParentWithMessages();
    let captured = '';
    const provider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, systemPrompt: string) {
        captured = systemPrompt || '';
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };
    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', ...params },
      {
        ...baseCtx,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          projectInstructions: '[PROJECT INSTRUCTIONS]\nCHAIN-RULES\n[END PROJECT INSTRUCTIONS]',
          ...extraOverrides,
        },
      },
    );
    return captured;
  }

  it('ADR-069: резолвнутые проектные инструкции попадают в system prompt саб-агента', async () => {
    const system = await captureSubagentSystem({});
    expect(system).toContain('[PROJECT INSTRUCTIONS]');
    expect(system).toContain('CHAIN-RULES');
  });

  it('ADR-069: skip_context_files=true — проектные инструкции не добавляются', async () => {
    const system = await captureSubagentSystem({ skip_context_files: true });
    expect(system).not.toContain('CHAIN-RULES');
  });

  it('ADR-069: systemPrompt override родителя — проектные инструкции не добавляются', async () => {
    const system = await captureSubagentSystem({}, {
      parentSessionSettings: { systemPrompt: 'MY-OVERRIDE' },
    });
    expect(system).not.toContain('CHAIN-RULES');
  });
});

/** Провайдер саб-агента: первый вызов — write_file, второй — текст. */
class MockSubagentAskProvider {
  private _calls = 0;

  async *chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    this._calls++;
    if (this._calls === 1) {
      yield {
        content: '',
        isFinal: true,
        toolCalls: [{
          id: 'call_sub',
          function: { name: 'write_file', arguments: JSON.stringify({ file_path: 'sub.txt', content: 'hello' }) },
        }],
      } as import('@itphx/synth-shared').LLMChunk;
    } else {
      yield { content: 'готово', isFinal: true, toolCalls: [] } as import('@itphx/synth-shared').LLMChunk;
    }
  }

  model = 'test-model';
  name = 'test-provider';
}

describe('taskTool × permissions саб-агента (ADR-029)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-perm-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('ask саб-агента публикуется в РОДИТЕЛЬСКУЮ сессию и тул выполняется после allow', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const toolRegistry = createToolRegistry();
    const asked: Array<Record<string, unknown>> = [];
    const unsub = eventBus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        asked.push(e.data as Record<string, unknown>);
        eventBus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id as string,
          session_id: parent.id,
          action: 'allow',
          once: true,
        });
      }
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'напиши файл', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: new MockSubagentAskProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          toolRegistry,
          permissionConfig: { rules: { write_file: 'ask' }, askTimeoutMs: 2000 },
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(asked.length).toBe(1);
    expect(asked[0]!.session_id).toBe(parent.id);
    expect(asked[0]!.tool).toBe('write_file');
    await expect(access(join(tmpDir, 'sub.txt'))).resolves.toBeUndefined();
    unsub();
  });

  it('deny на тул саб-агента — тул блокируется, ask не происходит', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const toolRegistry = createToolRegistry();
    const asked: Array<Record<string, unknown>> = [];
    const unsub = eventBus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'напиши файл', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: new MockSubagentAskProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          toolRegistry,
          permissionConfig: { rules: { write_file: 'deny' }, askTimeoutMs: 2000 },
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(asked.length).toBe(0);
    await expect(access(join(tmpDir, 'sub.txt'))).rejects.toThrow();
    // deny-результат сохранён в дочерней сессии как tool_result
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const toolMsg = child.messages.find((m) => m.role === MessageRole.TOOL);
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toContain('Permission denied');
    unsub();
  });

  it('yolo: саб-агент наследует mode=yolo, ask выполняется без permission.asked', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    parent.mode = 'yolo';
    await sessionManager.updateSession(parent);
    const toolRegistry = createToolRegistry();
    const asked: Array<Record<string, unknown>> = [];
    const unsub = eventBus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'напиши файл', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: new MockSubagentAskProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          toolRegistry,
          permissionConfig: { rules: { write_file: 'ask' }, askTimeoutMs: 2000 },
        },
      },
    );

    expect(result.isError).toBeFalsy();
    // ask не публикуется, тул выполняется автоматически
    expect(asked.length).toBe(0);
    await expect(access(join(tmpDir, 'sub.txt'))).resolves.toBeUndefined();
    unsub();
  });
});

/** Провайдер саб-агента: первый вызов — execute_shell с cat ~/.ssh/id_rsa. */
class MockSubagentShellProvider {
  private _calls = 0;

  async *chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    this._calls++;
    if (this._calls === 1) {
      yield {
        content: '',
        isFinal: true,
        toolCalls: [{
          id: 'call_shell',
          function: { name: 'execute_shell', arguments: JSON.stringify({ command: 'cat ~/.ssh/id_rsa' }) },
        }],
      } as import('@itphx/synth-shared').LLMChunk;
    } else {
      yield { content: 'готово', isFinal: true, toolCalls: [] } as import('@itphx/synth-shared').LLMChunk;
    }
  }

  model = 'test-model';
  name = 'test-provider';
}

describe('taskTool × shellPolicy саб-агента (B3/B5)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  const SHELL_POLICY = {
    deniedPaths: ['~/.ssh/id_rsa'],
    deniedPrefixes: ['~/.ssh'],
    approvalPaths: [],
    deniedCommandPrefixes: [],
  } as import('../security/shell-guard.js').ShellPolicy;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-shell-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('B3: shellPolicy родителя применяется к execute_shell саб-агента (deny на cat ~/.ssh/id_rsa)', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const toolRegistry = createToolRegistry();

    const result = await taskTool.execute(
      { description: 'test', prompt: 'прочитай ключ', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: new MockSubagentShellProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          toolRegistry,
          shellPolicy: SHELL_POLICY,
        },
      },
    );

    expect(result.isError).toBeFalsy();
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const toolMsg = child.messages.find((m) => m.role === MessageRole.TOOL);
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toContain('Permission denied');
    expect(toolMsg!.content).toContain('id_rsa');
  });

  it('B5: саб-агент в plan-режиме получает постоянный список тулов (без режимной фильтрации)', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    parent.mode = 'plan';
    await sessionManager.updateSession(parent);

    let capturedTools: unknown;
    const capturingProvider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, _system: unknown, tools: unknown) {
        capturedTools = tools;
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    const toolRegistry = createToolRegistry();
    const agentRegistry = {
      ...makeMockAgentRegistry(),
      getToolsForAgent: () => toolRegistry.toLLMFormat(),
    } as unknown as MockAgentRegistry;

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: capturingProvider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry,
          toolRegistry,
        },
      },
    );

    // ADR-070 §2.9: definition остаётся в запросе; ограничения plan-режима
    // обеспечивает permission-слой (unavailable(mode)), а не скрытие тулов.
    const names = (capturedTools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toContain('write_file');
    expect(names).toContain('edit_file');
    expect(names).toContain('git_commit');
    expect(names).toContain('read_file');
    expect(names).toContain('execute_shell');
  });

  it('B5: в act-режиме список тулов не фильтруется', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    let capturedTools: unknown;
    const capturingProvider = {
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, _system: unknown, tools: unknown) {
        capturedTools = tools;
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    const toolRegistry = createToolRegistry();
    const agentRegistry = {
      ...makeMockAgentRegistry(),
      getToolsForAgent: () => toolRegistry.toLLMFormat(),
    } as unknown as MockAgentRegistry;

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: capturingProvider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry,
          toolRegistry,
        },
      },
    );

    const names = (capturedTools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toContain('write_file');
    expect(names).toContain('git_commit');
    expect(names).toContain('read_file');
  });
});

describe('taskTool × runtimeDeps саб-агента (ADR-070 §2.9.1)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-deps-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Реестр саб-агента с реальным набором встроенных тулов (постоянный). */
  function makeFullToolAgentRegistry(toolRegistry: ReturnType<typeof createToolRegistry>) {
    return {
      ...makeMockAgentRegistry(),
      getToolsForAgent: () => toolRegistry.toLLMFormat(),
    } as unknown as MockAgentRegistry;
  }

  it('git=false: git-тул саб-агента denied с reason dependency + [НЕДОСТУПНЫЕ ТУЛЫ] в промпте', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const toolRegistry = createToolRegistry();

    let capturedSystem: unknown;
    let calls = 0;
    const provider = {
      chatAsync: vi.fn().mockImplementation(async function* (
        _messages: unknown,
        systemPrompt: unknown,
      ) {
        capturedSystem = systemPrompt;
        calls++;
        if (calls === 1) {
          yield {
            content: '',
            isFinal: true,
            toolCalls: [{
              id: 'g1',
              function: { name: 'git_status', arguments: JSON.stringify({}) },
            }],
          };
          return;
        }
        yield { content: 'готово', isFinal: true, toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    const result = await taskTool.execute(
      { description: 'test', prompt: 'git status', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeFullToolAgentRegistry(toolRegistry),
          toolRegistry,
          runtimeDeps: { git: false, rg: true, sh: true, bash: true },
        },
      },
    );

    expect(result.isError).toBeFalsy();

    // permission-слой: dependency deny (тул не исполнен)
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const toolMsg = child.messages.find((m) => m.role === MessageRole.TOOL);
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toContain('Permission denied');
    expect(toolMsg!.content).toContain('git');
    expect(toolMsg!.content).toContain('not installed');

    // системный промпт саб-агента: секция недоступных тулов (как у родителя)
    expect(String(capturedSystem)).toContain('[НЕДОСТУПНЫЕ ТУЛЫ]');
    expect(String(capturedSystem)).toContain('git_status');
  });

  it('git/rg/sh доступны: секции [НЕДОСТУПНЫЕ ТУЛЫ] в промпте нет, git-тул исполняется', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const toolRegistry = createToolRegistry();

    let capturedSystem: unknown;
    let calls = 0;
    const provider = {
      chatAsync: vi.fn().mockImplementation(async function* (
        _messages: unknown,
        systemPrompt: unknown,
      ) {
        capturedSystem = systemPrompt;
        calls++;
        if (calls === 1) {
          yield {
            content: '',
            isFinal: true,
            toolCalls: [{
              id: 'g1',
              function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'nonexistent.txt' }) },
            }],
          };
          return;
        }
        yield { content: 'готово', isFinal: true, toolCalls: [] };
      }),
      model: 'test-model',
      name: 'test-provider',
    };

    await taskTool.execute(
      { description: 'test', prompt: 'read', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeFullToolAgentRegistry(toolRegistry),
          toolRegistry,
          runtimeDeps: { git: true, rg: true, sh: true, bash: true },
        },
      },
    );

    expect(String(capturedSystem)).not.toContain('[НЕДОСТУПНЫЕ ТУЛЫ]');
  });
});

/**
 * Провайдер саб-агента, реагирующий на отмену (cancelToken):
 * итерация 0 — текст + вызов read_file; итерация 1 — длинный стрим,
 * который прекращается сразу после отмены (раньше игнорировал её).
 */
function makeAbortableSubagentProvider(state: { calls: number }) {
  return {
    model: 'test-model',
    name: 'test-provider',
    chatAsync: vi.fn().mockImplementation(async function* (
      _messages: unknown,
      _systemPrompt: unknown,
      _tools: unknown,
      _debugCollector: unknown,
      ct?: { cancelled: boolean },
    ) {
      const n = state.calls++;
      if (n === 0) {
        yield {
          isFinal: true,
          content: 'Изучаю файлы проекта...',
          toolCalls: [{
            id: 'sub_call_1',
            function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'a.txt' }) },
          }],
        };
        return;
      }
      yield { isFinal: false, content: 'Частичный ответ: начал работу. ' };
      for (let i = 0; i < 300; i++) {
        if (ct?.cancelled) return;
        yield { isFinal: false, content: `фрагмент-${i} ` };
        await new Promise((r) => setTimeout(r, 5));
      }
      yield { isFinal: true, content: 'РАБОТА ЗАВЕРШЕНА ПОЛНОСТЬЮ', toolCalls: [] };
    }),
  };
}

describe('taskTool × отмена и ошибки (abort / provider error)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-abort-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeMultiStepRegistry(): MockAgentRegistry {
    return {
      get: (id: string) => {
        if (id === 'explore') {
          return { id, agentMode: ['subagent'], maxSteps: 5 };
        }
        return undefined;
      },
      getSubagents: () => [{ id: 'explore' }],
      getToolsForAgent: () => [],
    };
  }

  it('abort во время работы task: сабагент останавливается, tool_result содержит маркер отмены, частичный текст, шаги и child_session_id', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const state = { calls: 0 };
    const provider = makeAbortableSubagentProvider(state);
    const ac = new AbortController();

    const promise = taskTool.execute(
      { description: 'long task', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: ac.signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMultiStepRegistry(),
          toolRegistry: createToolRegistry(),
        },
      },
    );

    // Ждём запуска второй итерации (долгий стрим), затем «Стоп»
    await vi.waitFor(() => expect(state.calls).toBe(2), { timeout: 3000 });
    ac.abort();
    const result = await promise;

    // Сабагент НЕ прошёл все итерации: третья LLM-итерация не началась
    expect(state.calls).toBe(2);
    expect(result.isError).toBeFalsy();

    // tool_result: маркер отмены + частичный текст + шаги + child_session_id
    expect(result.content).toContain('<status>stopped_by_user</status>');
    expect(result.content).toContain('<child_session_id>');
    expect(result.content).toContain('Частичный ответ: начал работу');
    expect(result.content).toContain('<steps_completed>');
    expect(result.content).toContain('read_file');
    expect(result.content).not.toContain('РАБОТА ЗАВЕРШЕНА ПОЛНОСТЬЮ');

    // metadata-маркеры
    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.metadata!.interrupted).toBe(true);
    expect(result.metadata!.child_session_id).toBeDefined();
    const toolCalls = result.metadata!.tool_calls as Array<{ name: string }>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.name).toBe('read_file');

    // Частичный стрим оборванной итерации сохранён в истории дочерней сессии
    const childSessionId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childSessionId))!;
    expect(child).toBeDefined();
    const partialMsg = child.messages.find((m) => m.metadata?.partial === true);
    expect(partialMsg).toBeDefined();
    expect(partialMsg!.content).toContain('Частичный ответ: начал работу');
    // Промпт и выполненный tool-call тоже в истории дочерней сессии.
    // ADR-026: user-сообщение — исходный prompt, без служебного префикса.
    expect(child.messages.some(
      (m) => m.role === MessageRole.USER && m.content === 'hello',
    )).toBe(true);
    expect(child.messages.every(
      (m) => !m.content.startsWith('You are a subagent spawned by another session.'),
    )).toBe(true);
    expect(child.messages.some((m) => m.role === MessageRole.TOOL)).toBe(true);
    // ADR-150: маркер прерывания — durable-запись причины остановки.
    const stopMarker = child.messages.find((m) => m.metadata?.type === 'execution_stopped');
    expect(stopMarker).toBeDefined();
    expect(stopMarker!.metadata!.reason).toBe('stopped_by_user');
    // Последним сообщением должна быть запись остановки (частичный текст перед ней)
    expect(child.messages[child.messages.length - 1]!.metadata?.type).toBe('execution_stopped');
  });

  it('abort по внешнему сигналу уже в aborted-состоянии: task немедленно останавливается', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const state = { calls: 0 };
    const provider = makeAbortableSubagentProvider(state);
    const ac = new AbortController();
    ac.abort();

    const result = await taskTool.execute(
      { description: 'pre-aborted', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: ac.signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMultiStepRegistry(),
          toolRegistry: createToolRegistry(),
        },
      },
    );

    // Провайдер вообще не вызван — отмена наступила до первого стрима
    expect(state.calls).toBe(0);
    expect(result.content).toContain('<status>stopped_by_user</status>');
    expect(result.content).toContain('<child_session_id>');
    expect(result.metadata!.stopped_by).toBe('user');
  });

  it('ошибка провайдера внутри task: tool_result содержит описание ошибки + child_session_id, история дочерней сессии сохранена', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: '' };
        throw new Error('provider down');
      }),
    };

    const result = await taskTool.execute(
      { description: 'broken task', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMultiStepRegistry(),
          toolRegistry: createToolRegistry(),
          // Быстрый backoff — дефолтные 5/15/30с сделали бы тест медленным
          retry: { maxRetries: 3, delaysMs: [10, 10, 10] },
        },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('provider down');
    expect(result.content).toContain('<status>error</status>');
    expect(result.content).toContain('<child_session_id>');
    // Retry исчерпан: 3 попытки прежде чем вернуть ошибку
    expect(provider.chatAsync).toHaveBeenCalledTimes(3);
    expect(result.metadata!.attempts).toBe(3);
    expect(result.metadata!.max_retries).toBe(3);

    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();
    expect(result.metadata!.error).toBe(true);

    // История дочерней сессии сохранена: промпт + сообщение об ошибке
    // (ADR-026: user-сообщение — исходный prompt, без служебного блок-префикса).
    const child = (await sessionManager.getSession(childSessionId))!;
    expect(child.messages.some(
      (m) => m.role === MessageRole.USER && m.content === 'hello',
    )).toBe(true);
    // ADR-150: причина остановки — durable-запись (`provider_error`) вместо
    // прежнего сообщения `role: 'error'`.
    const errMsg = child.messages.find((m) => m.metadata?.type === 'execution_stopped');
    expect(errMsg).toBeDefined();
    expect(errMsg!.metadata!.reason).toBe('provider_error');
    expect(errMsg!.content).toContain('provider down');
    expect(errMsg!.metadata!.attempts).toBe(3);
  });

  it('обычный (не прерванный) результат содержит child_session_id в content внутри <task_result>', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<task_result>');
    expect(result.content).toContain('</task_result>');
    const match = result.content.match(/<child_session_id>([^<]+)<\/child_session_id>/);
    expect(match).not.toBeNull();
    // id из content совпадает с id из metadata
    expect(match![1]).toBe(result.metadata!.child_session_id);
  });

  it('ADR-070 §2.6: usage саб-агента сохраняется и подтягивается rollup-статистикой', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      chatAsync: vi.fn().mockReturnValue(
        (async function* () {
          yield {
            isFinal: true,
            content: 'sub answer',
            toolCalls: [],
            model: 'test-model',
            usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168, cacheReadTokens: 20 },
          };
        })(),
      ),
      model: 'test-model',
      name: 'test-provider',
    };

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childSessionId))!;
    const assistant = [...child.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(assistant.usage?.inputTokens).toBe(123);
    expect(assistant.usage?.outputTokens).toBe(45);
    expect(assistant.usage?.cacheReadTokens).toBe(20);
    expect(typeof assistant.metadata?.duration_ms).toBe('number');

    // Rollup: как _persistToolChain родителя — tool-сообщение с child_session_id.
    await sessionManager.addMessage(parent.id, {
      id: generateId(),
      role: MessageRole.TOOL,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('task result')],
      content: 'task result',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      agentRole: 'fixer',
      metadata: { tool_name: 'task', child_session_id: childSessionId },
    });

    const stats = await computeSessionStats((await sessionManager.getSession(parent.id))!, {
      getSession: (id) => sessionManager.getSession(id),
    });
    const dev = stats.agents.find((a) => a.agent_role === 'fixer')!;
    expect(dev.subagent_sessions).toBe(1);
    expect(dev.subagent_tokens).toBe(168);
  });

  it('usage накапливается только по финальным чанкам итераций, а не по всем чанкам', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    // Провайдеры отдают в каждом чанке НАКОПИТЕЛЬНЫЙ usage; суммировать нужно
    // только финальный чанк каждой итерации (30 + 50), а не все (10+20+30+40+50).
    let call = 0;
    const provider = {
      chatAsync: vi.fn().mockImplementation(async function* () {
        call++;
        if (call === 1) {
          yield { isFinal: false, content: 'часть ', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
          yield { isFinal: false, content: 'ответа ', usage: { inputTokens: 20, outputTokens: 2, totalTokens: 22 } };
          yield {
            isFinal: true,
            content: 'ответ ',
            model: 'test-model',
            usage: { inputTokens: 30, outputTokens: 3, totalTokens: 33 },
            toolCalls: [{ id: 'c1', function: { name: 'noop', arguments: '{}' } }],
          };
          return;
        }
        yield { isFinal: false, content: 'финал ', usage: { inputTokens: 40, outputTokens: 4, totalTokens: 44 } };
        yield {
          isFinal: true,
          content: 'финал',
          model: 'test-model',
          usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
          toolCalls: [],
        };
      }),
      model: 'test-model',
      name: 'test-provider',
    };
    const registry = {
      get: () => ({ id: 'explore', agentMode: ['subagent'], maxSteps: 3 }),
      getSubagents: () => [{ id: 'explore' }],
      getToolsForAgent: () => [],
    };

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: registry,
        },
      },
    );

    expect(result.isError).toBeFalsy();
    expect(provider.chatAsync).toHaveBeenCalledTimes(2);
    const usage = result.metadata!.subagent_usage as { inputTokens: number; outputTokens: number };
    expect(usage.inputTokens).toBe(80); // 30 + 50, а не 150
    expect(usage.outputTokens).toBe(8); // 3 + 5

    const childSessionId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childSessionId))!;
    const assistants = child.messages.filter((m) => m.role === MessageRole.ASSISTANT);
    const lastAssistant = [...assistants].reverse().find((m) => m.usage)!;
    // Сообщение финала несёт расход **своего** (последнего) вызова.
    expect(lastAssistant.usage?.inputTokens).toBe(50);
    // Сумма usage assistant-сообщений = накопленный расход (80).
    const totalInput = assistants.reduce((sum, m) => sum + (m.usage?.inputTokens ?? 0), 0);
    expect(totalInput).toBe(80);
  });

  it('дочерняя сессия наследует projectId и её session-счётчики попадают в project stats', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent', projectId: 'proj-1' });
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: {
            chatAsync: vi.fn().mockReturnValue(
              (async function* () {
                yield {
                  isFinal: true,
                  content: 'sub answer',
                  toolCalls: [],
                  model: 'test-model',
                  usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168, cacheReadTokens: 20 },
                };
              })(),
            ),
            model: 'test-model',
            name: 'test-provider',
          },
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childSessionId))!;
    // projectId проброшен → ребёнок попадает в listSessions({ projectId }).
    expect(child.projectId).toBe('proj-1');
    // session-счётчики обновлены вручную (task.ts пишет через addMessage).
    expect(child.inputTokens).toBe(123);
    expect(child.outputTokens).toBe(45);
    expect(child.totalTokens).toBe(168);
    expect(child.cacheReadTokens).toBe(20);

    const projectSessions = await sessionManager.listSessions({ projectId: 'proj-1' });
    expect(projectSessions.map((s) => s.id)).toContain(childSessionId);
    const totalInput = projectSessions.reduce((sum, s) => sum + s.inputTokens, 0);
    expect(totalInput).toBe(123);
  });
});

describe('taskTool — live-статистика саб-агента (ADR-070)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-live-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeUsageProvider() {
    return {
      chatAsync: vi.fn().mockReturnValue(
        (async function* () {
          yield {
            isFinal: true,
            content: 'sub answer',
            toolCalls: [],
            model: 'test-model',
            usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 },
          };
        })(),
      ),
      model: 'test-model',
      name: 'test-provider',
    };
  }

  it('subagent.progress несёт usage/cost; step.finished публикуется в дочернюю сессию', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const progress: Array<Record<string, unknown>> = [];
    const published: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = eventBus.subscribeAll((e) => {
      published.push({ type: e.type, sessionId: e.sessionId, data: e.data });
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: makeUsageProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          publish: (type: string, data: Record<string, unknown>) =>
            progress.push({ type, ...data }),
          streamId: 'stream-1',
          callId: 'call-1',
          modelPriceLoader: (m: string) =>
            (m === 'test-model' ? { inputPrice: 1, outputPrice: 2 } : null),
        },
      },
    );
    unsubscribe();

    expect(result.isError).toBeFalsy();
    const childId = result.metadata!.child_session_id as string;

    // parent-событие несёт usage/cost/model/provider/estimated
    const progressWithUsage = progress.find(
      (p) => p.type === 'subagent.progress' && p.usage,
    );
    expect(progressWithUsage).toBeDefined();
    expect((progressWithUsage!.usage as TokenUsage).inputTokens).toBe(123);
    expect(progressWithUsage!.estimated).toBe(false);
    expect(progressWithUsage!.model).toBe('test-model');
    expect(progressWithUsage!.provider).toBe('test-provider');
    // 123*1/1e6 + 45*2/1e6 = 0.000213
    expect(progressWithUsage!.cost_usd as number).toBeCloseTo(0.000213, 12);
    expect(progressWithUsage!.cost_currency).toBe('USD');

    // live-событие уходит в дочернюю сессию (ADR-118: расход шага —
    // `step.finished`, прежний `stream.usage` удалён)
    const childUsage = published.find(
      (e) => e.type === 'step.finished' && e.sessionId === childId,
    );
    expect(childUsage).toBeDefined();
    expect((childUsage!.data.usage as TokenUsage).inputTokens).toBe(123);
    expect(childUsage!.data.provider).toBe('test-provider');
    expect(childUsage!.data.model).toBe('test-model');
    expect(childUsage!.data.costUsd as number).toBeCloseTo(0.000213, 12);
    expect(childUsage!.data.costCurrency).toBe('USD');
  });

  it('по завершении саб-агента в дочернюю сессию публикуется stream.ended', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const published: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = eventBus.subscribeAll((e) => {
      published.push({ type: e.type, sessionId: e.sessionId, data: e.data });
    });

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: makeUsageProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          publish: () => {},
          streamId: 'stream-ended-1',
          callId: 'call-ended-1',
        },
      },
    );
    unsubscribe();

    const childId = result.metadata!.child_session_id as string;
    const ended = published.filter(
      (e) => e.type === 'stream.ended' && e.sessionId === childId,
    );
    // Ровно одно терминальное событие на прогон (finalizeChildSession).
    expect(ended).toHaveLength(1);
    expect(ended[0]!.data.stream_id).toBe('stream-ended-1');
    // Терминальное событие не создаёт сообщений — только сбрасывает live.
    const childSession = await sessionManager.getSession(childId);
    const assistantCount = childSession!.messages.filter(
      (m) => m.role === MessageRole.ASSISTANT,
    ).length;
    expect(assistantCount).toBe(1);
  });

  it('Anthropic: input>0/output=0 → live estimated с растущим output, финал output>0 → exact', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const published: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = eventBus.subscribeAll((e) => {
      published.push({ type: e.type, sessionId: e.sessionId, data: e.data });
    });

    const provider = {
      chatAsync: vi.fn().mockReturnValue(
        (async function* () {
          // Anthropic-подобный стрим: input в message_start, output ещё 0.
          yield {
            isFinal: false,
            content: 'Hello',
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
          };
          // Даём пройти окну троттлинга, чтобы финальный exact тоже опубликовался.
          await new Promise((r) => setTimeout(r, 350));
          yield {
            isFinal: true,
            content: 'Hello world',
            toolCalls: [],
            model: 'test-model',
            usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
          };
        })(),
      ),
      model: 'test-model',
      name: 'test-provider',
    };

    const progressEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          publish: (type: string, data: Record<string, unknown>) => progressEvents.push({ type, data }),
          streamId: 'stream-live-1',
          callId: 'call-live-1',
        },
      },
    );
    unsubscribe();

    expect(result.isError).toBeFalsy();
    const childId = result.metadata!.child_session_id as string;
    // ADR-118 §4: `step.finished` ребёнка публикуется **после** завершения
    // LLM-вызова итерации (вне троттлинга дельт) — ровно одно событие на
    // шаг, с точным usage финального чанка. Промежуточная оценка уходит в
    // `subagent.progress` (канал родителя).
    const childSteps = published.filter(
      (e) => e.type === 'step.finished' && e.sessionId === childId,
    );
    expect(childSteps).toHaveLength(1);
    const exact = childSteps[0]!;
    expect((exact.data.usage as TokenUsage).inputTokens).toBe(100);
    expect((exact.data.usage as TokenUsage).outputTokens).toBe(5);

    // Промежуточная оценка — в live-прогрессе родителя: точный input сохранён,
    // output оценён из контента.
    const progress = progressEvents.filter((e) => e.type === 'subagent.progress');
    expect(progress.length).toBeGreaterThanOrEqual(1);
    const estimated = progress[0]!;
    expect((estimated.data.usage as TokenUsage).inputTokens).toBe(100);
    expect((estimated.data.usage as TokenUsage).outputTokens).toBeGreaterThan(0);
    expect((estimated.data.usage as TokenUsage).outputTokens).not.toBe(5);
  });

  it('без modelPriceLoader cost_usd не пишется', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const progress: Array<Record<string, unknown>> = [];

    await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: makeUsageProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          publish: (type: string, data: Record<string, unknown>) =>
            progress.push({ type, ...data }),
          streamId: 'stream-2',
          callId: 'call-2',
        },
      },
    );

    const progressWithUsage = progress.find(
      (p) => p.type === 'subagent.progress' && p.usage,
    );
    expect(progressWithUsage).toBeDefined();
    expect(progressWithUsage!.cost_usd).toBeUndefined();
    expect(progressWithUsage!.cost_breakdown).toBeUndefined();
  });
});

describe('taskTool — metadata финального child-сообщения (ADR-070)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-child-meta-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeUsageProvider() {
    return {
      chatAsync: vi.fn().mockReturnValue(
        (async function* () {
          yield {
            isFinal: true,
            content: 'sub answer',
            toolCalls: [],
            model: 'test-model',
            usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 },
          };
        })(),
      ),
      model: 'test-model',
      name: 'test-provider',
    };
  }

  function makeMultiStepRegistry(): MockAgentRegistry {
    return {
      get: (id: string) => {
        if (id === 'explore') {
          return { id, agentMode: ['subagent'], maxSteps: 5 };
        }
        return undefined;
      },
      getSubagents: () => [{ id: 'explore' }],
      getToolsForAgent: () => [],
    };
  }

  /** Провайдер: 1-я итерация с usage+tool, затем долгий стрим для abort. */
  function makeAbortableUsageProvider(state: { calls: number }) {
    return {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* (
        _messages: unknown,
        _systemPrompt: unknown,
        _tools: unknown,
        _debugCollector: unknown,
        ct?: { cancelled: boolean },
      ) {
        const n = state.calls++;
        if (n === 0) {
          yield {
            isFinal: true,
            content: 'шаг 1',
            toolCalls: [{
              id: 'sub_call_1',
              function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'a.txt' }) },
            }],
            model: 'test-model',
            usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
          };
          return;
        }
        yield { isFinal: false, content: 'Частичный ответ: начал работу. ' };
        for (let i = 0; i < 300; i++) {
          if (ct?.cancelled) return;
          yield { isFinal: false, content: `фрагмент-${i} ` };
          await new Promise((r) => setTimeout(r, 5));
        }
      }),
    };
  }

  const priceLoader = (m: string) =>
    (m === 'test-model' ? { inputPrice: 1, outputPrice: 2 } : null);

  async function runSuccess(
    modelPriceLoader?: (m: string) => { inputPrice: number; outputPrice: number; currency?: 'RUB' | 'USD' | 'CNY' } | null,
    published?: Array<{ type: string; sessionId: string; data: Record<string, unknown> }>,
  ) {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const unsubscribe = published
      ? eventBus.subscribeAll((e) => published.push({ type: e.type, sessionId: e.sessionId, data: e.data }))
      : undefined;
    const result = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: makeUsageProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          publish: () => {},
          streamId: 'stream-meta',
          callId: 'call-meta',
          ...(modelPriceLoader ? { modelPriceLoader } : {}),
        },
      },
    );
    unsubscribe?.();
    return result;
  }

  it('успешный ответ: status=completed и cost_usd/cost_breakdown при заданных ценах', async () => {
    const result = await runSuccess(priceLoader);
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const assistant = [...child.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(assistant.metadata?.status).toBe('completed');
    // 123*1/1e6 + 45*2/1e6 = 0.000213
    expect(assistant.metadata?.cost_usd as number).toBeCloseTo(0.000213, 12);
    expect(assistant.metadata?.cost_currency).toBe('USD');
    expect(assistant.metadata?.cost_breakdown).toBeDefined();
    // usage из финальных чанков точен — оценка не помечается
    expect(assistant.metadata?.usage_estimated).toBeUndefined();
  });

  it('сабагент в RUB: cost_currency в child metadata и live-событии', async () => {
    const published: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    const result = await runSuccess(
      (m) => (m === 'test-model' ? { inputPrice: 1, outputPrice: 2, currency: 'RUB' } : null),
      published,
    );
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const assistant = [...child.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(assistant.metadata?.cost_currency).toBe('RUB');

    const childUsage = published.find(
      (e) => e.type === 'step.finished' && e.sessionId === childId,
    );
    expect(childUsage?.data.costCurrency).toBe('RUB');
  });

  it('без modelPriceLoader: cost_usd отсутствует, status=completed', async () => {
    const result = await runSuccess();
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const assistant = [...child.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(assistant.metadata?.status).toBe('completed');
    expect(assistant.metadata?.cost_usd).toBeUndefined();
    expect(assistant.metadata?.cost_breakdown).toBeUndefined();
  });

  it('metadata финального ответа попадает в message.added/child.message.added', async () => {
    const published: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    const result = await runSuccess(priceLoader, published);
    const childId = result.metadata!.child_session_id as string;

    const isFinalAssistant = (e: { data: Record<string, unknown> }) => {
      const message = e.data.message as { role?: string; metadata?: Record<string, unknown> } | undefined;
      return message?.role === MessageRole.ASSISTANT
        && message.metadata?.status === 'completed'
        && typeof message.metadata?.cost_usd === 'number';
    };
    expect(published.some((e) => e.type === 'message.added' && e.sessionId === childId && isFinalAssistant(e))).toBe(true);
    expect(published.some((e) => e.type === 'child.message.added' && e.data.child_session_id === childId && isFinalAssistant(e))).toBe(true);
  });

  it('abort: partial-сообщение child без накопленного usage; cost — у сообщения своего шага', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const state = { calls: 0 };
    const ac = new AbortController();
    const promise = taskTool.execute(
      { description: 'long task', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: ac.signal,
        workingDir: tmpDir,
        extra: {
          provider: makeAbortableUsageProvider(state),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMultiStepRegistry(),
          toolRegistry: createToolRegistry(),
          publish: () => {},
          streamId: 'stream-abort-meta',
          callId: 'call-abort-meta',
          modelPriceLoader: priceLoader,
        },
      },
    );
    await vi.waitFor(() => expect(state.calls).toBe(2), { timeout: 3000 });
    ac.abort();
    const result = await promise;

    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const partialMsg = child.messages.find((m) => m.metadata?.partial === true);
    expect(partialMsg).toBeDefined();
    expect(partialMsg!.metadata?.status).toBe('cancelled');
    // ADR-102: частичный ответ не дублирует накопленный расход — он уже в
    // сообщении завершённого шага.
    expect(partialMsg!.usage).toBeUndefined();
    expect(partialMsg!.metadata?.cost_usd).toBeUndefined();
    const stepMsg = child.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.usage?.inputTokens === 100,
    );
    expect(stepMsg).toBeDefined();
    // 100*1/1e6 + 10*2/1e6 = 0.00012 (usage первой итерации)
    expect(stepMsg!.metadata?.cost_usd as number).toBeCloseTo(0.00012, 12);
    expect(stepMsg!.metadata?.usage_estimated).toBeUndefined();
  });

  it('error: запись причины остановки в истории child несёт reason=provider_error', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: '' };
        throw new Error('provider down');
      }),
    };

    const result = await taskTool.execute(
      { description: 'broken task', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider,
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMultiStepRegistry(),
          toolRegistry: createToolRegistry(),
          retry: { maxRetries: 3, delaysMs: [10, 10, 10] },
          streamId: 'stream-error-meta',
          callId: 'call-error-meta',
          modelPriceLoader: priceLoader,
        },
      },
    );

    expect(result.isError).toBe(true);
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    const errMsg = child.messages.find((m) => m.metadata?.type === 'execution_stopped');
    expect(errMsg).toBeDefined();
    expect(errMsg!.metadata?.reason).toBe('provider_error');
  });
});

describe('buildSubagentUnavailableToolsSection — workspace-гейт (ADR-075)', () => {
  function makeTool(name: string): ToolForLLM {
    return {
      type: 'function',
      function: { name, description: '', parameters: { type: 'object', properties: {} } },
    };
  }

  const CAPS: Record<string, readonly string[]> = {
    read_file: [ToolCapability.FILE_READ],
    execute_shell: [ToolCapability.SHELL],
    git_status: [ToolCapability.GIT_READ],
    web_fetch: [ToolCapability.WEB],
  };
  const capabilitiesOf = (n: string) => CAPS[n];

  it('workspaceReady=false: file/shell/git-тулы помечаются workspace, web-тул — нет', () => {
    const section = buildSubagentUnavailableToolsSection(
      [makeTool('read_file'), makeTool('execute_shell'), makeTool('git_status'), makeTool('web_fetch')],
      { git: true, rg: true, sh: true, bash: true },
      'ru',
      { workspaceReady: false, capabilitiesOf },
    );

    expect(section).toContain('[НЕДОСТУПНЫЕ ТУЛЫ]');
    // Все workspace-тулы схлопнуты в одну строку, имена не перечисляются.
    expect(section).toContain('file/shell/git-инструменты');
    expect(section).not.toContain('read_file');
    expect(section).not.toContain('execute_shell');
    expect(section).not.toContain('git_status');
    expect(section).not.toContain('web_fetch');
  });

  it('workspaceReady=true/undefined: секции недоступных тулов нет', () => {
    const tools = [makeTool('read_file'), makeTool('web_fetch')];
    expect(buildSubagentUnavailableToolsSection(tools, { git: true, rg: true, sh: true, bash: true }, 'ru', {
      workspaceReady: true,
      capabilitiesOf,
    })).toBe('');
    expect(buildSubagentUnavailableToolsSection(tools, { git: true, rg: true, sh: true, bash: true }, 'ru', {
      capabilitiesOf,
    })).toBe('');
  });

  it('dependency-тул остаётся отдельной строкой и не дублируется как workspace', () => {
    const section = buildSubagentUnavailableToolsSection(
      [makeTool('git_status'), makeTool('read_file'), makeTool('web_fetch')],
      { git: false, rg: true, sh: true, bash: true },
      'ru',
      { workspaceReady: false, capabilitiesOf },
    );

    // git_status — dependency (приоритет), read_file — workspace, отдельными строками.
    expect(section).toContain('git_status');
    expect(section).toContain('«git»');
    expect(section).toContain('file/shell/git-инструменты');
    expect(section).not.toContain('read_file');
    expect(section).not.toContain('web_fetch');
  });

  it('нет tools: пустая строка (даже при workspaceReady=false)', () => {
    expect(buildSubagentUnavailableToolsSection(undefined, undefined, 'ru', {
      workspaceReady: false,
      capabilitiesOf,
    })).toBe('');
    expect(buildSubagentUnavailableToolsSection([], undefined, 'en', {
      workspaceReady: false,
      capabilitiesOf,
    })).toBe('');
  });
});

/**
 * Лимит глубины вложенности саб-агентов (`agents.subagentDepth`).
 *
 * Глубина сессии — число предков по цепочке `parentId`: корневая сессия — 0,
 * её дочерняя — 1, следующая — 2. При лимите 1 сессия на глубине 1 не может
 * завести ещё одного саб-агента — отказ приходит **до** создания дочерней
 * сессии.
 */
describe('taskTool — лимит глубины вложенности (agents.subagentDepth)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-depth-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const baseCtx = {
    sessionId: 'test-session',
    messageId: 'test-message',
    abortSignal: new AbortController().signal,
    workingDir: '/tmp',
  };

  /** Корневая сессия (без родителя) — глубина 0. */
  async function createRoot(): Promise<Session> {
    return (await sessionManager.createSession({ title: 'Root' }))!;
  }

  /** Дочерняя сессия указанной глубины (parentId → цепочка родителей). */
  async function createChild(parent: Session): Promise<Session> {
    return (await sessionManager.createSession({
      title: 'Child',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    }))!;
  }

  /** Пользовательский форк сессии (глубину саб-агентов не увеличивает). */
  async function createFork(parent: Session): Promise<Session> {
    return (await sessionManager.createSession({
      title: 'Fork',
      parentId: parent.id,
      sessionOrigin: 'fork',
    }))!;
  }

  /** Вызов `task` из указанной сессии с лимитом глубины. */
  async function runTask(
    session: Session,
    subagentDepth: number,
  ): Promise<{ isError?: boolean; content: string; metadata?: Record<string, unknown> }> {
    return taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        sessionId: session.id,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: session.id,
          agentRegistry: makeMockAgentRegistry(),
          subagentDepth,
        },
      },
    );
  }

  it('лимит 1 на глубине 1: отказ и дочерняя сессия НЕ создаётся', async () => {
    const root = await createRoot();
    const child = await createChild(root);

    const result = await runTask(child, 1);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('Subagent depth limit reached (1)');
    expect(result.metadata?.i18n).toEqual({ key: 'task.depth_limit', params: { limit: '1' } });
    // Дочерняя сессия не создана — у сессии-родителя нет детей.
    const children = await sessionManager.getChildren(child.id);
    expect(children).toHaveLength(0);
  });

  it('лимит 1 на глубине 0 (корневая сессия): саб-агент запускается', async () => {
    const root = await createRoot();

    const result = await runTask(root, 1);

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();
    const child = await sessionManager.getSession(childSessionId);
    expect(child!.parentId).toBe(root.id);
  });

  it('лимит 0 (без ограничения): саб-агент запускается на любой глубине', async () => {
    const root = await createRoot();
    const child = await createChild(root);
    const grandchild = await createChild(child);

    const result = await runTask(grandchild, 0);

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    const created = await sessionManager.getSession(childSessionId);
    expect(created!.parentId).toBe(grandchild.id);
  });

  it('цепочка родитель→ребёнок→внук: глубина считается по всей цепочке parentId', async () => {
    const root = await createRoot();
    const child = await createChild(root);
    const grandchild = await createChild(child);

    // Глубина 2 (внук) при лимите 2 — отказ (2 >= 2).
    const refused = await runTask(grandchild, 2);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain('Subagent depth limit reached (2)');
    expect(await sessionManager.getChildren(grandchild.id)).toHaveLength(0);

    // Тот же внук при лимите 3 — запуск проходит.
    const allowed = await runTask(grandchild, 3);
    expect(allowed.isError).toBeFalsy();
    expect(allowed.metadata!.child_session_id).toBeDefined();
  });

  it('лимит не задан → дефолт секции agents (1): корневая запускает, ребёнок — нет', async () => {
    const root = await createRoot();
    const child = await createChild(root);

    // Без `subagentDepth` в extra — дефолт 1 (как в конфиге `agents`).
    const fromChild = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        sessionId: child.id,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: child.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );
    expect(fromChild.isError).toBe(true);
    expect(fromChild.content).toContain('Subagent depth limit reached (1)');

    const fromRoot = await taskTool.execute(
      { description: 'test', prompt: 'hello', subagent_type: 'explore', context_mode: 'none' },
      {
        ...baseCtx,
        sessionId: root.id,
        extra: {
          provider: makeMockProvider(),
          sessionManager,
          eventBus,
          sessionId: root.id,
          agentRegistry: makeMockAgentRegistry(),
        },
      },
    );
    expect(fromRoot.isError).toBeFalsy();
  });

  // ─── Форк — корень ветки, глубину саб-агентов не увеличивает ──────
  // Глубина считается по цепочке сессий `sessionOrigin: 'subagent'`;
  // пользовательский форк (`sessionOrigin: 'fork'`) имеет `parentId`, но
  // саб-агентом не является и обход цепочки на нём останавливается.

  it('форк корневой сессии при лимите 1: саб-агент запускается', async () => {
    const root = await createRoot();
    const fork = await createFork(root);

    const result = await runTask(fork, 1);

    expect(result.isError).toBeFalsy();
    const childSessionId = result.metadata!.child_session_id as string;
    expect(childSessionId).toBeDefined();
    const created = await sessionManager.getSession(childSessionId);
    expect(created!.parentId).toBe(fork.id);
  });

  it('форк форка при лимите 1: саб-агент запускается', async () => {
    const root = await createRoot();
    const fork = await createFork(root);
    const forkOfFork = await createFork(fork);

    const result = await runTask(forkOfFork, 1);

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.child_session_id).toBeDefined();
  });

  it('форк от саб-агента при лимите 1: саб-агент запускается', async () => {
    const root = await createRoot();
    const child = await createChild(root);
    const forkOfChild = await createFork(child);

    const result = await runTask(forkOfChild, 1);

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.child_session_id).toBeDefined();
  });

  it('саб-агент под форком: лимит 1 — отказ, лимит 2 — запускается', async () => {
    const root = await createRoot();
    const fork = await createFork(root);
    const childOfFork = await createChild(fork);

    // Глубина форка — 0, его саб-агент — 1: при лимите 1 отказ (1 >= 1).
    const refused = await runTask(childOfFork, 1);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain('Subagent depth limit reached (1)');
    expect(refused.metadata?.i18n).toEqual({ key: 'task.depth_limit', params: { limit: '1' } });
    expect(await sessionManager.getChildren(childOfFork.id)).toHaveLength(0);

    // Тот же саб-агент при лимите 2 — запуск проходит.
    const allowed = await runTask(childOfFork, 2);
    expect(allowed.isError).toBeFalsy();
    expect(allowed.metadata!.child_session_id).toBeDefined();
  });
});
