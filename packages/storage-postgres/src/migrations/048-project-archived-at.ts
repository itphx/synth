/**
 * Миграция 048_project_archived_at — архив проектов (PROP-154, Ф1; ADR-089 —
 * паритет с `sessions.archived_at`).
 *
 * Зачем: у проектов не было признака архива (в отличие от сессий, где
 * `archived_at` уже есть — автоархивация ephemeral по TTL). Архив — свойство
 * объекта (видно всем, не per-user): `archived_at IS NOT NULL` → проект в
 * архиве, read-only (guard на фабрике проектов, whitelist — перенос проекта),
 * в списках по умолчанию скрыт (`includeArchived`), секция «Архив проектов»
 * в дереве слева.
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`, индекс `IF NOT
 * EXISTS`): ни одной строки не переписывает; `NULL` у существующих проектов =
 * «не архивирован».
 */

export const MIGRATION_048_PROJECT_ARCHIVED_AT = `
-- PROP-154 (Ф1): момент архивации проекта (NULL — не архивирован).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Выборка «Архив проектов» (только архивные) и фильтр «без архива» по умолчанию.
CREATE INDEX IF NOT EXISTS projects_archived_at_idx ON projects (archived_at) WHERE archived_at IS NOT NULL;

COMMENT ON COLUMN projects.archived_at IS 'PROP-154 (Ф1): момент архивации проекта (NULL — не архивирован); архив — read-only (guard на фабрике, whitelist — перенос проекта)';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_048_NAME = '048_project_archived_at';
