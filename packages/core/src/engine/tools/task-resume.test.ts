import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskTool } from './task.js';
import {
  runSubagentResume, validateSubagentResume,
} from './task-resume.js';
import { appendContinuationMessage } from './task/resume-target.js';
import { ChatOrchestrator } from '../orchestrator.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import { createToolRegistry } from './index.js';
import { BaseProvider, ProviderFactory } from '../../providers/base.js';
import type { CancellationToken, LLMMessage } from '../../providers/base.js';
import type { ContextBuilder } from '../context/builder.js';
import type { AgentRegistry } from '../agents/registry.js';
import { stubSshKeys, stubContextFiles } from '../../test-helpers/storage-stubs.js';
import type { GitService } from '../../git/git-service.js';
import { z } from 'zod';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, PermissionConfig, ProviderConfig, Session, ToolContext, ToolDefinition } from '@itphx/synth-shared';

// ─────────────────────────────────────────────────────────────────────
// B1: Retry саб-агента при ошибках провайдера (taskTool)
// ─────────────────────────────────────────────────────────────────────

function makeMockAgentRegistry(
  agentTemperature?: number,
  agentOverrides: Record<string, unknown> = {},
): AgentRegistry {
  return {
    get: (id: string) => {
      if (id === 'explore') {
        return {
          id,
          agentMode: ['subagent'],
          maxSteps: 2,
          ...(agentTemperature !== undefined ? { temperature: agentTemperature } : {}),
          ...agentOverrides,
        };
      }
      return undefined;
    },
    getSubagents: () => [{ id: 'explore' }],
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
}

describe('taskTool retry — recoverable/unrecoverable/abort (B1)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-retry-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const FAST_RETRY = { maxRetries: 3, delaysMs: [10, 10, 10] };

  function makeCtx(extra: Record<string, unknown>, abortSignal?: AbortSignal) {
    return {
      sessionId: 's',
      messageId: 'm1',
      abortSignal: abortSignal ?? new AbortController().signal,
      workingDir: tmpDir,
      extra,
    };
  }

  it('recoverable ошибка: успех на 2-й попытке, tool_result нормальный, публикуется subagent.retry', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    let calls = 0;
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        calls++;
        if (calls === 1) throw new Error('fetch failed: ECONNREFUSED');
        yield { isFinal: true, content: 'готово со второй попытки', toolCalls: [] };
      }),
    };
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await taskTool.execute(
      { description: 'flaky', prompt: 'hello', subagent_type: 'explore' },
      makeCtx({
        provider,
        sessionManager,
        eventBus,
        sessionId: parent.id,
        agentRegistry: makeMockAgentRegistry(),
        retry: FAST_RETRY,
        publish: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
      }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('готово со второй попытки');
    expect(provider.chatAsync).toHaveBeenCalledTimes(2);

    const retryEvent = events.find((e) => e.type === 'subagent.retry');
    expect(retryEvent).toBeDefined();
    expect(retryEvent!.data.attempt).toBe(1);
    expect(retryEvent!.data.max_retries).toBe(3);
    // Базовая лестница саб-агента — 10 мс, но пауза считается общим хелпером с
    // jitter ±25 % (разводит одновременные ретраи): проверяем границы, а не
    // точное значение (оно — в `engine/llm-error.test.ts` с `jitter: false`).
    const retryIn = retryEvent!.data.retry_in as number;
    expect(retryIn).toBeGreaterThanOrEqual(7);
    expect(retryIn).toBeLessThanOrEqual(13);
    expect(retryEvent!.data.error_type).toBe('network_error');
    expect(retryEvent!.data.child_session_id).toBe(result.metadata!.child_session_id);

    // Мусорных записей об ошибке в истории дочерней сессии нет — только финал
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    expect(child.messages.some((m) => m.metadata?.type === 'execution_stopped')).toBe(false);
    expect(child.messages.some((m) => m.role === MessageRole.ASSISTANT && m.content.includes('готово со второй'))).toBe(true);
  });

  it('исчерпание ретраев: isError + metadata.attempts=3, две публикации subagent.retry, запись остановки в истории ребёнка одна', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: '' };
        throw new Error('503 Service Unavailable');
      }),
    };
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await taskTool.execute(
      { description: 'down', prompt: 'hello', subagent_type: 'explore' },
      makeCtx({
        provider,
        sessionManager,
        eventBus,
        sessionId: parent.id,
        agentRegistry: makeMockAgentRegistry(),
        retry: FAST_RETRY,
        publish: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
      }),
    );

    expect(result.isError).toBe(true);
    expect(provider.chatAsync).toHaveBeenCalledTimes(3);
    expect(result.content).toContain('<attempts>3</attempts>');
    expect(result.metadata!.attempts).toBe(3);
    expect(result.metadata!.max_retries).toBe(3);
    expect(result.metadata!.error_type).toBe('server_error');

    const retryEvents = events.filter((e) => e.type === 'subagent.retry');
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents.map((e) => e.data.attempt)).toEqual([1, 2]);

    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    // ADR-150: причина остановки — durable-запись (`provider_error`),
    // а не сообщение `role: 'error'`.
    const stops = child.messages.filter((m) => m.metadata?.type === 'execution_stopped');
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('provider_error');
    expect(stops[0]!.metadata!.error_type).toBe('server_error');
    expect(stops[0]!.metadata!.attempts).toBe(3);
  });

  it('unrecoverable ошибка (invalid api key): сразу финал, без ретраев и subagent.retry', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: '' };
        throw new Error('401 Unauthorized: invalid api key');
      }),
    };
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await taskTool.execute(
      { description: 'auth', prompt: 'hello', subagent_type: 'explore' },
      makeCtx({
        provider,
        sessionManager,
        eventBus,
        sessionId: parent.id,
        agentRegistry: makeMockAgentRegistry(),
        retry: FAST_RETRY,
        publish: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
      }),
    );

    expect(result.isError).toBe(true);
    expect(provider.chatAsync).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'subagent.retry')).toHaveLength(0);
    expect(result.metadata!.attempts).toBe(1);
    expect(result.metadata!.error_type).toBe('auth_error');
    expect(result.content).toContain('<attempts>1</attempts>');
  });

  it('abort во время backoff-паузы: отмена без второй попытки, tool_result — stopped_by_user', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: 'частичный текст до падения ' };
        throw new Error('network error: connection reset');
      }),
    };
    const ac = new AbortController();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];

    const promise = taskTool.execute(
      { description: 'slow retry', prompt: 'hello', subagent_type: 'explore' },
      makeCtx({
        provider,
        sessionManager,
        eventBus,
        sessionId: parent.id,
        agentRegistry: makeMockAgentRegistry(),
        // Длинная backoff-пауза — отмена должна прервать её, не дожидаясь
        retry: { maxRetries: 3, delaysMs: [10_000, 10_000, 10_000] },
        publish: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
      }, ac.signal),
    );

    // Ждём публикации subagent.retry (начался backoff), затем «Стоп»
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'subagent.retry')).toBe(true);
    }, { timeout: 3000 });
    ac.abort();

    const result = await promise;

    expect(provider.chatAsync).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<status>stopped_by_user</status>');
    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.metadata!.interrupted).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────
