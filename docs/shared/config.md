# Конфигурация

`src/config/`: `types.ts` (Zod-схема + `SynthConfig`), `defaults.ts`
(`defaultConfig`), `merge.ts` (`deepMerge`), `loader.ts` (`loadConfig`, приоритет
defaults ← профильные `baseDefaults` ← yaml ← env ← overrides; `baseDefaults` —
дефолты профиля (сейчас — `security.commandAudit`/`commandPolicy` для backend/managed;
LLM-шлюз профильного дефолта больше не имеет — включён общим дефолтом, ADR-147), не перебивают
явную конфигурацию), `resolve.ts` (env-резолверы, `ensureDataDir`).
- **Добавление поля = `types.ts` + `defaults.ts` + тест** (`defaults.test.ts`).
- Дефолты `plugins.*` сверяются тестом (`src/config/plugins-docs-defaults.test.ts`) с
  `docs/CONFIGURATION.md` (RU и EN) — расхождение с кодом ломает сборку.
- Читать только через `@itphx/synth-shared/config` (корневой инвариант 10).
- ADR-126: секции `skills` (`paths`/`trustedProjectDirs`/`inlineShell`/`toolsets`) и
  `commands` (`paths`/`bundlesPath`/`conflict`/лимиты); типы команд/бандлов —
  `src/types/commands.ts`, Zod — `schemas` (`skillBundleSchema`, session/project/settings-skills).
  ADR-126 §5 (скрипты проекта): секция `scripts` (`paths` — доп. каталоги деклараций),
  DTO реестра — `src/types/scripts.ts` (`ScriptSummary`/`ScriptDetail`/`ScriptDiagnostic`/
  `ScriptRunResponse`), тело запуска — `scriptRunRequestSchema` (`{arguments?: string}`, strict);
  ключи движка `script.*` — в `i18n` (совпадают с `system-messages` core и ru-словарём UI).
- Скоп/уровни (ADR-126 / ADR-071 §2.4): `ProjectSkillSettings`/`ProjectMcpSettings`
  (`enabled` — hard-gate, `defaultOn` — сид новых сессий), `SessionSettings.skillsDefaultOn`/
  `mcpDefaultOn` (снапшот-дефолты), `McpRegistryEntry.enabled` (мастер hard-gate) +
  `enabledByDefault` (дефолт новых проектов); Zod — `skillsSystemSettingsSchema`
  (`disabled`/`disabledForNewProjects`/`policy`), `projectSkillUpdateSchema`/`sessionSkillUpdateSchema`.
- ADR-076: `security.secretKey` (мастер-ключ секретов at-rest; env `SYNTH_SECRET_KEY`,
  резолвер `resolveSecretKey`, пусто — файл `{dataDir}/secrets/master.key`); типы
  `GitRepoConfig` (реестр, `path` обязателен) и `SSHKey`/`SSHKeyMeta` (`agentIds: string[]`),
  `gitRepoConfigSchema`/`normalizeGitRepoConfig` (legacy `repos`) и `sshKeyCreate/UpdateSchema`;
  i18n-ключ `sshkey.env_failed` (сбой подготовки SSH-окружения/askpass). Секция `git` конфига
  (`gitConfigSchema` + `GitConfig`): `cloneTimeoutMs`/`fetchTimeoutMs` — пределы сетевых
  git-операций, мс (`int().min(0)`, default `300_000`; `0` — без таймаута); дефолты — в
  `defaults.ts`, env-оверрайды `SYNTH_GIT_CLONE_TIMEOUT_MS`/`SYNTH_GIT_FETCH_TIMEOUT_MS` — по
  общему правилу секций (`ENV_OVERRIDES`). i18n-ключи классификации пути/таймаутов:
  `git.repo_exists`, `git.repo_occupied_repo|stub|dir` (`{path}`, `{entries}` для `dir`),
  `git.repo_path_unreadable`, `git.clone_timeout`/`git.fetch_timeout` (`{timeout}`).
