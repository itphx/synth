/**
 * Миграция 065_project_invariants_list — список инвариантов проекта.
 *
 * Зачем: инварианты переезжают из одной строки в список элементов с id/автором/
 * временем (`Project.invariantsList`). `projects.invariants` (производная
 * строка) остаётся колонкой для совместимости; `invariants_list` — источник
 * истины (`jsonb`-массив). `NULL` = список ещё не материализован (legacy:
 * текст лежит в `invariants`).
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): существующие строки
 * не переписываются.
 */

export const MIGRATION_065_PROJECT_INVARIANTS_LIST = `
-- Список инвариантов проекта (jsonb-массив элементов; NULL — legacy).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invariants_list jsonb;

COMMENT ON COLUMN projects.invariants_list IS 'Список инвариантов проекта (массив {id,text,createdBy?,createdAt?,updatedBy?,updatedAt?}); NULL — legacy-проект (текст в invariants)';
`;

/** Откат миграции (drop column) — для ручных процедур. */
export const MIGRATION_065_DOWN = `
ALTER TABLE projects DROP COLUMN IF EXISTS invariants_list;
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_065_NAME = '065_project_invariants_list';
