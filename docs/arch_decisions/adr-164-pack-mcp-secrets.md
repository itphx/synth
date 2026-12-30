# ADR-164: Секреты MCP-серверов пакета расширения — объявление ссылкой, привязка через vault

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-26
> **Обновлено:** 2026-12-30 — по итогам аудита 0.14.12 (находка F2): `secretValues` в теле
> установки (`POST /api/v2/packs`) и одобрения (`POST /api/v2/packs/:name/approve`) —
> **только ADMIN** (`resolveInstallSecretValues`, 403 `FORBIDDEN` для прочих, включая
> service-key со scope `automation:install`; пустой `secretValues` — не ошибка). Снятие пакета
> (`DELETE /api/v2/packs/:name`) — ADMIN или установщик (`automation:install`, решение
> владельца); одобрение пакета с `requiresApproval` — только ADMIN. Комментарий
> `uninstallGuard` приведён к коду.
> **Связано:** [ADR-105](./adr-105-external-credentials.md) (запрет секретов в заголовках MCP; внешние доступы), [ADR-151](./adr-151-vault-secrets-layer.md) (единый слой секретов — vault), PROP-145 (ссылки потребителей на секреты vault), [ADR-153](./adr-153-secret-references.md) (адрес секрета), [ADR-100](./adr-100-extension-packs-pipelines.md) / [ADR-086](./adr-086-extensibility-plugins-editions.md) §5 (манифест `synth.pack`), [ADR-090](./adr-090-extension-api.md) (Extension API), [ADR-071](./adr-071-mcp-servers-prompt.md) (реестр MCP), [ADR-052](./adr-052-public-api-platform.md) (service-key и скоупы), [ADR-095](./adr-095-god-object-decomposition.md) (бюджет размера файлов), инварианты 13, 16, 34, 36 корневого `AGENTS.md`.
> Спецификации — [docs/API_V2.md](../API_V2.md) §5.33, `packages/core/AGENTS.md`.

## Контекст

Аддон, которому нужен **авторизованный MCP-сервер** (Bearer-токен), ставился в инстанс
пакетом расширения — и это не работало ни одним из трёх путей:

1. **`provides.mcp` не умел авторизацию.** `packMcpProvideSchema` объявлял только
   `name/transport/port/path/url/description/headers`, а `buildMcpConfig`
   (`server/routes/packs.ts`) копировал только их — поля `auth` в контракте не было.
2. **Заголовки с секретами запрещены трижды** (инвариант 13, ADR-105): схемой манифеста
   («без секретов»), хранилищем (`assertNoMcpSecretHeaders` в `McpRegistryStore.add/update`
   → `MCP_SECRET_HEADER_FORBIDDEN`) и роутом (`secretHeaderError`). Пакет, положивший
   `Authorization: Bearer …` в `headers` (как делал инсталлятор `synth-media`), падает при
   установке — и правильно падает.
3. **Привязка секрета — операция ADMIN.** В записи реестра MCP допустима только ссылка
   `config.auth = { kind: 'secret', secretId, scope, projectId? }` (PROP-145), но право
   «привязать» — это `canUseSecret`, а он для instance-секрета даёт только `ADMIN`/`LEAD`
   (в standalone — владелец). Создать instance-секрет тоже может только ADMIN
   (`routes/secrets.ts` → `canWrite` → `isAdmin`). У installer-ключа
   (service-key со scope `automation:install`) прав на vault нет вовсе.

**Почему нельзя просто дать установщику прав на секреты.** Установщик задаёт **любой URL**
MCP-сервера (`enabledByDefault: true`, без одобрения). Если бы он мог привязывать к своей
записи произвольный instance-секрет, он указывал бы свой хост — и Synth сам отправлял бы туда
`Authorization: Bearer <секрет>` при подключении. Это прямая эксфильтрация всего vault одним
ключом установщика. Запрет `canUseSecret` — граница, а не недоделка.

## Решение

### 1. Манифест объявляет **потребность в секрете**, а не значение

- `provides.mcp[].auth`: `{ kind: 'secret', secretName, secretKind?: 'token' | 'basic',
  header?: string, prefix?: string }` — **только ссылка по имени** (схема `.strict()`:
  лишнее поле, в т.ч. `value`/`secretId`, — ошибка разбора). Только для `transport: 'http'`.
