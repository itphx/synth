/**
 * Матрица доступа тулов диагностики и поиска — по правилу HTTP-границы
 * (`isSessionVisible`, аудит F-1): владелец / viewer / editor / projectOwner /
 * admin / lead / auditor / stranger; `AUDITOR` — не elevated, чужие сессии
 * закрыты (`session.forbidden`).
 *
 * Вынесено из `instance-diagnostics.test.ts` (ADR-095: размер файла).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MessageRole,
  ProjectRole,
  resolveProjectAccess,
  type Message,
  type Project,
  type SecurityAuditEntry,
  type Session,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@itphx/synth-shared';
import {
  synthSessionInspectTool,
  synthPermissionJournalTool,
  synthSessionPendingTool,
  synthSessionHistoryTool,
  synthSessionDebugTool,
  type DiagnosticsDeps,
} from './instance-diagnostics.js';
import { synthSearchTool } from './instance-search.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { PendingApprovalRepository } from '../../storage/ports/pending-approval-repository.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import type { ToolPrincipal } from './project-resolve.js';

const T0 = '2026-01-01T00:00:00.000Z';
const STANDALONE_META = { mode: 'standalone' } as unknown as InstanceRuntimeMeta;

function makeSession(over: {
  id: string;
  ownerId?: string;
  projectId?: string;
  messages?: Message[];
}): Session {
  return {
    id: over.id,
    title: over.id,
    sessionOrigin: 'user',
    ownerId: over.ownerId,
    projectId: over.projectId,
    messages: over.messages ?? [],
    pendingMessages: [],
    steerInbox: [],
    status: {},
    settings: {},
    checkpoints: [],
    stickyNotes: [],
    references: [],
    createdAt: T0,
    updatedAt: T0,
  } as unknown as Session;
}

function makeMessage(over: { id: string; content?: string }): Message {
  return {
    id: over.id,
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [],
    content: over.content ?? 'hi',
    createdAt: T0,
    disabled: false,
    pinned: false,
    hidden: false,
  } as unknown as Message;
}

function makeAuditEntry(over: { id: string; sessionId?: string; actor?: string }): SecurityAuditEntry {
  return {
    id: over.id,
    ts: T0,
    actor: over.actor ?? 'u1',
    scope: 'permission',
    action: 'allow',
    source: 'runtime',
    before: null,
    after: {
      sessionId: over.sessionId,
      toolName: 'execute_shell',
      outcome: 'user',
    },
    version: 1,
  } as unknown as SecurityAuditEntry;
}

interface FakeDeps {
  deps: DiagnosticsDeps;
  auditList: ReturnType<typeof vi.fn>;
  pendingList: ReturnType<typeof vi.fn>;
}

function makeDeps(opts: { audit?: SecurityAuditEntry[] } = {}): FakeDeps {
  const auditList = vi.fn(async () => opts.audit ?? []);
  const pendingList = vi.fn(async () => []);
  const deps: DiagnosticsDeps = {
    securityAudit: {
      append: vi.fn(async () => undefined),
      list: auditList,
      clear: vi.fn(async () => 0),
    } as unknown as SecurityAuditRepository,
    pendingApprovals: {
      save: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      list: pendingList,
      clear: vi.fn(async () => 0),
    } as unknown as PendingApprovalRepository,
  };
  return { deps, auditList, pendingList };
}

interface CtxOptions {
  sessions: Session[];
  principal: ToolPrincipal | null;
  projectStore?: ProjectStoreContract;
  fake?: FakeDeps;
  currentSessionId?: string;
}

function makeCtx(opts: CtxOptions): { ctx: ToolContext } {
  const sessions = opts.sessions;
  const listSessions = vi.fn(async (filter?: { userId?: string; projectIds?: string[] }) => {
    if (!filter?.userId) return sessions;
    return sessions.filter((session) => (session.ownerId || session.userId) === filter.userId
      || (session.projectId !== undefined && filter.projectIds?.includes(session.projectId) === true));
  });
  const getSession = vi.fn(async (id: string) => sessions.find((session) => session.id === id) ?? null);
  const getSessionMeta = vi.fn(async (id: string) => {
    const found = sessions.find((session) => session.id === id);
    if (!found) return null;
    if (!found.messages?.length) return found;
    return { ...found, messages: [], checkpoints: [], references: [], stickyNotes: [] };
  });
  const searchMessages = vi.fn(async () => ({ hits: [], hasMore: false }));
  const sessionManager = {
    listSessions,
    getSession,
    getSessionMeta,
    searchMessages,
  } as unknown as SessionManager;
  const diagnostics = opts.fake?.deps ?? makeDeps().deps;
  const currentSessionId = opts.currentSessionId ?? 's-private';
  const ctx = {
    sessionId: currentSessionId,
    messageId: 'm1',
    abortSignal: new AbortController().signal,
    workingDir: '/work',
    dataDir: '/data',
    extra: {
      instanceMeta: STANDALONE_META,
      ...(opts.principal ? { principal: opts.principal } : {}),
      sessionId: currentSessionId,
      sessionManager,
      ...(opts.projectStore ? { projectStore: opts.projectStore } : {}),
      diagnostics,
    },
  } as unknown as ToolContext;
  return { ctx };
}

function i18nKey(result: ToolResult): string | undefined {
  return (result.metadata?.i18n as { key?: string } | undefined)?.key;
}

function rows(result: ToolResult): Array<Record<string, unknown>> {
  return (result.metadata?.sessions ?? []) as Array<Record<string, unknown>>;
}

function items(result: ToolResult): Array<Record<string, unknown>> {
  return (result.metadata?.entries ?? []) as Array<Record<string, unknown>>;
}

describe('доступ: список сессий и журнал (проектное чтение, AUDITOR не elevated)', () => {

  it('viewer проекта видит сессии проекта в списке; AUDITOR — только свои (не elevated)', async () => {
    const project: Project = {
      id: 'p1',
      name: 'p1',
      ownerId: 'u9',
      members: { viewer: ProjectRole.VIEWER },
      description: '',
      currentTask: '',
      invariants: '',
      statusMessages: [],
      createdAt: T0,
      updatedAt: T0,
    } as unknown as Project;
    const projectStore = {
      load: async (id: string) => (id === 'p1' ? project : null),
      list: async (filter?: { userId?: string; groups?: readonly string[] }) => {
        if (!filter?.userId) return [project];
        return resolveProjectAccess(project, {
          userId: filter.userId,
          ...(filter.groups ? { groups: filter.groups } : {}),
        }).read ? [project] : [];
      },
    } as unknown as ProjectStoreContract;
    const sessions = [
      makeSession({ id: 'own', ownerId: 'u1' }),
      makeSession({ id: 'project-session', ownerId: 'u9', projectId: 'p1' }),
    ];

    const viewer = await synthSessionInspectTool.execute(
      {},
      makeCtx({ sessions, principal: { userId: 'viewer', roles: ['USER'] }, projectStore }).ctx,
    );
    expect(rows(viewer).map((row) => row.session_id)).toEqual(['project-session']);

    const auditor = await synthSessionInspectTool.execute(
      {},
      makeCtx({ sessions, principal: { userId: 'auditor', roles: ['AUDITOR'] }, projectStore }).ctx,
    );
    expect(i18nKey(auditor)).toBe('session.list_empty');
    expect(rows(auditor)).toEqual([]);
  });

  it('журнал без session_id: viewer проекта видит записи сессии проекта, AUDITOR — нет', async () => {
    const project: Project = {
      id: 'p1',
      name: 'p1',
      ownerId: 'u9',
      members: { viewer: ProjectRole.VIEWER },
      description: '',
      currentTask: '',
      invariants: '',
      statusMessages: [],
      createdAt: T0,
      updatedAt: T0,
    } as unknown as Project;
    const projectStore = {
      load: async (id: string) => (id === 'p1' ? project : null),
    } as unknown as ProjectStoreContract;
    const entries = [makeAuditEntry({ id: 'e-prj', sessionId: 's-prj', actor: 'u9' })];
    const sessions = [makeSession({ id: 's-prj', ownerId: 'u9', projectId: 'p1' })];

    const viewer = await synthPermissionJournalTool.execute(
      {},
      makeCtx({ sessions, principal: { userId: 'viewer', roles: ['USER'] }, projectStore, fake: makeDeps({ audit: entries }) }).ctx,
    );
    expect(items(viewer).map((entry) => entry.id)).toEqual(['e-prj']);

    const auditor = await synthPermissionJournalTool.execute(
      {},
      makeCtx({ sessions, principal: { userId: 'auditor', roles: ['AUDITOR'] }, projectStore, fake: makeDeps({ audit: entries }) }).ctx,
    );
    expect(i18nKey(auditor)).toBe('diagnostics.permission.journal_empty');
    expect(items(auditor)).toEqual([]);
  });

// ─────────────────────────── матрица доступа ────────────────────────────────

/**
 * Матрица доступа — как у HTTP-границы (`routes/session-idor-matrix.test.ts`,
 * правило `isSessionVisible`): owner / viewer / editor / projectOwner / admin /
 * lead / auditor / stranger × сессии (своя, чужая личная, чужая в проекте,
 * своя у auditor, без владельца) × все тулы диагностики и `synth_search(scope=session)`.
 * `AUDITOR` — не elevated: чужие сессии закрыты (`session.forbidden`).
 */
