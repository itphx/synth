import { describe, it, expect, vi } from 'vitest';
import { isSessionVisible } from './session-visibility.js';
import type { SessionOwnerCtx } from './session-visibility.js';
import { createLocalOwnerResolver } from './local-owner.js';
import type { ProjectStoreLike } from '../storage/project-store.js';
import { stubProjectStore } from '../test-helpers/storage-stubs.js';
import { ProjectRole } from '@itphx/synth-shared';
import type { Project, ProjectPlan, Session } from '@itphx/synth-shared';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    sessionOrigin: 'user',
    messages: [],
    pendingMessages: [],
    status: {},
    settings: {} as Session['settings'],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  } as Session;
}

function project(
  id: string,
  ownerId: string,
  members: Record<string, ProjectRole> = {},
  access: Partial<Pick<Project, 'everyoneRole' | 'groupMembers'>> = {},
): Project {
  return {
    id,
    name: id,
    ownerId,
    members,
    ...access,
    description: '',
    currentTask: '',
    invariants: '',
    statusMessages: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plan: undefined as unknown as ProjectPlan,
  } as Project;
}

function storeOf(projects: Record<string, Project | null>): ProjectStoreLike & { load: ReturnType<typeof vi.fn> } {
  const load = vi.fn(async (id: string) => projects[id] ?? null);
  return Object.assign(stubProjectStore({ load }), { load });
}

const ctx = (overrides: Partial<SessionOwnerCtx> = {}): SessionOwnerCtx => ({
  userId: 'u1',
  elevated: false,
  ...overrides,
});

