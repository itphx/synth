# Инварианты @itphx/synth-core (полный список)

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
  провайдера). Новые умолчания `project.llm.defaultReasoningLevel`/`defaultMode`
  применяются только к **новым явно создаваемым пользователем** сессиям
  (`RequestSessionService.request`, без `parentId` и не `subagent`/`fork`); дочерние
  сессии саб-агента, форки и материализация событий (`_materialize` — ephemeral/bind)
  их не получают. Приоритет `reasoningLevel`: явный непустой `settings.reasoningLevel`
  → `defaultReasoningLevel` (дефолта инстанса нет); `mode` → `defaultMode`, иначе
  `'act'` в сериализации. Мусор в хранилище игнорируется (`normalizeProjectLlm`),
  `null` в `PUT`/`PATCH` снимает дефолт. Гейты: `models/project-llm.test.ts`,
  `server/routes/projects.llm.test.ts`, `server/routes/sessions.project-llm.test.ts`,
  `server/routes/agents.project-llm.test.ts`, `server/routes/models.project-llm.test.ts`,
  `engine/events/request-session-project-defaults.test.ts`, `process-setup.test.ts`.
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
  sampling делили бы один экземпляр.
  **Эффективная пара агента сохраняется в настройках сессии** (политика —
  `engine/agents/agent-model-policy.ts`, чистые функции): `settings.provider`/
  `settings.model` получают пару агента (при отказе резолва — объявленные
  половины как есть), маркер источника — `settings.modelSource = 'agent'`,
  прежняя пользовательская пара — `settings.modelBeforeAgent` (если
  `modelSource !== 'agent'`; при повторной фиксации сохраняется исходная
  пользовательская). `settings.modelGroup` **не очищается** (пара агента сильнее
  группы, но выбор группы остаётся). Переключение на агента **без** фиксированной
  модели возвращает прежнюю пользовательскую пару (`modelSource = 'user'`,
  `modelBeforeAgent` удаляется); устаревший `modelBeforeAgent` при
  `modelSource !== 'agent'` удаляется. Благодаря этому статистика/контекстное
  окно, оптимизатор, context-fit, ручная компактизация и UI композера видят ту же
  модель, что и ход. Запись — точечной мутацией метаданных (`mutateMeta`,
  `touchUpdatedAt: false`; при смене пары кэш `contextTokens`/`contextWindow`
  сбрасывается), ошибка записи логируется `warning` и ход не ломает. Политика
  применяется на границе хода (`process-setup`, до возврата отказа по паре — чтобы
  объявленные половины сохранялись и при неразрешимой паре), при создании сессии
  (`POST /sessions`) и при `PATCH /sessions/:id` (server-managed поля
  `modelSource`/`modelBeforeAgent` из тела игнорируются; при фиксированном агенте
  входящие `provider`/`model` игнорируются, его пара всегда побеждает). Изменение
  определения агента в админке отражается в DTO `agent_model` сразу, а настройки
  сессии обновляются на следующем ходе (и при `PATCH` настроек). `@agent`-упоминание
  другой роли (`message.agentRole`) настройки сессии **не меняет** — пара живёт
  только в overrides хода; при этом приём сообщения (`POST /sessions/:id/prompt`)
  проверяет пару **эффективного** агента (упомянутого `body.agent` или агента
  сессии) и пишет её в `message.provider`/`message.model`.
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
  Приём сообщения (`POST /sessions/:id/prompt`) при фиксированной паре агента
  проверяет **только её** (`llmAvailability.resolvePair` — тот же
  `resolveAgentModelPair`): `400 MODEL_NOT_IN_CATALOG` / `PROVIDER_DISABLED` /
  `MODEL_DISABLED` до постановки в очередь — иначе ход упал бы на выключенной
  модели агента, пока пара сессии в порядке. Пара сессии/тела при этом не
  проверяется (в ходе не участвует), ACL — по паре агента, `modelGroup` не
  проверяется (пара агента сильнее группы), `checkContextFit` считает окно по
  модели хода. Без фиксированной пары — прежняя проверка пары сессии/тела и ACL.
  Запись агента (`POST /agents`) хранит пару **обеими половинами**
  (`providerDefaultModel`): `provider` без модели достраивается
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
