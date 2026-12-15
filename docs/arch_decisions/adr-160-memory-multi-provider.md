# ADR-160: Мультипровайдерная память — провайдеры, скоупы (агент/проект/инстанс), теги, настройки плагинов и секреты

> **Статус:** ⚠️ Частично (Ф1–Ф12 реализованы — код и документация в рабочем дереве на 2026-12-15; остаток — **Ф13: деплой и приёмка на test**; реализация начата 2026-12-14: Ф0 — ADR; далее по плану фаз: Ф1 — плагин `synth-memory`, Ф2 — реестр провайдеров, Ф3 — политика проекта, Ф4 — плагинные инструкции, Ф5 — настройки плагинов, Ф6 — скоупы факта, Ф7 — секреты, Ф8 — портал/аудит, Ф9 — UI, Ф10 — пайплайны, Ф11 — миграции, Ф12 — документация, Ф13 — деплой/приёмка)
> **Дата:** 2026-12-14
> **Источник:** PROP-148
> **Связано:** [ADR-090](./adr-090-extension-api.md) (слой плагинов: три точки, `provides`, trust/scan),
> [ADR-107](./adr-107-plugin-facade-services.md) (сервисы фасада: `facade.memory`/`embed`/`getSettings`),
> [ADR-122](./adr-122-memory-product.md) (продукт памяти), [ADR-096](./adr-096-storage-layer.md) (порты хранения),
> [ADR-029](./adr-029-granular-permissions.md) (права и режимы), [ADR-094](./adr-094-observability-metrics.md) (метрики),
> [ADR-118](./adr-118-message-stream-v2.md) (события шины), [ADR-092](./adr-092-instance-lifecycle-maintenance.md) (миграции),
> [ADR-023](./adr-023-configuration.md) (конфиг), [ADR-036](./adr-036-llm-gateway.md) (Gateway: обфускация),
> [ADR-146](./adr-146-tool-content-filtering.md) (фильтрация контента тулов),
> [ADR-151](./adr-151-vault-secrets-layer.md) / [ADR-153](./adr-153-secret-references.md) (vault и ссылки на секреты).
> Спецификации — [docs/MEMORY.md](../MEMORY.md), [docs/PLUGINS.md](../PLUGINS.md).

## Контекст

Память сегодня — **один** плагин (`synth-plugin-memory`), и это зашито не в хранилище, а в control plane.

**Что уже поддерживает множественность** (проверено по коду на 0.14.1):

| Механизм | Где | Следствие |
|---|---|---|
| namespace на плагин | `createScopedMemory(pluginName, ports)` (`engine/plugins/scoped-memory.ts`, вызов — `plugin-host.ts:640`) | каждый плагин пишет/читает только `plugin:<имя>`; чужое = «не найдено» |
| портал поверх портов | `server/routes/memory.ts` → `MemoryFactRepository`/`MemoryIndexRepository` | портал **провайдер-агностичен**: ему нужен namespace, а не API плагина |
| имена тулов | `plugin_<namespace>_<tool>` (`shared/src/types/plugin-tools.ts`) | коллизий между плагинами нет |
| `provides` в манифесте | `shared/src/types/pack.ts` (`tools`/`promptBlocks`/`llmFilters`/`pipelines`/`mcp`/`skills`/`agents`/`authority`, схема `passthrough()`) | место под `provides.memory` есть |
| контекст блока промпта | `PromptBlockContext` (`shared/src/types/prompt-blocks.ts`) | плагин видит `language`, `projectId`, `mode`, `query` |
| бюджет блока | `plugins.promptBlockMaxChars` (4000) | обрезка/статус уже есть |

**Что зашито на один плагин:**

| Место | Как зашито |
|---|---|
| `engine/plugins/memory-namespace.ts` | `MEMORY_PLUGIN_NAME`/`MEMORY_NAMESPACE` — константы |
| `engine/context/composer.ts` | provenance `plugin:<name>`, ключи блоков `plugin.<name>.facts/recall` |
| `engine/orchestrator/phases/process-setup.ts` | ключи блоков, самодельный `MEMORY_TOOL_NAME_PREFIX` (`replace(/-/g,'_')`), `withoutMemoryPluginTools` по `startsWith` |
| `engine/orchestrator/prompt.ts` | `memoryPromptAvailable` — «есть тул одного плагина» |
| `engine/pipelines/builtin.ts` | `builtin:memory-consolidation`, `builtin:memory-consolidate-facts`, `builtin:memory-reindex` + имена тулов из константы |
| `server/routes/memory.ts` | `const namespace = MEMORY_NAMESPACE` |
| `server/routes/sessions-summary.ts` | `GET /:id/memory` → `provider: {active}` |
| `metrics/collectors/memory.ts` | один namespace |
| `backend/app/mount-routes.ts` | `isPluginActive(MEMORY_PLUGIN_NAME)` |
| `shared/src/types/project.ts` | `project.memory = {enabled?: boolean}` |
| `prompts/system/MEMORY.{ru,en}.md` | инструкция агенту — текст **ядра**, не плагина |
| `ui/.../MemoryTab.tsx` | один провайдер, тумблер `enabled` |

**Что зашито на «общий» факт, настройки и секреты** (второй раунд):

