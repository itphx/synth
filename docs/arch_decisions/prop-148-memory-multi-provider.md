# PROP-148: Мультипровайдерная память — реестр провайдеров, политика проекта, плагинные инструкции и пайплайны

> **Статус:** 🧩 Предложение
> **Решение до:** 2027-02-28
> **Связано:** [ADR-090](./adr-090-extension-api.md) (слой плагинов: три точки, `provides`, trust/scan),
> [ADR-107](./adr-107-plugin-facade-services.md) (сервисы фасада: `facade.memory`/`embed`/`getSettings`),
> [ADR-122](./adr-122-memory-product.md) (продукт памяти), [ADR-096](./adr-096-storage-layer.md) (порты хранения),
> [ADR-029](./adr-029-granular-permissions.md) (права и режимы), [ADR-094](./adr-094-observability-metrics.md) (метрики),
> [ADR-118](./adr-118-message-stream-v2.md) (события шины), [ADR-092](./adr-092-instance-lifecycle-maintenance.md) (миграции),
> [ADR-023](./adr-023-configuration.md) (конфиг). Спецификации — [docs/MEMORY.md](../MEMORY.md), [docs/PLUGINS.md](../PLUGINS.md).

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

## Проблема

1. Установить второй плагин памяти **можно**, но он невидим: портал, промпт, метрики и UI знают один namespace.
2. Нельзя выбрать провайдера **на проект**: политика — один булев флаг `enabled`.
3. Инструкция агенту живёт в ядре и перечисляет имена тулов **литералами** — из-за этого модель называет `memory_search` вместо `plugin_synth_plugin_memory_memory_search` и получает `tool.not_found` (живой дефект на test, 2026-12-14).
4. Пайплайны обслуживания памяти встроены в ядро, хотя специфичны для конкретного плагина.
5. Нет операций над данными провайдера: очистка и статистика.
6. UI не различает «память недоступна», «в проекте не подключена» и «подключена».

## Решение (принято владельцем 2026-12-14)

| # | Вопрос | Решение |
|---|---|---|
| Q1 | Проект без явного провайдера | инстансный дефолт `plugins.memory.defaultProvider`; пусто → ни одного |
| Q2 | Сессия без проекта | ни одного провайдера (памяти нет) |
| Q3 | Провайдеров на проект | **1** |
| Q4 | Инструкция агенту | блок плагина `plugin.<name>.guide` (tier `context`, order 25) |
| Q5 | Trust провайдера | любой + **явный approve** для `community` |
| Q6 | Пайплайны памяти | **только плагинные** (`provides.pipelines`); встроенные `builtin:memory-*` убрать |
| Q7 | `project.memory.enabled` | удалить сразу с миграцией |
| Q8 | Права на очистку | владелец проекта + `ADMIN` (EDITOR — 403); инстансные данные — `ADMIN` |
| Q9 | Аудит очистки | новый scope `memory` |
| Q10 | Снятие подключённого плагина | игнор + предупреждение в UI |

**Производные решения** (следствия, подтверждены владельцем):

- `project.memory = { provider?: string }` — одно имя; лимит Q3 структурный, расширение до списка — аддитивно позже;
- `plugins.memory.defaultProvider?: string` — одно имя (не список);
- `promptMeta.memory` остаётся `{facts, recall}` + поле `provider`;
- `GET /:id/memory` → `provider: {name, active, readiness, missing?}` + `projectMemory: {provider: string|null}`;
- портал: `?provider=` опционален, дефолт — провайдер проекта; нет провайдера → пустое состояние, не 409;
- Q2 меняет текущее поведение: сессии без проекта теряют память (сейчас она там доступна) — запись в `UPGRADE.md`;
- Q6: встроенные шаблоны удаляются из ядра, плагин объявляет свои; уже засидированные удаляются миграцией;
- Q5: активация плагина с `provides.memory` и trust `community` → `plugin.approval_required` (существующий approval-store, TTL 24 ч);
- Q10: `GET /memory/providers` отдаёт `missing: true` для имён, которых нет на инстансе; `project.memory.provider` не чистится автоматически;
- переименование плагина: id `synth-memory`, тулы `plugin_synth_memory_*`, namespace данных `plugin:synth-memory` (правило имён — [docs/PLUGINS.md](../PLUGINS.md) §2.3).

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

- объявил `provides.memory` → обязан зарегистрировать хотя бы один тул с capability `memory` (иначе `plugin.provides_mismatch`);
- `capabilities` — декларация для UI (что провайдер умеет), не разрешение;
- провайдером памяти может быть только `inline`-плагин (нужны `facade.memory`/`facade.embed`);
- trust `community` → активация требует approve (Q5).

### Реестр провайдеров

