/**
 * ADR-069 Фаза 2c: тесты read-only эндпоинта прозрачности проектных инструкций
 * (`GET /api/v2/context/instructions`) — scope по сессии/проекту, `no-project`,
 * install-tree/trust/disabled, RBAC.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { InstructionsConfig, InstructionsLazyConfig, Project, Session } from '@itphx/synth-shared';
import { createContextRoutes, type ContextRoutesOptions } from './context.js';
import { InstructionsUsageRegistry } from '../../engine/context/instructions-usage.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { ProjectStore } from '../../storage/project-store.js';
import {
  ProjectInstructionsResolver,
  createInstructionsInfoResolver,
  type InstructionsInfo,
  type ProjectInstructionsDeps,
} from '../../engine/context/instructions.js';
import type { AuthKit } from '../../auth/local.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { RemoteError, type RemoteErrorCode } from '../../remote/types.js';

/**
 * Тело снимка инструкций (`GET /api/v2/context/instructions`): контракт
 * `InstructionsInfo` в конверте со scope-id (`session_id` либо `project_id`).
 */
interface InstructionsBody extends InstructionsInfo {
  session_id?: string;
  project_id?: string;
}

/**
 * Ответ удалённой стороны при форварде `remote:`-сущности (ADR-042/ADR-069):
 * сервер возвращает свой снимок, core добавляет `remote:`-id и `forwarded_path`.
 * Поля снимка описаны минимально — тест проверяет только проксирование.
 */
interface ForwardedInstructionsBody {
  session_id?: string;
  project_id?: string;
  files?: Array<{ path?: string }>;
  diagnostics?: unknown[];
  forwarded_path?: string;
}

/** Тело ошибки HTTP-ответа. */
interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

function createMockAuth(): AuthKit {
  // Фейк: реализованы только getCurrentUser/requireAuth из AuthKit.
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

function makeLazy(overrides: Partial<InstructionsLazyConfig> = {}): InstructionsLazyConfig {
  return {
    enabled: true,
    maxAncestors: 5,
    maxChars: 8_000,
    excludeDirs: ['node_modules', '.git', 'vendor', 'dist', 'build', '.next', 'coverage', 'tmp', '.cache'],
    ...overrides,
  };
}

function makeConfig(overrides: Partial<InstructionsConfig> = {}): InstructionsConfig {
  return {
    enabled: true,
    claudeCompat: true,
    contextCompat: false,
    headRatio: 0.7,
    tailRatio: 0.2,
    maxChars: 60_000,
    totalMaxChars: 524_288,
    windowRatio: 0.06,
    minChars: 20_000,
    maxCharsCeiling: 500_000,
    lazy: makeLazy(),
    fetch: { timeoutMs: 5_000, cacheTtlSec: 3_600, maxBytes: 262_144 },
    sources: [],
    excludeProjects: [],
    allowInstallTreeFallback: false,
    ...overrides,
  };
}

/** Стаб git-раннера: `rev-parse --show-toplevel` → root, остальное — ошибка. */
function gitAt(root: string) {
  return async (args: string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
      return { stdout: `${root}\n`, stderr: '' };
    }
    throw new Error(`unexpected git: ${args.join(' ')}`);
  };
}

let tmpDir: string;
let sessionManager: SessionManager;
let projectStore: ProjectStore;

async function write(rel: string, content: string): Promise<void> {
  const abs = join(tmpDir, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, 'utf-8');
}

interface MakeAppOpts {
  workspace: string;
  config?: InstructionsConfig;
  deps?: Partial<ProjectInstructionsDeps>;
  routes?: Partial<ContextRoutesOptions>;
}

/** Приложение с реальным резолвером (как в app.ts) + опциональные RBAC-пропсы. */
function makeApp(opts: MakeAppOpts) {
  const config = opts.config ?? makeConfig();
  const resolver = new ProjectInstructionsResolver({
    config,
    runGitFn: gitAt(opts.workspace),
    // По умолчанию доверяем workspace; тесты trust/install-tree переопределяют.
    trustedProjectDirs: [opts.workspace],
    dataDir: tmpDir,
    home: tmpDir,
    ...opts.deps,
  });
  const app = new Hono();
  app.route('/api/v2/context', createContextRoutes(createMockAuth(), {
    resolveInstructions: createInstructionsInfoResolver(resolver, config),
    sessionManager,
    projectStore,
    ...opts.routes,
  }));
  return app;
}

