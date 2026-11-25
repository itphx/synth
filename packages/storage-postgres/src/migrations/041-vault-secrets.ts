/**
 * Миграция 041_vault_secrets — единый слой секретов (PROP-145 шаг 1b; ADR-096 —
 * домен работает только через порты, ADR-097 — драйвер слоя хранения).
 *
 * Одна таблица `vault_secrets` на все скоупы: **скоуп входит в ключ**
 * (`(scope_kind, scope_id, id)`), потому что запись адресуется парой
 * `(scope, scopeId)` + id (см. `storage/ports/vault-secret-repository.ts`).
 * Шардить по таблицам незачем: разделение по строкам бесплатно, а
 * `ON DELETE`/retention/аудит — общие (прецедент — `external_credentials`).
 *
 * Колонки:
 * - `scope_kind` — `'instance'` | `'project'`; `scope_id` — пустая строка для
 *   instance и `projectId` для проектного секрета (пользовательского скоупа нет:
 *   в standalone владелец один, в managed граница — проект, ADR-140);
 * - `material` — готовый материал: `enc:v1:…` (AES-256-GCM, мастер-ключ, ADR-076)
 *   либо необратимый `hash:sha256:…` (`kind: 'hash'` — только `verify`);
 *   plaintext в БД не попадает никогда;
 * - `refresh_enc` — зашифрованный refresh-токен (`kind: 'oauth2'`): OAuth —
 *   частный случай секрета, а не отдельное хранилище;
 * - `kind_spec` — параметры использования **без значения** (`header`/`prefix`
 *   для `token`, `provider`/`scopes` для `oauth2`, `username` для `basic`);
 * - `expires_at` — срок действия материала **строкой ISO-8601** (а не
 *   `timestamptz`): модель и обе существующие реализации (файловая, в-памяти)
 *   хранят и отдают это поле как есть, включая date-only форму (`2027-01-01`);
 *   `timestamptz` нормализовал бы её в полночь UTC и сломал бы паритет выдачи
 *   между backend'ами;
 * - `rotated_at`/`last_used_at` — провенанс (`lastUsedAt` — best-effort `touch`);
 * - `created_by` — `null` для системных/сервисных записей.
 *
 * Имя уникально **в скоупе** (`UNIQUE (scope_kind, scope_id, name)`) — тот же
 * контракт, что у файловых шардов; нарушение транслируется портом в
 * `duplicate_name`. `CHECK` держит домен скоупа (`instance`|`project`) на уровне
 * БД: испорченная строка не может быть переинтерпретирована как чужой скоуп.
 * FK нет (паритет с файловыми реализациями): удаление проекта чистит проектный
 * скоуп отдельно, а не каскадом БД.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) — повторное применение безопасно.
 */

export const MIGRATION_041_VAULT_SECRETS = `
-- PROP-145 (шаг 1b): единый слой секретов (vault) — один скоуп в ключе.
CREATE TABLE IF NOT EXISTS vault_secrets (
  scope_kind     text NOT NULL,
  scope_id       text NOT NULL,
  id             text NOT NULL,
  name           text NOT NULL,
  kind           text NOT NULL,
  material       text NOT NULL,
  refresh_enc    text,
  kind_spec      jsonb,
  expires_at     text,
  rotated_at     timestamptz,
  last_used_at   timestamptz,
  created_by     text,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  PRIMARY KEY (scope_kind, scope_id, id),
  UNIQUE (scope_kind, scope_id, name),
  CHECK (scope_kind IN ('instance', 'project'))
);
CREATE INDEX IF NOT EXISTS vault_secrets_scope_idx ON vault_secrets (scope_kind, scope_id);

COMMENT ON TABLE vault_secrets IS 'PROP-145: единый слой секретов (vault); ключ — (scope_kind, scope_id, id), имя уникально в скоупе';
COMMENT ON COLUMN vault_secrets.scope_kind IS 'PROP-145: скоуп записи — instance (инстанс) либо project (проект)';
COMMENT ON COLUMN vault_secrets.scope_id IS 'PROP-145: идентификатор скоупа: пустая строка для instance, projectId для project';
COMMENT ON COLUMN vault_secrets.id IS 'PROP-145: идентификатор секрета (sec_…), генерирует хранилище';
COMMENT ON COLUMN vault_secrets.name IS 'PROP-145: человекочитаемое имя, уникальное в скоупе';
COMMENT ON COLUMN vault_secrets.kind IS 'PROP-145: вид секрета — token/oauth2/basic/keypair/pem/dsn/hash';
COMMENT ON COLUMN vault_secrets.material IS 'PROP-145: материал enc:v1:… (AES-256-GCM, мастер-ключ) либо необратимый hash:sha256:…; plaintext не хранится';
COMMENT ON COLUMN vault_secrets.refresh_enc IS 'PROP-145: зашифрованный refresh-токен (enc:v1:…), только для kind=oauth2';
COMMENT ON COLUMN vault_secrets.kind_spec IS 'PROP-145: параметры использования без значения (header/prefix, provider/scopes, username)';
COMMENT ON COLUMN vault_secrets.expires_at IS 'PROP-145: срок действия материала строкой ISO-8601 (паритет с файловой и in-memory реализациями, допускается date-only)';
COMMENT ON COLUMN vault_secrets.rotated_at IS 'PROP-145: момент последней замены материала (ротация значения)';
COMMENT ON COLUMN vault_secrets.last_used_at IS 'PROP-145: последнее использование (best-effort, touch)';
COMMENT ON COLUMN vault_secrets.created_by IS 'PROP-145: кто создал запись (null — системная/сервисная запись)';
COMMENT ON COLUMN vault_secrets.created_at IS 'PROP-145: создание записи';
COMMENT ON COLUMN vault_secrets.updated_at IS 'PROP-145: последнее изменение записи';
`;