| Место | Как зашито |
|---|---|
| `storage/ports/memory-fact-repository.ts` | `MemoryFactRecord`: `namespace`/`projectId`/`userId`/`kind`/`metadata`; **нет** `audience`/`scope`/`agentRole`/`tags` |
| `MemoryFactQuery` | `namespace`/`projectId`/`userId`/`status`/`kind`/`limit`/`offset`; **нет** фильтра по metadata/тегам/агенту |
| `plugin-memory/src/provider.ts` | `candidates` → `selectFacts` (confidence → updatedAt → id), `factsLimit` 6; agent-роль не учитывается |
| `plugin-memory/src/tools/write.ts` | `text`/`kind`/`projectId`/`confidence`/`ttlDays`; **нет** audience/scope/tags |
| `engine/plugins/settings.ts` | `facade.getSettings()` — **только чтение** `plugins.json`; writer'а/API/UI/события нет |
| `engine/tools/tool-execution.ts` | `narrowToolContext` режет `extra` → плагин не может обфусцировать/деобфусцировать |
| `engine/orchestrator/security.ts` | обфускация при записи в историю — **только user-сообщения**; tool-результаты хранятся сырыми |

## Проблема

1. Установить второй плагин памяти **можно**, но он невидим: портал, промпт, метрики и UI знают один namespace.
2. Нельзя выбрать провайдера **на проект**: политика — один булев флаг `enabled`.
3. Инструкция агенту живёт в ядре и перечисляет имена тулов **литералами** — из-за этого модель называет `memory_search` вместо `plugin_synth_plugin_memory_memory_search` и получает `tool.not_found` (живой дефект на test, 2026-12-14).
4. Пайплайны обслуживания памяти встроены в ядро, хотя специфичны для конкретного плагина.
5. Нет операций над данными провайдера: очистка и статистика.
6. UI не различает «память недоступна», «в проекте не подключена» и «подключена».
7. **Нет измерения «агент»**: факт знает `projectId`/`userId`, но не роль — специализированные агенты (DevOps, админ) не могут иметь свою память, не засоряя общую.
8. **Нет межпроектной видимости**: факт либо в одном проекте, либо «без проекта»; выбрать «виден в dev и ops, но не в addons» нельзя.
9. **Настройки плагинов только на чтение**: `facade.getSettings()` читает `plugins.json`, но writer'а, API, UI и событий нет — «отключаемая в настройках плагина» фича нереализуема пользователем.
10. **Секреты могут попасть в память**: `memory_write` не проверяет текст, а плагинный тул не может ни обфусцировать (сохранить плейсхолдер), ни деобфусцировать (подставить значение для внешнего I/O) — `narrowToolContext` режет `extra`.

## Решение (принято владельцем 2026-12-14)

| # | Вопрос | Решение |
|---|---|---|
| Q1 | Проект без явного провайдера | инстансный дефолт `plugins.memory.defaultProvider`; пусто → ни одного |
| Q2 | Сессия без проекта | **пересмотрено 2026-12-14**: память есть, но только `instance`-скоуп (факты без проекта); проектных фактов нет |
| Q3 | Провайдеров на проект | **1** |
| Q4 | Инструкция агенту | блок плагина `plugin.<name>.guide` (tier `context`, order 25) |
| Q5 | Trust провайдера | любой + **явный approve** для `community` |
| Q6 | Пайплайны памяти | **только плагинные** (`provides.pipelines`); встроенные `builtin:memory-*` убрать |
| Q7 | `project.memory.enabled` | удалить сразу с миграцией |
| Q8 | Права на очистку | владелец проекта + `ADMIN` (EDITOR — 403); инстансные данные — `ADMIN` |
| Q9 | Аудит очистки | новый scope `memory` |
| Q10 | Снятие подключённого плагина | игнор + предупреждение в UI |

**Индивидуальная память, скоупы, теги, настройки, секреты** (второй раунд, 2026-12-14):

| # | Вопрос | Решение |
|---|---|---|
| S1 | Где поддержка audience/scope | **в ядре** (поля порта), не в плагине; «фича плагина» = политика (вкл/выкл, дефолты, лимиты) |
| S2 | Дефолт при записи агентом | **`self`** (только пишущий агент): общие знания живут в `AGENTS.md`, проектных скиллах и инвариантах |
| S3 | Может ли агент писать для другой роли | **нет**, только для себя |
| S4 | Разделять блок фактов на секции | **нет**: один блок, маркер `[agent]` в строке, сортировка по специфичности, кэп `agentFactsLimit` |
| S5 | Теги | закладываем сразу: **отдельная ось** (retrieval), не видимость и не приоритет |
| S6 | Настройки плагинов | делать **writer + API + UI + событие** (сейчас только чтение) |
| S7 | Куда писать | **в ADR-160** (расширение PROP-148; не отдельный PROP) |
| S8 | Кто пишет `instance`-факт | **настройка плагина**, по умолчанию **все агенты** |
| S9 | `projects[]` (межпроектная видимость) | список id в туле, мультиселект в UI, фильтр в портале |
| S10 | `agent`-факт: проект или инстанс | **инстанс** (знание агента во всех проектах) |
| S11 | Кэп agent-фактов в блоке | **да + настройка** (`agentFactsLimit`, дефолт 3 при `factsLimit` 6) |
| S12 | Теги в recall | **фильтр + boost** (совпал тег с темой хода → выше) |
| S13 | `facade.secrets` | **сейчас**, в составе ADR-160 (без него память нельзя безопасно писать) |

**Производные решения** (следствия, подтверждены владельцем):

