/**
 * ADR-107: `GET /api/v2/sessions/:id/memory` — агрегаты памяти для вкладки
 * «Память» правой панели: что ушло в контекст последнего хода, факты и индексы
 * в скоупе сессии. Текстов фактов/чанков эндпоинт не отдаёт.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, PromptMemoryMeta } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import { EventBus, FileStore, SessionManager } from '../../index.js';

/** ADR-160: имя провайдера памяти и его namespace. */
const MEMORY_PROVIDER = 'synth-memory';
const MEMORY_NAMESPACE = `plugin:${MEMORY_PROVIDER}`;
import type { MemoryFactRepository } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from '../../storage/ports/memory-index-repository.js';
import { createSessionRoutes } from './sessions.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => {
      await next();
    },
  } as unknown as AuthKit;
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    getPromptInfo: vi.fn(),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

/** Минимальные записи: эндпоинт читает только эти поля. */
function fact(projectId?: string) {
  return { id: generateId(), namespace: MEMORY_NAMESPACE, projectId };
}

function index(
  scope: 'project' | 'instance',
  state: string,
  projectId?: string,
  enabled?: boolean,
) {
  return {
    id: generateId(),
    name: `${scope}-${state}`,
    namespace: MEMORY_NAMESPACE,
    scope,
    state,
    projectId,
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

/**
 * Минимальное сообщение истории; `memory` — `promptMeta.memory` (ADR-107):
 * блоки памяти, попавшие в промпт хода. Без него `promptMeta` не задаётся.
 */
function historyMessage(seq: number, memory?: PromptMemoryMeta): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq,
    origin: 'local',
    parts: [makeTextPart('ответ')],
    content: 'ответ',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...(memory
      ? {
          promptMeta: {
            agentRole: 'assistant',
            generation: seq,
            expected: 'hit' as const,
            cachedTokens: 0,
            validated: true,
            memory,
          },
        }
      : {}),
  };
}

interface Stand {
  app: Hono;
  sessionManager: SessionManager;
}

