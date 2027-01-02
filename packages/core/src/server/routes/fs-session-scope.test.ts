/**
 * Session-scoped ФС-роуты (`/api/v2/fs/*` с параметром `session_id`, ADR-114).
 *
 * Проверяется единый резолвер базы (`fs-session-scope.ts`) в связке с
 * `createFsRoutes`/`createFsSearchRoutes`: база — рабочий каталог сессии
 * (`worktree.directory` → workspace проекта → fallback standalone), допуск
 * (read/write как у prefix-guard сессий, архивная сессия read-only, проекция
 * service-key, совпадение `project_id`), fail-closed отсутствия каталога
 * привязки и defense-in-depth (каталог worktree внутри `workspacesRoot`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { FsSearchResponse, FsStatResponse, Session } from '@itphx/synth-shared';
import { createFsRoutes } from './fs.js';
import type { FsChangedChange } from './fs.js';
import { createFsSearchRoutes } from './fs-search.js';
import { createSessionFsScope } from '../fs-session-scope.js';
import { createSessionAccessPredicate } from '../session-access-guard.js';
import { resolveProjectWorkspace } from '../fs-workspace.js';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => {
      await next();
    },
  } as unknown as AuthKit;
}

function makeSession(id: string, over: Record<string, unknown> = {}): Session {
  return {
    id,
    title: id,
    userId: 'u1',
    ownerId: 'u1',
    projectId: 'p1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    ...over,
  } as unknown as Session;
}

describe('FS session-scope (session_id → рабочий каталог сессии)', () => {
  let tmpDir: string;
  let workspacesRoot: string;
  let projectDir: string;
  let p2Dir: string;
  let worktreeDir: string;
  let defaultDir: string;
  let outsideDir: string;
  let sessions: Map<string, Session>;
  let projects: Record<string, { workspace?: string }>;

  async function makeFile(base: string, rel: string, content: string): Promise<void> {
    const full = join(base, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }

  function buildApp(extra: {
    onFsChanged?: (projectId: string | null, change: FsChangedChange) => void | Promise<void>;
    requireProjectId?: boolean;
  } = {}): Hono {
    const projectWorkspace = (projectId: string): Promise<string | null> =>
      resolveProjectWorkspace(projectId, {
        workspacesRoot,
        getProject: async (id) => projects[id] ?? null,
        outsideRootPolicy: () => 'deny',
        strict: true,
      });
    const scope = createSessionFsScope({
      getSessionMeta: async (id) => sessions.get(id) ?? null,
      resolveUserId: (c) => c.req.header('x-user') ?? 'u1',
      isAllowed: createSessionAccessPredicate({
        canAccess: (session, _c, userId) => (session.ownerId ?? session.userId) === userId,
        resolveCanAccessExtra: async (_session, _c, userId, access) =>
          userId === 'viewer' && access === 'read',
      }),
      authorizeProject: async (c, projectId) => {
        const u = c.req.header('x-user') ?? 'u1';
        if (u === 'u1') return projectId === 'p1';
        if (u === 'viewer') return projectId === 'p1' && c.req.method === 'GET';
        return false;
      },
      getProjectWorkspace: projectWorkspace,
      workspacesRoot,
      fallbackRoot: defaultDir,
      requireProjectId: extra.requireProjectId === true,
    });

    const app = new Hono();
    // ADR-052: ограниченный service-key по заголовку `x-svc`.
    app.use('*', async (c, next) => {
      if (c.req.header('x-svc') === 'restricted') {
        c.set('serviceKey' as never, {
          keyId: 'svk_1',
          label: 'svc',
          roles: ['ADMIN'],
          scopes: [],
          allowedProjects: ['p1'],
        } as never);
      }
      await next();
    });
    app.route(
      '/api/v2/fs',
      createFsRoutes(createMockAuth(), workspacesRoot, undefined, {
        getProjectWorkspace: projectWorkspace,
        sessionScope: scope,
        ...(extra.onFsChanged ? { onFsChanged: extra.onFsChanged } : {}),
      }),
    );
    app.route(
      '/api/v2/fs',
      createFsSearchRoutes(createMockAuth(), workspacesRoot, {
        getProjectWorkspace: projectWorkspace,
        sessionScope: scope,
        fsSearchCache: false,
      }),
    );
    return app;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-fs-session-scope-'));
    workspacesRoot = join(tmpDir, 'workspaces');
    projectDir = join(workspacesRoot, 'projects', 'p1');
    p2Dir = join(workspacesRoot, 'projects', 'p2');
    worktreeDir = join(workspacesRoot, '.worktrees', 'p1', 'wt-a');
    defaultDir = join(tmpDir, 'default');
    outsideDir = join(tmpDir, 'outside');
    await mkdir(projectDir, { recursive: true });
    await mkdir(p2Dir, { recursive: true });
    await mkdir(worktreeDir, { recursive: true });
    await mkdir(defaultDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await makeFile(projectDir, 'shared.txt', 'project-shared');
    await makeFile(projectDir, 'project-only.txt', 'project');
    await makeFile(worktreeDir, 'shared.txt', 'worktree-shared');
    await makeFile(worktreeDir, 'wt-only.txt', 'wt-only');
    await makeFile(defaultDir, 'default.txt', 'default-content');
    await makeFile(outsideDir, 'secret.txt', 'secret');

    projects = { p1: { workspace: 'projects/p1' }, p2: { workspace: 'projects/p2' } };
    sessions = new Map<string, Session>([
      [
        's-wt',
        makeSession('s-wt', {
          projectId: 'p1',
          worktree: { worktreeId: 'w1', projectId: 'p1', directory: worktreeDir, branch: 'feature/x' },
        }),
      ],
      [
        's-arch',
        makeSession('s-arch', {
          projectId: 'p1',
          archivedAt: '2026-01-02T00:00:00.000Z',
          worktree: { worktreeId: 'w1', projectId: 'p1', directory: worktreeDir, branch: 'feature/x' },
        }),
      ],
      ['s-nowt', makeSession('s-nowt', { projectId: 'p1' })],
      ['s-p2', makeSession('s-p2', { projectId: 'p2', worktree: { worktreeId: 'w9', projectId: 'p2', directory: worktreeDir, branch: 'f' } })],
      ['s-noproj', makeSession('s-noproj', { projectId: undefined })],
      [
        's-missing',
        makeSession('s-missing', {
          projectId: 'p1',
          worktree: {
            worktreeId: 'w2',
            projectId: 'p1',
            directory: join(workspacesRoot, '.worktrees', 'p1', 'gone'),
            branch: 'f',
          },
        }),
      ],
      [
        's-outside',
        makeSession('s-outside', {
          projectId: 'p1',
          worktree: { worktreeId: 'w3', projectId: 'p1', directory: outsideDir, branch: 'f' },
        }),
      ],
    ]);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  it('read: файл читается из worktree, а не из workspace проекта', async () => {
    const app = buildApp();
    const wt = await app.request('/api/v2/fs/read?project_id=p1&session_id=s-wt&path=shared.txt');
    expect(wt.status).toBe(200);
    expect(((await wt.json()) as { content: string }).content).toBe('worktree-shared');

    const proj = await app.request('/api/v2/fs/read?project_id=p1&path=shared.txt');
    expect(proj.status).toBe(200);
    expect(((await proj.json()) as { content: string }).content).toBe('project-shared');
  });

  it('stat и search по session_id видят файлы worktree, а не проекта', async () => {
    const app = buildApp();
    const statRes = await app.request(
      '/api/v2/fs/stat?project_id=p1&session_id=s-wt&path=wt-only.txt&path=project-only.txt',
    );
    expect(statRes.status).toBe(200);
    expect((await statRes.json()) as FsStatResponse).toEqual({
      entries: [
        { path: 'wt-only.txt', exists: true, isFile: true, kind: 'text' },
        { path: 'project-only.txt', exists: false, isFile: false, kind: null },
      ],
    });

    const wtSearch = await app.request('/api/v2/fs/search?project_id=p1&session_id=s-wt&q=');
    expect(wtSearch.status).toBe(200);
    expect(((await wtSearch.json()) as FsSearchResponse).entries.map((e) => e.path)).toEqual([
      'shared.txt',
      'wt-only.txt',
    ]);

    const projSearch = await app.request('/api/v2/fs/search?project_id=p1&q=');
    expect(((await projSearch.json()) as FsSearchResponse).entries.map((e) => e.path)).toEqual([
      'project-only.txt',
      'shared.txt',
    ]);
  });

  it('raw отдаёт файл worktree; write с session_id (query и тело) пишет в worktree', async () => {
    const app = buildApp();
    const raw = await app.request('/api/v2/fs/raw?project_id=p1&session_id=s-wt&path=shared.txt');
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe('worktree-shared');

    const w1 = await app.request(
      '/api/v2/fs/write?session_id=s-wt',
      postJson({ project_id: 'p1', path: 'new.txt', content: 'wt-new' }),
    );
    expect(w1.status).toBe(200);
    expect(await readFile(join(worktreeDir, 'new.txt'), 'utf-8')).toBe('wt-new');
    await expect(stat(join(projectDir, 'new.txt'))).rejects.toThrow();

    // session_id в теле POST (вместе с project_id в теле).
    const w2 = await app.request(
      '/api/v2/fs/write',
      postJson({
        project_id: 'p1',
        session_id: 's-wt',
        path: 'body.txt',
        content: 'body-write',
      }),
    );
    expect(w2.status).toBe(200);
    expect(await readFile(join(worktreeDir, 'body.txt'), 'utf-8')).toBe('body-write');
  });

  it('сессия без worktree → workspace проекта (как раньше)', async () => {
    const app = buildApp();
    const res = await app.request('/api/v2/fs/read?project_id=p1&session_id=s-nowt&path=shared.txt');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { content: string }).content).toBe('project-shared');
  });

  it('сессия без проекта (standalone) → fallback-каталог', async () => {
    const app = buildApp();
    const res = await app.request('/api/v2/fs/read?session_id=s-noproj&path=default.txt');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { content: string }).content).toBe('default-content');
  });

  it('доступ: чужой → 403, viewer читает но не пишет, нет сессии → 404, архивная read/write', async () => {
    const app = buildApp();

    const strangerRead = await app.request(
      '/api/v2/fs/read?project_id=p1&session_id=s-wt&path=shared.txt',
      { headers: { 'x-user': 'u2' } },
    );
    expect(strangerRead.status).toBe(403);
    expect(((await strangerRead.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const strangerWrite = await app.request(
      '/api/v2/fs/write?session_id=s-wt',
      postJson({ project_id: 'p1', path: 'x.txt', content: 'x' }, { 'x-user': 'u2' }),
    );
    expect(strangerWrite.status).toBe(403);

    const viewerRead = await app.request(
      '/api/v2/fs/read?project_id=p1&session_id=s-wt&path=shared.txt',
      { headers: { 'x-user': 'viewer' } },
    );
    expect(viewerRead.status).toBe(200);
    const viewerWrite = await app.request(
      '/api/v2/fs/write?session_id=s-wt',
      postJson({ project_id: 'p1', path: 'x.txt', content: 'x' }, { 'x-user': 'viewer' }),
    );
    expect(viewerWrite.status).toBe(403);

    const unknown = await app.request('/api/v2/fs/read?project_id=p1&session_id=nope&path=shared.txt');
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    const archivedRead = await app.request(
      '/api/v2/fs/read?project_id=p1&session_id=s-arch&path=shared.txt',
    );
    expect(archivedRead.status).toBe(200);
    const archivedWrite = await app.request(
      '/api/v2/fs/write?session_id=s-arch',
      postJson({ project_id: 'p1', path: 'x.txt', content: 'x' }),
    );
    expect(archivedWrite.status).toBe(409);
    expect(((await archivedWrite.json()) as { error: { code: string } }).error.code).toBe(
      'SESSION_ARCHIVED',
    );
  });

  it('project_id не совпадает с проектом сессии → 403 FORBIDDEN', async () => {
    const app = buildApp();
    const res = await app.request('/api/v2/fs/read?project_id=p2&session_id=s-wt&path=shared.txt');
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('ограниченный service-key: чужой проект сессии → 403 PROJECT_FORBIDDEN, свой → 200', async () => {
    const app = buildApp();
    const foreign = await app.request(
      '/api/v2/fs/read?session_id=s-p2&path=shared.txt',
      { headers: { 'x-svc': 'restricted' } },
    );
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe(
      'PROJECT_FORBIDDEN',
    );

    const allowed = await app.request(
      '/api/v2/fs/read?session_id=s-wt&project_id=p1&path=shared.txt',
      { headers: { 'x-svc': 'restricted' } },
    );
    expect(allowed.status).toBe(200);
  });

  it('отсутствующий каталог worktree → 409 WORKTREE_DIRECTORY_MISSING (fail-closed)', async () => {
    const app = buildApp();
    const res = await app.request('/api/v2/fs/read?project_id=p1&session_id=s-missing&path=a.txt');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'WORKTREE_DIRECTORY_MISSING',
    );
  });

  it('каталог worktree вне workspacesRoot → 403', async () => {
    const app = buildApp();
    for (const path of [
      '/api/v2/fs/read?project_id=p1&session_id=s-outside&path=secret.txt',
      '/api/v2/fs/search?project_id=p1&session_id=s-outside&q=',
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, path).toBe('FORBIDDEN');
    }
  });

  it('путь `../` наружу базового каталога → 403 PATH_TRAVERSAL', async () => {
    const app = buildApp();
    const res = await app.request(
      '/api/v2/fs/read?project_id=p1&session_id=s-wt&path=../outside/secret.txt',
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PATH_TRAVERSAL');
  });

  it('managed (requireProjectId): сессия без проекта → 400 PERMISSION_DENIED', async () => {
    const app = buildApp({ requireProjectId: true });
    const res = await app.request('/api/v2/fs/read?session_id=s-noproj&path=default.txt');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'PERMISSION_DENIED',
    );
  });

  it('fs.changed session-scoped мутации несёт sessionId (payload добавляет session_id)', async () => {
    const changes: Array<{ projectId: string | null; change: FsChangedChange }> = [];
    const app = buildApp({
      onFsChanged: (projectId, change) => {
        changes.push({ projectId, change });
      },
    });
    const res = await app.request(
      '/api/v2/fs/write?session_id=s-wt',
      postJson({ project_id: 'p1', path: 'evt.txt', content: 'e' }),
    );
    expect(res.status).toBe(200);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.projectId).toBe('p1');
    expect(changes[0]!.change).toEqual({
      scope: 'file',
      paths: ['evt.txt'],
      op: 'write',
      sessionId: 's-wt',
    });

    // Без session_id — payload прежний (поля sessionId нет).
    const plain = await app.request(
      '/api/v2/fs/write',
      postJson({ project_id: 'p1', path: 'plain.txt', content: 'p' }),
    );
    expect(plain.status).toBe(200);
    expect(changes).toHaveLength(2);
    expect('sessionId' in changes[1]!.change).toBe(false);
  });

  it('мутация в сессии без проекта: fs.changed с projectId=null и sessionId (канал сессии)', async () => {
    const changes: Array<{ projectId: string | null; change: FsChangedChange }> = [];
    const app = buildApp({
      onFsChanged: (projectId, change) => {
        changes.push({ projectId, change });
      },
    });
    const res = await app.request(
      '/api/v2/fs/write?session_id=s-noproj',
      postJson({ path: 'no-project.txt', content: 'np' }),
    );
    expect(res.status).toBe(200);
    expect(await readFile(join(defaultDir, 'no-project.txt'), 'utf-8')).toBe('np');
    expect(changes).toEqual([
      {
        projectId: null,
        change: {
          scope: 'file',
          paths: ['no-project.txt'],
          op: 'write',
          sessionId: 's-noproj',
        },
      },
    ]);

    // Без проекта и без сессии адресовать некому — событие не публикуется.
    const rootWrite = await app.request(
      '/api/v2/fs/write',
      postJson({ path: 'root-only.txt', content: 'r' }),
    );
    expect(rootWrite.status).toBe(200);
    expect(changes).toHaveLength(1);
  });

  it('фабрика без sessionScope: session_id не открывает проекцию service-key (fail-closed 403)', async () => {
    const projectWorkspace = (projectId: string): Promise<string | null> =>
      resolveProjectWorkspace(projectId, {
        workspacesRoot,
        getProject: async (id) => projects[id] ?? null,
        outsideRootPolicy: () => 'deny',
        strict: true,
      });
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (c.req.header('x-svc') === 'restricted') {
        c.set('serviceKey' as never, {
          keyId: 'svk_1',
          label: 'svc',
          roles: ['ADMIN'],
          scopes: [],
          allowedProjects: ['p1'],
        } as never);
      }
      await next();
    });
    app.route(
      '/api/v2/fs',
      createFsRoutes(createMockAuth(), workspacesRoot, undefined, {
        getProjectWorkspace: projectWorkspace,
      }),
    );
    app.route(
      '/api/v2/fs',
      createFsSearchRoutes(createMockAuth(), workspacesRoot, {
        getProjectWorkspace: projectWorkspace,
        fsSearchCache: false,
      }),
    );
    for (const path of [
      '/api/v2/fs/read?session_id=s-wt&path=shared.txt',
      '/api/v2/fs/search?session_id=s-wt&q=',
      '/api/v2/fs/stat?session_id=s-wt&path=shared.txt',
    ]) {
      const res = await app.request(path, { headers: { 'x-svc': 'restricted' } });
      expect(res.status, path).toBe(403);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
        path,
      ).toBe('PROJECT_FORBIDDEN');
    }
  });

  it('session_id только в теле POST: проекция проверяется по проекту сессии', async () => {
    const app = buildApp();
    const ok = await app.request(
      '/api/v2/fs/write',
      postJson(
        { session_id: 's-wt', path: 'body-only.txt', content: 'b' },
        { 'x-svc': 'restricted' },
      ),
    );
    expect(ok.status).toBe(200);
    expect(await readFile(join(worktreeDir, 'body-only.txt'), 'utf-8')).toBe('b');

    const foreign = await app.request(
      '/api/v2/fs/write',
      postJson(
        { session_id: 's-p2', path: 'body-only.txt', content: 'b' },
        { 'x-svc': 'restricted' },
      ),
    );
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe(
      'PROJECT_FORBIDDEN',
    );
  });

  it('относительный worktree.directory резолвится перед проверкой вложенности', async () => {
    const relativeSessions = new Map<string, Session>([
      [
        's-relwt',
        makeSession('s-relwt', {
          projectId: 'p1',
          worktree: {
            worktreeId: 'w1',
            projectId: 'p1',
            directory: join('workspaces', '.worktrees', 'p1', 'wt-a'),
            branch: 'feature/x',
          },
        }),
      ],
    ]);
    const prevCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      const scope = createSessionFsScope({
        getSessionMeta: async (id) => relativeSessions.get(id) ?? null,
        resolveUserId: () => 'u1',
        isAllowed: createSessionAccessPredicate({
          canAccess: (session, _c, userId) => (session.ownerId ?? session.userId) === userId,
        }),
        authorizeProject: async () => true,
        getProjectWorkspace: async () => null,
        workspacesRoot: join('workspaces'),
        fallbackRoot: join('default'),
      });
      const relApp = new Hono();
      relApp.route(
        '/api/v2/fs',
        createFsRoutes(createMockAuth(), join('workspaces'), undefined, { sessionScope: scope }),
      );
      const res = await relApp.request('/api/v2/fs/read?session_id=s-relwt&path=shared.txt');
      expect(res.status).toBe(200);
      expect(((await res.json()) as { content: string }).content).toBe('worktree-shared');
    } finally {
      process.chdir(prevCwd);
    }
  });
});
