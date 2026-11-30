/**
 * Write-through кэша меты против **чужого писателя** (второй процесс/экземпляр
 * `FileStore` на том же каталоге данных — например `synth`-команда при
 * работающем инстансе).
 *
 * Дефект, который здесь закреплён тестом: метка свежести (`mtimeNs`+`size`)
 * снималась `stat`-ом **итогового** файла после `atomicWrite`. Между своим
 * `rename` и этим `stat` есть точка `await` — если в неё влезал другой писатель,
 * кэш получал метку **чужого** файла вместе со **своей** метой. Ключ свежести
 * выглядел валидным, и экземпляр отдавал устаревшую мету, пока файл не менялся
 * снова. Правильная метка — `stat` **временного** файла до `rename` (`rename`
 * сохраняет inode) плюс проверка записанного файла после `rename`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from './file-store.js';
import type { Session } from '@itphx/synth-shared';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'race-base',
    title: 'Race base',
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

const sessionPath = (dataDir: string, id: string): string =>
  join(dataDir, 'sessions', `${id}.json`);

/**
 * Заголовок, который **реально лежит в файле** — источник истины. Читается
 * отдельно от `FileStore`, чтобы сравнение не зависело от его кэша.
 */
async function diskTitle(dataDir: string, id: string): Promise<string> {
  const raw = await readFile(sessionPath(dataDir, id), 'utf-8');
  return (JSON.parse(raw) as { title: string }).title;
}

/** Запись in-memory кэша меты (точечная проверка метки). */
function cacheEntry(
  store: FileStore,
  id: string,
): { mtimeNs: bigint; size: bigint } | undefined {
  const internal = store as unknown as {
    _metaCache: Map<string, { mtimeNs: bigint; size: bigint }>;
  };
  return internal._metaCache.get(id);
}

/**
 * Шов «между `rename` и проверкой записанного файла»: `_statSession` итогового
 * файла вызывается в `_writeSession` уже после записи, поэтому подмена метода
 * позволяет **детерминированно** пустить туда чужого писателя — без гонок по
 * таймингу.
 */
interface StatSessionSeam {
  _statSession: (sessionId: string) => Promise<{ mtimeNs: bigint; size: bigint } | null>;
}

describe('FileStore — write-through кэша меты и чужой писатель', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-meta-race-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('два экземпляра пишут параллельно 20 раз: кэш любого из них не расходится с диском', async () => {
    const a = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });
    const b = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });
    await a.save(makeSession({ id: 'race', title: 'старт' }));

    for (let i = 0; i < 20; i += 1) {
      // Заголовки **разной длины** на каждой итерации: `mtimeNs` на многих ФС
      // имеет гранулярность ~1 мс, поэтому расхождение по `size` — это то, что
      // делает подмену «чужой меткой» различимой и без наносекунд.
      await Promise.all([
        a.mutateMeta('race', (meta) => {
          meta.title = `A-${i}-${'a'.repeat(i)}`;
        }),
        b.mutateMeta('race', (meta) => {
          meta.title = `B-${i}-${'b'.repeat(20 + i)}`;
        }),
      ]);

      const onDisk = await diskTitle(tmpDir, 'race');
      // Кэш-промах (перечитывание с диска) допустим, расхождение «кэш ≠ диск» — нет.
      expect((await a.loadMeta('race'))?.title).toBe(onDisk);
      expect((await b.loadMeta('race'))?.title).toBe(onDisk);
      expect((await a.listLight())[0]!.title).toBe(onDisk);
      expect((await b.listLight())[0]!.title).toBe(onDisk);
    }
  });

  it('чужой писатель в окне между rename и проверкой: в кэш не попадает его метка', async () => {
    const a = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });
    const b = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });
    await a.save(makeSession({ id: 'race', title: 'старт' }));

    const seam = a as unknown as StatSessionSeam;
    const original = seam._statSession.bind(a) as StatSessionSeam['_statSession'];
    /** Чужой заголовок другой (большей) длины — размер файла заведомо иной. */
    const foreignTitle = 'чужой писатель перезаписал файл в окне rename→stat';
    let injected = false;
    seam._statSession = async (sessionId: string) => {
      if (!injected) {
        injected = true;
        // Своя запись `a` уже на диске (rename прошёл) — и ровно здесь её
        // перезаписывает другой экземпляр.
        await b.mutateMeta(sessionId, (meta) => {
          meta.title = foreignTitle;
        });
      }
      return original(sessionId);
    };

    await a.mutateMeta('race', (meta) => {
      meta.title = 'A';
    });

    expect(injected).toBe(true);
    const onDisk = await diskTitle(tmpDir, 'race');
    expect(onDisk).toBe(foreignTitle);
    // Ключевая проверка: экземпляр `a` обязан увидеть мету с диска, а не свою
    // запись, «подписанную» меткой чужого файла.
    expect((await a.loadMeta('race'))?.title).toBe(onDisk);
    expect((await a.listLight())[0]!.title).toBe(onDisk);
  });

  it('метка в кэше = файл на диске (size в байтах, mtimeNs из stat)', async () => {
    const store = new FileStore({ dataDir: tmpDir, metaCacheFile: '' });

    await store.save(makeSession({ id: 'label', title: 'Метка после save' }));
    const rawAfterSave = await readFile(sessionPath(tmpDir, 'label'), 'utf-8');
    const infoAfterSave = await stat(sessionPath(tmpDir, 'label'), { bigint: true });
    const entryAfterSave = cacheEntry(store, 'label');
    expect(entryAfterSave).toBeDefined();
    expect(entryAfterSave!.size).toBe(BigInt(Buffer.byteLength(rawAfterSave, 'utf-8')));
    expect(entryAfterSave!.size).toBe(infoAfterSave.size);
    expect(entryAfterSave!.mtimeNs).toBe(infoAfterSave.mtimeNs);

    // Мутация другой длины (размер файла меняется) — метка обязана обновиться.
    await store.mutateMeta('label', (meta) => {
      meta.title = 'Метка после mutateMeta — заголовок другой длины';
    });
    const rawAfterMutate = await readFile(sessionPath(tmpDir, 'label'), 'utf-8');
    const infoAfterMutate = await stat(sessionPath(tmpDir, 'label'), { bigint: true });
    const entryAfterMutate = cacheEntry(store, 'label');
    expect(entryAfterMutate!.size).toBe(BigInt(Buffer.byteLength(rawAfterMutate, 'utf-8')));
    expect(entryAfterMutate!.size).toBe(infoAfterMutate.size);
    expect(entryAfterMutate!.mtimeNs).toBe(infoAfterMutate.mtimeNs);
    expect(entryAfterMutate!.size).not.toBe(entryAfterSave!.size);
  });
});
