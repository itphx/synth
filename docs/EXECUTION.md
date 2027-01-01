# Исполнение команд — порт, топологии и развёртывание (Spec)

> **Назначение:** «как устроено, точно и полно» — контракт порта исполнения, топологии развёртывания,
> exec-API, доверенная граница, матрица «что уезжает в исполнитель», развёртывание и миграция
> (класс **Spec** по [ARCH_DECISIONS.md](./ARCH_DECISIONS.md) §1). Решение — в
> [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md) (единый порт `ExecutionPort` и режим `remote`);
> образы и flavor'ы — [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md);
> конфигурация — [docs/CONFIGURATION.md](./CONFIGURATION.md) §«Исполнение (топология)».
>
> **Статус документа:** порт `ExecutionPort`, обе реализации (inline/remote), секция `execution` в конфигурации,
> пакет исполнителя `@itphx/synth-executor`, подключение по `execution.mode=remote` и чарт
> split-развёртывания (значения `execution.*`/`executor.*`, шаблоны `executor-*.yaml`, общий том
> workspace, `NetworkPolicy` пула) — **реализованы**; **MCP-stdio — реализовано**: исполнитель хостит
> MCP-серверы у себя (**B1**: `SYNTH_EXECUTOR_MCP_SERVERS`, эндпоинты `/mcp/servers`, `/mcp/tools`,
> `/mcp/call` — появились в протоколе **2**), а control plane к ним подключён (**B2**: `ExecutorMcpSource` +
> `attachExecutorMcpSource`, тулы `{server}_{tool}`, e2e на живом исполнителе); **встроенные
> browser-тулы (D1/D2) — реализовано**: `browser_navigate`/`browser_snapshot`/`browser_click`/
> `browser_type`/`browser_press`/`browser_wait`/`browser_screenshot`/`browser_close` идут
> портом `ExecutionPort.browserCall` в проектный пул класса `browser` (`browserProfile`/
> `browserMcpServer`), без MCP-discovery; скриншот публикуется вложением сообщения; **актуальная версия
> протокола — 10** (перестановка таймаута фонового процесса `POST /exec/:processId/timeout` +
> признак `features.backgroundRetime`, ADR-145; проба переднего плана PTY: `GET /pty/:id/foreground`; PTY-сессии
> исполнителя: `POST /pty/open`, `POST /pty/:id/input`,
> `POST /pty/:id/resize`, `POST /pty/:id/close`, `GET /pty/:id/status`,
> `GET /pty/:id/stream`
> + признак `features.pty`, план терминалов Ф2a; FS-операции исполнителя: `POST /fs/stat`,
> `POST /fs/realpath`, `POST /fs/list`,
> `POST /fs/read-text`, `POST /fs/sniff`, `POST /fs/read-bytes`, `POST /fs/read-raw`,
> `POST /fs/write-file`, `POST /fs/mkdir`, `POST /fs/remove`, `POST /fs/rename`,
> `POST /fs/download`, `PUT /fs/upload`, `POST /fs/hash`
> + признак `features.fs`, ADR-135 Ф1/Ф2a/Ф2b/Ф3a/Ф3b; ssh-агент для секрета вызова: `mode` в `secrets[]` +
> `features.sshAgent`, и
> секреты вызова в **фоновом** запуске `secrets[]` в `POST /exec/spawn` + `features.secretsSpawn`,
> PROP-124 §2/§7; вложения MCP-результата `attachments[]` в `POST /mcp/call`,
> `features.mcpAttachments`, ADR-115; секреты вызова `secrets[]` — протокол 4, ADR-077
> «Обновлено 2026-10-26», (б); фон — протокол 3, ADR-113),
> совместимость — по полю `protocol` в `GET /capabilities`.
> Остаток — `inline-shell` (шаг 9) и runbook переключения топологии (шаг 12).
> Метрики `synth_executor_*` + `/metrics` исполнителя + диагностика
> «исполнитель недоступен» — **реализованы** (шаг 7d; каталог серий —
> [OBSERVABILITY.md](./OBSERVABILITY.md) §«Исполнитель (split-режим)», runbook —
> [MAINTENANCE.md](./MAINTENANCE.md) §«Метрики исполнителя и диагностика split-режима»).
> Перенос git-операций control plane на `ExecutionPort` вместо
> `simple-git` **выполнен** (ADR-077 «Обновлено 2026-10-26», (а)); доставка SSH-материала и CA —
> **тоже** (там же, (б) и (в)): SSH-ключ едет на время вызова полем `secrets[]` (протокол 4;
> режим доставки `git`/`agent` — протокол 6), CA — конфигурация исполнителя
> (`SYNTH_EXECUTOR_TLS_CA_FILE`).

> **Статус контура исполнения.** Решения зафиксированы в
> [ADR-135](./arch_decisions/adr-135-execution-contour.md) (единый контур: порт, пулы/профили,
> provisioner), [ADR-136](./arch_decisions/adr-136-shell-trust.md) (доверие shell),
> [ADR-137](./arch_decisions/adr-137-executor-isolation.md) (изоляция исполнителя),
> [ADR-138](./arch_decisions/adr-138-plugin-execution-contour.md) (исполнение плагинов) и
> **реализованы** (ADR-135 — частично: остатки перечислены в самом ADR). Ниже описано
> **действующее** поведение; остатки и границы — в ADR-135…138 и §12.

> **Терминалы — не во всех flavor'ах.** PTY объявляют `core`/`dev`/`devops`/`full`
> (`features.pty`, протокол ≥ 8; по умолчанию zsh + Oh My Zsh + тема `synth`), а
> `browser`/`browser-full` — **нет** (`SYNTH_EXECUTOR_PTY=0`: браузерный пул —
> Chromium/Playwright), поэтому `POST /api/v2/terminals*` отвечает
> `503 TERMINAL_UNAVAILABLE` (reason `pty_unsupported`). Матрица —
> [docs/TOOLS.md](./TOOLS.md) §«Терминалы» → «Доступность по типу исполнения».

---

## 1. Топологии развёртывания

### 1.1. Split и all-in-one — два режима одной конфигурации

Две топологии — **два режима одной конфигурации**, а не две разных системы. Разница — только в том,
**где физически живёт исполнитель**; код домена, порт исполнения и контракт — одни и те же.

| Режим | `execution.mode` | Где исполняется | Образы |
|---|---|---|---|
| **Inline (all-in-one)** | `inline` (дефолт) | в процессе backend'а | один образ: control plane + toolchain (+ рантайм исполнителя) |
| **Remote (split)** | `remote` | в отдельных контейнерах-исполнителях | `synth-backend` (control plane, без toolchain) + `synth-executor` (worker) |

