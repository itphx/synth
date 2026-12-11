/**
 * ADR-052: проектная проекция service-key (`allowedProjects`) на контуре
 * секретов vault (`/api/v2/secrets*`).
 *
 * Находка аудита раунда 4 §7: проекция применялась в sessions/schedules/timers/
 * events/pipelines, а в `core src/server/routes/secrets.ts` — нет. Итог:
 * service-key с ролями `['ADMIN']` и `allowedProjects:['p1']` управлял секретами
 * **любого** проекта (создание, чтение метаданных, ротация, отзыв, удаление).
 *
 * Тест идёт через **реальный** `createBackendApp`: аутентификация по
 * `synth_svc_…`, managed-обвязка (`routes/secrets.ts` → `serviceProjectProjection`)
 * и core-фабрика — тот же путь, что в production. Правило проверяется на
 * границе, поэтому коды отказов — `PROJECT_FORBIDDEN` (а не `FORBIDDEN`).
 *
 * Матрица:
 * - service-key `allowedProjects:['<p1>']`: секрет проекта p2 → 403 на чтение и
 *   на каждую мутацию; проект p1 → 201/200 (свой);
 * - instance-скоуп и instance-операции (`status`, `rotate-master-key`) при
 *   непустом `allowedProjects` → 403 (fail-closed: инстансный секрет действует
 *   на весь инстанс, сводка считается по всем проектам);
 * - service-key без `allowedProjects` — прежнее поведение (политика инстанса);
 * - интерактивные пользователи не затронуты: `EDITOR`/`OWNER` своего проекта
 *   пишут, `VIEWER` читает, посторонний получает 403.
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

/** Значение секрета: не должно попадать ни в один ответ (проверяется ниже). */
const SECRET_VALUE = 'ghp_service-scope-do-not-leak-0123456789';
const ROTATED_VALUE = 'ghp_service-scope-rotated-do-not-leak-9876543210';