- `project.memory = { provider?: string }` — одно имя; лимит Q3 структурный, расширение до списка — аддитивно позже;
- `plugins.memory.defaultProvider?: string` — одно имя (не список);
- `promptMeta.memory` остаётся `{facts, recall}` + поле `provider`;
- `GET /:id/memory` → `provider: {name, active, readiness, missing?}` + `projectMemory: {provider: string|null}`;
- портал: `?provider=` опционален, дефолт — провайдер проекта; нет провайдера → пустое состояние, не 409;
- Q2 (пересмотр): сессии без проекта видят **только** `instance`-факты; проектная память им недоступна — запись в `UPGRADE.md`;
- Q6: встроенные шаблоны удаляются из ядра, плагин объявляет свои; уже засидированные удаляются миграцией;
- Q5: активация плагина с `provides.memory` и trust `community` → `plugin.approval_required` (существующий approval-store, TTL 24 ч);
- Q10: `GET /memory/providers` отдаёт `missing: true` для имён, которых нет на инстансе; `project.memory.provider` не чистится автоматически;
- переименование плагина: id `synth-memory`, тулы `plugin_synth_memory_*`, namespace данных `plugin:synth-memory` (правило имён — [docs/PLUGINS.md](../PLUGINS.md) §2.3.1).

## Модель

### Манифест: `provides.memory`

```json
{
  "provides": {
    "memory": {
      "title": "Память Synth",
      "description": "Факты с provenance, гибридный recall, индексы корпуса",
      "capabilities": ["search", "write", "forget", "index", "consolidate", "graph"]
    }
  }
}
```

Правила (валидируются хостом, по образцу `provides.tools`/`provides.promptBlocks`):

- `provides.memory` = `{ title, description, capabilities? }`; `capabilities` — **необязательная** декларация для UI (что провайдер умеет), не разрешение;
- объявил `provides.memory` → обязан зарегистрировать хотя бы один тул с capability `memory` (иначе `plugin.provides_mismatch`);
- провайдером памяти может быть только `inline`-плагин (нужны `facade.memory`/`facade.embed`);
- trust `community` → активация требует approve (Q5).

### Реестр провайдеров

Новый `engine/memory/providers.ts` — `MemoryProviderRegistry`: активные плагины с `provides.memory`, метаданные, `resolveForProject(project)`. Заменяет `MEMORY_PLUGIN_NAME`/`MEMORY_NAMESPACE` во всех точках из таблицы «что зашито».

### Политика проекта

```text
project.memory.provider задан      → он
проект есть, provider не задан     → plugins.memory.defaultProvider (пусто → ничего)
сессии без проекта                 → plugins.memory.defaultProvider; видимость фактов
                                     ограничена `instance`-скоупом (Q2, пересмотр)
имя не установлено на инстансе     → ничего + missing:true в UI
```

Фильтрация применяется в двух местах: блоки промпта (по provenance `plugin:<name>`) и тулы (`withoutMemoryPluginTools` → точный набор имён из реестра; заодно чинится `startsWith`-баг, который поймал бы чужой плагин `memory-extra`).

### Скоупы факта: audience × scope × tags

Три **ортогональные** оси (S1–S5, S8–S12). Смешивать их нельзя: «кому», «где» и «о чём» — разные вопросы.

| Ось | Значения | Отвечает на вопрос |
|---|---|---|
| `audience` | `agent` \| `shared` | кому: только пишущему агенту или всем |
| `scope` | `project` \| `projects[]` \| `instance` | где видно: один проект / несколько / весь инстанс |
| `tags` | свободные метки | о чём (retrieval), **не** видимость и **не** приоритет |

Примеры (сценарий владельца: dev / ops / addons в одном рабочем каталоге):

| Факт | audience | scope |
|---|---|---|
| «DevOps: деплой test только через Fleet, не kubectl» | `agent` (devops) | `instance` — знание агента во всех проектах |
| «Стенд test собирается `build-and-publish.sh`, чарт пинится маркером» | `shared` | `projects: [dev, ops]` — в addons не нужен |
| «Клиент X: не трогать его репозиторий» | `shared` | `project` (клиентский проект) |
| «Команда: пароли только в vault» | `shared` | `instance` |

Правила:

- **дефолт записи агентом — `audience: 'agent'`** (S2): общие знания живут в `AGENTS.md`, проектных скиллах и инвариантах; `shared` — только явным параметром;
- агент пишет **только для себя** (S3): `agentRole` всегда = роль пишущего, подменить нельзя;
- `scope` по умолчанию: сессия в проекте → `project`; сессия без проекта → `instance`;
- `instance`-факт может писать любой агент (S8) — настройка плагина `allowInstanceWrite` (дефолт: все агенты);
- `agent`-факт всегда `instance`-скоуп (S10) — знание агента переезжает между проектами;
- видимость: агент видит `shared` в своём скоупе **+ свои** `agent`; чужие `agent`-факты не видит (изоляция);
- **приоритет — специфичность, не теги** (S4): `agent → project → projects[] → instance`, внутри — `confidence ↓ → updatedAt ↓ → id ↑`; в строке блока маркер `[agent]`; кэп `agentFactsLimit` (S11, дефолт 3 при `factsLimit` 6), чтобы общие факты не голодали;
- **теги** (S5, S12): только ASCII — `^[a-z0-9][a-z0-9._-]*$`, ≤ 32 символов, ≤ 8 тегов на факт, нормализация (lowercase/trim); фильтр в `memory_search` + boost в recall (совпал тег с темой хода → выше); на видимость и приоритет не влияют;
- `validFrom` у факта **не вводим** — остаются `createdAt`/`updatedAt`/`validUntil`.

Хранение и запросы:

- `MemoryFactRecord`: `audience`, `scope`, `projectIds?`, `agentRole?`, `tags?`;
- `MemoryFactQuery`: те же фильтры (`projectIds`/`tags` — «содержит»);
- PG: `agent_role text`, `project_ids jsonb` + GIN, `tags jsonb` + GIN, `audience`/`scope` — btree;
- **консолидация — внутри (audience, scope)**: иначе `memory_consolidate` сольёт agent-факт с общим;
- **индекс `facts` — только видимые факты**: иначе recall утечёт чужой agent-факт.

