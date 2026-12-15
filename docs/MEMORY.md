# Память Synth: провайдеры, скоупы, секреты и портал

> **Назначение.** Этот файл — спецификация подсистемы памяти: как ядро выбирает провайдера
> памяти, из чего состоит плагин-провайдер, какие оси видимости есть у факта, как устроены
> настройки плагина, секреты, портал, права, аудит, метрики, CLI и миграции.
> Решение (зачем память, какие альтернативы отвергнуты) —
> [ADR-160](./arch_decisions/adr-160-memory-multi-provider.md) (мультипровайдерная модель) и
> [ADR-122](./arch_decisions/adr-122-memory-product.md) (продукт памяти); канон слоя плагинов —
> [ADR-090](./arch_decisions/adr-090-extension-api.md); руководство автора плагина —
> [PLUGINS.md](./PLUGINS.md).
>
> **Статус:** реализовано (ADR-160, Ф1–Ф12). Ядро владеет **данными** (порты памяти) и
> **границами** (реестр провайдеров, политика проекта, портал, права, аудит, метрики, события);
> **логика** памяти (факты, recall, индексы, консолидация, граф) — в плагине-провайдере
> `synth-memory` (`packages/plugin-memory`, npm-пакет `@itphx/synth-plugin-memory` — **имя пакета
> не менялось**, переименован только id плагина в манифесте).
>
> **Обновлено:** 2026-12-15.

## 1. Модель: один провайдер на проект

Память — не подсистема ядра, а **провайдер**: активный `inline`-плагин с явной декларацией
`provides.memory` в манифесте (`packages/plugin-memory/synth.pack`). Ядро даёт:

| Что | Где | Почему так |
|---|---|---|
| Порты фактов и индексов | `storage/ports/{memory-fact-repository,memory-index-repository}.ts` (ADR-096) | инвариант 2: писать в `$SYNTH_DATA_DIR` мимо порта нельзя; плюс бэкап, `storage migrate`, PostgreSQL, retention |
| Реестр провайдеров | `engine/memory/providers.ts` (`MemoryProviderRegistry`) | никаких констант конкретного плагина в ядре |
| Политика проекта/сессии | `engine/memory/policy.ts` (`resolveMemoryProvider`) | `project.memory.provider` → `plugins.memory.defaultProvider` → ничего |
| Портал | `server/routes/memory.ts` (`createMemoryRoutes`) | провайдер-агностичен: работает через namespace и порты |
| Scoped-доступ плагина | `engine/plugins/scoped-memory.ts` | плагин видит только `plugin:<своё имя>` |
| Сервисы фасада | `engine/plugins/activation.ts` (`PluginFacade`) | `facade.memory`/`embed`/`getSettings`/`secrets`/`security`/`embedding`/`memoryTelemetry` |
| Настройки плагина | `engine/plugins/settings.ts` (+ `PUT /api/v2/plugins/:name/settings`) | чтение **и запись** (ADR-160 Ф5) |
| Пайплайны плагинов | `engine/pipelines/plugin-pipelines.ts` | встроенных шаблонов памяти в ядре больше нет |
| Метрики, события, аудит | `metrics/collectors/memory.ts`, `events/memory-events.ts`, `shared/src/types/egress.ts` | наблюдаемость — контракт ядра (ADR-094) |

**Провайдер на проект — ровно один** (ADR-160 Q3): блоки промпта стоят бюджета
(`plugins.promptBlockMaxChars` × N), recall — эмбеддингов на каждый ход, а дубли фактов между
провайдерами не дедуплицируются. Расширение до списка — аддитивно позже.

### 1.1. Резолв политики

```text
project.memory.provider задан      → он (имя не проверяется; висячее → missing:true, не 400)
проект есть, provider не задан     → plugins.memory.defaultProvider (пусто → памяти нет)
сессия без проекта                 → plugins.memory.defaultProvider; видимость фактов ограничена
                                     instance-скоупом (ADR-160 Q2, пересмотр 2026-12-14)
имя не установлено на инстансе     → памяти нет + missing:true в портале/UI
```

- `plugins.memory.defaultProvider` — имя плагина-провайдера по умолчанию; env
  `SYNTH_PLUGINS_MEMORY_DEFAULT_PROVIDER` (приоритет env > runtime > config, ADR-023); пусто — по
  умолчанию памяти нет (сводка — [CONFIGURATION.md](./CONFIGURATION.md) §«Плагины (`plugins.*`)»).
- `project.memory = { provider?: string }` — одно имя; поле `enabled` **удалено** (400 на старый
  контур — см. [UPGRADE.md](./UPGRADE.md)), существующие проекты смигрированы (`enabled !== false` →
  `provider: 'synth-memory'`, `enabled: false` → `{}`).
- Висячее имя (`project.memory.provider` ссылается на неактивный/неустановленный плагин) **не
  чистится автоматически**: `GET /memory/providers` отдаёт его в `missing[]`, UI показывает
  предупреждение и предлагает выбрать другого (ADR-160 Q10).

**Фильтрация применяется в двух местах:**

1. **Блоки промпта** — `composer.ts` собирает блоки плагинов-провайдеров памяти **только для
   выбранного провайдера** (по provenance `plugin:<name>` или ключу `plugin.<name>.*`); провайдер не
   выбран — блоки всех провайдеров памяти исключаются, остальные плагины не затрагиваются;
2. **Тулы** — `process-setup.ts` (`withoutMemoryPluginTools`) скрывает **точный набор** полных имён
   тулов невыбранных провайдеров (`pluginToolFullName(name, local)` по `provides.tools[]` манифеста);
   сравнение по префиксу было бы ошибкой (чужой плагин `memory-extra` пострадал бы по совпадению).

## 2. Реестр провайдеров

`MemoryProviderRegistry` (`engine/memory/providers.ts`) — тонкое представление активных активаций
`PluginHost.listActivations()`: состояние не кэшируется, деактивация плагина сразу убирает его из
реестра. Методы: `list()` (детерминированный порядок по имени), `get(name)`, `isProvider(name)`,
`names()`.

Провайдером памяти считается **только** плагин, у которого:

| Условие | Где проверяется |
|---|---|
| манифест объявляет `provides.memory` (`{title?, description?, capabilities?}`, схема строгая `.strict()`) | `pack-memory-provide` — `packages/shared/src/types/pack.ts` |
| плагин **активен** (активация прошла) | `MemoryProviderRegistry.list()` |
| режим исполнения — `inline` | `plugin-host.ts` (активация отклоняется с понятной ошибкой, если `provides.memory` у `remote`-плагина) |
| зарегистрирован **хотя бы один** тул с capability `memory` | `plugin-host.ts` (`plugin.provides_mismatch`-класс отказа) |
| для trust `community` — есть явный approve (TTL 24 ч, approval-store) | `plugin-host.ts` (`plugin.approval_required`, ADR-160 Q5) |

Наличие тула с capability `memory` само по себе провайдером **не** делает — нужна явная декларация
(implicit detection отвергнут: любой плагин с таким тулом стал бы провайдером).

Метаданные провайдера (`GET /memory/providers`): `name`, `title?`, `description?`, `capabilities`
(необязательная декларация умений для UI, не разрешение), `version`, `trustLevel?`.

Провайдеру для работы нужны `facade.memory` и `facade.embed` — сервисы фасада доступны **только
`inline`**-плагинам (ADR-107), поэтому провайдер памяти по конструкции `inline`.

## 3. Плагин `synth-memory`

| Что | Значение |
|---|---|
| id плагина (`synth.pack.name`) | `synth-memory` |
| namespace данных | `plugin:synth-memory` (навязывает хост — `pluginMemoryNamespace(name)`) |
| namespace тулов | `synth_memory` → полные имена `plugin_synth_memory_<local>` |
| npm-пакет | `@itphx/synth-plugin-memory` (приватный, имя **не переименовано**) |
| режим | `inline` |
| trust (deploy-time) | `trusted` |

