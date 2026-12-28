# Synth — архитектурные соглашения

> Здесь только то, что нужно постоянно; подробности — в `docs/`, `docs/arch_decisions/`, `.synth/skills/`; трогаешь подсистему — сначала таблица «Куда смотреть (триггеры)». Правила ведения решений и жизненный цикл документов — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md); предложения и сроки — [docs/roadmap.md](./docs/roadmap.md).

## Язык

Все сообщения, коммиты и документация — **на русском**. Не коммитить без явной просьбы пользователя.

Русский — канонический язык документации. Для публичного GitHub-зеркала поддерживаются EN-версии: `README.en.md` в корне и спецификации в `docs/en/`. Терминология — [`docs/en/GLOSSARY.md`](./docs/en/GLOSSARY.md); при расхождении с англоязычными строками продукта (UI `packages/ui/src/lib/i18n/messages/en.ts`, движок `packages/core/src/engine/system-messages.ts`) приоритет у продукта.

Пара журнала изменений: `CHANGELOG.md` — EN-файл публичного зеркала, канон — `CHANGELOG.ru.md`.

Меняешь RU-документ, у которого есть EN-версия — обнови EN в том же коммите. Если перевод отстаёт осознанно — пометь расхождение в шапке EN-файла строкой вида `> ⚠️ RU-версия обновлена <дата>; перевод отстаёт`.

## Инварианты (не нарушать)

