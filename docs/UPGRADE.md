# Обновление Synth по версиям (UPGRADE)

> **Класс документа:** справочник перехода между версиями — **append-only**: запись версии
> дописывается при выпуске и задним числом не переписывается. Одна страница вместо чтения всех
> заметок: «что сделать руками» → «что произойдёт само» → «что сломалось в контрактах».
>
> Источник — пары заметок `docs/releases/<version>.md` / `<version>.en.md`; правила их оформления
> (обязательный раздел «Требуется действие», маркер `[!]`) — [PUBLISHING.md](./PUBLISHING.md)
> §«Описания релизов». Процедуры эксплуатации (бэкап, миграции, рестарт, откат) —
> [MAINTENANCE.md](./MAINTENANCE.md). Решения-основания — [ADR-091](./arch_decisions/adr-091-backup-restore-transfer.md)
> (бэкап/восстановление/перенос), [ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)
> (миграции/обновление/откат).

**Как читать.** Идёте с версии N на M — прочитайте все записи после N включительно.
«Требуется действие» — то, что делает человек; «Автоматически/миграции» — то, что делает сам инстанс;
«Ломающие изменения» — то, что может тихо сломать клиента, скрипт или интеграцию.

**Порядок версий — хронологический.** Порядок в файле = порядок выпуска; новые записи добавляются
в конец. Между записями бывают пропуски (0.13.0–0.13.3, 0.13.5–0.13.7, 0.13.9, 0.13.12 не
публиковались как отдельные релизы — их содержимое вошло в кумулятивные заметки волны).

**Ранние версии.** Для 0.10.x и более ранних — **нет данных, заполняется с 0.11.3** (заметки тех
версий не приведены к контракту «Требуется действие»; переход с 0.10.x на 0.11.3+ описан в записи
0.11.3 и в [MAINTENANCE.md](./MAINTENANCE.md) §«Миграции схемы»).

## 0.11.3 (2026-10-21)

Заметки: [0.11.3.md](./releases/0.11.3.md) · [0.11.3.en.md](./releases/0.11.3.en.md)

### Требуется действие

- **Бэкап перед обновлением** — `synth backup`: миграция при старте меняет схему и данные необратимо.
  Откат данных — только `synth restore` из бэкапа; откат версии — `helm rollback` или
  `synth update --to <prev> --apply`.
- **Клиенты OpenAPI/SDK:** из публичного контракта удалено поле `Session.engine` — ответы
  `GET /sessions*`, `GET /sessions/:id/messages` и тела создания/обновления сессии его больше не
  содержат. Данные существующих сессий читаются как есть, миграция не нужна.
- **Прокси/egress:** `requestTls` не принимается, `proxy.tls` несовместим с `socks5://`; доменная
  аутентификация прокси (NTLM/Negotiate/Kerberos) в приложении не реализуется — делегируется
  промежуточному egress-прокси.
- **Helm без Keycloak** — только по `charts/synth/examples/values-apikey.yaml`:
  `backend.auth.apiKey.enabled: true` вместе с `backend.oidc.enabled: false` (ключ — в Secret).
- После старта: `synth doctor`, `GET /health`, `GET /ready`.

### Автоматически / миграции

- Миграции схемы применяются на старте: guard совместимости (данные новее версии → отказ старта),
  обязательная страховочная копия `{dataDir}/backups/synth-pre-migrate-<stamp>.tar.gz`, применение под
  межпроцессным локом. Ручной режим — `synth migrate --dry-run`, затем `--yes`.
- `synth storage migrate --to postgres` переносит service-key и ключи привязок **с исходными id,
  префиксом и at-rest-хэшем** — выданные ранее токены продолжают работать.
- Прокси/TLS: настройки применяются при старте (`restartRequired`), runtime-reload нет.

### Ломающие изменения API и поведения

- `Session.engine` удалён из публичного контракта (OpenAPI/SDK).
- `GET /metrics` живёт **вне** `/api/v2` и выключен по умолчанию (`metrics.enabled`/`SYNTH_METRICS_ENABLED`).

## 0.12.4 (2026-10-28)

Заметки: [0.12.4.md](./releases/0.12.4.md) · [0.12.4.en.md](./releases/0.12.4.en.md)

### Требуется действие

- **Бэкап перед обновлением** — `synth backup`: миграции `024`–`027` применяются при старте и меняют
  схему данных. Откат данных — только restore из бэкапа; откат версии — `helm rollback` либо
  `synth update --to <prev> --apply`.
- **Память (плагин):** включить `plugins.executionEnabled`, задать модель эмбеддингов, перезапустить
  инстанс, проверить `synth memory status`.
- **Плагины:** проверить `plugins.trustFloor` / `runtimeInstall` / `deployTrust` — изменения политики
  применяются после перезапуска.
- После обновления: `synth doctor`, `GET /health`, `GET /ready`.

### Автоматически / миграции

- Миграции `024`–`027` применяются при старте (в т.ч. `blob_refs` для вложений и GC по ссылкам).
- Память и реестры работают через порты слоя хранения: backend (`file`/`memory`/PostgreSQL)
  выбирается конфигом, данные приложения не переливаются.

### Ломающие изменения API и поведения

- Отдельного раздела «Ломающие» в заметках нет: контракты расширены аддитивно. Но волна добавляет
  подсистемы со своими политиками (плагины, память, пайплайны, фоновые прогоны, worktrees, вложения,
  исполнитель) — читайте раздел «Ограничения и открытые пункты» заметок.

## 0.13.4 (2026-11-04)

Заметки: [0.13.4.md](./releases/0.13.4.md) · [0.13.4.en.md](./releases/0.13.4.en.md)

### Требуется действие

- **`synth migrate`** — миграции `028`–`030` (подпись reasoning, поток шагов v2, retry сессии); для
  PostgreSQL — **до** старта новой версии.
- **Транспорт:** сессионный SSE **удалён** — клиенты используют `/ws/events` (SSE остаётся фоллбеком
  общего транспорта).
