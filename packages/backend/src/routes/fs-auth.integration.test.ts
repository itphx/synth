// ADR-089 (P0): авторизация project-aware FS-роутов `/api/v2/fs/*`. До фикса
// `getProjectWorkspace` резолвил workspace по `project_id` без проверки прав —
// любой USER мог читать и записывать файлы чужого проекта (IDOR). Теперь
// `authorizeProject` (чтение — canRead, мутации — canEditContent) обязателен.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN_KEY = 'admin-key-123';
const USER_KEY = 'user-key-456';

describe('ADR-089 (P0): авторизация /api/v2/fs (IDOR, backend)', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let adminProject: string;
  let userProject: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-fs-auth-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    adminProject = await createProject('admin-project', ADMIN_KEY);
    userProject = await createProject('user-project', USER_KEY);
  });

  afterAll(async () => {
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    await rmDataDir(dataDir);
  });

  const req = async (path: string, init: RequestInit = {}, token?: string): Promise<Response> =>
    backend.app.request(path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
    });

  const json = (body: unknown, method = 'POST'): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  async function createProject(name: string, token: string): Promise<string> {
    const res = await req('/api/v2/projects', json({ name }), token);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  const write = (token: string, projectId: string, path: string, content: string): Promise<Response> =>
    req('/api/v2/fs/write', json({ project_id: projectId, path, content }), token);

  it('USER не может читать чужой проект: GET / и /read → 403 FORBIDDEN', async () => {
    const list = await req(`/api/v2/fs?project_id=${adminProject}`, {}, USER_KEY);
    expect(list.status).toBe(403);
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const read = await req(`/api/v2/fs/read?project_id=${adminProject}&path=a.txt`, {}, USER_KEY);
    expect(read.status).toBe(403);
    expect(((await read.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('USER не может писать в чужой проект: write/mkdir/delete → 403 FORBIDDEN', async () => {
    const w = await write(USER_KEY, adminProject, 'evil.txt', 'owned');
    expect(w.status).toBe(403);
    expect(((await w.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const mk = await req('/api/v2/fs/mkdir', json({ project_id: adminProject, path: 'evil-dir' }), USER_KEY);
    expect(mk.status).toBe(403);
    expect(((await mk.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const del = await req(`/api/v2/fs?project_id=${adminProject}&path=evil.txt`, { method: 'DELETE' }, USER_KEY);
    expect(del.status).toBe(403);
    expect(((await del.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('владелец проекта (ADMIN) пишет и читает свой проект', async () => {
    const w = await write(ADMIN_KEY, adminProject, 'note.txt', 'hello');
    expect(w.status).toBe(200);

    const read = await req(`/api/v2/fs/read?project_id=${adminProject}&path=note.txt`, {}, ADMIN_KEY);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { content: string }).content).toBe('hello');
  });

  it('владелец проекта (USER) пишет в свой проект, но не в чужой', async () => {
    const own = await write(USER_KEY, userProject, 'own.txt', 'mine');
    expect(own.status).toBe(200);

    const foreign = await write(USER_KEY, adminProject, 'nope.txt', 'nope');
    expect(foreign.status).toBe(403);
  });

  // ADR-075: `/workspace-root*` в managed выключены — иначе любой USER видел бы
  // перечень авто-workspace всех проектов и мог создавать каталоги в чужих.
  it('USER: /workspace-root*/browse|mkdir → 403 (перечень чужих workspace закрыт)', async () => {
    const list = await req('/api/v2/fs/workspace-root', {}, USER_KEY);
    expect(list.status).toBe(403);
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const browse = await req('/api/v2/fs/workspace-root/browse?path=', {}, USER_KEY);
    expect(browse.status).toBe(403);
    expect(((await browse.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const mk = await req('/api/v2/fs/workspace-root/mkdir', json({ path: 'evil-dir' }), USER_KEY);
    expect(mk.status).toBe(403);
    expect(((await mk.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('чужой project_id в query не открывает /workspace-root → 403', async () => {
    const list = await req(`/api/v2/fs/workspace-root?project_id=${adminProject}`, {}, USER_KEY);
    expect(list.status).toBe(403);
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('ADMIN: /workspace-root* тоже выключены в managed → 403', async () => {
    const list = await req('/api/v2/fs/workspace-root', {}, ADMIN_KEY);
    expect(list.status).toBe(403);
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  // ФС-поиск и пакетная проверка путей (`fs-search`): тот же project-aware
  // контур — без креды 401, чужому USER 403 FORBIDDEN, владельцу 200.
  it('search/stat: без креды → 401, чужой → 403 FORBIDDEN, владелец → 200', async () => {
    for (const path of [
      '/api/v2/fs/search?project_id=x',
      '/api/v2/fs/stat?project_id=x&path=a.txt',
    ]) {
      const anon = await req(path);
      expect(anon.status, `без креды ${path}`).toBe(401);
    }

    const foreignSearch = await req(`/api/v2/fs/search?project_id=${adminProject}`, {}, USER_KEY);
    expect(foreignSearch.status).toBe(403);
    expect(((await foreignSearch.json()) as { error: { code: string } }).error.code)
      .toBe('FORBIDDEN');

    const foreignStat = await req(
      `/api/v2/fs/stat?project_id=${adminProject}&path=note.txt`,
      {},
      USER_KEY,
    );
    expect(foreignStat.status).toBe(403);
    expect(((await foreignStat.json()) as { error: { code: string } }).error.code)
      .toBe('FORBIDDEN');

    // Владелец проекта (`ADMIN`): поиск находит записанный выше `note.txt`.
    const ownSearch = await req(
      `/api/v2/fs/search?project_id=${adminProject}&q=note`,
      {},
      ADMIN_KEY,
    );
    expect(ownSearch.status).toBe(200);
    const searchBody = (await ownSearch.json()) as {
      entries: Array<{ path: string; kind: string }>;
      truncated: boolean;
    };
    expect(searchBody.entries.map((e) => e.path)).toContain('note.txt');
    expect(searchBody.truncated).toBe(false);

    const ownStat = await req(
      `/api/v2/fs/stat?project_id=${adminProject}&path=note.txt&path=missing.txt`,
      {},
      ADMIN_KEY,
    );
    expect(ownStat.status).toBe(200);
    const statBody = (await ownStat.json()) as {
      entries: Array<{ path: string; exists: boolean; isFile: boolean; kind: string | null }>;
    };
    expect(statBody.entries).toEqual([
      { path: 'note.txt', exists: true, isFile: true, kind: 'text' },
      { path: 'missing.txt', exists: false, isFile: false, kind: null },
    ]);
  });

  it('VIEWER: HEAD/GET чтения → 200, мутация POST → 403 (HEAD — это чтение)', async () => {
    const viewerProject = await createProject('viewer-project', ADMIN_KEY);
    expect((await write(ADMIN_KEY, viewerProject, 'note.txt', 'viewer-readable')).status).toBe(200);
    // developer — участник проекта с ролью viewer (чтение без мутаций).
    const patched = await req(
      `/api/v2/projects/${viewerProject}`,
      json({ members: { developer: 'viewer' } }, 'PUT'),
      ADMIN_KEY,
    );
    expect(patched.status).toBe(200);

    const getRaw = await req(
      `/api/v2/fs/raw?project_id=${viewerProject}&path=note.txt`,
      {},
      USER_KEY,
    );
    expect(getRaw.status).toBe(200);

    const headRaw = await req(
      `/api/v2/fs/raw?project_id=${viewerProject}&path=note.txt`,
      { method: 'HEAD' },
      USER_KEY,
    );
    expect(headRaw.status).toBe(200);
    expect(headRaw.headers.get('content-length')).toBe(String('viewer-readable'.length));

    const read = await req(
      `/api/v2/fs/read?project_id=${viewerProject}&path=note.txt`,
      {},
      USER_KEY,
    );
    expect(read.status).toBe(200);

    const denied = await write(USER_KEY, viewerProject, 'nope.txt', 'x');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });
});