// B2: Resume прерванной/ошибочной дочерней сессии
// ─────────────────────────────────────────────────────────────────────

/** Успешный провайдер для resume: финальный ответ без tool-calls. */
class MockResumeOkProvider extends BaseProvider {
  constructor() {
    super({ url: '', apiKey: '', model: 'm', name: 'mockres', type: 'mockres' });
  }
  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return { content: 'RESUMED OK', model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } as import('@itphx/synth-shared').LLMResponse;
  }
  async *chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    yield { isFinal: true, content: 'RESUMED OK', toolCalls: [] } as import('@itphx/synth-shared').LLMChunk;
  }
  getProviderName(): string { return 'mockres'; }
}

/** Медленный провайдер: висит в стриме, пока не отменят. */
class MockResumeSlowProvider extends BaseProvider {
  constructor() {
    super({ url: '', apiKey: '', model: 'm', name: 'mockslow', type: 'mockslow' });
  }
  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    throw new Error('not used');
  }
  async *chatAsync(_m?: unknown, _s?: unknown, _t?: unknown, _d?: unknown, ct?: CancellationToken): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    yield { isFinal: false, content: 'работаю... ' } as import('@itphx/synth-shared').LLMChunk;
    for (let i = 0; i < 500; i++) {
      if (ct?.cancelled) return;
      yield { isFinal: false, content: `шаг-${i} ` } as import('@itphx/synth-shared').LLMChunk;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  getProviderName(): string { return 'mockslow'; }
}

