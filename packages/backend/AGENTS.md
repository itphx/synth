## Роль и границы

- Hono API Hub: единое дерево `/api/v2/*` поверх ядра `@itphx/synth-core` (ADR-017, ADR-022).
- LLM-вызовы сам не считает и провайдеров не реализует: хранит конфиги провайдеров/моделей и отдаёт их ядру.
- Движки не поднимает и их процессами не управляет.
- HTML не рендерит: UI и админка — в другом пакете (`synth-ui`).
- Движки stateless: история и состояние живут на бэкенде (через core), не в движке (ADR-022).

## Что из core, что локально

Детали — [docs/backend/core-vs-local.md](../../docs/backend/core-vs-local.md).

## Правила эндпоинта

- Всё API — единое дерево `/api/v2/*`; админка отличается правами, не путём.
- Роутер — фабрика `createXxxRoutes(...)`, монтируется в `src/app/mount-routes.ts` через `app.route(...)`. Новый роутер = фабрика + одна строка в `mount-routes.ts`.
- RBAC — только через `AuthKit`: `getCurrentUser`, `attachUser`, `requireAuth`, `requireAdmin`, `requirePermission(...roles)` (`src/auth/middleware.ts`). Проверок ролей внутри роутеров не хардкодить.
- `attachUser` вешается глобально (`app.use('*', ...)`) до роутов и просто кладёт `c.set('user')`. Семантика HTTP у guard'ов: нет аутентификации → **401 `UNAUTHORIZED`**; аутентифицирован, но роли/права не хватает → **403 `FORBIDDEN`** (`requireAuth` — только 401; `requireAdmin`/`requirePermission` — 401 без пользователя, 403 без нужной роли).
- Формат ошибки — `{ error: { code, message } }`; встречающиеся коды: `VALIDATION_ERROR`, `NOT_FOUND`, `UNAUTHORIZED`, `FORBIDDEN`, `BAD_REQUEST`, `RATE_LIMITED`, `INTERNAL_ERROR`. Исключение: FS и git отдают shared-форму `{ error: { error, code } }` (`FsError`).
- Общий 404 — `app.notFound` в `src/app.ts`; тексты — через `t()`.
- Rate limiter (`createRateLimiter(max, windowMs, message?, keyOf?)`; in-memory, по умолчанию ключ — `Authorization` или `x-forwarded-for`) вешается на публичные мутации: `prompt`, `spa-login`, `providers/:name/test`, `models/fetch`, LLM-прокси. **На входах (`/auth/login`, `/auth/spa-login`) ключ — `authRateLimitKey`, а не `Authorization`**: аутентификации там ещё нет, заголовок клиент-контролируем и перебор обходится его ротацией (проверено пробой — 8 разных `Bearer` подряд не давали `429`); `authRateLimitKey` = адрес пира + **последний** хоп `X-Forwarded-For` (его дописывает доверенный прокси; подставленные клиентом значения остаются левее и на ключ не влияют). Лимит **тяжёлых операций с сессиями** (`import`/`import-batch`/`export`/`fork`/`merge`) настраивается instance-wide через `limits.sessionOpsPerMinute` — порог передаётся **динамическим геттером** (`() => deps.sessionOpsPerMinuteSettings.getValue()`), поэтому runtime-значение из `/settings/limits` применяется без рестарта; `0` — лимит выключен (счётчик не ведётся). Превышение → 429 `RATE_LIMITED` с заголовком `Retry-After` (секунды до конца окна).
- Вход валидируется Zod-схемами из `@itphx/synth-shared` (образец — `src/routes/models.ts`).
- Порядок регистрации важен: статические сегменты объявляй раньше параметрических (в `routes/agents.ts` `/all` зарегистрирован до `/:id`).
- Часть admin-роутов живёт в `src/main.ts`, а не в `app.ts`/`app/mount-routes.ts` (`POST /admin/shutdown`, заглушка `GET /admin/sessions/blocked`), т.к. требует server/graceful shutdown.
- CORS — динамический: explicit `SYNTH_CORS_ORIGIN` → белый список `synth.server.allowedOrigins` → разрешить всё.

