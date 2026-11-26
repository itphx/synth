# PROP-145: Vault — секреты инстанса и проекта вместо «OAuth-хранилища»; OAuth — частный случай

> **Статус:** 🧩 Предложение — ввести единый слой секретов (vault): запись с материалом (`enc:v1:`), видом (`token`/`oauth2`/`hash`/`pem`/`keypair`/`basic`/`dsn`) и **скоупом `instance | project`**; потребители ссылаются на секрет по id, значение живёт только в vault. OAuth-доступ становится одним из видов (`oauth2`), а не отдельной подсистемой. Право использования — шов `canUseSecret` (скоуп + роль), который позже может быть подкреплён сужающим решением Authority-слоя (ADR-106). Пользовательский скоуп секретов **не вводится** (решение владельца 2026-11-25).
> **Решение до:** 2027-01-15
> **Дата:** 2026-11-25
> **Связано:** [ADR-105](./adr-105-external-credentials.md) (внешние доступы — поглощается этим решением), [ADR-106](./adr-106-authority-layer.md) (полномочия как контент), [ADR-096](./adr-096-storage-layer.md) (порты хранения), [ADR-140](./adr-140-project-access-sharing.md) (доступ к проекту как граница), [ADR-040](./adr-040-sessions-without-project.md) (сессии без проекта), [ADR-091](./adr-091-backup-restore-transfer.md) (бэкап/перенос), [ADR-036](./adr-036-llm-gateway.md) (обфускация), [ADR-148](./adr-148-history-storage-page.md) (точечные мутации, а не документ), [ADR-099](./adr-099-egress-tls-trust.md) (прокси/TLS), [PROP-144](./prop-144-mcp-events-extension.md), [PROP-146](./prop-146-mcp-project-scope-isolation.md) (проектные MCP-серверы — соседняя работа)

## Контекст

Инвентаризация (2026-11-25, по коду) показала: «внешние доступы» — не слой секретов, а **один из потребителей**, которому дали собственную модель (OAuth-провайдер, `clientId`, `scopes`, authorize/device-флоу). Отсюда практическая невозможность выразить статический токен (GitVerse MCP) и системная картина:

| Способ обойтись с секретом | Что покрывает |
|---|---|
| `enc:v1:` (AES-256-GCM, `master.key`) | SSH-ключи, внешние доступы, signing-секреты вебхуков — **ровно три точки**; вебхуки при этом лежат **вне** `secrets/` и уходят в обычный бэкап |
| sha256-хеш (необратимо) | service-keys `synth_svc_…`, event binding keys `eak_…` |
| plaintext | 9 файлов в `secrets/` (`api-key`, `metrics-token`, `proxy-password`, `postgres-password`, `plugin-token`, `oauth/<p>.client_secret`, TLS PEM…) **и** четыре крупных класса в обычных JSON |

Крупнейшие plaintext-классы: ключи LLM-провайдеров (`{dataDir}/providers/<name>.json`, маска только в `GET /providers/:name`, а `POST/PATCH` возвращают значение), MCP-реестр `config.env`, `session.obfuscationMap` (плейсхолдер → **реальный секрет**), `metadata.secrets` сообщений.

Пять разных реализаций «env → файл → config» с разной семантикой (`crypto.ts:139-159`, `metrics/token.ts:55`, `config/resolve.ts:487-505`, `security/proxy-password.ts` + userinfo из URL профиля, `engine/oauth/client-secret.ts:72-87`, TLS `tls.ts:505-521`) — единого резолвера нет. Write-only семантика хаотична: статус-объекты без значения ↔ plaintext-эхо ↔ «положите файл руками». `synth secrets rotate` покрывает 3 точки из ~13. Периметр `protected-paths` закрывает только `{dataDir}/secrets` и `{dataDir}/security`.

Модель **владения** (`owner.kind: user|instance|local` + `projectId`) уже есть в `ExternalCredential`, но она не отвечает на вопрос «кто вправе использовать», а вопрос «кто распоряжается записью» решает через роли.

## Решения владельца (2026-11-25)

1. **Пользовательского скоупа секретов нет.** В standalone пользователь один (инвариант 19), в managed граница — проект (ADR-140). «Пользовательский секрет в общей сессии» не имеет чистой семантики: его либо видит второй участник, либо сессия ломается при смене владельца.
2. **Скоупы: `instance` и `project`.** Сессия без проекта (ADR-040) работает только с instance-секретами.
3. **Инстансный потребитель не видит проектные секреты** (fail-closed); проектный видит проектные + instance (проект работает поверх инстанса).
4. **OAuth — частный случай** (`kind: 'oauth2'`), а не отдельное хранилище.
5. **Обфускация — в скоупе сессии**: проектная сессия → `project`, инстансная → `instance`.

## Решение (форма)

### Модель записи

