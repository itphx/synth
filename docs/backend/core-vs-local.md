# Что из core, что локально

Бэкенд — композиция: ядро даёт логику, backend — транспорт, auth и точки монтирования.

Из `@itphx/synth-core` (импорты в `src/app/deps.ts`):

| Из core | Зачем |
|---|---|
| `FileStore`, `SessionManager` | сессии и история |
| `EventBus` | шина событий сессии (backend надстраивает `EventHub`) |
| `RequestSessionService`, `EventRouter`, `EventIngress`, `EventBindingStore`, `EventJournalStore`, `RouteRuleStore`, `EventApiKeyStore`, `IdentityClaimStore`, `ProjectRuleProvider`, `eventToMessage`, `startEventJournalPruner` | единый funnel создания сессии, приём внешних событий, API-ключи привязок, одноразовые claim-коды идентичностей, правила маршрутизации и retention-очистка журнала (ADR-089/ADR-052) |
| `ServiceApiKeyStore`, `createServiceKeyRoutes`, `requireScope`, `checkServiceProjectProjection`, `getServiceCredential` | scoped service-key (ADR-052 этап I): реестр ключей, CRUD-роуты, scope-гейт и проектная проекция |
| `WebhookStore`, `WebhookDeliveryStore`, `WebhookService`, `startWebhookDeliveryPruner`, `createWebhookRoutes` | исходящие webhooks (ADR-052 этап II): реестр подписок, журнал доставок, движок над `EventBus.subscribeAll`, retention-очистка и CRUD-роуты |
| `createMaintenanceRoutes` | admin-API обслуживания инстанса (ADR-091/ADR-092): status/doctor/migrations/backups/restore/restart (restart — graceful exit 75, см. `configureRestart` в `main.ts`) |
| `AnalyticsService`, `createAnalyticsRoutes` | отчёты аналитики (ADR-102): чтение суточных роллапов; RBAC через opts (`resolveElevated`/`resolveAuditor`/`resolveUserId`), i18n — `messages` |
| `createProjectPortableRoutes` | HTTP-перенос проекта (ADR-091 §6): `GET /api/v2/projects/:id/export`, `POST /api/v2/projects/import` |
| `ScheduleStore`, `SchedulerRuleProvider`, `SchedulerService`, `createSchedulerRoutes` | расписания планировщика (ADR-051 срез / ADR-089) |
| `FileTimerStore`, `FileTimerFiringStore`, `TimerService`, `createTimerRoutes` | таймеры и будильники (PROP-141, этап 5 B-2): движок (`engine/timers/`), порты реестра и истории срабатываний, HTTP-контур `/api/v2/timers*` |
| `QueueProcessorManager`, `enqueueUserMessage` | очередь сообщений |
| `ContextConfig`, `ContextBuilder`, `ContextOptimizer` | контекст и его оптимизация |
| `ChatOrchestrator` | оркестрация LLM, tools, permissions |
| `McpManager`, `McpRegistryStore` | MCP-серверы: менеджер + единый реестр (ADR-071); в split-режиме серверы поднимает исполнитель — клиент `ExecutorMcpClient` (протокол 5: `features.mcpAttachments`, нетекстовые блоки результата → `ToolResult.attachments`) |
| `AttachmentService`, `createStagingAttachmentRoutes`, `createAttachmentsSettingsRoutes`, `createModalityModelLookup`, `createLiveAttachmentsSettings`, `addEventAttachmentRefs`, `startAttachmentPruner` | вложения (ADR-115): запись байтов в blob-порт, staging-роуты шлюзов/пайплайнов, runtime-настройки `settings/attachments`, проверка `modalityModels` по каталогу, учёт ссылок `blob_refs`, GC осиротевших объектов по `attachments.gcDays` |
| `RuntimeSettingsStore`, `createSettingsRoutes` | эндпоинты `/api/v2/settings` (workspace/mcp) |
| `DictionaryStore`, `createDictionaryRoutes` | эндпоинты `/api/v2/dictionaries` |
| `FileProfileStore` | профили пользователей (seed test-users при debug) |
| `AuditLogger`, `RateLimiter`, `GatewayProvider`, `SecretPatternStore`, `ProtectedPathsStore` | LLM Gateway (ADR-036) |
| `createAuditRoutes` | HTTP-контур журналов аудита (ADR-036): безопасность (`/security`), egress (`/egress`) **и** голый аудит LLM Gateway (`GET /api/v2/audit`, `POST /api/v2/audit/revealed`) — одна core-фабрика на весь префикс `/api/v2/audit`; RBAC/i18n — через `opts` |
| `createLogsRoutes`, `resolveLogDir` | HTTP-контур логов сервисов и payload-лога LLM (`/api/v2/logs`): хвост лог-файла + `GET /logs/llm`; RBAC — через `opts` (`readGuard`) |
| `createGatewayPatternsRoutes` | regex-паттерны детекции секретов LLM Gateway (`/api/v2/gateway/patterns`, ADR-036); порт `SecretPatternRepository`, guard — через `opts` |
| `createContextFileRoutes` | файлы контекста/промптов инстанца (`/api/v2/context/files*`, `/enabled`, ADR-069/ADR-070); порт `ContextFileRepository`, guard — через `opts` |
| `createDebugRoutes` | группы логирования (`/api/v2/admin/debug/config`); guard — через `opts` |
| `createMcpRegistryRoutes` | HTTP-контур реестра MCP (ADR-071: legacy `/mcp/servers*`, `/mcp/session/:id`, `/mcp/registry*`) — **реестр — источник истины в обоих режимах** (в standalone `config.mcpServers` сидируются в реестр при старте) |
| `SSHKeyStore` | SSH-ключи агентов — фасад над vault (материал в vault, `secretRef` в записи; ADR-151) |
| `VaultSecretRepository`, `createSecretsRoutes`, `createSecretAuthorityGate` | слой секретов vault (ADR-151): HTTP `/api/v2/secrets`, право использования `canUseSecret` + Authority (цель `secret` × `use`) |
| `createGitRoutes`, `createSshKeyRoutes`, `createAgentSshKeyRoutes` | git-реестр и SSH-ключи (ADR-076) |
| `createFsRoutes`, `resolveProjectWorkspace` | FS-роуты, project-aware workspace (ADR-075) |
| `PipelineEngine`, `createToolStepExecutor`, `createScriptStepExecutor`, `createHumanStepExecutor`, `createAgentStepExecutor`, `createPipelineExitHandler`, `buildPipelineStepContext`, `checkPipelineToolPermission` | движок пайплайнов (ADR-101) — второй движок рядом с оркестратором: цикл прогона, исполнители видов шага (`agent`/`script`/`tool`/`human`), контекст шага, permission-обёртка, обработчики выходов (`session`/`file`/`gateway`/`none`) |
| `createPipelineProjectRoutes`, `createPipelinesRoutes`, `createPacksRoutes` | HTTP-контур пайплайнов: пайплайны проекта + прогоны + шаблоны инстанса (ADR-101, Э6), legacy-контур «декларация + учёт» (ADR-100) и реестр пакетов расширений (ADR-086 §5) |
| `createProcessRoutes` | HTTP-контур единого реестра фоновых прогонов (PROP-096/097): список, деталь, лог, остановка, удаление |
| `createPipelineMetrics` | коллектор метрик `synth_pipeline_*` (ADR-094/ADR-101) |
| `WorktreeService`, `publishWorktreeUpdated`, `startWorktreeSweeper` | worktree'ы (ADR-114): сервис git-worktree'ов + публикация `worktree.updated` один раз в канал проекта `project:<id>` (ADR-162) + **стартовый sweep** осиротевших записей (фоново, старт не блокируется, ошибка — в лог; вызывается в `src/app/deps.ts` сразу после сборки сервиса) |
| `detectRuntimeDeps` | детект внешних бинарников (`git`/`rg`/`sh`/`bash`) при старте → `runtimeDeps` оркестратора (ADR-078) |

