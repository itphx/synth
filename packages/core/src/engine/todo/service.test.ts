import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MARKDOWN_LIMITS, MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, TodoItem } from '@itphx/synth-shared';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import {
  TodoService,
  TodoLimitExceededError,
  TodoNotFoundError,
  TodoValidationError,
  toTodoItem,
} from './service.js';

/** Доменный сервис списка задач сессии (PROP-054). */
describe('TodoService', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let service: TodoService;
  let sessionId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-todo-service-'));
    const store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    service = new TodoService(sessionManager);
    const session = await sessionManager.createSession({ title: 'Todo' });
    sessionId = session.id;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('добавляет пункт с id и дефолтами', async () => {
    const todos = await service.add(sessionId, { content: 'Шаг' });
    expect(todos).toHaveLength(1);
    expect(todos[0]!.status).toBe('pending');
    expect(todos[0]!.priority).toBe('medium');
    expect(todos[0]!.id).toBeTruthy();
  });

  it('текст длиннее лимита Markdown — TodoLimitExceededError', async () => {
    const long = 'x'.repeat(MARKDOWN_LIMITS.todoContent + 1);
    await expect(service.add(sessionId, { content: long }))
      .rejects.toBeInstanceOf(TodoLimitExceededError);
  });

  it('пустой текст — TodoValidationError', async () => {
    await expect(service.add(sessionId, { content: '   ' }))
      .rejects.toBeInstanceOf(TodoValidationError);
  });

  it('неизвестный пункт — TodoNotFoundError', async () => {
    await expect(service.update(sessionId, 'nope', { content: 'x' }))
      .rejects.toBeInstanceOf(TodoNotFoundError);
    await expect(service.remove(sessionId, 'nope'))
      .rejects.toBeInstanceOf(TodoNotFoundError);
  });

  it('reorder: неизвестные id игнорируются, не названные — в конец', async () => {
    const todos = await service.add(sessionId, [
      { content: 'A' },
      { content: 'B' },
      { content: 'C' },
    ]);
    const [a, b, c] = todos.map((t) => t.id);

    const after = await service.reorder(sessionId, [c!, 'nope', a!]);
    expect(after.map((t) => t.id)).toEqual([c, a, b]);
  });

  it('clear по статусам (по умолчанию — completed и cancelled)', async () => {
    const todos = await service.add(sessionId, [
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'cancelled' },
      { content: 'C', status: 'in_progress' },
    ]);
    const after = await service.clear(sessionId);
    expect(after.map((t) => t.content)).toEqual(['C']);

    const only = await service.clear(sessionId, ['in_progress']);
    expect(only).toHaveLength(0);
    void todos;
  });

  it('update сбрасывает связь с пунктом плана при planItemId=null', async () => {
    const todos = await service.add(sessionId, { content: 'A', planItemId: 'plan-1' });
    const after = await service.update(sessionId, todos[0]!.id, { planItemId: null });
    expect(after[0]!.planItemId).toBeUndefined();
  });

  it('update снимает приоритет при priority=null («без приоритета»)', async () => {
    const todos = await service.add(sessionId, { content: 'A', priority: 'high' });
    const after = await service.update(sessionId, todos[0]!.id, { priority: null });
    expect(after[0]!.priority).toBeUndefined();
    // Снятый приоритет переживает повторное чтение (ленивая нормализация не возвращает medium).
    const listed = await service.list(sessionId);
    expect(listed[0]!.priority).toBeUndefined();
  });
});

/**
 * Этап 2b-1: ToDo-мутации пишутся **точечной мутацией метаданных**
 * (`mutateMeta`), а не полной записью сессии.
 *
 * Паритет с прежним поведением: `updatedAt` не меняется (ToDo не «оживляет»
 * сессию в списках), история не переписывается (параллельный `appendMessage`
 * цел), возвраты — те же массивы пунктов.
 */