| Поле | Смысл |
|---|---|
| `id` | `sec_…` (генерирует хранилище) |
| `name` | человекочитаемое имя в скоупе (`gitverse-pat`, `proxy-corp`) |
| `description` | необязательное описание (до 500 символов): зачем секрет, где взять, кто владелец; отображается в карточке и участвует в поиске по списку (имя + описание) |
| `scope` | `instance` \| `project`; для `project` — `projectId` в ключе |
| `kind` | `token` \| `oauth2` \| `basic` \| `keypair` \| `pem` \| `dsn` \| `hash` |
| `material` | `enc:v1:…` (AES-256-GCM, `master.key`); для `hash` — необратимый sha256 |
| `meta` | `mask`, `expiresAt`, `rotatedAt`, `lastUsedAt`, `kindSpec` (для `token`: `header`/`prefix`, по умолчанию `Authorization`/`Bearer`; для `oauth2`: `provider`, `scopes`, `refreshEnc`) |
| `createdBy`, `createdAt`, `updatedAt` | провенанс |

Метаданные наружу — **никогда** значение: только `mask` (необратимая сводка шифротекста, как сейчас `maskExternalSecret`).

### Физическое хранение (шардинг по скоупу)

| Backend | Раскладка |
|---|---|
| file | `{dataDir}/vault/instance.json` · `{dataDir}/vault/project/<projectId>.json` (0600, каталог 0700, атомарная запись tmp→rename, ADR-005) |
| memory | одна карта с ключом `(scope, scopeId, id)` |
| PostgreSQL | одна таблица `vault_secrets` c `(scope_kind, scope_id, id)` в ключе + индексы `(scope_kind, scope_id)`, `(name)` в скоупе |

Почему шардинг, а не один файл: «удаляется вместе с проектом», «уезжает с проектом при экспорте», «не переписывать общий документ при удалении» — иначе это тот же класс проблемы, что вылечен в ADR-144. PG шардить по таблицам незачем: разделение по строкам бесплатно, а `ON DELETE`/retention/аудит — общие (прецедент — `external_credentials`).

Один `master.key` на все скоупы: отдельные ключи per-scope — сложность без выигрыша в границе доверия (это не новый периметр, а тот же инстанс). `SYNTH_SECRET_KEY` / `security.secretKey` остаются как есть.

### Ссылки из потребителей

| Потребитель | Сейчас | Станет |
|---|---|---|
| MCP-коннектор | `auth: { kind:'credential', credentialId }` | `auth: { kind:'secret', secretId, scope }` (совместимость: `credential` читается как `secret` при миграции) |
| LLM-провайдер | `apiKey` в `providers/<name>.json` (plaintext) | `apiKeyRef` (в файле остаётся только значение для `env`-синка и `mask`) |
| Вебхук | `secretEnc` в записи подписки | `secretRef` на vault (`kind:'pem'`/`token`) |
| Прокси-профиль | `{dataDir}/secrets/proxy/<name>.password` | `passwordRef`; TLS-материалы — `kind:'pem'` |
| TLS инстанса | файлы `{dataDir}/secrets/tls/*` | `materialRef` (файлы остаются как «материализация» для процессов — см. ниже) |
| Metrics-token, plugin-token, api-key, postgres-password | plaintext-файлы | `kind:'token'` в vault + режим «bootstrap из файла» для случая «до старта нужен файл» |
| Service-keys, event binding keys | `service-keys.json`, `events/api-keys.json` (sha256) | `kind:'hash'` (verify без reveal) |

**Исключения (материализация остаётся файлами)**: TLS PEM, читаемые чужими процессами (прокси-диспетчер, дочерние процессы), `postgres-password` (нужен до инициализации vault — курица/яйцо), `master.key` (корень доверия), executor-токен (живёт вне dataDir в контейнере). Для них vault — источник истины + явная запись «материализовано в файл N» (ротация обновляет и файл).

### Резолвер и приоритеты

Единый: `env (locked, read-only) > vault > config.yaml (legacy, deprecated) > default`. Запись — только в vault; попытка переопределить env-зафиксированное поле → `409 ENV_LOCKED`. `config.yaml` с plaintext-секретом читается (обратная совместимость), но `doctor` помечает его как deprecated и предлагает перенос.

### Право использования — шов `canUseSecret`

```ts
canUseSecret({ principal, secretRef: { scope, projectId?, id }, purpose }): 'allow' | 'deny'
```

Базовые правила (действуют сразу):
- `instance`: `ADMIN`/`LEAD` (standalone — владелец инстанса);
- `project`: участник проекта с правом **изменения** содержимого (`OWNER`/`EDITOR`, а также `LEAD`/`ADMIN`);
- инстансный потребитель проектные секреты не получает (fail-closed);
- сессия без проекта → только `instance`;
- отзыв/истечение → `deny` с машинным кодом (`revoked`, `expired`, `no_grant`).