function createApp(
  memory?: {
    facts: MemoryFactRepository;
    indexes: MemoryIndexRepository;
    isPluginActive: (providerName: string) => boolean;
    defaultProvider?: string;
  },
  projectStore?: { load: (id: string) => Promise<{ memory?: { provider?: string | null } } | null> },
): Stand {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const orchestrator = createMockOrchestrator();
  app.route(
    '/api/v2/sessions',
    createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus: new EventBus(),
        queueManager: createMockQueueManager() as never,
        processMessage: orchestrator.createProcessMessage() as never,
        orchestrator: orchestrator as never,
        ...(memory ? { memory } : {}),
        ...(projectStore ? { projectStore: projectStore as never } : {}),
      },
      {},
    ),
  );
  return { app, sessionManager };
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-memory-'));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('GET /api/v2/sessions/:id/memory', () => {
  it('возвращает блоки последнего хода и агрегаты скоупа', async () => {
    const facts = {
      list: vi.fn(async () => [fact('p1'), fact(undefined), fact('p2')]),
      count: vi.fn(),
    } as unknown as MemoryFactRepository;
    const indexes = {
      listIndexes: vi.fn(async () => [
        index('project', 'ready', 'p1'),
        index('project', 'failed', 'p1', false),
        index('instance', 'ready'),
        index('project', 'ready', 'p2'),
      ]),
    } as unknown as MemoryIndexRepository;

    const { app, sessionManager } = createApp({
      facts,
      indexes,
      isPluginActive: (name: string) => name === MEMORY_PROVIDER,
      defaultProvider: MEMORY_PROVIDER,
    });
    const session = await sessionManager.createSession({ title: 'S', projectId: 'p1' });
    await sessionManager.addMessage(session.id, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('ответ')],
      content: 'ответ',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      promptMeta: {
        agentRole: 'assistant',
        generation: 1,
        expected: 'hit',
        cachedTokens: 0,
        validated: true,
        memory: {
          facts: { chars: 100, estTokens: 25, status: 'loaded' },
          recall: { chars: 0, estTokens: 0, status: 'empty' },
        },
      },
    });

    // ADR-148 этап 4: полная история не читается (на длинной сессии это
    // десятки секунд и обрыв клиентского дедлайна).
    const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      indexes: { items: Array<{ scope: string; state: string; enabled: boolean }> };
    } & Record<string, unknown>;

    expect(getSessionSpy).not.toHaveBeenCalled();

    expect(body).toMatchObject({
      provider: { name: MEMORY_PROVIDER, active: true, readiness: 'degraded' },
      scope: { projectId: 'p1' },
      projectMemory: { provider: null },
      lastContext: {
        facts: { chars: 100, estTokens: 25, status: 'loaded' },
        recall: { chars: 0, estTokens: 0, status: 'empty' },
      },
      facts: { active: 2 },
      indexes: { total: 3, project: 2, instance: 1, ready: 2, building: 0, failed: 1 },
      readiness: 'degraded',
    });
    expect(body.indexes.items).toHaveLength(3);
    expect(body.indexes.items.map((item: { scope: string }) => item.scope).sort()).toEqual([
      'instance', 'project', 'project',
    ]);
    expect(body.indexes.items.find((item: { state: string }) => item.state === 'failed')?.enabled).toBe(false);
    expect(body.indexes.items.find((item: { scope: string }) => item.scope === 'instance')?.enabled).toBe(true);
  });

  it('facts.active считает видимые: project + projects-scope + instance', async () => {
    const facts = {
      list: vi.fn(async () => [
        { id: 'a', namespace: MEMORY_NAMESPACE, projectId: 'p1', scope: 'project' },
        { id: 'b', namespace: MEMORY_NAMESPACE, scope: 'projects', projectIds: ['p1', 'p9'] },
        { id: 'c', namespace: MEMORY_NAMESPACE, scope: 'instance' },
        { id: 'd', namespace: MEMORY_NAMESPACE, projectId: 'p2', scope: 'project' },
        { id: 'e', namespace: MEMORY_NAMESPACE, scope: 'projects', projectIds: ['p2'] },
      ]),
      count: vi.fn(),
    } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp({
      facts,
      indexes,
      isPluginActive: (name: string) => name === MEMORY_PROVIDER,
      defaultProvider: MEMORY_PROVIDER,
    });
    const withProject = await sessionManager.createSession({ title: 'S', projectId: 'p1' });
    const body = (await (await app.request(`/api/v2/sessions/${withProject.id}/memory`)).json()) as {
      facts: { active: number };
    };
    // a (project p1) + b (projects p1) + c (instance); d/e чужие — не видны.
    expect(body.facts.active).toBe(3);
    const withoutProject = await sessionManager.createSession({ title: 'NoProject' });
    const noProjectBody = (await (await app.request(`/api/v2/sessions/${withoutProject.id}/memory`)).json()) as {
      facts: { active: number };
    };
    // Сессия без проекта видит только instance-скоуп.
    expect(noProjectBody.facts.active).toBe(1);
  });

  it('project.memory.provider → projectMemory.provider (выбор проекта)', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp(
      {
        facts,
        indexes,
        isPluginActive: (name: string) => name === 'other-memory',
        defaultProvider: MEMORY_PROVIDER,
      },
      { load: async () => ({ memory: { provider: 'other-memory' } }) },
    );
    const session = await sessionManager.createSession({ title: 'S', projectId: 'p1' });

    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projectMemory: unknown;
      provider: { name: string | null; active: boolean; readiness: string };
      readiness: string;
    };
    expect(body.projectMemory).toEqual({ provider: 'other-memory' });
    expect(body.provider).toEqual({ name: 'other-memory', active: true, readiness: 'ready' });
    expect(body.readiness).toBe('ready');
  });

  it('провайдер проекта не активен → missing: true, readiness unavailable', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp(
      {
        facts,
        indexes,
        isPluginActive: (name: string) => name === MEMORY_PROVIDER,
        defaultProvider: MEMORY_PROVIDER,
      },
      { load: async () => ({ memory: { provider: 'ghost-memory' } }) },
    );
    const session = await sessionManager.createSession({ title: 'S', projectId: 'p1' });

    const body = (await (await app.request(`/api/v2/sessions/${session.id}/memory`)).json()) as {
      provider: { name: string | null; active: boolean; readiness: string; missing?: boolean };
      projectMemory: unknown;
      readiness: string;
    };
    expect(body.provider).toEqual({
      name: 'ghost-memory',
      active: false,
      readiness: 'unavailable',
      missing: true,
    });
    expect(body.projectMemory).toEqual({ provider: 'ghost-memory' });
    expect(body.readiness).toBe('unavailable');
  });

  it('дефолт инстанса пуст и проекта нет → провайдера нет (readiness unavailable)', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp({ facts, indexes, isPluginActive: () => true });
    const session = await sessionManager.createSession({ title: 'S' });

    const body = (await (await app.request(`/api/v2/sessions/${session.id}/memory`)).json()) as {
      provider: { name: string | null; active: boolean; readiness: string; missing?: boolean };
      projectMemory: unknown;
      readiness: string;
    };
    expect(body.provider).toEqual({ name: null, active: false, readiness: 'unavailable' });
    expect(body.provider.missing).toBeUndefined();
    expect(body.projectMemory).toBeNull();
    expect(body.readiness).toBe('unavailable');
  });

  it('lastContext берётся из хвоста истории (последние сообщения без promptMeta не мешают)', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp({
      facts,
      indexes,
      isPluginActive: (name: string) => name === MEMORY_PROVIDER,
      defaultProvider: MEMORY_PROVIDER,
    });
    const session = await sessionManager.createSession({ title: 'S', projectId: 'p1' });
    const memoryMeta: PromptMemoryMeta = {
      facts: { chars: 100, estTokens: 25, status: 'loaded' },
      recall: { chars: 0, estTokens: 0, status: 'empty' },
    };
    await sessionManager.addMessage(session.id, historyMessage(1, memoryMeta));
    // Последующие сообщения без `promptMeta.memory` — блоки остаются от прошлого хода.
    await sessionManager.addMessage(session.id, historyMessage(2));
    await sessionManager.addMessage(session.id, historyMessage(3));

    const getSessionSpy = vi.spyOn(sessionManager, 'getSession');
    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lastContext: unknown };
    expect(body.lastContext).toEqual(memoryMeta);
    expect(getSessionSpy).not.toHaveBeenCalled();
  });

  it('в хвосте нет promptMeta.memory → lastContext: null (полная история не читается)', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp({
      facts,
      indexes,
      isPluginActive: (name: string) => name === MEMORY_PROVIDER,
      defaultProvider: MEMORY_PROVIDER,
    });
    const session = await sessionManager.createSession({ title: 'S' });
    await sessionManager.addMessage(session.id, historyMessage(1));
    await sessionManager.addMessage(session.id, historyMessage(2));

    const getSessionSpy = vi.spyOn(sessionManager, 'getSession');
    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { lastContext: unknown }).lastContext).toBeNull();
    expect(getSessionSpy).not.toHaveBeenCalled();
  });

  it('без ходов — lastContext: null', async () => {
    const facts = { list: vi.fn(async () => []) } as unknown as MemoryFactRepository;
    const indexes = { listIndexes: vi.fn(async () => []) } as unknown as MemoryIndexRepository;
    const { app, sessionManager } = createApp({
      facts,
      indexes,
      isPluginActive: (name: string) => name === MEMORY_PROVIDER,
      defaultProvider: MEMORY_PROVIDER,
    });
    const session = await sessionManager.createSession({ title: 'S' });

    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { lastContext: unknown }).lastContext).toBeNull();
  });

  it('плагин не активен → 200, readiness unavailable', async () => {
    const { app, sessionManager } = createApp();
    const session = await sessionManager.createSession({ title: 'S' });

    const res = await app.request(`/api/v2/sessions/${session.id}/memory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      provider: { name: string | null; active: boolean };
      readiness: string;
      indexes: { total: number };
    };
    expect(body.provider.active).toBe(false);
    expect(body.provider.name).toBeNull();
    expect(body.readiness).toBe('unavailable');
    expect(body.indexes.total).toBe(0);
  });

  it('несуществующая сессия → 404', async () => {
    const { app } = createApp();
    const res = await app.request('/api/v2/sessions/нет-такой/memory');
    expect(res.status).toBe(404);
  });
});