## Монтирование роутов (`src/app/mount-routes.ts`)

Полная карта монтирования — [docs/backend/mount-routes.md](../../docs/backend/mount-routes.md).

## Вложения и мультимодальный ввод (ADR-115)

- **Staging без сессии.** `POST /api/v2/attachments` + `GET`/`HEAD /:sha256` — объект **не привязан к сессии** (шлюзы, внешние события, пайплайны), адресация content-addressed. Managed: `requireAuth` + `scopeGuard('events:ingest')`, core: `requireAuth`; лимиты и разбор multipart — те же, что у загрузки в сессию (`readAttachmentUploadForm`), контур ограничен `attachments/`.
- **Настройки.** `GET/PUT/DELETE /api/v2/settings/attachments` — ADMIN (чтение и запись). `createLiveAttachmentsSettings` отдаёт резолвер; сервис вложений, промпт и GC читают его на каждый вызов, поэтому `restartRequired: false`. `lookupModel` = `createModalityModelLookup({ providers, models })`: aux-модель обязана существовать в каталоге и принимать модальность семейства, иначе 400 (частичных сохранений нет); `modalityModels` при PUT заменяется целиком.
- **Detach.** `POST /api/v2/sessions/:id/background` — детали в строке `/api/v2/sessions`; проверка прав — граничный prefix-guard (`write`), в обработчике проверок нет (инвариант 16).
- **Пайплайны.** Вложения прогонов — в строке пайплайнов: валидация до старта, вход `input.attachments`, регистрация ссылок; derive aux-моделью идёт тем же швом `prepareRequestMessages` (`hydrateStepAttachments` → `hydrateMediaRefs`), что у сессий (своего base64-цикла в backend нет).
- **MCP-исполнитель (split, ADR-077).** MCP-серверы поднимает исполнитель; протокол **5** и `features.mcpAttachments` в `GET /capabilities` — `POST /mcp/call` отдаёт `attachments[]` (base64), core-клиент `ExecutorMcpClient` пробрасывает их в `McpManager`, а blob пишет control plane через `AttachmentService`. Исполнитель ≤ 4 просто не отдаёт поле — результат текстовый, вызов не падает (версию проверять не нужно: поле аддитивное).
- **Данные.** Байты — только blob-порт (том), в БД — `blob_refs` (ADR-116); backend не пишет вложения мимо `AttachmentService`.

## Аутентификация

Детали — [docs/backend/auth.md](../../docs/backend/auth.md), [docs/KEYCLOAK.md](../../docs/KEYCLOAK.md).

## Транспорт событий

Детали — [docs/backend/transport.md](../../docs/backend/transport.md).

## LLM Proxy

- Единственный LLM-эндпоинт backend — `POST /api/v2/llm/chat/completions` (OpenAI-совместимый), роутер `src/routes/llm.ts`.
- **Дефолт шлюза — включён** (ADR-147): общий `llmGateway.enabled: true` из shared-дефолта/схемы, профильные `baseDefaults` для шлюза не нужны (`loadBackendConfig` их не передаёт). Обфускация секретов, аудит каждого запроса и rate limit работают «из коробки». Явные `config.yaml` / `SYNTH_LLM_GATEWAY_ENABLED` и runtime-тумблер из UI (`settings.json`, `mergeLlmGatewayConfig`) выше дефолта. Эффективное значение — `deps.gatewayConfig.enabled`; при выключенном шлюзе `/health` и `/ready` отдают `llmGateway:'disabled'` + `warnings:['llm-gateway-disabled']`.
- ADR-052: на прокси навешан `scopeGuard('llm:chat')` — service-key без `llm:chat` → `403 SCOPE_REQUIRED` (проектной проекции у прокси нет).
- Реализован на ядре: `GatewayProvider` + `ProviderFactory` + `AuditLogger`/`RateLimiter`/`SecretPatternStore`. Любой LLM-вызов — только через Gateway (ADR-036); провайдера напрямую не инстанцировать. `tool_choice` (`auto`|`none`|`required`) из тела пробрасывается в `chat`/`chatAsync` провайдера (`ChatOptions`, только вместе с `tools[]`) — им идёт финальный шаг-отчёт по лимиту шагов; `GatewayProvider.chat` пробрасывает опции как `chatAsync`.
- ADR-094: прокси передаёт `onCall: createLlmCallRecorder(deps.metrics)` в `GatewayProvider` (при `metrics.enabled`) — единственная точка `synth_llm_*`; не считать LLM-вызовы в обход Gateway.
- Один `AuditLogger` и один payload-лог шарятся между оркестратором и чтением (`/api/v2/audit`, `/api/v2/logs/llm`) — не создавай вторые.
- Runtime-тумблеры Gateway/security из UI применяются на живой оркестратор через колбэки `onLlmGatewayChange`/`onSecurityChange` в `src/app/deps.ts`.

