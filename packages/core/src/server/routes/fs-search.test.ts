// ФС-поиск и пакетная проверка путей (`GET /api/v2/fs/search`, `GET /api/v2/fs/stat`):
// обход workspace (скрытые/node_modules/симлинки), ранжирование, лимит и truncated,
// stat (файл/каталог/нет/вне workspace), границы проекта и проекция service-key.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { FsSearchResponse, FsStatResponse } from '@itphx/synth-shared';
import { createFsSearchRoutes } from './fs-search.js';
import type { FsSearchRoutesOptions } from './fs-search.js';
import { resolveProjectWorkspace } from '../fs-workspace.js';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** Видимые поиску файлы фикстуры (без скрытых, node_modules и .worktrees). */
const VISIBLE = [
  'a/index.ts',
  'docs/guide.md',
  'index.md',
  'my-index.ts',
  'src/indexing/deep.txt',
];

/** Все файлы фикстуры, включая игнорируемые обходом. */
const ALL_FILES = [
  ...VISIBLE,
  'node_modules/pkg/index.ts',
  '.git/config',
  '.worktrees/copy/index.ts',
  '.hidden.ts',
];

describe('FS: поиск файлов и stat (fs-search)', () => {
  let tmpDir: string;
  let workspacesRoot: string;
  let ws: string;
  let outsideDir: string;

  async function makeFile(base: string, rel: string): Promise<void> {
    const full = join(base, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, 'x');
  }

  function makeApp(opts: FsSearchRoutesOptions = {}, root: string = workspacesRoot): Hono {
    const app = new Hono();
    app.route('/api/v2/fs', createFsSearchRoutes(createMockAuth(), root, opts));
    return app;
  }

  function makeProjectApp(
    projects: Record<string, { workspace?: string }>,
    opts: { requireProjectId?: boolean; allow?: boolean; maxScanFiles?: number } = {},
  ): Hono {
    return makeApp({
      requireProjectId: opts.requireProjectId ?? true,
      authorizeProject: async () => opts.allow ?? true,
      maxScanFiles: opts.maxScanFiles,
      getProjectWorkspace: (projectId) => resolveProjectWorkspace(projectId, {
        workspacesRoot,
        getProject: async (id) => projects[id] ?? null,
        outsideRootPolicy: () => 'deny',
        strict: true,
      }),
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-fs-search-'));
    workspacesRoot = join(tmpDir, 'workspaces');
    ws = join(workspacesRoot, 'ws');
    outsideDir = join(tmpDir, 'outside');
    await mkdir(ws, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    for (const rel of ALL_FILES) await makeFile(ws, rel);
    await writeFile(join(outsideDir, 'secret.txt'), 'secret');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const search = async (app: Hono, query: string): Promise<FsSearchResponse> => {
    const res = await app.request(`/api/v2/fs/search?project_id=p1&${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as FsSearchResponse;
  };

  const statPaths = (paths: readonly string[]): string =>
    paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');

  // -------------------------------------------------------------------------
  // 1. Поиск: обход, фильтр, ранжирование, лимит
  // -------------------------------------------------------------------------

  it('q пустой → все файлы (пути asc), kind по расширению; скрытые/node_modules/.worktrees отброшены', async () => {
    const body = await search(makeProjectApp({ p1: { workspace: 'ws' } }), 'q=');
    expect(body.entries.map((e) => e.path)).toEqual(VISIBLE);
    expect(body.truncated).toBe(false);
    expect(body.entries.find((e) => e.path === 'a/index.ts')?.kind).toBe('code');
    expect(body.entries.find((e) => e.path === 'docs/guide.md')?.kind).toBe('markdown');
    expect(body.entries.find((e) => e.path === 'src/indexing/deep.txt')?.kind).toBe('text');
  });

  it('без q (по умолчанию пусто) — тот же полный список', async () => {
    const body = await search(makeProjectApp({ p1: { workspace: 'ws' } }), '');
    expect(body.entries.map((e) => e.path)).toEqual(VISIBLE);
  });

  it('q — регистронезависимая подстрока пути (совпадение по каталогу)', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    expect((await search(app, 'q=GUIDE')).entries.map((e) => e.path)).toEqual(['docs/guide.md']);
    expect((await search(app, 'q=docs')).entries.map((e) => e.path)).toEqual(['docs/guide.md']);
    expect((await search(app, 'q=deep')).entries.map((e) => e.path)).toEqual(['src/indexing/deep.txt']);
  });

  it('ранжирование: префикс basename → basename содержит → путь содержит', async () => {
    const body = await search(makeProjectApp({ p1: { workspace: 'ws' } }), 'q=INDEX');
    // 0: `a/index.ts`, `index.md` (basename с префикса `index`)
    // 1: `my-index.ts` (basename содержит), 2: `src/indexing/deep.txt` (только путь).
    expect(body.entries.map((e) => e.path)).toEqual([
      'a/index.ts',
      'index.md',
      'my-index.ts',
      'src/indexing/deep.txt',
    ]);
  });

  it('скрытые файлы, .git/.worktrees и node_modules в выдачу не попадают', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    for (const q of ['q=config', 'q=pkg', 'q=hidden', 'q=copy', 'q=node_modules']) {
      expect((await search(app, q)).entries, q).toEqual([]);
    }
  });

  it('limit обрезает выдачу и выставляет truncated', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const body = await search(app, 'limit=2');
    expect(body.entries.map((e) => e.path)).toEqual(['a/index.ts', 'docs/guide.md']);
    expect(body.truncated).toBe(true);
  });

  it('limit клэмпится: 0 → 1, мусор → дефолт 50', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const one = await search(app, 'limit=0');
    expect(one.entries.map((e) => e.path)).toEqual(['a/index.ts']);
    expect(one.truncated).toBe(true);

    const junk = await search(app, 'limit=abc');
    expect(junk.entries.map((e) => e.path)).toEqual(VISIBLE);
    expect(junk.truncated).toBe(false);
  });

  it('кап сканирования достигнут → truncated true', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } }, { maxScanFiles: 2 });
    const body = await search(app, 'q=');
    expect(body.entries.length).toBe(2);
    expect(body.truncated).toBe(true);
  });

  it('симлинки не обходятся (ни файл, ни каталог)', async () => {
    await symlink(join(outsideDir, 'secret.txt'), join(ws, 'link.txt'));
    await symlink(outsideDir, join(ws, 'linkdir'));
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    expect((await search(app, 'q=link')).entries).toEqual([]);
    expect((await search(app, 'q=secret')).entries).toEqual([]);
    expect((await search(app, 'q=')).entries.map((e) => e.path)).toEqual(VISIBLE);
  });

  it('standalone без проекта: база — плоский root', async () => {
    const app = makeApp({});
    const res = await app.request('/api/v2/fs/search?q=guide');
    expect(res.status).toBe(200);
    const body = (await res.json()) as FsSearchResponse;
    expect(body.entries.map((e) => e.path)).toEqual(['ws/docs/guide.md']);
  });

  // -------------------------------------------------------------------------
  // 2. stat: существование, тип, контейнмент
  // -------------------------------------------------------------------------

  it('stat: файл/каталог/отсутствие/вне workspace — в порядке запроса', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const paths = [
      'a/index.ts',
      'docs',
      'missing.txt',
      '../outside/secret.txt',
      join(outsideDir, 'secret.txt'),
      '',
      // `..` внутри workspace нормализуется и остаётся внутри → exists; абсолютный путь внутри → exists.
      'docs/../index.md',
      join(ws, 'index.md'),
    ];
    const res = await app.request(`/api/v2/fs/stat?project_id=p1&${statPaths(paths)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as FsStatResponse;
    expect(body.entries).toEqual([
      { path: 'a/index.ts', exists: true, isFile: true, kind: 'code' },
      { path: 'docs', exists: true, isFile: false, kind: null },
      { path: 'missing.txt', exists: false, isFile: false, kind: null },
      { path: '../outside/secret.txt', exists: false, isFile: false, kind: null },
      { path: join(outsideDir, 'secret.txt'), exists: false, isFile: false, kind: null },
      { path: '', exists: true, isFile: false, kind: null },
      { path: 'docs/../index.md', exists: true, isFile: true, kind: 'markdown' },
      { path: join(ws, 'index.md'), exists: true, isFile: true, kind: 'markdown' },
    ]);
  });

  it('stat: один `path=` и отсутствие пути → корректные ответы', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const single = await app.request('/api/v2/fs/stat?project_id=p1&path=index.md');
    expect(single.status).toBe(200);
    expect((await single.json()) as FsStatResponse).toEqual({
      entries: [{ path: 'index.md', exists: true, isFile: true, kind: 'markdown' }],
    });

    const none = await app.request('/api/v2/fs/stat?project_id=p1');
    expect(none.status).toBe(200);
    expect((await none.json()) as FsStatResponse).toEqual({ entries: [] });
  });

  it('stat: симлинк за пределы workspace → exists:false (причина не раскрывается)', async () => {
    await symlink(join(outsideDir, 'secret.txt'), join(ws, 'link.txt'));
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const res = await app.request('/api/v2/fs/stat?project_id=p1&path=link.txt');
    expect(res.status).toBe(200);
    expect((await res.json()) as FsStatResponse).toEqual({
      entries: [{ path: 'link.txt', exists: false, isFile: false, kind: null }],
    });
  });

  it('stat: > 200 путей → 400 VALIDATION_ERROR', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const many = Array.from({ length: 201 }, (_, i) => `f${i}.txt`);
    const res = await app.request(`/api/v2/fs/stat?project_id=p1&${statPaths(many)}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('stat: ровно 200 путей — допустимо (200 и 200 записей)', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    const many = Array.from({ length: 200 }, (_, i) => `f${i}.txt`);
    const res = await app.request(`/api/v2/fs/stat?project_id=p1&${statPaths(many)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as FsStatResponse;
    expect(body.entries).toHaveLength(200);
    expect(body.entries.every((e) => !e.exists && !e.isFile && e.kind === null)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 3. Границы проекта: project_id, RBAC, проекция service-key
  // -------------------------------------------------------------------------

  it('managed без project_id → 400 PERMISSION_DENIED (оба эндпоинта)', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } });
    for (const path of ['/api/v2/fs/search', '/api/v2/fs/stat?path=index.md']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code, path)
        .toBe('PERMISSION_DENIED');
    }
  });

  it('проект не найден → 404 NOT_FOUND; workspace не задан → 400 WORKSPACE_NOT_SET', async () => {
    const missing = await makeProjectApp({}).request('/api/v2/fs/search?project_id=p1');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    const noWs = await makeProjectApp({ p1: {} }).request('/api/v2/fs/search?project_id=p1');
    expect(noWs.status).toBe(400);
    expect(((await noWs.json()) as { error: { code: string } }).error.code)
      .toBe('WORKSPACE_NOT_SET');
  });

  it('authorizeProject=false → 403 FORBIDDEN (до чтения ФС)', async () => {
    const app = makeProjectApp({ p1: { workspace: 'ws' } }, { allow: false });
    for (const path of [
      '/api/v2/fs/search?project_id=p1',
      '/api/v2/fs/stat?project_id=p1&path=index.md',
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, path)
        .toBe('FORBIDDEN');
    }
  });

  it('проекция service-key (allowedProjects): чужой проект → 403 PROJECT_FORBIDDEN', async () => {
    const app = new Hono();
    // adr-052: ограниченный ключ (allowedProjects:['other']) адресует чужой проект.
    app.use('*', async (c, next) => {
      c.set('serviceKey' as never, {
        keyId: 'svk_1',
        label: 'svc',
        roles: ['ADMIN'],
        scopes: [],
        allowedProjects: ['other'],
      } as never);
      await next();
    });
    app.route('/api/v2/fs', createFsSearchRoutes(createMockAuth(), workspacesRoot, {
      requireProjectId: true,
      getProjectWorkspace: (projectId) => resolveProjectWorkspace(projectId, {
        workspacesRoot,
        getProject: async (id) => (id === 'p1' ? { workspace: 'ws' } : null),
        outsideRootPolicy: () => 'deny',
        strict: true,
      }),
    }));

    for (const path of [
      '/api/v2/fs/search?project_id=p1',
      '/api/v2/fs/stat?project_id=p1&path=index.md',
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, path)
        .toBe('PROJECT_FORBIDDEN');
    }
  });

  it('проекция service-key: разрешённый проект — 200', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('serviceKey' as never, {
        keyId: 'svk_2',
        label: 'svc',
        roles: ['ADMIN'],
        scopes: [],
        allowedProjects: ['p1'],
      } as never);
      await next();
    });
    app.route('/api/v2/fs', createFsSearchRoutes(createMockAuth(), workspacesRoot, {
      requireProjectId: true,
      getProjectWorkspace: async () => ws,
    }));

    const res = await app.request('/api/v2/fs/search?project_id=p1');
    expect(res.status).toBe(200);
    expect(((await res.json()) as FsSearchResponse).entries.map((e) => e.path)).toEqual(VISIBLE);
  });
});
