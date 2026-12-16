/**
 * F-P3 (REPORT.md, security-аудит MEDIUM): журнал решений (`scope:'permission'`)
 * должен фиксировать **и выдачу** `allow` через API, и фактического актора.
 *
 * До фикса: `PATCH /sessions/:id { settings.permission }` писал только `revoke`
 * (снятие allow), а `actor` брал из владельца сессии — действие ADMIN'а/другого
 * пользователя приписывалось владельцу, а самое опасное действие (эскалация,
 * `execute_shell: 'allow'`) не журналировалось вовсе.
 *
 * Проверяем: `action:'allow'` с `after.tool/after.pattern` и `via:'api'`,
 * `action:'revoke'` для снятия, `actor` = id **запросившего**, best-effort (сбой
 * порта не ломает PATCH) и unit-таблицу `addedAllowRules`/`revokedAllowRules`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addedAllowRules, createSessionRoutes, revokedAllowRules } from './sessions.js';
import { SessionManager, EventBus, FileStore, ProjectStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { ProjectRole } from '@itphx/synth-shared';
import type { SecurityAuditEntry } from '@itphx/synth-shared';

/** Подменный журнал: складывает записи, `list`/`clear` — минимальные заглушки. */
function createAuditStub(failing = false): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    append: async (entry: SecurityAuditEntry) => {
      if (failing) throw new Error('порт журнала недоступен');
      entries.push(entry);
    },
    list: async () => [...entries].reverse(),
    clear: async () => {
      const removed = entries.length;
      entries.length = 0;
      return removed;
    },
  };
}

function createMockAuth() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

interface TestWorld {
  app: Hono;
  sessionManager: SessionManager;
  audit: ReturnType<typeof createAuditStub>;
  /** Сессия владельца `owner` в общем проекте (участник — `admin`/`editor`). */
  sessionId: string;
}

async function buildWorld(
  tmpDir: string,
  opts: { audit?: SecurityAuditRepository } = {},
): Promise<TestWorld> {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };
  const audit = (opts.audit ?? createAuditStub()) as ReturnType<typeof createAuditStub>;
  const userIdOf = (c: Context): string => c.req.header('x-user') ?? 'anonymous';
  const elevatedOf = (c: Context): boolean => {
    const role = c.req.header('x-role') ?? 'USER';
    return role === 'ADMIN' || role === 'LEAD';
  };

  const project = projectStore.create('Shared', 'owner');
  project.members['editor'] = ProjectRole.EDITOR;
  await projectStore.save(project);

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
      securityAudit: opts.audit ?? audit,
    },
    {
      resolveUserId: userIdOf,
      canAccess: (session, c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId || elevatedOf(c);
      },
      resolveCanAccessExtra: async (session, _c, userId, access) => {
        if (!session.projectId) return false;
        const loaded = await projectStore.load(session.projectId);
        if (!loaded) return false;
        const role = loaded.members?.[userId];
        return access === 'read'
          ? loaded.ownerId === userId || userId in (loaded.members ?? {})
          : loaded.ownerId === userId || role === ProjectRole.OWNER || role === ProjectRole.EDITOR;
      },
      resolveElevated: elevatedOf,
    },
  ));

  const session = await sessionManager.createSession({
    title: 'Сессия',
    userId: 'owner',
    ownerId: 'owner',
    projectId: project.id,
    settings: { permission: { rules: {}, askTimeoutMs: 60_000 } },
  });

  return { app, sessionManager, audit, sessionId: session.id };
}

