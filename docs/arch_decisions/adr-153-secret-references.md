# ADR-153: Ссылки на секреты — самодостаточные плейсхолдеры в диалоге и вызовах инструментов

> **Статус:** ✅ Реализовано (2026-11-27): волны A–C закрыты — формат адреса, fail-closed, поверхность `&`, распространение переименования, перенос проектных секретов, файл `0600`, `kv` в `envSecrets`; подключено и в standalone/core, и в managed-backend (раздел «Реализовано волнами» / «Статус в коде»).
> **Дата:** 2026-11-26
> **Связано:** [ADR-151](./adr-151-vault-secrets-layer.md) (vault: модель записи, скоупы, состояния, `canUseSecret`), [ADR-036](./adr-036-llm-gateway.md) (обфускация и деобфускация в точках потребления), [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) (§6 — поверхность `&`), [ADR-142](./adr-142-session-move-effects.md) (перенос сессии, `effects[]`), [ADR-033](./adr-033-session-branching-merge.md) (ветвление сессии), [ADR-029](./adr-029-granular-permissions.md) (права), [ADR-144](./adr-144-atomic-session-writes.md) (точечные мутации сессии), [ADR-040](./adr-040-sessions-without-project.md) (сессии без проекта). Спецификация — [docs/SECRETS.md](../SECRETS.md).

## Контекст

Подстановка секретов уже работает, но адрес секрета в ней **неявный**: LLM Gateway заменяет найденное значение на `⟦SYNTH_SECRET_N⟧` и хранит соответствие в документе сессии (`obfuscationMap` — значение, [`ADR-036`](./adr-036-llm-gateway.md); `obfuscationRefs` — ссылка на запись vault, [`ADR-151`](./adr-151-vault-secrets-layer.md)). Деобфускация — в точках потребления (`engine/tools/obfuscation.ts`, вызовы в `shell.ts`, `fs-write.ts`, `patch.ts`, `git.ts`, MCP-менеджере). Из этого растут пять дефектов, проверенных по коду 2026-11-26:

| Дефект | Проявление | Где |
|---|---|---|
| Ссылаться можно только на «засветившееся» значение | плейсхолдер возникает лишь при обфускации исходящего текста; секрет, значение которого ни разу не попало в диалог, адресовать нечем | `engine/gateway/obfuscator.ts:90-141` |
| Нумерация не выдерживает параллелизма | два параллельных сабагента читают карту с `max = N` и оба выдают `⟦SYNTH_SECRET_N+1⟧` для **разных** значений; карта пишется целиком → один плейсхолдер начинает указывать на чужое значение (подставится не тот секрет) | `obfuscator.ts:24-34`; `engine/gateway/obfuscation-map-store.ts:52-81` |
| Ветвление и форк теряют адреса | `forkSession` копирует сообщения и настройки, но не `obfuscationMap`/`obfuscationRefs` → плейсхолдеры в истории форка не разворачиваются | `sessions/manager.ts:1852-1864` |
| Нераскрытый плейсхолдер уходит наружу молча | при недоступном/удалённом/`pending`-секрете литерал `⟦SYNTH_SECRET_1⟧` попадает в команду или файл, агент считает, что «сработало» | `obfuscation-map-store.ts:100-114` |
| Нет пользовательской поверхности | в тексте сообщения нельзя сослаться на секрет; в чате виден только безымянный номер, если значение уже засветилось | `engine/input-surface/parser.ts:57-63` (префиксы `@ $ # !`) |

Плюс требование владельца: **из самого плейсхолдера должно быть однозначно понятно, на какой секрет он ссылается** — иначе нельзя ни осмысленно ссылаться, ни отладить подстановку, ни перенести текст между сессиями.

## Решение

### 1. Формат ссылки — адрес внутри токена

```
⟦SYNTH_SECRET:<target>⟧
target := [ <projectId> "/" ] <name> [ ":" <key> ]
name   := [A-Za-z0-9][A-Za-z0-9._-]{0,127}
key    := [A-Za-z_][A-Za-z0-9_]{0,63}
```