- После старта: `synth doctor`, `GET /health`, `GET /ready`.

### Автоматически / миграции

- Миграции `028`–`030` при старте.
- Новые поля `attachments.maxActiveUploads*` имеют дефолты — существующие конфиги валидны.

### Ломающие изменения API и поведения

- Сессионный SSE-транспорт удалён (только `/ws/events` + SSE-фоллбек транспорта).
- Этап 5 ADR-118 (SDK major, удаление `message.added`) **не** вошёл — старые события живы.

## 0.13.8 (2026-11-11)

Заметки: [0.13.8.md](./releases/0.13.8.md) · [0.13.8.en.md](./releases/0.13.8.en.md)

### Требуется действие

- **`synth migrate`** — миграции `031`–`034` (политика SSH-ключей, remote-режим MCP,
  `source_session_id` для дедупликации импорта, `pending_approvals`); для PostgreSQL — до старта.

### Автоматически / миграции

- Миграции `031`–`034` при старте.
- Новые поля `updates.*` и `limits.sessionOpsPerMinute` имеют дефолты. Приоритет:
  env > runtime (UI) > `config.yaml` > дефолты.

### Ломающие изменения API и поведения

- Ломающих нет: контракты расширены аддитивно (`permission.asked` и DTO восстановления получили
  `trigger`/`commands`/`saveDirectories`/`restored`, DTO сессии — `pending_approvals`, `/meta` —
  `features`, новые маршруты `/api/v2/updates/*` и `/api/v2/settings/updates`).

## 0.13.10 (2026-11-18)

Заметки: [0.13.10.md](./releases/0.13.10.md) · [0.13.10.en.md](./releases/0.13.10.en.md)

### Требуется действие

- `[!]` **Таймауты инструментов — в секундах** (было в миллисекундах), `0` убран: foreground ≤ 600,
  background ≤ 86 400. Переписать сниппеты и скрипты; значение > 86 400 — ошибка валидации (ADR-143).
- `[!]` **Протокол исполнителя 10** (PTY — 8, foreground — 9, retime — 10): образы `executor` и
  `provisioner` обновлять **вместе** с чартом одной версией, иначе `EPTY`/`DETACH_FAILED`.
- `[!]` **PG-миграции `035`–`038`** (`project_access`, `message_mentions`, `timers`,
  `schedules.project_id`) — `synth migrate`, для PostgreSQL **до** старта новой версии.
- `[!]` **Расписания требуют `projectId`** (`project_required`): легаси-расписания без проекта
  отключаются — пересоздать в проекте.
- `[!]` **`llmGateway.enabled` по умолчанию `true`** (ADR-147): ожидать обфускацию, аудит и rate limit;
  при необходимости — явный `false`.
- `[!]` **`remote` стал полным**, `features.fs` обязателен: новые образы исполнителя, проверить
  периметр и `workspaceSubPath`.
- `[!]` **`browser_*` вместо `playwright_*`**, MCP-тулы браузера скрыты: переписать сценарии агента.
- `[!]` **Доступ к проекту:** полная замена `members`/`group_members`; `visibility` в теле → `400`;
  ACL-id в `/users/directory`. Перечитать клиентов, которые писали `members`/`visibility`.
- `[!]` **Права не переносятся** архивом, publish и fork: после импорта — «только автор».
- `[!]` **Перенос сессии → `409` + `move_consent`** (ADR-142): обрабатывать
  `SESSION_HAS_ATTACHED_STATE` и передавать согласие.
- `[!]` **Запись сессии — только точечными мутациями** (ADR-144): плагины и интеграции, писавшие полной
  записью, попадают под гвард.
- `[!]` **Фильтрация контента инструментов** (ADR-146): парсеры должны терпеть `\[CONTENT` и смотреть
  `metadata.type`; добавлены служебные `execution_stopped`.
- `[!]` **Образы non-root, `readOnlyRootFilesystem`, UI на 8080** (ADR-137): Service 80 → 8080,
  writable `emptyDir` для `/tmp` и `$HOME`, права `dataDir` (uid 1000), `fsGroup: null` для NFS,
  ownership-initContainer.
- `[!]` **Каталог профилей исполнения применяется рестартом** — планировать рестарт (`restartRequired`).
- `[!]` **CI-гейты для форков:** 0 предупреждений линта/сборки и bundle-budget — локально
  `pnpm warnings`, `pnpm bundle:budget` до push.
- `[!]` **shell-guard сокращён до явных правил** (ADR-136/029): `$VAR`, `$(...)`, обёртки и
  интерпретаторы не анализируются — принятые риски, но и повод перечитать свои разрешения.

### Автоматически / миграции

- Миграции `035`–`038` при старте (для PG — до старта новой версии).
- Профили исполнения и сетевые классы читаются при старте; изменения — рестартом.

### Ломающие изменения API и поведения

- Таймауты тулов: единица измерения — секунды; `0` больше не принимается.
- Протокол исполнителя 10: старый исполнитель не выбирается для detach.
- `members`/`group_members`/`visibility` — заменены контрактом ADR-140; ACL-id выдаются
  `/users/directory`.
- Результаты тулов меняются на байтовом уровне (`\[CONTENT`), скиллы вызываются как `$name`
  (не `/name`), декларация `timeout` в скиллах — в секундах.
- Расписания без проекта отключаются (`project_required`).

## 0.13.11 (2026-12-08)

Заметки: [0.13.11.md](./releases/0.13.11.md) · [0.13.11.en.md](./releases/0.13.11.en.md)

### Требуется действие

- `[!]` **Однократный перелогин:** cookie-сессия — формат v3 с `iat`, cookie v1/v2 больше **не
  принимаются** (standalone `synth_session`, managed `user_session`). Живые WS/SSE закрываются при
  истечении (`4401 session expired`).
