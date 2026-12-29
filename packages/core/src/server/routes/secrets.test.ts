/**
 * PROP-145 (шаг 2b): HTTP-контур единого слоя секретов — core-фабрика.
 *
 * Проверяется главное свойство слоя: **значение секрета не появляется ни в
 * одном ответе** (только `mask`/`hasRefresh`/`revealable`), плюс правила скоупа
 * (`instance` ⇔ без `project_id`), доступ по скоупу, ссылки потребителей
 * (`SECRET_IN_USE`), статус (`doctor` переиспользован) и ротация значений/
 * мастер-ключа.
 *
 * RBAC здесь — тем, что передаёт фабрике `canReadProject`/`canEditProject`
 * (managed-матрица целиком — `packages/backend/src/routes/secrets.test.ts`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  McpRegistryStore,
  MemorySecurityAuditRepository,
  MemoryVaultSecretRepository,
  VaultSecretStore,
  createMemoryStorage,
  resolveMasterKey,
} from '../../index.js';
import type { ProviderConfig } from '@itphx/synth-shared';
import { VAULT_SECRET_VALUE_MAX } from '@itphx/synth-shared';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { WebhookSecretRefWriter } from '../../storage/ports/webhook-repository.js';
import { createSecretsRoutes } from './secrets.js';

interface MockUser {
  id: string;
  roles: string[];
}

/** Пользователи запроса: роли — как у backend debug-контура. */
const USERS: Record<string, MockUser> = {
  'admin-key': { id: 'admin', roles: ['ADMIN'] },
  'user-key': { id: 'developer', roles: ['USER'] },
  'lead-key': { id: 'lead', roles: ['LEAD'] },
  'auditor-key': { id: 'auditor', roles: ['AUDITOR'] },
};

/** Проекты теста: права — как у backend (PROP-133). */
const PROJECT_ROLES: Record<string, Record<string, 'owner' | 'editor' | 'viewer'>> = {
  p_own: { developer: 'owner' },
  p_edit: { developer: 'editor' },
  p_view: { developer: 'viewer' },
  p_foreign: { stranger: 'owner' },
};

