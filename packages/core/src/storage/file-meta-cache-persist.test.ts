/**
 * Персистентный файл-кэш метаданных сессий (`{dataDir}/cache/session-meta.json`).
 *
 * Мотивация: in-memory кэш (`file-meta-cache.test.ts`) убирает повторный разбор
 * истории, но не холодный старт — сразу после рестарта список снова разбирал
 * историю **всех** сессий (на стенде 173 сессии / 412 МБ → 4.0 с на первый
 * `sessions?limit=100`). Файл-кэш производный: свежесть держится тем же ключом
 * `mtimeNs`+`size`, поэтому устаревшая/битая запись просто перечитывается.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, unlink, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from './file-store.js';
import type { Session } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart } from '@itphx/synth-shared';

/**
 * Счётчик реальных чтений файлов: `readFile` оборачивается, базой остаётся
 * настоящая реализация (тот же приём, что в `file-meta-cache.test.ts`).
 * Кэш-файл тоже читается через `readFile` — поэтому счётчик сравнивается по
 * вызывам на документы сессий (`sessions/`), а не по общему числу.
 */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

/** Сколько раз читались **документы сессий** (пути внутри `sessions/`). */
function sessionReadCalls(): number {
  return vi
    .mocked(readFile)
    .mock.calls.filter((call) => String(call[0]).includes('/sessions/')).length;
}

/** Сколько раз читался файл-кэш меты. */
function cacheReadCalls(path: string): number {
  return vi.mocked(readFile).mock.calls.filter((call) => String(call[0]) === path).length;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'persist-base',
    title: 'Persist cache',
    sessionOrigin: 'user',
    userId: 'user-1',
    projectId: 'proj-1',
    messages: [],
    pendingMessages: [],
    status: {},
    settings: {
      temperature: 0.7,
      maxTokens: 4096,
      debugEnabled: true,
      streamEnabled: true,
      contextOptimization: 'none' as const,
      slidingWindowMode: 'messages' as const,
      slidingWindowMessageLimit: 10,
      slidingWindowTokenThreshold: 80,
      summarizationEnabled: false,
      summarizationTriggerMode: 'messages' as const,
      summarizeAfterN: 10,
      summarizeTokenThreshold: 50,
      summarizationHeadMessages: 2,
      summarizationTailMessages: 3,
      summarizationKeepTokens: 5000,
      compactionKeepTokens: 15000,
      compactionTokenThreshold: 85,
      showInterview: true,
      websocketEnabled: true,
      routingEnabled: false,
      routingStrategy: 'auto',
      routingContent: {
        coding: { provider: '', model: '' },
        chat: { provider: '', model: '' },
        research: { provider: '', model: '' },
      },
      routingEscalation: {
        enabled: false,
        fallbackProvider: '',
        fallbackModel: '',
        checks: [],
        minLength: 10,
      },
      routingCost: { enabled: false, cheapProvider: '', cheapModel: '', maxCheapTokens: 500 },
      subagentRouting: { enabled: false },
      microFirst: false,
      microConfidenceThreshold: 0.8,
      embeddingEnabled: false,
    },
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  };
}