- `[!]` **MCP SDK v1 → v2:** `@modelcontextprotocol/sdk` заменён на `@modelcontextprotocol/client` /
  `@modelcontextprotocol/server` (протокол 2026-07-28, без `Mcp-Session-Id`). Core и executor —
  одной версией; после старта проверить MCP-серверы (`synth mcp list`, `synth mcp test <name>`).
- `[!]` **Правила подтверждений — runtime-only:** `config.yaml` инстанса больше не источник правил;
  перенести их в UI (Настройки → «Безопасность») или в `/api/v2/settings/permissions`.
- `[!]` **Дефолт `llm.maxTokens` 8192 → 32768:** ответы длиннее, расход и контекст больше; при
  необходимости задать `llm.maxTokens` явно.
- `[!]` **Секреты:** значения не отдаются ни одним ответом `/api/v2/secrets`, `GET /api/v2/mcp/registry`
  больше не отдаёт `config.env`; потребители переходят на адресные ссылки `⟦SYNTH_SECRET:…⟧`
  (ADR-151/ADR-153).

### Автоматически / миграции

- Миграции `052`–`056` при старте (durable-связка `parentCallId`, ожидания подтверждений, `callSessionId`).
- Архив сессий/проектов стал read-only (`409 SESSION_ARCHIVED`/`PROJECT_ARCHIVED`); каскад архивации
  проекта — автоматически.

### Ломающие изменения API и поведения

- Cookie v1/v2 не принимаются — только перелогин.
- MCP-транспорт: протокол 2026-07-28, нет protocol-level сессий; релей `/api/v2/mcp/relay/:name`
  сохранён.
- Правила подтверждений — только runtime (конфиг игнорируется).
- `llm.maxTokens` по умолчанию 32768; при `finish_reason=length` ответ продолжается (до 2 раз).

## 0.14.3 (2026-12-15)

Мультипровайдерная память ([ADR-160](./arch_decisions/adr-160-memory-multi-provider.md), Ф1–Ф12): один провайдер памяти на проект, оси видимости факта (`audience` × `scope` × `tags`), настройки плагинов, секреты в памяти. Отдельного файла заметок у версии нет.

### Требуется действие

- `[!!]` **`project.memory.enabled` удалён.** Поле больше не принимается: `PUT /api/v2/projects/:id`
  с `{memory:{enabled:…}}` отвечает `400 VALIDATION_ERROR`. Включать память проекту теперь не нужно —
  провайдер выбирается именем: `{memory:{provider:"synth-memory"}}` (или инстансным дефолтом).
- `[!]` **Имена тулов памяти и id плагина изменились:** плагин `synth-plugin-memory` →
  `synth-memory`, тулы `plugin_synth_plugin_memory_memory_*` → `plugin_synth_memory_*`
  (`plugin_synth_memory_search|write|forget|index|consolidate|graph`). **Данные (факты, индексы,
  чанки) мигрируют автоматически** (PG `059`/файловый шаг `memory-namespace-rename-v1`); правила
  permission и `tools.disabled`, спецификации/версии/прогоны пайплайнов и сессионные правила
  переписываются той же миграцией. Если у вас есть внешние скрипты/правила с полными именами тулов
  памяти — обновите их на новые имена.
- `[!]` **`plugins.memory.defaultProvider`** — новый ключ (env `SYNTH_PLUGINS_MEMORY_DEFAULT_PROVIDER`):
  имя плагина-провайдера памяти для проектов без `project.memory.provider` **и для сессий без
  проекта**. **Пусто — памяти нет ни в одном проекте без явного выбора.** Если память нужна по
  умолчанию — задайте `plugins.memory.defaultProvider: synth-memory` (или выберите провайдера в
  каждом проекте через UI/API).
- `[!]` **Сессии без проекта видят только `instance`-факты** (факты с `scope: 'instance'` и свои
  `agent`-факты): проектная память им недоступна (ADR-160 Q2, пересмотр 2026-12-14).
- `[!]` **Плагин `synth-memory` нужно поставить/включить.** Лок-файл хранит запись старого id
  (`synth-plugin-memory`): старая запись больше не соответствует ни одному бандлу. В
  deploy-развёртывании (`plugins.deployDir`) устаревшая deploy-запись снимается автоматически при
  старте (бандла больше нет в `deployDir` — синхронизация снимает запись и деактивирует плагин,
  `installDeployPlugins`). При ручной установке порядок прежний: поставить новый (`synth plugin
  install ./packages/plugin-memory --trust trusted`, затем `synth plugin enable synth-memory`),
  убедиться в активном провайдере (`synth memory providers` / `GET /api/v2/memory/providers`), и
  **только потом** удалить старую запись (`synth plugin remove synth-plugin-memory --yes`).
  Провайдер с trust `community` требует явного `approve` (`plugin.approval_required`, TTL 24 ч).
- После обновления: `synth doctor` (в т.ч. проверка `memory-secrets` — скан существующих фактов на
  секреты), `GET /health`, `GET /ready`, `synth memory providers`.

### Автоматически / миграции

- **PostgreSQL:** миграции `059`–`063` применяются при старте (или `synth migrate --dry-run` →
  `--yes`): переименование namespace/`provider_id`/имён тулов (`059`), `project.memory.enabled` →
  `provider` (`060`), удаление шаблонов `builtin:memory-*` (`061`), оси факта
  `audience`/`scope`/`project_ids`/`agent_role`/`tags` + индексы + бэкфилл (`062`), **отчёт**
  о фактах с признаками секретов (`063`, только `RAISE NOTICE`, данные не меняет).
- **Файловый backend:** схема данных инстанса **v8** — четыре идемпотентных шага
  (`memory-namespace-rename-v1`, `project-memory-provider-v1`, `drop-builtin-memory-pipelines-v1`,
  `memory-scopes-v1`); маркеры в `settings.json → migrations`. Файлы
  `{dataDir}/memory/{facts,indexes}.json` не переименовываются — namespace лежит в записях.
