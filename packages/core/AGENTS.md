# @itphx/synth-core

> Точечные правила пакета. Общие инварианты, команды, порты и стиль — в корневом
> `AGENTS.md`; HTTP-спека — в `docs/API_V2.md` (здесь не дублируется).

## Роль и границы

`@itphx/synth-core` — единственный источник движка и общей логики Synth: сессии,
очередь, контекст, LLM, MCP, permissions, безопасность, хранилище, HTTP API v2
(Hono), гибридный режим, CLI.

- **backend импортирует core; core не импортирует backend/ui** — зависимости
  идут только «вниз»: `shared → core → backend/ui`.
- Режимы: **standalone** (`synth serve`/`synth chat`, свой HTTP API + локальный
  `FileStore`, один API-ключ); **managed** (core как библиотека внутри backend:
  OIDC/RBAC — на стороне backend; `createStandaloneApp` поднимает
  `@itphx/synth`); **hybrid** (локальный core + удалённый backend).
- `src/main.ts` — точка входа CLI (внутренний инструмент: `serve`, `chat`,
  `connect`, `project publish|fork`, `config`, `session`, `audit`, `update`,
  `storage migrate` — перенос данных между backend'ами, `analytics rebuild` —
  бэкфилл роллапов аналитики, ADR-096/ADR-102).
  Публичный CLI `synth` — это пакет `@itphx/synth`, не core.

## Инварианты core

- Публичные точки входа: `createStandaloneApp()` (`server/app.ts`),
  `createToolRegistry()` (`engine/tools/index.ts`), `createAgentRegistry()`
  (`engine/agents/index.ts`), `FileStore`/`JsonStore`/`ProjectStore`/
  `FileProfileStore`/`RuntimeSettingsStore`/`SSHKeyStore`/`ServiceApiKeyStore` (`storage/*`),
  слой хранения — `StorageContext` (в т.ч. опциональные `close?()` —
  освобождение ресурсов backend'а, напр. пула БД, на graceful shutdown — `locks?`, `health?`,
  `schemaMigrations?`, `purgeSchema?`, `degraded?` — см. ADR-098)/
  `createFileStorage`/`createMemoryStorage`/
  `createStorageContext` (`@deprecated`; для `postgres` бросает) и async-каскад
  `createStorageContextAsync`/`buildStorageContext` (`storage/storage-context.ts`), `FileBlobStore`
  (`storage/file-blob-store.ts`, порт `BlobStore`), `DefaultsStore` (`storage/defaults-store.ts`),
  `ChatOrchestrator`
  (`engine/orchestrator.ts`), `SessionManager` (`sessions/manager.ts`),
  `QueueProcessorManager` (`queue/processor.ts`), `EventBus` (`events/bus.ts`),
  `INSTANCE_EVENT_CHANNEL` (`events/bus.ts` — инстансный канал шины, ADR-101).
- **Пайплайны (ADR-101).** Публичные экспорты `src/index.ts`: движок
  (`PipelineEngine`, `PipelineEngineError`, `PIPELINE_ERROR_CODES`) и точки расширения
  (`StepExecutor`/`StepOutcome`/`StepGateOutcome`, `PipelineExitHandler`,
  `NoopPipelineExitHandler`, `createPipelineExitHandler`); исполнители шагов
  (`createToolStepExecutor`/`createScriptStepExecutor`/`createHumanStepExecutor`/
  `createAgentStepExecutor` + `executeToolStep`/`executeScriptStep`/`executeAgentStep`);
  контекст и правила шага (`buildPipelineStepContext`, `checkPipelineToolPermission`,
  `evaluateCondition`, `resolveStepInput`, `resolveSpecVars`, `resolvePipelinePath`,
  `nextNodeId`, `MAX_PIPELINE_TRANSITIONS`, `sanitizeRecord`/`sanitizeTrigger`/
  `sanitizeValue`, `buildShellCommand`, `buildStepUserMessage`, `buildToolContext`,
  `findTool`, `stepWorkingDir`, гейт-хелперы `humanGate`/`gateDecisionResult`/
  `gateRejectedResult`/`gateTimeoutResult`/`startGateTimeout`/`isStepGateOutcome`);
  HTTP-фабрики (`createPipelineProjectRoutes` + `legacyDefinitionToPipelineSpec`,
  `createPipelinesRoutes`, `createPacksRoutes`); порты и типы хранения
  (`ProjectPipelineRepository`/`PipelineRunRepository` + их записи, файловые и
  in-memory реализации); метрики (`createPipelineMetrics` + нормализаторы лейблов и
  корзины `PIPELINE_*_DURATION_BUCKETS`); провайдерский seam `toCoreProviderConfig`
  (`engine/router/index.ts` — конфиг провайдера для движка вне сессий).
- Движок stateless: история и состояние — на бэкенде; движок получает историю +
  новое сообщение + контекст (ADR-022).
- История для LLM формируется только через `ChatOrchestrator._sessionMessagesToLlm`
  (`engine/orchestrator.ts`): сообщения чужого агента (иной `agentRole`; пустой
  `agentRole` — «своё») отдаются как текст с атрибуцией `[agentRole]:`/`{author}:`,
  но tool-chain сохраняется структурно — assistant с `toolCalls` остаётся ролью
  `assistant` + `toolUse`, `tool`-результаты идут парными по `toolCallId`.
  Осиротевших `tool`-сообщений (без предшествующего `tool_calls`) в выдаче быть не
  должно: это ломает OpenAI-совместимые API и Anthropic (`tool_result` требует
  парный `tool_use`). Симметричное правило — **ADR-155**: `assistant(tool_calls)`
  обязан идти сразу за своими `tool`-результатами; поэтому маппинг в конце
  прогоняет `repairToolPairing` (`providers/tool-pairing.ts`) — та же защита
  стоит на отправке (`GatewayProvider`) и на пути ребёнка (`run-cycle`), а
  внешние записи попадают в историю только через `steerInbox`/`pendingMessages`
  (инвариант 38). Атрибуцию ставит **код, а не модель** (префикс — часть
  контракта истории), поэтому правило «не добавляй `[agentRole]:` к своим
  ответам» живёт в блоке `participants`
  (`prompts/system/PARTICIPANTS_NOTICE.{ru,en}.md`, `{ROLE_NAME}` подставляет
  `ContextBuilder`), а **не** в ролевых файлах: роль целиком уходит и сабагенту,
  но там префиксов в истории нет. Блок включается, когда участников больше
  одного — **считая текущую роль** (`_hasMultipleParticipants(messages,
  currentAgentRole)`): иначе первый ход после смены агента видел бы `[prev-role]:`
  без объяснения. Секцию `[ATTRIBUTION]` в ролевых файлах не дублировать.
- Отключение **user**-реплики (`disabled`) выключает весь её ход:
  `suppressDisabledTurns` (`engine/context/disabled-turns.ts`) подавляет
  assistant/tool/error до следующей user-реплики; system-state и summary
  остаются. Отключённый assistant с `toolCalls` подавляет свои tool-результаты
  (иначе они осиротеют). Функция применяется в `process-setup` до optimizer и в
  `buildPromptHistoryInfo` — диагностика `GET /sessions/:id/prompt` совпадает с
  реальной отправкой (`excluded.disabled` считает подавленный ход целиком).
- Любой LLM-вызов — через `GatewayProvider`
  (`engine/gateway/gateway-provider.ts`: guard, обфускация, rate limit, аудит);
  провайдера напрямую не дёргать (ADR-036).
- **Планировщик обращений к провайдерам — один шов (п.9).** `ProviderLoadRegistry`
  (`engine/llm/concurrency.ts`) — семафор на «физическую» модель
  `provider:model:num_ctx` (смена `num_ctx` перезагружает веса локального раннера):
  лимит `ProviderConfig.concurrency` (1..64) → `llm.defaultConcurrency` по типу
  провайдера (дефолт `{ ollama: 1 }`) → без ограничения. Ожидание — две FIFO-очереди
  с приоритетом: **интерактивный ход раньше фона** (саб-агент/`background`-прогон →
  низкий; признак — `sessionOrigin === 'subagent'` либо явный `isBackground`
  в `GatewayProviderOptions`, для кэшированных пулом экземпляров —
  `withBackground`), отменяемо (`CancellationToken`/`AbortSignal` — «Стоп» снимает
  ожидание) и с таймаутом `llm.queueWaitTimeoutMs` → `ProviderBusyError`
  (`provider_busy`, восстановимая). Слот берётся в `chat`/`chatAsync` **вокруг
  вызова inner-провайдера** и отдаётся в `finally`; вызывающие не меняются
  (все идут через шлюз). Метрики — `synth_llm_in_flight`/
  `synth_llm_wait_seconds`/`synth_llm_queue_depth`, лейбл только `provider`
  (ADR-094). Экземпляр создаётся **один раз** в `deps` (standalone и backend) и
  передаётся в оркестратор → шлюз. Автозапуск очередей при старте ограничен
  `llm.bootMaxConcurrentStarts` (`createBootStartGate`, boot-throttle): стартуют
  все, но порциями по тикам.
- **Отключённые администратором провайдер/модель — fail-closed.** `providerLoader`
  (`server/app/deps.ts`, `backend/app/deps.ts`) возвращает `null` при
  `provider.enabled === false` — провайдер не создаётся ни в чате, ни в ретраях,
  ни в пайплайнах/эмбеддингах/суммаризации. Ход получает понятную ошибку:
  `process-setup` (`providerAvailability` → `provider_disabled`,
  `resolveModelEnabled === false` → `model_disabled`, ключи `router.*` в
  `shared/i18n`), а `POST /api/v2/sessions/:id/prompt` проверяет эффективную пару
  (`body.provider/model` → настройки сессии) через `SessionRoutesDeps.llmAvailability`
  **до вложений и постановки в очередь** (`400 PROVIDER_DISABLED`/`MODEL_DISABLED`,
  `details {provider, model?}`). Нет записи в каталоге (`undefined`) — не блокируем.
  **Гибрид:** remote-ветка `POST /:id/prompt` вызывает `promptSession` с
  `allowHttpError: true` — 4xx удалённой стороны возвращается `Response` (статус +
  `code`/`details` тела) и пробрасывается клиенту; 401 по-прежнему `UNAUTHORIZED`,
  legacy WS-кадр `send_message` (`server/app/ws-events.ts`) опцию **не** передаёт.
- **ACL модели (`ModelConfig.access`) — один резолвер и шесть точек принуждения.**
  `models/model-access.ts` — единственная правда о «кому доступна модель»:
  `canUseModel` (ACL активен при непустом `allow*` **или** `denyRoles`; условия
  `allowRoles`/`allowUsers`/`allowGroups` складываются по **И**; `denyRoles`
  приоритетнее любого `allow*`; `ADMIN`/`LEAD` — bypass; записи каталога нет или
  владельца нет — не блокируем), `filterModelsByAccess`,
  `findForbiddenModelPair`/`findForbiddenModelAccess`,
  `resolveSessionModelAccessPrincipal` (принципал — **владелец** сессии, а не
  запросивший: снимок ролей/групп применяется, только если это тот же человек;
  локальный владелец standalone → `ADMIN`, инвариант 19; у автоматизаций групп нет —
  ограничение «только по группам» для них fail-closed). Точки принуждения:
  `GET /models` (опция `getPrincipal` — фильтр **до** пагинации, `total`/`next_offset`
  после ACL), приём промпта/создание/`PATCH` сессии (`SessionRoutesDeps.modelAccess`
  → `403 MODEL_FORBIDDEN` с `details {provider, model}`; на приёме проверяются **обе**
  пары — сессии/тела и агента), WS `send_message`
  (`EventWebSocketDeps.modelAccess` — кадр `error` **до** постановки в очередь),
  `process-setup` (`resolveModelAccess` + `resolveModelAccessPrincipal` →
  `errorType:'model_forbidden'` до первого LLM-вызова: покрывает обычный ход,
  cron/таймеры, фон и steering), `task` (`TaskExtra.canUseModel` — отказ до создания
  ребёнка) и агентский шаг пайплайна (`engine/pipelines/step-access.ts` из
  `resolvePipelineStepProvider` — до создания провайдера; см. ниже). Новый путь,
  подменяющий пару или ставящий сообщение в очередь, обязан
  спрашивать этот же шов — своё правило = обход (гейты: `models/model-access.test.ts`,
  `server/routes/models.access.test.ts`, `server/routes/sessions-prompt-availability.test.ts`,
  `server/app/ws-events.test.ts`, `engine/orchestrator/phases/process-setup.test.ts`,
  `engine/tools/task/tool.test.ts`, `engine/pipelines/model-access.test.ts`).
- **Ни один LLM-вызов не создаётся без проверки пары: ход, `task`, пайплайн-шаг.**
  Проверка пары — это три вопроса в одном месте: доступна ли модель принципалу
  (ACL `canUseModel`), разрешена ли она проектом (`isModelAllowedInProject`),
  включена ли она (`resolveModelEnabled`); плюс `isAgentAllowedInProject` для
  агента. Три шва, и все три обязательны: **(1) ход** — `process-setup`
  (`resolveModelAccess` + `resolveModelAccessPrincipal` + `resolveModelEnabled`,
  allowlist проекта там же); **(2) `task`** — `TaskExtra.canUseModel` (до создания
  ребёнка) и новый `TaskExtra.projectLlmConstraints` (только `allowedAgents`:
  агент вне списка проекта → `AGENT_FORBIDDEN`, `details {projectId, agent}` — до
  создания ребёнка; нет проекта/ограничений — проверка не применяется);
  **(3) шаг пайплайна** — `resolvePipelineStepProvider` зовёт
  `enforcePipelineStepAccess` (`pipelines/step-access.ts`) **перед**
  `createProvider`: отказ — `PipelineStepProviderError` с кодом
  `agent_forbidden`/`model_forbidden`/`model_disabled`, шаг падает `failed(...)`,
  LLM не вызывается. Почему шов именно там: резолвер — единственная точка
  создания провайдера шага в обеих точках сборки, поэтому правило наследует
  любой вид шага и любой будущий потребитель резолвера (свой резолв провайдера
  в новом шаге = обход). Субъект ACL для шага — владелец **проекта** прогона
  (`Project.ownerId`, тот же `resolveSessionModelAccessPrincipal`); прогон без
  проекта субъекта не имеет — ACL не применяется, а `MODEL_DISABLED`
  работает всегда. Подмены модели на дефолт проекта у шага нет (пара
  агента авторитетна) — в отличие от хода. Гейт —
  `engine/pipelines/provider-access-census.test.ts` (перепись точек создания
  провайдера/`.chat` в контуре пайплайнов + сверка, что оба `deps.ts` передают
  политику в резолвер).
- **Бюджет спрашивают все пути, создающие LLM-ход.** Приём промпта
  (`POST /:id/prompt`, WS, cron/таймеры), **ручная суммаризация**
  (`POST /:id/summarize` — в очередь кладётся служебный `summarization_request`) и
  **ручная компактизация** (`POST /:id/context/compact` — сообщения в очередь не
  кладёт, но зовёт модель через `forceCompression`) проходят через
  `deps.budgetAdmission` (ADR-157): при исчерпанном hard-лимите —
  `429 BUDGET_EXHAUSTED` с плоскими `details`, и ни очередь, ни LLM не трогаются.
- **Проектная LLM-политика (`Project.llm`) — дефолты и allowlist, один резолвер.**
  `models/project-llm.ts`: `resolveProjectConstraints`, `isAgentAllowedInProject`,
  `isModelAllowedInProject`, `projectDefaultAgentIfAllowed`,
  `projectDefaultModelIfAllowed`, `loadProjectConstraints` (best-effort загрузка
  проекта). Семантика: **пустой список = «ограничения нет»** (как `access.allow*`),
  пара `defaultModel` задаётся целиком. Приоритет дефолтов — в одном месте, funnel
  `engine/events/request-session.ts`: **явный запрос > дефолт проекта > дефолт
  инстанса** (поэтому `POST /sessions` больше не подставляет инстансный дефолт до
  funnel). Нарушение allowlist: `403 AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` на создании и
  `PATCH` сессии при **фактической** смене значения. Уже существующая сессия при
  сужении списка не умирает: движок **мягко** уводит ход на дефолт проекта (`kind:'agent'`
  — до сборки хода в `orchestrator.ts`, `kind:'model'` — в `process-setup` после выбора
  провайдера) с событием `session.policy.model_substituted`; дефолта нет или он сам вне
  списка → `agent_forbidden`/`model_forbidden` (fail-closed). Списки каталога учитывают
  allowlist при явном `project_id` (`GET /models`, `GET /agents` — фильтр **до**
  пагинации; `GET /agents/all` намеренно не фильтруется — по нему настраивают сам
  allowlist). `allowedAgents` спрашивают ещё две точки: тул `task`
  (`TaskExtra.projectLlmConstraints` — отказ `AGENT_FORBIDDEN` до создания ребёнка)
  и шаг пайплайна (`enforcePipelineStepAccess` — `agent_forbidden` до создания
  провайдера). Гейты: `server/routes/projects.llm.test.ts`,
  `server/routes/sessions.project-llm.test.ts`, `server/routes/agents.project-llm.test.ts`,
  `server/routes/models.project-llm.test.ts`, `process-setup.test.ts`.
- **Каталог моделей: `origin` и prune при синхронизации (`server/routes/models.ts`).**
  `ModelConfig.origin` (`catalog` | `manual`; отсутствие = legacy = `catalog`) — откуда
  запись появилась: `POST /models/fetch` ставит `catalog` (новым и backfill'ом
  существующим), `POST /models` — `manual`; `PATCH /:id` поле **не меняет** (иначе
  правка `displayName` у ручной модели снимала бы `manual` и следующая синхронизация
  её удалила). `POST /models/fetch` **удаляет жёстко** записи провайдера, которых он
  больше не отдаёт (`removed`/`removed_ids`/`skipped_in_use` в ответе), но только при
  успешно прочитанном **непустом** каталоге, не трогая `manual` и модели со ссылками
  (агент/дефолт провайдера/дефолт инстанса — тот же `collectModelRefs`, что у
  `DELETE /:id`); надгробие при prune **не** пишется (вернувшаяся модель создаётся
  заново). Валидация `PATCH`/`bulk` — только по присланным полям: невалидное
  унаследованное окно (`contextWindow: 0`, так писал `fetch` при неизвестном окне)
  нормализуется в `undefined`, а не даёт `400`. Адресация `PATCH`/`DELETE` — **две формы**: `/:id` и
  `?id=<id>` (общие обработчики `patchModel`/`deleteModel`): id модели содержит `/`, в пути он
  кодируется `%2F`, а прокси с `AllowEncodedSlashes Off` (дефолт Apache) отдаёт на такой путь свой 404 —
  клиентам за прокси нужна query-форма (пустой `?id=` → `400 VALIDATION_ERROR`). Гейты: `models.fetch.test.ts`,
  `models.update.test.ts`, `models.bulk.test.ts`, `models-events.test.ts`.
- **Модель-группы (балансиры) — вариант выбирается на границе хода, пара агента сильнее группы (ADR-156).**
  `settings.modelGroup` выбирает **не** пару, а id группы (`ModelGroup` из `shared/types/model-group.ts`:
  1..16 уникальных пар `provider+model`, стратегия `priority`/`least_busy`/`round_robin`, ACL группы).
  Резолв — **один раз на ход** (`routeProvider` в `engine/orchestrator/routing.ts` перед первым LLM-вызовом,
  а не перед каждым шагом: смена `num_ctx` посреди хода перезагружает локальную модель, ADR-143), и
  выбранная пара **фиксируется** в `settings.provider`/`settings.model` (`_applySessionModelPair`, `mutateMeta`
  без `touchUpdatedAt`) — поэтому в историю/счётчики/события идёт **фактическая** пара. Приоритет: явная пара
  **агента** > `settings.modelGroup` > пара сессии/роутер; микро-слой с группой ход не перехватывает.
  Резолвер один на все точки (`models/model-groups.ts: resolveGroupVariant`): фильтры (каталог, ACL модели
  `canUseModel`, allowlist проекта) → деградация (окно `createModelGroupHealth`, хук `GatewayProvider.onCallOutcome`) →
  стратегия; нет живых — `model_group_exhausted` с причиной по каждому варианту (`409 MODEL_GROUP_EXHAUSTED`
  на приёме сообщения, терминальный `errorType` в движке). **Failover на повторе шага**: первый вызов упал
  retryable-ошибкой — повтор идёт следующим живым вариантом (реестр `createModelGroupAttempts`, ключ — сессия +
  `stream_id` хода; `exclude` в резолве, причина `attempted`), не больше `MODEL_GROUP_MAX_VARIANTS_PER_TURN`=3
  вариантов на ход — дальше прежнее поведение (та же пара, исходная ошибка провайдера). Реестр — состояние
  **процесса** (не сессии): после рестарта failover начинается с первого варианта. Новая точка выбора модели
  обязана идти этим же швом — свой резолв = обход ACL/проектного allowlist. Гейты: `models/model-groups.test.ts`,
  `server/routes/model-groups.test.ts`, `engine/orchestrator/routing-groups.test.ts`, `process-setup.test.ts`.
- **Температура LLM-вызова — одна величина на прогон.** Приоритет:
  `AgentDefinition.temperature` → `session.settings.temperature` → дефолт модели
  (`undefined` — поле `temperature` в запросе **не отправляется**,
  `BaseProvider._applyTemperature`). Так во всех точках вызова: основной ход
  (`process-setup` → `routeProvider`), саб-агент `task`/`task-resume` и агентский
  шаг пайплайна (`executors/agent-step.ts`). Провайдеры кэшируются
  (`ProviderPool`, `temperature` входит в `cacheKey`), поэтому температура чужого
  прогона выставляется **клоном** — `BaseProvider.withTemperature` (оригинал не
  мутируется); `GatewayProvider` переопределяет метод и клонирует ещё и `inner`:
  в тело запроса температуру кладёт именно он.
  Значения встроенных агентов (`engine/agents/definitions/*.json`, перенесены из
  кастомных агентов OpenCode — `~/dev/harness/agents/*.md`): `leader` 0.15,
  `fixer`/`researcher` 0.2, `admin`/`devops`/`tester`/`security-auditor`/`keeper` 0.1,
  `title` 0.3. У `assistant`/`general`/`explore` температура **не задана** —
  Auto (дефолт модели). Лоадер (`loadSystemAgentDefinitions`) обязан пробрасывать
  поле из JSON: без этого значение из определения молча терялось. В UI (админка
  «Агенты») «Auto (model default)» = `undefined`, при сохранении уходит
  `temperature: null` — роут (`POST /api/v2/agents`) трактует `null` как сброс
  (поле не задано), а `null` в API ≠ `0`.
- **Провайдер/модель/sampling агента применяются при создании провайдера хода.**
  `AgentDefinition.provider`/`model`/`topP`/`topK` (поля есть в UI-админке «Агенты»
  и в сторе) читает `process-setup`: они собираются в `ProviderOverrides`
  (`engine/orchestrator/routing.ts`) и уходят в `routeProvider`.
  **Пара агента авторитетна.** Задана любая половина — `provider`/`model` берутся
  только от агента: недостающая половина резолвится `resolveAgentModelPair`
  (`engine/orchestrator/routing.ts`) **по каталогу/реестру**, а не из
  `message.provider`/`model` и не из `session.settings` — `provider` без модели →
  `provider.defaultModel`; `model` без провайдера → единственное совпадение в
  каталоге моделей (`resolveModelProviders`); обе заданы — как есть. Роутер при
  объявленной паре не вызывается вовсе. Не разрешилась (`AgentModelPairFailureCode`:
  `agent_model_unknown` — ноль совпадений/каталога нет, `agent_model_ambiguous` —
  модель у нескольких провайдеров, `agent_provider_unknown` — провайдера нет/у него
  нет `defaultModel`) — ход **не начинается**: `process-setup` отдаёт
  `handleLlmFailure` с `errorType` = код причины, а `routeProvider` возвращает
  `null` (провайдер не создаётся, чужой моделью не ходим). Пара не задана —
  прежний путь (роутер → сообщение → сессия). С объявленной парой микро-слой
  (ADR-035) ход **не** перехватывает (`agentModelPairDeclared` в
  `phases/process-early.ts`); локальные ответы `/`-команд, `!`-скриптов и
  `$`-скиллов остаются — это действие пользователя, а не ответ модели.
  `topP`/`topK`: только от агента (значение `> 0`; `0`/`undefined` — «не задано»,
  поле в запрос провайдера не попадает), в router-пути прокидываются в пул
  (`ModelRouter.getProvider` → `ProviderPool.getProvider`), а в пуле входят в
  `cacheKey` (`topP ?? 'auto'`, `topK ?? 'auto'`) — иначе агенты с разным
  sampling делили бы один экземпляр. `session.settings` агент **не мутирует**
  (это состояние следующих ходов): переопределения живут только в вызове.
  Escalation-фоллбек в `process-finalize` берёт `topP`/`topK` действующего агента
  (модель меняется — sampling агента сохраняется). Саб-агент `task`/`task-resume`
  резолвит пару агента тем же швом (недостающая половина — по каталогу/
  `provider.defaultModel`, **не** из родителя; явные `params.provider`/`model`
  сильнее пары агента — осознанный выбор вызывающего; пара выше
  `router.subagent`/роутинга, sampling — клоном `withSampling`; фактическая пара
  фиксируется в настройках ребёнка). Неразрешимая пара агента — отказ
  `router.agent_model_*` (`unavailable.agentPairFailure`), а не запуск на модели
  родителя. При `task-resume` пара продолжения берётся из **durable-настроек
  ребёнка** (фактическая пара при создании), а не из родителя; объявленная пара
  агента авторитетна и здесь. Шаг пайплайна (`pipelines/step-provider.ts`) идёт
  тем же швом (`resolveAgentModelPair`): дефолты инстанса — только когда агент
  шага не объявил пару вовсе; неразрешимая пара — ошибка шага с кодом причины
  (`agent_model_unknown`/`agent_model_ambiguous`/`agent_provider_unknown`,
  `PipelineStepProviderError`), а не тихий уход на дефолтную модель.
  Приём сообщения (`POST /sessions/:id/prompt`) проверяет и пару **эффективного
  агента** (`llmAvailability.resolvePair` — тот же `resolveAgentModelPair`):
  `400 MODEL_NOT_IN_CATALOG` / `PROVIDER_DISABLED` / `MODEL_DISABLED` до
  постановки в очередь — иначе ход упал бы на выключенной модели агента, пока
  пара сессии в порядке. Запись агента (`POST /agents`) хранит пару **обеими
  половинами** (`providerDefaultModel`): `provider` без модели достраивается
  `provider.defaultModel`, а без дефолтной модели — `400`.
- **Наблюдаемость — контракт (ADR-094).** `metrics/*` — свой реестр без внешних
  зависимостей (рендер exposition 0.0.4 внутри core, новых пакетов не добавлять);
  имена `synth_*` и лейблы фиксированы, `route` — шаблон, `session_id`/`user_id`/
  сырые пути запрещены, SSE/WS вне гистограммы. `GET /metrics` — **вне** `/api/*`,
  off by default, опциональный bearer; `/ready` ≠ liveness (деградация хранилища
  остаётся ready). Runtime `metrics.enabled` — в UI «Метрики» (`settings.json`/PG;
  приоритет env > runtime > config, `resolveMetricsEnabled`), применяется рестартом
  (`restartRequired`); токен — только env/файл (`token.ts`: status/write/remove,
  write-only из UI). Единственная точка LLM-метрик — `GatewayProvider.onCall`
  (или `createLlmCallRecorder(opts.metrics)`) — не считать вызовы в обход Gateway.
- Permissions и режимы — только через `PermissionEvaluator`
  (`engine/permission/evaluator.ts`): `plan`/`act`/`yolo`,
  `allow`/`deny`/`ask`; не хардкодить проверки в тулах (ADR-025/028/029).
- **Сессионный shell-грант по сегменту-виновнику (ADR-029).** `shellGrantPlan(command, trigger, {cwd})`
  (`engine/security/shell-guard.ts`) — единственный расчёт гранта: `commands` (все исполняемые
  сегменты — то же разбиение `splitShellSegments`, trim; для показа человеку), `patterns`
  (**всегда `[]`** — командные паттерны правила `execute_shell: { "<cmd> *": "allow" }` оркестратор
  не выдаёт ни в одном виде ask'а; поле оставлено в контракте) и `directories` (каталоги для `external_directory: "<dir>/*"`). Семантика:
  `askKind: 'dynamic'` (непроверяемый glob/динамика) — грант идёт каталогом виновника
  (`grantDirectoryForToken`: каталог-часть токена; bare-glob → `cwd` сегмента; `$VAR`/`$(...)` —
  каталога нет); `protected`/`mutation`/`cwd` — ни паттернов, ни каталогов (жёсткий слой выше
  правил, карточка предлагает только разовое разрешение). Снятие ask проверяется в
  `engine/permission/evaluator.ts`: `isShellCommandGranted` (паттерны) **или** ветка
  `liftedByDirectoryGrant` — dynamic-ask снимается, только если **все** фактические совпадения
  glob'а (`ShellCheckResult.askPaths` — абсолютные пути реальных совпадений из `checkShellCommand`)
  внутри периметра или под **явным** `allow` правила `external_directory` (дефолт
  `external_directory: ask` снятием не считается); `protected`/`mutation`/`cwd`/`deny` не снимаются
  никогда. `permission.asked` и DTO `GET /:id/permissions` несут аддитивные `commands`,
  `save` (для `execute_shell` **всегда `[]`** — командный паттерн не предлагается; грант идёт
  каталогом) и `saveDirectories` (в payload — camelCase); решение по подтверждению
  пишется в аудит (`scope:'permission'`, `action:'allow'|'deny'`) через шов
  `createPermissionAuditSink` (`engine/permission/permission-audit.ts`, опция `onDecision`
  у менеджера ожиданий): одно решение — одна запись, `after.granted` — фактически
  выданные правила, `after.outcome` — `user`/`timeout`/`cascade`/`cancelled`/`rule`;
  режим `all` (секция `audit`) дополнительно пишет автоматические решения по правилам —
  основная сессия, саб-агент, пайплайны. **Без `trigger` грант для `execute_shell` не
  выдаётся** (fail-closed): виновник неизвестен, а паттерн «на всю команду» шире
  одобренного — так восстановленное после рестарта ожидание без снимка
  trigger'а (`PendingApprovalRecord.trigger`) снимает вопрос, но не пишет правило в сессию; для
  не-shell тулов поведение прежнее (грант по путям). Восстановленная ветка HTTP-роута
  (`POST /:id/permissions/:approvalId`) передаёт `resolution.record.trigger` (только
  `params`/`askKind`) — тот же план `shellGrantPlan`, что и в живой ветке.
- **Shell — только явные правила (ADR-029 аддендум 2026-11-13).** `checkShellCommand` не
  разбирает команды: проверяются `protected-paths` (deny/ask, тот же файл), `external_directory`
  и `deniedCommandPrefixes`; кандидат-путь — токен, который после резолва `~`/`$HOME`/`$PWD`/
  `$SYNTH_DATA_DIR` существует на ФС или попадает в защищённый путь; цель редиректа; операнд
  команды-писателя (`cp mv ln install mkdir rmdir touch rm chmod chown tee truncate shred dd`);
  glob с существующим литеральным каталогом (совпадения проверяются, лимит 2000); цель
  `cd`/`pushd` (меняет cwd для следующих сегментов). Deny > protected ask > external ask.
  Пути проверяются по `realpath` (симлинк не обходит денлист). Решение по внешнему доступу —
  **правило** `permission.rules.external_directory` (дефолт `ask`, в `plan`/`strict` — `deny`);
  исключения периметра — `/dev/null`, `/dev/stdin|stdout|stderr|tty`, `/dev/fd/N`,
  `/proc/self/fd/N`. Принятые риски: `$VAR` (кроме известных), `$(...)`, backticks,
  awk/sed/find-программы, heredoc, обёртки `sh -c`/`sudo`/`env`, интерпретаторы, `for`/
  присваивания не анализируются — shell-guard остаётся guardrail'ом, не границей безопасности.
- **Наследование грантов — живое (ADR-029 аддендум 2026-11-20).** Эффективные правила сессии
  резолвятся по цепочке `parentId` в момент проверки (`engine/permission/effective.ts`:
  `resolveEffectivePermission`, слияние root→leaf, ключ ребёнка приоритетнее, лимит глубины
  `MAX_PERMISSION_PARENT_DEPTH`, гард от циклов, fail-open на отсутствующего родителя).
  `deriveSubagentPermission` правила родителя **не копирует** — в `settings.permission` ребёнка
  только `deny`-дополнения роли (`question`/`plan_enter`/`plan_exit`/`task`), поэтому грант
  родителя и его отзыв видны детям сразу. Грант ребёнка по-прежнему дописывается и родителю
  (виден siblings). Устаревшие копии правил в старых дочерних сессиях перекрывают отзывы —
  разовой миграции нет (осознанно).
- Хранилище — только через порты слоя хранения (`StorageContext`, ADR-096); файловая
  реализация — `FileStore`/`JsonStore`/… (JSON + атомарная запись tmp→rename,
  ADR-005); писать в `$SYNTH_DATA_DIR` в обход порта нельзя.
- **Запись сессии — только точечными мутациями порта** (`mutateMeta`/`mutateHistory`/
  `mutateMessage`/`appendMessage`): чтение и запись под одним локом, мутатор применяется к
  свежему документу. Полная запись (`save`/`saveSession`/`updateSession`) — только
  create/import/replace (materialization, импорт, перенос, миграция backend'а). Иначе снимок,
  прочитанный до чужой дозаписи, затирает её (lost update — инцидент timer-steer;
  ADR-144). Гвард — `src/sessions/session-write-census.test.ts`.
- **Вложения — только через `AttachmentService` (ADR-115).** Байты медиа живут в blob-порте
  (`{dataDir}/blobs`, content-addressed `attachments/<sha2>/<sha256>`), в сообщении — ссылка
  (`MediaPartData`); **единственная точка записи байтов** — `AttachmentService.upload`
  (MIME по сигнатуре, лимиты `attachments.*`, allowlist, запрет SVG). Оригинал хранится как
  есть, `stripMetadata` применяется **только на границе отправки провайдеру** (шов
  `prepareRequestMessages` → `hydrateMediaRefs`, aux-вызов).
  Второй политики лимитов/MIME не заводить: тулы, события и пайплайны ходят сюда же.
  **Раздача байтов** (`sessions/:id/attachments/:partId` (+ `?variant=thumb`), `/api/v2/attachments/:sha256`,
  staging) — через `attachmentPresentationHeaders` (`src/server/routes/attachments.ts`, зеркало
  `GET /api/v2/fs/raw`): inline только `INLINE_PREVIEW_KINDS` (image/video/audio/pdf; SVG — никогда),
  иначе `application/octet-stream` + `attachment`, `X-Content-Type-Options: nosniff` всегда (включая
  `HEAD`/`206`/`304`). Заявленный клиентом `Content-Type` на раздачу не влияет (инвариант 40 корневого
  `AGENTS.md`; stored XSS — находка аудита раунда 4).
  Учёт ссылок — порт `BlobRefRepository` (`blob_refs`; `ownerKind`
  `message`|`pipeline-run`|`skill`|`process`), GC — `startAttachmentPruner`: сироты (нет ссылок
  **и** старше `attachments.gcDays`) + кэши `.thumbs`/`.derived` (по `gcDays`, без ссылок) +
  временные объекты `.uploads` (TTL 1 ч, независимо от `gcDays`).
- Исполнение агентских команд — **только через порт** `ExecutionPort` (`execution/ports`), а не
  прямым `execFile`; реализация по умолчанию — `InlineExecutionPort` (в процессе), удалённая —
  шаг 7b плана ADR-077 (пакет `@itphx/synth-executor`, динамический `import()`). Выбор
  реализации — `execution/factory.ts` (`createExecutionPortForConfig`) при старте процесса;
  шов внедрения — `ctx.extra.executionPort` (`resolveExecutionPort(ctx)`);
  не-туловые точки (резолвер проектных инструкций, детект зависимостей, inline-shell) берут
  тот же порт через композицию. `GitService` (`git/git-service.ts`) исполняет git
  **через тот же порт** (`git/exec.ts`): clone/fetch/init/log — argv без shell,
  `requires: ['git']`; в remote-режиме команды уходят исполнителю, поэтому slim-образ
  control plane не содержит git. Вне порта остаются операции, не относящиеся к
  агентским командам: MCP stdio (`engine/mcp/client.ts`), обслуживание
  (`maintenance/update.ts`) — они уезжают в исполнитель по фазам 2–3 плана ADR-077.
- **Доступность программы — вопрос порта, а не control plane (ADR-077 шаг A).**
  `ExecRequest.requires?: string[]` — бинарные требования команды; канонический словарь
  базовых возможностей — `EXECUTION_BASE_CAPABILITIES` (`git`/`rg`/`sh`/`bash`) в
  `execution/ports/execution-port.ts` (единственный источник истины для обеих сторон:
  исполнитель отдаёт тот же словарь в `GET /capabilities`). У порта — необязательные
  `probe?(bin, args?)` («доступен ли бинарь в моём окружении») и `capabilitySummary?(bin)`
  (сводка «в пуле: N из M»); удалённая реализация отвечает по **инвентарю пула**
  (ADR-077, `packages/executor/src/client.ts`), inline — локальной пробой. Проба — **только**
  через `execution/probe.ts` (`probeBinaryThroughPort`): `ENOENT` → `false`, прочая ошибка →
  `true` (fail-open, ADR-078); второй реализации пробы не заводить. Слой доступности
  (`engine/tools/runtime-deps.ts`) спрашивает **порт**, а не пробует локально; кэш детекции —
  **по экземпляру порта** (`WeakMap`) на `RUNTIME_DEPS_CACHE_TTL_MS` (60 с): локальная (inline)
  проба не отравляет remote-кэш, а состав пула обновляется — бессрочный кэш залипал бы ложным
  negative после раскатки. Сам снимок доступности — живой: ход сессии перечитывает его
  `refreshRuntimeDeps()` (запись по месту — объект разделяется с permission-слоем шагов пайплайнов).
  Требования тулов берутся из карты `TOOL_RUNTIME_DEP` (`runtimeRequires()`/
  `toolRuntimeRequires()`) — строки не дублируются руками.
- Конфиг — через `@itphx/synth-shared/config` (ADR-023); приоритет
  CLI-флаги > `SYNTH_*` env > config.yaml > defaults.
- **Доверие TLS/CA исходящих соединений — единый слой (ADR-099).**
  `security/tls.ts`: `initTlsTrust` — инициализация при старте процесса
  (`main.ts`, `server/app.ts`, backend) **до** первого исходящего запроса;
  `buildTlsTrust` — чтение PEM CA/клиентского серта; `applyGlobalTlsTrust` —
  глобальный undici-dispatcher (`setGlobalDispatcher`, покрывает обычный `fetch`
  по всему процессу); `egressFetch` — `fetch` с **явным** dispatcher (не зависит
  от глобального состояния); `getTlsCaPath`/`gitCaConfig` — путь CA для git.
  **Новые исходящие вызовы — только через `egressFetch`** (или
  `fetchWithEgressGuard`/`web.ts`-обёртки поверх него), своих `Agent`/dispatcher
  не создавать; пустая конфигурация — системное доверие, поведение прежнее.
  git-CA (`git/git-service.ts`): `simpleGit({ config: ['http.sslCAInfo=…'] })` —
  env-канал `GIT_SSL_CAINFO` недоступен (`sanitizeGitEnv`/`allowEnvironment`),
  CA передаётся только пер-вызовом; `caFile` (путь), не `caPem`.
- **Host-binding секретных заголовков (ADR-105 §7).**
  `engine/net/egress-guard.ts`: режим `fetchWithEgressGuard(..., { bindSecretHeaders: true })` —
  при редиректе на **другой origin** (сравнение scheme+host+port) заголовки
  `authorization`/`proxy-authorization`/`x-api-key`/`cookie` не пересылаются,
  остальные — как раньше; без редиректов поведение не меняется. Режим **выключен
  по умолчанию** (поведение существующих потребителей не затронуто) — включают
  те, кто несёт токен наружу (OAuth-вызовы; в MCP-транспорте токен добавляется
  сам — `engine/mcp/credential-auth.ts`).
- **TLS runtime и профили (ADR-099).** `security/tls.ts`: `initTlsTrust` читает bootstrap
  (`tlsRuntime`/`dataDir`) до PG, строит `EgressDispatcher` с `tlsProfiles`; `getTlsStatus` — статус без
  PEM/ключей (ca count/subjects, client/mapping subjects, `running`/`saved`, `restartRequired`).
  `security/proxy-dispatcher.ts` выбирает TLS-профиль по origin (`profileFor`) и прокси-маршрут через
  `resolveProxyRoute` (ADR-099 п. 27: `mode`/`profiles`/`rules`, first match, `noProxy` важнее); PostgreSQL —
  `selectTlsClientProfile` по host (`storage-postgres/pool.ts`, `tlsRuntime`). Профильные секреты —
  `security/proxy-password.ts` (`secrets/proxy/<name>.password`) и `security/proxy-tls-secrets.ts`
  (`secrets/proxy/<name>/`), диагностика — `security/proxy-check.ts`
  (`checkProxyConnectivity` — к прокси, `checkProxyTarget`/`describeProxyRoute` — к цели с маршрутом). API —
  `server/routes/settings-tls.ts` (`/settings/tls*`, write-only client, mappings, validate) и
  `server/routes/settings.ts` (`/settings/proxy*`, профили/правила/`/proxy/test`), аудит
  `scope:'tls'`/`scope:'proxy'`; изменения — при следующем старте.
- Секреты at-rest (SSH-ключи, ADR-076) — AES-256-GCM (`security/crypto.ts`);
  мастер-ключ — `SYNTH_SECRET_KEY` > `security.secretKey` > файл
  `{dataDir}/secrets/master.key` (`0600`, каталог `0700`, создаётся при первом
  запуске); секреты не отдаются наружу (`reveal()` — только для git). Ротация
  мастера — `synth secrets rotate` (`security/rotate.ts` + `SSHKeyStore.rotateMasterKey`,
  preflight + dry-run); перешифровываются **три** точки at-rest: SSH-ключи агентов,
  внешние доступы (`ExternalCredentialStore.rotateMasterKey`) и signing-секреты подписок
  исходящих webhooks (`WebhookStore.rotateMasterKey`) — общий preflight всех трёх ДО
  первой записи, затем запись и перезапись `master.key`; ключи с passphrase — через
  askpass (`git/ssh-env.ts`), наружу — `sshkey.env_failed`. При `storage.backend=postgres`
  `synth doctor` отдаёт `warn` про **файловый** источник ключа: в контейнере файл
  эфемерен (рестарт пода создаст новый `master.key` и старые записи не прочтутся) —
  переживает рестарт только `SYNTH_SECRET_KEY`/`security.secretKey`.
- План — в `project.plan`, todo — в `session.todos`; состояние менять только
  тулами `plan_*`/`todo_*`, не JSON-блоком в ответе модели (ADR-039).
- Ошибки LLM — через `classifyLlmError`/`isLlmErrorRecoverable`
  (`engine/llm-error.ts`); строки движка — по ключам `shared/i18n` (ADR-041).
  **Серверный сбой в 400-обёртке — восстановимо.** Провайдер-слой добавляет
  префикс `Bad request: ` **любому** HTTP 400 (`providers/openai.ts:_handleErrors`),
  а шлюз (LiteLLM-совместимый) отдаёт 400 с телом
  `{"detail":"Internal Server Error (request_id: …)"}` — это падение апстрима, не
  некорректный запрос. `classifyLlmError` узнаёт `internal server error` →
  `server_error`, а `isLlmErrorRecoverable` отдаёт приоритет **типу** над
  подстрочной проверкой `UNRECOVERABLE_PATTERNS` (иначе `bad request` гасил бы
  ретрай). Клиентские 400 (`no_user_query`, `validation`, `context_length`,
  `auth_error`) остаются невосстановимыми. Ретрай: 3 попытки, backoff 5/15/30 с
  (`LLM_MAX_ATTEMPTS`/`LLM_RETRY_DELAYS_MS`) — сабагент публикует `subagent.retry`,
  основная сессия — `stream.retry` (+ персистентный `session.retry`, переживает
  reload).
  **403 ≠ неверный ключ (аддендум ADR-041, 2026-12-02).** Признаки `403`/
  `forbidden`/`access denied`/`permission denied` классифицируются как
  `access_denied` **до** auth-ветки (ключ `router.access_denied`) и **восстановимы**
  (`isLlmErrorRecoverable` = true — явная проверка, чтобы тело 403-ответа с
  `bad request`/`unauthorized` не гасило ретрай): у агрегаторов/free-tier это
  закрытый доступ к модели/регион, а не ключ. `auth_error` — только `401`
  (по границе слова), `invalid`/`incorrect api key`, `unauthorized`,
  `authentication`, legacy `auth` — терминален, как раньше.
- События сессии — локальный `EventBus`; UI слушает через EventHub/TransportClient
  (`/ws/events`) с SSE-фоллбеком (ADR-008/009/024).
- **Приём и наблюдение разведены (ADR-118).** `POST /api/v2/sessions/:id/prompt` **только
  принимает** сообщение (`202 {messageId, mode, position}`), наблюдение за ходом — события
  `turn.*`/`step.*`/`part.*` в шине. Возвращать `text/event-stream` из ответа приёма нельзя:
  иначе отмена соединения клиентом рвёт наблюдение, а подтверждение приёма теряется.
  Детали модели — раздел «Поток сообщений v2 (ADR-118)».
- **Инстансный канал событий (ADR-101).** Прогон пайплайна — не сессия, поэтому его события
  `pipeline.run.*` публикуются в **инстансный канал** той же шины
  (`EventBus.publishInstance`, канал `INSTANCE_EVENT_CHANNEL = 'instance'`, `events/bus.ts`): их
  видят глобальные подписчики (SSE-хаб `GET /api/v2/events`, watch-all клиенты managed-хаба
  `EventHub`, движок исходящих webhooks), а per-session подписки — нет. Новых транспортных
  каналов не заводим (инвариант 6); предупреждение «EVENT LOST» для инстансных событий не
  печатается.
- **Проектный канал событий (ADR-162).** Проектно-скоуповые события (`project.updated`,
  `project.deleted`, `plan.updated`, `worktree.updated`, `pipeline.updated`, `fs.changed`
  проекта) публикуются **ровно один раз** в канал проекта `project:<projectId>`
  (`projectEventChannel`, `isProjectEventChannel`, `projectIdOfEventChannel` —
  `packages/shared/src/types/event-channels.ts`; в гибриде канал приходит как
  `remote:project:<id>`), а **не** копией в канал каждой сессии проекта: на проекте с
  сотнями сессий цикл по сессиям давал сотни кадров на мутацию и вешал UI (инцидент
  `project_log_write`); потолки `WORKTREE_EVENT_MAX_SESSIONS`/`PIPELINE_EVENT_MAX_SESSIONS`
  удалены. Сессия без проекта свой `fs.changed` публикует в канал сессии
  (`project_id: null`). Клиенты подписываются на каналы **видимых** проектов: standalone WS
  (`server/app/ws-events.ts`: `listVisibleProjectIds` → `EventWebSocketSubscriptions.
  subscribeToProject`, до-подписка в `subscribeToSession`), managed `EventHub`
  (`resolveVisibleProjectIds`, `resyncClient` при смене доступа, replay по проектным каналам;
  watch-all — через `subscribeAll` без дублей). Гейт — `events/project-channel-census.test.ts`
  (публикация в шину в цикле по сессиям запрещена, проектные события — только через
  `projectEventChannel(...)`); тесты — `server/app.ws-project-channel.test.ts`.
- Машинный доступ внешних сервисов — через **service-key** (ADR-052 этап I): `ServiceApiKeyStore`
  + синтетический пользователь + `scopes`/`allowedProjects`; enforcement — `requireScope`/
  `checkServiceProjectProjection` (`server/service-scope.ts`), **не** через permission-слой тулов (тот
  роль-оси не имеет, ADR-029). Каталог scope включает зонтичный `addons:install` (установка
  аддонов: MCP-реестр/скиллы), зонтичный `automation:install` (установщик **пакетов
  расширений**: агенты и их ролевые промпты, пайплайны, а также порождаемые пакетом
  правила маршрутизации и расписания — наборы «любой из» в
  `SERVICE_SCOPE_SETS`: `routesWrite`/`schedulesWrite`/`agentsWrite`; `addons:install`
  создание агентов **не** открывает) и `users:read`. Скоупы таймеров —
  `timers:read`/`timers:write` (`SERVICE_SCOPE_SETS.timersRead`/`timersWrite`,
  PROP-141 этап 5 B-2): зонтичный `automation:install` их **не** покрывает (таймер —
  runtime-автоматизация пользователя, а не артефакт пакета расширений).
  Провижининг installer-ключа — `security.bootstrapServiceKeys`
  (config) / env `SYNTH_BOOTSTRAP_SERVICE_KEYS` (JSON) → `applyBootstrapServiceKeys` при старте.
- Создание сессии — через единый funnel `RequestSessionService`
  (`engine/events/request-session.ts`): явный запрос — `direct`, внешнее событие —
  через `EventRouter`; `SessionManager.createSession` — materialization-примитив
  (fork/import/материализация), не для прямых запросов (ADR-089). Материализация
  `ephemeral`/`bind` проставляет владельца, чтобы сессия не выпадала из
  `listSessions({ userId })`, по приоритету: `deps.resolveExternalIdentity`
  (`createExternalIdentityResolver`: override `identityMap` по `identity.principalId`, затем
  `identity.chatKey` → иначе профиль по `principalId`; чат-fallback внутри резолвера) →
  `deps.identityMap` (фоллбек-совместимость: при подключённом резолвере карта уже проверена
  им первой, поэтому шаг фактически недостижим) → per-event
  `ownerId` (пользователь/создатель ключа привязки) → `deps.resolveOwnerId`
  (standalone — `local`). Владелец — **человек (`principalId`)**, а не чат: в группе
  `chatKey` = группа, поэтому чат определяет только routing, а не ownership;
  `identity.principalId` — внешний идентификатор (`tg:<id>`), не id пользователя
  инстанса (как владелец не подставляется). Attribution сообщения (функция
  `eventToMessage`): для всех внешних источников в `metadata` — `principal_id`/
  `chat_key`/`thread_key`, `author` выводится из `payload.from` (username →
  `@username`; иначе `firstName lastName`; иначе `principalId`); cron — по-прежнему
  `Scheduler`; для источников без `from`/`principalId` `author` не задаётся.
  Дефолтные `provider`/`model` инстанса (`deps.resolveLlmDefaults`:
  standalone — `llm.defaultProvider`/`llm.defaultModel` через `StandaloneConfig.llmDefaults`;
  managed — `synth.llm`), иначе сессия из внешнего события не могла ответить без ручной
  простановки модели — явные значения `settings` приоритетнее, поля добираются по отдельности.
  Глобальный SSE-хаб `GET /api/v2/events` подписан на все события шины
  (`eventBus.subscribeAll`) — доставляет и позже созданные (funnel) сессии (ADR-089).
  Для per-session подписок (managed backend `EventHub`) funnel вызывает необязательный
  `deps.onSessionMaterialized(session)` сразу после создания сессии и **до** доставки
  события — потребитель подписывает клиентов владельца (`subscribeToSession`).
  Standalone-core подключает тот же шов к WS: `EventWebSocketSubscriptions`
  (`server/app/ws-events.ts`) — реестр подписок клиентов владельца, заполняется из
  `onSessionMaterialized` (сессии после connect) и из `onSessionCreated`/`onSessionForked`
  сессионных фабрик (fork/import мимо funnel) — плюс **авто-подписка по событию**
  (`session.created`/`session.fork.created` в канале новой сессии → `subscribeToNewSession`
  с форвардом; `session.created`/`child.*`/`subagent.resume.*` в канале родителя → подписка
  на child); детект — общий `events/child-session.ts` (`extractChildSessionId`/`extractCreatedSession`,
  один код на managed `EventHub` и standalone-хаб), поэтому путь создания сессии уведомляет хаб,
  лишь публикуя событие (инвариант 18 корневого `AGENTS.md`); `forkProjectToLocal`
  (`remote/transfer.ts`) публикует `session.created` сам. Подписка строго по владельцу — чужую
  сессию не подписывает и не доставляет.
- **Права внешнего отправителя (ADR-089 этап 5).** База — роли **профиля** Synth
  отправителя; `identity.roles` (роль из allowlist шлюза) только **сужают** (пересечение),
  не повышают; несопознанный (нет профиля) → прав нет (fail-closed). Резолвер —
  `resolveEffectiveRoles` (`engine/events/identity-roles.ts`); funnel считает контекст и
  передаёт `EventDeliveryContext {roles, linked}` в `deliver`, который пишет
  `metadata.effective_roles`/`identity_linked`. **Роль-оси в permission-слое
  (`PermissionEvaluator`, ADR-029) нет — by design:** роли = доступность **эндпоинтов** (HTTP,
  `requirePermission`); внутри сессии набор тулов/разрешений одинаков для всех (режим, capabilities
  агента, MCP/скиллы). Эффективные роли доставляются в ход для аудита/attribution; машинный доступ
  интеграций сужается scoped **service-key** (ADR-052), а не ролями отправителя.
- **Ошибки провайдера — только через санитайз (ADR-041).** Текст ответа провайдера попадает в
  историю, `metadata.last_error`, durable-запись `execution_stopped` (XML-конверт, который видит
  модель) и в плашку UI — поэтому перед использованием он проходит
  `sanitizeProviderErrorBody` (`providers/error-body.ts`: снять теги → раскрыть entity → снять теги
  ещё раз → схлопнуть пробелы → обрезка по границе слова). Иначе сырой HTML CDN/шлюза (реальный
  случай: Akamai `Anthropic API error 504: <HTML>…`) уходил в историю и в конверт разметкой.
  Классификация: серверные сбои шлюза `502`/`503`/`504`/`bad gateway`/`gateway timeout` →
  `server_error` (восстановимы; `504` проверяется **до** `timeout` и по границе слова, иначе
  `HTTP 504 Gateway Timeout` уходил в `timeout`, а `Anthropic API error 504: …` — в `unknown`).
  Список восстановимых типов в UI (`packages/ui/src/lib/streamErrors.ts`) обязан совпадать с
  политикой `isLlmErrorRecoverable` — иначе кнопка «Повторить» пропадает при живом сбое.
- **Стоимость чтения/записи истории — O(длина истории) — и как её не платить (ADR-148).** `SessionManager.getSession` отдаёт **весь** документ сессии (все сообщения). Правила по умолчанию: (1) **не читать историю без нужды** — метаданные (включая очередь) брать `getSessionMeta` (порт `loadMeta`, без `messages`), страницу — `getMessagesPage` (порт `getMessagesPage`; у реализаций без него — фоллбек на полную загрузку), полный документ — только export/import/migrate/backup и явные потребители; **guard'ы, которым нужны только `ownerId`/`userId`/`projectId`, обязаны ходить в `getSessionMeta`** (полный документ в guard'е — O(истории) на каждом запросе); (2) **дозапись — `appendMessage`** (`Message` с выданными `seq`/`ord`, при отсутствующей сессии **бросает** — паритет с прежним `addMessage`); `addMessage` остаётся только путям, которым нужен объект сессии целиком (payload `session.updated` с очередью, поиск по истории) и зафиксирован в переписи `sessions/session-write-census.test.ts`; (3) в PostgreSQL `mutateHistory` пишет историю **диффом** (сопоставление по доменному `id`, `DELETE` только пропавших, сдвиг `seq` через временные отрицательные значения из-за `UNIQUE (session_id, seq)`, `UPDATE` только изменившихся полей с канонизацией JSON, `INSERT` новых; неизменённая история — ноль записей), полная замена (`_writeSession` без baseline) — только `save` для create/import/migrate; (4) всё это под `pg_advisory_xact_lock` по сессии, поэтому долгая запись стопорит остальные запросы к той же сессии. Замеры и этапы — project plan «Перф длинных сессий: ДИАГНОЗ», решение — ADR-148. (5) **точечные факты истории — отдельными операциями порта**, а не загрузкой документа: `getMessageById` (сообщение по `id` — занятость id шага финализации, точечные 404/поиски), `countMessages` (`seq` приёма сообщения), `sumMediaBytes` (квота вложений в `POST /prompt`), `getMessagesTail(n)` (резерв `ord` по хвосту + очереди, раздача вложений, хвостовые проверки), `getSessionExtras` (child-наборы `references`/`stickyNotes` для сводки `GET /:id` и `/notes` — `loadMeta` их **не** отдаёт); все — опциональные, у реализаций без них менеджер падает на `store.load()`, поэтому **новый метод добавляется в менеджер парой «порт + фоллбек»** и в контрактный suite; (6) **`context_usage` сводки читается из кэша записи сессии** (`session.contextTokens`/`contextWindow`, ADR-148 этап 5): значение пишут только финализация хода и успешная компактизация (`mutateMeta`, `touchUpdatedAt:false`), сериализатор предпочитает кэш расчёту по истории — не пересчитывать `estimatePromptTokens` на чтение; (7) **исключение — пути, которым история нужна по назначению**: контекст возобновляемого саб-агента (`engine/tools/task/resume-target.ts`, `task-resume.ts` после `ensureTodoStateMessage`, `task/tool.ts` continue/resume, `run-cycle.ts` — `childUserMessageId` и последнее assistant-сообщение для QA-метки), поиск stop-record по `metadata.dedupe_key` (`engine/stop-record.ts` — точность важнее цены, вызов раз на терминальный исход), `GET /:id/export`, `GET /:id/messages/:messageId` (`index` в DTO) и раздача вложения старше хвоста истории. Эти места на метаданные **не** переводить — иначе у саб-агента пропадёт контекст; перепись полных `getSession` их не предлагает. Не «оптимизировать» в обход портов (инвариант 2 корневого `AGENTS.md`).
- **Сводка сессии в канал — только `publishSessionSummary` (`sessions/session-events.ts`).** Ритуал
  `getSessionMeta` → `serializeSession(…, SUMMARY_SERIALIZE_OPTS)` → `eventBus.publish(id, 'session.updated', …)`
  по месту не копировать: расхождение в опциях уже дало в канал частичные payload'ы (`{completed_at: null}` вместо
  сводки — PROP-154 Ф3), а на длинной сессии кадр весит как история (корневой инвариант 27, ADR-148). Хелпер
  структурный (принимает источник метаданных), поэтому годится роутам, тул'ам, очереди и тестам без сборки всего
  менеджера. Новый публикатор сводки обязан попасть в перепись `events/session-updated-census.test.ts`
  (там же `KNOWN_PUBLISHERS`). Персональные события (`user_settings.updated`) — в **личный** канал (`channel =
  userId`), не в инстансный: подписка на свой канал есть у клиента (managed `EventHub`, standalone `/ws/events`).
- **Архив сессии/проекта — read-only: одна HTTP-точка и один шов для тул'ов.** HTTP — prefix-guard
  (`server/session-access-guard.ts`): `write` + `archivedAt` → `409 SESSION_ARCHIVED`, whitelist `allowArchivedWrite`
  **по форме пути + методу** (окончание `/:id` для `PATCH`-переноса, суффиксы `fork|archive|unarchive` и
  view-state-метки `POST` `view`/`dismiss-error` — durable-отметки чтения, а не правка содержимого), без
  арифметики сегментов (она зависела от монтажного префикса); порядок ответов `404` → `403` → `409`. Проект — guard фабрики
  (`ProjectArchivedError` → `409 PROJECT_ARCHIVED`, остальные ошибки не глотать). Движок — `loadWritableSessionProject`
  (`engine/tools/project-manage.ts`) для **пишущих** тул'ов; **читающие** (`plan_read`/`plan_list`,
  `project_log_read`, `project_invariants_read`, `getProject`) на архивном проекте обязаны работать. ToDo —
  `SessionArchivedError` (`engine/todo/service.ts`). Списки — `include_archived` (по умолчанию архивные скрыты);
  preflight — `sessions/archive-preflight.ts`, замыкания собираются фабриками `createArchiveLookups` /
  `createProjectArchiveLookups` (копий в точках сборки не держать). ADR-154.

## Поток сообщений v2 (ADR-118)

Полная спецификация цикла обработки сообщений (приём → очередь → ход/шаги → финал, события, индикаторы, сценарии, карта файлов) — [../../docs/MESSAGE_FLOW.md](../../docs/MESSAGE_FLOW.md).

**Где живёт ход в коде (ADR-095, волна декомпозиции):** фазы вынесены из
`engine/orchestrator.ts` в `engine/orchestrator/phases/` — `process-setup` (подготовка/проверки
пары и прав), `process-early` (ранний пролог), `process-finalize` (финал), `tool-loop-start`
(пролог хода: принципал/проект/разрешённые агенты, каталог-worktree и периметр, режимы, хук
`message_received`, права, профили исполнения/браузера, `refreshRuntimeDeps`, ранние выходы),
`tool-loop-prepare`
(начало шага цикла Tool Use: отмена/сжатие/steering/бюджет/медиа-шов), `tool-loop-call`
(вызов провайдера и стрим шага: ресурсы шага, предохранитель контекстного окна,
`provider.chatAsync` и чанки, `part.delta`/`part.updated`, usage/стоимость шага, блоки
reasoning; исход — union `ok`/`cancelled`/`interrupted`/`error`), `tool-loop-outcome`
(исход шага: прерывание/«Стоп»/сбой/лимит вывода/финал — решением, а не `break`), `tool-loop-result`
(типы `ToolCall*`, события `tool_call.*`, IPI-фильтр), `tool-loop-permission`
(deny/doom-трек/карточка подтверждения), `tool-loop-plan` (разбор аргументов, права, журнал
решений, `ask`, план вызова), `tool-loop-commit` (персист результата, режим/проект,
`fs.changed`, сверка сегмента подтверждений и авто-грант) и `tool-loop-execute` (драйвер
батча: `step.tools.*`, сегменты, `runToolBatch`, `metadata.tool_results`). Состояние хода
(43 накопителя прогона/шага: usage/стоимость, аккумуляторы шага, флаги исхода, счётчики) —
`engine/orchestrator/tool-loop/cycle-state.ts` (`ToolLoopState`/`createToolLoopState`, ADR-095 шаг
O4a): в `_processMessage` один `const st = ...`, обращения — `st.foo`. Сборка
`ToolContext` — `engine/orchestrator/tool-context.ts` (единственная точка, 86 зависимостей
явно). Ранний путь ввода (кроме системных сообщений и micro-first) —
`engine/orchestrator/command-handlers.ts` (`handleCommand`/`handleDollarSkills`/`handleScriptRun`:
`/`-команды`, `$name`-скиллы, `!name args`-скрипты + их константы/хелперы, ADR-126), а
восстановление открытых tool-вызовов (ADR-155) — `engine/orchestrator/resume-open-calls.ts`
(`repairOpenCalls`).
Правило одно: в `orchestrator.ts` остаётся класс и скелет цикла, а шаг/фаза —
модуль с явным объектом депсов, без замыканий на `this` (замыкания разрешены только в
сборщике депсов на стороне фасада).

Модель хода: `Turn` (ход) → `Step` (один вызов LLM = **одно assistant-сообщение**) → `Part`.
Контракты — `shared/types/message-stream.ts` (`PromptAcceptedResponse`, `MessageStatus`,
`TurnStatus`, payload'ы событий, `InstanceCapabilities`, `supportsMessageModel`,
`MESSAGE_MODEL_QUERY_PARAM`). Приём и наблюдение разведены: приём — HTTP, наблюдение — шина событий.

- **Приём — всегда `202`.** `POST /api/v2/sessions/:id/prompt` отвечает
  `202 {messageId, mode, position}` и **не** отдаёт `text/event-stream`
  (`server/routes/sessions.ts`); обрыв соединения клиентом ход не прерывает. `messageId` — id
  принятого сообщения (клиентский `messageId` либо выданный сервером), он же уходит в
  `message.accepted`/`message.delivered`. В гибриде проксируется **только** `202`; ответ старой
  версии сервера → мягкая деградация `202 {messageId, mode:'queue', position:null}`.
- **Ввод в дочернюю сессию саб-агента запрещён (ADR-149, решение владельца).**
  Дочерняя сессия (`parentId` + `sessionOrigin: 'subagent'`) — ребёнок агента: её ведёт цикл
  саб-агента, а человек в неё не пишет. `POST /api/v2/sessions/:id/prompt` → **403
  `SUBAGENT_INPUT_BLOCKED`** (`SUBAGENT_INPUT_BLOCKED_CODE` в `@itphx/synth-shared`); любой
  `mode` (`queue`/`steer`/`interrupt`) — тот же отказ. Порядок проверок: пустой `content` →
  `400 VALIDATION_ERROR` (валидация тела — раньше запрета по типу сессии), непустой → 403;
  отказ срабатывает **до** любой записи (ни история, ни `pendingMessages`, ни `steerInbox`
  ребёнка не меняются) и **до** гибридного форвардинга — запрет решает локальная сторона.
  Тот же запрет — в WS-кадре `send_message` (`server/app/ws-events.ts`: кадр `error` с кодом,
  проверка **до** ack'а `queued` и постановки в очередь; managed-backend дублирует проверку в
  `backend/src/app/listen.ts`) и в `POST /api/v2/queue/:sessionId/steer`
  (`server/routes/queue.ts`: 403 до снятия сообщения из очереди). Единый предикат —
  `isSubagentChildSession` (`@itphx/synth-shared`), чтобы правило не разъезжалось между
  точками ввода. **Разрешённое:** доставка указаний **родительским агентом** (тул `task`,
  `delivery: steer|queue` — идёт мимо HTTP-роута, через `sessionManager` напрямую) и
  служебные пути восстановления — `POST /:id/resume-subagent` и `POST /:id/recovery/retry`
  (202, как прежде), авто-восстановление после рестарта (`startSubagentResume`) и дренаж
  очереди ребёнка в `engine/tools/task/run-cycle.ts`. Тексты ошибок — через
  `SessionRouteMessages.subagentInputBlocked`/`QueueRouteMessages.subagentInputBlocked`
  (managed — `errors.chat.subagentInputBlocked`, ru/en).
- **Контекст терминала в промпте (ADR-132).** Необязательное поле `context` тела
  `POST /api/v2/sessions/:id/prompt` — блок вывода терминала, который клиент шлёт
  **вместе с вопросом**: контекст — служебное user-сообщение (`engine/terminal/context-message.ts`),
  доставляется **перед** вопросом (`queue` — в историю, `steer` — первым в `steerInbox`);
  `mode:'interrupt'` + контекст → 400, отказ постановки вопроса → откат контекста.
- **Новые события.** Публикация — `engine/orchestrator/turn-events.ts` (единая точка
  `turn.*`/`step.*`/`part.*` и детерминированных `partId`: `msg:text:N`, `msg:reasoning:N`,
  `callId`), очередь — `queue/processor.ts`:
  `message.accepted` (адресное, `BusEvent.recipient = userId` отправителя),
  `message.enqueued` (адресное, **только владельцу/отправителю**: адресат — отправитель сообщения,
  иначе владелец сессии `ownerId ?? userId`; владельца нет — событие **не публикуется**
  (fail-closed, снимок с текстом в общий канал утекать не должен); со **снимком** сообщения:
  `messageId`, `delivery` `queue`/`steer`, `position`, `message` — id/role/author/content/parts/
  metadata/created_at, **без `ord`**, уже обфусцирован (ADR-036); публикуется один раз на сообщение —
  при отказе постановки события нет; `enqueueUserMessage` — `delivery:'queue'`,
  `enqueueSteerMessage` — `delivery:'steer'`; только для `role: user`),
  `queue.state` (`{pendingCount, steerCount}` — **без текста и автора**),
  `message.delivered` (`{messageId, ord, role, author?, principal?, turnId?}` — `turnId`
  аддитивный: ход сообщения, где сервер его знает: вмешательство на границе шага; у цикла
  сабагента ход ребёнка = id дочерней сессии),
  `turn.started`/`turn.finished`, `step.started`/`step.finished` (usage, стоимость, `attachments`,
  `debugInfo`, `timings`), аддитивные `step.tools.started`/`step.tools.finished` (исполнение
  инструментов шага: `callIds`, один раз на шаг с вызовами — до исполнения и после записи
  `metadata.tool_results`; `turn.finished` — после), `part.delta`/`part.updated` (upsert по
  `{messageId, partId}`).
- **Синхронизация мутаций (2026-11-02).** Роуты публикуют в канал сессии: `message.deleted`
  (`{message_id}`) — `DELETE /messages/:sessionId/:messageId`, batch `action:'delete'` и возврат
  сообщений из очереди (`POST /queue/:sessionId/return`); `message.updated`
  (`{message_id, pinned?|disabled?}`) — toggle/pin/batch/retry; `session.messages.cleared`
  (`{session_id}`) — `POST /sessions/:id/clear` (+ `queue.state{0,0}`); `plan.updated` — тул
  `plan_write`; `project.updated`/`project.deleted` (`{project_id}`) — `PUT`/`DELETE /projects/:id`
  один раз в **канал проекта** `project:<id>` (ADR-162; удаление — до удаления); `fs.changed` —
  HTTP-FS (`source:'http'`). Подробности — ADR-118 §4/§7, ADR-162.
- **Удалены без dual-emit:** `stream.chunk`, `stream.usage`, `stream.done`, `stream.interrupted`,
  `message.injected`, `message.queued`. Остаются `stream.start`, `stream.cancelled`, `stream.error`,
  `stream.retry`, `stream.ended`, `queue.stalled`, `steer.dropped`, `permission.*`, `tool_call.*`,
  `child.*`. ⚠️ **Остаток:** `message.added` (финальный assistant с усечённым текстом, вставки
  вложений тулов, дочерние сессии) пока публикуется — см. «Статус в коде» ADR-118.
- **Шаг = сообщение, «финал» = смена статуса.** Сообщение шага создаётся на `step.started` со
  `status: 'streaming'`, персистится инкрементально (`engine/orchestrator/stream-persistence.ts`),
  терминальный статус ставится на `step.finished`.
- **Терминальная ошибка основной сессии — без assistant-сообщения (решение владельца 2026-11-06).**
  `handleLlmFailure` (`engine/orchestrator/errors.ts`) **не создаёт assistant-сообщение**: шаг
  закрывается событиями (`step.finished error` → `turn.finished error`), пользователю — временная
  плашка `stream.error`/`StreamErrorPanel`. Фиксируются `metadata.last_error` на user-реплике,
  расход неудавшегося вызова как aux-вызов `source: 'llm-error'` (`engine/usage-accounting.ts`:
  счётчики сессии + роллап `usage` без `messages`) — один раз, когда повтора уже не будет, и
  **durable-запись причины остановки** (ADR-150, модули `engine/stop-reason.ts`/`stop-record.ts`). Частичный ответ до
  сбоя остаётся обычным ответом (draft `abort`, `metadata.interrupted`, бейдж «Прервано»).
  **Дочерние сессии пишут ту же durable-запись** (`run-cycle.ts`), а не сообщение `role: 'error'`:
  роль `error` больше не создаётся (legacy-записи рендерятся по-старому).
- **Снимок живого шага (ADR-118 §5).** `engine/live-stream-snapshot.ts` — in-memory снимок
  стримящегося шага (текст, reasoning, части), обновляется на каждом чанке и снимается на
  `step.finished`; отдаётся в DTO сессии как `current_stream.live` (аддитивно). Нужен, чтобы
  клиент открыл сессию посреди хода и увидел всё до текущего момента без ожидания дельты
  (переключение вкладок/reload/второй клиент). Не персистится: после рестарта источник — история. Вложения ответа (ADR-115) — в
  `step.finished.attachments` (`stream.done.attachments` больше нет).
- **Финал хода = последний шаг (ADR-118 §1).** Финальное assistant-сообщение несёт текст и
  reasoning **только последнего шага** (тексты прошлых шагов — в их сообщениях, дублей нет);
  tool-вызовы и результаты — в сообщении **своего** шага (`metadata.tool_results` → DTO
  `tool_calls`), в финале их нет; `metadata.intermediate_text_blocks` для сообщений хода
  (`step.turnId` задан) **не пишется** (legacy — только старые сообщения). DTO сессии несёт
  `current_stream.turn_id` (`turn_…` — id активного хода, `null` — хода нет): по нему клиент
  восстанавливает ход после reload (`stream_id` — не id хода); поле персистится в file-store
  (`current_stream.turn_id`) и PostgreSQL (тот же JSONB-документ).
- **`ord` — монотонный порядок.** Выдаётся при материализации записи в историю
  (`storage/message-write.ts`, `nextOrd`), **не перенумеровывается**; `seq` остаётся позиционным.
  DTO (`server/serialize.ts`) несёт `ord`/`turn_id`/`step_index`/`status`.
- **Временное состояние хода в сессии** (`Session`) — персистится в документе сессии
  (файловое хранилище и PostgreSQL — один и тот же JSONB-документ), чтобы переживало
  перезапуск инстанса и перезагрузку страницы: `session.retry` (ретрай хода),
  `session.current_stream` (снимок живого шага/активный ход) и
  **`session.pendingApprovals`** (ожидания подтверждения прав, ADR-029 — список
  `SessionPendingApproval`; появляется при публикации `permission.asked`, снимается при
  ответе/таймауте/отмене хода/каскадном отказе; после рестарта инстанса живой реестр
  ожиданий пуст, а этот список — источник восстановления: `GET /:id/permissions` отдаёт
  такие ожидания с `restored: true`, а ответ на них фиксируется **durable-решением** и
  исполняется резолвером начала хода (ADR-155, аддендум B2) — подробности в разделе
  «engine/permission/*»).
- **Шина** (`events/bus.ts`): адресная доставка по `BusEvent.recipient` (подписчик с чужим
  `recipient` событие не получает; широковещание — только для гибридного моста), **глобальный**
  монотонный `eventSeq` (сквозной по всем сессионным каналам инстанса — точка догона одна на
  инстанс, иначе события «хвостовой» сессии терялись) и кольцевой журнал для догона
  (`journalSince`; 200 событий на сессию, до 100 сессий). Инстансный канал (`pipeline.run.*`)
  номера не получает и в журнал не попадает; `latestEventSeq(sessionId)` — номер последнего
  события **этой** сессии; явный `opts.eventSeq` (удалённый источник) не ломает монотонность —
  `seq = max(глобальный счётчик + 1, явный)`.
- **Heartbeat'ы живости хода** (ADR-118 §5 addendum «живость хода», `engine/turn-heartbeat.ts`):
  `tool_call.progress` (такт `TOOL_PROGRESS_INTERVAL_MS` = 20 с, пока вызов исполняется) и
  `turnheartbeat` (`TURN_HEARTBEAT_INTERVAL_MS` = 20 с, предел `TURN_HEARTBEAT_MAX_MS` = 60 мин,
  публикация **только при тишине** — `EventBus.lastPublishAt(sessionId)`) — сигналы для индикатора
  UI на легальных паузах (foreground-инструмент до 10 минут, молчащий вызов модели). В историю они
  **не** пишутся, персиста/терминальных последствий нет; таймеры гасятся в `finally` (успех,
  ошибка, отмена, сбой) и `unref`-нуты. Порог тишины в UI (120 с) при этом **не** менялся.
- **`GET /api/v2/meta`** (`server/routes/meta.ts`, **без аутентификации**; монтируется и в core, и
  в backend; в обеих сборках публичен — общий allowlist `server/app/public-routes.ts`):
  `{messageModel: 2, eventSeq: true, replay: true, version}`; аддитивное `attachments`
  (ADR-115) — эффективные лимиты вложений (`enabled`/`modalities`/лимиты; `MetaRoutesDeps.getAttachments`
  читается на каждый запрос).
- **Признаки возможностей (`features`, PROP-125).** `MetaRoutesDeps.getFeatures` — резолвер
  `{remoteMcp?: boolean; users?: boolean}`; отсутствие поля/признака = «фичи нет» (fail-closed).
  **`features.users`** — признак, что инстанс обслуживает `/api/v2/users*` (управление
  пользователями): **managed backend — всегда `true`** (маршрут смонтирован в
  `packages/backend/src/routes/users.ts`); **core standalone (чистый) — `false`** (маршрута нет,
  проксировать нечего); **core в гибриде — `true` ровно тогда, когда удалённый backend
  подключён** — в `server/app/mount-routes.ts` это `getFeatures: () => ({ users: Boolean(getClient()) })`
  (`ctx.remote.getClient()` → `connection.client`; `null`, пока нет сессии), т.е. ровно то же
  условие, при котором работает прокси `/api/v2/users` (`REMOTE_PROXY_PREFIXES` в
  `server/proxy.ts`). Клиент не догадывается о наличии эндпоинта — читает признак из `/meta`.
- **Гейт версии клиента:** WS `/ws/events` без `messageModel=2` закрывается кодом `1008`
  (`messageModel=2 required`), SSE `GET /api/v2/events` отвечает `426 UPGRADE_REQUIRED`; догон —
  `?since=`/`Last-Event-ID`, SSE-кадр несёт `id: <eventSeq>`. Сессионного SSE нет —
  канал наблюдения один (глобальный `GET /api/v2/events`, ADR-118).
- **Истечение cookie-сессии закрывает долгоживущие каналы (B1).** Cookie standalone
  `synth_session` — формат **v3** (`{v:3, kind:'local'|'server', user?, iat}`, `iat` — секунды
  epoch, `auth/local.ts`): `getCurrentUser` проверяет подпись, затем возраст `now - iat`
  против **текущего** TTL (`LocalAuthConfig.sessionMaxAgeSeconds`, живой геттер runtime-настройки)
  и отклоняет v1/v2 (однократный `warn` — после обновления нужен перелогин); `iat` из
  будущего допускается ≤ 60 с (clock skew). Managed `user_session` — серверная, но в записи
  сессии тоже есть `iat`: сокращение TTL действует и на уже созданные сессии. WS
  (`server/app/ws-events.ts`, `backend/app/listen.ts`) перепроверяет сессию на каждом входящем
  кадре (клиент шлёт `ping` раз в 30 с) **и по таймеру** (`REAUTH_INTERVAL_MS` = 60 с,
  `ws-events.ts`; параметр `reauthIntervalMs` — для тестов): проверки «на кадре» недостаточно —
  при живом потоке событий (активный ход, фоновая работа) входящих кадров нет вовсе, и `4401`
  не приходил никогда (инцидент 2026-12-07: cookie истекла, UI не разлогинило). Таймер снимается
  в `cleanup()` и `unref()`-нут; SSE (`server/app/sse-events.ts`,
  `backend/app/sse-events.ts`) — на keepalive-такте (30 с, не зависит от трафика); истекло → WS
  `close(SESSION_EXPIRED_CLOSE_CODE = 4401, 'session expired')` (`events/bus.ts`), SSE —
  `controller.close()`. Истёкший кадр **не** обрабатывается (`send_message`/`permission_reply`
  не исполняются), подписки снимаются. `1008` остаётся несовместимостью модели сообщений;
  Bearer-креды (api-key/service-key) срока не имеют и по TTL не закрываются. Флаг `Secure` у
  cookie ставится **по схеме запроса** (`c.req.url` https либо `X-Forwarded-Proto` как фоллбек —
  заголовок может только ужесточить, но не снять защиту; `http-server.ts` берёт схему из
  `socket.encrypted`); управление — `auth.cookieSecure` (env `SYNTH_COOKIE_SECURE` приоритетнее,
  резолвер `resolveCookieSecure`), `false` — осознанный opt-out с однократным `warn`. Флаг
  ставится и на выдачу, и на удаление cookie (разные ключи cookie-jar).
- **Ограничитель частоты парольного входа (`server/rate-limit.ts`).** Свой in-memory лимитер
  (фиксированное окно, инъекция часов, ленивый TTL + `unref`-таймер, fail-open на пустом ключе,
  `max <= 0` — выключен) на `POST /auth/login`: настройка `auth.loginRateLimit {max, windowSeconds}`
  (дефолт 10/мин), превышение → `429 RATE_LIMITED` + `Retry-After`. Ключ — **socket-адрес пира**
  (`c.env.incoming.socket.remoteAddress` из `server/app/http-server.ts`), `X-Forwarded-For` — только
  когда peer-адреса нет: клиент-контролируемый заголовок иначе обходил бы лимит ротацией. За
  TLS-прокси без доверенного проброса адреса все клиенты делят бакет — лимит на периметре обязателен
  (`docs/KEYCLOAK.md` §6.5).
- **Миграция данных** — `storage/migrations.ts` (`migrateMessageStreamV2`, маркер
  `message-stream-v2`, запуск из `storage/instance-meta.ts`): построчно через `updateMessage`,
  идемпотентна, старые ответы разбиваются по итерациям; PostgreSQL — миграция `029`.
- **Миграция содержимого старых ходов** (`schemaVersion` 3) — `storage/migrations.ts`
  (`planMessageStepPartsCleanup` — чистая функция плана, `migrateMessageStreamV2StepParts`,
  маркер `migrations.message-stream-v2-step-parts`): reasoning/tool_results финала старого
  вида переносятся в сообщения своих шагов (слияние по `id` вызова), удаляется
  `intermediate_text_blocks`, у видимых шагов снимается `tool_chain`; миграция касается только
  основных сессий (`parentId == null`) — **старые** записи дочерних остаются монолитными,
  новые прогоны саб-агента пишут шаговую модель (см. следующий пункт), построчно и идемпотентно.
  **Видимость шагов с карточками** (`schemaVersion` 4) — `planVisibleStepCleanup` /
  `migrateMessageStreamV2VisibleSteps`, маркер `migrations.message-stream-v2-visible-steps`:
  `tool_chain` снимается у **любого** assistant-сообщения с непустым `metadata.tool_results`
  (независимо от `turnId`/`stepIndex`; `role: 'tool'` не трогается). Отдельный маркер нужен,
  потому что предыдущая миграция на существующих инстансах уже закрыта.
- **Шаговая модель дочерней сессии (новые прогоны).** Цикл саб-агента
  (`engine/tools/task/run-cycle.ts`) на каждой итерации собирает **свой** аккумулятор
  результатов (`stepToolResults`) и после исполнения батча точечно пишет
  `metadata.tool_results` в сообщение **своего** шага ребёнка (`persistChildStepToolResults`:
  `withLock` + `updateMessage`, идемпотентно, best-effort — ошибка записи прогон не роняет) —
  по образцу `_persistStepToolResults` основной сессии (ADR-144). Форма записи та же, что у
  элемента `allSubagentToolCalls` (`name`/`args`/`id`/`result`/`started_at`/`completed_at`/
  `iteration`); ветка `plan.kind === 'doom'` по-прежнему не попадает ни в сводку, ни в шаг.
  Финальный отчёт ребёнка **не агрегат**: в нём текст и reasoning только последней итерации,
  без `tool_results` и `intermediate_text_blocks`. `result.metadata` тула `task` сводку
  сохраняет (`tool_calls`/`reasoning`/`reasoning_blocks`/`intermediate_text_blocks`/
  `subagent_usage`) — на ней живёт карточка саб-агента в родителе. Миграция/бэкфилл старых
  записей дочерних сессий **не выполняется** (решение: чинятся только новые прогоны).
- **Отмена не теряет карточки инструментов.** В ветке отмены **между шагами**
  (`phases/process-finalize.ts`, `cancelledBeforeFinal`) результаты вызовов последнего шага
  точечно пишутся в его сообщение (`persistStepToolResults` → та же
  `_persistStepToolResults`), а не только передаются в финальное сообщение (там
  `metadata.tool_results` для сообщений хода не пишется). Иначе `question`, снятый «Стопом»,
  и другие вызовы исчезали из истории.
- **Адресация мутаций — только по `id` (ADR-118 §7)** (`server/routes/messages.ts`):
  `PATCH /:sessionId/:messageId/{toggle,pin}`, `DELETE /:sessionId/:messageId`,
  `POST /:sessionId/:messageId/retry`, `GET /:sessionId/:messageId/debug` и
  `POST /:sessionId/batch {messageIds[]}`; сообщение ищется по `id` под per-session
  локом, не найдено → `404 NOT_FOUND` (в `batch` — `{messageId, success:false}`),
  фоллбека на позицию/число в истории нет.
- **Перестановка очереди и точечная выдача сообщения (ADR-118 §4).**
  `POST /api/v2/queue/:sessionId/reorder {ids}` (`server/routes/queue.ts` →
  `queue/processor.ts` `reorderPendingMessages`): состав `ids` должен **точно** совпадать с
  `pendingMessages` под per-session локом, иначе `409 QUEUE_CHANGED` (клиент перечитывает),
  невалидный список — `400 VALIDATION_ERROR`; `steerInbox` не трогается (ADR-104),
  публикуется `queue.state`. `GET /api/v2/sessions/:id/messages/:messageId`
  (`server/routes/sessions.ts`) отдаёт одно сообщение тем же `serializeMessage`/
  `redactSecrets`; нет сообщения → `404 MESSAGE_NOT_FOUND`.
- **Возврат в поле ввода и атомарный захват сообщения (аддендум ADR-118 2026-12-02).**
  `POST /api/v2/queue/:sessionId/return` (`server/routes/queue.ts`) без параметров возвращает
  **только `queued`**; in-flight (`starting` — его `stream_id` совпадает с живым
  `current_stream.stream_id`) остаётся в очереди, а адресный возврат по `?id=` по нему →
  **`409 MESSAGE_RUNNING`** (`QUEUE_ERROR_CODES.messageRunning` из `shared/types/message-stream.ts`;
  проверка дважды — до мутации и внутри неё, иначе гонка возвращала выполняющееся сообщение).
  **Возвращать нечего — no-op:** `200 {texts: [], messages: []}`, при этом `blocked`/`currentStream`/
  `retry` **не снимаются**, `queueManager.stop` не зовётся, событий и аудита нет; снятие маркеров и
  остановка процессора — только когда хода нет (нет живого стрима **и** `isRunning() === false`).
  `404` в id-режиме — свой текст (`messageNotFoundId`), не «по индексу». Захват сообщения при
  старте хода — **только** `claimPending` (`queue/processor.ts`, единственный способ начать ход из
  очереди): проверка `status.queueStopped` + наличие элемента в `pendingMessages` + запись
  `blocked`/`currentStream` — **одна мутация** под локом порта; нет захвата — хода нет (без
  `stream.start` и материализации), иначе возврат в момент старта давал «призрачный ход».
  Исключение — recovery: сообщение с `metadata.resumed: true` захватывается, даже если его уже нет
  в очереди (его снял сам recovery).
- **События мутаций очереди и аудит `scope:'queue'` (2026-12-02).** `queue.state` остаётся
  **счётчиком**; факт мутации несут аддитивные события в **канал сессии**, без текста и вложений:
  `queue.returned` (`{count, ids[], mode: 'all'|'id'}` — `ids` — id элементов очереди),
  `queue.cleared` (`{count}`), `queue.steered` (`{id}`); типы — `shared/types/bus-events.ts`
  (`EventType`), payload'ы — `shared/types/message-stream.ts`. Те же мутации пишутся в журнал
  безопасности `scope:'queue'` (опция фабрики роутов `securityAudit`; нет записи — тихий пропуск,
  ошибка журнала не ломает ответ): действия `return`/`clear`/`steer`, `source:'runtime'`,
  `before:null`, `actor` — запросивший; `after` — `{sessionId, mode, ids, count}` /
  `{sessionId, count}` / `{sessionId, id, mode}`. Ни текста сообщений, ни вложений в журнале нет.

## Гибрид (core-специфика)

- Флаги `serve`: `--connect <url>` (адрес backend), `--token <api-key>`,
  `--oidc-issuer`/`--oidc-client-id` (fallback дискавери) — `src/main.ts`.
- **LLM-шлюз — включён по умолчанию (ADR-147):** профильного дефолта больше нет,
  действует общий `enabled: true` из `defaultConfig`/схемы (для всех профилей, включая
  standalone и гибрид). Загрузка конфига — по ADR-023: env
  (`SYNTH_LLM_GATEWAY_ENABLED`) > `config.yaml` > дефолт; runtime-тумблер UI применяется
  **поверх конфига** (выше `config.yaml` и env). Явное
  отключение работает, при выключенном шлюзе `/health`/`/ready` показывают предупреждение.
  Второго прохода загрузки конфига в публичном CLI нет.
- `RemoteBackendClient` (`remote/client.ts`) — HTTP-клиент к backend;
  `RemoteEventBridge` (`remote/event-bridge.ts`) — мост SSE `/api/v2/events` →
  локальный `EventBus`.
- Идентификация: id удалённых сущностей — `remote:<uuid>`, маршрутизация по полю
  `origin`; id не смешивать (`remote/aggregate.ts`).
- **Панельные `:id`-маршруты сессии origin-aware**: для `remote:`-сессии
  core-фабрика форвардит `status`/`prompt`/`stats`/`notes*`/`references*`/
  `questions*`/`children`/`tree`/`fork`/`messages/:messageId`/`clear`/
  `resume-subagent` (и ранее — `optimization*`/`mcp`/`secrets`/`memory`/`messages`/
  `abort`/`permissions`/`summarize`/`background`) через `forwardRemoteSession`
  (`server/routes/sessions.ts`): ответы нормализуются в `remote:`, вложенные id —
  `toLocalId`. Список задач сессии (`todos*`) форвардится отдельно — своей
  фабрикой `createSessionTodoRoutes` (см. «План/ToDo/журнал/инварианты»).
  Вопросы сессии (`questions*`) вынесены под-фабрикой
  `routes/sessions-questions.ts` (`createSessionQuestionsRoutes`, ADR-095 шаг S1),
  заметки (`notes*`) — `routes/sessions-notes.ts` (`createSessionNotesRoutes`,
  шаг S2), ссылки и merge (`references*`, `messages/merge`) —
  `routes/sessions-references.ts` (`createSessionReferencesRoutes`, шаг S3;
  проверка доступа к **источнику** — `ensureSourceSessionAccess` — остаётся в
  фабрике сессий и передаётся модулю явно, инвариант 32), жизненный цикл
  (`fork`/`archive`/`unarchive`/`complete`/`pin`) — `routes/sessions-lifecycle.ts`
  (`createSessionLifecycleRoutes`, шаг S4; вместе с роутами уехали их швы
  `requireSessionManage` и `ensureSessionProjectNotArchived` — ADR-154),
  оптимизация контекста (`optimization*`) — `routes/sessions-optimization.ts`
  (`createSessionOptimizationRoutes`, шаг S5; гибрид у неё свой: `getRemoteClient`
  напрямую, а не `SessionRemoteForward`), подтверждения прав (`permissions*`) —
  `routes/sessions-permissions.ts` (`createSessionPermissionsRoutes`, шаг S6;
  ответ пользователя принимает только реестр — `ApprovalRegistry.claim`, ADR-106 Ф3;
  шаг реестра и публикации `permission.replied`/`permission.hold` уехали с роутами),
  сжатие контекста (`summarize`, `context/compact`) — `routes/sessions-compact.ts`
  (`createSessionCompactRoutes`, шаг S7; суммаризация — служебное сообщение в очередь,
  компактизация — `compactSessionContext` без хода, у обоих — шов бюджета ADR-157),
  detach/восстановление (`background`, `resume-subagent`, `recovery/retry`) —
  `routes/sessions-recovery.ts` (`createSessionRecoveryRoutes`, шаг S8; правила
  продолжания/восстановления — только в шве `sessions/continue-work.ts`),
  история сообщений (`messages`, `messages/:messageId`, `clear`) и durable-метки
  просмотра (`view`, `dismiss-error`) — `routes/sessions-messages.ts`
  (`createSessionMessagesRoutes` и `createSessionViewStateRoutes`, шаг S9; две
  под-фабрики в одном модуле — между группами стоит `POST /:id/abort`, поэтому
  два монтирования сохраняют порядок регистрации; пагинация — порт
  `getMessagesPage` ADR-148, view-state-метки — `touchUpdatedAt:false`, PROP-154),
  приём сообщения (`prompt`) — `routes/sessions-prompt.ts`
  (`createSessionPromptRoutes`, шаг S10; цепочка
  `chainMiddleware([requireAuth, scope('sessions:prompt'), ...promptMiddleware])`
  не менялась; уехали его единственные хелперы — `@user`/`@file`-разбор,
  идемпотентность по `messageId`, нормализация `attachments` и откат контекста
  терминала, `dropTerminalContextFromHistory` реэкспортируется), CRUD сессии
  (`GET /`, `POST /`, `GET/PATCH/DELETE /:id`) — `routes/sessions-list.ts`,
  `routes/sessions-create.ts`, `routes/sessions-item.ts` (сводка + удаление) и
  `routes/sessions-update.ts` (шаги S11/S14: пять монтирований **подряд**
  сохраняют прежний порядок «метод + путь»; общий контракт зависимостей группы и
  счётчики подтверждений — `routes/sessions-common.ts`, шаги `PATCH` (архив,
  проект-цель, профили, кэш контекста, журнал правил, перенос/worktree) —
  `routes/sessions-update-steps.ts`, таблицы allow-правил —
  `routes/sessions-permission-rules.ts`), сводки (`status`/`prompt`/`memory`) и
  статистика (`stats`) — `routes/sessions-summary.ts`, «Стоп» (`abort`) —
  `routes/sessions-abort.ts` (шаг S13):
  монтируются **внутрь** `createSessionRoutes` на прежних местах, шов форварда
  передаётся им явно — тип один (`SessionRemoteForward` в `routes/remote-forward.ts`).
- LLM локальных сессий в гибриде — через `RemoteProvider` →
  `POST /api/v2/llm/chat/completions` (`providers/remote.ts`); режим — `remote.llm`
  (`server` | `local` | `auto`). Токен берётся у `RemoteSession.getToken()`
  (`remote/session.ts`): access-token OIDC, по истечении — refresh **single-flight**
  (параллельные вызовы ждут один refresh; иначе гонка на token-endpoint при ротации
  refresh-token давала `invalid_grant` → `null`).
  **Offline-токен при входе:** `passwordGrant`/`startDeviceFlow` запрашивают
  `offline_access` (ROPC `openid offline_access`, device `openid profile offline_access`;
  при `invalid_scope` — повтор без offline). Иначе refresh умирает по
  `ssoSessionIdleTimeout`/`ssoSessionMaxLifespan` (на test 30 мин/10 ч) посреди
  длинного хода/саб-агента; offline-токен живёт по `offlineSession*` realm (30/60 дней).
  **Refresh с запасом 60 с** (`isTokenExpired(expiresAt, 60_000)`); если refresh упал,
  а токен ещё не истёк (сработал только запас) — возвращается текущий, шаг не валится.
  **OFFLINE ≠ AUTH:** сетевой сбой refresh пробрасывается как `RemoteError('OFFLINE')`
  (recoverable, `network_error` — `classifyLlmErrorFor`/`isLlmErrorRecoverable`), а
  `invalid_grant`/`AUTH` → `null` → `RemoteAuthExpiredError` + i18n-ключ
  `router.remote_auth_expired` («Сессия на сервере истекла — войдите в гибрид заново»),
  `error_type: 'remote_auth_expired'` (невосстановимая, без ретраев; UI показывает
  действие повторного входа); общий `auth_error` остаётся для прочих auth-ошибок
  провайдера. Текст
  `RemoteError(OFFLINE)` в сообщении об ошибке локализуется как `router.network_error`
  (`formatLlmError`).
  **issuer/clientId хранятся в `RemoteCredentials`** (аддитивно): `ensureAuthenticated`
  берёт `opts.* ?? existing.*`; при валидном access-token без обоих — fail-closed
  `RemoteError('AUTH')` (полусессия без refresh умерла бы через 5 минут), а
  `connectFromSaved` в этом случае возвращает `null` + warning, а не сессию;
  после рестарта refresh идёт по сохранённым параметрам, даже если дискавери недоступен.
  В логе различаются «нет зарегистрированного поставщика токена» (провайдер не зеркало /
  гибрид отключён) и «поставщик вернул null» (истекла сессия).
- **Проектные инструкции origin-aware.** `GET /api/v2/context/instructions` — точный путь
  в `REMOTE_PROXY_EXCLUDED_PATHS` (`server/proxy.ts`), поэтому слепой прокси
  `/api/v2/context` его не перехватывает: локальную сессию/проект резолвит локальный core
  (для сессии — каталог worktree, иначе workspace проекта), `remote:`-сущность роут
  форвардит на сервер (`toLocalId`, ответ с `remote:`-id, ошибки — `remoteErrorToHttp`;
  без клиента — 502 `REMOTE_UNAVAILABLE`). Остальной `/api/v2/context/*` (напр.
  `/context/files`) проксируется как раньше (ADR-069).
- Runtime-подключение: `connectRemote*`/`disconnectRemote` на хэндле
  `createStandaloneApp`; профили серверов — `profiles.ts` (`getProfilesPath(home)` →
  `<home>/profiles.json`; без home — XDG `~/.config/synth/profiles.json`),
  credentials — `remote/credentials.ts` (`defaultCredentialsPath(home)`); в
  `createStandaloneApp` путь задаётся опцией `profilesPath` рядом с
  `remoteCredentialsPath` (ADR-042/045/079).

## Карта модулей

- `main.ts` — CLI/точка входа (`serve`, `chat`, `connect`, `project publish|fork`, `secrets rotate`, `analytics rebuild`, `memory`, …).
- `execution/` — ADR-077 (шаги 1, 3, 7b + шаг A): порт исполнения команд, выбор реализации по
  режиму и проверка режима при старте —
  `ports/execution-port.ts`
  (`ExecutionPort`, `ExecRequest`, `ExecResult`, `ExecCommand` — union `shell`/`argv`,
  `ExecBackgroundProcess.retime?(timeoutMs)` (ADR-145, протокол исполнителя 10: `0` — снять
  таймаут, отсчёт от вызова, после завершения no-op; **нет метода** — переставлять нельзя,
  detach отклоняется `DETACH_FAILED`),
  `ExecutionError`, `isExecutionError` — **структурная** проверка типа ошибки порта: клиент
  удалённого порта создаёт ошибку через динамический `import()` (из `dist`), а core импортирует
  класс из исходников — это два разных объекта класса, и `instanceof` не срабатывает; проверка
  опирается на стабильный признак `name === 'ExecutionError'` и форму `reason`/`message`,
  `DEFAULT_MAX_OUTPUT_BYTES`; **шаг A**: `ExecRequest.requires?: string[]`,
  `ExecutionPort.probe?(bin, args?)`, `ExecutionPort.capabilitySummary?(bin)`,
  `ExecutionCapabilitySummary`, `EXECUTION_BASE_CAPABILITIES = ['git','rg','sh']`,
  причина отказа `dependency_missing`), `inline-execution-port.ts`
  (`InlineExecutionPort` — исполнение в процессе через `spawn` с `detached: true` (лидер
  собственной группы: «Стоп»/таймаут/лимит вывода гасят **группу** — `SIGTERM`, через 5 с
  `SIGKILL`; завершение — по `exit` + дренаж потоков 250 мс, а не по `close`, иначе внук,
  унаследовавший пайп, «подвешивал» вызов); `probe()` — поверх общей пробы;
  **ADR-113**: `spawnBackground?(req)` — фоновый запуск через `spawn` (не `execFile`):
  `processId` = `proc_<uuid>`, `pid`, поток `output` (`stdout`/`stderr` кусками), промис `exited`
  (`exitCode`/`signal`/`durationMs`), `stop(signal='SIGTERM')`; `timeoutMs > 0` — таймер
  (`unref`) `SIGTERM` → `SIGKILL` через 5 с; `requires`/`signal`/`maxOutputBytes` в фоне
  не применяются (проверка бинарных требований — на слое тула, отмена — через `stop()`)),
  `probe.ts` (**единственная** проба `bin --version` через порт: `ENOENT` → `false`, прочая ошибка →
  `true`, fail-open, ADR-078), `contract/`
  (контрактный suite порта — обязателен для любой реализации, как `storage/contract/`;
  общий набор проверок + блоки `describeInlineOnlyExecutionChecks`/`describeRemoteOnlyExecutionChecks`
  — разделение намеренное: у remote `cwd` обязан лежать в workspace исполнителя, у inline
  такого ограничения нет; `probe`/`requires` проверяются в общем наборе, `dependency_missing` —
  в remote-блоке; **ADR-113**: блок `describeBackgroundExecutionChecks` — фоновый запуск
  (поток вывода, `exitCode`, `stop()`, таймаут) — только там, где метод реализован;
  **фоновый запуск — в обеих реализациях** (inline и remote, ADR-077 шаг 7c): в
  remote-блоке проверяется, что `spawnBackground` **реализован** и что
  containment `cwd` действует и для фонового запуска), `remote.ts` (загрузчик удалённого порта: **динамический `import()`
  по строке-константе** `'@itphx/synth-executor/client'` + локальный интерфейс модуля +
  каст — по образцу драйвера хранилища в `storage/storage-context.ts`; чтение токена из
  файла по `execution.remote.tokenSecret` — **fail-closed**, значение токена не логируется
  и не попадает в текст ошибок; `RemoteExecutionUnavailableError` — отдельный класс;
  **инвентарь пула и маршрутизация по `requires` живут в клиенте пакета** —
  `packages/executor/src/client.ts`: карта «адрес → состав программ» по `GET /capabilities`
  всех адресов, TTL `REMOTE_CAPABILITIES_TTL_MS = 120_000` с ленивым обновлением,
  `probe()`/`capabilitySummary()` по инвентарю, маршрутизация команды в адрес с нужными
  бинарями; адрес без нужного бинаря и не ответивший адрес из маршрутизации исключаются,
  подходящего адреса нет → `dependency_missing`/`EDEPENDENCY` с текстом «в пуле: N из M»;
  **фоновый запуск в remote** (ADR-077 шаг 7c; ADR-113): `spawnBackground` — опрос состояния
  (`GET /exec/:id`, 500 мс) и журнала (`GET /exec/:id/logs`, 300 мс) исполнителя —
  стриминга на проводе нет; `stop(signal)` уходит на исполнителя телом
  `{ signal }` (`POST /exec/:id/stop`: `SIGTERM`|`SIGKILL`, иной сигнал — `400`),
  поэтому конкретный сигнал доезжает, а не подменяется дефолтом сервера;
  обёртка `RemoteExecutionPortWithExecutorMcp` пробрасывает
  метод **только если его умеет внутренний порт** (иначе «фон не поддерживается» не
  отличить от «метод есть, но падает»); исполнитель протокола < 3 (нет
  `features.background`) → `ExecutionError.code = 'EBACKGROUND'`
  (`EXECUTION_BACKGROUND_UNSUPPORTED_CODE`) → `background_unsupported` в
  `engine/processes`),
  `factory.ts` (`createExecutionPortForConfig` — выбор порта по режиму: `inline` →
  `InlineExecutionPort`, `remote` → удалённый порт; экземпляр на каждый вызов, без
  process-глобальных синглтонов), `tool-port.ts` (`resolveExecutionPort(ctx)` — шов: берёт
  порт из `ctx.extra.executionPort`, иначе inline-фоллбэк), `router.ts`
  (PROP-135: `ExecutionRouter` — выбор порта по профилю/пулу; `mode()`/`pooling()` —
  **топология исполнения инстанса** (`inline`/`remote` и `instance`/`project`/`session`/
  `null`; в `inline` пулов нет) — источник истины для сводки `get_session_info`;
  `poolProvider()` — список пулов для диагностики), `startup.ts`
  (`checkExecutionMode`/`assertExecutionModeSupported` — **async**, fail-closed при старте:
  `mode: remote` без адресов → «требуется хотя бы один адрес исполнителя»; с адресами, но
  без пакета исполнителя или без читаемого токена → «удалённый режим недоступен» с
  технической причиной). Пакет `@itphx/synth-executor` объявлен в `optionalDependencies`
  core и подключается **динамическим `import()`** (fail-closed: нет пакета/токена/адресов →
  старт прерывается, а не «молча уходит в inline» — тихий возврат означал бы, что оператор
  запросил удалённое исполнение, а получил локальное).
  **PTY (план терминалов, Ф1)** — `ports/execution-port.ts`: `PtyHandle`/`PtyOpenRequest`,
  `ExecutionPort.openPty?(req)` + признак `pty?: boolean`, код `EXECUTION_PTY_UNSUPPORTED_CODE`
  (`'EPTY'`, причина `dependency_missing` → `unavailable(dependency)`);
  `execution/pty/provider.ts` (`PtyProvider`/`PtySession`/`PtySpawnRequest`,
  `getPtyProvider`/`isPtyAvailable`, ленивый `import()` нативного
  `@homebridge/node-pty-prebuilt-multiarch` — точная версия `0.15.0`, prebuild'ы в тарболе;
  отсутствие модуля → `null`/`PtyUnavailableError`, не падение процесса),
  `execution/pty/handle.ts` (`createPtyHandle` — `id` `pty_<uuid>`, «`onExit` — один раз»,
  идемпотентный `close()`: `SIGTERM` группе (`kill(-pid)`) → 1 с → `SIGKILL`, fallback
  `handle.kill()`); `InlineExecutionPort.openPty` — оболочка `shell` → `$SHELL` → `/bin/bash`,
  окружение = `process.env` минус `NODE_CHANNEL_FD`/`ARGV0`/`BASH_ENV`/`ENV`/`BASH_XTRACEFD`/
  `ELECTRON_RUN_AS_NODE` + `TERM=xterm-256color`/`COLORTERM=truecolor` + `env` запроса, `cwd` —
  абсолютный путь к существующему каталогу (fail-closed); периметр сессии проверяет вызывающий
  (как shell-тул). Исполнитель — протокол **8** + `features.pty` + `/pty/*`
  (серверная часть и клиент `pty-client.ts` — `packages/executor/AGENTS.md`).
- `metrics/` — ADR-094: `registry.ts` (counter/gauge/histogram, лимит серий 2000,
  `synth_metrics_series_dropped_total`, `addCollector`), `renderer.ts` (text exposition 0.0.4,
  golden-тесты), `http.ts` (Hono-middleware: `method`/шаблон `route`/`status`, `in_flight`,
  `streams_active`; `/metrics` пропускается, SSE/WS вне гистограммы), `process.ts` (RSS/heap/CPU/
  event loop lag/uptime/`build_info`), `token.ts` (`SYNTH_METRICS_TOKEN` → `{dataDir}/secrets/metrics-token`;
  `getMetricsTokenStatusAsync`/`writeMetricsToken`/`removeMetricsToken`, минимум 16 символов, атомарно `0600`),
  `collectors/*` (`bus` — turns/streams/retries/cost (считаются по `turn.*`/`step.finished`, ADR-118: имена и лейблы не менялись), `llm` — `createLlmCallRecorder` для
  `GatewayProvider.onCall`, `sessions` — 15 c, `storage` — записи/деградация 60 c и `{dataDir}` 300 c,
  `events` — ingest/decisions + журнал 5 мин, `scheduler`, `webhooks`, `hybrid`, `decision`,
  `authority` — `createAuthorityMetrics`: `synth_authority_decisions_total` (ADR-106 Ф1 — решения
  Authority-слоя; лейблы только `action`/`effect`/`source`, значения приводятся к конечным наборам,
  неизвестное → `other`; id принципалов/сессий/ходов в лейблах нет), `ready`,
  `pipelines` — `createPipelineMetrics`: `synth_pipeline_*` (ADR-101 — прогоны/шаги/длительности/
  HITL-ожидания; лейблы только `status`/`source`/`kind`/`outcome`, id прогонов и узлов в лейблах нет —
  значения приводятся к конечным наборам, неизвестное → `other`; ошибка метрик не влияет на прогон),
  `executor` — `createExecutorMetricsCollector`: `synth_executor_*` (ADR-077 шаг 7d — сторона control
  plane: `synth_executor_queue_depth`/`_workers_busy`/`_wait_seconds`/`_commands_total{outcome}`; sink —
  `ExecutionMetricsSink` (`execution/ports/execution-port.ts`), который дёргает клиент удалённого порта;
  серии исполнителя (`_exec_duration_seconds`/`_inflight`/`_mcp_servers`) считает сам исполнитель в
  своём `/metrics` — `synth_executor_commands_total` есть на обеих сторонах и считает **разное**
  (доставленные вызовы vs исполненные команды), суммировать их нельзя)).
  Роуты — `server/routes/metrics.ts` (`/metrics`: 404 при disabled, 401 при токене, `no-store`),
  `server/routes/health.ts` (`/health`, `/ready`) и `server/routes/metrics-settings.ts`
  (`createMetricsSettingsRoutes`: runtime/status/token, `resolveMetricsEnabled` — env > runtime > config > default).
  Каталог метрик — `docs/OBSERVABILITY.md`.
- `server/app.ts` — `createStandaloneApp`: фасад-композиция (auth/bootstrap service-key,
  middleware, вызовы вынесенных модулей, сборка хендла). ADR-095 (шаг 4a) вынес блоки
  в `server/app/*`: `deps.ts` (сборка зависимостей), `mount-routes.ts` (весь порядок
  монтирования — порядок критичен для приоритетов роутов), `hybrid-remote.ts`
  (зеркала/`injectRemoteProvider`), `ws-events.ts` (`/ws/events`), `sse-events.ts`
  (`GET /api/v2/events`), `http-server.ts` (Node-адаптер), `static.ts` (раздача UI).
  ADR-052 (этап I): глобальный per-key rate limit service-key (`KeyRateLimiter`, fixed
  window 60 c, ключ — `keyId`) — после `requireAuth`, до роутов; `rateLimitPerMinute`
  ключа, 0/не задан — без лимита, превышение → 429 `RATE_LIMITED` (паритет с backend).
  При старте — `applyBootstrapServiceKeys` (ADR-052/O1: installer-ключи из `security.bootstrapServiceKeys`).
  **Boot-восстановление (ADR-149):** `deps.ts` применяет план `planBootRecovery` — основные сессии
  возобновляются процессором очереди, **дочерние — resume-путём саб-агента**
  (`orchestrator.startSubagentResume`, итог родителю), отказ бюджета — терминализация + запись
  причины остановки; `backgroundService.recoverOnStart()` даёт записи `orphaned`, по которым пишутся
  durable-записи `restart` в историю владельцев (`engine/background/lost-records.ts`). Бюджет —
  секция `recovery.*` (`resolveRecoveryBudget`).
- **Гейт на границе `/api/*` — fail-closed, публичные пути — allowlist (F6, аудит §6.1).**
  В `server/app.ts` вместо сплошного `app.use('/api/*', requireAuth)` висит middleware,
  который пропускает **только** пути из общего (с managed backend) allowlist
  `PUBLIC_API_V2_PATHS`/`isPublicApiV2Path` (`server/app/public-routes.ts`,
  ADR-017/ADR-018: общая логика HTTP — в core; backend — реэкспорт из core).
  Публичны `GET /api/v2/health`, `GET /api/v2/meta` (ADR-118 §8 — клиент сверяет
  модель сообщений **до логина**), `GET /api/v2/i18n/current`,
  `GET /api/v2/i18n/translations/{ru,en}`; `OPTIONS` (CORS preflight) разрешён явно.
  Строго по методу+пути (wildcard по префиксу запрещён): всё остальное под `/api/*`
  требует ключа (`401 UNAUTHORIZED`), новый роутер без guard'а анонимным **не**
  становится. Публичная заглушка `GET /api/config/themes` зарегистрирована **до**
  гейта и потому остаётся публичной. Allowlist общий для обеих сборок, поэтому
  i18n-пути из него в standalone отвечают `404` (таких роутов в core нет) — не
  `401`. Тест — `server/app.public-routes.test.ts`.
- **Лимит тяжёлых операций с сессиями.** `limits.sessionOpsPerMinute` — instance-wide, резолвер
  `resolveSessionOpsPerMinute` (env `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` > runtime
  `settings.json`/PG > `config.yaml` > `10`; `0` — без лимита) + live-состояние
  `createLiveSessionOpsPerMinute`; runtime-настройка — `/api/v2/settings/limits`
  (`createRequestLimitsSettingsRoutes`). Сам ограничитель (in-memory `createRateLimiter`, окно
  60 с, ключ — `Authorization`, 429 `RATE_LIMITED` + `Retry-After`) навешен в managed backend
  (`packages/backend/src/routes/sessions.ts`, import/import-batch/export/fork/merge); в
  standalone-core маршрутов импорта/экспорта нет, счётчиков не заводится.
- **Бюджеты стоимости и токенов (ADR-157).** Лимит расхода на **пользователя** и **проект**
  (обе оси проверяются, вердикт — максимум: `hard > soft > none`). Контракт —
  `shared/src/types/budgets.ts` (`BudgetsConfig{defaults{user?,project?}, users?, projects?}`,
  `BudgetRule{period:'day'|'month', cost{amount,currency}, tokens, mode:'soft'|'hard'|'both',
  bypassRoles}`, дефолты `day`/`both`/`BYPASS_ROLES=['ADMIN','LEAD']`, `MAX_BUDGET_RECORDS=500`),
  запись валидируется `budgetsConfigSchema`, чтение — толерантно (`normalizeBudgetsConfig`).
  Реализация — `budgets/`: `evaluator.ts` (окно UTC; источник — роллапы аналитики
  `family:'usage'`/`costByCurrency` (ADR-102) с кешем 30 с **плюс** in-memory дельта текущих
  ходов 10 мин; лимит сравнивается **только в своей валюте**; недоступные роллапы → `degraded`,
  лимит **fail-closed**), `service.ts` (субъект = владелец сессии + его роли; `admit`/`checkStep`/
  `recordStepUsage`/`describeUsage`). Швы принуждения: **hard** — общий шов доставки
  `EnqueueOptions.admission` в `queue/processor.ts` (`enqueueUserMessage`: HTTP-приём,
  WS-кадр `send_message`, cron/таймеры, фоновые доставки) **и** `claimPending` (сообщение,
  вернувшееся в очередь, лимит не обходит: остаётся в очереди + `queue.stalled`), отказ →
  `429 BUDGET_EXHAUSTED` (`details{scope, period, limit, used, currency?}`) либо WS-кадр `error`;
  **soft** — граница шага в `engine/orchestrator.ts` (уведомление модели, после финала
  `appendStopRecord` с `reason:'budget_exhausted'` + `status.queueStopped`). Bypass —
  `metadata.resumed` (recovery/retry, `resume-subagent`, boot, `turn-repair`: иначе остаются
  незакрытые `tool_call_id`, ADR-155) и роли `bypassRoles` (локальный владелец → `ADMIN`).
  Секция — **только runtime** (`SettingsRepository.getBudgets/setBudgets/clearBudgets`; в
  `config.yaml`/env её нет), HTTP — `server/routes/settings-budgets.ts` (`/settings/budgets`,
  `/settings/budgets/usage`; аудит `scope:'limits'`), метрика —
  `synth_admission_rejected_total{reason}` (`metrics/collectors/admission.ts`). Своего учёта в
  тулах/роутах не заводить — иначе лимит обходится сменой транспорта.
- `server/routes/*` — `health`, `hybrid`, `auth`, `sessions` (`GET /:id/memory` — агрегаты памяти сессии для вкладки «Память», ADR-107; `GET/PATCH /:id/optimization*` (ADR-119) + `POST /:id/optimization/check|cancel-summarization` — вкладка «Контекст», настройки читает движок на core, поэтому маршруты обязаны жить в общей фабрике (в гибриде `remote:` форвардится клиентом); `GET/PUT /:id/mcp` — MCP-скоуп сессии (backend регистрирует свою, более строгую версию раньше); `GET /:id/secrets` — карта обфускации по праву раскрытия (`resolveCanRevealSecrets`); `GET /:id/permissions` — ожидающие ответа подтверждения сессии (ADR-029; восстановление полосы подтверждения после перезагрузки страницы; источник — seam `ChatOrchestrator.listPendingApprovals` → `PermissionApprovalManager.listPending`, состояние в памяти процесса; **плюс** восстановленные после рестарта инстанса ожидания из **хранилища ожиданий** (`storage/ports/pending-approval-repository.ts`; файл `{dataDir}/pending-approvals.json`, in-memory, PostgreSQL — таблица `pending_approvals`, миграции 034/053/054) — с признаком `restored: true` и `held: true` (таймера после рестарта нет); в гибриде `remote:` форвардится клиентом); **счётчик подтверждений в DTO сессии** — поле `pending_approvals` (ADR-029; `serializeSession` c опцией `pendingApprovals`; список сессий и `GET /:id` — источник seam `ChatOrchestrator.listPendingApprovalCounts` → `PermissionApprovalManager.listPendingCounts`; считается один раз на запрос; значение — из реестра ожиданий (живые + восстановленные)); `POST /:id/permissions/:approvalId` — ответ на подтверждение; для **восстановленного** ожидания (`resolvePendingApproval → restored`) ответ фиксирует durable-решение (`allow`/`deny`) и **не** выдаёт грант в сессии (ADR-155 аддендум B2 — исполняет резолвер начала хода; `deferred`/`already_decided` → `200`, `legacy` → прежний путь гранта, `not_replayable` → `409 APPROVAL_NOT_REPLAYABLE`, `not_recorded` → `500 APPROVAL_NOT_RECORDED`), а `hold` → `200` с durable-паузой `timeoutMs:0` (обход `ApprovalRegistry.claim` — привязки к восстановленному id нет); `POST /:id/background` — detach блокирующих прогонов, ADR-111; вложенные маршруты `attachments.ts` — `POST /:id/attachments` / `GET /:id/attachments/:partId`), `messages`, `projects` (`memory` — политика памяти проекта),
  `project-transfer` (publish/fork-local + `GET /:id/publish/progress` — прогресс публикации;
  реестр `remote/transfer-progress.ts`, in-memory, ключ `userId:projectId`, TTL 10 мин),
  `project-portable`, `providers`, `models`, `agents`, `fs`, `queue`, `updates`,
  `settings`, `metrics-settings` (ADR-094: `/settings/metrics*`), `meta` (ADR-118: `GET /api/v2/meta` — возможности инстанса, без аутентификации), `dictionaries`, `mcp`, `mcp-registry` (ADR-071: HTTP-контур реестра MCP — см. §MCP), `skills`,
  `commands`, `skill-bundles`, `skill-scope`, `git`, `ssh-keys`, `events`, `identities`,
  `timers` (PROP-141, этап 5 B-2: `/api/v2/timers*` — таймеры и будильники; список
  и история срабатываний — страницами-сводками, права — по проекту таймера),
  `logs`, `audit`, `gateway-patterns`, `context-files`, `debug` (админ-контуры LLM Gateway,
  логов, файлов контекста и групп логирования — общая реализация для standalone и
  managed; детали — в следующем пункте),
  `service-keys`, `webhooks`, `oauth` (ADR-105 Ф4: `/api/v2/oauth/credentials*` — выдача,
  метаданные, refresh, отзыв, привязка к MCP-коннектору), `maintenance`, `analytics`,
  `attachments-staging` (ADR-115: `/api/v2/attachments` — staging-загрузка без сессии и раздача
  по `sha256`), `settings-attachments` (`/settings/attachments` — runtime-настройки вложений),
  `settings-ssh` (PROP-124: `/settings/ssh` — режим работы инстанса с SSH-ключами
  `tools`|`agent`; `GET/PUT/DELETE`, ответ `{mode, saved, defaults, source, envLocked,
  restartRequired:false}`, `restartRequired` **всегда `false`** — смена режима live;
  env-фиксация → 409 `CONFLICT`, невалидный режим → 400 `VALIDATION_ERROR`, аудит
  `scope:'ssh'`; core — `requireAuth`, managed — ADMIN (чтение и запись)),
  `settings-limits` (ADR-023: `/settings/limits` — `createRequestLimitsSettingsRoutes`,
  лимит тяжёлых операций с сессиями `limits.sessionOpsPerMinute`; `GET/PUT/DELETE`,
  ответ `{sessionOpsPerMinute, saved, defaults, source, envLocked, restartRequired:false}`,
  409 `CONFLICT` при env-фиксации, 400 `VALIDATION_ERROR` на `-1`/дробное, аудит
  `scope:'limits'`; core — `requireAuth`, managed — ADMIN),
  `settings-budgets` (ADR-157: `/settings/budgets` — `createBudgetSettingsRoutes`, бюджеты
  стоимости/токенов; `GET/PUT/DELETE` (полная замена секции, принимаются и `{…секция}`, и
  `{value:{…}}`) + `GET /settings/budgets/usage?userId=&projectId=`; ответ
  `{value, saved, defaults, source, envLocked:false, restartRequired:false}` — `envLocked`
  всегда `false` (env/config-секции нет), 400 `VALIDATION_ERROR` по zod-схеме, 503 на `usage`
  без сервиса бюджета, аудит `scope:'limits'`; core — `requireAuth`, managed — чтение ADMIN/LEAD,
  запись ADMIN),
  `settings-auth` (`/settings/auth` — `createAuthSettingsRoutes`, время жизни сессии
  `auth.sessionMaxAgeMinutes`; резолвер `resolveSessionMaxAge` (env
  `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime `settings.json`/PG > `config.yaml` > `1440`,
  legacy-алиас `SYNTH_SESSION_MAX_AGE` с однократным warn) + live-состояние
  `createLiveSessionMaxAge`; `GET/PUT/DELETE`, ответ `{sessionMaxAgeMinutes, saved, defaults,
  source, envLocked, restartRequired:false}`; целое `1…525600`, `0`/дробное → 400
  `VALIDATION_ERROR`, env-фиксация → 409 `ENV_LOCKED` + `fields:['sessionMaxAgeMinutes']`,
  аудит `scope:'auth'` (`update`/`reset`); применяется **к новым логинам и к уже выданным** —
  cookie-сеттеры `auth/local.ts` и managed `auth/middleware.ts` читают геттер при каждой
  выдаче, а возраст cookie/серверной сессии проверяется по `iat` против **текущего** TTL
  (B1: сокращение TTL истекает сессию сразу); core — `requireAuth`, managed — ADMIN),
  `settings-background` (ADR-145: `/settings/background` — `createBackgroundSettingsRoutes`,
  секция `background`: `enabled`/`maxSubagentsPerSession`/`maxProcessesPerSession`/
  `maxRunsPerSession`/`logMaxBytes`/`retentionDays`; `GET/PUT/DELETE`, ответ
  `{…поля, saved, defaults, source, sources, envLocked, envLockedFields,
  restartRequired:false}`; приоритет по полю env > runtime > config > default;
  env-фиксация **по полю** → 409 `ENV_LOCKED` с `fields` (ни одно поле не применяется),
  неизвестный ключ/тип/граница → 400 `VALIDATION_ERROR`, аудит `scope:'background'`;
  **live** — лимиты реестра, `logMaxBytes`, retention прунеров, `background.enabled`
  читаются на каждый запуск/тик/вызов тула; core — `requireAuth`, managed — ADMIN),
  `settings-audit` (`/settings/audit` — `createAuditSettingsRoutes`, настройки **журнала
  решений** по подтверждениям прав: `audit.permission.mode` (`decisions`|`all`) и
  `audit.permission.retentionDays`; `GET/PUT/DELETE`, ответ `{permission:{mode,
  retentionDays}, source, sources, defaults, envLocked, envLockedFields}`, приоритет по
  полю env > runtime > default (секции в `config.yaml` нет), env-фиксация **по полю** →
  409 `ENV_LOCKED` с `fields` (ни одно поле не применяется), неизвестный ключ/тип/
  граница → 400 `VALIDATION_ERROR`; после `PUT` — `refresh()` живого состояния
  (`deps.auditSettings`) и retention-прогон `securityAudit.prune()` best-effort; аудит
  правки **не пишется** (`SECURITY_AUDIT_SCOPES` не расширяется); core — `requireAuth`,
  managed — ADMIN),
  `settings-permissions` (`/settings/permissions` — `createPermissionSettingsRoutes`, правила
  подтверждений **по умолчанию** `permission.rules`: `GET/PUT/DELETE`, ответ `{rules,
  source:"runtime"|"config"|"default", defaults:{rules}, askTimeoutMs}`, приоритет runtime >
  `config.permission.rules` > пустая карта (секции в `config.yaml` нет), runtime **заменяет**
  карту целиком, `{}` — валидное «правил нет», неизвестная форма значения/ключ тела → 400
  `VALIDATION_ERROR` с перечнем ключей; после `PUT`/`DELETE` — `refresh()` живого состояния
  (`deps.permissionSettings`) и депс-хук `onRulesChange` → `orchestrator.setDefaultPermissionRules`
  (live, `restartRequired:false`); `askTimeoutMs` секцией **не управляется** (`/settings/security`);
  аудит `scope:'permission'`/`action:'update'` с before/after; core — `requireAuth`, managed —
  ADMIN),
  `processes` (ADR-111/PROP-096/097: `/api/v2/processes*` — единый реестр фоновых прогонов;
  в деградированном режиме хранилища контур **не монтируется** → 404).
- **Админ-контуры — одна реализация на standalone и managed (ADR-036/ADR-069/ADR-070).**
  Общая логика переехала из backend в core; различаются только guard'ы и тексты
  (через `opts`): core-дефолт — `requireAuth` + русские литералы, managed —
  `requireAdmin`/`requirePermission` + `t()`.
  - `server/routes/logs.ts` — `createLogsRoutes(auth, deps, opts)`: `GET /api/v2/logs/:name`
    — хвост лог-файла сервиса (`core|ui|backend`; строгий whitelist, path traversal
    невозможен; `?tail=` 1..2000, `?search=`), `GET /api/v2/logs/llm` — payload-лог LLM
    (`?sessionId&limit`; логирование выключено или файла нет → `{entries: [], total: 0}`).
    Статический `/llm` регистрируется **до** параметрического `/:name`. Deps: `logDir`
    (`resolveLogDir()` — env `SYNTH_LOG_DIR`, иначе поиск существующего `cwd/tmp` /
    `cwd/../tmp`), `payloadLogPath` (`{dataDir}/audit/llm-payloads.jsonl`). Опции:
    `readGuard` (managed — `requirePermission('ADMIN','AUDITOR')`, core — `requireAuth`),
    `missingFile` (`'not-found'` — managed; `'empty'` — standalone: файлов логов вовсе нет →
    пустой хвост, а не 404), `messages`.
  - `server/routes/audit.ts` — `createAuditRoutes`: журналы безопасности (`GET /security`)
    и egress (`GET /egress`) **и** голый аудит LLM Gateway — `GET /api/v2/audit`
    (append-only JSONL) и `POST /api/v2/audit/revealed` (фиксация раскрытия плейсхолдера
    секрета). Голые пути монтируются **только при заданном `deps.gatewayAudit`** =
    `{ auditLogPath, logger, sessionExists }` — тот же `AuditLogger`, что у оркестратора
    (в standalone пишет в `{dataDir}/audit/llm-gateway.jsonl`); без него остаются только
    `/security` и `/egress`. Guard'ы: `readGuard` (managed — ADMIN|AUDITOR, core —
    `requireAuth`), `gatewayReadGuard` (по умолчанию — `readGuard`), `revealedGuard`
    (по умолчанию — `requireAuth`: раскрытие делает пользователь сессии), `messages`.
  - `server/routes/gateway-patterns.ts` — `createGatewayPatternsRoutes(auth, store, opts)`:
    `GET/PUT/DELETE /api/v2/gateway/patterns` — regex-паттерны детекции секретов
    (ADR-036); схема «системный + override» (пользовательский список заменяет дефолтный,
    `DELETE` — сброс к встроенным). Зависимость — порт `SecretPatternRepository`
    (`deps.gatewayPatternStore`). Guard — `adminGuard` (managed — `requireAdmin`,
    core — `requireAuth`), `messages`.
- **Authority × секреты (ADR-151 фаза 5d).** `canUseSecret` спрашивает Authority последним и только как сужающий слой: цель `secret` (`instance/<имя>` / `project/<projectId>/<имя>`), действие `use`, назначение — `constraints.purposes`; `shadow` пишет решение в журнал, `enforced` даёт `authority_denied`/`authority_approval_required`; базовый `deny` политикой не отменяется, `ttlMs`/`maxCount` не учитываются.
- **SSH-ключи в vault (ADR-151 фаза 5a).** Материал ключа — в vault (`kind:'keypair'`, `ssh-<id>`, `kindSpec.publicKey`, passphrase — `refreshValue`), в записи ключа только `secretRef`; файловый/memory/PG сторы — фасад (git-операции и `ssh_key_agents` не изменились), миграция `044_ssh_key_secret_ref` + `migrateSshKeysToVault` (старт/`synth doctor --fix`), doctor-проверка `ssh-keys-vault`; legacy-записи читаются с однократным `warn`.
- **Webhooks в vault (ADR-151 фаза 5b).** Signing-секрет подписки — в vault (`kind:'token'`, `webhook-<id>`), в записи — только `secretRef` + `secretPrefix` (правила записи — один фасад `security/webhook-vault.ts`, `listSecretPlacements`/`assignSecretRef` — внутренняя операция хранилища, доменный `WebhookRepository` не менялся); миграция `migrateWebhookSecretsToVault` (старт + `synth doctor --fix`, `--purge-legacy` только после сверки с vault), doctor `webhooks-vault`.
- **Файловые инстансные секреты (ADR-151 фаза 5c).** `metrics-token`/`plugin-token`/`proxy-password`/`proxy/<name>.password` — источник истины vault, файл в `secrets/` — **материализация** (приоритет `env > vault > файл`), единый шов `security/instance-secrets.ts` + bootstrap при старте (`instance-secrets-bootstrap.ts`); раскладку каталога классифицирует чистая функция `security/secrets-inventory.ts` (только имена, без значений) — doctor `secrets-inventory`; осознанные исключения (остаются файлами): `master.key`, `api-key`, `postgres-password`, `executor-token`, `tls/**`, `oauth/<provider>.client_secret`.
- **Ключ LLM-провайдера (ADR-151 фаза 3b).** В `providers/<name>.json` ключа нет: `apiKeyRef` → vault (`kind:'token'`, `<provider>-api-key`, скоуп `instance`). Единый резолвер — `security/provider-api-key.ts` (env `SYNTH_<NAME>_API_KEY` > vault > legacy `apiKey` с `warn`), кэш `ProviderApiKeyCache` в точках сборки (`server/app/deps.ts`, `backend/src/app/deps.ts`, `server/chat.ts`); значения не возвращаются ни одним ответом (маска + `apiKeySource`), миграция — `POST /providers/migrate-keys`, doctor — `provider-plaintext-key`.
- **MCP `envSecrets` (ADR-151 фаза 3a).** `config.env` — только несекретные значения; секреты — `envSecrets: {KEY: {secretId, scope, projectId?}}` (только `stdio`), подстановка при подключении через `McpSecretSource.resolveValue`, миграция `POST /mcp/registry/migrate-env`, doctor `mcp-plaintext-env`.
  - `server/routes/secrets.ts` — `createSecretsRoutes(auth, secrets, opts)`: `/api/v2/secrets*`
    (ADR-151, шаг 2b; одна фабрика на core и managed). **Write-only**: значение идёт только на
    входе (`POST /secrets`, `POST /secrets/:id/rotate`), наружу — `VaultSecretMeta` с необратимой
    маской. Права — опциями: `canReadProject`/`canEditProject` для project-скоупа (`VIEWER`
    читает, но не мутирует), instance-скоуп — сквозные `ADMIN`/`LEAD`/`AUDITOR` на чтение и только
    `ADMIN` на запись; `POST /secrets/rotate-master-key` — только `ADMIN`. Зависимости:
    `mcpRegistry` (ссылки потребителей → `SECRET_IN_USE`), `securityAudit` (`scope:'vault'`),
    `dataDir`/`secretKey`/`env` (ротация и `status`), `storage` (storage-aware ротация через порты —
    работает и в БД-контуре; без неё — файловый путь, и в `postgres` это тихая потеря данных).
  - `server/routes/context-files.ts` — `createContextFileRoutes(auth, repo, opts)`:
    `GET/POST/DELETE /api/v2/context/files*`, `GET/POST /api/v2/context/enabled` — файлы
    контекста/промптов инстанца (ADR-069/ADR-070). Зависимость — порт
    `ContextFileRepository` (`deps.contextFiles`). Существующая `createContextRoutes`
    (инструкции проекта, ADR-069) монтируется на том же префиксе — пути не конфликтуют
    (`/instructions` против `/files*` и `/enabled`).
  - `server/routes/debug.ts` — `createDebugRoutes(auth, opts)`: `GET/POST
    /api/v2/admin/debug/config` — группы логирования (раздел «Отладка» админки).
    Guard — `adminGuard` (managed — `requireAdmin`, core — `requireAuth`), `messages`.
- **План/ToDo/журнал/инварианты (ADR-130) — доменные сервисы + HTTP-фабрики.**
  Мутации плана, списка задач, журнала и инвариантов живут в **доменных
  сервисах** (`engine/plan/service.ts`, `engine/todo/service.ts`,
  `engine/project/log-service.ts`, `engine/project/invariants-service.ts`) — их зовут
  **и** инструменты, **и** HTTP-роуты, поэтому лимиты/нормализация/версия не
  расходятся. План — под `ProjectRepository.mutate` (атомарно), ToDo — под
  `SessionManager.withLock`. События: `plan.updated` — в **канал проекта** `project:<id>`
  (`{project_id, version}`, ADR-162), `project.updated` — `kind:'log'|'invariants'` (тоже канал
  проекта), `todos.updated` — в канал сессии (`engine/plan/events.ts`,
  `engine/project/events.ts`).
  HTTP-фабрики: `server/routes/project-plan.ts` (`createProjectPlanRoutes` —
  `/api/v2/projects/:id/plan*`, версия плана как оптимистичная блокировка:
  `409 PLAN_VERSION_CONFLICT` + актуальный план в теле),
  `server/routes/project-log.ts` (`createProjectLogRoutes` —
  `/api/v2/projects/:id/log*` (постранично, новые сверху) и
  `/api/v2/projects/:id/invariants`),
  `server/routes/session-todos.ts` (`createSessionTodoRoutes` —
  `/api/v2/sessions/:id/todos*`, монтируется **внутрь** `createSessionRoutes`, чтобы
  доступ решал единый prefix-guard сессий),
  `server/routes/project-work.ts` (общие правила доступа к проекту для этих
  фабрик: чтение — право чтения, мутации — право изменения содержимого).
  Журнал **вынесен из детали проекта**: `serializeProject` — без `log`,
  портативный архив — `serializeProjectArchive` (с журналом).
  **Гибрид (ADR-042/ADR-130): форвард work-роутов.** Для `remote:`-проекта
  (`/projects/:id/plan*`, `/log*`, `/invariants`) и `remote:`-сессии
  (`/sessions/:id/todos*`) запрос **форвардится** на удалённый backend через
  `RemoteBackendClient.request`; общий шов — `server/routes/remote-forward.ts`
  (`forwardRemoteRequest`: ответ удалённой стороны возвращается как есть —
  статус + тело, `204` — пустое тело; ошибки транспорта — через
  `remoteErrorToHttp`: `OFFLINE` → 502, `UNAUTHORIZED` → 401). Проектные
  форварды — `access.forwardRemote` (`project-work.ts`: путь после
  `/api/v2/projects/:id` + query `limit`/`offset`), сессионные — локальный
  `forwardRemote` в `session-todos.ts` (префикс-guard сессий `remote:`-id
  пропускает — доступ решает удалённая сторона). **Форвард — до локальной
  проверки доступа и валидации тела**: права и валидация — на удалённой
  стороне (иначе правила миров разойдутся). Опция `getRemoteClient` в
  `ProjectWorkRoutesOptions`/`SessionTodoRoutesDeps`; в core она передаётся
  (`() => getClient()`), в managed backend — **нет** (удалённых проектов там
  не бывает).
- `maintenance/*` — ADR-091/ADR-092: обслуживание инстанса. `service.ts` — сервисный слой
  admin-API/UI (список/создание бэкапов, отложенное восстановление
  `scheduleRestore`/`getPendingRestore`/`cancelPendingRestore`, сводный статус; запросы —
  `{dataDir}/maintenance/`), `backup.ts`/`restore.ts` (архив/снятие), `doctor.ts` (`synth doctor`),
  `tool-pairs.ts` (ADR-155 п. 9 — проверка `tool-pairs`: `analyzeToolPairs` — чистая функция разбора
  пар `assistant(tool_calls)` ↔ `tool` (хвостовые разрывы → `warn`, разрывы посреди истории → `fail`),
  `inspectToolPairs` — проверка с бюджетом 500 сессий / 2000 сообщений на сессию,
  `createSessionRepositoryHistorySource` — адаптер «порт сессий → источник истории»; файлы в обход
  порта не читаются), проверка `agent-model-prefix` в `doctor.ts` — в `AgentDefinition.model`
  остался **id каталога** (`<provider>/<model>`): префикс опознан как имя провайдера каталога и не
  совпадает с `provider` агента (иначе `normalizeAgentModel` снимает его при чтении) → `warn` с id
  агентов и подсказкой «уточните провайдера или пересохраните агента»; автофикса нет — выбор
  провайдера за человеком, записи читаются через порты `agents`/`providers` (нет портов — `skipped`),
  `update.ts` (`synth update` — проверка/обновление/**откат** по каналам ADR-133: `--check`,
  `--channel auto|stable|beta`, `--registry <url>`, `--to <точная версия из реестра канала>`; аудит
  `update.checked`/`update.applied`/`rollback.applied`/`update.failed`), `self-update.ts`
  (admission-гейт self-update и user-level npm prefix `npm prefix -g` внутри `$HOME`),
  `startup.ts` (`applyPendingRestore` —
  офлайн-восстановление при старте, `applyStartupMigrations` — авто-миграции со страховочной копией),
  `audit.ts` (`recordMaintenanceAudit` — best-effort запись аудит-событий обслуживания
  `backup`/`restore`/`migrate`/`update`/`rollback`/`uninstall`, ADR-092; порт
  `MaintenanceAuditRepository`). HTTP-фабрика — `server/routes/maintenance.ts`
  (`createMaintenanceRoutes`).
- **Обновления (ADR-133).** `update-checker.ts` — каналы (`auto` по `-beta.`, `stable`/`beta`),
  реестры (`stableRegistry` npmjs / `betaRegistry` Gitea — чтение без токена), prerelease-aware
  `compareVersions` (**semver.org §11**: числовые идентификаторы как числа, числовой ниже alphanumeric,
  большее число идентификаторов новее, build-метаданные не влияют), кэш по каналам
  `{dataDir}/update-check.json` (успех `intervalHours`, ошибка 1 ч), `force` для явной проверки;
  `readLastUpdateCheck()` **пересчитывает при чтении** (`recomputeHasUpdate`: `currentVersion =
  SYNTH_VERSION`, `hasUpdate = compareVersions(latestVersion, SYNTH_VERSION) > 0`, при `error` —
  `false`; `checkedAt`/`stale`/`channel`/`latestVersion`/`prerelease` — факты проверки, не подменяются),
  а успешная установка точечно правит кэш — `markUpdateApplied(dataDir, {channel, version})`
  (`currentVersion = latestVersion = version`, `hasUpdate: false`, `_ts`/`checkedAt` не сдвигаются,
  другие каналы не трогаются, нет записи — no-op); `update-scheduler.ts` — фоновая проверка (`check` off
  по умолчанию; первый тик 30 с, затем интервал; тумблер runtime перечитывается на каждом тике, таймеры
  живут, пока передан порт настроек); `server/routes/updates.ts` — `/api/v2/updates/check|apply`
  (`readGuard`/`writeGuard`, по умолчанию `requireAuth`; managed — ADMIN), SSE-установка и
  admission-гейт `maintenance/self-update.ts`; установка — **фоновая операция**:
  `maintenance/apply-service.ts` (`UpdateApplyService`, экземпляр per-app) владеет дочерним npm и
  состоянием (`idle|running|done|error|cancelled`, лог `lines`), обрыв SSE её не отменяет (отмена —
  `POST /apply/cancel`, догон — `GET /apply/stream`, **подписка ≠ запуск**; `POST /apply` при
  `running` тоже отдаёт поток-догон, но запуском остаётся только он), аудит
  `update.applied`/`update.failed`, `markUpdateApplied` и рестарт — по завершении npm независимо от
  подписчиков (отметка кэша — до запроса рестарта, её сбой только `warn`);
  **лог установки формирует сервер — единственный источник истины**: `start()` кладёт в `lines`
  шапку (сообщение операции + `$ argv npm`) **синхронно** с `running` — до `await detectNpmVersion()`,
  иначе подписчик в этом окне получал `lines: []` (O2); версию npm вписывает в готовую шапку
  `withNpmVersion()` под guard `runId` (строку шапки, а не весь массив — накопленный вывод не теряется;
  вытесненную лимитом шапку не восстанавливает) (`updateApplyMessage`/`applyHeaderLines`/`withNpmVersion`
  в том же файле), поэтому шапка есть и в `GET /apply/status`, и в кадре `snapshot`,
  а клиент её **не реконструирует** из `start` (иначе пустой на старте `snapshot` стирал шапку и
  лог оставался пустым — баг владельца); шапка — обычная часть `lines`, под лимиты попадает и она
  (при переполнении уходит первой);
  **догон отдаёт накопленный хвост одним кадром `{type:'snapshot', lines}`** сразу после `start`
  (заменяет лог клиента целиком; накопленное больше не повторяется `progress`-кадрами — потеря кадра
  оставляла у клиента пустой лог); обрыв записи в поток (`openApplyStream`, приёмник `write` бросил)
  снимает слушателя, а не оставляет его в сервисе; возвращаемое закрытие **идемпотентно целиком** —
  отписка и `sink.close()` выполняются ровно один раз (флаг `sinkClosed`), повторные вызовы (финальный
  кадр → `cancel()` потока → поздний `stop()`) ничего не делают;
  `server/routes/settings-updates.ts` —
  `/api/v2/settings/updates` (runtime-тумблер `check`, `source`/`envLocked`, приоритет env > runtime >
  config > default). CLI `synth service` — `cli/service-commands.ts` (см. ниже, ADR-134).
- `analytics/*` — ADR-102: аналитика и отчётность инстанса. `recorder.ts` — `AnalyticsRecorder`
  (best-effort инкремент бакетов `usage`/`activity`/`decision` через порт `AnalyticsRollupRepository`,
  ошибки порта не пробрасываются), `hooks.ts` — `attachAnalyticsActivityHooks` (жизненный цикл
  сессии/инструментов/саб-агентов → `activity`), `prune.ts` — `startAnalyticsRollupPruner`
  (retention по `analytics.retentionDays`, старт + каждые 6 ч), `service.ts` — `AnalyticsService`
  (период/`groupBy`, чтение роллапов, дериваты), `derive.ts` — `deriveMeasures`
  (`total_tokens`/`cache_hit_rate`/`reasoning_ratio`/`output_tps`), `export.ts` — `toCsv`/`toJson`
  (CSV RFC 4180 + BOM + `TOTAL`), `rebuild.ts`/`rebuild-command.ts` — идемпотентный бэкфилл
  `synth analytics rebuild` (`--from`/`--dry-run`/`--yes`; `decision` не пересобирается, `prompt` —
  проекция на чтении). HTTP-фабрика — `server/routes/analytics.ts` (`createAnalyticsRoutes`).
  **Расход: сообщение = свой вызов, сумма по сообщениям = ход** (ADR-118 сделал шаг отдельным
  вызовом LLM, паритет с opencode). `usage` каждого assistant-сообщения — расход **ровно своего**
  вызова провайдера (у финального — последнего, не сумма); сумма usage сообщений хода = расход
  хода. В оркестраторе копится `turnUsage` (`engine/orchestrator/usage.ts: addTokenUsage` — по
  одному разу на итерацию, `iterationUsage`, а не по чанкам); он пишется в счётчики сессии
  (`Session.inputTokens`/…) и в роллап `usage` (одна запись на ход: `requests=1`/`messages=1`),
  а `usage` сообщения — в историю и `metadata.cost_*` (стоимость **своего** usage). **Инвариант:
  сумма usage assistant-сообщений + aux-вызовы = счётчики сессии.** Aux-вызовы (title, QA
  self-check, fork-summary, derive вложений, отклонённые вызовы micro/decision, неудавшийся
  LLM-вызов основной сессии `llm-error`) идут через
  `engine/usage-accounting.ts` (`recordAuxUsage`: счётчики сессии + роллап `requests=1` **без**
  `messages`; best-effort; `messages:1` — для микро-ответа, `model=micro:<taskClass>`). `TokenUsage.cost` (стоимость от провайдера) приоритетнее каталога
  (`providers/usage.ts: parseUsageCost`/`computeUsageCost`; `0` достоверен, breakdown — нули,
  разные валюты не складываются); **семантика `usage.prompt_tokens` у провайдеров разная** и
  нормализуется единым швом `providers/usage.ts: normalizePromptUsage` (общий для
  `OpenAIProvider._parseUsage` и `RemoteProvider._parseUsage`): OpenAI-совместимые шлюзы кладут
  кэш **внутрь** входа, cloud.ru Foundation Models отдаёт `prompt_tokens` **без** кэша
  (`{prompt_tokens: 50, cached_tokens: 7168}`) — при `compatibility.cacheTokensInPrompt: false`
  вход = `prompt_tokens + cached_tokens`, а без флага семантика определяется авто-детектом
  (`cached_tokens > prompt_tokens` возможно только при «входе без кэша»). Клампы шва:
  `cache_read <= input` (иначе hit-rate > 100%, `computeCacheHitRate` дополнительно ограничен 0..1)
  и `total >= input + output` (провайдер мог занизить итог); стоимость хода копится **по шагам их моделями**
  (`turnCostByCurrency`/`turnCostBreakdown`), поэтому смена модели между шагами не искажает
  аналитику. `metadata.step_duration_ms` — длительность своего вызова (TPS), `metadata.duration_ms`
  — хода (аналитика/`computeSessionStats`). `finalUsage` (расход последнего вызова) — оценка
  (`estimateUsage`), калибровка chars-per-token и событие `step.finished` (там расход **своего**
  шага; сумма по шагам = расход хода, метрики Prometheus не меняются). Бакеты сабагентов
  (`metadata.subagents`) считаются отдельно; при смене модели внутри прогона parent-аналитика
  группирует по `subagent_model` (известное ограничение). `analytics/rebuild.ts` агрегирует usage
  **по ходу** (`turn_id` → `metadata.stream_id` → id сообщения), `interrupted`-сообщение — отдельная
  запись (parity с live), включает usage скрытых `tool_chain`-шагов (иначе недосчёт); activity по
  `tool_chain` по-прежнему не считается. Старая история **не мигрируется** (у старых ходов usage
  финала = сумма, шаги без usage).
- `server/restart.ts` — ADR-092 п. 7: graceful restart инстанса. `configureRestart` (вызов на старте
  процесса — `main.ts`/backend `main.ts`), `resolveRestartMode` (`--restart-mode` > `SYNTH_RESTART_MODE`;
  неизвестное → `disabled` + warn), `getRestartStatus` (`supported`/`mode`/`reason`/`startedAt`/`version`),
  `requestRestart` (идемпотентный `rst_<uuid>`, аудит через `beforeRequest`, `setTimeout` → `process.exit(75)`;
  `RESTART_EXIT_CODE = 75`), `getProcessStartedAt` (тот же `startedAt` в `/health`). Роуты —
  `GET/POST /api/v2/maintenance/restart` (`server/routes/maintenance.ts`); переинициализацию
  процесс-глобальных singleton'ов не делать — только выход.
- `server/service-scope.ts` — ADR-052 (этап I): enforcement service-key — `requireScope(...)`
  (scope-гейт рядом с `requirePermission`; для интерактивных кред — no-op), `requireScopeOrAdminRole(...)`
  (тот же гейт, но service-key проходит и по **роли ADMIN** среди выданных ролей — зонтичный
  `automation:install` не отбирает прежние права ключа с ролью ADMIN; интерактив — no-op),
  `checkServiceProjectProjection`/
  `isProjectAllowed` (проектная проекция `allowedProjects`; это **не** RBAC), `getServiceCredential`
  (`serviceKey` из контекста), типы `ScopeGuardFactory`/`ServiceProjectProjectionGuard`. Прежние имена
  `checkProjectAccess`/`ProjectGuard` оставлены `@deprecated`-алиасами — в коде и доках использовать новые.
- `server/session-access-guard.ts` — инвариант авторизации сессий (ADR-089): единый prefix-guard
  `createSessionAccessGuard` (`app.use('/:id', requireAuth, guard)` + `/:id/*`, до регистрации маршрутов —
  покрывает и будущие), `createSessionAccessPredicate` (владелец → роль → участие в проекте), `accessKindOf`
  (вид `read`/`write` из HTTP-метода). Один факт нарушения → один код (`403`), нет сессии → `404`;
  read/write-разграничение ролей проекта живёт в ОДНОЙ точке, а не в обработчиках. Матрица —
  `packages/backend/src/routes/session-idor-matrix.test.ts`.
- `server/session-export-guard.ts` — ADR-036 (security-фикс 0.11.3): route-level guard экспорта
  сессии `createSessionExportGuard` — резолвит сессию, решает привилегию карты обфускации
  (полный экспорт — владелец|`ADMIN`|`AUDITOR`; остальным читателям — очищенный) и кладёт решение в
  контекст Hono (`SESSION_EXPORT_CONTEXT_KEY`, чтение — `getSessionExportDecision`); `isSessionExportPath` —
  признак маршрута экспорта (роль аудита — читатель сессии именно там). Доступ (403/404) решает
  prefix-guard, в обработчике проверок доступа нет (инвариант 16).
- `server/session-visibility.ts` — ADR-089: `isSessionVisible` (+ `SessionOwnerCtx`) —
  единое правило видимости сессии в списке (elevated/владелец/ownerless/проект-участие).
- `server/routes/identities.ts` — `createIdentityRoutes` (ADR-089): идентичности текущего
  пользователя (`GET /api/v2/me/identities` → `{identities: ExternalIdentity[]}`;
  `DELETE /api/v2/me/identities/:provider/:externalId` — отвязка только своих, 404 если нет;
  `POST /api/v2/me/identities/claim` `{code}` → 201 `{identity}` — подтверждение владения
  идентичностью по **одноразовому** коду, привязка с `linkedBy` = id профиля).
  `resolveProfileId` возвращает **id профиля** (`ProfileData.id`), НЕ OIDC `sub`/
  username (core-дефолт — профиль `local`, backend — профиль по `username`),
  `messages` для i18n, `claimStore`
  (`IdentityClaimStore`; без него роут claim не монтируется). Прямой линковки произвольного
  чужого id нет — только claim-flow. Ошибки: 400 `VALIDATION_ERROR` (пустой код),
  401 `UNAUTHORIZED` (профиль не определён — пустой id),
  404 `NOT_FOUND` (неизвестен/истёк/использован), 409 `CONFLICT` (занят другим профилем);
  `provider`/`externalId` берутся из серверной записи claim, не из тела.
- `server/routes/events.ts` — `createEventRoutes` (ADR-089): приём `POST /` (API-ключ привязки —
  `resolveApiKeySecret`/`touchApiKey`; иначе fallback `ingestGuard`; `ingestPreGuard` — rate limit
  до выбора способа аутентификации; per-key rate limit `KeyRateLimiter` — `rateLimitPerMinute` либо
  `getKeyRateLimitPerMinute()`; `isEnabled()` — мастер-выключатель → 503) и CRUD bindings/routes/keys
  (`writeGuard`/`keyReadGuard`; core-дефолты — `requireAuth`, backend передаёт RBAC). Ключи: `GET/POST`
  списка/создания, `PATCH` метаданных, `POST .../revoke` (мягкий отзыв), `DELETE`; `label` обязательна
  и уникальна глобально (дубль → 409 `CONFLICT`). ADR-052: scope-гейты на роутах
  (`events:ingest`, `events:watch`, `bindings:read|write`, `keys:read|write`, `routes:read|write`)
  и проектная проекция через `scopeGuard`/`serviceProjectProjection` (core-дефолты — `requireScope`/`checkServiceProjectProjection`).
  Запись правил маршрутизации — `SERVICE_SCOPE_SETS.routesWrite` (`routes:write` **или**
  `automation:install` — достаточно любого из двух).
- `server/routes/service-keys.ts` — `createServiceKeyRoutes` (ADR-052 этап I): CRUD service-key
  инстанса (`GET/POST /api/v2/service-keys`, `GET /scopes` — каталог scope'ов/семейств/ролей из shared,
  `GET/PATCH/DELETE /:id`, `POST /:id/revoke`),
  store `ServiceApiKeyStore`; `opts.writeGuard`/`readGuard` (core — `requireAuth`, managed — ADMIN),
  `messages` (i18n), `resolveUserId` (creator). Секрет — единожды в ответе `POST`.
  `storage/service-api-key-store.ts` — `ServiceApiKeyStore` (`{dataDir}/service-keys.json`):
  sha256 at-rest, `resolveBySecret` (revoked/expired → `null`), `revoke`/`touch`,
  `ServiceApiKeyConflictError`; `ServiceKeyCredential` — контекст enforcement.
- `server/routes/webhooks.ts` — `createWebhookRoutes` (ADR-052 этап II): CRUD подписок
  исходящих webhooks (`GET/POST /api/v2/webhooks`, `GET/PATCH/DELETE /:id`,
  `POST /:id/regenerate|revoke|test`, `GET /:id/deliveries`), store `WebhookStore`
  + журнал `WebhookDeliveryStore` + движок `WebhookService` (тест-доставка);
  `opts.writeGuard`/`readGuard` (core — `requireAuth`, managed — ADMIN), `messages`,
  `isEnabled` (мастер `webhooks.enabled`: `false` → 503 на мутации/тест),
  `allowPrivateTargets`; URL валидируется SSRF-политикой (`evaluateWebhookTarget`),
  секрет — единожды в `POST /`/`regenerate`.
- `engine/webhooks/*` — ADR-052 этап II: `WebhookService`
  (подписка на `eventBus.subscribeAll`, фильтр `matchWebhookEvent`, HMAC-подпись,
  retry/backoff с джиттером и таймаутом, дедуп по (подписка+событие), журнал доставок;
  `computeBackoffMs`), `signature.ts` (`buildSignatureHeader`/`verifyWebhookSignature`,
  `X-Synth-Signature: t=…,v1=…`, окно 300 c), `network.ts` (`evaluateWebhookTarget` —
  SSRF-политика над `engine/mcp/network-policy.ts`, https + запрет private/loopback),
  `prune.ts` (`startWebhookDeliveryPruner` — retention журнала доставок, раз в 6 ч).
- `engine/oauth/*` — ADR-105 Ф2: OAuth-клиент и сервис слоя внешних доступов.
  `types.ts` (описание провайдера — **данные**: authorize/token/revoke URL, `client_id`,
  scope'ы; `OAuthError` с машинным кодом), `pkce.ts` (PKCE S256 по RFC 7636,
  `buildAuthorizationUrl`), `client-secret.ts` (`client_secret` — только env
  `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или файл
  `{dataDir}/secrets/oauth/<provider>.client_secret`, `0600`; в конфиге его нет и
  в логах он не появляется), `client.ts` (`OAuthClient`: обмен кода RFC 6749 §4.1.3,
  refresh §6, revoke RFC 7009 — best-effort; сеть — **только** `egressFetch`,
  ADR-099), `service.ts` (`OAuthCredentialService` — обмен кода + запись доступа,
  refresh, отзыв; единственный путь записи — порт `ExternalCredentialRepository`,
  прямой записи в `{dataDir}` нет). Гонка refresh: **один** сетевой вызов при
  параллельном refresh (single-flight) + **CAS по `refreshEnc`** (кто первый
  обновил — тот и записал); `invalid_grant` → доступ в `status:'error'` через порт.
  Device Flow не дублируется — обобщён `remote/device-flow.ts` (`postFormDetailed`:
  HTTP-статус + тело, инъекция транспорта для тестов). ADR-105 Ф3: `registry.ts`
  (реестр описаний OAuth-провайдеров инстанца — источник каталога `oauth.providers`
  в конфиге; описание — **данные**, кода провайдера в ядре нет; из описания строится
  клиент для refresh), `credential-binding.ts` (правило права привязки доступа к
  коннектору), `server/credential-bind-guard.ts` (guard привязки на границе —
  инвариант 16). ADR-105 Ф4: `pending-flows.ts` (незавершённые выдачи PKCE/device —
  `state`, код верификатора, срок), `bind-connector.ts` (привязка доступа к записи
  реестра MCP), `audit.ts` (единая точка записи операций в журнал, best-effort);
  HTTP-контур — `server/routes/oauth.ts` (`createOAuthRoutes`, общий для core и
  backend; секрет наружу не отдаётся — только `ExternalCredentialMeta`; право
  распоряжаться доступом — на границе, инвариант 16); журнал операций — порт
  `CredentialAuditRepository` (`storage/ports/credential-audit-repository.ts`:
  append-only, `SECURITY_AUDIT_SCOPES` в `shared` **не расширяется**; файл
  `{dataDir}/audit/credentials.jsonl`, PG — миграция `014`; журнал **не** публичный
  API — эндпоинта чтения нет); ротация мастер-ключа — `security/rotate.ts`
  (`ExternalCredentialStore.rotateMasterKey`: preflight → перешифровка → `master.key`,
  `--dry-run`); остаток Ф4 — только UI «Доступы».
- `engine/mcp/credential-auth.ts` — ADR-105 Ф3: источник access-токена для
  MCP-транспорта (`McpCredentialSource`: `getAccessToken`/`refreshAccessToken`;
  реализация поверх порта — `reveal()`, наружу токен не отдаётся) и
  `createCredentialFetch` — добавляет `Authorization: Bearer <token>` в **каждый**
  HTTP-запрос коннектора с `auth: { kind: 'credential' }` и обновляет токен по
  `401` (refresh — **ровно один** на запрос; повторный `401` возвращается как есть).
  Ошибки — `McpCredentialError` (`not_found`/`revoked`/`reauthorization_required`/
  `no_refresh`/`unavailable`); значение токена в текстах ошибок не появляется.
- `server/chat.ts`, `server/proxy.ts`, `server/serialize.ts`,
  `server/connection-watcher.ts` — одиночный чат, проксирование remote, сериализация,
  watcher подключения. Проксирование — `REMOTE_PROXY_PREFIXES` (простые префиксы) +
  `REMOTE_PROXY_PATTERNS` (regex: nested `/api/v2/agents/:id/ssh-keys`; прочие
  подпути `/agents` — локальны). `server/serialize.ts` отдаёт в `status` сессии
  `cancel_requested`/`cancel_requested_at` (ADR-005); `server/routes/sessions.ts` —
  `POST /:id/abort` (надёжный «Стоп»: персистентный флаг + graceful `orchestrator.cancel`
  + `QueueProcessorManager.requestStop`; без процессора флаг снимается; **только активный ход** —
  фоновые процессы/фоновые (detached/background) саб-агенты продолжают работу и останавливаются
  отдельно (`POST /processes/:id/stop`, «Стоп» дочерней сессии); решение 2026-10-31, взамен
  2026-10-28; `BackgroundRunService.stopBySession` из роута не вызывается — метод оставлен
  публичным API сервиса).
  Там же `POST /:id/permissions/:approvalId` — **HTTP-ответ на подтверждение**
  (`permission.asked`) для SSE/не-WS клиентов: то же решение, что у WS-кадра
  `permission_reply` (при подключённом реестре — `ApprovalRegistry.claim`,
  403 `APPROVAL_DENIED` с `details.reason`), `hold` публикует `permission.hold`;
  опция `resolvePermissionResponder` задаёт аутентифицированного принципала
  (core — локальный пользователь с ролью `ADMIN`). Ожидание подтверждения
  снимается «Стопом»: `PermissionApprovalManager.waitForDecision(..., signal)`
  (ADR-005) резолвится `{approved:false, cancelled:true}` без публикации
  `permission.asked`, причина в результате тула — ключ `permission.ask_cancelled`.
- `server/routes/fs.ts` — единственная FS-фабрика (core + backend, ADR-075). `GET /raw` —
  предпросмотр файла: inline **только** для `INLINE_PREVIEW_KINDS` (`image`/`video`/`audio`/`pdf`,
  MIME — `fileMime`), иначе `application/octet-stream` + `Content-Disposition: attachment` (HTML —
  никогда inline: XSS), SVG — CSP `default-src 'none'; style-src 'unsafe-inline'; sandbox`;
  `Range`/`206` + `Content-Range`, `If-None-Match`/`304`, `Accept-Ranges`, `ETag` (size+mtime),
  `Last-Modified`; поток `createReadStream` + `Readable.toWeb`; cap `storage.maxPreviewBytes`
  (`413 FILE_TOO_LARGE`, `details.reason='preview_size'`). `maxPreviewBytes` приходит из
  `resolveMaxPreviewBytes` в обе сборки (`server/app/mount-routes.ts`, backend
  `app/mount-routes.ts`/`lib/app-config.ts`).
- `server/fs-workspace.ts` — резолв workspace проекта для FS-роутов
  (`resolveProjectWorkspace`, ADR-075) и детект бинарных файлов (`isTextFile`).
- `engine/attachments/*` — ADR-115: вложения сообщений (сервис, MIME, приватность, GC,
  материализация, обработка aux-моделью, потоковая/chunked-загрузка `uploads.ts`,
  миниатюры `thumbnails.ts`, сжатие `compress.ts`). Доставка медиа в запрос — три модуля:
  `media-refs.ts` (ссылки на маппинге, `LLMMessage.mediaRefs`), `prepare.ts` (единственный шов
  `prepareRequestMessages` перед вызовом провайдера) и `hydrate.ts` (`hydrateMediaRefs` — ссылки →
  байты); гейт — `provider-call-census.test.ts`. Устройство и правила — §«Вложения (ADR-115)» ниже.
- `engine/media/runner.ts` — единственный путь запуска `ffmpeg` (inline `spawn` / remote через
  `ExecutionPort.execute` с `requires: ['ffmpeg']`); типизированные исходы, каталог
  `{workspacesRoot}/.synth-media` в `finally`.
- `engine/media/pruner.ts` — `startMediaTempPruner`: уборка временных каталогов медиа-раннера
  `{workspacesRoot}/.synth-media/*` (после жёсткого kill раннер не успевает убрать каталог —
  `finally` не выполняется): TTL `MEDIA_TEMP_TTL_MS` = 1 ч, интервал 6 ч, `unref`, best-effort
  (ошибка одной записи не мешает остальным), каталог **не создаётся**; вызывается при старте
  (core `server/app/deps.ts`, backend `app/deps.ts`), останавливается на graceful shutdown
  (`stopMediaTempPruner`).
- `engine/orchestrator.ts` — `ChatOrchestrator` (цикл LLM + Tool Use); опциональная зависимость `isCancelRequested` (персистентный флаг сессии) останавливает многоитерационный Tool Use (верх `while (toolIteration < maxIterations)`), когда живой cancelToken недоступен. ADR-095 (шаг 6a): самостоятельные методы вынесены в `engine/orchestrator/*` (`usage`, `fs-change`, `errors`, `persistence`, `routing`, `prompt-info`, `commands`, `debug`, `summarization`) — класс делегирует через тонкие обёртки/`*Deps()`-геттеры; (шаг 6b-1): из `_processMessage` вынесены фазы `engine/orchestrator/phases/*` — `process-early.ts` (системные сообщения, `/`-команды, micro-first; микро-слой больше **не ставит** плашку `Dialog — <id8>` (прежний i18n-ключ `session.dialog_title` удалён) — она блокировала нормальное имя; имя сессии теперь даёт авто-тайтл), `process-setup.ts` (подготовка запроса: провайдер → MCP → state → Composer → тулы; после неё — ранний триггер авто-имени `_maybeAutoTitle`), `process-finalize.ts` (эпилог: отмена/фоллбеки/quality-check+escalation/персист шага/`turn.finished`, ADR-118 — авто-тайтла здесь больше нет); в `_processMessage` остались пролог-скаляры, тело цикла Tool Use и его обработчики. Сборка промпта (ADR-070): `getPromptInfo(session)` → `PromptDiagnostics` (manifest + `history` + `promptState` активного агента + `lastPromptMeta` + `toolsDetail`), `_buildPromptHistoryInfo` зеркалит `_sessionMessagesToLlm`; state-сообщения (`syncStateMessages`) превращаются в синтетические user-сообщения `<system-state>`; `promptStates[agentKey]` читается/пишется по generation, `_cachePolicy` (`llm.cache`) уезжает в `SystemPromptPayload`; `_filterToolsByMode` удалён — список тулов постоянен.
  **Финальный шаг по лимиту шагов (`AgentDefinition.maxSteps`) — механика opencode**
  (`engine/llm/max-steps.ts`, общий модуль с циклом саб-агента): лимит не обрывает ход
  отдельным вызовом «без инструментов», а добавляет ещё один обычный шаг того же цикла —
  инструменты **остаются в запросе** (у провайдера сохраняется кэшированный префикс),
  вызов запрещён `toolChoice: 'none'`, инструкция «отвечай только текстом» вставляется
  **assistant-сообщением** (в историю не пишется).
  **Нумерация шагов — off-by-one opencode (`0159927f`):** `stepLimitStep = iteration + 1 >= maxSteps`
  (`orchestrator.ts` и `run-cycle.ts`), то есть `maxSteps: N` даёт **N−1 рабочих шагов + шаг-лимит**,
  а `maxSteps: 1` — сразу только шаг-лимит (tool-вызовов в ходе нет; в тестах лимит считается
  именно так). Иначе трактовка «N рабочих шагов, потом отчёт» — ошибка.
  **«Непослушный» tool call на шаге-лимите — паритет с opencode.** Провайдер вернул `tool_calls`
  несмотря на `toolChoice: 'none'` — вызовы **не исполняются, но и не выбрасываются молча**:
  `assistant(tool_calls)` сохраняется, на каждый вызов пишется парный `tool`-результат с `isError`
  и ключом `tool.disabled_by_step_limit` (`{tool}`, `{limit}`; текст — «инструмент не выполнен —
  после достижения лимита шагов инструменты отключены»), публикуется `tool_call.result`, результат
  персистится (`_persistToolResult`), затем ход завершается отчётом (`break` после батча). Пары
  `toolUse`/`toolResult` не рвутся — иначе следующий LLM-вызов получил бы `400`
  «insufficient tool messages following tool_calls».
  **Отчёт по лимиту шагов — свой текст у каждого цикла.** Саб-агент: пустой ответ на шаге-лимите →
  `task.steps_limit_empty` (`{limit}`), а страховка `task.steps_limit` (`[steps_limit]`) дописывается
  к результату тула после отчёта — всегда, когда шаг-лимит исполнялся (короткая причина + лимит).
  Основной агент: пустой ответ →
  `session.steps_limit` (`{limit}`, паритет с саб-агентом; раньше подставлялся посторонний
  `session.max_iterations`), статус ответа — `limit` (`persistence.ts`), а `step_limit_reached: true`
  кладётся в метаданные финального assistant-сообщения (отдельного поля события больше нет: `stream.done` удалён, ADR-118). Флаг `stepLimitExecuted`
  ставит сам цикл (`orchestrator.ts`) — отчёт подставляется только когда шаг-лимит реально исполнялся;
  прежняя ветка `toolIteration >= maxIterations → session.max_iterations` в основном цикле не
  используется (ключ остался для шагов пайплайнов, `engine/pipelines/executors/agent-step.ts`).
  **Лимит вывода (`max_tokens`) — одна политика** (`engine/orchestrator/max-output.ts`; применяется в
  `engine/orchestrator/routing.ts` — `getProvider` и ветка роутера, значения приходят из
  `server/app/deps.ts` и `backend/app/deps.ts`). `SessionSettings.maxTokens = 0` — «авто»; приоритет
  источников: явное значение сессии → `ModelConfig.maxOutputTokens` (каталог; он же **кап** — больше
  заявленного моделью не отправляем) → `llm.maxTokens` конфига (дефолт **32768**, env
  `SYNTH_LLM_MAX_TOKENS`) → 32768. У моделей с `compatibility.requireReasoning` (`ModelConfig.requiresReasoning`)
  действует **пол** `REASONING_MIN_OUTPUT_TOKENS = 8192` — adaptive thinking расходует тот же
  `max_tokens`, — но не выше каталога.
  **Адаптивное ужатие под окно** (паритет с opencode `session/model-request.ts`): при известных
  `contextWindow` и оценке входа лимит режется свободным местом —
  `min(base, max(OUTPUT_TOKEN_MIN=1024, floor(window·(1−headroom)) − measured − ceil(estimated·1.15)))`,
  потолок `OUTPUT_TOKEN_MAX=256000`; `headroom` 1 % для обычного шага и 0 для компактизации/суммаризации.
  Пол reasoning применяется **после** ужатия (`result = max(shrunk, reasoningFloor)`), поэтому у
  `requireReasoning`-моделей лимит не опускается ниже 8192 — иначе ужатие съедало весь бюджет
  thinking'ом и ответ приходил пустым (подробности — блок «Кэш занятости контекста…» ниже).
  Оценка входа — один источник (`ContextOptimizer.estimatePromptTokens`), второго оценщика не заводить;
  неизвестное окно/вход — поведение прежнее (только базовый лимит, fail-open). Причина завершения нормализуется адаптерами в
  `LlmFinishReason` (`LLMChunk`/`LLMResponse.finishReason`: Anthropic `stop_reason`, OpenAI
  `finish_reason`, Ollama `done_reason`), thinking-токены — в `TokenUsage.reasoningTokens`. Пустой
  ответ с `finishReason: 'max_tokens'` получает текст `session.output_limit` (`max_tokens=N, из них
  M на размышления`, ADR-041) и статус `error`, а нормализованная причина всегда пишется в
  `metadata.finish_reason` финального сообщения — иначе «модель промолчала» и «бюджет ушёл в
  размышления» неразличимы.
  **Два разных исхода — не один:** «модель промолчала» (`empty_completion`) лечится **ретраем**,
  «ответ срезан лимитом» (`finish_reason: 'length'`/`max_tokens`) — **продолжением**. Нельзя
  схлопывать их в один плейсхолдер: это разные причины и разные действия.
  **Пустой финальный ответ (`empty_completion`, ADR-041).** Провайдер только сигнализирует (нулевой
  контент + ноль tool-call'ов + ноль reasoning → `ProviderError`, `classifyLlmError`), **попытки
  считает цикл**: до `LLM_MAX_ATTEMPTS` (3), перед повтором в историю пишется сервисное сообщение
  `empty_response_notice` (`role: 'user'`, `author: 'System'`, `metadata.type`) с причиной и
  расходом; исчерпание — `status: 'error'`, `<task_result><status>error</status>`, durable stop-reason
  `empty` (ADR-150). Двойного ретрая нет: провайдерный счётчик для этого класса не расходуется.
  **Обрезанный ответ — продолжение (`output_limit`).** `finish_reason: 'length'` не финализирует
  ход/прогон: срезанный фрагмент сохраняется (в сабагенте — как assistant-префикс, иначе модель
  пишет заново и снова упирается), в историю и в следующий вызов кладётся сервисное сообщение
  `output_limit_notice`, **текст которого — системный контекстный файл**
  `prompts/system/OUTPUT_LIMIT.{lang}.md` (раздел «Контекст → Системные», плейсхолдеры
  `{attempt}/{max}/{limit}/{reasoning}`; геттер `ContextFileRepository.getOutputLimitNotice`,
  прецедент — `ATTACHMENTS_DROPPED`). Максимум `MAX_OUTPUT_LIMIT_CONTINUATIONS = 2` (серия из
  `MAX_OUTPUT_LIMIT_STREAK = 3` подряд обрезанных ответов); дальше — `session.output_limit_exhausted`,
  статус `limit` (в сабагенте — `isError` + `<partial_output>`), durable stop-reason `output_limit`.
  **Продолжение и повтор не расходуют шаг агента:** лимит шагов считает отдельный счётчик
  (`agentSteps` в цикле хода; `iteration` в `run-cycle` не растёт), а `toolIteration`/`stepIndex`
  растёт — два шага не должны получить одинаковый индекс (адресация шага в UI).
  **Счётчики не смешивать:** серии `emptyResponseAttempts` и `outputLimitStreak` независимы; если
  ответ и пустой, и `length` — берётся ветка `length` (у reasoning-моделей пустой текст и есть
  исчерпанный бюджет).
  **Сервисные сообщения не считаются репликами человека** (`sessions/user-messages.ts`:
  `isServiceUserMessage`/`isNonTurnServiceUserMessage`) — не открывают ход пользователя и не
  попадают в текст результата для родителя.
  **Политика контекстного окна (`context.windowPolicy`).** `off` | `warn` (дефолт) | `enforce`;
  резолвер `resolveContextWindowPolicy` (env `SYNTH_CONTEXT_WINDOW_POLICY` > runtime
  `settings.json`/PG > `config.yaml` > default) читается оркестратором перед **каждым** LLM-вызовом,
  поэтому `/api/v2/settings/context-window` применяется без рестарта. Решение «влезает ли промпт» —
  **единый шов** `assertContextFits` (`engine/context/context-fit.ts`): арифметику считает
  `checkContextWindowWindow` (`engine/context/window-guard.ts`) — оценка промпта
  (`estimatePromptChars` + калиброванный chars-per-token) против `окно − резерв на вывод`
  (`resolveMaxOutputTokens` с `requireReasoning`), — а шов сужает её правилом
  `block ⟺ policy === 'enforce' && windowSource === 'catalog' && estimatedTokens > allowLimit`
  (`allowLimit = windowTokens − reserveTokens`, строго `>`; источник окна даёт
  `resolveContextWindowInfo`: `catalog` — `ModelConfig.contextWindow > 0`, `fallback` — справочник/
  `DEFAULT_CONTEXT_WINDOW`, по нему **никогда** не блокируем). Точки применения — ровно две: шаг
  цикла (страховка; блок → `ContextLengthExceededError`, `router.context_length_exceeded`,
  `error_type: 'context_length'`) и pre-flight приёма сообщения / страховка **старта** хода
  (`POST /:id/prompt` → `409 CONTEXT_WINDOW_EXCEEDED` с `details`; старт хода → durable
  `execution_stopped reason='context_budget'`, LLM не вызывается). Своих проверок в обработчиках и
  в шаге не заводить; `allowOverContext` (`metadata.context_override`) снимает блокировку и
  отключает авторетраи (`retry_suppressed`). Неизвестное окно (`0`) не блокирует никогда —
  это предохранитель, а не бюджетирование.
  **Кэш занятости контекста (`contextTokens`/`contextWindow`, ADR-148 этап 5) + пол reasoning и
  reasoning-only.** (1) Кэш пишут финализация хода и успешная компактизация (`mutateMeta`,
  `touchUpdatedAt:false`); DTO `context_usage` и pre-flight читают **его**, а не `estimatePromptTokens`
  по истории. При фактической смене `settings.model`/`settings.provider` (`PATCH /:id`) кэш
  **пересчитывается** (`estimatePromptTokens` по слитым настройкам + окно новой модели через
  `resolveContextWindowInfo`) — удаление делало pre-flight слепым сразу после смены модели; «эхо»
  того же значения историю не читает. То же при авто-переключении модели на фоллбек (очередь/
  саб-агент). (2) `reasoningFloor = min(REASONING_MIN_OUTPUT_TOKENS, modelMax)` применяется в
  `resolveMaxOutputTokens` **после** адаптивного ужатия (`result = max(shrunk, reasoningFloor)`):
  порядок «пол → ужатие» давал на большом входе 1024 токена ниже пола 8192, весь бюджет уходил в
  thinking, ответ приходил пустым. (3) M8-бюджет сжатия (`prepareCompression`) вычитает из окна
  **фактический** `max_tokens` вызова сжатия (`allowedPromptTokens = (window − max_tokens)/1.15`) —
  резерв `max(4000, 20 % окна)` не покрывал reasoning-пол, и на узком окне провайдер отвечал
  `context_length` вместо резюме. (4) «Reasoning-only» обрезанный ответ (пустой `content`,
  `usage.reasoningTokens > 0`, `finish_reason` `max_tokens`/`length`) **не продолжается**: сразу
  терминальный `output_limit`, текст `session.output_limit_reasoning`, аддитивные
  `metadata.reasoning_only`/`reasoning_tokens`; обычный случай (текст есть + `length`) — прежние
  `MAX_OUTPUT_LIMIT_CONTINUATIONS = 2`. То же в цикле саб-агента (`task/run-cycle.ts`).
  **Дефолты оптимизации контекста новых сессий (`context.defaults`).** Instance-wide значения
  резолвит `resolveContextDefaults`
  (runtime `settings.json`/PG > `config.yaml` > дефолты схемы; env нет) — `SessionManager` читает
  live-геттер `contextDefaults` **при создании** сессии, поэтому `/api/v2/settings/context-defaults`
  применяется без рестарта. Явные `settings` запроса приоритетнее, существующие сессии не меняются;
  без опции `SessionManagerOptions.contextDefaults` поведение прежнее (литералы). Режим —
  `contextOptimization` (`none`|`sliding_window`|`summarization`|`compaction`, взаимоисключающие),
  дефолт новых сессий — `compaction`.
  **Сжатие контекста: два режима (ADR-119).** `summarization` — итоги беседы,
  `compaction` — рабочее состояние по коду/проекту; движок — `engine/context/optimizer.ts`
  (`effectiveMode` учитывает легаси `none`+`summarizationEnabled`, `shouldCompress`,
  `prepareCompression`/`completeCompression`, `canCompress`). Хвост — в **токенах**
  (`summarizationKeepTokens` 5000, `compactionKeepTokens` 15000), а не в сообщениях; суммаризация
  триггерится по `messages` (N реплик) или `tokens` (% окна), компактизация — только по токенам:
  `окно − max((100 − pct)% окна, 16000)`, при резерве ≥ окна и неизвестном окне авто-триггер
  выключен (ручной запуск/overflow работают). Оценка — `input+output` последнего assistant той же
  пары провайдер/модель + оценка последующих; измерение до последнего SUMMARY не используется.
  Сжатие — LLM-вызов через `GatewayProvider` (ADR-036), резюме — сообщение `role: summary` с
  `summaryOf` и `metadata {type:'auto_summary', mode, keepFrom}`; покрытые сообщения получают
  `disabled` + `metadata.compactedBy` (pinned не трогаются, хвост остаётся живым). Для LLM
  `getMessagesForLlm` отдаёт `[SUMMARY] + живой хвост`, а `phases/process-setup.ts` вынимает
  SUMMARY в системный блок `summary` (volatile, order 30, ADR-070) — история = хвост + новые.
  **Покрытие начинается с начала истории (`startIdx = 0`)** — кандидаты на сжатие не только то,
  что лежит после последнего SUMMARY: «живой хвост» предыдущего сжатия находится **до** SUMMARY
  (SUMMARY дописывается в конец истории) и при старте с `lastSummaryIdx + 1` не покрывался никогда —
  накапливался, и контекст рос. Теперь вторая компактизация покрывает хвост предыдущей.
  **Граница хвоста — по шагу**, а не по реплике: хвост начинается с `user` **или** `assistant`
  (шаг хода), старт ищется **назад** от вычисленной границы (`_findSafeTailStart`), чтобы не
  разорвать пары `tool_use`/`tool_result`. Прежнее правило «хвост с `user`» в длинном ходе
  (одно `user`-сообщение на весь ход) разворачивало хвост на весь ход — сжатие почти не уменьшало
  контекст. Если хвост начинается с `assistant`, резюме уходит из системного блока в
  синтетический user-чекпоинт `[CONTEXT CHECKPOINT]` в начале истории
  (`engine/orchestrator/history-normalize.ts` → `resolveHistoryNormalization`: часть провайдеров —
  Anthropic — требует, чтобы первое сообщение запроса было `user`).
  Промпты — `prompts/system/{SUMMARIZER,COMPACTOR}.{ru,en}.md`; валидация: компактизация ≥2
  заголовков шаблона (регистр/markdown-разметка/локаль заголовков не важны — заголовок узнаётся по
  любому из вариантов раздела, EN-шаблон + RU-синонимы, порог прежний), суммаризация — непустой
  ответ, nudge-повтор по умолчанию (`completeCompression(plan, { nudge: false })` — без повтора).
  Бюджет запроса сжатия —
  окно минус `max(4000, 20% окна)`, при нехватке — уровни усечения от старых к новым (tool-капы
  300→80, аргументы 120→80), последний user-ход не выбрасывается. Overflow
  (`ContextLengthExceededError`/`classifyLlmError === 'context_length'`) — **одно** принудительное
  сжатие за ход, повтор шага с synthetic `[CONTEXT CHECKPOINT]` + хвост + текущий ход
  (`engine/orchestrator/overflow.ts`, пары tool-вызовов проверяются); второй overflow — штатная
  ошибка, при `none`/`sliding_window` сжатие не запускается. Событие
  `context.summarization_applied` (`reason`, `mode`, `covered_indices`, `keep_from`, `usage`) —
  в обычном пути и при overflow; ожидание — `context.summarization_pending`.
  **Провал сжатия — терминален и с cooldown'ом.** Ветка валидации ответа сжатия
  (`engine/orchestrator/summarization.ts`) передаёт в `handleLlmFailure` `errorType: 'validation'`
  (в `UNRECOVERABLE_TYPES`) → `canRetry=false`, очередь **не ретраит** служебное сообщение
  суммаризации; там же `optimizer.noteCompressionFailure(session.id)` — in-memory cooldown 10 минут:
  `shouldCompress` при активном cooldown не триггерится (LLM не зовётся), а
  `phases/process-finalize.ts` не ставит `summarizationPending` и не публикует
  `context.summarization_pending`. Cooldown снимается успешным сжатием
  (`clearCompressionFailure`) или по TTL. Прогресс-гард: после сжатия порог триггера всё ещё
  превышен → `noteCompressionFailure` + аддитивное `insufficient: true` в
  `context.summarization_applied` (в `forceCompression` — тот же гард с warning в лог).
  **Сжатие на границе шага (ADR-128, mid-turn).** Авто-компактизация проверяется **между
  шагами** — в теле цикла Tool Use после результатов инструментов и **до** инъекций steering
  (ADR-104): `_tryMidTurnCompression` (`engine/orchestrator.ts`), потолок
  `MAX_MID_TURN_COMPRESSIONS = 2` на ход. Сжатие **не шаг** — счётчик шагов не растёт, лимит
  `AgentDefinition.maxSteps` не сдвигается, `step.started`/`step.finished` не публикуются.
  **Текущий ход не защищается** (`minKeepFromIndex` не передаётся): иначе длинный ход не сжать;
  защищён только `pinned`. Сжатие применяется к живой сессии (покрытые сообщения получают
  `disabled`, резюме сохраняется), а в текущий запрос подставляется **пересобранный** контекст
  `[CONTEXT CHECKPOINT]` + живой хвост (`buildOverflowRetryMessages`); `baseLlmMessages`
  пересобирается, оценка объёма промпта — пересчитывается. Событие
  `context.summarization_applied` несёт аддитивное `phase: 'mid_turn'`
  (`engine/orchestrator/compression.ts` → `forceCompression({cancelToken, phase})`).
  Отмена во время сжатия — `CompressionCancelledError` (`chatAsync` + `cancelToken`): ход
  закрывается как отменённый, cooldown **не** ставится (отмена — не провал сжатия).
  **Занятость контекста (ADR-119).** Событие `context.summarization_applied` несёт аддитивные
  `context_tokens`/`context_limit` — оценка занятости **после** сжатия (считается после
  `disableCompressedMessages`; `usage` в событии — расход вызова сжатия, не занятость). Тот же
  счётчик отдаётся в detail-DTO сессии как `context_usage {tokens, limit, estimated}`
  (`serializeSession` c `contextOptimizer`; в списочных сводках не считается). Служебный шаг
  сжатия помечен `kind: 'compression'` в `step.started`/`step.finished`.
  **Лимиты заметок сессии (`context.stickyNotes`).** Instance-wide ограничения `maxCount`/`maxChars`
  (дефолты 50/2000) резолвит `resolveStickyNotesLimits` (runtime `settings.json`/PG > `config.yaml` >
  схема; env нет), опция `getStickyNoteLimits` core-фабрики сессий читается на каждую операцию —
  `/api/v2/settings/sticky-notes` применяется без рестарта; 409 `LIMIT_EXCEEDED`/400
  `VALIDATION_ERROR`, существующие заметки не обрезаются. Роуты заметок (`/sessions/:id/notes*`)
  живут **в core-фабрике** (единая реализация для standalone и backend) — с ADR-095 шага S2
  в под-фабрике `routes/sessions-notes.ts` (`createSessionNotesRoutes`), монтируемой **внутрь**
  `createSessionRoutes` на прежнем месте; дефолт лимитов 50/2000 переехал туда же.
  **Предохранитель бюджета контекста саб-агента (`agents.subagentMaxInputTokens`).**
  В цикле саб-агента (`engine/tools/task/run-cycle.ts`) перед **каждым** LLM-вызовом
  считается оценка промпта: `estimatePromptChars(messages, systemPrompt, tools)` →
  `estimateTokens(chars, tokenRatio)` (`engine/context/token-ratio.ts`). Ratio — **калиброванный
  chars-per-token модели прогона** (`loadTokenRatio` из `TaskExtra`/`SubagentResumeDeps` → тот же
  `_loadTokenRatio` оркестратора), резолвится один раз на прогон; нет калибровки/ошибка загрузчика —
  дефолт 4 (fail-open). Оценка выше лимита (и лимит `> 0`) — провайдер **не
  вызывается**: прогон завершается детерминированным отчётом без LLM
  (`task.context_budget`: токены, выполненные шаги, незавершённые задачи из `session.todos`
  либо из описания задачи — результаты инструментов не пересказываются), отчёт пишется
  обычным assistant-сообщением дочерней сессии со статусом `completed`, в metadata —
  `context_budget_exceeded`/`context_budget_tokens`/`steps`, родителю публикуется
  `subagent.context_budget`. **Шаг-лимит имеет приоритет:** финальный шаг-отчёт opencode
  (см. выше) превышением бюджета не считается. **Дефолт — `0` (без лимита)**, `0` —
  ограничение выключено; оценка недоступна/пуста — не блокируем. Это предохранитель объёма
  промпта, а не окно модели. У саб-агента есть собственная авто-компактизация
  (`contextOptimization: 'compaction'` + сжатие на границе шага, ADR-128), поэтому
  предохранитель остаётся **страховкой**: срабатывает он уже по сокращённому контексту.
  Значение — instance-wide runtime-настройка
  `agents.subagentMaxInputTokens`: резолвер `resolveSubagentMaxInputTokens` (env
  `SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS` > runtime `settings.json`/PG > `config.yaml` > `0`)
  читается оркестратором при сборке `task` extra (`getSubagentMaxInputTokens`; в
  `TaskExtra`/`SubagentResumeDeps` — число или геттер), поэтому
  `/api/v2/settings/agents-limits` (UI «Пределы саб-агентов») применяется к **следующим**
  прогонам без рестарта.
  **Вложения из тулов (`_injectToolAttachments`, ADR-115).** Вызывается на границе
  итерации Tool Use — **после** того как все результаты итерации попали в `currentMessages`
  (`allToolCalls` с полем `iteration`) и **до** следующего LLM-вызова; порядок строго
  `assistant(tool_use) → tool(tool_result) → user(media)` (media-реплика — отдельное
  user-сообщение после буфера `tool_result`, пары не рвутся). Каждая ссылка
  `ToolResult.attachments` валидируется (`isToolAttachmentRefValid`: `blobPath` строго под
  `attachments/`, `sha256` 64 hex, `mime`, `size > 0`), дубли по `blobPath` схлопываются,
  бюджет — `MAX_TOOL_ATTACHMENTS_PER_TURN = 4` и `attachments.maxBytesPerMessage`
  (по умолчанию 20 МиБ); лишнее отбрасывается с логом (текст результата модель всё равно видит).
  Принятое вложение — отдельное сообщение `role: user`, `author: 'Tool'`,
  `metadata {source: 'tool-attachment', tool, call_id, agent_role}` (роль агента — для
  UI-подписи «Агент · <имя> · вложение»), публикуется в канал сессии
  (`message.added`/`session.updated`) и пишет ссылку в `blob_refs` (best-effort); байты
  в блобы кладёт только control plane — тул отдаёт ссылку, не base64. Сообщение —
  **служебное** (`isServiceUserMessage`): не реплика человека для авто-заголовка, не
  граница автора в `sessions/stats.ts` и не граница хода в `disabled-turns.ts`
  (вложение наследует `disabled` текущего хода).
  **Deny не останавливает ход (обновлено 2026-10-29).** Любой отказ permission-слоя —
  `role.unavailable` (тул недоступен агенту), ask→deny пользователя или запрет политики —
  возвращается модели как обычный `tool_result` с причиной; следующая LLM-итерация
  запускается, модель может выбрать другой инструмент. Защита от зацикливания: doom-loop,
  лимит шагов (`AgentDefinition.maxSteps`; без него — `DEFAULT_MAX_ITERATIONS = Infinity`;
  `session.max_iterations` в основном цикле больше не используется — он остался у шагов
  пайплайнов) и счётчик одинаковых deny-вызовов (`MAX_REPEATED_DENY_COUNT = 5` подряд → ход
  завершается).
  `session.role_tool_blocked` (`{tool}`, `{agent}`; статус `stopped`) — только фоллбек-текст,
  если модель так и не дала содержательного ответа (`process-finalize.ts` + `persistence.ts`).
  Саб-агент `task` ведёт себя так же (`run-cycle.ts`): `subagentDenied` — лишь фоллбек
  `task.stopped_by_deny`, цикл после deny продолжается; предохранитель — лимит шагов.
  **Detach блокирующих прогонов (ADR-111 §detach).** `activeRuns: ActiveRunRegistry`
  (`engine/background/active-runs.ts`, в памяти процесса) хранит хэндлы переводов в фон:
  `task` (саб-агент) и `execute_shell` регистрируют `{id, kind, title?, sessionId?,
  processId?, childSessionId?, logPath?, startedAt?, stop?(), detach()}` на время
  блокирующего ожидания, `POST /api/v2/sessions/:id/background` (`server/routes/sessions.ts`)
  вызывает `detachAll(sessionId, {type?, reason?})` (причина — `'user'` по умолчанию) → прогон продолжается уже фоновым (свой
  `AbortController`/`streamId`, публикация в родительский стрим отключена), а ход получает
  «переведено в фон»; публикуется `process.detached`. Ответ — `{sessionId, detached[], failed?}`
  (пустой `detached` — штатный исход, не ошибка); гибридная (`remote:`) сессия — `400
  DETACH_UNSUPPORTED` (живого хэндла в этом процессе нет); повторный detach идемпотентен.
  Снимки для API — `listForSessions(sessionIds)` / `find(sessionIds, id)`: доступ решает
  вызывающий, чужой прогон выглядит отсутствующим. **Авто-detach при вмешательстве
  пользователя (steer/interrupt)** —
  `engine/background/auto-detach.ts` (`autoDetachOnSteer`): при активном ходе
  `POST /sessions/:id/prompt` переводит блокирующие прогоны — `steer`/`interrupt`
  **до** обработки (в т.ч. `interrupt` без текста); текст не требуется (`@user`-only
  тоже вмешательство); `mode=queue` прогоны **не** переводит — сообщение просто ждёт
  завершения хода (`QUEUE_FULL` и `@user`-only в `queue` — тоже без перевода). Тот же
  шов переводит прогоны и при **вклинивании из очереди** — `POST /queue/:sessionId/steer`
  (`createQueueRoutes`, опция `autoDetachOnSteer`; причина `'message'`): в отличие от
  обычной постановки/возврата/перестановки (`/queue`, `/return`, `/reorder`, они
  прогоны не трогают), сообщение применяется на границе шага и не должно ждать конца
  foreground-команды. Проводка — `server/app/mount-routes.ts` (core и backend), гибрид
  (`remote:`) форвардится на сервер. Уважает
  живой `background.enabled` (`isBackgroundEnabled`, при `false` — не переводит), ошибки не пробрасывает (сообщение всё
  равно принимается) и публикует `background.auto_detached {session_id, detached[], failed?}`
  только при непустом итоге. Причина перевода сквозная — `ActiveRunDetachReason`
  (`'user'` по умолчанию, `'message'` у авто-detach): `detachAll(sessionId, {type?, reason?})`
  передаёт её в `handle.detach(reason)`, а текст результата выбирается по ней
  (`background.detached.*` / `background.detached.*_message`). Порядок для `interrupt` —
  detach → `steerInbox` → прерывание генерации. **`retime`** (ADR-145): шелл-хэндл перед `adopt` снимает
  foreground-таймаут (`retime(0)`, при отказе `adopt` — восстановление срока); точка
  исполнения без `retime` переводить не даёт (`failed[]` с `DETACH_FAILED`).
  **Исходящие вложения ответа.** `step.finished` несёт аддитивное
  `attachments?: Array<{sha256, mime, size, name?}>` — медиа-части **финального**
  assistant-сообщения хода (`collectOutboundAttachments`, `phases/process-finalize.ts`; `stream.done` удалён, ADR-118;
  `saveAssistantMessage` собирает `parts` = текст + накопленные `send_attachment`-части).
  **Seam-методы для движка пайплайнов (ADR-101):** `getComposer()` — тот же инстанс
  `SystemPromptComposer`, что у сессий (промпт агентского шага собирается той же
  подсистемой — иначе разойдутся блоки, политики и кэш-маркеры);
  `getInstructionsResolver()` — резолвер проектных инструкций ADR-069 (политика
  trust/dedup/лимиты общие; `null` — инструкции инстанса выключены);
  `wrapProviderWithGateway(provider)` — общая обвязка провайдера в `GatewayProvider`
  (ADR-036) для движков вне сессии — инвариант «любой LLM-вызов через gateway» сохраняется;
  `getSecurityConfig()` — read-only живой геттер секции «Безопасность» (её читает фильтр
  контента шага пайплайна и гейт блока `content.rules`; кэшировать значение нельзя).
  **Шов точки `llmFilters` (Ф3б):** `getLlmFilters()` — реестр фильтров LLM-вызовов
  (`LlmFilterRegistry`) инстанса: **тот же экземпляр** уходит во все gateway-точки (основной ход,
  пул провайдеров, decision, оптимизатор/суммаризация) и в фасад плагинов
  (`PluginHostOptions.llmFilters`) — плагин регистрирует фильтр, gateway его применяет. Опции —
  `Options.llmFilters` (готовый реестр) и `Options.llmFilterTimeoutMs` (`plugins.llmFilterTimeoutMs`,
  бюджет новых регистраций); не задан реестр — создаётся пустой (поведение прежнее).
  Шаг пайплайна — не сессия, поэтому он работает с суженным контрактом Composer'а
  `ComposerSessionLike = Pick<Session, 'settings' | 'promptStates' | 'projectId'>`
  (`engine/context/composer.ts`) — обычная `Session` структурно совместима.
- `engine/gateway/*` — `GatewayProvider`, guard'ы, обфускация, аудит, rate limit; `decide()` — не-chat
  decision-вызов (ADR-084: guard/обфускация `state`, тот же `_prepare`/аудит, что у chat-путей).
  `SystemPromptPayload` (`stablePrefix`/`cacheKey`/`cachePolicy`, ADR-070) проходит через Gateway в
  провайдер без изменений — prompt-cache-маркеры ставятся в провайдерах **после** guard/обфускации.
  **Фильтры LLM-вызовов (точка `llmFilters`, ADR-090, Ф3б):** `llm-filter-registry.ts` —
  `LlmFilterRegistry` (fail-closed `register` + disposer, `unregister`/`get`/`list(phase)`/`size`/`clear`;
  метаданные владельца `trustLevel`/`pluginName`/`pluginVersion`/`onAudit`/`failMode`/`timeoutMs`;
  `canVetoLlmFilter` — вето только у trust ≥ `trusted`, `LLM_FILTER_VETO_TRUST_LEVEL`;
  `defaultLlmFilterFailMode` — блокирующий класс `closed`, наблюдательный `open`;
  `setDefaultTimeoutMs` — runtime-бюджет **последующих** регистраций, у зарегистрированных бюджет
  зафиксирован). Три фазы в `gateway-provider.ts`: `pre_request` (`_applyPreRequestFilters`, после
  `saveMap` — фильтр видит **обфусцированный** запрос; `redact` отклоняется хостом), `post_response`
  (`_applyPostResponseFilters` в `_auditCompletion` — **только наблюдение**, блокировка/правка требуют
  буферизации, ADR-036), `embedding` (`_prepareEmbedding` внутри `embed` — `deny` не пускает вызов,
  `redact` заменяет `texts`). Таймаут — `Promise.race` с `unref`-таймером; вердикт недоверенного
  понижается до `allow`. **`embed` больше не обходит контур:** эмбеддинги (в т.ч. микро-слой через
  `ProviderPool`) идут через `GatewayProvider` — дыра инварианта 3 закрыта. Аудит — `type: 'plugin_filter'`
  в аудите gateway (`filterId`/`filterPhase`/`filterTrust`/`filterVerdict`/`filterEffectiveVerdict`/
  `filterDowngraded`/`filterCode`/`filterTimeoutMs`, **без текста**); коды хоста
  (`plugin_filter.allowed`/`.timeout`/`.error`/`.redact_unsupported`/`.buffering_required`/`.redact_invalid`)
  живут только там, в журнал плагинов уходят лишь канонические `denied`/`deny_downgraded`/`unavailable`.
  `filters` прокидывается из оркестратора (`Options.llmFilters`/`llmFilterTimeoutMs`, шов
  `getLlmFilters()`) в пул, decision- и optimizer-gateway; пустой реестр — поведение прежнее.
- **Обфускация «плейсхолдер → secretRef» (ADR-151 шаг 4a):** у сессии два носителя — legacy
  `Session.obfuscationMap` (плейсхолдер → значение: только паттерн-детекты, которых нет в vault) и
  `Session.obfuscationRefs` (плейсхолдер → `{scope, projectId, secretId}`, значения нет; файл —
  `obfuscation_refs`, PostgreSQL — миграция `043_session_obfuscation_refs`). Значения доступных сессии
  секретов маскируются guard'ом **даже без паттерна** (`knownSecrets`/`refsByValue`), деобфускация
  ссылок идёт через резолвер в `ObfuscationMapStore` (`getRefs`/`setWithRefs`, одна мутация метаданных
  на карту+ссылки); кэш значений — `engine/gateway/secret-values-cache.ts` (`SecretValuesCache`: TTL 60 с,
  отбор по `canUseSecret`, ключ `(scope, projectId)`+принципал, `invalidate`/`invalidateAll`, fail-closed;
  значения не логируются — только id записи). Хелпер `obfuscationStoreFor(ctx)` (`engine/tools/obfuscation.ts`)
  — единственная точка сборки store для тулов и MCP-менеджера.
- **Ссылки на секреты — слой «адрес вместо значения» (ADR-153, волны A–C).** Адрес записи —
  `⟦SYNTH_SECRET:<проект>/<имя>[:<ключ>]⟧` (`shared/src/types/vault-secret-token.ts`: `parseVaultSecretToken`/
  `formatVaultSecretToken`/`findVaultSecretTokens`, `VAULT_SECRET_NAME_PATTERN` — `/` и `:` исключены из
  charset имени, проектная часть — **id проекта**); номерной `⟦SYNTH_SECRET_N⟧` остаётся legacy
  (создаётся только для паттерн-детектов без записи vault). Модули шва:
  - `engine/input-surface/secret-references.ts` (+ лексер `parser.ts`) — **приём `&`** на промпте:
    `&имя` / `&имя:ключ`, проектная запись проекта сессии приоритетнее инстансной, значение **не читается**
    (только метаданные и `canUseSecret(purpose:'prompt-ref')`), токен заменяется адресом и **всегда**
    пишется в `obfuscationRefs` точечной мутацией (идемпотентно); отказы — `SECRET_REFERENCE_*`
    (`400` на границе), аддитивно `metadata.secretRefs`.
  - `engine/gateway/secret-unresolved.ts` — **fail-closed**: неразрешённый адрес в аргументах даёт
    `SECRET_UNRESOLVED`, инструмент **не исполняется** (единый шов `executeToolDef`, без try/catch в тулах).
  - `security/secret-rename.ts` — **распространение переименования**: затронутые сессии ищутся по
    метаданным (`obfuscationRefs`, история не читается), токены переписываются точечными `mutateMessage`
    (`message.updated`, инвариант 27), ссылки re-key одной `mutateMeta`, отчёт
    `affected {sessions, messages, placeholders}`; лимит `RENAME_MAX_SESSIONS = 200` проверяется **до**
    изменений → `409 SECRET_RENAME_TOO_LARGE`, обход — `force`.
  - `sessions/secret-transfer.ts` — **перенос проектных секретов** при смене проекта/форке: `copied` /
    `reused` (совпадение sha256-отпечатка) / `renamed` (конфликт имени → суффикс + перезапись токенов),
    права `use`+`create` проверяются до первой мутации (`SECRET_TRANSFER_FORBIDDEN`), `instance`-секреты
    не копируются, эффекты `secret.*` идут в `session.moved.effects[]` (ADR-142).
  - `engine/tools/secret-file.ts` — **секретный режим записи файла**: `SECRET_FILE_MODE = 0o600`, включается
    автоматически по v2-токену во входном тексте (до деобфускации), переключатель `secret?: boolean`
    (`false` — обычные данные, `true` — форсировать); содержимое не попадает в результат/метаданные.
  - `engine/gateway/secret-values-cache.ts::resolveToken` — резолв токена в значение: ссылка сессии
    (по `secretId`) → разбор адреса → `findByName` → `canUseSecret` → `reveal`; кэш fail-closed.
  **Текст ошибки — только имя/id записи и машинный код** (`reason`), никогда значение и никогда его
  фрагмент — ни в исключении, ни в логе, ни в журнале `scope:'vault'`, ни в `metadata` результата.
- **История: маскировка user-сообщения — тем же путём** (`obfuscateUserMessageForHistory`): `getRefs`
  + `SecretValuesCache.resolveForSession(getSessionMeta)` (история не читается, ADR-148) → `obfuscateSecrets(…, { knownSecrets, refsByValue, refs })` → одна мутация метаданных `setWithRefs`; значение
  vault пишется **ссылкой** в `obfuscationRefs`, а `message.metadata.secrets` получает **только legacy-значения**
  (vault-значения в историю/метаданные не попадают). Аудит `type:'obfuscated'` — только маски и новые
  плейсхолдеры обоих носителей.
- **`GET /api/v2/sessions/:id/secrets` — адрес отдельно от значения** (`server/session-secrets.ts`,
  общий шов core/backend): `{sessionId, placeholders:[{placeholder, source:'vault'|'legacy', secretId?, scope?, projectId?}], secrets}`;
  `secrets` — маски (`'•••'`) для legacy и пусто для vault-ссылок, реальные значения — только по
  явному `?with_secrets=1` (право маршрута не меняется; в гибриде параметр форвардится).
- `engine/router/*` — routing моделей и micro-model слой (ADR-034/035); decision-слой — `DecisionContentClassifier` (`decision-content-classifier.ts`, ADR-084), `DecisionModel` в `micro/models/` (`kind='decision'`, per-session `decisionFirst`), единый каскад `decision-cascade.ts` (`decideChoiceCascade`: `primary → escalation` по необязательной паре `escalationProvider`/`escalationModel`, fail-safe) и агрегатные метрики `decision-metrics.ts` (синглтон `decisionMetrics`: `calls`/`handled`/`fallback`/`escalated`/`attempts`/`rejected`/`by_model`). Мультимодальный контракт (задел PROP-085): `MicroInput.images`/`videos`, `ClassifyRequest.images`/`videos`, `DecisionProvider.decide(opts.images/videos)` — добавляются в тело запроса только если непусты.
- `engine/permission/*` — permissions (`PERMISSION_GROUPS`; группа `plugin` — ADR-090 Ф3в: матчится
  **по источнику** `ToolSource` (`getToolGroups(toolName, capabilities, source?)`,
  `PermissionCheckInput.toolSource`), а не по capability, — плагин с `file_read`/`search` не
  «выписывается» из правила `plugin`); **структурная причина ask'а («виновник»)** —
  `PermissionDecision.askKind` (`dynamic`/`protected`/`mutation`/`cwd`) + `params` (путь/команда/код)
  → `ApprovalRequest.trigger` (`{messageId?, params?, matchedRule?, askKind?}`) → аддитивное поле
  `trigger` в событии `permission.asked` и в DTO `GET /api/v2/sessions/:id/permissions` (UI показывает,
  **что** вызвало вопрос, и подсвечивает токен в аргументах вызова; имя верхнего уровня — `trigger`,
  не `params`: в payload `params` уже занят аргументами тула); **реестр ожиданий подтверждения** (`approval.ts`:
  `PermissionApprovalManager._pending` → `PendingApproval` — снимок запроса на момент публикации;
  `listPending(sessionId)`/`get(approvalId)`) — источник истины для восстановления полосы
  подтверждения после перезагрузки страницы: HTTP `GET /api/v2/sessions/:id/permissions`
  (`server/routes/sessions.ts`) отдаёт список ожиданий; seam оркестратора —
  `ChatOrchestrator.listPendingApprovals(sessionId)`. **Счётчик по сессиям** —
  `PermissionApprovalManager.listPendingCounts()` (`Map<sessionId, count>`, один проход по
  реестру) → seam `ChatOrchestrator.listPendingApprovalCounts()` → DTO сессии:
  поле **`pending_approvals`** (`server/serialize.ts`, опция `pendingApprovals`; `0` — ожиданий
  нет) в `GET /api/v2/sessions` (страница) и `GET /api/v2/sessions/:id` — по нему дерево
  сессий помечает строку статусом `approval` **после перезагрузки страницы** (живой стор
  клиента в этот момент пуст); счётчик считается **один раз на запрос**, не на каждую
  **Живой реестр — в памяти процесса** (`PermissionApprovalManager._pending`):
  после рестарта инстанса он пуст. **Персистентная копия ожидания — в отдельном
  порте слоя хранения** `storage/ports/pending-approval-repository.ts`
  (`PendingApprovalRecord`: `approvalId`/`sessionId`/`ownerId?`/`toolName`/
  `callId?`/`callSessionId?`/`action?`/`target?`/`decision?`/`decidedAt?`/`decidedBy?`/`held?`/`once?`/`arguments`/
  `reason`/`trigger?`/`askedAt`/`timeoutMs`/`turnId?`/`principal?`; реализации —
  файловая `{dataDir}/pending-approvals.json`, in-memory и PostgreSQL — таблица
  `pending_approvals`, миграции `034` (+ `053_pending_approval_call_id`:
  `call_id`/`action`/`target`, `054_pending_approval_decision`:
  `decision`/`decided_at`/`decided_by`, `055_pending_approval_held_once`:
  `held`/`once`, `056_pending_approval_call_session`: `call_session_id`); контрактный suite обязателен). `callSessionId` — **в чьей истории** лежит `tool_call` (у ask'а саб-агента это сессия ребёнка,
  хотя карточка публикуется в канал родителя): ответ на восстановленное ожидание проверяет открытость
  вызова **точечно** (`isOpenCallForApproval`, один `getSession`), обход дерева остался явным
  legacy-fallback'ом для записей без поля; коллизия `tool_call_id` в дереве закрыта предикатом
  `isApprovalForCallSession` в резолвере и boot-гейте. `held` — durable-пауза «Остановить таймер» (перевзвод
  таймер не взводит), `once: false` — durable-намерение «Разрешить в сессии»: резолвер начала хода
  после исполнения выдаёт грант тем же швом, что живой путь (ADR-155, аддендум). Отдельная
  таблица, а не поле документа сессии: документ сессии пишется полной заменой
  (`save`), а результаты параллельных тулов — точечно (`appendMessage`, ADR-118 §4) →
  запись ожидания в тот же документ затирала бы точечные записи (гонка lost
  update). Запись ведёт сам менеджер через репозиторий (`save` при публикации,
  `delete` при снятии; best-effort: ошибка записи **не ломает ход**). Восстановление
  при старте — `ChatOrchestrator.restorePendingApprovals()` →
  `PermissionApprovalManager.restoreFromRepository()` (вызывается в `deps.ts` core и
  backend рядом с `questionService.recoverOnStart()`).

- **Модель, заданная агентом, — в DTO сессии** (`agent_model`). Пара
  `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею настройки сессии,
  роутер и балансир (`phases/process-setup.ts`, `routeProvider` — группа работает только
  когда ход идёт «моделью сессии»), поэтому композер обязан показывать именно её, а
  селектор модели — отключать. Поле аддитивное:
  `agent_model: { provider, model, failure } | null` (`null` — агент пару не задаёт);
  недостающая половина достраивается **тем же** резолвером, что у движка
  (`resolveAgentModelPair`: только `provider` → его `defaultModel`, только `model` →
  единственное совпадение по каталогу), `failure` — код отказа (`agent_model_unknown`/
  `agent_model_ambiguous`/`agent_provider_unknown`), при котором ход завершится ошибкой.
  Резолвер подключается **один раз при старте** (`setAgentModelResolver` в
  `server/app/mount-routes.ts` core и backend) — модульным значением, как
  `setSummaryRecoveryBudget`: `session.updated` публикуется из десятка мест без доступа к
  сторам провайдеров/моделей, и опция на каждом вызове давала бы «то есть поле, то нет»
  (пропало → селектор снова «включился»). Второй экземпляр правила в клиенте не заводить.
  **Жизненный цикл записи:** появляется при публикации запроса (`permission.asked`),
  снимается при ответе, таймауте, отмене хода и каскадном отказе (тот же путь `finish`).
  **Вид ожидания** — `ChatOrchestrator.resolvePendingApproval(session, approvalId)`:
  `live` (реестр в памяти) / `settled` (опубликовано этим процессом и уже закрыто —
  повторный ответ обязан быть отказом, а не грантом) / `restored` (снимок из хранилища
  ожиданий, живого waiter'а нет; `decided` — решение уже зафиксировано) / `undefined`.
  **Ответ на восстановленное ожидание** (`POST /api/v2/sessions/:id/permissions/:approvalId`
  → `ChatOrchestrator.answerRestoredApproval`): живого waiter'а нет, поэтому ответ
  фиксирует **durable-решение** (`record.decision`, ADR-155 аддендум B2) и **не снимает**
  запись и **не выдаёт** сессионного гранта: грант покрыл бы любые будущие вызовы
  инструмента, а человек одобрил конкретный. Решение исполняет резолвер начала хода
  (`createApprovalResolver`): `approved` → исполнение ровно один раз
  (`runTool(call,'approved')` + исходный `tool_call_id`, маркер `repair:'resumed'`), запись
  снимается **до** исполнения (повторный repair инструмент второй раз не исполнит).
  Исходы ответа: `deferred`/`already_decided` (`200`, первое решение в силе),
  `legacy` (запись без `callId` — прежнее поведение: грант в сессии + снятие),
  `not_replayable` (открытого вызова уже нет → `409 APPROVAL_NOT_REPLAYABLE`),
  `not_recorded` (решение не сохранилось → `500 APPROVAL_NOT_RECORDED`). `hold` для
  восстановленного ожидания пишется **durable** (`timeoutMs:0`, таймера в памяти нет —
  он вычисляется при перевзводе из `askedAt`+`timeoutMs`; пауза — не решение).
  **Что перепроверяется перед исполнением:** permission-слой считается заново
  (`evaluateCall`: `deny`, появившийся пока висел ask → результат-отказ
  `repair:'denied_after_ask'`, а не исполнение и не tombstone), а результат проходит
  **единый фильтр контента** (ADR-146, `applyToolContentFilter`) — резолвер исполняет
  любой тул, значит вывод недоверенный (`replay` ограничен read-only тулами, здесь
  ограничения нет). Тулы, чей результат доставить нечем (`RESUME_UNSUPPORTED_TOOLS` —
  `send_attachment`: коллектор исходящих частей принадлежал умершему ходу), не
  доигрываются: отказ `permission.repair_not_resumable` и снятие записи. Ветка ответа
  **обходит `ApprovalRegistry.claim`** — привязки к восстановленному id нет (реестр
  Authority живёт в памяти процесса); `action`/`target` в записи нужны, чтобы
  перевзведённое ожидание восстановило привязку (ADR-106 Ф3), доступ к
  сессии решает граничный prefix-guard (`server/session-access-guard.ts`, вид `write`
  по HTTP-методу); `engine/security/*` — injection/shell/protected paths
  (`shell-guard.ts` — минимальные явные правила: protected paths/external/префиксы
  команд; кандидат-путь = существующий путь, цель редиректа, операнд команды-писателя,
  совпадение glob'а с существующим каталогом, цель `cd`; динамика/обёртки/программы
  не анализируются — ADR-029 аддендум 2026-11-13);
  `engine/security/tool-content.ts` — **единый слой** фильтрации контента инструментов
  (`applyToolContentFilter`): матрица доверия (`getToolTrust`; у плагинного тула — по
  `source:'plugin'`/`pluginTrust`, `trusted` только при уровне не ниже `trusted`, иначе
  fail-closed `untrusted`, ветка **до** MCP), `escapeContentMarkers`/`wrapContentDetailed`
  (экранирование `[CONTENT`/`[/CONTENT]` **всегда** и идемпотентно; подделка маркера
  **не** блокирует контент, но помечается `injection_marker_escaped`/`injection_suspicious`)
  и словарная политика `flag`/`sanitize`/`block` — **блокировка только по словарю ru+en**
  (`security.injection_blocked`, `isError:true`); `isError`-результаты проходят слой, системные
  и неизвестные тулы — нет. Один слой на все три цикла: основной ход, саб-агент
  (`task/run-cycle.ts`) и шаг пайплайна (`PipelineSecurityContentFilter`); второй копии
  логики быть не должно.
  `engine/security/secret-files.ts` — политика «файлы и каталоги секретов» (`isSecretFileName`/`isSecretDirectoryName`; список имён и каталогов + шаблоны `.env*`/`credentials*`/`secret(s)*`/`service-account*`/`id_*`/`*.pem|key|p12|pfx|jks|keystore|ppk|kdbx`/`*.tfstate*`; отдаётся плагину через `facade.security`, т.к. сканер расширений блокирует бандл за упоминание имён секретных файлов); слой доступности (`engine/permission/availability.ts`, ось `ToolAccess` — ADR-070: `allow`/`ask`/`deny`/`unavailable(mode|role|dependency|workspace)`) учитывает причины `dependency` — нет внешней программы тула (`engine/tools/runtime-deps.ts`, ADR-078; источник — порт, ADR-077 шаг A) — и `workspace` — не задан рабочий каталог проекта для file/shell/git-тулов (`isWorkspaceDependentTool`, ADR-075; исключения — `WORKSPACE_FREE_TOOLS`: `ssh_keys_list`, ресурс инстанса, ADR-076); деталь недоступности (`ToolAvailability.detail` — «в пуле: N из M») доходит до текста deny в `evaluator.ts` и до модели через `UnavailableTool.detail` (`engine/context/state-messages.ts`); `security/crypto.ts` — AES-256-GCM и мастер-ключ секретов, `security/rotate.ts` — ротация мастера (ADR-076).
- `engine/context/*` — `ContextBuilder`, `ContextOptimizer` (два режима сжатия — суммаризация и компактизация, ADR-119), `ContextConfig`, интервью (статус — поле `ProfileData.interviewCompleted`; блок `[INTERVIEW]` — только первое сообщение сессии от пользователя при незаполненном профиле и доступном агенту `profile_update`, гейт `interviewEligible`).
  `ContextConfig.getMaxStepsPrompt(language)` — требование «только текст» для
  финального шага-отчёта по лимиту шагов — у **саб-агента** (`run-cycle.ts`) и **основного** агента
  (`orchestrator.ts`; общий модуль сборки — `engine/llm/max-steps.ts`, `prompts/system/MAX_STEPS.{lang}.md`;
  override — `{dataDir}/user/system/MAX_STEPS.{lang}.md`; пустая строка, если файла нет — тогда
  встроенный fallback `MAX_STEPS_FALLBACK_PROMPT`).
  Системный промпт (ADR-070): `composer.ts` — `SystemPromptComposer` (единственная точка сборки
  промпта основной сессии и саб-агентов: `compose()` идемпотентно собирает из состояния, `manifest()` —
  манифест источников; типы `ComposedPrompt`/`PromptBlock`, **`PromptBlockProvider`-шов**
  (`{ key, tier, order, load(ctx) }` — точка `promptBlocks`, ADR-090; имя `ContextSource` из
  `shared/types/provider.ts` — метаданные модели, к промпт-блокам отношения не имеет));
  `prompt-blocks.ts` — тиры `stable`/`context`/`volatile` и детерминированная склейка
  (`sortPromptBlocks`/`joinPromptBlocks`); `prompt-state.ts` — состояние промпта per-agent
  (`agentKeyOf`/`DEFAULT_AGENT_KEY`, `buildPromptState`/`computeExpected`/`validateExpected`, запись
  `session.promptStates[agentKey]` только при смене generation); `state-messages.ts` — chronological
  state-сообщения (`mode_change`/`plan_updated`/`todos_updated`/`agent_switch`, `syncStateMessages`,
  обёртка `<system-state type="…">`, `UnavailableTool`). **State-сообщение — снимок, а не хроника:**
  изменилось содержимое — `syncStateMessages` возвращает дескриптор `updated`, а применяет его
  `applyStateMessageSync` точечной мутацией (`mutateMessage`, контент + `parts`), новое сообщение
  дописывается только когда обновление невозможно (чужой `origin`/`remote:`-id, сбой записи) —
  тогда предыдущая копия помечается `disabled: true`. Объём ограничен
  `STATE_MESSAGE_MAX_CHARS` (32 000) и `STATE_ITEM_DESCRIPTION_MAX_CHARS` (200) с хвостом-подсказкой
  на `plan_read`/`todo_list`. Мягкий гейт «утверждает действие без tool-вызовов»: ключ
  `turn.tool_error_remark` (i18n ядра, одноразовая ремарка после ошибки инструмента, в историю не
  пишется). Блок инструкции по памяти — **плагинный** (ADR-160): `plugin.<имя>.guide` (tier context, order 25) регистрируется провайдером памяти (у `synth-memory` — `plugin.synth-memory.guide`), а ядро собирает его только для выбранного политикой провайдера (`composer.ts`); имена тулов в тексте блока — плейсхолдеры `{{tool:<local>}}` (подстановка `engine/context/plugin-tool-placeholders.ts`, fail-closed: неразрешённый плейсхолдер → блок не добавляется); ядровых `prompts/system/MEMORY.{ru,en}.md` и резолвера `context/memory-availability.ts` больше нет. Блок `environment` (`prompts/system/ENVIRONMENT.<kind>.{ru,en}.md`, stable) добавляется **всегда**
  и описывает среду исполнения: `inline` (standalone/hybrid), `remote-instance` (общий пул на
  инстанс, смонтирован весь workspace) или `remote-project` (пул на проект/сессию, только его
  каталог; браузер — отдельный контейнер). Вид вычисляет оркестратор (`resolveExecutionEnvironmentKind`:
  mode + pooling) и передаёт через `ComposerContext.environmentKind`; override —
  `{dataDir}/user/system/ENVIRONMENT.<kind>.{ru,en}.md`.

  Блок **`content.rules`** (`prompts/system/CONTENT_RULES.{ru,en}.md`, stable, order 12 —
  сразу после `role`, до `additional`) — правила защиты от prompt injection. Он **один**:
  ролевые промпты (`prompts/roles/*`) этих правил не содержат, дублировать секцию в роль
  нельзя. Гейты: `ComposerContext.contentRulesEnabled !== false` (значение вычисляет
  оркестратор из `securityConfig.promptInjection.enabled`, шаг пайплайна — из
  `securityContentFilter.getConfig()`; выключение защиты снимает и блок) и непустой текст
  правил. Наличие инструментов в запросе гейтом **не** является: в основном ходе composer
  собирается до `select()`, и блок иначе не попадал в промпт. Блок подключается и при
  `session.settings.systemPrompt` override (он в `extraBlocks`).
  Загрузчик — `ContextConfig.getContentRules()` (порт `ContextFileRepository`;
  `getRules` оставлен `@deprecated`-алиасом). Саб-агенты получают те же правила в своей
  сборке системного промпта (`task`/`task-resume`).

  Блок **`background`** (`prompts/system/BACKGROUND.{ru,en}.md`, тир `context`, order 26,
  ADR-145) — правило фоновой работы модели: «уведомление придёт само, не опрашивай статус,
  продолжай независимое или заверши ответ, не отчитывайся до уведомления, остановка —
  `process_stop`». Включается только при включённой фоновой работе **и** непустом файле
  (гейт `backgroundAvailable` в `ContextBuilder`); override — `{dataDir}/user/system/BACKGROUND*.md`
  через порт `ContextFileRepository`. Правило живёт **здесь**, а не в результатах тулов:
  текстов результатов **шесть** — `background.started.process` (`{id}`, `{log}`) и
  `background.started.subagent` (`{id}`) для агентского запуска (`background: true`),
  `background.detached.process` (`{id}`, `{log}`) и `background.detached.subagent`
  (`{id}`) для **ручного** перевода (кнопка «В фон», `ctrl+b`,
  `POST /sessions/:id/background`), `background.detached.process_message`
  (`{id}`, `{log}`) и `background.detached.subagent_message` (`{id}`) для авто-detach
  из-за нового сообщения пользователя; текст перевода объясняет причину, причины
  получают собственные ключи.

  Специализированные промпты debug-эха и
  `SUMMARIZER.{lang}.md` идут мимо Composer (inline). Манифест: system-блоки в реальном порядке +
  запись `tools` (`source: 'tools'`, в конце тира `stable`), слой плагинных тулов
  `plugin.tools` (ADR-090: `volatile`, сразу после `tools`, **вне** кэшируемого stable-префикса —
  состав плагинов меняется в runtime; запись появляется только при непустом составе) и
  `mcp.tools` (MCP, `volatile`), `PromptHistoryInfo` — слой истории
  (`_buildPromptHistoryInfo` зеркалит `_sessionMessagesToLlm`).
  Профиль/интервью в промпте резолвит единый `_resolveProfile(userId)` (`loadProfile(userId) ??
  getProfileByUsername(userId)`; `session.userId` — username, профиль ключуется по id-UUID); `profilesStore`
  проброшен и в standalone `ContextBuilder` (`server/app.ts`, `server/chat.ts`).
  **Реестр блоков промпта (PROP-090 §«Точка `promptBlocks``, Ф3а).**
  `engine/context/prompt-block-registry.ts` — `PromptBlockRegistry`: реестр провайдеров блоков
  системного промпта; `register()` — **fail-closed** (пустой ключ / нечисловой `order` / занятый ключ /
  тир `stable` → `PromptBlockRegistrationError`), возвращает **disposer** (идемпотентный);
  `unregister`/`get`/`list`/`size`/`clear`. Провайдер (`PromptBlockProvider`,
  `shared/src/types/prompt-blocks.ts`) вызывается композером **раз в ход**; тир ограничен
  `context`/`volatile` **на уровне типа** — `stable` запрещён (граница prompt-cache, ADR-070 §2.1).
  Блоки провайдеров добавляются в `SystemPromptComposer._collectProviderBlocks` — **тот же** массив
  блоков, что и встроенные (один манифест, одна склейка, одна сортировка по тирам); при
  `session.settings.systemPrompt` (override) блоки **не добавляются**.
  Правила: ошибка провайдера → `warning` в лог, блок пуст, **ход не падает**; пустой результат →
  `status: 'empty'`; содержимое длиннее бюджета → хост обрезает (голова+хвост, свой маркер усечения
  без `read_file`) и ставит `status: 'truncated'`. **Бюджет символов блока** —
  `plugins.promptBlockMaxChars` (дефолт 4 000 — `DEFAULT_PROMPT_BLOCK_MAX_CHARS` в `shared`).
  **Контекст хода** (`PromptBlockContext`): `sessionId`/`agentRole`/`language`/`projectId?`/`mode` +
  `query?`/`turnId?`/`timestamp?`; `query` — **только текст сообщения пользователя** (не системные и не
  state-сообщения, не отключённые — `resolveTurnQuery`, `engine/orchestrator/prompt-info.ts`); история
  сессии наружу не отдаётся. Инвалидация состояния промпта: блоки провайдеров лежат вне тира
  `stable`, поэтому трек ведётся отдельно (`PromptBlock.source='provider'` →
  `PromptBlockState.provider`, `isBlockChanged` — как у блока `instructions`).
  Регистрация из плагина — `PluginFacade.registerPromptBlock` (`engine/plugins/activation.ts`,
  реализация — `PluginHost`): при отказе — предупреждение в лог, активация плагина не падает.
  Проектные инструкции (ADR-069): `instructions.ts` — `ProjectInstructionsResolver`
  (merged chain `git root → … → workspace`, кандидаты `AGENTS.override.md` > `AGENTS.md` >
  `agents.md` > `CLAUDE.md` (opt-in) > `CONTEXT.md` (deprecated); дедуп sha256;
  provenance `--- from … ---`; `waterFillAllocate` + `truncateHeadTail` с маркером `read_file`;
  `resolveInstructionsCap` — динамический кап; `config.sources` `before`/`after` + URL-fetch
  с TTL-кэшем `{dataDir}/instructions-cache`; `project-trust` (`skills.trustedProjectDirs` +
  авто-trust `workspacesRoot`) и install-tree guard; блочный резолвер `buildInstructionsInfo`/
  `createInstructionsInfoResolver` — снимок для `GET /api/v2/context/instructions`),
  `lazy-instructions.ts` — `LazyInstructionsLoader` (tool-result догрузка: `LAZY_TRIGGER_TOOLS`,
  `extractLazyTargetDir`/`extractShellDir`, ≤`lazy.maxAncestors` внутри workspace,
  `LAZY_INSTRUCTIONS_PREFIX`, реестры `loaded`/`claims` + sha256; резолвер stateless,
  состояние per-session — в оркестраторе, `seed()` инициализирует `loaded` из merged chain).
  Резолвится оркестратором и отдаётся composer'у как блок `instructions` тира `context`
  (ADR-070); per-turn мемоизация — `_resolveProjectInstructions(turnId)` в `engine/orchestrator.ts`.
  Уведомление об обрезке: ассеты `prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md` (override —
  `{userDataDir}/user/system/`), блок `instructions.truncated` (order 14) перед `instructions`
  (order 15) при `status:'truncated'`; в lazy — в начало блока; маркер перечисляет вырезанные
  разделы. Лимиты — два уровня: инстансные дефолты 10 000/3 000/524 288
  (`GET/PUT/DELETE /api/v2/settings/instructions`), проект перекрывает `maxChars`/`lazyMaxChars`
  (`Project.instructions`, `/api/v2/projects/:id/instructions`); приоритет проект > runtime >
  config > default (`resolveEffectiveInstructionsLimits`). Гейт — `pnpm agents:budget`.
- `engine/file-signature.ts` — ADR-069 (R5) / ADR-126: `filesSignature`/`dirsSignature`
  (`id:floor(mtimeMs):size`, отсутствующий кандидат — маркер `!`) для ленивой инвалидации
  кэшей (общий со скиллами).
- `engine/agents/*` — `AgentRegistry`, определения агентов, режимы, нормализация;
  `createAgentRegistry(toolRegistry, overridesDir)` — встроенные агенты + merge с файловым
  каталогом `{dataDir}/agents`; `registerStoredAgents(registry, agents)` — регистрация
  агентов из **стора** (ADR-096) в реестр при старте (merge как в `GET /api/v2/agents`:
  override встроенного выигрывает, custom регистрируется, `isOverridden: true`). Нужно,
  потому что при `storage.backend=postgres` стор агентов — БД, а `createAgentRegistry`
  читает только каталог: без этого агент, поставленный пакетом расширения (ADR-086),
  после рестарта не резолвился в Router (`agentTemplate` → `null`, сессия не создавалась).
  Вызывается в `server/app/deps.ts` и `backend/app/deps.ts` (обе сборки — async).
  **Миграция прежнего набора ролей** (`migrations.ts`, `LEGACY_AGENT_ROLE_ALIASES`:
  `pm`→`leader`, `developer`→`fixer`, `qa`→`tester`, `analyst`→`researcher`,
  `auditor`→`security-auditor`) — `migrateLegacyStoredAgents(store)` вызывается там же
  **до** `registerStoredAgents`: в сторе оставались полные копии прежних встроенных
  агентов (PM-идентичность/права при подменённом `contextFile`), из-за чего в списке
  жили две роли, а старая работала с чужими правами. Переносятся только пользовательские
  настройки (`enabled`/`provider`/`model`/`temperature`/`topP`/`topK`/`reasoningLevel`/`groups`),
  остальное — из встроенного определения целевого агента; существующая целевая запись не
  перетирается, устаревшая удаляется, вызов идемпотентен. Runtime-алиас —
  `ChatOrchestrator._resolveEffectiveAgentRole` (метка `session.settings.agentRole`
  остаётся исторической). Полнота ролевых файлов (RU+EN на каждый `contextFile`) —
  тест `definitions.test.ts` (падает при переименовании роли без правки агента).
  **Классы агентов:** `admin`/`devops` — `primary`+`subagent` (`maxSteps: 100`), чтобы
  `leader` мог делегировать инфраструктуру (CI/CD, деплой) и серверные задачи
  (systemd, пакеты, сеть, диски) через `task`; `assistant`/`leader` — только `primary`
  (у `assistant` capability `user`/`profile_update`, `leader` — сам не вызывается как
  сабагент, без рекурсии). **`leader` получает все capability, кроме `user`**
  (`profile_update`), включая запись (`file_write`/`git_write`), `shell`, `pipeline` и
  `schedule`: крупные изменения он делегирует исполнителям, сам делает быстрые проверки
  и мелкие правки (промпт `LEADER.{ru,en}.md` согласован с этим набором).
  `title` — `system`. Список сабагентов берётся из определений (`AgentRegistry.getSubagents`),
  отдельного статического перечня нет.
- `engine/authority/*` — ADR-106: слой полномочий (модель — `shared/types/authority.ts`).
  **`activation.ts`** — активация контента `provides.authority` пакета в **политику инстанса**
  (чистые функции; запись делает `server/routes/packs.ts`): активация — при одобрении пакета
  (`POST /packs/:name/approve`), снятие — при `DELETE /packs/:name` (идемпотентно, роли/привязки
  другого пакета остаются). Правила: **пересечение** с потолком инстанса (не дарование),
  **trust-floor** (мутирующие гранты — только при trust ≥ `trusted`; мутирующим считается всё,
  кроме `read` — признаку пакета не доверяют), **политика — источник истины** (роль из политики
  контентом не перезаписывается), **валидация, а не каст** (манифест проверяется до активации).
  Ось `agent` резолвера берёт роли агента из `policy.agents[]` (связи из контента пакета).
  **Политика — снимок при старте процесса**: резолвер собирается в `server/app/deps.ts` /
  `backend/app/deps.ts` из прочитанной политики; изменение после старта (в т.ч. активация
  контента) видно **только после рестарта** (инвариант 24).
  **Периметр цели** `target.ts`/`compile.ts`/`security/trust.ts` — `workingDir` + `allowedRoots`
  (ADR-114): путь в корне проекта — `path` (не `outside`), `ref` — от того корня, где лежит путь;
  тул `patch` учитывается по `edits[].file_path` (общий `extractPathParams` в `permission/groups.ts`).
- `engine/mcp/*` — `McpClient`/`McpManager`, настройки MCP; `executor-mcp-source.ts` +
  `executor-mcp-client.ts` — состав MCP-серверов пула исполнителей и вызовы их инструментов
  поверх HTTP API исполнителя (ADR-077, шаг B2): TTL снимка 120 с, а **неудачный** discovery
  (404/сеть/таймаут) повторяется через `EXECUTOR_MCP_SOURCE_RETRY_MS` (15 с) — иначе backend,
  стартовавший раньше пода исполнителя, «запоминал» пустой состав на весь TTL; успешный
  пустой ответ — валидный снимок и живёт до TTL.
  **Auto-reconnect MCP-сессии (ADR-131):** `McpClient.callTool` при transport-ошибке истечения
  сессии (`Session not found`/`not initialized`/404-session) делает `disconnect → connect` и
  **один** повтор; параллельные вызовы делят один reconnect-цикл. `synth_mcp_reconnect` —
  ручной путь (refreshServer + register). Tool-level `isError` с таким текстом reconnect не
  запускает. **Read-only hybrid awareness (ADR-131):** discovery-тулы получают `getRemoteClient`
  через `extra` и сливают локальный/удалённый миры проектов/сессий (`origin`, `remote:` id),
  `project_attach` запрещает cross-instance.
  **Вложения MCP-результата (ADR-115, протокол исполнителя 5):** `McpClient` (stdio/HTTP) и
  `ExecutorMcpClient` раскладывают `content` на текст и нетекстовые блоки
  (`collectMcpContent`: `text`/`resource.text` → текст, `image`/`audio`/`resource.blob` →
  `McpToolResult.attachments` в base64), `McpManager` пишет их через `AttachmentService.upload`
  и отдаёт `ToolResult.attachments` ссылками (дедуп по `blobPath`); транспортные капы — 25 МиБ
  на файл и 20 МиБ на вызов, `isError` → без вложений. Исполнитель ≤ 4 поля не отдаёт —
  результат остаётся текстовым, вызов не падает.
  **`idle` = «ещё не поднят», а не «недоступен»** (ленивый старт исполнителя: сервер
  поднимает `GET /mcp/tools`, а `GET /mcp/servers` только показывает состояние): источник
  активирует сервер вызовом `/mcp/tools` и перечитывает `/mcp/servers` (после активации
  сервер `up`); ошибка активации не ломает снимок — сервер помечается `down` с причиной,
  остальные сохраняются, повтор через 15 с (не TTL). Иначе первый ход агента после раскатки
  исполнителя шёл без браузерных инструментов (тулы появлялись только к следующему ходу).
  Состав исполнителя обновляется **до** расчёта MCP-скоупа хода
  (`engine/orchestrator/phases/process-setup.ts` → `refreshExecutorServers`): иначе сервер,
  найденный в этом ходе, не попадает в список подключаемых (`ensureToolsLoaded`) и первый
  ход остаётся без тулов. В `inline` источника нет — поведение прежнее.
- `engine/skills/*` — discovery/реестр/каталог/загрузка/CRUD скиллов (ADR-126);
  гейты уровней (system/project/session) — `scope.ts` (`resolveSkillAvailability`,
  `skill.scope_disabled`), сид новых проектов — `seed.ts` (мастер `disabled` +
  `disabledForNewProjects`); ленивая инвалидация кэша по mtime/size — `watcher.ts`;
  per-skill права `permission.rules.skill` (allow/deny/ask + glob, наследование) —
  `permission/evaluator.ts`/`derive.ts`.
  **Формат `SKILL.md` (spec):** Markdown + толерантный YAML-frontmatter
  (`shared/src/skills/frontmatter.ts`, js-yaml; невалидный YAML → `issues` без throw,
  неизвестные ключи → `SkillMeta.extra`). Обязательные — `name` (1–64, `^[a-z0-9]+(-[a-z0-9]+)*$`, совпадает с
  именем каталога) и `description` (1–1024); опциональные — `license`, `compatibility`,
  `metadata`, `allowed-tools` (advisory), `when_to_use`, `model`, `agent`, `argument-hint`,
  `user-invocable` (default `true`), `disable-model-invocation` (default `false`);
  `metadata.synth.*` — `tags`, `category`, `related_skills`, `requires_capabilities`,
  `requires_toolsets`, `fallback_for_capabilities`, `agents`, `groups`, `scope`,
  `trigger`, `command`, `mode`. `invocation` — комбинация двух флагов: `both`/`user`/
  `model`/`none` (`scope.ts`). Невалидный скилл не попадает в реестр (ошибка в
  `GET /api/v2/skills?diagnostics=1`), discovery остальных не ломает. Встроенные
  (`builtin.ts`) объявлены в коде; скилл, у которого есть supporting-файлы, поставляется
  каталогом `prompts/skills/<name>` (копируется сборкой в `dist/prompts`, публикуется
  в npm; ADR-126 §15):
  `skill-creator` (вызов `$skill-creator`, capability-aware `file_read`/`file_write`),
  `synth-agents-md` (ADR-069: вызов `$synth-agents-md`; `/`-имя не нужно — `/init` остаётся встроенной
  командой; `file_read`/`search`/`file_write`), `synth-storage-recovery` (ADR-098 W5: вызов
  `$synth-storage-recovery`, read-only runbook), `synth-pipelines` (ADR-101: вызов `$synth-pipelines`,
  capability `pipeline`) и `synth-schedules` (ADR-051: вызов `$synth-schedules`, capability
  `schedule`) — последние два описывают агенту жизненный цикл пайплайна (спецификация →
  публикация → прогон → журнал, шаблоны инстанца) и расписания (cron/интервал → цель, ручной
  запуск, история срабатываний). `synth-instance` (ADR-131: вызов `$synth-instance`, trigger `auto`) —
  self-help инстанса/MCP/проектов/сессий; capability не требуется (при недоступности `synth_*`
  делегирует @admin/UI). `synth-html-report` (ADR-126 §15: вызов `$synth-html-report`, capabilities
  `file_read`/`file_write`, category `docs`, trigger `auto`) — единый аналитический отчёт в
  self-contained HTML (варианты, сравнение, рекомендация, риски, открытые вопросы); **единственный**
  builtin, поставляемый каталогом `prompts/skills/synth-html-report` — CSS/логотип/чекер читаются
  только тулом `skill` (`file_path`), файловым тулам base directory недоступен (вне периметра).
  Встроенные скиллы вызываются **только** `$name` (ADR-126 §3/§7):
  `metadata.synth.command` больше не создаёт `/`-команду и нигде не задаётся, поэтому прежнее
  требование уникальности их команд со slash-командами снято. Тесты — `engine/skills/*.test.ts`.
- `engine/commands/*` — slash-команды и bundles (ADR-126): `parser`/`template`/
  `discovery`/`registry`/`bundles`/`builtin`/`resolver`/`service`; резолвинг в core
  до LLM, событие `command.invoked`; per-command права `permission.rules.command`;
  каталог `/`-команд — **только** builtin/template/bundle (скиллы в него не входят,
  ADR-126 §7; `GET /commands` и `/`-автокомплит их не отдают, `/skills` показывает `$name`);
  локальные builtin-ответы — `Message.ephemeral` (вне LLM-контекста); inline shell
  (`` !`cmd` ``) — opt-in через `execute_shell`; `/summary` и `/compact` — ручное сжатие
  контекста (ADR-119, ADR-126 §1), профиль передаётся `compressionMode`; встроенная `/init`
  (ADR-069) — prompt-команда генерации/обновления `AGENTS.md` (`INIT_INSTRUCTION_PATH`);
  встроенная `/review` (ADR-126 §1) — prompt-команда ревью **изменений кода** в
  git-репозитории (`renderReviewPrompt`): без аргумента — незакоммиченные изменения,
  аргумент — commit/branch/PR; гейта в ядре нет — если git/workspace/diff нет, модель
  сообщает, что ревью недоступно, и не выдумывает изменения (в отличие от `/init`,
  `/review` не притворяется универсальным ревью).
  **`dollar-skills.ts` — `$`-вызов скилла в тексте сообщения (ADR-126 §3):**
  `resolveDollarSkills` (`{prompt, skills, unavailable}`) — общий лексер
  `engine/input-surface/parser.ts` (`$name`, code-блоки игнорируются), дедуп по id с сохранением
  порядка; гейты — ADR-126 §9 trust, §11 scope, §3 `user-invocable`, §9 binding,
  §10 capabilities, §10 `permission.rules.skill` —
  недоступный скилл не грузится, а попадает в `unavailable`. Вызов — из раннего пути
  (`engine/orchestrator/command-handlers.ts`, `handleDollarSkills`; точка вызова фазы —
  `orchestrator/phases/process-early.ts`): **только обычное user-сообщение,
  не `/`-команда** (в шаблонах `$ARGUMENTS` — не токен скилла); тело скилла (`<skill_content>`)
  добавляется к сообщению (исходный текст сохраняется, медиа-части — нет), событие
  `skill.invoked` (`source:'user'`). Тесты — `engine/commands/dollar-skills.test.ts`,
  `engine/orchestrator-dollar-skills.test.ts`; общий прогон — `engine/commands/*.test.ts`.
- `engine/snippets/*` — ADR-126 §4: сниппеты `#name` (3 уровня `instance`/`project`/`user`,
  приоритет `user > project > instance`, канон важнее алиаса). `discovery`/`registry` — файловый
  discovery `*.md` + trust проекта (как у команд/скиллов), `expand` — один проход без рекурсии,
  лимиты 15/64 КБ, code-блоки не трогаются; `service` — list/get/expand/create/update/delete,
  атомарная запись. HTTP — `server/routes/snippets.ts` (`createSnippetRoutes`, RBAC: instance —
  ADMIN, user — self, project — OWNER/EDITOR); раскрытие — в `POST /sessions/:id/prompt` до очереди.
  Тесты — `engine/snippets/*.test.ts`, `server/routes/snippets.test.ts`,
  `server/routes/sessions-snippets.routes.test.ts`.
- `engine/scripts/*` — ADR-126 §5: реестр скриптов проекта. `types`/`parser` — декларация
  `.synth/scripts/<name>.md` (tolerant frontmatter: `description`/`run` обязательны; `args`,
  `cwd`, `background`, `timeout` (**в секундах**, 1…86 400; по умолчанию сутки), `requires`,
  `env`, `shell`, `ready` — опциональны; невалидная
  декларация запись не создаёт), `discovery` — приоритет project > `{dataDir}/scripts` >
  `config.scripts.paths`, trust-гейт и `shadowed`/`untrusted` как у команд,
  `listUndeclaredExecutables` — диагностика «файл без декларации»; `args` — `splitScriptArguments`
  (кавычки/экранирование, без shell-подстановок); `service` — `ScriptService.list/get/run`
  поверх `ProcessService` (форма `argv` без `sh -c` для файла, `shell: true` — shell-строка +
  `SYNTH_ARGS`/`SYNTH_ARG_<n>`; `cwd` — containment периметра; `background: false` — семантика
  вызывающего, пока не реализовано). Права — `permission.rules.script` (glob по имени, `deny`
  скрывает); запуск человеком не будит агента (`origin:'user'`). HTTP — `server/routes/session-scripts.ts`
  (`createSessionScriptRoutes` монтируется **внутрь** `createSessionRoutes`, доступ решает
  prefix-guard, `remote:`-сессия форвардится); вход `!name args` — `engine/input-surface/parser.ts`
  (`ParsedInput.scriptRun`, только первый токен) и `engine/orchestrator/command-handlers.ts`
  (`handleScriptRun`, без хода LLM, локальный ответ через `finishLocalCommand`; гейты plan /
  внешний канал / trust / deny). Тулы — `engine/tools/scripts.ts` (`script_list`/`script_run`,
  capability `shell`, группа `script`). Тесты — `engine/scripts/*.test.ts`,
  `engine/orchestrator-script-run.test.ts`, `server/routes/session-scripts.test.ts`.
- `engine/input-surface/*` — ADR-126 §2/§2.1: общий лексер `@`/`$`/`#` (`parser.ts`, code-блоки,
  экранирование, span'ы) и `@user`-разбор (`user-mentions.ts`: участники сессии/проекта →
  `resolveMentionableUsers` → `validateExplicitMentions` → `resolveUserMentionSplit`; первое `@user`
  делит текст на агентскую часть и user-directed хвост). Приём — `POST /sessions/:id/prompt`
  (хвост в историю + `message.mentioned`, без очереди/хода); контекст — `prompt-info.ts`
  (`LlmHistoryOptions.trigger`, `ord`/`seq`/`createdAt`). Тесты — `engine/input-surface/parser.test.ts`,
  `server/routes/sessions-user-mentions.routes.test.ts`.
- `engine/tools/*` — `ToolRegistry` + встроенные тулы (fs, shell, git, search, web,
  plan, todo, project, task, skill, profile_update, вложения `attach_workspace_file`/
  `save_attachment`/`send_attachment`, каталог `list_models`, метаданные SSH-ключей
  `ssh_keys_list`). **Self-help (ADR-131):** `instance.ts` — `synth_info`/`synth_mcp_list|test`
  (read, capability `instance`), `instance-mcp.ts` — `synth_mcp_add|update|remove|enable|reconnect`
  (write, plan блокирует), `instance-agents.ts` — `synth_agent_list|get` (read) и
  `synth_agent_save|delete|enable|import` (write, только ADMIN: `instance-auth.ts` —
  `isInstanceAdmin`: роль `ADMIN` или локальный владелец standalone; capability/группа
  `agents`, plan блокирует write-имена); данные — те же, что у `/api/v2/agents` (стор
  `DocumentRepository<AgentDefinition>` из `extra.agentStore`, роль — портом файлов
  контекста), `import` читает markdown портом исполнения и не теряет права молча
  (несопоставленные `permissions` — предупреждения),
  `project-query.ts`/`session-manage.ts`/`project-resolve.ts` —
  `list_projects`/`get_project`/`list_sessions`/`get_session_info`/`session_rename`;
  `get_session_info` дополнительно отдаёт блок **`execution`** (ADR-135/PROP-135): режим
  и режим пула (`mode`/`pooling`), эффективные профили сессии (`session_profile` —
  из `ctx.extra.executionProfile`/`executionBrowserProfile`) и каталог профилей инстанса
  (`profiles`: `class`/`default`/`browser_default`/`running`/`state`; ≤ 30 записей,
  лишнее — `truncated`) с состоянием пулов **текущей области** (ключ `poolKeyString`:
  `project:<id>:`/`session:<id>:`/`instance:`; чужие области не учитываются) — без адресов
  и токенов пулов; сбой провайдера пулов → `pools_error`, тул не падает;
  `project_attach`
  принимает `projectId` **или** `project` (id/точное имя; при неоднозначности — кандидаты).
  `instance-sessions.ts` — `synth_sessions_active` (снимок работы инстанса: только метаданные
  и счётчики, ≤ 50 записей) и `synth_session_stop|resume` (владелец или `isInstanceAdmin`;
  «Стоп» — **общая** семантика с роутом `POST /:id/abort` через вынесенный
  `sessions/turn-abort.ts`, возобновление — цикл саб-агента либо служебное `resume_notice`
  в очередь, новой сессии не создаёт).
  `instance-diagnostics.ts` — `synth_session_inspect`/`synth_permission_journal`/
  `synth_session_pending`/`synth_session_history` (capability/группа `diagnostics`, только
  чтение — в plan разрешена): эффективные `permission.rules` с источником ключа
  (`session`/`parent`/`instance`) и источником `askTimeoutMs` (резолв —
  `engine/permission/effective.ts`), журнал решений `scope:'permission'` (читается
  `before` **и** `after`: `revoke` пишет данные в `before`), ожидания из порта
  `pendingApprovals`, сводка хвоста истории (текст — только по `include_text`, с лимитами).
  Доступ — владелец сессии **или** `isInstanceAdmin` **или** роль `AUDITOR`; список снимков
  для elevated идёт через `SessionManager.listSessions`, иначе — `listVisibleSessions`;
  секретов и текста сообщений в снимках нет.
  Атомарная мультифайловая правка — `patch` (`patch.ts`):
  JSON-массив `edits[]`, 1..50 правок за вызов, **всё-или-ничего** — все правки
  проверяются и применяются в памяти до записи, при любой ошибке ни один файл
  не меняется; запись атомарна по файлу (tmp в том же каталоге → rename), при сбое
  посередине — best-effort откат оригиналов; бинарный файл, не-обычный файл,
  превышение размера и абсолютный путь вне периметра — отказ. **`op` в правке**
  (`update` | `add` | `delete` | `rename`): `update` — `file_path`/`old_string`/
  `new_string`/`replace_all` (прежний вызов без `op` — валидный `update`,
  обратная совместимость), `add` — `file_path`/`content`, `delete` — `file_path`,
  `rename` — `from`/`to` (цель в новом каталоге создаётся). Фазы чтения/расчёта/
  записи и отката идут **под per-path локами** (`file-lock.ts`) — две параллельные
  правки одного файла не теряют друг друга. Пути правки собирает `extractPaths`
  permission-слоя (`file_path`, а у `rename` — `from` **и** `to`: file-паттерны,
  `external_directory`, `protected_paths`); в `fs.changed` переименование отдаёт
  оба пути. Итог — `fs.patch_summary` (`added`/`updated`/`deleted`/`renamed`) и
  строки по файлу (`fs.patch_file_line`/`_added`/`_deleted`/`_renamed`).
  **Запись файлов — общие модули `engine/tools/`:** `line-endings.ts`
  (`detectLineEndings`/`toLfView`/`fromLfView` — стиль файла `lf`/`crlf`/`mixed`;
  сопоставление правки идёт в LF-виде, `\r\n` сохраняются, mixed → отказ
  `fs.mixed_line_endings` без изменения файла), `atomic-file-write.ts`
  (`writeFileAtomic` — tmp в том же каталоге → `rename`: права существующего файла
  сохраняются, симлинк разыменовывается (пишем в цель, а не заменяем ссылку), tmp
  убирается при сбое; при `EACCES`/`EPERM`/`EROFS` на создании tmp — фолбэк на
  прямую запись цели, атомарность в этом краевом случае не гарантируется),
  `file-limits.ts` (`MAX_TOOL_FILE_BYTES` — 5 МиБ; общий предел для
  `write_file`/`edit_file`/`patch`, у `patch` — свой ключ `fs.patch_too_large`).
  Гейты `write_file`/`edit_file`: бинарный файл (`fs.write_binary`/`fs.edit_binary`),
  превышение размера (`fs.file_too_large`), отсутствующий файл у `edit_file`
  (`fs.file_not_found` — graceful-отказ вместо ENOENT); `edit_file` отказывает **до
  чтения** на `old_string === new_string` (`fs.no_changes`, сравнение по LF-виду) и
  пустом `old_string` (`fs.empty_old_string` — при `replace_all` он вставлял текст
  между каждым символом и портил файл). `patch` — те же CRLF-гейты
  (`fs.mixed_line_endings`) и `fs.no_changes`, запись атомарная через общий
  `writeFileAtomic` (откат оригиналов при сбое посередине). Реестр держит **три слоя** по
  `ToolDefinition.source` (`builtin` | `mcp` | `plugin`, ADR-071 §2.1 + ADR-090):
  `registerPlugin(tool, pluginName, opts?: { trust })` — единственный путь регистрации плагинного тула,
  **атомарная** валидация с отказом `invalid_name`/`invalid_definition`/`invalid_capability`/`name_conflict`;
  `opts.trust` (уровень установки из фасада) пишется в аддитивное `ToolDefinition.pluginTrust` —
  по нему матрица доверия IPI (`engine/security/tool-content.ts`) решает, оборачивать ли результат;
  имя всегда `plugin_<ns>_<tool>` (namespace — из `manifest.name`, хелперы в
  `shared/types/plugin-tools.ts`: `pluginToolFullName`/`pluginToolLocalName`), capability `mcp`
  (слой MCP) и `runtime` (примитивы ядра неотключаемы админом) зарезервированы, пустой набор
  capabilities — отказ. Выборка по слоям — `selectForSession` → `{ builtin, plugin, mcp }`
  (склейка промпта — `builtin → plugin → mcp`; слой `plugin` отражается в манифесте промпта
  отдельной записью `plugin.tools` — ADR-090, volatile, вне stable-префикса),
  `listPlugin(pluginName?)`/`pluginLocalNames()`;
  `deregister`/`deregisterByCapability` работают с плагинными как с обычными.
  git-тулы принимают необязательный `repo_path`
  (containment внутри `project.workspace`), SSH-окружение — `engine/tools/git-ssh.ts`
  (ADR-076; ошибки — `sshkey.env_failed`). **Таймауты git-тулов — по классу операции:**
  read-only (`status`/`diff`/`log`/`show`/`blame`/`branch_list`) — 30 с
  (`GIT_READ_TIMEOUT_MS`), локальные изменяющие (`commit`/`checkout`/`stash`) —
  `git.localTimeoutMs` (дефолт 120 с), сетевые (`push`/`pull`) —
  `git.networkTimeoutMs` (дефолт 300 с); у всех git-тулов параметр `timeout`
  (**в секундах**, 1..600) перекрывает класс операции; истечение — отказ
  `git.timeout` с `metadata.reason='timeout'` и `metadata.timeout` (секунды)
  (а не «Command failed»). Пределы из
  конфига инстанца приезжают в `ctx.extra` (`gitLocalTimeoutMs`/`gitNetworkTimeoutMs`),
  env — `SYNTH_GIT_LOCAL_TIMEOUT_MS`/`SYNTH_GIT_NETWORK_TIMEOUT_MS`
  (подробности — `docs/CONFIGURATION.md` §`git`).
  **Файловые и поисковые тулы — паритет с
  opencode** (`fs-read.ts`, `search.ts`): `read_file` читает **потоком**
  (`createReadStream`+`readline`, память постоянна) страницу `offset`/`limit`
  (`offset` 0-based, дефолт и максимум — **2000** строк, жёсткий cap **50 КБ**
  вывода, строка ≤ 2000 символов с маркером), нумерация в выводе — исходная
  1-based (`N: …`, префикс только для чтения); бинарь определяется по первым
  8 КБ (NUL/доля непечатных) и возвращается ошибкой с подсказкой
  (`attach_workspace_file` для картинок/PDF, `execute_shell`+`file`/`xxd` для
  остального), путь-каталог отдаёт **листинг** (каталоги → файлы, размеры, те же
  лимиты, `metadata.type='directory'`); `metadata` —
  `{path,type,totalLines|totalEntries,offset,limit,truncated,bytes}`. `glob` — на
  `rg --files` (`cwd` = каталог поиска, `hidden`, `limit` 100/макс 1000,
  сортировка по имени, `.git` и скрытые без `hidden` отсекает общий фильтр
  `isIgnoredSearchPath` в `path-utils.ts`; **без исключений поиска** — перечисление
  отвечает на вопрос «что есть в проекте», а не «где искать совпадения»); `grep_files` — `literal`,
  `caseSensitive` (default true), `hidden`, `limit` 100/макс 1000 (лимит общий по
  строкам совпадений); **строка совпадения ≤ 2000 символов** — кап общий с
  `read_file` (`line-limits.ts`: `MAX_LINE_LENGTH`/`clampLine`, маркер
  `search.line_truncated`; применяется к тексту совпадения, счётчик
  `metadata.matches` остаётся реальным); оба тула — предел 30 с
  (`SEARCH_TIMEOUT_MS`), истечение —
  `tool.search_timeout` с советом сузить путь/шаблон. Оба тула объявлены зависимыми от `rg`
  (`TOOL_RUNTIME_DEP`). **Общий предел вывода** (`tools.outputMaxLines`/
  `tools.outputMaxBytes`; `applyOutputLimit` в `tool-execution.ts`) стоит **выше**
  лимитов тулов и **не отменяется** флагом `metadata.truncated` («тул усек
  результат по своему лимиту»): отключить предел тул не может (инцидент
  2026-11-08: `grep_files` с одной строкой в 236 КБ унёс в контекст модели
  243 КБ). **Маркер `metadata.outputBounded` («тул сам уложил вывод в общий
  бюджет») тоже не отменяет предел** — правдивость маркера не проверяется,
  решение принимает фактический размер вывода: в бюджете — результат как есть
  (маркер и счётчики тула сохраняются, второго маркера нет), за бюджетом —
  усечение, а `truncated`/`outputBounded` в metadata перезаписываются
  **фактическими** значениями (аудит 0.13.8, исключение
  `tool-output-cap-bypass-via-metadata`: поддельный маркер уносил 600 001 байт
  в контекст модели); маркер усечения тула
  (`metadata.truncationNote`) общий бунд не теряет — возвращает в конец
  (маркеров может быть несколько — `tailNote: string | string[]` в
  `output-bound.ts`; `toolTailNotes` в `tool-execution.ts` собирает
  `truncationNote` **и** `excludedNote`). **Исключения поиска по умолчанию**
  (`grep_files`): зависимости и артефакты сборки в вывод не попадают —
  `engine/tools/search-exclusions.ts` (`EXCLUDED_SEARCH_DIRECTORIES`:
  `node_modules`/`dist`/`build`/`out`/`coverage`/`.venv`/`venv`/`__pycache__`/
  `.next`/`.turbo`/`.cache`; `EXCLUDED_SEARCH_FILE_PATTERNS`: `*.map`/
  `*.min.js`/`package-lock.json`/`pnpm-lock.yaml`/`yarn.lock`/`*.lock`).
  Фильтр — **пост-фильтр по пути относительно корня поиска** (не `--glob`
  ripgrep: база негативной маски — cwd процесса, а не корень поиска), поэтому
  скрытые совпадения **считаются**: маркер `search.matches_excluded` в выводе +
  `metadata.excludedMatches`/`metadata.excludedCategories`/`metadata.excludedNote`.
  Явный путь важнее исключения: корень поиска внутри исключаемой области
  (`searchRootInsideExcludedDir`) → исключения не применяются вовсе.
  `glob`/`list_directory` не фильтруются (перечисление ≠ поиск совпадений).
  `execute_shell` принимает `cwd` (относительно рабочего
  каталога), оболочка — bash, большой вывод усекается маркером; **вывод для модели
  нормализуется** `stripTerminalAnsi` (`engine/terminal/output.ts`: ANSI/OSC, backspace,
  одиночный `\r`, «широкие» пробелы) — и в inline-, и в detach-пути (`shell-detachable.ts`,
  `stripShellStreams`; своей копии нормализатора нет); `metadata.ansi_stripped: true` —
  только если текст реально изменился, strip идёт **до** обрезки (`MAX_OUTPUT_LENGTH`),
  формат `--- stderr ---` и `exitCode` не меняются, лог фонового прогона остаётся **raw**
  (цвета рендерит UI); предел по умолчанию —
  120 с, параметр `timeout` (**в секундах**: foreground 1..600, background 1..86400;
  потолок задаёт режим исполнения, «без лимита» больше нет) его перекрывает; истечение —
  `tool.shell_timeout` с подсказкой (тот же контракт у detach-пути,
  `shell-detachable.ts`); фоновый запуск — по умолчанию сутки. Тул `task` (ADR-095 шаг 5) разбит на
  `engine/tools/task/*`: `tool.ts` (`taskTool`), `fork.ts` (fork/контекст-режимы ADR-026 +
  permissions), `child-session.ts` (создание/сообщения/события), `run-cycle.ts` (общий
  tool-loop `runSubagent`, используемый и `task-resume.ts`), `cycle-state.ts` (объект
  состояния цикла `SubagentCycleState` — все мутабельные накопления прогона/шага,
  ADR-095 шаг K2a), `phases/context.ts` (хелперы тела цикла: секреты/фильтр контента/
  задачи ребёнка/`todoMetadata`/бюджет восстановления/эффективные права),
  `phases/tool-plan.ts` (типы плана вызова) — тоже K2a, `phases/prepare-turn.ts` (K2b:
  фаза «подготовка хода» — `prepareTurn`/`PrepareTurnInput`/`PrepareTurnResult`, шаг-старт
  и инъекции steering, сжатие контекста, предохранитель бюджета, доставка медиа (ADR-115),
  сборка `requestMessages`; остановка прогона — результатом, не `break`),
  `phases/call-provider.ts` (K2c: фаза «вызов провайдера и разбор ответа» — `callProvider`,
  `CallProviderResult` (success|aborted|error с типом), носители `SubagentStream`/
  `SubagentProgress`, `resetSubagentStream`, `buildLiveSubagentUsage`: стрим/дельты,
  `tool_calls`, usage/`finish_reason`, публикация прогресса; retry-лестница — в цикле),
  `retry-policy.ts` и `queue-drain.ts`
  (K1), `prompt.ts`, `args.ts`, `types.ts`;
  `task.ts` — фасад-реэкспорт. **Управление сабагентом на ходу (ADR-149).** `args.ts` —
  `prompt`/`subagent_type` обязательны **только без `task_id`**; `delivery: 'steer'|'queue'`
  (default `steer`) применим к занятому ребёнку; `background` работает и с `task_id`. Фоновая ветка
  создаёт запись реестра с `projectId` сессии-владельца (`ctx.projectId` → `startSubagent`): без него
  прогон не попадает в проектную выборку `GET /processes?projectId=…` (detach и шелл-процессы
  передавали проект и раньше — дыра была только здесь). `tool.ts`
  (`continueChildSession`): свободный ребёнок — продолжение с текстом (`metadata.continuation`,
  обычное user-сообщение) либо прежним маркером `task.resume_marker` (путей без текста),
  `model`/`provider` переключают пару точечной мутацией `settings`, `subagent_type` при `task_id`
  агента **не** переключает (`task.agent_switch_unsupported`, сравнение с учётом алиасов);
  занятый — `deliverToBusyChild` (`steerInbox`/`pendingMessages`), ответ
  `{status:'steered'|'queued', child_session_id, pending_count}` без блокировки родителя.
  `run-cycle.ts` — `runSubagentWithQueueDrain`: после **успешного** прогона `takePendingMessages`
  (кап `MAX_CHILD_QUEUE_DRAIN = 5`) и **ровно один** проход продолжения; после провала/«Стопа»
  очередь не продолжается. Сабагент по-прежнему без `task`/`question` (`deny`).
  Тулы `task`/`task-resume` собирают промпт
  саб-агента (`resolveSubagentPrompt`) **только из файлов** — `prompts/subagents/<type>.{ru,en}.md`
  → `<type>.md` → `prompts/roles/<TYPE>.{ru,en}.md` → `<TYPE>.md`; поля промпта в определении
  агента (`AgentDefinition`) нет, фоллбека из JSON не существует (нет файла — пустой промпт;
  у встроенных `general`/`explore` файлы `prompts/subagents/*` обязательны — тест
  `engine/agents/definitions.test.ts`). Проектные инструкции (ADR-069) добавляются,
  кроме `task(skip_context_files=true)`. **Семантика как в opencode:** новый дочерний прогон
  получает системный блок `[SUBAGENT]` (`prompts/system/SUBAGENT.{ru,en}.md`, загрузчик —
  `ContextConfig.getSubagentNotice`) в начало system prompt; в user-сообщении и истории
  блока нет, продолжение `task_id`/resume его не получает; дефолт
  `context_mode: none` — свежий контекст; во всех режимах ребёнок получает
  `contextOptimization: 'compaction'` и `summarizationEnabled: false` (режим оптимизации
  контекста **родителя не наследуется**; собственная компактизация ребёнка — своя, ADR-128);
  `summary` — разовое сжатие истории родителя в системный промпт
  (`[PARENT SUMMARY]`, `PreparedChildSession.parentSummaryText`), без SUMMARY-сообщения
  в истории ребёнка (ADR-026, обновление 2026-10-29).
  **Сжатие ребёнка на границе шага (ADR-128).** Хук `tryCompactChildSession`
  (`engine/tools/task/child-compaction.ts`) вызывается в `run-cycle.ts` на границе шага прогона
  — **перед** предохранителем `agents.subagentMaxInputTokens` (тот срабатывает уже по
  сокращённому контексту); потолок `MAX_SUBAGENT_MID_TURN_COMPRESSIONS = 2` на прогон, текущий
  прогон не защищается, сжатие — не шаг. Шов сохранения резюме — `TaskExtra.saveSummary`
  (`engine/tools/task/types.ts`, тип `ForceCompressionDeps['saveSummary']`; пробрасывается в
  `SubagentResumeDeps` из `task-resume.ts`); без полного набора зависимостей сжатие ребёнка
  **пропускается** (fail-open) — прогон идёт как раньше, страхует предохранитель бюджета.
  После форка у ребёнка сбрасываются унаследованные runtime-флаги родителя —
  `summarizationPending` и `retry` (`engine/tools/task/fork.ts` → `resetForkRuntimeFlags`): они
  относятся к ходу родителя, а не к задаче ребёнка.
  **Список задач ребёнка — свой (ADR-129).** `todo_*` в цикле ребёнка пишут в **его**
  `session.todos`: в extra тулов кладётся `todoSessionId = childSessionId`
  (`engine/tools/task/run-cycle.ts`), а `extra.sessionId` остаётся родительским (события,
  `permission.ask`/`replied`, проектный/automation-скоуп). **Сессия тула ребёнка — его
  собственная:** `toolExecContext.sessionId = childSessionId`
  (`engine/tools/task/run-cycle.ts`), поэтому реестр блокирующих и фоновых прогонов, лог
  процесса, audit исполнений, терминалы и egress-журнал принадлежат ребёнку: перевод в фон в
  родителе (`POST /sessions/<parent>/background`) переводит `task`-прогон целиком (шеллы
  ребёнка — нет), а `POST /sessions/<child>/background` — его шеллы; `detachAll(parent)`
  прогонов ребёнка не видит. Родительскими остаются: события `child.*`/`permission.*` (в
  канал родителя), проектный и automation-скоуп (`project_*`, `get_project_info`,
  `session_manage`, расписания/таймеры, `save_attachment`), карта обфускации Gateway и
  область пула исполнения. Шов аудита — `engine/tools/session-scope.ts`:
  `parentSessionIdOf(ctx)` (сессия хода/человека — `extra.sessionId` приоритетнее),
  `runSessionIdOf(ctx)` (владелец прогона — `ctx.sessionId` приоритетнее),
  `obfuscationSessionId(ctx)` (карта обфускации хода); в основной сессии и в
  resume-прогоне значения совпадают, поведение прежнее.
  Стартовый список — параметр `task.todos`
  (новая сессия — сид, с `task_id` — полная замена; `id` сохраняются), сид — в
  `prepareChildSession` до `session.created`; унаследованные `todos_updated` родителя при fork
  удаляются. Актуальность ребёнок видит durable state-сообщением (`task/child-todo-state.ts`), а
  при доступном `todo_write` и непустом списке — инструкцией `TODO_FINALIZE` (`task/prompt.ts`,
  файлы `prompts/system/TODO_FINALIZE.{ru,en}.md`). Результат прогона несёт `<todos>` (кап 30) и
  `metadata.todos`/`todos_unfinished`; в фоне — `metadata.todos` записи реестра и `<todos>` в
  уведомлении. Авто-merge в список родителя нет.
  **Выбор модели саб-агента (`tool.ts`, `resolveSubagentProvider`).** Приоритет:
  явные `params.provider`/`params.model` → пара агента
  (`AgentDefinition.provider`/`model`; недостающая половина — из родителя, пара,
  равная родительской, — базовый провайдер без пула) →
  `router.subagent.{provider,model}` → `routing_strategy:'none'` (пара родителя) →
  `modelRouter.route()` (ADR-034). Пункты 1–3 роутер не зовут: пара резолвится
  через `ModelRouter.getProvider` (с температурой и sampling `agent.topP`/`topK`;
  `0`/`undefined` — «не задано»).
  Составной `model` без `provider` (`provider/model`, в т.ч. с `/` внутри имени —
  `routerai/google/gemini-…`) разбирается: первый сегмент — провайдер, остаток —
  модель. Если оркестратор передал `extra.listModels` (тот же загрузчик, что у
  `list_models`), явная пара валидируется по каталогу (существует и не
  `enabled:false`); иначе — отказ `task.model_not_in_catalog` с доступными парами
  (до 10, `provider/model`) и отсылкой к `list_models`. Без каталога — резолв
  пары: пул провайдеров роутера, затем **резервный резолв из реестра инстанса**
  (`providerLoader` → `toCoreProviderConfig` → `ProviderFactory.create` + обёртка
  `GatewayProvider`, инвариант 3). При недоступности — три честные причины:
  `task.provider_unavailable` (провайдера нет в реестре),
  `task.provider_create_failed` (провайдер есть, создать не удалось; текст причины
  маскируется от кредов) и `task.model_unavailable` (причина объективно
  неизвестна: резервного резолва нет). Тихого отката на родителя нет; то же
  правило действует для `task({task_id, provider, model})` (resume) —
  `continueChildSession`/`validateContinuationPair` резолвят пару так же. Пул
  логирует причину отказа (`warning('ORCHESTRATOR', …)`, без секретов).
  **Температура саб-агента.** `agentDef.temperature ?? extra.parentSessionSettings?.temperature`
  (иначе дефолт модели) уходит **двумя** путями: провайдеру прогона
  (`resolveSubagentProvider` — клон родительского через `withTemperature`,
  `ModelRouter.getProvider(decision, temperature)` для явной/роутнутой пары,
  `temperature` в `cacheKey` пула) и в настройки дочерней сессии
  (`prepareChildSession({temperature})` — все режимы контекста). Продолжение в
  текущем ходе (`task({task_id})`, `continueChildSession`) применяет ту же
  величину (`agentDef.temperature ?? child.settings.temperature`) к провайдеру
  прогона (клон родительского). `task-resume` считает ту же величину
  (`agentDef.temperature ?? child.settings.temperature`) и
  отдаёт `deps.getProvider` **клон сессии** с переопределённой температурой —
  stored-сессия не мутируется. Температура прогона передаётся в
  `SubagentRunConfig.temperature`: QA-эскалация (`run-cycle.ts`) поднимает
  другую модель из пула и запрашивает её `getProvider(decision, temperature)` —
  fallback-вызов идёт с температурой агента, а не с дефолтом модели.
  **Steering дочерней сессии (ADR-104 + ADR-111).** Цикл саб-агента применяет инъекции
  **на границе шага** (`run-cycle.ts`): перед каждым LLM-вызовом вычитывается `steerInbox`
  **сессии-ребёнка** (`sessionManager.takeSteerMessages`), сообщение персистится в истории
  ребёнка как `user`-реплика с `metadata.steer`, попадает в LLM-контекст текущего хода
  (`messageToLLMMessage`; вложение едет ссылкой в `mediaRefs`, байты подставит шов
  `prepareRequestMessages` — медиа из steer-реплики доходит до модели) и публикуется в канал
  ребёнка (`message.added` + `message.injected`);
  превышение лимита — `steer.dropped` в канале ребёнка (ход не падает). `interrupt` для
  ребёнка прогон **не** прерывает (на границе шага генерации нет) — применяется как обычная
  инъекция. Общая точка применения инъекций для основной сессии и ребёнка —
  `engine/steering/apply.ts` (`applySteerInjections`); оркестратор использует её же
  (`ChatOrchestrator._applySteerInjections`). Очереди родителя и ребёнка изолированы.
  **Tool-события ребёнка — в оба канала (2026-11-02).** `run-cycle` публикует
  `tool_call.started`/`tool_call.result` в родительский канал (как раньше, с `parent_call_id`) и в
  канал **ребёнка** (`publishToolEvent`: без `parent_call_id`, `session_id` = id ребёнка) — вкладка
  саб-агента подписана на свой канал и без этого не видит live-карточки инструментов. Assistant-сообщения
  шага ребёнка сохраняются с `turnId` (id дочерней сессии), `stepIndex` и терминальным `status` —
  иначе после reload вкладка не восстанавливает живой шаг.
  Остаток очереди ребёнка в конце прогона снимается до финализации —
  `dropSteerInjections(reason:'turn_ended')` с публикацией `steer.dropped` в канал
  ребёнка (общая точка для обычного завершения, шаг-лимита и бюджета контекста).
  **Live-прогресс саб-агента — дельты (`subagent.progress`, `f39b7878`).** Троттлинг ~300 мс
  публикует **только приращение** `content_delta`/`reasoning_delta` с прошлой публикации
  (поля `content`/`reasoning` с накопленным текстом убраны, пустые дельты не публикуются);
  префикс не совпал (рестарт стрима/новый текст) — публикуется весь текст. Суммарный объём
  дельт на прогон ограничен `SUBAGENT_PROGRESS_MAX_CHARS = 200 000` символов — дальше прогресс
  не публикуется (debug-лог), итоговый отчёт и расход шага (`step.finished.usage`) не страдают. Причина: полный текст
  каждые 300 мс при нескольких параллельных саб-агентах давал мегабайты кадров и задерживал ack
  отправки сообщений в том же WS-канале (в UI — ложный «Send timeout»).
  **Финал ребёнка на шаге-лимите.** Финальное assistant-сообщение **дочерней** сессии несёт
  `step_limit_reached: true` и числовой `step_limit` в `metadata` (та же метка — в `metadata`
  `task`-результата родителя), а при пустом отчёте — текст `task.steps_limit_empty`; иначе в
  истории ребёнка факт остановки по лимиту не виден (проверено живьём).
  Тулы управления проектом:
  `project_update`/`project_workspace_set` (`project-manage.ts`) и
  `project_repo_clone|init|add|fetch|remove` (`project-repos.ts`) — проект берётся
  из сессии, смена workspace/регистрация репозиториев и правки плана/лога/инвариантов
  сохраняются **атомарным** `ProjectRepository.mutate` (порт `storage/ports/project-repository.ts`:
  load → синхронный мутатор → запись под локом хранилища; файловая реализация — `AsyncLock`,
  PostgreSQL — транзакция с `FOR UPDATE OF p`). `load` + правка в памяти + `save` **не**
  использовать: лок у `save` только на запись, параллельная правка другой сессии теряется
  (lost update). Мутатор бросил → записи нет, ошибка пробрасывается. Публикация
  `project.updated` — после успешного сохранения; `project_update` валидирует `icon`/`color` по
  `PROJECT_ICON_KEYS`/`PROJECT_COLOR_KEYS` (невалидно → ошибка с перечнем ключей).
  `project_workspace_set` отклоняет пустую строку, корень и дегенеративные пути (`"."`, `".."`,
  `"/"`) — очистка workspace тулом не поддерживается; в managed подтверждение вне корня не
  применяется (только отказ).
  **SSH-ключи (`ssh-keys.ts`, ADR-076).** `ssh_keys_list` — метаданные ключей
  инстанса из `ctx.extra.sshKeyStore` (`list()`/`listForAgent()`; `reveal()` не
  вызывается, секретов в ответе и метаданных нет), capability `git_read` (группа
  `git_read`, plan разрешён), **к workspace не привязан** (исключение
  `WORKSPACE_FREE_TOOLS` в `permission/availability.ts` — второй аргумент
  `isWorkspaceDependentTool`). Отказ `project_repo_clone`/`_fetch` для SSH-URL без
  ключа перечисляет доступные ключи (`buildSshKeyRequiredResult`,
  `git.ssh_key_required_hint`, `id → name`, до 10) и отсылает к `ssh_keys_list`;
  стор недоступен — прежний `git.ssh_key_required` без списка.
  Метаданные `icon`/`color` проекта и сессии — канонические ключи shared:
  валидация на записи (роуты `projects`/`sessions` → 400 `VALIDATION_ERROR`),
  сброс невалидных значений при чтении (`ProjectStore.load`, `FileStore.deserializeSession`,
  `remote/transfer`); у сессий — сквозной проход (`Session`, `SessionManager.createSession`
  и fork, `serializeSession`). Запись проектных данных (`project_log_write`/
  `project_invariants_write`/`plan_write`) гейтится `engine/tools/project-access.ts`
  (`canEditProject`, ADR-075/D5). `engine/workspace-provision.ts` — общий
  provisioning workspace (нормализация/containment/создание каталога) для
  HTTP-роутов и тулов (ADR-075). `engine/tools/runtime-deps.ts` — детект внешних
  бинарников (`git`/`rg`/`sh`/`bash`; источник — **порт** (`probe()`), в inline — локальная
  проба; fail-open; кэш детекции — **по экземпляру порта**, `WeakMap`, TTL 60 с;
  снимок перечитывается ходом — `refreshRuntimeDeps`) и карта
  `TOOL_RUNTIME_DEP`; из неё же берутся бинарные требования тулов
  (`runtimeRequires()`/`toolRuntimeRequires()` → `ExecRequest.requires`); деталь
  недоступности — в `RuntimeDeps.details` («в пуле: N из M» в remote-режиме) и далее
  в `ToolAvailability.detail` → `UnavailableTool.detail` → текст модели. Отсутствие
  программы даёт `unavailable(dependency)` (ADR-078), тулы из реестра не удаляются.
  **Оболочка шелл-вызовов — `bash`** (`execute_shell`, detach-путь, фоновые процессы,
  inline-shell передают `shell: 'bash'` явно): `/bin/sh` в образах это dash/busybox ash,
  bash-синтаксис (`[[ ]]`, массивы, `pipefail`, `${var,,}`) там не работает; нет `bash` —
  тул недоступен, подмены на `sh` нет. Поэтому `TOOL_RUNTIME_DEP.execute_shell = 'bash'`.
  `profile_update` (`profile-update.ts`) — онбординг владельца сессии: сохраняет
  `display_name`/`email`/`phone`/`notes` и завершает интервью (`ProfileData.interviewCompleted`);
  capability `user` (отключаемая группа `user` в `permission/groups.ts`; выдана только агенту
  `assistant`), поэтому тул доступен не всем агентам и блок `[INTERVIEW]` инжектится только
  при доступном агенту `profile_update` (гейт `_interviewEligible` — `_availabilityPredicate` +
  `_isAdminDisabled`, fail-closed без тула); стор приходит через `ToolContext.extra.profilesStore`,
  нет владельца — понятная ошибка. «Разговорными» для гейта считаются ответ агента и
  **реплика человека**: служебные user-сообщения (`sessions/user-messages.ts`,
  `isServiceUserMessage` — контекст терминала ADR-132, фон, steer, шедулер, вложение тула)
  разговорными не считаются — служебный контекст, доставленный **перед** вопросом, иначе
  отнимал бы право на интервью у первого настоящего вопроса сессии.
  **Тулы вложений (ADR-115).** `attach_workspace_file` (`attach-workspace-file.ts`,
  capability `file_read`) — файл из workspace (`stat` до чтения, containment: абсолютный путь/`..`/
  симлинк наружу → отказ) загружается через `AttachmentService.upload` и возвращается в
  `ToolResult.attachments`: оркестратор (`_injectToolAttachments`) вставляет медиа-часть в
  `currentMessages` **следующей итерации текущего хода**. Нового user-сообщения в очереди нет —
  иначе модель не видит результат в текущем ходе и зацикливается на повторных вызовах.
  `blob_refs` пишет инъекция оркестратора. `save_attachment` (`save-attachment.ts`, `file_write`) —
  обратное: медиа-часть **текущей** сессии выгружается в workspace без перезаписи
  (`link`/`COPYFILE_EXCL`, занято → `attach.tool.exists`); селекторы комбинируются — сообщение
  (`message_id`/`message_seq`), затем `sha256`/`name`/последняя; неоднозначное имя →
  `attach.tool.ambiguous`, нет вложений в указанном сообщении → `attach.tool.not_found`. `send_attachment` (`send-attachment.ts`, `file_read`) — файл
  уходит **получателю ответа**: часть кладётся в коллектор хода (`ctx.extra.outboundAttachments`),
  финализация добавляет её в `parts` финального assistant-сообщения и в `step.finished.attachments`
  (шлюзы раздают только их, ADR-118); ошибка/отмена хода ничего не отправляет. Три тула работают только
  с объектами `attachments/` и общими лимитами `attachments.*` — второй политики нет.
  `list_models` (`list-models.ts`) — capability `models` (группа `read`, разрешён в plan-режиме):
  каталог инстанса через `extra.listModels` (`modelStore.list()`) — `provider/model` +
  модальности, текущая пара и `defaultFor` (семейства из `attachments.modalityModels`); без
  аргументов ответ компактный, фильтры `modality`/`provider`, `limit` 1..50.
  `web_fetch({include_media})` (`web.ts`): медиа-ответ читается **стримом с капом**
  (`attachments.maxBytesPerFile`, до чтения — `content-length`), кладётся в blob через
  `AttachmentService` и возвращается в `ToolResult.attachments` (без `include_media` бинарь не
  читается вовсе — модель получает подсказку); SSRF-политика и TLS не меняются
  (`fetchWithEgressGuard`/`egressFetch`, ADR-099).
  **Тулы пайплайнов (ADR-101, B1).** `pipeline_list`/`pipeline_get`/`pipeline_save`/
  `pipeline_publish`/`pipeline_delete` (`engine/tools/pipeline-authoring.ts`) — чтение и
  авторство спецификации пайплайна **проекта сессии**; проект берётся только из сессии
  (аргумент `project_id` не принимается), мутации — по правам проекта (`canEditProject`,
  `VIEWER` только читает), пайплайн чужого проекта выглядит как отсутствующий
  (`pipeline.tool.not_found`). Версионирование (bump черновика, идемпотентность публикации) —
  общими авторскими операциями `engine/pipelines/authoring.ts` (те же, что у HTTP-роута).
  Рантайм (порты/движок) приходит через `ctx.extra.automation`
  (`engine/tools/automation-runtime.ts`); общие проверки (рантайм/проект/право) — в
  `engine/tools/automation-helpers.ts` (`getAutomation`/`loadAutomationScope`/`ensureCanEdit`).
  **Тулы прогонов (ADR-101, B2).** `pipeline_run`/`pipeline_run_status`/`pipeline_run_list`/
  `pipeline_run_resume`/`pipeline_run_cancel` (`engine/tools/pipeline-runs.ts`) — запуск
  опубликованной версии, заголовок + журнал прогона, список прогонов проекта, HITL-решение
  и отмена. Проект — только из сессии, прогон чужого проекта выглядит как чужой
  (`pipeline.tool.run_foreign`); запуск/резолюция/отмена — по правам проекта, чтение доступно
  `VIEWER`; запуск и отмена идут через **общий** реестр активных прогонов
  (`engine/pipelines/run-control.ts`) — soft-lock «второй прогон того же пайплайна» и отмена
  идущего прогона одинаковы для HTTP и для агента.
  **Тулы шаблонов (ADR-101, B2).** `pipeline_templates`/`pipeline_instantiate`
  (`engine/tools/pipeline-templates.ts`) — список шаблонов инстанса (оба формата: `adr-101` и
  legacy `adr-100`; проект не требуется — это ресурс инстанса) и инстанцирование шаблона в
  **черновик** пайплайна проекта сессии (`ensure` — идемпотентно, `installedBy.templateId` —
  провенанс). Гейт инстанцирования — право изменения **своего** проекта (`canEditProject`),
  а не роль `ADMIN` инстанца: шаблоны инстанса только читаются, а создаётся пайплайн проекта
  (HTTP-контур для managed закрыт `ADMIN` — это другой контур). Логика шаблонов — в движке
  (`engine/pipelines/authoring.ts`: `listPipelineTemplates`/`instantiatePipelineFromTemplate`) —
  оттуда же её берёт HTTP-роут, поэтому два контура не разойдутся.
  **Тулы расписаний (ADR-051).** `schedule_list`/`schedule_get`/`schedule_save`/`schedule_delete`/
  `schedule_run`/`schedule_jobs` (`engine/tools/schedules.ts`) — список/деталь расписания,
  создание и частичный патч, удаление, принудительный запуск и журнал срабатываний. Область
  доступа — **проект**: расписание видно, если его `projectId` доступен пользователю (или оно
  своё — `ownerId === userId` сессии); инстансных расписаний нет, сессия без проекта расписание
  создать не может, чужие выглядят как отсутствующие (`schedule.tool.not_found`), мутации — по
  владению или по праву изменения содержимого проекта (`VIEWER` только читает). Цель не подсунуть:
  `pipeline` — только опубликованный пайплайн проекта сессии, `bound`/`queue` — своя сессия или
  сессия своего проекта. Scope/правила области — в `engine/tools/automation-helpers.ts`
  (`loadScheduleScope`/`isScheduleInScope`/`ensureScheduleMutable`).
  **Тулы таймеров и будильников (ADR-141).** `timer` и `alarm` (`create|list|show|update|stop|delete`)
  (`engine/tools/timers.ts`) — capability `schedule`, доступны без
  workspace; проект и сессия обязательны (инстансных автоматизаций нет); `comment` 1…500 —
  единственный смысл срабатывания, своего текста задания нет; список ограничен своей сессией;
  `stop` идемпотентен для терминальных состояний (`fired`/`cancelled`).
  **Тулы реестра фоновых прогонов (ADR-111/PROP-097).** `process_list`/`process_logs`
  (`engine/tools/processes.ts`) — чтение **единого** реестра фоновой работы (фоновые
  саб-агенты и фоновые шелл-процессы) и лога фонового процесса; `process_stop` —
  остановка running-прогона (процесс — `SIGTERM`→`SIGKILL`, фоновый саб-агент — abort
  дочернего прогона), `process_delete` — удаление только терминальной записи
  (`BackgroundRunService.remove`). `process_logs`/`process_stop`/`process_delete` принимают **оба**
  id прогона — `bgr_…` (адрес записи реестра) и `proc_…` (id у порта исполнения), совместимость со
  старыми уведомлениями, где `processID` нёс `proc_…`. Скоуп — **«своя сессия +
  дочерние»**: видны прогоны текущей сессии и прогоны её дочерних сессий (`task`); чужой
  прогон выглядит как отсутствующий (`process.tool.not_found` — тот же текст, что и для
  несуществующего, существование чужого ресурса не раскрывается). Чтение + управление:
  `process_list`/`process_logs` разрешены в plan-режиме, `process_stop`/`process_delete`
  там заблокированы (`PLAN_BLOCKED_AUTOMATION_TOOLS`), группа `process`
  отключаема админом. Зависимости — из `ctx.extra`: `backgroundService` (реестр),
  `processService` (лог), `sessionManager` (дети сессии); нет сервиса — понятный отказ
  `process.tool.deps_unavailable`. **Лог есть только у `kind: 'process'`** — он читается из
  `BlobStore` по пути записи реестра (`processes/<runId>.log`) через `ProcessService.logs`
  (`offset`/`limit` в байтах, `truncated` — признак усечения лога при записи); у фонового
  саб-агента лога нет — тул отдаёт **summary** прогона и id дочерней сессии (её история —
  в `read_session_reference`). Capability `process` выдана агентам, которые ведут работу в
  проекте (`assistant`/`leader`/`devops`/`admin`/`fixer`/`tester`); у `researcher`/
  `security-auditor`/`explore`/`general`/`title` её нет (тест — `engine/agents/capabilities.test.ts`).
  **Тулы интерактивных терминалов (ADR-132, Ф5).** `terminal_list`/`terminal_open`/
  `terminal_read`/`terminal_snapshot`/`terminal_write`/`terminal_signal`/`terminal_close`/
  `terminal_run`
  (`engine/tools/terminals.ts`) — тот же
  контур, что у HTTP-роутов `/api/v2/terminals*`: **тот же** экземпляр
  `TerminalService` приходит в тул через `ctx.extra.terminalService` (упаковка —
  оркестратор; в `server/app/deps.ts` и `backend/app/deps.ts` сервис уже
  создаётся для роутов). Capability `terminal` — отдельная от `shell` (терминал —
  доменный ресурс инстанса: реестр в памяти процесса + PTY на точке исполнения);
  группа правил `terminal` (ключ совпадает со значением capability — правило
  `permission.rules.terminal` работает и по именам встроенных тулов, и по
  capability плагинного тула), отключаема админом. **Обрамление вывода — общее
  правило тулов:** `terminal_read`/`terminal_snapshot`/`terminal_run` возвращают
  **сырой нормализованный текст**, атрибуты (id терминала, статус, `seq`, `bytes`,
  `run`, `exit`, …) кладут в `metadata`; конверт `[CONTENT | SOURCE: terminal | … |
  trust: untrusted]` ставит `applyToolContentFilter` (ветка
  `ToolCapability.TERMINAL`/`terminal_*` в `engine/security/trust.ts`). Конверт
  **фоновых** сообщений (`runs.ts`) и контекста терминала (`context-message.ts`)
  формирует сервис (`formatBackgroundContent`), тело экранируется
  (`escapeContentMarkers`). **Plan-режим:** чтение
  (`terminal_list`/`terminal_read`) разрешено, мутации (`terminal_open`/
  `terminal_write`/`terminal_signal`/`terminal_close`) заблокированы (`PLAN_BLOCKED_TERMINAL_TOOLS`,
  `permission/evaluator.ts`). **Гейт доступности** — мастер-выключатель инстанса
  `terminal.enabled`: seam `getTerminalEnabled` в `computeToolAvailability`
  (`engine/permission/availability.ts`) → при `false` тулы недоступны модели с
  причиной `policy` (не «deny в момент вызова»); отдельно — PTY у точки
  исполнения (`RuntimeDeps.pty` в `engine/tools/runtime-deps.ts`, детект по порту:
  `openPty` + признак `pty`) → причина `dependency`. Скоуп — **проект сессии**
  (`ctx.projectId`): чужой терминал выглядит как отсутствующий
  (`terminal.tool.not_found`); параметра `cwd` у тулов **нет** — каталог
  вычисляет сервер (`session.worktree.directory` → `project.workspace`).
  `terminal_read`: кап 32 КиБ, ANSI по умолчанию **сохраняется** (флаг
  `strip_ansi`), `tail` отбрасывает завершающий пустой элемент.
  **`terminal_snapshot` — видимый экран, а не поток:** буфер прогоняется через
  headless-эмулятор xterm (`@xterm/headless`, зависимость core) в
  `engine/terminal/screen.ts` (`renderTerminalScreen` — чистый рендер без I/O,
  `allowProposedApi` нужен для `term.buffer`), и возвращается сетка `cols × rows`
  (как `tmux capture-pane -p`) — для TUI (`htop`/`nvtop`/`tmux`/редакторы), где
  поток перерисовок нечитаем. ANSI-цвета отбрасываются (читается только
  содержимое ячеек), `scrollback` — ёмкость буфера эмулятора (в снимок всё равно
  попадает видимая часть — `buffer.baseY`), размеры по умолчанию — из записи
  терминала, работает и для `exited`. Пустой экран → `terminal.tool.snapshot_empty`.
  `terminal_write` с
  `enter: true` проверяет строку **тем же** чекером, что `execute_shell`
  (`checkShellCommand`, `engine/security/shell-guard.ts`): запрет — понятный отказ
  модели, команда в терминал не уходит. **Enter уходит как CR (`\r`)**, а не LF:
  raw-режим и line discipline (`tmux`-промпт, `less`, REPL) подтверждают ввод
  именно по CR. **`delay_ms`** (0…2000, по умолчанию `0`) — пауза **перед**
  отправкой: tmux разбирает весь кадр до переключения в command-prompt, поэтому
  `:` и текст одним чанком теряются (рецепт: prefix → `:` с `delay_ms ≈ 50` →
  текст → `\r`). **`terminal_signal`** (`terminal_id`, `signal`:
  `INT`/`QUIT`/`TSTP`) пишет управляющий байт (`^C` `0x03`/`^\` `0x1c`/`^Z`
  `0x1a`) в PTY **и** завершает активный запуск через
  `TerminalService.interruptRun(terminalId, 128+signum)` (130/131/147):
  после сигнала строка-маркер не выполняется, без этого терминал залип бы в
  `run_busy`. `SIGTERM`/`SIGKILL` одной команды через PTY не выражаются —
  жёсткий обрыв только `terminal_close`. **`terminal_run` — один тул, два
  режима** (параметр `background`, как у `execute_shell`/`task`):
  `background: false` (дефолт) — **с ожиданием завершения**: тул ждёт команды
  и возвращает **сырой вывод** (конверт `[CONTENT | …]` ставит runtime —
  `applyToolContentFilter`, источник `terminal`, `trust: untrusted`) + код
  возврата (`metadata.exit`/`metadata.exit_code`); по таймауту (`timeout` — **в секундах**, дефолт 30 с,
  потолок foreground 600 / background 86 400) — понятный отказ с частичным выводом. `kill_on_timeout: true` —
  по таймауту сервис шлёт Ctrl+C и освобождает терминал (`timeout`,
  `stillRunning: false`); без него команда продолжает работу, а ответ несёт
  `metadata.still_running` (признак берётся из `run.stillRunning`, не из
  статуса). `background: true` —
  **без ожидания**: тул возвращает `run_id` сразу, а результат приходит
  **сообщением в чат** — доставляет его сервис терминалов
  (`TerminalService.onRunFinished` → `notifyBackgroundParent`, точка сборки в
  `server/app/deps.ts`/`backend/app/deps.ts`), а не тул: вывода запуска в
  ответе тула нет. `timeout` (секунды) в этом режиме — **watchdog** фонового
  запуска: не задан — дефолт фонового режима (сутки, 86 400 с); «без лимита»
  больше нет (реестр запусков `engine/terminal/runs.ts` срок `<= 0` ещё трактует
  как «watchdog не ставить», но тул такое значение уже не передаёт). **Маркер завершения —
  текстовый** `@@srn-<nonce>:<код>@@` (`printf '\n\033[2K@@srn-…@@\033[2K\r' "$?"`),
  а не OSC: мультиплексор (tmux, в т.ч. под ssh) OSC перехватывает себе и наружу
  не пропускает — маркер не доходил, запуск висел в `run_busy`. Команда и
  маркер уходят **одним кадром**; маркер вырезается из буфера до записи
  (`scanRunMarkers`), а эхо строки-обёртки и маркер — из результата запуска
  (`cleanRunOutput`/`removeRunWrapper`; в инлайн-ответе `terminal_run` —
  **всегда**, `strip_ansi` управляет только ANSI). **Полноэкранное приложение в
  терминале (tmux/vim/less/htop/top/mc/watch) — запуск запрещён:** `startRun`
  проверяет эвристику `isForegroundAppActive` — включённый и не выключенный
  альтернативный экран (`?1049h`/`?1047h`/`?47h`) **или** перерисовку экрана
  (≥6 `ESC[r;cH` в хвосте ~1024 символа, либо `ESC[2J` + ≥3 `ESC[r;cH` после
  неё; `force`-обхода нет) — и бросает `TerminalForegroundAppError`
  (`TERMINAL_FOREGROUND_APP`); тул отдаёт понятный отказ (текст ключа
  `terminal.tool.foreground_app` + `metadata.code`, не общий `tool.exec_error`) —
  работать там `terminal_write` + `terminal_snapshot` или в отдельном терминале.
  Отдельного тула
  `terminal_run_background` **больше нет** — ни в реестре тулов
  (`engine/tools/index.ts`), ни в группе правил `terminal`
  (`permission/groups.ts`), ни в `PLAN_BLOCKED_AUTOMATION_TOOLS`
  (`permission/evaluator.ts` — там только `terminal_run`, оба режима). Аудит — внутри `TerminalService`
  (`terminal.open`/`terminal.input`/`terminal.close`, только метаданные) — не
  дублируется. Тесты — `engine/tools/terminals.test.ts`, `engine/terminal/runs.test.ts`.
  **Контекст плагинного тула сужается.** Для `source: 'plugin'` `executeToolDef` отдаёт только
  `sessionId`/`messageId`/`workingDir`/`agentRole?`/`projectId?`/`abortSignal?` (`narrowToolContext`): `extra` и `dataDir`
  плагину **не передаются** — симметрично `out-of-process` (по проводу те же три поля). Встроенные и
  MCP-тулы получают контекст без изменений; правило действует и в шагах пайплайна, и в саб-агенте `task`
  (обе точки идут через `executeToolDef`).
  **Runtime плагинного тула — по capability (ADR-138 Ф1/138c).** `ctx.runtime` (узкий
  `exec`/`fs` поверх порта сессии) добавляется **только** тулу с «файловой» capability
  (`RUNTIME_CAPABILITIES`/`toolNeedsRuntime` в `engine/tools/tool-execution.ts`: `file_read`/
  `file_write`/`shell`/`search`/`git_read`/`git_write`) **и** при валидном порте в
  `ctx.extra.executionPort` (`isExecutionPort`, fail-closed). Capability `memory`/`web`/`user`
  (и пустой набор) runtime **не получают** — контур исполнителя им не нужен. Гейт один для
  обоих транспортов: в `out-of-process` (v2) отсутствие runtime означает отсутствие
  `invocationId` у вызова — прокси runtime'а отвечает `404` (`unknown_invocation`).
  **Схемы на границе LLM (`json-schema.ts`, `schema-sanitize.ts`).** `zodToJsonSchema` сворачивает
  вырожденный union «одно-или-много» (`T | T[]`, T — один конкретный тип) в `{type:'array', items:T}`
  — модель видит одну форму вместо `anyOf` (массив — надмножество, одиночное значение по-прежнему
  принимает zod); `sanitizeToolSchema` применяется в `ToolRegistry._toolToLLM` ко **всем** тулам
  (встроенные, MCP, плагины): убирает вложенный `$schema`, повторяет сворачивание на чужих схемах, а
  `nullable` (`anyOf:[X,null]`), union скаляров (`pipeline_save.when.value` — `eq`/`ne` сравнивают
  строго) и вложенные `anyOf` не переписывает. `ToolDefinition.normalizeArgs` (аддитивное поле
  контракта) вызывается в `executeToolDef` **до** `safeParse` — терпимость к обёрткам слабых моделей
  (`todo_add`/`todo_delete`: `{item:…}`/`{items:…}`/`{ids:…}`), на схему не влияет. Текст
  `invalid_union` в `arg-error.ts` печатается по вариантам (`variant 1: …; variant 2: …`, до 3 issues
  и 300 символов на ветвь) вместо голого `Invalid input` — иначе модель не понимает, что не так, и
  повторяет тот же вызов.
- `engine/llm-error.ts`, `engine/system-messages.ts` — таксономия ошибок и i18n-ключи.
  `quota_exceeded` (`insufficient_quota`/`exceeded your current quota`/`billing`) — **unrecoverable**
  (раньше попадал в `unknown` и ретраился впустую). `empty_completion` — провайдер закрыл ответ
  без текста, tool-call'ов и reasoning (ADR-041, 2026-11-19): recoverable, но попытки считает
  **цикл саб-агента**, а не провайдерный retry-путь (`SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`,
  служебное сообщение `empty_response_notice` перед повтором, шаг агента не расходуется);
  пустой финал — не успех: ребёнку статус `error`, родителю `<status>error</status>` + `isError`.
- `engine/orchestrator/turn-repair.ts`, `engine/orchestrator/turn-repair-replay.ts` — ADR-155 (аддендум):
  **закрытие открытых tool-вызовов**. `turn-repair.ts` — протокол и запись: `findOpenToolCalls`
  (хвостовой `assistant(tool_calls)` без результатов), `closeOpenToolCalls` (`resolve` → tombstone),
  `resumeOpenTaskCalls` (доигрывание ребёнка по `Session.parentCallId`), `applyTombstones` (общий писатель
  со стоп-записью), `tombstoneFor` (текст по `ToolDefinition.recovery`: `tombstone` →
  `tool.result_unknown_side_effects`, `replay`/неизвестный → `tool.result_lost`) и `writeClosePlans`
  (**одна** атомарная мутация истории с повторной проверкой «вызов ещё открыт»).
  `turn-repair-replay.ts` — `repairOpenCallsBeforeTurn`: резолвер → переисполнение (`recovery: 'replay'`,
  `metadata.repair: 'replayed'`) → tombstone; ошибка исполнения — tombstone + `failed` (ход не ломается).
  Место вызова — **начало хода**, не boot (в boot replay заблокировал бы старт инстанса: `web_fetch` до 30 с,
  `ssh_exec` до 120 с): `orchestrator/phases/process-setup.ts` (шаг `repairOpenCalls`, до state-сообщений и
  оптимизатора — сборка идёт по перечитанной истории) и `task/run-cycle.ts` (своя сессия ребёнка).
  Исполнение идёт **обычным путём** (`orchestrator._buildToolContext` + permission-слой хода) — второй
  сборки `ToolContext` быть не должно (единственная сборка — `orchestrator/tool-context.ts`,
  ADR-095 шаг O1; метод класса — тонкий делегат); переисполняются только read-only тулы
  (`recovery: 'replay'`, гейт — `engine/tools/recovery-census.test.ts`). Сам проход (резолверы →
  переисполнение → tombstone, свой `AbortController` на проход, per-session MCP-скоуп, IPI-фильтр)
  живёт в `engine/orchestrator/resume-open-calls.ts` (`repairOpenCalls`, ADR-095 шаг O5b-2); сборка
  `ToolContext` и права перепроверяются там же — второй копии правил нет.
  `turn-repair-resolvers.ts` — **доменные резолверы** (ADR-155, аддендум B1/B2): `createQuestionResolver`
  (запись вопроса: `answered` → результат из записи, `pending` → перевзвод `rearmPending`,
  `cancelled` → причина) и `createApprovalResolver` (ожидание подтверждения: перевзвод по durable-записи
  и решение человека; `approved` → исполнение **ровно один раз** с исходным `tool_call_id`,
  `denied`/`timeout`/`cancelled` → результат-отказ, `RESUME_UNSUPPORTED_TOOLS` (`send_attachment`) —
  «повтори вызов»). Boot-гейт — `resumeOpenTaskCalls({loadPendingApprovals})`: вызов с durable-записью
  ожидания boot **не закрывает** (записи с `decision` — тоже), истёкшее ожидание закрывает
  `approval_expired`; **boot ожидание не перевзводит** — перевзвод требует живого хода (`abortSignal` +
  подписки сессии), иначе `permission.asked` ушёл бы в 0 подписок и реестр снял бы запись как
  `noSubscribers`.
- `engine/stop-reason.ts`, `engine/stop-record.ts` — ADR-150: **durable причина остановки хода**.
  `stop-reason.ts` — нормализатор (`StopReason = provider_error|steps_limit|context_budget|
  stopped_by_user|denied|empty|internal|restart|orphaned`; `empty` — пустой финал), `buildStopRecord` — служебное `user`-сообщение
  (`author:'System'`, `metadata.type='execution_stopped'`, `reason`/`error_type`/`retryable`/
  `attempts`/`max_retries`/`provider`/`model`/`turn_id`/`stream_id`/`stopped_at`) и
  `renderStopEnvelope` — конверт `<execution_stopped …>`, который видит модель (тело — сырой текст
  провайдера, обфускация через `obfuscateUserMessageForHistory`). `stop-record.ts` — общий писатель
  `appendStopRecord` с идемпотентностью по `dedupeKey` (обычно `stream_id` хода; у фоновых —
  `background:<run_id>`): одна запись на терминальный переход, публикует `message.added`
  (инвариант 27) и сводку `publishSessionSummary`. Дедупликация по `dedupe_key`, закрытие открытых
  tool-вызовов (`applyTombstones` из `orchestrator/turn-repair.ts`) и запись — **одна атомарная
  мутация истории** (`mutateHistory`): проверка и запись не разъезжаются, поэтому два параллельных
  терминальных пути не создают ни двух записей, ни двух tombstone'ов на один `tool_call_id`.
  Точки записи — `orchestrator/errors.ts` + финализация, `task/run-cycle.ts`,
  `background/service.ts`/`lost-records.ts`. Классификация записи как служебной —
  `sessions/user-messages.ts` (`isServiceUserMessage`/`isNonTurnServiceUserMessage`).
  `engine/background/lost-records.ts` (`writeLostRunRecords`) — запись `restart`/`orphaned` в историю
  сессии-владельца по результату `recoverOnStart` (дедуп по `background:<run_id>`; потери прогона
  видит и модель, и UI, а не только реестр).
- `engine/orchestrator/turn-repair-resolvers.ts` + `engine/tools/repair-tool-runner.ts` — **единый шов
  восстановления открытого вызова** для родителя и саб-агента: `createTurnRepairResolvers` (цепочка
  `question` → `approval`, поиск по `tool_call_id`) и `createTurnRepairToolRunner` (реестр → MCP-скоуп →
  переоценка permission-слоя → исполнение → content-filter, ADR-146). Второй сборки в оркестраторе нет:
  гейт — перепись `turn-repair-resolvers-census.test.ts` (фабрику подключают оба цикла — оркестратор и
  `engine/tools/task/run-cycle.ts`); durable-порт ожиданий идёт в прогон ребёнка через `TaskExtra`.
- `sessions/restart-resume.ts` — **единый шов авто-возобновления** (ADR-149, аддендум 2026-12-05):
  `resumeInterruptedTurn({sessionManager, eventBus?, sessionId, resumeMessage, turnId?, streamId?,
  resumeMain})` — попытка бюджета (`recordRecoveryAttempt`) → info-блок `restart_resumed`
  (идемпотентно, точечный `appendMessage`, событие `message.added` только после записи) →
  `markLastStopRecordSuperseded` (точечная пометка `superseded_by_resume`, идемпотентно) → запуск
  (`resumeMain`). **Копий в boot-контурах быть не должно** — оба (`server/app/deps.ts`,
  `backend/app/deps.ts`) зовут только шов; гейт — перепись
  `packages/backend/src/app/restart-resume-census.test.ts`. Решение «продолжать ли» остаётся у
  контура (план `resume-main` / найденная in-flight реплика) — шов делает исполнение одинаковым.
- `sessions/recovery.ts`, `sessions/recovery-boot.ts`, `sessions/recovery-boot-apply.ts` — ADR-149: **бюджет
  автовосстановления** прерванных ходов. `recovery.ts` — `evaluateRecovery` (порядок: `autoResume=false` → `disabled`,
  `attempts >= maxAttempts` → `attempts`, метки в окне ≥ `maxRestarts` → `crash_loop`),
  durable-состояние — `session.status.recovery` (попытки помечаются/сбрасываются точечной мутацией
  `mutateMeta`, ADR-144). `recovery-boot.ts` — **чистый** планировщик `planBootRecovery` (дерево от корня,
  ADR-155 п. 6): `resume-main` (корень — **сначала** доигрывание открытых `task`-вызовов, затем процессор
  очереди с resume-сообщением), `replay-by-parent` (ребёнок, чей `parentCallId` открыт у родителя — сам не
  запускается), `repair-only` (ребёнок-сирота: закрытие вызовов + стоп-запись `restart`, без прогона),
  `deny` (отказ бюджета → терминализация + запись причины). Вход — `BootRecoverySession` с `parentCallId`
  и `parentOpenCalls` (список id, а не флаг: классификация остаётся в чистой функции). Применение —
  `recovery-boot-apply.ts` (`buildBootRecoveryInput` + `applyBootRecoveryPlan`) — один шов на оба boot-контура
  (`server/app/deps.ts` и `backend/app/deps.ts`). Доигрывание — `orchestrator.replayOpenTaskCalls`
  (итог ребёнка пишется `tool`-результатом того же `tool_call_id`, конверт — `engine/tools/task/resume-envelope.ts`);
  ручное «Продолжить» основной сессии (`POST /:id/recovery/retry`) идёт тем же путём.
- `sessions/manager.ts` — **`takePendingInFlight` / `takeRetryableFailedTurn`** (два шва resume
  для `POST /:id/recovery/retry`). Первый забирает из `pendingMessages` сообщение, **уже
  материализованное** в истории (совпадение по `id` или `metadata.stream_id`), второй — реплику
  **терминально упавшего** хода: условия `status.lastTurn.outcome === 'error'` + повторяемая
  причина (`provider_error`/`internal`/`empty`; лимиты и отказы — нет), снимает с реплики
  `disabled` (иначе `suppressDisabledTurns` вырезал бы весь ход) и отдаёт копию с
  `metadata.resumed: true`. Копию в `pendingMessages` **не** кладёт: durable-признак идущего хода
  пишет сам процессор в Phase 1 (`status.blocked`/`blockedOwner`, `currentStream`), а дедупликацию
  материализации держит `metadata.stream_id` — копия в очереди была бы видна как дубль
  (`pending_messages`/`pending_count` в DTO и `queue.state`: лишняя строка в `QueuePanel`, +1 к
  бейджу). Падение в окне между ответом роута и Phase 1 ничего не теряет: `lastTurn.outcome`
  остаётся `error`, «Повторить» доступен повторно; возобновление после падения процесса берёт
  реплику из истории (`recoverInterruptedSessions`, fallback по `stream_id`). Дубль
  материализации предотвращает Phase 1 процессора — она дедуплицирует **только по
  `metadata.stream_id`**, поэтому реплика без него целью повтора не становится (возвращается
  `undefined`). Ответ «нечего восстанавливать» (`200 nothing_to_resume`) при неповторяемой причине
  возможен лишь при **пустой** очереди: ветка `queued` идёт после `retried`. Кнопка «Повторить» в
  UI ходит сюда, а не в повторную отправку текста: resume сохраняет сделанные шаги и их
  tool-результаты в контексте модели.
- `sessions/continue-work.ts` — **единый шов ручного продолжения** (ADR-149, аддендум 2026-12-05):
  `continueWork(deps, sessionId, {intent: 'continue'|'retry', continuation?})` — правила продолжения
  живут здесь (дочерняя сессия → `child_started`, основная → `resumed`/`retried`/`queued`/
  `nothing_to_resume`). Роуты `POST /queue/:id/resume` (`intent:'continue'`, проверки занятости нет;
  лок и `stream_id` первого pending-сообщения — **только у основной сессии**, у дочерней лок держит
  `startSubagentResume`), `POST /sessions/:id/recovery/retry` (`intent:'retry'`, 409 `LOCKED` при ходе) и
  `POST /sessions/:id/resume-subagent` (`intent:'continue'`, только ребёнок) — **тонкие адаптеры**,
  копий правил в роутах нет; `task({resume_session_id})` — внутренний путь того же класса
  (`validateSubagentResume` → `resetRecoveryState` → `runSubagentResume`).
- `engine/hooks/*` — `HookBus` (ADR-030): ядровая in-process шина хуков
  (`on/off/emit/emitAsync`, priority, `sync`/`async`, `builtin`), отдельная от
  session-`EventBus`. Политика `builtin` (Ф0 ADR-090): регистрация ядра (`builtin: true`)
  **не снимается** ни `off(name, handler)`, ни функцией отписки из `on` (отказ + лог, без
  исключения); явный путь владельца регистрации — `offBuiltin(name, handler)`; `removeAll()` —
  служебный (тесты). Пример — `analytics/hooks.ts` (подписки `builtin`, отписка `offBuiltin`).
  Эмиты: `pre_tool_use`/`post_tool_use`/`plan_approved`/`plan_rejected` (`plan_exit` с ошибкой)/
  `permission_denied`/`agent_spawned|completed|failed`/`session_start|end`/`session_requested`/
  `external_event`/`message_received` (только `role: user`, первая попытка, без текста)/
  `schedule_fired` (метаданные расписания, без текста задания). `callback` объявлен, но в core
  не эмитится — нет точки «нажатие инлайн-кнопки» (контракт внешнего канала, ADR-087/ADR-103).
- `engine/plugins/*` — ADR-090: загрузчик плагинов `PluginHost` и его пайплайн активации
  (**resolve → integrity → semver-гейт → trust/scan → политика режима → import → facade**).
  **Исполнение кода по умолчанию выключено** — `plugins.executionEnabled` (default `false`), шаг `import`
  останавливается явно. **Ф4а:** `inline`-загрузчик реализован (`inline-loader.ts`); **Ф5б-1: подключён** —
  `PluginRuntime` (`runtime.ts`) собирает хост с этим загрузчиком в `server/app/deps.ts` и
  `backend/app/deps.ts`, а `main.ts` обоих режимов делает **старт-активацию** установленного
  (`activateInstalled`, `executionEnabled=false` → no-op) и `dispose()` при остановке. Файлы: `plugin-host.ts`
  (`PluginHost`/`PluginHostOptions`/`DEFAULT_EXTENSION_CONTRACT_VERSION`; реестр активных плагинов,
  обратная прокрутка disposers, аудит **каждого** исхода — успех и отказ), `activation.ts`
  (контракты: `PLUGIN_ACTIVATION_STEPS`, `PluginActivationDescriptor`/`PluginActivationHandle`/
  `PluginActivationResult`/`PluginDeactivationResult`, `PluginDisposer`, `PluginFacade`,
  `PluginModule`, `PluginLogger`, `PluginLoadError`/`pluginLoadFailureReason` — машиночитаемая причина
  отказа шага `import`), `inline-loader.ts` (**Ф4а** — `createInlinePluginLoader`:
  `rootDir` обязателен, точка входа `join(rootDir, entry ?? 'dist/index.js')`, **containment** по
  `realpath` (`..`/абсолютный путь/симлинк наружу — отказ), расширение только `.js`/`.mjs`, предел
  `maxBundleBytes` (8 МиБ), cache-busting `?v=<contentHash|mtimeMs>`, формы модуля `apply` /
  `default.apply` / `default`-функция, иначе `plugin.module_invalid`; bundle-only — npm-зависимости
  не резолвятся, `@itphx/*` — external, их резолвит Node из `node_modules` ядра),
  `remote/*` (**Ф4б-1** — транспорт `out-of-process`): `client.ts` (`RemotePluginClient`:
  loopback-only `127.0.0.1`/`::1`/`localhost` и только `http://`, Bearer на
  `/capabilities`/`/invoke` (без токена — только `/health`), `AbortSignal.timeout` (5 000 мс),
  причина отказа из тела `{error:{reason,…}}` или HTTP-статуса, `RemotePluginUnavailableError`;
  токен **никогда** не пишется в `message` — тексты процесса редактируются), `loader.ts`
  (`createRemotePluginLoader`: `mode: 'remote'|'both'` иначе `plugin.loader_unavailable`,
  `PluginActivationDescriptor.remote {url, token}`, `capabilities()` **до** активации,
  прокси-провайдеры `promptBlocks`/`llmFilters`; ответ блока — строка/`{content}` ≤ 64 КиБ,
  вердикт — по `LLM_FILTER_VERDICTS` + `redactedContent`/`redactedTexts`; ошибки **вызова**
  пробрасываются — композер/gateway деградируют, `failMode` фильтра применяет gateway),
  `index.ts` — баррел. Управление процессом (spawn/health-ожидание/stop, файл токена) — **Ф4б-2**,
  точка `tools` — **Ф4б-3** (`points.tools[]` → `facade.registerTool`: локальное имя, JSON-Schema из
  протокола как `jsonSchema`, «проницаемая» zod-схема `z.object({}).passthrough()` вместо локальной
  валидации; `execute` → `POST /invoke` `{parameters, context:{sessionId,messageId,workingDir}}`;
  ответ `{content, isError?}`, `isError: true` — контент без броска, сеть/таймаут — бросок);
  `PluginActivationDescriptor.remote` заполняет установка,
  `integrity.ts` (`computePluginContentHash`/
  `verifyPluginIntegrity`), `exact-host-exceptions.ts` (`readExactHostExceptions` — файл точных
  исключений семвер-гейта: **одна полная semver-версия host в строке**, `#` — комментарий,
  не-semver строка пропускается с предупреждением, недоступный файл → исключений нет
  (fail-closed)), `index.ts` — баррел. **Коды отказа** (`PLUGIN_AUDIT_REASONS`,
  `shared/src/types/plugin-audit.ts`, всего **31**): `plugin.not_found` (resolve),
  `plugin.source_unavailable` (Д1 — источник бандла недоступен или не прошёл проверку целостности:
  локальный путь/архив не распакован, npm без SRI / с несовпадением SRI-sha512 или shasum, URL без pin
  или с несовпадением sha256; отказ **до** гейтов установщика), `plugin.manifest_invalid` (resolve),
  `plugin.integrity_mismatch`/`plugin.integrity_unverifiable` (integrity),
  `plugin.contract_mismatch`/`plugin.host_mismatch` (semver), `plugin.trust_below_floor`/
  `plugin.scan_rejected`/`plugin.approval_required` (trust/scan), `plugin.approval_expired`/
  `plugin.approval_stale` (ADR-090 п. 9 — недействительное подтверждение установки: истёк срок
  24 ч либо бандл в карантине изменён после выдачи), `plugin.disabled`/
  `plugin.not_allowlisted`/`plugin.denylisted`/`plugin.runtime_install_denied` (policy),
  `plugin.scan_disabled_with_execution` (trust; Ф3а — **fail-closed**: `plugins.scan='disabled'` вместе
  с `plugins.executionEnabled=true` → отказ, исполняемый код обязан быть просканирован),
  `plugin.execution_disabled`/`plugin.loader_unavailable`/`plugin.module_invalid` (import — Ф4а:
  модуль загружен, но контракт `PluginModule` не выполнен), `plugin.already_active`,
  `plugin.not_active`, `plugin.disposer_failed`, `plugin.provides_mismatch` (facade; Ф3б — объявленное в
  `provides` не совпало с фактическими регистрациями, см. ниже), `plugin_filter.denied`/
  `plugin_filter.deny_downgraded`/`plugin_filter.unavailable` (журнал решений фильтров), `plugin.hybrid_not_allowed` (Ф7 — серверная allow-list гибрида запрещает активацию). Seam'ы:
  `PluginScanHook` (**Ф2 — закрыт**,
  дефолтная реализация встроенная), `PluginLoader` (**Ф4а — `inline` реализован**; **Ф4б-1 —
  `remote`-загрузчик `createRemotePluginLoader`**; управление процессом — Ф4б-2), `PluginFacade`
  (**Ф3а — `registerPromptBlock`**: регистрация провайдера блока промпта с возвратом disposer'а;
  **Ф3б — `registerLlmFilter`**: регистрация фильтра LLM-вызовов от имени плагина — хост подставляет
  `pluginName`/`pluginVersion` и **фактическое** доверие активации, `onAudit` пишет в журнал плагинов;
  **Ф3в — `registerTool(def: PluginToolDefinition)`**: инструмент плагина под namespace-именем
  `plugin_<ns>_<tool>` (имя составляет **хост**, плагин передаёт локальное); отказ любой точки —
  предупреждение в лог, активация плагина не падает).
  **Сверка `provides` (Ф3б).** После `apply()` и **до** фиксации активации `PluginHost` сверяет
  `provides.promptBlocks[]`/`provides.llmFilters[]` с фактическими регистрациями (`diffPackProvides`):
  расхождение в любую сторону (`missing`/`unexpected`) → **отказ** `plugin.provides_mismatch` с обратной
  прокруткой disposers (отклонённый плагин не оставляет блоков/фильтров/тулов в живых реестрах).
  Отклонённая регистрация (например, тир `stable`) «зарегистрированной» не считается.
  **Ф3в:** сверяются все три вида — `provides.promptBlocks[]`, `provides.llmFilters[]`,
  `provides.tools[]`; тулы — по **локальным** именам (в манифесте `"tools": ["search"]`, в реестре
  `plugin_synth_memory_search`). Опции хоста: `promptBlocks` (**Ф3а**), `llmFilters` (**Ф3б**, тот же
  экземпляр, что у `GatewayProvider`, — `orchestrator.getLlmFilters()`), `tools` (**Ф3в**, общий
  `ToolRegistry` — тот же, что у оркестратора и permission-слоя); не переданы — точка недоступна
  (предупреждение, no-op).
  **Контрактный suite расширений (Ф3в).** `engine/plugins/contract/*` — «паспорт» плагина по образцу
  `storage/contract/*`: `describePluginContract(name, make)` + `PluginContractHarness` (операции:
  `activate`/`deactivate`/`composeSystem`/`manifest`/`runPreRequest`/`checkPermission`/списки реестров) +
  8 фикстур (`fixtures.ts`: эталон с блоком/пустым блоком/двумя фильтрами/тулом и «плохие» —
  `stable-block`, `bad-phase`, `bad-verdict`, `provides-mismatch`, `unknown-capability`,
  `reserved-tool-name`, `untrusted-deny`). Проверки: тир/ключи/бюджет блоков; порядок и `failMode`
  фильтров; namespace, источник `plugin` и **прохождение через permission-слой** тулов; сверка
  `provides` (все три вида); **dispose-дисциплина** (после `deactivate()` ни одной регистрации);
  запрет обхода (неизвестная/зарезервированная capability, заявленный trust не повышает фактический).
  Suite работает только через операции харнесса, поэтому **параметризован транспортом** (Ф4б-3):
  `PluginContractHarness.transport: 'inline' | 'remote'`, сборка — `contract/harness.ts`
  (`createContractHarness({transport, loader|loaders, descriptorExtra, cleanup})`, общая часть —
  реестры/композер/gateway/permission-слой). Прогоны: `engine/plugins/plugin-contract.test.ts`
  (in-memory, `createFixtureLoader`) и `engine/plugins/plugin-contract-remote.test.ts`
  (`loaders.remote` + **реальный** `node:http` на `127.0.0.1:0`: `/health`/`/capabilities`/`/invoke`
  по фикстуре, сервер на фикстуру поднимается лениво и закрывается в `dispose()`) — по 23 проверки
  (46 суммарно). Различие транспортов одно: невалидный вклад отклоняет реестр при регистрации
  (inline) либо `checkPluginCapabilities` на `/capabilities` (remote, fail-closed) — suite проверяет
  «регистрации не появилось + причина названа» (`refusalText`).
- `engine/plugins/scan/*` — ADR-090 / PROP-068 §4.3: встроенный статический сканер расширений
  (**advisory**: код не исполняется, сканер лишь выносит вердикт; блокирует матрица install-policy).
  Файлы: `rules.ts` (таблица правил `PLUGIN_SCAN_RULES` по 7 категориям — 6 базовых + `invisible_unicode`;
  `INVISIBLE_UNICODE_PATTERNS` — zero-width/bidi/unicode-tag/soft-hyphen), `scanner.ts`
  (`scanPluginFiles`/`scanPluginDirectory`; бинарники по расширению и по NUL-признаку; исполняемый
  файл → `high`, обычный бинарник → `info`; квоты; словарный детектор IPI — **существующий**
  `engine/security/prompt-injection.ts`, свой словарь не заводится; content-hash — **та же** функция
  `computePluginContentHash`, что и в шаге integrity), `ignore.ts` (`.skillignore` в стиле gitignore:
  `#` — комментарий, `!` — отрицание, `/` — только в корне, `*`/`?`/`**`, «последнее совпадение
  выигрывает»), `cache.ts` (`PluginScanCache`, ключ
  `sha256(версияПравил\0source\0sourceUrl\0contentHash)` — **версия правил входит в ключ**
  (`PLUGIN_SCAN_RULES_VERSION`, `shared/src/types/plugin-scan.ts`): при изменении правил сканера старый
  вердикт из кэша **не переиспользуется** — идёт пересчёт; **in-process**, FIFO 100 записей),
  `hook.ts` (`createPluginScanHook` — дефолтная реализация seam'а
  `PluginScanHook`), `index.ts` — баррел. **Квоты** (`PLUGIN_SCAN_QUOTAS` + `PLUGIN_SCAN_QUOTA_SEVERITIES`,
  `shared/src/types/plugin-scan.ts`): 50 файлов / 1024 КиБ суммарно → `medium` (вердикт не выше `caution`),
  256 КиБ на файл → `high` (`dangerous`).
- `engine/plugins/layout.ts` — ADR-090: раскладка слоя плагинов на диске. `resolvePluginLayout`
  (приоритет корня: явный home > env `SYNTH_HOME` > `{dataDir}/plugin` — ADR-079) →
  `<home>/plugin/{installed,quarantine,plugins.lock.json,plugins.json,plugin-approvals.json}`;
  `pluginInstalledDir`/
  `pluginQuarantineDir` (`<name>@<version>`); `stagePluginBundle` (решение install-policy: `allow` →
  в `installed/` + `PLUGIN_INTEGRITY.json`; `ask`/`block` → остаётся в `quarantine/`, в `installed/`
  **не попадает**); `releaseFromQuarantine` (перенос из карантина после подтверждения владельца).
  `PLUGIN_INTEGRITY.json` (Ф5а) хранит не только `sha256`/`source`/`fetched_at`, но и `trust_level?`/
  `install_kind?`/`identifier?`/`ref?` — иначе подтверждение из карантина не знало бы фактическое
  доверие (его резолвит источник, не манифест).
- `engine/plugins/approval.ts` — ADR-090 п. 9: **подтверждение установки** (`caution`): привязка к
  **content-hash** бандла, срок **24 ч** (`PLUGIN_APPROVAL_TTL_MS`/`PLUGIN_APPROVAL_TTL_HOURS`),
  кто выдал и когда. Состояние — `FilePluginApprovalStore` (файл `plugin-approvals.json` в **корне
  раскладки**, атомарная запись tmp→rename; путь — `PluginLayout.approvalsPath`, т.е. запись идёт
  через раскладку слоя плагинов, а не мимо неё), `MemoryPluginApprovalStore` — для тестов.
  Подтверждение лежит **вне** каталога бандла: замена бандла в карантине не стирает его, и
  расхождение хешей видно (`plugin.approval_stale`). Выдаётся на пути `install-policy: ask`,
  проверяется в `approve` **первым** (истёк срок → `plugin.approval_expired`; хеш не совпал →
  `plugin.approval_stale`); отдельного API отзыва нет.
- **Бюджеты слоя плагинов (долги Д3).** `OrchestratorOptions.promptBlockMaxChars` → `ComposerContext`
  (`plugins.promptBlockMaxChars`; до Д3 ключ **не доходил** до композера и бюджет всегда был дефолтным);
  `OrchestratorOptions.llmFilterTimeoutMs` → `LlmFilterRegistry`. Живое применение —
  `setPromptBlockMaxChars` (со следующего хода) и `setLlmFilterTimeoutMs` (последующие регистрации
  фильтров) через `onPluginsChange` роута `/api/v2/settings/plugins` (эффективный `mergePluginsConfig`).
  Остальные ключи секции — только рестартом (инвариант 24).
- `engine/plugins/runtime.ts` — **Ф5б-1: `PluginRuntime`** — сборка слоя плагинов на инстанс:
  раскладка (`resolvePluginLayout`), порты `StorageContext.pluginAudit`/`pluginLock` (ADR-096), `PluginHost`
  (с `createInlinePluginLoader` по умолчанию), `PluginInstaller`; реестры `promptBlocks`/`llmFilters`/`tools`
  — **те же экземпляры**, что у оркестратора и композера (иначе вклады попадут в «теневой» реестр).
  `activateInstalled({actor})`: lock (порядок по имени) → дескриптор (`rootDir` из раскладки,
  `entry`/`content_hash`/`trust_level` из записи, `installKind: 'deploy'`, `files` — `collectBundleFiles`,
  иначе шаг integrity отклонит плагин) → `host.activate`; уже активные пропускаются; **никогда не бросает**,
  сбой одного плагина не мешает остальным; `executionEnabled=false` → `[]`. `list()` — установленные +
  `active`/`mode` (карантин не входит); `activate(name)`/`deactivate(name)` — по lock без броска
  (`plugin.not_found`/`plugin.not_active`); `listAudit(opts)` — **чтение журнала аудита** через порт
  `pluginAudit` (записи «свежие первыми», фильтры `plugin`/`action`/`outcome`, `limit`; чтение не
  создаёт записей) — его отдаёт `GET /api/v2/plugins/audit`; `dispose()` — деактивация в обратном
  порядке.
  `OrchestratorOptions.promptBlocks` прокидывается в `SystemPromptComposer` — **один** реестр на инстанс
  (до Ф5б-1 композер создавал собственный, и блоки плагинов в промпт не попадали).
- `engine/plugins/installer.ts` — **Ф5а: `PluginInstaller`**, сервис установки/подтверждения/снятия
  (API/CLI — Ф5б/Ф5в). `installFromDirectory({dir, trustLevel, source, identifier?, ref?, installKind?,
  activate?, actor?})`: порядок **манифест (`validatePackManifest`, `kind: 'plugin'`) → состав бандла и
  content-hash → fail-closed (`scan=disabled` + `executionEnabled`) → trust-floor → скан →
  `runtimeInstall=deny` → install-policy**; `allow` → `installed/<name>@<version>/` + `lock.save` +
  аудит `install`; `ask` → `quarantine/…` (lock **не** пишется, аудит `install/rejected`
  `plugin.approval_required`); `block`/`dangerous` → `plugin.scan_rejected`. `approve(name, {version?,
  activate?})` ищет lock, затем карантин; **первым** проверяет подтверждение установки (ADR-090 п. 9:
  срок 24 ч → `plugin.approval_expired`, несовпадение content-hash → `plugin.approval_stale`), затем
  сверяет `PLUGIN_INTEGRITY.json` с фактическим хешем
  (`plugin.integrity_mismatch`/`plugin.integrity_unverifiable`), повторяет гейты и переносит
  `releaseFromQuarantine` только без `block`; нет данных доверия → fail-closed `community`.
  `uninstall(name, {removeFiles?})` — деактивация активного (`host.deactivate`) → `lock.delete` →
  `rm -rf installed/<name>@<version>` и одноимённого карантина → аудит `uninstall`; повтор —
  `{removed:false}` без записи. `activation: true` вызывает `host.activate` с `rootDir`/`files`/
  `contentHash`/`entry`; отказ активации установку не отменяет. **Правило `entry`**:
  `dist/index.js` → первый по алфавиту `.js`/`.mjs` в `dist/` → `dist/index.js`. Состав бандла:
  рекурсивный обход (сортировка, симлинки/`node_modules`/`.git` пропускаются, `PLUGIN_INTEGRITY.json`
  исключён); бинарные файлы не входят в `files`/content-hash, но **копируются байтами** при
  установке (`PluginBundleStageInput.binaryFiles`/`sourceDir` → `mkdir -p` + `copyFile`, containment
  относительного пути) — поэтому хеш совпадает с `scanPluginDirectory`, а ассеты не теряются.
  После успешной установки новой версии каталог предыдущей удаляется (`_cleanupPreviousVersion`),
  **кроме** случая, когда плагин активен (модуль загружен в процесс) — тогда остаётся + warning. Идемпотентность: lock —
  upsert по имени (`installed_at` иммутабелен, `updated_at` обновляется); другая версия заменяет
  запись, каталог прежней версии остаётся (известное ограничение, чистка — Ф5б).
  **Д1 — `installFromSource(request)`** (`PluginInstallFromSourceRequest`: `kind`/`ref`/`version?`/
  `sha256?` + `trustLevel`/`installKind?`/`activate?`/`actor?`/`sourceContext?`): резолвит источник
  (`sources.ts`) → `installFromDirectory` с `source`/`identifier`/`ref` резолвера → `cleanup()` в
  `finally` (ошибка уборки — warning); ошибка резолвинга → `plugin.source_unavailable` (аудит
  `install/rejected`), на диск ничего не пишется.
- `engine/plugins/archive.ts` — **Д1: свой tar-ридер и распаковка** `.tar.gz`/`.tgz` **без новых
  зависимостей** (`node:zlib` + разбор tar; `node:zlib/promises` в Node нет — `promisify`).
  `extractPluginArchive(bytes, {limits?, stripPrefix?, destDir?})` → `{dir, files, totalBytes, cleanup}`:
  блоки 512, ustar/pax (`x`/`g`)/GNU long name (`L`), **только** обычные файлы (`0`/`NUL`/`7`) и каталоги
  (`5`); симлинки/hardlink/устройства/FIFO — отказ; путь нормализуется (`\`→`/`, `./`), отклоняются
  абсолютный путь, `..`, windows-диск (`C:`), NUL, пустое имя файла, длина > `maxPathLength`; лимиты
  **500 записей / 16 МиБ файл / 64 МиБ сумма** проверяются по заголовку до записи (плюс
  `maxOutputLength` у `gunzip` — защита от бомбы); `stripPrefix` срезается только если **все** записи
  под ним (иначе «неожиданная раскладка архива»); `destDir` по умолчанию `mkdtemp(<tmp>/synth-plugin-)`,
  финальная проверка `resolve(destDir, rel)` на containment; `cleanup` идемпотентен. Модуль **не**
  переиспользует `maintenance/archive.ts` (ADR-091): там симлинки пропускаются и pax не разбирается.
- `engine/plugins/sources.ts` — **Д1: резолвинг источников установки** `dir`/`archive`/`npm`/`url`
  (`PLUGIN_INSTALL_SOURCE_KINDS`, `inferPluginSourceKind`, `isValidNpmPackageName`,
  `PluginSourceError` с `code: invalid_request|network|integrity|archive`). `dir` — обязательный
  `synth.pack` (иначе отказ), `cleanup` — no-op; `archive` — лимит `maxDownloadBytes` (32 МиБ) и
  `ref: sha256:<hash архива>`; `npm` — имя по
  `^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$`, metadata `https://registry.npmjs.org/<name>`
  (scoped → `@scope%2Fname`), **обязательный** `dist.integrity` (SRI `sha512`) + `dist.shasum` при
  наличии, `stripPrefix: 'package'`, `ref` — точная версия; `url` — только `https:` и **обязательный**
  `sha256` (64 hex), `ref: sha256:<hash>`. Сеть — **только** `ctx.fetch ?? egressFetch` (ADR-099),
  `redirect: 'manual'`, до 3 переходов с повторной проверкой `https:`, не-2xx → отказ, таймаут 30 с,
  тело читается стримом с подсчётом байт. В раскладку плагинов ничего не пишет — только tmp-каталог.
- `cli/plugin-commands.ts` — **Ф5б-3: CLI `synth plugin *`**. `createPluginCommand` (группа `plugin`:
  `list` (`--json`), `install <ref>` (`--source dir|archive|npm|url` — по умолчанию вид выводится по
  `<ref>`; `--version`/`--sha256`/`--trust`/`--activate`/`--yes` — источник: каталог, `.tgz`/`.tar.gz`,
  npm-имя или https-URL; `--sha256` обязателен для `url`), `approve`, `enable`,
  `disable`, `remove` (`--keep-files`/`--yes`), `scan <path>` (dry-run)) и `createPluginCliContext`
  (сборка: `loadConfig` → `resolveHome`/`resolveDataDir` → `resolvePluginLayout` → `buildStorageContext`
  с `pluginLockPath` из раскладки → `mergePluginsConfig(config, runtime)` → `PluginRuntime`; при
  `backend=postgres` — тот же путь, что `doctor`/`backup`). Контекст освобождается в `finally`
  (`dispose` + `close`), коды — `process.exitCode`: `0` успех/карантин, `1` отказ (код причины в stderr).
  **`install` — офлайн-операция**: передаёт `installKind: 'deploy'`, поэтому `plugins.runtimeInstall`
  к ней не применяется; изменения — после рестарта (инвариант 24). `enable`/`disable` в одноразовом
  процессе проверяют пайплайн, но не переключают живой инстанс (для этого API/UI). Подключён в
  `main.ts` **и** `packages/synth/src/cli.ts` (subpath-экспорт `./cli/plugin-commands.js` — точный путь,
  wildcard не резолвится TS).
- `cli/memory-commands.ts` — **CLI `synth memory`** (ADR-107 / ADR-160): тонкий клиент HTTP API v2 портала
  памяти (`status`/`list`/`index`/`rebuild`/`drop` + `providers`/`stats`/`clear`; логики памяти в CLI нет — только вызовы
  `/api/v2/memory/*` **работающего** инстанса, поэтому нужны запущенный инстанс и токен).
  Подключение: `--url` → `remote.backendUrl` → `http://127.0.0.1:<port>`; ключ — `--token` →
  `SYNTH_API_KEY` → `core.apiKey` → файл `{dataDir}/secrets/api-key` (файл читается, не создаётся;
  значение ключа нигде не печатается — инвариант 13). Флаги: `--scope project|instance`
  (область индекса; у `instance` + `--source files` `projectId` — **источник корпуса**, для `facts`
  не нужен; значение проверяется локально → `VALIDATION_ERROR`, код выхода 1), `--wait`
  (опрос состояния до `ready`/`failed`), `--timeout`, `--json`, `--yes` (для `drop`).
  Коды выхода: `0` — успех, `1` — отказ (HTTP-ошибка, сеть, нет токена, `drop` без `--yes`,
  таймаут ожидания).
- `cli/mcp-commands.ts` — **CLI `synth mcp`** (ADR-071/ADR-131): тонкий клиент реестра MCP
  локального инстанса (`list`/`add`/`test`/`remove`/`reconnect`), без дублирования логики
  HTTP-контура; ключ читается внутри процесса (env/config/`{dataDir}/secrets/api-key`) и
  **не печатается**. Скоуп записи — как в модели ADR-152: `--origin instance|project`
  (дефолт `instance`), проектная запись — `--project <projectId>` (`origin:'project'`
  включён самим флагом; `--origin project` без проекта — `VALIDATION_ERROR` без запроса);
  личного `user`-скоупа нет. Подключён в `main.ts` и `packages/synth/src/cli.ts`.
- `cli/service-commands.ts` — **CLI `synth service`** (ADR-134): userspace-сервис
  `systemd --user` (`install|status|start|stop|restart|enable|disable|logs|uninstall`,
  `--print-unit`/`--dry-run`/`--json`). Unit — единый шаблон (`renderServiceUnit`:
  `SYNTH_RESTART_MODE=process`, `Restart=on-failure`, `RestartForceExitStatus=75`),
  маркер `Managed by synth service install` (чужой unit — только `--force`),
  env-файл `0600` без секретов, `loginctl enable-linger` best-effort, `logs` —
  `journalctl --user -u synth`. Внешние команды, `/health` и окружение инъектируются
  (`ServiceCommandDeps`) — тесты не трогают реальный systemd. Подключён в `main.ts` и
  `packages/synth/src/cli.ts`; встроенный скилл `synth-service` — в `engine/skills/builtin.ts`.
- `server/routes/plugins.ts` — **Ф5б-2: HTTP-контур плагинов**. `createPluginsRoutes(auth, deps, opts)`:
  `GET /`, `GET /audit` (**журнал действий плагинов**: `{entries}` — хвост, `limit` (дефолт 50,
  максимум 500) и фильтр `plugin`; маршрут объявлен **до** `/:name`; guard — `readGuard`, чтение
  не создаёт записей), `GET /:name` (манифест + `PLUGIN_INTEGRITY.json` — best-effort, порча не даёт 500),
  `POST /install` (`201`/`202`/`400`/`403`/`409`/`502`; тело `{source?, path?, name?, version?, url?,
  sha256?, trustLevel?}` — вид источника выводится из полей, старое `{path}` = `dir`; метка `source` в
  lock — результат резолвинга; `plugin.source_unavailable` → `400` локально / `502` сетево),
  `POST /:name/approve`, `/:name/enable`, `/:name/disable`, `DELETE /:name`
  (идемпотентно), `POST /update` (**501**, долги Д2). Таблица `PLUGIN_REASON_HTTP` (причина → HTTP) и
  `httpStatusForRejection` — **единственное** место маппинга. `createPluginSettingsRoutes` —
  `/api/v2/settings/plugins` (`pluginsConfigSchema.partial().strict()`, неизвестный ключ → 400,
  `restartRequired: true` всегда — рантайм собирается при старте, инвариант 24). Монтаж: core —
  `requireAuth` + `localInstall: true`; managed — ADMIN, install/enable — scope `addons:install`, approve и
  DELETE — только ADMIN, `localInstall: false` (запрещает **только** локальные `dir`/`archive`;
  сетевые `npm`/`url` разрешены — это не путь с ФС хоста). Опция `sourceContext` — инъекция
  сети/лимитов источников (тесты). ⚠️ Backend импортирует core из `dist` — после правок
  `server/routes/*` обязателен `pnpm --filter @itphx/synth-core build` перед backend-тестами.
- **Гибридный контур плагинов (Ф7).** `engine/plugins/hybrid-policy.ts` — `resolvePluginServerPolicy`
  (эффективная политика инстанса), `describePluginServerPolicy` (представление для API: список имён
  — только при `mode: 'allowlist'`), `pluginServerPolicyStatus`; контракт — в `shared`
  (`types/plugin-hybrid.ts`: публичный сигнал `{enabled, mode}`, статусы
  `unverified|allowed|denied`, `PLUGIN_ID_HEADER` = `X-Synth-Plugin-Id`, `PLUGIN_INVOKE_SCOPE` =
  `plugins:invoke`). **Уровень 1 (cooperative):** `PluginHostOptions.serverPolicy` — резолвер
  серверной политики; в шаге `policy` активации режим `allowlist` без плагина в списке → отказ
  `plugin.hybrid_not_allowed` (HTTP 403), политика неизвестна → активация проходит, а
  `PluginRuntimeEntry.serverPolicy` = `unverified` (маркер «не проверен сервером»). Поле
  `serverPolicy` опциональное: при отсутствии резолвера/его `null` (standalone без гибрид-подключения,
  managed) серверная политика не применима — поле в `list()` не отдаётся. **Уровень 2
  (server-scoped токены):** `POST /api/v2/plugins/token` (выдача service-key с привязкой
  `plugin_id`; секрет единожды, at-rest sha256; `opts.tokenGuard` — ADMIN в managed) и
  enforcement на границе — `checkPluginTokenBinding`/`requirePluginTokenBinding`
  (`server/service-scope.ts`): заголовок `X-Synth-Plugin-Id` должен совпадать с `plugin_id`, scope
  `plugins:invoke` обязателен, `plugin_id` — в серверном allow-list при `mode: 'allowlist'`;
  fail-closed, отказы 403 `PLUGIN_ID_MISMATCH`/`SCOPE_REQUIRED`/`PLUGIN_NOT_ALLOWED`. Правило
  действует на все серверные API (guard вешается после `requireAuth`, где уже разрешён
  service-кредентал). Дискавери: `remote/connection.ts` — сигнал `plugins` из `/auth/oidc-meta` и
  `refreshPluginPolicy()` (полный allow-list из `GET /api/v2/settings/plugins`, кэш с TTL).
- **Managed deploy-time (Ф5в).** `engine/plugins/deploy.ts` — `listDeployPlugins(dir)`: подкаталоги =
  бандлы, манифест `synth.pack` валидируется, битый → запись пропущена с `warn` (разбор не ломается).
  `PluginRuntime.installDeployPlugins({actor})` — установка образных бандлов (**те же** гейты, что у
  обычной установки; `source: 'deploy'`, `identifier` = путь, `installKind: 'deploy'`, без активации);
  та же версия и тот же content-hash → `skipped`; ошибка одного бандла → `failed` + `warn`, старт не
  падает. Порядок в `main.ts` (оба режима): установка → активация. **Неприкосновенность:** плагин
  управляемый ⇔ `managedReadonly === true` **и** (`lock.source === 'deploy'` **или** `identifier`
  внутри `plugins.deployDir`); `uninstall`/`update` → отказ `plugin.managed_readonly` (**28** кодов),
  API → 403, CLI → код 1.
- **Транспорты исполнения (Ф4б-1/Ф4б-2/Ф4б-3).** `engine/plugins/remote/*`: `client.ts`
  (`RemotePluginClient` — **только loopback** `127.0.0.1/::1/localhost`, bearer на `/capabilities` и
  `/invoke`, таймаут через `AbortSignal`, токен вырезается из текстов ошибок), `loader.ts`
  (`createRemotePluginLoader` — режим `remote|both`, `descriptor.remote {url,token}` приоритетнее,
  `capabilities()` до активации, прокси-регистрация блоков/фильтров **и тулов** с валидацией
  ответов: тул регистрируется через `facade.registerTool` с JSON-Schema из протокола, `execute` →
  `POST /invoke` `{parameters, context}` → `{content, isError?}`),
  `process.ts` (`PluginProcessManager` — spawn `process.execPath` без shell, env **ровно**
  `PATH`/`NODE_ENV`/`SYNTH_PLUGIN_PORT`/`SYNTH_PLUGIN_TOKEN`, готовность по строке
  `SYNTH_PLUGIN_READY port=<n>` + опрос `/health`, адрес только `127.0.0.1`, `SIGTERM`→`SIGKILL`,
  токен-файл `{dataDir}/secrets/plugin-token` — `0600`, каталог `0700`, read-after-write ради общих
  PVC реплик). **Выбор транспорта** — в шаге `import` хоста (`_selectLoader`): `descriptor.remote` →
  remote; `manifest.mode` (`inline`/`remote`/`both`, дефолт `inline`); `both` → inline при наличии
  `dist/index.js`. Загрузчики — опция хоста `loaders: { inline?, remote? }` (`loader` = inline).
  `PluginRuntime` получает `loaders` и `processManager` — `dispose()` гасит процессы плагинов.
  В lock — `mode`/`remote_entry` (PostgreSQL: миграция `010_plugin_lock_mode`); `mode: remote` без
  `dist/server.js` → отказ `plugin.remote_entry_missing` (**27** кодов отказа).
- **Обновление и откат (долги Д2).** `PluginInstaller.update(name, {version?, sha256?, activate?})`:
  источник берётся **из lock** (`npm` → `identifier` + `version`/`latest`; `local` → существующий каталог
  (`dir`) или `.tgz|.tar.gz` (`archive`); `url` → `identifier` + **обязательный** новый `sha256`;
  `catalog`/прочее → `plugin.source_unavailable`); резолвинг → `collectBundleFiles` + hash → совпал с
  lock → **`unchanged`** (ни lock, ни `updated_at` не меняются); иначе `installFromDirectory` с
  `keepPrevious: true` (каталог прежней версии **не** удаляется, в lock пишется
  `previous = {version, content_hash, entry?, installed_at}` — **одна** ступень), затем активация по
  факту (был активен → деактивация старого модуля + активация нового; `activate` переопределяет).
  Доверие — из lock (не запрашивается заново); гейты — те же, что у установки. `rollback(name)`:
  ступень `previous` + каталог `installed/<name>@<prev>` обязательны (иначе `plugin.rollback_unavailable`
  — новый код), деактивация активного → **swap** (`version`/`content_hash`/`entry` ← `previous`,
  `previous` ← откатанная; `installed_at` иммутабелен) → аудит `rollback` → активация откатанной
  версии. Хранилище: `PluginLockEntry.previous` — файл/память как есть, PG — колонка `previous jsonb`
  (миграция `009_plugin_lock_previous`), кейс в контрактном suite порта.
- **Шаг trust/scan в `PluginHost` (Ф2).** Порядок: **trust-floor → скан → install-policy**.
  Trust-floor проверяется **до** install-policy (`plugins.trustFloor`; ниже порога — отказ
  `plugin.trust_below_floor` **при любом вердикте**). Скан — встроенный или подключённый хук
  (`PluginScanHook`): вердикт `dangerous` → `plugin.scan_rejected` (блок), `caution` →
  `plugin.approval_required` (**ask**, не блок) — по ячейке `kind: 'plugin'` матрицы install-policy
  (`installPolicyDecision`, `shared/src/types/plugin-scan.ts`). Сбой сканера — **fail-closed**
  (`plugin.scan_rejected`). При `plugins.scan: 'disabled'` сканирование **не выполняется**, вердикт
  `safe`, в аудите — `scanPerformed: false`; доверие при этом всё равно проверяется по trust-floor.
  **Аудит:** действия `install`/`activate`/`deactivate`/`rollback`/`uninstall`/`scan`/`filter`
  (`PLUGIN_AUDIT_ACTIONS`; порядок — жизненный цикл; `rollback` добавлен долгами Д2); запись получила
  поля `scanVerdict?`/`scanPerformed?`/`scanFindings?`.
  **Сервисы фасада (ADR-107).** Помимо трёх регистраций фасад отдаёт доступ к ресурсам инстанса:
  `memory` (порты памяти через scoped-обёртку `scoped-memory.ts`; namespace `plugin:<имя>` навязывает
  хост, чужие записи выглядят как «не найдено»), `embed` (инъекция `PluginEmbedFn` из `deps.ts` →
  `GatewayProvider.embed`; лимиты 64 текста / 8 000 символов / 64 000 суммарно; код
  `plugin.embedding_not_configured`; конфиг `plugins.embeddingProvider`/`embeddingModel`) и
  `getSettings` (чтение `plugins[<имя>].settings` из `plugins.json`; ридер по умолчанию — `runtime.ts`
  по `layout.settingsPath`; запись — `engine/plugins/settings.ts` `writePluginSettings` + `PUT /api/v2/plugins/:name/settings`, ADR-160 Ф5), `secrets` (ADR-160 Ф7: `obfuscate`/`deobfuscate`/`containsSecrets` поверх карты сессии и vault-резолвера — `engine/plugins/secrets-service.ts`, аудит `scope:'vault'`/`action:'use'` без значений), `embedding` (фактическая модель хоста `provider/model` из
  `plugins.embeddingProvider`/`embeddingModel` — нужна плагину для фингерпринта индекса: смена
  модели при той же размерности помечает индекс `stale`) и `security` (предикаты «файл/каталог
  секрета» — `engine/security/secret-files.ts`; список имён живёт в ядре, потому что сканер
  расширений считает упоминание таких имён эксфильтрацией и блокирует бандл). Сервисы доступны
  **только `inline`**: wire-протокол v1 покрывает три точки.
  Новый доступ к ресурсам инстанса оформляется как **сервис фасада + ADR**, а не как ещё один метод
  «по месту».
- `engine/pipelines/*` — ADR-101: **второй движок** рядом с `ChatOrchestrator`
  (шаг пайплайна ≠ сессия; движок сам по себе не знает про HTTP/сессии/очередь).
  `engine.ts` — `PipelineEngine`: цикл прогона по опубликованной версии спецификации,
  выбор следующего узла (`planner.ts`: условные переходы по порядку → линейный переход,
  лимит `MAX_PIPELINE_TRANSITIONS`), условия (`condition.ts` — структурированный DSL
  `{path, op, value}`, fail-soft, без `eval`), маппинг входа шага (`mapping.ts`),
  пути (`paths.ts`), санитизация payload'а журнала (`payload.ts`), ретраи/таймауты шага,
  HITL-пауза (`awaiting_human`) и возобновление (`resume`), отмена через `AbortSignal`.
  `step-context.ts` — контекст шага (`buildPipelineStepContext`: проект, workspace,
  режим пайплайна, инструменты, MCP-скоуп, проектные инструкции, скиллы, агент шага);
  `permissions.ts` — permission-обёртка (`checkPipelineToolPermission` поверх
  `PermissionEvaluator.check()`; `ask` → гейт); `gate.ts` — помощники гейта и активный
  таймаут; `exits.ts` — `createPipelineExitHandler` (выходы `session`/`file`/`gateway`/
  `none`, containment файла по workspace, ADR-075); `types.ts` — `StepExecutor`/
  `StepOutcome`/`StepGateOutcome`. Исполнители — `executors/`: `tool-step.ts`
  (через `executeToolDef`), `script-step.ts` (только через shell-тул `execute_shell`),
  `human-step.ts` (HITL-вопрос с таймаутом), `agent-step.ts` (**свой Tool-Use-цикл внутри
  движка**: LLM — только через `GatewayProvider`; температура шага —
  `step.agent.temperature ?? provider.temperature` (клон через `withTemperature`);
  `ask` → гейт `tool_approval` →
  `resume` применяет одобрение к тому же вызову), `common.ts` (общая «проверка права +
  вызов тула»). **Вложения прогона (ADR-115 × ADR-101, `engine/pipelines/attachments.ts`)**:
  прогон носит только ссылки (байты — в blob, ADR-116), вход — `trigger.payload.attachments`,
  проверяется до старта теми же правилами, что приём события (`validatePipelineAttachments`:
  контур `attachments/`, объект существует, метаданные совпадают со sidecar, лимиты
  `maxFilesPerMessage`/`maxBytesPerFile`/`maxBytesPerSession`; без сервиса/порта — fail-closed);
  `collectStepAttachmentRefs` собирает ссылки шага из входа, значений маппинга (`ctx.input`, корни
  путей — `prev.output.*`/`prev.artifacts`/`trigger.payload.*`/`vars.*`) и артефактов
  предыдущего шага с `kind: 'blob'`, а `hydrateStepAttachments` кладёт их ссылками в `mediaRefs`
  и гидрирует **тем же** швом, что сессии (`prepareRequestMessages` → `hydrateMediaRefs`:
  `stripMetadata`, лимит base64, фильтр модальностей, `derive`). Материализации отброшенного
  в workspace у шага **нет** — модель
  видит только причину; ссылки прогона регистрируются в `blob_refs`
  (`ownerKind: 'pipeline-run'`). Точки расширения: `StepExecutor` (по виду узла), `PipelineExitHandler`,
  зависимости `PipelineEngineDeps` (`projectStore`/`toolRegistry`/`mcpManager`/
  `instructionsResolver`/`agentRegistry`/`skillsCatalog`/`exits`/`metrics`/
  `securityContentFilter` — живой `{ getConfig, dictionaryStore }` для IPI-фильтра шага) — глобальных
  синглтонов нет, сборка — в `server/app/deps.ts` (standalone) и `backend/app/deps.ts`
  (managed).
- `engine/pipelines/plugin-pipelines.ts` — ADR-160 (Ф10): **шаблоны пайплайнов плагинов** инстанса (`syncPluginPipelines`): активные плагины с `provides.pipelines[].definition` (`PipelineSpec` без серверных полей, id `plugin:<name>:<id>`) → записи `scope:'instance'` с провенансом `installedBy: {pack, version}` и опубликованной версией 1; идемпотентно (существующий шаблон не перезаписывается), записи неактивных плагинов удаляются, legacy `builtin:memory-*` не трогаются (миграция Ф11). Вызывается при старте (`main.ts` после старт-активации), в хуках жизненного цикла плагинов (`mount-routes`) и при сборке движка. Встроенных шаблонов памяти в ядре больше нет. `POST /pipeline-templates/:tid/instantiate` с `ensure:true` возвращает существующий пайплайн проекта по `installedBy.templateId` (200) или создаёт (201).
- `server/routes/pipeline-project-routes.ts` — ADR-101 (Э6): `createPipelineProjectRoutes`
  — единая фабрика (core + backend) для трёх контуров: пайплайны проекта
  (`/projects/:id/pipelines*` — создание, правка черновика, публикация неизменяемой
  версии, удаление), прогоны (`/pipeline-runs/:runId*` — заголовок + журнал, HITL
  `resume`, отмена `cancel`) и шаблоны инстанца (`/pipeline-templates*` — список и
  инстанцирование в проект). `legacyDefinitionToPipelineSpec` — конвертация
  legacy-определения ADR-100 в `PipelineSpec` **на лету при инстанцировании** (шаги
  `agent` → узлы `agent`; шаги `loop` не конвертируются — 409
  `PIPELINE_TEMPLATE_UNSUPPORTED`; миграций данных нет). Права — по правилам проекта
  (ADR-089 §5.5/§5.8): чтение — право чтения, запись — право изменения содержимого
  (инвариант 21); шаблоны — ADMIN; service-key — scope `automation:install` + проекция
  `allowedProjects`. Проверка доступа — **на границе** (guard), в обработчиках её нет
  (инвариант 16).
- `engine/events/*` — ADR-089: `EventRouter` (`allowedSources` → dedup → `EventBinding`
  → `RouteRuleProvider` → фоллбек: при `autoBind` и `identity.chatKey|threadKey` — `{kind:'bind'}`
  (auto-bind, `signals:['auto-bind']`), иначе по `defaultMode`: `bound` → `drop no_route`,
  `ephemeral` → временная сессия; `updateConfig` — live-обновление из runtime-настроек),
  `RequestSessionService` (единый funnel:
  explicit → `direct`, внешние → Router; резолвинг `agentTemplate` через
  `AgentRegistry` + политика `unknownAgentTemplate` `drop`/`default-agent`;
  `deps.bindingStore` — материализация `kind:'bind'`: постоянная сессия без `expiresAt` +
  `EventBinding{mode:'bound'}`, повтор/гонка → переиспользование привязки;
  `deps.resolveLlmDefaults` — добор дефолтных `provider`/`model` инстанса
  (`llm.defaultProvider`/`llm.defaultModel`) для `ephemeral`/`bind`/explicit;
  `deps.resolveDefaultAgent` — агент по умолчанию инстанса для событийной сессии без
  явного шаблона (`_resolveSessionAgent`: приоритет явного шаблона; `unknownAgentTemplate: 'drop'`
  → `agent_not_found`; без резолвера — `agentRole` не проставляется; проводка —
  core `createStandaloneApp`/backend `createBackendApp`: `getDefaultAgentId` — значение
  раздела «Агенты» поверх `DEFAULT_AGENT_ID`);
  `_maybeReassignOwner` — при доставке в **существующую** сессию (`kind:'bound'`, `kind:'bind'`
  с найденной привязкой) владелец-человек из `deps.resolveExternalIdentity` переустанавливается,
  если текущий пуст/машинный (`service:<keyId>`), сессия сохраняется и уведомляется хаб
  (`onSessionMaterialized`); «чужой человеческий» владелец не трогается, несопознанный/ошибка — fail-safe;
  `deps.resolveExternalIdentity` — резолвинг внешнего отправителя (`identity.principalId`)
  в пользователя инстанса (человек-владелец, приоритетнее чата; профильная ветка возвращает
  и `roles` профиля — базу эффективных прав, ADR-089 этап 5);
  `deps.identityMap` — маппинг `identity.principalId`/`chatKey` на владельца сессии;
  `deps.issueIdentityClaim` — выпуск одноразового claim-кода неизвестному отправителю
  (вызывается в `handleEvent`, когда резолвер вернул `null` и задан `identity.principalId`;
  результат — `identityHint` в ответе ingest, ADR-089 claim-flow);
  `deps.onSessionMaterialized` — колбэк после создания сессии до доставки (подписка хаба);
  `updateConfig` — live TTL/политика/identityMap),
  `identity-roles.ts` (ADR-089 этап 5: `resolveEffectiveRoles(profileRoles, identityRoles)` →
  `{roles, linked}` — эффективные роли внешнего отправителя: база — роли профиля, `identity.roles`
  только **сужают** (пересечение, не повышают), несопознанный (`profileRoles === null`) → `[]`/
  `linked:false` (fail-closed); `normalizeRole` — trim+upper. `RequestSessionService.handleEvent`
  считает роли **от самого отправителя** (`_resolveDeliveryContext`, резолвер внешней идентичности;
  ошибка резолвера → fail-closed `[]`) и передаёт их в `deliver` контекстом
  `EventDeliveryContext {roles, linked}` — `deliver` (core/backend) пишет `metadata.effective_roles`/
  `identity_linked`. **Роль-оси в permission-слое (`PermissionEvaluator`, ADR-029) нет — by design:**
  роли = доступность **эндпоинтов** (HTTP), внутри сессии тулы/разрешения одинаковы для всех (режим,
  capabilities агента, MCP/скиллы). Роли доставляются в ход для аудита/attribution; машинный доступ
  интеграций сужается scoped **service-key** (ADR-052). Практический эффект:
  права машинного аккаунта шлюза не раздаются внешним отправителям),
  `external-identity.ts` (`createExternalIdentityResolver({profiles, getIdentityMap})` — резолвер
  внешнего отправителя → `{userId, displayName?, roles?} | null`: override `identityMap` (по `principalId`,
  затем `chatKey`; роли не несёт) → профиль по `parsePrincipalId` (`identities`, + роли профиля);
  `getIdentityMap` — геттер для live-обновления runtime-настройки; без кэша),
  `EventIngress` (ingest/нормализация) — **вложения события** (ADR-115 × ADR-089):
  `attachments?: EventAttachmentRef[]` проверяются **до** роутинга/дедупа
  (`_validateAttachments`: явный `dedupKey` обязателен — ключ по умолчанию строится из
  `payload` и для бинарного содержимого нестабилен; количество ≤ `attachments.maxFilesPerMessage`
  (без сервиса — жёсткий 10), путь строго под `attachments/`, объект существует и метаданные
  (`sha256`/`mime`/`size`) совпадают со sidecar, размер ≤ `maxBytesPerFile`; нет сервиса
  вложений → fail-closed `attachments_unavailable`). В сообщение сессии вложения попадают
  медиа-частями (`eventToMessage` + `appendMediaPlaceholders`), ссылки пишутся в `blob_refs`
  (`ownerKind: 'message'`); отказ — `EventAttachmentError` (400 `VALIDATION_ERROR` на роуте).
  `RouteRuleProvider` (seam),
  `ProjectRuleProvider` (правила `match` → `target` из `RouteRuleStore`; в цели
  `ephemeral`/`bind` — необязательное поле `pipeline: {id, step}` («ссылка на шаг
  пайплайна: эта сессия — шаг `step` пайплайна `id`») — **семантическое** поле
  (учёт экземпляров пайплайна и гейты), в `bound`/`queue` отвергается схемой),
  `DecisionRuleProvider` (`decision-rule-provider.ts`, ADR-084: decision-шаг после project-правил при
  `events.decisionRouting`, fail-safe → `null`; на успехе — лог `info('DECISION', …)` с агентом/уверенностью/
  порогом/моделью/latency, промахи — `warning` с latency; мета `confidence`/`signals` уезжает в решение),
  `target-decision.ts` (`decisionFromTarget` — единый маппинг цели, приклеивает `confidence`/`signals`;
  `pipeline` прокидывается в решение),
  `EventDelivery` (`run`/`defer` + необязательный `EventDeliveryContext {roles, linked}`), `credential.ts` (`EventKeyCredential` — контекст машинной
  аутентификации по API-ключу привязки: `keyId`/`bindingId`/`rateLimitPerMinute`, задел `scopes`/`principalId`),
  `key-rate-limiter.ts` (`KeyRateLimiter` — in-memory fixed-window 60 c per-key, ADR-089/ADR-052),
  `journal-prune.ts` (`startEventJournalPruner` — retention-очистка журнала: prune на старте и
  каждые 6 ч, `journalRetentionDays <= 0` — без ограничения), `types`. Хуки не
  эмитят — это делает `RequestSessionService`/оркестратор. `dedup-store.ts`
  (ADR-051/ADR-089): `DedupStore` — `MemoryDedupStore` (in-process `Set`, default) и
  `FileDedupStore` (межпроцессный атомарный claim `{dataDir}/events/dedup/<sha256(key)>`).
- `engine/scheduler/*` — ADR-051: `SchedulerService` (тикер `unref`, in-flight guard
  по `scheduleId`, catch-up на старте, Job-история, force-run `runNow`),
  `SchedulerRuleProvider` (cron-событие → `bound`/`queue`/`ephemeral`/`drop`),
  `cron.ts` (5 полей UTC), `duration.ts` (`30s|15m|1h|24h`), `schedule-time.ts`,
  `leader.ts` (`SchedulerLeader`: `AlwaysLeader` default / `FileLeader` — file-лок
  `{dataDir}/scheduler/leader.lock` / `LeaderCoordinator` — ретрай + heartbeat + детект потери); публикует `{source:'cron', type:'schedule_fired'}`
  через `EventIngress`, а перед публикацией (при наличии подписчиков) эмитит хук
  `schedule_fired` (async, метаданные расписания — `scheduleId`/`name`/`target`/`cron`/`trigger`,
  без текста задания; шина — `SchedulerServiceDeps.hooks`, ADR-030/Ф0 ADR-090).
  **Выбор лидера — периодический процесс, а не однократный `acquire()`** (`scheduler.leaderElection`).
  Единственный потребитель внутреннего лидера и единственный владелец лока — `LeaderCoordinator`
  (`start()`/`stop()` в deps, `stopLeader` на shutdown); он ретраит захват каждые `retryMs` (5 с,
  не чаще `tickMs`), продлевает лок и снимает лидерство, если `isLeader?.()` стал `false` (разрыв
  PG-соединения, перехват файлового лока), логируя переходы один раз (`[leader] стал лидером`).
  Поэтому в multi-replica **тикеры обязаны стартовать всегда** (тикер шедулера и страховочный тик
  таймеров ставятся независимо от мгновенного результата `acquire()`), а работу выполняет только
  текущий лидер (`isLeader()` в тике); «тяжёлые» шаги (prune Job-истории, catch-up, догон таймеров)
  — один раз на период лидерства (`_initDone`). Сервисы лок **не** отпускают (`release()` — no-op).
  Диагностика молчащих расписаний после раскатки — [docs/TROUBLESHOOTING.md](../../docs/TROUBLESHOOTING.md) §10.
  **Цель `pipeline` (ADR-101)** — исключение из маршрутизации: `ScheduleTarget =
  {mode:'pipeline', projectId, pipelineId, version?, payload?}` → прогон запускает **раннер прогонов**
  напрямую, событие в `EventIngress`/Router **не публикуется**, `payload` статический, пайплайн
  должен быть опубликован; Job — `decision:'pipeline'` с `pipelineId`/`runId`
  (`SchedulerRuleProvider` для такой цели отдаёт `null`).
- `engine/question/*` — ADR-112 (этап 1 roadmap 0.13 — блок 1.3): «вопрос пользователю»
  (`ask_user`). `service.ts` (`QuestionService`: `ask`/`answer`/`cancel`/`list`/`listPending`/
  `cancelSession`; ожидание ответа — в памяти процесса, таймер `unref`), `types.ts`
  (вход/выход вопроса, коды ошибок `QuestionError`/`QuestionNotFoundError`/…), `prune.ts`
  (`startQuestionPruner` — retention
  терминальных записей, сразу + каждые 6 ч). Публикует `user_question.asked`/
  `user_question.answered`/`user_question.cancelled` в канале сессии; в `user_question.asked`
  payload несёт `created_at` и `expires_at` (ISO-8601; `expires_at` — только при заданном
  таймауте) — по нему UI рисует обратный отсчёт. Тул — `engine/tools/
  question.ts` (переводит ответы модели в записи вопросов). Порт — `QuestionRepository`
  (`storage/ports/question-repository.ts`; файловый — `{dataDir}/questions.json`, в-памяти —
  `storage/memory/questions.ts`, PG — миграция `021_background_runs`; контракт —
  `storage/contract/question-repository.contract.ts`). Срок ожидания ответа по умолчанию **не
  задан** (`questions.timeoutMs = 0` — без таймера, без `expiresAt`); срок может задать тул
  `question` (`timeout` — **в секундах**, 300…86 400; не рекомендуется: по истечении вопрос снимается с причиной
  `timeout`).
- `engine/background/*` — ADR-111 (этап 1 roadmap 0.13 — блок 1.2): единый реестр фоновой
  работы. `service.ts` (`BackgroundRunService`: `startSubagent`/`startProcess`/`finish`/`stop`/
  `stopBySession`/`recoverOnStart`/`prune`/`buildSubagentNotification`; `stopBySession` (обход дерева
  `parentId`, глубина ≤ 5, только `running`) — публичный API сервиса, но «Стоп» сессии его больше
  **не** вызывает (решение 2026-10-31: прерывается только активный ход); лимиты сессии — `background.*`
  (считаются только по **живым** `running`-прогонам: терминальные записи — история реестра, её
  чистит retention, и лимит она не занимает; `maxRunsPerSession` — общий потолок одновременно идущих
  прогонов обоих видов);
  старт публикует `child.started`/`process.started`, терминальный переход —
  `process.exited`/`child.completed|failed|cancelled` в канал
  сессии-владельца; `metadata` уведомления родителю несёт метки прогона —
  `started_at`/`finished_at`/`duration_ms`/`exit_code`/`signal`/`command`/`cwd`/
  `agent_role`/`description` — для карточки результата в UI; конверт `<process …>`/
  `<subagent …>` для модели не меняется), `types.ts` (входы запуска, лимиты, коды ошибок, `BackgroundLimitExceededError`), `prune.ts`
  (`startBackgroundRunPruner` — retention, чистятся только терминальные записи). Порт —
  `BackgroundRunRepository` (`storage/ports/background-run-repository.ts`; файловый —
  `{dataDir}/processes/registry.json` (`storage/file-background-run-store.ts`), в-памяти —
  `storage/memory/background-runs.ts`, PG — `packages/storage-postgres/src/ports/
  background-runs.ts`, миграция `021_background_runs`; контракт —
  `storage/contract/background-run-repository.contract.ts`).
  `recoverOnStart()` **возвращает** переведённые записи (`status:'orphaned'`, summary
  `interrupted by restart`) — по ним boot-контур пишет durable-записи `restart` в историю
  сессий-владельцев (`engine/background/lost-records.ts`, ADR-150) и обновляет реестр; сами
  прогоны не перезапускаются (LLM-циклы — отдельным путём, ADR-149).
  Мастер-выключатель `background.enabled` гейтит **оба** вида фоновой работы:
  `task` (`task.background_disabled`) и `execute_shell` (`process.background_disabled`).
  Доставка уведомления родителю — приоритетная и единая для процессов и фоновых саб-агентов
  (`engine/background/notify-parent.ts`, `createBackgroundParentNotifier`): при активном ходе — в
  `steerInbox`, при отсутствии хода/исчерпании лимита инъекций — в **начало** `pendingMessages`
  (`enqueueUserMessage(..., { atFront: true })`); конверт процесса — `processID="bgr_…"` (адрес
  записи) + `execId="proc_…"` (id у порта), раньше `processID` нёс `proc_…` и тулы отвечали «не
  найден».
- `engine/processes/*` — ADR-113 (ADR-111): фоновые шелл-процессы. `service.ts`
  (`ProcessService`: `spawn` через `ExecutionPort.spawnBackground`, поток stdout/stderr в лог,
  `stop`, `logs`, **`openLiveLog({sessionId, processId})`**, **`adopt`**, **`readLogAtPath`**;
  лимит записи лога — `background.logMaxBytes`; `stop` публикует
  `process.stopped` в канал владельца — один раз на прогон, терминальный статус
  приходит позже — `process.exited`), `types.ts`
  (`BackgroundUnsupportedError`, `LiveProcessLog`, `liveProcessLogPath`, `LIVE_LOG_DIR`,
  `LIVE_LOG_ORPHAN_TTL_MS` и пр.), `prune.ts` (очистка логов). Логи — blob-хранилище
  (`BlobStore`), **три файла на прогон**: общий `processes/<id>.log` (stdout и stderr
  в порядке прихода) и по одному на поток — `processes/<id>.stdout.log` /
  `.stderr.log` (`processStreamLogPath`, `engine/background/service.ts`); предел размера
  — **свой у каждого файла** (переполнение одного не мешает писать остальные),
  признак усечения общего лога — `metadata.truncated`, потоков —
  `metadata.stdout_truncated`/`metadata.stderr_truncated`; retention удаляет все три
  файла вместе с записью, «сиротская» очистка не трогает файлы потоков живых записей.
  **Живой лог foreground-команды (ADR-145):** `openLiveLog` заводит писатель в
  `processes/live/<processId>.log` **без записи в реестр, без событий и без лимитов прогонов**
  (это только файл); `finish({keep})` удаляет его (`false`) или оставляет (`true`),
  `adopt` забирает тот же писатель и путь (`record.logPath`) — префикс не копируется.
  У detach-прогонов потоковых файлов **нет** (только общий лог); `prune.ts` для
  `processes/live/…` — **отдельное правило**: сирота (нет ссылки из реестра) удаляется
  только старше 1 ч, иначе сносило бы лог идущей команды.
  `ProcessService.logs(id, {stream})` — `combined` (по умолчанию) / `stdout` / `stderr`;
  файла потока нет у прогонов старше разделения (и у detach) — `null`; `readLogAtPath`
  отдаёт отрезок по прямому пути (тот же формат) — им пользуется
  `GET /processes/blocking/:id/logs`. **Фоновый запуск — в обеих
  реализациях**
  (inline и remote, ADR-077 шаг 7c): в `remote` процесс живёт на исполнителе, control
  plane наблюдает его опросом (журнал — 300 мс, состояние — 500 мс; стриминга на проводе
  нет), поэтому лог в control plane появляется с задержкой опроса и **дублируется** с
  журналом на исполнителе (до его `prune`). Исполнитель старой версии (протокол < 3, нет
  `features.background`) → `ExecutionError.code = 'EBACKGROUND'`
  (`EXECUTION_BACKGROUND_UNSUPPORTED_CODE`) → `background_unsupported`.
  **Снятие таймаута (ADR-145):** `ExecBackgroundProcess.retime?` (протокол 10,
  `features.backgroundRetime`) — `0` снимает, `> 0` переставляет отсчёт от вызова,
  после завершения no-op; нет метода — переставлять нельзя (detach отклоняется).
  **`ProcessSpawnInput.origin`** (`'user'|'agent'`, ADR-126 §5) пишется в запись реестра
  (`metadata.origin`); при `origin:'user'` (`BackgroundRunService._notifyParent`) терминальный
  переход **не** инжектит USER-сообщение в историю и не ставит автоход — человек инициировал
  запуск, агента будить не нужно (в отличие от запуска агентом, п. 4 ADR-113).
- `engine/worktree/*` — ADR-114 (per-session рабочий каталог): `WorktreeService`
  (`engine/worktree/service.ts` — git-операции **только** через порт `ExecutionPort` (ADR-077),
  корень `{workspacesRoot}/.worktrees/<projectId>`, создание/удаление/prune/sweep, детект secondary
  worktree, startup-скрипт проекта), `errors.ts` (типизированные ошибки с машинными кодами
  `WORKTREE_*` — HTTP-статус по коду), `events.ts` (`worktree.updated` + `fs.changed` один раз
  в канал проекта `project:<id>`, ADR-162; потолок по сессиям снят), `sweep.ts`
  (`startWorktreeSweeper` — стартовый sweep осиротевших
  записей: **фоново**, старт не блокируется, ошибка — в лог; вызывается из `server/app/deps.ts`
  и `backend/app/deps.ts`); тулы `git_worktree_list|create|remove|prune`
  (`engine/tools/worktree.ts` — проект только из сессии, в plan-режиме мутации запрещены,
  `create` не привязывает сессию). Порт инвентаря — `storage/ports/worktree-repository.ts`
  (ADR-096); привязка сессии — `Session.worktree` (в форме хранения — snake_case, PostgreSQL —
  миграция `023_session_worktree`); резолв cwd — `engine/orchestrator.ts` (fail-closed при
  исчезнувшем каталоге). Спецификация — `docs/WORKTREES.md`.
- `engine/terminal/*` — ADR-132 (интерактивные терминалы): `service.ts`
  (`TerminalService` — реестр живых терминалов **в памяти процесса**, поток
  вывода с батчингом, ввод с капом 16 КиБ и token bucket, лимиты 8/проект и
  32/инстанс, мастер-выключатель `setEnabled`, idle-reaper, **heartbeat пула**
  (раз в 5 мин `ExecutionPort.touch` — пока терминал жив, пул не снимается по
  **своему** idle-таймауру; `provisioner.idleTimeoutMs` должен быть больше
  5 мин; heartbeat не продлевает простой терминала — `lastActivityAt` он не
  трогает); **права не решает**
  — это делает роут на границе, инвариант 16), `types.ts` (контракты: запись
  (с `restored`), DTO с `can_write`/`restored`, лимиты, типизированные ошибки с
  машинными кодами `TERMINAL_*` — включая `TERMINAL_ALREADY_RUNNING`, 409 на
  перезапуск живого терминала), `ring-buffer.ts` (кольцевой буфер вывода 512 КиБ, сегменты
  8 КиБ, границы по кодовым точкам UTF-8), `audit.ts` (аудит **только
  метаданных**: `terminal.open`/`terminal.input`/`terminal.close` — в журнал
  исполнений команд, ADR-136; **`terminal.input` пишется только для кадров с
  `Enter`** — выполненная команда, **и только при `terminal.auditInput`**
  (`setAuditInput(false)` выключает записи; остальные кадры и выключенный аудит
  учитывает только метрика `synth_terminal_bytes_total{op="input"}`,
  `open`/`close` пишутся всегда), `metrics.ts` (`synth_terminal_sessions{status}`/
  `synth_terminal_bytes_total{op}`, ADR-094), `config.ts` (секция `terminal`
  целиком: `resolveTerminalEnabled` / `resolveTerminalAutoRestore` /
  `resolveTerminalSettings` — приоритет **env (`SYNTH_TERMINAL_ENABLED`/
  `SYNTH_TERMINAL_AUTO_RESTORE`/`SYNTH_TERMINAL_IDLE_MINUTES`/
  `SYNTH_TERMINAL_MAX_PER_PROJECT`/`SYNTH_TERMINAL_MAX_PER_INSTANCE`/
  `SYNTH_TERMINAL_SHELL`/`SYNTH_TERMINAL_AUDIT_INPUT`) > runtime
  (`settings.json`/PG) > `config.yaml` `terminal.*` > default**; поля в конфиге
  **необязательны**, чтобы «не задано» отличалось от «явно задано `true`»
  — по этому API различает источники `config`/`default`; env-фиксация
  проверяется **по полю** — фиксация `enabled` не блокирует правку `autoRestore`).
  **Терминал не дублирует spawn:** своего запуска процесса у сервиса нет —
  только core PTY-провайдер через `ExecutionPort.openPty` (`execution/pty/*`,
  `getPtyProvider`); в remote-режиме PTY живёт на исполнителе, control plane
  его не поднимает (ADR-135/137). **Порт терминала выбирает тот же роутер,
  что и порт тулов** (PROP-135): `TerminalServiceOptions.resolvePort` →
  `server/app/terminal-port.ts` (`createTerminalPortResolver`) — профиль по
  binding'у `resolveExecutionProfile` (сессия → агент → проект → дефолт),
  область пула `projectId`/`sessionId`, `workspaceSubPath` (тот же
  `resolveWorkspaceSubPath`, что у хода сессии); ошибка выбора — fail-closed
  (`TerminalUnavailableError` → 503). HTTP-контур —
  `server/routes/terminals.ts` (`createTerminalRoutes`), сборка сервиса для
  инстанса — `server/app/terminal-service.ts` (`createTerminalService`).
  **Контекст терминала из тела промпта.** `engine/terminal/context-message.ts`
  (`buildTerminalContextMessage`/`parseTerminalContext`, предел 32 КиБ UTF-8) —
  `context` в `POST /api/v2/sessions/:id/prompt`: вопрос и вывод терминала
  приходят **одним** запросом; контекст — служебное user-сообщение
  (`metadata.type='background_run_result'`, `kind='terminal'`,
  `terminal_context=true`, `author='Terminal'`,
  текст — служебный конверт `[CONTENT …]`…`[CONTENT END]` с **экранированным**
  телом, формирует сервис `formatBackgroundContent`), которое
  доставляется **перед** вопросом (`queue` — в историю, `steer` — первым в
  `steerInbox`); `mode:'interrupt'` + контекст → 400, отказ постановки вопроса →
  откат контекста. **`terminal_context=true` — явный маркер контекста:** тот же
  `kind:'terminal'` носит и уведомление о завершении команды в терминале
  (`engine/terminal/runs.ts`, маркера нет) — по одному `kind` их не различить.
  **Передний план терминала — факт, а не эвристика (протокол исполнителя 9).**
  `PtyHandle.inspect?()` отдаёт `PtyForeground` (`shellPid`/`foregroundPgid`/
  `command`/`isShell`); `TerminalService.getForeground(id)` — единственная точка
  чтения (ошибки пробы и завершённый терминал → `null` = «неизвестно», не
  исключение); HTTP-контур — `GET /api/v2/terminals/:id/foreground`
  (`{foreground: {...} | null}`; `null` — «неизвестно», валидный 200; доступ — как
  у `GET /:id`). Классификация — `engine/terminal/foreground-class.ts`
  (`REMOTE_SHELL_COMMANDS` — ssh/mosh/docker/podman/nerdctl/kubectl/minikube/oc/
  sftp/telnet/sshpass; `FULL_SCREEN_COMMANDS` — vi/vim/nvim/nano/emacs/less/
  more/most/man/top/htop/btop/nvtop/mc/tmux/screen/watch/fzf;
  `normalizeForegroundCommand` — basename без пути и аргументов, нижний
  регистр). `startRun` **сначала** смотрит факт: `isShell` — разрешено;
  remote-shell — **разрешено** (маркер текстовый, работает по ту сторону
  соединения) + `runtime.remoteShell = true`; full-screen —
  `TerminalForegroundAppError` (`command` — имя процесса); любая другая команда
  (`sleep`/`make`/`npm`) — `TerminalForegroundBusyError`
  (`TERMINAL_FOREGROUND_BUSY`: ввод ушёл бы в её stdin). Пробы нет/`null`
  (старый исполнитель, не Linux) — прежняя эвристика `isForegroundAppActive`
  по выводу. **ssh-исключение политики:** тулы `terminal_run` и
  `terminal_write(enter=true)` при remote-shell foreground'е **не применяют**
  `checkShellCommand` (локальные пути внутри удалённой машины/контейнера не
  значимы), ответ несёт `metadata.remote_shell = true`; на fallback-пути
  политика строгая. `terminal_list` отдаёт `foreground` (имя процесса) в строке
  и `metadata.terminals[]`.
  **Сервис собирается в `server/app/deps.ts` (managed — `backend/app/deps.ts`):
  один экземпляр на процесс** (тот же, что у роутов `/api/v2/terminals*` и
  `/api/v2/settings/terminal`), стартовое значение выключателя применяется на
  старте, остановка — на graceful shutdown (`stopTerminalService` → `dispose()`).
  Runtime-настройка — `server/routes/settings-terminal.ts`
  (`createTerminalSettingsRoutes`: `GET/PUT/DELETE /api/v2/settings/terminal`,
  контракт `{enabled, autoRestore, idleMinutes, maxPerProject, maxPerInstance,
  shell, auditInput, source, sources, defaults, envLocked, envLockedFields,
  restartRequired:false}`; `PUT` — частичное обновление **только этих 7 полей**
  (неизвестный ключ/тип/границы/паттерн оболочки → 400 `VALIDATION_ERROR`),
  env-фиксация — **по полю** → 409 `ENV_LOCKED` с `fields` (ни одно поле
  запроса не применяется); `DELETE` сбрасывает runtime всех полей; изменение
  применяется **live** (`setEnabled`/`setAutoRestore`/`setLimits`/
  `setDefaultShell`/`setAuditInput`), `restartRequired: false`).
  **Параметры выполнения** живут в секции `terminal` (`config.yaml` / env
  `SYNTH_TERMINAL_*` / runtime в `settings.json`/PG, приоритет env > runtime >
  config > default **по каждому полю**; резолвер — `engine/terminal/config.ts`,
  границы `TERMINAL_*_RANGE`, паттерн `TERMINAL_SHELL_PATTERN`). На лету
  меняются только они: `idleMinutes` (он же TTL снимков; reaper и уборка
  снимков читают `idleMs` на каждом тике), `maxPerProject`/`maxPerInstance`
  (проверяются на каждой попытке создания; уже открытые терминалы новый,
  меньший лимит не закрывает), `shell` (**только новые** терминалы —
  существующие не перезапускаются, оболочка зафиксирована в записи и снимке) и
  `auditInput` (`false` — `terminal.input` в журнал не пишется, метрика
  `op="input"` и аудит open/close остаются). «Протокольные» лимиты
  (`maxInputBytes`/`inputRatePerSecond`/буфер/батчинг/период reaper) настройками
  не управляются — только конфигом при сборке сервиса.
  **Снимки терминалов** (`snapshot.ts`, ADR-096/ADR-116) — порт `BlobStore`:
  `terminals/<id>/meta.json` (запись реестра + `savedAt`) и
  `terminals/<id>/output.txt` (хвост буфера ≤ 512 КиБ). Пишутся при выходе
  процесса, при закрытии терминала, при `dispose()` и раз в 60 с (если вывод
  менялся; таймер `unref`). `restoreFromSnapshots()` (вызывается из `deps.ts`
  **до** применения `setEnabled`) поднимает записи моложе `idleMs` (2 дня) как
  `exited` с `restored: true` и залитым в буфер выводом; старые — удаляет;
  при `autoRestore=false` не поднимает (файлы убирает reaper). Явное удаление
  терминала (`delete()`, HTTP `DELETE /:id`) снимок **удаляет** — удалённый
  терминал не воскреснет. `restart(id)` поднимает новый PTY с теми же
  `cwd`/`shell`/`cols`/`rows`, чистит буфер, снимает `restored`.
- `engine/fs-change.ts` — `resolveFsChange`: классификация мутирующих тулов → событие `fs.changed` (scope `file`/`all`, `workspaceChanged`, `op: 'write'|'delete'|'mkdir'|'move'` для файловых тулов; `move` (`from`/`to`) выделяется из простой `mv`/`git mv` в `execute_shell`, вне workspace/непростая команда → `{scope:'all'}`); **мультифайловая правка `patch`** — пути из `metadata.files[]` (`resolvePatchChange`): все пути внутри workspace → `scope:'file'` + `op:'write'`, любой путь вне workspace или неизвестный состав → `{scope:'all'}` (дерево Files, открытые редакторы и Git-вкладка обновляются после правки); read-only → `null` (событие не публикуется). Канал — `project:<projectId>` у сессии проекта, иначе канал сессии (`project_id: null`) — ADR-162.
- `git/*` — `git-service.ts` (clone/init/fetch/remove/log; публичный API не меняется,
  исполнение — через `ExecutionPort`; **клон атомарный**: git получает соседний временный
  каталог `<path>.tmp-<uuid>`, целевой путь появляется только после успеха (`rename`), а любая
  ошибка/таймаут убирает временный каталог — на диске не остаётся ничего; таймауты сетевых
  операций — `cloneTimeoutMs`/`fetchTimeoutMs` из секции `git` конфига, истечение →
  `git.clone_timeout`/`git.fetch_timeout`), `repo-occupancy.ts` (`inspectRepoPath` —
  классификация занятого целевого пути **по файловой системе**, git не запускается:
  `repo`/`stub`/`dir` + `entries`; нечитаемый каталог → `git.repo_path_unreadable`),
  `exec.ts` (argv git через порт: `requires: ['git']`,
  общее окружение `sanitizeGitEnv` + `GIT_TERMINAL_PROMPT=0` + прокси, `maxOutputBytes`;
  CA `-c http.sslCAInfo=<path>` — **только inline**, в remote-режиме доверие задаёт
  исполнитель, ADR-099/ADR-077) и
  `ssh-env.ts` (`GIT_SSH_COMMAND`, temp-ключ `0600`; passphrase — askpass-скрипт
  `0700` + `SSH_ASKPASS_REQUIRE=force`, `env_failed`; **ключ нормализуется перед
  записью** — без завершающего `\n` его не принимают ни `ssh-add`, ни `ssh`:
  `normalizePrivateKeyMaterial` + единая точка записи `writeKeyFile` для обеих
  веток; в agent-режиме агент поднимается в **foreground-режиме** (`ssh-agent -D`,
  откат на обычный режим для старого OpenSSH) — он остаётся нашим ребёнком, его
  reапит Node (демонизированный агент в контейнере с процессом-PID 1 осиротел бы
  и остался зомби: `kill(pid, 0)` на зомби возвращает успех — поэтому «живость»
  по `/proc/<pid>/stat` считает состояние `Z` мёртвым)).
- **SSH-доступ — секрет вызова, а не файл в control plane** (ADR-077, протокол 4;
  режим доставки `git`/`agent` — протокол 6, PROP-124 §2).
  Приватный ключ per-agent раскрывается в control plane и уходит в порт **значением**:
  `ExecSecret` (`execution/ports/execution-port.ts`: `kind:'ssh-key'`, `privateKey`,
  `passphrase?`, `mode?:'git'|'agent'`) в `ExecRequest.secrets`. Материализацию делает
  **точка исполнения**:
  `execution/secret-env.ts` (`materializeSecretEnv` — inline-режим) либо исполнитель
  (`packages/executor/src/secrets.ts` — remote-режим; путь к файлу control plane в его
  контейнере не существует, поэтому прописать его в `GIT_SSH_COMMAND` нельзя).
  Итог: **в control plane временных файлов с ключом не остаётся** — только значение в
  запросе; `git/ssh-env.ts` (`toSshSecret`) превращает раскрытый ключ в `ExecSecret`,
  `engine/tools/git-ssh.ts` отдаёт `secrets` (не `env`), `git/exec.ts` и `git/git-service.ts`
  передают `secrets` в порт. Значения **не логируются** и **не возвращаются** в ответе.
  **Фоновые процессы (`spawnBackground`) секреты поддерживают** (протокол 6, PROP-124 §7):
  материал готовится у точки исполнения и гасится **вместе с процессом** (выход,
  `stop()`, таймаут) — `inline-execution-port.ts` (`spawnBackground`: `materializeSecretEnv`
  → `cleanupMaterial`, идемпотентный промис, общий на все точки выхода); подготовка
  не удалась → процесс **не запускается** (`ExecutionError`, `reason:'spawn_failed'`),
  «тихо» выполнить команду без ключа нельзя. Удалённый порт требует признака
  `features.secretsSpawn` (+ `features.sshAgent` для `mode:'agent'`) — адрес без
  признака в кандидаты не попадает, тихого фоллбека нет.
- **Уборка SSH-материала — одна реализация на обе стороны** (`execution/ssh-sweep.ts`):
  `sweepStaleSshDirs`/`startSshSweep`/`ensureSshSweepStarted`; исполнитель делегирует
  сюда (точечный runtime-импорт core) — иначе core создавал бы каталоги, которые
  никто не убирает. Критерий уборки — **«жив ли владелец»** (`owner.pid` в каталоге
  материала: pid процесса + время старта из `/proc/<pid>/stat`), а не «жив ли агент»:
  владелец мёртв (или pid переиспользован) → агент гасится (`SIGTERM`→`SIGKILL`) и
  каталог убирается **даже если агент жив**; владелец жив → каталог **не трогается
  никогда** (длинный фоновый прогон не теряет ключ из-за «старости»). Каталоги без
  владельца (git-режим, прошлые версии) — по возрасту (TTL час). Периодический
  reaper — таймер `unref` раз в 10 минут (`SSH_SWEEP_INTERVAL_MS`), первая уборка — сразу
  (`immediate`); в control plane reaper поднимается **лениво** из `materializeSecretEnv`.
- **Единый гейт SSH-доступа** (`engine/ssh/access.ts`, PROP-124 §3) — **единственная**
  точка раскрытия SSH-ключа в ядре (ADR-076/PROP-124): второй вызов `reveal()` стал бы
  обходом гейта. `resolveSshAccess(req)` — порядок проверок, каждая fail-closed:
  1) **выбор ключа** (`selectKey`: явный `keyId` либо единственный подходящий; 0 → `key_not_found`,
     >1 → `ambiguous`);
  2) **тип использования** (`usages`; ключ без нужного `usage` → `usage_denied`);
  3) **привязка к агенту** (`agentIds`) — **только** для `purpose:'ssh'` (для git не
     проверяется — решение владельца); отсутствие роли или несовпадение →
     `agent_not_linked`;
  4) **хост/порт** (`allowHosts`/`allowPorts`) — **только** для `purpose:'ssh'` **и**
     только в режиме `tools` (в `agent` фильтрация не применяется): пустой
     `allowHosts` → **ни один хост не разрешён** (`host_denied`), пустой `allowPorts` →
     только порт 22 (`port_denied`), хост не задан → `policy_required`; матчер хостов —
     общий `hostMatchesRule` (ADR-099);
  5) **`reveal()` — последним**: до этого момента все проверки пройдены, при отказе
     секрет **не раскрывается никогда**. Отказ — `SshAccessError` с машинным кодом
     (`key_not_found`/`usage_denied`/`agent_not_linked`/`host_denied`/`port_denied`/
     `policy_required`/`ambiguous`); в тексте — имя ключа/хост, **без материала**.
  Для git (`purpose:'git'`) поле `mode` в запросе **отсутствует** намеренно: режим
  инстанса для git не применяется, и передавать константу было бы ловушкой.
  Git-путь отказывает i18n-ключом `git.ssh_key_required` (нужен ключ, пригодный для
  git), отсутствие ключа — `sshkey.not_found`.
- **Секреты вызова для режима `agent`** (`engine/ssh/access.ts`):
  `resolveSshSecretsForExec({store, mode, agentRole, logger?})` — все ключи с
  `usages:'ssh'`, привязанные к роли агента, в режиме доставки `agent`; лимит
  `MAX_SSH_EXEC_SECRETS` = 4 (совпадает с лимитом протокола), лишние отбрасываются по
  стабильному порядку (имя, затем id) с предупреждением **без материала**;
  `mode !== 'agent'` → **пустой массив** (в режиме `tools` ключ в shell не попадает
  никогда); без роли агента → пустой массив (fail-closed); ошибки хранилища и ошибки
  гейта **не бросаются** — ключ пропускается с предупреждением, вызов идёт без ключа.
  `createSshSecretsResolver({store?, getMode, agentRole?, isPlan?, logger?})` — фабрика
  резолвера для тула: собирается оркестратором **один раз** и кладётся в контекст как
  `ShellToolExtra.sshSecrets` (`engine/tools/shell.ts`); тул только спрашивает
  «какие ключи положены в этот вызов» — политику (режим инстанса, роль, plan-режим)
  решает оркестратор. **Роль читается в момент вызова** (геттер `agentRole`), а не при
  создании резолвера: у сабагента своя роль (`engine/tools/task/run-cycle.ts` собирает
  резолвер для роли **ребёнка**), у основной сессии роль может смениться между
  вызовами. **В plan-режиме ключ не выдаётся** (`isPlan`): план ничего не выполняет, а
  ключ в окружении планирования утекал бы в текст плана/лог. Ошибка резолвера **не
  роняет вызов** — команда уходит без ключа.
- `storage/` — **слой хранения (ADR-096):** доменные порты `storage/ports/*` (48 файлов-описаний, `DocumentRepository<T>` — ключ → документ (`load`/`save`/`delete`/`exists`/`list`) плюс необязательный `listEntries` — ключи вместе со значениями: у legacy-записей моделей ключ ≠ `value.id`, и без ключей такую запись нельзя ни переписать, ни удалить по id из списка; `AnalyticsRollupRepository` — суточные роллапы аналитики, ADR-102;
  `ExternalCredentialRepository` — внешние доступы к коннекторам (ADR-105 Ф1; файловое/в-памяти
  хранилища — `ExternalCredentialStore`, контракт — `storage/contract/external-credential-repository.contract.ts`);
  `VaultSecretRepository` — единый слой секретов (vault; ADR-151: `StorageContext.secrets`, скоуп
  `instance|project` — **в ключе** `(scope, scopeId, id)`, наружу только `VaultSecretMeta` с маской,
  необязательное `description` (до 500 — `VAULT_SECRET_DESCRIPTION_MAX`, `''` в PATCH — удалить; метаданные, не материал),
  `hash`-материал необратим; файловый шардинг по скоупу — `{dataDir}/vault/{instance.json,project/<id>.json}`
  (`storage/vault-secret-store.ts`, общие хелперы валидации/скоупа/ротации экспортируются оттуда же),
  в-памяти — `storage/memory/vault-secrets.ts`, PG — таблица `vault_secrets` (миграции 041, `042-vault-secret-description`,
  `packages/storage-postgres/src/ports/vault-secrets.ts`); контракт —
  `storage/contract/vault-secret-repository.contract.ts`; ротация мастер-ключа
  (`POST /secrets/rotate-master-key`, только `ADMIN`) сбрасывает процесс-глобальный кэш ключа, и все
  порты шифрования сверяют его поколение (`masterKeyCacheGenerationValue()` в `security/crypto.ts`) —
  иначе записи после ротации шифровались бы старым ключом);
  `CredentialAuditRepository` — append-only журнал операций со слоем доступов (ADR-105 Ф4;
  **отдельный** порт, `SECURITY_AUDIT_SCOPES` в `shared` не расширяется; файловое —
  `storage/file-credential-audit-store.ts` (`{dataDir}/audit/credentials.jsonl`), в-памяти —
  `storage/memory/credential-audit.ts`, PG — миграция `014`; контракт —
  `storage/contract/credential-audit-repository.contract.ts`; журнал **не** публичный API);
  `AuthorityPolicyRepository`/`AuthorityDecisionJournal` — политика полномочий и журнал решений
  Authority-слоя (ADR-106 Ф1; PostgreSQL — `packages/storage-postgres/src/ports/authority.ts`,
  миграция `014` — контрактный suite гоняется на **живой** БД, гейт `SYNTH_TEST_POSTGRES_DSN`);
  контент `provides.authority` пакета активируется в `authorityPolicy` при одобрении пакета и
  снимается при снятии установки (см. `engine/authority/activation.ts`));
  `QuestionRepository` — персистентные записи вопросов пользователю (ADR-112; файловое —
  `{dataDir}/questions.json`, в-памяти — `storage/memory/questions.ts`, PG — миграция
  `021_background_runs`; контракт — `storage/contract/question-repository.contract.ts`);
  `BackgroundRunRepository` — единый реестр фоновых прогонов (ADR-111; файловое —
  `{dataDir}/processes/registry.json`, в-памяти — `storage/memory/background-runs.ts`, PG —
  миграция `021_background_runs`; контракт —
  `storage/contract/background-run-repository.contract.ts`);
  `WorktreeRepository` — инвентарь git-worktree'ов (ADR-114, per-session рабочий каталог;
  файловое — `{dataDir}/worktrees.json`, в-памяти — `storage/memory/worktrees.ts`, PG —
  generic-таблица `documents` (`kind='worktree'`), **без новой миграции**; контракт —
  `storage/contract/worktree-repository.contract.ts`; `save` — полная перезапись записи,
  `createdAt` иммутабельно, `updatedAt` ставит вызывающий, `list` — «свежие первыми»
  по `createdAt`, `delete` идемпотентно, `deleteByProject` — число удалённых);
  конфиг-словари `providers`/`models`/`agents`; методы под SQL-выборки помечены `@future-backend`),
  **`SessionRepository`: `save` — полная замена истории, `appendMessage`/`updateMessage` — точечная
  запись одного сообщения** (пошаговая персистентность оркестратора без перезаписи истории; `seq`/`id`/
  `origin` назначает порт, `update` целится по `seq` с fallback по `id`), **`mutateMeta`/
  `mutateHistory`/`mutateMessage` — атомарные правки под локом** (свежий документ внутри
  критической секции; `shouldWrite`/`touchUpdatedAt`; ADR-144), `loadLight`/`listLight` —
  метаданные без истории; семантика — часть контракта порта (`storage/contract/*`), нормализация
  сообщений для file/memory — `storage/message-write.ts`,
  файловые реализации (объявляют `implements` портов — поведение не менялось), in-memory
  `storage/memory/*`, контрактный suite `storage/contract/*` («паспорт» порта, обязателен для любой
  реализации), `storage/storage-context.ts` — `StorageContext` (в т.ч. опциональные
  `close?`/`locks?`/`health?`/`schemaMigrations?`/`purgeSchema?`/`degraded?`) + `createFileStorage`/`createMemoryStorage`/
  `createStorageContext` (`@deprecated`) и **async-каскад** `createStorageContextAsync`/`buildStorageContext`
  (backend по `storage.backend`, env `SYNTH_STORAGE_BACKEND`),
  `storage/file-blob-store.ts` (`FileBlobStore`, порт `BlobStore` — `read`/`write`/`append`/
  `delete`/`exists`/`list`, плюс аддитивные `stat` и `readStream({start?, end?})` для раздачи
  вложений без чтения в память (ADR-115: `Range`/`206`/`416`, `HEAD`); `append` — дописывание
  в конец для журналов (логи фоновых процессов,
  ADR-113), атомарность не требуется), `storage/file-blob-ref-repository.ts` (порт
  `BlobRefRepository` — учёт ссылок на blob-объекты, ADR-115/ADR-116: тройка
  `(blobPath, ownerKind, ownerId)`, `ownerKind` ∈ `message`|`pipeline-run`|`skill`|`process`,
  `add` идемпотентен; по нему дедуп и GC сирот), `storage/defaults-store.ts`
  (`DefaultsStore` — перенесён из backend, там реэкспорт). Пайплайны ADR-101 — отдельные порты:
  `storage/ports/project-pipeline-repository.ts` (`ProjectPipelineRepository` — черновик пайплайна
  + журнал опубликованных версий; `scope` = `project`|`instance`, `installedBy` — провенанс пакета) и
  `storage/ports/pipeline-run-repository.ts` (`PipelineRunRepository` — заголовки прогонов +
  append-only журнал); файловые реализации — `storage/file-project-pipeline-store.ts`
  (`{dataDir}/pipelines/{pipelines,versions}.json`) и `storage/file-pipeline-run-store.ts`
  (`{dataDir}/pipelines/{runs.json,run-events.jsonl}`), in-memory — `storage/memory/pipelines.ts`;
  контрактные suite — `storage/contract/{project-pipeline-repository,pipeline-run-repository}.contract.ts`.
  Точка сборки standalone —
  `createStandaloneStorage` (`server/app/deps.ts`, строится до `auth`: реестр `serviceKeys` нужен
  резолверу ключа). Опциональный БД-драйвер (ADR-097/ADR-096) — отдельный in-tree пакет
  `@itphx/synth-storage-postgres` (`createPostgresStorage(config): Promise<StorageContext>`), объявлен
  в `optionalDependencies` core и подключается динамическим `import()` по `storage.backend === 'postgres'`
  (`pg` — optional у драйвера, core его рантаймом не тянет); драйвер применяет/проверяет схему и
  **удерживает соединение в `StorageContext`** — `close?()` закрывает пул, ресурсы освобождает домен;
  **все порты реализованы** (по группам `src/ports/*`: `sessions`/`principals`/`events`/`content`/`audit`/`analytics`/`pipelines`/`plugins`),
  координация — `StorageContext.locks` (`PgMutex`/`PgLeader`, scheduler `leaderElection: postgres`).
  **Недоступная БД на старте (A1, ADR-098).** Неявного файлового фоллбека **нет**: сборка ждёт БД
  с backoff (`500→8000` мс, политика `createStorageWithStartupWait`, бюджет
  `storage.postgres.startupWaitMs`, env `SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS`/короткое
  `SYNTH_STORAGE_STARTUP_WAIT_MS`, дефолт 60000, `0` — без ожидания), ретраит **только**
  деградационные классы (сеть/`08*`/`57P01-03`/auth-сервер `28P01`/`28000`/`42501`), а после бюджета
  бросает `StorageUnavailableError` и процесс завершается кодом **69**
  (`STORAGE_UNAVAILABLE_EXIT_CODE`, `server/restart.ts`; 75 — штатный рестарт, 1 — баг) — поднимает
  супервизор (systemd `RestartForceExitStatus=75` + `StartLimitIntervalSec=0`, `dev.sh` на 69/75).
  Read-only деградация — только явный `synth serve --recovery` / `SYNTH_STORAGE_RECOVERY=1`
  (`createPostgresRecoveryStorage`: файловый контекст в `storage.fallbackDir`, `degraded.recovery:true`);
  `storage.degradedMode` — **устарел** (warn + игнор). Состояние публикуется в
  `engine/permission/storage-state.ts`, HTTP-guard и `GET /api/v2/storage/status` —
  `server/storage-degraded.ts`, `/health` → `degraded` (+`recovery`); обслуживающие команды
  (`synth storage migrate` и т.п.) передают `postgresStartupWaitMs: 0` — им нужен быстрый отказ, а не
  ретраи старта сервиса; `doctor`/`backup`/`uninstall --purge-db` учитывают `storage.backend` (`maintenance/*`).
  **Живой обрыв связи (A2).** Ошибки «связи» (errno `ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|…`,
  SQLSTATE `08*`/`57P01-03`, `STORAGE_POSTGRES_CONNECTION`) переводят инстанс в состояние `disconnected`
  (`storage/storage-runtime-state.ts`: `markDisconnected`/`markConnected`/`getStorageRuntimeState`,
  дедуп лога и публикаций, `isStorageConnectionError`, `describeStorageError` без DSN/кредов) — шов единый:
  `server/storage-error-handler.ts` (`app.onError` в standalone и managed: 503 `STORAGE_UNAVAILABLE`),
  `pool.on('error')` в драйвере (без слушателя `pg` роняет процесс). Восстановление — фоновая проба 15 с
  (`server/storage-connection-watcher.ts`); событие `storage.state` — `events/storage-events.ts` (инстансный
  канал, только на смену состояния); метрики — `metrics/collectors/storage-runtime.ts`. Если связи нет дольше
  `storage.lostConnectionRestartAfterMs` (дефолт 120 с; `0` — не рестартить) — `requestRestart()`/exit 69
  (при `SYNTH_RESTART_MODE=disabled` — только лог и состояние). `/health` отдаёт аддитивно
  `storage.{state,since,lastOkAt}`, по которым UI рисует баннер.
- `storage/*` — `FileStore`, `JsonStore`, `ProjectStore`, `FileProfileStore`
  (профиль владельца; поле `interviewCompleted` + legacy-backfill из `[ИНТЕРВЬЮ]`; ADR-089 —
  `identities: ExternalIdentity[]` в snake_case (`external_id`/`display_name`/`linked_at`/`linked_by`),
  legacy без поля → `[]`, методы `findProfileByExternalId`/`linkIdentity`/`unlinkIdentity`),
  `FileStore.listForUserScope(userId, projectIds)` — «свои + сессии моих проектов» (ADR-089;
  `listForUser` — только свои),
  кэш **метаданных** сессий внутри файловой реализации (`FileStore._metaCache`, бюджет
  `StorageConfig.metaCacheBytes`, дефолт 64 МиБ, LRU; ключ свежести `mtimeNs`+`size` файла,
  write-through в едином шве записи `_writeSession` — иначе список разбирал историю всех
  сессий на каждое чтение; метка свежести снимается `stat`-ом **временного** файла до
  `rename` + после записи один `stat` целевого файла (размер/`mtimeNs`/inode) — иначе чужой
  писатель в окне `rename`→`stat` подсунул бы кэшу метку своего файла и инстанс отдавал бы
  устаревшую мету; мета мимо `FileStore` (внешнее удаление) вычищается из кэша на `listLight`;
  `listLight` с `search` делегируется полному `list`),
  **персистентный** файл-кэш той же меты (`StorageConfig.metaCacheFile`, дефолт
  `{dataDir}/cache/session-meta.json`, `''` — только память; формат
  `{version:1, entries:[{id, mtimeNs, size, meta}]}` — bigint строками, порядок = LRU;
  загрузка ленивая и single-flight (`_ensureMetaCacheLoaded`), записи **не** доверяем —
  та же `stat`-сверка `mtimeNs`+`size` при чтении; запись дебаунсом ~1 с
  (`_scheduleMetaCacheSave`, `unref`, атомарно tmp→rename, ошибки → `console.warn`;
  автоматическая запись только если кэш в процессе читали), публичный `flushMetaCache()`
  пишет принудительно и зовётся из `StorageContext.close` файлового backend'а —
  то есть на graceful shutdown `synth serve`; убирает холодный старт: стенд
  173 сессии / 412 МБ, первый `listLight` после рестарта 4.0 с → 41 мс при кэш-файле
  ~1 МБ; каталог `{dataDir}/cache/` не пересекается с `sessions/` (листинги не видит),
  `SessionManager` держит снимок лёгкого списка (`_lightSnapshot`: single-flight + TTL 1 с,
  сброс на любой мутации менеджера через `_store*`-помощники / `invalidateListSnapshot()`),
  `FileMutex` (`file-mutex.ts`, ADR-051/ADR-089: `mkdir`-лок + stale takeover для общего
  `dataDir`; `ScheduleStore.crossProcess` сериализует мутации) — реализация интерфейса
  `Mutex` (`mutex.ts`: `withLock(fn, opts?)`; `ScheduleStore`/лок миграций зависят от
  интерфейса, а не класса; ADR-097 — при `storage.backend=postgres` подставляется
  `PgMutex` драйвера через `StorageContext.locks`), `RuntimeSettingsStore`
  (`events` + `mergeEventsConfig` — runtime-настройки раздела «События» (включая `identityMap` — **override**
  поверх основного источника — привязок в `ProfileData.identities[]`), ADR-089; `decision` +
  `mergeDecisionConfig` — runtime-настройки decision-слоя, ADR-084, включая `escalationProvider`/`escalationModel`;
  `metrics` — runtime `metrics.enabled` (ADR-094), резолв — `resolveMetricsEnabled`;
  `plugins` + `mergePluginsConfig` — runtime-настройки слоя плагинов (ADR-090: `enabled`/
  `runtimeInstall`/`trustFloor`/`scan`/`allowlist`/`denylist`/`remoteAllowlist`/`exactHostExceptions`/
  `promptBlockMaxChars`/`executionEnabled` (главный переключатель исполнения кода плагинов, default
  `false`); приоритет runtime > config > defaults; `getPlugins`/`setPlugins`/`clearPlugins`),
  `attachments` + live-состояние (`createLiveAttachmentsSettings`, ADR-115: runtime-патч секции
  `attachments` — `enabled`/`modalities`/лимиты/`workspaceFallback`/`allowedMimePrefixes`/
  `modalityModels`/`gcDays`; резолвер `resolveAttachmentsSettings` — env `SYNTH_ATTACHMENTS_*` >
  runtime > config > defaults, `modalityModels` собирается по семействам; применяется **сразу**,
  сервис вложений и pruner читают значение на каждый вызов),
  `sshMode` + live-состояние (`createLiveSshMode`, PROP-124: режим работы инстанса с
  SSH-ключами `tools`|`agent`; резолвер `resolveSshMode` — приоритет **env
  `SYNTH_SSH_MODE` > runtime (`settings.json`/PG) > `config.yaml` `ssh.mode` > `tools`**;
  невалидный env — **ошибка конфигурации на старте** (fail-closed, как
  `SYNTH_EXECUTION_MODE`), второй путь чтения переменной не заводим; при env-значении
  runtime заблокирован (`envLocked`), из UI режим не перекрывается; применяется **сразу**
  (`restartRequired:false`) — оркестратор и резолверы читают live-значение на каждый
  вызов; `getSshMode`/`setSshMode`/`clearSshMode`),
  `McpRegistryStore` (единый реестр MCP, ADR-071),
  `SkillStore`, `CommandStore`, `SkillBundleStore` (ADR-126), `SSHKeyStore`
  (`secrets/ssh-keys`, шифрование at-rest, ADR-076; PROP-124: политика ключа `usages`/
  `allowHosts`/`allowPorts` — в метаданных, секреты наружу не отдаются),
  `ExternalCredentialStore` (ADR-105 Ф1: внешние доступы к коннекторам —
  `secrets/oauth/credentials.json`, `0600`; access/refresh-токены зашифрованы
  мастер-ключом (`enc:v1:…`), наружу отдаются только метаданные с маской;
  `revoke` идемпотентен и необратим, `markError` — после `invalid_grant`; порт
  `ExternalCredentialRepository`, контракт —
  `storage/contract/external-credential-repository.contract.ts`; Ф4 — `rotateMasterKey`
  (перешифровка `secretEnc`/`refreshEnc`, preflight → отказ **до** записи, `dryRun`)),
  `ServiceApiKeyStore` (`service-keys.json`, ADR-052 этап I: scoped-ключи инстанса — sha256-хеш
  секрета `synth_svc_…` at-rest, plaintext один раз при `create`, `resolveBySecret` с проверкой
  `revokedAt`/`expiresAt`, `revoke`/`touch`/`update`, `ServiceApiKeyConflictError`; ADR-052/O1 —
  `ensure({label, secret, scopes, roles?})` (идемпотентный провижининг installer-ключа с внешним
  секретом из env/Secret: `created`/`updated`/`unchanged`, секрет не перезаписывается) и
  `applyBootstrapServiceKeys` (best-effort на старте, лог без секретов)),
  `EventBindingStore`
  (`events/bindings.json`), `EventJournalStore` (`events/journal.jsonl`, ADR-089),
  `RouteRuleStore` (`events/routes.json`, правила маршрутизации, ADR-089),
  `EventApiKeyStore` (`events/api-keys.json`, API-ключи привязок: sha256-хеш секрета at-rest,
  plaintext один раз при `create`, обязательная уникальная `label` (глобально по инстансу) +
  `description`/`expiresAt`/`rateLimitPerMinute`, `update`/`revoke` (мягкий отзыв), legacy-backfill
  `name`→`label`, каскад `removeByBinding`; ADR-089/ADR-052),
  `WebhookStore` (`webhooks/subscriptions.json`, ADR-052 этап II: подписки исходящих
  webhooks — signing-секрет `whsec_…` **шифруется at-rest** AES-256-GCM мастер-ключом
  (HMAC требует исходный секрет, в отличие от sha256-хеша API-ключей), plaintext один раз
  при `create`/`regenerateSecret`, обязательная уникальная `label` (глобально) + `url`/`events`/
  `enabled`/`setEnabled` (мягкое отключение `disabledAt`)/`getSecret`/`touchDelivery`;
  `rotateMasterKey` — перешифровка signing-секрета под ротацию мастер-ключа, preflight →
  отказ **до** записи, `dryRun`),
  `WebhookDeliveryStore` (`webhooks/deliveries.jsonl`, append-only журнал доставок:
  `record`/`list`/`listBySubscription`/`prune`),
  `IdentityClaimStore` (`identity-claim-store.ts`, `events/identity-claims.json`, ADR-089 claim-flow:
  одноразовые коды подтверждения владения идентичностью; `create`/`consume`/`cleanup`/`list`;
  код `XXX-XXX`, алфавит base32 без `0/O/1/I`, 6 знаков ≈ 2³⁰ (перебор нецелесообразен),
  TTL 10 мин по умолчанию, нормализация ввода —
  upper + удаление дефисов/пробелов, одноразовость через `consumedAt`, гонка consume
  сериализуется `AsyncLock`; `provider`/`externalId` — из серверной записи; store
  **инстанс-локальный** — не переносится publish/fork, ADR-042/PROP-081)
  и `JobStore` (`scheduler/jobs.jsonl`, Job-история, ADR-051),
  `MaintenanceAuditStore` (`audit/maintenance.jsonl`, append-only аудит-журнал обслуживания, ADR-092);
  `FilePluginAuditStore` (`audit/plugins.jsonl`, append-only журнал аудита плагинов, ADR-090 —
  порт `PluginAuditRepository`, **отдельный**: `SECURITY_AUDIT_SCOPES` не расширяется; append под
  `AsyncLock`, `clear` атомарно tmp→rename; **чтение** — `list(opts)`: записи «свежие первыми»,
  фильтры `plugin`/`action`/`outcome`, `limit` — последние N), `MemoryPluginAuditRepository`
  (`storage/memory/plugin-audit.ts`), PostgreSQL — `packages/storage-postgres/src/ports/plugin-audit.ts`
  (таблица `plugin_audit`, миграция `006-plugin-audit.ts`); контрактный suite —
  `storage/contract/plugin-audit-repository.contract.ts` (file/memory/PG; прогон на живой БД —
  `storage/contract/postgres.test.ts`); подключение — `StorageContext.pluginAudit`;
  `FilePluginLockStore` (`storage/file-plugin-lock-store.ts`, порт `PluginLockRepository`,
  PROP-068 §4.4 / ADR-090 — lock-файл плагинов `plugins.lock.json`, **источник истины** для
  update/uninstall; путь задаёт раскладка `<home>/plugin/` или `{dataDir}/plugin/` — опция
  `pluginLockPath`; ключ записи — имя плагина, `installed_at` иммутабельно; атомарная запись
  tmp→rename), `MemoryPluginLockRepository` (`storage/memory/plugin-lock.ts`), PostgreSQL —
  `packages/storage-postgres/src/ports/plugin-lock.ts` (таблица `plugin_lock`, миграция
  `007-plugin-lock.ts`); контрактный suite —
  `storage/contract/plugin-lock-repository.contract.ts` (file/memory/PG; прогон на живой БД —
  `storage/contract/postgres.test.ts`); подключение — `StorageContext.pluginLock`;
  `migrations.ts` — идемпотентная разовая миграция снапшотов
  `mcpDefaultOn`/`skillsDefaultOn` (маркер `session-scope-snapshots-v1`).
- `sessions/ephemeral.ts` — ephemeral TTL (ADR-089): `parseTtl`
  (`30s`/`15m`/`24h`/`7d`), `startEphemeralSweeper` (sweep 60 c, unref); поля
  `Session.expiresAt`/`archivedAt`, списки сессий по умолчанию без архива.
- `sessions/auto-title.ts` — авто-заголовок сессии. **Триггер — начало хода, не конец:**
  имя генерируется **сразу после первого сообщения пользователя**, до ответа
  ассистента (оркестратор: `_maybeAutoTitle` после `runProcessSetup` — провайдер уже
  выбран роутером, — и на раннем пути микро-слоя `runProcessEarly`, где провайдер
  хода ещё не выбран и резолвится из сессии). Вызов **fire-and-forget** — ход не
  ждёт LLM; `session.updated` публикует оркестратор.
  **План (`shouldAutoTitle`)** — по числу диалоговых реплик пользователя (N;
  служебные реплики не считаются): N=1 и реплика — «chatter»
  (`isLowSignalMessage`: приветствие/смолток, без вложений и короче
  `minSignalChars`) → `null`: генерация **откладывается**, LLM не зовётся, заголовок
  остаётся `New session`; N=1 и есть сигнал задачи → `{mode:'message'}` (заголовок по
  первому сообщению); N=2..`maxAttempts` → `{mode:'conversation'}` (заголовок по
  диалогу: `Original request` + `Recent conversation`, бюджет 8000 символов, обрезка с
  хвоста); N > `maxAttempts` → `null` (только ручная регенерация). Счётчик **не
  персистится** — выводится из истории (`isUserDialogueMessage`), поэтому правило
  идемпотентно и переживает рестарт. Сессии с `parentId` (саб-агенты) не
  авто-именуются; `/`-команда первой репликой — тоже.
  **LLM-ответ** (снятие `<think>`, первая непустая строка, предел 100 символов);
  при ошибке/пустом/слишком длинном ответе — `warning('AUTO-TITLE', причина)` **без
  содержимого сообщений** и фоллбек: **первая реплика с сигналом задачи**, её первая
  непустая строка без markdown-разметки, схлопнутые пробелы, обрезка до 60 символов
  (для chatter-реплик фоллбек не строится — заголовок не меняется). Заголовок по
  умолчанию не перетирается (`manager.renameSessionIfDefault`), при `force` —
  перетирается (`renameSession`).
  **Ручная регенерация** — `orchestrator.regenerateTitle(sessionId)` (force: план
  всегда `{mode:'conversation'}`, заголовок перетирается, включая пользовательский):
  роут `PATCH /api/v2/sessions/:id` с телом `{"title": ""}` (в гибриде тело
  проксируется удалённому серверу), ответ — DTO сессии; собрать имя не удалось —
  заголовок прежний, ответ 200. Непустой `title` — обычное переименование. В UI —
  пункт контекстного меню сессии «Обновить название».
  **Конфиг `session.autoTitle`** (`@itphx/synth-shared/config`: `enabled`/
  `deferOnChatter`/`maxAttempts`/`minSignalChars`; env `SYNTH_SESSION_AUTO_TITLE_*`) —
  оркестратору через `OrchestratorOptions.autoTitle`.
  **Служебные user-сообщения (`sessions/user-messages.ts`).** «Вторая реплика пользователя» —
  только диалог: `isUserDialogueMessage` (`role: 'user'` **и** не служебное),
  `isServiceUserMessage` — `ephemeral` (локальный ответ `/`-команды), `metadata.synthetic`
  (state-сообщения), steer-инъекция (`metadata.steer`), уведомление фонового прогона
  (`metadata.type === 'background_run_result'`), шедулер (`metadata.scheduler` /
  `metadata.schedule_id` / `author === 'Scheduler'`), таймер (`metadata.type === 'timer_fired'`)
  и перенос сессии (`metadata.type === 'session_moved'`). Предикат используется **авто-тайтл**
  (`auto-title.ts` — иначе steer-инъекция в первом ходе блокировала заголовок и сессия
  оставалась «New session»); новые служебные виды user-сообщений добавлять сюда, а не
  локальными проверками. Отдельный предикат `isNonTurnServiceUserMessage` — служебное
  сообщение **без своего хода** (вложение тула ADR-115, перенос сессии PROP-141): границей
  хода (`engine/context/disabled-turns.ts`) и границей автора в статистике
  (`sessions/stats.ts`) оно не становится.
- `sessions/stats.ts` — `computeSessionStats` (ADR-070): usage сообщений + рекурсивный usage
  саб-агентов (tool `task`), агрегаты по агентам/пользователям — для `GET /api/v2/sessions/:id/stats`.
- `queue/processor.ts` — `QueueProcessor`/`QueueProcessorManager`; надёжный «Стоп» — `requestStop()` (in-memory запрос: будит backoff, абортит активный LLM-вызов) + `_shouldStop`/`_handleStopRequest` (проверка in-memory запроса и персистентного `status.cancelRequested` на границах цикла; **«Стоп» останавливает только активный ход — очередь (`pendingMessages`) сохраняется целиком**, решение владельца 2026-11-01: снимаются `blocked`/`cancelRequested`/`currentStream`/`retry`, публикуется `queue.state` (счётчики по фактической очереди) и `stream.cancelled` ровно один раз; автозапуска обработки нет — продолжение через `POST /queue/:sessionId/resume` или новую постановку сообщения). Публикация приёма: `message.accepted` (адресное, без текста) и `message.enqueued` (**адресное — только отправителю/владельцу сессии; владельца нет — не публикуется**, со снимком сообщения — снимок уже обфусцирован, `ord` нет; `enqueueUserMessage` → `delivery:'queue'`, `enqueueSteerMessage` → `delivery:'steer'`; при отказе постановки события нет). **Перенос из очереди в очередь инъекций (`fromPending`) — атомарный**: под одним локом сессии проверяется лимит, сообщение снимается из `pendingMessages` и его user-копия из истории (по `metadata.stream_id`, кроме активного стрима) — и только потом публикуется `message.enqueued` (иначе клиент увидел бы реплику в `pending_messages` и удалил её из ленты как «вернувшуюся в очередь»); отказ по лимиту → `reason:'limit'` (429, очередь не тронута), сообщения нет в очереди → `reason:'not_found'` (404, повторный steer того же id). **Терминальная ошибка хода (`stream.error`, `can_retry:false`) — та же семантика, что у «Стопа»**: упавшее сообщение снимается из очереди (оно уже в истории с `last_error`), в той же мутации ставится `status.queueStopped`/`queueStoppedAt`, публикуется `queue.stalled` (ровно один раз — флаг `_queueStalledPublished`), цикл выходит (`break`) — автозапуска нет; recoverable-ошибка (`stream.retry`) очередь **не** останавливает. Состояние элемента очереди — единый хелпер `queue/queue-status.ts` (`pendingQueueStatuses`/`queueStreamId` — **идентификатор потока**, не элемента: элемент адресуется `Message.id`): он же питает `queue.state.items` (там `id` = `Message.id`, поток — отдельным аддитивным `streamId`; синтетический `starting`-элемент «живой стрим без сообщения в очереди» отдаётся с `id == streamId`) и аддитивное поле DTO `pending_messages[].queue_status` (`starting`/`queued`), по которому клиент строит панель очереди — позиционная эвристика «первый элемент — сообщение хода» неверна (`_resumeMessage` обрабатывается первым, хотя его нет в `pendingMessages`; `reorderPendingMessages` ставит его куда угодно). **Старт хода — только через `claimPending`** (аддендум ADR-118 2026-12-02): проверка «элемент ещё в очереди» и запись `blocked`/`currentStream` — одна мутация под локом порта, поэтому возврат сообщения в момент старта больше не даёт «призрачного хода» (нет захвата — нет `stream.start` и материализации; `metadata.resumed: true` — исключение recovery).
- `remote/*` — клиент, сессии, credentials, device-flow, transfer, aggregate, event-bridge.
  **Журнал проекта в гибриде (ADR-130):** журнал вынесен из детали проекта, поэтому
  `remote/client.ts#getProjectLog(id, {limit, offset})` — единственный способ прочитать
  его у удалённого проекта; `remote/transfer.ts#forkProjectToLocal` догружает журнал
  **страницами** (кап числа страниц: при превышении журнал переносится частично, с
  предупреждением). `syncProjectToRemote` (publish, локально → сервер) журнал **не
  переносит**: `PUT`/`POST` проекта поля `log` не принимают — ограничение зафиксировано
  в `docs/API_V2.md` §5.8. Форвард мутаций журнала/плана/инвариантов — через
  `RemoteBackendClient.request` (общий шов `server/routes/remote-forward.ts`).
- `providers/*` — `ProviderFactory`, `BaseProvider`, OpenAI/Anthropic/Ollama/Remote, `DecisionProvider` (ADR-084: типы `decision` (RouterAI, `POST {base}/decisions`) и `systemone` (Ollama, `POST {base}/v1/systemone`) — endpoint выбирается по типу провайдера). Prompt-cache (ADR-070, `CachePolicy = 'auto' | 'none'` в `base.ts`): `SystemPromptPayload` (`text`/`stablePrefix`/`cacheKey`/`cachePolicy`) — Anthropic отдаёт `system` массивом блоков с `cache_control` (≤4 breakpoint'а, два system), OpenAI/Remote — `prompt_cache_key` (= id сессии) + `stream_options.include_usage`; `usage.ts` — нормализация usage и `computeCacheHitRate` (`cacheReadTokens / inputTokens`, 0 при нуле). Нормализация по провайдерам: Anthropic — `input = input_tokens + cacheRead + cacheWrite`; OpenAI — `prompt_tokens_details.cached_tokens` → `cacheRead`; Remote — usage из ответа прокси в тот же контракт; Ollama — cache-полей нет (`cacheRead = cacheWrite = 0`).
  **Слой совместимости провайдеров и моделей (ADR-117, parity с opencode, 2026-10-30).**
  `ModelCompatibility` (`shared/types/provider.ts`) описывает различия протокола данными, а не
  хардкодом по типу провайдера: `reasoningField` (имя reasoning-поля в assistant-сообщениях openai-chat,
  дефолт `reasoning_content`), `requireReasoning` (поле обязательно у **каждого** assistant-сообщения,
  пустой строкой, если reasoning нет), `maxTokensField` (`max_tokens` — дефолт; `max_completion_tokens`
  только явным значением, иначе локальные серверы ломаются), `requireAssistantAfterTool`
  (assistant-«мост» после `tool`-результатов, Mistral-семейство), `streamUsage`
  (`stream_options.include_usage`, дефолт включён), `supportsToolChoice` (у нативного Ollama — `false`),
  `cacheFormat` (`anthropic`/`alibaba` — inline-маркеры `cache_control` в openai-теле: последний tool +
  system + хвост / только system + хвост, бюджет ≤4, `prompt_cache_key` при заданном значении не
  отправляется; без `cacheFormat` — прежний implicit prefix caching), `contentFormat` (`string` — дефолт:
  `content` строкой, массив частей только при media-вложениях; `parts` — legacy: текст всегда массивом
  частей; строгие парсеры вроде magnitude отвечают `400 invalid type: sequence, expected a string` на
  массив текстовых частей — `_formatContent` в `providers/openai.ts`), `requireFinishReason` (дефолт
  `true` — стрим без `finish_reason` = incomplete-stream, ошибка невосстановимая: паттерн в
  `UNRECOVERABLE_PATTERNS`). `supportsEffortUpdates` (дефолт `false`, **без авто-эвристики** — только
  явное `true`: флаг меняет тело запроса, и угадывание отправило бы `output_config` шлюзам без
  поддержки) включает effort-режим Anthropic: `body.output_config = { effort }` и **никакого**
  `thinking` (ни `enabled`, ни `disabled`), thinking-блоки истории не реплеятся, `temperature` не
  форсируется. Тир считается на **каждый** LLM-вызов по цепочке `ChatOptions.effort` → `agent.effort` →
  `session.settings.effort` → `effortForReasoningLevel(reasoningLevel)`; `effortForReasoningLevel`
  маппит только `low|medium|high` (`none`/`default` → параметр не отправляется), а `xhigh`/`max`
  задаются явным `effort` — поля `AgentDefinition.effort`/`SessionSettings.effort`
  (`shared/types/{agent,session}.ts`; `null` при обновлении — сброс к «авто»; валидация в схемах
  сессии/агента). Значения считают `engine/orchestrator.ts` (`agentDef.effort ??
  session.settings.effort ?? …`) и цикл саб-агента (`engine/tools/task/run-cycle.ts`,
  `SubagentRunConfig.effort`; `task`/`task-resume` кладут `agent.effort ?? настройки ребёнка` и
  фиксируют тир в настройках дочерней сессии) — на каждый вызов, потому что провайдер кэшируется.
  LLM Proxy (backend) `reasoning_effort` принимает и собирает `compatibility` теми же слоями
  (провайдер → shorthand модели → модель); гибридный `RemoteProvider` шлёт `reasoning_effort` сам
  (stream и non-stream; при `undefined` поля нет — аддитивно для старых серверов, guard остаётся на
  удалённой стороне). `SessionManager.createSession` сохраняет `settings.reasoningLevel` **и**
  `settings.effort` при создании (раньше `reasoningLevel` терялся — effort не применялся до `PATCH`);
  `topP`/`topK` — поля агента, в `SessionSettings` их нет.
  **Остаток:** mid-turn смена усилия (`PATCH` во время хода) не подхватывается до конца хода —
  дешёвого getter'а настроек нет (`loadLight` в файловой реализации парсит всю сессию), нужен
  `SessionRepository.loadSettings`/кэш настроек с инвалидацией.
  Два уровня: `ProviderConfig.compatibility` — дефолты провайдера, `ModelConfig.compatibility` —
  перекрывает их по каждому полю; `ModelConfig.requiresReasoning` — **shorthand** для
  `compatibility.requireReasoning` (нормализация `compatibility.requireReasoning ?? requiresReasoning`).
  Порядок резолва — **модель → провайдер → эвристика → дефолт** (`resolveModelCompatibility`); явный
  `reasoningField` сам означает `requireReasoning: true`, если `requireReasoning` не переопределён.
  Эвристики (`detectCompatibilityHeuristics`, только для незаданных полей): `requireReasoning` — тип/имя
  провайдера `deepseek`, URL с `deepseek.com`, id модели с `deepseek`; `requireAssistantAfterTool` —
  `mistral`/`devstral`/`codestral`/`pixtral`/`mixtral`; `supportsToolChoice: false` — `type: 'ollama'`;
  нативные медиа (ADR-115 × ADR-117) — `nativeAudioFormats`/`supportsNativeVideo` по матрице «тип
  протокола × RouterAI-совместимый хост» (`isRouterAiUrl` в **shared** — единственный носитель
  host-знания и **только эвристика умолчания**: не-routerai прокси `itphx` нативное видео умеет —
  живой тест 2026-11-03; host-предикаты `providers/base.ts` удалены).
  Резолв каталога собирается в `server/app/deps.ts` и `backend/app/deps.ts` (им же пользуются шаги
  пайплайнов и aux-модели вложений); `ProviderPool` кладёт значение в `cacheKey`, `toCoreProviderConfig` —
  в конфиг провайдера (`engine/router/{utils,routing}.ts`); внутри провайдера —
  `resolveProviderCompatibility` (`providers/base.ts`, явное → shorthand → эвристика);
  `detectRequiresReasoning` оставлен как deprecated-fallback. `OpenAIProvider._formatMessages` берёт имя
  поля и требование из резолва, ставит assistant-«мост» после `tool`-сообщений (и в конце истории, если
  она закончилась `tool`), выбирает поле лимита вывода и `stream_options`. Без `requireReasoning`
  DeepSeek отвечал `400` «The `reasoning_content` in the thinking mode must be passed back to the API» —
  ломался синтетический assistant-префилл шага-лимита (`engine/llm/max-steps.ts`).
  API: `POST`/`PATCH /api/v2/providers`, `POST /api/v2/models` принимают `compatibility` как **полную
  замену** (`null`/`{}` — сброс, поле не передано — без изменений, неизвестное поле/тип → 400);
  `GET` отдаёт поле, только если оно задано (`server/routes/{providers,models}.ts`).
  **Anthropic: round-trip thinking — мульти-блочный (`91be3f89`).** При `reasoningLevel: 'high'`
  бюджет thinking считается от фактического `max_tokens` (`resolveThinkingBudget`: не больше половины
  и строго меньше лимита, минимум 1024; места нет — thinking выключен, а не `400`), `temperature`
  принудительно `1`, `tool_choice: 'required'` коэрсится в `'auto'`.
  За ход reasoning приходит **несколькими блоками** (по итерациям), а подпись валидна только для
  своего текста — поэтому блоки хранятся **по отдельности**: `Part` с `type: 'reasoning'` и
  `metadata?: { signature?, redacted? }`; в LLM-контракте — `LLMReasoningBlock { text, signature?,
  redactedData? }` (`LLMChunk`/`LLMResponse.reasoningBlocks`, `LLMMessage.reasoningBlocks`).
  Legacy-поля `reasoningSignature`/`reasoningRedacted` на сообщении сохранены как **fallback**
  (`reasoningBlocksOfMessage`), `appendReasoningBlock(..., meta?)` не теряет подпись при продолжении
  блока. Anthropic собирает блоки в стриме (`content_block_start`/`thinking_delta`/`signature_delta`,
  блок закрывается на старте следующего) и в non-stream; `_formatMessages` реплеит их по блокам в
  порядке `redacted_thinking → thinking → text → tool_use`, **у каждого блока своя подпись**; пустая
  подпись (`signature: ""`) допустима — так отвечает RouterAI для qwen. При выключенном thinking
  блоки в историю не уходят. Наружу через API не отдаются (`server/serialize.ts`) — служебные данные
  протокола.
  **`requireReasoning` запрещает `thinking:{type:'disabled'}`.** У модели с обязательным reasoning
  (например MiniMax) явный `disabled` — ответ `400` (`code 2013`): при `reasoningLevel: 'none'` адаптер
  у такой модели поле `thinking` **не отправляет вовсе** (`_resolveThinking` → `_requiresReasoning`,
  рядом `warn` в лог), а не изображает выключение. У остальных моделей поведение прежнее —
  `{type:'disabled'}` (ADR-117).
  **Шов «части ↔ блоки» — `engine/reasoning-blocks.ts`** (`toLlmReasoningBlocks`,
  `makeReasoningParts`, `reasoningBlocksFromParts`, `reasoningBlocksOfMessage`): оркестратор и цикл
  саб-агента собирают блоки по итерациям, персистят их в `parts` финального assistant-сообщения
  (`persistence.ts`), история восстанавливается в `prompt-info.ts`; `serializePart`/`deserializePart`
  (file-store и PostgreSQL) сохраняют `metadata` части. `messageToLLMMessage(msg, currentAgentRole?)`
  прокидывает блоки **только для «своего» агента** (алиасы ролей учитываются), чужой агент — без
  блоков; `task` при `context_mode: inherit|last_n` передаёт роль ребёнка. **`content` при наличии
  `parts` собирается без reasoning-частей** (иначе после перезагрузки `<reasoning>` подмешивался в
  текст ответа); legacy-сообщения без `parts` — прежнее поведение.
  **Ограничение:** фильтрация блоков идёт по **роли агента**, а не по фактической паре
  provider/model — при смене модели у того же агента старые подписи всё равно уйдут в историю
  (симметрично `engine/tools/task/resume-target.ts`).
  **Суммаризация** (`engine/context/optimizer.ts`) использует общий `toCoreProviderConfig` —
  `provider.compatibility` доезжает до провайдера суммаризации (раньше терялась: reasoning-поле и
  `maxTokensField` расходились с основным прогоном агента).
  **Ollama (`/api/chat`).** `think` включается для `low|medium|high` (`none` — `false`, `default` — поле
  не отправляется); `tool_choice` не отправляется при `supportsToolChoice: false` (`providers/ollama.ts`).
- `profiles.ts` — реестр серверных профилей гибрида.
- `prompts/` (system, roles, subagents, security), `definitions/`
  (`protected-paths.json`), `dictionaries/` — ассеты движка.
  `prompts/system/MAX_STEPS.{ru,en}.md` — требование «только текст» для
  финального шага-отчёта по лимиту шагов (саб-агент и основной агент;
  механика opencode; загрузчик — `ContextConfig.getMaxStepsPrompt`,
  override — `{dataDir}/user/system/MAX_STEPS.{lang}.md`).

## Правила добавления тула / роута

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

## Вложения (ADR-115)

Мультимодальный ввод: изображение/аудио/видео/файл как часть сообщения. Байты — только
в blob-порте (том), в сообщении — ссылка; спека — [ADR-115](../../docs/arch_decisions/adr-115-multimodal-input.md),
blob-порты и `blob_refs` — ADR-116.

- **Модель контента.** `PartType` дополнен `image`/`audio`/`video`/`file`, данные части —
  `MediaPartData` (`blobPath`, `sha256`, `mime`, `size`, `name?`, `width?`/`height?`/
  `durationMs?`, `transcript?`). Медиа-часть обязана давать в `content` плейсхолдер
  (`[image: name.png]`) — иначе строковые производные (поиск, экспорт, PG-маппинг) теряют
  факт вложения.
- **Вложения из инструментов — служебные.** `_injectToolAttachments` создаёт user-сообщение
  `author: 'Tool'` с `metadata {source: 'tool-attachment', tool, call_id, agent_role}`; в UI это
  служебный блок «Агент · <имя> · вложение», а не пузырь пользователя. Для авто-заголовка,
  статистики автора и границ хода (`disabled-turns`) такое сообщение **не** реплика человека
  (`sessions/user-messages.ts`, `isServiceUserMessage`).
- **Сервис (`engine/attachments/service.ts`).** `AttachmentService` — единственная точка
  записи байтов: MIME по **сигнатуре** (не по заявленному), лимиты `attachments.*`, allowlist
  префиксов, запрет `image/svg+xml` (XSS), content-addressed путь `attachments/<sha2>/<sha256>`
  + sidecar с именем; `resolve`/`read` отдают только объекты из `attachments/`
  (`isAttachmentPath` — логи и артефакты через этот контур не читаются). `stat`/`readStream`
  в blob-порте дают раздачу потоком (`Range`/`ETag`/`HEAD`).
- **Загрузка потоком и chunked (`service.ts`, `uploads.ts`, `server/routes/attachments*.ts`).**
  `AttachmentService.ingestStream` пишет байты в `attachments/.uploads/<uuid>` через
  `BlobStore.writeStream`, считает sha256 инкрементально, копит первые `MIME_HEAD_BYTES` (4 КиБ)
  для `sniffMime`/`looksLikeSvg` и рвёт поток при превышении `maxBytesPerFile`; финал —
  `move` в content-addressed путь и общий `upload`-путь (дедуп, sidecar, миниатюра, метрики).
  `ingestPath` — тот же финал для готового объекта (chunked). `UploadSessionStore` (**stateless,
  multi-replica**: состояние — на томе рядом с temp-объектом, sidecar
  `attachments/.uploads/<uuid>.json` = `{version, sessionId?, name?, mime?, createdAt}`; **смещение —
  по фактическому размеру файла**, TTL `UPLOAD_SESSION_TTL_MS` = 1 ч, ленивая уборка) обслуживает
  протокол `POST …/uploads` → `PUT /:uploadId?offset=N` → `POST …/complete` → `DELETE`; часть
  ограничена `attachments.maxChunkBytes`, итог — `maxBytesPerFile` (`413`), смещение — `400`;
  `size` — целое ≥ 0 (`invalid` → `400`), квоты — `maxBytesPerSession` (с учётом активных загрузок
  сессии), `maxActiveUploadsPerSession`/`maxActiveUploads` (staging — только глобальный).
  В контуре сессии загрузка привязана к сессии (`sessionId` в sidecar) — чужая сессия её не видит
  (`404`). Роуты общие для сессии и staging (`registerUploadSessionRoutes`); raw-body —
  `openAttachmentRawUpload` (имя `?name=`/`x-file-name`, `declaredMime` из `Content-Type`, MIME всё
  равно по сигнатуре). Требуется **общий том `blobs`** для всех реплик control plane.
- **GC (`prune.ts`, `startAttachmentPruner`).** Три класса записи, все — в одном прогоне
  (сразу при старте и далее каждые 6 ч, `unref`, ошибки не роняют): **осиротевшие объекты**
  (нет `blob_refs` И старше `attachments.gcDays`; sidecar удаляется вместе с объектом) —
  живой объект старым быть может, поэтому по возрасту не удаляем; **кэши** `attachments/.thumbs/`
  и `attachments/.derived/` (включая `compress/`) — производные без `blob_refs`, регенерируемые:
  чистятся по `gcDays` (mtime) **без** проверки ссылок, `gcDays <= 0` — не чистятся;
  **временные объекты загрузок** `attachments/.uploads/` — temp незавершённой chunked-загрузки:
  свой TTL `UPLOAD_SESSION_TTL_MS` (1 ч), **независимо от `gcDays`** (иначе при `gcDays = 0`
  копились бы бесконечно: ленивая уборка сессий загрузки срабатывает только при активности
  протокола). Счётчик `synth_attachment_gc_removed_total` — суммарно по всем классам.
- **Миниатюры (`thumbnails.ts`, `?variant=thumb`).** Производный JPEG
  `attachments/.thumbs/<sha256>-<width>.jpg` (legacy без ширины — только при 512), ленивая
  генерация через `MediaRunner` (видео — кадр на 1 с или 10 % длительности), `THUMBNAIL_MAX_WIDTH`
  512/quality 4/кап 4 МиБ; `image`/`video` — кадр, `audio`/`file`/`pdf` — `none`. Метаданные
  `thumb {status,width,height}` — аддитивное поле sidecar (best-effort); при выключенном
  `attachments.thumbnail.enabled` существующие файлы отдаются, новые не создаются.
  **Длительность видео** (`video`): sidecar → вход вызывающего → проба `ffmpeg -i` без выхода
  (`parseFfmpegDurationMs` — `Duration: HH:MM:SS.xx` из stderr; ffmpeg завершается ошибкой — это
  норма). Кладётся в sidecar аддитивно (рядом с `thumb`, существующее значение не перезаписывается)
  → `AttachmentService.resolve` отдаёт её в сжатие (адаптивный битрейт) и в извлечение кадров.
  Ошибка/нет `Duration` → поле не пишется (ход не падает).
- **Сжатие (`compress.ts`, проводка в `hydrate.ts`).** Только на границе отправки (оригинал в blob
  не меняется): `resolveCompressTarget` по MIME и `attachments.compression`, кэш
  `attachments/.derived/compress/<sha256>_<profile>.<ext>`, `MAX_COMPRESSED_BYTES` 32 МиБ;
  форматы — PNG→PNG, прочее→JPEG, video→MP4 H.264/AAC (только при
  `compatibility.supportsNativeVideo`), audio→mp3/wav (`resolveNativeAudioFormat` по списку
  `compatibility.nativeAudioFormats`, `null` — не сжимать);
  **видео — адаптивный битрейт** (`resolveVideoBitrateKbps`): длительность (из sidecar,
  `HydrateOptions.compress` → `meta.durationMs`) → `floor(MAX_NATIVE_VIDEO_BYTES * 8 / 1000 /
  секунды) - audioBitrateKbps`, ограничен настройкой `compression.video.bitrateKbps` сверху и
  `MIN_VIDEO_BITRATE_KBPS` (300) снизу; без длительности — прежнее поведение (битрейт из настроек).
  `MAX_NATIVE_VIDEO_BYTES` = 14 МиБ (≈18.7 МиБ base64 — влезает в `MAX_ATTACHMENT_BASE64_BYTES`
  20 МиБ). Профиль кэша включает **вычисленный** битрейт — смена длительности не подменяет кэш;
  сжатая копия не меньше оригинала/ошибка/`no_ffmpeg` → `null` (отправляется оригинал).
- **Медиа-раннер (`engine/media/runner.ts`).** Единственный путь запуска `ffmpeg` (derive, кадры
  видео, транскод аудио, миниатюры, сжатие): inline — `spawn` в `tmpdir()`, remote — через
  `ExecutionPort.execute` с `requires: ['ffmpeg']` в `{workspacesRoot}/.synth-media/<uuid>`;
  `MediaRunResult` типизирован (`no_ffmpeg`/`dependency_missing`/`timeout`/`aborted`/`max_output`/
  `failed`), исключений не бросает, каталог удаляется в `finally`. Капы:
  `MEDIA_FFMPEG_TIMEOUT_MS` 60 c, stdout 32 МиБ / output 64 МиБ. После **жёсткого kill** `finally`
  не выполняется — оставшиеся каталоги `.synth-media/*` убирает `startMediaTempPruner`
  (`engine/media/pruner.ts`, TTL 1 ч, интервал 6 ч, каталог не создаётся).
- **Гидратация (`hydrate.ts` → `hydrateMediaRefs`) — граница отправки.** Ссылки `mediaRefs` →
  `LLMAttachment[]` только из реплик **user** (медиа в assistant — исходящее, провайдеру не идёт
  и в лимит не попадает);
  порядок исходов: **native** (модальность модели известна и принимается, формат аудио
  поддержан провайдером) → **derive** (назначена aux-модель семейства — в диалог идёт текст) →
  **drop** (`reason: modality|limit|unavailable`). Для **аудио** при заданной
  `attachments.modalityModels.audio` derive идёт **до** native (явный выбор модели обработки
  важнее нативного пути — голосовые контейнеры слишком разнородны). `canDeliverNative` — по полям
  слоя совместимости: `compatibility.nativeAudioFormats` (список `wav`/`mp3`/`ogg`) и
  `compatibility.supportsNativeVideo`: провайдер может не уметь контейнер, хотя
  модальность в каталоге есть — тогда derive/drop вместо молчаливой потери. Дефолт — эвристика по
  типу протокола и RouterAI-совместимому хосту (ADR-117): OpenAI-протокол — wav/mp3 (`+ogg` у
  RouterAI), видео — только у RouterAI-совместимых хостов; Anthropic-протокол — только wav и только
  у RouterAI (официальный Anthropic аудио не принимает, Anthropic-совместимый RouterAI ogg/mp3 не
  слышит; видео — нет). Явные значения перекрывают эвристику (пустой список форматов — «ни одного»),
  поэтому не-routerai прокси с нативным видео (`itphx`, живой тест 2026-11-03) задаёт
  `supportsNativeVideo: true` явно.
  Модальности **неизвестны** — фильтра нет (вложение уходит как есть: тихая потеря запрещена).
  Модель с `video`, но без `audio`: провайдер доставляет по `video` **только кадры** (аудиодорожка
  не доходит — проверено на RouterAI: `minimax/minimax-m3.1-flash` звука не получает), поэтому
  дорожка извлекается `ffmpeg` (`-vn`, wav 16 кГц mono) и уходит aux-модели аудио
  (`attachments.modalityModels.audio`), а её транскрипт дописывается в `content` блоком
  `[video-audio: <name>]` рядом с видео (само видео — нативно). Нет aux/`ffmpeg` — видео нативно
  без транскрипта. Аудио-в-видео (MP4 с чёрным кадром) **не делается**: обход не работал и жёг
  токены на кадры.
  Суммарный base64 ограничен (`MAX_ATTACHMENT_BASE64_BYTES` 20 МиБ, отбрасываются самые старые);
  гидратация трёхфазная: A — метаданные и решения (модальность/derive/compress) без чтения байтов,
  B — base64-бюджет от новых к старым, C — чтение/кодирование только выбранных;
  здесь же `stripMetadata` (JPEG/PNG — EXIF/IPTC/XMP/PNG-текст): в blob лежит **оригинал**,
  очистка — только при отправке провайдеру (и в aux-вызове).
  Отброшенное видно модели блоком `[ATTACHMENTS NOT DELIVERED]`
  (`prompts/system/ATTACHMENTS_DROPPED.{ru,en}.md`, `{model}`/`{modalities}`) — сохранённая
  история не меняется.
- **Доставка — ссылки на маппинге + единственный шов (`media-refs.ts`, `prepare.ts`).** Ссылки на
  вложения кладутся на маппинге (`LLMMessage.mediaRefs`, только реплики `user` —
  `sessionMessagesToLlm` в `orchestrator/prompt-info.ts`, `messageToLLMMessage` в
  `tools/task/prompt.ts`; правила — `media-refs.ts`), байты (`attachments`) появляются **только** в
  `prepareRequestMessages` (`prepare.ts`) перед вызовом провайдера. Любая пересборка контекста
  посреди хода (steering, recovery после overflow, mid-turn compression, дочерняя сессия) получает
  медиа автоматически; индексное сопоставление LLM-сообщений с историей как способ доставки
  запрещено (класс дефекта: инъекция в разрыв приходит после сборки контекста). Шов идемпотентен
  (`mediaRefs` снимаются, blob повторно не читается, блок-пометка не дублируется), бюджет base64
  считается на весь запрос минус уже доставленное. Гейт —
  `engine/attachments/provider-call-census.test.ts` (инвариант 39 корневого `AGENTS.md`).
- **Материализация (`materialize.ts`).** Отброшенное вложение кладётся в
  `<workspace>/attachments/<name>` (имя санитайзится, публикация атомарная без перезаписи,
  дедуп по содержимому, иначе суффикс `-2`, `-3`), модели сообщается путь; нет workspace/прав —
  `null` (ход не падает). Уборка каталога не автоматизирована.
- **Обработка модальностей (`derive.ts`).** `deriveModalityText`: `image`/`pdf` — как есть,
  `audio` — `wav`/`mp3` как есть либо транскод `ffmpeg` в wav 16 кГц mono, `video` — нативно при
  `compatibility.supportsNativeVideo` либо кадры (до 5) через `ffmpeg`; `deriveVideoAudioText` —
  транскрипт аудиодорожки
  видео для модели с `video` без `audio` (`-vn` + aux-модель аудио, отдельное семейство кэша
  `video-audio`); производные объекты и кэш — в `attachments/.derived/`
  (ключ `sha256(blobPath|provider/model|family)`); вызов — только через `GatewayProvider`;
  ошибка/пустой ответ → обычный отброс/прежнее поведение (исключений не бросает). `ffmpeg` —
  внешняя зависимость (`isFfmpegAvailable` через порт исполнения, ADR-078), нет — `no_ffmpeg`.
  Модель сессии не меняется; расход aux-вызова — отдельная запись аналитики по её осям.
- **HTTP.** Загрузка в сессию — `POST /sessions/:id/attachments` (multipart `file`; при
  не-multipart `Content-Type` — raw-body; крупное — chunked `…/attachments/uploads`), раздача —
  `GET /sessions/:id/attachments/:partId` (доступ решает prefix-guard; `?variant=thumb` —
  миниатюра, `404` если её нет); **staging без сессии** — `POST /api/v2/attachments` (те же режимы
  загрузки) и раздача по `GET /api/v2/attachments/:sha256` (шлюзы/пайплайны; объект без ссылок
  живёт `attachments.gcDays`); `attachments: string[]` в `POST /prompt` добавляет медиа-части.
  **Поиск части при раздаче — и в очередях** (`findMediaPart`): приём сообщения историю не пишет,
  оно лежит в `pendingMessages`/`steerInbox` (метаданные) до Phase 1/границы шага, поэтому порядок
  поиска — хвост истории → `pendingMessages` → `steerInbox` → полное чтение (иначе превью свежей
  реплики — `404`). `404` раздачи отдаётся с `Cache-Control: no-store`: отсутствие части не
  кэшируется, иначе браузер не перезапросит превью после материализации.
  Лимиты — `attachments.*` (`maxChunkBytes` — только chunked; `maxActiveUploads*` — число активных
  сессий загрузки), нарушение → `413`/`415` (невалидный `size` — `400`).
- **События и прогоны.** Вложения внешнего события проверяются `EventIngress` (dedupKey
  обязателен); вложения прогона пайплайна — `engine/pipelines/attachments.ts` (вход, маппинг,
  `prev.artifacts`). Подробности — в «Карте модулей».
- **Метрики** — `synth_attachment_*` (загрузки/выдачи/GC; ADR-094: имена и лейблы — контракт).

## MCP

- Транспорты: stdio (`StdioClientTransport`) и Streamable HTTP
  (`StreamableHTTPClientTransport`) — `engine/mcp/client.ts`. ADR-090: `config.headers`
  пробрасываются в HTTP-транспорт (`requestInit: { headers }`) — auth/tenant-заголовки.
- Лимиты: connect 60 c; tool timeout 120 c (`config.timeout`, мс); результат
  усечён до 30 000 символов (`MAX_TOOL_RESULT`).
- **Вложения результата (ADR-115 × ADR-077, протокол исполнителя 5).** MCP отдаёт результат
  блоками: `text`, `image`, `audio`, `resource` (`{uri, mimeType, blob|text}`). Раньше брался
  только `text` — скриншоты Playwright и бинарные ресурсы выбрасывались молча. Теперь
  нетекстовые блоки идут в `McpToolResult.attachments` (base64 без `data:`-префикса), а
  `McpManager` пишет их в blob через `AttachmentService.upload` и возвращает
  `ToolResult.attachments` ссылками — дальше работает штатный шов оркестратора
  (`_injectToolAttachments`), блобы пишет только control plane. Капы здесь **транспортные**
  (25 МиБ/файл, 20 МиБ/вызов, `MCP_ATTACHMENT_MAX_*`); истинный лимит файла — конфиг
  `attachments.maxBytesPerFile`. Битый base64/превышение капа → блок пропускается, вызов не
  падает; `isError` → вложений нет. Инструмент, вернувший **только** вложения, получает
  текстовую заглушку-счётчик (`mcpAttachmentsOnlyText`, пока литеральная строка — ключ
  `tool.mcp_attachments_only` зарезервирован в комментарии). Текст результата по-прежнему
  проходит матрицу доверия/IPI, а байты — нет (как пользовательские вложения).
- Circuit breaker: 5 ошибок → блокировка на 60 c (`engine/mcp/manager.ts`).
- Тулы регистрируются с префиксом `{serverName}_{toolName}` и capability
  `ToolCapability.MCP`; деобфускация аргументов — в `execute` через `ObfuscationMapStore`.
- **Advisory-скан описаний (ADR-146).** При регистрации тулов `registerTools` прогоняет словарный
  детектор IPI (ru+en) по `server.description`, `server.instructions`, `tool.description` и имени
  тула; совпадения дают флаги (`getContentFlags`/`getServerContentFlags`/`getToolContentFlags`) и
  `[WARN]`-строку в блоке `mcp.servers` плюс метрику
  `synth_content_filter_hits_total{source,kind}`. Ничего не блокируется и не вырезается, схемы не
  мутируются; флаги снимаются при перерегистрации состава, тексты описаний в лог не пишутся.
- HTTP: `POST /api/v2/mcp/probe` (`server/routes/mcp.ts`); доступность MCP по
  режимам — `GET/PUT /api/v2/settings/mcp`. Отдельного `/mcp/session/:id` в core нет.
- **HTTP-контур реестра MCP — в core** (`server/routes/mcp-registry.ts`,
  `createMcpRegistryRoutes(auth, mcpManager, sessionManager, opts)`): одна
  реализация на standalone и managed. Пути: `/registry*` (CRUD записей),
  legacy `/servers*` и `/session/:sessionId`. Guard'ы и i18n — через `opts`
  (`requireAdmin`/`requireAdminOrScope`/`requireScopeForServiceKey`, `messages`);
  core-дефолты — проверка роли `ADMIN`, `requireScopeOrAdminRole('addons:install')`,
  `requireScope('addons:install')` и русские литералы. Backend монтирует ту же
  фабрику и подставляет свои guard'ы/`t()`.
  **Реестр — источник истины в standalone тоже** (ADR-071 §2.5): при старте
  `config.mcpServers` сидируются в реестр (`seedFromConfig`, идемпотентно по
  имени), менеджер заполняется картами реестра (`toManagerMaps`), любая мутация
  реестра перечитывает их (`syncMcpManagerFromRegistry`) — серверы из конфига при
  этом не исчезают (они уже в реестре как `origin:'instance'`). Сид — в
  `server/app/deps.ts` (рядом с созданием `McpManager`), монтирование роутов —
  `server/app/mount-routes.ts` (`/api/v2/mcp`), дефолты новых проектов/сессий —
  `mcpRegistryStore.toDefaultServers()`.
- **Скоуп записи реестра (ADR-152)** — `origin: 'instance' | 'project'` + `scopeId` (`null` у instance,
  `projectId` у проектной; legacy `user` нормализуется в `instance`); имя **глобально уникально** (ключ
  менеджера, префикс `<server>_<tool>`, цель Authority `mcp:<server>/<tool>`). Проектная запись — только
  `http`/`sse` (`stdio` → 403 `MCP_PROJECT_STDIO_FORBIDDEN`), создаёт/правит участник с правом
  редактирования проекта; instance-запись — только `ADMIN`/installer-ключ `addons:install`, **авторство
  прав не даёт**; `origin`/`scopeId` неизменяемы (`MCP_SCOPE_IMMUTABLE`). Видимость — **на сервере**
  (`canSeeEntry`/`canManageEntry` в `server/routes/mcp-registry.ts`: instance — всем, проектные — по
  `canReadProject`, чужая → 404), набор сессии/проекта = instance + проектные своего проекта.
- Единый реестр серверов — `McpRegistryStore` (ADR-071): уровни system/project/session,
  per-item резолвинг эффективного набора — `engine/mcp/scope.ts`
  (`enabled = systemOn && projectOn && !sessionOff && (snapshotOn || sessionOn)`,
  причины `system_disabled`/`project_disabled`/`session_optout`/`not_default`;
  мастер `enabled` (только реестр) и проектный `enabled` — live hard-gate (в т.ч. для
  системных), дефолты — snapshot `mcpDefaultOn`; `config.enabled` — лишь сид реестра,
  не гейт), сетевой доступ — `engine/mcp/network-policy.ts`
  (на старте применяется `mergeMcpNetworkPolicy(config, runtime)`).
- **Сетевая политика MCP (ADR-071 §2.3.1)** — `engine/mcp/network-policy.ts`
  (`evaluateMcpNetworkAccess`) + валидатор `engine/net/egress-policy.ts`
  (`isValidEgressRule`/`validateEgressPolicy` — общий с `egress.tools`/`egress.webhooks`).
  Грамматика правила (`list` и `exceptions`): **точный hostname** | **`*.suffix`**
  (только поддомены — сам suffix не матчится) | **CIDR** (`10.0.0.0/8`) |
  **одиночный IP-литерал** (`10.0.0.5` → /32, `::1` → /128). Паттерн `*`
  («любой хост») **недопустим** — валидатор его отвергает, а матчер
  (`hostMatchesRule`) возвращает `false` (fail-closed): исключение не должно
  снимать SSRF-защиту целиком. Семантика шаблона хоста — общая с ADR-099
  (`matchTlsHostPattern` из `@itphx/synth-shared`); дублировать её в подсистемах
  нельзя.
  Порядок проверок: **исключение (hostname, без DNS) → резолв всех A/AAAA →
  исключение (адресное) → `isLocalHostname` → `policy.list`**. Локальные имена
  (`localhost`/`*.localhost`/`*.local`/`*.internal` — в т.ч. `*.svc.cluster.local`
  в K3s) блокируются **до** `policy.list`, поэтому аддон в кластере разрешается
  именно hostname-исключением (`*.svc.cluster.local`), а не CIDR.
  Голый IP в `list`/`exceptions` **работает** (`parseAddressRule`: литерал ↔ CIDR
  с полной маской; IPv4-mapped `::ffff:a.b.c.d` нормализуется как у проверяемого
  адреса) — раньше литерал проходил валидатор, но не срабатывал никогда, и
  deny-список вроде `['169.254.169.254']` не блокировал адрес метаданных (fail-open).
  Пустая политика (`undefined`) — fail-closed (запрет), а не «разрешено всё».
- **Внешний доступ в транспорте (ADR-105 Ф3)** — коннектор с
  `auth: { kind: 'credential', credentialId }` не несёт токен в заголовках: access-токен берётся
  из порта доступов и подставляется в **каждый** HTTP-запрос (`engine/mcp/credential-auth.ts`,
  `McpCredentialSource` + `createCredentialFetch`), `401` обновляет токен (refresh) и повторяет
  запрос — **ровно один refresh на запрос**. Токен не попадает в конфиг/реестр MCP, логи и тексты
  ошибок; агент и модель его не видят.
- **Plaintext-секрет в коннекторе запрещён (ADR-105 Ф3)** — `authorization`/
  `proxy-authorization`/`x-api-key`/`cookie` в `headers`: запись реестра и `POST /api/v2/mcp/probe`
  → **400** `MCP_SECRET_HEADER_FORBIDDEN` (`MCP_SECRET_HEADER_ERROR_CODE` в `shared`); существующие
  записи реестра мигрируются в ссылку на доступ. `client_secret` OAuth-провайдера — только env
  `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или файл `{dataDir}/secrets/oauth/<provider>.client_secret`.
- **Секреты `env` не возвращаются API (ADR-105)** — значения `config.env` в ответах
  `/registry*`, `/servers*` заменены маской `MCP_REDACTED_VALUE` (`••••••`;
  `redactMcpServerConfigSecrets` в `shared`); запись: маска = «сохранить прежнее значение»
  (`resolveMcpServerConfigEnvMasks`), создать запись с маской нельзя, неизвестный ключ → 400.
  Маскирует только граница API/тулов: `McpRegistryStore`/`McpManager` держат реальные значения
  (сид из конфига, подключение).
- **Каталог OAuth-провайдеров** — `oauth.providers` в конфиге (env-оверрайд
  `SYNTH_OAUTH_PROVIDERS`) → описания в `OAuthProviderRegistry` (`engine/oauth/registry.ts`);
  описания — **данные**, из них `OAuthCredentialService` строит клиент для refresh.
- **Право привязки доступа к коннектору (ADR-105 Ф3)** — проверка **на границе** (инвариант 16):
  правило — `engine/oauth/credential-binding.ts`, guard — `server/credential-bind-guard.ts`.
  Свой доступ (`owner.kind='user'`/`'local'`) — его владелец; инстансный — `ADMIN`/`LEAD`;
  проектный (`projectId`) — участник проекта с правом **изменения** содержимого (`OWNER`/`EDITOR`,
  а также `LEAD`/`ADMIN`); нет доступа — 404, нет права — 403. Матрица тестов —
  `packages/backend/src/routes/mcp-credential-bind.test.ts`.

## Тесты и запуск

- Тесты: `pnpm --filter @itphx/synth-core test` (Vitest); точечно —
  `pnpm --filter @itphx/synth-core test -- --run src/engine/tools/task.test.ts`.
- Сборка: `pnpm --filter @itphx/synth-core build`; запуск собранного —
  `node dist/main.js serve` (`package.json`, scripts `start`).
- Dev-сервер — `./scripts/dev.sh core` (порт core — в корневом `AGENTS.md`).
- Публичный `synth` — пакет `@itphx/synth`; не добавлять в core команды, которых
  нет в `src/main.ts`.

## Чего не делать

- Не импортировать `backend`/`ui` из core (обратное направление).
- Не вызывать LLM мимо `GatewayProvider` (ADR-036).
- Не писать в `$SYNTH_DATA_DIR` в обход порта слоя хранения (`FileStore`/`JsonStore`/… — ADR-096/ADR-005).
- Не хардкодить permission-проверки в тулах (ADR-025/028/029).
- Не возвращать строки движка без i18n-ключа (ADR-041).
- Не вводить TSM/JSON-блок состояния — только Tool Use (ADR-039).
- Не писать байты вложений в blob мимо `AttachmentService`: он один делает MIME по сигнатуре, лимиты `attachments.*`, allowlist префиксов, запрет SVG и content-addressed путь с sidecar (ADR-115).
- Не обходить `blob_refs`: у каждого объекта-ссылки есть владелец (`message`/`pipeline-run`/`skill`/`process`); объект без ссылок уходит в GC через `attachments.gcDays` — «забытая» ссылка = потеря файла.
- Не ждать от guard/обфускации/сканера эффекта на бинарных вложениях: они работают только с текстом (`content`/`systemPrompt`/`tools`); метаданные (EXIF/IPTC/PNG-текст) срезает `stripMetadata` **на границе отправки** провайдеру, в blob лежит оригинал (ADR-115 §«Приватность»).
- Не дублировать спеку API (`docs/API_V2.md`) и общие правила корня.

## Куда смотреть

| Тема | Документ |
|------|----------|
| HTTP API v2 (спека) | `docs/API_V2.md` |
| Архитектура, слои | `docs/ARCHITECTURE.md` |
| Конфигурация | `docs/CONFIGURATION.md` |
| Гибридный режим | `docs/HYBRID.md` |
| Движки/runner, stateless | ADR-022 |
| LLM Gateway | ADR-036 |
| План/todo, Tool Use | ADR-039 |
| Ошибки LLM / i18n | ADR-041 |
| Гибрид | ADR-042, ADR-045 |
| Вложения сообщений (медиа-части, гидратация, лимиты) | ADR-115 |
| Blob-порты на томе, `blob_refs`, блоб-том | ADR-116 |
| архив сессий/проектов read-only (PROP-154 → ADR-154) | руты `sessions/{archive,unarchive,complete}`, `sessions/:id/pin`, `projects/{archive,unarchive,favorite}`, `GET/PUT user-settings` (`server/routes/{sessions,projects,user-settings}.ts`), read-only guard (`server/session-access-guard.ts` + prefix-guard проектов в `server/routes/projects.ts`), preflight (`sessions/archive-preflight.ts`), per-user стор (`sessions/user-settings-service.ts` + `storage/ports/user-settings-repository.ts`), шов отметки «завершена» в `engine/todo/service.ts` (авто-снятие через onCompletedCleared), PG-маппинг `archived_at`/`completed_at`/`completed_by` (`storage-postgres/src/ports/{sessions-mapping,sessions}.ts`, миграции 048/049/050) |

## MCP в локальных сессиях гибрида (ADR-125)

- **Источник состава:** `engine/mcp/remote-mcp-source.ts` (`RemoteMcpSource`, `RemoteMcpFallbackClient`, `resolveRemoteMcpMode`) — discovery с TTL 120 с / retry 15 с через backend-контракт `GET /api/v2/mcp/remote/servers`; локальный core **не ходит** к upstream MCP и не видит секретов.
- **Клиенты:** `engine/mcp/remote-backend-mcp-client.ts` (`RemoteBackendMcpClient`, режим `tools`) и relay-клиент (`McpClient` на `/api/v2/mcp/relay/:name`) — обе ветки одной поверхности `McpClientLike`; неудачный relay **всегда** деградирует в `tools` с причиной.
- **Mенеджер:** в `engine/mcp/manager.ts` — третий вид runtime-записей (рядом с локальным реестром и серверами исполнителя): `setRemoteMcpSource`/`refreshRemoteServers`/`isRemoteServer`/`getServerError`; записи не персистятся, коллизия имён — в пользу локального сервера.
- **Релей:** `server/routes/mcp-relay.ts` (`createMcpRelayRoutes`) — фабрика в core, монтирует её **только backend**; stateless + JSON-режим (`GET`/`DELETE` → `405 MCP_RELAY_SESSIONLESS`).
- **Сид:** `server/app/remote-mcp-seed.ts` (`seedRemoteMcpProjects`, `mergeMcpSeedDefaults`) — авто-сид `project.mcp` существующих проектов, идемпотентно по `project.mcp.remoteSeeded`; публикует `project.updated`.
- **Проводка:** `server/app/hybrid-remote.ts` — применение состава по признаку `features.remoteMcp` из `GET /api/v2/meta` (старый backend → фича молча выключена), снятие записей при `disconnectRemote`.

## Параллельное исполнение инструментов в шаге (ADR-127)

Вызовы инструментов **одного** assistant-сообщения исполняются **параллельно** (паритет с
opencode) во всех трёх циклах шага. Цикл разбит на три фазы:

- **A — подготовка** (последовательно, порядок вызовов модели): разбор аргументов, resolve `toolDef`,
  MCP-скоуп, хук `pre_tool_use`, проверка прав, учёт doom-loop/повторов отказа, ожидание
  подтверждения (`ask`), сборка контекста вызова;
- **B — исполнение** (параллельно): все вызовы сегмента стартуют одновременно, результат кладётся в
  слот по **исходной** позиции вызова, ошибка одного вызова не роняет остальные и не прерывает шаг;
- **C — фиксация** (последовательно, порядок вызовов модели): персист результата, `currentMessages.push`,
  `allToolCalls.push`, смена режима/проекта, хук `post_tool_use`.

**Семантика событий вызова (ADR-118):** `tool_call.started` публикуется в момент **фактического
старта** вызова (обёртка исполнения в фазе B), `tool_call.result` — как только готов исход **этого**
вызова (там же: после IPI-обёртки и ленивых инструкций — тем же контентом, что уйдёт в историю).
Поэтому порядок событий **не совпадает** с порядком записи в историю: `result` приходит по
готовности вызовов (быстрый `plan_write` не ждёт медленного `task`), а персист/`metadata.tool_results`/
tool-сообщения идут в порядке вызовов модели и от порядка событий **не зависят** (инвариант ADR-144).
Неисполняемые вызовы (`short-circuit` — doom-loop/шаг-лимит/кривой аргумент, `deny`, отказ в
подтверждении) получают событийную пару в фазе C: «старт» фиктивный, но без пары UI оставил бы
карточку без результата.

| Место | Что | Барьеры |
|---|---|---|
| `engine/orchestrator.ts` | `prepareToolCall`/`commitToolCall`/`splitToolCallSegments` | `plan_enter`/`plan_exit`/`project_create`/`project_attach`/`project_workspace_set` (`TOOL_BATCH_BARRIER_TOOLS`) — мутирующий вызов завершает сегмент, сегменты идут строго по порядку |
| `engine/tools/task/run-cycle.ts` | `prepareSubagentToolCall`/`commitSubagentToolCall`/`runSubagentToolSegment` | нет: `deriveSubagentPermission` запрещает `question`/`plan_enter`/`plan_exit`/`task` — эти вызовы не исполняются |
| `engine/pipelines/executors/agent-step.ts` | параллельное исполнение, последовательная фиксация | нет: права и режим решены для всей партии до исполнения; меняющие состояние тулы в шаге пайплайна и не работают (нет `extra`) |

- **Общий примитив:** `engine/tools/tool-batch.ts` — `runToolBatch(items, options?)`: конкурентный
  старт, слоты по исходной позиции, изоляция ошибок (батч не отклоняется целиком), `settleOrder` —
  порядок завершения отдельно от порядка вызовов. Примитив используют все три цикла.
- **Инварианты:** порядок в истории (`currentMessages`, `metadata.tool_results`, tool-сообщения
  LLM-запроса) = **порядок вызовов модели** (контракт провайдеров, ADR-117); общее состояние цикла
  (`doomLoopTracker`, `denyRepeat*`/`hadDeny`/`roleBlocked*`, `effectivePermissionConfig`/
  `permissionEvaluator`, `sessionMode`/`planApproved`, `tools`/`workingDir`/`allowedRoots`) остаётся
  последовательным; отмена прерывает весь батч общим сигналом.
- **Хранилище:** потеря сообщений исключена разнесением фаз — все перезаписи сессии (тулы вида
  `todo_write`) happen в фазе B под per-session локом с свежей загрузкой, все точечные дозаписи
  (`appendMessage`) — в фазе C; фазы не пересекаются. Правки слоя хранения не потребовались.
- **Подтверждения прав:** несколько `ask` одного шага висят **одновременно**
  (`PermissionApprovalManager.prepareWaiters`/`publishWaiters`); отказ по любому гасит остальные
  ожидания той же сессии (каскад, `_cascadeDeny`) — ход не ждёт ответов на вопросы, на которые
  пользователь уже отказал. Каскад живёт в менеджере, не в производителях ответа; серверный отказ
  (ответ с `reason`) каскада **не** запускает. Одноразовость реестра (ADR-106 Ф3) сохранена:
  каскадное подтверждение списывается (`ApprovalRegistry.consume`), поздний ответ на него — отказ
  (`already_consumed`).
- **Переоценка после гранта:** «Разрешить в сессии» (`once: false`) пересобирает `permissionEvaluator`,
  покрытые новым правилом ожидания одобряются без нового вопроса. Переоценка идёт с **тем же**
  контекстом Authority, что и исходная проверка: иначе guard пересчитал бы потолок хода без роли
  участника (ADR-106 Ф4) и оси агента — и вызов, который слой требует подтвердить, одобрялся бы
  грантом соседа без вопроса пользователю.
- **Перепись мест публикации `permission.replied`** — `packages/backend/src/app/approval-ws.test.ts`:
  ответы пользователя (обязаны проходить через `ApprovalRegistry.claim`) и серверные публикации
  (каскад/авто-одобрение — перечислены отдельно) учтены раздельно; новый путь публикации роняет тест.

## Границы прав сессии: id в теле, security-поля, наследование (инварианты 32–35)

Правила появились после security-аудита дельты `v0.13.10..master` (F-P1…F-P5); подробно — ADR-029
(раздел «Обновлено 2026-11-25»).

- **`parentId` — проверка на границе (`ensureParentAccess` в `server/routes/sessions.ts`).**
  `POST /sessions` с `parentId`: родитель существует (`400 VALIDATION_ERROR`) и доступен **на запись**
  (`403 FORBIDDEN`), потому что ребёнок наследует его правила (живое наследование) и **пишет в него**
  гранты (`orchestrator`). Вид доступа — `write`, не `read`. `remote:` — проверяет удалённая сторона.
  Матрица — `packages/backend/src/routes/session-idor-matrix.test.ts` (секция «идентификатор в теле»).
- **`projectId` — проверка права редактирования (тот же шов).** `POST /sessions {projectId}` и перенос
  `PATCH /sessions/:id {projectId}` требуют `canEditProjectContent` (OWNER/EDITOR проекта) или
  сквозного доступа: ходы сессии пишут в `project.workspace`, а не только читают его. `VIEWER`
  получает `403`; несуществующий проект — `400 PROJECT_NOT_FOUND`; «эхо» текущего `projectId`
  в теле переносом не считается.
- **`source_session_id` — доступ на чтение (`ensureSourceSessionAccess`).**
  `POST /:id/messages/merge` и `POST /:id/references` читают источник по id из тела: без проверки
  любой знающий id копировал бы чужие сообщения в свою сессию. Нет источника — `404`, нет доступа —
  `403`; `remote:` — проверяет удалённая сторона.
- **Security-поля — отдельная привилегия (`server/session-security-fields-guard.ts`).**
  `settings.permission`/`mcpToolSettings`/`executorProfile`/`browserProfile` меняет только владелец
  сессии (или сессия без владельца) и `ADMIN`/`LEAD`; проектное редактирование их не даёт. Блокируется
  **фактическое изменение** значения (UI присылает `settings` снимком — «эхо» не 403). Список —
  `SESSION_SECURITY_SETTINGS_FIELDS` в одном месте.
- **Журнал решений полон и атрибутирован (`engine/permission/permission-audit.ts`).** Выдача и снятие
  сессионного `allow` через `PATCH` — записи `allow`/`revoke` с актором-**запросившим**; значение
  `command` маскируется (`engine/permission/audit-redact.ts`).
- **Удаление родителя не ослабляет политику (`sessions/parent-policy.ts`).** Перед удалением
  эффективные правила сессии (без `fallback` инстанса) материализуются в детей (приоритет — у
  собственных правил ребёнка), каждому изменённому ребёнку — `session.updated` и журнал `update`
  (`after.reason:'parent_deleted'`). Вход — хук `SessionManager` `onSessionDeleting` (сам менеджер
  модуль не импортирует — цикл импортов исключён, связка в `server/app/deps.ts`).