describe('TodoService — точечные мутации (этап 2b-1)', () => {
  const OLD_UPDATED_AT = '2020-01-01T00:00:00.000Z';
  let tmpDir: string;
  let sessionManager: SessionManager;
  let service: TodoService;
  let sessionId: string;

  function witnessMessage(): Message {
    return {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('tool-результат')],
      content: 'tool-результат',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-todo-mutations-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    service = new TodoService(sessionManager);
    const session = await sessionManager.createSession({ title: 'Todo' });
    sessionId = session.id;
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.updatedAt = OLD_UPDATED_AT;
    }, { touchUpdatedAt: false });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('add ∥ appendMessage: пункт добавлен, сообщение цело, ToDo-запись не двигает updatedAt', async () => {
    const witness = witnessMessage();
    const [todos, appended] = await Promise.all([
      service.add(sessionId, { content: 'Шаг' }),
      sessionManager.addMessage(sessionId, witness),
    ]);
    expect(todos).toHaveLength(1);
    expect(todos[0]!.content).toBe('Шаг');

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.todos).toHaveLength(1);
    expect(saved.messages.map((m) => m.id)).toContain(witness.id);
    // `updatedAt` принадлежит дозаписи сообщения (паритет: ToDo его не двигает).
    expect(saved.updatedAt).toBe(appended!.updatedAt);
  });

  it('update ∥ appendMessage: сообщение цело, статус обновлён, ToDo-запись не двигает updatedAt', async () => {
    const [a] = await service.add(sessionId, { content: 'A' });
    const witness = witnessMessage();

    const [updated, appended] = await Promise.all([
      service.update(sessionId, a!.id, { status: 'completed' }),
      sessionManager.addMessage(sessionId, witness),
    ]);
    expect(updated.find((t) => t.id === a!.id)!.status).toBe('completed');

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.messages.map((m) => m.id)).toContain(witness.id);
    expect(saved.todos![0]!.status).toBe('completed');
    expect(saved.updatedAt).toBe(appended!.updatedAt);
  });

  it('reorder ∥ appendMessage: сообщение цело, порядок прежний, ToDo-запись не двигает updatedAt', async () => {
    const [a, b, c] = await service.add(sessionId, [
      { content: 'A' },
      { content: 'B' },
      { content: 'C' },
    ]);
    const witness = witnessMessage();

    const [order, appended] = await Promise.all([
      service.reorder(sessionId, [c!.id, a!.id]),
      sessionManager.addMessage(sessionId, witness),
    ]);
    expect(order.map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.messages.map((m) => m.id)).toContain(witness.id);
    expect(saved.todos!.map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);
    expect(saved.updatedAt).toBe(appended!.updatedAt);
  });

  it('remove/clear не двигают updatedAt (паритет: раньше saveSession снимка)', async () => {
    const [a, b] = await service.add(sessionId, [
      { content: 'A', status: 'completed' },
      { content: 'B' },
    ]);
    const remaining = await service.remove(sessionId, b!.id);
    expect(remaining.map((t) => t.id)).toEqual([a!.id]);

    const afterClear = await service.clear(sessionId);
    expect(afterClear).toHaveLength(0);

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.todos).toEqual([]);
    expect(saved.updatedAt).toBe(OLD_UPDATED_AT);
  });

  it('list без legacy-id ничего не пишет (updatedAt не меняется)', async () => {
    await service.add(sessionId, { content: 'A' });

    const first = await service.list(sessionId);
    const second = await service.list(sessionId);
    expect(second).toEqual(first);

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.updatedAt).toBe(OLD_UPDATED_AT);
  });

  it('list с legacy-id мигрирует пункты (id появляются) и не двигает updatedAt', async () => {
    // Legacy-пункт без id (так лежали списки до появления id).
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.todos = [{ content: 'старый', status: 'pending', priority: 'medium' } as TodoItem];
    }, { touchUpdatedAt: false });

    const listed = await service.list(sessionId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBeTruthy();

    const saved = (await sessionManager.getSession(sessionId))!;
    expect(saved.todos![0]!.id).toBe(listed[0]!.id);
    expect(saved.updatedAt).toBe(OLD_UPDATED_AT);
  });

  it('отсутствие сессии — ошибка (паритет с прежним withLock)', async () => {
    await expect(service.add('missing-session', { content: 'A' }))
      .rejects.toThrow(/not found/);
  });
});

