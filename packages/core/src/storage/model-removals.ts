/**
 * Tombstone удалённой модели — почему он нужен и где живёт.
 *
 * `POST /api/v2/models/fetch` — **синхронизация** каталога с провайдером: она
 * создаёт всё, что провайдер перечислил, и потому удалённую модель немедленно
 * воссоздавала (пользователь удаляет модель, жмёт «Обновить» — она снова в
 * списке). Отличить «новую» модель от «удалённой вручную» по самому каталогу
 * нельзя: у провайдера модель никуда не делась.
 *
 * Поэтому удаление оставляет **надгробие** (`RemovedModelRecord`) в отдельном
 * хранилище: синхронизация пропускает такие id и отдаёт счётчик
 * `skipped_removed`. Явное создание модели с тем же id через `POST /models`
 * снимает надгробие — «пользователь передумал» обслуживается тем же путём, что
 * и раньше (ручная запись документа модели).
 *
 * Хранилище — **порт** (`DocumentRepository`, ADR-096, инвариант 2): файловая
 * реализация — `JsonStore` (`<dataDir>/model-removals/<provider>/<model>.json`),
 * in-memory — `MemoryDocumentRepository`, PostgreSQL — тот же generic
 * документный порт с kind `model-removal`. Сырой записи мимо `StorageContext`
 * нет.
 */
import type { ModelConfig } from '@itphx/synth-shared';

/** Запись «модель удалена вручную» (tombstone). */
export interface RemovedModelRecord {
  /** id модели в каталоге инстанса (`<provider>/<model>`) — он же ключ порта. */
  id: string;
  /** Провайдер модели (группировка/каскад при удалении провайдера). */
  provider: string;
  /** Идентификатор модели у провайдера (`ModelConfig.name`). */
  name: string;
  /** Когда удалили (ISO). */
  removedAt: string;
}

/** Подкаталог файлового хранилища надгробий (`storage.dataDir`). */
export const MODEL_REMOVALS_SUBDIR = 'model-removals';

/** Надгробие по документу модели. */
export function removedModelRecord(model: Pick<ModelConfig, 'id' | 'provider' | 'name'>, removedAt: string): RemovedModelRecord {
  return {
    id: model.id,
    provider: model.provider ?? '',
    name: model.name ?? '',
    removedAt,
  };
}
