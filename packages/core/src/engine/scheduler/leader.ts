import { join } from 'node:path';
import { FileMutex } from '../../storage/file-mutex.js';

/**
 * ADR-051/ADR-089: выбор лидера-владельца тикера планировщика. Только лидер
 * запускает тикер; остальные процессы ждут. Контракт — узел координации,
 * абстракция позволяет позже добавить K8s `Lease`/PG advisory lock.
 */
export interface SchedulerLeader {
  /** Попытка стать лидером: `true` — мы владелец. */
  acquire(): Promise<boolean>;
  /** Продлить владение (heartbeat), best-effort. */
  touch(): Promise<void>;
  /** Отпустить лидерство, best-effort. */
  release(): Promise<void>;
  /**
   * Держим ли лидерство **сейчас** (источник истины, включая детект потери:
   * разрыв PG-соединения, перехват файлового лока). Опционален, чтобы не
   * ломать существующие реализации/фейки: если метод не задан, потребитель
   * опирается на результат последнего `acquire()`.
   */
  isLeader?(): boolean;
}

/** Дефолт: каждый процесс считает себя лидером (single-process). */
export class AlwaysLeader implements SchedulerLeader {
  async acquire(): Promise<boolean> {
    return true;
  }
  async touch(): Promise<void> {}
  async release(): Promise<void> {}
  isLeader(): boolean {
    return true;
  }
}

export interface FileLeaderOptions {
  dataDir: string;
  /** Период тика, мс; используется для расчёта `staleMs` (3×tick). */
  tickMs?: number;
  /** Явный `staleMs`; иначе `3 × tickMs`. */
  staleMs?: number;
}

/**
 * PROP-141 (Часть B): общий лидер-выбор для нескольких тикеров.
 *
 * Шедулер и движок таймеров работают в одном процессе и должны быть лидером
 * **одновременно** (иначе в multi-replica один процесс тикает расписания, а
 * другой — таймеры, и «лидером» оказываются оба). Второй лок означал бы двух
 * владельцев; `FileMutex.tryAcquire` на том же экземпляре повторно не
 * проходит (лок уже наш) — поэтому лидер-выбор **общий**, а не продублированный.
 *
 * Обёртка считает потребителей: первый `acquire()` захватывает лок, следующие
 * присоединяются к нему; лок освобождается, когда последний потребитель
 * вышел (`release`).
 *
 * `acquire()` **идемпотентен**: повторный вызов при уже захваченном локе отдаёт
 * `true` без инкремента рефкаунта. Иначе периодические опросы координатора
 * навсегда «прикалывали» бы счётчик и `release()` не освобождал бы лок.
 * Потеря лока внутренним лидером (разрыв PG-соединения, перехват файлового
 * лока) видна и здесь: `isLeader()` спрашивает внутреннего лидера, а `acquire()`
 * после потери захватывает лок заново (а не отдаёт `true` из кеша).
 */
export class SharedLeader implements SchedulerLeader {
  private _users = 0;
  private _acquired = false;

  constructor(private _inner: SchedulerLeader) {}

  /** Захват лидерства (первый потребитель — реальный захват лока). */
  async acquire(): Promise<boolean> {
    // Лок уже наш — повторный опрос не увеличивает число потребителей
    // (но только если внутренний лидер подтверждает владение).
    if (this._acquired && this.isLeader()) return true;
    const acquired = await this._inner.acquire();
    if (!acquired) return false;
    this._acquired = true;
    this._users = Math.max(1, this._users);
    return true;
  }

  /** Держим ли лок сейчас (с учётом детекта потери внутренним лидером). */
  isLeader(): boolean {
    if (!this._acquired) return false;
    return this._inner.isLeader ? this._inner.isLeader() : true;
  }

  /** Продление владения — только владельцем лока. */
  async touch(): Promise<void> {
    if (!this._acquired) return;
    await this._inner.touch();
  }

  /** Выход потребителя; лок освобождается последним. */
  async release(): Promise<void> {
    if (!this._acquired) return;
    this._users = Math.max(0, this._users - 1);
    if (this._users > 0) return;
    this._acquired = false;
    await this._inner.release();
  }
}

/**
 * File-based лидер на общем `dataDir`: владелец — тот, кто создал каталог-лок
 * `{dataDir}/scheduler/leader.lock`. Лок старше `3 × tickMs` перехватывается
 * (падение владельца). Работает только при общем FS; иначе — `AlwaysLeader`.
 */
export class FileLeader implements SchedulerLeader {
  private _mutex: FileMutex;

  constructor(options: FileLeaderOptions) {
    const tickMs = options.tickMs ?? 60_000;
    this._mutex = new FileMutex({
      path: join(options.dataDir, 'scheduler', 'leader.lock'),
      staleMs: options.staleMs ?? tickMs * 3,
    });
  }

  async acquire(): Promise<boolean> {
    return this._mutex.tryAcquire();
  }

  async touch(): Promise<void> {
    await this._mutex.touch();
  }

  async release(): Promise<void> {
    await this._mutex.release();
  }

  /** Держим ли файловый лок (перехват чужим владельцем виден сразу). */
  isLeader(): boolean {
    return this._mutex.isHeld;
  }
}

/** Период обслуживания лидерства по умолчанию (попытка захвата/heartbeat), мс. */
export const DEFAULT_LEADER_RETRY_MS = 5_000;

/** Нижняя граница периода обслуживания — защита от «занятого цикла», мс. */
const MIN_LEADER_RETRY_MS = 250;