1. План — в `project.plan`, todo — в `session.todos`; состояние менять только инструментами `plan_*`/`todo_*`, не файлами (ADR-039).
2. Хранилище — только через порты слоя хранения (`StorageContext`, ADR-096); писать в `$SYNTH_DATA_DIR` в обход порта нельзя (исключение — фикс самого хранилища/миграция схемы). **Запись сессии — только точечными мутациями** (`mutateMeta`/`mutateHistory`/`mutateMessage`/`appendMessage`); полная запись — лишь create/import/replace (ADR-144).
3. Любой LLM-вызов — через `GatewayProvider` (guard, обфускация, rate limit, аудит), включая **эмбеддинги** (`GatewayProvider.embed`, не `provider.embed`; плагины — `facade.embed`) (ADR-036/ADR-107).
4. Движки stateless: история и состояние — на бэкенде; движок получает историю + новое сообщение + контекст (ADR-022).
5. Permissions и режимы — только через permission-слой (`plan`/`act`/`yolo`, `allow`/`deny`/`ask`); не хардкодить проверки в тулах (ADR-025/ADR-028/ADR-029).
6. Транспорт UI — EventHub + TransportClient (`/ws/events`) с фоллбеком на SSE; новых **транспортных** каналов не плодить (ADR-008/ADR-009/ADR-024); каналы **шины** — сессионный, инстансный, личный и проектный `project:<id>` (ADR-162).
7. Гибрид: id удалённых сущностей — `remote:<uuid>`, маршрутизация по полю `origin`; id не смешивать (ADR-042).
8. Проект — контейнер (сессии, файлы, контекст); `projectId` опционален — сессия может жить без проекта (ADR-014/ADR-040).
9. Ошибки LLM — через `classifyLlmError`/`isLlmErrorRecoverable`; строки движка — через ключи `shared/i18n` (ADR-041).
10. Конфиг — приоритет CLI-флаги > `SYNTH_*` env > config.yaml > defaults; читать только через `@itphx/synth-shared/config` (ADR-023).
11. Состояние агента передаётся через Tool Use, а не JSON-блоком в ответе модели (ADR-039).
12. Коммит — только по явной просьбе пользователя. Новые зависимости/инструменты — только с разрешения.
13. Секреты (токены, ключи, пароли) — не коммитить и не писать открытым текстом в журнал задач и документацию (только плейсхолдеры); секреты живут в `secrets/` вне git-репозитория `synth/`.
14. AGENTS.md (корневой и пакетные) держать в актуальном состоянии: изменил поведение пакета/процесс/окружение — обнови соответствующий файл; правки инструкций согласовывать с пользователем; процедура — скилл `synth-agents-md`.
15. Создание сессии — только через единый funnel `RequestSessionService` → `EventRouter`; `SessionManager.createSession` — materialization-примитив (fork/import/материализация события), для прямых запросов его не вызывать (ADR-089).
16. Доступ к ресурсу с идентификатором проверяется **на границе**, а не в обработчике: сессия — единый prefix-guard `server/session-access-guard.ts` (вид доступа `read`/`write` выводится из HTTP-метода); граница приложения — единый fail-closed гейт с **общим** allowlist публичных путей по методу+пути (`server/app/public-routes.ts`). Матрица — `session-idor-matrix.test.ts`.
17. На нетривиальный security-фикс — инвариант и матрица тестов: негативная **и** положительная (владелец/участник проекта/`ADMIN`/`LEAD`/`AUDITOR`/чужой) + перепись по смонтированному приложению (`session-idor-matrix.test.ts`, `route-access-census.test.ts`).
18. Путь, создающий сессию, публикует `session.created` (в собственный канал или в канал родителя), а хабы подписывают владельца сами; детект — общий шов `events/child-session.ts`; подписка строго по владельцу (нет владельца — fail-closed) (ADR-089).
19. Внешний отправитель в standalone нормализуется к локальному пользователю (`local`); внешний id (`tg:<id>`) остаётся для routing/привязок/metadata (`createExternalIdentityResolver`).
20. Перед релизом — обязательный внутренний аудит безопасности: гейт `security-gate` в `release.yaml` не пропустит сборку без содержательной записи аудита версии (`docs/security/releases/<version>.json`); прогон — по `docs/security/AUDIT-CHECKLIST.md`.
21. Роли участника проекта: `VIEWER` читает, `EDITOR`/`OWNER` мутирует; read-уровень доступа **не** расширяет права на изменение. **`service-key` — не участник проекта**: его граница — проекция `allowedProjects` (`checkServiceProjectProjection`), применяемая **до** RBAC и до порта; instance-операции для ключа с непустым `allowedProjects` — fail-closed. Перепись — `service-projection-census.test.ts`.
22. Источник доверия TLS/CA один — секция `security.tls` (ADR-099): подсистемы **не** создают собственных HTTP-агентов и **не** полагаются на `NODE_EXTRA_CA_CERTS` как на конфигурацию; все исходящие — через общий транспорт (`egressFetch`/глобальный undici-dispatcher, `initTlsTrust`). TLS применяется при старте, настраивается runtime (`{dataDir}/security-tls.json`, приоритет `SYNTH_TLS_*` > runtime > config), изменения — после рестарта. TLS-параметры в DSN PostgreSQL **запрещены**.
23. Прокси — часть egress-слоя (ADR-099): секция `proxy` (HTTP/HTTPS/SOCKS5, Basic, TLS/mTLS, `noProxy`) с **именованными профилями и host-правилами** (`mode: all|selected`, `rules[]` — порядок = приоритет); настраивается в config/env и в UI «Сеть» → «Прокси»; приоритет `SYNTH_PROXY_*` > runtime > config > `fromEnv`; применяется при старте. Пароли Basic — только env/файлы; доменная аутентификация прокси (NTLM/Negotiate/Kerberos) не реализуется — делегируется egress-прокси.
24. Перезапуск инстанса — только graceful shutdown с **exit code 75** и подъём супервизором (ADR-092): `POST /api/v2/maintenance/restart {confirm:true}` → 202; режим `SYNTH_RESTART_MODE=disabled|process|supervisor`. Переинициализацию процесс-глобальных singleton'ов «на лету» не делать — только рестарт процесса.
25. Наблюдаемость — **контракт** (ADR-094): имена `synth_*` и лейблы фиксированы; `route` — шаблон (неизвестный → `other`), `session_id`/`user_id`/сырые пути/query запрещены; SSE/WS вне гистограммы. `GET /metrics` **вне** `/api/v2`, off by default, применяется после рестарта; токен — только env/файл. `/ready` ≠ liveness: деградация хранилища остаётся ready. Runbook — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).
26. Цикл обработки сообщений — **единая спецификация** ([docs/MESSAGE_FLOW.md](./docs/MESSAGE_FLOW.md)); контракт событий — [docs/API_V2.md](./docs/API_V2.md) §3.3 (ADR-118). Поведение цикла (события, шаги, статусы, индикаторы, очередь) меняется только вместе со спецификацией и тестами.
27. Синхронизация мутаций между клиентами — **инвариант**: мутация, видимая другому клиенту, публикует событие, а UI обязан его обработать. Адрес — **по скоупу сущности** (ADR-162): сессионные события — в канал сессии, проектно-скоуповые — **ровно один раз в канал проекта** `project:<id>` (не копией в каждую сессию). **`session.updated` не несёт историю** — только сводку. Гейты — `project-channel-census.test.ts`, `session-updated-census.test.ts`.
28. При `execution.mode=remote` все файловые/git/shell-тулы исполняются **только** на исполнителе; порт — `exec+fs+stream`; control plane не читает ФС агента (ADR-135).
29. Shell — произвольный код: `shell-guard`/path-периметр — guardrail, не граница; обязательны аудит исполнений и внешний чекер (ADR-136).
30. Все runtime-образы non-root; `readOnlyRootFilesystem`/сетевые классы `none|restricted|full` — контракт изоляции исполнителя (ADR-137).
31. Автоматизации — **только в проекте**: расписания, таймеры и будильники привязаны к `projectId`/`sessionId`, инстансных нет; срабатывание таймера доставляется как завершение фонового прогона (ADR-141). Перенос сессии между проектами — только через `SessionMoveService` (живые ресурсы → `409`, согласие `move_consent` даёт человек) (ADR-142).
32. Идентификатор ресурса, пришедший **в теле** запроса, проверяется так же, как `:id` на границе: `parentId` — существует и доступен **на запись**; `projectId` — право **редактирования** проекта; `source_session_id` — доступ **на чтение**. Проверки — шов в фабрике роутов, не россыпь в обработчиках.
33. Security-поля сессии — отдельная привилегия: `settings.permission`/`mcpToolSettings`/`executorProfile`/`browserProfile` меняет только владелец сессии и сквозной доступ `ADMIN`/`LEAD`; право редактирования проекта их **не** даёт. Guard — `session-security-fields-guard.ts`, блокируется **фактическое изменение** (эхо неизменённого поля не 403).
34. Журнал решений (`scope:'permission'`) — **полный и атрибутированный**: выдача и снятие сессионного `allow` пишутся с актором-**запросившим**; значение `execute_shell` маскируется (`audit-redact.ts`). Мутация security-конфигурации без парной записи в журнале — дефект.
35. Живое наследование прав (ADR-029) не ослабляется удалением: при удалении сессии её **эффективные** правила материализуются в живых детей (`sessions/parent-policy.ts`), каждому изменённому ребёнку — `session.updated` и журнал `update` (`after.reason:'parent_deleted'`).
36. Секреты — **только через vault** (ADR-151): потребитель хранит **ссылку**, значение наружу не отдаётся — ни API, ни логами, ни аудитом, ни историей сессии. Наружу — **адрес** `⟦SYNTH_SECRET:<target>⟧` (ADR-153); значение подставляется инлайн в точке потребления, неразрешённый адрес → `SECRET_UNRESOLVED` (fail-closed). Право — `canUseSecret`, Authority — сужающий слой. Осознанные исключения (файл `0600`): `master.key`, `api-key`, `postgres-password`, TLS-материалы, `oauth/<p>.client_secret`, executor-токен. Материал карты обфускации — только владельцу сессии и `ADMIN`; `AUDITOR` видит маски. Секрет MCP-сервера пакета расширения (ADR-164): манифест объявляет только имя (`provides.mcp[].auth.secretName`), значение — write-only при установке (`secretValues`) и в vault, привязка — `POST /api/v2/packs/:name/bind-secret` (ADMIN).
37. Архив сессии/проекта — **read-only** (ADR-154), держат **две точки**: prefix-guard сессии (`409 SESSION_ARCHIVED`) и guard фабрики проектов (`409 PROJECT_ARCHIVED`); порядок ответов `404` → `403` → `409`. Движок — шов `loadWritableSessionProject` для **пишущих** тул'ов; читающие работают. Архив проекта каскадно архивирует все его сессии (`archivedByProject`), разархивация поднимает только каскадные. Служебные метки не двигают `updated_at`.
38. История сессии — **протокол** (ADR-155): в открытый батч `assistant(tool_calls)` не пишет никто, каждому `tool_call_id` — ровно один `tool`-результат. Внешняя запись — только через канал доставки (`steerInbox` при ходе, `pendingMessages` без хода); прямая дозапись запрещена (исключение — `session_moved`). Восстановление хода = доигрывание незакрытых вызовов; `repairToolPairing` — страховка на отправке.
39. Доставка медиа в LLM-запрос — **один шов** (ADR-115): история хранит ссылку (`blobPath`), байты появляются **только** в `prepareRequestMessages` перед вызовом провайдера. Любая пересборка контекста посреди хода идёт через этот шов; новый `.chat`/`.chatAsync` без подготовки валит census-тест. Гидратация по индексу сообщений запрещена.
40. Раздача байтов вложений — **один шов** (`attachmentPresentationHeaders`): inline — только `image`/`video`/`audio`/`pdf` с точным MIME, **SVG — никогда**; всё прочее — `application/octet-stream` + `Content-Disposition: attachment`; `nosniff` — на **каждой** отдаче. Тип — свойство объекта, а не заявленный клиентом `Content-Type`.
41. Заявленные в ADR метрики кода — **проверяемые**: `<!-- code-metrics: <путь> = <строк> -->`, сверка — `adr-check`. Потолки размеров — `scripts/size-budget.json` (`pnpm size`), два уровня: `threshold` 800 (предупреждение, рост запрещён) и `errorThreshold` 3000 (ошибка без `exceptions` с причиной). Скоуп — весь код. Декомпозиция — бюджет, а не кампания (ADR-095).

