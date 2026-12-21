# MCP — core-специфика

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
- Circuit breaker: 5 ошибок подключения → блокировка на 60 c (`engine/mcp/manager.ts`; счётчик — отдельная карта `_failures`, поэтому учитываются и неудачные `connectServer`, когда записи в `_servers` ещё нет).
- **Прогрев при старте и подключение по включению** (`server/app/mcp-warmup.ts`): `warmupMcpServers` (вызывается из `main.ts`/`packages/synth/src/cli.ts` после `server.listen` в standalone и из `packages/backend/src/main.ts` после `handle.listen` в managed — хэндл `warmupMcpServers` есть у обоих приложений) подключает серверы, включённые по умолчанию (instance-записи `enabledByDefault` + проектные `project.mcp.defaultOn`, только системно включённые) — панель «MCP-серверы» после рестарта показывает `подключён`, а не `не подключён` до первого хода. `PUT /sessions/:id/mcp` подключает включённые серверы (`orchestrator.ensureMcpServersConnected` — в standalone и в собственном роуте managed backend), `PUT /projects/:id/mcp` — серверы из `project.mcp.defaultOn` (опция `connectMcpServers`, проброшена в обеих точках сборки) — best-effort, вне хода; статусы уходят слушателем `McpManager` (`mcp.updated`, `action: 'status'`). `createStandaloneApp`/`createBackendApp` сам прогрев не запускает — метод на хэндле (чтобы тесты не поднимали процессов).
- **Статус сервера и его живое обновление.** `getServerStatus` — `connected` | `error` | `circuit-open` | `disconnected` (`disconnected` — ещё не подключался или штатно отключён; после рестарта инстанса это норма, не ошибка). Слушатель `setStatusListener` (провод — `server/app/deps.ts`) публикует `mcp.updated { action: 'status', name, status }` в инстансный канал при фактической смене статуса (connect/disconnect/ошибка/breaker/обрыв транспорта — `McpClient` зовёт `onTransportClose` на `onclose` SDK, не на нашем `disconnect()`).
- Тулы регистрируются с префиксом `{serverName}_{toolName}` и capability
  `ToolCapability.MCP`; деобфускация аргументов — в `execute` через `ObfuscationMapStore`.
- **Advisory-скан описаний (ADR-146).** При регистрации тулов `registerTools` прогоняет словарный
  детектор IPI (ru+en) по `server.description`, `server.instructions`, `tool.description` и имени
  тула; совпадения дают флаги (`getContentFlags`/`getServerContentFlags`/`getToolContentFlags`) и
  `[WARN]`-строку в блоке `mcp.servers` (для флагов сервера; список тулов из блока убран — их
  описания и схемы идут в `mcp.tools`) плюс метрику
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

## MCP в локальных сессиях гибрида (ADR-125)

- **Источник состава:** `engine/mcp/remote-mcp-source.ts` (`RemoteMcpSource`, `RemoteMcpFallbackClient`, `resolveRemoteMcpMode`) — discovery с TTL 120 с / retry 15 с через backend-контракт `GET /api/v2/mcp/remote/servers`; локальный core **не ходит** к upstream MCP и не видит секретов.
- **Клиенты:** `engine/mcp/remote-backend-mcp-client.ts` (`RemoteBackendMcpClient`, режим `tools`) и relay-клиент (`McpClient` на `/api/v2/mcp/relay/:name`) — обе ветки одной поверхности `McpClientLike`; неудачный relay **всегда** деградирует в `tools` с причиной.
- **Mенеджер:** в `engine/mcp/manager.ts` — третий вид runtime-записей (рядом с локальным реестром и серверами исполнителя): `setRemoteMcpSource`/`refreshRemoteServers`/`isRemoteServer`/`getServerError`; записи не персистятся, коллизия имён — в пользу локального сервера.
- **Релей:** `server/routes/mcp-relay.ts` (`createMcpRelayRoutes`) — фабрика в core, монтирует её **только backend**; stateless + JSON-режим (`GET`/`DELETE` → `405 MCP_RELAY_SESSIONLESS`).
- **Сид:** `server/app/remote-mcp-seed.ts` (`seedRemoteMcpProjects`, `mergeMcpSeedDefaults`) — авто-сид `project.mcp` существующих проектов, идемпотентно по `project.mcp.remoteSeeded`; публикует `project.updated`.
- **Проводка:** `server/app/hybrid-remote.ts` — применение состава по признаку `features.remoteMcp` из `GET /api/v2/meta` (старый backend → фича молча выключена), снятие записей при `disconnectRemote`.
