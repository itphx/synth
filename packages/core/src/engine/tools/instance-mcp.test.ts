import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateId, nowISO, MessageRole, ProjectRole, type McpRegistryEntry, type McpServerConfig, type Message, type Project, type Session, type SessionMeta, type ToolContext } from '@itphx/synth-shared';
import {
  synthMcpAddTool,
  synthMcpUpdateTool,
  synthMcpRemoveTool,
  synthMcpEnableTool,
  synthMcpReconnectTool,
} from './instance-mcp.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { McpManager } from '../mcp/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ToolRegistry } from './registry.js';

interface FakeRegistry {
  entries: McpRegistryEntry[];
  list: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  getByName: ReturnType<typeof vi.fn>;
  add: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  toManagerMaps: ReturnType<typeof vi.fn>;
}

function makeEntry(
  partial: Partial<McpRegistryEntry> & Pick<McpRegistryEntry, 'name'>,
): McpRegistryEntry {
  const { name, ...rest } = partial;
  return {
    schemaVersion: 1,
    id: `mcp_${name}`,
    name,
    config: { type: 'http', url: 'https://93.184.216.34/mcp' },
    // PROP-146: сервер, заведённый пользователем, — проектная запись.
    origin: 'project',
    scopeId: 'p1',
    author: { userId: 'u1', username: 'u1' },
    trust: 'community',
    enabled: true,
    enabledByDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

function makeRegistry(entries: McpRegistryEntry[] = []): FakeRegistry {
  const reg = {
    entries,
    list: vi.fn(async () => [...reg.entries]),
    get: vi.fn(async (id: string) => reg.entries.find((entry) => entry.id === id) ?? null),
    getByName: vi.fn(async (name: string) => reg.entries.find((entry) => entry.name === name) ?? null),
    add: vi.fn(async (input: {
      name: string;
      config: McpServerConfig;
      origin: 'instance' | 'project';
      scopeId?: string | null;
      author?: { userId: string; username: string } | null;
      trust?: 'builtin' | 'community';
      enabled?: boolean;
      enabledByDefault?: boolean;
    }) => {
      const entry = makeEntry({
        id: `mcp_${input.name}`,
        name: input.name,
        config: input.config,
        origin: input.origin,
        scopeId: input.scopeId ?? null,
        author: input.author ?? null,
        trust: input.trust ?? 'community',
        enabled: input.enabled ?? true,
        enabledByDefault: input.enabledByDefault ?? false,
      });
      reg.entries.push(entry);
      return entry;
    }),
    update: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const index = reg.entries.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const updated = { ...reg.entries[index]!, ...patch } as McpRegistryEntry;
      reg.entries[index] = updated;
      return updated;
    }),
    remove: vi.fn(async (id: string) => {
      const index = reg.entries.findIndex((entry) => entry.id === id);
      if (index === -1) return false;
      reg.entries.splice(index, 1);
      return true;
    }),
    seedFromConfig: vi.fn(async () => 0),
    toServerConfigMap: vi.fn(async () => ({})),
    toOriginMap: vi.fn(async () => ({})),
    toTrustMap: vi.fn(async () => ({})),
    toAuthorMap: vi.fn(async () => ({})),
    toDefaultServers: vi.fn(async () => []),
    toManagerMaps: vi.fn(async () => ({
      servers: Object.fromEntries(reg.entries.map((entry) => [entry.name, entry.config])),
      origins: {},
      // PROP-146: карта скоупов записей (null — instance-запись).
      scopes: {},
      trusts: {},
      authors: {},
      systemEnabled: {},
      defaults: [],
    })),
  } as unknown as FakeRegistry;
  return reg;
}

function makeManager(status: 'connected' | 'error' | 'circuit-open' | 'disconnected' = 'connected') {
  return {
    disconnectServer: vi.fn(async () => {}),
    connectServer: vi.fn(async () => {}),
    refreshServer: vi.fn(async () => {}),
    getServerConfig: vi.fn((name: string) => ({ type: 'http', url: 'https://93.184.216.34/mcp', name })),
    getServerStatus: vi.fn(() => status),
    getServerTools: vi.fn(() => [{ name: 'search', description: 'Search', inputSchema: {} }]),
    getServerError: vi.fn(() => undefined),
    setConfig: vi.fn(),
    setServerOrigins: vi.fn(),
    // PROP-146: менеджер получает карту скоупов записей реестра.
    setServerScopeIds: vi.fn(),
    getServerScopeId: vi.fn(() => null),
    setServerTrusts: vi.fn(),
    setServerAuthors: vi.fn(),
    setServerCreatedAts: vi.fn(),
    setDefaultServers: vi.fn(),
    setServerSystemEnabled: vi.fn(),
  } as unknown as McpManager;
}