- Уже засидированные шаблоны `builtin:memory-*` удаляются (вместе с версиями; история прогонов
  остаётся). Плагин `synth-memory` объявляет свои: `plugin:synth-memory:consolidation`,
  `plugin:synth-memory:consolidate-facts`, `plugin:synth-memory:reindex` — они появляются
  синхронизацией при активации плагина. Расписания на удалённые шаблоны (`target.pipelineId` =
  `builtin:memory-*`) перестанут срабатывать — переведите их на новые id.
- Существующие факты без осей получают бэкфилл: `audience: 'shared'`, `scope: 'project'` (при
  `projectId`) или `'instance'` — прежнее поведение видимости сохраняется.

### Ломающие изменения API и поведения

- **Имена тулов:** `plugin_synth_plugin_memory_memory_*` → `plugin_synth_memory_*`; блоки промпта
  переехали с ключей `plugin.synth-plugin-memory.*` на `plugin.synth-memory.*` (плюс новый блок
  инструкции `plugin.synth-memory.guide`).
- **`GET /api/v2/sessions/:id/memory`:** `provider` теперь объект `{name, active, readiness, missing?}`
  (раньше `provider.active` без `name`/`readiness`), `projectMemory` — `{provider: string|null}`
  (раньше `{enabled}`).
- **`project.memory`:** поле `enabled` удалено (400), вместо него `provider: string` — одно имя.
- **Событие `memory.updated`:** в payload добавлен `provider` (имя провайдера памяти); `audience`/
  `scope` факта в событие **не** уходят. Подписчики, строго валидирующие payload, должны допустить
  аддитивное поле.
- **Портал памяти:** namespace больше не константа — выбирается провайдер (`?provider=` → провайдер
  проекта → `plugins.memory.defaultProvider`); без провайдера портал отдаёт пустое состояние, а не
  данные чужого плагина. Новые эндпоинты — `GET /memory/providers`,
  `GET /memory/providers/:name/stats`, `DELETE /memory/providers/:name/data`,
  `PATCH /memory/facts/:id`; у `GET /memory/facts` новые фильтры `audience`/`scope`/`agentRole`/`tags`.
- **Аудит:** новый scope `memory` с действиями `clear` (проект) и `purge` (инстанс).
- **Метрика `synth_memory_facts`:** новые лейблы `provider` и `audience` (кардинальность ограничена).
- **Пайплайны-шаблоны:** id `builtin:memory-*` больше не существуют (`plugin:synth-memory:*`).

## 0.14.6 (2026-12-17)

Кумулятивный релиз: 52 коммита после v0.14.3 (0.14.4 и 0.14.5 не выпускались — 0.14.5 отложен
из-за критичного бага). Заметки: [0.14.6.md](./releases/0.14.6.md) ·
[0.14.6.en.md](./releases/0.14.6.en.md)

### Требуется действие

- `[!]` **PG-миграции `064`–`066` — до старта новой версии на PostgreSQL.**
  `064_plugin_lock_registry` (колонка `plugin_lock.registry`), `065_project_invariants_list`
  (колонка `projects.invariants_list jsonb`) и `066_project_instructions` (колонка
  `projects.instructions jsonb` — проектные лимиты инструкций) аддитивны и идемпотентны.
  `npm i -g @itphx/synth@0.14.6` (или обновить образы и чарт) → `synth migrate`; для PostgreSQL —
  **до** старта новой версии.
- `[!]` **Лимиты проектных инструкций — новые настройки, применяются сразу.**
  `GET/PUT/DELETE /api/v2/settings/instructions` (в managed — `ADMIN`) задают инстансные дефолты:
  `maxChars` 10 000 (корневой файл цепочки), `lazyMaxChars` 3 000 (каждый остальной файл),
  `totalMaxChars` 524 288 (жёсткий лимит суммы). Проект перекрывает первые два —
  `GET/PUT/DELETE /api/v2/projects/:id/instructions` или блок на вкладке «Проект». Перезапуск не
  нужен (`restartRequired: false`), но **поведение меняется сразу**: если `AGENTS.md` больше
  лимита, он будет обрезан, а агент получит уведомление `instructions.truncated` с перечнем
  вырезанных разделов. Проверьте фактические размеры («Статистика» → «Проектные инструкции») и
  при необходимости поднимите лимит или сократите файл.
- `[!]` **Гейт бюджета `AGENTS.md` — для тех, кто ведёт свои инструкции.** `pnpm agents:budget`
  (`scripts/agents-md-budget.mjs`, пороги `chain` 60 000 / `lazy` 20 000 символов, без
  исключений) валит прогон, если файл сверх порога не имеет маркера
  `<!-- agents-md:critical-end -->` или критическая часть до маркера больше порога. Скрипт
  переиспользуемый (`--root`/`--budget`); в CI Synth он в job «gates».
- `[!]` **Проектные события — канал `project:<id>` (для своих клиентов и подписчиков).**
  `project.updated`, `project.deleted`, `plan.updated`, `worktree.updated`, `pipeline.updated` и
  `fs.changed` проекта больше не приходят в канал каждой сессии проекта — они публикуются **один
  раз** в канал `project:<projectId>` (ADR-162). Клиенты, подписывавшиеся на каналы сессий ради
  проектных событий, должны подписаться на каналы видимых проектов; в гибриде канал —
  `remote:project:<id>`. Потолки `WORKTREE_EVENT_MAX_SESSIONS`/`PIPELINE_EVENT_MAX_SESSIONS`
  удалены.
- `[!]` **Сборка образа backend требует доступа к Gitea npm на этапе `build`.**
  `docker/Dockerfile.backend` тянет `@itphx/synth-plugin-memory@<версия из
  packages/plugin-memory/package.json>` через `npm pack` из `ARG PLUGIN_REGISTRY` (дефолт
  `https://git.itphx.ru/api/packages/itphx/npm/`; переопределение — `ARG PLUGIN_MEMORY_VERSION`,
  `none|off|skip` — не тянуть плагин). Если реестр требует токен — смонтируйте `$HOME/.npmrc`
  BuildKit-секретом (в слои не попадает). Прежний локальный стейджинг deploy-плагинов
  (`docker/plugins/`, `scripts/stage-deploy-plugins.sh`) удалён — старые раскладки в контексте
  сборки больше не копируются в образ.
