/**
 * `POST /api/v2/queue/:sessionId/resume` — «Продолжить» для **дочерней** сессии.
 *
 * Вход один на все кнопки (`sessions/continue-work.ts`, решение владельца
 * 2026-12-05): «Продолжить» основной сессии и «Продолжить» дочерней идут одним
 * швом, разница — ветка по `parentId`. Здесь проверяется вторая ветка, которой
 * раньше у этого роута не было:
 *
 * 1. ребёнок, последний ход упал → `202 {status:'child_started'}`, прогон
 *    возобновляет `startSubagentResume` (не очередь основной сессии);
 * 2. ребёнок, последний ход успешен → `200 {status:'nothing_to_resume'}`,
 *    прогон не запускается (токены без эффекта для человека);
 * 3. лок ребёнка **не** снимается этим роутом: иначе второе нажатие обошло бы
 *    `409 LOCKED` внутри `startSubagentResume` и запустило параллельный прогон;
 * 4. стенд без оркестратора (`workResume` не задан) → fail-closed
 *    `nothing_to_resume`, а не «молча ничего».
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueueRoutes } from './queue.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { AuthKit } from '../../auth/local.js';
import { nowISO } from '@itphx/synth-shared';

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

function createMockWorkResume() {
  return {
    startSubagentResume: vi.fn().mockResolvedValue({
      status: 'started',
      child_session_id: 'child-1',
      parent_session_id: 'parent-1',
      stream_id: 'stream-1',
    }),
    replayOpenTaskCalls: vi.fn().mockResolvedValue({ resumed: 0, failed: 0, tombstoned: 0 }),
  };
}

describe('POST /api/v2/queue/:sessionId/resume — дочерняя сессия', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let queueManager: ReturnType<typeof createMockQueueManager>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-resume-child-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    queueManager = createMockQueueManager();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function buildApp(workResume?: ReturnType<typeof createMockWorkResume>): Hono {
    const app = new Hono();
    app.route('/api/v2/queue', createQueueRoutes(
      createMockAuth(),
      sessionManager,
      queueManager as unknown as QueueProcessorManager,
      eventBus,
      (async () => ({})) as unknown as ReturnType<ChatOrchestrator['createProcessMessage']>,
      undefined,
      workResume ? { workResume } : {},
    ));
    return app;
  }

  /** Родитель + дочерняя сессия саб-агента (`sessionOrigin: 'subagent'`). */
  async function createChild(): Promise<{ parent: string; child: string }> {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    const child = await sessionManager.createSession({
      title: 'Subtask',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { provider: 'mockres', model: 'm', agentRole: 'explore' },
    });
    return { parent: parent.id, child: child.id };
  }

  it('упавший последний ход → child_started, прогон ведёт startSubagentResume', async () => {
    const workResume = createMockWorkResume();
    const app = buildApp(workResume);
    const releaseLock = vi.spyOn(sessionManager, 'forceReleaseLock');
    const { child } = await createChild();
    await sessionManager.mutateMeta(child, (meta) => {
      meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: nowISO() };
    });

    const res = await app.request(`/api/v2/queue/${child}/resume`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resumed: boolean;
      status: string;
      child_session_id?: string;
      stream_id?: string;
    };
    expect(body.resumed).toBe(true);
    expect(body.status).toBe('child_started');
    expect(body.child_session_id).toBe('child-1');
    expect(body.stream_id).toBe('stream-1');
    expect(workResume.startSubagentResume).toHaveBeenCalledWith(child);
    // Очередь основной сессии не поднимается: у ребёнка её нет.
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
    // Лок ребёнка не снят: иначе второе нажатие обошло бы 409 LOCKED.
    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('успешный последний ход → nothing_to_resume, прогон не запускается', async () => {
    const workResume = createMockWorkResume();
    const app = buildApp(workResume);
    const { child } = await createChild();
    await sessionManager.mutateMeta(child, (meta) => {
      meta.status.lastTurn = { outcome: 'completed', at: nowISO() };
    });

    const res = await app.request(`/api/v2/queue/${child}/resume`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { resumed: boolean; status: string };
    expect(body.status).toBe('nothing_to_resume');
    expect(body.resumed).toBe(false);
    expect(workResume.startSubagentResume).not.toHaveBeenCalled();
  });

  it('стенд без оркестратора: ребёнок → nothing_to_resume (fail-closed)', async () => {
    const app = buildApp();
    const { child } = await createChild();
    await sessionManager.mutateMeta(child, (meta) => {
      meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: nowISO() };
    });

    const res = await app.request(`/api/v2/queue/${child}/resume`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('nothing_to_resume');
  });
});
