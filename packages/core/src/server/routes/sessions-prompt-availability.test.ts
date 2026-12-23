/**
 * `POST /api/v2/sessions/:id/prompt` — проверка доступности пары провайдер/модель.
 *
 * Отключённые администратором провайдер/модель отклоняются **до** вложений и
 * постановки в очередь: `400 PROVIDER_DISABLED` / `MODEL_DISABLED` с
 * `details`. Нет записи в каталоге (`undefined`) — не блокируем. Тело запроса
 * (`provider`/`model`) перекрывает настройки сессии.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes, type SessionRoutesDeps } from './sessions.js';
import { resolveAgentModelPair } from '../../engine/orchestrator/routing.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelAccess } from '@itphx/synth-shared';
// ACL моделей: приём промпта спрашивает тот же резолвер, что список каталога,
// WS-кадр и движок (`findForbiddenModelAccess`).
import type { ModelAccessGate } from '../../models/model-access.js';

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

function createMockOrchestrator(agentRegistry?: unknown) {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getModelPricing: vi.fn().mockReturnValue(null),
    ...(agentRegistry ? { agentRegistry } : {}),
  };
}

type Availability = NonNullable<SessionRoutesDeps['llmAvailability']>;

function createTestApp(
  tmpDir: string,
  opts?: { llmAvailability?: Availability; remoteClient?: unknown; agentRegistry?: unknown },
) {
  const app = new Hono();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator(opts?.agentRegistry);

  const sessionRoutes = createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: queueManager as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
      ...(opts?.llmAvailability ? { llmAvailability: opts.llmAvailability } : {}),
      ...(opts?.remoteClient ? { getRemoteClient: () => opts.remoteClient as never } : {}),
    },
  );

  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager };
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe('POST /api/v2/sessions/:id/prompt — доступность провайдера/модели', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-availability-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('провайдер отключён → 400 PROVIDER_DISABLED + details.provider, очередь пуста', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      llmAvailability: {
        isProviderEnabled: (name) => (name === 'disabled-provider' ? false : true),
        isModelEnabled: () => true,
      },
    });
    const session = await sessionManager.createSession({
      title: 'A',
      userId: 'local',
      settings: { provider: 'disabled-provider', model: 'model-1' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('PROVIDER_DISABLED');
    expect(body.error.details).toEqual({ provider: 'disabled-provider' });
    expect(body.error.message).toContain('disabled-provider');

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages).toHaveLength(0);
  });

  it('модель отключена → 400 MODEL_DISABLED + details {provider, model}, очередь пуста', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: (provider, model) => !(provider === 'p1' && model === 'off-model'),
      },
    });
    const session = await sessionManager.createSession({
      title: 'B',
      userId: 'local',
      settings: { provider: 'p1', model: 'off-model' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_DISABLED');
    expect(body.error.details).toEqual({ provider: 'p1', model: 'off-model' });

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages).toHaveLength(0);
  });

  it('провайдер проверяется раньше модели', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      llmAvailability: {
        isProviderEnabled: () => false,
        isModelEnabled: () => false,
      },
    });
    const session = await sessionManager.createSession({ title: 'C', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет', provider: 'p1', model: 'm1' }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe('PROVIDER_DISABLED');
  });

  it('нет записи в каталоге (undefined) → 202 и сообщение в очереди', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      llmAvailability: {
        isProviderEnabled: () => undefined,
        isModelEnabled: () => undefined,
      },
    });
    const session = await sessionManager.createSession({
      title: 'D',
      userId: 'local',
      settings: { provider: 'unknown-provider', model: 'unknown-model' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('body.provider/model перекрывают настройки сессии (включённые в сессии, отключённые в теле)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      llmAvailability: {
        isProviderEnabled: (name) => name !== 'off-provider',
        isModelEnabled: (provider, model) => !(provider === 'on-provider' && model === 'off-model'),
      },
    });
    const session = await sessionManager.createSession({
      title: 'E',
      userId: 'local',
      settings: { provider: 'on-provider', model: 'good-model' } as never,
    });

    const providerRes = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'раз', provider: 'off-provider' }),
    });
    expect(providerRes.status).toBe(400);
    expect(((await providerRes.json()) as ErrorBody).error.code).toBe('PROVIDER_DISABLED');

    const modelRes = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'два', model: 'off-model' }),
    });
    expect(modelRes.status).toBe(400);
    const body = (await modelRes.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_DISABLED');
    expect(body.error.details).toEqual({ provider: 'on-provider', model: 'off-model' });

    // Ни один из отклонённых запросов не попал в очередь.
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages).toHaveLength(0);
  });
});

describe('POST /api/v2/sessions/:id/prompt — пара эффективного агента', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-agent-pair-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Реестр агентов: у агента `pinned` своя (неполная или полная) пара. */
  function agentRegistryWith(agentProvider?: string, agentModel?: string) {
    return {
      get: (id: string) => (id === 'pinned'
        ? {
          id,
          provider: agentProvider,
          model: agentModel,
          agentMode: ['primary'],
          capabilities: [],
          enabled: true,
        }
        : undefined),
      list: () => [],
      getSubagents: () => [],
      getToolsForAgent: () => [],
    };
  }

  /** Резолв пары — настоящий шов движка (`resolveAgentModelPair`). */
  function resolvePair(pair: { provider?: string; model?: string }) {
    return resolveAgentModelPair(pair, {
      providerLoader: (name) => ({
        name, type: 'mock', baseUrl: 'http://localhost:1', apiKey: '', defaultModel: '',
      }) as never,
    });
  }

  it('модель агента отключена → 400 MODEL_DISABLED, хотя у сессии другая включённая пара', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: (provider, model) => !(provider === 'p-agent' && model === 'm-agent'),
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'A',
      userId: 'local',
      settings: { provider: 'p-ok', model: 'm-ok', agentRole: 'pinned' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    // Ход пойдёт моделью агента, а не парой сессии — отклоняем до очереди.
    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_DISABLED');
    expect(body.error.details).toEqual({ provider: 'p-agent', model: 'm-agent' });
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('провайдер агента отключён → 400 PROVIDER_DISABLED', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      llmAvailability: {
        isProviderEnabled: (name) => name !== 'p-agent',
        isModelEnabled: () => true,
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'B',
      userId: 'local',
      settings: { provider: 'p-ok', model: 'm-ok', agentRole: 'pinned' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('PROVIDER_DISABLED');
    expect(body.error.details).toEqual({ provider: 'p-agent' });
  });

  it('модель агента доступна → 202, даже если пара сессии указывает на другую (тоже доступную)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: () => true,
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'C',
      userId: 'local',
      settings: { provider: 'p-alt', model: 'm-alt', agentRole: 'pinned' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('пару агента нельзя разрешить → 400 MODEL_NOT_IN_CATALOG с деталями', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      // Только модель и без каталога: провайдер не угадывается.
      agentRegistry: agentRegistryWith(undefined, 'm-agent'),
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: () => true,
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'D',
      userId: 'local',
      settings: { provider: 'p-ok', model: 'm-ok', agentRole: 'pinned' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_NOT_IN_CATALOG');
    expect(body.error.details).toEqual({ agent: 'pinned', model: 'm-agent' });
    expect(body.error.message).toContain('pinned');
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('агент без пары: пред-проверка пары агента не включается (прежнее поведение)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith(),
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: (provider, model) => !(provider === 'p-agent' && model === 'm-agent'),
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'E',
      userId: 'local',
      settings: { provider: 'p-ok', model: 'm-ok', agentRole: 'pinned' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(202);
  });

  it('body.agent с фиксированной моделью: проверяется пара упомянутого агента, а не сессии', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      llmAvailability: {
        // Пара сессии отключена, пара упомянутого агента доступна.
        isProviderEnabled: (name) => name !== 'off-provider',
        isModelEnabled: (provider, model) => !(provider === 'off-provider' && model === 'off-model'),
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'F',
      userId: 'local',
      settings: { provider: 'off-provider', model: 'off-model', agentRole: 'plain' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет', agent: 'pinned' }),
    });

    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
    // Метаданные сообщения — пара упомянутого агента, а не сессии.
    expect(fresh.pendingMessages[0]!.provider).toBe('p-agent');
    expect(fresh.pendingMessages[0]!.model).toBe('m-agent');
    expect(fresh.pendingMessages[0]!.agentRole).toBe('pinned');
  });

  it('body.agent с фиксированной моделью: отключённая пара агента → 400 MODEL_DISABLED', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, {
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      llmAvailability: {
        isProviderEnabled: () => true,
        isModelEnabled: (provider, model) => !(provider === 'p-agent' && model === 'm-agent'),
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'G',
      userId: 'local',
      settings: { provider: 'p-ok', model: 'm-ok', agentRole: 'plain' } as never,
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет', agent: 'pinned' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_DISABLED');
    expect(body.error.details).toEqual({ provider: 'p-agent', model: 'm-agent' });
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });
});

describe('POST /api/v2/sessions/:id/prompt — гибрид (remote-сессия)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-availability-remote-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('4xx удалённой стороны пробрасывается как есть (статус + code + details), не 202', async () => {
    const remoteBody = {
      error: {
        code: 'MODEL_DISABLED',
        message: 'Модель p/m отключена — выберите другую модель',
        details: { provider: 'p', model: 'm' },
      },
    };
    const remoteClient = {
      promptSession: vi.fn(async () => new Response(JSON.stringify(remoteBody), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })),
    };
    const { app } = createTestApp(tmpDir, { remoteClient });

    const res = await app.request('/api/v2/sessions/remote:abc/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toEqual(remoteBody);
    expect(remoteClient.promptSession).toHaveBeenCalledWith(
      'abc',
      expect.objectContaining({ content: 'привет' }),
      expect.objectContaining({ allowHttpError: true }),
    );
  });

  it('старый сервер (не-202 не-4xx) — мягкая деградация 202', async () => {
    const remoteClient = {
      promptSession: vi.fn(async () => new Response('{}', { status: 200 })),
    };
    const { app } = createTestApp(tmpDir, { remoteClient });

    const res = await app.request('/api/v2/sessions/remote:abc/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { mode: string; position: number | null };
    expect(body.mode).toBe('queue');
    expect(body.position).toBeNull();
  });
});

/**
 * ACL модели (`ModelConfig.access`) на приёме промпта: `403 MODEL_FORBIDDEN`.
 *
 * Отличие от `*_DISABLED`: там модель **отключена администратором** (инстансная
 * настройка, видна всем одинаково), здесь — модель включена, но **не этому
 * пользователю**. Код отказа другой намеренно: клиенту нужно различать «позовите
 * администратора» и «выберите модель, которая вам доступна».
 *
 * При фиксированной паре агента проверяется **только** она: пара сессии/тела в
 * ходе не участвует (решение владельца). Без фиксированной пары — прежняя пара
 * сессии/тела.
 */
describe('POST /api/v2/sessions/:id/prompt — ACL модели (403 MODEL_FORBIDDEN)', () => {
  /** Владелец сессии = запросивший (managed-сценарий: ACL — про пользователей). */
  const OWNER = 'u1';
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-model-acl-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Шов ACL: `entries` — каталог «`provider/model` → ACL». Пары, которых в
   * каталоге нет, не блокируются (как `undefined` из резолвера каталога).
   */
  function catalogGate(entries: Record<string, ModelAccess>): ModelAccessGate {
    return {
      lookup: (provider, name) => {
        const key = `${provider}/${name}`;
        if (!(key in entries)) return undefined;
        return { access: entries[key] };
      },
      ownerRoles: () => ['USER'],
      isLocalOwner: () => false,
    };
  }

  function createAclApp(opts: {
    gate?: ModelAccessGate;
    roles?: readonly string[];
    agentRegistry?: unknown;
    availability?: Availability;
  }) {
    const app = new Hono();
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const projectStore = new ProjectStore({ dataDir: tmpDir });
    const eventBus = new EventBus();
    const queueManager = createMockQueueManager();
    const orchestrator = createMockOrchestrator(opts.agentRegistry);

    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        queueManager: queueManager as unknown as QueueProcessorManager,
        processMessage: orchestrator.createProcessMessage(),
        orchestrator: orchestrator as unknown as ChatOrchestrator,
        projectStore,
        ...(opts.gate ? { modelAccess: opts.gate } : {}),
        ...(opts.availability ? { llmAvailability: opts.availability } : {}),
      },
      {
        // Запросивший — владелец сессии; правило доступа к сессии (не ACL)
        // проверяет владельца, чтобы тест мерил именно ACL модели.
        resolveUserId: () => OWNER,
        resolveUserRoles: () => opts.roles ?? ['USER'],
        canAccess: (session, _c, userId) => (session.ownerId ?? session.userId) === userId,
      },
    );

    app.route('/api/v2/sessions', routes);
    return { app, sessionManager };
  }

  /** Реестр агентов: у агента `pinned` своя пара (`provider`/`model`). */
  function agentRegistryWith(provider: string, model: string) {
    return {
      get: (id: string) => (id === 'pinned'
        ? { id, provider, model, agentMode: ['primary'], capabilities: [], enabled: true }
        : undefined),
      list: () => [],
      getSubagents: () => [],
      getToolsForAgent: () => [],
    };
  }

  /** Резолв пары агента — настоящий шов движка (`resolveAgentModelPair`). */
  function resolvePair(pair: { provider?: string; model?: string }) {
    return resolveAgentModelPair(pair, {
      providerLoader: (name) => ({
        name, type: 'mock', baseUrl: 'http://localhost:1', apiKey: '', defaultModel: '',
      }) as never,
    });
  }

  async function prompt(app: Hono, sessionId: string): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'привет' }),
    });
  }

  it('пара агента запрещена при разрешённой паре сессии → 403 с details пары агента', async () => {
    const { app, sessionManager } = createAclApp({
      // Ход пойдёт парой агента (`p-agent/m-agent`) — она только для ADMIN.
      gate: catalogGate({ 'p-agent/m-agent': { allowRoles: ['ADMIN'] } }),
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      availability: {
        isProviderEnabled: () => true,
        isModelEnabled: () => true,
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'A',
      userId: OWNER,
      settings: { provider: 'p-open', model: 'm-open', agentRole: 'pinned' } as never,
    });

    const res = await prompt(app, session.id);

    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('MODEL_FORBIDDEN');
    expect(body.error.details).toEqual({ provider: 'p-agent', model: 'm-agent' });
    expect(body.error.message).toContain('p-agent/m-agent');

    // Сообщение не принято: ни очереди, ни истории.
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages).toHaveLength(0);
  });

  it('пара сессии запрещена при разрешённой паре агента → 202 (пара сессии в ходе не участвует)', async () => {
    const { app, sessionManager } = createAclApp({
      // Пара агента доступна (в каталоге её нет), пара сессии — отобрана у USER.
      gate: catalogGate({ 'p-locked/m-locked': { denyRoles: ['USER'] } }),
      agentRegistry: agentRegistryWith('p-agent', 'm-agent'),
      availability: {
        isProviderEnabled: () => true,
        isModelEnabled: () => true,
        resolvePair,
      },
    });
    const session = await sessionManager.createSession({
      title: 'B',
      userId: OWNER,
      settings: { provider: 'p-locked', model: 'm-locked', agentRole: 'pinned' } as never,
    });

    const res = await prompt(app, session.id);

    // Ход пойдёт парой агента — пара сессии не проверяется.
    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('ADMIN владельца — bypass: та же запрещённая пара проходит (202)', async () => {
    const { app, sessionManager } = createAclApp({
      gate: catalogGate({ 'p-locked/m-locked': { allowRoles: ['USER'] } }),
      roles: ['ADMIN'],
    });
    const session = await sessionManager.createSession({
      title: 'C',
      userId: OWNER,
      settings: { provider: 'p-locked', model: 'm-locked' } as never,
    });

    const res = await prompt(app, session.id);

    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('пары нет в каталоге → не блокируем (202): отсутствие записи не повод отказывать', async () => {
    const { app, sessionManager } = createAclApp({ gate: catalogGate({}) });
    const session = await sessionManager.createSession({
      title: 'D',
      userId: OWNER,
      settings: { provider: 'unknown-provider', model: 'unknown-model' } as never,
    });

    const res = await prompt(app, session.id);

    expect(res.status).toBe(202);
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('PATCH /:id: смена пары на запрещённую → 403, «эхо» текущей пары — 200', async () => {
    const { app, sessionManager } = createAclApp({
      gate: catalogGate({
        'p-locked/m-locked': { denyRoles: ['USER'] },
        'p-open/m-open': {},
      }),
    });
    const session = await sessionManager.createSession({
      title: 'E',
      userId: OWNER,
      settings: { provider: 'p-open', model: 'm-open' } as never,
    });

    const patch = (settings: Record<string, unknown>) => app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    });

    const denied = await patch({ provider: 'p-locked', model: 'm-locked' });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as ErrorBody).error.code).toBe('MODEL_FORBIDDEN');
    // Пара в настройках не сохранена: иначе ход упал бы уже в движке.
    expect((await sessionManager.getSession(session.id))!.settings.provider).toBe('p-open');

    // UI присылает `settings` снимком: неизменённая пара — не повод для 403.
    const echo = await patch({ provider: 'p-open', model: 'm-open' });
    expect(echo.status).toBe(200);
  });
});
