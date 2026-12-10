/**
 * Планировщик обращений к провайдерам LLM (п.9).
 *
 * ## Зачем
 *
 * До этого модуля в LLM-контуре не было **конкурентного** ограничителя: был
 * только частотный `RateLimiter` в `GatewayProvider` (письма по минутам, не
 * одновременность), `Promise.all` в `tool-batch.ts` давал неограниченный
 * параллелизм саб-агентов, а старт инстанса поднимал очереди всех сессий сразу
 * (thundering herd). Для локального раннера (Ollama) это фатально: физическая
 * модель — ключ `provider + model + num_ctx` (смена `num_ctx` перезагружает
 * веса, `providers/ollama.ts`), поэтому параллельные вызовы к одной такой паре
 * не ускоряют работу, а гоняют веса туда-обратно.
 *
 * ## Что здесь
 *
 * `ProviderLoadRegistry` — singleton на процесс:
 * - ключ `${provider}:${model}:${numCtx ?? '-'}` — «физическая» модель;
 * - `limit` — `ProviderConfig.concurrency` (1..64), иначе дефолт по **типу**
 *   провайдера (`llm.defaultConcurrency`, дефолт `{ ollama: 1 }`), иначе без
 *   ограничения;
 * - ожидание **FIFO с приоритетом**: две очереди (`high` — интерактивный ход,
 *   `low` — фоновый прогон/саб-агент), внутри каждой — FIFO;
 * - ожидание **отменяемо** (`CancellationToken.cancelled`/`interrupted` или
 *   `AbortSignal`) и имеет таймаут (`llm.queueWaitTimeoutMs`): по истечении —
 *   `ProviderBusyError` (код `provider_busy`, восстановимая: ретраи хода её
 *   подхватывают). «Стоп» обязан снимать ожидание — иначе он «не работает»;
 * - метрики `synth_llm_in_flight`/`synth_llm_wait_seconds`/
 *   `synth_llm_queue_depth` (ADR-094: только лейбл `provider`, без
 *   `session_id`/`user_id`).
 *
 * Точка входа в контур — **единственная**: `GatewayProvider.chat`/`chatAsync`
 * (инвариант 3: любой LLM-вызов идёт через шлюз). Вызывающие не меняются.
 *
 * Здесь же `createBootStartGate` — ограничитель **стартов** очередей при
 * загрузке инстанса (boot-throttle): восстановление ходов не меняется
 * семантически (все кандидаты стартуют), но не все в одну секунду.
 */

import type { MetricsRegistry } from '../../metrics/registry.js';
import {
  createLlmSchedulerRecorder,
  type LlmSchedulerRecorder,
} from '../../metrics/collectors/llm.js';
import { ProviderBusyError } from '../../providers/exceptions.js';
import { t as sm } from '../system-messages.js';

/**
 * Токен отмены, который понимает планировщик (структурно — `CancellationToken`
 * провайдеров; отдельного типа не заводим, чтобы не тянуть `providers/base`).
 */
export interface ProviderQueueToken {
  readonly cancelled: boolean;
  readonly interrupted?: boolean;
}

/** Приоритет ожидания: интерактивный ход — `high`, фон/саб-агент — `low`. */
export type ProviderLoadPriority = 'high' | 'low';

/** «Физическая» модель: ключ загрузки локального/удалённого раннера. */
export interface ProviderLoadKeyInput {
  /** Имя провайдера в каталоге (`getProviderName()`). */
  provider: string;
  /** Тип провайдера (`ollama`/`openai`/`anthropic`/`generic`/`remote`) — для дефолтного лимита. */
  providerType?: string;
  /** Модель вызова. */
  model: string;
  /** Размер контекстного окна (`ProviderConfig.numCtx` / окно модели). */
  numCtx?: number;
}

