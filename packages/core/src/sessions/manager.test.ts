import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';

describe('SessionManager', () => {
  let store: FileStore;
  let manager: SessionManager;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-test-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeMsg(content: string, role: MessageRole = MessageRole.USER): Message {
    return {
      id: generateId(),
      role,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: new Date().toISOString(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  it('listSessions ВСЕГДА лёгкий: история вырезана, очередь/статус/settings сохранены', async () => {
    const session = await manager.createSession({ title: 'S', userId: 'u1' });
    await manager.addMessage(session.id, makeMsg('история', MessageRole.ASSISTANT));
    await manager.addPendingMessage(session.id, makeMsg('в очереди'));
    await manager.mutateMeta(session.id, (meta) => {
      meta.status.blocked = 'proc-1';
      meta.currentStream = {
        streamId: 'stream-1', message: 'x', startedAt: nowISO(), cancelled: false,
      };
    });

    const [listed] = await manager.listSessions();
    expect(listed).toBeDefined();
    // История вырезана — полный список с историями давал OOM.
    expect(listed!.messages).toEqual([]);
    // Очередь и прочее состояние сохранены (нужны recovery/автозапуску).
    expect(listed!.pendingMessages).toHaveLength(1);
    expect(listed!.pendingMessages[0]!.content).toBe('в очереди');
    expect(listed!.status.blocked).toBe('proc-1');
    expect(listed!.currentStream?.streamId).toBe('stream-1');
    expect(listed!.settings).toBeDefined();
  });

  it('listSessionsWithMessages — полный список (история на месте)', async () => {
    const session = await manager.createSession({ title: 'S', userId: 'u1' });
    await manager.addMessage(session.id, makeMsg('история', MessageRole.ASSISTANT));

    const [listed] = await manager.listSessionsWithMessages();
    expect(listed!.messages).toHaveLength(1);
    expect(listed!.messages[0]!.content).toBe('история');
  });

  it('listSessionsWithMessages: фильтр по проекту и includeArchived работают так же', async () => {
    const a = await manager.createSession({ title: 'A', projectId: 'p1' });
    const b = await manager.createSession({ title: 'B', projectId: 'p2' });
    await manager.archiveSession(b.id);

    const listed = await manager.listSessionsWithMessages({ projectId: 'p1' });
    expect(listed.map((s) => s.id)).toEqual([a.id]);

    const all = await manager.listSessionsWithMessages({ projectId: 'p2' }, { includeArchived: true });
    expect(all.map((s) => s.id)).toEqual([b.id]);
  });

  it('createSession создаёт сессию с дефолтными настройками', async () => {
    const session = await manager.createSession({ title: 'Test' });
    expect(session.id).toBeDefined();
    expect(session.title).toBe('Test');
    expect(session.status).toEqual({});
    expect(session.settings.temperature).toBeUndefined();
    // Лимит вывода по умолчанию — авто: резолв на вызове (каталог/llm.maxTokens).
    expect(session.settings.maxTokens).toBe(0);
  });

  it('createSession сохраняет ownerId (fallback userId, иначе пусто)', async () => {
    const withOwner = await manager.createSession({ ownerId: 'o1' });
    expect(withOwner.ownerId).toBe('o1');

    const withUser = await manager.createSession({ userId: 'u1' });
    expect(withUser.ownerId).toBe('u1');

    const bare = await manager.createSession({});
    expect(bare.ownerId).toBe('');
  });

  it('createSession по умолчанию выключает маршрутизацию (согласовано с UI-дефолтом)', async () => {
    const session = await manager.createSession({});
    expect(session.settings.routingEnabled).toBe(false);
    expect(session.settings.routingEscalation.enabled).toBe(false);
    expect(session.settings.subagentRouting.enabled).toBe(false);
  });

  it('createSession сохраняет явно переданные настройки маршрутизации', async () => {
    const session = await manager.createSession({
      settings: {
        routingEnabled: true,
        routingEscalation: { enabled: true, fallbackProvider: 'itphx', fallbackModel: 'local.qwen3:14b', checks: ['min_length'] as const, minLength: 5 },
      },
    });
    expect(session.settings.routingEnabled).toBe(true);
    expect(session.settings.routingEscalation.enabled).toBe(true);
    expect(session.settings.routingEscalation.minLength).toBe(5);
  });

  it('ADR-071: createSession сохраняет активные mcpServers из settings', async () => {
    const session = await manager.createSession({
      settings: { mcpServers: ['github', 'gitlab'] },
    });
    expect(session.settings.mcpServers).toEqual(['github', 'gitlab']);

    // Переживает перезагрузку из хранилища.
    const reloaded = await manager.getSession(session.id);
    expect(reloaded!.settings.mcpServers).toEqual(['github', 'gitlab']);
  });

  it('createSession копирует глобальные mcpToolSettings, если сессия их не задала', async () => {
    const global = {
      github: { default: { plan: false, act: true } },
    };
    const managerWithGlobal = new SessionManager(store, {
      mcpSettingsProvider: async () => global,
    });
    const session = await managerWithGlobal.createSession({});
    expect(session.settings.mcpToolSettings).toEqual(global);
  });

  it('createSession объединяет глобальные и сессионные mcpToolSettings (сессия приоритетнее)', async () => {
    const global = {
      github: { default: { plan: false, act: true } },
      gitlab: { default: { plan: true, act: true } },
    };
    const local = {
      github: { default: { plan: true, act: false }, tools: { list_issues: { plan: true, act: false } } },
    };
    const managerWithGlobal = new SessionManager(store, {
      mcpSettingsProvider: async () => global,
    });
    const session = await managerWithGlobal.createSession({ settings: { mcpToolSettings: local } });
    expect(session.settings.mcpToolSettings).toEqual({
      github: {
        default: { plan: true, act: false },
        tools: { list_issues: { plan: true, act: false } },
      },
      gitlab: { default: { plan: true, act: true } },
    });
  });

  it('createSession сохраняет reasoningLevel (effort-настройка не теряется до PATCH)', async () => {
    const session = await manager.createSession({
      settings: { reasoningLevel: 'high' },
    });
    expect(session.settings.reasoningLevel).toBe('high');

    // Переживает перезагрузку из хранилища.
    const reloaded = await manager.getSession(session.id);
    expect(reloaded!.settings.reasoningLevel).toBe('high');

    // Не задано — поле остаётся undefined (дефолт модели), как у temperature:
    // подмены на 'default'/'high' нет.
    const bare = await manager.createSession({});
    expect(bare.settings.reasoningLevel).toBeUndefined();
  });

  it('PROP-135 Ф4a: createSession сохраняет профиль исполнения (executorProfile)', async () => {
    const session = await manager.createSession({ settings: { executorProfile: 'devops' } });
    expect(session.settings.executorProfile).toBe('devops');

    // Переживает перезагрузку из хранилища.
    const reloaded = await manager.getSession(session.id);
    expect(reloaded!.settings.executorProfile).toBe('devops');

    // Не задано — undefined (профиль по умолчанию решает роутер), без подмены.
    const bare = await manager.createSession({});
    expect(bare.settings.executorProfile).toBeUndefined();
  });

  it('createSession сохраняет effort (xhigh/max не выводятся из reasoningLevel)', async () => {
    const session = await manager.createSession({ settings: { effort: 'xhigh' } });
    expect(session.settings.effort).toBe('xhigh');

    // Переживает перезагрузку из хранилища.
    const reloaded = await manager.getSession(session.id);
    expect(reloaded!.settings.effort).toBe('xhigh');

    // Не задано — undefined (тир из уровня размышлений), без подмены на дефолт.
    const bare = await manager.createSession({});
    expect(bare.settings.effort).toBeUndefined();

    // `max` — тоже явный тир, сохраняется как есть.
    const max = await manager.createSession({ settings: { effort: 'max' } });
    expect((await manager.getSession(max.id))!.settings.effort).toBe('max');
  });

  it('createSession без провайдера и без сессионных mcpToolSettings не задаёт их', async () => {
    const session = await manager.createSession({});
    expect(session.settings.mcpToolSettings).toBeUndefined();
  });

  it('getSession возвращает созданную сессию', async () => {
    const created = await manager.createSession({});
    const loaded = await manager.getSession(created.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(created.id);
  });

  it('deleteSession удаляет сессию и очищает лок', async () => {
    const session = await manager.createSession({});
    await manager.deleteSession(session.id);
    const loaded = await manager.getSession(session.id);
    expect(loaded).toBeNull();
  });

  it('withLock сериализует операции на одной сессии', async () => {
    const session = await manager.createSession({ title: 'Lock' });
    const order: string[] = [];

    const p1 = manager.withLock(session.id, async (_s) => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('a-end');
    });

    const p2 = manager.withLock(session.id, async () => {
      order.push('b');
    });

    await Promise.all([p1, p2]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });

  it('acquireLock / releaseLock работают', async () => {
    const session = await manager.createSession({});

    const ok = await manager.acquireLock(session.id, 'proc-1');
    expect(ok).toBe(true);

    const loaded = await manager.getSession(session.id);
    expect(loaded!.status.blocked).toBe('proc-1');

    const released = await manager.releaseLock(session.id, 'proc-1');
    expect(released).toBe(true);

    const afterRelease = await manager.getSession(session.id);
    expect(afterRelease!.status.blocked).toBeUndefined();
  });

  it('acquireLock возвращает false если сессия уже заблокирована', async () => {
    const session = await manager.createSession({});
    await manager.acquireLock(session.id, 'proc-1');
    const second = await manager.acquireLock(session.id, 'proc-2');
    expect(second).toBe(false);
  });

  it('forceReleaseLock снимает любую блокировку', async () => {
    const session = await manager.createSession({});
    await manager.acquireLock(session.id, 'proc-1');
    const released = await manager.forceReleaseLock(session.id);
    expect(released).toBe(true);
    const loaded = await manager.getSession(session.id);
    expect(loaded!.status.blocked).toBeUndefined();
  });

  it('addPendingMessage ограничивает очередь maxPending', async () => {
    const session = await manager.createSession({});
    const maxPending = 2;

    for (let i = 0; i < maxPending; i++) {
      const result = await manager.addPendingMessage(session.id, makeMsg(`msg-${i}`), maxPending);
      expect(result).not.toBeNull();
    }

    const overflow = await manager.addPendingMessage(session.id, makeMsg('overflow'), maxPending);
    expect(overflow).toBeNull();
  });

  it('addPendingMessage при maxPending=5 по умолчанию', async () => {
    const session = await manager.createSession({});
    for (let i = 0; i < 5; i++) {
      const result = await manager.addPendingMessage(session.id, makeMsg(`msg-${i}`));
      expect(result).not.toBeNull();
    }
    const overflow = await manager.addPendingMessage(session.id, makeMsg('overflow'));
    expect(overflow).toBeNull();
  });

  it('addPendingMessage снимает queueStopped у нового пользовательского ввода', async () => {
    const session = await manager.createSession({});
    await manager.withLock(session.id, async (s) => {
      s.status.queueStopped = true;
      s.status.queueStoppedAt = nowISO();
      await manager.saveSession(s);
    });

    await manager.addPendingMessage(session.id, makeMsg('продолжить'));

    const loaded = await manager.getSession(session.id);
    expect(loaded!.status.queueStopped).toBeUndefined();
    expect(loaded!.status.queueStoppedAt).toBeUndefined();
  });

  describe('takePendingMessages — дренаж очереди в историю (PROP-142 §3)', () => {
    it('два pending → оба в истории, очередь пуста, seq/ord назначены', async () => {
      const session = await manager.createSession({});
      await manager.addPendingMessage(session.id, makeMsg('первое'));
      await manager.addPendingMessage(session.id, makeMsg('второе'));

      const taken = await manager.takePendingMessages(session.id);

      expect(taken.map((m) => m.content)).toEqual(['первое', 'второе']);
      const loaded = await manager.getSession(session.id);
      expect(loaded!.pendingMessages).toHaveLength(0);
      expect(loaded!.messages.map((m) => m.content)).toEqual(['первое', 'второе']);
      // `seq` — позиционный (1..n), `ord` — монотонный счётчик: назначает порт.
      expect(loaded!.messages[0]!.seq).toBe(1);
      expect(loaded!.messages[1]!.seq).toBe(2);
      expect(typeof loaded!.messages[0]!.ord).toBe('number');
      expect(loaded!.messages[1]!.ord!).toBeGreaterThan(loaded!.messages[0]!.ord!);
    });

    it('повторный вызов → [] (очередь уже пуста, история не растёт)', async () => {
      const session = await manager.createSession({});
      await manager.addPendingMessage(session.id, makeMsg('раз'));

      expect(await manager.takePendingMessages(session.id)).toHaveLength(1);
      expect(await manager.takePendingMessages(session.id)).toEqual([]);
      const loaded = await manager.getSession(session.id);
      expect(loaded!.messages).toHaveLength(1);
    });

    it('дубль по stream_id в историю не добавляется', async () => {
      const session = await manager.createSession({});
      // Копия реплики уже в истории (тот же stream_id) — в очередь легла другая
      // запись с тем же stream_id.
      await manager.addMessage(session.id, {
        ...makeMsg('уже в истории'),
        metadata: { stream_id: 'stream-1' },
      });
      await manager.addPendingMessage(session.id, {
        ...makeMsg('уже в истории'),
        id: 'msg-copy',
        metadata: { stream_id: 'stream-1' },
      });

      const taken = await manager.takePendingMessages(session.id);

      // Копия снята из очереди, но в историю повторно не попадает (дубль реплики).
      expect(taken).toHaveLength(1);
      expect(taken[0]!.id).toBe('msg-copy');
      const loaded = await manager.getSession(session.id);
      expect(loaded!.pendingMessages).toHaveLength(0);
      expect(loaded!.messages).toHaveLength(1);
      expect(loaded!.messages[0]!.id).not.toBe('msg-copy');
    });

    it('limit ограничивает пачку, остаток очереди ждёт следующей доставки', async () => {
      const session = await manager.createSession({});
      for (let i = 0; i < 3; i++) {
        await manager.addPendingMessage(session.id, makeMsg(`m-${i}`));
      }

      const taken = await manager.takePendingMessages(session.id, 2);

      expect(taken.map((m) => m.content)).toEqual(['m-0', 'm-1']);
      const loaded = await manager.getSession(session.id);
      expect(loaded!.pendingMessages.map((m) => m.content)).toEqual(['m-2']);
      expect(loaded!.messages.map((m) => m.content)).toEqual(['m-0', 'm-1']);
    });

    it('takePendingMessages снимает queueStopped (очередь снова обрабатывается)', async () => {
      const session = await manager.createSession({});
      await manager.withLock(session.id, async (s) => {
        s.status.queueStopped = true;
        s.status.queueStoppedAt = nowISO();
        await manager.saveSession(s);
      });
      await manager.addPendingMessage(session.id, makeMsg('продолжить'), 5, { clearQueueStopped: false });

      await manager.takePendingMessages(session.id);

      const loaded = await manager.getSession(session.id);
      expect(loaded!.status.queueStopped).toBeUndefined();
      expect(loaded!.status.queueStoppedAt).toBeUndefined();
    });

    it('несуществующая сессия → [] (доставлять нечего)', async () => {
      expect(await manager.takePendingMessages('missing')).toEqual([]);
    });
  });

  it('addMessage удаляет U+0000 из content/parts/reasoning/toolCalls/metadata (file backend)', async () => {
    const session = await manager.createSession({});
    const message = {
      ...makeMsg('a\u0000b'),
      reasoning: 'r\u0000',
      toolCalls: [{ id: 't1', function: { name: 'x', arguments: '{"q":"x\u0000y"}' } }],
      metadata: { args: { text: 'm\u0000' }, list: ['l\u0000'] },
      debugData: { note: 'd\u0000' },
      promptMeta: { note: 'p\u0000' },
    } as unknown as Message;

    await manager.addMessage(session.id, message);
    const loaded = await manager.getSession(session.id);

    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0]!.content).toBe('ab');
    expect(loaded!.messages[0]!.parts[0]!.data).toBe('ab');
    expect(loaded!.messages[0]!.reasoning).toBe('r');
    expect(loaded!.messages[0]!.metadata).toEqual({ args: { text: 'm' }, list: ['l'] });
    expect(loaded!.messages[0]!.debugData).toEqual({ note: 'd' });
    expect(loaded!.messages[0]!.promptMeta).toEqual({ note: 'p' });
    // Ни реального NUL, ни JSON-escape `\u0000` в сохранённом сообщении.
    expect(JSON.stringify(loaded!.messages[0])).not.toContain('\\u0000');
  });

  it('addPendingMessage удаляет U+0000 из текста (file backend)', async () => {
    const session = await manager.createSession({});
    await manager.addPendingMessage(session.id, {
      ...makeMsg('pending\u0000text'),
      metadata: { note: 'n\u0000' },
    } as unknown as Message);

    const loaded = await manager.getSession(session.id);
    expect(loaded!.pendingMessages).toHaveLength(1);
    expect(loaded!.pendingMessages[0]!.content).toBe('pendingtext');
    expect(loaded!.pendingMessages[0]!.metadata).toEqual({ note: 'n' });
    expect(JSON.stringify(loaded!.pendingMessages[0])).not.toContain('\\u0000');
  });

  it('appendMessage точечно дописывает сообщение и назначает seq', async () => {
    const session = await manager.createSession({});
    await manager.addMessage(session.id, makeMsg('first'));

    const appended = await manager.appendMessage(session.id, makeMsg('second'));
    expect(appended).not.toBeNull();
    expect(appended!.seq).toBe(2);
    expect(appended!.origin).toBe('local');

    const loaded = await manager.getSession(session.id);
    expect(loaded!.messages.map((m) => m.content)).toEqual(['first', 'second']);
    expect(loaded!.messages[1]!.seq).toBe(2);
  });

  it('appendMessage/updateMessage удаляют U+0000 (file backend)', async () => {
    const session = await manager.createSession({});
    await manager.addMessage(session.id, makeMsg('base'));

    const appended = await manager.appendMessage(session.id, {
      ...makeMsg('a\u0000b'),
      metadata: { note: 'm\u0000' },
    } as unknown as Message);
    expect(appended!.content).toBe('ab');
    expect(appended!.metadata).toEqual({ note: 'm' });

    const updated = await manager.updateMessage(session.id, {
      ...appended!,
      content: 'c\u0000d',
      parts: [makeTextPart('c\u0000d')],
      metadata: { note: 'u\u0000' },
    });
    expect(updated!.content).toBe('cd');

    const loaded = await manager.getSession(session.id);
    expect(loaded!.messages[0]!.content).toBe('base');
    expect(loaded!.messages[1]!.content).toBe('cd');
    expect(loaded!.messages[1]!.metadata).toEqual({ note: 'u' });
    expect(JSON.stringify(loaded)).not.toContain('\\u0000');
  });

  it('updateMessage меняет только целевое сообщение, сохраняя id/seq/createdAt', async () => {
    const session = await manager.createSession({});
    await manager.addMessage(session.id, makeMsg('first'));
    await manager.addMessage(session.id, makeMsg('second'));

    const before = (await manager.getSession(session.id))!;
    const target = before.messages[1]!;
    const updated = await manager.updateMessage(session.id, {
      ...target,
      content: 'second-updated',
      parts: [makeTextPart('second-updated')],
      metadata: { changed: true },
    });

    expect(updated).not.toBeNull();
    expect(updated!.id).toBe(target.id);
    expect(updated!.seq).toBe(target.seq);
    expect(updated!.createdAt).toBe(target.createdAt);

    const after = (await manager.getSession(session.id))!;
    expect(after.messages[0]!.content).toBe('first');
    expect(after.messages[0]!.metadata).toBeUndefined();
    expect(after.messages[1]!.content).toBe('second-updated');
    expect(after.messages[1]!.metadata).toEqual({ changed: true });
  });

  it('appendMessage несуществующей сессии → исключение (паритет с addMessage)', async () => {
    const session = await manager.createSession({});
    // ADR-148 (этап 1): «сессии нет» — ошибка, а не тихий no-op: раньше
    // на этих путях вызывался `addMessage`, который бросал.
    await expect(manager.appendMessage('missing-session', makeMsg('orphan')))
      .rejects.toThrow('Session missing-session not found');
    expect(await manager.updateMessage('missing-session', makeMsg('orphan'))).toBeNull();
    expect(await manager.updateMessage(session.id, { ...makeMsg('ghost'), seq: 42 })).toBeNull();
  });

  it('mutateMeta сохраняет изменения метаданных и не перезаписывает историю', async () => {
    const session = await manager.createSession({ title: 'Before' });
    await manager.appendMessage(session.id, makeMsg('свидетель'));
    const result = await manager.mutateMeta(session.id, (meta) => {
      meta.title = 'After';
      return meta.title;
    });
    expect(result.found).toBe(true);
    const loaded = await manager.getSession(session.id);
    expect(loaded!.title).toBe('After');
    // История не перезаписана правкой метаданных.
    expect(loaded!.messages.map((m) => m.content)).toEqual(['свидетель']);
  });

  it('renameSessionIfDefault меняет дефолтный заголовок и обновляет updatedAt', async () => {
    const session = await manager.createSession({});
    expect(session.title).toBe('New session');
    const before = session.updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));

    const renamed = await manager.renameSessionIfDefault(session.id, 'Заголовок по диалогу');

    expect(renamed).not.toBeNull();
    expect(renamed!.title).toBe('Заголовок по диалогу');
    const stored = (await manager.getSession(session.id))!;
    expect(stored.title).toBe('Заголовок по диалогу');
    expect(stored.updatedAt > before).toBe(true);
  });

  it('renameSessionIfDefault не перетирает заданный пользователем заголовок', async () => {
    const session = await manager.createSession({ title: 'Мой заголовок' });

    const renamed = await manager.renameSessionIfDefault(session.id, 'Другой заголовок');

    expect(renamed).toBeNull();
    expect((await manager.getSession(session.id))!.title).toBe('Мой заголовок');
  });

  it('renameSessionIfDefault для несуществующей сессии → ошибка (сессии нет)', async () => {
    await expect(
      manager.renameSessionIfDefault('missing-session', 'Заголовок'),
    ).rejects.toThrow(/not found/);
  });

  it('cleanupStaleLocks снимает истёкшие блокировки', async () => {
    const session = await manager.createSession({});
    await manager.acquireLock(session.id, 'old');
    // Искусственно ставим blockedAt в прошлое
    await manager.mutateMeta(session.id, (meta) => {
      meta.status.blockedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    });

    const stale = await manager.cleanupStaleLocks(15);
    expect(stale).toContain(session.id);
  });

  it('mutateMeta/mutateHistory/mutateMessage — обёртки атомарных операций порта', async () => {
    const session = await manager.createSession({ title: 'meta' });
    const appended = await manager.appendMessage(session.id, makeMsg('first'));
    expect(appended).not.toBeNull();

    // mutateMeta: метаданные меняются, история (append) остаётся.
    const metaResult = await manager.mutateMeta(session.id, (meta) => {
      meta.title = 'meta-updated';
      meta.status = { ...meta.status, blocked: 'p1' };
      return 'ok';
    });
    expect(metaResult.found).toBe(true);
    let loaded = await manager.getSession(session.id);
    expect(loaded!.title).toBe('meta-updated');
    expect(loaded!.status.blocked).toBe('p1');
    expect(loaded!.messages.map((m) => m.content)).toEqual(['first']);

    // mutateMessage: точечно по id.
    const messageResult = await manager.mutateMessage(session.id, appended!.id, (message) => {
      message.content = 'first+';
      message.parts = [makeTextPart('first+')];
      return 'ok';
    });
    expect(messageResult.found).toBe(true);
    loaded = await manager.getSession(session.id);
    expect(loaded!.messages[0]!.content).toBe('first+');

    // mutateHistory: полная замена истории (seq 1..n, ord сохранён).
    const historyResult = await manager.mutateHistory(session.id, (s) => {
      s.messages = s.messages.slice(0, 1);
      return s.messages.length;
    });
    expect(historyResult).toEqual({ ok: true, value: 1 });
    loaded = await manager.getSession(session.id);
    expect(loaded!.messages).toHaveLength(1);

    // Неизвестная сессия — found:false/not_found, без вызова мутатора.
    expect(await manager.mutateMeta('missing', () => 1)).toEqual({ found: false });
    expect(await manager.mutateMessage('missing', 'x', () => 1)).toEqual({ found: false });
    expect(await manager.mutateHistory('missing', () => 1)).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('createCheckpoint создаёт и восстанавливается', async () => {
    const session = await manager.createSession({});
    await manager.addMessage(session.id, makeMsg('hello'));

    const withCheckpoint = await manager.createCheckpoint(session.id);
    expect(withCheckpoint!.checkpoints).toHaveLength(1);
    const cpId = withCheckpoint!.checkpoints[0]!.id;

    // Добавляем ещё сообщение
    await manager.addMessage(session.id, makeMsg('world'));

    // Восстанавливаем чекпоинт
    const restored = await manager.restoreCheckpoint(session.id, cpId);
    expect(restored).not.toBeNull();
    expect(restored!.messages).toHaveLength(1);
    expect(restored!.messages[0]!.content).toBe('hello');
  });
});

describe('ADR-033: Session forking and branching', () => {
  let store: FileStore;
  let manager: SessionManager;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-fork-test-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeMsg(content: string, role: MessageRole = MessageRole.USER): Message {
    return {
      id: generateId(),
      role,
      seq: 0,
      origin: 'local' as const,
      parts: [makeTextPart(content)],
      content,
      createdAt: new Date().toISOString(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  // ─── Слой 2: Ветвление (fork) ─────────────────────────────────────

  it('forkSession создаёт дочернюю сессию с parentId', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('Сообщение 1'));

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.id).toBeDefined();
    expect(fork.parentId).toBe(parent.id);
    expect(fork.sessionOrigin).toBe('fork');
  });

  it('forkSession наследует атрибуцию источника при отсутствии опций', async () => {
    const parent = await manager.createSession({ title: 'Parent', userId: 'alice' });
    const fork = await manager.forkSession(parent.id, {});
    expect(fork.userId).toBe('alice');
    expect(fork.ownerId).toBe('alice');
  });

  it('forkSession наследует ownerId, отличный от userId', async () => {
    const parent = await manager.createSession({ title: 'Parent', userId: 'alice', ownerId: 'carol' });
    const fork = await manager.forkSession(parent.id, {});
    expect(fork.userId).toBe('alice');
    expect(fork.ownerId).toBe('carol');
  });

  it('forkSession переопределяет атрибуцию явными опциями', async () => {
    const parent = await manager.createSession({ title: 'Parent', userId: 'alice' });
    const fork = await manager.forkSession(parent.id, { userId: 'bob', ownerId: 'bob' });
    expect(fork.userId).toBe('bob');
    expect(fork.ownerId).toBe('bob');
  });

  it('forkSession копирует сообщения с origin=inherited и sourceMsgId', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('Привет'));
    await manager.addMessage(parent.id, makeMsg('Как дела?', MessageRole.ASSISTANT));

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.messages).toHaveLength(2);
    expect(fork.messages[0]!.origin).toBe('inherited');
    expect(fork.messages[1]!.origin).toBe('inherited');
    expect(fork.messages[0]!.sourceMsgId).toBeDefined();
    expect(fork.messages[1]!.sourceMsgId).toBeDefined();
    expect(fork.messages[0]!.content).toBe('Привет');
    expect(fork.messages[1]!.content).toBe('Как дела?');
  });

  it('forkSession нумерует seq последовательно с 1', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('A'));
    await manager.addMessage(parent.id, makeMsg('B'));
    await manager.addMessage(parent.id, makeMsg('C'));

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.messages).toHaveLength(3);
    expect(fork.messages[0]!.seq).toBe(1);
    expect(fork.messages[1]!.seq).toBe(2);
    expect(fork.messages[2]!.seq).toBe(3);
  });

  it('forkSession устанавливает branchPoint в messageId при options.messageId', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const result = await manager.addMessage(parent.id, makeMsg('Первый'));
    await manager.addMessage(parent.id, makeMsg('Второй'));

    const fork = await manager.forkSession(parent.id, { messageId: result!.messages[0]!.id });
    expect(fork.branchPoint).toBe(result!.messages[0]!.id);
  });

  it('forkSession устанавливает branchPoint по messageIndex если messageId не указан', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const msg1 = await manager.addMessage(parent.id, makeMsg('Первый'));
    await manager.addMessage(parent.id, makeMsg('Второй'));

    const fork = await manager.forkSession(parent.id, { messageIndex: 0 });
    // branchPoint должен быть id сообщения на индексе 0
    expect(fork.branchPoint).toBe(msg1!.messages[0]!.id);
  });

  it('forkSession обрезает сообщения по messageIndex — не включает user-сообщение на границе', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('User 1'));
    await manager.addMessage(parent.id, makeMsg('Assistant 1', MessageRole.ASSISTANT));
    await manager.addMessage(parent.id, makeMsg('User 2'));

    // обрезаем до индекса 2 (User 2) — не включаем его (role=USER)
    const fork = await manager.forkSession(parent.id, { messageIndex: 2 });
    expect(fork.messages).toHaveLength(2);
    expect(fork.messages[0]!.content).toBe('User 1');
    expect(fork.messages[1]!.content).toBe('Assistant 1');
  });

  it('forkSession обрезает сообщения по messageIndex — включает assistant-сообщение на границе', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('User 1'));
    await manager.addMessage(parent.id, makeMsg('Assistant 1', MessageRole.ASSISTANT));
    await manager.addMessage(parent.id, makeMsg('User 2'));
    await manager.addMessage(parent.id, makeMsg('Assistant 2', MessageRole.ASSISTANT));

    // обрезаем до индекса 3 (Assistant 2) — включаем его (role=ASSISTANT)
    const fork = await manager.forkSession(parent.id, { messageIndex: 3 });
    expect(fork.messages).toHaveLength(4);
    expect(fork.messages[3]!.content).toBe('Assistant 2');
  });

  it('forkSession без точки обрезки копирует все сообщения', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('A'));
    await manager.addMessage(parent.id, makeMsg('B'));
    await manager.addMessage(parent.id, makeMsg('C'));

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.messages).toHaveLength(3);
    expect(fork.messages[0]!.content).toBe('A');
    expect(fork.messages[1]!.content).toBe('B');
    expect(fork.messages[2]!.content).toBe('C');
  });

  it('forkSession очищает pendingMessages', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addPendingMessage(parent.id, makeMsg('pending'));

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.pendingMessages).toHaveLength(0);
  });

  it('forkSession копирует настройки из родительской сессии', async () => {
    const parent = await manager.createSession({
      title: 'Parent',
      settings: { ...(await manager.createSession({})).settings, model: 'gpt-4', temperature: 0.3 },
    });

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.settings.model).toBe(parent.settings.model);
    expect(fork.settings.temperature).toBe(parent.settings.temperature);
  });

  it('forkSession из пустой сессии создаёт пустую дочернюю', async () => {
    const parent = await manager.createSession({ title: 'Empty' });
    const fork = await manager.forkSession(parent.id, {});
    expect(fork.messages).toHaveLength(0);
    expect(fork.parentId).toBe(parent.id);
  });

  it('forkSession с кастомным названием', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const fork = await manager.forkSession(parent.id, { title: 'Мой форк' });
    expect(fork.title).toBe('Мой форк');
  });

  it('forkSession генерирует уникальное название с нумерацией', async () => {
    const parent = await manager.createSession({ title: 'Исследование' });
    const fork1 = await manager.forkSession(parent.id, {});
    expect(fork1.title).toBe('Исследование (fork #1)');

    const fork2 = await manager.forkSession(parent.id, {});
    expect(fork2.title).toBe('Исследование (fork #2)');
  });

  it('forkSession выбрасывает ошибку для несуществующей сессии', async () => {
    await expect(manager.forkSession('non-existent', {})).rejects.toThrow('Session non-existent not found');
  });

  it('forkSession проставляет новые id у скопированных сообщений', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const msg = await manager.addMessage(parent.id, makeMsg('test'));
    const originalId = msg!.messages[0]!.id;

    const fork = await manager.forkSession(parent.id, {});
    expect(fork.messages[0]!.id).not.toBe(originalId);
    expect(fork.messages[0]!.sourceMsgId).toBe(originalId);
  });

  // ─── createSession с parentId ─────────────────────────────────────

  it('createSession принимает parentId', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const child = await manager.createSession({
      title: 'Child',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });
    expect(child.parentId).toBe(parent.id);
    expect(child.sessionOrigin).toBe('subagent');
  });

  // ─── getChildren / getSessionTree ─────────────────────────────────

  it('getChildren возвращает дочерние сессии', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.forkSession(parent.id, { title: 'Fork 1' });
    await manager.forkSession(parent.id, { title: 'Fork 2' });

    const children = await manager.getChildren(parent.id);
    expect(children).toHaveLength(2);
    const titles = children.map((c) => c.title).sort();
    expect(titles).toEqual(['Fork 1', 'Fork 2']);
  });

  it('getChildren не возвращает сессии других родителей', async () => {
    const parent1 = await manager.createSession({ title: 'P1' });
    const parent2 = await manager.createSession({ title: 'P2' });
    await manager.forkSession(parent1.id, { title: 'Fork of P1' });
    await manager.forkSession(parent2.id, { title: 'Fork of P2' });

    const children = await manager.getChildren(parent1.id);
    expect(children).toHaveLength(1);
    expect(children[0]!.title).toBe('Fork of P1');
  });

  it('getSessionTree строит дерево сессий', async () => {
    const root = await manager.createSession({ title: 'Root' });
    const fork1 = await manager.forkSession(root.id, { title: 'Fork 1' });
    await manager.forkSession(root.id, { title: 'Fork 2' });
    await manager.forkSession(fork1.id, { title: 'Subfork' });

    const tree = await manager.getSessionTree(root.id);
    expect(tree.session).not.toBeNull();
    expect(tree.session!.id).toBe(root.id);
    expect(tree.children).toHaveLength(2);
    // Находим Fork 1 в детях
    const fork1Node = tree.children.find((c) => c.session?.title === 'Fork 1');
    expect(fork1Node).toBeDefined();
    expect(fork1Node!.children).toHaveLength(1);
    expect(fork1Node!.children[0]!.session?.title).toBe('Subfork');
  });

  it('getSessionTree возвращает null session для несуществующей', async () => {
    const tree = await manager.getSessionTree('nonexistent');
    expect(tree.session).toBeNull();
    expect(tree.children).toHaveLength(0);
  });

  // ─── addMessage origin tracking (Слой 2) ─────────────────────────

  it('addMessage проставляет origin=local по умолчанию', async () => {
    const session = await manager.createSession({});
    const result = await manager.addMessage(session.id, makeMsg('test'));
    expect(result!.messages[0]!.origin).toBe('local');
  });

  it('addMessage проставляет seq автоматически', async () => {
    const session = await manager.createSession({});
    await manager.addMessage(session.id, makeMsg('first'));
    await manager.addMessage(session.id, makeMsg('second'));
    const r3 = await manager.addMessage(session.id, makeMsg('third'));
    expect(r3!.messages[2]!.seq).toBe(3);
  });

  // ─── Subagent session (Слой 1) ────────────────────────────────────

  it('createSession с sessionOrigin=subagent создаёт сессию саб-агента', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    const sub = await manager.createSession({
      title: 'Подзадача: анализ',
      projectId: parent.projectId,
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { ...parent.settings, agentRole: 'explore' },
    });
    expect(sub.parentId).toBe(parent.id);
    expect(sub.sessionOrigin).toBe('subagent');
    expect(sub.settings.agentRole).toBe('explore');
  });

  // ─── Persistence: parent_id и branch_point ──────────────────────

  it('parent_id и branch_point сохраняются через FileStore save/load', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('user-msg'));
    await manager.addMessage(parent.id, makeMsg('assistant-reply', MessageRole.ASSISTANT));
    const fork = await manager.forkSession(parent.id, { messageIndex: 1 });
    const forkId = fork.id;

    // загружаем заново из стора
    const loaded = await manager.getSession(forkId);
    expect(loaded).not.toBeNull();
    expect(loaded!.parentId).toBe(parent.id);
    expect(loaded!.branchPoint).toBeDefined();
    expect(loaded!.sessionOrigin).toBe('fork');

    // messageIndex:1 — assistant сообщение на границе включается (2 сообщения скопированы)
    expect(loaded!.messages).toHaveLength(2);
    expect(loaded!.messages[0]!.origin).toBe('inherited');
    expect(loaded!.messages[0]!.sourceMsgId).toBeDefined();
    expect(loaded!.messages[0]!.seq).toBe(1);
  });

  // ─── Message origin enum coverage ────────────────────────────────

  it('MessageOrigin поддерживает все 4 значения из ADR-033', async () => {
    // Проверяем что тип MessageOrigin включает все нужные литералы
    const origins: Array<'local' | 'inherited' | 'merged' | 'crosspost'> = ['local', 'inherited', 'merged', 'crosspost'];
    expect(origins).toHaveLength(4);

    // Проверяем что message может принять merged/crosspost (хотя логика ещё не реализована)
    const session = await manager.createSession({});
    const mergedMsg: Message = { ...makeMsg('merged'), origin: 'merged', sourceMsgId: 'orig-123' };
    await manager.addMessage(session.id, mergedMsg);
    const loaded = await manager.getSession(session.id);
    expect(loaded!.messages[0]!.origin).toBe('merged');
    expect(loaded!.messages[0]!.sourceMsgId).toBe('orig-123');

    const crossMsg: Message = { ...makeMsg('crosspost'), origin: 'crosspost' };
    await manager.addMessage(session.id, crossMsg);
    const loaded2 = await manager.getSession(session.id);
    expect(loaded2!.messages[1]!.origin).toBe('crosspost');
  });

  // ─── SessionOrigin enum coverage ─────────────────────────────────

  it('SessionOrigin поддерживает user/fork/subagent из ADR-033', () => {
    const origins: Array<'user' | 'fork' | 'subagent'> = ['user', 'fork', 'subagent'];
    expect(origins).toHaveLength(3);
  });

  // ─── Слой 3: подготовка структур данных (данные могут храниться) ──

  it('sourceMsgId может быть установлен на произвольное значение', async () => {
    const session = await manager.createSession({});
    const msg: Message = {
      ...makeMsg('сообщение со ссылкой'),
      origin: 'merged',
      sourceMsgId: 'session-abc::msg-42',
    };
    await manager.addMessage(session.id, msg);
    const loaded = await manager.getSession(session.id);
    expect(loaded!.messages[0]!.sourceMsgId).toBe('session-abc::msg-42');
    expect(loaded!.messages[0]!.origin).toBe('merged');
  });

  // ─── Edge cases ─────────────────────────────────────────────────

  it('forkSession с отрицательным messageIndex копирует все сообщения', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('A'));
    await manager.addMessage(parent.id, makeMsg('B'));

    const fork = await manager.forkSession(parent.id, { messageIndex: -1 });
    expect(fork.messages).toHaveLength(2);
  });

  it('forkSession с messageIndex больше чем сообщений копирует все', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    await manager.addMessage(parent.id, makeMsg('A'));

    const fork = await manager.forkSession(parent.id, { messageIndex: 99 });
    expect(fork.messages).toHaveLength(1);
  });

  it('forkSession копирует активные stickyNotes из родительской сессии', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    // Добавляем заметки: одна активная, одна disabled
    parent.stickyNotes = [
      { id: 'n1', content: 'Важное решение: использовать SQLite', createdAt: nowISO(), updatedAt: nowISO(), disabled: false },
      { id: 'n2', content: 'Игнорируемая заметка', createdAt: nowISO(), updatedAt: nowISO(), disabled: true },
    ];
    await manager.updateSession(parent);

    const fork = await manager.forkSession(parent.id, {});

    // Только активная заметка скопирована
    expect(fork.stickyNotes).toHaveLength(1);
    expect(fork.stickyNotes[0]!.content).toBe('Важное решение: использовать SQLite');
    // ID регенерирован
    expect(fork.stickyNotes[0]!.id).not.toBe('n1');
    // Флаг disabled сброшен у копии
    expect(fork.stickyNotes[0]!.disabled).toBe(false);
  });

  it('forkSession копирует пустые stickyNotes без ошибок', async () => {
    const parent = await manager.createSession({ title: 'Parent' });
    // stickyNotes уже пустые по умолчанию
    const fork = await manager.forkSession(parent.id, {});
    expect(fork.stickyNotes).toEqual([]);
  });
});

