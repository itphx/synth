# Гибридный режим (HYBRID)

> 🌐 [English](./en/HYBRID.md) · **Русский**

> [!NOTE]
> Пользовательский how-to по гибридному режиму — в портале документации:
> https://docs.synth.itphx.ru/deploy/hybrid/.

> Требования и статус реализации. Дата: 2026-08-31.
> Статус: реализовано и влито в основную ветку (T1–T10 ✅), интеграционные тесты (T11) — в работе.

> **Обновление (2026-09-07): лёгкий runtime-вход, общий каталог данных, устойчивость.**
> Реализовано (влито в основную ветку).
>
> - **Вход всегда лёгкий (runtime).** «Двойного входа» (логин → рестарт → ещё один
>   вход) больше нет: POST /auth/login подключает процесс на лету — без перезапуска
>   и перезагрузки страницы. Смена активного сервера происходит в рантайме
>   (connectRemote/reconnect), перезапуск не нужен.
> - **Общий каталог данных.** Локальные данные (сессии/проекты/провайдеры/модели/
>   workspace) лежат в ЕДИНОМ dataDir процесса и НЕ зависят от сервера. Профильные
>   каталоги `{baseDataDir}/profiles/{id}` и миграция credentials в профиль удалены.
> - **Профили = мета-реестр для UX.** `~/.config/synth/profiles.json` (0600,
>   атомарно) хранит только `{id, url, label, lastUsedAt, username}`: известные
>   серверы (knownServers), последний использованный (lastServer), предзаполнение
>   формы входа. Credentials — единый мульти-серверный файл
>   `~/.config/synth/credentials.json` (`Record<backendUrl, RemoteCredentials>`).
>   Модуль: `packages/core/src/profiles.ts`.
> - **Адрес при старте.** `serve --connect <url>` → адрес из флага; без `--connect`
>   подставляется lastProfile из реестра (тихий авто-вход после listen);
>   `--no-auto-profile` — нейтральный запуск (адрес вводится в форме входа UI).
> - **ConnectionWatcher.** Фоновый watcher
>   (`packages/core/src/server/connection-watcher.ts`) каждые ~15 с проверяет
>   доступность backend (`/health`) и валидность токена (`/auth/status`);
>   `/hybrid/status.connected` теперь отражает РЕАЛЬНУЮ доступность (раньше — лишь
>   наличие сессии). При падении сервера connected=false (UI-баннер offline), при
>   возврате — авто-подключение по сохранённым credentials (не чаще 1/30 с), при
>   невалидном токене — пересоздание сессии (refresh). Стартует после listen,
>   останавливается при graceful shutdown.
> - **Форма входа (UI).** Поле «Сервер» в гибридном режиме показывается ВСЕГДА
>   (адрес редактируемый — при протухшем токене можно сменить сервер);
>   предзаполняется lastServer (затем backendUrl), варианты — datalist из
>   knownServers. «Выйти» = runtime disconnect + удаление credentials активного
>   сервера + best-effort revoke refresh-токена на Keycloak + очистка cookie;
>   мета-профиль при этом НЕ удаляется.
> - **hybrid.sh.** Локальный API-ключ в сводке больше не печатается (опция
>   `--print-api-key`); цикл перезапуска при exit-коде 77 и `SYNTH_RESTARTABLE`
>   удалены — запуск serve однократный.

