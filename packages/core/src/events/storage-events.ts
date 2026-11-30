/**
 * A2 «Живой обрыв связи с БД»: событие шины `storage.state`.
 *
 * ## Зачем единый шов
 *
 * Состояние связи с хранилищем меняется из трёх мест (ошибка запроса в
 * standalone, ошибка запроса в managed, `pool.on('error')` драйвера PostgreSQL)
 * и восстанавливается фоновой пробой. Публикация «по месту» означала бы четыре
 * копии и расхождение контракта — поэтому публикация живёт здесь: подписка на
 * смену состояния (`storage/storage-runtime-state.ts`) и один publish.
 *
 * ## Контракт
 *
 * - канал — **инстансный** (`EventBus.publishInstance`, `INSTANCE_EVENT_CHANNEL`,
 *   ADR-101/ADR-118): связь с БД — свойство инстанса, а не сессии; новых
 *   транспортных каналов не заводим (инвариант 6 `AGENTS.md`);
 * - событие публикуется **только при смене** состояния (дедуп — в состоянии,
 *   а не здесь: повторные такты пробы событий не порождают);
 * - payload — `{state, reason?, since?, lastOkAt?, recovery?}`; строк
 *   подключения, кредов и прочего конфига БД в событии нет (инвариант 13);
 * - хук необязателен: без шины (тесты, сторонние потребители) подписка не
 *   создаётся, падений нет.
 */
import type { EventType } from '@itphx/synth-shared';
import {
  getStorageRuntimeState,
  subscribeStorageRuntimeState,
  toStorageStateEventData,
  type StorageRuntimeStateSnapshot,
} from '../storage/storage-runtime-state.js';

/**
 * Минимальный контракт шины: достаточно инстансной публикации. `EventBus`
 * (`events/bus.ts`) подходит структурно.
 */
export interface InstanceEventPublisherLike {
  publishInstance(type: EventType, data?: Record<string, unknown>): void;
}

/**
 * Опубликовать `storage.state` в инстансный канал шины.
 *
 * `bus` не задан — no-op (хук необязателен, поведение прежнее).
 */
export function publishStorageState(
  bus: InstanceEventPublisherLike | undefined | null,
  snapshot: StorageRuntimeStateSnapshot = getStorageRuntimeState(),
): void {
  if (!bus) return;
  bus.publishInstance('storage.state', { ...toStorageStateEventData(snapshot) });
}

/**
 * Подписать публикацию `storage.state` на смену состояния связи.
 *
 * Возвращает функцию отписки (вызывается на graceful shutdown / в тестах).
 * Событие публикуется **после** применения изменения — снимок в событии
 * совпадает с `getStorageRuntimeState()`.
 */
export function attachStorageStateEvents(
  bus: InstanceEventPublisherLike | undefined | null,
): () => void {
  if (!bus) return () => {};
  return subscribeStorageRuntimeState((snapshot) => {
    publishStorageState(bus, snapshot);
  });
}
