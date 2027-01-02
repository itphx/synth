# API v2 — справочник

> 🌐 [English](./en/API_V2.md) · **Русский**

> Канонический источник истины по HTTP/WS-контракту Synth, собранный **по коду**
> (ADR-017). Общие конвенции (стиль, порты, процесс, хранилище) — в корневом `AGENTS.md`.

## Базовые URL

| Сборка | Базовый URL | Аутентификация |
|---|---|---|
| `@itphx/synth-backend` (managed, API Hub) | `http://localhost:5000` → API `http://localhost:5000/api/v2` | OIDC cookie/JWT, API key, debug-ключи |
| `@itphx/synth-core` (standalone, `synth serve`) | `http://localhost:4300` → API `http://localhost:4300/api/v2` | один API-ключ (`--api-key`/`SYNTH_API_KEY`) |

Порты: backend — `SYNTH_PORT` (5000), core — `SYNTH_CORE_PORT` (4300). Auth-роуты
живут под `/auth/*` (без префикса `/api/v2`), health — под `/health` и `/api/v2/health`.

**Доступность по сборкам** в таблицах ниже: `backend` — только managed-хаб,
`core` — только standalone, `оба` — обе сборки. У core набор уже: нет
`users/llm/i18n/admin`, зато есть `auth/*`,
`hybrid/status`, а также `/git` и `/ssh-keys` (ADR-076; core-фабрики, в backend
монтируются с RBAC). Роуты `context/files*`, `audit`, `logs`, `gateway/patterns`
и `admin/debug/config` переехали в core-фабрики (доступны в обеих сборках;
managed добавляет RBAC). В гибриде на backend проксируются `/git`, flat `/ssh-keys`
и nested `/agents/:agentId/ssh-keys` (остальные подпути `/agents` — локальны).

---

## 1. Аутентификация и RBAC

### Способы (backend, приоритет проверки)

1. **Service-key (ADR-052, этап I)** — `Authorization: Bearer synth_svc_…`
   (машинный доступ). Распознаётся по префиксу секрета; резолвится в
   синтетического пользователя `{ id: 'service:<keyId>', roles: key.roles }`
   плюс контекст `{ scopes, allowedProjects?, rateLimitPerMinute? }`. Ключ,
   отозванный (`revokedAt`) или истёкший (`expiresAt`), и неизвестный секрет →
   `401 UNAUTHORIZED`. Управление — §5.28.
2. **Cookie `user_session`** — серверная сессия в памяти процесса
   (`Map<sessionId, {user, expiresAt}>`, TTL `auth.sessionMaxAgeMinutes`).
   Устанавливается `POST /auth/spa-login` / OIDC callback. Cookie `httpOnly`,
   `sameSite=Lax`.
3. **Debug-ключи** — при `SYNTH_AUTH_DEBUG=true` (`config.auth.debugMode`):
   `Authorization: Bearer <apiKey>` из `config.auth.testUsers`. Пользователь
   получает роли и `isTestUser=true`.
4. **OIDC JWT** — при `config.oidc.enabled`: `Authorization: Bearer <jwt>`,
   верификация через lazy OIDC-клиент.
5. **API key** — при `!debugMode && !oidc.enabled && config.apiKey`:
   `Authorization: Bearer <SYNTH_API_KEY>` → пользователь `api` с ролями из
   `auth.apiKeyRoles` (env `SYNTH_API_KEY_ROLES`, дефолт `['USER']`; ADMIN —
   только явной настройкой). Сравнение ключа — постоянное по времени.

Роли: `ADMIN`, `USER`, `LEAD`, `AUDITOR`.

**Service-key: scopes и проектная проекция (ADR-052).** Роли ключа дают совместимость
с `requirePermission` (RBAC-эндпоинты), а `scopes` — точечный гейт поверх: если в
контексте есть service-key, роут требует хотя бы один из своих scope (иначе
`403 SCOPE_REQUIRED`). Для интерактивных кред (cookie/debug/OIDC/API-key/локальный
ключ) scope-гейт — no-op (запрос пропускается). Каталог scope: `events:ingest`,
`events:watch`, `bindings:read|write`, `keys:read|write`, `routes:read|write`,
`sessions:create|read|prompt`, `schedules:read|write`, `timers:read|write`, `llm:chat`,
`addons:install`,
`automation:install`, `users:read` + wildcard-семейства
`events:*`, `bindings:*`, `keys:*`, `routes:*`, `sessions:*`, `schedules:*`, `timers:*`
(глобального `*` нет; `automation` в wildcard-семейства **не** входит — wildcard
`automation:*` намеренно не вводится, иначе он молча покрывал бы будущие
`automation:*`-скоупы, не связанные с установкой пакета). Отдельно: на части роутов (запись реестра MCP, запись
скиллов, чтение админского user-API) scope работает как альтернатива роли ADMIN
(«ADMIN **или** scope», см. §5.14/§5.16/§5.17). Проектная проекция `allowedProjects`: если у ключа задан
непустой список, доступны только входящие в него проекты — применяется в sessions,
events/bindings, schedules, timers, pipelines и **secrets** (§5.46) (иначе
`403 PROJECT_FORBIDDEN`); пусто/отсутствует — политика инстанса. Instance-операции
контура секретов (`scope=instance`, `GET /secrets/status`, `POST /secrets/rotate-master-key`)
проекта не адресуют, поэтому для ключа с непустым `allowedProjects` они **запрещены**
(fail-closed: инстансный секрет действует на весь инстанс). Точки применения scope по
роутам — в §5.5, §5.26, §5.27, §5.23, §5.45.

**Зонтичный scope `automation:install` (ADR-052).** Scope установщика пакетов
расширений: агенты и их ролевые промпты, пайплайны, а также порождаемые пакетом
правила маршрутизации и расписания. Там, где пакет пишет свои артефакты,
`automation:install` — **альтернатива** ресурсному scope: достаточно **любого**
из пары (`routes:write` **или** `automation:install` для правил маршрутизации,
`schedules:write` **или** `automation:install` для расписаний; для записи
агентов — только `automation:install`). `addons:install` при этом создание
агентов **не** открывает. На роутах записи агентов guard «роль ADMIN **или**
scope» (`requireAdminRoleOrScope`) учитывает **и** роль `ADMIN` среди ролей
ключа — зонтичный scope ничего не отбирает (в отличие от `requireAdminOrScope`,
где для service-key проверяются **только** scope'ы). Точные наборы —
`SERVICE_SCOPE_SETS` (`packages/shared/src/types/service-keys.ts`).

Debug-пользователи (`SYNTH_AUTH_DEBUG=true`):

| Пользователь | Ключ | Роли |
|---|---|---|
| admin | `admin-key-123` | ADMIN |
| developer | `user-key-456` | USER |
| lead | `lead-key-789` | LEAD |
| auditor | `auditor-key-012` | AUDITOR |

### Middleware (`packages/backend/src/auth/middleware.ts`)

| Функция | Семантика |
|---|---|
| `getCurrentUser(c)` | Пытается определить пользователя по cookie/debug/JWT/API key; возвращает `User \| null` без ошибки. |
| `attachUser` | Глобальный middleware `app.use('*', ...)`: кладёт пользователя в `c.set('user', ...)`, если он есть, и всегда вызывает `next()`. |
| `requireAuth` | Нет пользователя → `401 {error:{code:'UNAUTHORIZED'}}`; иначе кладёт в контекст и `next()`. |
| `requireAdmin` | Нет пользователя → `401 UNAUTHORIZED`; пользователь есть, но нет роли `ADMIN` → `403 {error:{code:'FORBIDDEN'}}`. |
| `requirePermission(...roles)` | Нет пользователя → `401 UNAUTHORIZED`; пользователь есть, но ни одной из перечисленных ролей → `403 FORBIDDEN`. Используют `audit`, `logs` (`ADMIN`,`AUDITOR`), service-keys (`ADMIN`), webhooks (`ADMIN`), maintenance (`ADMIN`), events bindings/routes/keys (`ADMIN`,`LEAD`). Для `sessions/:id/secrets` роль — не единственное правило: маски видят владелец/`ADMIN`/`AUDITOR`, раскрытие legacy-значений — только владелец/`ADMIN` (route-level guard `createSessionSecretsGuard`, ADR-151). |

> **Правило 401/403 (semantics):** отсутствие аутентификации → `401 UNAUTHORIZED`; аутентифицирован, но роли/прав не хватает → `403 FORBIDDEN`; service-key без нужного scope → `403 SCOPE_REQUIRED` (это про scope, не про аутентификацию).

### Единый fail-closed гейт на границе `/api/v2/*` (F6)

Доступ ко всему дереву API проверяется **на границе приложения**: в
`packages/backend/src/app.ts` после `attachUser` и `/auth`-роутов (и до
plugin-bound guard'а, guard'а деградации и монтирования роутов) висит
`app.use('/api/v2/*', requireAuth)`. Публичные пути перечислены явно —
`PUBLIC_API_V2_PATHS` / `isPublicApiV2Path`
(`packages/core/src/server/app/public-routes.ts` — **общий** allowlist для обеих
сборок; в backend `packages/backend/src/app/public-routes.ts` — тонкий реэкспорт
из core, ADR-017/ADR-018), **строго по методу+пути** (wildcard по префиксу
запрещён). Сейчас публичны
только `GET /api/v2/health`, `GET /api/v2/meta` (ADR-118 §8) и
`GET /api/v2/i18n/current`, `GET /api/v2/i18n/translations/{ru,en}`; `OPTIONS`
(CORS preflight) отвечает CORS-middleware до гейта и разрешён явно.

> **Публичность одинакова в обеих сборках.** В standalone-core тот же allowlist
> разбирает гейт на границе `/api/*` (`packages/core/src/server/app.ts`), поэтому
> `GET /api/v2/meta` и `GET /api/v2/health` отвечают **без аутентификации** и там
> (ADR-118 §8: клиент сверяет модель сообщений до логина).

Следствия:

- новый роутер, смонтированный без guard'а, **не становится анонимным** — он
  требует аутентификации по умолчанию; чтобы открыть путь, его вносят в
  allowlist (и в перепись);
- проверки аутентификации внутри обработчиков не дублируются (инвариант 16) —
  там остаются только RBAC/область доступа;
- неизвестный путь под `/api/v2/*` без креды тоже отдаёт `401`; `404 NOT_FOUND`
  приходит уже после прохождения гейта (поведение `app.notFound` не менялось);
- порядок middleware (`attachUser` → per-key rate limit → гейт →
  `requirePluginTokenBinding` → guard деградации → роуты) сохраняет работу
  service-key и plugin-bound ключей (ADR-052/ADR-090 Ф7).

Перепись — `packages/backend/src/app/route-access-census.test.ts`: на реально
смонтированном `createBackendApp()` каждый маршрут `/api/v2/*` без креды →
`401 UNAUTHORIZED`; все `:param`-маршруты сверяются с явным реестром
`DECLARED_PARAM_ROUTES` (правило доступа + место реализации) **в обе стороны**;
для каждого — негативная проверка «чужой `USER` на несуществующий id» (не `2xx`
и не `500`; допустимые коды зафиксированы в записи реестра). Новый или
удалённый маршрут роняет тест с diff'ом.

Отдельно от `middleware.ts` — **scope-гейты service-key** (`packages/backend/src/auth/service-scope.ts`:
`scopeGuard`/`serviceProjectProjection`, делегируют core-`requireScope`/`checkServiceProjectProjection` и отдают
локализованные `403 SCOPE_REQUIRED`/`PROJECT_FORBIDDEN`; вне service-key — no-op; это проектная проекция
service-key, **не** RBAC).

### Standalone-core (`packages/core/src/auth/local.ts`)

| Механизм | Описание |
|---|---|
| `Authorization: Bearer <apiKey>` | Совпал с `config.apiKey` → пользователь `local` (роль `ADMIN`). |
| `Authorization: Bearer synth_svc_…` | Service-key (ADR-052): синтетический пользователь ключа + `scopes`/`allowedProjects` в контексте; отозванный/истёкший/неизвестный → `401`. |
| Cookie `synth_session` | JSON `{v:3, kind:'local'\|'server', user?, iat}` в HMAC-подписи: `iat` — время выдачи (секунды epoch), `user` — снимок гибридной личности (`kind:'server'`). Сервер проверяет возраст `now - iat` против **текущего** TTL `auth.sessionMaxAgeMinutes` (runtime-настройка, `GET/PUT/DELETE /api/v2/settings/auth`), поэтому сокращение TTL действует и на уже выданные cookie. Cookie v1 (подписанный API-ключ) и v2 (без `iat`) **не принимаются** — после обновления инстанса требуется однократный перелогин. |
| `requireAuth` | Единственный глобальный guard; ролевых `403`/`ADMIN`-проверок в standalone нет (scope-гейты `requireScope`/`checkServiceProjectProjection` работают только для service-key). Локальный **prefix-guard доступа к сессии** (`server/session-access-guard.ts`) навешен и здесь: в single-user все сессии — владельца `local`/без владельца (доступ есть), чужой владелец → `403`, нет сессии → `404`. |

В standalone `requireAuth` навешан глобально на `/api/*` — за вычетом
allowlist'а публичных путей (тот же, что у managed backend,
`packages/core/src/server/app/public-routes.ts`): `GET /api/v2/health` и
`GET /api/v2/meta` (ADR-118 §8) отвечают **без ключа**, остальные `/api/v2/*`
эндпоинты (как и `hybrid/status`) требуют ключ. Гибридный вход
(`/auth/login`, `/auth/device-*`) ставит cookie v2 с серверной личностью.

### Rate limiting (только backend)

In-memory `createRateLimiter(maxRequests, windowMs)`, ключ — `Authorization`/`x-forwarded-for`.
При превышении — `429 {error:{code:'RATE_LIMITED'}}`.

| Эндпоинт | Лимит |
|---|---|
| `POST /api/v2/llm/chat/completions` | 120 / 60 с |
| `POST /api/v2/sessions/:id/prompt` | 30 / 60 с |
| `POST /auth/spa-login` | 5 / 60 с |
| `POST /api/v2/providers/:name/test` | 5 / 60 с |
| `POST /api/v2/providers/fetch-icon` | 10 / 60 с |
| `POST /api/v2/models/fetch` | 3 / 120 с |

---

## 2. Формат ошибок

Основной формат (все роуты, `notFound`, middleware):

```json
{ "error": { "code": "NOT_FOUND", "message": "Сессия не найдена" } }
```

Исключение — файловые операции и git-роуты (единые core-фабрики, ADR-075/ADR-076):
они отдают формат `FsError` `{ "error": { "error": "<message>", "code": "<FsErrorCode>" } }`
(`packages/core/src/server/routes/fs.ts`, `packages/core/src/server/routes/git.ts`);
backend и standalone монтируют одну и ту же фабрику.

Реальные коды (из кода):

| Код | Где |
|---|---|
| `VALIDATION_ERROR`, `BAD_REQUEST`, `INVALID_REQUEST` | валидация тел/параметров |
| `UNAUTHORIZED` | Нет аутентификации (`requireAuth`, `requireAdmin`, `requirePermission`, `requireAdminOrScope`), auth-роуты, неверный/отозванный/истёкший service-key (ADR-052) |
| `FORBIDDEN` | Аутентифицирован, но роли/прав не хватает (`requireAdmin`/`requirePermission`/`requireAdminOrScope`), filesystem |
| `SCOPE_REQUIRED` | service-key без нужного scope (ADR-052; только для service-key) |
| `PROJECT_FORBIDDEN` | service-key с `allowedProjects` без доступа к проекту (ADR-052) |
| `NOT_FOUND` | отсутствие сессии/проекта/провайдера/модели/агента/файла/лога |
| `CONFLICT` | дубли MCP-сервера, retry-состояние, `steer` сообщения текущего хода (ADR-104) |
| `ALREADY_EXISTS`, `IS_DIRECTORY`, `DIR_NOT_EMPTY`, `PATH_TRAVERSAL`, `PERMISSION_DENIED` | ФС |
| `WORKSPACE_OUTSIDE_ROOT_DENIED`, `WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED`, `WORKSPACE_CREATE_FAILED`, `WORKSPACE_POLICY_READ_ONLY`, `WORKSPACE_ROOT_NOT_CONFIGURED`, `PROTECTED_PATH_DENIED`, `WORKSPACE_NOT_FOUND`, `WORKSPACE_NOT_SET`, `NOT_A_DIRECTORY` | workspace/ФС (ADR-075) |
| `git.ssh_key_required`, `git.repo_path_invalid`, `git.repo_exists` | git-реестр (ADR-076, shared-форма) |
| `sshkey.not_found`, `sshkey.name_exists`, `sshkey.decrypt_failed`, `sshkey.encryption_unavailable`, `sshkey.env_failed` | SSH-ключи агентов (ADR-076) |
| `PROJECT_NOT_FOUND`, `NOT_AVAILABLE` | сессии/настройки |
| `RATE_LIMITED`, `QUEUE_FULL` | лимиты и очередь |
| `BUDGET_EXHAUSTED` | приём сообщения при исчерпанном **жёстком** бюджете стоимости/токенов (ADR-157): `429` на `POST /api/v2/sessions/:id/prompt`, кадр `error` в WS `send_message`, отказ cron/таймера и фоновой доставки (в лог, без постановки в очередь); `details{scope:"user"\|"project", period:"day"\|"month", limit, used, currency?}` — плоские, без текста (текст собирает клиент). Мягкий режим даёт не отказ, а durable-причину остановки `budget_exhausted` (§5.5) |
| `STEER_LIMIT_EXCEEDED` | режимы отправки сообщения (ADR-104) |
| `NO_ACTIVE_TURN` | `POST /api/v2/queue/:sessionId/steer` без активного хода (ADR-104) |
| `MESSAGE_RUNNING` | `POST /api/v2/queue/:sessionId/return?id=` по сообщению, **взятому в работу** (`starting`: его `stream_id` совпадает с живым `current_stream`); тот же смысл, что `409 CONFLICT` у `/steer` — на реплику уже отвечают (ADR-118 §4, аддендум 2026-12-02) |
| `SUBAGENT_INPUT_BLOCKED` | пользовательский ввод в дочернюю сессию саб-агента (403; ADR-149) |
| `MODEL_FORBIDDEN` | модель включена, но недоступна пользователю по ACL модели (`ModelConfig.access`, §5.10) **или** вне проектного allowlist (`project.llm.allowedModels`, §5.8): 403 на приёме промпта/создании/`PATCH` сессии, кадр `error` в WS `send_message`, отказ хода `model_forbidden` в движке |
| `AGENT_FORBIDDEN` | агент вне проектного allowlist (`project.llm.allowedAgents`, §5.8): 403 на `POST /sessions`/`PATCH /sessions/:id` при фактической смене агента, отказ хода `agent_forbidden` в движке |
| `INVALID_ACTION`, `INVALID_MESSAGE_IDS` | batch-операции сообщений (пустой/невалидный `messageIds`, ADR-118 §7) |
| `MODEL_NOT_FOUND`, `MODEL_DISABLED`, `MODEL_MISMATCH`, `PROVIDER_NOT_FOUND`, `PROVIDER_DISABLED`, `PROVIDER_ERROR`, `PROVIDER_CONFIG_ERROR`, `CONTEXT_LENGTH_EXCEEDED` | LLM Proxy |
| `MCP_CONNECT_ERROR` | probe MCP |
| `OFFLINE`, `AUTH_ERROR`, `REMOTE_UNAVAILABLE` | гибрид/remote |
| `UPDATE_CHECK_FAILED` | проверка обновлений |
| `INTERNAL_ERROR` | прочие 500 |

Специфичные коды resume саб-агента (`SubagentResumeError`): `NOT_FOUND`,
`NO_PARENT`, `LOCKED`, `PARENT_NOT_FOUND`, `AGENT_NOT_FOUND` (статусы 400/404/409).

---

## 3. Транспорт событий

Единый канал — **WS `/ws/events`** (EventHub/EventBus, ADR-008/ADR-009/ADR-024);
фоллбек — **SSE `GET /api/v2/events`**. Формат события — `BusEvent`:

```ts
interface BusEvent {
  type: EventType; sessionId: string; data: Record<string, unknown>; timestamp: string;
  /** ADR-118 §4: адресат (идентификатор пользователя) — адресная доставка; поля нет — broadcast в канал сессии. */
  recipient?: string;
  /** ADR-118: монотонный номер события глобально в пределах инстанса — основа догона (`Last-Event-ID` / `?since`). */
  eventSeq?: number;
}
```

- Backend: WS-аутентификация по Bearer JWT/API key или cookie `user_session`;
  при подключении шлёт `{type:'connected', client_id}`.
  Поддерживает клиентские сообщения `ping`→`pong`, `send_message`, `cancel`,
  `permission_reply`, `permission_hold`. EventHub автоматически подписывает
  клиента на все сессии пользователя.
  `send_message` в **дочернюю сессию саб-агента** отклоняется кадром
  `error` с кодом `SUBAGENT_INPUT_BLOCKED` — сообщение не принимается
  (пользовательский ввод в ребёнка запрещён, ADR-149; тот же запрет в
  HTTP-роуте промпта и в `POST /queue/:sessionId/steer`).
  `send_message` на паре, недоступной пользователю по ACL модели
  (`ModelConfig.access`, §5.10), отклоняется кадром `error` с кодом
  **`MODEL_FORBIDDEN`** и `details: {provider, model}` — **до** постановки в
  очередь (ack `queued` не приходит), чтобы ограничение нельзя было обойти
  кадром, минуя HTTP-приём промпта.
  `send_message` при исчерпанном **жёстком** бюджете стоимости/токенов
  (ADR-157) отклоняется кадром `error` с кодом **`BUDGET_EXHAUSTED`** и
  `details: {scope, period, limit, used, currency?}` — тоже **до** постановки в
  очередь (иначе лимит обходился бы одним WS-кадром, минуя HTTP-роут); кадр
  `send_message` при мягком лимите ошибки не даёт — сообщение принимается,
  ход доигрывается, а после финала пишется durable-причина остановки
  `budget_exhausted`.
- Core standalone: тот же WS `/ws/events` и SSE `/api/v2/events`.
- Оба отдают keepalive-комментарий `:keepalive` раз в 30 с.

> Транспорт событий — только WS `/ws/events` и SSE `GET /api/v2/events`.
> Новых каналов не заводить (ADR-008/009/024).

**Гейт модели сообщений и догон (ADR-118 §6/§8).** Подключение к WS `/ws/events` и
SSE `GET /api/v2/events` требует query-параметр **`messageModel=2`** — иначе соединение
**не устанавливается** (fail-closed, а не тихая деградация): WS закрывается кодом
`1008` с причиной `messageModel=2 required`, SSE отвечает `426` `UPGRADE_REQUIRED`
(тело — обычный формат ошибки). Возможности инстанса отдаёт `GET /api/v2/meta`
(§5.4); клиент сверяет `messageModel` до подключения (MCP-подобных флагов нет).

**Истечение cookie-сессии — закрытие каналов (B1).** Долгоживущие каналы
переаутентифицируются: на каждом такте (WS — кадр `ping` клиента раз в 30 с;
SSE — keepalive-такт 30 с) сервер перепроверяет cookie-сессию и её возраст
(`now - iat` против **текущего** TTL `auth.sessionMaxAgeMinutes`). Сессия истекла
→ WS закрывается кодом **`4401`** (`session expired`), SSE-стрим корректно
завершается (закрытие контроллера). `4401` — не «сеть» и не несовместимость
клиента: UI разлогинивает без реконнекта и без SSE-фоллбэка (B2); код `1008`
остаётся гейтом модели сообщений. Bearer-доступ (api-key/service-key) срока
жизни не имеет и по TTL не закрывается.

Догон после разрыва: `GET /api/v2/events?since=<eventSeq>` либо заголовок
`Last-Event-ID` (для WS — `?since=`; в гибриде локальный core передаёт
`messageModel=2` удалённой стороне сам). Номер события **глобальный** —
монотонный в пределах **процесса** инстанса (сквозной по всем сессионным
каналам): клиент передаёт в `since` максимум по всем сессиям, а сервер отдаёт
журнал по всем журналам, поэтому порядок между сессиями точный и события
«хвостовой» сессии не теряются. Журнал — кольцевой буфер по каналам (200 событий
на канал, до 100 каналов, включая проектные): сначала воспроизводится журнал, затем живой
поток; дубли отсекаются по `eventSeq`. SSE-кадр несёт строку `id: <eventSeq>` перед
`data:` — подписчик возвращает её в `Last-Event-ID`. Инстансный канал
(`pipeline.run.*`, `agents.updated`, `mcp.updated`, `skills.updated`, `models.updated`,
`execution.updated`, `credentials.updated`, `memory.updated`, `webhooks.updated`,
`dictionaries.updated`, `packs.updated`, `plugins.updated`, `snippets.updated`,
`events.updated`, `identities.updated`) номера
не получает и в журнал не
попадает: догона у него нет, доставка — только живьём. Эти события безадресные и несут минимальный payload
(`{id?, name?, action, scope?, projectId?, sessionId?}` — без конфигов, секретов
и содержимого ресурса): клиент по сигналу перечитывает свой список обычным
запросом.

**Кому доставляется инстансный канал.** Канал получает **любой**
аутентифицированный клиент (WS и SSE), но не целиком: обычный `USER` видит
только «пользовательские» типы — реестры, которые у него есть в UI
(`agents.updated`, `mcp.updated`, `skills.updated`, `models.updated`,
`execution.updated`), и состояние прогонов пайплайнов (`pipeline.run.started|node_started|node_finished|awaiting_human|finished|failed`,
`pipeline.completed`). Административные инстансные события (аудит, обслуживание
инстанса — будущие `maintenance.*`, реестры расширений `packs.updated`/`plugins.updated` и
сниппеты `snippets.updated`) получают только
`ADMIN`/`LEAD` и service-key (watch-all подписка, ADR-052/ADR-089). Список —
**один источник истины**: `USER_FACING_INSTANCE_EVENTS` в
`packages/backend/src/events/instance-events.ts`; новое инстансное событие по
умолчанию к `USER` **не** попадает (fail-closed — расширение списка отдельной
осознанной правкой). Права на сессии это не меняет: инстансный канал сессий не
содержит, владельческая изоляция остаётся в каналах сессий.

> **Проектный канал (ADR-162).** Проектно-скоуповые события (`project.updated`,
> `project.deleted`, `plan.updated`, `worktree.updated`, `pipeline.updated`, `fs.changed` проекта)
> публикуются один раз в канал проекта `project:<projectId>` (в гибриде — `remote:project:<id>`,
> id удалённых сущностей не смешиваются, ADR-042), а не копией в канал каждой сессии проекта.
> Клиент подписывается на каналы **видимых** ему проектов (тот же резолвер видимости, что у
> списков; пересчёт — при смене доступа, `project.updated { kind:'access' }`), watch-all клиенты
> (`ADMIN`/`LEAD`, service-key) получают их общей подпиской `subscribeAll` без дублей. Догон
> (`?since`/`Last-Event-ID`) идёт и по журналу проектных каналов.

> **Рестарт инстанса.** `eventSeq` — счётчик в памяти процесса: после
> перезапуска инстанса нумерация начинается заново. Клиенты, дедуплицирующие
> по `eventSeq`, обязаны сбрасывать курсор при смене `startedAt` (`GET /health`,
> `GET /api/v2/health`) — иначе кадры с новой нумерацией будут навсегда
> отброшены как дубли и подписчик «глохнет». Дополнительно — страховка по
> первому кадру соединения: `id` меньше прежнего курсора означает откат
> нумерации (например, `/health` недоступен).

> Контракт наблюдения за ходом — только глобальные WS/SSE + события §3.3.
> Сессионного SSE нет (`GET /api/v2/sessions/:id/events` удалён, ADR-118): второй
> поток без гейта `messageModel` и нумерации `id:` давал двойную доставку.

> **Тайминги шага.** `step.finished` несёт аддитивное `timings?: {chunks,
> firstChunkMs?, lastChunkMs?}` — число чанков шага и моменты первого/последнего
> чанка (мс от старта хода). Замер задержки «сервер → UI»: серверный
> `lastChunkMs` сравнивается с моментом прихода `step.finished` в клиенте. Прежние
> `stream.chunk` (`seq`/`t_ms`) и `stream.done` (`chunks`/`first_chunk_ms`/
> `last_chunk_ms`/`content_chars`) удалены (ADR-118, §3.3); локальные ответы
> (`/`-команды, debug, summary) дают `chunks: 1`. Счётчик чанков считает сервер —
> по `part.delta` клиент его не восстанавливает.

### 3.1. Подтверждения разрешений (ADR-106 Ф3)

Запрос подтверждения (`permission.asked`) и ответ на него (`permission.replied`) — по WS `/ws/events`.
Ответ принимает **носитель покрывающего гранта** (владелец сессии, `EDITOR`/`OWNER` проекта,
`ADMIN`/`LEAD`, service-key с подходящей ролью), а **не** «тот, кто видит сессию»: `VIEWER` (право
чтения) подтвердить мутирующий тул не может.

**Событие `permission.asked`** (запрос подтверждения) — дополнительные поля:

| Поле | Тип | Назначение |
|---|---|---|
| `principal` | `{kind, id, roles}` | принципал хода, которому адресован запрос (ADR-106 Ф0) |
| `turn_id` | string | ход (`streamId`), которому принадлежит запрос |
| `digest` | string | отпечаток привязки «ход + действие + цель» (sha256) |
| `save` | `string[]` | командные паттерны сессионного shell-гранта (legacy-форма; что разрешит «Разрешить в сессии», `once:false`); аддитивно, только для `execute_shell`. **В текущей версии сервер командные паттерны не выдаёт — для `execute_shell` поле всегда `[]`**: грант «Разрешить в сессии» выдаётся каталогом (`saveDirectories` → `permission.rules.external_directory` как `<dir>/*`). `[]` — грант паттернами **не предлагается** (карточка показывает «Только один раз», если каталогов тоже нет); поле оставлено в контракте для совместимости; поля нет у старого сервера — поведение прежнее |
| `commands` | `string[]` | точные исполняемые сегменты команды `execute_shell` (например `['cd /x', 'grep -l "н" *.js', 'head -20']`); аддитивно — полоса подтверждения показывает их всегда (`data-testid="permission-commands"`), чтобы человек видел, что именно выполнится |
| `saveDirectories` | `string[]` | каталоги, которые разрешит «Разрешить в сессии»: пишутся в `permission.rules.external_directory` как `<dir>/*`; аддитивно. **Командные паттерны не выдаются ни для одного вида ask'а** (см. `save`): для `askKind: 'dynamic'` и `askKind: 'external'` грант идёт каталогом виновника (`external` — каталоги из `askPaths`); `protected`/`mutation`/`cwd` — ни паттернов, ни каталогов (грант в сессии невозможен). Правило `execute_shell: 'allow'` строкой по-прежнему означает «все команды» — его задают конфигом или вручную, грантом оно не выдаётся. ⚠️ Поле в **camelCase** (историческое исключение из snake_case payload события) |
| `trigger` | `{messageId?, params?, matchedRule?, askKind?}` | структурная причина ask'а («виновник»): id security-сообщения (`ask-protected-path`, `ask-external-directory`), параметры подстановки (`path`/`command`/`code`), сработавшее правило и вид ask'а (`dynamic`/`protected`/`mutation`/`cwd`/`external`); аддитивно — старый клиент поле просто игнорирует, новый может показать, **что** вызвало вопрос, и подсветить это место в аргументах вызова. `external` — реальный доступ вне периметра (`workingDir` + `project.workspace`), решение принимает `permission.rules.external_directory`, `params.path` — первый внешний путь |

**Клиентское сообщение `permission_reply`**:

```json
{ "type": "permission_reply", "session_id": "<sid>", "approval_id": "<aid>",
  "action": "allow" | "deny", "once": true | false,
  "turn_id": "<turn>", "digest": "<digest>" }
```

- `action` — решение (`allow`/`deny`); старый формат `{approved: boolean}` поддерживается;
- `turn_id`/`digest` — необязательные: при расхождении с привязкой ответ отклоняется
  (`turn_mismatch`/`digest_mismatch`);
- клиенту доверять нельзя: принципал отвечающего берётся из **аутентификации** WS-соединения.

**Событие `permission.replied`** — при принятом ответе: `approved`, `action`, `principal`, `turn_id`,
`digest` (привязка — из серверного реестра). При **отказе** — `approved: false`, `action: 'deny'` и
поле `reason`:

| `reason` | Причина отказа |
|---|---|
| `no_grant` | ответ не носителя покрывающего гранта (в т.ч. `VIEWER` на мутации) |
| `already_consumed` | повторный ответ на тот же `approval_id` (подтверждение одноразово) |
| `turn_mismatch` | ответ с чужим `turn_id` (другой ход) |
| `digest_mismatch` | ответ с чужим `digest` (подмена привязки) |
| `unknown_approval` | неизвестный `approval_id` |

Параллельно клиенту уходит кадр ошибки:

```json
{ "type": "error", "session_id": "<sid>",
  "data": { "error": "<текст>", "code": "APPROVAL_DENIED" }, "timestamp": "<ISO>" }
```

Реестр подтверждений живёт только в **enforced-режиме** Authority-слоя (`authority.enabled` без
`authority.shadow`); в shadow/выключенном режиме ответ принимается по-старому (по видимости сессии) —
см. [ADR-106](./arch_decisions/adr-106-authority-layer.md).

### 3.2. Фоновые прогоны и вопросы пользователю

События фоновой работы и «вопрос пользователю» публикуются в **канале
сессии-владельца** (`EventBus.publish(sessionId, …)`, ADR-009) — новых
транспортных каналов не заводим (ADR-024).

| Событие | Когда | Поля `data` |
|---|---|---|
| `user_question.asked` | агент задал вопрос и ждёт ответа | `question_id`, `session_id`, `questions[]`, `created_at`, `expires_at?` (только при заданном сроке — по нему UI рисует обратный отсчёт), `turn_id?`, `tool_call_id?`, `agent_role?` |
| `user_question.answered` | пользователь ответил | `question_id`, `session_id`, `answers[][]` |
| `user_question.cancelled` | вопрос отменён (таймаут, «Стоп», ручная отмена) | `question_id`, `session_id`, `reason` |
| `process.started` | запущена фоновая шелл-команда (`kind:'process'`) | `process_id`, `session_id`, `command`, `cwd`, `pid?`, `background_run_id`, `log_path` |
| `process.exited` | фоновый процесс завершён | `process_id`, `session_id`, `state` (`completed`/`failed`/`cancelled`/`orphaned`), `exit_code?`, `signal?`, `background_run_id` |
| `process.stopped` | запрошена остановка фонового процесса (один раз на прогон) | `process_id`, `session_id`, `background_run_id`, `reason` |
| `child.completed` / `child.failed` / `child.cancelled` | фоновый саб-агент завершился (успех/ошибка/отмена; `kind:'subagent'`) | `child_session_id`, `parent_session_id`, `state`, `background_run_id`, `description` |
| `process.detached` | идущий блокирующий прогон переведён в фон (`POST /sessions/:id/background`, ADR-111 §detach); `process.started` при этом **не** публикуется — прогон уже шёл | `session_id`, `kind` (`subagent`/`process`), `id`, `child_session_id?`, `background_run_id?`, `title?` |
| `background.auto_detached` | блокирующие прогоны сессии автоматически переведены в фон при **вмешательстве** пользователя в занятую сессию (`POST /sessions/:id/prompt`: `steer`, `interrupt`; ADR-111 §detach, ADR-145); `mode=queue` прогоны не переводит; публикуется **только** при непустом итоге | `session_id`, `detached: [{id, kind, title?}]`, `failed?: [{id, kind, code}]` |

Префикс `user_question.*` — намеренно **не** `question.*`: `question.asked` уже
занят смыслом «очередь зависла». Событие `process.stopped` публикуется ядром
при успешном запросе остановки прогона (`POST /api/v2/processes/:id/stop`,
`reason` — причина остановки); терминальный статус прогона приходит позже —
событием `process.exited` (у остановленного процесса `state: 'cancelled'`).

В событиях `process.*` поле `process_id` — id процесса у порта исполнения (`proc_…`), а
`background_run_id` — адрес записи реестра (`bgr_…`, его принимают тулы `process_logs`/
`process_stop`/`process_delete`).

**Авто-detach при вмешательстве пользователя.** Если пользователь вмешивается в
занятую сессию (`POST /api/v2/sessions/:id/prompt`), блокирующие прогоны сессии
переводятся в фон — иначе вмешательство дошло бы до модели только после
завершения команды/саб-агента. `mode=steer`/`interrupt` — **до** обработки
(включая `interrupt` без текста); текст не требуется (`@user`-only тоже
вмешательство). `mode=queue` прогоны **не** переводит: сообщение просто ждёт
завершения хода (`429 QUEUE_FULL` — тоже без перевода); `@user`-only
сообщение без агентской части в `queue` перевод не делает.
`background.enabled=false` перевод не делает. Причина перевода
(`user`/`message`) попадает в текст результата: ручной перевод —
`background.detached.process`/`background.detached.subagent` («по запросу
пользователя»), авто-detach — `background.detached.process_message`/
`background.detached.subagent_message` («из-за нового сообщения пользователя;
сообщение будет обработано следом»). Событие `background.auto_detached`
публикуется в канал сессии, только
когда хоть один прогон действительно переведён (пустой снимок UI не будит); оно
же — сигнал тоста «работа продолжается в фоне». Мастер-выключатель — живое
значение `background.enabled`: при `false` авто-detach не выполняется. Ошибка
перевода вмешательство **не ломает**: сообщение принимается, причина уходит в
лог, частичные отказы видны в `failed[]`. Порядок для `interrupt`: detach →
`steerInbox` → прерывание генерации.

### 3.3. Поток хода v2 — ход как последовательность шагов (ADR-118)

> Полная спецификация цикла обработки сообщений (диаграмма, backend/UI-декомпозиция, сценарии, карта файлов) — [MESSAGE_FLOW.md](./MESSAGE_FLOW.md). Здесь — только контракт событий.

Ход (`Turn`) — от реплики пользователя до терминального статуса; шаг (`Step`) — **один
вызов LLM = одно assistant-сообщение**; часть (`Part`) — фрагмент сообщения
(`text`/`reasoning`/`tool`, ADR-115). Новых транспортных каналов нет: события идут в
канал сессии (и адресно — по `recipient`), наблюдение — WS/SSE (§3).

| Событие | Кому | Поля `data` |
|---|---|---|
| `message.accepted` | **адресно** (`recipient` = `userId` отправителя) | `messageId`, `mode` (`queue`\|`steer`\|`interrupt`), `position` (позиция в очереди; `null` — вмешательство очередь не занимает) |
| `message.enqueued` | **адресно** (`recipient` = отправитель сообщения; отправителя нет — владелец сессии, `owner_id ?? user_id`; владельца нет — событие **не публикуется**) | `messageId`, `delivery` (`queue`\|`steer`), `position` (позиция в очереди; `null` — вмешательство очередь не занимает), `message` — **снимок** сообщения: `id`, `role`, `author?`, `content`, `parts?`, `metadata?`, `created_at`; `ord` **нет** (сообщение ещё не записано в историю). Снимок **уже обфусцирован** (ADR-036) — реальных секретов в нём нет |
| `queue.state` | канал сессии | `pendingCount`, `steerCount` — **только счётчики**: ни текста, ни автора; `items?` — элементы очереди с состоянием (`{id, streamId?, status: 'queued'\|'starting'}`), **без текста и автора**. `id` — идентификатор **элемента очереди** (`Message.id`, тот же смысл, что у `pending_messages[].id` и `queue.returned.ids`): по нему клиент находит строку панели очереди. `streamId` (аддитивно) — идентификатор потока (`metadata.stream_id`); у обрабатываемого сообщения он совпадает с `current_stream.stream_id`. Строку панели, взятую в работу, снимает **событие** `stream.start` по адресу: сначала `messageId` (аддитивное поле payload — `Message.id` элемента), затем `streamId` — сверка состава составом панели занимается только как уточнение. Два идентификатора разведены намеренно: у служебных сообщений (отчёт фонового саб-агента) `id` и `stream_id` **разные**, и в прежнем виде (`id` = `stream_id`) клиент не находил строку панели — выполняемое сообщение висело «В очереди» весь ход. **Синтетический элемент:** если живой стрим есть, а сообщения в очереди уже нет (взято в работу, восстановлено после рестарта), добавляется элемент `starting` с `id == streamId` (значение `stream_id`) — строки панели для него **нет**, принимать его за строку нельзя (панель адресуется только `pending_messages[].id`). **Совместимость:** `items` аддитивно — поля нет, статусы строк не меняются; состав панели в любом случае уточняется DTO (`GET /sessions/:id` → `pending_messages[].queue_status`) |
| `queue.returned` | канал сессии | `count` — сколько сообщений реально вернулось, `ids` — идентификаторы **элементов очереди** (`Message.id` в `pendingMessages`, не id сообщений истории), `mode` (`all`\|`id`) — `POST /queue/:sessionId/return`: сообщения извлечены из очереди и вернулись в поле ввода. **Текста и вложений нет** — текст едет вызывающему в HTTP-ответе, другие клиенты правят панель по `queue.state` и убирают user-копии из ленты по `message.deleted` |
| `queue.cleared` | канал сессии | `count` — `POST /queue/:sessionId/clear`: очередь очищена (`0` — была пуста). Ни текста, ни id: очистка — не адресная операция |
| `queue.steered` | канал сессии | `id` — `POST /queue/:sessionId/steer`: сообщение перенесено «в разрыв» активного хода (снято из `pendingMessages`, положено в `steerInbox`, ADR-104). Текста нет: снимок сообщения уже ушёл адресным `message.enqueued` |
| `message.delivered` | канал сессии | `messageId`, `ord` (монотонный порядок записи), `role`, `author?`, `principal?` (ADR-106), `turnId?` (ход сообщения — **аддитивно**; есть там, где сервер знает ход в момент материализации: вмешательство на границе шага. Для реплики, с которой ход только начинается, ход выдаёт оркестратор позже — клиент берёт его из `turn.started`) |
| `message.deleted` | канал сессии | `message_id` — сообщение удалено из истории (`DELETE /messages/:sessionId/:messageId`, batch `action:'delete'`, возврат из очереди `POST /queue/:sessionId/return`); одно событие на реально удалённое сообщение |
| `message.updated` | канал сессии | `message_id`, `pinned?`, `disabled?` — pin/toggle/batch/retry (у retry отключаются сообщения от точки повтора); патч по `id`, live-части не трогаются |
| `message.mentioned` | канал сессии | `message_id`, `user_ids`, `session_id` — сообщение адресовано пользователю (`@user`), уведомление и бейдж; **не** создаёт ход (ADR-126 §2); self-mention из `user_ids` исключён |
| `session.messages.cleared` | канал сессии | `session_id` — `POST /sessions/:id/clear`: история очищена (кроме закреплённых), очередь сброшена (`queue.state {0,0}` следом); клиент перечитывает снимок |
| `session.messages.merged` | канал сессии | `messages` (добавленные сообщения; может отсутствовать) — `POST /sessions/:id/messages/merge` |
| `plan.updated` | **канал проекта** `project:<id>` (ADR-162) | `project_id`, `version` — план проекта изменён (тул `plan_write` или HTTP-операция плана); клиент перечитывает **деталь** проекта |
| `todos.updated` | канал сессии | `todos` — актуальный список задач сессии (`TodoItem[]`: `id`/`content`/`status`/`priority`/`planItemId?`), `session_id` — сессия-владелец списка; публикуется после каждой мутации ToDo (тул `todo_*` или HTTP-операция `/sessions/:id/todos*`); клиент перечитывает список (у саб-агента список принадлежит **его** сессии) |
| `project.updated` / `project.deleted` | **канал проекта** `project:<id>` (ADR-162) | `project_id` — `PUT`/`DELETE /projects/:id` (удаление — до удаления, пока канал ещё адресуем); `project.updated` также несёт `kind` (`updated`\|`access`\|`log`\|`invariants`\|`archive`\|`unarchive`) — изменились проект, состояние доступа, журнал, инварианты, архивация проекта |
| `turn.started` | канал сессии | `turnId`, `messageId` (реплика, начавшая ход); аддитивно `agentRole?`, `provider?`, `model?` — шапка ответа не ждёт `stream.start` (он приходит только на первой попытке, а повтор открывает новый ход) |
| `turn.finished` | канал сессии | `turnId`, `status` (`completed`\|`cancelled`\|`error`\|`stopped`) |
| `step.started` | канал сессии | `turnId`, `stepIndex` (0-based), `messageId` — assistant-сообщение шага создаётся здесь |
| `step.finished` | канал сессии | `turnId`, `stepIndex`, `messageId`, `status` (`streaming`\|`completed`\|`cancelled`\|`error`), `usage?`, `provider?`, `model?`, `costUsd?`/`costCurrency?`, `agentRole?`, `attachments?` (`{sha256, mime, size, name?}[]`, ADR-115), `debugInfo?` (ADR-070), `timings?`, `discard?` (`true` — содержимое шага в историю **не** попало: служебный шаг сжатия провалился/отменён и записи у него нет; аддитивно, ADR-119) |
| `step.tools.started` | канал сессии | `turnId`, `stepIndex`, `messageId`, `callIds` (`string[]` — `callId` исполняемых вызовов, порядок — как у модели) — **аддитивно**: шаг `step.finished`, но идут инструменты |
| `step.tools.finished` | канал сессии | `turnId`, `stepIndex`, `messageId`, `callIds` — исполнение инструментов шага завершено, результаты записаны в `metadata.tool_results` сообщения шага |
| `part.delta` | канал сессии | `messageId`, `partId`, `field` (`text`\|`raw`), `delta` — **upsert** по `{messageId, partId}` |
| `part.updated` | канал сессии | `messageId`, `partId`, `part` — **upsert** по `{messageId, partId}` |
| `stream.error` | канал сессии | `stream_id`, `error`, `error_type`, `retry_count`, `can_retry`, а также **аддитивно** `message_id` (id user-реплики, чей ход упал) и `turn_id?` (id хода из `current_stream.turn_id`, снятый до очистки стрима) — адресация плашки ошибки к реплике/ходу |

**Сжатие контекста (ADR-119).** События сжатия — в канале сессии; новых каналов нет.

| Событие | Поля `data` |
|---|---|
| `context.summarization_pending` | `reason` (`messages`\|`tokens`), `mode` (`summarization`\|`compaction`), `current_tokens?`, `threshold?`, `user_count?` — триггер сработал, сжатие ждёт следующего хода |
| `context.summarization_applied` | `reason` (`auto`\|`manual`\|`overflow`), `mode` (`summarization`\|`compaction`), `covered_indices` (`number[]` — покрытые позиции), `keep_from` (`id` первого живого сообщения \| `null`), `usage?` (расход вызова сжатия), `context_tokens?` (оценка занятости контекста **после** сжатия — тот же счётчик, что триггер авто-сжатия), `context_limit?` (окно модели), `insufficient?` (`true` — сжатие применилось, но порог триггера **не снят**: контекст по-прежнему переполнен; сжатие сессии уходит в cooldown на 10 минут), `phase?` (`'mid_turn'` — сжатие на границе шага, внутри хода (ADR-128); поле отсутствует — сжатие в конце хода / по overflow / вручную). Публикуется и в обычном пути, и при overflow; клиент снимает ожидание и перечитывает историю (последней страницей). ⚠️ `usage` — **расход вызова сжатия** (весь транскрипт на входе), а не занятость окна: за занятость отвечает `context_tokens` |
| `context.summarization_failed` | `reason` (`validation` — ответ модели не прошёл шаблон; `output_limit` — ответ остался обрезанным лимитом вывода (`finish_reason` `length`/`max_tokens`) **даже после** shorten-повтора, то есть бюджет `max_tokens` вызова сжатия исчерпан; `no_coverage` — сжимать было нечего; `overflow` — сжатие не сняло переполнение окна; `error` — прочая ошибка), `message` (локализованный текст ошибки), `mode` (`summarization`\|`compaction`), `phase?` (`'mid_turn'` — сжатие на границе шага; `'overflow'` — при переполнении окна; поле отсутствует — сжатие в конце хода / по запросу). Провал сжатия **виден пользователю**: клиент снимает плашку ожидания и показывает предупреждение с текстом `message` (ADR-128); для `reason: 'output_limit'` — отдельная подсказка с действием («упёрлось в лимит вывода — попробуйте ещё раз или уменьшите хвост контекста»), а не общий текст провала (причина преодолимая, технический текст ядра пользователю ничего не объясняет) |
| `context.sliding_window_applied` | `reason`/`trigger_type`, `disabled_indices` (`number[]`) — режим `sliding_window` отключил старые сообщения (без резюме) |

Правила:

- **`step.finished` ≠ «шаг целиком завершён».** `step.finished` — «вызов LLM завершён»: ответ
  получен и сообщение шага закрыто. Если у шага есть вызовы инструментов, следом публикуются
  аддитивные `step.tools.started` (перед исполнением) и `step.tools.finished` (после записи
  `metadata.tool_results`) — ровно по одному разу на шаг с непустым набором вызовов, на всех
  терминальных путях (обычное завершение, отмена, `deny`-цикл, шаг-лимит). Шаг без вызовов
  этих событий не даёт. Клиенты, не понимающие `step.tools.*`, ничего не теряют: это
  уточняющая пара к `step.finished`, а не замена. `turn.finished` приходит после
  `step.tools.finished`.
- **`step.finished` с `discard: true` — шага в истории нет.** Аддитивное поле означает «содержимое
  шага в историю **не** попало»: так закрывается служебный шаг сжатия (ADR-119) на провале —
  обрезка ответа лимитом вывода, невалидное резюме, ошибка стрима, отмена. Записи сообщения у
  такого шага нет и не будет, ни снимок истории, ни `mergeHistory` его не уберут, поэтому
  `discard` — единственный признак для клиента: UI удаляет живой сегмент шага вместе с его
  частями и **не** применяет к нему ни статус, ни `usage`, ни `mergeHistory`. Ход закрывается
  обычным путём (`turn.finished`/`stream.error`). У шага агента поле отсутствует; не знающий
  поля клиент просто оставляет сегмент как прежде — аддитивность
  ([ADR-128](./arch_decisions/adr-128-step-boundary-compaction.md), детали цикла —
  [MESSAGE_FLOW.md](./MESSAGE_FLOW.md) §8.36).
- **`session.updated` — всегда сводка, без истории.** Payload события — DTO сессии
  (`serializeSession`) **без** ключа `messages` (история в событие не попадает никогда; сервер
  сериализует его с `includeMessages: false`, см. `SUMMARY_SERIALIZE_OPTS`). То же — для
  `session.created` на путях материализации/импорта (перенос проекта, `POST /sessions/import`)
  и для `child.session.updated` саб-агента. Причина: событие уходит **всем** клиентам сессии
  и публикуется на каждую точечную правку — документ с историей делал его размер линейным по
  длине истории (на сессии в тысячи сообщений — секунды работы обработчика и десятки мегабайт
  в канал). В payload есть всё для состояния клиента: `id`, `name`/`settings`, `activity`,
  `pending_messages`/`pending_count`, `current_stream`, счётчики, `status`; саму историю клиент
  читает своим запросом `GET /api/v2/sessions/:id/messages` (постранично) и наращивает
  событиями `message.added`/`message.updated`/`message.deleted`. Правило проверяется статически
  (перепись публикаций `session.updated` в core/backend) и на живых путях (`PATCH /sessions/:id`,
  материализация контекста в `POST /:id/prompt`, уведомление родителя, перенос сессии, resume
  саб-агента).
- **`pending_messages[].queue_status` — состояние элемента очереди.** Аддитивное поле DTO
  сессии (`GET /sessions`, `GET /sessions/:id`, `session.updated`): `starting` — сообщение взято
  в работу текущим ходом (его `metadata.stream_id` совпадает с `current_stream.stream_id`),
  `queued` — ждёт следующего хода. Поле есть **только** у очереди (у `messages` его нет).
  Клиент показывает строки панели очереди по нему, а не по позиции в массиве: in-flight
  сообщения может не быть в `pending_messages` (восстановлено после рестарта) или оно может
  стоять не первым (перестановка очереди) — позиционный срез терял реальную строку.
  `POST /queue/:sessionId/reorder` сверяет присланный список с **полным** `pendingMessages`,
  поэтому элемент `starting` идёт первым.
- **Один объект сообщения.** `step.started` создаёт assistant-сообщение шага; текст идёт
  `part.delta`, «финал» — смена `status` на `step.finished`, а не замена объекта.
  Черновик персистится инкрементально со статусом `streaming` — перезагрузка страницы
  во время хода показывает текущий ход.
- **Детерминированные `partId`:** `msg:text:<ordinal>`, `msg:reasoning:<ordinal>`,
  `<callId>` у вызова инструмента. Части — upsert, повторная доставка не задваивает текст.
- **Семантика вызовов (`tool_call.started`/`tool_call.result`, ADR-118, аддендум 2026-11-20).**
  `started` публикуется в момент **фактического старта** вызова (обёртка исполнения; для
  `ask`-вызовов — только после подтверждения), `result` — как только готов исход **этого** вызова,
  не дожидаясь остальных вызовов батча. Поэтому порядок событий **не совпадает** с порядком записи
  в историю: `assistant`-сообщение с `tool_calls`, `role: 'tool'`-записи и `metadata.tool_results`
  пишутся в порядке вызовов модели. Неисполняемые вызовы (`short-circuit`/`deny`/отказ в
  подтверждении) получают событийную пару в фазе фиксации — «старт» фиктивный, но без пары клиент
  оставил бы карточку без результата. До `started` карточка вызова — `queued` (в шаге есть, старт не
  пришёл): спиннер и длительность не рисуются, подробности — [MESSAGE_FLOW.md](./MESSAGE_FLOW.md) §8.2.
- **События синхронизации мутаций.** Любая мутация, видимая другому клиенту, публикует событие:
  `message.deleted`/`message.updated` (сообщения), `session.messages.cleared`/`session.messages.merged`
  (история), `project.updated`/`project.deleted`/`plan.updated`/`fs.changed` проекта
  (`fs.changed` workspace, в т.ч. HTTP-FS с `source: 'http'`; у session-scoped HTTP-мутации —
  с опциональным `session_id` в payload, §5.12), `pipeline.updated` (авторство
  пайплайна) — **проектно-скоуповые события публикуются один раз в канал проекта
  `project:<id>`** (ADR-162; у сессии без проекта `fs.changed` идёт в канал сессии с
  `project_id: null`), а также
  инстансные `agents.updated`, `mcp.updated`, `skills.updated`, `models.updated` (реестры
  инстанса; уровневые операции несут `scope`/`projectId`/`sessionId`), `execution.updated` (каталог профилей
  исполнения и пулы: `action` + `profileId`/`poolName`), `credentials.updated` (слой внешних
  доступов, ADR-105: `action` + `credentialId`/`provider`; токенов в payload нет — админский
  тип, к `USER` не доставляется) и `memory.updated` (память инстанса, ADR-107/ADR-160: `scope`
  `facts`/`indexes` + `action` + `id` записи + `provider` — имя провайдера памяти, чьи данные изменились;
  `audience`/`scope` в payload не уходят; ни текста фактов, ни эмбеддингов, ни корпуса
  индекса в payload нет — админский тип, к `USER` не доставляется). Плюс инстансные
  `webhooks.updated` (реестр подписок на исходящие события, ADR-052 этап II: `action` +
  `subscriptionId?`; signing-секрета и целевого URL в payload нет — админский тип, к `USER`
  не доставляется) и `dictionaries.updated` (словари классификации, ADR-034/ADR-035: `action`
  `save`/`reset` + `category`/`lang`; содержимого словаря в payload нет — тип не доставляется
  к `USER`, write-путь под write-guard). Плюс реестры слоя расширений — `packs.updated`
  (установки пакетов, ADR-086 §5: `action` `install`/`approve`/`uninstall` + `packName?`;
  манифеста и файлов пакета в payload нет; `install` публикуется и для карантина
  `pending_approval` — запись реестра уже создана) и `plugins.updated` (плагины, ADR-090:
  `action` `install`/`update`/`approve`/`enable`/`disable`/`rollback`/`uninstall`/`policy`/**`settings`**
  + `pluginName?`; `settings` — ADR-160: запись настроек через `PUT /plugins/:name/settings`;
  только фактическая мутация — `202 approval_required`, `unchanged` и
  `removed: false` молчат, `POST /plugins/token` не публикует вовсе; токенов, ключей, значений настроек и URL
  источников в payload нет) — а также `snippets.updated` (реестр `#`-сниппетов, ADR-126 §4:
  `action` `create`/`update`/`delete` + `snippetId?` — каноническое **имя** записи; тела
  сниппета, описания и алиасов в payload нет). `packs.updated` и `plugins.updated` — админские
  типы (в `USER_FACING_INSTANCE_EVENTS` их нет, к `USER` не доставляются), `snippets.updated` —
  пользовательский (в списке есть: реестр `#`-сниппетов есть у каждого, а текст записи в событие
  не попадает — `packages/backend/src/events/instance-events.ts`). Плюс инстансные
  `events.updated` (реестр приёма внешних событий, ADR-089: `action`
  `binding.create`/`binding.update`/`binding.delete`/`key.create`/`key.update`/
  `key.revoke`/`key.delete`/`route.create`/`route.update`/`route.delete` +
  `bindingId?`/`routeId?`; секрета ключа (`synth_evt_…`), его хеша и id ключа в
  payload нет — админский тип, к `USER` не доставляется; `POST /api/v2/events` —
  ingress, события не даёт) и `identities.updated` (идентичности пользователя,
  ADR-089: `action` `claim`/`delete`, **больше ничего** — `provider`/`externalId`
  и claim-код в payload не попадают; тип **доставляется** к `USER` (`identities.updated` есть в
  `USER_FACING_INSTANCE_EVENTS`): payload пуст по построению, а клиент перечитывает **свой**
  список `GET /api/v2/me/identities`). Клиенты
  обязаны их
  обрабатывать — иначе лента и списки «залипают» после действий другого клиента или агента:
  именно так выглядела дыра «агент создал запись тулом из чата, а панель показывает старый
  состав до перезагрузки страницы». Механический гейт — `packages/core/src/events/publish-census.test.ts`
  и `packages/ui/src/stores/event-invalidation-census.test.ts` (новый write-путь без публикации
  или кэш-стор без инвалидации роняют тест).
- **Порядок.** `ord` — монотонный счётчик сессии, выдаётся при материализации записи в
  историю и **не перенумеровывается**; `seq`/индекс остаются позиционными. Клиент
  сортирует ленту по `ord`, а не по порядку прихода.
- **Адресация.** `message.accepted` и `message.enqueued` — адресные события
  (`recipient = userId`). У `message.enqueued` адресат — отправитель сообщения, а
  если его нет (уведомление о завершении фоновой работы) — **владелец сессии**
  (`owner_id ?? user_id`; в standalone это `local`). Владельца определить не
  удалось — событие **не публикуется** (fail-closed): снимок содержит текст, и
  утечка в общий канал сессии недопустима — сообщение всё равно появится по
  `message.delivered` при материализации. В standalone/гибрид-клиенте локальный
  пользователь один, поэтому подтверждение видно всем локальным клиентам —
  известное ограничение; разделение по пользователям работает на
  managed-backend'е.
- **Содержимое — только в адресном событии.** `queue.state` и `message.delivered`
  текста не несут (устранение утечки `message.queued` в общий канал сессии).
  Снимок сообщения едет только в **адресном** `message.enqueued`: его получатель —
  отправитель (иначе владелец сессии), а не весь канал сессии; в канале сессии
  текста очереди по-прежнему нет. Клиент, не понимающий `message.enqueued`,
  работает как прежде: сообщение появится по `message.delivered` (материализация
  в истории).
- **Что показывает клиент по `delivery`.** `delivery: 'queue'` — сообщение ждёт
  следующего хода и **в ленте не показывается**: оно живёт только в панели
  очереди (`QueuePanel`; в UI отправка «в разрыв» — кнопка «Вклинить» этой
  панели, `POST /queue/:sessionId/steer`). `delivery: 'steer'` — сообщение
  **вклинивается в текущий ход**, поэтому клиент показывает его в ленте сразу,
  до материализации (обычной репликой, без особых пометок), а `message.delivered`
  затем примиряет запись по `id`. Досева очереди в ленту из `pending_messages`
  нет.
- `queue.state` публикуется при постановке/снятии сообщений и на границах хода —
  текст и автор в канал сессии не уходят (устранение прежней утечки `message.queued`).
  Состояния элементов (`items`: `queued`/`starting`) — тоже без текста и автора:
  элемент взят в работу (`starting`) — это переход очереди при старте хода.
- **Мутации очереди — отдельные события (аддендум ADR-118 2026-12-02).** `queue.state` остаётся
  **счётчиком**: он говорит «стало меньше», но не **что именно** произошло. Факт мутации несут
  `queue.returned` (вернулись в поле ввода — `{count, ids, mode}`), `queue.cleared` (очередь
  очищена — `{count}`) и `queue.steered` (перенесено «в разрыв» — `{id}`); все три — в **канал
  сессии** и **без текста сообщений** (очередь — пользовательский ввод, а не данные для вещания).
  События аддитивны прежнему `queue.state`: клиент, не знающий их, работает по счётчикам.

**Удалённые события (ADR-118 §4, без dual-emit).** Ядро их больше не публикует:

| Удалено | Замена |
|---|---|
| `stream.chunk` | `part.delta` (upsert по `{messageId, partId}`) |
| `stream.usage` | `step.finished` (`usage`, `provider`, `model`, `costUsd`/`costCurrency`) |
| `stream.done` | `step.finished` + `turn.finished`; вложения ответа — `step.finished.attachments` |
| `stream.interrupted` | `step.finished` со статусом `cancelled` (ход продолжается) |
| `message.injected` | `message.delivered` (материализация в истории) + `message.accepted` |
| `message.queued` | `message.accepted` + `queue.state` |

**Не меняются:** `stream.start` (начало хода: `stream_id`, `agent_role`, `provider`,
`model`; аддитивно `messageId` — `Message.id` элемента очереди, взятого в работу: у служебных
сообщений он ≠ `stream_id`, и по нему клиент снимает строку панели очереди), `stream.cancelled` (отмена «Стопом», ADR-005), `stream.error`, `stream.retry`,
`stream.ended` (дочерние сессии), `queue.stalled`, `steer.dropped`, `permission.*`,
`question.*`/`user_question.*`, `tool_call.*`, `child.*`.

> ⚠️ **`message.added` пока публикуется** — финальное assistant-сообщение (усечённый до
> 500 символов текст), сообщения вставок вложений тулов и сообщения дочерних сессий.
> Клиенты читают его как совместимость; удаление по ADR-118 §4 — **остаток** (см.
> «Статус в коде» ADR-118). Новая реализация должна опираться на `message.delivered` +
> `step.finished`/`part.updated`.

> **Совместимость клиента.** UI принимает кадры прежнего протокола (`stream.chunk`,
> `stream.usage`, `stream.done`, `stream.cancelled`, `stream.interrupted`) как
> совместимость со старым ядром (гибрид с другой версией) — сервер их не эмитит.

---

## 4. LLM Proxy

`POST /api/v2/llm/chat/completions` (backend, `requireAuth`) — единственная
точка проксирования LLM в managed-хабе (OpenAI-совместимый формат). Любой
LLM-вызов идёт через `GatewayProvider` (guard, обфускация, rate limit, аудит,
ADR-036); напрямую провайдера не дёргать.

Для service-key (ADR-052) требуется scope `llm:chat` (проектная проекция роут не
ограничивает — у прокси нет проектного измерения); проектных гейтов нет.

Тело (подмножество OpenAI): `model`, `messages[]`, `temperature`, `max_tokens`,
`top_p`, `stream`, `tools[]`, `tool_choice`, `session_id`, `provider`. `tool_choice`
(`auto`|`none`|`required`) уходит провайдеру только вместе с `tools[]` — финальный
шаг-отчёт по лимиту шагов идёт им (`none`) при сохранённых инструментах в запросе;
без поля поведение прежнее. Ответ — `chat.completion`
(или SSE-чанки `chat.completion.chunk` при `stream:true`, финал `data: [DONE]`).
Ошибки: `404 MODEL_NOT_FOUND`, `400 MODEL_DISABLED|MODEL_MISMATCH`, `502 PROVIDER_NOT_FOUND|PROVIDER_CONFIG_ERROR|PROVIDER_ERROR`, `429 RATE_LIMITED`, `400 CONTEXT_LENGTH_EXCEEDED`.

---

## 5. Эндпоинты по группам

RBAC-колонка: `—` — без auth, `auth` — любой аутентифицированный,
`ADMIN` — только роль ADMIN, `ADMIN/AUDITOR` — одна из ролей.
В core колонка `ADMIN` вырождается в `auth` (ролевых проверок нет).

> **Пагинация списков — единый контракт (решение владельца, 2026-11-03; ломающее изменение).**
> Списки, которые раньше отдавались **массивом**, теперь отдаются **страницей** — объектом
> `{<items>, total, offset, limit, next_offset}`:
>
> | Эндпоинт | Было | Стало |
> |---|---|---|
> | `GET /api/v2/sessions` | массив сессий | `{sessions, total, offset, limit, next_offset}` |
> | `GET /api/v2/sessions/:id/messages` | `{messages, session_id}` | `{messages, session_id, has_more, next_before}` |
> | `GET /api/v2/projects` | массив проектов | `{projects, total, offset, limit, next_offset}` |
> | `GET /api/v2/projects/:id/log` | журнал внутри DTO проекта (`project.log`) | `{entries, total, offset, limit, next_offset}` |
> | `GET /api/v2/projects/:id/pipelines` | `{pipelines}` | `{pipelines, total, offset, limit, next_offset}` |
> | `GET /api/v2/projects/:id/pipelines/:pid/runs` | `{runs}` | `{runs, total, offset, limit, next_offset}` |
> | `GET /api/v2/processes` | `{runs}` | `{runs, total, offset, limit, next_offset}` (`include=blocking` добавляет `blocking`) |
> | `GET /api/v2/pipelines/instances` | `{instances}` | `{instances, offset, limit, next_offset}` |
> | `GET /api/v2/models` | `{groups:[…]}` | `{models, total, offset, limit, next_offset}` |
>
> Общие правила: `limit` — **целое** (нечисловое/дробное/отрицательное → `400 VALIDATION_ERROR`;
> значение выше потолка **обрезается** до потолка — мягкая граница), `offset` — смещение от начала
> выборки (с 0), `next_offset` — курсор следующей страницы (`offset + page.length`), `null` — страница
> последняя. Пустая страница (смещение за концом) тоже даёт `next_offset: null` — иначе курсор не
> двигался бы. Списки **сводок**: тяжёлые поля (`messages` у сессии, `log`/`plan` у проекта, `draft` у
> пайплайна) в списке не отдаются — они в детали. `total` не отдаётся там, где порт отдаёт ограниченную
> выборку (экземпляры пайплайнов — как было): прогоны пайплайна теперь **с** `total` — это число
> прогонов, доступных порту (потолок выборки порта — 1000 записей, не точный счёт из БД), курсор
> следующей страницы — `next_offset`. У `GET /api/v2/processes` `total` — число **видимых**
> записей (после фильтра доступа; блокирующие прогоны `include=blocking` не пагинируются).
> **Исключение: `GET /api/v2/models` — жёсткая граница.** Каталог моделей разбирает параметры сам
> (не общим хелпером) и **отвергает** выход за границы: `limit` вне `1…500` (включая `0`) или
> нецелое число → `400 VALIDATION_ERROR` (значение выше 500 **не обрезается**, а отвергается);
> `offset` — нецелое/отрицательное → `400`. Для остальных списков действует мягкая граница
> (обрезание до потолка).
> **Гибрид: сквозная пагинация через границу миров невозможна.** Удалённый список приходит **без**
> постраничной выдачи (старый сервер отдаёт полный массив), поэтому при наличии удалённых записей
> `next_offset` — `null` (страница последняя сквозная), а `total` — сумма локального счётчика и
> удалённых записей. Для `GET /:id/messages` параметры `limit`/`before` пробрасываются удалённому
> серверу; старый сервер их игнорирует и отдаёт **всю** историю (ограничение гибрида).
> Обратная совместимость не поддерживается — клиент переходит на форму-объект и постраничное чтение.
> **Аддитивный признак offline-деградации (2026-11-08).** Когда гибрид включён, но удалённая сторона
> недоступна (таймаут/сеть), `GET /api/v2/sessions` и `GET /api/v2/projects` по-прежнему отвечают
> `200` локальным миром, но добавляют `remote_offline: true`. Поле **опционально** и появляется
> только в этой ветке: обычный (и чистый локальный) ответ его не содержит. По нему UI помечает
> список как устаревший (`stale`), не затирает ранее загруженные `remote:`-записи и показывает
> offline-баннер гибрида (ADR-123).

### 5.1 Health — `оба`

| Метод | Путь | RBAC | Назначение |
|---|---|---|---|
| GET | `/health` | — | `{status:'healthy', version, build, time, startedAt}` (`startedAt` — ISO-метка старта процесса, ADR-092; `build` — идентификатор сборки `SYNTH_BUILD_ID`, пусто — неизвестен — PWA обновляет устаревший шелл по нему) |
| GET | `/api/v2/health` | — | то же (+ блок `storage` в деградации) |
| GET | `/ready` | — | Readiness (ADR-094): `200` `{status:'ready', storage:'ok'\|'degraded', version, startedAt, time, llmGateway?:'enabled'\|'disabled', warnings?:['llm-gateway-disabled'], checks?}`; `503` `{status:'not_ready', …}` только на старте/fail-closed. Деградация хранилища **не** снимает readiness (ADR-098); выключенный LLM-шлюз — предупреждение (`llmGateway`/`warnings` в `/health` и `/ready`), статус не меняет |
| GET | `/metrics` | нет / bearer-токен | Prometheus exposition 0.0.4 (ADR-094), **вне** `/api/v2`; `metrics.enabled=false` → `404 NOT_FOUND`, при заданном токене без `Authorization: Bearer …` → `401 UNAUTHORIZED`; `Content-Type: text/plain; version=0.0.4; charset=utf-8`, `Cache-Control: no-store` |

Каталог метрик, лейблы, скрейп, алерты и диагностика — [OBSERVABILITY.md](./OBSERVABILITY.md);
конфиг (`metrics.enabled`, токен) — [CONFIGURATION.md](./CONFIGURATION.md) §«Наблюдаемость».

> **Блок `storage` в деградации/восстановлении (ADR-098, A1).** `/health` и `/api/v2/health` в этих
> режимах отдают `status:'degraded'` и аддитивный блок
> `storage: {degraded:true, recovery?:boolean, backend, fallbackDir, reason, since, restartRequired:true, autoRecovery:false}`;
> `recovery:true` — **явный** режим восстановления (`synth serve --recovery` / `SYNTH_STORAGE_RECOVERY=1`):
> read-only на `storage.fallbackDir`, мутации → `503 STORAGE_DEGRADED_READONLY`, не-администраторы → `503 STORAGE_DEGRADED`.
> `GET /api/v2/storage/status` в норме БД не трогает (только состояние); в деградации/восстановлении пробит
> исходный backend и отдаёт `recovery.connection{ok,latencyMs,error}` + `hint`. Авто-возврата к БД нет:
> без БД процесс завершается с кодом **69** и его поднимает супервизор; вход в деградацию — только явным флагом.
>
> **Состояние связи (A2).** В норме и при живом обрыве `/health` несёт аддитивно
> `storage: {state:'ok'|'disconnected', since?, lastOkAt?, backend}`: ошибка соединения переводит инстанс в
> `disconnected` (запросы → `503 STORAGE_UNAVAILABLE`), восстановление — фоновая проба раз в 15 с. Смена
> состояния публикуется в **инстансный** канал событием **`storage.state`** с payload
> `{state, reason?, since?, lastOkAt?, recovery?}` (только на смену состояния); через
> `storage.lostConnectionRestartAfterMs` (дефолт 120 с) процесс перезапускается с кодом 69.

### 5.2 Hybrid — `core`

| Метод | Путь | RBAC | Назначение |
|---|---|---|---|
| GET | `/api/v2/hybrid/status` | — | Состояние гибрида: `enabled`, `connected`, `backendUrl`, `user`, `knownServers`, `lastServer` |

### 5.3 Auth — `/auth/*`

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| GET | `/auth/login` | backend | — | Редирект на OIDC authorize |
| POST | `/auth/login` | backend | — | ROPC-вход (OIDC), ставит cookie |
| GET | `/auth/callback` | backend | — | OIDC callback, cookie |
| GET | `/auth/status` | оба | — | `{authenticated, debug_mode, oidc_enabled, deployment, user}`; `user.groups` — снимок групп IdP, **только при непустом списке** (ADR-140) |
| GET | `/auth/oidc-meta` | backend | — | Публичные OIDC issuer/clientId (без секрета) + сигнал `plugins: {enabled, mode}` (серверная политика плагинов в гибриде, ADR-090 Ф7; **без списка имён** — полный allow-list отдаёт `GET /api/v2/settings/plugins`); старый сервер без поля → клиент трактует политику как неизвестную |
| GET | `/auth/session` | оба | — | Проверка cookie-сессии; `user.groups` — снимок групп IdP, **только при непустом списке** (ADR-140) |
| GET | `/auth/me` | оба | — | Текущий пользователь; `groups` — снимок групп IdP, **только при непустом списке** (ADR-140) |
| POST | `/auth/spa-login` | оба | — | JSON `{api_key}` → cookie-сессия |
| POST | `/auth/login` | core | — | ROPC-вход в гибриде `{server?, username, password}` |
| POST | `/auth/device-start` | core | — | OIDC device flow: `verification_uri`, `user_code` |
| POST | `/auth/device-check` | core | — | Статус device flow |
| POST | `/auth/logout` | оба | — | Сброс cookie (`204`); в core — revoke+disconnect |
| GET | `/auth/profile` | оба | auth | Профиль (в гибриде проксируется на backend; в standalone — локальный профиль из стора, DTO как у backend) |
| PUT | `/auth/profile` | оба | auth | Обновить профиль (в гибриде проксируется; в standalone персистит локальный профиль, ответ `{status, profile}`) |
| PATCH | `/auth/profile/preferences` | оба | auth | Слить preferences (в гибриде проксируется на backend) |
| DELETE | `/auth/profile/preferences` | оба | auth | Сбросить preferences, оставив `avatar` (в гибриде проксируется на backend) |
| GET | `/auth/profile/avatar` | backend | auth | PNG-аватар (`404` если нет) |
| POST | `/auth/profile/avatar` | backend | auth | Загрузить/удалить аватар (binary) |
| GET | `/auth/locales` | оба | — | Список локалей (`ru`,`en`) — публичный, нужен экрану входа |
| GET | `/auth/users` | backend | debug | Тестовые пользователи (только debug) |
| GET | `/auth/defaults` | оба | — | Умолчания оформления (встроенные + сохранённые) — публичный, нужен экрану входа |
| PUT | `/auth/defaults` | backend | ADMIN | Сохранить умолчания |

### 5.4 Прочее

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| GET | `/api/config/themes` | оба | — | Заглушка `{themes:[]}` |
| GET | `/api/v2/i18n/current` | backend | — | Текущий язык по `Accept-Language` |
| GET | `/api/v2/i18n/translations/ru` | backend | — | Русский словарь |
| GET | `/api/v2/i18n/translations/en` | backend | — | Английский словарь |
| GET | `/api/v2/openapi.json` | оба | auth | Публичная OpenAPI 3.1-спека интеграционного ядра (ADR-052, этап III; `server/openapi/public-openapi.ts`): 37 операций (events/sessions/schedules/timers/llm + `meta`), именованные `components.schemas`, единый формат ошибок `publicErrorSchema` (`{error:{code,message}}`) |
| GET | `/api/v2/meta` | оба | — | Возможности инстанса (ADR-118 §8): `{messageModel, eventSeq, replay, version}` — **без аутентификации** (как `/health`) **в обеих сборках** (standalone и managed; общий allowlist — `packages/core/src/server/app/public-routes.ts`). `messageModel` — версия модели сообщений/потока (`2`), `eventSeq` — события нумеруются глобально в пределах инстанса, `replay` — доступен догон по журналу (`Last-Event-ID`/`?since`), `version` — версия инстанса. Аддитивно `attachments` (ADR-115): `{enabled, modalities, maxBytesPerFile, maxFilesPerMessage, maxBytesPerSession}` — **эффективные** настройки вложений (env > runtime > config > defaults, тот же резолвер, что у `AttachmentService`; клиент использует для предпроверки и текстов ошибок, истина — сервер). Аддитивно `features` (PROP-125): `{remoteMcp?: boolean; users?: boolean}` — признаки возможностей инстанса; **отсутствие поля/признака = «фичи нет»** (fail-closed — как у старого backend без `features`). `remoteMcp` — поддержка `/api/v2/mcp/remote/*` и relay-режима (**только backend**); `users` — признак, что инстанс **обслуживает `/api/v2/users*`** (управление пользователями): **managed backend — всегда `true`** (маршрут смонтирован в backend); **core standalone (чистый) — `false`** (маршрута нет, проксировать нечего); **core в гибриде — `true` ровно тогда, когда удалённый backend подключён** (тогда локальный core проксирует `/api/v2/users` на него — `REMOTE_PROXY_PREFIXES`; без подключения прокси не работает → `false`). Клиент сверяет `messageModel` перед подключением к WS/SSE (fail-closed, §3) |

### 5.5 Sessions — `/api/v2/sessions`

| Метод | Путь | Сборка | RBAC | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/sessions` | оба | auth (свои+проектные; LEAD/ADMIN — все) | **Страница** списка сессий: `{sessions, total, main_total, offset, limit, next_offset}`; `?limit=` (дефолт 100, максимум 500), `?offset=` (дефолт 0), `?project_id=` (см. правила видимости ниже; `project_id=none` — **сессии без проекта**), `?include_archived=` (`true`\|`1` — включить архивные; **по умолчанию архивные скрыты**, ADR-089/ADR-154; `total`/`main_total`/`next_offset` считаются по тому же набору), `?pinned=` (`true`\|`1` — только **закреплённые** сессии текущего пользователя, ADR-154 Ф2: источник — `pinned_sessions` per-user документа `user-settings`, **порядок ответа = порядок списка закрепа**; возвращается одной страницей `offset: 0`, `next_offset: null`, `limit` = число записей; видимость — тот же набор, что у обычного списка, `project_id`/`include_archived` применяются; per-user стор не задан — пустая страница; гибрид: `remote:<uuid>` читаются по одной (`getSession`), недоступная удалённая сторона — только локальные). `main_total` — число **основных** (не саб-агентских) сессий в текущем фильтре, **не зависит** от `limit`/`offset` (аддитивное поле; по нему дерево рисует бейдж группы и подпись «Показать ещё N» — см. блок ниже). DTO сессии — **сводка без истории**: ключа `messages` нет, `prompt_states` нет; очередь (`pending_messages`/`pending_count`), статус, `current_stream`, настройки и счётчики сохраняются; `pending_approvals` — число висящих подтверждений прав (см. ниже). ⚠️ **Ломающее изменение:** раньше возвращался массив; полная история списком не отдаётся (см. примечание ниже) |
| POST | `/api/v2/sessions` | оба | auth | Создать; `{name\|title, project_id \| projectId, parent_id \| parentId, settings}` → 201 Идентификаторы в теле проверяются на границе (AGENTS.md: инварианты 16/32): `parentId` — родитель существует (`400 VALIDATION_ERROR`) и доступен **на запись** (`403 FORBIDDEN`; ребёнок наследует его правила и пишет в него гранты, ADR-029); `projectId` — право **редактирования** проекта (`400 PROJECT_NOT_FOUND` — проекта нет, `403 FORBIDDEN` — нет права, в т.ч. `VIEWER`): ходы сессии пишут в `project.workspace` |
| GET | `/api/v2/sessions/:id` | оба | auth | Сессия (сериализованная) — **сводка без истории**: ключа `messages` нет; очередь (`pending_messages`/`pending_count`), `current_stream`, статус, настройки и счётчики сохраняются; `pending_approvals` — число висящих подтверждений прав (см. ниже). Полная история — `GET /api/v2/sessions/:id/messages` |
| GET | `/api/v2/sessions/:id/mcp` | оба | auth (core — доступ к сессии; managed — owner/ADMIN) | Эффективный MCP-скоуп (ADR-071 §2.4): `{servers:[{name, level, enabled, reason?, connected?, origin, trust, chars?, estTokens?, estimated?}], enabled, disabled, mcpServers, mcpDisabledServers}`. `reason` ∈ `system_disabled\|project_disabled\|session_optout\|not_default`; проектный гейт `enabled` применяется и к системным серверам. Серверы/тулы несут `chars`/`estTokens` (ADR-071 §2.8). Аддитивно (ADR-125): `source` (`'local'\|'server'` — источник сервера) и `error` (причина недоступности/деградации серверного MCP — без секретов; при `status:'error'` сервер остаётся в выдаче, но его тулы не предлагаются). После появления в core-фабрике маршрут работает в standalone/гибриде (для `remote:`-сессии форвардится); managed регистрирует свою, более строгую версию раньше — сохраняется политика владелец\|ADMIN |
| PUT | `/api/v2/sessions/:id/mcp` | оба | auth (core — доступ к сессии; managed — owner/ADMIN) | Переключить MCP (один тумблер): `{name, enabled}` → `mcpServers`/`mcpDisabledServers` (opt-out системных — через `enabled:false`), либо `{mcpServers?, mcpDisabledServers?}`. Неизвестное имя сервера → `400 VALIDATION_ERROR`; ответ — тот же payload, публикуется `session.updated` |
| PATCH | `/api/v2/sessions/:id` | оба | auth | `{name, title, mode: plan\|act\|yolo, settings, project_id, move_consent?}`; `worktreeId: string\|null` — привязка сессии к worktree (ADR-114, §5.40); **`title: ""` (пустая строка) — регенерация имени**: сервер синхронно генерирует заголовок по диалогу и возвращает DTO сессии (собрать имя не удалось — заголовок прежний, ответ 200). **Перенос между проектами (ADR-142):** живые ресурсы (ход, фоновые прогоны, терминалы, автоматизации) → `409 SESSION_HAS_ATTACHED_STATE` + `details`; повтор с `move_consent:{stop_running?,cancel_automations?}` (только человек; service-key → 403, `remote:` → 409); эффекты — в `session.moved.effects[]` и в служебном `session_moved`. **Security-поля сессии** (`settings.permission`/`mcpToolSettings`/`executorProfile`/`browserProfile`) — отдельная привилегия: владелец сессии (или сессия без владельца) и `ADMIN`/`LEAD`; право редактирования проекта их **не** даёт → `403 FORBIDDEN` (блокируется **фактическое изменение** значения: «эхо» неизменённого поля из снимка `settings` проходит — инвариант 33). **Перенос в другой проект** требует права редактирования целевого проекта (`403 FORBIDDEN` для `VIEWER`/чужого, `400 PROJECT_NOT_FOUND`). Журнал решений пишет выдачу/снятие `allow` (`allow`/`revoke`) с актором-запросившим (инвариант 34) |
| DELETE | `/api/v2/sessions/:id` | оба | auth | Удалить → 204 |
| POST | `/api/v2/sessions/:id/archive` | оба | auth / владелец·ADMIN·LEAD | **Архив сессии** (ADR-154 Ф1). Тело `{force?: boolean}` (`force:true` пропускает preflight — только `ADMIN`/`LEAD`). Preflight блокирует архивацию при живых привязках (активные таймеры/будильники, включённые расписания с target на сессию, незавершённые фоновые прогоны, живые терминалы) → `409 ARCHIVE_BLOCKED` + `details.blockers[]`/`details.reasons[]`. Идемпотентно: уже архивная → `200` (DTO без изменений). Ответ — DTO сессии (сводка); публикуется `session.updated`. **`updated_at` не меняется** (служебная метка не переставляет сессию в дереве; `mutateMeta` с `touchUpdatedAt:false`) |
| POST | `/api/v2/sessions/:id/unarchive` | оба | auth / владелец·ADMIN·LEAD | Выход из архива (preflight не выполняется; привязки/терминалы/процессы **не восстанавливаются**) → `200` DTO; публикуется `session.updated`. **`updated_at` не меняется**; снимается и каскадный признак `archivedByProject`. **Сессия архивного проекта не разархивируется вручную** → `409 PROJECT_ARCHIVED` (иначе «активная сессия в замороженном проекте»; разархивация — на уровне проекта) |
| POST | `/api/v2/sessions/:id/complete` | оба | auth / владелец·ADMIN·LEAD | Отметка «сессия завершена» (ADR-154 Ф3): тело `{completed: boolean}` (невалидное → `400 VALIDATION_ERROR`). `completed:true` требует, чтобы все пункты ToDo были `completed` (пустой список — разрешено) → иначе `409 SESSION_NOT_COMPLETABLE`; `completed:false` снимает отметку всегда. Ответ — DTO с `completed_at`/`completed_by`; публикуется `session.updated`. **`updated_at` не меняется** (отметка — служебная). Отметка **снимается автоматически** при появлении не-`completed` пункта ToDo (шов `engine/todo/service.ts`), появление отметки — только явным запросом |
| POST | `/api/v2/sessions/:id/pin` | оба | auth | Закрепить/открепить сессию у **текущего пользователя** (ADR-154 Ф2): тело `{pinned: boolean}` → `{settings}` (документ user-settings, §5.47). Per-user: чужой список не меняется, сквозного обзора нет. Публикуется `user_settings.updated` в **личный** канал пользователя |
| GET | `/api/v2/sessions/:id/secrets` | оба | guard `session-secrets` (маски: владелец/ADMIN/AUDITOR; раскрытие: владелец/ADMIN) | Карта обфускации Gateway в форме `{sessionId, placeholders:[{placeholder, source:'vault'\|'legacy', secretId?, scope?, projectId?}], secrets}` (ADR-036 × ADR-151, см. примечание ниже). Значения — только по `?with_secrets=1` и только legacy-значений. Core-версия нужна standalone/гибриду (для `remote:`-сессии форвардится, право проверяет удалённая сторона); managed сохраняет строгий ролевой `requirePermission('ADMIN','AUDITOR')` |
| POST | `/api/v2/sessions/:id/fork` | оба | auth | Форк; `{message_id?, message_index?, title?}` → 201. Сессия, чей проект в архиве, не форкается → `409 PROJECT_ARCHIVED` (ребёнок был бы активной сессией в замороженном проекте) |
| GET | `/api/v2/sessions/:id/children` | оба | auth | Дочерние сессии |
| GET | `/api/v2/sessions/:id/tree` | оба | auth | Дерево сессий |
| GET | `/api/v2/sessions/:id/export` | backend | auth | Экспорт Session (внутренний формат, camelCase — формат publish/fork не изменён). Маршрут зарегистрирован **после** prefix-guard'а (`app.use('/:id')`/`app.use('/:id/*')`), поэтому **доступ к сессии решает единый guard** — проверок доступа в обработчике нет (инвариант 16). Карта обфускации Gateway (ADR-036) — **отдельная привилегия**, которую решает route-level guard `createSessionExportGuard`: **полный экспорт** (`obfuscationMap` и `messages[].metadata.secrets` включены) — **только владельцу сессии** (`ownerId ?? userId`) и `ADMIN`; прочие читатели сессии (участник проекта `VIEWER`/`EDITOR`, владелец проекта, не владеющий сессией, `LEAD`, **`AUDITOR`**) — **200 с очищенным телом** (карты нет, весь остальной разговор переносится без изменений; очистка — на копии, сохранённая сессия не меняется). Правило — **одно** с `GET /:id/secrets` (ADR-151): роль аудита видит **маски** (состав карты), но не материал, а экспорт несёт именно материал (`obfuscationMap` — реальные значения); маски аудит по-прежнему получает на `GET /:id/secrets`. Нет доступа на чтение сессии → 403 `FORBIDDEN`; сессии нет → 404 `NOT_FOUND`; rate limit тяжёлых операций (`limits.sessionOpsPerMinute`, дефолт 10/60 c) → 429 `RATE_LIMITED` с заголовком `Retry-After` |
| POST | `/api/v2/sessions/import` | backend | auth | Импорт сессии из экспорта (тело — объект экспорта + `import.project_id` — целевой проект, `import.source_session_id` (`sourceSessionId`) — маркер источника, ≤ 200 символов). **Дедупликация по маркеру:** повторный импорт с тем же `source_session_id` в тот же проект **обновляет** существующую сессию и отвечает **200** с аддитивным `updated: true`; без маркера (или при первом импорте) — **201** и `updated: false`. При обновлении сохраняется идентичность записи (`id`/`projectId`/`ownerId`/`createdAt`/`archivedAt`/`parentId` без поля в теле), контент и метаданные (title, settings, messages, план-поля, счётчики) перезаписываются; область поиска — сессии целевого проекта, без проекта — только сессии текущего пользователя. LLM не запускается (materialization, ADR-089); rate limit `limits.sessionOpsPerMinute` (дефолт 10/60 c) → 429 `RATE_LIMITED` с `Retry-After`. **`parent_id` из тела** проверяется как на создании (инвариант 32): локально существующий родитель должен быть доступен **на запись** (`403 FORBIDDEN`), отсутствующий — разрешён (перенос из другого мира; наследовать нечего) |
| POST | `/api/v2/sessions/import-batch` | backend | auth | Пакетный импорт: `{sessions: [...]}` — 1..200 элементов, каждый — тело экспорта + `import`; обрабатываются **последовательно** тем же кодом, что `/import` (дедуп и дефолты не разъезжаются) → **200** `{sessions:[{source_session_id, id, updated}], imported, updated}`. Ошибка элемента прерывает пакет: `{error:{code, message}, details:{imported, updated, source_session_id}}` (уже записанные элементы остаются; повтор идемпотентен благодаря дедупу по маркеру). Невалидное тело (не массив, пустой массив, больше 200) или элемент не объект → 400 `VALIDATION_ERROR`. Один запрос = **один** хит лимита `limits.sessionOpsPerMinute`; 429 `RATE_LIMITED` + `Retry-After` |
| GET | `/api/v2/sessions/:id/status` | оба | auth | `{blocked, pending_count, processor_running}` |
| POST | `/api/v2/sessions/:id/prompt` | оба | auth | Принять сообщение → **всегда** `202 {messageId, mode, position}` (ADR-118 §3; исключение — **дочерняя** сессия саб-агента: пользовательский ввод запрещён → `403 SUBAGENT_INPUT_BLOCKED`, см. блок ниже); аддитивное `message` — снимок принятого сообщения в окончательном виде (раскрытые `#`-сниппеты, части-вложения, метаданные; см. блок ниже); `text/event-stream` в ответе больше не возвращается; поле `mode` (`queue`\|`steer`\|`interrupt`, по умолчанию `queue`) — вмешательство в ход (ADR-104, см. ниже); аддитивное `attachments: string[]` (`blobPath`) — вложения сообщения (§5.6.1); аддитивное `context?: {terminal_id, content, cwd?, shell?, status?, lines?, truncated?}` — контекст терминала, доставляется **перед** вопросом (ADR-132, см. ниже); `#name`-сниппеты раскрываются в `content` до очереди (ADR-126 §4; `/`-команды не раскрываются); `mentions?: [{kind,id,label,span}]` — `@user`-упоминания, первое делит сообщение: до — агенту, от — user-directed сообщение (`metadata.userDirected`) без хода + событие `message.mentioned` (ADR-126 §2); `@file` в агентской части **не читается и не вклеивается**: валидное упоминание (существующий обычный файл в рабочем каталоге сессии) заменяется в тексте сообщения на **относительный путь без `@`**, а невалидное приём не ломает (текст остаётся как есть, `400` за `@file` больше нет); `metadata.fileMentions` — только валидные нормализованные пути (см. блок «`@file`-упоминания — путь без `@`, без вклейки содержимого» ниже). Если в сессии выбрана модель-группа (`settings.modelGroup`) и у неё **нет** ни одного живого варианта — `409 MODEL_GROUP_EXHAUSTED` с `details {group, reasons}` до вложений и постановки в очередь (§5.48) |
| GET | `/api/v2/sessions/:id/prompt` | оба | auth | Состав системного промпта (ADR-070): `manifest` + `history` + `promptState` + `lastPromptMeta` + `toolsDetail` (тулы с `chars`/`estTokens` и флагом оценки, ADR-071 §2.8). `manifest.toolsPolicy`/`manifest.mcpPolicy` — применённые политики встроенных/MCP (ADR-071 §2.3); записи: `tools` (stable/context) → `mcp.servers`/`mcp.tools`/`mcp.status` (volatile, не в `staticPrefixChars`). `history.excluded.disabled` включает сообщения, подавленные вместе с отключённым ходом |
| GET | `/api/v2/sessions/:id/memory` | оба | auth | Память сессии для вкладки «Память» (ADR-107/ADR-160): `provider: {name, active, readiness, missing?}` (провайдер — политика `project.memory.provider` → `plugins.memory.defaultProvider`; `missing:true` — имя задано, но активного провайдера на инстансе нет; `name:null` — памяти нет), `scope.projectId`, `lastContext` — блоки `facts`/`recall` из **последнего** хода (`chars`/`estTokens`/`status`, у блока `facts` — аддитивно `factIds` — id фактов, ушедших в промпт хода; `null` — ходов не было); ищутся в **хвосте** истории (последние 100 сообщений) — полная история не читается (ADR-148 этап 4), `facts.active` (активные факты, **видимые в проекте**: `project`-матч / `scope:'projects'` содержит проект / `scope:'instance'` — то же правило `factVisibleInProject`, что у `GET /memory/facts` и `GET /memory/providers/:name/stats`; у сессии без проекта — только `scope:'instance'`), `projectMemory: {provider}` (выбор проекта; `null` — сессия без проекта), `indexes` (всего/project/instance/ready/building/failed + `items`: id/name/scope/state/enabled/projectId; `stale` вычисляется плагином и здесь не отдаётся; у `instance` `enabled` всегда true), `readiness` (`ready`/`degraded`/`unavailable`). Текстов фактов/чанков нет; доступ — чтение сессии (prefix-guard), без дублирующих проверок |
| GET | `/api/v2/sessions/:id/stats` | оба | auth | Статистика usage (ADR-070): сообщения + рекурсивный usage саб-агентов (tool `task`), агрегаты по агентам/пользователям (`computeSessionStats`). Суммируется `usage` **каждого сообщения** (сообщение = вызов провайдера, ADR-118): сумма по сообщениям хода = расход хода; aux-вызовы (title/QA/fork/derive/micro) — только в счётчиках сессии и роллапе `usage` (`requests=1`, без `messages`) |
| GET | `/api/v2/sessions/:id/questions` | оба | auth (чтение) | Вопросы пользователю сессии (этап 1 roadmap 0.12.4 — блок 3): `{questions: QuestionRecord[]}`; `?status=pending\|answered\|cancelled` (не задан — все статусы), `?limit=` (дефолт 50, максимум 200); записи «свежие первыми». Сервис вопросов не подключён — 503 `QUESTION_UNAVAILABLE` |
| GET | `/api/v2/sessions/:id/todos` | оба | auth (чтение сессии) | Список задач сессии (ToDo): `{todos}` — элементы `TodoItem` (`id`/`content`/`status`/`priority`/`planItemId?`) |
| POST | `/api/v2/sessions/:id/todos` | оба | auth (**мутация** сессии) | Создать пункт: `{content, status?, priority?, planItemId?}` → `{todos}`; `content` — Markdown, лимит 4 КиБ |
| PATCH | `/api/v2/sessions/:id/todos/:todoId` | оба | auth (**мутация**) | Правка пункта: `{content?, status?, priority?, planItemId? \| null}` → `{todos}` (`planItemId: null` — отвязать от пункта плана) |
| DELETE | `/api/v2/sessions/:id/todos/:todoId` | оба | auth (**мутация**) | Удалить пункт → `{todos}` |
| PUT | `/api/v2/sessions/:id/todos/order` | оба | auth (**мутация**) | Новый порядок: `{ids: string[]}` → `{todos}`; принимаются только существующие id (неизвестные игнорируются, не названные пункты — в конец) |
| POST | `/api/v2/sessions/:id/todos/clear` | оба | auth (**мутация**) | Очистить по статусам: `{statuses?}` → `{todos}` (по умолчанию `completed` + `cancelled`) |
| POST | `/api/v2/sessions/:id/questions/:qid/answer` | оба | auth (**мутация**) | Ответ пользователя на вопрос: `{answers: string[][]}` (по индексу вопроса; значения — из `options[].value`) → 200 `{question}`. 400 `VALIDATION_ERROR` (тело/ответ невалидны), 404 `NOT_FOUND` (вопроса нет **или** он другой сессии), 409 `CONFLICT` (вопрос уже отвечен/отменён) |
| POST | `/api/v2/sessions/:id/questions/:qid/cancel` | оба | auth (**мутация**) | Отмена вопроса: `{reason?}` → 200 `{question}`; те же 404/409, что и в `answer` |
| GET | `/api/v2/sessions/:id/messages` | оба | auth | **Страница** истории: `{messages, session_id, has_more, next_before}`; `?limit=` (дефолт 200, максимум 500), `?before=` — **непрозрачный** исключающий курсор из `next_before` (сообщения строго старше указанного; это значение выбранного сервером ключа, не обязательно `seq` — для legacy-сессий с неуникальным/немонотонным `seq` курсор строится по `ord` или по позиции в истории); без `before` — последняя (самая новая) страница. Внутри страницы порядок хронологический; `index` в DTO — позиция в **полной** истории (страницы склеиваются по нему). `has_more` — есть более старые сообщения; `next_before` — курсор следующей (более старой) страницы (`null`, если более старых нет). Невалидный `before`/`limit` → `400 VALIDATION_ERROR`. DTO сообщения несёт `ord` (монотонный порядок записи), `turn_id`, `step_index`, `status` (`streaming`\|`completed`\|`cancelled`\|`error`, ADR-118 §1/§5), `mentions` (`@`-упоминания, `null` — нет; ADR-126 §2) |
| GET | `/api/v2/sessions/:id/messages/:messageId` | оба | auth | Одно сообщение истории по `id` — DTO как у элемента списка (`serializeMessage`, `redactSecrets` по тому же праву раскрытия секретов, ADR-036). Нет сессии → `404 NOT_FOUND`, нет сообщения с таким `id` → `404 MESSAGE_NOT_FOUND`. Доступ — граничный prefix-guard (инвариант 16), проверок в обработчике нет |
| GET | `/api/v2/sessions/:id/messages/search` | оба | auth (чтение сессии; scope `sessions:read`) | **Поиск по истории сессии** (серверный, on-demand, без индекса): `?q=` (термины через пробел, каждый ≥ 3 символов, все AND, без регистра; после нормализации пусто → `400 VALIDATION_ERROR`), `?limit=` (дефолт 20, максимум 100), `?before=` — курсор `seq` последнего хита предыдущей страницы (строго старше; нечисловой → `400 VALIDATION_ERROR`). Ищутся реплики людей (`role: user`, не служебные) и текст ответов агента (`role: assistant`); не ищутся reasoning, инструменты, служебные/скрытые/эфемерные сообщения и ответы `/`-команд. Ответ: `{hits: [{message_id, seq, role, author?, created_at, snippet, match_count}], has_more, next_before}` (новые → старые; `next_before: null`, если `has_more: false`). Нет сессии → `404 NOT_FOUND`. Доступ — граничный prefix-guard (инвариант 16) + проекция service-key `allowedProjects` (инвариант 21) |
| POST | `/api/v2/sessions/:id/clear` | оба | auth | Очистить историю (кроме pinned) |
| POST | `/api/v2/sessions/:id/abort` | оба | auth | Надёжный «Стоп» (ADR-005): ставит персистентный флаг `status.cancel_requested`, при живом стриме — graceful-отмена, затем остановка процессора очереди; **очередь сохраняется целиком** (обычные сообщения, уведомления фона и возвращённые из `steerInbox` реплики не теряются) — **автозапуска обработки нет**, возобновление — `POST /api/v2/queue/:sessionId/resume` (или новая постановка сообщения); **снимает ожидание подтверждения** (`permission.asked` резолвится `cancelled` — инструмент не висит до ask-таймаута); **прерывает только активный ход** — фоновые процессы и фоновые (detached/background) саб-агенты продолжают работу и останавливаются отдельно (`POST /api/v2/processes/:id/stop`, `POST /api/v2/sessions/<child>/abort`, решение 2026-10-31); ответ **`202 {status:'aborting'}` сразу** (без query), `?wait=1` — прежний `200 {status:'aborted', was_running, processor_stopped, queue_stopped, pending}`; 404 если сессии нет (см. ниже) |
| POST | `/api/v2/sessions/:id/permissions/:approvalId` | оба | auth (**write**) | Ответ на запрос подтверждения прав (`permission.asked`) **по HTTP** — путь для SSE/не-WS клиента (WS-кадр `permission_reply` там недоступен). Тело: `{action: 'allow'\|'deny'\|'hold', once?: boolean, turn_id?: string, digest?: string}`. `allow`/`deny` — та же семантика, что у WS: публикуется `permission.replied`, а при подключённом реестре подтверждений ответ принимает только носитель покрывающего гранта (ADR-106 Ф3); `once` — «разрешить один раз» (не добавлять allow-правило в сессию); `turn_id`/`digest` — привязка к ходу (сверяются с привязкой реестра). `hold` — «остановить таймер»: публикуется `permission.hold` (авто-отклонение по таймауту снимается), реестр не трогается. **Восстановленное после рестарта инстанса ожидание** (`GET /:id/permissions` → `restored: true`): живого waiter'а нет, но связка «ожидание ↔ `tool_call`» durable (`call_id`), поэтому ответ **фиксирует durable-решение** (`decision`/`decided_at`/`decided_by` — отвечающий берётся из аутентификации, клиенту не доверяем) и **не снимает запись** и **не выдаёт грант в сессии**: исполнение делает шов доигрывания на ближайшем ходе — `allow` → инструмент исполняется ровно один раз с исходным `tool_call_id` (обычный `tool`-результат), `deny` → отказ-результат с причиной. `hold` осмыслен: пауза пишется durable (`timeoutMs: 0`), иначе ближайший ход снял бы ожидание по истёкшему сроку. Перед исполнением решение **перепроверяется** permission-слоем (появившийся после ask'а `deny` → отказ `repair:'denied_after_ask'`; `ask` уже решён человеком), а результат проходит фильтрацию контента инструментов (ADR-146); `send_attachment` после рестарта не доигрывается (`permission.repair_not_resumable`). **Legacy-запись** (без `call_id`, опубликована до B2) — прежнее поведение: `allow` применяется как **грант в сессии** (по снимку `trigger`; для `execute_shell` без `trigger` грант **не выдаётся** — fail-closed, виновник неизвестен), `deny` только снимает ожидание. `held` в DTO — **из durable-записи** ожидания: пауза «Остановить таймер» переживает рестарт
    (для legacy-записей — след паузы по `timeoutMs: 0`), константы для restored нет. Тело ответа
    принимает `once`: `false` («Разрешить в сессии») сохраняется durable и даёт сессионный грант
    **после** исполнения (для `execute_shell` без `trigger` — не даёт, fail-closed); `true`/нет —
    правило не пишется. Обе ветки **обходят `ApprovalRegistry.claim`** (привязки к восстановленному id нет — реестр живёт в памяти процесса) и публикуют `permission.replied` с `restored: true`. Ответы: 200 `{status:'ok', action, deferred?, restored?}` — `deferred: true` у восстановленного ожидания означает «решение сохранено, исполнит ближайший ход» (`action` — фактически сохранённое решение; при повторном ответе действует первое); **409 `APPROVAL_NOT_REPLAYABLE`** — связка есть, но открытого `tool_call` в истории уже нет (исполнять нечего; публикуется `permission.replied` с `reason:'not_replayable'`); **500 `APPROVAL_NOT_RECORDED`** — решение не сохранилось (отвечать «принято» нельзя: после рестарта оно бы исчезло, а вызов закрылся бы tombstone'ом); 400 `VALIDATION_ERROR` (неизвестный `action` или пустой `approvalId`); 403 `APPROVAL_DENIED` с `details.reason` (`unknown_approval`\|`already_consumed`\|`turn_mismatch`\|`digest_mismatch`\|`no_grant`) — ответ не принят, действие не выполняется (`already_consumed` для клиента означает «запрос уже отвечен»); 403/404 — по общим правилам доступа к сессии (см. ниже). Доступ — граничный prefix-guard (вид `write` из метода); проверок в обработчике нет (инвариант 16) |
| GET | `/api/v2/sessions/:id/permissions` | оба | auth (чтение) | Ожидающие ответа подтверждения сессии (ADR-029) — **восстановление полосы подтверждения после перезагрузки страницы**: `{permissions: [...]}`. Элемент — снимок запроса в том же формате, что payload события `permission.asked`: `{approval_id, tool, arguments, reason, asked_at, ask_timeout_ms, held, preview?, save?, commands?, saveDirectories?, trigger?, restored?}`; `preview`/`save`/`commands`/`saveDirectories`/`trigger`/`restored` — **только если они есть** (аддитивно, как в событии; `save: []` — грант паттернами не предлагается, `commands` — точные исполняемые сегменты, `saveDirectories` — каталоги гранта `<dir>/*`, поле в camelCase); `trigger` — структурная причина ask'а («виновник») в том же виде, что и в событии `permission.asked`; `asked_at` — ISO-8601 момент публикации запроса (от него клиент считает остаток таймера: `asked_at + ask_timeout_ms`; `ask_timeout_ms` = `0` — без авто-отклонения); `held` — пользователь нажал «Остановить таймер» (`permission.hold`): авто-отклонение снято, запрос живёт до ответа, восстановленная карточка таймер не ставит; `restored: true` — ожидание **восстановлено после рестарта инстанса** (снимок из отдельном хранилище ожиданий (`{dataDir}/pending-approvals.json`; PostgreSQL — таблица `pending_approvals`); живого waiter'а нет, `held` всегда `true` — таймер после рестарта не восстанавливается; ответ на такое ожидание фиксирует durable-решение, а исполняет его доигрывание на ближайшем ходе — см. `POST /:id/permissions/:approvalId`). Ответ пользователя, истёкший таймаут, отмена хода («Стоп») и каскадный отказ убирают запись — в списке её нет. Для `remote:`-сессии форвардится на удалённый backend. Живой реестр ожиданий — **в памяти процесса**, но его персистентная копия лежит в отдельном хранилище ожиданий (`{dataDir}/pending-approvals.json`; PostgreSQL — таблица `pending_approvals`), поэтому после рестарта инстанса ожидания не теряются — они приходят как `restored: true`. Доступ — граничный prefix-guard (вид `read` из метода); проверок в обработчике нет (инвариант 16) |
| POST | `/api/v2/sessions/:id/background` | оба | auth (**write**) | Перевести идущие блокирующие прогоны сессии в фон (detach, ADR-111/ADR-145): тело необязательно `{type?: 'subagent'\|'process'}` (нет тела/поля — все); → 200 `{detached: [{id, kind, title?}], sessionId, failed?: [{id, kind, code, message?}]}`; `failed` присутствует только при непустом массиве (код `BACKGROUND_LIMIT` — исчерпан лимит фоновых прогонов, `DETACH_FAILED` — прочий отказ, в т.ч. точка исполнения без `retime`; остальные прогоны при этом переводятся); пустой `detached` — нечего переводить (**не** ошибка, запрос идемпотентен); 400 `VALIDATION_ERROR` (неизвестный `type`), 400 `DETACH_UNSUPPORTED` (удалённая сессия гибрида — живого хэндла прогона нет), 403/404 — по правилам доступа к сессии (см. ниже). Для `kind:'process'` detach требует `ExecBackgroundProcess.retime`: таймаут foreground-вызова снимается (`retime(0)`) **до** `adopt`, иначе переведённая команда умерла бы через foreground-лимит; при отказе `adopt` исходный срок восстанавливается |
| POST | `/api/v2/sessions/:id/resume-subagent` | оба | auth (**write**) | Возобновить прерванную/остановленную дочернюю сессию саб-агента — **внутренний адаптер** единого шва `sessions/continue-work.ts` (`intent:'continue'`; тот же шов, что `queue/:id/resume` и `recovery/retry`) → 202 `{status:'started', child_session_id, stream_id}`. Тело **необязательное** (ADR-149): `{prompt?, model?, provider?}` — строки; невалидный тип поля → 400 `VALIDATION_ERROR` (пустая строка = «поле не задано»). `prompt` — новые указания: в историю ребёнка пишется обычное user-сообщение (`metadata.continuation`), без него — прежний служебный маркер resume. `model`/`provider` переключают пару прогона ребёнка (агент **не** меняется). **200** `{status:'nothing_to_resume'}` — продолжать нечего: последний ход ребёнка завершился **успешно** (`status.last_turn.outcome === 'completed'`); прогон не запускается (токены и побочные эффекты без эффекта), причина проверяется по метаданным без чтения истории (ADR-148); прочие исходы (`error`/`limit`/`stopped`/`cancelled` — в т.ч. `restart`/`orphaned`) не блокируются. В гибриде тело форвардится как есть (старый сервер его игнорирует; `nothing_to_resume` — решение сервера-владельца); 400/404/409 — `SubagentResumeError` (чужой/несуществующий ребёнок, ребёнок занят и т.п.; **только дочерняя сессия** — у основной `400 NO_PARENT` от `startSubagentResume`) |
| POST | `/api/v2/sessions/:id/recovery/retry` | оба | auth (**write**, граничный prefix-guard) | Ручной повтор восстановления после терминализации (ADR-149) — **адаптер** единого шва `sessions/continue-work.ts` (`intent:'retry'`; тот же шов, что `queue/:id/resume` и `resume-subagent`), **своих правил продолжения в роуте нет**: сбрасывает бюджет автовосстановления и запускает восстановление заново → 202 `{status: 'started'\|'resumed'\|'retried'\|'queued', …}`. Дочерняя сессия (`parentId` + `sessionOrigin: 'subagent'`) — resume-путём саб-агента: `{status:'started', child_session_id, stream_id}`, а если последний ход ребёнка завершился **успешно** (`status.last_turn.outcome === 'completed'`) — **200** `{status:'nothing_to_resume'}` без запуска прогона и без сброса бюджета (то же правило и тот же шов, что у `resume-subagent`: `subagentHasNothingToResume`, история не читается — ADR-148; исходы `error`/`limit`/`stopped`/`cancelled` не блокируются); основная — **сначала** доигрыванием открытых `task`-вызовов (ADR-155 п. 4: итог ребёнка пишется `tool`-результатом того же `tool_call_id`, идемпотентно; сбой доигрывания повтор не отменяет), затем продолжением незавершённого in-flight хода (`{status:'resumed', stream_id}`), продолжением **терминально упавшего** хода (`{status:'retried', message_id, stream_id}`) либо запуском процессора очереди (`{status:'queued'}`). `retried` — путь кнопки «Повторить» плашки финальной ошибки: продолжается **тот же** ход с точки обрыва (без новой user-реплики; сделанные шаги и их tool-результаты остаются в контексте, копия реплики в очередь **не** кладётся). Условия `retried`: durable-исход последнего хода — `error` (`status.last_turn`) с **повторяемой** причиной (`provider_error`/`internal`/`empty` либо причина не записана) и в истории есть user-реплика хода с непустым `metadata.stream_id`; при лимитах/отказах (`steps_limit`/`context_budget`/`output_limit`/`denied`/`stopped_by_user`) повтора нет. Ответ «как у нечего восстанавливать» (**200** `{status:'nothing_to_resume'}`) в этом случае возможен только при **пустой** очереди: ветка обычной очереди идёт после `retried`, поэтому непустая очередь и неповторяемая причина дают **202** `{status:'queued'}`. Сессия занята (идёт ход) → **409** `LOCKED`. Повтор идемпотентен. Доступ — как у прочих `:id`-маршрутов (владелец, `OWNER`/`EDITOR` проекта, `LEAD`, `ADMIN`; `VIEWER` — 403), проверок в обработчике нет (инвариант 16); `remote:`-сессия форвардится |
| POST | `/api/v2/sessions/:id/view` | оба | auth (**чтение**, граничный prefix-guard: вид доступа принудительно `read` по пути — `forceReadAccess`; scope `sessions:read`) | Серверная метка «исход последнего хода **просмотрен**» (ADR-118 §1): записывает `status.viewedTurnKey` (точечная мутация меты, без `updatedAt`). Метка просмотра, а не правка содержимого — поэтому право **чтение** сессии (владелец, `VIEWER`/`EDITOR`/`OWNER` проекта, `ADMIN`/`LEAD`; чужой — 403). Гасит цвет названия сессии (жёлтый `warning` — «активность прекратилась, исход не просмотрен») у **всех** клиентов: локальная метка `notificationStore.ackedTurnKey` живёт per-browser и на другом устройстве цвет не снимала. Ключ — `turnKey(status.last_turn)` (`"<outcome>|<at>"`), сравнивается **на равенство**: новый исход делает отметку недействительной сам. Ответы: **200** `{viewed_turn_key}` — ключ записан; **200** `{viewed_turn_key: null}` — исхода нет (отмечать нечего, запись не делается); идемпотентно — ключ уже равен — 200 без записи и **без** события; **404** — сессии нет, а также `remote:`-сессия гибрида (форварда у этого роута нет — клиент молча no-op, локальная метка остаётся); **403** — нет права **чтения** сессии. Метка — **view-state**, поэтому разрешена и в **архивной** сессии (PROP-154: архив read-only касается содержимого — путь в `allowArchivedWrite` **методо-зависимо**: `POST` на view-state-путь разрешён, любой другой метод на нём — нет). После записи публикуется `session.updated` со **сводкой** (без истории, инвариант 27) |
| POST | `/api/v2/sessions/:id/dismiss-error` | оба | auth (**чтение**, граничный prefix-guard: вид доступа принудительно `read` по пути — `forceReadAccess`; scope `sessions:read` **или** `sessions:prompt`) | Серверное (сквозное) снятие **плашки финальной ошибки** последнего хода — durable-аналог клиентской отметки `dismissedDurableErrorBySession`: записывает `status.dismissedErrorTurnKey` (точечная мутация меты, без `updatedAt`). Нужно, когда «Повторить» ответил `200 {status:'nothing_to_resume'}` — повторять нечего, а `status.last_turn` сервер не меняет, поэтому событием плашку (проекцию этого исхода) не снять; локальная отметка живёт per-browser, и на другом устройстве/после перезагрузки плашка возвращалась. Ключ — `turnKey(status.last_turn)` (`"<outcome>|<at>"`, как у `/view`), сравнивается **на равенство**: смена исхода делает отметку недействительной автоматически (плашка снова видна). Это такая же метка **просмотра**, как `viewedTurnKey` у `/view`: она не пишет историю/имя/проект сессии, поэтому **архивная** сессия разрешена (путь в `allowArchivedWrite` **методо-зависимо** — `POST`; PROP-154 — архив read-only касается содержимого). Scope — «или»: `sessions:read` **или** `sessions:prompt` (совместимость scoped-ключей: ключ с правом на промпты не получает 403 на снятии плашки ошибки её же сессии); RBAC-уровень при этом решает граничный guard — **чтение**, ослабления прав нет. Ответы: **200** `{dismissed_turn_key}` — ключ записан; **200** `{dismissed_turn_key: null}` — исхода нет (снимать нечего, запись не делается); идемпотентно — ключ уже равен — 200 без записи и **без** события; **404** — сессии нет, а также старый сервер без эндпоинта; **403** — нет права **чтения** сессии (`VIEWER` проекта проходит, чужой — 403). `remote:`-сессия **форвардится** на её backend (метка живёт в документе сессии у владельца данных); старое удалённое ядро ответит **404** — клиент трактует как «метка не записана» (локальная отметка остаётся фоллбеком). После записи публикуется `session.updated` со **сводкой** (без истории, инвариант 27) — отметка доезжает до всех клиентов. Маршрут внесён в `session-idor-matrix` и `route-access-census` (read-уровень), гибридный форвард — в `sessions-remote-forward.routes.test.ts` |
| POST | `/api/v2/sessions/:id/summarize` | оба | auth | Ручной запуск сжатия контекста → `{status:'enqueued', stream_id}`. Тело (или query `?mode=`) необязательно: `{mode?: 'summarization'\|'compaction'}` — профиль сжатия (ADR-119): `summarization` — итоги беседы (по умолчанию), `compaction` — рабочее состояние по коду/проекту (ручной `/compact`, ADR-126 §1). Профиль задан явно: гейт доступности считается по нему, настройки сессии (`contextOptimization`) не меняются. 400 `VALIDATION_ERROR` — неизвестный `mode`; 400 `INVALID_REQUEST` — нет провайдера/модели либо сжимать нечего |
| POST | `/api/v2/sessions/:id/context/compact` | оба | auth (**write**; граничный prefix-guard) | Ручная компактизация контекста: **сообщение не отправляется** и ход не начинается — в отличие от `POST /:id/summarize`, который кладёт служебный запрос в очередь. История сжимается тем же `forceCompression`, что у overflow-восстановления (`orchestrator.compactSessionContext`), второго пути сжатия нет. Ответ **200** `{compressed: boolean, before_tokens?: number, after_tokens?: number, reason?: string}`; `compressed:false` — штатный отказ (не 500): `reason` ∈ `unavailable` (сервис сжатия недоступен), `mode_disabled` (режим сжатия выключен), `not_found` (сессии нет), причины провала сжатия (`validation`/`no_coverage`/`output_limit`/`error` — `compressionFailureReason`). При успехе обновляется кэш занятости (`contextTokens`/`contextWindow`) и публикуется `session.updated` — сводка **без истории** (инвариант 27). Для `remote:`-сессии форвардится (старое ядро ответит 404 — ошибка удалённой стороны отдаётся как есть); маршрут внесён в `session-idor-matrix` и `route-access-census` |
| POST | `/api/v2/sessions/:id/debug-system-message` | backend | auth | Отладочное системное сообщение |
| GET | `/api/v2/sessions/:id/optimization` | оба | auth | Настройки оптимизации контекста (ADR-119): `{context_optimization, summarization_enabled, summarization_trigger_mode, summarize_after_n, summarize_token_threshold, summarization_keep_tokens, compaction_keep_tokens, compaction_token_threshold, summarization_head_messages, summarization_tail_messages, sliding_window_mode, sliding_window_message_limit, sliding_window_token_threshold}`. `context_optimization` ∈ `none`\|`sliding_window`\|`summarization`\|`compaction` (`sticky_notes` — legacy сохранённых сессий); `summarization_head_messages`/`summarization_tail_messages` — **deprecated** (движок использует хвост в токенах). Маршрут — в core-фабрике: в standalone/гибриде настройки читаются локально (движок `ContextOptimizer` живёт на core), для `remote:`-сессии запрос форвардится на её backend |
| PATCH | `/api/v2/sessions/:id/optimization` | оба | auth | Частичный патч тех же полей (передаются только изменяемые); `context_optimization` переключает режим целиком (режимы взаимоисключающие), `summarization_keep_tokens`/`compaction_keep_tokens` — хвост дословно в токенах (`0` — без хвоста для суммаризации), `compaction_token_threshold` — порог компактизации в % окна (1..100). Ответ — сериализованная сессия (сводка, без истории); после сохранения публикуется `session.updated` (инвариант 27); для `remote:`-сессии форвардится |
| POST | `/api/v2/sessions/:id/optimization/check` | оба | auth | Проверить триггеры: `{sliding_window, summarization, compression, summarization_pending}`. `compression` — **аддитивно** (ADR-119): `{triggered, reason: 'none'\|'messages'\|'tokens', mode: 'summarization'\|'compaction'\|null, currentTokens?, threshold?, userCount?, limit?}` — единый триггер эффективного режима (компактизация — только `tokens`). Оптимизатор не подключён — фоллбек `{triggered:false}`; для `remote:`-сессии форвардится |
| POST | `/api/v2/sessions/:id/optimization/cancel-summarization` | оба | auth | Снять ожидание суммаризации (`summarization_pending:false`); при подключённом оптимизаторе пересчитывается `can_summarize`, публикуется `session.updated`; для `remote:`-сессии форвардится |
| GET | `/api/v2/sessions/:id/files` | оба | auth (чтение сессии) | **«Файлы сессии»** (`SessionFilesResponse`): `{files: SessionFileEntry[]}` — агрегат по путям из истории сессии (ADR-126 §2, см. блок ниже). Запись — `{path, ops, count, lastAt, actor}`: `path` — относительный POSIX-путь рабочего каталога сессии; `ops` — наблюдавшиеся операции в фиксированном порядке `mentioned` → `read` → `created` → `changed` → `deleted`; `count` — число событий (упоминание/чтение/мутация); `lastAt` — ISO-8601 последнего события (`null` — время неизвестно); `actor` — кто был последним (`'user'` — упоминание в реплике, `'agent'` — текст ответа/тул; `null` — актора нет). Сортировка: `lastAt` по убыванию (`null` — в конце), затем `path` asc. `404 NOT_FOUND` — сессии нет; `403 FORBIDDEN` — нет доступа на чтение |
| GET | `/api/v2/sessions/:id/references` | оба | auth | Ссылки `{references}` |
| POST | `/api/v2/sessions/:id/references` | оба | auth | Добавить ссылку → 201 Идентификатор в теле (`source_session_id`) проверяется на границе (AGENTS.md, инвариант 32): источник должен быть доступен **на чтение** (`403 FORBIDDEN`), существовать (`404`); `remote:` — проверяет удалённая сторона |
| DELETE | `/api/v2/sessions/:id/references/:refSid` | оба | auth | Удалить ссылку → 204 |
| POST | `/api/v2/sessions/:id/messages/merge` | оба | auth | Слить сообщения из другой сессии → 201 Идентификатор в теле (`source_session_id`) проверяется на границе (инвариант 32): чтение источника требует доступа **на чтение** (`403 FORBIDDEN`), отсутствие — `404` (копирование регулируется по `source_range` до мутации) |
| GET | `/api/v2/sessions/:id/notes` | оба | auth | Заметки сессии `{notes}` |
| POST | `/api/v2/sessions/:id/notes` | оба | auth | Создать заметку `{content}` (trim, ≤ `context.stickyNotes.maxChars`) → 201 `{note, notes}` + `context.sticky_note_added`; пустой `content` → 400 `VALIDATION_ERROR`; `notes.length ≥ maxCount` → 409 `LIMIT_EXCEEDED` |
| PATCH | `/api/v2/sessions/:id/notes/:noteId` | оба | auth | Обновить заметку `{content?, disabled?}` → `{notes}` + `context.sticky_note_updated`; `content` длиннее `maxChars` → 400 `VALIDATION_ERROR`; нет заметки → 404 `NOT_FOUND` |
| DELETE | `/api/v2/sessions/:id/notes/:noteId` | оба | auth | Удалить заметку → `{notes}` + `context.sticky_note_deleted` |

> **`GET /api/v2/sessions/:id/secrets` — форма ответа (ADR-036 × ADR-151).** Ответ разделяет **адрес** и **значение**: `{sessionId, placeholders:[{placeholder, source:'vault'|'legacy', secretId?, scope?, projectId?}], secrets}`.
> **`placeholders[]`** — что вообще есть в сессии: `source:'vault'` — плейсхолдер адресует запись единого слоя секретов (ADR-151 шаг 4a; `secretId`/`scope`/`projectId`, значения в документе сессии нет и маршрут его не читает) — как номерной `⟦SYNTH_SECRET_N⟧` из `obfuscationRefs`, так и v2-адрес `⟦SYNTH_SECRET:<адрес>⟧` (ADR-153: форма токена — достаточный признак, даже если ссылки в `obfuscationRefs` нет — тогда `secretId` не отдаётся, а `scope`/`projectId` берутся из самого адреса), `source:'legacy'` — значение лежит в `obfuscationMap` сессии (паттерн-детект, записи в vault нет). Порядок — числовой по номеру плейсхолдера (`⟦SYNTH_SECRET_2⟧` раньше `⟦SYNTH_SECRET_10⟧`).
> **`secrets`** — плейсхолдер → значение. Без параметра — маски (`'•••'`) для legacy-значений и **пусто** для vault-ссылок; реальные значения — только по явному `?with_secrets=1` (принимается и `with_secrets=true`) и **только legacy**: значение vault этот маршрут не раскрывает (он раскрывается в разделе «Секреты» под своим правом — `canUseSecret`).
> **Право не изменилось:** managed — `requirePermission('ADMIN','AUDITOR')`; core (standalone/гибрид) — владелец сессии (`resolveCanRevealSecrets`), иначе `403 FORBIDDEN`; для `remote:`-сессии запрос (вместе с `with_secrets`) форвардится на удалённую сторону — право проверяет она. Сборка ответа — один шов `packages/core/src/server/session-secrets.ts` (`buildSessionSecretsPayload`), одинаковый для core и backend (двух копий формы нет).

> **Событие `session.moved` — эффекты переноса `effects[]` (ADR-142 × ADR-153 §6).** Каждый эффект — `{kind, action, id, name?}`: `kind` — `process`/`subagent`/`terminal`/`timer`/`alarm`/`schedule`/`worktree`/`session` (остановленные/закрытые ресурсы, ADR-142) и `secret` — запись vault, переехавшая вместе с сессией. Для `kind:'secret'` действие — `copied` (в целевом проекте создана копия записи), `reused` (совпал sha256-отпечаток материала — ссылки переиспользуют существующую запись) или `renamed` (имя было занято: копия с суффиксом + перезапись токенов в сессиях); `id`/`name` — **целевого** проекта. `instance`-секреты не копируются (доступны и так). Права инициатора (`use` на исходную запись, `create` в целевом проекте) проверяются **до** первой мутации → `403 SECRET_TRANSFER_FORBIDDEN` без изменений; неудачные сессии — в `failed[]` (`{sessionId, reason}`, без значений). То же событие — в служебном сообщении `session_moved`; журнал — `scope:'vault'`, `reason:'session_transfer'`.
> **`POST /api/v2/sessions/:id/prompt` для дочерней сессии саб-агента (ADR-149; решение владельца).** **Пользовательский ввод в дочернюю сессию запрещён.** Если сессия — ребёнок (`parentId` + `sessionOrigin: 'subagent'`), запрос **не принимается**:
> - пустой `content` → `400 VALIDATION_ERROR` (валидация тела — до запрета по типу сессии);
> - непустой `content` (любой `mode`: `queue`/`steer`/`interrupt`) → `403 SUBAGENT_INPUT_BLOCKED` — **до** любой записи: ни история, ни `pendingMessages`, ни `steerInbox` ребёнка не меняются;
> - в гибриде проверка идёт **до** форвардинга на удалённый backend — запрет решает локальная сторона.
>
> Проверка одинакова для HTTP-роута, WS-кадра `send_message` (ядро и managed-backend) и `POST /api/v2/queue/:sessionId/steer` — общее правило `isSubagentChildSession` (`@itphx/synth-shared`).
>
> **Что остаётся разрешённым.** Указания в ребёнка доставляет **родительский агент** (тул `task`, `delivery: steer|queue`) — этот путь идёт мимо HTTP-роута, через `sessionManager` напрямую. Служебные пути восстановления работают как прежде: `POST /:id/resume-subagent` и `POST /:id/recovery/retry` → `202` (ADR-149/§3). Цикл ребёнка (`engine/tools/task/run-cycle.ts`) разбирает собственную очередь и применяет инъекции на границе шага — без участия HTTP.
>
> Для **не-дочерних** сессий поведение прежнее: 202 `{messageId, mode, position}`, очередь/`steer` через процессор сессии.

> **`@file`-упоминания — путь без `@`, без вклейки содержимого (ADR-126 §2, решение владельца 2027-01-02).** Содержимое файла в сообщение **не читается и не вклеивается** (прежние лимит `≤5 МиБ` и блок `<file path>` отменены). Валидное упоминание — существующий обычный файл в рабочем каталоге сессии (worktree сессии → workspace проекта → default): в тексте сообщения `@path` заменяется на **относительный путь без `@`** (POSIX-разделители, без `./`); хвостовая пунктуация (`@src/a.ts,` → `src/a.ts,`) сохраняется. **Агент сам решает**, читать ли файл через тул (`read_file`). **Невалидное** упоминание (workspace не задан, путь вне периметра, файла нет, путь — каталог) приём **не ломает** — текст остаётся как есть, `400 VALIDATION_ERROR` за `@file` больше не отвечается (причина — только диагностика в логе). Кандидаты — **все** `@`-токены парсера, включая вид `agent` (вид — эвристика по форме: `@Makefile` без `/` и `.` парсер считает агентом, но файл с таким именем всё равно превращается в путь). `metadata.fileMentions` (и `fileMentions` в снимке `message` ответа `202`) — только **валидные** нормализованные пути (относительные POSIX, дедуплицированы, в порядке появления); валидных нет — поля нет. Разрешение делает ядро (`engine/input-surface/file-mentions.ts`) в агентской части сообщения; `/`-команды (у них свои шаблонные `@file`-подстановки, см. [ARCHITECTURE.md](./ARCHITECTURE.md)), сниппеты `#` и секреты `&` — отдельные поверхности.

> **`GET /api/v2/sessions/:id/files` — агрегат «файлов сессии» (ADR-126 §2).** Собирается **серверно из истории** (durable, отдельного хранилища нет; история читается страницами, `metadata`/`content` не тянут весь документ в PostgreSQL). Классификация событий: реплика пользователя — `metadata.fileMentions` и пути из текста реплики, существующие обычным файлом в рабочем каталоге сессии → `mentioned`; текст ответа ассистента (не `hidden`/`ephemeral`) — существующие пути → `mentioned`; тулы — `read_file` → `read`, `write_file` → `changed` (`created` — только при явном признаке нового файла: `metadata.created:true` / `metadata.existed:false`), `edit_file` → `changed`, `delete_file` → `deleted`, `patch` → по `metadata.files[]` (`add` → `created`, `delete` → `deleted`, `rename` → старый путь `deleted` + новый `changed`, прочие → `changed`; фоллбек для старых записей — `args.edits[]`), `save_attachment`/`attach_workspace_file` → `mentioned`. Прочие тулы (`glob`/`grep_files`/`list_directory`/`create_directory`/`execute_shell`/`task` и т.п.) — не файловые операции и молчат. Ошибки тулов (`isError`) событий не дают; один вызов из `metadata.tool_results` шага и из `tool`-сообщения дедуплицируется по id вызова. Служебные `user`-сообщения (steer, уведомления фоновых прогонов, таймеры, сводки) не разбираются. Пути нормализуются к относительным POSIX-путям workspace: абсолютный принимается, только если он внутри workspace, `..` за корень отбрасывается; пути из текста (кап 200 кандидатов на сообщение) учитываются, только если это существующий обычный файл. Каталог сверки — рабочий каталог сессии (`session.worktree.directory` → `project.workspace` → дефолтный каталог, ADR-114). В UI клик по пути/«Открыть» (раздел «Файлы» вкладки «Ссылки» правой панели) открывает preview-вкладку с `session_id` — файл читается от того же рабочего каталога сессии (worktree), а не от `project.workspace` (§5.12). Гибрид: для `remote:`-сессии запрос форвардится на удалённую сторону.
> **Доступ и сортировка.** Маршрут смонтирован **внутрь** приложения сессий под общим prefix-guard (инвариант 16): `GET` — чтение, поэтому сессия читается и **архивная**; чужой — `403 FORBIDDEN`, несуществующая сессия — `404 NOT_FOUND`; проверок доступа в обработчике нет. Порядок в ответе: `lastAt` по убыванию (`null` — в конце), затем `path` asc.

> **Список задач сессии (ToDo) — `/api/v2/sessions/:id/todos*` (ADR-130).** Все операции атомарны под `SessionManager.withLock` (per-session лок); отдельной версии ToDo нет (конфликтов не бывает). Доступ — **единый prefix-guard** сессий: чтение (`GET /:id/todos`) — read-доступ, мутации — write-доступ (владелец/участник проекта с правом изменения/`LEAD`/`ADMIN`); проверок в обработчике нет (инвариант 16). После каждой мутации публикуется `todos.updated` в канал сессии с актуальным списком. Порядок списка — порядок массива; `order` принимает только существующие id (неизвестные игнорируются, не названные пункты дописываются в конец — воскрешения удалённых нет). Текст пункта — Markdown, лимит 4 КиБ (`MARKDOWN_LIMITS.todoContent`); превышение — `400 VALIDATION_ERROR`. Логика — доменный сервис `engine/todo/service.ts`, тот же, что у тулов `todo_*`.
> **Гибрид (ADR-042/ADR-130).** Для удалённой сессии (`remote:<uuid>`) операции **форвардятся** на удалённый backend (метод, путь и тело сохраняются; id без префикса `remote:`). Prefix-guard сессий `remote:`-id пропускает — доступ и валидация решает удалённая сторона. Ответ возвращается как есть (статус + тело), ошибки транспорта — `502 OFFLINE`/`401 UNAUTHORIZED`; гибрид не настроен — `502 REMOTE_UNAVAILABLE`.
> `SessionSettings` MCP/скиллов (ADR-071 §2.4 / ADR-126): `mcpServers`/`mcpDisabledServers`, `skills`/`skillsDisabled` — session-overrides (один тумблер); `mcpDefaultOn`/`skillsDefaultOn` — **снапшот** дефолтов (`project.defaultOn`/системного дефолта) на момент создания сессии, задаётся системой, не перезаписывается сменой дефолта проекта; `undefined` — legacy-режим (см. scope-endpoint'ы §5.17.2).
> **Список сессий и история — постранично (решение владельца, ломающее изменение).** `GET /api/v2/sessions` **всегда** отдаёт сводку сессий **без истории сообщений**: ключа `messages` в DTO нет вовсе (не пустой массив), `prompt_states` в списке тоже нет. Раньше список для `ADMIN`/`LEAD` грузил все сессии **со всей историей** — на инстансах с сотнями сессий это давало пик heap и OOM на входе. Поэтому: список — **страница** `{sessions, total, offset, limit, next_offset}` (массив больше не возвращается), а полная история сессии доступна только постранично в `GET /api/v2/sessions/:id/messages` (`limit` — дефолт 200, максимум 500; `before` — непрозрачный исключающий курсор из `next_before`, не обязательно `seq`). Сводка `GET /api/v2/sessions/:id` и точечные ответы (`POST /`, `PATCH /:id`, `POST /:id/clear`, `POST /:id/fork`) — тоже без `messages`. Очередь (`pending_messages`/`pending_count`), `current_stream`, статус, настройки и счётчики токенов в сводке сохраняются. Обратная совместимость не поддерживается — клиент переходит на форму-объект и постраничное чтение истории.
> **Пагинация списка.** `total` — число видимых сессий (после фильтра видимости и `project_id`); `main_total` — число **основных** (не саб-агентских) сессий в том же фильтре (не зависит от `limit`/`offset`); `next_offset` — курсор следующей страницы (`offset + page.length`), `null` — страница последняя. Нечисловой/отрицательный `limit`/`offset` → `400 VALIDATION_ERROR`; `limit` выше 500 обрезается до 500.
> **Адресная догрузка по группам дерева.** `?project_id=none` — единственный способ выразить «сессии **без проекта**» (пустой параметр = «фильтра нет»); значение `none` не является id проекта и не даёт `REMOTE_UNAVAILABLE` (в гибриде уходит удалённой стороне тем же маркером). Дерево сессий грузит страницы **по проекту** (`?project_id=<id>&limit=100&offset=…`) и лениво — только когда человек просит больше строк в группе: глобальная страница приносила строки всех проектов сразу (росли все группы, а текущая получала только попавшее в страницу). `main_total` считается на сервере и **не зависит от пагинации** — поэтому подпись «Показать ещё N» совпадает с числом реально добавляемых строк. В гибриде `main_total` считается по объединённому (локальные + удалённые) набору.
> **Гибрид: пагинация через границу миров невозможна.** Удалённый список приходит **без** постраничной выдачи (старый сервер отдаёт массив), поэтому сквозной `next_offset` при наличии удалённых сессий — `null`, а `total` — сумма локальной страницы и удалённых сессий. Параметры `limit`/`before` в `GET /:id/messages` пробрасываются удалённому серверу; старый сервер их игнорирует и отдаёт **всю** историю (ограничение гибрида).
> **Видимость `GET /api/v2/sessions` (ADR-089 × PROP-133).** `ADMIN`/`LEAD` — **все** сессии; иначе — свои личные **плюс** сессии **всех проектов, где у пользователя есть роль доступа** (владелец проекта, участник `members` любой роли, грант по группе, режим «всем пользователям»). Сессия **без владельца** видна (паритет с доступом по id). Личные сессии других пользователей не видны. `?project_id=` фильтрует поверх этой видимости. Список проектов-участий считает тот же резолвер доступа, что и `GET /api/v2/projects` (`ProjectRepository.list(viewer)`), поэтому видимость сессий и проектов не расходится; шов общий с подписками хаба — `packages/backend/src/events/visible-session-ids.ts`. **Видимость сессии = видимость проекта:** сессия проекта видна всем, кому виден проект, а право записи определяется ролью (`viewer` — read-only, `editor`/`owner` — обычный ход, инвариант 21).
> **Доступ по id — все `:id`-маршруты ресурса (ADR-089).** Единый prefix-guard `server/session-access-guard.ts` (вешается на `/:id` и `/:id/*` вместе с `requireAuth`; вид доступа `read`/`write` выводится из HTTP-метода), правило: `ADMIN`/`LEAD` — чтение **и** мутация чужой сессии разрешены (осознанное решение продукта; зафиксировано матрицей `routes/session-idor-matrix.test.ts`); владелец сессии / сессия без владельца — всё; участник проекта сессии: **чтение** (`GET`/`HEAD`) — любая роль, включая `VIEWER`, **мутация** — `OWNER`/`EDITOR` (`canEditProjectContent`); роль берётся из единого резолвера доступа к проекту (PROP-133), поэтому `viewer` — read-only (ход не запускается), а `editor`/`owner` — обычный ход; чужой пользователь → `403 FORBIDDEN`; несуществующая сессия → `404 NOT_FOUND`. Коды согласованы по всему ресурсу (для чужого на любом `:id`-маршруте — `403`); явные исключения **managed backend**: `GET /:id/mcp` — владелец|`ADMIN` (ADR-071 §2.4), `GET /:id/secrets` — `ADMIN`|`AUDITOR` (core-версии этих маршрутов для standalone/гибрида живут под общим prefix-guard'ом, а карту обфускации отдаёт право раскрытия — владелец сессии), `GET /:id/export` — маршрут **под** guard'ом (доступ к сессии решает он), а карта обфускации — отдельная привилегия route-level guard'а: владелец сессии|`ADMIN` (остальным читателям, включая `LEAD` и `AUDITOR`, — 200 с очищенным телом; ADR-091 §6, ADR-151 — аудит видит маски, не материал). Хелпер списка — `server/session-visibility.ts` (`isSessionVisible`), скан — `FileStore.listForUserScope`.
> **Scope service-key (ADR-052):** `GET /` и `GET /:id` — `sessions:read`; `POST /` — `sessions:create`; `PATCH /:id`, `DELETE /:id`, `POST /:id/prompt`, `POST /:id/background`, `POST /:id/resume-subagent`, `POST /:id/recovery/retry` — `sessions:prompt`; `GET /:id/prompt|status|stats|messages|permissions` — `sessions:read`. При непустом `allowedProjects` проектная проекция проверяется по `project_id` сессии, иначе `403 PROJECT_FORBIDDEN`.
> **Авто-заголовок сессии (`session.autoTitle`).** Имя новой сессии генерируется **сразу после первого сообщения пользователя** — в начале хода, до ответа ассистента (триггер — подготовка запроса, провайдер уже выбран роутером; LLM-вызов заголовка fire-and-forget — ход не ждёт его, расход учитывается как aux-вызов `agent: 'title'`). Правило попыток (N — число диалоговых реплик пользователя; служебные реплики — steer-инъекции, уведомления фоновых прогонов, сообщения шедулера — не считаются): N=1 и реплика — «chatter» (приветствие/смолток: «привет», «как дела», «ok» и т.п.; без вложений и короче `minSignalChars`) → генерация **откладывается**, LLM не вызывается вовсе, заголовок остаётся `New session`; N=1 и есть сигнал задачи → заголовок по первому сообщению; N=2..`maxAttempts` и заголовок всё ещё дефолтный → заголовок по диалогу (`Original request` + `Recent conversation`, бюджет 8000 символов, обрезка с хвоста); N > `maxAttempts` → авто-имя больше не пытается (доступна ручная регенерация). Счётчик попыток выводится из истории — **состояние не персистится**, правило идемпотентно и переживает рестарт. Фоллбек при ошибке/пустом/слишком длинном ответе LLM — заголовок из **первой реплики с сигналом задачи** (первая непустая строка, ≤ 60 символов, markdown-разметка снята); для chatter-реплики фоллбек не строится — заголовок не меняется. **Пользовательский заголовок не перетирается** (авто-именование переименовывает только дефолтный); дочерние сессии (саб-агенты) не авто-именуются. Настройки — секция `session.autoTitle` (`docs/CONFIGURATION.md`): `enabled`/`deferOnChatter`/`maxAttempts`/`minSignalChars`, env `SYNTH_SESSION_AUTO_TITLE_*`.
> **Ручная регенерация имени — `PATCH /api/v2/sessions/:id {"title": ""}`.** Пустая строка в `title` — не переименование, а запрос пересборки имени **по диалогу**: сервер синхронно генерирует заголовок (LLM-вызов) и перетирает текущий — в том числе заданный пользователем; ответ — DTO сессии (как у обычного PATCH). Пересборка выполняется **вне лока сессии** (LLM-вызов под локом запрещён), остальные поля PATCH применяются как обычно. Собрать имя не удалось (ошибка провайдера, пустой ответ, нет диалога) — **заголовок не меняется**, ответ `200` с прежним именем, событие `session.renamed` не публикуется. При успехе публикуются `session.renamed` (если имя изменилось) и `session.updated`. Непустой `title` — обычное переименование (`session.renamed` + `session.updated`). В UI — пункт контекстного меню сессии «Обновить название». В гибриде тело PATCH проксируется удалённому серверу — регенерацию выполняет он.
> **Контекст хранения инстанса.** Экспорт/импорт проекта (`GET /api/v2/projects/:id/export`, `POST /api/v2/projects/import`) идут через контекст хранения инстанса (`StorageContext`, ADR-096), а не через собственный файловый контекст — на `storage.backend=postgres` видны БД-проекты (спека — §5.8.1).
> **Надёжный «Стоп» — `POST /api/v2/sessions/:id/abort` (ADR-005).** Роут ставит **персистентный** флаг `SessionStatus.cancelRequested` (+ `cancelRequestedAt`) под локом сессии — поэтому отмена срабатывает и когда `currentStream`/cancel-token ещё не установлены (сессия в очереди, в backoff, между итерациями Tool Use), где прежний `orchestrator.cancel` был no-op. При живом стриме дополнительно вызывается graceful `orchestrator.cancel` (публикует `stream.cancelled`, сохраняет частичный ответ); затем `QueueProcessorManager.requestStop` прерывает backoff/активный LLM-вызов и завершает цикл (`_handleStopRequest`: снятие `blocked`/флага/`currentStream`, `stream.cancelled` ровно один раз — без дубля graceful-ветки; **очередь при этом сохраняется целиком** — решение владельца 2026-11-01: «Стоп» останавливает только активный ход). Если обработчика нет, флаг снимается, чтобы следующий запуск не отменился ложно. **Автозапуска обработки после «Стопа» нет:** очередь ждёт явного возобновления — `POST /api/v2/queue/:sessionId/resume` (или новой постановки сообщения, которая поднимает процессор и подхватывает сохранённую очередь). Дополнительно «Стоп» прерывает **только активный ход** (решение 2026-10-31, взамен 2026-10-28; модель opencode): фоновые процессы и фоновые (detached/background) саб-агенты продолжают работу и останавливаются отдельно — `POST /api/v2/processes/:id/stop` (прогон) либо «Стоп» собственной сессии-ребёнка (`POST /api/v2/sessions/<child>/abort`); `BackgroundRunService.stopBySession` из роута больше не вызывается (метод остаётся публичным API сервиса). Блокирующий саб-агент останавливается сам: abort сигнала тула `task` → `run-cycle` видит `isAborted` → `finishAborted`. Ответ — `202 {status:'aborting'}` (см. выше про `?wait=1`); без сессии — 404. В сериализованной сессии (`GET /api/v2/sessions/:id`) поле `status` содержит `cancel_requested` (bool) и `cancel_requested_at` (ISO|null). Гибридная ветка (удалённая сессия) делегирует `remoteClient.abortSession`. **«Стоп» снимает и ожидание подтверждения**: `AbortSignal` хода прерывает `PermissionApprovalManager.waitForDecision` (`{approved:false, cancelled:true}`) — инструмент возвращается сразу, а не висит до ask-таймаута; ход завершается штатной отменой.
> **Две фазы «Стопа» и ответ `202 {status:'aborting'}` (перф длинных сессий).** Дешёвая часть («начало») — персистентный флаг `cancel_requested`, graceful-отмена живого стрима, `requestStop` процессора — выполняется **до** ответа; тяжёлая («после») — снятие флага / `status.queue_stopped` / `queue.stalled` и снятие неприменённых steer-инъекций с возвратом их в очередь — это **записи документа сессии** (на истории в тысячи сообщений — секунды), поэтому без query роут отвечает сразу `202 {status:'aborting'}` и выполняет «после»-фазу за ответом, а её результат доезжает событиями: `stream.cancelled`, `queue.stalled` (или `queue.state` со счётчиками) и следующим `session.updated`. `?wait=1` — прежний синхронный контракт: `200 {status:'aborted', was_running, processor_stopped, queue_stopped, pending}` (так работают инстансный тул `synth_session_stop` и те, кому нужен итог очереди в ответе). Гибридная ветка (удалённая сессия) возвращает `202` удалённой стороны как есть. Ответ 404 («сессии нет») не изменился.
> **Ответ на подтверждение по HTTP — `POST /api/v2/sessions/:id/permissions/:approvalId` (ADR-029/ADR-106 Ф3).** До этого ответить на `permission.asked` можно было только WS-кадром `permission_reply`: клиент на SSE (после auto-fallback WS→SSE) молча терял ответ и инструмент висел до ask-таймаута. Маршрут принимает то же тело (`action: allow|deny|hold`, `once`, `turn_id`, `digest`), проходит через тот же реестр подтверждений (`ApprovalRegistry.claim`) и публикует те же события, что WS-путь. Отличие `hold`: публикуется `permission.hold` (снимается авто-отклонение по таймауту), привязка в реестре остаётся — ответ можно дать позже. Реестр не подключён (Authority выключен/в shadow) — ответ принимается по факту доступа к сессии (прежнее поведение). «Стоп» (`POST /:id/abort`) ожидание подтверждения снимает: `waitForDecision` получает `AbortSignal` хода и резолвится `cancelled` (событие `permission.replied` при этом не публикуется, причина в результате тула — `permission.ask_cancelled`). **Восстановленное ожидание** (`restored: true` в `GET /:id/permissions` — после рестарта инстанса) идёт **отдельной веткой**: `ApprovalRegistry.claim` не вызывается (привязки к восстановленному id нет — реестр в памяти процесса), ответ **фиксирует durable-решение** и не снимает запись — исполнение (`allow`, ровно один раз, с исходным `tool_call_id`) или отказ (`deny`) делает резолвер начала хода, после перепроверки permission-слоя и фильтрации контента (ADR-146); `hold` пишет durable-паузу. Legacy-запись (без `call_id`) — прежнее поведение: `allow` = грант в сессии по снимку `trigger` (для `execute_shell` без `trigger` грант **не выдаётся**, fail-closed).
> **Восстановление полосы подтверждения — `GET /api/v2/sessions/:id/permissions` (ADR-029).** Запрос подтверждения жил только как live-событие: после перезагрузки страницы (в т.ч. после протухшей аутентификации — пользователь ввёл ключ заново) клиент ничего не знал о висящем запросе — карточка подтверждения исчезала, а инструмент висел до ask-таймаута. Эндпоинт отдаёт ожидания сессии (`{permissions: [...]}`) в том же формате, что payload события `permission.asked`, — клиент переиспользует разбор карточки. `asked_at` (ISO-8601) + `ask_timeout_ms` дают дедлайн: остаток таймера клиент считает сам, а просроченный запрос сервер уже отклонил (запись убрана из списка). `held: true` — пользователь нажал «Остановить таймер»: авто-отклонение снято, запрос живёт до ответа, восстановленная карточка таймер не ставит. Ответ/таймаут/«Стоп»/каскадный отказ убирают запись. **Персистентность (ADR-029):** живой реестр ожиданий — в памяти процесса, но его копия лежит в отдельном хранилище ожиданий (`{dataDir}/pending-approvals.json`; PostgreSQL — таблица `pending_approvals`), поэтому после рестарта инстанса ожидания не теряются: они приходят с признаком `restored: true` (таймера после рестарта нет — `held` всегда `true`), а ответ на них применяется как **грант в сессии** (`allow` → allow-правило в `session.settings.permission.rules`), потому что прежний вызов уже нечего будить. Гибрид: для `remote:`-сессии запрос форвардится на удалённый backend (там живёт ожидание).
> **Перевод идущего прогона в фон — `POST /api/v2/sessions/:id/background` (ADR-111 §detach).** Перевод **односторонний**: foreground-вызов `task` (саб-агент) или `execute_shell` продолжается уже как фоновый прогон — со своим `AbortController` и `streamId`, публикацией в родительский стрим отключённой, — а блокирующее ожидание тула просыпается и возвращает модели `tool_result` «переведено в фон»; ход модели продолжается с этого места. Отмена родителя (`POST /:id/abort`) переведённый прогон **не** останавливает: его останавливает только собственный «Стоп» — `POST /sessions/<child>/abort` (саб-агент) или `POST /processes/:id/stop` (шелл). Завершение — обычное уведомление родителя (сообщение в историю + автоход), ровно одно: терминальный переход идемпотентен, вставка — по `background_run_id`; доставка at-least-once (маркер «уведомление не доставлено» через порт хранения). Права — **write** на сессию (граничный guard, инвариант 16): `VIEWER` читает, но не переводит (инвариант 21). В канал сессии-владельца публикуется `process.detached` (§3.2). Ответ — `{detached: [{id, kind, title?}], sessionId}`; прогоны, которые перевести не удалось, идут в необязательном `failed: [{id, kind, code, message?}]` (`BACKGROUND_LIMIT` — исчерпан лимит фоновых прогонов сессии, `DETACH_FAILED` — прочий отказ; остальные прогоны при этом переводятся, пустой `failed` в ответ не включается). UI: «В фон» у running `task`-парта и running `execute_shell`, `ctrl+b` — все блокирующие прогоны активной сессии. Принадлежность прогонов: `execute_shell`/`ssh_exec`/`script_run`, запущенные **саб-агентом**, регистрируются в реестре **его** сессии (`toolExecContext.sessionId = childSessionId`): `POST /sessions/<parent>/background` переводит `task`-прогон целиком (шеллы ребёнка — нет), а шеллы ребёнка переводит `POST /sessions/<child>/background`; дальше работа видна во вкладке «Процессы» (§5.39). **Снятие таймаута (ADR-145).** У шелла перед `adopt` вызывается `ExecBackgroundProcess.retime(0)` — foreground-лимит хода снимается, отсчёт нового срока (если он нужен) начинается от вызова; отказ `adopt` возвращает исходный срок (`retime(timeoutMs)`), точка исполнения без метода `retime` переводить не даёт (`failed[]` с `DETACH_FAILED`, прогон продолжается в foreground). **Живой лог.** Foreground-команда с первой секунды пишет tee в `processes/live/<processId>.log`, поэтому после перевода лог прогона не начинается «с середины»: `adopt` забирает тот же файл (`record.logPath`), префикс не копируется; при обычном завершении и «Стопе» живой лог удаляется. **Авто-detach при вмешательстве пользователя в занятую сессию** (`steer`, `interrupt`, включая прерывание без текста; `mode=queue` прогоны **не** переводит — сообщение просто ждёт завершения хода; оговорки — §3.2) использует тот же механизм и публикует `background.auto_detached` (§3.2). Результат перевода объясняет причину: при авто-detach из-за нового сообщения — `background.detached.process_message`/`background.detached.subagent_message` («из-за нового сообщения пользователя; сообщение будет обработано следом»), при ручном переводе — `background.detached.process`/`background.detached.subagent` («по запросу пользователя»), а агентский запуск (`background: true`) по-прежнему отдаёт `background.started.*`.
> **Контракт приёма — `202 {messageId, mode, position}` (ADR-118 §3).** `POST /api/v2/sessions/:id/prompt` **всегда** отвечает `202` подтверждением приёма: `messageId` — идентификатор принятого сообщения (переданный клиентом `messageId` либо выданный сервером; он же уходит в адресное событие `message.accepted` и в `message.delivered`), `mode` — применённый режим (`queue`/`steer`/`interrupt`), `position` — позиция в очереди (`pendingMessages.length` после постановки) либо `null`, если сообщение очередь не занимает (вмешательство `steer`/`interrupt`) или уже материализовано в истории. **Аддитивное поле `message`** — снимок принятого сообщения **в окончательном виде** (`{id, role, author?, content, parts?, metadata?, created_at}`): `content` — уже с раскрытыми `#`-сниппетами (ADR-126 §4), `parts` — части сообщения, включая медиа-части вложений с серверными id (ADR-115), `metadata` — `snippetExpansions`/`fileMentions` (только валидные пути `@file` — см. блок «`@file`-упоминания»)/`secretRefs`/…; реальные значения секретов — по тому же правилу, что у `GET /:id/messages` (только читателю с правом раскрытия, ADR-036). Зачем: лента рисует реплику человека сразу так, как она записана в историю, а не «как набрана» — иначе раскрытие сниппетов, разметка и миниатюры вложений появлялись только после перечитывания истории в конце хода. Поля нет — старое ядро/отказ постановки: клиент рисует реплику из набранного текста (прежнее поведение). `text/event-stream` в ответе больше **не** возвращается: контракт приёма и контракт наблюдения разведены — ход наблюдается по шине событий (§3.3), обрыв HTTP-соединения клиентом ход не прерывает. Ошибки: `400 VALIDATION_ERROR` (пустой `content`), `429 QUEUE_FULL` (очередь полна), `429 STEER_LIMIT_EXCEEDED` (лимит инъекций хода), `429 BUDGET_EXHAUSTED` (исчерпан **жёсткий** бюджет стоимости/токенов пользователя или проекта, ADR-157; `details{scope, period, limit, used, currency?}`, сообщение в очередь **не** попадает — см. §5.21). **Отключённые провайдер/модель:** `400 PROVIDER_DISABLED` (`details: {provider}`) и `400 MODEL_DISABLED` (`details: {provider, model}`) — эффективная пара (`body.provider/model` → настройки сессии) проверяется по каталогу **до вложений и постановки в очередь** (в очередь ничего не попадает); нет записи в каталоге (`undefined`) — не блокируем. **ACL модели:** `403 MODEL_FORBIDDEN` (`details: {provider, model}`) — пара включена, но недоступна пользователю (§5.10); проверяются **обе** пары — сессии/тела и авторитетная пара агента — тоже до постановки в очередь. Тот же отказ отдают `POST /api/v2/sessions` (создание сессии с парой в `settings`) и `PATCH /api/v2/sessions/:id` при **фактической** смене половины пары (UI присылает `settings` снимком — «эхо» неизменённого поля отказа не даёт). Клиент схлопывает оптимистичную строку с серверной по `messageId`.
> **Предохранитель контекстного окна на приёме сообщения — `409 CONTEXT_WINDOW_EXCEEDED` и `allowOverContext` (ADR-148 этап 5).** До постановки сообщения в очередь выполняется **pre-flight**: оценка объёма промпта (кэш занятости `contextTokens` + символы нового сообщения тем же chars-per-token, что у промпта) сравнивается с `окно модели − резерв на вывод` (`resolveMaxOutputTokens`, резерв считается с `requireReasoning`). Проверка — **единый шов** `engine/context/context-fit.ts` (`assertContextFits`), тот же, что у страховки на старте хода; своих проверок в обработчиках нет (инвариант 16). Блокировка — только при политике `context.windowPolicy: enforce` **и** окне **из каталога** (`ModelConfig.contextWindow > 0`, `windowSource: 'catalog'`), **и** реальном превышении `estimatedTokens > windowTokens − reserveTokens` (строго `>`). Окно-«оценка» (`windowSource: 'fallback'` — справочник известных моделей/`DEFAULT_CONTEXT_WINDOW`) не блокирует **никогда**: максимум предупреждение; при `warn`/`off` блокировки нет. При превышении без флага — **409** с телом `{error: {code: 'CONTEXT_WINDOW_EXCEEDED', message, details: {model?, windowTokens, estimatedTokens, allowLimit, overBy, windowSource}}}`: сообщение **не создаётся**, ход не начинается (история и очередь не меняются). Аддитивное поле тела `allowOverContext: true` — человек принял риск осознанно: сообщение принимается штатным `202` с `metadata.context_override: true`, но **авторетраи такого хода отключены** — первый сбой провайдера терминален, а в durable-записи причины (ADR-150) появляется аддитивное `metadata.retry_suppressed: true` (по нему UI не предлагает «Повторить»). Та же проверка страхует **старт хода** (очередь, `steer`): при блоке LLM не вызывается, в историю пишется durable `execution_stopped reason='context_budget'` (поля `tokens`, `steps`), публикуется сводка сессии, а реплике хода проставляется `metadata.last_error`; при `metadata.context_override` блокировка снята и на старте. Источник, не различающий каталог и справочник (частичный мок), блокировку на старте не даёт — правило прежнее.
> **Гибрид (удалённая сессия).** Локальный core проксирует **только** подтверждение приёма: удалённая сторона ответила `202` — её тело (`messageId`/`mode`/`position`) возвращается как есть, а аддитивное `message` (снимок принятого сообщения, §«Контракт приёма») пробрасывается, если удалённая сторона его прислала — как есть, без пересборки и без валидации полей: политику раскрытия секретов применила сторона-владелец данных; старая удалённая сторона `message` не присылает — клиент деградирует на «текст как набран»; ответ удалённой стороны **4xx** (например `400 PROVIDER_DISABLED`/`MODEL_DISABLED`) пробрасывается как есть — статус + JSON тела, включая `code` и `details` (клиент `RemoteBackendClient` вызывается с `allowHttpError: true`, поэтому не превращает 4xx в `RemoteError('HTTP_400')`; 401 по-прежнему `UNAUTHORIZED`); старая версия сервера ответила иначе (не-4xx не-`202`, свой SSE) — **мягкая деградация**: поток не проксируется, клиент получает `202 {messageId, mode:'queue', position:null}`; гибрид не настроен — `502 REMOTE_UNAVAILABLE`.
> **Режим отправки — `mode` в `POST /api/v2/sessions/:id/prompt` (ADR-104).** Необязательное поле `mode`: `queue` (по умолчанию) — сообщение ждёт окончания текущего хода; `steer` — **вмешательство в активный ход без прерывания генерации**: сообщение встаёт в очередь инъекций (`steerInbox`) и попадает в контекст на ближайшей границе шага (перед следующим LLM-вызовом), персистится как обычная `user`-реплика с `metadata.steer=true`; `interrupt` — **прерывание текущей генерации с продолжением хода**: генерация обрывается (шаг закрывается `step.finished` со статусом `cancelled`, ADR-118), частичный ответ сохраняется отдельной `assistant`-репликой (`metadata.interrupted`), ход **не** завершается и **не** отменяется («Стоп» — отдельный механизм, ADR-005) — сообщение вплетается на ближайшей границе шага, пары `toolUse`/`toolResult` не рвутся. Неизвестное значение `mode` трактуется как `queue`. Ответ в обоих случаях — `202 {messageId, mode, position:null}` (вмешательство очередь не занимает, отдельного стрима нет — идёт стрим текущего хода); активного хода нет — `steer`/`interrupt` работают как `queue` (`position` — позиция в очереди). Лимит — **5 инъекций на ход**; превышение → `429 STEER_LIMIT_EXCEEDED` (публикуется событие `steer.dropped`). То же поле принимает WS-сообщение `send_message` (backend и standalone).
> **Неприменённые инъекции снимаются (ADR-104, решение 2026-10-28; уточнение 2026-10-30).** Очередь вычищается только на границе шага, поэтому при «Стоп» и в конце хода границы уже не будет. `POST /api/v2/sessions/:id/abort` после остановки снимает очередь инъекций; в конце хода (эпилог оркестратора, вне цикла) остаток очереди снимается с `reason:'turn_ended'`. Снятые сообщения **не применяются** в текущем ходе (границы шага больше не будет) и **не попадают в историю** — но и **не теряются**: весь остаток (и ввод пользователя, и уведомления фоновых прогонов) возвращается в обычную очередь `pendingMessages` — маркеры `steer`/`interrupt` снимаются, назначается `stream_id`. Автозапуска хода при возврате нет: при «Стопе» сообщение ждёт пользователя (`POST /api/v2/queue/:sessionId/resume`), при обычном завершении хода очередь продолжается сама. `steer.dropped` публикуется только по тем, кого вернуть не удалось (переполнение очереди). Поле `reason` события — `limit` | `aborted` | `turn_ended`; в событии также `dropped_count` и `i18n`-ключ (`steer.limit_exceeded` / `steer.dropped_aborted` / `steer.dropped_turn_ended`).
> **Порядок применения инъекций (ADR-104, этап 3).** Очередь инъекций — **не строгий FIFO**: применяются сначала инъекции класса `interrupt` (маркер `metadata.interrupt=true`), затем класса `steer`; **внутри класса** порядок FIFO (порядок постановки). Порядок детерминирован и не зависит от момента постановки. При переполнении лимита хода первыми отбрасываются инъекции низшего приоритета (`steer`), лишние публикуются как `steer.dropped`.
> **Контекст терминала — `context` в `POST /api/v2/sessions/:id/prompt` (ADR-132).** Необязательное поле `context` — блок вывода интерактивного терминала, который клиент присылает **вместе с вопросом**: `{terminal_id: string, content: string, cwd?: string, shell?: string, status?: 'starting'|'running'|'exited', lines?: number, truncated?: boolean}`. `content` — сырой вывод, **≤ 32 КиБ (UTF-8)**; `terminal_id` — непустая строка; `lines` — целое ≥ 0; лишние поля игнорируются. Сервер строит из него **служебное** сообщение (`author: 'Terminal'`, `metadata.type = 'background_run_result'`, `kind: 'terminal'`, **`terminal_context: true`** — явный маркер контекста: уведомление о завершении команды в терминале (`kind: 'terminal'`, но **без** маркера) в UI рисуется как фоновый процесс, а не как «Содержимое терминала») с тем же обрамлением `[CONTENT …]` … `[CONTENT END]`, что у `terminal_read` (`[CONTENT terminal=… status=… cwd=… shell=… lines=… bytes=…]`), и кладёт его **перед** вопросом: в режиме `queue` — в историю (`ord` контекста < `ord` вопроса, публикуются `message.added` + `session.updated`), в режиме `steer` при активном ходе — **первым** в `steerInbox` (вопрос следом). Ответ прежний — `202 {messageId, mode, position}`; `messageId` — **вопрос** (id контекста клиенту не возвращается). Ошибки: `400 VALIDATION_ERROR` — невалидный `context` (тип/пустой `terminal_id`/`content` не строка/превышение 32 КиБ/`status` не из списка/`lines` не целое ≥ 0/`truncated` не булево) — **без частичной доставки** (ни контекста, ни вопроса); `400 VALIDATION_ERROR` — `mode: 'interrupt'` вместе с `context` (контекст нельзя вклинить перед interrupt-сообщением: инъекции класса `interrupt` применяются первыми); `429 QUEUE_FULL` — очередь полна, тогда контекст **откатывается** из истории (публикуется `message.deleted`); `429 STEER_LIMIT_EXCEEDED` — вопрос не принят по лимиту инъекций, тогда контекст **снимается** из `steerInbox` (публикуется `steer.dropped`). Без поля `context` поведение не меняется ни в одном режиме. Гибрид: тело пробрасывается удалённой стороне как есть.
> **Ссылки на секреты — `&` в `POST /api/v2/sessions/:id/prompt` (ADR-126 §6 × ADR-153 §2).** Токены `&имя` / `&имя:ключ` резолвятся на приёме, **только в агентской части** текста и **до** раскрытия `#`-сниппетов (токен, набранный человеком, а не тело сниппета); `/`-команда ссылки не резолвит. Токен заменяется **адресом** `⟦SYNTH_SECRET:<projectId>/<name>[:<key>]⟧` (скоуп по умолчанию — `instance`, проектная часть — **id** проекта), ссылка **всегда** пишется в `Session.obfuscationRefs` (точечная мутация метаданных, идемпотентно) — это индекс для переименования, GC и чипов. **Значение не читается:** резолвер работает по метаданным и шву `canUseSecret` (`purpose:'prompt-ref'`, аудит `scope:'vault'`/`action:'use'`), подстановка происходит позже в точке потребления. Порядок поиска: проектная запись **проекта сессии**, затем инстансная; сессия без проекта видит только `instance`; «похожего» поиска нет. Форма токена: имя начинается с латинской буквы (`&5` — цена, `&&` — не токен), внутри code-блока не действует, `\&` экранирует. Аддитивно `metadata.secretRefs: [{name, scope, secretId, key?}]` — диагностика без значения и без токена. Отказы — `400` с `error.code` из `SECRET_REFERENCE_*` и `details: {name, key?, reason?}`: `_NOT_FOUND` (имени нет ни в проекте сессии, ни в инстансе), `_FORBIDDEN` (права/скоуп/`hash`), `_NOT_INITIALIZED` (`pending`), `_REVOKED`, `_EXPIRED`, `_KEY_NOT_FOUND` (ключа нет в `kindSpec.keys`), `_NOT_KV` (`:ключ` у не-`kv`), `_UNAVAILABLE` (слой хранения недоступен); сообщение при отказе не принимается, значения в тексте ошибки нет. Гибрид: тело и метаданные пробрасываются удалённой стороне как есть.
> **Инъекция — ввод в тот же ход, а не ответ пользователя (ADR-104, этап 3).** Инъекция **не отвечает** за пользователя на `permission.asked` и **не отменяет** ожидающее подтверждение прав: ход, стоящий на `ask`, применяет инъекцию на границе шага **после** ответа. Инъекция также **не расширяет права**: в режиме `plan` мутирующий тул остаётся запрещённым (правило `plan.deny` permission-слоя), даже если текст инъекции «разрешает» его.
> **Гибрид: единый контракт режима (ADR-104, этап 3; контракт приёма — ADR-118 §3).** `mode` доезжает до удалённой стороны: HTTP-промпт удалённой сессии (`remote:<id>`) пробрасывает тело как есть, WS-путь локального core передаёт `mode` в запрос удалённого backend'а. Ответ — всегда `202 {messageId, mode, position}` (ADR-118 §3); режим применяет та сторона, которой принадлежит ход. Удалённая сторона старой версии (ответ не-`202`) — мягкая деградация: `202 {messageId, mode:'queue', position:null}`, поток не проксируется. WS-ack отправки по-прежнему несёт `queued` и `mode_applied` (backend и standalone) — это WS-контракт, не HTTP.
> **Ограничения steering (ADR-104).** **UI-переключателя режима нет** (с 2026-10-30): композер во время хода всегда отправляет `queue`, режимы `steer`/`interrupt` доступны только через API/шлюзы (в т.ч. `POST /queue/:sessionId/steer` для уже стоящего в очереди сообщения); в ленте сообщения-инъекции помечаются маркером «вмешательство в ход» (`metadata.steer`), в режиме `interrupt` — маркером «прерывание хода» (`metadata.interrupt`), а прерванная генерация — бейджем «Шаг прерван» (`metadata.status === 'interrupted'`). В гибриде локальный core не вмешивается в ход, который исполняет удалённый backend: режим применяет та сторона, которой принадлежит ход (удалённый backend), а клиент получает в WS-ack, применился ли режим (`mode_applied`); HTTP-ответ приёма (`202 {messageId, mode, position}`) сообщает только применённый режим — `mode`.
> **Архив = read-only (ADR-154 Ф1).** Архивная сессия (`archived_at != null`) читается по праву чтения (в т.ч. `VIEWER` проекта) и **не мутируется**: любой write-метод на `/:id` или `/:id/*` → `409 SESSION_ARCHIVED`. Whitelist — ровно три случая: `POST /:id/fork` (ребёнок активный; **но если проект сессии в архиве — `409 PROJECT_ARCHIVED`**, см. §5.5), `POST /:id/unarchive` (**если проект сессии в архиве — `409 PROJECT_ARCHIVED`**), `PATCH /:id` — **только перенос между проектами** (тело содержит ключ `projectId`/`project_id` и **не содержит других ключей**; любой другой ключ вместе с `projectId` → `409`). Единственная точка — prefix-guard `server/session-access-guard.ts` (инвариант 16); порядок ответов: `404` (нет сессии) → `403` (нет доступа) → `409` (архивная + write вне whitelist) — посторонний не отличает «есть и в архиве» от «нет доступа». Пути пишущих тулов (ToDo, план, журнал проекта) проверяют архив отдельно — это путь движка, не HTTP. Архивные сессии в списках скрыты (`?include_archived=`), у проектов — аналогично (§5.8).

> **Steering дочерней сессии саб-агента (ADR-104 + ADR-111).** **Ввод от человека запрещён**: `POST /api/v2/sessions/<child>/prompt` с любым `mode` → `403 SUBAGENT_INPUT_BLOCKED` (ADR-149, решение владельца; см. блок выше), `POST /api/v2/queue/<child>/steer` → тот же 403. WS-кадр `send_message` в ребёнка → кадр `error` с тем же кодом (ядро и managed-backend). Указания и инъекции в ребёнка доставляет **родительский агент** (тул `task`, `delivery: steer|queue`) — этот путь идёт мимо HTTP-роута, через `sessionManager` напрямую, и запретом не затрагивается: цикл ребёнка (`engine/tools/task/run-cycle.ts`) применяет инъекцию на границе шага — перед следующим LLM-вызовом, в том же ходу (пары `toolUse`/`toolResult` не рвутся). Инъекция персистится в истории ребёнка как обычная `user`-реплика с `metadata.steer=true` и публикуется в канал ребёнка событием `message.delivered` (`message.injected` удалён, ADR-118); превышение лимита — событие `steer.dropped` в канале ребёнка, ход не падает. Очереди родителя и ребёнка изолированы: инъекция в очередь родителя не попадает в ход ребёнка и наоборот (проверка — `packages/core/src/queue/steering-subagent.test.ts`).
> **Вопросы и рестарт (ADR-112).** Ожидание ответа на вопрос живёт в памяти процесса: после рестарта незавершённые вопросы помечаются `cancelled` с причиной `interrupted`, ход не возобновляется (как и прочие паузы tool-loop). Сама запись вопроса рестарт переживает (журнал в `QuestionRepository`). По умолчанию вопрос ждёт ответа **без таймаута** (`questions.timeoutMs = 0`); срок ожидания задаёт тул `question` (`timeout` — **в секундах**, 300…86 400; не рекомендуется: ожидание обрывается).
> **Вложения ответа — `step.finished.attachments` (ADR-115 × ADR-118, outbound).** Медиа-части **финального** шага (`image`/`audio`/`video`/`file`) уходят в `step.finished` аддитивным `attachments?: Array<{sha256, mime, size, name?}>` — та же форма, что была у удалённого `stream.done.attachments` (ADR-118 §4); без медиа-частей поля нет. Байты шлюз забирает по sha: `GET /api/v2/attachments/:sha256` (§5.6.1) — доступ к сессии ему не нужен. Форма поля, источник и коды раздачи — §5.6.1.

> **Лимит шагов основного агента — `step_limit_reached` (2026-10-30).** Если ход завершился **исполненным** шагом-лимитом (`AgentDefinition.maxSteps`, механика opencode: обычный шаг, `tool_choice: 'none'`, инструкция «только текст» — синтетическим assistant-префиллом), финальное assistant-сообщение несёт `metadata.step_limit_reached: true` (паритет с саб-агентом `task`); отдельного поля события больше нет — прежнее `stream.done.step_limit_reached` удалено вместе с событием (ADR-118). Если модель не дала текстового отчёта, подставляется текст ключа `session.steps_limit` (`{limit}`, «Лимит шагов исчерпан…»), а `status` ответа становится `limit` (прежний посторонний `session.max_iterations` в этой ветке основного цикла больше не используется — он остался у шагов пайплайнов). Поля аддитивные: без шага-лимита их нет.

> **Подтверждение приёма — `202` + `message.accepted` + `queue.state` (ADR-118, замена `message.queued`).** Событие `message.queued` удалено без dual-emit (оно утекало текст и автора в канал сессии). Подтверждение приёма теперь: HTTP-ответ `202 {messageId, mode, position}` и **адресное** событие `message.accepted` (те же поля; `recipient` = `userId` отправителя); состояние очереди — `queue.state` (только счётчики `pendingCount`/`steerCount`, §3.3). `messageId` совпадает с id принятого сообщения: клиент передаёт его в HTTP-теле (`messageId`) или в WS-кадре `send_message` (`stream_id`/`messageId`), сервер использует его как id pending-сообщения — поэтому оптимистичная строка очереди и серверное событие схлопываются по id. WS-ack отправки резолвится кадром `queued` **или** `message.accepted`; нет подтверждения за 30 с — отправка считается **неподтверждённой** (`{confirmed:false}`, не ошибка): сообщение остаётся в очереди сервера, клиент сверяет её через `GET /sessions/:id`; кадр `error` — ошибка отправки.

> **Прогресс саб-агента — дельты (`subagent.progress`, 2026-10-30).** Событие несёт аддитивные `content_delta`/`reasoning_delta` — приращение с прошлой публикации, а **не** накопленный текст (прежние поля `content`/`reasoning` убраны); пустые дельты не публикуются, суммарный объём дельт на прогон ограничен 200 000 символов (дальше прогресс не публикуется — итоговый отчёт приходит обычным сообщением и не страдает). Старое ядро (гибрид с другой версией) может присылать накопленный текст в `content`/`reasoning` — клиент вычитает уже известный префикс, поэтому блок прогресса не задваивается; незнакомые поля клиент игнорирует.

> **DTO сессии — `current_stream` (ADR-118 §10).** В сериализованной сессии (`GET /api/v2/sessions/:id`, `GET /api/v2/sessions`) объект живого хода — `current_stream`: `{stream_id, message, agent_role, cancelled, turn_id}`. Поле **`turn_id`** (`turn_…` — идентификатор активного хода) — **аддитивное**: `null`, когда хода нет. Оно нужно клиенту, чтобы **восстановить ход после перезагрузки страницы**: id хода берётся из `current_stream.turn_id` (fallback — `turn_id` последнего сообщения сессии, затем legacy `current_stream.stream_id`); `stream_id` (`stream-…`) — **не** id хода (с ним live-сообщения получали `turn_id = stream-…`, а история — `turn_…`, и блок хода рвался на два). Значение персистится вместе с ходом (файловое хранилище — поле `turn_id` в `current_stream`; PostgreSQL — тот же JSONB-документ), поэтому живой ход опознаётся тем же id и после рестарта сервера.

> **DTO сессии — `current_stream.live` (ADR-118 §5).** Аддитивное поле живого хода — снимок **текущего (стримящегося) шага** на момент ответа: `{message_id, step_index, turn_id, content, reasoning, parts, updated_at}`; `null`, когда шаг не стримится (закрыт/ещё не начался) или снимок относится к другому `stream_id`. Живёт в памяти ядра (не персистится), снимается на `step.finished`; `parts` — те же части, что в `part.delta`/`part.updated` (детерминированные id), поэтому клиент мержит их без дублей. Нужен, чтобы **открыть сессию посреди хода и увидеть всё до текущего момента**, не дожидаясь следующей дельты (переключение вкладок, перезагрузка страницы, второй клиент).

> **DTO сессии — `activity` (idle | busy | retry).** Аддитивное поле сериализованной сессии (`GET /api/v2/sessions/:id`, `GET /api/v2/sessions`) — **серверный статус активности**: `{type: 'idle'}` | `{type: 'busy', turnId: string\|null, streamId: string\|null}` | `{type: 'retry', attempt: number, maxRetries: number, retryAt: string, error?: string, streamId: string}`. Приоритет: **retry > busy > idle**. `busy` — идёт ход (`current_stream`) либо сессия заблокирована (`status.blocked`); `retry` — LLM-вызов упал с восстанавливаемой ошибкой, процессор ждёт backoff (`attempt`/`maxRetries` — номер попытки и предел, `retryAt` — ISO-время следующей попытки, `error` — текст последней ошибки). Состояние ретрая **персистентно** (файловое хранилище — поле `retry`; PostgreSQL — jsonb-колонка `sessions.retry`, миграция `030`), поэтому после reload/restart клиент видит «повтор», а не «пусто»; снимается при новом `stream.start`, успехе, терминальной ошибке и отмене/сбросе очереди.

> **DTO сессии — `status` (ADR-005, ADR-150).** Объект `status` сериализованной сессии (`GET /api/v2/sessions/:id`, `GET /api/v2/sessions`) несёт runtime-состояние: `blocked` (`string\|null` — причина блокировки), `cancel_requested` (bool) + `cancel_requested_at` (ISO\|null) — запрос «Стопа» (`POST /sessions/:id/abort`), `queue_stopped` (bool) + `queue_stopped_at` (ISO\|null) — обработка очереди остановлена осознанно («Стоп» при непустой очереди, `queue.stalled`; автозапуска после рестарта нет — возобновление `POST /queue/:sessionId/resume`) и `last_turn` (см. ниже). Все поля аддитивные: без них клиент работает как прежде. Поле «идёт ли ход» живёт не здесь, а в `activity` (`idle`/`busy`/`retry` — блок выше).

> **DTO сессии — `status.recovery` / `status.recovery_exhausted` (ADR-149).** `recovery: {attempts: number, attempts_at: string[], last_at: string\|null} \| null` — durable-счётчик автовосстановления прерванных ходов (`status.recovery` записи сессии; `null` — попыток не было). `recovery_exhausted: boolean` — «автовосстановление запрещено бюджетом»: единственный источник истины — `evaluateRecovery` (`engine/sessions/recovery.ts`), то есть `autoResume:false`, исчерпаны попытки на ход или сработал детект crash-loop. Поле аддитивное: сайт, не передавший бюджет в сериализатор, отдаёт `false` (клиент просто не покажет действие). Потребитель — действие «Повторить восстановление» (`POST /sessions/:id/recovery/retry`, сбрасывает счётчик): показывается, когда ход терминализирован и бюджет исчерпан. `reason` отказа в DTO не отдаётся — только факт; подробности — `synth_session_inspect` и журнал `execution_stopped` (ADR-150).

> **DTO сессии — `status.last_turn` (ADR-150).** `{outcome: 'completed'\|'error'\|'limit'\|'stopped'\|'cancelled', reason?: StopReason, at: string} | null` — **durable-исход последнего хода**, чтобы списки (сводки без истории) знали, чем закончился ход. Записывается точечной мутацией метаданных (`touchUpdatedAt: false` — служебная отметка не «оживляет» сессию в списках) финализатором хода (`packages/core/src/engine/orchestrator/last-turn.ts` → `recordLastTurn`) и обработчиком терминальной ошибки провайдера (`engine/orchestrator/errors.ts`). `reason` — конкретная причина из union'а `engine/stop-reason.ts` (`provider_error`, `steps_limit`, `context_budget`, `budget_exhausted`, `stopped_by_user`, `denied`, `empty`, `output_limit`, `internal`, `restart`, `orphaned`), есть только если известна. На старте **нового** хода значение **не сбрасывается** (его перезапишет следующий финализатор), поэтому клиент показывает цвет только когда `activity.type === 'idle'`: идёт ход или бэкофф — исхода «сейчас» ещё нет. `null` — ход ни разу не завершался (legacy-сессия) либо backend старше поля. Потребитель — левое дерево UI (`packages/ui/src/lib/sessionBadgeState.ts`: `error` — красное название, `completed` — зелёное, `limit`/`stopped`/`cancelled` — нейтраль).

> **Причина остановки `budget_exhausted` — мягкий бюджет стоимости/токенов (ADR-157).** Бюджет проверяется на **границе шага** (перед сборкой запроса к провайдеру) и ход **не рвёт**: при превышении модель получает отдельным сообщением запроса (не в историю) уведомление «бюджет исчерпан, заверши работу», а после финала хода пишутся два durable-факта — `execution_stopped reason='budget_exhausted'` (ADR-150; поля `limit`, `budgetScope:"user"|"project"`, `budgetPeriod:"day"|"month"`, `budgetUsed`, `budgetCurrency?` — валюта только у денежного порога) и `status.queue_stopped` + `status.queue_stopped_at` (точечная мутация без `touchUpdatedAt`). Смысл пары: `last_turn.reason`/`outcome='limit'` объясняет, чем закончился ход, а `queue_stopped` не даёт очереди запускать следующие ходы, которые заведомо не пройдут лимит, — снимает остановку человек (`POST /api/v2/queue/:sessionId/resume`) или новый ввод. Жёсткий режим на **новом** запросе даёт не эту причину, а отказ приёма `429 BUDGET_EXHAUSTED` (см. §2 и §5.21). Восстановление и ремонт (`metadata.resumed`) лимитом не блокируются: это доигрывание уже принятого, а не новый расход.

> **DTO сессии — `pending_approvals` (ADR-029).** Аддитивное поле сериализованной сессии (`GET /api/v2/sessions` — в каждой записи страницы, `GET /api/v2/sessions/:id`) — **число неотвеченных запросов подтверждения прав** сессии (`0` — ожиданий нет). Нужно дереву сессий: метка «ждёт подтверждения прав» после **перезагрузки страницы** приходит из этого поля (живой стор клиента в этот момент пуст — событие `permission.asked` уже прошло). Счётчик — из реестра ожиданий (живые + восстановленные после рестарта инстанса); считается **один раз на запрос** (один проход по реестру ожиданий подтверждений), а не на каждую сессию страницы. Ответ пользователя, истёкший таймаут, отмена хода («Стоп») и каскадный отказ уменьшают счётчик. **Персистентность (ADR-029):** живой реестр ожиданий — в памяти процесса, но его копия лежит в отдельном хранилище ожиданий (`{dataDir}/pending-approvals.json`; PostgreSQL — таблица `pending_approvals`), поэтому после рестарта инстанса счётчик **не обнуляется** — ожидание приходит как восстановленное (`GET /:id/permissions` → `restored: true`). Для `remote:`-сессии поле приходит от удалённого backend (там считается свой счётчик).

> **DTO сессии — `context_usage` (ADR-119).** Аддитивное поле занятости контекстного окна: `{tokens: number, limit: number, estimated: boolean}`. `tokens` — оценка объёма контекста **после** учёта компактизации (тот же счётчик `estimatePromptTokens`, что триггерит авто-сжатие — после сжатия индикатор уменьшается сразу), `limit` — окно модели, `estimated: true` — окно модели неизвестно, взята фолбэк-оценка (200 000 токенов). Поле считается **только для одной сессии**: detail `GET /api/v2/sessions/:id` и точечные ответы (`POST /`, `PATCH /:id`, `POST /:id/clear`, `POST /:id/fork`); в **списочных сводках** `GET /api/v2/sessions` его нет (оценка линейна по истории — считать её для каждой сессии списка дорого). Источник значения — **кэш записи сессии** (`contextTokens`/`contextWindow`, ADR-148 этап 5): его пишут финализация хода и успешная компактизация (`POST /:id/context/compact`), иначе сериализатор считает по истории. **При фактической смене `settings.model`/`settings.provider` (`PATCH /:id`) кэш пересчитывается** — `estimatePromptTokens` по новым настройкам плюс окно новой модели, — поэтому `context_usage` в ответе `PATCH /:id` уже относится к **новой** модели (удаление кэша сделало бы pre-flight слепым ровно после смены модели); «эхо» того же значения пересчёта не запускает (история не читается вовсе). То же при авто-переключении модели на фоллбек (очередь/саб-агент).

### 5.5.1 Скрипты проекта — `/api/v2/sessions/:id/scripts*` (оба, ADR-126 §5)

Реестр объявленных скриптов проекта и их запуск (`!`-запуск, ADR-126 §5). Скрипт —
**декларация** (`{project.workspace}/.synth/scripts/<name>.md`), а не исполняемый файл:
интерпретатор и аргументы — данные декларации. Источники и приоритет — project >
`{dataDir}/scripts` > `config.scripts.paths`; формат frontmatter и секция конфигурации —
[docs/CONFIGURATION.md](./CONFIGURATION.md) §«Скрипты проекта».

| Метод | Путь | Сборка | RBAC | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/sessions/:id/scripts` | оба | auth (чтение сессии) | Реестр скриптов: `{scripts: ScriptSummary[]}`; `?diagnostics=1` добавляет `diagnostics` (уровень/код/сообщение/путь — по каждой найденной проблеме: `shadowed`, `untrusted`, `invalid-frontmatter`, `undeclared-executable` и др.). Элемент сводки: `{name, description, origin ('project'\|'instance'\|'config'), argumentHint?, available, unavailableReason? ('trusted' — недоверенный каталог), trusted}`. Скрипт из недоверенного каталога **виден** (`available:false`), но не запускается; скрипт, запрещённый `permission.rules.script = deny`, **скрыт** |
| GET | `/api/v2/sessions/:id/scripts/:name` | оба | auth (чтение сессии) | Декларация скрипта: `{...ScriptSummary, run, shell, cwd?, args, timeout?, requires?, file, body}` (`timeout` — **в секундах**, 1…86 400; по умолчанию 86 400) — `file` — путь **относительно** источника (workspace проекта / каталог данных / каталог конфигурации), абсолютные пути наружу не отдаются; `body` — тело декларации (описание действия; в системный промпт не уходит). Нет скрипта (или он скрыт правилом прав) → `404 SCRIPT_NOT_FOUND` |
| POST | `/api/v2/sessions/:id/scripts/:name/run` | оба | auth (**write** сессии) | Запуск скрипта: тело `{arguments?: string}` (строгая схема — неизвестное поле → `400 VALIDATION_ERROR`; строка аргументов ≤ 10 000 символов) → **`202`** `{run_id, process_id, log_path, status:'running'}`. Запуск всегда **фоновый** (ADR-113): лог — `processes/<runId>.log` в blob-хранилище, чтение — `GET /api/v2/processes/:id/logs`, остановка — `POST /api/v2/processes/:id/stop` (§5.39) |

Коды ошибок запуска (`ScriptError` → HTTP — единая таблица в
`packages/core/src/server/routes/session-scripts.ts`):

| Код | HTTP | Когда |
|---|---|---|
| `SCRIPT_NOT_FOUND` | 404 | Скрипт не объявлен (или скрыт правилом прав) |
| `SCRIPT_UNTRUSTED` | 403 | Каталог источника недоверенный (project-trust гейт, ADR-126 §9) |
| `SCRIPT_DENIED` | 403 | `permission.rules.script = deny` для этого имени |
| `SCRIPT_ARGS_NOT_ALLOWED` | 409 | Скрипт не принимает аргументов (`args: false`), а аргументы заданы |
| `SCRIPT_ARGS_INVALID` | 400 | Аргументы не разобрались (незакрытая кавычка/висячий escape) |
| `SCRIPT_CWD_OUTSIDE` | 400 | `cwd` декларации вне периметра сессии (или у сессии нет рабочего каталога) |
| `SCRIPT_BACKGROUND_DISABLED` | 503 | Фоновое исполнение недоступно в текущем режиме исполнения (старый исполнитель) |
| `VALIDATION_ERROR` | 400 | Некорректное тело: неизвестное поле, `arguments` длиннее 10 000 |
| `SCRIPTS_UNAVAILABLE` | 404 | Контур скриптов недоступен в этой сборке (нет сервиса — деградированное хранилище) |
| `SCRIPT_AUDIT_FAILED` | 503 | Не удалось записать аудит исполнения (`security.commandAudit`) — запуск не выполняется |

> **Права и поведение.** Чтение (`GET /scripts`, `GET /scripts/:name`) — доступ к сессии
> на чтение; **запуск** — уровень записи: в managed участник проекта с ролью `VIEWER`
> получает `403 FORBIDDEN` (`EDITOR`/`OWNER` — могут; инвариант 21). Проверки доступа —
> **на границе** (единый prefix-guard сессий), в обработчиках их нет (инвариант 16).
> Правило `permission.rules.script` (allow/deny/ask + glob по имени, как
> `permission.rules.skill`): `deny` **блокирует запуск и скрывает** скрипт (и в HTTP, и
> в тулах `script_list`/`script_run`); `ask` человеческий запуск **не блокирует** — человек
> сам инициировал действие, `ask` защищает агентские вызовы. Правила сессии
> (`session.settings.permission`) важнее инстансных.
>
> **Гибрид (ADR-042).** Для `remote:`-сессии все три запроса **форвардятся** на удалённый
> backend — реестр скриптов и права живут в его мире; форвард — до локальной обработки
> (права и валидация решает удалённая сторона), ответ возвращается как есть.
>
> **Аудит (ADR-136).** Запуск пишет запись `script.run` в журнал исполнений команд
> (`security.commandAudit`) — только метаданные: имя скрипта, cwd, число аргументов,
> origin. Сами аргументы не пишутся; ошибка записи блокирует запуск.

**`!`-запуск в промпте.** `!name [args]` — **первый непробельный токен** обычного сообщения
(`POST /api/v2/sessions/:id/prompt`); в середине текста `!` — обычный символ, а токен в
блоке кода не распознаётся. Резолвится **в ядре** (ранняя фаза оркестратора, рядом с
`/`-командами и `$`-скиллами), поэтому CLI, гибрид и шлюзы видят одно поведение. Ход LLM
**не запускается**: ответ — локальное эфемерное сообщение (`metadata.command = true`,
`commandName: "!name"`, `commandArgs`, `metadata.script` — имя скрипта); реплика пользователя
помечается `metadata.commandPrompt` и не уходит в историю обычным текстом. В plan-режиме
запуск запрещён. Из **внешних каналов** (`metadata.principal_id`/`chat_key`/`thread_key`,
шедулер) `!` **не исполняется** — это действие человека в UI.

### 5.5.2 Глобальный поиск — `/api/v2/search` (оба)

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/search` | оба | auth (scope `sessions:read`) | **Глобальный поиск** (серверный, on-demand, без индекса): `?q=` (термины через пробел, каждый ≥ 3 символов, все AND, без регистра; пусто → `400 VALIDATION_ERROR`), `?scope=project\|all` (дефолт `all`; `project` требует `project_id`, иначе `400 VALIDATION_ERROR`), `?project_id=`, `?limit=` (дефолт 20, максимум 100 — на категорию). Ищутся: проекты (имя/описание), сессии (заголовок), сообщения (реплики людей и текст ответов агента — как в `GET /sessions/:id/messages/search`). Ответ: `{projects: [{id, name, description, match_count}], sessions: [{id, title, project_id?, updated_at, match_count}], messages: [{session_id, session_title?, project_id?, message_id, seq, role, author?, created_at, snippet, match_count}], has_more}`. Видимость — как у списков (`GET /sessions`, `GET /projects`): `ADMIN`/`LEAD` — все, иначе свои + проекты-участия; `service-key` — проекция `allowedProjects` (инвариант 21). Архивные и саб-агентские сессии в выдачу не попадают. `has_more` — `true`, если хоть одна категория обрезана лимитом |

### 5.6 Messages — `/api/v2/messages`

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| POST | `/api/v2/messages/:sessionId/batch` | оба | auth | Пакетная операция по `id`: `{action: pin\|toggle\|delete, messageIds: string[], state?}` → `{results: [{messageId, success, state?}]}` (неизвестный id — `success: false` в своей строке); пустой/невалидный `messageIds` → `400 INVALID_MESSAGE_IDS`, неизвестное действие → `400 INVALID_ACTION` |
| PATCH | `/api/v2/messages/:sessionId/:messageId/toggle` | оба | auth | Переключить `disabled`. Отключение **user**-реплики выключает весь её ход: assistant/tool/error до следующей user-реплики не уходят в LLM (system-state и summary остаются); отключённый assistant с `toolCalls` подавляет свои tool-результаты |
| PATCH | `/api/v2/messages/:sessionId/:messageId/pin` | оба | auth | Переключить `pinned` |
| DELETE | `/api/v2/messages/:sessionId/:messageId` | оба | auth | Удалить сообщение |
| POST | `/api/v2/messages/:sessionId/:messageId/retry` | оба | auth | Отключить сообщение с найденного `id` и далее, очистить очередь и вернуть текст `{content, success: true}` |
| GET | `/api/v2/messages/:sessionId/:messageId/debug` | оба | auth | Отладочные данные сообщения; ответ дополнительно содержит `message_id` |

> **Служебные поля reasoning наружу не отдаются (ADR-117).** `reasoningSignature` (подпись
> Anthropic thinking-блока) и `reasoningRedacted` (opaque-данные `redacted_thinking`) — **legacy-поля**
> сообщения; актуально подпись хранится **на каждом блоке reasoning отдельно** (`Part.metadata
> {signature?, redacted?}`, в LLM-контракте — `reasoningBlocks`, коммит `91be3f89`). Персистятся
> (файловый store и PostgreSQL, миграция `028-message-reasoning-signature`; `serializePart`/
> `deserializePart` сохраняют `metadata` части), но в публичный ответ (`GET /sessions/:id/messages`,
> события `message.added`/`session.updated`, экспорт сессии) **не попадают**: это данные протокола
> провайдера, нужные только для реплея истории в API Anthropic. Поле `reasoning` (текст рассуждений)
> отдаётся как раньше; строковый `content` при наличии `parts` собирается **без** reasoning-блоков
> (legacy-сообщения без `parts` — прежнее поведение).

> **Модель хода в DTO (ADR-118 §1/§2).** Сообщение в `GET /sessions/:id/messages`, `GET /sessions/:id` и событиях несёт аддитивные поля: `ord` — монотонный порядок записи в историю сессии (выдаётся при материализации, **не** перенумеровывается при вставке/удалении; по нему клиент упорядочивает ленту), `turn_id` — идентификатор хода, `step_index` — индекс шага внутри хода (0-based; у `user`-реплик не задан), `status` — `streaming`\|`completed`\|`cancelled`\|`error` («финал» = смена статуса, а не новый объект). `seq`/позиция остаются позиционными (`§«Порядок и идемпотентность»` ADR-118), `index` в DTO — позиция в массиве для существующих потребителей.

> **Финал хода = последний шаг (ADR-118 §1).** Содержимое сообщений хода устроено так:
> - **Финальное** assistant-сообщение хода несёт текст и reasoning **только последнего шага** — не сводку всего хода: тексты и рассуждения прошлых шагов лежат в сообщениях **своих** шагов, а в финале повторялись бы (дубли в ленте).
> - **Tool-вызовы и их результаты** — в сообщении **своего** шага: `metadata.tool_results` (в DTO — поле `tool_calls`). В финальном сообщении их нет — карточки инструментов рисуются в своих шагах, а не задваиваются в конце хода. То же правило действует и для **дочерних** сессий саб-агента в новых прогонах: шаг ребёнка несёт свои `metadata.tool_results`, а финальный отчёт — только текст и reasoning последней итерации (старые записи дочерних остаются монолитными — миграции нет; `result.metadata` тула `task` в родителе по-прежнему несёт сводку `tool_calls`/`reasoning_blocks`/`intermediate_text_blocks`).
> - `metadata.intermediate_text_blocks` (тексты промежуточных итераций) для сообщений хода (у которых задан `turn_id`/`step_index`) **больше не пишется** — поле сохранилось только в старых (legacy) сообщениях, созданных до ADR-118.
> - **`usage` сообщения = расход ровно своего вызова провайдера (шага).** У хода из N вызовов LLM — N assistant-сообщений, каждое со своим `usage` (у финального — расход **последнего** вызова, не сумма); **сумма usage сообщений хода = расход хода**. `step.finished.usage` — расход **своего** шага (сумма по шагам = расход хода, метрики Prometheus не меняются), `metadata.cost_*` сообщения — стоимость его собственного usage. Счётчики сессии (`Session.inputTokens`/…) и роллап `usage` аналитики — одна запись на ход (`requests=1`/`messages=1`) по сумме шагов (`turnUsage`); **инвариант: сумма usage assistant-сообщений + aux-вызовы = счётчики сессии** (aux — title, QA self-check, fork-summary, derive вложений, отклонённые вызовы micro/decision: они пишут `requests=1` **без** `messages`; микро-ответ — запись **сообщения**: `requests=1`, `messages=1`, `model=micro:<taskClass>`). `metadata.step_duration_ms` — длительность **своего** вызова (TPS), `metadata.duration_ms` — длительность хода (аналитика/отчёты). Провайдерская стоимость — `TokenUsage.cost` (аддитивно, приоритетнее каталога, `0` достоверен, breakdown — нули; разные валюты не складываются). Бэкфилл `analytics rebuild` группирует usage по ходу (`turn_id` → `metadata.stream_id` → id), `interrupted`-сообщение — отдельная запись, `tool_chain`-шаги включаются. Расход сабагентов (`metadata.subagents`) считается отдельно. **Старая история не мигрируется:** у ходов, записанных до этой семантики, `usage` финала — сумма хода, а сообщения шагов без `usage`.
> - **Шаг-лимит** (`AgentDefinition.maxSteps`) не создаёт отдельного сообщения: это **ещё один обычный шаг** цикла (инструменты остаются в запросе, `tool_choice: 'none'`, инструкция «только текст» — синтетическим assistant-префиллом), поэтому в истории хода не появляется лишнего второго сообщения (см. §5.5 «Лимит шагов основного агента»).
> - **Уже записанные ходы** (созданные до этого правила) чинит разовая идемпотентная миграция `migrations.message-stream-v2-step-parts` (`schemaVersion` 3, ADR-118 §«Миграция и откат»): reasoning и `metadata.tool_results` финала старого вида переносятся в сообщения своих шагов (`tool_results` — слиянием по `id` вызова), `intermediate_text_blocks` удаляется, у шагов с видимым содержимым/вызовами снимается `tool_chain`. Доступ по API не меняется; повторный прогон — no-op.

> **Адресация мутаций — только по `id` (ADR-118 §7).** `PATCH /messages/:sessionId/:messageId/{toggle,pin}`, `DELETE /messages/:sessionId/:messageId`, `POST /messages/:sessionId/:messageId/retry`, `GET /messages/:sessionId/:messageId/debug` и `POST /messages/:sessionId/batch {messageIds[]}` адресуют сообщение его **идентификатором**. Сообщение ищется по `id` под per-session локом; не найдено → `404 NOT_FOUND` (в `batch` — строка `{messageId, success: false}`), пустой/невалидный `messageIds` → `400 INVALID_MESSAGE_IDS`. Фоллбека на позицию/число в истории **нет** — это осознанное ломающее изменение контракта (раньше путь нёс `:index`). UI адресует и отдельные мутации, и пакетные операции по `id` (`data-message-id`).

### 5.6.1 Вложения сообщений — `/api/v2/sessions/:id/attachments*` (оба, ADR-115)

Мультимодальный ввод ([ADR-115](./arch_decisions/adr-115-multimodal-input.md)): файл загружается
отдельным запросом, в сообщение попадает **ссылка** на объект blob-хранилища (`blobPath`), а байты
раздаются через API (не прямой ссылкой на файл). Байты лежат на томе (`{dataDir}/blobs`, content-addressed),
учёт ссылок — `blob_refs` ([ADR-116](./arch_decisions/adr-116-instance-state-and-blob-ports.md);
устройство — [ARCHITECTURE.md](./ARCHITECTURE.md) §«Слой хранения»). Лимиты — секция `attachments`
([CONFIGURATION.md](./CONFIGURATION.md) §«Вложения сообщений»).

| Метод | Путь | Сборка | RBAC | Назначение / req-resp |
|---|---|---|---|---|
| POST | `/api/v2/sessions/:id/attachments` | оба | auth + **запись** сессии (prefix-guard) | **multipart** (`multipart/form-data`, поле `file`) **или raw-body** (любой другой `Content-Type` — тело запроса и есть файл; имя — `?name=` или `x-file-name`) — **один файл за запрос** → **201** `{id, blobPath, sha256, mime, size, name?}` |
| GET / HEAD | `/api/v2/sessions/:id/attachments/:partId` | оба | auth + **чтение** сессии (prefix-guard) | Байты вложения: `200` (поток), `206` при `Range`, `304` при совпадении `ETag`, `416` при некорректном диапазоне; `HEAD` — те же заголовки без тела. `?variant=thumb` — серверная миниатюра JPEG (см. ниже) |

**Ответ загрузки.** `id` равен `blobPath` — путь объекта `attachments/<sha2>/<sha256>`; адресация
content-addressed, поэтому повторная загрузка тех же байтов возвращает тот же путь (дедуп).
`sha256`/`size` — по **оригинальным** байтам: в blob хранится оригинал (скачивание через API и
материализация в workspace отдают его), а метаданные (EXIF/IPTC/XMP у JPEG, `eXIf`/текстовые чанки
у PNG) срезаются **только на границе отправки провайдеру** (гидратация вложений и aux-вызов) —
см. [ADR-115](./arch_decisions/adr-115-multimodal-input.md) §«Лимиты и безопасность». Битая
структура изображения не «чистится наполовину» — уходит как есть.
`mime` определяется по
сигнатуре содержимого, а не по заявленному клиентом; `image/svg+xml` запрещён всегда (XSS), а
разрешённые типы задаёт `attachments.allowedMimePrefixes` (по умолчанию `image/`, `audio/`,
`video/`, `application/pdf`, `text/`). `name` санитайзится (basename, без управляющих символов, ≤ 200 символов)
и в `blobPath` не входит.

**Лимиты и коды.**

| Лимит | Где проверяется | По умолчанию | Нарушение |
|---|---|---|---|
| `attachments.enabled` | загрузка и staging | `true` | `415 attachments_disabled` — вложения выключены администратором: клиенту показывать, что отправка вложений недоступна (повтор запроса не поможет; код общий для загрузки в сессию и staging) |
| `attachments.maxBytesPerFile` | загрузка | 100 МиБ | `413 PAYLOAD_TOO_LARGE` (по `Content-Length` — до чтения тела, с запасом 64 КиБ на multipart-обвязку **только в multipart**; затем по фактическому размеру). Тело отказа несёт `error.details.maxBytesPerFile` — **фактический** предел инстанса (клиент показывает его в тексте ошибки) |
| `attachments.allowedMimePrefixes`, запрет SVG | загрузка | см. выше | `415 UNSUPPORTED_MEDIA_TYPE` |
| `attachments.maxFilesPerMessage` | `POST …/prompt` | 10 | `400 VALIDATION_ERROR` |
| контракт OpenAPI/SDK (`promptRequestSchema`) | публикуемая схема §5.30 | не более **50** путей в `attachments` | `400 VALIDATION_ERROR` при валидации схемой; HTTP-обработчик проверяет `maxFilesPerMessage` (см. выше) |
| `attachments.maxBytesPerSession` | `POST …/prompt` (по истории) и chunked-загрузка (по активным загрузкам) | 1 ГиБ | `413 PAYLOAD_TOO_LARGE` (в chunked-контуре — `error.details.maxBytesPerSession`) |
| `attachments.maxChunkBytes` | chunked-загрузка (`PUT …/uploads/:id`) | 8 МиБ | `413 PAYLOAD_TOO_LARGE` (по `Content-Length` и по фактическому телу; `error.details.maxChunkBytes`) |
| `attachments.maxActiveUploadsPerSession` | chunked-загрузка (`POST …/uploads`, контур сессии) | 16 | `413 PAYLOAD_TOO_LARGE` (`error.details.maxActiveUploadsPerSession`) |
| `attachments.maxActiveUploads` | chunked-загрузка (`POST …/uploads`, все контуры, включая staging) | 256 | `413 PAYLOAD_TOO_LARGE` (`error.details.maxActiveUploads`) |
| `attachments.maxStagingBytesPerOwner` | staging-загрузка (`POST /api/v2/attachments` и её chunked-подконтур) | 1 ГиБ | `429 QUOTA_EXCEEDED` (`error.details.maxStagingBytesPerOwner`, `stagingBytes`, `reason:'staging_bytes'`). Проверка — по фактическому размеру до публикации объекта, а у потоковой/chunked-загрузки ещё и раньше — по заявленному `content-length` |
| `attachments.maxStagingObjectsPerOwner` | staging-загрузка (`POST /api/v2/attachments` и её chunked-подконтур) | 500 | `429 QUOTA_EXCEEDED` (`error.details.maxStagingObjectsPerOwner`, `stagingObjects`, `reason:'staging_objects'`) |
| `attachments.gcDays` | GC (фон) | 30 дней | — (объект без ссылок старше срока удаляется) |

Квота сессии при постановке сообщения считается по **сумме `size` медиа-частей в истории сессии**,
а не по ссылкам (загрузка файла историю не меняет — «лишний» объект станет сиротой и уйдёт по
`gcDays`). **Chunked-загрузка проверяет квоту активных (незавершённых) загрузок отдельно**: сумма
временных объектов этой сессии в `attachments/.uploads` плюс текущий файл не должна превышать
`attachments.maxBytesPerSession` (на `init` учитывается заявленный `size`, на `append`/`complete` —
фактический размер). Другая сессия квотой первой не ограничена. Протухшие сессии (TTL 1 ч) **не
считаются никогда**: `create` сначала запускает уборку (полный проход троттлится — не чаще раза в
минуту), а подсчёт активных загрузок в любом случае отбрасывает сессии с истёкшим TTL, поэтому мусор
не занимает ни квоту, ни лимиты числа, даже если ленивая уборка пропущена по троттлингу. Прочие коды загрузки: `400 VALIDATION_ERROR` (нет поля `file`/битый
multipart), `401`, `403 FORBIDDEN` (чужая сессия, prefix-guard), `404 NOT_FOUND` (сессии нет),
`415 UNSUPPORTED_MEDIA_TYPE` (тип вне белого списка, SVG; сюда же попадает пустой файл — MIME по
содержимому не определяется), `415 attachments_disabled` (вложения выключены администратором —
`attachments.enabled=false`; клиенту код говорит, что дело в настройке инстанса, а не в файле).

**Raw-body загрузка (ADR-115, `POST …/attachments`).** Если `Content-Type` **не** `multipart/form-data`,
тело запроса — сам файл (потоковая загрузка без буферизации): сервер пишет его в blob потоком,
считает `sha256` инкрементально и определяет MIME по первым ~4 КиБ. Имя — `?name=` (URL-декодирован,
приоритет) либо заголовок `x-file-name` (percent-encoding; битая последовательность — как есть);
`Content-Type` без параметров считается заявленным MIME (фактический всё равно по сигнатуре).
`Content-Length` больше `maxBytesPerFile` → `413` **до** чтения тела; пустое тело/`Content-Length: 0`
→ `400 VALIDATION_ERROR`; ответ — тот же **201** `{id, blobPath, sha256, mime, size, name?}`.
Multipart сохранён для совместимости (Telegram-шлюз, старые клиенты).

**Chunked-загрузка (ADR-115).** Для крупных файлов (видео) — четырёхшаговый протокол: часть
принимается потоком и дописывается во временный объект, целый файл в память не поднимается. База —
`/api/v2/sessions/:id/attachments/uploads` (контур сессии) и `/api/v2/attachments/uploads` (staging);
RBAC — как у `POST`-загрузки соответствующего контура (в контуре сессии — **запись**, prefix-guard).

| Метод | Путь | Назначение / req-resp |
|---|---|---|
| POST | `<base>` | инициализация; тело `{name?, mime?, size?}` (все поля необязательны; пустое тело допустимо); `size` — только целое ≥ 0, иначе `400 VALIDATION_ERROR`; `size` больше `maxBytesPerFile` → `413`; заявленный `size` выводит сумму активных загрузок сессии за `maxBytesPerSession` → `413`; превышены пределы числа активных загрузок (`maxActiveUploadsPerSession`/`maxActiveUploads`) → `413`; **201** `{uploadId, maxChunkBytes}` |
| PUT | `<base>/:uploadId?offset=N` | часть сырых байтов; `offset` обязан совпадать с уже принятым объёмом, иначе `400 VALIDATION_ERROR`; тело больше `maxChunkBytes` (по `Content-Length` или фактически) → `413` с `details.maxChunkBytes`; итог больше `maxBytesPerFile` → `413` с `details.maxBytesPerFile`; фактический рост выводит сумму активных загрузок сессии за `maxBytesPerSession` → `413` с `details.maxBytesPerSession`; **200** `{received, nextOffset}` |
| POST | `<base>/:uploadId/complete` | публикация вложения (тот же результат, что у обычной загрузки); итоговый объём с учётом остальных активных загрузок сессии сверяется с `maxBytesPerSession` → `413`; **201** `{id, blobPath, sha256, mime, size, name?}`; повторное завершение → `404` |
| DELETE | `<base>/:uploadId` | отмена; **204** идемпотентно (неизвестный/уже отменённый id — тоже 204) |

Коды: неизвестная/протухшая сессия загрузки → `404 NOT_FOUND`; `415 attachments_disabled` при
выключенных вложениях; `415 UNSUPPORTED_MEDIA_TYPE` — MIME вне allowlist (на `complete`).
`413 PAYLOAD_TOO_LARGE` в chunked-контуре всегда несёт `error.details` с **фактическим** лимитом,
который сработал: `maxChunkBytes` (одна часть), `maxBytesPerFile` (файл), `maxBytesPerSession`
(квота активных загрузок сессии), `maxActiveUploadsPerSession` / `maxActiveUploads` (число активных
загрузок). Клиент читает ключ машинно и показывает значение в тексте ошибки — разбирать `message`
не нужно; в `details` может быть несколько ключей сразу (общие пределы инстанса + сработавший).
Состояние сессий — **на томе**, рядом с временным объектом: `attachments/.uploads/<uuid>` (байты) и
sidecar `attachments/.uploads/<uuid>.json` (`{version, sessionId?, name?, mime?, createdAt}`); **смещение
— фактический размер временного объекта**, поэтому загрузку продолжает любая реплика control plane
(нужен **общий том `blobs`** — иначе часть попадёт в другой temp-объект). В контуре сессии загрузка
привязана к сессии (`sessionId` в sidecar): чужая сессия её не видит (`404`). TTL — 1 час без
активности (уборка ленивая на `create` + фоновый GC `.uploads` по mtime). Лимиты
(`maxChunkBytes`/`maxBytesPerFile`/`maxBytesPerSession`/`maxActiveUploadsPerSession`/
`maxActiveUploads`/`enabled`) читаются из live-резолвера на каждый вызов. Квота
`maxBytesPerSession` для активных загрузок — это сумма временных объектов **этой** сессии плюс
текущий файл; staging-контур (`sessionId` нет) этой квотой не ограничен, но входит в общий лимит
числа активных загрузок `maxActiveUploads` и в квоту владельца (см. «Staging-квота» ниже). Протухшие
сессии в подсчёт не попадают никогда: уборка троттлится (не чаще раза в минуту), но загрузки с
истёкшим TTL игнорируются при подсчёте и квоту/лимиты числа не занимают.

**Staging-квота на владельца (находка аудита раунда 4 §7).** До квоты staging-контур был ограничен
только размером файла и GC по возрасту: любой аутентифицированный пользователь писал неограниченное
число объектов до `maxBytesPerFile` каждый. Теперь у владельца (id пользователя/сервис-ключа запроса;
в standalone без выделенного пользователя — `local`) есть два предела: `maxStagingBytesPerOwner`
(по умолчанию 1 ГиБ) и `maxStagingObjectsPerOwner` (500); `0` в любом из них — «без ограничения».
Расход считается **по учёту ссылок** (`blob_refs`, `ownerKind:'staging'`, поле `size`), а не обходом
blob-каталога; чужая квота не видна. Превышение → `429 QUOTA_EXCEEDED` (а не `413`: файл сам по себе
может быть маленьким, «уменьши файл» клиенту не поможет) с `error.details`:
`{reason: 'staging_bytes'|'staging_objects', stagingBytes, stagingObjects,
maxStagingBytesPerOwner, maxStagingObjectsPerOwner}`. Квота **освобождается**, когда staging-объект
перестаёт быть staging: путь попал в сообщение (промпт, результат тула, шаг пайплайна) или в прогон,
либо объект удалён GC (ссылка снимается).

**Раздача (`GET`/`HEAD`).** `:partId` — id **медиа-части сообщения** (`image`/`audio`/`video`/`file`),
а не `id` из ответа загрузки; путь объекта (`blobPath`) передаётся только в теле промпта. Доступ
решает единый prefix-guard на границе (инвариант 16): чтение — владелец, участник проекта (любая
роль, включая `VIEWER`), `ADMIN`/`LEAD`; чужой → `403`, нет сессии/части/объекта → `404` (без утечки
существования). Заголовки: `Content-Type`, `Content-Length`, `Accept-Ranges: bytes`,
`ETag` (sha256 в кавычках), `Cache-Control: private, max-age=86400`,
`Content-Disposition: inline` (RFC 6266/5987, имя санитайзится). `If-None-Match` (в т.ч. `*` и список)
→ `304`. `Range`: один диапазон (`bytes=start-end`, `bytes=start-`, `bytes=-N`) → `206` с
`Content-Range`; множественные/нечисловые заголовки → объект целиком (`200`); числовой диапазон вне
объекта (или `end < start`) → `416` с `Content-Range: bytes */<size>`.

**Миниатюры (`?variant=thumb`).** Тот же путь раздачи с query-параметром отдаёт **производный
JPEG** (`attachments/.thumbs/<sha256>-<width>.jpg`) — превью для UI, а не оригинал. Генерация
ленивая: нет файла — сервер создаёт его (для старых вложений тоже) и повторно ищет; `image`/`video`
дают кадр (видео — на 1 с или 10 % длительности), `audio`/`file`/`pdf` — миниатюры нет. Заголовки:
`Content-Type: image/jpeg`, `ETag: "thumb-<sha256>-<width>"`, `Cache-Control: private, max-age=86400`,
`Content-Length`; в контуре сессии поддержан `If-None-Match` → `304`. Нет миниатюры (не применима,
выключена, генерация не удалась, нет `ffmpeg`) или части/пути нет → `404 NOT_FOUND`; клиент в этом
случае один раз откатывается на оригинал. Оригинал и его `ETag`/`Range`-поведение не меняются;
выключение `attachments.thumbnail.enabled` прекращает генерацию, уже созданные файлы отдаются.

**Staging-загрузка (без сессии) — `POST /api/v2/attachments` (оба, ADR-115).** Для контуров, у
которых нет пользовательской сессии: шлюзы (Telegram/VK) принимают файл из внешнего канала,
пайплайны — из шага. Контракт запроса/ответа тот же, что у загрузки в сессию: **multipart**
(`multipart/form-data`, поле `file`; необязательное `name`) **или raw-body** (тело — файл; имя —
`?name=`/`x-file-name`) → **201** `{id, blobPath, sha256, mime, size, name?}`, ошибки —
те же (`400`, `413` — с `error.details.maxBytesPerFile`, `415`, включая `415 attachments_disabled`
при выключенных вложениях). Крупные файлы — тем же chunked-протоколом на
`/api/v2/attachments/uploads` (init/part/complete/cancel; база, коды и ограничения — §«Chunked-загрузка»;
staging ограничен `maxActiveUploads`, `maxBytesPerFile` и квотой владельца
`maxStagingBytesPerOwner`/`maxStagingObjectsPerOwner` → `429 QUOTA_EXCEEDED` —
см. §«Staging-квота на владельца»).
Полученный `blobPath` дальше передаётся в `POST /sessions/:id/prompt`
(`attachments: string[]`), в `POST /api/v2/events` (§5.26 — `attachments[]` со ссылками и
метаданными) или используется как артефакт прогона.

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| POST | `/api/v2/attachments` | оба | core — `requireAuth`; managed — `requireAuth` + service-key scope `events:ingest` | staging-загрузка файла вне сессии (multipart **или** raw-body) → **201** `{id, blobPath, sha256, mime, size, name?}` |
| GET / HEAD | `/api/v2/attachments/:sha256` | оба | core — `requireAuth`; managed — `requireAuth` + service-key scope `events:ingest` | байты вложения **по sha256** (outbound-контур шлюзов): `200` (поток) с `Content-Type`, `Content-Length`, `Cache-Control: private, no-store`; `HEAD` — те же заголовки без тела; `404 NOT_FOUND` — объекта нет либо sha не 64 hex (существование не раскрывается). `?variant=thumb` — производный JPEG (`Content-Type: image/jpeg`, `ETag: "thumb-<sha256>-<width>"`), `HEAD` поддержан; нет миниатюры → `404` |
| POST / PUT / DELETE | `/api/v2/attachments/uploads[/:uploadId[/complete]]` | оба | как у `POST /api/v2/attachments` | chunked-загрузка (init → части по `offset` → `complete` → отмена); коды и тела — §«Chunked-загрузка» |

**Outbound-вложения ответа — `step.finished.attachments` + раздача по sha (ADR-115 × ADR-118).** Шлюзу
(Telegram/VK) не нужен доступ к сессии, чтобы отправить финальные вложения ответа наружу: событие
`step.finished` (канал сессии, §3.3; прежнее `stream.done.attachments` удалено, ADR-118 §4) несёт
**аддитивное** поле

```ts
attachments?: Array<{ sha256: string; mime: string; size: number; name?: string }>
```

Источник — медиа-части (`image`/`audio`/`video`/`file`) **финального** assistant-сообщения хода
(сообщение с этим `stream_id`; вложения пользователя и промежуточные tool-chain сообщения не
учитываются), порядок — как в сообщении. Части без валидной формы (`sha256` не 64 hex, пустой
`mime`, нечисловой `size`) игнорируются; медиа-частей нет — **поля нет вовсе** (прежний контракт
события не меняется). Байты забираются по sha: `GET /api/v2/attachments/:sha256` — адрес объекта
выводится из хеша (`attachments/<sha[0:2]>/<sha256>`, content-addressed), т.е. раздаётся только
контур вложений, а не произвольные blob-объекты. `Range` не поддерживается (шлюзу нужен весь
файл), `HEAD` — можно. Авторизация — та же, что у staging-загрузки (`requireAuth`; managed —
service-key scope `events:ingest`); объект должен существовать: без ссылок `blob_refs` он живёт до
`attachments.gcDays` (см. ниже), ссылка из сообщения продлевает его жизнь.

**GC staging-объектов.** Объект не привязан к сессии: ссылка `blob_refs` появляется только когда
`blobPath` попадёт в сообщение (или артефакт). Пока ссылок нет, действует общий критерий GC —
`countRefs(blobPath) === 0` **и** возраст > `attachments.gcDays`; отдельного TTL у staging нет
(pruner — сразу при старте и далее каждые 6 часов). Оригиналы сохраняются так же, как у загрузки в
сессию (очистка метаданных — на границе отправки провайдеру). Производные объекты и кэш сжатия
(`attachments/.derived/**`, включая `compress`) и миниатюры (`attachments/.thumbs/**`) — **не**
сироты: pruner их не удаляет (автоматической уборки кэша нет); временные объекты chunked-сессий
(`attachments/.uploads/**`) подчиняются TTL сессии (1 ч), а не `gcDays`.

**Вложения в промпте.** Тело `POST /api/v2/sessions/:id/prompt` принимает аддитивное
`attachments?: string[]` — массив **`blobPath`**, полученных из загрузки (не `partId`); дубли
схлопываются. Порядок частей сообщения — текст, затем вложения; тип части выводится из MIME
(`image/*` → `image`, `audio/*` → `audio`, `video/*` → `video`, иначе `file`). В производном
строковом `content` каждая медиа-часть даёт плейсхолдер (`[image: name.png]`, без имени — `[image]`),
поэтому факт вложения не теряется в экспорте, поиске и маппинге истории. Неизвестный/битый путь →
`400 VALIDATION_ERROR` со списком таких путей (молча терять вложение нельзя); контур вложений не
подключён в сборке → `400`. Ссылки `blob_refs` пишутся при создании сообщения (`ownerKind: 'message'`);
форк и merge сообщений создают **свои** ссылки на те же объекты; при удалении сообщения/сессии
ссылки снимаются, и объект без ссылок старше `gcDays` удаляет фоновый pruner (вместе с
sidecar-метаданными). Метрики — `synth_attachment_*`
([OBSERVABILITY.md](./OBSERVABILITY.md) §«Вложения сообщений»).

### 5.7 Queue — `/api/v2/queue`

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| POST | `/api/v2/queue/:sessionId/clear` | оба | auth | Очистить очередь → `200 {cleared:true}`; публикуются `queue.state` и `queue.cleared` (§3.3, `{count}`), аудит `scope:'queue'`, `action:'clear'` (`after: {sessionId, count}`). `steerInbox` не трогается (ADR-104) |
| POST | `/api/v2/queue/:sessionId/return` | оба | auth | Вернуть сообщения очереди в поле ввода. **Без параметров — только ждущие** (`queued`): сообщение, взятое в работу (`starting`, в т.ч. при `current_stream.cancelled=true`), **не возвращается**. Возвращать нечего → `200 {texts: [], messages: []}` — **no-op**: `blocked`/`currentStream`/`retry` не снимаются, процессор не останавливается, событий и записей аудита нет. Адресация `?id=<id>` (приоритет) или `?index=N` (совместимость). По `?id=`: сообщение в работе → `409 MESSAGE_RUNNING`; сообщения нет → `404 NOT_FOUND` (в id-режиме — отдельный текст, не «по индексу»). Успех → `200 {texts, messages}`, где `messages` — снимки возвращённых сообщений (`{id, role, author?, content, parts?, metadata?, created_at}`, ADR-118 §3): по ним композер восстанавливает чипы вложений (ADR-115) — без снимка возврат терял картинки/файлы; значения секретов вычищены (ADR-036). Публикуются `queue.state` и `queue.returned` (§3.3), плюс `message.deleted` на каждую снятую из истории user-копию; пишется аудит `scope:'queue'`, `action:'return'` |
| POST | `/api/v2/queue/:sessionId/reorder` | оба | auth | Переупорядочить обычную очередь (DnD в UI): тело `{ids: string[]}` — желаемый порядок id сообщений; состав обязан **точно** совпадать с `pendingMessages` (порядок — желаемый). → 200 `{status:'ok', order}`; пустая очередь/один элемент — no-op `ok`; не массив/пустые/дубли id → `400 VALIDATION_ERROR`; состав не совпал (очередь изменилась) → `409 QUEUE_CHANGED` (клиент перечитывает состояние); нет сессии → `404` (граничный guard, `NOT_FOUND`). `steerInbox` не трогается (ADR-104). Публикуется `queue.state` |
| POST | `/api/v2/queue/:sessionId/steer` | оба | auth | Отправить сообщение из очереди «в разрыв» активного хода (ADR-104): тело `{id?: string; index?: number}` (`id` приоритетнее, `index` — совместимость; по умолчанию `0`). Перенос **атомарный** (под одним локом сессии): проверка лимита → снятие из `pendingMessages` (по `id`) и его user-копии из истории (по `metadata.stream_id`, активный стрим не трогается) → постановка в очередь инъекций. Поэтому к моменту публикации `message.enqueued` сообщения уже нет ни в очереди, ни в истории (иначе клиент считал бы реплику «вернувшейся в очередь» и удалял её из ленты). `202 {steered:true, pending_count}` (`pending_count` — длина `pendingMessages`); **дочерняя сессия саб-агента → `403 SUBAGENT_INPUT_BLOCKED`** (пользовательский ввод в ребёнка запрещён, ADR-149 — проверка до снятия сообщения из очереди); нет сообщения по `id`/индексу или сессии → `404 NOT_FOUND` (в т.ч. повторный steer того же `id`); сообщение уже выполняется в текущем ходе → `409 CONFLICT`; активного хода нет → `409 NO_ACTIVE_TURN` (сообщение остаётся в очереди); превышен лимит инъекций → `429 STEER_LIMIT_EXCEEDED` (очередь и история не тронуты, событий приёма нет); блокирующие прогоны сессии (foreground `execute_shell`/`task`) **переводятся в фон** до постановки — вклинивание применяется на границе шага, а не после конца команды (как `steer` в prompt-роуте; причина `'message'`, гейт `background.enabled`, ADR-111 §detach). Гибрид — через `queueSteer` (`remote:<id>`); успешный перенос пишет `queue.steered` (§3.3) и аудит `scope:'queue'`, `action:'steer'` |
| POST | `/api/v2/queue/:sessionId/resume` | оба | auth | «Продолжить» — **тонкий адаптер** единого шва `sessions/continue-work.ts` (`intent:'continue'`; тот же шов, что `sessions/:id/recovery/retry` и `sessions/:id/resume-subagent`). Снятие лока (`forceReleaseLock`) и назначение `stream_id` первому pending-сообщению выполняются **только для основной сессии** (**проверки занятости нет** — путь «расшевелить застрявшую сессию», в отличие от «Повторить»); у дочерней лок не снимается — его держит `startSubagentResume` (захват → `currentStream` → снятие), занятый ребёнок → `409 LOCKED`. Правила — в шве: дочерняя сессия возобновляет прогон саб-агента (`child_started`), основная — снимает `queueStopped` (публикуется сводка, инвариант 27) → in-flight ход (`resumed`) → терминально упавший ход (`retried`) → очередь (`queued`) → иначе `nothing_to_resume`. Ответ `{resumed, status, pending_count}`; для дочерней сессии дополнительно `child_session_id`/`stream_id` (`status:'child_started'`). 404 — сессии нет |
| POST | `/api/v2/queue/:sessionId/retry-now` | оба | auth | Немедленный повтор при backoff |
| POST | `/api/v2/queue/:sessionId/cancel-retry` | оба | auth | Отменить повторные попытки |

> **`return` — только ждущие, in-flight не возвращается (аддендум ADR-118 2026-12-02).**
> Три режима и три исхода:
> 1. **без параметров — только `queued`.** Сообщение, взятое процессором (`starting`: его
>    `metadata.stream_id` совпадает с живым стримом), остаётся в очереди: панель показывает только
>    ждущие, и возврат in-flight раздваивал бы состояние — человек получил бы в поле ввода реплику,
>    на которую уже отвечают (её ход идёт, а user-копия из истории не снимается: активный стрим
>    не трогается). Поэтому «вернуть всё» может вернуть **меньше**, чем `pendingCount`.
> 2. **`?id=` по in-flight → `409 MESSAGE_RUNNING`** (тот же смысл, что `409 CONFLICT` у `/steer`):
>    элемент уже в работе. Проверка двойная — до мутации и внутри неё (сообщение мог взять процессор
>    между чтением и записью), поэтому гонка не возвращает выполняющееся сообщение.
> 3. **Возвращать нечего → `200 {texts: [], messages: []}` как no-op.** Состояние хода
>    (`blocked`/`currentStream`/`retry`) **не сбрасывается**, `queueManager.stop` не зовётся,
>    событий (`queue.returned`/`message.deleted`) и записи аудита нет. Снятие маркеров и остановка
>    процессора происходят только когда хода нет — нет живого (не отменённого) стрима **и**
>    `queueManager.isRunning() === false`.
>
> `404` в id-режиме отвечает **своим** текстом («Сообщение не найдено»), а не прежним «по индексу»:
> индекса в таком запросе нет. Захват сообщения процессором при старте хода — **атомарный**
> (`claimPending`): проверка «элемент ещё в очереди» и запись маркеров хода — одна мутация, поэтому
> сообщение, возвращённое в момент старта, больше не даёт «призрачного хода» (ответ на реплику,
> которой в сессии уже нет).

> **`steer` из очереди (ADR-104).** В отличие от `POST /sessions/:id/prompt` с `mode:'steer'` (создаёт новое сообщение), `POST /queue/:sessionId/steer` **переносит** уже стоящее в очереди сообщение в текущий ход. Адресация — по серверному `id` (приоритет) или `index`; перенос **атомарный** (под одним локом сессии): проверка лимита инъекций → снятие из `pendingMessages` по `id` → удаление user-копии из истории по `metadata.stream_id` (активный стрим не трогается) → постановка в очередь инъекций. Благодаря этому к моменту публикации `message.enqueued` (снимок реплики — рендер в ленте) сообщения **уже нет** ни в `pendingMessages`, ни в истории — иначе клиент увидел бы реплику дважды («вернулась в очередь») и удалил её из ленты. При 429 (лимит инъекций) очередь и история остаются нетронутыми, событий приёма (`message.accepted`/`message.enqueued`) нет; повторный steer того же `id` → `404 NOT_FOUND` (сообщение уже в очереди инъекций). Сообщение текущего хода отправить «в разрыв» нельзя (`409 CONFLICT`); кнопка в UI показывается только при активном ходе, без него — `409 NO_ACTIVE_TURN` (сообщение не теряется). Событие `message.queued` удалено (ADR-118) — строки очереди UI адресует по `messageId`: его отдаёт `202`-подтверждение и адресное `message.accepted`, а состояние очереди приходит `queue.state` (§3.3). Legacy `?index=abc` (нецелый/отрицательный) → `400 VALIDATION_ERROR`, а не «вся очередь». Доступ — граничный prefix-guard (`createSessionAccessGuard`), новых проверок в обработчике нет.

> **Авто-detach при вклинивании (ADR-111 §detach).** `POST /queue/:sessionId/steer` — вмешательство пользователя, поэтому **до** постановки сообщения в очередь инъекций блокирующие прогоны сессии (`execute_shell` foreground, `task`) переводятся в фон — ровно как `steer` в `POST /sessions/:id/prompt`: прогон продолжается уже фоновым (`process.detached`, событие `background.auto_detached`), а ход получает текст причины `'message'` (`background.detached.*_message`), и сообщение применяется на ближайшей границе шага, а не после завершения команды. Гейт — живой `background.enabled` (при `false` перевода нет), ошибка перевода вклинивание не блокирует. Обычная постановка/возврат/перестановка в очереди (`POST /queue/:sessionId`, `/return`, `/reorder`) прогоны в фон **не** переводят. В гибриде (`remote:<id>`) запрос форвардится на сервер — переводит удалённая сторона.

### 5.8 Projects — `/api/v2/projects`

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/projects` | оба | auth (роль доступа: владелец·участник·«всем»; LEAD/ADMIN — все) | **Страница** списка проектов: `{projects, total, offset, limit, next_offset}`; `?limit=` (дефолт 100, максимум 500), `?offset=` (дефолт 0), `?include_archived=` (`true`\|`1` — включить архивные; **по умолчанию архивные скрыты**, ADR-154), `?favorite=` (`true`\|`1` — только **избранные** проекты текущего пользователя, ADR-154 Ф2: источник — `favorite_projects` per-user документа `user-settings`, **порядок ответа = порядок списка «Избранного»**; одна страница `offset: 0`, `next_offset: null`, `limit` = число записей; видимость и архив — как у обычного списка; `userSettings` не задан — пустая страница; гибрид: `remote:<uuid>` читаются по одному (`getProject`), ошибки пропускаются). DTO проекта — **сводка**: тяжёлых полей `log` (журнал проекта) и `plan` (ADR-039) в списке нет; остальные поля детали сохраняются. Поле `main_session_count` — число **основных** (не саб-агентских) активных сессий проекта, `archived_session_count` — число основных **архивных** (оба считаются сервером одним листингом и **не зависят от пагинации списка сессий**; бейдж группы в дереве = их сумма, ADR-154); см. блок ниже. ⚠️ **Ломающее изменение:** раньше возвращался массив |
| POST | `/api/v2/projects` | оба | auth | Создать `{name, workspace?, repos?, plan?, members?, group_members?, everyone_role?}` → 201 (состояние доступа — см. блок «Доступ к проекту») |
| GET | `/api/v2/projects/:id` | оба | auth / по роли доступа (owner·участник·«всем»)·LEAD·ADMIN | Проект (read; VIEWER читает, не редактирует). DTO несёт `group_members`/`everyone_role`/`visibility` — см. блок «Доступ к проекту». ⚠️ **Ломающее изменение (PROP-054):** в детали **нет** поля `log` — журнал проекта вынесен в отдельную постраничную страницу `GET /api/v2/projects/:id/log`. Поле `plan` и `invariants` остаются. Счётчики сессий `main_session_count`/`archived_session_count` — **те же и с той же семантикой**, что в листинге (`GET /api/v2/projects`): аддитивные поля, счёт серверный и **не зависит от пагинации списка сессий**; в детали они нужны потому, что UI перечитывает её на `project.updated`, а бейдж группы дерева считается именно по ним (см. блок ниже) |
| PUT | `/api/v2/projects/:id` | оба | auth / owner·EDITOR·LEAD·ADMIN | Обновить поля (name, description, current_task, invariants, icon, color, repos, plan, memory); состояние доступа (`members`/`group_members`/`everyone_role`) — **только `canManage`** (автор·OWNER-участник·LEAD·ADMIN), `EDITOR` → `403 FORBIDDEN`; смена `workspace` — owner/LEAD/ADMIN. `memory: {provider?: string}` — политика памяти проекта (ADR-160): имя плагина-провайдера (одно имя; висячее имя не 400 — `missing:true` в `GET /memory/providers`); не задано — действует `plugins.memory.defaultProvider`. Поле `memory.enabled` **удалено** (старые клиенты получат `400 VALIDATION_ERROR`) |
| POST | `/api/v2/projects/:id/archive` | оба | auth / owner·LEAD·ADMIN | **Архив проекта** (ADR-154 Ф1). Тело `{force?: boolean}`. Preflight агрегирует блокеры по живым сессиям проекта (таймеры/будильники, включённые расписания с target на сессию, незавершённые прогоны, живые терминалы) → `409 ARCHIVE_BLOCKED` + `details.blockers[]`/`details.reasons[]`; `force:true` (только `ADMIN`/`LEAD`) пропускает preflight. Привязки проекта (таймеры/расписания) **отключаются флагом** (не удаляются; при разархивации не восстанавливаются). **Все сессии проекта архивируются каскадно** (маркер `archivedByProject`, у сессий, заархивированных вручную раньше, он не ставится). `updated_at` ни проекта, ни его сессий не меняется (служебная метка не переставляет записи в дереве). Идемпотентно (`200` на уже архивном). Ответ — сводка проекта; публикуется `project.updated` с `kind:'archive'` (per-session события не шлются — клиенты перечитывают списки сессий по нему) |
| POST | `/api/v2/projects/:id/unarchive` | оба | auth / owner·LEAD·ADMIN | Выход из архива (preflight/preflight-эффекты не повторяются) → `200` сводка; публикуется `project.updated` с `kind:'unarchive'`. **Просыпаются только сессии, заархивированные каскадом** (`archivedByProject`); заархивированные вручную остаются в архиве. `updated_at` не меняется |
| POST | `/api/v2/projects/:id/favorite` | оба | auth (проект должен существовать и быть читаемым запросившим: нет → `404`, нет доступа → `403`) | «Избранное» проекта у **текущего пользователя** (ADR-154 Ф2): тело `{favorite: boolean}` (иначе `400 VALIDATION_ERROR`) → `{settings}` (§5.47); публикуется `user_settings.updated` в личный канал |
| POST | `/api/v2/projects/:id/transfer` | оба | auth / автор·ADMIN | Передать владение проектом: тело `{user_id}` (строгая схема) → 200 (DTO проекта). Право — **текущий владелец** или `ADMIN`; `LEAD`, участник с ролью `owner`, `EDITOR`/`VIEWER` → `403 FORBIDDEN`. Новый владелец — `owner` в `members`, прежний владелец — `editor`. Подробности — блок «Передача владения (ADR-140 Ф3)» ниже |
| DELETE | `/api/v2/projects/:id` | оба | auth / owner·LEAD·ADMIN | Удалить → 204 |
| GET | `/api/v2/projects/:id/stats` | оба | auth | Агрегаты токенов по сессиям проекта (`total_sessions`, `total_input_tokens`, `total_output_tokens`, `total_tokens`, `total_cache_read_tokens`, `total_cache_write_tokens`, `total_reasoning_tokens`). ⚠️ Поле `total_messages` **удалено**: список сессий всегда лёгкий (без истории), считать сообщения было бы нечем; число сообщений одной сессии — в `GET /api/v2/sessions/:id/stats` |
| GET | `/api/v2/projects/:id/mcp` | backend | owner/LEAD/ADMIN | Проектный MCP-скоуп (ADR-071 §2.4): `{enabled, defaultOn, knownServers, sources?}`; `enabled[]` — hard-gate (недоступно и в старых сессиях, в т.ч. для системных серверов), `defaultOn[]` — сид новых сессий. `sources` (ADR-125) — источник каждого известного сервера: `Record<name, 'local'\|'server'>` (бейдж «серверный» в UI); поле аддитивное, при отсутствии источник неизвестен |
| PUT | `/api/v2/projects/:id/mcp` | backend | owner/LEAD/ADMIN | Задать `{enabled?, defaultOn?}` (ссылки на реестр по имени); маркер авто-сида `project.mcp.remoteSeeded` (ADR-125) сохраняется — выключенный пользователем серверный дефолт не возвращается |
| POST | `/api/v2/projects/:id/publish` | core | auth | Локальный проект → сервер (гибрид) |
| GET | `/api/v2/projects/:id/publish/progress` | core | auth | Прогресс публикации для опроса UI: `{active, phase, percent, sessions, files, startedAt, updatedAt, error}` (см. блок ниже) |
| POST | `/api/v2/projects/:id/fork-local` | core | auth | Серверный проект → локальный мир (гибрид) |

> **`main_session_count` в сводке проекта (список и бейдж дерева).** Поле
> аддитивное и опциональное (старый сервер его не отдаёт): число **основных**
> сессий проекта — активных (`archived_at` нет) и не саб-агентских
> (`session_origin != 'subagent'`). Считается на сервере одним лёгким листингом
> метаданных сессий (`listSessions`, без историй — инвариант «списки лёгкие»,
> ADR-148/ADR-089), поэтому значение **не зависит от пагинации `GET /sessions`**
> (раньше бейдж проекта в дереве показывал «сколько сессий проекта попало в
> первую страницу глобального списка» и врал). Нет `sessionManager` или ошибка
> листинга — поля нет, клиент берёт фолбэк из загруженного списка. В гибриде
> поле есть у **локальных** записей; удалённая запись отдаётся как пришла с
> удалённой стороны (её сервер считает свой счётчик сам).
>
> С теми же значениями и семантикой оба поля приходят в **любом** ответе с локальным
> проектом — в детали `GET /api/v2/projects/:id` и в ответах мутаций (`POST /`,
> `PUT /:id`, `POST /:id/transfer`, `POST /:id/archive`, `POST /:id/unarchive`):
> UI перечитывает деталь на каждое `project.updated` и кладёт её в стор, поэтому
> список — не единственный источник этих чисел (без них в детали бейдж группы
> дерева «схлопывался» до числа уже загруженных строк, и итог «все N» не
> рисовался). Для `archive`/`unarchive` счётчики считаются **после** каскада
> архивации сессий проекта.
>
> **Доступ к проекту — одна ось (PROP-133).** Видимость проекта — **производная**
> величина от состояния списка доступа; в DTO она лежит рядом с этим состоянием:
>
> | Поле DTO | Тип | Значение |
> |---|---|---|
> | `members` | `Record<string, 'owner'\|'editor'\|'viewer'>` | список участников (роль автора — всегда `owner`) |
> | `group_members` | `Record<string, 'owner'\|'editor'\|'viewer'> \| null` | гранты группам; `null` — групп нет |
> | `everyone_role` | `'viewer'\|'editor'\|null` | роль для всех пользователей инстанса; `null` — проект не опубликован |
> | `visibility` | `'author'\|'selected'\|'all'` | **производная** видимость: `author` — только автор, `selected` — выбранным пользователям/группам, `all` — всем пользователям; **только чтение** |
>
> Порядок резолва роли (первое совпадение выигрывает; единый резолвер
> `resolveProjectAccess`, `@itphx/synth-shared`): владелец проекта → глобальные
> `ADMIN`/`LEAD` (сквозной обзор) → `members[userId]` → максимальная роль по
> `group_members` среди групп пользователя (`owner` > `editor` > `viewer`) →
> `everyone_role` → доступа нет. Неизвестная роль в данных — **fail-closed** в
> `viewer` (только чтение).
>
> | Состояние (`visibility`) | Кто видит проект | Кто может изменить доступ |
> |---|---|---|
> | `author` | автор (плюс `ADMIN`/`LEAD`) | автор, участник с ролью `owner`, `LEAD`, `ADMIN` |
> | `selected` | автор, участники из `members`, участники через группы (плюс `ADMIN`/`LEAD`) | то же |
> | `all` | все пользователи инстанса с ролью `everyone_role` (плюс `ADMIN`/`LEAD`) | то же |
>
> **Запись состояния доступа.** `POST /api/v2/projects` и `PUT /api/v2/projects/:id`
> принимают `members`, `group_members`, `everyone_role` (значения ролей — строки
> `owner`/`editor`/`viewer`):
> - `members` и `group_members` — **полная замена** набора (не слияние с текущим);
> - `everyone_role: null` — снять публикацию; `everyone_role: 'owner'` → `400 VALIDATION_ERROR`
>   (всем пользователям роль `owner` не выдаётся);
> - роль автора в `members` понизить нельзя → `400 VALIDATION_ERROR` (передача владения —
>   отдельная операция `POST /api/v2/projects/:id/transfer`, см. блок «Передача владения
>   (ADR-140 Ф3)» ниже);
> - автор всегда присутствует в `members` с ролью `owner` — сервер дописывает его при любой
>   записи состояния доступа (клиенту присылать не нужно, понизить нельзя);
> - неизвестная роль или не-объект на месте карты грантов → `400 VALIDATION_ERROR`;
> - `visibility` в теле запроса → `400 VALIDATION_ERROR` (величина производная, записывать нельзя);
> - менять доступ может только `canManage` (автор, участник с ролью `owner`, `LEAD`, `ADMIN`);
>   `EDITOR`/`viewer` → `403 FORBIDDEN`.
>
> Изменение доступа публикует `project.updated` в канал проекта `project:<id>` (ADR-162) и пишет
> аудит `scope:'projects'` (`action:'update'`, «было/стало» по полям доступа; запись
> best-effort — её ошибка не ломает мутацию). Журнал — `GET /api/v2/audit/security?scope=projects`
> (`ADMIN`/`AUDITOR`).
>
> **Группы — источник есть (ADR-140 Ф2).** Источник групп — claim `groups` из токена
> IdP (имя claim'а настраивается: `auth.oidc.groups.claim` / `SYNTH_OIDC_GROUPS_CLAIM`),
> отфильтрованный **allowlist'ом имён** (`auth.oidc.groups.allow` /
> `SYNTH_OIDC_GROUPS_ALLOW`): сверка точная и регистрозависимая, пустой allowlist →
> групп нет (fail-closed, «принять все» невозможно). Настройка Keycloak и разбор
> claim'а — [KEYCLOAK.md](KEYCLOAK.md) §2.5, конфиг — [CONFIGURATION.md](CONFIGURATION.md).
>
> Группы — **снимок на момент логина**: `User.groups` кладётся в cookie-сессию и
> обновляется только при повторном входе. Изменение состава групп в IdP само по себе
> не действует — нужен повторный вход.
>
> Гранты по группам применяются **везде, где принципал несёт `groups`**: в managed HTTP —
> роуты, список сессий и подписки хаба; в **ядре** — принципал хода (`AuthorityPrincipal.groups`,
> ADR-106 Ф4): группы фиксируются **при приёме ввода** (`POST /api/v2/sessions/:id/prompt`,
> постановка в очередь) и дальше не пересчитываются; из принципала они попадают в
> **тулы** агента (`extra.principal.groups`) и в **потолок хода** — роль участника
> считается тем же единым резолвером доступа (`resolveProjectAccess`), поэтому группа с
> ролью `viewer` даёт read-only ход, а `editor`/`owner` — обычный. В **гибриде** группы
> едут с удалённого backend: `RemoteUser.groups` → cookie v2 → локальный `User.groups`
> (обновление — при повторном входе).
>
> `/auth/status`, `/auth/session` и `/auth/me` отдают `groups` **только при непустом
> списке** (у пользователя без групп поле отсутствует — аддитивно). `PUT /auth/profile`
> группы **не принимает**: свой ACL пользователь не правит.
>
> Каталог групп, которые можно выдать, — `GET /api/v2/users/groups` (§5.14): источник —
> тот же allowlist.

> **Передача владения (ADR-140 Ф3).** `POST /api/v2/projects/:id/transfer` — отдельная
> операция смены владельца проекта: в `POST`/`PUT` состояние доступа пишется, но роль
> автора понизить нельзя, поэтому смена владельца — отдельный вызов.
>
> - **Тело:** `{user_id}` — id нового владельца; схема **строгая** (`.strict()`): нет
>   `user_id`/пустая строка или **лишнее поле** → `400 VALIDATION_ERROR` (опечатка в теле
>   иначе «передала бы владение не туда»).
> - **Право:** текущий владелец (`owner_id`) **или** `ADMIN`. `LEAD`, участник с ролью
>   `owner`, `EDITOR`/`VIEWER`, посторонний → `403 FORBIDDEN` (передача владения — не
>   «управление содержимым»; сквозной обзор `LEAD` права не даёт).
> - **Результат:** новый владелец становится `owner_id` **и** получает роль `owner` в
>   `members`; прежний владелец (если это другой пользователь) → роль `editor` — доступ
>   к содержимому сохраняется, право управления — нет. Правка **атомарна**
>   (`store.mutate` — чтение и запись под локом хранилища).
> - **Ответ:** `200` — DTO проекта (`owner_id`, `members`, `group_members`,
>   `everyone_role`, `visibility`).
> - **Ошибки:** `404 NOT_FOUND` (нет проекта); `403 FORBIDDEN` (нет права);
>   `400 VALIDATION_ERROR` — нет `user_id`/пустая строка, лишние поля, передача самому
>   себе, сервисная идентичность (`service:*` — владельцем человек не становится),
>   неизвестный или отключённый получатель (ищется **по ACL-id** — как в каталоге
>   `GET /api/v2/users/directory`, §5.14), `remote:`-проект (владение удалённого
>   проекта передаётся на сервере проекта, локальная копия прав доступа не имеет).
> - **Событие:** `project.updated { kind:'access' }` в канал проекта `project:<id>` (ADR-162) —
>   хаб пересчитывает подписки WS/SSE на каналы видимых проектов (новый владелец
>   получает события проекта, прежний теряет право управления).
> - **Аудит:** `scope:'projects'` (`action:'update'`) — снимок «было/стало», включая
>   `owner_id`; журнал — `GET /api/v2/audit/security?scope=projects` (`ADMIN`/`AUDITOR`).

> **Гибрид и журнал проекта (PROP-054).** Журнал вынесен из детали проекта, поэтому
> перенос между мирами идёт через постраничную страницу:
> - **fork-local** (сервер → локально): журнал догружается **страницами**
>   `GET /api/v2/projects/:id/log` (`remote/client.ts#getProjectLog`), обход страниц
>   ограничен капом — при его превышении журнал переносится частично (с предупреждением
>   в лог переноса), лучше потерять хвост, чем упасть на переносе;
> - **publish** (локально → сервер): журнал **не переносится** — `PUT`/`POST` проекта
>   поля `log` не принимают (в DTO детали его нет). Перенос журнала в этом направлении
>   не реализован; пока он нужен — переносите проект портативным архивом
>   (§5.8.1) или дописывайте журнал на сервере точечными операциями §5.8.2.

> **Гибрид: гранты не переносятся (ADR-140 Ф3).** Ось доступа (`members`/`group_members`/
> `everyone_role`) описывает права **людей и групп конкретного инстанса** — на другую
> сторону эти id не переносятся (там и людей/групп может не быть). Поэтому ни один
> перенос между мирами состояние доступа **не переносит**:
> - **publish** (локально → сервер) шлёт только контентные поля (имя, описание, иконка,
>   цвет, репозитории, план) — грантов в теле нет;
> - **fork-local** (сервер → локально) создаёт **локальный** проект в состоянии
>   «только автор» (`owner_id: 'local'`, `visibility: 'author'`), даже если на сервере
>   проект был доступен группе или всем пользователям.
>
> Перенос грантов после переноса — только вручную (`PUT /api/v2/projects/:id`,
> `POST /api/v2/projects/:id/transfer`).

> **Сессии при publish — уровнями зависимостей, чанками (дедуп по маркеру).** `syncProjectToRemote`
> (`remote/transfer.ts`) переносит сессии **уровнями**: зависимости раньше, `parent_id` и
> `references` переписываются на уже известные remote-id. Уровень режется на **чанки по 20**
> сессий (константа `IMPORT_BATCH_CHUNK`), на чанк уходит один
> `POST /api/v2/sessions/import-batch` (§5.5) вместо поштучных. Один HTTP-запрос = **один** хит
> лимита `limits.sessionOpsPerMinute` (§5.21), поэтому очень большой проект расходует несколько
> хитов (при дефолтных 10/мин — до 200 сессий в минуту); запросы переноса идут с увеличенным
> таймаутом **120 с** (`TRANSFER_TIMEOUT_MS` вместо дефолтных 15 с клиента), чтобы длинная
> история и крупные файлы не обрывались. Маркер дедупликации — локальный id сессии
> (`import.source_session_id`), поэтому повторный publish **обновляет** уже перенесённые сессии
> (`updated: true`), а не плодит дубли; унаследованный от прежнего переноса `sourceSessionId`
> из тела вырезается, чтобы цепочка A→B→C не уехала чужим id. Старый сервер без
> `/import-batch` (404/405) — один раз переключаемся на поштучный `POST /api/v2/sessions/import`
> **с текущего чанка** для этого и всех последующих уровней (совместимость гибрида).

> **Прогресс публикации — `GET /api/v2/projects/:id/publish/progress` (core, auth).**
> UI опрашивает его каждые 600 мс, пока идёт `POST /:id/publish` (нового канала событий
> не вводим — инвариант 6). Снапшоты — `remote/transfer-progress.ts`
> (`TransferProgressRegistry`): **in-memory**, ключ `userId:projectId`, TTL **10 минут**;
> в ответе только счётчики — без путей, имён файлов и секретов.
>
> | Поле | Значение |
> |---|---|
> | `active` | `true`, пока идёт перенос |
> | `phase` | `idle` \| `project` \| `sessions` \| `files` \| `done` \| `error` |
> | `percent` | целое 0..100, монотонно (не убывает) |
> | `sessions` | `{done, total}` — сессии |
> | `files` | `{done, total, bytesDone, bytesTotal}` — файлы |
> | `startedAt` / `updatedAt` | ISO-строка или `null` |
> | `error` | краткий текст при `phase:"error"`, иначе `null` |
>
> **Процент.** Обе фазы непусты — сессии 50 % (по количеству) + файлы 50 % (по байтам;
> если байтов нет — по количеству); непуста одна фаза — её доля = 100 %; обе пусты —
> 0 %, на финише `done` ставит 100 %. Успех — `active:false, phase:"done", percent:100`;
> ошибка — `active:false, phase:"error"` + `error`. **Не публиковали / неизвестный проект /
> чужой пользователь** — `{active:false, phase:"idle", percent:0}`, счётчики `0`,
> `startedAt`/`updatedAt: null`. `remote:`-id → `400 VALIDATION_ERROR`. Опрос старого core
> (эндпоинта нет, 404) — UI прогресс не показывает.

### 5.8.2 План, журнал и инварианты проекта (оба, PROP-054)

Точечные операции над рабочими данными проекта. Права — **по правилам проекта**
(ADR-089 §5.5/§5.8): чтение — право **чтения** проекта (`canReadProject`:
владелец/любой участник, включая `VIEWER`, а также `LEAD`/`ADMIN`); мутации —
право **изменения содержимого** (`canEditProjectContent`: `OWNER`/`EDITOR`/
`LEAD`/`ADMIN`). `VIEWER` читает, но не мутирует (инвариант 21). Проверка —
граничная (инвариант 16): в обработчиках проверок доступа нет.

| Метод | Путь | RBAC | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/projects/:id/plan` | read | План целиком: `{plan}` (`plan: null` — плана нет) |
| POST | `/api/v2/projects/:id/plan/items` | write | Создать пункт: `{title, description?, columnId?, priority?, dependsOn?, tags?}` → `{plan}`. Без `columnId` — колонка `backlog`, а её нет — первая по `order` |
| PATCH | `/api/v2/projects/:id/plan/items/:itemId` | write | Правка полей пункта: `{title?, description?, priority?, tags?, dependsOn?}` → `{plan}`. Версия плана **не требуется** (правка применяется к текущему пункту под локом хранилища) |
| PATCH | `/api/v2/projects/:id/plan/items/:itemId/move` | write | Перемещение: `{columnId, beforeItemId?, afterItemId?, version?}` → `{plan}`. После перемещения порядок колонки нормализуется в `0..n-1` |
| DELETE | `/api/v2/projects/:id/plan/items/:itemId` | write | Удалить пункт → `{plan}` |
| POST | `/api/v2/projects/:id/plan/columns` | write | Создать колонку: `{name, wipLimit?}` → `{plan}` |
| PATCH | `/api/v2/projects/:id/plan/columns/:columnId` | write | Правка колонки: `{name?, wipLimit?}` → `{plan}` |
| DELETE | `/api/v2/projects/:id/plan/columns/:columnId` | write | Удалить колонку: `{moveItemsTo: string\|null, version}` → `{plan}`. `moveItemsTo` — куда переносятся пункты (обязателен: пункты вместе с колонкой не удаляются); `version` обязателен |
| PUT | `/api/v2/projects/:id/plan/columns/order` | write | Новый порядок колонок: `{order: string[], version}` → `{plan}` (полный список id; не названные колонки остаются в конце) |
| GET | `/api/v2/projects/:id/log` | read | Страница журнала: `{entries, total, offset, limit, next_offset}`; `?limit=` (дефолт 50, максимум 200), `?offset=` (дефолт 0). **Новые записи сверху** |
| POST | `/api/v2/projects/:id/log` | write | Новая запись: `{text}` → 201 `{entry}` |
| PATCH | `/api/v2/projects/:id/log/:entryId` | write | Правка текста записи: `{text}` → `{entry}` (аддитивные `updated_at`/`updated_by`) |
| DELETE | `/api/v2/projects/:id/log/:entryId` | write | Удалить запись → `204` |
| GET | `/api/v2/projects/:id/invariants` | read | Инварианты: `{invariants, updated_at}` |
| PUT | `/api/v2/projects/:id/invariants` | write | Заменить инварианты: `{invariants}` → `{invariants, updated_at}` (last-write-wins) |

> **Версия плана (оптимистичная блокировка).** `plan.version` растёт на каждую
> мутацию плана. Операции `move`, удаление колонки и `columns/order` требуют
> версию (`version` в теле): при несовпадении — `409 PLAN_VERSION_CONFLICT`,
> в теле — **актуальный план** (`plan`) и `error.details.{expected,actual}`;
> клиент перечитывает план и повторяет правку. Одиночные правки полей пункта
> версии не требуют.
>
> **Ошибки:** `400 VALIDATION_ERROR` (тело невалидно, в т.ч. превышение лимита
> Markdown), `403 PROJECT_FORBIDDEN` (нет права изменения содержимого),
> `404 NOT_FOUND` (проекта/пункта/колонки/записи нет), `409
> PLAN_VERSION_CONFLICT`.
>
> **Лимиты Markdown** (`MARKDOWN_LIMITS` в `@itphx/synth-shared`): описание
> пункта плана — 16 КиБ, текст записи журнала — 16 КиБ, инварианты — 64 КиБ.
> Превышение — `400 VALIDATION_ERROR`.
>
> **События.** После мутации плана — `plan.updated` в **канал проекта**
> `project:<id>` (`{project_id, version}`); после мутации журнала — `project.updated`
> (`kind:'log'`), после мутации инвариантов — `project.updated`
> (`kind:'invariants'`) — в тот же канал проекта (ADR-162).
>
> **Гибрид (ADR-042/ADR-130).** Для удалённого проекта (`remote:<uuid>`)
> операции **форвардятся** на удалённый backend: метод, путь, тело и query
> (`limit`/`offset`) сохраняются, локальный id снимается (`remote:`-префикс).
> Права и валидация решает **удалённая сторона** (своим токеном и своими
> правилами проекта) — поэтому форвард происходит **до** локальной проверки
> доступа и валидации тела. Ответ удалённой стороны возвращается как есть:
> статус и тело (в т.ч. `409 PLAN_VERSION_CONFLICT` с актуальным планом),
> `204` — пустое тело. Ошибки транспорта — `502 OFFLINE` (сервер недоступен) и
> `401 UNAUTHORIZED`; гибрид не настроен (нет клиента) — `502
> REMOTE_UNAVAILABLE`.

> **Список проектов — постранично и сводкой (решение владельца, ломающее изменение).** `GET /api/v2/projects` отдаёт **страницу** `{projects, total, offset, limit, next_offset}` (массив больше не возвращается — обратная совместимость не поддерживается) и **сводку** проекта: тяжёлые поля `log` (журнал проекта) и `plan` (ADR-039) в списке не отдаются — списком они множили бы объём ответа. Полный DTO — в детали `GET /api/v2/projects/:id` (там `plan` остаётся, а `log` **вынесен** в страницу `GET /api/v2/projects/:id/log` — PROP-054). Остальные поля детали (имя, иконка, цвет, участники, workspace, репозитории, MCP-скоуп, политика памяти, статус-сообщения, `current_task`, `invariants`) в сводке сохраняются.
> **Пагинация списка.** `total` — число видимых проектов; `next_offset` — курсор следующей страницы (`offset + page.length`), `null` — страница последняя. Нечисловой/дробный/отрицательный `limit`/`offset` → `400 VALIDATION_ERROR`; `limit` выше 500 обрезается до 500.
> **Гибрид: пагинация через границу миров невозможна.** Удалённый список приходит **без** постраничной выдачи (старый сервер отдаёт массив), поэтому сквозной `next_offset` при наличии удалённых проектов — `null`, а `total` — сумма локального счётчика и удалённого.
> `workspace` (ADR-075): при `POST`/`PUT` каталог создаётся (`mkdir -p`). Managed: пустой `workspace` → авто-имя
> `slugify(name)` + суффикс под `workspacesRoot`; абсолютный внутри root нормализуется в относительный; вне root →
> `403 WORKSPACE_OUTSIDE_ROOT_DENIED`; смена `workspace` — владелец/LEAD/ADMIN, иначе `403 FORBIDDEN`.
> RBAC (backend, D5): `PUT` контент (`name`, `description`, `current_task`, `invariants`, `icon`, `color`, `repos`, `plan`) — owner/EDITOR/LEAD/ADMIN; `workspace` — owner/LEAD/ADMIN; `DELETE` — owner/LEAD/ADMIN; иначе `403 FORBIDDEN`. Изменение **состояния доступа** (`members`/`group_members`/`everyone_role`) — только `canManage` (автор·OWNER-участник·LEAD·ADMIN); `EDITOR`/`viewer` → `403 FORBIDDEN`.
> **Видимость `GET /api/v2/projects` и `GET /api/v2/projects/:id` (ADR-089 × PROP-133).** В списке `ADMIN`/`LEAD` видят **все** проекты, остальные — те, где у них есть **роль доступа** (владелец, участник `members`, грант по группе, режим «всем пользователям») — резолвер тот же, что и в DTO (см. блок «Доступ к проекту» выше). Чтение проекта по id — по той же роли (включая `VIEWER`), а также `ADMIN`/`LEAD`; иначе `403 FORBIDDEN`. Это **read-уровень**: он **не расширяет** права на изменение — `manage` (`workspace`/`DELETE`/MCP-скоуп) и `edit` контента остаются owner/EDITOR/LEAD/ADMIN, `VIEWER` читает, но не редактирует (см. `canRead` vs `canManage`/`canEditContent`).
> Tool-level RBAC (core-тулы чата, ADR-075/D5): `plan_write`/`project_log_write`/`project_log_update`/`project_log_delete`/`project_invariants_write` пишут только при owner/EDITOR (иначе `project.write_forbidden`) — те же доменные сервисы, что у HTTP-роутов.
> В core ролевых проверок нет (любой аутентифицированный). Core/standalone:
> абсолютный вне root — `deny` → `403`, `confirm` без `confirmOutsideRoot` → `409 WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED`.
> Ошибка создания каталога → `422 WORKSPACE_CREATE_FAILED`.

> **Проектные дефолты и allowlist LLM — `project.llm` (п.13).** Помимо `mcp`/
> `skills`/`executor` проект несёт секцию LLM-политики: дефолтную пару и потолок
> разрешённых агентов/моделей для **всех** своих сессий.
>
> | Поле | Тип | Значение |
> |---|---|---|
> | `defaultAgent` | `string \| null` | id агента реестра — дефолт новых сессий проекта |
> | `defaultModel` | `{provider, model} \| null` | дефолтная пара новых сессий; задаётся **целиком** (половина → `400`) |
> | `allowedAgents` | `string[] \| null` | **непустой** список — только эти агенты разрешены в сессиях проекта |
> | `allowedModels` | `{provider, model}[] \| null` | **непустой** список — только эти пары разрешены (элемент — пара целиком) |
> | `defaultReasoningLevel` | `'default' \| 'none' \| 'low' \| 'medium' \| 'high' \| null` | уровень размышлений новых сессий проекта (`ReasoningLevel`); неизвестное значение → `400` |
> | `defaultMode` | `'plan' \| 'act' \| 'yolo' \| null` | режим новых сессий проекта (`SessionMode`); неизвестное значение → `400` |
>
> Семантика: `null`/`''` у дефолта — снять дефолт; **пустой список = «ограничения
> нет»** (как у `ModelConfig.access.allow*`), а не «запрещено всё»; отсутствующее
> поле (`undefined`) значение не меняет (merge поверх текущей секции); секция без
> единого значения снимается целиком (`llm: null` в DTO). Запись секции — право
> управления проектом (`canManage`: owner/LEAD/ADMIN), как у `executor`.
>
> Новые умолчания (`defaultReasoningLevel`/`defaultMode`) применяются только к
> **новым явно создаваемым пользователем** сессиям проекта (`POST /sessions`,
> funnel): дочерние сессии саб-агентов (`parentId` / `sessionOrigin: 'subagent'`),
> форки и сессии, материализуемые из внешних событий/автоматизаций, их не
> получают. Приоритет `reasoningLevel`: явный непустой `settings.reasoningLevel`
> → `project.llm.defaultReasoningLevel` (дефолта инстанса нет); режим сессии
> `mode` — `project.llm.defaultMode`, иначе `'act'`. Существующие сессии не
> меняются.
>
> Валидация записи (`400 VALIDATION_ERROR`, ничего не пишется): агент и пара
> существуют в каталоге; `defaultModel` проходит **ACL модели** для
> запрашивающего (нельзя выбрать в дефолт недоступную модель — дефолт был бы
> нерабочим для всех, кому она запрещена); дефолт входит в **собственный**
> allowlist проекта (проект не противоречит себе). `model` здесь — **имя**
> модели (`ModelConfig.name`), не id каталога.
>
> Приоритет при создании сессии: **явный запрос** > **дефолт проекта** >
> **дефолт инстанса** (по агенту и по паре отдельно). `PATCH /sessions/:id`
> значения из проекта **не** подставляет — только явная смена.
>
> Нарушение allowlist: `403 AGENT_FORBIDDEN` / `403 MODEL_FORBIDDEN` с
> `details` (`{projectId, agent}` / `{projectId, provider, model}`) на
> `POST /sessions` и `PATCH /sessions/:id` (проверяется **фактическая** смена
> значения: «эхо» неизменной пары/агента не даёт 403). Уже существующая сессия
> при сужении списка не умирает: движок **мягко** уводит ход на дефолт проекта
> (агент — до сборки хода, модель — на шаге подготовки запроса) с событием
> `session.policy.model_substituted` в канал сессии; дефолта нет или он сам вне
> списка — ход не начинается (`model_forbidden`/`agent_forbidden`, fail-closed).
> Payload события: `{session_id, project_id, kind:'model'|'agent', requested,
> applied, source:'project'}`, где `requested`/`applied` — `{agent, provider,
> model}` с `null` в полях чужого вида. Списки каталога учитывают allowlist при
> явном `project_id` (`GET /models?project_id=`, `GET /agents?project_id=` —
> §5.10/§5.11), чтобы селект не предлагал запрещённое.

### 5.8.1 Портативный экспорт/импорт проекта — `/api/v2/projects` (оба, ADR-091 §6)

Перенос проекта между инстансами Synth: скачать самодостаточный архив
`<name>.synth-project.tar.gz` и импортировать его из UI/API. Единая фабрика
`createProjectPortableRoutes` для core и backend; работа — в ядре
(`packages/core/src/projects/portable.ts`). Архив содержит `manifest.json`
(sha256-записи), `project.json` и `sessions/<id>.json`; опционально `workspace/**`.
**По умолчанию секретов в архиве нет** (ключи, токены, credentials, `secrets/` не попадают), и
при упаковке session-payload'ов **вырезается карта обфускации LLM Gateway** (ADR-036):
`obfuscation_map` на уровне сессии и `metadata.secrets` — **рекурсивно, в любом месте payload'а**,
то есть по всем носителям сообщений сессии (`messages[]`, `pendingMessages[]`,
`checkpoints[].messages[]`) — архив проекта не вывозит секреты других
участников. Opt-in `?withSecrets=true` — **только** для `ADMIN`/`LEAD` (в core — локального
владельца); выдача фиксируется в аудите обслуживания (`export.created`, деталь
`withSecrets: true`), и такой архив — **сам секрет**. Импорт карту принимает, если она в архиве
есть, — архив, собранный с привилегированным opt-in, импортируется корректно.

Импорт — **materialization** (ADR-089, инвариант 15): создаётся **новый** `projectId`
и новые сессии (источник id → новый id в `idMap`), не через funnel `session.requested`.
`mergeInto` импортирует сессии в существующий проект. Ядро уведомляет хаб
(`onSessionCreated` → подписка владельца, ADR-089 инвариант 18). Операции фиксируются
в аудит-журнале обслуживания (`export.created`/`import.applied`, ADR-092).

**Контекст хранения инстанса.** Экспорт и импорт идут через `StorageContext` инстанса
(ADR-096), а не через собственный файловый контекст: на `storage.backend=postgres`
скачивание архива раньше отдавало 404 для всех БД-проектов, а импорт уходил в файловое
хранилище (split-brain).

**Журнал проекта в архиве (PROP-054).** В `project.json` архива журнал **есть** —
это `serializeProjectArchive` (сводка + `plan` + `log`), а не `serializeProject`
(деталь API, где журнала уже нет). Импорт восстанавливает записи в доменной форме
(camelCase: `createdAt`/`sessionId`/`author`/`updatedAt`/`updatedBy`), поэтому
round-trip экспорт → импорт журнала **не теряет** записи (регресс-тест —
`packages/core/src/projects/portable.test.ts`).

**Состояние доступа не переносится (PROP-133, ADR-140 Ф3).** В портативный архив
(`project.json`) состояние доступа **не попадает**: нет `members`/`group_members`/
`everyone_role` (и производной `visibility`) — id пользователей и имена групп чужого
инстанса в переносимом архиве бессмысленны. **Импорт его и не применяет** (иначе чужие
гранты «ожили» бы на чужом инстансе): при импорте проект создаётся в состоянии
**«только автор»** (`visibility: 'author'`), новый владелец — импортирующий (в core —
локальный пользователь). `--merge-into` (и `mergeInto`) состояние доступа **целевого**
проекта **не меняет** — гранты источника не просачиваются, целевой проект остаётся
видимым ровно той же аудитории, что и был. Перенести гранты можно только вручную после
импорта (`PUT /api/v2/projects/:id`).

То же правило — для переносов **между мирами в гибриде** (ADR-140 Ф3): `publish`
(локально → сервер) гранты не переносит, `fork-local` (сервер → локально) создаёт
локальный проект в состоянии «только автор» — подробности в §5.8.

| Метод | Путь | Сборка | RBAC (managed / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/projects/:id/export` | оба | auth / owner·участник·LEAD·ADMIN | Скачать портативный архив (стриминг): `Content-Type: application/gzip`, `Content-Disposition: attachment; filename="<slug>.synth-project.tar.gz"`, `Content-Length`; query `withWorkspace=true` (по умолчанию без `workspace/**`) и `withSecrets=true` (только `ADMIN`/`LEAD`, в core — локальный владелец; по умолчанию карта обфускации вырезана); нет проекта → 404 `NOT_FOUND`; нет права чтения → 403 `FORBIDDEN` |
| POST | `/api/v2/projects/import` | оба | auth / любая роль (в `mergeInto` — owner·EDITOR·LEAD·ADMIN) | Импортировать архив (multipart) → 201 `{projectId, sessionsImported, messagesImported, workspaceRestored, idMap}` |

**`POST /import`** — `multipart/form-data`: `file` (архив, обязательно), `name`
(имя нового проекта), `mergeInto` (id существующего проекта), `withWorkspace` (`'true'`
— распаковать `workspace/**`), `confirm` (`'true'`). **`confirm` не обязателен**: импорт в
новый/существующий проект не деструктивен (не удаляет данные), поэтому подтверждение не
запрашивается (`importProject` вызывается с `yes: true`), поле принимается для совместимости
с UI. Успех → 201 `ImportProjectResult`; имя нового проекта при коллизии получает суффикс
`(N)` (явное `name`, занятое → 409).

**Лимит загрузки.** Multipart `POST /import` ограничен `storage.maxUploadBytes`
(по умолчанию 100 МиБ, `DEFAULT_MAX_UPLOAD_BYTES`); DoS-защита проверяет заявленный
`content-length`, размер `File` и фактически прочитанные байты — превышение → 413
`PAYLOAD_TOO_LARGE`.

**Лимиты распакованного объёма.** Импорт ограничен не только размером загруженного файла, но и
**распакованным** объёмом архива (защита от archive-«бомб»): `DEFAULT_PROJECT_IMPORT_LIMITS` —
**100 000 записей**, **128 МиБ** на одну запись, **2 ГиБ** суммарно
(`packages/core/src/projects/portable.ts`). Проверка идёт **в момент чтения** архива: лимит одной
записи сверяется по заголовку tar **до** буферизации содержимого, суммарный — по сумме объявленных
размеров, число записей — по счётчику, поэтому превышение **обрывает разбор**, а не констатирует
факт после распаковки. Превышение → **400 `VALIDATION_ERROR`** с кодом `invalid-archive`
(существующий код, отдельный не вводился); лимиты переопределяются программно через
`ImportProjectOptions.limits`.

**Асимметрия экспорт/импорт.** Экспорт проекта лимитом распакованного объёма **не** ограничен —
архив пишется потоком на диск, распаковывать там нечего; ограничен **импорт**. Путь
**восстановления бэкапа инстанса** (`synth restore`, `POST /api/v2/maintenance/restore`) — другой
артефакт со своей политикой размеров и этими лимитами **не** ограничен.

**Коды ошибок.** 400 `VALIDATION_ERROR` (битый/повреждённый архив, несовпадение
sha256, небезопасный путь в архиве, небезопасный путь в `workspace/**` — симлинк на пути
или realpath-контейнмент, fail-closed, ошибка восстановления workspace, не-multipart тело или
отсутствие `file`, превышение лимитов распакованного объёма), 404 `NOT_FOUND` (нет проекта или цели `mergeInto`), 409 `CONFLICT`
(имя проекта занято), 413 `PAYLOAD_TOO_LARGE` (превышен лимит), 401/403 (нет кред/нет права
чтения или редактирования проекта). Источники — `packages/core/src/server/routes/project-portable.ts`,
`packages/core/src/projects/portable.ts`.

### 5.9 Providers — `/api/v2/providers`

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/providers` | оба | auth / auth | Список провайдеров |
| POST | `/api/v2/providers` | оба | ADMIN / auth | Создать/обновить |
| GET | `/api/v2/providers/:name` | оба | ADMIN / auth | Один (apiKey маскирован) |
| PATCH | `/api/v2/providers/:name` | оба | ADMIN / auth | Частичное обновление (в т.ч. `num_ctx`, `compatibility`) |
| PUT | `/api/v2/providers/:name` | оба | ADMIN / auth | Алиас PATCH — тот же обработчик (частичное обновление/сохранение записи; отсутствующее поле = «не менять») |
| DELETE | `/api/v2/providers/:name` | оба | ADMIN / auth | Удалить; **каскад** по моделям провайдера (tombstone + чистка дефолтов), ответ **200** со сводкой `{removed_models, cleared_defaults}` |
| POST | `/api/v2/providers/:name/test` | оба | ADMIN / auth | Проверка: каталог моделей **и** пробный чат через LLM Gateway; `ok` → 200, ошибка → **502**, исходы — в `reason` |
| GET | `/api/v2/providers/:name/status` | оба | ADMIN / auth | Статус локального раннера: `{loaded:[{model,size,sizeVram,expiresAt}], running}` для `ollama`; `unknown:true` — `/api/ps` недоступен; `unsupported:true` — тип провайдера не локальный. Кеш в памяти 2–5 с (`statusCacheTtlMs`, дефолт 3 с), `Cache-Control: no-store` |
| POST | `/api/v2/providers/fetch-icon` | оба | ADMIN / auth | Favicon домена (сырой data-URL); UI сохраняет иконку уже сжатой (маленький PNG data-URL) |
| POST | `/api/v2/providers/migrate-keys` | оба | ADMIN / auth | Перенос legacy plaintext-ключей в vault (`{migrated:[{name}], skipped:[{name,reason}]}`, идемпотентно) |

> **API-ключ провайдера — ссылка на vault, а не plaintext (ADR-151 фаза 3b).**
> В `providers/<name>.json` ключа больше нет: `POST`/`PATCH` с непустым `api_key`
> создают (или обновляют) запись vault `kind:'token'` с именем `<provider>-api-key`
> в скоупе `instance` и сохраняют в конфиге только ссылку `apiKeyRef
> {secretId, scope:'instance'}`; пустая строка снимает ссылку (и удаляет секрет,
> если на него никто не ссылается). **Значение не возвращается ни одним ответом** —
> только маска (`abc...xyz`) и `apiKeySource` (`env` | `vault` | `legacy` | `none`).
> Приоритет разрешения ключа: env `SYNTH_<NAME>_API_KEY` (алиас
> `SYNTH_PROVIDER_<NAME>_API_KEY`; `env` остаётся locked-источником) → vault по
> `apiKeyRef` → legacy `apiKey` в файле (совместимость чтения, `warn` в лог, `doctor`
> помечает как deprecated). Env-ключ в файл не пишется: `syncProvidersFromEnv` не
> сохраняет значение, резолвер читает env сам. Ошибки без значений: `409
> VAULT_UNAVAILABLE` (порт секретов не подключён), `secret_not_found`,
> `secret_kind_unsupported`, `secret_scope_mismatch`; миграция — `POST
> /providers/migrate-keys` (ADMIN), идемпотентно, отчёт без значений; аудит —
> `scope:'vault'` (create/update) и `scope:'models'` (update).

> **Поле `num_ctx` / `numCtx` (размер контекста).** Размер контекста
> провайдера (`ProviderConfig.numCtx`, у Ollama — `num_ctx`) задаётся полем
> `num_ctx` (он же `numCtx`) в теле `POST /api/v2/providers` и
> `PATCH /api/v2/providers/:name` — принимается целое > 0, `null`/`''` — сброс
> (невалидное → `400 VALIDATION_ERROR`). `GET /api/v2/providers` отдаёт значение
> как `num_ctx` (snake_case), `GET /api/v2/providers/:name` — как хранимое
> `numCtx` (camelCase). Приоритет: явный `numCtx` провайдера >
> `ModelConfig.contextWindow`. Поле также синхронизируется из env
> `SYNTH_PROVIDER_<NAME>_NUM_CTX` (`syncProvidersFromEnv`) и задаётся CLI-флагом
> `--num-ctx` у `synth config provider add`. `num_ctx` отправляется в теле
> запроса к нативному `/api/chat` (провайдер `type: ollama` всегда нормализует
> URL туда, снимая суффикс `/v1`, — с предупреждением в лог; OpenAI-совместимый
> путь — отдельный провайдер `type: openai`/`generic`). Альтернатива —
> окно на стороне Ollama (`OLLAMA_CONTEXT_LENGTH`/Modelfile).

> **Расширенные параметры провайдера: `keep_alive`, `concurrency`, `extra_body`.**
> Три необязательных поля записи провайдера (`ProviderConfig`), валидируются на
> `POST`/`PATCH`/`PUT /api/v2/providers` (`400 VALIDATION_ERROR`), отдаются
> `GET /` как `keep_alive`/`concurrency`/`extra_body` (snake_case) и
> `GET /:name` — как хранятся (`keepAlive`/`concurrency`/`extraBody`).
> `keep_alive` — строка до 32 символов (`'30m'`, `'1h'`, `'0'`) или целое
> −1…86400 (секунды, `-1` — держать бесконечно): уходит в тело нативного
> `/api/chat` Ollama, OpenAI-совместимые пути его игнорируют. `concurrency` —
> целое 1…64 (`0`/`null` — снять): поле **читается и валидируется**, планировщик
> одновременных запросов — отдельная задача. `extra_body` — дополнительные
> поля тела запроса (`top_k`, `min_p`, `repeat_penalty`, `seed`, …): объект,
> значения — примитивы/массивы примитивов/вложенный объект глубиной ≤ 2,
> сериализованный размер ≤ 4 КБ; зарезервированные ключи `messages`, `model`,
> `stream`, `tools`, `tool_choice`, `options` → `400` (их собирает код, `options`
> несёт `num_ctx`); семантика — **замена** целиком, `null` — снять. Уже
> сохранённые записи страхуются на отправке: зарезервированный ключ
> отбрасывается с `warn` (`applyExtraBody`). В ключ кеша `ProviderPool` поля **не**
> входят — они меняют тело запроса, а не экземпляр (как `timeout`/`retry`).
> Подробности — [PROVIDERS.md](./PROVIDERS.md) §3.5.

> **Слой совместимости провайдера — `compatibility` (ADR-117, 2026-10-30; нативные медиа — 2026-11-03).**
> Необязательный объект `ModelCompatibility`: `reasoningField` (имя reasoning-поля openai-chat,
> дефолт `reasoning_content`),
> `requireReasoning`, `maxTokensField` (`max_tokens` \| `max_completion_tokens`), `requireAssistantAfterTool`,
> `streamUsage`, `cacheTokensInPrompt` (семантика `usage.prompt_tokens`: `true` — OpenAI, кэш входит во
> вход; `false` — провайдер отдаёт только некэшированную часть, cloud.ru Foundation Models; не задано —
> авто-детект по ответу `cached_tokens > prompt_tokens`), `supportsToolChoice`, `cacheFormat` (`anthropic` \| `alibaba` — inline-маркеры
> `cache_control`, бюджет ≤4; при заданном значении `prompt_cache_key` не отправляется),
> `contentFormat` (`string` — дефолт: `content` строкой, массив частей только при вложениях; `parts` — legacy:
> текст всегда массивом частей),
> `requireFinishReason` (дефолт `true`), `supportsEffortUpdates` (дефолт `false`),
> `supportsNativeVideo` (дефолт `false`) и `nativeAudioFormats` (список контейнеров нативного пути:
> `wav` \| `mp3` \| `ogg`). Здесь это **дефолты провайдера** для всех его моделей; модель
> перекрывает поля точечно (`ModelConfig.compatibility`, §5.10), а ACL доступа к модели
> (`ModelConfig.access` — кому она доступна по ролям/пользователям/группам) задаётся **только
> на модели** и на провайдера не наследуется: см. §5.10 «ACL модели» и `403 MODEL_FORBIDDEN`.
> Семантика — **замена**: объект
> заменяет значение целиком (отсутствующее в объекте поле означает «авто», а не «сохранить прежнее»),
> `null`/`{}` — сброс, поле не передано — без изменений; неизвестное поле или неверный тип →
> `400 VALIDATION_ERROR` (опечатка не теряется молча). `GET /api/v2/providers` и `GET /:name` отдают
> `compatibility`, **только если он задан**. Приоритет резолва — модель → провайдер → эвристика →
> дефолт; эвристики: DeepSeek (`requireReasoning`), Mistral-семейство (`requireAssistantAfterTool`),
> нативный Ollama (`supportsToolChoice: false`), а для нативных медиа — матрица «тип протокола ×
> RouterAI-совместимый хост» (`nativeAudioFormats`/`supportsNativeVideo`).
> Семантика полей нативных медиа: «авто» (поле не задано) = серверная эвристика;
> `supportsNativeVideo: false` — «нативно не умеет»; **явный пустой список** `nativeAudioFormats` —
> «ни одного нативного формата» (аудио только через aux-модель). Пустой список перекрывает
> эвристику (`??` не схлопывает `[]`).
> Подробности и примеры — [CONFIGURATION.md](./CONFIGURATION.md)
> §«Каталог моделей».

> **Проверка провайдера (`POST /api/v2/providers/:name/test`) — каталог и пробный вызов.**
> Проверка читает каталог моделей (`BaseProvider.listModelsChecked`) и делает один короткий
> пробный чат (`maxTokens: 1`, промпт «ping») **через `GatewayProvider`** (guard,
> обфускация, rate limit, аудит — инвариант 3), поэтому `ok` означает «провайдер отвечает
> **и** вызов модели проходит», а не только «хост доступен». Тело опционально:
> `{chat:false}` отключает пробный чат (проверка остаётся честной ровно настолько,
> насколько позволяет каталог). Ответ: `{status: 'ok'|'error', reason, http_status,
> provider, type, url, model, models_count, models: string[], chat: 'ok'|'failed'|'skipped',
> running_models?: [{model, size, sizeVram, expiresAt}], message?, error?, catalog_error?, chat_error?}`.
> `running_models` — только для `ollama` и только когда раннер сообщает состав
> памяти (`GET /api/ps`); неизвестность поле **не** даёт (пустой список не
> выдаётся за «ничего не загружено»). `reason` — машинная причина:
> `ok` | `degraded` (каталог получен, а пробный чат — нет) | `auth_failed` (401/403) |
> `unreachable` (сеть: ECONNREFUSED/DNS/обрыв) | `timeout` |
> `bad_response` (ответ не каталог: не-JSON или нет массива `data[]`) |
> `provider_error` (5xx/429/прочий не-OK статус) | `not_supported` (404/405/501 — провайдер
> моделей не перечисляет; при живом пробном чате это `ok`). `status` (`ok`|`error`)
> оставлен полем обратной совместимости UI, рядом с ним — `http_status`.
> **HTTP: `ok` → 200, любая ошибка проверки → 502** (прежде проверка отвечала 200 и при
> мёртвом провайдере — «жив» без вызова модели); нет `baseUrl` → `400`; ключ не разрешается →
> `500` с машинным кодом (`providerApiKeyError`). Таймаут проверки — из
> `ProviderConfig.timeout` с клампом **5…60 с** (не задан — 30 с). Тело ответа провайдера
> попадает в `message` только после санитайза (`sanitizeProviderErrorBody`); значение
> ключа не отдаётся ни в каком поле.

> **Удаление провайдера — каскад по моделям (`DELETE /api/v2/providers/:name`).**
> Модели провайдера **удаляются** из каталога и получают **tombstone**
> (`StorageContext.modelRemovals`, kind `model-removal`), поэтому `POST /models/fetch`
> не воссоздаёт их у несуществующего провайдера; `defaultModel` провайдера и
> runtime-дефолт инстанса, указывающие на его модели, **очищаются** (висячая дефолтная
> пара ломала первый же ход). Ответ — **200** со сводкой
> `{removed_models, cleared_defaults}` (`cleared_defaults` — список из
> `provider-default`/`instance-default`), а не прежний `204` без тела (изменение
> осознанное: клиенту нужно показать, что случилось). Событие одно —
> `models.updated` (`{action:'provider', provider}`).

### 5.10 Models — `/api/v2/models`

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/models` | оба | auth / auth | **Страница** каталога моделей: `{models, total, offset, limit, next_offset}`; `?limit=` (дефолт 100, максимум 500), `?offset=` (дефолт 0). Фильтры: `?provider=` (точный id провайдера), `?enabled=true\|false` (только включённые/выключенные; legacy-алиас `?enabled_only=true` = `enabled=true`), `?search=` (подстрока без учёта регистра по id/имени/провайдеру), `?modality=` (модальность входа: `text`/`image`/`pdf`/`audio`/`video`), `?project_id=` (пересечение с проектным allowlist моделей `project.llm.allowedModels`, см. §5.8). DTO модели — плоский объект: `id`, `name`, `displayName?`, `origin?` (`catalog` — из каталога провайдера, `manual` — создана руками; поля нет — legacy-запись, трактуется как `catalog`), `provider` (**строка**, не объект провайдера), `description`, `enabled`, `isDefault`, `orphaned?` (провайдера модели нет в каталоге), `contextWindow`, `contextSource`, `maxOutputTokens`, `inputPrice`, `outputPrice`, `cacheReadPrice`, `cacheWritePrice`, `priceSource`, `currency`, `modalities?`, `requiresReasoning?`, `compatibility?`, `access?` (ACL модели — кому она доступна; поля нет — доступна всем). Список отдаётся **только доступными принципалу** моделями: `total`/`next_offset` считаются **после** фильтра ACL и проектного фильтра. ⚠️ **Ломающее изменение:** раньше отдавался `{groups:[{provider:{name,type,icon,defaultModel,currency}, models:[…]}]}` — теперь плоский список страницей (группировку по провайдеру клиент восстанавливает сам) |
| POST | `/api/v2/models` | оба | ADMIN / auth | Создать/обновить (upsert всей записи; `display_name`/`displayName` — подпись для человека, снимает tombstone) |
| PATCH | `/api/v2/models/:id` или `/api/v2/models?id=` | оба | ADMIN / auth | Частичное обновление: меняется **только переданное** (публикует `models.updated`). Две формы адресации: id в пути (`:id`) и id в query (`?id=`) — за прокси с `AllowEncodedSlashes Off` работает только вторая |
| POST | `/api/v2/models/bulk` | оба | ADMIN / auth | Массовое частичное обновление до **200** моделей одним запросом (атомарно; одно событие `models.updated` `{action:'bulk'}`) |
| POST | `/api/v2/models/fetch` | оба | ADMIN / auth | Синхронизировать с провайдерами (ошибки каталога — в `errors[]`/`error_details[]`, удалённые вручную модели — в `skipped_removed`, исчезнувшие из каталога — удаляются: `removed`/`removed_ids`/`skipped_in_use`) |
| DELETE | `/api/v2/models/:id` или `/api/v2/models?id=` | оба | ADMIN / auth | Удалить; при ссылках — `409 MODEL_IN_USE` + `details.refs`, `?force=1` очищает ссылки и удаляет. Две формы адресации: id в пути (`:id`) и id в query (`?id=`) |

> **Каталог моделей — постранично и плоско (решение владельца, ломающее изменение).** `GET /api/v2/models` отдаёт **страницу** `{models, total, offset, limit, next_offset}` — **массив больше не возвращается** (обратная совместимость не поддерживается). Раньше ответ был объектом `{groups:[{provider:{name,type,icon,defaultModel,currency}, models:[…]}]}`; теперь — плоский список моделей, у каждой `provider` — **строка** (id провайдера), а блок с метаданными провайдера (`type`/`icon`/`defaultModel`/`currency`) в ответе **нет** (тип/иконка/валюта провайдера — в `GET /api/v2/providers`). Фильтры и сортировка применяются **до** пагинации: `total` — число отобранных моделей (после всех фильтров), порядок — сначала провайдер, потом имя (`localeCompare`). Границы параметров **жёсткие** (в отличие от мягкой границы остальных списков): `limit` вне `1…500` (включая `0`) или нецелое число, `offset` нецелое/отрицательное → `400 VALIDATION_ERROR` — значение выше 500 **отвергается**, а не обрезается.
> **Фильтр `modality` и неизвестные модальности.** Модель под фильтр подходит, только если её `modalities` **известны** и содержат указанную модальность; модель с **неизвестными** модальностями (поля нет) под фильтр **не попадает** — подтвердить приём вложения нельзя (та же логика, что в туле `list_models`). Модальности **неизвестны** — фильтр не применяется только к конкретной модальности, молчаливого исключения модели из каталога не происходит.
> **Фильтр `enabled` — оба направления.** `enabled=true` — только включённые, `enabled=false` — только выключенные; `enabled_only=true` — legacy-алиас `enabled=true` (оставлен для старых клиентов). Значения `1`/`0` принимаются как `true`/`false`.
> **Гибрид: каталог — общий, пагинация локальная.** В гибриде локальный и удалённый каталоги сливаются **до** фильтров и пагинации (модель без известного провайдера отдаётся с `orphaned: true`, а не выбрасывается — см. ниже), поэтому `total`/`next_offset` считаются по объединённому набору — но удалённая часть приходит **без** постраничной выдачи (старый сервер отдаёт весь список), так что при наличии удалённых моделей `next_offset` может быть `null` раньше, чем список реально кончился.

> **Осиротевшие модели (`orphaned`) и `displayName`.** Модель, чьего провайдера нет в каталоге
> (провайдер удалён вручную или извне), в выдаче **остаётся** с `orphaned: true`: иначе запись
> жила в файлах, но была невидима в UI — её нельзя было даже удалить. Такая модель попадёт в счёт
> `total`, работает с фильтрами (`?provider=<имя>` тоже) и в чате непригодна (провайдера нет).
> `displayName` — подпись для человека: `name` — идентификатор модели **у провайдера** и уходит на
> провод в теле LLM-запроса, поэтому переименовать модель «для человека» можно только этим полем
> (в запрос к провайдеру `displayName` не попадает никогда, а в DTO поля нет, если оно не задано —
> тогда подпись — `name`).

> **Частичное обновление модели (`PATCH /api/v2/models/:id` или `PATCH /api/v2/models?id=<id>`).**
> Меняется **только переданное**; форма тела — как у `POST /models`
> (snake_case и camelCase равноправны, `null` у цен/модальностей/окна — сброс). Это
> предпочтительный путь правки: `POST /models` — upsert **всей** записи, и форма без всех полей
> затирала отсутствующие (`maxOutputTokens`, цены кэша, `modalities`, `requiresReasoning`,
> `contextWindow`). `id`/`name`/`provider` не меняются (ключи записи и провода). `display_name`:
> trim, пустая строка и `null` — сброс, длиннее **120** символов → `400 VALIDATION_ERROR`.
> Явно переданное окно помечается `contextSource: 'manual'` (иначе следующая синхронизация
> перезапишет его каталогом); перенесённое из записи — источник сохраняет. Валидируется **только
> присланное**: перенесённое из записи значение не пере-проверяется, а невалидное унаследованное
> (`contextWindow: 0` — так писал `POST /models/fetch`, когда окно неизвестно) нормализуется в
> `undefined` (поля в результирующей записи не будет). Явно присланный `0`/отрицательное/нечисло —
> по-прежнему `400 VALIDATION_ERROR` (контракт входа не ослаблен). Успешный PATCH
> публикует `models.updated` (`{action:'save', provider, modelId}`) — без него селект модели в чате
> и админ-панель держат старую строку (инвариант 27). Ответ — та же DTO, что у списка; 404 на
> неизвестный id.
>
> **Две формы адресации: `/:id` и `?id=` (обязательно для клиентов за прокси).** id модели
> содержит `/` (`<provider>/<model>`, а у части провайдеров и больше слэшей:
> `magnitude/hf:magnitudedev/Qwen4-…/…gguf`). В пути он кодируется `%2F`, а прокси с
> `AllowEncodedSlashes Off` (**дефолт Apache**) отклоняет такой путь **своим** 404 с телом
> `text/html` — до приложения запрос не доходит, и клиент видит «Request failed» вместо ответа API
> (так ломалось сохранение настроек модели и удаление модели). Query-строку прокси не разбирает,
> поэтому клиентам за прокси нужно использовать `?id=<url-encoded id>`; форма `/:id` сохранена для
> обратной совместимости (CLI, сторонние клиенты) и обслуживается **тем же** обработчиком —
> поведение, `writeGuard` и проекция service-key (`checkServiceProjectProjection`) у форм
> одинаковые. Пустой/отсутствующий `?id=` → `400 VALIDATION_ERROR` («id модели обязателен:
> ?id=<provider/model>»), а не 404.
>
> **`id` в пути — это `value.id` записи, а не обязательно ключ порта.** `GET /models` отдаёт
> `value.id`, поэтому клиент шлёт именно его; но у legacy-записей ключ хранилища может отличаться
> (`models/clef-flash.json` при `id: 'owu-systemone/clef-flash'`). Поэтому `PATCH`/`DELETE /models/:id`
> и upsert `POST /models` при промахе `load(id)` ищут запись перебором по `value.id` и работают с её
> фактическим ключом (в ответе/событии — канонический `id`). Совпадений несколько — неоднозначность,
> прежний `404 NOT_FOUND` (угадывать, какую запись править, нельзя).

> **Удаление модели: ссылки, `force` и tombstone (`DELETE /api/v2/models/:id` или
> `DELETE /api/v2/models?id=<id>[&force=1]`).** Перед удалением
> собираются ссылки из трёх источников: `agent` (`AgentDefinition.model` + его `provider`; агент без
> `provider` ссылается на модель по имени и тоже считается ссылкой), `provider-default`
> (`ProviderConfig.defaultModel`) и `instance-default` (runtime-пара `provider+model`). Без очистки
> ссылок ответ — **`409 MODEL_IN_USE`** с `details.refs: [{kind, id}]` (`id` — id агента / имя
> провайдера / `<provider>/<model>`). `?force=1` (он же `force=true`) **сначала очищает** ссылки
> (у агента снимаются `model`/`provider`, у провайдера — `defaultModel`, runtime-дефолт сбрасывается) и
> только потом удаляет модель — висячих ссылок не остаётся. Удаление пишет **tombstone**
> (`StorageContext.modelRemovals`), иначе `POST /models/fetch` воссоздаёт модель первым же
> «Обновить» (см. `skipped_removed` ниже); явный `POST /models` с тем же id tombstone **снимает**
> («пользователь передумал»). Событие — `models.updated` (`{action:'delete', provider, modelId}`).

> **Синхронизация каталога (`POST /models/fetch`): причины ошибок и удалённые модели.** Ошибка
> провайдера больше не растворяется в `fetched: 0` («у провайдера нет моделей»): причина идёт в
> `errors[]` строкой с кодом (`p1: auth_failed: <сообщение>`) **и** в `error_details[]` машинно —
> `[{provider, kind, status?, message}]`, где `kind` — `auth_failed` | `unreachable` | `timeout` |
> `bad_response` | `provider_error` | `not_supported` | `key_unavailable` (`errors[]` остаётся
> строковым ради обратной совместимости UI). Модели, удалённые вручную (tombstone), синхронизация
> **не воссоздаёт**: они пропускаются, а их число отдаётся в `skipped_removed` (поле есть только когда
> оно > 0).

> **Prune каталога: модели, которых провайдер больше не отдаёт (`POST /models/fetch`).**
> Каталог провайдера — источник истины, поэтому запись, которая есть в store, но пропала из
> каталога, **удаляется жёстко** (не мягкий флаг). Ответ получает аддитивные поля:
> `removed` (сколько удалено), `removed_ids` (их id, не больше **50** — ответ не должен расти
> вместе с каталогом) и `skipped_in_use` (кандидаты, оставленные из-за ссылок). Поля есть только
> когда соответствующее значение > 0; существующие поля не менялись.
> Защита от потери данных — четыре условия:
> - prune идёт **только** при успешно прочитанном (`!catalog.error`) **и непустом**
>   (`catalog.models.length > 0`) каталоге: ошибка 401/сеть/таймаут или пустой ответ иначе стёрли бы
>   весь каталог провайдера;
> - `origin: 'manual'` (создана руками через `POST /models`) **не удаляется**; отсутствие `origin` —
>   legacy-запись, трактуется как `catalog` (то есть удаляется, если провайдер её не отдаёт);
> - модель, на которую есть ссылки (`agent` / `provider-default` / `instance-default` — те же три
>   источника, что у `DELETE /models/:id`), **не удаляется**, а попадает в `skipped_in_use`: иначе
>   тихо ломается дефолтная пара или агент;
> - **надгробие не пишется** (`StorageContext.modelRemovals` не трогается): модель, вернувшаяся в
>   каталог, должна создаваться заново, а не блокироваться tombstone'ом.
> Удаление публикует `models.updated` (`{action:'fetch'}`) — как и любая запись каталога.
> `origin` проставляется при синхронизации (`catalog` — новым записям и backfill'ом существующим без
> поля) и при ручном создании (`manual`); `PATCH /models/:id` его **не меняет** (это свойство записи,
> а не поле правки) — иначе правка `displayName` у модели, созданной руками, снимала бы `manual` и
> следующая синхронизация её удалила бы.

> **Модальности входа модели (ADR-115, решение 2026-10-27).** В модели ответа `GET /api/v2/models`
> поле `modalities` (`AttachmentModality[]`: `text`/`image`/`pdf`/`audio`/`video`) **опционально**:
> заполняется `POST /api/v2/models/fetch` из каталога провайдера (`architecture.input_modalities`/
> `architecture.modality`) и переопределяется вручную через `POST /api/v2/models` (`null` — сброс).
> Поля **нет** = провайдер модальности не сообщил, значение неизвестно — ограничение не применяется
> (вложения не фильтруются, несовместимый тип отклоняет сам провайдер). Фоллбэка `['text']` и
> справочника модальностей в ядре нет.

> **Совместимость модели — `compatibility` и `requires_reasoning` (ADR-117, 2026-10-30; нативные медиа —
> 2026-11-03).** Модель может
> перекрывать провайдерский слой совместимости (§5.9) полем `compatibility` — тот же объект
> (`reasoningField`, `requireReasoning`, `maxTokensField`, `requireAssistantAfterTool`, `streamUsage`,
> `supportsToolChoice`, `cacheTokensInPrompt`, `cacheFormat`, `contentFormat`, `requireFinishReason`, `supportsEffortUpdates`,
> `supportsNativeVideo`, `nativeAudioFormats`), семантика **замены**: объект заменяет
> значение целиком, `null`/`{}` — сброс,
> поле не передано — без изменений, неизвестное поле/тип → `400 VALIDATION_ERROR`.
> У полей нативных медиа перекрытие точечное: `supportsNativeVideo: true` включает нативный блок
> `video_url` (по умолчанию — только у RouterAI-совместимых хостов), а `nativeAudioFormats`
> перечисляет принимаемые контейнеры (`wav`/`mp3`/`ogg`); **пустой список** — осмысленное значение
> «ни одного» (аудио только через aux-модель) и перекрывает эвристику.
> `requires_reasoning` (camelCase `requiresReasoning` тоже) — **shorthand** для
> `compatibility.requireReasoning`: `true` — поле reasoning обязательно у **каждого** assistant-сообщения
> (пустой строкой, если reasoning нет), `false` — принудительно выключить, `null` — сброс (снимает и
> shorthand, и `compatibility.requireReasoning`). Нормализация — `compatibility.requireReasoning ??
> requiresReasoning`. `GET /api/v2/models` отдаёт `compatibility` и `requiresReasoning`, **только если
> значения заданы**: отсутствие поля означает автоопределение (эвристика: тип/имя провайдера `deepseek`,
> URL с `deepseek.com`, id модели с `deepseek`), а не `false`. Нужно для DeepSeek-совместимых шлюзов с
> недефолтным именем провайдера/модели и для прокси с другим именем reasoning-поля (`reasoning`) или
> лимита вывода. Справка по полям и приоритету — [CONFIGURATION.md](./CONFIGURATION.md) §«Каталог моделей».

> **ACL модели — поле `access` (кому модель доступна).** Модели — **инстансные**
> сущности: проектных ролей в ACL нет, только пользователи инстанса, их роли
> (`ADMIN`/`USER`/`LEAD`/`AUDITOR`) и группы из claim'а IdP. Форма:
> `{allowRoles?: string[], allowUsers?: string[], allowGroups?: string[], denyRoles?: string[]}`.
> Семантика (единый резолвер `canUseModel`, `packages/core/src/models/model-access.ts`):
> - **дефолт** — модель доступна всем; ACL «активен», только если задан хотя бы один
>   **непустой** `allow*` **или** `denyRoles`. Непустой `access` без активных списков
>   (`{}`, `{allowUsers: []}`) ограничением **не** считается — это «ограничения нет», а не «никому»;
> - активный ACL: доступ = (`allowRoles` пуст **или** роль в списке) **И**
>   (`allowUsers` пуст **или** `userId` в списке) **И** (`allowGroups` пуст **или**
>   пересечение групп непусто) **И** роль **не** в `denyRoles` — **`denyRoles` приоритетнее
>   любого `allow*`**;
> - **`ADMIN` и сквозной `LEAD` — bypass**: видят и используют модель всегда (иначе
>   администратор запирает сам себя, а сквозной обзор перестаёт быть сквозным);
> - записи модели нет в каталоге (`undefined`) и сессия без владельца — **не блокируем**
>   (как и у `MODEL_DISABLED`: отсутствие записи не повод отказывать).
>
> **Кто проверяется — владелец сессии** (`resolveSessionModelAccessPrincipal`), а не
> запросивший: ход исполняется от имени владельца, и поведение HTTP/WS/движка не должно
> расходиться («202, а потом отказ»). Снимок ролей/групп запроса применяется, только если
> это тот же человек; `ADMIN`, открывший чужую сессию, свои роли ей **не** одалживает.
> Локальный владелец standalone (`local`) — `ADMIN` (инвариант 19: в single-user инстансе
> человек один, ACL не может запереть его же модель). Автоматизации (cron/таймеры/фоновые
> прогоны/steering и `task`) идут с ролями из профиля и **без групп** — ограничение «только
> по группам» для них **fail-closed** (осознанно: автоматизация не получает групповой доступ
> «за человека»).
>
> **Где принуждается (одно правило, пять точек).** Список каталога (`GET /api/v2/models` —
> недоступная модель не попадает ни в `models`, ни в `total`, ни в `next_offset`); приём
> промпта (`POST /api/v2/sessions/:id/prompt` — обе пары: сессии/тела и агента), создание
> сессии и смена пары в `PATCH /api/v2/sessions/:id` — **`403 MODEL_FORBIDDEN`** с
> `details: {provider, model}`; WS-кадр `send_message` — кадр `error` с тем же кодом **до**
> постановки в очередь (§3, транспорт); шаг подготовки хода движка (fail-closed:
> `errorType: 'model_forbidden'` до первого LLM-вызова — через него проходят cron/таймеры/фон/
> steering); тул `task` (отказ до создания дочерней сессии — иначе остался бы «пустой»
> ребёнок). Код `MODEL_FORBIDDEN` отдельный от `MODEL_DISABLED` намеренно: клиенту нужно
> различать «модель отключена администратором» и «вам эта модель не разрешена».
>
> **Разбор `access` в теле (`POST /models`, `PATCH /models/:id`, `POST /models/bulk`).**
> Как у `compatibility`: поле не передано — сохранить существующее; `null` — **снять
> ограничение**; объект — **замена** целиком (пустой объект равнозначен снятию); неизвестное
> поле, не-массив, нестроковое/пустое значение в списке, неизвестная роль → `400
> VALIDATION_ERROR` (опечатка в ACL не должна молча превращаться ни в «ограничения нет», ни
> в «никому»). В ответах `GET /models`, `POST /models`, `PATCH /models/:id` поле `access`
> отдаётся **как есть** (админке нужен сам ACL), но у моделей без ограничения поля **нет**.
> Гейты правила — `packages/core/src/models/model-access.test.ts`,
> `server/routes/models.access.test.ts`, `sessions-prompt-availability.test.ts`, `server/app/ws-events.test.ts`,
> `engine/orchestrator/phases/process-setup.test.ts`, `engine/tools/task/tool.test.ts`.

> **Массовое обновление каталога (`POST /api/v2/models/bulk`).** Тело:
> `{ids: string[], patch: object}` — `ids` от **1** до **200** непустых id моделей (больше —
> `400 VALIDATION_ERROR`; дубликаты схлопываются), `patch` — набор полей **как у
> `PATCH /models/:id`** (меняется только переданное, `access: null` снимает ограничение).
> **Атомарность:** сначала валидируются **все** записи «всухую», затем пишутся — ошибка в
> любой записи → `400 VALIDATION_ERROR` с `details: {id, reason}` и **ни одной** записи
> (частично обновлённого каталога не бывает). Неизвестный id — **не** ошибка батча: он идёт
> в `skipped: [{id, reason: 'not_found'}]`. Ответ: `{updated, ids, skipped}`, где `updated`
> — число **фактически изменённых** записей (патч мог совпасть с текущим значением — тогда
> `updated: 0`), `ids` — найденные записи. Событие — **одно** `models.updated` с
> `action: 'bulk'` (и только если что-то изменилось): иначе селект модели в чате и
> админ-панель дёргались бы N раз (инвариант 27); конкретных id в payload нет — клиенты
> перечитывают каталог целиком.

### 5.11 Agents — `/api/v2/agents`

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/agents/all` | оба | ADMIN / auth | Все агенты (админка). Параметр `?project_id=` **не** применяется: по этой витрине настраивают проектный allowlist агентов — скрывать в ней агентов значило бы «нельзя внести в список то, чего не видно» |
| GET | `/api/v2/agents` | оба | auth / auth | Только primary-агенты. С `?project_id=<id>` список — **пересечение** с проектным allowlist агентов (`project.llm.allowedAgents`, см. §5.8); `default_agent` в ответе — агент, которого проект разрешит (дефолт проекта, если инстансный в список не входит). Без `project_id` — прежнее поведение |
| POST | `/api/v2/agents` | оба | ADMIN или scope `automation:install` / auth | Создать/обновить |
| GET | `/api/v2/agents/:id` | backend | ADMIN | Агент + builtin/override |
| DELETE | `/api/v2/agents/:id` | оба | ADMIN или scope `automation:install` / auth | Удалить custom / сбросить built-in |
| PATCH | `/api/v2/agents/:id/enabled` | backend | ADMIN или scope `automation:install` | `{enabled}` |

> **Запись агентов — «роль ADMIN **или** scope `automation:install`» (ADR-052).**
> Зонтичный scope установщика пакетов расширений: агент вместе с ролевым
> промптом — часть пакета. Guard — `requireAdminRoleOrScope('automation:install')`:
> для service-key достаточно **любого** из двух (scope `automation:install`
> **или** роль `ADMIN` среди ролей ключа — прежние права ключа с ролью ADMIN
> не отбираются); для интерактивных кред требуется роль `ADMIN`
> (401 `UNAUTHORIZED` без аутентификации, 403 `FORBIDDEN` без роли, 403
> `SCOPE_REQUIRED` — у service-key без scope и без роли ADMIN). В core
> (standalone) интерактивный доступ — `auth`, service-key — тот же scope **или**
> роль ADMIN. Scope `addons:install` создание агентов **не** открывает.

> **Ролевой промпт агента (ADR-126/ADR-089).** `POST /api/v2/agents` принимает необязательное
> поле `role_prompt` (алиас `rolePrompt`) — **содержимое** ролевого промпта (не путь). Файл роли
> пишется в `{dataDir}/context/roles/<contextFile>` (`contextFile` агента, иначе `<ID_АГЕНТА_UPPER>.md`)
> и имеет приоритет над системным `prompts/roles/` (резолв — `getRolePrompt`). Запись атомарная
> (tmp → rename); уже существовавший файл с другим содержимым перезаписывается (явная установка) —
> факт отражается в ответе (`role: {file, written, replaced}`) и в логе `AGENTS`. Право — то же, что на
> создание агента (managed — ADMIN, standalone — auth). Контент роли в определение агента не
> сохраняется: агент ссылается на файл через `contextFile`.
> **Группы агента (ADR-126 §9).** Необязательное поле `groups` (массив строк) — привязка скиллов
> по `metadata.synth.groups`; приоритет `body → existing → builtin`, пустые/дубли/не-строки отбрасываются.
> Поле возвращается в `GET /agents/all` (`groups`) и в ответе `POST /agents`.

### 5.12 Файлы — `/api/v2/fs`

| Метод | Путь | Сборка | RBAC | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/fs` | оба | auth | Список каталога: `{path, entries, truncated}`; `?project_id=&path=&maxDepth=&includeHidden=`. `maxDepth` — **не выше 3** (`MAX_FS_LIST_DEPTH`; большее значение из запроса молча обрезается до 3), при `maxDepth>0` рекурсивный обход ограничен **10 000 записей** (`MAX_FS_LIST_ENTRIES`): по исчерпании бюджета обход прекращается, в ответе `truncated: true` (ответ **неполный**). При `maxDepth=0` (дефолт) список не рекурсивный и лимит записей не применяется |
| GET | `/api/v2/fs/read` | оба | auth | Содержимое: `{path, content, size, encoding}`; `?project_id=&path=`. **Cap чтения** — `storage.maxReadBytes` (по умолчанию 5 МиБ, env `SYNTH_MAX_READ_BYTES`): размер известен из `stat`, содержимое в память не читается. Файл **больше лимита** или **бинарный** → `413` с машинным кодом `FILE_TOO_LARGE` и `details: {maxReadBytes, size, reason}` (`reason`: `size` — велик размер, `binary` — не текстовый файл) |
| GET | `/api/v2/fs/raw` | оба | auth | Предпросмотр файла (медиа/PDF) байтами потоком; `?project_id=&path=`. **Inline** — только семейства `INLINE_PREVIEW_KINDS` (`image`/`video`/`audio`/`pdf`): `Content-Type` по расширению (`fileMime`) + `Content-Disposition: inline`; всё остальное (HTML, код, текст, неизвестное) → `application/octet-stream` + `attachment` (не `inline`, иначе HTML исполнился бы в origin приложения — XSS). SVG — `image/svg+xml` + `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`. Всегда `Accept-Ranges: bytes`, `ETag` (размер + mtime), `Last-Modified`, `Cache-Control: private, no-cache`, `X-Content-Type-Options: nosniff`. `Range: bytes=…` → `206` + `Content-Range`; `If-None-Match` → `304`; недостижимый диапазон → `416`. **Cap** — `storage.maxPreviewBytes` (по умолчанию 100 МиБ, env `SYNTH_MAX_PREVIEW_BYTES`): файл больше лимита → `413` `FILE_TOO_LARGE` + `details: {maxPreviewBytes, size, reason:'preview_size'}`. Удалённый (`remote:`) проект проксируется в удалённый мир (заголовок `Range` пробрасывается) |
| GET | `/api/v2/fs/search` | оба | auth | Поиск файлов по workspace (ADR-126 §2, см. блоки ниже): `?project_id=&q=&limit=`. Обход рекурсивный; пропускаются скрытые имена (любое `.…`, в т.ч. `.git`/`.worktrees`) и `node_modules`, симлинки не обходятся, собираются только файлы; кап сканирования — **50 000 файлов** (`MAX_FS_SEARCH_SCAN`). `q` — **регистронезависимая подстрока** относительного POSIX-пути (пусто — все файлы). Ранжирование: basename начинается с `q` → basename содержит `q` → путь содержит `q`, внутри группы — `path` asc. `limit` — дефолт 50, клэмп **1..200** (мусор/пусто → дефолт). Ответ `{entries: [{path, kind}], truncated}` (`kind` — семейство файла по расширению; `truncated: true` — обход оборван капом или совпадений больше `limit`) |
| GET | `/api/v2/fs/stat` | оба | auth | Пакетная проверка существования путей: `?project_id=&path=…&path=…` (параметр `path` повторяется, **до 200** путей; больше → `400 VALIDATION_ERROR`). Ответ `{entries: [{path, exists, isFile, kind}]}` **в порядке запроса**; `kind` — семейство файла по расширению (`null` — пути нет либо это каталог). Путь вне workspace, несуществующий путь и ошибка ФС **неотличимы**: `{exists:false, isFile:false, kind:null}` (причину не раскрываем) |
| POST | `/api/v2/fs/write` | оба | auth | `{projectId, path, content}` |
| POST | `/api/v2/fs/upload` | оба | auth | multipart: `project_id`, `path`, `file`; лимит размера (по умолчанию 100 МиБ, `DEFAULT_MAX_UPLOAD_BYTES`) → `413 PAYLOAD_TOO_LARGE` |
| GET | `/api/v2/fs/download` | оба | auth | Скачать; `?project_id=&path=` |
| DELETE | `/api/v2/fs` | оба | auth | Удалить файл/пустой каталог; `?project_id=&path=` |
| POST | `/api/v2/fs/mkdir` | оба | auth | `{projectId, path}` |
| POST | `/api/v2/fs/move` | оба | auth | `{projectId, sourcePath, targetPath, targetProjectId?}` |
| GET | `/api/v2/fs/workspace-root` | оба | auth (managed → `403 FORBIDDEN`) | Подкаталоги корня workspace (ADR-075); `?includeHidden=` → `{root, entries}` |
| GET | `/api/v2/fs/workspace-root/browse` | оба | auth (managed → `403 FORBIDDEN`) | Список внутри корня (ADR-075); `?path=&includeHidden=` → `{root, path, entries}` |
| POST | `/api/v2/fs/workspace-root/mkdir` | оба | auth (managed → `403 FORBIDDEN`) | Создать каталог в корне (ADR-075); `{path, confirmOutsideRoot?}` → 201 `{created, path}` |

> **Параметр `session_id` — рабочий каталог сессии (ADR-114).** Любой ФС-роут `/api/v2/fs/*` (кроме `workspace-root*`) принимает опциональный `session_id`:
> `query` — для **всех** методов, включая `POST`/`DELETE`; для `POST /write`, `/mkdir`, `/move` и `POST /upload` (multipart) допускается и в теле (`session_id`/`sessionId`).
> Без `session_id` поведение прежнее (база — `project.workspace`). С `session_id`:
> - сессия загружается по метаданным → нет сессии `404 NOT_FOUND`;
> - проектная проекция service-key (`allowedProjects`, ADR-052) применяется **по проекту сессии** — до RBAC и до ФС (`403 PROJECT_FORBIDDEN`);
> - `project_id` запроса, если передан, обязан совпадать с проектом сессии → иначе `403 FORBIDDEN`;
> - доступ — как у prefix-guard сессий (§5.5): `GET`/`HEAD` — чтение, мутации — запись; чужой/нет доступа → `403 FORBIDDEN`; нет доступа к проекту сессии (managed RBAC) → `403 FORBIDDEN`; в managed сессия без проекта → `400 PERMISSION_DENIED`; у проекта нет workspace → `400 WORKSPACE_NOT_SET`;
> - архивная сессия (ADR-154): чтение разрешено, запись → `409 SESSION_ARCHIVED`;
> - база путей — `session.worktree.directory`, если сессия привязана к worktree (каталог обязан лежать внутри `workspacesRoot` — иначе `403 FORBIDDEN`; обязан существовать и быть каталогом — иначе `409 WORKTREE_DIRECTORY_MISSING`, fail-closed, тихого фоллбека в `project.workspace` нет), иначе `project.workspace`, а в standalone без проекта — дефолтный рабочий каталог (`defaultWorkingDir`);
> - контейнмент путей — внутри **базового каталога** сессии: выход через `..`, абсолютным путём или симлинком наружу → `403 PATH_TRAVERSAL`;
> - `POST /move` с `targetProjectId` — приёмник резолвится от workspace **целевого** проекта (не от сессии);
> - `fs.changed` session-scoped HTTP-мутации несёт в payload опциональный `session_id` (см. §3.3, адресация — канал проекта).
> UI передаёт `session_id` в файловых вызовах (просмотрщик/редактор, кликабельные пути чата → `/fs/stat`, `@`-пикер → `/fs/search`, раздел «Файлы» вкладки «Ссылки»); id session-вкладок — `file-s:<sessionId>/<path>` и `edit-s:<sessionId>/<path>` (проектные — `file-<project>/<path>` / `edit-<project>/<path>`), режим «Изменения» (git-diff) в session-вкладке скрыт — git-роуты сессий не знают.
> `workspace-root*` (ADR-075): абсолютный путь внутри `workspacesRoot` работает; вне root — по политике. Ручной выбор workspace — только standalone: в managed (`requireProjectId`) все три маршрута отдают `403 FORBIDDEN` для любой роли (каталог проекта авто-провижнится, перечень управляемых workspace не раскрывается).
> `POST /upload` — лимит размера файла (по умолчанию `DEFAULT_MAX_UPLOAD_BYTES` = 100 МиБ, переопределяется опцией `FsRoutesOptions.maxUploadBytes`); проверяется троично (заявленный `content-length`, `File.size`, фактический размер прочитанных байт) → `413 PAYLOAD_TOO_LARGE` (фактический размер — защита от лживого/отсутствующего `content-length`).
> **Чтение файла — cap `storage.maxReadBytes` (решение владельца).** `GET /fs/read` больше не отдаёт файл целиком любого размера: размер известен из `stat` **до** чтения содержимого, поэтому файл больше лимита (по умолчанию 5 МиБ) или бинарный → `413` `FILE_TOO_LARGE` с `details: {maxReadBytes, size, reason}`. Клиент читает `details` машинно, а не разбирает текст сообщения. Раньше бинарный файл отдавался как `{content:'', encoding:'binary'}` — теперь это тот же отказ `413` (причина — в `details.reason`). Лимит настраивается конфигом `storage.maxReadBytes` / env `SYNTH_MAX_READ_BYTES` (приоритет env > config > дефолт) — см. [CONFIGURATION.md](./CONFIGURATION.md) §«Хранилище и рабочий каталог».
> **Предпросмотр файла — `GET /fs/raw` (inline-allowlist, `Range`, cap).** Отличие от `/read` (текст в JSON) и `/download` (вложение): байты идут потоком (`createReadStream` + `Readable.toWeb`), MIME — по расширению, поддерживается seek (`Range`/`206` для видео/аудио), условный запрос (`ETag`/`304`) и отдельный лимит `storage.maxPreviewBytes`. **Inline разрешён только семействам** `INLINE_PREVIEW_KINDS` (`image`/`video`/`audio`/`pdf`, экспорт `@itphx/synth-shared`); HTML/CSS/JS/текст/код и неизвестные расширения отдаются как `application/octet-stream` + `Content-Disposition: attachment` — прямой `inline` для `text/html` выполнил бы скрипты в origin приложения (XSS). SVG — активное содержимое, поэтому документ изолирован заголовком CSP (`default-src 'none'; style-src 'unsafe-inline'; sandbox`). `Range` понимает `bytes=start-end`, `bytes=start-` и `bytes=-suffix`; неразборчивый/множественный диапазон игнорируется (файл отдаётся целиком), недостижимый → `416` + `Content-Range: bytes */<size>`. `HEAD` — те же заголовки без тела. `404 NOT_FOUND` (нет файла), `400 IS_DIRECTORY` (путь — каталог) — как у соседних FS-роутов.
> **Рекурсивный листинг — глубина и бюджет записей.** `maxDepth` ограничен **3** (было 10): глубокий обход каталога и объём ответа на него неконтролируемо растут. При `maxDepth>0` обход идёт с бюджетом в **10 000 записей** — по исчерпании он прекращается, а в ответе `truncated: true` (список **неполный**; клиент обязан это учитывать и не считать список исчерпанным). При `maxDepth=0` (дефолт) список не рекурсивный, бюджет не применяется и `truncated` всегда `false`.
> **Поиск файлов и пакетная проверка путей — `GET /fs/search` и `GET /fs/stat` (ADR-126 §2).** Отдельная роут-фабрика (`server/routes/fs-search.ts`, смонтирована на `/api/v2/fs` рядом с `createFsRoutes`), границы — те же, что у остальных FS-роутов: проектная проекция service-key (`allowedProjects`, ADR-052) → доступ к проекту (`authorizeProject` → `403 FORBIDDEN`) → резолв workspace проекта (managed без `project_id` → `400`, standalone без проекта — плоский root). Ошибки — в `FsError`-форме, как у соседних роутов.
> **`GET /fs/search` — динамический источник `@`-пикера.** `q` — подстрока относительного POSIX-пути, без учёта регистра; пустое `q` отдаёт первые `limit` файлов по пути. Ранжирование: 0 — basename начинается с `q`, 1 — basename содержит `q`, 2 — путь содержит `q`; внутри группы — `path` asc. Лимит выдачи `limit` (дефолт 50) клэмпится в **1..200**; `truncated: true` — обход оборван капом 50 000 файлов (`MAX_FS_SEARCH_SCAN`) **или** совпадений больше `limit` (ответ неполный). Скрытые имена и `node_modules` не обходятся, симлинки не обходятся, каталоги в выдачу не попадают. `session_id` (см. блок выше) переводит поиск на рабочий каталог сессии (worktree).
> **Индекс путей `GET /fs/search` (in-memory, TTL 30 с).** Результат полного обхода кэшируется по абсолютному `base` внутри фабрики роутов (`server/routes/fs-search-index.ts`): TTL **30 с**, до **8** записей, бюджет ≈ **8 МиБ** (LRU-эвикция по числу записей и суммарному объёму путей), single-flight (параллельные запросы по одной базе делят один обход). Кэшируются только **полные** сканы без ошибок чтения каталогов (`truncated`-скан и скан с ошибкой чтения не кэшируются). Инвалидация — по событию `fs.changed` через шину: сбрасываются **все** записи проекта (включая worktree-базы его сессий). `q=''` — быстрый путь: первые `limit` путей из отсортированного (asc) списка; `truncated` = скан обрезан капом **или** результатов больше `limit`. **Следствие для потребителей:** внешние изменения без события `fs.changed` (импорт из CLI, правки в терминале/через `execute_shell`, git-роуты без событий, скрипт-шаги пайплайнов) могут быть видны с задержкой до TTL — 30 с.
> **`GET /fs/stat` — пакетная проверка существования.** `path` повторяется в query (один путь — допустимо); **больше 200 путей → `400 VALIDATION_ERROR`**. Ответ — в порядке запроса; `kind` (`fileKind` по расширению) заполняется только для файла. Отказ (путь вне workspace / нет файла / ошибка ФС) неотличим от отсутствия — `{exists:false, isFile:false, kind:null}`; существование каталога различается через `exists:true, isFile:false`.
> `confirm`: browse разрешён, mkdir требует `confirmOutsideRoot: true`, иначе `409 WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED`.
> `deny`: `403 WORKSPACE_OUTSIDE_ROOT_DENIED` (в т.ч. traversal `..`); protected-paths → `403 PROTECTED_PATH_DENIED`.
> `mkdir` существующего пути → `409 ALREADY_EXISTS`; несуществующий каталог browse → `404 NOT_FOUND`, не каталог → `400 NOT_A_DIRECTORY`.
> `move` с необязательным `targetProjectId`/`target_project_id` — межпроектный перенос (файл/каталог), локально между workspace; с удалённым (`remote:`) проектом в любой стороне → `400`; существующая цель → `409 ALREADY_EXISTS`, отсутствующий источник → `404 NOT_FOUND`.
> Единая (core) реализация: `FsError`-форма; backend монтирует core-фабрику с `deny` (managed) и обязательным `project_id`;
> standalone — политика из `settings/workspace-policy`, без `project_id` — плоский root, проект без workspace — fallback на root.

### 5.13 Context — `/api/v2/context` (core+backend)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/context/files` | ADMIN / auth | Список; `?category=user\|role\|system` |
| GET | `/api/v2/context/files/:name` | ADMIN / auth | Содержимое; `?category=` |
| POST | `/api/v2/context/files/:name` | ADMIN / auth | Сохранить `{content, category}` или `{action:'toggle'}` |
| DELETE | `/api/v2/context/files/:name` | ADMIN / auth | Удалить; `?category=` |
| POST | `/api/v2/context/files/:name/restore_to_default` | ADMIN / auth | Восстановить системный; `?category=` |
| GET | `/api/v2/context/enabled` | ADMIN / auth | `{enabled:[]}` |
| POST | `/api/v2/context/enabled` | ADMIN / auth | `{files:[]}` |

### 5.13.1 Проектные инструкции — `/api/v2/context/instructions` (core+backend, ADR-069)

Read-only прозрачность загруженных проектных инструкций (`AGENTS.md` и совместимые).

| Метод | Путь | RBAC | Назначение |
|---|---|---|---|
| GET | `/api/v2/context/instructions?session_id=<id>` | owner/ADMIN | Снимок для workspace проекта сессии; сессия без проекта → пустой результат, `diagnostics[].code='no-project'` |
| GET | `/api/v2/context/instructions?project_id=<id>` | owner/LEAD/ADMIN | Снимок для проекта |
| GET | `/api/v2/context/instructions/used?session_id=<id>` | owner/ADMIN | **Фактически использованные** инструкции последнего хода (реестр движка, не скан): `{session_id, files:[{path,chars,truncated,scanned,blocked}], total_chars, total_raw_chars, total_limited, updated_at}`; без снимка — пустой `files` и `updated_at:null`. Нужен после перезагрузки страницы: события `context.instructions_loaded` не воспроизводятся |

Ответ: `{ session_id?\|project_id?, enabled, cap: { chars, source: 'dynamic'\|'override', contextWindow }, files: [{ path, kind, label?, url?, chars, truncated, status, scan? }], diagnostics: [{ level, code, message, path?, kind? }] }` — структура из резолвера
ADR-069 Ф2a (`engine/context/instructions.ts`); `status` — `loaded`/`truncated`/`blocked`/`dedup`/`skipped`/`untrusted`/`skipped-install-tree`/`excluded`/`fetch-error`. Без `session_id`/`project_id` → 400; неизвестный id → 404; чужой доступ → 403. Запись в хранилище не выполняется.

### 5.14 Users — `/api/v2/users` (backend; список/детали — ADMIN или scope `users:read`, каталог — любой аутентифицированный)

> **Признак фичи** — `features.users` в `GET /api/v2/meta` (§5.4): инстанс сам
> объявляет, обслуживает ли он `/api/v2/users*`. Managed backend — всегда `true`
> (маршрут смонтирован); core standalone (чистый) — `false` (маршрута нет,
> проксировать нечего); core в гибриде — `true` ровно тогда, когда удалённый
> backend подключён (тогда локальный core проксирует `/api/v2/users` на него).
> Отсутствие признака = «фичи нет» (fail-closed). Клиент не строит догадок о
> доступности эндпоинта — читает признак.

Чтение списка/деталей доступно роли `ADMIN` **или** service-key со scope
`users:read` (машинное чтение профилей/идентичностей аддонами); мутации —
только `ADMIN`. `GET /:id` возвращает `identities` профиля (ADR-089,
snake_case: `provider`, `external_id`, `username?`, `display_name?`,
`linked_at`, `linked_by?`); список (`GET /`) идентичности **не** включает
(не раздувать выдачу — детали идут в `/:id`).

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/v2/users` | Список профилей (без `identities`) |
| GET | `/api/v2/users/directory` | Каталог пользователей для выбора участников проекта (PROP-133): `{users:[{id, username, display_name}], total, offset, limit, next_offset}`; `?limit=` (дефолт 50, максимум 200), `?offset=` (дефолт 0), `?q=` — поиск по `username`/`display_name` без учёта регистра. **Доступ — любой аутентифицированный** (не только `ADMIN`). ⚠️ `id` — **ACL-id** (пространство `User.id`), а не `profile.id` — см. блок «id в каталоге — ACL-id» ниже |
| GET | `/api/v2/users/groups` | Каталог групп для выбора участников проекта по группам (ADR-140 Ф2): `{groups:[{name}], total, offset, limit, next_offset}`; `?limit=` (дефолт 50, максимум 200), `?offset=` (дефолт 0), `?q=` — поиск по имени группы без учёта регистра. **Доступ — любой аутентифицированный** (не только `ADMIN`) |
| GET | `/api/v2/users/:id` | Профиль (+ `identities`) |
| POST | `/api/v2/users` | Создать (ADMIN) |
| PUT | `/api/v2/users/:id` | Обновить (ADMIN) |
| DELETE | `/api/v2/users/:id` | Удалить (ADMIN) |

> **Каталог пользователей — `GET /api/v2/users/directory` (PROP-133).** Лёгкая проекция
> для выбора участников проекта: только `id`, `username`, `display_name` — ролей,
> почты, идентичностей и заметок в ней нет. **Неактивные пользователи исключены**
> (`is_active` наружу не отдаётся). Доступ — **любой аутентифицированный**
> пользователь: иначе владелец проекта физически не может выбрать участников
> (`/users` — только `ADMIN`). Нечисловой/дробный/отрицательный `limit`/`offset` →
> `400 VALIDATION_ERROR`; `limit` выше 200 обрезается до 200. Постраничный ответ —
> по общему контракту ADR-118 §4 (`next_offset` — курсор следующей страницы, `null`
> — последняя).
> В **standalone** раздела пользователей нет (`features.users=false`, §5.4) —
> эндпоинта вовсе; в **гибриде** core проксирует `/api/v2/users` на удалённый
> backend, поэтому каталог доступен там, где подключён backend.
>
> **id в каталоге — ACL-id (ADR-140 Ф3).** ACL проекта (`owner_id`, `members`)
> живёт в пространстве **`User.id`** (OIDC `sub`; в debug — имя пользователя),
> а `ProfileData.id` — UUID профиля: это разные пространства имён. Поэтому `id`
> в каталоге — **ACL-id**, а не `profile.id`:
> - если у профиля есть привязанная identity с `provider: 'auth'` (её `externalId` =
>   `User.id`) — отдаётся этот `externalId`;
> - иначе (legacy-профиль без привязки) — `profile.id`.
>
> Привязка `auth`-identity создаётся **автоматически при логине** — идемпотентно и
> best-effort: конфликт пары (identity уже привязана к другому профилю) — запись
> в лог, **вход не ломается**. До первого логина у старого профиля в каталоге
> остаётся `profile.id`.
>
> `POST /api/v2/projects/:id/transfer` ищет получателя **по ACL-id**: сначала
> identity с `provider: 'auth'` и `externalId` = переданный id, затем профиль с
> таким же `profile.id` (legacy-путь). Значит, id из каталога — рабочий
> получатель для передачи владения «как есть», без преобразований.
>
> ⚠️ `GET /api/v2/users` (админский список и детали) **не меняется**: там по-прежнему
> `profile.id` — это id профиля, а не ACL-id.
>
> **Каталог групп — `GET /api/v2/users/groups` (ADR-140 Ф2).** Лёгкая проекция для
> выбора группы-участника проекта: только имя группы — ни участников, ни описаний,
> ни счётчиков. **Источник — allowlist имён групп** `auth.oidc.groups.allow`
> (env `SYNTH_OIDC_GROUPS_ALLOW` перекрывает `config.yaml`): отдаются только те
> группы, которые вообще можно выдать, — «принять всё» невозможно. **Пустой
> allowlist → пустой список** (fail-closed), а не ошибка. Имена дедуплицируются,
> обрезаются от пробелов и сортируются по алфавиту; `?q=` фильтрует по имени без
> учёта регистра. Доступ — **любой аутентифицированный** пользователь (как
> `/directory`): группы нужны владельцу проекта для выбора участников. Нечисловой/
> дробный/отрицательный `limit`/`offset` → `400 VALIDATION_ERROR`; `limit` выше 200
> обрезается до 200; постраничный ответ — по общему контракту ADR-118 §4.
> В **standalone** раздела пользователей нет (§5.4); в **гибриде** core проксирует
> `/api/v2/users` на удалённый backend — каталог там отдаёт сервер.

### 5.14.1 Идентичности текущего пользователя — `/api/v2/me/identities` (оба, ADR-089)

Внешние идентичности (напр. Telegram), привязанные к профилю (`ProfileData.identities[]`).
RBAC: аутентифицированный пользователь — только **свои** (core — пользователь `local`,
backend — id из AuthKit). Прямая линковка (`POST /identities` без кода) отсутствует —
привязка идёт только через **claim-flow** (`POST /identities/claim`): подтверждение
владения id одноразовым кодом, выданным ядром при приёме внешнего события от
неизвестного отправителя.

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/me/identities` | auth / auth | `{identities: ExternalIdentity[]}` текущего пользователя (`provider`/`externalId`/`username?`/`displayName?`/`linkedAt`/`linkedBy?`) |
| DELETE | `/api/v2/me/identities/:provider/:externalId` | auth / auth | Отвязать идентичность (только свою); `{identities}` или 404 `NOT_FOUND` |
| POST | `/api/v2/me/identities/claim` | auth / auth | Подтвердить владение идентичностью по одноразовому коду `{code}` → 201 `{identity}` |

**`POST /api/v2/me/identities/claim`** (claim-flow). Тело — `{code: string}`
(человековводимый код `XXX-XXX`, регистр/дефисы/пробелы нормализуются ядром).
`provider`/`externalId` **берутся из серверной записи claim**, а не из тела запроса —
подставить чужой id нельзя. При успехе создаётся `ExternalIdentity` с `linkedAt` = now
и `linkedBy` = id подтвердившего пользователя; код **одноразовый** (повторное
использование → 404) и истекает по TTL (по умолчанию 10 минут). Код создаётся ядром
автоматически при приёме события от неизвестного отправителя и доставляется шлюзом
**только в приватный чат** (в группе/канале не показывается — иначе код увидят все
участники; см. ADR-089). Ошибки:

| Код | Статус | Когда |
|---|---|---|
| `VALIDATION_ERROR` | 400 | пустой/отсутствующий код (или не-JSON тело) |
| `NOT_FOUND` | 404 | код неизвестен, истёк или уже использован (одноразовость) |
| `CONFLICT` | 409 | пара `provider`+`externalId` уже привязана к **другому** профилю |

Приём события (`POST /api/v2/events`, §5.26) возвращает в ответе **опциональное** поле
`identityHint?: { code: string, expiresAt: string }` — заполняется только когда отправитель
не сопознан с пользователем инстанса (`resolveExternalIdentity` → `null`) и у события задан
`identity.principalId`. Контракт `{event, decision, sessionId}` не изменяется.


### 5.15 Git — `/api/v2/git` (оба, ADR-076)

Реестр `project.repos` (несколько репозиториев на проект) и git-операции.
`init`/`clone` **регистрируют** запись в проекте; `repo_path`/`path` — относительны
`project.workspace` (containment с учётом симлинков: абсолютный/`..`/побег через
симлинк наружу → `git.repo_path_invalid`).
Ошибки — в shared-форме `{ error: { error, code } }`.

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| POST | `/api/v2/git/scan` | read / auth | `{projectId}` → `{repos}` (git-детект по workspace, до 3 уровней) |
| POST | `/api/v2/git/repos/init` | write / auth | `{projectId, path, defaultBranch?, name?, sshKeyId?}` → 201 `RepoStatus`; регистрирует запись |
| POST | `/api/v2/git/repos/clone` | write / auth | `{projectId, url, path?, branch?, name?, sshKeyId?}` → 201 `RepoStatus`; SSH-URL без ключа → 400 `git.ssh_key_required`; занятый путь → 409 `git.repo_exists` (+`details.occupied`); таймаут → 504 `git.clone_timeout` |
| POST | `/api/v2/git/repos/register` | write / auth | `{projectId, path, name?, url?, type?, defaultBranch?, sshKeyId?}` → 200 `GitRepoConfig` (upsert по `id`/`path`) |
| POST | `/api/v2/git/repos/remove` | write / auth | `{projectId, id?\|path?, deleteLocal?}` → `{removed, deletedLocal}` (удаление локального каталога — `deleteLocal`) |
| POST | `/api/v2/git/repos/fetch` | write / auth | `{projectId, id?\|path?}` → `{path, lastFetch}`; SSH-URL без ключа → 400 `git.ssh_key_required`; таймаут → 504 `git.fetch_timeout` |
| GET | `/api/v2/git/log` | read / auth | `?project_id=&repo_path=&max_count=` → `{commits}` |
| GET | `/api/v2/git/commit` | read / auth | `?project_id=&repo_path=&hash=` → `{commit}`; diff коммита обрезан по пределу **1 МиБ** (`MAX_COMMIT_DIFF_BYTES`) — в DTO добавляется `diff_truncated: true` (поля нет, если diff отдан целиком) |
| GET | `/api/v2/git/status` | read / auth | `?project_id=&repo_path=` → `{repos: GitRepoWorktreeStatus[]}`; `repo_path` задан — только запись реестра (иначе 404 `NOT_FOUND`); в записи `path`/`branch?`/`ahead?`/`behind?`/`files`/`truncated?`/`error?` (не-репозиторий → `git.repo_missing`, остальные репозитории отдаются); файл — `{path, orig_path?, kind, staged, unstaged}`, `kind`: `added\|modified\|deleted\|renamed\|typechange\|conflict\|untracked\|ignored`; untracked — **поимённо** (`--untracked-files=all`), ignored — **каталогом** (`--ignored=matching`); лимит **2000** записей на репозиторий (`truncated: true`), in-process кэш **2 с** (`statusCacheTtlMs`, `0` — без кэша) |
| GET | `/api/v2/git/diff` | read / auth | `?project_id=&repo_path=&path?=&staged?=&context?=` → `{diff: GitWorktreeDiff}` (`repo_path` обязан быть записью реестра → иначе 404; `context` 0…10, дефолт 3); untracked — diff от `/dev/null` (`--no-index`), бинарь → `binary: true` и пустой `diff`; `additions`/`deletions` — по строкам `+`/`-`; обрезка по `maxDiffBytes` → `diff_truncated: true`; недопустимый `path` (абсолютный, `..`, NUL, побег симлинком) → 400 `git.repo_path_invalid` |

RBAC backend: write-эндпоинты (`init`/`clone`/`register`/`remove`/`fetch`) — owner/EDITOR/LEAD/ADMIN (`canEditProjectContent`), иначе 403; read (`scan`/`log`/`commit`) — право **чтения** проекта: owner/участник проекта/`LEAD`/`ADMIN` (`canReadProject`), иначе 403. Проверка — **граничный** guard (`projectGuard('read'|'write')` в core-фабрике `createGitRoutes`), т.е. **до** обработчика; правил доступа внутри обработчиков нет (инвариант 16). Core (standalone) — `requireAuth` (прав на проект в standalone нет).

**Занятый целевой путь** (`clone`). Проверка — по файловой системе, без запуска git; состояние
уходит машиночитаемо в `details.occupied`, а текст сообщения называет **действие**:

| `details.occupied` | Что в каталоге | Действие в тексте |
|---|---|---|
| `repo` | полноценный репозиторий (`.git` с коммитами) | зарегистрировать существующий (`POST /api/v2/git/repos/register`), повторный клон не нужен |
| `stub` | `.git` **без** коммитов — след прерванного клона | удалить каталог и повторить клонирование |
| `dir` | непустой каталог без git (`details.entries` — число элементов) | указать другой путь или очистить каталог |

Во всех трёх случаях код — `git.repo_exists` (409); различаются текст и `details.occupied`.
Атомарность клона: git получает **временный** каталог `<path>.tmp-<uuid>` рядом с целевым, цель
появляется только после успеха (`rename`); после ошибки/таймаута на диске не остаётся ничего.
Нечитаемый каталог (нет прав) → **409 `git.repo_path_unreadable`**.

**Таймауты сетевых операций.** Истечение `git.cloneTimeoutMs`/`git.fetchTimeoutMs`
(секция `git`, см. [CONFIGURATION.md](./CONFIGURATION.md)) — **504** `git.clone_timeout` /
`git.fetch_timeout` (не 500: это не сбой сервера, запрос можно повторить). Прочие ошибки git
(нет remote, обрыв, нет прав) отдаются как есть (500 с исходным текстом).

**Diff коммита — обрезка по размеру.** `GET /api/v2/git/commit` отдаёт diff коммита **целиком**,
пока он не больше **1 МиБ** (`MAX_COMMIT_DIFF_BYTES`); больше — diff обрезается по границе байт
(хвостовой «битый» UTF-8-символ отбрасывается), а в DTO коммита появляется `diff_truncated: true`.
Поля нет, если diff отдан целиком. Мегабайты патча по проводу не уходят; список изменённых файлов
(`files`) при этом полный.

**Состояние рабочего дерева и diff рабочего дерева** (`GET /status`, `GET /diff` — этап 1
подсветки изменённых файлов). Оба читают только через порт исполнения (ADR-077): в remote-режиме
команды идут на исполнителя, control plane ФС агента не читает. `/status` — один `git status`
на репозиторий (параллельно, `Promise.all`), лимит **2000** записей на репозиторий и in-process
кэш **2 с** (`GitRoutesOptions.statusCacheTtlMs`, `0` — без кэша, ключ `projectId::repoPath`);
`/diff` не кэшируется. Diff рабочего дерева обрезается тем же `maxDiffBytes`, что и diff коммита
(`diff_truncated: true`). Unmerged (`u`) отдаётся как `conflict`; игнорируемые (`!`) — отдельный
`ignored` (UI показывает их приглушённо).

**Новые и игнорируемые записи — разная гранулярность.** Untracked перечисляются **поимённо**
(`--untracked-files=all`): новый каталог с файлом даёт запись `Test/Test.txt`, а не `Test/`, —
иначе панель не может отметить ни сам файл, ни его каталог. Игнорируемые, наоборот, приходят
**каталогом одной записью** (`--ignored=matching`, внутрь не заходит): `node_modules/` не
разворачивается пофайлово и не раздувает ответ. Предел `truncated` (2000 записей) действует и
для большого untracked-дерева.

> **Изменение поведения (managed).** Запрос к **несуществующему** `projectId` в `/api/v2/git/*` теперь даёт **403 вместо 404** — fail-closed, без раскрытия существования (как в FS-роутах). Раньше read-роуты (`scan`/`log`/`commit`) вообще не проверяли доступ и позволяли читать git-данные чужого проекта по его id.

### 5.15.1 SSH-ключи агентов — `/api/v2/ssh-keys`, `/api/v2/agents/:agentId/ssh-keys` (оба, ADR-076)

Ответы — только `SSHKeyMeta` (`id`/`name`/`type`/`agentIds`/`usages`/`allowHosts`/
`allowPorts`/`createdAt`/`updatedAt`); `privateKey`/`passphrase` шифруются at-rest
(AES-256-GCM) и **никогда** не отдаются.

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/ssh-keys` | auth | Все ключи; `?agentId=` — ключи агента |
| POST | `/api/v2/ssh-keys` | ADMIN / auth | Создать: `{name, type?, privateKey, passphrase?, agentIds?, usages?, allowHosts?, allowPorts?}` → 201 |
| GET | `/api/v2/ssh-keys/:id` | auth | Ключ по id |
| PATCH | `/api/v2/ssh-keys/:id` | ADMIN / auth | Частичное обновление (в т.ч. смена `privateKey` и политики) |
| DELETE | `/api/v2/ssh-keys/:id` | ADMIN / auth | Удалить ключ целиком → 204 |
| GET | `/api/v2/agents/:agentId/ssh-keys` | auth | Ключи, привязанные к агенту |
| POST | `/api/v2/agents/:agentId/ssh-keys` | ADMIN / auth | Создать с привязкой к агенту (объединяет `agentIds`) → 201 |
| DELETE | `/api/v2/agents/:agentId/ssh-keys/:keyId` | ADMIN / auth | **Отвязать** ключ от агента (ключ не удаляется) |

**Политика ключа (PROP-124).** Три поля задают, как ключ пригоден:

| Поле | Тип | Правила | Значение по умолчанию |
|------|-----|---------|----------------------|
| `usages` | `('git'\|'ssh')[]` | **минимум одно** значение; неизвестное значение → 400 | `['git']` — у ключей, созданных до Ф1, поля нет; при чтении нормализуется в `['git']` (fail-closed) |
| `allowHosts` | `string[]` | ≤ **50** правил; правило — точный hostname, `*.suffix` (**только поддомены** — сам suffix не матчится), IP-литерал или CIDR (**только по IP-литералу**); шаблон `*` («любой хост») **запрещён** и не разрешает ничего | `[]` — в режиме `tools` пустой список **не разрешает ни одного хоста**; в режиме `agent` поле не применяется |
| `allowPorts` | `number[]` | ≤ **10** портов; целое **1..65535** | `[]` — разрешён только стандартный порт ssh (**22**) |

- `usages` — способы использования ключа: `git` (ключ подставляется в git-операции,
  `GIT_SSH_COMMAND`) и `ssh` (выдаётся адресным тулам в режиме `tools` либо эфемерному
  `ssh-agent` в режиме `agent`).
- Правила хостов используют **общий матчер** ADR-099 (`hostMatchesRule`): семантика
  `*.suffix`/CIDR/`*` не переопределяется и не дублируется.
- **Ошибки записи — 400 `VALIDATION_ERROR`:** пустой `usages`; неизвестное значение
  `usages`; невалидный шаблон хоста или пустое правило; порт вне 1..65535; превышение
  лимитов (50 хостов / 10 портов). Уже сохранённые значения **не удаляются** и снова
  действуют при переключении режима инстанса.
- **Политика применяется только в режиме `tools`** инстанса (`ssh.mode`, §5.15.2): в
  режиме `agent` фильтрация по хостам и портам **не применяется**.
- **Отказ по политике при git-операции** (`/api/v2/git/repos/clone|fetch` и тулы
  `project_repo_clone`/`project_repo_fetch`) даёт **400 `git.ssh_key_required`** — тот же
  код, что и «ключ не задан»: нужен ключ, пригодный для git-операций. Ключ, которого
  нет, даёт `sshkey.not_found` (404).
- **Секреты не отдаются никогда:** `privateKey`/`passphrase` не входят ни в один ответ
  (`GET`/`POST`/`PATCH`) — наружу уходят только метаданные ключа.

Коды: `sshkey.not_found` (404), `sshkey.name_exists` (409), `sshkey.decrypt_failed` / `sshkey.encryption_unavailable` (500), `sshkey.env_failed` (400, через `VALIDATION_ERROR`), `VALIDATION_ERROR` (400). Ключи с `passphrase` **поддерживаются**: при git-операции `createSshEnv` готовит askpass (`SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`), сбой подготовки → `sshkey.env_failed`. В гибриде nested `/api/v2/agents/:agentId/ssh-keys[/:keyId]` проксируется core на backend (`REMOTE_PROXY_PATTERNS`), как flat `/ssh-keys` и `/git`; прочие подпути `/api/v2/agents` остаются локальными. Мастер-ключ — `SYNTH_SECRET_KEY`/`security.secretKey`/`{dataDir}/secrets/master.key`; ротация — CLI `synth secrets rotate` (не HTTP API).

### 5.15.2 Режим доступа по SSH — `/api/v2/settings/ssh` (оба, PROP-124)

Runtime-настройка инстанса: как SSH-ключи реестра попадают к потребителю — `tools`
(адресные тулы, обязательная политика хостов/портов) или `agent` (эфемерный `ssh-agent`
на время вызова). Источник истины — код (`packages/core/src/storage/runtime-settings.ts`,
`resolveSshMode`/`createLiveSshMode`).

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/settings/ssh` | ADMIN (managed) / auth (core) | `{mode:"tools"\|"agent", saved:"tools"\|"agent"\|null, defaults:"tools"\|"agent", source:"env"\|"runtime"\|"config"\|"default", envLocked:boolean, restartRequired:false}` |
| PUT | `/api/v2/settings/ssh` | ADMIN (managed) / auth (core) | `{mode}` — runtime-override (`settings.json`/PG), **применяется сразу** (`restartRequired:false`); невалидное значение → 400 `VALIDATION_ERROR`; режим зафиксирован env и запрошено другое значение → 409 `CONFLICT`; аудит `scope:"ssh"` |
| DELETE | `/api/v2/settings/ssh` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); аудит `scope:"ssh"` |

- **Поля ответа:** `mode` — эффективный режим; `saved` — сохранённое runtime-значение
  (`null` — не задано); `defaults` — база без runtime (к чему вернёт `DELETE`);
  `source` — источник эффективного значения; `envLocked` — режим зафиксирован
  переменной окружения (runtime его не перекрывает); `restartRequired` — всегда `false`
  (смена режима применяется без рестарта).
- **Приоритет — `env > runtime (UI) > config.yaml > default`** (`tools`).
- **Env-фиксация — 409 `CONFLICT`:** при заданном `SYNTH_SSH_MODE` runtime-значение из UI
  не перекрывается. `DELETE` при этом сбрасывает runtime к базе, но эффективное значение
  остаётся env-овым (`mode` и `source` в ответе показывают это).
- **Невалидное значение env — ошибка конфигурации на старте** (fail-closed, как
  `SYNTH_EXECUTION_MODE`): инстанс с невалидным `SYNTH_SSH_MODE` не поднимается. Ветка
  защитная — при ответе 500 с текстом конфигурации, а не молчаливый дефолт.
- **Аудит** (`scope:"ssh"`, actions `update`/`reset`) — best-effort: ошибка записи аудита не
  ломает операцию. Материал ключей в аудит не попадает (в нём — только режим).
- Управление режимом — в UI: раздел «Агенты» → «SSH-ключи» (переключатель режима;
  ADMIN).

### 5.16 MCP — `/api/v2/mcp`

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/mcp/servers` | оба | auth | Настроенные серверы + `connected`; проектные записи — только при праве чтения их проекта (ADR-152) |
| POST | `/api/v2/mcp/servers` | оба | ADMIN | `{name, config}` → 201 (создаёт **instance**-запись) |
| GET | `/api/v2/mcp/servers/:name` | оба | auth | Конфиг сервера; невидимая проектная запись чужого проекта → 404 `NOT_FOUND` |
| PUT | `/api/v2/mcp/servers/:name` | оба | ADMIN или scope `addons:install` | Обновить конфиг |
| DELETE | `/api/v2/mcp/servers/:name` | оба | ADMIN или scope `addons:install` | Удалить |
| POST | `/api/v2/mcp/servers/:name/test` | оба | ADMIN или scope `addons:install` | Проверить подключение (+опц. `config`) |
| GET | `/api/v2/mcp/servers/:name/tools` | оба | auth | Инструменты сервера (probe при необходимости); невидимая проектная запись → 404 `NOT_FOUND` |
| GET | `/api/v2/mcp/session/:sessionId` | оба | владелец\|ADMIN | Legacy: `{mcpServers, mcpDisabledServers, allServers}` (канонический — `/sessions/:id/mcp`); набор = instance-записи + проектные записи проекта сессии (ADR-152) |
| PUT | `/api/v2/mcp/session/:sessionId` | оба | владелец\|ADMIN | Legacy: `{mcpServers?, mcpDisabledServers?}` (совместим с `/sessions/:id/mcp`) |
| POST | `/api/v2/mcp/probe` | оба | auth | `{name}` → `{name, tools}`, `MCP_CONNECT_ERROR` |
| GET | `/api/v2/mcp/registry` | оба | auth | Единый реестр MCP-серверов (ADR-071 §2.5): `{entries}`; запись несёт `origin` (`instance\|project`), `scopeId` (`null` у instance, `projectId` у проектной), `trust`, `enabled` (мастер hard-gate, дефолт `true`) и `enabledByDefault` (дефолт для НОВЫХ проектов). Проектные записи видны только при праве **чтения** их проекта (ADR-152) |
| POST | `/api/v2/mcp/registry` | оба | auth (instance — ADMIN или scope `addons:install`; проектная — право редактирования проекта) | Добавить запись: `{name, config, enabled?, enabledByDefault?, origin?, projectId?, remoteMode?}` → 201. `origin:'project'` + `projectId` — проектная запись: нужно право редактирования проекта, допустимы только `http`/`sse` (иначе 403 `MCP_PROJECT_STDIO_FORBIDDEN`); `origin:'instance'` (или без `origin` у ADMIN/installer-ключа) — instance-запись: только ADMIN или service-key со scope `addons:install`, `stdio` — **только** ADMIN (scope не ослабляет). `origin` не указан и instance-прав нет → нужен `projectId` (иначе 400 `VALIDATION_ERROR`); явный `origin:'instance'` без прав → 403 `FORBIDDEN`; service-key без scope `addons:install` → 403 `SCOPE_REQUIRED`. Дубликат имени (в т.ч. в другом проекте — имя уникально глобально) → 409 `CONFLICT`. `remoteMode` (`auto\|relay\|tools`, дефолт `auto`) — режим доставки серверного MCP в локальные сессии гибрида (ADR-125) |
| PUT | `/api/v2/mcp/registry/:id` | оба | instance — ADMIN или scope `addons:install`; проектная — право редактирования проекта | Обновить запись (`enabled` — мастер-флаг реестра); **авторство прав не даёт**; `origin`/`scopeId` неизменяемы (`MCP_SCOPE_IMMUTABLE`); installer-ключ со scope обновляет instance-записи (scope-ветка переживает ротацию ключа) |
| DELETE | `/api/v2/mcp/registry/:id` | оба | instance — ADMIN или scope `addons:install`; проектная — право редактирования проекта | Удалить запись; авторство прав не даёт |
| GET | `/api/v2/mcp/remote/servers` | backend | auth (service-key — scope `mcp:invoke`) | Состав серверных MCP-серверов (ADR-125): `[{name, type, origin, trust, enabled, enabledByDefault, remoteMode, status, toolCount, error?, instructions?}]` — **все** записи реестра (`instance` + `project`), без секретов и URL. Проектной проекции по проекту сессии у этого маршрута нет — см. «Известные ограничения» ниже |
| GET | `/api/v2/mcp/remote/tools?server=` | backend | auth (service-key — scope `mcp:invoke`) | Схемы инструментов сервера + `instructions`: `{server, instructions?, tools:[{server, name, description, inputSchema}]}`. 400 `VALIDATION_ERROR` (нет `server`), 404 `MCP_REMOTE_SERVER_NOT_FOUND`, 502 `MCP_REMOTE_SERVER_DOWN` (сервер не поднялся), 503 `MCP_REMOTE_UNAVAILABLE` |
| POST | `/api/v2/mcp/remote/call` | backend | auth (service-key — scope `mcp:invoke`) | Вызов инструмента: `{server, tool, arguments?, meta?}` → `{content, isError, attachments?}` (шейп протокола исполнителя 5, ADR-077). 400 `VALIDATION_ERROR`, 404 `MCP_REMOTE_SERVER_NOT_FOUND`, 409 `MCP_SERVER_DISABLED` (выключен мастером), 502 `MCP_REMOTE_SERVER_DOWN`/`MCP_REMOTE_CALL_FAILED`, 503 `MCP_REMOTE_UNAVAILABLE` |
| POST | `/api/v2/mcp/relay/:name` | backend | auth (service-key — scope `mcp:invoke`) | MCP-relay одного серверного сервера (режим `relay`, ADR-125): Streamable HTTP, **stateless** и в JSON-режиме — без SSE-стриминга, progress/elicitation/resources/prompts и server-initiated уведомлений. 404 `MCP_RELAY_SERVER_NOT_FOUND`, 409 `MCP_SERVER_DISABLED`, 502 `MCP_REMOTE_SERVER_DOWN`, 503 `MCP_REMOTE_UNAVAILABLE` |
| GET, DELETE | `/api/v2/mcp/relay/:name` | backend | auth (service-key — scope `mcp:invoke`) | Сессий у релея нет → `405 MCP_RELAY_SESSIONLESS` |

> **Серверные MCP в локальных сессиях гибрида (ADR-125).** Локальный core **не ходит** к upstream MCP и не видит секретов: сеть, TLS, SSRF-политика и учётные данные — на сервере (ADR-099/ADR-105). Скоуп серверных MCP — **как у удалённых сессий**: системный мастер `enabled` → проектный гейт `project.mcp.enabled` → сессионный снимок `mcpDefaultOn`/`mcpDisabledServers` (обхода проекта, как у серверов исполнителя, нет).
> **Режим доставки** — поле `remoteMode` в записи реестра (`auto|relay|tools`, дефолт `auto`: `http`/`sse` → `relay`, `stdio` → `tools`); смена режима применяется на следующем подключении. Неудачный relay — **всегда** деградация в `tools` с причиной в статусе.
> **Авто-сид проектов.** Существующие локальные проекты при подключении гибрида получают серверные `enabledByDefault` (идемпотентно, маркер `project.mcp.remoteSeeded`; изменение публикует `project.updated`); новые проекты — сид из `enabledByDefault`.
> **Оффлайн.** Серверы остаются в `GET /api/v2/sessions/:id/mcp` со `status:'error'` и причиной в поле `error` (без секретов); тулы не предлагаются до реконнекта, причина видна и в блоке `mcp.status` промпта.
> **Признак фичи** — `features.remoteMcp` в `GET /api/v2/meta` (§5.4): у старого backend признака нет → фича молча выключена (fail-closed).

> **Реестр — источник истины в обоих режимах (ADR-071 §2.5).** HTTP-фабрика реестра — в core (`packages/core/src/server/routes/mcp-registry.ts`), её монтируют и standalone, и managed; backend передаёт RBAC-guard'ы и i18n, core — свои дефолты. В standalone серверы из `config.mcpServers` **сидируются** в реестр при старте (`seedFromConfig`, идемпотентно по имени), а менеджер MCP заполняется картами реестра — поэтому мутация реестра (`POST/PUT/DELETE /api/v2/mcp/registry*`) **не стирает** серверы из конфига: они уже в реестре как `origin:'instance'` записи. Второго хранилища конфигурации MCP нет.
>
> Резолвинг MCP per-item (ADR-071 §2.4): `enabled = systemOn && projectOn && !sessionOff && (snapshotOn || sessionOn)`; дефолт — opt-in (off). Мастер `enabled` (реестр) и проектный `enabled` — live hard-gate (в т.ч. старые сессии и системные серверы), `enabledByDefault`/`project.defaultOn` — snapshot (`mcpDefaultOn`). Причины: `system_disabled\|project_disabled\|session_optout\|not_default`. `McpServerConfig.enabled` — только сид записи реестра (`seedFromConfig`), в резолвинге не участвует. Отсутствие `project.mcp` — гейт не задан (legacy).

> **Скоуп записи: `instance` и `project` (ADR-152).** Личного (`user`) скоупа больше нет. Запись реестра — либо **instance** (`origin:'instance'`, `scopeId:null` — общая для инстанса), либо **проектная** (`origin:'project'`, `scopeId` = `projectId`). Legacy-записи `origin:'user'` нормализуются при чтении в `instance` (`scopeId:null`; в PostgreSQL — миграция `040_mcp_registry_scope`). Имя записи **уникально глобально**, а не в скоупе: имя — ключ менеджера соединений, префикс имён инструментов `<server>_<tool>`, ключ `mcpToolSettings`/permission-правил и цель Authority `mcp:<server>/<tool>`, поэтому квалифицированные ключи дали бы риск регрессий без выгоды. Следствие: два проекта не могут иметь одноимённые серверы → **409** `CONFLICT`. `trust` — `builtin` у instance-записи, `community` у проектной. `scopeId` управляет **видимостью**, а не уникальностью.
>
> **Создание (`POST /mcp/registry`).** Проектная запись (`origin:'project'` + `projectId`) требует права **редактирования** проекта (`OWNER`/`EDITOR`, а также `LEAD`/`ADMIN`) и допускает только `http`/`sse`: `stdio` в проекте запрещён всегда, включая `ADMIN` → **403** `MCP_PROJECT_STDIO_FORBIDDEN` (запуск процесса — произвольный код на инстансе). Instance-запись создаёт только `ADMIN` или service-key со scope `addons:install` (`stdio` — **только** `ADMIN`: доверие пакету не равно доверию команде). `origin` не указан: `ADMIN`/installer получают instance-запись, остальным нужен проект — без `projectId` → **400** `VALIDATION_ERROR` (проектного контекста у реестра нет, угадывать проект нельзя); явный `origin:'instance'` без прав → **403** `FORBIDDEN`; `stdio` без `ADMIN` → **403** `FORBIDDEN`. Адресная политика (`mcp.networkPolicy`) проверяется для проектных `http`/`sse` → **400** `NETWORK_POLICY_VIOLATION`; instance-записи доверенные. Плюс общие гейты записи (ниже): секретные заголовки → **400** `MCP_SECRET_HEADER_FORBIDDEN`, право привязки внешнего доступа → **403**/**404**, маска в `env` → **400** `VALIDATION_ERROR`.
>
> **Чтение и видимость.** Instance-записи видны всем аутентифицированным (значения `config.env` маскируются, ADR-105); проектные — только тем, у кого есть право **чтения** проекта (`VIEWER` читает, но не правит — инвариант 21). Невидимая проектная запись чужого проекта → **404** `NOT_FOUND` (`GET /mcp/servers/:name`, `GET /mcp/servers/:name/tools`) — существование чужого ресурса не раскрывается; в списках (`GET /mcp/registry`, `GET /mcp/servers`) такие записи отсутствуют. Набор сессии (`GET/PUT /mcp/session/:sessionId`, `GET/PUT /sessions/:id/mcp`) = instance-записи **плюс** проектные записи проекта сессии (сессия без проекта — только instance, ADR-040); имя вне набора → **400** `VALIDATION_ERROR`. Для `GET/PUT /projects/:id/mcp` `knownServers` = instance-записи **плюс** проектные записи этого проекта (запись чужого проекта в проектный гейт не попадает).
>
> **Мутации.** Instance-запись меняет и удаляет только `ADMIN` (или installer-ключ со scope `addons:install`) — **авторство прав не даёт**: после миграции `user` → `instance` автор legacy-записи не должен управлять общей записью инстанса. Проектную запись — участник с правом **редактирования** проекта (или `ADMIN`/installer). Легаси-путь `/mcp/servers*` остаётся административным (`ADMIN` или scope `addons:install`); проектные записи правятся через `/mcp/registry/:id`. Скоуп неизменяем: `origin`/`scopeId` задаются при создании, смена отвергается `MCP_SCOPE_IMMUTABLE` (в теле `PUT` эти поля не принимаются — запрет держит слой хранения). Смена транспорта проектной записи на `stdio` → **403** `MCP_PROJECT_STDIO_FORBIDDEN`; instance-записи на `stdio` — только `ADMIN` (иначе **403** `FORBIDDEN`). Переименование в занятое имя → **409** `CONFLICT`.
>
> **Событие.** Payload `mcp.updated` (инстансный канал) расширен полем `scopeId` (ADR-152): `null` — instance-запись, `projectId` — проектная; по нему подписчики отличают проектную запись от instance-записи (имя у них общее пространство). Конфиг сервера в payload не идёт — в `env`/`headers` бывают секреты (инвариант 13).
>
> **Транспортный статус (`action: 'status'`).** Смена состояния соединения MCP-сервера (подключился, ошибка подключения, `circuit-open`, штатное/самое отключение) публикует `mcp.updated { action: 'status', name, status }` в инстансный канал (провод — слушатель `McpManager` в `server/app/deps.ts`; реестр при этом не меняется). Значения `status` — те же, что в `GET /sessions/:id/mcp`: `connected` | `error` | `circuit-open` | `disconnected`. `disconnected` — сервер ещё ни разу не подключался (соединения MCP живут в памяти и поднимаются лениво, в начале хода: после рестарта инстанса это норма, а не ошибка); `error` — последняя попытка подключения неудачна или транспорт закрылся; `circuit-open` — после 5 неудачных попыток подключения (cooldown 60 с).
>
> **Известные ограничения.** Серверные MCP гибрида (ADR-125) остаются **instance-level**: записи и подключения живут на backend, `GET /mcp/remote/servers` отдаёт состав реестра как есть (проектной проекции по проекту сессии нет), сеть/TLS/SSRF/доступы — на сервере; проектный скоуп на них **не** распространяется. Значения `config.env` до появления vault остаются в записях и только маскируются при выдаче — полное устранение (`canUseSecret` при подключении, ссылки вместо `env`-секретов) — ADR-151 (vault, фаза 3).

> `config.auth` (ADR-105 Ф0/Ф3) — ссылка на внешний доступ: `{kind:'credential', credentialId}`; коннектор авторизуется токеном из слоя доступов, сам токен в реестре/конфиге не лежит. Поле аддитивно — записи без `auth` валидны. Токен подставляет транспорт (`Authorization: Bearer <token>` в каждом HTTP-запросе), при `401` он обновляется (refresh) и запрос повторяется — **ровно один refresh на запрос**. Выдача/ротация доступов — Ф4 (`/api/v2/oauth/credentials`, ещё не реализовано); до этого доступ заводится кодом (через порт), а коннектор ссылается на него по `credentialId`.
>
> **Секреты коннектора — только ссылкой (`config.auth.kind:'secret'` и `config.envSecrets`, ADR-151/ADR-153).** `config.env` — несекретные значения; секреты живут в vault, в записи реестра — ссылка `{secretId, scope, projectId?}`. Заголовки (`auth.kind:'secret'`) подставляют только `token` (`header`/`prefix` из `kindSpec`) и `basic` (`Authorization: Basic …`); `envSecrets` (только `stdio`) — `{KEY: {secretId, scope, projectId?}}` и, кроме того, `text` (материал как есть — одной переменной) и `kv` (**все** ключи материала становятся переменными окружения; в журнал идут их имена — `envKeys`, значений нет). Разрешение коллизий детерминированное: явное значение `config.env` **не перекрывается** секретом (такой ключ пропускается), а два разных секрета на одну переменную → отказ подключения `MCP_SECRET_ENV_CONFLICT` (в тексте — имя переменной и id записей). Невалидный `kv`-материал → `material_invalid` (код причины, без значения); `hash` необратим → `KIND_UNSUPPORTED`. Скоуп: instance-запись реестра не может использовать проектный секрет; проектная — `project`-секрет своего проекта и `instance`.
> **Запрет plaintext-секретов (ADR-105 Ф3).** Заголовки `authorization`/`proxy-authorization`/`x-api-key`/`cookie` в `config.headers` запрещены: запись реестра (`POST/PUT /api/v2/mcp/registry`, `POST/PUT /api/v2/mcp/servers`) и `POST /api/v2/mcp/probe` → **400** `MCP_SECRET_HEADER_FORBIDDEN`; существующие записи реестра мигрируются в `auth: { kind: 'credential', credentialId }`.
>
> **Маскирование секретов `config.env` (ADR-105).** Значения `config.env` наружу не отдаются: `GET /api/v2/mcp/registry`, `GET /api/v2/mcp/servers`, `GET /api/v2/mcp/servers/:name` и ответы `POST/PUT` (`/registry*`, `/servers*`) возвращают вместо каждого значения маску `••••••` (ключи и их порядок сохранены); сами значения живут только внутри процесса (подключение, сид из конфига). `PUT` с маской — «оставить как было»: значение берётся из сохранённого конфига по тому же ключу (round-trip из UI не затирает токен), маска для ключа, которого в сохранённом конфиге нет → **400** `VALIDATION_ERROR` (в тексте — только имена ключей). Создать запись с маской нельзя (`POST` с маской в `env` → **400** `VALIDATION_ERROR`). `POST /api/v2/mcp/servers/:name/test` и `POST /api/v2/mcp/probe` конфиг не возвращают (только инструменты), но подключаются по реальным значениям реестра.
>
> **Право привязки (ADR-105 Ф3).** Привязка доступа к коннектору проверяется на границе: свой доступ (`owner.kind='user'`/`'local'`) — его владелец; инстансный (`owner.kind='instance'`) — `ADMIN`/`LEAD`; проектный (`projectId`) — участник проекта с правом **изменения** содержимого (`OWNER`/`EDITOR`, а также `LEAD`/`ADMIN`); нет доступа — **404** (`NOT_FOUND`), нет права — **403** (`FORBIDDEN`). Матрица — `packages/backend/src/routes/mcp-credential-bind.test.ts`.
>
> **Каталог OAuth-провайдеров.** Описания провайдеров (`authorizeUrl`/`tokenUrl`/`clientId`/`scopes?`/…) живут в конфиге `oauth.providers` (env-оверрайд `SYNTH_OAUTH_PROVIDERS`); `client_secret` — только env `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или файл `{dataDir}/secrets/oauth/<provider>.client_secret`. Из описания строится клиент для refresh токена доступа.

### 5.17 Skills — `/api/v2/skills` (оба, ADR-126 §9/§15)

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/skills` | оба | auth | Реестр скиллов: `{skills, workspace?, diagnostics?}`; `?project_id=` — project-скоуп, `?diagnostics=1` — диагностика discovery/валидации. Capability-гейт реестра — по **полному** набору `ToolCapability` («доступен» = инстанс в принципе поддерживает); у скилла с unmet-требованиями — `unavailableReason:'capabilities'` и `missingCapabilities: string[]` (список недостающих capability) |
| POST | `/api/v2/skills` | оба | backend ADMIN или scope `addons:install` / core auth | Создать instance-скилл: `{name, description, body?, files?}` → 201 (409 при дубле) |
| GET | `/api/v2/skills/:name` | оба | auth | Деталь: мета, тело (недоверенного — пустое), supporting-файлы |
| PATCH | `/api/v2/skills/:name` | оба | backend ADMIN или scope `addons:install` / core auth | Обновить instance-скилл: `{description?, body?, metadata?}` |
| DELETE | `/api/v2/skills/:name` | оба | backend ADMIN или scope `addons:install` / core auth | Удалить instance-скилл |
| GET | `/api/v2/skills/:name/files` | оба | auth | Список supporting-файлов `{files}` |
| GET | `/api/v2/skills/:name/files/*` | оба | auth | Чтение supporting-файла `{path, content}` |
| PUT | `/api/v2/skills/:name/files/*` | оба | backend ADMIN или scope `addons:install` / core auth | Запись supporting-файла `{content}` |
| DELETE | `/api/v2/skills/:name/files/*` | оба | backend ADMIN или scope `addons:install` / core auth | Удаление supporting-файла |
| POST | `/api/v2/skills/reload` | оба | backend ADMIN или scope `addons:install` / core auth | Принудительный ре-скан реестра (ленивая инвалидация по mtime) |

Источники discovery (приоритет, first-wins): `{project.workspace}/.synth/skills` (project, project-trust гейт), `{dataDir}/skills` (instance), `config.skills.paths`, внешние read-only каталоги (`.opencode/skills|skill`, `.claude/skills`, `.agents/skills`, `~/.config/opencode/skills`) и `config.skills.urls` (read-only индексация в `{dataDir}/skills-cache`, `trusted:false`). Проигравшие дубли — `shadowed`-диагностика; кэш инвалидируется лениво по mtime/size.

Пользовательский вызов скилла — **только** `$name` в тексте сообщения (ADR-126 §3); `/skill-name` удалён, `GET /commands` скиллов не отдаёт, а встроенная `/skills` показывает их как `$name`.

### 5.17.1 Команды и bundles — `/api/v2/commands`, `/api/v2/skill-bundles` (оба, ADR-126 §1/§14)

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/commands` | оба | auth | Список `/`-команд (builtin + шаблонные `.md` + bundles). Скиллов здесь **нет** — вызов только `$name` (ADR-126 §3/§7); их список отдаёт встроенная `/skills`. `?project_id=` — project-скоуп, `?diagnostics=1` — `shadowed`/ошибки |
| GET | `/api/v2/skill-bundles` | оба | auth | `{bundles}` — YAML-группы скиллов |
| POST | `/api/v2/skill-bundles` | оба | backend ADMIN / core auth | Создать bundle `{name, description, skills[], instruction?}` → 201 (409 при дубле; 400 при ссылке на несуществующий скилл) |
| GET | `/api/v2/skill-bundles/:name` | оба | auth | Деталь bundle |
| PATCH | `/api/v2/skill-bundles/:name` | оба | backend ADMIN / core auth | Обновить bundle |
| DELETE | `/api/v2/skill-bundles/:name` | оба | backend ADMIN / core auth | Удалить bundle |

Резолвинг `/`-команд выполняется **в core** (единообразно для UI/CLI/гибрида, ADR-126): builtin-ответы (`/help`, `/skills`, `/commands`) не вызывают LLM, а события `command.invoked`/`skill.invoked` уходят в шину. Порядок имён зависит от `commands.conflict.mode` и описывает только builtin/template/bundle: скиллы в `/`-каталог не входят, `namespacePrefix` не создаёт `<bundle>:<skill>`. `/skills` показывает скиллы как `$name`.

Встроенные команды: `/help`, `/skills`, `/commands`, `/summary`, `/compact`, `/init`, `/review`. `/summary` и `/compact` — **не** локальный ответ: они запускают ручное сжатие контекста (ADR-119) — профиль задаёт команда (`summary` → суммаризация, `compact` → компактизация; ADR-126 §1), настройки сессии при этом не меняются. `/init` (ADR-069 §8.1) и `/review` (ADR-126 §1) — **не** локальный ответ: они генерируют prompt для LLM (статус `prompt`).

`/review` — ревью **изменений кода** в git-репозитории (не универсальное ревью): без аргумента — незакоммиченные изменения рабочего дерева, аргумент — commit/branch/PR. Промпт требует от модели читать изменённые файлы целиком (diff ≠ контекст), проверять только изменённые строки и быть уверенным в замечании; если git-репозитория, рабочего каталога или самого diff нет — модель сообщает, что ревью изменений недоступно, и не выдумывает изменения.

### 5.17.2 Scope скиллов — `/api/v2/sessions|projects|settings/skills` (оба, ADR-126)

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение |
|---|---|---|---|---|
| GET | `/api/v2/sessions/:id/skills` | оба | owner/ADMIN | Эффективный скоуп сессии: `{skills:[{name, level, scope, trusted, available, unavailableReason?, missingCapabilities?, enabled, disabled, disabledReason?}], enabled, disabled}`; `disabledReason` ∈ `system\|project\|session`; capability-гейт — по capabilities **агента сессии** (legacy-роль резолвится алиасом): unmet-требование → `unavailableReason:'capabilities'` + `missingCapabilities` (список недостающих capability) |
| GET | `/api/v2/sessions/:id/skills/effective` | оба | owner/ADMIN | Алиас effective-списка |
| PUT | `/api/v2/sessions/:id/skills` | оба | owner | Один тумблер: `{name, enabled}` (точечный toggle) или `{skills?, skillsDisabled?}` |
| GET | `/api/v2/projects/:id/skills` | оба | owner/LEAD/ADMIN | Проектный скоуп: `{enabled, defaultOn, skills}`; `enabled[]` — hard-gate (в т.ч. старые сессии), `defaultOn[]` — сид новых сессий. Capability-гейт проекта — по **полному** набору `ToolCapability` (у проекта нет агента) |
| PUT | `/api/v2/projects/:id/skills` | оба | backend ADMIN / core auth | Задать `{enabled?, defaultOn?}` |
| GET | `/api/v2/settings/skills` | оба | auth | Instance-wide: `{disabled:{categories,groups,skills}, disabledForNewProjects:{categories,groups,skills}, policy}`; `disabled` — мастер hard-gate, `disabledForNewProjects` — сид новых проектов |
| PUT | `/api/v2/settings/skills` | оба | backend ADMIN / core auth | Задать `{disabled?, disabledForNewProjects?, policy?}` (union групп/имён, семантика `tools.disabled`) |
| DELETE | `/api/v2/settings/skills` | оба | backend ADMIN / core auth | Сбросить instance-wide `disabled`/`disabledForNewProjects`/`policy` |

> Резолвинг скиллов per-item (ADR-126): `enabled = systemOn && projectOn && !sessionOff && (snapshotOn || sessionOn)`; дефолт — opt-in (off). Системное/проектное отключение — live hard-gate (в т.ч. старые сессии), дефолты — snapshot (`skillsDefaultOn`). Отсутствие `project.skills` — гейт не задан (legacy).

### 5.17.3 Сниппеты — `/api/v2/snippets` (оба, ADR-126 §4)

Три уровня: `instance` (`{dataDir}/snippets`), `project` (`{project.workspace}/.synth/snippets`), `user`
(`{dataDir}/snippets/users/<userId>`); приоритет `user > project > instance`, каноническое имя важнее
алиаса. Содержимое — markdown-файлы (frontmatter `description`/`aliases`), раскрытие `#name` — в приёме
промпта, до очереди. Проектные сниппеты недоверенного проекта видны, но не раскрываются.

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/snippets` | auth / auth | `{snippets:[{name,description?,aliases,body,scope,file,trusted}], diagnostics}`; `?scope=` (`instance\|project\|user`), `?projectId=` (проектный уровень — при доступе на чтение) |
| POST | `/api/v2/snippets` | instance — ADMIN; user — self; project — OWNER/EDITOR | Создать `{name, body, description?, aliases?, scope, projectId?, userId?}`; `userId` допускается только текущий |
| PATCH | `/api/v2/snippets/:name` | как у create для исходного и целевого слоя | Правка/переименование/перенос уровня: `{name?, body?, description?, aliases?, scope?, projectId?, userId?}` |
| DELETE | `/api/v2/snippets/:name` | как у create | Удалить; `?projectId=` — для проектного слоя |
| POST | `/api/v2/snippets/expand` | auth / auth | Предпросмотр: `{text, projectId?}` → `{text, applied, diagnostics}`; лимиты 15 раскрытий / 64 КБ, code-блоки не трогаются |

Ошибки: `400 VALIDATION_ERROR` (имя/алиас/scope), `403 FORBIDDEN` (чужой user-слой, нет права проекта,
instance без ADMIN), `404 NOT_FOUND`, `409 CONFLICT` (имя занято). Имя — `[a-z][a-z0-9_-]{0,79}`.

### 5.18 Audit — `/api/v2/audit` (core+backend)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/audit` | ADMIN/AUDITOR / auth | Аудит Gateway; `?userId=&sessionId=&since=&until=&limit=` (≤500) |
| POST | `/api/v2/audit/revealed` | auth / auth | `{sessionId, placeholder}` → `{ok:true}` |
| GET | `/api/v2/audit/security` | ADMIN/AUDITOR / auth | Аудит изменений egress-политик, прокси и TLS (ADR-099): append-only `{dataDir}/audit/security.jsonl`; `?limit=` (дефолт 100, максимум 1000), `?scope=` — один из `tools\|webhooks\|mcp\|proxy\|tls\|attachments\|context-window\|context-defaults\|sticky-notes\|instructions\|agents\|limits\|permission\|ssh` (`SECURITY_AUDIT_SCOPES` в `@itphx/synth-shared`; неизвестный scope → `400 VALIDATION_ERROR`) → `{entries, count}` («свежие первыми»); записи `scope:"proxy"` — без пароля, URL redacted; `scope:"tls"` — пути/hosts/subject, без PEM/ключей; `scope:"permission"` — журнал **решений** по подтверждениям прав и мутаций правил: `action:"allow"|"deny"` с `after.outcome` (`user|timeout|cascade|cancelled|rule`) и (когда решением «Разрешить в сессии» действительно записаны правила) `after.granted{patterns,directories}`; `action:"revoke"` — снятие сессионного allow-правила, `action:"allow"` с `after.via:"api"` — выдача того же правила через `PATCH /sessions/:id` (актор — **запросивший**, не владелец сессии); `action:"update"` с `after.reason:"parent_deleted"` — материализация унаследованных правил в ребёнка при удалении родителя (AGENTS.md, инвариант 35); `action:"grant"` — историческое (новые записи не создаются). Значение `after.command` (`execute_shell`) маскируется (`engine/permission/audit-redact.ts`): `Bearer`/`Basic`, `KEY=…` по секретному имени, `--token/--password`, DSN с паролем, `-u user:pass` → `<redacted>` |
| GET | `/api/v2/audit/egress` | ADMIN/AUDITOR / auth | Журнал внешних запросов (ADR-099): append-only `{dataDir}/audit/egress.jsonl`; `?limit=` (дефолт 100, максимум 1000), `?scope=web_fetch\|web_search\|skills\|instructions\|webhooks\|providers\|mcp\|addons`, `?status=allowed\|blocked\|error` → `{entries, count}`; тела/заголовки не логируются; `via` (`proxy`\|`direct`\|`fallback`) — фактический маршрут |
| GET | `/api/v2/audit/commands` | ADMIN/AUDITOR / auth | Журнал **исполнений** команд (ADR-136, слайс 136a): append-only `{dataDir}/audit/commands.jsonl`, записи `CommandAuditEntry` (`phase:"started"\|"finished"`, один `id` на пару, обезличенная `command` ≤ 4 КиБ + `commandHash`, `cwd`, `background`, `decision`/`decidedBy` (`permission`\|`policy`)/`matchedRule`, `durationMs`/`exitCode`/`bytesOut`/`truncated`/`outputSha256`; ADR-136b: `provider?` — вердикт чекера `{kind, ruleId?, latencyMs?, action}` и `reason?` — причина чекера). Фильтры: `?session_id=`, `?project_id=`, `?from=`, `?to=` (ISO-8601, включительно), `?decision=allow\|deny\|ask`; `?limit=` — целое > 0 (иначе `400 VALIDATION_ERROR`), выше 1000 обрезается; → `{entries, count}` («свежие первыми»). Маршрут монтируется при настроенном журнале; выключенный журнал → пустой список |
| DELETE | `/api/v2/audit/commands?older_than_days=N` | ADMIN / auth | Retention журнала исполнений: удаляет записи старше `N` дней (`N` — целое > 0, иначе `400 VALIDATION_ERROR`) → `{removed}`; `security.commandAudit.retentionDays` — дефолт для планировщика/оператора, эндпоинт принимает явное `N` |

### 5.19 Logs — `/api/v2/logs` (core+backend)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/logs/llm` | ADMIN/AUDITOR / auth | Payload-лог LLM; `?sessionId=&limit=` (≤500) |
| GET | `/api/v2/logs/:name` | ADMIN/AUDITOR / auth | Хвост `core\|ui\|backend`; `?tail=` (1..2000), `?search=` |

> В standalone файлов логов сервисов обычно нет — роут отдаёт пустой хвост
> (`200`, `lines: []`), а не «маршрут не найден».

### 5.20 Gateway patterns — `/api/v2/gateway` (core+backend, ADMIN)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/gateway/patterns` | ADMIN / auth | Паттерны секретов + признак override |
| PUT | `/api/v2/gateway/patterns` | ADMIN / auth | Сохранить override |
| DELETE | `/api/v2/gateway/patterns` | ADMIN / auth | Сброс к дефолту |

### 5.21 Settings — `/api/v2/settings` (оба)

| Метод | Путь | RBAC | Назначение |
|---|---|---|---|
| GET | `/api/v2/settings/execution` | ADMIN (managed) / auth (core) | Runtime-каталог профилей исполнения и дефолты (ADR-135 п. 11): `{saved, running, restartRequired, effective, defaults, profileOrigins, isOverridden}`. `saved` — сохранённая runtime-секция (`null` — не задана); `running` — секция, с которой **работает процесс** (config + runtime на старте); `restartRequired` — вычисленный (отпечаток «сохранено» ≠ «работает»): секция `execution` — параметр запуска (инвариант 24), поэтому изменение требует рестарта; `effective`/`defaults` — аддитивно: эффективная секция «после сохранения» и config-уровень (без runtime) |
| PUT | `/api/v2/settings/execution` | ADMIN (managed) / auth (core) | Сохранить runtime-секцию `{execution:{defaultProfile?,browserProfile?,browserProfiles?,pooling?,fallback?,profiles?}}` (принимается и сама секция без обёртки). Валидация: `defaultProfile` есть в эффективном каталоге; `browserProfiles` ⊆ каталога; `browserProfile` ∈ `browserProfiles` (если список задан) либо в каталоге; у каждого runtime-override задан `image` или `url`; `disabledProfiles` — только имена config-базы, не дефолты; неизвестное поле → `400 VALIDATION_ERROR`. **Runtime-каталог — merge**: эффективный каталог = `config.profiles + runtime.profiles (override) − disabledProfiles`; config/Helm-профили не удаляются, только отключаются, runtime-профили удаляются удалением из `profiles`. Приоритет: env/CLI > runtime > `config.yaml`. Секция **без секретов** (`env` — переменные пула, не пароли). **Live не применяет** (нужен рестарт) → `{saved, running, restartRequired, effective, defaults, profileOrigins, isOverridden:true}` |
| DELETE | `/api/v2/settings/execution` | ADMIN (managed) / auth (core) | Сбросить runtime-секцию (вернуться к каталогу `config.yaml`/env) → `{saved:null, running, restartRequired, effective, defaults, isOverridden:false}` |
| GET | `/api/v2/settings/workspace` | auth | Рабочий каталог по умолчанию: `{workspace, isOverridden, defaults}` (`defaults` — env/config) || PUT | `/api/v2/settings/workspace` | ADMIN (managed) / auth (core) | `{workspace}` |
| DELETE | `/api/v2/settings/workspace` | ADMIN (managed) / auth (core) | Сброс runtime-override к дефолту; `{status:"restored", workspace, isOverridden:false, defaults}` |
| GET | `/api/v2/settings/workspace-policy` | auth | Политика абсолютного workspace вне `workspacesRoot` (ADR-075): `{outsideRoot:"confirm"\|"deny", isOverridden, defaults, readOnly?}` (managed — `readOnly:true`, эффективно `deny`) |
| PUT | `/api/v2/settings/workspace-policy` | ADMIN (managed) / auth (core) | `{outsideRoot}` (live-применение, persist); невалидное значение → `400`; managed → `403 WORKSPACE_POLICY_READ_ONLY` |
| DELETE | `/api/v2/settings/workspace-policy` | ADMIN (managed) / auth (core) | Сброс к config/env-дефолту; `{status:"restored", outsideRoot, isOverridden:false, defaults}`; managed → `403 WORKSPACE_POLICY_READ_ONLY` |
| GET | `/api/v2/settings/mcp` | auth | Доступность MCP по режимам: `{servers, isOverridden, defaults:{}}` |
| PUT | `/api/v2/settings/mcp` | ADMIN (managed) / auth (core) | `{servers}` |
| DELETE | `/api/v2/settings/mcp` | ADMIN (managed) / auth (core) | Сброс runtime-доступности MCP; `{status:"restored", servers:{}, isOverridden:false, defaults:{}}` |
| GET | `/api/v2/settings/default-agent` | auth | Агент по умолчанию (админка «Агенты»): `{defaultAgent, isOverridden, defaults}` (runtime из `settings.json`, иначе `DEFAULT_AGENT_ID` — `assistant` при первом развёртывании); используется при создании сессии без `settings.agentRole` и как `default_agent` в `/agents` |
| PUT | `/api/v2/settings/default-agent` | ADMIN (managed) / auth (core) | `{defaultAgent}` — id агента (`^[a-z0-9_-]+$`), persist; невалидный/пустой → 400 |
| DELETE | `/api/v2/settings/default-agent` | ADMIN (managed) / auth (core) | Сброс к дефолту; `{status:"restored", defaultAgent, isOverridden:false, defaults}` |
| GET | `/api/v2/settings/default-model` | auth | Модель по умолчанию (админка «Модели») — **явная пара** `provider`+`model` уровня инстанса: `{defaultModel:{provider,model}\|null, isOverridden, defaults}` (runtime из `settings.json`, иначе `llm.defaultProvider`/`llm.defaultModel` из config.yaml — только если заданы оба поля; `null` — пара не задана); используется новыми сессиями и сессиями из внешних событий, а также для `isDefault`/`default_provider` в `/api/v2/models`/`/api/v2/providers` |
| PUT | `/api/v2/settings/default-model` | ADMIN (managed) / auth (core) | `{provider, model}` — persist + live-применение; пустые поля либо неизвестные провайдер/модель → `400 VALIDATION_ERROR`; `{defaultModel:{provider,model}}` |
| DELETE | `/api/v2/settings/default-model` | ADMIN (managed) / auth (core) | Сброс к config-fallback (`llm.defaultProvider`/`llm.defaultModel`); `{status:"restored", defaultModel, isOverridden:false, defaults}` |
| GET | `/api/v2/settings/tools-policy` | auth | Политика включения **встроенных** инструментов (ADR-071 §2.3): `{toolsPolicy:"consistency"\|"available"\|"auto", isOverridden, defaults}` (runtime из `settings.json`, иначе `tools.policy` из config.yaml; дефолт `auto`) |
| PUT | `/api/v2/settings/tools-policy` | ADMIN (managed) / auth (core) | `{toolsPolicy}` (live-применение, persist); неизвестное значение → 400 |
| DELETE | `/api/v2/settings/tools-policy` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", toolsPolicy, isOverridden:false, defaults}` + live-применение дефолта |
| GET | `/api/v2/settings/mcp-policy` | auth | Политика включения **MCP**-инструментов (ADR-071 §2.3): `{mcpPolicy:"consistency"\|"available"\|"auto", isOverridden, defaults}` (runtime из `settings.json`, иначе `mcp.policy` из config.yaml; дефолт `auto`) |
| PUT | `/api/v2/settings/mcp-policy` | ADMIN (managed) / auth (core) | `{mcpPolicy}` (live-применение, persist); независима от `tools-policy`; неизвестное значение → 400 |
| DELETE | `/api/v2/settings/mcp-policy` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", mcpPolicy, isOverridden:false, defaults}` + live-применение дефолта |
| GET | `/api/v2/settings/mcp-network-policy` | auth | Сетевая политика для **проектных** (`origin:'project'`) HTTP/SSE MCP-серверов (ADR-071 §2.3.1, ADR-152; экземпляр общей egress-политики, ADR-099): `{policy:{mode:"deny"\|"allow",list:string[],exceptions:string[]}, isOverridden, defaults}` (дефолт — deny приватных диапазонов) |
| PUT | `/api/v2/settings/mcp-network-policy` | ADMIN (managed) / auth (core) | `{policy:{mode:"deny"\|"allow",list:string[],exceptions?:string[]}}` (live-применение, persist); невалидная запись → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/mcp-network-policy` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", policy, isOverridden:false, defaults}` + live-применение дефолта |
| GET | `/api/v2/settings/egress/tools` | auth | Адресная egress-политика встроенных инструментов и внутренних потребителей (`web_fetch`/`web_search`, URL-скиллы/инструкции, иконки провайдеров; ADR-099): `{policy:{mode:"deny"\|"allow",list:string[],exceptions:string[]}, isOverridden, defaults}` |
| PUT | `/api/v2/settings/egress/tools` | ADMIN (managed) / auth (core) | `{policy}` (live-применение, persist); невалидная запись (hostname/`*.suffix`/CIDR) → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/egress/tools` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", policy, isOverridden:false, defaults}` + live-применение дефолта |
| GET | `/api/v2/settings/egress/webhooks` | auth | Адресная egress-политика исходящих webhooks (ADR-099): тот же формат + `mode:"off"` (dev: без проверок и без требования `https`) |
| PUT | `/api/v2/settings/egress/webhooks` | ADMIN (managed) / auth (core) | `{policy}` (live-применение, persist); невалидная запись → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/egress/webhooks` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", policy, isOverridden:false, defaults}` + live-применение дефолта |
| POST | `/api/v2/settings/egress/check` | ADMIN (managed) / auth (core) | Проверка URL **без выполнения запроса**: `{scope:"tools"\|"webhooks"\|"mcp", url}` → `{allowed, reason?, matchedRule?, addresses?, proxied, addressChecksActive, policy}` (разбор + DNS + сверка; для `webhooks` — требование `https`, кроме `mode:"off"`). При включённом прокси `proxied:true`, `addressChecksActive:false` — проверяются только схема и hostname-правила/`exceptions` (DNS/CIDR не выполняются) |
| GET | `/api/v2/settings/proxy` | auth | Настройки egress-прокси (ADR-099): плоские поля **saved** (`enabled, source:"env"\|"runtime"\|"config"\|"none", mode:"all"\|"selected", defaultProfile?, profiles:{"<name>":{label?,url?,httpProxy?,httpsProxy?,allProxy?,auth?:{type:"basic",username},tls?:{caFile?,certFile?,keyFile?,hasCaPem,rejectUnauthorized},legacy,source}}, rules:[{id,label?,hosts,action:"proxy"\|"direct",profile?}], url?, httpProxy?, httpsProxy?, allProxy?, noProxy, fromEnv, fallbackDirect, connectTimeoutMs, auth?, tls?`) + `{saved, running, defaults, isOverridden, password:{source:"env"\|"file"\|"none", set, removable}, restartRequired}` (top-level `restartRequired` — вычисленный: отпечаток saved ≠ running). URL — redacted (без userinfo/секретов); **`caPem` и PEM-содержимое, пароли и userinfo не возвращаются** (для `caPem` — только `hasCaPem`; у профиля — `password:{source,set,removable}`), пути `caFile`/`certFile`/`keyFile` отдаются |
| PUT | `/api/v2/settings/proxy` | ADMIN (managed) / auth (core) | Сохранить runtime-override `{proxy}` (валидация: `mode`/`profiles`/`rules` — имя профиля `^[a-z][a-z0-9_-]{0,31}$` и неизменяемо, `action:"direct"` без `profile`, `action:"proxy"` — существующий `profile`/`defaultProfile`, `mode:"selected"` — хотя бы одно правило, `mode:"all"` — default-профиль, host-паттерны; при `profiles` top-level URL/auth/tls запрещены; `auth.type` только `basic` — NTLM/Negotiate **вне scope** и делегируются egress-шлюзу (ADR-099 п. 25), пароль в userinfo URL запрещён, `caFile`↔`caPem`, `certFile`+`keyFile`); **live не применяет** (нужен рестарт); невалидно → 400 `VALIDATION_ERROR`; аудит `scope:"proxy"` (before/after без пароля) → `{saved, running, restartRequired:true}` |
| DELETE | `/api/v2/settings/proxy` | ADMIN (managed) / auth (core) | Сбросить runtime-override к `config.yaml`/env; аудит `scope:"proxy"` → `{status:"restored", saved, defaults, running, restartRequired}` |
| PUT | `/api/v2/settings/proxy/password` | ADMIN (managed) / auth (core) | Задать пароль Basic: `{password}` → файл `{dataDir}/secrets/proxy-password` (0600, каталог 0700, атомарно); значение не возвращается и не пишется в аудит; пустой пароль → 400; задан `SYNTH_PROXY_PASSWORD` → 409 `CONFLICT` → `{password:{source,set,removable}}` |
| DELETE | `/api/v2/settings/proxy/password` | ADMIN (managed) / auth (core) | Удалить файл пароля (идемпотентно, 0600); задан `SYNTH_PROXY_PASSWORD` → 409 `CONFLICT`; аудит `scope:"proxy"` (только статус, без значения) → `{password:{source,set,removable}}` |
| PUT | `/api/v2/settings/proxy/profiles/:name/password` | ADMIN (managed) / auth (core) | Пароль Basic **профиля**: `{password}` → `{dataDir}/secrets/proxy/<name>.password` (для `default` — legacy `secrets/proxy-password`; 0600, каталог 0700, атомарно). Нет профиля в saved-конфигурации → 404 `NOT_FOUND`; нет/пустой пароль → 400; env-пароль профиля (`SYNTH_PROXY_<NAME>_PASSWORD`) → 409 `CONFLICT`; значение не возвращается → `{password:{source,set,removable}}` |
| DELETE | `/api/v2/settings/proxy/profiles/:name/password` | ADMIN (managed) / auth (core) | Удалить файл пароля профиля (идемпотентно); нет профиля → 404; env-пароль → 409; аудит `scope:"proxy"` (только статус) → `{password:{source,set,removable}}` |
| PUT | `/api/v2/settings/proxy/profiles/:name/tls/ca` | ADMIN (managed) / auth (core) | CA-бандл **к прокси** для профиля: `{pem}` (1+ сертификатов) → `{dataDir}/secrets/proxy/<name>/ca.pem` (0600), в saved-конфиг пишется только `tls.caFile`; битый PEM → 400; нет профиля → 404; аудит `scope:"proxy"` → `{status, restartRequired:true}` |
| DELETE | `/api/v2/settings/proxy/profiles/:name/tls/ca` | ADMIN (managed) / auth (core) | Удалить CA профиля (файл + `tls.caFile`/`caPem`); нет профиля → 404; аудит `scope:"proxy"` → `{status, restartRequired:true}` |
| PUT | `/api/v2/settings/proxy/profiles/:name/tls/client` | ADMIN (managed) / auth (core) | mTLS **к прокси** для профиля: `{certPem, keyPem}` (write-only, пара) → `secrets/proxy/<name>/{client.crt,client.key}` (0600), в конфиг — пути; неполная пара/битый PEM/ключ не от серта → 400; нет профиля → 404; аудит `scope:"proxy"` → `{status, restartRequired:true}` |
| DELETE | `/api/v2/settings/proxy/profiles/:name/tls/client` | ADMIN (managed) / auth (core) | Удалить mTLS-клиент профиля (файлы + пути в конфиге); нет профиля → 404; аудит `scope:"proxy"` → `{status, restartRequired:true}` |
| POST | `/api/v2/settings/proxy/test` | ADMIN (managed) / auth (core) | Проверка **target URL** по saved-конфигурации: `{url}` (`http(s)`, без userinfo; иначе 400) → `{url, route:{action:"proxy"\|"direct", via, reason:"disabled"\|"no-proxy"\|"rule"\|"default"\|"no-match"\|"no-default", ruleId?, ruleLabel?, profile?, profileLabel?, proxyUrl?}, ok, httpStatus?, latencyMs, authChallenge, error?, usingSaved:true, restartRequired}`. `HEAD` без редиректов и тела; адресная политика `egress.tools` проверяется **до** запроса (отказ → `ok:false` + `route`, запрос не выполняется); TLS к цели — bootstrap `security.tls`. Не путать с `/proxy/check` (коннект к прокси) |
| POST | `/api/v2/settings/proxy/check` | ADMIN (managed) / auth (core) | Проверка **только коннекта к прокси** (не к цели): `{url?}` → `{reachable, latencyMs, authChallenge:"Basic"\|"NTLM"\|"Negotiate"\|"none", error?, usingSaved}`; `authChallenge: NTLM\|Negotiate` — **только диагностика**: Synth эти схемы не аутентифицирует (egress-шлюз, ADR-099 п. 25). Без `url` проверяется **saved**-конфигурация (`usingSaved:true`), иначе явный прокси; TCP/TLS/SOCKS-handshake, запрос к цели не выполняется; невалидный `url` (не строка) → 400 `VALIDATION_ERROR` |
| GET | `/api/v2/settings/tls` | auth | Статус доверия TLS (ADR-099): плоские поля `status` + `{status, saved, running, defaults, restartRequired}`; `status` — `{ca:{source,count,subjects}, rejectUnauthorized, defaultClient?:{source,certSubject?,hasKey,readOnly}, mappings:[{id,hosts,label?,certSubject?,source,readOnly}], params:{ca?:{source,caFile?,hasPem}, client?:{source,certFile?,keyFile?,readOnly}}, running?:{applied,profileIds}, saved?:{bootstrap,profileIds}}`; **PEM/ключи не возвращаются**; `source` — `env`\|`runtime`\|`config`\|`none` |
| PUT | `/api/v2/settings/tls` | ADMIN (managed) / auth (core) | `{tls:{caFile?, caPem?, rejectUnauthorized?}}` — несекретные поля (CA-путь или PEM-бандл, взаимоисключающи; сертификаты/ключи — отдельными эндпоинтами); невалидно/неизвестное поле → 400 `VALIDATION_ERROR`; **live не применяет** → `{status, restartRequired:true}`; аудит `scope:"tls"` |
| PUT | `/api/v2/settings/tls/ca` | ADMIN (managed) / auth (core) | Загрузить/заменить CA-бандл: `{pem}` (1+ сертификатов) → файл `{dataDir}/secrets/tls/ca.pem` (0600); битый PEM → 400; CA задан env → 409 `CONFLICT` (read-only); аудит `scope:"tls"` → `{status, restartRequired:true}` |
| DELETE | `/api/v2/settings/tls/ca` | ADMIN (managed) / auth (core) | Удалить runtime-CA (вернуться к config/env); CA задан env → 409 `CONFLICT`; аудит `scope:"tls"` → `{status, restartRequired:true}` |
| PUT | `/api/v2/settings/tls/client` | ADMIN (managed) / auth (core) | Задать **default** mTLS-клиент: `{certPem, keyPem}` (write-only, пара) → `secrets/tls/client.crt`/`client.key` (0600); неполная пара/битый PEM/ключ не от серта → 400; default задан env/config → 409 `CONFLICT` (read-only; override — только маппингом); аудит `scope:"tls"` → `{status, restartRequired:true}` |
| DELETE | `/api/v2/settings/tls/client` | ADMIN (managed) / auth (core) | Удалить default mTLS-клиент; default задан env/config → 409 `CONFLICT`; аудит `scope:"tls"` → `{status, restartRequired:true}` |
| POST | `/api/v2/settings/tls/mappings` | ADMIN (managed) / auth (core) | Добавить per-host профиль: `{hosts:string[] (host\|*.suffix\|*), certPem, keyPem, label?}` → `{mapping:{id,hosts,label?,certSubject?,source:"runtime",readOnly:false}, status, restartRequired:true}`; невалидные hosts/пара → 400 `VALIDATION_ERROR`; аудит `scope:"tls"` |
| PUT | `/api/v2/settings/tls/mappings/:id` | ADMIN (managed) / auth (core) | Обновить маппинг: `{hosts?, label? (null — сброс), certPem?, keyPem?}` (серт и ключ — оба либо ни одного); нет маппинга → 404 `NOT_FOUND`; невалидно → 400; аудит `scope:"tls"` → `{mapping, status, restartRequired:true}` |
| DELETE | `/api/v2/settings/tls/mappings/:id` | ADMIN (managed) / auth (core) | Удалить маппинг и его материалы; нет маппинга → 404 `NOT_FOUND`; аудит `scope:"tls"` → `{status, restartRequired:true}` |
| POST | `/api/v2/settings/tls/validate` | auth | Проверка **без записи**: `{caPem?, certPem?, keyPem?, hosts?}` → `{ok, caCount?, caSubjects?, certSubject?, keyMatches?, hostPatternsValid?, errors:string[]}` (парсинг CA/клиентской пары, сверка ключа с сертом, валидность host-паттернов); некорректный ввод — `ok:false` + `errors` (не 500) |
| GET | `/api/v2/settings/tools-disabled` | auth | Отключение встроенных инструментов (ADR-071 §2.6): `{toolsDisabled:{capabilities,tools}, isOverridden, defaults}` (runtime-значение из `settings.json`, иначе `tools.disabled` из config.yaml) |
| PUT | `/api/v2/settings/tools-disabled` | ADMIN (managed) / auth (core) | `{toolsDisabled:{capabilities:string[],tools:string[]}}` (live-применение, persist); неизвестная capability → 400, `runtime`-тулы неотключаемы. UI-раздел — ADMIN-категория |
| DELETE | `/api/v2/settings/tools-disabled` | ADMIN (managed) / auth (core) | Сброс к config-дефолту (по умолчанию пусто); `{status:"restored", toolsDisabled, isOverridden:false, defaults}` + live-применение дефолта |
| GET | `/api/v2/settings/llm-gateway` | auth | Эффективные настройки LLM Gateway: `{llmGateway:{enabled,inputMode,logPayloads,rateLimit}, isOverridden, defaults}` (runtime поверх config.yaml) |
| PUT | `/api/v2/settings/llm-gateway` | ADMIN (managed) / auth (core) | `{llmGateway}` (live-применение) |
| DELETE | `/api/v2/settings/llm-gateway` | ADMIN (managed) / auth (core) | Сброс к config-дефолту; `{status:"restored", llmGateway, isOverridden:false, defaults}` + live-применение `{}` (шлюз из config.yaml) |
| GET | `/api/v2/settings/security` | auth | Эффективная секция «Безопасность» (ADR-146): `{security:{protectedPaths:{enabled}, askTimeoutMs, promptInjection:{enabled,wrapContent,mode}}, isOverridden, defaults, source, envLocked, envLockedFields, restartRequired:false}`. `promptInjection` резолвится по приоритету **env > runtime > config.yaml > default** (`resolvePromptInjection`), `source` — наиболее специфичный источник (`env`\|`runtime`\|`config`\|`default`); `envLockedFields` — поля, зафиксированные env (`enabled`/`mode`), из UI они `disabled`; `wrapContent` — только из `config.yaml` (runtime не перекрывает) |
| PUT | `/api/v2/settings/security` | ADMIN (managed) / auth (core) | Частичный патч `{security:{protectedPaths?:{enabled}, askTimeoutMs?:number\|null, promptInjection?:{enabled?,mode?}}}` (live-применение): незаданные поля сохраняются, `promptInjection` мёржится по полям, `askTimeoutMs: null` — явный сброс runtime-значения к глобальному дефолту. Env-фиксация — **по полю**: запрос с зафиксированным полем → `409 ENV_LOCKED` с `fields`, ни одно поле не применяется. Неизвестный ключ / тип / режим (`mode` вне `flag`\|`sanitize`\|`block`) → `400 VALIDATION_ERROR`. Ответ — как у `GET`; изменение аудита не пишется (подходящего `scope` в `SECURITY_AUDIT_SCOPES` нет, факт — только в лог) |
| DELETE | `/api/v2/settings/security` | ADMIN (managed) / auth (core) | Сброс **runtime-патча `promptInjection`** к `config.yaml` (обе поля); `protectedPaths`/`askTimeoutMs` не трогаются (у них свой путь правки — `PUT /settings/security` и `/settings/protected-paths`). При env-фиксации защиты → `409 ENV_LOCKED` с `fields` (сброс не дал бы эффекта). Ответ `{status:"restored", security, isOverridden, defaults, source, envLocked, envLockedFields, restartRequired:false}` + live-применение |
| GET | `/api/v2/settings/protected-paths` | auth | `{policy, base, is_overridden}` |
| PUT | `/api/v2/settings/protected-paths` | ADMIN (managed) / auth (core) | `{policy}` или `{version, add, remove}` |
| DELETE | `/api/v2/settings/protected-paths` | ADMIN (managed) / auth (core) | Сброс к системной политике |
| GET | `/api/v2/settings/events` | auth | Runtime-настройки раздела «События» (ADR-089): `{events:{enabled, defaultMode, ephemeralTtl, journalRetentionDays, allowedSources, unknownAgentTemplate, keyRateLimitPerMinute, decisionRouting, autoBind, autoBindAgentTemplate}, defaults, isOverridden}` (runtime из `settings.json` поверх config.yaml `events`) |
| PUT | `/api/v2/settings/events` | ADMIN (managed) / auth (core) | Патч `{events:{…}}` (live-применение: Router/funnel/pruner переконфигурируются); невалидное значение → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/events` | ADMIN (managed) / auth (core) | Сброс runtime-настроек к config-дефолту; `{status:"restored", events, isOverridden:false, defaults}` |
| GET | `/api/v2/settings/decision` | auth | Runtime-настройки decision-слоя (ADR-084): `{decision:{enabled, provider, model, confidenceThreshold, escalationProvider, escalationModel}, defaults, isOverridden}` (runtime из `settings.json` поверх config.yaml `decision`); `escalationProvider`/`escalationModel` — необязательный точный тир `primary → escalation` (пусто — без эскалации) |
| PUT | `/api/v2/settings/decision` | ADMIN (managed) / auth (core) | Патч `{decision:{…}}` (live-применение: микро-каскад/роутер/маршрутизация событий переконфигурируются); невалидное значение → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/decision` | ADMIN (managed) / auth (core) | Сброс runtime-настроек к config-дефолту; `{status:"restored", decision, isOverridden:false, defaults}` |
| GET | `/api/v2/settings/decision/metrics` | auth | Агрегатные in-memory метрики decision-слоя (ADR-084) → `{metrics, ts}`. Форма `metrics`: `{calls, handled, fallback, escalated, attempts:{primary, escalation}, rejected:{ok, low_confidence, invalid, no_answer, no_provider, error}, by_model:{"<provider>/<model>":{calls, handled, latency_ms_avg, latency_ms_max}}}`; сбрасываются при рестарте |
| DELETE | `/api/v2/settings/decision/metrics` | ADMIN (managed) / auth (core) | Сброс накопителей метрик decision-слоя → `{metrics}` (обнулённый снимок) |
| GET | `/api/v2/settings/metrics` | ADMIN (managed) / auth (core) | Настройки наблюдаемости (ADR-094): `{metrics:{enabled}, defaults:{enabled}, isOverridden, source:"env"\|"runtime"\|"config"\|"default", running, restartRequired, token:{configured,source:"env"\|"file"\|"none"}, endpoints:{metrics:"/metrics",ready:"/ready"}}`; приоритет `SYNTH_METRICS_ENABLED` > runtime > config > `false` |
| PUT | `/api/v2/settings/metrics` | ADMIN (managed) / auth (core) | `{metrics:{enabled:boolean}}` — runtime-override (`settings.json`/PG); **применяется после перезапуска** (`restartRequired`); не-boolean → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/settings/metrics` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`) |
| GET | `/api/v2/settings/metrics/status` | ADMIN (managed) / auth (core) | Live-снимок: `{enabled, running, source, restartRequired, ready, storage:"ok"\|"degraded", storageBackend, version, uptimeSec, exposition:{series,bytes,droppedSeries}, token, endpoints}` |
| PUT | `/api/v2/settings/metrics/token` | ADMIN (managed) / auth (core) | Bearer-токен `/metrics` (write-only): `{token}` (после trim ≥16 символов) → `{dataDir}/secrets/metrics-token` (`0600`, атомарно), применяется **сразу**; короткий/пустой → 400 `VALIDATION_ERROR`; токен из env → 409 `CONFLICT`; значение не возвращается |
| DELETE | `/api/v2/settings/metrics/token` | ADMIN (managed) / auth (core) | Удалить файл токена (идемпотентно) → `{token:{configured,source}}`; токен из env → 409 `CONFLICT` |
| GET | `/api/v2/settings/attachments` | ADMIN (managed) / auth (core) | Runtime-настройки вложений (ADR-115): `{attachments:{enabled, modalities:{image,pdf,audio,video}, maxBytesPerFile, maxFilesPerMessage, maxBytesPerSession, allowedMimePrefixes, workspaceFallback, modalityModels:{image?,pdf?,audio?,video?}, gcDays, compression:{enabled,image:{enabled,maxSidePx,quality,minBytes},video:{enabled,maxHeightPx,bitrateKbps,audioBitrateKbps,minBytes},audio:{enabled,bitrateKbps,channels,sampleRateHz,minBytes}}, thumbnail:{enabled,maxWidthPx}, maxChunkBytes, maxActiveUploadsPerSession, maxActiveUploads, maxStagingBytesPerOwner, maxStagingObjectsPerOwner}, defaults, saved, isOverridden, source:"env"\|"runtime"\|"config"\|"default", envLocked:string[], restartRequired:false, running}`; `attachments` — эффективные значения (в `modalityModels` записи нет — обработка модальности не настроена), `defaults` — база без runtime/env, `saved` — сохранённый runtime-патч как есть (`{}` — runtime-значения нет); приоритет `SYNTH_ATTACHMENTS_*` > runtime > `config.yaml` `attachments` > defaults. `compression`/`thumbnail` — не секреты и не секретные поля; `envLocked` — поля, зафиксированные env; среди новых полей env-ключи есть у `maxChunkBytes` (`SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES`), `maxActiveUploadsPerSession` (`SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION`) , `maxActiveUploads` (`SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS`), `maxStagingBytesPerOwner` (`SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER`) и `maxStagingObjectsPerOwner` (`SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER`); квота staging — **только config/env**, runtime-патч эти поля не принимает (неизвестные ключи PUT игнорируются) |
| PUT | `/api/v2/settings/attachments` | ADMIN (managed) / auth (core) | Патч `{attachments:{…}}` — runtime-override (`settings.json`/PG), **применяется сразу** (`restartRequired:false`: сервис вложений, промпт и GC читают резолвер на каждый вызов); `modalities` мёржится вложенно; **`compression`/`thumbnail` мёржатся частично** (глубокий merge по путям: `{compression:{image:{maxSidePx}}}` меняет одно поле, остальные берутся из базы; невалидное значение → 400 с путём поля, напр. `compression.video.bitrateKbps`; неизвестные поля игнорируются) — но UI присылает объекты целиком; неизвестные ключи секции игнорируются; невалидное значение → 400 `VALIDATION_ERROR`; поле из env с другим значением → 409 `CONFLICT`; ответ как у `GET`. **`modalityModels` (ADR-115):** объект «семейство → `{provider, model}`»; `null` (или `{}`) снимает настройку семейства, отсутствие ключа — база (config.yaml) сохраняется; мёржится **по семействам** (runtime дополняет config, перекрывает одну модальность, не трогая остальные). До записи проверяется каталог: провайдер существует, модель `<provider>/<model>` существует, модальности модели **известны** и содержат нужное семейство; иначе 400 с причиной (`modalityModels.<семейство>: …`: какая модель, какие модальности у неё заявлены; для неизвестных модальностей — просьба выполнить `POST /api/v2/models/fetch`). Частичных сохранений нет. Патч заменяет runtime-значение секции **целиком** (как остальные `/settings/*`): незаданные поля возвращаются к config/default — UI-форма при сохранении присылает `modalityModels` вместе с остальными полями, иначе runtime-назначения aux-моделей снимаются. **`maxChunkBytes`** — целое ≥ 1024 (иначе 400); **`maxActiveUploadsPerSession`/`maxActiveUploads`** — целые > 0 |
| DELETE | `/api/v2/settings/attachments` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); поле из env остаётся зафиксированным (`envLocked`) |
| GET | `/api/v2/settings/context-window` | ADMIN (managed) / auth (core) | Политика ограничения контекстного окна: `{policy:"off"\|"warn"\|"enforce", saved:"off"\|"warn"\|"enforce"\|null, defaults, source:"env"\|"runtime"\|"config"\|"default", envLocked:boolean, restartRequired:false}`; приоритет `SYNTH_CONTEXT_WINDOW_POLICY` > runtime (`settings.json`/PG) > `config.yaml` `context.windowPolicy` > `warn` (дефолт). `enforce` блокирует **только** при окне **из каталога** (`ModelConfig.contextWindow > 0`) и реальном превышении `estimated > window − reserve` (резерв — `resolveMaxOutputTokens` с `requireReasoning`); по окну-«оценке» (справочник/`DEFAULT_CONTEXT_WINDOW`, `windowSource:'fallback'`) не блокирует **никогда**, при `warn`/`off` — тоже. Точки применения — pre-flight `POST /:id/prompt` (409 `CONTEXT_WINDOW_EXCEEDED`) и страховка старта хода (durable `context_budget`), см. §5.5 |
| PUT | `/api/v2/settings/context-window` | ADMIN (managed) / auth (core) | `{policy}` — runtime-override (`settings.json`/PG), **применяется сразу** (`restartRequired:false`: оркестратор читает резолвер перед каждым LLM-вызовом); невалидное значение → 400 `VALIDATION_ERROR`; политика зафиксирована env и запрошено другое значение → 409 `CONFLICT`; ответ как у `GET`; аудит `scope:"context-window"` |
| DELETE | `/api/v2/settings/context-window` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); аудит `scope:"context-window"` |
| GET | `/api/v2/settings/agents-limits` | ADMIN (managed) / auth (core) | Предохранитель объёма промпта саб-агента (`agents.subagentMaxInputTokens`): `{subagentMaxInputTokens:number (0 — без лимита), saved:number\|null, defaults:number, source:"env"\|"runtime"\|"config"\|"default", envLocked:boolean, restartRequired:false}`; приоритет `SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS` > runtime (`settings.json`/PG) > `config.yaml` `agents.subagentMaxInputTokens` > `0` |
| PUT | `/api/v2/settings/agents-limits` | ADMIN (managed) / auth (core) | `{subagentMaxInputTokens:number}` — целое ≥ 0 (`0` — без лимита; `-1`/дробное → 400 `VALIDATION_ERROR`), runtime-override, **применяется к следующим прогонам** (`restartRequired:false`); значение из env и запрошено другое → 409 `CONFLICT`; ответ как у `GET`; аудит `scope:"agents"` |
| DELETE | `/api/v2/settings/agents-limits` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); аудит `scope:"agents"` |
| GET | `/api/v2/settings/limits` | ADMIN (managed) / auth (core) | Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`): `{sessionOpsPerMinute:number (0 — без лимита), saved:number\|null, defaults:number, source:"env"\|"runtime"\|"config"\|"default", envLocked:boolean, restartRequired:false}`; приоритет `SYNTH_LIMITS_SESSION_OPS_PER_MINUTE` > runtime (`settings.json`/PG) > `config.yaml` `limits.sessionOpsPerMinute` > `10`. Ограничивает `POST /sessions/import`, `POST /sessions/import-batch`, `GET /sessions/:id/export`, `POST /sessions/:id/fork`, `POST /sessions/:id/merge` (см. §5.5) |
| PUT | `/api/v2/settings/limits` | ADMIN (managed) / auth (core) | `{sessionOpsPerMinute:number}` — целое ≥ 0 (`0` — без лимита; `-1`/дробное → 400 `VALIDATION_ERROR`), runtime-override, **применяется сразу** (`restartRequired:false`: лимитеры читают резолвер на каждый запрос); значение из env и запрошено другое → 409 `CONFLICT`; ответ как у `GET`; аудит `scope:"limits"` |
| DELETE | `/api/v2/settings/limits` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); аудит `scope:"limits"` |
| GET | `/api/v2/settings/budgets` | ADMIN/LEAD (managed) / auth (core) | Runtime-секция бюджетов стоимости/токенов (ADR-157): `{value:BudgetsConfig, saved:BudgetsConfig\|null, defaults:BudgetsConfig, source:"runtime"\|"default", envLocked:false, restartRequired:false}`. `BudgetsConfig` — `{defaults?:{user?,project?}, users?:"userId"→BudgetRule, projects?:"projectId"→BudgetRule}`, `BudgetRule` — `{period?:"day"\|"month", cost?:{amount:number≥0, currency:"RUB"\|"USD"\|"CNY"}, tokens?:number≥0, mode?:"soft"\|"hard"\|"both", bypassRoles?:string[]}` (дефолты `day`/`both`/`["ADMIN","LEAD"]`). `value` — эффективная секция (индивидуальная запись приоритетнее `defaults`), `saved` — сохранённый runtime (`null` — не задана), `defaults` — база (пусто: секции в `config.yaml` нет), `source` — откуда взялось эффективное значение. **В `config.yaml` и env секции бюджета нет** — только runtime, поэтому `envLocked:false`; `restartRequired:false` (правила читаются на каждое решение) |
| PUT | `/api/v2/settings/budgets` | ADMIN (managed) / auth (core) | **Полная замена** секции. Принимаются обе формы тела: секция в корне `{defaults, users, projects}` и обёртка `{value:{…}}`. Валидация zod: `amount ≥ 0`, `currency` из `CURRENCIES`, `tokens` — целое ≥ 0, непустые id, ≤ 500 записей в `users`/`projects`, ≤ 16 ролей в `bypassRoles`; невалидное → `400 VALIDATION_ERROR` с путём поля (напр. `users.u1.tokens: …`). После записи кеш расхода и кеш субъекта сбрасываются, поэтому новый лимит действует **сразу**; ответ как у `GET`; аудит `scope:"limits"`, `action:"update"` (before/after). Пустое правило (`{}`) — валидная запись-заготовка и ничего не ограничивает |
| DELETE | `/api/v2/settings/budgets` | ADMIN (managed) / auth (core) | Сброс runtime-секции (лимитов нет: действует пустая база) + сброс кешей; ответ как у `GET`; аудит `scope:"limits"`, `action:"reset"` |
| GET | `/api/v2/settings/budgets/usage` | ADMIN/LEAD (managed) / auth (core) | Текущий расход за период: `?userId=` и/или `?projectId=` (ни одного → `400 VALIDATION_ERROR`) → `{user?:BudgetScopeUsage, project?:BudgetScopeUsage, degraded?:true}`. `BudgetScopeUsage` — `{period, from, to, costByCurrency:{CUR:number}, tokens, limitCost?, limitTokens?, exceeded:"none"\|"soft"\|"hard"}`; `from`/`to` — границы окна `YYYY-MM-DD` (UTC), `to` — текущие сутки. Область опускается, если правила для неё нет. **Валюта лимита не смешивается с другими**: сравнение идёт только с расходом в валюте `limitCost.currency`, остальные валюты видны в `costByCurrency`. `degraded:true` — роллапы аналитики недоступны: цифры пустые, но лимит при этом действует **fail-closed**. Сервис бюджета не подключён → `503 SERVICE_UNAVAILABLE` |
| GET | `/api/v2/settings/auth` | ADMIN (managed) / auth (core) | Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`): `{sessionMaxAgeMinutes:number, saved:number\|null, defaults:number, source:"env"\|"runtime"\|"config"\|"default", envLocked:boolean, restartRequired:false}`; приоритет `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime (`settings.json`/PG) > `config.yaml` `auth.sessionMaxAgeMinutes` > `1440`. Legacy-имя `SYNTH_SESSION_MAX_AGE` (минуты) — алиас с однократным warn |
| PUT | `/api/v2/settings/auth` | ADMIN (managed) / auth (core) | `{sessionMaxAgeMinutes:number}` — целое `1…525600` (`0`/отрицательное/дробное → 400 `VALIDATION_ERROR`), runtime-override, **применяется к новым логинам сразу** (`restartRequired:false`: cookie-сеттеры читают живой резолвер на каждый логин); значение из env и запрошено другое → 409 `ENV_LOCKED` с `fields:["sessionMaxAgeMinutes"]`; ответ как у `GET`; аудит `scope:"auth"`, `action:"update"` |
| DELETE | `/api/v2/settings/auth` | ADMIN (managed) / auth (core) | Сброс runtime-значения к env/config/default (ответ как у `GET`); аудит `scope:"auth"`, `action:"reset"` |
| GET | `/api/v2/settings/context-defaults` | ADMIN (managed) / auth (core) | Дефолты оптимизации контекста для **новых** сессий (`context.defaults`): `{defaults:{…}, saved:{…}\|null, defaultsSource:"config"\|"default", source:"runtime"\|"config"\|"default", restartRequired:false}`; приоритет runtime (`settings.json`/PG) > `config.yaml` `context.defaults` > дефолты схемы |
| PUT | `/api/v2/settings/context-defaults` | ADMIN (managed) / auth (core) | `{defaults: Partial<ContextDefaults>}` — частичный runtime-патч (мёржится поверх config), **применяется сразу** к новым сессиям (`restartRequired:false`); невалидные значения/неизвестные ключи → 400 `VALIDATION_ERROR`; ответ как у `GET`; аудит `scope:"context-defaults"` |
| DELETE | `/api/v2/settings/context-defaults` | ADMIN (managed) / auth (core) | Сброс runtime-патча к config/default (ответ как у `GET`); аудит `scope:"context-defaults"` |
| GET | `/api/v2/settings/sticky-notes` | ADMIN (managed) / auth (core) | Instance-wide лимиты заметок сессии (`context.stickyNotes`): `{limits:{maxCount,maxChars}, saved:{…}\|null, defaults:{maxCount,maxChars}, source:"runtime"\|"config"\|"default", restartRequired:false}`; приоритет runtime (`settings.json`/PG) > `config.yaml` `context.stickyNotes` > дефолты схемы (`50`/`2000`) |
| PUT | `/api/v2/settings/sticky-notes` | ADMIN (managed) / auth (core) | `{limits:{maxCount?:1..1000, maxChars?:1..100000}}` — частичный runtime-патч (мёржится поверх config), **применяется сразу** (`restartRequired:false`: лимиты читаются при каждой операции с заметкой); неизвестные ключи/вне диапазона → 400 `VALIDATION_ERROR`; ответ как у `GET`; аудит `scope:"sticky-notes"`. Существующие заметки не удаляются и не обрезаются |
| DELETE | `/api/v2/settings/sticky-notes` | ADMIN (managed) / auth (core) | Сброс runtime-патча к config/default (ответ как у `GET`); аудит `scope:"sticky-notes"` |
| GET | `/api/v2/settings/instructions` | ADMIN (managed) / auth (core) | Instance-wide лимиты проектных инструкций (`instructions`, ADR-069/ADR-163): `{limits:{maxChars,lazyMaxChars,totalMaxChars}, saved:{…}\|null, defaults:{maxChars,lazyMaxChars,totalMaxChars}, source:"runtime"\|"config"\|"default", restartRequired:false}`; приоритет runtime (`settings.json`/PG) > `config.yaml` `instructions` > дефолты схемы (`10000`/`3000`/`524288`); `totalMaxChars` — жёсткий лимит суммарного объёма (при превышении контент обрезается, он же порог баннера), проект его не перекрывает |
| PUT | `/api/v2/settings/instructions` | ADMIN (managed) / auth (core) | `{limits:{maxChars?:1000..500000, lazyMaxChars?:1000..200000, totalMaxChars?:1000..1000000}}` — частичный runtime-патч (мёржится поверх config), **применяется сразу** (`restartRequired:false`: оркестратор читает live-резолвер при каждой сборке блока инструкций); неизвестные ключи/вне диапазона → 400 `VALIDATION_ERROR`; ответ как у `GET`; аудит `scope:"instructions"`, `action:"update"` |
| DELETE | `/api/v2/settings/instructions` | ADMIN (managed) / auth (core) | Сброс runtime-патча к config/default (ответ как у `GET`); аудит `scope:"instructions"`, `action:"reset"` |
| GET | `/api/v2/projects/:id/instructions` | чтение проекта | Проектные лимиты инструкций (`Project.instructions`, ADR-163): `{limits:{maxChars,lazyMaxChars}, saved:{…}\|null, defaults:{maxChars,lazyMaxChars}, source:"project"\|"runtime"\|"config"\|"default", restartRequired:false}`; приоритет **проект > runtime инстанса > config.yaml > дефолт схемы** |
| PUT | `/api/v2/projects/:id/instructions` | `canEditProjectContent` | `{limits:{maxChars?:1000..500000\|null, lazyMaxChars?:1000..200000\|null}}` — частичный патч проектного слоя: отсутствующее поле не меняет, `null` снимает поле; `totalMaxChars` не принимается (400 — поле инстансное); ответ как у `GET`; аудит `scope:"instructions"`, `action:"update"`, `source:"project"`; публикует `project.updated` |
| DELETE | `/api/v2/projects/:id/instructions` | `canEditProjectContent` | Снять проектный слой целиком (ответ как у `GET`); аудит `scope:"instructions"`, `action:"reset"`, `source:"project"` |
| GET | `/api/v2/settings/terminal` | ADMIN (managed) / auth (core) | Настройки терминалов (ADR-132): `{enabled:boolean, autoRestore:boolean, source:"env"\|"runtime"\|"config"\|"default", defaults:{enabled:boolean, autoRestore:boolean}, envLocked:boolean, restartRequired:false}`; приоритет каждого поля: `SYNTH_TERMINAL_ENABLED`/`SYNTH_TERMINAL_AUTO_RESTORE` > runtime (`settings.json`/PG) > `config.yaml` `terminal.enabled`/`terminal.autoRestore` > `true` |
| PUT | `/api/v2/settings/terminal` | ADMIN (managed) / auth (core) | `{enabled?:boolean, autoRestore?:boolean}` — **частичный** runtime-override (`settings.json`/PG), **применяется сразу** (`restartRequired:false`: живые терминалы закрываются, создание новых запрещается, восстановление из снимков включается/выключается); не-bool → 400 `VALIDATION_ERROR`; поле, зафиксированное env, → 409 `CONFLICT`; ответ как у `GET` |
| DELETE | `/api/v2/settings/terminal` | ADMIN (managed) / auth (core) | Сброс runtime-значений к env/config/default с тем же live-применением (ответ как у `GET`); хотя бы одно из значений зафиксировано env → 409 `CONFLICT` |
| GET | `/api/v2/settings/background` | ADMIN (managed) / auth (core) | Runtime-настройки фоновой работы (ADR-111/ADR-113/ADR-145): `{enabled, maxSubagentsPerSession, maxProcessesPerSession, maxRunsPerSession, logMaxBytes, retentionDays, saved, defaults, source, sources, envLocked, envLockedFields, restartRequired:false}`. `sources` — источник **каждого** поля (`env`/`runtime`/`config`/`default`), `saved` — сохранённый runtime-патч (`null` — не задан), `defaults` — база без runtime; приоритет по каждому полю: `SYNTH_BACKGROUND_*` > runtime (`settings.json`/PG) > `config.yaml` `background.*` > дефолт |
| PUT | `/api/v2/settings/background` | ADMIN (managed) / auth (core) | **Частичный** runtime-override `{enabled?, maxSubagentsPerSession?, maxProcessesPerSession?, maxRunsPerSession?, logMaxBytes?, retentionDays?}` — значения **применяются сразу** (`restartRequired:false`: лимиты читаются на каждый запуск, `logMaxBytes` — на каждый писатель лога, retention — на каждом тике прунеров, `enabled` — в контексте каждого вызова тула). Валидация: лимиты и `logMaxBytes` — целые ≥ 0 (`0` — без ограничения), `enabled` — boolean, `retentionDays` — **любое** целое (`<= 0` — без ограничения); неизвестный ключ/тип/граница → 400 `VALIDATION_ERROR`. Env-фиксация проверяется **по полю**: поле зафиксировано env и запрошено другое значение → 409 `ENV_LOCKED` с `fields: BackgroundSettingsField[]`, и **ни одно** поле запроса не применяется (без «половины» изменений). Ответ как у `GET`; аудит `scope:'background'` |
| DELETE | `/api/v2/settings/background` | ADMIN (managed) / auth (core) | Сброс runtime всех полей к env/config/default (ответ как у `GET`); аудит `scope:'background'` |
| GET | `/api/v2/settings/recovery` | ADMIN (managed) / auth (core) | Runtime-бюджет автовосстановления прерванных ходов ([ADR-149](./arch_decisions/adr-149-subagent-control-auto-recovery.md)): `{autoResume, maxAttempts, crashLoop:{windowMinutes,maxRestarts}, saved, defaults, source, sources, envLocked, envLockedFields, restartRequired:true}`. `sources` — источник **каждого** поля (`autoResume`/`maxAttempts`/`crashLoop.windowMinutes`/`crashLoop.maxRestarts`), `saved` — сохранённый runtime-патч (`null` — не задан), `defaults` — база без runtime; приоритет по каждому полю: `SYNTH_RECOVERY_*` > runtime (`settings.json`/PG) > `config.yaml` `recovery.*` > дефолт схемы. Значения читаются boot-контуром **при старте**, поэтому `restartRequired: true` |
| PUT | `/api/v2/settings/recovery` | ADMIN (managed) / auth (core) | **Частичный** runtime-override `{autoResume?, maxAttempts?, crashLoop?:{windowMinutes?, maxRestarts?}}` (вложенный `crashLoop` мёржится по полям); `autoResume` — boolean, остальные — целые ≥ 1; неизвестный ключ/тип/граница → 400 `VALIDATION_ERROR`. Env-фиксация проверяется **по полю**: зафиксированное env поле с другим значением → 409 `ENV_LOCKED` с `fields`, при этом **ни одно** поле запроса не применяется. Применяется после перезапуска (`restartRequired:true`), ответ как у `GET`; аудит `scope:'recovery'` с `before`/`after` |
| DELETE | `/api/v2/settings/recovery` | ADMIN (managed) / auth (core) | Сброс runtime всех полей к env/config/default (ответ как у `GET`); аудит `scope:'recovery'` |
| GET | `/api/v2/settings/audit` | ADMIN (managed) / auth (core) | Настройки журнала **решений по подтверждениям прав** (`scope:'permission'`): `{permission:{mode:"decisions"\|"all", retentionDays:number}, source:"env"\|"runtime"\|"default", sources:{mode, retentionDays}, defaults:{mode:"decisions", retentionDays:30}, envLocked:boolean, envLockedFields:AuditSettingsField[]}`. Приоритет по каждому полю: `SYNTH_AUDIT_PERMISSION_MODE`/`SYNTH_AUDIT_RETENTION_DAYS` > runtime (`settings.json`/PG) > дефолт (`decisions`, `30`); секции в `config.yaml` нет, поэтому слоя `config` не бывает. `mode:"decisions"` — только решения по подтверждениям, `all` — ещё и автоматические решения по правилам (`after.outcome:"rule"`) |
| PUT | `/api/v2/settings/audit` | ADMIN (managed) / auth (core) | **Частичный** runtime-override `{permission?:{mode?:"decisions"\|"all", retentionDays?:number}}` — незаданное поле сохраняется; применяется **сразу** (`restartRequired` не требуется: живое состояние перечитывается — `refresh()`, и сразу прогоняется retention журнала с новым сроком, best-effort — ошибка уборки не ломает ответ). Валидация: `mode` вне `decisions\|all`, `retentionDays` не целое или вне `1…3650`, неизвестный ключ, пустой патч → `400 VALIDATION_ERROR`. Env-фиксация проверяется **по полю**: зафиксированное env поле в запросе → `409 ENV_LOCKED` с `fields: AuditSettingsField[]`, и **ни одно** поле запроса не применяется. Ответ как у `GET`. Аудит правки не пишется (это настройка самого журнала; `SECURITY_AUDIT_SCOPES` не расширяется) |
| DELETE | `/api/v2/settings/audit` | ADMIN (managed) / auth (core) | Сброс runtime-секции к env/дефолту, затем `refresh()` живого состояния (ответ как у `GET`). Аудит правки не пишется |
| GET | `/api/v2/settings/permissions` | ADMIN (managed) / auth (core) | Правила подтверждений **по умолчанию** (`permission.rules`): `{rules:Record<string,PermissionRule>, source:"runtime"\|"config"\|"default", defaults:{rules}, askTimeoutMs:number}`. Приоритет: runtime (`settings.json`/PG) > `config.yaml` `permission.rules` > пустая карта; секции `permission` в `config.yaml` **нет** (только runtime поверх существующей базы), env-слоя у правил нет — `source` бывает только `runtime`/`config`/`default`. `rules` — база permission-слоя (ADR-029) для сессий **без** собственного `settings.permission` и `fallback`-слой резолва прав; снимок `settings.permission` существующих сессий не перезаписывается. `askTimeoutMs` этой секцией **не управляется** (`/settings/security`), отдаётся только для контекста. `{}` — валидное «правил нет», отличное от «не задано» |
| PUT | `/api/v2/settings/permissions` | ADMIN (managed) / auth (core) | `{rules:Record<string,PermissionRule>}` — runtime-override, **заменяет карту целиком** (не сливается с `config`, иначе снять правило из UI было бы невозможно); `{}` — «правил нет». Применяется **сразу** (`restartRequired:false`: живое состояние перечитывается — `refresh()`, и депс-хук переставляет дефолт оркестратора — `setDefaultPermissionRules`). Валидация: значение правила — `allow\|deny\|ask` либо объект `{ "<pattern>": allow\|deny\|ask }` (глубина ровно один уровень); массив/число/`null`/вложенный объект глубже одного уровня, `rules` не объект, неизвестный ключ тела → 400 `VALIDATION_ERROR` с перечнем ключей невалидных правил. Ответ как у `GET`; аудит `scope:"permission"`, `action:"update"` (`before` — прежняя карта, `after` — новая) |
| DELETE | `/api/v2/settings/permissions` | ADMIN (managed) / auth (core) | Сброс runtime-секции к `config.yaml` `permission.rules` (пустая карта, если базы нет) с тем же живым применением и аудитом `action:"update"` (`after` — база); ответ как у `GET` |

> **Адресная egress-политика (ADR-099).** `egress.tools`/`egress.webhooks`/`mcp.networkPolicy` — единый
> формат `{mode, list, exceptions}`: `exceptions` проверяются первыми (hostname, `*.suffix`, IP/CIDR),
> `deny` — блок при любом запрещённом resolved-адресе, `allow` — только если разрешены все адреса;
> `off` — только webhooks. Политика применяется **live** (per-request, без рестарта) и **не смешивается**
> между скоупами (tools ≠ webhooks ≠ MCP); изменения пишутся в `audit/security.jsonl`, запросы — в
> `audit/egress.jsonl` (поле `via` — `proxy`/`direct`/`fallback`). При включённом прокси адресная
> проверка выполняется в proxied-режиме (`settings/egress/check` → `proxied`/`addressChecksActive`).
> Провайдеры LLM в журнал egress не входят (у них свой LLM audit/payload-лог).

> **Профили и правила прокси (ADR-099 п. 27).** `mode: all` — `defaultProfile` для всех хостов, кроме
> `noProxy`; `selected` — только `rules` (остальное напрямую). Правила проверяются в порядке объявления
> (**первое совпадение**), `noProxy` важнее правил; `action: direct` несовместим с `profile`; CIDR
> матчится только по IP-литералу цели. `profiles`/`rules` — runtime-значение заменяет config **целиком**
> (не поле-уровневое слияние); при заданных `profiles` top-level URL/auth/tls и env-URL запрещены.
> Пароли и TLS-материалы профилей — write-only (`PUT/DELETE .../profiles/:name/{password,tls/ca,tls/client}`),
> значения/PEM не возвращаются. `POST /settings/proxy/test` проверяет **цель** (в отличие от `/proxy/check` —
> коннект к прокси) и показывает сработавший маршрут; оба работают по **saved**-конфигурации.

### 5.22 Dictionaries — `/api/v2/dictionaries` (оба)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/dictionaries` | auth / auth | Список словарей |
| GET | `/api/v2/dictionaries/:category/:lang` | auth / auth | Словарь |
| PUT | `/api/v2/dictionaries/:category/:lang` | ADMIN / auth | Сохранить |
| DELETE | `/api/v2/dictionaries/:category/:lang` | ADMIN / auth | Удалить |

### 5.23 LLM — `/api/v2/llm` (backend)

| Метод | Путь | RBAC | Назначение |
|---|---|---|---|
| POST | `/api/v2/llm/chat/completions` | auth + rate limit | LLM Proxy (см. §4) |

### 5.24 Updates — `/api/v2/updates` и `/api/v2/settings/updates` (core)

ADR-133: каналы обновлений (`auto` — по установленной версии, `stable`, `beta`), проверка
версии с кэшем по каналам и установка пакета. Реестры и env — [CONFIGURATION.md](./CONFIGURATION.md)
§«Обновления (ADR-133)».

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/updates/check?channel=&force=1` | ADMIN / auth | Проверка версии канала |
| POST | `/api/v2/updates/apply` | ADMIN / auth | SSE-поток установки `npm install -g @itphx/synth@<version> --@itphx:registry=<реестр>` (фоновая операция + догон) |
| GET | `/api/v2/updates/apply/status` | ADMIN / auth | Снапшот идущей/последней установки: состояние и хвост вывода |
| GET | `/api/v2/updates/apply/stream` | ADMIN / auth | SSE-поток текущей/последней установки **без запуска** (подписка ≠ запуск; догон прогресса) |
| POST | `/api/v2/updates/apply/cancel` | ADMIN / auth | Явная отмена установки (SIGTERM дочернему npm), идемпотентно |
| GET | `/api/v2/settings/updates` | ADMIN / auth | Эффективные настройки автопроверки и канала |
| PUT | `/api/v2/settings/updates` | ADMIN / auth | `{check: boolean}` — runtime-тумблер (применяется сразу) |
| DELETE | `/api/v2/settings/updates` | ADMIN / auth | Сброс runtime-значения к env/config/default |

**`GET /api/v2/updates/check`.** `channel` — `auto|stable|beta` (иное → `400 VALIDATION_ERROR`);
`force=1` (или `true`) игнорирует кэш. Ответ — `UpdateInfo`:

```json
{
  "currentVersion": "0.13.10",
  "latestVersion": "0.14.0-beta.1",
  "channel": "beta",
  "prerelease": true,
  "registry": "https://git.itphx.ru/api/packages/itphx/npm",
  "hasUpdate": true,
  "checkedAt": "2026-01-01T00:00:00.000Z",
  "error": "…"
}
```

`error` присутствует только у кэшированной неудачной проверки (кэш ошибки — 1 ч); явная проверка
(`force=1`) сетевую ошибку не кэширует, а отдаёт `502 UPDATE_CHECK_FAILED`. Без `force` свежий кэш
(успех — `updates.intervalHours`, по умолчанию 24 ч) возвращается как есть.

**`POST /api/v2/updates/apply`.** Тело `{version?: string, channel?: 'stable'|'beta', restart?: boolean}`:

- `version` — **точная** версия `X.Y.Z` (префикс `v` допустим; dist-tag `beta` не принимается →
  `400 VALIDATION_ERROR`) и обязана существовать в реестре **выбранного канала** (иначе `400`);
- `channel` — канал установки (по умолчанию — канал установленной версии); невалидное значение → `400`;
- `restart` — после успешной установки запросить graceful restart (exit 75, ADR-092), только если
  режим рестарта поддержан.

До стрима проверяются: admission-гейт self-update (`409 UPDATE_UNSUPPORTED` с `reason`, если
Docker/Helm/managed или системный npm-prefix) и доступность целевой версии (`502 UPDATE_CHECK_FAILED`
при сетевой ошибке). Успешный ответ — `200` с `text/event-stream`; кадры `data: {...}`:

| `type` | Содержимое |
|---|---|
| `start` | `{message, version, channel, registry, command, npmVersion?}` — начало установки; `command` — фактический argv дочернего npm (без секретов), `npmVersion` — версия npm (аддитивно, может отсутствовать) |
| `snapshot` | `{lines}` — накопленный **лог** одним кадром: идёт сразу после `start` при догоне и **заменяет** лог клиента целиком (аддитивный кадр; дублей с live-кадрами нет) |
| `progress` / `stderr` | `{data}` — только **новый** вывод npm (обрезанные строки) |
| `done` | `{version, channel, registry, restartScheduled, message}` — установка завершена |
| `error` | `{message}` — npm/установка завершились ошибкой (аудит `update.failed`) |

Установка идёт внешним `npm`, который **не наследует** политику доверия/egress инстанса: дочернему
процессу передаются `NODE_EXTRA_CA_CERTS` (из `security.tls`, ADR-099) и прокси-переменные
(`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` — маршрут по хосту реестра); Basic-креды прокси — только в
env, не в argv (инвариант 13). В argv добавлен `--prefer-online`: иначе после сетевой/TLS-ошибки npm
отдаёт устаревший кэш и маскирует её под `ETARGET`. Кадр `error` несёт понятную причину: при
TLS-кодах (`SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, …) — текст про CA/прокси
инстанса, при `ETARGET` — отдельная причина (тот же текст уходит в аудит `update.failed` и в лог).

`restartScheduled` — рестарт действительно запрошен (`restart:true` **и** `getRestartStatus().supported`);
запрос рестарта идёт после кадра `done`. Аудит: `update.applied`/`update.failed` с
`{from, to, channel, registry, version}`. При успешной установке сервер дополнительно отмечает
её в кэше проверки (`markUpdateApplied`: для этого канала `currentVersion = latestVersion =
<установленная>`, `hasUpdate: false`, `_ts`/`checkedAt` **не** сдвигаются — TTL реальной проверки не
продлевается; записи канала нет — no-op) — иначе карточка продолжала бы предлагать уже
установленную версию. Сбой этой записи установку не ломает (только `warn`). При `restart:false`
(или неподдержанном рестарте) клиент сам вызывает `POST /api/v2/maintenance/restart`; установка
без перезапуска не меняет версию работающего процесса.

**Детект рестарта на клиенте — пара `(startedAt, version)` из `/health`.** Клиент ждёт смену этой
пары относительно **известной** базы и только тогда перезагружает страницу: сравниваются лишь
известные поля базы (и хотя бы одно должно быть известно), поэтому первый же успешный ответ `/health`
не считается «перезапуском». Восстановленный снапшот `done` с `restartScheduled:true` сначала
сверяется с `/health`: если `health.version` уже равна `version` снапшота — рестарт применён,
ожидание и авто-перезагрузка не нужны (страницу перезагружает пользователь), иначе ожидание идёт от
только что прочитанной пары.

**Установка — фоновая операция, не привязанная к SSE-подписчику.** Поток `POST /apply` только
доставляет прогресс: обрыв соединения (уход из раздела настроек, закрытие вкладки, обрыв сети)
**не отменяет** установку и не убивает дочерний npm. Аудит, отметка кэша проверки
(`markUpdateApplied`) и запрос рестарта выполняются по завершении npm независимо от того,
остался ли хоть один подписчик. Отмена — только явная (`POST /apply/cancel`). Повторный
`POST /apply` во время идущей установки **не запускает второй npm**: сервер отдаёт поток
текущей операции с догоном — синтетический кадр `start` из снапшота, **один** кадр `snapshot`
с накопленным хвостом, затем live-события (если операция уже завершилась — `start` + `snapshot`
+ финальный `done`/`error` и закрытие).

**Лог установки формирует сервер — единственный источник истины.** `lines` начинается с **шапки**: сообщение операции (`Установка @itphx/synth@<версия> (канал …, реестр …)...`) и фактический argv дочернего npm (`$ npm install -g … (npm <версия>)`). Обе строки кладутся **синхронно** с состоянием `running`, поэтому подписчик, пришедший до ответа `npm --version` (вторая вкладка, возврат в раздел), всё равно видит шапку; суффикс ` (npm <версия>)` дописывается во вторую строку позже, из той же диагностики, что и поле `npmVersion` кадра `start`. Клиент шапку **не реконструирует**: кадр `start` обновляет только метаданные операции, а лог — это `lines` из `GET /apply/status` и кадра `snapshot` (при догоне `snapshot` заменяет лог целиком вместе с шапкой). Раньше шапку собирал клиент из `start`, и первый же кадр `snapshot` (в момент запуска пустой — npm ещё ничего не вывел) стирал её: лог оставался пустым. UI показывает лог открытым, пока установка идёт, и **сворачивает его после завершения** (`done`/`error`/`cancelled`) в `<details>`, чтобы диагностика была доступна без перезагрузки. Шапка — обычная часть `lines`, поэтому под те же лимиты попадает и она (при переполнении уходит первой — свежий вывод npm важнее).

**`start` не очищает лог клиента.** Клиент сбрасывает лог только при собственном запуске
(`POST /apply` этой вкладкой); при догоне `start` обновляет лишь метаданные операции, а лог
**заменяется** кадром `snapshot`. Раньше накопленный лог повторялся отдельными
`progress`-кадрами, и потеря любого из них (обрыв/переподключение SSE) оставляла у клиента
пустой лог до перезагрузки страницы.

**Подписка ≠ запуск: `GET /apply/stream`.** Догон прогресса идёт **отдельным** потоком, который
ничего не запускает: тот же контракт кадров (`start` из снапшота → **один** кадр `snapshot` с
накопленным хвостом → live-события; для завершённой операции — `start` + `snapshot` + финальный
`done`/`error` и закрытие), но без admission-гейта и без
установки. UI переподписывается именно сюда (`resume()` после ухода из раздела) и делает это
**всегда** (прежний поток мог умереть тихо — прокси, сеть, таймаут), поэтому лог восстанавливается
кадром `snapshot`, а не зависит от того, доехали ли отдельные кадры. Гонка
«`GET /apply/status` вернул `running`, а установка завершилась до подписки» при этом не может
стоить второго `npm install`. Требует `readGuard` (чтение состояния, не мутация); `POST /apply`
остаётся единственным путём **запуска**.

**`GET /api/v2/updates/apply/status`.** Снапшот установки (компактный JSON) — по нему UI
восстанавливает состояние после ухода из раздела:

```json
{
  "state": "running",
  "version": "0.20.0",
  "channel": "stable",
  "registry": "https://registry.npmjs.org",
  "command": "npm install -g @itphx/synth@0.20.0 --@itphx:registry=https://registry.npmjs.org --prefer-online",
  "npmVersion": "10.9.0",
  "restartScheduled": false,
  "message": "Установка @itphx/synth@0.20.0 (канал stable, реестр https://registry.npmjs.org)...",
  "startedAt": "2026-01-01T00:00:00.000Z",
  "lines": [
    "Установка @itphx/synth@0.20.0 (канал stable, реестр https://registry.npmjs.org)...",
    "$ npm install -g @itphx/synth@0.20.0 --@itphx:registry=https://registry.npmjs.org --prefer-online (npm 10.9.0)",
    "added 1 package"
  ]
}
```

- `state` — `idle` | `running` | `done` | `error` | `cancelled` (нет операции — `idle` с пустым `lines`);
- `lines` — **лог** установки: шапка (сообщение операции + `$ argv npm`) и далее вывод npm
  (`progress`/`stderr`), ограничен 200 строками и ~32 КиБ;
- `error` — причина провала (тот же текст, что в кадре `error` и в аудите `update.failed`);
- `finishedAt` — момент завершения (ISO-8601), `startedAt` — начала.

Снапшот живёт в процессе до его перезапуска (отдельного «сброса» по HTTP нет): `done` относится к
**конкретной** версии (`version`), поэтому потребитель (UI) сверяет её с той, что предлагается к
установке, — установка **другой** версии не блокируется прошлым `done`, а показывается как
«последняя установка: <версия>». Аналогично `error`/`cancelled` из снапшота — исторический факт, а не
свежее событие: UI не поднимает по нему алерт «только что упало» (это только для живых кадров).

**`POST /api/v2/updates/apply/cancel`.** Снимает идущую установку: дочернему npm уходит `SIGTERM`,
состояние становится `cancelled`. Ответ — `200` со снапшотом; идемпотентно: при простое вернётся
`200` с `state: 'idle'`, повторная отмена — с `state: 'cancelled'` (без второго `SIGTERM`).

**`GET/PUT/DELETE /api/v2/settings/updates`.** Ответ (все методы):

```json
{
  "check": false,
  "source": "default",
  "envLocked": false,
  "channel": "auto",
  "intervalHours": 24,
  "stableRegistry": "https://registry.npmjs.org",
  "betaRegistry": "https://git.itphx.ru/api/packages/itphx/npm/",
  "lastCheck": {
    "checkedAt": "2026-11-11T10:00:00.000Z",
    "channel": "stable",
    "currentVersion": "0.19.0",
    "latestVersion": "0.20.0",
    "hasUpdate": true,
    "stale": false
  },
  "restartRequired": false
}
```

- `source` — `default` | `config` | `runtime` | `env` (приоритет env > runtime > config > default);
- `envLocked: true` — `SYNTH_UPDATES_CHECK` задан в env: `PUT` → `409 CONFLICT`, менять можно только env;
- `lastCheck` — последняя проверка из кэша `{dataDir}/update-check.json` **без учёта TTL** (для
  админ-раздела «Панель управления»): `checkedAt` (ISO-8601), `channel` (уже разрешённый), `currentVersion`,
  `latestVersion`, `hasUpdate`, `stale` (запись старше `intervalHours`, ошибка — 1 ч) и необязательный
  `error` причины неудачи. Записи нет/`dataDir` недоступен — `null` (аддитивное поле).
  **`currentVersion`/`hasUpdate` пересчитываются при чтении** относительно установленной версии
  (`SYNTH_VERSION`): `hasUpdate = compareVersions(latestVersion, SYNTH_VERSION) > 0`, при наличии `error` —
  `false` (`error` сохраняется). Остальные поля (`checkedAt`, `stale`, `channel`, `latestVersion`,
  `prerelease`) — факты прошлой проверки и не подменяются. Без пересчёта карточка после установки
  показывала «Доступна версия <текущая>» (флаг фиксировался на момент проверки);
- `PUT` принимает `{check: boolean}` (иначе `400 VALIDATION_ERROR`) и пишет runtime
  (`settings.json`/PG); применяется **сразу** — планировщик перечитывает значение на каждом тике
  (`restartRequired: false`, в т.ч. включение автопроверки после старта); **включение (`check:true`)
  немедленно запускает проверку в фоне** (fire-and-forget, ответ не ждёт сеть), поэтому свежий
  `lastCheck` появляется без ручного «Проверить»;
- `DELETE` сбрасывает runtime к env/config/default;
- `channel` и реестры — только из `config.yaml`/env (runtime меняет лишь `check`).

**RBAC.** Core (standalone, `synth serve`) — один API-ключ (роль ADMIN), guard — `requireAuth`.
Managed backend — `requirePermission('ADMIN')` на **чтение и установку** (`/updates/check`,
`/updates/apply`) и на все методы `/settings/updates`: любой аутентифицированный USER не
запускает self-update и не меняет автопроверку (admission-гейт — вторая линия, не замена RBAC).

### 5.25 Admin/debug — `/api/v2/admin/debug` (core+backend, ADMIN)

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/admin/debug/config` | ADMIN / auth | Группы логирования + уровни |
| POST | `/api/v2/admin/debug/config` | ADMIN / auth | `{groups}` → `{status:'saved'}`; merge — сохраняются только переданные группы, остальные overrides не сбрасываются |

### 5.26 Events — `оба`

Real-time — SSE `GET /api/v2/events` и WS `/ws/events` (см. §3). Приём внешних
событий, управление привязками и правилами маршрутизации (ADR-089; единая фабрика
`createEventRoutes` для core и backend):

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/events` | оба | auth | Глобальный SSE-поток `BusEvent` (фоллбек WS) |
| WS | `/ws/events` | оба | auth | Основной real-time-канал (см. §3) |
| POST | `/api/v2/events` | оба | auth/ключ + rate limit | Приём нормализованного внешнего события. Обычный путь: `Authorization: Bearer <пользовательский ключ>` → тело `{source, type, payload?, identity?, dedupKey?, ts?, attachments?}` (`eventIngestSchema`). Путь по API-ключу привязки: `Authorization: Bearer synth_evt_…` — **без пользовательских кред**, `source` опционален (`eventKeyIngestSchema`; source/чат/тред берутся из привязки; конфликт `source` → 400), событие форсированно маршрутизируется в привязку. Ответ в обоих случаях → `201 {event, decision, sessionId}` + **опциональное** `identityHint?: {code, expiresAt}` (ADR-089 claim-flow: одноразовый код подтверждения владения идентичностью; заполняется только когда отправитель не сопознан — `resolveExternalIdentity` → `null` — и задан `identity.principalId`); `sessionId` — id сессии или `null` при `drop`; при decision-маршрутизации (`events.decisionRouting`) `decision` несёт `confidence` и диагностические `signals`, напр. `agent:<id>`/`model:<p/m>`/`latency:<ms>ms`); неверный/отозванный/истёкший ключ → 401 `UNAUTHORIZED`; невалидное тело → 400 `VALIDATION_ERROR`, сбой материализации → 500 `INTERNAL_ERROR` (решение всё равно пишется в журнал). Вложения события (`attachments[]`) — см. ниже. Rate limit (managed — 120/мин) применяется к обоим путям до выбора способа аутентификации; per-key лимит (лимит ключа либо глобальный `events.keyRateLimitPerMinute`) → 429 `RATE_LIMITED`; мастер-выключатель `events.enabled: false` → 503 `UNAVAILABLE`. Использование ключа пишется в журнал (`keyId`/`principalId`) |
| GET | `/api/v2/events/bindings` | оба | auth | Список привязок `{bindings}` |
| POST | `/api/v2/events/bindings` | оба | LEAD/ADMIN | Upsert привязки по `source`+`chatKey`/`threadKey` (`eventBindingInputSchema`): `{source, chatKey?, threadKey?, sessionId?, mode: bound\|ephemeral\|queue, agentTemplate?, project?}`; совпавшая по ключу запись заменяется (id сохраняется) → 200, иначе 201 |
| DELETE | `/api/v2/events/bindings/:id` | оба | LEAD/ADMIN | Удалить привязку → 204 (каскадно удаляются её API-ключи); нет записи → 404 `NOT_FOUND` |
| GET | `/api/v2/events/bindings/:id/keys` | оба | LEAD/ADMIN | Список API-ключей привязки `{keys}` — только метаданные (`EventBindingApiKey[]`, без секрета и хеша; `label`, `description?`, `expiresAt?`, `rateLimitPerMinute?`, `revokedAt?`, `prefix`, `lastUsedAt`) |
| POST | `/api/v2/events/bindings/:id/keys` | оба | LEAD/ADMIN | Создать API-ключ (`eventBindingApiKeyCreateSchema`): `{label, description?, expiresAt?, rateLimitPerMinute?}` (`label` обязательна, уникальна глобально по инстансу регистронезависимо) → 201 `EventBindingApiKeyCreated` = метаданные + `key` (plaintext `synth_evt_<base64url>`, показывается **единственный раз**); нет привязки → 404 `NOT_FOUND`; дубль метки → 409 `CONFLICT`; невалидное тело → 400 `VALIDATION_ERROR` |
| PATCH | `/api/v2/events/bindings/:id/keys/:keyId` | оба | LEAD/ADMIN | Обновить метаданные ключа (`eventBindingApiKeyUpdateSchema`): `{label?, description?, expiresAt?, rateLimitPerMinute?}`; `null` — сброс поля, `undefined` — не трогать; смена метки проверяется на уникальность → 200 `EventBindingApiKey`; нет ключа → 404 `NOT_FOUND`; дубль метки → 409 `CONFLICT` |
| POST | `/api/v2/events/bindings/:id/keys/:keyId/revoke` | оба | LEAD/ADMIN | Мягкий отзыв ключа (проставляет `revokedAt`; идемпотентно) → 200 `EventBindingApiKey`; нет ключа → 404 `NOT_FOUND`. Отозванный ключ перестаёт резолвиться (`resolveBySecret` → `null`) |
| DELETE | `/api/v2/events/bindings/:id/keys/:keyId` | оба | LEAD/ADMIN | Удалить API-ключ → 204; нет записи → 404 `NOT_FOUND` |
| GET | `/api/v2/events/routes` | оба | auth | Список правил маршрутизации `{rules}` (`EventRouteRule[]`) |
| POST | `/api/v2/events/routes` | оба | LEAD/ADMIN | Upsert правила (`eventRouteRuleUpsertSchema`): `{id?, name?, priority?, enabled?, match, target}`; `match` — AND по заполненным `source`/`type`/`chatKey`/`threadKey`/`principalId`/`label`/`keywords` (пустой-невалидный не матчит); `target` — `bound`/`queue` (`sessionId`), `ephemeral` (`agentTemplate?`/`project?`/`ttl?`) или `bind` (ADR-089 auto-bind: `agentTemplate?`/`project?` — закрепить чат/тред за новой сессией); в `ephemeral`/`bind` допустимо необязательное поле `pipeline?: {id, step}` — **ссылка на шаг пайплайна: эта сессия — шаг `step` пайплайна `id`** (в `bound`/`queue` поле отвергается — 400 `VALIDATION_ERROR`). По `id` — обновление → 200, иначе создание → 201. Валидация: `bound`/`queue` с несуществующей сессией → 400, непустой `agentTemplate` без enabled-агента → 400 `VALIDATION_ERROR` |
| DELETE | `/api/v2/events/routes/:id` | оба | LEAD/ADMIN | Удалить правило → 204; нет записи → 404 `NOT_FOUND` |
| GET | `/api/v2/events/journal` | оба | auth | Последние записи журнала решений `{entries}`; `?limit=` (default 50, cap 500) |

`identity` — `{principalId?, chatKey?, threadKey?, roles?}`. `dedupKey`/`ts` опциональны:
`EventIngress` нормализует событие (id `evt_<uuid>`, дефолтный dedup-ключ по
source/type/ключу/payload). RBAC managed: приём — API-ключ привязки либо `requireAuth` +
rate limit (120/мин); мутации привязок/правил/ключей — `requirePermission('ADMIN','LEAD')`,
чтение ключей привязки — LEAD/ADMIN, остальное чтение — `requireAuth`; в core — единый `requireAuth`.
**Scope service-key (ADR-052):** `POST /` — `events:ingest`; `GET /` (SSE) и `GET /journal` —
`events:watch`; список/мутации привязок — `bindings:read`/`bindings:write`; ключи привязок —
`keys:read`/`keys:write`; правила — `routes:read`/`routes:write`. Запись правил
маршрутизации (`POST`/`DELETE /routes`) доступна service-key с `routes:write`
**или** `automation:install` (зонтичный scope установщика пакетов расширений —
достаточно **любого** из двух; в managed scope-гейт действует **сверх**
ролевого гейта — ключу дополнительно нужна роль `LEAD`/`ADMIN`). Если у ключа задан
`allowedProjects`, проектная проекция применяется к правилам/привязкам с проектным измерением
(иначе `403 PROJECT_FORBIDDEN`). Привязки/ключи приёма по binding-key (`synth_evt_…`) — отдельная
модель (не service-key).
Per-key rate limit (`KeyRateLimiter`, окно 60 c) — лимит ключа `rateLimitPerMinute`, иначе
глобальный `events.keyRateLimitPerMinute` (0 — без лимита) → 429 `RATE_LIMITED`; мастер-выключатель
`events.enabled: false` → 503 `UNAVAILABLE`. Runtime-настройки — `GET/PUT/DELETE /api/v2/settings/events` (§5.21).
API-ключи привязок (`EventBindingApiKey`, `{dataDir}/events/api-keys.json`, ADR-089/ADR-052):
несколько ключей на привязку, секрет хранится только как sha256-хеш, наружу отдаётся один раз
при создании; обязательная уникальная (глобально по инстансу) `label`, `description?`,
`expiresAt?`/`revokedAt?` (срок/мягкий отзыв), `rateLimitPerMinute?` (лимит/мин, иначе глобальный
дефолт `events.keyRateLimitPerMinute`, `0` — без лимита). Ключи — инстанс-локальные секреты,
не переносятся publish/fork (ADR-042/PROP-081).
Правила маршрутизации (`EventRouteRule`, `{dataDir}/events/routes.json`) применяет `ProjectRuleProvider`
после явного `EventBinding` и cron-правила; фоллбек Router без маршрута задаёт `events.autoBind`
(при `true` и наличии `identity.chatKey|threadKey` — закрепить событие за новой сессией,
решение `{kind:'bind'}`, сигнал `auto-bind`), иначе `events.defaultMode`
(`bound` — `drop no_route`, `ephemeral` — временная сессия). При `events.decisionRouting` после
декларативных правил срабатывает `DecisionRuleProvider` (ADR-084): успешное решение несёт
`confidence` и `signals` (`decision-rules`, `agent:<id>`, `model:<p/m>`, `latency:<ms>ms`) — они
попадают в `decision` ответа и запись журнала `GET /api/v2/events/journal`.
**Ссылка на шаг пайплайна (`pipeline`).** В цели правила (`ephemeral`/`bind`) допустимо
необязательное поле `pipeline?: { id, step }` — «ссылка на шаг пайплайна: эта сессия —
шаг `step` пайплайна `id`». Ссылка **семантическая**, а не диагностическая: на ней
строится учёт экземпляров пайплайна и гейты (напр. правило по событию
`draft_approved` — гейт «после approve»). Она прокидывается в решение Router'а
(`decision.pipeline`) и в журнал решений. В целях `bound`/`queue` сессия
фиксирована, поэтому поле там **отвергается** (400 `VALIDATION_ERROR`), а не
игнорируется.
**Вложения события (`attachments[]`).** Аддитивное поле тела (`eventIngestSchema`, ADR-115 × ADR-089):
событие несёт **ссылки** на объекты blob-хранилища, байты через него не идут. Отправитель сначала
загружает файл (staging `POST /api/v2/attachments` или загрузка в сессию, §5.6.1) и передаёт
в событии путь объекта вместе с метаданными. Метаданные дублируются намеренно: получатель сверяет
их со sidecar объекта, поэтому подмена ссылки на чужой или изменённый объект отклоняется на приёме.

```json
{
  "source": "telegram",
  "type": "message",
  "dedupKey": "tg:chat:-1001234567890:msg:4711",
  "payload": { "text": "что на фото?" },
  "identity": { "principalId": "tg:777", "chatKey": "chat:telegram:-1001234567890" },
  "attachments": [
    {
      "blobPath": "attachments/4f/4f0c9b1d2e3a5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4",
      "sha256": "4f0c9b1d2e3a5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4",
      "mime": "image/png",
      "size": 184320,
      "name": "photo.png"
    }
  ]
}
```

| Поле ссылки | Требование |
|---|---|
| `blobPath` | только контур вложений: `attachments/<sha2>/<sha256>`, ≤ 512 символов, без сегментов `..`; объект другого контура (`packs/`, `processes/`, логи, содержимое скиллов) сослать нельзя |
| `sha256` | ровно 64 hex-символа — адрес объекта (content-addressed) |
| `mime` | непустой MIME по содержимому (≤ 255), **совпадает** со sidecar объекта |
| `size` | целое положительное, байты; **совпадает** со sidecar |
| `name` | необязательное, 1–200 символов; в `blobPath` не входит (санитайз — как у загрузки) |

**Обязательный `dedupKey`.** Непустой `attachments[]` требует **явного** `dedupKey` (иначе
`400 VALIDATION_ERROR`; проверяют и схема запроса, и ingress). Причина: ключ идемпотентности
по умолчанию строится из `source`/`type`/`chatKey|threadKey`/`payload` (JSON) и для вложений
нестабилен — одно и то же сообщение, доставленное дважды с разным представлением вложений,
получило бы разные ключи и обработалось дважды; dedup-ключ не должен зависеть от содержимого
вложений. Пустой массив эквивалентен отсутствию поля (ключ не требуется).

**Проверка ссылок и лимиты.** Вложения проверяются **до** Router'а, дедупа и журнала: отклонённое
событие не «занимает» dedup-ключ и не попадает в журнал решений. Все отказы — `400 VALIDATION_ERROR`,
причина — в `error.message` с индексом элемента.

| Что проверяется | Источник лимита / правило | Нарушение |
|---|---|---|
| `dedupKey` при непустых вложениях | схема запроса + ingress | `400 VALIDATION_ERROR` |
| количество ссылок | `attachments.maxFilesPerMessage` (по умолчанию 10); схема запроса допускает не более 10 элементов — действует меньший предел | `400 VALIDATION_ERROR` |
| `blobPath` внутри `attachments/`, без `..` | контур вложений (ADR-115) | `400 VALIDATION_ERROR` |
| объект существует | `AttachmentService.resolve` | `400 VALIDATION_ERROR` |
| `sha256`/`mime`/`size` совпадают со sidecar | там же | `400 VALIDATION_ERROR` |
| размер файла | `attachments.maxBytesPerFile` | `400 VALIDATION_ERROR` |
| контур вложений подключён в сборке | fail-closed: без сервиса вложений событие с вложениями отклоняется — иначе можно было бы подставить ссылку на несуществующий или чужой объект | `400 VALIDATION_ERROR` |

**Доставка.** Сообщение собирает `eventToMessage`: первая часть — текст, далее по одной медиа-части
на ссылку в порядке `attachments[]`; тип части выводится из `mime` (`image/*` → `image`,
`audio/*` → `audio`, `video/*` → `video`, иначе `file`). Байты в сообщение не копируются — части
ссылаются на тот же объект blob-хранилища. В производном `content` каждая медиа-часть даёт
плейсхолдер (`[image: photo.png]`, без имени — `[image]`, для прочих типов — `[file: …]` и т. д.),
который дописывается с новой строки, если его ещё нет в тексте, — поэтому факт вложения не теряется
в экспорте, поиске и маппинге `messages.content`; в `metadata`
попадает `attachments_count` (для аудита и UI). Дубли в `attachments[]` не схлопываются — каждый
элемент становится отдельной частью (дедуп самих байтов делает blob-контур: адрес content-addressed).

**Ссылки `blob_refs` и GC.** После успешной постановки сообщения в очередь регистрируются ссылки
`blob_refs` (`ownerKind: 'message'`, `ownerId` — id сообщения). Шаг обязателен по смыслу: объект
без ссылок удаляет фоновый pruner по `attachments.gcDays` (30 дней по умолчанию), хотя сообщение
на него ссылается. Учёт — best-effort: ошибка записи ссылки не отменяет доставку (пишется в лог).
Staging-объект, который так и не попал в сообщение, живёт до `gcDays` и затем удаляется по общему
критерию GC (нет ссылок **и** возраст больше срока).

**Рекомендуемый порядок для шлюзов.** 1) `POST /api/v2/attachments` (§5.6.1) — получить из ответа
`blobPath`/`sha256`/`mime`/`size`; 2) `POST /api/v2/events` с `attachments[]` и явным `dedupKey`.
Обратный порядок (событие со ссылкой на ещё не загруженный объект) даёт `400 VALIDATION_ERROR`,
поэтому «загрузить → отправить событие» — единственный надёжный путь; один объект можно
переиспользовать в нескольких событиях.

**Чего вложения не меняют.** Права и идентичность: те же правила, что у события без вложений
(база — роли профиля отправителя, `identity.roles` только сужают, несопознанный отправитель прав
не получает) — вложения не дают событию дополнительных прав и не влияют на маршрутизацию.
Медиа не обезличивается и не очищается на приёме: байты лежат в blob как есть, срез метаданных
(EXIF/IPTC/XMP) выполняется только на границе отправки провайдеру (ADR-115). Тип файла не
«угадывается» по заявлению клиента: `mime` обязан совпадать со sidecar, а допустимые типы
ограничивает загрузка (`attachments.allowedMimePrefixes`, SVG запрещён).

Цепочка обработки и журнал — `docs/ARCHITECTURE.md` («Внешние события и хуки»), ADR-089.

> `POST /api/v2/sessions` теперь идёт через единый funnel `RequestSessionService`
> (`engine/events/request-session.ts`, ADR-089): эмит `session_requested` + создание
> сессии. Внешний контракт эндпоинта не изменился.

### 5.27 Schedules — `/api/v2/schedules` (оба, ADR-051 срез / ADR-089)

CRUD расписаний планировщика (единая фабрика `createSchedulerRoutes` для core и
backend). Срабатывание не создаёт сессию
само: сервис публикует нормализованное событие `source: 'cron'`,
`type: 'schedule_fired'` через `EventIngress`, а маршрутизацию выполняет
`SchedulerRuleProvider` (`RouteRuleProvider`). Исключение — цель `mode:'pipeline'`:
шедулер запускает прогон пайплайна **напрямую** (событие в Router не публикуется и
сессия не создаётся), см. ниже.

**RBAC managed (backend) — по проекту расписания** (ADR-089 §5.5/§5.8,
PROP-141, этап 5): чтение (`GET`, `GET /:id/jobs`) — право чтения проекта
(владелец/участник/`LEAD`/`ADMIN`); мутации (`POST`/`PUT`/`DELETE`/
`POST /:id/run`) — право изменения содержимого (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`;
`VIEWER` читает, но не мутирует — инвариант 21). Прежний `requireAdmin` на все
мутации **снят** (решение владельца 2026-11-17). Проверка — **на границе**
(`authorizeProject` → `canReadProject`/`canEditProjectContent`, ADR-089 §5.8);
проект расписания обязателен (PROP-141) и выводится из цели. Список `GET`
ограничен видимыми проектами и **собственными** расписаниями
(`listVisibleProjectIds`); чужое расписание в списке не видно, а по id — 403
(`FORBIDDEN`). В core (standalone) — единый `requireAuth` на все методы (доступ
к проекту не разграничивается). `run` дополнительно под rate limit 10/60 c
(`runMiddleware`). **Scope service-key (ADR-052):** `schedules:read` (чтение и `GET /:id/jobs`),
`schedules:write` (`POST`/`PUT`/`DELETE`/`POST /:id/run`); запись расписаний доступна
service-key с `schedules:write` **или** `automation:install` (зонтичный scope
установщика пакетов расширений — достаточно **любого** из двух: расписание,
порождаемое пакетом, пишется его установщиком; в managed scope-гейт действует
**сверх** ролевого гейта — ключу дополнительно нужна роль `ADMIN`); проектная проекция — по цели
расписания (`bound`/`queue` → проект сессии, `ephemeral` → `project`,
`pipeline` → `projectId`).

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/schedules` | оба | по проекту расписания (read) | Список расписаний `{schedules}`; фильтры: `sessionId` (цель `bound`/`queue`), `projectId`, `enabled` (`true`/`false`/`1`/`0`), `status` (`ok`/`error`/`skipped` — статус последнего запуска); невалидное значение → 400 `VALIDATION_ERROR` |
| POST | `/api/v2/schedules` | оба | по проекту цели (write) | Создание (`scheduleInputSchema`): `{name, enabled?, cron?, every?, target, prompt?, payload?, ownerId?}`; ровно одно из `cron`/`every`; невалидно → 400 `VALIDATION_ERROR`; → 201 `{schedule}` |
| PUT | `/api/v2/schedules/:id` | оба | по проекту расписания (write) | Обновление (полное тело как POST) → 200 `{schedule}`; нет записи → 404 `NOT_FOUND`; перенос в другой проект — право нужно и на него |
| DELETE | `/api/v2/schedules/:id` | оба | по проекту расписания (write) | Удаление → 204; нет записи → 404 |
| POST | `/api/v2/schedules/:id/run` | оба | по проекту расписания (write) | Принудительный запуск (force, ingest события с уникальным dedup-ключом; managed — rate limit 10/60 c) → 200 `{schedule}`; нет записи → 404 |
| GET | `/api/v2/schedules/:id/jobs` | оба | по проекту расписания (read) | История срабатываний `{jobs}` (`ScheduleJob[]`, ADR-051); `?limit=` (дефолт 20, max 200); нет расписания → 404; без `JobStore` → `{jobs:[]}` |

`ScheduleJob` (`types/schedules.ts`): `trigger` (`cron`/`manual`/`catchup`),
`status` (`ok`/`error`/`skipped`), `startedAt`/`finishedAt`/`durationMs`, `target`,
`decision`/`reason` (маршрутизация: `drop no_route`, `busy`, `missed`; для цели
`pipeline` — `decision:'pipeline'`, `reason:'pipeline_unavailable'` при отсутствии
раннера прогонов), `sessionId`, `pipelineId`/`runId`, `error`.

`target` — дискриминированный союз: `{mode:'bound', sessionId}` |
`{mode:'ephemeral', agentTemplate?, project?, ttl?}` | `{mode:'queue', sessionId}` |
`{mode:'pipeline', projectId, pipelineId, version?, payload?}`. Для `pipeline`:
`payload` — статический вход прогона (`trigger.payload.*`), `version` по умолчанию —
последняя опубликованная; прогон идёт в фоне, `runId` — в Job-истории.
`cron` — 5 полей (UTC), `every` — `30s | 15m | 1h | 24h`. `nextRunAt` вычисляется
сервисом; `catchUp` (`skip`/`once`, дефолт `scheduler.catchUp`) управляет поведением
при пропущенном на старте срабатывании, Job-история — `GET /:id/jobs`.

### 5.28 Service keys — `/api/v2/service-keys` (оба, ADR-052 этап I)

Реестр **service-key** — независимых от binding-key (ADR-089) scoped-ключей инстанса
для внешних сервисов (мессенджер-шлюзы и т.п.). Единая фабрика `createServiceKeyRoutes`
для core и backend; store — `{dataDir}/service-keys.json` (ADR-005, атомарная запись).
Секрет `synth_svc_<base64url>` отдаётся **единственный раз** при создании; at-rest — только
sha256-хеш, в списке — `prefix`. RBAC: managed (backend) — только `ADMIN`; core (standalone) —
единый `requireAuth`.

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/service-keys` | оба | ADMIN / auth | Список `{keys}` — метаданные без секрета и хеша |
| GET | `/api/v2/service-keys/scopes` | оба | ADMIN / auth | Каталог для форм: `{scopes, families, roles}` — точечные scopes (`SERVICE_SCOPES`), wildcard-семейства (`SERVICE_SCOPE_FAMILIES`) и роли (`GlobalRole`); тот же guard, что у `GET /`. Клиенты строят опции из ответа (не компилируют каталог в бандл); тот же guard, порядок объявления — до `/:id` |
| POST | `/api/v2/service-keys` | оба | ADMIN / auth | Создать (`serviceApiKeyCreateSchema`): `{label, description?, roles?, scopes, allowedProjects?, rateLimitPerMinute?, expiresAt?}` → 201 `ServiceApiKeyCreated` = метаданные + `key` (plaintext `synth_svc_<base64url>`, показывается **один раз**); дубль метки → 409 `CONFLICT`; невалидное тело/скоуп/роль → 400 `VALIDATION_ERROR` |
| GET | `/api/v2/service-keys/:id` | оба | ADMIN / auth | Метаданные ключа (`ServiceApiKey`); нет ключа → 404 `NOT_FOUND` |
| PATCH | `/api/v2/service-keys/:id` | оба | ADMIN / auth | Обновить (`serviceApiKeyUpdateSchema`): `{label?, description?, roles?, scopes?, allowedProjects?, rateLimitPerMinute?, expiresAt?}`; `null` — сброс поля, `undefined` — не трогать; смена метки проверяется на уникальность → 200; дубль → 409 `CONFLICT` |
| DELETE | `/api/v2/service-keys/:id` | оба | ADMIN / auth | Удалить ключ → 204; нет записи → 404 `NOT_FOUND` |
| POST | `/api/v2/service-keys/:id/revoke` | оба | ADMIN / auth | Мягкий отзыв (проставляет `revokedAt`, идемпотентно) → 200 метаданные; после — ключ не аутентифицирует; нет ключа → 404 `NOT_FOUND` |

**Поля ключа** (`ServiceApiKey`, `@itphx/synth-shared`): `id` (`svk_<uuid>`),
`label` (обязательна; уникальна глобально по инстансу, регистронезависимо),
`description?`, `roles: GlobalRole[]` (роли синтетического пользователя; пусто — дефолт `USER`),
`scopes: string[]` (каталог + wildcard-семейства, см. §1), `allowedProjects?: string[]`
(проектная проекция), `rateLimitPerMinute?` (лимит запросов/мин ключа; 0/не задано — без лимита;
в managed enforced глобальным middleware `KeyRateLimiter` → 429 `RATE_LIMITED`),
`expiresAt?`/`revokedAt?` (срок/мягкий отзыв), `createdBy`/`createdAt`/`lastUsedAt?`, `prefix`.
Ключи — **инстанс-локальные** секреты (не переносятся publish/fork, ADR-042/PROP-081).

**Аутентификация.** `Authorization: Bearer synth_svc_…` → синтетический пользователь
`{ id: 'service:<keyId>', roles: key.roles }`; контекст `{ scopes, allowedProjects?, rateLimitPerMinute? }`
кладётся в `serviceKey`. Неверный/неизвестный/отозванный/истёкший секрет → `401 UNAUTHORIZED`.
Роли ключа совместимы с `requirePermission`, `scopes` — точечный гейт поверх (`403 SCOPE_REQUIRED`);
при непустом `allowedProjects` проектная проекция проверяется в sessions/events-bindings/schedules
(`403 PROJECT_FORBIDDEN`). Управление ключами (CRUD) — только `ADMIN` в managed (целевой
пользовательский путь — раздел UI «Сервисные ключи»).

**Пример.**

```bash
# Создать ключ (ADMIN). Секрет придёт один раз в поле "key" (synth_svc_…).
curl -X POST http://localhost:5000/api/v2/service-keys \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"label":"telegram-gw","roles":["USER"],"scopes":["events:ingest","sessions:create"],"allowedProjects":["proj_1"]}'

# Использовать ключ как машинный доступ (scope events:ingest).
curl -X POST http://localhost:5000/api/v2/events \
  -H 'Authorization: Bearer synth_svc_<...>' -H 'Content-Type: application/json' \
  -d '{"source":"telegram","type":"message","payload":{"text":"ping"}}'
```

### 5.29 Webhooks — `/api/v2/webhooks` (оба, ADR-052 этап II)

Подписки на **исходящие** события (обратный контур к приёму событий ADR-089):
`WebhookService` подписывается на все события шины (`EventBus.subscribeAll`), фильтрует их
паттернами подписки и шлёт HTTP-POST на `url`. Единая фабрика `createWebhookRoutes` для core и
backend; store — `{dataDir}/webhooks/subscriptions.json`, журнал доставок —
`{dataDir}/webhooks/deliveries.jsonl` (ADR-005). Signing-секрет `whsec_<base64url>` **шифруется
at-rest** (AES-256-GCM мастер-ключом; HMAC требует исходный секрет) и отдаётся **единственный
раз** при создании/ротации; в списке — `secretPrefix`. Мастер-выключатель `webhooks.enabled`
(по умолчанию `false`) → мутации и `test` отвечают 503 `UNAVAILABLE` (чтение доступно). RBAC:
managed (backend) — только `ADMIN`, core (standalone) — единый `requireAuth`.

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/webhooks` | оба | ADMIN / auth | Список подписок `{subscriptions}` (метаданные без секрета) |
| POST | `/api/v2/webhooks` | оба | ADMIN / auth | Создать (`webhookSubscriptionCreateSchema`): `{label, description?, url, events?, enabled?}` → 201 `WebhookSubscriptionCreated` = метаданные + `secret` (plaintext `whsec_<base64url>`, показывается **один раз**); невалидное тело/URL → 400 `VALIDATION_ERROR`; URL вне политики `egress.webhooks` → 400; дубль метки → 409 `CONFLICT`; мастер выключен → 503 `UNAVAILABLE` |
| GET | `/api/v2/webhooks/:id` | оба | ADMIN / auth | Метаданные подписки; нет подписки → 404 `NOT_FOUND` |
| PATCH | `/api/v2/webhooks/:id` | оба | ADMIN / auth | Обновить (`webhookSubscriptionUpdateSchema`): `{label?, description?, url?, events?, enabled?}`; `null` для `description` — сброс, `undefined` — не трогать; смена метки проверяется на уникальность → 200; нет подписки → 404; дубль → 409; URL вне политики `egress.webhooks` → 400 |
| DELETE | `/api/v2/webhooks/:id` | оба | ADMIN / auth | Удалить подписку → 204; нет записи → 404 |
| POST | `/api/v2/webhooks/:id/regenerate` | оба | ADMIN / auth | Ротация signing-секрета → 200 `WebhookSubscriptionCreated` (+ `secret` единожды); нет подписки → 404 |
| POST | `/api/v2/webhooks/:id/revoke` | оба | ADMIN / auth | Мягкое отключение (`enabled=false`, `disabledAt`; идемпотентно) → 200 метаданные; нет записи → 404 |
| POST | `/api/v2/webhooks/:id/test` | оба | ADMIN / auth | Тестовая доставка синтетического события `webhook.test` (в обход фильтра и дедупа) → 200 `WebhookDelivery`; нет подписки/движка → 404; мастер выключен → 503 |
| GET | `/api/v2/webhooks/:id/deliveries` | оба | ADMIN / auth | Журнал доставок подписки `{deliveries}` (`WebhookDelivery[]`); `?limit=` (default 50, cap 500); нет подписки → 404 |

**Поля подписки** (`WebhookSubscription`): `id` (`whk_<uuid>`), `label` (обязательна; уникальна
глобально по инстансу, регистронезависимо), `description?`, `url` (только http(s); по умолчанию —
`https` + адресная политика `egress.webhooks` (ADR-099): `deny` приватных/loopback-адресов по `list`,
разрешение — через `exceptions`; `mode:"off"` — только dev, снимает и требование `https`), `events: string[]` (паттерны: точный тип
(`step.finished`, `turn.finished`, `session.*` …) либо префикс `prefix.*`; пусто — `DEFAULT_WEBHOOK_EVENT_PATTERNS`), `enabled`,
`secretPrefix`, `createdBy`/`createdAt`, `lastDeliveryAt?`/`lastStatus?`, `disabledAt?`.
**Доставка:** POST `{id, type, createdAt, data}` с заголовками `X-Synth-Event`/`X-Synth-Delivery`/
`X-Synth-Signature`; HMAC-SHA256 (`t=<unix>,v1=<hex>`, окно timestamp 300 c); retry/backoff
(экспоненциальный с джиттером, `webhooks.maxAttempts`), таймаут запроса (`webhooks.timeoutMs`),
дедуп по (подписка + событие), журнал + retention (`webhooks.deliveryRetentionDays`). Неуспех —
запись `status:'failed'` в журнале. Доставка идёт через общий egress-слой: при включённом прокси запрос
уходит через него (`via` в журнале egress), при `noProxy` — напрямую с полной адресной проверкой. Конфиг — `docs/CONFIGURATION.md` (секция `webhooks`); устройство —
`docs/ARCHITECTURE.md` («Внешние события и хуки»).

**Пример.**

```bash
# Создать подписку (ADMIN). Секрет придёт один раз в поле "secret" (whsec_…).
curl -X POST http://localhost:5000/api/v2/webhooks \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"label":"ci-listener","url":"https://ci.example.com/synth","events":["session.*","step.finished"]}'

# Провести тестовую доставку и посмотреть журнал.
curl -X POST http://localhost:5000/api/v2/webhooks/whk_<...>/test \
  -H 'Authorization: Bearer admin-key-123'
curl http://localhost:5000/api/v2/webhooks/whk_<...>/deliveries \
  -H 'Authorization: Bearer admin-key-123'
```

**Проверка подписи (получатель).** Тело берётся **сырым** (до парсинга JSON); из заголовка
`X-Synth-Signature` извлекаются `t` и `v1`, проверяется окно `|now - t| <= 300` и
`HMAC-SHA256(secret, "<t>.<rawBody>")` (constant-time). Пример на Node.js:

```js
const { createHmac, timingSafeEqual } = require('node:crypto');

function verify(rawBody, header, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=').map((s) => s.trim())));
  const t = Number.parseInt(parts.t, 10);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### 5.30 Публичный OpenAPI и SDK — `@itphx/synth-sdk` (ADR-052, этап III)

Публичный HTTP-контракт (интеграционное ядро: `events`/`sessions`/`schedules`/`timers`/`llm`;
37 операций — events 13, sessions 8, system 1, schedules 6, timers 8, llm 1) описан декларативной **public-OpenAPI 3.1**-спекой и отдаётся ручкой `GET /api/v2/openapi.json`
(§5.4). Потреблять его удобнее через публикуемый пакет **`@itphx/synth-sdk`** — типизированный
клиент над этой спекой (тонкий пакет, зависимость только от `@itphx/synth-shared`; ESM,
браузер-совместимый).

```bash
npm install @itphx/synth-sdk
```

```ts
import { createSynthClient, SynthApiError } from '@itphx/synth-sdk';

const synth = createSynthClient({
  baseUrl: 'http://localhost:5000', // без /api/v2
  serviceKey: 'synth_svc_…',        // либо apiKey / token
});

try {
  // events / sessions / schedules / llm
  const { sessionId } = await synth.events.ingest({ source: 'tg', type: 'message' });
  const session = await synth.sessions.get(sessionId!);
  const jobs = await synth.schedules.jobs('<schedule-id>');
  const completion = await synth.llm.chatCompletions({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'привет' }],
  });
} catch (err) {
  if (err instanceof SynthApiError) console.error(err.status, err.code, err.message);
  throw err;
}
```

- **Auth:** заголовок `Authorization: Bearer <cred>` с приоритетом **serviceKey → apiKey → token**;
  базовый путь по умолчанию `/api/v2` (переопределяется `apiPath`).
- **Namespaces:** `events` (ingest/journal/bindings/keys/routes), `sessions` (CRUD + prompt/messages/status
  + **ToDo**: `sessionTodos`/`createSessionTodo`/`updateSessionTodo`/`deleteSessionTodo`/`reorderSessionTodos`/`clearSessionTodos`),
  `schedules` (CRUD + run/jobs), `projects` (list/get + **план**: `projectPlan`/`createPlanItem`/`updatePlanItem`/
  `movePlanItem`/`deletePlanItem`/`createPlanColumn`/`updatePlanColumn`/`deletePlanColumn`/`reorderPlanColumns`;
  **журнал**: `projectLog`/`createProjectLogEntry`/`updateProjectLogEntry`/`deleteProjectLogEntry`;
  **инварианты**: `projectInvariants`/`putProjectInvariants`), `pipelines`, `models`, `fs`, `git`, `llm`
  (`chatCompletions`).
- **Таймеры в спеке, но не в SDK.** Операции `/api/v2/timers*` описаны в public-OpenAPI
  (8 операций, §5.45), однако namespace `timers` в `@itphx/synth-sdk` **ещё нет** —
  по решению владельца (PROP-141) SDK для таймеров вынесен за пределы итерации;
  до тех пор контур используется напрямую по HTTP (scopes `timers:read`/`timers:write`).
- **PROP-054 в SDK.** Журнал проекта **вынесен из детали**: `projects.get()` возвращает DTO **без**
  поля `log` (план в детали остаётся), записи журнала читаются постранично — `projects.projectLog(id, {limit, offset})`
  → `ProjectLogPage` (`{entries, total, offset, limit, next_offset}`; `limit` по умолчанию 50, максимум 200).
  Журнал и инварианты сериализуются в **snake_case** (`created_at`/`session_id`/`updated_at`/`updated_by`),
  план приходит **доменной формой** (camelCase: `updatedAt`/`columnId`) — это разные формы, не опечатка.
  Конфликт версии плана — `409 PLAN_VERSION_CONFLICT`; актуальный план лежит в теле ошибки
  (`SynthApiError.body.plan`), отдельного DTO для ошибки нет.
- **Ошибки:** `SynthApiError` (`{status, code, message, body?}`); единый формат `{error:{code,message}}`,
  сетевые сбои → `status: 0` / `NETWORK_ERROR`. Инъекция `fetch` — для тестов/нестандартных рантаймов.

> Спека — источник контракта, SDK её не дублирует логикой; детали и статус — ADR-052.

### 5.31 Обслуживание инстанса — `/api/v2/maintenance` (оба, ADR-091/ADR-092)

Admin-API обслуживания инстанса: health (`synth doctor`), версия схемы данных и миграции,
бэкапы и восстановление. Единая фабрика `createMaintenanceRoutes` для core и backend;
сервисный слой — `packages/core/src/maintenance/service.ts`. RBAC: managed (backend) —
только `ADMIN` на чтение и мутации; core (standalone) — единый `requireAuth`. Архивы
ищутся строго в `{dataDir}/backups/` (включая `backups/uploads/`); имя — только basename
`*.tar.gz`, абсолютные пути от клиента не принимаются. Архив с `withSecrets` — **сам
секрет**.

**Ключевая семантика — восстановление офлайн.** `POST /restore` **не выполняет**
восстановление: он лишь планирует его (запрос `{dataDir}/maintenance/restore-request.json`,
атомарно) и отвечает `{pending, appliesOnNextStart: true}`. Применение — при следующем
старте инстанса (`applyPendingRestore`, до миграций). Под живым процессом каталог данных
не вычищается. Деструктивные операции (применение миграций, планирование восстановления)
требуют `{confirm: true}`.

| Метод | Путь | Сборка | RBAC (managed / core) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/maintenance/status` | оба | ADMIN / auth | Сводный статус: `{version, dataDir, schema:{current, expected, applied, pending}, backups, pendingRestore, doctor:{ok, fail, warn}}` |
| GET | `/api/v2/maintenance/doctor` | оба | ADMIN / auth | Полный прогон `synth doctor`: `{ok, checks:[{id, title, status, detail?, hint?}], dataDir, version}` (`ok: false` при любом `fail`) |
| GET | `/api/v2/maintenance/migrations` | оба | ADMIN / auth | Состояние схемы данных: `{current, expected, applied, pending:[{id, toVersion, description}]}` |
| POST | `/api/v2/maintenance/migrations/apply` | оба | ADMIN / auth | Применить pending-миграции; тело `{confirm: true}` обязательно (иначе 400 `VALIDATION_ERROR`); перед записью обязательна страховочная копия (fail-closed), применение под локом → 200 `{applied, safetyCopyPath?}`; данные новее пакета → 409 `CONFLICT` (код `SCHEMA_TOO_NEW`) |
| GET | `/api/v2/maintenance/backups` | оба | ADMIN / auth | Список архивов `{backups}` (`MaintenanceBackupInfo[]`, свежие сверху) |
| POST | `/api/v2/maintenance/backups` | оба | ADMIN / auth | Снять архив: `{withSecrets?, withWorkspace?, live?}` (по умолчанию все `false`; `live` — нетранзакционный срез с работающего сервиса) → 200 `MaintenanceBackupInfo`; архив пишется в `{dataDir}/backups/` (исключён из самих архивов) |
| GET | `/api/v2/maintenance/backups/:name/download` | оба | ADMIN / auth | Скачать архив (стриминг): `Content-Type: application/gzip`, `Content-Disposition: attachment`, `Content-Length`; небезопасное имя → 400; нет файла → 404 |
| DELETE | `/api/v2/maintenance/backups/:name` | оба | ADMIN / auth | Удалить архив → 204; небезопасное имя → 400; нет файла → 404 |
| POST | `/api/v2/maintenance/tool-pairs/repair` | оба | ADMIN / auth | Чистка «серединных» разрывов tool-пар в историях (ADR-155 п. 9): `{dry_run?, limit?, session_ids?}`; **`dry_run` по умолчанию `true`** (только отчёт), запись — только явным `dry_run: false`; `limit` — целое 1..500 (иначе 400); `session_ids` — приоритетнее обхода по источнику истории; → 200 `ToolPairRepairReport` + `applied: boolean` (`true` — изменения записаны); нет менеджера сессий/источника → 503 `SERVICE_UNAVAILABLE`; аудит `tool_pairs.repaired` — только при фактической записи |
| POST | `/api/v2/maintenance/restore/validate` | оба | ADMIN / auth | Проверить архив восстановления: JSON `{archive}` (имя из `backups/`) **или** multipart `file` (загрузка в `backups/uploads/`); → 200 `{ok, problem?, manifest?}` (+ `staged` для загрузки); превышение лимита загрузки → 413 `PAYLOAD_TOO_LARGE`; невалидное тело/имя → 400; нет архива → 404 |
| GET | `/api/v2/maintenance/restore` | оба | ADMIN / auth | Отложенный запрос на восстановление `{pending}` (`PendingRestoreRequest \| null`) |
| POST | `/api/v2/maintenance/restore` | оба | ADMIN / auth | Спланировать восстановление: `{archive, confirm: true, safetyCopy?}` (`confirm` обязателен; `safetyCopy` по умолчанию `true`) → 201 `{pending, appliesOnNextStart: true}`; архив не прошёл проверку → 400 `VALIDATION_ERROR`; нет архива → 404 |
| DELETE | `/api/v2/maintenance/restore` | оба | ADMIN / auth | Отменить отложенный запрос → 200 `{cancelled}` |
| GET | `/api/v2/maintenance/restart` | оба | ADMIN / auth | Статус graceful restart (ADR-092): `{supported, mode:"disabled"\|"process"\|"supervisor", reason?, startedAt, version}`; `supported:false` — рестарт недоступен (UI не показывает кнопку) |
| POST | `/api/v2/maintenance/restart` | оба | ADMIN / auth | Graceful restart инстанса: `{confirm: true}` (иначе 400 `VALIDATION_ERROR`) → **202** `{status:"restarting", restartId, mode, startedAt}`; процесс завершается с кодом **75** (супервизор поднимает заново); повторный вызов до выхода идемпотентен (тот же `restartId`, 202); режим `disabled` → 409 `RESTART_UNSUPPORTED`; аудит `restart.requested` (status `scheduled`, `details:{mode, restartId}`) |
| GET | `/api/v2/maintenance/audit` | оба | ADMIN / auth | Журнал обслуживания: `{entries: MaintenanceAuditEntry[]}` («свежие первыми»); query `limit` (целое 1..500, дефолт 50) и `op` (вид операции); невалидные `limit`/`op` → 400 `VALIDATION_ERROR`; порт не подключён → пустой список (не 500) |
| DELETE | `/api/v2/maintenance/audit` | оба | ADMIN / auth | Очистить журнал; тело `{confirm: true}` обязательно (иначе 400 `VALIDATION_ERROR`) → 200 `{cleared}`; порт не подключён → `{cleared: 0}` |

**Поля `MaintenanceBackupInfo`:** `name` (basename), `path`, `bytes`, `createdAt`,
`schemaVersion` (из манифеста), `instanceVersion`, `withSecrets`, `withWorkspace`, `entries`
(число записей манифеста), `encrypted?` (ADR-091: архив зашифрован), `metadataAvailable?`
(для `.enc`: sidecar-метаданные есть и валидны). **`PendingRestoreRequest`:** `archive` (абсолютный путь только
внутри `{dataDir}/backups/`), `requestedBy?`, `requestedAt`, `safetyCopy`.

**Чистка tool-пар (ADR-155 п. 9).** `POST /tool-pairs/repair` лечит истории, где пары
`assistant(tool_calls)` ↔ `tool` разорваны, **не меняя порядок сообщений и не перенумеровывая
`ord`**: служебная запись внутри открытого батча, осиротевший `tool` и дубликат результата
понижаются до `role: INFO` (`metadata.repair: 'interleaved'|'orphaned'|'duplicate'`), недостающий
результат **хвостового** блока дописывается tombstone'ом в конец (`repair: 'lost'`). `role: INFO` не
уходит в LLM-контекст, поэтому протокол чинится без потери данных. `ToolPairRepairReport`:
`{checked, repaired, skipped, failed, stats:{demotedInterleaved, demotedOrphans, demotedDuplicates,
appendedTombstones, unfixable}, sessions:[{sessionId, changed, dryRun, stats, error?}], truncated}`;
`unfixable` — настоящая реплика человека внутри батча или разрыв не в хвосте (лечится только на
отправке — `repairToolPairing`). Запись — одна мутация истории на сессию, `updatedAt` не двигается;
события — `message.updated`/`message.added`/`session.updated`. Правила и runbook —
[MAINTENANCE.md](./MAINTENANCE.md) §«Проверка и диагностика».

**Зашифрованные архивы (ADR-091).** Архив, снятый CLI-командой `synth backup --encrypt`, — это
контейнер `<archive>.tar.gz.enc` (+ плейнтекст-sidecar `<archive>.tar.gz.enc.meta.json` со сводкой
без путей и хешей). Такие архивы видны в `GET /backups` (`encrypted: true`; при отсутствии или
повреждении sidecar — `metadataAvailable: false`, «метаданные недоступны»), их можно скачать и
удалить по API, но **восстановить через API нельзя**: `POST /restore` по `.enc` отвечает
400 `VALIDATION_ERROR` («расшифровка доступна только через CLI»), а `POST /restore/validate` —
`{ok:false, problem}`. Расшифровка — только в CLI (`synth restore <archive>.enc`, ключ оператора);
опцию `encrypt` `POST /backups` **не поддерживает** — сервер ключом не располагает.

**Аудит-журнал обслуживания (ADR-092).** `MaintenanceAuditEntry` — append-only запись
жизненного цикла: `id` (`ma_<uuid>`), `ts` (ISO-8601), `op` (`backup.created`/`backup.failed`/
`backup.deleted`/`restore.scheduled`/`restore.cancelled`/`restore.applied`/`restore.failed`/`migrate.applied`/
`migrate.failed`/`update.applied`/`rollback.applied`/`update.failed`/`restart.requested`/`uninstall.purge`/
`export.created`/`import.applied`/`tool_pairs.repaired`), `status` (`ok`/`failed`/`scheduled`), `actor?` (инициатор:
`userId` при API/UI, `cli` при командной строке, `startup` при применении на старте), `version?`
(`SYNTH_VERSION`), `details?` (поля зависят от `op`), `error?` (при `status: failed`). Записи
пишутся best-effort из самих операций (`recordMaintenanceAudit`) и отдаются через доменный порт
`MaintenanceAuditRepository` (`{dataDir}/audit/maintenance.jsonl`, ADR-096). RBAC — как у всего
раздела: managed — `ADMIN`, standalone — `requireAuth`.

**Лимит загрузки.** Multipart `POST /restore/validate` ограничен `storage.maxUploadBytes`
(по умолчанию 100 МиБ, `DEFAULT_MAX_UPLOAD_BYTES`); DoS-защита проверяет заявленный
`content-length`, размер `File` и фактически прочитанные байты — превышение → 413
`PAYLOAD_TOO_LARGE`.

**Коды ошибок.** 400 `VALIDATION_ERROR` (невалидное тело/имя архива, отсутствие
`confirm: true`, архив не прошёл проверку), 404 `NOT_FOUND` (нет архива/записи), 413
`PAYLOAD_TOO_LARGE` (превышен лимит загрузки), 409 `CONFLICT` с кодом `SCHEMA_TOO_NEW`
(данные новее версии Synth при применении миграций) или `RESTART_UNSUPPORTED`
(`SYNTH_RESTART_MODE=disabled` — рестарт недоступен), 401/403 (нет кред/недостаточно прав).
Успешный `POST /restart` — **202** (запрос принят; процесс завершится через ~50 мс).

**Пример.**

```bash
# Сводный статус и полный synth doctor (ADMIN).
curl http://localhost:5000/api/v2/maintenance/status -H 'Authorization: Bearer <ADMIN_TOKEN>'
curl http://localhost:5000/api/v2/maintenance/doctor -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Создать архив (без секретов и workspaces) и скачать его.
curl -X POST http://localhost:5000/api/v2/maintenance/backups \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"withSecrets":false,"withWorkspace":false,"live":false}'
curl -OJ http://localhost:5000/api/v2/maintenance/backups/<name>.tar.gz/download \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Проверить архив и запланировать восстановление (применится при следующем старте).
curl -X POST http://localhost:5000/api/v2/maintenance/restore/validate \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"archive":"synth-backup-<instanceVersion>-<stamp>.tar.gz"}'
curl -X POST http://localhost:5000/api/v2/maintenance/restore \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"archive":"synth-backup-<instanceVersion>-<stamp>.tar.gz","confirm":true}'

# Применить миграции схемы (необратимо; перед записью — страховочная копия).
curl -X POST http://localhost:5000/api/v2/maintenance/migrations/apply \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' -d '{"confirm":true}'

# Отменить отложенное восстановление.
curl -X DELETE http://localhost:5000/api/v2/maintenance/restore \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Прочитать журнал обслуживания (последние 5 записей).
curl 'http://localhost:5000/api/v2/maintenance/audit?limit=5' \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Перезапуск инстанса (graceful shutdown, exit 75 → супервизор поднимает процесс).
curl http://localhost:5000/api/v2/maintenance/restart -H 'Authorization: Bearer <ADMIN_TOKEN>'
curl -X POST http://localhost:5000/api/v2/maintenance/restart \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"confirm":true}'
```

**UI.** Раздел «Обслуживание» (Настройки → «Обслуживание», только `ADMIN`) построен на этих
же ручках (`packages/ui/src/components/settings/MaintenanceSettings.tsx`, API-домен
`packages/ui/src/lib/api/maintenance.ts`): статус/`synth doctor`, схема и миграции, бэкапы,
восстановление, **«Перезапуск»** (статус режима, подтверждение, оверлей и опрос `GET /health`
до нового `startedAt`, затем reload). Процедуры и правила безопасности —
[docs/MAINTENANCE.md](./MAINTENANCE.md).

### 5.32 Аналитика и отчётность — `/api/v2/analytics` (оба, ADR-102)

Отчёты по **пред-агрегированным суточным роллапам** (единица — сутки UTC): сервис
читает роллапы через доменный порт `AnalyticsRollupRepository` (ADR-096) и считает
дериваты **на чтении**. Единая фабрика `createAnalyticsRoutes` для core и backend;
RBAC/скоуп и i18n задаются через `opts` (`resolveElevated`/`resolveAuditor`/
`resolveUserId`/`messages`). Поверхность — **только чтение**, мутирующих ручек нет.
Семантика записи, источников и retention — [CONFIGURATION.md](./CONFIGURATION.md)
§«Аналитика и отчётность»; бэкфилл — [MAINTENANCE.md](./MAINTENANCE.md)
§«Аналитика: пересборка роллапов».

| Метод | Путь | Сборка | RBAC (managed / core) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/analytics/summary` | оба | ADMIN/LEAD/AUDITOR / auth | Сводка инстанса за период: `AnalyticsSummary` (`{from, to, usage, activity, decision, costByCurrency?}`). Сквозная — обычному пользователю **403** |
| GET | `/api/v2/analytics/usage` | оба | все (USER — свои строки) / auth | Токены, запросы, сообщения, длительность и стоимость по осям + дериваты; `AnalyticsReport` |
| GET | `/api/v2/analytics/activity` | оба | все (USER — свои строки) / auth | Сессии/сообщения/инструменты/ошибки/ходы; сырые меры (без дериватов) |
| GET | `/api/v2/analytics/decision` | оба | ADMIN/LEAD/AUDITOR / auth | Персистентные метрики decision-слоя (ADR-084); сквозной отчёт без оси `user` — обычному пользователю **403** |
| GET | `/api/v2/analytics/prompt` | оба | все (USER — свои строки) / auth | Производное чтение семейства `usage`: кэш, reasoning, output tps; дефолтная группировка — `model,agent` |
| GET | `/api/v2/analytics/export` | оба | как у отчёта-источника | Выгрузка отчёта `report=usage\|activity\|decision\|prompt` + `format=csv\|json`; `Content-Disposition: attachment` |

**Параметры запроса.** `from`/`to` — границы периода **включительно**, дата
`YYYY-MM-DD` (UTC); по умолчанию `to` — сегодня (UTC), `from` — `to` минус 29 дней
(окно 30 дней включительно). Обе даты валидируются как реальные даты UTC; `from > to`
→ 400. `groupBy` — оси через запятую (`day,user,project,model,agent,provider`);
неизвестная ось → 400, дубликаты сохраняют первое вхождение; пусто/не задано — одна
итоговая строка (`dimensions: {}`), кроме `prompt` (там дефолт `model,agent`).
Фильтры по равенству осей — `userId`, `projectId`, `model`, `agent` (пустые значения
игнорируются; фильтра по `provider` в query нет). `export` дополнительно принимает
`report` и `format` (оба обязательны; неизвестное значение → 400).

**Оси по семействам.** Валидация `groupBy` общая (все шесть осей), но набор реально
записанных осей зависит от семейства; ось, которой в бакете нет, не попадает в
`dimensions` строки (значение пустое):

| Семейство | Оси бакета | Меры |
|---|---|---|
| `usage` | `day`, `user`, `project`, `model`, `agent` (ось `provider` поддерживается записью, в текущей проводке не передаётся) | `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `requests`, `messages`, `duration_ms` |
| `activity` | `day`, `user`, `project` | `sessions_created`, `sessions_archived`, `messages_user`, `messages_assistant`, `messages_tool`, `tool_calls`, `errors`, `aborts`, `turns` |
| `decision` | `day`, `provider`, `model` | `calls`, `handled`, `fallback`, `escalated`, `attempts`, `rejected` |
| `prompt` | `day`, `user`, `project`, `model`, `agent` (проекция `usage`) | те же, что у `usage` |

**Форма ответа.** `AnalyticsReport` — `{report, from, to, groupBy, rows}`; строка
`AnalyticsReportRow` — `{dimensions, measures, costByCurrency?}`. `dimensions` —
значения осей группировки (итоговая строка — `{}`); `measures` — суммы сырых счётчиков
snake_case **плюс дериваты** для `usage`/`prompt`; `costByCurrency` — разбивка
стоимости по валютам (`currency → сумма`), пустая — поле опускается. Порядок строк —
лексикографический по осям группировки. `AnalyticsSummary` агрегирует итоги по
периоду: `usage` (с дериватами), `activity`, `decision`, `costByCurrency?`.

**Дериваты (только `usage`/`prompt`, считаются на чтении, не персистятся).**

| Дериват | Формула | Нулевой знаменатель |
|---|---|---|
| `total_tokens` | `input_tokens + output_tokens` | — |
| `cache_hit_rate` | `cache_read_tokens / input_tokens` | `0` |
| `reasoning_ratio` | `reasoning_tokens / output_tokens` | `0` |
| `output_tps` | `output_tokens / (duration_ms / 1000)` | `0` |

**RBAC (managed).** `ADMIN`/`LEAD` — сквозной обзор без фильтра по себе; `AUDITOR` —
чтение всех отчётов, включая `summary`/`decision`; обычный пользователь — сервер
**принудительно** подставляет его `userId` в ось `user` для `usage`/`activity`/`prompt`
(query-параметр `userId` игнорируется), а `summary`, `decision` и экспорт `decision`
отдают **403 `FORBIDDEN`**. Экспорт приравнен к чтению: отдельного права нет; scope
`analytics:read` для service-key не вводился (ADR-052). В core (standalone) —
`requireAuth`, единственный ключ трактуется как ADMIN (сквозной обзор,
`resolveUserId = 'local'`).

**Запись и retention.** Роллапы пишутся best-effort на существующих швах (сохранение
ответа, жизненный цикл сессии/инструментов через hook-шину, decision-каскад) и **не
влияют на ход**; в деградированном режиме хранилища запись выключена. Данные
агрегированы: текста сообщений, содержимого промптов, ключей и PII в значениях нет.
Срок хранения — `analytics.retentionDays` (default `400`; `<= 0` — без ограничения),
чистка — на старте и каждые 6 часов; файловый backend — `{dataDir}/analytics/rollups.json`,
PostgreSQL — таблица `analytics_rollups` (миграция 003).

**Экспорт.** Имя файла — `analytics-<report>-<from>_<to>.<format>`; CSV —
`text/csv; charset=utf-8`, JSON — `application/json; charset=utf-8`, оба с
`Content-Disposition: attachment; filename="…"`. CSV — RFC 4180 (запятая, `\r\n`,
экранирование кавычками) с BOM UTF-8; колонки: оси группировки → сырые меры семейства
(стабильный список, для `prompt` — список `usage`; прочие встреченные меры — в конце по
алфавиту) → `cost_<валюта>` (по алфавиту) → дериваты (`usage`/`prompt`). При непустой
группировке и непустых данных добавляется итоговая строка `TOTAL`: суммы сырых
счётчиков и стоимостей, дериваты **пересчитываются** из просуммированных счётчиков.
JSON — `AnalyticsReport` как есть (`JSON.stringify(…, null, 2)`). Серверных PDF/XLSX нет
(печать — на клиенте).

**Коды ошибок.** 400 `VALIDATION_ERROR` — некорректная дата (`period`), `from > to`
(`range`), неизвестная ось `groupBy`, отсутствующий/неизвестный `report`/`format`;
401 `UNAUTHORIZED` — нет кред; 403 `FORBIDDEN` — `summary`/`decision` (и экспорт
`decision`) обычному пользователю.

**Пример.**

```bash
# Расход за 30 дней с группировкой по пользователю и модели.
curl 'http://localhost:5000/api/v2/analytics/usage?from=2026-09-19&to=2026-10-18&groupBy=user,model' \
  -H 'Authorization: Bearer <TOKEN>'

# Сводка инстанса (ADMIN/LEAD/AUDITOR) и метрики decision-слоя.
curl 'http://localhost:5000/api/v2/analytics/summary?from=2026-09-19&to=2026-10-18' \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Выгрузка отчёта: CSV с BOM и итоговой строкой TOTAL.
curl -OJ 'http://localhost:5000/api/v2/analytics/export?report=usage&format=csv&groupBy=day' \
  -H 'Authorization: Bearer <TOKEN>'
```

**UI.** Модальное окно «Аналитика и отчёты» (ленивый `AnalyticsModal`, входы — меню
пользователя и кнопка в правой панели): вкладки «Расход и стоимость», «Активность»,
«Decision», «Кэш и эффективность», пресеты `7d`/`30d`/`90d`/`custom`, фильтры
user/project/model/agent, кнопки CSV/JSON и печать браузера. Подробности —
[packages/ui/AGENTS.md](../packages/ui/AGENTS.md) §«Аналитика и отчёты».

---

### 5.33 Пакеты расширений — `/api/v2/packs` (оба, ADR-100)

Реестр **установок пакетов расширения** (манифест `synth.pack`, ADR-086 §5) и установка
пакета **одной операцией**. Единая фабрика `createPacksRoutes` для core и backend;
RBAC/скоуп и i18n задаются через `opts` (`readGuard`/`writeGuard`/`approveGuard`/
`uiGuard`/`uninstallGuard`/`scopeGuard`/`messages`). Хранилище — порт `PackRepository`
(`{dataDir}/packs.json`, PostgreSQL — `pack_installations`).

Порядок установки (идемпотентный upsert по имени пакета): **скиллы** → **MCP-запись реестра**
(`origin: 'instance'`, `enabledByDefault: true`) → **агенты** (роль `{dataDir}/context/roles/<file>`
пишется **до** агента — fail-closed) → **определения пайплайнов** → **правила маршрутизации**,
порождённые из шагов с `waitsFor` (`match = waitsFor`,
`target = {mode: 'ephemeral', agentTemplate, pipeline: {id, step}}`).

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/packs` | оба | ADMIN / auth | Список установок `{packs}`: имя, версия, `kind`, `status` (`active\|pending_approval\|disabled`), `requiresApproval`, `provides` (id'ы агентов/скиллов/MCP/пайплайнов), `installedBy`, `authority` (сводка контента полномочий — если пакет приносит `provides.authority`), `ui` (ADR-165 §1: нормализованный `provides.ui` — `{basePath, singleTab, panels}`; только если `panels.length > 0`), `uiBaseUrl` (ADR-165 §1: адрес стенда UI аддона — если задан), `secretBindings` (ADR-164: привязанные секреты — ссылки), `pendingSecretBindings` (ждут привязки) |
| GET | `/api/v2/packs/:name` | оба | ADMIN / auth | Одна установка (включая сырой манифест и файлы пакета); `authority` — сводка контента полномочий; `ui`/`uiBaseUrl` — как в списке |
| POST | `/api/v2/packs` | оба | ADMIN **или** scope `automation:install` | Установка: тело `{manifest, files, secretValues?, uiBaseUrl?}` (манифест + карта файлов пакета + **write-only** значения секретов `provides.mcp[].auth` — ADR-164, только для объявленных имён; в реестр/лог/ответ значения не попадают + `uiBaseUrl` — ADR-165 §1: адрес стенда UI аддона `http(s)` без завершающего `/`, `null`/`""` снимает поле, отсутствие при переустановке сохраняет прежнее значение; **поле `uiBaseUrl` в теле установки допускается только ADMIN** — scoped-кредит (`automation:install`, не ADMIN) с любым значением поля, включая `null`/`""`, получает **403** `{error: {code: 'FORBIDDEN', message}}` (без поля установка scoped-кредиту доступна как раньше); **непустой `secretValues` — тоже только ADMIN** (`resolveInstallSecretValues`, ADR-164): scoped-кредит `automation:install` без роли ADMIN со значениями секретов получает **403** `FORBIDDEN` (значения создают instance-секрет vault); пустой или отсутствующий `secretValues` — не ошибка; невалидно → 400 `VALIDATION_ERROR` со списком `problems`). Некорректный манифест → 400 `VALIDATION_ERROR` со списком `problems`; нехватка файлов → 400. → **201** `{installed: true, requiresApproval: false, name, version, provides, pendingSecretBindings?}`; пакет с capability-грантами, пайплайнами, расписаниями или **контентом полномочий** (`provides.authority`) → **202** `{installed: false, requiresApproval: true, authority?, …}` (фактическая установка **не** выполняется; `uiBaseUrl` сохраняется в записи `pending_approval` и не теряется при `approve`) |
| PUT | `/api/v2/packs/:name/ui-base-url` | оба | **только ADMIN** (`uiGuard`, по умолчанию = `approveGuard`) | ADR-165 §1: адрес стенда UI аддона. Тело `{uiBaseUrl: string \| null}`: `null` или пустая строка — снять поле; иначе `http(s)`-URL без пробелов/управляющих символов, без userinfo (`user:pass@`), query/hash, длина ≤ 512, нормализуется (завершающий `/` снимается). Невалидно → 400 `VALIDATION_ERROR`; пакет не установлен → 404 `NOT_FOUND`. → 200 — DTO записи (как `GET /:name`: запись + `authority` + `ui` + `uiBaseUrl`); публикует `packs.updated {action: 'update'}` |
| POST | `/api/v2/packs/:name/approve` | оба | **только ADMIN** | Одобрение пакета в статусе `pending_approval` → 200 `{installed: true, authority?, authorityActivation?, pendingSecretBindings?, …}`; тело — необязательное `{secretValues?}` (ADR-164: значения секретов пакета, write-only; **только ADMIN** — `resolveInstallSecretValues`, не-ADMIN вызывающий с непустым `secretValues` получает **403** `FORBIDDEN`); нет записи → 404; статус не `pending_approval` → 409 `CONFLICT` |
| POST | `/api/v2/packs/:name/bind-secret` | оба | **только ADMIN** | ADR-164: привязка секрета vault к MCP-записи пакета: тело `{mcp, secretId? \| secretName?}` (instance-скоуп, секрет обязан быть `state: 'active'`). Запись реестра получает `auth: {kind:'secret', secretId, scope:'instance'}`, включается; привязка — в `secretBindings`, pending снимается. → 200 `{bound: true, name, mcp, secretId, secretName}`; секрет не найден → 404 `SECRET_NOT_FOUND`; `pending`/`revoked`/`expired` → 409 `SECRET_NOT_ACTIVE`; пакет/`mcp` не объявлены → 400/404 |
| DELETE | `/api/v2/packs/:name` | оба | **ADMIN или scope `automation:install`** (ADR-164: пакет может откатить сам себя) | Снятие установки вместе с поставленными артефактами (агент + роль, скилл, MCP-запись, определение пайплайна, порождённые правила) → 204; идемпотентно (нет пакета — тоже 204). Из политики полномочий инстанса убираются **роли и привязки агентов**, принесённые пакетом (идемпотентно). **Пакетные секреты** (`secretBindings[].ownedByPack`) отзываются и удаляются; привязанный администратором «обычный» секрет остаётся |

**Одобрение.** Пакет требует подтверждения администратора, если он выдаёт агенту непустые
`capabilities`, объявляет пайплайны (порождаемые правила маршрутизации), расписания или приносит
**контент полномочий** (`provides.authority` — роли/действия/цели/агенты; ADR-106 Ф5). Ответ
**202** — не ошибка: фактическую установку выполняет `POST /api/v2/packs/:name/approve` (по
сохранённым в реестре манифесту и файлам — обойти проверку целостности манифеста нельзя).

**Секреты MCP-серверов пакета (ADR-164).** В манифесте `provides.mcp[].auth` —
только **ссылка по имени**, значения там нет (инвариант 13):
`{ kind: 'secret', secretName, secretKind?: 'token' | 'basic', header?, prefix? }` (для
`transport: 'http'`). При установке `secretValues[secretName]` (write-only; **только ADMIN** —
непустой `secretValues` от scoped-кредита `automation:install` без роли ADMIN даёт **403**
`FORBIDDEN`, `resolveInstallSecretValues`) → ядро заводит
(или ротирует) запись vault с каноническим именем `pack-<слаг>-<хеш8>-<secretName>` и ставит
`config.auth = { kind: 'secret', secretId, scope: 'instance' }` (вариант A); если значения нет,
но у установщика есть право на instance-секрет (ADMIN/LEAD) — привязывается существующая запись
(B); иначе MCP-запись создаётся **выключенной** и попадает в `pendingSecretBindings`
(`reason: secret_not_found | binding_not_allowed`) до `POST /packs/:name/bind-secret`.
Уже привязанный секрет переиспользуется только при том же URL записи: смена URL без нового
значения → `pending` (секрет не уводится на чужой адрес). Значение не попадает ни в
`packs.json`, ни в ответ, ни в лог/аудит — только `secretId` и имена.

**Контент полномочий (ADR-106 Ф5).** Пакет с ролями идёт на одобрение **по существу**: администратор
видит, **что** пакет приносит. В ответах (`GET /packs`, `GET /packs/:name`, `POST /packs` (202),
`POST /packs/:name/approve`) — сводка `authority` (`PackAuthoritySummary`):

| Поле | Смысл |
|---|---|
| `roles[]` | id, `displayName`, `domain`, `grants` (число), `mutatingGrants` (число мутирующих) |
| `actions[]` | id, `mutating` (информационный признак) |
| `targets[]` | вид цели (`kind`), `resolver` |
| `agents[]` | id агента, `roles[]`, `ceiling[]` |
| `totals` | `roles`/`actions`/`targets`/`agents`/`grants`/`mutatingGrants` |

При одобрении контент **активируется** в политике полномочий инстанса (порт
`AuthorityPolicyRepository`): пересечение с потолком инстанса (не дарование), trust-floor
(мутирующие гранты — только при trust ≥ `trusted`; `community` — только чтение), роль, уже
объявленная в политике, не перезаписывается. Ответ `approve` несёт `authorityActivation` —
что активировано и что пропущено:

```json
{ "activated": { "actions": [], "roles": [], "targets": [], "agents": [] },
  "skipped": [ { "kind": "grant", "id": "write", "reason": "trust_floor", "detail": "…" } ] }
```

Причины пропуска: `trust_floor`, `instance_deny`, `instance_not_allowed`, `role_exists`,
`unknown_role`. Политика читается снимком при старте процесса — эффект активации виден после
рестарта. Устройство слоя — [docs/AUTHORITY.md](./AUTHORITY.md) §10.

**UI-панели аддонов (ADR-165 §1).** Манифест аддона объявляет панели в `provides.ui`:
`{ basePath: string (default '/'), singleTab: boolean (default false), panels: [{ id (kebab-case, уникален), title, icon?, path (default '/'), scope: 'global'|'project'|'session' }] }` (валидация — `packUiProvidesSchema`/`validatePackManifest`). В DTO пака поле `ui` появляется, **только если** `panels.length > 0`; `singleTab` — opt-in (`provides.ui.singleTab`, решение владельца 2026-12-29: одна кнопка на рейке и одна вкладка `addon-<pack>`, панели — разделы внутри неё; отсутствие — `false`, `normalizePackUi`; ADR-165 §2). Адрес стенда UI аддона (`uiBaseUrl`) — **не в манифесте**, а в записи пака (`PackInstallation.uiBaseUrl`, PostgreSQL `pack_installations.ui_base_url`, миграция 067): задаётся при установке (**только ADMIN**: поле `uiBaseUrl` в теле `POST /api/v2/packs` от scoped-кредита `automation:install` без роли ADMIN → **403** `FORBIDDEN`) или `PUT /api/v2/packs/:name/ui-base-url` (только ADMIN). В `uiBaseUrl` отвергаются userinfo (`user:pass@`), query и hash. Прокси UI через origin Synth — §5.49.

**Скоупы (ADR-052).** Зонутный `automation:install` — установщик пакетов расширений: агенты и их
ролевые промпты, пайплайны, порождаемые пакетом правила маршрутизации и расписания (на
ресурсных гейтах заменяет `routes:write`/`schedules:write`; `addons:install` создание агентов
**не** открывает). Гейты: `requireScopeOrAdminRole` (core), `requireAdminRoleOrScope` (backend).
Одобрение — только роль ADMIN; снятие — ADMIN или установщик (scope `automation:install`, ADR-164).

### 5.34 Пайплайны — `/api/v2/pipelines` (оба, ADR-100/ADR-051)

> ⚠️ **ADR-100, устаревает.** Новые эндпоинты пайплайнов (спецификации, версии, прогоны,
> журнал, шаблоны инстанса) — **§5.35**. Старые эндпоинты этого раздела **остаются
> рабочими** (UI уже переведён на новый контур — ADR-101 §5.35); удаления не планируется.

Пайплайн в этом разделе — **декларация + учёт прогона** (собственного движка шагов в этих эндпоинтах нет).
Целевая модель — «пайплайн как второй движок» ([ADR-101](./arch_decisions/adr-101-pipeline-engine.md),
**реализована**; формат — [docs/PIPELINES.md](./PIPELINES.md)): контракт и роуты этого раздела
расширены (спецификации, версии, журнал прогона, проектная привязка) — **§5.35**; контракт этого
legacy-раздела остаётся действующим.
Единая фабрика `createPipelinesRoutes`; хранилище — порт `PipelineRepository`
(`{dataDir}/pipelines/definitions.json` и `{dataDir}/pipelines/instances.json`).
**Определения этот роут не создаёт** — их ставит установщик пакета расширения
(`POST /api/v2/packs`); обойти проверку целостности манифеста `synth.pack` нельзя.

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/pipelines` | оба | ADMIN / auth | Определения пайплайнов инстанса `{pipelines}` (шаги, `onError`, `maxAttempts`, `ttl`, провенанс `installedBy`) |
| GET | `/api/v2/pipelines/instances` | оба | ADMIN / auth | Страница экземпляров прогонов `{instances, offset, limit, next_offset}`; фильтры `pipelineId`, `status` (`pending\|running\|waiting\|done\|failed\|cancelled`), `limit` (дефолт 100, максимум 1000), `offset` (дефолт 0); неизвестный `status` → 400 `VALIDATION_ERROR`. `total` не отдаётся: порт отдаёт ограниченную выборку (потолок 1000) — курсором служит `next_offset` |
| GET | `/api/v2/pipelines/instances/:instanceId` | оба | ADMIN / auth | Один экземпляр (состояния шагов, `currentStep`, `attempts`, `trigger`) |
| GET | `/api/v2/pipelines/:id` | оба | ADMIN / auth | Одно определение; нет → 404 `NOT_FOUND` |
| POST | `/api/v2/pipelines/:id/instances` | оба | ADMIN **или** scope `automation:install` | **Ручной** запуск экземпляра (проверка/отладка; основной запуск — по событию): тело `{trigger?, payload?}` → 201; нет определения → 404 |

**Семантика автомата.** Первый шаг с `waitsFor` — **триггер**: совпавшее событие создаёт
экземпляр; последующие шаги с `waitsFor` — **гейты**: событие означает «предыдущий шаг завершён
и подтверждён человеком» — автомат продвигается в существующем экземпляре. **Артефакт между
шагами = payload события** (например `{draftId}`) — он сохраняется в артефакте шага и в
`trigger.payload`; следующий шаг получает его оттуда. Учёт ведёт funnel (ADR-089): решение
Router'а несёт `pipeline: {id, step}`, трекер создаёт/продвигает экземпляр.

**UI.** Раздел «Аддоны» (Настройки → Администрирование, категория `addons`, роль ADMIN):
реестр пакетов (одобрение и снятие) и «Пайплайны» — определения и прогоны с фильтрами.

### 5.35 Пайплайны проекта, прогоны и шаблоны — `/api/v2/projects/:id/pipelines*`, `/api/v2/pipeline-runs*`, `/api/v2/pipeline-templates*` (оба, ADR-101 Э6)

Модель «пайплайн как второй движок» ([ADR-101](./arch_decisions/adr-101-pipeline-engine.md),
формат и устройство — [docs/PIPELINES.md](./PIPELINES.md)): **пайплайн проекта** (`scope:'project'`) со
спецификацией-черновиком и неизменяемыми опубликованными версиями, **прогон** (самодостаточная
запись со снимком спецификации + журнал выполнения) и **шаблон инстанса** (источник для
инстанцирования). Единая фабрика `createPipelineProjectRoutes` для core и backend; хранилище —
порты `ProjectPipelineRepository` и `PipelineRunRepository` (ADR-096), источник шаблонов —
legacy-реестр `PipelineRepository` (ADR-100) **плюс** записи `scope:'instance'` нового порта.

Пути **не пересекаются** с legacy-контуром §5.34 (`/api/v2/pipelines*`): там — «декларация + учёт»
(ADR-100), здесь — движок со спецификациями, версиями и журналом (ADR-101). Старые эндпоинты
остаются рабочими (legacy-контур, ADR-100), **UI уже переведён на новый контур** — новые эндпоинты
основной контур пайплайнов.

**Права (ADR-089 §5.5/§5.8, инвариант 21).**

| Действие | Право |
|---|---|
| Чтение пайплайнов и прогонов | право **чтения** проекта: владелец, участник проекта (любая роль, в т.ч. `VIEWER`), `LEAD`, `ADMIN` |
| Изменение (создание, правка, публикация, удаление, запуск, HITL) | право **изменения содержимого** проекта: `OWNER`, `EDITOR`, `LEAD`, `ADMIN`; `VIEWER` читает, но не мутирует |
| Шаблоны инстанса (список) и инстанцирование | **ADMIN** (managed); core — `requireAuth` (single-user). Инстанцирование дополнительно требует права изменения содержимого целевого проекта |
| service-key (ADR-052) | мутации — scope `automation:install` (или роль `ADMIN` у ключа) **и** проектная проекция `allowedProjects` (иначе `403 PROJECT_FORBIDDEN`); без scope — `403 SCOPE_REQUIRED`. Чтение scope-гейта не имеет — только права проекта |

Проверка доступа — **на границе** (guard), а не в обработчике (инвариант 16): guard резолвит
проект или прогон один раз и кладёт сущность в контекст; в обработчиках проверок доступа нет.
Нет проекта → `404`; нет прав → `403`; пайплайн чужого проекта под чужим id → `404` (в этом
проекте такого ресурса нет).

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/projects/:id/pipelines` | оба | право чтения проекта | **Страница** пайплайнов проекта `{pipelines, total, offset, limit, next_offset}`: id, имя, `scope`, `projectId`, `draftVersion`, `publishedVersion?`, `installedBy?`, `hasDraft`; `?limit=` (дефолт 100, максимум 500), `?offset=` (дефолт 0). ⚠️ **Ломающее изменение:** черновик `draft` в списке **не отдаётся** (он в детали `/:pid`) |
| POST | `/api/v2/projects/:id/pipelines` | оба | право изменения проекта (+ `automation:install` для service-key) | Создать пайплайн: тело `{name?, description?, spec}` — спецификация `PipelineSpec`; сервер проставляет `id`/`version`/`status`/`projectId` → **201** `{pipeline}`; невалидная спецификация → 400 `VALIDATION_ERROR` со списком `problems` |
| GET | `/api/v2/projects/:id/pipelines/:pid` | оба | право чтения проекта | `{pipeline, published, versions}` — черновик, опубликованная версия и список версий |
| PUT | `/api/v2/projects/:id/pipelines/:pid` | оба | право изменения проекта | Сохранить черновик: тело `{name?, description?, spec}` → 200 `{pipeline}`; версия при этом **не** меняется (публикация — отдельный шаг) |
| DELETE | `/api/v2/projects/:id/pipelines/:pid` | оба | право изменения проекта | Удалить пайплайн и его версии → **204**; прогоны **остаются** (прогон самодостаточен) |
| POST | `/api/v2/projects/:id/pipelines/:pid/publish` | оба | право изменения проекта | Опубликовать черновик: неизменяемая версия `publishedVersion`, черновик переезжает на следующую версию → 200 `{pipeline, published}`; повторная публикация без изменений идемпотентна (версии не плодит); черновика нет → 409 `CONFLICT` |
| GET | `/api/v2/projects/:id/pipelines/:pid/runs` | оба | право чтения проекта | Страница прогонов пайплайна `{runs, total, offset, limit, next_offset}`; фильтры `status` (`pending`/`running`/`awaiting_human`/`done`/`failed`/`cancelled`), `limit` (дефолт 100, максимум 1000), `offset` (дефолт 0); неизвестный `status` → 400 `VALIDATION_ERROR`. `total` — число прогонов, доступных порту (порт отдаёт не более 1000 записей — это потолок выборки, а не точный счёт из БД); курсор следующей страницы — `next_offset` |
| POST | `/api/v2/projects/:id/pipelines/:pid/runs` | оба | право изменения проекта | Запуск прогона: тело `{trigger?, version?, attachments?}` (по умолчанию — последняя опубликованная версия, триггер `manual`) → **201** `{run}`; прогон идёт **в фоне** — клиент следит по событиям `pipeline.run.*`; опубликованной версии нет → 409 `pipeline.not_published`; `attachments[]` не прошли проверку → 400 `VALIDATION_ERROR` |
| GET | `/api/v2/pipeline-runs/:runId` | оба | право чтения проекта прогона | Прогон и **страница журнала**: `{run, events, events_has_more, events_next_before}` (события: `run.started`/`node.started`/`node.finished`/`edge.taken`/`gate.awaiting`/`run.finished`/`run.failed`); `events_limit` — размер страницы (дефолт 200, максимум 500), `events_before` — **исключающий курсор**: канонически — порядковый номер события в журнале прогона (число, нумерация с нуля, по порядку добавления — журнал append-only, а метки `ts` не уникальны); для совместимости принимается и метка времени `ts` (ISO-8601) — тогда отбираются события строго старше по времени. Без параметров — последняя (самая новая) страница. `events_has_more` — есть ли события старше первого события страницы; `events_next_before` — курсор следующей (более старой) страницы (`null`, если её нет). Невалидный `events_limit`/`events_before` → 400 `VALIDATION_ERROR`. ⚠️ **Ломающее изменение:** параметр `limit` заменён на `events_limit`, а в ответе добавлены `events_has_more`/`events_next_before` |
| GET | `/api/v2/pipeline-runs/:runId/artifacts/:name` | оба | право чтения проекта прогона | Байты артефакта-объекта прогона (`kind: 'blob'`): `Content-Type`, `Content-Disposition: attachment`, `Content-Length`, `ETag`, `Cache-Control: private, max-age=86400`; `If-None-Match` → `304`; нет артефакта или blob-контур не подключён → `404 NOT_FOUND` |
| POST | `/api/v2/pipeline-runs/:runId/resume` | оба | право изменения проекта прогона | HITL-решение человека: тело `{approved, output?, comment?}` → 200 `{run}`; прогон не ждёт решения → 409 `pipeline.invalid_state` |
| POST | `/api/v2/pipeline-runs/:runId/cancel` | оба | право изменения проекта прогона | Отмена прогона → 200 `{run}` (статус `cancelled`); прогон уже завершён → 409 `CONFLICT` |
| GET | `/api/v2/pipeline-templates` | оба | **ADMIN** / auth | Шаблоны инстанса `{templates}`: `format` (`adr-100` — legacy-определение пакета, `adr-101` — запись `scope:'instance'`), `name`, `version`, `installedBy?`, `steps` (legacy) или `spec` |
| POST | `/api/v2/pipeline-templates/:tid/instantiate` | оба | **ADMIN** / auth + право изменения целевого проекта | Инстанцировать шаблон в проект: тело `{projectId, name?, ensure?}` → **201** `{pipeline, created:true}` (черновик, `draftVersion: 1`, `installedBy.templateId` — id шаблона). `ensure:true` — идемпотентно: если в проекте уже есть пайплайн этого шаблона, **200** `{pipeline, created:false}`. Шаблон не конвертируется → 409 `PIPELINE_TEMPLATE_UNSUPPORTED`; нет шаблона/проекта → 404. Шаблоны памяти объявляет плагин (`provides.pipelines`, ADR-160): `plugin:synth-memory:consolidation` (сессия → факты), `plugin:synth-memory:consolidate-facts` (дубли фактов), `plugin:synth-memory:reindex` (все проектные индексы); встроенных `builtin:memory-*` больше нет |

**Артефакты прогона (ADR-101 §9 + ADR-116).** Выход `file` пишет файл в workspace проекта **и те же
байты** — в общий blob-порт по пути `artifacts/<runId>/<name>` (отдельного хранилища артефактов нет,
лимит 50 МиБ на файл; превышение — предупреждение в лог, файл остаётся только в workspace). Артефакт
описывается `PipelineArtifact` с `kind: 'blob'` и полями `path`/`name`/`mime`/`size`; список артефактов
прогона — **на верхнем уровне** payload'а `run.finished` (`run.finished.payload.artifacts[]`, источник
MIME/имени для выдачи) и в событии `pipeline.run.finished.artifacts[]` (аддитивное поле). Отдельного
индекса метаданных нет — источник истины журнал прогона. `ETag` выдачи — хеш **пути** (путь уникален в
пределах прогона и неизменяем). Автоматического retention артефактов **нет**: ни TTL, ни удаления прогонов
через API, байты живут в blob-хранилище до ручной чистки (известное ограничение, см.
[PIPELINES.md](./PIPELINES.md) §2.10.2).

**Вложения прогона (ADR-115 × ADR-101).** Тело запуска принимает `attachments[]` — ссылки на объекты
staging-загрузки (`POST /api/v2/attachments`), форма та же, что у вложения внешнего события
(ADR-089): `{blobPath, sha256, mime, size, name?}`, `blobPath` — только внутри `attachments/`
(структурный потолок массива — 50). Ссылки проверяются **до** старта прогона теми же правилами, что
и приём события: объект существует, `sha256`/`mime`/`size` совпадают со sidecar, лимиты
`attachments.maxFilesPerMessage` / `maxBytesPerFile` / `maxBytesPerSession`. Любое расхождение →
**400 `VALIDATION_ERROR`** (`problems`: «не найдено», «не совпадает с объектом», «превышает предел»);
без сервиса вложений или порта `blob_refs` прогоны с вложениями отклоняются (fail-closed). Принятые
ссылки ложатся под `trigger.payload.attachments` (доступны шагам без маппинга) и регистрируются в
`blob_refs` владельцем `pipeline-run` (иначе GC удалил бы объект, на который ссылается прогон).
Доставка в шаг — общий путь сессий (очистка метаданных, фильтр модальностей, `derive` для text-only
модели, лимит base64); устройство — [PIPELINES.md](./PIPELINES.md) §2.10.3.

**Коды ошибок раздела:** `UNAUTHORIZED` (401), `FORBIDDEN` (403 — права проекта), `SCOPE_REQUIRED`
(403 — service-key без `automation:install`), `PROJECT_FORBIDDEN` (403 — service-key вне
`allowedProjects`), `NOT_FOUND` (404), `VALIDATION_ERROR` (400, со списком `problems`), `CONFLICT`
(409 — публиковать нечего / прогон завершён), `pipeline.not_published` (409),
`pipeline.invalid_state` (409), `PIPELINE_TEMPLATE_UNSUPPORTED` (409).

**Ошибка прогона.** `run.error` — текст ошибки; **машиночитаемый код** причины — в журнале прогона
(`run.failed.payload.code`: `pipeline.gate_rejected`, `pipeline.gate_timeout`,
`pipeline.step_failed`, `pipeline.step_timeout`, `pipeline.cancelled`, `pipeline.loop_limit`,
`permission.denied`).

**Конвертация legacy-определений (ADR-100 → шаблон ADR-101).** Определение пакета
(`provides.pipelines[]`, legacy-реестр `{dataDir}/pipelines/definitions.json`) — источник шаблонов;
миграции данных нет: конвертация выполняется **на лету при инстанцировании**
(`legacyDefinitionToPipelineSpec`):

- шаг `agent` → узел `agent`: `id`, `agent`, `title?`, `skill?`, `prompt?`, `timeoutSec?`
  переносятся как есть;
- шаг `loop` **не конвертируется** (Loop Engine вне объёма, PROP-057) — шаблон с такими шагами
  не инстанцируется: `409 PIPELINE_TEMPLATE_UNSUPPORTED` со списком проблем;
- шаг без поля `agent` — не конвертируется (узел `agent` требует агента) — та же 409;
- `waitsFor` **не переносится**: в ADR-101 триггер задаётся при запуске прогона, а HITL-гейт
  выражается узлом `human` — его добавляет владелец пайплайна в черновике;
- выход пайплайна при инстанцировании — `none` (выходы задаются вручную).

**Хранилище.** Черновики и версии — порт `ProjectPipelineRepository`
(`{dataDir}/pipelines/{pipelines,versions}.json`), прогоны и журнал — `PipelineRunRepository`
(`{dataDir}/pipelines/{runs.json,run-events.jsonl}`); при `storage.backend=postgres` — драйвер
`@itphx/synth-storage-postgres` (ADR-097). Артефакты прогонов (`kind: 'blob'`) — байты в общем
blob-порте (`{dataDir}/blobs/artifacts/<runId>/<name>`, учёт ссылок — `blob_refs`), метаданные — в
журнале прогона (ADR-116).

**UI.** Экран пайплайнов/прогонов и визуальный редактор **реализованы** (ADR-101 §5.35): вкладка
«Пайплайны», страницы пайплайна и прогона, HITL-действия, редактор `@xyflow/react`.

---

### 5.36 Плагины — `/api/v2/plugins*` и `/api/v2/settings/plugins` (оба, ADR-090)

Слой плагинов (ADR-090, Extension API v1): установка бандла `synth.pack` (`kind: 'plugin'`),
модель доверия/скан/install-policy (PROP-068), активация через `PluginHost` и точки расширения
(`promptBlocks`, `llmFilters`, `tools`). Единая фабрика `createPluginsRoutes` для core и backend;
`plugins.lock.json` — источник истины (что установлено), `installed/<name>@<version>/` — бандл,
`quarantine/` — ожидающие подтверждения, журнал `{dataDir}/audit/plugins.jsonl`.

**Исполнение кода выключено по умолчанию** (`plugins.executionEnabled: false`): установка и снятие
работают, активация останавливается на шаге `import` (`plugin.execution_disabled`). Включение —
через `PUT /api/v2/settings/plugins` + **перезапуск инстанса**.

| Метод | Путь | Сборка | RBAC (backend / core) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/plugins` | оба | ADMIN / auth | `{plugins: PluginRuntimeEntry[]}` — установленные записи lock + `active`/`mode`; карантин в список не входит. Поле `serverPolicy` (статус проверки серверной политикой гибрида: `allowed`/`denied`/`unverified`) **опционально** и отдаётся только в гибриде (локальный инстанс, подключённый к удалённому серверу): в standalone без гибрид-подключения и в managed поля нет |
| GET | `/api/v2/plugins/audit` | оба | ADMIN / auth | `{entries: PluginAuditEntry[]}` — **журнал действий плагинов** (ADR-090), хвост: `limit` (по умолчанию 50, максимум 500) и необязательный фильтр по имени плагина (`plugin`). Записи «свежие первыми» (новые → старые); в записи — время (`ts`), плагин, действие (`action`), итог (`outcome`: `ok`/`rejected`), код причины (`reason`) и прочие поля записи. Чтение **не** создаёт записей в журнале |
| GET | `/api/v2/plugins/outdated` | оба | ADMIN / auth | **Доступные обновления** установленных npm-плагинов (ADR-161): `200 {items: PluginOutdatedItem[]}` — `{name, current, available: string\|null, registry?, error?}`; кандидат — `dist-tags.latest` (иначе максимум по semver), `available` только если строго больше `current`; реестр — из `plugins.lock.json`, иначе `plugins.registry`; ошибка реестра по одному плагину не роняет ответ (`item.error`). Только чтение: сеть к реестру, событий и записей аудита нет |
| GET | `/api/v2/plugins/:name` | оба | ADMIN / auth | `{plugin, manifest?, integrity?}`: манифест из установленного бандла и `PLUGIN_INTEGRITY.json` (best-effort — порча файла не даёт 500); нет в lock → 404 `plugin.not_found` |
| GET | `/api/v2/plugins/:name/settings` | оба | ADMIN / auth | ADR-160 Ф5: настройки плагина и схема: `{plugin, settings, schema?}` — `schema` — из `provides.settings` установленного плагина (не объявлена — поля нет); нет в lock → 404 `plugin.not_found` |
| PUT | `/api/v2/plugins/:name/settings` | оба | **ADMIN** / auth | ADR-160 Ф5: запись настроек — тело строго `{ settings: { … } }` (лишние поля → `400 VALIDATION_ERROR`); схема объявлена — значение валидируется по ней (`400 VALIDATION_ERROR` с `details: string[]`), схемы нет — любой объект; → `200 {plugin, settings}`, аудит (`settings`) и событие `plugins.updated { action: 'settings' }`; нет в lock → 404 |
| POST | `/api/v2/plugins/install` | оба | ADMIN или service-key `addons:install` / auth | **Установка из источника** (см. «Источники установки» ниже): `201` — установлено, `202` — нужно подтверждение (`plugin.approval_required`, бандл в карантине), `400` `VALIDATION_ERROR` (тело/pin/имя) или `plugin.source_unavailable` для локального источника, `400` `plugin.manifest_invalid`, `403` `plugin.trust_below_floor`/`plugin.runtime_install_denied`/`plugin.scan_disabled_with_execution`, `409` `plugin.scan_rejected`, `502` `plugin.source_unavailable` для сетевого источника (registry/URL не ответили). **Managed**: локальные источники (`dir`/`archive`) запрещены → `403 LOCAL_INSTALL_DISABLED`; сетевые (`npm`/`url`) разрешены |
| POST | `/api/v2/plugins/:name/approve` | оба | **ADMIN** / auth | Подтвердить карантин (`202`-установку): проверка подтверждения (content-hash + срок 24 ч, ADR-090 п. 9) → повторные гейты + сверка integrity → `200` установлено; `404` `plugin.not_found`, `409` `plugin.scan_rejected`, `409` `plugin.approval_expired` (подтверждение истекло — 24 ч с момента выдачи), `409` `plugin.approval_stale` (бандл в карантине изменён после выдачи подтверждения) |
| POST | `/api/v2/plugins/:name/enable` | оба | ADMIN или `addons:install` / auth | Активация (пайплайн ADR-090) → `200 {activation}`; отказ по гейту (`plugin.execution_disabled`/`trust_below_floor`/`scan_rejected`/`approval_required`) → `409` с `reason`; нет в lock → `404`. При вердикте скана `caution` требуется **действующее подтверждение** (content-hash, срок 24 ч — ADR-090 п. 9): есть и хеш совпал → активация проходит, иначе `409 plugin.approval_required` |
| POST | `/api/v2/plugins/:name/disable` | оба | ADMIN или `addons:install` / auth | Обратная прокрутка disposers → `200 {deactivation}`; не активен → `404 plugin.not_active` |
| DELETE | `/api/v2/plugins/:name` | оба | **ADMIN** / auth | Снятие: деактивация → `lock.delete` → удаление каталога версии; **идемпотентно** → `204` даже если записи не было |
| POST | `/api/v2/plugins/:name/rollback` | оба | ADMIN или `addons:install` / auth | Откат на ступень `previous`: `200 {outcome:'rolled_back', version, previousVersion, activated?}`; нет ступени/каталога → `409 plugin.rollback_unavailable`, нет записи → `404 plugin.not_found` |
| POST | `/api/v2/plugins/token` | оба | **ADMIN** / auth | **Выдача server-scoped токена плагину** (ADR-090 Ф7, Уровень 2): тело `{pluginId, scopes?, expiresInSec?}` → `201 {token, pluginId, scopes, expiresAt}`; секрет отдаётся **единожды** (at-rest — sha256, формат `synth_svc_…`), scope `plugins:invoke` добавляется всегда. Ошибки: `400 VALIDATION_ERROR` (нет `pluginId`/неизвестный scope/неверный `expiresInSec`), `403 PLUGIN_NOT_ALLOWED` (плагин вне серверного allow-list при `plugins.hybrid.mode=allowlist`), `404 plugin.not_found` (плагин серверу неизвестен: не установлен и не разрешён allow-list'ом), `501 NOT_IMPLEMENTED` (реестр service-key не подключён) |
| POST | `/api/v2/plugins/update` | оба | ADMIN или `addons:install` / auth | **Обновление из источника записи lock**: `200 {outcome:'unchanged'|'updated', ...}`; `400 VALIDATION_ERROR` (нет `name`/невалидный `sha256`), `plugin.source_unavailable` для локального источника или `plugin.host_mismatch`/`plugin.contract_mismatch` — проверка совместимости с хостом на установке/обновлении, fail-closed до записи в lock (ADR-161), `404 plugin.not_found`, `409 plugin.approval_required`/`scan_rejected`/`integrity_*`, `502 plugin.source_unavailable` для сетевого источника. Тело `{name, version?, sha256?, activate?}`; источник клиентом не выбирается; реестр — из lock (`registry`) или `plugins.registry`. Горячее применение — при `plugins.runtimeInstall: allow` (иначе `403 plugin.runtime_install_denied`) |

**Подтверждение установки (`POST /plugins/:name/approve`, ADR-090 п. 9).** Вердикт скана `caution` →
бандл уходит в `quarantine/<name>@<version>/` (ответ `202`, `plugin.approval_required`) и вместе с
ним выдаётся **подтверждение**: привязанное к **content-hash** бандла, с **кем** и **когда** выдано,
**срок — 24 ч** (`PLUGIN_APPROVAL_TTL_MS`). Состояние персистентно: `plugin-approvals.json` в корне
раскладки слоя плагинов (`<home>/plugin/` или `{dataDir}/plugin/`) — рядом с `plugins.lock.json`, но
**вне** каталога бандла (замена бандла в карантине не стирает подтверждение).

При `approve` подтверждение проверяется **первым**:

| Условие | Ответ |
|---|---|
| подтверждения нет (бандл поставлен в карантин вручную) | проверки не применяются — остальные гейты как прежде |
| срок 24 ч истёк | `409` `plugin.approval_expired` |
| content-hash бандла не совпал с подтверждённым (бандл заменён) | `409` `plugin.approval_stale` |
| иначе | повторные гейты → `200` установлено |

Подтверждать (то есть выполнять `approve`) в managed может **только `ADMIN`** (`approveGuard:
requirePermission('ADMIN')`); scope `addons:install` открывает установку/активацию, но не
подтверждение. В core (standalone) — единый `requireAuth`. Отдельного API отзыва нет: подтверждение
перестаёт действовать, когда перестаёт совпадать хеш (`plugin.approval_stale`) или истекает срок.

**Журнал действий плагинов (`GET /plugins/audit`).** Журнал **append-only**: его пишет порт
`PluginAuditRepository` (`{dataDir}/audit/plugins.jsonl` в файловом хранилище, таблица `plugin_audit`
в PostgreSQL). Записи описывают жизненный цикл расширения: `install`, `activate`, `deactivate`,
`rollback`, `uninstall`, `scan`, `filter`, `token`.

| Параметр | Тип | По умолчанию | Значение |
|---|---|---|---|
| `limit` | число | 50 | сколько **последних** записей отдать (максимум 500; не число или `<= 0` — дефолт) |
| `plugin` | строка | — | фильтр по имени плагина (пусто — все плагины) |

Ответ — `{entries: PluginAuditEntry[]}`: записи «свежие первыми» (новые → старые). Поля записи:
`id`, `ts` (ISO-8601), `actor`, `action`, `plugin`, `version`, `outcome` (`ok`/`rejected`),
`reason?` (машиночитаемый код отказа — `plugin.*`/`plugin_filter.*`), плюс, если заполнены,
`trustLevel`, `scanVerdict`, `scanFindings`, `scanPerformed`, `contentHash`, `mode`, `source`.

Права — как у чтения реестра плагинов: в managed — **ADMIN**, в core — `requireAuth`. Чтение
журнала — **не действие над плагином**: запись при чтении не создаётся. В UI тот же журнал виден
в разделе «Плагины» → «Журнал плагинов».

**Источники установки (`POST /plugins/install`).** Тело:
`{source?: 'dir'|'archive'|'npm'|'url', path?, name?, version?, url?, sha256?, trustLevel?}`.

| Источник | Поля | Целостность | `source`/`identifier`/`ref` в lock |
|---|---|---|---|
| `dir` | `path` — каталог с `synth.pack` | — | `local` / абс. путь / — |
| `archive` | `path` — `.tgz`/`.tar.gz` | `ref` = `sha256:<hash архива>` | `local` / абс. путь / `sha256:<hash>` |
| `npm` | `name` (`name`/`@scope/name`), `version?` (по умолчанию `latest`) | **обязателен** `dist.integrity` (SRI `sha512`), `shasum` — дополнительно | `npm` / имя / точная версия |
| `url` | `url` (только `https:`) + **обязательный** `sha256` (64 hex) | сверка `sha256` | `url` / URL / `sha256:<hash>` |

Вид источника выводится из полей, если `source` не задан (`path` с `.tgz`/`.tar.gz` — архив, иначе
каталог; `name` — npm; `url` — URL) — старое тело `{path}` работает как раньше. В поле `name` можно
передать npm-спеку `name@version` / `@scope/name@version` (если `version` не задан; при другом явно
заданном `version` — `400 VALIDATION_ERROR`). Метка `source` в lock
выводится из резолвинга: клиент её не задаёт. Архив распаковывается в временный каталог (лимиты 500
файлов / 16 МиБ файл / 64 МиБ сумма; симлинки, hardlink, устройства, абсолютные пути, `..` и
windows-диски отклоняются), в `installed/`/`quarantine/` пишет только установщик. Ошибки резолвинга —
`plugin.source_unavailable`: `400` для локальных источников, `502` для сетевых.

**Обновление и откат (`POST /update`, `POST /:name/rollback`).** Источник обновления берётся **из
записи lock** (`source`/`identifier`/`ref`), а не из тела: `npm` — `name` из lock, `version` из тела
(по умолчанию `latest`); `local` — каталог или `.tgz`/`.tar.gz` из lock; `url` — адрес из lock +
**обязательный** новый `sha256` (pin). Совпал `content_hash` — `200 {outcome:'unchanged'}` (ничего не
пишется). Иначе — обычная установка с теми же гейтами (скан/trust-floor/install-policy), доверие
берётся из lock, каталог прежней версии сохраняется, в lock пишется `previous` (одна ступень
отката). Активация: был активен — новая версия активируется после деактивации старой; `activate:
false` — не активировать, не задано — сохранить состояние. `rollback` меняет текущую и предыдущую
версии местами (обратим), `installed_at` записи не меняется. Managed: запись lock с `source:
'local'` при обновлении отклоняется (`403 LOCAL_INSTALL_DISABLED`) — иначе обновление обходило бы
запрет локальной установки.

**Server-scoped токен плагина (Уровень 2, Ф7).** Ключ, выданный `POST /api/v2/plugins/token`,
привязан к `plugin_id` (внутренняя модель service-key; публичный контракт
`/api/v2/service-keys` не расширен). Сервер принимает такой ключ **только** если выполнены три
условия (правило **fail-closed**, проверка на границе — после резолва service-креда, поэтому действует
на **все** серверные API, а не только на плагинные роуты):

1. запрос несёт заголовок `X-Synth-Plugin-Id` **и** его значение совпадает с `plugin_id` ключа —
   иначе `403 PLUGIN_ID_MISMATCH`;
2. у ключа есть scope `plugins:invoke` — иначе `403 SCOPE_REQUIRED`;
3. `plugin_id` входит в серверный allow-list (`plugins.hybrid.allow`) при
   `plugins.hybrid.mode: 'allowlist'` — иначе `403 PLUGIN_NOT_ALLOWED`.

В режиме `off` сервер не ограничивает плагины (проверка allow-list не применяется), но привязка
заголовка и требование scope действуют всегда. Обычный service-key (без `plugin_id`) и
интерактивные креды проверкой не ограничены.

**Маппинг причин отказа → HTTP** (исчерпывающая таблица `PLUGIN_REASON_HTTP` в
`packages/core/src/server/routes/plugins.ts`): `400` — `manifest_invalid`, `contract_mismatch`,
`host_mismatch`, `module_invalid`, `provides_mismatch`, `source_unavailable` (локальный источник);
`403` — `trust_below_floor`, `disabled`,
`not_allowlisted`, `denylisted`, `runtime_install_denied`, `scan_disabled_with_execution`,
`managed_readonly`, `hybrid_not_allowed` (серверная политика гибрида запрещает плагину работать);
`404` — `not_found`, `not_active`; `409` — `scan_rejected`, `integrity_mismatch`,
`integrity_unverifiable`, `execution_disabled`, `rollback_unavailable`, `approval_expired`,
`approval_stale` (недействительное подтверждение установки — конфликт состояния, не запрет
политикой: права проверяет guard роута); `202` — `approval_required`; `500` —
`loader_unavailable`, `disposer_failed` (сбой хоста, не клиента); `502` — `source_unavailable` для
сетевого источника. При активации
`execution_disabled`/`trust_below_floor`/`scan_rejected`/`approval_required` → `409`, `not_found` →
`404`, прочие отказы → `200 {activation: {outcome: 'rejected', reason}}`.

**Настройки — `/api/v2/settings/plugins`.** ADR-161: ключи `pluginsregistry` (URL npm-реестра плагинов, дефолт `https://registry.npmjs.org`) и `pluginstrustedRegistries` (список URL реестров, плагины из которых получают trust-уровень `trusted`; дефолт `["https://git.itphx.ru/api/packages/itphx/npm"]`) редактируются здесь же; пустой `registry` отклоняется (`400 VALIDATION_ERROR`). Runtime-override поверх `config.yaml` (`settings.json` /
PG, порт настроек): `enabled`, `executionEnabled`, `runtimeInstall` (`allow|deny`), `trustFloor`,
`scan` (`enabled|disabled`), `allowlist`/`denylist`/`remoteAllowlist`, `exactHostExceptions`,
`promptBlockMaxChars` (бюджет символов блока, дефолт 4 000), `llmFilterTimeoutMs` (бюджет фильтра,
дефолт 1 000), `hybrid` (`mode: off|allowlist` + `allow: string[]` — серверная политика плагинов в
гибриде, Ф7).

| Метод | Путь | RBAC (backend / core) | Назначение |
|---|---|---|---|
| GET | `/api/v2/settings/plugins` | ADMIN / auth | `{plugins (runtime), defaults (config), isOverridden, restartRequired: true, running, hybrid: {mode, allow}}` — блок `hybrid` — серверная политика плагинов в гибриде (ADR-090 Ф7); список `allow` отдаётся **только** при `mode: 'allowlist'`, в режиме `off` — `{mode: 'off', allow: []}` |
| PUT | `/api/v2/settings/plugins` | ADMIN / auth | Частичное обновление (`pluginsConfigSchema.partial().strict()`): неизвестный ключ/невалидное значение → `400 VALIDATION_ERROR`; ответ как у `GET` |
| DELETE | `/api/v2/settings/plugins` | ADMIN / auth | Сброс override к `config.yaml`/дефолтам; ответ как у `GET` |

**`restartRequired: true`** (инвариант 24): рантайм плагинов (хост, загрузчик, эффективный конфиг)
собирается при старте инстанса, поэтому смена **политики** применяется после перезапуска
(`POST /api/v2/maintenance/restart`). Исключение — **живые бюджеты**: `promptBlockMaxChars`
(со следующего хода) и `llmFilterTimeoutMs` (к последующим регистрациям фильтров) применяются сразу. Приоритет значений — `SYNTH_*` env > runtime (этот раздел) >
`config.yaml` > дефолты (ADR-023).

**RBAC.** Managed (backend): чтение и настройки — `ADMIN`; установка/активация/деактивация —
`ADMIN` **или** service-key со scope `addons:install`; подтверждение карантина и снятие — **только
`ADMIN`**. Core (standalone): единый `requireAuth` (владелец инстанса, ADR-079). Своя матрица —
`packages/backend/src/routes/plugins-rbac-matrix.test.ts` (негативная: `USER`/`LEAD`/`AUDITOR` →
403; позитивная: `ADMIN`, service-key со scope и без).

### 5.37 Внешние доступы — `/api/v2/oauth` (оба, ADR-105 Ф4)

Слой доступа к внешним сервисам (OAuth-коннекторам): выдача, чтение метаданных, обновление
токена, отзыв и привязка к MCP-коннектору. Единая фабрика `createOAuthRoutes`
(`packages/core/src/server/routes/oauth.ts`) для core и backend; хранилище —
`{dataDir}/secrets/oauth/credentials.json` (токены зашифрованы at-rest мастер-ключом, ADR-105 §3).

**Секрет наружу не отдаётся никогда**: ответы содержат только `ExternalCredentialMeta`
(маска `secretMask`, флаг `hasRefreshToken`). Значение токена доступно лишь `reveal()` —
подстановке в транспорт (ADR-105 §1).

**Право — на границе** (инвариант 16): «кем распоряжается доступом» решает
`engine/oauth/credential-binding.ts`; свой доступ — его владелец; инстансный — `ADMIN`/`LEAD`;
проектный — участник проекта с правом **изменения содержимого** (`OWNER`/`EDITOR`, а также
`LEAD`/`ADMIN`); нет доступа — 404, нет права — 403.

| Метод | Путь | Сборка | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/oauth/credentials` | оба | Список метаданных `{credentials, count}`: свои доступы; `ADMIN`/`LEAD` — все; проектные — участникам проекта с правом чтения |
| POST | `/api/v2/oauth/credentials` | оба | Выдача доступа (`oauthCredentialCreateSchema`): `{provider, flow?, code?, state?, scopes?, redirectUri?, projectId?, connectorId?, ownerKind?}` → **201** `{flow:'started', authorizationUrl, state, expiresAt}` (PKCE) либо `{flow:'started', state, userCode, verificationUri, verificationUriComplete?, interval, expiresAt}` (device flow), либо **201** `{flow:'completed', credential}` (завершение: передан `code`+`state` или `state` device-flow); device flow в ожидании → **202** `{flow:'pending', interval, expiresAt}`; невалидное тело → 400 `VALIDATION_ERROR`; провайдер не зарегистрирован → 400 `OAUTH_PROVIDER_UNKNOWN`; провайдер без device flow → 400 `OAUTH_DEVICE_FLOW_UNSUPPORTED`; ошибка провайдера → 400 `OAUTH_PROVIDER_ERROR`; `ownerKind:'instance'` не от `ADMIN`/`LEAD` → 403 `FORBIDDEN` |
| GET | `/api/v2/oauth/credentials/:id` | оба | Метаданные доступа (`ExternalCredentialMeta`); нет доступа → 404 `NOT_FOUND`; нет права на чтение → 403 `FORBIDDEN` |
| POST | `/api/v2/oauth/credentials/:id/refresh` | оба | Форсированное обновление access-токена → 200 `{credential}`; нет доступа → 404; нет права → 403; refresh отклонён провайдером (`invalid_grant`) → 409 `CONFLICT` (доступ переходит в `status:'error'` — нужна переавторизация); нет refresh-токена → 409 `CONFLICT`; доступ отозван → 409 `CONFLICT` |
| DELETE | `/api/v2/oauth/credentials/:id` | оба | Отзыв доступа (локально + best-effort RFC 7009 у провайдера) → 200 `{credential, providerRevoked}` (повторный отзыв идемпотентен — `revokedAt` не меняется); нет доступа → 404; нет права → 403; ошибка провайдера → 400 `OAUTH_PROVIDER_ERROR` (локальный отзыв при этом состоялся) |
| POST | `/api/v2/oauth/credentials/:id/bind` | оба | Привязка к MCP-коннектору (`oauthCredentialBindSchema`: `{connectorId}`) → 200 `{credentialId, connectorId, bound:true}`; нет доступа → 404; нет права → 403; коннектора нет → 404; коннектор принадлежит другому → 403; конфликт привязки → 409 `CONFLICT`; привязка недоступна в сборке → 409 `SERVICE_UNAVAILABLE` |

**Поля метаданных** (`ExternalCredentialMeta`): `id`, `provider`, `connectorId?`, `clientId`,
`scopes`, `owner` (`{kind: 'user'|'instance'|'local', id}`), `projectId?`, `status`
(`active|expired|revoked|error`), `expiresAt?`, `revokedAt?`, `createdBy`, `createdAt`,
`lastUsedAt?`, `scopesGranted?`, `secretMask` (маска, необратимая сводка), `hasRefreshToken`.

**Журнал операций со слоем доступов** (append-only, `{dataDir}/audit/credentials.jsonl`) —
**не является публичным API**: эндпоинта чтения нет. Записи (`issue`/`refresh`/`revoke`/`bind`/
`use`) пишутся портом `CredentialAuditRepository` best-effort и не содержат ни значений токенов,
ни `code_verifier`/`client_secret`, ни id пользователей. Подробности — `docs/EXTERNAL_ACCESS.md` §10.2.

**Каталог провайдеров** — `oauth.providers` в `config.yaml` (env `SYNTH_OAUTH_PROVIDERS`);
`client_secret` — только env `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или файл
`{dataDir}/secrets/oauth/<provider>.client_secret` (в конфиге его нет).

**Пример.**

```bash
# Старт выдачи (PKCE) → authorizationUrl + state.
curl -X POST http://localhost:5000/api/v2/oauth/credentials \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"provider":"google","scopes":["https://www.googleapis.com/auth/drive.readonly"]}'

# Завершение выдачи (код авторизации + state) и чтение метаданных.
curl -X POST http://localhost:5000/api/v2/oauth/credentials \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"provider":"google","code":"<code>","state":"<state>"}'
curl http://localhost:5000/api/v2/oauth/credentials/extc_<...> \
  -H 'Authorization: Bearer admin-key-123'
```

### 5.38 Память — `/api/v2/memory` (оба, ADR-107 / ADR-160 / PROP-047 §2.1)

Портал памяти в ядре: **чтение** поверх доменных портов памяти
(`MemoryFactRepository`/`MemoryIndexRepository`, ADR-096) и **мутации индексов**
(М2). Единая фабрика `createMemoryRoutes`
(`packages/core/src/server/routes/memory.ts`) для standalone-core и
managed-backend; backend добавляет только RBAC через `opts.guard`. Устройство
подсистемы — [docs/MEMORY.md](./MEMORY.md).

**Namespace и провайдер задаёт сервер (ADR-160).** Порт памяти обслуживает несколько независимых
поставщиков, поэтому портал работает с namespace выбранного провайдера — `plugin:<имя провайдера>`
(правило хоста: `plugin:<имя плагина>`). Параметр `namespace` в query **игнорируется**: клиент
подменить его не может. Записи чужого namespace выглядят как «не найдено» (404), а не как отказ по
правам. **Выбор провайдера:** `?provider=` (явно) → `project.memory.provider` (по `projectId`) →
инстансный `plugins.memory.defaultProvider`; провайдера нет или он не активен — **пустое состояние**
(пустые списки, не 409/404).

**Права.** Чтение — `requireAuth` (core, standalone) / **ADMIN** (managed, админский портал). Мутации
индексов — **тот же guard**, что и у чтения (managed — ADMIN). Портов памяти в сборке нет — контур
отвечает **503 `MEMORY_UNAVAILABLE`** (деградация, а не 500). Очистка данных провайдера
(`DELETE /providers/:name/data`) — по особым правилам (см. таблицу ниже); аудит — scope `memory`.

**Проектная авторизация (инвариант 16, ADR-089 §5.8).** `projectId` — обычный
параметр запроса, поэтому права на проект проверяются **на границе** (до
обращения к порту/тулу), а не внутри обработчика: `read` — право **чтения**
проекта (владелец/участник/`LEAD`/`ADMIN`), `write` — право **изменения
содержимого** (владелец/`EDITOR`/`LEAD`/`ADMIN`; `VIEWER` только читает —
инвариант 21). Отказ — **403 `FORBIDDEN`**; сбой самой проверки (исключение) —
тоже 403 (fail-closed: проверка не должна превращаться в разрешение). В
managed портал дополнительно закрыт ролевым guard'ом (ADMIN) — проектная
проверка работает **поверх** него. Проверка не задана (standalone: пользователь
инстанса один) — доступ разрешён. `GET /status` вне проверки: агрегат по
инстансу, `projectId` у него нет. **404 раньше 403**: «нет сущности» (факта,
индекса, проекта) отвечает 404, а права проверяются уже по проекту найденной
сущности.

| Роут | Вид доступа | id проекта |
|---|---|---|
| `GET /memory/providers/:name/stats?projectId=` | `read` | query (не передан — проверки нет — агрегаты инстанса) |
| `DELETE /memory/providers/:name/data?projectId=` | **владелец проекта** / `ADMIN` (`EDITOR` → 403) | query (обязателен, если не `scope=instance`) |
| `DELETE /memory/providers/:name/data?scope=instance` | **только `ADMIN`** | проектная проверка не применяется; service-key с проектной проекцией → `403 PROJECT_FORBIDDEN` |
| `GET /memory/facts?projectId=` | `read` | query (не передан — проверки нет) |
| `GET /memory/facts/:id` | `read` | проект **самого факта** (нет проекта — проверки нет) |
| `PATCH /memory/facts/:id` | `write` | владелец проекта факта / `ADMIN`; `instance`- и межпроектные (`scope:'projects'`) факты — **только `ADMIN`** |
| `GET /memory/indexes?projectId=` | `read` | query (не передан — проверки нет) |
| `POST /memory/indexes` | `write` | тело (обязателен; `scope:'instance'` — проверки нет) |
| `POST /memory/indexes/:id/rebuild` | `write` | проект **индекса** (`scope:'instance'` — проверки нет) |
| `DELETE /memory/indexes/:id` | `write` | проект **индекса** (`scope:'instance'` — проверки нет) |
| `POST /memory/consolidate` | `write` | тело (не передан — операция по инстансу) |
| `GET /memory/graph?projectId=` | `read` | query (не передан — проверки нет) |

`GET /memory/status` и `GET /memory/providers` — агрегаты инстанса (проверки проекта нет).

**Область видимости индексов (`scope`).** У индекса памяти есть область
видимости (`MemoryIndexRecord.scope`, ADR-096): `project` (по умолчанию — индекс
виден только своему проекту) или `instance` (**инстансный** индекс — виден
**всем** на инстансе: общий корпус, например индекс по фактам памяти).

| | `scope: 'project'` (по умолчанию) | `scope: 'instance'` |
|---|---|---|
| `projectId` в теле | обязателен — **владелец** индекса | для `source.kind:'files'` — **источник корпуса** (чей workspace сканировать); для `source.kind:'facts'` — **не используется** (в тул не передаётся и в запись не пишется) |
| права на проект | `write` — проверяются **на границе** | **не применяются**: операция инстансная (в managed портал и так под ADMIN) |
| workspace проекта | обязателен при `source.kind:'files'` | обязателен при `source.kind:'files'` (источник корпуса) |
| параметр `scope` тула | не передаётся (дефолт плагина — `project`) | `scope: 'instance'` |

Правила:

- **`scope` не задан → `'project'`** (прежнее поведение); неизвестное значение
  (в теле или в query) → 400 `VALIDATION_ERROR`;
- **список**: `GET /api/v2/memory/indexes?scope=` — фильтр области видимости
  (`project`|`instance`; `all`/пусто — без фильтра). Фильтр `projectId` работает
  как раньше: у инстансного индекса с source-проектом он тоже совпадёт
  (осознанно: `projectId` инстансного индекса — это **источник корпуса**, а не
  область видимости; область видимости фильтруется отдельным `scope`);
- **пересборка/удаление**: у инстансного индекса права проекта **не
  проверяются**, а проект резолвится только как источник корпуса
  (`source.kind:'files'` и заданный `projectId`) — 404 `PROJECT_NOT_FOUND` /
  400 `MEMORY_WORKSPACE_REQUIRED`, но **без** проверки прав; у проектного —
  всё как прежде;
- **инстансные индексы создаёт только портал** (в managed — ADMIN, guard
  роли): тул плагина принимает `scope:'instance'` только для служебного вызова
  портала (`sessionId: 'system:memory-portal:<uuid>'`), обычный агентский вызов
  инстансный индекс не создаёт.

**Секреты и egress.** Портал **не маскирует** содержимое индексов: обфускации при
индексации нет (обоснование и меры — [docs/MEMORY.md](./MEMORY.md) §5). Текст чанков уходит
провайдеру эмбеддингов как есть, а найденные фрагменты — в LLM; поэтому индексировать стоит только
каталоги без чувствительного текста. Факты же защищены на **записи**: текст обфусцируется (значения —
плейсхолдерами), а паттерн секрета даёт отказ `MEMORY_SECRET_REJECTED` (ADR-160 §5).
Из корпуса **всегда** исключаются каталоги и файлы секретов — политика ядра
`engine/security/secret-files.ts` (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`,
`.terraform`, `.gcloud`, `secrets`; `.env*`, `credentials*.json`,
`secret(s).json|yaml|yml`, `service-account*.json`, `id_rsa|ed25519|ecdsa|dsa*`,
`*.pem|key|p12|pfx|jks|keystore|ppk|kdbx`, `*.tfstate*`); отключить исключения
нельзя. Рекомендация — **локальные** эмбеддинги (`plugins.embeddingProvider=ollama`):
тогда корпус не покидает хост. Модели, размерность и латентность —
[docs/MEMORY.md](./MEMORY.md) §12.3; смена модели помечает индексы `stale`
(пересборка — `POST /memory/indexes/:id/rebuild`).

| Метод | Путь | Сборка | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/memory/status` | оба | Состояние портала: `{provider:{id,mode,active}, readiness, namespace, facts:{total,active}, indexes:{total,ready,stale,failed,building}}`. `provider.id` = namespace (`plugin:<провайдер>`), `provider.mode` = `inline` (плагин памяти по дизайну `inline`) или `null`, `provider.active` — активен ли выбранный провайдер (политика: `?provider=` → `project.memory.provider` → `plugins.memory.defaultProvider`). `readiness`: `ready` (сервис доступен, нет проблемных индексов) / `degraded` (есть индексы `failed`/`stale`) / `unavailable` (провода нет/провайдер не активен — ответ **200**, портал показывает «память недоступна»). Счётчики — через порты (`count` фактов, выборка индексов) |
| GET | `/api/v2/memory/providers` | оба | ADR-160: активные провайдеры памяти и `missing`. `{providers:[{name, title?, description?, capabilities, version, trustLevel?}], missing:[…]}` — из реестра активных плагинов с `provides.memory`; `missing` — имена из `project.memory.provider` проектов инстанса, которых нет среди активных (висячая ссылка не чистится автоматически) |
| GET | `/api/v2/memory/providers/:name/stats` | оба | ADR-160: статистика провайдера по namespace. Query `projectId?` → `{provider, namespace, projectId, facts:{total, byStatus, byAudience, byScope}, indexes:{total, byState, byScope:{project, instance}}}`. `indexes.byScope` — разбивка индексов по областям видимости (`project`/`instance`). С `projectId` — только видимое в проекте (факты: `projectId` матч / `scope:'projects'` содержит `projectId` / `instance`; индексы: `projectId` матч либо `scope:'instance'`); без него — инстансные агрегаты. Неизвестный/неактивный провайдер → 404 `MEMORY_PROVIDER_NOT_FOUND` |
| DELETE | `/api/v2/memory/providers/:name/data` | оба | ADR-160: очистка данных провайдера. `?projectId=` (факты и индексы этого проекта) **или** `?scope=instance` (вся память провайдера, включая инстансные факты и индексы с чанками) → `{provider, projectId, deletedFacts, deletedIndexes}`. Ни то, ни другое → 400 `VALIDATION_ERROR`; оба сразу или неизвестный `scope` → 400 `VALIDATION_ERROR`; нет проекта → 404 `PROJECT_NOT_FOUND`. Аудит: scope `memory`, `action:'clear'` (проект) / `'purge'` (инстанс) — в записи `{provider, projectId, deletedFacts, deletedIndexes}`, без текстов и значений |
| GET | `/api/v2/memory/facts` | оба | Страница фактов: `{items, total, limit, offset}`. Параметры: `query` (подстрока по `text`, регистронезависимо; ищется **в памяти** после выборки), `kind`, `status` (`candidate`\|`active`\|`superseded`\|`retracted`\|`all`; по умолчанию `active`), `projectId` — факты, **видимые в проекте** (project-матч / `scope:'projects'` содержит `projectId` / `scope:'instance'` — общее правило `factVisibleInProject`, `core/src/memory/fact-visibility.ts`, как в `GET /memory/providers/:name/stats`), **`audience`** (`agent`\|`shared`), **`scope`** — значение или список через запятую (`project\|projects\|instance`, напр. `scope=project,projects`), **`ids`** — список id через запятую (фильтр по точному набору; пустой список — без фильтра), **`agentRole`**, **`tags`** (через запятую; факт проходит, если содержит **каждый** из перечисленных), `limit` (1..200, по умолчанию 50), `offset` (≥ 0, по умолчанию 0). `total` — число записей **под фильтрами** (не длина страницы; видимость в проекте, `ids` и список `scope` считаются в памяти). Мусор в параметрах (в т.ч. невалидные `audience`/`scope`/`tags`) → 400 `VALIDATION_ERROR` |
| GET | `/api/v2/memory/facts/:id` | оба | Факт по id (`MemoryFactRecord` как есть); нет факта (или он чужого namespace) → 404 `MEMORY_FACT_NOT_FOUND` |
| PATCH | `/api/v2/memory/facts/:id` | оба | ADR-160: правка видимости факта. Тело строго `{audience?, scope?, projectIds?, tags?}` (пустое тело или лишние поля → 400 `VALIDATION_ERROR`); `audience` — `agent`\|`shared`, `scope` — `project`\|`projects`\|`instance`, `scope:'projects'` требует непустого `projectIds` (править `projectIds` можно только у факта со `scope:'projects'`), `audience:'agent'` допустим только у факта с `agentRole`; теги нормализуются (`[a-z0-9][a-z0-9._-]*`, ≤ 32, ≤ 8). → 200 обновлённый факт; нет факта/чужой namespace → 404 `MEMORY_FACT_NOT_FOUND`; не владелец проекта и не `ADMIN` → 403; `instance`/межпроектные факты — только `ADMIN` |
| GET | `/api/v2/memory/indexes` | оба | Страница индексов: `{items, total}` — записи `MemoryIndexRecord` **без чанков** (чанки — отдельный порт). Параметры: `projectId`, `state` (`building`\|`ready`\|`stale`\|`failed`\|`all`; по умолчанию `all`), `scope` (`project`\|`instance`\|`all`; по умолчанию `all` — без фильтра). Мусор в `state`/`scope` → 400 `VALIDATION_ERROR` |
| PATCH | `/api/v2/memory/indexes/:id` | оба | Тело `{enabled:boolean}` → 200 `{index}`: включить/выключить **проектный** индекс (не участвует в recall/search, остаётся в списке). `scope:'instance'` — 409 `MEMORY_INDEX_NOT_TOGGLEABLE` (общий индекс не отключается); нет индекса/чужой namespace → 404; не boolean → 400 `VALIDATION_ERROR` |
| POST | `/api/v2/memory/indexes` | оба | Создание индекса: тело `{name?, source?:{kind:'files'\|'facts', filter?}, projectId?, scope?:'project'\|'instance', force?}` → **202** `{index, message}`. `scope` не задан → `'project'` (прежнее поведение); `'instance'` — **инстансный** индекс (виден всем на инстансе), права проекта не применяются, а `projectId` для `source.kind:'files'` — источник корпуса (для `'facts'` — не используется). `index` — запись `MemoryIndexRecord` из порта (по `metadata.indexId` тула), если записи ещё нет — `metadata` тула; `index.scope` приходит из порта. `message` — локализованное подтверждение. Границы: проект обязателен (индекс файлов строится в проекте; для `scope:'instance'` — только при `source.kind:'files'`) → 400 `MEMORY_PROJECT_REQUIRED`; нет проекта → 404 `PROJECT_NOT_FOUND`; у проекта нет workspace при `source.kind === 'files'` → 400 `MEMORY_WORKSPACE_REQUIRED`; неизвестный `scope` → 400 `VALIDATION_ERROR`; провайдер недоступен → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422 `MEMORY_INDEX_FAILED` |
| POST | `/api/v2/memory/indexes/:id/rebuild` | оба | Пересборка индекса: тело `{force?}` → **202** `{index}`. Проект и источник индекса берутся **из порта** (клиент их не подменяет). У инстансного индекса (`scope:'instance'`) права проекта **не проверяются**, а проект резолвится только как источник корпуса (`source.kind:'files'`): нет проекта → 404 `PROJECT_NOT_FOUND`, нет workspace → 400 `MEMORY_WORKSPACE_REQUIRED`. Нет индекса (или он чужого namespace) → 404 `MEMORY_INDEX_NOT_FOUND`; провайдер недоступен → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422 `MEMORY_INDEX_FAILED` |
| DELETE | `/api/v2/memory/indexes/:id` | оба | Удаление индекса → **204**. У инстансного индекса (`scope:'instance'`) права проекта **не проверяются**. Нет индекса → 404 `MEMORY_INDEX_NOT_FOUND`; провайдер недоступен → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422 `MEMORY_INDEX_FAILED` |
| POST | `/api/v2/memory/consolidate` | оба | Консолидация фактов: тело `{projectId?, threshold?, dryRun?}` → **200** `{report, message}`. `report` = `{clusters, superseded, kept, items}` — число кластеров, число вытесненных фактов, число канонов и состав кластеров (`items`: `{keptId, supersededIds, similarity}` на кластер). `threshold` — порог косинуса сходства (0.5..0.99), вне диапазона → 400 `VALIDATION_ERROR`; `dryRun` — прогон без записи (решает плагин). `projectId` — проект, чьи факты консолидируются; без него — факты инстанса; нет такого проекта → 404 `PROJECT_NOT_FOUND`. Workspace проекта **не требуется** (консолидация идёт по фактам). Провайдер недоступен → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422 `MEMORY_CONSOLIDATION_FAILED` (машинный код тула — в `error.details.code`) |
| GET | `/api/v2/memory/graph` | оба | Чтение графа памяти: query `entity?` (сущность-старт обхода; не задана или пустая — «весь граф»), `depth?` (1..3, по умолчанию 1), `limit?` (1..200, по умолчанию 100), `projectId?` (скоуп графа) → **200** `{nodes, edges, stats}`. `nodes` — `{id, kind:'entity'\|'fact', name?, factId?, text?, entity?}`, `edges` — `{from, to, relation?}`, `stats` — `{entities, facts, edges}`. Мусор в `depth`/`limit` → 400 `VALIDATION_ERROR`; нет такого проекта → 404 `PROJECT_NOT_FOUND`; провайдер недоступен → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422 `MEMORY_GRAPH_FAILED` (машинный код тула — в `error.details.code`) |

**Мутации: портал → админ-тул плагина через реестр.** Логика индекса
принадлежит **плагину** (PROP-047 §3: ядро владеет данными, плагин — логикой),
поэтому портал **не пишет в порт индексов напрямую**: он проверяет границы
(проект, workspace, доступность провайдера, права) и вызывает **админ-тул
плагина памяти** `plugin_synth_memory_index`
(`pluginToolFullName('<провайдер>', 'index')`, ADR-090/ADR-160) через
реестр тулов — `executeToolDef` (`engine/tools/tool-execution.ts`). Тул —
**единственный владелец логики индекса**: создание, пересборка и удаление
делает он, портал отвечает только за HTTP-контракт.

| Параметр тула | Значение |
|---|---|
| `action` | `create` \| `rebuild` \| `delete` |
| `indexId` | id индекса (`rebuild`/`delete`) |
| `name` | имя индекса (`create`, по умолчанию `project` — на стороне плагина) |
| `source` | `{kind:'files'\|'facts', filter?}` (`create`, по умолчанию `files`) |
| `projectId` | проект-владелец индекса (для `scope:'instance'` — источник корпуса; для `source.kind:'facts'` инстансного индекса — не передаётся) |
| `scope` | `instance` — инстансный индекс (`create`); для проектных индексов не передаётся (дефолт плагина — `project`). Плагин принимает его **только** для служебного вызова портала (`sessionId: 'system:memory-portal:<uuid>'`) |
| `force` | принудительная пересборка (`rebuild`) |

Контекст вызова (sessionId/messageId/workingDir) создаёт **вызывающая
сторона** (`mount-routes`): у портала нет сессии, это служебный вызов инстанса
(`system:memory-portal:<uuid>`). `workingDir` — **рабочий каталог проекта**
(`project.workspace`, ADR-075); для источника `facts` без workspace — каталог
данных инстанса. Провайдер недоступен, если инвокер не сконфигурирован или
плагин памяти не активен в процессе (`PluginHost.isActive`) — тогда мутации
отвечают 409, а чтение работает как раньше. Текст ошибки тула (`isError`)
возвращается в 422 `MEMORY_INDEX_FAILED`; внутренние пути (каталог данных,
рабочий каталог) в нём маскируются.

**Консолидация фактов.** Консолидация (PROP-047 §2.1) — тоже **логика
плагина**: портал не считает кластеры сам, а вызывает админ-тул плагина
памяти `plugin_synth_memory_consolidate`
(`pluginToolFullName('<провайдер>', 'consolidate')`, ADR-090/ADR-160)
тем же способом, что и мутации индексов. Плагин группирует факты в
**кластеры по косинусу сходства** эмбеддингов, в каждом кластере выбирает
**канон** (факт-эталон) и помечает остальные факты как `superseded` —
заменённые каноном дубликаты; отчёт — число кластеров, число заменённых
фактов, число канонов и состав каждого кластера
(`items: [{keptId, supersededIds, similarity}]`). Порог сходства задаёт
клиент (`threshold`, 0.5..0.99; по умолчанию — на стороне плагина), `dryRun`
прогоняет консолидацию **без записи** (только отчёт). В отличие от сборки
индекса операция **синхронная**: ответ 200 с отчётом, а не 202. Проект
опционален (`projectId` — консолидируются факты конкретного проекта, иначе
инстанса); **workspace не нужен** — консолидация идёт по фактам, а рабочий
каталог вызова равен workspace проекта, если он есть, иначе каталогу данных
инстанса. Провал тула → 422 `MEMORY_CONSOLIDATION_FAILED`, его машинный код
(напр. `plugin.embedding_not_configured`) — в `error.details.code`.

**Чтение графа памяти.** Граф (PROP-047 §2.1, М5) — тоже **логика плагина**:
сущности и их со-встречаемости плагин извлекает из текста фактов сам (ядро IR
графа не строит). Поэтому портал вызывает админ-тул плагина памяти
`plugin_synth_memory_graph`
(`pluginToolFullName('<провайдер>', 'graph')`, ADR-090/ADR-160) тем же
способом, что и мутации индексов и консолидация: guard — **тот же**, что у
чтения (managed — ADMIN); недоступный провайдер (инвокер не задан или плагин не
активен) → 409 `MEMORY_PROVIDER_UNAVAILABLE`; провал тула → 422
`MEMORY_GRAPH_FAILED` (его машинный код — в `error.details.code`, внутренние
пути в тексте маскируются).

Граф собирается из упоминаний сущностей в фактах памяти: `[[сущность]]` — сущность
(узел `kind:'entity'`), `[[сущность|связь]]` — сущность с типом связи (ребро
`relation`); факт, в котором встретились сущности, — узел `kind:'fact'`, а
со-встречаемость двух сущностей в одном факте — ребро между ними. Ответ:
узлы (`nodes`), со-встречаемости (`edges`) и счётчики (`stats`). Форма ответа
нормализуется порталом: недоверенные метаданные тула не ломают
`{nodes, edges, stats}` (узел без `id`/с неизвестным `kind` и ребро без
`from`/`to` отбрасываются), а счётчики считаются **по нормализованным** узлам и
рёбрам — ответ плагина не может разойтись с формой графа.

Параметры: `entity` — сущность-старт обхода (не задана или пустая — «весь
граф»; непустая строка длиной до 200 символов, длиннее → 400
`VALIDATION_ERROR`); `depth` — глубина обхода (1 — сама сущность, 2 — её связи,
3 — связи связей; 1..3, по умолчанию 1); `limit` — потолок узлов ответа (1..200,
по умолчанию 100). Скоуп — `projectId` (необязательный): проект должен
существовать (нет такого → 404 `PROJECT_NOT_FOUND`), рабочий каталог вызова =
workspace проекта, иначе каталог данных инстанса (граф читается и без
workspace). Скоуп проекта уходит в **контекст вызова** тула (`projectId`),
а не в его параметры: контракт тула — `entity`/`depth`/`limit`.

**Коды ошибок:** `VALIDATION_ERROR` (400), `MEMORY_PROJECT_REQUIRED` (400),
`MEMORY_WORKSPACE_REQUIRED` (400), `PROJECT_NOT_FOUND` (404),
`MEMORY_FACT_NOT_FOUND` (404), `MEMORY_INDEX_NOT_FOUND` (404),
`MEMORY_PROVIDER_NOT_FOUND` (404), `MEMORY_PROVIDER_UNAVAILABLE` (409),
`MEMORY_INDEX_FAILED` (422), `MEMORY_CONSOLIDATION_FAILED` (422),
`MEMORY_GRAPH_FAILED` (422), `MEMORY_UNAVAILABLE` (503).

**Аудит и события (ADR-160).** Очистка данных провайдера пишет запись security-аудита
`scope: 'memory'` (`SECURITY_AUDIT_SCOPES`), действие `clear` (проект) или `purge` (инстанс); в записи —
`{provider, projectId, deletedFacts, deletedIndexes}` — ни текстов фактов, ни значений, ни путей
(инвариант 13); ошибка журнала не отменяет очистку. Событие `memory.updated` (инстансный канал) с
ADR-160 несёт `provider` — имя провайдера, чьи данные изменились.

**Пример.**

```bash
# Статус портала памяти.
curl http://localhost:5000/api/v2/memory/status -H 'Authorization: Bearer admin-key-123'

# Активные провайдеры памяти и висячие имена (= missing).
curl http://localhost:5000/api/v2/memory/providers -H 'Authorization: Bearer admin-key-123'

# Статистика провайдера в скоупе проекта (без projectId — агрегаты инстанса).
curl 'http://localhost:5000/api/v2/memory/providers/synth-memory/stats?projectId=prj_1' \
  -H 'Authorization: Bearer admin-key-123'

# Очистка данных провайдера в проекте (владелец проекта / ADMIN) — аудит memory/clear.
curl -X DELETE 'http://localhost:5000/api/v2/memory/providers/synth-memory/data?projectId=prj_1' \
  -H 'Authorization: Bearer admin-key-123'

# Активные факты с поиском по подстроке.
curl 'http://localhost:5000/api/v2/memory/facts?status=all&query=fleet&limit=20' \
  -H 'Authorization: Bearer admin-key-123'

# Фильтры скоупа: shared-факты скоупа instance с тегом deploy.
curl 'http://localhost:5000/api/v2/memory/facts?audience=shared&scope=instance&tags=deploy' \
  -H 'Authorization: Bearer admin-key-123'

# Правка видимости факта (владелец проекта / ADMIN).
curl -X PATCH http://localhost:5000/api/v2/memory/facts/<factId> \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"scope":"projects","projectIds":["prj_1","prj_2"],"tags":["deploy"]}'

# Индексы, требующие пересборки.
curl 'http://localhost:5000/api/v2/memory/indexes?state=stale' \
  -H 'Authorization: Bearer admin-key-123'

# Создать индекс файлов проекта (202 → {index, message}).
curl -X POST http://localhost:5000/api/v2/memory/indexes \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"projectId":"prj_1","name":"docs","source":{"kind":"files","filter":"**/*.md"}}'

# Инстансный индекс по фактам памяти — виден всем на инстансе (202).
curl -X POST http://localhost:5000/api/v2/memory/indexes \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"scope":"instance","name":"global-facts","source":{"kind":"facts"}}'

# Только инстансные индексы.
curl 'http://localhost:5000/api/v2/memory/indexes?scope=instance' \
  -H 'Authorization: Bearer admin-key-123'

# Пересобрать индекс (202) и удалить его (204).
curl -X POST http://localhost:5000/api/v2/memory/indexes/<indexId>/rebuild \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"force":true}'
curl -X DELETE http://localhost:5000/api/v2/memory/indexes/<indexId> \
  -H 'Authorization: Bearer admin-key-123'

# Консолидация фактов проекта в dry-run (200 → {report, message}).
curl -X POST http://localhost:5000/api/v2/memory/consolidate \
  -H 'Authorization: Bearer admin-key-123' -H 'Content-Type: application/json' \
  -d '{"projectId":"prj_1","threshold":0.85,"dryRun":true}'

# Граф памяти: сущность и её связи (200 → {nodes, edges, stats}).
curl 'http://localhost:5000/api/v2/memory/graph?entity=Fleet&depth=2&limit=50' \
  -H 'Authorization: Bearer admin-key-123'
```

### 5.39 Фоновые прогоны — `/api/v2/processes` (оба, ADR-111/PROP-097)

Единый реестр фоновой работы ([ADR-111](./arch_decisions/adr-111-background-subagent-sessions.md),
PROP-096/PROP-097): два вида прогонов — `subagent` (фоновая дочерняя сессия
саб-агента, `task({background: true})`) и `process` (фоновая шелл-команда,
`execute_shell({background: true})`). Запись реестра персистентна (порт
`BackgroundRunRepository`, ADR-096), поэтому состояние прогона переживает
реконнект UI и рестарт сервиса; «живые» хэндлы отмены живут в памяти процесса
(после рестарта записи `running` становятся `orphaned`).

Фабрика `createProcessRoutes` — общая для core и backend; managed передаёт
правило доступа по проекту (`packages/backend/src/routes/processes.ts`).

**Лимиты сессии (`background.*`).** Проверяются при регистрации прогона и считаются
только по **живым** (`running`) записям: `maxSubagentsPerSession`/`maxProcessesPerSession` —
по своему виду работы, `maxRunsPerSession` — общий потолок одновременно идущих
прогонов обоих видов. Терминальные записи — история реестра (её чистит retention,
`background.retentionDays`) — лимитом **не** считаются, поэтому завершённые прогоны
не блокируют новые запуски. Превышение → `background_limit_exceeded` (ошибка тула,
ход не падает; в detach — код `BACKGROUND_LIMIT` в `failed[]`).

**Detached-прогоны.** Список и детали показывают и прогоны, переведённые в фон **посреди
хода** (`POST /api/v2/sessions/:id/background`, ADR-111 §detach): у них тот же вид
(`kind: 'subagent'`/`'process'`), тот же реестр и то же уведомление родителя о завершении.
Detached-процесс появляется в реестре **двумя** событиями канала сессии: `process.started`
(публикует реестр — по нему UI создаёт запись) и `process.detached` (семантика «прогон был
блокирующим и отвязан посреди хода»; `{session_id, kind:'process', id, process_id,
background_run_id, title?}`). `POST /:id/stop` работает для них как для любого фонового прогона — это **единственный**
способ их остановить (отмена родительской сессии их не касается); `GET /:id/logs` доступен
для `kind: 'process'` с момента detach. Процесс при detach **не перезапускается**, и лог
не начинается «с середины»: foreground-команда с первой секунды пишет tee в
`processes/live/<processId>.log`, `adopt` забирает тот же файл (`record.logPath`) —
префикс не копируется. Если живой лог почему-то не завели (fail-open), префикс —
накопленный тулом вывод (`bufferedStdout`/`bufferedStderr`), дописанный первым.
У detach-прогонов **нет потоковых файлов**: только общий лог.

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/processes` | оба | auth | Список прогонов — страница `{runs, total, offset, limit, next_offset}`; фильтры `sessionId`/`projectId`/`kind` (`subagent`/`process`)/`status` (`running`/`completed`/`failed`/`cancelled`/`orphaned`), пагинация `limit` (по умолчанию 50, максимум 200) и `offset` (по умолчанию 0; нечисловой/отрицательный → 400 `VALIDATION_ERROR`); неверный `kind`/`status` → 400 `VALIDATION_ERROR`. `total` — число **видимых** записей (после фильтра доступа), страница режется по видимой выборке; `include=blocking` добавляет к ответу массив `blocking` (см. ниже; блокирующие прогоны не пагинируются); иное значение `include` → 400 `VALIDATION_ERROR`. Выдаются только прогоны сессий, доступных пользователю (владелец/участник проекта; `ADMIN`/`LEAD` — все) |
| GET | `/api/v2/processes/:id` | оба | auth | Прогон `{run}` (запись реестра целиком); прогона нет → 404 `NOT_FOUND`, сессии-владельца нет → 404, нет прав → 403 `FORBIDDEN` |
| GET | `/api/v2/processes/blocking/:id/logs` | оба | auth | Отрезок **живого** лога блокирующего (foreground) прогона — до `adopt`/записи в реестр; форма ответа **та же**, что у `/:id/logs` (`{content, offset, nextOffset, totalBytes, truncated}`), `offset`/`limit` — байты, `limit` по умолчанию и максимум — 256 КиБ. Лога нет (прогон-саб-агент, файл ещё не создан) → 404 `NOT_FOUND`; чужой прогон неотличим от отсутствующего (404) |
| POST | `/api/v2/processes/blocking/:id/stop` | оба | auth (**write**) | Остановить блокирующий прогон → 200 `{stopped:true}`; нет живого хэндла/уже завершён → 409 `CONFLICT`; нет прав `write` на сессию-владельца → 403 `FORBIDDEN`, прогон не виден → 404 |
| GET | `/api/v2/processes/:id/logs` | оба | auth | Отрезок лога фонового процесса `{content, offset, nextOffset, totalBytes, truncated}`; только `kind:'process'` (для `subagent` → 400 `VALIDATION_ERROR`), файла лога нет → 404 `NOT_FOUND`. `offset` — смещение в байтах от начала лога, `limit` — размер выдачи (по умолчанию и максимум — 256 КиБ). `stream` — поток вывода: `combined` (по умолчанию) — общий лог прогона (`processes/<id>.log`, stdout и stderr в порядке прихода), `stdout`/`stderr` — файл потока (`processes/<id>.stdout.log` / `.stderr.log`); иное значение → 400 `VALIDATION_ERROR`, файла потока нет (прогон старше разделения потоков **или это detach-прогон**) → 404 `NOT_FOUND` |
| POST | `/api/v2/processes/:id/stop` | оба | auth (**write**) | Остановить прогон → 200 `{status:'stopping'}` (остановка асинхронная: запрос остановки приходит событием `process.stopped`, итоговый статус — событием `process.exited`); прогон уже не `running` либо идёт в другом процессе (остановить отсюда нельзя) → 409 `CONFLICT` |
| DELETE | `/api/v2/processes/:id` | оба | auth (**write**) | Удалить запись реестра → **204**; прогон ещё `running` → 409 `CONFLICT` |

**Граница доступа (инварианты 16/21).** Право на прогон — это право на его
**сессию-владельца**, и проверяется оно **на границе**, а не в обработчике:
guard резолвит запись реестра и её сессию-владельца **один раз** и кладёт
запись в контекст Hono (`guardedProcess`); в обработчиках проверок доступа
нет — иначе правила разошлись бы. Вид доступа выводится из HTTP-метода
(`read` — чтение, `write` — мутация): участник проекта с ролью просмотра
(`VIEWER`) читает прогон, но **не** может его остановить или удалить
(инвариант 21). Правила ролей managed: владелец сессии; `ADMIN` — сквозной
доступ; `LEAD` — сквозной доступ к содержимому проекта; участник проекта —
`read` любая роль, `write` — `OWNER`/`EDITOR`/`LEAD`/`ADMIN`. В standalone
(core) действует предикат единственного владельца инстанса. Список прогонов
фильтруется по тому же правилу: запись, чью сессию не видно, в выдаче не
появляется вовсе (сессии кэшируются на один запрос, не на процесс — права
меняются, кэш процесса раздавал бы устаревшие решения).

**Блокирующие прогоны (`include=blocking`).** Записи в реестре у прогона,
идущего внутри хода, ещё нет — он не фоновый. Чтобы вкладка «Процессы» видела и
его, `GET /api/v2/processes?include=blocking` добавляет независимый массив
`blocking` к странице прогонов (без `include` — только страница
`{runs, total, offset, limit, next_offset}`, блокирующие не пагинируются; иное значение `include` →
400 `VALIDATION_ERROR`). DTO: `{id, kind: 'process'|'subagent', sessionId,
title?, processId?, childSessionId?, logPath?, startedAt}` — `startedAt` в
ISO-8601, `id` совпадает с `id` прогона в реестре активных хэндлов
(саб-агент — id дочерней сессии, шелл — `processId`). Массив фильтруется по
доступным пользователю сессиям (`read`), чужого прогона в нём нет.
Адресация по id — только через статические `blocking`-маршруты (объявлены
**до** параметрических `/:id`, иначе сегмент `blocking` был бы принят за id
прогона); право проверяется **на границе** по сессии-владельцу, тем же правилом
`read`/`write` (инвариант 16): `VIEWER` читает лог, но остановить не может
(403, инвариант 21). Лог отдаётся по живому пути `processes/live/<processId>.log`
(`ProcessService.readLogAtPath`), формат отрезка — тот же, что у `/:id/logs`.

**Деградированный режим хранилища (ADR-098).** В деградированном режиме
сервисы фоновой работы не создаются — контур `/api/v2/processes` **не
монтируется**, поэтому все эндпоинты раздела отвечают `404` (контура нет).

**События.** Живые изменения приходят в **канале сессии-владельца**
(`process.started`/`process.stopped`/`process.exited`/`process.detached`/`child.*`,
ADR-009/ADR-024; новых транспортных каналов нет) — состав и поля событий — §3.2. Фоновый
саб-агент дополнительно публикует уведомление в историю родителя и ставит
родительский ход в очередь (автоход) — по
[ADR-111](./arch_decisions/adr-111-background-subagent-sessions.md).

**Хранилище.** Реестр — `{dataDir}/processes/registry.json` (ADR-005, атомарная
запись); PostgreSQL — таблица `background_runs` (миграция `021_background_runs`
драйвера `@itphx/synth-storage-postgres`, ADR-097). Логи фоновых процессов —
blob-хранилище (`BlobStore`); предел записи лога — `background.logMaxBytes`
(потолок выдачи за один HTTP-запрос — 256 КиБ, это разные величины).

**Три файла лога прогона.** У фонового процесса, запущенного сразу в фоне
(`execute_shell({background: true})`), **три** файла в blob-хранилище:

| Файл | Содержимое |
|---|---|
| `processes/<id>.log` | **общий** лог: stdout и stderr в порядке прихода чанков (источник «как было») |
| `processes/<id>.stdout.log` | только stdout |
| `processes/<id>.stderr.log` | только stderr |

Разделение по потокам — аддитивно: общий лог и его путь не меняются.
**Detach-прогоны потоковых файлов не имеют** — у них только общий лог
(`record.logPath` = живой лог `processes/live/<processId>.log`), поэтому
`?stream=stdout|stderr` для них отдаёт `404 NOT_FOUND`.
Предел размера (`background.logMaxBytes`) — **свой у каждого файла**: по
превышении прекращается запись именно этого файла (остальные пишутся дальше);
признак усечения общего лога — `metadata.truncated` в записи реестра, потоков —
`metadata.stdout_truncated`/`metadata.stderr_truncated`. Ошибка записи лога не
роняет процесс — это предупреждение в лог. Retention (`background.retentionDays`)
удаляет **все файлы** вместе с записью реестра; «сиротская» очистка
каталога `processes/` не трогает файлы потоков живых (не истёкших) записей, а
живой лог (`processes/live/…`) — **отдельное правило**: сирота удаляется только
если на неё не ссылается ни одна запись реестра **и** файл старше 1 ч
(`LIVE_LOG_ORPHAN_TTL_MS`), иначе прунер снёс бы лог идущей foreground-команды
(записи реестра у неё ещё нет).

Файлы потоков появляются у прогонов, запущенных **после** разделения потоков:
у более старых прогонов их нет, поэтому `GET /:id/logs?stream=stdout|stderr`
для них отдаёт `404 NOT_FOUND` (а `?stream=combined` — общий лог, как раньше).

**UI.** Вкладка «Процессы» правой панели
(`packages/ui/src/components/panels/ProcessesTab.tsx`): секции **блокирующих**
прогонов («Блокирующие саб-агенты»/«Блокирующие процессы» — из
`include=blocking`, карточка: время, «Открыть», «Остановить», «В фон»), затем
«Фоновые саб-агенты» и фоновые процессы (вид, статус, команда/описание, время),
лог фонового процесса (у блокирующего процесса — своя live-вкладка лога),
«Остановить» и удаление записи. Обновление — live-события
`process.*`/`child.*`/`background.auto_detached` плюс периодическое перечитывание
списка, пока вкладка активна; `background.auto_detached` показывает тост
«работа продолжается в фоне».

### 5.40 Worktrees — `/api/v2/projects/:id/worktrees*` (оба, ADR-114)

Вторичные рабочие копии репозитория ([ADR-114](./arch_decisions/adr-114-git-worktrees.md)):
сессия может работать в своём каталоге (`git worktree`), не пересекаясь с
другими сессиями того же проекта. Полный контракт подсистемы —
[docs/WORKTREES.md](./WORKTREES.md); ниже — HTTP-часть.

Фабрика `createProjectRoutes` (core) монтирует контур, когда передан сервис
worktree'ов (`opts.worktrees`); backend добавляет только правила доступа по
проекту. Инвентарь — доменный порт `WorktreeRepository` (ADR-096): файл
`{dataDir}/worktrees.json`, in-memory и PostgreSQL (generic-таблица
`documents`, `kind='worktree'`, без новой миграции).

| Метод | Путь | Сборка | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/projects/:id/worktrees` | оба | право **чтения** проекта | Инвентарь проекта → `200 { worktrees: WorktreeSummary[] }`. Записи — **camelCase**: `id`, `projectId`, `repoPath?`, `directory`, `branch`, `name`, `strategy`, `createdAt`, `updatedAt`, `createdBy?` + вычисляемые `attachedSessionId?` (привязанная живая сессия), `dirty?` (есть незакоммиченные изменения), `exists?` (каталог на месте). Проекта нет → 404 `NOT_FOUND`; нет права чтения → 403 `FORBIDDEN` |
| POST | `/api/v2/projects/:id/worktrees` | оба | право **изменения содержимого** проекта | Создать worktree → `201 { worktree: WorktreeRecord, setup? }`. Тело: `{ branch?, name?, repoPath?, from? }` (все поля необязательные; `name` — slug `^[a-z0-9][a-z0-9._-]{0,63}$`, `branch` — без пробелов/`..`/`~`/`^`/`:`/`?`/`*`/`[`/`\`, `repoPath` — относительный путь без `..`, `from` — база ветки). `setup` присутствует, только если у проекта задан `worktreeSetupScript` (`{ok, exitCode?, error?}`). Ошибки: 400 `VALIDATION_ERROR` (тело), 400 `WORKTREE_NOT_A_REPO` (путь не git-репозиторий или у проекта нет рабочего каталога), 409 `WORKTREE_GIT_FAILED` (команда git/не найдена база ветки), 409 `WORKTREE_PATH_EXISTS` (не нашлось свободного имени каталога) |
| DELETE | `/api/v2/projects/:id/worktrees/:wid` | оба | право **изменения содержимого** проекта | Удалить worktree → **204** (тело пустое). `?force=true` (а также `?force=1`/`?force` без значения) — снять и **незакоммиченные изменения**. Ошибки: 404 `WORKTREE_NOT_FOUND` (записи нет или она чужого проекта — существование не выдаётся), 409 `WORKTREE_DIRTY` (есть незакоммиченные изменения, нужен `force`; в теле — `error.forceRequired: true`), 409 `WORKTREE_BUSY` (к записи привязана живая сессия — даже с `force`: привязку снимает `PATCH` сессии), 409 `WORKTREE_GIT_FAILED` |
| POST | `/api/v2/projects/:id/worktrees/prune` | оба | право **изменения содержимого** проекта | Вычистить осиротевшие записи → `200 { recordsRemoved: number, gitPruned: boolean }`. Тело **опционально**: пустое/отсутствующее — успех; непустое — строгая схема (лишнее поле → 400 `VALIDATION_ERROR`). Удаляются **только записи без каталога** + выполняется `git worktree prune` (`gitPruned: false` — репозиторий недоступен, записи всё равно вычищены); каталоги без записей не трогаются |
| PATCH | `/api/v2/sessions/:id` | оба | доступ к сессии по prefix-guard'у (§5.5) | Привязка сессии к worktree: поле `worktreeId: string \| null` (`null` — снять привязку). В ответе — обновлённая сессия, поле `worktree` — **snake_case**-снимок привязки `{ worktree_id, project_id, repo_path, directory, branch }` либо `null`. Ошибки: 400 `VALIDATION_ERROR` (`worktreeId` — не строка и не `null`; у сессии нет проекта; привязка недоступна в этом инстансе), 404 `WORKTREE_NOT_FOUND` (записи нет в проекте сессии), 409 `WORKTREE_DIRECTORY_MISSING` (каталога привязываемого worktree нет на диске), 404 `NOT_FOUND` (сессии нет/нет доступа — решает prefix-guard) |

**Права (инвариант 21).** Чтение инвентаря — право **чтения** проекта
(`canReadProject`: владелец, любой участник, `LEAD`, `ADMIN`); мутации
(`POST`/`DELETE`/`prune`) — право **изменения содержимого** (`canEditProjectContent`:
`OWNER`, `EDITOR`, `LEAD`, `ADMIN`); `VIEWER` читает, но получает **403
`FORBIDDEN`** на мутации. `ADMIN`/`LEAD` — сквозной доступ. В standalone
(core) ролевых проверок нет (любой аутентифицированный). Проверка доступа —
**на границе** (инвариант 16), в обработчиках её нет. Матрица доступа
(владелец/`EDITOR`/`VIEWER`/`ADMIN`/`LEAD`/посторонний) — тест
`packages/backend/src/routes/worktree-access-matrix.test.ts`: проверяет
production-модуль и снимает перечень маршрутов со **смонтированного** приложения
(появился `:id`-маршрут — тест красный).

**Событие.** Изменение инвентаря публикуется событием `worktree.updated` в
**канал проекта** `project:<id>` (ADR-162; инвентарь — ресурс проекта, а не одной сессии):
payload — **snake_case** `{ project_id, worktree_id?, action }`, где `action` ∈
`created | removed | pruned | attached | detached`. Создание и удаление worktree
меняют файлы на диске — дополнительно публикуется `fs.changed { scope: 'all' }`
(ADR-024/ADR-089). Новых транспортных каналов нет.

**Прочее.** Осиротевшие записи (каталог исчез) чистятся **при старте процесса**
(sweep, ADR-114 §7.4) и `prune` проекта; UI-поведение —
[docs/WORKTREES.md](./WORKTREES.md) §9. Рабочий каталог сессии (worktree) читают тулы,
терминалы, инструкции `AGENTS.md`, `@file`, `/sessions/:id/files`, ФС-роуты `/api/v2/fs/*` с
`session_id` (§5.12) и файловые вкладки UI; git HTTP-роуты, дерево «Файлы» левой панели и
пайплайны — от `project.workspace` (перечень — [docs/WORKTREES.md](./WORKTREES.md) §3.6).

### 5.41 Исполнение: профили и пулы — `/api/v2/execution` (оба, ADR-135 Ф6b-1)

Диагностика подсистемы исполнения агентских команд (`execution.*` — параметр
запуска, инвариант 24) и управление динамическими пулами provisioner'а
(`provider: http`). Фабрика — `createExecutionRoutes` (core), backend монтирует
её и передаёт RBAC/`t()` через `opts`. Одна реализация на standalone и managed.

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/execution/profiles` | любой аутентифицированный (core — `requireAuth`) | Эффективная конфигурация → `200 { provider, pooling, defaultProfile, profiles, browserProfiles, browserDefaultProfile, details }`. `provider` ∈ `inline`\|`static`\|`http` (`inline` — секции `execution` нет), `pooling` ∈ `instance`\|`project`\|`session`, `profiles` — имена известных **exec**-профилей (профиль по умолчанию входит всегда; у `inline` — `[]`; имена браузерных профилей **не входят**), `browserProfiles` — каталог **браузерных** профилей (аддитивно; пусто в конфигурации → `[browserDefaultProfile]`, у `inline` — `[]`), `browserDefaultProfile` — браузерный профиль инстанса (`execution.remote.browserProfile`). `details` (аддитивно) — метаданные профилей: `{name, description?, image?, network?, resources?, runtimeClass?, mcpServers?}`; `mcpServers` — только имена, без env/команд; `http` — из `GET /v1/profiles` provisioner'а, `static` — из `execution.remote.profiles` (описание/образ/сеть/ресурсы/runtimeClass/имена MCP; незаданные поля отсутствуют), `inline` — `[]`; недоступность provisioner'а даёт `details: []` и **не** превращает каталог в `503` (имена остаются в `profiles`). Каталог нужен в настройках проекта — его читает и владелец проекта с ролью `USER`, поэтому роль не проверяется |
| GET | `/api/v2/execution/pools` | `ADMIN`\|`LEAD` (core — `requireAuth`) | Список пулов → `200 { provider, pools: PoolInfo[] }`. `http` — `GET /v1/pools` провайдера; `static` — профили конфигурации как `{profile, state:'configured'}`; `inline` — `pools: []`. `PoolInfo` = `{key?, profile, state, createdAt?, lastUsedAt?}`, `state` ∈ `configured`\|`ready`\|`draining` (**без** адреса пула и токена) |
| POST | `/api/v2/execution/pools/:key/drain` | `ADMIN` | Слить пул → `202 {ok:true}`. `:key` — канонический ключ пула (`instance:<class>:<profile>`, `project:<id>:<class>:<profile>`, `session:<id>:<class>:<profile>`), в URL — URL-encoded. `drain` — best-effort: `202` подтверждает приём, фактическое снятие идёт у provisioner'а. Ключ, которого нет в реестре провайдера → `404 NOT_FOUND`; реестр недоступен (нет `list`) — проверка пропускается |
| DELETE | `/api/v2/execution/pools/:key` | `ADMIN` | Удалить пул → `202 {ok:true}`. **Идемпотентно**: повторный `DELETE` (в т.ч. по уже удалённому по idle-таймауту пулу) — тоже `202` |
| POST | `/api/v2/execution/images/warm` | `ADMIN` | Прогреть образы на нодах: тело `{images: string[]}` (1..20 docker-ref). Provisioner создаёт DaemonSet на каждый образ, ждёт готовности и удаляет его → `200 {results:[{image,ok,nodes,error?}]}`. Только `provider: kubernetes`; `static`/нет провайдера → `501 EXECUTION_PROVIDER_UNAVAILABLE`; недоступность provisioner'а → `503`; невалидный образ/пусто/>20 → `400 VALIDATION_ERROR` |

**Браузерный контур профилей (ADR-135 п. 10).** Браузерные имена — отдельный каталог
(`execution.remote.browserProfiles`; пусто → `[browserProfile]`): они не входят в `profiles`
(exec) и не принимаются в `executor_profile`/`project.executor.profile`/`settings.executorProfile`,
а exec-имена — в браузерные поля. Валидация браузерных полей — по `browserProfiles`
(400 `VALIDATION_ERROR`, текст «Профиль браузера не найден: …»): DTO агента —
`browser_profile`/`allowed_browser_profiles` (`POST /api/v2/agents`), проекта —
`executor.browserProfile`/`executor.allowedBrowserProfiles` (`PUT /api/v2/projects/:id`),
сессии — `settings.browserProfile` (`PATCH /api/v2/sessions/:id`; `''` — сброс). Эффективный
профиль браузерного пула: сессия → агент → проект → `browserProfile` инстанса; потолки —
пересечение `allowedBrowserProfiles` проекта и агента (непустой список обязателен для кандидата).
UI: админка «Агенты», вкладки «Проект»/«Сессия»; при `provider: inline` поля скрыты/не применимы.

**Метаданные профилей (`details`).** Аддитивное поле `GET /api/v2/execution/profiles`
отвечает на вопрос «что за профиль»: образ, сетевой класс (`none`/`restricted`/`full`),
ресурсы (`requests`/`limits`), `runtimeClass`, описание и **имена** MCP-серверов.
Env профиля, команды/аргументы/env MCP-серверов, адреса и токены пулов в ответ не
попадают (инвариант 13). Источник — `GET /v1/profiles` provisioner'а (`http`)
либо каталог `execution.remote.profiles` (`static`: `description`, `image`,
`network`, `resources`, `runtimeClass`, имена `mcpServers`); при недоступном
provisioner'е `details: []`, а `profiles` остаётся полным (ошибки нет). UI админ-раздела «Исполнение» рисует по
`details` карточки, неизвестные поля — «—»; профили без деталей показываются
именами.

**Коды ошибок.** `400 VALIDATION_ERROR` — ключ пула не соответствует формату;
`404 NOT_FOUND` — пул неизвестен реестру провайдера; `503
EXECUTION_PROVIDER_UNAVAILABLE` — провайдера пулов нет (`static`/`inline` — пулов
с жизненным циклом не существует), он не умеет запрошенную операцию или
provisioner недоступен. Ошибки — единый формат API v2 `{error:{code,message}}`.

**RBAC.** Каталог профилей читает **любой аутентифицированный**: профиль
выбирается в настройках проекта, а владелец проекта может быть с ролью `USER`.
Список пулов и мутации — административные (обзор инстанса и управление
ресурсами provisioner'а): пулы — `ADMIN`|`LEAD`, `drain`/`release` — `ADMIN`.

**Секреты (инвариант 13).** Ни адрес пула/исполнителя, ни токен (пула,
исполнителя, provisioner'а) в ответы не попадают: DTO содержит только ключ,
профиль, состояние и метки времени. Токен provisioner'а читается внутри
`HttpExecutionPoolProvider` и в тексты ошибок не идёт.

**Пулы только у `provider: http`.** При `static` адресация идёт по профилю
(ключа пула нет), при `inline` исполнение происходит в процессе — `drain` и
`release` в этих режимах отвечают `503`. При `provider: http` и
`pooling: instance` пулы видны (единственный пул инстанса), а ключи
проектов/сессий отсутствуют.

**Прочее.** Состояние — локальное для процесса (гибрид не проксирует: это
конфигурация и пулы **этого** инстанса); `execution.*` меняется только
рестартом (инвариант 24), поэтому отдельного `PUT` у контура нет.

### 5.42 Каталог профилей исполнения — `/api/v2/settings/execution` (оба, ADR-135 п. 11)

Каталог профилей исполнения и дефолты — **backend-owned runtime-секция**
(управляет только ADMIN): `GET/PUT/DELETE /api/v2/settings/execution`. В отличие от
конфиг-секции `execution.*`, её пишет админка, но секция по-прежнему **параметр
запуска** (инвариант 24) — изменение требует рестарта.

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/settings/execution` | ADMIN (core — `requireAuth`) | `{saved, running, restartRequired, effective, defaults, profileOrigins, isOverridden}`. `saved` — сохранённая runtime-секция (`null` — не задана); `running` — секция, с которой **работает процесс** (config + runtime на старте); `restartRequired` — вычисленный (отпечаток «сохранено» ≠ «работает»); `effective`/`defaults` — аддитивно: эффективная секция «после сохранения» и config-уровень (без runtime) |
| PUT | `/api/v2/settings/execution` | ADMIN (core — `requireAuth`) | Сохранить runtime-секцию `{execution:{defaultProfile?,browserProfile?,browserProfiles?,pooling?,fallback?,profiles?}}` (принимается и сама секция без обёртки). Валидация: `defaultProfile` есть в эффективном каталоге; `browserProfiles` ⊆ каталога; `browserProfile` ∈ `browserProfiles` (если список задан) либо в каталоге; у каждого runtime-override задан `image` или `url`; `disabledProfiles` — только имена config-базы, не дефолты; неизвестное поле → `400 VALIDATION_ERROR`. **Runtime-каталог — merge**: эффективный каталог = `config.profiles + runtime.profiles (override) − disabledProfiles`; config/Helm-профили не удаляются, только отключаются, runtime-профили удаляются удалением из `profiles`. Приоритет: env/CLI > runtime > `config.yaml`. Секция **без секретов** (`env` — переменные пула, не пароли). **Live не применяет** (нужен рестарт) → `{saved, running, restartRequired, effective, defaults, profileOrigins, isOverridden:true}` |
| DELETE | `/api/v2/settings/execution` | ADMIN (core — `requireAuth`) | Сбросить runtime-секцию (вернуться к каталогу `config.yaml`/env) → `{saved:null, running, restartRequired, effective, defaults, isOverridden:false}` |

**Схема секции.** `defaultProfile` (строка), `browserProfile` (строка),
`browserProfiles` (string[]), `pooling` (`instance`|`project`|`session`), `fallback`
(`instance`|`fail`), `profiles` — карта `имя → { description? (≤200), image?, url?,
network? (`none`|`restricted`|`full`), resources? ({requests,limits}.{cpu,memory}),
runtimeClass?, readOnlyRootFilesystem?, env?, mcpServers? (только имена) }`. Неизвестные
поля отвергаются.

**Применение.** Runtime-секция применяется на старте процесса (порты пулов и роутер
создаются на старте), поэтому API честно отдаёт `restartRequired`; до рестарта
`GET /api/v2/execution/profiles` отдаёт **работающий** каталог. Общий адрес секции
(`execution.remote.url`) и режим (`execution.mode`) остаются config/env-уровня —
instance-пул берёт адрес оттуда.

### 5.43 Терминалы — `/api/v2/terminals` (оба, ADR-132)

Интерактивные терминалы (PTY-сессии, [ADR-132](./arch_decisions/adr-132-ui-terminal.md)).
Терминал **принадлежит проекту**; привязка к сессии — необязательная. PTY
поднимается на точке исполнения (порт исполнения, ADR-077) — там же, где идут
команды: порт терминала выбирается **тем же** роутером, что и порт тулов
(`executionRouter.portFor`: профиль по binding'у `сессия → агент → проект →
дефолт`, область пула `projectId`/`sessionId`, `workspaceSubPath` — ADR-135).

**Реестр терминалов — в памяти процесса**, но его содержимое переживает
рестарт ядра: сервис пишет **снимок** терминала в blob-хранилище
(`terminals/<id>/meta.json` — запись реестра + признак `runningAtSave`,
`terminals/<id>/output.txt` — хвост кольцевого буфера ≤ 512 КиБ;
ADR-096/ADR-116) при выходе процесса, при закрытии терминала, при остановке
сервиса и раз в 60 с (если вывод менялся).

**Авто-восстановление — только живых.** `runningAtSave` в снимке = терминал
был **жив** в момент записи снимка (`!runtime.finished`). При старте ядра
поднимаются **только** такие записи (и моложе `idleMs` — 2 дня от
`lastActivityAt`): для них **реально поднимается новый PTY** (те же
`cwd`/`shell`/`cols`/`rows`), статус — `running`, признак `restored: true`, а
в кольцевой буфер предварительно заливается сохранённый хвост вывода (история
остаётся доступной: `GET /terminals/:id/output`, `terminal_read`). Если PTY
подняться не удалось (точка исполнения недоступна, каталог пропал) — терминал
остаётся `exited` + `restored: true` с сохранённым выводом (в лог —
предупреждение): его можно перезапустить вручную.

Записи, завершившиеся **до** остановки (`runningAtSave !== true`), не
восстанавливаются — их снимок удаляется. Старый снимок без поля
`runningAtSave` считается `false` (не воскресает). Снимки старше срока
удаляются; при `terminal.autoRestore = false` снимки не поднимаются, их убирает
reaper. Явное удаление терминала (`DELETE`) удаляет и его снимок — удалённый
терминал не воскреснет после рестарта.

**Завершённые терминалы в списке — по флагу.** По умолчанию `GET /terminals`
отдаёт **только живые** терминалы (`exited` скрыты). Восстановленный после
рестарта терминал (`restored: true`) — **живой** (процесс поднят заново), поэтому
он виден и без флага; флаг `include_exited=true` (или `include_exited=1`) нужен,
чтобы увидеть завершённые — в том числе те, чей процесс при восстановлении
поднять не удалось.

Фабрика `createTerminalRoutes` — общая для core и backend; managed передаёт
правило доступа по проекту (`resolveProjectAccess`, PROP-133).

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/terminals` | auth | Список терминалов `{terminals, total, offset, limit, next_offset}` (ADR-118); фильтры `project_id`/`session_id`, `include_exited` (`true`/`1` — вместе с завершёнными; по умолчанию — только живые), `limit` (по умолчанию 50, максимум 200)/`offset`; нецелый `limit`/`offset` → 400 `VALIDATION_ERROR`. Терминалы проектов, которые пользователь не читает, в выдаче не появляются |
| POST | `/api/v2/terminals` | auth (**write**) | Открыть терминал → 201 `{terminal}`; тело `{id?, project_id, session_id?, cwd?, shell?, cols?, rows?, title?}` (`project_id` обязателен). `cols`/`rows` — целые (`cols` 1…1000, `rows` 1…500; по умолчанию 80×24), иначе 400 `VALIDATION_ERROR` (клампа нет). `cwd` из тела **игнорируется** — рабочий каталог вычисляет сервер (`session.worktree.directory` → `project.workspace`). Сессия должна принадлежать проекту. Нет `project_id` → 400 `VALIDATION_ERROR`, нет проекта → 404 `NOT_FOUND`, нет прав → 403 `FORBIDDEN` |
| GET | `/api/v2/terminals/:id` | auth | Снимок терминала `{terminal}` — DTO в snake_case (см. таблицу DTO ниже); терминала нет → 404 `TERMINAL_NOT_FOUND` |
| PATCH | `/api/v2/terminals/:id` | auth (**write**) | Точечная правка `{title?, session_id?}` → `{terminal}` (DTO несёт `title`); `null` — сброс поля; сессия должна принадлежать проекту терминала. Переименовать можно и **завершённый** терминал (запись есть, её видно с `include_exited`); снимок терминала обновляется, событие `terminal.updated` уходит в канал сессии |
| DELETE | `/api/v2/terminals/:id` | auth (**write**) | Удалить терминал → **204** (PTY гасится, публикуются `terminal.exited` + `terminal.deleted`, **снимок терминала удаляется**); повторный `GET`/`DELETE` → 404 `TERMINAL_NOT_FOUND` |
| GET | `/api/v2/terminals/:id/output?since=N` | auth | Снимок вывода из кольцевого буфера: `{data, seq, next_seq, truncated, total_bytes, dropped_bytes, chunks}`; `since` — курсор (только фрагменты с `seq > since`). `truncated` — часть вывода вытеснена из буфера, клиенту нужно перечитать вывод |
| GET | `/api/v2/terminals/:id/foreground` | auth | Что сейчас на переднем плане терминала: `{foreground}` — `foreground` — объект `{shell_pid?, foreground_pgid?, command?, is_shell}` (факт из ядра ОС, `PtyHandle.inspect`, протокол исполнителя 9) **или** `null` («неизвестно»: терминал завершён, PTY не поднят, точка исполнения не умеет пробу) — это валидный ответ 200. Терминала нет → 404 `TERMINAL_NOT_FOUND`, нет прав на проект → 403 `FORBIDDEN` |
| GET | `/api/v2/terminals/:id/stream?since=N` | auth | Поток вывода `application/x-ndjson`: кадры `{"seq":n,"data":"..."}` — сначала replay из буфера (`seq > since`), затем живой вывод; кадр выхода — `{"seq":n,"data":"","exit_code":…,"signal":…}`; heartbeat — пустой кадр `{"seq":n,"data":""}` раз в 15 с. При отключении клиента (abort/закрытие соединения) поток закрывается, а подписка **снимается** (`attached_clients` уменьшается при любом исходе: abort, ошибка записи, выход терминала) |
| POST | `/api/v2/terminals/:id/input` | auth (**write**) | Ввод в терминал `{data}` → **204**; кадр больше 16 КиБ → 413 `TERMINAL_LIMIT`, слишком часто (>20 кадров/с) → 429 `TERMINAL_LIMIT`; терминал **завершён** → 409 `TERMINAL_EXITED` (перезапустите его) |
| POST | `/api/v2/terminals/:id/resize` | auth (**write**) | Новый размер `{cols, rows}` → **204**; `cols` 1…1000, `rows` 1…500 (целые), иначе 400 `VALIDATION_ERROR`; терминал **завершён** → 409 `TERMINAL_EXITED` |
| POST | `/api/v2/terminals/:id/restart` | auth (**write**) | Перезапуск **завершённого** терминала → 200 `{terminal}`: поднимается новый PTY с теми же `cwd`/`shell`/`cols`/`rows`, id терминала сохраняется, статус — `running`, признак `restored` снимается, публикуется `terminal.updated`. **История вывода сохраняется:** буфер не очищается — старый вывод остаётся в нём (его можно промотать вверх), новый вывод дописывается в конец; снимок после перезапуска содержит историю + новый вывод. Живой терминал перезапускать нельзя (вторая оболочка в том же каталоге рассинхронила бы вывод) → 409 `TERMINAL_ALREADY_RUNNING`; терминала нет → 404 `TERMINAL_NOT_FOUND` |

**DTO терминала — snake_case** (`toTerminalDto`, `engine/terminal/types.ts`):

| Поле | Тип | Описание |
|---|---|---|
| `id` | string | Идентификатор (`term_<uuid>`) |
| `project_id` | string | Проект-владелец |
| `session_id` | string? | Привязанная сессия (нет — поле отсутствует) |
| `owner_id` | string | Создатель (на доступ не влияет) |
| `cwd` | string | Рабочий каталог (вычислен сервером) |
| `shell` | string | Оболочка |
| `status` | `starting`\|`running`\|`closing`\|`exited` | Статус (`closing` — терминал снимается: мастер-выключатель/закрытие/idle-reaper; PTY гаснет асинхронно) |
| `cols`, `rows` | number | Размер (символы) |
| `title` | string? | Заголовок вкладки |
| `created_at`, `last_activity_at` | number | Время создания / последней активности (мс epoch) |
| `exit_code`, `signal` | number?, string? | Причина выхода (после `exited`) |
| `target` | `inline`\|`executor` | Точка исполнения |
| `executor_id` | string? | Адрес исполнителя (`target: executor`) |
| `can_write` | boolean | Право текущего пользователя на запись (инвариант 21) |
| `attached_clients` | number | Сколько клиентов подписано на поток вывода |
| `restored` | boolean? | Терминал **восстановлен из снимка** после рестарта ядра: поднят новый PTY, в буфере — сохранённый хвост вывода (история); поле отсутствует у обычного терминала. Если PTY подняться не удалось — терминал остаётся `exited`, но `restored` всё равно `true` |

**Граница доступа (инварианты 16/21).** Право на терминал — право на его
**проект**, и проверяется оно **на границе**: guard резолвит терминал и проект
**один раз** и кладёт их в контекст Hono; в обработчиках проверок доступа нет.
Вид доступа — по HTTP-методу (`read`/`write`): участник проекта с ролью
просмотра (`VIEWER`) читает терминал, но **не** может писать в него
(инвариант 21). Правила ролей managed: владелец проекта; `ADMIN`/`LEAD` —
сквозной доступ; участник — `read` любая роль, `write` — `OWNER`/`EDITOR`.
В standalone (core) действует правило единственного владельца инстанса.

**Проба переднего плана (`GET /:id/foreground`).** Факт «в фокусе оболочка или
другая программа» берётся из ядра ОС через `PtyHandle.inspect`
(`engine/terminal/service.ts` → `TerminalService.getForeground`): в фокусе может
быть сама оболочка, удалённая оболочка (`ssh`, `docker exec`), полноэкранное
приложение (`vim`, `htop`) или обычная команда (`sleep`, `make`). По этому
факту сервис решает, можно ли запускать обёрнутые команды (`terminal_run`) и
применять ли политику путей.

Ответ — **факт или «неизвестно»**, а не ошибка: `null` означает, что ответа
нет (терминал завершён, PTY не поднят — снимок после рестарта, у точки
исполнения нет пробы — старый исполнитель/не Linux, проба упала). Ошибки пробы
не пробрасываются: терминал из-за диагностики не ломается.

**Коды ошибок.** Машинные коды сервиса терминалов: `TERMINALS_DISABLED` (403 —
инстансный выключатель `terminal.enabled`; весь контур `/api/v2/terminals*`
отвечает этим кодом), `TERMINAL_NOT_FOUND` (404), `TERMINAL_LIMIT` (409 —
лимит терминалов проекта/инстанса, 429 — скорость ввода, 413 — размер кадра
ввода), `TERMINAL_ALREADY_RUNNING` (409 — перезапуск живого терминала),
`TERMINAL_EXITED` (409 — терминал **завершён**: запись есть, её видно и можно
перезапустить, но ввод/размер невозможны — в отличие от «не найден»),
`TERMINAL_UNAVAILABLE` (503 — PTY недоступен в этой среде или точка исполнения
недоступна), `TERMINAL_INVALID_REQUEST` (400).

**События.** Метаданные терминала приходят в **канале сессии** терминала
(`terminal.created`/`terminal.updated`/`terminal.exited`/`terminal.deleted`;
новых транспортных каналов нет). **Поток вывода по шине не идёт** — это
волатильный класс: отдельный NDJSON-поток `GET /terminals/:id/stream` и догон
`GET /terminals/:id/output?since=`.

### 5.44 Настройки терминалов — `/api/v2/settings/terminal` (оба, ADR-132)

Секция `terminal`: мастер-выключатель интерактивных терминалов
(`terminal.enabled`), восстановление терминалов из снимков после рестарта ядра
(`terminal.autoRestore`) и **параметры выполнения** — простой, лимиты живых
терминалов, оболочка новых терминалов и журналирование ввода
([ADR-132](./arch_decisions/adr-132-ui-terminal.md)). Фабрика
`createTerminalSettingsRoutes` — общая для core и backend; managed передаёт
guard'ы ADMIN, core — `requireAuth`.

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/settings/terminal` | ADMIN (core — `requireAuth`) | `{enabled, autoRestore, idleMinutes, maxPerProject, maxPerInstance, shell:string\|null, auditInput, source:"env"\|"runtime"\|"config"\|"default", sources:{<поле>: source}, defaults:{<7 полей>}, envLocked:boolean, envLockedFields:TerminalSettingsField[], restartRequired:false}` — эффективные значения и источники |
| PUT | `/api/v2/settings/terminal` | ADMIN (core — `requireAuth`) | Частичный патч **только 7 полей** (`{enabled?, autoRestore?, idleMinutes?, maxPerProject?, maxPerInstance?, shell?, auditInput?}`); неизвестный ключ, неверный тип, число вне границ или оболочка не по паттерну → 400 `VALIDATION_ERROR`; поле, зафиксированное env, → 409 `ENV_LOCKED` с `fields:[...]` — **ни одно** поле запроса при этом не применяется; применение — сразу (`restartRequired:false`); ответ как у `GET` |
| DELETE | `/api/v2/settings/terminal` | ADMIN (core — `requireAuth`) | Сброс runtime **всех** полей к env/config/default с тем же live-применением (ответ как у `GET`); хотя бы одно поле зафиксировано env → 409 `ENV_LOCKED` с `fields:[...]` |

**Поля, env-имена, дефолты и границы.**

| Поле | Env | Default | Границы / формат |
|---|---|---|---|
| `enabled` | `SYNTH_TERMINAL_ENABLED` | `true` | boolean |
| `autoRestore` | `SYNTH_TERMINAL_AUTO_RESTORE` | `true` | boolean |
| `idleMinutes` | `SYNTH_TERMINAL_IDLE_MINUTES` | `2880` (2 дня) | целое 30…10080; он же TTL снимков |
| `maxPerProject` | `SYNTH_TERMINAL_MAX_PER_PROJECT` | `8` | целое 1…64 |
| `maxPerInstance` | `SYNTH_TERMINAL_MAX_PER_INSTANCE` | `32` | целое 1…256 |
| `shell` | `SYNTH_TERMINAL_SHELL` | `null` — платформенный дефолт (`$SHELL` → `/bin/bash`) | `null`/пустая строка или имя/путь без пробелов по `TERMINAL_SHELL_PATTERN` |
| `auditInput` | `SYNTH_TERMINAL_AUDIT_INPUT` | `true` | boolean |

**Источники значения.** У каждого поля **свой** слой: `env` > `runtime`
(`settings.json`/PG) > `config.yaml` (`terminal.*`) > `default`. Env-значение
**фиксирует** своё поле: runtime из UI его не перекрывает (`409 ENV_LOCKED`), а
фиксация одного поля **не** блокирует изменение другого. В конфиге все поля
необязательны — «не задано» отличается от «явно задано значением по
умолчанию», поэтому API различает `config` и `default`.

`sources` — источник **каждого** поля (точная привязка), `source` — наиболее
специфичный слой среди полей (`env` > `runtime` > `config` > `default`),
`envLocked` — env зафиксировал хотя бы одно поле, `envLockedFields` — какие
именно (канонический порядок: `enabled`, `autoRestore`, `idleMinutes`,
`maxPerProject`, `maxPerInstance`, `shell`, `auditInput`; в UI такие поля
`disabled` и не уходят в `PUT`). `defaults` — база без runtime (к чему вернёт
`DELETE`).

**Live-применение (без рестарта).** `setEnabled` — живые терминалы закрываются,
создание новых запрещается; `setAutoRestore` — поднимать ли снимки при
следующем старте; `setLimits({idleMs: idleMinutes*60_000, maxPerProject,
maxPerInstance})` — reaper и уборка снимков читают `idleMs` на каждом тике,
лимиты — на каждой попытке создания (уже открытые терминалы новый, меньший
лимит не закрывает); `setDefaultShell` — оболочка **только новых** терминалов
(существующие не перезапускаются: у них оболочка зафиксирована в записи и в
снимке); `setAuditInput(false)` — `terminal.input` в журнал исполнений не
пишется (метрика `synth_terminal_bytes_total{op="input"}` считается всегда,
аудит `terminal.open`/`terminal.close` не меняется).

**Коды ошибок.** `400 VALIDATION_ERROR` — пустое тело, неизвестный ключ,
неверный тип, число вне границ, оболочка с пробелами/аргументами.
`409 ENV_LOCKED` — `{error:{code:"ENV_LOCKED", message, fields:[<поля>]}}`:
перечислены все зафиксированные поля **запроса**, изменения не применены.


**Поведение при выключении.** Живые терминалы закрываются (события `terminal.exited` +
`terminal.deleted` с причиной `disabled`), создание новых запрещено, а весь контур
`/api/v2/terminals*` отвечает `403 TERMINALS_DISABLED` (граница контура, инвариант 16).

**Поведение при выключении восстановления.** Снимки терминалов не поднимаются
при следующем старте ядра; их убирает reaper (существующие снимки — до 2 дней
после последней активности терминала).

**Что означает `autoRestore = true`.** Восстанавливаются **только активные на
момент остановки** терминалы (в снимке — `runningAtSave: true`): для них
**запускается новый процесс** (новый PTY с теми же `cwd`/`shell`/`cols`/`rows`),
а сохранённый вывод остаётся в буфере как история. Терминалы, завершившиеся
до остановки, не восстанавливаются (снимок удаляется); старые снимки без
признака `runningAtSave` — тоже. Если процесс подняться не удалось (точка
исполнения недоступна, каталог пропал), терминал остаётся `exited` с
сохранённым выводом — его можно перезапустить вручную
(`POST /api/v2/terminals/:id/restart`).

### 5.45 Таймеры и будильники — `/api/v2/timers` (оба, PROP-141 этап 5 B-2)

HTTP-контур таймеров и будильников (единая core-фабрика `createTimerRoutes` для
core и backend). Таймер — **персистентная** автоматизация: он переживает
рестарт инстанса (реестр — `TimerRepository`, файл `{dataDir}/timers.json`;
история срабатываний — `TimerFiringRepository`, `{dataDir}/timers/firings.jsonl`).
Мутации идут **через движок** (`TimerService`, `engine/timers/`): лимиты,
валидация и пересчёт ближайшего срабатывания при смене правила повтора — его
дело; роут в порт напрямую не пишет (инвариант 2).

Отличие от расписания (ADR-051): у таймера нет **своего текста задания** —
несёт только комментарий (1…500 символов), а смысл срабатывания восстанавливает
агент по комментарию и истории. Вид: `timer` (относительный отсчёт) или `alarm`
(абсолютное время/повтор); правило повтора — `once` | `daily` (`HH:MM` + часовой
пояс) | `every` (`everySec`).

**RBAC managed (backend) — по проекту таймера** (ADR-089 §5.5/§5.8, инвариант 21):
чтение (`GET /`, `GET /:id/firings`) — право чтения проекта (владелец/участник/
`LEAD`/`ADMIN`); мутации (`POST`/`PATCH`/`POST /:id/stop`/`POST /:id/pause`/
`POST /:id/resume`/`DELETE`) — право изменения содержимого (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`;
`VIEWER` читает, но не мутирует). Проверка — **на границе**
(`authorizeProject` → `canReadProject`/`canEditProjectContent`); правило общее с
расписаниями (`packages/backend/src/routes/project-access.ts` →
`createBackendProjectAccess`). Проект таймера **обязателен** (инстансных
автоматизаций нет) и выводится из сессии. Список `GET /` ограничен видимыми
проектами и **собственными** таймерами (`listVisibleProjectIds`): чужой таймер в
списке не виден, а по id — 403 `FORBIDDEN`; несуществующий — 404 `NOT_FOUND`.
В core (standalone) — единый `requireAuth` (пользователь инстанса один). Мутации
в managed — под rate limit 10/60 c.

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/timers` | по проекту таймера (read) | Список таймеров — **страница-сводка** `{timers,total,offset,limit,next_offset}` (ADR-118 §4); фильтры: `sessionId`, `projectId`, `status` (`active`/`paused`/`fired`/`cancelled`), `kind` (`timer`/`alarm`); невалидный фильтр или `limit`/`offset` → 400 `VALIDATION_ERROR` |
| POST | `/api/v2/timers` | по проекту таймера (write) | Создание (`timerIntentRequestSchema`): `{kind, name?, comment, sessionId, projectId?, repeat, delaySec?, at?}`; проект выводится из сессии, переданный несовпадающий → 400; лимит активных таймеров сессии (50) → 409 `TIMER_LIMIT_EXCEEDED`; активный дубликат (тот же вид/комментарий/имя) → 409 `TIMER_DUPLICATE` + `details.existingId`, если не передан `allow_duplicate: true`; → 201 `{timer}` |
| PATCH | `/api/v2/timers/:id` | по проекту таймера (write) | Правка `{name?, comment?, repeat?}` (`name: null` — сбросить); пустой патч → 400; смена `repeat` пересчитывает `firesAt` (движок) → 200 `{timer}`; `fired`/`cancelled` → 409 `CONFLICT` (нельзя править завершённую); нет записи → 404 `NOT_FOUND` |
| POST | `/api/v2/timers/:id/stop` | по проекту таймера (write) | Остановить: статус `cancelled`, запись остаётся (история/аудит) → 200 `{timer}`; **идемпотентно**: повтор и `fired`/`cancelled` → 200 с текущей записью |
| POST | `/api/v2/timers/:id/pause` | по проекту таймера (write) | Пауза → 200 `{timer}` (статус `paused`); терминальный статус (`fired`/`cancelled`) → 409 `CONFLICT` |
| POST | `/api/v2/timers/:id/resume` | по проекту таймера (write) | Снятие с паузы → 200 `{timer}` (статус `active`); повторяющиеся пересчитывают ближайшее срабатывание от текущего времени; терминальный статус → 409 `CONFLICT` |
| DELETE | `/api/v2/timers/:id` | по проекту таймера (write) | Удаление → 204 (история срабатываний остаётся); нет записи → 404 `NOT_FOUND` |
| GET | `/api/v2/timers/:id/firings` | по проекту таймера (read) | История срабатываний — **страница-сводка** `{firings,total,offset,limit,next_offset}`; `?limit=` (дефолт 20, max 200), `?offset=` — клиент (вкладка «Автоматизация», блок истории) передаёт обе границы страницы: первую — `offset=0&limit=20` (`HISTORY_PAGE_SIZE` = порция кита пагинации), следующую — по `next_offset`; нет таймера → 404 `NOT_FOUND` |

**DTO `Timer`** (`shared/src/types/timers.ts`): `id` (`tmr_<uuid>` для таймера, `alm_<uuid>` для будильника), `kind`
(`timer`/`alarm`), `name?`, `comment` (1…500 символов), `projectId`, `sessionId`,
`ownerId` (владелец — текущий пользователь; для service-key — `service:<keyId>`),
`repeat` (`{mode:'once'}` | `{mode:'daily',time,timezone}` |
`{mode:'every',everySec}`), `status` (`active`/`paused`/`fired`/`cancelled`),
`firesAt` (ближайшее срабатывание, ISO-8601), `createdAt`, `updatedAt`, `firedAt?`,
`lastError?`.

**DTO `TimerFiring`**: `id` (`tmf_<uuid>`), `timerId`, `firedAt`, `scheduledFor`,
`lagMs`, `outcome` (`ok`/`error`/`skipped`), `sessionId`.

**Ошибки.** `400 VALIDATION_ERROR` — некорректное тело/фильтр/пагинация,
комментарий длиннее 500 символов, интервал/задержка вне 10…2 592 000 с, время
или часовой пояс не разобраны, горизонт one-shot больше 30 суток, `projectId` не
совпадает с проектом сессии, сессия вне проекта, `at` в прошлом (допуск 60 с).
`409 TIMER_LIMIT_EXCEEDED` — достигнут лимит активных таймеров сессии (50).
`409 TIMER_DUPLICATE` — активный дубликат (тот же вид/комментарий/имя) без
`allow_duplicate: true`. `409 CONFLICT` — пауза/возобновление/правка таймера в терминальном статусе
(`stop` идемпотентен и 409 не даёт). `403 FORBIDDEN` — нет прав на проект таймера (или
проект вне проекции `allowedProjects` — `403 PROJECT_FORBIDDEN`). `404 NOT_FOUND` —
таймера нет. `403 SCOPE_REQUIRED` — у service-key нет нужного scope.

**Scope service-key (ADR-052):** `timers:read` (чтение списка и истории
срабатываний), `timers:write` (создание, правка, пауза/возобновление, удаление);
проектная проекция — по проекту таймера (выведен из сессии). Зонтичный
`automation:install` скоупы таймеров **не** покрывает: таймер — runtime-автоматизация
пользователя, а не артефакт пакета расширений.

**Деградированный режим хранилища (ADR-098).** Движок таймеров не создаётся —
контур `/api/v2/timers*` **не монтируется** (404), как у фоновых прогонов.

### 5.46 Секреты — `/api/v2/secrets` (оба, ADR-151 шаг 2b)

HTTP-контур единого слоя секретов (vault; единая core-фабрика
`createSecretsRoutes` для core и backend). Порт — `VaultSecretRepository`
(ADR-096): файловая реализация шардирована по скоупу
(`{dataDir}/vault/instance.json` + `{dataDir}/vault/project/<id>.json`,
`0700`/`0600`), в PostgreSQL — таблица `vault_secrets`.

**`id` записи (`sec_…`) — публичный идентификатор.** Он есть в каждом
`VaultSecretMeta` и в адресе `/secrets/:id`; именно им секрет **ссылается** из
потребителей (`secretId` в `config.auth` реестра MCP, §5.16, и в аргументах
тулов), поэтому UI показывает его в карточке и инвентаре и даёт скопировать.
Это не материал и не секрет: значение по `id` не раскрывается ни одним
эндпоинтом (только `mask` в метаданных).

**Состояния записи** (ADR-151): `pending` — запись создана **без значения** (агент может завести её и попросить человека вписать значение; использовать нельзя — `SECRET_NOT_INITIALIZED`, заполняется `POST /:id/rotate`), `active` — значение есть и срок не истёк, `expired` — `expires_at` прошёл (`SECRET_EXPIRED`), `revoked` — отозвана (`POST /:id/revoke`, `SECRET_REVOKED` до `POST /:id/restore`; материал при отзыве сохраняется). Состояние приходит в `VaultSecretMeta` (`state`, `initialized`, `revokedAt?`) и не раскрывает значение; потребители (MCP-коннектор, провайдер, вебхук, обфускация) получают машинный отказ соответствующего кода.

**Значение секрета никогда не возвращается** (ADR-151 «Метаданные наружу —
никогда значение»): наружу идёт `VaultSecretMeta` — необратимая маска `mask`,
признаки `revealable`/`hasRefresh`, вид, срок, `rotatedAt`/`lastUsedAt`, имя и
необязательное `description?` (описание записи; его нет — поля нет в ответе).
Значение приходит только на входе — `POST /secrets` и `POST /secrets/:id/rotate` —
и живёт внутри слоя хранения; в журнал безопасности (`scope:'vault'`) пишутся
только имя/вид/скоуп/срок и счётчики ротации. Записи `kind:'hash'`
(service-keys, ключи биндингов событий) необратимы: у них нет раскрытия,
ротация мастер-ключа их **пропускает** (`skipped`).

**Скоуп — часть адреса.** `GET /secrets*` адресуется query
`?scope=instance|project&project_id=<id>` (дефолт — `instance`), мутации — тот же
`project_id` в теле. Расхождение — `400`: `project` без `project_id` →
`PROJECT_REQUIRED`, `instance` с `project_id` → `SCOPE_MISMATCH`. Проектный
секрет в instance-скоупе не виден (404 — скоупы не смешиваются).

**RBAC.** Доступ проверяется **на границе** (инвариант 16, ADR-105): до
чтения/записи слоя хранения и до любого ответа с данными.

- instance-скоуп: чтение — сквозные роли `ADMIN`/`LEAD`/`AUDITOR`; мутации —
  **только `ADMIN`**;
- project-скоуп: чтение — право чтения проекта (`VIEWER`/`EDITOR`/`OWNER`,
  `LEAD`/`ADMIN`); мутации — право **изменения содержимого** проекта
  (`EDITOR`/`OWNER`, `LEAD`/`ADMIN`); `VIEWER` читает, но не мутирует
  (инвариант 21) — тот же резолвер, что у проектных ресурсов (`PROP-133`);
- project-скоуп, **обзор метаданных** (осознанное правило, не порядок проверок):
  `ADMIN`/`LEAD`/`AUDITOR` читают метаданные записей **любого** проекта, даже не
  будучи его участником (`VAULT_METADATA_CROSS_PROJECT_ROLES` в
  `server/routes/secrets.ts`) — это функция роли аудита; значение не
  раскрывается, мутации остаются за правом редактирования (обзор прав на запись
  не даёт), посторонний проекту `USER` → `403 FORBIDDEN`. Исключение аудита
  0.13.11 `auditor-metadata-read-bypasses-project-gate`, матрица —
  `server/routes/secrets.test.ts` («AUDITOR не участник проекта»);
- core (standalone) — единый `requireAuth`: пользователь инстанса один
  (ADR-079, инвариант 19), права на проект не сужаются; instance-скоуп остаётся
  за `ADMIN` (локальный ключ выдаёт именно её);
- **service-key (`synth_svc_…`, ADR-052): проектная проекция `allowedProjects`.**
  Ключ — не участник проекта (`service:<keyId>`), поэтому роли, выданные ему
  (`ADMIN` в том числе), проектных прав не дают: проектная граница на этом
  контуре — проекция (`opts.serviceProjectProjection`, дефолт
  `checkServiceProjectProjection`). Она применяется **до** RBAC и до обращения к
  порту: адрес записи (`scope`+`project_id` из query/тела) сверяется с
  `allowedProjects`, и только затем решается `canRead`/`canWrite`. Instance-скоуп
  и instance-операции (`GET /secrets/status`, `POST /secrets/rotate-master-key`)
  проекта не адресуют → для ключа с непустым `allowedProjects` это **403
  `PROJECT_FORBIDDEN`** (fail-closed: инстансный секрет действует на весь
  инстанс, сводка считается по всем проектам). Ключ без `allowedProjects` —
  политика инстанса, как прежде. Интерактивные креды правило не сужает (проекция
  — не RBAC). Гейт — `server/service-projection-census.test.ts` (перепись
  роут-файлов, читающих проектный id).

| Метод | Путь | RBAC (managed) | Назначение / req-resp |
|---|---|---|---|
| GET | `/api/v2/secrets` | instance: `ADMIN`/`LEAD`/`AUDITOR`; project: чтение проекта | Список метаданных — **страница-сводка** `{secrets,total,offset,limit,next_offset}` (ADR-118 §4); фильтры `scope`/`project_id`, `kind` (`token`/`basic`/`oauth2`/`hash`/…), `name` (точное); невалидные `kind`/`limit`/`offset` → 400 `VALIDATION_ERROR`; значений в выдаче нет |
| GET | `/api/v2/secrets/status` | `ADMIN`/`LEAD`/`AUDITOR` | Сводка для вкладки «Управление»: `{counts:{instance,projects}, masterKeySource, doctor:{status,detail}, plaintextFindings[]}`; проверка `vault-secrets` — **та же**, что у `synth doctor` (`maintenance/doctor.ts`); источник ключа — `env`/`config`/`file`/`none` (значения нет) |
| GET | `/api/v2/secrets/:id` | как у списка | Метаданные одной записи (значения нет); нет записи в этом скоупе → 404 `NOT_FOUND` |
| GET | `/api/v2/secrets/:id/refs` | как у списка | Кто ссылается: `{refs, total}`; группы `mcp` (`config.auth.kind:'secret'` + `envSecrets`), `provider` (`apiKeyRef`), `sshKey`/`webhook` (`secretRef`), `metrics`/`plugin`/`proxy` (по имени записи), `session` (ссылки обфускации: количество и заголовки, без значений) |
| POST | `/api/v2/secrets` | instance: `ADMIN`; project: право редактирования | Создание `{name, description?, scope, project_id?, kind, value?, refresh_value?, kind_spec?, expires_at?}` → 201 `VaultSecretMeta`; **`value` необязателен**: без него запись создаётся в состоянии `pending` (значение вписывается позже через `rotate`), использовать её нельзя (`SECRET_NOT_INITIALIZED`); `description` — до **500** символов, пустая — «описания нет»; дубль имени в скоупе → 409 `CONFLICT` |
| PATCH | `/api/v2/secrets/:id` | как у создания | Только метаданные `{name?, description?, kind_spec?, expires_at?}` (значение меняет лишь `rotate`; смена `kind`/скоупа запрещена) → 200 `VaultSecretMeta`; `description` — до **500** символов, `''` — **удалить** описание (как `expires_at` для срока). **Переименование распространяется (ADR-153 §5):** токен в документах сессий и ссылки `obfuscationRefs` переписываются — затронутые сессии ищутся по метаданным (история не читается), изменения точечные (`mutateMessage` + `message.updated`, re-key `refs`), ответ дополняется `rename: {affected: {sessions, messages, placeholders}, failed[]}` (`noop:true` — изменять нечего); больше **200** сессий → `409 SECRET_RENAME_TOO_LARGE` (`details` = объём + `limit`), обход — `force` (`?force=1` либо `force: true` в теле) |
| POST | `/api/v2/secrets/:id/rotate` | как у создания | Замена значения `{value, refresh_value?}` (перешифровка) → 200 `VaultSecretMeta` + `rotatedAt`; пустое значение → 400 |
| DELETE | `/api/v2/secrets/:id` | как у создания | Удаление → 204; со ссылками потребителей → 409 `SECRET_IN_USE` + `details.refs[]` |
| POST | `/api/v2/secrets/rotate-master-key` | **только `ADMIN`** | Ротация мастер-ключа (SSH-ключи, внешние доступы, вебхуки, vault) — **storage-aware через порты слоя хранения** (ADR-151), поэтому работает во всех backend'ах (`file`/`memory`/`postgres`, раннего `409 ROTATION_UNSUPPORTED` больше нет); без `{confirm:true}` → 400 `VALIDATION_ERROR`; → 200 `{rotated, skipped, points?}` (значений в ответе нет; `points` — счётчики точек хранения: `vault`/`sshKeys`/`externalCredentials`/`webhooks` + `supported`) |

> **Событие `secrets.updated` (инстансный канал шины).** Каждая мутация vault
> (создание, правка метаданных, ротация значения, отзыв, возврат в строй,
> удаление — HTTP и тулы `synth_secret_*`) публикует `secrets.updated { action:
> 'create'|'update'|'rotate'|'revoke'|'restore'|'delete' }` в инстансный канал;
> панель «Секреты» перечитывает списки без перезагрузки страницы. В payload —
> **только вид мутации**: ни адресации объекта (`scope`/`projectId`/`secretId`),
> ни значения, ни маски, ни имени секрета в событии нет (инвариант 13) — событие
> доставляется любому аутентифицированному клиенту и служит лишь сигналом
> «перечитать списки» (`GET /api/v2/secrets`).
> Ротация мастер-ключа (`rotate-master-key`) событие не публикует: метаданные и
> состав vault не меняются.

**Поля значения по видам (ADR-151, UI «Секреты»).** Набор полей формы зависит
от `kind`, а в тело запроса попадает:

| `kind` | `value` | `kind_spec` |
|---|---|---|
| `token` | значение токена | `{header, prefix}` (по умолчанию `Authorization` / `Bearer `) |
| `basic` | `login:password` | `{username}` |
| `pem` | PEM-материал как есть | — |
| `keypair` | приватный ключ | `{publicKey?}` (публичный ключ — не секрет) |
| `dsn` | строка подключения | — |
| `oauth2` | access token | `{provider, scopes}` + отдельное поле `refresh_value` |
| `text` | произвольный многострочный текст (UTF-8) | — |
| `kv` | JSON-объект `{"KEY": "value"}` (значения — строки) | `{keys}` — **выводится сервером** из материала (только имена ключей) |
| `hash` | хешируемое значение | — |

**Виды `text` и `kv` (ADR-151, обновление 2026-11-26).** Оба обратимы (шифруются целиком), `revealable`. Лимит материала — **64 КиБ** (`VAULT_SECRET_VALUE_MAX`, общий для всех видов), лимит **имени** записи — **128** символов (`[A-Za-z0-9][A-Za-z0-9._-]*`: `/` и `:` — разделители адреса ссылки, кириллица запрещена). У `kv` ключ — `[A-Za-z_][A-Za-z0-9_]{0,63}`, дубликатов нет (структура JSON), значения — строки (многострочные допустимы); `kind_spec.keys` **выводит сервер** из значения (клиентские `keys` не используются, а при правке метаданных сохраняются текущие) — поэтому пикер и ссылка `:ключ` опираются на фактические имена. Невалидный `kv`-материал → `400 VALIDATION_ERROR` (`details.reason` — `invalid_json`/`not_object`/`invalid_key`/`non_string_value`/`too_large`; текста парсера и значения в ответе нет). Применение: `text` — одно значение (env-переменная, аргумент, файл), `kv` — все ключи в `envSecrets` MCP (§5.16) либо один ключ ссылкой `⟦SYNTH_SECRET:имя:КЛЮЧ⟧`; в HTTP-заголовки MCP оба вида **не** подставляются (только `token`/`basic`).

`refresh_value` — refresh-токен OAuth **отдельным полем** тела (не склейка в
`value`): хранится в том же материале (`refreshEnc`), наружу отдаётся только
признак `hasRefresh`. `kind_spec` сохраняется как получен (включая
`publicKey`); значения секрета в нём нет по конструкции.

**`description` — метаданные, не материал** (ADR-151, шаг 2c). Свободный текст
«для чего секрет»: живёт рядом с именем/сроком (не в материале и не в
`kind_spec`), в шифровании не участвует, в журнал `scope:'vault'` попадает
снимком «до/после» как обычное поле метаданных. Лимит — **500** символов
(`VAULT_SECRET_DESCRIPTION_MAX` в `shared`), превышение → 400
`VALIDATION_ERROR`. Поле **опционально**: не задано при создании — описания нет;
`''` в `PATCH` — удалить описание. В ответах (`VaultSecretMeta`) поле
присутствует, только когда описание непустое.

**Коды ошибок.** `400 PROJECT_REQUIRED` — проектный секрет без `project_id`;
`400 SCOPE_MISMATCH` — instance-секрет с `project_id` (скоуп не «схлопывается»
молча); `409 SECRET_IN_USE` — секрет используется потребителем (MCP-коннектор
ссылается на него; удаление оставило бы коннектор без материала);
`409 CONFLICT` — имя занято в скоупе; `404 NOT_FOUND` — записи нет в этом
скоупе; `403 FORBIDDEN` — нет прав на скоуп/проект; `500` с машинным кодом
`encryption_unavailable`/`decrypt_failed` — материал не читается ключом
инстанса (лечение — ротация мастер-ключа), `master_key_missing`/`invalid_key` —
ротация без исходного/с валидным ключом. Ссылки из реестра MCP задаются только
как `auth: {kind:'secret', secretId, scope, projectId?}` — plaintext-заголовки в
нём запрещены на стороне реестра (§5.16, `MCP_SECRET_HEADER_FORBIDDEN`).

**Журнал безопасности (`scope:'vault'`).** Каждая мутация (`create`/`update`/
`rotate`/`remove`) и ротация мастер-ключа (`action:'rotate'`) — запись с актором
запроса, снимками «до/после» **без значения и без материала**, и без
`enc:v1:`-строк (инвариант 34 — парная запись обязательна для мутации
security-конфигурации).

**Кэш мастер-ключа и ротация в работающем процессе.** Ротация перезаписывает
`{dataDir}/secrets/master.key` и сбрасывает процесс-глобальный кэш ключа; все
порты шифрования (vault, SSH-ключи, внешние доступы, вебхуки — файловые и
PostgreSQL) сверяют поколение кэша и перечитывают ключ, иначе записи,
созданные после ротации, шифровались бы старым ключом (ADR-151).

### 5.47 Настройки пользователя (per-user) — `/api/v2/user-settings` (оба, ADR-154 Ф2)

Per-user документ UI-настроек: закреплённые сессии, избранные проекты, закрепления
панелей аддонов на рейках (`addon_rail_pins`, ADR-166 §5) и режим сортировки дерева. Ключ —
**пользователь запроса** (`resolveUserId`; standalone — локальный владелец): подставить чужой
`userId` нельзя, сквозного обзора у `ADMIN`/`LEAD` нет (инвариант 21: право чтения не расширяет
запись; per-user — личное).

| Метод | Путь | Сборка | RBAC | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/user-settings` | оба | auth (только свой документ) | `{settings: {pinned_sessions: string[], favorite_projects: string[], addon_rail_pins: Array<{pack: string, panel: string, side: 'left'\|'right'\|'none'}>, tree_sort_mode: 'added'\|'alpha'\|'updated'}}`. Записи нет — документ с дефолтами (`[]`/`[]`/`[]`/`updated`), **в хранилище не создаётся**; legacy-запись без полей отдаёт дефолты; `addon_rail_pins` **присутствует всегда** |
| PUT | `/api/v2/user-settings` | оба | auth | `{pinned_sessions?, favorite_projects?, addon_rail_pins?, tree_sort_mode?}` → `{settings}` (та же форма). Семантика — **замена списков**: отсутствующий список (включая `addon_rail_pins`) означает пустой (это осознанно: клиент присылает полный документ). Нормализация списков: только строки, дедупликация, потолок `USER_SETTINGS_LIST_MAX` = 500 на список. `addon_rail_pins` (ADR-166 §5): каждый элемент — объект `{pack, panel, side}`; `pack` — `packNameSchema` (slug или npm-имя со scope), `panel` — `PACK_UI_PANEL_ID_REGEX` (kebab-case), `side` — `'left'\|'right'\|'none'`; дубликаты по `pack+panel` — первая запись побеждает, порядок сохраняется, потолок тот же (`USER_SETTINGS_LIST_MAX`). Невалидное поле (не массив строк / не enum / неверный `pack`/`panel`/`side`) → `400 VALIDATION_ERROR` (молчаливого отбрасывания нет). Порядок списка = порядок отображения (добавление в конец; drag&drop не поддерживается). Дефолт закрепления для панели без записи (`left`) — правило UI (в документе хранятся только явные записи) |

**Хранение (ADR-096).** Порт `UserSettingsRepository` — три реализации: файловая
`{dataDir}/user-settings/<userId>.json` (атомарная запись tmp→rename, ADR-005;
каталог создаётся только при записи), in-memory и PostgreSQL (`user_settings`,
миграция 049; `user_id` — PK, `settings` — jsonb).

**Событие.** После мутации публикуется `user_settings.updated` в **личный** канал
пользователя (id канала = `userId`): payload `{user_id, settings: {…snake_case}}`
(включая `addon_rail_pins` — та же wire-форма, что у HTTP-ответа).
Доставка — только клиентам этого пользователя (managed: подписка `EventHub` на
собственный канал клиента; standalone: та же подписка в `/ws/events`), чужим
клиентам событие не уходит. Тоггл-руты `POST /sessions/:id/pin` (§5.5) и
`POST /projects/:id/favorite` (§5.8) меняют тот же документ и возвращают его.

### 5.48 Модель-группы — `/api/v2/model-groups` (оба, ADR-156)

Модель-группа (балансир) — одна логическая модель из нескольких пар `provider+model`
+ стратегия выбора варианта. Группа выбирается в чате **вместо** пары
`settings.provider`/`settings.model` (поле сессии `settings.modelGroup` — id группы), а
резолв варианта делается **на границе хода**: `settings.provider`/`settings.model`
хранят **фактическую** пару, поэтому в историю, счётчики стоимости и события
попадает именно она. Семантика стратегий, фильтров и failover — [ROUTING.md](./ROUTING.md)
§«Балансиры: выбор варианта на границе хода».

| Метод | Путь | Сборка | RBAC | Назначение / req-resp |
|---|---|---|---|---|
| GET | `/api/v2/model-groups` | оба | auth | Постранично: `{groups: ModelGroup[], total, offset, limit, next_offset}` (`limit` дефолт 100, потолок 200, выше — обрезается; нецелое/отрицательное → `400 VALIDATION_ERROR`). Список — только группы, доступные принципалу запроса (ACL группы — та же семантика, что у модели, `canUseModel`); `?project_id=` — только группы, у которых есть хотя бы один разрешённый проектом вариант (`project.llm.allowedModels`) |
| GET | `/api/v2/model-groups/:id` | оба | auth | `{group}`; `404 group_not_found` (нет записи **или** группа недоступна по ACL — посторонний не отличает «нет» от «нельзя») |
| GET | `/api/v2/model-groups/:id/resolution` | оба | auth | Диагностика резолва: `{resolution}`. Успех — `{ok:true, group, variant:{provider, model, …}, degraded:boolean, rejected:[{provider?, model?, code, reason}]}`; нет живых — `{ok:false, code:'model_group_exhausted', groupId, total, reasons:[…]}` (`200`: состояние, а не ошибка запроса). Коды причин: `group_disabled`/`group_empty`/`group_missing`/`provider_missing`/`provider_disabled`/`model_missing`/`model_disabled`/`access_denied`/`project_forbidden`/`attempted` |
| POST | `/api/v2/model-groups` | оба | write-guard каталога (managed — ADMIN, core — auth) | Upsert по `id` (создание или **полная** замена). Тело: `{id, displayName?, description?, enabled?, strategy, variants:[{provider, model, priority?, weight?}], access?}` (принимаются и snake_case-формы необязательных текстов: `display_name`). `201` — создание, `200` — замена; ответ `{group}` |
| PATCH | `/api/v2/model-groups/:id` | оба | write-guard каталога | Частичное обновление: меняется **только переданное** (`id` из пути неизменяем — тело с другим `id` → `400`), `null` у необязательного текста — очистка. Ответ `{group}` |
| DELETE | `/api/v2/model-groups/:id` | оба | write-guard каталога | `204` (сессии, где группа была выбрана, продолжают ходить фактической парой из `settings.provider`/`model`) |

**Валидация (на границе, до записи).** Форма (`parseModelGroupInput`): `id` — slug
(латиница в нижнем регистре, цифры, `-`/`_`, до 64), `variants` — **1..16**
уникальных пар `provider:model`, `strategy` — `priority` | `least_busy` |
`round_robin`, `priority` — 0..1000, `weight` — 0.01..1000, `access` — та же форма,
что у модели. Каждый вариант обязан **существовать в каталоге** (провайдер есть и у
него есть такая модель) — иначе в селекте чата появилась бы группа, которая
гарантированно не работает. Нарушение — `400 VALIDATION_ERROR` с `details.field`
(для несуществующей пары — `details:{field:'variants', provider, model}`).
Неизвестная стратегия **отвергается**, а не «падает на priority»: молчаливая
подмена меняет поведение балансира.

**Коды ошибок.** `400 VALIDATION_ERROR` — форма тела; `404 group_not_found` — нет
записи (или ACL); `401 UNAUTHORIZED`/`403 FORBIDDEN` — auth/write-guard;
`409 MODEL_GROUP_EXHAUSTED` — только на приёме сообщения (см. ниже).

**Поле сессии `settings.modelGroup`** (camelCase, как весь `settings` в DTO): id
группы. Задано — группа резолвится на границе хода (если агент не объявил свою
пару: **пара агента сильнее группы**), и `settings.provider`/`settings.model`
перезаписываются фактической парой выбранного варианта. Группы нет/выключена/
все варианты мертвы — ход не начинается.

**Отказ на приёме сообщения.** `POST /api/v2/sessions/:id/prompt` проверяет группу
до вложений и постановки в очередь (тот же резолвер, что в движке):
`409 MODEL_GROUP_EXHAUSTED` с `details:{group, reasons:[{provider?, model?, code, reason}]}` —
сообщение не встаёт в очередь, а пользователь видит, что именно мёртво
(`provider_disabled`, `model_missing`, `access_denied`, `project_forbidden`, `attempted`, …).
В движке тот же отказ приходит как `errorType:'model_group_exhausted'` и
**терминален** для хода (повтор не меняет состав вариантов).

**Failover на повторе шага.** Если первый LLM-вызов шага упал retryable-ошибкой
(`rate_limit`, `provider_busy`, сеть/5xx), повтор идёт **следующим живым
вариантом** группы (реестр опробованных пар на процесс, ключ — сессия + ход); не
больше **3** вариантов за ход, дальше — прежнее поведение (та же пара, исходная
ошибка провайдера). Все варианты опробованы — `model_group_exhausted` с причиной
`attempted` у каждого.

**Событие.** Любая мутация публикует `models.updated` с `{action:'group'}` в
инстансный канал (тот же шов, что у моделей/провайдеров): группа — часть
каталога выбора модели, и без события селект чата показывал бы старый состав до
перезагрузки. Клиент перечитывает `GET /api/v2/model-groups`.

**Хранение.** Порт `StorageContext.modelGroups` (`DocumentRepository<ModelGroup>`, ADR-096):
файл `{dataDir}/model-groups/<id>.json` (атомарная запись tmp→rename, ADR-005),
in-memory и PostgreSQL (`documents(kind='model-group')`).

### 5.49 UI-панели аддонов — прокси `/api/v2/addons/:name/ui/*` и каталог `/api/v2/addons/ui-catalog` (оба, ADR-165 §1, ADR-166 §5)

Прокси UI-панелей аддонов **через origin Synth**: панель аддона открывается в рабочей области
iframe'ом в `sandbox` **без** `allow-same-origin` (opaque origin `'null'`; мост `postMessage`,
ADR-165 §4), а его ресурсы отдаёт Synth по `/api/v2/addons/:name/ui` и
`/api/v2/addons/:name/ui/*`. Единая core-фабрика `createAddonUiRoutes`. Аутентификация
прокси — **cookie-сессия** (`requireAuth`, любой аутентифицированный пользователь, **не**
ADMIN: панель пользовательская; адрес и токен пака — под управлением ADMIN) **или** панельный
токен `Authorization: Bearer synth_uipt_…` (короткоживущий capability-токен панели для
sandboxed-iframe: cookie Synth в opaque origin не уходят; выдаёт
`POST /api/v2/addons/:name/ui-session`) **или** — только для `GET`/`HEAD` — панельная
cookie `synth_addon_ui` с тем же токеном (подзапросы `script`/`css`/`img` и навигации-ссылки
sandboxed-iframe). В **managed** реестр паков `GET /api/v2/packs` закрыт
ролью ADMIN, поэтому в v1 панели аддонов открываются из админ-раздела «Аддоны» (ADMIN), а сам
прокси `/api/v2/addons/:name/ui/*` доступен любому аутентифицированному пользователю. Для
рейки панелей (ADR-166 §5) есть отдельный узкий read-роут `GET /api/v2/addons/ui-catalog` —
перечень UI-панелей активных аддонов любому аутентифицированному (см. ниже).

| Метод | Путь | Сборка | Guard | Назначение |
|---|---|---|---|---|
| GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS | `/api/v2/addons/:name/ui`, `/api/v2/addons/:name/ui/*` | оба | `requireAuth` **или** панельный токен (`Authorization: Bearer synth_uipt_…`; для `GET`/`HEAD` — также cookie `synth_addon_ui`) | Прокси к UI аддона `uiBaseUrl` (+ `basePath` из `provides.ui`) |
| POST | `/api/v2/addons/:name/ui-session` | оба | `requireAuth` (только cookie-сессия; панельный токен не принимается) | Capability-токен панели для sandboxed-iframe: `{token: 'synth_uipt_…', expiresAt}` (TTL 3600 с, привязка к паку и пользователю, in-memory) и `Set-Cookie: synth_addon_ui=…; Path=/api/v2/addons/<name>/ui; Max-Age=<ttl>; HttpOnly; SameSite=None; Secure; Partitioned`. Пакет не active / нет `ui` / `uiBaseUrl` не задан → **404** `ADDON_UI_NOT_FOUND`; нет пользователя в контексте → **401** `UNAUTHORIZED`; service-key с непустым `allowedProjects` → **403** `PROJECT_FORBIDDEN` |
| GET | `/api/v2/addons/ui-catalog` | оба | `requireAuth` | ADR-166 §5: каталог UI-панелей **активных** аддонов для рейки панелей (любой аутентифицированный, **не** ADMIN): `{packs: [{name, version, configured, singleTab, panels: [{id, title, icon?, path, scope}]}]}`, сортировка по `name` |

**Каталог UI-панелей (`GET /api/v2/addons/ui-catalog`, ADR-166 §5).** В managed реестр паков
`GET /api/v2/packs` закрыт ролью ADMIN, а рейка панелей нужна всем пользователям — для неё
узкий read-роут той же фабрики `createAddonUiRoutes` (монтируется в core и backend одним швом
`mountAddonUiRoutes`). Guard — `requireAuth` (любой аутентифицированный); **service-key с
непустым `allowedProjects` — fail-closed**: `403 PROJECT_FORBIDDEN` (каталог —
instance-операция, `checkServiceProjectProjection(c)` без `projectId`).

- В выдачу попадают только записи со `status === 'active'` и валидным непустым `provides.ui.panels`
  (строгая `packUiProvidesSchema`, как у прокси); паки без `ui`/с пустыми `panels`/битым `ui`
  отфильтрованы.
- `configured` — булев признак «адрес UI задан и валиден» (`uiBaseUrl` — непустая строка и
  валидный `http(s)` URL; то же правило, что у прокси `resolveAddonUi`).
- `singleTab` — булево `provides.ui.singleTab` (дефолт `false`): у пака одна кнопка на рейке
  и одна вкладка `addon-<pack>` вместо вкладки на панель (ADR-165 §2).
- **Наружу не отдаются** значение `uiBaseUrl`, манифест (описание, `basePath`, `provides.mcp`,
  имена секретов и т.п.) и секреты/токены — только `name`, `version`, `configured`,
  `singleTab` и поля панелей (`id`, `title`, `icon?`, `path`, `scope`). `icon` отсутствует
  в элементе, если не объявлен в манифесте.
- Нет активных паков с панелями — `200 {packs: []}`.

**Панельный токен (`POST /api/v2/addons/:name/ui-session`, ADR-165 §8).** Панель аддона
встраивается в `sandbox` без `allow-same-origin` — у неё opaque origin (`'null'`), cookie
Synth в её запросы не уходят. Поэтому окно Synth по cookie-сессии запрашивает короткоживущий
capability-токен панели: `POST /api/v2/addons/:name/ui-session` → **200**
`{token: 'synth_uipt_…', expiresAt: <ISO-8601>}` (32 случайных байта base64url с префиксом
`synth_uipt_`, TTL **3600 с**, запись привязана к паку из пути и пользователю
`userId`/`username`/`roles`). Хранилище — только в памяти процесса (фабрика роутов,
`addon-ui-tokens.ts`; истёкшие записи чистятся при создании/проверке, предел 5000 записей с
вытеснением самых старых). Токен уходит в iframe мостом `synth:context.token` (ADR-165 §4),
панель шлёт его в прокси как `Authorization: Bearer synth_uipt_…` (UI продлевает токен до
`expiresAt` повторным `synth:context`). Правила роута: guard — только `requireAuth`
(панельный токен здесь **не** принимается); service-key с непустым `allowedProjects` —
fail-closed `403 PROJECT_FORBIDDEN` (`checkServiceProjectProjection(c)` без `projectId`);
пакет не установлен/не active/без `provides.ui`/`uiBaseUrl` не задан → **404**
`ADDON_UI_NOT_FOUND`; пользователя нет в контексте → **401** `UNAUTHORIZED`.

**Панельная cookie (`synth_addon_ui`, только `GET`/`HEAD`).** Тот же панельный токен
`ui-session` дополнительно ставит cookie `synth_addon_ui` (атрибуты: `Path=/api/v2/addons/<name>/ui`
— строго прокси этого пака, `Max-Age` = TTL панельного токена, `HttpOnly`, `SameSite=None`,
`Secure`, `Partitioned`); тело ответа `{token, expiresAt}` не меняется. `Partitioned` (CHIPS)
привязывает cookie к top-level site Synth: сторонний сайт своей партиции не имеет, поэтому в
его кросс-сайтовом запросе (`SameSite=None`) cookie не уходит — кросс-сайтовый CSRF через
панельную cookie закрыт. Cookie нужна подзапросам
`<script>`/`<link rel=stylesheet>`/`<img>` и навигациям-ссылкам внутри sandboxed-iframe: они
несут её без `Authorization`. Правила прокси: `Authorization: Bearer synth_uipt_…` —
как раньше (невалидный панельный токен → **401** fail-closed, без отката на cookie/сессию);
иначе **только для `GET`/`HEAD` и только без `Origin` или с `Origin: null`** валидная cookie
(проверка `tokenStore.resolve` с привязкой к паку из пути) восстанавливает пользователя из
записи (`X-Synth-User`/`X-Synth-Roles`); при явном чужом `Origin` (например
`https://evil.example`) cookie **не аутентифицирует** — запрос уходит в штатный `guard`
(→ **401** без сессии); нет
cookie / она битая / истекла / чужой пак — не **401**, а штатный `guard` (cookie-сессия Synth:
валидная сессия пропускает, иначе **401**) — чтобы протухшая панельная cookie не ломала
сессионную навигацию. Для методов кроме `GET`/`HEAD` панельная cookie не принимается вовсе
(мутации — только `Authorization: Bearer` или cookie-сессия).

**Аутентификация прокси и CORS sandboxed-iframe (ADR-165 §8).** Прокси принимает
**cookie-сессию** (`requireAuth`), **панельный токен** `Authorization: Bearer synth_uipt_…`
(токен обязан совпадать по `name` из пути и быть неистёкшим, контекст пользователя
`X-Synth-User`/`X-Synth-Roles` форвард-заголовков восстанавливается из записи; невалидный /
чужой пак / истёкший токен → **401** `{error:{code:'UNAUTHORIZED', message}}`, fail-closed, без
отката на cookie/сессию) или для `GET`/`HEAD` — **панельную cookie** `synth_addon_ui` (тот же
токен; только без `Origin` или с `Origin: null`; при явном чужом `Origin` cookie не
аутентифицирует → штатный `guard` → **401**; невалидная/протухшая cookie просто проваливается
в штатный `guard`). Прокси, как и каталог, — instance-операция: service-key с непустым
`allowedProjects` → **403** `PROJECT_FORBIDDEN` (`checkServiceProjectProjection(c)`). CORS
действует **только на путях прокси и только для `Origin: null`** (`addon-ui-cors.ts`):
preflight `OPTIONS` обрабатывается **до** guard'а → **204** (`Access-Control-Allow-Origin:
null`, `Access-Control-Allow-Methods: GET, HEAD, POST, PUT, PATCH, DELETE`,
`Access-Control-Allow-Headers: authorization, content-type, accept, accept-language,
cache-control, last-event-id, x-requested-with, range, if-none-match, if-modified-since,
if-range`, `Access-Control-Max-Age: 600`, `Vary: Origin`);
`Access-Control-Allow-Credentials` **не** ставится (запросы идут с панельным токеном, а не с
cookie). Обычные ответы при `Origin: null` получают `Access-Control-Allow-Origin: null`,
`Vary: Origin` (без дублей) и `Access-Control-Expose-Headers: content-type, content-length,
cache-control, etag, last-event-id, location`; при отсутствии `Origin` или другом `Origin`
CORS-заголовков нет. Глобальный CORS приложения пути прокси не обрабатывает
(`createAddonUiAwareCors`), а общий fail-closed гейт приложения откладывает аутентификацию
только на этих путях (`isAddonUiDeferredAuthRequest`: `OPTIONS` с `Origin: null` либо
`Origin: null` / панельный токен в `Authorization` / панельная cookie `synth_addon_ui` на
`GET`/`HEAD` без `Origin` или с `Origin: null`) — остальные маршруты не ослаблены.

**Проверки (fail-closed).** Пакет установлен и `status === 'active'`, у манифеста валидный
`provides.ui` (`packUiProvidesSchema`) с `panels.length > 0`, `uiBaseUrl` задан и валиден
(`http`/`https`) — иначе **404** `{error: {code: 'ADDON_UI_NOT_FOUND', message}}` (до любого
форварда; SSRF-allowlist — только адрес из записи пака).

**Путь.** Остаток после `/ui/` (`rel`, может быть пустым) + query форвардятся на
`uiBaseUrl` + `basePath` + `/<rel>` (при `basePath: '/'` — от корня). Запрещены `..` (включая
percent-encoded `%2e%2e` и многократное кодирование), `\`, NUL/управляющие символы, абсолютные
URL и `//`; декодирование остатка идёт **до неподвижной точки** с жёстким пределом (8 итераций,
длина до и после декодирования ≤ 4096 байт): не сошлось за предел, стало пустым из непустого
или слишком длинным → небезопасно (**400**). После нормализации URL обязан остаться на origin
`uiBaseUrl` и под префиксом
`basePath` (граница сегмента) — иначе **400** `{error: {code: 'ADDON_UI_BAD_PATH', message}}`.
Методы допустимы только `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`/`OPTIONS`, остальные — **405**
`{error: {code: 'ADDON_UI_METHOD_NOT_ALLOWED', message}}` (`Allow`).

**Форвард-заголовки запроса.** Копируется только allowlist: `accept`, `accept-language`,
`content-type`, `range`, `if-none-match`, `if-modified-since`, `if-range`, `cache-control`,
`last-event-id`, `x-requested-with`. **Не форвардятся** `cookie`, `authorization` (в т.ч.
панельный токен клиента), `origin`, `referer`, `host` и прочее. Добавляются: `X-Synth-Proxy: 1`,
`X-Synth-User` (username/`id`
пользователя; не-ASCII username percent-кодируется, не-ASCII `id` отбрасывается — заголовок не
ставится, запрос не падает), `X-Synth-Roles` (роли через запятую; только видимые ASCII),
`X-Synth-Base` (публичный префикс прокси `/api/v2/addons/<name>/ui` — серверные аддоны строят из него URL ресурсов/API), `X-Synth-Theme` (подсказка темы из query `theme`: значение ставится только при допустимом
charset `[A-Za-z0-9._:-]{1,200}`, иначе заголовок не ставится — запрос проходит; не-ASCII
значения не дают 500). Сервисный токен пака — vault-секрет с каноническим
именем `pack-<slug>-<hash8>-uiToken` (instance-скоуп, `packSecretVaultName(pack, 'uiToken')`):
если запись в состоянии `active`, ставится `Authorization: Bearer <token>`; значение токена
наружу не отдаётся (ни в ответ, ни в лог). Нет секрета/ошибка — заголовок не ставится.
Тело запроса — стрим (`duplex: 'half'`); query (включая `projectId`/`sessionId`) — как есть.

**Контекст `projectId`/`sessionId` — не подтверждение доступа.** `projectId`/`sessionId`
передаются аддону **только как query-параметры iframe** (UI кладёт их в URL по scope панели)
и являются **клиентским контекстом**: любой аутентифицированный вызывающий может подставить
в query произвольные значения (в т.ч. service-key с `allowedProjects`), поэтому прокси их не
валидирует и **не превращает в заголовки** (`X-Synth-Project`/`X-Synth-Session` не ставятся)
и не пишет в журнал egress. Аддон обязан авторизовать доступ к данным проекта/сессии сам
(например, через API Synth от имени пользователя). Доверенный контекст (тема, локаль,
устройство, `projectId`/`sessionId` по scope панели, а также `host: 'synth'`, `embedded: true`,
`base` — префикс прокси панели без хвостового `/`, `hostVersion?` — версия Synth и `token?` —
панельный capability-токен для запросов к прокси, ADR-165 §8) доходит до
аддона мостом postMessage `synth:context` (ADR-165 §4). `embed=1` в query iframe — только
подсказка для первой отрисовки, не доказательство встроенности: «Открыть в новой вкладке»
открывает прокси-URL без `embed=1` (ADR-165 §5).

**Egress-политика.** Каждый исходящий запрос идёт через единый egress-шов
(`fetchWithEgressGuard`, `scope: 'addons'`, журнал egress — `scope: 'addons'`, `actor` (id
пользователя) и `host`, **без** `projectId`/`sessionId`): политика
`egress.tools` читается живым резолвером на **каждый** запрос и применяется к цели (схема,
hostname-правила/исключения, DNS-резолв всех A/AAAA и CIDR-сверка каждого адреса). По
умолчанию loopback/private/link-local адреса **запрещены** — локальный аддон в dev требует
исключения (host/CIDR) в настройках egress (`egress.tools.exceptions`). Запрет политикой →
**403** `{error: {code: 'ADDON_UI_EGRESS_BLOCKED', message}}` (без URL query и секретов;
форвард не выполняется). Ошибка DNS/недоступный хост (резолв не дал разрешённых адресов) —
тоже **403** `ADDON_UI_EGRESS_BLOCKED` (fail-closed политикой: проверка адреса не прошла);
**502** `{error: {code: 'ADDON_UI_UNAVAILABLE', message}}` — только сетевые ошибки **после**
успешной проверки политикой.

**Редиректы не следятся сервером.** Вызов выполняется с `redirect: 'manual'` и
`stopOnRedirect`: при 3xx-ответе upstream guard пишет запись egress (`allowed`, статус 3xx) и
возвращает ответ как есть — сервер **не** идёт по `Location` сам (иначе редирект увёл бы
запрос на непроверенный хост в обход политики). `Location` переписывается **строго**
(`rewriteAddonLocation` → `string | null`): на прокси-префикс
`/api/v2/addons/<encodeURIComponent(name)>/ui` переводится только абсолютный URL на origin
`uiBaseUrl` под `basePath` либо path-absolute под `basePath`; всё прочее (чужой origin,
path-absolute вне `basePath`, `//host`, не-HTTP схема, невалидный URL, относительный путь) —
**502** `{error: {code: 'ADDON_UI_UNAVAILABLE', message}}`: чужой редирект наружу не отдаётся.
Каждый следующий хоп браузер проходит через прокси **заново** — с новой проверкой egress.

**Транспорт и ответ.** Исходящий вызов — `egressFetchLong` (ADR-099, TLS/прокси инстанса) с
пиннингом адреса соединения (`pinTransport`: адрес коннекта = проверенный политикой адрес,
PROP-100/ADR-158; для тестовой инъекции транспорта пиннинг выключен),
`signal` клиента отменяет upstream; сетевая ошибка после успешной проверки адреса → **502** `{error: {code:
'ADDON_UI_UNAVAILABLE', message}}`. Тело ответа — стрим, статус сохраняется. Заголовки ответа:
удаляются hop-by-hop (`connection`, `keep-alive`, `transfer-encoding`, `upgrade`, `proxy-*`),
`content-length`, `content-encoding` (транспорт декодирует), `set-cookie`; удаляется
`x-frame-options`; для HTML-документа панели (`content-type: text/html…` или
`application/xhtml+xml`) выставляется `Cache-Control: no-cache` (обновление аддона
достаётся браузеру без hard reload, ревалидация по `ETag`/`Last-Modified`; запись ставится
только если upstream не прислал `no-store`/`private` — такие значения сохраняются как есть;
не-HTML ответы не меняются); из `content-security-policy` вырезается директива `frame-ancestors`
**во всех политиках** (несколько одноимённых заголовков Fetch склеивает через `, ` —
обрабатывается каждая политика; остальные директивы сохраняются, пустые политики и пустой
заголовок удаляются); `location` обрабатывается как описано выше.

**Trust-модель.** Панель встраивается в рабочую область iframe'ом в `sandbox` **без**
`allow-same-origin` (`sandbox="allow-scripts allow-forms allow-popups allow-modals
allow-downloads"`): у панели opaque origin (`'null'`) — она не видит DOM Synth, не читает
cookie сессии и не ходит в API Synth от имени пользователя; `clipboard-read` не выдаётся
(`allow="clipboard-write; fullscreen"`). Доступ к прокси UI-панели — по короткоживущему
capability-токену панели (`POST /api/v2/addons/:name/ui-session`, `synth_uipt_…`, TTL 3600 с,
привязка к паку и пользователю), который панель получает мостом `synth:context.token` и шлёт
в `Authorization: Bearer` (CORS только для `Origin: null`, без
`Access-Control-Allow-Credentials`). Остаточный риск — принятое доверие «аддон установлен и
одобрен ADMIN» (адрес стенда и токен пака — под управлением ADMIN; `uiBaseUrl` в теле
установки — только ADMIN): одобренный код аддона распоряжается выданным ему панельным токеном
(прокси этого пака в пределах TTL) и видит `X-Synth-User`/`X-Synth-Roles`. Аудит открытий
панелей не ведётся; панельный токен в журнал egress не пишется.

## 6. Источники

| Компонент | Файл |
|---|---|
| Backend app + middleware + SSE/WS | `packages/backend/src/app.ts` |
| Backend роуты | `packages/backend/src/routes/*.ts` |
| Backend auth/RBAC | `packages/backend/src/auth/middleware.ts`, `auth/oidc.ts` |
| Service-key scopes (ADR-052) | `packages/core/src/server/service-scope.ts`, `packages/backend/src/auth/service-scope.ts` |
| Service-key store/роуты (ADR-052) | `packages/core/src/storage/service-api-key-store.ts`, `packages/core/src/server/routes/service-keys.ts` |
| Публичный OpenAPI (ADR-052, этап III) | `packages/core/src/server/openapi/public-openapi.ts` |
| SDK публичного API (ADR-052, этап III) | `packages/sdk/*` (`@itphx/synth-sdk`) |
| Webhooks store/журнал/роуты/движок (ADR-052) | `packages/core/src/storage/webhook-store.ts`, `packages/core/src/storage/webhook-delivery-store.ts`, `packages/core/src/server/routes/webhooks.ts`, `packages/core/src/engine/webhooks/*` |
| Admin-API обслуживания инстанса (ADR-091/ADR-092) | `packages/core/src/server/routes/maintenance.ts`, `packages/core/src/maintenance/*` |
| Аналитика и отчёты (ADR-102) | `packages/core/src/server/routes/analytics.ts`, `packages/core/src/analytics/*`, `packages/shared/src/types/analytics.ts` |
| Пакеты расширений и пайплайны (ADR-100) | `packages/core/src/server/routes/packs.ts`, `packages/core/src/server/routes/pipelines.ts`, `packages/core/src/engine/events/pipeline-tracker.ts`, `packages/core/src/storage/ports/pack-repository.ts`, `packages/core/src/storage/ports/pipeline-repository.ts`, `packages/shared/src/types/pack.ts`, `packages/shared/src/types/pipeline.ts` |
| UI-панели аддонов: прокси, панельный токен, CORS и `uiBaseUrl` (ADR-165 §1/§8) | `packages/core/src/server/routes/addon-ui.ts`, `packages/core/src/server/routes/addon-ui-tokens.ts`, `packages/core/src/server/routes/addon-ui-cors.ts`, `packages/core/src/server/routes/packs.ts`, `packages/core/src/storage/ports/pack-repository.ts`, `packages/storage-postgres/src/{ports/packs.ts,migrations/067-pack-ui-base-url.ts}`, `packages/shared/src/types/{pack,addon-bridge}.ts`, `packages/ui/src/lib/{addonBridge.ts,addonAvailabilityCache.ts}`, `packages/ui/src/components/addon/AddonPanelTab.tsx` |
| Пайплайны проекта, прогоны и шаблоны (ADR-101, Э6) | `packages/core/src/server/routes/pipeline-project-routes.ts`, `packages/core/src/engine/pipelines/*`, `packages/core/src/storage/ports/project-pipeline-repository.ts`, `packages/core/src/storage/ports/pipeline-run-repository.ts`, `packages/shared/src/types/pipeline-engine.ts` |
| Плагины (ADR-090) | `packages/core/src/server/routes/plugins.ts`, `packages/core/src/engine/plugins/*` (хост, загрузчик, установщик, рантайм), `packages/shared/src/types/{pack,plugin-audit,plugin-lock,plugin-scan,prompt-blocks,llm-filters,plugin-tools}.ts` |
| Внешние доступы (ADR-105) | `packages/core/src/server/routes/oauth.ts`, `packages/core/src/engine/oauth/*` (клиент, сервис, реестр, аудит), `packages/core/src/storage/external-credential-store.ts`, `packages/core/src/storage/ports/{external-credential-repository,credential-audit-repository}.ts`, `packages/shared/src/types/external-credentials.ts` |
| Память: портал, провайдеры и метрики (ADR-107 / ADR-160, PROP-047) | `packages/core/src/server/routes/memory.ts`, `packages/core/src/engine/memory/{providers,policy}.ts`, `packages/core/src/metrics/collectors/memory.ts`, `packages/core/src/storage/ports/{memory-fact-repository,memory-index-repository}.ts`, `packages/core/src/engine/plugins/{scoped-memory,secrets-service,settings}.ts`, `packages/core/src/storage/memory-migrations.ts`, `packages/storage-postgres/src/migrations/059..063-*.ts` |
| Фоновые прогоны: реестр, сервисы, HTTP-контур (ADR-111, PROP-096/097) | `packages/core/src/server/routes/processes.ts`, `packages/core/src/engine/background/*`, `packages/core/src/engine/processes/*`, `packages/core/src/storage/ports/background-run-repository.ts`, `packages/backend/src/routes/processes.ts`, `packages/shared/src/types/background.ts` |
| Worktrees: сервис, порт инвентаря, HTTP-контур, событие (ADR-114) | `packages/core/src/engine/worktree/*`, `packages/core/src/storage/ports/worktree-repository.ts`, `packages/core/src/storage/file-worktree-store.ts`, `packages/core/src/server/routes/projects.ts`, `packages/core/src/server/routes/sessions.ts`, `packages/core/src/engine/tools/worktree.ts`, `packages/shared/src/types/worktree.ts` |
| Терминалы: сервис, кольцевой буфер, аудит, метрики, снимки, HTTP-контур (ADR-132) | `packages/core/src/engine/terminal/*`, `packages/core/src/server/routes/terminals.ts`, `packages/core/src/server/app/terminal-service.ts`, `packages/core/src/server/app/terminal-port.ts`, `packages/shared/src/types/bus-events.ts` |
| Секреты vault: порт, реализация, HTTP-контур, ротация ключа (ADR-151) | `packages/core/src/server/routes/secrets.ts`, `packages/core/src/storage/vault-secret-store.ts`, `packages/core/src/storage/ports/vault-secret-repository.ts`, `packages/core/src/security/{crypto,rotate}.ts`, `packages/core/src/maintenance/doctor.ts`, `packages/backend/src/routes/secrets.ts`, `packages/shared/src/types/vault-secrets.ts` |
| Таймеры и будильники: движок, порты, HTTP-контур (PROP-141, этап 5 B-2) | `packages/core/src/engine/timers/*`, `packages/core/src/storage/ports/timer-repository.ts`, `packages/core/src/storage/file-timer-store.ts`, `packages/core/src/storage/file-timer-firing-store.ts`, `packages/core/src/server/routes/timers.ts`, `packages/backend/src/routes/project-access.ts`, `packages/shared/src/types/timers.ts` |
| Архив/«Избранное»/«завершена» и per-user настройки (ADR-154) | `packages/core/src/sessions/{user-settings-service,archive-preflight,session-events}.ts`, `packages/core/src/storage/{user-settings-store.ts,ports/user-settings-repository.ts,memory/user-settings.ts}`, `packages/core/src/server/routes/user-settings.ts`, `packages/storage-postgres/src/{ports/user-settings.ts,migrations/049-user-settings.ts}`, `packages/shared/src/types/{session,project}.ts`, `packages/ui/src/stores/{userSettingsStore,sessionsStore}.ts` |
| EventHub | `packages/backend/src/events/hub.ts` |
| Rate limiter | `packages/backend/src/middleware/rate-limiter.ts` |
| Core standalone app + SSE/WS | `packages/core/src/server/app.ts` |
| Core роуты | `packages/core/src/server/routes/*.ts` |
| Core auth | `packages/core/src/auth/local.ts` |
| Контракты (`BusEvent`) | `packages/shared/src/types/index.ts` |