> **Обновление (2026-09-04).** Финальный слой «вход без Keycloak-ритуала»:
>
> - **Runtime-подключение.** Гибрид переведён на `RemoteConnection`: сервер
>   (`serve --connect`) стартует «холодным» и НЕ блокирует запуск device flow'ом.
>   После listen тихо выполняется авто-логин по сохранённым credentials
>   (`connectFromSaved`) или по `--token`; при отсутствии credentials пользователь
>   входит прямо в UI.
> - **Единая личность.** Вход в UI — ROPC «за кулисами» (логин/пароль): серверная
>   личность (username + роли + профиль) приходит с сервера и становится локальной
>   сессией core. Поле «Сервер» (адрес) показывается всегда в гибридном режиме —
>   при протухшем токене можно сменить адрес (см. «Обновление (2026-09-07)»).
> - **Дискавери OIDC.** Локальный core узнаёт issuer/client_id с сервера
>   (`GET {server}/auth/oidc-meta`) с fallback на `--oidc-issuer`/`--oidc-client-id`.
>   Эндпоинт выкачен на боевой K3s (`synth-backend`), работает
>   дискавери без fallback.
> - **Без device flow в пользовательском пути.** Кнопка «Вход через браузер» и
>   модалка удалены из UI; эндпоинты `/auth/device-start`, `/auth/device-check` и
>   CLI `synth connect` остаются для обратной совместимости/автоматизации, но из UI
>   не вызываются.

## Цель

Пользователь запускает Synth **локально** (`synth serve`), локальная копия
**подключается к серверу** (backend в K3s на `synth.k3s.itphx.loc`).
В гибридном режиме доступны **и локальные, и удалённые проекты/сессии**.
Все запросы к LLM **централизованы** — проходят через сервер (ключи, модели,
аудит — только на сервере).

## Принятые решения (2026-08-31)

| № | Вопрос | Решение |
|---|--------|---------|
| 1 | Исполнение удалённых сессий | **Модель A**: удалённые сессии исполняются сервером; локальный core — тонкий клиент (проксирует API и события) |
| 2 | LLM для локальных сессий | **LLM Proxy на backend**: локальные сессии в гибриде тоже ходят за LLM через сервер |
| 3 | Аутентификация | **OIDC** (Keycloak): пользовательский вход — логин/пароль (ROPC «за кулисами»); device flow сохранён как технический fallback |
| 4 | Видимость миров | Локальный мир **персональный**; предусмотреть операции: **publish** локального проекта → сервер и **fork** удалённого проекта → локально |
| 5 | Точка входа UI | **Только локальный UI** (браузер на localhost, агрегирует оба мира) |

## Архитектура (Модель A)

```
Машина пользователя                            Сервер (K3s)
┌──────────────────────────────┐   HTTPS      ┌────────────────────────────────┐
│  Browser → localhost UI      │              │  synth-backend (:5000)          │
│  └─ @itphx/synth-ui (SPA)    │              │  ├─ OIDC (Keycloak) / device    │
│       │ WS/SSE               │              │  ├─ RBAC (ADMIN/USER/...)        │
│  synth-core (serve :4300)    │  ──────────► │  ├─ ChatOrchestrator (движок)    │
│  ├─ локальный мир            │  /api/v2/*   │  │   └─ удалённые сессии         │
│  │   ├─ sessions/projects    │  (remote     │  ├─ LLM Proxy (/api/v2/llm)     │
│  │   ├─ локальные файлы      │   клиент)    │  │   └─ gateway (ADR-036)        │
│  │   └─ локальный ollama?    │              │  ├─ центральные провайдеры       │
│  │                           │  ◄────────── │  │   (ключи на сервере)          │
│  ├─ RemoteBackendClient      │  SSE         │  ├─ события /api/v2/events      │
│  │   └─ /api/v2/* + /ws      │  /ws/events  │  └─ сессии/проекты/файлы (PVC)   │
│  └─ RemoteEventBridge        │              │                                   │
└──────────────────────────────┘              └────────────────────────────────┘
```

Принципы:

- **Локальный core — единая точка входа** для локального UI: агрегирует
  локальный и удалённый миры, маршрутизирует запросы по origin сессии/проекта.
- **Удалённые сессии исполняются сервером**: локальный core для них — тонкий
  клиент (создание/чтение/промпт/события/файлы/гит — через `/api/v2/*` сервера).