## Карта репозитория

Монорепозиторий `synth/` (pnpm workspaces), единый стек TypeScript. Подробности по пакету — в `packages/<pkg>/AGENTS.md` (есть у `core`, `backend`, `ui`, `shared`, `storage-postgres`, `executor`; короткий — у `sdk`; у тонкой `synth` — нет).

```text
synth/
├── packages/
│   ├── shared/    @itphx/synth-shared   # Типы, Zod-схемы, протоколы, конфигурация
│   ├── core/      @itphx/synth-core     # Ядро: сессии, очередь, LLM, MCP, FileStore, API v2 (Hono), CLI
│   ├── executor/  @itphx/synth-executor # Исполнитель агентских команд: сервер исполнителя + клиент удалённого порта (ADR-077)
│   ├── storage-postgres/ @itphx/synth-storage-postgres  # Опциональный БД-драйвер слоя хранения (ADR-097)
│   ├── backend/   @itphx/synth-backend  # Hono API Hub: OIDC, RBAC, LLM Proxy
│   ├── ui/        @itphx/synth-ui       # React 19 SPA + админка (Vite)
│   ├── sdk/       @itphx/synth-sdk      # Типизированный клиент публичного API (ADR-052)
│   ├── plugin-memory/ @itphx/synth-plugin-memory  # Приватный плагин памяти (ADR-107/122)
│   ├── provisioner/   @itphx/synth-provisioner    # Приватный provisioner пулов исполнения (ADR-135)
│   └── synth/     @itphx/synth          # Публикуемая CLI-обёртка (bin: synth)
├── pnpm-workspace.yaml   tsconfig.base.json   eslint.config.js   .prettierrc
docs/                  # Документация (см. «Документация»)
docs/arch_decisions/   # ADR/PROP (индекс — README.md каталога)
.synth/skills/         # Скиллы (synth-dev, synth-release, synth-hybrid, ...)
tmp/                   # Временные файлы. Использовать его, а не /tmp в корне ФС. Не коммитится
```

Все 8 пакетов публикуются в npm; ещё два пакета приватные — `@itphx/synth-plugin-memory` (плагин памяти, ADR-107/122) и `@itphx/synth-provisioner` (provisioner пулов исполнения, ADR-135), в npm не поставляются. `@itphx/synth` — тонкая CLI-обёртка над core/ui/shared: не бандлит core в `cli.js` (external) и не копирует ассеты — всё резолвится из npm-зависимостей (ADR-038). `@itphx/synth-sdk` — самостоятельный клиент публичного API (зависит только от shared). `@itphx/synth-storage-postgres` — опциональный драйвер слоя хранения (`peerDependencies: @itphx/synth-core`, `optionalDependencies: pg`), подключается core **динамическим `import()`** только при `storage.backend=postgres` — standalone/локальный home БД не тянут. `@itphx/synth-executor` — исполнитель агентских команд (ADR-077): `dependencies` — `@itphx/synth-shared`, `peerDependencies` — `@itphx/synth-core`; даёт сервер исполнителя и клиент удалённого порта (экспорт `./client`), подключается core **динамическим `import()`** по `execution.mode=remote` (fail-closed).

