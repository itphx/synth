# Клиент удалённого порта

`createRemoteExecutionPort(opts): ExecutionPort` — реализация **того же**
интерфейса, что `InlineExecutionPort`; домен не различает физических
исполнителей.

- `opts`: `{ urls, token, timeoutMs?, concurrency?, failMode?, fetchImpl?, browserMcpServer?, browserTimeoutMs?, poolClass?, metricsSink? }`.
  `poolClass` (`exec`|`browser`|`sandbox`, дефолт `exec`) задаёт, что считать готовностью пула в `poolReadiness()`.
  `browserMcpServer` — имя браузерного MCP-сервера в поде, дефолт `playwright-mcp`
  (`DEFAULT_BROWSER_MCP_SERVER`, совпадает с дефолтом shared-конфига и образом).
- Таймаут одного browser-вызова: `browserTimeoutMs` (инстанс) либо `BrowserCallRequest.timeoutMs`
  (параметр `timeout` у тула) + `REMOTE_TIMEOUT_GRACE_MS`; потолок — `MAX_EXECUTION_BROWSER_TIMEOUT_MS`
  (600 000 мс), дефолт — `BROWSER_MCP_CALL_TIMEOUT_MS` (120 000 мс). Таймер только на клиенте:
  у исполнителя `POST /mcp/call` своего таймаута нет.
- Адреса перебираются **по кругу**; при **ошибке соединения** — следующий
  адрес. Ответ исполнителя (в т.ч. ошибка исполнения) поводом для failover
  **не** является: команда уже выполнена, повтор изменит её семантику.
- `failMode`: `fail` (по умолчанию) — `ExecutionError` (`EUNREACHABLE`);
  `inline-fallback` — делегирование в `InlineExecutionPort` (явная настройка
  оператора, не дефолт: тихий возврат к исполнению в процессе означал бы, что
  удалённый режим на деле не работает). Оговорка: в fallback команда
  выполняется **в процессе control plane** — `cwd` трактуется как локальный
  путь, а containment исполнителя не действует.
- `concurrency` — лимит одновременных вызовов, остальные ждут в очереди.
- `req.signal` («Стоп») → разрыв запроса; на стороне исполнителя процесс
  команды убивается (SIGTERM). Клиент бросает `ExecutionError` с причиной
  `aborted` — как и в inline-режиме.
- Таймаут HTTP-запроса — `opts.timeoutMs` (по умолчанию 30 c); если команда
  просит больший таймаут, клиентский таймаут расширяется на запас
  (`REMOTE_TIMEOUT_GRACE_MS`), иначе клиент обрывал бы команду раньше сервера.

### Контракт ошибок и готовности (PROP-135)

Классификация транспортных сбоев — один модуль (`transport-failure.ts`):

| Класс | Признаки | Что делает клиент |
|---|---|---|
| connect-класс (запрос **не** выполнен) | `isConnectCause`: `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL`, `UND_ERR_CONNECT_TIMEOUT` | `browserCall`/`execute` по всем адресам → `ExecutionError` (`EUNREACHABLE`/`spawn_failed` — `poolUnavailableError`): ленивый порт повторяет и лечит пул |
| HTTP 502/503/504 (`isPoolUnavailableStatus`) | пул/прокси ещё не готов (в т.ч. `503` для `server_unavailable` из `POST /mcp/call`) | `browserCall` → `EUNREACHABLE` (повтор прогревом) |
| неоднозначный обрыв/таймаут | `ECONNRESET`/`ECONNABORTED`/`EPIPE`/`ETIMEDOUT`/`socket hang up`; таймаут вызова (`AbortController`) → `ETIMEDOUT`, не-JSON ответ → `ETRANSPORT`; **код берётся из цепочки `cause`/`errors`** (у undici верхняя ошибка — `TypeError: fetch failed` без кода, а `ECONNRESET`/`UND_ERR_SOCKET` — в `err.cause`), нет кода неоднозначного класса в цепочке — фолбэк `ETRANSPORT`; текст — по цепочке (самая глубокая причина) | `browserCall` → **бросает** `ExecutionError` с кодом из цепочки (таймаут — `ETIMEDOUT`, `reason: 'timeout'`): повтор решает ленивый порт (только для `idempotent: true`) |
| ответ инструмента | HTTP `404`/`500` у `/mcp/call`, `isError` инструмента, нет адресов | результат `{isError:true}`: повтора нет (для «нет адресов» — конфигурационная ошибка, `EUNREACHABLE` не бросается) |

