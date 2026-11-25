import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpRegistryStore, McpRegistryValidationError } from './mcp-registry-store.js';
import {
  MCP_INSTANCE_SCOPE_FORBIDDEN,
  MCP_PROJECT_SCOPE_REQUIRED,
  MCP_PROJECT_STDIO_FORBIDDEN,
  MCP_REGISTRY_SCHEMA_VERSION,
  MCP_SCOPE_IMMUTABLE,
  type McpServerConfig,
} from '@itphx/synth-shared';

const httpConfig = (url = 'https://mcp.example.com/mcp'): McpServerConfig => ({ type: 'sse', url });
const stdioConfig = (): McpServerConfig => ({ type: 'stdio', command: 'node', args: ['server.js'] });

describe('McpRegistryStore (ADR-071 §2.5)', () => {
  let store: McpRegistryStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-mcp-registry-'));
    store = new McpRegistryStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('add создаёт PG-ready запись со стабильными полями', async () => {
    const entry = await store.add({
      name: 'my-http',
      config: httpConfig(),
      origin: 'instance',
      author: { userId: 'u1', username: 'developer' },
      trust: 'community',
    });

    expect(entry.id).toBeTruthy();
    expect(entry.schemaVersion).toBe(MCP_REGISTRY_SCHEMA_VERSION);
    expect(entry.name).toBe('my-http');
    expect(entry.origin).toBe('instance');
    // PROP-146: instance-запись всегда без проектного скоупа.
    expect(entry.scopeId).toBeNull();
    expect(entry.trust).toBe('community');
    expect(entry.author).toEqual({ userId: 'u1', username: 'developer' });
    expect(entry.enabledByDefault).toBe(false);
    expect(entry.createdAt).toBeTruthy();
    expect(entry.updatedAt).toBeTruthy();
  });

  it('instance-запись по умолчанию trust=builtin, author=null', async () => {
    const entry = await store.add({ name: 'sys', config: stdioConfig(), origin: 'instance' });
    expect(entry.trust).toBe('builtin');
    expect(entry.author).toBeNull();
  });

  it('get/getByName/list возвращают запись', async () => {
    const entry = await store.add({ name: 'a', config: httpConfig(), origin: 'instance' });
    expect((await store.get(entry.id))?.name).toBe('a');
    expect((await store.getByName('a'))?.id).toBe(entry.id);
    expect(await store.list()).toHaveLength(1);
    expect(await store.get('missing')).toBeNull();
    expect(await store.getByName('missing')).toBeNull();
  });

  it('add отклоняет дубликат по имени', async () => {
    await store.add({ name: 'dup', config: httpConfig(), origin: 'instance' });
    await expect(store.add({ name: 'dup', config: httpConfig(), origin: 'instance' })).rejects.toThrow('уже существует');
  });

  it('update меняет поля и updatedAt, сохраняет id/createdAt', async () => {
    const entry = await store.add({ name: 'a', config: httpConfig(), origin: 'instance' });
    const updated = await store.update(entry.id, {
      name: 'b',
      config: { type: 'sse', url: 'https://other.example.com/mcp' },
      enabledByDefault: true,
    });
    expect(updated?.id).toBe(entry.id);
    expect(updated?.name).toBe('b');
    expect(updated?.enabledByDefault).toBe(true);
    expect(updated?.createdAt).toBe(entry.createdAt);
    expect(new Date(updated!.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(entry.updatedAt).getTime());
  });

  it('update возвращает null для несуществующего id', async () => {
    expect(await store.update('missing', { enabledByDefault: true })).toBeNull();
  });

  it('remove удаляет запись', async () => {
    const entry = await store.add({ name: 'a', config: httpConfig(), origin: 'instance' });
    expect(await store.remove(entry.id)).toBe(true);
    expect(await store.get(entry.id)).toBeNull();
    expect(await store.remove(entry.id)).toBe(false);
  });

  it('toServerConfigMap отдаёт имя → конфиг', async () => {
    await store.add({ name: 'a', config: httpConfig(), origin: 'instance' });
    await store.add({ name: 'b', config: stdioConfig(), origin: 'instance' });
    const map = await store.toServerConfigMap();
    expect(Object.keys(map).sort()).toEqual(['a', 'b']);
    expect(map.a?.url).toBe('https://mcp.example.com/mcp');
  });

  it('toOriginMap отдаёт имя → origin', async () => {
    await store.add({ name: 'a', config: httpConfig(), origin: 'instance' });
    await store.add({ name: 'b', config: stdioConfig(), origin: 'instance' });
    expect(await store.toOriginMap()).toEqual({ a: 'instance', b: 'instance' });
  });

  it('PROP-146: toScopeMap и toManagerMaps.scopes — имя → scopeId', async () => {
    await store.add({ name: 'inst', config: httpConfig(), origin: 'instance' });
    await store.add({ name: 'proj', config: httpConfig(), origin: 'project', scopeId: 'p1' });
    expect(await store.toScopeMap()).toEqual({ inst: null, proj: 'p1' });
    const maps = await store.toManagerMaps();
    expect(maps.scopes).toEqual({ inst: null, proj: 'p1' });
    expect(maps.origins).toEqual({ inst: 'instance', proj: 'project' });
  });

  it('PROP-146: проектная запись — trust=community, имя уникально глобально', async () => {
    const entry = await store.add({ name: 'shared', config: httpConfig(), origin: 'project', scopeId: 'p1' });
    expect(entry.trust).toBe('community');
    expect(entry.scopeId).toBe('p1');
    // Уникальность имени — глобальная (отклонение от `(scopeId, name)` PROP-146).
    await expect(
      store.add({ name: 'shared', config: httpConfig(), origin: 'project', scopeId: 'p2' }),
    ).rejects.toThrow('уже существует');
  });

  it('PROP-146: правила скоупа — машинные коды ошибок', async () => {
    const stdioForbidden = await store
      .add({ name: 'x1', config: stdioConfig(), origin: 'project', scopeId: 'p1' })
      .catch((err: unknown) => err);
    expect(stdioForbidden).toBeInstanceOf(McpRegistryValidationError);
    expect((stdioForbidden as McpRegistryValidationError).code).toBe(MCP_PROJECT_STDIO_FORBIDDEN);

    const scopeRequired = await store
      .add({ name: 'x2', config: httpConfig(), origin: 'project' })
      .catch((err: unknown) => err);
    expect((scopeRequired as McpRegistryValidationError).code).toBe(MCP_PROJECT_SCOPE_REQUIRED);

    const scopeForbidden = await store
      .add({ name: 'x3', config: httpConfig(), origin: 'instance', scopeId: 'p1' })
      .catch((err: unknown) => err);
    expect((scopeForbidden as McpRegistryValidationError).code).toBe(MCP_INSTANCE_SCOPE_FORBIDDEN);

    expect(await store.list()).toEqual([]);
  });

  it('PROP-146: скоуп неизменяем (MCP_SCOPE_IMMUTABLE)', async () => {
    const entry = await store.add({ name: 'fixed', config: httpConfig(), origin: 'instance' });
    const error = await store
      .update(entry.id, { origin: 'project', scopeId: 'p1' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(McpRegistryValidationError);
    expect((error as McpRegistryValidationError).code).toBe(MCP_SCOPE_IMMUTABLE);
    expect((await store.getByName('fixed'))?.origin).toBe('instance');
    expect((await store.getByName('fixed'))?.scopeId).toBeNull();
  });

  it('PROP-146: legacy origin=user на диске читается как instance со scopeId=null', async () => {
    // Запись, созданная до PROP-146: `origin:'user'`, поля `scopeId` нет.
    const dir = join(tmpDir, 'mcp');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'registry.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{
          schemaVersion: 1,
          id: 'legacy-user',
          name: 'legacy-user-srv',
          config: { type: 'sse', url: 'https://mcp.example.com/mcp' },
          origin: 'user',
          author: { userId: 'u1', username: 'u1' },
          trust: 'community',
          enabled: true,
          enabledByDefault: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
      }),
      'utf-8',
    );

    const reloaded = new McpRegistryStore({ dataDir: tmpDir });
    const entry = await reloaded.getByName('legacy-user-srv');
    expect(entry?.origin).toBe('instance');
    expect(entry?.scopeId).toBeNull();
    expect(await reloaded.toOriginMap()).toEqual({ 'legacy-user-srv': 'instance' });
    expect(await reloaded.toScopeMap()).toEqual({ 'legacy-user-srv': null });

    // PROP-146: миграция сразу материализуется на диск (файл перезаписан),
    // поэтому повторный старт уже не видит legacy-скоупа `user`.
    const persisted = JSON.parse(await readFile(join(dir, 'registry.json'), 'utf-8')) as {
      entries: Array<{ origin: string; scopeId?: string | null }>;
    };
    expect(persisted.entries[0]?.origin).toBe('instance');
    expect(persisted.entries[0]?.scopeId).toBeNull();
  });

  it('seedFromConfig добавляет instance-серверы и не дублирует по имени', async () => {
    const added = await store.seedFromConfig({
      'synth-mcp-local': { type: 'sse', url: 'http://localhost:8080/mcp', enabledByDefault: true },
      'stdio-srv': stdioConfig(),
    });
    expect(added).toBe(2);

    const entries = await store.list();
    expect(entries).toHaveLength(2);
    const local = entries.find((e) => e.name === 'synth-mcp-local');
    expect(local?.origin).toBe('instance');
    expect(local?.trust).toBe('builtin');
    expect(local?.author).toBeNull();
    expect(local?.enabledByDefault).toBe(true);

    // Повторный сид — без дублирования.
    expect(await store.seedFromConfig({ 'synth-mcp-local': { type: 'sse', url: 'http://localhost:8080/mcp' } })).toBe(0);
    expect(await store.list()).toHaveLength(2);
  });

  it('персистит данные между инстансами (переживает рестарт)', async () => {
    await store.add({ name: 'persist', config: httpConfig(), origin: 'instance' });
    const reloaded = new McpRegistryStore({ dataDir: tmpDir });
    expect((await reloaded.getByName('persist'))?.name).toBe('persist');
  });

  it('пишет файл атомарно: нет .tmp-файлов, JSON валиден', async () => {
    await store.add({ name: 'atomic', config: httpConfig(), origin: 'instance' });
    const dir = join(tmpDir, 'mcp');
    const files = await readdir(dir);
    expect(files.filter((f) => f.includes('.tmp'))).toHaveLength(0);
    expect(files).toContain('registry.json');
    const raw = JSON.parse(await readFile(join(dir, 'registry.json'), 'utf-8'));
    expect(raw.schemaVersion).toBe(MCP_REGISTRY_SCHEMA_VERSION);
    expect(raw.entries).toHaveLength(1);
  });

  it('параллельные add не теряют записи (per-file lock)', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.add({ name: `srv-${i}`, config: httpConfig(), origin: 'instance' }),
      ),
    );
    const entries = await store.list();
    expect(entries).toHaveLength(10);
    const ids = new Set(entries.map((e) => e.id));
    expect(ids.size).toBe(10);
  });

  it('ADR-105 Ф0: ссылка на внешний доступ (auth) переживает перезапуск', async () => {
    await store.add({
      name: 'with-auth',
      config: { ...httpConfig(), auth: { kind: 'credential', credentialId: 'extc_1' } },
      origin: 'instance',
    });

    const reloaded = new McpRegistryStore({ dataDir: tmpDir });
    expect((await reloaded.getByName('with-auth'))?.config.auth).toEqual({
      kind: 'credential',
      credentialId: 'extc_1',
    });
    expect((await reloaded.toServerConfigMap())['with-auth']?.auth).toEqual({
      kind: 'credential',
      credentialId: 'extc_1',
    });
  });

  it('ADR-105 Ф0: старые записи без auth читаются как есть (обратная совместимость)', async () => {
    const entry = await store.add({ name: 'legacy', config: httpConfig(), origin: 'instance' });
    expect(entry.config.auth).toBeUndefined();
    expect((await store.get(entry.id))?.config.auth).toBeUndefined();
  });

  // PROP-125: режим доставки сервера в локальные сессии гибрида.
  it('remoteMode: дефолт auto, update меняет режим, чтение сохраняет', async () => {
    const entry = await store.add({ name: 'mode-http', config: httpConfig(), origin: 'instance' });
    expect(entry.remoteMode).toBe('auto');
    expect((await store.get(entry.id))?.remoteMode).toBe('auto');

    const updated = await store.update(entry.id, { remoteMode: 'tools' });
    expect(updated?.remoteMode).toBe('tools');
    expect((await store.get(entry.id))?.remoteMode).toBe('tools');

    // Переживает перезапуск (запись в файле).
    const reloaded = new McpRegistryStore({ dataDir: tmpDir });
    expect((await reloaded.getByName('mode-http'))?.remoteMode).toBe('tools');
  });

  it('remoteMode: явный режим при add сохраняется', async () => {
    const entry = await store.add({
      name: 'mode-relay',
      config: httpConfig(),
      origin: 'instance',
      remoteMode: 'relay',
    });
    expect(entry.remoteMode).toBe('relay');
    expect((await store.get(entry.id))?.remoteMode).toBe('relay');
  });
});