describe('ADR-052: проекция service-key на секретах vault', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  /** Проект, разрешённый ключу. */
  let allowedProject: string;
  /** Проект вне проекции ключа. */
  let foreignProject: string;
  /** Секрет чужого проекта (заведён ADMIN'ом до запросов ключа). */
  let foreignSecretId: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-secrets-scope-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
  });

  afterAll(async () => {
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

  /** Создать проектный секрет; возвращает id записи. */
  async function createSecret(
    token: string,
    projectId: string,
    name: string,
  ): Promise<string> {
    const res = await req('/api/v2/secrets', jsonInit('POST', {
      name,
      scope: 'project',
      project_id: projectId,
      kind: 'token',
      value: SECRET_VALUE,
    }), token);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  const errCode = async (res: Response): Promise<string> =>
    ((await res.json()) as { error: { code: string } }).error.code;

  // --- подготовка окружения: два проекта и по секрету в каждом -------------
  beforeAll(async () => {
    allowedProject = await createProject('Allowed');
    foreignProject = await createProject('Foreign');
    await createSecret(ADMIN_KEY, allowedProject, 'allowed-pat');
    foreignSecretId = await createSecret(ADMIN_KEY, foreignProject, 'foreign-pat');
  });

  it('service-key allowedProjects:[p1]: секрет p2 → 403 на чтение и любую мутацию', async () => {
    const key = await createServiceKey({
      label: 'svc-p1',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const foreignScope = `scope=project&project_id=${foreignProject}`;

    for (const [method, path, body] of [
      ['GET', `/api/v2/secrets?${foreignScope}`, undefined],
      ['GET', `/api/v2/secrets/${foreignSecretId}?${foreignScope}`, undefined],
      ['GET', `/api/v2/secrets/${foreignSecretId}/refs?${foreignScope}`, undefined],
      ['POST', '/api/v2/secrets', { name: 'intruder', scope: 'project', project_id: foreignProject, kind: 'token', value: SECRET_VALUE }],
      ['PATCH', `/api/v2/secrets/${foreignSecretId}?${foreignScope}`, { name: 'hijacked' }],
      ['POST', `/api/v2/secrets/${foreignSecretId}/rotate?${foreignScope}`, { value: ROTATED_VALUE }],
      ['POST', `/api/v2/secrets/${foreignSecretId}/revoke?${foreignScope}`, undefined],
      ['POST', `/api/v2/secrets/${foreignSecretId}/restore?${foreignScope}`, undefined],
      ['DELETE', `/api/v2/secrets/${foreignSecretId}?${foreignScope}`, undefined],
    ] as const) {
      const res = await req(path, {
        ...(method === 'GET' ? {} : { method }),
        ...(body ? jsonInit(method, body) : {}),
      }, key);
      expect(res.status, `service-key ${method} ${path}`).toBe(403);
      expect(await errCode(res), `service-key ${method} ${path}`).toBe('PROJECT_FORBIDDEN');
    }

    // Локализация отказа: текст ставит middleware `app.ts` (по `Accept-Language`),
    // а шов только читает его из контекста — раньше это была i18n-обёртка,
    // которую передавали в каждую фабрику опцией.
    const enDenied = await req(`/api/v2/secrets?${foreignScope}`, {
      headers: { 'Accept-Language': 'en' },
    }, key);
    expect(enDenied.status).toBe(403);
    const enBody = await enDenied.json() as { error: { code: string; message: string } };
    expect(enBody.error.code).toBe('PROJECT_FORBIDDEN');
    expect(enBody.error.message).toBe('Project is not available for this service key');

    const ruDenied = await req(`/api/v2/secrets?${foreignScope}`, {}, key);
    const ruBody = await ruDenied.json() as { error: { message: string } };
    expect(ruBody.error.message).toBe('Проект недоступен для этого service-key');

    // Запись чужого проекта не изменилась и не удалена (ADMIN видит метаданные).
    const after = await req(
      `/api/v2/secrets/${foreignSecretId}?scope=project&project_id=${foreignProject}`,
      {},
      ADMIN_KEY,
    );
    expect(after.status).toBe(200);
    const meta = (await after.json()) as { name: string; state: string };
    expect(meta.name).toBe('foreign-pat');
    expect(meta.state).toBe('active');

    const foreignText = await (await req(
      `/api/v2/secrets?scope=project&project_id=${foreignProject}`,
      {},
      ADMIN_KEY,
    )).text();
    expect(foreignText).not.toContain(SECRET_VALUE);
    expect(foreignText).not.toContain(ROTATED_VALUE);
  });

  it('service-key allowedProjects:[p1]: проект p1 → ok (создание, чтение, ротация)', async () => {
    const key = await createServiceKey({
      label: 'svc-p1-write',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });
    const ownScope = `scope=project&project_id=${allowedProject}`;

    const created = await req('/api/v2/secrets', jsonInit('POST', {
      name: 'by-key',
      scope: 'project',
      project_id: allowedProject,
      kind: 'token',
      value: SECRET_VALUE,
    }), key);
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;

    expect((await req(`/api/v2/secrets?${ownScope}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/secrets/${id}?${ownScope}`, {}, key)).status).toBe(200);
    expect((await req(`/api/v2/secrets/${id}/refs?${ownScope}`, {}, key)).status).toBe(200);

    const rotated = await req(`/api/v2/secrets/${id}/rotate?${ownScope}`, jsonInit('POST', {
      value: ROTATED_VALUE,
    }), key);
    expect(rotated.status).toBe(200);
    expect(await rotated.text()).not.toContain(ROTATED_VALUE);
  });

  it('service-key allowedProjects:[p1]: instance-скоуп и instance-операции → 403', async () => {
    // Fail-closed: инстансный секрет действует на весь инстанс (его подхватывает
    // любой проект), `status` считает записи всех проектов, `rotate-master-key`
    // перешифровывает данные всех проектов. Ключ, ограниченный одним проектом,
    // таких прав не получает — как и раньше (`isProjectAllowed` без projectId).
    const key = await createServiceKey({
      label: 'svc-p1-instance',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
      allowedProjects: [allowedProject],
    });

    for (const [method, path, body] of [
      ['GET', '/api/v2/secrets?scope=instance', undefined],
      ['GET', '/api/v2/secrets/status', undefined],
      ['POST', '/api/v2/secrets', { name: 'inst', scope: 'instance', kind: 'token', value: SECRET_VALUE }],
      ['POST', '/api/v2/secrets/rotate-master-key', { confirm: true }],
    ] as const) {
      const res = await req(path, {
        ...(method === 'GET' ? {} : { method }),
        ...(body ? jsonInit(method, body) : {}),
      }, key);
      expect(res.status, `service-key ${method} ${path}`).toBe(403);
      expect(await errCode(res), `service-key ${method} ${path}`).toBe('PROJECT_FORBIDDEN');
    }
  });

  it('service-key без allowedProjects: прежнее поведение (любой проект, instance ok)', async () => {
    const key = await createServiceKey({
      label: 'svc-all',
      roles: ['ADMIN'],
      scopes: ['sessions:read'],
    });

    const created = await req('/api/v2/secrets', jsonInit('POST', {
      name: 'by-unrestricted-key',
      scope: 'project',
      project_id: foreignProject,
      kind: 'token',
      value: SECRET_VALUE,
    }), key);
    expect(created.status).toBe(201);
    expect((await req(
      `/api/v2/secrets?scope=project&project_id=${foreignProject}`,
      {},
      key,
    )).status).toBe(200);
    expect((await req('/api/v2/secrets/status', {}, key)).status).toBe(200);
  });

  it('интерактивные пользователи не затронуты: участник своего проекта пишет, чужой — 403', async () => {
    // `user-key-456` — `developer` (роль USER): участник проекта `Team` с ролью
    // `editor` (заводит секрет), посторонний в другом проекте — отказ.
    const project = await createProject('Team');
    // В теле доступа роли — строчными (`projectAccessRoleSchema`): owner/editor/viewer.
    const patched = await req(
      `/api/v2/projects/${project}`,
      jsonInit('PUT', { members: { developer: 'editor' } }),
      ADMIN_KEY,
    );
    expect(patched.status, 'membership').toBe(200);

    const editor = await req('/api/v2/secrets', jsonInit('POST', {
      name: 'editor-pat',
      scope: 'project',
      project_id: project,
      kind: 'token',
      value: SECRET_VALUE,
    }), USER_KEY);
    expect(editor.status).toBe(201);
    const id = ((await editor.json()) as { id: string }).id;

    const memberScope = `scope=project&project_id=${project}`;
    expect((await req(`/api/v2/secrets?${memberScope}`, {}, USER_KEY)).status).toBe(200);
    expect((await req(`/api/v2/secrets/${id}?${memberScope}`, {}, USER_KEY)).status).toBe(200);

    // Посторонний к проекту — 403 (правило участника, не проекция: код `FORBIDDEN`).
    const strangerProject = await createProject('Stranger');
    const stranger = await req(
      `/api/v2/secrets?scope=project&project_id=${strangerProject}`,
      {},
      USER_KEY,
    );
    expect(stranger.status).toBe(403);
    expect(await errCode(stranger)).toBe('FORBIDDEN');
    const strangerCreate = await req('/api/v2/secrets', jsonInit('POST', {
      name: 'stranger-pat',
      scope: 'project',
      project_id: strangerProject,
      kind: 'token',
      value: SECRET_VALUE,
    }), USER_KEY);
    expect(strangerCreate.status).toBe(403);
    expect(await errCode(strangerCreate)).toBe('FORBIDDEN');
  });
});
