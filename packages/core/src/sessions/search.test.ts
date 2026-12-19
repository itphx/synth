/**
 * Поиск по истории сессий: чистые функции (`normalizeSearchQuery`/`matchText`/
 * `buildSnippet`/`searchMessagesInList`) и поиск через файловый backend
 * (`SessionManager.searchMessages` → `FileStore.searchMessages`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, makeTextPart } from '@itphx/synth-shared';
import {
  buildSnippet,
  matchText,
  normalizeSearchQuery,
  searchMessagesInList,
} from './search.js';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';

function msg(seq: number, content: string, overrides: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`,
    role: MessageRole.USER,
    seq,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: new Date(2026, 0, 1, 0, 0, seq).toISOString(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  };
}

describe('normalizeSearchQuery', () => {
  it('trim, split по пробелам, длина ≥ 3, lowercase, dedupe', () => {
    expect(normalizeSearchQuery('  Hello   WORLD  he  Hello  ')).toEqual(['hello', 'world']);
  });

  it('пустой/пробельный запрос → []', () => {
    expect(normalizeSearchQuery('')).toEqual([]);
    expect(normalizeSearchQuery('   ')).toEqual([]);
    expect(normalizeSearchQuery('ab cd')).toEqual([]);
  });
});

describe('matchText', () => {
  it('все термины AND, case-insensitive, count — сумма вхождений', () => {
    expect(matchText('Alpha beta ALPHA', ['alpha', 'beta'])).toEqual({ count: 3, firstIndex: 0 });
    expect(matchText('Alpha only', ['alpha', 'beta'])).toEqual({ count: 0, firstIndex: -1 });
  });

  it('firstIndex — самое раннее вхождение любого термина', () => {
    expect(matchText('xx beta yy alpha', ['alpha', 'beta'])).toEqual({ count: 2, firstIndex: 3 });
  });

  it('пустой текст/термины → нет совпадений', () => {
    expect(matchText('', ['alpha'])).toEqual({ count: 0, firstIndex: -1 });
    expect(matchText('alpha', [])).toEqual({ count: 0, firstIndex: -1 });
  });
});

describe('buildSnippet', () => {
  it('фрагмент вокруг первого совпадения с многоточием при обрезке', () => {
    const text = `${'a'.repeat(100)} needle ${'b'.repeat(100)}`;
    const snippet = buildSnippet(text, ['needle'], 20);
    expect(snippet).toContain('needle');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });

  it('короткий текст — без многоточий, пробелы схлопнуты', () => {
    expect(buildSnippet('  hello   world  ', ['hello'])).toBe('hello world');
  });

  it('пустой текст → пустая строка', () => {
    expect(buildSnippet('', ['hello'])).toBe('');
  });
});

describe('searchMessagesInList', () => {
  const messages: Message[] = [
    msg(1, 'needle one'),
    msg(2, 'needle service', { metadata: { type: 'timer_fired' } }),
    msg(3, 'needle assistant', { role: MessageRole.ASSISTANT }),
    msg(4, 'needle hidden', { hidden: true }),
    msg(5, 'needle ephemeral', { ephemeral: true }),
    msg(6, 'needle command', { metadata: { command: true } }),
    msg(7, 'needle tool', { role: MessageRole.TOOL }),
    msg(8, 'needle two'),
  ];

  it('фильтр сообщений: служебные/скрытые/эфемерные/команды/инструменты исключены, assistant включён', () => {
    const page = searchMessagesInList(messages, ['needle'], { limit: 10 });
    expect(page.hits.map((hit) => hit.seq)).toEqual([8, 3, 1]);
    expect(page.hits.map((hit) => hit.role)).toEqual(['user', 'assistant', 'user']);
    expect(page.hasMore).toBe(false);
    expect(page.nextBefore).toBeNull();
  });

  it('пагинация: limit + before (строго старше) + hasMore/nextBefore', () => {
    const first = searchMessagesInList(messages, ['needle'], { limit: 2 });
    expect(first.hits.map((hit) => hit.seq)).toEqual([8, 3]);
    expect(first.hasMore).toBe(true);
    expect(first.nextBefore).toBe(3);

    const second = searchMessagesInList(messages, ['needle'], { limit: 2, before: 3 });
    expect(second.hits.map((hit) => hit.seq)).toEqual([1]);
    expect(second.hasMore).toBe(false);
    expect(second.nextBefore).toBeNull();
  });

  it('пустые термины → пустая страница', () => {
    expect(searchMessagesInList(messages, [], { limit: 10 })).toEqual({
      hits: [],
      hasMore: false,
      nextBefore: null,
    });
  });
});

describe('SessionManager.searchMessages (файловый backend)', () => {
  let tmpDir: string;
  let manager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-search-'));
    manager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('ищет по истории сессии: служебные user-сообщения исключены, assistant включён, пагинация работает', async () => {
    const session = await manager.createSession({ title: 'S', userId: 'local', ownerId: 'local' });
    await manager.addMessage(session.id, msg(0, 'needle human one', { author: 'local' }));
    await manager.addMessage(session.id, msg(0, 'needle service', { metadata: { type: 'timer_fired' } }));
    await manager.addMessage(session.id, msg(0, 'needle assistant', { role: MessageRole.ASSISTANT }));
    await manager.addMessage(session.id, msg(0, 'needle human two', { author: 'local' }));

    const first = await manager.searchMessages(session.id, { query: 'needle', limit: 2 });
    expect(first).not.toBeNull();
    expect(first!.hits.map((hit) => hit.role)).toEqual(['user', 'assistant']);
    expect(first!.hits[0]!.snippet).toContain('needle human two');
    expect(first!.hasMore).toBe(true);
    expect(first!.nextBefore).toBe(first!.hits[1]!.seq);

    const second = await manager.searchMessages(session.id, {
      query: 'needle',
      limit: 2,
      before: first!.nextBefore!,
    });
    expect(second!.hits.map((hit) => hit.role)).toEqual(['user']);
    expect(second!.hits[0]!.snippet).toContain('needle human one');
    expect(second!.hasMore).toBe(false);
    expect(second!.nextBefore).toBeNull();
  });

  it('несуществующая сессия → null', async () => {
    expect(await manager.searchMessages('missing', { query: 'needle', limit: 5 })).toBeNull();
  });
});
