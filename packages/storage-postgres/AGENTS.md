## Роль и границы

Опциональный in-tree драйвер **слоя хранения** (класс расширения `storage`,
ADR-097): реализация доменных портов `StorageContext` (`packages/core/src/storage/ports/*`)
поверх PostgreSQL. Второй (selectable) backend — не замена файлового
(`file` остаётся дефолтом standalone/локального home, ADR-005).

- Публичная функция — `createPostgresStorage(config): Promise<StorageContext>`
  (форма — ADR-096 §«Решение»). Как и `createStorageContext`, она **не** создаёт
  модульных синглтонов: каждый вызов возвращает собранный контекст.
- `@itphx/synth-shared` — **обычная зависимость** (`dependencies`): доменные типы
  и утилиты (`Session`/`Message`/`Project`/`ProfileData`, `generateId`/`nowISO`,
  `normalizeIconKey`/`normalizeColorKey`, `makeTextPart`/`buildContentFromParts`,
  реестры/константы `SKILL_NAME_*`, `MCP_REGISTRY_SCHEMA_VERSION`, `GlobalRole`)
  импортируются **статически**. Цикла нет: `shared → driver`.
- **Синхронные данные core — инъекция, а не обход `exports`-карты.** Sync-геттеры
  портов (`secretPatterns`/`protectedPaths`/`dictionaries`) работают на горячем
  пути и не могут ждать I/O или ленивый `import()`. Core собирает эти значения у
  себя (`DEFAULT_PATTERNS`, `definitions/protected-paths.json`, системный
  `DictionaryStore`) в `packages/core/src/storage/storage-context.ts` и передаёт
  драйверу в конфиге (поле `coreSync` → `PortDeps.coreSync`); при прямом вызове
  `createPostgresStorage` (контрактный suite, внешний потребитель) тот же набор
  собирается ленивым `import('@itphx/synth-core')` в `ports/core-sync.ts`.
  `createRequire`/`import.meta.resolve`-трюки и зависимость от версии Node
  запрещены.
- `@itphx/synth-core` — **`peerDependencies` + `devDependencies`**. Импорт типов
  портов/`StorageContext` — только `import type`. Это разрывает цикл core ↔ драйвер:
  core держит драйвер в `optionalDependencies` и подключает его динамическим
  `import()` по `storage.backend === 'postgres'`, бандлить драйвер в `cli.js` нельзя.
  Цикл **намеренный** и разрешён `ignoreWorkspaceCycles: true` в корневом
  `pnpm-workspace.yaml` (pnpm ≥12 иначе роняет рекурсивные `pnpm typecheck`/`lint`/`test`
  с `ERR_PNPM_TASK_CYCLE`; между задачами зависимостей нет).
  **Осознанное исключение** (сужено ADR-116): `blobs` — файловый порт **по
  конструкции** (байты вложений, артефактов, содержимого скиллов и логов живут на
  томе, в БД только `blob_refs`), поэтому `storage-context.ts` импортирует core
  рантаймом — но только точечно: `FileBlobStore` + `prepareBlobRoot`/`blobRootPath`
  (корень `{dataDir}/blobs`) и `ContextConfig` (резолвер каталога системных
  промптов образа, `prompts/` → fallback `dist/prompts/`). Файловый контекст
  (`createFileStorage`) драйвер **не собирает**; `packs`/`skills`/`contextFiles`/
  legacy `pipelines` — SQL (ADR-116). Порты БД тянутся core'ом динамически
  (`import()` по строке), статической зависимости core от драйвера нет. Runtime-хелперы
  core (доменные ошибки, крипто) в остальных портах грузятся **ленивым**
  `import()` внутри async-методов.
- `pg` — **`optionalDependencies`**: отсутствие драйвера не ломает импорт модуля
  (`pool.ts` подключает его лениво, `import()` внутри функции), а standalone/локальный
  home не тянут БД. Типы — `@types/pg` в `devDependencies`.

## Текущий статус

Полный статус портов и таблиц — [docs/storage-postgres/status.md](../../docs/storage-postgres/status.md).

## TLS соединения с PostgreSQL (ADR-099 × ADR-097)

Детали — [docs/storage-postgres/tls.md](../../docs/storage-postgres/tls.md).

## Известные расхождения / ограничения

Детали — [docs/storage-postgres/limitations.md](../../docs/storage-postgres/limitations.md).

## Критерий приёмки

Детали — [docs/storage-postgres/acceptance.md](../../docs/storage-postgres/acceptance.md).

## Тесты и сборка

- Тесты колокейт: `src/**/*.test.ts` (Vitest); `pnpm --filter @itphx/synth-storage-postgres test`.
- **Интеграционный smoke-тест** (`src/postgres.integration.test.ts`) гейтится env
  `SYNTH_TEST_POSTGRES_DSN`: без него — `describe.skip`. С DSN — прогон против
  dev-Postgres: каждый тест создаёт **уникальную схему** (`synth_test_<random>`) +
  миграции, `afterEach` — `DROP SCHEMA … CASCADE`. Проверяет подключение,
  применение/идемпотентность миграций, fail-closed «версия новее», сборка
  контекста (реализованные порты отвечают, `blobs` — файловый по конструкции).
  **Контрактный прогон портов** живёт в core — `packages/core/src/storage/contract/postgres.test.ts`
  (тот же гейт `SYNTH_TEST_POSTGRES_DSN`, уникальная схема на каждый `make()`,
  `vi.setConfig({ testTimeout: 30000 })` — миграции под параллельной нагрузкой):
  проходят **все** блоки контрактного suite (48 доменных портов; `models`/`agents`
  идут тем же блоком `DocumentRepository`, что `providers`, поэтому блоков меньше, чем портов;
  `AnalyticsRollupRepository` — 11 блоков,
  `PluginLockRepository` — 10 блоков, `PluginAuditRepository` — 7 блоков,
  `ExternalCredentialRepository` — 13 блоков).
  Пример: `SYNTH_TEST_POSTGRES_DSN="postgres://synth:<pw>@127.0.0.1:5432/synth_test" pnpm --filter @itphx/synth-storage-postgres test`.
- Сборка: `pnpm --filter @itphx/synth-storage-postgres build` (`tsc -p tsconfig.build.json`);
  порядок релизной сборки — `shared → core → storage-postgres → ui → sdk → synth`
  (`scripts/build.sh`, `build:release`), публикации — `scripts/publish*.sh`.

## Секреты vault (ADR-151)

Детали — [docs/storage-postgres/vault.md](../../docs/storage-postgres/vault.md).

## Чего не делать

- Не импортировать `pg` на верхнем уровне модуля (только ленивый `import()` внутри функции).
- Не тянуть core рантаймом шире точечного исключения ADR-116 в `storage-context.ts`
  (`FileBlobStore` + `prepareBlobRoot`/`blobRootPath`, `ContextConfig` для каталога
  системных промптов; файловый контекст `createFileStorage` не собирать) — типы и
  прочее только `import type`.
- Не добавлять собственных точек сборки хранения мимо `StorageContext`/портов (ADR-096).
- Не дублировать `local home`/файловые пути: драйвер получает `dataDir` из общего `StorageContextConfig`.
- Не хранить SQL-миграции как внешние ассеты — только inline TS-строки
  (`files: ["dist"]` публикуется без шага копирования).