### Инструкция агенту

- плагин регистрирует блок `plugin.<name>.guide` (tier `context`, order 25) через существующую точку `promptBlocks`; текст — в бандле плагина, локализация по `ctx.language`;
- хост подставляет `{{tool:<local>}}` → **полное** имя (плагин не знает свой namespace); неразрешённый плейсхолдер → блок не добавляется + warn;
- `packages/core/prompts/system/MEMORY.{ru,en}.md` и `getMemoryInstructions` удаляются;
- переопределение инструкции на инстансе **не делаем** (решение владельца): текст жёстко связан с именами тулов и семантикой плагина.

### Пайплайны

- `builtin:memory-consolidation`, `builtin:memory-consolidate-facts`, `builtin:memory-reindex` удаляются из `engine/pipelines/builtin.ts` (ids, спеки, сидирование) вместе с константами `MEMORY_*_TOOL_NAME`;
- плагин объявляет свои через `provides.pipelines`; id плагинных пайплайнов — `plugin:<name>:<id>`;
- миграция удаляет уже засидированные определения/версии (иначе останутся битые — они ссылаются на старые имена тулов).

### Настройки плагинов

Сейчас: `facade.getSettings()` читает `plugins[<name>].settings` из `{dataDir}/plugin/plugins.json`; **writer'а нет** — `engine/plugins/settings.ts` прямо фиксирует: «Writer'а per-plugin настроек сегодня нет (нет и API изменения)». API, UI и события изменения тоже нет. То есть «фича отключается в настройках плагина» сегодня нереализуемо пользователем (только ручная правка файла).

Реализация (S6):

| Что | Как |
|---|---|
| writer | `PUT /api/v2/plugins/:name/settings` (ADMIN), атомарная запись tmp→rename (ADR-005), аудит |
| схема | манифест `provides.settings` — упрощённая JSON-Schema-совместимая схема: объект с `properties` (типы `string\|number\|integer\|boolean\|object`, `title`, `description`, `default`, `enum`, `minimum`, `maximum`, вложенные объекты); валидация значения на записи по этой схеме; нет схемы — принимаем произвольный объект (как сейчас) |
| событие | `pluginsupdated` с `action: 'settings'` в инстансный канал (инвариант 27; существующий тип события не плодим) + инвалидация в UI |
| UI | секция настроек плагина в админ-разделе «Плагины», поля из схемы |

Настройки памяти (пример): `agentMemory: {enabled, defaultAudience, agentFactsLimit, allowInstanceWrite}`, `factsLimit`, `recallLimit`, `minScore`, `tags: {enabled, max}`.

### Секреты в памяти

**Что уже работает:**

| Механизм | Покрытие |
|---|---|
| `input-guard` обфусцирует **все** сообщения (включая tool-результаты), system prompt и `tools` перед отправкой в LLM | ✅ |
| `applyToolContentFilter` (ADR-146) на **всех** результатах тулов, включая плагинные (`finalizeToolResult`) | ✅ |
| `obfuscateUserMessageForHistory` — user-сообщения обфусцируются при записи в историю | ✅ |
| `secret-files.ts` — плагин не читает секретные файлы | ✅ |
| `SECRET_UNRESOLVED` — неразрешённый плейсхолдер → тул не исполняется | ✅ |

**Дыры:**

| # | Дыра | Риск |
|---|---|---|
| 1 | tool-результаты пишутся в историю **сырыми** (обфускация только на отправке) | секрет из вывода тула лежит в `messages` открытым текстом |
| 2 | плагинный тул **не может** ни обфусцировать, ни деобфусцировать: `narrowToolContext` режет `extra` (нет `sessionManager`/`secretValues`), а деобфускация — opt-in в каждом встроенном туле | (а) не может безопасно сохранить текст; (б) не может подставить секрет для внешнего I/O — плейсхолдер уйдёт литералом |
| 3 | `memory_write` **не проверяет** секреты | токен попадает в факт → БД, портал, экспорт (в LLM уйдёт обфусцированным, в UI — открытым) |

**Меры (S13):**

1. **`facade.secrets`** (inline): `obfuscate(text)` / `deobfuscate(text)` поверх карты сессии + vault-резолвера, с аудитом, fail-closed — закрывает и (2а), и (2б);
2. **память: обфускация на записи** — `memory_write` обфусцирует `text` перед сохранением (в БД лежат плейсхолдеры, не значения);
3. **отказ `MEMORY_SECRET_REJECTED`** при паттерн-детекте без известного значения (модель учится не сохранять секреты);
4. **belt-and-braces в ядре**: `scoped-memory.save` прогоняет детектор секретов (паттерны) → замена/отказ (настраиваемо);
5. **`synth doctor`**: скан существующих фактов на секреты;
6. **тест-перепись**: результат плагинного тула проходит tool-content фильтр; `memory_write` с секретом → отказ; плагин не получает сырых секретов.

### Портал, права, аудит

| Операция | Роут | Права |
|---|---|---|
| список провайдеров | `GET /memory/providers` | чтение (как сейчас) |
| статистика провайдера | `GET /memory/providers/:name/stats?projectId=` | чтение; без выбранного проекта — инстансные агрегаты |
| очистка данных | `DELETE /memory/providers/:name/data?projectId=` | владелец проекта / `ADMIN`; `?scope=instance` — `ADMIN` |
| данные портала | существующие `/memory/{status,facts,indexes,graph,consolidate}` + `?provider=` | без изменений |
| фильтры фактов | `?audience=&scope=&tags=&agentRole=` в `GET /memory/facts` | чтение |
| правка видимости факта | `PATCH /memory/facts/:id` (`audience`/`scope`/`projectIds`/`tags`) | владелец проекта / `ADMIN` |

