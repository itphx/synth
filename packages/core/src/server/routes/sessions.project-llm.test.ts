/**
 * п.13: проектные дефолты и allowlist LLM на HTTP-границе сессий.
 *
 * Что проверяется:
 *  - **приоритет дефолтов** при создании: явный запрос > дефолт проекта >
 *    дефолт инстанса (для агента и для пары `provider`/`model`);
 *  - сессия **без проекта** — прежнее поведение (дефолт инстанса);
 *  - allowlist проекта: `403 AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` на
 *    `POST /sessions` и `PATCH /sessions/:id`;
 *  - «эхо» неизменной пары/агента (UI присылает `settings` снимком) — **не**
 *    403: иначе сохранение любой правки настроек падало бы после сужения списка;
 *  - `PATCH` пару/агента из проекта **не** подставляет: только явная смена.
 *
 * Правило одно на оба хендлера (`ensureProjectLlmConstraints`, инвариант 16) и
 * совпадает с движком (`resolveProjectConstraints`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@itphx/synth-shared';
import { createSessionRoutes, type SessionRoutesDeps } from './sessions.js';
import { ProjectStore } from '../../storage/project-store.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import { RequestSessionService } from '../../engine/events/request-session.js';
import { EventRouter } from '../../engine/events/event-router.js';
import { EventJournalStore } from '../../storage/event-journal-store.js';
import { EventBindingStore } from '../../storage/event-binding-store.js';
import { HookBus } from '../../engine/hooks/hook-bus.js';
import type { AuthKit } from '../../auth/local.js';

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

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe('routes/sessions: проектные дефолты и allowlist LLM', () => {
  let tmpDir: string;
  let projectStore: ProjectStore;
  let sessionManager: SessionManager;
  let requestSessionService: RequestSessionService;
  /** Дефолты инстанса (низший приоритет). */
  const instanceDefaults = { provider: 'inst-p', model: 'inst-m' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-sessions-project-llm-'));
    projectStore = new ProjectStore({ dataDir: tmpDir });
    const fileStore = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(fileStore);
    const eventBus = new EventBus();
    requestSessionService = new RequestSessionService({
      sessionManager,
      eventRouter: new EventRouter({
        bindingStore: new EventBindingStore({ dataDir: tmpDir }),
        journal: new EventJournalStore({ dataDir: tmpDir }),
        hooks: new HookBus(),
        config: { defaultEphemeralTtl: '24h' },
      }),
      bindingStore: new EventBindingStore({ dataDir: tmpDir }),
      hooks: new HookBus(),
      config: { defaultEphemeralTtl: '24h' },
      deliver: async () => {},
      // п.13: дефолты проекта — из проектного стора (как в точке сборки).
      resolveProjectLlm: async (projectId: string) => (await projectStore.load(projectId))?.llm,
      resolveDefaultAgent: () => 'instance-default-agent',
      resolveLlmDefaults: () => instanceDefaults,
    });

    const orchestrator = createMockOrchestrator();
    const deps: SessionRoutesDeps = {
      sessionManager,
      eventBus,
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
      requestSessionService,
    };

    const app = new Hono();
    app.route('/api/v2/sessions', createSessionRoutes(createMockAuth(), deps, {
      // Прямой путь (без funnel) — прежнее поведение: агент инстанса.
      resolveDefaultAgent: () => 'instance-default-agent',
    }));
    testApp = app;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  let testApp: Hono;

  const json = { 'Content-Type': 'application/json' };

  async function makeProject(llm?: Record<string, unknown>): Promise<string> {
    // `create` — конструктор записи (не пишет): проект сохраняется явно, как в
    // роутах проекта.
    const project = projectStore.create('P', 'local', llm ? { llm: llm as never } : {});
    await projectStore.save(project);
    return project.id;
  }

  async function createSession(body: Record<string, unknown>): Promise<Response> {
    return testApp.request('/api/v2/sessions', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'S', ...body }),
    });
  }

  async function createSessionOk(body: Record<string, unknown>): Promise<Session> {
    const res = await createSession(body);
    expect(res.status).toBe(201);
    return (await res.json()) as Session;
  }

  async function patchSession(id: string, settings: Record<string, unknown>): Promise<Response> {
    return testApp.request(`/api/v2/sessions/${id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ settings }),
    });
  }

  describe('приоритет дефолтов', () => {
    it('явный агент/пара запроса перебивают дефолты проекта и инстанса', async () => {
      const projectId = await makeProject({
        defaultAgent: 'project-agent',
        defaultModel: { provider: 'proj-p', model: 'proj-m' },
      });

      const session = await createSessionOk({
        project_id: projectId,
        settings: { agentRole: 'explicit-agent', provider: 'explicit-p', model: 'explicit-m' },
      });

      expect(session.settings.agentRole).toBe('explicit-agent');
      expect(session.settings.provider).toBe('explicit-p');
      expect(session.settings.model).toBe('explicit-m');
    });

    it('дефолт проекта перебивает дефолт инстанса', async () => {
      const projectId = await makeProject({
        defaultAgent: 'project-agent',
        defaultModel: { provider: 'proj-p', model: 'proj-m' },
      });

      const session = await createSessionOk({ project_id: projectId });

      expect(session.settings.agentRole).toBe('project-agent');
      expect(session.settings.provider).toBe('proj-p');
      expect(session.settings.model).toBe('proj-m');
    });

    it('проект без секции llm → дефолт инстанса', async () => {
      const projectId = await makeProject();

      const session = await createSessionOk({ project_id: projectId });

      expect(session.settings.agentRole).toBe('instance-default-agent');
      expect(session.settings.provider).toBe(instanceDefaults.provider);
      expect(session.settings.model).toBe(instanceDefaults.model );
    });

    it('сессия без проекта — прежнее поведение (дефолт инстанса)', async () => {
      const session = await createSessionOk({});

      expect(session.projectId).toBeUndefined();
      expect(session.settings.agentRole).toBe('instance-default-agent');
      expect(session.settings.provider).toBe(instanceDefaults.provider);
      expect(session.settings.model).toBe(instanceDefaults.model);
    });

    it('дефолт проекта, выпавший из его allowlist, не применяется (дефолт инстанса)', async () => {
      // Такое состояние возможно только правкой файла руками: роут проекта
      // такую запись отклоняет (`400`). Резолвер обязан быть устойчивым.
      // Дефолт инстанса в allowlist входит — иначе создание сессии с ним
      // отклоняется границей (`403 AGENT_FORBIDDEN`).
      const projectId = await makeProject({
        defaultAgent: 'ghost-agent',
        allowedAgents: ['keeper', 'instance-default-agent'],
      });

      const session = await createSessionOk({ project_id: projectId });

      expect(session.settings.agentRole).toBe('instance-default-agent');
    });
  });

  describe('allowlist на POST /sessions', () => {
    it('агент вне allowlist → 403 AGENT_FORBIDDEN, сессия не создана', async () => {
      const projectId = await makeProject({ allowedAgents: ['keeper'] });
      const before = (await sessionManager.listSessions({}, { includeArchived: true })).length;

      const res = await createSession({
        project_id: projectId,
        settings: { agentRole: 'fixer' },
      });

      expect(res.status).toBe(403);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('AGENT_FORBIDDEN');
      expect(body.error.details).toEqual({ projectId, agent: 'fixer' });
      expect((await sessionManager.listSessions({}, { includeArchived: true })).length).toBe(before);
    });

    it('пара вне allowlist → 403 MODEL_FORBIDDEN, сессия не создана', async () => {
      const projectId = await makeProject({
        allowedModels: [{ provider: 'p1', model: 'allowed' }],
      });

      const res = await createSession({
        project_id: projectId,
        settings: { provider: 'p1', model: 'forbidden' },
      });

      expect(res.status).toBe(403);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('MODEL_FORBIDDEN');
      expect(body.error.details).toEqual({ projectId, provider: 'p1', model: 'forbidden' });
    });

    it('пара из allowlist проходит', async () => {
      const projectId = await makeProject({
        allowedModels: [{ provider: 'p1', model: 'allowed' }],
      });

      const session = await createSessionOk({
        project_id: projectId,
        settings: { provider: 'p1', model: 'allowed' },
      });

      expect(session.settings.provider).toBe('p1');
      expect(session.settings.model).toBe('allowed');
    });

    it('пустой allowlist = «ограничения нет»', async () => {
      const projectId = await makeProject({ allowedAgents: [], allowedModels: [] });

      const session = await createSessionOk({
        project_id: projectId,
        settings: { agentRole: 'fixer', provider: 'p1', model: 'anything' },
      });

      expect(session.settings.agentRole).toBe('fixer');
      expect(session.settings.model).toBe('anything');
    });

    it('сессия без проекта ограничениями проекта не ограничена', async () => {
      const session = await createSessionOk({
        settings: { agentRole: 'fixer', provider: 'p1', model: 'anything' },
      });
      expect(session.settings.agentRole).toBe('fixer');
    });
  });

  describe('allowlist на PATCH /sessions/:id', () => {
    it('смена агента вне allowlist → 403 AGENT_FORBIDDEN', async () => {
      const projectId = await makeProject({ allowedAgents: ['keeper'] });
      const session = await createSessionOk({ project_id: projectId, settings: { agentRole: 'keeper' } });

      const res = await patchSession(session.id, { agentRole: 'fixer' });

      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorBody).error.code).toBe('AGENT_FORBIDDEN');
      const fresh = (await sessionManager.getSession(session.id))!;
      expect(fresh.settings.agentRole).toBe('keeper');
    });

    it('смена пары вне allowlist → 403 MODEL_FORBIDDEN', async () => {
      const projectId = await makeProject({ allowedModels: [{ provider: 'p1', model: 'allowed' }] });
      const session = await createSessionOk({
        project_id: projectId,
        settings: { provider: 'p1', model: 'allowed' },
      });

      const res = await patchSession(session.id, { provider: 'p1', model: 'forbidden' });

      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorBody).error.code).toBe('MODEL_FORBIDDEN');
      const fresh = (await sessionManager.getSession(session.id))!;
      expect(fresh.settings.model).toBe('allowed');
    });

    it('«эхо» неизменной пары/агента не 403 (UI присылает снимок настроек)', async () => {
      const projectId = await makeProject({
        allowedAgents: ['keeper'],
        allowedModels: [{ provider: 'p1', model: 'allowed' }],
      });
      const session = await createSessionOk({
        project_id: projectId,
        settings: { agentRole: 'keeper', provider: 'p1', model: 'allowed' },
      });

      // Список сузили уже после создания сессии.
      const project = (await projectStore.load(projectId))!;
      project.llm = { allowedAgents: ['other'], allowedModels: [{ provider: 'p9', model: 'z' }] };
      await projectStore.save(project);

      const res = await patchSession(session.id, {
        agentRole: 'keeper',
        provider: 'p1',
        model: 'allowed',
        temperature: 0.3,
      });

      expect(res.status).toBe(200);
      const fresh = (await sessionManager.getSession(session.id))!;
      expect(fresh.settings.temperature).toBe(0.3);
    });

    it('PATCH не подставляет значения проекта (только явная смена)', async () => {
      const projectId = await makeProject({
        defaultAgent: 'project-agent',
        defaultModel: { provider: 'proj-p', model: 'proj-m' },
      });
      const session = await createSessionOk({
        project_id: projectId,
        settings: { agentRole: 'keeper', provider: 'p1', model: 'own' },
      });

      const res = await patchSession(session.id, { temperature: 0.7 });
      expect(res.status).toBe(200);
      const fresh = (await sessionManager.getSession(session.id))!;
      expect(fresh.settings.agentRole).toBe('keeper');
      expect(fresh.settings.provider).toBe('p1');
      expect(fresh.settings.model).toBe('own');
    });
  });

  describe('новые умолчания новых сессий (defaultReasoningLevel/defaultMode)', () => {
    it('POST /sessions (funnel) применяет проектные умолчания', async () => {
      const projectId = await makeProject({ defaultReasoningLevel: 'high', defaultMode: 'yolo' });
      const session = await createSessionOk({ project_id: projectId });
      expect(session.settings.reasoningLevel).toBe('high');
      expect(session.mode).toBe('yolo');
    });

    it('явный settings.reasoningLevel приоритетнее проектного', async () => {
      const projectId = await makeProject({ defaultReasoningLevel: 'high', defaultMode: 'plan' });
      const session = await createSessionOk({
        project_id: projectId,
        settings: { reasoningLevel: 'low' },
      });
      expect(session.settings.reasoningLevel).toBe('low');
      expect(session.mode).toBe('plan');
    });

    it('проект без новых полей — reasoningLevel нет, mode = дефолт act', async () => {
      const projectId = await makeProject({ defaultAgent: 'project-agent' });
      const session = await createSessionOk({ project_id: projectId });
      expect(session.settings.reasoningLevel).toBeUndefined();
      expect(session.mode).toBe('act');
    });

    it('дочерняя сессия (parent_id) не получает новые умолчания', async () => {
      const projectId = await makeProject({ defaultReasoningLevel: 'high', defaultMode: 'yolo' });
      const parent = await createSessionOk({ project_id: projectId });
      const child = await createSessionOk({ project_id: projectId, parent_id: parent.id });
      expect(child.settings.reasoningLevel).toBeUndefined();
      expect(child.mode).toBe('act');
    });
  });
});
