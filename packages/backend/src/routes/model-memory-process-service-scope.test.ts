/**
 * ADR-052: проектная проекция service-key (`allowedProjects`) на каталоге
 * моделей и группах, бюджетах, памяти и фоновых прогонах — **волна 5**, последняя
 * часть класса «роут адресует проект, а проекции нет».
 *
 * Находка (аудит раунда 4 §7): `service-key` резолвится в синтетического
 * пользователя `service:<keyId>` с ролями ключа, а роль `ADMIN` даёт **сквозной**
 * проектный доступ — единственная граница машинного ключа это `allowedProjects`
 * (инвариант 21). В этих пяти фабриках шва не было:
 *
 * - `GET /models?project_id=p2` — проектная политика моделей чужого проекта;
 * - `GET /model-groups?project_id=p2` — то же по группам-балансирам;
 * - `GET /settings/budgets?projectId=p2` и `PUT` той же секции — лимиты
 *   (снятие `hard`-stop у чужого проекта — прямой финансовый эффект);
 * - `GET /memory/facts|indexes?projectId=p2`, `POST /memory/indexes` — факты,
 *   индексы и построение корпуса по чужому workspace;
 * - `GET /processes?projectId=p2` и `POST /processes/:id/stop` — наблюдение и
 *   **убийство** чужих фоновых прогонов.
 *
 * Тест идёт через **реальный** `createBackendApp`: аутентификация по
 * `synth_svc_…`, managed-монтаж (`serviceProjectProjection` с i18n) и core-
 * фабрики — тот же путь, что в production. Поэтому отказ приходит с кодом
 * `PROJECT_FORBIDDEN` (это не RBAC — не `FORBIDDEN`).
 *
 * Матрица (кто что получает):
 *
 * | Актор | проектные адреса p2 | instance-мутации каталога/бюджетов | `GET /processes` | список проектов |
 * |---|---|---|---|---|
 * | service-key `allowedProjects:['p1']`, `ADMIN` | **403 `PROJECT_FORBIDDEN`** | **403 `PROJECT_FORBIDDEN`** (fail-closed) | только прогоны p1 | только p1 |
 * | service-key без `allowedProjects`, `ADMIN` | 2xx (проекция no-op) | 2xx/валидация | все | все |
 * | интерактивный `ADMIN` | 2xx (сквозной обзор не сужаем) | 2xx | все | все |
 *
 * Осознанные решения (не забытые дыры):
 *
 * 1. `GET /models` и `GET /model-groups` **без** `project_id` остаются доступны
 *    ограниченному ключу: это публичный каталог инстанса (тот же, что видит
 *    любой участник в селекте модели), проектных данных в нём нет.
 * 2. Мутации каталога (`POST/PATCH/DELETE /models`, `POST /model-groups`) —
 *    instance-политика (ACL моделей, цены, состав групп действуют во всех
 *    проектах) → для ограниченного ключа fail-closed.
 * 3. `PUT /settings/budgets` — **полная замена** секции, поэтому проверяется не
 *    адрес, а фактически изменяемые проекты: ключ с p1 может править свой лимит,
 *    но не может удалить/изменить лимит p2 (в т.ч. «не передав» его в теле).
 * 4. `GET /processes` без `?projectId=` не отдаёт 403, а **фильтрует** выдачу по
 *    `allowedProjects` — вкладка «Процессы» должна оставаться рабочей (как список
 *    проектов).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN_KEY = 'admin-key-123';

/** Запись реестра фоновых прогонов (порт `FileBackgroundRunStore`). */
function runRecord(id: string, sessionId: string, projectId: string): Record<string, unknown> {
  return {
    id,
    kind: 'process',
    status: 'completed',
    sessionId,
    projectId,
    command: 'echo hi',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
  };
}