**Слой хранения (ADR-096).** Домен работает только через доменные порты (`packages/core/src/storage/ports/*`), backend взаимозаменяем: `storage/memory/*`, файловые реализации (default) и **PostgreSQL** (опциональный in-tree драйвер `@itphx/synth-storage-postgres`, ADR-097). Точка сборки — `storage/storage-context.ts` (`createFileStorage`/`createMemoryStorage` + асинхронные `createStorageContextAsync`/`buildStorageContext` для динамического `import()` драйвера); выбор — `storage.backend` (`file`|`memory`|`postgres`, **fail-closed** на неизвестном значении). Файловым **по конструкции** остаётся только `blobs`: байты вложений/артефактов/скиллов/логов — в `{dataDir}/blobs`, в БД только `blob_refs` (ADR-116). Параметры PG — `storage.postgres` + env `SYNTH_POSTGRES_*`, пароль только env/файл; недоступность БД — деградированный режим (ADR-098: `fallback-file` read-only / `halt`, без авто-возврата); контракт портов — `storage/contract/*` (живая БД — env `SYNTH_TEST_POSTGRES_DSN`). Детали — ADR-096/097/098/116, [packages/core/AGENTS.md](./packages/core/AGENTS.md).

**Наблюдаемость (ADR-094).** `packages/core/src/metrics/` — свой мини-реестр (counter/gauge/histogram, exposition 0.0.4, middleware с шаблоном route, process/collectors), роуты `/metrics` и `/health`/`/ready`. Каталог метрик, скрейп, алерты — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md), правила — инвариант 25.

### Слои зависимостей

```text
@itphx/synth-shared  ←  контракты + межупаковочная инфраструктура, без бизнес-логики
       ↑
@itphx/synth-core    ←  импортирует shared, содержит всю общую логику
       ↑
┌──────┴──────┐
@itphx/synth-backend │ @itphx/synth-ui     ←  импортируют core
       ↑
@itphx/synth-sdk   ←  клиент публичного API: shared (ADR-052)
@itphx/synth-storage-postgres  ←  опциональный БД-драйвер слоя хранения: peer-dep core (ADR-097)
@itphx/synth-executor  ←  исполнитель агентских команд: shared + peer-dep core (ADR-077)
@itphx/synth   ←  тонкая CLI-обёртка: core + ui + shared (npm-потребители)
```

**Переиспользуемые роуты.** Общая логика HTTP-роутов живёт в core-фабриках (`createSettingsRoutes`, `createDictionaryRoutes`, `createProviderRoutes`, `createModelRoutes`, `createSessionRoutes`, `createProjectRoutes`, `createFsRoutes`, `createMessageRoutes`, `createQueueRoutes`, `createAgentRoutes`, `createMcpRoutes`, `createPipelineProjectRoutes`); backend монтирует их и добавляет только RBAC/rate-limit/специфику через `opts` (guard'ы, `messages` для i18n, хуки). Дублировать хендлеры в backend нельзя.

## Команды

Из корня `synth/`:

```bash
./scripts/dev.sh                    # backend (:5000) + UI (:5002)
./scripts/dev.sh backend | ui | core | all
./scripts/standalone.sh             # standalone из собранных npm-пакетов (см. DEVELOPMENT.md)

pnpm install                # установка зависимостей
pnpm build                  # сборка всех пакетов
pnpm typecheck              # проверка типов
pnpm lint                   # ESLint
pnpm warnings               # гейт предупреждений линта: сумма сверяется с scripts/warnings-budget.json
pnpm layers                 # гейт слоёв зависимостей пакетов (scripts/layers-check.mjs): обратный импорт валит сборку
pnpm size                   # ратчет размера файлов (god-объекты): потолки — scripts/size-budget.json, рост выше потолка валит гейт (ADR-095)
pnpm images:pin             # гейт digest-пинов базовых образов (scripts/image-pin-check.mjs)
pnpm release:readme         # гейт «версия в README = версия пакета» (scripts/readme-version-check.mjs)
pnpm test                   # Vitest
pnpm bundle:budget          # бюджет размера чанков UI-сборки (scripts/bundle-budget.json)
pnpm clean                  # очистка dist/
```

**Обслуживание инстанса** (runbook — [docs/MAINTENANCE.md](./docs/MAINTENANCE.md)):

```bash
synth doctor                 # health инстанса (--json) — ADR-091
synth backup --out <dir>     # архив каталога данных (--with-secrets|--with-workspace|--live|--encrypt [--key-file]) — ADR-091
synth restore <archive>      # восстановление (--dry-run|--yes|--no-safety-copy|--key-file) — ADR-091
synth migrate                # миграции схемы данных (--dry-run|--yes) — ADR-092
synth update [--check] [--apply] [--channel auto|stable|beta] [--to <version>] [--registry <url>]  # проверка/обновление/откат по каналу (--dry-run|--yes|--json) — ADR-092/ADR-133
synth uninstall              # удаление инстанса (--purge|--purge-db|--dry-run|--yes; по умолчанию данные сохраняются) — ADR-092
synth storage migrate --to postgres|file  # перенос данных инстанса между backend'ами хранения, идемпотентно (--dry-run|--yes) — ADR-097
synth analytics rebuild [--from <date>] [--dry-run|--yes]  # идемпотентная пересборка суточных роллапов аналитики (ADR-102)
synth memory status|list|index|rebuild|drop|providers|stats|clear  # портал памяти: провайдеры, факты, индексы, очистка (--scope, --wait, --json) — ADR-107/ADR-160
synth mcp list|add|test|remove|reconnect  # реестр MCP локального инстанса; ключ читается внутри, не печатается — ADR-071/ADR-131
synth service install|status|start|stop|restart|enable|disable|logs|uninstall  # userspace-сервис systemd (--user): шаблонный unit, автозапуск, linger, логи — ADR-134
```

**Каналы обновлений (ADR-133).** Секция `updates` (`check`/`channel`/`intervalHours`/`stableRegistry`/`betaRegistry`; env `SYNTH_UPDATES_*`, приоритет **env > runtime(UI) > config > default**): канал `auto` выводится из версии (`-beta.` ⇒ beta), автопроверка **выключена по умолчанию**, явная (`synth update --check`, `?force=1`) всегда игнорирует кэш (успех 24 ч, ошибка 1 ч); self-update — только при user-level npm prefix, бета-реестр Gitea читается без токена. Детали — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) §«Обновления (ADR-133)», API — [docs/API_V2.md](./docs/API_V2.md) §5.24.

