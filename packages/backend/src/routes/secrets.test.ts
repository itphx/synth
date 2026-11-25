/**
 * PROP-145 (шаг 2b): HTTP-контур секретов («Секреты») — managed-матрица доступа.
 *
 * Проверяется backend-обвязка (`createSecretsRoutes`) на **реальном** резолвере
 * прав проекта (`createProjectAccess` + `ProjectStore`), то есть те же правила,
 * что у остальных проектных ресурсов PROP-133:
 *
 * - instance-скоуп: `ADMIN` — чтение и запись; `LEAD`/`AUDITOR` — только чтение
 *   (сквозной обзор); `USER` — 403 на чтение и на мутации;
 * - project-скоуп: `OWNER`/`EDITOR` — запись, `VIEWER` — чтение, чужой проект —
 *   403 (инвариант 21: чтение прав на изменение не даёт);
 * - `POST /secrets/rotate-master-key` — только `ADMIN` (`LEAD`/`AUDITOR` — 403);
 * - **значение секрета не появляется ни в одном ответе** (наружу идёт
 *   `VaultSecretMeta` с необратимой маской), в том числе в списке, после
 *   ротации значения и в `refs`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpRegistryStore, ProjectStore, VaultSecretStore } from '@itphx/synth-core';
import { ProjectRole } from '@itphx/synth-shared';
import type { Project, User } from '@itphx/synth-shared';
import { createSecretsRoutes } from './secrets.js';

/** Значение секрета: не должно встречаться ни в одном HTTP-ответе. */
const SECRET_VALUE = 'test-token-do-not-leak-ghp_0123456789';
const ROTATED_VALUE = 'test-token-rotated-do-not-leak-ghp_9876543210';

const USERS: Record<string, User> = {
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] } as User,
  lead: { id: 'lead', username: 'lead', roles: ['LEAD'] } as User,
  auditor: { id: 'auditor', username: 'auditor', roles: ['AUDITOR'] } as User,
  dev: { id: 'dev', username: 'dev', roles: ['USER'] } as User,
  owner: { id: 'owner', username: 'owner', roles: ['USER'] } as User,
  editor: { id: 'editor', username: 'editor', roles: ['USER'] } as User,
  viewer: { id: 'viewer', username: 'viewer', roles: ['USER'] } as User,
  stranger: { id: 'stranger', username: 'stranger', roles: ['USER'] } as User,
};

function userFromHeader(header: string | undefined): User | null {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return match ? USERS[match[1]!] ?? null : null;
}

/** Mock AuthKit: состав тот же, что у backend (пользователь — из контекста). */
function createMockKit() {
  return {
    requireAuth: async (c: Context, next: Next) => {
      const user = userFromHeader(c.req.header('Authorization'));
      if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
      c.set('user' as never, user as never);
      await next();
    },
    getCurrentUser: async (c: Context) => userFromHeader(c.req.header('Authorization')),
    isAdmin: (c: { get(key: 'user'): unknown }) =>
      ((c.get('user') as User | undefined)?.roles ?? []).includes('ADMIN'),
    hasRole: (c: { get(key: 'user'): unknown }, ...roles: string[]) =>
      roles.some((role) => ((c.get('user') as User | undefined)?.roles ?? []).includes(role)),
  };
}