describe('isSessionVisible (ADR-089)', () => {
  it('elevated (ADMIN/LEAD) видит всё, даже без владельца/проекта', async () => {
    const store = storeOf({});
    expect(await isSessionVisible(session({ ownerId: 'someone', projectId: 'p1' }), store, ctx({ elevated: true }))).toBe(true);
    expect(store.load).not.toHaveBeenCalled();
  });

  it('владелец видит свою сессию (ownerId)', async () => {
    expect(await isSessionVisible(session({ ownerId: 'u1' }), undefined, ctx())).toBe(true);
  });

  it('владелец по userId (legacy, ownerId не задан)', async () => {
    expect(await isSessionVisible(session({ userId: 'u1' }), undefined, ctx())).toBe(true);
  });

  it('сессия без владельца видна всем (паритет с canAccess)', async () => {
    expect(await isSessionVisible(session({}), undefined, ctx({ userId: 'u2' }))).toBe(true);
  });

  it('чужая личная сессия (без проекта) не видна', async () => {
    expect(await isSessionVisible(session({ ownerId: 'u9' }), storeOf({}), ctx())).toBe(false);
  });

  it('чужая личная сессия не видна и при наличии projectStore', async () => {
    const store = storeOf({});
    expect(await isSessionVisible(session({ ownerId: 'u9' }), store, ctx())).toBe(false);
    expect(store.load).not.toHaveBeenCalled();
  });

  it('сессия проекта видна владельцу проекта', async () => {
    const store = storeOf({ p1: project('p1', 'u1', { u1: ProjectRole.OWNER }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
  });

  it('сессия проекта видна участнику проекта (любая роль, VIEWER)', async () => {
    const store = storeOf({ p1: project('p1', 'u9', { u1: ProjectRole.VIEWER }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
  });

  it('сессия чужого проекта не видна постороннему', async () => {
    const store = storeOf({ p1: project('p1', 'u9', { u8: ProjectRole.EDITOR }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(false);
  });

  it('проект не найден → не видно (не роняем список)', async () => {
    const store = storeOf({});
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'missing' }), store, ctx())).toBe(false);
  });

  it('legacy-владелец (UUID профиля `local`) виден локальному при заданном резолвере (standalone)', async () => {
    const localOwnerResolver = createLocalOwnerResolver({
      resolveLocalProfileId: async () => 'profile-uuid',
    });
    expect(
      await isSessionVisible(
        session({ ownerId: 'profile-uuid' }),
        undefined,
        ctx({ localOwnerResolver }),
      ),
    ).toBe(true);
    // Чужой UUID (не профиль `local`) — не виден (нормализация не расширяет доступ).
    expect(
      await isSessionVisible(
        session({ ownerId: 'foreign-uuid' }),
        undefined,
        ctx({ localOwnerResolver }),
      ),
    ).toBe(false);
  });

  it('projectStore не задан и сессия проектная → не видно', async () => {
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), undefined, ctx())).toBe(false);
  });

  it('кэш проектов: проект загружается один раз на несколько сессий', async () => {
    const store = storeOf({ p1: project('p1', 'u9', { u1: ProjectRole.EDITOR }) });
    const cache = new Map<string, Project | null>();
    const s1 = session({ id: 's1', ownerId: 'u9', projectId: 'p1' });
    const s2 = session({ id: 's2', ownerId: 'u9', projectId: 'p1' });
    expect(await isSessionVisible(s1, store, ctx(), cache)).toBe(true);
    expect(await isSessionVisible(s2, store, ctx(), cache)).toBe(true);
    expect(store.load).toHaveBeenCalledTimes(1);
  });
});

/**
 * PROP-133 §1/§6: видимость сессии определяется **единым** резолвером доступа
 * к проекту (`resolveProjectAccess`), поэтому состояние списка доступа проекта
 * (`author`/`selected`/`all`) меняет видимость сессии так же, как и видимость
 * самого проекта.
 *
 * Проверяются три режима:
 * - `all` — `everyoneRole` задан: сессия проекта видна постороннему;
 * - `author` — список доступа пуст: сессия постороннему не видна;
 * - `selected` — грант по `members` (роль `viewer`): сессия видна.
 */
describe('isSessionVisible (PROP-133: режимы доступа к проекту)', () => {
  it('проект в режиме «всем пользователям» (`everyoneRole`) — сессия видна постороннему', async () => {
    const store = storeOf({ p1: project('p1', 'u9', {}, { everyoneRole: ProjectRole.VIEWER }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
  });

  it('проект в режиме «всем пользователям» с ролью `editor` — тоже виден постороннему (видимость ≠ запись)', async () => {
    const store = storeOf({ p1: project('p1', 'u9', {}, { everyoneRole: ProjectRole.EDITOR }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
  });

  it('проект в режиме «только автору» (пустой список доступа) — сессия постороннему не видна', async () => {
    const store = storeOf({ p1: project('p1', 'u9', {}) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(false);
  });

  it('участник с ролью `viewer` — сессию проекта видит', async () => {
    const store = storeOf({ p1: project('p1', 'u9', { u1: ProjectRole.VIEWER }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
  });

  it('явный `everyoneRole: null` — проект не опубликован, но грант участнику работает', async () => {
    const store = storeOf({
      p1: project('p1', 'u9', { u1: ProjectRole.VIEWER }, { everyoneRole: null }),
    });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p1' }), store, ctx())).toBe(true);
    const privateStore = storeOf({ p2: project('p2', 'u9', {}, { everyoneRole: null }) });
    expect(await isSessionVisible(session({ ownerId: 'u9', projectId: 'p2' }), privateStore, ctx())).toBe(false);
  });

  it('грант по группе (`groupMembers`) — сессия проекта видна участнику группы', async () => {
    const store = storeOf({
      p1: project('p1', 'u9', {}, { groupMembers: { team: ProjectRole.VIEWER } }),
    });
    expect(
      await isSessionVisible(
        session({ ownerId: 'u9', projectId: 'p1' }),
        store,
        ctx({ groups: ['team'] }),
      ),
    ).toBe(true);
    expect(
      await isSessionVisible(
        session({ ownerId: 'u9', projectId: 'p1' }),
        store,
        ctx({ groups: ['other'] }),
      ),
    ).toBe(false);
  });
});
