/**
 * ADR-157 §3: приём сообщения при исчерпанном **hard**-бюджете.
 *
 * `POST /api/v2/sessions/:id/prompt` спрашивает шов бюджета **до** постановки в
 * очередь (общий шов доставки). Проверяется контракт отказа:
 *   • `429 BUDGET_EXHAUSTED`, `details{scope, period, limit, used, currency?}` —
 *     плоские (текст собирает клиент), без вложенных объектов;
 *   • в очередь не попадает **ничего** (`pendingMessages` пуст, ход не начат);
 *   • в шину не уходит ни одного события приёма (`message.accepted`,
 *     `queue.state`) — иначе UI нарисовал бы реплику, которой нет;
 *   • soft-превышение приём не блокирует (ход доигрывается движком, `admit`
 *     возвращает `null`);
 *   • bypass (`metadata.resumed` — восстановление/ретрай) проходит при
 *     исчерпанном бюджете: это не новый запрос человека (ADR-155);
 *   • ошибка самого шва (а не отказ) не запрещает ввод.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BudgetsConfig, BusEvent, Message } from '@itphx/synth-shared';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
import { createMemoryStorage } from '../../storage/storage-context.js';
import type { AuthKit } from '../../auth/local.js';
import { BudgetEvaluator } from '../../budgets/evaluator.js';
import { BudgetService } from '../../budgets/service.js';
import { BudgetExhaustedError } from '../../budgets/types.js';

const TODAY = new Date().toISOString().slice(0, 10);

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => ({ id: 'u1' }),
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
    setAdmission: vi.fn(),
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getPromptInfo: vi.fn().mockResolvedValue({
      manifest: { totalChars: 0, estTokens: 0, stablePrefixChars: 0, entries: [] },
      history: {
        messages: { count: 0, chars: 0, estTokens: 0 },
        stateMessages: [],
        excluded: { disabled: 0, hidden: 0, info: 0 },
        attachments: { count: 0, chars: 0 },
        secretPlaceholders: 0,
      },
      promptState: null,
      lastPromptMeta: null,
    }),
    getModelPricing: vi.fn().mockReturnValue(null),
    processMessage,
  };
}

/** Приложение приёма: реальный шов бюджета над in-memory роллапами. */
async function createApp(options: {
  config: BudgetsConfig;
  usage: { tokens?: number; costByCurrency?: Record<string, number> };
  /** Роли владельца сессии (bypass-роли правила). */
  roles?: readonly string[];
}) {
  const { settings, analyticsRollups } = createMemoryStorage();
  await settings.setBudgets(options.config);
  await analyticsRollups.set({
    family: 'usage',
    day: TODAY,
    dimensions: { user: 'u1' },
    measures: options.usage.tokens === undefined ? {} : { input_tokens: options.usage.tokens },
    ...(options.usage.costByCurrency ? { costByCurrency: options.usage.costByCurrency } : {}),
  });

  const service = new BudgetService({
    evaluator: new BudgetEvaluator({ repo: analyticsRollups }),
    settings,
    sessionMeta: async (sessionId) => {
      const meta = await sessionManager.getSessionMeta(sessionId);
      return meta
        ? {
          ...(meta.ownerId ? { ownerId: meta.ownerId } : {}),
          ...(meta.userId ? { userId: meta.userId } : {}),
          ...(meta.projectId ? { projectId: meta.projectId } : {}),
        }
        : null;
    },
    ownerRoles: async () => options.roles ?? ['USER'],
  });

  const tmpDir = await mkdtemp(join(tmpdir(), 'synth-budget-prompt-'));
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const eventBus = new EventBus();
  const orchestrator = createMockOrchestrator();
  const app = new Hono();

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore: new ProjectStore({ dataDir: tmpDir }),
      // Тот же шов, что в deps: bypass восстановления/ретрая — мимо лимита.
      budgetAdmission: async (sessionId: string, message?: Message) => {
        if (message?.metadata?.resumed === true) return null;
        return service.admit({ sessionId });
      },
    },
    { resolveUserId: () => 'u1', canAccess: () => true },
  ));

  return { app, sessionManager, eventBus, service, tmpDir, orchestrator };
}

