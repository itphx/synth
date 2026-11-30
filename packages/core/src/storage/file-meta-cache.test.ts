/**
 * Кэш метаданных сессии в файловом хранилище (ADR-096/ADR-148).
 *
 * Мотивация: документ сессии — один JSON-файл с историей внутри, поэтому каждое
 * чтение меты (`loadMeta`/`loadLight`/`loadExtras`/`listLight`) разбирало историю
 * **всех** сессий: на стенде 173 сессии / 412 МБ давали 4.4 с на список при
 * 787 КБ полезной меты. Кэш живёт внутри файловой реализации (порт не меняется),
 * а свежесть держится на `mtimeNs`+`size` файла — источника истины.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { FileStore } from './file-store.js';
import type { Session } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart } from '@itphx/synth-shared';

/**
 * Счётчик реальных чтений **документов сессий**: `readFile` оборачивается,
 * базой остаётся настоящая реализация (`file-mutex-race.test.ts` — тот же приём
 * для `stat`).
 *
 * Считаются только пути внутри `sessions/`: с персистентным кэшем меты
 * (`file-meta-cache-persist.test.ts`) первое обращение к кэшу читает ещё и
 * `{dataDir}/cache/session-meta.json` — это не разбор истории, а загрузка кэша.
 */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

function readCalls(): number {
  return vi
    .mocked(readFile)
    .mock.calls.filter((call) => String(call[0]).includes('/sessions/')).length;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'meta-1',
    title: 'Meta cache',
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

/** Внутреннее состояние кэша (проверка бюджета/инвалидации). */
function cacheState(store: FileStore): { size: number; bytes: number } {
  const internal = store as unknown as {
    _metaCache: Map<string, unknown>;
    _metaCacheBytes: number;
  };
  return { size: internal._metaCache.size, bytes: internal._metaCacheBytes };
}

const sessionPath = (dataDir: string, id: string): string =>
  join(dataDir, 'sessions', `${id}.json`);

describe('FileStore — кэш метаданных сессии', () => {
  let tmpDir: string;
  let store: FileStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-meta-cache-'));
    store = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('loadMeta/loadLight/loadExtras/listLight читают файл один раз', async () => {
    const session = makeSession({
      id: 'read-once',
      messages: [makeMessage('первое', 1), makeMessage('второе', 2)],
    });
    await store.save(session);
    // Свежий экземпляр: пустой кэш — первое чтение идёт с диска (у `store`
    // запись уже прогрела кэш write-through’ом из `_writeSession`).
    const reader = new FileStore({ dataDir: tmpDir });
    vi.mocked(readFile).mockClear();

    const meta = await reader.loadMeta('read-once');
    expect(meta?.id).toBe('read-once');
    expect(meta?.messages).toEqual([]);
    expect(readCalls()).toBe(1);

    // Дальше — только `stat` + проекция из кэша: файл не читается.
    const light = await reader.loadLight('read-once');
    expect(light?.messages).toEqual([]);
    expect(light?.pendingMessages).toEqual([]);

    const extras = await reader.loadExtras('read-once');
    expect(extras).toEqual({ references: [], stickyNotes: [] });

    const list = await reader.listLight();
    expect(list.map((s) => s.id)).toEqual(['read-once']);
    expect(list[0]!.messages).toEqual([]);

    expect(readCalls()).toBe(1);
  });

  it('внешняя правка файла (другой процесс) видна следующему чтению', async () => {
    await store.save(makeSession({ id: 'external', title: 'До правки' }));
    expect((await store.loadMeta('external'))?.title).toBe('До правки');

    // Правим файл «снаружи» — мимо FileStore. Размер и содержимое меняются,
    // значит `mtimeNs`+`size` не совпадут и запись кэша будет снята.
    const external = makeSession({
      id: 'external',
      title: 'После правки извне',
      messages: [makeMessage('внешнее сообщение', 1)],
    });
    await writeFile(
      sessionPath(tmpDir, 'external'),
      JSON.stringify({
        id: external.id,
        title: external.title,
        messages: external.messages.map((m) => ({
          id: m.id,
          role: m.role,
          seq: m.seq,
          content: m.content,
          parts: m.parts,
          created_at: m.createdAt,
        })),
        pending_messages: [],
        status: {},
        settings: external.settings,
        created_at: external.createdAt,
        updated_at: external.updatedAt,
      }),
      'utf-8',
    );

    expect((await store.loadMeta('external'))?.title).toBe('После правки извне');
    expect((await store.listLight()).map((s) => s.title)).toEqual(['После правки извне']);
  });

  it('своя мутация видна сразу (write-through шва записи)', async () => {
    const session = makeSession({
      id: 'own-write',
      title: 'Старый',
      messages: [makeMessage('история', 1)],
    });
    await store.save(session);
    // Прогреваем кэш.
    expect((await store.listLight())[0]!.title).toBe('Старый');

    await store.mutateMeta('own-write', (meta) => {
      meta.title = 'Новый';
    });
    expect((await store.listLight())[0]!.title).toBe('Новый');

    await store.appendMessage('own-write', {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('дозапись')],
      content: 'дозапись',
      createdAt: new Date().toISOString(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    // Мета после дозаписи — ровно то, что на диске (сверка со свежим чтением).
    const cached = await store.loadMeta('own-write');
    const fresh = await new FileStore({ dataDir: tmpDir }).loadMeta('own-write');
    expect(cached?.updatedAt).toBe(fresh?.updatedAt);
    expect(cached?.messages).toEqual([]);
  });

  it('delete снимает запись кэша и обнуляет бюджет', async () => {
    await store.save(makeSession({ id: 'to-delete' }));
    await store.loadMeta('to-delete');
    expect(cacheState(store).size).toBe(1);
    expect(cacheState(store).bytes).toBeGreaterThan(0);

    await store.delete('to-delete');
    expect(cacheState(store)).toEqual({ size: 0, bytes: 0 });
    expect(await store.loadMeta('to-delete')).toBeNull();
  });

  it('бюджет кэша: записи не накапливаются сверх metaCacheBytes', async () => {
    const budget = 1024;
    const small = new FileStore({ dataDir: tmpDir, metaCacheBytes: budget });
    // Мета каждой сессии заметно больше половины бюджета → в кэш влезает одна.
    const filler = 'x'.repeat(900);
    for (const id of ['budget-1', 'budget-2', 'budget-3']) {
      await small.save(makeSession({ id, title: filler + id }));
    }
    vi.mocked(readFile).mockClear();

    await small.listLight();
    const state = cacheState(small);
    expect(state.size).toBeLessThanOrEqual(1);
    expect(state.bytes).toBeLessThanOrEqual(budget);

    // Вытесненная запись читается повторно (кэш не растёт «вширь»).
    await small.listLight();
    expect(readCalls()).toBeGreaterThan(3);
    expect(cacheState(small).bytes).toBeLessThanOrEqual(budget);
  });

  it('listLight({ search }) находит сессию по тексту сообщения (делегирование в list)', async () => {
    await store.save(
      makeSession({
        id: 'searchable',
        title: 'Без маркера',
        messages: [makeMessage('уникум-маркер в истории', 1)],
      }),
    );
    await store.save(makeSession({ id: 'other', title: 'Другая' }));
    const listSpy = vi.spyOn(store, 'list');

    const found = await store.listLight({ search: 'уникум-маркер' });
    expect(found.map((s) => s.id)).toEqual(['searchable']);
    // История в мете отсутствует — поиск по содержимому делегируется `list`.
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(found[0]!.messages).toEqual([]);

    expect((await store.listLight({ search: 'нет-такого' }))).toEqual([]);
  });
});