## Конфигурация и i18n

- Единственная точка входа конфига — `loadBackendConfig()` (`src/lib/app-config.ts`) → shared `loadConfig`; возвращает `{ synth, dataDir, workspacesRoot, port, auth }`.
- `buildAuthConfig` читает `SYNTH_AUTH_DEBUG`, `SYNTH_API_KEY`, `SYNTH_API_KEY_ROLES`, `SYNTH_OIDC_*`, `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` (legacy-алиас `SYNTH_SESSION_MAX_AGE` — минуты, однократный warn; новое имя приоритетнее), `SYNTH_TEST_*_KEY`; тестовые пользователи — только при debug. Роли API-ключа валидируются (`ADMIN|USER|LEAD|AUDITOR`), неизвестная роль — ошибка конфигурации; дефолт `USER`.
- Bind-host (`src/lib/bind-host.ts`): `SYNTH_HOST` приоритетен; без него вне контейнера — `127.0.0.1`, в контейнере (`/.dockerenv`, `KUBERNETES_SERVICE_HOST`, `SYNTH_IN_CONTAINER`) — `0.0.0.0`.
- `SYNTH_PROVIDER_*_API_KEY|URL|MODEL|TYPE|NUM_CTX` синхронизируются в `JsonStore` провайдеров/моделей при старте (`syncProvidersFromEnv`). `NUM_CTX` (целое > 0) задаёт `ProviderConfig.numCtx` — размер контекста провайдера (`num_ctx` Ollama); приоритет над `ModelConfig.contextWindow`.
- `packages/backend/config.yaml` содержит только `mcp.servers`; остальной конфиг ищется каскадно (`findConfigPath`). В dev `dev.sh` задаёт `SYNTH_CONFIG` на этот файл (если он существует), поэтому `mcp.servers` подхватываются; `loadConfig` учитывает `SYNTH_CONFIG` (ADR-023).
- При старте `mcp.servers` из config сидируются в `McpRegistryStore` — единственный источник истины MCP (ADR-071). Legacy-роуты `/api/v2/mcp/servers*`, `/mcp/session/:id` и `/mcp/registry*` — **core-фабрика** `createMcpRegistryRoutes` (`packages/core/src/server/routes/mcp-registry.ts`); backend подставляет RBAC-guard'ы (`requireAdmin`, `requireAdminOrScope('addons:install')`, `requireScopeForServiceKey('addons:install')`) и i18n через `opts`; собственного хранилища MCP-конфига (`YamlMcpConfigStore`/`McpConfigStore`) в backend больше нет. В standalone реестр — источник истины тоже (там `config.mcpServers` сидируются в реестр при старте).
- Сообщения ошибок — через `t()` из `src/lib/i18n.js`; язык `/api/v2/i18n/current` определяется по `Accept-Language` (inline в `app.ts`).

## Тесты и запуск