async function prompt(
  app: Hono,
  sessionId: string,
  body: Record<string, unknown> = { content: 'привет' },
): Promise<Response> {
  return app.request(`/api/v2/sessions/${sessionId}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('ADR-157: приём промпта при исчерпанном hard-бюджете', () => {
  let tmpDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  beforeEach(() => {
    tmpDirs = [];
  });

  async function app(options: Parameters<typeof createApp>[0]) {
    const created = await createApp(options);
    tmpDirs.push(created.tmpDir);
    return created;
  }

  it('hard по стоимости → 429 с плоскими details; очередь и шина пусты', async () => {
    const created = await app({
      config: { users: { u1: { period: 'day', cost: { amount: 10, currency: 'USD' }, mode: 'hard' } } },
      usage: { costByCurrency: { USD: 12.5 } },
    });
    const session = await created.sessionManager.createSession({ title: 'B', userId: 'u1' });
    const events: BusEvent[] = [];
    created.eventBus.subscribe(session.id, (event) => events.push(event));

    const res = await prompt(created.app, session.id);
    expect(res.status).toBe(429);

    const body = await res.json() as { error: { code: string; message: string; details: unknown } };
    expect(body.error.code).toBe('BUDGET_EXHAUSTED');
    expect(body.error.details).toEqual({
      scope: 'user',
      period: 'day',
      limit: 10,
      used: 12.5,
      currency: 'USD',
    });
    // Текст — серверный, но источник истины для клиента — `details`.
    expect(body.error.message).toContain('12.5');

    // Ничего не поставлено в очередь и ход не начат.
    const fresh = (await created.sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toEqual([]);
    expect(fresh.status.blocked).toBeUndefined();
    expect(fresh.currentStream).toBeUndefined();
    expect(created.orchestrator.processMessage).not.toHaveBeenCalled();

    // Событий приёма нет: клиент не увидит реплику, которой не существует.
    expect(events).toEqual([]);
  });

  it('hard по токенам → 429 без `currency` в details', async () => {
    const created = await app({
      config: { users: { u1: { tokens: 1000, mode: 'hard' } } },
      usage: { tokens: 1500 },
    });
    const session = await created.sessionManager.createSession({ title: 'B', userId: 'u1' });

    const res = await prompt(created.app, session.id);
    expect(res.status).toBe(429);
    const body = await res.json() as { error: { details: Record<string, unknown> } };
    expect(body.error.details).toEqual({ scope: 'user', period: 'day', limit: 1000, used: 1500 });
    expect(body.error.details.currency).toBeUndefined();
  });

  it('hard по проекту → details.scope = project', async () => {
    const created = await app({
      config: { projects: { p1: { cost: { amount: 1, currency: 'RUB' }, mode: 'hard' } } },
      usage: {},
    });
    // Расход записываем по оси проекта.
    await created.service.evaluator.recordUsage({ projectId: 'p1', costByCurrency: { RUB: 5 } });
    const session = await created.sessionManager.createSession({
      title: 'B',
      userId: 'u1',
      projectId: 'p1',
    });

    const res = await prompt(created.app, session.id);
    expect(res.status).toBe(429);
    const body = await res.json() as { error: { details: Record<string, unknown> } };
    expect(body.error.details).toMatchObject({ scope: 'project', period: 'day', limit: 1, used: 5, currency: 'RUB' });
  });

  it('soft-превышение приём не блокирует: 202 и сообщение в очереди', async () => {
    const created = await app({
      config: { users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'soft' } } },
      usage: { costByCurrency: { USD: 100 } },
    });
    const session = await created.sessionManager.createSession({ title: 'B', userId: 'u1' });

    const res = await prompt(created.app, session.id);
    expect(res.status).toBe(202);
    const fresh = (await created.sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('bypass: роль владельца из bypassRoles проходит при исчерпанном бюджете', async () => {
    const created = await app({
      config: { users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'hard' } } },
      usage: { costByCurrency: { USD: 100 } },
      roles: ['LEAD'],
    });
    const session = await created.sessionManager.createSession({ title: 'B', userId: 'u1' });

    const res = await prompt(created.app, session.id);
    expect(res.status).toBe(202);
  });

  it('bypass: `metadata.resumed` (восстановление/ретрай) проходит при исчерпанном бюджете', async () => {
    const created = await app({
      config: { users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'hard' } } },
      usage: { costByCurrency: { USD: 100 } },
    });
    const session = await created.sessionManager.createSession({ title: 'B', userId: 'u1' });

    // Новый ввод человека — отказ.
    expect((await prompt(created.app, session.id)).status).toBe(429);

    // Восстановление принятого хода (`resumed`) — не новый запрос: проходит.
    const resumed = await prompt(created.app, session.id, {
      content: 'продолжай',
      metadata: { resumed: true },
    });
    expect(resumed.status).toBe(202);
  });

  it('ошибка самого шва бюджета не запрещает ввод (лимит — ограничитель, не точка отказа)', async () => {
    const created = await app({
      config: { users: { u1: { tokens: 1, mode: 'hard' } } },
      usage: { tokens: 100 },
    });
    // Портим проверку: субъект недоступен → решение «лимитов не знаем».
    const broken = new BudgetService({
      evaluator: created.service.evaluator,
      settings: { getBudgets: async () => { throw new Error('settings down'); } },
      sessionMeta: async () => null,
    });
    expect(await broken.admit({ sessionId: 'any' })).toBeNull();
  });

  it('BudgetExhaustedError несёт код и details (контракт класса)', () => {
    const error = new BudgetExhaustedError({
      scope: 'project',
      period: 'month',
      limit: 100,
      used: 250,
      currency: 'RUB',
    });
    expect(error.code).toBe('BUDGET_EXHAUSTED');
    expect(error.name).toBe('BudgetExhaustedError');
    expect(error.details).toEqual({ scope: 'project', period: 'month', limit: 100, used: 250, currency: 'RUB' });
  });
});