Локально только:

- `src/app.ts` — фабрика `createBackendApp()` (фасад-композиция, ADR-095 шаг 4b) + модули `src/app/*`: `deps.ts` (сборка зависимостей: хранилища, оркестратор, событийное ядро/шедулер/webhooks, live-аксессоры), `mount-routes.ts` (весь порядок монтирования роутов), `listen.ts` (HTTP `listen` + WS `/ws/events`), `sse-events.ts` (`GET /api/v2/events`), `bootstrap.ts` (сид debug-профилей); `src/main.ts` — listen, `configureRestart` (ADR-092 п. 7: `resolveRestartMode` из `SYNTH_RESTART_MODE`, graceful shutdown → exit 75) и graceful shutdown.
- `src/routes/*` — Hono-роутеры; `src/auth/*` — middleware, OIDC и scope-гейты service-key
  (`service-scope.ts`: `scopeGuard`/`serviceProjectProjection`); `src/events/hub.ts` — `EventHub`.
  Локальных дублей core-фабрик здесь нет: `logs`/`audit`/`gateway-patterns`/`context`/
  `debug`/`mcp-registry` переехали в core (`packages/core/src/server/routes/*`), backend
  монтирует их и передаёт RBAC/i18n через `opts`.
- `src/lib/*` — `app-config` (конфиг), `defaults-store` (умолчания оформления), `i18n`.
- `src/middleware/rate-limiter.ts` — единственный middleware пакета.