describe('матрица доступа: владелец / viewer / editor / projectOwner / admin / lead / auditor / stranger', () => {
  const PROJECT: Project = {
    id: 'p1',
    name: 'p1',
    ownerId: 'powner',
    members: { viewer: ProjectRole.VIEWER, editor: ProjectRole.EDITOR },
    groupMembers: { team: ProjectRole.VIEWER },
    description: '',
    currentTask: '',
    invariants: '',
    statusMessages: [],
    createdAt: T0,
    updatedAt: T0,
  } as unknown as Project;

  function makeProjectStore(): ProjectStoreContract {
    return {
      load: async (id: string) => (id === PROJECT.id ? PROJECT : null),
      list: async (filter?: { userId?: string; groups?: readonly string[] }) => {
        if (!filter?.userId) return [PROJECT];
        const access = resolveProjectAccess(PROJECT, {
          userId: filter.userId,
          ...(filter.groups ? { groups: filter.groups } : {}),
        });
        return access.read ? [PROJECT] : [];
      },
    } as unknown as ProjectStoreContract;
  }

  const SESSIONS = [
    makeSession({ id: 's-owned', ownerId: 'owner', messages: [makeMessage({ id: 'm1', content: 'hi' })] }),
    makeSession({ id: 's-private', ownerId: 'victim', messages: [makeMessage({ id: 'm2', content: 'hi' })] }),
    makeSession({
      id: 's-project',
      ownerId: 'victim',
      projectId: 'p1',
      messages: [makeMessage({ id: 'm3', content: 'hi' })],
    }),
    makeSession({ id: 's-auditor', ownerId: 'auditor', messages: [makeMessage({ id: 'm4', content: 'hi' })] }),
    makeSession({ id: 's-orphan', messages: [makeMessage({ id: 'm5', content: 'hi' })] }),
  ];

  const CASES: Array<{ tool: ToolDefinition; args: (sessionId: string) => Record<string, unknown> }> = [
    { tool: synthSessionInspectTool, args: (sessionId) => ({ session_id: sessionId }) },
    { tool: synthPermissionJournalTool, args: (sessionId) => ({ session_id: sessionId }) },
    { tool: synthSessionPendingTool, args: (sessionId) => ({ session_id: sessionId }) },
    { tool: synthSessionHistoryTool, args: (sessionId) => ({ session_id: sessionId }) },
    { tool: synthSessionDebugTool, args: (sessionId) => ({ session_id: sessionId }) },
    { tool: synthSearchTool, args: (sessionId) => ({ query: 'hello', scope: 'session', session_id: sessionId }) },
  ];

  /** Ожидание на целевую сессию: true — доступ, false — session.forbidden. */
  const SUBJECTS: Array<{ name: string; principal: ToolPrincipal; access: Record<string, boolean> }> = [
    {
      name: 'владелец (owner)',
      principal: { userId: 'owner', roles: ['USER'] },
      access: { 's-owned': true, 's-private': false, 's-project': false, 's-auditor': false, 's-orphan': true },
    },
    {
      name: 'viewer проекта (участник)',
      principal: { userId: 'viewer', roles: ['USER'] },
      access: { 's-owned': false, 's-private': false, 's-project': true, 's-auditor': false, 's-orphan': true },
    },
    {
      name: 'editor проекта (участник)',
      principal: { userId: 'editor', roles: ['USER'] },
      access: { 's-owned': false, 's-private': false, 's-project': true, 's-auditor': false, 's-orphan': true },
    },
    {
      name: 'projectOwner (владелец проекта)',
      principal: { userId: 'powner', roles: ['USER'] },
      access: { 's-owned': false, 's-private': false, 's-project': true, 's-auditor': false, 's-orphan': true },
    },
    {
      name: 'участник по группе (грант VIEWER)',
      principal: { userId: 'groupie', roles: ['USER'], groups: ['team'] },
      access: { 's-owned': false, 's-private': false, 's-project': true, 's-auditor': false, 's-orphan': true },
    },
    {
      name: 'ADMIN',
      principal: { userId: 'admin', roles: ['ADMIN'] },
      access: { 's-owned': true, 's-private': true, 's-project': true, 's-auditor': true, 's-orphan': true },
    },
    {
      name: 'LEAD',
      principal: { userId: 'lead', roles: ['LEAD'] },
      access: { 's-owned': true, 's-private': true, 's-project': true, 's-auditor': true, 's-orphan': true },
    },
    {
      name: 'AUDITOR (не elevated)',
      principal: { userId: 'auditor', roles: ['AUDITOR'] },
      access: { 's-owned': false, 's-private': false, 's-project': false, 's-auditor': true, 's-orphan': true },
    },
    {
      name: 'чужой (stranger)',
      principal: { userId: 'stranger', roles: ['USER'] },
      access: { 's-owned': false, 's-private': false, 's-project': false, 's-auditor': false, 's-orphan': true },
    },
  ];

  for (const { tool, args } of CASES) {
    for (const { name, principal, access } of SUBJECTS) {
      it(`${tool.name}: ${name}`, async () => {
        for (const session of SESSIONS) {
          const allowed = access[session.id] === true;
          const fake = makeDeps();
          const { ctx } = makeCtx({
            sessions: SESSIONS,
            principal,
            fake,
            projectStore: makeProjectStore(),
            currentSessionId: 's-private',
          });

          const result = await tool.execute(args(session.id), ctx);

          if (allowed) {
            expect(result.isError, `${session.id}: ${i18nKey(result)}`).toBeUndefined();
          } else {
            expect(result.isError, `${session.id}: ожидался session.forbidden`).toBe(true);
            expect(i18nKey(result), session.id).toBe('session.forbidden');
          }
        }
      });
    }

    it(`${tool.name}: нет сессии → session.not_found (сначала чтение, потом решение)`, async () => {
      const fake = makeDeps();
      const { ctx } = makeCtx({ sessions: SESSIONS, principal: { userId: 'admin', roles: ['ADMIN'] }, fake });

      const result = await tool.execute(args('nope'), ctx);

      expect(result.isError).toBe(true);
      expect(i18nKey(result)).toBe('session.not_found');
    });
  }

  it('без принципала: идентичность — владелец сессии разговора (fail-closed для чужой)', async () => {
    const conversation = makeSession({ id: 'conv', ownerId: 'u3' });
    for (const { tool, args } of CASES) {
      const fake = makeDeps();
      const { ctx } = makeCtx({
        sessions: [...SESSIONS, conversation],
        principal: null,
        fake,
        currentSessionId: 'conv',
      });

      const own = await tool.execute(args('conv'), ctx);
      expect(own.isError, tool.name).toBeUndefined();

      const foreign = await tool.execute(args('s-private'), ctx);
      expect(foreign.isError, tool.name).toBe(true);
      expect(i18nKey(foreign), tool.name).toBe('session.forbidden');
    }
  });

  it('без sessionManager → diagnostics.tool.deps_unavailable (источник данных обязателен)', async () => {
    for (const { tool, args } of CASES) {
      const ctx = {
        sessionId: 's-owned',
        messageId: 'm1',
        abortSignal: new AbortController().signal,
        workingDir: '/work',
        dataDir: '/data',
        extra: { principal: { userId: 'owner', roles: ['ADMIN'] }, diagnostics: makeDeps().deps },
      } as unknown as ToolContext;

      const result = await tool.execute(args('s-owned'), ctx);

      expect(result.isError, tool.name).toBe(true);
      expect(i18nKey(result), tool.name).toBe('diagnostics.tool.deps_unavailable');
    }
  });
});


});