/** Параметры одного ожидания слота. */
export interface AcquireProviderSlotOptions {
  /** Явный лимит (`ProviderConfig.concurrency`); не задан — дефолт по типу. */
  limit?: number;
  /** Приоритет напрямую (`high`/`low`). */
  priority?: ProviderLoadPriority;
  /** Фоновый вызов (саб-агент в фоне, background-прогон) → `low`. */
  isBackground?: boolean;
  /** Токен отмены («Стоп»/прерывание хода) — ожидание снимается сразу. */
  token?: ProviderQueueToken;
  /** Альтернатива токену для путей, где есть только `AbortSignal`. */
  signal?: AbortSignal;
  /** Таймаут ожидания, мс (`0` — ждать до отмены). По умолчанию — из конфига. */
  timeoutMs?: number;
  /** Роль агента — только для текста ошибки/диагностики (в метрики не идёт). */
  agentRole?: string;
}

/** Держатель слота: `release()` обязателен и идемпотентен. */
export interface ProviderSlotLease {
  /** Ключ загрузки (`provider:model:numCtx`). */
  readonly key: string;
  /** Сколько ждали слот, мс (`0` — слот был свободен). */
  readonly waitedMs: number;
  release(): void;
}

/** Параметры реестра загрузки. */
export interface ProviderLoadRegistryOptions {
  /**
   * Дефолтные лимиты по **типу** провайдера (`llm.defaultConcurrency`):
   * `{ ollama: 1 }`. `0`/отрицательное — без ограничения.
   */
  defaultLimits?: Record<string, number>;
  /** Таймаут ожидания слота, мс (`llm.queueWaitTimeoutMs`; `0` — без таймаута). */
  waitTimeoutMs?: number;
  /** ADR-094: реестр метрик (не задан — метрики не считаются). */
  metrics?: MetricsRegistry;
  /**
   * Период опроса токена отмены, мс (у `CancellationToken` нет событий —
   * только флаги). По умолчанию 50 мс: «Стоп» отрабатывает за один-два тика.
   */
  pollIntervalMs?: number;
  /** Часы (тесты подменяют). По умолчанию `Date.now`. */
  now?: () => number;
}

/** Снимок состояния одного ключа (диагностика/тесты). */
export interface ProviderLoadSnapshot {
  key: string;
  provider: string;
  model: string;
  numCtx: string;
  inFlight: number;
  limit: number;
  queueDepth: number;
  high: number;
  low: number;
}

/** Ожидание в очереди снято отменой хода («Стоп»/прерывание). */
export class ProviderQueueCancelledError extends Error {
  readonly cancelled = true;

  constructor(message = 'LLM slot wait cancelled') {
    super(message);
    this.name = 'ProviderQueueCancelledError';
  }
}

/** Детерминированный ключ «физической» модели. */
export function providerLoadKey(input: Pick<ProviderLoadKeyInput, 'provider' | 'model' | 'numCtx'>): string {
  const numCtx = typeof input.numCtx === 'number' && Number.isFinite(input.numCtx) && input.numCtx > 0
    ? String(input.numCtx)
    : '-';
  return `${input.provider}:${input.model}:${numCtx}`;
}