Дальше (этап 2, отдельно) этот шов **подкрепляется** Authority-слоем (ADR-106): новый вид цели `secret` в `AUTHORITY_CORE_TARGET_KINDS` + действие `use`, гранты `allow`/`ask`/`deny` с `constraints` (`ttlMs`, `maxCount`, `requireConfirm`) — это и есть «личный PAT можно использовать коннектору X, не превращая его в общий». Включение — сначала `authority.shadow: true` (наблюдение), затем `enforced`; без базовых правил не запускать (слой по умолчанию выключен).

## Обфускация и история (входит в объём)

`session.obfuscationMap` сегодня — `плейсхолдер → реальное значение` в документе сессии. Станет `плейсхолдер → secretRef`; значение живёт в vault в скоупе сессии (`project`, если сессия в проекте; иначе `instance`). Подстановка на выходе — через vault с кэшем в памяти и инвалидацией по `secret.updated`. Экспорт/перенос без `--with-secrets` — только плейсхолдеры (текущая логика `stripSessionSecrets` сохраняется). `metadata.secrets` сообщений — тот же шов.

Риск, который надо покрыть тестом: LLM-запрос не должен уносить реальное значение (инвариант ADR-036) — проверка «в исходящем запросе нет ни одного значения из vault».

### Уточнения (решения владельца, 2026-11-25)

- **Границы маскирования** — исходящий LLM-контекст, результаты инструментов **и системные блоки промпта** (инструкции проекта, скиллы, файлы): значение из vault не должно попасть в промпт ни одним путём, даже если оно там оказалось не в пользовательской реплике.
- **Авто-захват в vault выключен по умолчанию.** Задетектированное значение, которого нет в vault, остаётся в `session.obfuscationMap` (как сегодня) и помечается как «не vault / на разбор»; запись в vault создаётся только при включённой опции `security.obfuscation.autoCapture: off | project | instance` (по умолчанию `off`), с дедупом по `sha256` значения, лимитом записей на скоуп и бейджем «авто» в разделе «Секреты». Причина: vault — управляемый человеком реестр (права `canUseSecret`, ротация, срок), авто-записи размывают его и накапливают мусор при ложных срабатываниях паттернов.
- **TTL авто-записей настраиваемый**, по умолчанию 30 дней: неиспользованная авто-запись удаляется (фоновая чистка/`doctor`), использованная живёт до ручного удаления.
- Значение из vault, уже присутствующее в реестре, при детекте получает ссылку `плейсхолдер → secretRef` — новых записей не создаётся.

## Альтернативы

| Вариант | Почему нет |
|---|---|
| Оставить `ExternalCredential`, добавив `kind:'token'` | Лечит один сценарий (GitVerse), оставляя 4 plaintext-класса, 5 резолверов и ротацию на 3 точки |
| Ввести `user`-скоуп «для порядка» | Не имеет чистой семантики в managed (решение владельца), в standalone дублирует instance |
| Отдельный ключ шифрования на скоуп | Сложность без границы доверия; ротация и бэкап усложняются кратно |
| Внешний KMS/Vault-коннектор | Возможное будущее для managed: `kind`-независимая точка «получить материал». Сейчас — `master.key`; интерфейс порта оставляет место |
| Хранить всё в одном файле | Проигрывает по удалению/экспорту проекта и по конкуренции записи (см. ADR-144) |

## Миграция

1. `secrets/oauth/credentials.json` → разбить по скоупу: `projectId` есть → `project`; `owner.kind='instance'` → `instance`; `user`/`local` → `instance` (повышение доступности — с отчётом в аудит и списком в `doctor`, подтверждение ADMIN/владельца).
2. `ssh_keys`, `webhook-secret` → переносятся как `kind:'keypair'`/`kind:'token'` (шифротекст уже `enc:v1:` — перепаковка не нужна, меняется только локация/метаданные). **Решение владельца (2026-11-25):** перенос SSH-ключей **отложен** до фазы 5 (вместе с вебхуками/прокси/TLS) и делается через фасад: `ssh_keys`/`secrets/ssh-keys` остаются точкой доступа для git-операций и связей с агентами (`ssh_key_agents`), хранилище — vault; до переезда ключи живут отдельным слоем (тот же `master.key`, `enc:v1:`, ротация общая).
3. `service-keys.json`, `events/api-keys.json` → `kind:'hash'` (перевыпуск не требуется, значения хешей переносятся).
4. Провайдеры (`apiKey`) → `kind:'token'` + `apiKeyRef`; `env`-синк сохраняется (значение из env пишется в vault при старте, как сейчас пишется в файл).
5. MCP `config.env` → ссылки на vault (снимает plaintext и побочно закрывает видимость `env` через `GET /mcp/registry`; см. PROP-146, там же — фаза 0 маскировки).
6. `obfuscationMap`/`metadata.secrets` → ссылки (ленивая миграция при чтении + фоновая чистка).
7. `doctor`-гейт: «plaintext-секретов нет» + «все ссылки разрешаются» + «ротация покрывает все записи, кроме `hash` (у них — перевыпуск)».

