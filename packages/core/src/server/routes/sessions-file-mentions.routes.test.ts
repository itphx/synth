/**
 * ADR-126 §2: `@file` — упоминание файла внутри workspace сессии.
 *
 * Семантика (решение владельца): валидное упоминание заменяется относительным
 * путём (без `@`), содержимое файла в промпт не вклеивается; невалидное
 * упоминание не ломает приём промпта.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { AuthKit } from '../../auth/local.js';

function auth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

function queue() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(), createProcessor: vi.fn(), stopAll: vi.fn(),
    getRingBuffer: vi.fn(), setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

function orchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(), interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

describe('POST /prompt — @file (ADR-126 §2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    await mkdir(resolve(process.cwd(), 'tmp'), { recursive: true });
    tmpDir = await mkdtemp(join(resolve(process.cwd(), 'tmp'), 'file-mention-'));
  });
  afterEach(async () => { await rm(tmpDir, { recursive: true, force: true }); });

  async function setup(content: string) {
    const app = new Hono();
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();
    const orch = orchestrator();
    const routes = createSessionRoutes(auth(), {
      sessionManager,
      eventBus,
      queueManager: queue() as unknown as QueueProcessorManager,
      processMessage: orch.createProcessMessage(),
      orchestrator: orch as unknown as ChatOrchestrator,
    }, {
      resolveUserId: () => 'local',
      canAccess: (session: { ownerId?: string; userId?: string }, _c: Context, userId: string) =>
        (session.ownerId ?? session.userId) === userId,
    });
    app.route('/api/v2/sessions', routes);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local', ownerId: 'local' });
    session.worktree = { worktreeId: 'w1', projectId: 'p1', branch: 'main', directory: tmpDir };
    await sessionManager.saveSession(session);
    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    const fresh = (await sessionManager.getSession(session.id))!;
    return { res, fresh };
  }

  it('валидный @note.txt → путь без @, без <file> и без тела файла', async () => {
    await writeFile(join(tmpDir, 'note.txt'), 'ТЕЛО ФАЙЛА', 'utf-8');
    const { res, fresh } = await setup('посмотри @note.txt');
    expect(res.status).toBe(202);
    const saved = fresh.pendingMessages[0];
    expect(saved?.content).toContain('note.txt');
    expect(saved?.content).not.toContain('@note.txt');
    expect(saved?.content).not.toContain('<file');
    expect(saved?.content).not.toContain('ТЕЛО ФАЙЛА');
    expect(saved?.metadata?.fileMentions).toEqual(['note.txt']);
  });

  it('@missing.txt → 2xx, текст без изменений, metadata.fileMentions отсутствует', async () => {
    const { res, fresh } = await setup('посмотри @missing.txt');
    expect(res.status).toBe(202);
    const saved = fresh.pendingMessages[0];
    expect(saved?.content).toBe('посмотри @missing.txt');
    expect(saved?.metadata?.fileMentions).toBeUndefined();
  });

  it('выход за workspace (@../outside.txt) → 2xx, текст без изменений', async () => {
    const { res, fresh } = await setup('посмотри @../outside.txt');
    expect(res.status).toBe(202);
    const saved = fresh.pendingMessages[0];
    expect(saved?.content).toBe('посмотри @../outside.txt');
    expect(saved?.metadata?.fileMentions).toBeUndefined();
  });

  it('@Makefile (файл без расширения) → заменяется на Makefile', async () => {
    await writeFile(join(tmpDir, 'Makefile'), 'all:\n\techo ok\n', 'utf-8');
    const { res, fresh } = await setup('проверь @Makefile');
    expect(res.status).toBe(202);
    const saved = fresh.pendingMessages[0];
    expect(saved?.content).toBe('проверь Makefile');
    expect(saved?.metadata?.fileMentions).toEqual(['Makefile']);
  });

  it('@someagent (файла нет) → не трогается', async () => {
    const { res, fresh } = await setup('спроси @someagent');
    expect(res.status).toBe(202);
    const saved = fresh.pendingMessages[0];
    expect(saved?.content).toBe('спроси @someagent');
    expect(saved?.metadata?.fileMentions).toBeUndefined();
  });
});