- **Локальные сессии исполняются локально**, но их LLM-запросы идут через
  **LLM Proxy** на сервере → централизованный аудит (ADR-036) и доступ к
  корпоративным моделям/ключам без их утечки на машину пользователя.
- **Идентификация сущностей**: namespace `local:` / `remote:` (или поле
  `origin`), чтобы исключить коллизии UUID между мирами.

## Ключевые потоки

### 1. Подключение (ROPC; device flow — технический fallback)

```
synth serve --connect https://synth.k3s.itphx.loc
  → UI: вход логином/паролем
  → local core вызывает POST /auth/login (ROPC «за кулисами», Keycloak)
  → серверная личность становится локальной сессией core
  → local core сохраняет токены в ~/.config/synth/credentials.json (600)
```

- Credentials: access_token + refresh_token (+ issuer/clientId), автообновление;
  refresh-токен — offline (`offline_access`), см. §3.1.
- Команды: `synth connect`, `synth disconnect`, статус в UI.
- Эндпоинты `/auth/device-start`, `/auth/device-check` и CLI `synth connect` сохранены
  для обратной совместимости/автоматизации, но из UI device flow не вызывается.

> **Примечание (2026-09-07).** Пользовательский путь — вход в UI логином/паролем
> (ROPC «за кулисами»), device flow из UI убран. Вход всегда лёгкий (runtime): адрес
> задаётся `--connect` или берётся lastProfile из реестра при старте (тихий авто-вход
> после listen); либо процесс стартует нейтрально (`--no-auto-profile`), и адрес
> вводится в форме входа — процесс подключается к этому серверу на лету, без
> перезапуска. Локальные данные — единый dataDir (не зависят от сервера); смена
> сервера — через «Выйти» → вход на другой адрес в той же форме.

### 2. Агрегация миров

- `GET /api/v2/projects` (локальный core) → локальные + удалённые проекты
  (через RemoteBackendClient), с полем `origin: local|remote`.
- `GET /api/v2/sessions` → аналогично. Фильтр `origin`.
- Операции с удалёнными сущностями — проксируются на сервер; мутации требуют
  подтверждения в UI (удаление, переключение проекта).

### 2.1 Правая панель в гибриде

- Память удалённой сессии (`GET /sessions/:id/memory`), проектный скоуп MCP и
  скиллов (`/projects/:id/mcp|skills`), worktree'ы (`/projects/:id/worktrees*`),
  пайплайны/прогоны/шаблоны (`/projects/:id/pipelines*`, `/pipeline-runs/*`,
  `/pipeline-templates`) для `remote:`-сущностей **проксируются на сервер** —
  права и данные проверяет он же.
- **Проектные инструкции (`GET /api/v2/context/instructions`) — origin-aware.**
  Локальную сессию/проект резолвит локальный core (для сессии — каталог
  worktree, если сессия к нему привязана, иначе workspace проекта), а
  `remote:`-сессию/проект — удалённый сервер; ответ удалённой стороны
  возвращается с id в форме `remote:<uuid>`. Поэтому слепой прокси к
  `/api/v2/context` на этот точный путь **не применяется** (остальной
  `/api/v2/context/*`, включая `/context/files`, проксируется как раньше).
- **Все панельные `:id`-маршруты сессии — origin-aware.** Для `remote:`-сессии
  проксируются `optimization*`, `mcp`, `secrets`, `notes*`, `stats`, `prompt`,
  `references*`, `questions*`, `children`/`tree`, `fork`, `messages/:messageId`,
  `clear`, `resume-subagent` (плюс `memory`/`messages`/`abort`/`permissions`/
  `summarize`/`background`). Вложенные id (`source_session_id`/`sourceSessionId`
  в `references`/`messages/merge`, `refSid` при удалении ссылки) уходят на сервер
  **без** префикса, а ответы возвращаются с `remote:`-ссылками (DTO сессии,
  детей и дерева, `sessionId` ссылок и вопросов); id заметок/сообщений/вопросов
  адресуются внутри своего мира и не префиксуются. Значит, правые вкладки
  («Сессия», «Статистика», «Контекст», «Ссылки», док вопросов) в гибриде
  показывают данные удалённой стороны, а не 404.