## Порядок работ

| Фаза | Содержание | Критерий |
|---|---|---|
| 1 | Порт `SecretRepository` (scope в ключе) + file-шардинг + PG `vault_secrets` + миграция существующих трёх зашифрованных зон + `rotate` по всем скоупам + `doctor` | существующие доступы/ключи работают; `rotate` проходит; `doctor` без fail |
| 2 | `kind:'token'` + шов `canUseSecret` (скоуп+роль) + API/UI «Секреты» (write-only) | **GitVerse MCP подключается официально** (без моста), значение не возвращается ни одним API |
| 3 | MCP `env` и `providers.apiKey` → ссылки (env-sync сохранён) | ни одного plaintext-секрета в `mcp/registry.json` и `providers/*.json` |
| 4 | Обфускация: `placeholder → secretRef` (+ кэш, инвалидация, экспорт без секретов) | исходящий LLM-запрос не содержит значений vault; экспорт без `--with-secrets` без секретов |
| 5 | Вебхуки/прокси/TLS/metrics/plugin-token/postgres-password → vault + единый раздел UI + Authority (`secret`-цель, shadow→enforced) | 100% записей через vault; журнал Authority показывает решения по `secret:use` |

## Риски

1. **Объём.** Фазы 1+4 — крупная работа (новый порт, две реализации, миграции, обфускация трогает ADR-036/ADR-091).
2. **Обратная совместимость.** Пользовательские установки с plaintext в конфиге не должны ломаться: чтение — да, запись — только через миграцию (предупреждение, не fail-closed).
3. **Обфускация.** Смена модели карты затрагивает перенос проекта и экспорт; нужен явный тест «экспорт без секретов не содержит значений».
4. **Производительность.** `canUseSecret`/`reveal` на каждый tool-result с обфускацией — нужен кэш с инвалидацией (ADR-148 уже отмечал `obfuscation-map-store` как горячую точку).
5. **Authority не протестирован.** Поэтому он — сужающий слой после базовых правил; включать только через `shadow`, иначе ложные `deny` на секретах.
6. **`hash`-записи** не ротируются: нужен явный «перевыпуск», иначе будет «дыра, о которой забыли».
7. **Бэкап.** `--with-secrets` станет единственным флагом; состав архива изменится (вебхуки/провайдеры/`env` перестанут уходить в обычный бэкап) — задокументировать и покрыть `doctor`-проверкой.

## Открытые вопросы

1. `kind:'token'` — поддерживать ли произвольные заголовки (`X-Api-Key`, query-параметр) сразу или позже? Для GitVerse достаточно `Authorization: Bearer`.
2. UI: единый раздел «Секреты» или сохранить контекстные блоки (провайдеры/прокси/MCP) с «выбрать существующий секрет | создать»?
3. `postgres-password` — оставить файлом навсегда (нужен до старта) или ввести двухфазный bootstrap?
4. Перенос проекта (ADR-091/ADR-142): проектные секреты уезжают только с `--with-secrets` — фиксируем это как правило или нужен «портативный» режим без секретов по умолчанию?

## История

