# Секреты: запись, состояния, ссылки и подстановка

> Спецификация подсистемы секретов (vault). Решения — [ADR-151](./arch_decisions/adr-151-vault-secrets-layer.md) (модель записи, скоупы, состояния) и [ADR-153](./arch_decisions/adr-153-secret-references.md) (ссылки и подстановка). Внешние хранилища — [PROP-147](./arch_decisions/prop-147-external-secret-backends.md) (не реализовано).
> Реализовано волнами A–C (ADR-153, 2026-11-27) — пометок «в коде нет» в документе больше нет.
> Код: `packages/shared/src/types/vault-secrets.ts` и `vault-secret-token.ts` (модель, разбор/сборка адреса), `packages/core/src/storage/ports/vault-secret-repository.ts` (порт), `packages/core/src/security/can-use-secret.ts` (права), `packages/core/src/server/routes/secrets.ts` (HTTP), `packages/core/src/engine/tools/instance-secrets.ts` (агентские тулы); слой ссылок — `engine/input-surface/secret-references.ts` (приём `&`), `engine/gateway/secret-unresolved.ts` (fail-closed), `engine/gateway/secret-values-cache.ts` (`resolveToken`), `security/secret-rename.ts`, `sessions/secret-transfer.ts`, `engine/tools/secret-file.ts` (файл `0600`).

## 1. Скоупы

| Скоуп | Кому принадлежит | Кто читает | Кто использует |
|---|---|---|---|
| `instance` | инстанс (standalone — владелец) | `ADMIN`, `LEAD`, `AUDITOR` — метаданные | любая сессия, включая сессию без проекта |
| `project` | проект (`projectId` обязателен) | участники проекта — метаданные | только сессии этого проекта |

Пользовательского скоупа нет (ADR-151): в standalone владелец один (корневой `AGENTS.md`, инвариант 19), в managed граница — проект (ADR-140). Запись адресуется парой `(scope, projectId)` + `id` (`sec_…`); имя уникально **внутри скоупа**.

Значение наружу не отдаётся ни одним путём: ни API, ни тулами, ни логами, ни аудитом, ни историей сессии. Публичная форма — `VaultSecretMeta` (метаданные + необратимая маска `mask:…`).

## 2. Виды записей (`kind`)

| `kind` | Материал | `kindSpec` (без значения) | MCP `auth`/headers | MCP `envSecrets` | Использование ссылкой |
|---|---|---|---|---|---|
| `token` | значение токена | `header` (по умолчанию `Authorization`), `prefix` (по умолчанию `Bearer `) | да (`header: prefix+value`) | да | да |
| `basic` | `login:password` | `username` | да (`Authorization: Basic …`) | да | да |
| `oauth2` | access + `refreshEnc` | `provider`, `scopes` | нет | да | да |
| `keypair` | приватный ключ (PEM/OpenSSH) | `publicKey` | нет | да | да |
| `pem` | PEM-материал | — | нет | да | да |
| `dsn` | строка подключения | — | нет | да | да |
| `hash` | `hash:sha256:…` (необратимо) | `fingerprint` (только авто-захват) | нет | нет | **нет** (`hash_not_usable`, только `verify`) |
| `text` | произвольный многострочный текст (UTF-8) | — | нет | да (значение одной переменной) | да |
| `kv` | JSON-объект `{ "KEY": "value" }` (значения — строки, многострочные допустимы) | `keys: string[]` — **только имена** ключей, для UI/пикера | нет | да (все ключи → env сервера) | да (весь секрет или ключ) |

Правила видов `text`/`kv` (ADR-151, блок «Обновлено»): имя ключа `[A-Za-z_][A-Za-z0-9_]{0,63}`, значения — строки, дубликатов нет (структура JSON), лимит материала — `VAULT_SECRET_VALUE_MAX = 64 КиБ` (общий для обоих новых видов), лимит имени записи — `VAULT_SECRET_NAME_MAX = 128` (`[A-Za-z0-9][A-Za-z0-9._-]*`, `/` и `:` исключены — разделители адреса ссылки). `kv` — «как применять, решает место применения»: env сервера (`envSecrets` — **все** ключи материала становятся переменными; явные `env` сервера не перекрываются; коллизия «секрет↔секрет» на одну переменную → `MCP_SECRET_ENV_CONFLICT`), аргумент команды (ссылка на ключ `⟦SYNTH_SECRET:имя:КЛЮЧ⟧`), файл.

## 3. Состояния записи