/** Лимит: `0`/нечисло/`Infinity` — без ограничения. */
function normalizeLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  if (value <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

/** Таймаут ожидания: `0`/нечисло — без таймаута. */
function normalizeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

interface Waiter {
  readonly priority: ProviderLoadPriority;
  readonly seq: number;
  readonly provider: string;
  readonly enqueuedAt: number;
  readonly resolve: (lease: ProviderSlotLease) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  poll?: ReturnType<typeof setInterval>;
  abortListener?: () => void;
  signal?: AbortSignal;
}

interface KeyState {
  readonly key: string;
  readonly provider: string;
  readonly model: string;
  readonly numCtx: string;
  inFlight: number;
  limit: number;
  /** Тип провайдера (для дефолтного лимита) — последний известный. */
  providerType?: string;
  /** Явный лимит записи провайдера (`ProviderConfig.concurrency`). */
  explicitLimit?: number;
  readonly high: Waiter[];
  readonly low: Waiter[];
}

/**
 * Реестр загрузки провайдеров: семафор на «физическую» модель с приоритетами.
 *
 * Экземпляр — один на процесс (создаётся в точке сборки `deps` и передаётся по
 * цепочке до `GatewayProvider`); в тестах — свой экземпляр с нужным лимитом.
 */
export class ProviderLoadRegistry {
  private readonly _states = new Map<string, KeyState>();
  private readonly _recorder: LlmSchedulerRecorder | null;
  private readonly _pollIntervalMs: number;
  private readonly _now: () => number;
  private _defaultLimits: Record<string, number>;
  private _waitTimeoutMs: number;
  private _seq = 0;

  constructor(options: ProviderLoadRegistryOptions = {}) {
    this._defaultLimits = { ...(options.defaultLimits ?? {}) };
    this._waitTimeoutMs = normalizeTimeout(options.waitTimeoutMs);
    this._recorder = options.metrics ? createLlmSchedulerRecorder(options.metrics) : null;
    const poll = options.pollIntervalMs;
    this._pollIntervalMs = typeof poll === 'number' && Number.isFinite(poll) && poll > 0 ? Math.floor(poll) : 50;
    this._now = options.now ?? Date.now;
  }

  /**
   * Живое применение конфигурации (`llm.defaultConcurrency`/`queueWaitTimeoutMs`).
   *
   * Вызывается точкой сборки при старте и при смене конфига: лимиты
   * пересчитываются на следующем `acquire`, уже взятые слоты не отбираются.
   */
  setDefaults(patch: { defaultLimits?: Record<string, number>; waitTimeoutMs?: number }): void {
    if (patch.defaultLimits !== undefined) this._defaultLimits = { ...patch.defaultLimits };
    if (patch.waitTimeoutMs !== undefined) this._waitTimeoutMs = normalizeTimeout(patch.waitTimeoutMs);
    for (const state of this._states.values()) {
      state.limit = this._resolveLimit(state.providerType, state.explicitLimit);
    }
  }

  /** Эффективный лимит: явный (`ProviderConfig.concurrency`) → дефолт по типу → без лимита. */
  limitFor(providerType?: string, explicit?: number): number {
    return this._resolveLimit(providerType, explicit);
  }

  /** Снимок всех ключей (диагностика/тесты). */
  snapshot(): ProviderLoadSnapshot[] {
    return [...this._states.values()].map((state) => ({
      key: state.key,
      provider: state.provider,
      model: state.model,
      numCtx: state.numCtx,
      inFlight: state.inFlight,
      limit: state.limit,
      queueDepth: state.high.length + state.low.length,
      high: state.high.length,
      low: state.low.length,
    }));
  }

  /**
   * Занять слот. Ожидание — FIFO с приоритетом (`high` раньше `low`).
   *
   * Бросает:
   * - `ProviderBusyError` (`provider_busy`, восстановимая) — истёк таймаут
   *   ожидания;
   * - `ProviderQueueCancelledError` — ход отменён/прерван во время ожидания
   *   (слот при этом не утекает: ожидание снимается из очереди).
   */
  async acquire(input: ProviderLoadKeyInput, options: AcquireProviderSlotOptions = {}): Promise<ProviderSlotLease> {
    // Отменённый/прерванный вызов не занимает слот вовсе и не создаёт
    // состояние ключа (отмена до входа в очередь — не ожидание).
    if (this._isCancelled(options)) throw this._cancelledError(input, 0);

    const key = providerLoadKey(input);
    const state = this._stateFor(key, input);
    state.limit = this._resolveLimit(input.providerType ?? state.providerType, options.limit);
    state.explicitLimit = options.limit;
    state.providerType = input.providerType ?? state.providerType;

    const priority: ProviderLoadPriority = options.priority
      ?? (options.isBackground ? 'low' : 'high');

    if (state.inFlight < state.limit) {
      state.inFlight += 1;
      this._publishGauges(state);
      return this._lease(state, 0);
    }

    const enqueuedAt = this._now();
    const waitTimeoutMs = options.timeoutMs === undefined
      ? this._waitTimeoutMs
      : normalizeTimeout(options.timeoutMs);

    return await new Promise<ProviderSlotLease>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        seq: (this._seq += 1),
        provider: state.provider,
        enqueuedAt,
        settled: false,
        resolve,
        reject,
      };
      if (options.signal) waiter.signal = options.signal;

      const settle = (fn: () => void): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        this._clearWaiterTimers(waiter);
        this._removeWaiter(state, waiter);
        this._publishGauges(state);
        fn();
      };

      if (waitTimeoutMs > 0) {
        const timer = setTimeout(() => {
          settle(() => {
            const waitedMs = Math.max(0, this._now() - enqueuedAt);
            const error = new ProviderBusyError(
              sm('router.provider_busy', {
                provider: input.provider,
                model: input.model,
                waited: String(waitedMs),
              }),
              input.provider,
            ) as ProviderBusyError;
            error.retryAfter = waitedMs;
            reject(error);
          });
        }, waitTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        waiter.timer = timer;
      }

      // `CancellationToken` — только флаги (событий нет): опрос дешёвый
      // (один таймер на ожидание), «Стоп» отрабатывает за один-два тика.
      if (options.token) {
        const poll = setInterval(() => {
          if (!this._isCancelled(options)) return;
          settle(() => reject(this._cancelledError(input, Math.max(0, this._now() - enqueuedAt))));
        }, this._pollIntervalMs);
        if (typeof poll.unref === 'function') poll.unref();
        waiter.poll = poll;
      }

      if (options.signal) {
        const onAbort = (): void => {
          settle(() => reject(this._abortedError(input, Math.max(0, this._now() - enqueuedAt))));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortListener = onAbort;
      }

      if (priority === 'high') state.high.push(waiter);
      else state.low.push(waiter);
      this._publishGauges(state);
    });
  }

  /** Сброс состояния (тесты): все ожидания снимаются, счётчики обнуляются. */
  reset(): void {
    for (const state of this._states.values()) {
      for (const waiter of [...state.high, ...state.low]) {
        if (waiter.settled) continue;
        waiter.settled = true;
        this._clearWaiterTimers(waiter);
        waiter.reject(new ProviderQueueCancelledError('LLM slot wait reset'));
      }
    }
    this._states.clear();
  }

  // --- внутреннее -----------------------------------------------------------

  private _stateFor(key: string, input: ProviderLoadKeyInput): KeyState {
    const state = this._states.get(key);
    if (state) return state;
    const created: KeyState = {
      key,
      provider: input.provider,
      model: input.model,
      numCtx: providerLoadKey(input).split(':').pop() ?? '-',
      inFlight: 0,
      limit: this._resolveLimit(input.providerType, undefined),
      providerType: input.providerType,
      explicitLimit: undefined,
      high: [],
      low: [],
    };
    this._states.set(key, created);
    return created;
  }

  private _resolveLimit(providerType: string | undefined, explicit: number | undefined): number {
    const explicitLimit = normalizeLimit(explicit);
    if (Number.isFinite(explicitLimit)) return explicitLimit;
    const type = (providerType ?? '').trim().toLowerCase();
    if (type && Object.prototype.hasOwnProperty.call(this._defaultLimits, type)) {
      return normalizeLimit(this._defaultLimits[type]);
    }
    return Number.POSITIVE_INFINITY;
  }

  private _lease(state: KeyState, waitedMs: number): ProviderSlotLease {
    let released = false;
    const lease: ProviderSlotLease = {
      key: state.key,
      waitedMs,
      release: () => {
        if (released) return;
        released = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
        this._publishGauges(state);
        this._pump(state);
      },
    };
    return lease;
  }

  /** Раздать освободившиеся слоты: сначала `high`-очередь (FIFO), затем `low`. */
  private _pump(state: KeyState): void {
    while (state.inFlight < state.limit) {
      const waiter = state.high.shift() ?? state.low.shift();
      if (!waiter) break;
      if (waiter.settled) continue;
      waiter.settled = true;
      this._clearWaiterTimers(waiter);
      state.inFlight += 1;
      const waitedMs = Math.max(0, this._now() - waiter.enqueuedAt);
      if (waitedMs > 0) this._recorder?.waitSeconds(state.provider, waitedMs / 1000);
      this._publishGauges(state);
      waiter.resolve(this._lease(state, waitedMs));
    }
    this._publishGauges(state);
  }

  private _removeWaiter(state: KeyState, waiter: Waiter): void {
    const highIndex = state.high.indexOf(waiter);
    if (highIndex >= 0) state.high.splice(highIndex, 1);
    const lowIndex = state.low.indexOf(waiter);
    if (lowIndex >= 0) state.low.splice(lowIndex, 1);
  }

  private _clearWaiterTimers(waiter: Waiter): void {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (waiter.poll !== undefined) clearInterval(waiter.poll);
    if (waiter.abortListener && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.abortListener);
    }
    waiter.timer = undefined;
    waiter.poll = undefined;
    waiter.abortListener = undefined;
  }

  private _publishGauges(state: KeyState): void {
    if (!this._recorder) return;
    this._recorder.inFlight(state.provider, state.inFlight);
    this._recorder.queueDepth(state.provider, state.high.length + state.low.length);
  }

  private _isCancelled(options: AcquireProviderSlotOptions): boolean {
    if (options.token && (options.token.cancelled || options.token.interrupted)) return true;
    if (options.signal?.aborted) return true;
    return false;
  }

  private _cancelledError(input: ProviderLoadKeyInput, waitedMs: number): ProviderQueueCancelledError {
    return new ProviderQueueCancelledError(
      `LLM slot wait cancelled after ${waitedMs} ms (${input.provider}/${input.model})`,
    );
  }

  private _abortedError(input: ProviderLoadKeyInput, waitedMs: number): ProviderQueueCancelledError {
    return new ProviderQueueCancelledError(
      `LLM slot wait aborted after ${waitedMs} ms (${input.provider}/${input.model})`,
    );
  }
}