`agent`-факты в портале видны любому, у кого есть право чтения данных проекта (отдельного ограничения нет).

Аудит: scope `memory` (`SECURITY_AUDIT_SCOPES`, `shared/src/types/egress.ts`), действия `clear` (проект) / `purge` (инстанс); в записи — провайдер, проект/инстанс, сколько удалено. Значения и тексты фактов в аудит не попадают (инвариант 13).

### Метрики и события

- `synth_memory_*` получают лейблы `provider` (число провайдеров) и `audience` (`agent`/`shared`) — кардинальность мала и ограничена;
- `memory.updated` получает `provider` в payload (иначе UI не знает, что перечитывать); `audience`/`scope` в payload **не** уходят — это данные факта, а не адрес перечитывания. Событие входит в `USER_FACING_INSTANCE_EVENTS` (`packages/backend/src/events/instance-events.ts`) — доставляется **обычному `USER`** (payload без текстов фактов — инвариант 13), иначе правая панель «Память» у него не обновляется живьём.

### UI

| Состояние | Что показываем |
|---|---|
| на инстансе нет активных провайдеров | «память недоступна: плагин не установлен» + ссылка в настройки |
| провайдеры есть, в проекте не подключены | уведомление «память в проекте отключена» + селектор + «Подключить» |
| подключён | секции провайдера: готовность, факты/recall последнего хода, индексы, статистика (действий провайдера во вкладке нет) |
| имя в проекте не установлено | предупреждение `missing` + предложение выбрать другого |

Дополнительно:

- действия провайдера («Отключить» в проекте, «Очистить данные» проекта, «Очистить данные инстанса») — только в админ-разделе «Настройки → Память» (секция «Действия с провайдером»: селектор проекта, inline-подтверждение, показ результата/ошибки; `MemorySettings.tsx` + `settings/MemoryProviderActions.tsx`); во вкладке правой панели их нет — там остаётся подключение провайдера к проекту (селектор + «Подключить»);
- в списке фактов — фильтры чипами сверху (в стиле «Процессы»/«Автоматизация»): переключатель области «Проектные | Инстансные» (`projectId` + `scope: ['project','projects']` либо `scope: 'instance'`), чип «В промпте» (по умолчанию включён — `ids` по `lastContext.facts.factIds` последнего хода), статус-чипы (`active`/`candidate`/`superseded`/`retracted`, повторный клик — все), чипы аудитории (`agent`/`shared`), теги и роль агента;
- карточки фактов и индексов — компактные на китовом `PanelCard` (`components/ui/PanelCard.tsx`: бейджи `PANEL_BADGE`/тона `PANEL_TONE_CLASS`): основное — текст/имя + бейдж, детали (область/аудитория/теги/роль/id/даты) — в сворачиваемых «Подробностях», действия иконочные («Видимость» — форма правки, «Пересобрать» — у индексов); список — «показано X из Y» и «Показать ещё»; секция «Статус» провайдера — в самом низу вкладки; live-обновление — `MemoryTab` подписан на `useMemoryStore.revision` (`memory.updated`); правка видимости — владелец проекта/`ADMIN` (права проверяет сервер);
- факты в промпте: блок `facts` возвращает `meta.factIds` (id фактов, попавших в блок) → `PromptBlockContent.meta` → `PromptBlock.meta` → `promptMeta.memory.facts.factIds` (по нему работает фильтр «В промпте»);
- настройки провайдера — секция в админ-разделе «Плагины» (поля из `provides.settings`), включая `agentMemory.enabled` (фича индивидуальной памяти отключаема);
- плагинные тулы показываются в правой панели «Статистика» (`toolsDetail` = `listBuiltin()` + `listPlugin()`, source `plugin`) — сейчас там только встроенные.

## Non-goals

- **Миграция данных между провайдерами — невозможна встроенными средствами.** Это следствие изоляции: `facade.memory` не даёт доступа к чужому namespace, значит ядро физически не может перенести факты/индексы из одного провайдера в другой, не ломая границу. Перенос — только внешними средствами самого плагина (экспорт/импорт), вне ядра. Смена провайдера в проекте = «память проекта для нового пуста»; данные старого остаются и доступны, если вернуть его.
- Несколько провайдеров в одном проекте (Q3=1) — расширение до списка аддитивно позже.
- **Теги не управляют видимостью и не дают приоритет** (S5): видимость — структурные `audience`/`scope`, приоритет — специфичность. Тег, случайно совпавший с чужим, не должен делать факт видимым.
- **Чужие `agent`-факты агенту не видны** (S3): агент читает только свои; в портале `agent`-факты видны любому, у кого есть право чтения данных проекта.
- Retention/GC памяти — отдельная тема.
- Переопределение инструкции памяти на инстансе — не делаем.
- Агрегированный `memory_search` в ядре — не делаем (тул принадлежит плагину).
- Авто-обнаружение «туннелей» между проектами (как `tunnels` в MemPalace) — не в первой волне: межпроектность задаётся явно (`projects[]`).

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Несколько провайдеров на проект | бюджет промпта (2 блока × 4000 символов на провайдера), N× recall-эмбеддингов на ход, дубли фактов между провайдерами не дедуплицируются |
| Встроенные пайплайны памяти | специфичны для плагина (имена тулов, семантика консолидации); ядро не должно знать про конкретный провайдер |
| Оставить `MEMORY.{ru,en}.md` в ядре | инструкция обязана знать имена тулов конкретного плагина — иначе расхождение (текущий дефект) |
| Implicit detection провайдера (по capability `memory`) | любой плагин с таким тулом стал бы провайдером; нужна явная декларация |
| Контракт `MemoryProvider` в `shared` | не нужен: портал работает через порты, а не через API плагина |
| `project.memory.providers: string[]` | при Q3=1 список — лишняя валидация; одно поле проще и структурно держит лимит |
| **Теги как видимость** (`agent:devops`, `project:dev`) | опечатка = факт молча исчезает; тег = утечка (случайно виден всем); нет валидации и индекса; смешение осей «кому» и «о чём» |
| **Namespace на агента** (`plugin:<name>:agent:<role>`) | невозможно: namespace навязывает хост, это граница изоляции провайдеров (ADR-107) |
| **Две секции блока** (agent / project) | бюджет решается сортировкой по специфичности + кэпом `agentFactsLimit`; две секции — лишняя структура и второй заголовок |
| **Приоритет по тегам** | приоритет — это порядок, а не метка; специфичность (`agent → project → projects → instance`) выражает его точно и детерминированно |
| **`audience`/`scope` в `metadata` плагина** | фильтрация в памяти вместо БД, нет валидации; портал/права/метрики всё равно требуют ядровой поддержки |