- `[!]` **Реестр и доверенные реестры — после перезапуска.** `plugins.registry` (дефолт —
  `https://registry.npmjs.org`; для внутренней установки задайте реестр Gitea явно) и
  `plugins.trustedRegistries` (дефолт — наш Gitea npm `https://git.itphx.ru/api/packages/itphx/npm`)
  задаются в `config.yaml`, env `SYNTH_PLUGINS_REGISTRY` / `SYNTH_PLUGINS_TRUSTED_REGISTRIES` или в
  UI «Настройки → Плагины»; оба ключа применяются **после перезапуска** инстанса. Env и
  runtime-override заменяют список `trustedRegistries` целиком. После настройки — перезапуск.
- `[!]` **Раскладка плагинов `<home>/plugin` и миграция legacy `{dataDir}/plugin`.** При запуске с
  `--home`/`SYNTH_HOME` сервер и `synth plugin` используют `<home>/plugin`; legacy-раскладка
  `{dataDir}/plugin` переносится туда автоматически, только если целевая отсутствует или пуста.
  Если в `<home>/plugin` уже есть данные — переноса нет (в лог пишется предупреждение,
  деструктивного слияния нет): проверьте обе раскладки и перенесите при необходимости вручную.
  После обновления проверьте с тем же `--home`: `synth plugin list`, `synth doctor`.
- `[!]` **Обновление плагинов.** `synth plugin outdated [--json]` → `synth plugin update <name>` /
  `synth plugin update --all` — CLI-операции офлайн и вступают в силу **после рестарта**
  (`installKind: deploy`, политика `runtimeInstall` не применяется). Живое применение —
  `POST /api/v2/plugins/update` в standalone при `plugins.runtimeInstall: allow`. В managed и для
  `plugins.managedReadonly: true` плагин меняется только новым образом или переразвёртыванием
  каталога. `synth.pack.host` у плагина памяти — `">=0.14.3"`: на более старом инстансе
  установка/обновление отклоняются fail-closed (`plugin.host_mismatch`) уже на установке.
- `[!]` **Контракты API — проверить клиентов и скрипты.** `GET /api/v2/processes` теперь страница
  `{runs, total, offset, limit, next_offset}` и принимает `offset` (дефолт 0; нечисловой или
  отрицательный → `400 VALIDATION_ERROR`; `total` — число видимых записей; `include=blocking`
  добавляет `blocking` без пагинации). `GET /api/v2/projects/:id/pipelines/:pid/runs` отдаёт
  аддитивное `total`. `GET /api/v2/projects/:id/invariants` отдаёт `items` и `invariants_meta`
  (legacy-текст — один элемент `legacy`); текстовая запись (`PUT`,
  `PATCH /projects/:id {invariants}`, `project_invariants_write`) заменяет список одним элементом;
  у модели новые поштучные тулы `project_invariants_add`/`project_invariants_update`/
  `project_invariants_remove`.
- `[!]` **Плагин памяти — отдельная версия (0.2.x) и независимый bump.** `scripts/version-bump.sh`
  версию плагина не трогает: подъём — `scripts/version-bump-plugin.sh <X.Y.Z>`, публикация —
  `scripts/publish-plugin.sh` (идемпотентно) или общий `scripts/publish-packages.sh`.
- `[!]` **Плагин памяти 0.2.1: теги факта — строгая схема.** Аргументы `write`/`search` с тегами вне
  схемы (`^[a-z0-9][a-z0-9._-]*$`, до 32 символов, до 8 тегов; кириллица не принимается)
  отклоняются валидатором — обновите внешние скрипты, правила и подсказки с кириллическими тегами.
- После старта проверить: `synth doctor`, `GET /health`, `GET /ready`, `synth plugin list`,
  `synth plugin outdated`; в UI — «Проект» → инварианты, лимиты инструкций и журнал, «Сессия»,
  «Статистика» → «Проектные инструкции», мобильные панели, баннеры связи/хранилища.

### Автоматически / миграции

- Миграции `064`–`066` применяются при старте (для PostgreSQL — до старта новой версии): колонка
  `plugin_lock.registry`, колонка `projects.invariants_list jsonb` и колонка
  `projects.instructions jsonb` (проектные лимиты инструкций) — аддитивны и идемпотентны.
- **Лимиты инструкций применяются сразу, без рестарта:** эффективные значения считает единый
  резолвер `resolveEffectiveInstructionsLimits` (проект > runtime инстанса > `config.yaml` >
  дефолт схемы), оркестратор читает live-резолвер при каждой сборке блока. Дефолты — `maxChars`
  10 000, `lazyMaxChars` 3 000, `totalMaxChars` 524 288; динамический кап от окна модели
  (`windowRatio`/`minChars`/`maxCharsCeiling`) помечен deprecated и применяется только если
  `maxChars` не задан.
- **Проектные события** адресуются каналу проекта `project:<id>`; подписка на каналы видимых
  проектов и догон (`since`/`Last-Event-ID`) выполняются автоматически, потолки
  `WORKTREE_EVENT_MAX_SESSIONS`/`PIPELINE_EVENT_MAX_SESSIONS` удалены.
- **Раскладка плагинов:** при запуске с `--home`/`SYNTH_HOME` legacy-раскладка `{dataDir}/plugin`
  автоматически переносится в `<home>/plugin`, если целевая отсутствует или пуста (rename; при
  `EXDEV` — копия во временный сосед + атомарный rename + удаление legacy); если в цели уже есть
  данные — переноса нет, в лог пишется предупреждение (деструктивного слияния нет).
