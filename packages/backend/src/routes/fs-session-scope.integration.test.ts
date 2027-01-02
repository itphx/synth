/**
 * Интеграция session-scoped ФС-роутов (`session_id` → рабочий каталог worktree,
 * ADR-114) на реально смонтированном managed-backend (`createBackendApp`):
 * доступ (владелец/чужой/архивная сессия), резолв базы из `session.worktree`,
 * контейнмент, `fs.changed` с `session_id` и инвалидация кэша поиска по
 * событию шины.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectEventChannel } from '@itphx/synth-shared';
import type { BusEvent, FsSearchResponse, FsStatResponse } from '@itphx/synth-shared';
import { resolveProjectWorkspace } from '@itphx/synth-core';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const execFileAsync = promisify(execFile);

const ADMIN_KEY = 'admin-key-123';
const USER_KEY = 'user-key-456';
const AUDITOR_KEY = 'auditor-key-012';

async function initRepoAt(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '--initial-branch', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Тест'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'hello\n');
  await execFileAsync('git', ['add', '--', 'README.md'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: dir });
}

describe('backend: session-scoped FS-роуты (session_id → worktree)', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let projectId: string;
  let otherProjectId: string;
  let projectWorkspace: string;
  let sessionId: string;
  let worktreeDir: string;
  let missingSessionId: string;
  let missingWorktreeDir: string;

  const req = (path: string, init: RequestInit = {}, token?: string): Promise<Response> =>
    Promise.resolve(
      backend.app.request(path, {
        ...init,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(init.headers ?? {}),
        },
      }),
    );

  const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  async function createProject(name: string): Promise<string> {
    const res = await req('/api/v2/projects', jsonInit('POST', { name }), USER_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function createSession(title: string): Promise<string> {
    const res = await req('/api/v2/sessions', jsonInit('POST', { title, project_id: projectId }), USER_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function createWorktree(branch: string): Promise<{ id: string; directory: string }> {
    const res = await req(
      `/api/v2/projects/${projectId}/worktrees`,
      jsonInit('POST', { branch }),
      USER_KEY,
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { worktree: { id: string; directory: string } }).worktree;
  }

  async function bindWorktree(session: string, worktreeId: string): Promise<void> {
    const res = await req(`/api/v2/sessions/${session}`, jsonInit('PATCH', { worktreeId }), USER_KEY);
    expect(res.status).toBe(200);
  }

  const errCode = async (res: Response): Promise<string> =>
    ((await res.json()) as { error: { code: string } }).error.code;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-fs-session-'));
    backend = await createBackendApp({
      dataDir,
      authDebug: true,
      env: { SYNTH_METRICS_ENABLED: 'false' },
    });

    projectId = await createProject('FS Worktree');
    otherProjectId = await createProject('FS Other');
    projectWorkspace =
      (await resolveProjectWorkspace(projectId, {
        workspacesRoot: backend.config.workspacesRoot,
        getProject: (id) => backend.projectStore.load(id),
        outsideRootPolicy: () => 'deny',
        strict: true,
      })) ?? '';
    expect(projectWorkspace).not.toBe('');
    // Абсолютный каталог в проекте: WorktreeService резолвит repoRoot от него
    // без нормализации относительно workspacesRoot.
    const project = await backend.projectStore.load(projectId);
    expect(project).not.toBeNull();
    if (project) {
      project.workspace = projectWorkspace;
      await backend.projectStore.save(project);
    }
    await initRepoAt(projectWorkspace);
    await writeFile(join(projectWorkspace, 'shared.txt'), 'project-shared');
    await writeFile(join(projectWorkspace, 'project-only.txt'), 'project');

    const worktree = await createWorktree('feature/fs-wt');
    worktreeDir = worktree.directory;
    sessionId = await createSession('fs-worktree');
    await bindWorktree(sessionId, worktree.id);
    await writeFile(join(worktreeDir, 'shared.txt'), 'worktree-shared');
    await writeFile(join(worktreeDir, 'wt-only.txt'), 'wt-only');

    // Вторая сессия с worktree, каталог которого удалён с диска (fail-closed).
    const missingWorktree = await createWorktree('feature/fs-missing');
    missingWorktreeDir = missingWorktree.directory;
    missingSessionId = await createSession('fs-missing-wt');
    await bindWorktree(missingSessionId, missingWorktree.id);
    await rm(missingWorktreeDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    backend?.stopScheduler();
    backend?.stopEphemeralSweeper();
    backend?.stopEventJournalPruner();
    backend?.stopWebhookService();
    backend?.stopWebhookDeliveryPruner();
    backend?.stopTerminalService?.();
    backend?.stopMetrics();
    await rmDataDir(dataDir);
  });

  it('read: файл из worktree сессии, а без session_id — из workspace проекта', async () => {
    const wt = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${sessionId}&path=shared.txt`,
      {},
      USER_KEY,
    );
    expect(wt.status).toBe(200);
    expect(((await wt.json()) as { content: string }).content).toBe('worktree-shared');

    const proj = await req(
      `/api/v2/fs/read?project_id=${projectId}&path=shared.txt`,
      {},
      USER_KEY,
    );
    expect(proj.status).toBe(200);
    expect(((await proj.json()) as { content: string }).content).toBe('project-shared');
  });

  it('search и stat по session_id видят файлы worktree, а не проекта', async () => {
    const search = await req(
      `/api/v2/fs/search?project_id=${projectId}&session_id=${sessionId}&q=`,
      {},
      USER_KEY,
    );
    expect(search.status).toBe(200);
    const paths = ((await search.json()) as FsSearchResponse).entries.map((e) => e.path);
    expect(paths).toContain('wt-only.txt');
    expect(paths).not.toContain('project-only.txt');

    const statRes = await req(
      `/api/v2/fs/stat?project_id=${projectId}&session_id=${sessionId}` +
        '&path=wt-only.txt&path=project-only.txt',
      {},
      USER_KEY,
    );
    expect(statRes.status).toBe(200);
    expect((await statRes.json()) as FsStatResponse).toEqual({
      entries: [
        { path: 'wt-only.txt', exists: true, isFile: true, kind: 'text' },
        { path: 'project-only.txt', exists: false, isFile: false, kind: null },
      ],
    });
  });

  it('write с session_id пишет в worktree (не в workspace проекта)', async () => {
    const res = await req(
      `/api/v2/fs/write?session_id=${sessionId}`,
      jsonInit('POST', { project_id: projectId, path: 'written.txt', content: 'from-http' }),
      USER_KEY,
    );
    expect(res.status).toBe(200);
    expect(await readFile(join(worktreeDir, 'written.txt'), 'utf-8')).toBe('from-http');
    await expect(stat(join(projectWorkspace, 'written.txt'))).rejects.toThrow();
  });

  it('доступ: чужой → 403 FORBIDDEN, несуществующая сессия → 404, чужой project_id → 403', async () => {
    const stranger = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${sessionId}&path=shared.txt`,
      {},
      AUDITOR_KEY,
    );
    expect(stranger.status).toBe(403);
    expect(await errCode(stranger)).toBe('FORBIDDEN');

    const unknown = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${'00000000-0000-4000-8000-000000000000'}&path=shared.txt`,
      {},
      USER_KEY,
    );
    expect(unknown.status).toBe(404);
    expect(await errCode(unknown)).toBe('NOT_FOUND');

    const mismatch = await req(
      `/api/v2/fs/read?project_id=${otherProjectId}&session_id=${sessionId}&path=shared.txt`,
      {},
      USER_KEY,
    );
    expect(mismatch.status).toBe(403);
    expect(await errCode(mismatch)).toBe('FORBIDDEN');
  });

  it('отсутствующий каталог worktree → 409 WORKTREE_DIRECTORY_MISSING', async () => {
    const res = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${missingSessionId}&path=README.md`,
      {},
      USER_KEY,
    );
    expect(res.status).toBe(409);
    expect(await errCode(res)).toBe('WORKTREE_DIRECTORY_MISSING');
  });

  it('путь `../` наружу каталога worktree → 403 PATH_TRAVERSAL', async () => {
    const res = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${sessionId}&path=../outside/secret.txt`,
      {},
      USER_KEY,
    );
    expect(res.status).toBe(403);
    expect(await errCode(res)).toBe('PATH_TRAVERSAL');
  });

  it('fs.changed session-scoped мутации несёт session_id и инвалидирует кэш поиска worktree', async () => {
    const events: BusEvent[] = [];
    backend.eventBus.subscribe(projectEventChannel(projectId), (event) => events.push(event));

    // Прогреваем кэш поиска session-scoped базы (worktree).
    const first = await req(
      `/api/v2/fs/search?project_id=${projectId}&session_id=${sessionId}&q=`,
      {},
      USER_KEY,
    );
    expect(first.status).toBe(200);
    const firstPaths = ((await first.json()) as FsSearchResponse).entries.map((e) => e.path);
    expect(firstPaths).not.toContain('direct.txt');

    // Файл появился на диске в обход HTTP — до TTL кэш ещё старый.
    await writeFile(join(worktreeDir, 'direct.txt'), 'direct');
    const cached = await req(
      `/api/v2/fs/search?project_id=${projectId}&session_id=${sessionId}&q=`,
      {},
      USER_KEY,
    );
    expect(((await cached.json()) as FsSearchResponse).entries.map((e) => e.path)).not.toContain(
      'direct.txt',
    );

    // HTTP-мутация через session-scoped ФС публикует `fs.changed` с session_id.
    const write = await req(
      `/api/v2/fs/write?session_id=${sessionId}`,
      jsonInit('POST', { project_id: projectId, path: 'trigger.txt', content: 't' }),
      USER_KEY,
    );
    expect(write.status).toBe(200);

    const fsEvent = events.find(
      (e) => e.type === 'fs.changed' && e.data.session_id === sessionId,
    );
    expect(fsEvent).toBeDefined();
    expect(fsEvent?.data.project_id).toBe(projectId);
    expect(fsEvent?.data.paths).toEqual(['trigger.txt']);

    // Событие сбросило записи проекта (включая worktree-базу) — новый файл виден.
    const fresh = await req(
      `/api/v2/fs/search?project_id=${projectId}&session_id=${sessionId}&q=`,
      {},
      USER_KEY,
    );
    const freshPaths = ((await fresh.json()) as FsSearchResponse).entries.map((e) => e.path);
    expect(freshPaths).toContain('direct.txt');
    expect(freshPaths).toContain('trigger.txt');
  });

  it('архивная сессия: read ок, write → 409 SESSION_ARCHIVED', async () => {
    // Архив создаём отдельной сессией с worktree (не ломая основную).
    const wt = await createWorktree('feature/fs-archive');
    const archivedId = await createSession('fs-archive');
    await bindWorktree(archivedId, wt.id);
    await writeFile(join(wt.directory, 'arch.txt'), 'archive');

    const archiveRes = await req(
      `/api/v2/sessions/${archivedId}/archive`,
      jsonInit('POST', { force: true }),
      USER_KEY,
    );
    expect(archiveRes.status).toBe(200);

    const read = await req(
      `/api/v2/fs/read?project_id=${projectId}&session_id=${archivedId}&path=arch.txt`,
      {},
      USER_KEY,
    );
    expect(read.status).toBe(200);

    const write = await req(
      `/api/v2/fs/write?project_id=${projectId}&session_id=${archivedId}`,
      jsonInit('POST', { project_id: projectId, path: 'nope.txt', content: 'x' }),
      USER_KEY,
    );
    expect(write.status).toBe(409);
    expect(await errCode(write)).toBe('SESSION_ARCHIVED');

    // ADMIN/LEAD тоже упираются в архивную read-only (409), не только владелец.
    const adminWrite = await req(
      `/api/v2/fs/write?project_id=${projectId}&session_id=${archivedId}`,
      jsonInit('POST', { project_id: projectId, path: 'nope2.txt', content: 'x' }),
      ADMIN_KEY,
    );
    expect(adminWrite.status).toBe(409);
    expect(await errCode(adminWrite)).toBe('SESSION_ARCHIVED');
  });
});