**Перенос проекта между инстансами** (ADR-091 §6, по умолчанию без секретов — карта обфускации Gateway вырезается, `--with-secrets` только ADMIN/LEAD; materialization с новыми id):

```bash
synth project export <projectId> [--out <file|dir>] [--with-workspace] [--with-secrets]  # портативный экспорт проекта (--with-secrets — только ADMIN/LEAD)
synth project import <archive> [--name <name>] [--merge-into <projectId>] \
  [--with-workspace] [--dry-run|--yes]                                        # импорт (без --dry-run и --yes — отказ)
```

Тот же перенос доступен по HTTP API (`GET /api/v2/projects/:id/export`, `POST /api/v2/projects/import`
— скачивание архива и импорт multipart; спека — [docs/API_V2.md](./docs/API_V2.md) §5.8.1).

Тот же контур доступен из UI (Настройки → «Обслуживание», только ADMIN) и по admin-API `/api/v2/maintenance/*` (managed — `ADMIN`, core — `requireAuth`); восстановление — **офлайн-операция** (применяется при следующем старте, `appliesOnNextStart`). Там же — **перезапуск инстанса** (`GET/POST /api/v2/maintenance/restart`): graceful shutdown с exit 75, режим `SYNTH_RESTART_MODE` (default `disabled`; `dev.sh` — `supervisor`, Helm — `process`), см. инвариант 24. Процедуры — [docs/MAINTENANCE.md](./docs/MAINTENANCE.md); спека — [docs/API_V2.md](./docs/API_V2.md) §5.31.

Сборка core копирует `prompts/` и `definitions/*.json` в `dist/` — это **fallback для Docker**; источник истины промптов — `packages/core/prompts` (публикуется в npm через `files`), дубликатов ассетов нет (ADR-038). Логи dev-запуска: `tmp/backend.log`, `tmp/ui.log`, `tmp/core.log`.

## Порты

| Сервис | Порт | Env var |
|--------|------|---------|
| synth-backend | 5000 | `SYNTH_PORT` |
| synth-ui | 5002 | `VITE_PORT` |
| synth-core | 4300 | `SYNTH_CORE_PORT` |

## Окружение

### Запуск

`./scripts/dev.sh [backend|ui|core|all]` из `synth/` — ставит `SYNTH_AUTH_DEBUG=true`, `SYNTH_DATA_DIR` (дефолт `<repo>/../data`), порты, `SYNTH_RESTART_MODE=supervisor`, `SYNTH_CONFIG=packages/backend/config.yaml` (если есть). Контейнерные сценарии (`docker-compose.yml`, профили `all-in-one`/`split`) — [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

### Данные

`$SYNTH_DATA_DIR` (env `SYNTH_DATA_DIR` или `storage.dataDir`, дефолт `/var/synth/data`); запись атомарная `.tmp.{uuid}` → `rename()`.

```text
$SYNTH_DATA_DIR/ → sessions/ projects/ providers/ models/ agents/ context/ blobs/(attachments/, artifacts/, skills/, processes/) auth/(sessions,states,profiles) secrets/(master.key, api-key, ssh-keys/, oauth/)
```

Локальный home — `--home`/`SYNTH_HOME` (ADR-079): разные home — независимые инстансы. Ротация мастер-ключа — `synth secrets rotate` ([docs/MAINTENANCE.md](./docs/MAINTENANCE.md)).

### Аутентификация

Все API (кроме `GET /health`) требуют аутентификации, иначе 401. Роли: `ADMIN`, `USER`, `LEAD`, `AUDITOR`.

| Режим | Где | Когда | Механизм |
|-------|-----|-------|----------|
| Debug | backend | `SYNTH_AUTH_DEBUG=true` | тестовые ключи (ниже) |
| API Key | backend | прод без OIDC | `SYNTH_API_KEY` → роли из `auth.apiKeyRoles`, по умолчанию `USER` |
| OIDC | backend | прод с Keycloak | JWT + cookie `user_session` |
| Local | core | `synth serve` | один ключ → ADMIN (в гибриде — роли с сервера) |
| Service-key | оба | машинный доступ (ADR-052) | `Bearer synth_svc_…` → `{id:'service:<keyId>', roles}` + `scopes`/`allowedProjects` |

Парольный вход (ROPC) ограничен по частоте (managed 5/мин, core 10/мин → `429 RATE_LIMITED`); cookie standalone `synth_session` — HMAC v3 с `iat`, managed `user_session` — сессии в памяти процесса. Детали — [docs/KEYCLOAK.md](./docs/KEYCLOAK.md) §6, [docs/API_V2.md](./docs/API_V2.md) §5.28.

### Тестовые пользователи (debug)

Базовый URL: `http://localhost:5000/api/v2`, заголовок `Authorization: Bearer <ключ>`.

| Пользователь | Ключ | Роли |
|-------------|------|------|
| admin | admin-key-123 | ADMIN |
| developer | user-key-456 | USER |
| lead | lead-key-789 | LEAD |
| auditor | auditor-key-012 | AUDITOR |

### Остальное — в docs/

- **Наблюдаемость** (`/metrics` off by default, `/ready` всегда) — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).
- **Списки: пагинация и сводные DTO** (ADR-118 §4) — [docs/API_V2.md](./docs/API_V2.md) §5.
- **Капы чтения файлов и diff** (`storage.maxReadBytes`/`maxPreviewBytes`, лимиты FS/git) — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) §«Хранилище и рабочий каталог», [docs/API_V2.md](./docs/API_V2.md) §5.12/§5.15.
- **Память** (плагин, провайдеры, индексы) — [docs/MEMORY.md](./docs/MEMORY.md).
- **Runtime-настройки** (`GET/PUT/DELETE /api/v2/settings/*`, live/`restartRequired`) — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md).

