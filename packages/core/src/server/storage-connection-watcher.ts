/**
 * A2 «Живой обрыв связи с БД»: фоновая проба восстановления и таймер рестарта.
 *
 * ## Схема (решение владельца 2026-11-29 «баннер + рестарт через N секунд»)
 *
 * 1. Обрыв фиксируется швами детекта (`app.onError`, `pool.on('error')`) —
 *    состояние переходит в `disconnected` (`storage/storage-runtime-state.ts`).
 * 2. Watcher подписан на смену состояния и на **каждую** аварию заводит:
 *    - пробу `storage.health()` раз в `probeIntervalMs` (15 с) — восстановление
 *      возвращает состояние в `ok` само, без рестарта;
 *    - таймер `restartAfterMs` (`storage.lostConnectionRestartAfterMs`, по
 *      умолчанию 120 с): связь не вернулась — процесс просит graceful restart
 *      (`requestRestart()` → выход с кодом 69, супервизор поднимает заново).
 * 3. `restartAfterMs = 0` — рестарт выключен: остаются проба, лог и плашка UI.
 * 4. Режим рестарта `disabled` — `requestRestart()` отвечает `accepted:false`;
 *    повторных попыток не делаем (супервизора нет, выход означал бы «сервис
 *    умер»), состояние остаётся `disconnected` — UI показывает причину.
 *
 * Форма — как у `server/connection-watcher.ts` (гибридное подключение): тики
 * не конкурентны, таймеры `unref`, зависимости инжектируются (тесты гоняют
 * фейковые таймеры без сети и без БД).
 */
import {
  type StorageRuntimeStateSnapshot,
  getStorageRuntimeState,
  markConnected as defaultMarkConnected,
  subscribeStorageRuntimeState,
} from '../storage/storage-runtime-state.js';

/** Итог попытки рестарта (`requestRestart` ядра). */
export interface StorageRestartOutcome {
  /** Запрос принят (режим не `disabled`). */
  accepted: boolean;
  /** Фактический режим (`disabled`|`process`|`supervisor`). */
  mode: string;
  /** Причина отказа (для `disabled`). */
  reason?: string;
}

export interface StorageConnectionWatcherDeps {
  /**
   * Проба доступности хранилища (`StorageContext.health()` → `ok`).
   * Не задана (файловый/memory backend) — пробы нет: восстановление фиксируется
   * следующим успешным запросом.
   */
  probe?: () => Promise<boolean>;
  /** Текущее состояние связи (по умолчанию — модульное). */
  getState?: () => StorageRuntimeStateSnapshot;
  /** Отметка успешной связи при удачной пробе (по умолчанию — модульная). */
  markConnected?: () => void;
  /**
   * Попытка graceful restart процесса. Реализация пишет аудит `restart.requested`
   * (`beforeRequest` у `requestRestart`) — сам watcher аудит не дублирует.
   */
  requestRestart: () => Promise<StorageRestartOutcome>;
  /** Куда писать диагностику (по умолчанию — `console`). */
  log?: (line: string, level: 'info' | 'warn') => void;
}

export interface StorageConnectionWatcherOptions {
  /** Период пробы восстановления, мс (по умолчанию 15 000). */
  probeIntervalMs?: number;
  /**
   * Порог рестарта, мс (`storage.lostConnectionRestartAfterMs`; `0` — не
   * перезапускать). По умолчанию `0`: watcher, собранный без настройки, ничего
   * не перезапускает (fail-safe).
   */
  restartAfterMs?: number;
}

/** Период пробы восстановления по умолчанию (решение владельца: 15 с). */
export const STORAGE_PROBE_INTERVAL_MS = 15_000;

const defaultLog = (line: string, level: 'info' | 'warn'): void => {
  if (level === 'warn') console.warn(line);
  else console.log(line);
};

export class StorageConnectionWatcher {
  private readonly _deps: StorageConnectionWatcherDeps;
  private readonly _probeIntervalMs: number;
  private readonly _restartAfterMs: number;
  private readonly _log: (line: string, level: 'info' | 'warn') => void;
  private readonly _getState: () => StorageRuntimeStateSnapshot;
  private readonly _markConnected: () => void;

