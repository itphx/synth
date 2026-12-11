/**
 * ADR-052: проектная проекция service-key (`allowedProjects`) на контурах
 * **экспорта/переноса проекта** (`/api/v2/projects/:id/export`, `/:id/publish*`,
 * `/:id/fork-local`) и **реестра MCP** (`/api/v2/mcp/registry*`, `/api/v2/mcp/servers*`).
 *
 * Находка аудита раунда 4 §7 (волна 2). `service-key` резолвится в
 * синтетического пользователя `service:<keyId>` с ролями ключа, а роли
 * `ADMIN`/`LEAD` дают **сквозной** проектный доступ — значит для машинного ключа
 * единственная граница это `allowedProjects`. В этих контурах проект адресовался
 * (`:id`, `projectId` в теле), но проверялся только RBAC
 * (`canRead`/`canEdit`/`canReadProject`/`canEditProject`): ключ с
 * `roles:['ADMIN']` и `allowedProjects:['p1']` выгружал архив чужого проекта
 * (`GET /projects/:id/export`), публиковал его на другой инстанс
 * (`POST /projects/:id/publish`, `/:id/fork-local`) и заводил MCP-записи в чужом
 * проекте (менял его MCP-скоуп).
 *
 * Тест идёт через **реальный** `createBackendApp`: аутентификация по
 * `synth_svc_…`, managed-монтаж (i18n-обёртка `serviceProjectProjection`) и
 * core-фабрики — тот же путь, что в production. Проекция применяется до RBAC и
 * до порта, поэтому отказ приходит с кодом `PROJECT_FORBIDDEN` (а не `FORBIDDEN`).
 *
 * `publish`/`fork-local` — standalone-контур (managed их не монтирует): здесь та
 * же production-фабрика `createProjectTransferRoutes` монтируется на тот же
 * реальный app, поэтому проверяется именно шов проекции, а не наличие маршрута.
 *
 * Матрица (кто что получает):
 *
 * | Актор                                         | export | publish/fork | MCP (project) | MCP (instance) |
 * |-----------------------------------------------|--------|--------------|---------------|----------------|
 * | service-key `allowedProjects:['p1']`, `ADMIN`  | p1 — 200, **p2 — 403 `PROJECT_FORBIDDEN`** | p1 — доходит до гибрида, **p2 — 403** | p1 — 201, **p2 — 403** | **403** (fail-closed) |
 * | service-key без `allowedProjects`, `ADMIN`     | p2 — 200 | p2 — доходит до гибрида | p2 — 201 | p2 — как раньше |
 * | интерактивный `ADMIN`                          | p2 — 200 | p2 — доходит до гибрида | p2 — 201 | — |
 * | интерактивный `USER` (не участник)             | p2 — 403 `FORBIDDEN` | — | — | — |
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProjectTransferRoutes } from '@itphx/synth-core';
import type { AuthKit as CoreAuthKit } from '@itphx/synth-core';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN_KEY = 'admin-key-123';
const USER_KEY = 'user-key-456';

/** Публичный адрес MCP-сервера: политика по умолчанию режет только приватные CIDR. */
const PUBLIC_MCP_URL = 'http://93.184.216.34/mcp';

