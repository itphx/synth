/**
 * ADR-148 этап 4: `SessionManager` читает **точечные факты** истории
 * (сообщение по `id`, число сообщений, суммарный размер медиа-вложений, хвост)
 * через порт, не загружая документ целиком.
 *
 * Проверяем ровно шов менеджера:
 *  - `getMessageById`/`countMessages`/`sumMediaBytes`/`getMessagesTail` идут в
 *    одноимённые методы порта и **не** вызывают `store.load`;
 *  - при отсутствии метода порта — фоллбек на полную загрузку и подсчёт в
 *    памяти (`sessions/message-facts.ts`) с тем же результатом;
 *  - отсутствующая сессия → `null` в обоих путях.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, Part } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';

type FactMethod = 'getMessageById' | 'countMessages' | 'sumMediaBytes' | 'getMessagesTail';

/** «Убрать» метод порта: own-свойство со значением `undefined` перекрывает прототип. */
function dropPortMethod(store: FileStore, method: FactMethod): void {
  Object.defineProperty(store, method, { value: undefined, configurable: true });
}

function makeMsg(content: string, role: MessageRole = MessageRole.USER): Message {
  return {
    id: generateId(),
    role,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

/** ADR-115: медиа-часть с `blobPath` (и, если задан, `size`). */
function mediaMessage(blobPath: string, size?: number): Message {
  const part: Part = {
    id: generateId(),
    type: 'image',
    data: size === undefined ? { blobPath } : { blobPath, size },
  };
  return { ...makeMsg(blobPath), parts: [part] };
}

describe('SessionManager — точечные факты истории через порт (ADR-148 этап 4)', () => {
  let store: FileStore;
  let manager: SessionManager;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-test-message-facts-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия с историей `m1..mcount` (`seq` 1..N) и одним медиа-сообщением. */
  async function seed(count: number): Promise<string> {
    const session = await manager.createSession({ title: 'S', userId: 'u1' });
    for (let i = 1; i <= count; i += 1) {
      await manager.addMessage(session.id, makeMsg(`m${i}`));
    }
    await manager.addMessage(session.id, mediaMessage('attachments/aa/one', 100));
    return session.id;
  }

  it('getMessageById делегирует в порт и не читает документ', async () => {
    const sessionId = await seed(2);
    const portMessage = makeMsg('из порта');
    const portSpy = vi.spyOn(store, 'getMessageById').mockResolvedValue(portMessage);
    const loadSpy = vi.spyOn(store, 'load');

    const found = await manager.getMessageById(sessionId, 'msg-42');

    expect(portSpy).toHaveBeenCalledWith(sessionId, 'msg-42');
    expect(loadSpy).not.toHaveBeenCalled();
    expect(found).toBe(portMessage);
  });

  it('getMessageById без метода порта — фоллбек на load с поиском по id', async () => {
    const sessionId = await seed(3);
    dropPortMethod(store, 'getMessageById');
    const loadSpy = vi.spyOn(store, 'load');
    const target = (await store.load(sessionId))!.messages[1]!;

    expect((await manager.getMessageById(sessionId, target.id))!.content).toBe(target.content);
    expect(await manager.getMessageById(sessionId, 'no-such-id')).toBeNull();
    expect(await manager.getMessageById('missing', target.id)).toBeNull();
    expect(loadSpy).toHaveBeenCalled();
  });

  it('countMessages делегирует в порт; без него — фоллбек на load', async () => {
    const sessionId = await seed(2);
    const portSpy = vi.spyOn(store, 'countMessages').mockResolvedValue(77);
    const loadSpy = vi.spyOn(store, 'load');

    expect(await manager.countMessages(sessionId)).toBe(77);
    expect(portSpy).toHaveBeenCalledWith(sessionId);
    expect(loadSpy).not.toHaveBeenCalled();

    // Фоллбек: 2 текстовых + 1 медиа.
    portSpy.mockRestore();
    dropPortMethod(store, 'countMessages');
    expect(await manager.countMessages(sessionId)).toBe(3);
    expect(await manager.countMessages('missing')).toBeNull();
  });

  it('sumMediaBytes делегирует в порт; без него — фоллбек на load и суммирование в памяти', async () => {
    const sessionId = await seed(2);
    const portSpy = vi.spyOn(store, 'sumMediaBytes').mockResolvedValue(1000);
    const loadSpy = vi.spyOn(store, 'load');

    expect(await manager.sumMediaBytes(sessionId)).toBe(1000);
    expect(portSpy).toHaveBeenCalledWith(sessionId);
    expect(loadSpy).not.toHaveBeenCalled();

    portSpy.mockRestore();
    dropPortMethod(store, 'sumMediaBytes');
    // Текст не считается, медиа-часть с `size` — да.
    expect(await manager.sumMediaBytes(sessionId)).toBe(100);
    expect(await manager.sumMediaBytes('missing')).toBeNull();
  });

  it('getMessagesTail делегирует в порт; без него — фоллбек на load и срез в памяти', async () => {
    const sessionId = await seed(5);
    const portSpy = vi.spyOn(store, 'getMessagesTail').mockResolvedValue([makeMsg('хвост')]);
    const loadSpy = vi.spyOn(store, 'load');

    const tail = await manager.getMessagesTail(sessionId, 2);
    expect(portSpy).toHaveBeenCalledWith(sessionId, 2);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(tail!.map((m) => m.content)).toEqual(['хвост']);

    portSpy.mockRestore();
    dropPortMethod(store, 'getMessagesTail');
    const fallback = await manager.getMessagesTail(sessionId, 2);
    // Хвост — последние записи, но в порядке истории (возрастание `seq`).
    expect(fallback!.map((m) => m.seq)).toEqual([5, 6]);
    // `n` вне диапазона не бросает: пустой хвост; отсутствующая сессия — `null`.
    expect(await manager.getMessagesTail(sessionId, 0)).toEqual([]);
    expect(await manager.getMessagesTail('missing', 3)).toBeNull();
  });
});