- Идентификаторы индексов памяти, пайплайнов и прогонов в ответах этих роутов
  приходят с префиксом `remote:` (индекс/пайплайн/прогон живут на сервере);
  id worktree'а не префиксуется — он адресуется внутри `remote:`-проекта.
- Портал памяти локального инстанса (`GET/POST/PATCH/DELETE /memory/*`) — это
  ресурс **локального** мира: чтение (`/indexes`, `/status`, `/facts`, `/graph`)
  обслуживает только локальные записи, а мутации индекса проксируются лишь при
  `remote:`-id/`projectId`.
- `/api/v2/mcp/registry` есть только у managed backend; в standalone он
  недоступен. UI берёт список MCP-серверов проекта из `knownServers` ответа
  `GET /projects/:id/mcp`, а реестр использует лишь как необязательный источник
  бейджа «системный» (падение реестра не обнуляет блок). Источник каждого
  известного сервера (`local`/`server`) приходит в том же ответе полем
  `sources` — по нему UI рисует бейдж «серверный»
  ([ADR-125](./arch_decisions/adr-125-hybrid-remote-mcp.md)).

### 2.2 MCP в локальных сессиях (ADR-125)

Серверные MCP-серверы доступны **локальным** сессиям гибрида: их исполняет
backend, а локальный core получает к ним доступ через серверный контракт —
секреты, URL и сеть не покидают сервер.

- **Режимы доставки** (`remoteMode` в записи реестра, дефолт `auto`):
  `auto` — `relay` для `http`/`sse` и `tools` для `stdio`; `relay` — полноценный
  MCP-клиент на `/api/v2/mcp/relay/:name`; `tools` — tool-level proxy
  (`/api/v2/mcp/remote/{servers,tools,call}`). Неудачный relay — **всегда**
  деградация в `tools` с причиной в статусе, а не отказ.
- **Скоуп и дефолты — как у удалённых сессий:** системный мастер → проектный
  гейт `project.mcp.enabled` → сессионный снимок. Существующие проекты
  получают серверные `enabledByDefault` **авто-сидом** (идемпотентно, маркер
  `project.mcp.remoteSeeded`); новые проекты — сид из `enabledByDefault`.
- **Оффлайн/сбой:** серверы остаются в `GET /sessions/:id/mcp` со
  `status:'error'` и причиной (`error`); тулы не предлагаются до реконнекта,
  причина видна и в блоке `mcp.status` промпта.
- **Relay stateless** (ограничения): JSON-ответ вместо стриминга, без
  progress/elicitation/resources/prompts и server-initiated уведомлений;
  `GET`/`DELETE` → `405 MCP_RELAY_SESSIONLESS`.
- **Признак фичи** — `features.remoteMcp` в `GET /api/v2/meta` (аддитивно,
  только backend): у старого backend признака нет → фича молча выключена.

Подробности — [ADR-125](./arch_decisions/adr-125-hybrid-remote-mcp.md),
контракт — [docs/API_V2.md](./API_V2.md) §5.16.

### 3. Централизация LLM

- Удалённые сессии: LLM вызывает серверный движок (уже так).
- Локальные сессии: `ProviderPool` локального core получает провайдера типа
  `remote`, который направляет запрос в `POST /api/v2/llm/chat/completions` на сервере;
  сервер прогоняет через gateway (ADR-036: аудит, обфускация, rate limit) и
  реального провайдера.
- Политика: **в гибриде локальные провайдеры запрещены полностью** — все
  LLM-запросы идут только через сервер (централизованные ключи/модели).

#### 3.1 Токен гибрида: offline-сессия и refresh

Токен для `/api/v2/llm/chat/completions` берётся у `RemoteSession.getToken()`.
Чтобы длинные ходы и саб-агенты не падали посреди работы с «сессия истекла»:

