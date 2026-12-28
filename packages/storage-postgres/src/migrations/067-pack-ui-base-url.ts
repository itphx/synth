/**
 * Миграция 067_pack_ui_base_url — адрес стенда UI аддона в записи пака.
 *
 * Зачем: PROP-165 §3 — прокси UI-панелей аддонов (`/api/v2/addons/:name/ui/*`)
 * ходит только на зарегистрированный `uiBaseUrl` (SSRF-allowlist). Поле живёт
 * в записи реестра установок (не в манифесте: у dev/test/prod разные хосты).
 * Без колонки backend `postgres` молча терял бы его при чтении (паритет с
 * файловым хранилищем: `PackInstallation.uiBaseUrl`).
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): `NULL` = адрес не
 * задан (прокси отвечает 404) — ровно как `undefined` в файловом backend.
 */

export const MIGRATION_067_PACK_UI_BASE_URL = `
-- PROP-165: адрес стенда UI аддона (http(s), без завершающего '/').
ALTER TABLE pack_installations ADD COLUMN IF NOT EXISTS ui_base_url text;

COMMENT ON COLUMN pack_installations.ui_base_url IS 'PROP-165: адрес стенда UI аддона для прокси /api/v2/addons/:name/ui/* (http(s), без завершающего /); NULL — не задан';
`;

/** Откат миграции (drop column) — для ручных процедур. */
export const MIGRATION_067_DOWN = `
ALTER TABLE pack_installations DROP COLUMN IF EXISTS ui_base_url;
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_067_NAME = '067_pack_ui_base_url';