`poolReadiness(): Promise<{ready, detail?}>` — готовность пула **своего класса** (`poolClass`):
`browser` — браузерный MCP-сервер (`browserMcpServer`) в статусе `up` хотя бы на одном адресе
`GET /mcp/servers` (нет сервера в списке / `404` старого исполнителя → fallback на `/capabilities`;
никто не ответил → `{ready:false, detail}`); `exec`/`sandbox` — хотя бы один адрес отвечает на
`GET /capabilities` (свежее чтение, без TTL инвентаря). Ошибки наружу не бросаются, токена в
`detail` нет.

Вызов `browserCall` идёт через `browser-call.ts` (вынесено по бюджету размера); `idempotent` в
`BrowserCallRequest` определяет, разрешён ли повтор неоднозначного сбоя (семантика тула).

### Инвентарь пула и маршрутизация по возможностям (ADR-077 шаг A)

Состав пула известен только из `GET /capabilities` — клиент собирает
**карту «адрес → множество программ»** по всем адресам и решает по ней две
задачи.

- **Инвентарь:** `RemoteExecutionPort._ensureInventory()` — ленивое обновление
  по TTL `REMOTE_CAPABILITIES_TTL_MS = 120_000` (обновляется перед пробой/
  маршрутизацией, если снимок просрочен); запрос к адресу —
  `REMOTE_CAPABILITIES_TIMEOUT_MS = 5_000`. Не ответивший адрес помечается
  `reachable: false` — его состав **неизвестен**.
- **`probe(bin)`** (необязательный метод порта): программа доступна, если она
  есть хотя бы у одного **ответившего** адреса. Если не ответил **никто** —
  состав пула неизвестен ⇒ **fail-open** (тул не блокируется, ADR-078): команда
  падает с `EUNREACHABLE`, ошибка видна модели.
- **`capabilitySummary(bin)`** — сводка для объяснения модели: `available`,
  `missing` (сколько ответивших адресов без программы), `total`,
  `unreachable` (сколько не ответили) ⇒ деталь «в пуле: N из M».
- **Маршрутизация по `ExecRequest.requires`:** команда уходит в адрес, чей
  инвентарь покрывает **все** требуемые бинари. Адрес **без** нужного бинаря и
  адрес, **не ответивший** на `/capabilities`, в маршрутизации **не участвуют**
  (fail-closed: неизвестный состав нельзя считать подходящим). Подходящего
  адреса нет ⇒ `ExecutionError` с причиной `dependency_missing`, кодом
  `EDEPENDENCY` и текстом «в пуле: N из M». Команда без `requires` идёт по
  обычному round-robin (поведение прежнее).
- **Требования задаёт core:** `ExecRequest.requires` — строки из
  `EXECUTION_BASE_CAPABILITIES` (`git`/`rg`/`sh`/`bash`); источник — карта
  `TOOL_RUNTIME_DEP` (`toolRuntimeRequires()`). Клиент своего словаря не
  заводит.

### MCP-хостинг (ADR-077, шаг B1)

Исполнитель **поднимает MCP-серверы у себя** (stdio, `@modelcontextprotocol/client`
(SDK v2) + `StdioClientTransport` — тот же клиент, что в core) и отдаёт их инструменты и
вызовы по HTTP. Зачем: в split-топологии control plane тонкий (в образе
`synth-backend` нет Chromium и tier-4 серверов), а браузерные/SCM-инструменты
живут в toolchain'е исполнителя.

- **Конфигурация — env** `SYNTH_EXECUTOR_MCP_SERVERS`: JSON-массив
  `[{"name","command","args","env"}]`. Разбор **строгий** (невалидный JSON или
  запись → ошибка старта, fail-closed). **Пустая строка — «серверов нет»**, а не
  ошибка: так отключается дефолт образа. `env` сервера может содержать токены —
  они не логируются и не отдаются в ответах (только `name`/`status`/`toolCount`/
  `error`), вычищаются из текстов ошибок (`redactSecrets` по значениям `env`), а
  сама переменная удаляется из `process.env` после разбора
  (`scrubExecutorMcpServers`).
