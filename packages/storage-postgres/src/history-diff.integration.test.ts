/**
 * ADR-148 (этап 1): **диффная** запись истории сессии в PostgreSQL.
 *
 * Проверяется главное обещание решения: мутация одной записи в истории из
 * тысяч не переписывает остальные. Единственный надёжный способ это увидеть —
 * физический: сравнение `xmin`/`ctid` строк `messages` до и после мутации
 * (`UPDATE` всегда создаёт новую версию кортежа, `INSERT` — новую строку).
 * Никакой другой бэкенд/прослойка этого не покажет, поэтому тест живёт в
 * драйвере, а не в контрактном suite.
 *
 * Гейт по env `SYNTH_TEST_POSTGRES_DSN` (как у соседних файлов): без него весь
 * файл — `describe.skip` (герметичный прогон без БД). Изоляция — уникальная
 * схема на тест (`synth_test_<random>`) + `DROP SCHEMA … CASCADE`.
 *
 * Здесь же — **замер**: время мутации одной записи на истории 3000 сообщений
 * против эмуляции прежнего пути (`load` полного документа + `save` = полная
 * замена истории). Цифры печатаются в вывод теста.
 */

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageRole, type Session } from '@itphx/synth-shared';
import { createPostgresConnection, type PostgresConnection } from './pool.js';
import { createPostgresStorage } from './postgres-storage.js';
import type { StorageContext } from '@itphx/synth-core';

const DSN = process.env.SYNTH_TEST_POSTGRES_DSN;
const describePg = DSN ? describe : describe.skip;

const DATA_DIR = join(tmpdir(), 'synth-pg-history-diff');

/** Длина истории для «дорогих» проверок (реальный инцидент — 3829 сообщений). */
const HISTORY_SIZE = 3000;