export interface LeaderCoordinatorOptions {
  /** Внутренний лидер-выбор: файловый лок, PG advisory-lock или `AlwaysLeader`. */
  inner: SchedulerLeader;
  /** Период обслуживания лидерства (попытка захвата или heartbeat), мс. */
  retryMs?: number;
  /**
   * Период тика сервисов, мс. Верхняя граница «не чаще» для обслуживания:
   * heartbeat обязан успевать до протухания лока (`staleMs = 3 × tickMs`),
   * поэтому интервал обслуживания не может быть больше тика.
   */
  tickMs?: number;
  /** Имя лидера для логов (режим `scheduler.leaderElection`), например `postgres`. */
  name?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * ADR-051 (дополнение): владелец лидерства как **периодический** процесс.
 *
 * Раньше `acquire()` вызывался один раз на старте сервиса: проигравший гонку за
 * лок процесс (rolling update в K3s: старый под ещё держит advisory-лок) оставался
 * не-лидером **навсегда** — тикеров не было, ретрая тоже, хотя лок уже свободен.
 *
 * Координатор — единственный потребитель внутреннего лидера и единственный
 * владелец лока:
 *
 * - не лидер → пытается `acquire()` каждый `retryMs` (не чаще `tickMs`);
 * - лидер → `touch()` (heartbeat) и проверка `inner.isLeader?.() === false`
 *   (разрыв PG-соединения, перехват файлового лока) → лидерство снимается, и
 *   следующий цикл снова борется за лок;
 * - переходы логируются один раз на событие.
 *
 * Сервисы (`SchedulerService`/`TimerService`) тикают всегда и спрашивают только
 * `isLeader()` — мгновенный результат `acquire()` их больше не останавливает.
 */
export class LeaderCoordinator implements SchedulerLeader {
  private readonly _inner: SchedulerLeader;
  private readonly _retryMs: number;
  private readonly _name: string;
  private _isLeader = false;
  private _timer?: ReturnType<typeof setInterval>;
  private _maintaining = false;
  /** Ошибка обслуживания уже залогирована (не спамим лог каждый цикл). */
  private _errorLogged = false;

  constructor(options: LeaderCoordinatorOptions) {
    this._inner = options.inner;
    const retryMs = Math.max(MIN_LEADER_RETRY_MS, options.retryMs ?? DEFAULT_LEADER_RETRY_MS);
    this._retryMs =
      options.tickMs === undefined ? retryMs : Math.max(MIN_LEADER_RETRY_MS, Math.min(retryMs, options.tickMs));
    this._name = options.name ?? 'leader';
  }

  /** Держим ли лидерство сейчас (по последнему обслуживанию). */
  isLeader(): boolean {
    return this._isLeader;
  }

  /**
   * Запустить цикл обслуживания (идемпотентно): одна попытка сразу, затем период
   * `retryMs` (таймер `unref`). Ошибка захвата не роняет старт — цикл продолжит
   * попытки, поэтому сервисам падать не из чего.
   */
  async start(): Promise<void> {
    if (this._timer) return;
    this._timer = setInterval(() => {
      void this._maintain();
    }, this._retryMs);
    this._timer.unref?.();
    await this._maintain();
  }

  /**
   * Остановить цикл и освободить лок. Освобождение — только здесь: сервисы
   * лок не отпускают (`release()` — no-op), иначе они снимали бы лидерство
   * друг у друга посреди работы.
   */
  async stop(): Promise<void> {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = undefined;
    }
    this._isLeader = false;
    // Освобождаем безусловно: внутренний лидер мог держать лок, даже если
    // координатор уже снял лидерство (потеря обнаружена, но `release` не зван).
    try {
      await this._inner.release();
    } catch (err) {
      console.warn(`[leader] не удалось освободить лидерство (${this._name}): ${errorMessage(err)}`);
    }
  }

  /** Идемпотентно: уже лидер — `true`; иначе один шаг обслуживания (без броска). */
  async acquire(): Promise<boolean> {
    if (this._isLeader) return true;
    // Тот же шаг, что и в цикле: второй попытки захвата не будет (флаг
    // `_maintaining`), ошибка логируется внутри и наружу не выходит.
    await this._maintain();
    return this._isLeader;
  }

  /** Heartbeat — забота координатора; для сервисов no-op. */
  async touch(): Promise<void> {}

  /** Лок освобождает `stop()`; для сервисов no-op. */
  async release(): Promise<void> {}

  /** Один шаг обслуживания: попытка захвата либо heartbeat + детект потери. */
  private async _maintain(): Promise<void> {
    if (this._maintaining) return;
    this._maintaining = true;
    try {
      if (this._isLeader) {
        await this._inner.touch();
        if (this._inner.isLeader?.() === false) this._lose();
        return;
      }
      if (await this._inner.acquire()) {
        this._errorLogged = false;
        this._become();
      }
    } catch (err) {
      this._logError(err);
    } finally {
      this._maintaining = false;
    }
  }

  /** Переход «не лидер → лидер»: лог один раз на событие. */
  private _become(): void {
    if (this._isLeader) return;
    this._isLeader = true;
    console.info(`[leader] стал лидером (${this._name})`);
  }

  /** Переход «лидер → не лидер»: лог один раз на событие. */
  private _lose(): void {
    if (!this._isLeader) return;
    this._isLeader = false;
    console.warn(`[leader] лидерство потеряно — ждём повторного выбора (${this._name})`);
  }

  /** Ошибка обслуживания — один раз на серию, чтобы не спамить лог. */
  private _logError(err: unknown): void {
    if (this._errorLogged) return;
    this._errorLogged = true;
    console.warn(`[leader] обслуживание лидерства (${this._name}) не удалось: ${errorMessage(err)}`);
  }
}