- PROP-124: **режим инстанса и политика SSH-ключа**. Типы — `src/types/git.ts`:
  `SSHKeyUsage` (`'git'|'ssh'`) + реестр `SSH_KEY_USAGES`, `SshMode` (`'tools'|'agent'`) +
  реестр `SSH_MODES`, пределы `MAX_SSH_ALLOW_HOSTS` = 50 / `MAX_SSH_ALLOW_PORTS` = 10.
  Поля `SSHKey`: `usages?` (`SSHKeyUsage[]`), `allowHosts?` (`string[]`), `allowPorts?`
  (`number[]`) — опциональные ради обратной совместимости (у ключей до Ф1 их нет).
  Нормализация — `normalizeSshKeyUsages` (нет поля → `['git']`, fail-closed),
  `normalizeSshKeyAllowHosts` (нет → `[]`, обрезка пробелов, пустые отбрасываются),
  `normalizeSshKeyAllowPorts` (нет → `[]`); проверка — `validateSshKeyPolicy`
  (`{ok:true}|{ok:false;message}`): `usages` — минимум один и только из `SSH_KEY_USAGES`,
  `allowHosts` — ≤ 50 правил и валидный шаблон хоста, `allowPorts` — ≤ 10 целых 1..65535.
  Границы хостов — **общий** матчер `src/types/host-pattern.ts`
  (`isValidHostRule`/`HOST_RULE_FORMAT_HINT`; exact, `*.suffix` — только поддомены,
  IP-литерал/CIDR — только по IP-литералу, `*` недопустим) — семантику второй раз не
  заводить. Zod — `sshKeyCreateSchema`/`sshKeyUpdateSchema` (`usages` — непустой массив,
  `allowHosts` — ≤ 50 по `sshHostRuleSchema`, `allowPorts` — ≤ 10 целых 1..65535).
  **Конфиг** — секция `ssh` (`sshConfigSchema` + `SshConfig`: `mode` — `z.enum(SSH_MODES)`,
  default `tools`; дефолт — в `defaults.ts`). **`SYNTH_SSH_MODE` НЕ входит в
  `ENV_OVERRIDES`** (`src/config/env-overrides.ts`): режим читает дедикарованный резолвер
  core (`resolveSshMode`) — fail-closed на невалидном значении (как
  `SYNTH_EXECUTION_MODE`/`SYNTH_STORAGE_BACKEND`), иначе одно значение трактовалось бы
  двумя способами.
- ADR-052/O1: `security.bootstrapServiceKeys` (installer service-key'и:
  `label`/`secret`/`scopes`/`roles?`/`description?`; Zod `bootstrapServiceKeySchema`/
  `bootstrapServiceKeysSchema`); объектный env-оверрайд `SYNTH_BOOTSTRAP_SERVICE_KEYS`
  (JSON) — `applyObjectEnvOverrides` (`src/config/env-overrides.ts`), приоритетнее
  config.yaml, невалидное значение → warn + игнор (fail-soft).
- ADR-079: `resolveHome(explicitHome?, env?)` (env `SYNTH_HOME`); home-параметр
  (`home?`) у резолверов путей (`resolveDataDir`, `resolveWorkspacesRoot`,
  `resolveDefaultWorkspace`, `findConfigPath`, `defaultConfigPath`, `ensureFirstRun`)
  и новые `resolveProfilesPath`/`resolveCredentialsPath`; `loader.home` — при home
  конфиг читается строго из `<home>/config.yaml` (без отката к XDG).
- ADR-089: секция `events` (`enabled`/`defaultMode`/`ephemeralTtl`/
  `journalRetentionDays`/`allowedSources`/`dedupStore`/`unknownAgentTemplate`/
  `keyRateLimitPerMinute`/`decisionRouting`/`autoBind`/`autoBindAgentTemplate`/`identityMap`). ADR-051/ADR-089: секция
  `scheduler` (`enabled`/`tickSec`/`catchUp`/`jobRetentionDays`/`leaderElection`/
  `crossProcessLocks`); file-based флаги (`dedupStore: file`, `leaderElection: file`,
  `crossProcessLocks`) — default OFF, поведение single-process не меняют.
- ADR-052 (этап II): секция `webhooks` (`enabled` (default `false`)/`maxAttempts`/
  `timeoutMs`/`allowPrivateTargets`/`deliveryRetentionDays`; `webhooksConfigSchema` +
  `WebhooksConfig`) — исходящие webhooks: параметры доставки, retry и SSRF-политики.
- ADR-084: секция `decision` (`enabled`/`provider`/`model`/`confidenceThreshold`/
  `escalationProvider`/`escalationModel`; `decisionConfigSchema` + `DecisionConfig`);
  `provider` — имя провайдера decision-протокола (тип `decision`/`systemone`),
  `escalationProvider`/`escalationModel` — необязательный точный тир на эскалацию
  (пусто — эскалации нет), env-резолверы `SYNTH_DECISION_PROVIDER`/`SYNTH_DECISION_MODEL`;
  поле `events.decisionRouting` (decision-маршрутизация внешних событий, default `false`, ADR-084 × ADR-089).
- ADR-102: секция `analytics` (`retentionDays`, default `400`; `<= 0` — хранение без
  ограничения; `analyticsConfigSchema` + `AnalyticsConfig`), скалярный env-оверрайд
  `SYNTH_ANALYTICS_RETENTION_DAYS` по общему правилу секций.