Состояние **вычисляется** из данных записи (`resolveVaultSecretState`), а не хранится: приоритет `revoked` > `pending` > `expired` > `active`.

| Состояние | Условие | Использование |
|---|---|---|
| `revoked` | задан `revokedAt` (материал сохраняется) | запрещено до `restore` |
| `pending` | материала нет (`material` = `null`) | запрещено (`not_initialized`) — значение вписывает человек через `rotate` |
| `expired` | `expiresAt` в прошлом | запрещено (`expired`) |
| `active` | материал есть, срок не истёк, отзыва нет | разрешено по правам |

## 4. Ссылки на секреты

### 4.1 Формат (ADR-153)

```
⟦SYNTH_SECRET:<target>⟧
target := [ <projectId> "/" ] <name> [ ":" <key> ]
name   := [A-Za-z0-9][A-Za-z0-9._-]{0,127}
key    := [A-Za-z_][A-Za-z0-9_]{0,63}
```

| Пример | Что адресует |
|---|---|
| `⟦SYNTH_SECRET:gitverse-pat⟧` | инстансный секрет `gitverse-pat` |
| `⟦SYNTH_SECRET:194f188b-9f6f-4491-9f52-47e1489e45b6/gitverse-pat⟧` | проектный секрет проекта `194f…` |
| `⟦SYNTH_SECRET:corp-env:API_URL⟧` | ключ `API_URL` инстансного `kv`-секрета |
| `⟦SYNTH_SECRET:194f…/corp-env:API_URL⟧` | ключ `API_URL` проектного `kv`-секрета |

Скоуп по умолчанию — `instance`. Проект адресуется **id**, не именем (имена проектов не уникальны). `/` и `:` исключены из charset имени — разбор однозначен.

**Legacy.** Номерной вид `⟦SYNTH_SECRET_N⟧` создаётся только для значений, найденных паттерн-детектом без записи в vault (значение лежит в `Session.obfuscationMap`). Такой формат читается бессрочно; новые ссылки в нём не генерируются.

### 4.2 Поверхность ввода `&` (ADR-126 §6)

- пользователь пишет `&имя` (или `&имя:ключ` для `kv`); пикер показывает имя, описание, вид, состояние; для `kv` — подменю «весь секрет» / конкретный ключ; имя начинается с латинской буквы (`&5` — цена, а не токен), `&&` — не токен;
- `pending`/`revoked`/`expired` — строки неактивны;
- на приёме промпта core заменяет токен на адрес §4.1 и **всегда** пишет ссылку в `Session.obfuscationRefs` (индекс для переименования, GC и UI-чипов); значение при этом **не читается** — только метаданные и `canUseSecret(purpose:'prompt-ref')`, аудит `scope:'vault'`/`action:'use'`;
- порядок поиска: проектная запись **проекта сессии** приоритетнее инстансной, затем инстансная; сессия без проекта видит только `instance`; проектный секрет чужого проекта — отказ (без «похожего» поиска);
- отказ приёма — `400` с кодом `SECRET_REFERENCE_*` (`_NOT_FOUND`/`_FORBIDDEN`/`_NOT_INITIALIZED`/`_REVOKED`/`_EXPIRED`/`_KEY_NOT_FOUND`/`_NOT_KV`/`_UNAVAILABLE`), значение в ответ не попадает; аддитивно `metadata.secretRefs` (имя/скоуп/id/ключ).

### 4.3 Резолв и права

Порядок: `obfuscationRefs` (авторитетно, по `secretId`) → разбор адреса из токена (`findByName`/`get`) → `canUseSecret(purpose)` → `reveal` в точке потребления. Назначения (`AUTHORITY_SECRET_PURPOSES`): `obfuscation` (обфускация и деобфускация в тулах/`shell` — подстановка идёт тем же путём), `mcp` (коннектор), `prompt-ref` (приём `&`), `provider`/`webhook`/`proxy`/`tls` (прочие потребители).

`canUseSecret` проверяет по порядку: `revoked` → `pending` → `hash` → `expired` → скоуп → роль/права → Authority (сужающий слой: `allow` политики не расширяет базовый запрет). Значение читается только после всех проверок; в журнал идут id/имя и код, не значение.

### 4.4 Fail-closed

Встретили адрес в аргументах инструмента, а значение не разрешилось (нет записи, `pending`, `revoked`, `expired`, `hash`, нет права, чужой скоуп) → инструмент возвращает ошибку `SECRET_UNRESOLVED` (в тексте — имя/id, никогда значение) и **не исполняется**. Legacy-плейсхолдеры из `obfuscationMap` сохраняют прежнее поведение.