- **Плагины:** при расхождении записи `plugin_lock` и каталога установки deploy-плагин
  переустанавливается из `deployDir`; публичный `synth serve` выполняет стартовый цикл плагинов
  (`installDeployPlugins → activateInstalled → syncPluginPipelines`) и освобождает рантайм плагинов
  при остановке; флаг `enabled`/`disabled` сохраняется между рестартами (`plugins.json`);
  `rollback` восстанавливает провенанс версии (`ref`/`scan_verdict`/`registry`) из ступени `previous`.
- **Инварианты и авторство:** legacy-текст инвариантов читается как один элемент `legacy`; проектные
  сниппеты без даты получают время модификации файла; MCP-серверы получают `createdAt`/`connectedAt`
  в `McpServerEffective`, ToDo-пункты — `createdBy`/`createdAt`.
- **Настройки плагинов:** `plugins.registry`/`plugins.trustedRegistries` из `config.yaml`/env
  применяются при старте, runtime-override из UI — после перезапуска инстанса (`restartRequired`).

### Ломающие изменения API и поведения

- **Лимиты и обрезка проектных инструкций.** `AGENTS.md` больше не доставляется целиком: кап
  корневого файла цепочки — `maxChars` (10 000), кап каждого остального файла — `lazyMaxChars`
  (3 000), суммарный объём — `totalMaxChars` (524 288, жёсткий лимит). При обрезке в промпт
  добавляется блок `instructions.truncated` с маркером, перечисляющим **вырезанные разделы**
  (`Omitted sections: …`), а пользователю — баннер над композером и тост. Новые роуты:
  `GET/PUT/DELETE /api/v2/settings/instructions` (инстанс, аудит `scope:'instructions'`) и
  `GET/PUT/DELETE /api/v2/projects/:id/instructions` (проект); `Project.instructions` — новое поле
  (PG-миграция `066`). Динамический кап от окна модели (`windowRatio`/`minChars`/
  `maxCharsCeiling`) — deprecated.
- **Проектные события — канал `project:<id>`.** `project.updated`, `project.deleted`,
  `plan.updated`, `worktree.updated`, `pipeline.updated` и `fs.changed` проекта публикуются один
  раз в канал проекта, а не копией в канал каждой сессии; в гибриде — `remote:project:<id>`.
  Клиенты, слушавшие каналы сессий ради проектных событий, должны подписаться на каналы видимых
  проектов.
- `GET /api/v2/processes` — страница `{runs, total, offset, limit, next_offset}` и параметр `offset`
  (дефолт 0; нечисловой/отрицательный → `400 VALIDATION_ERROR`; `total` — число видимых записей;
  `include=blocking` добавляет `blocking` без пагинации).
- `GET /api/v2/projects/:id/pipelines/:pid/runs` — аддитивное `total` (число записей, доступных
  порту, потолок выборки 1000).
- Инварианты проекта: `GET /api/v2/projects/:id/invariants` отдаёт `items` и `invariants_meta`;
  текстовая запись заменяет список одним элементом; новые поштучные тулы
  `project_invariants_add`/`project_invariants_update`/`project_invariants_remove`; лимиты —
  элемент 8 КиБ, суммарно 64 КиБ, до 200 элементов.
- Плагин памяти 0.2.1: теги факта — `^[a-z0-9][a-z0-9._-]*$`, до 32 символов, до 8 тегов
  (кириллица отклоняется).
- Раскладка плагинов с `--home`/`SYNTH_HOME` — `<home>/plugin`; обновление плагина через CLI
  (`synth plugin update`) требует рестарта, живое применение — только `POST /api/v2/plugins/update`
  в standalone при `plugins.runtimeInstall: allow`.
- `plugins.trustedRegistries` по умолчанию — `["https://git.itphx.ru/api/packages/itphx/npm"]`;
  env и runtime-override заменяют список целиком.
- `GET /api/v2/plugins` отдаёт поле `serverPolicy` (`allowed`/`denied`/`unverified`) только в
  гибриде; вне гибрида оно отсутствует.

## 0.14.11 (2026-12-23)

Кумулятивная запись после 0.14.6: 0.14.7–0.14.10 выпускались без отдельных записей UPGRADE
(их содержимое — режим предъявления тулов `tools.mode` и `tool_search`, рейлы-минимапы и
серверный поиск по истории, тулы `synth_session_debug`/`synth_search`, устойчивость
терминалов и пулов к простою, холодный старт экзекьютора — вошло в волну 0.14.11).
Заметки: [0.14.11.md](./releases/0.14.11.md) · [0.14.11.en.md](./releases/0.14.11.en.md)

### Требуется действие

- `[!]` **Перезапуск инстанса после обновления.** Миграций схемы нет (последняя — `066`),
  перелогин не нужен, cookie-сессия не менялась. `npm i -g @itphx/synth@0.14.11` (или
  обновить образы и чарт) → перезапуск; после старта — `synth doctor`, `GET /health`,
  `GET /ready`.
- `[!]` **`secrets.updated` — payload сужен до `{ action }`.** Внешние подписчики события,
  читавшие `scope`/`projectId`/`secretId`, получают только вид мутации; адресация убрана
  (аудит F-2) — перечитывайте списки по событию (`GET /api/v2/secrets`).
- `[!]` **`AUDITOR` больше не elevated в тулах диагностики.** `synth_session_inspect`,
  `synth_permission_journal`, `synth_session_pending`, `synth_session_history`,
  `synth_session_debug`, `synth_search` подчиняются правилу чтения HTTP-границы (владелец,
  участник проекта с правом чтения, сессия без владельца, `ADMIN`/`LEAD`); для аудита —
  `/api/v2/audit*`, очищенный экспорт и маски секретов (аудит F-1).
- `[!]` **`egressFetchLong` требует `AbortSignal`** на production-пути (без инъекций
  `fetchImpl`/`dispatcher`) — иначе `EgressLongSignalRequiredError`.
- `[!]` **Сессии с агентом с фиксированной моделью:** `PATCH /sessions/:id` с
  `provider`/`model` игнорируется, `modelSource`/`modelBeforeAgent` — server-managed поля.