- Тесты: `pnpm --filter @itphx/synth-backend test` (скрипт `vitest run`, `packages/backend/vitest.config.ts`).
- Юнит-тесты роутеров поднимают Hono с mock-`AuthKit`; сквозные — `createBackendApp()` in-process (см. `src/integration/hybrid.integration.test.ts`).
- `createBackendApp` сам изолирует env (dataDir, debug auth, ключи, провайдеры) — в тестах не выставляй env вручную поверх.
- Dev-запуск: `./scripts/dev.sh backend` (порт и env — в корневом `AGENTS.md`).
- Запуск в контейнере: `CMD ["/bin/sh","/usr/local/bin/synth-init","node","dist/init.js"]` — `docker/init.sh` (PID 1: reaping осиротевших детей) → `src/init.ts` (`dist/init.js`: запуск `main.js` в своей process group, проброс сигналов и кода выхода, включая 75) → `src/main.ts`. Node reaping не умеет (libuv ждёт только своих детей) — поэтому ступеней две; тест — `src/init.test.ts`, runbook — `docs/MAINTENANCE.md` §«PID 1 и зомби».
- Сборка пакета: `tsc -p tsconfig.build.json` (`package.json`); системные дефиниции агентов берутся из `@itphx/synth-core`, собственных ассетов у backend нет.

## Чего не делать

- Не создавать модули, дублирующие core (сессии, очередь, провайдеры, контекст, оркестратор) — импортировать из `@itphx/synth-core`.
- Не дёргать LLM/SDK мимо core-шного `GatewayProvider`.
- Не плодить транспортные каналы — `EventHub` + `GET /api/v2/events`.
- Не хардкодить проверки прав вне `requireAuth`/`requireAdmin`/`requirePermission`.
- Не писать в `$SYNTH_DATA_DIR` в обход порта слоя хранения (`FileStore`/`JsonStore`/`ProjectStore`; ADR-096/ADR-005).
- Не держать состояние сессий в памяти backend — источник истины на диске через core.
- Не редактировать `packages/backend/config.yaml` ради настроек, кроме MCP: остальной конфиг идёт через `loadBackendConfig`.
- Не добавлять роут в обход `createXxxRoutes` + `app.route(...)` — иначе он потеряется при переиспользовании core-фабрик.
- Не дублировать хендлеры core-роутов в backend: `providers`/`models`/`sessions`/`projects`/`messages`/`queue`/`agents`/`fs`/`settings`/`dictionaries`/`audit`/`logs`/`gateway`/`context`/`admin/debug`/`mcp` — тонкие обёртки или прямое монтирование core-фабрик, здесь остаются только RBAC, rate limit, i18n (`messages`), хуки и backend-only роуты.

## Куда смотреть

| Тема | Документ |
|---|---|
| Полная спека API по коду | `docs/API_V2.md` |
| Архитектура | `docs/ARCHITECTURE.md` |
| Конфигурация | `docs/CONFIGURATION.md`, ADR-023 |
| OIDC / Keycloak | `docs/KEYCLOAK.md` |
| API v2 / Hono | ADR-017 |
| Движки и runner-стек | ADR-022 |
| Транспорт EventHub + TransportClient | ADR-024 |
| LLM Gateway | ADR-036 |
| Гибрид | ADR-042, `docs/HYBRID.md` |
| PROP-154 (Ф1/Ф2) | обёртки пробрасывают в core-фабрики `archivePreflight`/`userSettings` (sessions), `archivePreflightProject`/`disableProjectBindings`/`userSettings`/`getCurrentUserId`/`userSettingsEventBus` (projects), guard `allowArchivedWrite` (форк/archive/unarchive + PATCH-ресурс для переноса), `messages.archived` (409 `SESSION_ARCHIVED`/`PROJECT_ARCHIVED`), `deps.userSettings`/`deps.archivePreflight`/`deps.archiveProjectPreflight`/`deps.disableProjectBindings` (`app/deps.ts`) |

## Удалённый MCP для гибрида (ADR-125)

Детали — [docs/backend/remote-mcp.md](../../docs/backend/remote-mcp.md).

## Публикация `permission.replied` и её перепись (ADR-106/ADR-127)

Детали — [docs/backend/permission-replied.md](../../docs/backend/permission-replied.md).