- `⟦SYNTH_SECRET:my-token⟧` — инстансный секрет (скоуп по умолчанию — `instance`);
- `⟦SYNTH_SECRET:194f188b-9f6f-4491-9f52-47e1489e45b6/my-token⟧` — проектный: **адресуется id проекта**, не именем (имена проектов не уникальны, переименование проекта не должно менять адрес);
- `⟦SYNTH_SECRET:corp-env:API_URL⟧`, `⟦SYNTH_SECRET:<projectId>/corp-env:API_URL⟧` — конкретный ключ `kv`-секрета.

Юникод-скобки U+27E6/27E7 сохраняются (markdown-эмфазис и code-блоки не ломаются). Разбор однозначен, потому что `/` и `:` исключены из charset имени. Старый номерной формат `⟦SYNTH_SECRET_N⟧` отличается одним символом (`_`), распознаётся тем же регексом и остаётся **legacy навсегда** (миграция документов не делается).

### 2. Поверхность `&` в композере

Пользователь ссылается на секрет по имени: `&имя` (или `&имя:ключ` для `kv`), пикер показывает **имя + описание** записи и подменю ключей; для `pending`/`revoked` строки неактивны. На приёме промпта core заменяет токен на адрес из §1 — в историю значение не попадает. Детали поверхности — [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) §6.

### 3. Резолв и права

Порядок: `obfuscationRefs` сессии (авторитетно, по `secretId`) → разбор адреса из токена → `canUseSecret(purpose)` → `reveal` в точке потребления. Новых прав ссылка не даёт: `deny`/Authority работают как раньше, цель Authority — `secret` (`instance/<имя>`, `project/<projectId>/<имя>`). Аудит — `scope:'vault'`, `action:'use'`, актор — **запросивший**, значения нет. Проектный секрет адресуется **только из сессии этого проекта**; иначе `403`/`SECRET_UNRESOLVED` (fail-closed, без «похожего» поиска).

### 4. Fail-closed

Если в аргументах инструмента встретился адрес, а значение не разрешилось (нет записи, `pending`, `revoked`, `expired`, `hash`, нет права, чужой скоуп) — инструмент возвращает ошибку `SECRET_UNRESOLVED` и **не исполняется**: ни команда, ни запись файла. Legacy-плейсхолдеры из `obfuscationMap` (паттерн-детекты без записи vault) сохраняют прежнее поведение — значение у них всегда есть.

### 5. Переименование секрета — распространяется

`rename` записи находит затронутые сессии по индексу `obfuscationRefs` (только метаданные, история не читается), переписывает токены в затронутых сообщениях точечными `mutateMessage`, публикует `message.updated` (инвариант 27), re-key ссылок, пишет журнал `action:'update'` с числом обновлённых сообщений. UI предупреждает объём до подтверждения. Известное ограничение: токен, вставленный в текст до появления этого ADR (без ссылки в `obfuscationRefs`), индексом не находится — он останется со старым именем и даст fail-closed. Поэтому при вставке `&` ссылка пишется **всегда**.

### 6. Копирование и перенос сессии — проектные секреты переезжают

Копирование (ветвление/форк) и перенос между проектами ([ADR-142](./adr-142-session-move-effects.md)) переносят **использованные сессией проектные секреты** в целевой проект: для каждой записи, на которую ссылается сессия и её поддерево, создаётся запись в целевом скоупе (материал копируется через `reveal`, `kind`/`kindSpec`/`description` сохраняются, `createdBy` — инициатор переноса). Конфликт имени в целевом проекте: совпадает отпечаток (`sha256` материала) — переиспользуем существующую запись; иначе имя получает суффикс, а факт попадает в отчёт. `instance`-секреты не копируются (они доступны и так). Эффекты — `effects[]` события `session.moved` и запись журнала `scope:'vault'`. Требуемые права инициатора: `use` на исходный секрет и `create` в целевом проекте (иначе перенос отклоняется до изменений).

## Альтернативы