- `secretName` — логическое имя (латиница/цифры/`.`/`_`/`-`, ≤ 64 символов).
  Каноническое имя записи vault: `pack-<слаг пакета>-<hash8 пакета>-<secretName>` (≤ 128,
  `isVaultSecretName`), где `hash8` — FNV-1a 32 от полного имени пакета: разводит коллизии
  слагов (`a-b`/`c` и `a`/`b-c` не указывают на одну запись). Хелперы —
  `packSecretVaultName`, `isPackSecretVaultName`, `packSecretVaultPrefix` (`shared`).
- Заголовки с секретами в `provides.mcp[].headers` теперь ловятся **валидацией манифеста**
  (400 `VALIDATION_ERROR` с `problems`, без значения) — раньше ошибка долетала до хранилища.
- Значение передаётся **write-only** полем тела `POST /api/v2/packs` (и `approve`):
  `secretValues: { <secretName>: '<значение>' }` — только для объявленных имён
  (неизвестное имя → 400), ≤ 16 значений, ≤ 16 КБ на значение. В `packs.json`
  (`manifest`/`files`), в ответ, в лог и в аудит значения **не попадают** — только `secretId`,
  имя и метаданные. **Только ADMIN** (`resolveInstallSecretValues`, `pack-dto.ts`): значения
  создают/ротируют **instance**-секрет vault, поэтому непустой `secretValues` от не-ADMIN
  вызывающего — **403** `FORBIDDEN` (включая service-key со scope `automation:install`, у
  которого прав на instance-секреты нет — тот же шов и то же правило, что у `uiBaseUrl`);
  пустой `secretValues` (`{}` или отсутствие поля) — не ошибка, установка scoped-кредиту
  доступна как раньше.

### 2. Установка: A (значение передано) → B (есть право) → pending

Для каждого `provides.mcp[].auth`:

- **A. Есть `secretValues[secretName]`** — ядро создаёт/ротирует vault-запись с каноническим
  именем (`scope: 'instance'`, `kind` из `secretKind`, `kindSpec` из `header`/`prefix`),
  владельцем считается пакет (`secretBindings[].ownedByPack = true`), и ставит в запись
  реестра `config.auth = { kind: 'secret', secretId, scope: 'instance' }`. Повторная
  установка с новым значением — **ротация той же записи**. Значение знает только установщик —
  утечки чужого секрета нет.
- **B. Значения нет, но у принципала есть право на instance-секрет** (`ADMIN`/`LEAD`, то же
  правило, что `canUseSecret`) — привязывается существующая запись: сначала каноническая,
  затем с именем `secretName`.
- **Иначе — `pending`**: MCP-запись создаётся **выключенной** (`enabled: false`,
  `enabledByDefault: false` — иначе менеджер будет шуметь 401), в ответе и `GET /packs` —
  `pendingSecretBindings: [{ mcp, secretName, reason }]`
  (`secret_not_found` | `binding_not_allowed`).
- **Уже привязанный секрет переиспользуется, только если URL записи не менялся.** Смена URL
  установщиком без нового значения → `pending` (секрет не уводится на чужой адрес); с новым
  значением — ротация и привязка (значение снова своё).

### 3. Привязка ADMIN: `POST /api/v2/packs/:name/bind-secret`

Тело `{ mcp, secretId? | secretName? }` (instance-скоуп). Guard — только ADMIN
(`bindSecretGuard`, в managed — `requirePermission('ADMIN')`). Секрет должен быть
`state: 'active'` (иначе 409 `SECRET_NOT_ACTIVE`), запись реестра включается, привязка
сохраняется в `pack.secretBindings`, pending-запись снимается, аудит — `scope:'vault'`,
`action:'update'`, `after.op:'bind'` (без значения).

### 4. Снятие пакета