## Последствия

- **Файлы:** `engine/memory/providers.ts` (новый), `engine/plugins/memory-namespace.ts` (удаление/замена), `composer.ts`, `process-setup.ts`, `prompt.ts`, `sessions-summary.ts`, `routes/memory.ts`, `routes/projects.ts`, `routes/plugins.ts` (настройки), `engine/plugins/settings.ts` (+writer), `metrics/collectors/memory.ts`, `backend/app/mount-routes.ts`, `storage/storage-context.ts`, `storage/ports/memory-fact-repository.ts` (+`audience`/`scope`/`projectIds`/`agentRole`/`tags`), `storage/{file-memory-fact-store,memory/facts}.ts`, `pipelines/builtin.ts`, `engine/plugins/scoped-memory.ts` (детектор секретов), `engine/tools/obfuscation.ts` / `facade.secrets`, `shared/src/types/{project,pack,egress,tools,plugin-runtime}.ts`, `shared/src/schemas/index.ts`, `shared/src/config/types.ts`, `plugin-memory/*`, `ui/.../{MemoryTab,StatsTab,PluginsSettings}.tsx`.
- **Миграции:** PG `059-memory-namespace-rename`, `060-project-memory-provider`, `061-drop-builtin-memory-pipelines`, `062-memory-scopes` (`audience`/`scope`/`project_ids`/`agent_role`/`tags` + индексы + бэкфилл: существующие факты → `shared` + `project`/`instance` по `projectId`), `063-memory-secret-scan` (отчёт, не удаление) + замена старых имён тулов в `pipeline_specs`/`permission.rules`/`tools.disabled`; файловый backend — шаги в `MIGRATIONS` (`storage/instance-meta.ts`).
- **Совместимость:** `project.memory.enabled` удаляется (старые клиенты получат 400 на это поле); сессии без проекта видят только `instance`-факты; имена тулов меняются (`memory_*` → `plugin_synth_memory_*`); `memory_write` по умолчанию пишет `audience: 'agent'` (раньше все факты были «общими» — бэкфилл сохраняет прежнее поведение для существующих). Всё — в `docs/UPGRADE.md`.
- **Наблюдаемость:** новый лейбл `provider` в `synth_memory_*`; новый scope аудита `memory`; метрики `synth_memory_facts{provider,status,audience}`.

## Статус в коде

Реализовано (Ф1–Ф12, рабочее дерево на 2026-12-15); остаток — Ф13 (деплой и приёмка на test).