- 2026-11-25 — документ создан: инвентаризация секретов, решения владельца (скоупы instance/project, OAuth как частный случай, обфускация в скоупе), план фаз 1–5.
- 2026-11-25 — **шаг 1a**: модель записи и метаданных (`shared/src/types/vault-secrets.ts`: `VaultSecret`/`VaultSecretMeta`, скоупы `instance|project`, виды `token|oauth2|basic|keypair|pem|dsn|hash`, необратимый `hash:sha256:…`), порт `VaultSecretRepository` (`core/src/storage/ports/vault-secret-repository.ts`), файловая реализация с шардингом по скоупу (`{dataDir}/vault/instance.json`, `vault/project/<projectId>.json`, ADR-005), in-memory реализация и контракт порта (`storage/contract/vault-secret-repository.contract.ts`, гейт живой БД `SYNTH_TEST_POSTGRES_DSN`).
- 2026-11-25 — **шаг 1b**: PG-реализация порта вместо временной файловой заглушки в драйвере — миграция `041_vault_secrets` (таблица `vault_secrets`, ключ `(scope_kind, scope_id, id)`, `UNIQUE (scope_kind, scope_id, name)` → `duplicate_name`, `CHECK` домена скоупа), порт `packages/storage-postgres/src/ports/vault-secrets.ts` (крипто — ленивым `import()` core; правила модели — общие хелперы файловой реализации: `validateVaultMaterial`/`assertVaultPatchMutable`/`resolveVaultScopeRef`/`planFieldRotation`/`constantTimeStringEqual`/`mapCryptoError`, без дублирования), `StorageContext.secrets` собирается `buildVaultSecretPorts`. Ротация — preflight по всем скоупам до записи (`decrypt_failed`), `hash` — `skipped`; `expires_at` хранится строкой ISO-8601 (а не `timestamptz`: date-only форма `2027-01-01` иначе нормализуется и теряет паритет с file/memory). Контракт PG прогоняется с явным мастер-ключом (кейс ротации), схема-маппинг покрыта юнит-тестом без БД.
- 2026-11-25 — **шаг 1c (ротация/doctor)**: vault — четвёртая точка `synth secrets rotate` (`listRawAll` в порту, preflight до первой записи, `hash` — `skipped`), проверка `vault-secrets` в `doctor` (формат материала `enc:v1:`/`hash:sha256:`, расшифровка текущим ключом). Долгоживущий порт перечитывает мастер-ключ по поколению кэша (`masterKeyCacheGenerationValue`/`clearMasterKeyCache`) — иначе после ротации он продолжал бы шифровать старым ключом (тихая потеря данных).
- 2026-11-25 — **шаг 2a (доступ и MCP)**: шов `canUseSecret` (скоуп + роль, fail-closed: instance-потребитель не получает проектный секрет), MCP `auth.kind:'secret'` (инъекция заголовка из vault в рантайм-транспорт, `token`/`basic`, `oauth2`/`dsn`/`pem`/`keypair`/`hash` → `MCP_SECRET_KIND_UNSUPPORTED`), граница `mcp-secret-guard` в роутах реестра/проектов и write-тулах. Проверено вживую: официальный GitVerse MCP (`https://mcp.gitverse.ru`) подключается через секрет vault и отдаёт 53 инструмента.
- 2026-11-25 — **шаг 2b (API и UI)**: HTTP `/api/v2/secrets` (список/создание/правка метаданных/ротация значения/удаление с `SECRET_IN_USE`/`refs`/`status`/`rotate-master-key`; значение не возвращается ни одним ответом), журнал `scope:'vault'`. **UI по решению владельца — без модального окна**: проектные секреты — вкладка «Секреты» правой панели (проект контекста, инлайн-форма), инстансные секреты и «Управление» — один раздел настроек без вкладок (список + «Добавить», под ним сводка/doctor/ротация). Поле `description` (до 500 символов) в модели, форме, карточке и поиске; «Используется в» — в карточке каждого секрета; кнопка «показать/скрыть» у password-полей — внутри правого края поля (`TextField.rightSlot`). В managed при `storage.backend=postgres` ротация через API отказывает `409 ROTATION_UNSUPPORTED` (файловая ротация перезаписала бы `master.key`, оставив БД под старым ключом) — storage-aware ротация остаётся долгом.
- 2026-11-25 — **мастер-ключ по средам**: приоритет `SYNTH_SECRET_KEY` > `security.secretKey` > файл `{dataDir}/secrets/master.key`. Standalone — файл рядом с данными (или env), hybrid — два независимых контура (локальный core и managed backend), managed — **только** env/Secret кластера (файл в поде эфемерен и при нескольких репликах различается); `doctor` предупреждает, если ключ сгенерирован в файл при `storage.backend=postgres`.
- 2026-11-25 — **шаг 3a (MCP env)**: `McpServerConfig.envSecrets` (только `stdio`) — ссылки `McpVaultSecretRef` на секреты vault вместо plaintext `config.env`; значения подставляются в env транспорта при подключении (`resolveValue`: `token` как есть, `basic` — `login:password`), `config.env` не мутируется, права проверяет тот же `mcp-secret-guard`; миграция `POST /api/v2/mcp/registry/migrate-env` (идемпотентная, отчёт без значений); doctor `mcp-plaintext-env`.
- 2026-11-25 — **шаг 3b (ключи провайдеров)**: `providers.apiKey` → `apiKeyRef` на vault, единый резолвер `resolveProviderApiKey` (env > vault > legacy, `warn` о plaintext один раз) и `ProviderApiKeyCache` в точках сборки (core/backend/chat); `POST/PATCH /providers` пишут ключ только в vault (значение не возвращается ни одним ответом, наружу — маска и `apiKeySource`), миграция `POST /providers/migrate-keys`; `syncProvidersFromEnv` больше не пишет env-ключ в файл; doctor `provider-plaintext-key`; аудит `scope:'vault'`/`'models'`.
- 2026-11-25 — **шаг 4a (обфускация «плейсхолдер → secretRef»)**: у сессии появился второй носитель ссылок — `Session.obfuscationRefs` (`ObfuscationSecretRef = { scope, projectId, secretId }`), значения в нём нет.
  **Что сделано.** `obfuscator.ts` принимает `knownSecrets` (значения доступных сессии секретов) + `refsByValue` (значение → ссылка) + `refs` (уже известные ссылки сессии): значение из vault маскируется **даже без совпадения паттерна**, получает плейсхолдер и пишется **ссылкой** в `refs`, а не значением в `map`; повторное значение переиспользует свой плейсхолдер (`_sameRef`), нумерация общая для обоих носителей. **Legacy-карта `obfuscationMap` остаётся** ровно для паттерн-детектов, которых в vault нет: другой записи для них не существует, и без значения плейсхолдер не восстановить (это и есть ответ на «что с legacy-картой» — она не мигрируется, а естественно пустеет по мере перехода значений в vault). Проводка: `input-guard.ts` (`InputGuardSecrets`), `GatewayProvider` (`getRefs`/`getKnownSecrets`, `saveMap(map, refs?)`), маршрутизация и суммаризация (`routing.ts`, `context/optimizer.ts`, `orchestrator.ts` — `_secretValues`, `extra.secretValues`), единый хелпер `obfuscationStoreFor(ctx)` (`engine/tools/obfuscation.ts`, им же пользуется `mcp/manager.ts`, чтобы часть путей не теряла восстановление по ссылке). Деобфускация — `ObfuscationMapStore` (`getRefs`/`setRefs`/`setWithRefs`, `restoreForText`/`restoreForArgs` через резолвер; карта и ссылки пишутся **одной** мутацией метаданных).
  **Кэш значений — `engine/gateway/secret-values-cache.ts`** (`SecretValuesCache`): TTL 60 с, отбор по шву `canUseSecret` (`project`, если сессия в проекте, + `instance`; принципал — владелец сессии, standalone-владелец = `ADMIN`, инвариант 19), ключ кэша `(scope, projectId)` + принципал (у участников одного проекта права разные — общий кэш отдал бы значения чужому), `reveal(ref)` с тем же TTL, `invalidate(scope, projectId)` (по `mcp.updated`/`credentials.updated`) и `invalidateAll`. Fail-closed: нет принципала/права, порт бросил, `kind:'hash'` → значения нет; в предупреждениях — только id записи (значения не логируются). `createVaultSecretValueResolver` — адаптер «порт → резолвер» для путей без кэша.
  **Хранение.** Файловая реализация — `obfuscation_refs` рядом с `obfuscation_map`; PostgreSQL — миграция `043_session_obfuscation_refs` (nullable `jsonb`, идемпотентно, без `DEFAULT`) + маппинг `sessions-mapping.ts`; перенос/экспорт (`portable.ts`, `remote/transfer.ts`, backend-роут сессий) — поле переносится вместе с картой, а `stripSessionSecrets` вырезает **оба** носителя (экспорт без `--with-secrets` ссылок не содержит).
  **Тесты.** `obfuscation-refs.test.ts` (маскировка без паттерна, переиспользование плейсхолдера, legacy-путь, восстановление/недоступный секрет, `stripSessionSecrets`), `secret-values-cache.test.ts` (права, TTL, инвалидация по скоупу, fail-closed, значения не в логе), `gateway-provider.test.ts` (в исходящем payload — сообщения + systemPrompt + tools — нет ни одного значения vault), контракт порта сессий (file/memory) и юнит-маппинг PG для `obfuscation_refs`.
  **Осталось (4b и рядом).** `obfuscateUserMessageForHistory` пока идёт старым путём (паттерн-детект + legacy-карта, без `knownSecrets`/ссылок) — иначе `metadata.secrets` сообщения остаётся единственным носителем значения; `GET /sessions/:id/secrets` отдаёт только `obfuscationMap` — нужно добавить ссылки (какие записи vault адресует сессия: id/скоуп без значений, для UI и «Используется в»); превью подтверждений (`ask`-карточка) должно показывать плейсхолдер, а значение подставлять только в исполнение; авто-захват (`security.obfuscation.autoCapture`, по умолчанию `off`) — создание записи vault при детекте, дедуп по `sha256`, TTL авто-записей; ленивая миграция старых `obfuscationMap` в ссылки; инвалидация кэша по `secret.updated` внутри процесса (сейчас — по HTTP-событиям).
