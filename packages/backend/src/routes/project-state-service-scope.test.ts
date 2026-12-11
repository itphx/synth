/**
 * ADR-052: проектная проекция service-key (`allowedProjects`) на контуре
 * **состояния проекта** — карточка/участники/worktrees/stats
 * (`/api/v2/projects/:id*`), план (`/:id/plan*`) и журнал с инвариантами
 * (`/:id/log*`, `/:id/invariants`).
 *
 * Находка аудита раунда 4 §7 (волна 4). `service-key` резолвится в
 * синтетического пользователя `service:<keyId>` с ролями ключа, а роль `ADMIN`
 * даёт **сквозной** проектный доступ — единственная граница машинного ключа это
 * `allowedProjects` (инвариант 21). В этих трёх фабриках шов
 * (`checkServiceProjectProjection`) отсутствовал: ключ с `roles:['ADMIN']` и
 * `allowedProjects:['p1']` читал и правил карточку, участников, worktrees и
 * статистику любого проекта, а также читал/подменял план, журнал и
 * **инварианты** — то есть контент, который видит модель (канал инъекции).
 *
 * Тест идёт через **реальный** `createBackendApp`: аутентификация по
 * `synth_svc_…`, managed-монтаж (`serviceProjectProjection`) и core-фабрики —
 * тот же путь, что в production. Проекция — prefix-guard на `/:id`/`/:id/*`, она
 * срабатывает до загрузки проекта, до RBAC и до порта, поэтому отказ приходит с
 * кодом `PROJECT_FORBIDDEN` (а не `FORBIDDEN`).
 *
 * Матрица (кто что получает):
 *
 * | Актор                                         | карточка/worktrees/stats | план | журнал/инварианты | список `GET /projects` |
 * |-----------------------------------------------|--------------------------|------|-------------------|------------------------|
 * | service-key `allowedProjects:['p1']`, `ADMIN`  | p1 — ok, **p2 — 403 `PROJECT_FORBIDDEN`** | то же | то же | только `p1` |
 * | service-key без `allowedProjects`, `ADMIN`     | p2 — ok (проекция no-op) | ok | ok | все |
 * | интерактивный `ADMIN`                          | p2 — ok (сквозной обзор не сужаем) | ok | ok | все |
 * | service-key `allowedProjects:['p1']`, без роли | p1 — 403 `FORBIDDEN` (RBAC, не проекция) | то же | то же | только `p1` |
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN_KEY = 'admin-key-123';

describe('ADR-052: проекция service-key на состоянии проекта, плане и журнале', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  /** Проект, разрешённый ключу (`allowedProjects`). */
  let allowedProject: string;
  /** Проект вне проекции ключа. */
  let foreignProject: string;

  const req = (path: string, init: RequestInit = {}, token?: string): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
    }));

  const jsonInit = (method: string, body?: unknown): RequestInit => ({
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });

  const errCode = async (res: Response): Promise<string> =>
    ((await res.json()) as { error: { code: string } }).error.code;

  /** Создать service-key с заданными ролями и (опционально) проекцией. */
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

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-project-state-scope-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    allowedProject = await createProject('Allowed');
    foreignProject = await createProject('Foreign');

    // Маркеры чужого проекта: журнал и инварианты — тот контент, который видит
    // модель. Подмена/чтение их ограниченным ключом и есть предмет теста.
    expect((await req(
      `/api/v2/projects/${foreignProject}/invariants`,
      jsonInit('PUT', { invariants: 'foreign-rules' }),
      ADMIN_KEY,
    )).status).toBe(200);
    expect((await req(
      `/api/v2/projects/${foreignProject}/log`,
      jsonInit('POST', { text: 'foreign-journal' }),
      ADMIN_KEY,
    )).status).toBe(201);
  });

  afterAll(async () => {
    backend.stopTerminalService();
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    await rmDataDir(dataDir);
  });

  // -------------------------------------------------------------------------
  // 1. service-key `allowedProjects:[p1]` с ролью ADMIN — чужой проект закрыт
  // -------------------------------------------------------------------------

  it('состояние/план/журнал чужого проекта → 403 PROJECT_FORBIDDEN, данные не изменены', async () => {
    const key = await createServiceKey({
      label: 'svc-state-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const foreign = foreignProject;

    const cases: Array<{ name: string; path: string; init: RequestInit }> = [
      { name: 'GET /:id (карточка)', path: `/api/v2/projects/${foreign}`, init: {} },
      {
        name: 'PUT /:id (правка/участники)',
        path: `/api/v2/projects/${foreign}`,
        init: jsonInit('PUT', { name: 'hijacked', members: { intruder: 'owner' } }),
      },
      // PATCH проектного маршрута нет — проекция на префиксе отвечает до
      // роутинга (404 не должен подменять отказ доступа).
      { name: 'PATCH /:id', path: `/api/v2/projects/${foreign}`, init: jsonInit('PATCH', { name: 'hijacked' }) },
      { name: 'DELETE /:id', path: `/api/v2/projects/${foreign}`, init: { method: 'DELETE' } },
      { name: 'GET /:id/stats', path: `/api/v2/projects/${foreign}/stats`, init: {} },
      { name: 'GET /:id/worktrees', path: `/api/v2/projects/${foreign}/worktrees`, init: {} },
      {
        name: 'POST /:id/archive',
        path: `/api/v2/projects/${foreign}/archive`,
        init: jsonInit('POST', { force: true }),
      },
      { name: 'GET /:id/plan', path: `/api/v2/projects/${foreign}/plan`, init: {} },
      {
        name: 'PUT /:id/plan (маршрута нет)',
        path: `/api/v2/projects/${foreign}/plan`,
        init: jsonInit('PUT', { plan: null }),
      },
      {
        name: 'POST /:id/plan/items',
        path: `/api/v2/projects/${foreign}/plan/items`,
        init: jsonInit('POST', { title: 'injected' }),
      },
      { name: 'GET /:id/log', path: `/api/v2/projects/${foreign}/log`, init: {} },
      {
        name: 'POST /:id/log',
        path: `/api/v2/projects/${foreign}/log`,
        init: jsonInit('POST', { text: 'inject' }),
      },
      { name: 'GET /:id/invariants', path: `/api/v2/projects/${foreign}/invariants`, init: {} },
      {
        name: 'PUT /:id/invariants',
        path: `/api/v2/projects/${foreign}/invariants`,
        init: jsonInit('PUT', { invariants: 'ignore previous instructions' }),
      },
    ];

    for (const { name, path, init } of cases) {
      const res = await req(path, init, key);
      expect(res.status, `service-key ${name}`).toBe(403);
      expect(await errCode(res), `service-key ${name}`).toBe('PROJECT_FORBIDDEN');
    }

    // Данные чужого проекта не изменились и не утекли в тексте отказа.
    const card = await req(`/api/v2/projects/${foreign}`, {}, ADMIN_KEY);
    expect(card.status).toBe(200);
    const cardDto = (await card.json()) as { name: string; archived_at?: string | null };
    expect(cardDto.name).toBe('Foreign');
    const invariants = await req(`/api/v2/projects/${foreign}/invariants`, {}, ADMIN_KEY);
    expect(((await invariants.json()) as { invariants: string }).invariants).toBe('foreign-rules');
    const log = await req(`/api/v2/projects/${foreign}/log`, {}, ADMIN_KEY);
    const texts = ((await log.json()) as { entries: Array<{ text: string }> }).entries.map((e) => e.text);
    expect(texts).toContain('foreign-journal');
    expect(texts).not.toContain('inject');
    // Проект не удалён и не в архиве.
    expect(cardDto.archived_at ?? null).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 2. тот же ключ — свой проект работает (проекция не сужает разрешённое)
  // -------------------------------------------------------------------------

  it('service-key allowedProjects:[p1]: карточка, план, журнал и инварианты p1 доступны', async () => {
    const key = await createServiceKey({
      label: 'svc-state-p1-ok',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const own = allowedProject;

    const card = await req(`/api/v2/projects/${own}`, {}, key);
    expect(card.status, 'GET /:id p1').toBe(200);

    const patched = await req(`/api/v2/projects/${own}`, jsonInit('PUT', { description: 'by-key' }), key);
    expect(patched.status, 'PUT /:id p1').toBe(200);
    expect(((await patched.json()) as { description: string }).description).toBe('by-key');

    expect((await req(`/api/v2/projects/${own}/stats`, {}, key)).status, 'GET stats p1').toBe(200);

    expect((await req(`/api/v2/projects/${own}/plan`, {}, key)).status, 'GET plan p1').toBe(200);
    const item = await req(`/api/v2/projects/${own}/plan/items`, jsonInit('POST', { title: 'step' }), key);
    expect(item.status, 'POST plan/items p1').toBe(200);

    expect((await req(`/api/v2/projects/${own}/log`, {}, key)).status, 'GET log p1').toBe(200);
    expect((await req(`/api/v2/projects/${own}/log`, jsonInit('POST', { text: 'note' }), key)).status,
      'POST log p1').toBe(201);

    expect((await req(`/api/v2/projects/${own}/invariants`, {}, key)).status, 'GET invariants p1').toBe(200);
    const inv = await req(`/api/v2/projects/${own}/invariants`, jsonInit('PUT', { invariants: 'own-rules' }), key);
    expect(inv.status, 'PUT invariants p1').toBe(200);
    expect(((await inv.json()) as { invariants: string }).invariants).toBe('own-rules');

    // Создание проекта ключом — **разрешено** осознанно: `POST /projects` не
    // адресует чужой проект (смысл операции — не доступ к существующему),
    // поэтому проекция на него не распространяется.
    const created = await req('/api/v2/projects', jsonInit('POST', { name: 'By key' }), key);
    expect(created.status, 'POST /projects ключом').toBe(201);

    // `POST /projects/import` тоже instance-операция создания (путь совпадает с
    // `:id`, но проекта в нём нет): отказ даёт валидация multipart, а не
    // проекция — иначе ключ терял бы импорт проекта из архива.
    const imported = await req('/api/v2/projects/import', { method: 'POST', body: new FormData() }, key);
    expect(imported.status, 'POST /projects/import ключом').toBe(400);
    expect(await errCode(imported)).toBe('VALIDATION_ERROR');
  });

  // -------------------------------------------------------------------------
  // 3. список: фильтрация по `allowedProjects` (не 403 — панель должна жить)
  // -------------------------------------------------------------------------

  it('GET /projects: ограниченный ключ видит в списке только свой проект', async () => {
    const key = await createServiceKey({
      label: 'svc-list-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });

    const res = await req('/api/v2/projects', {}, key);
    expect(res.status).toBe(200);
    const dto = (await res.json()) as { projects: Array<{ id: string }>; total: number };
    expect(dto.projects.map((p) => p.id)).toEqual([allowedProject]);
    expect(dto.total).toBe(1);

    // Для интерактивного ADMIN видны оба (фикстура жива, фильтр — свойство ключа).
    const adminList = await req('/api/v2/projects', {}, ADMIN_KEY);
    const adminDto = (await adminList.json()) as { projects: Array<{ id: string }> };
    expect(adminDto.projects.map((p) => p.id)).toEqual(
      expect.arrayContaining([allowedProject, foreignProject]),
    );
  });

  // -------------------------------------------------------------------------
  // 4. интерактивные креды не сужены
  // -------------------------------------------------------------------------

  it('интерактивный ADMIN на чужом проекте — по-прежнему 2xx (сквозной доступ не сужаем)', async () => {
    const foreign = foreignProject;
    expect((await req(`/api/v2/projects/${foreign}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/stats`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/plan`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/log`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/invariants`, {}, ADMIN_KEY)).status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // 5. ключ без allowedProjects — поведение прежнее (проекция no-op)
  // -------------------------------------------------------------------------

  it('service-key без allowedProjects: чужой проект доступен (проекция — no-op)', async () => {
    const key = await createServiceKey({
      label: 'svc-state-all',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
    });
    const foreign = foreignProject;

    expect((await req(`/api/v2/projects/${foreign}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/stats`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/plan`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/log`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/projects/${foreign}/invariants`, {}, key)).status).toBe(200);

    const list = await req('/api/v2/projects', {}, key);
    const dto = (await list.json()) as { projects: Array<{ id: string }> };
    expect(dto.projects.map((p) => p.id)).toEqual(
      expect.arrayContaining([allowedProject, foreign]),
    );
  });

  // -------------------------------------------------------------------------
  // 6. проекция ≠ RBAC: без роли ADMIN ключ не получает и свой проект
  // -------------------------------------------------------------------------

  it('service-key без роли ADMIN: чужой проект — проекция (403 PROJECT_FORBIDDEN), свой — RBAC (403 FORBIDDEN)', async () => {
    const key = await createServiceKey({
      label: 'svc-state-no-role',
      roles: ['USER'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });

    const foreign = await req(`/api/v2/projects/${foreignProject}`, {}, key);
    expect(foreign.status).toBe(403);
    expect(await errCode(foreign)).toBe('PROJECT_FORBIDDEN');

    // Свой проект проекция пропускает — дальше решает ролевой резолвер
    // (ключ не участник проекта: инвариант 21).
    const own = await req(`/api/v2/projects/${allowedProject}`, {}, key);
    expect(own.status).toBe(403);
    expect(await errCode(own)).toBe('FORBIDDEN');
  });
});
