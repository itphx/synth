/**
 * `task({resume_session_id})` — продолжение существующей дочерней сессии по
 * просьбе человека (ADR-155).
 *
 * Отличие от `task_id`: это **resume-путь** (`runSubagentResume`, как «Продолжить»
 * и как авто-возобновление) — история ребёнка сохраняется, новая сессия не
 * создаётся, а итог возвращается обычным результатом тула `<task_result>` с
 * `<resumed>1</resumed>`. В историю родителя при этом не пишется ничего.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, ToolContext } from '@itphx/synth-shared';
import type { AgentRegistry } from '../../agents/registry.js';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { EventBus } from '../../../events/bus.js';
import type { RecoveryBudgetConfig } from '../../../sessions/recovery.js';
import { taskTool } from './tool.js';
import type { TaskExtra } from './types.js';

let tmpDir: string;
let sessionManager: SessionManager;
let eventBus: EventBus;

const BUDGET: RecoveryBudgetConfig = {
  autoResume: true,
  maxAttempts: 3,
  windowMinutes: 60,
  maxRestarts: 5,
};

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-resume-session-'));
  sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  eventBus = new EventBus();
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

/** Мок реестра агентов: одна роль `explore` в режиме `subagent`. */
function makeAgentRegistry(): AgentRegistry {
  return {
    get: (id: string) => (id === 'explore' ? { id, agentMode: ['subagent'], maxSteps: 3, capabilities: [] } : undefined),
    getSubagents: () => [{ id: 'explore' }],
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
}

/** Провайдер, который сразу отдаёт финальный ответ без tool-calls. */
function okProvider(content = 'RESUMED OK') {
  return {
    model: 'm',
    name: 'mock-prov',
    chatAsync: async function* () {
      yield { isFinal: true, content, toolCalls: [] };
    },
  };
}

/** Родитель + прерванный ребёнок (история: user → частичный assistant). */
async function createInterruptedChild(): Promise<{ parentId: string; childId: string }> {
  const parent = await sessionManager.createSession({
    title: 'Parent',
    settings: { provider: 'mock-prov', model: 'm' },
  });
  const child = await sessionManager.createSession({
    title: 'Subtask: analyse',
    parentId: parent.id,
    sessionOrigin: 'subagent',
    settings: { provider: 'mock-prov', model: 'm', agentRole: 'explore' },
  });
  const messages: Message[] = [
    {
      id: generateId(), role: MessageRole.USER, seq: 0, origin: 'local',
      parts: [makeTextPart('проанализируй код')], content: 'проанализируй код',
      createdAt: nowISO(), disabled: false, pinned: false, hidden: false,
    },
    {
      id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
      parts: [makeTextPart('начал анализ...')], content: 'начал анализ...',
      createdAt: nowISO(), disabled: false, pinned: false, hidden: false,
      metadata: { partial: true, interrupted: true },
    },
  ];
  for (const message of messages) await sessionManager.addMessage(child.id, message);
  return { parentId: parent.id, childId: child.id };
}

/** Контекст тула: сессия-родитель, депы и провайдер прогона. */
function makeCtx(parentId: string, over: Partial<TaskExtra> = {}): ToolContext {
  const extra = {
    provider: okProvider(),
    agentRegistry: makeAgentRegistry(),
    sessionManager,
    eventBus,
    sessionId: parentId,
    parentSessionSettings: { provider: 'mock-prov', model: 'm' },
    retry: { maxRetries: 1, delaysMs: [0] },
    getRecoveryBudget: () => BUDGET,
    ...over,
  } as unknown as TaskExtra;
  return {
    sessionId: parentId,
    messageId: 'm1',
    abortSignal: new AbortController().signal,
    workingDir: tmpDir,
    // `ToolContext.extra` — произвольный мешок депов (`Record<string, unknown>`).
    extra: extra as unknown as Record<string, unknown>,
  };
}

describe('task({resume_session_id}) — продолжение существующего ребёнка (ADR-155)', () => {
  it('успех: tool-результат с <resumed>1</resumed>, в историю родителя ничего не пишется', async () => {
    const { parentId, childId } = await createInterruptedChild();
    const parentBefore = (await sessionManager.getSession(parentId))!.messages.length;

    const result = await taskTool.execute(
      { description: 'продолжить анализ', resume_session_id: childId },
      makeCtx(parentId),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<task_result>');
    expect(result.content).toContain('<resumed>1</resumed>');
    expect(result.content).toContain(`<child_session_id>${childId}</child_session_id>`);
    expect(result.content).toContain('RESUMED OK');
    expect(result.metadata).toMatchObject({
      child_session_id: childId,
      resumed: true,
      resume_status: 'completed',
    });

    // Ребёнок продолжил свою историю: маркер resume + финальный ответ.
    const child = (await sessionManager.getSession(childId))!;
    expect(child.messages.some((m) => m.metadata?.resume === true)).toBe(true);
    expect(child.messages.some((m) => m.role === MessageRole.ASSISTANT && m.content === 'RESUMED OK')).toBe(true);

    // ADR-155: итог не дописывается в историю родителя (иначе рвётся пара
    // `assistant(tool_calls)` ↔ `tool` и провайдер отвечает 400).
    const parent = (await sessionManager.getSession(parentId))!;
    expect(parent.messages.length).toBe(parentBefore);
    expect(parent.messages.some((m) => m.metadata?.type === 'subagent_resumed_result')).toBe(false);
    // Блокировка ребёнка снята после прогона.
    expect(child.status.blocked).toBeFalsy();
  });

  it('prompt передаётся ребёнку как новые указания (metadata.continuation)', async () => {
    const { parentId, childId } = await createInterruptedChild();

    const result = await taskTool.execute(
      { description: 'продолжить', resume_session_id: childId, prompt: 'проверь тесты' },
      makeCtx(parentId),
    );

    expect(result.isError).toBeFalsy();
    const child = (await sessionManager.getSession(childId))!;
    const continuation = child.messages.find((m) => m.metadata?.continuation === true);
    expect(continuation).toBeDefined();
    expect(continuation!.content).toBe('проверь тесты');
  });

  it('чужой ребёнок (не потомок этой сессии) → отказ', async () => {
    const { childId } = await createInterruptedChild();
    const otherParent = await sessionManager.createSession({ title: 'Другая сессия' });

    const result = await taskTool.execute(
      { description: 'продолжить', resume_session_id: childId },
      makeCtx(otherParent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('is not a subagent session of the current session');
    expect(result.metadata?.child_session_id).toBe(childId);
  });

  it('занятый ребёнок → отказ LOCKED-текстом', async () => {
    const { parentId, childId } = await createInterruptedChild();
    await sessionManager.acquireLock(childId, 'other-process');

    const result = await taskTool.execute(
      { description: 'продолжить', resume_session_id: childId },
      makeCtx(parentId),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('is busy or already being resumed');
    expect(result.metadata?.error_code).toBe('LOCKED');

    await sessionManager.releaseLock(childId, 'other-process');
  });

  it('нет такой сессии → отказ NOT_FOUND', async () => {
    const { parentId } = await createInterruptedChild();

    const result = await taskTool.execute(
      { description: 'продолжить', resume_session_id: 'no-such-session' },
      makeCtx(parentId),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('no-such-session');
    expect(result.metadata?.error_code).toBe('NOT_FOUND');
  });

  it('исчерпанный бюджет не блокирует явную просьбу человека: счётчик сбрасывается, прогон идёт (ADR-155 п. 10)', async () => {
    const { parentId, childId } = await createInterruptedChild();
    await sessionManager.mutateMeta(childId, (meta) => {
      meta.status.recovery = { attempts: BUDGET.maxAttempts, attemptsAt: [new Date().toISOString()] };
    });

    const result = await taskTool.execute(
      { description: 'продолжить', resume_session_id: childId },
      makeCtx(parentId),
    );

    // Явная просьба человека = сброс бюджета (как у `POST /:id/recovery/retry`):
    // отказ только если ребёнок занят/чужой, а не из-за исчерпанного счётчика.
    expect(result.isError).not.toBe(true);
    const child = (await sessionManager.getSession(childId))!;
    expect(child.status.recovery).toBeUndefined();
    // Прогон состоялся: маркер resume в истории ребёнка появился.
    expect(child.messages.some((m) => m.metadata?.resume === true)).toBe(true);
  });

  it('пользовательский форк (sessionOrigin: fork) → отказ NOT_SUBAGENT, прогона нет', async () => {
    const { parentId } = await createInterruptedChild();
    const fork = (await sessionManager.createSession({
      title: 'Fork',
      parentId,
      sessionOrigin: 'fork',
      settings: { provider: 'mock-prov', model: 'm', agentRole: 'explore' },
    }))!;

    const result = await taskTool.execute(
      { description: 'продолжить форк', resume_session_id: fork.id },
      makeCtx(parentId),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.error_code).toBe('NOT_SUBAGENT');
    expect(result.metadata?.i18n).toEqual({
      key: 'task.resume_not_subagent',
      params: { id: fork.id },
    });
    expect(result.content).toContain('is not a subagent session');
    // Прогона не было: форк не заблокирован, история не пополнилась.
    const after = (await sessionManager.getSession(fork.id))!;
    expect(after.status.blocked).toBeFalsy();
    expect(after.currentStream).toBeFalsy();
    expect(after.messages).toHaveLength(0);
  });

  it('пользовательский форк как task_id (continue) → отказ task.resume_not_subagent, новая сессия не создаётся', async () => {
    const { parentId } = await createInterruptedChild();
    const fork = (await sessionManager.createSession({
      title: 'Fork',
      parentId,
      sessionOrigin: 'fork',
      settings: { provider: 'mock-prov', model: 'm', agentRole: 'explore' },
    }))!;
    const childrenBefore = (await sessionManager.getChildren(parentId)).length;

    const result = await taskTool.execute(
      { description: 'продолжить форк', task_id: fork.id, prompt: 'проверь тесты' },
      makeCtx(parentId),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toEqual({
      key: 'task.resume_not_subagent',
      params: { id: fork.id },
    });
    expect(result.metadata?.child_session_id).toBe(fork.id);
    expect(result.content).toContain('is not a subagent session');
    expect(result.content).not.toContain('<task_result>');
    // Ни прогона, ни новой сессии: детей у родителя не прибавилось, форк не тронут.
    expect(await sessionManager.getChildren(parentId)).toHaveLength(childrenBefore);
    const after = (await sessionManager.getSession(fork.id))!;
    expect(after.status.blocked).toBeFalsy();
    expect(after.currentStream).toBeFalsy();
    expect(after.messages).toHaveLength(0);
  });

  it('task_id и resume_session_id вместе → ошибка аргументов тула', async () => {
    const { parentId, childId } = await createInterruptedChild();

    const result = await taskTool.execute(
      { description: 'продолжить', task_id: childId, resume_session_id: childId },
      makeCtx(parentId),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('mutually exclusive');
  });
});
