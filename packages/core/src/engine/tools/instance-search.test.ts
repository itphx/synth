/**
 * `synth_search` — поиск по истории (только чтение; паритет с серверным поиском
 * `GET /api/v2/search`): scope session / project / all, видимость как у списков,
 * доступ к чужой сессии — fail-closed по правилу HTTP-границы (`isSessionVisible`):
 * владелец, участник проекта с правом чтения, сессия без владельца, ADMIN/LEAD;
 * `AUDITOR` не elevated — чужие сессии закрыты.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MessageRole,
  ProjectRole,
  ToolCapability,
  resolveProjectAccess,
  type Message,
  type Project,
  type Session,
  type ToolContext,
  type ToolResult,
} from '@itphx/synth-shared';
import { synthSearchTool } from './instance-search.js';
import { ALL_BUILTIN_TOOLS } from './index.js';
import { DIAGNOSTICS_TOOLS, PERMISSION_GROUPS } from '../permission/groups.js';
import { isPlanBlockedTool } from '../permission/evaluator.js';
import { searchMessagesInList } from '../../sessions/search.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';

const T0 = '2026-01-01T00:00:00.000Z';

function msg(id: string, seq: number, role: MessageRole, content: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    role,
    seq,
    origin: 'local',
    parts: [{ id: `${id}-p`, type: 'text', data: content }] as unknown as Message['parts'],
    content,
    createdAt: T0,
    disabled: false,
    pinned: false,
    hidden: false,
    ...extra,
  };
}

interface FakeSession {
  id: string;
  title: string;
  ownerId?: string;
  projectId?: string;
  messages: Message[];
}

function makeSession(input: FakeSession): Session {
  return {
    id: input.id,
    title: input.title,
    ownerId: input.ownerId,
    projectId: input.projectId,
    updatedAt: T0,
    createdAt: T0,
    settings: {},
    status: {},
    messages: input.messages,
  } as unknown as Session;
}

function makeWorld(sessions: FakeSession[]) {
  const list = sessions.map(makeSession);
  const byId = new Map(list.map((s) => [s.id, s]));
  const sessionManager = {
    getSessionMeta: vi.fn(async (id: string) => byId.get(id) ?? null),
    searchMessages: vi.fn(async (id: string, opts: { query: string; limit: number }) => {
      const session = byId.get(id);
      if (!session) return null;
      return searchMessagesInList(session.messages, [opts.query.toLowerCase()], { limit: opts.limit });
    }),
    listSessions: vi.fn(async (filter?: { userId?: string }) => {
      if (filter?.userId) return list.filter((s) => (s.ownerId || s.userId) === filter.userId);
      return list;
    }),
    getMessagesPage: vi.fn(async (id: string) => {
      const session = byId.get(id);
      if (!session) return null;
      return { messages: session.messages, hasMore: false, nextBefore: null, startIndex: 0 };
    }),
  } as unknown as SessionManager;

  const projects: Project[] = [
    {
      id: 'p1',
      name: 'Alpha',
      description: 'проект про прокси и сеть',
      ownerId: 'u1',
      members: { u3: ProjectRole.VIEWER },
    },
    { id: 'p2', name: 'Beta', description: 'чужой проект', ownerId: 'u2', members: {} },
  ] as unknown as Project[];
  const projectStore = {
    load: vi.fn(async (id: string) => projects.find((p) => p.id === id) ?? null),
    list: vi.fn(async (filter?: { userId?: string; groups?: readonly string[] }) => {
      const userId = filter?.userId;
      if (!userId) return projects;
      return projects.filter((p) => resolveProjectAccess(p, {
        userId,
        ...(filter?.groups ? { groups: filter.groups } : {}),
      }).read);
    }),
  } as unknown as ProjectStoreContract;

  return { sessionManager, projectStore };
}

function ctxOf(
  world: { sessionManager: SessionManager; projectStore: ProjectStoreContract },
  opts: { sessionId?: string; userId?: string; roles?: string[] } = {},
): ToolContext {
  return {
    sessionId: opts.sessionId ?? 's1',
    extra: {
      sessionManager: world.sessionManager,
      projectStore: world.projectStore,
      principal: { userId: opts.userId ?? 'u1', roles: opts.roles ?? [] },
    },
  } as unknown as ToolContext;
}

function i18nKey(result: ToolResult): string | undefined {
  return (result.metadata?.i18n as { key?: string } | undefined)?.key;
}

const WORLD = () =>
  makeWorld([
    {
      id: 's1',
      title: 'Первая сессия',
      ownerId: 'u1',
      projectId: 'p1',
      messages: [
        msg('m1', 1, MessageRole.USER, 'Как настроить прокси для синхронизации?'),
        msg('m2', 2, MessageRole.ASSISTANT, 'Прокси настраивается в разделе «Сеть».'),
      ],
    },
    {
      id: 's2',
      title: 'Чужая сессия',
      ownerId: 'u2',
      messages: [msg('m3', 1, MessageRole.USER, 'чужой прокси-вопрос')],
    },
  ]);

describe('synth_search', () => {
  it('scope=session (по умолчанию): находит реплику и ответ, отдаёт сниппет и id', async () => {
    const world = WORLD();
    const result = await synthSearchTool.execute({ query: 'прокси' }, ctxOf(world));

    expect(result.isError).toBeUndefined();
    expect(i18nKey(result)).toBe('search.tool.hits');
    const messages = result.metadata?.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(2);
    // Новые → старые (как у серверного поиска).
    const byId = new Map(messages.map((m) => [m.message_id, m]));
    expect(byId.get('m1')).toMatchObject({ session_id: 's1', role: 'user' });
    expect(String(byId.get('m1')!.snippet)).toContain('прокси');
    expect(byId.get('m2')).toMatchObject({ session_id: 's1', role: 'assistant' });
  });

  it('короткий запрос → ошибка (search.tool.query_too_short)', async () => {
    const world = WORLD();
    const result = await synthSearchTool.execute({ query: 'ab' }, ctxOf(world));
    expect(result.isError).toBe(true);
    expect(i18nKey(result)).toBe('search.tool.query_too_short');
  });

  it('чужую сессию читают только ADMIN/LEAD; AUDITOR — не elevated; владелец — свою', async () => {
    const world = WORLD();
    const foreign = await synthSearchTool.execute(
      { query: 'прокси', session_id: 's2' },
      ctxOf(world, { userId: 'u1' }),
    );
    expect(foreign.isError).toBe(true);
    expect(i18nKey(foreign)).toBe('session.forbidden');

    for (const roles of [['ADMIN'], ['LEAD']]) {
      const elevated = await synthSearchTool.execute(
        { query: 'прокси', session_id: 's2' },
        ctxOf(world, { userId: 'u1', roles }),
      );
      expect(elevated.isError, roles.join(',')).toBeUndefined();
    }

    // AUDITOR — как на HTTP: чужая сессия закрыта, своя — доступна.
    const auditorForeign = await synthSearchTool.execute(
      { query: 'прокси', session_id: 's2' },
      ctxOf(world, { userId: 'u1', roles: ['AUDITOR'] }),
    );
    expect(auditorForeign.isError).toBe(true);
    expect(i18nKey(auditorForeign)).toBe('session.forbidden');
    const auditorOwn = await synthSearchTool.execute(
      { query: 'прокси', session_id: 's2' },
      ctxOf(world, { userId: 'u2', roles: ['AUDITOR'] }),
    );
    expect(auditorOwn.isError).toBeUndefined();

    // Участник проекта сессии с правом чтения (VIEWER) — доступен (как на HTTP).
    const viewer = await synthSearchTool.execute(
      { query: 'прокси', session_id: 's1' },
      ctxOf(world, { userId: 'u3' }),
    );
    expect(viewer.isError).toBeUndefined();

    const missing = await synthSearchTool.execute({ query: 'прокси', session_id: 'nope' }, ctxOf(world));
    expect(i18nKey(missing)).toBe('session.not_found');
  });

  it('scope=all: только видимые сессии и проекты (чужая сессия и чужой проект не попадают)', async () => {
    const world = WORLD();
    const result = await synthSearchTool.execute({ query: 'прокси', scope: 'all' }, ctxOf(world));
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(
      (result.metadata?.i18n as { params?: Record<string, string> } | undefined)?.params?.json ?? '{}',
    ) as { messages: Array<Record<string, unknown>>; projects: unknown[] };
    expect([...new Set(payload.messages.map((m) => m.session_id))]).toEqual(['s1']);
    expect(payload.projects).toHaveLength(1);
    expect((payload.projects[0] as { id: string }).id).toBe('p1');
  });

  it('scope=project: невидимый проект → project_not_found; без проекта → project_required', async () => {
    const world = WORLD();
    const foreign = await synthSearchTool.execute(
      { query: 'прокси', scope: 'project', project_id: 'p2' },
      ctxOf(world),
    );
    expect(foreign.isError).toBe(true);
    expect(i18nKey(foreign)).toBe('search.tool.project_not_found');

    const own = await synthSearchTool.execute({ query: 'прокси', scope: 'project' }, ctxOf(world));
    expect(own.isError).toBeUndefined();

    const noProject = await synthSearchTool.execute(
      { query: 'прокси', scope: 'project' },
      ctxOf(world, { sessionId: 's1', userId: 'u2' }),
    );
    // s1 принадлежит u1 (не видна u2) → назван проект s1 не виден → project_not_found
    expect(noProject.isError).toBe(true);
    expect(i18nKey(noProject)).toBe('search.tool.project_not_found');
  });

  it('пустой результат → search.tool.empty (не ошибка)', async () => {
    const world = WORLD();
    const result = await synthSearchTool.execute({ query: 'несусветица' }, ctxOf(world));
    expect(result.isError).toBeUndefined();
    expect(i18nKey(result)).toBe('search.tool.empty');
  });

  it('зарегистрирован: ALL_BUILTIN_TOOLS, capability diagnostics, plan-режим не блокирует', () => {
    expect(ALL_BUILTIN_TOOLS.some((tool) => tool.name === 'synth_search')).toBe(true);
    expect(DIAGNOSTICS_TOOLS).toContain('synth_search');
    expect(PERMISSION_GROUPS.diagnostics).toContain('synth_search');
    expect(synthSearchTool.capabilities).toEqual([ToolCapability.DIAGNOSTICS]);
    expect(isPlanBlockedTool('synth_search', synthSearchTool.capabilities)).toBe(false);
  });
});