// --- boot-throttle ---

/** Параметры ограничителя стартов очередей при загрузке инстанса. */
export interface BootStartGateOptions {
  /**
   * Сколько стартов разрешено **в одном тике** (`llm.bootMaxConcurrentStarts`):
   * остальные ждут следующего тика.
   */
  maxConcurrent: number;
  /**
   * Ожидание следующего тика. По умолчанию — macrotask (`setTimeout(0)`);
   * тесты подменяют своим батчем, чтобы проверка была детерминированной.
   */
  tick?: () => Promise<void>;
}

/**
 * Ограничитель **стартов** очередей при boot (`llm.bootMaxConcurrentStarts`).
 *
 * Boot-восстановление обходит все сессии с непустой очередью и запускает
 * процессор для каждой. Сотни стартов в одном тике — thundering herd: они
 * одновременно уходят в LLM-контур и встают в очередь провайдера, занимая
 * инстанс. Гейт раздаёт старты порциями: не больше `maxConcurrent` в одном
 * тике, остальные — следующим тиком. Семантика восстановления не меняется —
 * стартуют все, просто порциями (движок stateless, инвариант 4: гейт живёт в
 * точке сборки, а не в движке).
 */
export interface BootStartGate {
  /** Выполнить старт под гейтом (ожидание своего тика — FIFO). */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Дождаться права стартовать (без запуска работы). */
  throttle(): Promise<void>;
  /** Сколько стартов сейчас в работе (наблюдение/тесты). */
  readonly inFlight: number;
  /** Сколько стартов ждут своего тика. */
  readonly waiting: number;
}