  private _unsubscribe: (() => void) | null = null;
  private _probeTimer: ReturnType<typeof setInterval> | null = null;
  private _restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Проба уже идёт — новый тик пропускаем (никакой конкурентности). */
  private _probing = false;
  /** Текущая авария уже обработана (таймер заведён) — повторно не заводим. */
  private _episodeArmed = false;

  constructor(
    private readonly deps: StorageConnectionWatcherDeps,
    options: StorageConnectionWatcherOptions = {},
  ) {
    this._deps = deps;
    this._probeIntervalMs = options.probeIntervalMs ?? STORAGE_PROBE_INTERVAL_MS;
    this._restartAfterMs = Math.max(0, options.restartAfterMs ?? 0);
    this._log = deps.log ?? defaultLog;
    this._getState = deps.getState ?? getStorageRuntimeState;
    this._markConnected = deps.markConnected ?? defaultMarkConnected;
  }

  /** Подписаться на состояние; связь уже потеряна — сразу завести пробу/таймер. */
  start(): void {
    if (this._unsubscribe) return;
    this._unsubscribe = subscribeStorageRuntimeState((snapshot) => {
      if (snapshot.state === 'disconnected') this._arm(snapshot);
      else this._disarm();
    });
    const snapshot = this._getState();
    if (snapshot.state === 'disconnected') this._arm(snapshot);
  }

  /** Остановить пробы и таймеры (graceful shutdown/тесты). */
  stop(): void {
    this._unsubscribe?.();
    this._unsubscribe = null;
    this._disarm();
  }

  /** Авария началась: завести пробу и (если включено) таймер рестарта. */
  private _arm(snapshot: StorageRuntimeStateSnapshot): void {
    if (this._episodeArmed) return;
    this._episodeArmed = true;

    if (this._deps.probe) {
      this._probeTimer = setInterval(() => {
        void this._tick();
      }, this._probeIntervalMs);
      this._probeTimer.unref?.();
    }

    if (this._restartAfterMs > 0) {
      this._restartTimer = setTimeout(() => {
        void this._restart();
      }, this._restartAfterMs);
      this._restartTimer.unref?.();
      this._log(
        `[storage] связь не вернулась за ${Math.round(this._restartAfterMs / 1000)} с — ` +
          'перезапускаю процесс (graceful shutdown, код 69; поднимет супервизор)',
        'warn',
      );
    } else {
      this._log(
        '[storage] связь с БД потеряна, рестарт по таймауту выключен ' +
          '(storage.lostConnectionRestartAfterMs=0) — только плашка в UI и проба восстановления',
        'warn',
      );
    }

    if (snapshot.reason) {
      this._log(`[storage] причина: ${snapshot.reason}`, 'warn');
    }
  }

  /** Связь вернулась (или watcher останавливают): снять пробу и таймер. */
  private _disarm(): void {
    if (this._probeTimer) {
      clearInterval(this._probeTimer);
      this._probeTimer = null;
    }
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    this._episodeArmed = false;
  }

  /** Тик пробы: успех → состояние снова `ok` (событие публикует состояние). */
  private async _tick(): Promise<void> {
    if (this._probing || !this._deps.probe) return;
    this._probing = true;
    try {
      const ok = await this._deps.probe();
      if (ok) this._markConnected();
    } catch {
      // Проба не удалась — связь всё ещё нет, ждём следующий тик.
    } finally {
      this._probing = false;
    }
  }

  /** Порог истёк: просим graceful restart (или фиксируем, что режим выключен). */
  private async _restart(): Promise<void> {
    this._restartTimer = null;
    if (this._getState().state !== 'disconnected') return;
    let outcome: StorageRestartOutcome;
    try {
      outcome = await this._deps.requestRestart();
    } catch (err) {
      this._log(
        `[storage] запрос рестарта не удался: ${err instanceof Error ? err.message : String(err)}`,
        'warn',
      );
      return;
    }
    if (outcome.accepted) {
      this._log('[storage] рестарт запрошен — процесс завершится с кодом 69', 'warn');
      return;
    }
    // Режим `disabled`: супервизора нет, выход означал бы «сервис умер».
    this._log(
      `[storage] рестарт недоступен (${outcome.reason ?? `restartMode=${outcome.mode}`}): ` +
        'состояние остаётся disconnected, работает проба восстановления; ' +
        'перезапустите сервис вручную после восстановления БД',
      'warn',
    );
  }
}