function makeCtx(opts: {
  registry?: FakeRegistry;
  manager?: McpManager;
  session?: Session;
  project?: Project;
  principal?: { userId: string; roles: string[] };
  eventBus?: EventBus;
  toolRegistry?: ToolRegistry;
  // PROP-145: порт секретов — право использовать секрет vault (`auth.kind:'secret'`).
  vaultSecrets?: VaultSecretRepository;
  resolveMcpServersFor?: (session: Session) => Promise<Array<Record<string, unknown>>>;
}) {
  const session = opts.session;
  const sessionManager = {
    getSession: vi.fn(async () => session ?? null),
    // ADR-148: метаданные без истории (фейк — тот же объект сессии).
    getSessionMeta: vi.fn(async () => session ?? null),
    // Порт `mutateMeta`: тесты живут на одном in-memory объекте сессии, поэтому
    // мутатор применяется к нему напрямую (семантика `touchUpdatedAt`/`shouldWrite`
    // соблюдается — паритет с файловой реализацией).
    mutateMeta: vi.fn(async (
      _id: string,
      mutator: (meta: SessionMeta) => unknown,
      opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
    ) => {
      if (!session) return { found: false as const };
      const before = structuredClone(session) as unknown as SessionMeta;
      const value = mutator(session as unknown as SessionMeta);
      if (opts?.shouldWrite && !opts.shouldWrite(value)) {
        return { found: true as const, value, session: before };
      }
      if (opts?.touchUpdatedAt !== false) session.updatedAt = nowISO();
      return { found: true as const, value, session: session as unknown as SessionMeta };
    }),
    withLock: vi.fn(async (_id: string, fn: (s: Session) => Promise<unknown>) => {
      if (!session) throw new Error('not found');
      return fn(session);
    }),
    saveSession: vi.fn(async () => {}),
  } as unknown as SessionManager;
  const defaultProject = project();
  /**
   * Проектный источник в фейке знает только `p1` (PROP-146): `load('p2')` — null,
   * иначе проверка права редактирования проекта всегда бы проходила.
   */
  const projectById = (id: string): Project | null => {
    const target = opts.project ?? defaultProject;
    if (target.id === id) return target;
    return id === 'p1' ? defaultProject : null;
  };
  const projectStore = {
    load: vi.fn(async (id: string) => projectById(id)),
    mutate: vi.fn(async (id: string, fn: (p: Project) => void) => {
      const target = projectById(id) ?? defaultProject;
      fn(target);
      return target;
    }),
  } as unknown as ProjectStoreContract;
  const principal = opts.principal ?? { userId: 'u1', roles: ['USER'] };
  return {
    sessionId: 's1',
    messageId: generateId(),
    abortSignal: new AbortController().signal,
    workingDir: '/work',
    dataDir: '/data',
    extra: {
      mcpRegistry: opts.registry,
      mcpManager: opts.manager,
      sessionManager,
      projectStore,
      sessionId: 's1',
      principal,
      isElevatedPrincipal: principal.roles.some((role) => role === 'ADMIN' || role === 'LEAD'),
      eventBus: opts.eventBus,
      toolRegistry: opts.toolRegistry,
      vaultSecrets: opts.vaultSecrets,
      getMcpNetworkPolicy: async () => ({
        mode: 'deny' as const,
        list: ['127.0.0.0/8', '10.0.0.0/8'],
        exceptions: [],
      }),
      resolveMcpServersFor: opts.resolveMcpServersFor
        ?? (async () => [
          { name: 'srv', level: 'session', enabled: true, origin: 'user', trust: 'community' },
        ]),
    },
  } as unknown as ToolContext;
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    userId: 'u1',
    ownerId: 'u1',
    projectId: 'p1',
    settings: {},
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as Session;
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'Project',
    ownerId: 'u1',
    members: { u1: ProjectRole.OWNER },
    mcp: { enabled: [], defaultOn: [] },
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as Project;
}

const httpConfig: McpServerConfig = { type: 'http', url: 'https://93.184.216.34/mcp' };

