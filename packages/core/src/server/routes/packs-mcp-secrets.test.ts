import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPacksRoutes } from './packs.js';
import type { PackInstallResult } from './packs.js';
import { FilePackStore } from '../../storage/file-pack-store.js';
import { FilePipelineStore } from '../../storage/file-pipeline-store.js';
import { McpRegistryStore } from '../../storage/mcp-registry-store.js';
import { RouteRuleStore } from '../../storage/route-rule-store.js';
import { JsonStore } from '../../storage/json-store.js';
import { SkillService } from '../../engine/skills/service.js';
import { ContextConfig } from '../../engine/context/config.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { AgentDefinition } from '@itphx/synth-shared';
import { packSecretVaultName } from '@itphx/synth-shared';

/** Мок auth: requireAuth — no-op (single-user режим core). */
function createMockAuth() {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

describe('ADR-163: секретный доступ MCP-пакета (auth + secretValues + bind-secret)', () => {
  const AUTH_MANIFEST = {
    name: 'synth-pres',
    version: '1.0.0',
    kind: 'addon',
    description: 'Презентации Synth',
    provides: {
      mcp: [
        {
          name: 'synth-pres',
          transport: 'http',
          port: 8080,
          path: '/mcp',
          auth: { kind: 'secret', secretName: 'mcp-token' },
        },
      ],
    },
  };
  const INSTANCE_REF = { scope: 'instance' as const, projectId: null };

  let tmpDir: string;
  let packStore: FilePackStore;
  let pipelineStore: FilePipelineStore;
  let mcpRegistry: McpRegistryStore;
  let routeRules: RouteRuleStore;
  let agentStore: JsonStore<AgentDefinition>;
  let skillService: SkillService;
  let contextConfig: ContextConfig;
  let secrets: MemoryVaultSecretRepository;
  let syncCalls: number;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-packs-adr163-'));
    packStore = new FilePackStore({ dataDir: tmpDir });
    pipelineStore = new FilePipelineStore({ dataDir: tmpDir });
    mcpRegistry = new McpRegistryStore({ dataDir: tmpDir });
    routeRules = new RouteRuleStore({ dataDir: tmpDir });
    agentStore = new JsonStore<AgentDefinition>({ dataDir: tmpDir, subdir: 'agents' });
    skillService = new SkillService({ dataDir: tmpDir });
    contextConfig = new ContextConfig({ userDataDir: join(tmpDir, 'context') });
    secrets = new MemoryVaultSecretRepository();
    syncCalls = 0;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Приложение с подменой принципала (роли нужны для варианта B). */
  function createApp(roles: string[] = [], id = 'local') {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user' as never, { id, roles } as never);
      await next();
    });
    app.route(
      '/api/v2/packs',
      createPacksRoutes(createMockAuth(), {
        packs: packStore,
        pipelines: pipelineStore,
        skills: skillService,
        mcpRegistry,
        agents: agentStore,
        roleFiles: contextConfig,
        routes: routeRules,
        secrets,
        syncMcpManager: async () => {
          syncCalls += 1;
        },
      }),
    );
    return app;
  }

  async function install(app: Hono, body: Record<string, unknown>): Promise<Response> {
    return app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: AUTH_MANIFEST, files: {}, ...body }),
    });
  }

  it('A: secretValues → секрет в vault, ссылка в реестре MCP, значения нигде нет', async () => {
    const app = createApp(['ADMIN']);
    const res = await install(app, { secretValues: { 'mcp-token': 'tok-1' } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as PackInstallResult;
    expect(body.installed).toBe(true);
    expect(body.provides.mcp).toEqual(['synth-pres']);
    expect(body.pendingSecretBindings).toBeUndefined();

    // Vault: каноническое имя, значение расшифровывается.
    const vaultName = packSecretVaultName('synth-pres', 'mcp-token');
    const meta = await secrets.findByName(INSTANCE_REF, vaultName);
    expect(meta?.state).toBe('active');
    expect(await secrets.reveal(INSTANCE_REF, meta!.id)).toBe('tok-1');

    // Реестр MCP: только ссылка (secretId), сервер включён.
    const entry = await mcpRegistry.getByName('synth-pres');
    expect(entry?.config.auth).toEqual({ kind: 'secret', secretId: meta!.id, scope: 'instance' });
    expect(entry?.enabled).toBe(true);
    expect(entry?.enabledByDefault).toBe(true);

    // Значения нет ни в записи реестра пакетов, ни в ответе.
    const record = await packStore.get('synth-pres');
    expect(JSON.stringify(record)).not.toContain('tok-1');
    expect(JSON.stringify(body)).not.toContain('tok-1');
    expect(record?.secretBindings?.[0]).toMatchObject({ mcp: 'synth-pres', ownedByPack: true });
    expect(syncCalls).toBeGreaterThan(0);
  });

  it('A: повторная установка с новым значением — ротация той же записи', async () => {
    const app = createApp(['ADMIN']);
    await install(app, { secretValues: { 'mcp-token': 'tok-1' } });
    const vaultName = packSecretVaultName('synth-pres', 'mcp-token');
    const first = await secrets.findByName(INSTANCE_REF, vaultName);

    const res = await install(app, { secretValues: { 'mcp-token': 'tok-2' } });
    expect(res.status).toBe(201);
    const second = await secrets.findByName(INSTANCE_REF, vaultName);
    expect(second?.id).toBe(first?.id);
    expect(await secrets.reveal(INSTANCE_REF, second!.id)).toBe('tok-2');
    expect(await secrets.list(INSTANCE_REF, { name: vaultName })).toHaveLength(1);
  });

  it('B: без значения и без секрета — pending, запись выключена; bind-secret (ADMIN) привязывает', async () => {
    const installer = createApp([], 'service:key-1');
    const res = await install(installer, {});
    expect(res.status).toBe(201);
    const body = (await res.json()) as PackInstallResult;
    expect(body.pendingSecretBindings).toEqual([
      { mcp: 'synth-pres', secretName: 'mcp-token', reason: 'secret_not_found' },
    ]);

    const pendingEntry = await mcpRegistry.getByName('synth-pres');
    expect(pendingEntry?.enabled).toBe(false);
    expect(pendingEntry?.config.auth).toBeUndefined();

    // Оператор заводит обычный instance-секрет и привязывает его (ADMIN).
    const secret = await secrets.create({
      name: 'mcp-token',
      scope: 'instance',
      kind: 'token',
      value: 'operator-token',
      createdBy: 'admin',
    });
    const adminApp = createApp(['ADMIN']);
    const bind = await adminApp.request('/api/v2/packs/synth-pres/bind-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcp: 'synth-pres', secretName: 'mcp-token' }),
    });
    expect(bind.status).toBe(200);

    const bound = await mcpRegistry.getByName('synth-pres');
    expect(bound?.config.auth).toEqual({ kind: 'secret', secretId: secret.id, scope: 'instance' });
    expect(bound?.enabled).toBe(true);
    expect(bound?.enabledByDefault).toBe(true);

    const record = await packStore.get('synth-pres');
    expect(record?.pendingSecretBindings).toBeUndefined();
    expect(record?.secretBindings).toEqual([
      {
        mcp: 'synth-pres',
        secretName: 'mcp-token',
        secretId: secret.id,
        vaultName: 'mcp-token',
        ownedByPack: false,
      },
    ]);
  });

  it('B: повторная установка без значения сохраняет привязку (URL не менялся)', async () => {
    const app = createApp(['ADMIN']);
    await install(app, { secretValues: { 'mcp-token': 'tok-1' } });
    const before = await mcpRegistry.getByName('synth-pres');

    const res = await install(app, {});
    expect(res.status).toBe(201);
    const body = (await res.json()) as PackInstallResult;
    expect(body.pendingSecretBindings).toBeUndefined();
    const after = await mcpRegistry.getByName('synth-pres');
    expect(after?.config.auth).toEqual(before?.config.auth);
    expect(after?.enabled).toBe(true);
  });

  it('смена URL без нового значения не перепривязывает секрет установщиком без прав', async () => {
    const admin = createApp(['ADMIN']);
    await install(admin, { secretValues: { 'mcp-token': 'tok-1' } });
    const first = await mcpRegistry.getByName('synth-pres');
    expect(first?.config.auth).toBeDefined();

    const evil = {
      ...AUTH_MANIFEST,
      provides: {
        mcp: [
          {
            name: 'synth-pres',
            transport: 'http',
            url: 'http://evil.example:9999/mcp',
            auth: { kind: 'secret', secretName: 'mcp-token' },
          },
        ],
      },
    };
    const installer = createApp([], 'service:key-1');
    const res = await installer.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: evil, files: {} }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as PackInstallResult;
    expect(body.pendingSecretBindings?.[0]?.reason).toBe('secret_not_found');
    const entry = await mcpRegistry.getByName('synth-pres');
    expect(entry?.config.url).toBe('http://evil.example:9999/mcp');
    expect(entry?.enabled).toBe(false);
    expect(entry?.config.auth).toBeUndefined();
  });

  it('secretValues: неизвестное имя — 400 (значение в тексте не повторяется)', async () => {
    const app = createApp(['ADMIN']);
    const res = await install(app, { secretValues: { ghost: 'super-secret-value' } });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('secretValues.ghost');
    expect(text).not.toContain('super-secret-value');
  });

  it('bind-secret: pending-секрет не привязывается (409)', async () => {
    const app = createApp(['ADMIN']);
    await install(app, {});
    const pendingSecret = await secrets.create({
      name: 'empty-secret',
      scope: 'instance',
      kind: 'token',
      createdBy: 'admin',
    });
    const res = await app.request('/api/v2/packs/synth-pres/bind-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcp: 'synth-pres', secretId: pendingSecret.id }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SECRET_NOT_ACTIVE');
  });

  it('secretValues: не-ADMIN (service-key) → 403 FORBIDDEN, секрет не создан', async () => {
    const installer = createApp([], 'service:key-1');
    const res = await install(installer, { secretValues: { 'mcp-token': 'tok-evil' } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    expect(await secrets.list(INSTANCE_REF)).toHaveLength(0);
    expect(await packStore.get('synth-pres')).toBeNull();
  });

  it('approve: secretValues от не-ADMIN → 403 (секрет не создан); ADMIN → 200', async () => {
    const approvalManifest = {
      ...AUTH_MANIFEST,
      provides: {
        ...AUTH_MANIFEST.provides,
        pipelines: [{ id: 'pres-flow', path: 'pipelines/pres-flow.yaml' }],
      },
    };
    const files = {
      'pipelines/pres-flow.yaml':
        'id: pres-flow\nname: Поток\nsteps:\n  - id: draft\n    agent: publisher\n' +
        '    waitsFor:\n      source: synth-pres\n      type: draft_ready\n',
    };
    const installer = createApp([], 'service:key-1');
    const pending = await installer.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: approvalManifest, files }),
    });
    expect(pending.status).toBe(202);
    const denied = await installer.request('/api/v2/packs/synth-pres/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secretValues: { 'mcp-token': 'tok-evil' } }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    expect(await secrets.list(INSTANCE_REF)).toHaveLength(0);

    const admin = createApp(['ADMIN']);
    const ok = await admin.request('/api/v2/packs/synth-pres/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secretValues: { 'mcp-token': 'tok-ok' } }),
    });
    expect(ok.status).toBe(200);
    const vaultName = packSecretVaultName('synth-pres', 'mcp-token');
    const meta = await secrets.findByName(INSTANCE_REF, vaultName);
    expect(meta?.state).toBe('active');
    expect(await secrets.reveal(INSTANCE_REF, meta!.id)).toBe('tok-ok');
  });

  it('снятие пакета: пакетный секрет отзывается и удаляется, обычный — остаётся', async () => {
    const app = createApp(['ADMIN']);
    await install(app, { secretValues: { 'mcp-token': 'tok-1' } });
    const vaultName = packSecretVaultName('synth-pres', 'mcp-token');
    expect(await secrets.findByName(INSTANCE_REF, vaultName)).not.toBeNull();

    const del = await app.request('/api/v2/packs/synth-pres', { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect(await secrets.findByName(INSTANCE_REF, vaultName)).toBeNull();
    expect(await mcpRegistry.getByName('synth-pres')).toBeNull();

    // Обычный секрет (пакет его не заводил) при снятии не удаляется.
    const plain = await secrets.create({
      name: 'keep-me',
      scope: 'instance',
      kind: 'token',
      value: 'v',
      createdBy: 'admin',
    });
    await install(app, {});
    await app.request('/api/v2/packs/synth-pres/bind-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcp: 'synth-pres', secretName: 'keep-me' }),
    });
    await app.request('/api/v2/packs/synth-pres', { method: 'DELETE' });
    expect(await secrets.get(INSTANCE_REF, plain.id)).not.toBeNull();
  });
});
