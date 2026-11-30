/**
 * Миграция 051_session_archived_by_project — маркер каскадного архива (PROP-154, Ф4).
 *
 * Зачем: `POST /projects/:id/archive` архивирует и сессии проекта (каскад), а
 * `POST /projects/:id/unarchive` поднимает **только** те из них, которые погасил
 * сам каскад. Маркер — единственный способ отличить каскадный архив от ручного:
 * без него выход из архива проекта «выбрасывал» бы наверх сессии, которые
 * человек заархивировал осознанно.
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): `false` (и legacy-строки
 * без значения) = «не каскадная». Паритет с файловым backend, где поля просто нет
 * (`undefined`) — оба состояния читаются одинаково.
 */

export const MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT = `
-- PROP-154 (Ф4): сессию погасил каскад архивации проекта (false — ручной архив/активна).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS archived_by_project boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN sessions.archived_by_project IS 'PROP-154 (Ф4): сессия заархивирована каскадом архивации проекта (POST /projects/:id/archive); снимается вместе с archived_at при разархивации сессии/проекта; у ручного архива — false';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_051_NAME = '051_session_archived_by_project';