- ADR-115: секция `attachments` (мультимодальный ввод) — `enabled`, `modalities`
  (`image`/`pdf`/`audio`/`video`, ключи — `ATTACHMENT_FAMILIES`; не путать с `AttachmentModality`
  модели, где есть ещё `text`), `maxBytesPerFile`, `maxFilesPerMessage`, `maxBytesPerSession`,
  `maxChunkBytes`, `maxActiveUploadsPerSession` (16), `maxActiveUploads` (256) — лимиты активных
  сессий chunked-загрузки, `maxBytesPerMessage` (**optional**, без дефолта — бюджет инъекции вложений тулов на ход, читает
  оркестратор), `allowedMimePrefixes`, `workspaceFallback`, `modalityModels` (aux-модели по
  семействам, `{provider, model}`; отсутствие записи — обработка не настроена), `gcDays`;
  `attachmentsConfigSchema`/`attachmentsModalitiesSchema`/`modalityModelsSchema` +
  `AttachmentsConfig`. Env: скалярные `SYNTH_ATTACHMENTS_*` (`enabled`/`workspaceFallback`/лимиты/
  `gcDays`) через `ENV_OVERRIDES`, семейства — csv `SYNTH_ATTACHMENTS_MODALITIES`
  (`ATTACHMENTS_MODALITIES_ENV`); `modalityModels`/`allowedMimePrefixes` — только config.yaml.
  Runtime-override — core (`RuntimeSettings.attachments`), схема остаётся аддитивной.
- Этап 1 roadmap 0.13: секция `questions` (`timeoutMs` — срок ожидания ответа,
  default `0` — **без таймаута**; `retentionDays` — срок хранения терминальных записей, default `14`;
  `questionsConfigSchema` + `QuestionsConfig`) и секция `background` (`enabled` —
  default `true`; `maxSubagentsPerSession` — `2`; `maxProcessesPerSession` — `5`;
  `maxRunsPerSession` — `10`; `logMaxBytes` — `10485760`; `retentionDays` — `7`;
  `backgroundConfigSchema` + `BackgroundConfig`); скалярные env-оверрайды по общему
  правилу секций — `SYNTH_QUESTIONS_TIMEOUT_MS`/`SYNTH_QUESTIONS_RETENTION_DAYS` и
  `SYNTH_BACKGROUND_ENABLED`/`SYNTH_BACKGROUND_MAX_SUBAGENTS_PER_SESSION`/
  `SYNTH_BACKGROUND_MAX_PROCESSES_PER_SESSION`/`SYNTH_BACKGROUND_MAX_RUNS_PER_SESSION`/
  `SYNTH_BACKGROUND_LOG_MAX_BYTES`/`SYNTH_BACKGROUND_RETENTION_DAYS`.
- Секция `agents` (`agentsConfigSchema` + `AgentsConfig`): `subagentMaxInputTokens` — предохранитель
  по объёму промпта саб-агента (**не** окно модели), default `0` (`DEFAULT_SUBAGENT_MAX_INPUT_TOKENS`),
  `0` — без ограничения; при превышении прогон завершается отчётом (ядро). Настраивается в UI
  (Настройки → «Пределы саб-агентов») и через runtime-настройку `/api/v2/settings/agents-limits`
  (`settings.json`/PG), приоритет env > runtime > config; env —
  `SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS`; тесты — `defaults.test.ts`/`types.test.ts`/`env-overrides.test.ts`.
- Секция `limits` (`limitsConfigSchema` + `LimitsConfig`): `sessionOpsPerMinute` — лимит тяжёлых
  операций с сессиями (`import`/`import-batch`/`export`/`fork`/`merge`), запросов в минуту на
  креденту; default `10` (`DEFAULT_SESSION_OPS_PER_MINUTE`), `0` — без лимита. Runtime-настройка
  `/api/v2/settings/limits`, приоритет env > runtime > config; env —
  `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` (целое ≥ 0, невалидное — warn + игнор).
- ADR-094: секция `metrics` (`enabled`, default `false`; `metricsConfigSchema` + `MetricsConfig`) —
  мастер-выключатель `GET /metrics`; скалярный env-оверрайд `SYNTH_METRICS_ENABLED` (имя намеренно
  совпадает с Helm-чартом). Токен в схеме **не хранится** (инвариант 13): env `SYNTH_METRICS_TOKEN` /
  `{dataDir}/secrets/metrics-token` резолвит core (`metrics/token.ts`). Тесты — `defaults.test.ts`
  (default `false`), `env-overrides.test.ts` (имя и применение), `types.test.ts` (схема).