- **Имя проекта в адресе вместо id** — читаемее, но имена проектов не уникальны (уникальность ловится только при импорте, `projects/portable.ts:784`), а переименование проекта ломало бы адреса. Отклонено.
- **Оставить номерной формат и починить гонку** (атомарная выдача номера через `mutateMeta`) — лечит один дефект из пяти: адрес по-прежнему не переносим между сессиями, форк остаётся сломанным, пользователь не может сослаться на секрет. Отклонено.
- **Env-подстановка в `execute_shell`** (`$SYNTH_SECRET_N` вместо инлайна) — безопаснее по кавычкам, но требует расширения протокола исполнителя (`ExecSecret` — закрытый union `kind:'ssh-key'`, `execution/ports/execution-port.ts:63-82`) и правки промпта; выигрыш не оправдывает хрупкости. Отклонено; страховка для многострочных значений — запись секрета в файл `0600`.
- **Отдельный вид секрета `external`** (ссылка на HashiCorp Vault и др.) — не альтернатива формату, а следующая работа; вынесено в [PROP-147](./prop-147-external-secret-backends.md).

## Последствия

**Плюсы.** Ссылка самодостаточна: работает в дочерних сессиях, форках и после копирования текста без наследования состояния; значение никогда не попадает в историю; пользователь видит, на какой секрет ссылается агент; гонка нумерации для vault-секретов исчезает; появляется штатная точка расширения на внешние хранилища.

**Минусы/цена.** Токен длиннее номерного (~30–40 символов против 18) — расход токенов и риск опечатки при перепечатывании (снимается fail-closed + готовым токеном в `synth_secret_list`); имя секрета видно модели и попадает в документ/экспорт (это метаданные по ADR-151 — принимается осознанно); вводится charset имён; переименование требует прохода по сессиям.

## Реализовано волнами

Волны — порядок поставки, а не частичное состояние: все три закрыты, ADR переведён в `✅ Реализовано`.

- **Волна A — виды `text`/`kv`** (блок «Обновлено» в [ADR-151](./adr-151-vault-secrets-layer.md)): JSON-материал `kv`, `kindSpec.keys` выводится сервером, лимит значения `VAULT_SECRET_VALUE_MAX` (64 КиБ), лимит имени `VAULT_SECRET_NAME_MAX` (128, `/` и `:` исключены), UI-строки добавления/удаления пар, нейтральный пример имени в форме. Код: `shared/src/types/vault-secrets.ts` (`parseVaultKvValue`/`kvKeysOf`, `VAULT_KV_KEY_PATTERN`), `core/src/storage/vault-secret-store.ts` (`validateVaultPlainValue`), три реализации порта (`file`/`memory`/`postgres`).
- **Волна B — адрес в токене, fail-closed, поверхность `&`, чипы.** Код: `shared/src/types/vault-secret-token.ts` (`parseVaultSecretToken`/`formatVaultSecretToken`/`findVaultSecretTokens`/`VAULT_SECRET_TOKEN_REGEX`), `shared/src/types/mentions.ts` (`InputSecretRef`, `collectInputTokens` → `kind:'secret'`), `core/src/engine/input-surface/parser.ts` (лексер `&`) и `secret-references.ts` (резолвер на приёме промпта), `core/src/server/routes/sessions.ts` (замена токена адресом, `obfuscationRefs`, `metadata.secretRefs`, коды `SECRET_REFERENCE_*`), `core/src/engine/gateway/obfuscator.ts` (маска адресом), `secret-values-cache.ts::resolveToken` (резолв токена в значение), `engine/gateway/secret-unresolved.ts` (`SECRET_UNRESOLVED`, шов `executeToolDef`), `core/src/server/session-secrets.ts` (`source:'vault'` и по форме токена), промпт `GATEWAY.{ru,en}.md`; UI — `ui/src/components/chat/SecretAutocomplete.tsx`, `composerHighlight.ts` (`ComposerTokenKind 'secret'`), `SecretPlaceholder.tsx` (чипы `&имя`).
- **Волна C — распространение переименования, перенос, файл `0600`, `kv`→env, готовый плейсхолдер.** Код: `core/src/security/secret-rename.ts` (+ врезка в `PATCH /secrets/:id` и в backend-обвязку), `core/src/sessions/secret-transfer.ts` (+ `SessionMoveService`/`forkSession`), `core/src/engine/tools/secret-file.ts` (+ аддитивный `FsWriteOptions.mode` в порте исполнения и протоколе исполнителя), `core/src/engine/mcp/secret-auth.ts` и `client.ts` (`kv` в `envSecrets`, `MCP_SECRET_ENV_CONFLICT`), `core/src/engine/tools/instance-secrets.ts` (`placeholder` в `synth_secret_list`/`synth_secret_get`).