- 2026-11-25 — **шаг 4b (авто-захват и TTL-чистка авто-секретов)**: значение, найденное паттерном и отсутствующее в vault, теперь может **стать записью vault** — по явному разрешению владельца, а не по умолчанию.
  **Настройка.** Секция `security.obfuscation` (`obfuscationConfigSchema`: `autoCapture: 'off'|'project'|'instance'` — дефолт `off`, `autoCaptureTtlDays: 30` (`0` — не чистить), `autoCaptureLimitPerScope: 20`), эффективные значения — `resolveObfuscationConfig` (env > `config.yaml` > дефолт схемы, ADR-023; runtime-настройки у секции нет — применяется при старте, инвариант 24). Env-имена канона — `SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE[_TTL_DAYS|_LIMIT]`, механические варианты (`…_AUTO_CAPTURE…`) принимаются алиасами; невалидное значение — warn + игнор. `mergeSecurityConfig` переносит секцию из config (иначе она терялась бы при появлении runtime-настроек безопасности и авто-захват молча выключался).
  **Слой.** `engine/gateway/secret-auto-capture.ts` (`SecretAutoCapture`): скоуп по режиму и сессии (`project` у сессии без проекта не создаёт — ADR-040), дедуп по `kindSpec.fingerprint = sha256(значение)` (повтор переиспользует ссылку найденной записи, `duplicate_name` + тот же `fingerprint` — тоже), лимит `autoCaptureLimitPerScope` считается только по записям `createdBy: 'system:obfuscation'`, имя `auto-<8 hex sha256>`, вид `token`; сбой порта/журнала не ломает ход (значение остаётся в legacy-карте, `warn` **без значения**; типизированные ошибки — кодом, прочие — только классом). Создание атрибутируется: журнал `scope:'vault'`, `action:'create'`, `actor:'system:obfuscation'` (без значения в записи).
  **Проводка.** `GatewayProvider` получил `captureDetectedSecrets`: после guard'а и **до** `saveMap` значения legacy-карты, у которых у сессии нет ссылки, уходят в колбэк; успешные получают `refs[placeholder]` и удаляются из `map` — карта и ссылки пишутся одной мутацией метаданных (второй записи нет). Оркестратор строит `SecretAutoCapture` рядом с `SecretValuesCache` (`vaultSecrets` + `securityAudit`, в деградированном режиме аудит не передаётся — fail-closed ADR-098), маршрутизация/суммаризация идут тем же контуром (`routing.ts`, `GatewayWrapDeps.secretAutoCapture`).
  **Обслуживание.** `security/vault-gc.ts` (`pruneAutoCapturedSecrets`): удаляются только авто-записи, просроченные по `lastUsedAt ?? createdAt`, **без ссылок** из реестра MCP (`auth.kind:'secret'`, `config.envSecrets`) — отдельного индекса «secretId → потребители» пока нет; `ttlDays: 0` — no-op, `dryRun` — только отчёт, журнал `action:'remove'`, `actor:'system:gc'`. Проверка `vault-auto-capture` в `synth doctor` (`--dry-run` — «будет удалено», без флага — фактическая чистка и счётчик `removed`; нет портов vault/реестра MCP — `skipped`), наружу — только счётчики.
  **UI.** Карточка секрета помечает авто-записи бейджем «авто» и подсказкой (`secrets.autoBadge`/`secrets.autoHint`, RU+EN) — видно, что запись создана не человеком и подчиняется TTL.
  **Ограничение (осознанное).** Ссылки из `obfuscationRefs` сессий при подсчёте не учитываются: просроченный авто-секрет, на который ссылается старая сессия, будет удалён, и её плейсхолдер перестанет разворачиваться (значение не подставляется — утечки нет, деградация видима). Лечение — `autoCaptureTtlDays: 0`. Обратный индекс появится вместе с перестройкой хранения истории.
  **Тесты.** `engine/gateway/secret-auto-capture.test.ts` (режимы, скоуп, дедуп, лимит, сбои порта/журнала, журнал, швы fingerprint/имя/скоуп), `security/vault-gc.test.ts` (три условия удаления, ссылки MCP обоих видов, `lastUsedAt`, `dryRun`, TTL 0, граница TTL, проектная запись, сбой удаления, нечитаемое хранилище), `gateway-provider.test.ts` (значение уходит в `refs`, а не в `map`; сбой захвата оставляет значение в карте + warn; известный secret vault в захват не идёт), `maintenance/doctor.test.ts` (skipped/ok/ok-TTL-0/warn-dry-run/ok-после-чистки/fail-при-нечитаемом хранилище, без имён и значений), `storage/runtime-settings.test.ts` (`mergeSecurityConfig` не теряет секцию), `components/vault/SecretCard.test.tsx` (бейдж авто vs обычный). Документация — `docs/CONFIGURATION.md` §«Авто-захват секретов обфускации» + EN-паритет.
  **Осталось.** Признак «плейсхолдер закреплён за записью» на уровне сессии при снятом кэше значений (сейчас после захвата ссылка появляется со следующего хода через `SecretValuesCache`), обратный индекс «secretId → сессии» для учёта ссылок при чистке, ручное «закрепить/удалить» авто-запись в UI.
