/**
 * A2 «Живой обрыв связи с БД»: единая проводка рантайм-состояния хранилища.
 *
 * Один вызов собирает всё, что должно работать в живом процессе, чтобы
 * standalone (`server/app.ts`) и managed (`backend/src/app.ts`) не расходились:
 *
 * - публикация `storage.state` в инстансный канал шины (только при смене
 *   состояния — `events/storage-events.ts`);
 * - метрики состояния/аварий/возраста последней успешной связи
 *   (`metrics/collectors/storage-runtime.ts`, ADR-094);
 * - фоновая проба восстановления + таймер рестарта
 *   (`server/storage-connection-watcher.ts`).
 *
 * Аудит `restart.requested` пишется здесь же (`beforeRequest` у `requestRestart`):
 * перезапуск по обрыву связи — такое же действие обслуживания инстанса, как
 * `POST /api/v2/maintenance/restart`, и должно быть в журнале (ADR-092).
 * При недоступной БД запись аудита — best-effort (`recordMaintenanceAudit`
 * глотает ошибку и пишет предупреждение).
 */
import type { MetricsRegistry } from '../metrics/registry.js';
import { attachStorageRuntimeMetrics } from '../metrics/collectors/storage-runtime.js';
import { attachStorageStateEvents, type InstanceEventPublisherLike } from '../events/storage-events.js';
import type { MaintenanceAuditRepository } from '../storage/ports/index.js';
import { recordMaintenanceAudit } from '../maintenance/audit.js';
import { requestRestart, STORAGE_UNAVAILABLE_EXIT_CODE } from './restart.js';
import { markConnected } from '../storage/storage-runtime-state.js';
import {
  StorageConnectionWatcher,
  type StorageRestartOutcome,
} from './storage-connection-watcher.js';

export interface StorageRuntimeWiringOptions {
  /** Шина событий (инстансный канал). Не задана — событие не публикуется. */
  eventBus?: InstanceEventPublisherLike;
  /** Реестр метрик (только при `metrics.enabled`). Не задан — метрик нет. */
  metrics?: MetricsRegistry;
  /**
   * Проба доступности хранилища (`StorageContext.health`). `null`/не задана
   * (файловый/memory backend) — проба не ставится: восстановление фиксируется
   * следующим успешным запросом.
   */
  health?: (() => Promise<{ ok: boolean }>) | null;
  /** Порт журнала обслуживания для аудита `restart.requested` (best-effort). */
  audit?: MaintenanceAuditRepository;
  /**
   * Порог рестарта, мс (`storage.lostConnectionRestartAfterMs`): `0` — не
   * перезапускать (только плашка UI и проба).
   */
  restartAfterMs: number;
  /** Период пробы восстановления, мс (тестовый шов; по умолчанию 15 000). */
  probeIntervalMs?: number;
  /** Куда писать диагностику (по умолчанию — `console`). */
  log?: (line: string, level: 'info' | 'warn') => void;
}

/** Хэндл проводки: `stop()` снимает подписки, таймеры и коллекторы. */
export interface StorageRuntimeWiringHandle {
  stop(): void;
}

/**
 * Запрос рестарта с аудитом `restart.requested` (шов для watcher'а).
 * Импульс — `source: 'storage-lost'`: в журнале видно, что рестарт не ручной.
 */
export function createStorageRestartRequester(opts: {
  audit?: MaintenanceAuditRepository;
  reason: string;
}): () => Promise<StorageRestartOutcome> {
  return () =>
    requestRestart({
      // A2/дефект D3 живой приёмки: код выхода **69**, а не штатные 75 —
      // супервизор и оператор должны отличать «БД пропала» от рестарта по кнопке.
      exitCode: STORAGE_UNAVAILABLE_EXIT_CODE,
      beforeRequest: async (restartId, mode) => {
        await recordMaintenanceAudit(opts.audit, {
          op: 'restart.requested',
          status: 'scheduled',
          details: {
            mode,
            restartId,
            source: 'storage-lost',
            reason: opts.reason,
          },
        });
      },
    });
}

/**
 * Проба доступности хранилища в форме «есть связь?».
 *
 * Ошибка пробы трактуется как «связи нет»: `health()` у PostgreSQL-драйвера уже
 * возвращает `{ok:false, error}` вместо исключения, но файловый/иной backend
 * может бросить — обе формы означают одно.
 */
async function probeStorage(health: () => Promise<{ ok: boolean }>): Promise<boolean> {
  try {
    return (await health()).ok === true;
  } catch {
    return false;
  }
}

/**
 * Подключить рантайм-состояние хранилища к приложению.
 *
 * Идемпотентности нет намеренно: одна проводка на приложение (повторная дала бы
 * два таймера рестарта).
 */
export function attachStorageRuntimeWiring(
  opts: StorageRuntimeWiringOptions,
): StorageRuntimeWiringHandle {
  const stopEvents = attachStorageStateEvents(opts.eventBus);
  const stopMetrics = opts.metrics ? attachStorageRuntimeMetrics(opts.metrics) : null;

  const watcher = new StorageConnectionWatcher(
    {
      ...(opts.health ? { probe: () => probeStorage(opts.health!) } : {}),
      requestRestart: createStorageRestartRequester({
        audit: opts.audit,
        reason: 'связь с БД потеряна',
      }),
      ...(opts.log ? { log: opts.log } : {}),
    },
    {
      restartAfterMs: opts.restartAfterMs,
      ...(opts.probeIntervalMs !== undefined ? { probeIntervalMs: opts.probeIntervalMs } : {}),
    },
  );
  watcher.start();

  // A2/дефект D5 живой приёмки: успешная сборка приложения = успешная связь.
  // Без этого `lastOkAt` появлялся только после эпизода обрыва и восстановления,
  // и первая же авария отдавала `storage.lastOkAt: undefined`.
  markConnected();

  return {
    stop: () => {
      watcher.stop();
      stopMetrics?.();
      stopEvents();
    },
  };
}