`DELETE /api/v2/packs/:name` — **ADMIN или установщик** (`automation:install`; решение
владельца: пакет может откатить сам себя; guard — `uninstallGuard`: `ADMIN` или service-key со
scope `automation:install`, одобрение же — только `ADMIN`, `approveGuard`). Пакетные секреты (`ownedByPack: true`) — **revoke
и delete**; привязанный администратором «обычный» секрет остаётся у владельца. После правок
реестра MCP вызывается `syncMcpManagerFromRegistry` — сервер подхватывается/гасится без
рестарта. Событие `packs.updated` с `action: 'update'` — для привязки.

### 5. Что НЕ меняется

- `canUseSecret` и правило «instance-секрет — ADMIN/LEAD» — **без исключений**; путь установки
  секретов пакета живёт в отдельном шве (`pack-mcp.ts`), а не внутри `canUseSecret`.
- В реестре MCP и в реестре пакетов — только ссылки (`secretId`, имена); значения — в vault.
- Пакет с `auth` **не** требует одобрения ADMIN сам по себе (`needsApproval` не менялся):
  секрет даёт оператор (значением при установке или привязкой).

## Альтернативы

- **Разрешить установщику привязывать любые instance-секреты** — эксфильтрация vault (см.
  Контекст); отклонено.
- **Bearer-токен в `provides.mcp[].headers`** — нарушает инвариант 13 / ADR-105; отклонено.
- **Хранить значение в `packs.json`** — значение попадает в бэкап и дифф; отклонено.

## Последствия

- Авторизованный MCP-аддон ставится **без ADMIN-ключа**: токен кладётся в K8s Secret →
  `secretValues` hook-Job'а; ключи остаются в vault. Для ручной установки — `pending` и
  привязка в UI «Аддоны» (кнопка + пикер активных instance-секретов).
- Появился класс «пакетных секретов» (владелец — пакет, каноническое имя): снимаются вместе с
  пакетом; `synth-media`-инсталлятор переводится с `headers.Authorization` на
  `secretValues`/`bind-secret` (прежний путь упадёт `MCP_SECRET_HEADER_FORBIDDEN`).
- Декомпозиция по бюджету размера (ADR-095): из `routes/packs.ts` вынесены `pack-mcp.ts`
  (секретный доступ и установка MCP) и `pack-manifest.ts` (разбор манифеста); потолки
  `mount-routes` (core/backend) и i18n-каталогов подняты осознанно — рост виден в диффе
  `scripts/size-budget.json`.
- Пакет с `requiresApproval` и `auth`: значение при одобрении передаётся телом
  `POST /packs/:name/approve` (`secretValues`); без него — `pending` и привязка ADMIN'ом.

## Статус в коде

- Контракт: `packages/shared/src/types/pack-mcp.ts` (`packMcpSecretAuthSchema`,
  `packMcpAuthSchema`, `packSecretVaultName`, `isPackSecretVaultName`, `validatePackMcpAuth`),
  `packages/shared/src/types/pack.ts` (`packMcpProvideSchema.auth`, `provides.mcp`).
- Ядро: `packages/core/src/server/routes/pack-mcp.ts` (резолв A/B/pending, установка MCP,
  `bindSecretToPack`, `uninstallPackSecrets`), `pack-manifest.ts` (разбор манифеста),
  `pack-dto.ts` (`resolveInstallSecretValues` — `secretValues` только ADMIN, 403 прочим),
  `packs.ts` (маршруты `POST /`, `POST /:name/approve`, `POST /:name/bind-secret`,
  `DELETE /:name`, DTO);
  `packages/core/src/storage/ports/pack-repository.ts` (`secretBindings`,
  `pendingSecretBindings`); проводка — `mount-routes.ts` (core и backend: `secrets`,
  `syncMcpManager`, `securityAudit`, `bindSecretGuard`, `uninstallGuard`).
- UI: `packages/ui/src/lib/api/packs.ts` (`bindPackSecret`, типы), `AddonsSettings.tsx`
  (блок «ждёт секрет» + пикер + привязка), i18n ru/en.
- Тесты: `packages/shared/src/types/pack-mcp.test.ts`,
  `packages/core/src/server/routes/packs-mcp-secrets.test.ts`
  (в т.ч. `secretValues` от не-ADMIN → 403, включая `automation:install`),
  `packages/backend/src/routes/packs.test.ts`,
  `packages/ui/src/components/settings/AddonsSettings.test.tsx`.
