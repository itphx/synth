/**
 * Миграция 058_blob_refs_size — размер объекта в учёте ссылок (квота
 * staging-загрузок на владельца, находка аудита раунда 4 §7).
 *
 * Зачем: квота `attachments.maxStagingBytesPerOwner` считается по учёту ссылок
 * (`ownerKind:'staging'`), а не обходом blob-каталога. Для этого у записи должен
 * быть размер объекта: `staging`-ссылка пишется загрузкой, где размер уже
 * известен (`size`), а удаление/GC освобождает расход.
 *
 * Колонка `bigint` и nullable: у ссылок, записанных до появления поля
 * (`message`/`pipeline-run`/`skill`/`process` и legacy-`staging`), размера нет —
 * счётчик объектов от этого не страдает, байты таких записей считаются нулём
 * (миграция не бэкфилит: настоящий размер в БД взять неоткуда — он в blob'е).
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) и аддитивна — повторное применение
 * безопасно.
 */

export const MIGRATION_058_BLOB_REFS_SIZE = `
-- Размер объекта, байт: расход владельца для квоты staging-загрузок.
ALTER TABLE blob_refs ADD COLUMN IF NOT EXISTS size bigint;

COMMENT ON COLUMN blob_refs.size IS 'Квота staging-загрузок (аудит раунда 4 §7): размер объекта, байт (пишет staging-загрузка); NULL — неизвестен (legacy-ссылка)';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_058_NAME = '058_blob_refs_size';