describe('resume дочерней сессии саб-агента (B2)', () => {
  let store: FileStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;
  let orchestrator: ChatOrchestrator;
  let events: Array<{ sessionId: string; type: string; data: Record<string, unknown> }>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-resume-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    eventBus = new EventBus();
    ProviderFactory.register('mockres', MockResumeOkProvider);
    ProviderFactory.register('mockslow', MockResumeSlowProvider);
    events = [];
    // Перехват publish для сбора всех событий всех сессий
    const origPublish = eventBus.publish.bind(eventBus);
    eventBus.publish = ((sessionId: string, type: never, data: Record<string, unknown>) => {
      events.push({ sessionId, type, data });
      return origPublish(sessionId, type, data);
    }) as typeof eventBus.publish;

    orchestrator = new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: {
        buildSystemPrompt: async () => 'system prompt',
        buildBaseBlocks: async () => [
          { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
        ],
      } as unknown as ContextBuilder,
      providerLoader: (name: string) => {
        return { name, type: name, baseUrl: '', apiKey: '', defaultModel: 'm' } as unknown as ProviderConfig;
      },
      defaultWorkingDir: tmpDir,
      agentRegistry: makeMockAgentRegistry(),
      toolRegistry: createToolRegistry(),
    });
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('mockres');
    ProviderFactory['_providers'].delete('mockslow');
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Родитель + дочерняя сессия саб-агента с оборванной историей. */
  async function createInterruptedChild(providerType = 'mockres'): Promise<{ parent: string; child: string }> {
    const parent = await sessionManager.createSession({
      title: 'Parent',
      settings: { provider: providerType, model: 'm' },
    });
    const child = await sessionManager.createSession({
      title: 'Subtask: analyse',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { provider: providerType, model: 'm', agentRole: 'explore' },
    });
    const userMsg: Message = {
      id: generateId(), role: MessageRole.USER, seq: 1, origin: 'local',
      parts: [makeTextPart('проанализируй код')], content: 'проанализируй код',
      createdAt: nowISO(), disabled: false, pinned: false, hidden: false,
    };
    const partialMsg: Message = {
      id: generateId(), role: MessageRole.ASSISTANT, seq: 2, origin: 'local',
      parts: [makeTextPart('начал анализ...')], content: 'начал анализ...',
      createdAt: nowISO(), disabled: false, pinned: false, hidden: false,
      metadata: { partial: true, interrupted: true },
    };
    const stopMarker: Message = {
      id: generateId(), role: MessageRole.INFO, seq: 3, origin: 'local',
      parts: [makeTextPart('Task stopped by the user')], content: 'Task stopped by the user',
      createdAt: nowISO(), disabled: false, pinned: false, hidden: false,
      metadata: { stopped_by: 'user', interrupted: true },
    };
    for (const m of [userMsg, partialMsg, stopMarker]) {
      await sessionManager.addMessage(child.id, m);
    }
    return { parent: parent.id, child: child.id };
  }

  it('validateSubagentResume: не найденная сессия → NOT_FOUND, без родителя → NO_PARENT', async () => {
    await expect(validateSubagentResume({ sessionManager }, 'missing-id'))
      .rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });

    const orphan = await sessionManager.createSession({ title: 'Orphan' });
    await expect(validateSubagentResume({ sessionManager }, orphan.id))
      .rejects.toMatchObject({ code: 'NO_PARENT', httpStatus: 400 });
  });

  it('startSubagentResume: активная (заблокированная) сессия → LOCKED (409), двойной resume → LOCKED', async () => {
    const { child } = await createInterruptedChild();

    // Захватываем блокировку — имитация активной обработки
    const acquired = await sessionManager.acquireLock(child, 'other-process');
    expect(acquired).toBe(true);
    await expect(orchestrator.startSubagentResume(child))
      .rejects.toMatchObject({ code: 'LOCKED', httpStatus: 409 });
    await sessionManager.releaseLock(child, 'other-process');

    // Двойной resume: первый прогон держит лок, второй получает 409. Используем
    // медленный провайдер, иначе быстрый (mockres) успевал завершиться и снять
    // лок до второго вызова — флейк на гонке. Со `mockslow` лок держится до
    // явной отмены (детерминированно).
    const slow = await createInterruptedChild('mockslow');
    const first = await orchestrator.startSubagentResume(slow.child);
    await expect(orchestrator.startSubagentResume(slow.child))
      .rejects.toMatchObject({ code: 'LOCKED', httpStatus: 409 });
    // Останавливаем первый прогон и ждём наблюдаемого завершения очистки:
    // снятия и блокировки (blocked), и currentStream.
    orchestrator.cancel(first.stream_id);
    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(slow.child);
      expect(s?.status.blocked).toBeFalsy();
      expect(s?.currentStream).toBeUndefined();
    }, { timeout: 5000 });
  });

  it('happy path: маркер resume в истории ребёнка, итог — в родителе, события опубликованы, лок снят', async () => {
    const { parent, child } = await createInterruptedChild();
    const eventsBefore = events.length;

    const started = await orchestrator.startSubagentResume(child);
    expect(started.status).toBe('started');
    expect(started.child_session_id).toBe(child);
    expect(started.parent_session_id).toBe(parent);

    // Ждём наблюдаемого завершения фонового прогона: блокировка (blocked) и
    // currentStream снимаются в .finally() — уже ПОСЛЕ публикации
    // subagent.resume.finished и fs.changed, поэтому именно этот признак
    // гарантирует и завершение прогона, и выполненную очистку (без гонок и
    // «магических» пауз). Ждём по факту, перечитывая сессию.
    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(child);
      expect(s!.status.blocked).toBeFalsy();
      expect(s!.currentStream).toBeUndefined();
    }, { timeout: 5000 });

    // Свежее состояние дочерней сессии (не снапшот, взятый до завершения resume):
    // synthetic user-маркер + финальный ответ саб-агента.
    const c = (await sessionManager.getSession(child))!;
    const marker = c.messages.find((m) => m.metadata?.resume === true);
    expect(marker).toBeDefined();
    expect(marker!.role).toBe(MessageRole.USER);
    expect(marker!.content).toContain('Resume the interrupted task');
    // Финальный ответ саб-агента сохранён в дочерней сессии
    expect(c.messages.some((m) => m.role === MessageRole.ASSISTANT && m.content === 'RESUMED OK')).toBe(true);

    // Итог в родительской сессии: USER + metadata (записывается до очистки).
    //
    // Роль USER (не INFO) — намеренно: результат resume должен быть **виден
    // модели** родителя (INFO-сообщения в LLM-контекст не попадают).
    const p = (await sessionManager.getSession(parent))!;
    const resumeResultMsg = p.messages.find((m) => m.metadata?.type === 'subagent_resumed_result');
    expect(resumeResultMsg).toBeDefined();
    expect(resumeResultMsg!.role).toBe(MessageRole.USER);
    // Сообщение видно модели: не скрыто и не эфемерно.
    expect(resumeResultMsg!.hidden).not.toBe(true);
    expect(resumeResultMsg!.ephemeral).toBeUndefined();
    expect(resumeResultMsg!.author).toBe('Subagent');
    expect(resumeResultMsg!.metadata!.child_session_id).toBe(child);
    expect(resumeResultMsg!.metadata!.resume_status).toBe('completed');
    expect(resumeResultMsg!.content).toContain('RESUMED OK');
    // Человекочитаемая ветка (`metadata.i18n.params.summary`, её рисует UI) —
    // **выжимка** отчёта: полный текст уже в сессии ребёнка, дублировать его
    // в ленте родителя нельзя (репорт владельца).
    const i18nSummary = (resumeResultMsg!.metadata!.i18n as { params?: { summary?: string } })
      .params?.summary;
    expect(i18nSummary).toBeDefined();
    expect(i18nSummary).not.toContain('\n');
    expect(i18nSummary!.length).toBeLessThanOrEqual(401);

    // События: resume.started/finished у ребёнка, message.added/session.updated у родителя
    const newEvents = events.slice(eventsBefore);
    expect(newEvents.some((e) => e.sessionId === child && e.type === 'subagent.resume.started')).toBe(true);
    expect(newEvents.some((e) => e.sessionId === parent && e.type === 'message.added')).toBe(true);
    expect(newEvents.some((e) => e.sessionId === parent && e.type === 'session.updated')).toBe(true);
    // `session.updated` родителя — сводка: история в payload не выкладывается
    // (её везут `message.added`), сессия родителя может быть очень длинной.
    const parentUpdated = newEvents.find((e) => e.sessionId === parent && e.type === 'session.updated')!;
    expect((parentUpdated.data as Record<string, unknown>).messages).toBeUndefined();
    expect((parentUpdated.data as Record<string, unknown>).id).toBe(parent);
    expect(newEvents.some((e) => e.sessionId === child && e.type === 'subagent.resume.finished')).toBe(true);

    // fs.changed у родителя: resume-саб-агент мог писать файлы/git/shell —
    // UI должен обновить дерево/редакторы/Git (как после свежего task).
    // Событие публикуется в .finally() ДО снятия блокировки, поэтому к моменту
    // ожидания выше оно уже в потоке событий — проверяем без гонки.
    const fsChange = events.find((e) => e.sessionId === parent && e.type === 'fs.changed');
    expect(fsChange).toBeDefined();
    expect(fsChange!.data.scope).toBe('all');
    expect(fsChange!.data.tool).toBe('task_resume');
    expect(fsChange!.data.session_id).toBe(parent);

    // Блокировка и currentStream сняты (проверка на свежем состоянии `c`).
    expect(c.status.blocked).toBeFalsy();
    expect(c.currentStream).toBeUndefined();
  });

  it('abort resume (orchestrator.cancel по stream_id): статус aborted, итог в родителе — resume_aborted', async () => {
    const { parent, child } = await createInterruptedChild('mockslow');

    const started = await orchestrator.startSubagentResume(child);
    // Даём стриму начаться (маркер resume записан → message.added у ребёнка),
    // затем «Стоп» — тем же путём, что POST /sessions/:id/abort
    await vi.waitFor(() => {
      expect(events.some((e) => e.sessionId === child && e.type === 'message.added')).toBe(true);
    }, { timeout: 5000 });
    orchestrator.cancel(started.stream_id);

    await vi.waitFor(async () => {
      const p = await sessionManager.getSession(parent);
      expect(p!.messages.some((m) => m.metadata?.type === 'subagent_resumed_result')).toBe(true);
    }, { timeout: 5000 });

    const p = (await sessionManager.getSession(parent))!;
    const resumeResultMsg = p.messages.find((m) => m.metadata?.type === 'subagent_resumed_result')!;
    expect(resumeResultMsg.metadata!.resume_status).toBe('aborted');
    // Очистка currentStream/блокировки выполняется в .finally() после записи
    // итога в родителя — ждём её по наблюдаемому признаку (не читаем синхронно:
    // гонка под нагрузкой).
    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(child);
      expect(s!.currentStream).toBeUndefined();
      expect(s!.status.blocked).toBeFalsy();
    }, { timeout: 5000 });
    const s = (await sessionManager.getSession(child))!;
    expect(s.status.blocked).toBeFalsy();
    expect(s.currentStream).toBeUndefined();
  });

  it('runSubagentResume напрямую: провайдер недоступен → failed, ошибка записана в родителя', async () => {
    const { parent, child } = await createInterruptedChild();
    // Сессия с несуществующим провайдером: getProvider вернёт null
    const result = await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: () => null,
        getWorkingDir: async () => tmpDir,
      },
      { child: (await sessionManager.getSession(child))!, parent: (await sessionManager.getSession(parent))!, streamId: 'st-1', abortSignal: new AbortController().signal },
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('Provider is not configured');
    const p = (await sessionManager.getSession(parent))!;
    const resumeResultMsg = p.messages.find((m) => m.metadata?.type === 'subagent_resumed_result')!;
    expect(resumeResultMsg.metadata!.resume_status).toBe('failed');
  });

  // ADR-041 × ADR-150: пустой финал саб-агента — не успех (раньше он молча
  // становился плейсхолдером со статусом `completed`). Поэтому resume такого
  // ребёнка обязан дать `failed` с причиной, а не «completed с плейсхолдером».
  it('resume после пустого финала: resume_status failed (не completed с плейсхолдером), durable stop-record empty', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    /** Провайдер, который молчит: пустой финальный чанк на каждой попытке. */
    const silentProvider = () => ({
      model: 'm',
      name: 'mocksilent',
      chatAsync: vi.fn(async function* () {
        yield { isFinal: true, content: '', toolCalls: [] };
      }),
    });

    // ─── 1. Первый прогон `task`: пустой финал → isError + stop-record empty ───
    const first = await taskTool.execute(
      { description: 'silent', prompt: 'hello', subagent_type: 'explore' },
      {
        sessionId: parent.id,
        messageId: 'm-empty',
        abortSignal: new AbortController().signal,
        workingDir: tmpDir,
        extra: {
          provider: silentProvider(),
          sessionManager,
          eventBus,
          sessionId: parent.id,
          agentRegistry: makeMockAgentRegistry(),
          retry: { maxRetries: 3, delaysMs: [10, 10, 10] },
        },
      },
    );

    expect(first.isError).toBe(true);
    expect(first.content).toContain('<status>error</status>');
    const childId = first.metadata!.child_session_id as string;
    const childAfterRun = (await sessionManager.getSession(childId))!;
    // Причина остановки — durable-запись (ADR-150), а не сообщение `role: error`.
    const stopsAfterRun = childAfterRun.messages.filter((m) => m.metadata?.type === 'execution_stopped');
    expect(stopsAfterRun).toHaveLength(1);
    expect(stopsAfterRun[0]!.metadata!.reason).toBe('empty');

    // ─── 2. Resume: провайдер снова молчит → прогон **failed**, не completed ──
    const resumed = await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: () => silentProvider() as never,
        getWorkingDir: async () => tmpDir,
      },
      {
        child: childAfterRun,
        parent: (await sessionManager.getSession(parent.id))!,
        streamId: 'st-empty-resume',
        abortSignal: new AbortController().signal,
        retry: { maxRetries: 3, delaysMs: [10, 10, 10] },
      },
    );

    expect(resumed.status).toBe('failed');
    expect(resumed.error).toContain('empty subagent response');
    expect(resumed.summary).toBeUndefined();

    // Итог в родителе — failed-класс (`task.resume_failed`), а не `completed`
    // с плейсхолдером: причина видна и модели, и человеку.
    const p = (await sessionManager.getSession(parent.id))!;
    const resumeResultMsg = p.messages.find((m) => m.metadata?.type === 'subagent_resumed_result')!;
    expect(resumeResultMsg).toBeDefined();
    expect(resumeResultMsg.metadata!.resume_status).toBe('failed');
    expect((resumeResultMsg.metadata!.i18n as { key?: string }).key).toBe('task.resume_failed');
    // Человекочитаемая ветка (`metadata.i18n.params.error`, её рисует UI) —
    // только фраза причины, без машинного конверта `<task_result>`.
    const i18nError = (resumeResultMsg.metadata!.i18n as { params?: { error?: string } }).params?.error;
    expect(i18nError).toBeDefined();
    expect(i18nError).not.toContain('<task_result>');
    expect(i18nError).toContain('empty subagent response');
    // `content` остаётся машинно-полным: конверт уходит модели.
    expect(resumeResultMsg.content).toContain('<task_result>');
    expect(resumeResultMsg.content).toContain('failed');
    expect(resumeResultMsg.content).toContain('empty subagent response');
    expect(resumeResultMsg.content).not.toContain('completed');

    // Durable-причина остановки появилась и у resume-прогона (свой stream_id).
    const childAfterResume = (await sessionManager.getSession(childId))!;
    const emptyStops = childAfterResume.messages.filter(
      (m) => m.metadata?.type === 'execution_stopped' && m.metadata?.reason === 'empty',
    );
    expect(emptyStops.length).toBeGreaterThanOrEqual(2);
  });

  it('LLMMessage-история resume содержит маркер последним user-сообщением', async () => {    const { parent, child } = await createInterruptedChild();
    // Промпт саб-агента теперь только из файлов: кладём его во временный каталог промптов.
    await mkdir(join(tmpDir, 'prompts', 'subagents'), { recursive: true });
    await writeFile(join(tmpDir, 'prompts', 'subagents', 'explore.ru.md'), 'You are a test subagent.');
    let captured: LLMMessage[] = [];
    let capturedSystem = '';
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* (messages: LLMMessage[], systemPrompt: string) {
        captured = messages;
        capturedSystem = systemPrompt;
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };
    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
        contextConfig: { systemPromptsDir: join(tmpDir, 'prompts') } as never,
      },
      { child: (await sessionManager.getSession(child))!, parent: (await sessionManager.getSession(parent))!, streamId: 'st-2', abortSignal: new AbortController().signal },
    );

    // ADR-070 §1.5: system — вторым аргументом chatAsync, в messages system-сообщения нет.
    expect(capturedSystem).toBe('You are a test subagent.');
    // ADR-026: продолжение (resume) не получает служебный блок [SUBAGENT].
    expect(capturedSystem).not.toContain('[SUBAGENT]');
    expect(captured.some((m) => m.role === 'system')).toBe(false);
    // user(промпт) + assistant(частичный) + user(маркер resume)
    const roles = captured.map((m) => m.role);
    expect(roles[0]).toBe('user');
    expect(roles[roles.length - 1]).toBe('user');
    expect(captured[captured.length - 1]!.content).toContain('Resume the interrupted task');
    // Частичный ответ саб-агента в контексте
    expect(captured.some((m) => m.role === 'assistant' && m.content === 'начал анализ...')).toBe(true);
  });

  // ADR-039: блок [TODO FINALIZE] в system prompt HTTP-resume — по тем же
  // условиям, что у `task` (доступный `todo_write` + непустой список ребёнка).
  it('ADR-039: блок финализации todo в system prompt resume', async () => {
    const { parent, child } = await createInterruptedChild();
    await mkdir(join(tmpDir, 'prompts', 'subagents'), { recursive: true });
    await writeFile(join(tmpDir, 'prompts', 'subagents', 'explore.ru.md'), 'ROLE RESUME');
    // У ребёнка есть задачи — блок должен включиться.
    await sessionManager.withLock(child, async (s) => {
      s.todos = [{ id: 't1', content: 'шаг', status: 'pending', priority: 'medium' }];
      await sessionManager.saveSession(s);
    });
    const registry = {
      get: (id: string) => (id === 'explore' ? { id, agentMode: ['subagent'], maxSteps: 2 } : undefined),
      getSubagents: () => [{ id: 'explore' }],
      getToolsForAgent: () => [{
        type: 'function',
        function: { name: 'todo_write', description: 'todo', parameters: {} },
      }],
    } as unknown as AgentRegistry;
    let capturedSystem = '';
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, systemPrompt: string) {
        capturedSystem = systemPrompt;
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: registry,
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
        contextConfig: stubContextFiles({
          systemPromptsDir: join(tmpDir, 'prompts'),
          getTodoFinalizePrompt: () => '[TODO FINALIZE] обнови статусы и сохрани id',
        }),
      },
      { child: (await sessionManager.getSession(child))!, parent: (await sessionManager.getSession(parent))!, streamId: 'st-todo', abortSignal: new AbortController().signal },
    );

    expect(capturedSystem).toContain('ROLE RESUME');
    expect(capturedSystem).toContain('[TODO FINALIZE]');
  });

  // Температура resumed-саб-агента: `agent.temperature` → настройки дочерней
  // сессии. Stored-сессию не мутируем — резолверу провайдера отдаётся клон.
  it('resume: провайдер получает температуру агента, stored-сессия не мутируется', async () => {
    const { parent, child } = await createInterruptedChild();
    let seen: Session | undefined;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(0.15),
        getProvider: (session) => {
          seen = session;
          return provider as never;
        },
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-temp-agent',
        abortSignal: new AbortController().signal,
      },
    );

    expect(seen!.settings.temperature).toBe(0.15);
    // Хранимая сессия не перезаписана: температура агента — параметр прогона.
    const stored = (await sessionManager.getSession(child))!;
    expect(stored.settings.temperature).toBeUndefined();
  });

  it('resume: у агента температуры нет → температура дочерней сессии', async () => {
    const { parent, child } = await createInterruptedChild();
    const before = (await sessionManager.getSession(child))!;
    before.settings = { ...before.settings, temperature: 0.55 };
    await sessionManager.updateSession(before);

    let seen: Session | undefined;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: (session) => {
          seen = session;
          return provider as never;
        },
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-temp-session',
        abortSignal: new AbortController().signal,
      },
    );

    expect(seen!.settings.temperature).toBe(0.55);
    const stored = (await sessionManager.getSession(child))!;
    expect(stored.settings.temperature).toBe(0.55);
  });

  it('resume: provider/model/sampling агента уходят в getProvider, stored-сессия не мутируется', async () => {
    const { parent, child } = await createInterruptedChild();
    let seen: Session | undefined;
    let seenOverrides: { topP?: number; topK?: number } | undefined;
    const provider = {
      model: 'agent-model',
      name: 'agent-prov',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(undefined, {
          provider: 'agent-prov',
          model: 'agent-model',
          topP: 0.8,
          topK: 40,
        }),
        getProvider: (session, overrides) => {
          seen = session;
          seenOverrides = overrides;
          return provider as never;
        },
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-agent-pair',
        abortSignal: new AbortController().signal,
      },
    );

    // Резолверу ушёл клон: пара агента и sampling — параметры прогона.
    expect(seen!.settings.provider).toBe('agent-prov');
    expect(seen!.settings.model).toBe('agent-model');
    expect(seenOverrides).toEqual({ topP: 0.8, topK: 40 });
    // Хранимая сессия не перезаписана: у неё прежняя пара.
    const stored = (await sessionManager.getSession(child))!;
    expect(stored.settings.provider).toBe('mockres');
    expect(stored.settings.model).toBe('m');
  });

  it('resume: у агента нет пары → провайдер ребёнка не перетирается', async () => {
    const { parent, child } = await createInterruptedChild();
    let seen: Session | undefined;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: (session) => {
          seen = session;
          return provider as never;
        },
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-no-agent-pair',
        abortSignal: new AbortController().signal,
      },
    );

    expect(seen!.settings.provider).toBe('mockres');
    expect(seen!.settings.model).toBe('m');
  });

  it('ADR-069: getProjectInstructions добавляет проектные инструкции в system prompt resume', async () => {
    const { parent, child } = await createInterruptedChild();
    let capturedSystem = '';
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, systemPrompt: string) {
        capturedSystem = systemPrompt;
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProjectInstructions: async () => '[PROJECT INSTRUCTIONS]\nRESUME-RULES\n[END PROJECT INSTRUCTIONS]',
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      { child: (await sessionManager.getSession(child))!, parent: (await sessionManager.getSession(parent))!, streamId: 'st-instr', abortSignal: new AbortController().signal },
    );

    expect(capturedSystem).toContain('RESUME-RULES');
  });

  it('ADR-069: systemPrompt override ребёнка — getProjectInstructions не применяется', async () => {
    const { parent, child } = await createInterruptedChild();
    await sessionManager.withLock(child, async (s) => {
      s.settings.systemPrompt = 'CHILD-OVERRIDE';
      await sessionManager.saveSession(s);
    });
    let capturedSystem = '';
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* (_messages: unknown, systemPrompt: string) {
        capturedSystem = systemPrompt;
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };
    let resolverCalled = false;

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProjectInstructions: async () => {
          resolverCalled = true;
          return '[PROJECT INSTRUCTIONS]\nRESUME-RULES\n[END PROJECT INSTRUCTIONS]';
        },
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      { child: (await sessionManager.getSession(child))!, parent: (await sessionManager.getSession(parent))!, streamId: 'st-ovr', abortSignal: new AbortController().signal },
    );

    expect(resolverCalled).toBe(false);
    expect(capturedSystem ?? '').not.toContain('RESUME-RULES');
  });

  it('ADR-071 §2.1 + ADR-070: resume наследует MCP-скоуп и modelPriceLoader', async () => {    const { parent, child } = await createInterruptedChild();
    let capturedMcp: string[] | undefined;
    const registry = {
      get: (id: string) => (id === 'explore'
        ? { id, agentMode: ['subagent'], maxSteps: 2 }
        : undefined),
      getSubagents: () => [{ id: 'explore' }],
      getToolsForAgent: (_id: string, mcp?: string[]) => {
        capturedMcp = mcp;
        return [];
      },
    } as unknown as AgentRegistry;

    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        yield { isFinal: false, content: 'x', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      }),
    };
    const loadedModels: string[] = [];

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: registry,
        mcpServers: ['srvA'],
        modelPriceLoader: (m: string) => {
          loadedModels.push(m);
          return null;
        },
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-3',
        abortSignal: new AbortController().signal,
      },
    );

    expect(capturedMcp).toEqual(['srvA']);
    expect(loadedModels.length).toBeGreaterThan(0);
  });

  it('ADR-029: resume использует наследованный child.settings.permission, а не deps.permissionConfig', async () => {
    const { parent, child } = await createInterruptedChild();
    // Наследованные от родителя правила — на дочерней сессии.
    const childPerm: PermissionConfig = { rules: { write_file: 'deny' }, askTimeoutMs: 1111 };
    await sessionManager.withLock(child, async (s) => {
      s.settings.permission = childPerm;
      await sessionManager.saveSession(s);
    });

    // Probe-тул фиксирует эффективный permission-конфиг, который видит саб-агент.
    const seen: Record<string, unknown> = {};
    const probeTool: ToolDefinition = {
      name: 'probe_permission',
      description: 'probe',
      parameters: z.object({}),
      capabilities: [],
      execute: async (_args: unknown, ctx: ToolContext) => {
        seen.permissionConfig = ((ctx.extra ?? {}) as Record<string, unknown>).permissionConfig;
        return { content: 'probe-ok' };
      },
    };
    const toolRegistry = createToolRegistry();
    toolRegistry.register(probeTool);

    let calls = 0;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        calls++;
        if (calls === 1) {
          yield {
            isFinal: false,
            content: '',
            toolCalls: [{
              id: 'probe_p1',
              type: 'function',
              function: { name: 'probe_permission', arguments: '{}' },
            }],
          };
        } else {
          yield { isFinal: true, content: 'done', toolCalls: [] };
        }
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        toolRegistry,
        // Глобальный конфиг — с другими правилами; он НЕ должен использоваться.
        permissionConfig: { rules: { write_file: 'allow' }, askTimeoutMs: 2222 },
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-perm',
        abortSignal: new AbortController().signal,
      },
    );

    // ADR-029 (chain-no-copy): тул видит **эффективные** правила прогона —
    // правила ребёнка, собранные по цепочке `parentId`, плюс `deny`-дополнения
    // роли; глобальный `deps.permissionConfig` (write_file: allow) НЕ используется.
    const effective = seen.permissionConfig as PermissionConfig;
    expect(effective.rules.write_file).toBe('deny');
    expect(effective.rules.task).toBe('deny');
    expect(effective.askTimeoutMs).toBe(1111);
  });

  it('ADR-075/ADR-076: проектные зависимости прокидываются в tool-extra resumed-саб-агента', async () => {
    const { parent, child } = await createInterruptedChild();

    // Probe-тул: фиксирует проектную часть ctx.extra, которую видит саб-агент.
    const seen: Record<string, unknown> = {};
    const probeTool: ToolDefinition = {
      name: 'probe_project_extra',
      description: 'probe',
      parameters: z.object({}),
      capabilities: [],
      execute: async (_args: unknown, ctx: ToolContext) => {
        const extra = (ctx.extra ?? {}) as Record<string, unknown>;
        seen.projectStore = extra.projectStore;
        seen.workspacesRoot = extra.workspacesRoot;
        seen.sshKeyStore = extra.sshKeyStore;
        seen.gitService = extra.gitService;
        seen.workspaceManaged = extra.workspaceManaged;
        seen.getWorkspaceOutsideRootPolicy = extra.getWorkspaceOutsideRootPolicy;
        return { content: 'probe-ok' };
      },
    };
    const toolRegistry = createToolRegistry();
    toolRegistry.register(probeTool);

    const projectStoreMock = { load: async () => null };
    const sshKeyStoreMock = stubSshKeys();
    const gitServiceMock = {} as unknown as GitService;

    let calls = 0;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        calls++;
        if (calls === 1) {
          yield {
            isFinal: false,
            content: '',
            toolCalls: [{
              id: 'probe_1',
              type: 'function',
              function: { name: 'probe_project_extra', arguments: '{}' },
            }],
          };
        } else {
          yield { isFinal: true, content: 'done', toolCalls: [] };
        }
      }),
    };

    await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        toolRegistry,
        projectStore: projectStoreMock,
        workspacesRoot: '/ws-root',
        sshKeyStore: sshKeyStoreMock,
        gitService: gitServiceMock,
        workspaceManaged: true,
        getWorkspaceOutsideRootPolicy: () => 'deny',
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-extra',
        abortSignal: new AbortController().signal,
      },
    );

    expect(seen.projectStore).toBe(projectStoreMock);
    expect(seen.workspacesRoot).toBe('/ws-root');
    expect(seen.sshKeyStore).toBe(sshKeyStoreMock);
    expect(seen.gitService).toBe(gitServiceMock);
    expect(seen.workspaceManaged).toBe(true);
    expect((seen.getWorkspaceOutsideRootPolicy as () => string)()).toBe('deny');
  });

  // ─── ADR-149: продолжение с новыми указаниями и сменой пары ───
  it('ADR-149: указания (prompt) → user-сообщение с metadata.continuation, маркера resume нет', async () => {
    const { child } = await createInterruptedChild();

    const started = await orchestrator.startSubagentResume(child, { prompt: 'теперь проверь тесты' });
    expect(started.status).toBe('started');

    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(child);
      expect(s!.status.blocked).toBeFalsy();
      expect(s!.currentStream).toBeUndefined();
    }, { timeout: 5000 });

    const c = (await sessionManager.getSession(child))!;
    const continuation = c.messages.find((m) => m.metadata?.continuation === true);
    expect(continuation).toBeDefined();
    expect(continuation!.role).toBe(MessageRole.USER);
    expect(continuation!.content).toBe('теперь проверь тесты');
    expect(continuation!.metadata?.resume).toBeUndefined();
    // Служебный маркер resume в этом прогоне не писался (текст заменил его).
    expect(c.messages.some((m) => m.metadata?.resume === true)).toBe(false);
  });

  it('ADR-149: без указаний — прежний служебный маркер resume', async () => {
    const { child } = await createInterruptedChild();
    await orchestrator.startSubagentResume(child);
    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(child);
      expect(s!.status.blocked).toBeFalsy();
      expect(s!.currentStream).toBeUndefined();
    }, { timeout: 5000 });
    const c = (await sessionManager.getSession(child))!;
    expect(c.messages.some((m) => m.metadata?.resume === true)).toBe(true);
    expect(c.messages.some((m) => m.metadata?.continuation === true)).toBe(false);
  });

  it('ADR-149: model/provider обновляют настройки ребёнка', async () => {
    const { child } = await createInterruptedChild();
    await orchestrator.startSubagentResume(child, { model: 'm2', provider: 'mockres' });
    await vi.waitFor(async () => {
      const s = await sessionManager.getSession(child);
      expect(s!.status.blocked).toBeFalsy();
      expect(s!.currentStream).toBeUndefined();
    }, { timeout: 5000 });
    const c = (await sessionManager.getSession(child))!;
    expect(c.settings.model).toBe('m2');
    expect(c.settings.provider).toBe('mockres');
  });

  it('ADR-149: пара без провайдера не блокирует запуск (валидация пары не дублируется)', async () => {
    const { parent, child } = await createInterruptedChild();
    await orchestrator.startSubagentResume(child, { provider: 'no-such-provider' });
    await vi.waitFor(async () => {
      const p = await sessionManager.getSession(parent);
      expect(p!.messages.some((m) => m.metadata?.type === 'subagent_resumed_result')).toBe(true);
    }, { timeout: 5000 });
    const c = (await sessionManager.getSession(child))!;
    // Пара записана в настройки ребёнка; невалидный провайдер дал обычный
    // failed-путь (NO_PROVIDER), а не отказ на границе.
    expect(c.settings.provider).toBe('no-such-provider');
    const p = (await sessionManager.getSession(parent))!;
    const result = p.messages.find((m) => m.metadata?.type === 'subagent_resumed_result')!;
    expect(result.metadata!.resume_status).toBe('failed');
  });

  // ─── ADR-149: resume дренирует очередь ребёнка ───
  it('ADR-149: resume дренирует очередь ребёнка — сообщение уходит в историю, второй вызов LLM', async () => {
    const { parent, child } = await createInterruptedChild();
    // Сообщение, доставленное занятому ребёнку (`delivery: 'queue'`), лежит в
    // его обычной очереди: после resume ребёнок обязан подхватить его сам.
    await sessionManager.addPendingMessage(child, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('уточнение из очереди')],
      content: 'уточнение из очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
    });

    const contents = ['первый проход', 'второй проход'];
    let calls = 0;
    const provider = {
      model: 'm',
      name: 'mockres',
      chatAsync: vi.fn().mockImplementation(async function* () {
        const content = contents[Math.min(calls, contents.length - 1)]!;
        calls += 1;
        yield { isFinal: true, content, toolCalls: [] };
      }),
    };

    const result = await runSubagentResume(
      {
        sessionManager,
        eventBus,
        agentRegistry: makeMockAgentRegistry(),
        getProvider: () => provider as never,
        getWorkingDir: async () => tmpDir,
      },
      {
        child: (await sessionManager.getSession(child))!,
        parent: (await sessionManager.getSession(parent))!,
        streamId: 'st-drain',
        abortSignal: new AbortController().signal,
      },
    );

    expect(result.status).toBe('completed');
    // Ровно два вызова LLM: resume + один проход дренажа очереди.
    expect(calls).toBe(2);

    const saved = (await sessionManager.getSession(child))!;
    expect(saved.pendingMessages ?? []).toHaveLength(0);
    const delivered = saved.messages.find(
      (m) => m.role === MessageRole.USER && m.content === 'уточнение из очереди',
    );
    expect(delivered).toBeDefined();
    expect(delivered!.seq).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────
