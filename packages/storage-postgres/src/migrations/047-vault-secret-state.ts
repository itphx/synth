/**
 * Миграция 047_vault_secret_state — состояние записи vault (ADR-151, ADR-097 —
 * драйвер слоя хранения).
 *
 * Зачем:
 * - **запись без значения** (агент создаёт секрет и просит человека вписать
 *   значение): `material` становится nullable — `NULL` означает «значения ещё
 *   нет» (`pending`, паритет с файловой и in-memory реализациями, где поля
 *   просто нет);
 * - **отзыв** записи: отдельная колонка `revoked_at timestamptz` (NULL — записи
 *   не отзывали). Материал при отзыве **сохраняется**: `restore` возвращает
 *   запись в строй без перевыпуска значения.
 *
 * Состояние (`pending`/`active`/`expired`/`revoked`) в БД **не хранится** — это
 * вычисляемая величина (`resolveVaultSecretState` в shared): `expired` следует
 * из `expires_at`, `pending` — из `material IS NULL`, `revoked` — из
 * `revoked_at`. Одно поле-источник правды на каждый признак исключает
 * расхождение «отозван, но помечен активным».
 *
 * Миграция аддитивна и идемпотентна (`IF NOT EXISTS` / `DROP NOT NULL`
 * безвреден при повторе): ни одной строки не переписывает и не удаляет —
 * `NULL` в `revoked_at` у существующих записей = «не отозвана».
 */

export const MIGRATION_047_VAULT_SECRET_STATE = `
-- ADR-151: материал может отсутствовать — запись создана без значения (pending).
ALTER TABLE vault_secrets ALTER COLUMN material DROP NOT NULL;

-- ADR-151: момент отзыва записи (NULL — не отозвана); материал сохраняется.
ALTER TABLE vault_secrets ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

COMMENT ON COLUMN vault_secrets.material IS 'ADR-151: материал (enc:v1:… / hash:sha256:…); NULL — значения ещё нет (состояние pending)';
COMMENT ON COLUMN vault_secrets.revoked_at IS 'ADR-151: момент отзыва записи (NULL — не отозвана); материал при отзыве не удаляется';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_047_NAME = '047_vault_secret_state';
