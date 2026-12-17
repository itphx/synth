# Секреты vault (ADR-151)

Порт `secrets` — `vault_secrets` (`scope_kind`/`scope_id`/`id`, `UNIQUE(scope_kind,scope_id,name)`, `description` с миграции `042`); SSH-ключи и вебхуки хранят только `secret_ref` (`044`, `045`), legacy-колонки (`private_enc`/`passphrase_enc`, `secret_enc`) оставлены nullable для чтения; журнал Authority — `secret_context jsonb` (`046`). Значения не дублируются в БД — драйвер вызывает крипто/фасады core ленивым `import()`.
