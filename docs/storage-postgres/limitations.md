# Известные расхождения / ограничения

- **Sync-геттеры — процесс-локальный кэш.** `secretPatterns`/`protectedPaths`/
  `dictionaries` читаются синхронно из памяти; override прогревается из БД
  best-effort при сборке контекста и поддерживается **write-through** при
  мутациях. Правки override **другим процессом/инстансом** видны только после
  рестарта (кэш не инвалидируется по БД); короткое окно сразу после старта может
  отдать системный дефолт до завершения прогрева. Override хранится в
  `settings(key text PK, value jsonb)` — это соответствует замыслу порта
  («секции — в ключ-значение сторе»).
- **Retention `dedup` не реализован**: в порту `DedupRepository` нет метода
  prune (`seed` — no-op, durable-бэкенд хранит ключи сам), поэтому таблица
  `dedup` растёт без очистки.
- **Жизненный цикл `pg_trgm` при по-тестовой схеме** (воспроизведено на живом
  PostgreSQL 17 в контейнере `postgres:17-alpine`): миграция `001_init` делает
  `CREATE EXTENSION IF NOT EXISTS pg_trgm`, и при `search_path = <тестовая схема>`
  расширение создаётся **внутри** неё. Контрактный suite чистит состояние через
  `DROP SCHEMA … CASCADE` — это роняет расширение, следующая тестовая схема
  создаёт его заново, а закэшированный lookup опкласса `gin_trgm_ops` указывает на
  удалённый oid → падение с
  `operator class "gin_trgm_ops" does not exist for access method "gin"`
  (воспроизводится **без** кода слоя плагинов — это не регрессия Ф1/Ф2).
  **Обход:** расширение создаётся один раз **вне** тестовой схемы —
  `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;` в базе прогона; тогда
  `DROP SCHEMA … CASCADE` его не трогает, а `search_path = <схема>, public`
  находит опкласс. С этим обходом весь контрактный suite core проходит против
  живой БД (в т.ч. `PG → PluginLockRepository` — 10/10,
  `PG → PluginAuditRepository` — 7/7, `PG → ExternalCredentialRepository` — 13/13).