describe('ADR-089: ephemeral-сессии (TTL, архивация)', () => {
  let store: FileStore;
  let manager: SessionManager;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-ephemeral-test-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('createSession сохраняет expiresAt и переживает перезагрузку', async () => {
    const expiresAt = nowISO();
    const session = await manager.createSession({ title: 'ephemeral', expiresAt });
    expect(session.expiresAt).toBe(expiresAt);

    const reloaded = await manager.getSession(session.id);
    expect(reloaded!.expiresAt).toBe(expiresAt);
  });

  it('createSession без expiresAt не задаёт поле (обычные сессии)', async () => {
    const session = await manager.createSession({});
    expect(session.expiresAt).toBeUndefined();
    expect((await manager.getSession(session.id))!.expiresAt).toBeUndefined();
  });

  it('archiveSession выставляет archivedAt и возвращает сессию', async () => {
    const session = await manager.createSession({});
    const archived = await manager.archiveSession(session.id);
    expect(archived).not.toBeNull();
    expect(archived!.archivedAt).toBeDefined();
    expect((await manager.getSession(session.id))!.archivedAt).toBe(archived!.archivedAt);
  });

  it('archiveSession идемпотентна и возвращает null для повторного/несуществующего', async () => {
    const session = await manager.createSession({});
    await manager.archiveSession(session.id);
    expect(await manager.archiveSession(session.id)).toBeNull();
    expect(await manager.archiveSession('non-existent')).toBeNull();
  });

  it('archiveExpired архивирует только просроченные и неархивированные', async () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const expired = await manager.createSession({ expiresAt: '2026-01-01T11:59:00.000Z' });
    const future = await manager.createSession({ expiresAt: '2026-01-01T12:30:00.000Z' });
    const noTtl = await manager.createSession({});
    const already = await manager.createSession({ expiresAt: '2026-01-01T10:00:00.000Z' });
    await manager.archiveSession(already.id);

    const archivedIds = await manager.archiveExpired(now);
    expect(archivedIds).toEqual([expired.id]);

    expect((await manager.getSession(expired.id))!.archivedAt).toBeDefined();
    expect((await manager.getSession(future.id))!.archivedAt).toBeUndefined();
    expect((await manager.getSession(noTtl.id))!.archivedAt).toBeUndefined();
    // Уже архивированная не переархивируется (archivedAt не меняется).
    const alreadyArchivedAt = (await manager.getSession(already.id))!.archivedAt;

    const second = await manager.archiveExpired(now);
    expect(second).toEqual([]);
    expect((await manager.getSession(already.id))!.archivedAt).toBe(alreadyArchivedAt);
  });

  it('archiveExpired игнорирует невалидный expiresAt', async () => {
    const bad = await manager.createSession({ expiresAt: 'not-a-date' });
    const archivedIds = await manager.archiveExpired(new Date('2030-01-01T00:00:00.000Z'));
    expect(archivedIds).toEqual([]);
    expect((await manager.getSession(bad.id))!.archivedAt).toBeUndefined();
  });

  it('listSessions исключает архивированные, includeArchived возвращает', async () => {
    const active = await manager.createSession({ title: 'active' });
    const archived = await manager.createSession({ title: 'archived' });
    await manager.archiveSession(archived.id);

    const listed = await manager.listSessions();
    expect(listed.map((s) => s.id)).toContain(active.id);
    expect(listed.map((s) => s.id)).not.toContain(archived.id);

    const all = await manager.listSessions(undefined, { includeArchived: true });
    expect(all.map((s) => s.id)).toContain(archived.id);
  });


  it('listActiveSessions исключает архивированные', async () => {
    const session = await manager.createSession({});
    await manager.mutateMeta(session.id, (meta) => {
      meta.currentStream = {
        streamId: 'stream-1',
        message: 'x',
        startedAt: nowISO(),
        cancelled: false,
      };
    });
    expect((await manager.listActiveSessions()).map((s) => s.id)).toContain(session.id);

    await manager.archiveSession(session.id);
    expect((await manager.listActiveSessions()).map((s) => s.id)).not.toContain(session.id);
    expect((await manager.listActiveSessions({ includeArchived: true })).map((s) => s.id)).toContain(session.id);
  });

  it('getSession по-прежнему находит архивированную сессию', async () => {
    const session = await manager.createSession({});
    await manager.archiveSession(session.id);
    const loaded = await manager.getSession(session.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.archivedAt).toBeDefined();
  });

  it('contextDefaults: дефолты инстанса применяются к новой сессии', async () => {
    const withDefaults = new SessionManager(store, {
      contextDefaults: () => ({
        contextOptimization: 'summarization',
        summarizationEnabled: true,
        summarizationTriggerMode: 'tokens',
        summarizeAfterN: 7,
        summarizeTokenThreshold: 60,
        summarizationHeadMessages: 3,
        summarizationTailMessages: 4,
        slidingWindowMode: 'tokens',
        slidingWindowMessageLimit: 12,
        slidingWindowTokenThreshold: 70,
      }),
    });
    const session = await withDefaults.createSession({});
    expect(session.settings.contextOptimization).toBe('summarization');
    expect(session.settings.summarizationEnabled).toBe(true);
    expect(session.settings.summarizationTriggerMode).toBe('tokens');
    expect(session.settings.summarizeAfterN).toBe(7);
    expect(session.settings.summarizeTokenThreshold).toBe(60);
    expect(session.settings.summarizationHeadMessages).toBe(3);
    expect(session.settings.summarizationTailMessages).toBe(4);
    expect(session.settings.slidingWindowMode).toBe('tokens');
    expect(session.settings.slidingWindowMessageLimit).toBe(12);
    expect(session.settings.slidingWindowTokenThreshold).toBe(70);
  });

  it('contextDefaults: явные настройки сессии приоритетнее дефолтов', async () => {
    const withDefaults = new SessionManager(store, {
      contextDefaults: () => ({ contextOptimization: 'summarization', summarizeAfterN: 7 }),
    });
    const session = await withDefaults.createSession({
      settings: { contextOptimization: 'sliding_window', summarizeAfterN: 2 },
    });
    expect(session.settings.contextOptimization).toBe('sliding_window');
    expect(session.settings.summarizeAfterN).toBe(2);
  });

  it('contextDefaults: без опции поведение прежнее (литералы)', async () => {
    const session = await manager.createSession({});
    expect(session.settings.contextOptimization).toBe('none');
    expect(session.settings.summarizationEnabled).toBe(false);
    expect(session.settings.summarizationTriggerMode).toBe('messages');
    expect(session.settings.summarizeAfterN).toBe(10);
    expect(session.settings.summarizeTokenThreshold).toBe(50);
    expect(session.settings.summarizationHeadMessages).toBe(2);
    expect(session.settings.summarizationTailMessages).toBe(3);
    expect(session.settings.slidingWindowMode).toBe('messages');
    expect(session.settings.slidingWindowMessageLimit).toBe(10);
    expect(session.settings.slidingWindowTokenThreshold).toBe(80);
  });
});

