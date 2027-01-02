/**
 * In-memory TTL-индекс обхода каталога для `GET /api/v2/fs/search`.
 *
 * Раньше каждый поиск делал полный рекурсивный обход (до 50 000 файлов).
 * Индекс держит результат полного обхода по ключу **абсолютного `base`**
 * (канонический workspace/worktree каталог): TTL (по умолчанию 30 с), LRU-эвикция
 * по числу записей и суммарному объёму путей, single-flight построения (параллельные
 * запросы по одной базе — один обход), инвалидация по проекту (событие `fs.changed`).
 *
 * Кэшируются **только полные сканы без ошибок**: при `truncated` (кап сканирования)
 * или `failed` (ошибка чтения каталога) результат возвращается вызывающему, но не
 * сохраняется.
 *
 * Экземпляр создаётся внутри `createFsSearchRoutes` (не модульный синглтон) —
 * тесты создают фабрику на тест и не видят чужого кэша.
 */

/** Результат обхода каталога (`collectFiles`). */
export interface FsScanResult {
  files: string[];
  truncated: boolean;
  /** Обход частично прерван ошибкой чтения каталога (такой результат не кэшируется). */
  failed?: boolean;
}

/** Настройки кэша поиска (опция фабрики `fsSearchCache`). */
export interface FsSearchCacheOptions {
  /** Время жизни записи, мс (по умолчанию 30 000). */
  ttlMs?: number;
  /** Максимум записей (по базам), по умолчанию 8. */
  maxEntries?: number;
  /** Максимум суммарного оценённого объёма путей, байт (по умолчанию 8 МиБ). */
  maxBytes?: number;
  /** Часы (мс) — инъектируются в тестах; по умолчанию `Date.now`. */
  now?: () => number;
}

/** Запись индекса по одной базе. */
export interface FsSearchIndexEntry {
  /** Относительные POSIX-пути файлов, отсортированы asc. */
  files: string[];
  truncated: boolean;
  fetchedAt: number;
  lastUsedAt: number;
  /** Проект, по которому строилась запись (`null` — плоский root/без проекта). */
  projectId: string | null;
  /** Оценённый объём путей (для `maxBytes`). */
  bytes: number;
}

export const DEFAULT_FS_SEARCH_CACHE_TTL_MS = 30_000;
export const DEFAULT_FS_SEARCH_CACHE_MAX_ENTRIES = 8;
export const DEFAULT_FS_SEARCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Оценка накладных расходов на путь (заголовок строки/элемента массива), байт. */
const ENTRY_OVERHEAD_BYTES = 40;

/** Компаратор путей asc (кодовые единицы UTF-16 — как в ранжировании поиска). */
export function compareFsPaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Отсортированная копия списка путей (asc). */
export function sortFsPaths(files: readonly string[]): string[] {
  return [...files].sort(compareFsPaths);
}

/** Оценка размера записи индекса: длины путей + накладные расходы. */
export function estimateEntryBytes(files: readonly string[]): number {
  let bytes = 0;
  for (const p of files) bytes += p.length + ENTRY_OVERHEAD_BYTES;
  return bytes;
}

/**
 * Кэш результатов полного обхода каталога (ключ — абсолютный `base`).
 */
export class FsSearchIndex {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  /** Записи в порядке LRU: первая — самая давно использованная. */
  private readonly entries = new Map<string, FsSearchIndexEntry>();
  /**
   * Эпоха (поколение) базы: инкремент при инвалидации/сбросе. Скан, начатый до
   * инвалидации, видит несовпадение эпохи и НЕ кэширует устаревший результат
   * (иначе список записывался бы с новым `fetchedAt` и жил до TTL).
   */
  private readonly epochs = new Map<string, number>();
  /** Single-flight: обходы в процессе по базе. */
  private readonly inflight = new Map<
    string,
    {
      projectId: string | null;
      promise: Promise<{ files: string[]; truncated: boolean }>;
    }
  >();
  private totalBytes = 0;

  constructor(opts: FsSearchCacheOptions = {}) {
    this.ttlMs =
      typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0
        ? opts.ttlMs
        : DEFAULT_FS_SEARCH_CACHE_TTL_MS;
    this.maxEntries =
      opts.maxEntries !== undefined && opts.maxEntries > 0
        ? Math.floor(opts.maxEntries)
        : DEFAULT_FS_SEARCH_CACHE_MAX_ENTRIES;
    this.maxBytes =
      opts.maxBytes !== undefined && opts.maxBytes > 0
        ? Math.floor(opts.maxBytes)
        : DEFAULT_FS_SEARCH_CACHE_MAX_BYTES;
    this.now = opts.now ?? Date.now;
  }