- **Лимиты — как в core:** connect 60 c, вызов инструмента 120 c, усечение
  результата 30 000 символов, circuit breaker 5 ошибок → cooldown 60 c.
- **Жизненный цикл — ленивый:** сервер поднимается при первом обращении
  (`/mcp/tools` — все, `/mcp/call` — нужный); до этого `status: "idle"`.
  Статусы: `idle` (не поднимался) / `up` (работает) / `down` (не поднялся —
  причина в `error`; в т.ч. после неудачного спавна). Упавший сервер
  **переподнимается** следующим обращением (circuit breaker прикрывает частые
  попытки). `close()` исполнителя закрывает MCP-серверы — дочерние процессы
  (включая Chromium) не остаются.
- **Playwright MCP — фактические условия (проверено в контейнере):**
  - `playwright-mcp` по умолчанию ищет **Google Chrome**
    (`/opt/google/chrome/chrome`), которого в образе нет ⇒ обязателен
    `--executable-path`.
  - Флага `--browser chromium` **не существует** (`--browser` =
    `chrome|firefox|webkit|msedge`).
  - Рабочие аргументы: `--headless --no-sandbox --executable-path
    /opt/synth/browser/chrome`. `--no-sandbox` нужен, потому что контейнер по
    умолчанию под root (uid 0); `--headless` — дисплея нет.
  - `/opt/synth/browser/chrome` — **стабильный симлинк** на фактический
    `chromium-<ревизия>/chrome-linux64/chrome` (создаёт
    `docker/install-tier-3.sh` резолвом по glob; версия ревизии меняется вместе
    с пином Playwright, хардкодить нельзя). Там же `headless-shell` при наличии.
  - Дефолт `ENV SYNTH_EXECUTOR_MCP_SERVERS` задан **только** во flavor'ах с
    браузером (`browser`/`full`, `docker/Dockerfile.executor`); в
    `core`/`dev`/`devops` его нет.
  - Версия браузера в образе — Google Chrome for Testing 155.x (ревизия
    `chromium-1247`), путь `chrome-linux64` (не `chrome-linux`).
- **Зависимости пакета:** `@modelcontextprotocol/client` (SDK v2, `^2.4.0`) —
  **та же версия, что в core**; `zod` — общая для монорепо версия. Иначе
  handshake и разбор результатов разойдутся. Своего MCP-клиента пакет не пишет.

### Состав toolchain'а исполнителя

- **Базовый словарь — из core:** `EXECUTION_BASE_CAPABILITIES` (`git`/`rg`/`sh`/`bash`)
  подтягивается точечным динамическим `import()` (`@itphx/synth-core`) — это
  источник истины для обеих сторон; исполнитель обязан отдавать тот же
  словарь, иначе control plane сочтёт недоступными `execute_shell` (требует
  `bash`) и другие тулы. `bash` есть в tier 0 образов (`install-tier-0.sh`).