/**
 * PROP-141 (Часть B): каскад удаления сессии — снятие её автоматизаций
 * (таймеров/будильников). Единый шов — `SessionManager.deleteSession`
 * (инвариант 16): и HTTP `DELETE /sessions/:id`, и удаление временной
 * сессии в CLI сходятся здесь.
 */
describe('PROP-141: каскад удаления сессии (onSessionDeleted)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-test-cascade-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('deleteSession вызывает onSessionDeleted ровно один раз с id сессии', async () => {
    const calls: string[] = [];
    const withCascade = new SessionManager(new FileStore({ dataDir: tmpDir }), {
      onSessionDeleted: (sessionId: string) => {
        calls.push(sessionId);
      },
    });
    const session = await withCascade.createSession({ title: 'S' });

    await withCascade.deleteSession(session.id);

    expect(calls).toEqual([session.id]);
  });

  it('удаление одной сессии не вызывает каскад для другой', async () => {
    const calls: string[] = [];
    const withCascade = new SessionManager(new FileStore({ dataDir: tmpDir }), {
      onSessionDeleted: (sessionId: string) => {
        calls.push(sessionId);
      },
    });
    const first = await withCascade.createSession({ title: 'A' });
    const second = await withCascade.createSession({ title: 'B' });

    await withCascade.deleteSession(first.id);

    expect(calls).toEqual([first.id]);
    expect(calls).not.toContain(second.id);
  });

  it('ошибка каскада не ломает удаление сессии (предупреждение допустимо)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const withCascade = new SessionManager(new FileStore({ dataDir: tmpDir }), {
        onSessionDeleted: () => {
          throw new Error('каскад не удался');
        },
      });
      const session = await withCascade.createSession({ title: 'S' });

      await expect(withCascade.deleteSession(session.id)).resolves.toBeUndefined();

      // Сессия удалена несмотря на ошибку каскада.
      expect(await withCascade.getSession(session.id)).toBeNull();
      // Ошибка залогирована предупреждением (не исключением).
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('без опции onSessionDeleted удаление работает как раньше', async () => {
    const plain = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const session = await plain.createSession({ title: 'S' });

    await plain.deleteSession(session.id);

    expect(await plain.getSession(session.id)).toBeNull();
  });
});