function makeMessage(content: string, seq: number) {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq,
    origin: 'local' as const,
    parts: [makeTextPart(content)],
    content,
    createdAt: new Date().toISOString(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

const sessionPath = (dataDir: string, id: string): string =>
  join(dataDir, 'sessions', `${id}.json`);

const defaultCachePath = (dataDir: string): string =>
  join(dataDir, 'cache', 'session-meta.json');

/** Содержимое файла-кэша (как он лежит на диске). */
interface CacheFileShape {
  version: number;
  entries: { id: string; mtimeNs: string; size: string; meta: Session }[];
}

async function readCacheFile(path: string): Promise<CacheFileShape> {
  return JSON.parse(await readFile(path, 'utf-8')) as CacheFileShape;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Id записей in-memory кэша меты (проверка вычистки мёртвых записей). */
function cacheIds(store: FileStore): string[] {
  const internal = store as unknown as { _metaCache: Map<string, unknown> };
  return [...internal._metaCache.keys()].sort();
}

describe('FileStore — персистентный кэш метаданных сессии', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-meta-cache-persist-'));
    vi.mocked(readFile).mockClear();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('холодный старт второго экземпляра не читает документы сессий (кэш из файла)', async () => {
    const writer = new FileStore({ dataDir: tmpDir });
    for (const id of ['cold-1', 'cold-2', 'cold-3']) {
      await writer.save(
        makeSession({ id, title: `Сессия ${id}`, messages: [makeMessage(`история ${id}`, 1)] }),
      );
    }
    // Первый экземпляр читает мету (парсит документы) и сохраняет файл-кэш.
    expect((await writer.listLight()).map((s) => s.id).sort()).toEqual([
      'cold-1',
      'cold-2',
      'cold-3',
    ]);
    await writer.flushMetaCache();
    expect(existsSync(defaultCachePath(tmpDir))).toBe(true);

    // «После рестарта»: новый экземпляр на том же dataDir — мета из файла.
    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    const list = await reader.listLight();
    expect(list.map((s) => s.id).sort()).toEqual(['cold-1', 'cold-2', 'cold-3']);
    expect(list[0]!.messages).toEqual([]);
    // Ни один документ сессии не разобран: данные взяты из файла-кэша + `stat`.
    expect(sessionReadCalls()).toBe(0);

    // Файл читался один раз (ленивая загрузка при первом обращении к кэшу).
    expect(cacheReadCalls(defaultCachePath(tmpDir))).toBe(1);

    // Формат: версия + записи с bigint-строками и метой **без истории**.
    const file = await readCacheFile(defaultCachePath(tmpDir));
    expect(file.version).toBe(1);
    expect(file.entries.map((e) => e.id).sort()).toEqual(['cold-1', 'cold-2', 'cold-3']);
    for (const entry of file.entries) {
      expect(typeof entry.mtimeNs).toBe('string');
      expect(typeof entry.size).toBe('string');
      expect(entry.mtimeNs).toMatch(/^\d+$/);
      expect(entry.size).toMatch(/^\d+$/);
      expect(entry.meta.id).toBe(entry.id);
      expect(entry.meta.messages).toEqual([]);
      expect(entry.meta.checkpoints).toEqual([]);
    }
  });

  it('устаревшая запись файла: сессия перечитывается с диска и кэш обновляется', async () => {
    const writer = new FileStore({ dataDir: tmpDir });
    await writer.save(
      makeSession({ id: 'stale', title: 'До правки', messages: [makeMessage('старое', 1)] }),
    );
    await writer.listLight();
    await writer.flushMetaCache();

    // Портим ключ свежести «снаружи» (кэш-файл — производный, доверия нет).
    const cachePath = defaultCachePath(tmpDir);
    const file = await readCacheFile(cachePath);
    file.entries = file.entries.map((entry) => ({ ...entry, mtimeNs: '1', size: '1' }));
    await writeFile(cachePath, JSON.stringify(file, null, 2), 'utf-8');

    // Файл сессии правится мимо FileStore (другой процесс/стенд).
    await writeFile(
      sessionPath(tmpDir, 'stale'),
      JSON.stringify({
        id: 'stale',
        title: 'После правки извне',
        messages: [
          {
            id: 'm-1',
            role: 'user',
            seq: 1,
            content: 'новое',
            parts: [makeTextPart('новое')],
            created_at: new Date().toISOString(),
          },
        ],
        pending_messages: [],
        status: {},
        settings: makeSession().settings,
        created_at: makeSession().createdAt,
        updated_at: makeSession().updatedAt,
      }),
      'utf-8',
    );

    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    const list = await reader.listLight();
    expect(list.map((s) => s.title)).toEqual(['После правки извне']);
    // Запись файла-кэша не поверили — документ прочитан.
    expect(sessionReadCalls()).toBe(1);

    // Кэш перезаписан свежим ключом: следующий экземпляр снова без чтения.
    await reader.flushMetaCache();
    const refreshed = await readCacheFile(cachePath);
    expect(refreshed.entries).toHaveLength(1);
    expect(refreshed.entries[0]!.mtimeNs).not.toBe('1');

    const third = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    expect((await third.listLight()).map((s) => s.title)).toEqual(['После правки извне']);
    expect(sessionReadCalls()).toBe(0);
  });

  it.each([
    ['битый JSON', '{ не json'],
    ['чужая version', JSON.stringify({ version: 99, entries: [] })],
    ['entries не массив', JSON.stringify({ version: 1, entries: { id: 'x' } })],
    ['мусор вместо записи', JSON.stringify({ version: 1, entries: [null, 42, { id: 'x' }] })],
  ])('невалидный файл-кэш (%s) → пустой кэш, listLight работает', async (_label, content) => {
    const writer = new FileStore({ dataDir: tmpDir });
    await writer.save(
      makeSession({ id: 'bad-cache', title: 'Живая', messages: [makeMessage('история', 1)] }),
    );
    // Кладим «испорченный» файл-кэш руками (до первого чтения экземпляра).
    const cachePath = defaultCachePath(tmpDir);
    await mkdir(join(tmpDir, 'cache'), { recursive: true });
    await writeFile(cachePath, content, 'utf-8');

    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    const list = await reader.listLight();
    expect(list.map((s) => s.id)).toEqual(['bad-cache']);
    expect(list[0]!.title).toBe('Живая');
    // Кэша нет — мета собрана с диска.
    expect(sessionReadCalls()).toBe(1);
  });

  it('metaCacheFile: "" выключает персистентность (файл не пишется и не читается)', async () => {
    const store = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });
    await store.save(
      makeSession({ id: 'mem-only', title: 'Только память', messages: [makeMessage('и', 1)] }),
    );
    expect((await store.listLight()).map((s) => s.id)).toEqual(['mem-only']);
    await store.flushMetaCache();
    // Дебаунс тоже не должен ничего создать.
    await sleep(50);
    expect(existsSync(defaultCachePath(tmpDir))).toBe(false);
    expect(
      vi.mocked(readFile).mock.calls.some((call) => String(call[0]).includes('/cache/')),
    ).toBe(false);
  });

  it('delete сессии убирает запись из файла-кэша', async () => {
    const store = new FileStore({ dataDir: tmpDir });
    await store.save(makeSession({ id: 'keep' }));
    await store.save(makeSession({ id: 'drop' }));
    expect((await store.listLight()).map((s) => s.id).sort()).toEqual(['drop', 'keep']);
    await store.flushMetaCache();
    expect((await readCacheFile(defaultCachePath(tmpDir))).entries.map((e) => e.id).sort()).toEqual([
      'drop',
      'keep',
    ]);

    await store.delete('drop');
    await store.flushMetaCache();
    const file = await readCacheFile(defaultCachePath(tmpDir));
    expect(file.entries.map((e) => e.id)).toEqual(['keep']);

    // Новый экземпляр видит только живую сессию (и читает только её документ).
    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    expect((await reader.listLight()).map((s) => s.id)).toEqual(['keep']);
    expect(sessionReadCalls()).toBe(0);
  });

  it('listLight снимает записи кэша, чьих файлов больше нет (внешнее удаление)', async () => {
    const store = new FileStore({ dataDir: tmpDir });
    await store.save(makeSession({ id: 'alive', title: 'Живая' }));
    await store.save(makeSession({ id: 'gone', title: 'Удалённая извне' }));
    expect((await store.listLight()).map((s) => s.id).sort()).toEqual(['alive', 'gone']);
    expect(cacheIds(store)).toEqual(['alive', 'gone']);
    await store.flushMetaCache();
    const cachePath = defaultCachePath(tmpDir);
    expect((await readCacheFile(cachePath)).entries.map((e) => e.id).sort()).toEqual([
      'alive',
      'gone',
    ]);

    // Сессию удалил **другой** процесс/экземпляр — мимо `FileStore` (файла нет).
    await unlink(sessionPath(tmpDir, 'gone'));

    expect((await store.listLight()).map((s) => s.id)).toEqual(['alive']);
    // Мёртвая запись снята при сборе списка (а не занимает бюджет до вытеснения)…
    expect(cacheIds(store)).toEqual(['alive']);
    // …и не попадает в файл-кэш.
    await store.flushMetaCache();
    expect((await readCacheFile(cachePath)).entries.map((e) => e.id)).toEqual(['alive']);
  });

  it('запись файла дебаунсится: мутация не пишет сразу, flushMetaCache пишет', async () => {
    const first = new FileStore({ dataDir: tmpDir });
    await first.save(makeSession({ id: 'debounce', title: 'До' }));
    // Кэш читали → файл-кэш считается существующим источником для записи.
    await first.listLight();
    await first.flushMetaCache();
    const cachePath = defaultCachePath(tmpDir);
    const before = await readCacheFile(cachePath);
    expect(before.entries[0]!.meta.title).toBe('До');

    const store = new FileStore({ dataDir: tmpDir });
    await store.listLight(); // ленивая загрузка файла-кэша
    await store.mutateMeta('debounce', (meta) => {
      meta.title = 'После';
    });
    // Дебаунс ~1 с: сразу после мутации файл не тронут.
    expect((await readCacheFile(cachePath)).entries[0]!.meta.title).toBe('До');

    await store.flushMetaCache();
    expect((await readCacheFile(cachePath)).entries[0]!.meta.title).toBe('После');
  });

  it('flushMetaCache пишет и без предварительного чтения (записи write-through)', async () => {
    const store = new FileStore({ dataDir: tmpDir });
    await store.save(
      makeSession({ id: 'no-read', title: 'Только запись', messages: [makeMessage('и', 1)] }),
    );
    // Дебаунс сам файл не создаёт (кэш в процессе не читали)…
    await sleep(20);
    expect(existsSync(defaultCachePath(tmpDir))).toBe(false);
    // …а явный flush — сохраняет то, что уже в кэше (write-through шва записи).
    await store.flushMetaCache();
    expect(existsSync(defaultCachePath(tmpDir))).toBe(true);

    // Следующий процесс читает сессию без разбора документа.
    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
    const list = await reader.listLight();
    expect(list.map((s) => s.title)).toEqual(['Только запись']);
    expect(sessionReadCalls()).toBe(0);
  });

  it('явный metaCacheFile пишется по указанному пути (каталог создаётся)', async () => {
    const customPath = join(tmpDir, 'custom', 'nested', 'meta.json');
    const store = new FileStore({ dataDir: tmpDir, metaCacheFile: customPath });
    await store.save(makeSession({ id: 'custom-path', messages: [makeMessage('и', 1)] }));
    await store.listLight();
    await store.flushMetaCache();
    expect(existsSync(customPath)).toBe(true);
    expect(existsSync(defaultCachePath(tmpDir))).toBe(false);
    expect((await readCacheFile(customPath)).entries.map((e) => e.id)).toEqual(['custom-path']);
  });
});