  /** Число записей кэша (для тестов/диагностики). */
  get size(): number {
    return this.entries.size;
  }

  /** Оценённый объём кэша, байт (для тестов/диагностики). */
  get bytes(): number {
    return this.totalBytes;
  }

  /**
   * Взять полный скан базы из кэша (в пределах TTL) либо выполнить `scan`.
   * Параллельные вызовы по одной базе разделяют один обход (single-flight).
   * `truncated`/`failed`-сканы не кэшируются.
   */
  async getOrScan(
    base: string,
    projectId: string | null,
    scan: () => Promise<FsScanResult>,
  ): Promise<{ files: string[]; truncated: boolean }> {
    const now = this.now();
    const hit = this.entries.get(base);
    if (hit) {
      if (now - hit.fetchedAt < this.ttlMs) {
        hit.lastUsedAt = now;
        // LRU: перенести запись в конец порядка.
        this.entries.delete(base);
        this.entries.set(base, hit);
        return { files: hit.files, truncated: hit.truncated };
      }
      this.drop(base);
    }

    const existing = this.inflight.get(base);
    if (existing) return await existing.promise;

    const epoch = this.epochOf(base);
    const flight = this.runScan(base, projectId, epoch, scan);
    const record = { projectId, promise: flight };
    this.inflight.set(base, record);
    void flight
      .finally(() => {
        if (this.inflight.get(base) === record) this.inflight.delete(base);
      })
      .catch(() => {});
    return await flight;
  }

  /** Полный сброс записей указанного проекта (`null` — записи без проекта/плоского root). */
  invalidateProject(projectId: string | null): void {
    const bases = new Set<string>();
    for (const [base, entry] of [...this.entries]) {
      if (entry.projectId !== projectId) continue;
      this.drop(base);
      bases.add(base);
    }
    // In-flight сканы этого проекта отцепляем и поднимаем эпоху базы: их
    // результат ещё вернётся своим вызывающим, но в кэш не попадёт, а новые
    // запросы начнут свежий скан (single-flight не отдаёт устаревший полёт).
    for (const [base, flight] of [...this.inflight]) {
      if (flight.projectId !== projectId) continue;
      this.inflight.delete(base);
      bases.add(base);
    }
    for (const base of bases) this.bumpEpoch(base);
  }

  /** Сбросить всё содержимое кэша (например, при смене корня). */
  clear(): void {
    const bases = new Set<string>([...this.entries.keys(), ...this.inflight.keys()]);
    this.entries.clear();
    this.totalBytes = 0;
    this.inflight.clear();
    for (const base of bases) this.bumpEpoch(base);
  }

  /** Текущая эпоха базы (0 — инвалидаций не было). */
  private epochOf(base: string): number {
    return this.epochs.get(base) ?? 0;
  }

  /** Поднять эпоху базы — инвалидация/сброс. */
  private bumpEpoch(base: string): void {
    this.epochs.set(base, this.epochOf(base) + 1);
  }

  private async runScan(
    base: string,
    projectId: string | null,
    epoch: number,
    scan: () => Promise<FsScanResult>,
  ): Promise<{ files: string[]; truncated: boolean }> {
    const result = await scan();
    if (result.failed || result.truncated) {
      return { files: result.files, truncated: result.truncated };
    }
    const files = sortFsPaths(result.files);
    const bytes = estimateEntryBytes(files);
    // Эпоха изменилась (инвалидация во время скана) — результат возвращаем,
    // но не кэшируем: иначе устаревший список жил бы до TTL.
    if (bytes <= this.maxBytes && this.epochOf(base) === epoch) {
      this.drop(base);
      const at = this.now();
      this.entries.set(base, {
        files,
        truncated: false,
        fetchedAt: at,
        lastUsedAt: at,
        projectId,
        bytes,
      });
      this.totalBytes += bytes;
      this.evict(base);
    }
    return { files, truncated: false };
  }

  private drop(base: string): void {
    const entry = this.entries.get(base);
    if (!entry) return;
    this.totalBytes -= entry.bytes;
    this.entries.delete(base);
  }

  private evict(keepBase: string): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === keepBase) break;
      this.drop(oldest);
    }
  }
}