- **Вход запрашивает `offline_access`**: ROPC — `scope=openid offline_access`,
  device flow — `openid profile offline_access`. Если сервер scope не разрешает
  (`invalid_scope`), клиент автоматически повторяет вход без него — вход работает,
  но остаются ограничения обычной OIDC-сессии.
- **Зачем:** обычная SSO-сессия Keycloak ограничена `ssoSessionIdleTimeout` и
  `ssoSessionMaxLifespan` (на test — 30 мин и 10 ч; refresh обновляет idle, но не
  max lifespan), поэтому после 10 ч или паузы >30 мин refresh отдаёт `invalid_grant`,
  и пользователь видит «Сессия на сервере истекла». Offline refresh-токен живёт по
  `offlineSessionIdleTimeout`/`offlineSessionMaxLifespan` realm (на test — 30/60 дней)
  и от SSO-сессии не зависит.
- **Refresh — single-flight** (параллельные LLM-вызовы ждут один запрос: иначе гонка
  на token-endpoint при ротации refresh-токена давала `invalid_grant`) и с запасом
  **60 секунд** до истечения access-токена — токен не успевает умереть в середине
  вызова.
- **Сетевой сбой refresh — recoverable:** `RemoteError('OFFLINE')` классифицируется
  как `network_error`, ход уходит в обычный retry. Если токен ещё формально жив
  (сработал только запас), возвращается он — блип сети не валит шаг.
- **Истёкшая сессия — терминальна:** `invalid_grant`/`AUTH` → `getToken()` возвращает
  `null`, провайдер бросает `RemoteAuthExpiredError` (`error_type: 'remote_auth_expired'`,
  i18n-ключ `router.remote_auth_expired` — «Сессия на сервере истекла — войдите в гибрид
  заново»), ретраев нет. UI показывает действие «Войти в гибрид заново» и в inline-блоке
  ошибки хода, и в плашке над композером.
- **issuer/clientId сохраняются в credentials**: после рестарта refresh идёт по
  сохранённым параметрам, даже если `GET /auth/oidc-meta` недоступен; без обоих
  параметров сессия не строится «наполовину» — честный отказ с просьбой войти заново
  (иначе access-токен тихо истечёт через 5 минут).
- **Уже сохранённые credentials** (без `issuer`/`clientId` и с обычным refresh-токеном)
  продолжают работать до истечения SSO-сессии; чтобы получить offline-токен, нужно
  **один раз войти заново** после обновления (выход → вход в UI или `synth connect`).

### 4. События

- RemoteEventBridge: локальный EventHub подписывается на SSE `/api/v2/events`
  сервера и транслирует события удалённых сессий в локальный WS/SSE для UI.
- Стриминг ответов удалённых сессий проксируется с сервера.

### 5. Publish (локальный проект → сервер)

```
synth project publish <local-id> --remote
  → создать/обновить проект на сервере
  → (опционально) залить workspace-файлы
  → перенести сессии? (решается отдельно)
```

### 6. Fork (удалённый проект → локально)

```
synth project fork <remote-id> --local
  → склонировать проект с сервера в локальный мир
  → (опционально) склонировать git-репозиторий, скачать workspace
```

### 7. Плагины в гибриде

Слой плагинов в гибриде разведён на две стороны ([ADR-090](./arch_decisions/adr-090-extension-api.md)
Ф7, §«Гибрид»).

**Политика сервера.** Секция `plugins.hybrid` в конфиге сервера (и в runtime-настройках
`/api/v2/settings/plugins`): `mode: off | allowlist` (дефолт `off` — сервер не ограничивает
плагины) и `allow` — имена разрешённых плагинов. При `allowlist` пустой список означает «не
разрешён никто».

