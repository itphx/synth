/**
 * Миграция 044_ssh_key_secret_ref — ссылка SSH-ключа на vault-секрет с материалом
 * (PROP-145, фаза 5a; ADR-097 — драйвер слоя хранения).
 *
 * До фазы материал ключа лежал в самой строке (`ssh_keys.private_enc`,
 * `passphrase_enc` — AES-256-GCM). Фаза переводит его в единый слой секретов
 * (таблица `vault_secrets`, миграция 041): в строке ключа остаётся только ссылка
 * `{ scope: 'instance', secretId }` (`secret_ref jsonb`), а `private_enc`/
 * `passphrase_enc` становятся **nullable** — у переехавших ключей их нет.
 *
 * Почему nullable, а не удаление колонок: legacy-строки работают прежним путём
 * (чтение с предупреждением «перенесите»), а миграция значений идёт отдельным
 * идемпотентным шагом (`migrateSshKeysToVault`) — DDL-миграция схемы не должна
 * молча терять материал ключей, которые ещё не проверены человеком.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`; `DROP NOT NULL` повторяемо) и аддитивна:
 * ничего не переписывает и не удаляет.
 */

export const MIGRATION_044_SSH_KEY_SECRET_REF = `
-- PROP-145 (фаза 5a): ссылка SSH-ключа на запись vault с материалом ключа.
ALTER TABLE ssh_keys ADD COLUMN IF NOT EXISTS secret_ref jsonb;

COMMENT ON COLUMN ssh_keys.secret_ref IS 'PROP-145: ссылка на запись vault с материалом SSH-ключа ({scope, secretId}); приватный ключ и passphrase в строке не хранятся';

-- Материал переехавших ключей — в vault: legacy-колонки допускают NULL.
ALTER TABLE ssh_keys ALTER COLUMN private_enc DROP NOT NULL;
ALTER TABLE ssh_keys ALTER COLUMN passphrase_enc DROP NOT NULL;

COMMENT ON COLUMN ssh_keys.private_enc IS 'PROP-145 (legacy): зашифрованный приватный ключ; NULL у ключей, переехавших в vault (secret_ref)';
COMMENT ON COLUMN ssh_keys.passphrase_enc IS 'PROP-145 (legacy): зашифрованная passphrase; NULL у ключей, переехавших в vault (secret_ref)';
`;