async function patch(
  world: TestWorld,
  actor: { userId: string; role?: string },
  settings: Record<string, unknown>,
): Promise<Response> {
  return world.app.request(`/api/v2/sessions/${world.sessionId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'x-user': actor.userId,
      'x-role': actor.role ?? 'USER',
    },
    body: JSON.stringify({ settings }),
  });
}

type AuditAfter = {
  sessionId?: string;
  tool?: string;
  pattern?: string;
  action?: string;
  via?: string;
};

describe('F-P3: журнал решений фиксирует выдачу allow и фактического актора', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-permission-audit-'));
    world = await buildWorld(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('PATCH добавляет allow-правило → запись action:allow с after.tool/after.pattern', async () => {
    const res = await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/etc/passwd': 'allow' } } },
    });
    expect(res.status).toBe(200);

    const allow = world.audit.entries.filter((e) => e.action === 'allow');
    expect(allow).toHaveLength(1);
    const after = allow[0]!.after as AuditAfter;
    expect(after).toMatchObject({
      sessionId: world.sessionId,
      tool: 'read_file',
      pattern: '/etc/passwd',
      action: 'allow',
      via: 'api',
    });
    expect(allow[0]!.before).toBeNull();
    expect(allow[0]!.scope).toBe('permission');
  });

  it('PATCH снимает allow-правило → запись action:revoke (before с правилом)', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { execute_shell: { 'echo *': 'allow' } } },
    });
    world.audit.entries.length = 0;

    const res = await patch(world, { userId: 'owner' }, {
      permission: { rules: { execute_shell: { 'echo *': 'deny' } } },
    });
    expect(res.status).toBe(200);

    const revoke = world.audit.entries.filter((e) => e.action === 'revoke');
    expect(revoke).toHaveLength(1);
    expect(revoke[0]!.before).toMatchObject({
      sessionId: world.sessionId,
      tool: 'execute_shell',
      pattern: 'echo *',
      action: 'allow',
    });
    expect(revoke[0]!.after).toBeNull();
  });

  it('actor = id запросившего: правило чужой сессии меняет ADMIN — в журнале ADMIN, не владелец', async () => {
    const res = await patch(world, { userId: 'admin', role: 'ADMIN' }, {
      permission: { rules: { execute_shell: 'allow' } },
    });
    expect(res.status).toBe(200);

    const allow = world.audit.entries.filter((e) => e.action === 'allow');
    expect(allow).toHaveLength(1);
    expect(allow[0]!.actor).toBe('admin');
  });

  it('actor = владелец, когда правило правит он сам', async () => {
    await patch(world, { userId: 'owner' }, { permission: { rules: { execute_shell: 'allow' } } });
    expect(world.audit.entries[0]!.actor).toBe('owner');
  });

  it('выдача правила тула целиком → after без pattern', async () => {
    await patch(world, { userId: 'owner' }, { permission: { rules: { execute_shell: 'allow' } } });
    const after = world.audit.entries[0]!.after as AuditAfter;
    expect(after.tool).toBe('execute_shell');
    expect(after.pattern).toBeUndefined();
  });

  it('неизменённое permission не пишет ни одной записи (эхо снимка)', async () => {
    await patch(world, { userId: 'owner' }, { permission: { rules: { execute_shell: 'allow' } } });
    world.audit.entries.length = 0;

    const res = await patch(world, { userId: 'owner' }, { permission: { rules: { execute_shell: 'allow' } } });
    expect(res.status).toBe(200);
    expect(world.audit.entries).toHaveLength(0);
  });

  it('best-effort: сбой порта не ломает PATCH', async () => {
    const failing = createAuditStub(true);
    const brokenWorld = await buildWorld(tmpDir, { audit: failing });

    const res = await patch(brokenWorld, { userId: 'owner' }, {
      permission: { rules: { execute_shell: 'allow' } },
    });
    expect(res.status).toBe(200);
    const session = await brokenWorld.sessionManager.getSessionMeta(brokenWorld.sessionId);
    expect(session!.settings.permission?.rules).toEqual({ execute_shell: 'allow' });
  });
});

describe('F-P3: addedAllowRules/revokedAllowRules — таблица пар tool/pattern', () => {
  it('addedAllowRules: правило тула целиком', () => {
    expect(addedAllowRules({ rules: {} }, { rules: { execute_shell: 'allow' } }))
      .toEqual([{ tool: 'execute_shell', action: 'allow' }]);
  });

  it('addedAllowRules: паттерн объектного правила', () => {
    expect(addedAllowRules(
      { rules: { read_file: { '/a': 'ask' } } },
      { rules: { read_file: { '/a': 'ask', '/b': 'allow' } } },
    )).toEqual([{ tool: 'read_file', pattern: '/b', action: 'allow' }]);
  });

  it('addedAllowRules: уже разрешённое не считается выдачей', () => {
    expect(addedAllowRules(
      { rules: { execute_shell: 'allow' } },
      { rules: { execute_shell: 'allow' } },
    )).toEqual([]);
    expect(addedAllowRules(
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'allow' } } },
    )).toEqual([]);
    // Тул целиком уже был `allow` — паттерн уже разрешён (шире).
    expect(addedAllowRules(
      { rules: { execute_shell: 'allow' } },
      { rules: { execute_shell: { 'echo *': 'allow' } } },
    )).toEqual([]);
  });

  it('addedAllowRules: deny/ask не выдача', () => {
    expect(addedAllowRules({ rules: {} }, { rules: { execute_shell: 'deny', read_file: 'ask' } }))
      .toEqual([]);
  });

  it('addedAllowRules: расширение до правила тула целиком — одна запись', () => {
    expect(addedAllowRules(
      { rules: { execute_shell: { 'echo *': 'allow' } } },
      { rules: { execute_shell: 'allow' } },
    )).toEqual([{ tool: 'execute_shell', action: 'allow' }]);
  });

  it('addedAllowRules: правила нет/мусор/пусто — пустой результат', () => {
    expect(addedAllowRules(undefined, undefined)).toEqual([]);
    expect(addedAllowRules(null, { rules: null })).toEqual([]);
    expect(addedAllowRules('bogus', { rules: { execute_shell: 'allow' } }))
      .toEqual([{ tool: 'execute_shell', action: 'allow' }]);
    expect(addedAllowRules({ rules: {} }, { rules: {} })).toEqual([]);
  });

  it('revokedAllowRules: правило тула целиком', () => {
    expect(revokedAllowRules({ rules: { execute_shell: 'allow' } }, { rules: {} }))
      .toEqual([{ tool: 'execute_shell', action: 'allow' }]);
  });

  it('revokedAllowRules: паттерн снят, но тул целиком остался allow — не снятие', () => {
    expect(revokedAllowRules(
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: 'allow' } },
    )).toEqual([]);
    expect(revokedAllowRules(
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'deny' } } },
    )).toEqual([{ tool: 'read_file', pattern: '/a', action: 'allow' }]);
  });

  it('revokedAllowRules: ask/deny в before не снимаются', () => {
    expect(revokedAllowRules({ rules: { execute_shell: 'deny' } }, { rules: {} })).toEqual([]);
  });

  it('симметрия: выдача и снятие одного и того же правила', () => {
    const before = { rules: {} };
    const after = { rules: { execute_shell: { 'echo *': 'allow' } } };
    expect(addedAllowRules(before, after)).toEqual(revokedAllowRules(after, before));
  });
});

describe('ADR-029: settings.permissionRuleMeta — авторство и время allow-правил (PATCH)', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-permission-meta-'));
    world = await buildWorld(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const metaOf = async () =>
    (await world.sessionManager.getSessionMeta(world.sessionId))!.settings.permissionRuleMeta;

  it('выдача объектного allow-правила → запись с by/at', async () => {
    const res = await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
    });
    expect(res.status).toBe(200);
    const meta = await metaOf();
    expect(meta).toHaveLength(1);
    expect(meta![0]).toMatchObject({ tool: 'read_file', pattern: '/a', by: 'owner' });
    expect(Number.isNaN(Date.parse(meta![0]!.at))).toBe(false);
  });

  it('выдача правила тула целиком → запись без pattern', async () => {
    await patch(world, { userId: 'owner' }, { permission: { rules: { execute_shell: 'allow' } } });
    const meta = await metaOf();
    expect(meta).toEqual([expect.objectContaining({ tool: 'execute_shell', by: 'owner' })]);
    expect(meta![0]!.pattern).toBeUndefined();
  });

  it('снятие правила удаляет его запись; без allow-правил мета очищается', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' }, write_file: 'allow' } },
    });
    expect(await metaOf()).toHaveLength(2);

    await patch(world, { userId: 'owner' }, {
      permission: { rules: { write_file: 'allow' } },
    });
    const meta = await metaOf();
    expect(meta).toEqual([expect.objectContaining({ tool: 'write_file' })]);
    expect(meta!.some((m) => m.tool === 'read_file')).toBe(false);

    await patch(world, { userId: 'owner' }, { permission: { rules: {} } });
    expect(await metaOf()).toBeUndefined();
  });

  it('tool-wide снимает записи покрытых паттернов; выживший паттерн сохраняет by/at', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow', '/b': 'allow' } } },
    });
    const before = await metaOf();
    const aBefore = before!.find((m) => m.pattern === '/a')!;
    const bBefore = before!.find((m) => m.pattern === '/b')!;

    await patch(world, { userId: 'admin', role: 'ADMIN' }, {
      permission: { rules: { read_file: { '/a': 'deny', '/b': 'allow' } } },
    });
    const afterRemove = await metaOf();
    expect(afterRemove).toEqual([
      expect.objectContaining({ tool: 'read_file', pattern: '/b', by: 'owner', at: bBefore.at }),
    ]);

    // Расширение до правила тула целиком: паттерны сняты, одна запись tool-wide.
    await patch(world, { userId: 'admin', role: 'ADMIN' }, {
      permission: { rules: { read_file: 'allow' } },
    });
    const afterWide = await metaOf();
    expect(afterWide).toHaveLength(1);
    expect(afterWide![0]).toMatchObject({ tool: 'read_file', by: 'admin' });
    expect(afterWide![0]!.pattern).toBeUndefined();
    expect(afterWide![0]!.at >= bBefore.at).toBe(true);
    expect(aBefore.at).toBeTruthy();
  });

  it('повторная выдача после снятия обновляет by/at', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
    });
    await patch(world, { userId: 'owner' }, { permission: { rules: {} } });
    expect(await metaOf()).toBeUndefined();

    await patch(world, { userId: 'admin', role: 'ADMIN' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
    });
    const meta = await metaOf();
    expect(meta).toEqual([expect.objectContaining({ tool: 'read_file', pattern: '/a', by: 'admin' })]);
  });

  it('эхо снимка настроек (в т.ч. клиентское permissionRuleMeta) мету не перетирает', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
    });
    const first = (await metaOf())![0]!;

    const res = await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
      permissionRuleMeta: [{ tool: 'read_file', pattern: '/a', by: 'attacker', at: '1999-01-01T00:00:00.000Z' }],
    });
    expect(res.status).toBe(200);
    const meta = await metaOf();
    expect(meta).toEqual([first]);
  });

  it('правила не менялись — записи выживших правил сохраняют прежние by/at', async () => {
    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow' } } },
    });
    const first = (await metaOf())![0]!;

    await patch(world, { userId: 'owner' }, {
      permission: { rules: { read_file: { '/a': 'allow', '/b': 'allow' } } },
    });
    const meta = await metaOf();
    expect(meta).toHaveLength(2);
    expect(meta!.find((m) => m.pattern === '/a')).toEqual(first);
    expect(meta!.find((m) => m.pattern === '/b')).toMatchObject({ by: 'owner' });
  });
});