**Что делает клиент (локальный core).** При подключении к серверу узнаёт публичный сигнал
`plugins: { enabled, mode }` (`GET /auth/oidc-meta`) и — аутентифицированным запросом — полный
allow-list (`GET /api/v2/settings/plugins`, блок `hybrid`). Перед **активацией** плагина сверяется с
политикой: режим `allowlist` и плагина нет в списке → отказ `plugin.hybrid_not_allowed`. Сервер
недоступен или политика неизвестна → плагин работает, но помечается «не проверен сервером»
(cooperative-режим, Уровень 1). Гейт относится к активации, а не к установке.

**Что делает сервер.** Выдаёт плагину **server-scoped токен** (`POST /api/v2/plugins/token`,
ADMIN): service-key с привязкой к `plugin_id`. Такой ключ сервер принимает только с заголовком
`X-Synth-Plugin-Id` и тем же значением, со scope `plugins:invoke` и — при `allowlist` — с именем
плагина в allow-list (Уровень 2; отказы 403 `PLUGIN_ID_MISMATCH`/`SCOPE_REQUIRED`/
`PLUGIN_NOT_ALLOWED`, fail-closed, правило действует на все серверные API).

**Что остаётся на владельце локального контура.** Уровень 1 — политика соответствия, а не
принуждение: сервер не может проверить, что клиентский core действительно сверился с политикой, а
исполняемый код плагина на клиенте остаётся под ответственностью владельца локальной машины.
Гарантию на стороне сервера даёт Уровень 2 (привязанный токен). Уровень 3 (attestation) — вне
объёма.

## Текущее состояние (что уже есть)

- Backend в K3s = полноценный движок in-process (ChatOrchestrator, сессии,
  проекты, файлы, git, SSE `/api/v2/events`), центральные провайдеры, OIDC+RBAC.
- Backend API v2: sessions, projects, messages, queue, fs, git, providers,
  models, agents, mcp, audit, logs, settings. **Нет exec/shell эндпоинта.**
- Core standalone: полный движок + UI; локальный auth (API key).
- Общие zod-контракты в `@itphx/synth-shared` (core и backend — один контракт).
- UI: TransportClient (WS→SSE фоллбек), GlobalTransportIndicator.

## Объём работ (гэпы → задачи)

### P1 — база гибрида
1. **Конфиг** — секция `remote` в `synthConfigSchema`
   (`packages/shared/src/config/types.ts`):
   `{ enabled, backendUrl, auth: { type: 'device', ... }, llm: 'server'|'local'|'auto', worlds: { local, remote } }`.
2. **CLI** — `synth serve --connect <url>` (+ `synth connect|disconnect`) в
   обёртке `@itphx/synth`; статус подключения.
3. **OIDC device flow** — клиент в core (`remote/device-flow.ts`), хранение
   credentials, refresh токена.
4. **RemoteBackendClient** — HTTP-клиент к `/api/v2/*` сервера
   (`packages/core/src/remote/client.ts`): auth, таймауты, ретраи, ошибки
   «сервер недоступен», общие zod-схемы.
5. **Агрегация** — объединённые списки проектов/сессий с `origin`,
   маршрутизация запросов по миру, namespace коллизий.
6. **UI** — бейджи «локально/удалённо», индикатор подключения,
   подтверждение удалённых мутаций.

### P2 — централизация LLM
7. **LLM Proxy endpoint** на backend (`/api/v2/llm/chat/completions`, OpenAI-совместимый):
   принимает запросы, прогоняет через gateway (ADR-036), вызывает провайдера.
8. **Провайдер `remote`** в `ProviderPool`/`ProviderFactory` core — локальный
   движок использует сервер как источник LLM.
9. **Политика провайдеров** в гибриде — запрет всех локальных провайдеров,
   LLM только через сервер.

### P3 — события и сущности
10. **RemoteEventBridge** — SSE сервера → локальный EventHub → UI; прокси
    стриминга ответов.
11. **Publish / Fork** — операции переноса проектов между мирами.
12. **Offline-деградация** — недоступность сервера: удалённые сессии неактивны,
    локальные работают, статус в UI.