Разделение по образу — не «выключатель», а следствие режима: в `inline` backend'у нужен toolchain
(образ с flavor'ом — [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md)), в `remote` — не нужен, зато
нужен отдельный образ worker'а.

### 1.2. Единый переключатель `execution.mode`

- Переключатель — **параметр запуска, не runtime**: секция `execution` в `config.yaml`, env
  `SYNTH_EXECUTION_MODE`, CLI-флаг `--execution-mode`.
- Смена — **только перезапуск процесса**. Обоснование — тот же класс, что у `storage.backend`
  (выбор физического backend'а хранилища, `packages/core/src/storage/storage-context.ts`) и у режимов-полюсов
  гибрида ([PROP-080](./arch_decisions/prop-080-managed-hybrid-modes.md)): process-глобальные singleton'ы
  (TLS-диспетчер, пул PG, MCP, шедулер) не переинициализируются на лету — только рестарт
  (инвариант 24 корневого `AGENTS.md`; graceful shutdown с exit code 75 —
  `packages/core/src/server/restart.ts`).
- Приоритет — как у всей конфигурации ([ADR-023](./arch_decisions/adr-023-configuration.md)): **CLI-флаг > env >
  `config.yaml` > дефолт**.
- Дефолт `inline` — обратная совместимость: нынешнее поведение (исполнение в процессе backend'а)
  сохраняется без изменений; новая секция в конфиге отсутствует у всех существующих установок.
- Значение `mode` — **fail-closed**: неизвестное явное значение (например, опечатка `inlne`) валит
  старт, а не молча выбирает дефолт (как `storage.backend` — «fail-closed на неизвестном явном
  значении»).

### 1.3. Что где исполняется

| Компонент | Inline (`inline`) | Remote (`remote`) |
|---|---|---|
| **Control plane** (сессии, история, контекст, permissions, RBAC/OIDC, LLM Gateway, API v2) | в процессе backend'а | в процессе backend'а (1+ реплики — при PostgreSQL) |
| **Хранилище** | файловое (`{dataDir}`) или PostgreSQL | PostgreSQL (предпосылка — см. «Миграция между топологиями») |
| **Workspace проекта** (`project.workspace`, [ADR-075](./arch_decisions/adr-075-project-workspace-provisioning.md)) | локальный каталог backend'а | общий том (backend ↔ исполнители), см. «Доступ к workspace» |
| **Toolchain** (`git`, `ripgrep`, `bash`, `python3`, `openssh-client`) | в образе backend'а (flavor — PROP-082) | в образе worker'а (`synth-executor`) |
| **Исполнитель** (spawn/timeout/kill, лимиты вывода) | `InlineExecutionPort` — `spawn` с `detached: true` в процессе (kill группы: `SIGTERM` → `SIGKILL`) | удалённый порт — HTTP к `synth-executor`; потолок таймаута — `SYNTH_EXECUTOR_MAX_TIMEOUT_MS` (дефолт `86400000` мс — сутки, потолок фонового режима) |
| **Исполняемые команды** (shell, grep, git) | в процессе backend'а | в контейнере worker'а |
| **FS-роуты** (чтение/запись файлов через HTTP) | backend | backend (не уезжают — см. матрицу) |
| **Provisioning workspace** | backend (`engine/workspace-provision.ts`) | backend (тот же модуль) |
| **Git-реестр** (`project.repos`, [ADR-076](./arch_decisions/adr-076-git-repo-registry-ssh.md)) | backend | backend (реестр и SSH-материал — в backend'е; ключи едут в исполнителя на время вызова, ADR-077) |
| **LLM-вызовы** (через `GatewayProvider`, [ADR-036](./arch_decisions/adr-036-llm-gateway.md)) | backend | backend (в исполнителе LLM-ключей нет) |
| **Permission-слой** (`plan`/`act`/`yolo`, allow/deny/ask) | backend | backend (решение о допуске — до вызова порта) |
| **MCP stdio-серверы** | в процессе backend'а (spawn через `StdioClientTransport`) | **в исполнителе** (B1: `SYNTH_EXECUTOR_MCP_SERVERS` + `/mcp/*`, протокол 2; B2: клиентская проводка в control plane — `ExecutorMcpSource`) |
| **Наблюдаемость** | `/metrics` backend'а | `/metrics` backend'а (очередь/занятость пула/ожидание) **+** `/metrics` исполнителя (исполненные команды/длительность/inflight/MCP) — шаг 7d |

### 1.4. Среда исполнения в системном промпте

Агент всегда получает блок `[СРЕДА ИСПОЛНЕНИЯ]` — файл `prompts/system/ENVIRONMENT.<kind>.{ru,en}.md`:
`inline` (standalone/hybrid, инструменты в процессе), `remote-instance` (`remote` + `pooling: instance`:
общий пул на инстанс, смонтирован весь workspace) или `remote-project` (`pooling: project|session`:
пул на проект, смонтирован только его каталог; браузер — отдельный контейнер). Вид вычисляет
оркестратор (`resolveExecutionEnvironmentKind`), блок добавляет Composer; пользовательский override —
`{dataDir}/user/system/ENVIRONMENT.<kind>.{ru,en}.md`.

---

## 2. Режим исполнения в конфигурации

Секция `execution` — **реализована**: Zod-схема `executionConfigSchema` и типы `ExecutionConfig`/`ExecutionMode`/
`ExecutionFailMode` (`packages/shared/src/config/types.ts`), дефолты — `packages/shared/src/config/defaults.ts`,
резолверы `resolveExecutionConfig`/`resolveExecutionMode` (`packages/shared/src/config/execution.ts`). В `config.yaml`
секция **необязательна** (дефолт `inline` — прежнее поведение). Состав:

| Поле | Тип / значения | Дефолт | Смысл |
|---|---|---|---|
| `execution.mode` | `inline` \| `remote` | `inline` | Топология (см. §1.2). |
| `execution.remote.url` | список адресов исполнителей | `[]` | Куда ходить за исполнением (K8s Service `synth-executor`, `http://…`); пусто при `remote` → fail-closed на старте. |
| `execution.remote.timeoutMs` | число | 30 000 | Таймаут exec-вызова. По умолчанию — как у нынешних тулов: 30 с (`packages/core/src/engine/tools/shell.ts`, `packages/core/src/engine/tools/search.ts`, `packages/core/src/engine/tools/git.ts`); для shell разрешён больший таймаут (до 120 с) — отдельным значением в самом туле, не в конфиге. |
| `execution.remote.concurrency` | число | число CPU backend'а | Лимит одновременных exec-вызовов на backend; превышение → очередь с ожиданием (см. `synth_executor_wait_seconds`). |
| `execution.remote.failMode` | `fail` \| `inline-fallback` | `fail` | Поведение при недоступном исполнителе. **`fail` — fail-closed**: инструмент недоступен с явной причиной (`unavailable(dependency)`-подобный статус), fallback на локальное исполнение — только явной настройкой. |
| `execution.remote.tokenSecret` | путь/ссылка на токен | — | **Путь/ссылка, не значение** (инвариант 13): путь к файлу с токеном или `existingSecret`/`tokenKey` (как у `security.tls` в чарте). Сам токен — `synth_exec_…` (формат по образцу service-key, `packages/core/src/storage/service-api-key-store.ts`). |
| `execution.remote.pooling` | `instance` \| `project` \| `session` | `instance` | Режим пула (ADR-135 Ф4a): `instance` — общий порт на процесс (прежнее поведение, профили игнорируются); `project`/`session` — порт на профиль сессии. |
| `execution.remote.defaultProfile` | строка | `default` | Имя профиля по умолчанию (каталог профилей задаёт ADMIN). |
| `execution.remote.profiles` | карта профилей | `{}` | Каталог профилей (ADR-135 Ф4a): `имя → { url, timeoutMs, concurrency, failMode }`; профиль **поверх** общих параметров секции (пустой `url` наследует `remote.url`). Только `config.yaml`. |
| `execution.remote.fallback` | `instance` \| `fail` | `instance` | Поведение при непригодном профиле (нет адреса ни у профиля, ни общего): `instance` — instance-порт; `fail` — fail-closed на старте. |
| `execution.remote.provider` | `static` \| `http` | `static` | Провайдер пулов (ADR-135 Ф4b-1): `static` — пулы из конфигурации (адрес профиля, порт на старте); `http` — пулы запрашиваются у provisioner'а (адрес/токен из ответа, порт ленивый). |
| `execution.remote.provisioner.url` | строка (адрес) | `''` | Адрес provisioner'а пулов; пусто при `provider: http` → fail-closed на старте. |
| `execution.remote.provisioner.tokenSecret` | путь/ссылка на токен | — | **Путь/ссылка, не значение** (инвариант 13): путь к файлу с токеном provisioner'а. |
| `execution.remote.provisioner.timeoutMs` | число | 150 000 | Таймаут обращения к provisioner'у (отделен от таймаута exec-вызова). Provisioner сам ждёт готовности пода пула до `startTimeoutMs` (120 с по умолчанию), поэтому дефолт — 150 с (120 + запас 30 с); должен быть больше `provisioner.kubernetes.startTimeoutMs`. |

Фактические дефолты (как в `packages/shared/src/config/defaults.ts`): `mode: inline`,
`remote.url: []`, `remote.timeoutMs: 30000`, `remote.concurrency` — число CPU процесса
(`availableParallelism()`), `remote.failMode: fail`, `remote.tokenSecret: ''` (пусто),
`remote.provider: 'static'`, `remote.provisioner: { url: '', tokenSecret: '', timeoutMs: 150000 }`.

Env-имена (по одному на поле; **зафиксированы и реализованы**): `SYNTH_EXECUTION_MODE`,
`SYNTH_EXECUTION_REMOTE_URL` (список через запятую), `SYNTH_EXECUTION_TOKEN` (путь/ссылка на
токен, НЕ значение — инвариант 13), `SYNTH_EXECUTION_TIMEOUT_MS`, `SYNTH_EXECUTION_CONCURRENCY`,
`SYNTH_EXECUTION_FAIL_MODE`, а также (ADR-135 Ф4a) `SYNTH_EXECUTION_POOLING`,
`SYNTH_EXECUTION_DEFAULT_PROFILE`, `SYNTH_EXECUTION_FALLBACK` и (ADR-135 Ф4b-1)
`SYNTH_EXECUTION_PROVIDER`, `SYNTH_EXECUTION_PROVISIONER_URL`,
`SYNTH_EXECUTION_PROVISIONER_TOKEN` (путь/ссылка, НЕ значение),
`SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS`. Приоритет — CLI-флаг > env >
`config.yaml` > дефолт ([ADR-023](./arch_decisions/adr-023-configuration.md)).

**Пулы и профили — роутер (ADR-135 Ф4a, реализовано).** Роутер портов
(`packages/core/src/execution/router.ts`) решает, **какой порт** достаётся сессии:

- `pooling: instance` — единственный порт на процесс (общий пул исполнителей), профили
  игнорируются — поведение как до Ф4a;
- `pooling: project` / `session` — **порт на профиль**: адреса/таймаут/лимит/`failMode` профиля
  поверх общих параметров секции; порты создаются **на старте** (секция `execution` — параметр
  запуска, инвариант 24), поэтому `portFor(profile)` синхронен; кэш — по имени профиля;
- профиль сессии — `session.settings.executorProfile` (не задан — профиль по умолчанию);
  неизвестное имя → профиль по умолчанию;
- профиль без адреса → `fallback: instance` (instance-порт) либо `fallback: fail` (fail-closed на
  старте).

Шов в оркестраторе: `OrchestratorOptions.executionRouter` → `extra.executionPort` тула
(`packages/core/src/engine/orchestrator.ts`). Instance-level потребление порта (inline-shell,
медиа-раннер, worktree/process/MCP, детект зависимостей) остаётся на общем порте — это остаток
следующих слайсов.

**Binding профиля (ADR-135, Ф6a — реализовано).** Эффективный профиль хода вычисляется один раз
на ход (`packages/core/src/execution/profile-binding.ts`):

```
session.settings.executorProfile
  → agentDefinition.executorProfile   (по эффективной роли агента)
  → project.executor.profile
  → execution.remote.defaultProfile
```

- первый непустой **разрешённый** кандидат становится профилем порта (`portFor`);
- потолки `project.executor.allowedProfiles` и `agentDefinition.allowedProfiles` (непустой список)
  обязательны для кандидата; пустой/отсутствующий список — без ограничения (обратная совместимость);
- запрещённый или неизвестный каталогу профиль **не выбирается** (fail-closed): откат на
  `defaultProfile` (или следующий разрешённый кандидат) с предупреждением в журнал — без секретов;
- `defaultProfile` — точка отката инстанса, потолками области не проверяется;
- каталог профилей доступен тулу `task` (`extra.executionProfileCatalog`).

Профиль наследуется дочерними сессиями: `task({executor_profile})` проверяет каталог и потолки
проекта/агента **до** создания ребёнка (нарушение — `tool.args_error`, сессия не создаётся) и пишет
профиль в `settings.executorProfile` ребёнка. API: `PUT /api/v2/projects/:id { executor: { profile,
allowedProfiles } }` — право управления проектом (owner/LEAD/ADMIN), `PATCH /api/v2/sessions/:id
{ settings: { executorProfile } }` — проверка существования при доступном каталоге (иначе
`400 VALIDATION_ERROR`), пустая строка — сброс. **Агент-уровень настраивается в админке**
(Настройки → «Агенты» → форма агента: «Профиль исполнения» — селект каталога с пунктом
«По умолчанию (наследовать)», «Разрешённые профили» — мульти-выбор, пусто — без ограничения);
те же поля пишутся API `POST /api/v2/agents` (`executor_profile`/`allowed_profiles`, `null`/`''`/`[]`
сбрасывают) и отдаются в DTO списка. Каталог берётся из `GET /api/v2/execution/profiles`;
недоступен (`inline`/ошибка) — поля в форме скрыты, а сохранение их не трогает. UI и admin-API
пулов — остаток 6b.

### Ф4b-1: провайдер пулов (`static`/`http`) и ленивый порт

> **Ф4b-1 (ADR-135, реализовано):** провайдер пулов исполнения (`static`|`http`), ключи пулов
> `instance|project|session` × `exec|browser|sandbox` × профиль и **ленивый порт** на динамический
> пул. **Сам сервис-provisioner** (поды/чарты/менеджер пулов) — **следующий слайс (Ф4b-2)**; в
> Ф4b-1 реализован только клиент протокола `/v1/pools`.

**Провайдер пулов** (`execution.remote.provider`, по умолчанию `static`) решает, **откуда** берётся
адрес пула:

| Провайдер | Адрес пула | Порт | Изоляция пулов |
|---|---|---|---|
| `static` | первый адрес профиля из конфигурации | создаётся **на старте** (как в Ф4a) | **нет** — ключ пула игнорируется (`pooling: project` даёт тот же профильный порт) |
| `http` | ответ provisioner'а (`POST /v1/pools`) | **лениво** — при первом обращении (`ensure`) | **да** — ключ пула различает пулы |

**Ключ пула** (`poolKeyString`, `packages/core/src/execution/pool-provider.ts`) — канонический
идентификатор: область × идентификатор × класс × профиль:

```text
instance:exec:default
project:prj_1:exec:default
project:prj_1:browser:browser
session:ses_1:sandbox:default
```

У `project`/`session` идентификатор **обязателен**: ключ без него совпал бы с ключом чужого пула
(ломает изоляцию) — `poolKeyString` в этом случае **ошибку**. Ключ идёт и в provisioner по проводу,
и в кэш портов роутера (один порт на ключ).

**Ленивый порт** (`packages/core/src/execution/pooled-port.ts`): `portFor` остаётся **синхронным** —
он отдаёт «прокси» порта, который разрешается при первом вызове: `ensure` у провайдера → адрес
пула → сборка реального порта (`createRemoteExecutionPortForPool`, если пул выдал токен, иначе —
порт по конфигурации профиля). Ошибка `ensure` **не кэшируется**: следующий вызов повторяет
запрос (пул мог появиться позже). Порт удалённый (`isRemote = true`), `executorMcp` не
выставляется (MCP на динамических пулах — остаток).

**Холодный старт (`ensure`).** Получение/создание пула у provisioner'а повторяется на временных
ошибках — сеть/таймаут (`ExecutionPoolProviderError` без статуса, `AbortError`/`TimeoutError`) и
`5xx` — до 3 повторов с паузами 2, 5 и 5 с (≈ 12 с сверх самого запроса; общий бюджет пауз 30 с).
`4xx` (`400`/`401`/`404`/`429` — валидация/авторизация/capacity), конфигурационные ошибки
(`retryable: false`: профиль без адреса, ответ без адреса пула) и ошибки самой операции (`execute`
и др.) **не** повторяются. «Долгая» попытка (≥ 10 с) или таймаут сети — не больше **одного**
повтора (≈ 2 × таймаут вместо 4 подряд); каждый повтор пишется в лог (`warning('EXECUTION', …)`:
номер попытки, ключ пула, профиль, причина — без токена). `ensure` у provisioner'а идемпотентен по
ключу пула.

**Heartbeat пула (`touchIntervalMs`).** Ленивый порт отдаёт синхронное свойство
`ExecutionPort.touchIntervalMs` — 1/3 idle-таймаута пула из лимитов provisioner'а
(`GET /v1/capabilities` → `limits`): для `session`-пула — `sessionIdleTimeoutMs`, иначе
`idleTimeoutMs`. Лимиты подтягиваются лениво/фоново (при `ensure` и при первом обращении к
свойству; запрос `GET /v1/capabilities` идёт с коротким таймаутом 5 с, сбой не защёлкивается —
повтор после кулдауна) и кэшируются на процесс; до получения — `undefined` (владелец берёт свой
дефолт). `openPty` best-effort ждёт лимиты не дольше ~3 с, чтобы терминал получил интервал сразу;
`execute`/fs не блокируются.

**Протокол provisioner'а** (клиент — `HttpExecutionPoolProvider`; сам сервис — Ф4b-2):

| Метод | Путь | Тело / ответ | Смысл |
|---|---|---|---|
| `POST` | `/v1/pools` | `{key, scope, id, class, profile}` → `{url, token?}` | Создать/получить пул по ключу; адрес (и токен) пула приходят ответом |
| `POST` | `/v1/pools/{key}/touch` | — | Продлить жизнь пула (best-effort) |
| `POST` | `/v1/pools/{key}/drain` | — | Слить пул (best-effort) |
| `DELETE` | `/v1/pools/{key}` | — | Удалить пул (best-effort) |
| `GET` | `/v1/capabilities` | → `{provider, profiles, protocol, limits}` | Диагностика; `limits` — `idleTimeoutMs`/`sessionIdleTimeoutMs` и др. (по ним — 1/3 idle для heartbeat) |

`{key}` — **URL-encoded** канонический ключ пула. Все запросы — включая `touch`/`drain`/`release` —
идут с `Authorization: Bearer <токен>`; токен provisioner'а — **путь/ссылка**
(`execution.remote.provisioner.tokenSecret`), значение читается из файла в момент обращения, **не**
попадает в логи и тексты ошибок (инвариант 13). `touch`/`drain`/`release` — best-effort: сбой
**логируется** (метод, путь, статус/ошибка — без секретов и эха токена) и не ломает ход. Таймаут —
`execution.remote.provisioner.timeoutMs` (по умолчанию 150 с: provisioner сам ждёт под до
`startTimeoutMs` + запас). При `!response.ok` текст ошибки несёт `status` и — если тело
`{error:{reason,message}}` — также `reason` и `message` (≤ 300 символов; значение токена и
`Bearer …` вырезаются); при невалидном/пустом теле — прежний текст.

**Fail-closed:** `provider: http` без `execution.remote.provisioner.url` — ошибка конфигурации
на старте; неизвестное значение `provider` — тоже ошибка (как `mode`/`pooling`). При `provider: http`
статические `execution.remote.url` и `execution.remote.tokenSecret` **не нужны** (адрес и токен
пула выдаёт provisioner) — проверка режима на старте этого не требует.

**Остаток ADR-135:** **MCP-хост** динамического пула — **сделан** в 5b-2 (вызовы MCP-инструментов
идут в **проектный** (браузерный) пул, discovery — с инстанс-пула; сам браузерный класс пулов,
профиль с MCP-серверами и `poolRefFor` — сделаны в 5b-1, см. ниже). Осталось: состав MCP-серверов
**динамического** пула (`executorMcp` у ленивого порта), browser-профиль проекта и UI/admin-API
выбора профиля пулов (6b); зеркальная проверка внешнего чекера в control plane и запись вердикта в
аудит — **сделано** в ADR-136b-2a (§9.2; проверка на исполнителе — §9.2, аудит исполнений — §9.1). `sandbox_exec` — сделан
(слайс 5a, см. ниже); binding профиля — Ф6a (см. выше). Матрица «что уезжает в
исполнитель» (§ ниже) на Ф4b-1 не меняется.

**Песочный запуск (`sandbox_exec`, слайс 5a).** Тул исполняет 1..5 команд последовательно в
**отдельном** пуле: `ExecutionPortTarget.class = 'sandbox'` входит в ключ (`session:<id>:sandbox:<profile>`),
поэтому provisioner выдаёт под другого профиля (свой образ/набор программ). Роутер получает класс из
`ctx.extra.executionRouter` (`resolveExecutionRouter`, `execution/tool-port.ts`) — тул выбирает порт
сам, а не берёт порт сессии (`executionPort`), и без роутера отказывает (inline-фолбэк запрещён).
Жизненный цикл пула — тот же, что у остальных: TTL/idle/`maxLifetimeMs` считает **provisioner**
(`idleTimeoutMs`/`sessionIdleTimeoutMs`, drain → release), `touch`/`drain`/`release` из core —
best-effort по смыслу (сбой логируется и не ломает ход), но идут **с** `Authorization: Bearer`
(без токена provisioner отвечал 401: `lastUsedAt` не продлевался, пул снимался по idle). Границы: группа прав `shell`, plan-режим блокирует целиком, shell-guard/
protected-paths `execute_shell` **не применяются** (команда идёт в другой образ/пул), containment
`cwd` — лексический (реальный — на исполнителе). Аудит исполнений песочного профиля — ADR-136a
(§9.1, общий журнал control plane); внешний чекер команд — 136b (проверка на исполнителе — §9.2,
зеркало в control plane — §9.2, сделано в 136b-2a).

**Браузерный пул — один на проект (слайс 5b-1).** Класс `browser` — **проектный** пул
при любом `pooling` (решение владельца): изоляция cookies **между проектами**, но не между
сессиями одного проекта. Поэтому `pooling: session` **не** делает браузер сессионным:

| Что | Значение |
|---|---|
| Ключ пула | `project:<projectId>:browser:<profile>` |
| Идентификатор области | `projectId`; при его отсутствии — `sessionId` (сессия без проекта) |
| Дальше | фоллбэк `execution.remote.fallback` (`instance` — общий порт инстанса, `fail` — fail-closed) |
| `provider: static` | класс игнорируется (адрес — по профилю), как у `exec`/`sandbox` |

Роутер (`packages/core/src/execution/router.ts`) строит ключ одинаково для `portFor` и
`poolRefFor` — ссылка всегда указывает на **тот же** пул, что и порт.

**Браузерный контур профилей (симметрия с exec, см. ADR-135 п. 10).** Браузерные профили —
**отдельный каталог**: `execution.remote.browserProfiles` (env `SYNTH_EXECUTION_BROWSER_PROFILES`,
csv; пусто → `[browserProfile]`). Имена из него исключаются из exec-каталога (`GET
/api/v2/execution/profiles` → `profiles`), но остаются в metadata `execution.remote.profiles`
(описание/сеть/`mcpServers` для `details`). Эффективный профиль браузерного пула:

```text
session.settings.browserProfile
  → agentDefinition.browserProfile
  → project.executor.browserProfile
  → execution.remote.browserProfile            # инстанс-дефолт, точка отката
```

Потолки — `project.executor.allowedBrowserProfiles` ∩ `agentDefinition.allowedBrowserProfiles`
(непустой список обязателен для кандидата; пусто — без ограничения). Запрещённый или неизвестный
каталогу кандидат не выбирается: откат на следующий/дефолт инстанса + предупреждение в лог
(без секретов). Дефолт инстанса потолками не проверяется. Binding считается на ход (оркестратор;
саб-агент — по своей роли/проекту) и уходит в `ToolContext.extra.executionBrowserProfile`;
`browser_*` передают его в `portFor({class:'browser', profile})`. Ключ пула — тот же
`project:<id>:browser:<profile>`.

**MCP-серверы пула (`mcpServers` профиля, слайс 5b-1).** Профиль provisioner'а может
объявить MCP-серверы, которые исполнитель пула хостит у себя (например, Playwright MCP в
flavor'е `browser`):

```yaml
provisioner:
  profiles:
    browser:
      image: git.itphx.ru/itphx/synth-executor:0.13.10-browser
      mcpServers:
        - name: playwright-mcp
          command: playwright-mcp
          args: ["--headless", "--no-sandbox", "--executable-path", "/opt/synth/browser/chrome"]
```

Имя сервера в профиле provisioner'а должно **совпадать** с `execution.remote.browserMcpServer`
(дефолт `playwright-mcp` — тот же, что в образе исполнителя, `docker/Dockerfile.executor`):
по этому имени встроенные `browser_*`-тулы адресуют вызов `POST /mcp/call`, а `McpManager`
скрывает сервер из реестра тулов. Расхождение имён — вызовы `browser_*` не находят сервер.

Состав уходит в env пода `SYNTH_EXECUTOR_MCP_SERVERS` (JSON, формат исполнителя —
ADR-077 шаг B1). Разбор профиля **строгий** (fail-closed на старте provisioner'а): `name`/`command`
непустые, `args`/`env` — строки, неизвестные поля запрещены, имена MCP-серверов уникальны
(исполнитель такой состав не поднял бы). Пустой список — переменная **не** выставляется:
дефолт образа (у flavor'ов с браузером — Playwright MCP) остаётся в силе. Значения `env`
серверов кладутся в spec пода **как есть** и видны в `kubectl describe pod` — секреты туда
не кладут. Смена состава пересоздаёт под (env пода неизменяем): состав входит в аннотацию
` synth.io/mcp-servers`.

**Ссылка на пул (`ExecutionRouter.poolRefFor`, слайз 5b-1).** Адреса и токен пула — для
MCP-хоста (он говорит с исполнителем по HTTP сам). Контракт:

```ts
poolRefFor?(target: { profile?; projectId?; sessionId?; class? }): Promise<{ urls: string[]; token: string } | undefined>;
```

`provider: http` — `ensure` у provisioner'а (тот же ключ пула, что у `portFor`); `static` —
профильный адрес и токен секции (`execution.remote.tokenSecret`); `pooling: instance`/`inline` —
адреса секции (`undefined`, если адресов нет). Результат кэшируется на 60 с по ключу пула.
Ошибки **не глотаются**: `ExecutionProfileUnavailableError` (профиль без адреса, `fallback: fail`)
либо `ExecutionPoolProviderError` (provisioner недоступен или не выдал адрес).

**Слайс 5b (MCP-хост) — сделано:** пул браузера с project-scope (5b-1), профиль с
MCP-серверами (5b-1) и **вызовы MCP-инструментов по проекту** (5b-2, см. ниже).

### MCP-вызовы — по проекту (слайс 5b-2)

Discovery и вызовы MCP-инструментов исполнителя идут **разными пулами**:

| Что | Пул | Почему |
|---|---|---|
| Состав серверов (`GET /mcp/servers`, `GET /mcp/tools`) | **инстанс-пул** | состав пула известен только у инстанса; dynamic-пул состава не отдаёт |
| Вызов инструмента (`POST /mcp/call`) | **проектный пул** проекта сессии | браузерный пул — на проект (`project:<id>:browser:<profile>`): cookies не текут между проектами |

Резолв адресов и токена проектного пула — `ExecutionRouter.poolRefFor` (слайс 5b-1) с
классом `browser`: `poolRefFor({ projectId, class: 'browser' })`; профиль браузерного пула —
`execution.remote.browserProfile` (дефолт `browser`), а не `defaultProfile`. Сборка приложения
(`packages/core/src/server/app/deps.ts`, `packages/backend/src/app/deps.ts`) строит
резолвер один раз — `createExecutorMcpPoolResolver(executionRouter)`; роутер без
`poolRefFor` (`inline`/вырожденный) → резолвера нет, вызовы идут с инстанс-пула
(прежнее поведение).

Правила вызова:

- у сессии **нет** проекта → инстанс-пул (как раньше);
- проект есть → резолв проектного пула, кэш **60 с** (Map по `projectId`);
- резолв не удался (пул не выдан, provisioner недоступен, `fallback: fail`) → **ошибка
  вызова** (`isError` с текстом), **без** тихого отката на инстанс-пул: иначе
  браузерный вызов ушёл бы в чужой пул;
- ошибка вызова **не ломает discovery** — состав всегда читается с инстанс-пула.

Токены пулов — секреты: в тексты ошибок не попадают (вычищаются и инстанс-токен, и
токен уже зарезолвленных проектных пулов).

**Ограничения (остаток 5b):**

1. **Discovery-остаток:** браузерные тулы появляются, только если их объявляет
   **инстанс-пул**. Динамический пул, у которого MCP-серверы есть только в проектном
   пуле, тулов не даёт — состав берётся с инстанс-пула.
2. **Профиль браузера:** `poolRefFor` берёт вычисленный браузерный профиль (сессия → агент →
   проект → `execution.remote.browserProfile`); браузер не наследует `defaultProfile`. Закрыто
   в D1 (встроенные browser-тулы) и в браузерном контуре профилей (ADR-135 п. 10).
3. `executorMcp` у **динамического** порта не выставляется (`execution/pooled-port.ts`):
   при `provider: http` источник MCP-серверов поднимается по статическому
   `execution.remote.url`/дескриптору удалённого порта.

### Встроенные browser-тулы (D1/D2)

Браузер отдаётся модели **встроенными тулами** (`browser_*`), а не через MCP-discovery: схемы
статические (реестр ядра), а вызов идёт портом исполнения в **проектный** пул класса `browser`.

| Что | Значение |
|---|---|
| Тулы D1 | `browser_navigate {url, timeout?}`, `browser_snapshot {}`, `browser_close {}` |
| Тулы D2 | `browser_click {element, ref}`, `browser_type {element, ref, text, submit?}`, `browser_press {key}`, `browser_wait {time?, text?, timeout?}`, `browser_screenshot {filename?, fullPage?, timeout?}` — capability `web` |
| Порт | `ExecutionPort.browserCall({tool, arguments, timeoutMs?, idempotent?})` → `POST /mcp/call` `{server, tool, arguments}`; `idempotent` — явный признак повтора (семантика тула: navigate/snapshot/wait/screenshot/close — `true`, click/type/press — `false`; не задан — ленивый порт решает по имени инструмента) |
| Сервер в поде | `execution.remote.browserMcpServer` (дефолт `playwright-mcp` — совпадает с дефолтом образа; env `SYNTH_EXECUTION_BROWSER_MCP_SERVER`) |
| Профиль пула | `execution.remote.browserProfile` (дефолт `browser`; env `SYNTH_EXECUTION_BROWSER_PROFILE`) |
| Область пула | проект сессии (`project:<projectId>:browser:<profile>`), без проекта — `sessionId` |
| Таймаут вызова | `execution.remote.browserTimeoutMs` (дефолт `120000` мс; env `SYNTH_EXECUTION_BROWSER_TIMEOUT_MS`; потолок `600000` мс). Параметр тула `timeout` — **в секундах** (1…600) |

Имена инструментов на MCP-сервере не совпадают с именами тулов: `browser_press` → `browser_press_key`,
`browser_wait` → `browser_wait_for`, `browser_screenshot` → `browser_take_screenshot`. `ref`
элемента берётся из `browser_snapshot`; `time` у `browser_wait` — **секунды** (как у Playwright).

**Таймаут browser-вызова.** Таймаут настраивается **двумя** способами (паритет с
`execute_shell.timeout`):

- `execution.remote.browserTimeoutMs` — **таймаут инстанса** для всех browser-вызовов
  (env `SYNTH_EXECUTION_BROWSER_TIMEOUT_MS`, дефолт 120 000 мс, потолок 600 000 мс; значение вне
  потолка — **ошибка конфигурации**, а не тихая обрезка). Настройка общая для секции: профили
  (`execution.remote.profiles`) её не переопределяют;
- параметр `timeout` у тулов `browser_navigate`/`browser_wait`/`browser_screenshot` — таймаут
  **одного** вызова, **в секундах** (1…600). В порт уходит полем `BrowserCallRequest.timeoutMs`
  (миллисекунды — внутренний контракт); в аргументы MCP-инструмента он **не** попадает.

Клиент удалённого порта (`packages/executor/src/client.ts`) считает лимит так: без `timeoutMs` —
таймаут инстанса; с `timeoutMs` — `min(timeoutMs, 600000) + 5000` (запас `REMOTE_TIMEOUT_GRACE_MS`,
как у exec-вызова: иначе клиент обрывал бы вызов раньше, чем ответит исполнитель). По истечении
модель получает `browser tool "…" timed out after N ms` — с **фактическим** числом миллисекунд.

**Дублей `<browserMcpServer>_*` в реестре/промпте нет.** MCP-сервер браузера **остаётся подключённым**
(его вызывает `ExecutionPort.browserCall` → `POST /mcp/call` напрямую, не через менеджер), но его
инструменты не регистрируются: `McpManager` скрывает сервер `execution.remote.browserMcpServer`
(`hiddenServers`; заполняется из deps — core `server/app/deps.ts`, backend `app/deps.ts` через
`hiddenMcpServersForExecution`). Скрытый сервер виден в списке/статусе, его `callServerTool`
работает, discovery (`getServerTools`) не подавляется — в реестр тулов просто ничего не попадает.
В `inline`-режиме, а также при пустом `browserMcpServer` скрытых серверов нет.

Почему так: discovery глобальный (состав MCP-серверов читается с инстанс-пула), а браузерный
пул — проектный; при per-project пулах тулы «пропадали» бы для проекта, у которого браузерный
сервер поднят только в его пуле. Статическая схема тула не зависит от discovery.

Ошибки инструмента (нет адреса, 404, 500, ошибка инструмента) возвращаются модели
как `isError`-результат тула — шаг хода не падает. Отказ **транспорта** — `ExecutionError`,
который тул перехватывает в `isError`-результат; различает классы ленивый порт:
connect-класс (нет соединения ни с одним адресом, `502/503/504` от исполнителя) — код
`EUNREACHABLE`: повтор прогрева и лечение пула пересозданием;
неоднозначный класс (обрыв `ECONNRESET`/неизвестная причина — `ETRANSPORT`, таймаут вызова —
`ETIMEDOUT`, не-JSON ответ исполнителя) — повтор **только** для идемпотентных вызовов
(`browser_navigate`/`snapshot`/`wait`/`screenshot`/`close`), для `browser_click`/`type`/`press`
ошибка уходит наружу без повтора. Готовность пула — `ExecutionPort.poolReadiness?()`: browser —
браузерный MCP-сервер `up` в `GET /mcp/servers` с fallback на `/capabilities`; exec —
ответивший `/capabilities`. `InlineExecutionPort` `browserCall` **не реализует**: в
`inline`-режиме тул отвечает понятным отказом.

**Скриншот — вложением сообщения (D2).** `browserCall` отдаёт нетекстовые блоки ответа
(`attachments: {dataBase64, mime}[]`, исполнитель — протокол 5). Тул `browser_screenshot` пишет
байты через `AttachmentService.upload` (единственная точка записи, MIME по сигнатуре, лимиты
`attachments.*`) и возвращает `ToolResult.attachments` — оркестратор (`_injectToolAttachments`)
вставляет медиа-часть в **текущий** ход. Нет сервиса вложений/ошибка `upload` — текст-предупреждение
с причиной в `metadata.reason`, `isError` не ставится; `isError` инструмента — вложения не
публикуются. `filename` — только имя вложения: в MCP он **не** передаётся (Playwright сохранил бы
файл в контейнере браузера, а байты не вернулись бы в сообщение); MCP вызывается без `filename`:
эта версия Playwright MCP сохраняет файл в `/tmp/.playwright-mcp` и возвращает текстовую ссылку —
тул читает файл через `ExecutionFs` того же браузерного пула и публикует байты вложением.

**Остаток после D2:** per-project UI выбора браузерного профиля (сейчас профиль — опция
инстанса `execution.remote.browserProfile`); других остатков по встроенным browser-тулам нет.

CLI-флаг: `--execution-mode inline|remote` (рядом с `--restart-mode`,
`packages/core/src/main.ts:106`; **реализован**); в managed этот флаг задаётся через env/ConfigMap чарта
(`charts/synth/templates/backend-deployment.yaml:149`), в standalone/local — через `config.yaml` или env.

`failMode: inline-fallback` — **явная** настройка, не дефолт: она означает, что при недоступности
исполнителя backend исполнит команду сам (в своём окружении, со своим toolchain). Это удобно для
миграции и для dev, но в managed-контуре это обход изоляции — включать только осознанно.

**Текущее состояние реализации (шаги 3 и 7b).** Режим `inline` — прежнее поведение,
ничего не меняется. Режим `remote` (удалённый исполнитель) реализован **шагом 7b**:
core подключает пакет `@itphx/synth-executor` **динамическим `import()`** и собирает
удалённый порт; пакет опционален (`optionalDependencies` core), поэтому режим
`remote` — **fail-closed на старте**: процесс не поднимается, а не «молча уходит в inline».
Проверка — `checkExecutionMode`/`assertExecutionModeSupported`
(`packages/core/src/execution/startup.ts`, **async** — проверяется доступность пакета и
читаемость токена); вызывается при старте core (`packages/core/src/main.ts`)
и backend (`packages/backend/src/app.ts`).

| Ситуация | Что видит оператор |
|---|---|
| неверный `mode`/`failMode` (CLI/env/config) | `[config] невалидное значение SYNTH_EXECUTION_MODE="inlne": ожидается одно из 'inline', 'remote'` — **ошибка конфигурации**, а не тихий выбор дефолта |
| `mode: remote`, `remote.url` пуст | «требуется хотя бы один адрес исполнителя» (`execution.remote.url` / `SYNTH_EXECUTION_REMOTE_URL`) |
| `mode: remote`, адреса заданы, но нет пакета исполнителя | «удалённый режим недоступен: пакет исполнителя не установлен» (`execution.remote_unavailable`) |
| `mode: remote`, пакет есть, но токен не читается | «удалённый режим недоступен: токен исполнителя не прочитан» (`execution.remote_unavailable`) |
| `mode: remote`, адреса/пакет/токен в порядке | старт разрешён — порт исполнения собирается по режиму (`packages/core/src/execution/factory.ts`) |

Тексты последних — через ключи `shared/i18n` (`execution.remote_url_required`/
`execution.remote_unavailable`, ADR-041). Токен — **путь** (`execution.remote.tokenSecret`),
а не значение (инвариант 13): значение читается из файла и не попадает ни в логи, ни в
текст ошибок.

### Прогрев пула: единый паттерн и понятная ошибка (ADR-135)

После выдачи пула процесс исполнителя может ещё несколько секунд не слушать порт: под
создан, процесс стартует, у браузерного пула — поднимается браузерный MCP-сервер. Ленивый
порт (`execution/pooled-port.ts`) гоняет **любую операцию** (exec/browser/sandbox/fs/pty)
одним путём (`runPooledOperation`): `resolve()` (`ensure` у провайдера, fail-fast) →
`waitReady()` (готовность пула **своего класса**, **один раз на операцию**) → `withWarmup`
(повтор connect-класса, сброс кэша адреса и лечение).

| Класс сбоя | Примеры | Действие |
|---|---|---|
| connect-класс (запрос **не** выполнен) | `EUNREACHABLE`, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL`, `UND_ERR_CONNECT_TIMEOUT`, «не ответил»/`503`, `502`/`504` от прокси | повтор `withWarmup` (1, 2, 4 и затем четыре раза по 5 с — всего ~27 с), перед каждой попыткой `resetPool()` (кэш адреса и готовности), затем **одно** лечение `healPool()` (`provider.release` → новый `ensure`) и повтор цикла |
| неоднозначный обрыв/таймаут (запрос мог выполниться) | `ECONNRESET`, `ECONNABORTED`, `EPIPE`, `ETIMEDOUT` (таймаут вызова), `ETRANSPORT` (нет кода неоднозначного класса в цепочке / не-JSON ответ), `socket hang up`, `fetch failed` | повтор **только** для идемпотентных операций: read-only FS (`allowNetwork`) и `browserCall` с `idempotent: true`; мутирующая команда/интерактивный клик — ошибка без повтора (клиент бросает `ExecutionError`: код неоднозначного класса берётся из **цепочки `cause`/`errors`** — у undici `TypeError: fetch failed` без кода, а `ECONNRESET`/`UND_ERR_SOCKET` в `err.cause`; фолбэк `ETRANSPORT`; текст — по цепочке) |
| ответ инструмента | `isError`, HTTP `404`/`500` у `/mcp/call`, «нет адресов» | результат `{isError:true}`, повтора нет |

**Готовность пула по классам** (`ExecutionPort.poolReadiness?()`, PROP-135): `exec`/`sandbox` —
хотя бы один адрес отвечает на `GET /capabilities`; `browser` — браузерный MCP-сервер
(`execution.remote.browserMcpServer`) в статусе `up` в `GET /mcp/servers` хотя бы на одном адресе
(если исполнитель отвечает, но сервера в списке нет — fallback на `/capabilities`: это
конфигурационная ошибка). Порт без `poolReadiness` — прежняя эвристика `capabilitySummary`/`probe`
по `sh`. `waitReady` ждёт **один раз на операцию** (бюджет 10 с), результат кэшируется до сброса
пула (`resetPool`); внутри ретраев `withWarmup` готовность не перепроверяется — новый пул
прогревается самими connect-ретраями; после дедлайна операция всё равно идёт в `withWarmup`
(ошибку покажет она сама). Время в тексте ошибки — реальное время от начала операции (ожидание
готовности + паузы): постоянно неготовый браузерный пул без `release` даёт ~37 с (10 + 27) и
`1 + 7` вызовов `ensure`. Низкоуровневые `probe`/`capabilitySummary`/готовность в `waitReady` не
заходят (рекурсии нет); явные `probe`/`capabilitySummary` лечатся `healPool`, ветка готовности —
нет. После `resetPool()` (кэш адреса + готовность) следующая операция снова проходит `ensure` и
ждёт готовность **нового** пула.

**Идемпотентность browser-тулов** — семантика тула, а не порта (`idempotent` в
`BrowserCallRequest`): `browser_navigate`, `browser_snapshot`, `browser_wait`, `browser_screenshot`,
`browser_close` → `true`; `browser_click`, `browser_type`, `browser_press` → `false`. Эвристика по
имени инструмента в ленивом порте — только fallback для запросов без поля. Клиент на
неоднозначном обрыве/таймауте/не-JSON ответе **бросает** `ExecutionError` (код
неоднозначного класса из цепочки `cause`/`errors` — например `ECONNRESET`/`UND_ERR_SOCKET`,
таймаут — `ETIMEDOUT`, нет кода в цепочке — `ETRANSPORT`), на connect-отказе — `EUNREACHABLE`; 404/500/`isError` и «нет
адресов» — по-прежнему результат `{isError:true}`.

**Класс пула и область.** `browser` — **всегда** проектный пул (`project:<id>:browser:<профиль>`),
даже при `execution.remote.pooling: instance`: пул инстанса — exec-образ, браузерного
MCP-сервера в нём нет (вызов дал бы `404 unknown_server`). `exec`/`sandbox` — область по
`pooling`. Класс пула (`poolClass`) передаётся до клиента исполнителя (`createRemoteExecutionPortForPool`).

`ensure` повторяется на сетевых/таймаутах и `5xx` (до 3 повторов, ≈ 12 с; `4xx`, конфигурационные
ошибки и «долгие»/таймаут-попытки — не более одного повтора — см. «Ленивый порт» выше). После
исчерпания — `ExecutionError` с профилем, ключом пула и причиной: «исполнитель профиля … не
ответил за N с… повторите запрос; если повторяется — проверьте provisioner и образ».

### Ф4b-2b: provisioner пулов — сервис, контракт, развёртывание

> **Ф4b-2b (ADR-135, реализовано):** сервис `@itphx/synth-provisioner`
> (`packages/provisioner`, `private: true`), провайдеры `static`/`kubernetes`,
> жизненный цикл пулов, метрики, Helm-шаблоны `provisioner-*.yaml`,
> `docker/Dockerfile.provisioner`. Публикация образа — `scripts/publish-images.sh
> --only provisioner` (в дефолтной релизной матрице — отдельный шаг CI).
> Реальный e2e на кластере (поды, RBAC, NetworkPolicy) — **не выполнялся**
> (развёртывание — за оркестратором).

**Роль.** Provisioner — отдельный процесс рядом с control plane: по запросу
backend'а выдаёт адрес и токен пула исполнителей. Ни сессий, ни хранилища, ни
LLM он не знает; конфигурация — **только env** (каталога данных инстанса у него
нет). Без токена и без профилей/пулов процесс **не стартует** (fail-closed).

**Контракт** (клиент — `HttpExecutionPoolProvider` в core, `packages/core/src/execution/pool-provider.ts`;
сервер — `packages/provisioner/src/server.ts`):

| Метод | Путь | Тело / ответ | Смысл |
|---|---|---|---|
| `POST` | `/v1/pools` | `{key, scope, id?, class, profile, workspaceSubPath?, profileSpec?}` → `{url, token?}` | Создать/получить пул; `workspaceSubPath` — подкаталог PVC для пода пула; `profileSpec` — спецификация профиля пула (важнее каталога provisioner'а) |
| `POST` | `/v1/pools/{key}/touch` | — | Продлить жизнь пула (best-effort) |
| `POST` | `/v1/pools/{key}/drain` | — | Слить пул: удалить под с grace, секрет оставить |
| `DELETE` | `/v1/pools/{key}` | — | Удалить пул: под (grace 0) и секрет |
| `GET` | `/v1/capabilities` | → `{provider, profiles, protocol, limits}` | Диагностика |
| `GET` | `/v1/profiles` | → `{profiles: [{name, description?, image?, network?, resources?, runtimeClass?, mcpServers?}]}` | Метаданные профилей для админ-раздела «Исполнение»: образ/сеть/ресурсы/runtimeClass и **имена** MCP-серверов; env профиля, команды/аргументы/env MCP-серверов, URL и токены не отдаются (инвариант 13) |
| `POST` | `/v1/images/warm` | `{images: string[]}` → `{results: [{image, ok, nodes, error?}]}` | Прогрев образов на нодах (см. §«Прогрев образов») |
| `GET` | `/health` | → `{ok, provider}` | Проба (без авторизации) |
| `GET` | `/metrics` | exposition 0.0.4 | Метрики (серии — [OBSERVABILITY.md](./OBSERVABILITY.md)) |

Все `/v1/*` — с `Authorization: Bearer <токен>` (сравнение постоянное по
времени, `packages/provisioner/src/auth.ts`); `{key}` — URL-encoded
канонический ключ пула (`poolKeyString`). Сверх лимита живых пулов —
`429` с причиной `capacity`; битый запрос — `400` (`invalid_request`).
Тело ошибки — `{error:{reason,message}}`; клиент core включает `reason` и
`message` в текст ошибки (обрезано до 300 символов, значение токена вырезано).

**Метаданные профилей (`GET /v1/profiles`).** `description` — человекочитаемое
описание профиля (≤500 символов, задаётся оператором в
`SYNTH_PROVISIONER_PROFILES`), остальное выводится из конфигурации профиля
(`image`/`network`/`resources`/`runtimeClass`). `mcpServers` — **только имена**:
команды/аргументы/env серверов — конфигурация запуска, а не метаданные, и наружу
не отдаются (инвариант 13). `GET /v1/capabilities` не меняется (строки имён);
клиент в core — `HttpExecutionPoolProvider.profilesInfo`, admin-API отдаёт их
аддитивным `details` (`docs/API_V2.md` §5.41).

**Спецификация профиля пула (`profileSpec`).** Тело `POST /v1/pools` может нести
спецификацию профиля — **та же строгая схема**, что у каталога
`SYNTH_PROVISIONER_PROFILES` (`image`/`url`/`network`/`resources`/`runtimeClass`/
`readOnlyRootFilesystem`/`env`/`mcpServers` + scheduling-поля, см. ниже).
Спецификацию шлёт control plane из
**эффективного каталога инстанса** (`execution.remote.profiles[<profile>]` — уже
с учётом runtime-секции «Исполнение»), поэтому админ создаёт и меняет профили в
UI, не правя Helm values.

- **Приоритет: `profileSpec` > каталог provisioner'а.** Провайдер `kubernetes`
  поднимает под по спецификации: `image` обязателен (без образа — `400
  invalid_request`, fail-closed: под не из чего поднять), `url` **игнорируется**
  (адрес пула — это адрес созданного пода; `url` в профиле — для `static`).
  Провайдер `static` поле **игнорирует**: адрес статического пула задают
  `staticPools`/`profiles[].url` — поведение прежнее.
- `mcpServers` спецификации уходят в env пода `SYNTH_EXECUTOR_MCP_SERVERS`
  (JSON, как ждёт исполнитель, ADR-077 шаг B1): `{name, command, args?, env?}`.
- **Доверие.** Спецификацию присылает control plane — каталог инстанса правит
  **ADMIN** (`/api/v2/settings/execution`); provisioner принимает её наравне с
  запросом пула (тот же bearer-токен), поэтому доступ к provisioner'у —
  администраторская операция.
- **Живой пул не пересоздаётся сам.** Усыновление (adopt) сверяет имя профиля,
  политику команд и состав MCP-серверов; смена образа/сети/ресурсов того же
  профиля видна только для **новых** пулов (у живого пула — прежний pod spec).
  Чтобы применить новый образ к живому пулу, пул нужно снять
  (`drain`/`release`) и обеспечить заново.
- **Совместимость.** Поле аддитивное: запрос **без** `profileSpec` работает с
  любой версией provisioner'а (поведение прежнее — каталог provisioner'а).
  Обратное ограничение: у provisioner'а **старой** версии тело разбирается
  строгой схемой, поэтому запрос с `profileSpec` он отвергнет (`400
  invalid_request`) — provisioner новой версии нужно обновить раньше backend'а.
  Backend шлёт поле только для профилей, у которых в каталоге инстанса задан
  `image` (у остальных — каталог provisioner'а).

**Scheduling-поля профиля (аннотации/метки/отбор нод/tolerations/affinity).**
Кроме образа/сети/ресурсов профиль задаёт **размещение** пода пула в кластере.
Поля живут в трёх местах (одна модель — `shared/types/execution.ts`):

| Поле | Куда в pod spec | Приоритет |
|---|---|---|
| `annotations` | `metadata.annotations` | служебные `synth.io/*` **приоритетнее** (иначе под перестал бы усыновляться) |
| `labels` | `metadata.labels` | служебные `synth.io/*` и `app.kubernetes.io/*` **приоритетнее** |
| `nodeSelector` | `spec.nodeSelector` | — |
| `tolerations` | `spec.tolerations` | — |
| `affinity` | `spec.affinity` | passthrough (структуру не интерпретируем), предел **8 КиБ** |

Три источника задания (приоритет — как у всего профиля): runtime-каталог
инстанса (`PUT /api/v2/settings/execution`) > `config.yaml`
(`execution.remote.profiles.<name>`) > каталог provisioner'а
(`provisioner.profiles.<name>` — фолбэк). В Helm values это
`execution.remote.profiles` (backend-каталог, рендерится в `config.yaml`
backend'а) и `provisioner.profiles` (фолбэк provisioner'а, env
`SYNTH_PROVISIONER_PROFILES`).

Валидация — fail-closed на разборе: ключ label'а/annotation'а — по правилам
Kubernetes, значение label'а — ≤63 символа, `affinity` — ≤8 КиБ, toleration'ы —
`operator: Exists|Equal`, `effect: NoSchedule|PreferNoSchedule|NoExecute`.

**Ресурсы — произвольный список ключей.** `resources.requests`/`limits` — не
только `cpu`/`memory`/`ephemeralStorage`, но и любые расширенные ресурсы
Kubernetes (например, `nvidia.com/gpu`):

```yaml
execution:
  remote:
    profiles:
      gpu:
        image: git.itphx.ru/itphx/synth-executor:0.13.10-full
        nodeSelector:
          nvidia.com/gpu.present: "true"
        tolerations:
          - key: nvidia.com/gpu
            operator: Exists
            effect: NoSchedule
        resources:
          requests:
            cpu: "1"
            nvidia.com/gpu: "1"
          limits:
            nvidia.com/gpu: "1"
```

Значения проверяются как **quantity** Kubernetes (`500m`, `2`, `4Gi`, `512Mi`) —
мусор отвергается на разборе конфигурации, а не `422` от API-сервера на каждый
под.

**Аннотации/метки пода статического пула** (Deployment исполнителя, а не
динамические пулы provisioner'а) задаются значениями чарта
`executor.podAnnotations`/`executor.podLabels` (`metadata.annotations`/
`metadata.labels` шаблона Deployment'а). Служебные ключи приоритетнее:
`synth.io/build` (версия чарта) и `synth.io/network` (сетевой класс пула,
ADR-137b-2); пользовательский ключ с тем же именем **отбрасывается** (в YAML
не было бы дубля ключа, который Kubernetes не принимает).

**Прогрев образов (`POST /v1/images/warm`).** Первый пул с новым образом
ждёт, пока образ скачается на ноду. Прогрев убирает эту задержку заранее:

```http
POST /v1/images/warm
Authorization: Bearer <токен provisioner'а>
{"images": ["git.itphx.ru/itphx/synth-executor:0.13.10-full"]}

200 OK
{"results": [{"image": "git.itphx.ru/itphx/synth-executor:0.13.10-full", "ok": true, "nodes": 3}]}
```

- **Как это работает:** для каждого образа provisioner создаёт `DaemonSet`
  (`synth.io/component=image-warmer`, метка с хешем образа,
  `imagePullPolicy: Always`, `command: ["sh","-c","sleep 60"]`), ждёт
  `numberReady >= desiredNumberScheduled` и **удаляет** DaemonSet: образ остаётся
  в кэше ноды, а в кластере не остаётся мусора.
- **Ограничения:** образов в запросе — не больше **20**; ссылка на образ —
  docker-ref (≤512 символов, без пробелов); ожидание готовности — до **300 с**
  на образ (образы идут **последовательно**); ошибка одного образа **не**
  прерывает остальные (итог по каждому образу отдельной записью: `ok`,
  `nodes`, `error`).
- **Права:** provisioner'у нужен `apps/daemonsets` — `create`, `get`, `list`,
  `watch`, `delete` в namespace релиза (`charts/synth/templates/provisioner-rbac.yaml`).
- **Провайдер:** только `kubernetes` (у `static` подов кластера нет — ответ
  `400 invalid_request`).
- **HTTP-контур control plane:** `POST /api/v2/execution/images/warm`
  (`{images}` → `{results}`), guard — `writeGuard` (managed: **ADMIN**).
  Провайдер без прогорева (`static`) — `501 EXECUTION_PROVIDER_UNAVAILABLE`,
  невалидное тело — `400 VALIDATION_ERROR`, сбой провайдера — `503`.

**Жизненный цикл** (`packages/provisioner/src/pool-service.ts`):

- `ensure` идемпотентен: ключ → запись пула; повторный запрос возвращает тот же
  адрес/токен, `ensure` у провайдера вызывается, пока пул не выдан;
- `touch` обновляет `lastUsedAt` (idle-таймер);
- уборщик (`reaperIntervalMs`, таймер `unref`) снимает пул по `idleTimeoutMs`
  (проектный/инстансный) или `sessionIdleTimeoutMs` (сессионный), а также по
  `maxLifetimeMs`; между `drain` и `release` — пауза `drainGraceMs`;
- `maxPools` — лимит одновременных живых пулов (сверх — `429`);
- после рестарта provisioner'а состояние **не теряется**: провайдер `kubernetes`
  находит под по label `synth.io/pool-hash` и **усыновляет** его (adopt), секрет
  с токеном переиспользуется; под без секрета или с чужим профилем снимается.

**Инвариант: выданный url указывает на живой ресурс.** Клиент получает адрес
**только** существующего исполнителя, поэтому:

1. **`draining`-пул не «возрождается».** `drain` у провайдера уже удалил (или
   удаляет) под → `ensure` по такой записи не возвращает прежний url: снятие
   доводится (`release`), ресурс создаётся заново. Регресс, который это
   закрывает: `ensure` переводил запись обратно в `ready` с тем же мёртвым
   адресом, а ретраи control plane обновляли `lastUsedAt` — пул не проиделивался
   никогда, и клиент стабильно получал «исполнитель профиля «…» не ответил за
   27 с (…): исполнители не ответили на /capabilities».
2. **Живость `ready`-пула проверяется с TTL.** Необязательный метод провайдера
   `PoolProvisioner.check(key)` отвечает, существует ли ресурс и готов ли он
   (`kubernetes`: под по label `synth.io/pool-hash`, не terminating и Ready;
   `static` метод не реализует). Проверка идёт не чаще `verifyTtlMs`
   (`PoolServiceOptions`, дефолт **15 000** мс), отметка — `PoolRecord.lastVerifiedAt`
   (в `PoolInfo` не отдаётся). `false` → пул снимается (best-effort) и создаётся
   заново; **исключение `check` — не признак мёртвого пула** (fail-open: сбой
   Kubernetes API не должен пересоздавать тёплые пулы).
3. **Клиент тоже лечится.** Ленивый порт control plane
   (`packages/core/src/execution/pooled-port.ts`) после исчерпания прогрева
   (~27 с) по connect-классу ошибок (`EUNREACHABLE`, нет ответа на `/capabilities`,
   `ECONNREFUSED`, `503` — словарь `transport-failure.ts`) делает **одну** попытку лечения:
   `provider.release(key)` (снять ресурс у provisioner'а), сброс кэша адреса и
   повтор всего цикла прогрева. Вторая неудача отдаёт прежнюю понятную ошибку с
   пометкой «Пул пересоздан принудительно». Лечение включается только для
   connect-класса — операция гарантированно не выполнилась, поэтому команда не
   выполняется дважды; поведение `allowNetwork`-веток для изменяющих операций не
   меняется.
4. **Наблюдаемость.** Метрики `synth_provisioner_pool_stale_total` и
   `synth_provisioner_pool_recreated_total{reason="drain"|"stale"}`, логи
   жизненного цикла с префиксом `[provisioner]` — [OBSERVABILITY.md](./OBSERVABILITY.md)
   §«Provisioner пулов»; диагностика «пул числится ready, пода нет» —
   [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) §11.

**Провайдеры** (`packages/provisioner/src/provider.ts`,
`kubernetes-provider.ts`):

| Провайдер | Пул | Изоляция | Зависимости |
|---|---|---|---|
| `static` | адрес из `profiles[].url` (первый) или `staticPools[key]` | нет — ключ пула игнорируется | нет |
| `kubernetes` | `Pod` с образом профиля + `Secret` (`token`) в namespace | есть — под на ключ пула | PVC workspace (RWX), RBAC, ServiceAccount |

Под пула: `restartPolicy: Never`, `runAsNonRoot`/`uid 1000`/`fsGroup 1000`
(см. ниже), `seccompProfile: RuntimeDefault`, `allowPrivilegeEscalation: false`,
`capabilities.drop: [ALL]`, `readOnlyRootFilesystem` по профилю (по умолчанию
`true`) с `emptyDir` для `/tmp` и `/home/synth`; монтирование workspace —
`workspacePvc` + **`subPath`** (`workspaceSubPath`), то есть в под попадает
каталог проекта/worktree, а не весь том. Labels пода: `app.kubernetes.io/name:
synth-executor`, `app.kubernetes.io/managed-by: synth-provisioner`,
`synth.io/pool-hash`, `synth.io/profile`, `synth.io/network`; ключ пула —
аннотация `synth.io/pool-key`.

**fsGroup подов пулов.** `fsGroup` в pod spec — дефолт `1000`
(`KUBERNETES_DEFAULTS.fsGroup`), переопределяется
`SYNTH_PROVISIONER_KUBERNETES_FS_GROUP` (в чарте —
`provisioner.kubernetes.fsGroup`). На **NFS**-томе workspace kubelet при
старте пода рекурсивно меняет владельца всех файлов тома
(`VolumePermissionChangeInProgress`, 10–20 мин) — под пула не стартует, и
backend в fail-closed не получает пул; там `fsGroup` отключается значением
`null` (`none` для env): поле в `securityContext` не выставляется. Изоляция не
слабеет — `runAsNonRoot`, `runAsUser`/`runAsGroup` 1000, `seccompProfile`,
`capabilities.drop`, `readOnlyRootFilesystem` остаются. Пусто/не задано —
`1000`; иное (не число) — provisioner не стартует (fail-closed).

**Сетевой класс пула (ADR-137b-2).** Подпись `synth.io/network` ставит
**provisioner**: значение — из профиля (`profiles[].network`:
`none`|`restricted`|`full`; если профиль класс не задал — `full`). Политику
класса рендерит **чарт** (`executor.networkClasses.enabled`) — NetworkPolicy
выбирает поды по этой подписи, поэтому ограничения одинаковы для динамических
и статических пулов. Ограничение: политики живут в namespace чарта, а
provisioner создаёт поды пулов в том же namespace
(`SYNTH_PROVISIONER_KUBERNETES_NAMESPACE` = `.Release.Namespace`) — подпадают
под них; provisioner с другим namespace под них не попадёт.

**Развёртывание (чарт).** `provisioner.enabled: true` рендерит
Deployment (1 реплика), Service (5200), ServiceAccount + Role/RoleBinding,
опционально NetworkPolicy; backend получает env `SYNTH_EXECUTION_PROVIDER=http`,
`SYNTH_EXECUTION_PROVISIONER_URL=http://<fullname>-provisioner:5200`,
`SYNTH_EXECUTION_PROVISIONER_TOKEN=/etc/synth/provisioner-token/token` (путь,
не значение) и `SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS`. Токен — один Secret на
обе стороны. Значения и примеры — README чарта, §«Provisioner пулов»;
`docs/CONFIGURATION.md` §«Provisioner пулов»; образ —
`docker/Dockerfile.provisioner` (multi-stage, uid 1000, read-only root FS,
healthcheck `/health`, секретов в образе нет).

**Ограничения (осознанные):**

1. **Один namespace** — поды и секреты только в namespace релиза (Role там же,
   `SYNTH_PROVISIONER_KUBERNETES_NAMESPACE` = `.Release.Namespace`).
2. **Нет прогрева пулов (`minWarm`)** — пул создаётся по первому запросу; холодный
   старт ограничен `startTimeoutMs`. Прогрев **образов** (`/v1/images/warm`) —
   другое: он ускоряет скачивание образа на нодах, но пул заранее не создаёт.
3. **`replicaCount: 1`** — распределённой блокировки выдачи пула нет.
4. **Политика сети — по label, не по DNS**: NetworkPolicy не умеет выбирать API
   по имени, поэтому для `kubernetes` нужны `apiServerCidrs` (иначе рендер
   падает fail-closed).
5. **`executorMcp` динамического пула** не собирается (ленивый порт его не
   выставляет).
6. **`workspaceOutsideRoot`**: при `deny` (managed) проект вне `workspacesRoot`
   не получит каталога, а без `subPath` под монтирует весь PVC — проект нужно
   держать под корнем workspace.
7. **Класс сети пула по умолчанию — `full`**: профиль provisioner'а без поля
   `network` получает подпись `synth.io/network=full` (ограничения egress нет).
   Для изолированных пулей класс задаётся явно в `profiles[].network`.

---

## 3. Контракт порта исполнения

Исполнение — **порт**, по образцу портов слоя хранения ([ADR-096](./arch_decisions/adr-096-storage-layer.md)):
домен работает через интерфейс, физический backend — взаимозаменяем. Реализовано в
`packages/core/src/execution/` (`ports/execution-port.ts`).

```ts
// packages/core/src/execution/ports/execution-port.ts
/** Форма команды: shell-строка или argv-массив (без shell). */
type ExecCommand =
  | { kind: 'shell'; command: string; shell?: string }  // `<shell> -c <command>`; встроенные вызовы ядра передают `bash`
  | { kind: 'argv'; file: string; args?: string[] };     // `<file> <args…>` — без shell

interface ExecRequest {
  command: ExecCommand;
  cwd?: string;                     // рабочий каталог команды; не задан — каталог исполнителя
  env?: Record<string, string>;     // ДОПОЛНИТЕЛЬНОЕ окружение (мержится поверх базового)
  timeoutMs?: number;               // таймаут вызова
  signal?: AbortSignal;             // отмена («Стоп» сессии)
  maxOutputBytes?: number;          // лимит буфера вывода; по умолчанию DEFAULT_MAX_OUTPUT_BYTES (10 МБ)
  secrets?: ExecSecret[];           // секреты вызова (протокол 4): SSH-ключ — ЗНАЧЕНИЕ, не путь;
                                    // mode: 'git' (по умолчанию) | 'agent' (протокол 6, PROP-124 §2)
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;      // у успешного вызова всегда 0
  truncated: boolean;     // вывод обрезан по лимиту порта
  durationMs: number;     // длительность исполнения
}

interface ExecutionPort {
  execute(req: ExecRequest): Promise<ExecResult>;
}
```

- **Команда — дискриминированный union, а не строка.** В домене две формы вызова, и
  различие принципиально: `shell` (`bash -c <команда>` — тул `execute_shell`, detach-путь,
  фоновые процессы, inline-shell `` !`cmd` ``) сохраняет shell-семантику (пайпы, редиректы,
  подстановки переменных), а
  `argv` (git, `rg`, проба `bin --version`) запускает бинарник **без shell** — значит,
  классическая инъекция невозможна и allowlist значений в git-тулах (ADR-076) остаётся
  осмысленным. Строкой это различие не выразить: либо инъекция, либо запрет shell-семантики.
- **Оболочка shell-формы — `bash`, и он обязателен.** Все встроенные шелл-вызовы ядра
  (`execute_shell`, detach-путь, фоновые процессы, inline-shell `` !`cmd` ``) передают
  `shell: 'bash'` явно. Причина: `/bin/sh` в образах — это `dash` (Debian) или busybox
  `ash` (alpine), где bash-синтаксис (`[[ ]]`, массивы, `pipefail`, `source`, `${var,,}`)
  не работает, и команда агента падала бы на ровном месте. Нет `bash` в окружении — тул
  **недоступен** (`unavailable(dependency)`, ADR-078), а не выполняется молча под `sh`:
  скрытая подмена оболочки — это неверный результат, а не деградация. `DEFAULT_SHELL_BINARY`
  — тоже `bash` (решение «всегда bash»): вызов порта без явной оболочки не должен молча
  попадать в `sh`. В pool-режиме требование `requires: ['bash']` маршрутизирует команду в
  адрес, объявивший `bash` в `GET /capabilities`; `bash` входит в tier 0 образов
  (`install-tier-0.sh`).
- **Остановка — по группе процессов, завершение — по `exit`.** `InlineExecutionPort`
  запускает команду через `spawn` **лидером собственной группы** (`detached: true`):
  «Стоп» (`AbortSignal`) и таймаут гасят **группу** — `SIGTERM`, через 5 с `SIGKILL` —
  поэтому потомки shell-формы (`pnpm`, `tsc`, `node`, `cat`) не остаются жить и не держат
  stdio. Промис разрешается по событию `exit` (а не `close`): после выхода — короткий
  дренаж потоков (250 мс), затем потоки уничтожаются. `close` ждать нельзя: его не будет,
  пока пайп держит внук, — именно из-за этого «Стоп» раньше не прерывал тул, а `pnpm build`
  «висел» до конца команды. `stdin` команды — `/dev/null`: порт обслуживает только
  неинтерактивные команды. На Windows групп процессов в таком виде нет — убивается только
  ребёнок (тесты гоняются на Linux).
- **Неуспешный код выхода — ошибка, а не поле результата.** `ExecResult.exitCode` у
  успешного вызова всегда `0`; ненулевой код приходит **ошибкой** `ExecutionError`
  (`reason: 'nonzero_exit'`, `code` = код выхода). Так дословно сохраняется текст
  «Command failed: …», который видит модель: тексты ошибок тулов — контракт, и переписывать
  их в тулах ради «красивого» кода выхода нельзя.
- **Ошибка типизирована.** `ExecutionError` несёт `reason` (`timeout`/`aborted`/
  `spawn_failed`/`nonzero_exit`/`max_output`), `code`, `stdout`, `stderr`, `killed`,
  `signal`, `truncated`, `durationMs` и **сохраняет исходное `name`** (`AbortError` — для
  отмены): благодаря этому распознавание отмены (`isAbortError`) и тексты ошибок не
  изменились. Разбор ошибки на конкретные тексты (`ENOENT` → `tool.binary_missing`) остался
  в тулах — порт не знает про i18n-ключи.
- **Проверка типа ошибки — структурная (`isExecutionError`), а не через `instanceof`.**
  Клиент удалённого порта создаёт ошибку через динамический `import('@itphx/synth-core')`
  (то есть из `dist`), а код в core импортирует класс из исходников — это **два разных
  объекта класса**, и `instanceof` не срабатывает. Поэтому порт экспортирует
  `isExecutionError(value): value is ExecutionError` — она опирается на стабильный признак
  типа (`name === 'ExecutionError'`) и форму ошибки (`reason`/`message`).
- **`stdin` не реализован.** Потребности в неинтерактивном вводе у домена нет: exec-API
  обслуживает только неинтерактивные команды (PTY/attach — вне объёма этой версии,
  [ADR-132](./arch_decisions/adr-132-ui-terminal.md)). Поле не добавлено «на будущее» — при
  реальной потребности контракт изменится осознанно.
- **Два лимита вывода — это разные вещи.** `maxOutputBytes` — лимит **порта** (буфер
  процесса; по умолчанию 10 МБ — как прежний `maxBuffer`); превышение → ошибка с
  `reason: 'max_output'` и `truncated: true`. Обрезка **текста, который видит модель**, —
  на уровне тула и в контракт порта не входит: shell — 100 КБ (`MAX_OUTPUT_LENGTH`,
  `packages/core/src/engine/tools/shell.ts`), git — 20 КБ (`MAX_GIT_OUTPUT`,
  `packages/core/src/engine/tools/git.ts`), `rg` — 200 строк
  (`packages/core/src/engine/tools/search.ts`).
- **Секреты вызова — `secrets?: ExecSecret[]` (протокол 4; режим доставки — протокол 6).**
  Материал, нужный точке
  исполнения **на время одной команды** (сейчас — приватный SSH-ключ с необязательной
  passphrase, ADR-076). Передаётся **значением**, а не путём к файлу: путь control plane
  в контейнере исполнителя не существует. Материализацию делает **точка исполнения**:
  временный ключ `0600` в каталоге `0700` (+ askpass `0700` при passphrase), удаление —
  **всегда** (успех, ошибка команды, таймаут, отмена). Значения **не логируются** и **не
  возвращаются** в ответе (ни в успехе, ни в ошибке). **Фоновые процессы**
  (`spawnBackground`) секреты **поддерживают** (протокол 6, PROP-124 §7): материал
  готовится у исполнителя и гасится **вместе с процессом** (выход, `stop()`, таймаут);
  признак поддержки — `features.secretsSpawn` (старый исполнитель → адрес не выбирается,
  тихого фоллбека нет).
- **Реализации:** `InlineExecutionPort` — исполнение в процессе поверх `spawn` с
  `detached: true` (лидер группы: «Стоп»/таймаут гасят всё дерево, завершение — по `exit`
  с коротким дренажом; см. «Остановка — по группе процессов…» выше); удалённая — HTTP к
  исполнителю (шаг 7b; пакет `@itphx/synth-executor`, клиент — экспорт `./client`).
- **Контрактный suite** — как у storage-драйвера ([ADR-097](./arch_decisions/adr-097-storage-provider-class.md)):
  один набор тестов на любую реализацию (`packages/core/src/execution/contract/execution.ts` —
  «паспорт» порта; образец — `packages/core/src/storage/contract/index.ts`). Проверяется:
  разделение stdout/stderr, обе формы команды, ненулевой код выхода (ошибка с кодом и
  частичным выводом), `cwd`, мердж `env` (окружение не заменяется целиком), таймаут, отмена
  (`AbortSignal`), превышение лимита вывода, отсутствующий бинарник (`ENOENT`), заполненный
  `durationMs`. Прогон против удалённого исполнителя — **в core**
  (`packages/core/src/execution/contract/remote.test.ts`, живой исполнитель в процессе теста),
  как прогон драйвера БД (`packages/core/src/storage/contract/postgres.test.ts`): набор
  проверок должен быть один, иначе remote и inline разойдутся. Для удалённой реализации
  каталог из `cwd` должен быть виден исполнителю (общий том workspace) — контракт это
  предполагает. **Намеренное различие реализаций** разделено на два блока: общий suite —
  `cwd` в границах реализации; `describeInlineOnlyExecutionChecks` — только inline (`cwd`
  вне рабочего каталога проекта исполняется, локального ограничения нет);
  `describeRemoteOnlyExecutionChecks` — только remote (`cwd` вне workspace исполнителя →
  отказ `EWORKSPACE`; containment — граница безопасности исполнителя).
- **Точка подключения — один шов:** `ctx.extra.executionPort`
  (`packages/core/src/execution/tool-port.ts`, `resolveExecutionPort(ctx)`) — существующий
  шов зависимостей тулов (`ToolContext.extra`); порт кладёт оркестратор, fallback —
  inline-исполнение в процессе (прежнее поведение). Не-туловые точки (резолвер проектных
  инструкций, детект зависимостей, inline-shell) берут **тот же** порт через композицию, а
  не через собственный inline-экземпляр — иначе в split-режиме они остались бы в control
  plane.

---

## 4. Executor: сервис и разделение ответственности

**Executor (worker) — тот же код, что и inline-рантайм исполнителя.** Исполнитель умеет работать и
отдельным сервисом (слушает exec-API), и локально внутри backend'а (inline). Это исключает расхождение
поведения между топологиями: один набор тестов, одна реализация команд.

Ответственность разделена строго:

| В backend'е (control plane) | В исполнителе (worker) |
|---|---|
| Сессии, история, контекст, LLM-вызовы, permissions, RBAC/OIDC | Выполнение команды, разбор env, лимиты вывода, таймаут |
| Provisioning workspace ([ADR-075](./arch_decisions/adr-075-project-workspace-provisioning.md)) | Чтение/запись файлов **в пределах переданного `cwd`** |
| Git-реестр `project.repos` и SSH-ключи ([ADR-076](./arch_decisions/adr-076-git-repo-registry-ssh.md)) | Никаких LLM-ключей, OIDC-секретов и чужих workspace |
| Решение о допуске тула и о режиме (`plan`/`act`/`yolo`) | Изоляция, квоты, лимиты ресурсов |
| Очередь вызовов, ретраи, `failMode` | Никакого доступа к API v2 |

### 4.1. Упаковка: отдельный in-tree пакет `@itphx/synth-executor`

Исполнитель поставляется **отдельным npm-пакетом** `@itphx/synth-executor`
(`packages/executor`) — ровно по модели драйвера слоя хранения
([ADR-097](./arch_decisions/adr-097-storage-provider-class.md), [ADR-096](./arch_decisions/adr-096-storage-layer.md)):
«физический backend' порта» лежит в своём пакете, а core подключает его по
конфигурации, а не тянет в свою сборку.

- **Манифест пакета** — как у `@itphx/synth-storage-postgres`
  (`packages/storage-postgres/package.json`): `dependencies` —
  `@itphx/synth-shared` (`workspace:*`), `peerDependencies` — `@itphx/synth-core`
  (`workspace:*`), `devDependencies` — core, `@types/node`, `typescript`;
  `files: ["dist"]`.
- **Импорт типов портов из core — только `import type`.** Runtime-импорт core —
  точечный и только по образцу драйвера хранилища (`createFileStorage` в
  `packages/core/src/storage/storage-context.ts`): исполнитель переиспользует
  `InlineExecutionPort` (`packages/core/src/execution/inline-execution-port.ts`),
  чтобы **семантика исполнения не расходилась** с control plane — один рантайм
  команд в обеих топологиях (иначе «один код — два режима» из §4.5
  превратился бы в двух реализаций).
- **Цикл `core ↔ @itphx/synth-executor` — намеренный**, разрешённый
  `ignoreWorkspaceCycles: true` в `pnpm-workspace.yaml` (как у
  `@itphx/synth-storage-postgres`): core подключает пакет динамическим `import()`,
  пакет — `peer`/`dev`-зависимость на core.
- **Контрактный suite — в core** (`packages/core/src/execution/contract/`), прогон
  против исполнителя — тоже в core (как
  `packages/core/src/storage/contract/postgres.test.ts`): «паспорт» порта
  принадлежит порту, а не реализации.
- **Собственный release-цикл:** пакет публикуется в npm вместе с остальными
  ([ADR-038](./arch_decisions/adr-038-npm-packages.md)) — пакетов в монорепо становится **8**;
  порядок сборки — `shared → core → executor → …`.
- **Подключение из core** — динамическим `import()` по
  `execution.mode === 'remote'` (как драйвер БД по `storage.backend === 'postgres'`).
  При недоступности пакета — **fail-closed**: процесс не поднимается, без
  молчаливого отката в inline.

### 4.2. Транспорт и exec-API

Транспорт — **HTTP/1.1 + JSON**: тот же стек, что весь Synth (сервер — Hono,
клиент — исходящие вызовы через egress-слой,
[ADR-099](./arch_decisions/adr-099-egress-tls-trust.md)). Без gRPC и без новых зависимостей.

**Таймауты транспорта.** Клиент исполнителя (и `HttpExecutionPoolProvider` для provisioner'а)
ходит через `egressFetchLong` (`packages/core/src/security/egress-request.ts`) — тот же egress-слой
(доверие `security.tls` + прокси), но с отключёнными undici-таймаутами
`headersTimeout`/`bodyTimeout` (`0`). Дефолт undici в 300 с рвал долгие запросы: `POST /exec`
дольше 5 минут (таймаут `execute_shell` — до 600 с) и `POST /v1/pools` при холодном старте
пула (pull образа может занять 28–280 с и больше 300 с; `startTimeoutMs=300000`,
`provisioner.timeoutMs=360000`). Предел запроса задаёт только прикладной `AbortSignal` клиента;
глобальный диспетчер прочих egress-вызовов остаётся с дефолтами undici (`egressFetch`). Длинный
диспетчер строится **лениво** из той же конфигурации доверия/прокси и сбрасывается при
повторном `initTlsTrust`.

| Метод | Путь | Назначение |
|---|---|---|
| `POST` | `/exec` | тело: `{ command: ExecCommand, cwd?, env?, timeoutMs?, maxOutputBytes?, secrets? }` → `200 { stdout, stderr, exitCode, truncated, durationMs }`; при неудаче — код ошибки с телом `{ error: { reason, code, message, stdout, stderr, killed, signal, truncated, durationMs } }` (зеркалит `ExecutionError`) |
| `POST` | `/exec/spawn` | тело: `{ command: ExecCommand, cwd?, env?, timeoutMs?, requires?, secrets? }` → `201 { processId, pid }`; фоновый процесс (ADR-077, шаг 7c; ADR-113): `400` — невалидное тело или `cwd` вне workspace, `429` — превышен лимит живых фоновых процессов; `secrets[]` — секреты вызова в фоне (протокол 6, PROP-124 §7), разбор и лимиты — как у `POST /exec` |
| `GET` | `/exec/:processId` | `200 { processId, status, exitCode, signal, pid?, command, cwd, startedAt, finishedAt?, durationMs?, stdoutBytes, stderrBytes, truncated }` — состояние фонового процесса; `404` — процесс не найден |
| `GET` | `/exec/:processId/logs` | `200 { processId, status, exitCode, signal, stdout: { content, offset, nextOffset }, stderr: { … }, totalBytes, truncated }`; query `stdoutOffset`/`stderrOffset`/`limit` (отрезок ≤ 256 КиБ, по умолчанию 64 КиБ); `404` — процесс не найден |
| `POST` | `/exec/:processId/stop` | `200 { status: 'stopping' }` — остановка фонового процесса; тело `{ signal }` — `SIGTERM`\|`SIGKILL` (пустое тело — `SIGTERM` по умолчанию, иной сигнал — `400`); через 5 с после `SIGTERM` — `SIGKILL`; сигнал уходит **группе процессов** (потомки shell-формы гаснут вместе с ней), идемпотентно; `404` — процесс не найден |
| `POST` | `/exec/:processId/timeout` | тело `{ timeoutMs }` → `200 { ok: true }` — переставить/снять таймаут **уже запущенного** фонового процесса (протокол **10**, ADR-145): `0` — снять таймаут, `> 0` — новый срок с отсчётом **от вызова**, допустимо `0…86 400 000`; `400` — невалидное тело/диапазон; `404` — процесса нет, он уже завершён или останавливается (переставлять нечему); операция идемпотентна |
| `GET` | `/capabilities` | `{ protocol: 10, toolchain: {git?, rg?, sh?, bash?, python3?}, os, arch, node, features: { background, secrets, mcpAttachments, sshAgent, secretsSpawn, fs, pty, backgroundRetime }, limits?: { timeoutMs, maxOutputBytes } }` — рукопожатие версии протокола и состава toolchain'а; `limits` — **аддитивное** поле (эффективные потолки исполнителя: таймаут команды и буфер вывода): старый control plane его просто не читает, а у старого исполнителя поля нет — это норма |
| `POST` | `/fs/stat` | тело: `{ path, cwd? }` → `200 { stat: { kind, size, mtimeMs } }`; протокол **7**, ADR-135 Ф1: сведения о файле/каталоге **у исполнителя** (в split-топологии рабочий каталог живёт там) |
| `POST` | `/fs/realpath` | тело: `{ path, cwd? }` → `200 { path }` — канонический путь (симлинки разыменовываются); решение permission-слоя принимается в control plane по этому пути |
| `POST` | `/fs/list` | тело: `{ path, cwd? }` → `200 { entries: [{ name, kind, size }] }` — записи каталога (в файловом порядке; сортировку делает вызывающий) |
| `POST` | `/fs/read-text` | тело: `{ path, cwd?, offset?, limit?, maxBytes? }` → `200 { page: { lines, totalLines, truncated, bytes } }` — страница текста файла; строки **уже с исходной нумерацией** `N: текст` (тот же формат, что у локального `read_file`: общий код чтения в core — `packages/core/src/execution/fs-text.ts`) |
| `POST` | `/fs/sniff` | тело: `{ path, cwd?, maxBytes? }` → `200 { sniff: { binary, mime? } }` — признак «бинарь» и MIME по сигнатуре (смотрится только начало файла) |
| `POST` | `/fs/read-bytes` | тело: `{ path, cwd?, maxBytes }` → `200 { bytes: { dataBase64, size } }` — байты файла (base64 без `data:`-префикса); `size > maxBytes` → `400 too_large` (файл не читается вовсе: размер известен из `stat` **до** чтения) |
| `POST` | `/fs/read-raw` | тело: `{ path, cwd?, maxBytes }` → `200 { raw: { text, size } }` — **точный** текст файла, UTF-8, **без нумерации строк** (в отличие от `/fs/read-text`): его сопоставляют тулы правки `edit_file`/`patch`; `size > maxBytes` → `400 too_large` (файл не читается вовсе: размер известен **до** чтения); кап тела — `EXECUTOR_FS_MAX_READ_RAW_BYTES` = **16 МиБ** (больше → `400 invalid_request`), прикладной лимит `MAX_TOOL_FILE_BYTES` (5 МиБ) остаётся на туле; правила чтения — общий код core `packages/core/src/execution/fs-text.ts` |
| `POST` | `/fs/rename` | тело: `{ path, to, cwd? }` → `204` — переименование/перемещение файла (протокол **7**, ADR-135 Ф2): `path` — источник, `to` — цель; **обе стороны** проходят резолв и containment (`cwd` — тот же, что у прочих FS-операций); цель уже существует → `400 invalid_request` (цель не перезаписывается), источника нет → `404 not_found`, нет прав → `403 permission`; правила — общий код core `packages/core/src/execution/fs-atomic.ts` (`renamePath`) |
| `POST` | `/fs/download` | тело: `{ path, cwd?, maxBytes }` → **бинарный** ответ `application/octet-stream` (протокол **7**, ADR-135 Ф3a): тело — байты файла **без** base64; размер известен **до** чтения и едет в `content-length`/`x-synth-size`, поэтому вызывающий может отклонить файл, не читая тело; `size > maxBytes` → `400 too_large` (файл не читается вовсе); кап исполнителя — `EXECUTOR_FS_MAX_DOWNLOAD_BYTES` = **100 МиБ** (потолок вызывающего **обрезается** до меньшего из двух, а не отвергает запрос); на исполнителе файл отдаётся **потоком** (`createReadStream` + `Readable.toWeb`) — в памяти целиком не поднимается. **Не JSON-обёртка** — осознанное отличие от остальных FS-роутов: вложения идут бинарно (base64 раздувал бы 100 МиБ до 133 МиБ); ошибки — те же JSON-причины, что у соседних роутов |
| `PUT` | `/fs/upload` | query: `?path=<urlencoded>&cwd=<urlencoded>&ifExists=fail\|overwrite`, тело — **сырые байты** (`application/octet-stream`) → `204` — публикация байтов в файл (протокол **7**, ADR-135 Ф3b): обратное направление, запись идёт **на исполнителе** (в split-топологии там лежит рабочий каталог); параметры — в query, а не в теле (тело — бинарное, JSON-обёртка раздула бы его); публикация **атомарна** и **без перезаписи** (`ifExists=fail` — по умолчанию): занятая цель → `409 exists`; `ifExists=overwrite` — атомарная замена с сохранением прав существующего файла; лимит тела — `EXECUTOR_FS_MAX_UPLOAD_BYTES` = **100 МиБ** (больше → `413 payload_too_large`), прикладной лимит `attachments.maxBytesPerFile` остаётся на туле; правила — общий код core `packages/core/src/execution/fs-atomic.ts` (`uploadBytes`) |
| `POST` | `/fs/hash` | тело: `{ path, cwd? }` → `200 { sha256 }` — SHA-256 файла (протокол **7**, ADR-135 Ф3b): считается **на исполнителе** (там, где лежит файл) **потоком** — файл целиком в память не поднимается; пути нет → `404 not_found` |
| `POST` | `/fs/write-file` | тело: `{ path, cwd?, content }` → `204` — запись файла (протокол **7**, ADR-135 Ф2): **атомарно** (tmp → `rename`), родительские каталоги создаются, `mode` существующего файла сохраняется, симлинк разыменовывается (пишем в цель); правила — общий код core `packages/core/src/execution/fs-atomic.ts`, поэтому записанный файл не зависит от топологии; лимит тела — `EXECUTOR_FS_MAX_WRITE_BYTES` = **8 МиБ** (больше → `400 invalid_request`), прикладной лимит `MAX_TOOL_FILE_BYTES` (5 МиБ) остаётся на туле |
| `POST` | `/fs/mkdir` | тело: `{ path, cwd? }` → `204` — создание каталога (с родительскими); тот же общий код core, `path` существует и это не каталог → `400 invalid_request` |
| `POST` | `/fs/remove` | тело: `{ path, cwd? }` → `204` — удаление файла или **пустого** каталога; рекурсивного удаления нет: непустой каталог → `400 invalid_request`, отсутствующий путь → `404 not_found`, нет прав → `403 permission` |
| `GET` | `/mcp/servers` | `[{ name, status, toolCount, error? }]` — состояние MCP-серверов исполнителя (`idle`/`up`/`down`); значения `env` не отдаются |
| `GET` | `/mcp/tools` | `[{ server, name, description, inputSchema }]` — инструменты всех **поднятых** MCP-серверов |
| `POST` | `/mcp/call` | тело: `{ server, tool, arguments? }` → `200 { content, isError, attachments? }`; `attachments[]` — аддитивное поле протокола **5** (ADR-115): нетекстовые блоки результата (`image`/`audio`/`resource.blob`) в base64 без `data:`-префикса, `{mime, base64, name?}`, до 25 МиБ на файл и 20 МиБ на вызов, при `isError` не собираются; неизвестный сервер/инструмент → `404`, недоступный MCP-сервер (`server_unavailable`) → `503`, ошибка вызова → `500` с текстом ошибки (без секретов) |
| `POST` | `/pty/open` | тело: `{ id?, cwd, shell?, args?, cols, rows, env? }` → `201 { id, pid?, cols, rows }` (протокол **8**, план терминалов Ф2a): открыть псевдотерминал **на исполнителе**; `id` — ключ идемпотентности (повтор с тем же `id` → `200` с тем же `id`, терминал второй раз не заводится); `cwd` вне workspace → `400 cwd_outside_workspace`; превышен лимит живых сессий → `429 pty_limit`; контур выключен → `501 pty_unsupported` |
| `POST` | `/pty/:id/input` | тело: `{ data }` → `200 { id, bytes }` — запись во вход терминала; ввод больше потолка `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` (16 КиБ) → `413 payload_too_large`; сессии нет → `404 pty_not_found` |
| `POST` | `/pty/:id/resize` | тело: `{ cols, rows }` → `200 { cols, rows }` — изменение размера терминала; размер вне диапазона → `400 invalid_request`; сессии нет → `404 pty_not_found` |
| `POST` | `/pty/:id/close` | → `200 { id, closed: true }` — закрытие сессии: `SIGTERM` **группе** процессов терминала → через 1 с `SIGKILL`; идемпотентно; сессии нет → `404 pty_not_found` |
| `GET` | `/pty/:id/status` | → `200 { id, pid?, cols, rows, exited, exitCode?, signal?, seq }` — состояние PTY-сессии и номер последнего кадра вывода; сессии нет → `404 pty_not_found` |
| `GET` | `/pty/:id/stream?since=` | → **NDJSON** (`application/x-ndjson`): кадры `{"seq":n,"data":"…"}` — сначала буфер повтора (256 КиБ), затем живые кадры; `since` — номер последнего кадра, который видел клиент (по умолчанию `0` — весь буфер); нецелое/отрицательное → `400 invalid_request`; раз в 15 с, пока поток открыт, идёт keepalive-строка `{"hb":1}` (не кадр, `seq` не занимает); поток закрывается с выходом терминала |
| `GET` | `/pty/:id/foreground` | → `200 { foreground: { shellPid?, foregroundPgid?, command?, isShell } \| null }` (протокол **9**, план терминалов): что сейчас на **переднем плане** терминала — оболочка (`isShell: true`) или другая программа (`ssh`/`vim`/`top`, `command` — `comm`); факт из ядра ОС (`tpgid` из `/proc/<pid>/stat`, fallback `ps`), а не эвристика по выводу. `null` — факт неизвестен (проба не удалась/сессия закрывается), это **не ошибка**; сессии нет → `404 pty_not_found`; контур выключен → `501 pty_unsupported` |
| `GET` | `/health` | живость исполнителя |

**FS-роуты чтения содержимого и записи — аддитивные; версия протокола не повышается.**
`/fs/read-text`, `/fs/sniff`, `/fs/read-bytes`, `/fs/read-raw`, `/fs/write-file`, `/fs/mkdir`,
`/fs/remove`, `/fs/rename`, `/fs/download`, `/fs/upload`, `/fs/hash` — та же
фича `features.fs` (протокол **7**): ни новой версии, ни новых признаков в `/capabilities`.
Требование остаётся прежним — адрес для файловых операций выбирается только по `features.fs`
(см. §4.3), а исполнитель без этого признака даёт **fail-closed**
(`ExecutionFsUnavailableError`): тихого возврата к чтению ФС в control plane нет.

Оговорка о совместимости: исполнитель, собранный **до** этого слайса (протокол 7, но без
этих роутов), ответит на них `404` ⇒ control plane увидит `not_found`. Поэтому
control plane и пул исполнителей обновляются **вместе** — то же правило, что и для
остальных возможностей протокола (ADR-077, «операционные следствия»).

Пример ответа `GET /capabilities` (исполнитель с потолком 30 мин и буфером 32 МиБ):

```json
{
  "protocol": 10,
  "toolchain": {
    "git": "git version 2.39.2",
    "rg": "ripgrep 14.1.0",
    "sh": "sh 5.2",
    "bash": "GNU bash, version 5.2.15(1)-release",
    "python3": "Python 3.12.3"
  },
  "os": "linux",
  "arch": "x64",
  "node": "v22.11.0",
  "features": {
    "background": true,
    "secrets": true,
    "mcpAttachments": true,
    "sshAgent": true,
    "secretsSpawn": true,
    "fs": true,
    "pty": true,
    "backgroundRetime": true
  },
  "limits": { "timeoutMs": 86400000, "maxOutputBytes": 33554432 }
}
```

- **FS-роуты (`/fs/*`, протокол **7**, ADR-135 Ф1)** — тот же bearer-токен, что и
  у команд; тело `{ path, cwd? }`, где `path` обязателен (непустая строка без NUL).
  **Семантика `cwd`:** относительный `path` резолвится от `cwd`, а сам `cwd` проходит
  **тот же** containment, что и `cwd` команды (`resolveContainedCwd` — внутри workspace
  исполнителя, симлинк-aware); `cwd` вне workspace → `400 cwd_outside_workspace`.
  **Абсолютный `path` разрешён** — тот же уровень доверия, что у shell-команд:
  исполнитель исполняет произвольные команды в своём окружении, а внешние пути
  отфильтрованы permission-слоем в control plane (`external_directory` → ask/deny).
  Ошибки — **типизированные причины**: `404 not_found` (пути нет), `400 not_directory`
  (путь есть, но это не каталог), `403 permission` (нет доступа), `400 unresolvable`
  (битый симлинк/цикл/ошибка ФС — fail-closed), `400 invalid_request` (невалидное тело).
- **Поле `limits` — аддитивное** (появилось в протоколе **6**, в **7** не изменилось): эффективные потолки
  исполнителя — таймаут команды (`timeoutMs`, мс; дефолт — сутки, `86400000`) и буфер вывода
  (`maxOutputBytes`).
  Значения берутся из env исполнителя (`SYNTH_EXECUTOR_MAX_TIMEOUT_MS`,
  `SYNTH_EXECUTOR_MAX_OUTPUT_BYTES`). Старый control plane поле просто не читает
  (лишнее поле в ответе), а **у старого исполнителя поля нет — это норма**, не
  ошибка: тогда лимиты пула неизвестны (`undefined`), и клиент работает как прежде.
  Разбор на клиенте **терпимый**: нечисловое или неположительное значение
  игнорируется (тихий неверный лимит хуже отсутствия лимита).
- Тело `/exec` — проекция `ExecRequest`
  (`packages/core/src/execution/ports/execution-port.ts`) **без** поля `signal`:
  отмена передаётся разрывом HTTP-запроса, а не полем запроса.
- Тело ошибки **зеркалит `ExecutionError`**:
  `reason` (`timeout`/`aborted`/`spawn_failed`/`nonzero_exit`/`max_output`), `code`,
  `message`, частичные `stdout`/`stderr`, `killed`, `signal`, `truncated`,
  `durationMs` — клиент восстанавливает типизированную ошибку, не разбирая текст
  (тексты ошибок тулов — контракт, их переписывать нельзя).
- **Отмена:** разрыв HTTP-запроса → `AbortSignal` на сервере → `SIGTERM` **группе
  процессов** команды (через 5 с — `SIGKILL`), потомков не остаётся.
  Семантика «Стоп» (ADR-005) сохраняется: клиентский `AbortSignal` доезжает до
  исполнителя тем же эффектом, что и в inline-режиме.
- **Версия протокола — 10** (было 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10): добавлены MCP-эндпоинты (v2),
  фоновые процессы (v3), **секреты вызова** (v4, ADR-077 «Обновлено 2026-10-26», (б)),
  **вложения MCP-результата** (v5, ADR-115: `attachments[]` в `POST /mcp/call`,
  признак `features.mcpAttachments`), **ssh-агент + секреты в фоне** (v6, PROP-124 §2/§7:
  поле `mode` у секрета вызова + признаки `features.sshAgent`/`features.secretsSpawn`),
  **FS-операции** (v7, ADR-135 Ф1/Ф2a/Ф2b/Ф3a/Ф3b: `POST /fs/stat`, `POST /fs/realpath`, `POST /fs/list`,
  `POST /fs/read-text`, `POST /fs/sniff`, `POST /fs/read-bytes`, `POST /fs/read-raw`,
  `POST /fs/write-file`,
  `POST /fs/mkdir`, `POST /fs/remove`, `POST /fs/rename`, `POST /fs/download`,
  `PUT /fs/upload`, `POST /fs/hash`
  + признак `features.fs`), **PTY-сессии** (v8, план терминалов Ф2a: `POST /pty/open`,
  `POST /pty/:id/input`, `POST /pty/:id/resize`, `POST /pty/:id/close`,
  `GET /pty/:id/status`, `GET /pty/:id/stream` + признак `features.pty`) и **проба
  переднего плана PTY** (v9: `GET /pty/:id/foreground`; версия повышена — это новый
  маршрут, исполнитель 8 его не знает, и клиент не заводит метод `inspect` у хэндла
  такого адреса: «не умеет» отличимо от «проба не удалась», терминал работает как
  раньше), **перестановка таймаута фонового процесса** (v10: `POST /exec/:processId/timeout`
  + признак `features.backgroundRetime`, ADR-145).
  Старый исполнитель их не знает ⇒ **control plane и
  исполнитель обязаны быть одной версии** (см. «Операционные следствия» в
  [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md)).
- **PTY-сессии — только с протоколом 8 (требование, а не деградация).**
  Исполнитель объявляет `features.pty: true`; control plane **не выбирает** адрес без
  этого признака для терминала, а пул без такого адреса даёт отказ ⇒ **fail-closed**:
  тихого возврата к терминалу в control plane нет (терминал живёт там же, где
  toolchain и рабочий каталог). Старый исполнитель (≤ 7) продолжает работать для
  команд и FS-операций — требование касается только терминала.
  Сам контур выключается оператором (`SYNTH_EXECUTOR_PTY=0`) — тогда все PTY-роуты
  отвечают `501 pty_unsupported`, а `features.pty` не объявляется.
- **FS-операции — только с протоколом 7 (требование, а не деградация).**
  Исполнитель объявляет `features.fs: true`; control plane **не выбирает** адрес без
  этого признака для файловых тулов, а пул без такого адреса даёт отказ
  `ExecutionFsUnavailableError` ⇒ **fail-closed**: тихого возврата к чтению ФС в
  control plane нет (рабочий каталог в split-топологии живёт на исполнителе).
  Старый исполнитель (≤ 6) продолжает работать для команд — требование касается
  только файловых операций.
- **Вложения MCP-результата — только с протоколом 5 (деградация, а не отказ).**
  `POST /mcp/call` отдаёт аддитивное `attachments[]`: нетекстовые блоки
  (`image`/`audio`/`resource.blob`) в base64 **без** `data:`-префикса, поля
  `{mime, base64, name?}`. Транспортные капы — 25 МиБ на файл и 20 МиБ на вызов
  (битый base64, пустой блок и превышение капа пропускаются — вызов не падает);
  при `isError: true` вложения **не собираются** (в контекст не тащим мусор сбоя).
  Байты в blob пишет **только control plane** — `McpManager` грузит их через
  `AttachmentService` и отдаёт модели штатным швом `ToolResult.attachments`
  (тот же, что у `web_fetch({include_media})`), исполнитель про хранилище не знает.
  Исполнитель протокола ≤ 4 поля не отдаёт — результат остаётся **текстовым**,
  вызов не падает: поле аддитивное, версию для этого не проверяют (в отличие от
  `features.background`/`features.secrets`, где нужен отказ, а не деградация).
  Разбор — `packages/core/src/engine/mcp/executor-mcp-client.ts`,
  `McpManager` (`engine/mcp/manager.ts`).
- **Фоновые процессы — только с протоколом версии 3.** Ручкопожатие
  (`GET /capabilities`) отдаёт `features: { background: true }`; control plane
  **требует** этот признак (и версию ≥ 3), чтобы запускать фоновые процессы:
  - адрес без `features.background` в кандидаты на фоновый запуск **не
    попадает** (как адрес без нужного бинаря);
  - если в пуле нет ни одного адреса с фоновыми процессами — отказ
    `EBACKGROUND` (`EXECUTION_BACKGROUND_UNSUPPORTED_CODE`), который control plane
    показывает как `background_unsupported` (`process.background_unsupported` —
    тот же текст, что и для порта без `spawnBackground`);
  - синхронные команды (`POST /exec`) от старого исполнителя работать
    продолжают — требование касается только фонового запуска.

### 4.2.1. MCP-хостинг исполнителя (шаги B1+B2)

В split-топологии control plane тонкий (в образе `synth-backend` нет Chromium и
tier-4 MCP-серверов), а браузерные инструменты нужны агенту. Поэтому **хостит**
MCP-серверы исполнитель — у него и toolchain, и Chromium.

- **Конфигурация — env** `SYNTH_EXECUTOR_MCP_SERVERS`: JSON-массив описаний
  `[{"name":"playwright-mcp","command":"playwright-mcp","args":["--headless","--no-sandbox","--executable-path","/opt/synth/browser/chrome"],"env":{}}]`.
  Разбор **строгий** (невалидный JSON/запись — ошибка старта, fail-closed);
  **пустая строка — «серверов нет»** (так отключается дефолт образа). `env`
  сервера может содержать токены — они не логируются, не отдаются в
  ответах и вычищаются из текстов ошибок. Сама переменная убирается из
  `process.env` после разбора (`scrubExecutorMcpServers`) — иначе токены утекли бы
  в окружение агентских команд.
- **MCP-клиент — тот же SDK и те же лимиты, что в core**
  (`@modelcontextprotocol/sdk`, `StdioClientTransport`): connect 60 c, вызов
  инструмента 120 c, усечение результата до 30 000 символов, circuit breaker
  (5 ошибок → 60 c). Свой MCP-клиент не пишется.
- **Вложения результата (протокол 5, ADR-115).** Нетекстовые блоки (`image`/`audio`/
  `resource.blob`) отдаются полем `attachments[]` в `POST /mcp/call` — base64 **без**
  `data:`-префикса, `{mime, base64, name?}`; капы транспорта — 25 МиБ на файл и 20 МиБ на
  вызов, при `isError` вложения не собираются. Правила разбора — **как в core-клиенте**
  (`collectMcpContent`: битый base64/пустой блок/превышение капа пропускаются, вызов не
  падает); расхождение ловится тестами обеих сторон. В blob их пишет только control plane.
- **Жизненный цикл — ленивый:** сервер поднимается при первом обращении
  (`GET /mcp/tools` — все серверы, `POST /mcp/call` — нужный). Неудачный старт
  не ломает исполнитель: сервер получает статус `down` с причиной, а
  следующее обращение его переподнимает. При остановке исполнителя MCP-серверы
  закрываются — дочерние процессы (и Chromium) не остаются жить.
- **Граница шагов.** **B1** — серверная часть исполнителя (см. выше). **B2 — реализована**:
  control plane подключается к MCP-серверам исполнителя источником `ExecutorMcpSource`
  (`packages/core/src/engine/mcp/executor-mcp-source.ts`) и транспортом
  `executor-mcp-client.ts`; `attachExecutorMcpSource(...)` в `packages/core/src/server/app/deps.ts`
  добавляет их в `McpManager` при `execution.mode=remote`, тулы регистрируются с префиксом
  `{serverName}_{toolName}`. Проверка — юнит-тесты источника/транспорта и e2e
  `packages/core/src/engine/mcp/executor-mcp.e2e.test.ts` (гейт по env
  `SYNTH_TEST_EXECUTOR_MCP_URL`/`SYNTH_TEST_EXECUTOR_MCP_TOKEN`, как контрактный suite хранения).
- **Playwright MCP:** `playwright-mcp` по умолчанию ищет Google Chrome, которого в
  образе нет ⇒ `--executable-path /opt/synth/browser/chrome` (стабильный симлинк
  tier 3 на фактический `chromium-<ревизия>/chrome-linux64/chrome`), плюс
  `--headless` и `--no-sandbox` (контейнер по умолчанию под root). Дефолт задан
  **только** во flavor'ах с браузером (`browser`/`full`); проверено в контейнере:
  `/mcp/servers` → `up`, 25 инструментов, DOM рендерится. Детали — [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md) п. 9.

### 4.2.2. Секреты вызова и доверие git (протокол 4; режим доставки и фон — протокол 6)

Секреты вызова — **аддитивное** поле `secrets[]` в `POST /exec`
(`{ kind: 'ssh-key', privateKey, passphrase?, mode? }`). Control plane передаёт
приватный SSH-ключ **значением**: путь к файлу в control plane в контейнере
исполнителя не существует, поэтому прописать его в `GIT_SSH_COMMAND` нельзя.

- **Материализация — на исполнителе** (`packages/executor/src/secrets.ts`): временный
  каталог `0700` (`mkdtemp`, префикс `synth-ssh-`), ключ `0600`, askpass `0700`
  (при passphrase — `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` +
  `NumberOfPasswordPrompts=1`). Реализация — **общая** с control plane
  (`createSshEnv`, `packages/core/src/git/ssh-env.ts`): дублировать её нельзя.
- **Удаление — всегда:** успех, ошибка команды, таймаут, отмена. Плюс **sweep**
  осиротевших каталогов `synth-ssh-*` при старте процесса
  (`sweepStaleSshDirs`, TTL час) — прерванный процесс мог не дойти до `finally`.
- **Пределы:** максимум 4 записи на вызов, `kind === 'ssh-key'`, `privateKey` —
  непустая строка до 16 КиБ, `passphrase` — строка до 4 КиБ; иначе —
  `400 invalid_request`. Молчаливый пропуск означал бы, что команда выполнится
  **без** ключа, а операция упадёт с невнятной ошибкой аутентификации.
- **Значения не логируются и не возвращаются** в ответе (ни в успехе, ни в
  ошибке); в `/capabilities` их нет.
- **Доверие git (CA) — конфигурация исполнителя**, а не секрет вызова: env
  `SYNTH_EXECUTOR_TLS_CA_FILE` (путь к файлу CA в окружении исполнителя;
  задан, но файл не читается — **ошибка старта**, fail-closed). Исполнитель
  добавляет в окружение вызова env-канал git ≥ 2.31:
  `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.sslCAInfo`,
  `GIT_CONFIG_VALUE_0=<путь>`. Порядок наложения окружения:
  `env` вызова → CA-тройка `GIT_CONFIG_*` → env секрета (перекрывает всё).

#### Режим доставки секрета — `mode` (`git` | `agent`, протокол 6, PROP-124 §2)

У секрета вызова появилось **аддитивное** поле `mode` — режим доставки ключа:

| `mode` | Что делает точка исполнения | Окружение вызова |
|---|---|---|
| `git` (по умолчанию) | ключ файлом `0600` в каталоге `0700`; ключ живёт на диске весь вызов | `GIT_SSH_COMMAND` (`IdentitiesOnly=yes`) |
| `agent` | **эфемерный `ssh-agent`**: `ssh-agent -a <dir>/agent.sock`, `ssh-add <key>`, затем **приватный ключ и askpass-скрипт удаляются с диска** — материал остаётся только в памяти агента | `SSH_AUTH_SOCK` (+ `SSH_AGENT_PID`); `GIT_SSH_COMMAND` **не ставится** (`IdentitiesOnly=yes` несовместим с agent-идентичностями) |

- **Разбор — строгий:** неизвестное значение `mode` → `400 invalid_request`. Молчаливый
  фоллбек в `git`-режим означал бы, что команда выполнится без `SSH_AUTH_SOCK`
  (тихий сбой аутентификации).
- **Признак поддержки — `features.sshAgent: true`** в `GET /capabilities` (и версия
  протокола ≥ 6). Исполнитель протокола ≤ 5 поля `mode` не знает ⇒ агентный режим ему
  недоступен; control plane такой адрес **не выбирает** (тихого фоллбека в `git`-режим
  нет: процесс не должен пойти без `SSH_AUTH_SOCK`).
- **Git-путь не меняется:** `mode: 'git'` по умолчанию — ключ файлом + `GIT_SSH_COMMAND`.
- **Владелец каталога материала.** В режиме `agent` в каталог пишется `owner.pid` (pid
  процесса, создавшего агента, и время старта из `/proc/<pid>/stat` — best-effort).

#### Секреты вызова в фоновом запуске (протокол 6, PROP-124 §7)

`POST /exec/spawn` принимает `secrets[]` — **на тех же условиях**, что `POST /exec`:
тот же разбор (`parseExecSecrets`), те же лимиты (максимум 4 записи, `kind === 'ssh-key'`,
`privateKey` до 16 КиБ, `passphrase` до 4 КиБ, `mode` — `git`/`agent`), то же значение
(не путь). Материал готовится **у исполнителя** и гасится **вместе с процессом**: выход,
`stop()`, таймаут, остановка исполнителя.

- **Признак поддержки — `features.secretsSpawn: true`** в `GET /capabilities` (только
  явный: у старого исполнителя протокола 6 его нет). Такой адрес **не попадает** в
  кандидаты на фоновый запуск с секретами; если в пуле нет ни одного такого адреса —
  **отказ**, тихого фоллбека нет: процесс не должен пойти без ключа.
- **Агентный режим в фоне** (`mode: 'agent'`) требует **обоих** признаков:
  `features.secretsSpawn` **и** `features.sshAgent` (иначе агент в фоне не поднять).

#### Уборка SSH-материала (reaper)

Уборка осиротевших каталогов `synth-ssh-*` — **одна реализация в core**
(`packages/core/src/execution/ssh-sweep.ts`): и control plane (inline), и исполнитель
(remote) зовут её (исполнитель делегирует точечным runtime-импортом core).

- **Критерий — «жив ли владелец», а не «жив ли агент».** В режиме `agent` в каталоге
  лежит `owner.pid`:
  - владелец **мёртв** (или его pid переиспользован — не совпало время старта) → агент
    осиротел: его гасят (`SIGTERM` → `SIGKILL`), каталог убирают — **даже если агент ещё
    жив** (он всё равно никому не нужен);
  - владелец **жив** → каталог **не трогают никогда**: длинный фоновый прогон не должен
    терять ключ из-за «старости» каталога.
- Каталоги **без** владельца (git-режим, каталоги прошлых версий) — прежнее поведение:
  живой агент не трогают, остальное убирают по возрасту (TTL час).
- **Периодический reaper** — таймер `unref` раз в **10 минут** (`SSH_SWEEP_INTERVAL_MS`),
  первая уборка — сразу при старте процесса (`immediate: true`): каталоги, оставшиеся от
  жёстко убитого запуска, убираются без ожидания первого тика. В control plane reaper
  поднимается **лениво** — тем же кодом, который материализует секреты
  (`ensureSshSweepStarted`, `execution/secret-env.ts`).

### 4.2.3. PTY-сессии исполнителя (протокол 8; проба переднего плана — протокол 9)

Псевдотерминал живёт **на исполнителе**: там, где есть toolchain и рабочий
каталог проекта. В split-топологии control plane тонкий, поэтому терминал
управляется по проводу: control plane открывает сессию, пишет ввод, читает
вывод.

- **Сервис — `PtyService`** (`packages/executor/src/pty-service.ts`): реестр
  сессий **в памяти** процесса исполнителя (у исполнителя нет каталога данных
  инстанса — после рестарта терминалы не переживают, это ожидаемо).
- **Запуск — общий код core**: исполнитель подключается к core точечным
  динамическим `import()` и открывает сессию через `InlineExecutionPort.openPty`
  → `getPtyProvider()` → нативный модуль. Собственного `spawn` у исполнителя
  **нет** (иначе remote и inline разошлись бы по семантике терминала); тем же
  кодом core сделаны окружение сессии (`TERM`/`COLORTERM`, очистка ambient) и
  закрытие (`SIGTERM` группе → 1 с → `SIGKILL`).
- **Containment `cwd`** — тот же `resolveContainedCwd`, что у команд: терминал
  вне workspace не заводится (`400 cwd_outside_workspace`).
- **Идемпотентность открытия** — по `id`: повторный `POST /pty/open` с тем же
  `id` возвращает ту же сессию (`200`, `created: false`) — терминал второй раз
  не заводится. Умершая сессия с тем же `id` **заменяется** новой.
- **Вывод — кадрами с номерами**: у каждого кадра свой `seq` (монотонный),
  склейка окном **10–15 мс** (иначе поток терминала упирается в тысячи мелких
  HTTP-кадров в секунду). Буфер повтора — **256 КиБ**: клиент, переподключившийся
  к потоку, дочитывает вывод с места обрыва (`GET /pty/:id/stream?since=`).
- **Keepalive потока (обязателен).** Поток `GET /pty/:id/stream` шлёт
  NDJSON-строку `{"hb":1}` раз в **15 с** (`PTY_STREAM_HEARTBEAT_MS`), пока
  поток открыт. Таймер `unref` и снимается при закрытии потока (выход PTY,
  abort запроса, отмена чтения, ошибка постановки в поток). Heartbeat — **не
  кадр вывода**: `seq` не увеличивает, буфер повтора и `lastSeq` не трогает,
  клиент (`RemotePtyClient._handleLine`) его пропускает. Зачем: core читает
  поток через egress-слой; раньше это был глобальный `Agent` с дефолтным
  `bodyTimeout` **300 с** — молчащий терминал не шлёт ни байта, через 5 минут
  undici абортил чтение тела, `RemotePtyClient._readLoop` уходил в `finally`
  и слал `onExit({ signal: 'stream_lost' })`, а сервис терминалов помечал
  живой терминал завершённым. Сейчас поток идёт `egressFetchLong` (undici
  `headersTimeout`/`bodyTimeout` отключены, см. §4.2), но heartbeat
  остаётся как признак живости и страховка от промежуточных прокси. Поток
  UI←backend имеет свой heartbeat (15 с,
  `packages/core/src/server/routes/terminals.ts`).
- **Лимит живых сессий** — `SYNTH_EXECUTOR_PTY_MAX` (по умолчанию **4**):
  превышение → `429 pty_limit`. Закрытые сессии слот не занимают.
- **Idle-reaper** — сессия, которая давно не использовалась, закрывается:
  таймер `unref`, порог `SYNTH_EXECUTOR_PTY_IDLE_MS` (по умолчанию **2 дня**).
  Таймер не держит процесс исполнителя.
- **Потолок ввода** — `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` (по умолчанию
  **16 КиБ**): ввод больше потолка → `413 payload_too_large` (тело уже пришло —
  обрезать keystroke'и нельзя).
- **Остановка исполнителя** закрывает все терминалы (`dispose()`) — зомби-процессов
  не остаётся.
- **Передний план — факт, а не эвристика (протокол 9).** `GET /pty/:id/foreground`
  отвечает `{ foreground }`: `isShell: true` — в фокусе оболочка (можно вставлять
  команду), `isShell: false` + `command` — работает другая программа
  (`ssh`/`vim`/`top`/`tmux`). Источник факта — `inspectForeground`
  (`packages/core/src/execution/pty/foreground.ts`): `/proc/<shellPid>/stat`, поле 8
  (`tpgid`; разбор после **последней** `)` — `comm` может содержать пробелы и скобки),
  затем поиск процесса с `pgrp == tpgid`; нет `/proc` (macOS) — `ps -o tpgid= -p <pid>`
  и `ps -eo pgid=,comm=`, сравнение в JS. Любая ошибка → `null` (fail-open: вызывающий
  решает сам). Хэндл core кэширует результат **250 мс** и склеивает одновременные
  вызовы; после `close()` — `null`. По этому факту сервис терминалов решает, разрешать
  ли пути вне каталога в ssh-сессиях и запускать ли обёрнутую команду поверх
  полноэкранного приложения.
- **Совместимость пробы.** Маршрут появился в протоколе **9**: исполнитель 8 его не
  знает, поэтому клиент control plane передаёт `supportsForeground` только при
  `protocol >= 9`, и хэндл такого адреса **не имеет** метода `inspect` (контракт порта:
  нет метода — не умеет). Открытие терминала версией не блокируется — деградация без
  отказа.

| Env | По умолчанию | Назначение |
|---|---|---|
| `SYNTH_EXECUTOR_PTY` | `1` | контур PTY включён (`0` → все PTY-роуты отвечают `501 pty_unsupported`) |
| `SYNTH_EXECUTOR_PTY_MAX` | `4` | лимит **живых** PTY-сессий |
| `SYNTH_EXECUTOR_PTY_IDLE_MS` | `172800000` | порог простоя сессии, мс (2 дня) — idle-reaper |
| `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` | `16384` | потолок тела ввода терминала, байт |

**Коды причин PTY** (в теле ошибки — `reason` + `code`):

| `reason` | HTTP | `code` | Когда |
|---|---|---|---|
| `pty_unsupported` | `501` | `EPTY` | контур выключен или нативный модуль терминала не загрузился |
| `pty_not_found` | `404` | `ENOPTY` | сессии нет (или она завершена) |
| `pty_limit` | `429` | `ELIMIT` | превышен лимит живых сессий |
| `cwd_outside_workspace` | `400` | `EWORKSPACE` | `cwd` вне workspace исполнителя |
| `payload_too_large` | `413` | — | ввод больше потолка |
| `invalid_request` | `400` | — | невалидное тело / размер терминала вне диапазона |

### 4.2.4. Перестановка таймаута фонового процесса (протокол 10)

Зачем: при переводе блокирующего прогона в фон (`POST /api/v2/sessions/:id/background`,
ADR-111 §detach) foreground-таймаут хода больше не действует. Без перестановки
переведённый `npm run dev` умер бы через foreground-лимит (120 с), уже будучи
фоновым прогоном.

- **Маршрут** — `POST /exec/:processId/timeout`, тело `{ timeoutMs }` (целое
  `0…86 400 000`; `0` — снять таймаут, `> 0` — новый срок **от вызова**).
  Ответ `200 { ok: true }`; `400 invalid_request` — невалидное тело/диапазон;
  `404 not_found` — процесса нет, он уже завершён или останавливается
  (переставлять нечему; клиент трактует `404` как **no-op**, а не ошибку —
  гонка «detach уже после завершения» штатная).
- **Признак** — `features.backgroundRetime` в `GET /capabilities` (протокол 10).
  Клиент передаёт признак в хэндл: `RemoteBackgroundHandle.retime` **появляется
  только при нём**. Исполнитель протокола ≤ 9 маршрута не знает — адрес не
  выбирается для перевода прогона в фон, а control plane **отклоняет** detach
  (`DETACH_FAILED`), а не оставляет прежний foreground-срок: «тихо» перевести
  процесс означало бы убить его по чужому лимиту.
- **Контракт порта** — `ExecBackgroundProcess.retime?(timeoutMs)`: отсчёт от
  вызова, после завершения процесса — no-op, **отсутствие метода** = «переставлять
  нельзя». Inline-реализация поддерживает всегда; деградация — только для
  старого удалённого исполнителя.
- **Порядок в detach** (control plane, `engine/tools/shell-detachable.ts`):
  `retime(0)` **до** `ProcessService.adopt`; при отказе `adopt`
  (`BackgroundLimitExceededError`) исходный срок **восстанавливается**
  (`retime(timeoutMs)`) и прогон продолжается в foreground. Снятый таймаут не
  возвращает «безлимитность» фоновому прогону: лимит фонового режима (сутки)
  действует как обычно.

### 4.3. Пул адресов, отказ и параллелизм

- **Адреса — список** (`execution.remote.url`): клиент выбирает адрес **по кругу**;
  при ошибке соединения пробует следующий.
- **Все адреса недоступны** → поведение по `execution.remote.failMode`: `fail`
  (fail-closed, по умолчанию) либо `inline-fallback` (явная настройка; backend
  исполняет команду сам — см. §4.5).
- **Лимит одновременных вызовов** — `execution.remote.concurrency`: превышение →
  очередь с ожиданием; время ожидания измеряется метрикой
  `synth_executor_wait_seconds` (см. §9).
- **Потолок пула (`limits`) — минимум по ответившим адресам, но только если он
  известен целиком.** Команда может уйти на любой адрес пула, поэтому потолок пула —
  наименьший из объявленных (`RemoteExecutionPort.poolLimits()`,
  `packages/executor/src/client.ts`). Адрес, который **не ответил** на
  `/capabilities`, в расчёт не входит (его состав и лимиты неизвестны). Но если
  среди **ответивших** есть адрес **без** `limits` (старый исполнитель), потолок
  пула **неизвестен** ⇒ лимиты пула не объявляются (`undefined`), а не считаются
  «по известным»: иначе control plane поверит в 600 c, а команда уйдёт на старый
  адрес и будет убита по его потолку (120 c).

### 4.4. Способы размещения в Kubernetes

| Способ | Как выглядит | RBAC | Изоляция | Стоимость | HA | Оценка |
|---|---|---|---|---|---|---|
| **(а) Статический пул Deployment + очередь в backend** | `Deployment` `executor.replicaCount` реплик + `Service`; backend держит очередь и лимит `execution.remote.concurrency` | Не нужен (backend не управляет pod'ами) | На уровне pod'а (podSecurityContext, seccomp, resources) | Дёшево: фиксированный набор pod'ов, запуск при старте чарта | Да — несколько реплик за Service, отказ одного pod'а не влияет | **Рекомендуется для первой версии** — нет RBAC-эскалации у backend'а, нет CRD, масштабируется горизонтально, поведение предсказуемо |
| **(б) Job на сессию (TTL)** | На сессию/задачу — `Job` с `ttlSecondsAfterFinished`; backend создаёт через API | Нужен `Role` на `batch/jobs` (create/get/delete) у backend'а | Лучше (отдельный pod на задачу, чистится по TTL) | Дорого: pod + scheduling на каждую сессию; холодный старт на каждый запуск | Ограниченная: упавший Job не перезапустится (ttl) | Не рекомендуется сейчас: требует RBAC-эскалации у control plane, медленный cold start, сложная очистка |
| **(в) CRD-оператор** | Свой CRD `ExecutorPool` + оператор, решающий lifecycle | Нужен `Role` на CRD + оператор в кластере | Лучше всех (оператор может творить namespaces, квоты, поды) | Очень дорого: отдельный сервис в кластере, CRD, версионирование API | Да (оператор — HA-компонент) | Оставить на будущее: нужен отдельный релизный цикл и свой AD; перебор для первой версии |

**Рекомендация — (а).** Обоснование: у backend'а сейчас **нет** `Role`/`RoleBinding` (в чарте создаются
только ServiceAccount'ы — `charts/synth/templates/serviceaccount.yaml`), и выдавать control plane
право создавать pod'ы — заметное расширение поверхности. Статический пул не требует прав создания
pod'ов вовсе, не требует CRD и не добавляет в кластер новый контроллер. Способы (б) и (в) оставлены
как эволюция (вопросы — в §12).

### 4.5. Жизненный цикл

- **Spawn.** В split-режиме worker'ы **статические** и поднимаются вместе с чартом (вариант (а));
  «ленивый spawn на сессию» в нём не нужен — задержки холодного старта нет. В вариантах (б)/(в)
  spawn ленивый: pod создаётся на первый exec-вызов сессии.
- **Idle-timeout.** Worker без активных вызовов завершает работу по простою; в статическом пуле это
  не «убить pod», а снять нагрузку (`executor.replicaCount` — постоянный ресурс; idle-timeout
  применяется к вариантам с динамическими pod'ами). Внутри worker'а — лимит простоя контейнера.
- **Max-lifetime.** Максимальное время жизни экземпляра исполнителя (для динамических pod'ов — TTL).
- **Graceful kill.** По завершении сессии/очереди: сначала SIGTERM, затем SIGKILL по таймауту; активные
  exec-вызовы получают статус «прервано» (не «упало»).
- **Лимиты вывода.** Единые для обеих топологий: обрезка `MAX_OUTPUT_LENGTH = 100_000` и `maxBuffer 10 МБ`
  (`packages/core/src/engine/tools/shell.ts`); для git — `MAX_GIT_OUTPUT = 20_000`
  (`packages/core/src/engine/tools/git.ts`); для `rg` — 200 строк
  (`packages/core/src/engine/tools/search.ts`). В remote-режиме лимит применяется **на стороне
  исполнителя** (он владеет буфером) и дублируется на клиенте (защита от обхода лимита через прямой
  exec-API).
- **Рестарт backend'а (exit 75).** Живые exec-вызовы **не выживают**: backend уходит через graceful
  shutdown (`packages/core/src/server/restart.ts`), активные HTTP-вызовы к исполнителю обрываются,
  команды в worker'ах остаются выполняться до их таймаута — их результат никому не доставится.
  Следствие: restart в remote-режиме должен быть **менее частым**; либо — принудительное завершение
  вызовов на исполнителе по сигналу (отдельный endpoint отмены, см. §12).
- **Падение исполнителя.** Поведение определяется `execution.remote.failMode`: `fail` (дефолт) — вызов
  возвращает явную ошибку «исполнитель недоступен», инструмент помечается недоступным с причиной
  (по аналогии с `unavailable(dependency)`,
  `packages/core/src/engine/permission/availability.ts`); `inline-fallback` — backend выполняет
  команду сам.
- **Очистка orphan-процессов.** Процессы, оставшиеся после падения исполнителя, — в зоне K8s
  (kubelet дочищает контейнер после смерти pod'а) и в зоне worker'а (собственный reaper: при старте
  worker убивает процессы предыдущего экземпляра, если они пережили перезапуск; `execute_shell` уже
  убивает **группу процессов** по SIGTERM при «Стопе», `packages/core/src/engine/tools/shell.ts`).
- **Интерактивность.** PTY/attach-режим — вне объёма этой версии (референс — ADR-132
  «UI-терминал»); exec-API — только неинтерактивные команды.

---

## 5. Доверенная граница backend → исполнитель

Граница «control plane → исполнитель» — **граница доверия**, и она строится по образцу
[ADR-099](./arch_decisions/adr-099-egress-tls-trust.md) и [ADR-052](./arch_decisions/adr-052-public-api-platform.md).

- **TLS.** Общий транспорт исходящих вызовов — `egressFetch` (`packages/core/src/security/tls.ts`),
  глобальный undici-диспетчер, `initTlsTrust` при старте (`packages/core/src/security/tls.ts`).
  Для исполнителя и provisioner'а — `egressFetchLong` (`packages/core/src/security/egress-request.ts`):
  тот же транспорт доверия/прокси, но undici `headersTimeout`/`bodyTimeout` отключены (`0`) —
  долгие `/exec` и `/v1/pools` ограничивает только `AbortSignal` клиента.
  Подсистема **не создаёт** собственных
  HTTP-агентов и не полагается на `NODE_EXTRA_CA_CERTS` как на конфигурацию (инвариант 22).
  Доверие к сертификату исполнителя — секция `security.tls` + per-host mapping для его адреса
  (ADR-099); CA-материалы — в Secret, в config.yaml попадают только пути
  (`charts/synth/values.yaml:332` — комментарий «в config.yaml попадают ТОЛЬКО пути внутри контейнера»).
- **Аутентификация.** Статический токен `synth_exec_…` — по образцу service-key
  (`packages/core/src/storage/service-api-key-store.ts`): хранится в Secret, в конфиг/ConfigMap
  не попадает (инвариант 13); передаётся как bearer-заголовок. Значение токена берётся
  **только из Secret/файла** (`execution.remote.tokenSecret` — путь/ссылка, а не значение);
  сравнение — **timing-safe**, без корректного токена — **401**. Опционально — **mTLS**
  (клиентский сертификат из того же `security.tls`).
- **Containment на стороне исполнителя.** Исполнитель **сам** проверяет `cwd`: переданный
  каталог обязан лежать внутри его workspace-корня (симлинк-aware — по образцу
  `resolveRepoCwd`/`isInsideReal` в git-тулах,
  `packages/core/src/engine/tools/git.ts`, `packages/core/src/engine/tools/path-utils.ts`);
  выход за пределы → ошибка. Это **доверительная граница**, а не косметика: без неё
  удалённый порт превращается в выполнение команд в произвольном каталоге.
- **Рукопожатие (`GET /capabilities`).** Клиент узнаёт версию протокола (`protocol: 10`) и
  состав toolchain'а (`git`/`rg`/`sh`/`bash`/`python3`), ОС и архитектуру. Это источник правды для
  детекта внешних зависимостей в split-режиме (ADR-078): backend не должен считать
  `git`/`rg`/`bash` доступными там, где их нет. Версия протокола — **контракт совместимости**:
  исполнитель версии 1 не знает MCP-эндпоинтов, версии 2 — фоновых процессов, версии 3 —
  секретов вызова, версии 4 — вложений MCP-результата, версии 5 — режима `agent` у секрета
  и секретов в фоновом запуске (§4.2), версии 6 — FS-операций, версии 7 — PTY-сессий,
  версии 8 — пробы переднего плана PTY (`GET /pty/:id/foreground`, протокол 9), версии 9 —
  перестановки таймаута фонового процесса (`POST /exec/:id/timeout`, протокол 10),
  поэтому control plane и пул исполнителей обязаны обновляться вместе (ADR-077,
  операционные следствия шага A).
  Поле `features` — **аддитивное**: `background: true` означает, что исполнитель умеет
  `/exec/spawn` (фоновые процессы, ADR-077 шаг 7c), `secrets: true` — что принимает
  `secrets[]` в `POST /exec` (протокол 4, см. §4.2.2), `mcpAttachments: true` — что отдаёт
  вложения MCP-результата в `POST /mcp/call` (протокол 5, ADR-115), `sshAgent: true` — что
  умеет материализовать секрет в режиме `agent` (протокол 6, PROP-124 §2), `secretsSpawn: true`
  — что принимает `secrets[]` в `POST /exec/spawn` (протокол 6, PROP-124 §7), `fs: true` —
  что умеет FS-операции (`/fs/stat`, `/fs/realpath`, `/fs/list`, `/fs/read-text`, `/fs/sniff`,
  `/fs/read-bytes`, `/fs/read-raw`, `/fs/write-file`, `/fs/mkdir`, `/fs/remove`, `/fs/rename`,
  `/fs/download`, `/fs/upload`, `/fs/hash`,
  протокол 7, ADR-135 Ф1/Ф2a/Ф2b/Ф3a/Ф3b), `pty: true` — что умеет PTY-сессии
  (`/pty/open`, `/pty/:id/input`, `/pty/:id/resize`, `/pty/:id/close`, `/pty/:id/status`,
  `/pty/:id/stream`, протокол 8, план терминалов Ф2a; проба переднего плана
  `GET /pty/:id/foreground` — протокол 9), `backgroundRetime: true` — что умеет
  переставлять таймаут запущенного фонового процесса (`POST /exec/:id/timeout`,
  протокол 10) и отдаёт у хэндла метод `retime` (ADR-145).
- **Поле `limits` — тоже аддитивное** (§4.2): эффективные потолки исполнителя
  (таймаут команды и буфер вывода). Старый control plane его не читает; **у старого
  исполнителя поля нет — это норма**, тогда лимиты пула неизвестны. В смешанном пуле
  (есть адрес без `limits`) потолок пула **не объявляется вовсе** — см. §4.3.
- **Требование `features.secrets` (секреты вызова).** Control plane
  **требует** этот признак (и версию протокола ≥ 4), чтобы доставлять SSH-ключ:
  адрес без `features.secrets` в кандидаты на вызов с секретами **не попадает**
  (как адрес без нужного бинаря), а пул, в котором нет ни одного такого адреса, даёт
  отказ `ESECRETS` → команда **не выполняется** «без ключа». Синхронные команды без
  секретов от старого исполнителя работать продолжают — требование касается только
  вызовов с секретами.
- **Требование `features.background` (фоновые процессы).** Control plane
  **требует** этот признак (и версию протокола ≥ 3), чтобы запускать фоновые
  процессы: адрес без `features.background` в кандидаты на фоновый запуск **не
  попадает** (как адрес без нужного бинаря), а пул, в котором нет ни одного
  такого адреса, даёт отказ `EBACKGROUND` → `background_unsupported`
  (`process.background_unsupported` для модели). Синхронные команды от старого
  исполнителя работать продолжают — требование касается только фонового
  запуска.
- **`features.mcpAttachments` — признак, а не требование.** В отличие от
  `background`/`secrets`, control plane **не** отказывает адресу без этого
  признака: `attachments[]` в ответе `/mcp/call` — аддитивное поле. Исполнитель
  протокола ≤ 4 работает как прежде (результат только текстом), версию для
  деградации не проверяют: отказ означал бы, что MCP-тулы пропали из-за
  старого воркера, хотя вызов исправно исполняется.
- **Требования `features.sshAgent` и `features.secretsSpawn` (протокол 6).** Оба —
  **требования, а не деградация**: тихий фоллбек означал бы, что процесс пошёл **без
  ключа** (в `agent`-режиме — без `SSH_AUTH_SOCK`), а операция упала бы с невнятной
  ошибкой аутентификации. Адрес без `features.sshAgent` в кандидаты на вызов с
  секретом в режиме `agent` **не попадает**; адрес без `features.secretsSpawn` — в
  кандидаты на **фоновый** запуск с секретами **не попадает**. Если в пуле нет ни
  одного подходящего адреса — **отказ** (не тихий запуск без ключа). Синхронные
  команды без секретов и вызовы с секретами в `git`-режиме от старого исполнителя
  работать продолжают.
- **Требование `features.fs` (FS-операции, протокол 7).** Control plane **требует**
  этот признак, чтобы читать каталоги у исполнителя: адрес без `features.fs` в
  кандидаты на файловые операции **не попадает**, а пул без такого адреса даёт отказ
  `ExecutionFsUnavailableError`. Это **fail-closed**, а не деградация: тихий возврат
  к чтению ФС в control plane означал бы, что рабочий каталог читается не там, где
  агент работает (в split-топологии он живёт на исполнителе). Команды у старого
  исполнителя работать продолжают — требование касается только файловых операций.
- **Egress-политика.** Обращения backend'а к исполнителю проходят через политику встроенных
  инструментов (`egress.tools`, `packages/shared/src/config/types.ts`) — адрес исполнителя должен
  быть разрешён; `POST /api/v2/settings/egress/check` (ADR-099) — offline-проверка без запроса.
- **В исполнителе нет** LLM-ключей, OIDC-секретов, ключей API провайдеров и чужих workspace. В
  split-режиме образ worker'а собирается отдельно от образа backend'а — это и есть главный
  выигрыш топологии.
- **Политика `allowedProjects`/`scopes` к исполнителю не применяется** — исполнитель не является
  внешним сервисом с точки зрения публичного API; граница доверия здесь — сеть + токен + TLS.
- **Аудит.** Каждый exec-вызов логируется на backend'е (команда, `cwd`, длительность, исход) и на
  исполнителе; в журнал аудита (`{dataDir}/audit/`) попадает факт вызова, но **не** содержимое вывода
  (может содержать секреты).

---

## 6. Доступ к workspace

Workspace проекта (`project.workspace`, [ADR-075](./arch_decisions/adr-075-project-workspace-provisioning.md)) — то,
что делает split-топологию нетривиальной: backend и исполнитель должны видеть **одни и те же файлы**.

- **Кто владеет provisioning'ом** — backend, всегда: `resolveWorkspaceForLocalProject`
  (`packages/core/src/engine/workspace-provision.ts:47`), `validateManagedWorkspacePath`
  (`packages/core/src/engine/workspace-provision.ts:109`), `provisionManagedWorkspace`
  (`packages/core/src/engine/workspace-provision.ts:179`), единая точка `provisionWorkspace`
  (`packages/core/src/engine/workspace-provision.ts:232`). Исполнитель provisioning'ом не занимается.
- **Сейчас** workspace лежит на PVC backend'а (`charts/synth/templates/backend-deployment.yaml:176` —
  mount `data` → `/var/synth/data`); отдельного тома под workspace в чарте (до шага 7c) не было;
  `storage.workspacesRoot` по умолчанию пуст (`packages/shared/src/config/defaults.ts:25`), но
  `resolveWorkspacesRoot` даёт `{dataDir}/workspaces` (`packages/shared/src/config/resolve.ts:200`).
- **В split-режиме** нужен **общий том**: backend и все исполнители монтируют один и тот же каталог
  workspace. Требование — RWX-класс (NFS/CephFS и т.п.). **Шаг 7c закрыл это в чарте**: PVC данных
  backend'а по-прежнему RWO (`charts/synth/values.yaml:45`,
  `charts/synth/templates/backend-pvc.yaml:16`) и `replicaCount: 1` — «Хранилище JSON-файлы → НЕ
  масштабируется, всегда 1 реплика» (`charts/synth/values.yaml:11`), — но для workspace заведён
  отдельный том `executor.workspace.*` с `accessMode: ReadWriteMany` по умолчанию
  (`charts/synth/templates/executor-pvc.yaml:1`), который монтируется в backend и в пул по одному пути
  (`executor.workspace.mountPath`). Если в кластере нет RWX-класса — свой claim
  (`executor.workspace.existingClaim`).
- **Следствие для состояния**: файловая БД (JSON в `{dataDir}`) **не масштабируется** на несколько
  реплик backend'а — это отдельное ограничение, не связанное с исполнителем. Распределённое
  исполнение при 1 реплике backend'а — уже полезно (пул worker'ов на отдельных нодах), но требует
  общего тома под workspace.
- **Containment.** Границы путей не ослабляются: относительные пути — только внутри
  `project.workspace`; для git — `resolveRepoCwd` с проверкой симлинков
  (`packages/core/src/engine/tools/git.ts`); общий `cwd` исполнителя — корень workspace
  конкретного проекта, переданный в запросе, и ничего шире.
- **Альтернатива общему тому** — per-worker копия workspace (workspace-v2) или объектное хранилище:
  это шаг 11 «Порядка реализации» и открытый вопрос (см. §12).

---

## 7. Матрица: что уезжает в исполнитель (по фазам)

| Фаза | Что уезжает | Что остаётся в backend'е | Обоснование |
|---|---|---|---|
| **1** | `execute_shell` (`packages/core/src/engine/tools/shell.ts`), `grep_files`/`rg` (`packages/core/src/engine/tools/search.ts`), python через shell | FS-роуты, provisioning workspace, git-реестр, хранение, LLM-вызовы, permission-слой, MCP stdio | Минимальный шов, максимальный выигрыш: shell — самая «тяжёлая» и самая частая операция; git и MCP требуют доставки ключей/реестров, поэтому идут позже. **Реализовано** (шаг 7c) |
| **2** | git-тулы (`packages/core/src/engine/tools/git.ts`) + доставка SSH-материала | git-реестр `project.repos` (в backend'е), расшифровка и выдача ключей (в backend'е) | SSH-ключи per-agent шифрованы at-rest (`enc:v1:…`, AES-256-GCM) в `{dataDir}/secrets/ssh-keys/` (`packages/core/src/storage/ssh-key-store.ts`). **Решение (ADR-077, «Обновлено 2026-10-26»)**: git-операции control plane — argv через существующий `ExecutionPort` (`requires: ['git']`, без новых git-эндпоинтов); SSH-ключи — аддитивное поле `secrets[]` в `POST /exec` (протокол 4), материализация в tmp исполнителя (`mkdtemp`, 0700/0600), удаление в `finally` + sweep `synth-ssh-*` при старте. **Реализовано**: git-операции control plane — argv через `ExecutionPort` (`requires: ['git']`), SSH-ключ — секрет вызова (`secrets[]`), CA — конфигурация исполнителя (`SYNTH_EXECUTOR_TLS_CA_FILE` → `GIT_CONFIG_*`) |
| **3** | MCP stdio-серверы (`packages/core/src/engine/mcp/client.ts`) и inline-shell (`packages/core/src/engine/commands/inline-shell.ts`) | MCP-реестр и политики ([ADR-071](./arch_decisions/adr-071-mcp-servers-prompt.md)), конфигурация серверов | MCP stdio — это `spawn` с окружением; в исполнителе нужен свой реестр бинарей и своя доставка конфигурации. **MCP-stdio — реализовано** (B1+B2, эндпоинты `/mcp/*` — с протокола 2; вложения MCP-результата — с протокола 5, ADR-115); `inline-shell` — остаток (шаг 9) |
| **Ф1 (ADR-135)** | `list_directory` — листинг каталога **на исполнителе** (`POST /fs/list`); `read_file` — чтение **содержимого** файла **на исполнителе** (`POST /fs/read-text` — текст, `POST /fs/sniff` — бинарный сниффер + MIME, `POST /fs/read-bytes` — байты медиа); канонический путь для решения периметра — `POST /fs/realpath`. Признак `features.fs`, протокол 7 | `edit_file`/`patch` (остаток Ф2 — закрыт в Ф2b), вложения (Ф3), HTTP FS-роуты, provisioning | Файловые операции агента уезжают в **тот же** контур, что и команды: в split-топологии рабочий каталог живёт на исполнителе, а control plane — тонкий. Контракт порта расширен необязательным полем `fs` (`realpath`/`stat`/`readdir`/`readText`/`sniff`/`readBytes`); тулы читают каталог и файл через порт. Правила чтения — **общим кодом core** (`packages/core/src/execution/fs-text.ts`): формат вывода (`N: текст`), капы и детект бинаря не зависят от топологии. Исполнитель без `features.fs` → **fail-closed** (`ExecutionFsUnavailableError`): тихого возврата к чтению ФС в control plane нет. **Временное ограничение Ф1:** медиа больше **16 МиБ** (`MEDIA_TRANSPORT_CAP`) не перевозится — байты идут целиком в ответе, потоковая передача — **Ф3** |
| **Ф2a (ADR-135)** | `write_file` — запись файла **на исполнителе** (`POST /fs/write-file`), `create_directory` — создание каталога (`POST /fs/mkdir`), `delete_file` — удаление файла/пустого каталога (`POST /fs/remove`). Контракт порта: `fs.writeFile`/`fs.mkdir`/`fs.remove`; признак `features.fs` прежний, протокол **7** не повышается | `edit_file`/`patch` (остаток Ф2 — закрыт в Ф2b), вложения (Ф3), HTTP FS-роуты, provisioning | Запись агента уезжает туда же, куда уходят команды: в split-топологии рабочий каталог лежит на исполнителе. Правила записи — **общим кодом core** (`packages/core/src/execution/fs-atomic.ts`): атомарно (tmp → `rename`), `mode` существующего файла сохраняется, симлинк разыменовывается, фоллбэк на прямую запись при отказе по правам; тем же кодом пишет исполнитель, поэтому записанный файл не зависит от топологии. Периметр (симлинк-побег) считается **по реальным путям точки исполнения** — общий модуль `packages/core/src/execution/fs-perimeter.ts`. Ошибки — типизированные (`FsPathError`: `not_found`/`permission`/`invalid`/`unresolvable`) |
| **Ф2b (ADR-135)** | `edit_file` — правка файла **на исполнителе** (чтение — `POST /fs/read-raw`, запись — `POST /fs/write-file`, сниффер — `POST /fs/sniff`); `patch` — атомарная мультифайловая правка **на исполнителе** (чтение — `/fs/read-raw`, запись — `/fs/write-file`, каталоги — `/fs/mkdir`, удаление — `/fs/remove`, перенос — `/fs/rename`). Контракт порта: `fs.readRawText`/`fs.rename` (аддитивно, протокол **7** не повышается) | вложения (Ф3), HTTP FS-роуты, provisioning | Ф2 **закрыт**: все файловые операции агента (чтение, запись, создание каталога, удаление, переименование) идут через порт — в split-топологии их выполняет исполнитель, где лежит рабочий каталог. Правка сопоставляет **точный** текст файла (`readRawText` — UTF-8 без нумерации строк), поэтому нужен отдельный метод контракта: `readText` отдаёт готовые строки вывода (`N: текст`). Перенос — **настоящий `rename`** (файл уезжает целиком, права сохраняются); цель, которая уже существует, — отказ (`invalid`). Периметр (симлинк-побег) — по реальным путям точки исполнения, для **всех** путей правки (включая `rename` от/куда). Временный мост локального чтения **удалён** |
| **Ф3a (ADR-135)** | `attach_workspace_file` и `send_attachment` — чтение файла **на исполнителе**: сведения — `POST /fs/stat`, байты — `POST /fs/download` (**бинарно**, без base64). Контракт порта: `fs.download(path, maxBytes)` (аддитивно, протокол **7** не повышается, та же фича `features.fs`) | HTTP FS-роуты, provisioning, хранилище, LLM-вызовы, permission-слой | Ф3 **наполовину закрыт**: «прочитать файл проекта и приложить его к диалогу» больше не требует, чтобы рабочий каталог лежал в control plane — в split-топологии файл читает исполнитель. Байты идут **бинарно**: base64 раздувал бы 100 МиБ вложения до 133 МиБ, поэтому отдельный метод контракта (`download`) и отдельный роут (`/fs/download`) — не `readBytes`. Размер известен **до** чтения (`stat`): файл больше потолка не читается вовсе (`too_large`), а на исполнителе тело отдаётся **потоком** — в памяти целиком не поднимается. Периметр (симлинк-побег) — по реальным путям точки исполнения (общий `escapesWorkspace`); байты в blob по-прежнему пишет **только** control plane (`AttachmentService`) |
| **Ф3b (ADR-135)** | `save_attachment` — выгрузка вложения сессии **в workspace на исполнителе**: сведения о цели — `POST /fs/stat`, сверка содержимого — `POST /fs/hash` (SHA-256, **на точке исполнения**), каталог — `POST /fs/mkdir`, публикация байтов — `PUT /fs/upload` (**бинарно**, без base64; атомарно и **без перезаписи**). Контракт порта: `fs.upload(path, bytes, {ifExists})`/`fs.hash(path)` (аддитивно, протокол **7** не повышается, та же фича `features.fs`); в `FsErrorCode` — код `exists` (цель занята) | HTTP FS-роуты, provisioning, git-реестр, хранилище, LLM-вызовы, permission-слой | **Ф3 закрыт: вложения целиком на исполнителе.** Обратное направление (control plane → файл проекта) уехало тем же контуром, что и чтение: в split-топологии control plane лишь читает blob-объект и отдаёт байты порту, а файл публикует исполнитель — где лежит рабочий каталог. Публикация атомарна и не перезаписывает занятую цель (`ifExists=fail` → `exists`); идемпотентность сохранена: если в цели уже лежит то же содержимое (сверка по `fs.hash` + размеру), операция считается выполненной (`existing: true`), гонка (файл появился между проверкой и публикацией) разрешается той же сверкой. Периметр (симлинк-побег) — по реальным путям точки исполнения (общий `escapesWorkspace`) |

**Что не уезжает ни в одной фазе:**

- **ФС-роуты** (`createFsRoutes`) — HTTP-API работы с файлами проекта; это API, а не исполнение
  команды; backend остаётся точкой доступа.
- **Provisioning workspace** — владелец путей и политик — backend (ADR-075).
- **Git-реестр** (`project.repos`) — состояние проекта, а не исполнение.
- **Хранилище** — сессии/история/проекты ([ADR-096](./arch_decisions/adr-096-storage-layer.md)).
- **LLM-вызовы** — через `GatewayProvider` (инвариант 3; ADR-036): в исполнителе LLM-ключей нет.
- **Permission-слой** — `plan`/`act`/`yolo`, allow/deny/ask (ADR-025/ADR-028/ADR-029): решение о
  допуске принимается **до** вызова порта, в backend'е.
- **MCP stdio на фазе 1** — остаётся в backend'е (исполнитель без собственного MCP-реестра);
  с шага B1+B2 серверы хостит исполнитель, а control plane подключается к ним по HTTP.
- **CA-материалы git** — конфигурация исполнителя, а не пользовательский секрет: в remote-режиме
  исполнитель получает CA при старте (`SYNTH_EXECUTOR_TLS_CA_FILE`) и сам добавляет в окружение
  вызова env-канал git ≥ 2.31 (`GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.sslCAInfo`,
  `GIT_CONFIG_VALUE_0=<путь>`); `gitCaConfig()` control plane в remote-режиме не применяется
  (ADR-099). **Реализовано**.
- **Детект зависимостей** (ADR-078) — на фазе 1 детект остаётся локальным
  (`packages/core/src/engine/tools/runtime-deps.ts`); в split-режиме детект должен спрашивать
  исполнителя (перенос — вместе с фазой 1, иначе backend будет считать `git`/`rg` доступными там,
  где их нет).

---

## 8. Изоляция, лимиты и квоты

| Механизм | Значение | Где применяется |
|---|---|---|
| CPU/memory limits | `executor.resources` (для worker'а) | pod worker'а (K8s) |
| Timeout вызова | `execution.remote.timeoutMs` (дефолт 30 с) + лимит тула | порт + исполнитель |
| Idle-timeout / max-lifetime | для динамических pod'ов (варианты (б)/(в)) | исполнитель / оператор |
| Лимит одновременных команд | `execution.remote.concurrency` (backend) + лимит на worker'а | backend + worker |
| Лимит PTY-сессий | `SYNTH_EXECUTOR_PTY_MAX` (4) — превышение → `429 pty_limit` | исполнитель |
| Простой PTY-сессии | `SYNTH_EXECUTOR_PTY_IDLE_MS` (2 дня) — idle-reaper закрывает терминал | исполнитель |
| Ввод в терминал | `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` (16 КиБ) — больше → `413` | исполнитель |
| Буфер повтора вывода терминала | 256 КиБ (внутри исполнителя) | исполнитель |
| Лимит вывода | 100 КБ (shell), 20 КБ (git), 200 строк (rg), `maxBuffer` 10 МБ | порт/исполнитель |
| `runAsNonRoot`, `allowPrivilegeEscalation: false` | как у backend'а (`charts/synth/values.yaml`) | pod worker'а |
| seccomp / capabilities | дефолтный seccomp-профиль K8s, `capabilities.drop: [ALL]` | pod worker'а |
| **Без `docker.sock`** | docker socket в worker'е не монтируется **никогда** | pod worker'а |
| NetworkPolicy | дефолтно — ограниченный egress (только нужные адреса) | pod worker'а |
| Отсутствие секретов | в worker'е нет LLM-ключей/OIDC/провайдерских ключей | образ + монтирование |

**NetworkPolicy**: в чарте их **нет** для backend'а/UI, но **есть** для пула исполнителей
(шаг 7c, `charts/synth/templates/executor-networkpolicy.yaml:1`): ingress — только от pod'ов
control plane (тот же namespace) на порт исполнителя, egress — по умолчанию только DNS
(доп. правила — `executor.networkPolicy.allowedEgress`). `Role`/`RoleBinding` и
`ResourceQuota`/`LimitRange` в чарте по-прежнему отсутствуют — это часть «Дельты» (шаг 10).

---

## 9. Наблюдаемость

Имена — по контракту [ADR-094](./arch_decisions/adr-094-observability-metrics.md) (префикс `synth_` фиксирован,
лейблы из закрытого списка; `session_id`/`user_id`/сырые пути запрещены).

| Метрика | Тип | Лейблы | Где | Смысл |
|---|---|---|---|---|
| `synth_executor_queue_depth` | gauge | — | backend (клиент, core) | Запросов в очереди на отправку исполнителю |
| `synth_executor_workers_busy` | gauge | — | backend (клиент, core) | Занятых слотов пула |
| `synth_executor_wait_seconds` | histogram | — | backend (клиент, core) | Время ожидания в очереди (до отправки) |
| `synth_executor_commands_total` | counter | `outcome` | backend — **доставленные** исполнителю вызовы; исполнитель — **исполненные** команды | Команды по исходу (`ok`/`error`/`timeout`/`cancelled`) |
| `synth_executor_exec_duration_seconds` | histogram | — | исполнитель (`/metrics` исполнителя) | Длительность исполнения команды |
| `synth_executor_inflight` | gauge | — | исполнитель (`/metrics` исполнителя) | Выполняющихся сейчас команд |
| `synth_executor_mcp_servers` | gauge | `status` (`idle`/`up`/`down`) | исполнитель (`/metrics` исполнителя) | MCP-серверы исполнителя по состоянию |

- **Статус — реализовано (шаг 7d).** Клиентские серии считает коллектор
  `createExecutorMetricsCollector` (`packages/core/src/metrics/collectors/executor.ts`),
  приёмник — узкий порт `ExecutionMetricsSink`
  (`packages/core/src/execution/ports/execution-port.ts`: `onQueued`/`onDequeued`/
  `onStarted`/`onFinished`), который клиент удалённого порта
  (`packages/executor/src/client.ts`) дёргает на каждом вызове. Создаётся sink в
  `server/app/deps.ts` (core) и `backend/app/deps.ts` — из общего реестра
  процесса, второй реестр не заводим.
- **Где что живёт.** Клиентские метрики (очередь, занятость, ожидание) — в
  **core**, на стороне удалённого порта: только там известны адреса пула и
  очередь вызовов. Серии исполнения (исход, длительность, inflight, MCP) — на
  **исполнителе**, в его собственном `/metrics`
  (`packages/executor/src/metrics.ts`).
- **Исполнитель отдаёт свой `/metrics`** — тем же реестром, что и backend
  (`packages/core/src/metrics/registry.ts`), тем же рендером 0.0.4
  (`packages/core/src/metrics/renderer.ts`); второго рендера в проекте нет.
  Включается `SYNTH_EXECUTOR_METRICS_ENABLED=true` (chart: `executor.metrics.enabled`),
  **выключен по умолчанию**: выключено → `404`, без bearer-токена исполнителя →
  `401`, с токеном → `200` (`no-store`). Отдельного токена не заводим — тот же,
  что у остальных эндпоинтов исполнителя.
- **Двойного счёта нет.** `synth_executor_commands_total` есть на обеих сторонах
  и считает **разное** (доставленные вызовы vs исполненные команды): одна
  команда даёт единицу в каждом счётчике. Суммировать серии двух job'ов
  Prometheus **нельзя** — различать по `job`
  (см. [OBSERVABILITY.md](./OBSERVABILITY.md) §«Исполнитель (split-режим)»).
- **Формат и правила** — как у остальных: `/metrics` вне `/api/v2`, 404 при выключенном, 401 при
  токене, `no-store` (`packages/core/src/server/routes/metrics.ts`).
  Существующие `synth_sessions_active`/`synth_queue_pending`
  (`packages/core/src/metrics/collectors/sessions.ts`) — про сессии и очередь **сообщений**,
  не про исполнение; дублировать их нельзя.
- **Скрейп** — два эндпоинта и **отдельный job** для пула; доступ из сети —
  `executor.networkPolicy.metricsIngress`; токен в `scrape_config` — файлом
  (`credentials_file`), значение не пишется. Пример — [charts/synth/README.md](../charts/synth/README.md)
  §«Метрики исполнителя».
- **Лимит серий** — 2000 на метрику, при переполнении `synth_metrics_series_dropped_total`
  (`packages/core/src/metrics/registry.ts`). Лейблов у метрик выше — ноль или один, риск
  кардинальности отсутствует.
- **Алерты** — группа `synth-executor` в `charts/synth/files/alerts/synth-rules.yaml`:
  `ExecutorPoolStalled` (пул недоступен: `workers_busy == 0` при растущем
  `queue_depth`), `ExecutorCommandErrorRate` (доля `outcome="error"`),
  `ExecutorQueueWaitHigh` (p95 `synth_executor_wait_seconds`).
- **Health/ready.** У backend'а `GET /health` и `GET /ready`
  (`packages/core/src/server/routes/health.ts`). В split-режиме **живость control plane и
  готовность пула разойдутся**: backend готов, когда готов сам (даже если пул пуст), а «исполнители
  недоступны» — отдельный сигнал (`synth_executor_workers_busy` + счётчик ошибок + алерт). Проба
  backend'а в чарте — `GET /health` для liveness и readiness
  (`charts/synth/values.yaml`) — её **не** меняем: деградация БД — штатный сценарий.
### 9.1. Аудит исполнений shell (ADR-136a)

Shell считается произвольным кодом: `shell-guard`, path-периметр и permission-слой — guardrail и
UX, а не граница безопасности. Поэтому вместо мнимой изоляции ядро пишет **наблюдаемый след**
исполнений: append-only журнал `{dataDir}/audit/commands.jsonl` (или `security.commandAudit.path`).

- **Что именно проверяет guardrail (ADR-029, аддендум 2026-11-13).** Только явные правила:
  protected-paths (тот же `definitions/protected-paths.json`, что у файловых тулов; симлинк
  проверяется по `realpath`), `external_directory` (путь вне периметра → `ask` с `askKind:
  'external'`), `deniedCommandPrefixes` и кандидаты-пути — существующие после резолва `~`/
  `$HOME`/`$PWD`/`$SYNTH_DATA_DIR`, цели редиректов, операнды команд-писателей (`cp mv ln install
  mkdir rmdir touch rm chmod chown tee truncate shred dd`), совпадения glob'ов с существующим
  литеральным каталогом, цели `cd`/`pushd`. Эвристики разбора команд (обёртки `sh -c`/`sudo`,
  переменные, awk/sed/find-программы, heredoc, интерпретаторы, `git -c` и т.п.) **удалены** —
  они давали ложные срабатывания и обходились; отдельного `shell-policy.json` больше нет.

- **Точка записи — одна.** Оркестратор (`packages/core/src/engine/orchestrator.ts`) в фазе
  исполнения tool-call (`run`): только для `execute_shell`/`sandbox_exec` и только при
  `security.commandAudit.enabled`. Свой журнал тулы не пишут — иначе точки разошлись бы и
  часть запусков (detach/фон) потерялась.
- **Две записи на запуск**: `phase: "started"` — **до** запуска команды, `phase: "finished"` —
  после (успех, ошибка, отмена). Обе несут один `id` (`execution_id`); `finished` добавляет
  `durationMs`, `exitCode`, `bytesOut`, `truncated`, `outputSha256`. Тела stdout/stderr **не
  пишутся** — только размер и hash.
- **Сбой записи `started` блокирует выполнение** (журнал включён — наблюдаемость обязательна):
  команда **не исполняется**, модель получает `isError`-результат с причиной. Сбой записи
  `finished` — только warning в лог: команда уже выполнена, результат не ломается.
- **Обезличивание:** значения карты обфускации сессии (ADR-036) → плейсхолдеры, затем редакция
  шаблонов (`Bearer …`, `--password=`/`--token=`/`--api-key=`, URL с userinfo → `***`), затем
  обрезка до 4 КиБ; `commandHash` — sha256 полной обезличенной строки. У `sandbox_exec` команда —
  `commands.join(" && ")`.
- **API.** `GET /api/v2/audit/commands` (managed — ADMIN/AUDITOR, standalone — `requireAuth`) с
  фильтрами `session_id`/`project_id`/`from`/`to`/`decision` и `limit` (строго целое > 0, ≤1000);
  retention — `DELETE /api/v2/audit/commands?older_than_days=N` (ADMIN). Метрики —
  `synth_command_audit_written_total`/`_failed_total`/`_dropped_total`
  ([OBSERVABILITY.md](./OBSERVABILITY.md) §«Аудит исполнений shell»).
- **Различие топологий нет:** журнал ведёт control plane — и в `inline`, и в `remote` (команда
  исполняется на исполнителе, факт запуска и результат известны control plane).
- **Внешний чекер команд (136b)** — проверка **на исполнителе** (слайс 136b-1, §9.2) и
  **зеркальная** проверка в control plane с записью вердикта в аудит (слайс 136b-2a, §9.2).

### 9.2. Внешний чекер команд (ADR-136b)

Shell считается произвольным кодом, поэтому решение `allow`/`deny` может принимать **внешняя
политика**. Точка принуждения — **исполнитель**: проверка идёт синхронно **до `spawn`** (и до
подготовки секретов вызова) — единственное место, где команда реально запускается. `ask` чекер
не возвращает: человеческое подтверждение остаётся в permission-слое (ADR-029). Чекер судит
**только по тексту команды** и не видит ФС, сеть и окружение — это ограничение, а не защита.

- **Область:** синхронный `POST /exec` и фоновый `POST /exec/spawn` (в фоне — до создания
  процесса и журналов).
- **Порядок:** containment `cwd` → лимит (команд/фоновых процессов) → чекер → секреты → запуск.
  Отказ политики → `403` с причиной `policy_denied` и кодом `EPOLICY`; команда **не запускается**.
- **Причина на проводе:** `policy_denied` — причина **порта** core (`ExecutionError.reason`), а не
  `spawn_failed`: клиент переносит её как есть, а вызывающий отличает решение политики от сбоя
  исполнения. Текст отказа (`reason` политики) видит модель.
- **Контракт `http-json`:**
  `POST {url}/v1/check` `{ command, cwd, timeout_ms, background }` →
  `{ action: "allow" | "deny", reason?, rule_id?, ttl_ms? }`; `Authorization: Bearer <token>`,
  если задан файл токена.
- **Контракт `opa`:** `POST {url}{opaPath}` (по умолчанию `/v1/data/synth/exec/decision`)
  `{ input: { command, cwd, timeout_ms, background } }` →
  `{ result: { allow: boolean, reason?, rule_id? } }`.
- **Текст команды:** shell-форма — строка как есть; `argv` — `file` + аргументы через пробел.
- **Ошибки и `failMode`:** таймаут (обязателен, по умолчанию 2 с), сбой сети, не-2xx и
  невалидный ответ — «чекер недоступен»: `closed` (дефолт) → `deny` с причиной
  `command policy unavailable`, `open` → `allow` с причиной `command policy unavailable (fail-open)`
  и предупреждением в лог. Недоступность **не кэшируется**.
- **Кэш:** ключ `sha256(command + "\0" + cwd + "\0" + background)`, TTL — `ttl_ms` ответа
  (приоритетнее) либо `cacheTtlMs` конфига; `deny` кэшируется наравне с `allow`, кэшированный
  ответ помечается `cached: true`; `cacheTtlMs: 0` — кэш выключен.
- **Токен:** только файл (`SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE`) — читается при старте,
  живёт в памяти guard'а; в `process.env`/конфиге значения нет, в логи и тексты ошибок оно не
  попадает. Заданный, но нечитаемый файл — **ошибка старта** (fail-closed).
- **Метрики:** `synth_executor_command_policy_total{outcome,provider}` (`allow`/`deny`/`unavailable`)
  и `synth_executor_command_policy_seconds{provider}` — на исполнителе.
- **Env исполнителя** (у воркера нет `config.yaml`, поэтому только env):

| Переменная | Дефолт | Смысл |
|---|---|---|
| `SYNTH_EXECUTOR_COMMAND_POLICY_PROVIDER` | `off` | `off` \| `http` \| `opa`; `off` — проверки нет |
| `SYNTH_EXECUTOR_COMMAND_POLICY_URL` | — | адрес чекера (обязателен при `http`/`opa`, иначе fail-closed старт) |
| `SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE` | — | файл bearer-токена; пусто — без авторизации |
| `SYNTH_EXECUTOR_COMMAND_POLICY_FAIL_MODE` | `closed` | `closed` \| `open` |
| `SYNTH_EXECUTOR_COMMAND_POLICY_TIMEOUT_MS` | `2000` | таймаут запроса к чекеру |
| `SYNTH_EXECUTOR_COMMAND_POLICY_CACHE_TTL_MS` | `60000` | TTL кэша вердиктов (`0` — без кэша) |
| `SYNTH_EXECUTOR_COMMAND_POLICY_OPA_PATH` | `/v1/data/synth/exec/decision` | путь OPA-решения |

**Развёртывание (136b-2b, реализовано).**

- **Helm, пул исполнителей:** `executor.commandPolicy.*` (`enabled`/`provider`/`url`/`failMode`/
  `timeoutMs`/`cacheTtlMs`/`opaPath`, `token.{existingSecret,key,mountPath}`). При `enabled` чарт
  рендерит env `SYNTH_EXECUTOR_COMMAND_POLICY_*`; при `token.existingSecret` — ещё
  `..._TOKEN_FILE=<mountPath>`, а Secret монтируется одним файлом read-only (режим `0440` при
  `executor.podSecurityContext.fsGroup`, иначе `0444`). `enabled: false` — env/томов нет,
  поведение прежнее. **Без `url` рендер падает** (исполнитель без адреса не стартует).
- **Helm, динамические пулы:** `provisioner.executorCommandPolicy.*` (те же ключи + токен из
  `token.existingSecret`/`key`). Действует только при `provisioner.provider: kubernetes`:
  provisioner добавляет env политики в pod spec пула. `enabled` без `url` — ошибка рендера.
- **Токен в динамическом пуле.** Env пода несёт только путь
  (`SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE=/etc/synth/command-policy/token`): provisioner
  читает значение из своего env (`SYNTH_PROVISIONER_EXECUTOR_COMMAND_POLICY_TOKEN`, Secret →
  `secretKeyRef`; альтернатива — файл `..._TOKEN_FILE` на самом provisioner'е), кладёт в
  **Secret пула** ключом `command-policy-token` и монтирует файлом. Значение не попадает в
  values, `kubectl describe pod` и логи; `update` прав у provisioner'а нет, поэтому включение
  политики на уже живущем пуле пересоздаёт под и секрет (аннотация `synth.io/command-policy`).
- **`static`-провайдер** пулов политику не настраивает: внешний исполнитель конфигурируется
  владельцем (его env), provisioner лишь выдаёт адрес.
- **Env provisioner'а:** `SYNTH_PROVISIONER_EXECUTOR_COMMAND_POLICY_*` —
  `ENABLED`, `PROVIDER`, `URL`, `TOKEN`, `TOKEN_FILE`, `FAIL_MODE`, `TIMEOUT_MS`, `CACHE_TTL_MS`,
  `OPA_PATH` (`enabled` по умолчанию `false`, `failMode: closed`).

**Зеркальная проверка в control plane (136b-2a, реализовано).** В точке исполнения
tool-call (`execute_shell`/`sandbox_exec`, та же, где пишется аудит §9.1) команда уходит тому же
чекеру **до** аудита `started` и до запуска. Это **не** граница безопасности (принуждение — на
исполнителе, выше): цель — ранний отказ и UX, а также след вердикта в журнале исполнений.

- **Конфиг:** `security.commandPolicy` (`enabled`/`provider`/`url`/`tokenSecret`/`failMode`/
  `timeoutMs`/`opaPath`), env `SYNTH_COMMAND_POLICY_*`; `enabled: true` без `url` — ошибка старта.
  Подробности и профильные дефолты — [CONFIGURATION.md](./CONFIGURATION.md) §«Зеркальный чекер
  команд». Без чекера (`enabled: false`, дефолт) поведение прежнее.
- **`deny`** → tool-результат `isError: true` с текстом `Command denied by policy: <reason>`;
  команда **не** исполняется. В журнал исполнений пишется **одна** запись: `phase: "finished"`,
  `decision: "deny"`, `decidedBy: "policy"`, `durationMs: 0`, `matchedRule` (если чекер дал
  `rule_id`), `reason` и `provider: {kind, ruleId?, latencyMs, action: "deny"}`. Записи `started`
  нет намеренно: попытки исполнения не было.
- **`allow`** → исполнение продолжается; обе записи журнала (`started`/`finished`) несут
  `decidedBy: "policy"` и `provider` (`action: "allow"`; `reason` — при недоступности чекера в
  `failMode: open`). Провайдера нет — прежнее `decidedBy: "permission"`.
- **Отличие от enforcement:** на исполнителе проверка идёт до `spawn` и отказ возвращается как
  `403 policy_denied`; здесь отказ — обычный `isError`-результат тула. В `inline`-режиме зеркало
  остаётся единственным «внешним» голосом, но границей безопасности не является.
- **Метрики control plane:** `synth_command_policy_total{outcome,provider}` и
  `synth_command_policy_seconds{provider}` (отдельно от `synth_executor_command_policy_*` —
  суммировать серии нельзя).
- **Токен:** путь в `security.commandPolicy.tokenSecret` (env `SYNTH_COMMAND_POLICY_TOKEN`), значение
  читается лениво через `readExecutorToken` и в логи не попадает; нечитаемый файл — «чекер
  недоступен» (по `failMode`).
- **Остаток (136b-2b):** UI/CSV-выгрузка журнала, plugin-провайдер политики, runtime-переключение
  чекера из UI (сейчас — только рестарт).


---

### Значения чарта (реализовано — шаг 7c)

Секция `execution` попадает в backend **только через env `SYNTH_EXECUTION_*`**
(`config.yaml` не трогается) — так токен остаётся путём к файлу, а не значением
(инвариант 13).

| Ключ | Смысл |
|---|---|
| `execution.mode` | `inline` (дефолт) \| `remote` → env `SYNTH_EXECUTION_MODE`; неизвестное значение → ошибка рендера (fail-closed) |
| `execution.remote.url` | Адреса исполнителей (список) → env `SYNTH_EXECUTION_REMOTE_URL` (через запятую); пусто + `executor.enabled: true` → адрес Service пула; пусто без пула → ошибка рендера |
| `execution.remote.timeoutMs` | Таймаут exec-вызова → env `SYNTH_EXECUTION_TIMEOUT_MS` |
| `execution.remote.concurrency` | Лимит одновременных вызовов → env `SYNTH_EXECUTION_CONCURRENCY`; `0` → env не выставляется (дефолт — число CPU) |
| `execution.remote.failMode` | `fail` \| `inline-fallback` → env `SYNTH_EXECUTION_FAIL_MODE` |
| `executor.enabled` | Включить split-топологию (рендерит Deployment/Service/ServiceAccount worker'а) |
| `executor.image.repository` / `.tag` / `.pullPolicy` | Образ worker'а (`synth-executor`) |
| `executor.imagePullSecrets` | Секреты для pull из реестра с авторизацией; для реестра по умолчанию (`git.itphx.ru/itphx`) не нужны — он публичный, анонимный pull разрешён |
| `executor.replicaCount` | Размер пула |
| `executor.service.port` / `.targetPort` | Service пула (`5100`) — его адрес и есть `SYNTH_EXECUTION_REMOTE_URL` |
| `executor.resources` | limits/requests worker'а (дефолт: requests `1` CPU/`2Gi`, limits `4` CPU/`8Gi` — рабочее место агента: сборка монорепо идёт минутами) |
| `executor.limits.maxConcurrency` / `.maxTimeoutMs` / `.maxOutputBytes` | Лимиты worker'а → env `SYNTH_EXECUTOR_MAX_*` (дефолт: `4` / `1800000` мс / `33554432` байт) |
| `executor.podSecurityContext` / `executor.containerSecurityContext` | Изоляция (как у backend'а) + `capabilities.drop: [ALL]` |
| `executor.workspace.enabled` / `.existingClaim` / `.claimName` / `.size` / `.storageClass` / `.accessMode` | Общий том с workspace (PVC, RWX по умолчанию); свой claim — если в кластере нет RWX-класса |
| `executor.workspace.mountPath` | Точка монтирования общего тома — **одинаковая** в backend и в worker'е (по умолчанию `/var/synth/data/workspaces` — совпадает с дефолтом `storage.workspacesRoot` = `{dataDir}/workspaces`) |
| `executor.workspace.backendWorkspacesRoot` | `storage.workspacesRoot` backend'а (env `SYNTH_WORKSPACES_ROOT`) — задаётся, если `mountPath` отличается от `{dataDir}/workspaces` |
| `executor.networkPolicy.enabled` / `.allowedEgress` | NetworkPolicy worker'а: ingress — только от pod'ов control plane, egress — по умолчанию только DNS. **Не рендерится**, если включён `executor.networkClasses.enabled` |
| `executor.networkPolicy.metricsIngress` | Доп. ingress-правила (формат `networking.k8s.io/v1`) — **в дополнение** к правилу от control plane (например, скрейп `/metrics` исполнителя Prometheus'ом из другого namespace). Непустое значение включает NetworkPolicy пула; egress-ограничения при этом — только при `networkPolicy.enabled: true`. При включённых классах не применяется (старая политика не рендерится) |
| `executor.networkClass` | Сетевой класс **статического** пула (`none`\|`restricted`\|`full`, дефолт `restricted`) — подпись `synth.io/network` пода исполнителя; неизвестное значение → ошибка рендера (fail-closed) |
| `executor.networkClasses.enabled` | `true` — рендерить NetworkPolicy на каждый класс (`none`/`restricted`/`full`); старая `executor.networkPolicy` при этом не рендерится |
| `executor.networkClasses.restrictedEgress` | Allowlist egress для класса `restricted` (правила `networking.k8s.io/v1`); пусто → у `restricted` разрешён только DNS |
| `executor.metrics.enabled` | Метрики исполнителя (ADR-077 шаг 7d; ADR-094): env `SYNTH_EXECUTOR_METRICS_ENABLED=true` → свой `GET /metrics` (404 при выключенном, 401 без токена, 200 с токеном); выключено по умолчанию |
| `executor.token.existingSecret` / `.secretKey` | Secret с токеном `synth_exec_…` и ключ внутри него |
| `executor.mcp.enabled` / `.servers` | MCP-серверы, которые хостит исполнитель (ADR-077 шаг B1): `[{name, command, args, env}]` → env `SYNTH_EXECUTOR_MCP_SERVERS` (JSON). Пусто → env не выставляется (дефолт образа: у flavor'ов с браузером — Playwright MCP); `enabled: false` → env `""` = серверов нет |

Токен — **только** из Secret: backend получает его **файлом**
(`/etc/synth/executor/token`, режим `0440` при заданном
`backend.podSecurityContext.fsGroup` и `0444` при `fsGroup: null`; том
`readOnly`; в env идёт путь, `SYNTH_EXECUTION_TOKEN`),
worker — **значением** в env (`SYNTH_EXECUTOR_TOKEN`, `secretKeyRef`). Secret и
ключ общие, поэтому токен совпадает на обеих сторонах; в ConfigMap/values —
никаких значений (инвариант 13). При `executor.enabled: false` рендер чарта
**побайтово не меняется**.

### 10.2. Образы

- `synth-backend` — control plane, **без** toolchain в split-режиме (сегодня образ и так его не
  содержит: `docker/Dockerfile.backend` — `FROM node:22-alpine`, `apk add` отсутствует).
- `synth-executor` — **новый** образ: toolchain + рантайм исполнителя. Содержимое toolchain'а —
  пересечение с flavor'ами PROP-082 (hard deps: `git`, `ripgrep`, `python3`, `openssh-client`,
  `ca-certificates`).
- **Один код — два режима:** образ исполнителя содержит тот же рантайм, что и inline-исполнитель в
  backend'е; различается только точка входа (слушает exec-API против вызова in-process).
- **Non-root (ADR-137 Ф1).** Все runtime-образы работают от **uid 1000** (`USER 1000` в
  `docker/Dockerfile`, `docker/Dockerfile.backend` — все flavor'ы, `docker/Dockerfile.executor` — все
  flavor'ы, `docker/Dockerfile.provisioner`); root — только на этапе сборки. `HOME=/home/synth`,
  каталог данных (и `/workspace` у исполнителя) принадлежат `1000:1000`, поэтому процесс пишет без
  правки прав; старый root-том переводится разовым `chown -R 1000:1000`
  ([MAINTENANCE.md](./MAINTENANCE.md) §«Переход на non-root (ADR-137)»). UI — образ
  `nginxinc/nginx-unprivileged:alpine` (**uid 101**, `pid`/temp/cache в `/tmp`, `listen 8080`).
  В `docker-compose.yml` uid зафиксирован полем `user: "1000:1000"`.
  **`readOnlyRootFilesystem`, NetworkPolicy и ownership-initContainer — слайс 137b (чарт)**, в
  образах этого слайса их нет; `runAsNonRoot`/`drop: ALL` в чарте — тоже 137b.
- **Read-only rootfs (ADR-137 Ф2, чарт).** В Kubernetes-развёртывании чарт по умолчанию
  включает `readOnlyRootFilesystem: true` у **backend'а**, **исполнителя** и **provisioner'а**:
  изменить образ/контейнер нельзя, писать — только в примонтированные тома. Флагов два
  (`<component>.readOnlyRootFilesystem` и `<component>.containerSecurityContext.readOnlyRootFilesystem`),
  итог = И обоих — выключить можно любым из них.
  - **Writable-`emptyDir` на `/tmp` и `/home/synth`** (backend и исполнитель; у provisioner'а —
    только `/tmp`): `/tmp` — staging плагинов (`engine/plugins/archive.ts`), SSH-материал
    (`git/ssh-env.ts`), временные каталоги медиа-раннера, логи фоновых процессов
    (`os.tmpdir()`); `/home/synth` — `HOME` (кэши `pnpm`/`corepack`/`pip`, `PYTHONUSERBASE`).
    Оба **эфемерны**: содержимое не переживает перезапуск пода; постоянные данные (сессии,
    проекты, секреты, блобы) — на PVC, который монтируется отдельно и остаётся writable.
  - **UI — исключение:** read-only rootfs у UI не включается — образ
    `nginxinc/nginx-unprivileged` генерирует конфиг из шаблонов при старте
    (`/etc/nginx/templates/*.template` → `/etc/nginx/conf.d/default.conf`), и на read-only
    корневой ФС nginx не поднимется. Изоляция UI — non-root (uid 101).
  - **Ownership-initContainer (`backend.ownershipInitContainer.enabled` /
    `executor.ownershipInitContainer.enabled`, по умолчанию `false`)** — init-контейнер от root
    (`runAsUser: 0`), который монтирует те же тома и выполняет `chown -R 1000:1000 <точка
    монтирования>`. Нужен только там, где `podSecurityContext.fsGroup` не действует
    (**hostPath**, **NFS**): для обычного PVC достаточно `fsGroup: 1000` +
    `fsGroupChangePolicy: OnRootMismatch`. Работа от root → **несовместим с Pod Security
    Standards `restricted`** (admission отклонит под); на NFS-томе workspace рекурсивный `chown`
    занимает минуты (десятки тысяч файлов) — процесс пода стартует столько же.
  - **Fail-closed проверка `dataDir`** (`storage/data-dir-check.ts`, вызывается в
    `server/app/deps.ts` и `backend/app/deps.ts` **до** инициализации хранилища; актуальна и при
    `storage.backend: postgres` — каталог нужен для секретов и blob-хранилища): создаётся и
    удаляется временный файл (проверка `access(W_OK)` на NFS недостаточна). При отказе процесс
    **не стартует**, в логе — точная команда починки:
    `data directory "<path>" is not writable by uid <uid> (chown -R <uid>:<gid> "<path>")`.
    Runbook — [MAINTENANCE.md](./MAINTENANCE.md) §«Read-only rootfs и права (ADR-137 Ф2)».
  - **NetworkPolicy классов профилей** (`none|restricted|full`) — **реализовано** (ADR-137b-2,
    чарт). Каждый пул несёт подпись `synth.io/network=<класс>`; чарт рендерит
    NetworkPolicy на каждый класс (`synth-executor-executor-net-{none,restricted,full}`):
    `none` — deny all egress (даже DNS), `restricted` — DNS + allowlist
    `executor.networkClasses.restrictedEgress`, `full` — egress не ограничивается; ingress у всех
    классов — от pod'ов backend'а и provisioner'а на порт исполнителя. Подпись статического пула
    ставит чарт (`executor.networkClass`, дефолт `restricted`), подпись динамических пулов —
    **provisioner** (`profiles[].network`; если профиль класс не задал — `full`). При
    `executor.networkClasses.enabled: true` старая `executor.networkPolicy` **не рендерится**
    (union правил ослабил бы `none`/`restricted`) — вместе с ней не применяется и
    `networkPolicy.metricsIngress`. Ограничения: политики в namespace чарта (поды пулов
    provisioner'а — там же), CNI должен поддерживать NetworkPolicy, селектор — только подпись
    класса. Подробности — README чарта, §«Сетевые классы пулов».

#### Что умеет каждый flavor (PROP-082)

Состав toolchain'а различается по flavor'ам — отсюда «что может агент в поде».
Образы исполнителей: `synth-executor:<v>-<flavor>` (all-in-one: `synth-backend:<v>-<flavor>`).

| Flavor | `pnpm install`/`build`/`typecheck` | `helm lint` | `ffmpeg` | Прочее |
|---|---|---|---|---|
| `slim` | нет | нет | нет | control plane **без** toolchain'а |
| `core` | **нет** (лёгкий образ: без pnpm/corepack) | нет | нет | hard deps + tier 0 + tier 6 (терминальный) |
| `dev` | **да** (pnpm 12.14.0 + corepack) | **да** (tier 5) | **да** (media-тир) | tier 1 + tier 4 + БД + buildah + tier 6 |
| `devops` | **да** | **да** | **да** | dev + tier 2 (`kubectl`/`kustomize`/`tofu`/`ansible`) + диаг + docker CLI |
| `browser` | нет | нет | **да** | tier 3 (Playwright + Chromium) — браузерные сценарии + tier 6 |
| `full` | **да** | **да** | **да** | всё вышеперечисленное |

- **Терминальный тир (tier 6) — только в образе исполнителя** (`docker/install-tier-6.sh`):
  `zsh`, `tmux` (≥ 3.3), `ncurses-term`/`ncurses-base`, `procps`, `vim-tiny` и
  Oh My Zsh в `/opt/oh-my-zsh`. Образы all-in-one/backend не меняются: базовый
  состав других образов не трогаем. `tree` и `less` в тире не повторяются — они
  уже в tier 0.
  - **Пин Oh My Zsh — коммит, а не тег:** репозиторий `ohmyzsh/ohmyzsh` git-тегов
    не публикует (`git ls-remote --tags` — пусто), поэтому версия закреплена
    коммитом в `ARG OMZ_REF` (`docker/Dockerfile.executor`) и ставится
    shallow-фетчем по SHA с проверкой HEAD (fail-closed). В репозиторий OMZ не
    вендорится (9.7 МБ) — качается на этапе сборки.
  - **Конфиги — в образе:** `/etc/synth/zshrc` и `/etc/synth/tmux.conf`
    (`docker/executor/zshrc`, `docker/executor/tmux.conf`). В `$HOME` пользователя
    они попадают симлинками (`~/.zshrc`, `~/.tmux.conf`), которые заводит
    `docker/executor-init.sh` при старте контейнера: при `readOnlyRootFilesystem`
    `$HOME` — `emptyDir`, и симлинки из сборки том скрывает. Если файл у
    пользователя уже есть — не перезаписывается (переопределение пользователя
    важнее).
  - **Окружение образа:** `TERM=xterm-256color`, `COLORTERM=truecolor`,
    `LANG=C.UTF-8`, `EDITOR=vim`, `SHELL=/bin/zsh`, `TMUX_TMPDIR=/tmp`,
    `ZSH_CACHE_DIR=$HOME/.cache/oh-my-zsh`. `execute_shell` от `$SHELL` не
    зависит — он зовёт `bash` явно.
  - **Writable-каталоги:** `/tmp` (сокет tmux) и `/home/synth` (`$HOME`: кэш OMZ,
    compdump zsh, кэши npm/pnpm/pip) — оба уже примонтированы `emptyDir` при
    `readOnlyRootFilesystem: true` (ADR-137 Ф2), отдельно ничего настраивать не
    нужно.
  - **Ограничения:** PTY требует `/dev/pts` — под gVisor PTY может не работать
    (проверяется на живом кластере, ADR-137 «Runtime»). tmux внутри терминала —
    только привычный workflow для человека, **продуктовой живучести он не даёт**:
    backend'а у tmux нет, а сессия tmux не переживает перезапуск пода.

- **Собирать монорепо умеют `dev`, `devops` и `full`** — в них есть pnpm (12.14.0,
  совпадает с `packageManager` корня) и corepack. `pnpm install` в поде идёт
  **в сеть** — нужен egress к npm-реестру; отдельного тома под store в чарте
  нет (store живёт внутри контейнера, путь задаёт образ через
  `npm_config_store_dir`).
- **`core` — лёгкий образ**: быстрый старт, без pnpm/corepack, без ffmpeg и без
  tier 5; собирать монорепо в нём нельзя.
- **`browser` — без pnpm**: он про браузерные сценарии (Playwright/Chromium),
  а не про сборку.
- **Ресурсы и лимиты исполнителя** — из чарта (`executor.resources`,
  `executor.limits`): дефолты рассчитаны на сборку монорепо (requests
  `1` CPU / `2Gi`, limits `4` CPU / `8Gi`, таймаут команды 30 мин, буфер вывода
  32 МиБ — лог `vite`/`tsc` большой).

### 10.2.1. Сборка образов: remote builder (ADR-137 Ф5)

Сборка образов из сессии идёт **только на удалённом builder'е**. В поде есть docker
CLI (flavor'ы `devops`/`full`, §10.2), но демона в поде нет и не будет — сборка
уезжает наружу по сети:

- **Запрещено:** монтирование `docker.sock` (в т.ч. hostPath `/var/run/docker.sock`),
  `--privileged`, `hostNetwork`, hostPath-демон, `dockerd`/`containerd` внутри пода — те
  же правила, что в §8 («Без `docker.sock`») и ADR-137 («Runtime»).
- **Разрешено:** docker API по сети — `DOCKER_HOST=tcp://<builder>:2376` (docker CLI)
  либо BuildKit — `BUILDKIT_HOST=tcp://<builder>:1234` (`docker buildx`/`buildctl`).
  Контекст сборки пакует **клиент в поде** и отправляет builder'у: файлы читаются из
  workspace, `.dockerignore` действует на клиенте — сокет для этого не нужен.
- **Аутентификация/TLS — только Secret/файлы** (инвариант 13): в env пода идут **пути**
  (`DOCKER_CERT_PATH`), материалы (`ca.pem`/`cert.pem`/`key.pem`) — в Secret, том
  `readOnly`; значения и PEM не попадают в values/`config.yaml`/логи. Per-project доступ
  к builder'у — внешние доступы ([ADR-105](./arch_decisions/adr-105-external-credentials.md)),
  а не поля профиля.
- **Rootless buildah** — отдельный opt-in профиль (subuid/subgid, `/dev/fuse`, userns),
  **не** дефолт; в этом слайсе не настраивается и не документируется как путь сборки.

Пример профиля `devops` (динамический пул) — в env только пути:

```yaml
provisioner:
  provider: kubernetes
  profiles:
    devops:
      image: git.itphx.ru/itphx/synth-executor:<v>-devops   # docker CLI — в образе
      network: restricted        # к builder'у — отдельным правилом egress (ниже)
      env:
        DOCKER_HOST: tcp://builder.example:2376
        DOCKER_TLS_VERIFY: "1"
        DOCKER_CERT_PATH: /etc/synth/builder-certs
```

Сертификаты — Secret (том монтирует **развёртывание**, см. ограничение ниже):

```bash
kubectl create secret generic synth-builder-certs -n synth \
  --from-file=ca.pem=./ca.pem --from-file=cert.pem=./cert.pem --from-file=key.pem=./key.pem
```

**Ограничение по доставке env/томов (важно).**

- **Динамические пулы** — `provisioner.profiles.<name>.env`: только env (строки);
  тома профиль не задаёт, у пода пула фиксированный набор (workspace PVC, `/tmp`,
  `/home/synth`, Secret токена пула/политики). То есть каталог сертификатов должен быть
  примонтирован развёртыванием **до** того, как путь в env начнёт что-то значить;
  профиль описывает только путь.
- **`static`-пул** (`executor` Deployment) — `executor.extraEnv` в чарте **нет**
  (в этом слайсе не добавляется — infra-изменение), `extraVolumes` — тоже. Env
  статического пула задаёт владелец развёртывания (патч/свой манифест поверх чарта).
  Provisioner при `provider: static` env в под **не** добавляет — он лишь выдаёт адрес
  (§2, «Ф4b-2b: provisioner пулов»).

**Сеть и отказ.**

- `restricted` (дефолт статического пула) по умолчанию разрешает только DNS — адрес
  builder'а нужно внести в `executor.networkClasses.restrictedEgress` (для динамического
  пула — `network: restricted` в профиле + тот же allowlist, либо `full`);
- `none` — сборка **невозможна**: egress нет вовсе, не резолвится даже имя builder'а;
- builder недоступен, сертификаты не читаются, TLS не сходится — команда **падает в
  shell** обычной ошибкой docker CLI (`Cannot connect to the Docker daemon at tcp://…`,
  `x509: certificate signed by unknown authority`). Control plane такие сбои не
  классифицирует — это вывод `execute_shell`, а не состояние пула.

**Границы.** Здесь зафиксирован способ сборки и его конфигурация; builder — **внешняя
инфраструктура**: чарт его не разворачивает, даёт только профили/env пулов. Примеры
values и предупреждения — README чарта, §«Remote builder для сборок».

### 10.3. CI

- Сборка и публикация образов — kaniko в джобе `build-docker`
  (`.gitverse/workflows/release.yaml`): отдельные шаги на `synth`, `synth-backend`, `synth-ui` и
  `synth-executor`; push в `gitverse.ru` + `ghcr.io`, `--push-retry=3`.
- **Что нужно изменить:** **registry-cache не включён** — при сборке образа с toolchain это критично
  (повторная установка пакетов на каждой сборке); **smoke-тестов образов нет** — для worker'а они
  обязательны (иначе сломанный toolchain едет в прод).
- **Квота реестра:** публикуются **только версионные теги** — на 0.9.0 вышло 607,4 МБ из лимита
  500 МБ (`.gitverse/workflows/release.yaml`). Четвёртый образ в тот же реестр — риск; worker'а
  имеет смысл публиковать в отдельный репозиторий (как flavor'ы в PROP-082) либо в Docker Hub.
- multi-arch: amd64 — kaniko, arm64 — buildx (`.gitverse/workflows/release.yaml`); Dockerfile'ы
  кросс-собираются без QEMU — в runtime-стадии нет ни одного `RUN`. Для
  worker'а с toolchain это ограничение сохраняется: **`apk add` в runtime-стадии сломает arm64-сборку
  без QEMU** — установку надо делать в builder-стадии (или принять QEMU).

---

## 11. Миграция между топологиями

### 11.1. all-in-one (`inline`) → split (`remote`)

1. **Подготовить хранилище.** Если состояние в JSON-файлах (`{dataDir}`) — перевести на PostgreSQL
   (`synth storage migrate --to postgres`, [ADR-097](./arch_decisions/adr-097-storage-provider-class.md)):
   файловое хранилище не масштабируется на несколько реплик backend'а
   (`charts/synth/values.yaml`).
2. **Подготовить общий том workspace** с RWX-классом: текущий PVC — RWO
   (`charts/synth/values.yaml`), RWX-варианта в чарте нет. Данные workspace **не мигрируют** —
   том подключается к прежнему каталогу (тот же `project.workspace`).
3. **Собрать и опубликовать образ `synth-executor`**; задеплоить пул (Deployment + Service) с
   ограниченным egress и без `docker.sock`.
4. **Выпустить токен** `synth_exec_…` в Secret; backend'у — адреса исполнителей.
5. **Переключить режим:** `execution.mode=remote` (config.yaml/env/CLI) → **рестарт** backend'а
   (переключатель — параметр запуска; рестарт — через graceful shutdown с exit 75,
   `packages/core/src/server/restart.ts`).
6. **Проверить:** exec-вызовы идут в исполнитель (по журналам и сериям
   `synth_executor_*` — шаг 7d), файлы в workspace те же, git-тулы работают (через `ExecutionPort`, шаг 5.2 плана этапа —
   ADR-077, SSH-материал `secrets[]`), MCP stdio (B1+B2) — тулы `{server}_{tool}` видны в сессии.

**Обратимо:** да — возврат `execution.mode=inline` + рестарт возвращает исполнение в процесс
backend'а. Данные не затронуты (workspace — тот же том, состояние — та же БД).

### 11.2. split (`remote`) → all-in-one (`inline`)

1. Остановить/смасштабировать в ноль пул worker'ов (или оставить — они просто простаивают).
2. `execution.mode=inline` → рестарт backend'а. Backend должен иметь toolchain в образе — то есть
   образ со **flavor'ом** (PROP-082), иначе `execute_shell`/`grep_files` в inline-режиме упрутся в
   детект зависимостей (ADR-078) и будут недоступны.

**Обратимо:** да. **Необратимо** на этом этапе — ничего: формат данных не меняется, миграции схемы не
нужны.

### 11.3. Что необратимо

На текущем этапе — **ничего**. Обратимость ломается только если дойти до workspace-v2/объектного
хранилища (шаг 11): перенос workspace в объектное хранилище — миграция данных с обратной
совместимостью (нужен dual-read/dual-write или явная миграция проекта).

---

## 12. Что уже есть и открытые вопросы

### 12.1. Что уже есть

Фактическое состояние: контур исполнения реализован (ADR-135, протокол исполнителя 10) — исполнение идёт через `ExecutionPort`, а топология (`inline`/`remote`) выбирается конфигурацией. Исторические утверждения о «едином процессе без шва» относятся к состоянию до ADR-135.

| Факт | Где |
|---|---|
| Исполнение — через единый `ExecutionPort` (ADR-135): в `inline` — в процессе backend/core, в `remote` — на исполнителе; за портом `sh -c` (`execute_shell`), `rg` (`grep_files`), `git` (argv), MCP stdio `spawn` | `packages/core/src/execution/ports/execution-port.ts:1`, `packages/core/src/execution/inline-execution-port.ts:1`; `packages/core/src/engine/tools/shell.ts`, `packages/core/src/engine/tools/search.ts`, `packages/core/src/engine/tools/git.ts`, `packages/core/src/engine/mcp/client.ts` |
| `execute_shell`: таймаут 30 с, `maxBuffer` 10 МБ, `env: { ...process.env, HOME: … \|\| '/root' }` (наследует весь process.env) | `packages/core/src/engine/tools/shell.ts:14`, `:51`, `:52` |
| Обрезка вывода: 100 КБ (shell), 20 КБ (git), 200 строк (rg) | `packages/core/src/engine/tools/shell.ts:13`, `packages/core/src/engine/tools/git.ts:16`, `packages/core/src/engine/tools/search.ts:57` |
| `git`: argv-массив без shell, `mergedEnv = { ...process.env, ...env }`, containment `resolveRepoCwd` (симлинки) | `packages/core/src/engine/tools/git.ts:29`, `:30`, `:52` |
| `git`-сервис (ранее `simple-git`, теперь `execFile`-слой `git/exec.ts`): env санитизируется (`sanitizeGitEnv` вырезает `git*` и blocklist `EDITOR`/`VISUAL`/`PAGER`/`SSH_ASKPASS`…), `GIT_TERMINAL_PROMPT=0` | `packages/core/src/git/exec.ts:38`, `:78`; `packages/core/src/git/git-service.ts:1` |
| MCP stdio: `StdioClientTransport`; в `inline` — в процессе backend/core, в `remote` — на исполнителе (`/mcp/*`, протокол ≥ 2, ADR-135); SDK мержит `getDefaultEnvironment()` (whitelist HOME/PATH) | `packages/core/src/engine/mcp/client.ts:159`, `:169`; `packages/core/src/engine/mcp/executor-mcp-source.ts:1` |
| Детект бинарников `git`/`rg`/`sh`/`bash`: `probeBinary` → `execFileAsync(bin, ['--version'], { timeout: 3000 })`; ENOENT → `false`, прочие ошибки → `true` (**fail-open**); кэш детекции — **по экземпляру порта** (`WeakMap`), не модульного уровня (после шага A: локальная проба inline не должна отравлять remote-кэш) | `packages/core/src/engine/tools/runtime-deps.ts:77`, `:79`, `:92` |
| Причины недоступности тула: `mode`/`role`/`dependency`/`workspace`/`storage`; порядок проверок storage→role→mode→dependency→workspace; `WORKSPACE_CAPABILITIES` | `packages/core/src/engine/permission/availability.ts:22`, `:28`, `:94`, `:147`, `:152` |
| При деградации хранилища доступны только `skill`/`web_fetch`/`web_search`, прочие — `unavailable(storage)` | `packages/core/src/engine/permission/availability.ts:54`, `:113` |
| Workspace: provisioning в backend'е — `resolveWorkspaceForLocalProject`, `validateManagedWorkspacePath`, `provisionManagedWorkspace` (атомарный `mkdir` без `recursive`), единая точка `provisionWorkspace` | `packages/core/src/engine/workspace-provision.ts:47`, `:109`, `:179`, `:207`, `:232` |
| `storage.workspacesRoot` и `defaultWorkspace` по умолчанию пустые | `packages/shared/src/config/defaults.ts:25`, `:26` |
| Образы: `node:22-alpine`, **ни одного `apk add`** → нет `git`/`rg`/`python`/`ssh`; в runtime-стадии standalone-образа нет ни одного `RUN`; `EXPOSE 4300`, `VOLUME ["/var/synth/data"]`; `USER 1000` (ADR-137), `HOME=/home/synth`, `/var/synth/data` принадлежит `1000:1000` | `docker/Dockerfile:62`, `:91`, `:93`; `docker/Dockerfile.backend:48`; `docker/Dockerfile.ui:25`, `:56` |
| В образах backend'а нет `EXPOSE`/`VOLUME`/`HEALTHCHECK`; все runtime-образы non-root — backend/executor `USER 1000`, UI — `nginxinc/nginx-unprivileged` (uid 101), ранее UI был nginx под root | `docker/Dockerfile.backend:48`, `:69`; `docker/Dockerfile.ui:25`, `:58` |
| Образ UI: адрес backend'а **из окружения** — nginx-конфиг стал шаблоном (`envsubst` официального образа) с фильтром `NGINX_ENVSUBST_FILTER=SYNTH_BACKEND_URL|SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` (переменные nginx `$host`/`$remote_addr` не подменяются); дефолт образа `http://synth-backend:5000`, в чарте — Service backend'а текущего релиза (`ui.extraEnv.SYNTH_BACKEND_URL`); лимит тела запроса — `client_max_body_size` из `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE`, значение **вычисляет** `docker/ui-entrypoint.d/15-synth-body-size.envsh` из прикладных лимитов: `max(SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE, SYNTH_MAX_UPLOAD_BYTES, 100 МиБ) + 1 МиБ` (для 100 МиБ — `101m`); явный env (Helm `ui.clientMaxBodySize`) — override | `docker/Dockerfile.ui:54`, `:63`, `:69`; `docker/ui-entrypoint.d/15-synth-body-size.envsh`; `docker/nginx-ui.conf.template:25`; `charts/synth/templates/ui-deployment.yaml:45`; `charts/synth/values.yaml:718` |
| CI: сборка образов kaniko (`gcr.io/kaniko-project/executor:v1.24.0`), три образа, push в `gitverse.ru` + `ghcr.io`, `--push-retry=3`; **registry-cache не включён**; **smoke-тестов нет** | `.gitverse/workflows/release.yaml:321`, `:378`, `:392`, `:407`, `:389` |
| Квота реестра: только версионные теги; на 0.9.0 вышло 607,4 МБ из 500 | `.gitverse/workflows/release.yaml:308` |
| Чарт: `backend.replicaCount: 1` («Хранилище JSON-файлы → НЕ масштабируется»), PVC `data` → `/var/synth/data`, `accessMode: ReadWriteOnce`; RWX-варианта для **workspace** не было до шага 7c | `charts/synth/values.yaml:16`, `:11`, `:45`; `charts/synth/templates/backend-pvc.yaml:16` |
| В чарте **нет** `Role`/`RoleBinding`, `ResourceQuota` — есть только ServiceAccount'ы; `NetworkPolicy` добавлен для пула исполнителей на шаге 7c | `charts/synth/templates/serviceaccount.yaml:1`; `charts/synth/templates/executor-networkpolicy.yaml:1` |
| Probes backend'а — оба `GET /health` (не `/ready`): деградация БД — штатный сценарий | `charts/synth/values.yaml:103`, `:107`, `:97` |
| `runAsUser: 1000`, `runAsNonRoot: true`, `allowPrivilegeEscalation: false`; UI — `fsGroup: 101` | `charts/synth/values.yaml:113`, `:115`, `:118`; `:503` |
| Секреты в чарте — только из Secret (`SYNTH_POSTGRES_PASSWORD`, `SYNTH_METRICS_TOKEN`, `SYNTH_BOOTSTRAP_SERVICE_KEYS`, `SYNTH_API_KEY`), в ConfigMap/values — никаких значений | `charts/synth/templates/backend-deployment.yaml:82`, `:100`, `:125`, `:137` |
| Наблюдаемость: реестр с лимитом 2000 серий, рендер 0.0.4, `/metrics` (404/401/`no-store`), `/health` + `/ready` | `packages/core/src/metrics/registry.ts:19`, `:27`; `packages/core/src/server/routes/metrics.ts:52`, `:56`, `:63`, `:82`; `packages/core/src/server/routes/health.ts:63`, `:65` |
| Метрики пула исполнителей: `synth_executor_queue_depth`/`_workers_busy`/`_wait_seconds`/`_commands_total` на стороне control plane (коллектор `createExecutorMetricsCollector`), `synth_executor_commands_total`/`_exec_duration_seconds`/`_inflight`/`_mcp_servers` — на исполнителе (его `/metrics`) | `packages/core/src/metrics/collectors/executor.ts:1`; `packages/core/src/execution/ports/execution-port.ts:259`; `packages/executor/src/metrics.ts:1`; `packages/executor/src/server.ts:483` |
| `synth_sessions_active` / `synth_queue_pending` — про сессии и очередь **сообщений**, не про исполнение | `packages/core/src/metrics/collectors/sessions.ts:26`, `:30` |
| Порт исполнения: `ExecutionPort` + `InlineExecutionPort` + контрактный suite (шаг 1) | `packages/core/src/execution/ports/execution-port.ts:1`, `packages/core/src/execution/inline-execution-port.ts:1`, `packages/core/src/execution/contract/execution.ts:1` |
| Секция `execution` в конфиге, env `SYNTH_EXECUTION_*`, CLI `--execution-mode`, fail-closed на старте (шаг 3) | `packages/shared/src/config/execution.ts:1`, `packages/shared/src/config/types.ts:178`, `packages/shared/src/config/defaults.ts:32`, `packages/core/src/execution/startup.ts:1`, `packages/core/src/main.ts:110` |
| `RemoteExecutionPort`, пакет `@itphx/synth-executor`, exec-API (`/exec`, `/capabilities`, `/health`), токен `synth_exec_…` (backend — файлом, worker — значением) и чарт split-развёртывания (`executor.*`) — **реализованы** (шаги 7a–7c); **MCP-stdio** — **реализовано**: исполнитель хостит серверы (`SYNTH_EXECUTOR_MCP_SERVERS`, `/mcp/servers`, `/mcp/tools`, `/mcp/call` — эндпоинты протокола 2), control plane подключён (`ExecutorMcpSource`; **актуальная версия протокола — 10**: перестановка таймаута фонового процесса `POST /exec/:id/timeout` + признак `features.backgroundRetime` (ADR-145); проба переднего плана PTY `GET /pty/:id/foreground`; PTY-сессии `/pty/open`/`/pty/:id/input`/`/pty/:id/resize`/`/pty/:id/close`/`/pty/:id/status`/`/pty/:id/stream` + признак `features.pty` (план терминалов Ф2a); FS-операции `/fs/stat`/`/fs/realpath`/`/fs/list`/`/fs/read-text`/`/fs/sniff`/`/fs/read-bytes`/`/fs/read-raw`/`/fs/write-file`/`/fs/mkdir`/`/fs/remove`/`/fs/rename`/`/fs/download`/`/fs/upload`/`/fs/hash` + признак `features.fs`, ADR-135 Ф1/Ф2a/Ф2b/Ф3a/Ф3b; ssh-агент для секрета вызова `mode`/`features.sshAgent` и секреты в фоновом запуске `secrets[]`/`features.secretsSpawn`, PROP-124 §2/§7; вложения MCP-результата `attachments[]`/`features.mcpAttachments`, ADR-115; секреты вызова `secrets[]` — протокол 4, ADR-077 «Обновлено 2026-10-26», (б)); осталось: образ worker'а и flavor'ы — [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md) (шаги 4–6); git через `ExecutionPort` вместо `simple-git` — **выполнено**; **метрики `synth_executor_*` + `/metrics` исполнителя + алерты + runbook — выполнено** (шаг 7d) | `packages/core/src/execution/remote.ts:1`, `packages/executor/src/protocol.ts:1`, `packages/executor/src/mcp.ts:1`, `packages/executor/src/secrets.ts:1`, `packages/core/src/engine/mcp/executor-mcp-source.ts:1`, `packages/core/src/metrics/collectors/executor.ts:1`, `packages/executor/src/metrics.ts:1`, `charts/synth/templates/executor-deployment.yaml:1` |
| Слой хранения — образец портов: 30 доменных портов, контрактный suite, `createFileStorage`/`createMemoryStorage`/`createPostgresStorage`/`createStorageContextAsync`/`buildStorageContext` | `packages/core/src/storage/ports/`, `packages/core/src/storage/contract/index.ts:1`, `packages/core/src/storage/storage-context.ts:467`, `:529`, `:599`, `:847`, `:917` |
| Ограничения >1 реплики: файловая БД не масштабируется; RWO PVC; `FileMutex` (эксклюзивный `mkdir` + stale-takeover) работает только на общем FS; `scheduler.leaderElection: none`, `crossProcessLocks: false` (в PG — `PgMutex`/`PgLeader`) | `charts/synth/values.yaml:11`, `:45`; `packages/core/src/storage/file-mutex.ts:33`, `:48`; `packages/core/src/storage/mutex.ts:7`; `packages/shared/src/config/defaults.ts:155` |
| Рестарт инстанса — graceful shutdown с exit code 75, режимы `disabled`/`process`/`supervisor` | `packages/core/src/server/restart.ts:20`, `:23`; `packages/core/src/main.ts:81` |
| Общий транспорт исходящих вызовов — `egressFetch` (ADR-099): единый источник доверия TLS/CA | `packages/core/src/security/tls.ts:302` |
| Формат service-key: `synth_svc_…` (префикс константой) — образец для токена исполнителя | `packages/core/src/storage/service-api-key-store.ts:19` |
| Локальные режимы: `dev.sh` — `SYNTH_RESTART_MODE=supervisor`, `SYNTH_DATA_DIR`, порты 5000/4300/5002, `SYNTH_CONFIG=packages/backend/config.yaml`; `standalone.sh` — порт 4400, host 127.0.0.1 | `scripts/dev.sh:30`, `:39`, `:46`, `:50`; `scripts/standalone.sh:74` |
| `docker-compose.yml` — только standalone-образ `synth` (+ профили `ollama`, `postgres`); backend и UI в compose не разведены | `docker-compose.yml:21`, `:91`, `:114` |
| S3/объектного хранилища нет | — |
| Корневого `config.yaml` в репозитории нет; есть `packages/backend/config.yaml` (`mcp.servers`, `llm.default*`, `storage.backend: postgres`, `storage.degradedMode: halt`) | `packages/backend/config.yaml` |

### 12.2. Дельта (что нужно сделать)

1. **Порт исполнения** в core: `ExecutionPort` / `ExecRequest` / `ExecResult`, реализации
   `InlineExecutionPort` и удалённой; контрактный suite на обе (по образцу
   `packages/core/src/storage/contract/index.ts`). — **сделано**
2. **Рефакторинг 5+ точек исполнения** на порт без изменения поведения: `shell.ts`, `search.ts`,
   `git.ts`, `inline-shell.ts`, `runtime-deps.ts`. — **сделано**
3. **Секция `execution` в конфиге** (`packages/shared/src/config/types.ts` + `defaults.ts` +
   `env-overrides.ts`): `mode`, `remote.url`, `remote.timeoutMs`, `remote.concurrency`,
   `remote.failMode`, `remote.tokenSecret`; env `SYNTH_EXECUTION_*`; CLI `--execution-mode`;
   fail-closed на неизвестном `mode`. — **сделано**
4. **Executor-сервис**: отдельный in-tree пакет `@itphx/synth-executor`
   (`packages/executor`, по образцу драйвера хранилища — ADR-097/ADR-096) с
   exec-API (HTTP/1.1 + JSON: `/exec`, `/capabilities`, `/health`), тем же рантаймом,
   что и inline; клиент удалённого порта — через `egressFetch` (ADR-099), bearer
   `synth_exec_…`, опционально mTLS; containment `cwd` — на стороне исполнителя. — **сделано**
5. **Токен исполнителя**: формат `synth_exec_…`, хранение — Secret/файл (инвариант 13), выдача —
   через существующий контур секретов; в UI — write-only (по образцу `SYNTH_METRICS_TOKEN`). —
   **сделано** (чтение из файла по `execution.remote.tokenSecret`)
6. **Образ `synth-executor`**: новый Dockerfile с toolchain'ом (пересечение с flavor'ами PROP-082);
   arm64-сборка без QEMU (установка пакетов — в builder-стадии). — **остаток**
7. **CI**: шаг сборки `synth-executor`, registry-cache, smoke-тест образа worker'а; решение по
   реестру (квота 500 МБ) — отдельный репозиторий или Docker Hub. — **остаток**
8. **Чарт**: значения `execution.*` и `executor.*`; шаблоны `executor-deployment.yaml`,
   `executor-service.yaml`, PVC общего workspace (RWX), `NetworkPolicy` для worker'а, токен из
   Secret; `executor.enabled` — переключатель split-развёртывания. — **реализовано (шаг 7c)**
9. **Наблюдаемость**: метрики `synth_executor_queue_depth`, `synth_executor_workers_busy`,
   `synth_executor_wait_seconds` и `synth_executor_commands_total{outcome}` (control plane) +
   `synth_executor_commands_total{outcome}`, `synth_executor_exec_duration_seconds`,
   `synth_executor_inflight`, `synth_executor_mcp_servers{status}` (исполнитель); `/metrics`
   исполнителя (`SYNTH_EXECUTOR_METRICS_ENABLED`, выключен по умолчанию); скрейп пула отдельным
   job'ом; алерты в `charts/synth/files/alerts/` (группа `synth-executor`). —
   **сделано** (шаг 7d; серии двух сторон **не суммируются** — см. §9)
10. **Детект зависимостей (ADR-078)** в split-режиме — спрашивать исполнителя, а не локальный
     `execFile` (иначе backend считает `git`/`rg` доступными там, где их нет). — **остаток**
11. **Миграции**: `synth storage migrate --to postgres` (уже есть) + процедура переключения
     топологии в `docs/MAINTENANCE.md`; миграции схемы БД для порта исполнения не требуются (состояние
     исполнителя эфемерно). — **остаток** (runbook)
12. **Документация**: `docs/CONFIGURATION.md` (секция `execution`), `docs/API_V2.md` (если exec-API
     станет публичным — не планируется), `docs/OBSERVABILITY.md` (новые метрики), `charts/synth/README.md`
     (примеры split-развёртывания), `docs/TROUBLESHOOTING.md` (исполнитель недоступен). — **частично**
13. **Перенос MCP stdio в исполнитель (шаг 9/B1+B2)**: исполнитель поднимает MCP-серверы у себя
     (`SYNTH_EXECUTOR_MCP_SERVERS`), отдаёт инструменты и вызовы по HTTP (`/mcp/servers`,
     `/mcp/tools`, `/mcp/call`; эндпоинты протокола 2), а control plane к ним подключён
     (`ExecutorMcpSource` + `attachExecutorMcpSource`, тулы `{serverName}_{toolName}`, e2e на живом
     исполнителе). — **сделано (B1+B2)**; остаток шага 9 — `inline-shell`
14. **Git через порт вместо `simple-git`**: git-операции control plane — argv через существующий
     `ExecutionPort` (`requires: ['git']`), публичный API `GitService` сохраняется, пакет
      `simple-git` удалён из core; SSH-ключи — аддитивное поле `secrets[]` в `POST /exec`
      (протокол 4): значение ключа → материализация в tmp исполнителя (`mkdtemp`, 0700/0600),
      удаление в `finally` + sweep `synth-ssh-*` при старте; CA — конфигурация исполнителя
      (`SYNTH_EXECUTOR_TLS_CA_FILE` → `GIT_CONFIG_*`), не поле протокола. — **сделано**
      (ADR-077, «Обновлено 2026-10-26», (а)/(б)/(в))

### 12.3. Порядок реализации

План **общий с [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md)** — нумерация шагов единая;
владелец шага указан в таблице.

| Шаг | Содержание | Владелец | Зависимость от PostgreSQL |
|---|---|---|---|
| **1** | Порт исполнения `ExecutionPort` + `InlineExecutionPort`: вынести 5+ точек исполнения за порт **без изменения поведения**; контрактный suite | общий | не нужна |
| **2** | Multistage Dockerfile + distro-aware скрипты тиров + flavor `core` → all-in-one образ `synth-backend:<v>-core` | PROP-082 | не нужна |
| **3** | Секция `execution` в конфиге (`mode`, `remote.*`), env `SYNTH_EXECUTION_*`, CLI `--execution-mode`, fail-closed на неизвестном `mode` | общий | не нужна |
| **4** | Flavor'ы `dev`/`devops` (alpine-ветка) | PROP-082 | не нужна |
| **5** | Flavor'ы `browser`/`full` (debian-ветка, Playwright) + образ worker'а `synth-executor:<v>-<flavor>` | PROP-082 | не нужна |
| **6** | CI: публикация (лёгкие образы — `gitverse.ru`/`ghcr.io`, тяжёлые — Docker Hub), registry-cache, smoke-тесты на каждый flavor, `scripts/docker-cleanup.mjs` под новые репозитории | PROP-082 | не нужна |
| **7a** | Executor-сервис: пакет `@itphx/synth-executor` (`packages/executor`, по образцу драйвера хранилища — ADR-097/ADR-096) с exec-API (HTTP/1.1 + JSON: `/exec`, `/capabilities`, `/health`, containment `cwd`, токен `synth_exec_…`) + клиент удалённого порта (`egressFetch`, ADR-099) + прогон контрактного suite порта против исполнителя (в core, `packages/core/src/execution/contract/`) | ADR-077 | не нужна |
| **7b** | Подключение по `execution.mode=remote`: динамический `import()` пакета (fail-closed), `execution.remote.failMode`/`concurrency`, пул адресов (выбор по кругу, проба следующего при ошибке соединения) | ADR-077 | не нужна (нужна для >1 реплики control plane) |
| **7c** | Helm: значения `executor.*` (Deployment/Service/пул), RWX-том общего workspace, токен — из Secret, `NetworkPolicy` для worker'а; **фаза 1** матрицы (`execute_shell`/`grep_files`/`python`) | ADR-077 | не нужна |
| **7d** | Метрики `synth_executor_*` + `/metrics` исполнителя + runbook (переключение топологии, диагностика «исполнитель недоступен») — **реализовано** (серии control plane и исполнителя, скрейп пула, алерты `synth-executor`, runbook в `docs/MAINTENANCE.md`) | ADR-077 | не нужна |
| **8** | **Фаза 2** матрицы: git-тулы + доставка SSH-материала в исполнителя. Решение — ADR-077 («Обновлено 2026-10-26»): git через `ExecutionPort` (`requires: ['git']`, без новых git-эндпоинтов), SSH — `secrets[]` в `POST /exec` (протокол 4). **Реализовано** (шаг 5.2 этапа 0.12.4) | ADR-077 | не нужна |
| **9** | **Фаза 3** матрицы: MCP stdio-серверы и inline-shell. **B1+B2 — сделано**: исполнитель хостит MCP-серверы (`SYNTH_EXECUTOR_MCP_SERVERS`, `/mcp/*`, эндпоинты протокола 2), control plane подключён (`ExecutorMcpSource`, тулы `{serverName}_{toolName}`, e2e); остаток — `inline-shell` | ADR-077 | не нужна |
| **10** | Изоляция и квоты (`NetworkPolicy`, `ResourceQuota`/`LimitRange`, лимиты worker'а, без `docker.sock`); детект зависимостей (ADR-078) на стороне исполнителя. Наблюдаемость (метрики `synth_executor_*`, `/metrics` исполнителя, алерты) — **сделано** (шаг 7d); остаток — квоты (`ResourceQuota`/`LimitRange`) | ADR-077 | не нужна |
| **11** | Workspace-v2: per-worker копия или S3-совместимое объектное хранилище (снимает «один RWX-том на всех») | ADR-077 | желательна |
| **12** | Миграции и документация: переключение топологии (runbook — `docs/MAINTENANCE.md`), секция `execution` в `docs/CONFIGURATION.md`, метрики в `docs/OBSERVABILITY.md`, примеры в `charts/synth/README.md`, диагностика в `docs/TROUBLESHOOTING.md`; compose-сценарии all-in-one/split | общий | не нужна |

Шаги 1–3 и 6 не требуют PostgreSQL и могут идти до перехода на БД; подшаг **7b** — первый,
где PG нужна для полного эффекта (несколько реплик control plane); шаги 1, 2, 3, 4, 5, 6, 7a, 7c,
7d, 10, 12 от PG не зависят. Шаги 8–12 идут после 7a–7d: 8 и 9 — фазы 2 и 3 матрицы, 10 —
изоляция/квоты и наблюдаемость, 11 — workspace-v2, 12 — миграции и документация.

Split-топология технически возможна и при одной реплике control plane (пул worker'ов масштабируется независимо); PostgreSQL обязателен для масштабирования самого control plane — больше одной реплики.

### 12.4. Открытые вопросы

**Сделано** (не открытые вопросы, а выполненная работа — детали в §12.2 «Дельта» и §4.2.2):

- **Доставка SSH-материала и CA в исполнитель** (фаза 2) — **реализовано**: приватные ключи
  проектов едут **на время вызова** полем `secrets[]` в `POST /exec` (протокол 4) и
  материализуются в tmp исполнителя (`mkdtemp` `synth-ssh-*`, каталог 0700/ключ 0600, удаление в
  `finally` + sweep `synth-ssh-*` при старте) — без общего Secret-тома и без мастер-ключа в
  исполнителе; CA — **конфигурация** исполнителя (`SYNTH_EXECUTOR_TLS_CA_FILE` →
  `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`), применяется при старте (ADR-099),
  а `gitCaConfig()` control plane в remote-режиме не применяется. Старый исполнитель (протокол
  < 4) → fail-closed `ESECRETS`: команда без ключа не выполняется.
- **Режим доставки секрета и секреты в фоновом запуске** (PROP-124 §2/§7) —
  **реализовано** (протокол 6): `mode: 'agent'` — эфемерный `ssh-agent` на время вызова
  (ключ удаляется с диска после `ssh-add`), признак `features.sshAgent`; `secrets[]` в
  `POST /exec/spawn` — те же разбор и лимиты, материал гасится вместе с процессом, признак
  `features.secretsSpawn`. Оба признака — **требования**: нет признака — адрес не
  выбирается, тихого запуска без ключа нет.

**Закрыто решениями выше** (не открытые):

- Переключатель топологий — закрыт: `execution.mode`, параметр запуска, дефолт `inline`.
- Способ размещения в K8s — закрыт: статический пул Deployment + очередь в backend (вариант (а));
  (б) и (в) — эволюция.
- Матрица «что уезжает» по фазам — закрыта (1: shell/rg/python; 2: git+SSH; 3: MCP stdio/inline-shell);
  FS-роуты, provisioning, git-реестр, хранение, LLM-вызовы, permission-слой — не уезжают.
- Поведение при недоступности исполнителя — закрыто: `failMode: fail` (fail-closed) по умолчанию;
  `inline-fallback` — только явной настройкой.

**Реально открытые:**

- **Per-worker workspace против общего.** Общий том (RWX) — просто, но даёт всем исполнителям доступ
  ко всем workspace'ам проектов (ограничение — «исполнитель не видит чужих workspace» перестаёт
  работать на уровне тома; остаётся на уровне `cwd`). Per-worker копия — изоляция, но рассинхрон и
  стоимость. Связано с workspace-v2/объектным хранилищем (шаг 11).
- **HA пула.** Статический пул: что происходит при недоступности **всех** worker'ов (fail-closed →
  инструменты недоступны)? Нужен ли circuit breaker с автоматическим переходом в `inline-fallback`?
  Сейчас переход только явной настройкой — это осознанно (fail-closed), но требует runbook'а.
- **Образ worker'а: отдельный или общий с backend'ом.** Отдельный (`synth-executor`) даёт чистое
  разделение секретов и меньший образ control plane; общий (один образ, разные роли через env) —
  проще CI и не нужен четвёртый образ в реестре (квота 500 МБ). Нужно решение до шага 5 (образ
  worker'а `synth-executor:<v>-<flavor>`).
- **Взаимодействие с ADR-113** (реестр фоновых процессов). `execute_shell { background: true }` и
  пул исполнителей — один и тот же механизм исполнения; реестр процессов должен быть общим (иначе
  фоновая команда «уедет» в worker'а, а UI-реестр останется в backend'е).
- **Стоимость и квоты.** Кто платит за worker'ов (node pool, диск под workspace, квоты namespace)?
  Нужны ли `ResourceQuota`/`LimitRange` в namespace'е и кто их администрирует.
- **Отмена exec-вызовов при рестарте backend'а.** Сейчас вызовы обрываются; нужен ли endpoint отмены
  на исполнителе, чтобы команда не «работала вхолостую» после рестарта control plane.
- **Секьюрность multi-tenancy пула.** Если пул общий для нескольких проектов/пользователей — нужен
  ли per-tenant лимит и учёт в метриках (лейблы `tenant`/`project` в ADR-094 **запрещены** для
  session_id/user_id — как считать квоты без лейблов).

---

## Связи

- [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md) «Инструментальное окружение исполнения» — решение:
  порт `ExecutionPort`, режим `remote`, fail-closed.
- [ADR-096](./arch_decisions/adr-096-storage-layer.md) «Единый слой хранения» — образец доменного порта.
- [ADR-097](./arch_decisions/adr-097-storage-provider-class.md) «Класс расширения «хранилище»» — образец
  контрактного suite и optional-пакета с динамическим `import()`.
- [ADR-099](./arch_decisions/adr-099-egress-tls-trust.md) «Единый egress-слой» — доверие к исполнителю, транспорт.
- [ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md) «Обслуживание инстанса» — рестарт (exit 75).
- [ADR-094](./arch_decisions/adr-094-observability-metrics.md) «Наблюдаемость» — контракт имён метрик.
- [ADR-075](./arch_decisions/adr-075-project-workspace-provisioning.md) «Окружение проекта» — provisioning остаётся в backend'е.
- [ADR-076](./arch_decisions/adr-076-git-repo-registry-ssh.md) «Реестр git-репозиториев и доступ (SSH)» — фаза 2.
- [ADR-078](./arch_decisions/adr-078-runtime-dependency-availability.md) «Авто-отключение инструментов» — детект на стороне исполнителя.
- [ADR-071](./arch_decisions/adr-071-mcp-servers-prompt.md) «MCP» — MCP-реестр остаётся в control plane.
- [ADR-036](./arch_decisions/adr-036-llm-gateway.md) «LLM Gateway» — в исполнителе LLM-ключей нет.
- [ADR-038](./arch_decisions/adr-038-npm-packages.md) «Монорепо как набор npm-пакетов» — сборка/публикация.
- [ADR-023](./arch_decisions/adr-023-configuration.md) «Конфигурация» — приоритет CLI > env > config.yaml > defaults.
- [ADR-052](./arch_decisions/adr-052-public-api-platform.md) «Публичная API-платформа» — образец машинных ключей.
- [ADR-077](./arch_decisions/legacy/adr-077-runtime-toolchain.md) «Инструментальное окружение исполнения» — all-in-one топология и состав образов (ранее PROP-082).
- [ADR-113](./arch_decisions/adr-113-background-processes.md) «Фоновые процессы» — общий реестр фоновых процессов.
- [ADR-114](./arch_decisions/adr-114-git-worktrees.md) «Git worktrees» — персональный cwd как будущая единица работы на исполнителе.
- [PROP-080](./arch_decisions/prop-080-managed-hybrid-modes.md) / [PROP-081](./arch_decisions/prop-081-hybrid-policy-leak-protection.md) — гибрид: где исполняется local vs managed.
- [ADR-132](./arch_decisions/adr-132-ui-terminal.md) «UI-терминал» — PTY/attach вне объёма.
- [docs/CONFIGURATION.md](./CONFIGURATION.md) — конфигурация (секция `execution`).
- [docs/OBSERVABILITY.md](./OBSERVABILITY.md) — каталог метрик (`synth_executor_*`).
- [docs/PUBLISHING.md](./PUBLISHING.md) — сборка Docker/Helm.
- [docs/MAINTENANCE.md](./MAINTENANCE.md) — runbook (процедура переключения топологии).

## История

- 2026-10-21 — переработано: split-топология (control plane + отдельные контейнеры-исполнители) как предмет
  ADR-077, единый переключатель `execution.mode`, порт `ExecutionPort`, all-in-one вынесен в PROP-082;
  упаковка исполнителя — отдельный in-tree пакет `@itphx/synth-executor` по образцу слоя хранения
  (ADR-097), транспорт — HTTP/1.1 + JSON (exec-API `/exec`/`/capabilities`/`/health`), containment `cwd` —
  на исполнителе; шаг 7 разбит на 7a–7d.
- 2026-10-21 — шаги 1, 3, 7a, 7b: порт исполнения (union shell/argv, типизированная `ExecutionError`,
  inline-реализация + контрактный suite), секция `execution` в конфиге (fail-closed), пакет исполнителя
  (exec-API, containment `cwd`, клиент удалённого порта `./client`), подключение по `execution.mode=remote`
  (динамический `import()`, чтение токена из файла, стартовая проверка режима).
- 2026-10-22 — шаг 7c: чарт split-развёртывания (значения `execution.*`/`executor.*`, шаблоны
  `executor-deployment.yaml`/`executor-service.yaml`/`executor-pvc.yaml`/`executor-networkpolicy.yaml`,
  общий том workspace (RWX) в backend и в пуле, токен из Secret — backend файлом, worker значением,
  fail-closed проверки рендера; при `executor.enabled: false` рендер не меняется); документ переведён в
  класс **Spec** — решение в ADR-077, детали здесь.
- 2026-10-26 — снято расхождение с кодом: MCP-stdio **реализовано целиком** (B1+B2, эндпоинты `/mcp/*`
  с протокола 2; на тот момент протокол был 3), «остатка B2» больше нет; §9 помечает серию
  `synth_executor_*` и `/metrics` исполнителя как **план** (шаг 7d); SSH/CA приведены к решению
  ADR-077 («Обновлено 2026-10-26»): ключи — `secrets[]` на время вызова (протокол 4), CA — конфигурация
  исполнителя; git вынесен в отдельный шаг (5.2 плана этапа) — ADR-077 (а).
- 2026-10-26 — **фаза 2 закрыта**: протокол **4** (`secrets[]` в `POST /exec`, `features.secrets`),
  материализация секрета на исполнителе (`mkdtemp` 0700/ключ 0600, удаление в `finally` + sweep
  `synth-ssh-*` при старте), CA исполнителя (`SYNTH_EXECUTOR_TLS_CA_FILE` → `GIT_CONFIG_*`),
  fail-closed `ESECRETS` для старого исполнителя; §4.2.2 — раздел
  «Секреты вызова и доверие git».
- 2026-10-26 — **шаг 7d закрыт**: §9 переведён из «план» в «реализовано» — метрики control plane
  (`synth_executor_queue_depth`/`_workers_busy`/`_wait_seconds`/`_commands_total`) и исполнителя
  (`_commands_total`/`_exec_duration_seconds`/`_inflight`/`_mcp_servers`), собственный `/metrics`
  исполнителя (`SYNTH_EXECUTOR_METRICS_ENABLED`, выключен по умолчанию), скрейп пула отдельным job'ом
  (`executor.networkPolicy.metricsIngress`), алерты `synth-executor`; значения чарта
  `executor.metrics.enabled` и `executor.networkPolicy.metricsIngress`. Серии двух сторон
  **не суммируются** (`commands_total` считает разное) — различать по `job`.
- 2026-10-27 — **протокол 5: вложения MCP-результата** (ADR-115). `POST /mcp/call` отдаёт
  аддитивное `attachments[]` (`{mime, base64, name?}` — нетекстовые блоки `image`/`audio`/
  `resource.blob`, base64 без `data:`-префикса), признак — `features.mcpAttachments`;
  транспортные капы 25 МиБ на файл / 20 МиБ на вызов, при `isError` вложения не собираются.
  Байты в blob пишет только control plane (`AttachmentService` → `ToolResult.attachments`,
  шов `_injectToolAttachments`, тот же, что у `web_fetch({include_media})`). Деградация —
  **не отказ**: исполнитель протокола ≤ 4 отдаёт только текст, вызов не падает (поле
  аддитивное, версия для этого не проверяется).
- 2026-11-07 — **протокол 6: ssh-агент и секреты в фоновом запуске** (PROP-124 §2/§7).
  У секрета вызова появилось аддитивное поле `mode` (`git` | `agent`); `agent` —
  эфемерный `ssh-agent` (`SSH_AUTH_SOCK`/`SSH_AGENT_PID`), приватный ключ и
  askpass-скрипт удаляются с диска сразу после `ssh-add`; признак —
  `features.sshAgent`. `POST /exec/spawn` принимает `secrets[]` на тех же условиях,
  что `POST /exec` (тот же разбор и лимиты), материал гасится вместе с процессом;
  признак — `features.secretsSpawn`. Оба признака — **требования, а не деградация**:
  адрес без нужного признака в кандидаты не попадает, пул без такого адреса даёт
  отказ — тихого запуска без ключа нет. Уборка SSH-материала — общая реализация в
  core (`execution/ssh-sweep.ts`): критерий — «жив ли **владелец**» (`owner.pid`), а не
  «жив ли агент»; периодический reaper раз в 10 минут, первая уборка — сразу.
- 2026-11-12 — **протокол 7: FS-операции** (ADR-135 Ф1). Исполнитель отдаёт
  `POST /fs/stat`, `POST /fs/realpath`, `POST /fs/list` (bearer-токен, тело `{ path, cwd? }`;
  `cwd` проходит тот же containment, что и `cwd` команды, абсолютный `path` разрешён) и
  признак `features.fs`. Контракт порта расширен необязательным полем `fs`
  (`realpath`/`stat`/`readdir`); тул `list_directory` переведён на порт — в remote-режиме
  каталог читает исполнитель. Старый исполнитель (≤ 6) признака не объявляет ⇒ файловые
  тулы в remote **fail-closed** (`ExecutionFsUnavailableError`); `read_file` остаётся в
  control plane (следующий слайс).
- 2026-11-12 — **Ф1 (ADR-135), слайс 2: FS-порт и `read_file` на исполнителе.** Контракт
  порта расширен: `fs.readText`/`fs.sniff`/`fs.readBytes` (+ код ошибки `too_large`);
  правила чтения вынесены в общий модуль core `packages/core/src/execution/fs-text.ts`
  (потоковое чтение, нумерация `N: текст`, капы, детект бинаря, MIME по сигнатуре) —
  тем же кодом читает и исполнитель, поэтому формат вывода не зависит от топологии.
  Исполнитель отдаёт **аддитивные** роуты `POST /fs/read-text`, `POST /fs/sniff`,
  `POST /fs/read-bytes` (та же фича `features.fs`, протокол **7** не повышается).
  Тулы `list_directory` **и** `read_file` переведены на порт: листинг, текст, бинарный
  сниффер и байты медиа читает исполнитель; `read_file` больше не содержит `node:fs`
  (lint-инвариант «файловые тулы без `node:fs»» — `engine/tools/fs-tools-no-node-fs.test.ts`
  с allowlist остальных файлов). **Временное ограничение Ф1:** медиа больше **16 МиБ**
  (`MEDIA_TRANSPORT_CAP`) не перевозится — байты идут целиком в ответе порта;
  потоковая передача — **Ф3**.
- 2026-11-12 — **Ф2a (ADR-135), слайс 3a: запись на порту исполнения.** Контракт порта
  расширен методами `fs.writeFile`/`fs.mkdir`/`fs.remove` (аддитивно, протокол **7** не
  повышается). Правила записи вынесены в общий модуль core
  `packages/core/src/execution/fs-atomic.ts` (`writeTextFileAtomic`/`mkdirRecursive`/`removePath`):
  атомарная запись (tmp → `rename`), создание родительских каталогов, сохранение `mode`
  существующего файла, разыменование симлинка, фоллбэк на прямую запись при отказе по
  правам; тем же кодом пишет исполнитель. Исполнитель отдаёт **аддитивные** роуты
  `POST /fs/write-file` (`{path, cwd?, content}` → `204`, лимит тела 8 МиБ),
  `POST /fs/mkdir` (`{path, cwd?}` → `204`), `POST /fs/remove` (`{path, cwd?}` → `204`;
  файл или пустой каталог, рекурсии нет). Проверка периметра (симлинк-побег) вынесена в
  общий модуль `packages/core/src/execution/fs-perimeter.ts` и считается **по реальным
  путям точки исполнения**. Тулы `write_file`/`create_directory`/`delete_file` переведены
  на порт; `engine/tools/fs-write.ts` больше не содержит `node:fs` (lint-инвариант
  «файловые тулы без `node:fs`» — `engine/tools/fs-tools-no-node-fs.test.ts`, allowlist
  сокращён). **Остаток Ф2:** `edit_file`/`patch` — чтение пока локальное (временный мост
  `execution/fs-local-read.ts`), запись `edit_file` уже через общий атомарный модуль.
- 2026-11-12 — **Ф2b (ADR-135), слайс 3b: `edit_file` и `patch` на порту исполнения.**
  Контракт порта расширен методами `fs.readRawText(path, maxBytes)` (точный текст файла,
  UTF-8, **без нумерации строк** — правке нужен именно он) и `fs.rename(from, to)`
  (аддитивно, протокол **7** не повышается, та же фича `features.fs`). Общие реализации
  в core: `readRawTextFromFile` (`execution/fs-text.ts`, `too_large` — размер известен **до**
  чтения) и `renamePath` (`execution/fs-atomic.ts`; цель, которая уже существует, — отказ
  `invalid`, источника нет — `not_found`); тем же кодом работает исполнитель. Исполнитель
  отдаёт **аддитивные** роуты `POST /fs/read-raw` (`{path, cwd?, maxBytes}` → `200 {raw:{text,size}}`;
  кап тела `EXECUTOR_FS_MAX_READ_RAW_BYTES` = 16 МиБ) и `POST /fs/rename`
  (`{path, to, cwd?}` → `204`; обе стороны проходят резолв и containment). Тулы `edit_file`
  и `patch` переведены на порт целиком: чтение — `fs.readRawText`, сведения — `fs.stat`,
  бинарь — `fs.sniff`, запись — `fs.writeFile`, каталоги — `fs.mkdir`, удаление — `fs.remove`,
  перенос — `fs.rename`; периметр (симлинк-побег) — по реальным путям точки исполнения
  для **всех** путей правки (включая `rename` от/куда). Временный мост локального чтения
  `execution/fs-local-read.ts` и фасад `engine/tools/atomic-file-write.ts` **удалены**;
  общие помощники вызовов порта вынесены в `execution/fs-tool-call.ts` (`fsCall`/`statOrNull`).
  Lint-инвариант «файловые тулы без `node:fs`» — allowlist сокращён до шести файлов
  (вложения, `project-context`, `path-utils`, `search`). **Ф2 закрыт:** все файловые
  операции агента (чтение, запись, создание каталога, удаление, переименование) идут
  через порт исполнения.
- 2026-11-12 — **Ф3a (ADR-135), слайс 3c: бинарная передача файла и
  `attach_workspace_file`/`send_attachment` на исполнителе.** Контракт порта расширен
  методом `fs.download(path, maxBytes)` (аддитивно, протокол **7** не повышается, та же
  фича `features.fs`): байты файла едут **бинарно**, без base64 — base64 раздувал бы
  100 МиБ вложения до 133 МиБ. Исполнитель отдаёт **аддитивный** роут `POST /fs/download`
  (`{path, cwd?, maxBytes}` → бинарный ответ `application/octet-stream`, размер известен
  **до** чтения и едет в `content-length`/`x-synth-size`; `size > maxBytes` → `400
  too_large`; кап исполнителя `EXECUTOR_FS_MAX_DOWNLOAD_BYTES` = 100 МиБ; файл отдаётся
  **потоком** `createReadStream`, в памяти целиком не поднимается). **Не JSON-обёртка** —
  осознанное отличие от остальных FS-роутов. Тулы `attach_workspace_file` и
  `send_attachment` переведены на порт: сведения — `fs.stat`, байты — `fs.download`,
  периметр (симлинк-побег) — по реальным путям точки исполнения (общий
  `escapesWorkspace`); `node:fs` убран из обоих файлов. Lint-инвариант «файловые тулы без
  `node:fs`» — allowlist сокращён до **четырёх** файлов (`save-attachment`,
  `project-context`, `path-utils`, `search`). **Остаток Ф3:** `save_attachment` (Ф3b) —
  выгрузка медиа-части в workspace.
- 2026-11-12 — **Ф3b (ADR-135), слайс 3d: `save_attachment` на исполнителе —
  Ф3 закрыт.** Контракт порта расширен методами `fs.upload(path, bytes, {ifExists})`
  и `fs.hash(path)` (аддитивно, протокол **7** не повышается, та же фича
  `features.fs`); в `FsErrorCode` добавлен код `exists` (цель занята). Исполнитель
  отдаёт **аддитивные** роуты `PUT /fs/upload` (query `?path&cwd&ifExists=fail|overwrite`,
  тело — **сырые байты** `application/octet-stream`, ответ `204`; публикация атомарна и
  **без перезаписи**: занятая цель → `409 exists`; `ifExists=overwrite` — атомарная замена
  с сохранением прав; кап тела `EXECUTOR_FS_MAX_UPLOAD_BYTES` = 100 МиБ, больше →
  `413 payload_too_large`) и `POST /fs/hash` (`{path, cwd?}` → `200 {sha256}`; SHA-256
  считается **на исполнителе**, потоком — файл в память не поднимается). Тул
  `save_attachment` переведён на порт: сведения о цели — `fs.stat`, сверка содержимого —
  `fs.hash`, каталог — `fs.mkdir`, публикация — `fs.upload`; blob-объект читает сервис
  вложений (control plane), байты уходят в порт; периметр (симлинк-побег) — по реальным
  путям точки исполнения (общий `escapesWorkspace`); `node:fs`/`node:crypto` убраны из
  файла. Идемпотентность сохранена: совпалое содержимое → успех с `existing: true`,
  гонка (цель занята между проверкой и публикацией) разрешается той же сверкой по
  `fs.hash` + размеру. Lint-инвариант «файловые тулы без `node:fs`» — allowlist
  сокращён до **трёх** файлов (`project-context`, `path-utils`, `search`). **Ф3 закрыт:**
  вложения целиком на исполнителе (чтение — Ф3a, выгрузка в workspace — Ф3b).
- 2026-11-12 — **Ф4b-1 (ADR-135), слайс 4b-1: провайдер пулов и ленивый порт.**
  Конфиг (`packages/shared`): в `execution.remote` аддитивно `provider`
  (`static`|`http`, дефолт `static`) и `provisioner: { url, tokenSecret, timeoutMs }`
  (дефолт `10000`; сейчас — `150000`, см. §2); env — `SYNTH_EXECUTION_PROVIDER`,
  `SYNTH_EXECUTION_PROVISIONER_URL`, `SYNTH_EXECUTION_PROVISIONER_TOKEN` (путь/ссылка,
  **НЕ значение**), `SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS`. **Fail-closed:**
  неизвестное значение `provider` — ошибка конфигурации; `provider: http` без
  `provisioner.url` — ошибка на старте («куда обращаться» не задано).
  Core: новый `execution/pool-provider.ts` (`ExecutionPoolKey`/`poolKeyString` —
  `instance|project|session` × `exec|browser` × профиль; `StaticExecutionPoolProvider`;
  `HttpExecutionPoolProvider` — клиент протокола `/v1/pools`: `POST /v1/pools`,
  `POST …/touch`, `POST …/drain`, `DELETE …/{key}`, `GET /v1/capabilities`; bearer-токен
  из файла, кэш на процесс; значение токена не попадает в логи/тексты ошибок;
  `ExecutionPoolProviderError`) и новый `execution/pooled-port.ts`
  (`createPooledExecutionPort` — ленивое разрешение пула: `ensure` один раз на ключ,
  при ошибке кэш сбрасывается; `fs` делегирует, реального порта без `fs` →
  `ExecutionFsUnavailableError`; `executorMcp` не выставляется). Роутер:
  `portFor({profile, projectId, sessionId})` — при `provider: http` порты ленивые,
  кэш прокси по `poolKeyString`; без идентификатора области → `fallback: instance`
  либо `fail` (`ExecutionProfileUnavailableError`). Оркестратор передаёт
  `projectId`/`sessionId` сессии. **Остаток Ф4b:** сам сервис-provisioner (Ф4b-2).
- 2026-11-12 — **ADR-137 Ф2, слайс 137b-1: read-only rootfs в чарте, ownership-initContainer и
  fail-closed проверка `dataDir`.** §10.2 дополнен: `readOnlyRootFilesystem: true` по умолчанию у
  backend'а, исполнителя и provisioner'а (чарт `charts/synth`), writable-`emptyDir` на `/tmp` и
  `/home/synth` (у provisioner'а — только `/tmp`), opt-in init-контейнер смены владельца томов
  (`backend.ownershipInitContainer.enabled` / `executor.ownershipInitContainer.enabled`, по умолчанию
  `false`; работает от root → несовместим с PSS `restricted`; нужен только для hostPath/NFS — для
  PVC достаточно `fsGroup: 1000` + `fsGroupChangePolicy: OnRootMismatch`), fail-closed проверка
  записи в каталог данных (`storage/data-dir-check.ts`, `assertDataDirWritable` — вызывается в
  `server/app/deps.ts` и `backend/app/deps.ts` **до** инициализации хранилища; текст ошибки:
  `data directory "<path>" is not writable by uid <uid> (chown -R <uid>:<gid> "<path>")`).
  UI — исключение (nginx-unprivileged пишет `/etc/nginx/conf.d` при старте). **Остаток 137b-2:**
  NetworkPolicy классов профилей (`none|restricted|full`).
- 2026-11-12 — **ADR-137 Ф2, слайс 137b-2: сетевые классы пулов (`none|restricted|full`).**
  Чарт (`charts/synth`): values `executor.networkClass` (класс **статического** пула, дефолт
  `restricted`) и `executor.networkClasses.{enabled,restrictedEgress}`; неизвестный класс —
  **ошибка рендера** (fail-closed). Шаблон `templates/executor-network-classes.yaml` рендерит три
  NetworkPolicy (`synth-executor-executor-net-{none,restricted,full}`) с селектором **только** по
  подписи `synth.io/network`: `none` — `policyTypes: [Ingress, Egress]`, egress пуст (deny all, без
  DNS); `restricted` — DNS (kube-system, 53/udp+tcp) + `restrictedEgress`; `full` —
  `policyTypes: [Ingress]` (egress не ограничивается). Ingress у всех классов — от pod'ов backend'а
  и provisioner'а на `executor.service.targetPort`. Статический под исполнителя получил подпись
  `synth.io/network` (вне `spec.selector` — селектор Deployment'а неизменяем); подписи динамических
  пулов ставит **provisioner** (`profiles[].network`, дефолт `full`). Старая
  `executor-networkpolicy.yaml` при `networkClasses.enabled: true` **не рендерится** (union правил
  ослабил бы `none`/`restricted`; вместе с ней не применяется и `networkPolicy.metricsIngress`).
  Ограничения: политики в namespace чарта (поды пулов provisioner'а — там же), CNI должен
  поддерживать NetworkPolicy, селектор — только подпись класса.
- 2026-11-15 — **протокол 9: проба переднего плана PTY**. `GET /pty/:id/foreground` →
  `200 { foreground: { shellPid?, foregroundPgid?, command?, isShell } | null }` — что сейчас
  в фокусе терминала: оболочка или другая программа (`ssh`/`vim`/`top`). Факт берётся из
  ядра ОС, а не из эвристик по потоку вывода: `/proc/<shellPid>/stat` поле 8 (`tpgid`,
  разбор после последней `)`) → процесс с `pgrp == tpgid` (`comm`), fallback `ps`
  (`-o tpgid=` / `-eo pgid=,comm=`) для macOS. Любая ошибка — `null` (fail-open);
  `null` в ответе — «неизвестно», а не ошибка. Хэндл core (`createPtyHandle`) кэширует
  пробу 250 мс, склеивает одновременные вызовы и после `close()` отдаёт `null`.
  Клиент: `RemotePtyHandle.inspect` появляется **только** при `protocol >= 9` (у
  исполнителя 8 метода нет — «не умеет» отличимо от «не удалось»), открытие терминала
  версией не блокируется. Версия протокола повышена (новый маршрут).
- 2026-11-14 — **протокол 8: PTY-сессии исполнителя** (план терминалов, Ф2a). Исполнитель
  открывает псевдотерминал **у себя** (там, где toolchain и рабочий каталог): `POST /pty/open`
  (`{id?, cwd, shell?, args?, cols, rows, env?}` → `201 {id, pid?, cols, rows}`; `id` — ключ
  идемпотентности, повтор → `200` с тем же `id`), `POST /pty/:id/input` (`{data}`),
  `POST /pty/:id/resize` (`{cols, rows}`), `POST /pty/:id/close`, `GET /pty/:id/status`,
  `GET /pty/:id/stream?since=` (NDJSON `{"seq":n,"data":"…"}`; буфер повтора 256 КиБ, склейка
  кадров окном 10–15 мс). Сервис — `PtyService` (`packages/executor/src/pty-service.ts`): реестр
  сессий в памяти, containment `cwd` тем же `resolveContainedCwd`, лимит живых сессий, idle-reaper
  (таймер `unref`), закрытие всех сессий при остановке исполнителя. **Запуск — общий код core**
  (`InlineExecutionPort.openPty` → `getPtyProvider()`): собственного `spawn` у исполнителя нет.
  Признак — `features.pty`; контур выключается env `SYNTH_EXECUTOR_PTY=0` (тогда `501
  pty_unsupported`). Новые причины на проводе: `pty_unsupported` (501), `pty_not_found` (404),
  `pty_limit` (429). Env: `SYNTH_EXECUTOR_PTY`, `SYNTH_EXECUTOR_PTY_MAX` (4),
  `SYNTH_EXECUTOR_PTY_IDLE_MS` (2 дня), `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` (16 КиБ). Клиентская
  проводка в control plane — **Ф2b** (следующая фаза).