## 5. Подстановка в вызовах инструментов

Деобфускация выполняется в точках потребления (`engine/tools/obfuscation.ts` → `deobfuscateText`/`deobfuscateArgs`), потому что только там известно, куда уйдёт значение:

| Инструмент | Что подставляется |
|---|---|
| `execute_shell` | строка команды (инлайн) |
| `write_file`, `edit_file`, `patch` | `content`, `old_string`, `new_string` |
| `git_*` | url/сообщения/прочие строковые аргументы |
| `grep_files`, `web_fetch`, `web_search` | запросы и URL |
| MCP-инструменты | аргументы вызова |

**Shell — инлайн** (решение владельца 2026-11-26): значение подставляется в строку команды как текст. Многострочные значения (`text`, `kv`) в команде ненадёжны — для них штатный путь: запись секрета в файл `0600` (секретный режим `write_file`/`edit_file`/`patch`, §5.1) и передача файла инструменту (`curl -K`, `--data @file`). Env-подстановка (`$SYNTH_SECRET_N`) не выбрана: требует расширения протокола исполнителя.

Точка потребления не расширяет прав: если значение не разрешилось — см. §4.4.

### 5.1 Секретный режим записи файла

Если в **входном** тексте пишущего тула (`write_file`, `edit_file`, `patch`) есть v2-ссылка (`findVaultSecretTokens`), файл пишется с правами `0600` (в т.ч. существующий `0644` приводится к `0600`), а содержимое и дифф не попадают в результат/метаданные тула (иначе значение осело бы в истории и событиях). Правило **автоматическое** и отключаемое параметром `secret?: boolean`: `false` — «это обычные данные», `true` — форсировать `0600` без ссылки (файл-получатель секрета). Legacy-плейсхолдер `⟦SYNTH_SECRET_N⟧` правилом не покрыт (собственного адреса нет) — его пишут через `secret: true`.

## 6. Поверхности UI

| Место | Что показывает |
|---|---|
| Настройки → «Секреты» (instance) | инвентарь: имя, вид, состояние, маска, `id` с копированием, кнопки по состоянию (вписать значение, отозвать, восстановить, продлить срок, удалить), потребители записи |
| Правая панель проекта → «Секреты» | проектный скоуп того же вида |
| Композер `&` | пикер секретов (`SecretAutocomplete`: имя + описание, ключи `kv`), подсветка `ComposerTokenKind 'secret'` |
| Чат | чип ссылки `&имя` (адрес и значение не показываются, в подсказке — скоуп/состояние/описание; недоступная запись помечается); legacy-плейсхолдеры раскрываются по праву владельца/`ADMIN` |
| Карта сессии (`GET /api/v2/sessions/:id/secrets`) | `placeholders[]` с источником (`vault`/`legacy`; `vault` — и для v2-токенов); значения — только `?with_secrets=1` и только для legacy |

## 7. Обслуживание

- **Ротация значения** — `rotate` (`POST /secrets/:id/rotate`, `synth_secret_rotate`): новое значение шифруется, ответ — метаданные; для `pending`-записи это и есть «вписать значение».
- **Ротация мастер-ключа** — `synth secrets rotate` / `POST /secrets/rotate-master-key`: перешифровка через порты слоя хранения, preflight до первой записи; `hash` — `skipped`.
- **Авто-захват** (`security.obfuscation.autoCapture`, по умолчанию `off`) — задетектированное значение может стать записью vault (`createdBy: system:obfuscation`, имя `auto-<8 hex>`), TTL-чистка `autoCaptureTtlDays` (30), лимит `autoCaptureLimitPerScope` (20).
- **GC** — `security/vault-gc.ts`: удаляются только авто-записи без ссылок из реестра MCP и из `obfuscationRefs` сессий.
- **`synth doctor`** — проверки `vault-secrets` (материал зашифрован и расшифровывается), `ssh-keys-vault`, `secrets-inventory`, `vault-auto-capture`.
- **Переименование** — распространяется на документы сессий (`security/secret-rename.ts`): затронутые сессии ищутся **по метаданным** (`obfuscationRefs`, история не читается), токены переписываются точечными `mutateMessage` + `message.updated`, ссылки re-key одной `mutateMeta`, журнал `action:'update'` с объёмом `affected {sessions, messages, placeholders}`; лимит `RENAME_MAX_SESSIONS = 200` проверяется до изменений → `409 SECRET_RENAME_TOO_LARGE`, обход — `force`; повторный вызов идемпотентен (`noop`).
- **Копирование/перенос сессии** — использованные проектные секреты копируются в целевой проект (`sessions/secret-transfer.ts`; материал через `reveal`): `copied` — новая запись, `reused` — совпал sha256-отпечаток, `renamed` — конфликт имени (суффикс + перезапись токенов); `instance`-секреты не копируются; права `use` на исходную запись и `create` в целевом проекте проверяются **до** первой мутации (`SECRET_TRANSFER_FORBIDDEN`); эффекты — `secret.{copied|reused|renamed}` в `effects[]` события `session.moved` (ADR-142) + журнал `scope:'vault'`.
- **Экспорт/перенос проекта** — без `--with-secrets` вырезаются оба носителя (`obfuscationMap`, `obfuscationRefs`) и `metadata.secrets`; с `--with-secrets` — только `ADMIN`/`LEAD`.