describe('Secrets API — managed-матрица доступа (PROP-145 шаг 2b)', () => {
  let dataDir: string;
  let secrets: VaultSecretStore;
  let projectStore: ProjectStore;
  let teamProject: Project;
  let foreignProject: Project;

  const app = (): Hono => {
    const hono = new Hono();
    hono.route('/api/v2/secrets', createSecretsRoutes(createMockKit() as never, {
      secrets,
      projectStore: projectStore as never,
      options: {
        // Реестр MCP на том же `dataDir`, что и vault (источник ссылок шага 2b).
        mcpRegistry: new McpRegistryStore({ dataDir }),
        // Каталог данных — ротация мастер-ключа (`POST /secrets/rotate-master-key`).
        dataDir,
        // Пустое env: тест не зависит от `SYNTH_SECRET_KEY` машины.
        env: {},
      },
    }));
    return hono;
  };

  /** Запрос от имени пользователя (`Bearer <user>`) с JSON-телом. */
  const req = (
    path: string,
    user: keyof typeof USERS,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> =>
    Promise.resolve(app().request(path, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${user}`,
        'Content-Type': 'application/json',
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }));

  /** Создать секрет и вернуть его метаданные (значение в ответе не должно быть). */
  const create = async (
    user: keyof typeof USERS,
    body: Record<string, unknown>,
  ): Promise<{ status: number; meta: { id: string; name: string; scope: string; projectId: string | null } }> => {
    const res = await req('/api/v2/secrets', user, { method: 'POST', body });
    const text = await res.text();
    expect(text, 'значение секрета не должно попадать в ответ').not.toContain(SECRET_VALUE);
    return {
      status: res.status,
      meta: (res.status === 201 ? JSON.parse(text) : {}) as {
        id: string; name: string; scope: string; projectId: string | null;
      },
    };
  };

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-secrets-'));
    secrets = new VaultSecretStore({ dataDir });
    projectStore = new ProjectStore({ dataDir });

    // `p_team`: владелец `owner`, редактор `editor`, читатель `viewer`
    // (инвариант 21 — `VIEWER` читает, но не мутирует).
    teamProject = projectStore.create('Team', 'owner');
    teamProject.members['editor'] = ProjectRole.EDITOR;
    teamProject.members['viewer'] = ProjectRole.VIEWER;
    await projectStore.save(teamProject);

    // `p_foreign`: чужой проект — у `stranger` роль `owner`, остальные — никто.
    foreignProject = projectStore.create('Foreign', 'stranger');
    await projectStore.save(foreignProject);
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // -------------------------------------------------------------------------
  // instance-скоуп
  // -------------------------------------------------------------------------

  it('instance: ADMIN читает и пишет, значение не попадает в ответы', async () => {
    const created = await create('admin', {
      name: 'instance-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      kind_spec: { header: 'Authorization', prefix: 'Bearer ' },
    });
    expect(created.status).toBe(201);
    expect(created.meta.scope).toBe('instance');
    expect(created.meta.projectId).toBeNull();

    const list = await req('/api/v2/secrets?scope=instance', 'admin');
    expect(list.status).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain(SECRET_VALUE);
    const listBody = JSON.parse(listText) as { secrets: Array<{ id: string }>; total: number };
    expect(listBody.total).toBe(1);
    expect(listBody.secrets.map((secret) => secret.id)).toEqual([created.meta.id]);

    const one = await req(`/api/v2/secrets/${created.meta.id}?scope=instance`, 'admin');
    expect(one.status).toBe(200);
    expect(await one.text()).not.toContain(SECRET_VALUE);

    const status = await req('/api/v2/secrets/status', 'admin');
    expect(status.status).toBe(200);
    expect(await status.text()).not.toContain(SECRET_VALUE);

    const refs = await req(`/api/v2/secrets/${created.meta.id}/refs?scope=instance`, 'admin');
    expect(refs.status).toBe(200);
    expect(await refs.text()).not.toContain(SECRET_VALUE);
  });

  it('instance: LEAD и AUDITOR читают, но не мутируют', async () => {
    await create('admin', {
      name: 'instance-ro',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    });

    for (const reader of ['lead', 'auditor'] as const) {
      const list = await req('/api/v2/secrets?scope=instance', reader);
      expect(list.status, reader).toBe(200);
      expect(await list.text(), reader).not.toContain(SECRET_VALUE);
      expect((await req('/api/v2/secrets/status', reader)).status, reader).toBe(200);
      // Мутации закрыты: писатель instance-скоупа — только ADMIN.
      for (const mutation of [
        { method: 'POST', path: '/api/v2/secrets', body: { name: `by-${reader}`, scope: 'instance', kind: 'token', value: SECRET_VALUE } },
        { method: 'POST', path: '/api/v2/secrets/rotate-master-key', body: { confirm: true } },
      ] as const) {
        const denied = await req(mutation.path, reader, { method: mutation.method, body: mutation.body });
        expect(denied.status, `${reader} ${mutation.method} ${mutation.path}`).toBe(403);
        expect((await denied.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
      }
    }
  });

  it('instance: USER получает 403 на чтение, статус и мутации', async () => {
    await create('admin', {
      name: 'instance-hidden',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    });

    for (const [method, path, body] of [
      ['GET', '/api/v2/secrets?scope=instance', undefined],
      ['GET', '/api/v2/secrets/status', undefined],
      ['GET', '/api/v2/secrets/sec_unknown?scope=instance', undefined],
      ['POST', '/api/v2/secrets', { name: 'user-instance', scope: 'instance', kind: 'token', value: SECRET_VALUE }],
      ['POST', '/api/v2/secrets/rotate-master-key', { confirm: true }],
    ] as const) {
      const res = await req(path, 'dev', { method, ...(body ? { body } : {}) });
      expect(res.status, `dev ${method} ${path}`).toBe(403);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  });

  // -------------------------------------------------------------------------
  // project-скоуп
  // -------------------------------------------------------------------------

  it('project: OWNER и EDITOR пишут, VIEWER читает, значение не утекает', async () => {
    const owned = await create('owner', {
      name: 'owner-pat',
      scope: 'project',
      project_id: teamProject.id,
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(owned.status).toBe(201);
    expect(owned.meta.scope).toBe('project');
    expect(owned.meta.projectId).toBe(teamProject.id);

    // EDITOR создаёт и ротирует свою запись проекта (право редактирования).
    const edited = await create('editor', {
      name: 'editor-pat',
      scope: 'project',
      project_id: teamProject.id,
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(edited.status).toBe(201);
    const rotated = await req(
      `/api/v2/secrets/${edited.meta.id}/rotate?scope=project&project_id=${teamProject.id}`,
      'editor',
      { method: 'POST', body: { value: ROTATED_VALUE } },
    );
    expect(rotated.status).toBe(200);
    const rotatedText = await rotated.text();
    expect(rotatedText).not.toContain(ROTATED_VALUE);
    expect(rotatedText).not.toContain(SECRET_VALUE);

    // VIEWER читает оба секрета, но не мутирует (инвариант 21).
    const listPath = `/api/v2/secrets?scope=project&project_id=${teamProject.id}`;
    const viewerList = await req(listPath, 'viewer');
    expect(viewerList.status).toBe(200);
    const viewerText = await viewerList.text();
    expect(viewerText).not.toContain(SECRET_VALUE);
    expect(viewerText).not.toContain(ROTATED_VALUE);
    expect((JSON.parse(viewerText) as { total: number }).total).toBe(2);
    expect((await req(
      `/api/v2/secrets/${owned.meta.id}?scope=project&project_id=${teamProject.id}`,
      'viewer',
    )).status).toBe(200);

    for (const [method, path, body] of [
      ['POST', '/api/v2/secrets', { name: 'viewer-pat', scope: 'project', project_id: teamProject.id, kind: 'token', value: SECRET_VALUE }],
      ['PATCH', `/api/v2/secrets/${owned.meta.id}?scope=project&project_id=${teamProject.id}`, { name: 'renamed' }],
      ['POST', `/api/v2/secrets/${owned.meta.id}/rotate?scope=project&project_id=${teamProject.id}`, { value: ROTATED_VALUE }],
      ['DELETE', `/api/v2/secrets/${owned.meta.id}?scope=project&project_id=${teamProject.id}`, undefined],
    ] as const) {
      const denied = await req(path, 'viewer', { method, ...(body ? { body } : {}) });
      expect(denied.status, `viewer ${method} ${path}`).toBe(403);
    }

    // Запись VIEWER'а не изменилась.
    const after = await req(
      `/api/v2/secrets/${owned.meta.id}?scope=project&project_id=${teamProject.id}`,
      'owner',
    );
    expect((await after.json() as { name: string }).name).toBe('owner-pat');
  });

  it('project: чужой проект → 403 на чтение и запись; AUDITOR на мутации → 403', async () => {
    const foreign = await create('stranger', {
      name: 'foreign-pat',
      scope: 'project',
      project_id: foreignProject.id,
      kind: 'token',
      value: SECRET_VALUE,
    });
    expect(foreign.status).toBe(201);

    const foreignPath = `/api/v2/secrets?scope=project&project_id=${foreignProject.id}`;
    for (const [method, path, body] of [
      ['GET', foreignPath, undefined],
      ['POST', '/api/v2/secrets', { name: 'intruder', scope: 'project', project_id: foreignProject.id, kind: 'token', value: SECRET_VALUE }],
      ['POST', `/api/v2/secrets/${foreign.meta.id}/rotate?scope=project&project_id=${foreignProject.id}`, { value: ROTATED_VALUE }],
      ['DELETE', `/api/v2/secrets/${foreign.meta.id}?scope=project&project_id=${foreignProject.id}`, undefined],
    ] as const) {
      const denied = await req(path, 'dev', { method, ...(body ? { body } : {}) });
      expect(denied.status, `dev ${method} ${path}`).toBe(403);
    }

    // AUDITOR: сквозное чтение есть, мутации нет — ни instance, ни project.
    const auditorRead = await req(foreignPath, 'auditor');
    expect(auditorRead.status).toBe(200);
    expect(await auditorRead.text()).not.toContain(SECRET_VALUE);
    for (const [method, path, body] of [
      ['DELETE', `/api/v2/secrets/${foreign.meta.id}?scope=project&project_id=${foreignProject.id}`, undefined],
      ['POST', `/api/v2/secrets/${foreign.meta.id}/rotate?scope=project&project_id=${foreignProject.id}`, { value: ROTATED_VALUE }],
    ] as const) {
      const denied = await req(path, 'auditor', { method, ...(body ? { body } : {}) });
      expect(denied.status, `auditor ${method} ${path}`).toBe(403);
    }

    // ADMIN — сквозной доступ к чужому проекту.
    expect((await req(foreignPath, 'admin')).status).toBe(200);
  });

  it('project: скоуп — часть адреса (PROJECT_REQUIRED / SCOPE_MISMATCH)', async () => {
    const missing = await req('/api/v2/secrets', 'owner', {
      method: 'POST',
      body: { name: 'no-project', scope: 'project', kind: 'token', value: SECRET_VALUE },
    });
    expect(missing.status).toBe(400);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe('PROJECT_REQUIRED');

    const mismatch = await req('/api/v2/secrets', 'admin', {
      method: 'POST',
      body: { name: 'scope-mismatch', scope: 'instance', project_id: teamProject.id, kind: 'token', value: SECRET_VALUE },
    });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json() as { error: { code: string } }).error.code).toBe('SCOPE_MISMATCH');

    const listMissing = await req('/api/v2/secrets?scope=project', 'admin');
    expect(listMissing.status).toBe(400);
    expect((await listMissing.json() as { error: { code: string } }).error.code)
      .toBe('PROJECT_REQUIRED');
  });

  // -------------------------------------------------------------------------
  // Удаление используемого секрета
  // -------------------------------------------------------------------------

  it('DELETE используемого секрета → 409 SECRET_IN_USE (ссылка из реестра MCP)', async () => {
    const meta = (await create('admin', {
      name: 'used-by-mcp',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    })).meta;
    await new McpRegistryStore({ dataDir }).add({
      name: 'gitverse',
      config: {
        type: 'sse',
        url: 'https://example.com/mcp',
        auth: { kind: 'secret', secretId: meta.id, scope: 'instance' },
      },
      origin: 'instance',
    });

    const blocked = await req(`/api/v2/secrets/${meta.id}?scope=instance`, 'admin', {
      method: 'DELETE',
    });
    expect(blocked.status).toBe(409);
    const body = await blocked.json() as { error: { code: string } };
    expect(body.error.code).toBe('SECRET_IN_USE');
  });

  // -------------------------------------------------------------------------
  // Ротация мастер-ключа
  // -------------------------------------------------------------------------

  it('rotate-master-key: ADMIN → 200, LEAD → 403, без confirm → 400', async () => {
    const meta = (await create('admin', {
      name: 'before-rotation',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
    })).meta;

    const noConfirm = await req('/api/v2/secrets/rotate-master-key', 'admin', {
      method: 'POST',
      body: {},
    });
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json() as { error: { code: string } }).error.code)
      .toBe('VALIDATION_ERROR');

    for (const denied of ['lead', 'auditor', 'dev'] as const) {
      const res = await req('/api/v2/secrets/rotate-master-key', denied, {
        method: 'POST',
        body: { confirm: true },
      });
      expect(res.status, denied).toBe(403);
    }

    const rotated = await req('/api/v2/secrets/rotate-master-key', 'admin', {
      method: 'POST',
      body: { confirm: true },
    });
    expect(rotated.status).toBe(200);
    const text = await rotated.text();
    expect(text).not.toContain(SECRET_VALUE);
    expect(JSON.parse(text) as { rotated: number; skipped: number }).toEqual({
      rotated: 1,
      skipped: 0,
    });

    // Значение живо: и в том же процессе (порт инстанса), и метаданными наружу.
    expect(await secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(SECRET_VALUE);
    expect((await req(`/api/v2/secrets/${meta.id}?scope=instance`, 'admin')).status).toBe(200);
  });
});