- 2026-11-25 — **шаг 5a (SSH-ключи)**: SSH-ключи переехали в vault **через фасад** — точка доступа прежняя (`SSHKeyRepository`, git-операции, связи `ssh_key_agents`), материал живёт в vault (`kind:'keypair'`, `kindSpec.publicKey`, `refreshValue` = passphrase), в записи ключа — только `secretRef` (внутреннее поле; публичный DTO не изменился). Файловый, memory и PostgreSQL-сторы получили vault-ветки (`create`/`reveal`/`update`/`delete`/`rotateMasterKey`), миграция `044_ssh_key_secret_ref` (`secret_ref jsonb`, legacy-колонки `private_enc`/`passphrase_enc` стали nullable). Идемпотентная миграция `migrateSshKeysToVault` (best-effort на старте, `dryRun`, `purgeLegacy` — удаление legacy-материала только после сверки), doctor-проверка `ssh-keys-vault` с лечением `synth doctor --fix` (в detail — только счётчики). Legacy-записи читаются прежним путём с однократным `warn`.
- 2026-11-26 — **шаг 5b/5c (вебхуки, инстансные секреты, инвентарь)**: signing-секреты подписок webhooks и файловые инстансные секреты переехали в vault, каталог `secrets/` получил инвентарь.
  **Webhooks (5b).** Значение подписи живёт в vault (`kind:'token'`, имя `webhook-<id>`, `description: 'Webhook <метка>'`), запись подписки несёт только `secretRef` + `secretPrefix`; правила записи собраны в одном модуле-фасаде (`security/webhook-vault.ts`), чтобы файловый, memory и SQL-сторы не разъехались. Идемпотентная миграция `migrateWebhookSecretsToVault` (`dryRun`, `purgeLegacy` — удаление legacy только после сверки с vault; отчёт без значений: id/метка + машинный код причины), best-effort на старте (`applyStartupWebhookSecretsMigration`) и `synth doctor --fix`. Порт `WebhookRepository` не менялся: `listSecretPlacements`/`assignSecretRef` — внутренняя операция хранилища (`WebhookSecretRefWriter`), домен её не видит. PG — миграция `045-webhook-secret-ref` (`secret_ref jsonb`, `secret_enc` nullable).
  **Инстансные секреты (5c).** `metrics-token` (ADR-094), `plugin-token` (ADR-090) и пароли Basic-аутентификации прокси (ADR-099, включая профили `proxy-<name>-password`) — источник истины vault, файл `{dataDir}/secrets/*` остаётся **материализацией** (нужен синхронному резолверу конфига, дочерним процессам плагинов и репликам на общем PVC); приоритет чтения `env > vault > файл`, запись идёт в vault **и** материализует файл `0600` (значение не возвращается ни одним ответом). Bootstrap при старте создаёт запись из файла (значение не логируется) — существующие инсталляции переезжают без ручных действий; единый шов — `security/instance-secrets.ts` (`readInstanceSecret`/`writeInstanceSecret`/`bootstrapInstanceSecret`) + `security/instance-secrets-bootstrap.ts`. Осознанные исключения (остаются только файлами): `master.key`, `api-key`, `postgres-password`, `executor-token` (обычно вне `dataDir`), `secrets/tls/**`, `secrets/oauth/<provider>.client_secret`.
  **Инвентарь и doctor.** `security/secrets-inventory.ts` — чистая классификация `secrets/` по именам файлов и именам записей vault (без чтения значений): `covered`/`exceptions`/`legacy`; проверки `synth doctor` — `secrets-inventory` (`ok`/`warn` с перечнем «должны переехать»/`skipped` без каталога) и `webhooks-vault` (`warn` на подписки без `secretRef`); `DoctorOptions.webhooks`, CLI `synth doctor` прокидывает порт подписок (file/postgres), `--fix`/`--purge-legacy` покрывают вебхуки.
  **Тесты.** `security/secrets-inventory.test.ts` (исключения, материализация, SSH-ключи, legacy-факты, пустой каталог, дубли/порядок, неизвестные имена), `maintenance/doctor.test.ts` (обе проверки: ok/warn/после `--fix`/`skipped`/нечитаемый порт, «значения и метки не попадают в отчёт», `--dry-run`, `--purge-legacy`), `storage-postgres/src/migrations/migrations.test.ts` (45).
  **Осталось.** Authority-цель `secret:use` (shadow→enforced) для потребителей 5b/5c и единый раздел UI «Секреты» для прокси/TLS-материалов (пятая фаза целиком не закрыта).
- 2026-11-25 — **шаг 5d (Authority)**: `canUseSecret` подкреплён сужающим слоем Authority — вид цели `secret` (`instance/<имя>`, `project/<projectId>/<имя>`), действие `use`, назначение (`purpose`) как `constraints.purposes`; порядок строго «базовые правила → Authority» (`allow` политики не расширяет базовый запрет), режимы `shadow` (пишет решение, права не меняет) и `enforced` (`deny` → `authority_denied`, `ask` → `authority_approval_required`), журнал без значений и без `secretId`; PG-паритет журнала — миграция `046-authority-secret-context`. Ограничение: `ttlMs`/`maxCount` у грантов секретов не применяются (нет счётчика применений), потолок сессии к `secret` не применяется.
