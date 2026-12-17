# Схемы и типы

`src/types/index.ts` + `src/schemas/index.ts` — единые контракты сущностей; схемы `projectCreate/Update`, `sessionCreate/Update`.
- `src/types/file-kind.ts` (browser-safe: только типы, константы и чистые функции, без `node:*`;
  re-export из `types`): `FileKind` (`text`/`markdown`/`html`/`code`/`image`/`video`/`audio`/`pdf`/`binary`),
  `fileKind(path)`/`fileMime(path)` — классификация и MIME по расширению (регистронезависимо;
  неизвестное/без расширения → `binary`/`application/octet-stream`) и allow-list
  `INLINE_PREVIEW_KINDS = ['image','video','audio','pdf']`. Единый контракт UI и ядра: сервер
  (`GET /api/v2/fs/raw`) по нему выбирает `inline` vs `attachment` — HTML/код/текст **никогда** не
  `inline` (XSS); отдельный kind `html` (`.html`/`.htm`) нужен UI, чтобы рендерить документ в
  sandbox-iframe, а не показывать исходником. Лимиты предпросмотра — `DEFAULT_MAX_PREVIEW_BYTES` (100 МиБ),
  `MIN_PREVIEW_BYTES`/`MAX_PREVIEW_BYTES_LIMIT`.
- ADR-126: `src/skills/frontmatter.ts` — толерантный `parseFrontmatter`/`stringifyFrontmatter` формата `SKILL.md` (js-yaml; невалидный YAML → `issues`, не throw; неизвестные ключи сохраняются в `SkillMeta.extra`); типы скиллов — `src/types/skills.ts` (`SkillScope`/`SkillLevel`/`SkillInvocation`/`SkillMeta`/`SkillSummary`/`SkillDetail`/`SkillDiagnostic`, `requires_capabilities`/`requires_toolsets`).
- `EventType` включает `fs.changed` (мутирующий тул ядра изменил workspace) и `session.moved` (перенос сессии между проектами); потребители — `transportStore` UI (ADR-024).
- ADR-154 Ф2: `EventType` включает `user_settings.updated` — **персональное** событие (per-user настройки UI:
  закреплённые сессии, избранные проекты, режим сортировки дерева). Публикуется в личный канал (`channel = userId`),
  а не в канал сессии/инстансный; подписка на свой канал — у клиента (managed `EventHub`, standalone `/ws/events`).
  Payload — snake_case (`{user_id, settings: {pinned_sessions, favorite_projects, tree_sort_mode}}`). ADR-101: типы событий движка пайплайнов — `pipeline.run.started`/`node_started`/`node_finished`/`awaiting_human`/`finished`/`failed` и `pipeline.completed` (выход `gateway`) в `types/bus-events.ts`; это **инстансные** события (прогон — не сессия) — публикуются в инстансный канал шины, новых транспортных каналов нет.
- ADR-101: **движок пайплайнов** — `src/types/pipeline-engine.ts` (re-export из `src/types/index.ts`): `PipelineMode` (`plan`/`act`/`yolo`, `PIPELINE_MODES`), `PipelineNodeKind` (`agent`/`script`/`tool`/`human`), `PipelineExitKind` (`session`/`file`/`gateway`/`none`), `PipelineConditionOp` (`eq`/`ne`/`in`/`exists`/`gt`/`lt`), `PipelineCondition`, `PipelineTransition`, `PipelineNode`, `PipelineExit`, `PipelineSpec` (`id`/`name`/`version`/`status`/`mode`/`projectId?`/`io?`/`vars?`/`nodes`/`exits`), `PipelineRunTrigger` (`kind` = `user|gateway|schedule|tool|webhook|manual`, `source?`/`type?`/`payload?`/`dedupKey?`), `StepResult`, `PipelineRunStatus`, `PipelineRun`, `PipelineRunEventType`/`PipelineRunEvent` и `validatePipelineSpec(spec)` — валидатор графа (проблемы **строками**, без throw). Zod — `pipelineModeSchema`/`pipelineNodeKindSchema`/`pipelineExitKindSchema`/`pipelineConditionOpSchema`/`jsonSchemaLikeSchema`/`pipelineConditionSchema`/`pipelineSpecEdgeSchema`/`pipelineSpecNodeSchema`/`pipelineExitSchema`/`pipelineSpecSchema`/`pipelineRunTriggerSchema`/`pipelineStepResultSchema`/`pipelineRunStatusSchema`/`pipelineRunSchema`/`pipelineRunEventTypeSchema`/`pipelineRunEventSchema`. Имя `PipelineTrigger` занято legacy-контрактом ADR-100 (`types/pipeline.ts`) — не путать.
- ADR-101: **i18n-ключи движка пайплайнов** — `src/i18n/index.ts`: `ENGINE_MESSAGE_KEYS` дополнены префиксом `pipeline.*` (`not_found`, `not_published`, `invalid_spec`, `loop_limit`, `cancelled`, `executor_missing`, `gate_rejected`, `gate_timeout`, `step_failed`, `step_timeout`, `run_not_found`, `invalid_state`, `tool_not_found`, `tool_failed`, `script_failed`, `script_no_command`, `permission_denied`, `agent_unavailable`, `provider_not_found`, `llm_failed`, `llm_unrecoverable`) с параметрами в `ENGINE_MESSAGE_PARAMS` (ADR-041: строки движка — только через ключи `shared/i18n`).
- ADR-030/ADR-089: хуки — `HookName`/`HookMode`/`HookResult`/`HookContextMap` (`types/hooks.ts`), плюс
  `MessageReceivedKind` (`user`/`scheduler`/`external`) и контексты `message_received`/`schedule_fired`
  без текста сообщения/задания (ADR-090 Ф0); события — `SynthEvent`/`EventBinding`/`RouteDecision`/`SessionRequest`/`EventMode`/`EventDeliveryMode` и правила `EventRouteRule`/`EventRouteTarget`/`EventRouteMatch` (`types/events.ts`); Zod `synthEventSchema`, `eventBindingSchema`, `sessionRequestSchema`, `eventIngestSchema`, `eventBindingInputSchema`, `eventRouteRuleSchema`/`eventRouteRuleInputSchema`/`eventRouteRuleUpsertSchema`/`eventRouteTargetSchema`/`eventRouteMatchSchema`. Поля `Session.expiresAt`/`archivedAt` — ephemeral TTL/архив (ADR-089).