- ADR-090: секция `plugins` (`pluginsConfigSchema` + `PluginsConfig`) — политики слоя плагинов:
  `enabled` (default `true`), `runtimeInstall` (`allow|deny`, default `deny`), `trustFloor`
  (уровень доверия, default `trusted`), `scan` (`enabled|disabled`, default `enabled`),
  `allowlist`/`denylist`/`remoteAllowlist` (списки имён, default `[]`), `exactHostExceptions`
  (путь к файлу точных исключений семвер-гейта, default `''`), `promptBlockMaxChars`
  (бюджет символов на блок промпта от плагина, default `4000`), `llmFilterTimeoutMs`
  (бюджет времени на один вызов фильтра LLM-вызовов, мс; default — `DEFAULT_LLM_FILTER_TIMEOUT_MS`
  = `1000` из `types/llm-filters.ts`, ADR-090, Ф3б), `executionEnabled`
  (**главный переключатель исполнения кода плагинов**, default `false` — без него загрузчик
  останавливается на шаге `import`, ADR-090); `embeddingProvider`/`embeddingModel` — провайдер и модель
  эмбеддингов для сервиса фасада `facade.embed` (default `''` — не сконфигурированы, плагин получает
  `plugin.embedding_not_configured`; ADR-107); скалярные env-оверрайды
  `SYNTH_PLUGINS_*` (`enabled`/`runtimeInstall`/`trustFloor`/`scan`/`exactHostExceptions`/
  `promptBlockMaxChars`/`llmFilterTimeoutMs`/`executionEnabled`/`embeddingProvider`/`embeddingModel`) — списки остаются в `config.yaml`. Runtime-override в core —
  `RuntimeSettings.plugins` + `mergePluginsConfig` (приоритет runtime > config > defaults).
  Ф7 (ADR-090): вложенная секция `plugins.hybrid` (`pluginsHybridConfigSchema`: `mode`
  (`off`|`allowlist`, default `off` — сервер не ограничивает) и `allow` (список имён, default `[]`);
  env-оверрайд режима — `SYNTH_PLUGINS_HYBRID_MODE`, список остаётся в `config.yaml`) и контракт
  гибридной политики — `types/plugin-hybrid.ts` (публичный сигнал `{enabled, mode}`, политика
  `{mode, allow}`, статусы `unverified|allowed|denied`, `PLUGIN_ID_HEADER` = `X-Synth-Plugin-Id`,
  `PLUGIN_INVOKE_SCOPE` = `plugins:invoke`, `evaluatePluginServerPolicy`/`parsePluginPolicySignal`).
- **Env-оверрайды скалярных ключей секций** `events`/`scheduler`/`webhooks`/`decision`/`analytics`/`git`/`metrics`/`plugins` —
  реестр `ENV_OVERRIDES` (`src/config/env-overrides.ts`), применяется в `loadConfig`;
  имя `SYNTH_<SECTION>_<KEY>` (camelCase→SNAKE_CASE), невалидное значение → warn + игнор;
  приоритет `CLI > env > config.yaml > defaults` (ADR-023). Объектные/нескалярные ключи
  (`events.identityMap`, `events.dedupStore`, `mcp.servers`, `plugins.allowlist`/`denylist`/`remoteAllowlist`, …)
  остаются в config.yaml.
- ADR-077: секция `execution` — **переключатель топологии исполнения** (`mode`:
  `inline`|`remote`; `remote.url`/`remote.timeoutMs`/`remote.concurrency`/`remote.failMode`/
  `remote.tokenSecret`); Zod `executionConfigSchema` + `ExecutionConfig`/`ExecutionMode`/
  `ExecutionFailMode` (`config/types.ts`), дефолты — `config/defaults.ts`, резолвер
  `resolveExecutionConfig`/`resolveExecutionMode` (`config/execution.ts`). Env (ровно эти):
  `SYNTH_EXECUTION_MODE`, `SYNTH_EXECUTION_REMOTE_URL` (список через запятую),
  `SYNTH_EXECUTION_TOKEN` (путь/ссылка на токен, НЕ значение — инвариант 13),
  `SYNTH_EXECUTION_TIMEOUT_MS`, `SYNTH_EXECUTION_CONCURRENCY`, `SYNTH_EXECUTION_FAIL_MODE`;
  PROP-135 добавляет пулы/профили (`SYNTH_EXECUTION_POOLING`, `..._DEFAULT_PROFILE`,
  `..._FALLBACK`, `..._PROVIDER`, `..._PROVISIONER_URL`/`_TOKEN`/`_TIMEOUT_MS`) и браузерный
  контур (`..._BROWSER_PROFILE`, `..._BROWSER_PROFILES`, `..._BROWSER_MCP_SERVER`,
  `..._BROWSER_TIMEOUT_MS` — таймаут одного browser-вызова, дефолт 120 000 мс, потолок
  600 000 мс, явное значение вне диапазона — fail-closed);
  CLI `--execution-mode` (core `main.ts`). Приоритет — CLI > env > config.yaml > дефолт
  (ADR-023); **fail-closed** на неизвестном `mode`/`failMode` (как `storage.backend`);
  `remote.concurrency` по умолчанию — число CPU процесса. Секция — **параметр запуска**
  (инвариант 24): смена режима — только рестартом.