async function saveProject(id: string, workspace: string, ownerId = 'alice'): Promise<Project> {
  const project: Project = {
    id, name: id, ownerId, members: {}, description: '', currentTask: '',
    invariants: '', statusMessages: [], workspace,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  await projectStore.save(project);
  return project;
}

/** Опции доступа как в backend: владелец|ADMIN — сессия, owner/LEAD/ADMIN — проект. */
function accessOpts(getUser: () => string): Partial<ContextRoutesOptions> {
  return {
    resolveUserId: () => getUser(),
    canAccess: (s: Session, _c: Context, uid: string) => (s.ownerId ?? s.userId) === uid || uid === 'admin',
    canAccessProject: (p: Project, _c: Context, uid: string) =>
      p.ownerId === uid || uid === 'admin' || uid === 'lead',
  };
}

const projectWs = () => join(tmpDir, 'repo');

/** Минимальный стаб RemoteBackendClient: считает `request` и отдаёт/бросает заданное. */
function remoteClientStub(handler: (path: string) => unknown) {
  const request = vi.fn(async (_method: string, path: string) => handler(path));
  // Фейк: реализован только `request` из RemoteBackendClient.
  return { client: { request } as unknown as RemoteBackendClient, request };
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-context-routes-'));
  sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  projectStore = new ProjectStore({ dataDir: tmpDir });
  await write('repo/AGENTS.md', 'REPO-INSTRUCTIONS');
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('GET /api/v2/context/instructions (ADR-069 §9.3)', () => {
  it('session scope: резолвит инструкции проекта сессии', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    const app = makeApp({
      workspace: ws,
      routes: { resolveProjectWorkspace: async (id) => (id === 'p1' ? ws : undefined) },
    });

    const res = await app.request(`/api/v2/context/instructions?session_id=${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as InstructionsBody;
    expect(body.session_id).toBe(session.id);
    expect(body.enabled).toBe(true);
    // UI показывает точный путь trust-подсказки — workspace в ответе.
    expect(body.workspace).toBe(ws);
    // windowRatio 0.06 * 128_000 = 7 680, но floor minChars 20 000; в тесте
    // `maxChars` задан явно (60 000) — он и побеждает динамику.
    expect(body.cap.chars).toBe(60_000);
    expect(body.cap.source).toBe('override');
    expect(body.files.map((f) => f.path)).toContain('./AGENTS.md');
    expect(body.files[0]).toMatchObject({ kind: 'chain', chars: 17, truncated: false, status: 'loaded' });
    expect(body.diagnostics.some((d) => d.code === 'loaded')).toBe(true);
  });

  it('session scope: cap.source=override при instructions.maxChars', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    const app = makeApp({
      workspace: ws,
      config: makeConfig({ maxChars: 1_000 }),
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request(`/api/v2/context/instructions?session_id=${session.id}`)).json()) as InstructionsBody;
    expect(body.cap).toMatchObject({ chars: 1_000, source: 'override' });
  });

  it('session без проекта → пустой результат с причиной no-project', async () => {
    const session = await sessionManager.createSession({});
    const app = makeApp({ workspace: projectWs() });
    const res = await app.request(`/api/v2/context/instructions?session_id=${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as InstructionsBody;
    expect(body.files).toEqual([]);
    expect(body.diagnostics).toEqual([
      expect.objectContaining({ level: 'info', code: 'no-project' }),
    ]);
    // Нет workspace — поля нет.
    expect(body).not.toHaveProperty('workspace');
  });

  it('project scope: резолвит инструкции проекта', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      routes: { resolveProjectWorkspace: async (id) => (id === 'p1' ? ws : undefined) },
    });
    const res = await app.request('/api/v2/context/instructions?project_id=p1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as InstructionsBody;
    expect(body.project_id).toBe('p1');
    expect(body.workspace).toBe(ws);
    expect(body.files.map((f) => f.path)).toContain('./AGENTS.md');
  });

  it('project scope без workspace → no-project', async () => {
    await projectStore.save({
      id: 'p-nws', name: 'P', ownerId: 'alice', members: {}, description: '', currentTask: '',
      invariants: '', statusMessages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const app = makeApp({ workspace: projectWs() });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p-nws')).json()) as InstructionsBody;
    expect(body.files).toEqual([]);
    expect(body.diagnostics.some((d) => d.code === 'no-project')).toBe(true);
  });

  it('недоверенный проект → файлы не грузятся, причина в diagnostics', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      deps: { trustedProjectDirs: [] },
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p1')).json()) as InstructionsBody;
    expect(body.files).toEqual([]);
    const diag = body.diagnostics.find((d) => d.code === 'untrusted');
    expect(diag).toMatchObject({ level: 'warning' });
    expect(diag?.message).toContain('trustedProjectDirs');
    expect(body.diagnostics.some((d) => d.code === 'skipped-install-tree')).toBe(false);
  });

  it('install-tree guard → инструкции не грузятся', async () => {
    const root = join(tmpDir, 'synth-src');
    await write('synth-src/package.json', JSON.stringify({ name: 'x', dependencies: { '@itphx/synth-core': '1' } }));
    await write('synth-src/repo/AGENTS.md', 'CONTRIBUTOR-INSTRUCTIONS');
    const ws = join(root, 'repo');
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      deps: { trustedProjectDirs: [ws] },
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p1')).json()) as InstructionsBody;
    expect(body.files).toEqual([]);
    const diag = body.diagnostics.find((d) => d.code === 'skipped-install-tree');
    expect(diag).toMatchObject({ level: 'warning' });
    expect(diag?.message).toContain('install-tree');
  });

  it('install-tree + allowInstallTreeFallback → инструкции грузятся', async () => {
    const root = join(tmpDir, 'synth-src2');
    await write('synth-src2/package.json', JSON.stringify({ name: 'x', dependencies: { '@itphx/synth-core': '1' } }));
    await write('synth-src2/repo/AGENTS.md', 'CONTRIBUTOR-INSTRUCTIONS');
    const ws = join(root, 'repo');
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      config: makeConfig({ allowInstallTreeFallback: true }),
      deps: { trustedProjectDirs: [ws] },
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p1')).json()) as InstructionsBody;
    expect(body.files.map((f) => f.path)).toContain('./AGENTS.md');
  });

  it('instructions.enabled=false → enabled:false, источник пропущен', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      config: makeConfig({ enabled: false }),
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p1')).json()) as InstructionsBody;
    expect(body.enabled).toBe(false);
    expect(body.files).toEqual([]);
    expect(body.diagnostics.some((d) => d.code === 'skipped')).toBe(true);
  });

  it('truncated файл → status=truncated, level=warning', async () => {
    const ws = projectWs();
    await write('repo/AGENTS.md', 'P'.repeat(50_000));
    await saveProject('p1', ws);
    const app = makeApp({
      workspace: ws,
      config: makeConfig({ maxChars: 1_000 }),
      routes: { resolveProjectWorkspace: async () => ws },
    });
    const body = (await (await app.request('/api/v2/context/instructions?project_id=p1')).json()) as InstructionsBody;
    const file = body.files.find((f) => f.path === './AGENTS.md');
    expect(file?.truncated).toBe(true);
    expect(file?.status).toBe('truncated');
    expect(body.diagnostics.some((d) => d.code === 'truncated' && d.level === 'warning')).toBe(true);
  });

  it('без scope → 400; неизвестные id → 404', async () => {
    const app = makeApp({ workspace: projectWs() });
    expect((await app.request('/api/v2/context/instructions')).status).toBe(400);
    expect((await app.request('/api/v2/context/instructions?project_id=nope')).status).toBe(404);
    expect((await app.request('/api/v2/context/instructions?session_id=nope')).status).toBe(404);
  });
});

describe('GET /api/v2/context/instructions — origin-aware в гибриде (ADR-042/ADR-069)', () => {
  it('локальная сессия при переданном getRemoteClient резолвится локально (клиент не вызывается)', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    const { client, request } = remoteClientStub(() => ({ files: [] }));

    const app = makeApp({
      workspace: ws,
      routes: {
        resolveProjectWorkspace: async () => ws,
        getRemoteClient: () => client,
      },
    });

    const res = await app.request(`/api/v2/context/instructions?session_id=${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as InstructionsBody;
    expect(body.session_id).toBe(session.id);
    expect(body.files.map((f) => f.path)).toContain('./AGENTS.md');
    expect(request).not.toHaveBeenCalled();
  });

  it('remote:<id> форвардится на сервер с голым id, id в ответе — remote:', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const { client, request } = remoteClientStub((path) => ({
      session_id: 'srv-1',
      enabled: true,
      files: [{ path: './AGENTS.md' }],
      diagnostics: [],
      forwarded_path: path,
    }));

    const app = makeApp({
      workspace: ws,
      routes: { getRemoteClient: () => client },
    });

    const res = await app.request('/api/v2/context/instructions?session_id=remote:srv-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as ForwardedInstructionsBody;
    expect(body.session_id).toBe('remote:srv-1');
    expect(body.forwarded_path).toBe('/api/v2/context/instructions?session_id=srv-1');
    expect(request).toHaveBeenCalledWith('GET', '/api/v2/context/instructions?session_id=srv-1');
  });

  it('remote:-проект форвардится и возвращает project_id с префиксом', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const { client, request } = remoteClientStub(() => ({ project_id: 'p-1', files: [] }));

    const app = makeApp({ workspace: ws, routes: { getRemoteClient: () => client } });
    const res = await app.request('/api/v2/context/instructions?project_id=remote:p-1');

    expect(res.status).toBe(200);
    const body = (await res.json()) as ForwardedInstructionsBody;
    expect(body.project_id).toBe('remote:p-1');
    expect(request).toHaveBeenCalledWith('GET', '/api/v2/context/instructions?project_id=p-1');
  });

  it('remote: без клиента → 502 REMOTE_UNAVAILABLE', async () => {
    const app = makeApp({ workspace: projectWs() });
    const res = await app.request('/api/v2/context/instructions?session_id=remote:srv-1');
    expect(res.status).toBe(502);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('REMOTE_UNAVAILABLE');
  });

  const remoteErrorCases: Array<[RemoteErrorCode, number]> = [
    ['HTTP_404', 404],
    ['HTTP_403', 403],
  ];
  it.each(remoteErrorCases)('удалённая ошибка %s маппится в тот же HTTP-статус', async (code, status) => {
    const { client } = remoteClientStub(() => { throw new RemoteError('удалённый отказ', code); });
    const app = makeApp({ workspace: projectWs(), routes: { getRemoteClient: () => client } });

    const res = await app.request('/api/v2/context/instructions?session_id=remote:srv-1');
    expect(res.status).toBe(status);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe(code);
    expect(body.error?.message).toBe('удалённый отказ');
  });

  it('session-scope использует каталог worktree как workspace (ADR-114)', async () => {
    const ws = projectWs();
    const worktreeDir = join(tmpDir, 'worktrees', 'wt-1');
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    session.worktree = {
      worktreeId: 'wt-1',
      projectId: 'p1',
      directory: worktreeDir,
      branch: 'feature',
    };
    await sessionManager.saveSession(session);

    const resolveInstructions = vi.fn(async (_query: { workspace?: string }) => ({
      enabled: true,
      cap: { chars: 0, source: 'dynamic' as const, contextWindow: 0 },
      files: [],
      diagnostics: [],
    }));

    const app = makeApp({
      workspace: ws,
      routes: {
        resolveInstructions,
        // Каталог проекта отличается от worktree — должна победить привязка сессии.
        resolveProjectWorkspace: async () => ws,
      },
    });

    const res = await app.request(`/api/v2/context/instructions?session_id=${session.id}`);
    expect(res.status).toBe(200);
    expect(resolveInstructions).toHaveBeenCalledTimes(1);
    expect(resolveInstructions.mock.calls[0]![0]).toMatchObject({ workspace: worktreeDir });
  });
});

describe('GET /api/v2/context/instructions — контроль доступа (RBAC)', () => {
  it('session: чужой USER → 403; владелец и ADMIN → 200', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    let user = 'bob';
    const app = makeApp({
      workspace: ws,
      routes: {
        ...accessOpts(() => user),
        resolveProjectWorkspace: async () => ws,
      },
    });
    const session = await sessionManager.createSession({
      projectId: 'p1', ownerId: 'alice', userId: 'alice',
    });

    expect((await app.request(`/api/v2/context/instructions?session_id=${session.id}`)).status).toBe(403);

    user = 'alice';
    expect((await app.request(`/api/v2/context/instructions?session_id=${session.id}`)).status).toBe(200);

    user = 'admin';
    expect((await app.request(`/api/v2/context/instructions?session_id=${session.id}`)).status).toBe(200);
  });

  it('project: чужой USER → 403; owner/LEAD/ADMIN → 200', async () => {
    const ws = projectWs();
    await saveProject('p1', ws, 'alice');
    let user = 'outsider';
    const app = makeApp({
      workspace: ws,
      routes: {
        ...accessOpts(() => user),
        resolveProjectWorkspace: async () => ws,
      },
    });

    expect((await app.request('/api/v2/context/instructions?project_id=p1')).status).toBe(403);

    user = 'alice';
    expect((await app.request('/api/v2/context/instructions?project_id=p1')).status).toBe(200);

    user = 'lead';
    expect((await app.request('/api/v2/context/instructions?project_id=p1')).status).toBe(200);

    user = 'admin';
    expect((await app.request('/api/v2/context/instructions?project_id=p1')).status).toBe(200);
  });
});

describe('GET /api/v2/context/instructions/used (реестр движка)', () => {
  it('отдаёт последний фактически использованный набор (не скан)', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    const usage = new InstructionsUsageRegistry();
    usage.record(session.id, {
      files: [
        { path: './AGENTS.md', chars: 53_982, truncated: true, scanned: true, blocked: false },
        { path: './packages/core/AGENTS.md', chars: 20_000, truncated: true, scanned: true, blocked: false },
      ],
      totalChars: 73_982,
      totalRawChars: 500_000,
      totalLimited: false,
    });
    const app = makeApp({
      workspace: ws,
      routes: { getInstructionsUsage: (id) => usage.get(id) },
    });

    const res = await app.request(`/api/v2/context/instructions/used?session_id=${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session_id: string;
      files: Array<{ path: string; chars: number; truncated: boolean }>;
      total_chars: number;
      total_raw_chars: number;
      total_limited: boolean;
      updated_at: string | null;
    };
    expect(body.session_id).toBe(session.id);
    expect(body.files.map((f) => f.path)).toEqual(['./AGENTS.md', './packages/core/AGENTS.md']);
    expect(body.files[0]).toMatchObject({ chars: 53_982, truncated: true });
    expect(body.total_chars).toBe(73_982);
    expect(body.total_raw_chars).toBe(500_000);
    expect(body.total_limited).toBe(false);
    expect(typeof body.updated_at).toBe('string');
  });

  it('без снимка — пустой ответ (сессия ещё не ходила)', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({ projectId: 'p1' });
    const app = makeApp({ workspace: ws });

    const res = await app.request(`/api/v2/context/instructions/used?session_id=${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: unknown[]; total_chars: number; updated_at: null };
    expect(body.files).toEqual([]);
    expect(body.total_chars).toBe(0);
    expect(body.updated_at).toBeNull();
  });

  it('без session_id → 400; чужая сессия → 403', async () => {
    const ws = projectWs();
    await saveProject('p1', ws);
    const session = await sessionManager.createSession({
      projectId: 'p1', ownerId: 'alice', userId: 'alice',
    });
    let user = 'bob';
    const app = makeApp({
      workspace: ws,
      routes: { ...accessOpts(() => user) },
    });

    expect((await app.request('/api/v2/context/instructions/used')).status).toBe(400);
    expect(
      (await app.request(`/api/v2/context/instructions/used?session_id=${session.id}`)).status,
    ).toBe(403);

    user = 'alice';
    expect(
      (await app.request(`/api/v2/context/instructions/used?session_id=${session.id}`)).status,
    ).toBe(200);
  });
});