- ADR-089/ADR-052: API-ключи привязок — типы `EventBindingApiKey` (поля `label` (обязательная, уникальная глобально по инстансу)/`description?`/`rateLimitPerMinute?`/`createdBy`/`prefix`/`lastUsedAt?`, `expiresAt?`/`revokedAt?`) и `EventBindingApiKeyCreated` (+ `key` — plaintext единожды), `EventKeyCredential` (в core); Zod `eventBindingApiKeySchema`/`eventBindingApiKeyCreateSchema` (`{label, description?, expiresAt?, rateLimitPerMinute?}`)/`eventBindingApiKeyUpdateSchema` (`null` — сброс поля)/`eventBindingApiKeyCreatedSchema` и `eventKeyIngestSchema` (`eventIngestSchema.partial({ source: true })` — приём по ключу).
- ADR-052 (этап I): **service-key** — тип `ServiceApiKey` (`id` `svk_<uuid>`/`label`/`description?`/`roles: GlobalRole[]`/`scopes: string[]`/`allowedProjects?: string[]`/`rateLimitPerMinute?`/`expiresAt?`/`revokedAt?`/`createdBy`/`createdAt`/`lastUsedAt?`/`prefix`) и `ServiceApiKeyCreated` (+ `key` — plaintext единожды) (`types/service-keys.ts`, re-export из `types`); входные `CreateServiceApiKeyInput`/`UpdateServiceApiKeyPatch` (`null` — сброс поля). Реестры/матчер: `SERVICE_SCOPES` (точечные scope'ы, включая зонтичный `automation:install` — установщик пакетов расширений: агенты и их ролевые промпты, пайплайны, порождаемые пакетом правила маршрутизации и расписания), `SERVICE_SCOPE_FAMILIES` (wildcard-семейства, глобального `*` нет; `automation` в семейства **не** входит), `isKnownScope`/`hasServiceScope`, `SERVICE_SCOPE_SETS` (наборы «достаточно любого из»: `routesWrite`/`schedulesWrite`/`timersRead`/`timersWrite`/`agentsWrite`) и матчер `hasAnyServiceScope`. Zod — `serviceApiKeySchema`/`serviceApiKeyCreateSchema`/`serviceApiKeyUpdateSchema`/`serviceApiKeyCreatedSchema` (валидация scope/role).
- ADR-105 (Ф0): **внешние доступы** (OAuth-креды к коннекторам) — тип `ExternalCredential` (`id`/`provider`/`connectorId?`/`clientId`/`scopes`/`owner {kind: user|instance|local, id}`/`projectId?`/`secretEnc`/`refreshEnc?`/`status: active|expired|revoked|error`/`expiresAt?`/`revokedAt?`/`createdBy`/`createdAt`/`lastUsedAt?`/`scopesGranted?`) и **метаданные без секрета** `ExternalCredentialMeta` (те же поля + `secretMask` + `hasRefreshToken`), входные `CreateExternalCredentialInput`/`UpdateExternalCredentialTokensInput`, фильтр `ExternalCredentialFilter` (`types/external-credentials.ts`, re-export из `types`); маппер `toExternalCredentialMeta` и маска `maskExternalSecret` (необратимая сводка шифротекста — значение токена наружу не отдаётся). Zod — `externalCredentialSchema`/`externalCredentialMetaSchema`/`externalCredentialOwnerSchema`/`externalCredentialStatusSchema`/`createExternalCredentialInputSchema`/`updateExternalCredentialTokensSchema`. Ссылка коннектора на доступ — `mcpServerAuthSchema` (`{kind:'credential', credentialId}`) в `mcpServerConfigSchema` (`config/types.ts`) — аддитивно, старые записи без `auth` валидны.
- ADR-052 (этап II): **webhooks** — типы `WebhookSubscription` (`id` `whk_<uuid>`/`label` (уникальна)/`description?`/`url`/`events: string[]`/`enabled`/`secretPrefix`/`createdBy`/`createdAt`/`lastDeliveryAt?`/`lastStatus?`/`disabledAt?`) и `WebhookSubscriptionCreated` (+ `secret` — plaintext единожды), `WebhookDelivery` (`whd_<uuid>`/`subscriptionId`/`eventType`/`status`/`attempts`/`responseStatus?`/`error?`/`createdAt`/`completedAt?`), входные `CreateWebhookSubscriptionInput`/`UpdateWebhookSubscriptionPatch` (`types/webhooks.ts`, re-export из `types`); матчер `matchWebhookEvent(patterns, type)` (exact/`prefix.*`, пусто — `DEFAULT_WEBHOOK_EVENT_PATTERNS`), валидатор `isWebhookEventPattern`, префикс `WEBHOOK_SECRET_PREFIX` (`whsec_`). Zod — `webhookSubscriptionSchema`/`webhookSubscriptionCreateSchema`/`webhookSubscriptionUpdateSchema`/`webhookSubscriptionCreatedSchema`/`webhookDeliverySchema`/`webhookEventPatternSchema`/`webhookUrlSchema`.
- ADR-051/ADR-100: **пайплайны** — типы `PipelineStepKind` (`agent`/`loop`), `EventMatch` (сужение
  `eventRouteMatchSchema` до `source`/`type` — триггер шага), `PipelineArtifact` (`kind`/`id?`/`from?`),
  `PipelineStep` (`id`/`kind`/`title?`/`agent?`/`skill?`/`prompt?`/`waitsFor?`/`artifact?`/`timeoutSec?`;
  первый шаг с `waitsFor` — триггер пайплайна, последующие — гейты/HITL), `PipelineErrorPolicy`
  (`fail`/`retry`/`rollback`), `PipelineDefinition` (декларация автомата), `PipelineInstanceStatus`,
  `PipelineStepStatus`, `PipelineStepState`, `PipelineTrigger` и `PipelineInstance` (прогон автомата:
  `pipelineId`/`status`/`trigger?`/`steps`/`currentStep?`/`attempts`) (`types/pipeline.ts`, re-export из
  `types`); Zod — `pipelineStepKindSchema`/`eventMatchSchema`/`pipelineArtifactSchema`/`pipelineStepSchema`/
  `pipelineErrorPolicySchema`/`pipelineDefinitionSchema`/`pipelineInstanceStatusSchema`/`pipelineStepStatusSchema`/
  `pipelineStepStateSchema`/`pipelineTriggerSchema`/`pipelineInstanceSchema`. Ссылка на шаг пайплайна в
  цели правила маршрутизации — `PipelineRef` (`types/events.ts`) + `pipelineRefSchema` (`schemas`).
- ADR-086 §5 / ADR-090: **манифест пакета расширения** (`synth.pack`) — `PackKind`
  (`plugin`/`gateway`/`addon`/`pack`/`storage`), `PackType` (тип контент-пака: `skills`/`agents`/`mcp`/
  `themes`/`i18n`/`providers`/`prompts`/`automation`/`policies`/`memory`/`ui`), `PackMcpProvide`/
  `PackSkillProvide`/`PackAgentProvide`/`PackPipelineProvide` и сводный `PackProvides` (что расширение
  регистрирует: MCP-серверы, скиллы, агенты, пайплайны), `PackManifest`
  (`name`/`version`/`kind`/`host?`/`contracts?`/`description`/`provides`/`packType?`; `packType` обязателен
  для `kind: 'pack'` и запрещён у остальных), матчер `isPackHostRange` и нормализация
  `normalizePackProvides`/`validatePackManifest` (`types/pack.ts`, re-export из `types`); Zod —
  `packKindSchema`/`packTypeSchema`/`packNameSchema`/`packVersionSchema`/`packHostSchema`/
  `packMcpProvideSchema`/`packSkillProvideSchema`/`packAgentProvideSchema`/`packPipelineProvideSchema`/
  `packProvidesSchema`/`packManifestSchema`. Модули browser-safe (`zod` + локальные типы).
- ADR-090: **вклады плагина в манифесте** — `provides.tools[]` (`packToolsProvideSchema`:
  непустые имена, без дублей), `provides.promptBlocks[]` (`packPromptBlockProvideSchema`:
  `{key, tier, order, title?, provenance?}`, `.strict()`; тир **только** `context`/`volatile` —
  `stable` запрещён, граница prompt-cache ADR-070), `provides.llmFilters[]`
  (`packLlmFilterProvideSchema`: `{id, phase, failMode?, timeoutMs?}`, `.strict()`, фазы
  `pre_request`/`post_response`/`embedding`), плюс поля манифеста `mode` (`PACK_PLUGIN_MODES`:
  `inline`/`remote`/`both`, только `kind: 'plugin'`), `permissions` (`packPermissionsSchema`:
  `network`/`secrets`/`tools`/`hooks` — заявление, не разрешение) и `trust` (`packTrustSchema`:
  `{level?, source?}`, заявленный уровень — верхняя граница, выше записи каталога не поднимает).
  `validatePackManifest` — правила 12–14 (вклады плагина по явным схемам; `mode` только у плагина;
  `trust.level` плагина не выше `trusted`). Сверка «объявлено ↔ зарегистрировано» — `diffPackProvides`.
- ADR-090 (Ф3а): **контракт провайдера блока системного промпта** —
  `types/prompt-blocks.ts` (browser-safe: только типы и чистые функции; реэкспорт из `types`):
  `PromptBlockProvider` (`key`/`tier`/`order`/`title?`/`load(ctx)`), узкий DTO-контекст
  `PromptBlockContext` (`sessionId`/`agentRole`/`language`/`projectId?`/`mode`/`query?`/`turnId?`/
  `timestamp?` — история сессии наружу не отдаётся) и `PromptBlockContent` (`content`/`provenance?`/
  `status?`/`meta?` — служебные метаданные провайдера, в текст промпта не идут); тир провайдера ограничен `context`/`volatile` **на уровне типа**
  (`PROMPT_BLOCK_PROVIDER_TIERS`) — `stable` запрещён (граница prompt-cache, ADR-070 §2.1);
  единый источник истины для бюджета символов блока — `DEFAULT_PROMPT_BLOCK_MAX_CHARS = 4000`
  (совпадает с `plugins.promptBlockMaxChars` в конфиге) и префикс ключа плагинного блока
  `PLUGIN_PROMPT_BLOCK_KEY_PREFIX = 'plugin.'` + хелпер `isPluginPromptBlockKey`.
- ADR-090 (Ф3б): **контракт фильтра LLM-вызовов** — `types/llm-filters.ts`
  (browser-safe: только типы и чистые функции; реэкспорт из `types`): `LlmCallFilter`
  (`id`/`phase`/`failMode?`/`timeoutMs?`/`inspect(input)`), узкий DTO `LlmFilterInput`
  (`phase`/`provider`/`model`/`sessionId?` + поля по фазе: `messages`/`systemPrompt`/`tools`,
  `content`/`usage`, `texts`), `LlmFilterMessage` (роль + текст + `toolCalls?` — **не** `LLMMessage`
  из core: служебные поля ядра (`branchId`/`pinned`/`usage`) наружу не отдаются) и `LlmFilterVerdict`
  (`allow`/`deny`/`redact` + `reason`/`code`/`redactedContent?`/`redactedTexts?`); перечни
  `LLM_FILTER_PHASES` (`pre_request`/`post_response`/`embedding`), `LLM_FILTER_FAIL_MODES`
  (`open`/`closed`), `LLM_FILTER_VERDICTS` + предикаты; `phaseCanBlock(phase)` — блокировать может
  только `pre_request`/`embedding` (`post_response` — наблюдение, ADR-036); единый источник истины
  бюджета времени — `DEFAULT_LLM_FILTER_TIMEOUT_MS = 1000` (совпадает с `plugins.llmFilterTimeoutMs`).
- ADR-090 (Ф3в): **namespace инструментов плагина** — `types/plugin-tools.ts`
  (browser-safe: только константы и чистые функции; реэкспорт из `types`):
  `PLUGIN_TOOL_NAME_PREFIX = 'plugin'`, `pluginToolNamespace(name)` (slug имени плагина),
  `pluginToolFullName(plugin, tool)` → `plugin_<ns>_<tool>`, `pluginToolLocalName(full, plugin)`
  (чужой префикс → `undefined`), `PLUGIN_TOOL_LOCAL_NAME_REGEX` и
  `isValidPluginToolLocalName` (локальное имя с префиксом `plugin_` запрещено — иначе сверка
  `provides` неоднозначна). В `types/tools.ts` — `ToolSource` расширен до
  `'builtin' | 'mcp' | 'plugin'`, в `ToolDefinition` — необязательный `pluginName?` (владелец
  плагинного тула); в манифесте (`provides.tools[]`) объявляется **локальное** имя, в реестре
  живёт полное (сверка `diffPackProvides` — по локальным).
- ADR-090 (Ф4б-1, точка `tools` — Ф4б-3): **wire-протокол плагина** —
  `types/plugin-protocol.ts`
  (browser-safe: только типы, константы и чистые функции; реэкспорт из `types`; отдельный
  пакет не создаётся): `PLUGIN_PROTOCOL_VERSION = 1`, `PLUGIN_PROTOCOL_PATHS`
  (`/invoke`/`/capabilities`/`/health`), `PLUGIN_PROTOCOL_POINTS`
  (`promptBlocks`/`llmFilters`/`tools`), DTO `PluginCapabilities`
  (`protocol`/`name`/`version`/`points`), `PluginInvokeRequest` (`protocol`/`point`/`id`/`input`),
  `PluginInvokeResponse` (`{ok:true,output}` | `{ok:false,error}`), `PluginProtocolError`; перечень
  `PLUGIN_PROTOCOL_ERROR_REASONS` (`invalid_request`/`unknown_point`/`unknown_id`/
  `unauthorized`/`timeout`/`internal_error`/`protocol_mismatch`) и `PLUGIN_PROTOCOL_ERROR_STATUS`
  (как в исполнителе: 400/401/404/500), предикаты `isPluginProtocolErrorReason`/
  `isPluginProtocolPoint`, проверка ответа `/capabilities` — `checkPluginCapabilities`
  (версия протокола + имя/версия плагина + валидация точек: тир `stable` запрещён, фазы
  фильтров из `LLM_FILTER_PHASES`, дубли ключей/id — отказ) и
  `PLUGIN_PROTOCOL_MAX_PROMPT_BLOCK_CHARS = 64 КиБ` (предел содержимого блока на проводе) +
  `isPluginPromptBlockStatus`.
- ADR-090 (Ф4б-3): **инструмент в протоколе** — `PluginCapabilitiesTool`
  (`name` — локальное, без namespace; `description`; `parameters?` — JSON-Schema для модели;
  **обязательные** `capabilities: ToolCapability[]` — иначе тул невидим permission-слою и
  admin-отключению) и `PluginCapabilities.points.tools?`. Валидация в `checkPluginCapabilities`:
  непустые `name`/`description`, `parameters` — объект, `capabilities` непусты и из рантайм-набора
  `ToolCapability` (`types/tools.ts`), дубли локальных имён → `invalid_request`. Вызов —
  `POST /invoke` `{point:'tools', id:'<локальное имя>', input:{parameters, context:{sessionId,
  messageId, workingDir}}}`, ответ `{content: string, isError?: boolean}` (как у MCP-инструментов).
  Namespace `plugin_<ns>_<tool>` составляет **хост** (`types/plugin-tools.ts`), по проводу идёт
  локальное имя — то же, что в `provides.tools[]`.
- ADR-090: **семвер и доверие** — `types/semver.ts`: `SEMVER_RANGE_REGEX`, `isSemverRange`,
  `parseSemver`, `satisfiesSemverRange` (операторы `^`/`~`/`>=`/`<=`/`>`/`<`/`=`, wildcard `x`/`*`,
  конъюнкция пробелом; `||` не поддерживается — fail-closed); `PACK_HOST_RANGE_REGEX` ссылается на
  `SEMVER_RANGE_REGEX`, `contracts` манифеста валидируются тем же матчером; гейт
  `checkExtensionCompatibility` (порядок «контракт → host», вердикты `contract_mismatch`/`host_mismatch`,
  `exactHostExceptions`). `types/trust.ts`: `CATALOG_TRUST_LEVELS`/`catalogTrustLevelSchema`/
  `trustLevelRank` — единый перечень уровней (`builtin`/`verified`/`trusted`/`community`), общий для
  каталога (`types/catalog.ts` реэкспортирует) и манифеста (модуль выделен из-за цикла
  `catalog → pack`).
- PROP-068 §4.4 / ADR-090 (долги Д2): **ступень отката в lock** — `types/plugin-lock.ts`:
  `PluginLockPrevious` (`version`/`content_hash`/`entry?`/`installed_at`) и
  `PluginLockEntry.previous?` — **одна** ступень (откат обратим, «на две версии назад» = два
  `rollback`); при обновлении прежняя запись переезжает в `previous`, при откате — swap.
- ADR-090 (Ф5в): ключи секции `plugins` в конфиге — `deployDir` (каталог
  образных бандлов, дефолт `''`), `deployTrust` (доверие образных бандлов, дефолт **`trusted`** —
  образ доверен как образ; ниже `trustFloor` → `plugin.trust_below_floor`), `managedReadonly`
  (management-плагин нельзя снять через API/CLI, дефолт `true`); env-оверрайды
  `SYNTH_PLUGINS_DEPLOY_DIR`/`SYNTH_PLUGINS_DEPLOY_TRUST`/`SYNTH_PLUGINS_MANAGED_READONLY`.
  Новый код отказа `plugin.managed_readonly` (**28** кодов на тот момент; Ф7 добавил
  `plugin.hybrid_not_allowed` — **29**; п. 9 ADR-090 добавил `plugin.approval_expired` и
  `plugin.approval_stale` — **31**).
- ADR-090: **журнал аудита плагинов** — `types/plugin-audit.ts` (re-export из `types`):
  `PluginAuditEntry` (`id` `pa_<uuid>`/`ts`/`actor`/`scope: 'plugin'`/`action`/`plugin`/`version`/
  `trustLevel?`/`scanVerdict?`/`scanFindings?`/`scanPerformed?`/`contentHash?`/`mode?`/`outcome`/
  `reason?`/`source?`) — запись журнала **читается** через порт `PluginAuditRepository.list()`
  (хвост, фильтр по `plugin`/`action`/`outcome`, `limit`) и отдаётся как `GET /api/v2/plugins/audit`
  (`{entries: [...]}`; тип ответа в UI объявлен локально — `lib/api/plugins.ts`), и перечни `PLUGIN_AUDIT_ACTIONS` (`install`/`activate`/`deactivate`/`uninstall`/
  `scan`/`filter` — `filter` добавлено Ф3б: события решений фильтров LLM-вызовов, `install`/`uninstall` —
  Ф5а: установка и снятие плагина `PluginInstaller`, `token` — Ф7: выдача server-scoped токена плагину),
  `PLUGIN_AUDIT_OUTCOMES` (`ok`/`rejected`), `PLUGIN_SCAN_VERDICTS` (`safe`/`caution`/`dangerous`),
  `PLUGIN_AUDIT_REASONS` — **закрытый** список **31** кода отказа (по одному на гейт пайплайна
  активации; Д1 добавил `plugin.source_unavailable` — источник установки недоступен или не прошёл
  проверку целостности: локальный путь/архив, npm без SRI или с несовпадением, URL без pin/с
  несовпадением sha256; Ф2 добавил `plugin.scan_rejected` и `plugin.approval_required`, Ф3а —
  `plugin.scan_disabled_with_execution` (fail-closed: `plugins.scan='disabled'` вместе с
  `plugins.executionEnabled=true`), Ф3б — `plugin.provides_mismatch` (расхождение объявленных
  `provides.promptBlocks[]`/`provides.llmFilters[]` с фактическими регистрациями) и три
  канонических кода фильтров `plugin_filter.denied`/`.deny_downgraded`/`.unavailable`, Ф4а —
  `plugin.module_invalid` (модуль загружен, но не выполнил контракт `PluginModule` — нет `apply`), Ф7 — `plugin.hybrid_not_allowed` (серверная allow-list гибрида запрещает активацию),
  ADR-090 п. 9 — `plugin.approval_expired` (подтверждение установки истекло: срок 24 ч) и
  `plugin.approval_stale` (бандл в карантине изменён после выдачи подтверждения);
  неканонические коды хоста (`allowed`/`timeout`/`error`/`redact_unsupported`/`buffering_required`/
  `redact_invalid`) живут **только** в аудите gateway, в журнал плагинов не попадают; источник
  истины — `PluginHost`, `packages/core/src/engine/plugins/plugin-host.ts`). Журнал **отдельный**:
  `SECURITY_AUDIT_SCOPES` (семантика «изменение политики») не расширяется; секреты в журнал не
  пишутся (инвариант 13).
- PROP-068 §4.2–§4.4 / ADR-090: **контракты сканера и lock-файла плагинов** —
  `types/plugin-scan.ts` (browser-safe: только типы и чистые функции, без `zod` — модуль используется
  и в UI, и в ядре): `PLUGIN_SCAN_CATEGORIES` (6 базовых + `invisible_unicode`), `PLUGIN_SCAN_SEVERITIES`
  (`info`/`low`/`medium`/`high`/`critical`), `PluginScanFinding` (`category`/`severity`/`file`/`line`/
  `description`), границы `severity → verdict` (`PLUGIN_SCAN_SEVERITY_VERDICTS`, `severityToVerdict`,
  `verdictFromFindings` — вердикт = **максимум** severity), квоты (`PLUGIN_SCAN_QUOTAS` —
  50 файлов / 1024 КиБ суммарно / 256 КиБ на файл; `PluginScanQuotas`/`DEFAULT_PLUGIN_SCAN_QUOTAS`) и
  `PLUGIN_SCAN_QUOTA_SEVERITIES` (**какой severity даёт нарушение квоты**: `fileCount`/`totalSize` →
  `medium`, `singleFile` → `high`), матрица install-policy **одной функцией**
  `installPolicyDecision({trust, verdict, kind})` (`INSTALL_POLICY_ACTIONS`, `INSTALL_POLICY_TRUST_LEVELS`,
  `InstallPolicyKind` = `content`|`plugin`; ячейка `kind: 'plugin'`: `safe→allow`, `caution→ask`,
  `dangerous→block`), **версия правил сканера** `PLUGIN_SCAN_RULES_VERSION` (входит в **ключ кэша
  сканов**: при изменении правил старый вердикт из кэша не переиспользуется — идёт пересчёт; любое
  изменение правил сканера **поднимает версию**); `types/plugin-lock.ts` — `PluginLockEntry` (snake_case: `name`, `version`,
  `source`, `identifier?`, `trust_level`, `scan_verdict`, `content_hash`, `ref?`, `entry?`,
  `installed_at`, `updated_at`) и `PluginLockFile` (формат `plugins.lock.json`); `types/plugin-runtime.ts` —
  `PluginRuntimeOverride`/`PluginSettingsFile`/`PLUGIN_SETTINGS_FILE_VERSION` (формат `plugins.json`).
  **Канон значений** (границы `severity → verdict`, квоты, матрица install-policy) — PROP-068 §4.2–§4.3;
  при изменении — правка обоих документов.
- ADR-084: типы decision-моделей — `DecisionQuestion`/`DecisionAnswer` (варианты `noul`/`choice`/`score`),
  `DecisionRequest`/`DecisionResponse`/`DecisionUsage` и медиа-контракт `DecisionMediaInput`
  (`images?`/`videos?`, задел PROP-085) (`types/decision.ts`); Zod
  `decisionQuestionSchema`/`decisionAnswerSchema`/`decisionRequestSchema`/`decisionResponseSchema`;
  per-session флаг `SessionSettings.decisionFirst` (ADR-035).
- ADR-102: типы аналитики — `AnalyticsFamily`/`AnalyticsDimension`/`AnalyticsRollupBucket`/
  `AnalyticsRollupQuery`/`AnalyticsRollupRow`/`AnalyticsReport`/`AnalyticsReportRow`/
  `AnalyticsSummary`/`AnalyticsExportFormat` и реестры `ANALYTICS_FAMILIES`,
  `ANALYTICS_DIMENSIONS`, `ANALYTICS_MEASURES_BY_FAMILY`, `ANALYTICS_DERIVED_MEASURES`
  (`types/analytics.ts`); Zod — `analyticsFamilySchema`/`analyticsDimensionSchema`/
  `analyticsDaySchema`/`analyticsRollupBucketSchema`/`analyticsRollupQuerySchema`/
  `analyticsReportRowSchema`/`analyticsReportSchema`/`analyticsSummarySchema`/
  `analyticsExportFormatSchema`.
- ADR-112 (этап 1 roadmap 0.13 — блок 1.3): **вопрос пользователю** — `types/question.ts`:
  `QuestionStatus` (`pending`/`answered`/`cancelled`), `QUESTION_TERMINAL_STATUSES`,
  `QuestionOption`/`QuestionItem`/`QuestionRecord` (запись `qst_<uuid>`; `answers[i]` —
  выбранные значения вариантов для `questions[i]`), входные `QuestionAnswerInput`/
  `QuestionCancelInput`; Zod — `questionStatusSchema`/`questionOptionSchema`/
  `questionItemSchema`/`questionRecordSchema`/`questionAnswerSchema`/`questionCancelSchema`.
  Capability `ToolCapability.QUESTION` (`types/tools.ts`) — тулы, задающие вопрос и ждущие
  ответа; отдельная capability по той же причине, что `pipeline`/`schedule` (вопрос —
  доменный ресурс, а не примитив ядра), и она **не** входит в `WORKSPACE_CAPABILITIES` —
  вопрос задаётся и без рабочего каталога проекта.
- ADR-111 (этап 1 roadmap 0.13 — блок 1.2): **единый реестр фоновых прогонов** —
  `types/background.ts`: `BackgroundRunKind` (`subagent`/`process`), `BackgroundRunStatus`
  (`running`/`completed`/`failed`/`cancelled`/`orphaned`), `BACKGROUND_RUN_TERMINAL_STATUSES`
  (чистятся retention-ом), `BackgroundRunRecord` (запись `bgr_<uuid>`) и
  `BackgroundRunFilter` (все условия — по «И»). Тип события шины `background.auto_detached`
  (`{session_id, detached[], failed?}`; публикуется только при непустом `detached`) —
  автоперевод блокирующих прогонов в фон при вмешательстве пользователя
  (queue/steer/interrupt, ADR-145). Оба контракта (`question.ts`,
  `background.ts`) — browser-safe: только типы + Zod, без бизнес-логики; re-export из `types`.
- ADR-114 (этап 1 roadmap 0.13 — блок 1.4): **git worktrees** (per-session рабочий
  каталог) — `types/worktree.ts`: `WorktreeStrategy` (`git`), `WORKTREE_STRATEGIES`,
  `WorktreeRecord` (запись `wkt_<uuid>`: `id`/`projectId`/`repoPath?`/`directory`/
  `branch`/`name`/`strategy`/`createdAt`/`updatedAt`/`createdBy?`), `WorktreeCreateInput`
  (`branch?`/`name?`/`repoPath?`/`from?`), `WorktreeSummary` (запись + вычисляемые
  сервисом `attachedSessionId?`/`dirty?`/`exists?` — в порт не пишутся) и
  `SessionWorktree` (привязка сессии: `worktreeId`/`projectId`/`repoPath?`/`directory`/
  `branch`; поле `Session.worktree` — аддитивное). Zod — `worktreeRecordSchema`/
  `worktreeCreateSchema`/`worktreePruneSchema` + предикаты `isValidWorktreeBranch`
  (без пробелов, `..`, `~`, `^`, `:`, `?`, `*`, `[`, `\`) и `isValidWorktreeRepoPath`
  (относительный путь без `..`); имя каталога — slug `WORKTREE_NAME_REGEX`
  (`^[a-z0-9][a-z0-9._-]{0,63}$`, предел `WORKTREE_NAME_MAX_LENGTH` = 64).
  Контракт browser-safe: только типы + Zod, без бизнес-логики; re-export из `types`.
- Этап 1 roadmap 0.13: **события шины** (`types/bus-events.ts`) — `user_question.asked`/
  `user_question.answered`/`user_question.cancelled` (префикс `user_question.*` намеренно
  **не** `question.*` — `question.asked` уже занят смыслом «очередь зависла»),
  `process.started`/`process.exited`/`process.stopped` и `child.completed`/`child.failed`/
  `child.cancelled`; все публикуются в **канале сессии** (ADR-009/ADR-024, новых каналов нет).
- ADR-132 (план терминалов): **метаданные терминала** в `EventType`
  (`types/bus-events.ts`) — `terminal.created`/`terminal.updated`/`terminal.exited`/
  `terminal.deleted` (канал — сессия терминала; **поток вывода по шине не идёт** —
  волатильный класс, отдельный NDJSON-поток). Payload-типы
  `TerminalCreatedEventData`/`TerminalUpdatedEventData`/`TerminalExitedEventData`/
  `TerminalDeletedEventData` (`terminal_id`/`project_id`/`session_id?`/`status`/`cols`/
  `rows`/`title?`/`exit_code?`/`reason?`). Журнал исполнений команд
  (`types/command-audit.ts`): `COMMAND_AUDIT_TOOLS` включает терминальные действия
  `terminal.open`/`terminal.input`/`terminal.close` (аудит терминалов — только
  метаданные, ADR-136).
- ADR-118 (поток сообщений v2): `src/types/message-stream.ts` — контрактная часть модели
  хода (`Turn` → `Step` → `Part`): `MessageStatus` (`streaming`/`completed`/`cancelled`/`error`),
  `TurnStatus` (`completed`/`cancelled`/`error`/`stopped`), `PromptMode`, `PromptAcceptedResponse`
  (`202 {messageId, mode, position}`), payload'ы событий `message.accepted`/`message.enqueued`/
  `queue.state`/`message.delivered`/`turn.*`/`step.*` (`StepFinishedPayload` включая `attachments`
  ADR-115, `provider`/`model`/`costUsd`/`timings`) и `part.delta`/`part.updated`, `StepAttachmentRef`,
  `InstanceCapabilities`, `MESSAGE_MODEL_VERSION = 2`, `MESSAGE_MODEL_QUERY_PARAM` и
  `supportsMessageModel` (fail-closed сверка). Модуль **browser-safe** (только типы и чистые
  функции) — его импортирует UI. `Message` дополнен `ord` (монотонный порядок записи),
  `turnId`, `stepIndex`, `status`; `BusEvent` — `recipient` (адресная доставка) и `eventSeq`
  (нумерация для догона). Типы событий шины — в `types/bus-events.ts` (алиасы payload'ов из
  `message-stream.ts`), удалённые v1-события (`stream.chunk`/`stream.usage`/`stream.done`/
  `stream.interrupted`/`message.injected`/`message.queued`) в `EventType` отсутствуют.
  ADR-118 §4: `MessageEnqueuedPayload`/`EnqueuedMessageSnapshot` — снимок сообщения для адресного
  события `message.enqueued` (снимок **без `ord`**, уже обфусцирован — реальных секретов нет);
  `MessageDeliveredPayload.turnId?` — аддитивный ход сообщения (есть там, где сервер знает ход
  в момент материализации: вмешательство на границе шага; у цикла сабагента ход ребёнка = id
  дочерней сессии).
- **Синхронизация мутаций (ADR-118 §4/§7, 2026-11-02).** В `EventType` добавлены
  `message.deleted`, `message.updated`, `session.messages.cleared`, `project.deleted`,
  `plan.updated` (рядом с `message.added`/`project.updated`/`plan.approved`); payload-типы —
  `MessageDeletedEventData` (`message_id`), `MessageUpdatedEventData`
  (`message_id`, `pinned?`, `disabled?`), `SessionMessagesClearedEventData` (`session_id`),
  `ProjectChangedEventData` (`project_id`, для `project.updated`/`project.deleted`). Сессионные
  события — в канале сессии, проектно-скоуповые — **один раз в канал проекта** `project:<id>`
  (ADR-162; хелперы — `types/event-channels.ts`: `PROJECT_EVENT_CHANNEL_PREFIX`,
  `projectEventChannel`, `isProjectEventChannel`, `projectIdOfEventChannel`), новых транспортных
  каналов нет.
- ADR-115: **вложения** — медиа-части (`MediaPartType` = `image`/`audio`/`video`/`file`,
  `MediaPartData`: `blobPath`/`sha256`/`mime`/`size`/`name?`/`width?`/`height?`/`durationMs?`/
  `transcript?`; медиа-часть даёт плейсхолдер в `content`, `makeMediaPart`) и ссылки на объекты
  blob-хранилища: `ToolResult.attachments?: ToolAttachmentRef[]` (`{blobPath, sha256, mime, size,
  name?}` — **аддитивно**, тул отдаёт ссылки, а не байты) и `SynthEvent.attachments?:
  EventAttachmentRef[]` (та же форма). Zod — `eventAttachmentRefSchema` (контур `attachments/`,
  без `..`); `eventIngestSchema`/`eventKeyIngestSchema` через `requireDedupKeyForAttachments`
  требуют явный `dedupKey` при непустых вложениях (иначе ключ идемпотентности зависел бы от
  содержимого).
- ADR-089: внешняя идентичность профиля — тип `ExternalIdentity` (`provider` (префикс principalId,
  напр. `tg`) / `externalId` (числовой id источника строкой) / `username?`/`displayName?` —
  display-кэш, НЕ ключ / `linkedAt` ISO / `linkedBy?`); `ProfileData.identities?: ExternalIdentity[]`
  (опционально — legacy-профили без поля трактуются как `[]`). Хелперы там же:
  `buildPrincipalId(provider, externalId)` → `` `${provider}:${externalId}` `` и
  `parsePrincipalId(principalId)` → `{provider, externalId} | null` (деление по **первому** `:`;
  без `:`/пустые части → `null`). Интерфейс `ProfileStore` (`interfaces`) расширен
  `findProfileByExternalId(provider, externalId)`, `linkIdentity(userId, identity)` (идемпотентно;
  конфликт с другим профилем → `null`) и `unlinkIdentity(userId, provider, externalId)`.
- Канонические ключи иконок/цветов проекта и сессии: `PROJECT_ICON_KEYS` (37) / `PROJECT_COLOR_KEYS` (16, палитра темы `a1..a16`) + типы `ProjectIconKey`/`ProjectColorKey` (`types`) (включая дефолтные `folder`/`chat`/`cpu`); схемы `projectIconKeySchema`/`projectColorKeySchema` и хелперы `isProjectIconKey`/`isProjectColorKey` (strict) и `normalizeIconKey`/`normalizeColorKey` (только канонические ключи: невалидные значения, в т.ч. старые цветовые алиасы, → `undefined`) (`schemas`). `null`/`undefined` — сброс значения.
- PROP-133: **единый резолвер доступа к проекту** — `src/types/project-access.ts` (browser-safe, только типы и чистые функции, без `zod`): `resolveProjectAccess` (порядок: владелец → `ADMIN`/`LEAD` → `members` → группы → `everyoneRole`), нормализация (`normalizeProjectAccessRole`/`normalizeProjectMemberRoles`/`normalizeProjectEveryoneRole`), предикаты `canWriteWithProjectRole`/`canManageWithProjectRole`; типы `ProjectAccessRole`/`ProjectPrincipal`/`ProjectViewer`. Контракт проекта — `Project.groupMembers`/`Project.everyoneRole` (`types/project.ts`), `deriveProjectVisibility`, схемы `projectAccessRoleSchema`/`projectEveryoneRoleSchema`/`projectMembersSchema` (в `projectCreateSchema`/`projectUpdateSchema`).
- ADR-140 Ф2: **источник групп** — `User.groups?: string[]` (`src/types/user.ts`): снимок групп IdP на момент логина (claim + allowlist `auth.oidc.groups.allow`), **пассивный** — на права влияет только `resolveProjectAccess`; пустое/отсутствующее поле = групп нет (fail-closed). Конфиг — `auth.oidc.groups { claim?, allow[] }` (`src/config/types.ts`, секция опциональна); env `SYNTH_OIDC_GROUPS_CLAIM`/`SYNTH_OIDC_GROUPS_ALLOW` перекрывают конфиг; пустой allowlist — групп нет.
- ADR-140 Ф2: `AuthorityPrincipal.groups?` (`src/types/authority.ts`) — **аддитивно и необязательно**: старое сохранённое сообщение без поля парсится (`undefined`), отсутствие поля = «групп нет», потребители нормализуют `?? []`; на права влияет только единый резолвер доступа.