describe('ADR-052: проекция service-key на переносе проекта и реестре MCP', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  /** Проект, разрешённый ключу (`allowedProjects`). */
  let allowedProject: string;
  /** Проект вне проекции ключа. */
  let foreignProject: string;
  /** Проектная MCP-запись чужого проекта (её правит/удаляет ключ в негативных кейсах). */
  let foreignEntryId: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-transfer-mcp-scope-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    // `publish`/`fork-local` живут только в standalone-монтаже: монтируем ту же
    // production-фабрику на реальный app (аутентификация и service-key — общие).
    // Managed-auth асинхронный (`getCurrentUser` → Promise), core-тип ждёт
    // синхронный; фабрика делает `await Promise.resolve(...)`, поэтому на
    // рантайме совместимо.
    backend.app.route('/api/v2/projects', createProjectTransferRoutes(
      backend.auth as unknown as CoreAuthKit,
      backend.projectStore,
      backend.sessionManager,
      backend.config.workspacesRoot,
      backend.dataDir,
      // Гибрид не подключён: пройденная проекция упирается в 502 `REMOTE_UNAVAILABLE`.
      () => null,
      backend.eventBus,
    ));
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

  /** MCP-запись проекта (`POST /mcp/registry`, `origin:'project'`). */
  const createProjectEntry = (
    token: string,
    projectId: string,
    name: string,
  ): Promise<Response> => req('/api/v2/mcp/registry', jsonInit('POST', {
    name,
    // Публичный адрес: сетевая политика (deny приватных CIDR) запись пропускает.
    config: { type: 'sse', url: PUBLIC_MCP_URL },
    origin: 'project',
    projectId,
  }), token);

  const errCode = async (res: Response): Promise<string> =>
    ((await res.json()) as { error: { code: string } }).error.code;

  beforeAll(async () => {
    allowedProject = await createProject('Allowed');
    foreignProject = await createProject('Foreign');
    // Чужая проектная MCP-запись: нужна для матрицы `PUT/DELETE /registry/:id`.
    const created = await createProjectEntry(ADMIN_KEY, foreignProject, 'foreign-mcp');
    expect(created.status).toBe(201);
    foreignEntryId = ((await created.json()) as { id: string }).id;
  });

  // -------------------------------------------------------------------------
  // 1. service-key `allowedProjects:[p1]` с ролью ADMIN — чужой проект закрыт
  // -------------------------------------------------------------------------

  it('экспорт чужого проекта: GET /projects/:id/export → 403 PROJECT_FORBIDDEN', async () => {
    const key = await createServiceKey({
      label: 'svc-portable-p1',
      roles: ['ADMIN'],
      scopes: ['addons:install'],
      allowedProjects: [allowedProject],
    });

    const foreign = await req(`/api/v2/projects/${foreignProject}/export`, {}, key);
    expect(foreign.status, 'export чужого проекта').toBe(403);
    expect(await errCode(foreign)).toBe('PROJECT_FORBIDDEN');

    // Свой проект — тот же путь отвечает архивом (проекция не сужает участника).
    const own = await req(`/api/v2/projects/${allowedProject}/export`, {}, key);
    expect(own.status, 'export своего проекта').toBe(200);
    expect(own.headers.get('content-type')).toBe('application/gzip');
    // Тело дочитываем: за стримом стоит временный файл, который удаляется в `finally`.
    expect((await own.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it('перенос чужого проекта: publish, publish/progress, fork-local → 403 PROJECT_FORBIDDEN', async () => {
    const key = await createServiceKey({
      label: 'svc-transfer-p1',
      roles: ['ADMIN'],
      scopes: ['addons:install'],
      allowedProjects: [allowedProject],
    });

    const publish = await req(`/api/v2/projects/${foreignProject}/publish`, jsonInit('POST', {}), key);
    expect(publish.status, 'publish чужого проекта').toBe(403);
    expect(await errCode(publish)).toBe('PROJECT_FORBIDDEN');

    const progress = await req(`/api/v2/projects/${foreignProject}/publish/progress`, {}, key);
    expect(progress.status, 'progress чужого проекта').toBe(403);
    expect(await errCode(progress)).toBe('PROJECT_FORBIDDEN');

    // Удалённый проект ключу не принадлежит: отказ проекции (403), а не «нет гибрида» (502).
    const fork = await req(
      `/api/v2/projects/remote:${foreignProject}/fork-local`,
      jsonInit('POST', {}),
      key,
    );
    expect(fork.status, 'fork-local чужого проекта').toBe(403);
    expect(await errCode(fork)).toBe('PROJECT_FORBIDDEN');

    // Свой проект проекцию проходит и упирается в отсутствие гибрида — то есть
    // отказ уже не проекционный.
    const ownProgress = await req(`/api/v2/projects/${allowedProject}/publish/progress`, {}, key);
    expect(ownProgress.status, 'progress своего проекта').toBe(200);
    const ownPublish = await req(`/api/v2/projects/${allowedProject}/publish`, jsonInit('POST', {}), key);
    expect(ownPublish.status, 'publish своего проекта').toBe(502);
    expect(await errCode(ownPublish)).toBe('REMOTE_UNAVAILABLE');
  });

  it('MCP-запись чужого проекта: POST /mcp/registry и PUT/DELETE /registry/:id → 403 PROJECT_FORBIDDEN', async () => {
    const key = await createServiceKey({
      label: 'svc-mcp-p1',
      roles: ['ADMIN'],
      scopes: ['addons:install'],
      allowedProjects: [allowedProject],
    });

    // Создание записи в чужом проекте — до записи в реестр.
    const created = await createProjectEntry(key, foreignProject, 'intruder-mcp');
    expect(created.status, 'create в чужом проекте').toBe(403);
    expect(await errCode(created)).toBe('PROJECT_FORBIDDEN');

    // Правка/удаление уже существующей чужой записи — проекция по адресу записи.
    const put = await req(`/api/v2/mcp/registry/${foreignEntryId}`, jsonInit('PUT', {
      config: { type: 'sse', url: PUBLIC_MCP_URL },
    }), key);
    expect(put.status, 'update чужой записи').toBe(403);
    expect(await errCode(put)).toBe('PROJECT_FORBIDDEN');

    const del = await req(`/api/v2/mcp/registry/${foreignEntryId}`, { method: 'DELETE' }, key);
    expect(del.status, 'delete чужой записи').toBe(403);
    expect(await errCode(del)).toBe('PROJECT_FORBIDDEN');

    // Реестр не тронут: чужая запись на месте и видна ADMIN'у.
    const list = await req('/api/v2/mcp/registry', {}, ADMIN_KEY);
    expect(list.status).toBe(200);
    const entries = ((await list.json()) as { entries: Array<{ id: string; name: string }> }).entries;
    expect(entries.find((entry) => entry.id === foreignEntryId)?.name).toBe('foreign-mcp');

    // Свой проект — запись создаётся.
    const own = await createProjectEntry(key, allowedProject, 'own-mcp');
    expect(own.status, 'create в своём проекте').toBe(201);
  });

  it('MCP instance-скоуп у ограниченного ключа — fail-closed (403)', async () => {
    const key = await createServiceKey({
      label: 'svc-mcp-instance',
      roles: ['ADMIN'],
      scopes: ['addons:install'],
      allowedProjects: [allowedProject],
    });

    // Без `origin`/`projectId` запись инстанса доступна всем проектам — ключ,
    // ограниченный своим проектом, её не заводит (как instance-операции vault).
    const registry = await req('/api/v2/mcp/registry', jsonInit('POST', {
      name: 'instance-mcp',
      config: { type: 'sse', url: PUBLIC_MCP_URL },
    }), key);
    expect(registry.status, 'instance-запись через /registry').toBe(403);
    expect(await errCode(registry)).toBe('PROJECT_FORBIDDEN');

    const legacy = await req('/api/v2/mcp/servers', jsonInit('POST', {
      name: 'instance-mcp-legacy',
      config: { type: 'sse', url: PUBLIC_MCP_URL },
    }), key);
    expect(legacy.status, 'instance-запись через /servers').toBe(403);
    expect(await errCode(legacy)).toBe('PROJECT_FORBIDDEN');

    // Видимость: чужие проектные записи и instance-записи ключу не показываются.
    const visible = await req('/api/v2/mcp/registry', {}, key);
    expect(visible.status).toBe(200);
    const entries = ((await visible.json()) as { entries: Array<{ name: string }> }).entries;
    expect(entries.map((entry) => entry.name)).not.toContain('foreign-mcp');
  });

  // -------------------------------------------------------------------------
  // 2. интерактивные креды не сужены
  // -------------------------------------------------------------------------

  it('интерактивный ADMIN на чужом проекте — экспорт и MCP-запись по-прежнему работают', async () => {
    const exported = await req(`/api/v2/projects/${foreignProject}/export`, {}, ADMIN_KEY);
    expect(exported.status, 'export чужого проекта ADMIN').toBe(200);
    expect((await exported.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const entry = await createProjectEntry(ADMIN_KEY, foreignProject, 'admin-mcp');
    expect(entry.status, 'MCP-запись в чужом проекте ADMIN').toBe(201);

    const publish = await req(`/api/v2/projects/${foreignProject}/publish`, jsonInit('POST', {}), ADMIN_KEY);
    expect(publish.status, 'publish чужого проекта ADMIN').toBe(502);
    expect(await errCode(publish)).toBe('REMOTE_UNAVAILABLE');
  });

  it('посторонний USER: экспорт чужого проекта — 403 FORBIDDEN (RBAC, не проекция)', async () => {
    const res = await req(`/api/v2/projects/${foreignProject}/export`, {}, USER_KEY);
    expect(res.status).toBe(403);
    expect(await errCode(res)).toBe('FORBIDDEN');
  });

  // -------------------------------------------------------------------------
  // 3. ключ без allowedProjects — поведение прежнее (проекция no-op)
  // -------------------------------------------------------------------------

  it('service-key без allowedProjects: чужой проект доступен (проекция — no-op)', async () => {
    const key = await createServiceKey({
      label: 'svc-all',
      roles: ['ADMIN'],
      scopes: ['addons:install'],
    });

    const exported = await req(`/api/v2/projects/${foreignProject}/export`, {}, key);
    expect(exported.status, 'export без проекции').toBe(200);
    expect((await exported.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const entry = await createProjectEntry(key, foreignProject, 'unrestricted-mcp');
    expect(entry.status, 'MCP-запись без проекции').toBe(201);

    // Instance-запись ключу без проекции доступна (политика инстанса).
    const instance = await req('/api/v2/mcp/registry', jsonInit('POST', {
      name: 'unrestricted-instance-mcp',
      config: { type: 'sse', url: PUBLIC_MCP_URL },
    }), key);
    expect(instance.status, 'instance-запись без проекции').toBe(201);

    const publish = await req(`/api/v2/projects/${foreignProject}/publish`, jsonInit('POST', {}), key);
    expect(publish.status, 'publish без проекции').toBe(502);
    expect(await errCode(publish)).toBe('REMOTE_UNAVAILABLE');
  });
});