describe('ADR-052: проекция service-key на моделях, бюджетах, памяти и процессах', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  /** Проект, разрешённый ключу (`allowedProjects`). */
  let allowedProject: string;
  /** Проект вне проекции ключа. */
  let foreignProject: string;
  /** Сессия разрешённого проекта / чужого проекта (владельцы прогонов). */
  let allowedSession: string;
  let foreignSession: string;
  /** Прогоны: свой и чужой. */
  const allowedRun = 'bgr_allowed';
  const foreignRun = 'bgr_foreign';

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

  /** Код отказа проекции — `PROJECT_FORBIDDEN` (не RBAC-`FORBIDDEN`). */
  const expectProjectionDenied = async (res: Response, label: string): Promise<void> => {
    expect(res.status, label).toBe(403);
    expect(await errCode(res), label).toBe('PROJECT_FORBIDDEN');
  };

  /** Создать service-key с заданными ролями и (опционально) проекцией. */
  async function createServiceKey(body: Record<string, unknown>): Promise<string> {
    const res = await req('/api/v2/service-keys', jsonInit('POST', body), ADMIN_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { key: string }).key;
  }

  /** Ключ с ролью `ADMIN`, ограниченный `allowedProjects:['p1']`. */
  const restrictedKey = (label: string): Promise<string> =>
    createServiceKey({ label, roles: ['ADMIN'], scopes: ['sessions:read'], allowedProjects: [allowedProject] });

  async function createProject(name: string): Promise<string> {
    const res = await req('/api/v2/projects', jsonInit('POST', { name }), ADMIN_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function createSession(name: string, projectId: string): Promise<string> {
    const res = await req('/api/v2/sessions', jsonInit('POST', { name, project_id: projectId }), ADMIN_KEY);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-model-memory-process-scope-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    allowedProject = await createProject('Allowed');
    foreignProject = await createProject('Foreign');
    allowedSession = await createSession('Allowed session', allowedProject);
    foreignSession = await createSession('Foreign session', foreignProject);

    // Реестр фоновых прогонов — файловый порт (`{dataDir}/processes/registry.json`):
    // у прогона нет HTTP-пути создания, поэтому фикстура пишет запись прямо в
    // хранилище инстанса (тот же JSON, что пишет `FileBackgroundRunStore`).
    await mkdir(join(dataDir, 'processes'), { recursive: true });
    await writeFile(
      join(dataDir, 'processes', 'registry.json'),
      JSON.stringify({
        runs: [
          runRecord(allowedRun, allowedSession, allowedProject),
          runRecord(foreignRun, foreignSession, foreignProject),
        ],
      }, null, 2),
      'utf-8',
    );

    // Маркер чужого проекта: лимит с `hard`-stop. Снятие такого лимита машинным
    // ключом — ровно тот эффект, который закрывает волна 5.
    const seeded = await req('/api/v2/settings/budgets', jsonInit('PUT', {
      projects: { [foreignProject]: { tokens: 5, mode: 'hard' } },
    }), ADMIN_KEY);
    expect(seeded.status).toBe(200);
  });

  afterAll(async () => {
    backend.stopTerminalService();
    backend.stopScheduler();
    backend.stopTimerService();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    backend.stopBackgroundRunPruner();
    backend.stopProcessLogPruner();
    backend.stopAttachmentPruner();
    backend.stopMediaTempPruner();
    backend.stopAnalyticsRollupPruner();
    backend.stopQuestionPruner();
    backend.stopWebhookService();
    backend.stopWebhookDeliveryPruner();
    backend.stopEgressLogPruner();
    backend.stopMetrics();
    await rmDataDir(dataDir);
  });

  // -------------------------------------------------------------------------
  // 1. проектные адреса чужого проекта — 403 PROJECT_FORBIDDEN
  // -------------------------------------------------------------------------

  it('проектные адреса p2 → 403 PROJECT_FORBIDDEN (данные не утекают)', async () => {
    const key = await restrictedKey('svc-wave5-p1');
    const p2 = foreignProject;

    const cases: Array<{ name: string; path: string; init?: RequestInit }> = [
      { name: 'GET /models?project_id=p2', path: `/api/v2/models?project_id=${p2}` },
      { name: 'GET /model-groups?project_id=p2', path: `/api/v2/model-groups?project_id=${p2}` },
      { name: 'GET /settings/budgets?projectId=p2', path: `/api/v2/settings/budgets?projectId=${p2}` },
      {
        name: 'PUT /settings/budgets?projectId=p2',
        path: `/api/v2/settings/budgets?projectId=${p2}`,
        init: jsonInit('PUT', { projects: { [p2]: { tokens: 1_000_000 } } }),
      },
      {
        name: 'GET /settings/budgets/usage?projectId=p2',
        path: `/api/v2/settings/budgets/usage?projectId=${p2}`,
      },
      { name: 'GET /memory/facts?projectId=p2', path: `/api/v2/memory/facts?projectId=${p2}` },
      { name: 'GET /memory/indexes?projectId=p2', path: `/api/v2/memory/indexes?projectId=${p2}` },
      { name: 'GET /memory/graph?projectId=p2', path: `/api/v2/memory/graph?projectId=${p2}` },
      { name: 'GET /processes?projectId=p2', path: `/api/v2/processes?projectId=${p2}` },
      { name: 'GET /processes/:id (чужой прогон)', path: `/api/v2/processes/${foreignRun}` },
      {
        name: 'POST /processes/:id/stop (чужой прогон)',
        path: `/api/v2/processes/${foreignRun}/stop`,
        init: jsonInit('POST', {}),
      },
      { name: 'DELETE /processes/:id (чужой прогон)', path: `/api/v2/processes/${foreignRun}`, init: { method: 'DELETE' } },
    ];

    for (const { name, path, init } of cases) {
      await expectProjectionDenied(await req(path, init ?? {}, key), name);
    }

    // Мутация памяти по чужому проекту — тоже проекция (индекс пишется в память
    // проекта, корпус читается из workspace проекта).
    await expectProjectionDenied(
      await req('/api/v2/memory/indexes', jsonInit('POST', { projectId: p2, source: { kind: 'facts' } }), key),
      'POST /memory/indexes (p2)',
    );
    await expectProjectionDenied(
      await req('/api/v2/memory/consolidate', jsonInit('POST', { projectId: p2 }), key),
      'POST /memory/consolidate (p2)',
    );

    // Данные чужого проекта не изменились: лимит `hard` на месте.
    const after = await req('/api/v2/settings/budgets', {}, ADMIN_KEY);
    expect(after.status).toBe(200);
    const view = (await after.json()) as { value: { projects?: Record<string, unknown> } };
    expect(view.value.projects?.[p2]).toMatchObject({ tokens: 5, mode: 'hard' });
  });

  // -------------------------------------------------------------------------
  // 2. instance-мутации каталога — fail-closed для ограниченного ключа
  // -------------------------------------------------------------------------

  it('мутации каталога моделей/групп и сброс бюджетов → 403 PROJECT_FORBIDDEN', async () => {
    const key = await restrictedKey('svc-wave5-writes');

    const cases: Array<{ name: string; path: string; init: RequestInit }> = [
      {
        name: 'POST /models',
        path: '/api/v2/models',
        init: jsonInit('POST', { name: 'ghost-model', provider: 'ghost' }),
      },
      { name: 'PATCH /models/:id', path: '/api/v2/models/ghost-model', init: jsonInit('PATCH', { enabled: false }) },
      { name: 'DELETE /models/:id', path: '/api/v2/models/ghost-model', init: { method: 'DELETE' } },
      { name: 'POST /models/bulk', path: '/api/v2/models/bulk', init: jsonInit('POST', { ids: ['x'], patch: {} }) },
      { name: 'POST /models/fetch', path: '/api/v2/models/fetch', init: jsonInit('POST', {}) },
      {
        name: 'POST /model-groups',
        path: '/api/v2/model-groups',
        init: jsonInit('POST', { id: 'ghost', variants: [], strategy: 'round-robin' }),
      },
      { name: 'PATCH /model-groups/:id', path: '/api/v2/model-groups/ghost', init: jsonInit('PATCH', {}) },
      { name: 'DELETE /model-groups/:id', path: '/api/v2/model-groups/ghost', init: { method: 'DELETE' } },
      { name: 'DELETE /settings/budgets', path: '/api/v2/settings/budgets', init: { method: 'DELETE' } },
    ];

    for (const { name, path, init } of cases) {
      await expectProjectionDenied(await req(path, init, key), name);
    }
  });

  // -------------------------------------------------------------------------
  // 3. `PUT /settings/budgets`: правило не обходится «непередачей» чужого проекта
  // -------------------------------------------------------------------------

  it('PUT /settings/budgets: ключ с p1 не снимает и не переписывает лимит p2', async () => {
    const key = await restrictedKey('svc-wave5-budgets');
    const p1 = allowedProject;
    const p2 = foreignProject;

    // Тело «только p1»: p2 в `PUT` (полная замена) исчезает — это изменение
    // лимита чужого проекта, а не безобидная правка своего.
    const dropped = await req(
      `/api/v2/settings/budgets?projectId=${p1}`,
      jsonInit('PUT', { projects: { [p1]: { tokens: 9_000_000 } } }),
      key,
    );
    await expectProjectionDenied(dropped, 'PUT бюджеты: молчаливое удаление p2');

    // Прямая правка чужого лимита — тоже отказ.
    const hijack = await req(
      `/api/v2/settings/budgets?projectId=${p1}`,
      jsonInit('PUT', { projects: { [p2]: { tokens: 9_000_000 } } }),
      key,
    );
    await expectProjectionDenied(hijack, 'PUT бюджеты: правка p2');

    // Чужой лимит не тронут.
    const after = await req('/api/v2/settings/budgets', {}, ADMIN_KEY);
    const view = (await after.json()) as { value: { projects?: Record<string, unknown> } };
    expect(view.value.projects?.[p2]).toMatchObject({ tokens: 5, mode: 'hard' });

    // Свой лимит правится, если чужой передан **без изменений** (echo).
    const own = await req(
      `/api/v2/settings/budgets?projectId=${p1}`,
      jsonInit('PUT', {
        projects: { [p2]: { tokens: 5, mode: 'hard' }, [p1]: { tokens: 1000, mode: 'soft' } },
      }),
      key,
    );
    expect(own.status, 'PUT бюджеты p1 (чужой без изменений)').toBe(200);
    const saved = (await own.json()) as { value: { projects?: Record<string, unknown> } };
    expect(saved.value.projects?.[p1]).toMatchObject({ tokens: 1000, mode: 'soft' });
    expect(saved.value.projects?.[p2]).toMatchObject({ tokens: 5, mode: 'hard' });
  });

  // -------------------------------------------------------------------------
  // 4. свой проект — проекция не сужает разрешённое
  // -------------------------------------------------------------------------

  it('проектные адреса p1 доступны, выдача не содержит данных p2', async () => {
    const key = await restrictedKey('svc-wave5-p1-ok');
    const p1 = allowedProject;

    expect((await req(`/api/v2/models?project_id=${p1}`, {}, key)).status, 'GET /models p1').toBe(200);
    expect((await req(`/api/v2/model-groups?project_id=${p1}`, {}, key)).status, 'GET /model-groups p1').toBe(200);

    // Публичный каталог без проектного адреса — осознанно доступен ключу.
    expect((await req('/api/v2/models', {}, key)).status, 'GET /models (каталог)').toBe(200);
    expect((await req('/api/v2/model-groups', {}, key)).status, 'GET /model-groups (каталог)').toBe(200);

    const budgets = await req(`/api/v2/settings/budgets?projectId=${p1}`, {}, key);
    expect(budgets.status, 'GET /settings/budgets p1').toBe(200);
    // Выдача фильтруется: лимитов чужого проекта в ней нет.
    const view = (await budgets.json()) as { value: { projects?: Record<string, unknown> } };
    expect(Object.keys(view.value.projects ?? {})).not.toContain(foreignProject);

    expect((await req(`/api/v2/settings/budgets/usage?projectId=${p1}`, {}, key)).status,
      'GET /settings/budgets/usage p1').toBe(200);

    expect((await req(`/api/v2/memory/facts?projectId=${p1}`, {}, key)).status, 'GET /memory/facts p1').toBe(200);
    expect((await req(`/api/v2/memory/indexes?projectId=${p1}`, {}, key)).status, 'GET /memory/indexes p1').toBe(200);

    // Мутация памяти своего проекта проекцией не режется: дальше отвечает
    // провайдер памяти (в фикстуре плагин не активен → 409, не 403).
    const indexing = await req(
      '/api/v2/memory/indexes',
      jsonInit('POST', { projectId: p1, source: { kind: 'facts' } }),
      key,
    );
    expect(indexing.status, 'POST /memory/indexes p1').toBe(409);
    expect(await errCode(indexing)).toBe('MEMORY_PROVIDER_UNAVAILABLE');

    // Прогоны: список только со своими, остановка своего — не проекция.
    const list = await req('/api/v2/processes', {}, key);
    expect(list.status, 'GET /processes (без фильтра)').toBe(200);
    const runs = ((await list.json()) as { runs: Array<{ id: string }> }).runs.map((run) => run.id);
    expect(runs).toContain(allowedRun);
    expect(runs).not.toContain(foreignRun);

    expect((await req(`/api/v2/processes?projectId=${p1}`, {}, key)).status, 'GET /processes p1').toBe(200);
    expect((await req(`/api/v2/processes/${allowedRun}`, {}, key)).status, 'GET /processes/:id p1').toBe(200);
    // Свой прогон проходит проекцию; дальше отвечает сервис прогонов (запись не
    // «живая» в этом процессе → 409, а не 403).
    const stopOwn = await req(`/api/v2/processes/${allowedRun}/stop`, jsonInit('POST', {}), key);
    expect(stopOwn.status, 'POST /processes/:id/stop (свой)').toBe(409);
    expect(await errCode(stopOwn)).toBe('CONFLICT');
  });

  // -------------------------------------------------------------------------
  // 5. интерактивный ADMIN не сужен
  // -------------------------------------------------------------------------

  it('интерактивный ADMIN на p2 — по-прежнему 2xx (сквозной доступ не сужаем)', async () => {
    const p2 = foreignProject;
    expect((await req(`/api/v2/models?project_id=${p2}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/model-groups?project_id=${p2}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/settings/budgets?projectId=${p2}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/memory/facts?projectId=${p2}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/processes?projectId=${p2}`, {}, ADMIN_KEY)).status).toBe(200);
    expect((await req(`/api/v2/processes/${foreignRun}`, {}, ADMIN_KEY)).status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // 6. ключ без allowedProjects — прежнее поведение (проекция no-op)
  // -------------------------------------------------------------------------

  it('service-key без allowedProjects: p2 доступен, как раньше (проекция no-op)', async () => {
    const key = await createServiceKey({
      label: 'svc-wave5-all',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
    });
    const p2 = foreignProject;

    expect((await req(`/api/v2/models?project_id=${p2}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/model-groups?project_id=${p2}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/settings/budgets?projectId=${p2}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/memory/facts?projectId=${p2}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/processes?projectId=${p2}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/processes/${foreignRun}`, {}, key)).status).toBe(200);

    // Instance-мутации тоже прежние: проекция для такого ключа — no-op, дальше
    // решает RBAC (ключ с ролью ADMIN проходит) и валидация тела.
    expect((await req('/api/v2/model-groups', jsonInit('POST', {}), key)).status).toBe(400);
    expect((await req('/api/v2/models', jsonInit('POST', {}), key)).status).toBe(400);
  });
});