Новый `engine/memory/providers.ts` — `MemoryProviderRegistry`: активные плагины с `provides.memory`, метаданные, `resolveForProject(project)`. Заменяет `MEMORY_PLUGIN_NAME`/`MEMORY_NAMESPACE` во всех точках из таблицы «что зашито».

### Политика проекта

```text
project.memory.provider задан      → он
проект есть, provider не задан     → plugins.memory.defaultProvider (пусто → ничего)
сессии без проекта                 → ничего (Q2)
имя не установлено на инстансе     → ничего + missing:true в UI
```

Фильтрация применяется в двух местах: блоки промпта (по provenance `plugin:<name>`) и тулы (`withoutMemoryPluginTools` → точный набор имён из реестра; заодно чинится `startsWith`-баг, который поймал бы чужой плагин `memory-extra`).

### Инструкция агенту

- плагин регистрирует блок `plugin.<name>.guide` (tier `context`, order 25) через существующую точку `promptBlocks`; текст — в бандле плагина, локализация по `ctx.language`;
- хост подставляет `{{tool:<local>}}` → **полное** имя (плагин не знает свой namespace); неразрешённый плейсхолдер → блок не добавляется + warn;
- `packages/core/prompts/system/MEMORY.{ru,en}.md` и `getMemoryInstructions` удаляются;
- переопределение инструкции на инстансе **не делаем** (решение владельца): текст жёстко связан с именами тулов и семантикой плагина.

### Пайплайны

- `builtin:memory-consolidation`, `builtin:memory-consolidate-facts`, `builtin:memory-reindex` удаляются из `engine/pipelines/builtin.ts` (ids, спеки, сидирование) вместе с константами `MEMORY_*_TOOL_NAME`;
- плагин объявляет свои через `provides.pipelines` (id с namespace плагина);
- миграция удаляет уже засидированные определения/версии (иначе останутся битые — они ссылаются на старые имена тулов).

### Портал, права, аудит

| Операция | Роут | Права |
|---|---|---|
| список провайдеров | `GET /memory/providers` | чтение (как сейчас) |
| статистика провайдера | `GET /memory/providers/:name/stats?projectId=` | чтение |
| очистка данных | `DELETE /memory/providers/:name/data?projectId=` | владелец проекта / `ADMIN`; `?scope=instance` — `ADMIN` |
| данные портала | существующие `/memory/{status,facts,indexes,graph,consolidate}` + `?provider=` | без изменений |

Аудит: scope `memory` (`SECURITY_AUDIT_SCOPES`, `shared/src/types/egress.ts`), действия `clear` (проект) / `purge` (инстанс); в записи — провайдер, проект/инстанс, сколько удалено. Значения и тексты фактов в аудит не попадают (инвариант 13).

### Метрики и события

- `synth_memory_*` получают лейбл `provider` (кардинальность = число провайдеров);
- `memory.updated` получает `provider` в payload (иначе UI не знает, что перечитывать).

### UI

| Состояние | Что показываем |
|---|---|
| на инстансе нет активных провайдеров | «память недоступна: плагин не установлен» + ссылка в настройки |
| провайдеры есть, в проекте не подключены | уведомление «память в проекте отключена» + селектор + «Подключить» |
| подключён | секции провайдера: готовность, факты/recall последнего хода, индексы, статистика + «Отключить» + «Очистить данные» |
| имя в проекте не установлено | предупреждение `missing` + предложение выбрать другого |

Дополнительно: плагинные тулы показываются в правой панели «Статистика» (`toolsDetail` = `listBuiltin()` + `listPlugin()`, source `plugin`) — сейчас там только встроенные.

## Non-goals

- **Миграция данных между провайдерами — невозможна встроенными средствами.** Это следствие изоляции: `facade.memory` не даёт доступа к чужому namespace, значит ядро физически не может перенести факты/индексы из одного провайдера в другой, не ломая границу. Перенос — только внешними средствами самого плагина (экспорт/импорт), вне ядра. Смена провайдера в проекте = «память проекта для нового пуста»; данные старого остаются и доступны, если вернуть его.
- Несколько провайдеров в одном проекте (Q3=1) — расширение до списка аддитивно позже.
- Retention/GC памяти — отдельная тема.
- Переопределение инструкции памяти на инстансе — не делаем.
- Агрегированный `memory_search` в ядре — не делаем (тул принадлежит плагину).

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Несколько провайдеров на проект | бюджет промпта (2 блока × 4000 символов на провайдера), N× recall-эмбеддингов на ход, дубли фактов между провайдерами не дедуплицируются |
| Встроенные пайплайны памяти | специфичны для плагина (имена тулов, семантика консолидации); ядро не должно знать про конкретный провайдер |
| Оставить `MEMORY.{ru,en}.md` в ядре | инструкция обязана знать имена тулов конкретного плагина — иначе расхождение (текущий дефект) |
| Implicit detection провайдера (по capability `memory`) | любой плагин с таким тулом стал бы провайдером; нужна явная декларация |
| Контракт `MemoryProvider` в `shared` | не нужен: портал работает через порты, а не через API плагина |
| `project.memory.providers: string[]` | при Q3=1 список — лишняя валидация; одно поле проще и структурно держит лимит |