- ADR-096/ADR-097 (слой хранения): секция `storage` — `backend`
  (`file`|`memory`|`postgres`, резолвер `resolveStorageBackend` + env
  `SYNTH_STORAGE_BACKEND`, **fail-closed** на неизвестном явном значении), `postgres`
  (`dsn`/`host`/`port`/`database`/`user`/`schema`/`sslmode`/`ssl`/`poolMax`, резолвер
  `resolvePostgresConfig` + env `SYNTH_POSTGRES_*`, `sslmode` — env
  `SYNTH_POSTGRES_SSLMODE`), задел деградации `degradedMode` (`fallback-file`|`halt`,
  `resolveDegradedMode`) / `fallbackDir` (`resolveStorageFallbackDir`). Пароль БД в схеме
  **не хранится** (инвариант 13) — `resolvePostgresPassword` (env `SYNTH_POSTGRES_PASSWORD`
  → файл `{dataDir}/secrets/postgres-password`).
- Лимиты файлового контура (`storage.*`): `maxUploadBytes` (`resolveMaxUploadBytes`, env
  `SYNTH_MAX_UPLOAD_BYTES`), `maxReadBytes` (`resolveMaxReadBytes`, env `SYNTH_MAX_READ_BYTES`) и
  `maxPreviewBytes` (`resolveMaxPreviewBytes`, env `SYNTH_MAX_PREVIEW_BYTES`, дефолт 100 МиБ) —
  предпросмотр `GET /api/v2/fs/raw`; приоритет env > config > дефолт, невалидное env — warn + фолбэк
  (fail-soft), границы — `MIN_*`/`MAX_*` константы из `types/fs.ts`.
- ADR-099 (единый механизм доверия TLS/CA): секция `security.tls` (`caFile`/`caPem`/
  `certFile`/`keyFile`/`rejectUnauthorized`; взаимоисключение `caFile`↔`caPem`, fail-closed
  на битый/нечитаемый PEM) — типы `SecurityTlsConfig` (`config/types.ts`) и резолверы
  `resolveTlsConfig`/`resolveTlsTrust` + `isPemContent`, env-имена `TLS_ENV` (`SYNTH_TLS_CA_FILE`/
  `SYNTH_TLS_CA_PEM`/`SYNTH_TLS_CERT_FILE`/`SYNTH_TLS_KEY_FILE`/`SYNTH_TLS_REJECT_UNAUTHORIZED`)
  в `config/tls.ts`. Резолверы хранят только **чтение/валидацию** конфига — построение
  undici-dispatcher и применение к запросам живут в core (`security/tls.ts`). Там же — TLS-опции
  PostgreSQL (ADR-099 × ADR-097): `normalizePostgresSslMode` (`disable`/`require`/`verify-full`,
  алиас `verify-ca`→`verify-full`), `buildPostgresSslOptions` (sslmode + CA/mTLS из `security.tls`;
  **fail-closed** `verify-full` без CA) и `findDsnTlsParams`/`DSN_TLS_PARAMS` — **TLS-параметры в
  DSN запрещены** (`pg` накладывает DSN `Object.assign`-ом поверх конфига и молча перекрывает `ssl`).
- ADR-099 (TLS runtime): `config/tls-runtime.ts` — bootstrap `security-tls.json`
  (`readTlsRuntimeSettings`/`writeTlsRuntimeSettings`, `writeTlsSecretFile`, каталог `secrets/tls/`,
  0600/0700, атомарно); `config/tls.ts` — `TlsRuntimeSettings`/`TlsMappingSettings`,
  `resolveTlsProfiles` (приоритет env > runtime > config, read-only-источники, fail-closed на неполную
  пару/`caFile`+`caPem`), `selectTlsClientProfile`/`matchTlsHostPattern` (exact/`*.suffix`/`*`, первое
  совпадение, default fallback), `resolveTlsTrust`/`buildPostgresSslOptions` с `runtime`.