- `[!]` **Гибрид: локальные данные под `local` при входе под UUID серверного пользователя**
  — разовая перепривязка `scripts/reown-user.mjs` (`--dry-run`, затем `--yes` на
  остановленном инстансе; бэкап в `{dataDir}/backups/reown-<ts>/`).
- `[!]` **Зависимости:** `parse5` 8.1.1 (high `GHSA-wp8c-jm64-5g84`) и `hono` 4.13.19 →
  4.13.28 (low advisory, только AWS Lambda adapter; `pnpm audit --prod` — 0/0/0/0) —
  переустановить пакеты или пересобрать образы.
- После старта проверить: «MCP-серверы» (статусы после рестарта и живые обновления),
  «Секреты» (обновление у второго клиента), терминал (живёт дольше 5 минут простоя),
  шкала ленты в сессии с одной репликой.

### Автоматически / миграции

- Миграций схемы нет (последняя — `066`); перелогин не нужен.
- **MCP:** прогрев соединений при старте (`warmupMcpServers` — instance `enabledByDefault`
  + проектные `project.mcp.defaultOn`, best-effort) в standalone и managed backend;
  подключение по включению — `PUT /sessions/:id/mcp` и `PUT /projects/:id/mcp`; статусы
  приходят событием `mcp.updated { action: 'status', name, status }` (значения
  `connected` | `error` | `circuit-open` | `disconnected`).
- **Транспорт исполнителя и provisioner'а** идёт через `egressFetchLong` (undici
  `headersTimeout`/`bodyTimeout` = 0); PTY-поток шлёт keepalive `{"hb":1}` раз в 15 с.
- **Событие `secrets.updated`** публикуется на каждую мутацию vault (HTTP и тулы
  `synth_secret_*`), кроме ротации мастер-ключа; UI перечитывает списки по `revision`.
- **Фиксированная модель агента** сохраняется в `settings.provider`/`settings.model`
  (`modelSource: 'agent'`, прежняя пара — `modelBeforeAgent`), возвращается при смене
  агента; `modelGroup` не очищается.
- **Закреплённые сессии и избранные проекты** — адресные запросы `?pinned=true` /
  `?favorite=true`; `loadSessions()` сбрасывает `scopes`, `GroupNode` заново автодогружает
  страницу группы.
- **Гибрид:** личность запроса берётся из cookie-сессии в роутах сессий/очереди/сообщений/
  процессов/user-settings/context; standalone-предикат пускает «свою» сессию
  (`owner === userId`).

### Ломающие изменения API и поведения

- **`secrets.updated`:** payload — только `{ action: 'create'|'update'|'rotate'|'revoke'|
  'restore'|'delete' }`; `scope`/`projectId`/`secretId` удалены (аудит F-2).
- **Тулы диагностики:** `AUDITOR` не elevated — доступ по правилу чтения HTTP-границы
  (владелец, проектное чтение, сессия без владельца, `ADMIN`/`LEAD`).
- **`egressFetchLong`:** без `init.signal` на production-пути — отклонённый Promise
  (`EgressLongSignalRequiredError`).
- **`PATCH /api/v2/sessions/:id`:** при агенте с фиксированной моделью `provider`/`model`
  из тела игнорируются; `modelSource`/`modelBeforeAgent` — server-managed (из тела
  игнорируются). В DTO настроек сессии добавлены аддитивные поля `modelSource` и
  `modelBeforeAgent`.
- **`mcp.updated`:** новое значение `action: 'status'` и аддитивное поле `status`
  (`connected` | `error` | `circuit-open` | `disconnected`); `McpServerEffective.status`
  получил значение `disconnected`.
- **`GET /api/v2/sessions` / `GET /api/v2/projects`:** аддитивные параметры `pinned=true` /
  `favorite=true` (одна страница: `offset: 0`, `next_offset: null`).
- **Волна 0.14.7–0.14.10 (без отдельных записей UPGRADE):** режим предъявления тулов
  `tools.mode` (`direct`|`search`|`auto`, дефолт `auto`) и порог `modeThreshold` в
  **токенах** (50 000 вместо 100 тулов), бюджет каталога тулов 16 000 токенов,
  runtime-настройка `GET/PUT/DELETE /api/v2/settings/tools-mode` и per-session `toolsMode`;
  новые маршруты `GET /api/v2/sessions/:id/messages/search` и `GET /api/v2/search`; новые
  тулы `synth_session_debug` и `synth_search`; дефолт
  `execution.remote.provisioner.timeoutMs` 10 000 → 150 000 (и `provisioner.timeoutMs` в
  чарте); блок `mcp.servers` промпта больше не перечисляет тулы серверов.

## 0.14.12 (2026-12-30)

Заметки: [0.14.12.md](./releases/0.14.12.md) · [0.14.12.en.md](./releases/0.14.12.en.md)

### Требуется действие

- `[!]` **Аддоны с UI-панелями (`synth-slides`, `synth-media`) — обновить до версии с
  sandbox-контрактом.** Панель аддона теперь встраивается iframe'ом в `sandbox` **без**
  `allow-same-origin` (opaque origin `'null'`): cookie сессии Synth в неё не уходят, а доступ
  к прокси `/api/v2/addons/:name/ui/*` — по короткоживущему панельному capability-токену
  (`POST /api/v2/addons/:name/ui-session` → `synth_uipt_…`, TTL 3600 с, мост
  `synth:context.token`, `Authorization: Bearer`, CORS только для `Origin: null`). Для
  подзапросов и навигаций прокси `GET`/`HEAD` принимает также панельную cookie
  `synth_addon_ui` (её ставит `ui-session`; `HttpOnly; Secure; SameSite=None; Partitioned`, `Path` — прокси
  пака, TTL = TTL токена); прокси принимает её только для `GET`/`HEAD` и только без `Origin` или с
  `Origin: null` (явный чужой `Origin` → штатный `guard` → 401); мутации — только Bearer/сессия. Аддон, написанный под прежний
  same-origin-контракт, до обновления не сможет обращаться к API через прокси. Обновите пакеты
  (`POST /api/v2/packs` / UI «Аддоны»), при необходимости — перевыпустите пакеты.
