/**
 * ADR-070 §2.8: state-сообщения режима/плана/todo — **снимок текущего
 * состояния**, а не хроника. Изменение содержимого обновляет существующее
 * сообщение (`mutateMessage`), а не дописывает новое: иначе каждый ход
 * добавлял бы в контекст ещё одну копию плана (факт из живой сессии — один
 * `plan_updated` на 121 051 символ), а старые копии не вытесняются.
 *
 * Здесь проверяются: применение изменений через порт (мутация/дозапись),
 * «одно активное сообщение на тип», капы объёма, fallback для remote-origin и
 * персист через реальный `SessionManager` + `FileStore` (ADR-096/ADR-144:
 * запись — только точечными мутациями порта).
 */
import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ProjectPlan, Session, TodoItem } from '@itphx/synth-shared';
import type { MutateMessageResult } from '../../storage/ports/session-repository.js';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { stubContextFiles } from '../../test-helpers/storage-stubs.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import {
  STATE_ITEM_DESCRIPTION_MAX_CHARS,
  STATE_MESSAGE_MAX_CHARS,
  applyStateMessageSync,
  buildPlanUpdatedContent,
  buildTodosUpdatedContent,
  createStateMessage,
  syncStateMessages,
  type StateMessageWritePort,
  type SyncStateMessagesDeps,
} from './state-messages.js';

function makeContextConfig(): ContextFileRepository {
  return stubContextFiles({
    getModePrompt: (mode: string) => `[MODE: ${mode.toUpperCase()}]`,
    getPlanModePrompt: (planMode: string, approved: boolean) =>
      `[PLAN MODE: ${planMode.toUpperCase()}${approved ? ' APPROVED' : ''}]`,
  });
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's-state',
    mode: 'act',
    planApproved: false,
    todos: [],
    messages: [],
    settings: { language: 'ru', planMode: 'auto' },
    ...overrides,
  } as unknown as Session;
}

