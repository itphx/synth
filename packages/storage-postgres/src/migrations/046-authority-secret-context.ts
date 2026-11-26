/**
 * Миграция 046_authority_secret_context — контекст использования секрета в
 * записи журнала решений Authority-слоя (PROP-145, фаза 5d; ADR-106, ADR-097 —
 * драйвер слоя хранения).
 *
 * Вид цели `secret` (действие `use`) описывает ресурс vault, а не вызов
 * инструмента: у решения есть назначение использования (`mcp`, `provider`,
 * `webhook`, `proxy`, `tls`, `obfuscation`) и скоуп записи. Это **не** `reason`
 * (причина решения остаётся машинным кодом `unknown`/`explicit`/`no_grant`) и
 * не часть `target` (там имя записи в скоупе —
 * `secret:project/<projectId>/<имя>`).
 *
 * **Значения секрета в колонке нет и быть не может** — только назначение и
 * скоуп (`{purpose, scope, projectId?}`); колонка nullable: у остальных целей
 * контекста использования секрета не существует.
 *
 * Миграция аддитивна и идемпотентна (`IF NOT EXISTS`): ничего не переписывает
 * и не удаляет — паритет с файловой реализацией, где `secret` пишется полем
 * JSONL-записи.
 */

export const MIGRATION_046_AUTHORITY_SECRET_CONTEXT = `
-- PROP-145 (фаза 5d): назначение и скоуп записи vault в решении по цели 'secret'.
ALTER TABLE authority_decisions ADD COLUMN IF NOT EXISTS secret_context jsonb;

COMMENT ON COLUMN authority_decisions.secret_context IS 'PROP-145 (фаза 5d): контекст использования секрета — {purpose, scope, projectId?} для цели secret; значения секрета нет';

-- Разбор решений по назначению («кому разрешено подставлять секрет в MCP») и
-- обход журнала по цели: цель уже содержит имя записи в скоупе.
CREATE INDEX IF NOT EXISTS authority_decisions_secret_purpose_idx
  ON authority_decisions ((secret_context->>'purpose'));
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_046_NAME = '046_authority_secret_context';