## Процесс разработки

### Стадии

Переход — только после критерия и явной команды пользователя (или молчаливого согласия).

1. **Investigate** — прочитать затронутые файлы, найти паттерны, задать вопросы. Не править код, не запускать сервер. *Критерий:* сформулированы файлы под правку и почему.
2. **Plan** — атомарный todo-список, оценка влияния на другие части, подтверждение пользователя. *Критерий:* пользователь подтвердил план (или сказал «приступай»).
3. **Implement** — строго по плану, минимальными правками, в код-стиле проекта. *Критерий:* `pnpm build` из `synth/` без ошибок.
4. **Verify** — по порядку: `pnpm typecheck` → `pnpm lint` → `pnpm test`; затем `./scripts/dev.sh backend` + curl затронутых эндпоинтов; затем `./scripts/dev.sh` (backend+UI) и визуальная проверка UI в браузере. Не ставить новые инструменты, не писать сложные bash-скрипты, не гонять LLM без просьбы, не писать в JSON-хранилище вручную (провайдер/модель — через API, сообщение — `POST /sessions/:id/prompt`). *Критерий:* typecheck+lint+test зелёные, эндпоинты отвечают ожидаемым кодом/форматом.
5. **Document** — обновить затронутые `AGENTS.md` (корневой и пакетные), если изменилось окружение/процессы/поведение пакета; неочевидные решения зафиксировать в задаче; правки инструкций согласовать с пользователем (скилл `synth-agents-md`). *Критерий:* готово к следующей сессии.

### Роутинг задач по агентам

| Тип задачи | Агент | Пример промпта |
|---|---|---|
| **Bug fix** | `@fixer` | «Почини баг: при логине с неверным паролем падает 500 вместо 401» |
| **Тестирование / QA** | `@tester` | «Проверь что модуль auth не сломан после изменений», «Прогони smoke-сценарии через Playwright» |
| **Исследование / консультация** | `@researcher` | «Как устроена авторизация?», «Найди все места где используется Redis» |
| **Обслуживание инстанса** (реестры агентов/MCP/скиллов, настройки, бэкапы, диагностика) | `@keeper` | «Проверь health инстанса», «Почему MCP-сервер не виден в сессии?», «Сделай бэкап данных» |
| **Публикации о Synth** (релиз, новый AD, репост) | `@publisher` + скилл `media-hub` (оба **поставляются пакетом** `synth-media`, не встроены в ядро) | «Сделай пост о релизе vX.Y.Z по skill media-hub» |

Агенты уже настроены — не дублируй их инструкции, просто передавай задачу.

### Типичные ошибки

1. Кодить без исследования — приводит к переделкам.
2. Автоматизация ради автоматизации — скрипт на 100 строк вместо 3 строк curl и визуальной проверки.
3. Ставить зависимости для тестирования — всё настроено; чего не хватает — сказать пользователю.
4. Запускать сервер вне `dev.sh` — порты и env уже настроены, свой способ не изобретать.
5. Писать в JSON-хранилище вручную — только через API (исключения: баг самого хранилища, миграция схемы).
6. Смешивать стадии — нельзя одновременно исследовать, кодить и тестировать.

### Тех. долг

Известные архитектурные долги — не блокируют работу, закрываются отдельными задачами. Запись ведётся здесь; при закрытии пункт удаляется; детали задач и закрытые пункты — в архиве проекта (вне репозитория).

- **История сессии хранится как единый документ — O(длина истории) на чтение и на запись.**
  `SessionManager.getSession` отдаёт **все** сообщения сессии, а `mutateHistory` в PostgreSQL
  переписывает всю историю (`_writeSession` → `DELETE` + массовый `INSERT`). На сессиях в тысячи
  сообщений это секунды на «лёгкий» роут и 10–19 с на `POST /sessions/:id/abort` (замеры и корни —
  project plan, пункт «Перф длинных сессий: ДИАГНОЗ»); наследие монолитных JSON-файлов. Закрывается
  поэтапно: диффная запись истории и лёгкое чтение метаданных (P1/P2), мгновенный «Стоп» (P3),
  дроссель перечитывания истории в UI (P4) и ADR о перестройке хранения истории
  (сегменты/нормализация) — пункты плана «Perf P1…P4» и «Решение: перестройка хранения истории».

### Unit-тесты

Vitest:

```bash
cd synth && pnpm test
cd synth/packages/core && pnpm test -- --run src/engine/tools/task.test.ts
```

## Соглашения по коду

### Именование (TypeScript, strict)