- **Дополнительные сведения отдельно:** `EXTRA_TOOLCHAIN_BINARIES = ['python3', 'ffmpeg', 'ssh', 'scp', 'sftp', 'rsync']`
  — сообщается «для сведения», на доступность **встроенных** тулов не влияет.
  `ffmpeg` — возможность медиа-слоя (ADR-115), а не встроенного тула: core запускает
  `ffmpeg` через `engine/media/runner.ts` и маршрутизирует команду по
  `ExecRequest.requires: ['ffmpeg']`, а remote-порт выбирает адрес по этому инвентарю —
  без записи `ffmpeg` медиа-команда не нашла бы подходящий пул.
  `ssh`/`scp`/`sftp`/`rsync` — клиенты удалённого доступа (PROP-124 §4/§5): в
  `EXECUTION_BASE_CAPABILITIES` они **не** входят (в slim-образе их нет), поэтому
  remote-маршрутизация по `requires: ['ssh']`/`['rsync']` видит их только через
  этот инвентарь. В образах `rsync` — hard deps (все flavor'ы, кроме `slim`),
  `ssh`/`scp`/`sftp` — из `openssh-client` (тот же hard deps).
  Итоговый список — `resolveToolchainBinaries()`.
- **Проба различает отсутствие и «не поддержал `--version`»:** `ENOENT` ⇒
  программы нет (в отчёт не попадает); прочая ошибка (ненулевой код выхода,
  таймаут) ⇒ программа **есть** (в отчёт попадает как `present`).
- **Конфигурация:** состав определяется на старте; в тестах/особых сборках
  передаётся явно — `toolchain` в опциях сервера (`startExecutorServer({ toolchain })`),
  иначе определяется пробой. Состав отдаётся в `GET /capabilities`
  (`{ protocol, toolchain, os, arch, node, limits }`; `limits` — эффективные
  потолки таймаута и буфера вывода, см. «Лимиты исполнителя — final»).

### Образы: что появилось в flavor'ах (PROP-082)

Состав toolchain'а различается по flavor'ам — отсюда «что агент может в
поде». Образы исполнителей: `synth-executor:<v>-<flavor>`.

| Flavor | `pnpm install`/`build`/`typecheck` | `helm lint` | `ffmpeg` |
|---|---|---|---|
| `core` | нет (лёгкий образ) | нет | нет |
| `dev` | **да** | **да** | **да** |
| `devops` | **да** | **да** | **да** |
| `browser` | нет (браузерные сценарии) | нет | **да** |
| `full` | **да** | **да** | **да** |

- **Сборка монорепо** — `pnpm` (12.14.0, совпадает с `packageManager` корня) +
  `corepack`; окружение образа: `COREPACK_HOME` и `PNPM_HOME` — в `HOME`
  пользователя (uid 1000), `npm_config_store_dir` — путь store пакетов внутри
  контейнера. `pnpm install` в поде идёт **в сеть** — нужен egress к
  npm-реестру; отдельного тома под store в чарте нет.
- **Проверка репозитория (tier 5)** — `helm` (v3.22.1), `hadolint` (2.15.1),
  `shellcheck`, `yamllint`: в `dev` (→ `devops`) и `full`; из tier 2 они
  **убраны** (остались `kubectl`/`kustomize`/`tofu`/`ansible`).
- **Media-тир** — `ffmpeg`: в `dev`, `browser` и `full`; в `core` его нет.
- **Терминальный тир (tier 6) — только во flavor'ах с терминалами** (`core` →
  `dev`/`devops`, и `full`): `zsh`, `tmux` (≥ 3.3), `ncurses-term`/`ncurses-base`,
  `procps`, `vim-tiny` и Oh My Zsh в `/opt/oh-my-zsh` (upstream-репозиторий по
  `ARG OMZ_REF` — коммит: git-тегов OMZ не публикует; плагины OMZ — по фактически
  установленным бинарям). Тема Oh My Zsh — `synth`, **вендорится** в репозиторий
  (`docker/executor/themes/synth.zsh-theme`, копирует `install-tier-6.sh`;
  нет файла — ошибка сборки): путь в промпте короткий (`%c`), полный (`%~`) — при
  `ZSH_THEME_SYNTH_PATH=full`, имени хоста/пользователя нет; git-статус — в
  `RPROMPT` (плагин `git-prompt`). Конфиг — `docker/executor/zshrc` →
  `/etc/synth/zshrc` (+ `tmux.conf`); в `$HOME` они попадают симлинками
  (`~/.zshrc`, `~/.tmux.conf`), которые заводит `docker/executor-init.sh` при
  старте (при `readOnlyRootFilesystem` `$HOME` — `emptyDir`, симлинки из сборки
  том скрывает). **`browser` тир не ставит:** PTY в браузерном пуле нет
  (`SYNTH_EXECUTOR_PTY=0`), а zsh приходит в `full` (он наследует `browser`).
  Только образ исполнителя: базовый состав образов all-in-one/backend не
  меняется.
- **Git в образе** — системная конфигурация: `safe.directory` для
  `/var/synth/data/workspaces/*` (иначе git откажется работать в общем томе
  workspace) и идентификация автора коммитов (`user.name`/`user.email`).
- **Где это настраивается** — состав образа — в `docker/Dockerfile.*` и
  `docker/install-*.sh`; ресурсы и лимиты исполнителя — в чарте:
  `executor.resources`, `executor.limits.*`
  (`charts/synth/README.md` §«Исполнитель (split-режим)»).
