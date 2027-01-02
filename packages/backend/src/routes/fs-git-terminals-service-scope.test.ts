/**
 * ADR-052: проектная проекция service-key (`allowedProjects`) на контурах
 * **ФС**, **git** и **терминалов** (`/api/v2/fs*`, `/api/v2/git*`,
 * `/api/v2/terminals*`).
 *
 * Находка аудита раунда 4 §7 (волна 1). `service-key` резолвится в
 * синтетического пользователя `service:<keyId>` с ролями ключа, а роли
 * `ADMIN`/`LEAD` дают **сквозной** доступ ко всем проектам — значит для
 * машинного ключа единственная граница это `allowedProjects`. В этих трёх
 * контурах шов `checkServiceProjectProjection` отсутствовал: монтаж передавал
 * в фабрику только ролевой `authorizeProject`/`canReadProject`, поэтому ключ с
 * `roles:['ADMIN']` и `allowedProjects:['p1']` читал и правил файлы, репозитории
 * и PTY **любого** проекта.
 *
 * Тест идёт через **реальный** `createBackendApp`: аутентификация по
 * `synth_svc_…`, managed-монтаж (`serviceProjectProjection`) и core-фабрики —
 * тот же путь, что в production. Проекция применяется до RBAC и до порта,
 * поэтому отказ приходит с кодом `PROJECT_FORBIDDEN` (а не `FORBIDDEN`).
 *
 * Матрица (кто что получает):
 *
 * | Актор                                        | fs | git | terminals |
 * |----------------------------------------------|----|-----|-----------|
 * | service-key `allowedProjects:['p1']`, `ADMIN` | p1 — ok, **p2 — 403 `PROJECT_FORBIDDEN`** | то же | то же |
 * | service-key без `allowedProjects`, `ADMIN`    | p2 — ok (проекция no-op) | ok | ok |
 * | интерактивный `ADMIN`                         | p2 — ok (сквозной обзор не сужаем) | ok | ok |
 * | `EDITOR` проекта p1                           | p1 — ok | ok | ok |
 * | посторонний `USER`                            | p2 — 403 `FORBIDDEN` | 403 | 403 |
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN_KEY = 'admin-key-123';
const USER_KEY = 'user-key-456';

describe('ADR-052: проекция service-key на ФС, git и терминалах', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  /** Проект, разрешённый ключу (`allowedProjects`). */
  let allowedProject: string;
  /** Проект вне проекции ключа. */
  let foreignProject: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-fs-git-terminals-scope-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    allowedProject = await createProject('Allowed');
    foreignProject = await createProject('Foreign');
    // Файлы в обоих workspace — их и пытается достать ключ чужого проекта.
    // (Запись создаёт и каталог workspace, ADR-075.)
    expect((await writeFile(ADMIN_KEY, allowedProject, 'note.txt', 'allowed-content')).status).toBe(200);
    expect((await writeFile(ADMIN_KEY, foreignProject, 'note.txt', 'foreign-content')).status).toBe(200);
    // `developer` — участник p1 с ролью `editor` (мутации своего проекта).
    const patched = await req(
      `/api/v2/projects/${allowedProject}`,
      jsonInit('PUT', { members: { developer: 'editor' } }),
      ADMIN_KEY,
    );
    expect(patched.status, 'membership').toBe(200);
  });

  afterAll(async () => {
    backend.stopTerminalService();
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    await rmDataDir(dataDir);
  });

  const req = (path: string, init: RequestInit = {}, token?: string): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
    }));

  const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  /** Создать service-key с ролью ADMIN и (опционально) проектной проекцией. */
  async function createServiceKey(body: Record<string, unknown>): Promise<string> {
    const res = await req('/api/v2/service-keys', jsonInit('POST', body), ADMIN_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { key: string }).key;
  }

  async function createProject(name: string): Promise<string> {
    const res = await req('/api/v2/projects', jsonInit('POST', { name }), ADMIN_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  /** Записать файл в workspace проекта (`POST /fs/write`). */
  const writeFile = (
    token: string,
    projectId: string,
    path: string,
    content: string,
  ): Promise<Response> => req('/api/v2/fs/write', jsonInit('POST', { project_id: projectId, path, content }), token);

  const errCode = async (res: Response): Promise<string> =>
    ((await res.json()) as { error: { code: string } }).error.code;

  /** Multipart-загрузка в проект (форма, которую шлёт UI). */
  const upload = (
    token: string,
    projectId: string,
    fileName: string,
    content: string,
  ): Promise<Response> => {
    const fd = new FormData();
    fd.set('project_id', projectId);
    fd.set('path', 'uploads');
    fd.set('file', new File([content], fileName, { type: 'text/plain' }));
    return req('/api/v2/fs/upload', { method: 'POST', body: fd }, token);
  };

  // -------------------------------------------------------------------------
  // 1. service-key `allowedProjects:[p1]` с ролью ADMIN — чужой проект закрыт
  // -------------------------------------------------------------------------

  it('ФС чужого проекта: список/чтение/запись/upload/raw/delete/mkdir/move → 403 PROJECT_FORBIDDEN', async () => {
    const key = await createServiceKey({
      label: 'svc-fs-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const foreign = foreignProject;

    const cases: Array<{ name: string; path: string; init: RequestInit }> = [
      { name: 'GET list', path: `/api/v2/fs?project_id=${foreign}`, init: {} },
      {
        name: 'GET read',
        path: `/api/v2/fs/read?project_id=${foreign}&path=note.txt`,
        init: {},
      },
      {
        name: 'GET download',
        path: `/api/v2/fs/download?project_id=${foreign}&path=note.txt`,
        init: {},
      },
      { name: 'GET raw', path: `/api/v2/fs/raw?project_id=${foreign}&path=note.txt`, init: {} },
      // ФС-поиск и пакетная проверка путей (`fs-search`): тот же контур — чужой проект закрыт.
      { name: 'GET search', path: `/api/v2/fs/search?project_id=${foreign}&q=note`, init: {} },
      {
        name: 'GET stat',
        path: `/api/v2/fs/stat?project_id=${foreign}&path=note.txt`,
        init: {},
      },
      {
        name: 'POST write',
        path: '/api/v2/fs/write',
        init: jsonInit('POST', { project_id: foreign, path: 'evil.txt', content: 'owned' }),
      },
      {
        name: 'POST mkdir',
        path: '/api/v2/fs/mkdir',
        init: jsonInit('POST', { project_id: foreign, path: 'evil-dir' }),
      },
      {
        name: 'DELETE file',
        path: `/api/v2/fs?project_id=${foreign}&path=note.txt`,
        init: { method: 'DELETE' },
      },
      {
        name: 'POST move (цель вне проекции)',
        path: '/api/v2/fs/move',
        init: jsonInit('POST', {
          project_id: allowedProject,
          targetProjectId: foreign,
          sourcePath: 'note.txt',
          targetPath: 'stolen.txt',
        }),
      },
    ];

    for (const { name, path, init } of cases) {
      const res = await req(path, init, key);
      expect(res.status, `service-key ${name}`).toBe(403);
      expect(await errCode(res), `service-key ${name}`).toBe('PROJECT_FORBIDDEN');
    }

    // Чужой файл не изменён и не выдан в тексте отказа.
    const denied = await req(`/api/v2/fs/read?project_id=${foreign}&path=note.txt`, {}, key);
    expect(await denied.text()).not.toContain('foreign-content');

    // Загрузка в чужой проект — тоже до записи на диск.
    const up = await upload(key, foreign, 'intruder.txt', 'owned');
    expect(up.status).toBe(403);
    expect(await errCode(up)).toBe('PROJECT_FORBIDDEN');

    // Файлы чужого проекта на месте (ADMIN видит их как обычно).
    const foreignFile = await req(
      `/api/v2/fs/read?project_id=${foreign}&path=note.txt`,
      {},
      ADMIN_KEY,
    );
    expect(foreignFile.status).toBe(200);
    expect(((await foreignFile.json()) as { content: string }).content).toBe('foreign-content');
  });

  it('git чужого проекта: status/log/commit/diff/scan/init → 403 PROJECT_FORBIDDEN', async () => {
    const key = await createServiceKey({
      label: 'svc-git-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const foreign = foreignProject;

    const cases: Array<{ name: string; path: string; init: RequestInit }> = [
      { name: 'GET status', path: `/api/v2/git/status?project_id=${foreign}`, init: {} },
      { name: 'GET log', path: `/api/v2/git/log?project_id=${foreign}`, init: {} },
      { name: 'GET commit', path: `/api/v2/git/commit?project_id=${foreign}&hash=abc`, init: {} },
      {
        name: 'GET diff',
        path: `/api/v2/git/diff?project_id=${foreign}&repo_path=app`,
        init: {},
      },
      {
        // Тело git-роутов адресует проект полем `projectId` (не `project_id`).
        name: 'POST scan (проект из тела)',
        path: '/api/v2/git/scan',
        init: jsonInit('POST', { projectId: foreign }),
      },
      {
        name: 'POST repos/init (проект из тела)',
        path: '/api/v2/git/repos/init',
        init: jsonInit('POST', { projectId: foreign, path: 'app' }),
      },
      {
        name: 'POST repos/register (проект из тела)',
        path: '/api/v2/git/repos/register',
        init: jsonInit('POST', { projectId: foreign, path: 'app' }),
      },
    ];

    for (const { name, path, init } of cases) {
      const res = await req(path, init, key);
      expect(res.status, `service-key ${name}`).toBe(403);
      expect(await errCode(res), `service-key ${name}`).toBe('PROJECT_FORBIDDEN');
    }
  });

  it('терминалы чужого проекта: open/list → 403 PROJECT_FORBIDDEN; список не показывает чужие PTY', async () => {
    const key = await createServiceKey({
      label: 'svc-term-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });

    const open = await req('/api/v2/terminals', jsonInit('POST', { project_id: foreignProject }), key);
    expect(open.status).toBe(403);
    expect(await errCode(open)).toBe('PROJECT_FORBIDDEN');

    const list = await req(`/api/v2/terminals?project_id=${foreignProject}`, {}, key);
    expect(list.status).toBe(403);
    expect(await errCode(list)).toBe('PROJECT_FORBIDDEN');

    // Без явного фильтра список ограничен проекцией: чужих терминалов нет.
    const all = await req('/api/v2/terminals', {}, key);
    expect(all.status).toBe(200);
    const dto = (await all.json()) as { terminals: Array<{ project_id: string }> };
    expect(dto.terminals.filter((t) => t.project_id === foreignProject)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. тот же ключ — свой проект работает
  // -------------------------------------------------------------------------

  it('service-key allowedProjects:[p1]: ФС, git и терминалы своего проекта доступны', async () => {
    const key = await createServiceKey({
      label: 'svc-p1-ok',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });

    const list = await req(`/api/v2/fs?project_id=${allowedProject}`, {}, key);
    expect(list.status, 'fs list p1').toBe(200);
    const read = await req(
      `/api/v2/fs/read?project_id=${allowedProject}&path=note.txt`,
      {},
      key,
    );
    expect(read.status, 'fs read p1').toBe(200);
    expect(((await read.json()) as { content: string }).content).toBe('allowed-content');
    expect((await writeFile(key, allowedProject, 'by-key.txt', 'key-write')).status).toBe(200);
    expect((await upload(key, allowedProject, 'by-key-upload.txt', 'key-upload')).status).toBe(201);

    // ФС-поиск/stat (`fs-search`): свой проект доступен тем же ключом.
    const fsSearch = await req(`/api/v2/fs/search?project_id=${allowedProject}&q=note`, {}, key);
    expect(fsSearch.status, 'fs search p1').toBe(200);
    const fsStat = await req(
      `/api/v2/fs/stat?project_id=${allowedProject}&path=note.txt`,
      {},
      key,
    );
    expect(fsStat.status, 'fs stat p1').toBe(200);

    const status = await req(`/api/v2/git/status?project_id=${allowedProject}`, {}, key);
    expect(status.status, 'git status p1').toBe(200);
    // `scan` — второй read-эндпоинт с проектом из тела (реестр пока пуст).
    const scan = await req('/api/v2/git/scan', jsonInit('POST', { projectId: allowedProject }), key);
    expect(scan.status, 'git scan p1').toBe(200);

    const terminals = await req(`/api/v2/terminals?project_id=${allowedProject}`, {}, key);
    expect(terminals.status, 'terminals list p1').toBe(200);

    // Открытие PTY: проекция пропускает (RBAC ключа — ADMIN). Ответ 201 —
    // терминал поднят; 503 — в среде нет PTY (`TERMINAL_UNAVAILABLE`), но это
    // не отказ доступа: кода `PROJECT_FORBIDDEN` быть не может.
    const open = await req('/api/v2/terminals', jsonInit('POST', { project_id: allowedProject }), key);
    expect([201, 503], `terminals open p1 (${open.status})`).toContain(open.status);
    if (open.status === 503) expect(await errCode(open)).toBe('TERMINAL_UNAVAILABLE');
  });

  // -------------------------------------------------------------------------
  // 3. интерактивные креды не сужены
  // -------------------------------------------------------------------------

  it('интерактивный ADMIN на чужом проекте — по-прежнему 200 (сквозной доступ не сужаем)', async () => {
    expect((await req(`/api/v2/fs?project_id=${foreignProject}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(
      `/api/v2/fs/read?project_id=${foreignProject}&path=note.txt`,
      {},
      ADMIN_KEY,
    )).status).toBe(200);
    expect((await writeFile(ADMIN_KEY, foreignProject, 'admin.txt', 'ok')).status).toBe(200);
    expect((await req(`/api/v2/git/status?project_id=${foreignProject}`, {}, ADMIN_KEY)).status)
      .toBe(200);
    expect((await req(`/api/v2/terminals?project_id=${foreignProject}`, {}, ADMIN_KEY)).status)
      .toBe(200);
  });

  it('EDITOR своего проекта проходит, посторонний USER — 403 FORBIDDEN (не проекция)', async () => {
    // p1: `user-key-456` (`developer`) — участник с ролью `editor`.
    expect((await req(`/api/v2/fs?project_id=${allowedProject}`, {}, USER_KEY)).status).toBe(200);
    expect((await req(
      `/api/v2/fs/read?project_id=${allowedProject}&path=note.txt`,
      {},
      USER_KEY,
    )).status).toBe(200);
    expect((await writeFile(USER_KEY, allowedProject, 'editor.txt', 'ok')).status).toBe(200);
    expect((await req(`/api/v2/git/status?project_id=${allowedProject}`, {}, USER_KEY)).status)
      .toBe(200);
    expect((await req(`/api/v2/terminals?project_id=${allowedProject}`, {}, USER_KEY)).status)
      .toBe(200);

    // p2: посторонний — ролевой отказ (`FORBIDDEN`), проекция тут ни при чём.
    const fsRes = await req(`/api/v2/fs?project_id=${foreignProject}`, {}, USER_KEY);
    expect(fsRes.status).toBe(403);
    expect(await errCode(fsRes)).toBe('FORBIDDEN');
    const gitRes = await req(`/api/v2/git/status?project_id=${foreignProject}`, {}, USER_KEY);
    expect(gitRes.status).toBe(403);
    expect(await errCode(gitRes)).toBe('FORBIDDEN');
    const termRes = await req('/api/v2/terminals', jsonInit('POST', { project_id: foreignProject }), USER_KEY);
    expect(termRes.status).toBe(403);
    expect(await errCode(termRes)).toBe('FORBIDDEN');
  });

  // -------------------------------------------------------------------------
  // 4. ключ без allowedProjects — поведение прежнее (проекция no-op)
  // -------------------------------------------------------------------------

  it('service-key без allowedProjects: чужой проект доступен (проекция — no-op)', async () => {
    const key = await createServiceKey({
      label: 'svc-all',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
    });

    expect((await req(`/api/v2/fs?project_id=${foreignProject}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/git/status?project_id=${foreignProject}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/terminals?project_id=${foreignProject}`, {}, key)).status).toBe(200);
  });
});
