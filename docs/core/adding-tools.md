# Правила добавления тула / роута — core

- Тул: реализовать `ToolDefinition` (Zod `parameters` + `capabilities:
  ToolCapability[]`) и добавить в `ALL_BUILTIN_TOOLS` (`engine/tools/index.ts`);
  доступность — по capability, а не по имени в оркестраторе.
- Права на тул — правилами permission-слоя (`engine/permission/*`), не `if`
  внутри `execute`.
- **Containment файлового тула — по периметру сессии.** `ToolContext.workingDir` —
  база для относительных путей; `ToolContext.allowedRoots` — дополнительные
  абсолютные корни (у сессии в git-worktree это `project.workspace`, ADR-114).
  Путь «свой», если он внутри **любого** корня: проверка —
  `isSymlinkEscapeInRoots(toolRoots(ctx), candidate)` (`engine/tools/path-utils.ts`,
  учитывает симлинки; побег = лексически внутри корня, реально — вне всех).
  `resolvePath(...)` всегда от `ctx.workingDir`. Внешний путь «своим» не считается:
  его гейтит permission-слой (`external_directory` → ask/deny), в самом туле
  проверок прав нет.
- Строки `description` и результаты — через `t()`/`i18n()`
  (`engine/system-messages.ts`, ключи `shared/i18n`), не литералами (ADR-041).
- Публичный роут: фабрика в `server/routes/*`, монтирование в `server/app.ts`
  (`app.route('/api/v2/...', ...)`); типы/схемы — из `@itphx/synth-shared`.
