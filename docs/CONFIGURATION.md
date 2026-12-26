# Конфигурация Synth

> 🌐 [English](./en/CONFIGURATION.md) · **Русский**

> [!NOTE]
> Пользовательская часть по настройке — в портале документации:
> https://docs.synth.itphx.ru/admin/configuration/.

## Приоритет

```
CLI-флаги > env vars (SYNTH_*) > config.yaml > defaults
```

- **CLI-флаги** передаются в `loadConfig({ overrides })` — самый высокий приоритет (например `--port`, `--api-key`, `--data-dir` у `synth serve`).
- **Env vars**: скалярные ключи вложенных секций применяются в `loadConfig` поверх `config.yaml` (единый реестр `ENV_OVERRIDES`, см. «Env-оверрайды вложенных секций»); точечные переменные (пути, порты, ключи) читаются резолверами в точках использования (см. таблицу ниже).
- **ADR-079 (home)**: `--home <dir>` (`SYNTH_HOME`) — базовый каталог локального инстанса. Пути: config `<home>/config.yaml`, dataDir `<home>/data`, profiles `<home>/profiles.json`, credentials `<home>/credentials.json`. Приоритет путей: явные флаги (`--data-dir`/`--config`/`--profiles`/`--credentials`) > `--home` > `SYNTH_HOME` > XDG-дефолты. Без home поведение не меняется.
- **config.yaml** — файл, найденный каскадным поиском; сливается с дефолтами (`deepMerge`).
- **Defaults** — схема `synthConfigSchema` в `packages/shared/src/config/types.ts`.

## Переменные окружения

| Переменная | Назначение | По умолчанию |
|-----------|------------|--------------|
| `SYNTH_API_KEY` | Ключ для входа в API (backend → роли из `auth.apiKeyRoles`, по умолчанию `USER`; core standalone → роль ADMIN). Если не задан, `synth serve` генерирует устойчивый локальный ключ в `{dataDir}/secrets/api-key` | — |
| `SYNTH_API_KEY_ROLES` | Роли пользователя единого API-ключа backend (csv: `ADMIN,USER`); допустимы `ADMIN`/`USER`/`LEAD`/`AUDITOR`, неизвестная роль — ошибка конфигурации на старте | `USER` |
| `SYNTH_DATA_DIR` | Каталог данных (сессии, проекты, провайдеры, модели) | по режиму: `~/.local/share/synth` (user), `./data` (dev), `/var/synth/data` (docker/server) |
| `SYNTH_STORAGE_BACKEND` | ADR-096: физический backend хранения: `file` (JSON-файлы, ADR-005), `memory` (in-memory, данные **не** сохраняются) или `postgres` (ADR-097) | `file` |
| `SYNTH_POSTGRES_DSN` | ADR-097: строка подключения PostgreSQL (приоритетнее отдельных `host`/`port`/`database`/`user`) | — |
| `SYNTH_POSTGRES_HOST` | ADR-097: хост PostgreSQL | — |
| `SYNTH_POSTGRES_PORT` | ADR-097: порт PostgreSQL | — |
| `SYNTH_POSTGRES_DATABASE` | ADR-097: имя базы данных PostgreSQL | — |
| `SYNTH_POSTGRES_USER` | ADR-097: пользователь PostgreSQL | — |
| `SYNTH_POSTGRES_SCHEMA` | ADR-097: схема БД (namespace таблиц драйвера) | — |
| `SYNTH_POSTGRES_SSL` | ADR-097: legacy-флаг TLS-соединения (`true`/`false`); используется, только если `SYNTH_POSTGRES_SSLMODE` не задан | — |
| `SYNTH_POSTGRES_SSLMODE` | ADR-097/ADR-099: TLS-режим соединения с БД: `disable` / `require` / `verify-full` (`verify-ca` — алиас `verify-full`); приоритетнее legacy `ssl` | — |
| `SYNTH_POSTGRES_POOL_MAX` | ADR-097: максимальный размер пула соединений | `10` |
| `SYNTH_POSTGRES_PASSWORD` | ADR-097: пароль БД — **только** env или файл `{dataDir}/secrets/postgres-password` (в `config.yaml` не хранится, инвариант 13) | — |
| `SYNTH_STORAGE_STARTUP_WAIT_MS` | A1: сколько ждать БД на старте (backoff 500→8000 мс), затем exit 69; `0` — не ждать | `60000` |
| `SYNTH_DEGRADED_MODE` | ⚠️ **устарел** (A1): неявного файлового fallback больше нет; ключ читается с однократным `warn` и ни на что не влияет. Аварийная диагностика — `synth serve --recovery` | — |
| `SYNTH_STORAGE_RECOVERY` | A1: явный режим восстановления — read-only на `storage.fallbackDir` (`1` — включён); автоматически не включается | — |
| `SYNTH_STORAGE_LOST_CONNECTION_RESTART_MS` | A2: через сколько непрерывного отсутствия связи с БД (мс) процесс перезапускается (`exit 69`); `0` — не перезапускать, только баннер | `120000` |
| `SYNTH_STORAGE_FALLBACK_DIR` | A1/ADR-098: каталог read-only режима восстановления (`--recovery`) | `{dataDir}/fallback` |
| `SYNTH_WORKSPACES_ROOT` | Корень каталогов workspace проектов (`storage.workspacesRoot`) | `{dataDir}/workspaces` |
| `SYNTH_DEFAULT_WORKSPACE` | Рабочий каталог по умолчанию (`storage.defaultWorkspace`) | `{dataDir}/workspaces/default` |
| `SYNTH_WORKSPACE_OUTSIDE_ROOT` | ADR-075: политика абсолютного workspace вне `workspacesRoot` (`confirm`/`deny`) | по режиму (standalone — `confirm`, managed — `deny`) |
| `SYNTH_MAX_UPLOAD_BYTES` | Максимальный размер загрузки файла `/api/v2/fs/upload` (`storage.maxUploadBytes`), байт | `104857600` (100 МиБ) |
| `SYNTH_MAX_READ_BYTES` | Максимальный размер файла, отдаваемого `/api/v2/fs/read` (`storage.maxReadBytes`), байт | `5242880` (5 МиБ) |
| `SYNTH_MAX_PREVIEW_BYTES` | Максимальный размер файла, отдаваемого `/api/v2/fs/raw` — предпросмотр медиа (`storage.maxPreviewBytes`), байт | `104857600` (100 МиБ) |
| `SYNTH_CONFIG` | Путь к `config.yaml` (приоритетнее каскадного поиска) | каскадный поиск |
| `SYNTH_HOME` | ADR-079: базовый home-каталог локального инстанса (`--home`): config/data/profiles/credentials резолвятся от него | — |
| `SYNTH_HOST` | Адрес прослушивания HTTP-серверов. Backend: вне контейнера — `127.0.0.1`, в контейнере — `0.0.0.0`; `synth serve` — `127.0.0.1`. Явное значение приоритетно | `127.0.0.1` (backend вне контейнера) / `0.0.0.0` (контейнер) / `127.0.0.1` (serve) |
| `SYNTH_PORT` | Порт бэкенда | `5000` |
| `SYNTH_CORE_PORT` | Порт core (и `synth serve`) | `4300` |
| `SYNTH_AUTH_DEBUG` | Режим отладки auth (тестовые пользователи) | `false` |
| `SYNTH_DEFAULT_LANGUAGE` | Язык интерфейса backend (`ru`/`en`; проверяется префикс `en`) | `ru` |
| `SYNTH_DEPLOY_MODE` | Режим развёртывания: `user`, `docker`, `server`, `dev` | автодетект (docker-маркеры → `docker`, root → `server`, `SYNTH_AUTH_DEBUG=true` → `dev`, иначе `user`) |
| `SYNTH_LOG_DIR` | Каталог логов сервисов (эндпоинт `/api/v2/logs`) | ищется существующий каталог логов |
| `SYNTH_BACKEND_URL` | URL бэкенда для прокси nginx в UI-образе (`docker/nginx-ui.conf.template`) | `http://localhost:5000` |
| `SYNTH_CORS_ORIGIN` | CORS origin (приоритет выше конфига) | — |
| `SYNTH_DECISION_PROVIDER` | ADR-084: имя провайдера decision-типа (`decision`/`systemone`) | `decision.provider` |
| `SYNTH_DECISION_MODEL` | ADR-084: модель decision-слоя (напр. `clef-flash`) | `decision.model` |
| `SYNTH_ANALYTICS_RETENTION_DAYS` | ADR-102: срок хранения суточных роллапов аналитики, дни (`<= 0` — без ограничения) | `analytics.retentionDays` (`400`) |
| `SYNTH_METRICS_ENABLED` | ADR-094: включить `GET /metrics` (Prometheus exposition 0.0.4); `false` → 404 | `metrics.enabled` (`false`) |
| `SYNTH_METRICS_TOKEN` | ADR-094: bearer-токен `/metrics` (приоритетнее файла `{dataDir}/secrets/metrics-token`); значение не логируется | — |
| `SYNTH_EXECUTION_MODE` | ADR-077: топология исполнения — `inline` (по умолчанию) \| `remote` (удалённый исполнитель, шаг 7b ADR-077; fail-closed на старте) | `inline` |
| `SYNTH_EXECUTION_REMOTE_URL` | ADR-077: список адресов исполнителей (через запятую) | — |
| `SYNTH_EXECUTION_TOKEN` | ADR-077: путь/ссылка на токен исполнителя (НЕ значение, инвариант 13) | — |
| `SYNTH_EXECUTION_TIMEOUT_MS` | ADR-077: таймаут exec-вызова, мс | `30000` |
| `SYNTH_EXECUTION_CONCURRENCY` | ADR-077: лимит одновременных exec-вызовов | число CPU процесса |
| `SYNTH_EXECUTION_FAIL_MODE` | ADR-077: поведение при недоступном исполнителе (`fail`/`inline-fallback`) | `fail` |
| `SYNTH_SSH_MODE` | PROP-124: режим работы инстанса с SSH-ключами — `tools` (адресные тулы, обязательная политика хостов) \| `agent` (эфемерный `ssh-agent` на время вызова). Невалидное значение — **ошибка конфигурации на старте** (fail-closed, как `SYNTH_EXECUTION_MODE`) | `ssh.mode` (`tools`) |

**UI (Vite):**

| Переменная | Назначение | По умолчанию |
|-----------|------------|--------------|
| `VITE_BACKEND_URL` | URL бэкенда (прокси Vite) | `http://localhost:5000` |
| `VITE_PORT` | Порт dev-сервера Vite | `5002` |
| `VITE_ALLOWED_HOSTS` | Разрешённые хосты (`true` — все) | `true` |

**Провайдеры LLM (см. [LLM_PROVIDERS.md](LLM_PROVIDERS.md)):**

| Переменная | Назначение |
|-----------|------------|
| `SYNTH_PROVIDER_<NAME>_URL` | URL провайдера |
| `SYNTH_PROVIDER_<NAME>_API_KEY` | API-ключ |
| `SYNTH_PROVIDER_<NAME>_MODEL` | Модель по умолчанию |
| `SYNTH_PROVIDER_<NAME>_TYPE` | Тип: `openai`, `anthropic`, `ollama`, `decision`, `systemone` |

### Роли API-ключа (`auth.apiKeyRoles`, `SYNTH_API_KEY_ROLES`)

Единый API-ключ backend (`auth.apiKey` / `SYNTH_API_KEY`) аутентифицирует
пользователя `api`, но **не выдаёт права ADMIN по умолчанию**: роли берутся из
явной настройки, дефолт — `['USER']`. Права ADMIN для такого ключа — только
осознанное решение оператора (иначе утечка ключа сразу даёт полный контроль над
инстансом).

| Поле / env | Назначение | По умолчанию |
|-----------|------------|--------------|
| `auth.apiKeyRoles` | Роли пользователя единого API-ключа (вне debug/OIDC): массив `ADMIN` \| `USER` \| `LEAD` \| `AUDITOR` | `['USER']` |
| `SYNTH_API_KEY_ROLES` | То же через env — csv (`ADMIN,USER`), регистр/пробелы не важны; приоритетнее `config.yaml` (ADR-023) | `USER` |

Неизвестная роль (в env или `config.yaml`) — **ошибка конфигурации при
загрузке** (fail-closed, старт прерывается с понятным текстом): для прав доступа
недопустимо молча оставлять дефолт или урезать набор. Debug-ключи
(`SYNTH_AUTH_DEBUG`, тестовые пользователи), OIDC и service-key эта настройка
**не затрагивает** — у них свои роли.

```yaml
auth:
  apiKey: ""                       # SYNTH_API_KEY; передавать только env/секретом
  apiKeyRoles: ["USER"]            # SYNTH_API_KEY_ROLES; ADMIN — только явно
```

### Группы OIDC (`auth.oidc.groups`, `SYNTH_OIDC_GROUPS_*`, ADR-140)

Группы — **отдельная ось от ролей**. Роли (`ADMIN`/`USER`/`LEAD`/`AUDITOR`) — глобальные
права инстанса, приходят из `realm_access.roles` и фильтруются списком известных
(`KNOWN_ROLES`, верхний регистр). Группы — источник грантов **на проект**
(`group_members`): они приходят из claim'а IdP и **фильтруются allowlist'ом имён**.

| Поле / env | Назначение | По умолчанию |
|-----------|------------|--------------|
| `auth.oidc.groups.claim` | Имя claim'а с группами (верхнего уровня) | `groups` |
| `auth.oidc.groups.allow` | Allowlist имён групп: массив строк | `[]` (групп нет) |
| `SYNTH_OIDC_GROUPS_CLAIM` | То же через env — имя claim'а; приоритетнее `config.yaml` (ADR-023) | `groups` |
| `SYNTH_OIDC_GROUPS_ALLOW` | То же через env — csv (`synth-devs,synth-admins`): пробелы обрезаются, пустые элементы отброшены; приоритетнее `config.yaml` | `[]` (групп нет) |

```yaml
auth:
  oidc:
    groups:
      claim: "groups"              # SYNTH_OIDC_GROUPS_CLAIM
      allow:                       # SYNTH_OIDC_GROUPS_ALLOW (csv)
        - "synth-devs"
        - "synth-admins"
```

**Пустой allowlist — групп нет (fail-closed).** «Принять все» невозможно: claim из IdP не
является доверенным входом, а список допустимых имён задаёт оператор. Явно заданная env
(в т.ч. пустая) перекрывает `config.yaml` — иначе оператор не смог бы «выключить» группы.

Правила разбора: claim **верхнего уровня** (вложенные пути не разбираются), значения —
только строки (trim, дедуп, порядок claim'а сохраняется); claim отсутствует или это не
массив → групп нет; fallback `id_token` → `access_token`. Сверка с allowlist'ом —
**точная и регистрозависимая** (`Synth-Devs` ≠ `synth-devs`).

Разбор и применение — в [KEYCLOAK.md](KEYCLOAK.md) §2.5 (настройка Keycloak) и
[API_V2.md](API_V2.md) §5.14 (каталог групп).

### Клиенты OIDC (`auth.oidc.allowedAzp`, `SYNTH_OIDC_ALLOWED_AZP`)

В Keycloak `access_token.aud` обычно равно `account`, поэтому `aud` **не различает клиентов
realm'а**: без проверки `azp` токен того же realm, выданный другому клиенту, проходил
аутентификацию в API (находка аудита раунда 4 §7). Ключ `auth.oidc.allowedAzp` включает
проверку — и только когда список непуст.

| Поле / env | Назначение | По умолчанию |
|-----------|------------|--------------|
| `auth.oidc.allowedAzp` | Allowlist клиентов IdP (`azp`): массив `client_id` | `[]` (проверки `azp` нет) |
| `SYNTH_OIDC_ALLOWED_AZP` | То же через env — csv (`synth,synth-cli`): пробелы обрезаются, пустые элементы отброшены; явно заданная (в т.ч. пустая) env перекрывает `config.yaml` | `[]` (проверки `azp` нет) |

```yaml
auth:
  oidc:
    allowedAzp:            # SYNTH_OIDC_ALLOWED_AZP (csv)
      - "synth"
      - "synth-cli"
```

- **Пусто (дефолт) — проверки нет**: `iss`, подпись и `aud` проверяются, `azp` — нет. Поведение
  для существующих инсталляций не меняется ни на один отказ.
- **Непусто — `azp` обязан входить в список**, иначе аутентификация отклоняется; проверка
  применяется одинаково к `id_token` и `access_token`. **`azp` отсутствует — тоже отказ**
  (fail-closed): сверка с `aud` не закрыла бы находку — атака идёт именно токеном с `aud=account`.
- Отказ — штатный `401` (не `500`): UI/API — «не аутентифицирован», `POST /auth/login` и
  `GET /auth/callback` — `UNAUTHORIZED`.

Проверка выполняется в `OidcClient.verifyToken`/`verifyTokens`
(`packages/backend/src/auth/oidc.ts`); настройка и рекомендация — [KEYCLOAK.md](KEYCLOAK.md) §2.6.

### Env-оверрайды вложенных секций (ADR-023)

Скалярные ключи секций `events`, `scheduler`, `webhooks`, `decision`, `analytics`, `git`, `metrics`,
`terminal`, `questions`, `background`, `context`, `session`, `agents`, `tools`, `authority` можно задавать
переменными окружения — удобно для k8s (ConfigMap → env пода). Имя переменной
собирается по правилу **`SYNTH_<SECTION>_<KEY>`**, где camelCase ключа переводится в
SNAKE_CASE: `autoBind` → `SYNTH_EVENTS_AUTO_BIND`, `ephemeralTtl` →
`SYNTH_EVENTS_EPHEMERAL_TTL`, `keyRateLimitPerMinute` →
`SYNTH_EVENTS_KEY_RATE_LIMIT_PER_MINUTE`.

Применяются в одном месте — `loadConfig` (`packages/shared/src/config/env-overrides.ts`),
поверх `defaults` + `config.yaml` и **ниже** CLI-overrides: `CLI > env > config.yaml > defaults`.

- **boolean** — `true`/`1`/`false`/`0` (регистронезависимо);
- **number** — `Number()` с проверкой конечности;
- **string** — как есть (для строк из перечислений значение проверяет схема);
- пустая переменная → «не задано» (значение из `config.yaml`/defaults);
- нераспознанное значение → предупреждение в лог и игнор (без падения);
- неизвестные `SYNTH_*` игнорируются молча.

| Переменная | Тип | Ключ |
|-----------|-----|------|
| `SYNTH_EVENTS_ENABLED` | boolean | `events.enabled` |
| `SYNTH_EVENTS_DEFAULT_MODE` | string (`bound`/`ephemeral`) | `events.defaultMode` |
| `SYNTH_EVENTS_EPHEMERAL_TTL` | string | `events.ephemeralTtl` |
| `SYNTH_EVENTS_JOURNAL_RETENTION_DAYS` | number | `events.journalRetentionDays` |
| `SYNTH_EVENTS_KEY_RATE_LIMIT_PER_MINUTE` | number | `events.keyRateLimitPerMinute` |
| `SYNTH_EVENTS_DECISION_ROUTING` | boolean | `events.decisionRouting` |
| `SYNTH_EVENTS_AUTO_BIND` | boolean | `events.autoBind` |
| `SYNTH_EVENTS_AUTO_BIND_AGENT_TEMPLATE` | string | `events.autoBindAgentTemplate` |
| `SYNTH_SCHEDULER_ENABLED` | boolean | `scheduler.enabled` |
| `SYNTH_SCHEDULER_TICK_SEC` | number | `scheduler.tickSec` |
| `SYNTH_SCHEDULER_CATCH_UP` | string (`skip`/`once`) | `scheduler.catchUp` |
| `SYNTH_SCHEDULER_JOB_RETENTION_DAYS` | number | `scheduler.jobRetentionDays` |
| `SYNTH_WEBHOOKS_ENABLED` | boolean | `webhooks.enabled` |
| `SYNTH_WEBHOOKS_MAX_ATTEMPTS` | number | `webhooks.maxAttempts` |
| `SYNTH_WEBHOOKS_TIMEOUT_MS` | number | `webhooks.timeoutMs` |
| `SYNTH_WEBHOOKS_DELIVERY_RETENTION_DAYS` | number | `webhooks.deliveryRetentionDays` |
| `SYNTH_EGRESS_TOOLS_MODE` | string (`deny`/`allow`) | `egress.tools.mode` |
| `SYNTH_EGRESS_WEBHOOKS_MODE` | string (`deny`/`allow`/`off`) | `egress.webhooks.mode` |
| `SYNTH_EGRESS_LOG_ENABLED` | boolean | `egress.log.enabled` |
| `SYNTH_EGRESS_LOG_RETENTION_DAYS` | number | `egress.log.retentionDays` |
| `SYNTH_PROXY_ENABLED` | boolean | `proxy.enabled` |
| `SYNTH_PROXY_URL` | string | `proxy.url` |
| `SYNTH_PROXY_HTTP_PROXY` | string | `proxy.httpProxy` |
| `SYNTH_PROXY_HTTPS_PROXY` | string | `proxy.httpsProxy` |
| `SYNTH_PROXY_ALL_PROXY` | string | `proxy.allProxy` |
| `SYNTH_PROXY_NO_PROXY` | string (список через запятую) | `proxy.noProxy` |
| `SYNTH_PROXY_FALLBACK_DIRECT` | boolean | `proxy.fallbackDirect` |
| `SYNTH_PROXY_CONNECT_TIMEOUT_MS` | number | `proxy.connectTimeoutMs` |
| `SYNTH_PROXY_PASSWORD`, `SYNTH_PROXY_<NAME>_PASSWORD` | string (секрет) | пароль Basic-аутентификации прокси: `default` и именованные профили соответственно (в config не хранится) |
| `SYNTH_PROXY_TLS_CA_FILE` / `SYNTH_PROXY_TLS_CA_PEM` | ADR-099: CA к https-прокси (взаимоисключающи) | `proxy.tls` |
| `SYNTH_PROXY_TLS_CERT_FILE` / `SYNTH_PROXY_TLS_KEY_FILE` | ADR-099: mTLS к https-прокси | `proxy.tls` |
| `SYNTH_PROXY_TLS_REJECT_UNAUTHORIZED` | boolean | `proxy.tls.rejectUnauthorized` |
| `SYNTH_DECISION_ENABLED` | boolean | `decision.enabled` |
| `SYNTH_DECISION_PROVIDER` | string | `decision.provider` |
| `SYNTH_DECISION_MODEL` | string | `decision.model` |
| `SYNTH_DECISION_CONFIDENCE_THRESHOLD` | number | `decision.confidenceThreshold` |
| `SYNTH_DECISION_ESCALATION_PROVIDER` | string | `decision.escalationProvider` |
| `SYNTH_DECISION_ESCALATION_MODEL` | string | `decision.escalationModel` |
| `SYNTH_ANALYTICS_RETENTION_DAYS` | number | `analytics.retentionDays` |
| `SYNTH_GIT_CLONE_TIMEOUT_MS` | number | `git.cloneTimeoutMs` (ADR-076: предел `git clone`, мс; `0` — без таймаута) |
| `SYNTH_GIT_FETCH_TIMEOUT_MS` | number | `git.fetchTimeoutMs` (ADR-076: предел `git fetch`, мс; `0` — без таймаута) |
| `SYNTH_GIT_LOCAL_TIMEOUT_MS` | number | `git.localTimeoutMs` (ADR-076: предел локальных изменяющих git-тулов агента, мс; `0` — без таймаута) |
| `SYNTH_GIT_NETWORK_TIMEOUT_MS` | number | `git.networkTimeoutMs` (ADR-076: предел сетевых git-тулов агента, мс; `0` — без таймаута) |
| `SYNTH_QUESTIONS_TIMEOUT_MS` | number | `questions.timeoutMs` (этап 1 roadmap 0.12.4 — блок 3) |
| `SYNTH_QUESTIONS_RETENTION_DAYS` | number | `questions.retentionDays` (этап 1 roadmap 0.12.4 — блок 3) |
| `SYNTH_BACKGROUND_ENABLED` | boolean | `background.enabled` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_BACKGROUND_MAX_SUBAGENTS_PER_SESSION` | number | `background.maxSubagentsPerSession` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_BACKGROUND_MAX_PROCESSES_PER_SESSION` | number | `background.maxProcessesPerSession` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_BACKGROUND_MAX_RUNS_PER_SESSION` | number | `background.maxRunsPerSession` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_BACKGROUND_LOG_MAX_BYTES` | number | `background.logMaxBytes` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_BACKGROUND_RETENTION_DAYS` | number | `background.retentionDays` (этап 1 roadmap 0.12.4 — блок 4) |
| `SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS` | number | `agents.subagentMaxInputTokens` (предохранитель по объёму промпта саб-агента; `0` — без ограничения) |
| `SYNTH_AGENTS_SUBAGENT_DEPTH` | number | `agents.subagentDepth` (резерв: вложенность отключена правилом `task: deny`) |
| `SYNTH_RECOVERY_AUTO_RESUME` | boolean | `recovery.autoResume` (мастер-выключатель автовосстановления после рестарта; ADR-149) |
| `SYNTH_RECOVERY_MAX_ATTEMPTS` | number | `recovery.maxAttempts` (максимум автовосстановлений одного хода) |
| `SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES` | number | `recovery.crashLoop.windowMinutes` (окно детекта crash-loop) |
| `SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS` | number | `recovery.crashLoop.maxRestarts` (порог crash-loop в окне) |
| `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` | number | `limits.sessionOpsPerMinute` (лимит тяжёлых операций с сессиями — импорт/экспорт/форк/merge — в минуту на креденту; `0` — без ограничения) |
| `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` | number | `auth.sessionMaxAgeMinutes` (время жизни cookie-сессии, минуты; 1…525600; legacy-имя `SYNTH_SESSION_MAX_AGE` — алиас с однократным warn) |
| `SYNTH_LLM_MAX_TOKENS` | number | `llm.maxTokens` (лимит вывода по умолчанию; `0` — авто-дефолт ядра) |
| `SYNTH_LLM_DOOM_LOOP_MODE` | string (`soft`/`hard`) | `llm.doomLoop.mode` (реакция на повтор одного и того же вызова инструмента: `soft` — дефолт, сообщение `tool.doom_loop` и прогон продолжается; `hard` — терминальная остановка с причиной `internal`, продолжить может человек — «Продолжить»/resume; применяется при старте) |
| `SYNTH_LLM_QUEUE_WAIT_TIMEOUT_MS` | number | `llm.queueWaitTimeoutMs` (таймаут ожидания слота планировщика, мс; `0` — ждать до отмены; по истечении — `provider_busy`) |
| `SYNTH_LLM_BOOT_MAX_CONCURRENT_STARTS` | number | `llm.bootMaxConcurrentStarts` (сколько стартов очередей выполняется одновременно при восстановлении после старта; boot-throttle) |
| `SYNTH_CONTEXT_WINDOW_POLICY` | string (`off`/`warn`/`enforce`) | `context.windowPolicy` (политика ограничения контекстного окна; дефолт `warn`) |
| `SYNTH_SESSION_AUTO_TITLE_ENABLED` | boolean | `session.autoTitle.enabled` (мастер-выключатель авто-именования сессии) |
| `SYNTH_SESSION_AUTO_TITLE_DEFER_ON_CHATTER` | boolean | `session.autoTitle.deferOnChatter` (откладывать имя, если первая реплика — приветствие/смолток) |
| `SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS` | number | `session.autoTitle.maxAttempts` (максимум попыток по числу диалоговых реплик; 1..5) |
| `SYNTH_SESSION_AUTO_TITLE_MIN_SIGNAL_CHARS` | number | `session.autoTitle.minSignalChars` (длина текста, при которой реплика считается содержательной) |
| `SYNTH_TOOLS_OUTPUT_MAX_LINES` | number | `tools.outputMaxLines` (общий предел вывода инструментов, строк; ≥ 1) |
| `SYNTH_TOOLS_OUTPUT_MAX_BYTES` | number | `tools.outputMaxBytes` (общий предел вывода инструментов, байт; ≥ 1) |
| `SYNTH_METRICS_ENABLED` | boolean | `metrics.enabled` |
| `SYNTH_TERMINAL_ENABLED` | boolean | `terminal.enabled` (ADR-132; мастер-выключатель интерактивных терминалов) |
| `SYNTH_TERMINAL_AUTO_RESTORE` | boolean | `terminal.autoRestore` (ADR-132; восстановление терминалов из снимков после рестарта ядра) |
| `SYNTH_TERMINAL_IDLE_MINUTES` | number | `terminal.idleMinutes` (ADR-132; простой до закрытия терминала, минуты; 30..10080) |
| `SYNTH_TERMINAL_MAX_PER_PROJECT` | number | `terminal.maxPerProject` (ADR-132; предел живых терминалов на проект; 1..64) |
| `SYNTH_TERMINAL_MAX_PER_INSTANCE` | number | `terminal.maxPerInstance` (ADR-132; предел живых терминалов на инстанс; 1..256) |
| `SYNTH_TERMINAL_SHELL` | string | `terminal.shell` (ADR-132; имя программы или абсолютный путь оболочки, без пробелов) |
| `SYNTH_TERMINAL_AUDIT_INPUT` | boolean | `terminal.auditInput` (ADR-132; писать ли `terminal.input` в журнал исполнений команд) |
| `SYNTH_AUTHORITY_ENABLED` | boolean | `authority.enabled` (ADR-106; мастер-выключатель слоя полномочий) |
| `SYNTH_AUTHORITY_SHADOW` | boolean | `authority.shadow` (ADR-106; `true` — наблюдение, `false` — принуждение) |
| `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` | string (секрет) | `client_secret` OAuth-провайдера: `google` → `SYNTH_OAUTH_GOOGLE_CLIENT_SECRET` (в config не хранится; альтернатива — файл `{dataDir}/secrets/oauth/<provider>.client_secret`, см. ниже) |
| `SYNTH_OAUTH_PROVIDERS` | JSON-объект | `oauth.providers` — каталог OAuth-провайдеров (объектный env-оверрайд, ADR-105 Ф3; см. ниже) |
| `SYNTH_BOOTSTRAP_SERVICE_KEYS` | JSON-массив | `security.bootstrapServiceKeys` (объектный env-оверрайд, ADR-052/O1; см. ниже) |
| `SYNTH_TLS_CA_FILE` | ADR-099: путь к PEM-файлу доверенного CA (корпоративный CA); взаимоисключающ с `SYNTH_TLS_CA_PEM` | — |
| `SYNTH_TLS_CA_PEM` | ADR-099: PEM доверенного CA (например из Secret); взаимоисключающ с `SYNTH_TLS_CA_FILE` | — |
| `SYNTH_TLS_CERT_FILE` | ADR-099: путь к PEM-файлу клиентского сертификата (mTLS) | — |
| `SYNTH_TLS_KEY_FILE` | ADR-099: путь к PEM-файлу приватного ключа клиента (mTLS) | — |
| `SYNTH_TLS_REJECT_UNAUTHORIZED` | ADR-099: проверять сертификат сервера (`true`/`1`/`false`/`0`) | `true` |

> **Исключение — `ssh.mode` (PROP-124).** Переменная `SYNTH_SSH_MODE` **не входит** в
> реестр `ENV_OVERRIDES` (`packages/shared/src/config/env-overrides.ts`): режим читает
> дедикарованный резолвер core (`resolveSshMode`/`createLiveSshMode`,
> `packages/core/src/storage/runtime-settings.ts`) — как `SYNTH_EXECUTION_MODE`/
> `SYNTH_STORAGE_BACKEND`. Причина — **fail-closed**: невалидное значение должно обрывать
> старт, а не «предупреждение в лог + игнор», как у обычных env-оверрайдов.
> Следствие для диагностики: дамп `synth config show` показывает значение из
> `config.yaml` (секция `ssh`), а **эффективное** значение — по приоритету
> `env > runtime (UI) > config.yaml > default`; узнать его можно из
> `GET /api/v2/settings/ssh` (поле `source`).

`synth config show` по умолчанию **маскирует** секреты (`core.apiKey`,
`security.secretKey`, `remote.auth.apiKey`, `auth.oidc.clientSecret`,
`storage.postgres.password` и т.п. → `***`). Сырые значения выводит только явный
`--show-secrets` — такой вывод считается секретом и не должен попадать в журналы/CI.

### Env-переменные обслуживания (ADR-091)

Ключ шифрования архива бэкапа — **внешний ключ оператора** (не мастер-ключ инстанса).
Резолвится для `synth backup --encrypt` и `synth restore <archive>.tar.gz.enc`; приоритет:
флаг `--key-file` > `SYNTH_BACKUP_KEY_FILE` > `SYNTH_BACKUP_KEY` (32 байта в base64 или 64
hex-символа). Ключ не логируется и не попадает в аудит; храните его отдельно от архива.

| Переменная | Назначение |
|-----------|------------|
| `SYNTH_BACKUP_KEY` | Ключ шифрования архива бэкапа (32 байта base64 / 64 hex), ADR-091 |
| `SYNTH_BACKUP_KEY_FILE` | Путь к файлу с ключом шифрования архива (приоритетнее `SYNTH_BACKUP_KEY`), ADR-091 |
| `SYNTH_RESTART_MODE` | ADR-092: graceful restart из UI — `disabled` (default) \| `process` (выход с кодом 75, поднимает супервизор) \| `supervisor` (локальный `scripts/dev.sh`). CLI `synth serve --restart-mode` приоритетнее env; неизвестное значение → `disabled` + предупреждение |

Пример:

```bash
SYNTH_WEBHOOKS_ENABLED=true \
SYNTH_EVENTS_AUTO_BIND=true \
SYNTH_EVENTS_EPHEMERAL_TTL=15m \
SYNTH_SCHEDULER_TICK_SEC=30 \
synth serve
```

Ключи-объекты и массивы (`events.allowedSources`, `events.identityMap`,
`events.dedupStore`, `scheduler.leaderElection`, `mcp.servers`, …) env-оверрайдов не
имеют — задаются в `config.yaml` (или через runtime-API, где он есть).

### Перезапуск инстанса (ADR-092)

`POST /api/v2/maintenance/restart {confirm:true}` (ADMIN) не перезапускает процесс «изнутри», а
выполняет **graceful shutdown с кодом 75** (`EX_TEMPFAIL`); поднять процесс заново должен супервизор.
Режим — `SYNTH_RESTART_MODE` (CLI `synth serve --restart-mode` приоритетнее env):

| Режим | Что делает | Для чего |
|---|---|---|
| `disabled` (default) | `GET /restart` → `supported:false`, `POST` → 409 `RESTART_UNSUPPORTED` | одиночный `synth serve` без супервизора (systemd `Restart=on-failure` — отдельно) |
| `process` | выход с кодом 75; перезапускает внешний супервизор | K8s (Deployment `restartPolicy: Always`), Docker (`restart: unless-stopped`), systemd (`Restart=on-failure`), pm2 |
| `supervisor` | то же, но локальный `scripts/dev.sh` сам поднимает процесс | dev-окружение |

Деплой-дефолты: Helm-чарт — `backend.restartMode: process` (+ env `SYNTH_RESTART_MODE`), Docker Compose —
`restart: unless-stopped` + `SYNTH_RESTART_MODE=process`, `scripts/dev.sh` — `supervisor`, bare
`synth serve` — `disabled`.

**Локальный инстанс на машине разработчика (`systemd --user`)** — штатный путь `synth service install`
([ADR-134](./arch_decisions/adr-134-instance-service-systemd-user.md)). Команда пишет unit
`~/.config/systemd/user/synth.service` из фиксированного шаблона (в нём уже
`Environment=SYNTH_RESTART_MODE=process`, `Restart=on-failure`, `RestartForceExitStatus=75`,
`RestartSec=3`, `KillMode=mixed`, `TimeoutStopSec=30`), env-файл `~/.config/synth/service.env`
(0600, без секретов) и включает автозапуск:

```bash
synth service install --port 4300 --home ~/synth-instance   # либо --data-dir <dir>
synth service status --json
synth service logs -f
```

`--print-unit` только печатает unit, `--dry-run` — план и unit; оба ничего не пишут и не вызывают
`systemctl`. `--no-autostart`/`--no-start`/`--no-linger` отключают соответствующие шаги. Гибрид —
`--connect <url>`: токенов в unit нет, нужны сохранённые credentials после ручного
`synth connect --backend <url>` (device flow). Чужой unit без маркера
`Managed by synth service install` не перезаписывается (`--force`).

Ручной unit — **только фоллбек**, если `synth service` недоступна (unit при этом вне управления
команды, маркер не ставится):

```ini
[Service]
ExecStart=/usr/bin/synth serve --restart-mode process
Restart=on-failure        # код 75 — «временно не могу», unit поднимется
RestartSec=3
```

**Multi-replica:** endpoint перезапускает только тот процесс/pod, который обработал запрос; для всего
Deployment — `kubectl rollout restart deployment/<release>-synth-backend` (или `helm rollback`).
Активные стримы и in-flight запросы на перезапускаемом процессе прерываются; запрос пишется в аудит
`restart.requested`. UI ждёт смены `startedAt` в `GET /health` (до 90 с), затем перезагружается.

`GET /health` и `GET /api/v2/health` отдают аддитивное поле `startedAt` (ISO) — метка старта процесса.

### Обновления (ADR-133)

Каналы обновлений и фоновая проверка версии `@itphx/synth`. Канал **выводится из
установленной версии** (`-beta.` в версии ⇒ `beta`, иначе `stable`), файла-маркера нет;
`updates.channel` — необязательный override. Источники — по каналу: `stable` читает
dist-tag `latest` из npmjs, `beta` — dist-tag `beta` из npm-реестра Gitea. **Бета-реестр
читается без токена** — токен (`GITEA_NPM_TOKEN`) нужен только публикации, а не проверке
обновлений или установке из публичного реестра.

| Ключ | Тип / значения | Дефолт | Назначение |
|------|----------------|--------|------------|
| `updates.check` | boolean | `false` | Автопроверка в фоне (**выключена по умолчанию** — офлайн-инстанс не шумит запросами) |
| `updates.channel` | `auto` \| `stable` \| `beta` | `auto` | Канал: `auto` — по установленной версии (`-beta.` ⇒ beta) |
| `updates.intervalHours` | целое ≥ 1 | `24` | TTL успешной проверки (кэш `{dataDir}/update-check.json`, по каналам); запись с ошибкой живёт **1 ч** |
| `updates.stableRegistry` | URL | `https://registry.npmjs.org` | Реестр стабильного канала (dist-tag `latest`) |
| `updates.betaRegistry` | URL | `https://git.itphx.ru/api/packages/itphx/npm/` | Реестр бета-канала (dist-tag `beta`; чтение без токена) |

```yaml
updates:
  # Автопроверка выключена по умолчанию; явная проверка работает всегда.
  check: false
  # auto — канал по установленной версии (-beta. ⇒ beta), либо stable/beta.
  channel: auto
  # TTL успешной проверки, часы; ошибка кэшируется на 1 ч.
  intervalHours: 24
  stableRegistry: https://registry.npmjs.org
  betaRegistry: https://git.itphx.ru/api/packages/itphx/npm/
```

Env-переменные (приоритет **env > runtime(UI) > config.yaml > default**):

| Переменная | Ключ |
|------------|------|
| `SYNTH_UPDATES_CHECK` | `updates.check` (`true`/`false`; при заданном env запись из UI → 409 `CONFLICT`, `envLocked: true`) |
| `SYNTH_UPDATES_CHANNEL` | `updates.channel` |
| `SYNTH_UPDATES_INTERVAL_HOURS` | `updates.intervalHours` |
| `SYNTH_UPDATES_STABLE_REGISTRY` | `updates.stableRegistry` |
| `SYNTH_UPDATES_BETA_REGISTRY` | `updates.betaRegistry` |

Runtime-тумблер автопроверки (`check`) — раздел UI «Обновления» / `GET|PUT|DELETE
/api/v2/settings/updates`; применяется **сразу** (планировщик перечитывает значение на
каждом тике), `restartRequired: false`. Включение после старта работает и при
изначально выключенной проверке: планировщик держит таймеры, пока передан порт
runtime-настроек, а выключенный тик запросов не делает. **Включение тумблера запускает
проверку немедленно** (фоном, без ожидания ответа), а время последней проверки
(`lastCheck`, без учёта TTL) видно в админ-разделе «Панель управления» → «Обновления».
Канал и реестры — из `config.yaml`/env (runtime меняет только `check`).

**Явная проверка кэш игнорирует всегда:** `synth update --check`, `GET
/api/v2/updates/check?force=1`, кнопка «Проверить» в UI. Сетевая ошибка в явном режиме —
`502 UPDATE_CHECK_FAILED`; в фоне — тихая запись с `error` на 1 ч.

**Требование к установке (self-update):** только **user-level npm prefix** — `npm prefix -g`
должен лежать внутри `$HOME`. Системная/root-установка не трогается: CLI-предпросмотр
отказывает до запуска npm, API `POST /api/v2/updates/apply` отвечает `409
UPDATE_UNSUPPORTED` с причиной. В Docker/Helm/managed self-update запрещён по той же
причине (обновление выполняется образом/выпуском), независимо от prefix.

## config.yaml

Каскадный поиск (от высшего приоритета к низшему):

1. `--config` CLI-флаг или `SYNTH_CONFIG` env var
2. `<home>/config.yaml`, если задан `--home`/`SYNTH_HOME` (ADR-079; при отсутствии файла дефолты, без отката к XDG)
3. `./synth.config.yaml` (CWD)
4. `./config.yaml` (CWD)
5. `~/.config/synth/config.yaml` (пользовательский)
6. `/etc/synth/config.yaml` (системный)

Найденный файл сливается с дефолтами (`deepMerge`), затем применяются env-оверрайды (ADR-023) и CLI-overrides. Реализация: `loadConfig` в `packages/shared/src/config/loader.ts`, `findConfigPath` в `resolve.ts`.

### Пример (реальная схема)

Источник истины — zod-схемы в `packages/shared/src/config/types.ts`. Ниже ключевые секции с дефолтами:

```yaml
server:
  host: "0.0.0.0"
  port: 5000
  corsOrigin: "http://localhost:5002"
  allowedOrigins: []

storage:
  dataDir: "/var/synth/data"      # каталог данных вне репозитория
  backend: "file"                 # ADR-096: физический backend хранения — file (JSON-файлы с атомарной записью,
                                  # дефолт) | memory (in-memory, данные НЕ сохраняются — герметичные тесты/эмуляция)
                                  # | postgres (ADR-097: опциональный драйвер @itphx/synth-storage-postgres);
                                  # SYNTH_STORAGE_BACKEND
  postgres:                       # ADR-097: параметры PostgreSQL (используются при backend: postgres)
    # dsn: "postgres://synth@db:5432/synth"   # строка подключения; задана — приоритетнее host/port/database/user
    host: ""                      # SYNTH_POSTGRES_HOST
    port: 5432                    # SYNTH_POSTGRES_PORT
    database: ""                  # SYNTH_POSTGRES_DATABASE
    user: ""                      # SYNTH_POSTGRES_USER
    schema: ""                    # SYNTH_POSTGRES_SCHEMA — namespace таблиц драйвера
    ssl: false                    # SYNTH_POSTGRES_SSL — legacy: требовать TLS (только если sslmode не задан)
    sslmode: ""                   # ADR-099: disable | require | verify-full (verify-ca — алиас);
                                  # CA/mTLS — из security.tls; SYNTH_POSTGRES_SSLMODE; TLS-параметры в dsn запрещены
    poolMax: 10                   # SYNTH_POSTGRES_POOL_MAX — максимальный размер пула
    startupWaitMs: 60000          # A1: бюджет ожидания БД на старте (backoff 500→8000 мс),
                                  # затем exit 69 (супервизор поднимает процесс); 0 — не ждать;
                                  # SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS (короткое имя
                                  # SYNTH_STORAGE_STARTUP_WAIT_MS — тоже принимается)
    # ПАРОЛЬ здесь НЕ хранится (инвариант 13): env SYNTH_POSTGRES_PASSWORD или файл
    # {dataDir}/secrets/postgres-password.
  # ⚠️ `degradedMode` УСТАРЕЛ (A1 «Старт без БД»): неявного файлового fallback больше нет —
  # недоступная БД даёт exit 69 и рестарт супервизором. Ключ читается с warn и игнорируется.
  # degradedMode: "fallback-file"
  fallbackDir: ""                 # ADR-098/A1: каталог ТОЛЬКО для режима восстановления
                                  # (`synth serve --recovery` / SYNTH_STORAGE_RECOVERY=1),
                                  # read-only; пусто — {dataDir}/fallback; SYNTH_STORAGE_FALLBACK_DIR
  lostConnectionRestartAfterMs: 120000  # A2: связь с БД пропала на живом процессе — через сколько мс
                                  # перезапустить процесс (exit 69); 0 — не перезапускать;
                                  # SYNTH_STORAGE_LOST_CONNECTION_RESTART_MS
  workspacesRoot: ""              # если пусто — {dataDir}/workspaces; SYNTH_WORKSPACES_ROOT
  defaultWorkspace: ""            # если пусто — {dataDir}/workspaces/default; SYNTH_DEFAULT_WORKSPACE
  workspaceOutsideRoot: ""        # ADR-075: политика для абсолютного workspace вне workspacesRoot
                                  # confirm | deny; пусто — дефолт по режиму (standalone — confirm,
                                  # managed — deny); SYNTH_WORKSPACE_OUTSIDE_ROOT
  maxUploadBytes: 104857600       # лимит загрузки файла /api/v2/fs/upload, байт (>=1024, <=2 ГиБ);
                                  # не задано — 100 МиБ; SYNTH_MAX_UPLOAD_BYTES
  maxReadBytes: 5242880           # лимит чтения файла /api/v2/fs/read, байт (>=1024, <=512 МиБ);
                                  # не задано — 5 МиБ; SYNTH_MAX_READ_BYTES
  maxPreviewBytes: 104857600      # лимит предпросмотра файла /api/v2/fs/raw (медиа), байт
                                  # (>=1024, <=512 МиБ); не задано — 100 МиБ;
                                  # SYNTH_MAX_PREVIEW_BYTES

execution:                         # ADR-077: топология исполнения (параметр запуска, инвариант 24)
  mode: "inline"                  # inline (по умолчанию) | remote; SYNTH_EXECUTION_MODE;
                                  # CLI-флаг --execution-mode важнее env; неверное значение — fail-closed
  remote:
    url: []                       # список адресов исполнителей; SYNTH_EXECUTION_REMOTE_URL (через запятую);
                                  # пусто при mode=remote — fail-closed на старте
    timeoutMs: 30000              # таймаут exec-вызова; SYNTH_EXECUTION_TIMEOUT_MS
    concurrency: 8                # лимит одновременных exec-вызовов; SYNTH_EXECUTION_CONCURRENCY
                                  # (дефолт — число CPU процесса)
    failMode: "fail"              # fail (fail-closed) | inline-fallback (только явной настройкой);
                                  # SYNTH_EXECUTION_FAIL_MODE
    tokenSecret: ""               # путь/ссылка на токен исполнителя (НЕ значение — инвариант 13);
                                  # SYNTH_EXECUTION_TOKEN
    browserProfile: "browser"     # профиль пула класса browser (свой образ/браузер; не наследует
                                  # defaultProfile); SYNTH_EXECUTION_BROWSER_PROFILE
    browserProfiles: []           # явный каталог БРАУЗЕРНЫХ профилей (пусто → [browserProfile]);
                                  # имена исключаются из exec-каталога; SYNTH_EXECUTION_BROWSER_PROFILES
    browserMcpServer: "playwright-mcp"  # имя MCP-сервера браузера в поде (встроенные browser_*;
                                        # совпадает с дефолтом образа исполнителя);
                                        # SYNTH_EXECUTION_BROWSER_MCP_SERVER
    browserTimeoutMs: 120000           # таймаут одного вызова браузерного MCP-инструмента, мс;
                                        # у тулов переопределяется параметром `timeout`;
                                        # потолок 600000 — выше значение = ошибка конфигурации;
                                        # SYNTH_EXECUTION_BROWSER_TIMEOUT_MS
    provider: "static"            # static (пулы из конфигурации) | http (provisioner пулов);
                                  # SYNTH_EXECUTION_PROVIDER
    provisioner:                  # параметры provisioner'а пулов (нужны при provider: http)
      url: ""                     # адрес provisioner'а; пусто при provider: http — fail-closed на старте;
                                  # SYNTH_EXECUTION_PROVISIONER_URL
      tokenSecret: ""             # путь/ссылка на токен provisioner'а (НЕ значение — инвариант 13);
                                  # SYNTH_EXECUTION_PROVISIONER_TOKEN
      timeoutMs: 150000           # таймаут обращения к provisioner'у (120 с ожидания пода + запас); SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS

ssh:                             # PROP-124: режим работы инстанса с SSH-ключами
  mode: "tools"                  # tools (по умолчанию, fail-closed) | agent (эфемерный ssh-agent);
                                  # SYNTH_SSH_MODE; неверное значение env — ошибка на старте

auth:
  debugMode: false                # SYNTH_AUTH_DEBUG
  apiKeyRoles: ["USER"]           # SYNTH_API_KEY_ROLES: роли единого API-ключа (по умолчанию USER, не ADMIN)
  sessionMaxAgeMinutes: 1440      # время жизни cookie-сессии, минут (1…525600); runtime-настраивается из UI:
                                  # «Безопасность» → «Время жизни сессии» (`/api/v2/settings/auth`);
                                  # SYNTH_AUTH_SESSION_MAX_AGE_MINUTES (минуты) — legacy managed-имя
                                  # SYNTH_SESSION_MAX_AGE остаётся алиасом с однократным warn;
                                  # приоритет env > runtime > config > 1440; применяется к новым логинам
  # oidc: { enabled: false, issuer: "", clientId: "", clientSecret: "", redirectUri: "http://localhost:5002/auth/callback", cliClientId: "synth-cli" }
  # oidc.allowedAzp: []           # allowlist клиентов IdP (azp) — SYNTH_OIDC_ALLOWED_AZP (csv);
                                  # пусто — проверки azp нет (прежнее поведение, аудит раунда 4 §7)
  # oidc.groups: { claim: "groups", allow: [] }   # ADR-140: группы (claim + allowlist); пустой allowlist — групп нет

llm:
  defaultProvider: ""             # fallback: пусто — админ настраивает сам; runtime-пара «провайдер + модель»
  defaultModel: ""                # задаётся в UI «Модели» (`/api/v2/settings/default-model`) и приоритетнее config
  maxRetries: 3
  timeout: 60
  maxTokens: 32768                # SYNTH_LLM_MAX_TOKENS: лимит вывода по умолчанию для новых сессий и
                                  # моделей без `maxOutputTokens` (0 — авто-дефолт ядра); каталог модели — кап,
                                  # у reasoning-моделей (deepseek, minimax) действует пол 8192;
                                  # при известном окне лимит ещё ужимается свободным местом
                                  # (адаптивный outputLimit: headroom 1 %, минимум 1024, потолок 256000)
  cache: "auto"                   # ADR-070: политика prompt-cache — auto (маркеры/ключ) | none (отключить);
                                  # применяется в провайдерах (Anthropic cache_control, OpenAI prompt_cache_key)
  doomLoop:
    mode: "soft"                  # SYNTH_LLM_DOOM_LOOP_MODE: реакция на doom-loop (N одинаковых вызовов
                                  # инструмента подряд, N=3): soft — сообщение tool.doom_loop, прогон
                                  # продолжается (дефолт, прежнее поведение); hard — остановка хода
                                  # (stop_reason internal, retryable) с возможностью продолжить
  defaultConcurrency:             # планировщик обращений к провайдерам: лимит ОДНОВРЕМЕННЫХ LLM-запросов
    ollama: 1                     # по типу провайдера (ключ — `ProviderConfig.type`). Запись провайдера
                                  # `ProviderConfig.concurrency` (1…64) приоритетнее. `0`/неизвестный тип —
                                  # без ограничения; ключ «физической» модели — provider:model:num_ctx
                                  # (смена num_ctx перезагружает веса локального раннера). Только config.yaml:
                                  # у записи «тип → лимит» нет плоского env-представления
  queueWaitTimeoutMs: 300000      # SYNTH_LLM_QUEUE_WAIT_TIMEOUT_MS: сколько ждать слот в очереди, мс
                                  # (0 — ждать до отмены). По истечении — ошибка `provider_busy`
                                  # (восстановимая: ретраи хода её подхватывают); «Стоп»/прерывание
                                  # снимают ожидание раньше
  bootMaxConcurrentStarts: 4      # SYNTH_LLM_BOOT_MAX_CONCURRENT_STARTS: сколько стартов очередей
                                  # выполняется одновременно при восстановлении после старта
                                  # (boot-throttle: остальные — следующими тиками; семантика
                                  # восстановления не меняется)

core:
  port: 4300
  apiKey: ""                      # пусто → synth serve генерирует ключ в {dataDir}/secrets/api-key (0600)

ui:
  port: 5002
  backendUrl: "http://localhost:5000"
  theme: "synthesis"
  themeMode: "system"
  locale: "ru"

i18n:
  defaultLanguage: "ru"
  supportedLanguages: ["ru", "en"]

session:
  planMode: "auto"                # строгость цикла Plan→Build: auto | strict | off
  autoTitle:                      # авто-именование сессии (см. «Авто-заголовок сессии (session.autoTitle)»)
    enabled: true                 # мастер-выключатель; SYNTH_SESSION_AUTO_TITLE_ENABLED
    deferOnChatter: true          # откладывать имя, если первая реплика — приветствие/смолток;
                                  # SYNTH_SESSION_AUTO_TITLE_DEFER_ON_CHATTER
    maxAttempts: 2                # максимум попыток (по числу диалоговых реплик), 1..5;
                                  # SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS
    minSignalChars: 30            # длина текста, при которой реплика считается содержательной;
                                  # SYNTH_SESSION_AUTO_TITLE_MIN_SIGNAL_CHARS

mcp:
  policy: "auto"                  # ADR-071 §2.3: политика включения MCP-инструментов
                                  # consistency | available | auto (дефолт auto)
                                  # независима от tools.policy; per-session override: session.settings.mcpPolicy
  # servers — см. packages/shared/src/config/types.ts
  #   auth: { kind: "credential", credentialId: "extc_…" } — ссылка на внешний
  #   доступ (ADR-105 Ф0): коннектор авторизуется токеном из слоя доступов,
  #   сам токен в конфиге/реестре не лежит (доступ — в {dataDir}/secrets/oauth/).
  #   Поле аддитивно: записи без auth валидны.
  # networkPolicy — адресная политика MCP {mode, list, exceptions} (тот же формат, что egress.*),
  # см. «Адресная политика исходящих запросов (`egress.*`, ADR-099)»

oauth:
  providers: {}                    # ADR-105 Ф3: каталог OAuth-провайдеров инстанса —
                                  # «имя → описание» (данные, без секретов);
                                  # подробности — «Каталог OAuth-провайдеров (`oauth.providers`, ADR-105 Ф3)»

tools:
  policy: "auto"                  # ADR-071 §2.3: политика включения ВСТРОЕННЫХ инструментов
                                  # consistency | available | auto (дефолт auto)
                                  # consistency — все определения + подсказки unavailable(mode|role);
                                  # available — только доступные тулы (экономия контекста);
                                  # auto — по провайдеру: локальные (ollama) → available, облачные → consistency.
                                  # Per-session override: session.settings.toolsPolicy.
  disabled:                       # ADR-071 §2.9: instance-wide отключение встроенных инструментов (ADMIN)
    capabilities: []              # группы ToolCapability (git, web, file_read, file_write, shell, mcp, ...)
    tools: []                     # отдельные тулы по имени (execute_shell, git_push, ...)
                                  # runtime (plan/todo/project/reference/classify) неотключаем
  outputMaxLines: 2000            # общий предел вывода тула, строк (≥ 1)
  outputMaxBytes: 51200           # общий предел вывода тула, байт (≥ 1)

router:
  enabled: true
  strategy: "auto"                # content | cost | content+cost | auto
  content:
    coding:   { provider: "", model: "" }
    chat:     { provider: "", model: "" }
    research: { provider: "", model: "" }
  escalation:
    enabled: true
    fallbackProvider: ""
    fallbackModel: ""
    maxRetries: 1
    checks: ["min_length", "constraint"]
    minLength: 10
  cost:
    enabled: false
    cheapProvider: ""
    cheapModel: ""
    expensiveProvider: ""
    expensiveModel: ""
    maxCheapTokens: 500
  subagent:                       # маршрутизация саб-агентов: provider/model пусты — наследуют основную пару
    enabled: true
    provider: ""
    model: ""

microFirst:
  enabled: false
  confidenceThreshold: 0.8
  rulesEnabled: true
  embeddingEnabled: false
  embedProvider: "ollama"
  embedModel: "local.nomic-embed-text:latest"
  microLlmProvider: ""            # провайдер micro-LLM-слоя (пусто — основной)
  microLlmModel: ""               # модель micro-LLM-слоя (пусто — основная)
  microLlmEnabled: false

llmGateway:
  enabled: true                   # дефолт всех профилей (ADR-147); false — явный opt-out
  inputMode: "obfuscate"          # obfuscate | block
  logPayloads: false
  payloadLogPath: ""              # путь JSONL полного лога; пусто → {dataDir}/audit/llm-payloads.jsonl
  rateLimit: { userPerMinute: 60, providerPerMinute: 120 }
  audit: { enabled: true, logPath: "" }   # logPath пуст → {dataDir}/audit/llm-gateway.jsonl

> Дефолт `llmGateway.enabled` — `true` для **всех профилей** (standalone, hybrid,
> backend/managed; ADR-147): обфускация секретов, аудит каждого запроса и rate limit работают
> «из коробки». Профильных различий и второй загрузки конфига в CLI больше нет
> (ADR-139 заменён ADR-147). Переопределение — `SYNTH_LLM_GATEWAY_ENABLED` / `config.yaml`;
> runtime-тумблер из UI («Безопасность → Шлюз безопасности», `settings.json`) применяется
> **поверх конфига** (выше `config.yaml` и env); загрузка конфига — по ADR-023:
> env > `config.yaml` > дефолт. Явное отключение работает как раньше. При выключенном
> шлюзе `/health` и `/ready` аддитивно отдают `llmGateway: "disabled"` и
> `warnings: ["llm-gateway-disabled"]` — это предупреждение, HTTP-код readiness не меняется.
>
> **Где живут замаскированные значения (ADR-151 шаг 4a).** Значения секретов живут
> **только в vault** (`{dataDir}/vault/*`, PostgreSQL — `vault_secrets`), а документ сессии
> хранит ссылки: `Session.obfuscationRefs` — `плейсхолдер → {scope, projectId, secretId}`
> (файл — `obfuscation_refs`, PostgreSQL — колонка `obfuscation_refs`, миграция `043`).
> Legacy-карта `Session.obfuscationMap` (`плейсхолдер → значение`) остаётся только для
> значений, задетектированных паттернами и отсутствующих в vault: другой записи для них нет.
> Подстановка значения — в точке потребления (инструменты, shell, MCP) через резолвер vault;
> кэш значений держится 60 с и инвалидируется событиями `mcp.updated`/`credentials.updated`.
> Секреты в конфигурации не настраиваются: записи создаются через UI/`/api/v2/secrets`,
> значения не возвращаются ни одним ответом.

decision:                         # ADR-084: decision-модели (System One: Clef/Jev/…)
  enabled: false                  # мастер-выключатель decision-слоя
  provider: ""                    # имя провайдера decision-типа (decision | systemone)
  model: ""                       # модель (напр. clef-flash)
  confidenceThreshold: 0.6        # порог уверенности (ниже — fail-safe fallback)
  escalationProvider: ""          # Ф6: провайдер тира эскалации (пусто — без эскалации)
  escalationModel: ""             # Ф6: модель тира эскалации (пусто — без эскалации)
  # Тир эскалации — вторая пара provider/model: единый каскад `primary → escalation`
  # (decision-cascade.ts) идёт дальше при низкой уверенности/ошибке основной модели.
  # Транспорт задаётся типом провайдера (decision → POST {base}/decisions,
  # systemone → POST {base}/v1/systemone); таймаут — свойством провайдера (timeout).

> Секция `decision` переопределяется в runtime через `GET/PUT/DELETE /api/v2/settings/decision`
> (live, без рестарта): значения сохраняются в `{dataDir}/settings.json` и применяются ко всем
> трём потребителям — микро-каскаду (`DecisionModel`), роутеру (`DecisionContentClassifier`) и
> маршрутизации внешних событий (`DecisionRuleProvider`, ADR-089); агрегатные метрики decision-слоя
> доступны через `GET/DELETE /api/v2/settings/decision/metrics`. Мутации в managed — ADMIN.

analytics:                        # ADR-102: аналитика и отчётность инстанса
  retentionDays: 400              # хранение суточных роллапов (UTC-дни; <= 0 — без ограничения)

permission:
  rules: {}                       # гранулярные permissions: allow/deny/ask per tool
  askTimeoutMs: 300000            # ожидание подтверждения `ask`, мс (300000 = 5 минут; 0 — без таймаута); по истечении — авто-отказ

security:
  promptInjection:
    enabled: true
    wrapContent: true
    mode: "flag"                  # flag | sanitize | block
  protectedPaths:
    enabled: true                 # единый слой protected-paths для файловых тулов И execute_shell
                                  # (definitions/protected-paths.json; отдельного shell-policy.json нет)
  obfuscation:                    # ADR-151 (фаза 4b): авто-захват задетектированных значений в vault
    autoCapture: "off"            # off | project | instance (дефолт off — значения в vault не пишутся)
    autoCaptureTtlDays: 30        # TTL авто-секрета, суток (0 — не чистить)
    autoCaptureLimitPerScope: 20  # сколько авто-секретов допустимо в одном скоупе
  tls:                            # ADR-099: доверие TLS/CA исходящих соединений (env SYNTH_TLS_*)
    caFile: ""                    # путь к PEM-файлу доверенного CA (корпоративный CA); взаимоисключающ с caPem
    # caPem: ""                   # PEM доверенного CA (например из Secret); взаимоисключающ с caFile
    certFile: ""                  # mTLS: путь к PEM-файлу клиентского сертификата
    keyFile: ""                   # mTLS: путь к PEM-файлу приватного ключа клиента
    rejectUnauthorized: true      # проверять сертификат сервера (по умолчанию true)
  secretKey: ""                   # ADR-076: мастер-ключ секретов at-rest (пусто → файл dataDir/secrets/master.key)
  bootstrapServiceKeys: []        # ADR-052/O1: installer service-key'и (label/secret/scopes/roles?) — см. ниже; обычно через env SYNTH_BOOTSTRAP_SERVICE_KEYS
  commandAudit:                   # ADR-136: append-only аудит исполнений execute_shell/sandbox_exec
    enabled: false                # мастер-выключатель; managed-профиль — true (env SYNTH_COMMAND_AUDIT_ENABLED)
    retentionDays: 30             # срок хранения журнала, дней (DELETE ?older_than_days)
    path: ""                      # пусто → {dataDir}/audit/commands.jsonl
  commandPolicy:                  # ADR-136b: зеркальный внешний чекер команд (опционален; выключен — прежнее поведение)
    enabled: false                # env SYNTH_COMMAND_POLICY_ENABLED; true без url — ошибка старта
    provider: "http"              # http | opa                (env SYNTH_COMMAND_POLICY_PROVIDER)
    url: ""                       # адрес чекера              (env SYNTH_COMMAND_POLICY_URL)
    tokenSecret: ""               # ПУТЬ к файлу bearer-токена, не значение (env SYNTH_COMMAND_POLICY_TOKEN)
    failMode: "open"              # closed | open; managed-профиль — closed (env SYNTH_COMMAND_POLICY_FAIL_MODE)
    timeoutMs: 2000               # таймаут запроса, мс        (env SYNTH_COMMAND_POLICY_TIMEOUT_MS)
    opaPath: "/v1/data/synth/exec/decision"  # provider: opa (env SYNTH_COMMAND_POLICY_OPA_PATH)

remote:                           # гибридный режим: локальный core + удалённый backend
  enabled: false
  backendUrl: "https://synth.k3s.itphx.loc"
  auth:
    type: device                  # device | api_key
    apiKey: ""
    issuer: "https://keycloak.itphx.loc/realms/synth"
    clientId: "synth"
  llm: "server"                   # server | local (по умолчанию server — централизация)
  worlds: { local: true, remote: true }
  credentialsPath: ""             # пусто → ~/.config/synth/credentials.json
  timeoutMs: 15000
```

Полный список полей (включая `logging`, `tsm`, `context`, `summarization`, `mcp`, `auth.oidc`) — в `packages/shared/src/config/types.ts`.

### Защита от prompt injection (`security.promptInjection`, ADR-146)

- `enabled` (по умолчанию `true`) — глобальный выключатель защиты: единый слой фильтрации контента
  инструментов (матрица доверия, экранирование маркеров блока, словарная детекция) **и** системный
  блок `content.rules` в промпте. Выключение снимает и то, и другое.
- `mode` (`flag` | `sanitize` | `block`, по умолчанию `flag`) — что делать при совпадении словаря
  `injection.{ru,en}`: `flag` — пометить WARN-строкой перед блоком, `sanitize` — заменить совпадения
  на `[redacted]`, `block` — не отдавать результат модели (`security.injection_blocked`,
  `isError: true`). Подделка маркера `[CONTENT END]` контент **не** блокирует: маркер экранируется, а
  факт помечается (`injection_marker_escaped`).
- `wrapContent` (по умолчанию `true`) — оборачивать результат тула в
  `[CONTENT | SOURCE: … | trust: …]`. **Только `config.yaml`**: это deployment-политика обёртки,
  runtime/UI её не перекрывает.

`enabled` и `mode` настраиваются в UI (Настройки → «Безопасность») и через
`GET/PUT/DELETE /api/v2/settings/security`; приоритет **env > runtime (`settings.json`/PG) >
`config.yaml` > default**; env — `SYNTH_SECURITY_PROMPT_INJECTION_ENABLED` /
`SYNTH_SECURITY_PROMPT_INJECTION_MODE` (невалидное значение — warn + игнор, fail-soft). Env-фиксация
проверяется **по полю**: `PUT`/`DELETE` по зафиксированному полю → `409 ENV_LOCKED` с `fields`, ни
одно поле запроса не применяется. Изменения применяются **live** (`restartRequired: false`), сброс
возвращает к `config.yaml`.

Устройство защиты (единый слой на все циклы Tool Use, матрица доверия, экранирование, advisory-скан
описаний MCP) — [ADR-146](./arch_decisions/adr-146-tool-content-filtering.md); контракт эндпоинта —
[docs/API_V2.md](./API_V2.md) §5.

### Авто-захват секретов обфускации (`security.obfuscation`, ADR-151 фаза 4b)

Слой обфускации LLM Gateway на каждом вызове ищет секреты паттернами
(`detectSecrets`). Если значения нет среди секретов, доступных сессии, оно
маскируется legacy-картой `obfuscationMap` — значение лежит в документе сессии.
Секция `security.obfuscation` разрешает вместо этого **создать запись vault**:
дальше значение маскируется ссылкой (`obfuscationRefs`), и в документе сессии
его нет ([ADR-151](./arch_decisions/adr-151-vault-secrets-layer.md)).

- `autoCapture` (`off` | `project` | `instance`, по умолчанию **`off`**) — где разрешено авто-создавать записи:
  - `off` — не создавать ничего (поведение до фазы 4b: значение остаётся в legacy-карте);
  - `project` — только в проектный скоуп сессии (`vault/project/<projectId>.json`); сессия **без** проекта
    не создаёт ничего ([ADR-040](./arch_decisions/adr-040-sessions-without-project.md));
  - `instance` — в instance-скоуп; в managed это привилегированный скоуп (`canUseSecret` отдаёт его только
    `ADMIN`/`LEAD`).
- `autoCaptureTtlDays` (по умолчанию `30`) — срок жизни **авто**-записей, суток; возраст считается от
  `lastUsedAt ?? createdAt`. `0` — **не чистить** (закрепить записи навсегда). Человеческих секретов TTL
  не касается никогда.
- `autoCaptureLimitPerScope` (по умолчанию `20`) — сколько авто-записей допустимо в одном скоупе
  (`instance` либо конкретный проект). Лимит исчерпан — запись не создаётся, в лог идёт `warn`
  **без значения** (значение остаётся в legacy-карте, секрет всё равно замаскирован). Считаются
  только записи с `createdBy: 'system:obfuscation'`.

Env-имена (приоритет [ADR-023](./arch_decisions/adr-023-configuration.md): env > `config.yaml` > дефолт;
runtime-настройки у секции нет — применяется при старте):

| Поле | Env (канон) | Алиас |
|---|---|---|
| `autoCapture` | `SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE` | `SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE` |
| `autoCaptureTtlDays` | `SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE_TTL_DAYS` | `SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS` |
| `autoCaptureLimitPerScope` | `SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE_LIMIT` | `SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE_LIMIT` |

Невалидное env-значение — warn + игнор (fail-soft, безопасный дефолт сохраняется). Эффективные значения
даёт `resolveObfuscationConfig`.

**Как выглядит запись.** Имя `auto-<8 hex sha256(значения)>`, вид `token`,
описание-пометка, `createdBy: 'system:obfuscation'` (в UI — бейдж «авто» и подсказка), ключ дедупликации
`kindSpec.fingerprint = sha256(значение)`. Значение в имя, журнал и предупреждения **не попадает**.
Повторное появление того же значения в том же скоупе новую запись не создаёт — переиспользуется ссылка
найденной (дедуп по `fingerprint`). Создание пишется в журнал security-политик (`scope: 'vault'`,
`action: 'create'`, `actor: 'system:obfuscation'`), удаление — `action: 'remove'`, `actor: 'system:gc'`.

**TTL-чистка.** Просроченные авто-секреты без ссылок удаляются проверкой `vault-auto-capture` команды
`synth doctor` (без `--dry-run` — фактически, с `--dry-run` — только отчёт «будет удалено: N»).
Ссылками считаются потребители двух видов:

- реестр MCP (`auth.kind: 'secret'`, `config.envSecrets`);
- **сессии** — обратный индекс `secretId` из `Session.obfuscationRefs` (`security/vault-refs.ts`,
  шов `collectSessionSecretRefs`). Собирается **только из метаданных** (лёгкий список сессий, история
  не читается); архивные сессии учитываются (архив — «сессия закрыта», а не «ссылки больше нет»).
  Ошибка источника не трактуется как «ссылок нет» — проверка тогда честно `skipped` (fail-open удалил
  бы живые записи).

> **Граница.** Индекс строится по ссылкам, а не по значениям: привязка «секрет → сессия» есть ровно
> там, где сессия уже получила плейсхолдер (ADR-151 шаг 4a). Удалить запись, на которую ссылается
> сессия, TTL-чистка не может; ручное удаление из раздела «Секреты» — может (и это осознанно:
> решает человек).

Секреты (значения) в vault — [ADR-151](./arch_decisions/adr-151-vault-secrets-layer.md); порт и API —
[docs/API_V2.md](./API_V2.md) §5.46.

### Хранилище и рабочий каталог (`storage.*`, ADR-075)

- `storage.dataDir` — корень данных (`SYNTH_DATA_DIR`; при `--home`/`SYNTH_HOME` — `<home>/data`, ADR-079).
- `storage.workspacesRoot` — корень каталогов workspace проектов; если не задан — `{dataDir}/workspaces` (`SYNTH_WORKSPACES_ROOT`). Managed-проекты создают workspace внутри него (авто-имя `slugify(name)` + суффикс `-2/-3…`); абсолютный путь внутри root нормализуется в относительный.
- `storage.defaultWorkspace` — рабочий каталог сессий без проекта; если не задан — `{dataDir}/workspaces/default` (`SYNTH_DEFAULT_WORKSPACE`). Runtime-override — `PUT /api/v2/settings/workspace`.
- `storage.workspaceOutsideRoot` — политика для абсолютного `project.workspace` вне `workspacesRoot` (`confirm` — подтверждение флагом `confirmOutsideRoot`, `deny` — запрет). Пусто (`''`) — не задано, эффективно `confirm` в standalone; managed-backend жёстко использует `deny`. Env `SYNTH_WORKSPACE_OUTSIDE_ROOT`, runtime — `GET/PUT/DELETE /api/v2/settings/workspace-policy` (managed — read-only).
- `storage.maxUploadBytes` — максимальный размер загрузки файла `POST /api/v2/fs/upload`, байт. Не задан — `104857600` (100 МиБ). Валидация (config.yaml): целое в границах `1024`…`2147483648` (2 ГиБ), иначе — ошибка конфигурации (`Невалидная конфигурация`); env-значение вне границ/не число — warn + фолбэк на config (fail-soft). Env `SYNTH_MAX_UPLOAD_BYTES`, резолвер `resolveMaxUploadBytes` (приоритет env > config > дефолт). Лимит проверяется до чтения тела (по `content-length` и размеру `File`) и повторно по фактическому размеру; превышение → `413 PAYLOAD_TOO_LARGE`. Тело по-прежнему буферизуется в память целиком (стриминговый лимит не реализован).
- `storage.maxReadBytes` — максимальный размер файла, отдаваемого `GET /api/v2/fs/read`, байт. Не задан — `5242880` (5 МиБ). Валидация (config.yaml): целое в границах `1024`…`536870912` (512 МиБ), иначе — ошибка конфигурации (`Невалидная конфигурация`); env-значение вне границ/не число — warn + фолбэк на config (fail-soft). Env `SYNTH_MAX_READ_BYTES`, резолвер `resolveMaxReadBytes` (приоритет env > config > дефолт; ADR-023). Размер файла известен из `stat` **до** чтения содержимого, поэтому содержимое в память не читается: файл больше лимита **или** бинарный → `413` с машинным кодом `FILE_TOO_LARGE` и `details: {maxReadBytes, size, reason}` (`reason`: `size`|`binary`). Применяется в обеих сборках (standalone/core и backend) — лимит передаётся в `createFsRoutes` (`FsRoutesOptions.maxReadBytes`) при сборке приложения.
- `storage.maxPreviewBytes` — максимальный размер файла, отдаваемого `GET /api/v2/fs/raw` (предпросмотр медиа/PDF), байт. Не задан — `104857600` (100 МиБ). Валидация (config.yaml): целое в границах `1024`…`536870912` (512 МиБ), иначе — ошибка конфигурации (`Невалидная конфигурация`); env-значение вне границ/не число — warn + фолбэк на config (fail-soft). Env `SYNTH_MAX_PREVIEW_BYTES`, резолвер `resolveMaxPreviewBytes` (приоритет env > config > дефолт; ADR-023). Проверяется по `stat` **до** чтения байт: файл больше лимита → `413` `FILE_TOO_LARGE` + `details: {maxPreviewBytes, size, reason: 'preview_size'}`. Лимит отдельный от `maxReadBytes`, потому что видео/аудио заметно крупнее текста; передаётся в `createFsRoutes` (`FsRoutesOptions.maxPreviewBytes`) в обеих сборках.

### Backend хранения (`storage.backend`, ADR-096)

- `storage.backend` — физический backend хранения: `file` (JSON-файлы с атомарной записью tmp→rename, [ADR-005](./arch_decisions/adr-005-json-storage.md); по умолчанию), `memory` (in-memory, данные **не** сохраняются на диск — для герметичных тестов и эмуляции) или `postgres` (PostgreSQL; опциональный in-tree драйвер `@itphx/synth-storage-postgres`, [ADR-097](./arch_decisions/adr-097-storage-provider-class.md)). Домен работает через доменные порты, backend взаимозаменяем ([ADR-096](./arch_decisions/adr-096-storage-layer.md)); любой backend обязан пройти контрактный suite `packages/core/src/storage/contract/*`.
- **Приоритет** ([ADR-023](./arch_decisions/adr-023-configuration.md)): env `SYNTH_STORAGE_BACKEND` > `config.storage.backend` > `file`. Некорректное значение (не `file`/`memory`/`postgres`) — warn и фолбэк на config/дефолт (fail-soft); неизвестное **явное** значение в самом `resolveStorageBackend` — **fail-closed** (ошибка, а не тихий уход на файлы). Резолвер — `resolveStorageBackend` (`@itphx/synth-shared/config`); выбор применяется в точке сборки `StorageContext` (`createStorageContextAsync`/`buildStorageContext`; синхронный `createStorageContext` для `postgres` бросает).
- `memory` печатает предупреждение `storage.backend=memory: данные не сохраняются на диск` — режим **не для прода** (только тесты/эмуляция).
- `postgres` требует установленного драйвера (`@itphx/synth-storage-postgres`, ставится в комплекте `@itphx/synth`; `pg` — optional-зависимость драйвера) и доступной БД. Драйвер применяет/проверяет **свою** схему БД (`synth_schema_migrations`, инлайн-SQL-миграции) — отдельно от `meta.json`/`synth migrate` (ADR-092); «схема БД новее драйвера» — fail-closed.

### PostgreSQL (`storage.postgres`, ADR-097)

Секция используется при `storage.backend: postgres`. Источник истины — `postgresStorageConfigSchema` (`packages/shared/src/config/types.ts`); резолвер — `resolvePostgresConfig` (env `SYNTH_POSTGRES_*` > `config.storage.postgres`; [ADR-023](./arch_decisions/adr-023-configuration.md)).

| Поле | Env | Назначение |
|------|-----|------------|
| `dsn` | `SYNTH_POSTGRES_DSN` | Строка подключения `postgres://…`; задана — приоритетнее `host`/`port`/`database`/`user` |
| `host` | `SYNTH_POSTGRES_HOST` | Хост сервера БД |
| `port` | `SYNTH_POSTGRES_PORT` | Порт (1–65535) |
| `database` | `SYNTH_POSTGRES_DATABASE` | Имя базы |
| `user` | `SYNTH_POSTGRES_USER` | Пользователь |
| `schema` | `SYNTH_POSTGRES_SCHEMA` | Схема БД (namespace таблиц драйвера; по умолчанию — первая в `search_path`) |
| `sslmode` | `SYNTH_POSTGRES_SSLMODE` | TLS-режим: `disable` / `require` / `verify-full` (`verify-ca` — алиас `verify-full`); приоритетнее legacy `ssl` ([ADR-099](./arch_decisions/adr-099-egress-tls-trust.md)) |
| `ssl` | `SYNTH_POSTGRES_SSL` | Legacy-флаг TLS (`true`/`false`); применяется, только если `sslmode` не задан |
| `poolMax` | `SYNTH_POSTGRES_POOL_MAX` | Максимальный размер пула соединений (по умолчанию `10`) |

- **Пароль** в секции **не хранится** (инвариант 13). Источник — env `SYNTH_POSTGRES_PASSWORD` > файл `{dataDir}/secrets/postgres-password` (резолвер `resolvePostgresPassword`); рекомендуется k8s Secret → env.
- Невалидные числовые/boolean env-значения — ошибка резолвинга с внятным сообщением (не «тихо как есть»).
- Контракт драйвера и схема БД — `packages/storage-postgres/AGENTS.md`; критерий приёмки — suite `packages/core/src/storage/contract/*` (прогон против живой БД по env `SYNTH_TEST_POSTGRES_DSN`).

### TLS соединения с PostgreSQL (`storage.postgres.sslmode`, ADR-099 × ADR-097)

Источник истины для TLS-политики — `storage.postgres.sslmode`; CA и клиентские сертификаты (mTLS) берутся из **общей** секции `security.tls` (см. ниже). Резолвер режима — `normalizePostgresSslMode`, сборка `ssl`-опций `pg` — `buildPostgresSslOptions` (`packages/shared/src/config/tls.ts`).

| `sslmode` | Что делаем |
|---|---|
| не задано | Прежнее поведение: legacy-поле `ssl` (`true`/`false`) либо дефолт `pg` — соединение **без TLS** (dev/совместимость) |
| `disable` | TLS выключен явно (`ssl: false`); CA/mTLS игнорируются |
| `require` | Шифрование **без** проверки сертификата сервера (`rejectUnauthorized: false`); mTLS (`cert`/`key` из `security.tls`) добавляется, если задан |
| `verify-full` | Проверка сертификата сервера по CA из `security.tls` (`rejectUnauthorized: true` + `ca`); mTLS — если задан; для non-IP хоста без DSN проставляется `servername` (SNI) |
| `verify-ca` | **Алиас** `verify-full` (нормализуется с предупреждением: `pg-connection-string` трактует его как `verify-full`, проверка имени хоста включена) |

- **Fail-closed:** `verify-full` без сконфигурированного CA (`security.tls.caFile`/`caPem`) → ошибка конфигурации (никакого тихого `rejectUnauthorized: false` — иначе проверка сертификата сервера невозможна). mTLS требует **оба** файла — `certFile` и `keyFile`.
- **TLS-параметры в DSN запрещены.** Строка подключения `storage.postgres.dsn` не должна нести `sslmode`/`sslrootcert`/`sslcert`/`sslkey`/`ssl`/`sslnegotiation`/`uselibpqcompat`: драйвер `pg` накладывает распарсенный DSN **поверх** явного конфига (`Object.assign({}, config, parse(connectionString))`) и молча перекрывает `ssl`-объект — вплоть до отключения TLS. Обнаружение → ошибка конфигурации: `TLS-параметры в DSN запрещены (обнаружено: …). … задайте их только в storage.postgres.sslmode + security.tls` (`assertNoDsnTlsParams`, `packages/storage-postgres/src/pool.ts`). Проверяются и URL-форма (`?sslmode=…`), и libpq-подобная (`sslmode=…`).
- **TLS применяется при старте** (live-переключения нет): изменения — в т.ч. сохранённые из UI в `security-tls.json` — вступают в силу после рестарта.

### Недоступная БД на старте: ожидание, отказ, режим восстановления (A1, ADR-098)

Если выбран `postgres`, но БД недоступна на старте (типовой случай — машина перезагрузилась,
контейнер Postgres поднимается позже сервиса), сервис **ждёт БД**, а затем **честно падает**:
тихого ухода на файловое хранилище больше **нет** (иначе UI открывался бы на пустом инстансе —
«сессии исчезли», а любое действие отдавало `503`).

1. **Ожидание с backoff.** Повторные попытки подключения: паузы `500 → 1000 → 2000 → 4000 → 8000` мс
   до исчерпания бюджета `storage.postgres.startupWaitMs` (env
   `SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS`/`SYNTH_STORAGE_STARTUP_WAIT_MS`, дефолт `60000`, `0` — не ждать).
   Ретраятся только «сетевые» отказы БД (`PostgresConnectionError`, SQLSTATE `08*`/`57P01-03`, ошибка
   аутентификации сервера `28P01`/`28000`/`42501`); ошибки конфигурации/зависимостей/«схема новее» падают сразу.
2. **Отказ с кодом 69.** Бюджет исчерпан → `StorageUnavailableError` (`STORAGE_UNAVAILABLE`) и выход с
   кодом **69** (`EX_UNAVAILABLE`; 75 — штатный рестарт из API, 1 — баг). Процесс поднимает супервизор:
   `synth service install` (`Restart=on-failure`, `StartLimitIntervalSec=0`, `RestartSec=10`), `dev.sh`
   (перезапуск на 69 и 75), docker (`restart: unless-stopped` + healthcheck), k8s (CrashLoopBackOff).
3. **Режим восстановления (явный).** `synth serve --recovery` (env `SYNTH_STORAGE_RECOVERY=1`) поднимает
   **read-only** инстанс на `storage.fallbackDir`: мутации → `503 STORAGE_DEGRADED_READONLY`, доступ —
   администраторам, `/health` → `status:'degraded'` + `storage.{degraded,recovery:true,backend:'file-fallback',fallbackDir,reason,since}`,
   `GET /api/v2/storage/status` пробует исходную БД и подсказывает, что делать. Автоматически этот режим
   не включается никогда — только руками.

**Диагностика.** Причина старта: одна строка на попытку (`[storage] попытка N/M — …`) и итог в stderr;
`synth doctor` показывает «старт: попыток N, ожидание X из Y с»; в UI недоступный бэкенд виден как
«сервер не отвечает / запускается» (экран входа с подсказками), а живой обрыв связи — как баннер.

**Устаревший ключ.** `storage.degradedMode` (`fallback-file`|`halt`) больше не управляет штатным
поведением: заданный ключ даёт однократный `warn` и игнорируется. Процедуры — [MAINTENANCE.md](./MAINTENANCE.md).

### Исполнение (топология) (`execution.*`, ADR-135; ADR-077 — legacy)

Секция `execution` — **переключатель топологии исполнения**: где выполняются команды агентских
тулов (`execute_shell`, `grep_files`, git-тулы). Это **параметр запуска**, а не runtime-настройка:
смена режима — только рестартом процесса (инвариант 24). Спецификация — [ADR-135](./arch_decisions/adr-135-execution-contour.md) (контур, пулы, профили; ADR-077 — legacy).

| Поле | Тип / значения | Дефолт | Env | Смысл |
|---|---|---|---|---|
| `execution.mode` | `inline` \| `remote` | `inline` | `SYNTH_EXECUTION_MODE` | Топология: `inline` — исполнение в процессе backend'а (all-in-one, прежнее поведение); `remote` — отдельные исполнители |
| `execution.remote.url` | список адресов | `[]` | `SYNTH_EXECUTION_REMOTE_URL` (через запятую) | Адреса исполнителей (K8s Service `synth-executor`, `http://…`); пусто при `remote` → fail-closed на старте |
| `execution.remote.timeoutMs` | число | `30000` | `SYNTH_EXECUTION_TIMEOUT_MS` | Таймаут exec-вызова (30 с — как у нынешних тулов; больший лимит shell — свойство тула, не конфига) |
| `execution.remote.concurrency` | число | число CPU процесса | `SYNTH_EXECUTION_CONCURRENCY` | Лимит одновременных exec-вызовов на backend; превышение → очередь |
| `execution.remote.failMode` | `fail` \| `inline-fallback` | `fail` | `SYNTH_EXECUTION_FAIL_MODE` | Поведение при недоступном исполнителе: `fail` — fail-closed (инструмент недоступен с явной причиной); `inline-fallback` — backend исполняет команду сам (**только явной настройкой**) |
| `execution.remote.tokenSecret` | путь/ссылка | — | `SYNTH_EXECUTION_TOKEN` | **Путь/ссылка на токен, НЕ значение** (инвариант 13). Сам токен — `synth_exec_…`, живёт в Secret/файле |
| `execution.remote.pooling` | `instance` \| `project` \| `session` | `instance` | `SYNTH_EXECUTION_POOLING` | Режим пула (ADR-135 Ф4a): `instance` — **общий** порт на процесс (прежнее поведение, профили игнорируются); `project`/`session` — порт на профиль сессии |
| `execution.remote.defaultProfile` | строка | `default` | `SYNTH_EXECUTION_DEFAULT_PROFILE` | Имя профиля по умолчанию (каталог профилей задаёт ADMIN) |
| `execution.remote.browserProfile` | строка | `browser` | `SYNTH_EXECUTION_BROWSER_PROFILE` | Профиль **браузерного** пула (`class: 'browser'`): у браузера свой образ/профиль, поэтому `defaultProfile` он **не** наследует. Применяется, когда профиль цели не задан явно |
| `execution.remote.browserProfiles` | string[] | `[]` | `SYNTH_EXECUTION_BROWSER_PROFILES` (csv) | Явный каталог **браузерных** профилей (отдельный контур, ADR-135 п. 10): пусто — каталог равен `[browserProfile]`. Имена исключаются из exec-каталога (`profiles`), но metadata в `execution.remote.profiles` остаётся для `details` |
| `execution.remote.browserMcpServer` | строка | `playwright-mcp` | `SYNTH_EXECUTION_BROWSER_MCP_SERVER` | Имя MCP-сервера браузера в поде исполнителя: встроенные `browser_*`-тулы адресуют ему вызов (`POST /mcp/call`), без MCP-discovery |
| `execution.remote.browserTimeoutMs` | число | `120000` | `SYNTH_EXECUTION_BROWSER_TIMEOUT_MS` | Таймаут **одного** вызова браузерного MCP-инструмента (2 мин). У тулов `browser_navigate`/`browser_wait`/`browser_screenshot` переопределяется параметром `timeout` (**в секундах**, 1…600). Потолок — 600 000 мс: значение выше — **ошибка конфигурации** (fail-closed). Настройка общая для секции — профили её не переопределяют |
| `execution.remote.profiles` | карта профилей | `{}` | — (только `config.yaml`) | Каталог профилей: `имя → { url, timeoutMs, concurrency, failMode, description?, image?, network?, resources?, runtimeClass?, mcpServers? }`. Профиль **поверх** общих параметров: пустой `url` наследует `execution.remote.url`, незаданные `timeoutMs`/`concurrency`/`failMode` — общие значения секции. Метаданные (`description` ≤ 500, `image`, `network` `none\|restricted\|full`, `resources.requests/limits.{cpu,memory}`, `runtimeClass`, `mcpServers` — **только имена**) отдаются в `GET /api/v2/execution/profiles` → `details` и **не влияют** на маршрутизацию и создание портов |
| `execution.remote.fallback` | `instance` \| `fail` | `instance` | `SYNTH_EXECUTION_FALLBACK` | Поведение при непригодном профиле (нет адреса ни у профиля, ни общего): `instance` — откат на instance-порт; `fail` — fail-closed (старт прерывается) |
| `execution.remote.provider` | `static` \| `http` | `static` | `SYNTH_EXECUTION_PROVIDER` | Провайдер пулов (ADR-135 Ф4b-1): `static` — пулы из конфигурации (адреса профиля, порт на старте — поведение Ф4a); `http` — пулы запрашиваются у provisioner'а (адрес и токен пула приходят ответом, порт собирается лениво) |
| `execution.remote.provisioner.url` | строка (адрес) | `''` | `SYNTH_EXECUTION_PROVISIONER_URL` | Адрес provisioner'а пулов (`http://…`); **пусто при `provider: http` → fail-closed на старте** («куда обращаться» не задано) |
| `execution.remote.provisioner.tokenSecret` | путь/ссылка | `''` | `SYNTH_EXECUTION_PROVISIONER_TOKEN` | **Путь/ссылка на токен provisioner'а, НЕ значение** (инвариант 13). Значение читается из файла в момент обращения и не попадает в логи/тексты ошибок |
| `execution.remote.provisioner.timeoutMs` | число | `150000` | `SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS` | Таймаут обращения к provisioner'у (150 с = 120 с ожидания пода `startTimeoutMs` + запас 30 с) — отдельный от таймаута exec-вызова; должен быть больше `provisioner.kubernetes.startTimeoutMs` |

**Холодный старт пула.** `ensure` (получение/создание пула у provisioner'а) повторяется на временных ошибках — сеть/таймаут и `5xx` (до 3 повторов с паузами 2, 5 и 5 с; общий бюджет пауз 30 с); `4xx`
(`400`/`401`/`404`/`429`), конфигурационные ошибки (профиль/ответ без адреса) и ошибки самой
операции не повторяются; «долгая» попытка (≥ 10 с) или таймаут сети — не больше одного повтора;
каждый повтор логируется (номер попытки, ключ пула, профиль, причина — без токена); `ensure`
идемпотентен по ключу пула. По `GET /v1/capabilities` берутся лимиты: интервал heartbeat пула
(`touchIntervalMs`) = 1/3 idle-таймаута (`sessionIdleTimeoutMs` для `session`, иначе `idleTimeoutMs`).

**Приоритет** ([ADR-023](./arch_decisions/adr-023-configuration.md)): CLI-флаг `--execution-mode inline|remote` >
env `SYNTH_EXECUTION_*` > `config.yaml` > дефолт. Резолвер — `resolveExecutionConfig`
(`@itphx/synth-shared/config`).

**Fail-closed** (как `storage.backend`): неизвестное **явное** значение `mode` (опечатка `inlne`),
`failMode`, `pooling`, `fallback` или `provider` — ошибка конфигурации, а не тихий выбор дефолта:

```text
[config] невалидное значение SYNTH_EXECUTION_MODE="inlne": ожидается одно из 'inline', 'remote'
[config] невалидное значение --execution-mode="inlne": ожидается одно из 'inline', 'remote'
[config] невалидное значение SYNTH_EXECUTION_POOLING="projekt": ожидается одно из 'instance', 'project', 'session'
[config] невалидное значение SYNTH_EXECUTION_FALLBACK="silent": ожидается одно из 'instance', 'fail'
[config] невалидное значение SYNTH_EXECUTION_PROVIDER="htpp": ожидается одно из 'static', 'http'
[config] execution.remote.provider="http" требует адрес provisioner'а (execution.remote.provisioner.url / SYNTH_EXECUTION_PROVISIONER_URL)
```

**Пулы и профили (ADR-135, Ф4a).** Пул и профиль решают, **какой порт** достаётся сессии:

- `pooling: instance` — единственный порт на процесс (общий пул исполнителей); профили
  игнорируются, поведение прежнее;
- `pooling: project` / `session` — **порт на профиль**: адреса/таймаут/лимит/`failMode` профиля
  поверх общих параметров секции; порты создаются **на старте** процесса (секция `execution` —
  параметр запуска, инвариант 24), поэтому выбор порта синхронен;
- профиль сессии — `session.settings.executorProfile` (не задан — профиль по умолчанию);
  неизвестное имя профиля → профиль по умолчанию;
- профиль без адреса (и общий `remote.url` пуст) → `fallback: instance` (instance-порт) либо
  `fallback: fail` (**fail-closed на старте**).

Профили задаются **только** в `config.yaml` — env-переопределение каталога профилей не
заводится.

**Метаданные профиля (static).** Поля `description`, `image`, `network`, `resources`,
`runtimeClass`, `mcpServers` — **описательные**: они попадают в `details`
`GET /api/v2/execution/profiles` (и в UI «Исполнение»), но порт, адрес и сетевой класс пула
ими не выбираются. Сетевой класс статического пула задаётся развёртыванием
(`executor.networkClass` в чарте), у динамического — профилем provisioner'а. Пустые
значения считаются незаданными и в `details` не попадают. У `provider: http` метаданные
приходят от provisioner'а (`GET /v1/profiles`), у `provider: static` — из этого каталога.

**Binding профиля (ADR-135 Ф6a).** Эффективный профиль — наследуемая настройка области, приоритет:

```
session.settings.executorProfile → agentDefinition.executorProfile → project.executor.profile → execution.remote.defaultProfile
```

- первый непустой **разрешённый** кандидат — профиль порта (`portFor`); вычисляется **один раз на ход**;
- `project.executor.allowedProfiles` и `agentDefinition.allowedProfiles` — **потолок**: непустой
  список обязателен для профиля, пустой/отсутствующий — без ограничения (совместимость: старые
  проекты/агенты поля не имеют);
- запрещённый потолком или неизвестный каталогу профиль **не выбирается** (fail-closed): откат на
  `defaultProfile` (или следующий разрешённый кандидат) + предупреждение в журнал (без секретов);
- `project.executor.profile` задаёт профиль сессий проекта; `project.executor.allowedProfiles`
  ограничивает и выбор сессии/агента;
- `task({executor_profile})` — профиль дочерней сессии: проверяется по каталогу и потолкам
  проекта/агента до создания ребёнка (нарушение — `tool.args_error`);
- API: `PUT /api/v2/projects/:id { executor: { profile, allowedProfiles } }` — право управления
  проектом (owner/LEAD/ADMIN, как `workspace`; EDITOR не может); `null`/`''`/`[]` сбрасывают
  значение, пустой `allowedProfiles` = без ограничения; неизвестный профиль при доступном каталоге →
  `400 VALIDATION_ERROR`;
- `PATCH /api/v2/sessions/:id { settings: { executorProfile } }` — существование проверяется при
  доступном каталоге (иначе `400 VALIDATION_ERROR`), пустая строка — сброс;
- `POST /api/v2/agents` (админка «Агенты» → «Профиль исполнения») — поля
  `executor_profile` и `allowed_profiles` (camelCase `executorProfile`/`allowedProfiles`
  принимаются тоже): `undefined` (поле не передано) сохраняет прежнее значение записи,
  `null`/`''` сбрасывают профиль (наследовать проект/инстанс), `[]`/`null` снимают ограничение
  списка. При доступном каталоге профиль обязан в нём существовать, а список — быть его
  подмножеством (иначе `400 VALIDATION_ERROR`); без каталога (`inline`/instance-пул) проверка
  пропускается. DTO списка агентов отдаёт `executor_profile`/`allowed_profiles`
  (`null` — не задано).

**Провайдер пулов (ADR-135, Ф4b-1).** `execution.remote.provider` решает, **откуда** берётся
адрес пула:

- `static` (дефолт) — пулы **из конфигурации**: адрес пула — первый адрес профиля, порт
  создаётся на старте (поведение Ф4a). Изоляции пулов нет: ключ пула игнорируется, поэтому
  `pooling: project` при `provider: static` даёт тот же профильный порт, что и `instance`;
- `http` — пулы запрашиваются у **provisioner'а** (`POST {provisioner.url}/v1/pools`): адрес и
  токен пула приходят **ответом**, поэтому порт собирается **лениво** — при первом обращении
  (`ensure`), а не на старте. Ключ пула — `instance|project|session` × `exec|browser` × профиль
  (`project:<id>:exec:<profile>`), по нему provisioner'у и роутеру известно, **какой** пул
  запрашивать; один ключ — один порт (кэш прокси в роутере).

При `provider: http`:

- статические `execution.remote.url` и `execution.remote.tokenSecret` **не нужны** — адрес и
  токен пула выдаёт provisioner (токен пула — в ответе `POST /v1/pools`);
- `execution.remote.provisioner.url` **обязателен** — без него старт прерывается (fail-closed);
- `execution.remote.provisioner.tokenSecret` — путь/ссылка на токен provisioner'а (НЕ значение);
  значение читается из файла в момент обращения и **не** попадает в логи и тексты ошибок;
- если у цели нет идентификатора области (сессия без проекта при `pooling: project`) →
  `fallback: instance` (instance-порт) либо `fallback: fail` (**fail-closed**).

Сам **сервис-provisioner** (поды/чарты/менеджер пулов) — следующий слайс ADR-135 (Ф4b-2);
в этом слайсе реализован только клиент протокола `/v1/pools`.

**Текущее состояние реализации (шаги 3 и 7b плана ADR-077).** Режим `inline` — прежнее
поведение, ничего не меняется. Режим `remote` реализован **шагом 7b**: core подключает пакет
исполнителя `@itphx/synth-executor` динамическим `import()` и собирает удалённый порт. Пакет
опционален (`optionalDependencies` core), поэтому режим `remote` — **fail-closed на старте**
(процесс не поднимается, а не «молча уходит в inline»):

| Ситуация | Что видит оператор |
|---|---|
| `mode: remote`, список `remote.url` пуст | `Remote execution mode (execution.mode=remote) requires at least one executor address (execution.remote.url / SYNTH_EXECUTION_REMOTE_URL).` |
| `mode: remote`, адреса заданы, но пакет исполнителя не установлен | `Remote execution mode (execution.mode=remote) is unavailable: executor package '@itphx/synth-executor/client' is not installed` |
| `mode: remote`, пакет есть, но токен не читается | `Remote execution mode (execution.mode=remote) is unavailable: executor token could not be read (execution.remote.tokenSecret / SYNTH_EXECUTION_TOKEN)` |

Пример `config.yaml`:

```yaml
execution:
  mode: "inline"                   # inline (по умолчанию) | remote (ADR-077)
  remote:
    url: []                        # список адресов исполнителей (через запятую — env SYNTH_EXECUTION_REMOTE_URL)
    timeoutMs: 30000               # SYNTH_EXECUTION_TIMEOUT_MS
    concurrency: 8                 # SYNTH_EXECUTION_CONCURRENCY (дефолт — число CPU процесса)
    failMode: "fail"               # fail (fail-closed) | inline-fallback; SYNTH_EXECUTION_FAIL_MODE
    tokenSecret: ""                # путь/ссылка на токен исполнителя (НЕ значение!); SYNTH_EXECUTION_TOKEN
    pooling: "instance"            # instance (общий порт) | project | session; SYNTH_EXECUTION_POOLING
    defaultProfile: "default"      # имя профиля по умолчанию; SYNTH_EXECUTION_DEFAULT_PROFILE
    fallback: "instance"           # instance (откат на instance-порт) | fail (fail-closed); SYNTH_EXECUTION_FALLBACK
    provider: "static"             # static (пулы из конфигурации) | http (provisioner); SYNTH_EXECUTION_PROVIDER
    provisioner:                   # параметры provisioner'а пулов (нужны при provider: http)
      url: ""                      # адрес provisioner'а; пусто при provider: http → fail-closed;
                                   # SYNTH_EXECUTION_PROVISIONER_URL
      tokenSecret: ""              # путь/ссылка на токен provisioner'а (НЕ значение!);
                                   # SYNTH_EXECUTION_PROVISIONER_TOKEN
      timeoutMs: 150000            # таймаут обращения к provisioner'у; SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS
    profiles:                      # каталог профилей (только config.yaml)
      devops:
        url: ["http://synth-executor-devops:8080"]   # пусто → наследует remote.url
        timeoutMs: 60000            # не задано → наследует remote.timeoutMs
        concurrency: 4              # не задано → наследует remote.concurrency
        failMode: "fail"            # не задано → наследует remote.failMode
        # --- метаданные (только для details/UI, на маршрутизацию не влияют) ---
        description: "DevOps-исполнитель: полный toolchain"
        image: "synth-executor:0.13.10-full"
        network: "restricted"       # none | restricted | full
        resources:
          requests: { cpu: "500m", memory: "1Gi" }
          limits: { cpu: "2", memory: "4Gi" }
        runtimeClass: "gvisor"
        mcpServers: ["playwright-mcp"]  # только имена (без команд/env); совпадает с execution.remote.browserMcpServer
```

Пример динамических пулов (адрес и токен пула выдаёт provisioner; статические адреса
исполнителей не нужны):

```yaml
execution:
  mode: "remote"
  remote:
    provider: "http"               # пулы запрашиваются у provisioner'а
    pooling: "project"             # пул на проект (project:<id>:exec:<profile>)
    fallback: "instance"           # без projectId → instance-порт
    provisioner:
      url: "http://synth-provisioner:8080"
      tokenSecret: "/etc/synth/secrets/provisioner-token"   # путь/ссылка, НЕ значение
      timeoutMs: 150000
    profiles:
      default:
        timeoutMs: 60000            # параметры профиля — «поверх» общих
```

### Каталог профилей исполнения — runtime-настройка (`/api/v2/settings/execution`, ADR-135 п. 11)

Каталог профилей и дефолты исполнения — **не только** `config.yaml`: это **backend-owned
runtime-секция** `execution` (`{dataDir}/settings.json` или PG-таблица `settings`), которой
управляет **только ADMIN** через `GET/PUT/DELETE /api/v2/settings/execution`.

| Поле runtime-секции | Тип / значения | Смысл |
|---|---|---|
| `defaultProfile` | строка | Профиль по умолчанию (должен быть в эффективном каталоге) |
| `browserProfile` | строка | Профиль браузерного пула (класс `browser`/`both`) |
| `pooling` | `instance` \| `project` \| `session` | Режим пула (ADR-135 Ф4a) |
| `fallback` | `instance` \| `fail` | Поведение роутера при непригодном профиле |
| `profiles` | карта профилей | **Только переопределения/новые** профили: `имя → { description?, class?, image?, url?, network?, resources?, runtimeClass?, annotations?, labels?, nodeSelector?, tolerations?, affinity?, readOnlyRootFilesystem?, env?, mcpServers? }` |
| `disabledProfiles` | string[] | Имена **config-профилей**, которые нужно отключить (удалять их нельзя) |

**Приоритет эффективного значения** ([ADR-023](./arch_decisions/adr-023-configuration.md)):
**env/CLI > runtime > `config.yaml`**.

**Runtime-каталог — merge, а не замена.** Эффективный каталог =
`config.profiles + runtime.profiles (override целиком) − disabledProfiles`. Профили из config/Helm
**не удаляются** — только отключаются; runtime-профили удаляются удалением из `profiles`.
`browserProfiles` в runtime-секции — legacy; каталоги строятся из `class`: исполнитель —
`exec|both`, браузер — `browser|both` (+ `browserProfile`).

**MCP-серверы** — объекты `{name, command?, args?, env?}` (legacy-строки нормализуются в `{name}`);
для браузерного профиля предзаполняется Playwright (`playwright-mcp`, `--headless --no-sandbox
--executable-path /opt/synth/browser/chrome`). `mcpServers` уходят в `profileSpec` и env пода.

**Scheduling-поля профиля**: `annotations`/`labels` (служебные `synth.io/*` не перетираются),
`nodeSelector`, `tolerations`, `affinity` (≤ 8 КиБ JSON), `runtimeClass` (Kubernetes RuntimeClass,
должен быть установлен в кластере). `resources.requests/limits` — произвольные ключи с проверкой
quantity, например `nvidia.com/gpu: "1"`.

**Валидация записи** (`400 VALIDATION_ERROR`): проверяются только runtime-overrides
(`image` или `url`); `disabledProfiles` — только имена config-базы, не дефолты; `defaultProfile` /
`browserProfile` есть в эффективном каталоге (`browserProfile` — класса `browser|both`); неизвестное
поле — 400. Секция **без секретов**: `env` — переменные окружения пула, не пароли (инвариант 13).

**Применение — при старте процесса.** `execution` — параметр запуска (инвариант 24): API отдаёт
`restartRequired` (отпечаток «сохранено» ≠ «работает»); `/api/v2/execution/profiles` до рестарта
отдаёт **работающий** каталог. `profileOrigins` (`config|runtime`) — аддитивно в ответах.

**Прогрев образов** — `POST /api/v2/execution/images/warm` (ADMIN): provisioner поднимает
DaemonSet на выбранные образы, ждёт готовности и удаляет его; только `provider: kubernetes`,
`static` → `501`.

Пример runtime-секции (тело `PUT /api/v2/settings/execution`):

```json
{
  "execution": {
    "defaultProfile": "devops",
    "pooling": "project",
    "disabledProfiles": ["legacy"],
    "profiles": {
      "devops": {
        "description": "DevOps-исполнитель: полный toolchain",
        "class": "exec",
        "image": "synth-executor:0.13.10-full",
        "network": "restricted",
        "resources": { "requests": { "cpu": "500m", "memory": "1Gi" },
                       "limits": { "nvidia.com/gpu": "1" } },
        "runtimeClass": "gvisor",
        "nodeSelector": { "nvidia.com/gpu.present": "true" },
        "annotations": { "example.com/pool": "gpu" },
        "mcpServers": [{ "name": "playwright-mcp", "command": "playwright-mcp" }]
      }
    }
  }
}
```

### Сетевые классы пулов (values `executor.networkClass` / `executor.networkClasses.*`, ADR-137b-2)

Изоляция пулов исполнителей — **по классу профиля**, а не по адресам: каждый пул
несёт подпись `synth.io/network=<none|restricted|full>`, а чарт рендерит
NetworkPolicy на каждый класс. Классы одинаковы для **статического** пула
(Deployment исполнителя) и для **динамических** пулов provisioner'а.

Это **значения Helm-чарта** (не `config.yaml` и не env): политикиNetworkPolicy —
объекты кластера, они не переключаются в рантайме (инвариант 24).

| Ключ | По умолчанию | Смысл |
|---|---|---|
| `executor.networkClass` | `restricted` | Класс **статического** пула — подпись `synth.io/network` пода исполнителя. Неизвестное значение — **ошибка рендера** (fail-closed) |
| `executor.networkClasses.enabled` | `false` | `true` — рендерить политики классов (`none`/`restricted`/`full`); старая `executor.networkPolicy` при этом **не** рендерится |
| `executor.networkClasses.restrictedEgress` | `[]` | Allowlist egress для класса `restricted` (правила `networking.k8s.io/v1`); пусто → у `restricted` разрешён только DNS |

| Класс | Ingress | Egress |
|---|---|---|
| `none` | от pod'ов backend'а и provisioner'а на порт исполнителя | **запрещён полностью** — в том числе DNS |
| `restricted` | тот же | DNS (kube-system, 53/udp+tcp) + `networkClasses.restrictedEgress` |
| `full` | тот же | не ограничивается (`policyTypes: [Ingress]`) |

**Кто ставит подпись.** Статический пул — чарт (`executor.networkClass`).
Динамические пулы — **provisioner**: класс берётся из профиля
(`provisioner.profiles[].network`; если профиль класс не задал — `full`).

**Ограничения.**

- Политики живут в **namespace чарта**. Поды динамических пулов provisioner'а
  создаются в том же namespace (`SYNTH_PROVISIONER_KUBERNETES_NAMESPACE` =
  `.Release.Namespace`), поэтому подпадают под них; provisioner с другим
  namespace под эти политики **не** попадёт.
- CNI кластера должен **поддерживать NetworkPolicy** — иначе объекты есть, а
  ограничения не применяются.
- Селектор политики — **только** подпись класса: в одном namespace под правила
  попадают все пулы этого класса (в т.ч. пулы другого релиза Synth в том же
  namespace).
- При `networkClasses.enabled: true` старая `executor.networkPolicy` **не
  рендерится** (правила нескольких NetworkPolicy складываются union'ом — её
  egress-правила ослабили бы `none`/`restricted`), и вместе с ней **не
  применяется** `executor.networkPolicy.metricsIngress` (скрейп `/metrics`
  исполнителя Prometheus'ом из другого namespace требует отдельной политики).
- `none` — без egress вообще: DNS не разрешается (в том числе имена внутри
  кластера), поэтому git/npm внутри пула не работают.
- Правило «класс `full` — только если профиль явно разрешён в
  `project.executor.allowedProfiles`» (ADR-137) **не обеспечивается этой
  политикой**: чарт не знает, какой профиль выберет сессия (потолок профилей —
  уровень core, `execution.remote.profiles`), а сетевой класс пула задаёт
  оператор через профиль provisioner'а.

Подробности и примеры — README чарта, §«Сетевые классы пулов».

### Сетевая изоляция backend и UI (values `networkPolicy.*`, находка аудита S6/F19)

До этого NetworkPolicy в чарте была только у пула исполнителей и у
provisioner'а — поды backend/UI оставались открыты всему namespace. Раздел
`networkPolicy` закрывает **ingress** обоих компонентов (default-deny +
точечные разрешения) и оставляет **egress** backend'а открытым по умолчанию:
адреса LLM-провайдеров, MCP-серверов, IdP (OIDC/JWKS), SMTP/вебхуков и прокси
произвольны и селекторами NetworkPolicy не выражаются.

Это **значения Helm-чарта** (не `config.yaml` и не env): политики — объекты
кластера. Общий тумблер — `networkPolicy.enabled`; семантика действующих ключей
`executor.networkPolicy.*` / `executor.networkClasses.*` и
`provisioner.networkPolicy.*` **не меняется** (у них свои тумблеры).

| Ключ | По умолчанию | Смысл |
|---|---|---|
| `networkPolicy.enabled` | `false` | Включить политики backend и UI (нужен CNI с поддержкой NetworkPolicy) |
| `networkPolicy.ingressController.namespace` / `.podLabels` | `""` / `{}` | Namespace и лейблы подов ingress-контроллера (или внешнего балансировщика): чарт контроллером не управляет, поэтому они задаются оператором |
| `networkPolicy.backend.enabled` / `networkPolicy.ui.enabled` | `true` / `true` | Тумблеры компонентов (действуют при `networkPolicy.enabled: true`) |
| `networkPolicy.backend.egress.mode` | `allow-all` | `allow-all` — egress не ограничивается (`policyTypes` без `Egress`); `restricted` — DNS + поды своего namespace + PostgreSQL + `externalPorts` + `allowed`. Иное значение — ошибка рендера (fail-closed) |
| `networkPolicy.backend.egress.postgresCidrs` | `[]` | CIDR'ы PostgreSQL для `restricted`; пусто → `0.0.0.0/0` на порт БД (БД внешняя, адрес на рендере неизвестен) |
| `networkPolicy.backend.egress.externalPorts` / `.externalExceptCidrs` | `[443, 80]` / `[]` | Порты «наружу» (HTTPS/HTTP) и необязательные исключения из правила `0.0.0.0/0` |
| `networkPolicy.backend.ingress.metricsRules` / `.extraRules` | `[]` / `[]` | Доп. ingress-правила: скрейп `/metrics` и прочее (например прямой доступ к Service backend'а при `service.type: LoadBalancer|NodePort`) |
| `networkPolicy.backend.egress.allowed` / `networkPolicy.ui.egress.allowed` | `[]` / `[]` | Доп. egress-правила (MCP/git-хост на нестандартном порту, порт прокси, backend вне namespace) |
| `networkPolicy.ui.ingress.extraRules` | `[]` | Доп. ingress-правила UI |

| Направление | Откуда | Куда | Порт |
|---|---|---|---|
| ingress | поды UI (`app.kubernetes.io/component: ui`, namespace релиза) | backend | `backend.service.targetPort` |
| ingress | ingress-контроллер / LB (`ingressController.namespace` [+ `podLabels`]) | backend | `backend.service.targetPort` |
| ingress | Prometheus (`backend.ingress.metricsRules`) | backend | `/metrics` (порт backend'а) |
| ingress | ingress-контроллер / LB (`ingressController.namespace` [+ `podLabels`]) | UI | `ui.service.targetPort` |
| egress (всегда) | UI | kube-system (DNS) | 53/udp+tcp |
| egress (всегда) | UI | backend (namespace релиза) | `backend.service.targetPort` |
| egress (backend, `restricted`) | backend | kube-system (DNS) | 53/udp+tcp |
| egress (backend, `restricted`) | backend | любые поды своего namespace (пул исполнителей, provisioner, MCP) | любой |
| egress (backend, `restricted`) | backend | PostgreSQL (при `storage.backend: postgres`) | `storage.postgres.port` |
| egress (backend, `restricted`) | backend | внешние адреса | `externalPorts` (443/80) |

**Почему egress не default-deny.** Прикладной egress не сводится к списку адресов: адрес
LLM-провайдера, MCP-сервера, IdP, SMTP-релея и прокси задаёт пользователь развёртывания,
а NetworkPolicy умеет только селекторы подов/namespace и CIDR'ы — включение
политики не должно тихо ломать прод (`allow-all` по умолчанию). Сузить можно
`networkPolicy.backend.egress.mode: restricted` (+ `postgresCidrs`, `externalPorts`,
`allowed`); CNI-независимая альтернатива — адресная политика инстанса
(`egress.tools` / `egress.webhooks` / `mcp.networkPolicy`, ADR-099).

**Ограничения.** Политики живут в namespace релиза; CNI кластера должен
поддерживать NetworkPolicy; kubelet-probe'ы приходят с IP узла (Calico —
failsafe-порты kubelet), на части CNI default-deny ingress их блокирует. Чарт
не управляет ingress-контроллером: без `networkPolicy.ingressController.namespace`
(и без своих правил) входящий трафик на UI и backend запрещён полностью.

### Сборка образов: remote builder (`DOCKER_HOST`/`BUILDKIT_HOST`, ADR-137 Ф5)

Сборка образов (`docker build`) из сессии — **только на удалённом builder'е**: в образах
`devops`/`full` есть docker CLI, но демона и `docker.sock` нет, `--privileged` и
hostPath-демон запрещены. Это **не** `config.yaml`: настройка живёт в env пула —
`DOCKER_HOST`/`BUILDKIT_HOST` (сборка), `DOCKER_TLS_VERIFY`/`DOCKER_CERT_PATH` (TLS,
только **путь**; сертификаты — Secret/файлы, инвариант 13).

| Где | Как задать env |
|---|---|
| Динамический пул (`provider: kubernetes`) | `provisioner.profiles.<name>.env` (values чарта) → env контейнера пода |
| Статический пул (`executor` Deployment) | `executor.extraEnv` **в чарте нет**; env задаёт владелец развёртывания (патч/свой манифест) |

Сеть: `restricted` требует правила egress к builder'у
(`executor.networkClasses.restrictedEgress`), `none` — сборка невозможна; при недоступном
builder'е команда падает в shell ошибкой docker CLI. Пример профиля, Secret с
сертификатами и предупреждения — [EXECUTION.md](./EXECUTION.md) §10.2.1 и README чарта,
§«Remote builder для сборок». Сам builder — внешняя инфраструктура, чарт его не разворачивает.

### Provisioner пулов (`SYNTH_PROVISIONER_*`, values `provisioner.*`)

Отдельный процесс `@itphx/synth-provisioner` (ADR-135 Ф4b-2b): выдаёт control
plane адрес и токен пула (`POST /v1/pools`). Включается в чарте
`provisioner.enabled: true` **вместе** с `execution.mode: remote` (провайдер
пулов backend'а — `execution.remote.provider: http`, поля `execution.remote.provisioner.*`
выше). Конфигурация provisioner'а — **только env** (у него нет каталога данных
инстанса); значения чарта транслируются в env. Значение токена в values и в
`config.yaml` не хранится (инвариант 13).

**Env процесса provisioner'а:**

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `SYNTH_PROVISIONER_TOKEN` | — (**обязательна**) | Bearer-токен control plane; без него процесс не стартует (fail-closed) |
| `SYNTH_PROVISIONER_HOST` | `0.0.0.0` | Адрес прослушивания |
| `SYNTH_PROVISIONER_PORT` | `5200` | Порт |
| `SYNTH_PROVISIONER_PROVIDER` | `static` | Провайдер пулов: `static` \| `kubernetes` (иное — ошибка старта) |
| `SYNTH_PROVISIONER_PROFILES` | `{}` | JSON-каталог профилей: `{"<profile>":{"image","url","network","resources","runtimeClass","readOnlyRootFilesystem","env"}}`; `static` требует `url`, `kubernetes` — `image` |
| `SYNTH_PROVISIONER_STATIC_POOLS` | `{}` | JSON точных пулов: `{"<poolKey>":"http://…"}` (только `static`) |
| `SYNTH_PROVISIONER_IDLE_TIMEOUT_MS` | `900000` | Idle-таймаут проектного/инстансного пула |
| `SYNTH_PROVISIONER_SESSION_IDLE_TIMEOUT_MS` | `300000` | Idle-таймаут сессионного пула |
| `SYNTH_PROVISIONER_MAX_LIFETIME_MS` | `43200000` | Предельное время жизни пула |
| `SYNTH_PROVISIONER_DRAIN_GRACE_MS` | `30000` | Пауза между drain и release |
| `SYNTH_PROVISIONER_MAX_POOLS` | `50` | Лимит живых пулов (сверх — `429`) |
| `SYNTH_PROVISIONER_REAPER_INTERVAL_MS` | `30000` | Период уборщика |

**Kubernetes-провайдер** (действуют при `provider: kubernetes`):

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `SYNTH_PROVISIONER_KUBERNETES_NAMESPACE` | namespace ServiceAccount, иначе `synth` | Namespace подов/секретов (в чарте — namespace релиза) |
| `SYNTH_PROVISIONER_KUBERNETES_WORKSPACE_PVC` | — (**обязательна**) | PVC с рабочими каталогами проектов (RWX) |
| `SYNTH_PROVISIONER_KUBERNETES_WORKSPACE_MOUNT` | `/var/synth/data/workspaces` | Точка монтирования PVC (должна совпадать с `executor.workspace.mountPath` и `storage.workspacesRoot`) |
| `SYNTH_PROVISIONER_KUBERNETES_SERVICE_ACCOUNT` | — | ServiceAccount **подов пулов** (без прав на API) |
| `SYNTH_PROVISIONER_KUBERNETES_IMAGE_PULL_SECRETS` | — | csv имён imagePullSecret'ов подов пулов |
| `SYNTH_PROVISIONER_KUBERNETES_API_SERVER` | `https://kubernetes.default.svc` | Адрес API Kubernetes |
| `SYNTH_PROVISIONER_KUBERNETES_TOKEN_FILE` | `/var/run/secrets/kubernetes.io/serviceaccount/token` | Токен provisioner'а к API (том ServiceAccount) |
| `SYNTH_PROVISIONER_KUBERNETES_CA_FILE` | `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` | CA API-сервера |
| `SYNTH_PROVISIONER_KUBERNETES_START_TIMEOUT_MS` | `120000` | Ожидание Running/Ready пода пула |
| `SYNTH_PROVISIONER_KUBERNETES_POLL_INTERVAL_MS` | `1000` | Период опроса пода |
| `SYNTH_PROVISIONER_KUBERNETES_EXECUTOR_PORT` | `5100` | Порт исполнителя в поде пула |
| `SYNTH_PROVISIONER_KUBERNETES_TERMINATION_GRACE_SECONDS` | `30` | Grace-период удаления пода |
| `SYNTH_PROVISIONER_KUBERNETES_FS_GROUP` | `1000` | `fsGroup` подов пула; `none`/`null` — не выставлять в pod spec (NFS: иначе kubelet рекурсивно меняет владельца тома при старте пода) |

**Values чарта** (`provisioner.*`; подробно — README чарта, §«Provisioner пулов»):

| Ключ | По умолчанию | Env / смысл |
|---|---|---|
| `provisioner.enabled` | `false` | Deployment + Service + RBAC; backend получает `SYNTH_EXECUTION_PROVIDER=http` |
| `provisioner.provider` | `static` | `SYNTH_PROVISIONER_PROVIDER` |
| `provisioner.image.repository` / `.tag` / `.pullPolicy` | `git.itphx.ru/itphx/synth-provisioner` / `""` / `IfNotPresent` | Образ (пусто → `.Chart.AppVersion`) |
| `provisioner.replicaCount` | `1` | Реплики (распределённой блокировки нет) |
| `provisioner.service.port` / `.targetPort` | `5200` / `5200` | Service; адрес → `SYNTH_EXECUTION_PROVISIONER_URL` |
| `provisioner.token.existingSecret` / `.secretKey` | `""` / `SYNTH_PROVISIONER_TOKEN` | Secret токена (пусто → `secrets.existingSecret`); provisioner — значение, backend — путь к файлу |
| `provisioner.profiles` | `{}` | `SYNTH_PROVISIONER_PROFILES` (JSON) |
| `provisioner.staticPools` | `{}` | `SYNTH_PROVISIONER_STATIC_POOLS` (JSON) |
| `provisioner.kubernetes.workspacePvc` | `""` | `…_WORKSPACE_PVC` (обязателен при `provider: kubernetes`) |
| `provisioner.kubernetes.workspaceMount` | `/var/synth/data/workspaces` | `…_WORKSPACE_MOUNT` |
| `provisioner.kubernetes.serviceAccount` | `""` | `…_SERVICE_ACCOUNT` (SA подов пулов) |
| `provisioner.kubernetes.imagePullSecrets` | `[]` | `…_IMAGE_PULL_SECRETS` (csv) |
| `provisioner.kubernetes.apiServer` | `https://kubernetes.default.svc` | `…_API_SERVER` |
| `provisioner.kubernetes.startTimeoutMs` / `.pollIntervalMs` | `120000` / `1000` | `…_START_TIMEOUT_MS` / `…_POLL_INTERVAL_MS` |
| `provisioner.kubernetes.executorPort` / `.terminationGraceSeconds` | `5100` / `30` | `…_EXECUTOR_PORT` / `…_TERMINATION_GRACE_SECONDS` |
| `provisioner.kubernetes.fsGroup` | `1000` | `…_FS_GROUP`; `null` → `none` (не выставлять: NFS) |
| `provisioner.idleTimeoutMs` / `.sessionIdleTimeoutMs` / `.maxLifetimeMs` | `900000` / `300000` / `43200000` | `SYNTH_PROVISIONER_*_TIMEOUT_MS` |
| `provisioner.drainGraceMs` / `.maxPools` / `.reaperIntervalMs` | `30000` / `50` / `30000` | `SYNTH_PROVISIONER_*` |
| `provisioner.timeoutMs` | `150000` | Таймаут backend'а → `SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS`; должен быть больше `provisioner.kubernetes.startTimeoutMs` (120000 по умолчанию) |
| `provisioner.serviceAccount.create` / `.name` | `true` / `""` | ServiceAccount provisioner'а (Role — поды/секреты в namespace) |
| `provisioner.networkPolicy.enabled` / `.apiServerCidrs` | `false` / `[]` | NetworkPolicy: ingress только от backend; egress DNS + API (CIDR'ы обязательны для `kubernetes`) |

Fail-closed-сообщения provisioner'а: отсутствие токена, битый JSON,
неизвестный `provider`, профиль без `url` (`static`) или без `image`
(`kubernetes`), отсутствие PVC, нечисловые значения, невалидные имена
Kubernetes-объектов — процесс **не стартует** (явная настройка оператора не
превращается в дефолт). Ошибки рендера чарта: неизвестный
`provisioner.provider`, пустой `workspacePvc` при `kubernetes`, включённая
NetworkPolicy при `kubernetes` без `apiServerCidrs`.

### Доверие TLS и mTLS исходящих соединений (`security.tls`, ADR-099)

Единый источник доверия TLS/CA для **всех** исходящих соединений Synth (провайдеры LLM, MCP HTTP,
`web_fetch`/`web_search`, webhooks, гибридный backend, инструкции/скиллы по URL, update-checker,
OIDC/JWKS, иконки провайдеров, git, PostgreSQL). Секция читается резолверами
`resolveTlsProfiles`/`resolveTlsTrust` (`packages/shared/src/config/tls.ts`). Настраивается в
`config.yaml`/env и **из админ-UI** (раздел «Сеть» → «Доверенные CA (TLS)»); применение — **при старте
процесса** (`EgressDispatcher` start-only), сохранение из UI вступает в силу после рестарта
(`restartRequired`). Инвариант — [ADR-099](./arch_decisions/adr-099-egress-tls-trust.md): подсистемы не
создают собственных агентов/диспетчеров/CA-пулов.

**Приоритет (поле-уровневый):** env `SYNTH_TLS_*` > runtime (bootstrap/UI) > `config.yaml` > defaults
([ADR-023](./arch_decisions/adr-023-configuration.md)). Параметры, заданные в config/env, показываются в
UI **read-only** с пометкой источника; переопределить их из UI нельзя (кроме per-host маппингов).

| Поле | Env | Назначение |
|---|---|---|
| `caFile` | `SYNTH_TLS_CA_FILE` | Путь к PEM-файлу доверенного CA (один сертификат или **CA-бандл** из нескольких); **взаимоисключающ** с `caPem` |
| `caPem` | `SYNTH_TLS_CA_PEM` | PEM доверенного CA (например из Secret); **взаимоисключающ** с `caFile` |
| `certFile` | `SYNTH_TLS_CERT_FILE` | mTLS: путь к PEM-файлу клиентского сертификата (default-профиль) |
| `keyFile` | `SYNTH_TLS_KEY_FILE` | mTLS: путь к PEM-файлу приватного ключа клиента (default-профиль) |
| `rejectUnauthorized` | `SYNTH_TLS_REJECT_UNAUTHORIZED` | Проверять сертификат сервера (`true`/`1`/`false`/`0`); по умолчанию `true` |

- **Пустая конфигурация — доверие процесса:** встроенные корни Node + **системное хранилище ОС**
  (Linux/macOS/Windows через `tls.getCACertificates`, Node ≥ 22.19) + `NODE_EXTRA_CA_CERTS`. Базовый
  набор применяется как дефолт Node (`tls.setDefaultCACertificates`), поэтому его видят и «сырой»
  `globalThis.fetch`, и дефолтные транспорты.
- **`caFile`/`caPem` дополняют системное доверие, а не заменяют его:** пользовательский CA
  конкатенируется с базовым набором (дедуп), публичные сайты продолжают проверяться.
- **Требование к Node для системного стора:** API `tls.getCACertificates` (Node ≥ 22.19). На старых
  Node базовый набор = встроенные корни + `NODE_EXTRA_CA_CERTS` + первый читаемый системный бандл
  Linux (`SSL_CERT_FILE`, `/etc/ssl/certs/ca-certificates.crt`, …); macOS/Windows без этого API —
  задайте CA явно через `security.tls`.
- **PostgreSQL `verify-full` по-прежнему fail-closed** без явного CA из `security.tls` — системный
  стор его не заменяет (документированное решение).
- **CA-бандл:** один CA-набор на весь egress; в PEM допустимо несколько сертификатов. **Per-host CA
  нет** — различаются только клиентские сертификаты (mTLS).
- **`rejectUnauthorized`:** `true` (дефолт) — проверка сертификата сервера; `false` — проверка
  отключена (осознанный риск MITM; только для отладки). Невалидное env-значение — `warn` + фолбэк.
- **mTLS-профили:** один **default** клиент (`certFile`+`keyFile`, задаются только вместе) и
  `mappings[]` — per-host пары серт+ключ. Паттерны: точный host, `*.suffix` (поддомены), `*` (все
  хосты); регистронезависимо; выбирается **первое совпадение** в порядке маппингов, иначе default; если
  нет ни того, ни другого — клиентский серт не предъявляется. `mappings[]` — только runtime (UI), в
  `config.yaml` их нет.
- **PostgreSQL** использует **тот же** резолвер профилей по host — default-серт без маппинга
  предъявляется и БД. Отдельной «настройки серта для БД» нет.
- **TLS к прокси** (`proxy.tls`) — **отдельная** секция (CA/mTLS к https-прокси), не смешивается с
  доверием к цели; в UI показывается read-only.
- **Fail-closed:** `caFile` и `caPem` одновременно (в т.ч. между источниками) → ошибка; явно заданный
  `caFile`, который отсутствует/не читается/не PEM → ошибка; неполная клиентская пара → ошибка;
  заданное доверие без `undici` → внятная ошибка, а не недоверенный транспорт.
- **Применение:** при старте строится глобальный undici-dispatcher (`setGlobalDispatcher`), обычный
  `fetch` наследует доверие; точки вне общего транспорта (git) получают CA через
  `http.sslCAInfo=<caFile>` (`caPem` без файла git-каналу недоступен).
- **`NODE_EXTRA_CA_CERTS` — часть базового набора** (Node ≥ 22.19 — вид `extra`; на старых Node
  читается файлом) и совместимость для дочерних процессов (MCP stdio, git); **не** заменяет
  `security.tls` и не является конфигурацией Synth.
- **Применяется при старте:** `security.tls` **не входит** в `RuntimeSettings`/PG — dispatcher
  процесс-глобальный. Runtime-оверрайд живёт в **bootstrap-файле** `{dataDir}/security-tls.json`
  (см. ниже), потому что читается **до** подключения к PostgreSQL.

#### Настройка из UI (раздел «Сеть»)

- **«Прокси»** — egress-прокси (см. раздел `proxy.*`): редактируемая форма, пароль write-only,
  статус saved/running, плашка рестарта.
- **«Доверенные CA (TLS)»** — CA-бандл (вставка PEM или файл, несколько сертификатов, кнопка
  проверки/`validate`), `rejectUnauthorized`, **default** клиентский серт+ключ (upload, write-only),
  таблица **per-host маппингов** (`hosts`, `label`, серт+ключ; порядок = приоритет), read-only
  параметры config/env с источником и read-only TLS к прокси.
- **Где хранится:** `{dataDir}/security-tls.json` (0600, каталог 0700, атомарная запись tmp→rename);
  PEM-материалы — `{dataDir}/secrets/tls/` (`ca.pem`, `client.crt`/`client.key`, `<id>.crt`/`<id>.key`,
  0600). В JSON — только пути и публичный `caPem`; ключи/секреты наружу не отдаются. Это **осознанное
  исключение** из «всё через порты хранилища»: файл читается до БД.
- **Применение:** при следующем старте (`restartRequired`); API — `GET/PUT /api/v2/settings/tls`,
  `PUT/DELETE /settings/tls/ca`, `PUT/DELETE /settings/tls/client`,
  `POST/PUT/DELETE /settings/tls/mappings[/:id]`, `POST /settings/tls/validate` (мутации — ADMIN в
  managed). Изменения пишутся в аудит `{dataDir}/audit/security.jsonl` со `scope:'tls'` (пути, hosts,
  subject — без PEM/ключей). Ответы API не содержат PEM/ключей.

Пример `config.yaml`:

```yaml
security:
  tls:
    caFile: "/etc/synth/tls/corp-ca.pem"   # или caPem (взаимоисключающи); допускается CA-бандл
    # certFile: "/etc/synth/tls/client.pem"  # default mTLS-клиент (вместе с keyFile)
    # keyFile:  "/etc/synth/tls/client.key"
    rejectUnauthorized: true
```

Пример runtime-оверрайда (`{dataDir}/security-tls.json`, управляется UI; пути — в `secrets/tls/`):

```json
{
  "caFile": "/var/synth/data/secrets/tls/ca.pem",
  "rejectUnauthorized": true,
  "defaultClient": {
    "certFile": "/var/synth/data/secrets/tls/client.crt",
    "keyFile": "/var/synth/data/secrets/tls/client.key"
  },
  "mappings": [
    { "id": "m_1", "hosts": ["*.corp.example"], "label": "corp",
      "certFile": "/var/synth/data/secrets/tls/m_1.crt",
      "keyFile": "/var/synth/data/secrets/tls/m_1.key" },
    { "id": "m_2", "hosts": ["*"], "label": "fallback",
      "certFile": "/var/synth/data/secrets/tls/m_2.crt",
      "keyFile": "/var/synth/data/secrets/tls/m_2.key" }
  ]
}
```

**Ограничения.** Нет per-host CA (один CA-бандл на весь egress) и нет нескольких default-сертов.
Default-серт без маппинга предъявляется всем целям, включая PostgreSQL. Через SOCKS5 клиентский серт к
цели не передаётся (`Socks5ProxyAgent` не принимает `requestTls`). Runtime-reload без рестарта нет.
Bootstrap-файл — исключение из правила «всё через порты хранилища» (читается до PG).

### Адресная политика исходящих запросов (`egress.*`, ADR-099)

Настраиваемая политика «куда можно ходить» для исходящих запросов. Часть единого egress-слоя
([ADR-099](./arch_decisions/adr-099-egress-tls-trust.md) п. 8–15); доверие TLS/CA — отдельная секция
`security.tls` (выше). Три **независимых** экземпляра политики:

| Скоуп | Ключ | Что покрывает | Режимы |
|---|---|---|---|
| Инструменты | `egress.tools` | `web_fetch`/`web_search`, внутренние потребители `net/fetch` (URL-скиллы, URL-источники инструкций), иконки провайдеров | `deny`/`allow` |
| Вебхуки | `egress.webhooks` | исходящие webhooks (доставка событий) | `deny`/`allow`/`off` |
| MCP | `mcp.networkPolicy` | проектные (`origin:'project'`) HTTP/SSE MCP-серверы | `deny`/`allow` |

Формат у всех трёх общий: `{mode, list: string[], exceptions: string[]}`.

| Поле | Env | Назначение | По умолчанию |
|---|---|---|---|
| `egress.tools.mode` | `SYNTH_EGRESS_TOOLS_MODE` | `deny` — блок при попадании любого resolved-адреса в `list`; `allow` — разрешено, только если **все** адреса в `list` | `deny` |
| `egress.tools.list` | — (только config.yaml) | Список правил: точный hostname, `*.suffix`, IP/CIDR | `DEFAULT_MCP_PRIVATE_CIDRS` |
| `egress.tools.exceptions` | — | Allow-правила-исключения, проверяются **первыми** | `[]` |
| `egress.webhooks.mode` | `SYNTH_EGRESS_WEBHOOKS_MODE` | То же + `off` — dev: без проверок и **без требования `https`** | `deny` |
| `egress.webhooks.list` / `.exceptions` | — | Как у `egress.tools` | `DEFAULT_MCP_PRIVATE_CIDRS` / `[]` |
| `egress.log.enabled` | `SYNTH_EGRESS_LOG_ENABLED` | Журнал внешних запросов `{dataDir}/audit/egress.jsonl` | `true` |
| `egress.log.retentionDays` | `SYNTH_EGRESS_LOG_RETENTION_DAYS` | Срок хранения журнала, дни; `0` — не чистить; prune на старте и раз в 6 ч | `7` |

**Семантика.**

- Грамматика правила (одинаковая для `list` и `exceptions`): **точный hostname** |
  **`*.suffix`** (только поддомены — сам suffix не матчится) | **CIDR**
  (`10.0.0.0/8`) | **одиночный IP-литерал** (`10.0.0.5` → /32, `::1` → /128).
  Паттерн `*` («любой хост») **недопустим**: его отвергает валидатор, а правило `*`
  в исключении не разрешает ни один хост (fail-closed) — иначе одно исключение
  сняло бы всю SSRF-защиту.
- Порядок проверок: **исключение (hostname, без DNS) → резолв всех A/AAAA →
  исключение (адресное) → локальное имя (`localhost`/`*.localhost`/`*.local`/
  `*.internal`) → `list`**. Локальные имена блокируются **до** `list`, поэтому
  MCP-аддон в кластере (K3s: `*.svc.cluster.local`) разрешается именно
  hostname-исключением (`*.svc.cluster.local`), а не CIDR.
- Одиночный IP в `list`/`exceptions` **работает** и равнозначен CIDR с полной
  маской; IPv4-mapped (`::ffff:10.0.0.5`) нормализуется так же, как проверяемый
  адрес. `exceptions` — allow-правила и проверяются **первыми**: точный hostname,
  `*.suffix`, IP/CIDR.
  Hostname-правило разрешает сразу, адресное — по резолву.
- `deny` — блок, если **хотя бы один** resolved-адрес попал в `list`; `allow` — разрешено, только если
  **все** resolved-адреса в `list` либо сработало исключение.
- Литеральные `localhost`/`*.localhost`/`*.local`/`*.internal` и приватные адреса блокируются **самой
  политикой** (проверка локальных имён + дефолтный `list`), а не отдельным зашитым списком подсистемы;
  `exceptions` их разрешают.
- `off` — **только** `egress.webhooks` (dev): проверок нет, требование `https` снято. Для `tools`/MCP
  `off` не принимается (400).
- Невалидная запись (мусор, regex-подобное, битый CIDR) → 400 `VALIDATION_ERROR`.
- **Fail-closed:** нет значения → config.yaml → встроенный дефолт (`deny` приватных диапазонов);
  «политика не задана» не означает «разрешено всё».
- Env — только скаляры (`mode`, `log.*`); списки `list`/`exceptions` — только в `config.yaml`.

**Live и хранилище.** Политика резолвится из стора при **каждой** исходящей операции (runtime override в
`{dataDir}/settings.json` → `config.yaml` → встроенный дефолт), без фонового опроса и кэша; в рамках одного
вызова — один снимок. Изменения применяются без рестарта. Управление — `GET/PUT/DELETE
/api/v2/settings/egress/tools`, `.../egress/webhooks`, `GET/PUT/DELETE /api/v2/settings/mcp-network-policy`
и проверка без выполнения запроса — `POST /api/v2/settings/egress/check` (мутации в managed — ADMIN,
core — `requireAuth`); изменения пишутся в аудит `{dataDir}/audit/security.jsonl`
(`GET /api/v2/audit/security`), запросы — в журнал `{dataDir}/audit/egress.jsonl`
(`GET /api/v2/audit/egress`; без тел/заголовков, `url` — без query/userinfo).

**Пиннинг проверенного адреса (PROP-100).** Политика не только проверяет адрес, но и **привязывает его к
соединению**: для `direct`-хостов (и хостов из `proxy.noProxy`) `undici`-диспетчер получает
`connect.lookup`, который резолвит A/AAAA, нормализует и сверяет **каждый** адрес с политикой и возвращает
только допущенные — соединение идёт ровно по проверенному адресу, окно «проверка → коннект»
(TOCTOU/DNS-rebinding) исчезает. Резолв на хоп ровно один, и он же — источник адреса соединения. Ключей
конфига **не добавляется**: пиннинг безусловен и безопасен по умолчанию. Границы: **при прокси** адрес
резолвит прокси (ADR-099 п. 15/18) — пиннинг не применяется; **IP-литералы** не пиннятся (DNS для них
нет, адрес проверяется до запроса). Отказ пиннинга — ошибка политики (не таймаут; HTTP-запрос не уходит), в
журнале `audit/egress.jsonl` — `status:'blocked'`, `reason:'pinned_denied'` + `matchedRule`. Mixed-ответ DNS
с запрещённым адресом отклоняется целиком (как и раньше).

**MCP отдельно.** `mcp.networkPolicy` остаётся **отдельным ключом** (не `egress.mcp`), но использует тот же
формат и валидатор; проверяются только проектные (`origin:'project'`) HTTP/SSE-серверы — при записи в
реестр и при подключении; `origin:'instance'` и `stdio`-серверы не проверяются, per-project политики нет.
Пиннинг проверенного адреса применяется и к MCP: транспорт SDK получает `fetch`-опцию с пиннингом
(PROP-100), живой резолвер политики — тот же (`mcp.networkPolicy`), т.е. смена политики действует без
рестарта. Пример: HTTP-MCP-аддон в K3s (`synth-gateway-telegram.synth.svc.cluster.local`) — имя оканчивается на
`.local`, поэтому блокируется проверкой локальных имён; разрешается hostname-исключением
`exceptions: ["*.svc.cluster.local"]` (не CIDR — hostname-исключение срабатывает до резолва).

**Что не входит.** Провайдеры LLM не пишутся в журнал egress (у них свой LLM audit/payload-лог, ADR-036).
При включённом HTTP/HTTPS/SOCKS5-прокси ([`proxy.*`](#прокси-proxy-adr-099-d1d2) ниже) адрес резолвит
прокси: адресная проверка Synth работает в proxied-режиме (только схема и hostname-правила, без DNS/CIDR),
ответственность — на прокси/allowlist (ADR-099 п. 15/18); исключение — хосты из `proxy.noProxy` (direct и
полная проверка). Политика — **не граница безопасности** при доступном shell, `stdio`-MCP или внешних
движках.

Пример:

```yaml
egress:
  tools:                          # web_fetch/web_search, URL-скиллы и инструкции, иконки провайдеров
    mode: "deny"                  # deny | allow (SYNTH_EGRESS_TOOLS_MODE)
    list: ["10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "::1/128"]   # hostname | *.suffix | CIDR
    exceptions: []                # allow-правила, проверяются первыми
  webhooks:                       # исходящие webhooks (ADR-052 этап II)
    mode: "deny"                  # deny | allow | off (off — dev, без https-требования)
    list: ["10.0.0.0/8", "127.0.0.0/8"]
    exceptions: ["hooks.internal.example"]   # напр. разрешить конкретный корпоративный хост
  log:                            # журнал внешних запросов
    enabled: true                 # SYNTH_EGRESS_LOG_ENABLED
    retentionDays: 7              # 0 — не чистить (SYNTH_EGRESS_LOG_RETENTION_DAYS)

mcp:
  networkPolicy:                  # отдельный ключ, тот же формат
    mode: "deny"
    list: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.169.254/32"]
    exceptions: []                # напр. ["*.svc.cluster.local"] — разрешить MCP-аддон в кластере
```

### Прокси (`proxy.*`, ADR-099 D1+D2, профили и правила — п. 27)

Исходящий HTTP/HTTPS/SOCKS5-прокси — часть единого egress-слоя (см. также `security.tls` — доверие к
**цели** и к https-прокси, и `egress.*` — адресная политика). Секция **top-level**; настраивается в
`config.yaml`/env и **из админ-UI** (раздел «Сеть» → «Прокси»; runtime-override, см.
«Настройка из UI» в разделе `security.tls`). Применение — **при
старте процесса** (`EgressDispatcher` start-only, как TLS): сохранение из UI не переключает маршрут на
лету, нужен рестарт. Маршрут выбирается **per-origin**: `noProxy` (всегда важнее) → правила
(`proxy.rules`, порядок = приоритет, **первое совпадение**) → `mode: all` ? `defaultProfile` : direct
(`selected`). Внутри профиля — `httpsProxy`/`httpProxy` по схеме цели → `allProxy` → `url`.

| Поле | Env | Назначение | По умолчанию |
|---|---|---|---|
| `enabled` | `SYNTH_PROXY_ENABLED` | Явный выключатель. Не задан — прокси включается наличием URL (в т.ч. из стандартных env при `fromEnv`); явный `false` подавляет стандартные env | — (авто) |
| `mode` | — | `all` — `defaultProfile` для всех, кроме `noProxy` (правила переопределяют); `selected` — **только** правила, остальное напрямую | `all` |
| `defaultProfile` | — | Имя профиля для `mode: all` и правил без `profile`; при `mode: all` обязателен (иначе `default`, если он есть) | `default` (если есть) |
| `profiles.<name>` | — | Именованный профиль: `label`, `url` и/или `httpProxy`/`httpsProxy`/`allProxy`, `auth` (Basic), `tls` (к прокси). Имя — `^[a-z][a-z0-9_-]{0,31}$`, **неизменяемо** | — |
| `rules[]` | — | Правила: `{id?, label?, hosts[], action: proxy\|direct, profile?}`; `action: direct` запрещает `profile`; без `profile` — `defaultProfile` | `[]` |
| `url` | `SYNTH_PROXY_URL` | Общий прокси `http://`/`https://`/`socks5://`/`socks5h://` (userinfo в config.yaml/env допускается; при сохранении из UI пароль в URL **запрещён**). **Legacy**: без `profiles` — синтетический профиль `default` | — |
| `httpProxy` / `httpsProxy` | `SYNTH_PROXY_HTTP_PROXY` / `SYNTH_PROXY_HTTPS_PROXY` | Прокси для целей по схеме (`http`/`https`); приоритетнее `allProxy`/`url`. **Legacy**-поля (с `profiles` запрещены) | — |
| `allProxy` | `SYNTH_PROXY_ALL_PROXY` | Прокси для всех схем (если нет схемного). **Legacy** | — |
| `noProxy` | `SYNTH_PROXY_NO_PROXY` | Исключения (важнее правил): `host`, `.suffix` (apex + поддомены), `*.suffix` (только поддомены), `host:port`, IP, CIDR (по IP-литералу цели — DNS не резолвится), `*` | `[]` |
| `fromEnv` | — | Учитывать стандартные `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` | `true` |
| `fallbackDirect` | `SYNTH_PROXY_FALLBACK_DIRECT` | Явный opt-in: при недоступном прокси идти напрямую (warn + `via:'fallback'`). Ошибки аутентификации (`407`) фоллбек **не** разрешают | `false` |
| `connectTimeoutMs` | `SYNTH_PROXY_CONNECT_TIMEOUT_MS` | Таймаут соединения с прокси, мс | `10000` |
| `auth.type` | — | Только `basic`; `ntlm`/`negotiate` → ошибка/400 (**доменная аутентификация — egress-шлюз**, ADR-099 п. 25) | `basic` |
| `auth.username` | — | Пользователь Basic (альтернатива — userinfo в URL) | — |
| `auth`-пароль | `SYNTH_PROXY_PASSWORD` (профиль `default`), `SYNTH_PROXY_<NAME>_PASSWORD` (остальные) | Пароль Basic: **только** env или файл (`{dataDir}/secrets/proxy-password`, `{dataDir}/secrets/proxy/<name>.password`); в config.yaml/`settings.json` не хранится (инвариант 13); env приоритетнее файла и блокирует управление из UI (409) | — |
| `tls.caFile` / `tls.caPem` | `SYNTH_PROXY_TLS_CA_FILE` / `SYNTH_PROXY_TLS_CA_PEM` | CA к **самому** https-прокси (взаимоисключающи), свой у каждого профиля | системное доверие |
| `tls.certFile` / `tls.keyFile` | `SYNTH_PROXY_TLS_CERT_FILE` / `SYNTH_PROXY_TLS_KEY_FILE` | mTLS к https-прокси (задаются вместе) | — |
| `tls.rejectUnauthorized` | `SYNTH_PROXY_TLS_REJECT_UNAUTHORIZED` | Проверять сертификат прокси | `true` |

**Приоритет (ADR-023):** defaults ← `config.yaml proxy` ← **runtime-оверрайд (UI)** ← явные
`SYNTH_PROXY_*`; стандартные `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` применяются только при
`fromEnv` и если runtime/config не задали явный `enabled: false`. Слияние — поле-уровневое (UI
правит config-уровень, но **не переопределяет явный env деплоя**), **кроме** `profiles`/`rules`:
runtime-значение заменяет их **целиком** (частичного мержа списков нет). `noProxy`:
`SYNTH_PROXY_NO_PROXY` > runtime > непустой `proxy.noProxy` > `NO_PROXY`.

**Порядок разрешения маршрута:** `enabled:false` → direct; `noProxy` → direct (`no-proxy`); правила в
порядке объявления, **первое совпадение** (`rule`; `action: direct` → direct, `proxy` → профиль
`rule.profile ?? defaultProfile`); `mode: selected` → direct (`no-match`); `mode: all` → `defaultProfile`
(`default`). Тот же резолвер используют транспорт (`egressFetch`) и диагностика
(`POST /settings/proxy/test`) — расхождения «проверка показывает одно, трафик идёт иначе» нет.

**Паттерны `hosts`/`noProxy`:** `exact`; `.suffix` — apex **и** поддомены; `*.suffix` — только
поддомены (apex **не** матчится); `host:port`; IP-литерал; CIDR (только по IP-литералу цели, DNS для
правил/исключений не резолвится); `*`.

**Секреты профилей (инвариант 13).** Пароль `default` — `SYNTH_PROXY_PASSWORD` >
`{dataDir}/secrets/proxy-password` (legacy), остальных — `SYNTH_PROXY_<NAME>_PASSWORD` (имя в верхнем
регистре, `-` → `_`) > `{dataDir}/secrets/proxy/<name>.password`. Файлы `0600`, каталоги `0700`,
атомарная запись tmp→rename; значения **write-only** (не возвращаются, не логируются, не попадают в
аудит). TLS-материалы профиля, загруженные из UI, — `{dataDir}/secrets/proxy/<name>/{ca.pem,client.crt,
client.key}` (в конфиг пишутся только пути).

**Legacy-совместимость.** Без `profiles`/`rules` поведение прежнее: top-level `url`/`httpProxy`/
`httpsProxy`/`allProxy`/`auth`/`tls` = синтетический профиль `default`. При заданных `profiles`
top-level URL/auth/tls **запрещены** (fail-closed), env `SYNTH_PROXY_URL`/`HTTP_PROXY`/`HTTPS_PROXY`/
`ALL_PROXY` в режиме профилей не применяются (ошибка конфигурации/400). UI при сохранении конвертирует legacy-форму в
`profiles.default`, сохраняя схемные поля.

**Fail-closed.** Битый URL, неизвестная схема, `enabled=true` без URL, Basic без пароля,
`auth.type` ≠ `basic`, `proxy.tls` вместе с `socks5://`, `caFile`+`caPem` одновременно, `certFile` без
`keyFile`, неизвестный `defaultProfile`/`profile` правила, `action: direct` с `profile`, `mode: selected`
без правил, `mode: all` без default-профиля (в режиме `profiles`/`rules`), невалидное имя профиля — ошибка конфигурации
(`EGRESS_PROXY_CONFIG_INVALID`) на старте и 400 `VALIDATION_ERROR` при сохранении из UI. Недоступный
прокси → `EGRESS_PROXY_UNAVAILABLE` (тихого direct нет); `407`/SOCKS-отказ
→ `EGRESS_PROXY_AUTH_REQUIRED`/`EGRESS_PROXY_AUTH_FAILED`.

**Адресная политика при прокси** (ADR-099 п. 18): для запросов через прокси проверяются только схема и
hostname-правила/`exceptions` (DNS/CIDR не выполняются — адрес резолвит прокси); для хостов из `noProxy`
проверка полная (DNS/CIDR каждого хопа). Фактический маршрут пишется в журнал egress (`via`:
`proxy`/`direct`/`fallback`); `POST /api/v2/settings/egress/check` отдаёт `proxied`/`addressChecksActive`.

#### Настройка из UI (раздел «Сеть» → «Прокси»)

- **Что редактируется:** `enabled`, `mode` (`all`/`selected`), `defaultProfile`, **профили**
  (`label`, URL-поля, `auth.username`, пути `tls.*`; имя профиля неизменяемо), **правила** (порядок =
  приоритет, первое совпадение; `action`/`profile`/`hosts`), `noProxy`, `fromEnv`, `fallbackDirect`,
  `connectTimeoutMs`. Сохраняется одна секция `proxy` в `RuntimeSettings.proxy`
  (`{dataDir}/settings.json`; при `storage.backend=postgres` — таблица `settings`, переносится
  `synth storage migrate`).
- **Профильные секреты (write-only):** пароль — `PUT/DELETE /settings/proxy/profiles/:name/password`
  (файл `{dataDir}/secrets/proxy/<name>.password`; для `default` — legacy `secrets/proxy-password`),
  CA/mTLS — `PUT/DELETE /settings/proxy/profiles/:name/tls/{ca,client}`
  (`secrets/proxy/<name>/{ca.pem,client.crt,client.key}`, `0600`). При env-пароле профиля
  (`SYNTH_PROXY_<NAME>_PASSWORD`) мутация → `409 CONFLICT`; PEM/ключи и пароли **не возвращаются**.
- **Применение:** при **следующем старте** (`restartRequired`), не live. `GET /settings/proxy` отдаёт
  `saved` (config ← runtime ← env), `running` (текущий dispatcher), `defaults`, `isOverridden`,
  `restartRequired`; `profiles`/`rules` в статусе — redacted (URL без userinfo, `username`, пути TLS,
  `hasCaPem`, `password:{source,set,removable}`); плоские поля ответа = `saved` (обратная совместимость). UI показывает плашку
  «изменения вступят после рестарта» со ссылкой на «Обслуживание → Перезапуск».
- **Проверки:** `POST /settings/proxy/check` — коннект **к прокси** (без `url` — по saved,
  `usingSaved:true`); `POST /settings/proxy/test {url}` — проверка **цели**: `HEAD` без редиректов и
  тела, адресная политика проверяется **до** запроса, ответ содержит `route` (`action`/`via`/`reason`/
  `ruleId`/`ruleLabel`/`profile`/`profileLabel`/`proxyUrl`), `ok`, `httpStatus`, `latencyMs`,
  `authChallenge`, `usingSaved`, `restartRequired`.
- **Аудит:** изменения (save/reset/password/tls профиля) пишутся в `{dataDir}/audit/security.jsonl` со
  `scope:'proxy'` (before/after без пароля, URL — redacted).

**RBAC:** чтение — `requireAuth`; сохранение/сброс, профильные секреты и проверки — `settingsWriteGuard`
(managed — `ADMIN`, core — `requireAuth`).

**Ограничения.** Доменная аутентификация прокси (NTLM/Negotiate/Kerberos) **в приложении не
реализуется** — делегируется промежуточному egress-прокси/шлюзу (ADR-099 п. 25, см. следующий
подраздел); `auth.type` ≠ `basic` → 400. `security.tls` к **цели** через SOCKS5 не применяется
(ограничение `Socks5ProxyAgent` — только системное доверие); SOCKS5/SOCKS5H — **best-effort**,
experimental, резолвят hostname на прокси, без target CA/mTLS, **не целевой для K8s** (там — HTTP
CONNECT). https-прокси/SOCKS по IP-литералу требуют DNS-хоста (SNI по IP запрещён в Node);
`proxy/check` при этом может показать `reachable`. Встроенный глобальный `fetch` не гарантирован
(npm-`setGlobalDispatcher` не влияет на него в Node 26; на Node 22 — перепроверка в CI) — покрыты пути
через `egressFetch`. Runtime-reload без рестарта — нет. PostgreSQL не проксируется (не HTTP). git
применяет `no_proxy` средствами libcurl, per-remote настройки нет; **per-host маршрут в git/stdio-MCP
не поддерживается** (один прокси через child-env; в `mode: selected` прокси-env им не ставится, чтобы
не обходить правила молча); `stdio`-MCP получает прокси-env без пароля.

#### Корпоративный прокси с Kerberos/NTLM (egress gateway)

Если корпоративный прокси требует доменную аутентификацию, между Synth и ним ставится промежуточный
**egress-прокси/шлюз** — для K8s это целевая схема:

```text
[Synth] → HTTP CONNECT (Basic/mTLS/без auth) → [Squid | px] → Kerberos/NTLM → [corporate proxy] → Internet
```

- **Synth** настраивает `proxy.url` на внутренний шлюз (например `http://egress-gw.synth.svc:3128`),
  `noProxy` — для `.svc`/кластера, опционально Basic/mTLS **до шлюза** (`proxy.auth` + `proxy.tls`).
  `auth.type: basic` относится только к участку Synth↔шлюз.
- **Squid (Kerberos):** upstream через `cache_peer`, аутентификация — `login=NEGOTIATE` с keytab:
  ```squid
  cache_peer corp-proxy.corp.local parent 3128 0 no-query default \
             login=NEGOTIATE:svc-synth@CORP.REALM connection-auth=on
  never_direct allow all
  ```
  Keytab — Secret (read-only) + `KRB5_KTNAME`; `krb5.conf` — ConfigMap; KDC доступен по NetworkPolicy
  (TCP/UDP 88, 464), NTP обязателен. Шлюз — **отдельный Deployment/namespace** (лучше, чем sidecar):
  keytab не попадает в pod приложения; HA/ротация/аудит — на шлюзе.
- **`px` (px-proxy):** если нужен **NTLM**/PAC или standalone-развёртывание (Docker/VM); Kerberos — через
  `kinit`/ccache либо конфигурацию `px` (`PX_PASSWORD` для NTLM).
- **Почему не в приложении:** `undici.ProxyAgent` не делает 407-challenge → нужен свой CONNECT-цикл;
  нативная зависимость (libkrb5/`kerberos`), keytab/KDC/время/cross-realm, PAC/WPAD; приёмка только с
  AD/KDC клиента; рост blast radius (keytab в pod) и поддержки multi-arch/образов. Оценка 4–8 недель +
  сопровождение (NTLM отдельно +1–2 недели). Детали — [ADR-099](./arch_decisions/adr-099-egress-tls-trust.md)
  п. 25.
- **SOCKS5** — best-effort и не для K8s; если нужен target mTLS — используйте HTTP CONNECT (п. 26 ADR-099).

Пример (один прокси — legacy-форма, эквивалент `profiles.default`):

```yaml
proxy:
  enabled: true
  # url: "http://proxy.corp.example:3128"        # общий; либо схемные ниже
  httpProxy: "http://proxy.corp.example:3128"
  httpsProxy: "https://proxy.corp.example:8443"  # https-прокси: TLS — в proxy.tls
  # allProxy: "socks5://proxy.corp.example:1080" # SOCKS5 (без proxy.tls)
  noProxy: ["localhost", ".corp.example", "git.corp.example:22", "10.0.0.0/8"]
  fromEnv: false
  fallbackDirect: false
  connectTimeoutMs: 10000
  auth:
    type: "basic"
    username: "synth"              # пароль — SYNTH_PROXY_PASSWORD или {dataDir}/secrets/proxy-password
  tls:                             # TLS/mTLS к https-прокси (не к цели)
    caFile: "/etc/synth/tls/proxy-ca.pem"
    # certFile: "/etc/synth/tls/proxy-client.pem"
    # keyFile: "/etc/synth/tls/proxy-client.key"
    rejectUnauthorized: true
```

Пример (профили и правила — несколько прокси на разные направления):

```yaml
proxy:
  enabled: true
  mode: all                        # all | selected
  defaultProfile: default
  profiles:
    default:                       # корпоративный прокси для всего, кроме noProxy
      label: Corporate
      url: "http://proxy.corp.example:3128"
      auth: { type: basic, username: synth }
      tls: { caFile: "/etc/synth/tls/proxy-ca.pem", rejectUnauthorized: true }
    llm:                           # отдельный LLM-egress с mTLS
      label: LLM egress
      url: "https://llm-proxy.svc:8443"
      auth: { type: basic, username: synth-llm }
      tls:
        caFile: "/etc/synth/tls/llm-ca.pem"
        certFile: "/etc/synth/tls/llm-client.crt"
        keyFile: "/etc/synth/tls/llm-client.key"
  rules:                           # порядок = приоритет, первое совпадение
    - id: r_openai
      label: OpenAI
      hosts: ["api.openai.com", "*.openai.com"]
      action: proxy
      profile: llm
    - hosts: ["*.corp.example", "10.0.0.0/8"]   # CIDR — только по IP-литералу цели
      action: direct
  noProxy: ["localhost", ".svc"]   # важнее любых правил
```

Пароли профилей — только env/файл (в примере не показаны): `SYNTH_PROXY_PASSWORD` /
`{dataDir}/secrets/proxy-password` для `default`, `SYNTH_PROXY_LLM_PASSWORD` /
`{dataDir}/secrets/proxy/llm.password` для `llm`.

### Секреты at-rest (`security.secretKey`, ADR-076)

- `security.secretKey` — мастер-ключ для шифрования секретов в хранилище (SSH-ключи агентов; AES-256-GCM). Env — `SYNTH_SECRET_KEY`.
- **Приоритет**: env `SYNTH_SECRET_KEY` > `config.security.secretKey` > файл `{dataDir}/secrets/master.key` (резолвер `resolveSecretKey`).
- **Форматы** ключа: base64 (ровно 32 байта) либо 64 hex-символа; иначе — ошибка `encryption_unavailable` (без молчаливого обрезания).
- **Fallback-файл**: если ключ не задан ни env, ни конфигом, core создаёт `{dataDir}/secrets/master.key` при первом запуске (`randomBytes(32)`, каталог `0700`, файл `0600`, атомарная запись). Секреты шифруются at-rest.
- **SSH-ключи — в vault (ADR-151 фаза 5a).** Материал ключа хранится в vault (`kind:'keypair'`, имя `ssh-<id>`, публичный ключ — `kindSpec.publicKey`, passphrase — `refreshValue`); в записи ключа остаётся только `secretRef`, публичный DTO не изменился. Файловый, memory и PostgreSQL-сторы — фасад: git-операции и связи с агентами (`ssh_key_agents`) работают как раньше. Миграция идемпотентна: `synth doctor --fix` (или автоматически при старте, best-effort), `--dry-run` — только отчёт, `--purge-legacy` — удалить legacy-материал после сверки; до миграции legacy-записи читаются прежним путём (однократный `warn`). Проверка состояния — doctor `ssh-keys-vault`.
- **Ротация**: `synth secrets rotate` (`--data-dir`, `--config`, `--old-key`/`--old-key-file`, `--new-key`/`--new-key-file`, `--dry-run`, `--yes`) перешифровывает существующие SSH-ключи старым→новым ключом (preflight: нерасшифровываемое поле → abort, ничего не пишется), обновляет `master.key` и сбрасывает кэш; `--dry-run` показывает сводку без записи. Без `--yes` (и без `--dry-run`) — отказ. Если эффективный ключ задан через env/`config.security.secretKey`, файл перезаписывается, но при старте игнорируется — обновите ключ в env/config. Перед ротацией рекомендуются бэкап `$SYNTH_DATA_DIR` и остановка сервера.

#### Где живут секреты (ADR-151)

Секреты инстанса живут **в одном слое** — vault (`VaultSecretRepository`; раздел «Секреты» в UI и
`/api/v2/secrets`). Файлы в `{dataDir}/secrets/` остались только там, где без них нельзя: это либо
**материализация** записи vault, либо **осознанное исключение** (значение нужно до старта vault или
внешнему процессу). Значение не возвращается ни одним ответом и не пишется в логи — только имена
записей и машинные коды причин.

| Секрет | Класс | Источник истины | Файл в `{dataDir}` |
|--------|-------|------------------|-------------------|
| токен `/metrics` | vault + материализация | vault `instance/metrics-token` | `secrets/metrics-token` (`0600`) |
| токен плагинов (ADR-090) | vault + материализация | vault `instance/plugin-token` | `secrets/plugin-token` (`0600`) |
| пароль прокси (ADR-099) | vault + материализация | vault `instance/proxy-password`, `instance/proxy-<name>-password` | `secrets/proxy-password`, `secrets/proxy/<name>.password` (`0600`) |
| SSH-ключи (ADR-076) | vault | vault `instance/ssh-<id>` (`kind:'keypair'`) | `secrets/ssh-keys/<id>.json` — только `secretRef` |
| signing-секрет подписки webhook (ADR-052) | vault | vault `instance/webhook-<id>` (`kind:'token'`) | `webhooks/subscriptions.json` — только `secretRef` |
| ключ LLM-провайдера | vault | vault `instance/<provider>-api-key` | `providers/<name>.json` — только `apiKeyRef` |
| секреты MCP-сервера (ADR-071) | vault | ссылки `config.envSecrets` | `mcp/registry.json` — только ссылки |
| `master.key` | исключение | файл | `secrets/master.key` — корень доверия, нужен до старта vault |
| `api-key` локального API | исключение | файл | `secrets/api-key` — bootstrap-аутентификация |
| пароль PostgreSQL (ADR-097) | исключение | файл/env | `secrets/postgres-password` — нужен до первого подключения |
| токен исполнителя (ADR-135) | исключение | файл/env | обычно **вне** `dataDir` (`/run/secrets/executor-token`), в инвентаре ищется только если попал в `secrets/` |
| TLS/mTLS-материал (ADR-099) | исключение | файлы | `secrets/tls/**` (`0600`) |
| `client_secret` OAuth (ADR-105) | исключение | env/файл | `secrets/oauth/<provider>.client_secret` (`0600`) |

- **Приоритет чтения: env > vault > файл** (`SYNTH_METRICS_TOKEN`, `SYNTH_PROXY_PASSWORD`,
  `SYNTH_PROXY_<NAME>_PASSWORD`). Env остаётся locked: при нём значение из UI не пишется (`409 CONFLICT`).
- **Запись** (API/UI/CLI) идёт в vault **и** материализует файл (атомарно tmp→rename, `0600`, каталог
  `0700`). Файл нужен совместимости: синхронный резолвер конфига, дочерние процессы плагинов,
  несколько реплик на общем PVC.
- **Bootstrap при старте.** Файл есть, а записи vault нет — запись создаётся из файла (значение не
  логируется), поэтому существующие инсталляции переезжают без ручных действий.
- **Диагностика.** `synth doctor` показывает две проверки: `secrets-inventory` (раскладка
  `secrets/`: покрыто vault / исключения / «должны переехать» — только имена файлов) и
  `webhooks-vault` (подписки без `secretRef`). Лечение — `synth doctor --fix` (переносит
  signing-секреты webhooks и материал SSH-ключей в vault, идемпотентно); файловые токены переносит
  bootstrap при следующем старте.

### Секреты внешних доступов (OAuth, ADR-105)

Секреты внешних доступов (OAuth-коннекторы) **в `config.yaml` не хранятся** (инвариант 13) — только env или файлы в каталоге `secrets/`.

| Что | Где | Права |
|-----|-----|-------|
| `client_secret` OAuth-провайдера | env `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` (например `provider=google` → `SYNTH_OAUTH_GOOGLE_CLIENT_SECRET`) **или** файл `{dataDir}/secrets/oauth/<provider>.client_secret` | файл `0600`, каталог `secrets/` — `0700` |
| access/refresh-токены доступов | `{dataDir}/secrets/oauth/credentials.json` (файловый backend; PostgreSQL — таблица `external_credentials`) | файл `0600`, атомарная запись tmp→rename (ADR-005) |

- **Приоритет `client_secret`**: env → файл → «секрета нет». Пустое значение env/файла считается отсутствием секрета — провайдеру пустой `client_secret` не уходит.
- В `config.yaml` у OAuth-провайдера хранятся только **данные**: `authorizeUrl`/`tokenUrl`/`revokeUrl`/`clientId`/`scopes`/`clientAuth`/`redirectUri`. Значение секрета ядро читает само и наружу (API/UI/логи, тексты ошибок) не отдаёт.
- Токены at-rest **зашифрованы** мастер-ключом (`enc:v1:…`, ADR-076) — plaintext на диске не появляется; наружу отдаются только метаданные с маской.
- **Бэкап**: каталог `secrets/` исключается из архива `synth backup` без `--with-secrets` — вместе с ним исключаются и токены доступов. Экспорт/импорт проекта (ADR-091) доступы не переносит: они инстанс-локальны.
- Устройство подсистемы — [EXTERNAL_ACCESS.md](./EXTERNAL_ACCESS.md); решение — [ADR-105](./arch_decisions/adr-105-external-credentials.md).

### Каталог OAuth-провайдеров (`oauth.providers`, ADR-105 Ф3)

Каталог описывает **данные** внешних OAuth-провайдеров инстанса: endpoint'ы, `client_id`, scope'ы.
По этому описанию ядро строит OAuth-клиент (обмен кода, refresh, отзыв) для записей слоя доступов.
Пустой каталог — штатное состояние: доступы, созданные кодом, работают, но **обновить** токен без описания
провайдера нечем (refresh вернёт понятную ошибку «провайдер не зарегистрирован»).

```yaml
oauth:
  providers:
    github:
      authorizeUrl: "https://github.com/login/oauth/authorize"
      tokenUrl: "https://github.com/login/oauth/access_token"
      revokeUrl: "https://api.github.com/applications/token"
      clientId: "synth-client"
      scopes: ["repo", "read:user"]
      clientAuth: "none"           # none (PKCE, публичный клиент) | client_secret_post | client_secret_basic
    google:
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth"
      tokenUrl: "https://oauth2.googleapis.com/token"
      clientId: "synth-client"
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"]
      clientAuth: "client_secret_post"
```

| Поле | Обязательно | Назначение |
|------|-------------|------------|
| `authorizeUrl` | да | endpoint выдачи кода (RFC 6749 §3.1) |
| `tokenUrl` | да | endpoint обмена кода и refresh (RFC 6749 §3.2/§6) |
| `revokeUrl` | нет | endpoint отзыва токена (RFC 7009) |
| `deviceAuthorizationUrl` | нет | endpoint device flow (RFC 8628 §3.1) |
| `clientId` | да | публичный `client_id` приложения (не секрет) |
| `scopes` | нет | scope'ы по умолчанию (дефолт `[]`) |
| `clientAuth` | нет | способ подтверждения клиента: `none` (PKCE, дефолт) / `client_secret_post` / `client_secret_basic` |
| `redirectUri` | нет | `redirect_uri` по умолчанию |

- **Env-оверрайд**: `SYNTH_OAUTH_PROVIDERS` — JSON-объект «имя → описание» (тот же формат). Провайдер из env **заменяет** одноимённого из `config.yaml`, остальные записи сохраняются. Невалидный JSON или набор, не прошедший валидацию, → предупреждение в журнале и **игнор**: кривой каталог не роняет старт инстанса (доступы просто не обновятся).
- **`client_secret` в каталоге нет** (инвариант 13) — только env `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или файл `{dataDir}/secrets/oauth/<provider>.client_secret`; см. раздел «Секреты внешних доступов (OAuth, ADR-105)» выше.
- Ключ карты совпадает с полем `provider` записи доступа; устройство подсистемы — [EXTERNAL_ACCESS.md](./EXTERNAL_ACCESS.md).

### Installer service-key (`security.bootstrapServiceKeys`, ADR-052/O1)

Секция задаёт **installer service-key'и**, которые провижинятся идемпотентно при
старте (core standalone и backend) — для машинной установки аддонов (MCP-серверы,
скиллы) и консент-чтения пользователей без ручного создания ключа через API.

Формат элемента:

| Поле | Обязательно | Назначение |
|------|-------------|------------|
| `label` | да | Уникальная метка ключа (`create`/`ensure` идемпотентность по ней, регистронезависимо) |
| `secret` | да | Plaintext-секрет (`synth_svc_…`; если префикс отсутствует — дописывается). At-rest хранится только sha256-хеш |
| `scopes` | да | Список известных scope (напр. `addons:install`, `users:read`) |
| `roles` | нет | Роли синтетического пользователя (не заданы — `USER`) |
| `description` | нет | Описание ключа |

Поведение: если ключа с такой `label` нет — создаётся с заданным секретом; если
есть — синхронизируются `scopes`/`roles` (**секрет не меняется**). Статус
(`created`/`updated`/`unchanged`) пишется в лог. Ошибка конфигурации одного ключа
**не роняет старт** (best-effort, лог без секретов).

**Приоритет**: env `SYNTH_BOOTSTRAP_SERVICE_KEYS` (JSON-массив, обычно из
k8s Secret) > `config.security.bootstrapServiceKeys` в `config.yaml`. Рекомендуется
держать секрет в env/Secret, а не в файле конфигурации.

В Helm-чарте `charts/synth` installer-ключ провижинится опцией `installerKey`
(создаёт Secret и прокидывает `SYNTH_BOOTSTRAP_SERVICE_KEYS`; `existingSecret` —
взять готовый Secret); подробности — `charts/synth/README.md`.

Пример (installer-ключ для установки аддонов):

```yaml
security:
  bootstrapServiceKeys:
    - label: addon-installer
      secret: "synth_svc_…"          # лучше передавать через env, не в git
      scopes: [addons:install]
      roles: [USER]
      description: "Установка аддонов (MCP/скиллы)"
```

```bash
# k8s: значение из Secret → env пода (приоритетнее config.yaml)
SYNTH_BOOTSTRAP_SERVICE_KEYS='[{"label":"addon-installer","secret":"synth_svc_…","scopes":["addons:install"]}]'
```

### Аудит исполнений shell (`security.commandAudit`, ADR-136)

Append-only журнал **фактов исполнения** команд `execute_shell`/`sandbox_exec`:
одна JSONL-строка на запись в `{dataDir}/audit/commands.jsonl` (или `path`).
На каждый запуск — две записи (`phase: "started"` до запуска,
`phase: "finished"` после), связанные одним `id`; тела stdout/stderr **не
пишутся** — только `bytesOut`, `truncated`, `outputSha256` и `exitCode`.

- **`enabled`** — мастер-выключатель. Профильный дефолт: **managed/backend —
  `true`** (`loadBackendConfig` → `baseDefaults`), **standalone — `false`**.
- **`retentionDays`** (дефолт 30) — срок хранения; очистка —
  `DELETE /api/v2/audit/commands?older_than_days=N` (ADMIN). `<= 0` — без ограничения.
- **`path`** — путь журнала; пусто → `{dataDir}/audit/commands.jsonl`.
- Env: `SYNTH_COMMAND_AUDIT_ENABLED` (bool), `SYNTH_COMMAND_AUDIT_RETENTION_DAYS`
  (целое). Приоритет env > `config.yaml` > профиль-дефолт; невалидное значение
  env игнорируется (журнал — наблюдаемость, а не права).

**Сбой записи блокирует выполнение**, если журнал включён: запись `started`
делается **до** запуска команды, и при ошибке записи (нет каталога, права,
диск) команда **не исполняется**, а модель получает `isError`-результат с
причиной. Сбой записи `finished` — только warning в лог (команда уже
выполнена, результат не ломается). Выключенный журнал поведение не меняет.

Команда в журнале **обезличена**: значения карты обфускации сессии (ADR-036)
заменяются плейсхолдерами, затем редакция шаблонов (`Bearer …`,
`--password=…`/`--token=…`/`--api-key=…`, URL с userinfo → `***`), и только
потом обрезка до 4 КиБ (`command`); `commandHash` — sha256 **полной**
обезличенной строки. У `sandbox_exec` команда — `commands.join(" && ")`.

Чтение — `GET /api/v2/audit/commands` (managed — ADMIN/AUDITOR, standalone —
`requireAuth`); метрики — `synth_command_audit_*` (см. `docs/OBSERVABILITY.md`).
Внешний чекер команд — проверка **на исполнителе** до `spawn` (ADR-136b-1): `SYNTH_EXECUTOR_COMMAND_POLICY_*`, контракты `http-json`/`opa`, fail modes и кэш — [docs/EXECUTION.md](./EXECUTION.md) §9.2. Зеркальная проверка в control plane и запись вердикта в аудит — `security.commandPolicy` (ниже).

### Зеркальный чекер команд (`security.commandPolicy`, ADR-136b)

**Опционален**: `enabled: false` (дефолт) — поведение прежнее, провайдер не
создаётся, командная политика не спрашивается.

Зеркальная проверка **в control plane**: в точке исполнения `execute_shell`/
`sandbox_exec` команда уходит внешнему чекеру **до** аудита `started` и до
запуска. `deny` — ранний отказ/UX: модель получает `isError`-результат
`Command denied by policy: <reason>`, команда не исполняется, в журнал
исполнений пишется **одна** запись (`phase: "finished"`, `decision: "deny"`,
`decidedBy: "policy"`, `durationMs: 0`, `provider`). `allow` — исполнение
продолжается, обе записи журнала несут `decidedBy: "policy"` и `provider`
(`kind`/`ruleId`/`latencyMs`/`action`).

**Граница безопасности — исполнитель** (ADR-136b-1): там проверка идёт до
`spawn`. Зеркало в control plane её не заменяет и в `inline`-режиме ничего не
гарантирует; оно даёт ранний отказ и след в аудите.

| Ключ | Дефолт | Env | Смысл |
|---|---|---|---|
| `enabled` | `false` | `SYNTH_COMMAND_POLICY_ENABLED` | мастер-выключатель (провайдер не создаётся при `false`) |
| `provider` | `http` | `SYNTH_COMMAND_POLICY_PROVIDER` | `http` (`POST {url}/v1/check`) или `opa` (`POST {url}{opaPath}`) |
| `url` | `""` | `SYNTH_COMMAND_POLICY_URL` | адрес чекера; **обязателен** при `enabled: true` |
| `tokenSecret` | `""` | `SYNTH_COMMAND_POLICY_TOKEN` | **путь** к файлу bearer-токена (не значение, инвариант 13) |
| `failMode` | `open` | `SYNTH_COMMAND_POLICY_FAIL_MODE` | недоступность чекера: `closed` → `deny`, `open` → `allow` + warning |
| `timeoutMs` | `2000` | `SYNTH_COMMAND_POLICY_TIMEOUT_MS` | таймаут запроса, мс (целое ≥ 1) |
| `opaPath` | `/v1/data/synth/exec/decision` | `SYNTH_COMMAND_POLICY_OPA_PATH` | путь OPA-решения (`provider: opa`) |

**Профильные дефолты.** `failMode`: standalone — `open` (схема), **managed/
backend — `closed`** (`loadBackendConfig` → `baseDefaults`; явный
`config.yaml`/env перебивает). Приоритет — общий (ADR-023): env > `config.yaml`
> профиль-дефолт > схема.

**`enabled: true` без `url` — ошибка старта** (fail-closed: иначе инстанс
молча работал бы без политики). Невалидные значения env (`provider`,
`failMode`, `timeoutMs`, `enabled`) — тоже ошибка загрузки конфигурации, а не
warn+игнор: это настройка безопасности.

**Runtime не переключается.** Провайдер строится при старте процесса; смена
`security.commandPolicy` (как и в разделе «Безопасность» UI) применяется
**после перезапуска** инстанса — переинициализации на лету нет (инвариант 24).

Ответ чекера: `http` — `{action, reason?, rule_id?, ttl_ms?}`; `opa` —
`{result: {allow, reason?, rule_id?}}`. Не-2xx, таймаут, невалидный ответ и
нечитаемый файл токена — «чекер недоступен» (по `failMode`), недоступность не
кэшируется. Кэш вердиктов: ключ `sha256(command + cwd + background)`, TTL —
`ttl_ms` ответа либо 60 с; `deny` кэшируется наравне с `allow`. Метрики —
`synth_command_policy_*` (см. `docs/OBSERVABILITY.md`).

**Развёртывание в Kubernetes.** Проверка на исполнителе включается значениями
чарта (env-таблица — [EXECUTION.md](./EXECUTION.md) §9.2): пул —
`executor.commandPolicy.*` (env `SYNTH_EXECUTOR_COMMAND_POLICY_*`, токен — Secret
файлом), динамические пулы provisioner'а — `provisioner.executorCommandPolicy.*`
(только при `provider: kubernetes`). `enabled` без `url` — ошибка рендера чарта;
токен в values не хранится (только Secret).

### Политики инструментов (`tools.policy` / `mcp.policy`)

Две **независимые** админские политики (ADR-071 §2.3; UI-раздел — ADMIN-категория):
`tools.policy` управляет только **встроенными** инструментами, `mcp.policy` —
только **MCP**-инструментами. Обе: `consistency` | `available` | `auto`
(дефолт `auto`). Per-session override — `session.settings.toolsPolicy` и
`session.settings.mcpPolicy` соответственно. Runtime-правка:
`GET/PUT /api/v2/settings/tools-policy` и `GET/PUT /api/v2/settings/mcp-policy`
(живое применение, persist в `settings.json`). MCP-блоки промпта
(`mcp.servers`/`mcp.tools`/`mcp.status`) всегда `volatile` и не входят в
кэшируемый `staticPrefixChars`.

### Отключение встроенных инструментов (`tools.disabled`)

Instance-wide настройка (ADR-071 §2.6; UI-раздел — ADMIN-категория `mcpAdmin`):
жёстко исключает встроенные инструменты из запроса **независимо** от
`tools.policy` — и по группам (`capabilities`, значения `ToolCapability`:
`file_read`, `file_write`, `shell`, `search`, `web`, `git_read`, `git_write`,
`task`, `mcp`), и по отдельным тулам (`tools`). Эффективный
набор = доступные агенту/режиму тулы − (union отключённых групп и имён).

`runtime`-инструменты (управление планом/todo, проект, reference, classify)
неотключаемы — иначе ломается инвариант ADR-039. Отключённые тулы не уходят в
запрос и не показываются в таблице состава промпта (в админ-UI их можно
включить/отключить). Runtime-правка: `GET/PUT /api/v2/settings/tools-disabled`
телом `{toolsDisabled:{capabilities,tools}}` (живое применение, persist в
`settings.json`).

### Предел вывода инструментов (`tools.outputMaxLines` / `tools.outputMaxBytes`)

Общий предел размера результата **любого** тула: применяется в единой точке вызова
(`executeToolDef`), поэтому ограничены и встроенные, и MCP-, и плагинные тулы.
Срабатывает более жёсткий из двух пределов.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `tools.outputMaxLines` | Предел числа строк в результате тула (≥ 1) | `2000` |
| `tools.outputMaxBytes` | Предел размера результата тула в байтах UTF-8 (≥ 1) | `51200` |

- Env — `SYNTH_TOOLS_OUTPUT_MAX_LINES` / `SYNTH_TOOLS_OUTPUT_MAX_BYTES`.
- **Тул, усекший вывод сам по своему лимиту** (пагинация `read_file`/
  `list_directory`, число совпадений `grep_files`), общий предел **всё равно
  применяется**: `metadata.truncated` означает «тул усек результат по своему
  лимиту», а не «тул уже уложился в байтовый бюджет». Тул не может отключить
  предел вывода (инцидент 2026-11-08: `grep_files` с одной строкой в 236 КБ
  пометил результат как усечённый и унёс в контекст модели 243 КБ).
- Повторно не режется результат, который **действительно** уложен в общий
  бюджет. Маркер `metadata.outputBounded` («тул сам уложил вывод в общий
  бюджет») **не отменяет** предел: его правдивость не проверяется, поэтому
  решение принимает фактический размер вывода. Вывод в бюджете остаётся как
  есть (с маркером и счётчиками тула, второго маркера нет), вывод больше
  бюджета — усекается, а в metadata попадают **фактические** `truncated: true`
  и `outputBounded: {shownLines, totalLines}` (поддельные счётчики тула
  перезаписываются). Аудит 0.13.8, исключение
  `tool-output-cap-bypass-via-metadata`: тул подставлял маркер и уносил
  600 001 байт в контекст модели.
- Маркер усечения самого тула (`metadata.truncationNote`) не теряется, когда
  общий бунд срезает хвост вывода: он возвращается в конец усечённого
  результата — рядом с общим маркером `tool.output_bounded`.
- Результаты с ошибкой (`isError`) не режутся — текст ошибки несёт диагностику,
  а не вывод.
- При усечении в конец текста добавляется пояснение `tool.output_bounded`: сколько
  строк показано из скольких и как сузить запрос; в metadata — `truncated: true` и
  `outputBounded: {shownLines, totalLines}`.
- **Полный текст не сохраняется**: усечённая часть вывода нигде не остаётся
  (в отличие от артефактов тулов) — при необходимости модель повторяет запрос
  с более узким условием.
- Это **не** замена собственным пределам тулов (`read_file` — 2000 строк/50 КБ,
  строка ≤ 2000 символов; `grep_files` — строка совпадения ≤ 2000 символов;
  `execute_shell` — свой кап вывода): общий предел стоит выше них и срабатывает
  последним.

```yaml
tools:
  outputMaxLines: 2000
  outputMaxBytes: 51200
```

### Скиллы (`skills.*`, ADR-126)

Секция `skills` управляет discovery скиллов, доверием проектным каталогам,
inline shell в шаблонных командах и удалёнными каталогами. Вызов скилла —
**только** `$name` (ADR-126 §3): `/`-команды и скиллы больше не конкурируют
за имена, `metadata.synth.command` не создаёт `/`-команду.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `skills.paths` | Доп. пользовательские каталоги скиллов (после project/instance) | `[]` |
| `skills.trustedProjectDirs` | Доверенные проектные каталоги (бинарный project-trust) | `[]` |
| `skills.inlineShell` | Разрешить `` !`cmd` `` в шаблонных командах (RCE-вектор, только для доверенных источников) | `false` |
| `skills.urls` | Удалённые каталоги (opencode-совместимый `index.json`) — **read-only индексация** в `{dataDir}/skills-cache` | `[]` |
| `skills.toolsets` | Именованные группы тулов → capabilities (см. ниже) | `{}` |

Порядок источников (приоритет, first-wins): `{project.workspace}/.synth/skills` >
`{dataDir}/skills` > `skills.paths` > внешние read-only каталоги
(`.opencode/skills`, `.opencode/skill`, `.claude/skills`, `.agents/skills`,
`~/.config/opencode/skills`) > `skills.urls`.

- **Project-trust:** недоверенный проектный каталог (нет в `trustedProjectDirs`)
  виден в реестре/диагностике (`untrusted`), но его скиллы и шаблонные команды
  не грузятся — не попадают в каталог для модели, `$`-вызов и core-тул
  `skill`.
- **`skills.urls`** кэшируются, индексируются и видны в реестре, но помечены
  **`trusted:false`** (в каталог для модели не попадают). Установка/обновление,
  trust-уровни и подписи удалённых каталогов — задача [PROP-068](./arch_decisions/prop-068-skills-agents-registry.md).
- **`skills.inlineShell`** по умолчанию выключен; при включении исполнение идёт
  только при `allow` от `PermissionEvaluator` (как `execute_shell`), с timeout,
  лимитом вывода и аудит-событием `command.inline_shell`; `deny`/`ask` —
  отказ без интерактива.
- **Builtin-скилл `skill-creator`** (`instance`/`system`, `trusted`) — встроенная
  инструкция по созданию проектного скилла в `{project.workspace}/.synth/skills`;
  доступен как `$skill-creator` (требует `file_read`/`file_write`); `/skill-creator` не поддерживается (ADR-126 §7).

### Проектные инструкции (`instructions.*`, ADR-069)

Автозагрузка репозиторных `AGENTS.md` в системный промпт (блок `[PROJECT INSTRUCTIONS]`, тир `context`):

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `instructions.enabled` | Глобальный тумблер автозагрузки | `true` |
| `instructions.claudeCompat` | Читать `CLAUDE.md`, если нет `AGENTS.md` | `true` |
| `instructions.contextCompat` | Читать deprecated `CONTEXT.md` | `false` |
| `instructions.windowRatio` / `minChars` / `maxCharsCeiling` | **Deprecated**: динамический кап от окна модели (`clamp(ratio*window, min, ceiling)`), применяется только если `maxChars` не задан | `0.06` / `20000` / `500000` |
| `instructions.maxChars` | Кап **корневого** файла merged-цепочки `AGENTS.md` (отключает динамику); **дефолт инстанса**, проект перекрывает (`Project.instructions`); runtime-override — `GET/PUT/DELETE /api/v2/settings/instructions` | `10000` |
| `instructions.totalMaxChars` | **Жёсткий лимит** суммарного объёма инструкций: при превышении контент обрезается, а над композером появляется баннер; только инстансный (проект не перекрывает) | `524288` |
| `instructions.headRatio` / `tailRatio` | Доли head/tail при обрезке | `0.7` / `0.2` |
| `instructions.lazy.{enabled,maxAncestors,maxChars,excludeDirs}` | Lazy-догрузка вложенных инструкций в tool-result; `maxChars` — кап **каждого остального** файла (промежуточные каталоги цепочки и lazy-подкаталоги; дефолт инстанса, проект перекрывает; runtime-override `/settings/instructions`) | `true` / `5` / `3000` / `[node_modules,.git,…]` |
| `instructions.fetch.{timeoutMs,cacheTtlSec,maxBytes}` | Политика fetch URL-источников | `5000` / `3600` / `262144` |
| `instructions.sources` | Доп. источники `{ kind: path\|url, value, position: before\|after, label?, ttlSec? }` | `[]` |
| `instructions.excludeProjects` | Проекты, где автозагрузка выключена | `[]` |
| `instructions.allowInstallTreeFallback` | Грузить инструкции внутри дерева исходников Synth | `false` |

- Discovery: цепочка `git root → … → workspace` (глубже = приоритетнее), на каталог `AGENTS.override.md` > `AGENTS.md` > `agents.md` > `CLAUDE.md` > `CONTEXT.md`; дедуп sha256.
- **`sources`:** `position: before|after` — до/после merged chain; `kind: path` — `value` относительный/glob/`~/`/абсолютный; `kind: url` — read-only fetch с TTL-кэшем `{dataDir}/instructions-cache` (`ttlSec` переопределяет `fetch.cacheTtlSec`), кап `fetch.maxBytes`.
- Каждый блок проходит **threat-scan** (ADR-036): `block` — не грузится, `flag` — с WARN-строкой.
- **Project-trust:** инструкции недоверенного проекта (нет в `skills.trustedProjectDirs`) не грузятся (статус `untrusted`). Каталог внутри `storage.workspacesRoot` доверяется **автоматически** (R3) — гейт общий для system-chain и lazy-догрузки; на project-trust скиллов (ADR-126) не влияет.
- **Install-tree guard:** внутри дерева исходников Synth инструкции не грузятся (статус `skipped-install-tree`), кроме `allowInstallTreeFallback: true`.
- **Кэш/инвалидация (R5, новых настроек нет):** результат резолвера кэшируется по подписи кандидатов (`mtime:size`, helper `engine/file-signature.ts`, общий со скиллами ADR-126); изменение/добавление/удаление файла инвалидирует, `ProjectInstructionsResolver.clear()` — принудительный сброс. В реальном ходе результат дополнительно мемоизируется на `turnId`.
- Отключение: `instructions.enabled=false`, `excludeProjects`, CLI `--ignore-rules`/`--safe-mode` (или env `SYNTH_IGNORE_RULES=1|true`; флаги приоритетнее env, работают для `serve` и `chat`), а также `session.settings.systemPrompt` override.
- Прозрачность: `GET /api/v2/context/instructions?session_id=…` и событие `context.instructions_loaded`; UI — секция «Проектные инструкции» в правой панели (вкладка «Сессия»).
- `/init` — builtin-команда (статус `prompt`), генерирует/обновляет `AGENTS.md`; скилл `synth-agents-md` (`$synth-agents-md`) — аудит/обновление инструкций.
- **Уведомление об обрезке:** при обрезке merged-цепочки или lazy-догрузки composer добавляет блок
  `instructions.truncated` (тир `context`, order 14 — перед блоком `instructions`) из ассетов
  `prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md` (переопределяемые через `{userDataDir}/user/system/`);
  в lazy-догрузке уведомление ставится в начало блока, если обрезан хотя бы один файл.
- **Гейт бюджета:** `pnpm agents:budget` (`scripts/agents-md-budget.mjs` +
  `scripts/agents-md-budget.json`, пороги `chain` 60 000 / `lazy` 20 000 символов, без исключений);
  маркер границы `<!-- agents-md:critical-end -->` — часть файла до маркера обязана влезать в порог.

### Slash-команды (`commands.*`, ADR-126)

Резолвинг `/`-команд выполняется в core. Секция `commands`:

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `commands.paths` | Доп. каталоги шаблонных `.md`-команд (после project/instance) | `[]` |
| `commands.bundlesPath` | Подкаталог `{dataDir}` для YAML-bundles | `skill-bundles` |
| `commands.conflict.mode` | Режим конфликтов имён: `bundle-wins` \| `conservative` \| `namespace` | `bundle-wins` |
| `commands.conflict.namespacePrefix` | Устарело: скиллов в `/`-каталоге нет (ADR-126 §7), `<bundle>:<skill>` не создаётся | `false` |
| `commands.maxArgumentsLength` | Лимит `$ARGUMENTS` | `10000` |
| `commands.maxRenderedBytes` | Лимит рендера шаблона/агрегата bundle | `200000` |

Источники шаблонных команд (приоритет): `{project.workspace}/.synth/commands` > `{dataDir}/commands` > `commands.paths`. Встроенные команды — `/help`, `/skills`, `/commands`, `/summary`, `/compact`, `/init` (ADR-069), `/review` (ADR-126 §1). `/summary` и `/compact` — ручное сжатие контекста (ADR-119; профиль `summarization`/`compaction`), настройки сессии не меняются. `/init` и `/review` — prompt-команды (статус `prompt`): `/init` генерирует/обновляет `AGENTS.md`, `/review` — ревью **изменений кода** в git-репозитории (без аргумента — незакоммиченные изменения, аргумент — commit/branch/PR; если git-репозитория или diff нет, модель сообщает, что ревью недоступно, а не выдумывает изменения). Скиллы в `/`-каталог **не входят**: их вызов — `$name` (`$skill-creator`, `$synth-agents-md`, …), список — `/skills`; `GET /commands` и `/`-автокомплит скиллов не содержат. `commands.conflict.namespacePrefix` больше не создаёт `<bundle>:<skill>`; режимы конфликтов описывают только builtin/template/bundle. `allowed-tools` во frontmatter — advisory (в права не транслируется).

Сниппеты (`#name`, ADR-126 §4) — контент-файлы markdown: `instance` — `{dataDir}/snippets`, `project` — `{project.workspace}/.synth/snippets`, `user` — `{dataDir}/snippets/users/<userId>`; приоритет `user > project > instance`, каноническое имя важнее алиаса. Раскрытие — в приёме промпта, до очереди; лимиты 15 раскрытий / 64 КБ; code-блоки не трогаются; проектные сниппеты недоверенного проекта видны, но не раскрываются. Имя — `[a-z][a-z0-9_-]{0,79}`.

### Скрипты проекта (`scripts.*`, ADR-126 §5)

Секция `scripts` — реестр объявленных скриптов проекта (`!`-запуск, ADR-126 §5).
Скрипт — **декларация** (markdown + frontmatter), а не исполняемый файл: интерпретатор
и аргументы — данные декларации; исполняемый файл остаётся обычным файлом репозитория.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `scripts.paths` | Доп. каталоги деклараций `.md` (после project/instance) | `[]` |

Источники деклараций (приоритет, first-wins): `{project.workspace}/.synth/scripts` >
`{dataDir}/scripts` > `scripts.paths`. Проектные декларации живут в
`{project.workspace}/.synth/scripts/<name>.md` и подчиняются **тому же trust-гейту**, что
скиллы и команды (ADR-126 §9): недоверенный проектный каталог виден в реестре
(`available: false`), но не запускается.

Формат декларации — markdown + толерантный YAML-frontmatter (тот же парсер, что у
скиллов; неизвестные ключи не ломают discovery):

```md
---
description: Поднять backend (:5000) и UI (:5002)
run: ./scripts/dev.sh
args: false
cwd: .
timeout: 86400
requires: [bash]
env: {}
shell: false
ready: ""
---
Локальная отладка без сборки пакетов. Останов — «Процессы» → dev.
```

| Ключ | Назначение | По умолчанию |
|------|-----------|--------------|
| `description` | Описание действия (1..1024) — для человека и агента | — (обязателен) |
| `run` | Команда запуска: путь к файлу (argv-форма) или строка (при `shell: true`) | — (обязателен) |
| `args` | Принимает ли скрипт аргументы (`!name a b`) | `false` |
| `cwd` | Рабочий каталог — **относительный** путь внутри периметра сессии | рабочий каталог сессии |
| `timeout` | Таймаут запуска, **в секундах** (1..86 400). Скрипт всегда запускается в фоне — действует потолок фонового режима | `86400` (сутки) |
| `requires` | Бинарные требования запуска (для shell-формы по умолчанию `bash`) | — |
| `env` | Доп. переменные окружения запуска (имена — `^[A-Za-z_][A-Za-z0-9_]*$`) | — |
| `shell` | `run` исполняется оболочкой (иначе — прямой запуск файла) | `false` |
| `ready` | Признак готовности — **сохраняется, детект вне объёма** | — |

Имя скрипта — `^[a-z0-9]+(-[a-z0-9]+)*$`: берётся из `name` во frontmatter, иначе — из
имени файла без `.md`. Advisory-подсказка по аргументам — `argument-hint` (в DTO —
`argumentHint`). Аргументы разбирает лексер скриптов (без shell-подстановок).

**Все запуски всегда фоновые** — это режим подсистемы, а не опция декларации: запуск
создаёт фоновый процесс (ADR-113), композер не блокируется до его завершения. Пары
`started`/`finished` пишутся в журнал исполнений (ADR-136) с одним `execution_id`.
Детект готовности (`ready`) — вне объёма.

### Группы тулов для скиллов (`skills.toolsets`)

`skills.toolsets` — словарь `имя → ToolCapability[]`. Экспандит `metadata.synth.requires_toolsets` скилла: проверка доступности идёт по `requires_capabilities ∪ expand(requires_toolsets)`. Пример:

```yaml
skills:
  toolsets:
    git: [git_read, git_write]
    web: [web]
```

### Внешние события (`events.*`, ADR-089)

Приём внешних событий и маршрутизация через `EventRouter` (ADR-089). Поля секции:

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `events.enabled` | Мастер-выключатель приёма внешних событий; `false` → `POST /api/v2/events` отвечает 503 `UNAVAILABLE` (CRUD привязок/правил/журнала остаётся) | `true` |
| `events.defaultMode` | Фоллбек Router, если ни `EventBinding`, ни правило не выбрали маршрут: `bound` — осознанный `drop no_route` с аудитом; `ephemeral` — создать временную сессию (агент по умолчанию) с TTL `events.ephemeralTtl` | `bound` |
| `events.ephemeralTtl` | TTL ephemeral-сессий (формат `24h`, `30m`, …) | `'24h'` |
| `events.journalRetentionDays` | Срок хранения журнала событий, дни (0 — без ограничения); очистка — pruner на старте и каждые 6 ч (`EventJournalStore.prune`) | `30` |
| `events.allowedSources` | Белый список источников (пусто — разрешены все) | `[]` |
| `events.dedupStore` | Источник дедупа событий: `memory` — in-process `Set` (single-process), `file` — межпроцессный атомарный claim на общем `dataDir` (`{dataDir}/events/dedup/<sha256(key)>`) | `memory` |
| `events.unknownAgentTemplate` | Поведение, если `agentTemplate` события/правила не резолвится в enabled-агента: `drop` — не создавать сессию, зафиксировать `agent_not_found` в журнале (fail-safe); `default-agent` — не задавать `agentRole` (сессия возьмёт агента по умолчанию) | `drop` |
| `events.keyRateLimitPerMinute` | Глобальный дефолт лимита запросов/мин на API-ключ привязки (0 — без лимита); конкретный ключ переопределяет `rateLimitPerMinute`; превышение → 429 `RATE_LIMITED` | `0` |
| `events.decisionRouting` | ADR-084 × ADR-089: умная классификация внешних событий decision-моделью. `false` — только декларативные правила; `true` — при промахе правил decision-модель выбирает шаблон агента (ephemeral-сессия). Требует настроенного `decision.*`; fail-safe: ошибка/низкая уверенность/нет агентов → фоллбек `defaultMode` | `false` |
| `events.autoBind` | ADR-089: фоллбек Router — если у события есть `identity.chatKey` или `identity.threadKey`, закрепить его за новой сессией (`EventBinding mode='bound'`) вместо `defaultMode`. Влияет **только** на фоллбек (явная привязка/правила/decision-маршрутизация приоритетнее). Защита от мусорных сессий: флаг выключен по умолчанию + `allowedSources` + per-key rate limit | `false` |
| `events.autoBindAgentTemplate` | ADR-089: шаблон агента auto-bind-сессий (id агента; пусто — агент по умолчанию). Неизвестный шаблон обрабатывается политикой `events.unknownAgentTemplate` | `''` |
| `events.identityMap` | ADR-089: **override**-карта идентичности внешнего отправителя на владельца синт-сессии. Основной источник владельца — привязки в **профиле** (`ProfileData.identities[]`, ключ `provider:externalId`; наполняются claim-flow — подтверждение владения id по одноразовому коду, API `POST /api/v2/me/identities/claim`). Карта задаёт **ручное** переопределение и приоритетнее профиля. Ключ — `identity.principalId` (`tg:<id>`; **предпочтителен** для владельца — человек, а не чат) либо `identity.chatKey` (`chat:telegram:<id>`; фоллбек — ЛС/чатовый уровень), значение — id пользователя инстанса. Применяется при материализации сессий `ephemeral`/`bind`; приоритет выше per-event владельца (аутентифицированный пользователь / создатель ключа привязки). Так Telegram-сессии человека попадают в его `listSessions({ userId })` и UI-список. Роли override-ветка **не** несёт — права считаются из профиля (см. ниже) | `{}` |

Правила маршрутизации `source/type/…` → сессия задаются через API (`/api/v2/events/routes`, §5.26)
и хранятся в `{dataDir}/events/routes.json` (`RouteRuleStore`, `ProjectRuleProvider`).
При `events.decisionRouting: true` после промаха декларативных правил срабатывает
decision-модель (`DecisionRuleProvider`, ADR-084): она выбирает шаблон агента из
enabled-агентов и создаёт ephemeral-сессию; при ошибке/низкой уверенности Router идёт
к фоллбеку `events.defaultMode` (fail-safe).

**Идентичности отправителей (claim-flow, ADR-089).** Записей в конфиге не требует:
при приёме события от неизвестного отправителя ядро автоматически выпускает одноразовый
код подтверждения (TTL 10 мин, хранится в `{dataDir}/events/identity-claims.json`) и
возвращает его в ответе `POST /api/v2/events` (поле `identityHint`). Пользователь вводит код
в профиле UI (`POST /api/v2/me/identities/claim`), после чего идентичность привязывается к
его профилю. Код доставляется отправителю **шлюзом**, и только в приватный чат (в группе не
показывается); активация на стороне шлюза — `GATEWAY_UNKNOWN_ACTION=hint` (дефолт `register`
кодов не показывает). Ручной override владельца — `events.identityMap` (приоритетнее профиля).

**Права внешнего отправителя (ADR-089, этап 5).** Прав в конфиге не требует — вычисляются на
приёме события:

- **База прав — роли профиля Synth** отправителя (`ProfileData.roles`; резолвинг внешнего
  отправителя → профиль, см. `events.identityMap` выше).
- **`identity.roles` — потолок**: роль из allowlist внешнего источника (напр.
  `GATEWAY_ALLOWLIST=chatId:ROLE` у Telegram-шлюза) **сужает** права профиля (пересечение),
  но **не повышает** их. Роль — ограничение, а не дарование.
- **Несопознанный отправитель** (нет профиля/идентичности) → **без прав Synth** (fail-closed):
  транспортное участие (сессия/чат) работает, привилегированные операции недоступны.
- Эффективные роли вычисляет `resolveEffectiveRoles` (`core`, `engine/events/identity-roles.ts`)
  и `deliver` кладёт их в `metadata` хода (`effective_roles`/`identity_linked`).
- **Enforcement (остаток):** permission-слой (`PermissionEvaluator`, ADR-029) роль-оси не имеет —
  глобальные роли проверяются на HTTP-уровне (`requirePermission`). Права машинного аккаунта
  шлюза (`SYNTH_API_KEY`/service-account) больше не «раздаются» внешним отправителям: сопознанный
  с ролью `USER` действует с пользовательскими правами, сужение работает. Полный role-aware
  enforcement — отдельный срез (альтернатива — ADR-052 service-key со scoped-токенами).

Пример:

```yaml
events:
  enabled: true
  defaultMode: bound
  ephemeralTtl: "24h"
  journalRetentionDays: 30
  allowedSources: []
  dedupStore: memory
  unknownAgentTemplate: drop
  keyRateLimitPerMinute: 0
  decisionRouting: false
  autoBind: false
  autoBindAgentTemplate: ""
  identityMap:
    "chat:telegram:123456": "user-uuid-or-login"
    "tg:123456": "user-uuid-or-login"
```

Часть полей (`enabled`, `defaultMode`, `ephemeralTtl`, `journalRetentionDays`, `allowedSources`,
`unknownAgentTemplate`, `keyRateLimitPerMinute`, `decisionRouting`, `autoBind`, `autoBindAgentTemplate`,
`identityMap`)
переопределяется в runtime через
`GET/PUT/DELETE /api/v2/settings/events` (live, без рестарта); `dedupStore` — deployment-настройка.

API (`POST /api/v2/events`, bindings, ключи привязок, journal) — `docs/API_V2.md` §5.26; устройство
шины/роутера — `docs/ARCHITECTURE.md` («Внешние события и хуки»).

### Исходящие webhooks (`webhooks.*`, ADR-052 этап II)

Подписки на события и HTTP-доставка подписчикам (`WebhookService` над `EventBus.subscribeAll`).
Секция — deployment-настройка; мастер-выключатель `enabled` и политики доставки.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `webhooks.enabled` | Мастер-выключатель доставки (opt-in); `false` — движок не доставляет, а мутации `/api/v2/webhooks` и тест отвечают 503 `UNAVAILABLE` (чтение доступно) | `false` |
| `webhooks.maxAttempts` | Число HTTP-попыток на доставку (1..10); между попытками — экспоненциальный backoff с джиттером | `5` |
| `webhooks.timeoutMs` | Таймаут одного HTTP-запроса, мс | `10000` |
| `egress.webhooks` | Политика цели доставки (ADR-099): `mode` `deny`/`allow`/`off`, `list`, `exceptions`; `off` — dev (снимает и требование `https`). Заменяет удалённый `webhooks.allowPrivateTargets` | `deny` приватных диапазонов |
| `webhooks.deliveryRetentionDays` | Срок хранения журнала доставок (`{dataDir}/webhooks/deliveries.jsonl`), дни; `0` — без ограничения; prune на старте и каждые 6 ч | `30` |

Пример:

```yaml
webhooks:
  enabled: false
  maxAttempts: 5
  timeoutMs: 10000
  deliveryRetentionDays: 30
# Политика цели доставки — в секции egress.webhooks (mode deny | allow | off), см. выше.
```

API и формат подписи (`/api/v2/webhooks`, подписки/ротация секрета/журнал/тест) — `docs/API_V2.md` §5.29;
устройство движка и адресная политика — `docs/ARCHITECTURE.md` («Внешние события и хуки»)
и [ADR-052](./arch_decisions/adr-052-public-api-platform.md).

### Планировщик расписаний (`scheduler.*`, ADR-051 срез / ADR-089)

Cron/interval-планировщик публикует события `source: 'cron'` через
`EventIngress`; маршрутизацию в сессии выполняет `EventRouter`
(правило `SchedulerRuleProvider`). Управление — API `/api/v2/schedules`
(`docs/API_V2.md` §5.27).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `scheduler.enabled` | Мастер-выключатель сервиса: `false` — тикер не стартует (CRUD расписаний и `run` остаются) | `true` |
| `scheduler.tickSec` | Период тика, секунды (1..3600) | `60` |
| `scheduler.catchUp` | Поведение при пропущенном на старте срабатывании: `skip` — Job `skipped` с пересчётом `nextRunAt`, `once` — одно догоняющее (`trigger:'catchup'`); расписание может переопределить полем `catchUp` | `skip` |
| `scheduler.jobRetentionDays` | Срок хранения Job-истории (`{dataDir}/scheduler/jobs.jsonl`), дни; `prune` на старте сервиса | `30` |
| `scheduler.leaderElection` | Выбор лидера-владельца тикера: `none` — каждый процесс считает себя лидером (single-process), `file` — file-лок `{dataDir}/scheduler/leader.lock` (stale `3×tick`), `postgres` — session-level advisory-lock БД (требует `storage.backend=postgres`; иначе — предупреждение и `AlwaysLeader`). Выбор лидера — периодический процесс (`LeaderCoordinator`: ретрай + heartbeat + детект потери), тикеры стартуют всегда, срабатывает только текущий лидер | `none` |
| `scheduler.crossProcessLocks` | Межпроцессная сериализация мутаций `ScheduleStore` (file-мьютекс `{dataDir}/scheduler/schedules.lock` поверх in-process `AsyncLock`); защита от потери `nextRunAt` при нескольких репликах. Под `storage.backend=postgres` неактуален: записи `schedules` — атомарные SQL-мутации, файловый лок не создаётся | `false` |

File-based флаги (`events.dedupStore: file`, `scheduler.leaderElection: file`,
`scheduler.crossProcessLocks: true`) рассчитаны на **общий `dataDir` на одном хосте/FS** и
по умолчанию выключены (поведение single-process не меняется). Для реплик без общего FS
используйте `storage.backend=postgres` и `scheduler.leaderElection: postgres` (advisory-лок
БД, ADR-097); K8s `Lease` — будущий шаг (ADR-051).

Пример:

```yaml
scheduler:
  enabled: true
  tickSec: 60
  catchUp: skip
  jobRetentionDays: 30
  leaderElection: none
  crossProcessLocks: false
```

### Плагины (`plugins.*`, ADR-090)

Секция задаёт политику слоя плагинов (Extension API v1): доверие, скан, установку и бюджеты точек
расширения. Runtime-override этих ключей — `GET/PUT/DELETE /api/v2/settings/plugins`
([API_V2.md](./API_V2.md) §5.36); **изменения применяются после перезапуска** (инвариант 24) —
рантайм плагинов (хост, загрузчик, эффективный конфиг) собирается при старте.

> Значения по умолчанию сверяются с кодом автоматически (`packages/shared` — тест дефолтов
> `plugins.*`): расхождение с `packages/shared/src/config/defaults.ts` ломает сборку.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `plugins.registry` | ADR-161: URL npm-реестра, из которого ставятся и обновляются плагины (установка по имени, `update`, проверка обновлений); нормализуется (trim, без завершающего слэша, хост в нижнем регистре). Env `SYNTH_PLUGINS_REGISTRY`; runtime-override в «Настройки → Плагины» | `https://registry.npmjs.org` |
| `plugins.trustedRegistries` | ADR-161: список URL реестров, плагинам из которых назначается trust-уровень `trusted` (даже если запрошен `community`); по умолчанию — наш реестр Gitea (`https://git.itphx.ru/api/packages/itphx/npm`), чтобы внутренние плагины ставились без `--trust trusted`. Пусто — доверие по реестру не повышается. Env `SYNTH_PLUGINS_TRUSTED_REGISTRIES` (JSON-массив или csv) заменяет список целиком; runtime-override в «Настройки → Плагины» | `["https://git.itphx.ru/api/packages/itphx/npm"]` |
| `plugins.enabled` | Мастер-выключатель слоя плагинов | `true` |
| `plugins.executionEnabled` | **Исполнение кода плагинов.** `false` — активация останавливается на шаге `import` (`plugin.execution_disabled`); установка/снятие и скан работают | `false` |
| `plugins.runtimeInstall` | Установка во время работы (`allow`/`deny`); `deny` — только deploy-time | `deny` |
| `plugins.trustFloor` | Минимальное доверие для **установки и активации** (`builtin`/`verified`/`trusted`/`community`); ниже порога установщик **отказывает в установке** (`plugin.trust_below_floor`) | `trusted` |
| `plugins.scan` | Статический скан содержимого (`enabled`/`disabled`). `disabled` вместе с `executionEnabled: true` — **fail-closed** (`plugin.scan_disabled_with_execution`) | `enabled` |
| `plugins.allowlist`/`plugins.denylist` | Имена расширений, которым разрешён/запрещён запуск (пусто — политика не применяется) | `[]` |
| `plugins.remoteAllowlist` | Allow-list для hybrid-контура (Ф7) | `[]` |
| `plugins.exactHostExceptions` | Путь к файлу точных исключений семвер-гейта (`host`, одна версия в строке) | `''` |
| `plugins.promptBlockMaxChars` | Бюджет символов **на блок** системного промпта от плагина (превышение — обрезка с маркером, `status: 'truncated'`) | `4000` |
| `plugins.llmFilterTimeoutMs` | Бюджет времени на один вызов фильтра LLM-вызовов; по истечении — `failMode` фильтра | `1000` |
| `plugins.deployDir` | Каталог бандлов, поставленных **образом/развёртыванием** (каждый подкаталог — бандл с `synth.pack` + `dist/`). Ставится при старте инстанса (манифест → скан → trust-floor → install-policy), затем активируется из lock. Пусто — deploy-плагинов нет | `/opt/synth/plugins` |
| `plugins.deployTrust` | Уровень доверия deploy-бандлов (`builtin`/`verified`/`trusted`/`community`). Ниже `trustFloor` — штатный отказ `plugin.trust_below_floor`; скан содержимого выполняется всегда | `trusted` |
| `plugins.managedReadonly` | Management-плагин (`deployDir`, lock `source: 'deploy'`) **нельзя** снять или переустановить через API/CLI — `403 plugin.managed_readonly`. Меняется только новым образом/переразвёртыванием. Действует независимо от режима инстанса | `true` |
| `plugins.embeddingProvider` | Провайдер эмбеддингов для сервиса фасада `facade.embed` (ADR-090, WP-F). Пусто — эмбеддинги не сконфигурированы: `facade.embed` бросает `plugin.embedding_not_configured` (плагин сам решает, деградировать ли). Плагин может перекрыть провайдера/модель в вызове | `''` |
| `plugins.embeddingModel` | Модель эмбеддингов для `facade.embed`. Пусто — берётся дефолтная модель провайдера | `''` |
| `plugins.memory.defaultProvider` | ADR-160: имя плагина-провайдера памяти по умолчанию (провайдер — активный `inline`-плагин с `provides.memory`, см. [MEMORY.md](./MEMORY.md) §1–§2) — действует для проектов без `project.memory.provider` и для сессий без проекта; env `SYNTH_PLUGINS_MEMORY_DEFAULT_PROVIDER`; имя, которого нет на инстансе, не ошибка — `missing:true` в `GET /api/v2/memory/providers`. Пусто — памяти нет | `''` |
| `plugins.hybrid.mode` | Режим **серверной политики плагинов в гибридном режиме** (Ф7): `off` — сервер **не ограничивает** плагины; `allowlist` — разрешены только плагины из `plugins.hybrid.allow` (пустой список — не разрешён никто) | `off` |
| `plugins.hybrid.allow` | Имена плагинов, которым сервер разрешает работать (релевантно только при `mode: 'allowlist'`) | `[]` |

```yaml
plugins:
  registry: https://registry.npmjs.org
  trustedRegistries: ["https://git.itphx.ru/api/packages/itphx/npm"]
  executionEnabled: false   # включить после установки и проверки плагинов
  runtimeInstall: deny
  trustFloor: trusted
  promptBlockMaxChars: 4000
  llmFilterTimeoutMs: 1000
  # Managed deploy-time (Ф5в): бандлы из образа/PVC.
  deployDir: /opt/synth/plugins
  deployTrust: trusted
  managedReadonly: true
  # Ф7: серверная политика плагинов в гибридном режиме.
  hybrid:
    mode: off        # off (по умолчанию) | allowlist
    allow: []        # имена разрешённых плагинов (только при allowlist)
```

- **Живые ключи.** `promptBlockMaxChars` и `llmFilterTimeoutMs` применяются **без перезапуска**
  (первый — со следующего хода, второй — к последующим регистрациям фильтров); остальные ключи секции
  (`executionEnabled`, `trustFloor`, `scan`, `runtimeInstall`, allow/deny) вступают в силу **после
  перезапуска** инстанса (инвариант 24).
- **Реестр и доверенные реестры (ADR-161).** `plugins.registry` — npm-реестр, из которого
  ставятся/обновляются плагины по имени (дефолт — `https://registry.npmjs.org`; для внутренних
  установок обычно `https://git.itphx.ru/api/packages/itphx/npm/`). `plugins.trustedRegistries` —
  реестры, плагины которых получают trust-уровень `trusted` (можно ставить без `--trust` при
  `trustFloor: trusted`); по умолчанию это наш реестр Gitea
  `https://git.itphx.ru/api/packages/itphx/npm` (env и runtime-override заменяют список целиком).
  Нормализованный адрес реестра пишется в запись
  `plugins.lock.json` (`registry`) и в ступень отката `previous`, поэтому
  `update`/`rollback` возвращаются в тот же реестр. Env-эквиваленты — `SYNTH_PLUGINS_REGISTRY`,
  `SYNTH_PLUGINS_TRUSTED_REGISTRIES` (JSON-массив строк или csv); runtime-override обоих ключей —
  «Настройки → Плагины» (`PUT /api/v2/settings/plugins`), применяется после перезапуска.
- **Где живут плагины**: `<home>/plugin/` (ADR-079) или `{dataDir}/plugin/` — `installed/<name>@<version>/`,
  `quarantine/` (ожидают подтверждения), `plugins.lock.json` (провенанс — источник истины для
  update/uninstall). Журнал — `{dataDir}/audit/plugins.jsonl`.
- **Bundle-only**: плагин — self-contained ESM-бандл (`dist/index.js`); npm-зависимости не
  резолвятся, `@itphx/*` — external (peer).
- **Порядок гейтов** (установка и активация): манифест → fail-closed (`scan=disabled` +
  `executionEnabled`) → trust-floor → скан → `runtimeInstall` → install-policy
  (`safe→allow`, `caution→ask` = карантин, `dangerous→block`).
- **Deploy-плагины (образ/PVC, Ф5в).** `deployDir` читается при старте: каждый подкаталог — бандл;
  битый манифест пропускается с предупреждением (старт не падает), совпадение версии и `content_hash`
  с lock — «skipped» (не переустанавливается). Скан и install-policy — **те же**, что у ручной
  установки (образ — доверенный источник кода, но не повод отключать проверку содержимого).
  `managedReadonly: true` запрещает снятие/`update` такого плагина через API/CLI: он меняется новым
  образом или переразвёртыванием каталога. Env-эквиваленты — `SYNTH_PLUGINS_DEPLOY_DIR`,
  `SYNTH_PLUGINS_DEPLOY_TRUST`, `SYNTH_PLUGINS_MANAGED_READONLY`.
- **Гибридная политика (Ф7).** `plugins.hybrid.mode`/`plugins.hybrid.allow` — серверная политика
  плагинов: локальный core в гибриде сверяется с ней **перед активацией** плагина (режим
  `allowlist` и плагина нет в списке → `403 plugin.hybrid_not_allowed`), а сервер отвергает
  server-scoped токен плагина, чей `plugin_id` вне списка (`403 PLUGIN_NOT_ALLOWED`). При
  `mode: 'off'` **сервер не ограничивает** плагины: проверка allow-list не применяется, но
  привязка заголовка `X-Synth-Plugin-Id` и scope `plugins:invoke` действуют всегда. Полный
  allow-list клиент берёт аутентифицированным запросом `GET /api/v2/settings/plugins` (блок
  `hybrid`); публичный сигнал режима — в `GET /auth/oidc-meta` (`plugins: {enabled, mode}`, без
  списка имён). Env-эквивалент режима — `SYNTH_PLUGINS_HYBRID_MODE`; список имён остаётся в
  `config.yaml`.
- **Модели эмбеддингов** (`plugins.embeddingProvider`/`plugins.embeddingModel`) — ими
  пользуется плагин памяти (индексы и recall) и микро-слой маршрутизации. Проверенные модели
  Ollama:

  | Модель | Размерность | Задержка | Объём | Рекомендация |
  |---|---|---|---|---|
  | `nomic-embed-text:latest` | 768 | ~0.1–2 с | 274 МБ | **По умолчанию** — быстро и компактно |
  | `nomic-embed-text-v2-moe:latest` | 768 | ~6 с (cold) | 958 МБ | Качество при **той же** размерности |
  | `qwen3-embedding:latest` | **4096** | 17–21 с | 4.7 ГБ | Только осознанно: объём векторов ×~5.3, нагрузка на хост |

  ```yaml
  plugins:
    embeddingProvider: ollama
    embeddingModel: nomic-embed-text:latest
  ```

  Env-эквиваленты — `SYNTH_PLUGINS_EMBEDDING_PROVIDER` / `SYNTH_PLUGINS_EMBEDDING_MODEL`
  (env выше конфига, ADR-023). Пустой провайдер — эмбеддинги не сконфигурированы
  (`plugin.embedding_not_configured`): индекс не строится, recall деградирует до keyword-поиска.

  **Egress.** Текст чанков уходит провайдеру эмбеддингов **без обфускации** (при индексании её
  нет, подробности — [MEMORY.md](./MEMORY.md) §10.1). Локальный Ollama не отправляет корпус
  наружу; внешний провайдер получает его целиком, а найденные фрагменты затем уходят в LLM.
  Индексируйте только те каталоги, которые не содержат чувствительного текста, и держите
  секреты вне рабочего каталога.

  Смена модели **помечает построенные индексы как `stale`** (в фингерпринте — фактическая
  модель `provider/model`): их нужно пересобрать (`synth memory rebuild <indexId>`). Подробности
  — [MEMORY.md](./MEMORY.md) §2.4.

### Аналитика и отчётность (`analytics.*`, ADR-102)

Секция задаёт только срок хранения **пред-агрегированных суточных роллапов**
аналитики (единица — сутки UTC). Отчёты и их параметры — [API_V2.md](./API_V2.md)
§5.32; пересборка роллапов из истории — [MAINTENANCE.md](./MAINTENANCE.md)
§«Аналитика: пересборка роллапов».

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `analytics.retentionDays` | Срок хранения роллапов (UTC-дни): бакеты со `day` раньше `utcDay(now − retentionDays)` удаляются прунером; `<= 0` — хранение без ограничения. Env — `SYNTH_ANALYTICS_RETENTION_DAYS` | `400` |

```yaml
analytics:
  retentionDays: 400
```

- **Запись — best-effort и не влияет на ход.** Роллапы инкрементируются на уже
  существующих швах (сохранение ответа, жизненный цикл сессии/инструментов через
  hook-шину, decision-каскад); ошибки порта логируются и не пробрасываются, ход
  агента не блокируется. В деградированном режиме хранилища (ADR-098) запись
  выключена.
- **Хранилище** — доменный порт `AnalyticsRollupRepository` (ADR-096): файловый
  backend — `{dataDir}/analytics/rollups.json` (ADR-005, атомарная запись),
  PostgreSQL — таблица `analytics_rollups` (миграция 003 драйвера).
- **Retention.** Прунер запускается сразу при старте и далее каждые 6 часов
  (таймер `unref`); ошибки очистки логируются и не роняют процесс.
- **Приватность.** Роллапы агрегированы: текста сообщений, содержимого промптов,
  ключей и PII в значениях нет; дериваты (`cache_hit_rate`, `output_tps`, …)
  не персистятся, а считаются на чтении.

### Вопросы пользователю (`questions.*`, этап 1 roadmap 0.12.4 — блок 3)

Секция задаёт поведение подсистемы «вопрос пользователю» (тул `question`): агент
задаёт вопрос с вариантами ответа, ход **ждёт** ответа пользователя. Ответ
приходит по `id` вопроса (`POST /api/v2/sessions/:id/questions/:qid/answer`).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `questions.timeoutMs` | Срок ожидания ответа, мс. `0` — **без таймаута** (по умолчанию): вопрос ждёт, пока ответят или его отменят (конец хода, «Стоп», ручная отмена). Тул `question` может задать срок для конкретного вопроса (`timeout` — **в секундах**, 300…86 400; не рекомендуется: ожидание обрывается). По истечении срока вопрос снимается с причиной `timeout`. Env — `SYNTH_QUESTIONS_TIMEOUT_MS` | `0` (без таймаута) |
| `questions.retentionDays` | Срок хранения терминальных записей вопросов (`answered`/`cancelled`), дни; `<= 0` — без ограничения. Env — `SYNTH_QUESTIONS_RETENTION_DAYS` | `14` |

```yaml
questions:
  timeoutMs: 0
  retentionDays: 14
```

- **Хранение** — доменный порт `QuestionRepository` (ADR-096): файловый backend —
  `{dataDir}/questions.json` (ADR-005, атомарная запись), PostgreSQL — таблица
  `questions` (миграция 021 драйвера).
- **Ожидание ответа — в памяти процесса.** Поэтому при старте все открытые
  вопросы снимаются с причиной `interrupted` (ожидание не пережило рестарт) —
  иначе вопрос «завис» бы навсегда.
- **Таймеры** — `unref` (не держат процесс); retention-очистка запускается сразу
  при старте и далее каждые 6 часов, ошибки логируются и не роняют процесс.
- **События** — `user_question.asked` / `user_question.answered` /
  `user_question.cancelled` в канале сессии (ADR-009/ADR-024, новых каналов нет).

### Фоновые прогоны (background.*, этап 1 roadmap 0.12.4 — блок 4)

Секция задаёт поведение единого реестра фоновой работы: фоновые **саб-агенты**
(`task({background: true})`, PROP-096/ADR-111) и фоновые **шелл-процессы**
(`execute_shell({background: true})`, ADR-113) живут в **одном** реестре —
второго хранилища нет. Лимиты считаются по сессии-владельцу (для саб-агента —
родительская сессия) и только по **живым** прогонам (`running`): завершённые
записи — история реестра, её чистит retention, и лимит она не занимает.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `background.enabled` | Мастер-выключатель фоновой работы. `false` — и `task({background: true})`, и `execute_shell({background: true})` отвечают ошибкой (`task.background_disabled` / `process.background_disabled`; ход не падает), а foreground-работа и реестр продолжают работать. Env — `SYNTH_BACKGROUND_ENABLED` | `true` |
| `background.maxSubagentsPerSession` | Максимум одновременно идущих фоновых саб-агентов на сессию-владельца; превышение → `background_limit_exceeded` (ошибка тула, ход не падает). Env — `SYNTH_BACKGROUND_MAX_SUBAGENTS_PER_SESSION` | `2` |
| `background.maxProcessesPerSession` | Максимум одновременно идущих фоновых шелл-процессов на сессию-владельца; превышение → `background_limit_exceeded`. Env — `SYNTH_BACKGROUND_MAX_PROCESSES_PER_SESSION` | `5` |
| `background.maxRunsPerSession` | Максимум **одновременно идущих** фоновых прогонов любого вида (саб-агенты + процессы) на сессию-владельца; терминальные записи лимитом не считаются — это история реестра, её чистит retention. Env — `SYNTH_BACKGROUND_MAX_RUNS_PER_SESSION` | `10` |
| `background.logMaxBytes` | Предел размера лога фонового процесса, байт; `0` — без ограничения. Предел **свой у каждого файла** (общий лог, логи потоков и живой лог foreground-команды `processes/live/<processId>.log`). Не путать с потолком выдачи лога за один HTTP-запрос (256 КиБ) — это разные величины. Env — `SYNTH_BACKGROUND_LOG_MAX_BYTES` | `10485760` (10 МиБ) |
| `background.retentionDays` | Срок хранения **терминальных записей реестра** (`completed`/`failed`/`cancelled`/`orphaned`) **и их логов** (общий, потоки, живой лог detach-прогона), дни; `<= 0` — без ограничения. Env — `SYNTH_BACKGROUND_RETENTION_DAYS` | `7` |

```yaml
background:
  enabled: true
  maxSubagentsPerSession: 2
  maxProcessesPerSession: 5
  maxRunsPerSession: 10
  logMaxBytes: 10485760
  retentionDays: 7
```

- **Хранение реестра** — доменный порт `BackgroundRunRepository` (ADR-096):
  файловый backend — `{dataDir}/processes/registry.json` (ADR-005, атомарная
  запись), PostgreSQL — таблица `background_runs` (миграция
  `021_background_runs` драйвера). Логи фоновых процессов — blob-хранилище
  (`BlobStore`), путь `processes/<id>.log` (общий лог) и файлы потоков
  `processes/<id>.stdout.log` / `processes/<id>.stderr.log`; предел
  `logMaxBytes` — **свой у каждого файла**).
- **Рестарт не возобновляет фоновые прогоны.** «Живые» хэндлы отмены живут в
  памяти процесса, поэтому при старте все записи `running` переводятся в
  `orphaned` с пометкой «interrupted by restart»: запись остаётся в реестре
  (честно показывает незавершённость), но прогона уже нет.
- **Таймеры** — `unref` (не держат процесс); retention-очистка запускается
  сразу при старте и далее каждые 6 часов, ошибки логируются и не роняют
  процесс. Чистятся **только** терминальные записи.
- **Глубина вложенности — 1**: саб-агент не может породить фонового
  саб-агента.
- **Фоновые процессы в `remote`-режиме идут через исполнителя** (протокол
  v3, `features.background`): процесс живёт на исполнителе, control plane
  наблюдает его опросом (журнал — 300 мс, состояние — 500 мс), поэтому лог
  дублируется (на исполнителе до `prune` и в control plane через `BlobStore`).
  Исполнитель **старой версии** (протокол < 3, фоновых маршрутов не знает) →
  `background_unsupported`: адрес без `features.background` в кандидаты на
  фоновый запуск не попадает, а пул без таких адресов даёт отказ `EBACKGROUND`.
  Для фоновых саб-агентов ограничение не действует.
- **События** — `process.started` / `process.stopped` / `process.exited` /
  `child.completed` / `child.failed` / `child.cancelled` в канале
  сессии-владельца (ADR-009/ADR-024, новых каналов нет). `process.stopped` —
  запрос остановки (один раз на прогон); терминальный статус приходит позже —
  `process.exited`.
- **Вывод виден с первой секунды.** Foreground-вызов `execute_shell` с
  доступным detach пишет tee в живой лог `processes/live/<processId>.log`
  (`ProcessService.openLiveLog`, лимит `logMaxBytes`): до перевода в фон это
  лог команды, после `adopt` — **тот же** файл становится логом прогона
  (`record.logPath`, префикс не копируется). Обычное завершение и «Стоп»
  удаляют файл; «сироту» (нет ссылки из реестра) прунер удаляет только по
  сроку 1 ч — иначе снёс бы лог идущей команды.
- **Авто-detach — только при вмешательстве пользователя.** Вмешательство в
  занятую сессию (`POST /api/v2/sessions/:id/prompt`) переводит блокирующие
  прогоны в фон: `steer`/`interrupt` — **до** обработки (включая `interrupt` без
  текста), `steer`/`interrupt` текст не требуют (включая `@user`-only).
  `mode=queue` прогоны **не** переводит — сообщение просто ждёт завершения хода
  (`QUEUE_FULL` не переводит). `background.enabled=false` не переводит.
  Публикуется `background.auto_detached`, только если хоть один прогон переведён.
  Гейт — живое значение `background.enabled`: при `false` авто-detach не
  выполняется. Ошибка перевода вмешательство не ломает (сообщение принимается,
  причина — в лог). Причина перевода (`user`/`message`) попадает в текст
  результата: ручной перевод — `background.detached.*`, авто-detach —
  `background.detached.*_message`. Порядок для `interrupt`: detach → `steerInbox`
  → прерывание генерации.

#### Runtime-управление (`/api/v2/settings/background`, ADR-145)

Все поля секции управляются из UI (админ-раздел «Фоновая работа» —
`GET/PUT/DELETE /api/v2/settings/background`), а не правкой файлов. Хранилище —
существующий JSON-документ настроек (`{dataDir}/settings.json` / PostgreSQL,
runtime-секция), отдельной миграции нет.

- **Приоритет — по каждому полю:** env (`SYNTH_BACKGROUND_*`) > runtime
  (UI/`settings.json`/PG) > `config.yaml` `background.*` > дефолт схемы.
- **Env-фиксация по полю.** Зафиксированное env значение блокирует только свою
  настройку: `PUT` с другим значением → `409 ENV_LOCKED` и `fields[]`, при этом
  **ни одно** поле запроса не применяется (частичный отказ не оставляет
  «половину» изменений). Фиксация `retentionDays` не мешает править `enabled`.
- **Валидация:** `enabled` — boolean; лимиты и `logMaxBytes` — целые ≥ 0
  (`0` — без ограничения); `retentionDays` — любое целое (`<= 0` — без
  ограничения). Неизвестный ключ/тип/граница → `400 VALIDATION_ERROR`.
- **Применяется сразу** (`restartRequired: false`): лимиты проверяются при
  каждом запуске прогона, `logMaxBytes` читается каждым писателем лога,
  retention — на каждом тике прунеров, `background.enabled` — в контексте
  каждого вызова тула. Аудит изменений — `scope:'background'`.

### Агенты (`agents.*`)

Предохранители прогонов агентов. `subagentMaxInputTokens` — ограничение **объёма промпта**
саб-агента (не окно модели): перед каждым LLM-вызовом цикла саб-агента считается оценка
промпта (`messages` + `systemPrompt` + описания инструментов, `estimatePromptChars` →
`estimateTokens`), и при превышении провайдер **не вызывается** — прогон корректно
завершается детерминированным отчётом (без LLM): токены, число выполненных шагов и
незавершённые задачи (из todo-списка дочерней сессии либо из описания задачи). Оценка
использует **калиброванный chars-per-token модели** прогона (`token_ratios`, тот же
загрузчик, что у основного оркестратора); нет калибровки/ошибка загрузчика — дефолт `4`
(fail-open). Отчёт
сохраняется обычным assistant-ответом дочерней сессии со статусом `completed`, в metadata —
`context_budget_exceeded`/`context_budget_tokens`/`steps`, родителю публикуется событие
`subagent.context_budget`. Модели не дают «доработать» — это защита от раздувания истории
(цена, деградация модели, лимиты провайдера). **Дефолт — `0` (без лимита)** (паритет с
opencode: отдельного token-бюджета сабагентов там нет — есть `steps` у агента,
`experimental.subagent_depth` и авто-компакция `compaction.auto/keep/buffer`). У саб-агентов
теперь есть **собственная авто-компактизация** (`contextOptimization: 'compaction'` у ребёнка,
ADR-128): контекст ребёнка сжимается на границе шага прогона, поэтому длинный прогон обычно
не доходит до переполнения. Предохранитель остаётся **страховкой** объёма промпта (срабатывает
уже по сокращённому контексту) — при `0` он выключен, и если авто-компактизация по какой-то
причине не сработала (нет режима, cooldown после неудачного сжатия, сжатие не помогло),
длинный прогон может упереться в окно модели или ошибку провайдера — для tool-heavy агентов
рекомендуется задать лимит (UI «Пределы саб-агентов»/`/api/v2/settings/agents-limits` или
`config.yaml`), либо оставить `0` осознанно.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `agents.subagentMaxInputTokens` | Предохранитель по объёму промпта саб-агента, входные токены (оценка); `0` — без ограничения (дефолт). При превышении прогон завершается отчётом, а не ошибкой провайдера. Настраивается в UI (Настройки → «Пределы саб-агентов») / `GET/PUT/DELETE /api/v2/settings/agents-limits`; приоритет env > runtime > config. Env — `SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS` | `0` |
| `agents.subagentDepth` | **Резерв на будущее:** вложенность саб-агентов **отключена** правилом `task: deny` (`engine/permission/derive.ts`) — сабагент не может вызвать `task`. Поле и проверка глубины по цепочке сессий `sessionOrigin: 'subagent'` (`resolveSessionDepth`) сохранены для будущего включения; пока `task` у ребёнка запрещён, проверка не срабатывает. Глубина — число **подряд идущих** сессий с `sessionOrigin: 'subagent'` вверх по `parentId`: корневая сессия и пользовательский форк (`sessionOrigin: 'fork'`) — 0, их саб-агент — 1; форк глубину не увеличивает. Включение вложенности — **отдельным решением** (снятие `deny`, тест на глубину, проверка `question`/`task` в промпте ребёнка), а не сменой значения. Env — `SYNTH_AGENTS_SUBAGENT_DEPTH` | `1` |

- **Приоритет шаг-лимита.** Финальный шаг-отчёт по `maxSteps` (механика opencode) превышением
  бюджета не считается: иначе отчёт по лимиту шагов не был бы получен вовсе.
- **Отчёт по лимиту шагов (механика opencode).** Лимит шагов агента задаётся в **определении агента**
  (`AgentDefinition.maxSteps`, админка «Агенты»), а не в `agents.*`. Когда лимит исчерпан, выполняется
  ещё один обычный шаг: инструменты остаются в запросе, вызов запрещён `tool_choice: 'none'`,
  инструкция «только текст» вставляется assistant-префиллом. Если текстового отчёта нет, у **основного**
  агента подставляется текст ключа `session.steps_limit` (`{limit}`: «Лимит шагов исчерпан…»), статус
  ответа — `limit`, в финальном сообщении и в `stream.done` — `step_limit_reached: true`; у
  **саб-агента** — `task.steps_limit_empty`/`task.steps_limit` (`[steps_limit]`). Раньше в этой ветке
  основного агента подставлялся посторонний `session.max_iterations` (он остался только у шагов
  пайплайнов).
- **Оценка недоступна** (нет данных/пустой промпт) — не блокируем (fail-open).
- Оценка — по **калиброванному** chars-per-token модели прогона (`token_ratios`; тот же
  загрузчик, что у основного оркестратора); эвристика 4 применяется только при отсутствии
  калибровки/ошибке загрузчика (fail-open). Это предохранитель, а не точный подсчёт токенов модели.
- **Лимит глубины (`subagentDepth`) — резерв на будущее, не действующее ограничение.** Сейчас
  вложенность саб-агентов **отключена**: `task` у саб-агента — `deny`
  (`engine/permission/derive.ts`), поэтому ребёнок не может запустить ребёнка вовсе, независимо
  от значения. Поле и проверка глубины по цепочке сессий `sessionOrigin: 'subagent'` (при
  превышении — `task.depth_limit` **до** создания дочерней сессии) сохранены для будущего
  включения; документация и UI не должны обещать «при лимите 1 саб-агент может запустить
  саб-агента». Глубина считается числом **подряд идущих** сессий с `sessionOrigin: 'subagent'` по
  цепочке `parentId` вверх: корневая сессия — 0, её саб-агент — 1, внук-саб-агент — 2. Обход
  останавливается на первом не-сабагенте, поэтому **пользовательский форк** (`sessionOrigin:
  'fork'`, `parentId` есть) — корень своей ветки и глубину не увеличивает. Включение — отдельным
  решением (снятие `deny`, тест на глубину, проверка `question`/`task` в промпте ребёнка). `0` —
  без ограничения.

```yaml
agents:
  subagentMaxInputTokens: 0   # 0 — без лимита (дефолт)
  subagentDepth: 1            # резерв: вложенность отключена правилом `task: deny`
```

### Восстановление после рестарта (`recovery.*`)

Бюджет автовосстановления прерванных ходов (ADR-149). После старта инстанс возобновляет
ходы с durable-маркером (`currentStream.owner`) — **деревом от корня** (ADR-155 п. 6):
**основные** сессии — прежним путём (сначала доигрывание открытых `task`-вызовов, затем процессор
очереди + resume-сообщение), а **дочерние** сами не запускаются: ребёнок, чей `parentCallId` ещё
открыт у родителя, доигрывается **его вызовом** (итог — `tool`-результат того же `tool_call_id`);
ребёнок-сирота (вызов родителя уже закрыт) получает только ремонт истории и запись остановки
(`reason='restart'`), без прогона — продолжение инициирует человек (`task.resume_session_id`).
Бюджет считается **на ход** (durable счётчик в `session.status.recovery`) плюс
детект crash-loop по меткам попыток.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `recovery.autoResume` | Мастер-выключатель автовосстановления. `false` — прерванные ходы не возобновляются (деградация до «терминализировать»). Env — `SYNTH_RECOVERY_AUTO_RESUME` | `true` |
| `recovery.maxAttempts` | Максимум автовосстановлений **одного хода**; превышение → ход терминализируется (`failed`/`orphaned`), в историю пишется запись причины остановки. Env — `SYNTH_RECOVERY_MAX_ATTEMPTS` | `3` |
| `recovery.crashLoop.windowMinutes` | Окно детекта crash-loop (минуты). Env — `SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES` | `10` |
| `recovery.crashLoop.maxRestarts` | Сколько попыток/рестартов в окне считаются crash-loop'ом; превышение → терминализация. Env — `SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS` | `3` |

- **Приоритет** — env `SYNTH_RECOVERY_*` > runtime (UI `GET/PUT/DELETE /api/v2/settings/recovery`, `settings.json`/PG) > `config.yaml` > дефолт (ADR-023; runtime-слой добавлен остатком ADR-149). Секция действует в **standalone и managed**.
- **Изменение из UI** — «Настройки → Фоновые прогоны → Восстановление после рестарта» (`background-recovery`): поля `autoResume`/`maxAttempts`/`crashLoop.*`, бейджи источника и env-фиксации (env-зафиксированное поле → `409 ENV_LOCKED`, ничего не применяется), аудит `scope:'recovery'`. Значения читаются **один раз при старте**, поэтому применение — со следующего перезапуска (`restartRequired: true`).
- **При отказе** (выключено / исчерпан бюджет / crash-loop) ход не возобновляется: он
  терминализируется, в историю сессии-владельца пишется durable-запись
  `execution_stopped` (`reason='orphaned'`, ADR-150), запись реестра фонового прогона
  обновляется; ручной повтор — `POST /api/v2/sessions/:id/recovery/retry` (сбрасывает счётчик).
- **Одиночная реплика.** Автовосстановление рассчитано на один инстанс-владелец данных (standalone и
  одна реплика managed). При нескольких репликах нужен claim/lease (PROP-105); до его появления
  единственность восстановителя **не гарантируется**, поэтому multi-replica-развёртываниям
  рекомендуется `recovery.autoResume: false`.
- **Побочные эффекты не откатываются.** Восстановление возобновляет ход, но уже выполненные
  инструменты могут выполниться повторно (at-least-once; тот же контракт, что у рестарта,
  ADR-092 п. 7).

```yaml
recovery:
  autoResume: true
  maxAttempts: 3
  crashLoop:
    windowMinutes: 10
    maxRestarts: 3
```

### Лимиты запросов (`limits.*`)

Лимит **тяжёлых операций с сессиями** — запросов, которые целиком переносят историю и
потому дороги по данным и CPU: `POST /api/v2/sessions/import`,
`POST /api/v2/sessions/import-batch`, `GET /api/v2/sessions/:id/export`,
`POST /api/v2/sessions/:id/fork`, `POST /api/v2/sessions/:id/merge`. Это защита от
случайного или намеренного «залива» инстанса переносами (скрипт публикации, цикл
форков, повторные импорты), а не интерактивный лимит чата: обычная работа с сессией
(`prompt`, чтение истории, правки) им не ограничена.

Счёт ведётся **на креденту** — ключ лимитера `Authorization` (для запросов без
заголовка — `x-forwarded-for`), окно 60 секунд. Значение одинаково для всех операций,
но **счётчики раздельные по семействам**: импорт (включая пакетный `import-batch`) —
один счётчик, экспорт — свой, форк — свой, `merge` — свой; исчерпанный лимит экспортов
не блокирует форк. `0` — лимит выключен (счётчик не ведётся).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `limits.sessionOpsPerMinute` | Лимит тяжёлых операций с сессиями (`import`/`import-batch`/`export`/`fork`/`merge`), запросов в минуту на креденту; `0` — без лимита. Настраивается в UI (Настройки → «Безопасность» → «Лимиты запросов») / `GET/PUT/DELETE /api/v2/settings/limits`; приоритет env > runtime > config. Env — `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` | `10` |

```yaml
limits:
  sessionOpsPerMinute: 10   # 0 — без лимита
```

- **Применяется без рестарта.** Лимитеры читают резолвер на каждый запрос, поэтому
  `PUT /api/v2/settings/limits` (или `DELETE` — сброс к env/config/default) действует
  на следующий же запрос, `restartRequired: false`. Источник эффективного значения
  (`env`/`runtime`/`config`/`default`) и env-фиксация (`envLocked`) отдаются в том же
  ответе.
- **Приоритет:** env `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` > runtime (`settings.json`/PG,
  UI/API) > `config.yaml` `limits.sessionOpsPerMinute` > `10`. При env-значении runtime
  заблокирован: `PUT` другого значения → `409 CONFLICT`, из UI поле недоступно.
  Невалидное env-значение (не целое ≥ 0) — предупреждение в лог и игнор (fail-soft),
  действует следующий по приоритету источник.
- **`0` — без лимита.** Значение `0` (в env/runtime/config) полностью выключает
  ограничение; отрицательные и дробные значения не принимаются: схема конфига — целое
  ≥ 0, `PUT` отвечает `400 VALIDATION_ERROR`.
- **Пакетный импорт — один хит.** `POST /api/v2/sessions/import-batch` (до 200 сессий в
  запросе) расходует одну единицу лимита, а не по единице на сессию. Публикация проекта
  режется на такие запросы **по 20 сессий** (`IMPORT_BATCH_CHUNK`), поэтому расход хитов =
  число запросов (≈ 1 хит на 20 сессий), а не 1 на проект. Запросы переноса используют
  увеличенный таймаут (**120 с**) — лимит на них не влияет.
- **Счётчики in-memory, per-process.** В multi-replica инстансе лимит действует **на
  реплику**, а не на инстанс целиком: суммарная пропускная способность растёт с числом
  реплик, а сброс процесса обнуляет окна. Для жёсткого общего лимита нужен внешний
  rate limiter (прокси/шлюз) — в приложении его нет.
- **Превышение → `429` с `Retry-After`.** Ответ `{error:{code:'RATE_LIMITED', message}}`
  и заголовок `Retry-After` — целые секунды до конца текущего окна (минимум 1). Клиенту
  (скрипту публикации) достаточно подождать указанное время и повторить.
- **Где применяется.** Лимитер навешен в managed backend (`packages/backend/src/routes/sessions.ts`)
  — там же живут backend-only `import`/`import-batch`/`export`. В standalone-core настройка
  читается и хранится, но счётчиков нет: маршрутов импорта/экспорта в core-сборке не существует,
  а `fork`/`merge` там не ограничиваются (лимитер передаётся из backend middleware'ом).

### Лимиты и бюджеты (`budgets.*`, только runtime)

Лимит **расхода** — сколько пользователь или проект может потратить за календарный день или
месяц: стоимостью (в одной валюте) и/или токенами. Решение — [ADR-157](./arch_decisions/adr-157-cost-token-budgets.md);
HTTP-контракт — [docs/API_V2.md](./API_V2.md) §5.21, метрика отказов —
[docs/OBSERVABILITY.md](./OBSERVABILITY.md).

Секция задаётся **только в runtime** (`settings.json`/PG) — в `config.yaml` и env её нет:
правил много, они структурные, и декларативного описания в конфиге решением не вводилось.
Настраивается в UI (Настройки → «Лимиты и бюджеты») либо
`GET/PUT/DELETE /api/v2/settings/budgets`; текущий расход —
`GET /api/v2/settings/budgets/usage?userId=&projectId=`.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `budgets.defaults.user`, `budgets.defaults.project` | Правило по умолчанию для всех пользователей/проектов, у которых нет индивидуальной записи | не задано (лимита нет) |
| `budgets.users.<userId>`, `budgets.projects.<projectId>` | Индивидуальное правило области; приоритетнее `defaults`; не более 500 записей в каждой карте | — |
| `budgets.*.period` | Период лимита: `day` (календарные сутки UTC) или `month` (календарный месяц UTC) | `day` |
| `budgets.*.cost` | Денежный лимит `{amount ≥ 0, currency}`; `currency` — из `RUB`/`USD`/`CNY` (каталог провайдеров) | не задан |
| `budgets.*.tokens` | Лимит суммарных токенов (input + output + cache read/write + reasoning), целое ≥ 0 | не задан |
| `budgets.*.mode` | `soft` — разрешить доиграть начатый ход; `hard` — не принимать новые запросы; `both` — и то, и другое | `both` |
| `budgets.*.bypassRoles` | Роли, на которые лимит не действует (не более 16); пустой список — дефолт `["ADMIN","LEAD"]` | `["ADMIN","LEAD"]` |

- **Одна валюта на лимит.** Правило сравнивает расход **только в валюте `cost.currency`**:
  курсов в инстансе нет, поэтому расход в другой валюте лимит не приближает — он виден
  отдельно в отчёте `usage` (`costByCurrency`). Нужен общий предел в двух валютах — задаются
  два правила (по одному на область).
- **Период — календарный UTC.** Окно `day` — от начала текущих суток UTC, `month` — от 1-го
  числа текущего месяца UTC до текущих суток включительно. Это те же сутки, в которых
  агрегируются роллапы аналитики ([ADR-102](./arch_decisions/adr-102-analytics-reports.md));
  окно в TZ инстанса не считается — иначе лимит и отчёт расходились бы.
- **Источник расхода — роллапы аналитики плюс дельта.** База — агрегат `usage` за окно
  (кеш 30 с), поверх него — in-memory дельта уже сделанных шагов текущих ходов (живёт 10 мин):
  без неё лимит не видел бы расход хода до его финализации и один длинный ход перерасходовал
  бы порог. Ошибка выбора — в сторону отказа (лимит может сработать на шаг раньше).
- **Fail-closed при недоступных роллапах.** Если порт роллапов недоступен (деградированное
  хранилище, [ADR-098](./arch_decisions/adr-098-storage-degraded-recovery.md)), расход считается
  неизвестным, а лимит — **исчерпанным** по режиму правила: «нет данных» не означает
  «нет ограничения». Признак — `degraded: true` в отчёте `usage` и предупреждение в лог
  (не чаще раза в минуту).
- **Режимы.** `soft` проверяется на границе шага: начатый ход доигрывается (модель получает
  уведомление «бюджет исчерпан, заверши работу»), после финала пишутся durable-причина
  остановки `budget_exhausted` и `status.queue_stopped` (следующий ход не стартует без человека
  или нового ввода). `hard` проверяется до постановки сообщения в очередь — на общем шве
  доставки: HTTP-приём промпта → `429 BUDGET_EXHAUSTED` с `details{scope, period, limit, used, currency?}`,
  WS-кадр `send_message` → кадр `error` с тем же кодом, cron/таймер и фоновая доставка → запись
  в лог без постановки в очередь (сообщение, уже вернувшееся в очередь, лимит тоже не обходит —
  проверка повторяется на захвате).
- **Bypass.** Лимит не действует для восстановления и ремонта (`metadata.resumed`: recovery/retry,
  `resume-subagent`, boot-доигрывание, `turn-repair` — это доигрывание уже принятого хода, а не
  новый расход) и для ролей `bypassRoles` — по умолчанию `ADMIN` (управляет лимитами и не должен
  запирать сам себя) и `LEAD` (сквозной обзор). Локальный владелец standalone имеет роль `ADMIN`
  и потому под лимит по умолчанию не попадает.
- **Применяется без рестарта.** Правила читаются на каждое решение о приёме/шаге, поэтому
  `PUT`/`DELETE /api/v2/settings/budgets` действует сразу (`restartRequired: false`), а кеш расхода
  и кеш субъекта при мутации сбрасываются — новый лимит не ждёт истечения TTL. Источник
  эффективного значения (`runtime`/`default`) отдаётся в ответе; `envLocked` всегда `false`
  (env-переопределения секции нет).
- **Права и аудит.** Чтение — `ADMIN`/`LEAD` (в managed), запись — `ADMIN`; мутации пишутся в
  журнал решений `scope:'limits'` (та же область, что у `limits.sessionOpsPerMinute`).

```json
{
  "defaults": { "user": { "period": "day", "cost": { "amount": 5, "currency": "USD" }, "mode": "both" } },
  "users": { "u_42": { "period": "month", "tokens": 2000000, "mode": "soft" } },
  "projects": { "prj_7": { "period": "month", "cost": { "amount": 100, "currency": "RUB" }, "bypassRoles": ["ADMIN", "LEAD", "OWNER"] } }
}
```

### Время жизни сессии (`auth.sessionMaxAgeMinutes`)

Сколько действует cookie-сессия — и в **managed** (`user_session`), и в **standalone**
(`synth_session`). Раньше TTL был константой сборки (24 ч): в standalone его нельзя было
изменить вовсе, в managed — только env-переменной `SYNTH_SESSION_MAX_AGE`.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `auth.sessionMaxAgeMinutes` | Время жизни cookie-сессии, **минуты** (целое 1…525600). Настраивается в UI (Настройки → «Безопасность» → «Время жизни сессии») / `GET/PUT/DELETE /api/v2/settings/auth`; приоритет env > runtime > config. Env — `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` | `1440` (24 ч) |

```yaml
auth:
  sessionMaxAgeMinutes: 1440   # 1…525600; 0 и отрицательные — ошибка валидации
```

- **Применяется к новым входам без рестарта.** Cookie выдаётся с текущим TTL на каждый
  логин: cookie-сеттеры standalone (`auth/local.ts`) и managed (`auth/middleware.ts`)
  читают живой резолвер `resolveSessionMaxAge`, поэтому `PUT /api/v2/settings/auth`
  (или `DELETE` — сброс к env/config/default) действует сразу, `restartRequired: false`.
- **Уже выданные сессии тоже подчиняются новому TTL (B1).** Cookie standalone несёт время
  выдачи (`{v:3, …, iat}`), а managed хранит `iat` в записи серверной сессии; сервер
  проверяет `now - iat` против **текущего** TTL. Сокращение TTL истекает ранее выданные
  сессии сразу (рост TTL их не продлевает — абсолютный `Max-Age` не меняется), а открытые
  долгоживущие каналы (WS/SSE) закрываются на следующем такте: WS — кодом `4401`, SSE —
  завершением стрима. Cookie старого формата (v1/v2, без `iat`) не принимаются — после
  обновления нужен однократный перелогин.
- **Приоритет:** env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime (`settings.json`/PG,
  UI/API) > `config.yaml` > `1440`. При env-значении runtime заблокирован: `PUT` другого
  значения → `409 ENV_LOCKED` (с `fields:['sessionMaxAgeMinutes']`), из UI поле недоступно.
  Невалидное env-значение (не целое в границах) — предупреждение в лог и игнор (fail-soft).
- **Legacy-имя `SYNTH_SESSION_MAX_AGE`** (минуты, managed-профили) остаётся рабочим
  алиасом с однократным `warn` в лог; новое имя `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES`
  приоритетнее (при обоих значениях legacy игнорируется).
- **Правка аудируется:** `scope:'auth'`, `action:'update'|'reset'`, `before`/`after` —
  только значение TTL в минутах (не секрет).

### Авто-заголовок сессии (`session.autoTitle`)

Имя новой сессии генерируется автоматически — **сразу после первого сообщения
пользователя** (начало хода, до ответа ассистента), а не после ответа. LLM-вызов
заголовка — **fire-and-forget**: ход не ждёт его, расход учитывается как
aux-вызов (`agent: 'title'`).

Авто-именование срабатывает, пока заголовок сессии ещё дефолтный (`New session`) —
**пользовательский заголовок не перетирается**; после `maxAttempts` диалоговых реплик
авто-имя больше не пытается (заголовок можно обновить вручную). Дочерние сессии
(саб-агенты) не авто-именуются.

Правило попыток (N — число диалоговых реплик пользователя; служебные реплики —
steer-инъекции, уведомления фоновых прогонов, сообщения шедулера — не считаются):

| N | Условие | Что делает |
|---|---------|-----------|
| 1 | реплика — «chatter» (приветствие/смолток: «привет», «как дела», «ok» и т.п.; без вложений и короче `minSignalChars`) | генерация **откладывается** — LLM не вызывается вовсе, заголовок остаётся `New session` |
| 1 | есть сигнал задачи | заголовок по первому сообщению |
| 2..`maxAttempts` | заголовок всё ещё дефолтный | заголовок по диалогу: `Original request` + `Recent conversation` (бюджет 8000 символов, обрезка с хвоста) |
| > `maxAttempts` | — | авто-имя больше не пытается; доступна ручная регенерация |

Счётчик попыток **не персистится** — он выводится из истории сессии, поэтому правило
работает одинаково до и после рестарта (идемпотентно).

Фоллбек при ошибке/пустом/слишком длинном ответе LLM — заголовок из **первой
реплики с сигналом задачи** (первая непустая строка, ≤ 60 символов, markdown-разметка
снята). Для приветствия/смолтка фоллбек не строится — заголовок не меняется.

**Ручная регенерация.** `PATCH /api/v2/sessions/:id` с телом `{"title": ""}` — сервер
синхронно генерирует заголовок по диалогу и возвращает DTO сессии (как у обычного
PATCH); перетирается и пользовательский заголовок. Не удалось собрать имя — заголовок
не меняется, ответ `200` с прежним именем. Непустой `title` — обычное переименование.
В UI — пункт контекстного меню сессии «Обновить название». В гибриде тело PATCH
проксируется удалённому серверу (регенерацию выполняет он).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `session.autoTitle.enabled` | Мастер-выключатель авто-именования (`false` — сессии остаются «New session» до ручного переименования) | `true` |
| `session.autoTitle.deferOnChatter` | Откладывать имя, если первая реплика — приветствие/смолток (не звать LLM впустую) | `true` |
| `session.autoTitle.maxAttempts` | Максимум попыток по числу диалоговых реплик (1..5) | `2` |
| `session.autoTitle.minSignalChars` | Длина текста, при которой реплика считается содержательной («сигналом задачи»); короче — только если это приветствие/смолток | `30` |

Приоритет env > `config.yaml` > дефолты (ADR-023): `SYNTH_SESSION_AUTO_TITLE_ENABLED`,
`SYNTH_SESSION_AUTO_TITLE_DEFER_ON_CHATTER`, `SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS`,
`SYNTH_SESSION_AUTO_TITLE_MIN_SIGNAL_CHARS`.

```yaml
session:
  autoTitle:
    enabled: true
    deferOnChatter: true
    maxAttempts: 2
    minSignalChars: 30
```

### Контекстное окно модели (`context.*`)

`context.windowPolicy` — что делать, когда оценка промпта не влезает в контекстное окно модели:

- `off` — проверок нет: ни предупреждений, ни блокировки (UI скрывает баннеры);
- `warn` (по умолчанию) — сервер **не блокирует**, предупреждения о заполнении рисует UI;
- `enforce` — LLM-вызов **не отправляется**, если оценка промпта больше `окно − резерв`, и ход
  завершается ошибкой `router.context_length_exceeded` (`error_type: 'context_length'`, статус
  `error`, metadata `context_window_exceeded`/`context_window_tokens`).

Окно берётся из каталога модели (`ModelConfig.contextWindow`; если не задано — из встроенного
справочника известных моделей). Резерв под вывод — эффективный лимит `max_tokens`
(`resolveMaxOutputTokens`: значение сессии → `ModelConfig.maxOutputTokens` → `llm.maxTokens` → 32768).
При известных окне и оценке входа лимит дополнительно ужимается свободным местом:
`min(base, max(1024, floor(window·(1−headroom)) − measured − ceil(estimated·1.15)))`, потолок 256000,
`headroom` 1 % для обычного шага и 0 для компактизации/суммаризации.
Оценка промпта — `estimatePromptChars` + калиброванный chars-per-token. **Неизвестное окно (`0`)
не блокирует никогда**: оценка без окна бессмысленна, а тихая блокировка всех ходов была бы
регрессией — это предохранитель, а не бюджетирование.

Политика резолвится **live**, перед каждым LLM-вызовом, поэтому изменение применяется без рестарта.
Приоритет: env `SYNTH_CONTEXT_WINDOW_POLICY` > runtime (`GET/PUT/DELETE
/api/v2/settings/context-window`, `settings.json`/PG) > `config.yaml` > дефолт `warn`; если политика
задана через env, попытка выставить другое значение получает 409 `CONFLICT`.

```yaml
context:
  windowPolicy: warn
```

#### Дефолты оптимизации контекста для новых сессий (`context.defaults`)

`context.defaults` — instance-wide значения оптимизации контекста, которые получает **новая**
сессия без явных настроек. Существующие сессии не меняются; явные `settings` запроса всегда
приоритетнее. Резолвится при создании сессии, поэтому runtime-изменение действует **сразу**, без
рестарта.

| Поле | Дефолт | Значение |
|---|---|---|
| `contextOptimization` | `compaction` | `none` \| `sliding_window` \| `summarization` \| `compaction` — режим сжатия; режимы **взаимоисключающие** |
| `summarizationEnabled` | `true` | legacy-флаг: включает только легаси-фоллбек `none` + `true` = суммаризация |
| `summarizationTriggerMode` | `messages` | `messages` (N реплик) \| `tokens` (% окна) |
| `summarizeAfterN` | `10` | реплик пользователя с последнего резюме до запуска суммаризации (≥1) |
| `summarizeTokenThreshold` | `50` | порог суммаризации, % окна модели (1..100) |
| `summarizationKeepTokens` | `5000` | хвост дословно для суммаризации, токены (`0` — без хвоста) |
| `compactionTokenThreshold` | `85` | порог компактизации, % окна модели (1..100) |
| `compactionKeepTokens` | `15000` | хвост дословно для компактизации, токены |
| `summarizationHeadMessages` | `2` | **deprecated**: сохранён в схеме, движком не используется |
| `summarizationTailMessages` | `3` | **deprecated**: сохранён в схеме, движком не используется |
| `slidingWindowMode` | `messages` | `messages` \| `tokens` |
| `slidingWindowMessageLimit` | `10` | сообщений в скользящем окне (≥1) |
| `slidingWindowTokenThreshold` | `80` | порог скользящего окна, % окна модели (1..100) |

**Режимы.** `none` — история передаётся целиком, при переполнении действует
`context.windowPolicy`; `sliding_window` — старые сообщения отключаются по лимиту
сообщений/токенов (без резюме); `summarization` — итоги беседы (о чём говорили, к чему пришли,
открытые вопросы, следующие шаги); `compaction` — рабочее состояние по коду/проекту (точные
пути, команды, ошибки, принятые решения, следующий шаг). Переключение режима — это одно поле
`contextOptimization`, отдельные флаги его не включают (исключение — легаси-фоллбек ниже).
Спецификация — [ADR-119](./arch_decisions/adr-119-context-compaction.md).

**Триггеры.** Суммаризация срабатывает по числу реплик пользователя с последнего резюме
(`messages`, `summarizeAfterN`) либо по заполнению окна (`tokens`, `summarizeTokenThreshold`).
Компактизация — только по токенам: порог = `окно − max((100 − pct)% окна, 16000)`, то есть
резерв не меньше 16k токенов; при слишком малом окне (резерв ≥ окна) авто-триггер выключен —
сжатие остаётся доступным вручную и при overflow. **Неизвестное окно модели (`0`) считается
как 200 000** (`DEFAULT_CONTEXT_WINDOW`): авто-триггеры (компактизация, суммаризация по
`tokens`, скользящее окно по `tokens`) работают от этой оценки — той же, что показывает
индикатор контекста в UI; явно заданное окно модели всегда приоритетнее. Триггер не
сжимает сразу: он ставит ожидание (`summarization_pending`), сжатие выполняет процессор
очереди отдельным служебным ходом перед следующим сообщением.

**Проверка на границе шага (ADR-128).** Авто-триггер проверяется **дополнительно** на границе
шага — в основном цикле сессии и в цикле саб-агента: между шагами, после результатов
инструментов и до инъекций steering. Сжатие не считается шагом (лимит шагов агента не
расходуется), текущий ход не защищается, а в запрос подставляется пересобранный контекст
(`[CONTEXT CHECKPOINT]` + живой хвост). Бюджеты: `MAX_MID_TURN_COMPRESSIONS = 2` на ход и
`MAX_SUBAGENT_MID_TURN_COMPRESSIONS = 2` на прогон саб-агента. Если сжатие **не сняло** порог
триггера, включается in-memory cooldown на 10 минут: авто-триггер не срабатывает (LLM не
зовётся), ожидание `summarization_pending` не ставится, а в событии
`context.summarization_applied` появляется `insufficient: true`. Провал валидации ответа
сжатия терминален — очередь не ретраит служебное сообщение; подробности —
[ADR-128](./arch_decisions/adr-128-step-boundary-compaction.md).

**Хвост.** `summarizationKeepTokens`/`compactionKeepTokens` задают, сколько последних токенов
остаётся в истории дословно; покрытая часть сжимается в резюме. Для суммаризации `0` означает
«без хвоста». Резюме уходит в системный блок `summary`, покрытые сообщения получают
`disabled`, закреплённые (`pinned`) не отключаются.

Заметки сессии (`context.stickyNotes`) — не стратегия оптимизации: они работают независимо от
выбранной стратегии (добавляются в системный промпт всегда). `sticky_notes` остаётся только
legacy-значением сохранённых сессий и в дефолтах/UI не предлагается. Легаси-сессии с
`contextOptimization: none` и `summarizationEnabled: true` продолжают работать как суммаризация;
`summarizationHeadMessages`/`summarizationTailMessages` сохранены только для совместимости схемы
и сохранённых настроек.

Приоритет: runtime (`GET/PUT/DELETE /api/v2/settings/context-defaults`, `settings.json`/PG; PUT —
частичный патч, мёржится поверх config) > `config.yaml` `context.defaults` > дефолты схемы.
Env-переменных у этих значений нет. В managed-режиме раздел админки доступен только `ADMIN`.

```yaml
context:
  windowPolicy: warn
  defaults:
    contextOptimization: compaction
    summarizationEnabled: true
    summarizationTriggerMode: messages
    summarizeAfterN: 12
    summarizeTokenThreshold: 60
    summarizationKeepTokens: 5000
    compactionTokenThreshold: 85
    compactionKeepTokens: 15000
    # deprecated, движком не используются:
    summarizationHeadMessages: 2
    summarizationTailMessages: 4
    slidingWindowMode: messages
    slidingWindowMessageLimit: 10
    slidingWindowTokenThreshold: 80
```

#### Лимиты заметок сессии (`context.stickyNotes`)

`context.stickyNotes` задаёт **ограничения инстанса** для заметок сессии
(`/api/v2/sessions/:id/notes`) — не дефолты сессии: они применяются ко **всем**
сессиям при создании/изменении заметки.

| Поле | Дефолт | Значение |
|---|---|---|
| `maxCount` | `50` | максимум заметок на сессию (1..1000); при достижении создание → 409 `LIMIT_EXCEEDED` |
| `maxChars` | `2000` | максимум символов в заметке (1..100000); длиннее → 400 `VALIDATION_ERROR` |

Ограничения — предохранитель от «бездонного» канала контекста: заметки попадают в системный
промпт. **Существующие заметки не удаляются и не обрезаются** при понижении лимита — он
действует только на новые записи (и на изменение текста). Резолвер читается при каждой операции
с заметкой, поэтому runtime-изменение действует **сразу**, без рестарта.

Приоритет: runtime (`GET/PUT/DELETE /api/v2/settings/sticky-notes`, `settings.json`/PG; PUT —
частичный патч, мёржится поверх config) > `config.yaml` `context.stickyNotes` > дефолты схемы.
Env-переменных у этих значений нет. В managed-режиме раздел админки доступен только `ADMIN`.

```yaml
context:
  stickyNotes:
    maxCount: 50
    maxChars: 2000
```

### Каталог моделей (`{dataDir}/models/`, `ModelConfig`)

Модели инстанса — записи каталога (файл `{dataDir}/models/<id>.json` или БД при
`storage.backend=postgres`), читаются типом `ModelConfig` из `@itphx/synth-shared`. Правка — через API:
`POST /api/v2/models` (создать/обновить; неизвестные поля игнорируются), `PATCH /api/v2/models/:id`
(частичная правка — меняет только переданное; `display_name` — подпись для человека, `name` остаётся
идентификатором модели у провайдера) и `POST /api/v2/models/fetch`
(синхронизация с каталогом провайдера). Поля каталога (цены, `contextWindow`, `modalities`,
`compatibility`) — **свойства модели**, отдельных ключей в `config.yaml` у них нет.

Разбор записи каталога (`OpenAIProvider._parseModel`): окно контекста — `context_length`
(RouterAI/OpenRouter), а при его отсутствии `max_model_len` (vLLM-совместимые каталоги; живой каталог
cloud.ru Foundation Models отдаёт именно его), лимит вывода — `max_output_tokens`. Значения
провайдера приоритетнее справочника `KNOWN_MODEL_WINDOWS` (`lookupContextWindow`; справочник ищет по
полному id, затем по всем суффиксам по `/` слева-направо, поэтому namespaced-id вида
`vendor/model` находят известные модели).

Детали поведения протоколов и слоя совместимости (эвристики, порядок резолва, особенности
OpenAI-chat / Anthropic / Ollama, лимит шагов) — [PROVIDERS.md](./PROVIDERS.md).

**Совместимость провайдера и модели (`compatibility`, ADR-117, parity с opencode).** Различия
протокола у совместимых шлюзов и прокси (имена полей, лимит вывода, `tool_choice`) описываются
данными, а не хардкодом по типу провайдера. Один и тот же объект объявлен на двух уровнях:
`ProviderConfig.compatibility` (дефолты для всех моделей провайдера) и `ModelConfig.compatibility`
(перекрывает провайдерские поля точечно).

| Поле | Назначение | По умолчанию |
|---|---|---|
| `reasoningField` | Имя поля reasoning в assistant-сообщениях openai-chat. Явное значение само включает `requireReasoning`, если тот не переопределён | `reasoning_content` |
| `requireReasoning` | Поле reasoning обязательно у **каждого** assistant-сообщения — пустой строкой, если reasoning нет (thinking-модели DeepSeek) | Авто (эвристика) |
| `maxTokensField` | Поле лимита вывода: `max_tokens` \| `max_completion_tokens` | `max_tokens` (`max_completion_tokens` — только явно) |
| `requireAssistantAfterTool` | Нужен assistant-турн после `tool`-результатов (Mistral-семейство) | `false` (эвристика) |
| `streamUsage` | Отправлять `stream_options: {include_usage: true}` в стриме | `true` |
| `cacheTokensInPrompt` | Семантика `usage.prompt_tokens`: входит ли в него кэш. `true` — OpenAI (`prompt_tokens` — весь вход, кэш в `prompt_tokens_details.cached_tokens`); `false` — провайдер отдаёт **только некэшированную** часть, полный вход = `prompt_tokens + cached_tokens` (живой замер 2026-11-27, cloud.ru Foundation Models: `{prompt_tokens: 50, cached_tokens: 7168}`). Не задано — авто-детект по ответу (`cached_tokens > prompt_tokens` возможно только при «входе без кэша»), поэтому настроенные инстансы исправляются без правки конфига. Нормализация клампит `cache_read <= input` и `total >= input + output` | `true` (авто-детект, если не задано) |
| `supportsToolChoice` | Провайдер понимает `tool_choice` | `true` (у нативного Ollama — `false`) |
| `cacheFormat` | Формат inline-маркеров prompt-cache (`cache_control: {type:'ephemeral'}`): `anthropic` — последний tool + system + граница последнего сообщения; `alibaba` — system + граница последнего сообщения (без tools). Бюджет — ≤4 breakpoint'а; при заданном значении `prompt_cache_key` **не** отправляется | Не задан (только `prompt_cache_key`) |
| `contentFormat` | Форма поля `content` в сообщениях запроса: `string` — каноническая форма Chat Completions (system/assistant/user — строкой, массив частей только при media-вложениях); `parts` — legacy-поведение: текст **всегда** массивом частей (`[{type:'text', text}, ...media]`), пустой текст — без текстовой части. Строгие парсеры (magnitude на Rust/serde) отвергают массив текстовых частей (`400 invalid type: sequence, expected a string`), поэтому `parts` — escape hatch для шлюзов, которые массив ждут | `string` |
| `requireFinishReason` | Требовать `finish_reason` в стриме: провайдер, закрывший стрим без него, отдал недописанный ответ (incomplete-stream, не ретраится) | `true` |
| `supportsEffortUpdates` | Effort-режим Anthropic 5.x: отправлять `output_config.effort` (тир из `effort` агента/сессии либо из `reasoningLevel`: `low\|medium\|high`) и **не** отправлять `thinking` — thinking-блоки истории не реплеятся, `temperature` не форсируется. Без флага — прежний режим, явный effort игнорируется | `false` (только явным `true`) |
| `supportsNativeVideo` | Транспорт принимает **видеофайл** нативно (блок `video_url`), без разбивки на кадры через aux-модель | `false` (эвристика: RouterAI-совместимый хост) |
| `nativeAudioFormats` | Аудио-контейнеры нативного пути (блоки `input_audio`/`audio`): `wav` \| `mp3` \| `ogg`. Явный **пустой список** — «ни одного формата» (только aux-модель) и перекрывает эвристику | Эвристика по типу/хосту: `wav`, `mp3` (`+ogg` у RouterAI-совместимого хоста; `wav` у `anthropic`; пустой список — у прочих типов) |

- **Приоритет:** явное значение **модели** → явное значение **провайдера** → **эвристика** →
  встроенный дефолт (`resolveModelCompatibility`). Эвристики (`detectCompatibilityHeuristics`)
  применяются только к незаданным полям: `requireReasoning` — тип/имя провайдера `deepseek`, URL с
  `deepseek.com`, id модели с `deepseek`, имя провайдера `minimax` или URL с `minimax`;
  `requireAssistantAfterTool` — `mistral`/`devstral`/`codestral`/
  `pixtral`/`mixtral`; `supportsToolChoice: false` — `type: 'ollama'`; нативные медиа —
  `nativeAudioFormats`/`supportsNativeVideo` по матрице «тип протокола × RouterAI-совместимый хост»
  (`isRouterAiUrl` в shared — единственный носитель host-знания и **только эвристика умолчания**:
  не-routerai прокси `itphx` нативное видео умеет — живой тест 2026-11-03, ADR-117).
  `maxTokensField`, `streamUsage`, `cacheTokensInPrompt`,
  `cacheFormat`, `contentFormat`, `requireFinishReason` и `supportsEffortUpdates` не эвристицируются: локальные
  OpenAI-совместимые серверы часто не знают `max_completion_tokens`, а inline-маркеры кэша, требование
  `finish_reason` и effort-режим включаются только явным значением (поведение существующих записей
  каталога не меняется). У `supportsEffortUpdates` авто-эвристики нет принципиально: флаг меняет тело
  запроса (`output_config` вместо `thinking`), и угадывание по имени модели отправило бы неизвестное
  поле шлюзам без поддержки.
- **Где задаётся:** `POST`/`PATCH /api/v2/providers` — поле `compatibility` (дефолты провайдера);
  `POST /api/v2/models` — `compatibility` (перекрытие для конкретной модели). `GET` отдаёт поле
  **только если оно задано**.
- **Семантика API — замена:** `compatibility` объект — **полная замена** (UI присылает весь черновик,
  поэтому отсутствующее в объекте поле означает «авто», а не «сохранить прежнее»), `null`/`{}` — сброс,
  поле не передано — без изменений. Неизвестное поле или неверный тип → `400 VALIDATION_ERROR`
  (опечатка не теряется молча).
- **Shorthand.** `ModelConfig.requiresReasoning` (поле `requires_reasoning`, оно же `requiresReasoning`
  в `POST /api/v2/models`) — сокращение для `compatibility.requireReasoning`: `true`/`false` —
  явное значение, `null` — сброс (снимает и shorthand, и `compatibility.requireReasoning`).
  Нормализация — `compatibility.requireReasoning ?? requiresReasoning`. Поле оставлено для записей
  каталога, созданных до появления `compatibility`.
- **Кто использует:** OpenAI-совместимый путь (`providers/openai.ts`) — имя reasoning-поля, пустая
  строка при `requireReasoning`, поле лимита вывода, assistant-«мост» после `tool`, `stream_options`,
  форма `content` (`contentFormat`), блоки `video_url`/`input_audio` (по `supportsNativeVideo`/`nativeAudioFormats`);
  Ollama — `think` и отказ от `tool_choice`; Anthropic — блок `audio` (по `nativeAudioFormats`) и см.
  ниже. Значение входит в ключ кэша
  провайдеров (`ProviderPool`), поэтому смена `compatibility` пересоздаёт экземпляр провайдера.

```json
// PATCH /api/v2/providers/deepseek-gw — дефолты провайдера
{ "compatibility": { "reasoningField": "reasoning", "requireReasoning": true } }

// POST /api/v2/models — перекрытие для одной модели (полная замена объекта)
{ "id": "qwen3.7-flash", "provider": "routerai",
  "compatibility": { "maxTokensField": "max_completion_tokens", "streamUsage": false } }

// сброс к авто/дефолтам
{ "compatibility": null }
```

**Anthropic: thinking-блоки и бюджет.** При `reasoningLevel: high` бюджет thinking считается от
**фактического** `max_tokens` запроса (`resolveThinkingBudget`): не больше половины лимита и строго
меньше него, минимум 1024 токена; если места нет (`max_tokens` ≤ минимума) — thinking не включается,
запрос уходит обычным (вместо `400` «max_tokens must be greater than thinking.budget_tokens»). При
включённом thinking `temperature` принудительно становится `1`, а `tool_choice: required` коэрсится в
`auto` (Anthropic запрещает принудительный вызов). Подпись thinking-блока (`signature`) и
opaque-данные `redacted_thinking` сохраняются **на каждом блоке reasoning отдельно** (`Part.metadata`;
в LLM-контракте — `reasoningBlocks`) и возвращаются в историю по блокам в порядке
`redacted_thinking → thinking → text → tool_use`; пустая подпись (`signature: ""`) допустима. Блоки
уходят в историю только для «своего» агента (смена модели у того же агента старые подписи не
отбрасывает — фильтр по роли агента, не по паре provider/model). При наличии `parts` строковый
`content` сообщения собирается **без** reasoning-блоков (legacy-сообщения без `parts` — прежнее
поведение). При выключенном thinking блоки в историю не уходят. Наружу через API эти служебные поля
не отдаются.

**Anthropic: effort-режим (`compatibility.supportsEffortUpdates`).** При явном `true` провайдер
отправляет `output_config.effort` и **не** отправляет `thinking` вообще (ни `enabled`, ни
`disabled`), поэтому бюджет не считается, `temperature` не форсируется, а thinking-блоки истории не
реплеятся. Тир берётся по приоритету: `ChatOptions.effort` → `effort` агента (админка «Агенты») →
`effort` сессии → `effortForReasoningLevel(reasoningLevel)`; как и `reasoningLevel`, поля `effort`
живут в настройках агента/сессии (`low|medium|high|xhigh|max`, `null` — сброс к «авто»), а тиры
`xhigh`/`max` из `reasoningLevel` не выводятся — задаются только явным `effort`. Без флага поведение
прежнее — см. [PROVIDERS.md](./PROVIDERS.md) §6.1.

**Ollama (`/api/chat`).** `think` включается для `low|medium|high` (`none` — `false`, `default` —
поле не отправляется); `tool_choice` не отправляется (`compatibility.supportsToolChoice: false`
по умолчанию для `type: 'ollama'`) — нативный сервер этого поля не знает.

### Git-операции (`git.*`, ADR-076)

Пределы сетевых git-операций (`git clone`/`git fetch` репозиториев проекта — HTTP-роуты
`/api/v2/git/*` и тулы `project_repo_clone`/`project_repo_fetch`). Таймаут сам по себе
атомарности не даёт — её обеспечивает `GitService`: клон идёт в **соседний** временный
каталог `<path>.tmp-<uuid>` и появляется в целевом пути только после успеха (`rename`),
поэтому после таймаута/ошибки на диске не остаётся ни целевого каталога, ни временного.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `git.cloneTimeoutMs` | Предел `git clone`, мс; `0` — без таймаута. Истечение → `git.clone_timeout` (HTTP **504**). Env — `SYNTH_GIT_CLONE_TIMEOUT_MS` | `300000` (5 минут) |
| `git.fetchTimeoutMs` | Предел `git fetch`, мс; `0` — без таймаута. Истечение → `git.fetch_timeout` (HTTP **504**). Env — `SYNTH_GIT_FETCH_TIMEOUT_MS` | `300000` (5 минут) |
| `git.localTimeoutMs` | Предел **локальных изменяющих** git-тулов агента (`git_commit`/`git_checkout`/`git_stash`), мс; `0` — без таймаута. Env — `SYNTH_GIT_LOCAL_TIMEOUT_MS`. Per-call `timeout` у git-тулов — **в секундах** (1…600) | `120000` (2 минуты) |
| `git.networkTimeoutMs` | Предел **сетевых** git-тулов агента (`git_push`/`git_pull`), мс; `0` — без таймаута. Env — `SYNTH_GIT_NETWORK_TIMEOUT_MS`. Per-call `timeout` у git-тулов — **в секундах** (1…600) | `300000` (5 минут) |

- Прочие сбои (нет remote, нет прав, обрыв соединения) **не** подменяются таймаутом —
  наружу уходит исходная ошибка git.
- Занятый целевой путь различается по состоянию файловой системы (`repo` — полноценный
  репозиторий, `stub` — `.git` без коммитов от прерванного клона, `dir` — непустой каталог
  без git): HTTP — 409 `git.repo_exists` + `details.occupied` (`details.entries` для `dir`),
  тул — сообщение с действием (зарегистрировать / удалить / выбрать другой путь).

```yaml
git:
  cloneTimeoutMs: 300000   # SYNTH_GIT_CLONE_TIMEOUT_MS
  fetchTimeoutMs: 300000   # SYNTH_GIT_FETCH_TIMEOUT_MS
  localTimeoutMs: 120000   # SYNTH_GIT_LOCAL_TIMEOUT_MS — commit/checkout/stash
  networkTimeoutMs: 300000 # SYNTH_GIT_NETWORK_TIMEOUT_MS — push/pull
```

### Режим доступа по SSH (`ssh.*`, PROP-124)

Инстанс выбирает, **как** SSH-ключи реестра попадают к потребителю. Выбор делает
администратор инстанса; оба режима опираются на один реестр ключей и один шов
раскрытия секрета (`engine/ssh/access.ts`).

| | `tools` | `agent` |
|---|---|---|
| Как ключ попадает к потребителю | argv адресных тулов (`-i` на время вызова) | эфемерный `ssh-agent` на время вызова (`SSH_AUTH_SOCK`) |
| Политика хостов/портов на ключе | **обязательна**, проверяется до запуска | **не применяется** (ограничение — на стороне хоста, `authorized_keys`) |
| `execute_shell` | ключа не видит | ключ виден всем дочерним процессам вызова |
| Ansible и существующие проекты | не работают (нет ssh-доступа из shell) | работают как есть |

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `ssh.mode` | Режим работы инстанса с SSH-ключами: `tools` \| `agent`. Env — `SYNTH_SSH_MODE` | `tools` |

```yaml
ssh:
  mode: tools   # SYNTH_SSH_MODE — tools | agent
```

- **Дефолт `tools`** — fail-closed: без явного выбора ключ не попадает в окружение
  команд.
- **Приоритет значения — `env > runtime (UI) > config.yaml > default`.** Runtime-значение
  живёт в `{dataDir}/settings.json` (или PG) и меняется из UI без рестарта:
  `GET/PUT/DELETE /api/v2/settings/ssh` (см. [API_V2.md](./API_V2.md) §5.15.2).
- **Невалидное значение env — ошибка конфигурации на старте** (fail-closed, как
  `SYNTH_EXECUTION_MODE`/`SYNTH_STORAGE_BACKEND`): инстанс с `SYNTH_SSH_MODE=aggent`
  не поднимается. Второго пути чтения переменной нет — резолвер один.
- **Env-фиксация блокирует UI:** при заданном `SYNTH_SSH_MODE` runtime-значение из UI не
  перекрывается — попытка сменить режим даёт `409 CONFLICT`.
- **Политика ключа** (`usages`, `allowHosts`, `allowPorts`) хранится **в ключе**, а не в
  конфиге инстанса, и правится через API реестра ключей (см. [API_V2.md](./API_V2.md)
  §5.15.1). В режиме `agent` поля хостов/портов **не применяются** и в форме ключа не
  показываются — вместо них пояснение про `authorized_keys`.
- **Ограничения режима `agent` (называем прямо).** Адресной фильтрации нет: пока вызов
  жив, процесс может подключиться к любому хосту, которому доверяет ключ (реальная
  граница — `authorized_keys`: `from=`, `restrict`, `permitopen=`, `command=`). Форвардинг
  агента (`ssh -A`) возможен. Материал ключа после `ssh-add` удаляется с диска и остаётся
  только в памяти агента.

### Таймауты встроенных тулов

Пределы времени работы инструментов агента. **Единица входа — секунды**: параметр
`timeout` любого тула — целое число секунд. Класс операции задаёт дефолт,
per-call `timeout` — переопределяет его.

Потолок задаёт **режим исполнения**, а не тул: **foreground ≤ 600 с** (10 минут),
**background ≤ 86 400 с** (сутки). `0` («без лимита») больше не принимается.

| Тул | Класс операции | Предел по умолчанию |
|-----|----------------|---------------------|
| `git_status`, `git_diff`, `git_log`, `git_show`, `git_blame`, `git_branch_list` | Чтение репозитория | 30 с (фиксированно) |
| `git_commit`, `git_checkout`, `git_stash` | Локальные изменения | `git.localTimeoutMs` (120 с) |
| `git_push`, `git_pull` | Сетевые операции | `git.networkTimeoutMs` (300 с) |
| `execute_shell` | Блокирующая shell-команда | 120 с; в фоне — 86 400 с |
| `terminal_run` | Запуск в терминале | 30 с (foreground); в фоне — 86 400 с |
| `ssh_exec` | Команда на удалённом хосте | 120 с (foreground); в фоне — 86 400 с |
| `ssh_copy` | Копирование по sftp | 120 с |
| `ssh_tunnel` | Проброс порта (всегда фон) | 86 400 с |
| `sandbox_exec` | Команда в песочнице | 120 с |
| `browser_navigate`, `browser_wait`, `browser_screenshot` | Вызов браузерного инструмента | таймаут инстанса `execution.remote.browserTimeoutMs` (120 с) |
| `web_fetch` | Загрузка URL | 30 с (потолок — 600 с) |
| `question` | Ожидание ответа человека | без таймаута (`timeout` — 300…86 400 с) |
| `grep_files`, `glob` | Поиск по файлам | 30 с (фиксированно) |

- Per-call `timeout` есть у **всех** git-тулов: целое `1…600` **секунд**.
  У `execute_shell`/`terminal_run`/`ssh_exec` — тот же диапазон в foreground и
  `1…86 400` в background (`background: true`).
- `execute_shell`/`terminal_run`/`ssh_exec` в фоне таймаут **всегда задан**: дефолт —
  сутки; «без лимита» у фонового процесса больше нет.
- Пределы `execute_shell` и поиска — **свойства тула**, а не ключи конфига: меняются
  per-call параметром `timeout`.
- Истечение лимита — **не** «Command failed»: модель получает величину предела и подсказку
  (увеличить `timeout`, поднять лимит в конфиге или уйти в фон).
- **Внутри всё в миллисекундах:** порты исполнения (`ExecRequest.timeoutMs`),
  executor-протокол и **конфиг-дефолты** (`git.*TimeoutMs`,
  `execution.remote.browserTimeoutMs`, `questions.timeoutMs`) — в мс. Перевод —
  на границе (`timeoutMs = timeout * 1000`); в сообщениях и метаданных тулов
  величина показывается **в секундах** (`metadata.timeout`).
- Единицы/пределы — PROP-141 (Часть A).

### Вложения сообщений (`attachments.*`, ADR-115)

Лимиты и политика вложений (мультимодальный ввод — [ADR-115](./arch_decisions/adr-115-multimodal-input.md),
контракт API — [API_V2.md](./API_V2.md) §5.6.1). Байты **не** пишутся в БД: они лежат на томе в
`{dataDir}/blobs` (вложения — content-addressed), в базе — только учёт ссылок `blob_refs`
([ADR-116](./arch_decisions/adr-116-instance-state-and-blob-ports.md)).

В blob хранятся **оригинальные** байты (EXIF/метаданные при загрузке не теряются): очистка
`stripMetadata` применяется только на границе отправки провайдеру (гидратация вложений, aux-вызов),
поэтому скачивание через API отдаёт оригинал. Staging-загрузка без сессии
(`POST /api/v2/attachments`) использует те же лимиты; объект без ссылок живёт `attachments.gcDays`.

**Сжатие — только на отправке, оригинал сохраняется.** `attachments.compression` готовит уменьшенную
копию для LLM-вызова (и aux-вызова) и кладёт её в кэш `attachments/.derived/compress`; в blob,
при раздаче через API и в `save_attachment` остаётся **оригинал**. Если перекодирование не удалось
или результат не меньше оригинала — отправляется оригинал (сжатие — оптимизация, ход из-за него не
падает); `pdf` не сжимается, видео — только на нативном пути доставки, аудио — только в контейнер,
который принимает транспорт (mp3/wav). Миниатюры (`attachments.thumbnail`) — тоже производные
(`attachments/.thumbs/`), оригинал не меняют. Кэш миниатюр и сжатых копий **чистится** pruner'ом
вложений: файлы старше `attachments.gcDays` удаляются (кэш регенерируемый, ссылок `blob_refs` у
него нет — чистка идёт по времени изменения, без проверки ссылок); при `gcDays = 0` кэш не
трогается. Временные объекты незавершённых chunked-загрузок (`attachments/.uploads/`) убираются
по своему TTL (1 ч) независимо от `gcDays`.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `attachments.enabled` | Мастер-выключатель вложений: `false` — загрузка запрещена (`415 attachments_disabled`), ссылки `attachments` в промпте отклоняются. Env — `SYNTH_ATTACHMENTS_ENABLED` | `true` |
| `attachments.modalities` | Семейства MIME, включаемые по отдельности: `image`/`pdf`/`audio`/`video`; выключенное семейство → `415 UNSUPPORTED_MEDIA_TYPE` (и на загрузке, и при постановке промпта). Env — `SYNTH_ATTACHMENTS_MODALITIES` (csv **включённых**, напр. `image,pdf`; отсутствующие выключаются) | все `true` |
| `attachments.maxBytesPerFile` | Предел размера одного файла, байт; превышение → `413 PAYLOAD_TOO_LARGE`. Env — `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE` | `104857600` (100 МиБ) |
| `attachments.maxFilesPerMessage` | Предел числа вложений в одном сообщении (проверяется при постановке промпта); превышение → `400 VALIDATION_ERROR`. Env — `SYNTH_ATTACHMENTS_MAX_FILES_PER_MESSAGE` | `10` |
| `attachments.maxBytesPerSession` | Предел суммарного объёма вложений сессии (по частям в истории сообщений); превышение при промпте → `413 PAYLOAD_TOO_LARGE`. Env — `SYNTH_ATTACHMENTS_MAX_BYTES_PER_SESSION` | `1073741824` (1 ГиБ) |
| `attachments.maxBytesPerMessage` | Бюджет вложений, которые **инструменты** прикладывают к текущему ходу (`ToolResult.attachments`, ADR-115 §«Медиа из инструментов»): суммарный объём одной инъекции, байт. Не задано — дефолт оркестратора **20 МиБ** (`DEFAULT_TOOL_ATTACHMENT_MAX_BYTES`); лишнее отбрасывается с логом. На лимиты пользовательских вложений (`maxBytesPerFile`/`maxFilesPerMessage`/`maxBytesPerSession`) не влияет. **Только `config.yaml`** (env нет) | не задано → 20 МиБ |
| `attachments.allowedMimePrefixes` | Белый список MIME-**префиксов**; пустой список — разрешены все. `image/svg+xml` запрещён всегда (XSS). **Только `config.yaml`** (список не имеет плоского env-представления). | `["image/", "audio/", "video/", "application/pdf", "text/"]` |
| `attachments.workspaceFallback` | Резервное хранение вложений в workspace проекта, когда blob-хранилище недоступно. Env — `SYNTH_ATTACHMENTS_WORKSPACE_FALLBACK`. **Пока только настройка**: применение в оркестраторе — отдельная задача | `true` |
| `attachments.modalityModels` | Модели **обработки** по семействам вложений (aux-модели, ADR-115): `image`/`pdf`/`audio`/`video` → `{provider, model}`. Если модель сессии модальность не принимает, вложение обрабатывает указанная модель, а в диалог попадает текстовый результат. **Только `config.yaml`** (env нет) | `{}` (не настроено) |
| `attachments.gcDays` | Срок хранения **осиротевших** объектов (нет ссылок в `blob_refs`), дни; `0` — без ограничения (объекты не чистятся по сроку). Env — `SYNTH_ATTACHMENTS_GC_DAYS` | `30` |
| `attachments.compression` | **Сжатие вложений только на границе отправки** провайдеру (ADR-115): в blob и при раздаче через API остаётся оригинал. Мастер-выключатель `enabled` + параметры семейств: `image` (`maxSidePx` 64..8192, `quality` 1..100, `minBytes` — порог, ниже которого не сжимаем (если не превышены размеры кадра), `video` (`maxHeightPx` 144..4320, `bitrateKbps` 100..50000, `audioBitrateKbps` 16..512, `minBytes`), `audio` (`bitrateKbps` 8..512, `channels` 1..2, `sampleRateHz` 8000..48000, `minBytes`). `pdf` не сжимается. Env нет — `config.yaml`/runtime | `enabled: true`; image `2048`/`85`/1 МиБ; video `720`/`2000`/`96`/8 МиБ; audio `64`/`1`/`16000`/4 МиБ |
| `attachments.thumbnail` | Серверные **миниатюры** вложений для UI: производный маленький JPEG рядом с оригиналом в blob (`attachments/.thumbs/`), оригинальные байты не меняются. `enabled` — генерация, `maxWidthPx` 64..1024 — предел ширины (высота пропорционально). Env нет — `config.yaml`/runtime | `{ enabled: true, maxWidthPx: 512 }` |
| `attachments.maxChunkBytes` | Размер одной части **chunked-загрузки**, байт (минимум `1024`): части декодируются и складываются потоком, поэтому целый файл в память не поднимается. Env — `SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES` | `8388608` (8 МиБ) |
| `attachments.maxActiveUploadsPerSession` | Предел числа **одновременных chunked-загрузок одной сессии** (незавершённые сессии в `attachments/.uploads/`): защита от занятия диска загрузками, которые не довели до `complete`. Превышение на `init` → `413 PAYLOAD_TOO_LARGE` (`error.details.maxActiveUploadsPerSession`). Env — `SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION` | `16` |
| `attachments.maxActiveUploads` | Общий предел **активных chunked-загрузок инстанса** — считаются все сессии загрузки на томе `blobs`, включая staging-контур без привязки к сессии. Превышение на `init` → `413 PAYLOAD_TOO_LARGE` (`error.details.maxActiveUploads`). Env — `SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS` | `256` |
| `attachments.maxStagingBytesPerOwner` | **Квота staging-загрузок на владельца**, байт: сколько занимают объекты, ещё не ставшие вложениями сообщения (staging-контур `POST /api/v2/attachments` и его chunked-подконтур). Расход считается по учёту ссылок `blob_refs` (`ownerKind:'staging'`, поле `size`), а не обходом blob-каталога; чужой расход не виден. `0` — без ограничения. Превышение → `429 QUOTA_EXCEEDED` (`error.details.maxStagingBytesPerOwner`, `stagingBytes`, `reason:'staging_bytes'`). Env — `SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER` | `1073741824` (1 ГиБ) |
| `attachments.maxStagingObjectsPerOwner` | Та же квота в **числе объектов** владельца: защита от потока мелких файлов, который байтовая квота почти не ограничивает. `0` — без ограничения. Превышение → `429 QUOTA_EXCEEDED` (`error.details.maxStagingObjectsPerOwner`, `stagingObjects`, `reason:'staging_objects'`). Env — `SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER` | `500` |

`attachments.maxBytesPerSession` применяется также к **активным chunked-загрузкам**: сумма временных
объектов сессии в `attachments/.uploads/` плюс текущий файл не должна превышать лимит (на `init`
учитывается заявленный `size`, на `append`/`complete` — фактический размер). Протухшие сессии (TTL
1 ч) в подсчёт не попадают никогда: уборка троттлится (полный проход — не чаще раза в минуту), но
загрузки с истёкшим TTL игнорируются при подсчёте, поэтому не занимают ни квоту, ни лимиты числа.

**Staging-контур (без привязки к сессии) ограничен `maxActiveUploads`, `maxBytesPerFile` и
квотой на владельца** (см. ниже). Верхняя граница объёма *незавершённых* staging-загрузок —
`maxActiveUploads × maxBytesPerFile` (при дефолтах 256 × 100 МиБ ≈ 25 ГиБ), но это оценка «в полёте»,
а не накопленного мусора: завершённые объекты без привязки к сообщению ограничивает квота владельца.

**Квота staging-загрузок на владельца (`maxStagingBytesPerOwner`/`maxStagingObjectsPerOwner`).**
До неё любой аутентифицированный пользователь мог записать неограниченное число объектов до
`maxBytesPerFile` каждый (находка аудита раунда 4 §7): ограничение было только на файл и GC по
возрасту. Владелец — id пользователя/сервис-ключа запроса (в standalone без выделенного
пользователя — `local`). Расход — **один запрос к порту учёта ссылок**: staging-загрузка пишет
ссылку `blob_refs` с `ownerKind:'staging'`, `ownerId:<владелец>`, `size:<байт>` (том `blobs`
напрямую не обходится — инвариант 2; PG-колонка `blob_refs.size` — миграция `058_blob_refs_size`).
Проверка идёт по **фактическому** размеру до публикации объекта (записи в blob), а у потоковой и
chunked-загрузки — ещё и раньше, по заявленному размеру (`content-length`/`size`/`stat`), чтобы не
читать тело впустую: заявлению клиента верить нельзя, поэтому ранняя проверка его не заменяет.
Превышение → `429 QUOTA_EXCEEDED`
(файл сам по себе может быть маленьким, поэтому `413` врал бы клиенту «уменьши файл»).
Квота **освобождается**, когда staging-объект перестаёт быть staging: путь попал в сообщение
(промпт, результат тула, шаг пайплайна) или в прогон — `stagingUsage` учитывает только те
`staging`-ссылки, у объекта которых нет ссылок других видов; объект удалён GC или снят
(`removeByPath`) — расход уменьшается сразу. Загрузки разных владельцев не видят друг друга;
`0` в любом из пределов выключает соответствующую проверку (а `0` в обоих — квоту целиком).

```yaml
attachments:
  enabled: true
  modalities: { image: true, pdf: true, audio: true, video: true }
  maxBytesPerFile: 104857600
  maxFilesPerMessage: 10
  maxBytesPerSession: 1073741824
  # Бюджет вложений инструментов на ход (ADR-115); не задано — 20 МиБ.
  # maxBytesPerMessage: 20971520
  # Список — только в config.yaml; пустой список = все префиксы разрешены.
  allowedMimePrefixes: ["image/", "audio/", "video/", "application/pdf", "text/"]
  workspaceFallback: true
  # ADR-115: aux-модели по семействам (provider/model из каталога моделей).
  # Записи нет — обработка не настроена (вложение отбрасывается с путём).
  modalityModels:
    image: { provider: openai, model: gpt-4o }
    audio: { provider: local, model: whisper }
  gcDays: 30
  # Сжатие на границе отправки (оригинал в blob не меняется).
  compression:
    enabled: true
    image: { enabled: true, maxSidePx: 2048, quality: 85, minBytes: 1048576 }
    video: { enabled: true, maxHeightPx: 720, bitrateKbps: 2000, audioBitrateKbps: 96, minBytes: 8388608 }
    audio: { enabled: true, bitrateKbps: 64, channels: 1, sampleRateHz: 16000, minBytes: 4194304 }
  # Серверные миниатюры для UI (производный JPEG, оригинал не меняется).
  thumbnail: { enabled: true, maxWidthPx: 512 }
  # Размер одной части chunked-загрузки (части складываются потоком).
  maxChunkBytes: 8388608
  # Пределы числа незавершённых chunked-загрузок: на сессию и глобально.
  maxActiveUploadsPerSession: 16
  maxActiveUploads: 256
  # Квота staging-загрузок на владельца (объекты, ещё не ставшие вложениями
  # сообщения): объём и число объектов; 0 — без ограничения.
  maxStagingBytesPerOwner: 1073741824
  maxStagingObjectsPerOwner: 500
```

- **Приоритет источников.** `SYNTH_ATTACHMENTS_*` (env) > runtime (UI, `settings.json`/PG) >
  `config.yaml` `attachments` > defaults схемы. Поля, заданные env, фиксируются (`envLocked`) и
  runtime их не перекрывает: попытка задать другое значение через UI → `409 CONFLICT`.
- **Runtime-настройки (ADR-115).** Админ-раздел «Мультимодальный ввод» (API —
  `GET/PUT/DELETE /api/v2/settings/attachments`, [API_V2.md](./API_V2.md) §5.21) меняет
  `enabled`/`modalities`/лимиты/`workspaceFallback`/`modalityModels`/`gcDays`, а также
  `compression`/`thumbnail`/`maxChunkBytes` **без рестарта**: сервис вложений, постановка промпта,
  миниатюры, сжатие и GC читают резолвер на каждый вызов (`restartRequired: false`).
  `compression`/`thumbnail` — частичный merge по путям; среди этих полей env-ключи есть у
  `maxChunkBytes` (`SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES`), `maxActiveUploadsPerSession`
  (`SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION`), `maxActiveUploads`
  (`SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS`), `maxStagingBytesPerOwner`
  (`SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER`) и `maxStagingObjectsPerOwner`
  (`SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER`), у `compression`/`thumbnail` env нет.
  Квота staging-загрузок (`maxStagingBytesPerOwner`/`maxStagingObjectsPerOwner`) — **только
  config/env**: runtime-патч эти поля не принимает.
  Изменения пишутся в аудит политик (`scope: "attachments"`).
- **Модели обработки по модальностям (`attachments.modalityModels`, ADR-115).** Модель сессии
  **не меняется**: aux-модель получает только вложение (описание/извлечённый текст), а диалог
  продолжается на модели сессии. Приоритет — **нативный путь**: если модель сессии принимает
  модальность (`ModelConfig.modalities`), вложение уходит ей как есть, а aux-модель не вызывается.
  Нет записи для семейства — обработка не настроена, и вложение, которое модель сессии не принимает,
  отбрасывается с путём в workspace (текущее поведение). `auto`-значений нет — нативная поддержка
  определяется по модальностям модели. Настройка проверяется по каталогу: провайдер и модель должны
  существовать, а модель — заявлять нужную модальность (иначе `PUT /settings/attachments` → `400`).
  Env-оверрайдов нет (слишком дробно) — только `config.yaml` и runtime (UI/API).
- **Обработка медиа: форматы и `ffmpeg` (ADR-115, этап 2).** Когда модель сессии модальность не
  принимает и для семейства назначена модель обработки, вложение обрабатывается ею, а в диалог
  попадает **текст** (описание/транскрипт/извлечённый текст); модель сессии не меняется.
  Что уходит модели обработки:
  - `image` — файл как есть; `pdf` — файл как есть (извлечение текста с сохранением структуры);
  - `audio` — `wav` и `mp3` как есть; другие контейнеры (`ogg`/`m4a`/`flac`/`opus`/…)
    транскодируются в `wav` 16 кГц mono;
  - `video` — **только кадры** (до 5 JPEG, равномерно по длительности): видеофайл целиком
    провайдеру не отправляется.

  Транскод аудио и извлечение кадров видео выполняет **внешний `ffmpeg`** — не npm-зависимость, а
  программа окружения. Базовые образы Synth её **не содержат**: для обработки аудио (кроме wav/mp3) и
  видео `ffmpeg` нужно установить в образе/на хосте (в split-режиме — в образе исполнителя, потому что
  проба идёт через порт исполнения, ADR-077). Доступность проверяется через тот же порт, результат
  кэшируется на 60 с; **нет `ffmpeg`** → транскод и кадры не выполняются, вложение отбрасывается
  обычным путём (материализация в workspace + блок `[ATTACHMENTS NOT DELIVERED]`), `wav`/`mp3` при
  этом обрабатываются без него.
  `ffprobe` не требуется: длительность берётся из метаданных части (нет метаданных — кадры берутся
  с частотой 1 кадр/с, не более пяти). Результат обработки кэшируется в blob (`attachments/.derived/`,
  ключ — `sha256(blobPath|provider/model|family)`), поэтому повторная отправка того же файла в ту же
  модель обработки не тратит вызов.
- **Env — скаляры + `modalities`.** В реестре env-оверрайдов (ADR-023) два boolean
  (`SYNTH_ATTACHMENTS_ENABLED`/`SYNTH_ATTACHMENTS_WORKSPACE_FALLBACK`), четыре числовых ключа и
  csv `SYNTH_ATTACHMENTS_MODALITIES`; список префиксов (`allowedMimePrefixes`) — только `config.yaml`.
- **Где применяется.** `enabled` и `modalities` — при загрузке
  (`POST /sessions/:id/attachments`, staging `POST /api/v2/attachments`) и при постановке сообщения;
  `maxBytesPerFile` и белый
  список — при загрузке; `maxFilesPerMessage`, `maxBytesPerSession` — при постановке сообщения
  (`POST /sessions/:id/prompt`); `gcDays` — фоновый pruner (сразу при старте и далее каждые
  6 часов, `unref`-таймер). Все значения читаются через live-резолвер на каждый вызов.
- **GC не удаляет живые объекты.** Критерий — `countRefs(blobPath) === 0` **и** объект старше
  `gcDays`; ссылки снимаются при удалении сообщения/сессии, поэтому общий (дедуплицированный) объект
  переживает удаление одного из сообщений. Sidecar-метаданные (`<sha256>.json`) удаляются вместе с
  объектом. Кэши (`attachments/.thumbs/`, `attachments/.derived/`) — регенерируемые производные без
  ссылок: удаляются по `gcDays` (время изменения файла), без проверки ссылок; при `gcDays = 0` не
  трогаются. Временные объекты незавершённых загрузок (`attachments/.uploads/`) удаляются по TTL
  1 ч — независимо от `gcDays`.
- Бэкап и перенос: байты входят в файловый периметр (`synth backup` их включает), но
  `synth storage migrate` их **не** переносит — см. [MAINTENANCE.md](./MAINTENANCE.md).

#### Лимиты загрузки и обратный прокси

Загрузка вложения проходит через несколько лимитов, и «режет» её самый маленький из них. Чтобы не
настраивать каждое звено вручную, **транспортный лимит вычисляется** из прикладных:
`max(attachments.maxBytesPerFile, storage.maxUploadBytes, 100 МиБ) + 1 МиБ` (запас на
multipart-обвязку: заголовки, boundary).

| Уровень | Что | Где задаётся | По умолчанию |
|---|---|---|---|
| Приложение (вложения) | `attachments.maxBytesPerFile` — размер одного файла | `config.yaml`, env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`, runtime `/api/v2/settings/attachments` (UI «Вложения»; `restartRequired: false`) | 100 МиБ (`104857600`) |
| Приложение (`/fs/upload`) | `storage.maxUploadBytes` — размер файла для `POST /api/v2/fs/upload` | `config.yaml`, env `SYNTH_MAX_UPLOAD_BYTES` | 100 МиБ (`104857600`) |
| nginx UI-пода (образ `synth-ui`) | `client_max_body_size` | вычисляется entrypoint-скриптом образа из env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`/`SYNTH_MAX_UPLOAD_BYTES`; override — env `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` (Helm `ui.clientMaxBodySize`) | вычисленное (`101m` при 100 МиБ) |
| nginx-ingress (k8s) | аннотация `nginx.ingress.kubernetes.io/proxy-body-size` | Helm-чарт ставит то же вычисленное значение; override — `ui.clientMaxBodySize` / `ingress.annotations` | вычисленное (`101m`) |
| Traefik | лимита тела нет | — | — |
| Внешний Apache2 | `LimitRequestBody` (+ mod_security) | конфиг Apache | `0` (без лимита) |

**Один параметр деплоя.** В Helm это `attachments.maxBytesPerFile`: значение уходит в backend
(ConfigMap → env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`), в env UI-пода уже **вычисленным**
`SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` (чарт считает его сам) и в аннотацию ingress — оба транспортных
уровня согласованы одним значением. Локально/standalone/`docker compose` — env
`SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE` (или `config.yaml`); там UI-контейнер получает эту переменную
и вычисляет транспортный лимит entrypoint-скриптом при старте — отдельную настройку nginx задавать
не нужно.

**Транспортный лимит — потолок, прикладной — строже.** Файл сверх `attachments.maxBytesPerFile`
отклоняет backend (JSON-`413`); транспортный лимит лишь не даёт запросу дойти до приложения
(HTML-`413` от прокси). Нижняя граница 100 МиБ и учёт `storage.maxUploadBytes` гарантируют, что
понижение лимита вложений не сломает загрузку файлов в дереве: у `/fs/upload` свой лимит.

Дефолт nginx (`client_max_body_size 1m`) режет загрузку раньше приложения — поэтому транспортный
лимит вычисляется и в образе, и в чарте. Если прикладной лимит увеличен через `config.yaml`/UI,
транспортный пересчитается автоматически при следующем старте UI-пода (значение читается nginx при
старте). Явный `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE`/`ui.clientMaxBodySize` — полный override, не
«прибавка»: при ручном значении закладывайте +1 МиБ сами.

Эффективный серверный лимит UI получает из `GET /api/v2/meta` (поле
`attachments.maxBytesPerFile`) — удобно сверить, что деплой применился, и не путать уровни.

**Apache2 как внешний ingress.** Дефолт `LimitRequestBody` в Apache — `0` (без лимита), но если он
задан — поднимаем под 100 МиБ. `SecRequestBodyLimit`/`SecRequestBodyNoFilesLimit` действуют, только
если включён `mod_security` (его дефолт `SecRequestBodyLimit` = 12.5 МБ режет загрузки). Таймауты —
чтобы 100 МБ по мобильной сети не обрывались; WebSocket — для `/ws/events`.

```apache
<VirtualHost *:443>
    # Внешний Apache2 как reverse proxy на Synth UI
    # Дефолт Apache — 0 (без лимита), но если задан — поднять под 100 МиБ:
    LimitRequestBody 104857600
    # mod_security (если включён): дефолтный SecRequestBodyLimit = 12.5 МБ режет загрузки
    # SecRequestBodyLimit 104857600
    # SecRequestBodyNoFilesLimit 1048576
    # SecRequestBodyLimitAction Reject
    # Медленные мобильные загрузки:
    RequestReadTimeout header=20-40,MinRate=500 body=20-120,MinRate=500
    ProxyTimeout 300
    ProxyPass        "/" "http://synth-ui:8080/"
    ProxyPassReverse "/" "http://synth-ui:8080/"
    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteRule ^/(.*)$ ws://synth-ui:8080/$1 [P,L]
</VirtualHost>
```

- `LimitRequestBody` — лимит на тело запроса; можно задать точечно в `<Location "/api/v2/">`.
- `SecRequestBodyLimit` / `SecRequestBodyNoFilesLimit` — **только** при включённом `mod_security`;
  `NoFilesLimit` ограничивает не-файловые части (формы), `Limit` — всё тело.
- `ProxyTimeout` / `RequestReadTimeout` — чтобы медленная загрузка 100 МБ не обрывалась прокси.
- WebSocket-правило обязательно: поток событий идёт через `/ws/events` (без него UI теряет live-события).

### Наблюдаемость (`metrics.*`, ADR-094)

Экспорт Prometheus-метрик и разделение liveness/readiness. Полный каталог метрик, скрейп, алерты и
диагностика — [OBSERVABILITY.md](./OBSERVABILITY.md); основание — [ADR-094](./arch_decisions/adr-094-observability-metrics.md).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `metrics.enabled` | Включает `GET /metrics` (тот же порт, вне `/api/v2`) и сбор HTTP/процессных/доменных метрик. `false` — эндпоинта нет (404), ничего не собирается. Env — `SYNTH_METRICS_ENABLED` | `false` |

**Runtime-override.** `metrics.enabled` можно переключить в UI: Настройки → Администрирование →
**«Метрики»** (runtime в `settings.json`/PG, API — `GET/PUT/DELETE /api/v2/settings/metrics`).
Приоритет: `SYNTH_METRICS_ENABLED` > runtime (UI) > `config.yaml` > default `false`; при env-значении
тумблер заблокирован (источник `env`). Middleware и коллекторы создаются при старте процесса, поэтому
изменение применяется **после перезапуска**: API/UI отдают `restartRequired = effective !== running`.
Токен применяется сразу (читается на каждый запрос).

Bearer-токен в `config.yaml` **не хранится** (инвариант 13): env `SYNTH_METRICS_TOKEN` (приоритет) либо
файл `{dataDir}/secrets/metrics-token` (создаётся вручную или из UI write-only, права `0600`). При
заданном токене `/metrics` отвечает 401 без `Authorization: Bearer …`; сравнение constant-time,
значение не логируется. Если токен задан через env, UI-операции записи/удаления → 409 `CONFLICT`.

```yaml
metrics:
  enabled: true
```

```bash
# файл токена (opt-in; в кластере обычно достаточно сети/NetworkPolicy)
install -m 600 /dev/null "$SYNTH_DATA_DIR/secrets/metrics-token"
openssl rand -hex 32 > "$SYNTH_DATA_DIR/secrets/metrics-token"
```

- `GET /health`/`/api/v2/health` — liveness; `GET /ready` — readiness (`200`; `503` только на
  старте/fail-closed). Деградация хранилища **не** снимает readiness (ADR-098) — она видна в
  `synth_storage_degraded` и алерте `StorageDegraded`.
- `/metrics` не публикуется через UI-nginx; в Helm — `metrics.enabled`, аннотации `prometheus.io/*`
  или `ServiceMonitor`, дашборды `grafana.dashboards`, правила `alerts` ([charts/synth/README.md](../charts/synth/README.md)
  §«Наблюдаемость»). Dev-стенд — `docker-compose.observability.yml` ([deploy/observability/README.md](../deploy/observability/README.md)).

### Терминалы (`terminal.*`, ADR-132)

Интерактивные терминалы (PTY-сессии, [ADR-132](./arch_decisions/adr-132-ui-terminal.md)):
список, создание, поток вывода, ввод, изменение размера, перезапуск. Терминал
принадлежит проекту; привязка к сессии — необязательная. Реестр терминалов —
**в памяти процесса**, но его содержимое переживает рестарт ядра: сервис пишет
**снимок** терминала в blob-хранилище (`terminals/<id>/meta.json` —
запись реестра + признак `runningAtSave`, `terminals/<id>/output.txt` — хвост
кольцевого буфера ≤ 512 КиБ; ADR-096/ADR-116).

| Поле | Env | По умолчанию | Границы | Назначение |
|------|-----|--------------|---------|-----------|
| `terminal.enabled` | `SYNTH_TERMINAL_ENABLED` | `true` | — | Мастер-выключатель терминального контура. `false` — весь контур `/api/v2/terminals*` отвечает `403 TERMINALS_DISABLED`, живые терминалы закрываются, новые не создаются |
| `terminal.autoRestore` | `SYNTH_TERMINAL_AUTO_RESTORE` | `true` | — | Восстанавливать ли терминалы из снимков после рестарта ядра. `true` — восстанавливаются **только активные на момент остановки** терминалы (снимок с `runningAtSave: true`): для них **запускается новый процесс** (новый PTY с теми же `cwd`/`shell`/`cols`/`rows`), а сохранённый вывод остаётся в буфере как история; терминалы, завершившиеся до остановки, не восстанавливаются (их снимок удаляется), старые снимки без признака `runningAtSave` — тоже; если процесс подняться не удалось (точка исполнения недоступна, каталог пропал), терминал остаётся `exited` с сохранённым выводом — его можно перезапустить вручную. `false` — снимки не поднимаются, их убирает reaper |
| `terminal.idleMinutes` | `SYNTH_TERMINAL_IDLE_MINUTES` | `2880` (2 дня) | целое `30…10080` | Простой терминала (минуты) до автоматического закрытия idle-reaper'ом; он же TTL снимков — снимок старше значения не поднимается, его убирает reaper |
| `terminal.maxPerProject` | `SYNTH_TERMINAL_MAX_PER_PROJECT` | `8` | целое `1…64` | Предел **живых** терминалов на проект; нарушение при открытии — `TERMINAL_LIMIT` (409) |
| `terminal.maxPerInstance` | `SYNTH_TERMINAL_MAX_PER_INSTANCE` | `32` | целое `1…256` | Предел **живых** терминалов на инстанс; нарушение при открытии — `TERMINAL_LIMIT` (409) |
| `terminal.shell` | `SYNTH_TERMINAL_SHELL` | не задано — платформенный дефолт (`$SHELL` → `/bin/bash`) | `^[A-Za-z0-9._/+-]{1,200}$` (имя или абсолютный путь, без пробелов) | Оболочка терминала; запускается как один argv-элемент, аргументы/пробелы не допускаются |
| `terminal.auditInput` | `SYNTH_TERMINAL_AUDIT_INPUT` | `true` | — | Писать ли `terminal.input` (кадры с `Enter` — выполненные команды) в журнал исполнений команд (ADR-136, только метаданные). `false` — ввод не журналируется; метрика `synth_terminal_bytes_total{op="input"}` считается всегда |

**Runtime-override.** Все поля секции редактируются в админке (runtime в
`settings.json`/PG, API — `GET/PUT/DELETE /api/v2/settings/terminal`; `PUT` —
частичное обновление). Приоритет **каждого** поля по отдельности:
`SYNTH_TERMINAL_*` > runtime (UI) > `config.yaml` > default; env-значение
блокирует **своё** поле (источник `env`, в UI — `409 CONFLICT`), фиксация одного
поля не мешает менять остальные. Невалидное значение (вне границ, неверный тип,
пустая строка) в env/runtime/config **игнорируется** — действует следующий по
приоритету слой; ввод из UI валидируется роутом (`400 VALIDATION_ERROR`).
`shell: null` (или пустая строка) — явный сброс на платформенный дефолт.

**Применяется сразу** (`restartRequired: false`): переключение выключателя
закрывает живые терминалы (события `terminal.exited` + `terminal.deleted` с
причиной `disabled`) и запрещает создание новых; лимиты, простой и оболочка
читаются сервисом на каждой операции — рестарт инстанса не нужен.

```yaml
terminal:
  enabled: false
  autoRestore: false
  idleMinutes: 720        # 12 часов простоя до закрытия
  maxPerProject: 4
  maxPerInstance: 16
  shell: /bin/zsh
  auditInput: false       # не писать terminal.input в журнал
```

```bash
# выключить терминальный контур инстанса
SYNTH_TERMINAL_ENABLED=false
# не восстанавливать терминалы из снимков после рестарта ядра
SYNTH_TERMINAL_AUTO_RESTORE=false
# простой 12 часов, лимиты 4/16, оболочка /bin/zsh, без журнала ввода
SYNTH_TERMINAL_IDLE_MINUTES=720
SYNTH_TERMINAL_MAX_PER_PROJECT=4
SYNTH_TERMINAL_MAX_PER_INSTANCE=16
SYNTH_TERMINAL_SHELL=/bin/zsh
SYNTH_TERMINAL_AUDIT_INPUT=false
```

- Секция — `terminalConfigSchema` (`packages/shared/src/config/types.ts`); все
  поля необязательны: «не задано» отличается от «явно задано значение по
  умолчанию» — по этому API различает источники `config` и `default`, а
  границы/дефолты живут в резолвере ядра (`DEFAULT_TERMINAL_*`,
  `TERMINAL_*_RANGE`, `TERMINAL_SHELL_PATTERN`).
- Правило приоритета — `resolveTerminalEnabled` / `resolveTerminalAutoRestore` /
  `resolveTerminalSettings` (`packages/core/src/engine/terminal/config.ts`): их
  читают и старт процесса (композиция сервиса в `deps.ts`), и роут
  `/api/v2/settings/terminal`. Env-имена совпадают с общим правилом секций
  (`SYNTH_<SECTION>_<KEY>`, camelCase → SNAKE_CASE; реестр `ENV_OVERRIDES`).
- Сервис терминалов — **один на процесс** (`engine/terminal/service.ts`),
  собирается в `server/app/deps.ts` (managed — `backend/app/deps.ts`); на
  graceful shutdown гасится (`stopTerminalService` → `dispose()`).
- Снимки — порт `BlobStore` (ADR-096/ADR-116): `terminals/<id>/meta.json` +
  `terminals/<id>/output.txt`. Пишутся при выходе процесса, при закрытии
  терминала, при остановке сервиса и раз в 60 с (если вывод менялся). Явное
  удаление терминала (`DELETE /api/v2/terminals/:id`) удаляет и снимок.
  В `meta.json` лежит признак `runningAtSave` — терминал был **жив** в момент
  записи снимка; только такие терминалы восстанавливаются после рестарта
  ядра (процесс запускается заново), а завершившиеся до остановки — нет.
- Порт терминала выбирается **тем же** роутером, что и порт тулов
  (`executionRouter.portFor`: профиль по binding'у `сессия → агент → проект →
  дефолт`, область пула `projectId`/`sessionId`, `workspaceSubPath`; ADR-135) —
  терминал живёт на той же точке исполнения, что и ход сессии.
- **Heartbeat пула.** Пока терминал жив, control plane с интервалом
  `ExecutionPort.touchIntervalMs` шлёт `touch` пула (`ExecutionPort.touch` →
  `POST /v1/pools/{key}/touch`): пул живёт по **своему** idle-таймауту, и без
  heartbeat'а provisioner снимал бы его вместе с живым PTY. Интервал = 1/3
  idle-таймаута пула из лимитов provisioner'а (`GET /v1/capabilities` →
  `limits`: для `project`/`instance` — `idleTimeoutMs`, для `session` —
  `sessionIdleTimeoutMs`); лимиты лениво подтягиваются (запрос с коротким
  таймаутом 5 с, сбой повторяется после кулдауна) и кэшируются на процесс,
  до получения `touchIntervalMs` = `undefined` (владелец берёт свой дефолт);
  `openPty` best-effort ждёт лимиты до ~3 с.
  Heartbeat не продлевает простой терминала: `terminal.idleMinutes` считается по
  вводу/выводу.
- Метрики — `synth_terminal_sessions{status}` / `synth_terminal_bytes_total{op}`
  ([OBSERVABILITY.md](./OBSERVABILITY.md)); аудит действий терминала —
  `terminal.open`/`terminal.input`/`terminal.close` в журнале исполнений
  команд (ADR-136, только метаданные). **`terminal.input` пишется только для
  кадров с `Enter`** (выполненная команда); остальные кадры ввода учитывает
  только метрика `synth_terminal_bytes_total{op="input"}`.

### Полномочия (authority) (`authority.*`, ADR-106)

Authority-слой — единая ось полномочий пользователей и агентов (в дополнение к ролям инстанса, ролям участника проекта, capability агента и правилам permission-конфига). Устройство подсистемы — [AUTHORITY.md](./AUTHORITY.md); решение — [ADR-106](./arch_decisions/adr-106-authority-layer.md).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `authority.enabled` | Мастер-выключатель слоя: `false` — ни решений, ни записей (поведение прав прежнее). Env — `SYNTH_AUTHORITY_ENABLED` | `false` |
| `authority.shadow` | Режим наблюдения: `true` — решение считается и пишется в журнал, но **не применяется**; `false` — решение применяется (enforced). Env — `SYNTH_AUTHORITY_SHADOW` | `true` |

Три режима:

| Режим | Что происходит |
|-------|----------------|
| **выключено** (`enabled: false`) | Слой не считает решения и не пишет их в журнал; права определяет только permission-слой (ADR-025/ADR-029) |
| **наблюдение / shadow** (`enabled: true`, `shadow: true`) | Решение Authority считается и пишется в журнал (`{dataDir}/audit/authority.jsonl`), но **не применяется** — права не меняются. Режим миграции: расхождение shadow-решения с текущим — дефект миграции |
| **принуждение / enforced** (`enabled: true`, `shadow: false`) | Решение применяется в permission-слое: `deny` слоя → `deny`, `ask` слоя → `ask` (требование потолка `yolo` не снимает); `allow` слоя ничего не разрешает сверх решения permission-слоя; тул без маппинга → `deny('unknown')`. Ошибка слоя не ломает ход — решение permission-слоя остаётся в силе |

```yaml
authority:
  enabled: false
  shadow: true
```

```bash
# включить слой в режиме наблюдения (решения считаются, права не меняются)
SYNTH_AUTHORITY_ENABLED=true SYNTH_AUTHORITY_SHADOW=true
```

- Секция — `authorityConfigSchema` (`packages/shared/src/config/types.ts`), дефолты — `config/defaults.ts`; env-оверрайды — по общему правилу `SYNTH_<SECTION>_<KEY>` (реестр `ENV_OVERRIDES`).
- Runtime-настроек (UI) у секции нет: раздел «Полномочия» — остаток ADR-106 (Ф5).
- Принуждение подключается **в permission-слое** (`PermissionEvaluator`), а не в тулах и не в обработчиках; журнал решений и метрика `synth_authority_decisions_total{action,effect,source}` — в [OBSERVABILITY.md](./OBSERVABILITY.md).

### Журнал решений по подтверждениям прав (`audit.permission`, runtime)

Журнал **решений** (не изменений политик) — записи `scope:'permission'` в
security-аудите `{dataDir}/audit/security.jsonl`: одно разрешённое ожидание
подтверждения = одна запись `action:'allow'|'deny'` с исходом
(`after.outcome`: `user`/`timeout`/`cascade`/`cancelled`). Кроме решений в журнал пишутся мутации
правил: выдача/снятие сессионного `allow` через `PATCH /sessions/:id` (`action:'allow'` с
`after.via:'api'` / `action:'revoke'`, актор — запросивший) и материализация унаследованных правил
при удалении сессии-родителя (`action:'update'`, `after.reason:'parent_deleted'`). Значений, похожих
на креды, в записи нет: команда `execute_shell` маскируется (`engine/permission/audit-redact.ts` —
`Bearer`/`Basic`, `KEY=…` по секретному имени, `--token`/`--password`, DSN с паролем, `-u user:pass`).
Устройство шва — [AUTHORITY.md](./AUTHORITY.md), записи журнала — [docs/API_V2.md](./API_V2.md) §5.18.

Секции в `config.yaml` **нет** (решение владельца): параметры живут только в
runtime-слое, а аварийный приоритет даёт env.

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `audit.permission.mode` | Что журналировать: `decisions` — только решения по подтверждениям (вопросы человеку), `all` — ещё и **автоматические** решения по правилам (`after.outcome:'rule'`) | `decisions` |
| `audit.permission.retentionDays` | Срок хранения записей журнала решений, дни (`1…3650`); чистится retention-прогоном журнала (на старте инстанса и после правки настроек) | `30` |

- **Приоритет — по каждому полю:** env (`SYNTH_AUDIT_PERMISSION_MODE` /
  `SYNTH_AUDIT_RETENTION_DAYS`) > runtime (UI/`settings.json`/PG) > дефолт.
  Слоя `config.yaml` нет — в ответе API `source`/`sources` бывают только
  `env`/`runtime`/`default`.
- **Env-фиксация по полю.** Зафиксированный env `mode` не мешает править
  `retentionDays`; запрос с зафиксированным полем → `409 ENV_LOCKED` и
  `fields[]`, при этом **ни одно** поле запроса не применяется.
- **Валидация:** `mode` ∈ `decisions|all`; `retentionDays` — целое в
  `1…3650`. Неизвестный ключ/тип/граница → `400 VALIDATION_ERROR`.
- **Применяется сразу** (`restartRequired: false`): шов журнала читает режим на
  каждое решение, retention — при прогоне уборки (правка настроек запускает её
  сразу, best-effort: ошибка уборки не ломает применение настройки).
- Хранилище — существующий JSON-документ настроек (`{dataDir}/settings.json` /
  PostgreSQL, runtime-секция), отдельной миграции нет. Аудита самой правки нет:
  это настройка **самого** журнала, подходящего `scope` в
  `SECURITY_AUDIT_SCOPES` нет и перечень не расширяется.

```bash
# только вопросы человеку (дефолт) и хранение записей 90 дней, минуя UI
SYNTH_AUDIT_PERMISSION_MODE=decisions SYNTH_AUDIT_RETENTION_DAYS=90
```

### Правила подтверждений по умолчанию (`permission.rules`, runtime)

Правила `allow|deny|ask` — база permission-слоя (ADR-029) для сессий, у которых
**нет** собственного снимка `settings.permission`, и `fallback`/`instance`-слой
резолва прав по цепочке `parentId`
(`packages/core/src/engine/permission/effective.ts`). Редактируются из UI
(раздел «Безопасность» → правила по умолчанию) и через
`/api/v2/settings/permissions`.

Секции `permission` в `config.yaml` **не добавляется** (решение владельца):
база — существующая `config.permission.rules`, поверх — runtime.

| Слой | Что даёт | Приоритет |
|------|----------|-----------|
| runtime (`settings.json`/PG, секция `permission.rules`) | карта правил, заданная из UI/API | выше |
| `config.yaml` `permission.rules` | база из конфига инстанса | ниже |
| пустая карта | «правил нет» | дефолт |

- **Runtime заменяет карту целиком**, а не сливается с config: иначе снять
  правило из UI было бы невозможно (оно «всплывало» бы из конфига). `PUT`
  присылает полную карту, `DELETE` сбрасывает секцию к `config.permission.rules`.
- **`{}` — валидное значение «правил нет»**, отличное от «не задано»:
  в ответе API `source:'runtime'` при пустой карте и `source:'config'`/`'default'`
  без неё.
- **Env-слоя у правил нет** — только runtime/config/дефолт.
- **Применяется сразу** (`restartRequired: false`): живое состояние читает
  оркестратор при сборке хода, `PUT`/`DELETE` переставляют дефолт
  (`setDefaultPermissionRules`) — рестарт не нужен.
- **Снимок сессии не перезаписывается:** у сессии со своим `settings.permission`
  правила остаются как есть (ADR-029, chain-no-copy); новые правила действуют на
  сессии без своего конфига и как `fallback` при резолве.
- **`askTimeoutMs` этой секцией не управляется** — таймаут подтверждения `ask`
  живёт в `config.permission.askTimeoutMs` + runtime
  `security.askTimeoutMs` (`PUT /api/v2/settings/security`) и в
  `/api/v2/settings/permissions` отдаётся только для контекста.
- **Валидация:** значение правила — `allow|deny|ask` либо объект
  `{ '<pattern>': allow|deny|ask }` (глубина ровно один уровень); неизвестная
  форма/ключ тела → `400 VALIDATION_ERROR` с перечнем ключей.
- **Аудит:** `scope:'permission'`, `action:'update'`, `before` — прежняя карта,
  `after` — новая (`DELETE` — база), `actor` — действующий пользователь;
  запись best-effort (ошибка журнала не ломает применение).

```jsonc
// PUT /api/v2/settings/permissions — карта заменяется целиком
{
  "rules": {
    "read_file": "allow",
    "write_file": { "*.env": "deny" },
    "execute_shell": "ask"
  }
}
```

Хранилище — существующий JSON-документ настроек (`{dataDir}/settings.json` /
PostgreSQL, runtime-секция), отдельной миграции нет. Спека API —
[docs/API_V2.md](./API_V2.md) §5.21.

### Гибридный режим (remote)

Секция `remote` включает гибридный режим: локальный `synth serve` подключается
к удалённому backend (например, корпоративному K3s) и объединяет локальные и
удалённые проекты/сессии в одном UI, а LLM-запросы централизуются на сервере.
Подробности — [HYBRID.md](HYBRID.md).

| Поле | Назначение | По умолчанию |
|------|-----------|--------------|
| `enabled` | Включить гибридный режим | `false` |
| `backendUrl` | Базовый URL удалённого backend | `""` |
| `auth.type` | Способ аутентификации: `device` (OIDC device flow) или `api_key` | `device` |
| `auth.apiKey` | API-ключ для `auth.type: api_key` | `""` |
| `auth.issuer` | OIDC issuer (Keycloak realm) для device flow | `""` |
| `auth.clientId` | OIDC `client_id` (public client) для device flow | `""` |
| `llm` | Куда идут LLM-запросы локальных сессий: `server` (централизация) или `local` | `server` |
| `worlds` | Какие миры доступны: `{ local, remote }` | `{ local: true, remote: true }` |
| `credentialsPath` | Путь к файлу credentials; пусто → `~/.config/synth/credentials.json` (0600) | `""` |
| `timeoutMs` | Таймаут запросов к удалённому backend | `15000` |

**Env-переменные:** отдельных `SYNTH_REMOTE_*` переменных нет — секция задаётся
в `config.yaml` или CLI-флагами (`synth serve --connect <url> --oidc-issuer ...
--oidc-client-id ... --token ...`, `synth connect|disconnect --backend <url>`,
`synth project publish|fork <id> --remote <url>`).

## Первый запуск

- `ensureDataDir()` создаёт структуру подкаталогов в `dataDir` (sessions, projects, providers, models, agents, context, auth, workspaces)
- `ensureConfigFile()` опционально пишет `config.yaml` с дефолтами (в зависимости от режима: `~/.config/synth/config.yaml`, `./config.yaml` или `/etc/synth/config.yaml`)
- Режим развёртывания определяется `resolveDeployMode()` (`SYNTH_DEPLOY_MODE` → docker-маркеры → root → dev)

## Права доступа к файлам

- `config.yaml` — `600` (rw-------)
- `data/` — вне репозитория, в `.gitignore`
- API-ключи — никогда не коммитить