Правило имён — [PLUGINS.md](./PLUGINS.md) §2.3.1: вендор обязателен, домен в туле не повторяется
(`plugin_synth_memory_search` — 26 символов, а не `plugin_synth_plugin_memory_memory_search`).

### 3.1. Точки доставки

**Блоки промпта** (`provides.promptBlocks`, 3 блока):

| Ключ | Tier | Order | Что |
|---|---|---|---|
| `plugin.synth-memory.guide` | `context` | 25 | инструкция агенту по работе с памятью (см. §3.2) |
| `plugin.synth-memory.facts` | `context` | 100 | устойчивые факты с провенансом (`[MEMORY: project facts]`) |
| `plugin.synth-memory.recall` | `volatile` | 110 | recall по вопросу хода (`[MEMORY: recall for this turn]`) |

**Метаданные блока (`meta`).** Блок `facts` возвращает `{ content, meta: { factIds, itemCount } }`
(`packages/plugin-memory/src/blocks/facts-block.ts`) — id фактов и их число; блок `recall` —
`{ content, meta: { itemCount } }` (число фрагментов выдачи). Хост переносит
`PromptBlockContent.meta?: Record<string, unknown>` (`shared/src/types/prompt-blocks.ts`)
в `PromptBlock.meta` (в текст промпта не уходит; в remote-loader ограничение ~8 КиБ), а
`collectMemoryPromptContext` (`engine/orchestrator/phases/process-setup.ts`) кладёт их в
`promptMeta.memory.<facts|recall>`: `factIds?: string[]` (sanitize — только непустые строки без
дублей, порядок сохраняется) и `itemCount?: number` (для `facts` без явного — `factIds.length`).
По `factIds` UI фильтрует «В промпте` (`lastContext.facts.factIds` в `GET /sessions/:id/memory`),
по счётчикам — показывает строку «Память в промпте» во вкладке «Статистика».

**Тулы** (`provides.tools`, 6 тулов; локальное имя → полное имя реестра):

| Локальное имя | Полное имя | Назначение |
|---|---|---|
| `search` | `plugin_synth_memory_search` | поиск по памяти: `query`, `limit` (1..20), `kind`, `status` (`active`/`candidate`/`all`), `audience`, `scope`, `tags[]` |
| `write` | `plugin_synth_memory_write` | явное запоминание: `text` (≤ 2000), `kind?`, `projectId?`, `confidence?`, `ttlDays?`, `audience?`, `scope?`, `projectIds?`, `tags?` |
| `forget` | `plugin_synth_memory_forget` | коррекция/отзыв: `factId`, `mode: 'supersede'\|'retract'`, `text?` |
| `index` | `plugin_synth_memory_index` | индексы корпуса: `action: 'status'\|'create'\|'build'\|'rebuild'\|'rebuild_all'\|'delete'`, `indexId?`, `wait?` |
| `consolidate` | `plugin_synth_memory_consolidate` | слияние дубликатов фактов (`dryRun`, порог) |
| `graph` | `plugin_synth_memory_graph` | граф сущностей и связей (`entity?`, `depth` 1..3, `limit`) |

**Модель данных и формат строки.** Каждая строка блока — утверждение + провенанс
(`- <текст> (src: <sourceKind> <sourceId>, <YYYY-MM-DD>)`); для `audience: 'agent'` в строку
добавляется маркер `[agent] ` (отдельной секции нет — ADR-160 S4). Если индекс `stale` — recall
добавляет `[MEMORY: index stale, rebuild pending]`. Блок детерминирован (один вход → один текст,
иначе дрожит prompt-cache, ADR-070).

### 3.2. Блок-инструкция плагина и подстановка `{{tool:<local>}}`

Инструкция агенту (что такое память, когда искать/писать/отзывать, скоупы и теги, запрет
обслуживающих операций без просьбы, запрет секретов) живёт **в плагине** — блок
`plugin.<name>.guide` (tier `context`, order 25), локализация по `ctx.language` (`ru` → русский,
иначе английский). Ядровых `packages/core/prompts/system/MEMORY.{ru,en}.md` и резолвера
`engine/context/memory-availability.ts` больше нет.

- Имена тулов в тексте блока — **только плейсхолдеры** `{{tool:<local>}}`: плагин не знает свой
  namespace в реестре тулов. Хост (`engine/context/plugin-tool-placeholders.ts`,
  `substitutePluginToolPlaceholders`) заменяет их на полное имя (`pluginToolFullName`), если
  локальное имя есть в списке тулов плагина.
- **Fail-closed:** остался хоть один неразрешённый плейсхолдер — блок в промпт **не добавляется**,
  в лог идёт `warn` с именем плагина/ключа (сырой `{{tool:…}}` модель не увидит).
- Переопределение инструкции на инстансе **не делается** (ADR-160): текст жёстко связан с именами
  тулов и семантикой конкретного провайдера.
- Блок не зависит от доступности сервиса памяти: инструкция — статика; недоступный сервис даёт
  пустые блоки `facts`/`recall` и понятные ошибки тулов.

### 3.3. Настройки плагина

Настройки — запись `plugins['synth-memory'].settings` в `{dataDir}/plugin/plugins.json` (ADR-090).
Схема формы объявлена в манифесте (`provides.settings`, упрощённая JSON-Schema — [PLUGINS.md](./PLUGINS.md)
§3.2), значение читается через `facade.getSettings()`, пишется через
`PUT /api/v2/plugins/synth-memory/settings` (ADMIN).

| Ключ | Тип | Дефолт | Что |
|---|---|---|---|
| `factsLimit` | integer 1..20 | 6 | фактов в блоке `facts` |
| `recallLimit` | integer 1..20 | 5 | фактов в блоке `recall` |
| `minScore` | number 0..1 | 0.34 | порог keyword-скоринга recall |
| `topK` | integer 1..50 | 5 | результатов поиска по индексу |
| `consolidateThreshold` | number 0.5..0.99 | 0.9 | порог косинуса для слияния дублей |
| `embeddingModel` | string | `''` | модель эмбеддингов (пусто — модель инстанса) |
| `dimensionProbeTtlMs` | integer 0..600000 | 30000 | TTL кэша пробы размерности |
| `agentMemory.enabled` | boolean | `true` | индивидуальная память агентов (`audience: 'agent'`) |
| `agentMemory.defaultAudience` | enum `agent`\|`shared` | `agent` | аудитория по умолчанию при записи агентом |
| `agentMemory.agentFactsLimit` | integer 0..20 | 3 | кэп agent-фактов в блоке (S11) |
| `agentMemory.allowInstanceWrite` | boolean | `true` | можно ли писать `instance`-факты (S8) |
| `tags.enabled` | boolean | `true` | теги принимаются и фильтруют |
| `tags.max` | integer 0..8 | 8 | максимум тегов на факт |

Плагин читает и дополнительные ключи (`maxChunks`, `chunkChars`, `chunkOverlap`, `maxFileBytes`,
`exclude`) — они не вынесены в UI-форму схемы. Значение вне диапазона → **дефолт** (fail-soft: плохая
настройка не ломает ход).

### 3.4. Пайплайны плагина

Встроенных шаблонов памяти в ядре **больше нет** (`builtin:memory-*` и `engine/pipelines/builtin.ts`
удалены в Ф10). Плагин объявляет свои шаблоны в `provides.pipelines` (inline-`definition` в формате
`PipelineSpec`, id — `plugin:<name>:<id>`):

| id | Узлы | Вход | Назначение |
|---|---|---|---|
| `plugin:synth-memory:consolidation` | `agent` (`assistant`) | `{sessionId}` | извлечь устойчивые утверждения из сессии (`read_session_reference` → `plugin_synth_memory_write`) |
| `plugin:synth-memory:consolidate-facts` | `tool` `plugin_synth_memory_consolidate` | — | слить дубли фактов проекта (`dryRun:false`) |
| `plugin:synth-memory:reindex` | `tool` `plugin_synth_memory_index` | — | `action:'rebuild_all'`, `wait:true` — пересобрать проектные индексы |

Синхронизация шаблонов — `syncPluginPipelines` (`engine/pipelines/plugin-pipelines.ts`): при старте
инстанса (после старт-активации плагинов) и на хуках жизненного цикла плагинов. Уже созданный
шаблон не перезаписывается, шаблоны неактивных плагинов удаляются, провенанс —
`installedBy: {pack, version}`. Подробности — [PIPELINES.md](./PIPELINES.md) §2.16.

## 4. Скоупы факта: `audience` × `scope` × `tags`

Три **ортогональные** оси (ADR-160 S1–S5, S8–S12): «кому», «где» и «о чём» — разные вопросы,
смешивать их нельзя.

| Ось | Значения | Отвечает на вопрос |
|---|---|---|
| `audience` | `agent` \| `shared` | кому: только пишущему агенту или всем |
| `scope` | `project` \| `projects` \| `instance` | где видно: один проект / несколько (`projectIds[]`) / весь инстанс |
| `tags` | свободные метки | о чём (retrieval), **не** видимость и **не** приоритет |

Примеры (сценарий dev / ops / addons в одном рабочем каталоге):

| Факт | `audience` | `scope` |
|---|---|---|
| «DevOps: деплой test только через Fleet, не kubectl» | `agent` (devops) | `instance` — знание агента во всех проектах |
| «Стенд test собирается `build-and-publish.sh`» | `shared` | `projects: [dev, ops]` — в addons не нужен |
| «Клиент X: не трогать его репозиторий» | `shared` | `project` (клиентский проект) |
| «Команда: пароли только в vault» | `shared` | `instance` |

**Правила.**

- **Дефолт записи агентом — `audience: 'agent'`** (S2, настройка `agentMemory.defaultAudience`):
  общие знания живут в `AGENTS.md`, проектных скиллах и инвариантах; `shared` — только явным
  параметром.
- Агент пишет **только для себя** (S3): `agentRole` всегда = роль пишущего, подменить нельзя.
- `scope` по умолчанию: сессия в проекте → `project`; сессия без проекта → `instance`.
- `instance`-факт может писать любой агент (S8) — пока `agentMemory.allowInstanceWrite` включён.
- `agent`-факт всегда `instance`-скоуп (S10): знание агента переезжает между проектами, но видно
  только этому агенту.
- **Видимость** (единое правило `isFactVisible` в плагине и `factVisibleInProject` в портале): агент
  видит `shared` в своём скоупе **+ свои** `agent`; чужие `agent`-факты не видны. Сессия без проекта
  видит только `instance`-факты (и свои `agent`, они всегда `instance`).
- **Приоритет — специфичность, не теги** (S4): `agent → project → projects[] → instance`, внутри —
  `confidence ↓ → updatedAt ↓ → id ↑`; в строке блока маркер `[agent]`; кэп
  `agentMemory.agentFactsLimit` (дефолт 3 при `factsLimit` 6), чтобы общие факты не голодали.
- **Теги** (S5, S12): только ASCII — `^[a-z0-9][a-z0-9._-]*$`, ≤ 32 символов, ≤ 8 тегов на факт
  (`tags.max`), нормализация lowercase/trim; фильтр в `search` (факт проходит, если содержит
  **каждый** из перечисленных) и boost в recall (совпал тег с темой хода → выше); на видимость и
  приоритет не влияют.
- `validFrom` у факта **не вводится** — остаются `createdAt`/`updatedAt`/`validUntil`.

**Хранение и запросы.**

- `MemoryFactRecord` (`storage/ports/memory-fact-repository.ts`): `audience?`, `scope?`, `projectIds?`,
  `agentRole?`, `tags?` (плюс прежние `namespace`/`projectId`/`userId`/`kind`/`metadata`/…).
  Отсутствие `audience` читается как `shared`; отсутствие `scope` выводится: есть `projectId` →
  `project`, иначе `instance`.
- `MemoryFactQuery`: те же фильтры (`audience`, `scope`, `agentRole`, `projectIds[]`, `tags[]` —
  «содержит каждый»).
- PG: `agent_role text`, `project_ids jsonb` + GIN, `tags jsonb` + GIN, `audience`/`scope`/`agent_role`
  — btree (миграция `062_memory_scopes`).
- **Консолидация — внутри (audience, scope)**: иначе `consolidate` слил бы agent-факт с общим.
- **Индекс `facts` — только видимые факты**: иначе recall утёк бы чужой agent-факт.

## 5. Секреты в памяти

**Что работает в ядре (базовый контур, ADR-036/ADR-146/ADR-153):**

| Механизм | Покрытие |
|---|---|
| `input-guard` обфусцирует все сообщения (включая tool-результаты), system prompt и `tools` перед отправкой в LLM | ✅ |
| `applyToolContentFilter` (ADR-146) на всех результатах тулов, включая плагинные | ✅ |
| `obfuscateUserMessageForHistory` — user-сообщения обфусцируются при записи в историю | ✅ |
| `secret-files.ts` — плагин не читает секретные файлы (`facade.security`) | ✅ |
| `SECRET_UNRESOLVED` — неразрешённый плейсхолдер → тул не исполняется | ✅ |

**Что добавлено в ADR-160 Ф7 (S13):**

1. **`facade.secrets`** (`engine/plugins/secrets-service.ts`, `PluginSecretsService`) — единственный шов
   плагина к карте обфускации сессии (ADR-036) и резолверу vault (ADR-151/ADR-153):
   - `obfuscate(sessionId, text)` — маскирует известные секреты сессии (значения карты +
     разрешённые vault-ссылки + значения vault, доступные сессии) плейсхолдерами; новые значения
     дописывает в карту/ссылки сессии точечной мутацией метаданных;
   - `deobfuscate(sessionId, text)` — восстанавливает значения по плейсхолдерам; неразрешённый
     v2-токен — **fail-closed** (`SECRET_UNRESOLVED`, не глотается);
   - `containsSecrets(text)` — есть ли в тексте паттерны секретов (без раскрытия значений).
   - **Сессия обфускации:** у сессии берутся её `obfuscationMap`/`obfuscationRefs`; если оба пусты и
     есть `parentId` — карта родителя (сабагент пишет/читает карту родителя). Нет сессии — ошибка
     (fail-closed).
   - **Аудит:** при фактической подстановке/обнаружении — запись security-аудита `scope:'vault'`,
     `action:'use'`, `source:'runtime'`, `actor:'plugin:<имя>'`, `after:{consumer, op, count}` — **без
     значений и текста**. Аудит best-effort (ошибка журнала не отменяет операцию).
2. **Память: обфускация на записи** — `write` прогоняет текст через `containsSecrets` → отказ
   `MEMORY_SECRET_REJECTED`, затем `obfuscate` → в хранилище ложатся плейсхолдеры, не значения.
3. **Отказ `MEMORY_SECRET_REJECTED`** при паттерн-детекте — модель учится не сохранять секреты
   (сообщение несёт машинный код, значения секрета в сообщении нет).
4. **Belt-and-braces в ядре** — `scoped-memory.ts` (chokepoint записи плагина в порт фактов) прогоняет
   детектор секретов; политика `MemorySecretPolicy`: `reject` (по умолчанию — `MemorySecretRejectedError`
   с кодом `MEMORY_SECRET_REJECTED`), `mask` (значения → `[REDACTED]`), `off`. Задаётся опцией хоста
   `memorySecretPolicy`.
5. **`synth doctor`** — проверка `memory-secrets`: скан существующих фактов на явные паттерны
   секретов; в отчёт идёт **только число** фактов с находками (ни текстов, ни значений). Статус
   `warn`; нет порта фактов — `skipped`.
6. PG-миграция `063_memory_secret_scan` — **только отчёт** (`RAISE NOTICE` с числом подозрительных
   строк), данные не меняет.

**Что где лежит, куда уходит (обфускации при индексации нет by design):**

| Источник | Где лежит | Обфускация | Куда уходит |
|---|---|---|---|
| Файлы workspace (индекс `files`) | `memory/chunks/**` (file) / `memory_chunks` (PG) | **нет** | весь корпус — в провайдер эмбеддингов; top-K фрагментов — в LLM (recall) |
| Факты (`write`; индекс `facts`) | `memory/facts.json` / PG `memory_facts` | **есть при записи** (плейсхолдеры вместо известных секретов; паттерн секрета → отказ) | текст фактов — в эмбеддинги (если индекс по фактам) и в промпт (блок фактов) |
| История сессий | `sessions/*.json` | user-сообщения обфусцируются при записи; tool-результаты — при отправке в LLM | читается консолидацией (`read_session_reference`) → факты |
| Граф | выводится из фактов | нет | только ответ тула `graph` (в LLM через Gateway) |
| Портал | читает факты/индексы | нет | админ в UI видит факты как есть (плейсхолдеры для известных секретов) |
| Бэкап | file-backend включает `memory/` и `sessions/` | нет | архив (`synth backup --encrypt` — шифрование архива) |

`GatewayProvider.embed` прогоняет только фильтры фазы `embedding` (`llmFilters`), **без**
обфускации и rate-limit; встроенный Input Guard (обфускация чата) работает в chat-контуре и **по
умолчанию включён** (ADR-147; отключение — `llmGateway.enabled: false`).

**Что исключается из корпуса всегда** (политика ядра `engine/security/secret-files.ts`, без opt-out;
плагин получает предикаты через `facade.security` — в его бандле имён секретных файлов нет, иначе
сканер расширений блокирует его как эксфильтрацию):

- каталоги: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.terraform`, `.gcloud`, `secrets`
  (плюс служебные `node_modules`, `.git`, `dist`, `build`, `.next`, `coverage`, `tmp`);
- файлы (basename): `.env`, `.env.*`, `.npmrc`, `.pypirc`, `.netrc`, `_netrc`,
  `.git-credentials`, `credentials`, `credentials.json`, `secret(s).{json,yaml,yml}`,
  `service-account*.json`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`,
  `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`,
  `*.tfstate`, `*.tfstate.*`.

**Рекомендации (снижают остаточный риск):**

1. **Эмбеддинги — локальные**: `plugins.embeddingProvider=ollama` (+ `embeddingModel`), иначе каждый
   чанк корпуса уходит внешнему провайдеру; выбор модели — §12.3.
2. **Instance-индекс — только для заведомо нечувствительных корпусов** (общая документация,
   регламенты): он виден всем сессиям. Рабочие файлы — `scope:'project'`.
3. **Секреты — вне workspace** (в `secrets/` вне репозитория): исключения по именам не ловят
   секреты в нестандартных файлах (`docker-compose.yml`, `*.md`, `config.yaml` с паролями).
4. **Сузить корпус**: `source.filter` (один glob) до нужного подкаталога.
5. **Чат**: обфускация включена по умолчанию (ADR-147) — отключать шлюз (`llmGateway.enabled: false`)
   только осознанно.
6. **Бэкапы** с памятью — `--encrypt`; срок хранения — по политике.

**Остаточный риск (принят осознанно):** секреты в нестандартных файлах и в уже собранных индексах;
инстансный индекс расширяет видимость корпуса на всех пользователей; тексты фактов, записанных до
ADR-160, могли содержать секреты (их находит `synth doctor` → `memory-secrets` и миграция 063 —
отчётом). Маскирование при индексации (необратимое или с картой) не реализовано — отдельное
продуктовое решение.

## 6. Портал `/api/v2/memory`

**Где.** Center-tab «Память» (`packages/ui/src/components/panels/MemoryTab.tsx`) + админ-категория
«Память» в Настройках; спека HTTP — [API_V2.md](./API_V2.md) §5.38. Роутера в UI нет (нельзя —
`packages/ui/AGENTS.md`).

**Namespace подставляет сервер**: `plugin:<провайдер>` (клиент его не задаёт; `namespace` в query
игнорируется). **Провайдер запроса:** `?provider=` (явно) → провайдер проекта (`project.memory.provider`
через `projectId`) → инстансный дефолт. Нет провайдера или он не активен — **пустое состояние**
(пустые списки, не 409/404).

| Метод | Путь | Что |
|---|---|---|
| GET | `/status` | `{provider:{id, mode, active}, readiness, namespace, facts:{total, active}, indexes:{total, ready, stale, failed, building}}` |
| GET | `/providers` | `{providers:[{name, title?, description?, capabilities, version, trustLevel?}], missing:[…]}` — активные провайдеры + имена из `project.memory.provider`, которых нет на инстансе |
| GET | `/providers/:name/stats` | `?projectId=` → `{provider, namespace, projectId, facts:{total, byStatus, byAudience, byScope}, indexes:{total, byState}}`; без `projectId` — инстансные агрегаты по namespace |
| DELETE | `/providers/:name/data` | `?projectId=` (факты и индексы этого проекта) или `?scope=instance` (вся память провайдера, включая инстансные факты и индексы с чанками) → `{provider, projectId, deletedFacts, deletedIndexes}` |
| GET | `/facts` | страница фактов; фильтры `query`, `kind`, `status` (`active` по умолчанию), `projectId` — **видимые в проекте** (project-матч / `scope:'projects'` содержит проект / `instance`, как в `/providers/:name/stats`), `audience`, `scope` — значение или список через запятую (`project,projects`), `ids` — список id через запятую, `agentRole`, `tags` (через запятую), `limit` (1..200), `offset`; `total` — число записей под фильтрами; мусор → 400 `VALIDATION_ERROR` |
| GET | `/facts/:id` | факт (`MemoryFactRecord`); чужой namespace → 404 `MEMORY_FACT_NOT_FOUND` |
| PATCH | `/facts/:id` | правка видимости: тело строго `{audience?, scope?, projectIds?, tags?}` (лишние поля → 400); `scope:'projects'` требует непустого `projectIds`; `audience:'agent'` допустим только у факта с `agentRole`; теги нормализуются как в плагине |
| GET | `/indexes` | страница индексов (без чанков); фильтры `projectId`, `state`, `scope` |
| PATCH | `/indexes/:id` | переключатель `enabled` проектного индекса (инстансный — 409 `MEMORY_INDEX_NOT_TOGGLEABLE`) |
| POST | `/indexes` | создание индекса (`202`) — через админ-тул `plugin_synth_memory_index` |
| POST | `/indexes/:id/rebuild` | пересборка (`202`) |
| DELETE | `/indexes/:id` | удаление (`204`) |
| POST | `/consolidate` | консолидация фактов → отчёт (`cluster`/`superseded`/`kept`) |
| GET | `/graph` | граф памяти (`entity?`, `depth?` 1..3, `limit?` 1..200, `projectId?`) |

**Видимость в проекте (единое правило).** `packages/core/src/memory/fact-visibility.ts`
(`factVisibleInProject`/`factScopeOf`/`factAudienceOf`): факт видим в проекте, если `scope:'project'` и
`projectId` совпадает, `scope:'projects'` содержит проект в `projectIds[]`, или `scope:'instance'`
(старые записи без `scope` выводятся из `projectId`). Это правило используют `GET /memory/facts` с
`projectId`, `GET /memory/providers/:name/stats` и `facts.active` в `GET /sessions/:id/memory` (у
сессии без проекта — только `scope:'instance'`) — список и счётчики не расходятся. В `GET
/memory/facts` видимость в проекте, `ids` и список `scope` считаются в памяти; `total` — число
записей под фильтрами.

**Права** (граница — `authorizeProject`/`authorizeProjectOwnerAccess`; инвариант 16, service-key
проекция `allowedProjects` — до RBAC и до порта):

| Операция | Право |
|---|---|
| чтение (status, providers, stats, facts, indexes, graph) | чтение проекта (`canReadProject`) / `ADMIN` (managed); `/status` и `/providers` — агрегаты инстанса |
| мутации индексов, консолидация, `PATCH /facts/:id` | право изменения содержимого проекта (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`); **`PATCH` instance- и межпроектных фактов** — только `ADMIN` |
| `DELETE /providers/:name/data?projectId=` | **владелец проекта или `ADMIN`** (`EDITOR` → 403; ADR-160 Q8) |
| `DELETE /providers/:name/data?scope=instance` | только **`ADMIN`**; для service-key с проектной проекцией — fail-closed `403 PROJECT_FORBIDDEN` |

**Аудит** (ADR-160 Q9): scope `memory` (`SECURITY_AUDIT_SCOPES`), действия `clear` (очистка данных
проекта) и `purge` (очистка всего провайдера); в записи — `{provider, projectId, deletedFacts,
deletedIndexes}` — **ни текстов фактов, ни значений, ни путей** (инвариант 13). Best-effort: сбой
журнала не отменяет очистку.

**Live.** Портал перечитывает снимки по событию `memory.updated` (§7), второго транспорта нет
(инвариант 6).

**Вкладка «Память» в UI** различает четыре состояния:

| Состояние | Что показываем |
|---|---|
| на инстансе нет активных провайдеров | «память недоступна: плагин не установлен» + ссылка в настройки |
| провайдеры есть, в проекте не подключены | секция «Статус» (в самом низу) — селектор провайдера и «Включить» (с подтверждением) |
| подключён | факты, индексы, автоматизация; управление провайдером — в секции «Статус» (внизу) |
| имя в проекте не установлено (`missing`) | предупреждение + предложение выбрать другого |

**Где действия провайдера.** В правой панели (секция «Статус», в самом низу вкладки
«Память») — управление провайдером **проекта**: селектор провайдера и кнопки «Включить» /
«Выключить» / «Сменить провайдера» (каждое действие — через диалог подтверждения; меняется только
`project.memory.provider`, **данные не удаляются**; для сессии без проекта и remote-проекта — скрыто).
«Очистить данные» (`?projectId=`) и «Очистить данные инстанса» (`?scope=instance`) — только в
админ-разделе «Настройки → Память» (секция «Действия с провайдером», `MemorySettings.tsx` +
`settings/MemoryProviderActions.tsx`): там же селектор проекта, inline-подтверждение и итог
(сколько фактов/индексов удалено); необратимые операции — прерогатива админских настроек
(`ADMIN` в managed; в standalone раздел доступен как раньше).

**Фильтры и карточки фактов** (в стиле «Процессы»/«Автоматизация»). Сверху три строки: (1) слева
чипы аудитории (`agent`/`shared`), **справа прижат тумблер «Показать инстансные»** (выключен —
только проектные: `projectId` + `scope: ['project','projects']`; включён — включая инстансные:
`scope: ['project','projects','instance']`; у сессии без проекта тумблера нет — только
`scope: 'instance'`); (2) чип «В промпте» (по умолчанию включён — фильтр `ids` по
`lastContext.facts.factIds` последнего хода; id нет — пустое состояние без запроса к серверу) и
статус-чипы (`active`/`candidate`/`superseded`/`retracted`, по умолчанию «Активные», повторный
клик — «все»); (3) в одну строку — теги, селектор агента и иконочная кнопка сброса (подпись в
тултипе). Селектор агента — фильтр `agentRole` по владельцу personal-факта (`audience: 'agent'`,
ADR-160 S3); список — реестр агентов (`GET /agents`), а не свободный текст. Факты и
индексы — компактные карточки `PanelCard` (`components/ui/PanelCard.tsx`): в шапке — текст/имя и
бейдж статуса, в сворачиваемых «Подробностях» — область/аудитория/теги/роль/уверенность/id/даты;
действия — иконочные кнопки («Видимость» — форма правки внутри карточки, «Пересобрать» — у
индексов). Список фактов показывает «показано X из Y» и «Показать ещё» (догрузка по `offset`);
секция «Статус» провайдера перенесена в самый низ вкладки. Правка видимости — владелец
проекта/`ADMIN` (права проверяет сервер, 403 показывается). Настройки провайдера — секция
«Плагины» в админ-разделе (`PluginSettingsSection.tsx`, поля из `provides.settings`).

**Вкладка «Статистика».** В сетке метрик секции «Последний ответ» — два пункта **«Факты памяти»** и
**«Recall памяти»** (StatCell, без отдельного подзаголовка): число единиц (`factIds.length`/`itemCount`)
и оценка токенов (`≈N ток.`), при статусе не `loaded` — подпись статуса в скобках; тултип — символы/токены
и расшифровка статуса; блока в промпте не было — `—` (как у прочих метрик). «Статистика памяти»
(`memory/MemoryProviderStats.tsx`) —
после «Состава промпта»: всегда видна сводка «Фактов всего»/«Индексов всего», остальное
(по статусам/аудитории/области, состояния индексов) — в сворачиваемом блоке (по умолчанию
свёрнут, как «Состав промпта»/«История»). Срез грузит сам `StatsTab` (`getSessionMemory`); для
remote-проекта — «Память в промпте» есть, статистика памяти скрыта.

**Live-обновление.** `MemoryTab` (и обёртка секций памяти в «Статистике») подписаны на
`useMemoryStore.revision` (`stores/memoryStore.ts`), которую поднимает событие шины
`memory.updated` (§7); по изменению перечитываются срез сессии и все секции вкладки
(собственного опроса нет — инвариант 6).

## 7. Метрики и события

**Метрики** (реестр ядра, ADR-094; источник — `metrics/collectors/memory.ts`; пересчёт на скрейпе):

| Серия | Лейблы | Что |
|---|---|---|
| `synth_memory_facts` | `provider`, `status`, `audience` | число фактов по статусам (`candidate`/`active`/`superseded`/`retracted`) и аудитории (`agent`/`shared`), по каждому активному провайдеру (namespace `plugin:<name>`) |
| `synth_memory_indexes` | `status` | число индексов по состояниям (`building`/`ready`/`stale`/`failed`) |
| `synth_memory_index_chunks` | `status` | суммарное число чанков по индексам в каждом состоянии |
| `synth_memory_context_injected_total` | `block`, `status` | блоки памяти (`facts`/`recall`), ушедшие в промпт хода |
| `synth_memory_context_chars` | `block` | объём блока памяти (символы) |
| `synth_memory_recall_queries_total` | `kind`, `outcome` | recall/search-запросы (`recall`/`search`, `hit`/`empty`/`unavailable`/`error`) |
| `synth_memory_recall_hits` | `kind` | число найденных фрагментов |
| `synth_memory_recall_duration_seconds` | `kind` | длительность recall-запроса |

Правила: кардинальность ограничена (лейблы — фиксированные наборы значений, кроме имени провайдера
из реестра); `namespace`/`project_id`/`session_id` в лейблах нет; **порта нет — серий нет** (нули-
обманки не показываем); активных провайдеров нет — серии фактов не публикуются; ошибка порта не
ломает скрейп. Каталог — [OBSERVABILITY.md](./OBSERVABILITY.md) §«Память».

**Событие `memory.updated`** — инстансный канал шины (ADR-118), payload
`{scope: 'facts'|'indexes', action: 'create'|'update'|'delete'|'rebuild'|'consolidate', id?, provider?}`
— `provider` (ADR-160) нужен, чтобы UI знал, что перечитывать; `audience`/`scope` в payload **не**
уходят (это данные факта, а не адрес перечитывания). Событие входит в
`USER_FACING_INSTANCE_EVENTS` (`packages/backend/src/events/instance-events.ts`) — доставляется
**обычному USER** (нужен для живой перечитки правой панели «Память»; ни текстов фактов, ни
эмбеддингов в payload нет — инвариант 13). Публикация посажена на **запись в порт**: chokepoint
плагина — `engine/plugins/scoped-memory.ts`; `PATCH /indexes/:id` портал публикует сам
(единственный путь мимо фасада). Ни текста фактов, ни эмбеддингов, ни корпуса индекса в событии нет
(инвариант 27).

## 8. CLI `synth memory`

**Тонкий клиент HTTP API v2** портала (`packages/core/src/cli/memory-commands.ts`): логики памяти в
CLI нет — только вызовы `/api/v2/memory/*` работающего инстанса.

```bash
synth memory providers [--json]                              # активные провайдеры и missing
synth memory stats     [--provider <name>] [--project <id>] [--json]   # статистика провайдера
synth memory clear     [--provider <name>] (--project <id> | --scope instance) --yes [--json]
synth memory status    [--json]
synth memory list      [--project <id>] [--state <state>] [--scope project|instance] [--json]
synth memory index     [projectId] [--name <name>] [--source files|facts] [--scope project|instance] \
                       [--filter <glob>] [--wait] [--timeout <sec>] [--json]
synth memory rebuild   <indexId> [--wait] [--timeout <sec>] [--json]
synth memory drop      <indexId> [--yes]
```

- `providers` — `GET /memory/providers`: список активных провайдеров (имя, версия, заголовок, trust,
  capabilities) и предупреждение «Нет на инстансе (указаны в проектах)».
- `stats`/`clear` — провайдер берётся из `--provider`, иначе из провайдера проекта (`--project`),
  иначе первый активный (`PROVIDER_REQUIRED`, если активных нет). `clear` без `--yes` — отказ
  (код выхода 1); `--scope instance` и `--project` несовместимы; `--scope` — только `instance`.
- Общие опции (на каждой подкоманде): `--url <base>`, `--token <key>`, `--config <path>`,
  `--data-dir <dir>`.
- Подключение: адрес `--url` → `remote.backendUrl` → `http://127.0.0.1:<port>` (`SYNTH_PORT` →
  `core.port` → 5000); ключ `--token` → `SYNTH_API_KEY` → `core.apiKey` → файл
  `{dataDir}/secrets/api-key` (значение нигде не печатается).
- Асинхронность: `index`/`rebuild` отвечают `202`, `--wait` опрашивает состояние (интервал 1 с,
  таймаут 300 с, `--timeout`); `drop`/`clear` требуют `--yes`.
- Коды выхода: `0` — успех; `1` — отказ (HTTP-ошибка с кодом/текстом `{error:{code,message}}`,
  сетевая ошибка, нет токена, нет `--yes`, таймаут, неверный `--scope`/отсутствие `projectId`).

**Область индекса (`--scope`).** `project` (по умолчанию) — индекс виден только своему проекту;
`instance` — общий корпус инстанса. Для `--scope instance --source files` позиционный `projectId`
обязателен и значит *источник корпуса* (чей workspace); для `--scope instance --source facts` он не
нужен и в тело не уходит.

## 9. Данные и миграции

**PostgreSQL** (`packages/storage-postgres/src/migrations/`):

| Миграция | Что делает |
|---|---|
| `059_memory_namespace_rename` | `memory_facts.namespace`/`memory_indexes.namespace`/`provider_id`: `plugin:synth-plugin-memory` → `plugin:synth-memory`; старые полные имена тулов в `pipeline_specs.draft`, `pipeline_versions.spec`, `pipeline_runs.spec`, `settings.value` (`permission`, `toolsDisabled`), `sessions.settings` → `plugin_synth_memory_*` |
| `060_project_memory_provider` | `projects.memory`: `enabled !== false` → `{"provider":"synth-memory"}`, `enabled: false` → `{}`; ключа `enabled` больше нет |
| `061_drop_builtin_memory_pipelines` | удаляет определения и версии `builtin:memory-%` (и legacy-определения); прогоны не трогает |
| `062_memory_scopes` | колонки `audience`, `scope`, `project_ids`, `agent_role`, `tags` + btree/GIN-индексы + бэкфилл (`shared` + `project`/`instance`) |
| `063_memory_secret_scan` | отчёт о фактах с признаками секретов (`RAISE NOTICE`, данных не меняет) |

**Файловый backend** (`storage/instance-meta.ts`, `storage/memory-migrations.ts`): схема данных
инстанса — **v8** (`toVersion` 5..8 — четыре шага ADR-160: `memory-namespace-rename-v1`,
`project-memory-provider-v1`, `drop-builtin-memory-pipelines-v1`, `memory-scopes-v1`). Каждый шаг
идемпотентен (маркеры в `settings.json → migrations` + проверка фактического наличия старых
значений) и закрывается в `synth migrate` (+ `--dry-run`). Отчёт по секретам файловым шагом не
дублируется: его даёт `synth doctor` (`memory-secrets`) на любом backend. Файлы
`{dataDir}/memory/{facts,indexes}.json` и `memory/chunks/<id>/g<gen>.json` **не
переименовываются** — namespace/providerId лежат в записях.

Подробности перехода — [UPGRADE.md](./UPGRADE.md).

## 10. Контракты и модель данных

Портал работает через порты, контракта `MemoryProvider` в `shared` нет (альтернатива отвергнута:
порты + фасад закрывают и реестр, и портал).

**Платформа портов** (`storage/ports/memory-fact-repository.ts`):

```ts
export type MemoryFactStatus = 'candidate' | 'active' | 'superseded' | 'retracted';
export type MemoryFactAudience = 'agent' | 'shared';
export type MemoryFactScope = 'project' | 'projects' | 'instance';

export interface MemoryFactRecord {
  id: string;
  namespace: string;                 // plugin:<имя плагина>
  version: number;
  text: string;
  kind: string;                      // decision | constraint | reference | preference | observation
  projectId?: string;
  userId?: string;
  provenance: MemoryFactProvenance;  // { sourceKind, sourceId, uri?, revision?, capturedAt }
  confidence: number;                // 0..1
  status: MemoryFactStatus;
  createdAt: string;
  updatedAt: string;
  validUntil?: string;
  supersededBy?: string;
  revisions?: MemoryFactRevision[];
  metadata?: Record<string, unknown>;
  audience?: MemoryFactAudience;     // отсутствие читается как shared
  scope?: MemoryFactScope;           // отсутствие выводится по projectId
  projectIds?: string[];             // для scope: 'projects'
  agentRole?: string;                // владелец agent-факта
  tags?: string[];                   // нормализованные метки
}
```

Порт индексов (`memory-index-repository.ts`): `MemoryIndexRecord` (`id`, `namespace`, `name`,
`providerId`, `scope: 'project'|'instance'`, `source {kind, filter?}`, `state`
`building|ready|stale|failed`, `generation`, `fingerprint`, `enabled`, `stats`) + чанки
(`replaceChunks`/`listChunks`/`deleteChunks`/`countChunks`).

**Scoped-доступ плагина** (`engine/plugins/scoped-memory.ts`): namespace `plugin:<имя плагина>`
навязывает хост; чужое = «не найдено» (`null`/`false`/`0`), а не 403; `supersede` проверяет оба id
(заменяемый факт и новую версию); при записи факта применяется политика секретов (§5) и
публикуется `memory.updated`.

**Версионирование — независимые оси:** схема данных памяти (миграции 059–063 / v8), поколение
индекса, фингерпринт эмбеддинга, версия факта, версия контракта слоя плагинов. Правило: смена модели
эмбеддинга делает индекс `stale`, а не «похожим».

## 11. Жизненный цикл и деградация

```text
install (scan → trust-floor → install-policy) → enable → activate
  resolve → integrity → semver → trust/scan → policy → import → facade → disposers → audit
                                                                        │
                     ┌──────────────────────────────────────────────────┘
                     ▼
   registerPromptBlock(guide) · registerPromptBlock(facts) · registerPromptBlock(recall)
   registerTool(search|write|forget|index|consolidate|graph)
                     │
               деактивация → disposers в обратном порядке (и провайдер пропадает из реестра)
```

| Ситуация | Поведение |
|---|---|
| `load()` блока бросил | `warning`, блок пуст, ход продолжается (правило `promptBlocks`) |
| неразрешённый `{{tool:…}}` в блоке | блок не добавляется + `warn` (fail-closed) |
| провайдер не выбран (или `defaultProvider` пуст) | блоки провайдеров памяти и их тулы скрыты, остальное работает |
| провайдер выбран, но не активен (`missing`) | блоков/тулов нет, портал и вкладка показывают `unavailable` + `missing` |
| индекс `building` | блок recall помечен `stale`, recall отдаёт `readiness: 'degraded'` |
| индекс `stale` (сменилась модель) | recall работает по старому поколению и помечает; портал показывает «требуется пересборка» |
| провайдер недоступен (внешний сервис лёг) | `readiness: 'unavailable'`, блок пуст, тул возвращает ошибку с причиной; сессия не падает |
| бюджет символов превышен | хост обрезает (голова+хвост, `[TRUNCATED: …]`), `status: 'truncated'` |
| сессия с `settings.systemPrompt` | блоки плагинов не добавляются (override заменяет всё) |
| саб-агент `task` | промпт собирается мимо Composer — память туда не попадёт (известное ограничение ADR-090) |
| шаг пайплайна | Composer вызывается, но `query`/`turnId` не заполняются → блок recall пуст |
| порт фактов недоступен | `GET /status` → 200 с `readiness: 'unavailable'`; серии фактов не публикуются; `doctor` `memory-secrets` → `skipped` |

## 12. Движок RAG и эмбеддинги

### 12.1. Что делает плагин

Логика памяти: чанкер (markdown-aware, `chunkChars` 1200 / `chunkOverlap` 200, `chunkerVersion` в
фингерпринте), батч-эмбеддинги через `facade.embed` (≤ 32 текста), индекс с поколениями
(`generation + 1`, атомарный `replaceChunks` → `saveIndex`), гибридный поиск (keyword + cosine →
RRF `k = 60`), консолидация (кластеризация по косинусу, канон по детерминированному приоритету,
`supersede` дублей, `dryRun`), граф сущностей (`[[сущность]]` / `[[сущность|связь]]` без LLM,
со-встречаемость, BFS 1–3).

**Консолидация скоупа:** кластеры строятся **внутри (audience, scope)** — общий и agent-факт не
сливаются. **Индекс `facts`** строится только по фактам, видимым в скоупе (чужой agent-факт в
выдачу не попадает).

**Деградация индекса:** фингерпринт — `model` + `dimension` + `chunkerVersion` (+ `normalize`);
расхождение → `state: 'stale'`; нет модели эмбеддингов → `plugin.embedding_not_configured`,
recall деградирует на keyword.

### 12.2. Настройки, влияющие на движок

`factsLimit`, `recallLimit`, `minScore`, `topK`, `maxChunks`, `chunkChars`, `chunkOverlap`,
`maxFileBytes`, `exclude` (glob-список), `embeddingModel`, `dimensionProbeTtlMs`,
`consolidateThreshold` — через `facade.getSettings` (§3.3).

### 12.3. Модели эмбеддингов

Провайдера и модель задаёт **инстанс**: `plugins.embeddingProvider` / `plugins.embeddingModel`
(ADR-023; сводка — [CONFIGURATION.md](./CONFIGURATION.md) §«Плагины (`plugins.*`)»). Плагин узнаёт
**фактическую** модель из фасада (`facade.embedding`) и вписывает её в фингерпринт индекса как
`provider/model` — поэтому смена модели помечает индекс `stale` **даже при совпадающей
размерности**.

| Модель (Ollama) | Размерность | Задержка | Объём | Рекомендация |
|---|---|---|---|---|
| `nomic-embed-text:latest` | 768 | ~0.1–2 с | 274 МБ | **По умолчанию** — быстро и компактно |
| `nomic-embed-text-v2-moe:latest` | 768 | ~6 с (cold) | 958 МБ | Качество при той же размерности |
| `qwen3-embedding:latest` | **4096** | 17–21 с | 4.7 ГБ | Только осознанно (объём векторов ×~5.3) |

```yaml
# config.yaml инстанса (env SYNTH_PLUGINS_EMBEDDING_PROVIDER / SYNTH_PLUGINS_EMBEDDING_MODEL — выше конфига)
plugins:
  embeddingProvider: ollama
  embeddingModel: nomic-embed-text:latest
```

После смены модели индексы становятся `stale` — пересобрать (`synth memory rebuild <indexId>`), иначе
recall деградирует до keyword. **Egress:** локальная модель не отправляет корпус наружу; внешний
провайдер получает **весь текст чанков** (обфускации при индексации нет, §5).

## 13. Тесты

1. **Реестр и политика** (`engine/memory/{providers,policy}.test.ts`): активный плагин с
   `provides.memory` — провайдер; без декларации/деактивированный — нет; `project.memory.provider`
   важнее дефолта; висячее имя → `missing`.
2. **Плагин** (`packages/plugin-memory/src/*.test.ts`): блок детерминирован, `guide` содержит только
   плейсхолдеры; видимость фактов (`fact-visibility.test.ts`), теги (`tags.test.ts`), скоупы
   консолидации (`consolidation-scope.test.ts`), видимость индекса (`index-visibility.test.ts`),
   манифест (`manifest-*.test.ts`), настройки (`settings.test.ts`).
3. **Подстановка плейсхолдеров** (`engine/context/plugin-tool-placeholders.test.ts`): разрешённые
   имена подставляются, неразрешённое → блок не добавляется.
4. **Портал** (`server/routes/memory-portal.test.ts`): провайдеры/статистика/очистка, фильтры фактов,
   `PATCH /facts/:id`, права (владелец/`ADMIN`/`EDITOR` → 403), аудит `memory`.
5. **Секреты** (`engine/plugins/secrets-service.test.ts`): `obfuscate`/`deobfuscate`/`containsSecrets`,
   fail-closed `SECRET_UNRESOLVED`, аудит `vault/use` без значений.
6. **Настройки плагина** (`engine/plugins/settings.test.ts`, `shared/src/types/settings-schema.test.ts`):
   запись, атомарность, валидация по схеме, права, событие.
7. **Пайплайны плагинов** (`engine/pipelines/plugin-pipelines.test.ts`): создание шаблонов, идемпотентность,
   удаление шаблонов неактивного плагина.
8. **Миграции** (`storage/memory-migrations.test.ts`, `storage-postgres/src/migrations/migrations.test.ts`):
   идемпотентность шагов 059–063 / v8.
9. **RBAC портала в managed** (`backend/src/routes/memory-acl.test.ts`) и матрица плагинов
   (`plugins-rbac-matrix.test.ts`).

## История

- 2026-12-15 — **ADR-161: дистрибуция и обновление плагинов** — независимая версия плагина памяти
  (`0.2.0`, `scripts/version-bump-plugin.sh`, гейт `version_mismatch`), публикация
  `scripts/publish-plugin.sh` (4 реестра, бета плагина — своим суффиксом), образ
  `docker/Dockerfile.backend` тянет `@itphx/synth-plugin-memory@<версия>` из npm-реестра Gitea
  (локальный стейджинг `docker/plugins/` удалён), `plugins.registry`/`plugins.trustedRegistries`,
  host-check при установке/обновлении, `synth plugin outdated`/`update --all`,
  `GET /api/v2/plugins/outdated` и бейдж в UI, персистентность `enabled`, провенанс `previous`.
- 2026-12-15 — **ADR-160 (Ф12): спецификация переписана под мультипровайдерную модель** — один
  провайдер на проект (`project.memory.provider`) + инстансный дефолт `plugins.memory.defaultProvider`,
  реестр провайдеров (`provides.memory`, approve для `community`, inline-only), блок-инструкция
  плагина `plugin.<name>.guide` с подстановкой `{{tool:…}}`, пайплайны плагина `plugin:synth-memory:*`,
  оси `audience` × `scope` × `tags`, настройки плагина (`provides.settings`), секреты (`facade.secrets`,
  `MEMORY_SECRET_REJECTED`, `memory-secrets`), портал (`providers`/`stats`/`clear`, фильтры,
  `PATCH /facts/:id`), аудит `memory`, метрики с `provider`/`audience`, событие с `provider`, CLI
  (`providers`/`stats`/`clear`), миграции PG 059–063 и файловая схема v8.
- 2026-12-13 — **активация на 0.14+/деплой**: диапазон `host` в `synth.pack` (`>=0.12.0 <0.14.0`) не покрывал
  0.14.x, и с релиза 0.14 плагин на test отклонялся с `plugin.host_mismatch` (факты и индексы в портах
  остались). Диапазон сделан **открытым** (`>=0.12.0`: совместимость держат `contracts`, а не минор хоста,
  иначе каждый релиз требует ручного подъёма границы); добавлен гейт `scripts/plugin-host-check.mjs`
  (`pnpm plugins:check`, CI; сверяет ещё и `synth.pack.version === package.json.version`), а
  деплой test не может уехать без плагина (с 2026-12-15 доставка — из npm-реестра Gitea,
  ADR-161, см. запись выше).
- 2026-10-25 — **модели эмбеддингов**: §2.4 — проверенные модели Ollama (`nomic-embed-text` 768 dim —
  рекомендация по умолчанию; `nomic-embed-text-v2-moe` 768 dim — качество при той же размерности;
  `qwen3-embedding` 4096 dim — объём векторов ×~5.3), настройка (`plugins.embeddingProvider`/
  `embeddingModel`, env `SYNTH_PLUGINS_EMBEDDING_*`) и правило «смена модели → индекс `stale`»
  (в фингерпринте — фактическая модель `provider/model` из `facade.embedding`); §10.1 дополнен
  ссылкой на §2.4.
- 2026-10-25 — **CLI `synth memory`: область индекса `--scope`**: `index` и `list` принимают
  `--scope project|instance` (дефолт `project`); у `index` позиционный `projectId` стал необязательным
  для `--scope instance --source facts` (в тело он не уходит), для `--scope instance --source files`
  он остаётся обязательным и значит *источник корпуса*; в таблице списка индексов — колонка
  `SCOPE`; значение флага проверяется локально (`VALIDATION_ERROR`, код выхода 1). §4.4.
- 2026-10-25 — **CLI `synth memory`**: тонкий клиент HTTP API v2 портала памяти
  (`packages/core/src/cli/memory-commands.ts`): `status`/`list`/`index`/`rebuild`/`drop`, резолвинг
  подключения (`--url`/`--token` → env → `core.apiKey` → файл `{dataDir}/secrets/api-key`),
  `--wait` для асинхронной сборки индекса (опрос состояния, таймаут), коды выхода и разбор
  ошибок `{error:{code,message}}`. §4.4.
- 2026-10-24 — **М4b: ingest сессий — встроенный шаблон пайплайна** («Память: консолидация сессии»,
  id `builtin:memory-consolidation`, ADR-101): спецификация в ядре (`engine/pipelines/builtin.ts`),
  сидирование шаблона инстанса при старте (идемпотентно), шаг `agent` — `read_session_reference` →
  `memory_write` (устойчивые утверждения, без дублей) с отчётом `{candidates, written}`; запуск —
  вручную или по расписанию в проекте. §4.3 и §12 обновлены; формат и инстанцирование —
  `docs/PIPELINES.md` §2.16. Остаток М4 — суммаризация формулировок, автошедулер «шедулер → прогон
  пайплайна», лидер-элекшен, портал «Задачи».
- 2026-10-23 — документ создан: состав плагина, предпосылки слоя, возможности, модель данных,
  жизненный цикл, портал, консолидация, безопасность, тесты, фазы.
- 2026-10-24 — синхронизация с ADR-090 (✅, Ф0–Ф7): Extension API v1 — **три точки**, `hooks`/`routes`/`settings`
  не экспонируются; пересмотрены предпосылки — осталось **три** (storage-грант, `facade.embed`,
  `facade.getSettings`), две оказались мнимыми (ingest закрывается пайплайном; портал — в ядре);
  добавлена находка §2.2 (inline-тул получает `ctx.extra` с internals ядра).
- 2026-10-24 — М5: граф сущностей без LLM — разбор `[[сущность]]`/`[[сущность|связь]]`, со-встречаемость,
  BFS-окрестность (depth 1–3), тул `memory_graph`, `GET /memory/graph`, список связей в UI.
- 2026-10-24 — М4a: консолидация без LLM — кластеризация активных фактов по косинусу, канон по детерминированному
  приоритету, `supersede` дублей, `dryRun`; тул `memory_consolidate`, портал и UI. Остаток М4 — ingest сессий
  через пайплайн (нужна модель) и прогоны по расписанию.
- 2026-10-24 — М2: индекс файлов/фактов с поколениями и фингерпринтом, гибридный поиск (keyword + vector + RRF),
  `memory_index`, мутации портала (`POST /memory/indexes`, `:id/rebuild`, `DELETE`) и операции в UI.
- 2026-10-24 — предпосылки закрыты ([ADR-107](./arch_decisions/adr-107-plugin-facade-services.md)):
  §2 переписан по факту (порты памяти, `facade.memory`/`embed`/`getSettings`, сужение `ToolContext`),
  §2.1 — что осталось до М1, §2.2 — граница транспорта (RAG — `inline`, Gbrain — `remote`),
  фазы М0/М0.5 отмечены готовыми, открытые вопросы сокращены до 9.
- 2026-10-24 — **портал памяти в ядре (М1, чтение)**: `createMemoryRoutes` (`server/routes/memory.ts`) —
  `/api/v2/memory/{status,facts,facts/:id,indexes}` (namespace подставляет сервер, поиск по подстроке
  в памяти, счётчики через порты); метрики `synth_memory_facts`/`synth_memory_indexes` (ADR-094).
  §2.1 и §12 обновлены по факту; спека — `docs/API_V2.md` §5.38, каталог метрик — `docs/OBSERVABILITY.md`.
