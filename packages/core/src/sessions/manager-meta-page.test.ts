/**
 * ADR-148 этап 2: `SessionManager` читает **метаданные** и **страницу истории**
 * через порт (`loadMeta`/`getMessagesPage`), не загружая документ целиком.
 *
 * Проверяем ровно шов менеджера:
 *  - `getMessagesPage` идёт в порт страницы (`store.getMessagesPage`) и не
 *    вызывает `store.load`; при отсутствии метода порта — фоллбек на полную
 *    загрузку и доменную нарезку (`selectMessagePage`) с тем же результатом;
 *  - `getSessionMeta` идёт в `store.loadMeta` и не читает историю; при
 *    отсутствии метода — фоллбек на `load` с вырезанной историей, но с очередью
 *    (`pendingMessages` нужны сводке и `/status`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';
import { selectMessagePage } from './message-page.js';

/** «Убрать» метод порта: own-свойство со значением `undefined` перекрывает прототип. */
function dropPortMethod(store: FileStore, method: 'loadMeta' | 'getMessagesPage'): void {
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

describe('SessionManager — метаданные и страница истории через порт (ADR-148 этап 2)', () => {
  let store: FileStore;
  let manager: SessionManager;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-test-meta-page-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия с историей `m1..mN` (`seq` 1..N) и очередью из одного сообщения. */
  async function seed(count: number): Promise<string> {
    const session = await manager.createSession({ title: 'S', userId: 'u1' });
    for (let i = 1; i <= count; i += 1) {
      await manager.addMessage(session.id, makeMsg(`m${i}`));
    }
    await manager.addPendingMessage(session.id, makeMsg('в очереди'));
    return session.id;
  }

  it('getMessagesPage делегирует в порт и возвращает его результат как есть', async () => {
    const sessionId = await seed(5);
    // Мок порта: если бы менеджер грузил документ сам, `load` был бы вызван.
    const pageSpy = vi.spyOn(store, 'getMessagesPage').mockResolvedValue({
      messages: [makeMsg('страница-1')],
      hasMore: true,
      nextBefore: 7,
      startIndex: 7,
    });
    const loadSpy = vi.spyOn(store, 'load');

    const page = await manager.getMessagesPage(sessionId, { limit: 2, before: 4 });

    expect(pageSpy).toHaveBeenCalledWith(sessionId, { limit: 2, before: 4 });
    expect(loadSpy).not.toHaveBeenCalled();
    expect(page).toEqual({
      messages: [expect.objectContaining({ content: 'страница-1' })],
      hasMore: true,
      nextBefore: 7,
      startIndex: 7,
    });
  });

  it('getMessagesPage без метода порта — фоллбек на load: та же страница, что у selectMessagePage', async () => {
    const sessionId = await seed(5);
    dropPortMethod(store, 'getMessagesPage');
    const loadSpy = vi.spyOn(store, 'load');

    const page = await manager.getMessagesPage(sessionId, { limit: 2, before: 4 });

    expect(loadSpy).toHaveBeenCalledWith(sessionId);
    const history = (await store.load(sessionId))!.messages;
    expect(page).toEqual(selectMessagePage(history, 2, 4));

    // Последняя страница без курсора — тот же контракт (новые записи, порядок истории).
    const last = await manager.getMessagesPage(sessionId, { limit: 2 });
    expect(last).toEqual(selectMessagePage(history, 2));
    expect(last!.messages.map((m) => m.content)).toEqual(['m4', 'm5']);
  });

  it('getMessagesPage: неизвестная сессия → null (оба пути)', async () => {
    expect(await manager.getMessagesPage('missing', { limit: 10 })).toBeNull();

    dropPortMethod(store, 'getMessagesPage');
    expect(await manager.getMessagesPage('missing', { limit: 10 })).toBeNull();
  });

  it('getSessionMeta делегирует в порт loadMeta и не читает историю', async () => {
    const sessionId = await seed(3);
    // Метаданные готовятся заранее (до шпионов): менеджер не должен грузить документ.
    const full = (await store.load(sessionId))!;
    const portMeta = { ...full, messages: [], checkpoints: [] };
    const metaSpy = vi.spyOn(store, 'loadMeta').mockResolvedValue(portMeta);
    const loadSpy = vi.spyOn(store, 'load');

    const meta = await manager.getSessionMeta(sessionId);

    expect(metaSpy).toHaveBeenCalledWith(sessionId);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(meta).toEqual(portMeta);
    expect(meta!.id).toBe(sessionId);
    // История вырезана, очередь сохранена (она — часть сводки и `/status`).
    expect(meta!.messages).toEqual([]);
    expect(meta!.pendingMessages.map((m) => m.content)).toEqual(['в очереди']);
    expect(meta!.title).toBe('S');
  });

  it('getSessionMeta без loadMeta — фоллбек на load с вырезанной историей и очередью', async () => {
    const sessionId = await seed(2);
    dropPortMethod(store, 'loadMeta');
    const loadSpy = vi.spyOn(store, 'load');

    const meta = await manager.getSessionMeta(sessionId);

    expect(loadSpy).toHaveBeenCalledWith(sessionId);
    expect(meta).not.toBeNull();
    expect(meta!.messages).toEqual([]);
    expect(meta!.checkpoints).toEqual([]);
    expect(meta!.references).toEqual([]);
    expect(meta!.stickyNotes).toEqual([]);
    expect(meta!.pendingMessages.map((m) => m.content)).toEqual(['в очереди']);
    expect(meta!.title).toBe('S');
  });

  it('getSessionMeta: неизвестная сессия → null (оба пути)', async () => {
    expect(await manager.getSessionMeta('missing')).toBeNull();

    dropPortMethod(store, 'loadMeta');
    expect(await manager.getSessionMeta('missing')).toBeNull();
  });
});
