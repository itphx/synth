/**
 * Миграция 043_session_obfuscation_refs — ссылки обфускации сессии (PROP-145,
 * шаг 4a; ADR-097 — драйвер слоя хранения).
 *
 * Носитель «плейсхолдер → ссылка на запись vault» (`Session.obfuscationRefs`):
 * значение секрета в документе сессии **не** хранится — только скоуп и id
 * записи, значение раскрывается на границе (деобфускация) через vault.
 *
 * Колонка **nullable и без `DEFAULT`**: у существующих сессий ссылок нет
 * (`NULL` → «поля нет» в доменной модели; работает legacy-карта
 * `obfuscation_map` того же документа — паритет с файловой и in-memory
 * реализациями, где поле просто отсутствует).
 *
 * Миграция идемпотентна (`ADD COLUMN IF NOT EXISTS`) и аддитивна: ничего не
 * переписывает и не удаляет — повторное применение безопасно.
 */

export const MIGRATION_043_SESSION_OBFUSCATION_REFS = `
-- PROP-145 (шаг 4a): ссылки обфускации сессии (плейсхолдер → запись vault).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS obfuscation_refs jsonb;

COMMENT ON COLUMN sessions.obfuscation_refs IS 'PROP-145: карта «плейсхолдер → ссылка на запись vault» (scope/projectId/secretId); значения секретов не хранятся';
`;