function createMockAuth() {
  return {
    requireAuth: async (c: Context, next: Next) => {
      const token = (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      const user = USERS[token];
      if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
      c.set('user' as never, user as never);
      await next();
    },
  };
}

/** Роль пользователя в проекте (для `canReadProject`/`canEditProject`). */
function projectRoleOf(c: Context, projectId: string): 'owner' | 'editor' | 'viewer' | null {
  const user = c.get('user' as never) as MockUser | undefined;
  if (!user) return null;
  return PROJECT_ROLES[projectId]?.[user.id] ?? null;
}

const SECRET_VALUE = 'ghp_ui-test-секрет-значение-do-not-leak';
const ROTATED_VALUE = 'ghp_ui-test-новое-значение-after-rotate';
const REFRESH_VALUE = 'refresh-ui-test-do-not-leak';
const ROTATED_REFRESH_VALUE = 'refresh-ui-test-rotated-do-not-leak';
/**
 * Материал dummy-SSH-ключа: собирается в рантайме (F-1 аудита 0.13.11) —
 * в исходнике нет цельного PEM-литерала, secret-scan не находит здесь ключ.
 * Тело `AAA` заведомо не ключ: проверка — «материала нет в ответе» роутов.
 */
const DUMMY_SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'AAA',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

describe('Secrets API (PROP-145 шаг 2b)', () => {
  let dataDir: string;
  let secrets: MemoryVaultSecretRepository;
  let registry: McpRegistryStore;
  let audit: MemorySecurityAuditRepository;

  const makeApp = (
    repo: VaultSecretRepository = secrets,
    options: Record<string, unknown> = {},
    /**
     * ADR-052: контекст service-key (`c.set('serviceKey', …)`). Задан — запрос
     * приходит от машинного ключа, и его проектная граница — проекция
     * `allowedProjects` (роли ключа могут включать `ADMIN`).
     */
    credential?: { keyId: string; allowedProjects?: string[] },
  ) => {
    const app = new Hono();
    if (credential) {
      app.use('*', async (c, next) => {
        c.set('serviceKey' as never, {
          keyId: credential.keyId,
          label: credential.keyId,
          // Роли ключа — как у `synth_svc_…` с выданным ADMIN: именно этот
          // случай раньше открывал секреты любого проекта.
          roles: ['ADMIN'],
          scopes: [],
          ...(credential.allowedProjects !== undefined
            ? { allowedProjects: credential.allowedProjects }
            : {}),
        } as never);
        await next();
      });
    }
    app.route('/api/v2/secrets', createSecretsRoutes(
      createMockAuth(),
      repo,
      {
        mcpRegistry: registry,
        securityAudit: audit,
        // `dataDir` обязателен для ротации мастер-ключа (`POST /secrets/rotate-master-key`)
        // и источника ключа в `status`: без него фабрика отказывает
        // `encryption_unavailable` (fail-closed, а не «угадывание» каталога).
        dataDir,
        // Пустое env: тест не должен зависеть от `SYNTH_SECRET_KEY` машины.
        env: {},
        canReadProject: async (c, projectId) => projectRoleOf(c, projectId) !== null,
        canEditProject: async (c, projectId) => {
          const role = projectRoleOf(c, projectId);
          return role === 'owner' || role === 'editor';
        },
        ...options,
      },
    ));
    return app;
  };

  const req = (
    app: Hono,
    path: string,
    init: RequestInit & { token?: string } = {},
  ): Promise<Response> => {
    const { token = 'admin-key', ...rest } = init;
    return Promise.resolve(app.request(path, {
      ...rest,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
        ...(rest.headers ?? {}),
      },
    }));
  };

  const postJson = (app: Hono, path: string, body: unknown, token = 'admin-key') =>
    req(app, path, { method: 'POST', body: JSON.stringify(body), token });
  const patchJson = (app: Hono, path: string, body: unknown, token = 'admin-key') =>
    req(app, path, { method: 'PATCH', body: JSON.stringify(body), token });

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-secrets-routes-'));
    secrets = new MemoryVaultSecretRepository();
    registry = new McpRegistryStore({ dataDir });
    audit = new MemorySecurityAuditRepository();
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // -------------------------------------------------------------------------
  // CRUD instance-скоупа + отсутствие значения в ответах
  // -------------------------------------------------------------------------

  it('instance-скоуп: CRUD под ADMIN, значение не попадает в ответы', async () => {
    const app = makeApp();

    const created = await postJson(app, '/api/v2/secrets', {
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      kind_spec: { header: 'Authorization', prefix: 'Bearer ' },
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain(SECRET_VALUE);
    const meta = JSON.parse(createdText) as {
      id: string; name: string; scope: string; kind: string; mask: string;
      revealable: boolean; hasRefresh: boolean; projectId: string | null;
    };
    expect(meta.id).toMatch(/^sec_/);
    expect(meta.name).toBe('gitverse-pat');
    expect(meta.scope).toBe('instance');
    expect(meta.kind).toBe('token');
    expect(meta.projectId).toBeNull();
    expect(meta.revealable).toBe(true);
    expect(meta.hasRefresh).toBe(false);
    // Маска — необратимая сводка, не значение.
    expect(meta.mask).not.toContain(SECRET_VALUE);
    expect(meta.mask.length).toBeGreaterThan(0);

    // Список: значение не встречается, пагинация присутствует.
    const list = await req(app, '/api/v2/secrets?scope=instance');
    expect(list.status).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain(SECRET_VALUE);
    const listBody = JSON.parse(listText) as {
      secrets: Array<{ id: string }>; total: number; offset: number; limit: number; next_offset: number | null;
    };
    expect(listBody.secrets.map((s) => s.id)).toContain(meta.id);
    expect(listBody.total).toBe(1);
    expect(listBody.offset).toBe(0);
    expect(listBody.next_offset).toBeNull();

    // Фильтры: по имени и виду.
    const byName = await req(app, '/api/v2/secrets?scope=instance&name=gitverse-pat');
    expect((await byName.json() as { total: number }).total).toBe(1);
    const byKind = await req(app, '/api/v2/secrets?scope=instance&kind=basic');
    expect((await byKind.json() as { total: number }).total).toBe(0);
    expect((await req(app, '/api/v2/secrets?scope=instance&kind=nope')).status).toBe(400);

    // Одиночное чтение.
    const one = await req(app, `/api/v2/secrets/${meta.id}?scope=instance`);
    expect(one.status).toBe(200);
    expect(await one.text()).not.toContain(SECRET_VALUE);

    // PATCH — только метаданные (значение не меняется).
    const patched = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      name: 'gitverse-pat-2',
      expires_at: '2026-12-31T00:00:00.000Z',
    });
    expect(patched.status).toBe(200);
    const patchedText = await patched.text();
    expect(patchedText).not.toContain(SECRET_VALUE);
    const patchedMeta = JSON.parse(patchedText) as { name: string; expiresAt?: string };
    expect(patchedMeta.name).toBe('gitverse-pat-2');
    expect(patchedMeta.expiresAt).toBe('2026-12-31T00:00:00.000Z');
    // Значение не изменилось PATCH'ем.
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(SECRET_VALUE);

    // DELETE → 204, запись исчезла.
    const removed = await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(204);
    expect((await req(app, `/api/v2/secrets/${meta.id}?scope=instance`)).status).toBe(404);
  });

  it('description: создаётся, отдаётся в meta, правится и удаляется пустой строкой', async () => {
    const app = makeApp();

    const created = await postJson(app, '/api/v2/secrets', {
      name: 'with-description',
      description: '  PAT для GitVerse: чтение репозиториев  ',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    // Значение в ответ не попадает, описание — попадает (это метаданные).
    expect(createdText).not.toContain(SECRET_VALUE);
    const meta = JSON.parse(createdText) as { id: string; description?: string };
    expect(meta.description).toBe('PAT для GitVerse: чтение репозиториев');

    // Список и одиночное чтение отдают то же описание.
    const list = (await (await req(app, '/api/v2/secrets?scope=instance')).json()) as {
      secrets: Array<{ id: string; description?: string }>;
    };
    expect(list.secrets.find((item) => item.id === meta.id)?.description).toBe(
      'PAT для GitVerse: чтение репозиториев',
    );
    expect(
      ((await (await req(app, `/api/v2/secrets/${meta.id}?scope=instance`)).json()) as {
        description?: string;
      }).description,
    ).toBe('PAT для GitVerse: чтение репозиториев');

    // PATCH меняет описание, значение не трогает.
    const patched = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      description: 'для CI',
    });
    expect(patched.status).toBe(200);
    expect((await patched.json() as { description?: string }).description).toBe('для CI');
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(SECRET_VALUE);

    // Пустая строка — удаление описания (как `expires_at` для срока).
    const cleared = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      description: '',
    });
    expect(cleared.status).toBe(200);
    expect('description' in (await cleared.json() as Record<string, unknown>)).toBe(false);

    // Без описания в теле — поля в ответе нет.
    const plain = await postJson(app, '/api/v2/secrets', {
      name: 'no-description', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    });
    expect('description' in (await plain.json() as Record<string, unknown>)).toBe(false);

    // Лимит 500 символов проверяется схемой → 400 VALIDATION_ERROR (не 500).
    const tooLong = await postJson(app, '/api/v2/secrets', {
      name: 'too-long',
      description: 'x'.repeat(501),
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json() as { error: { code: string } }).error.code)
      .toBe('VALIDATION_ERROR');
    // На границе (500) — создаётся.
    const edge = await postJson(app, '/api/v2/secrets', {
      name: 'edge',
      description: 'y'.repeat(500),
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(edge.status).toBe(201);
  });

  it('дубль имени в скоупе → 409 CONFLICT; пустое тело → 400; без value → 201 pending', async () => {
    const app = makeApp();
    const body = { name: 'dup', scope: 'instance', kind: 'token', value: SECRET_VALUE };
    expect((await postJson(app, '/api/v2/secrets', body)).status).toBe(201);
    const second = await postJson(app, '/api/v2/secrets', body);
    expect(second.status).toBe(409);
    expect((await second.json() as { error: { code: string } }).error.code).toBe('CONFLICT');

    expect((await postJson(app, '/api/v2/secrets', {})).status).toBe(400);
    // ADR-151: без `value` — легальное создание `pending` (агент просит человека
    // вписать значение); пустое значение — ошибка формы.
    const pendingRes = await postJson(app, '/api/v2/secrets', {
      name: 'x', scope: 'instance', kind: 'token',
    });
    expect(pendingRes.status).toBe(201);
    const pendingBody = await pendingRes.json() as { state: string; initialized: boolean; mask: string };
    expect(pendingBody.state).toBe('pending');
    expect(pendingBody.initialized).toBe(false);
    expect(pendingBody.mask).toBe('');
    expect((await postJson(app, '/api/v2/secrets', {
      name: 'y', scope: 'instance', kind: 'token', value: '',
    })).status).toBe(400);
  });

  it('аноним → 401 на всех маршрутах секретов', async () => {
    const app = makeApp();
    for (const [method, path] of [
      ['GET', '/api/v2/secrets'],
      ['GET', '/api/v2/secrets/status'],
      ['GET', '/api/v2/secrets/sec_x'],
      ['GET', '/api/v2/secrets/sec_x/refs'],
      ['POST', '/api/v2/secrets'],
      ['POST', '/api/v2/secrets/rotate-master-key'],
      ['PATCH', '/api/v2/secrets/sec_x'],
      ['POST', '/api/v2/secrets/sec_x/rotate'],
      ['DELETE', '/api/v2/secrets/sec_x'],
    ] as const) {
      const res = await app.request(path, {
        method,
        ...(method === 'GET' ? {} : { body: '{}', headers: { 'Content-Type': 'application/json' } }),
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  // -------------------------------------------------------------------------
  // Скоупы: валидация адреса
  // -------------------------------------------------------------------------

  it('адрес скоупа: project без project_id → 400 PROJECT_REQUIRED, instance с project_id → 400', async () => {
    const app = makeApp();

    const missing = await postJson(app, '/api/v2/secrets', {
      name: 'p1', scope: 'project', kind: 'token', value: SECRET_VALUE,
    });
    expect(missing.status).toBe(400);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe('PROJECT_REQUIRED');

    const mismatch = await postJson(app, '/api/v2/secrets', {
      name: 'p2', scope: 'instance', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
    });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json() as { error: { code: string } }).error.code).toBe('SCOPE_MISMATCH');

    // Тот же разбор в query списка.
    const listMissing = await req(app, '/api/v2/secrets?scope=project');
    expect(listMissing.status).toBe(400);
    expect((await listMissing.json() as { error: { code: string } }).error.code)
      .toBe('PROJECT_REQUIRED');
    const listMismatch = await req(app, '/api/v2/secrets?scope=instance&project_id=p_own');
    expect(listMismatch.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Доступ по скоупу
  // -------------------------------------------------------------------------

  it('instance-скоуп: ADMIN rw, LEAD/AUDITOR ro, USER 403', async () => {
    const app = makeApp();
    expect((await postJson(app, '/api/v2/secrets', {
      name: 'led', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).status).toBe(201);

    // Чтение: LEAD и AUDITOR видят, но не создают.
    for (const token of ['lead-key', 'auditor-key']) {
      expect((await req(app, '/api/v2/secrets?scope=instance', { token })).status, token).toBe(200);
      expect((await req(app, '/api/v2/secrets/status', { token })).status, token).toBe(200);
      const denied = await postJson(app, '/api/v2/secrets', {
        name: `by-${token}`, scope: 'instance', kind: 'token', value: SECRET_VALUE,
      }, token);
      expect(denied.status, token).toBe(403);
    }

    // USER: ни чтения, ни статуса, ни мутаций.
    for (const [method, path, body] of [
      ['GET', '/api/v2/secrets?scope=instance', undefined],
      ['GET', '/api/v2/secrets/status', undefined],
      ['GET', '/api/v2/secrets/sec_unknown?scope=instance', undefined],
      ['POST', '/api/v2/secrets/rotate-master-key', { confirm: true }],
    ] as const) {
      const res = await req(app, path, {
        method,
        token: 'user-key',
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  });

  it('project-скоуп: VIEWER читает, EDITOR/OWNER правят, чужой проект 403', async () => {
    const app = makeApp();

    // Секрет в проекте `p_view` заводит ADMIN (сквозное право): у `developer`
    // там роль `viewer` — читает, но не мутирует (инвариант 21).
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'proj-pat',
      scope: 'project',
      project_id: 'p_view',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    const meta = await created.json() as { id: string; projectId: string; scope: string };
    expect(meta.scope).toBe('project');
    expect(meta.projectId).toBe('p_view');
    const viewPath = `/api/v2/secrets?scope=project&project_id=p_view`;
    const viewOne = `/api/v2/secrets/${meta.id}?scope=project&project_id=p_view`;

    // VIEWER `p_view`: чтение — 200, любая мутация — 403 (граница, не обработчик).
    expect((await req(app, viewPath, { token: 'user-key' })).status).toBe(200);
    expect((await req(app, viewOne, { token: 'user-key' })).status).toBe(200);
    const viewerCreate = await postJson(app, '/api/v2/secrets', {
      name: 'viewer-attempt',
      scope: 'project',
      project_id: 'p_view',
      kind: 'token',
      value: SECRET_VALUE,
    }, 'user-key');
    expect(viewerCreate.status).toBe(403);
    const viewerPatch = await patchJson(app, viewOne, { name: 'viewer-rename' }, 'user-key');
    expect(viewerPatch.status).toBe(403);
    const viewerRotate = await postJson(
      app,
      `/api/v2/secrets/${meta.id}/rotate?scope=project&project_id=p_view`,
      { value: ROTATED_VALUE },
      'user-key',
    );
    expect(viewerRotate.status).toBe(403);
    const viewerDelete = await req(app, viewOne, { method: 'DELETE', token: 'user-key' });
    expect(viewerDelete.status).toBe(403);
    // Запись VIEWER'а не тронута: значение осталось исходным.
    expect(await secrets.reveal({ scope: 'project', projectId: 'p_view' }, meta.id))
      .toBe(SECRET_VALUE);

    // EDITOR и OWNER правят **только свои** проекты (`developer` — editor в
    // `p_edit` и owner в `p_own`): создание и ротация своих записей — 200/201.
    for (const projectId of ['p_edit', 'p_own'] as const) {
      const own = await postJson(app, '/api/v2/secrets', {
        name: `own-${projectId}`,
        scope: 'project',
        project_id: projectId,
        kind: 'token',
        value: SECRET_VALUE,
      }, 'user-key');
      expect(own.status, projectId).toBe(201);
      const ownMeta = await own.json() as { id: string };
      const rotated = await postJson(
        app,
        `/api/v2/secrets/${ownMeta.id}/rotate?scope=project&project_id=${projectId}`,
        { value: ROTATED_VALUE },
        'user-key',
      );
      expect(rotated.status, projectId).toBe(200);
      // Чужой проектный секрет (в `p_view` роль `viewer`) по праву своего
      // проекта не правится — скоуп адресуется явно.
      const foreignRotate = await postJson(
        app,
        `/api/v2/secrets/${meta.id}/rotate?scope=project&project_id=p_view`,
        { value: ROTATED_VALUE },
        'user-key',
      );
      expect(foreignRotate.status, projectId).toBe(403);
    }

    // Чужой проект (`p_foreign` — владелец `stranger`) — ни чтения, ни записи.
    const foreignList = await req(app, '/api/v2/secrets?scope=project&project_id=p_foreign', {
      token: 'user-key',
    });
    expect(foreignList.status).toBe(403);
    const foreignCreate = await postJson(app, '/api/v2/secrets', {
      name: 'foreign', scope: 'project', project_id: 'p_foreign', kind: 'token', value: SECRET_VALUE,
    }, 'user-key');
    expect(foreignCreate.status).toBe(403);

    // ADMIN — сквозной доступ (чтение чужого проекта).
    expect((await req(app, '/api/v2/secrets?scope=project&project_id=p_foreign')).status).toBe(200);

    // Проектный секрет не виден в instance-скоупе (скоуп — часть адреса).
    const asInstance = await req(app, `/api/v2/secrets/${meta.id}?scope=instance`);
    expect(asInstance.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Обзор метаданных — **именованное правило**, а не порядок проверок:
  // «AUDITOR не участник проекта» (исключение аудита 0.13.11
  // `auditor-metadata-read-bypasses-project-gate`). Матрица правила:
  // `VAULT_METADATA_CROSS_PROJECT_ROLES` + `isMetadataCrossProjectReader`.
  // -------------------------------------------------------------------------

  it('AUDITOR/LEAD не участник проекта: метаданные читаются, запись — 403', async () => {
    const app = makeApp();
    // Предпосылка теста: в `p_foreign` состоит только `stranger` — ни `AUDITOR`,
    // ни `LEAD` участниками не являются. Иначе кейс проверял бы `canReadProject`,
    // а не сквозное правило (и «обход» остался бы непокрытым).
    expect(Object.keys(PROJECT_ROLES['p_foreign'] ?? {})).toEqual(['stranger']);

    const created = await postJson(app, '/api/v2/secrets', {
      name: 'audit-review',
      description: 'PAT внешнего проекта: чтение репозиториев',
      scope: 'project',
      project_id: 'p_foreign',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    const meta = await created.json() as { id: string };

    const listPath = '/api/v2/secrets?scope=project&project_id=p_foreign';
    const onePath = `/api/v2/secrets/${meta.id}?scope=project&project_id=p_foreign`;
    const scoped = (suffix: string) => `/api/v2/secrets/${meta.id}/${suffix}?scope=project&project_id=p_foreign`;

    // 1) Граница держится: посторонний проекту `USER` → 403 на всех путях
    //    чтения (адрес скоупа — часть границы, до слоя хранения не доходит).
    for (const path of [listPath, onePath, scoped('refs')]) {
      const res = await req(app, path, { token: 'user-key' });
      expect(res.status, path).toBe(403);
      expect((await res.json() as { error: { code: string } }).error.code, path).toBe('FORBIDDEN');
    }

    // 2) Осознанный обход: сквозные роли видят **метаданные** чужого проекта...
    for (const token of ['auditor-key', 'lead-key'] as const) {
      for (const path of [listPath, onePath, scoped('refs')]) {
        expect((await req(app, path, { token })).status, `${token}:${path}`).toBe(200);
      }

      const text = await (await req(app, onePath, { token })).text();
      const body = JSON.parse(text) as Record<string, unknown>;
      // Метаданные — есть (ради них правило и существует): обзор без значения.
      expect(body.id, token).toBe(meta.id);
      expect(body.name, token).toBe('audit-review');
      expect(body.kind, token).toBe('token');
      expect(body.scope, token).toBe('project');
      expect(body.projectId, token).toBe('p_foreign');
      expect(String(body.mask), token).toMatch(/^mask:[0-9a-f]{16}$/);
      // ...значения и материала — нет ни в каком поле и ни в каком виде.
      expect(text, token).not.toContain(SECRET_VALUE);
      expect(text, token).not.toContain('enc:v1:');
      expect(text, token).not.toContain('hash:');
      for (const field of ['value', 'material', 'enc', 'plaintext', 'refreshEnc', 'materialEnc']) {
        expect(field in body, `${token}:${field}`).toBe(false);
      }

      // 3) ...но прав на мутацию обзор не даёт: запись решает `canWrite`
      //    (`ADMIN` инстанса либо право редактирования проекта).
      const mutations: Array<[string, string, unknown?]> = [
        ['POST', '/api/v2/secrets', {
          name: `by-${token}`, scope: 'project', project_id: 'p_foreign', kind: 'token', value: SECRET_VALUE,
        }],
        ['PATCH', onePath, { name: `renamed-by-${token}` }],
        ['POST', scoped('rotate'), { value: ROTATED_VALUE }],
        ['POST', scoped('revoke'), undefined],
        ['POST', scoped('restore'), undefined],
        ['DELETE', onePath, undefined],
      ];
      for (const [method, path, requestBody] of mutations) {
        const res = await req(app, path, {
          method,
          token,
          ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
        });
        expect(res.status, `${token} ${method} ${path}`).toBe(403);
        expect((await res.json() as { error: { code: string } }).error.code, `${token} ${method}`)
          .toBe('FORBIDDEN');
      }
    }

    // Ни одна отклонённая попытка не тронула запись: значение и имя исходные.
    expect(await secrets.reveal({ scope: 'project', projectId: 'p_foreign' }, meta.id))
      .toBe(SECRET_VALUE);
    expect((await (await req(app, onePath)).json() as { name: string }).name).toBe('audit-review');

    // 4) Участник проекта читает **по проектному праву** (`canReadProject`), а не
    //    по обходу: `developer` — `viewer` в `p_view` (чтение есть, мутации нет).
    const viewerSecret = await (await postJson(app, '/api/v2/secrets', {
      name: 'view-only', scope: 'project', project_id: 'p_view', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };
    const viewerPath = `/api/v2/secrets/${viewerSecret.id}?scope=project&project_id=p_view`;
    expect((await req(app, viewerPath, { token: 'user-key' })).status).toBe(200);
    expect((await patchJson(app, viewerPath, { name: 'viewer-try' }, 'user-key')).status).toBe(403);
  });

  it('AUDITOR не участник: в списке метаданных нет значений (ни enc:v1:, ни hash:)', async () => {
    const app = makeApp();
    // Записи разных видов в чужом проекте: у каждого вида свой материал, и ни
    // один не должен попасть в выдачу обзора.
    const planted = [
      { name: 'audit-token', kind: 'token', value: 'ghp-auditor-list-do-not-leak' },
      { name: 'audit-text', kind: 'text', value: 'private-note-auditor-do-not-leak' },
      {
        name: 'audit-kv',
        kind: 'kv',
        value: JSON.stringify({ API_URL: 'https://intranet.example', DB_PASSWORD: 'kv-pass-do-not-leak' }),
      },
      // service-key собирается в рантайме: литерал `synth_svc_…` в присваивании
      // secret-scan считает находкой (правило synth-service-key, аудит 0.13.11).
      { name: 'audit-hash', kind: 'hash', value: ['synth_svc', 'auditor-do-not-leak'].join('_') },
    ];
    for (const entry of planted) {
      const res = await postJson(app, '/api/v2/secrets', {
        ...entry, scope: 'project', project_id: 'p_foreign',
      });
      expect(res.status, entry.name).toBe(201);
    }

    const listPath = '/api/v2/secrets?scope=project&project_id=p_foreign';
    for (const token of ['auditor-key', 'lead-key'] as const) {
      const res = await req(app, listPath, { token });
      expect(res.status, token).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as {
        secrets: Array<{ name: string; mask: string; initialized: boolean }>;
        total: number;
      };
      // Обзор полный — все записи проекта видны (это и есть функция аудита)...
      expect(body.total, token).toBe(planted.length);
      expect(body.secrets.map((s) => s.name).sort(), token)
        .toEqual(planted.map((entry) => entry.name).sort());
      // ...но значений и материала в выдаче нет: ни подстрокой, ни полем.
      for (const entry of planted) {
        expect(text, `${token}:${entry.name}:value`).not.toContain(entry.value);
      }
      for (const fragment of ['enc:v1:', 'hash:', 'intranet.example', 'kv-pass', 'do-not-leak']) {
        expect(text, `${token}:${fragment}`).not.toContain(fragment);
      }
      // Признак материала в обзоре — только необратимая маска `mask:<hex>`.
      for (const item of body.secrets) {
        expect(item.mask, `${token}:${item.name}`).toMatch(/^mask:[0-9a-f]{16}$/);
        expect(item.initialized, `${token}:${item.name}`).toBe(true);
      }
    }
  });

  // -------------------------------------------------------------------------
  // Параметры использования по видам (PROP-145: UI «Секреты»)
  // -------------------------------------------------------------------------

  it('refresh_value: refresh-токен OAuth приходит отдельным полем (create/rotate)', async () => {
    const app = makeApp();
    const created = await (await postJson(app, '/api/v2/secrets', {
      name: 'oauth-kc',
      scope: 'instance',
      kind: 'oauth2',
      value: SECRET_VALUE,
      refresh_value: REFRESH_VALUE,
      kind_spec: { provider: 'keycloak', scopes: ['openid', 'email'] },
    })).json() as { id: string; hasRefresh: boolean; kindSpec?: { provider?: string } };
    expect(created.hasRefresh).toBe(true);
    expect(created.kindSpec?.provider).toBe('keycloak');
    expect(await secrets.revealRefresh({ scope: 'instance', projectId: null }, created.id)).toBe(
      REFRESH_VALUE,
    );

    const rotated = await postJson(app, `/api/v2/secrets/${created.id}/rotate?scope=instance`, {
      value: ROTATED_VALUE,
      refresh_value: ROTATED_REFRESH_VALUE,
    });
    expect(rotated.status).toBe(200);
    const rotatedText = await rotated.text();
    expect(rotatedText).not.toContain(ROTATED_REFRESH_VALUE);
    expect((JSON.parse(rotatedText) as { hasRefresh: boolean }).hasRefresh).toBe(true);
    expect(await secrets.revealRefresh({ scope: 'instance', projectId: null }, created.id)).toBe(
      ROTATED_REFRESH_VALUE,
    );
    // Без `refresh_value` refresh-токен не трогается (ротация одного значения).
    expect((await postJson(app, `/api/v2/secrets/${created.id}/rotate?scope=instance`, {
      value: ROTATED_VALUE,
    })).status).toBe(200);
    expect(await secrets.revealRefresh({ scope: 'instance', projectId: null }, created.id)).toBe(
      ROTATED_REFRESH_VALUE,
    );
  });

  it('kind_spec: публичный ключ пары сохраняется как получен (publicKey)', async () => {
    const app = makeApp();
    const publicKey = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----';
    const created = await (await postJson(app, '/api/v2/secrets', {
      name: 'deploy-key',
      scope: 'instance',
      kind: 'keypair',
      value: SECRET_VALUE,
      kind_spec: { publicKey },
    })).json() as { id: string; kindSpec?: { publicKey?: string } };
    expect(created.kindSpec?.publicKey).toBe(publicKey);

    const read = await (await req(app, `/api/v2/secrets/${created.id}?scope=instance`)).json() as {
      kindSpec?: { publicKey?: string };
    };
    expect(read.kindSpec?.publicKey).toBe(publicKey);
  });

  // -------------------------------------------------------------------------
  // Ротация значения
  // -------------------------------------------------------------------------

  it('rotate: значение меняется (проверено портом), метаданные несут rotated_at', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'rot', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string; rotatedAt?: string };
    expect(meta.rotatedAt).toBeUndefined();

    const rotated = await postJson(app, `/api/v2/secrets/${meta.id}/rotate?scope=instance`, {
      value: ROTATED_VALUE,
    });
    expect(rotated.status).toBe(200);
    const rotatedText = await rotated.text();
    expect(rotatedText).not.toContain(ROTATED_VALUE);
    expect(rotatedText).not.toContain(SECRET_VALUE);
    const rotatedMeta = JSON.parse(rotatedText) as { rotatedAt?: string; mask: string };
    expect(rotatedMeta.rotatedAt).toBeTruthy();

    // Новое значение читается портом, старое — нет.
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(ROTATED_VALUE);

    // Пустое новое значение → 400 (материал не может стать пустым).
    expect((await postJson(app, `/api/v2/secrets/${meta.id}/rotate?scope=instance`, {
      value: '',
    })).status).toBe(400);
    // Неизвестная запись → 404.
    expect((await postJson(app, '/api/v2/secrets/sec_missing/rotate?scope=instance', {
      value: ROTATED_VALUE,
    })).status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // ADR-151: состояние записи (pending → active → revoked → active)
  // -------------------------------------------------------------------------

  it('pending: создание без value → 201, rotate заполняет, значение не в ответе', async () => {
    const app = makeApp();
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'await-value', scope: 'instance', kind: 'token',
      description: 'ключ впишет человек',
    });
    expect(created.status).toBe(201);
    const pending = await created.json() as {
      id: string; state: string; initialized: boolean; mask: string; description?: string;
    };
    expect(pending.state).toBe('pending');
    expect(pending.initialized).toBe(false);
    expect(pending.mask).toBe('');
    expect(pending.description).toBe('ключ впишет человек');

    // Чтение порта отказывает машинным кодом — значения нет.
    await expect(secrets.reveal({ scope: 'instance', projectId: null }, pending.id))
      .rejects.toMatchObject({ code: 'not_initialized' });

    // Заполнение — тот же `rotate` (пустое значение — 400, запись остаётся pending).
    expect((await postJson(app, `/api/v2/secrets/${pending.id}/rotate?scope=instance`, {
      value: '',
    })).status).toBe(400);
    const filled = await postJson(app, `/api/v2/secrets/${pending.id}/rotate?scope=instance`, {
      value: SECRET_VALUE,
    });
    expect(filled.status).toBe(200);
    const filledText = await filled.text();
    expect(filledText).not.toContain(SECRET_VALUE);
    const filledMeta = JSON.parse(filledText) as { state: string; initialized: boolean; mask: string };
    expect(filledMeta.state).toBe('active');
    expect(filledMeta.initialized).toBe(true);
    expect(filledMeta.mask.startsWith('mask:')).toBe(true);
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, pending.id)).toBe(
      SECRET_VALUE,
    );
  });

  // -------------------------------------------------------------------------
  // ADR-151 (обновление 2026-11-26): виды `text` и `kv`
  // -------------------------------------------------------------------------

  it("kind:'text': многострочное значение → 201, значение не в ответе", async () => {
    const app = makeApp();
    const text = '---\nkey: значение\nlist:\n  - один\n';
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'config-note',
      scope: 'instance',
      kind: 'text',
      value: text,
    });
    expect(created.status).toBe(201);
    const textBody = await created.text();
    // Значение не возвращается ни в каком виде.
    expect(textBody).not.toContain('list:');
    expect(textBody).not.toContain('key: значение');
    const meta = JSON.parse(textBody) as { id: string; kind: string; state: string };
    expect(meta.kind).toBe('text');
    expect(meta.state).toBe('active');
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(text);
  });

  it("kind:'kv': 201, имена ключей заполняет сервер (клиент их не присылал)", async () => {
    const app = makeApp();
    const value = JSON.stringify({ API_URL: 'https://api.example.com', NOTE: 'a\nb' });
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'env-bundle',
      scope: 'instance',
      kind: 'kv',
      value,
    });
    expect(created.status).toBe(201);
    const body = await created.text();
    // Ни значения, ни его фрагментов в ответе нет — только имена ключей.
    expect(body).not.toContain('api.example.com');
    expect(body).not.toContain(value);
    const meta = JSON.parse(body) as {
      id: string; kind: string; kindSpec?: { keys?: string[] };
    };
    expect(meta.kind).toBe('kv');
    expect(meta.kindSpec?.keys).toEqual(['API_URL', 'NOTE']);

    // Список — то же: имена ключей есть, значений нет.
    const listText = await (await req(app, '/api/v2/secrets?scope=instance')).text();
    expect(listText).toContain('API_URL');
    expect(listText).not.toContain('api.example.com');

    // Ротация пересчитывает ключи из нового значения.
    const rotated = await postJson(app, `/api/v2/secrets/${meta.id}/rotate?scope=instance`, {
      value: JSON.stringify({ ONLY_KEY: 'x' }),
    });
    expect(rotated.status).toBe(200);
    const rotatedBody = await rotated.text();
    expect(rotatedBody).not.toContain('ONLY_KEY\u0000');
    const rotatedMeta = JSON.parse(rotatedBody) as { kindSpec?: { keys?: string[] } };
    expect(rotatedMeta.kindSpec?.keys).toEqual(['ONLY_KEY']);
  });

  it("kind:'kv': невалидное значение → 400 с машинным кодом и без значения", async () => {
    const app = makeApp();
    const marker = 'marker-do-not-leak-route-42';
    // Ключ без кавычек — не JSON; маркер лежит внутри значения.
    const broken = `{TOKEN: ${marker}}`;
    const res = await postJson(app, '/api/v2/secrets', {
      name: 'bad-kv',
      scope: 'instance',
      kind: 'kv',
      value: broken,
    });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).not.toContain(marker);
    const parsed = JSON.parse(body) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    expect(parsed.error.message).toContain('JSON');
    // Запись не создана: список пуст.
    const list = await (await req(app, '/api/v2/secrets?scope=instance')).json() as {
      total: number;
    };
    expect(list.total).toBe(0);
  });

  it("kind:'text': значение длиннее лимита → 400 (в тексте только лимит)", async () => {
    const app = makeApp();
    const res = await postJson(app, '/api/v2/secrets', {
      name: 'too-big',
      scope: 'instance',
      kind: 'text',
      value: 'x'.repeat(VAULT_SECRET_VALUE_MAX + 1),
    });
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { code: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
  });

  it('revoke/restore: состояние меняется, аудит пишется (revoke / update+restore), значение не в ответе', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'to-revoke', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const revoked = await postJson(app, `/api/v2/secrets/${meta.id}/revoke?scope=instance`, {});
    expect(revoked.status).toBe(200);
    const revokedText = await revoked.text();
    expect(revokedText).not.toContain(SECRET_VALUE);
    const revokedMeta = JSON.parse(revokedText) as {
      state: string; initialized: boolean; revokedAt?: string;
    };
    expect(revokedMeta.state).toBe('revoked');
    expect(revokedMeta.revokedAt).toBeTruthy();
    // Материал сохранён: маска/признак на месте, но читать его нельзя.
    expect(revokedMeta.initialized).toBe(true);
    await expect(secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .rejects.toMatchObject({ code: 'revoked' });

    const restored = await postJson(app, `/api/v2/secrets/${meta.id}/restore?scope=instance`, {});
    expect(restored.status).toBe(200);
    const restoredText = await restored.text();
    expect(restoredText).not.toContain(SECRET_VALUE);
    const restoredMeta = JSON.parse(restoredText) as { state: string; revokedAt?: string };
    expect(restoredMeta.state).toBe('active');
    expect(restoredMeta.revokedAt).toBeUndefined();
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(SECRET_VALUE);

    // Неизвестная запись → 404 на обоих маршрутах.
    expect((await postJson(app, '/api/v2/secrets/sec_missing/revoke?scope=instance', {})).status)
      .toBe(404);
    expect((await postJson(app, '/api/v2/secrets/sec_missing/restore?scope=instance', {})).status)
      .toBe(404);

    // Журнал: revoke — action `revoke`, restore — `update` с причиной (без значения).
    const entries = await audit.list();
    const vaultEntries = entries.filter((entry) => entry.scope === 'vault');
    expect(vaultEntries.some((entry) => entry.action === 'revoke')).toBe(true);
    const restoreEntry = vaultEntries.find((entry) =>
      (entry.after as { reason?: string } | null)?.reason === 'restore',
    );
    expect(restoreEntry?.action).toBe('update');
    expect(JSON.stringify(vaultEntries)).not.toContain(SECRET_VALUE);
  });

  it('revoke/restore: права как у мутаций (LEAD/USER — 403), project — EDITOR правит, VIEWER — нет', async () => {
    const app = makeApp();
    const instanceMeta = await (await postJson(app, '/api/v2/secrets', {
      name: 'rights', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    for (const token of ['lead-key', 'user-key']) {
      expect((await postJson(app, `/api/v2/secrets/${instanceMeta.id}/revoke?scope=instance`, {}, token))
        .status).toBe(403);
    }
    // AUDITOR читает, но не мутирует.
    expect((await postJson(app, `/api/v2/secrets/${instanceMeta.id}/restore?scope=instance`, {}, 'auditor-key'))
      .status).toBe(403);

    const projectMeta = await (await postJson(app, '/api/v2/secrets', {
      name: 'project-rights', scope: 'project', project_id: 'p_edit', kind: 'token',
      value: SECRET_VALUE,
    }, 'user-key')).json() as { id: string };
    // EDITOR (p_edit) может отозвать и вернуть.
    expect((await postJson(app, `/api/v2/secrets/${projectMeta.id}/revoke?scope=project&project_id=p_edit`, {},
      'user-key')).status).toBe(200);
    expect((await postJson(app, `/api/v2/secrets/${projectMeta.id}/restore?scope=project&project_id=p_edit`, {},
      'user-key')).status).toBe(200);

    const viewerMeta = await (await postJson(app, '/api/v2/secrets', {
      name: 'viewed', scope: 'project', project_id: 'p_view', kind: 'token', value: SECRET_VALUE,
    }, 'admin-key')).json() as { id: string };
    // VIEWER читает, но не отзывает (инвариант 21).
    expect((await postJson(app, `/api/v2/secrets/${viewerMeta.id}/revoke?scope=project&project_id=p_view`, {},
      'user-key')).status).toBe(403);
  });

  it('pending без ссылок удаляется без force; со ссылкой — 409 SECRET_IN_USE', async () => {
    const app = makeApp();
    const free = await (await postJson(app, '/api/v2/secrets', {
      name: 'pending-free', scope: 'instance', kind: 'token',
    })).json() as { id: string; state: string };
    expect(free.state).toBe('pending');
    expect((await req(app, `/api/v2/secrets/${free.id}?scope=instance`, { method: 'DELETE' }))
      .status).toBe(204);

    // Ссылка коннектора делает удаление невозможным — как и для заполненной записи.
    const used = await (await postJson(app, '/api/v2/secrets', {
      name: 'pending-used', scope: 'instance', kind: 'token',
    })).json() as { id: string; name: string };
    await registry.add({
      name: 'pending-connector',
      config: {
        type: 'sse',
        url: 'https://example.com/mcp',
        auth: { kind: 'secret', secretId: used.id, scope: 'instance' },
      },
      origin: 'instance',
    });
    const inUse = await req(app, `/api/v2/secrets/${used.id}?scope=instance`, { method: 'DELETE' });
    expect(inUse.status).toBe(409);
    const inUseBody = await inUse.json() as { error: { code: string } };
    expect(inUseBody.error.code).toBe('SECRET_IN_USE');

    // refs учитывает состояние: запись видна и перечисляет потребителя.
    const refs = await req(app, `/api/v2/secrets/${used.id}/refs?scope=instance`);
    expect(refs.status).toBe(200);
    const refsBody = await refs.json() as { total: number };
    expect(refsBody.total).toBe(1);
  });

  // -------------------------------------------------------------------------
  // kind: 'hash'
  // -------------------------------------------------------------------------

  it("kind:'hash': значение хешируется, reveal недоступен, verify работает", async () => {
    const app = makeApp();
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'svc-key', scope: 'instance', kind: 'hash', value: 'synth_svc_test-secret',
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain('synth_svc_test-secret');
    const meta = JSON.parse(createdText) as { id: string; revealable: boolean; mask: string };
    // Необратимый материал: раскрытия нет по конструкции.
    expect(meta.revealable).toBe(false);
    expect(meta.mask).not.toContain('synth_svc_test-secret');

    const raw = await secrets.listRawAll();
    expect(raw[0]?.material?.startsWith('hash:sha256:')).toBe(true);
    await expect(secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .rejects.toMatchObject({ code: 'hash_not_revealable' });
    expect(await secrets.verify({ scope: 'instance', projectId: null }, meta.id, 'synth_svc_test-secret'))
      .toBe(true);
    expect(await secrets.verify({ scope: 'instance', projectId: null }, meta.id, 'other')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Ссылки потребителей и запрет удаления используемого секрета
  // -------------------------------------------------------------------------

  it('refs находит MCP-запись; удаление используемого секрета → 409 SECRET_IN_USE', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'mcp-pat', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    // Коннектор ссылается на секрет (реестр MCP — источник ссылок шага 2b).
    const entry = await registry.add({
      name: 'gitverse',
      config: {
        type: 'sse',
        url: 'https://example.com/mcp',
        auth: { kind: 'secret', secretId: meta.id, scope: 'instance' },
      },
      origin: 'instance',
    });

    const refs = await req(app, `/api/v2/secrets/${meta.id}/refs?scope=instance`);
    expect(refs.status).toBe(200);
    const refsBody = await refs.json() as {
      refs: Array<{ kind: string; name: string; scopeId: string | null; origin: string }>;
    };
    expect(refsBody.refs).toEqual([
      { kind: 'mcp', name: 'gitverse', scopeId: null, origin: 'instance' },
    ]);

    const blocked = await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);
    const blockedBody = await blocked.json() as {
      error: { code: string; details: { refs: Array<{ name: string }> } };
    };
    expect(blockedBody.error.code).toBe('SECRET_IN_USE');
    expect(blockedBody.error.details.refs.map((r) => r.name)).toEqual(['gitverse']);
    // Запись не удалена.
    expect((await req(app, `/api/v2/secrets/${meta.id}?scope=instance`)).status).toBe(200);

    // Ссылку убрали — секрет удаляется.
    await registry.remove(entry.id);
    expect((await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' })).status)
      .toBe(204);
  });

  it('PROP-145 шаг 3a: envSecrets считается ссылкой — удаление → 409 SECRET_IN_USE', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'env-pat', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    // stdio-сервер держит значение переменной окружения в vault: в реестре —
    // только ссылка `envSecrets` (значение при удалении секрета пропало бы молча).
    const entry = await registry.add({
      name: 'gitea',
      config: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'gitea-mcp'],
        env: { GITEA_URL: 'https://gitea.example' },
        envSecrets: { GITEA_TOKEN: { secretId: meta.id } },
      },
      origin: 'instance',
    });

    const refs = await req(app, `/api/v2/secrets/${meta.id}/refs?scope=instance`);
    expect(refs.status).toBe(200);
    const refsBody = await refs.json() as {
      refs: Array<{ kind: string; name: string; scopeId: string | null; origin: string }>;
    };
    expect(refsBody.refs).toEqual([
      { kind: 'mcp', name: 'gitea', scopeId: null, origin: 'instance' },
    ]);

    const blocked = await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);
    const blockedBody = await blocked.json() as {
      error: { code: string; details: { refs: Array<{ name: string }> } };
    };
    expect(blockedBody.error.code).toBe('SECRET_IN_USE');
    expect(blockedBody.error.details.refs.map((r) => r.name)).toEqual(['gitea']);

    // Ссылку убрали — секрет удаляется.
    await registry.remove(entry.id);
    expect((await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' })).status)
      .toBe(204);
  });

  // -------------------------------------------------------------------------
  // PROP-145 «Ссылки из потребителей»: все виды потребителей, а не только MCP
  // -------------------------------------------------------------------------

  /** Стаб конфигов провайдеров (`providers/*.json`): только `name`/`apiKeyRef`. */
  const providersWith = (secretId: string, name = 'openai'): {
    list: () => Promise<ProviderConfig[]>;
  } => ({
    list: async () => [
      { name, type: 'openai', apiKeyRef: { secretId, scope: 'instance' } } as ProviderConfig,
    ],
  });

  it('refs: провайдер, SSH-ключ, вебхук, metrics/plugin/proxy и сессии', async () => {
    const storage = createMemoryStorage();

    // 1. Провайдер: ссылка — `ProviderConfig.apiKeyRef.secretId`.
    const providerSecret = await storage.secrets.create({
      name: 'openai-key',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const storeApp = makeApp(storage.secrets, {
      sshKeys: storage.sshKeys,
      webhooks: storage.webhooks,
      providers: providersWith(providerSecret.id),
    });
    const providerRes = await req(
      storeApp,
      `/api/v2/secrets/${providerSecret.id}/refs?scope=instance`,
    );
    expect(providerRes.status).toBe(200);
    const providerText = await providerRes.text();
    expect(providerText).not.toContain(SECRET_VALUE);
    expect(JSON.parse(providerText)).toEqual({
      refs: [{ kind: 'provider', name: 'openai', scopeId: null, origin: 'instance' }],
      total: 1,
    });
    // Удаление секрета, на который ссылается провайдер, — 409.
    const providerBlocked = await req(
      storeApp,
      `/api/v2/secrets/${providerSecret.id}?scope=instance`,
      { method: 'DELETE' },
    );
    expect(providerBlocked.status).toBe(409);
    expect((await providerBlocked.json() as { error: { code: string } }).error.code)
      .toBe('SECRET_IN_USE');

    // 2. SSH-ключ: материал ключа — в vault, в записи только `secretRef`.
    const key = await storage.sshKeys.create({
      name: 'deploy-key',
      privateKey: DUMMY_SSH_KEY,
    });
    const keySecretId = (await storage.sshKeys.listRaw())
      .find((item) => item.id === key.id)?.secretRef?.secretId;
    expect(keySecretId).toBeTruthy();
    const keyRes = await req(
      storeApp,
      `/api/v2/secrets/${keySecretId}/refs?scope=instance`,
    );
    expect(keyRes.status).toBe(200);
    const keyBody = await keyRes.json() as { refs: unknown[]; total: number };
    expect(keyBody.refs).toEqual([
      { kind: 'sshKey', name: 'deploy-key', id: key.id, scopeId: null, origin: 'instance' },
    ]);
    expect(keyBody.total).toBe(1);
    // Материал ключа в ответ не попадает.
    expect(JSON.stringify(keyBody)).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    const keyBlocked = await req(storeApp, `/api/v2/secrets/${keySecretId}?scope=instance`, {
      method: 'DELETE',
    });
    expect(keyBlocked.status).toBe(409);

    // 3. Вебхук: signing-секрет — в vault, в подписке только `secretRef`.
    const hook = await storage.webhooks.create(
      { label: 'deploy-hook', url: 'https://example.com/hooks' },
      'local',
    );
    const hookWriter = storage.webhooks as unknown as WebhookSecretRefWriter;
    const hookSecretId = (await hookWriter.listSecretPlacements())
      .find((item) => item.id === hook.id)?.secretId;
    expect(hookSecretId).toBeTruthy();
    const hookRes = await req(
      storeApp,
      `/api/v2/secrets/${hookSecretId}/refs?scope=instance`,
    );
    expect(hookRes.status).toBe(200);
    const hookText = await hookRes.text();
    // Значение signing-секрета не утекло в ответ.
    expect(hookText).not.toContain(hook.secret);
    expect((JSON.parse(hookText) as { refs: unknown[] }).refs).toEqual([
      { kind: 'webhook', label: 'deploy-hook', id: hook.id, scopeId: null, origin: 'instance' },
    ]);
    const hookBlocked = await req(storeApp, `/api/v2/secrets/${hookSecretId}?scope=instance`, {
      method: 'DELETE',
    });
    expect(hookBlocked.status).toBe(409);

    // 4. Системные записи: потребитель известен по конвенции имени.
    const nameApp = storeApp;
    for (const [name, expected] of [
      ['metrics-token', { kind: 'metrics', name: 'metrics-token', scopeId: null, origin: 'instance' }],
      ['plugin-token', { kind: 'plugin', name: 'plugin-token', scopeId: null, origin: 'instance' }],
      ['proxy-password', { kind: 'proxy', profile: 'default', scopeId: null, origin: 'instance' }],
      ['proxy-corp-password', { kind: 'proxy', profile: 'corp', scopeId: null, origin: 'instance' }],
    ] as const) {
      const created = await storage.secrets.create({
        name, scope: 'instance', kind: 'token', value: SECRET_VALUE, createdBy: 'system:instance',
      });
      const body = await (await req(
        nameApp,
        `/api/v2/secrets/${created.id}/refs?scope=instance`,
      )).json() as { refs: unknown[]; total: number };
      expect(body.refs, name).toEqual([expected]);
      expect(body.total, name).toBe(1);
      // Потребитель известен — удаление закрыто тем же 409.
      expect(
        (await req(nameApp, `/api/v2/secrets/${created.id}?scope=instance`, { method: 'DELETE' })).status,
        name,
      ).toBe(409);
    }

    // 5. Сессии: по ссылке на каждую (`id` + заголовок), без значений.
    const sessionApp = makeApp(storage.secrets, {
      sessions: {
        listLight: async () => [
          {
            id: 'sess_1',
            title: 'Правка конфига CI',
            obfuscationRefs: { '<<SECRET_1>>': { scope: 'instance', secretId: providerSecret.id } },
          },
          {
            id: 'sess_2',
            title: 'Ротация ключа',
            obfuscationRefs: { '<<SECRET_2>>': { scope: 'instance', secretId: providerSecret.id } },
          },
          {
            id: 'sess_3',
            title: 'Посторонняя сессия',
            obfuscationRefs: { '<<SECRET_3>>': { scope: 'instance', secretId: 'sec_other' } },
          },
        ],
      },
    });
    const sessionRes = await req(
      sessionApp,
      `/api/v2/secrets/${providerSecret.id}/refs?scope=instance`,
    );
    expect(sessionRes.status).toBe(200);
    const sessionBody = await sessionRes.json() as {
      refs: Array<{ kind: string; id?: string; title?: string }>;
      total: number;
    };
    expect(sessionBody.refs.map((ref) => ref.kind)).toEqual(['session', 'session']);
    expect(sessionBody.refs.map((ref) => ref.id)).toEqual(['sess_1', 'sess_2']);
    expect(sessionBody.refs.map((ref) => ref.title)).toEqual(['Правка конфига CI', 'Ротация ключа']);
    expect(sessionBody.total).toBe(2);
    expect(JSON.stringify(sessionBody)).not.toContain(SECRET_VALUE);

    // Сессия — тоже блокирующая ссылка для удаления.
    expect(
      (await req(sessionApp, `/api/v2/secrets/${providerSecret.id}?scope=instance`, { method: 'DELETE' }))
        .status,
    ).toBe(409);
  });

  it('refs: секрет без ссылок → пустой массив и total: 0', async () => {
    const storage = createMemoryStorage();
    const app = makeApp(storage.secrets, {
      sshKeys: storage.sshKeys,
      webhooks: storage.webhooks,
      providers: { list: async () => [] },
      sessions: { listLight: async () => [] },
    });
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'lonely', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const res = await req(app, `/api/v2/secrets/${meta.id}/refs?scope=instance`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_VALUE);
    expect(JSON.parse(text)).toEqual({ refs: [], total: 0 });

    // Ссылок нет — секрет удаляется.
    expect((await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' })).status)
      .toBe(204);
  });

  it('refs не считает ссылкой секрет другого скоупа', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'proj-secret', scope: 'project', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
    }, 'user-key')).json() as { id: string };

    // instance-запись ссылается на id проектного секрета — скоуп не совпал.
    await registry.add({
      name: 'mismatched',
      config: {
        type: 'sse',
        url: 'https://example.com/mcp',
        auth: { kind: 'secret', secretId: meta.id, scope: 'instance' },
      },
      origin: 'instance',
    });

    const refs = await req(app, `/api/v2/secrets/${meta.id}/refs?scope=project&project_id=p_own`, {
      token: 'user-key',
    });
    expect((await refs.json() as { refs: unknown[] }).refs).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // status
  // -------------------------------------------------------------------------

  it('status: счётчики по скоупам, doctor из maintenance, источник ключа', async () => {
    const app = makeApp();
    await postJson(app, '/api/v2/secrets', {
      name: 'inst', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    });
    await postJson(app, '/api/v2/secrets', {
      name: 'proj', scope: 'project', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
    }, 'user-key');

    const res = await req(app, '/api/v2/secrets/status');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_VALUE);
    const body = JSON.parse(text) as {
      counts: { instance: number; projects: number };
      masterKeySource: string;
      doctor: { status: string; detail: string | null };
      plaintextFindings: string[];
    };
    expect(body.counts).toEqual({ instance: 1, projects: 1 });
    // Порт без файлового ключа: источник — ни env, ни config, ни файл.
    expect(['none', 'file', 'env', 'config']).toContain(body.masterKeySource);
    // Проверка та же, что у `synth doctor` (in-memory материал зашифрован).
    expect(body.doctor.status).toBe('ok');
    expect(body.doctor.detail).toBeTruthy();
    expect(body.plaintextFindings).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Ротация мастер-ключа
  // -------------------------------------------------------------------------

  it('rotate-master-key: без confirm → 400, под ADMIN → значения читаются новым ключом', async () => {
    // Файловый порт: ротация идёт тем же кодом, что CLI (`rotateSecretsMasterKey`).
    // `dataDir` фабрике передаёт `makeApp` — без него ротация отказывает
    // `encryption_unavailable` (каталог данных обязателен).
    const fileSecrets = new VaultSecretStore({ dataDir });
    const app = makeApp(fileSecrets);

    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'master-rot', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const noConfirm = await postJson(app, '/api/v2/secrets/rotate-master-key', {});
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    const res = await postJson(app, '/api/v2/secrets/rotate-master-key', { confirm: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_VALUE);
    const body = JSON.parse(text) as { rotated: number; skipped: number };
    expect(body.rotated).toBe(1);
    expect(body.skipped).toBe(0);

    // Новый экземпляр порта читает значение ключом из перезаписанного `master.key`.
    const reopened = new VaultSecretStore({ dataDir });
    expect(await reopened.reveal({ scope: 'instance', projectId: null }, meta.id)).toBe(SECRET_VALUE);
  });

  it('rotate-master-key: в БД-контуре ротация идёт через порты и не теряет записи', async () => {
    // PROP-145: файловый путь (`rotateSecretsMasterKey`) перешифровал бы только
    // файловые стора и перезаписал `master.key` — записи БД остались бы под
    // старым ключом. Передан слой хранения — ротация идёт через порты
    // (`rotateStorageMasterKey`), поэтому backend хранения не важен.
    const storage = createMemoryStorage();
    // `master.key` — источник старого ключа ротации (env в тесте пуст).
    await resolveMasterKey({ dataDir, env: {} });
    const app = makeApp(storage.secrets, { storage, dataDir });
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'db-rot', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const res = await postJson(app, '/api/v2/secrets/rotate-master-key', { confirm: true });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(SECRET_VALUE);
    expect((JSON.parse(body) as { rotated: number }).rotated).toBe(1);
    // Ротация прошла по записи порта, а не мимо неё: значение читается.
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(SECRET_VALUE);
  });

  it('регрессия: после ротации долговечный порт видит новый ключ (vault + mcpRegistry на одном dataDir)', async () => {    // PROP-145: ротация перезаписывает `master.key` и сбрасывает процесс-глобальный
    // кэш ключа. Стор, живущий в том же процессе (он же обслуживает
    // `mcpRegistry` на том же `dataDir`), обязан перечитать ключ — иначе он
    // продолжал бы шифровать старым и записанное после ротации не читалось бы
    // ни им, ни новым процессом.
    const fileSecrets = new VaultSecretStore({ dataDir });
    const app = makeApp(fileSecrets);

    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'before-rotate', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };
    // Прогрев локального кэша ключа стора (создание выше его уже прогрело).
    expect(await fileSecrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(SECRET_VALUE);

    expect((await postJson(app, '/api/v2/secrets/rotate-master-key', { confirm: true })).status)
      .toBe(200);

    // 1. Тот же экземпляр порта читает перешифрованное значение.
    expect(await fileSecrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(SECRET_VALUE);

    // 2. Значение, созданное тем же экземпляром **после** ротации, читается
    // новым процессом: пишется оно уже новым ключом.
    const after = await (await postJson(app, '/api/v2/secrets', {
      name: 'after-rotate', scope: 'instance', kind: 'token', value: ROTATED_VALUE,
    })).json() as { id: string };
    const reopened = new VaultSecretStore({ dataDir });
    expect(await reopened.reveal({ scope: 'instance', projectId: null }, after.id))
      .toBe(ROTATED_VALUE);
  });

  it('rotate-master-key: ошибка ротации → 500 с машинным кодом и без значений', async () => {
    const app = makeApp(secrets, {
      rotateMasterKey: async () => {
        throw new Error('нет доступа к ключу');
      },
    });
    const res = await postJson(app, '/api/v2/secrets/rotate-master-key', { confirm: true });
    expect(res.status).toBe(500);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('rotation_failed');
    expect(body.error.message).not.toContain(SECRET_VALUE);
  });

  // -------------------------------------------------------------------------
  // Аудит
  // -------------------------------------------------------------------------

  it('журнал безопасности: scope vault, записи без значений', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'audited', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };
    await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, { name: 'audited-2' });
    await postJson(app, `/api/v2/secrets/${meta.id}/rotate?scope=instance`, { value: ROTATED_VALUE });
    await req(app, `/api/v2/secrets/${meta.id}?scope=instance`, { method: 'DELETE' });

    const entries = await audit.list();
    expect(entries.map((entry) => entry.action).sort()).toEqual(
      ['create', 'remove', 'rotate', 'update'].sort(),
    );
    for (const entry of entries) {
      expect(entry.scope).toBe('vault');
      expect(entry.actor).toBe('admin');
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain(SECRET_VALUE);
      expect(serialized).not.toContain(ROTATED_VALUE);
      // В снимках — только адрес записи, без материала/маски.
      expect(serialized).not.toContain('enc:v1:');
    }
  });

  // -------------------------------------------------------------------------
  // ADR-153 §5: переименование распространяется на историю сессий
  // -------------------------------------------------------------------------

  it('PATCH rename: объём выше лимита → 409 без изменений, force выполняет, отчёт в ответе', async () => {
    const preview = vi.fn(async () => ({
      sessions: 300,
      messages: 900,
      placeholders: 900,
      limit: 200,
      tooLarge: true,
    }));
    const propagate = vi.fn(async (_request: unknown) => ({
      affected: { sessions: 2, messages: 3, placeholders: 3 },
      failed: [],
    }));
    const app = makeApp(secrets, { secretRename: { preview, propagate } });
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'pat', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const refused = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      name: 'pat-v2',
    });
    expect(refused.status).toBe(409);
    const refusedBody = await refused.text();
    expect(refusedBody).toContain('SECRET_RENAME_TOO_LARGE');
    expect(refusedBody).toContain('300');
    expect(refusedBody).not.toContain(SECRET_VALUE);
    // Отказ пришёл до записи: имя не изменилось, распространения не было.
    expect(propagate).not.toHaveBeenCalled();
    expect((await secrets.get({ scope: 'instance', projectId: null }, meta.id))?.name).toBe('pat');

    const forced = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance&force=1`, {
      name: 'pat-v2',
    });
    expect(forced.status).toBe(200);
    const forcedBody = await forced.json() as {
      name: string;
      rename?: { affected: { sessions: number; messages: number } };
    };
    expect(forcedBody.name).toBe('pat-v2');
    expect(forcedBody.rename?.affected).toEqual({ sessions: 2, messages: 3, placeholders: 3 });
    expect(propagate).toHaveBeenCalledTimes(1);
    expect(propagate.mock.calls[0]?.[0]).toMatchObject({
      secretId: meta.id,
      fromName: 'pat',
      toName: 'pat-v2',
      force: true,
      skipLimitCheck: true,
    });
    expect(JSON.stringify(forcedBody)).not.toContain(SECRET_VALUE);
  });

  it('PATCH rename без шва распространения: ответ — метаданные без поля rename', async () => {
    const app = makeApp();
    const meta = await (await postJson(app, '/api/v2/secrets', {
      name: 'plain', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    })).json() as { id: string };

    const patched = await patchJson(app, `/api/v2/secrets/${meta.id}?scope=instance`, {
      name: 'plain-2',
    });

    expect(patched.status).toBe(200);
    const body = await patched.json() as { name: string; rename?: unknown };
    expect(body.name).toBe('plain-2');
    expect(body.rename).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // ADR-052: проектная проекция service-key (`allowedProjects`)
  //
  // Находка аудита раунда 4 §7: у `/api/v2/secrets*` проекция не применялась,
  // поэтому ключ с ролями `['ADMIN']` и `allowedProjects:['p_own']` управлял
  // секретами **любого** проекта. Проверяется шов фабрики (дефолт —
  // `checkServiceProjectProjection`), а не условие в обработчике.
  // -------------------------------------------------------------------------

  it('service-key с allowedProjects: чужой проект → 403 на чтение и любую мутацию', async () => {
    // Запись в чужом для ключа проекте заводит ADMIN (интерактивная кред).
    const foreign = await (await postJson(makeApp(), '/api/v2/secrets', {
      name: 'foreign-pat',
      scope: 'project',
      project_id: 'p_edit',
      kind: 'token',
      value: SECRET_VALUE,
    })).json() as { id: string };

    const app = makeApp(secrets, {}, { keyId: 'sk-p1', allowedProjects: ['p_own'] });
    const foreignScope = 'scope=project&project_id=p_edit';

    for (const [method, path, body] of [
      ['GET', `/api/v2/secrets?${foreignScope}`, undefined],
      ['GET', `/api/v2/secrets/${foreign.id}?${foreignScope}`, undefined],
      ['GET', `/api/v2/secrets/${foreign.id}/refs?${foreignScope}`, undefined],
      ['POST', '/api/v2/secrets', { name: 'intruder', scope: 'project', project_id: 'p_edit', kind: 'token', value: SECRET_VALUE }],
      ['PATCH', `/api/v2/secrets/${foreign.id}?${foreignScope}`, { name: 'hijacked' }],
      ['POST', `/api/v2/secrets/${foreign.id}/rotate?${foreignScope}`, { value: ROTATED_VALUE }],
      ['POST', `/api/v2/secrets/${foreign.id}/revoke?${foreignScope}`, undefined],
      ['POST', `/api/v2/secrets/${foreign.id}/restore?${foreignScope}`, undefined],
      ['DELETE', `/api/v2/secrets/${foreign.id}?${foreignScope}`, undefined],
    ] as const) {
      const res = await req(app, path, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `service-key ${method} ${path}`).toBe(403);
      expect((await res.json() as { error: { code: string } }).error.code, `${method} ${path}`)
        .toBe('PROJECT_FORBIDDEN');
    }

    // Запись не изменилась и не удалена.
    const meta = await secrets.get({ scope: 'project', projectId: 'p_edit' }, foreign.id);
    expect(meta?.name).toBe('foreign-pat');
  });

  it('service-key с allowedProjects: свой проект → 201/200 (граница не шире проекции)', async () => {
    const app = makeApp(secrets, {}, { keyId: 'sk-p1', allowedProjects: ['p_own'] });

    const created = await postJson(app, '/api/v2/secrets', {
      name: 'own-pat',
      scope: 'project',
      project_id: 'p_own',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    const meta = await created.json() as { id: string; projectId: string };

    const ownScope = 'scope=project&project_id=p_own';
    expect((await req(app, `/api/v2/secrets?${ownScope}`)).status).toBe(200);
    expect((await req(app, `/api/v2/secrets/${meta.id}?${ownScope}`)).status).toBe(200);
    expect((await req(app, `/api/v2/secrets/${meta.id}/refs?${ownScope}`)).status).toBe(200);
    expect((await req(app, `/api/v2/secrets/${meta.id}/rotate?${ownScope}`, {
      method: 'POST',
      body: JSON.stringify({ value: ROTATED_VALUE }),
    })).status).toBe(200);
  });

  it('service-key с allowedProjects: instance-скоуп и instance-операции → 403 (fail-closed)', async () => {
    // Инстансный секрет действует на весь инстанс (его подхватывают все
    // проекты), поэтому ключ, ограниченный проектом, им не управляет и не
    // перешифровывает мастер-ключ. `status` считает записи всех проектов.
    const app = makeApp(secrets, {}, { keyId: 'sk-p1', allowedProjects: ['p_own'] });
    for (const [method, path, body] of [
      ['GET', '/api/v2/secrets?scope=instance', undefined],
      ['GET', '/api/v2/secrets/status', undefined],
      ['POST', '/api/v2/secrets', { name: 'inst', scope: 'instance', kind: 'token', value: SECRET_VALUE }],
      ['POST', '/api/v2/secrets/rotate-master-key', { confirm: true }],
    ] as const) {
      const res = await req(app, path, {
        ...(method === 'GET' ? {} : { method }),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `service-key ${method} ${path}`).toBe(403);
      expect((await res.json() as { error: { code: string } }).error.code, `${method} ${path}`)
        .toBe('PROJECT_FORBIDDEN');
    }
  });

  it('service-key без allowedProjects: проекция не сужает (прежнее поведение)', async () => {
    const app = makeApp(secrets, {}, { keyId: 'sk-any' });
    const created = await postJson(app, '/api/v2/secrets', {
      name: 'any-pat',
      scope: 'project',
      project_id: 'p_edit',
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    expect((await req(app, '/api/v2/secrets?scope=project&project_id=p_edit')).status).toBe(200);
    expect((await req(app, '/api/v2/secrets/status')).status).toBe(200);
  });

  it('интерактивные креды: правило прежнее (EDITOR своего проекта — 201, чужой — 403)', async () => {
    // Проекция — не RBAC: `developer` (editor в `p_edit`) заводит секрет, а
    // посторонний в `p_foreign` — нет. Обычные пользователи не затронуты.
    const editor = await postJson(makeApp(), '/api/v2/secrets', {
      name: 'editor-pat',
      scope: 'project',
      project_id: 'p_edit',
      kind: 'token',
      value: SECRET_VALUE,
    }, 'user-key');
    expect(editor.status).toBe(201);

    const stranger = await postJson(makeApp(), '/api/v2/secrets', {
      name: 'stranger-pat',
      scope: 'project',
      project_id: 'p_foreign',
      kind: 'token',
      value: SECRET_VALUE,
    }, 'user-key');
    expect(stranger.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// PROP-154: архив проекта — мутации секретов проектного скоупа запрещены (409)
// ---------------------------------------------------------------------------

describe('Secrets API — PROP-154: архив проекта', () => {
  let dir: string;
  let repo: MemoryVaultSecretRepository;

  interface ArchivedProjectStore {
    load(id: string): Promise<{ archivedAt?: string } | null>;
  }

  const appWith = (projectStore?: ArchivedProjectStore): Hono => {
    const app = new Hono();
    app.route('/api/v2/secrets', createSecretsRoutes(createMockAuth(), repo, {
      dataDir: dir,
      env: {},
      canReadProject: async (_c, projectId) => projectRoleOf(_c, projectId) !== null,
      canEditProject: async (_c, projectId) => {
        const role = projectRoleOf(_c, projectId);
        return role === 'owner' || role === 'editor';
      },
      ...(projectStore ? { projectStore } : {}),
    }));
    return app;
  };

  const call = (
    app: Hono,
    path: string,
    method: string,
    body?: unknown,
    token = 'user-key',
  ): Promise<Response> => Promise.resolve(app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-secrets-archive-'));
    repo = new MemoryVaultSecretRepository();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('проектный скоуп: create/patch/rotate/revoke/restore/delete архивного проекта → 409 PROJECT_ARCHIVED', async () => {
    // Секрет заводится, пока проект активен.
    const active = appWith();
    const created = await call(active, '/api/v2/secrets', 'POST', {
      name: 'arch-pat', scope: 'project', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
    const meta = await created.json() as { id: string };

    const archivedStore: ArchivedProjectStore = {
      load: async (id: string) => (id === 'p_own' ? { archivedAt: '2026-01-01T00:00:00Z' } : null),
    };
    const app = appWith(archivedStore);
    const scoped = (suffix = '') =>
      `/api/v2/secrets/${meta.id}${suffix}?scope=project&project_id=p_own`;

    const attempts: Array<[string, string, unknown?]> = [
      ['POST', '/api/v2/secrets', {
        name: 'intruder', scope: 'project', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
      }],
      ['PATCH', scoped(), { name: 'renamed' }],
      ['POST', scoped('/rotate'), { value: ROTATED_VALUE }],
      ['POST', scoped('/revoke'), {}],
      ['POST', scoped('/restore'), {}],
      ['DELETE', scoped(), undefined],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(app, path, method, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect((await res.json() as { error: { code: string } }).error.code, `${method} ${path}`)
        .toBe('PROJECT_ARCHIVED');
    }
    // Запись не тронута: та же мета, значение читается исходным.
    const kept = await repo.get({ scope: 'project', projectId: 'p_own' }, meta.id);
    expect(kept?.name).toBe('arch-pat');
    expect(await repo.reveal({ scope: 'project', projectId: 'p_own' }, meta.id)).toBe(SECRET_VALUE);
    // Чтение метаданных архивного проектного секрета разрешено.
    expect((await call(app, `/api/v2/secrets/${meta.id}?scope=project&project_id=p_own`, 'GET')).status)
      .toBe(200);
  });

  it('инстансный скоуп архив проекта не блокирует', async () => {
    const app = appWith({ load: async () => ({ archivedAt: '2026-01-01T00:00:00Z' }) });
    const created = await call(app, '/api/v2/secrets', 'POST', {
      name: 'inst-ok', scope: 'instance', kind: 'token', value: SECRET_VALUE,
    }, 'admin-key');
    expect(created.status).toBe(201);
    const meta = await created.json() as { id: string };
    expect((await call(app, `/api/v2/secrets/${meta.id}/rotate?scope=instance`, 'POST', {
      value: ROTATED_VALUE,
    }, 'admin-key')).status).toBe(200);
    expect((await call(app, `/api/v2/secrets/${meta.id}?scope=instance`, 'DELETE', undefined, 'admin-key'))
      .status).toBe(204);
  });

  it('активный проект работает как раньше (контроль)', async () => {
    const app = appWith({ load: async () => ({ archivedAt: undefined }) });
    const created = await call(app, '/api/v2/secrets', 'POST', {
      name: 'ok-pat', scope: 'project', project_id: 'p_own', kind: 'token', value: SECRET_VALUE,
    });
    expect(created.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// Событие `secrets.updated` (ADR-151/PROP-145): мутация vault → хук публикации
// ---------------------------------------------------------------------------

describe('Secrets API — onSecretsChanged (событие secrets.updated)', () => {
  it('create/update/rotate/revoke/restore/delete зовут хук; значения и маски в payload нет', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-secrets-events-'));
    try {
      const repo = new MemoryVaultSecretRepository();
      const calls: Array<Record<string, unknown>> = [];
      const app = new Hono();
      app.route('/api/v2/secrets', createSecretsRoutes(
        createMockAuth(),
        repo,
        {
          dataDir: dir,
          env: {},
          onSecretsChanged: (info) => { calls.push(info as unknown as Record<string, unknown>); },
        },
      ));
      const jsonReq = (path: string, method: string, body?: unknown) =>
        app.request(path, {
          method,
          headers: {
            Authorization: 'Bearer admin-key',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

      const created = await jsonReq('/api/v2/secrets', 'POST', {
        name: 'evt-secret',
        scope: 'instance',
        kind: 'token',
        value: SECRET_VALUE,
      });
      expect(created.status).toBe(201);
      const meta = await created.json() as { id: string; mask: string };

      expect((await jsonReq(`/api/v2/secrets/${meta.id}?scope=instance`, 'PATCH', { description: 'd' })).status).toBe(200);
      expect((await jsonReq(`/api/v2/secrets/${meta.id}/rotate?scope=instance`, 'POST', { value: ROTATED_VALUE })).status).toBe(200);
      expect((await jsonReq(`/api/v2/secrets/${meta.id}/revoke?scope=instance`, 'POST')).status).toBe(200);
      expect((await jsonReq(`/api/v2/secrets/${meta.id}/restore?scope=instance`, 'POST')).status).toBe(200);
      expect((await jsonReq(`/api/v2/secrets/${meta.id}?scope=instance`, 'DELETE')).status).toBe(204);

      expect(calls.map((c) => c.action)).toEqual(['create', 'update', 'rotate', 'revoke', 'restore', 'delete']);
      for (const call of calls) {
        expect(call).toMatchObject({ scope: 'instance', projectId: null, secretId: meta.id });
      }
      // Входной хук получает адресацию записи (нужна вызывающему), но в
      // событие шины уходит только `{ action }` (см. secrets-events.test.ts);
      // ни значения, ни маски, ни имени секрета нет (инвариант 13).
      const serialized = JSON.stringify(calls);
      expect(serialized).not.toContain(SECRET_VALUE);
      expect(serialized).not.toContain(ROTATED_VALUE);
      expect(serialized).not.toContain(meta.mask);
      expect(serialized).not.toContain('evt-secret');
      expect(Object.keys(calls[0]!).sort()).toEqual(['action', 'projectId', 'scope', 'secretId']);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('без onSecretsChanged мутации работают как раньше (хук необязателен)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-secrets-events-'));
    try {
      const repo = new MemoryVaultSecretRepository();
      const app = new Hono();
      app.route('/api/v2/secrets', createSecretsRoutes(createMockAuth(), repo, { dataDir: dir, env: {} }));
      const res = await app.request('/api/v2/secrets', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'no-hook', scope: 'instance', kind: 'token', value: SECRET_VALUE }),
      });
      expect(res.status).toBe(201);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
