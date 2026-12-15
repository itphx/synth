/**
 * Миграция 064_plugin_lock_registry — npm-реестр источника в lock-файле
 * плагинов (ADR-090).
 *
 * `registry text` — нормализованный URL npm-реестра, из которого установлен
 * плагин (`source = 'npm'`). Нужен для доверия по адресу реестра
 * (`plugins.trustedRegistries`) и обновления из того же реестра. У прочих
 * источников и legacy-записей колонка `NULL` (поле в домене отсутствует).
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) — повторное применение безопасно.
 */

export const MIGRATION_064_PLUGIN_LOCK_REGISTRY = `
-- Реестр npm-источника плагина (нормализованный URL).
ALTER TABLE plugin_lock ADD COLUMN IF NOT EXISTS registry text;
`;

export const MIGRATION_064_NAME = '064_plugin_lock_registry';