## Статус в коде

Механизм существует целиком; ниже — где именно (на 2026-11-27):

| Что | Модули |
|---|---|
| Формат адреса | `shared/src/types/vault-secret-token.ts`, `vault-secrets.ts` (`VAULT_SECRET_NAME_PATTERN`) |
| Приём `&` | `core/src/engine/input-surface/parser.ts`, `engine/input-surface/secret-references.ts`, `server/routes/sessions.ts` |
| Fail-closed | `core/src/engine/gateway/secret-unresolved.ts`, `engine/tools/tool-execution.ts` (шов `executeToolDef`) |
| Резолв в значение | `core/src/engine/gateway/secret-values-cache.ts` (`resolveToken`), `engine/gateway/obfuscation-map-store.ts` (деобфускация), `engine/tools/obfuscation.ts` (сборка store для тулов) |
| Обфускация адресом | `core/src/engine/gateway/obfuscator.ts`, `obfuscation-map-store.ts` (`obfuscationRefs`) |
| Переименование | `core/src/security/secret-rename.ts`, `server/routes/secrets.ts` (`PATCH`), `backend/src/app/mount-routes.ts` |
| Перенос/форк | `core/src/sessions/secret-transfer.ts`, `sessions/move-service.ts`, `sessions/manager.ts` (`forkSession`) |
| Файл `0600` | `core/src/engine/tools/secret-file.ts`, `engine/tools/fs-write.ts`/`patch.ts`, `execution/ports/execution-fs.ts` (`FsWriteOptions.mode`), `executor` (поле `mode` тела `POST /fs/write-file`) |
| `kv` → env MCP | `core/src/engine/mcp/secret-auth.ts`, `engine/mcp/client.ts` |
| Плейсхолдер в тулах | `core/src/engine/tools/instance-secrets.ts` |
| UI | `ui/src/components/chat/{SecretAutocomplete.tsx,composerHighlight.ts,SecretPlaceholder.tsx}`, `lib/vault/secretState.ts`, `stores/secretsStore.ts` |

Тесты шва: `engine/input-surface/parser.test.ts` (лексер `&`), `engine/input-surface/secret-references.test.ts` (резолвер), `server/routes/sessions-secret-refs.routes.test.ts` (маршрут и коды), `security/secret-rename.test.ts`, `sessions/secret-transfer.test.ts`, `sessions/move-service.test.ts`, `engine/tools/fs-write.test.ts`/`patch.test.ts` (права `0600`), `engine/tools/instance-secrets-placeholder.test.ts`, `engine/mcp/client.test.ts` (`kv` в env и `MCP_SECRET_ENV_CONFLICT`), `server/session-secrets.test.ts`.

Остаток за рамками этого ADR: env-подстановка в `execute_shell` (отклонена, §«Альтернативы») и внешние хранилища — [PROP-147](./prop-147-external-secret-backends.md).

## История

- 2026-11-26 — решение зафиксировано (формат адреса, `&`, fail-closed, переименование, перенос проектных секретов); спецификация вынесена в [docs/SECRETS.md](../SECRETS.md), внешние хранилища — [PROP-147](./prop-147-external-secret-backends.md).
- 2026-11-27 — статус `⚠️ Частично` → `✅ Реализовано`: волны A–C закрыты (виды `text`/`kv`, адрес в токене и fail-closed, поверхность `&`, переименование и перенос, файл `0600`, `kv` в `envSecrets`, `placeholder` в тулах); managed-backend подключён к тем же сервисам; раздел «Остаток» заменён на «Реализовано волнами» + таблица «Статус в коде»; в [docs/SECRETS.md](../SECRETS.md) сняты все пометки ⏳.