## Последствия

- **Файлы:** `engine/memory/providers.ts` (новый), `engine/plugins/memory-namespace.ts` (удаление/замена), `composer.ts`, `process-setup.ts`, `prompt.ts`, `sessions-summary.ts`, `routes/memory.ts`, `routes/projects.ts`, `metrics/collectors/memory.ts`, `backend/app/mount-routes.ts`, `storage/storage-context.ts`, `pipelines/builtin.ts`, `shared/src/types/{project,pack,egress,tools}.ts`, `shared/src/schemas/index.ts`, `shared/src/config/types.ts`, `plugin-memory/*`, `ui/.../{MemoryTab,StatsTab}.tsx`.
- **Миграции:** PG `059-memory-namespace-rename`, `060-project-memory-provider`, `061-drop-builtin-memory-pipelines` + замена старых имён тулов в `pipeline_specs`/`permission.rules`/`tools.disabled`; файловый backend — шаги в `MIGRATIONS` (`storage/instance-meta.ts`).
- **Совместимость:** `project.memory.enabled` удаляется (старые клиенты получат 400 на это поле); сессии без проекта теряют память; имена тулов меняются (`memory_*` → `plugin_synth_memory_*`). Всё — в `docs/UPGRADE.md`.
- **Наблюдаемость:** новый лейбл `provider` в `synth_memory_*`; новый scope аудита `memory`.

## План фаз

| Фаза | Что | Критерий |
|---|---|---|
| Ф0 | ADR по этому PROP + правило имён в `docs/PLUGINS.md` | `pnpm adr:check` |
| Ф1 | плагин `synth-memory`: переименование, `provides.memory`, `provides.pipelines`, блок `guide` | тесты плагина, `pnpm plugins:check` |
| Ф2 | реестр провайдеров вместо константы; валидация `provides.memory`; approve для community | тесты core |
| Ф3 | `project.memory.provider` + `plugins.memory.defaultProvider` + фильтрация блоков/тулов | тесты: проект с провайдером / без / с несуществующим / сессия без проекта |
| Ф4 | плагинные инструкции + подстановка `{{tool:…}}` + удаление core `MEMORY.md` | в промпте нет литералов `plugin_…` |
| Ф5 | портал (`providers`/`stats`/`clear`), метрики с `provider`, событие, аудит `memory`, CLI | тесты роутов и прав |
| Ф6 | UI вкладки «Память» (три состояния) + плагинные тулы в «Статистике» | тесты UI |
| Ф7 | удаление встроенных пайплайнов + миграция | в списке нет `builtin:memory-*` |
| Ф8 | миграции данных (namespace, `enabled`→`provider`, ссылки на тулы) | `synth migrate --dry-run` + прогон на копии |
| Ф9 | документация (`MEMORY.md`, `PLUGINS.md` RU/EN, `PIPELINES.md`, `API_V2.md`, `UPGRADE.md`, CHANGELOG) | гейты |
| Ф10 | деплой и приёмка на test | `plugin_audit` ok, тулы и блок `guide` в промпте, факты в портале |

## Риски

| Риск | Митигация |
|---|---|
| Миграция namespace не выполнена → факты «исчезли» | PG-миграция + файловый шаг + `doctor` warn + `UPGRADE.md` |
| Q2 ломает привычку «память в сессии без проекта» | запись в `UPGRADE.md`, явное сообщение в UI |
| Удаление встроенных пайплайнов ломает расписания | миграция удаляет определения; `doctor` warn по расписаниям на них |
| Community-провайдер в system prompt | approve обязателен + скан + правило «память — данные, не инструкции» |
| Висячий `provider` в проекте | `missing: true` + предупреждение в UI, не 400 |
| Объём работ (11 фаз) | резать: Ф1–Ф3 (ядро) → Ф4–Ф6 (UX) → Ф7–Ф10 |

## Открытые вопросы

1. Точный состав `provides.memory` — обязателен ли `capabilities`, нужен ли `defaultEnabled` (сейчас дефолт задаёт инстанс, Q1).
2. Формат id плагинных пайплайнов (`plugin:<name>:<id>`?) — согласовать с установщиком пакетов.
3. Нужен ли `doctor`-чек «в проекте выбран провайдер, но память проекта пуста» (подсказка «подключите/проиндексируйте»).
4. Что показывать в «Статистике» провайдера, когда проект не выбран (инстансные агрегаты или пусто).

## История

- 2026-12-14 — предложение создано: 10 решений владельца (опросник), модель, non-goals, план фаз.