| Что | Где |
|---|---|
| Плагин-провайдер `synth-memory`: манифест (`provides.memory`/`settings`/`pipelines`/`promptBlocks`), 6 тулов, 3 блока (`guide`/`facts`/`recall`) | `packages/plugin-memory/synth.pack`, `packages/plugin-memory/src/{index,provider,settings,tags}.ts`, `src/blocks/{guide-block,facts-block,recall-block}.ts`, `src/tools/{search,write,forget,index-tool,consolidate,graph}.ts` |
| Реестр провайдеров + политика проекта (`project.memory.provider` → `plugins.memory.defaultProvider`) | `packages/core/src/engine/memory/{providers,policy}.ts` |
| Фильтрация блоков/тулов по выбранному провайдеру | `packages/core/src/engine/context/composer.ts`, `packages/core/src/engine/orchestrator/phases/process-setup.ts`, `packages/core/src/engine/orchestrator/prompt.ts` |
| Подстановка `{{tool:…}}` + удаление ядрового `MEMORY.md` | `packages/core/src/engine/context/plugin-tool-placeholders.ts` (файлы `packages/core/prompts/system/MEMORY.{ru,en}.md` и `engine/context/memory-availability.ts` удалены) |
| Валидация `provides.memory`/`settings`/`pipelines`, approve для `community`, inline-only, тул с capability `memory` | `packages/core/src/engine/plugins/plugin-host.ts`, `packages/shared/src/types/{pack,settings-schema}.ts` |
| Настройки плагина: чтение + запись + API + событие + аудит | `packages/core/src/engine/plugins/settings.ts`, `packages/core/src/server/routes/plugins.ts`, `packages/ui/src/components/settings/PluginSettingsSection.tsx` |
| Секреты: `facade.secrets`, обфускация на записи, `MEMORY_SECRET_REJECTED`, политика `scoped-memory` | `packages/core/src/engine/plugins/secrets-service.ts`, `packages/core/src/engine/plugins/scoped-memory.ts`, `packages/core/src/maintenance/doctor.ts` (`memory-secrets`) |
| Скоупы факта (`audience`/`scope`/`projectIds`/`agentRole`/`tags`), видимость, сортировка, `agentFactsLimit` | `packages/core/src/storage/ports/memory-fact-repository.ts`, `packages/plugin-memory/src/{provider,tags}.ts`, `packages/plugin-memory/src/engine/*` |
| Портал: провайдеры/статистика/очистка, фильтры фактов, `PATCH /facts/:id`, аудит `memory` | `packages/core/src/server/routes/memory.ts`, `packages/core/src/server/routes/sessions-summary.ts` (`GET /:id/memory`) |
| Видимость в проекте (`projectId` у `/memory/facts` = видимые: `project` + `scope:'projects'` с проектом + `instance`; то же у `/providers/:name/stats` и `facts.active` у `/sessions/:id/memory`); `scope` списком, `ids`, `total` под фильтрами | `packages/core/src/memory/fact-visibility.ts` (`factVisibleInProject`/`factScopeOf`/`factAudienceOf`), `routes/memory.ts`, `routes/sessions-summary.ts` |
| Факты в промпте: `meta.factIds` блока → `PromptBlockContent.meta` → `PromptBlock.meta` → `promptMeta.memory.facts.factIds` | `packages/shared/src/types/{prompt-blocks,prompt}.ts`, `packages/plugin-memory/src/blocks/facts-block.ts`, `packages/core/src/engine/context/prompt-blocks.ts`, `packages/core/src/engine/orchestrator/phases/process-setup.ts` (`collectMemoryPromptContext`) |
| Метрики (`provider`/`audience`), события (`memory.updated` с `provider`, доставка `USER` через `USER_FACING_INSTANCE_EVENTS`) | `packages/core/src/metrics/collectors/memory.ts`, `packages/core/src/events/memory-events.ts`, `packages/shared/src/types/{bus-events,egress}.ts`, `packages/backend/src/events/instance-events.ts` |
| CLI `synth memory providers|stats|clear` | `packages/core/src/cli/memory-commands.ts` |
| Пайплайны плагина (`plugin:synth-memory:*`), синхронизация шаблонов | `packages/core/src/engine/pipelines/plugin-pipelines.ts`; `engine/pipelines/builtin.ts` удалён |
| Миграции: PG `059`–`063`, файловые шаги (схема данных v8) | `packages/storage-postgres/src/migrations/059..063-*.ts`, `packages/core/src/storage/memory-migrations.ts`, `packages/core/src/storage/instance-meta.ts` |
| UI: вкладка «Память» (состояния провайдера, скоупы/теги; фильтры-чипы, «В промпте», карточки на `PanelCard`, «Статус» внизу, live по `useMemoryStore.revision`) + секция действий провайдера в админ-настройках «Память» | `packages/ui/src/components/panels/MemoryTab.tsx`, `packages/ui/src/components/panels/memory/*`, `packages/ui/src/components/ui/PanelCard.tsx`, `packages/ui/src/components/settings/{MemorySettings,MemoryProviderActions}.tsx`, `packages/ui/src/lib/api/{memory,plugins}.ts` |
| Спецификации | [docs/MEMORY.md](../MEMORY.md), [docs/PLUGINS.md](../PLUGINS.md) (+EN), [docs/PIPELINES.md](../PIPELINES.md) §2.16, [docs/API_V2.md](../API_V2.md) §5.38, [docs/UPGRADE.md](../UPGRADE.md) |

## План фаз

| Фаза | Что | Критерий | Статус |
|---|---|---|---|
| Ф0 | ADR по этому PROP + правило имён в `docs/PLUGINS.md` | `pnpm adr:check` | сделано (2026-12-14) |
| Ф1 | плагин `synth-memory`: переименование, `provides.memory`, `provides.pipelines`, `provides.settings`, блок `guide` | тесты плагина, `pnpm plugins:check` | сделано |
| Ф2 | реестр провайдеров вместо константы; валидация `provides.memory`; approve для community | тесты core | сделано |
| Ф3 | `project.memory.provider` + `plugins.memory.defaultProvider` + фильтрация блоков/тулов | тесты: проект с провайдером / без / с несуществующим / сессия без проекта | сделано |
| Ф4 | плагинные инструкции + подстановка `{{tool:…}}` + удаление core `MEMORY.md` | в промпте нет литералов `plugin_…` | сделано |
| Ф5 | **настройки плагинов**: writer + `PUT /plugins/:name/settings` + `provides.settings` + событие + UI | тесты: запись/валидация/права/событие | сделано |
| Ф6 | **скоупы факта**: `audience`/`scope`/`projectIds`/`agentRole`/`tags` в порту и запросах; фильтры в блоке/recall/search; сортировка специфичности + `agentFactsLimit`; консолидация и индекс `facts` внутри скоупа | тесты: agent/shared × project/projects/instance; чужие agent-факты не видны | сделано |
| Ф7 | **секреты**: `facade.secrets`, обфускация на записи, `MEMORY_SECRET_REJECTED`, детектор в `scoped-memory`, doctor-скан | тесты: секрет в `memory_write` → отказ; результат плагинного тула фильтруется | сделано |
| Ф8 | портал (`providers`/`stats`/`clear`, фильтры `audience`/`scope`/`tags`, `PATCH /facts/:id`), метрики с `provider`, событие, аудит `memory`, CLI, doctor-чек «в проекте выбран провайдер, но память пуста» (`warn`) | тесты роутов и прав | сделано |
| Ф9 | UI вкладки «Память» (три состояния, скоупы, теги) + плагинные тулы в «Статистике» | тесты UI | сделано |
| Ф10 | удаление встроенных пайплайнов + миграция | в списке нет `builtin:memory-*` | сделано |
| Ф11 | миграции данных (namespace, `enabled`→`provider`, скоупы, ссылки на тулы) | `synth migrate --dry-run` + прогон на копии | сделано |
| Ф12 | документация (`MEMORY.md`, `PLUGINS.md` RU/EN, `PIPELINES.md`, `API_V2.md`, `UPGRADE.md`, CHANGELOG) | гейты | сделано (2026-12-15) |
| Ф13 | деплой и приёмка на test | `plugin_audit` ok, тулы и блок `guide` в промпте, факты в портале | в плане |