Своей реализации сессий, очереди, проектов, провайдеров и контекста в backend нет — это core.

**Фабрика `createBackendApp(opts)`:**

- на время построения подменяет `process.env` (`SYNTH_DATA_DIR`, `SYNTH_AUTH_DEBUG`, `SYNTH_API_KEY`, `SYNTH_PORT`, `SYNTH_PROVIDER_*`) и восстанавливает после;
- порядок сборки: конфиг → CORS → `attachUser` → stores → orchestrator → `eventHub` → монтирование роутов;
- возвращает handle: `app`, `config`, `auth`, `eventBus`, `eventHub`, `sessionManager`, `projectStore`, `orchestrator`, `queueManager`, `settingsStore`, `webhookStore`, `webhookService`, `listen` (+ stop-функции `stopScheduler`/`stopEphemeralSweeper`/`stopEventJournalPruner`/`stopWebhookService`/`stopWebhookDeliveryPruner`);
- `listen(port = 0)` поднимает HTTP-сервер и `/ws/events`, возвращает фактический порт (0 — эфемерный для тестов).

**Хранилище (единый слой хранения, ADR-096):**

- `createBackendStorage(config)` (`src/app/deps.ts`) — **async** (`await`): собирает **единственный `StorageContext`** (доменные порты) через `createStorageContextAsync` по `storage.backend` (`file`|`memory`|`postgres`; env `SYNTH_STORAGE_BACKEND`, fail-closed на неизвестном явном значении) и делает это **до `auth`** — реестр `serviceKeys` нужен резолверу ключа, `mcpRegistry` — сидированию instance-серверов; `createBackendDeps` (тоже async) переиспользует тот же инстанс. backend **не конструирует стораджи напрямую** (ни новых классов, ни «россыпи» в роутах). Первым шагом функция вызывает `initTlsTrust({ security: config.synth.security }, process.env)` (ADR-099) — глобальный TLS/CA-dispatcher ставится **до** сборки хранилища/PG, дискавери OIDC и сида провайдеров; битый/отсутствующий CA — fail-closed (старт падает, не тихий фоллбэк).
- `JsonStore<T>` (из `@itphx/synth-core`, порт `DocumentRepository<T>`) — `<dataDir>/<subdir>/<key>.json`; атомарная запись через shared `atomicWrite` (tmp → rename) + per-key `AsyncLock`; ключ проверяется от `..` и `\`; `list()` собирает вложенные ключи (`provider/model`).
- `ProjectStore` (из `@itphx/synth-core`, порт `ProjectRepository`) — `<dataDir>/projects/<id>.json`; один `AsyncLock` на все проекты; `create()` инициализирует план, лог и владельца.
- `DefaultsStore` (порт `DefaultsRepository`) — теперь в core (`storage/defaults-store.ts`); в backend — реэкспорт (`src/lib/defaults-store.ts`) для прежних импортов.
- Своих реализаций стораджей в backend нет — используются порты/файловые реализации из core (единый источник истины).
- Прямой доступ роутеров к `$SYNTH_DATA_DIR` в обход порта запрещён.

**Деградированный режим хранилища (ADR-098).** При недоступности выбранного backend'а (напр. PostgreSQL) хранилище поднимается на файловом фоллбеке **строго read-only**: в `app.ts` после auth-роутов вешается `createStorageDegradedGuard` (из core `server/storage-degraded.js`): не-`ADMIN` → `503 STORAGE_DEGRADED` (доступ только администраторам), мутирующий метод (POST/PUT/PATCH/DELETE) вне allowlist → `503 STORAGE_DEGRADED_READONLY` (исключение — `/api/v2/maintenance` для ремонта); `GET`/диагностика проходят. Диагностика — `createStorageStatusRoutes` (`GET /api/v2/storage/status`: probe соединения + `recovery.restartRequired`, авто-возврата нет); `/health` и `/api/v2/health` отдают `status: 'degraded'` + блок `storage` (аддитивно к `{status, version, time}`) и `startedAt` (ISO старта процесса — общий с `GET/POST /api/v2/maintenance/restart`, ADR-092: UI ждёт смены после рестарта). Фоновые писатели (миграции, сид провайдеров, шедулер, webhooks, прунеры) в деградации отключаются — иначе split-brain.

**Наблюдаемость (ADR-094).** `createBackendApp` (`src/app.ts`):

- **Health/readiness** — core-фабрика `createHealthRoutes({ getStorageDegraded, getReadiness })`: `/health` и `/api/v2/health` (liveness, в деградации `status:'degraded'`), `/ready` — `200` после завершения композиции, `503` только старт/fail-closed; деградация хранилища readiness **не** снимает.
- **`/metrics`** монтируется в `app.ts` **до auth** (core `createMetricsRoutes`), вне `/api/v2`; `metricsEnabled = backendConfig.synth.metrics.enabled`, при `false` middleware не ставится и роут отдаёт 404, токен — `resolveMetricsTokenAsync(backendConfig.dataDir, storage.secrets)`. HTTP-middleware `createHttpMetricsMiddleware` и `registerProcessMetrics` — тоже только при включении.
- **Админ-раздел «Метрики»** — core-фабрика `createMetricsSettingsRoutes` монтируется в `mount-routes.ts` на `/api/v2/settings` (`metrics`/`metrics/status`/`metrics/token`); `readGuard`/`writeGuard` = `requirePermission('ADMIN')`, deps — `settingsStore`, `dataDir`, `configEnabled` (`config.synth.metrics.enabled`), `runningEnabled`/реестр/readiness/backend/version из `ctx.metrics`. Runtime `enabled` применяется **после рестарта**, токен (write-only, файл `0600`) — сразу; env-токен → 409.
- **Доменные коллекторы** строятся в `createBackendDeps(..., metricsEnabled ? metrics : undefined)` (core `deps.ts`): bus/сессии/хранилище/decision/journal/**pipelines** (`synth_pipeline_*` — движок пайплайнов, ADR-101/ADR-094); LLM-прокси получает `onCall: createLlmCallRecorder(deps.metrics)` (`src/routes/llm.ts`), сессионные вызовы учитываются `GatewayProvider` при переданной опции `metrics` у `ChatOrchestrator`.
- **Остановка** — `handle.stopMetrics()` (процессные + доменные коллекторы) на graceful shutdown; `main.ts` до закрытия сервера ставит `setSynthReady(handle.metrics, 0)`, чтобы скрейп в момент остановки видел `synth_ready 0`.

Runbook и каталог метрик — `docs/OBSERVABILITY.md`; конфиг — `docs/CONFIGURATION.md` §«Наблюдаемость».