/** Тик по умолчанию: следующий macrotask, таймер не держит процесс. */
function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 0);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

export function createBootStartGate(options: BootStartGateOptions): BootStartGate {
  const max = Math.max(1, Math.floor(normalizeLimit(options.maxConcurrent)));
  const tick = options.tick ?? nextMacrotask;

  let available = max;
  const pending: Array<() => void> = [];
  let refillScheduled = false;
  let inFlight = 0;

  const scheduleRefill = (): void => {
    if (refillScheduled) return;
    refillScheduled = true;
    void tick().then(() => {
      refillScheduled = false;
      available = max;
      while (available > 0 && pending.length > 0) {
        available -= 1;
        pending.shift()!();
      }
      // Ожидающие остались — их старты уйдут следующим тиком.
      if (pending.length > 0) scheduleRefill();
    });
  };

  const take = async (): Promise<void> => {
    if (available > 0) {
      available -= 1;
      // Пока в этом тике кто-то стартовал, тик должен «закрыться».
      scheduleRefill();
      return;
    }
    // Место в тике выдаёт раздатчик (`scheduleRefill`), здесь только ожидание.
    await new Promise<void>((resolve) => {
      pending.push(resolve);
    });
  };

  return {
    get inFlight() {
      return inFlight;
    },
    get waiting() {
      return pending.length;
    },
    throttle: take,
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await take();
      inFlight += 1;
      try {
        return await fn();
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    },
  };
}