## Риски

| Риск | Митигация |
|---|---|
| Миграция namespace не выполнена → факты «исчезли» | PG-миграция + файловый шаг + `doctor` warn + `UPGRADE.md` |
| Q2 ломает привычку «память в сессии без проекта» | запись в `UPGRADE.md`, явное сообщение в UI |
| Удаление встроенных пайплайнов ломает расписания | миграция удаляет определения; `doctor` warn по расписаниям на них |
| Community-провайдер в system prompt | approve обязателен + скан + правило «память — данные, не инструкции» |
| Висячий `provider` в проекте | `missing: true` + предупреждение в UI, не 400 |
| Объём работ (14 фаз) | резать: Ф1–Ф3 (ядро) → Ф4–Ф6 (UX) → Ф7–Ф10 |

## Открытые вопросы

1. Точный состав `provides.memory` — обязателен ли `capabilities`, нужен ли `defaultEnabled` (сейчас дефолт задаёт инстанс, Q1).
2. Формат id плагинных пайплайнов (`plugin:<name>:<id>`?) — согласовать с установщиком пакетов.
3. Нужен ли `doctor`-чек «в проекте выбран провайдер, но память проекта пуста» (подсказка «подключите/проиндексируйте»).
4. Что показывать в «Статистике» провайдера, когда проект не выбран (инстансные агрегаты или пусто).
5. Формат `provides.settings` — JSON Schema целиком или упрощённый набор полей (`type`/`enum`/`default`/`title`), чтобы UI-форма генерировалась без полноценного JSON-Schema-рендерера.
6. Видимость `agent`-фактов в портале: их видит любой читатель проекта или только владелец проекта/`ADMIN` (факт адресован агенту, но лежит в проектных данных).
7. Нужен ли `validFrom` у факта (сейчас есть только `createdAt`/`updatedAt`/`validUntil`) — для временных утверждений и графа.
8. Нормализация тегов: разрешать ли кириллицу (сейчас предложен `[a-z0-9._-]`) — влияет на UX ввода.

## Решения по открытым вопросам (приняты при старте реализации 2026-12-14)

1. `provides.memory` = `{ title, description, capabilities? }`; `capabilities` — необязательная декларация для UI.
2. id плагинных пайплайнов — `plugin:<name>:<id>`.
3. doctor-чек «в проекте выбран провайдер, но память пуста» — добавить в Ф8 как предупреждение (`warn`).
4. «Статистика» провайдера без выбранного проекта — инстансные агрегаты.
5. `provides.settings` — упрощённая JSON-Schema-совместимая схема: объект с `properties` (типы `string|number|integer|boolean|object`, `title`, `description`, `default`, `enum`, `minimum`, `maximum`, вложенные объекты); валидация значения на записи по этой схеме.
6. `agent`-факты в портале — видны любому, у кого есть право чтения данных проекта (отдельного ограничения нет).
7. `validFrom` у факта — не вводим (остаются `createdAt`/`updatedAt`/`validUntil`).
8. Теги — только ASCII: `^[a-z0-9][a-z0-9._-]*$`, ≤ 32 символов, ≤ 8 тегов на факт, нормализация lowercase/trim.

## История

- 2026-12-15 — **Актуализация (UI/портал/промпт):** карточки правой панели на `PanelCard`; фильтры «Проектные/Инстансные», «В промпте» (`lastContext.facts.factIds`), статус/аудитория; `projectId` у `GET /memory/facts` — видимые в проекте (общий `fact-visibility.ts`, то же для `facts.active` у `/sessions/:id/memory`), `scope` списком, `ids`; `promptMeta.memory.facts.factIds`; `memory.updated` доставляется обычному `USER`; live по `useMemoryStore.revision`.
- 2026-12-15 — **Ф12 (документация):** статус уточнён (Ф1–Ф12 сделаны, остаток — Ф13 деплой/приёмка), добавлен раздел «Статус в коде», в плане фаз отмечены Ф1–Ф12; переписаны `docs/MEMORY.md`, `docs/PLUGINS.md` (RU/EN), `docs/PIPELINES.md` §2.16, `docs/API_V2.md` (RU/EN) §5.38, добавлены записи в `docs/UPGRADE.md` (0.15.0) и CHANGELOG (RU/EN).
- 2026-12-14 — решения по открытым вопросам приняты при старте реализации (Ф1–Ф11: реестр провайдеров, политика проекта, `provides.settings`/`pipelines`, `facade.secrets`, скоупы факта, портал, метрики, CLI, миграции PG `059`–`063` и файловая схема v8).
- 2026-12-14 — PROP-148 принят как ADR-160 (источник PROP-148 удалён).