| Элемент | Стиль | Пример |
|---------|-------|--------|
| Файлы | `kebab-case.ts` | `session-manager.ts` |
| Классы/Интерфейсы/Типы | `PascalCase` | `SessionManager`, `interface SessionStore` |
| Функции | `camelCase` | `getSession()` |
| Константы | `UPPER_SNAKE_CASE` | `MAX_RETRIES = 3` |
| Приватные методы | `_camelCase` | `_internalMethod()` |
| API маршруты | `kebab-case` | `/api/v2/sessions` |

### Порядок импортов

```typescript
// 1. Node.js builtins
import { readFile } from 'node:fs/promises';

// 2. Внешние библиотеки
import { Hono } from 'hono';

// 3. @itphx/synth-shared
import { type Session } from '@itphx/synth-shared';

// 4. Локальные модули
import { SessionStorage } from '../storage/sessions.js';
```

### Коммиты

```bash
git commit -m "feat: добавлен эндпоинт для списка провайдеров"
git commit -m "fix: исправлена обработка пустых сессий"
git commit -m "refactor: упрощён ChatOrchestrator"
git commit -m "docs: обновлён AGENTS.md"
git commit -m "test: добавлены тесты для SessionStore"
```

## Рабочий каталог и инструменты

Рабочий каталог file/shell/git-тулов: `env SYNTH_DEFAULT_WORKSPACE` > `config storage.defaultWorkspace` > `{DATA}/workspaces/default`; runtime — `PUT /api/v2/settings/workspace`. Резолвинг: `session.worktree.directory` (ADR-114) → `project.workspace` → default.

- **Периметр.** Файловые/поисковые/shell/git-тулы работают внутри рабочего каталога сессии **или** корня проекта (`project.workspace`); относительный путь — норма, абсолютный вне периметра → `permission ask` (`external_directory`). Технически — `ToolContext.allowedRoots` + `toolRoots`/`isSymlinkEscapeInRoots` (`engine/tools/path-utils.ts`). Служебные каталоги инстанса (`$SYNTH_DATA_DIR`) — не файлы проекта.
- **Гейт workspace** (ADR-075): без `project.workspace` file/shell/git-тулы отклоняются permission-слоем с причиной `workspace`; после `project_create`/`project_attach`/`project_workspace_set` готовность перечитывается в том же ходе.
- **Проектные тулы** (`project_*`, `project_log_*`, `project_invariants_*`, `plan_*`, `todo_*`, `get_project_info`, `list_repos`) привязаны к проекту сессии — id/path другого проекта подставить нельзя.
- **Git/SSH** (ADR-076): `repo_path` — относительный внутри workspace; SSH-ключи per-agent зашифрованы (`secrets/ssh-keys/`).
- **Вложения в workspace** (ADR-115): `attachments/` — материализованные отброшенные вложения и `save_attachment`; оригиналы — в `{dataDir}/blobs` (ADR-116).

Каталог тулов (группы, capability, plan-режим, `deny`), встроенные скиллы, MCP-слои — [docs/TOOLS.md](./docs/TOOLS.md). Роли агентов и миграция прежнего набора, онбординг-интервью — [docs/AGENT-ROLES.md](./docs/AGENT-ROLES.md).

## Вложения и мультимодальность (ADR-115)

Модель контента расширена аддитивно: медиа-часть несёт ссылку (`MediaPartData`: `blobPath`/`sha256`/`mime`/`size`/`name?`), `content` — плейсхолдер, в LLM-сообщении вложение — ссылка `LLMMessage.mediaRefs`, а `LLMMessage.attachments` (байты) заполняет единственный шов подготовки запроса (инвариант 39). Оригиналы — в `{dataDir}/blobs/attachments/<sha2>/<sha256>` (content-addressed, `blob_refs`, ADR-116), в сообщении только ссылка. Загрузка — multipart, raw-body и chunked (TTL 1 ч); гидратация native → aux-текст → отброс; сжатие и `stripMetadata` — только на границе отправки; вложения тулов (`ToolResult.attachments`) попадают в **текущий** ход. Байты доставляются ровно перед вызовом провайдера (`prepareRequestMessages`, `packages/core/src/engine/attachments/prepare.ts`), поэтому steering-инъекция, recovery после overflow, mid-turn compression и дочерняя сессия саб-агента получают медиа автоматически. Детали (протокол загрузки, миниатюры, derive, staging, GC, метрики) — [ADR-115](./docs/arch_decisions/adr-115-multimodal-input.md), [ADR-116](./docs/arch_decisions/adr-116-instance-state-and-blob-ports.md), HTTP — [docs/API_V2.md](./docs/API_V2.md) §5.6.1.

## Внешние события и хуки

Хуки — `HookBus` (`engine/hooks/`, ADR-030): `on/off/emit/emitAsync`, priority, sync (pre, blockable/patch) и async (post, fire-and-forget, timeout 5s); эмиты `pre_tool_use`/`post_tool_use`/`plan_approved`/`permission_denied`/`agent_spawned|completed|failed`/`session_start|end`.

События — `EventRouter` (`engine/events/`, ADR-089): `allowedSources` → dedup → `EventBinding` → `RouteRuleProvider` → фоллбек (`autoBind`/`defaultMode`); `EventIngress` — ingest, `EventDelivery` — `run`/`defer`, `DecisionRuleProvider` — decision-шаг; хранилища `{dataDir}/events/*`. Создание сессии — только через funnel (инвариант 15). Владелец — человек (`principalId`), в standalone нормализуется к `local`; права — роли профиля, `identity.roles` только **сужают** (fail-closed); ключи binding-key ≠ service-key (at-rest sha256). Расписания — ADR-051, webhooks — ADR-052 §5.29, конфиг `events`/`webhooks`/`decision`/`scheduler` — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md), эндпоинты и коды — [docs/API_V2.md](./docs/API_V2.md).