## 8. Чего подсистема не делает

- Не отдаёт значение никому: ни агенту (нет reveal-тула), ни API, ни журналу, ни экспорту без `--with-secrets`. Вместо значения отдаётся **адрес** (`⟦SYNTH_SECRET:…⟧`) и готовая ссылка в `synth_secret_list`/`synth_secret_get` (`placeholder`).
- Не подставляет `text`/`kv` в HTTP-заголовки MCP (только `token`/`basic`); в `envSecrets` — можно (`text` — одной переменной, `kv` — всеми ключами).
- Не имеет пользовательского скоупа и «личных» секретов.
- Не поддерживает внешние хранилища (HashiCorp Vault и др.) — это отдельное предложение [PROP-147](./arch_decisions/prop-147-external-secret-backends.md); имена `kindSpec.backend`/`kindSpec.path` зарезервированы под него.
- Не выполняет `env`-подстановку в shell (инлайн, см. §5).

## 9. Коды ошибок

| Код | Значение |
|---|---|
| `invalid`, `not_found`, `duplicate_name`, `scope_mismatch`, `project_required` | ошибки формы/адресации |
| `not_initialized` | запись `pending` — значения нет |
| `revoked`, `expired` | использование запрещено состоянием |
| `hash_not_revealable`, `hash_not_usable` | необратимый материал нельзя подставить |
| `decrypt_failed`, `encryption_unavailable` | мастер-ключ/материал |
| `MCP_SECRET_*` (`NOT_FOUND`, `FORBIDDEN`, `NOT_INITIALIZED`, `REVOKED`, `SCOPE_MISMATCH`, `KIND_UNSUPPORTED`, `ENV_CONFLICT`) | граница MCP-коннектора (`ENV_CONFLICT` — два секрета на одну переменную `envSecrets`) |
| `SECRET_IN_USE` | удаление при живых потребителях (нужен `force`) |
| `SECRET_UNRESOLVED` | ссылка в аргументах не разрешилась (fail-closed, инструмент не исполняется) |
| `SECRET_REFERENCE_*` | отказ приёма `&` на промпте (`400`, машинный код в `error.code`, объём причины — в `details`) |
| `SECRET_RENAME_TOO_LARGE` | переименование затронет больше `200` сессий (обход — `force`) |
| `SECRET_TRANSFER_FORBIDDEN` / `SECRET_TRANSFER_FAILED` | нет прав на перенос секретов / перенос не выполнен |

## История

- 2026-11-26 — документ создан: сведены модель записи, состояния, ссылки и подстановка (ADR-151 + ADR-153); виды `text`/`kv`, формат ссылки и fail-closed помечены ⏳.
- 2026-11-27 — волны A–C закрыты (ADR-153 → `✅ Реализовано`): сняты все пометки ⏳; уточнены фактические правила — проект в адресе — **id**, `&`-резолв (проектная запись проекта сессии приоритетнее инстансной, `&5` и `&&` — не токены), `kv` в `envSecrets` (все ключи, коллизия → `MCP_SECRET_ENV_CONFLICT`), секретный файл (`0600`, авто + переключатель `secret`), переименование с лимитом и перенос проектных секретов в `effects[]`; в таблицу кодов добавлены `SECRET_UNRESOLVED`/`SECRET_REFERENCE_*`/`SECRET_RENAME_TOO_LARGE`/`SECRET_TRANSFER_*`/`MCP_SECRET_ENV_CONFLICT`.