- `[!]` **Перезапуск инстанса после обновления.** Миграция схемы в релизе одна —
  `067-pack-ui-base-url` (колонка `pack_installations.ui_base_url`), применяется при старте;
  перелогин не нужен, cookie-сессия не менялась. `npm i -g @itphx/synth@0.14.12` (или обновить
  образы и чарт) → перезапуск; после старта — `synth doctor`, `GET /health`, `GET /ready`.
- `[!]` **`secretValues` — только ADMIN** у `POST /api/v2/packs` и
  `POST /api/v2/packs/:name/approve`: непустой `secretValues` от не-ADMIN вызывающего, включая
  service-key со scope `automation:install`, → **403 `FORBIDDEN`** (значения создают
  instance-секрет vault). Установка без значений и привязка через `bind-secret` — как раньше.
- `[!]` **Прокси UI-панели и `ui-session` — instance-операции:** service-key с непустым
  `allowedProjects` → **403 `PROJECT_FORBIDDEN`** (как у каталога `ui-catalog`).
- `[!]` **Строгий `Location`:** редирект upstream, который нельзя однозначно переписать в
  прокси-префикс (чужой origin, path вне `basePath`, `//host`, не-HTTP схема, относительный
  путь), больше не отдаётся как есть — прокси отвечает **502 `ADDON_UI_UNAVAILABLE`**.
- `[!]` **Архив сессии/проекта — read-only:** write-роуты вне фабрик сессий/проектов
  (project-plan/log, git, mcp-registry, timers, schedules, processes, terminals, secrets,
  snippets, pipeline-project-routes, events, memory, project-transfer, `PUT /sessions/:id/mcp`)
  отвечают **409 `SESSION_ARCHIVED` / `PROJECT_ARCHIVED`**; порядок ответов `404` → `403` →
  `409`.
- `[!]` **Новые маршруты и поле моста:** `POST /api/v2/addons/:name/ui-session` (`{token,
  expiresAt}`, guard `requireAuth` — только cookie-сессия), `token?` в `synth:context`
  (протокол остаётся 1), CORS `Origin: null` на прокси UI-панели (для прочих `Origin`
  CORS-заголовков нет).
- Запись аудита безопасности версии (`docs/security/releases/<version>.json`) и CI-прогон
  `security-gate` оформляются релиз-менеджером при выпуске.
- После старта проверить: рейки панелей и две секции центра (drag-and-drop вкладок,
  закрепление/preview), UI-панель аддона (`sandbox`, панельный токен, нет мерцания), архивная
  сессия (плашка и read-only), автосохранение настроек «Сессии», контекстные меню.

### Автоматически / миграции

- Миграция PostgreSQL `067-pack-ui-base-url` — колонка `pack_installations.ui_base_url`
  (адрес стенда UI аддона, поле записи пака, не манифеста), применяется при старте.
- Новый серверный шов `server/archive-guard.ts` (`SESSION_ARCHIVED`/`PROJECT_ARCHIVED`,
  409) подключён в `mount-routes.ts` core и backend.
- Прокси UI-панели: проекция service-key, строгий `Location`, нормализация остатка пути до
  неподвижной точки (8 итераций, 4096 байт), панельные токены в памяти процесса
  (`addon-ui-tokens.ts`, TTL 3600 с, предел 5000), CORS `Origin: null` (`addon-ui-cors.ts`,
  preflight `OPTIONS` до guard, глобальный CORS приложения пути прокси не трогает).
- UI: кэш проверки доступности панели аддона (`addonAvailabilityCache`, TTL 5 мин, инвалидация
  по каталогу) и keep-alive неактивных вкладок `addon-panel` в секции.
- CI: `ci-docs.yaml` — шаг `secret-scan --mode worktree`; `release.yaml` — шаг синка
  установщиков публикует `SHA256SUMS` и проверяет скачиванием (ошибка не блокирует релиз,
  расхождение — `::warning::`); `docs/security/policy.json` — `authMatrix.minFiles: 2` и
  baseline `post-upgrade.high: 0`.

### Ломающие изменения API и поведения

- **UI-панели аддонов:** iframe панели — `sandbox` без `allow-same-origin` (opaque origin
  `'null'`), `clipboard-read` убран; доступ к прокси — по панельному токену
  (`Authorization: Bearer synth_uipt_…`) или cookie-сессии; аддонам нужна поддержка
  `synth:context.token` (обновлённые `synth-slides`/`synth-media`/`synth-addon-template`).
- **Прокси UI-панели:** `Location` вне прокси-префикса → **502 `ADDON_UI_UNAVAILABLE`**
  (раньше отдавался как есть); service-key с `allowedProjects` → **403 `PROJECT_FORBIDDEN`**.
- **`POST /api/v2/packs` и `POST /api/v2/packs/:name/approve`:** непустой `secretValues`
  только ADMIN (403 прочим, включая `automation:install`).
- **Архивные сессия/проект:** write-роуты вне фабрик → **409**
  `SESSION_ARCHIVED`/`PROJECT_ARCHIVED`; порядок `404` → `403` → `409`.
- **`project.llm`:** аддитивные `defaultReasoningLevel` и `defaultMode` (`null` — снять),
  применяются к явным пользовательским сессиям.
- **`synth:context`:** аддитивное `token?` (протокол 1); `sendContext()` в мосте UI,
  `targetOrigin: '*'`, приём `origin === 'null'` при обязательном `event.source`.
- **Новые маршруты:** `POST /api/v2/addons/:name/ui-session`; `GET /api/v2/addons/ui-catalog`;
  `POST /api/v2/packs/:name/bind-secret`; `PUT /api/v2/packs/:name/ui-base-url`.


