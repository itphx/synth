/**
 * Миграция 045_webhook_secret_ref — ссылка подписки webhook на vault-секрет со
 * signing-значением (PROP-145, фаза 5b; ADR-097 — драйвер слоя хранения).
 *
 * До фазы значение подписи лежало в самой строке (`webhooks.secret_enc`, bytea,
 * AES-256-GCM). Фаза переводит его в единый слой секретов (таблица
 * `vault_secrets`, миграция 041): в строке остаются только ссылка
 * `{ scope: 'instance', secretId }` (`secret_ref jsonb`) и `secret_prefix`
 * (префикс для UI, секретом не является), а `secret_enc` становится
 * **nullable** — у переехавших подписок его нет.
 *
 * Почему nullable, а не удаление колонки: legacy-строки работают прежним путём
 * (чтение с предупреждением «перенесите»), а миграция значений идёт отдельным
 * идемпотентным шагом (`migrateWebhookSecretsToVault`) — DDL-миграция схемы не
 * должна молча терять значение подписи, которую ещё не проверил человек.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`; `DROP NOT NULL` повторяемо) и
 * аддитивна: ничего не переписывает и не удаляет.
 */

export const MIGRATION_045_WEBHOOK_SECRET_REF = `
-- PROP-145 (фаза 5b): ссылка подписки webhook на запись vault со signing-секретом.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS secret_ref jsonb;

COMMENT ON COLUMN webhooks.secret_ref IS 'PROP-145: ссылка на запись vault со signing-секретом подписки ({scope, secretId}); секрет в строке не хранится';

-- Материал переехавших подписок — в vault: legacy-колонка допускает NULL.
ALTER TABLE webhooks ALTER COLUMN secret_enc DROP NOT NULL;

COMMENT ON COLUMN webhooks.secret_enc IS 'PROP-145 (legacy): зашифрованный signing-секрет; NULL у подписок, переехавших в vault (secret_ref)';

-- Поиск «кто ещё ссылается на этот vault-секрет» при удалении подписки.
CREATE INDEX IF NOT EXISTS webhooks_secret_ref_idx ON webhooks ((secret_ref->>'secretId'));
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_045_NAME = '045_webhook_secret_ref';