### P4 — документация и тесты
13. **Документация** — README, ARCHITECTURE.md, AGENTS.md; возврат SPEC/plan
    в `synth/` с разделом гибрида.
14. **Интеграционные тесты** — локальный core + поднятый backend: удалённая
    сессия, локальная сессия с LLM через сервер, события, offline.

## Статус реализации (2026-08-31)

Гибрид реализован и влит в основную ветку.

| Часть | Статус | Что сделано |
|---|---|---|
| T1 — конфиг + remote-клиент + device flow | ✅ | `remoteConfigSchema`, `RemoteBackendClient`, `DeviceFlowClient`, credentials store (0600, атомарно) |
| T2 — CLI | ✅ | `synth serve --connect`, `synth connect|disconnect`, `--oidc-issuer/--oidc-client-id/--token`, `RemoteSession.getToken()` (авто-refresh) |
| T3 — агрегация миров | ✅ | `origin` в DTO, `remote:<id>` namespace, merge списков, маршрутизация по миру, форвардинг prompt/fs/messages/queue |
| T4 — UI | ✅ | `OriginBadge`, `HybridStatusIndicator` (polling 30с), подтверждение удалённых мутаций, селектор «где создать», статус-эндпоинт `/api/v2/hybrid/status` |
| T5 — LLM Proxy | ✅ | `POST /api/v2/llm/chat/completions` (OpenAI-совместимый, stream/non-stream), Gateway ADR-036, аудит, rate limit |
| T6 — RemoteProvider | ✅ | `RemoteProvider` в core, инъекция `synth-remote` in-memory, политика запрета локальных провайдеров (`remote.llm=server`), слияние моделей |
| T7 — RemoteEventBridge | ✅ | `EventBus.subscribeAll`, SSE-мост backend → локальный EventBus → UI, реконнект с backoff, переписывание id в `remote:<id>` |
| T8 — publish/fork | ✅ | `synth project publish/fork`, backend export/import сессий, прямая синхронизация файлов (walk + fsWrite/fsUpload/fsDownload), e2e подтверждён |
| T9 — offline-деградация | ✅ | Списки деградируют (локальный мир + warn), явные remote-операции → 502 OFFLINE (remoteErrorToHttp), `getToken()` не роняет поток при ошибке refresh, UI: баннер «сервер недоступен», селектор «где создать» → только «Локально», remote-сущности приглушены (opacity + тултип), индикатор красный |
| T10 — документация | ✅ | README.md, ARCHITECTURE.md, AGENTS.md, CONFIGURATION.md — гибрид описан как реализованный сценарий |
| T11 — интеграционные тесты | ⏳ | Unit/route-тесты по каждой части есть; отдельный интеграционный сценарий «core+backend» — остаётся |

> **Обновление (2026-09-07).** Лёгкий runtime-вход с общим каталогом данных
> (`--no-auto-profile` — нейтральный запуск), мета-реестр профилей серверов для UX,
> ConnectionWatcher и постоянное поле «Сервер» в форме входа — реализовано
> (2026-09-07, влито в основную ветку). Таблица выше описывает базовый слой
> и остаётся актуальной.

## Открытые вопросы → решено (2026-08-31)

| № | Вопрос | Решение |
|---|--------|---------|
| 1 | Какие локальные провайдеры разрешены в гибриде (локальный ollama — да/нет)? | **Никаких локальных провайдеров.** Только централизованные (через сервер) |
| 2 | Переносятся ли сессии при publish/fork (или только проект + файлы)? | **Переносятся** (проект + файлы + сессии) |
| 3 | Механика заливки/скачивания workspace-файлов при publish/fork | **Прямая синхронизация файлов** (не git) |
| 4 | Нужен ли exec/shell API на backend для удалённых сессий | **Не требуется** (Модель A: сервер исполняет сам in-process) |

# Гибрид — core-специфика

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