function uniqueSchema(): string {
  return `synth_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/** Минимальная сессия (поля, которые читает/пишет драйвер). */
function makeSession(id: string, messageCount: number): Session {
  const now = new Date().toISOString();
  return {
    id,
    title: 'история',
    sessionOrigin: 'user',
    messages: Array.from({ length: messageCount }, (_item, index) => ({
      id: `msg-${index}`,
      role: index % 2 === 0 ? MessageRole.USER : MessageRole.ASSISTANT,
      seq: index + 1,
      ord: index + 1,
      origin: 'local',
      parts: [{ id: `part-${index}`, type: 'text', data: `сообщение ${index}` }],
      content: `сообщение ${index}`,
      createdAt: now,
      disabled: false,
      pinned: false,
      hidden: false,
    })),
    pendingMessages: [],
    status: {},
    settings: {},
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    createdAt: now,
    updatedAt: now,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  } as unknown as Session;
}

/** Физический снимок истории: `message_uid` → версия кортежа (`xmin`) и позиция. */
interface RowVersion {
  uid: string;
  seq: number;
  xmin: string;
  ctid: string;
}

describePg('PG-драйвер: диффная запись истории (ADR-148 этап 1)', () => {
  let schema: string;
  let conn: PostgresConnection;
  let ctx: StorageContext;

  beforeEach(async () => {
    schema = uniqueSchema();
    conn = createPostgresConnection({ connectionString: DSN, schema });
    ctx = await createPostgresStorage({ dataDir: DATA_DIR, connectionString: DSN, schema });
  });

  afterEach(async () => {
    await ctx.close?.();
    await conn.dropSchema(schema);
  });

  /** Снимок версий строк истории (порядок — по `seq`). */
  async function snapshot(sessionId: string): Promise<RowVersion[]> {
    const rows = await conn.query<{ message_uid: string; seq: number; xmin: string; ctid: string }>(
      'SELECT message_uid::text AS message_uid, seq, xmin::text AS xmin, ctid::text AS ctid '
        + 'FROM messages WHERE session_id = $1 ORDER BY seq',
      [sessionId],
    );
    return rows.map((row) => ({
      uid: row.message_uid,
      seq: Number(row.seq),
      xmin: row.xmin,
      ctid: row.ctid,
    }));
  }

  /** Uid строк, которые физически переписаны (новая версия кортежа). */
  function rewritten(before: RowVersion[], after: RowVersion[]): string[] {
    const previous = new Map(before.map((row) => [row.uid, row]));
    return after
      .filter((row) => {
        const old = previous.get(row.uid);
        return old !== undefined && (old.xmin !== row.xmin || old.ctid !== row.ctid);
      })
      .map((row) => row.uid);
  }

  it('мутация одного сообщения из 3000 переписывает ровно одну строку', async () => {
    const sessionId = `diff-one-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, HISTORY_SIZE));
    const before = await snapshot(sessionId);
    expect(before).toHaveLength(HISTORY_SIZE);

    const result = await ctx.sessions.mutateHistory(sessionId, (session) => {
      const target = session.messages[42]!;
      target.content = 'правка';
      target.parts = [{ id: 'part-42', type: 'text', data: 'правка' }];
    });
    expect(result).toEqual({ ok: true, value: undefined });

    const after = await snapshot(sessionId);
    // Набор строк и позиции те же — ничего не удалено и не вставлено.
    expect(after.map((row) => row.uid)).toEqual(before.map((row) => row.uid));
    expect(after.map((row) => row.seq)).toEqual(before.map((row) => row.seq));
    // Переписана ровно одна строка — та, которую тронул мутатор.
    expect(rewritten(before, after)).toEqual([before[42]!.uid]);

    const loaded = await ctx.sessions.load(sessionId);
    expect(loaded!.messages[42]!.content).toBe('правка');
    expect(loaded!.messages[41]!.content).toBe('сообщение 41');
    expect(loaded!.messages).toHaveLength(HISTORY_SIZE);
  });

  it('мутация без изменений не пишет ни одной строки истории', async () => {
    const sessionId = `diff-noop-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, 200));
    const before = await snapshot(sessionId);

    // Мутатор ничего не меняет в истории (только метаданные сессии).
    await ctx.sessions.mutateHistory(sessionId, (session) => {
      session.title = 'переименована';
    });

    const after = await snapshot(sessionId);
    expect(rewritten(before, after)).toEqual([]);

    const loaded = await ctx.sessions.load(sessionId);
    expect(loaded!.title).toBe('переименована');
  });

  it('вставка в середину: соседи до точки вставки не переписываются, история корректна', async () => {
    const sessionId = `diff-insert-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, 300));
    const before = await snapshot(sessionId);

    const result = await ctx.sessions.mutateHistory(sessionId, (session) => {
      // `seq`/`ord` назначает порт: позиция — позиционная, `ord` — монотонный.
      session.messages.splice(100, 0, {
        id: 'inserted',
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts: [{ id: 'inserted-part', type: 'text', data: 'вставка' }],
        content: 'вставка',
        createdAt: new Date().toISOString(),
        disabled: false,
        pinned: false,
        hidden: false,
      });
      return session.messages.length;
    });
    expect(result).toEqual({ ok: true, value: 301 });

    const after = await snapshot(sessionId);
    expect(after).toHaveLength(301);
    // Позиции остались позиционными `1..n`.
    expect(after.map((row) => row.seq)).toEqual(
      Array.from({ length: 301 }, (_item, index) => index + 1),
    );
    // Строки до точки вставки не тронуты вовсе.
    expect(rewritten(before, after)).not.toContain(before[99]!.uid);

    const loaded = await ctx.sessions.load(sessionId);
    expect(loaded!.messages[100]!.id).toBe('inserted');
    expect(loaded!.messages[99]!.content).toBe('сообщение 99');
    expect(loaded!.messages[101]!.content).toBe('сообщение 100');
    expect(loaded!.messages).toHaveLength(301);
    // Ранее выданный `ord` не перенумерован, вставка получила следующий.
    expect(loaded!.messages[100]!.ord).toBe(301);
    expect(loaded!.messages[99]!.ord).toBe(100);
  });

  it('удаление из середины: удаляется одна строка, остальные не переписываются', async () => {
    const sessionId = `diff-remove-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, 300));
    const before = await snapshot(sessionId);

    await ctx.sessions.mutateHistory(sessionId, (session) => {
      session.messages.splice(50, 1);
    });

    const loaded = await ctx.sessions.load(sessionId);
    expect(loaded!.messages).toHaveLength(299);
    expect(loaded!.messages[49]!.content).toBe('сообщение 49');
    expect(loaded!.messages[50]!.content).toBe('сообщение 51');

    const after = await snapshot(sessionId);
    // Удалённой строки нет; строки до неё не переписаны.
    expect(after.map((row) => row.uid)).not.toContain(before[50]!.uid);
    expect(rewritten(before, after)).not.toContain(before[10]!.uid);
  });

  it('укорочение истории: хвост удаляется, оставшиеся строки не переписываются', async () => {
    const sessionId = `diff-truncate-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, 1000));
    const before = await snapshot(sessionId);

    await ctx.sessions.mutateHistory(sessionId, (session) => {
      session.messages = session.messages.slice(0, 500);
    });

    const after = await snapshot(sessionId);
    expect(after).toHaveLength(500);
    // Оставшиеся строки — те же версии кортежей (никакой перезаписи).
    expect(after.map((row) => row.uid)).toEqual(before.slice(0, 500).map((row) => row.uid));
    expect(rewritten(before, after)).toEqual([]);
  });

  it('замер: мутация одной записи на истории из 3000 сообщений против полной замены', async () => {
    const sessionId = `diff-timing-${randomUUID()}`;
    await ctx.sessions.save(makeSession(sessionId, HISTORY_SIZE));

    const measure = async (label: string, run: () => Promise<void>): Promise<number> => {
      // Прогрев (пул соединений/планы) не входит в замер.
      await run();
      const startedAt = performance.now();
      await run();
      const elapsed = performance.now() - startedAt;
      console.log(`[adr-148] ${label}: ${elapsed.toFixed(1)} мс (история ${HISTORY_SIZE})`);
      return elapsed;
    };

    // Прежний путь = чтение полного документа + полная замена истории
    // (`save`: `DELETE` всех строк + массовый `INSERT`).
    const full = await measure('полная замена (load+save)', async () => {
      const document = await ctx.sessions.load(sessionId);
      document!.updatedAt = new Date().toISOString();
      await ctx.sessions.save(document!);
    });

    // Новый путь: дифф — `UPDATE` одной строки (+ строка `sessions`).
    let revision = 0;
    const diff = await measure('дифф (mutateHistory одной записи)', async () => {
      revision += 1;
      await ctx.sessions.mutateHistory(sessionId, (session) => {
        const target = session.messages[7]!;
        target.content = `правка ${revision}`;
        target.parts = [{ id: 'part-7', type: 'text', data: `правка ${revision}` }];
      });
    });

    // Справка: сколько из времени диффа занимает обязательное чтение снимка
    // (baseline) — его убирает этап 2 (метаданные/страница вместо документа).
    await measure('только чтение документа (load)', async () => {
      await ctx.sessions.load(sessionId);
    });

    const loaded = await ctx.sessions.load(sessionId);
    expect(loaded!.messages[7]!.content).toBe(`правка ${revision}`);
    // Диффная запись должна быть заметно дешевле полной замены; на медленном
    // CI (или холодном пуле) допускаем паритет, но не деградацию.
    expect(diff).toBeLessThanOrEqual(full);
  }, 180000);
});