/**
 * Авторство и время создания пунктов: `createdBy`/`createdAt` проставляются
 * сервером на создании, правка/перестановка их не трогает, legacy-пункты без
 * полей продолжают работать.
 */
describe('TodoService — createdBy/createdAt', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let service: TodoService;
  let sessionId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-todo-author-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    service = new TodoService(sessionManager);
    const session = await sessionManager.createSession({ title: 'Авторство' });
    sessionId = session.id;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('add с actor ставит createdBy и createdAt', async () => {
    const todos = await service.add(sessionId, { content: 'Шаг' }, { actor: 'alice' });
    expect(todos[0]!.createdBy).toBe('alice');
    expect(typeof todos[0]!.createdAt).toBe('string');
    expect(todos[0]!.createdAt).toBeTruthy();
  });

  it('add без actor ставит createdAt, но не createdBy', async () => {
    const todos = await service.add(sessionId, { content: 'Шаг' });
    expect(todos[0]!.createdAt).toBeTruthy();
    expect(todos[0]!.createdBy).toBeUndefined();
  });

  it('update/перестановка не меняют создателя и время создания', async () => {
    const todos = await service.add(sessionId, { content: 'Шаг' }, { actor: 'alice' });
    const before = todos[0]!;
    const updated = await service.update(sessionId, before.id, { content: 'Шаг 2', status: 'completed' });
    expect(updated[0]!.createdBy).toBe('alice');
    expect(updated[0]!.createdAt).toBe(before.createdAt);

    await service.add(sessionId, { content: 'Второй' }, { actor: 'bob' });
    const reordered = await service.reorder(sessionId, [updated[0]!.id]);
    const same = reordered.find((t) => t.id === before.id)!;
    expect(same.createdBy).toBe('alice');
    expect(same.createdAt).toBe(before.createdAt);
  });

  it('replaceAll штампует только пункты без createdAt и не затирает существующие', async () => {
    const legacy = toTodoItem({ id: 'old', content: 'Старый', status: 'pending' });
    const first = await service.replaceAll(
      sessionId,
      [legacy, toTodoItem({ id: 'new', content: 'Новый', status: 'pending' })],
      { actor: 'alice' },
    );
    expect(first[0]!.createdAt).toBeTruthy();
    expect(first[0]!.createdBy).toBe('alice');
    expect(first[1]!.createdBy).toBe('alice');

    // Повторная запись: уже проставленные createdAt/createdBy не перезаписываются.
    const stamped = { ...first[0]!, createdAt: '2020-01-01T00:00:00.000Z', createdBy: 'bob' };
    const second = await service.replaceAll(
      sessionId,
      [stamped, toTodoItem({ id: 'new2', content: 'Ещё', status: 'pending' })],
      { actor: 'carol' },
    );
    expect(second[0]!.createdAt).toBe('2020-01-01T00:00:00.000Z');
    expect(second[0]!.createdBy).toBe('bob');
    expect(second[1]!.createdBy).toBe('carol');
    expect(second[1]!.createdAt).toBeTruthy();
  });

  it('legacy-пункты без createdAt/createdBy не ломаются и не получают их при нормализации', async () => {
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.todos = [
        { id: 'legacy-1', content: 'Старый', status: 'pending', priority: 'medium' } as TodoItem,
      ];
    }, { touchUpdatedAt: false });

    const listed = await service.list(sessionId);
    expect(listed[0]!.id).toBe('legacy-1');
    expect(listed[0]!.createdAt).toBeUndefined();
    expect(listed[0]!.createdBy).toBeUndefined();

    const updated = await service.update(sessionId, 'legacy-1', { status: 'completed' });
    expect(updated[0]!.createdAt).toBeUndefined();
    expect(updated[0]!.createdBy).toBeUndefined();
  });
});