// ADR-149: продолжение с текстом — обычное user-сообщение
// (`metadata.continuation`), а не служебный маркер. Маркер остаётся
// для путей без текста (HTTP-resume, автовосстановление).
// ─────────────────────────────────────────────────────────────────────

describe('appendContinuationMessage (ADR-149)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-continuation-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('пишет user-сообщение с текстом указания и меткой continuation', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const child = await sessionManager.createSession({
      title: 'Child',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    const events: Array<{ sessionId: string; type: string }> = [];
    const origPublish = eventBus.publish.bind(eventBus);
    eventBus.publish = ((sessionId: string, type: never) => {
      events.push({ sessionId, type });
      return origPublish(sessionId, type, {});
    }) as typeof eventBus.publish;

    const updated = await appendContinuationMessage(sessionManager, eventBus, {
      child,
      parentSessionId: parent.id,
      streamId: 'st-cont',
      text: 'теперь сделай вот это',
    });

    const msg = updated.messages.at(-1)!;
    expect(msg.role).toBe(MessageRole.USER);
    expect(msg.content).toBe('теперь сделай вот это');
    expect(msg.parts?.[0]).toEqual(expect.objectContaining({ type: 'text', data: 'теперь сделай вот это' }));
    expect(msg.metadata?.continuation).toBe(true);
    expect(msg.metadata?.stream_id).toBe('st-cont');
    expect(msg.author).toBe('user');
    // Служебного маркера resume в этом сообщении нет.
    expect(msg.metadata?.resume).toBeUndefined();
    // Событие — в канал ребёнка и в канал родителя (`child.message.added`).
    expect(events.some((e) => e.sessionId === child.id && e.type === 'message.added')).toBe(true);
    expect(events.some((e) => e.sessionId === parent.id && e.type === 'child.message.added')).toBe(true);
  });
});
