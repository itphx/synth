/**
 * Политика фиксированной модели агента на HTTP-границе сессий
 * (`POST /sessions`, `PATCH /sessions/:id`).
 *
 * Проверяется: пара агента сохраняется в `settings.provider`/`model` с
 * маркером `modelSource='agent'`, прежняя пользовательская пара — в
 * `modelBeforeAgent`; переключение на агента без фиксированной модели
 * возвращает прежнюю пару; PATCH `provider`/`model` при фиксированном агенте
 * не меняет эффективную пару; `modelGroup` сохраняется.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';
import { setAgentModelResolver } from '../serialize.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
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

/** Реестр агентов: `fixed` — с фиксированной парой, `plain` — без пары. */
function agentRegistry() {
  return {
    get: (id: string) => {
      if (id === 'fixed') {
        return {
          id,
          provider: 'agent-p',
          model: 'agent-m',
          agentMode: ['primary'],
          capabilities: [],
          enabled: true,
        };
      }
      if (id === 'plain') {
        return { id, agentMode: ['primary'], capabilities: [], enabled: true };
      }
      return undefined;
    },
    list: () => [],
    getSubagents: () => [],
    getToolsForAgent: () => [],
  };
}

function createMockOrchestrator(registry: unknown) {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getModelPricing: vi.fn().mockReturnValue(null),
    agentRegistry: registry,
  };
}

function createTestApp(tmpDir: string) {
  const app = new Hono();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator(agentRegistry());

  const sessionRoutes = createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: queueManager as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
    },
  );

  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager };
}

const json = { 'Content-Type': 'application/json' };

describe('POST/PATCH /api/v2/sessions — политика фиксированной модели агента', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-agent-model-'));
  });

  afterEach(async () => {
    setAgentModelResolver(undefined);
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createSession(app: Hono, body: Record<string, unknown>): Promise<Response> {
    return app.request('/api/v2/sessions', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ title: 'S', ...body }),
    });
  }

  async function patchSession(app: Hono, id: string, settings: Record<string, unknown>): Promise<Response> {
    return app.request(`/api/v2/sessions/${id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ settings }),
    });
  }

  it('POST с агентом с фиксированной моделью сохраняет пару и прежнюю пользовательскую', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const res = await createSession(app, {
      settings: { agentRole: 'fixed', provider: 'user-p', model: 'user-m' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const stored = (await sessionManager.getSession(body.id))!;
    expect(stored.settings.provider).toBe('agent-p');
    expect(stored.settings.model).toBe('agent-m');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('POST с агентом без фиксированной модели сохраняет пользовательскую пару', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const res = await createSession(app, {
      settings: { agentRole: 'plain', provider: 'user-p', model: 'user-m' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const stored = (await sessionManager.getSession(body.id))!;
    expect(stored.settings.provider).toBe('user-p');
    expect(stored.settings.model).toBe('user-m');
    expect(stored.settings.modelSource).toBeUndefined();
    expect(stored.settings.modelBeforeAgent).toBeUndefined();
  });

  it('POST с фиксированным агентом и неразрешимой парой сохраняет объявленные половины', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    // Резолвер отказывает: пара не разрешается по каталогу.
    setAgentModelResolver(() => ({ failure: { code: 'agent_model_unknown' } }));
    const res = await createSession(app, {
      settings: { agentRole: 'fixed', provider: 'user-p', model: 'user-m' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const stored = (await sessionManager.getSession(body.id))!;
    // Объявленные половины агента (provider/model из определения) сохранены.
    expect(stored.settings.provider).toBe('agent-p');
    expect(stored.settings.model).toBe('agent-m');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('PATCH: смена агента на фиксированного применяет пару и сохраняет прежнюю', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      settings: { agentRole: 'plain', provider: 'user-p', model: 'user-m' } as never,
    });
    const res = await patchSession(app, session.id, { agentRole: 'fixed' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.settings.agentRole).toBe('fixed');
    expect(stored.settings.provider).toBe('agent-p');
    expect(stored.settings.model).toBe('agent-m');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('PATCH: смена на агента без фиксированной модели возвращает прежнюю пару', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      settings: {
        agentRole: 'fixed',
        provider: 'agent-p',
        model: 'agent-m',
        modelSource: 'agent',
        modelBeforeAgent: { provider: 'user-p', model: 'user-m' },
      } as never,
    });
    const res = await patchSession(app, session.id, { agentRole: 'plain' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.settings.agentRole).toBe('plain');
    expect(stored.settings.provider).toBe('user-p');
    expect(stored.settings.model).toBe('user-m');
    expect(stored.settings.modelSource).toBe('user');
    expect(stored.settings.modelBeforeAgent).toBeUndefined();
  });

  it('PATCH provider/model при фиксированном агенте не меняет эффективную пару', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      settings: {
        agentRole: 'fixed',
        provider: 'agent-p',
        model: 'agent-m',
        modelSource: 'agent',
        modelBeforeAgent: { provider: 'user-p', model: 'user-m' },
      } as never,
    });
    const res = await patchSession(app, session.id, { provider: 'other-p', model: 'other-m' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.settings.provider).toBe('agent-p');
    expect(stored.settings.model).toBe('agent-m');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('PATCH: modelGroup сохраняется при смене агента на фиксированного', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      settings: { agentRole: 'plain', provider: 'user-p', model: 'user-m', modelGroup: 'g1' } as never,
    });
    const res = await patchSession(app, session.id, { agentRole: 'fixed' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.settings.modelGroup).toBe('g1');
    expect(stored.settings.provider).toBe('agent-p');
    expect(stored.settings.model).toBe('agent-m');
  });

  it('PATCH: явная смена пары пользователем при нефиксированном агенте ставит modelSource=user', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      settings: {
        agentRole: 'plain',
        provider: 'user-p',
        model: 'user-m',
        modelSource: 'user',
        modelBeforeAgent: { provider: 'old-p', model: 'old-m' },
      } as never,
    });
    const res = await patchSession(app, session.id, { provider: 'new-p', model: 'new-m' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.settings.provider).toBe('new-p');
    expect(stored.settings.model).toBe('new-m');
    expect(stored.settings.modelSource).toBe('user');
    expect(stored.settings.modelBeforeAgent).toBeUndefined();
  });
});