## UI-конвенции

Правила компонентов, чата, панелей, настроек и мобильного адаптива — [packages/ui/AGENTS.md](./packages/ui/AGENTS.md); панель настроек — ADR-072; PWA — [ADR-044](./docs/arch_decisions/adr-044-mobile-adaptive-ui-pwa.md).

- Мутация, видимая другому клиенту, публикует событие, а UI обязан его обработать (инвариант 27); `fs.changed` обновляет дерево/редакторы/Git с debounce.
- Вопрос — док над композером; фоновые прогоны — вкладка «Процессы»; worktrees — «Проект» + селектор каталога; вложения из тулов — служебный `Notice`; админ-разделы «Метрики»/«Аддоны» (API — `observabilityApi`, `packsApi`, `pipelinesApi`).
- Иконки и цвета — реестры `PROJECT_ICON_KEYS`/`PROJECT_COLOR_KEYS` (`shared/types`): валидация на записи (400), нормализация при чтении; UI — `EntityIconPicker`; детали — [packages/shared/AGENTS.md](./packages/shared/AGENTS.md).
- Мобильный адаптив — три зоны (≤768 / 769–1199 / ≥1200 px), классы на `<html>`, оверлей-дроверы, touch-first, `ConfirmDialog`, `useBackClose`; PWA — ручной app-shell, авто-обновление.

## Среды и деплой

- **dev** — `./scripts/dev.sh`; **test** — Fleet (`synth-deploy`); **preprod** — Helm-чарт из Gitea; **prod** — у клиентов (self-host).
- Правило: изменения — dev, проверка — test, релиз — push master → сборка пакетов → preprod.
- **Деплой, K3s, чарт, сетевые политики, CI, бета-канал — скилл `synth-k3s-deploy`** и `synth-deploy/AGENTS.md`; публикация — [docs/PUBLISHING.md](./docs/PUBLISHING.md).

## Индекс решений и предложений (ADR / PROP)

Сводка собирается скриптом: `pnpm adr:write` (`node scripts/adr-check.mjs --write`), проверка — `pnpm adr:check`. Полные таблицы и темы — [docs/arch_decisions/README.md](./docs/arch_decisions/README.md); правила и статусы — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md); сроки — [docs/roadmap.md](./docs/roadmap.md).

<!-- ad-index:start -->
Всего документов: 144 (Решения: 82, Частично: 29, Предложения: 20, Vision: 7, Icebox: 2, Legacy: 4).
Удалено: 35 (принятые и поглощённые предложения).
Полные таблицы и темы — [docs/arch_decisions/README.md](./docs/arch_decisions/README.md); правила и статусы — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md).
<!-- ad-index:end -->

Правило: `docs/arch_decisions/` — единственный дом ADR/PROP; номера стабильны и не переиспользуются. ADR-файлы не переносятся и не удаляются; PROP удаляется после принятия/поглощения (связь — `Источник` в ADR и таблица в README).

## Куда смотреть (триггеры)

Полная таблица «трогаешь → читай» — [docs/TRIGGERS.md](./docs/TRIGGERS.md). Самые частые:

- storage / порты / деградация → ADR-096, ADR-098, ADR-144
- события / WS / SSE / хуки → ADR-008, ADR-009, ADR-024, ADR-030
- permissions / plan-act / Authority → ADR-025, ADR-028, ADR-029, ADR-106
- промпт / инструкции / MCP в промпте → ADR-069, ADR-070, ADR-071
- инструменты / executor / тулчейн → ADR-135, ADR-136, ADR-137, [docs/EXECUTION.md](./docs/EXECUTION.md)
- релиз / публикация / аудит → [docs/PUBLISHING.md](./docs/PUBLISHING.md), [docs/security/](./docs/security/)

## Документация

Разделение аудиторий: **пользовательская документация** — портал [docs.synth.itphx.ru](https://docs.synth.itphx.ru/) (только на русском), в репозитории не дублируется; **для разработчиков** — `docs/` и `AGENTS.md`. Полный список — каталог `docs/` и [README.md](./README.md).

- [docs/API_V2.md](./docs/API_V2.md) — API v2: эндпоинты, RBAC, коды, пагинация, транспорт; [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) — конфигурация и runtime-настройки.
- [docs/TRIGGERS.md](./docs/TRIGGERS.md) — таблица «трогаешь → читай» (подсистема → ADR/док/скилл); [docs/AGENT-ROLES.md](./docs/AGENT-ROLES.md) — роли агентов, миграция прежнего набора, онбординг-интервью.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md), [docs/roadmap.md](./docs/roadmap.md), [docs/arch_decisions/README.md](./docs/arch_decisions/README.md) — архитектура, правила ADR/PROP, индекс и сроки.
- [docs/MESSAGE_FLOW.md](./docs/MESSAGE_FLOW.md), [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md), [docs/MEMORY.md](./docs/MEMORY.md), [docs/PIPELINES.md](./docs/PIPELINES.md), [docs/WORKTREES.md](./docs/WORKTREES.md), [docs/SECRETS.md](./docs/SECRETS.md) — подсистемы.
- [docs/PUBLISHING.md](./docs/PUBLISHING.md), [docs/UPGRADE.md](./docs/UPGRADE.md), [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md), [docs/MAINTENANCE.md](./docs/MAINTENANCE.md), [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md) — сборка/релиз, переходы между версиями, dev-окружение, эксплуатация.
- Скиллы и процедуры — `.synth/skills/`; пакетные правила — `packages/<pkg>/AGENTS.md`; [docs/TOOLS.md](./docs/TOOLS.md) — каталог инструментов.