describe('synth_mcp_add (Workstream A2)', () => {
  it('origin instance и stdio — только elevated', async () => {
    const registry = makeRegistry();
    const instance = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig, origin: 'instance' },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(instance.isError).toBe(true);
    expect(instance.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });

    const stdio = await synthMcpAddTool.execute(
      { name: 'srv', config: { type: 'stdio', command: 'npx' } },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(stdio.isError).toBe(true);
    expect(stdio.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('user HTTP + policy deny → ошибка сети', async () => {
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: { type: 'http', url: 'http://127.0.0.1:3000/mcp' } },
      makeCtx({ registry: makeRegistry(), manager: makeManager(), session: session() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.network_denied' });
  });

  it('plaintext secret header и credential auth запрещены', async () => {
    const registry = makeRegistry();
    const header = await synthMcpAddTool.execute(
      { name: 'srv', config: { type: 'http', url: 'https://93.184.216.34/mcp', headers: { authorization: 'Bearer SECRET' } } },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );
    expect(header.isError).toBe(true);
    expect(header.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_header' });

    const credential = await synthMcpAddTool.execute(
      { name: 'srv', config: { type: 'http', url: 'https://93.184.216.34/mcp', auth: { kind: 'credential', credentialId: 'c1' } } },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );
    expect(credential.isError).toBe(true);
    expect(credential.metadata?.i18n).toMatchObject({ key: 'instance.mcp.credential_unsupported' });
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('успех: registry.add + sync, проектная запись проекта сессии', async () => {
    const registry = makeRegistry();
    const manager = makeManager();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig },
      makeCtx({ registry, manager, session: session() }),
    );
    expect(result.isError).toBeUndefined();
    expect(registry.add).toHaveBeenCalledWith(expect.objectContaining({
      name: 'srv',
      // PROP-146: пользовательская запись — проектная (проект сессии разговора).
      origin: 'project',
      scopeId: 'p1',
      trust: 'community',
      author: { userId: 'u1', username: 'u1' },
      enabled: true,
      enabledByDefault: false,
    }));
    expect((manager as unknown as { setConfig: ReturnType<typeof vi.fn> }).setConfig).toHaveBeenCalled();
    expect(result.metadata).toMatchObject({
      name: 'srv',
      origin: 'project',
      enabled: true,
      enabled_by_default: false,
      enabled_for_session: false,
    });
  });

  it('без проектного контекста не-админ создать не может (PROP-146)', async () => {
    const registry = makeRegistry();
    const ctx = makeCtx({ registry, manager: makeManager() });
    // Сессии нет — projectId неоткуда взять.
    (ctx.extra as { sessionManager?: unknown }).sessionManager = {
      getSession: vi.fn(async () => null),
      getSessionMeta: vi.fn(async () => null),
    };
    const result = await synthMcpAddTool.execute({ name: 'srv', config: httpConfig }, ctx);
    expect(result.isError).toBe(true);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('projectId чужого проекта → отказ (нет права редактирования)', async () => {
    const registry = makeRegistry();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig, projectId: 'p2' },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.project_forbidden' });
    expect(registry.add).not.toHaveBeenCalled();
  });
});

describe('synth_mcp_update / synth_mcp_remove (Workstream A2)', () => {
  it('автор может обновить, чужой — нет, elevated — может', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const author = await synthMcpUpdateTool.execute(
      { name: 'srv', enabled: false },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(author.isError).toBeUndefined();
    expect(registry.update).toHaveBeenCalled();

    const foreign = await synthMcpUpdateTool.execute(
      { name: 'srv', enabled: true },
      makeCtx({ registry, manager: makeManager(), principal: { userId: 'u2', roles: ['USER'] } }),
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.metadata?.i18n).toMatchObject({ key: 'instance.mcp.forbidden' });

    const elevated = await synthMcpUpdateTool.execute(
      { name: 'srv', enabled: true },
      makeCtx({ registry, manager: makeManager(), principal: { userId: 'admin', roles: ['ADMIN'] } }),
    );
    expect(elevated.isError).toBeUndefined();
  });

  it('non-elevated не может обновить config до stdio (RCE)', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const result = await synthMcpUpdateTool.execute(
      { name: 'srv', config: { type: 'stdio', command: 'sh' } },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(registry.update).not.toHaveBeenCalled();
  });

  it('config validation при update', async () => {    const entry = makeEntry({ name: 'srv' });
    const registry = makeRegistry([entry]);
    const result = await synthMcpUpdateTool.execute(
      { name: 'srv', config: { type: 'http', url: 'https://93.184.216.34/mcp', headers: { 'x-api-key': 'SECRET' } } },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_header' });
    expect(registry.update).not.toHaveBeenCalled();
  });

  it('remove: disconnect + remove + sync; чужой — запрещено', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const manager = makeManager();
    const result = await synthMcpRemoveTool.execute(
      { name: 'srv' },
      makeCtx({ registry, manager }),
    );
    expect(result.isError).toBeUndefined();
    expect(manager.disconnectServer).toHaveBeenCalledWith('srv');
    expect(registry.remove).toHaveBeenCalledWith('mcp_srv');

    const foreignRegistry = makeRegistry([entry]);
    const foreign = await synthMcpRemoveTool.execute(
      { name: 'srv' },
      makeCtx({ registry: foreignRegistry, manager: makeManager(), principal: { userId: 'u2', roles: ['USER'] } }),
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.metadata?.i18n).toMatchObject({ key: 'instance.mcp.forbidden' });
    expect(foreignRegistry.remove).not.toHaveBeenCalled();
  });
});

describe('synth_mcp_enable (Workstream A2)', () => {
  it('session: server in settings, disabled removed, session.updated published', async () => {
    const entry = makeEntry({ name: 'srv' });
    const registry = makeRegistry([entry]);
    const witness: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [{ id: generateId(), type: 'text', data: 'свидетель' }],
      content: 'свидетель',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
    const current = session({
      messages: [witness],
      settings: { mcpServers: [], mcpDisabledServers: ['srv'] } as unknown as Session['settings'],
    });
    const before = current.updatedAt;
    const eventBus = { publish: vi.fn() } as unknown as EventBus;

    const result = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'session' },
      makeCtx({ registry, manager: makeManager(), session: current, eventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(current.settings.mcpServers).toEqual(['srv']);
    expect(current.settings.mcpDisabledServers).toEqual([]);
    // Паритет: прежний код явно ставил `updatedAt = nowISO()` перед `saveSession`
    // — переключение MCP двигает время изменения сессии.
    expect(current.updatedAt).not.toBe(before);
    // Свидетель истории цел: полной перезаписи нет.
    expect(current.messages).toHaveLength(1);
    expect(current.messages[0]!.content).toBe('свидетель');
    expect(eventBus.publish).toHaveBeenCalledWith('s1', 'session.updated', expect.objectContaining({
      session_id: 's1',
      settings: current.settings,
    }));
    expect(result.metadata?.effective).toMatchObject({ enabled: true, level: 'session' });
  });

  it('session: чужой участник не меняет настройки (session_forbidden)', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const current = session({
      userId: 'u2',
      ownerId: 'u2',
      settings: { mcpServers: [], mcpDisabledServers: [] } as unknown as Session['settings'],
    });
    const before = current.updatedAt;
    const eventBus = { publish: vi.fn() } as unknown as EventBus;

    const result = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'session' },
      makeCtx({
        registry,
        manager: makeManager(),
        session: current,
        eventBus,
        principal: { userId: 'u1', roles: ['USER'] },
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp_enable.session_forbidden' });
    expect(current.settings.mcpServers).toEqual([]);
    expect(current.settings.mcpDisabledServers).toEqual([]);
    // Отказ — записи нет: время сессии не двигается (shouldWrite).
    expect(current.updatedAt).toBe(before);
    expect(eventBus.publish).not.toHaveBeenCalled();
  });

  it('project: enabled/defaultOn + project.updated, VIEWER запрещён', async () => {
    const entry = makeEntry({ name: 'srv' });
    const registry = makeRegistry([entry]);
    const currentProject = project();
    const eventBus = { publish: vi.fn() } as unknown as EventBus;
    const result = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'project' },
      makeCtx({ registry, manager: makeManager(), session: session(), project: currentProject, eventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(currentProject.mcp).toEqual({ enabled: ['srv'], defaultOn: ['srv'] });
    expect(eventBus.publish).toHaveBeenCalledWith('project:p1', 'project.updated', { project_id: 'p1' });

    const viewerProject = project({
      ownerId: 'u2',
      members: { u2: ProjectRole.OWNER, u1: ProjectRole.VIEWER },
    });
    const forbidden = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'project' },
      makeCtx({ registry, manager: makeManager(), session: session(), project: viewerProject }),
    );
    expect(forbidden.isError).toBe(true);
    expect(forbidden.metadata?.i18n).toMatchObject({ key: 'instance.mcp.project_forbidden' });
  });

  it('instance: только elevated + sync', async () => {
    const entry = makeEntry({ name: 'srv', origin: 'instance' });
    const registry = makeRegistry([entry]);
    const manager = makeManager();
    const forbidden = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: false, level: 'instance' },
      makeCtx({ registry, manager, session: session() }),
    );
    expect(forbidden.isError).toBe(true);
    expect(forbidden.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });

    const allowed = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: false, level: 'instance' },
      makeCtx({ registry, manager, session: session(), principal: { userId: 'admin', roles: ['ADMIN'] } }),
    );
    expect(allowed.isError).toBeUndefined();
    expect(registry.update).toHaveBeenCalledWith('mcp_srv', { enabled: false });
    expect((manager as unknown as { setConfig: ReturnType<typeof vi.fn> }).setConfig).toHaveBeenCalled();
  });
});

