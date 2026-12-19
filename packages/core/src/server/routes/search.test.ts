/**
 * `GET /api/v2/search` — глобальный поиск (проекты, сессии, сообщения):
 * валидация параметров, видимость (свой/чужой/ADMIN), `scope=project`,
 * совпадения по названию/описанию проекта и заголовку сессии, `has_more`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSearchRoutes } from './search.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { ProjectStore } from '../../storage/project-store.js';
import { ProjectRole, MessageRole, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';

interface GlobalSearchResponse {
  projects: Array<{ id: string; name: string; description: string; match_count: number }>;
  sessions: Array<{ id: string; title: string; project_id?: string; updated_at: string; match_count: number }>;
  messages: Array<{
    session_id: string;
    session_title?: string;
    project_id?: string;
    message_id: string;
    seq: number;
    role: string;
    author?: string;
    created_at: string;
    snippet: string;
    match_count: number;
  }>;
  has_more: boolean;
}

function makeMessage(content: string, overrides: Partial<Message> = {}): Message {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  };
}

describe('GET /api/v2/search', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let projectStore: ProjectStore;
  let app: Hono;
  let aliceProjectId: string;
  let bobProjectId: string;
  let aliceSessionId: string;
  let bobSessionId: string;

  /** Пользователь запроса из заголовка (`Bearer alice` → `alice`). */
  const userOf = (c: Context): string => {
    const header = c.req.header('authorization') ?? '';
    return header.replace(/^Bearer\s+/i, '') || 'anonymous';
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-global-search-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    projectStore = new ProjectStore({ dataDir: tmpDir });

    // Проект alice (с описанием) и проект bob.
    const aliceProject = projectStore.create('Alpha Project', 'alice', {
      description: 'needle in description',
    });
    aliceProject.members['carol'] = ProjectRole.VIEWER;
    await projectStore.save(aliceProject);
    aliceProjectId = aliceProject.id;

    const bobProject = projectStore.create('Beta Project', 'bob', { description: 'other' });
    await projectStore.save(bobProject);
    bobProjectId = bobProject.id;

    // Сессия alice в её проекте + сессия bob в его проекте.
    const aliceSession = await sessionManager.createSession({
      title: 'Needle session alice',
      userId: 'alice',
      ownerId: 'alice',
      projectId: aliceProjectId,
    });
    aliceSessionId = aliceSession.id;
    await sessionManager.addMessage(aliceSessionId, makeMessage('needle human alice', { author: 'alice' }));
    await sessionManager.addMessage(aliceSessionId, makeMessage('needle assistant', { role: MessageRole.ASSISTANT }));

    const bobSession = await sessionManager.createSession({
      title: 'Needle session bob',
      userId: 'bob',
      ownerId: 'bob',
      projectId: bobProjectId,
    });
    bobSessionId = bobSession.id;
    await sessionManager.addMessage(bobSessionId, makeMessage('needle human bob', { author: 'bob' }));

    app = new Hono();
    app.route('/api/v2/search', createSearchRoutes({
      requireAuth: async (c: Context, next: Next) => {
        if (!c.req.header('authorization')) {
          return c.json({ error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }, 401);
        }
        await next();
      },
      scope: () => async (_c: Context, next: Next) => { await next(); },
      sessionManager,
      projectStore,
      resolveUserId: (c) => userOf(c),
      resolveElevated: (c) => userOf(c) === 'admin',
      resolveMemberProjectIds: async (c, userId) => {
        const projects = await projectStore.list({ userId });
        return projects.map((project) => project.id);
      },
    }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const get = (query: string, user: string): Promise<Response> =>
    Promise.resolve(app.request(`/api/v2/search?${query}`, {
      headers: { authorization: `Bearer ${user}` },
    }));

  it('400 VALIDATION_ERROR: короткий q, невалидный scope, scope=project без project_id, нечисловой limit', async () => {
    for (const query of [
      'q=ab',
      'q=',
      'q=needle&scope=weird',
      'q=needle&scope=project',
      'q=needle&limit=abc',
    ]) {
      const res = await get(query, 'alice');
      expect(res.status, query).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('401 без аутентификации', async () => {
    const res = await app.request('/api/v2/search?q=needle');
    expect(res.status).toBe(401);
  });

  it('видимость: alice видит свой проект/сессию/сообщения, но не bob', async () => {
    const res = await get('q=needle', 'alice');
    expect(res.status).toBe(200);
    const body = await res.json() as GlobalSearchResponse;

    expect(body.projects.map((p) => p.id)).toEqual([aliceProjectId]);
    expect(body.projects[0]!.match_count).toBe(1);
    expect(body.sessions.map((s) => s.id)).toEqual([aliceSessionId]);
    expect(body.sessions[0]!.project_id).toBe(aliceProjectId);
    expect(body.messages.map((m) => m.session_id)).toEqual([aliceSessionId, aliceSessionId]);
    expect(body.messages.map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(body.messages[1]!.session_title).toBe('Needle session alice');
    expect(body.messages[1]!.project_id).toBe(aliceProjectId);
    expect(body.messages[1]!.author).toBe('alice');
    expect(body.messages[1]!.snippet).toContain('needle human alice');
    expect(body.has_more).toBe(false);
  });

  it('видимость: чужой (bob) не видит проект/сессию/сообщения alice', async () => {
    const res = await get('q=needle', 'bob');
    const body = await res.json() as GlobalSearchResponse;
    // Проект bob не совпадает по имени/описанию — в выдаче его нет.
    expect(body.projects).toEqual([]);
    expect(body.sessions.map((s) => s.id)).toEqual([bobSessionId]);
    expect(body.messages.every((m) => m.session_id === bobSessionId)).toBe(true);
  });

  it('видимость: ADMIN (elevated) видит всё', async () => {
    const res = await get('q=needle', 'admin');
    const body = await res.json() as GlobalSearchResponse;
    // По запросу «needle» совпадает только проект alice (описание).
    expect(body.projects.map((p) => p.id)).toEqual([aliceProjectId]);
    expect(body.sessions.map((s) => s.id).sort()).toEqual([aliceSessionId, bobSessionId].sort());
    expect(new Set(body.messages.map((m) => m.session_id))).toEqual(
      new Set([aliceSessionId, bobSessionId]),
    );
  });

  it('scope=project: только сессии и сообщения указанного проекта', async () => {
    const res = await get(`q=needle&scope=project&project_id=${aliceProjectId}`, 'admin');
    expect(res.status).toBe(200);
    const body = await res.json() as GlobalSearchResponse;
    expect(body.projects.map((p) => p.id)).toEqual([aliceProjectId]);
    expect(body.sessions.map((s) => s.id)).toEqual([aliceSessionId]);
    expect(body.messages.every((m) => m.session_id === aliceSessionId)).toBe(true);
  });

  it('scope=project: чужой проект не виден (fail-closed — пустой результат)', async () => {
    const res = await get(`q=needle&scope=project&project_id=${aliceProjectId}`, 'bob');
    expect(res.status).toBe(200);
    const body = await res.json() as GlobalSearchResponse;
    expect(body.projects).toEqual([]);
    expect(body.sessions).toEqual([]);
    expect(body.messages).toEqual([]);
  });

  it('проекты ищутся по имени и описанию, сессии — по заголовку', async () => {
    const byDescription = await get('q=description', 'alice');
    const descBody = await byDescription.json() as GlobalSearchResponse;
    expect(descBody.projects.map((p) => p.id)).toEqual([aliceProjectId]);
    expect(descBody.sessions).toEqual([]);
    expect(descBody.messages).toEqual([]);

    const byTitle = await get('q=session', 'alice');
    const titleBody = await byTitle.json() as GlobalSearchResponse;
    expect(titleBody.sessions.map((s) => s.id)).toEqual([aliceSessionId]);
  });

  it('has_more: true, если категория обрезана лимитом', async () => {
    const res = await get('q=needle&limit=1', 'alice');
    const body = await res.json() as GlobalSearchResponse;
    expect(body.messages).toHaveLength(1);
    expect(body.has_more).toBe(true);
  });

  it('саб-агентские и архивные сессии в глобальный поиск не попадают', async () => {
    const subagent = await sessionManager.createSession({
      title: 'Needle subagent',
      userId: 'alice',
      ownerId: 'alice',
      projectId: aliceProjectId,
      sessionOrigin: 'subagent',
    });
    await sessionManager.addMessage(subagent.id, makeMessage('needle subagent text'));

    const archived = await sessionManager.createSession({
      title: 'Needle archived',
      userId: 'alice',
      ownerId: 'alice',
      projectId: aliceProjectId,
    });
    await sessionManager.addMessage(archived.id, makeMessage('needle archived text'));
    await sessionManager.mutateMeta(archived.id, (meta) => {
      meta.archivedAt = nowISO();
    });

    const res = await get('q=needle', 'alice');
    const body = await res.json() as GlobalSearchResponse;
    expect(body.sessions.map((s) => s.id)).toEqual([aliceSessionId]);
    expect(body.messages.every((m) => m.session_id === aliceSessionId)).toBe(true);
  });
});