function makePlan(overrides: Partial<ProjectPlan> = {}): ProjectPlan {
  return {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    columns: [{ id: 'backlog', name: 'Бэклог', order: 0 }],
    items: [
      {
        id: 'p1',
        title: 'пункт плана',
        columnId: 'backlog',
        priority: 'high',
        order: 0,
        dependsOn: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeTodos(count: number, tail = ''): TodoItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i}`,
    content: `шаг ${i}${tail}`,
    status: 'pending' as const,
    priority: 'medium' as const,
  }));
}

/**
 * Порт записи поверх `session.messages` в памяти: фиксирует вид записи
 * (мутация/дозапись), умеет имитировать сбой мутации.
 */
class StubPort implements StateMessageWritePort {
  readonly writes: Array<{ kind: 'append' | 'mutate'; id: string }> = [];
  failMutate = false;

  constructor(private readonly session: Session) {}

  async appendMessage(_sessionId: string, message: Message): Promise<Message> {
    this.writes.push({ kind: 'append', id: message.id });
    return message;
  }

  async mutateMessage<T>(
    _sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
  ): Promise<MutateMessageResult<T>> {
    const target = this.session.messages.find((message) => message.id === messageId);
    if (!target) return { found: false };
    if (this.failMutate) throw new Error('mutate failed');
    const value = mutator(target);
    this.writes.push({ kind: 'mutate', id: messageId });
    return { found: true, value, message: target };
  }
}

function activeStateMessages(session: Session, type: string): Message[] {
  return session.messages.filter(
    (message) => message.metadata?.state === true
      && message.metadata?.type === type
      && !message.disabled,
  );
}

describe('state-messages: обновление на месте (ADR-070 §2.8)', () => {
  const baseDeps: SyncStateMessagesDeps = {
    contextConfig: makeContextConfig(),
    language: 'ru',
  };

  it('100 изменений плана подряд → в истории ровно одно активное plan_updated', async () => {
    const session = makeSession();
    const port = new StubPort(session);

    for (let i = 0; i < 100; i++) {
      const sync = syncStateMessages(session, {
        ...baseDeps,
        plan: makePlan({ version: i + 1 }),
      });
      expect(sync.changed).toBe(true);
      await applyStateMessageSync(session, sync, port);
    }

    const active = activeStateMessages(session, 'plan_updated');
    expect(active).toHaveLength(1);
    // Копии не плодятся: сообщений этого типа в истории тоже ровно одно.
    expect(session.messages.filter((m) => m.metadata?.type === 'plan_updated')).toHaveLength(1);
    // Содержимое — последняя версия плана.
    expect(active[0]!.content).toContain('v100');
    // Первая запись plan_updated — дозапись, все последующие — мутация того же id.
    const planWrites = port.writes.filter((write) => write.id === active[0]!.id);
    expect(planWrites[0]!.kind).toBe('append');
    expect(planWrites.slice(1).every((write) => write.kind === 'mutate')).toBe(true);
    const planIds = new Set(
      session.messages.filter((m) => m.metadata?.type === 'plan_updated').map((m) => m.id),
    );
    expect(port.writes.filter((write) => write.kind === 'append' && planIds.has(write.id)))
      .toHaveLength(1);
  });

  it('неизменённый план не создаёт сообщение и не пишет в порт', async () => {
    const session = makeSession();
    const port = new StubPort(session);
    const plan = makePlan();

    await applyStateMessageSync(session, syncStateMessages(session, { ...baseDeps, plan }), port);
    const writesAfterFirst = port.writes.length;

    const second = syncStateMessages(session, { ...baseDeps, plan });
    expect(second.changed).toBe(false);
    expect(second.added).toEqual([]);
    expect(second.updated).toEqual([]);
    await applyStateMessageSync(session, second, port);
    expect(port.writes).toHaveLength(writesAfterFirst);
    expect(activeStateMessages(session, 'plan_updated')).toHaveLength(1);
  });

  it('todo-сообщение обновляется на месте так же, как plan_updated', async () => {
    const session = makeSession({ todos: makeTodos(2) });
    const port = new StubPort(session);

    for (let i = 0; i < 20; i++) {
      session.todos = makeTodos(2 + i);
      await applyStateMessageSync(
        session,
        syncStateMessages(session, { contextConfig: makeContextConfig(), language: 'ru' }),
        port,
      );
    }

    const active = activeStateMessages(session, 'todos_updated');
    expect(active).toHaveLength(1);
    expect(active[0]!.content).toContain('шаг 20');
    expect(port.writes.filter((write) => write.kind === 'append').length).toBeLessThanOrEqual(2);
  });

  it('кап объёма: plan_updated ≤ STATE_MESSAGE_MAX_CHARS и несёт хвост plan_read', () => {
    const plan = makePlan({
      items: Array.from({ length: 400 }, (_, i) => ({
        id: `p${i}`,
        title: `пункт ${i} с длинным названием`,
        description: 'д'.repeat(500),
        columnId: 'backlog',
        priority: 'medium' as const,
        order: i,
        dependsOn: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    });

    const content = buildPlanUpdatedContent(plan);

    expect(content.length).toBeLessThanOrEqual(STATE_MESSAGE_MAX_CHARS);
    expect(content).toContain('`plan_read`');
    // Описания пунктов усечены (500 → ≤ 200 символов + многоточие).
    const longest = Math.max(...content.split('\n').map((line) => line.length));
    expect(longest).toBeLessThanOrEqual(STATE_ITEM_DESCRIPTION_MAX_CHARS + 40);
  });

  it('кап объёма: todos_updated ≤ STATE_MESSAGE_MAX_CHARS и несёт хвост todo_list', () => {
    const todos = makeTodos(500, ' ' + 'т'.repeat(400));

    const content = buildTodosUpdatedContent(todos);

    expect(content.length).toBeLessThanOrEqual(STATE_MESSAGE_MAX_CHARS);
    expect(content).toContain('`todo_list`');
  });

  it('короткий план без усечения не несёт хвоста-подсказки', () => {
    const content = buildPlanUpdatedContent(makePlan());
    expect(content).not.toContain('`plan_read`');
    expect(buildTodosUpdatedContent(makeTodos(2))).not.toContain('`todo_list`');
  });

  it('чужое сообщение (remote-id / origin ≠ local): новое сообщение + предыдущее disabled', async () => {
    const remote = createStateMessage('plan_updated', '[APPROVED PLAN]\nстарое');
    remote.id = 'remote:00000000-0000-0000-0000-000000000000';
    const session = makeSession({ messages: [remote] });
    const port = new StubPort(session);

    const sync = syncStateMessages(session, { ...baseDeps, plan: makePlan() });
    expect(sync.updated).toHaveLength(1);
    expect(sync.updated[0]!.appendRequired).toBe(true);

    await applyStateMessageSync(session, sync, port);

    expect(remote.disabled).toBe(true);
    const active = activeStateMessages(session, 'plan_updated');
    expect(active).toHaveLength(1);
    expect(active[0]!.id).not.toBe(remote.id);
    expect(active[0]!.origin).toBe('local');
  });

  it('сбой мутации → fallback: новое сообщение, ход не падает', async () => {
    const session = makeSession();
    const port = new StubPort(session);

    await applyStateMessageSync(session, syncStateMessages(session, { ...baseDeps, plan: makePlan() }), port);

    // Сбой записи: ни мутация содержимого, ни отключение старой копии не удались.
    // Контракт: ошибка не пробрасывается, новое состояние всё равно попадает
    // в историю; отключение старой копии — best-effort (если хранилище лежит,
    // старая копия останется активной — терять состояние хуже).
    port.failMutate = true;
    const appendsBefore = port.writes.filter((write) => write.kind === 'append').length;
    const sync = syncStateMessages(session, { ...baseDeps, plan: makePlan({ version: 7 }) });
    await expect(applyStateMessageSync(session, sync, port)).resolves.toEqual({ updated: 0, added: 1 });

    const active = activeStateMessages(session, 'plan_updated');
    expect(active.length).toBeGreaterThanOrEqual(1);
    expect(active[active.length - 1]!.content).toContain('v7');
    expect(port.writes.filter((write) => write.kind === 'append').length).toBe(appendsBefore + 1);
  });

  it('мутация персистится: SessionManager + FileStore видят обновлённое содержимое', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'synth-state-'));
    try {
      const store = new FileStore({ dataDir: tmpDir });
      const manager = new SessionManager(store);
      const created = await manager.createSession({ title: 'state' });
      const session = await manager.getSession(created.id);
      expect(session).not.toBeNull();

      const deps: SyncStateMessagesDeps = { contextConfig: makeContextConfig(), language: 'ru' };
      await applyStateMessageSync(session!, syncStateMessages(session!, { ...deps, plan: makePlan() }), manager);

      const first = (await store.load(created.id))!;
      const firstPlan = first.messages.filter((m) => m.metadata?.type === 'plan_updated');
      expect(firstPlan).toHaveLength(1);
      expect(firstPlan[0]!.seq).toBeGreaterThan(0);
      const planMessageId = firstPlan[0]!.id;

      // Меняем план — сообщение обновляется на месте (не дописывается).
      await applyStateMessageSync(
        session!,
        syncStateMessages(session!, { ...deps, plan: makePlan({ version: 42 }) }),
        manager,
      );

      const second = (await store.load(created.id))!;
      const secondPlan = second.messages.filter((m) => m.metadata?.type === 'plan_updated');
      expect(secondPlan).toHaveLength(1);
      expect(secondPlan[0]!.id).toBe(planMessageId);
      expect(secondPlan[0]!.content).toContain('v42');
      // `parts` синхронизированы с `content` (сообщение уходит в LLM частями).
      expect(secondPlan[0]!.parts?.[0]?.data).toBe(secondPlan[0]!.content);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