- **Мутация реестра → событие (инвариант 27).** Write-путь обязан после успешной записи
  опубликовать своё событие в существующей шине (новых каналов не заводим), иначе второй
  клиент видит устаревший состав до перезагрузки страницы. Публикация — один шов на ресурс
  (`events/<ресурс>-events.ts`, `engine/pipelines/events.ts`); хук прокидывает точка сборки
  (`agentsChangedPublisher(eventBus)` и т.п. в `mount-routes`), встроенные тулы зовут тот же
  помощник напрямую. Механический гейт — `events/publish-census.test.ts`: новый write-обработчик
  или тул без записи в перепись роняет тест, а запись без вызова публикации — тем более.

  | Ресурс | Событие / канал | Кто публикует | Кто обрабатывает в UI |
  |---|---|---|---|
  | Агенты | `agents.updated` — инстансный | `events/agents-events.ts`: `server/routes/agents.ts` (`POST /`, `DELETE /:id`, `PATCH /:id/enabled`), `engine/tools/instance-agents.ts` (`synth_agent_save|delete|enable|import`, через `upsertAgent`) | `agentsStore.applyEvent()` — админ-панель «Агенты», селекты агента в чате/настройках |
  | MCP | `mcp.updated` — инстансный (`scope: session|project` для уровневых операций) | `events/mcp-events.ts`: `server/routes/mcp-registry.ts` (`/servers*`, `/registry*`, `PUT /session/:sessionId`), `server/routes/projects.ts` (`PUT /:id/mcp`), `server/routes/settings.ts` (политики: `tools-policy`/`mcp-policy`/`mcp-network-policy`/`tools-disabled`, `action: 'policy'`), `engine/tools/instance-mcp.ts` (`synth_mcp_add|update|remove|enable`) | `mcpStore.applyEvent(scope)` — панели MCP (админская/пользовательская, «Внешние доступы»), селекторы серверов |
  | Скиллы и бандлы | `skills.updated` — инстансный (`scope: instance|project|session`) | `events/skills-events.ts`: `server/routes/skills.ts` (`POST /reload`, `POST /`, `PATCH|DELETE /:name`, `PUT|DELETE /:name/files/*`), `skill-bundles.ts`, `skill-scope.ts` (сессия/проект/настройки) | `skillsStore.applyEvent(scope)` — панели скиллов, «Команды», долларовый пикер композера |
  | Провайдеры/модели | `models.updated` — инстансный | `events/models-events.ts`: `server/routes/providers.ts` (`POST /`, `PATCH|DELETE /:name`), `models.ts` (`POST /fetch`, `POST /`, `PATCH|DELETE /:id` и `?id=`) | `providersStore.applyEvent()` — селект модели в чате, админ-панели моделей/провайдеров |
  | Профили исполнения | `execution.updated` — инстансный | `events/execution-events.ts`: `server/routes/settings.ts` (`PUT|DELETE /execution` — каталог профилей), `server/routes/execution.ts` (пулы: `POST /pools/:key/drain`, `DELETE /pools/:key`) | `executionProfilesStore.applyEvent()` — раздел «Исполнение», селекторы профиля агента/проекта/сессии |
  | Внешние доступы | `credentials.updated` — инстансный | `events/credentials-events.ts`: `server/routes/oauth.ts` (`POST /credentials` — выдача, `POST /credentials/:id/refresh`, `DELETE /credentials/:id`, `POST /credentials/:id/bind`) | `credentialsStore.applyEvent()` — раздел «Внешние доступы» |
  | Память | `memory.updated` — инстансный (админский: в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/memory-events.ts`: **chokepoint записи** `engine/plugins/scoped-memory.ts` (факты и индексы провайдера — тулы `write`/`forget`/`consolidate`/`index` (`plugin_synth_memory_*`), а через них и мутации портала, которые исполняет тул плагина, плюс `PATCH /facts/:id`) и сам `server/routes/memory.ts` (`PATCH /indexes/:id` — переключатель `enabled`, `DELETE /providers/:name/data` — очистка; пути, пишущие порты мимо фасада) | `memoryStore.applyEvent()` — портал памяти (раздел «Память»: статус, факты и индексы перечитываются) |
  | Пайплайны проекта | `pipeline.updated` — канал проекта `project:<id>` (ADR-162) | `engine/pipelines/events.ts`: `server/routes/pipeline-project-routes.ts` (`POST/PUT/DELETE /projects/:id/pipelines*`, `POST .../publish`, `POST /pipeline-templates/:tid/instantiate`), `engine/tools/pipeline-authoring.ts`, `pipeline-templates.ts` (через `notifyPipelineChanged`) | `pipelinesStore.invalidateProject(projectId)` — вкладка «Пайплайны» левой панели |
  | Webhooks | `webhooks.updated` — инстансный (админский: в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/webhooks-events.ts`: `server/routes/webhooks.ts` (`POST /`, `PATCH /:id`, `DELETE /:id`, `POST /:id/regenerate`, `POST /:id/revoke`, `POST /:id/test` — тест пишет в подписку `lastStatus`/`lastDeliveryAt`, видимые в списке); payload — только `{action, subscriptionId?}`, signing-секрета и целевого URL в нём нет | `webhooksStore.applyEvent()` — раздел «Webhooks» (список подписок и статусы последней доставки перечитываются) |
  | Словари классификации | `dictionaries.updated` — инстансный (write-путь под write-guard: managed — ADMIN, поэтому в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/dictionaries-events.ts`: `server/routes/dictionaries.ts` (`PUT /:category/:lang` — `action: 'save'` для обоих форматов тела, `DELETE /:category/:lang` — `action: 'reset'`); содержимого словаря (YAML, `keywords`/`tools`) в payload нет | `dictionariesStore.applyEvent()` — секция «Словари» в настройках маршрутизации (`DictionarySection`) |
  | Пакеты расширений (аддоны) | `packs.updated` — инстансный (админский: в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/packs-events.ts`: `server/routes/packs.ts` (`POST /` — `action: 'install'` в обеих ветках, включая карантин `pending_approval`/202: запись реестра уже создана; `POST /:name/approve` — `action: 'approve'`; `DELETE /:name` — `action: 'uninstall'`); payload — только `{action, packName?}`, манифеста и карты файлов в нём нет | `addonsStore.applyEvent()` — раздел «Аддоны» в настройках (список установок перечитывается) |
  | Плагины слоя расширений | `plugins.updated` — инстансный (админский: в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/plugins-events.ts`, **две фабрики в одном файле**: `server/routes/plugins.ts` → `createPluginsRoutes` (`POST /install` — `install`, `POST /update` — `update`, `POST /:name/approve` — `approve`, `POST /:name/enable` — `enable`, `POST /:name/disable` — `disable`, `POST /:name/rollback` — `rollback`, `DELETE /:name` — `uninstall`) и `createPluginSettingsRoutes` (`PUT|DELETE /plugins` — `action: 'policy'`). Публикуется только фактическая мутация: `202 approval_required`, `outcome: 'unchanged'` и `removed: false` молчат; **`POST /plugins/token` не публикует никогда** (пишет реестр service-key, а не реестр плагинов — в `OUT_OF_SCOPE_WRITE_PATHS`); токенов/URL источников и манифеста в payload нет | `pluginsStore.applyEvent()` — раздел «Плагины» (реестр и снимок политики перечитываются) |
  | Сниппеты (`#`) | `snippets.updated` — инстансный (админский по умолчанию: в `USER_FACING_INSTANCE_EVENTS` его нет — уровни `instance`/`user`/`project`, см. `docs/API_V2.md` §3) | `events/snippets-events.ts`: `server/routes/snippets.ts` (`POST /` — `action: 'create'`, `PATCH /:name` — `action: 'update'` (переименование и перенос уровня — одна мутация и одно событие), `DELETE /:name` — `action: 'delete'`); `POST /expand` — предпросмотр без записи (в `OUT_OF_SCOPE_WRITE_PATHS`); `snippetId` — каноническое **имя** записи, текста/описания/алиасов в payload нет | `snippetsStore.applyEvent()` — панель «Сниппеты» и `#`-пикер композера |
  | Приём внешних событий (привязки, ключи, правила) | `events.updated` — инстансный (админский: в `USER_FACING_INSTANCE_EVENTS` его нет) | `events/events-events.ts`: `server/routes/events.ts` — одна фабрика, восемь write-путей: привязки (`POST /bindings` — upsert: `binding.create`/`binding.update`, `DELETE /bindings/:id` — `binding.delete`), API-ключи привязки (`POST /bindings/:id/keys` — `key.create`, `PATCH .../keys/:keyId` — `key.update`, `POST .../keys/:keyId/revoke` — `key.revoke`, `DELETE .../keys/:keyId` — `key.delete`) и правила маршрутизации (`POST /routes` — `route.create`/`route.update`, `DELETE /routes/:id` — `route.delete`); `POST /` (ingress) события **не** публикует — реестр он не меняет (в `OUT_OF_SCOPE_WRITE_PATHS`); payload — только `{action, bindingId?, routeId?}`: секрета ключа (`synth_evt_…`), его хеша и id ключа в нём нет | `eventsStore.applyEvent()` — раздел «События» (`EventsAdminSettings` — привязки, `EventRoutesSection` — правила, `EventBindingKeys` — метаданные ключей) |
  | Идентичности пользователя | `identities.updated` — инстансный (админский по умолчанию: в `USER_FACING_INSTANCE_EVENTS` его нет; payload пуст по построению, поэтому тип безопасен и для расширения доставки) | `events/identities-events.ts`: `server/routes/identities.ts` (`POST /identities/claim` — `action: 'claim'`, `DELETE /identities/:provider/:externalId` — `action: 'delete'`; прямого `POST /identities` нет намеренно — только подтверждённое владение через claim-flow); payload — только `{action}`: `provider`/`externalId` (персональные данные) и claim-код туда не попадают | `identitiesStore.applyEvent()` — панель профиля (`ProfileSettings`): список идентичностей перечитывается |

  Прогоны пайплайнов — отдельное семейство (`pipeline.run.*`, инстансный канал), к авторству
  не относятся. Уровневые операции (`scope: project|session`) несут id области в payload'е того
  же инстансного события — отдельного канала не нужно.

  У памяти публикация посажена на **запись в порт** (chokepoint `engine/plugins/scoped-memory.ts`),
  а не на HTTP-роут: через обёртку ходят и плагин, и портал (мутации индексов и консолидация
  исполняются тулом плагина), поэтому «роут публикует, плагин молчит» невозможно по построению;
  гейт проверяет chokepoint отдельным тестом. Payload события — только `{scope, action, id?, provider?}` (ADR-160: `provider` — имя провайдера памяти):
  ни текста фактов, ни эмбеддингов, ни корпуса индекса (docs/MEMORY.md §5, инвариант 13).
- **Стор — только через порт (ADR-096):** домену передаётся доменный порт из
  `StorageContext` (а не конкретный класс); новая реализация стора обязана пройти
  контрактный suite `storage/contract/*` (и иметь memory-эквивалент для тестов).
- Переиспользуемые фабрики — `createXxxRoutes(auth, deps, opts)` (общие для core и
  backend): `auth` — структурный `{ requireAuth: Middleware }`, совместим с backend
  `AuthKit` без каста (исключение — `createSettingsRoutes` принимает core-`AuthKit`);
  `opts` — guard'ы (`writeGuard`/`detailGuard`/`testGuard`/`canAccess`), `messages`
  (функции `(c) => string`: core — литералы, backend — `t()`), специфичные флаги и
  хуки. Гибридные ветки активны только при переданном optional-dep
  (`getRemoteClient`). Публичные типы — в `src/index.ts`. Существующие фабрики:
  `createSettingsRoutes`, `createDictionaryRoutes`, `createProviderRoutes`,
  `createModelRoutes`, `createSessionRoutes`,
  `createGitRoutes` (ADR-076: доступ к проекту — граничный guard ДО обработчика:
  `authorizeRead` — чтение git-данных (`scan`/`log`/`commit`), `authorizeProject` —
  изменение реестра/репозиториев; отказ — 403 `FORBIDDEN`, ADR-089/инвариант 16),
  `createSshKeyRoutes`, `createAgentSshKeyRoutes`, `createFsRoutes` (project-aware
  FS: плоский root / workspace проекта через `getProjectWorkspace`, ADR-075),
  `createServiceKeyRoutes` (ADR-052 этап I: CRUD service-key, `writeGuard`/`readGuard`/`messages`),
  `createMaintenanceRoutes` (ADR-091/ADR-092: admin-API обслуживания — status/doctor/migrations/
  backups/restore/**restart**; `writeGuard`/`readGuard`/`messages`/`maxUploadBytes`, восстановление — офлайн).
  `createAnalyticsRoutes` (ADR-102: только чтение — summary/usage/activity/decision/prompt/export;
  RBAC через `resolveElevated`/`resolveAuditor`/`resolveUserId`, `messages` — i18n).
  `createLogsRoutes`/`resolveLogDir` (хвост лог-файла сервиса + payload-лог LLM,
  `/api/v2/logs`; `readGuard`/`missingFile`/`messages`; каталог логов — env
  `SYNTH_LOG_DIR`, иначе поиск `cwd/tmp`/`cwd/../tmp`).
  `createAuditRoutes` (журналы безопасности/egress **и** голый аудит LLM Gateway:
  `GET /api/v2/audit` + `POST /api/v2/audit/revealed` — монтируются только при заданном
  `deps.gatewayAudit` = `{ auditLogPath, logger, sessionExists }`; guard'ы —
  `readGuard`/`gatewayReadGuard`/`revealedGuard`).
  `createGatewayPatternsRoutes` (regex-паттерны детекции секретов, ADR-036; порт
  `SecretPatternRepository`, guard — `adminGuard`).
  `createContextFileRoutes` (файлы контекста/промптов инстанца, ADR-069/ADR-070; порт
  `ContextFileRepository`, guard — `adminGuard`).
  `createDebugRoutes` (группы логирования, `/api/v2/admin/debug/config`; guard —
  `adminGuard`).
  `createMcpRegistryRoutes` (HTTP-контур реестра MCP, ADR-071: `/registry*`, legacy
  `/servers*` и `/session/:sessionId`; **реестр — источник истины в обоих режимах**:
  в standalone `config.mcpServers` сидируются в реестр при старте — `seedFromConfig`,
  менеджер наполняется из `toManagerMaps()`).
  `createProviderRoutes` — опция `fetchIcon` (`ProviderFetchIconOptions`):
  `POST /api/v2/providers/fetch-icon` — favicon домена провайдера. Маршрут включается
  явно (`enabled: true`); SSRF-политика — общий egress-guard (`checkEgressUrl`/
  `fetchWithEgressGuard`, ADR-099/PROP-100), guard и rate-limit — на стороне вызывающего.
  Статический сегмент `/fetch-icon` регистрируется **до** параметрического `/:name`.
  `createSessionRoutes`/`createEventRoutes`/`createSchedulerRoutes` принимают опции
  `scopeGuard`/`serviceProjectProjection` (ADR-052; core-дефолты — `requireScope`/`checkServiceProjectProjection`).
  `createSchedulerRoutes` (PROP-141, этап 5 B-1) — ещё опции `authorizeProject`
  (`(c, projectId, 'read'|'write') => Response | null`; граничная проверка прав на
  проект расписания: `null` — разрешено, иначе готовый 403/404; сбой — fail-closed)
  и `listVisibleProjectIds` (`(c) => string[] | null`; скоуп списка: `null` — «все»
  (ADMIN/LEAD), иначе — id видимых проектов + собственные расписания). Фильтры
  `GET /api/v2/schedules`: `sessionId`/`projectId`/`enabled`/`status` (невалидное
  значение → 400 `VALIDATION_ERROR`). Опции не заданы (core/standalone) — прежнее
  поведение: доступ к проекту не разграничен.
  `createTimerRoutes` (PROP-141, этап 5 B-2) — HTTP-контур таймеров и будильников
  (`/api/v2/timers`): `GET /` — список **страницей-сводкой** (ADR-118 §4:
  `{timers,total,offset,limit,next_offset}`; фильтры `sessionId`/`projectId`/
  `status`/`kind`, невалидное значение → 400 `VALIDATION_ERROR`), `POST /` —
  создание, `PATCH /:id` — правка (`name`/`comment`/`repeat`), `POST /:id/pause` /
  `POST /:id/resume`, `DELETE /:id` (204), `GET /:id/firings` — история срабатываний
  (тоже страница-сводкой). Deps: `timerService` (движок — лимиты, валидация,
  пересчёт `firesAt`), `timers`/`firings` (порты слоя хранения — выборка и
  история). Опции: `authorizeProject`/`listVisibleProjectIds` — **те же**, что у
  расписаний (правило доступа одно; в backend — общий хелпер
  `routes/project-access.ts` → `createBackendProjectAccess`), `writeGuard`,
  `writeMiddleware` (rate limit на мутации), `scopeGuard`/`serviceProjectProjection`
  (ADR-052; скоупы `timers:read`/`timers:write` — `SERVICE_SCOPE_SETS.timersRead`/
  `timersWrite`), `resolveSessionProject` (проект таймера выводится из сессии —
  инстансных автоматизаций нет; переданный несовпадающий `projectId` → 400),
  `messages`. Мутации идут **через движок** (в порт роут не пишет): превышение
  лимита активных таймеров сессии (50) → `409 TIMER_LIMIT_EXCEEDED`, прочие
  ошибки движка → `400 VALIDATION_ERROR`. Монтирование: core — `requireAuth`
  (пользователь один), backend — RBAC по проекту + rate limit; в деградированном
  режиме хранилища движок не создан — контур **не монтируется** (404).
  `createAgentRoutes` — опция `scopeGuard` для записи агентов (ADR-052; дефолт —
  `requireScopeOrAdminRole`): достаточно любого из `SERVICE_SCOPE_SETS.agentsWrite`
  (сейчас — `automation:install`) **или** роли ADMIN у ключа.
  `createPipelineProjectRoutes` (ADR-101) — **паттерн граничных guard'ов**: доступ
  проверяется на границе, в обработчиках проверок нет (инвариант 16). Два guard'а
  различают вид доступа по HTTP-методу и резолвят ресурс **один раз**:
  `projectGuard('read'|'write')` — проект по `:id` (чтение — право чтения, запись —
  право изменения содержимого; `VIEWER` читает, но не мутирует — инвариант 21) и
  `runGuard('read'|'write')` — прогон по `:runId` (владелец/участник проекта, к
  которому принадлежит прогон). Guard кладёт разобранный ресурс в контекст Hono
  (`guardedProject`/`guardedRun`), обработчик только читает; нет ресурса → 404, нет
  прав → 403, чужой ресурс под чужим id → 404. Шаблоны инстанца — отдельный
  `adminGuard` (ADMIN), инстанцирование дополнительно требует право изменения
  целевого проекта.
  `createProcessRoutes` (PROP-096/097) — HTTP-контур единого реестра фоновых
  прогонов (`GET /` — список с фильтрами `sessionId`/`projectId`/`kind`/`status`/
  `limit`; `include=blocking` добавляет массив `blocking` — блокирующие прогоны
  (`{id, kind, sessionId, title?, processId?, childSessionId?, logPath?, startedAt}`),
  без `include` ответ прежний, иное значение → 400 `VALIDATION_ERROR`; `GET /:id` — деталь, `GET /:id/logs` — отрезок лога фонового
  процесса (query `stream` — `combined` (по умолчанию) / `stdout` / `stderr`;
  иное значение → 400 `VALIDATION_ERROR`, файла потока нет → 404 `NOT_FOUND`),
  `POST /:id/stop` — остановка, `DELETE /:id` — удаление терминальной
  записи; **блокирующие** — `GET /blocking/:id/logs` (живой лог,
  `ProcessService.readLogAtPath`, формат как у `/:id/logs`) и
  `POST /blocking/:id/stop` (`{stopped:true}`; нет живого хэндла → 409), статические
  `/blocking/...` регистрируются **до** `/:id`). Доступ — **на границе** (инвариант 16): guard `processGuard` резолвит
  запись реестра и её сессию-владельца **один раз**, кладёт запись в контекст
  (`guardedProcess`), обработчики проверок доступа не содержат; вид доступа —
  по HTTP-методу (`read`/`write`), `VIEWER` читает, но не мутирует (инвариант
  21). Для блокирующих — `blockingGuard` по тем же правилам: прогон ищется среди
  видимых (`read`) сессий, чужой неотличим от отсутствующего (404), нет `write` → 403.
  Список прогонов фильтруется по доступу к сессии-владельцу (сессии кэшируются
  на один запрос). Core-дефолт `isAllowed` — `createSessionAccessPredicate()`;
  backend передаёт правило проекта (`routes/processes.ts`). Seam'ы блокирующих —
  `getBlocking`/`stopBlocking`/`readBlockingLog` (снимок реестра оркестратора).
  `createTerminalRoutes` (ADR-132, Ф3б) — HTTP-контур интерактивных
  терминалов (`GET /` — список постранично с фильтрами `project_id`/`session_id`
  и `include_exited` (`true`/`1` — вместе с завершёнными; по умолчанию — только
  живые, иначе восстановленные из снимков не видны),
  `POST /` — открыть терминал, `GET /:id` — снимок, `PATCH /:id` — заголовок и
  привязка к сессии, `DELETE /:id` — закрыть, `GET /:id/output?since=` — снимок
  вывода, `GET /:id/foreground` — **проба переднего плана**
  (`{foreground: {shell_pid?, foreground_pgid?, command?, is_shell} | null}`; `null` —
  «неизвестно», валидный 200),
  `GET /:id/stream?since=` — поток `application/x-ndjson`,
  `POST /:id/input`, `POST /:id/resize`, `POST /:id/restart` — перезапуск
  завершённого терминала: живой → 409 `TERMINAL_ALREADY_RUNNING`; мёртвый →
  новый PTY с теми же `cwd`/`shell`/`cols`/`rows`, id сохраняется, буфер
  очищается, `restored:false`, событие `terminal.updated`). Доступ — **на границе**
  (инвариант 16): guard `terminalGuard` резолвит терминал и его проект **один
  раз** (`guardedTerminal`), обработчики проверок доступа не содержат; вид
  доступа — по HTTP-методу (`read`/`write`), правило — проектное
  (`canReadProject` / `canEditProjectContent`, `VIEWER` читает, но не пишет —
  инвариант 21). Мастер-выключатель инстанса (`terminal.enabled`) — граница
  `enabledGuard`: `403 TERMINALS_DISABLED` на всех маршрутах. `cwd` в теле
  игнорируется — каталог вычисляет сервер (`session.worktree.directory` →
  `project.workspace`). Сервис терминалов — `engine/terminal/*`
  (`TerminalService`): реестр в памяти процесса, кольцевой буфер вывода,
  снимки в blob-порте (восстановление после рестарта ядра), аудит
  (`terminal.open`/`terminal.input`/`terminal.close` — только метаданные;
  `terminal.input` — только для кадров с `Enter`), метрики `synth_terminal_*`.
  `createSettingsRoutes` (ADR-089/ADR-084): `GET/PUT/DELETE /settings/events` — runtime-настройки
  раздела «События» (`fallbackEvents` из config, `onEventsChange` — live-применение,
  мутации под `eventsWriteGuard`; core — `requireAuth`, backend — ADMIN) и
  `GET/PUT/DELETE /settings/decision` — runtime-настройки decision-слоя (ADR-084: `fallbackDecision`,
  `onDecisionChange`, мутации под `decisionWriteGuard`), а также `GET /settings/decision/metrics`
  (снимок `decisionMetrics`, `requireAuth`) и `DELETE /settings/decision/metrics` (сброс,
  `decisionWriteGuard`).
  Прокси (ADR-099 п. 27) — `GET/PUT/DELETE /settings/proxy` (профили/правила/`mode`/`defaultProfile`),
  `PUT/DELETE /settings/proxy/profiles/:name/password`, `.../tls/ca`, `.../tls/client` (профильные
  секреты write-only, `secrets/proxy/`), `POST /settings/proxy/test` (target-check: маршрут по saved,
  `HEAD` без редиректов, egress-политика до запроса); мутации — `settingsWriteGuard`, аудит `scope:'proxy'`.
  `createRequestLimitsSettingsRoutes` — `GET/PUT/DELETE /settings/limits`
  (`limits.sessionOpsPerMinute`: резолвер `resolveSessionOpsPerMinute` + live-состояние,
  409 `CONFLICT` при env-фиксации, аудит `scope:'limits'`, `restartRequired:false`) —
  рядом с `/settings/agents-limits`, тот же контракт `{…, saved, defaults, source, envLocked}`.
  `createAuthSettingsRoutes` — `GET/PUT/DELETE /settings/auth`
  (`auth.sessionMaxAgeMinutes`: резолвер `resolveSessionMaxAge` + live-состояние
  `createLiveSessionMaxAge`, 409 `ENV_LOCKED` при env-фиксации, 400 на `0`/дробное/вне
  `1…525600`, аудит `scope:'auth'`, `restartRequired:false`; TTL попадает в `Max-Age`
  cookie при каждом логине — standalone `synth_session` и managed `user_session`).
- **Видимость сессий/проектов (ADR-089).** Единый хелпер — `server/session-visibility.ts`
  (`isSessionVisible(session, projectStore, { userId, elevated }, projectCache?)`): `elevated`
  (ADMIN/LEAD) → всё; владелец (`ownerId ?? userId`) → да; нет владельца → да; иначе сессия
  проекта видна его `ownerId`/любому `members` (любая роль), иначе — нет. Кэш проектов —
  `Map`, передаётся вызывающим на один скан (не модульный). Скан «свои + проектные» —
  `FileStore.listForUserScope(userId, projectIds)` (используется `SessionManager.listSessions`
  при `filter.projectIds`). Фабрики:
  - `createSessionRoutes` — опции `resolveElevated` (ADMIN/LEAD — все), `resolveMemberProjectIds`
    (проекты-участия), `resolveCanAccessExtra` (доступ по id, напр. участник проекта); `GET /`
    при elevated отдаёт `listSessions({})`, иначе `{ userId, projectIds }`.
  - `createProjectRoutes` — опции `canRead` (чтение по id: owner/любой участник/LEAD/ADMIN; **не**
    расширяет `canManage`/`canEditContent`) и `resolveElevated` (`GET /` — все проекты).
  Правила по ролям — `docs/API_V2.md` §5.5/§5.8, контекст — ADR-089.
- **Доступ к проекту — единый резолвер (PROP-133).** Предикат доступа (`owner`/`members`/`groupMembers`/`everyoneRole`) считает **один** резолвер `@itphx/synth-shared` (`resolveProjectAccess`) — порядок: владелец → `ADMIN`/`LEAD` → участник → группа → «всем»; неизвестная роль — fail-closed в `viewer`. Своих копий предиката в core нет (`server/session-visibility.ts`, `engine/tools/project-access.ts`, `engine/tools/project-resolve.ts`); `ProjectRepository.list(viewer)` фильтрует список проектов тем же резолвером.
- **Группы пользователя — снимок принципала (ADR-140 Ф2).** `AuthorityPrincipal.groups?` (`@itphx/synth-shared/types/authority.ts`) — аддитивно и необязательно: старое сохранённое сообщение без поля парсится, отсутствие поля = «групп нет», нормализация `?? []`. Группы **фиксируются при приёме ввода** (постановка сообщения в очередь): `createSessionRoutes` → опция `resolveUserGroups` (standalone — опция не задана ⇒ групп нет), backend передаёт `groupsOf(user)`.
- **Группы в ходе и тулах (ADR-140 Ф2).** `_resolveToolPrincipal` берёт группы **принципала хода**; `createAuthorityTurnContext({groups})` — потолок хода по групповому гранту; `canEditProject(session, project, groups?)` (`engine/tools/project-access.ts`) — грант по группе даёт роль, индивидуальный грант **приоритетнее** группового, без групп гранты по группам не действуют (fail-closed). Гибрид: `RemoteUser.groups` (`src/remote/types.ts`) → cookie v2 (`src/auth/local.ts` `serverUserToUser`) → `User.groups`; refresh токена снимок сохраняет (группы живут до повторного входа).
- **Передача владения (ADR-140 Ф3).** `createProjectRoutes` — опции `canTransfer` (право: текущий владелец или `ADMIN`; `LEAD`/участник с ролью `owner`/`EDITOR` — нет) и `resolveTransferTarget` (получатель существует и активен); роут `POST /:id/transfer` (тело `{user_id}`, строгая схема) — новый владелец `owner`, прежний `editor`, правка атомарна (`store.mutate`), событие `project.updated {kind:'access'}`, аудит `scope:'projects'` с `owner_id` в before/after. Переносы: состояние доступа **не переносится** (портативный архив/импорт/publish/fork — «только автор»).