describe('synth_mcp_reconnect (Workstream A2)', () => {
  it('refreshServer вызван, статус connected → ok с инструментами', async () => {
    const manager = makeManager('connected');
    const toolRegistry = {} as ToolRegistry;
    const result = await synthMcpReconnectTool.execute(
      { name: 'srv' },
      makeCtx({ manager, toolRegistry, session: session() }),
    );
    expect(result.isError).toBeUndefined();
    expect(manager.refreshServer).toHaveBeenCalledWith('srv', toolRegistry);
    expect(result.metadata).toMatchObject({
      status: 'connected',
      connected: true,
      tools: { count: 1, names: ['search'] },
    });
  });

  it('невидимая запись чужого проекта → not found, refreshServer не вызывается', async () => {
    const entry = makeEntry({ name: 'srv', scopeId: 'p2', author: { userId: 'u2', username: 'bob' } });
    const registry = makeRegistry([entry]);
    const manager = makeManager('connected');
    const result = await synthMcpReconnectTool.execute(
      { name: 'srv' },
      makeCtx({ registry, manager, toolRegistry: {} as ToolRegistry, session: session() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp_not_found' });
    expect(manager.refreshServer).not.toHaveBeenCalled();
  });

  it('статус error → isError с причиной', async () => {
    const manager = makeManager('error');
    const result = await synthMcpReconnectTool.execute(
      { name: 'srv' },
      makeCtx({ manager, toolRegistry: {} as ToolRegistry, session: session() }),
    );
    expect(result.isError).toBe(true);
    expect(result.metadata).toMatchObject({ status: 'error', connected: false });
    expect(result.metadata?.error).toBe('error');
  });
});

describe('write-тулы MCP не возвращают секреты', () => {
  it('env/headers не попадают в ответ add', async () => {
    const registry = makeRegistry();
    const result = await synthMcpAddTool.execute(
      {
        name: 'srv',
        config: { type: 'http', url: 'https://93.184.216.34/mcp', env: { SECRET_ENV: 'SECRET-VALUE' } },
      },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );
    expect(result.isError).toBeUndefined();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SECRET-VALUE');
    expect(serialized).not.toContain('SECRET_ENV');
    expect(serialized).not.toContain('"headers"');
    expect(serialized).not.toContain('"config"');
  });
});

/**
 * ADR-071: instance-записи, stdio и instance master flag — только ADMIN.
 * `LEAD` остаётся elevated для видимости/проектов, но не получает ADMIN-прав
 * над MCP (security-ревью A2).
 */
describe('instance/stdio MCP — ADMIN, не LEAD', () => {
  const LEAD = { userId: 'lead', roles: ['LEAD'] };
  const ADMIN = { userId: 'admin', roles: ['ADMIN'] };

  it('add: LEAD не может instance/stdio, ADMIN может', async () => {
    const leadRegistry = makeRegistry();
    const leadInstance = await synthMcpAddTool.execute(
      { name: 'inst', config: httpConfig, origin: 'instance' },
      makeCtx({ registry: leadRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(leadInstance.isError).toBe(true);
    expect(leadInstance.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });

    const leadStdio = await synthMcpAddTool.execute(
      { name: 'stdio', config: { type: 'stdio', command: 'npx' } },
      makeCtx({ registry: leadRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(leadStdio.isError).toBe(true);
    expect(leadRegistry.add).not.toHaveBeenCalled();

    const adminRegistry = makeRegistry();
    const adminInstance = await synthMcpAddTool.execute(
      { name: 'inst', config: httpConfig, origin: 'instance' },
      makeCtx({ registry: adminRegistry, manager: makeManager(), principal: ADMIN }),
    );
    expect(adminInstance.isError).toBeUndefined();
    expect(adminInstance.metadata?.origin).toBe('instance');
  });

  it('update: LEAD не может instance-запись, ADMIN может', async () => {
    const leadRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const lead = await synthMcpUpdateTool.execute(
      { name: 'inst', enabled: false },
      makeCtx({ registry: leadRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(lead.isError).toBe(true);
    expect(lead.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(leadRegistry.update).not.toHaveBeenCalled();

    const adminRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const admin = await synthMcpUpdateTool.execute(
      { name: 'inst', enabled: false },
      makeCtx({ registry: adminRegistry, manager: makeManager(), principal: ADMIN }),
    );
    expect(admin.isError).toBeUndefined();
    expect(adminRegistry.update).toHaveBeenCalled();
  });

  it('remove: LEAD не может instance-запись, ADMIN может', async () => {
    const leadRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const lead = await synthMcpRemoveTool.execute(
      { name: 'inst' },
      makeCtx({ registry: leadRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(lead.isError).toBe(true);
    expect(lead.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(leadRegistry.remove).not.toHaveBeenCalled();

    const adminRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const admin = await synthMcpRemoveTool.execute(
      { name: 'inst' },
      makeCtx({ registry: adminRegistry, manager: makeManager(), principal: ADMIN }),
    );
    expect(admin.isError).toBeUndefined();
    expect(adminRegistry.remove).toHaveBeenCalled();
  });

  it('enable instance: LEAD не может, ADMIN может', async () => {
    const leadRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const lead = await synthMcpEnableTool.execute(
      { name: 'inst', enabled: false, level: 'instance' },
      makeCtx({ registry: leadRegistry, manager: makeManager(), session: session(), principal: LEAD }),
    );
    expect(lead.isError).toBe(true);
    expect(lead.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(leadRegistry.update).not.toHaveBeenCalled();

    const adminRegistry = makeRegistry([makeEntry({ name: 'inst', origin: 'instance', author: null })]);
    const admin = await synthMcpEnableTool.execute(
      { name: 'inst', enabled: false, level: 'instance' },
      makeCtx({ registry: adminRegistry, manager: makeManager(), session: session(), principal: ADMIN }),
    );
    expect(admin.isError).toBeUndefined();
    expect(adminRegistry.update).toHaveBeenCalled();
  });

  it('LEAD может update/remove свою user-запись (автор)', async () => {
    const entry = makeEntry({ name: 'mine', author: { userId: 'lead', username: 'lead' } });
    const updateRegistry = makeRegistry([entry]);
    const updated = await synthMcpUpdateTool.execute(
      { name: 'mine', enabled: false },
      makeCtx({ registry: updateRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(updated.isError).toBeUndefined();
    expect(updateRegistry.update).toHaveBeenCalled();

    const removeRegistry = makeRegistry([entry]);
    const removed = await synthMcpRemoveTool.execute(
      { name: 'mine' },
      makeCtx({ registry: removeRegistry, manager: makeManager(), principal: LEAD }),
    );
    expect(removed.isError).toBeUndefined();
    expect(removeRegistry.remove).toHaveBeenCalled();
  });
});

/**
 * Событие шины `mcp.updated` на путях мутации реестра из чата.
 *
 * Баг: «панель MCP показывает старый состав серверов, пока не перезагрузишь
 * страницу». Правка тулом `synth_mcp_*` шла мимо UI — сервер о ней молчал.
 *
 * Проверяется: событие публикуется **после** успешной мутации (add/update/
 * remove/enable уровня инстанса), без шины в `extra` тулы работают как раньше,
 * в payload есть `scopeId` записи (PROP-146: `null` — instance, `projectId` —
 * проектная), а конфига сервера нет — `env`/`headers`/`auth` содержат секреты
 * (инвариант 13 `AGENTS.md`).
 */
describe('событие `mcp.updated` (write-тулы MCP)', () => {
  /** Фейковая шина: пишет инстансные события, сессионные — тоже (для паритета). */
  function makeBus() {
    const instanceEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const bus = {
      instanceEvents,
      publish: vi.fn(),
      publishInstance: vi.fn((type: string, data: Record<string, unknown> = {}) => {
        instanceEvents.push({ type, data });
      }),
    };
    return bus;
  }

  const ADMIN = { userId: 'admin', roles: ['ADMIN'] };

  it('add публикует { name, action: add, scopeId } в инстансный канал', async () => {
    const registry = makeRegistry();
    const bus = makeBus();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig },
      makeCtx({ registry, manager: makeManager(), session: session(), eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    // PROP-146: запись ушла в проект сессии разговора — в событии его id.
    expect(bus.instanceEvents).toEqual([
      { type: 'mcp.updated', data: { action: 'add', name: 'srv', scopeId: 'p1' } },
    ]);
  });

  it('instance-запись (ADMIN) → в событии scopeId: null (PROP-146)', async () => {
    const registry = makeRegistry();
    const bus = makeBus();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig, origin: 'instance' },
      makeCtx({ registry, manager: makeManager(), principal: ADMIN, eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(bus.instanceEvents).toEqual([
      { type: 'mcp.updated', data: { action: 'add', name: 'srv', scopeId: null } },
    ]);
  });

  it('update публикует action: update со scopeId записи', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const bus = makeBus();
    const result = await synthMcpUpdateTool.execute(
      { name: 'srv', enabled: false },
      makeCtx({ registry, manager: makeManager(), eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(bus.instanceEvents).toEqual([
      { type: 'mcp.updated', data: { action: 'update', name: 'srv', scopeId: 'p1' } },
    ]);
  });

  it('remove публикует action: remove со scopeId записи', async () => {
    const entry = makeEntry({ name: 'srv', author: { userId: 'u1', username: 'u1' } });
    const registry = makeRegistry([entry]);
    const bus = makeBus();
    const result = await synthMcpRemoveTool.execute(
      { name: 'srv' },
      makeCtx({ registry, manager: makeManager(), eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(bus.instanceEvents).toEqual([
      { type: 'mcp.updated', data: { action: 'remove', name: 'srv', scopeId: 'p1' } },
    ]);
  });

  it('enable уровня инстанса публикует action: enable со scope: instance', async () => {
    const entry = makeEntry({ name: 'srv', origin: 'instance', author: null });
    const registry = makeRegistry([entry]);
    const bus = makeBus();
    const result = await synthMcpEnableTool.execute(
      { name: 'srv', enabled: false, level: 'instance' },
      makeCtx({ registry, manager: makeManager(), session: session(), principal: ADMIN, eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    expect(bus.instanceEvents).toEqual([
      { type: 'mcp.updated', data: { action: 'enable', name: 'srv', scope: 'instance' } },
    ]);
  });

  it('уровни session/project инстансного события не публикуют (у них свои)', async () => {
    const entry = makeEntry({ name: 'srv' });
    const registry = makeRegistry([entry]);
    const bus = makeBus();
    await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'session' },
      makeCtx({ registry, manager: makeManager(), session: session(), eventBus: bus as unknown as EventBus }),
    );
    await synthMcpEnableTool.execute(
      { name: 'srv', enabled: true, level: 'project' },
      makeCtx({ registry, manager: makeManager(), session: session(), project: project(), eventBus: bus as unknown as EventBus }),
    );
    expect(bus.instanceEvents).toEqual([]);
    expect(bus.publish).toHaveBeenCalledWith('s1', 'session.updated', expect.objectContaining({ session_id: 's1' }));
    expect(bus.publish).toHaveBeenCalledWith('project:p1', 'project.updated', { project_id: 'p1' });
  });

  it('без шины в extra тулы работают как раньше (событий нет, падений нет)', async () => {
    const registry = makeRegistry();
    const added = await synthMcpAddTool.execute(
      { name: 'srv', config: httpConfig },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );
    expect(added.isError).toBeUndefined();

    const removed = await synthMcpRemoveTool.execute(
      { name: 'srv' },
      makeCtx({ registry, manager: makeManager() }),
    );
    expect(removed.isError).toBeUndefined();
    expect(registry.entries).toHaveLength(0);
  });

  it('в payload события нет конфига: env/headers не уходят в шину', async () => {
    const registry = makeRegistry();
    const bus = makeBus();
    const result = await synthMcpAddTool.execute(
      {
        name: 'srv',
        config: { type: 'http', url: 'https://93.184.216.34/mcp', env: { SECRET_ENV: 'SECRET-VALUE' } },
      },
      makeCtx({ registry, manager: makeManager(), session: session(), eventBus: bus as unknown as EventBus }),
    );
    expect(result.isError).toBeUndefined();
    const serialized = JSON.stringify(bus.instanceEvents);
    expect(serialized).not.toContain('SECRET-VALUE');
    expect(serialized).not.toContain('SECRET_ENV');
    expect(serialized).not.toContain('"config"');
    expect(serialized).not.toContain('"headers"');
    expect(serialized).not.toContain('"env"');
    const [event] = bus.instanceEvents;
    expect(Object.keys(event!.data).sort()).toEqual(['action', 'name', 'scopeId']);
  });
});

/**
 * PROP-145 (шаг 2a): `synth_mcp_add`/`synth_mcp_update` и ссылка на секрет vault.
 *
 * Инварианты:
 * - право использовать секрет проверяет **тот же шов** `canUseSecret`, что у
 *   HTTP-границы (своя копия правила разошлась бы с роутом);
 * - отказано — тул отдаёт ключ `instance.mcp.secret_denied` с причиной;
 * - порт секретов не подключён — отказ (fail-closed), мутации нет;
 * - значение секрета не попадает ни в контент ответа, ни в событие шины.
 */
describe('PROP-145: секрет vault в synth_mcp_add/synth_mcp_update', () => {
  /** Фиктивное значение: проверяем, что оно не утекает в ответы. */
  const SECRET_VALUE = 'test-token-123';

  const secretConfig = (auth: McpServerConfig['auth']): McpServerConfig => ({
    type: 'http',
    url: 'https://93.184.216.34/mcp',
    ...(auth ? { auth } : {}),
  });

  /** Vault-заглушка с instance- и project-секретом проекта `p1`. */
  async function makeVault(options: { withProjectSecret?: boolean; kind?: 'token' | 'hash' } = {}) {
    const instanceSecret = await vault.create({
      name: `instance-${options.kind ?? 'token'}`,
      scope: 'instance',
      kind: options.kind ?? 'token',
      value: SECRET_VALUE,
      createdBy: null,
    });
    const projectSecret = options.withProjectSecret
      ? await vault.create({
          name: 'project-token',
          scope: 'project',
          projectId: 'p1',
          kind: 'token',
          value: SECRET_VALUE,
          createdBy: 'u1',
        })
      : null;
    return { instanceId: instanceSecret.id, projectId: projectSecret?.id ?? null };
  }

  let vault: MemoryVaultSecretRepository;

  beforeEach(() => {
    vault = new MemoryVaultSecretRepository();
  });

  it('нет права на секрет → отказ instance.mcp.secret_denied, запись не создана', async () => {
    const registry = makeRegistry();
    const { instanceId } = await makeVault();
    // USER-владелец проекта p1 ссылается на **instance**-секрет: сквозного
    // доступа роли нет, поэтому отказ `no_grant`.
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: instanceId }) },
      makeCtx({ registry, manager: makeManager(), session: session(), vaultSecrets: vault }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('no_grant');
    expect(result.content).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('ADMIN-контекст: instance-секрет подставляется → запись создана', async () => {
    const registry = makeRegistry();
    const { instanceId } = await makeVault();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: instanceId }), projectId: 'p1' },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBeUndefined();
    expect(registry.add).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'srv',
        origin: 'project',
        config: expect.objectContaining({ auth: { kind: 'secret', secretId: instanceId } }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('проектный секрет своего проекта + право редактирования → успех', async () => {
    const registry = makeRegistry();
    const { projectId } = await makeVault({ withProjectSecret: true });
    const result = await synthMcpAddTool.execute(
      {
        name: 'srv',
        config: secretConfig({
          kind: 'secret',
          secretId: projectId!,
          scope: 'project',
          projectId: 'p1',
        }),
      },
      makeCtx({ registry, manager: makeManager(), session: session(), vaultSecrets: vault }),
    );

    expect(result.isError).toBeUndefined();
    expect(registry.add).toHaveBeenCalledWith(
      expect.objectContaining({ origin: 'project', scopeId: 'p1' }),
    );
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('несуществующий секрет → отказ с текстом «не найден»', async () => {
    const registry = makeRegistry();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: 'sec_missing' }) },
      makeCtx({ registry, manager: makeManager(), session: session(), vaultSecrets: vault }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('sec_missing');
    expect(result.content).toContain('не найден');
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('порт секретов не подключён → отказ (fail-closed)', async () => {
    const registry = makeRegistry();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: 'sec_1' }) },
      makeCtx({ registry, manager: makeManager(), session: session() }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('необратимый hash → отказ (hash_not_usable)', async () => {
    const registry = makeRegistry();
    const { instanceId } = await makeVault({ kind: 'hash' });
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: instanceId }), projectId: 'p1' },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('hash_not_usable');
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('synth_mcp_update: instance-запись + проектный секрет → отказ (scope_mismatch)', async () => {
    const registry = makeRegistry([
      makeEntry({ name: 'srv', origin: 'instance', scopeId: null }),
    ]);
    const { projectId } = await makeVault({ withProjectSecret: true });
    const result = await synthMcpUpdateTool.execute(
      {
        name: 'srv',
        config: secretConfig({
          kind: 'secret',
          secretId: projectId!,
          scope: 'project',
          projectId: 'p1',
        }),
      },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('scope_mismatch');
    expect(registry.update).not.toHaveBeenCalled();
  });

  it('synth_mcp_update: instance-запись + instance-секрет (ADMIN) → успех', async () => {
    const registry = makeRegistry([
      makeEntry({ name: 'srv', origin: 'instance', scopeId: null }),
    ]);
    const { instanceId } = await makeVault();
    const result = await synthMcpUpdateTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: instanceId }) },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBeUndefined();
    expect(registry.update).toHaveBeenCalledWith(
      'mcp_srv',
      expect.objectContaining({
        config: expect.objectContaining({ auth: { kind: 'secret', secretId: instanceId } }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('synth_mcp_update: проектная запись + instance-секрет без ADMIN → отказ', async () => {
    const registry = makeRegistry([makeEntry({ name: 'srv' })]);
    const { instanceId } = await makeVault();
    const result = await synthMcpUpdateTool.execute(
      { name: 'srv', config: secretConfig({ kind: 'secret', secretId: instanceId }) },
      makeCtx({ registry, manager: makeManager(), session: session(), vaultSecrets: vault }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(registry.update).not.toHaveBeenCalled();
  });
});

/**
 * PROP-145 (шаг 3a): `config.envSecrets` в write-тулах реестра
 * (`synth_mcp_add`/`synth_mcp_update`).
 *
 * Правила те же, что у HTTP-границы (`server/mcp-secret-guard.ts`): право на
 * каждую ссылку решает шов `canUseSecret`, значения секрета в ответе тула нет.
 * Ссылки, уже лежащие в записи, повторно не проверяются (правка снимком из UI).
 */
describe('PROP-145 шаг 3a: envSecrets в synth_mcp_add/synth_mcp_update', () => {
  /** Фиктивное значение: проверяем, что оно не утекает в ответы. */
  const ENV_VALUE = 'vault-env-token-8520';

  /** stdio-конфиг с `envSecrets` (переменная окружения из vault). */
  const envSecretConfig = (
    envSecrets: Record<string, { secretId: string }>,
    env: Record<string, string> = { NODE_ENV: 'production' },
  ): McpServerConfig => ({
    type: 'stdio',
    command: 'node',
    args: ['s.js'],
    env,
    envSecrets,
  });

  let vault: MemoryVaultSecretRepository;

  beforeEach(() => {
    vault = new MemoryVaultSecretRepository();
  });

  /** Instance-секрет в vault (`token` либо `hash`). */
  async function createSecret(kind: 'token' | 'hash' = 'token'): Promise<string> {
    const created = await vault.create({
      name: `instance-env-${kind}`,
      scope: 'instance',
      kind,
      value: ENV_VALUE,
      createdBy: null,
    });
    return created.id;
  }

  it('нет права (USER): stdio + envSecrets → instance.mcp.instance_forbidden', async () => {
    const registry = makeRegistry();
    const secretId = await createSecret();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: envSecretConfig({ GITEA_TOKEN: { secretId } }) },
      makeCtx({ registry, manager: makeManager(), session: session(), vaultSecrets: vault }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.instance_forbidden' });
    expect(registry.add).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(ENV_VALUE);
  });

  it('ADMIN: envSecrets сохраняется ссылкой, значения нет в ответе', async () => {
    const registry = makeRegistry();
    const secretId = await createSecret();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: envSecretConfig({ GITEA_TOKEN: { secretId } }) },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBeUndefined();
    expect(registry.add).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'srv',
        origin: 'instance',
        config: expect.objectContaining({ envSecrets: { GITEA_TOKEN: { secretId } } }),
      }),
    );
    // Ответ тула конфиг не отдаёт вовсе — значения секрета в нём нет ни в каком виде.
    expect(JSON.stringify(result)).not.toContain(ENV_VALUE);
  });

  it('ADMIN: несуществующий секрет в envSecrets → secret_denied, запись не создана', async () => {
    const registry = makeRegistry();
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: envSecretConfig({ GITEA_TOKEN: { secretId: 'sec_missing' } }) },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('sec_missing');
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('ADMIN: hash в envSecrets → secret_denied (hash_not_usable)', async () => {
    const registry = makeRegistry();
    const secretId = await createSecret('hash');
    const result = await synthMcpAddTool.execute(
      { name: 'srv', config: envSecretConfig({ TOKEN_HASH: { secretId } }) },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.i18n).toMatchObject({ key: 'instance.mcp.secret_denied' });
    expect(result.content).toContain('hash_not_usable');
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('ключ и в env, и в envSecrets → отказ схемы с MCP_ENV_SECRET_DUPLICATE', async () => {
    const registry = makeRegistry();
    const secretId = await createSecret();
    const result = await synthMcpAddTool.execute(
      {
        name: 'srv',
        config: envSecretConfig({ GITEA_TOKEN: { secretId } }, { GITEA_TOKEN: 'plain-in-env' }),
      },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('MCP_ENV_SECRET_DUPLICATE');
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('synth_mcp_update: та же ссылка envSecrets правится без повторной проверки секрета', async () => {
    const registry = makeRegistry([
      makeEntry({
        name: 'srv',
        origin: 'instance',
        scopeId: null,
        config: envSecretConfig({ GITEA_TOKEN: { secretId: 'sec_removed' } }),
      }),
    ]);
    // Секрет уже удалён из vault: запись правится снимком с той же ссылкой —
    // право проверено при первой записи, повторной проверки нет.
    const result = await synthMcpUpdateTool.execute(
      {
        name: 'srv',
        config: envSecretConfig({ GITEA_TOKEN: { secretId: 'sec_removed' } }, { NODE_ENV: 'test' }),
      },
      makeCtx({
        registry,
        manager: makeManager(),
        session: session(),
        vaultSecrets: vault,
        principal: { userId: 'u1', roles: ['ADMIN'] },
      }),
    );

    expect(result.isError).toBeUndefined();
    expect(registry.update).toHaveBeenCalled();
  });
});
