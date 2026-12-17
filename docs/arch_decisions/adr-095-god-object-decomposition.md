# ADR-095: Декомпозиция god-объектов — «вынос по швам»

> **Статус:** ✅ Реализовано (2026-10-15); ⚠️ регрессия — объекты снова выросли (см. §«Статус в коде» и `scripts/size-budget.json`).
> **Дата:** 2026-10-15
> **Связано:** [ADR-005](./adr-005-json-storage.md), [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md), [ADR-070](./adr-070-system-prompt-composer.md), [ADR-089](./adr-089-external-events-automation.md); `docs/ARCH_DECISIONS.md` §«Метрики кода».

## Контекст

Независимая оценка отметила god-объекты: `core/engine/orchestrator.ts` — 5 393 строки, 91 метод, **`_processMessage` — 1 668 строк**; `ui/lib/api/synthApi.ts` — 2 596 строк / 225 методов; `ui/components/panels/LeftPanel.tsx` — 2 230 строк / 94 хука; `core/server/app.ts` — 2 014; `shared/types/index.ts` — 1 452; `engine/tools/task.ts` — 1 926. Проблема не «стиль»:

- правку в `_processMessage` (1 668 строк, 87 `if`, 4 цикла) **нельзя безопасно ревьюить**;
- **bus factor**: вход нового разработчика/со-мейнтейнера крайне высок;
- цена изменений в ядре растёт (риск регрессии на каждый фикс).

При этом рефакторинг ядра — высокий риск, а тестов много (≈97 300 строк; у `orchestrator` — 19 тест-файлов), что делает пошаговое разбиение выполнимым.

## Решение

Принять паттерн **«вынос по швам» (seam extraction)** — рефакторинг **без изменения поведения**:

1. **Фасад остаётся.** Публичный класс/объект (`ChatOrchestrator`, `synthApi`, `LeftPanel`, `createBackendApp`) сохраняет прежний API; связные блоки выносятся в модули, методы фасада **делегируют**.
2. **Один шов — один коммит.** Каждый шаг — отдельный маленький коммит с зелёными `typecheck`/`lint`/`test`; функциональность и контракты не меняются.
3. **Импорты не ломаем.** Для разбиваемых «свалок» (`shared/types/index.ts`, `synthApi`) — barrel-реэкспорт; внешние импорты остаются валидными.
4. **Приоритет: риск × польза.** От низкорискового (клиент, типы, UI) к высокорисковому (ядро). **`orchestrator` — последним**, фазами под защитой 19 тест-файлов.
5. **Без «большого PR».** Никаких big-bang переписываний и IDE-автосплитов «пакетом».

Цели (по приоритету, из `docs/roadmap.md`):

| Шаг | Объект | Как | Оценка |
|---|---|---|---|
| 1 | `ui/lib/api/synthApi.ts` (2 596) | `lib/api/<домен>.ts` + barrel | ~1 д |
| 2 | `shared/types/index.ts` (1 452) | `types/<домен>.ts` + barrel | ~0.5 д |
| 3 | `ui/components/panels/LeftPanel.tsx` (2 230) | подкомпоненты + хуки | ~1–2 д |
| 4 | `core/server/app.ts` (2 014) + `backend/app.ts` (1 738) | вынести монтирование/провижининг | ~1 д |
| 5 | `core/engine/tools/task.ts` (1 926) | подмодули тула | ~1 д |
| 6 | `core/engine/orchestrator.ts` (5 393; `_processMessage` 1 668) | фазы → `engine/orchestrator/phases/*` (контекст, LLM-цикл, toolchain, failure, summarize, debug, persist) | ~3–5 д |
| — | `ui/lib/i18n/messages/{ru,en}.ts` | данные; при желании — разбить по неймспейсам (низкий приоритет) | позже |

## Альтернативы

- **Big-bang переписывание ядра** — отклонён: огромный риск, длинная «заморозка», невозможность постепенного ревью.
- **Оставить как есть** — отклонён: bus factor и неревьюируемость ядра (оценка: «глубина ревью не соответствует скорости генерации кода»).
- **Автосплит инструментом (IDE/плагин) без осмысленных швов** — отклонён: механическое дробление ухудшает связность, не даёт границ доменов.
- **Новые слои/абстракции «на будущее»** — отклонён: расширение архитектуры вместо декомпозиции.

## Последствия

- (+) Ядро становится ревьюируемым; снижается bus factor; изменения локализуются в модулях.
- (+) Тесты остаются тем же контрактом (поведение не меняется) — рефакторинг проверяем.
- (−) Много «перемещающих» коммитов (churn) и временная двойственность «фасад + модули»; требуется дисциплина: каждый шаг под зелёными тестами, orchestrator — без спешки.
- Границы: перф/поток исполнения не пересматриваем; оптимизации — отдельные задачи.

## Политика размера файлов (решение владельца, 2026-12-13)

Один порог 800 не различал «файл великоват» и «файл — god-объект»: в бюджете оказалось
299 файлов, из них 218 в диапазоне 800–1500, и сигнал потерялся в шуме. Политика — **два
уровня** (`scripts/size-budget.mjs`, бюджет `scripts/size-budget.json`):

| Уровень | Значение | Поведение гейта |
|---|---|---|
| `threshold` | **800** | файл длиннее обязан быть в бюджете (рост запрещён); в отчёте — **предупреждение** |
| `errorThreshold` | **3000** | файл длиннее обязан быть в секции `exceptions` с **причиной** и потолком-ратчетом; нет записи — **exit 1** |

Правила исключений (все машинно проверяются, фикстуры — `scripts/size-budget.test.mjs`):

1. Причина обязательна и содержательна (≥ 40 символов): «большой файл» — констатация, а не причина.
2. Потолок исключения — тот же ратчет: рост выше него валит гейт (исключение разрешает
   файлу быть большим, но не расти).
3. Исключение для файла, который уже ≤ `errorThreshold`, — **exit 1** (устаревшая запись = ложь,
   тот же принцип, что `KNOWN_DEBT` и `ADDRESSING_ALLOWANCE`).
4. Исключение без записи в `code`/`tests` — **exit 2**: исключение не заменяет ратчет, а дополняет его.
5. Исключение для несуществующего файла — **exit 1**.

Почему не «просто поднять порог до 3000»: это вывело бы из-под гейта 67 файлов **молча**.
Исключение — осознанный акт с причиной, видимый в диффе, и он не отменяет ратчет.

**Скоуп — весь код, а не список объектов.** Гейт с самого начала сканирует всё дерево
(`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`, включая тесты, UI, i18n и скрипты; исключены только
сгенерированное и рантайм-данные). Волна декомпозиции — это **порядок работ** по объектам
с наибольшей ценой изменения, а не граница применимости политики: новый god-объект в любом
пакете (включая `ui/`) обязан попасть в бюджет, а выше 3000 — в исключения с причиной.

### Исключения на 2026-12-13 (8 файлов > 3000)

| Файл | Строк | Почему не делится сейчас |
|---|---|---|
| `ui/lib/i18n/messages/ru.ts` / `en.ts` | 8056 / 7173 | декларативные каталоги переводов (плоская таблица ключ→строка), не логика; должны оставаться структурно симметричными |
| `core/src/index.ts` | 4208 | barrel публичного API: список реэкспортов без логики; деление — ломающее изменение точки входа пакета |
| `core/storage/runtime-settings.ts` | 3424 | слой runtime-настроек: доменные секции + Zod-схемы + live-резолверы намеренно в одном месте (единый источник приоритета env > runtime > config) |
| `ui/lib/settings-catalog.ts` | 3391 | декларативный каталог секций настроек для рендера админки |
| `core/.../run-cycle.test.ts` | 5745 | тест: рост = покрытие; общая фикстура прогона одна |
| `core/server/routes/sessions.test.ts` | 4094 | тест: 48 роутов, общая фикстура приложения |
| `core/.../task/tool.test.ts` | 4017 | тест: permissions/resume/отмена, общая фикстура родитель/ребёнок |

## Статус в коде

**Замер:** 2026-12-11, HEAD `02fc7291`. Считаются строки файла целиком (`wc -l`; та же семантика —
`scripts/size-budget.mjs`). Рост запрещён бюджетом `scripts/size-budget.json` (гейт `pnpm size` в CI):
файл длиннее своего потолка валит сборку, снижение закрепляется правкой бюджета отдельным диффом.
Цифры ниже сверяются с кодом машинно — `node scripts/adr-check.mjs` читает строки-метрики
(формат — `docs/ARCH_DECISIONS.md` §«Метрики кода») и падает при расхождении, так что
«заявлено в решении, иначе в коде» молча не проходит.

Паттерн «вынос по швам» применён и **держится**: фасады маленькие (таблица ниже). Но швы не удержали
**новые** модули: вынесенные куски и объекты вне таблицы решения выросли в новые god-объекты. Это и
есть регрессия: решение считалось закрытым, а связь «решение ↔ код» никто не проверял (независимая
оценка, раунд 4, §6).

| Файл сегодня | В решении (2026-10-15) | Факт (2026-12-11) | Что произошло |
|---|---|---|---|
| `core/src/engine/orchestrator.ts` | 3 777 | 12 522 | +8 745 — тот же файл; `_processMessage` снова 1 404 строки (было ~980) |
| `core/src/server/app/deps.ts` | 380 (`core/server/app.ts` после выноса) | 2 461 | «центр тяжести» переехал в контейнер зависимостей |
| `backend/src/app/deps.ts` | 286 (`backend/src/app.ts` после выноса) | 3 516 | то же в backend |
| `core/src/server/routes/sessions.ts` | — (в таблицу решения не входил) | 6 783 | роут-фабрика сессий: новый объект |
| `ui/src/stores/transportStore.ts` | — (в таблицу решения не входил) | 5 564 | стор транспорта: новый объект |
| `core/src/engine/tools/task/run-cycle.ts` | 29 (`engine/tools/task.ts` после выноса) | 4 186 | вынесенный цикл саб-агента вырос сам; волна R: 1 998 после K2e; фазы разложены по модулям (K3a/K3b), сам остаток цикла (1 998) — потолок бюджета |

Пути сокращены: `core/…` = `packages/core/src/…`, `backend/…` = `packages/backend/src/…`,
`ui/…` = `packages/ui/src/…`, `shared/…` = `packages/shared/src/…`.

Таблица выше — снимок регрессии на 2026-12-11; текущие фактические размеры двух контейнеров
зависимостей после волны декомпозиции — `core` 1 824 и `backend` 1 875 (шаги 1–15 и B1–B14 ниже).

Метрики-гейт этих файлов (потолки — в `scripts/size-budget.json`, сверка — `scripts/adr-check.mjs`):

<!-- code-metrics: packages/core/src/engine/orchestrator.ts = 2766 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/workspace.ts = 146 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/gateway.ts = 128 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/security.ts = 242 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/auto-title.ts = 126 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/approvals.ts = 386 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/misc.ts = 803 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/context-flow.ts = 419 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/grants.ts = 442 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/misc.ts = 803 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/prompt.ts = 683 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/persistence-turn.ts = 506 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/media.ts = 630 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/deps-wiring.ts = 890 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/deps-wiring-turn.ts = 742 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/types.ts = 217 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/options.ts = 585 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/options-runtime.ts = 319 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-plan.ts = 796 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-commit.ts = 692 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-execute.ts = 504 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-result.ts = 505 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-permission.ts = 390 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/tool-loop/cycle-state.ts = 298 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-start.ts = 484 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-prepare.ts = 411 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-outcome.ts = 729 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/phases/tool-loop-call.ts = 630 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/tool-context.ts = 678 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/command-handlers.ts = 657 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/resume-open-calls.ts = 256 -->
<!-- code-metrics: packages/core/src/engine/orchestrator/subagent-resume.ts = 630 -->
<!-- code-metrics: packages/core/src/server/routes/sessions.ts = 2133 -->
<!-- code-metrics: packages/ui/src/stores/transportStore.ts = 387 -->
<!-- code-metrics: packages/ui/src/stores/transport/connection.ts = 486 -->
<!-- code-metrics: packages/ui/src/stores/transport/event-seq.ts = 34 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/index.ts = 420 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/context.ts = 365 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/support.ts = 371 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/background.ts = 240 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/messages.ts = 297 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/turn.ts = 374 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/stream.ts = 373 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/approvals.ts = 181 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/session.ts = 430 -->
<!-- code-metrics: packages/ui/src/stores/transport/dispatcher/tools.ts = 372 -->
<!-- code-metrics: packages/ui/src/stores/transport/history.ts = 728 -->
<!-- code-metrics: packages/ui/src/stores/transport/live-turn.ts = 752 -->
<!-- code-metrics: packages/ui/src/stores/transport/queue.ts = 432 -->
<!-- code-metrics: packages/core/src/engine/tools/task/run-cycle.ts = 1998 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/execute-tools.ts = 99 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/tools/input.ts = 87 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/tools/prepare.ts = 439 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/tools/run.ts = 208 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/tools/commit.ts = 285 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/env.ts = 76 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/stop-record.ts = 72 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/terminal.ts = 599 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/completed.ts = 291 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/crashed.ts = 96 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/finalize/index.ts = 31 -->
<!-- code-metrics: packages/core/src/engine/tools/task/cycle-state.ts = 177 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/context.ts = 172 -->
<!-- code-metrics: packages/core/src/engine/tools/task/phases/tool-plan.ts = 93 -->
<!-- code-metrics: packages/core/src/engine/tools/task/retry-policy.ts = 110 -->
<!-- code-metrics: packages/core/src/engine/tools/task/queue-drain.ts = 66 -->
<!-- code-metrics: packages/core/src/server/app/deps.ts = 1883 -->
<!-- code-metrics: packages/backend/src/app/deps.ts = 1917 -->
<!-- code-metrics: packages/backend/src/app/orchestrator-services.ts = 943 -->

**Правило с 2026-12-11:** рост этих файлов выше потолка запрещён (`pnpm size`), а заявленная здесь
цифра обязана совпадать с фактом (`pnpm adr:check`). Поднял потолок — обнови цифру здесь тем же PR.

**Декомпозиция (шаг 1):** живые runtime-политики и egress вынесены из
`core/src/server/app/deps.ts` в доменный сборщик `app/runtime-policies.ts`
(`createRuntimePolicies`) — 3 673 строки вместо 3 802, потолок снижен в
`scripts/size-budget.json` тем же диффом.

**Декомпозиция (шаг 2):** контур исполнения (порт и роутер исполнения,
терминалы, фоновые процессы, реестр скриптов, worktrees) вынесен в доменный
сборщик `app/execution-services.ts` (`createExecutionServices`) — 3 485 строк
вместо 3 673 (новый модуль — 364), потолок снижен тем же диффом.

**Декомпозиция (шаг 3):** телеметрия, метрики и журналы исполнений/политик
(доменные коллекторы ADR-094 и их хуки, GC вложений и временных каталогов
медиа, телеметрия памяти, журнал исполнений команд PROP-136 и зеркальный
чекер PROP-136b) вынесены в доменный сборщик `app/telemetry.ts`
(`createTelemetry`) — 3 381 строка вместо 3 485 (новый модуль — 270), потолок
снижен тем же диффом.

**Декомпозиция (шаг 4):** каталог провайдеров/моделей и резолверы доступа
(снимки реестров и кэш разрешённых ключей провайдеров PROP-145, загрузчики
движка, резолверы модальностей/совместимости/лимита вывода/доступности,
ACL моделей и резолв варианта модель-группы ADR-156) вынесены в доменный
сборщик `app/provider-catalog.ts` (`createProviderCatalog`) — 3 125 строк
вместо 3 381 (новый модуль — 425), потолок снижен тем же диффом.
`ContextOptimizer` осознанно оставлен в `deps.ts`: он получает загрузчики и
`resolveModelMaxOutputTokens` из нового сборщика тем же ленивым замыканием.

**Декомпозиция (шаг 5):** MCP-контур (менеджер соединений со скрытыми серверами
исполнителя PROP-135 D1/D2 и портом словарей, сид единого реестра из
`config.mcpServers` и его карты — ADR-071 §2.4/§2.5, живой резолвер сетевой
политики §2.3.1, авторизация коннекторов: OAuth-провайдеры и сервис доступов
ADR-105 Ф3/Ф4, источники токена и секрета vault PROP-145 шаг 2a, а также
источник состава MCP-серверов исполнителя ADR-077 шаг B2 / PROP-135 слайс
5b-2) вынесен в доменный сборщик `app/mcp-services.ts` (`createMcpServices` +
второй этап `attachExecutorMcpServices`) — 3 081 строка вместо 3 125 (новый
модуль — 218), потолок снижен тем же диффом. Второй этап вызывается на прежнем
месте — после `createExecutionServices`: резолвер проектного пула приходит
оттуда, и порядок объявлений ниже не менялся.

**Декомпозиция (шаг 6):** фоновые прогоны и уведомления (реестр фоновых прогонов
PROP-096 с лимитами `background.*` и восстановлением при старте — `recoverOnStart`,
durable-записи о потерянных прогонах ADR-150 и добивание осиротевших процессов
PROP-097; доставка завершения родителю ADR-111/ADR-113 при активном ходе — steer,
иначе очередь с автостартом ADR-104; бюджет автовосстановления ADR-149 и след
отказа по нему ADR-150) вынесены в доменный сборщик `app/background-runs.ts`
(`createBackgroundRuns`) — 2 896 строк вместо 3 081 (новый модуль — 354), потолок
снижен тем же диффом. Порядок остался прежним: `backgroundService` создаётся в
том же месте (ниже его получает `createExecutionServices`), `processMessage`
передаётся геттером — late-bound, как прежде замыканием; boot-восстановление
(`runBootRecovery`) и `providerLoadRegistry` остались в `deps.ts` на своих местах.

**Декомпозиция (шаг 7):** менеджер сессий и его жизненный цикл (ядровая шина
хуков ADR-030; сам `SessionManager` с колбэками — снапшоты `defaultOn` из
проекта и реестра MCP, живые дефолты `context.defaults`, точка персиста
`activity` ADR-102, проверка живости vault-ссылок при форке ADR-153 §6 и два шва
удаления: снятие таймеров PROP-141 и материализация унаследованной политики в
живых детей ADR-029/F-P4 с публикацией `session.updated` и записью журнала
решений `scope:'permission'`; авто-архивация ephemeral-сессий ADR-089; хуки
аналитики и retention её роллапов ADR-102 §8) вынесены в доменный сборщик
`app/session-lifecycle.ts` (`createSessionLifecycle`) — 2 828 строк вместо
2 896 (новый модуль — 261), потолок снижен тем же диффом. Порядок остался
прежним: сборщик вызывается в том же месте, три ссылки сборки
(`timerServiceRef`/`moveServiceRef`/`sessionDeleteEventBusRef`) отдаются наружу
**ссылками** (не снимками — заполняются ниже по `deps.ts`), а `skillService`
приходит геттером `getSkillService` — late-bound, как прежде замыканием;
`eventBus`/`queueManager`/`questionService`/MCP-контур и домены шагов 1–6
остались в `deps.ts`.

**Декомпозиция (шаг 8):** шина событий, очередь сообщений и сервис вопросов
(транспорт хода) вынесены в доменный сборщик `app/queue-services.ts`
(`createQueueServices`): шина событий инстанса ADR-024/ADR-118; менеджер
процессоров очереди с тремя швами сборки — точка персиста `activity` ADR-102,
допуск по бюджету на захвате сообщения ADR-157 и резолвер числа попыток хода
(запись провайдера `retry.maxAttempts` → `llm.maxRetries` → `LLM_MAX_ATTEMPTS`,
`0` — без ретраев); сервис «вопрос пользователю» `ask_user` (один инстанс на
процесс — его получают и оркестратор, и HTTP-роуты сессий) и retention его
терминальных записей — 2 796 строк вместо 2 828 (новый модуль — 181), потолок
снижен тем же диффом. Порядок остался прежним: сборщик вызывается в том же
месте, `sessionDeleteEventBusRef.bus = eventBus` (F-P4) по-прежнему
устанавливается в `deps.ts` — сразу после вызова и **до** первого потребителя
шины; допуск по бюджету — late-bound: `budgetAdmissionRef` объявляется и
заполняется в `deps.ts` на прежнем месте, а сборщик получает геттер
`getAdmission` (до заполнения — `async () => null`, как прежде).
`createQuestionAnswerContinuation`, boot-восстановление вопросов
(`recoverOnStart` в `runBootRecovery`), служба бюджета ADR-157 и потребители
шины/очереди остались в `deps.ts`.

**Декомпозиция (шаг 9):** движок пайплайнов и его зависимости (второй движок
инстанса ADR-101 §1: правила прав шага — конфиг инстанса ADR-029, зависимости
окружения ADR-078 и журнал решений `scope:'permission'`; провайдер шага
**всегда** через `GatewayProvider` ADR-036 общим резолвером точек сборки
`resolvePipelineStepProvider` — пара агента шага приоритетнее дефолтов
инстанса ADR-101 §4, ACL/allowlist/`MODEL_DISABLED` проверяются до создания
провайдера; корень рабочих каталогов шага; артефакты прогонов — байты в общем
blob-порте ADR-116; сам движок — исполнители шагов tool/script/human/agent,
обработчик выходов с доставкой результата каналом доставки ADR-155 п. 2, шина
событий прогона ADR-101 §2.12, метрики `synth_pipeline_*` ADR-094, композер и IPI
шага ADR-070/ADR-146, вложения прогона ADR-115 и контур исполнения ADR-077;
сид встроенных шаблонов `ensureBuiltinPipelines`) вынесен в доменный сборщик
`app/pipeline-services.ts` (`createPipelineServices`) — 2 663 строки вместо 2 796
(новый модуль — 426), потолок снижен тем же диффом. Порядок остался прежним:
сборщик вызывается в том же месте, сид шаблонов идёт внутри него (проверка
`!storageDegraded`, ошибка не роняет старт), а заполнение late-bound ссылки
`automationRuntime.engine = pipelineEngine` по-прежнему делается в `deps.ts` —
сразу после вызова и до первого потребителя (тулы `pipeline_*`, шедулер
`mode:'pipeline'`, роут прогонов). Оркестратор, каталог провайдеров, реестры,
менеджер сессий, шина и ingress собираются **выше** блока, поэтому late-bound
геттеров не потребовалось. Шедулер, таймеры и перенос сессий (шаги 10–11)
остались в `deps.ts`.

**Декомпозиция (шаг 10):** автоматизации инстанса — то, что инстанс делает сам,
без человека, — вынесены в доменный сборщик `app/automation-services.ts`. Тема
одна (у каждой сущности свой тикер, свой журнал и свои метрики, и все три живут
один экземпляр на процесс; шедулер и таймеры вдобавок делят **один** лок лидера,
PROP-141), но сборщиков **два** — блоки стоят в разных местах `deps.ts`:
`createWebhookServices` — исходящие вебхуки ADR-052 этап II (секция
`WebhooksConfig` с прежними дефолтами `enabled:false`/`maxAttempts:5`/
`timeoutMs:10_000`/`deliveryRetentionDays:30`, движок `WebhookService` над
`EventBus` с реестром подписок и журналом доставок из контекста хранения
ADR-096, метриками доставок ADR-094 и **отдельным** экземпляром egress-политики
`resolveWebhooks` ADR-099 — граница доверия не смешивается с tools; старт строго
вне деградации хранилища ADR-098; retention журнала доставок);
`createSchedulerServices` — планировщик ADR-051 и движок таймеров PROP-141
(тик `scheduler.tickSec` с дефолтом 60 с; предупреждение ADR-097 о
`leaderElection=postgres` без advisory-локов; `LeaderCoordinator` с ретраем и
heartbeat поверх `SharedLeader` — один лок на оба тикера; `SchedulerService` с
Job-историей, catch-up, хуком `schedule_fired` ADR-030/ADR-090, метриками Job
ADR-094 и прямым запуском прогона для `mode:'pipeline'` ADR-101; бэкфилл
`projectId` легаси-расписаний — до старта, best-effort; `timerMetrics` и
`TimerService` с гибридной доставкой — журнал и дедуп через `EventIngress` →
Router → `TimerRuleProvider`, доставка в сессию как завершение фонового прогона
ADR-113/ADR-104, аудит `scope:'timer'`, live-события в канале сессии) — 2 535
строк вместо 2 663 (новый модуль — 448), потолок снижен тем же диффом. Порядок
остался прежним: сборщики вызываются в тех же местах, проверки
(`!storageDegraded`, `scheduler.enabled !== false`) и `console`-предупреждения —
внутри них, а заполнение late-bound ссылки `timerServiceRef.service` (шов между
доменами: ссылка живёт в `app/session-lifecycle.ts`) по-прежнему делается в
`deps.ts` сразу после вызова сборщика; `automationRuntime.scheduler` и
`stopLeader` (`leader` возвращается наружу — он единственный владелец лока)
тоже остаются в `deps.ts`. `defaultEphemeralTtl` передаётся **значением**
(снимок `events.ephemeralTtl`), как прежде: живой геттер был бы сменой
поведения. Перенос сессий (шаг 11) остался в `deps.ts`.

**Декомпозиция (шаг 11):** субъект хода и его рамки — «от чьего имени и в каких
пределах исполняется ход» — вынесены в доменный сборщик `app/budget-services.ts`
(`createBudgetServices`): резолвер локального владельца ADR-089
(`createLocalOwnerResolver` — нормализация legacy-id профиля `local` **на
чтение**, профиль не создаётся, файлы сессий не перезаписываются, инвариант 19);
`ContextBuilder` ADR-070 (файлы контекста — порт слоя хранения ADR-096, профили,
каталог `{dataDir}/projects`, язык по умолчанию `ru`); бюджеты ADR-157 — **один**
оценщик (`BudgetEvaluator`: источник истины — роллапы аналитики ADR-102, в
деградированном хранилище лимит действует fail-closed, ADR-157 §2) и **одна**
служба (`BudgetService`: субъект — владелец сессии и её проект ADR-029/ADR-156,
роли из профиля инстанса, локальный владелец `local` — `ADMIN`) на процесс,
метрика отказов приёма `synth_admission_rejected_total{reason}` ADR-094
(`metrics ? … : undefined` — как прежде) и шов принуждения hard-лимита
`budgetAdmission` (bypass `metadata.resumed` — восстановление/ретрай уже
принятого хода, ADR-155; ошибка самого шва ввод не запрещает) — 2 486 строк
вместо 2 535 (новый модуль — 217), потолок снижен тем же диффом. Порядок остался
прежним: сборщик вызывается в том же месте, а заполнение late-bound ссылки
`budgetAdmissionRef` (объявляет её `deps.ts`, читает очередь через геттер
`getAdmission` из шага 8) по-прежнему делается в `deps.ts` сразу после вызова и
на прежнем месте. `localOwnerResolver` возвращается наружу — его получают
каталог провайдеров (ACL моделей), WS-подписка и объект зависимостей;
`contextBuilder`, `budgetService` и `budgetAdmission` тоже остаются в `deps.ts`.
`ContextOptimizer` (ему нужен каталог провайдеров), роуты бюджета и потребители
шва не переезжали. Перенос сессий (шаг 12) остался в `deps.ts`.

**Декомпозиция (шаг 12):** перенос сессии между проектами и источники
preflight'а архивации вынесены в доменный сборщик `app/move-archive-services.ts`
(`createMoveArchiveServices`). Тема одна: обе операции — про «дом» сессии (проект
и её активное состояние) и обе отвечают на один вопрос «что к этому дому привязано
и что с этим станет», читая **один** набор источников живых ресурсов — реестр
фоновых прогонов, таймеры, расписания и терминалы. Что вынесено: сервис переноса
`SessionMoveService` PROP-141 Часть D (единый шов HTTP-роута
`PATCH /sessions/:id { project_id }` и агентских `project_attach`/
`project_create`; зависимости — реестр фоновых прогонов, сервис фоновых прогонов,
сервис шелл-процессов, сервис терминалов, движок и порт таймеров, реестр
расписаний, признак активного хода, шина событий и журнал аудита; перенос
проектных секретов ADR-153 §6 — `createSecretTransferService` над vault-портом,
сессиями и шиной) и источники preflight'а архивации PROP-154 Ф1/ADR-154 —
`archiveDeps`, `archiveLookups` (`createArchiveLookups`) и `archiveProjectLookups`
(`createProjectArchiveLookups`) из фабрики `sessions/archive-preflight.ts`: один
набор для сессии и проекта вместо четырёх замыканий копиями по точкам сборки;
`listSessions` пробрасывается **как есть** — `disableProjectBindings` просит
`includeArchived: true` (привязки гасятся по всем сессиям проекта, инвариант 37) —
2 461 строка вместо 2 486 (новый модуль — 198), потолок снижен тем же диффом.
Порядок остался прежним: сборщик вызывается на месте прежнего блока переноса,
проверки (`storageDegraded` → `moveService === undefined` — в деградированном
хранилище сервиса переноса нет, ADR-098; `securityAudit ? … : undefined`.
`isTurnActive`-гейт и `effects[]` переноса) — внутри него, заполнение late-bound
ссылки `moveServiceRef` (она живёт в `app/session-lifecycle.ts`, шаг 7) —
по-прежнему в `deps.ts` сразу после вызова, `automationRuntime.scheduler`,
каскад архивации проекта, HTTP-роуты и объект зависимостей не переезжали.
Оркестратор, плагины, событийный контур и возвращаемый объект (шаг 13) остались
в `deps.ts`.

**Декомпозиция (шаг 13):** контур плагинов — слой расширений со стороны хоста —
вынесен в доменный сборщик `app/plugin-services.ts` (`createPluginServices`).
Тема одна: это три зависимости **одного** объекта `PluginRuntime`, и две из них
живут ровно для него, поэтому наружу из `deps.ts` уходит только сам рантайм. Что
вынесено: `pluginProcessManager` (`PluginProcessManager`, Ф4б-2) — транспорты
исполнения плагина (`inline` — код в процессе core, `remote` — отдельный процесс
на loopback): менеджер нужен и хосту (выбор транспорта), и рантайму (гашение
процессов в `dispose` → `stopAll()`); секреты — `{dataDir}/secrets` плюс vault-порт
(PROP-145 фаза 5c: токен плагинов — запись vault, файл `secrets/plugin-token` —
материализация для реплик на общем PVC); `pluginEmbed` (`PluginEmbedFn`, ADR-090
WP-F) — сервис эмбеддингов фасада `facade.embed`: провайдер создаётся
`ProviderFactory`, оборачивается `GatewayProvider`
(`orchestrator.wrapProviderWithGateway`), поэтому работают guard'ы, обфускация,
rate-limit, аудит и embedding-фаза `llmFilters` (инвариант 3, ADR-036; батча в v1
нет — цикл по текстам); `pluginRuntime` (`PluginRuntime`, Ф5б-1) —
старт-активация установленного (`plugins.lock.json` — источник истины), статус
активации и точки `activate`/`deactivate` для HTTP API/CLI (Ф5б-2/3) на **тех
же** реестрах, что у оркестратора (блоки промпта `promptBlocks`, фильтры
`getLlmFilters()`, инструменты `toolRegistry`); `executionEnabled=false` (дефолт) →
`activateInstalled()` — no-op; порты памяти (PROP-047 §2.1) отдаются фасаду
**scoped**, телеметрия recall — ADR-107, `memoryEvents: eventBus` — инвариант 27,
серверная политика гибрида — Ф7 (ADR-090, Уровень 1 — cooperative) — 2 402
строки вместо 2 461 (новый модуль — 280), потолок снижен тем же диффом. Порядок
остался прежним: сборщик вызывается на месте прежнего блока (после
восстановления ожиданий подтверждения ADR-029, до `processMessage`), слияние
эффективного конфига слоя (`mergePluginsConfig`, Ф5б-2) **не** переезжало — оно
делается выше (бюджеты `promptBlockMaxChars`/`llmFilterTimeoutMs` нужны
композеру и реестру фильтров при сборке оркестратора), поэтому в сборщик
приходит готовый снимок `pluginsConfig`, а не `config`; динамика сохранена
прежними замыканиями (`providerLoader` читается в момент вызова
`facade.embed` — политика зеркал гибрида живая; `getServerPluginPolicy`
передаётся функцией — политика сервера спрашивается при каждой активации).
`processMessage`/`resumeAfterQuestion`, оркестратор (`orchestrator`), событийный
контур, HTTP-роуты плагинов/пакетов и объект зависимостей не переезжали.

**Декомпозиция (шаг 14):** событийный контур и ingress вынесены в доменный
сборщик `app/event-ingress.ts` (`createEventIngress`). Тема одна: это **одна
цепочка** `EventIngress → RequestSessionService → EventRouter → deliver`, где
каждый участник живёт ровно для следующего (Router решает, funnel материализует
сессию, ingress принимает событие и проверяет вложения). Что вынесено:
эффективные настройки раздела «События» (`mergeEventsConfig`, ADR-089 Блок 3) и
их живой снимок (`getEventsSettings`/`setEventsSettings` — замыкания
`onEventsChange`, правка из админки без рестарта); `eventRouter` (`EventRouter`,
ADR-089) с четырьмя правилами в прежнем порядке приоритета — cron/расписание
(`SchedulerRuleProvider`, ADR-051), таймеры/будильники (`TimerRuleProvider`,
PROP-141 Часть B: свой источник `timer`), проектные правила
(`ProjectRuleProvider`) и decision-маршрутизация на промахе декларативных правил
(`DecisionRuleProvider`, ADR-084 × ADR-089, fail-safe `null`); `stopEventJournalPruner`
— retention журнала событий (сразу + каждые 6 ч), в деградации пустая остановка
(ADR-098); `resolveAgentTemplate` (резолвинг `agentTemplate` через
`AgentRegistry`, неизвестный/отключённый → `null`); `resolveExternalIdentity`
(`createExternalIdentityResolver`, `localUserId: 'local'` — инвариант 19);
`pipelineTracker` (`PipelineTracker`, ADR-089/ADR-100 — автомат публикации по
решению с `pipeline: {id, step}`); `resolveLlmDefaults` (runtime-пара «Модели» →
config.yaml `llm`); `requestSessionService` (`RequestSessionService`) — **единый
funnel создания сессии** (ADR-089/инвариант 15: `POST /sessions`, тул `task`,
внешние события) с claim-flow идентичности, дефолтным агентом/моделью,
`project.llm`, материализацией сессии с публикацией `session.created`
(инвариант 18) и доставкой по режиму: `run` — обычный user-промпт через
`enqueueUserMessage` с допуском по hard-бюджету (ADR-157), `steer` — как
завершение фонового прогона (ADR-104/ADR-113/ADR-155 п. 2), `defer` — только
очередь владельца; `mediaRunner` (`createMediaRunner`, ADR-115 × ADR-077),
`attachmentThumbnails` (`ThumbnailService`) и `eventAttachmentService`
(`AttachmentService` — проверка `attachments[]` события и лимиты); `eventIngress`
(`EventIngress`, ADR-089 Этап 6) — 2 176 строк вместо 2 402 (новый модуль — 576),
потолок снижен тем же диффом. Порядок инициализации (настройки → Router → pruner
→ правила → резолверы → трекер → дефолты LLM → funnel → медиа/вложения →
ingress), проверки и комментарии прежние; динамика сохранена замыканиями
(`getAdmission`/`getDecisionSettings` — функции, а не снимки: служба бюджета
собирается ниже, `setDecisionSettings` меняет значение без рестарта;
`attachmentsSettings.getConfig()` читается в момент вызова). `orchestrator`,
`processMessage`/`resumeAfterQuestion` (сборка хода), шедулер и движок таймеров,
движок пайплайнов, HTTP-роуты событий и возвращаемый объект зависимостей не
переезжали (шаг 15).

**Декомпозиция (шаг 15, финальный домен):** сборка оркестратора хода — самый
связанный блок контейнера — вынесена в доменный сборщик
`app/orchestrator-services.ts` (`createOrchestratorServices`). Тема одна: это
**один конструктор и его посадка**, поэтому в модуль ушло ровно то, что без
конструктора смысла не имеет: `approvalRegistry` (`ApprovalRegistry`, ADR-106 Ф3
— только в enforced-режиме Authority-слоя, в shadow/выключенном его нет),
снимок метаданных инстанса `instanceMeta` (`InstanceRuntimeMeta` для read-only
тула `synth_info`, без секретов) и сам `orchestrator` (`ChatOrchestrator`) со
всеми зависимостями и колбэками — шов Authority (ADR-106 Ф1/Ф2), сужающий гейт
`canUseSecret` (PROP-145 фаза 5d), персистентные ожидания (ADR-029/ADR-096),
порт и роутер исполнения (ADR-077/PROP-135), бюджеты границы шага (ADR-157),
журнал решений (`scope:'permission'`), тулы обслуживания и сессий
(ADR-091/ADR-092), диагностика сессии, каталог моделей/ACL/модель-группы
(ADR-156), vault-секреты (PROP-145/ADR-151), бюджеты слоя плагинов (ADR-090),
метрики (ADR-094), калибровка токенов (ADR-071), скиллы/команды (ADR-126),
инструкции проекта (ADR-069), decision-слой (ADR-084) и late-bound ссылки
сборки (ADR-089/ADR-051/PROP-141); туда же — boot-восстановление ожиданий
подтверждения после рестарта (ADR-029: best-effort, ошибка не роняет старт, в
деградированном хранилище не выполняется — ADR-098) — 1 824 строки вместо
2 176 (новый модуль — 919), потолки (`scripts/size-budget.json`) обновлены тем
же диффом: `deps.ts` снижен до факта, новый модуль внесён в бюджет. Порядок
остался прежним: сборщик вызывается на месте прежнего блока (после
`secretAuthority`, до контура плагинов), а `processMessage`
(`orchestrator.createProcessMessage()`) по-прежнему собирается в `deps.ts` сразу
после сборщика и передаётся в него геттером; `resumeAfterQuestion` (ADR-155)
остался в `deps.ts`. Динамика сохранена прежними замыканиями: `getProcessMessage`
(обработчик хода объявлен ниже) и `getRequestSessionService` (funnel ADR-089
собирается в шаге 14) читаются в момент вызова — снимок дал бы TDZ; ссылки
`moveServiceRef`/`timerServiceRef` и `automationRuntime` приходят **объектами**
(их поля заполняются ниже по файлу, геттеры читают их в момент хода);
`storageDegraded`-проверки (`pendingApprovals`, `securityAudit`, `diagnostics`,
`maintenance`) и все комментарии — прежние. Явная аннотация
`const orchestrator: ChatOrchestrator` сохранена (замыкания `sessionControl`
читают сам оркестратор — без аннотации вывод типа зацикливается). Шаг 15
закрывает домен сборки хода: в `deps.ts` не осталось выносимых блоков, а то, что
осталось (`processMessage`, `resumeAfterQuestion`, заполнение late-bound ссылок и
возвращаемый объект), — швы композиционного корня, а не домены.

**Декомпозиция (backend, шаг B1):** первый домен managed-контейнера — живые
runtime-политики и egress — вынесен из `backend/src/app/deps.ts` в доменный
сборщик `app/runtime-policies.ts` (`createRuntimePolicies` + `createEgressPolicies`):
живые резолверы секций `settings.json`/PG (`context.defaults`,
`context.stickyNotes`, `ssh.mode`, `background`, `audit`, `permission`,
`attachments`, `context.windowPolicy`, `agents.subagentMaxInputTokens`,
`limits.sessionOpsPerMinute` — приоритет env > runtime > config.yaml > default),
их стартовые `refresh()`, retention-прогон журнала решений (best-effort:
старт инстанса не падает из-за уборки, ADR-092), шов журнала решений
(`scope:'permission'`) и сборщик роллапов аналитики (ADR-102 write-path), а
также egress-контур: живой резолвер политики (ADR-071 §2.3.1), журнал внешних
запросов, глобальная установка `configureEgressRuntime` и его retention-прунер
— 3 428 строк вместо 3 516 (новый модуль — 262), потолок
(`scripts/size-budget.json`) снижен тем же диффом. Порядок остался прежним:
`createRuntimePolicies` вызывается на месте прежнего блока (сразу после
`HookBus`, до сборки `sessionManager` — её опции читают живые дефолты
`context.defaults` и точка персиста `activity` берёт `analytics`), а
`createEgressPolicies` — тоже на прежнем месте (после сида реестра MCP, до
`setNetworkPolicyResolver`); актор записи журнала решений приходит late-bound
замыканием `getSessionOwnerId` (`sessionManager` собирается ниже, ADR-148 —
только метаданные сессии). Четыре живых резолвера вложений, окна контекста и
лимитов ушли во второй сборщик осознанно: они объявлены **между** установкой
egress-рантайма и стартом прунера, и отдельный вынос либо порвал бы блок, либо
сдвинул старт прунера. Проверки `storageDegraded`, `typeof prune`, строки
логов и комментарии — прежние; `BackendDeps`
(`Awaited<ReturnType<typeof createBackendDeps>>`) не менялся.

**Декомпозиция (backend, шаг B2):** MCP-контур вынесен из
`backend/src/app/deps.ts` в доменный сборщик `app/mcp-services.ts`
(`createMcpServices` + второй этап `createMcpAccessServices`): менеджер
соединений (порт словарей для advisory-детекции prompt injection в
описаниях/`instructions`, реестр метрик ADR-094), сид единого реестра
`McpRegistryStore` из `mcp.servers` и его карты — конфиг/origins/trusts/
authors/дефолты и системный мастер-флаг `enabled` (ADR-071 §2.4/§2.5), а
также доступ коннекторов: живой резолвер сетевой политики MCP (§2.3.1,
читается при каждом connect/probe), реестр OAuth-провайдеров с регистрацией
из `oauth.providers`, сервис доступов с журналом операций (ADR-105 Ф3/Ф4)
и источники токена/секрета vault (PROP-145 шаг 2a) — 3 390 строк вместо
3 428 (новый модуль — 182), потолок (`scripts/size-budget.json`) снижен тем
же диффом. Сборщиков два, а не один, по той же причине, что в core: между
блоком менеджера и блоком авторизации стоит сборка egress-политик (шаг B1),
откуда приходит `egressResolver`, — `createMcpAccessServices` вызывается на
её месте и ставит `setNetworkPolicyResolver` там же, где раньше. Скрытые
серверы исполнителя (`setHiddenServers`, PROP-135 D1/D2) остались в `deps.ts`:
они зависят от эффективной секции `execution`, которая разрешается ниже.
Порядок, проверки `...(metrics ? { metrics } : {})` и комментарии — прежние;
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B3):** телеметрия, метрики и журналы исполнений и
политик вынесены из `backend/src/app/deps.ts` в доменный сборщик
`app/telemetry.ts` (`createTelemetry` + второй этап `createCommandPolicyTelemetry`):
метрики вложений (`synth_attachment_*`) и установка их sink-хука, GC осиротевших
вложений по `blob_refs` + `attachments.gcDays` (ADR-115), уборка временных
каталогов медиа-раннера (ADR-115 × ADR-077), доменные коллекторы ADR-094 (шина,
сессии, хранилище с лейблом `backend` и признаком деградации ADR-098, решения,
журнал внешних событий, память) и хуки сервисов (планировщик, webhooks, события,
Authority-слой ADR-106), телеметрия памяти ADR-107, append-only журнал
исполнений `execute_shell`/`sandbox_exec` (PROP-136) и зеркальный чекер команд
(PROP-136b) — 3 310 строк вместо 3 390 (новый модуль — 299), потолок
(`scripts/size-budget.json`) снижен тем же диффом. Сборщиков два: эффективная
секция `security` мёржится в `deps.ts` **ниже** блока метрик (env > runtime >
config.yaml, ADR-023), поэтому чекер строится там же, где раньше, и получает
готовый конфиг. Порядок инициализации, порядок отписок в
`stopMetricsCollectors`, проверки `metrics ? … : undefined` и `storageDegraded`
— прежние; деградация в сборщик приходит и флагом (`storageDegraded`), и
состоянием хранилища (`Boolean(storage.degraded)` в лейбле метрики) — как было;
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B4):** каталог провайдеров/моделей и резолверы
доступа вынесены из `backend/src/app/deps.ts` в доменный сборщик
`app/provider-catalog.ts` (`createProviderCatalog`): снимки реестров
`providerCache`/`modelCache` (их читают и роуты каталога), синхронизация из env
(ADR-038 — **до** заполнения кэшей; в деградации не пишет в фоллбек, ADR-098),
кэш разрешённых ключей провайдеров (PROP-145: env > vault > legacy, стартовый
`refreshAll()`), загрузчики движка (`providerLoader`/`modelLoader`/
`modelWindowLoader`/`modelPriceLoader` и литерал `summarizationConfig`) и все
резолверы по паре «провайдер/модель»: модальности (ADR-115), совместимость
протокола, лимит вывода, доступность провайдера, включённость модели, запись
каталога и ACL (`modelAccessGate` + принципал владельца сессии,
`resolveSessionModelAccessPrincipal`) — 3 092 строки вместо 3 310 (новый модуль —
372), потолок (`scripts/size-budget.json`) снижен тем же диффом.
`ContextOptimizer` осознанно оставлен в `deps.ts` (на прежнем месте, сразу после
сборщика): он получает загрузчики и `resolveModelMaxOutputTokens` из сборщика
тем же ленивым замыканием, а `queueManager.setContextOptimizer` остаётся
швом композиционного корня. Порядок объявлений резолверов внутри `deps.ts`
сократился до деструктуризации, побочных эффектов у них не было; модель-групп
(ADR-156) в managed-контейнере нет — их собирает роут-фабрика над портом
`storageContext.modelGroups`, блока в `deps.ts` не было и он не появился.
Проверки `enabled === false`, `?? 'USD'`, `undefined` вместо «нет записи» и
комментарии — прежние; `BackendDeps` не менялся.

**Декомпозиция (backend, шаг B5):** менеджер сессий и его жизненный цикл вынесены
из `backend/src/app/deps.ts` в доменный сборщик `app/session-lifecycle.ts`
(`createSessionLifecycle`) — по образцу одноимённого модуля core: ядровая шина
хуков (ADR-030, один инстанс для `SessionManager` и оркестратора), сам
`SessionManager` с колбэками — снапшоты `defaultOn` проекта, живые дефолты
`context.defaults`, точка персиста `activity` (ADR-102), системные дефолты сессий
без проекта (MCP из реестра + сид скиллов, ADR-071 §2.4/ADR-126 §11), проверка
живости vault-ссылок при форке (ADR-153 §6) и два шва удаления: снятие
таймеров/будильников (PROP-141) и материализация унаследованной политики в живых
детей (ADR-029/F-P4) с публикацией `session.updated` (инвариант 27) и записью
журнала решений `scope:'permission'`; авто-архивация ephemeral-сессий (ADR-089),
хуки аналитики `activity` (ADR-102, оси `user`/`project` — ADR-148) и retention её
суточных роллапов (ADR-102 §8) — 3 031 строка вместо 3 092 (новый модуль — 262),
потолок (`scripts/size-budget.json`) снижен тем же диффом. Порядок остался
прежним: три ссылки сборки (`timerServiceRef`/`moveServiceRef`/
`sessionDeleteEventBusRef`) отдаются наружу **ссылками** (не снимками —
заполняются ниже по `deps.ts`), а `skillService` приходит геттером
`getSkillService` — late-bound, как прежде замыканием. Два отличия от образца —
осознанные, из managed-контура: (1) создание `HookBus` переехало внутрь сборщика,
поэтому он вызывается **после** `createRuntimePolicies` (шаг B1), а не до неё —
побочных эффектов у конструктора шины нет, а `getSessionOwnerId` политик
по-прежнему читает `sessionManager` лениво (тот же TDZ-паттерн замыкания на
`const`, объявленный ниже); (2) `vaultSecrets` передаётся **условно**
(`...(storageDegraded ? {} : { vaultSecrets })`) — в деградированном хранилище
порт форку не передаётся, как было в backend (в core он передаётся всегда).
`eventBus`/`queueManager`/`questionService`/бюджеты (ADR-157)/MCP-контур и домены
шагов B1–B4 остались в `deps.ts`; `BackendDeps` не менялся.

**Декомпозиция (backend, шаг B6):** фоновые прогоны и уведомления вынесены из
`backend/src/app/deps.ts` в доменный сборщик `app/background-runs.ts`
(`createBackgroundRuns`) — по образцу одноимённого модуля core: реестр фоновых
прогонов PROP-096 (лимиты `background.*` снимком + живой резолвер `getLimits`,
матрица доставки, обход детей на «Стоп» сессии — ADR-111 §detach) с
восстановлением при старте (`recoverOnStart` → durable-записи о потерянных
прогонах ADR-150 п. 3 → добивание осиротевших процессов по pid, PROP-097 ×
ADR-150, best-effort); доставка завершения родителю ADR-111/ADR-113 — один путь,
нотификатор создаётся лениво (`createBackgroundParentNotifier`), признак активного
хода `isBackgroundTurnActive` и корень дерева `resolveRootSession` (глубина ≤ 5,
защита от циклов); возврат остатка steer-очереди ADR-104 × ADR-111/ADR-113;
бюджет автовосстановления ADR-149 (env > runtime > config.yaml > дефолт схемы,
читается один раз при старте) с публикацией в сводки `session.updated` и
`recordRecoveryDenied` — durable-след отказа (ADR-150) — 2 844 строки вместо
3 031 (новый модуль — 359), потолок (`scripts/size-budget.json`) снижен тем же
диффом. Порядок остался прежним: сборщик вызывается на месте прежнего блока
(после шины и очереди, до отложенного boot-восстановления), `processMessage`
приходит геттером `getProcessMessage` (late-bound, как прежде замыкание), а
`resolveRootSession` наружу не деструктурируется — в `deps.ts` он не читался.
Отложенный на 60 с `setTimeout` boot-восстановления (`recoverInterruptedSessions`
→ `planBootRecovery` → `applyBootRecoveryPlan` → `resumeInterruptedTurn` →
автозапуск очередей) и retention-прунеры реестра/логов процессов остались в
`deps.ts` (комментарий про session-маркеры — при них); сборщик `createRuntimePolicies`
(шаг B1) не затронут; `budgetAdmission` контуру не передаётся — блок его не читал.
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B7):** шина событий, очередь сообщений и сервис
вопросов («транспорт хода») вынесены из `backend/src/app/deps.ts` в доменный
сборщик `app/queue-services.ts` (`createQueueServices`) — по образцу одноимённого
модуля core: шина событий инстанса ADR-024/ADR-118; менеджер процессоров очереди
с двумя швами сборки — точка персиста `activity` ADR-102 и допуск по бюджету на
захвате сообщения ADR-157; сервис «вопрос пользователю» `ask_user` (один инстанс
на процесс — его получают и оркестратор, и HTTP-роуты сессий, порт вопросов из
контекста хранения ADR-096, срок ожидания `questions.timeoutMs`) и retention его
терминальных записей — 2 828 строк вместо 2 844 (новый модуль — 164), потолок
(`scripts/size-budget.json`) снижен тем же диффом. Порядок остался прежним:
сборщик вызывается в том же месте, `sessionDeleteEventBusRef.bus = eventBus`
(F-P4) по-прежнему устанавливается в `deps.ts` — сразу после вызова и **до**
первого потребителя шины; допуск по бюджету — late-bound: шов `budgetAdmission`
объявляется и заполняется в `deps.ts` на прежнем месте (служба бюджета остаётся
там же), а сборщик получает геттер `getAdmission` и читает его в момент захвата
сообщения (между вызовом сборщика и объявлением `budgetAdmission` нет ни одного
`await` — TDZ исключён, как прежде замкнутой ссылкой). Одно осознанное отличие от
образца: шва `setMaxAttemptsResolver` в managed-контуре не было (резолвер числа
попыток хода там не настраивался) — он не появился и после выноса, иначе
изменилось бы число ретраев. `createQuestionAnswerContinuation`,
boot-восстановление вопросов (`recoverOnStart` в отложенном boot-восстановлении),
служба бюджета ADR-157 и потребители шины/очереди остались в `deps.ts`.
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B8):** движок пайплайнов вынесен из
`backend/src/app/deps.ts` в доменный сборщик `app/pipeline-services.ts`
(`createPipelineServices`) — по образцу одноимённого модуля core: зависимости прав
шага (`PipelinePermissionDeps`: конфиг прав, детект окружения, журнал решений
`scope:'permission'`), резолвер провайдера шага (та же политика доступа, что у хода:
ACL модели, проектный allowlist, `MODEL_DISABLED`, ADR-101 §4), корень workspace'ов
шагов, хранилище артефактов на blob-портах (ADR-116) и сам движок с исполнителями
шагов и выходами (результат доставляется только каналом ADR-155 п. 2). Сид
встроенных шаблонов (`ensureBuiltinPipelines`) переехал внутрь сборщика: стартовая
запись — часть домена, проверка `!storageDegraded` и логи сохранены дословно. Итог:
2 691 строка вместо 2 828 (новый модуль — 439), потолок `scripts/size-budget.json`
снижен тем же диффом. `ContextOptimizer` и его регистрация в менеджере очереди
остались в `deps.ts` (получают загрузчики провайдера/модели и резолвер лимита вывода
из сборщика). Следствие для переписи: место проводки резолвера шага в managed-контуре
переехало в новый модуль, поэтому `provider-access-census.test.ts` следит за
`backend/src/app/pipeline-services.ts` — сами проверки не ослаблены.
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B9):** автоматизации инстанса — исходящие вебхуки
(ADR-052 этап II), планировщик расписаний (ADR-051) и движок таймеров/будильников
(PROP-141) — вынесены из `backend/src/app/deps.ts` в доменный сборщик
`app/automation-services.ts` по образцу одноимённого модуля core. Два сборщика, а
не один: блоки стоят в разных местах `deps.ts` и вместе собраться не могут —
вебхуки нужны раньше (их сервис и `webhooksConfig` получают роуты подписок), а
шедулер — только после движка пайплайнов (цель расписания `mode:'pipeline'`).
`createWebhookServices` — секция `webhooks` (приходит уже разрешённой схемой),
движок доставок над шиной с метриками ADR-094 и **отдельным** экземпляром
политики `egress.webhooks` (ADR-099: граница доверия не смешивается с tools),
старт только вне деградации хранилища (ADR-098) и retention журнала доставок.
`createSchedulerServices` — тик из `scheduler.tickSec`, предупреждение ADR-097
(`leaderElection=postgres` без advisory-локов backend'а → `AlwaysLeader`),
**общий** `LeaderCoordinator` на шедулер и таймеры (PROP-141: один лок — один
владелец тиков), шедулер с хуком `schedule_fired`, метриками завершённых Job и
прямым запуском прогона для `mode:'pipeline'` (ADR-101), бэкфилл `projectId` до
старта (best-effort) и движок таймеров с доставкой гибридом через `EventIngress`
(ADR-113/ADR-104). Итог: 2 550 строк вместо 2 691 (новый модуль — 477), потолок
`scripts/size-budget.json` снижен тем же диффом. Швы между доменами остались в
`deps.ts` на прежнем месте: `timerServiceRef.service` (ссылка жизненного цикла
сессий, шаг B5) и `automationRuntime.scheduler` (рантайм тулов `schedule_*`), там
же остановки `stopLeader`/`stopTimerService`/`stopScheduler` в объекте
зависимостей. `BackendDeps` не менялся.

**Декомпозиция (backend, шаг B10):** контекст сессии и бюджеты вынесены из
`backend/src/app/deps.ts` в доменный сборщик `app/budget-services.ts` по образцу
одноимённого модуля core: `ContextBuilder` (ADR-070 — файлы контекста портом,
профили для интервью, `{dataDir}/projects`, язык `ru`), метрика отказов приёма
`synth_admission_rejected_total{reason}` (ADR-094), один `BudgetEvaluator` и одна
`BudgetService` на процесс (ADR-157: общий кеш расхода и дельта ходов для HTTP, WS,
cron/таймеров и движка; роллапы аналитики ADR-102 как источник истины — в
деградации fail-closed) и шов `budgetAdmission` (ADR-157 §3) с прежним bypass
`metadata.resumed` (ADR-155). Отличие от core осознанное: **резолвера локального
владельца здесь нет** — managed-контур получает владельца из OIDC, нормализация
«локальный = `local`» (ADR-089/инвариант 19) не применяется (`isLocalOwner` в ACL
каталога — `() => false`), поэтому `budgetService` собирается без переопределения
ролей локального владельца, ровно как прежний блок. Итог: 2 517 строк вместо
2 550 (новый модуль — 204), потолок `scripts/size-budget.json` снижен тем же
диффом. Шов между доменами остался в `deps.ts`: объявление и заполнение
`budgetAdmissionRef` — там же, сразу после вызова сборщика. `BackendDeps` не
менялся.

**Декомпозиция (backend, шаг B11):** перенос сессии между проектами (PROP-141
Часть D, ADR-142) и источники preflight'а архивации (PROP-154 Ф1, ADR-154)
вынесены из `backend/src/app/deps.ts` в доменный сборщик
`app/move-archive-services.ts` по образцу одноимённого модуля core. Обе операции
стоят рядом потому, что спрашивают «что привязано к этому дому» и читают **один**
набор живых ресурсов — реестр фоновых прогонов, таймеры, расписания и терминалы
(порты ADR-096 + сервис терминалов); перенос границу записи дома меняет осознанно
(`effects[]`), архив — замораживает. `moveService` (`SessionMoveService`) получает
те же инстансы, что и раньше (включая `secretTransfer` — ADR-153 §6, спред
`storageDegraded ? {} : …` сохранён дословно) и в деградации хранилища не
собирается (ADR-098). `archiveLookups`/`archiveProjectLookups` — один набор
замыканий из фабрики `sessions/archive-preflight.ts` для сессии и проекта;
`listSessions` пробрасывается как есть (`includeArchived: true` — инвариант 37).
Итог: 2 501 строки вместо 2 517 (новый модуль — 225), потолок
`scripts/size-budget.json` снижен тем же диффом. Шов между доменами остался в
`deps.ts`: заполнение `moveServiceRef.service` — там же, сразу после вызова
сборщика; сами проверки блокеров (`sessionArchiveBlockers`/
`projectArchiveBlockers`/`disableProjectBindings`) и HTTP-роуты не переезжали.
`BackendDeps` не менялся.

**Декомпозиция (backend, шаг B12):** контур плагинов вынесен из
`backend/src/app/deps.ts` в доменный сборщик `app/plugin-services.ts` по образцу
одноимённого модуля core: менеджер процессов транспортов исполнения
(`inline`/`remote`, секреты — `{dataDir}/secrets` + vault, PROP-145 фаза 5c),
сервис эмбеддингов фасада (`facade.embed` — только через `GatewayProvider`, то есть
с guard'ами, обфускацией, rate-limit, аудитом и embedding-фазой фильтров,
инвариант 3/ADR-036) и рантайм установки/активации (реестры — те же экземпляры, что
у оркестратора, порты памяти scoped — PROP-047 §2.1, `memoryEvents: eventBus` —
инвариант 27 реестра и событий, телеметрия recall — ADR-107). Эффективный конфиг
слоя (`mergePluginsConfig`) остался в `deps.ts`: его бюджеты нужны композеру и
реестру фильтров ещё при сборке оркестратора, поэтому в сборщик приходит готовый
снимок. Гибрид-специфика managed-контура сохранена как есть: серверная политика
плагинов не заводится в композиционном корне (в core — `getServerPluginPolicy`),
её читает граница HTTP (`resolvePluginServerPolicy` из `pluginRuntime.config` в
`app.ts`/`mount-routes.ts`) — ключа `serverPolicy` в объекте рантайма не было и
нет. Итог: 2 436 строк вместо 2 501 (новый модуль — 276), потолок
`scripts/size-budget.json` снижен тем же диффом. `BackendDeps` не менялся.

**Декомпозиция (backend, шаг B13):** событийный контур и ingress вынесены из
`backend/src/app/deps.ts` в доменный сборщик `app/event-ingress.ts` по образцу
одноимённого модуля core: настройки раздела «События» (`mergeEventsConfig` поверх
runtime-настроек, ADR-089 Блок 3; `getEventsSettings`/`setEventsSettings` — тот же
живой снимок для `onEventsChange`), `EventRouter` с четырьмя правилами в прежнем
порядке приоритета (cron — ADR-051, таймеры — PROP-141 Часть B, проектные правила,
decision-маршрутизация — ADR-084 × ADR-089), retention журнала событий (Блок 2),
резолверы `agentTemplate` и внешней идентичности (`createExternalIdentityResolver`),
`PipelineTracker` (ADR-100), дефолты LLM инстанса, единый funnel создания сессии
(`RequestSessionService`, инвариант 15) с публикацией `session.created`
(инвариант 18), медиа-раннер/миниатюры/сервис вложений (ADR-115 × ADR-077) и
`EventIngress` (Этап 6). Managed-специфика сохранена дословно: `onSessionMaterialized`
подписывает владельца через `EventHub` (`subscribeToSession`) — хаб создаётся в этом
же модуле и отдаётся наружу (его получают движок пайплайнов и объект зависимостей);
`localUserId: 'local'` резолверу идентичности **не передаётся** (в managed владелец из
OIDC, инвариант 19 — паритет со standalone; ключа не было и нет). Живые
decision-настройки приходят геттером `getDecisionSettings` (меняются
`live.setDecision`), `getAdmission` в событийный путь managed-контура не
передавался и не появился — перенос дословный, поведение не меняется.
Итог: 2 235 строк вместо 2 436 (новый модуль — 561, ниже порога 800), потолок
`scripts/size-budget.json` снижен тем же диффом. Новый модуль > 800 строк не
превышает, поэтому в бюджет не вносился. `processMessage`/`resumeAfterQuestion`,
boot-восстановление и возвращаемый объект зависимостей остались в `deps.ts` (швы
композиционного корня); `BackendDeps` не менялся.

**Декомпозиция (backend, шаг B14, финальный):** сборка оркестратора хода вынесена
из `backend/src/app/deps.ts` в доменный сборщик `app/orchestrator-services.ts`
(`createOrchestratorServices`) по образцу одноимённого модуля core: реестр
подтверждений (`ApprovalRegistry`, только в enforced-режиме Authority-слоя —
ADR-106 Ф3), снимок метаданных инстанса для `synth_info` (`InstanceRuntimeMeta`,
Workstream A1), планировщик обращений к провайдерам (`ProviderLoadRegistry`, п. 9 —
в core приходит **входом**: там у него есть второй потребитель, в managed-профиле
второго нет, поэтому создаётся внутри, ровно на прежнем месте порядка),
`ChatOrchestrator` со всеми зависимостями (Authority-шов, сужающий гейт
`canUseSecret`, порты/роутер исполнения, бюджеты ADR-157, журнал решений,
тулы обслуживания ADR-091/ADR-092, диагностика сессии, каталог моделей/ACL,
секреты vault ADR-151, скиллы/команды ADR-126, инструкции ADR-069, decision-слой
ADR-084) и boot-восстановление ожиданий подтверждения (ADR-029, best-effort, вне
деградации — ADR-098). Гибрид-специфика managed-контура сохранена как есть:
резолвера локального владельца и клиента удалённого backend (`getRemoteClient`)
в сборке нет — владелец приходит из OIDC; Authority-слой и сужающий гейт остались
в `deps.ts` (их же получают возвращаемый объект и HTTP-граница), а `decisionConfig`
приходит снимком (live-патч — через `live.setDecision` в `deps.ts`). Late-bound:
`getProcessMessage` (`orchestrator.createProcessMessage()` собирается сразу после
сборщика) и `getRequestSessionService` (funnel шага B13) — геттерами. Итог: 1 875
строк вместо 2 235 (новый модуль — 923, внесён в бюджет — как и core-аналог),
потолок `scripts/size-budget.json` снижен тем же диффом. `processMessage`,
`resumeAfterQuestion`, boot-восстановление сессий и возвращаемый объект остались
в `deps.ts` (швы композиционного корня); `BackendDeps` не менялся.

**Итог backend-волны:** `createBackendDeps` 3 516 → 1 875 строк за 14 шагов
(B1–B14), каждый — отдельный коммит с построчной сверкой переноса.

**Декомпозиция (сессии, шаг S1):** вопросы сессии (`GET /:id/questions`,
`POST /:id/questions/:qid/answer|cancel`) вынесены из
`core/src/server/routes/sessions.ts` в под-фабрику `routes/sessions-questions.ts`
(`createSessionQuestionsRoutes`), которая монтируется **внутрь** той же
фабрики на прежнем месте (`app.route('/', …)`): пути, scope-гейты
(`sessions:read`/`sessions:prompt`), форвард гибрида (`remote:`-сессии), коды
ответов и порядок регистрации роутов не менялись. Зависимости переданы узким
явным объектом `SessionQuestionsRoutesDeps` (`requireAuth`, `scope`,
`forwardRemoteSession`, `questionService`, `resumeAfterQuestion`,
`resolveUserId`) — не замыканием на десятки переменных фабрики; тип шва
форварда объявлен один раз (`SessionRemoteForward` в `routes/remote-forward.ts`).
Паттерн отличен от доменных сборщиков `app/*.ts`: здесь выносится
**регистрация роутов**, а не создание зависимостей. 6 596 строк вместо 6 783
(новый модуль — 274 строки, под порогом бюджета), потолок
`scripts/size-budget.json` снижен тем же диффом; перепись публикаций
(`events/publish-census.test.ts`) переведена на новый файл и имя фабрики.

**Декомпозиция (сессии, шаг S2):** заметки сессии (`GET /:id/notes`,
`POST /:id/notes`, `PATCH|DELETE /:id/notes/:noteId`) вынесены в под-фабрику
`routes/sessions-notes.ts` (`createSessionNotesRoutes`) — тем же способом
(монтирование внутрь на прежнем месте): пути, коды (`409 LIMIT_EXCEEDED`,
`400 VALIDATION_ERROR`), события `context.sticky_note_added|updated|deleted`,
точечные мутации `mutateHistory` с `touchUpdatedAt:false` и форвард гибрида
не менялись. Узкий интерфейс `SessionNotesRoutesDeps` (`requireAuth`,
`forwardRemoteSession`, `sessionManager`, `eventBus`, тексты группы заметок
`SessionNotesRouteMessages`, `getStickyNoteLimits`) — в модуль уехал и
дефолт лимитов `50/2000` (его единственный потребитель). 6 473 строки вместо
6 596 (новый модуль — 222), потолок снижен тем же диффом; перепись публикаций
переведена на новый файл и имя фабрики.

**Декомпозиция (сессии, шаг S3):** ссылки на сессии (`GET /:id/references`,
`POST /:id/references`, `DELETE /:id/references/:refSid`) и слияние истории
(`POST /:id/messages/merge`) вынесены в под-фабрику
`routes/sessions-references.ts` (`createSessionReferencesRoutes`) — тем же
способом (монтирование внутрь на прежнем месте): пути, коды (`400
VALIDATION_ERROR`, `404 NOT_FOUND`, `204`), события
`session.reference.added|removed`/`session.messages.merged`, форвард гибрида и
цепочка `mergeMiddleware` не менялись. Ключевое: проверка доступа к
**источнику** копирования (`source_session_id` в теле, инвариант 32) осталась
на прежнем месте — шов `ensureSourceSessionAccess` собран фабрикой сессий
(там живут `canAccessSession`, `resolveElevated`, `messages.forbidden`) и
передан в модуль явным параметром, поэтому правило чтения источника не
разъехалось с `GET /:id`. Узкий интерфейс `SessionReferencesRoutesDeps`
(`requireAuth`, `chainMiddleware`, `mergeMiddleware`, `forwardRemoteSession`,
`sessionManager`, `eventBus`, тексты группы `SessionReferencesRouteMessages`,
`ensureSourceSessionAccess`, `resolveUserId`, `registerAttachmentRefs`,
`blobRefs` — ADR-115). 6 352 строки вместо 6 473 (новый модуль — 261), потолок
снижен тем же диффом; перепись публикаций переведена на новый файл и имя
фабрики.

**Декомпозиция (сессии, шаг S4):** жизненный цикл сессии (`POST /:id/fork`,
`POST /:id/archive`, `POST /:id/unarchive`, `POST /:id/complete`,
`POST /:id/pin`) вынесен в под-фабрику `routes/sessions-lifecycle.ts`
(`createSessionLifecycleRoutes`) — тем же способом (монтирование внутрь на
прежнем месте): пути, коды (`409 ARCHIVE_BLOCKED`, `409 SESSION_NOT_COMPLETABLE`,
`409 PROJECT_ARCHIVED`, `503`), цепочка `forkMiddleware`, форвард гибрида и
события не менялись. Инварианты ADR-154 держатся дословно: служебные метки
(архив/разархивация/«завершена») не двигают `updated_at` (`touchUpdatedAt:false`),
закреп публикуется в **личный** канал (`user_settings.updated`), сводка —
через `publishSessionSummary`. Вместе с роутами уехали их единственные швы —
«право на управление» (`requireSessionManage`: владелец сессии или сквозной
`ADMIN`/`LEAD` через `resolveElevated`) и запрет форка/разархивации в архивном
проекте (`ensureSessionProjectNotArchived` → `409 PROJECT_ARCHIVED`). Узкий
интерфейс `SessionLifecycleRoutesDeps` (`requireAuth`, `chainMiddleware`,
`forkMiddleware`, `forwardRemoteSession`, `sessionManager`, `eventBus`,
`agentRegistry`, тексты группы `SessionLifecycleRouteMessages`,
`resolveUserId`, `resolveElevated`, `archivePreflight`, `userSettings`,
`forkWithOwner`, `resolveOwner`, `onSessionForked`, `contextOptimizer`,
`registerAttachmentRefs`/`blobRefs` — ADR-115, `hasRemoteGetter`, `projectStore`).
6 148 строк вместо 6 352 (новый модуль — 367), `sessions.ts` впервые ниже
исторического минимума S1; потолок снижен тем же диффом; перепись публикаций
переведена на новый файл и имя фабрики.

**Декомпозиция (сессии, шаг S5):** оптимизация контекста (ADR-119:
`GET|PATCH /:id/optimization`, `POST /:id/optimization/check`,
`POST /:id/optimization/cancel-summarization`) вынесена в под-фабрику
`routes/sessions-optimization.ts` (`createSessionOptimizationRoutes`) — тем же
способом (монтирование внутрь на прежнем месте): пути, коды (`502
REMOTE_UNAVAILABLE`, `404 NOT_FOUND`), DTO вкладки
(`buildSessionOptimizationPayload` уехал с роутами — его единственный
потребитель), `mutateMeta` с `touchUpdatedAt:false` и публикации
`session.updated` (в т.ч. короткая форма при отмене суммаризации) не менялись.
Осознанное отличие от S1–S4: гибридный провод у этой группы **свой** — ветки
смотрят на `getRemoteClient` напрямую (`hasRemoteGetter`/`resolveClient` —
зеркало помощников фабрики, как в `routes/fs.ts`/`routes/messages.ts`), а не на
`SessionRemoteForward`: набор методов клиента и форма ответа
(`updateSessionOptimization` с телом, `toRemote` на ответе) отличаются от
панельных, и перевод на общий шов изменил бы тела роутов. Узкий интерфейс
`SessionOptimizationRoutesDeps` (`requireAuth`, `sessionManager`, `eventBus`,
`agentRegistry`, тексты группы `SessionOptimizationRouteMessages`,
`contextOptimizer`, `getRemoteClient`). 5 981 строка вместо 6 148 (новый
модуль — 292), потолок снижен тем же диффом; перепись публикаций переведена на
новый файл и имя фабрики.

**Декомпозиция (сессии, шаг S6):** подтверждения прав в сессии (ADR-029,
ADR-106 Ф3, ADR-155 аддендум B2: `POST /:id/permissions/:approvalId`,
`GET /:id/permissions`) вынесены в под-фабрику `routes/sessions-permissions.ts`
(`createSessionPermissionsRoutes`) — тем же способом (монтирование внутрь на
прежнем месте): пути, коды (`400 VALIDATION_ERROR`, `403 APPROVAL_DENIED`,
`409 APPROVAL_NOT_REPLAYABLE`, `500 APPROVAL_NOT_RECORDED`, `502
REMOTE_UNAVAILABLE`), payload'ы `permission.replied`/`permission.hold` и DTO
ожиданий (`toPendingPermissionDto` уехал с роутами — его единственный
потребитель) не менялись. Инвариант решения сохранён: ответ пользователя
принимает **только** реестр (`ApprovalRegistry.claim`) — повторный ответ
отклоняется реестром, `hold` его не трогает; реестр не задан (Authority
выключен/в shadow) — прежнее поведение по факту доступа к сессии. Узкий
интерфейс `SessionPermissionsRoutesDeps` (`requireAuth`, `scope`,
`forwardRemoteSession`, `sessionManager`, `eventBus`, `orchestrator`, тексты
группы `SessionPermissionsRouteMessages`, `resolvePermissionResponder`,
`approvalRegistry`, `getRemoteClient` — у `POST` свой провод: ответ удалённой
стороны возвращается как есть). Тексты `permissionNotReplayable`/
`permissionNotRecorded` разрешаются при проводке (`opts.messages` уже слит с
`DEFAULT_MESSAGES`), поэтому в модуле они обязательны — фоллбек переехал в одну
точку, поведение то же. 5 674 строки вместо 5 981 (новый модуль — 476),
потолок снижен тем же диффом; переписи переведены на новый файл и имя фабрики:
публикаций (`publish-census`) и мест принятия решений
(`backend/src/app/approval-ws.test.ts`, `DECISION_POINTS`).

**Декомпозиция (сессии, шаг S7):** сжатие контекста (ADR-119/ADR-157:
`POST /:id/summarize`, `POST /:id/context/compact`) вынесено в под-фабрику
`routes/sessions-compact.ts` (`createSessionCompactRoutes`) — тем же способом
(монтирование внутрь на прежнем месте): пути, коды (`400
INVALID_REQUEST`/`VALIDATION_ERROR`, `404 NOT_FOUND`, `429
BUDGET_EXHAUSTED`/`QUEUE_FULL`, `500 INTERNAL_ERROR`, `502
REMOTE_UNAVAILABLE`), формы ответов (`{status:'enqueued', stream_id}`,
`{compressed, before_tokens?, after_tokens?, reason?}`) и гибридные ветки не
менялись. Поведение дословно прежнее: суммаризация кладёт в очередь служебное
сообщение (`metadata.type:'summarization_request'`, `reason:'manual'`, профиль
`mode`) через `enqueueUserMessage` с принципалом инициатора (ADR-106 Ф4) и
снимком групп (ADR-140 Ф2), шаг сжатия в ленте и обработка
`finish_reason: length` остаются в движке; компактизация идёт поверх
`orchestrator.compactSessionContext` (тот же `forceCompression`, что у
overflow-восстановления) без сообщения и хода; оба пути спрашивают шов бюджета
до траты токенов. Узкий интерфейс `SessionCompactRoutesDeps` (`requireAuth`,
`scope`, `chainMiddleware`, `forwardRemoteSession`, `sessionManager`,
`eventBus`, `queueManager`, `processMessage`, `orchestrator`, тексты группы
`SessionCompactRouteMessages`, `contextOptimizer`, `budgetAdmission`,
`resolveAuthor`, `resolveUserId`, `resolveUserGroups`, `getRemoteClient` — у
`summarize` свой провод: профиль сжатия уезжает аргументом клиента).
5 553 строки вместо 5 674 (новый модуль — 312), потолок снижен тем же диффом;
перепись публикаций переведена на новый файл и имя фабрики (`session-updated`
в этих путях не публикуется — списки не менялись).

**Декомпозиция (сессии, шаг S8):** фоновые действия и восстановление
(ADR-111 §detach, ADR-149, ADR-155: `POST /:id/background`,
`POST /:id/resume-subagent`, `POST /:id/recovery/retry`) вынесены в под-фабрику
`routes/sessions-recovery.ts` (`createSessionRecoveryRoutes`) — тем же способом
(монтирование внутрь на прежнем месте): пути, коды (`202` с
`{status:'started'|'resumed'|'retried'|'queued'}`, `200
{status:'nothing_to_resume'}`, `400 DETACH_UNSUPPORTED`/`VALIDATION_ERROR`, `404
NOT_FOUND`, `409 LOCKED`, коды `SubagentResumeError`, `500 INTERNAL_ERROR`) и
гибридные ветки не менялись. Логика дословная: detach односторонний и
fail-closed для `remote:`-сессии (живого хэндла прогона нет); «Продолжить» и
«Повторить» — внутренние адаптеры транспорта к единому шву
`sessions/continue-work.ts` (`intent:'continue'`/`'retry'`), своих правил
продолжения у роутов нет (иначе кнопки расходились бы); доигрывание открытых
`task`-вызовов — `orchestrator.replayOpenTaskCalls` (ADR-155 п. 4/6), занятость
для «Повторить» проверяется до сброса бюджета (`409 LOCKED`). Узкий интерфейс
`SessionRecoveryRoutesDeps` (`requireAuth`, `scope`, `forwardRemoteSession`,
`sessionManager`, `eventBus`, `queueManager`, `processMessage`, `orchestrator`,
тексты группы `SessionRecoveryRouteMessages`, `isTurnActive` — помощник «ход
идёт» передан из фабрики, копии правила нет, `getRemoteClient`).
`SubagentResumeBody`/`parseSubagentResumeBody` уехали с роутами (внешних
потребителей нет). 5 289 строк вместо 5 553 (новый модуль — 434), потолок
снижен тем же диффом; перепись публикаций переведена на новый файл и имя
фабрики.

**Декомпозиция (сессии, шаг S9):** история сообщений сессии и durable-метки
просмотра (`GET /:id/messages`, `GET /:id/messages/:messageId`, `POST /:id/clear`
и `POST /:id/view`, `POST /:id/dismiss-error`) вынесены в под-фабрики
`routes/sessions-messages.ts` (`createSessionMessagesRoutes` и
`createSessionViewStateRoutes`) — тем же способом (монтирование внутрь на
прежнем месте): пути, коды (`400 VALIDATION_ERROR`, `404
NOT_FOUND`/`MESSAGE_NOT_FOUND`, `502 REMOTE_UNAVAILABLE`), DTO и гибридные ветки
не менялись. Поведение дословное: **пагинация истории** — ADR-148 этап 2
(`limit` 200/500, непрозрачный курсор `before`, страница операцией порта
`getMessagesPage`, а не нарезкой полного документа), ремонт
незафинализированного черновика остаётся **узким** (`isStaleStreamingDraft` —
полный документ читается только если черновик попал в отданную страницу и
активного стрима нет); **view-state-метки** пишутся точечной мутацией меты с
`touchUpdatedAt:false` — служебная отметка чтения не двигает `updated_at` и
разрешена в архивной сессии (PROP-154 Ф1, whitelist `allowArchivedWrite` и
`forceReadAccess` остались в `server/session-access-guard.ts` — вид доступа
`read` по-прежнему решает граница, инвариант 16). Осознанное отличие от S1–S8:
модуль даёт **две** под-фабрики, потому что между группами в `sessions.ts`
стоит `POST /:id/abort` (свой шаг волны) — общая фабрика сдвинула бы порядок
регистрации роутов, а два монтирования сохраняют его дословно (проверено
скриптом развёртки `app.route('/', …)` в список «метод + путь»: 58 маршрутов,
0 расхождений). Узкие интерфейсы `SessionMessagesRoutesDeps` (`requireAuth`,
`scope`, `forwardRemoteSession`, `sessionManager`, `eventBus`, `agentRegistry`,
тексты группы `SessionMessagesRouteMessages`, `resolveCanRevealSecrets` —
правило раскрытия секретов одно на чтение сессии и историю, `contextOptimizer`,
`getRemoteClient` — у списка свой провод: `getSessionMessages` + локальная
нарезка) и `SessionViewStateRoutesDeps` (`requireAuth`, `scope`,
`forwardRemoteSession`, `sessionManager`, `eventBus`, `agentRegistry`, текст
`SessionViewStateRouteMessages`, `hasRemoteGetter`). Вместе с роутами уехали их
единственные потребители: `DEFAULT_MESSAGES_LIMIT`/`MAX_MESSAGES_LIMIT` и
`isStaleStreamingDraft`. 5 012 строк вместо 5 289 (новый модуль — 508, под
порогом бюджета), потолок снижен тем же диффом; переписи переведены на новый
файл и имена фабрик: публикаций (`publish-census` — `clear`/`view`/
`dismiss-error`) и `session.updated` (`session-updated-census`).

**Декомпозиция (сессии, шаг S10):** приём сообщения сессии (`POST /:id/prompt`,
~975 строк тела) вынесен в под-фабрику `routes/sessions-prompt.ts`
(`createSessionPromptRoutes`) — тем же способом (монтирование внутрь на прежнем
месте). **Дословность** (сверка построчным `diff`): единственные три
расхождения — обращение к обёрткам в цепочке
(`chainMiddleware([deps.requireAuth, deps.scope('sessions:prompt'),
...promptMiddleware])` вместо имён локальных переменных фабрики: состав и
порядок те же) и две ссылки `opts.resolveSecretRoles`/`opts.canEditProject` →
`deps.resolveSecretRoles`/`deps.canEditProject` (те же значения, другое имя
поля). Поведение дословно: контракт приёма `202 {messageId, mode, position}`
(+ снимок `message`), гибридные ветки (202/4xx/старый сервер), идемпотентность
по клиентскому `messageId` (`isMessageAccepted`), проверки
`PROVIDER_DISABLED`/`MODEL_DISABLED`/`MODEL_NOT_IN_CATALOG`/ACL
(`ensureModelAccess`)/`MODEL_GROUP_EXHAUSTED`, `@user`-граница (ADR-126 §2),
`@file`, `#`-сниппеты, ссылки на секреты `&имя` (ADR-126 §6/ADR-153 §2),
контекст терминала (PROP-132), предохранитель окна и `allowOverContext`,
вложения с квотами и учётом `blob_refs`, очередь (`enqueueUserMessage` с
автостартом процессора, `enqueueSteerMessage` для steer/interrupt, бюджет
ADR-157) и авто-detach ADR-111. Хелперы поделены по потребителям: **уехали** —
`resolveSessionAgentDefinition`, `resolveSessionUserMentions` (тип параметра
сужен до двух сторов), `normalizeClientMessageId`, `isMessageAccepted`,
`normalizeAttachmentPaths`, `dropTerminalContextFromSteer`,
`dropTerminalContextFromHistory` (реэкспорт из `routes/sessions.ts` — импорт
тестов не менялся); **переданы через `...RoutesDeps`** — `chainMiddleware`,
`resolveCanRevealSecrets`, `ensureModelAccess`, `isTurnActive`,
`detachBlockingRuns`, `resolveSessionWorkspace`/`resolveProjectWorkspaceOnly`,
`resolveAttachmentConfig`/`attachmentService`, `registerAttachmentRefs`
(у каждого есть другие потребители в фабрике либо замыкание на её локальное
состояние; копий правил не заводилось). 3 899 строк вместо 5 012 (новый
модуль — 1 524: тело роута, его тексты и узкий контракт зависимостей; внесён
в бюджет `scripts/size-budget.json`), потолок `sessions.ts` снижен тем же
диффом; переписи переведены на новый файл и имя фабрики (публикаций и
`session.updated`).

**Декомпозиция (сессии, шаг S11):** CRUD сессии, сводки и «Стоп» (`GET /`,
`POST /`, `GET /:id`, `PATCH /:id`, `DELETE /:id`, `GET /:id/status|prompt|
memory|stats`, `POST /:id/abort` — ~1 390 строк тел) вынесены в под-фабрики
`routes/sessions-crud.ts`. **Четыре фабрики, а не одна:** группы роутов в файле
разделены другими монтированиями (`optimization`, `notes`, `prompt`, `messages`),
и порядок регистрации обязан совпасть с прежним — `createSessionCrudRoutes`
(`GET /`, `POST /`, `GET/PATCH/DELETE /:id`), `createSessionSummaryRoutes`
(`status`/`prompt`/`memory`), `createSessionStatsRoutes` (`stats`),
`createSessionAbortRoutes` (`abort`); проверено разворотом `app.route('/', …)` в
список «метод + путь» — последовательность из 59 маршрутов совпала с baseline
построчно. **Дословность** (сверка построчным `diff`): расхождения только
механические — `auth.requireAuth` → `requireAuth` (auth-контракт передан полем
`…RoutesDeps`), `opts.<hook>` → `<hook>` (пять EventHub/видимости-хуков
переданы полями зависимостей), `deps.eventBus`/`deps.orchestrator.…` →
`eventBus`/`orchestrator.…` (деструктуризация фабрики), `pendingApprovalCounts()`
→ `pendingApprovalCounts(orchestrator)` (хелпер стал модульной функцией — правило
одно с `GET /:id/status`). Поведение дословно: проекция `allowedProjects` до RBAC
и до порта (ADR-052), проверки `parentId`/`projectId` из тела (инвариант 32:
`ensureParentAccess`/`ensureProjectEditAccess`), создание через funnel
`RequestSessionService` + `session.created` (инварианты 15/18), security-поля
`PATCH` за route-level guard'ом `session-security-fields-guard.ts` (инвариант 33,
«эхо» неизменённого поля не 403), перенос через `SessionMoveService` (ADR-142,
`409` на живые ресурсы, согласие даёт только человек), worktree-привязка ADR-114,
журнал `scope:'permission'` (`revoke`/`allow`, актор — запросивший), порядок
публикаций `renamed → updated → moved → worktree.updated`, сводки без истории
(`SUMMARY_SERIALIZE_OPTS`, ADR-148), «Стоп» через общий шов
`sessions/turn-abort.ts` с ответом `202` сразу (`Perf P3`). Хелперы поделены по
потребителям: **уехали** `invalidMetaMessage`, `parseMoveConsent`,
`revokedAllowRules`/`addedAllowRules` (+типы и `rulesOfPermission`),
`resolveWorktreeBinding`, `resolveSessionProfileCeilings`/`intersectCeilings`,
`filterByProject`, `listPage`, `LIST_SERIALIZE_OPTS`, `pendingApprovalCounts`
(реэкспорт из `routes/sessions.ts` — импорты тестов и константы фабрики не
менялись); **переданы через `…RoutesDeps`** `serializeForReader`,
`ensureParentAccess`, `ensureProjectEditAccess`, `ensureModelAccess`,
`ensureProjectLlmConstraints`, `sessionSecurityFieldsGuard`/`sessionModeGuard`
(у каждого есть другие потребители в фабрике). 2 287 строк вместо 3 899 (новый
модуль — 2 130, внесён в бюджет `scripts/size-budget.json`), потолок `sessions.ts`
снижен тем же диффом; переписи переведены на новый файл и имена фабрик:
публикаций (`publish-census`), `session.updated` (`session-updated-census`) и
проектной проекции service-key (`service-projection-census`).

**Декомпозиция (сессии, шаг S12):** MCP-скоуп сессии (`GET/PUT /:id/mcp`),
карта обфускации (`GET /:id/secrets`) и дерево (`GET /:id/children`,
`GET /:id/tree`) вынесены в под-фабрики `routes/sessions-scope.ts`
(`createSessionScopeRoutes` — mcp+secrets, `createSessionTreeRoutes` —
children+tree: группы разделены монтированием `compact`/`lifecycle`, порядок
регистрации сохранён и сверен разворотом в список «метод + путь»). **Дословность**
(сверка построчным `diff`): единственное расхождение — `auth.requireAuth` →
`requireAuth` (auth-контракт передан полем `…RoutesDeps`). Поведение дословно:
две привилегии карты обфускации (инвариант 36 — маски владельцу/`ADMIN`/
`AUDITOR`, значения только владельцу/`ADMIN` по `?with_secrets=1`, форма ответа —
общий шов `server/session-secrets.ts`; ADR-151, аудит F-4), MCP-скоуп через
`orchestrator.resolveMcpServers` с точечной правкой `settings.mcpServers`/
`mcpDisabledServers` (`mutateMeta`) и публикацией сводки `session.updated`
(инвариант 27; `mcpToolSettings` — security-поле, инвариант 33: в managed
backend собственный `/:id/mcp` регистрируется раньше и сохраняет политику
владелец|ADMIN), дети — `serializeForReader` (у каждого своя привилегия
раскрытия, ADR-036), дерево — сырые сессии с вычищенными значениями
(`redactSessionSecretValues`), гибрид — форвард с нормализацией id в `remote:`
(инвариант 7). 2 113 строк вместо 2 287 (новый модуль — 360, под порогом
бюджета), потолок `sessions.ts` снижен тем же диффом; переписи обновлены
(`publish-census` — `PUT /:id/mcp`, `session-updated-census` — новый файл,
`routes/sessions.ts` из списка публикующих снят: в самой фабрике публикаций
документа больше нет).

**Декомпозиция (сессии, шаг S13):** модуль шага S11 `routes/sessions-crud.ts`
(2 130 строк — выше порога бюджета) разделён по нормам размера на три файла по
уже сложившимся под-фабрикам: `routes/sessions-crud.ts` (`createSessionCrudRoutes`:
`GET /`, `POST /`, `GET /:id`, `PATCH /:id`, `DELETE /:id` — 1 736),
`routes/sessions-summary.ts` (`createSessionSummaryRoutes`:
`GET /:id/status|prompt|memory` + `createSessionStatsRoutes`: `GET /:id/stats` —
323; две фабрики в одном файле: суммарно заметно ниже порога) и
`routes/sessions-abort.ts` (`createSessionAbortRoutes`: `POST /:id/abort` — 123).
**Монтирования не сдвинуты:** в `sessions.ts` те же четыре `app.route('/', …)` на
tех же местах (группы разделены `optimization`/`scope`/`notes`/`prompt`/`messages`),
сам `sessions.ts` остался 2 113; проверено разворотом `app.route('/', …)` в список
«метод + путь» — 133 позиции совпали с baseline построчно (`diff` пуст).
**Дословность** (сверка построчным `diff`): тела всех четырёх фабрик (1 276 + 214
+ 36 + 84) и блок хелперов (217) перенесены **посимвольно**; расхождения только
механические и перечислены целиком: (1) шапка модуля переписана на три; (2)
импорты переразложены по потребителям (у `sessions-crud.ts` сняты
`createResolveAuthorName`/`ProfileStore`/`computeSessionStats`/
`toRemoteSessionMemory`/`MEMORY_NAMESPACE`/`MemoryFactRepository`/
`MemoryIndexRepository`/`abortSessionTurn`/`AnalyticsRecorder`/`sessionAxes` —
их потребители уехали); (3) `interface SessionRoutesCommonDeps` →
`export interface` (общий минимум зависимостей группы, его импортируют сводки и
«Стоп» **как тип** — значения не берут, цикла нет); (4) две одинаковые инлайн-
сигнатуры `forwardRemoteSession` в `SessionSummaryRoutesDeps`/
`SessionStatsRoutesDeps` заменены каноническим типом-швом `SessionRemoteForward`
(`routes/remote-forward.ts`, объявлен именно как «один шов на все группы роутов
сессий») — копии правила больше нет. Общие хелперы не дублируются: у
`pendingApprovalCounts`/`pendingApprovalCount`, `filterByProject`, `listPage`,
`LIST_SERIALIZE_OPTS`, `invalidMetaMessage`, `parseMoveConsent`,
`revokedAllowRules`/`addedAllowRules` (+типы), `resolveWorktreeBinding`,
`resolveSessionProfileCeilings`/`intersectCeilings` единственные потребители —
CRUD-маршруты, поэтому они остались там; ни один хелпер не понадобился сводкам
или «Стопу» (у них свои швы: `checkServiceProjectProjection`,
`createResolveAuthorName`, `abortSessionTurn`, `sessionAxes`), так что в
`sessions.ts` ничего не переехало. Реэкспорты (`revokedAllowRules`/
`addedAllowRules`, `DEFAULT_SESSIONS_LIMIT`/`MAX_SESSIONS_LIMIT`/
`NO_PROJECT_FILTER`, `dropTerminalContextFromHistory`) сохранены — импорты
тестов и фабрики не менялись; `index.ts` не расширялся. Потолок
`sessions-crud.ts` снижен тем же диффом (2 130 → 1 736), новые файлы под порогом
(800) и в бюджет не вносились; перепись публикаций переведена на новый файл и
имя фабрики для «Стопа» (`publish-census`), `session-updated-census` и
`service-projection-census` не менялись (публикация сводки осталась в
`sessions-crud.ts`; новые файлы проектный id из query не читают).

**Декомпозиция (сессии, шаг S14):** модуль шага S11 `routes/sessions-crud.ts`
(1 736 строк — выше порога бюджета) разделён по нормам размера на под-фабрики по
фактическим размерам блоков: `routes/sessions-list.ts` (`createSessionListRoutes`:
`GET /`, константы пагинации, `filterByProject`/`listPage`/`LIST_SERIALIZE_OPTS` — 308),
`routes/sessions-create.ts` (`createSessionCreateRoutes`: `POST /`, `invalidMetaMessage` — 271),
`routes/sessions-item.ts` (`createSessionItemRoutes`: `GET /:id` + `createSessionDeleteRoutes`:
`DELETE /:id` — 195; две фабрики в одном файле: вместе заметно ниже порога, а монтируются
они раздельно) и `routes/sessions-update.ts` (`createSessionUpdateRoutes`:
`PATCH /:id` — 687). Обработчик `PATCH /:id` (708 строк тела) сам по себе больше порога,
поэтому его шаги вынесены в `routes/sessions-update-steps.ts` (478): «архив — read-only,
кроме переноса» (PROP-154), проект-цель переноса (инвариант 32), каталоги и потолки
профилей (PROP-135/ADR-135), пересчёт кэша занятости контекста (ADR-119/ADR-148), журнал
allow-правил (инвариант 34), плюс разбор `move_consent` и резолв привязки к worktree
(ADR-114). Таблицы allow-правил — `routes/sessions-permission-rules.ts` (116; их читают
тесты через реэкспорт `sessions.ts`), общий минимум зависимостей группы и счётчики
подтверждений (`pendingApprovalCounts`/`pendingApprovalCount` — два потребителя: список и
`GET /:id`) — `routes/sessions-common.ts` (103; туда же переехали `SessionRoutesCommonDeps`/
`SessionCrudRouteMessages`/`SerializeSessionForReader`, которые сводки и «Стоп» импортировали
из `sessions-crud.ts`). **Ни один файл группы не выше 800**; `sessions-crud.ts` удалён, его
строка из бюджета снята.

**Монтирования.** В `sessions.ts` — пять `app.route('/', …)` **подряд** на месте прежнего
блока (группа не разделена другими монтированиями), в порядке
`GET /` → `POST /` → `GET /:id` → `PATCH /:id` → `DELETE /:id`; один объект зависимостей
`crudRoutes` передаётся всем пяти фабрикам. Порядок проверен разворотом `app.route('/', …)`
в список «метод + путь» на собранном приложении сессий — **133 позиции совпали с baseline
`60cce4a5` построчно** (`diff` пуст).

**Дословность** (сверка построчным `diff`): 20 перенесённых блоков (consts 16, тексты
ответов и типы 45, общий контракт 17, счётчики 28, `invalidMetaMessage`, `parseMoveConsent`,
allow-правила 99, `filterByProject`/`listPage`/`LIST_SERIALIZE_OPTS` 57, `GET /` 155,
`POST /` 159, `GET /:id` 52, `DELETE /:id` 42, потолки профилей 60, резолв worktree 57,
журнал 31, кэш 20, профили 79, проект-цель 29, архив 5) проверены машинно: каждый
присутствует в новом файле посимвольно. Тело `PATCH /:id` после обратной подстановки
вынесенных шагов совпало с исходником **побайтно** (единственное «расхождение» — снятые
шапки/импорты). Дельты перечислены целиком: (1) шапки семи модулей и импорты, разложенные
по потребителям (у каждого файла — только то, что он использует); (2) закрытые хелперы
фабрики стали модульными функциями с явными входами — `resolveWorktreeBinding` получил
параметр `worktreeService` (был захват `deps.worktreeService`), `resolveSessionProfileCeilings`
— узкий тип `SessionProfileCeilingSources` вместо `Pick<SessionCrudRoutesDeps, …>`;
(3) `Middleware`, `LOCAL_USER_ID`, `parseMoveConsent` стали `export` (переехали в общие
модули); (4) у вынесенных шагов сохранены условия-стражи: `securityAudit` проверяется
внутри `recordSessionAllowRuleAudit`, пустой набор правил — ранний выход, проверка архива
возвращает `Boolean(...)` вместо truthy-строки (тот же результат); (5) `applySessionProfilePatch`
сохраняет **идентичность объекта** `parsed.data.settings` (сброс профиля виден downstream-
мутации) и получает значения профилей до сброса.

**Переписи** (проверки не ослаблены): `publish-census` — три write-пути переехали с
именем фабрики и файлом (`createSessionCreateRoutes POST /` в `sessions-create.ts`,
`createSessionUpdateRoutes PATCH /:id` в `sessions-update.ts`,
`createSessionDeleteRoutes DELETE /:id` в `sessions-item.ts`); `session-updated-census` —
публикатор сводки `sessions-crud.ts` → `sessions-update.ts`; `service-projection-census` —
список (`sessions-list.ts`) объявлен `not-applicable` (он читает `?project_id=` как
**фильтр выдачи** и проектных данных не читает — раньше это был тот же код внутри
`applied`-файла), а адресующие проект телом/записью файлы (`sessions-create.ts`,
`sessions-item.ts`, `sessions-update.ts`) добавлены в `PROJECT_PATH` со статусом `applied`
— реестр шире, чем был; `session-idor-matrix`, `route-access-census`, `session-write-census`
не менялись (проверяют смонтированное приложение и порт, а не пути файлов) и зелёные.

**Реэкспорты сохранены** (`revokedAllowRules`/`addedAllowRules` + типы — из
`sessions-permission-rules.ts`, `DEFAULT_SESSIONS_LIMIT`/`MAX_SESSIONS_LIMIT`/
`NO_PROJECT_FILTER` — из `sessions-list.ts`, `dropTerminalContextFromHistory` — как было),
`index.ts` не расширялся. Бюджет: строка `sessions-crud.ts` (1 736) снята, потолок
`sessions.ts` поднят 2 113 → 2 129 (+16 — пять монтирований вместо одного и реэкспорты
двух модулей; подъём виден в диффе). Суммарный объём группы вырос (3 849 → 2 129 + 2 158
модулей): цена шапок и импортов семи файлов — но каждый файл теперь под нормой 800, и
правка одного роута читается отдельно от остальных.

**Декомпозиция (transportStore, шаг T1):** ось **истории сообщений** вынесена из
`ui/src/stores/transportStore.ts` в `ui/src/stores/transport/history.ts` (5 564 → **4 877**
строк у фасада, 728 у модуля): политика перечитывания и окно коалесинга (ADR-118 §4),
single-flight загрузка (`mergeHistory`/`fetchHistory`/`runHistoryMergeLoop`), применение
страницы и курсор «Загрузить старые» (`applyHistoryPage`, `HistoryPageInfo`), сведение
снимка с живым состоянием (`mergeServerMessages`, `mergeKnownMessage`,
`hydrateHistoricalToolResults`/`collectHistoricalToolResults`), детект «дыр» и границы
снимка по `ord`/`index`/`seq` (`snapshotBounds`/`isOutsideLoadedPage`/
`isNewerThanSnapshot`/`isPhantomStepMessage`), ордировка и нормализация застрявших
черновиков (`maxServerOrd`/`isLiveStreamingMessage`/`normalizeStaleStreaming`) и
восстановление границ живого хода из снимка (`restoreLiveTurnFromHistory`, ADR-118 §5).
Беcсостоянческие DTO-предикаты, у которых потребители **по обе стороны** разреза
(`asNonEmptyString`, `isTerminalMessageStatus`), — в `ui/src/stores/transport/primitives.ts`:
отдельный файл, потому что иначе либо `history → transportStore` (цикл), либо дубль
логики.

**Состояние — без циклов.** Свой модуль у оси ничего не держит: лента, курсор и границы
хода живут в `useChatStore` (`messagesBySession`/`historyPageBySession`/`turnBySession`),
модуль пишет в них через аксессоры стора. Обратного импорта `history → transportStore`
нет: фасад импортирует имена оси (`mergeHistory`, `applyHistoryPage`, `mergeServerMessages`,
`requestHistoryRefresh`, `maxServerOrd`, `isLiveStreamingMessage`, `restoreLiveTurnFromHistory`).

**Публичная поверхность не изменилась** — это главный инвариант шага (в отличие от
`routes/sessions.ts`, где модули новые и потребителей не было): **31 имя до и после,
набор совпадает** (`diff` переписи поверхностей по AST пуст). В `transportStore.ts` —
явные `export { … } from './transport/history'` + `export type { HistoryPageInfo }`
(не `export *`: `requestHistoryRefresh` остаётся внутренним швом фасада), 73 тест-файла
`transportStore.*.test.ts` и все потребители (`Header`, `ReferencesTab`, `ProjectsTab`,
`ChatTab`, `MessageList`) не правились. Отдельно `export` добавлен только в самих новых
модулях: `requestHistoryRefresh` (его импортирует фасад), `asNonEmptyString`,
`isTerminalMessageStatus`.

**Дословность** (сверка построчным `diff`): удалённые из фасада 684 непустые строки
совпадают с телами новых модулей строка-в-строку; единственные расхождения — три
ключевых слова `export` (см. выше), снятая шапка `import type { MessageListResponse }`
(переехал в `history.ts`) и шапки двух новых модулей + блок реэкспорта в фасаде.
Потолок фасада снижен `5564 → 4877` тем же диффом, новый модуль закреплён отдельной
строкой (`728`) — чтобы следующий шаг не отрастил шов молча (ровно этот класс регрессии
и описан выше).

**Декомпозиция (transportStore, шаг T2):** ось **«живой ход»** вынесена из
`ui/src/stores/transportStore.ts` в `ui/src/stores/transport/live-turn.ts` (4 877 → **4 204**
строк у фасада, 762 у модуля). Два предмета с одним хозяином — живостью хода:

- **трекинг хода** (ADR-118 §5, addendum «живость хода»): метка любого кадра канала
  (`lastEventAtBySession` — только диагностика), метка **события хода**
  (`lastTurnEventAtBySession`), классификация кадра (`isTurnEvent` с семьями
  `TURN_EVENT_PREFIXES`/`NON_TURN_EVENT_PREFIXES`), тишина хода (`sessionSilenceMs`),
  окна грации и чужого терминала (`TURN_START_GRACE_MS`,
  `TURN_FOREIGN_TERMINAL_SILENCE_MS`), предикат свежести (`isTurnFresh`) и снятие
  плашек повтора (`clearRetryState`). Это источник индикаторов — точка «идёт» в дереве
  (`lib/sessionBadgeState.ts`), сторож зависших ходов (`hooks/useStaleTurnGuard`) и
  решение «чей терминал» в диспетчере;
- **восстановление живого хода из снимка** (ADR-118 §5, ADR-148):
  `restoreLiveTurnFromSession` (границы хода по `current_stream`/`status.blocked`/`activity`,
  снимок стримящегося шага `applyLiveStreamSnapshot`, «посев» live-частей выполняющихся
  вызовов `seedInFlightToolParts`/`restoreToolCalls`/`completedToolCallIds`, дополнение
  уже восстановленного хода `patchTurnFromSession`), адресация сообщения шага
  (`stepMessageForTurn`/`messageOrder`/`lastKnownTurnId`), предикат `isTurnActive`,
  флаг «контент хода начался» (`markTurnContentStarted`) и троттл самолечения
  потерянного кадра (`requestLiveTurnRestore`, `LIVE_RESTORE_THROTTLE_MS`,
  `__resetLiveRestoreThrottleForTests`).

**Состояние — без циклов.** Доменное состояние осталось в `useChatStore` (`turnBySession`,
`messagesBySession`, повторы): модуль пишет в него только аксессорами стора. Своё у оси —
только карты меток времени и карта троттла: это наблюдение за каналом, а не состояние
сессии (в стор — каждый кадр будил бы подписчиков, в файл — незачем), поэтому карта
троттла закрыта швом `forgetLiveRestoreThrottle(sid)` вместо прямого `Map.delete` из
фасада. Обратного импорта `live-turn → transportStore` нет: фасад импортирует её
внутренние швы (`requestLiveTurnRestore`, `markTurnContentStarted`, `stepMessageForTurn`,
`isTurnActive`, `isTurnFresh`, `clearRetryState`, `forgetLiveRestoreThrottle`), смежные
оси (`transport/history.ts`, `transport/primitives.ts`) читают обе стороны разреза —
циклов это не создаёт.

**Публичная поверхность не изменилась** — **31 имя до и после, набор совпадает** (`diff`
переписи поверхностей по AST пуст). В `transportStore.ts` — явные
`export { … } from './transport/live-turn'` (девять имён: `LIVE_RESTORE_THROTTLE_MS`,
`TURN_START_GRACE_MS`, `TURN_FOREIGN_TERMINAL_SILENCE_MS`,
`__resetLiveRestoreThrottleForTests`, `isTurnEvent`, `lastEventAtBySession`,
`lastTurnEventAtBySession`, `restoreLiveTurnFromSession`, `sessionSilenceMs`; не
`export *`: трекинг и восстановление остаются внутренними швами фасада). 73 тест-файла
`transportStore.*.test.ts` и потребители (`useStaleTurnGuard`, `ProjectsTab`, `ChatTab`,
`sessionBadgeState`) не правились — ни одной правки тестов не потребовалось.

**Дословность** (сверка построчным `diff`): удалённые из фасада 669 непустых строк
совпадают с телом модуля строка-в-строку; расхождения ровно три — шесть ключевых слов
`export` у швов, которые импортирует фасад (`isTurnActive`, `requestLiveTurnRestore`,
`markTurnContentStarted`, `stepMessageForTurn`, `isTurnFresh`, `clearRetryState`),
новый `forgetLiveRestoreThrottle` (11 строк, шов вместо `Map.delete`) и шапка модуля +
блок импортов/реэкспорта в фасаде. Потолок фасада снижен `4877 → 4204` тем же диффом,
новый модуль закреплён строкой бюджета (`761`).

**Декомпозиция (transportStore, шаг T3):** ось **«очередь клиента»** вынесена из
`ui/src/stores/transportStore.ts` в `ui/src/stores/transport/queue.ts` (4 204 → **3 856**
строк у фасада, 432 у модуля) — клиентская сторона очереди и вмешательств в ход
(ADR-118 §4, D5–D9): состав панели `QueuePanel` (`extractQueueItems` по адресу
`id`/`streamId`, сверка состава `reconcileQueueFromApi` с single-flight на сессию),
снятие строки **по адресу, а не по индексу** (`dropQueueRowById`: `stream.start`
называет поток `currentStream.streamId`, строка адресуется `Message.id` — снимаем
по любому из двух), вклинивание в ленту (`messageFromSnapshot`, маркер
`steerPending` только для `delivery: 'steer'`; строки `queue` живут только в панели),
снятие неразрешённых вклиниваний по явным сигналам
(`steerPendingIds`/`removeSteerPendingMessages`), терминал хода
(`finishTurnAndRefreshQueue`: сначала сверка состава, потом снятие), возврат в
очередь (`extractDroppedMessageIds`/`notifySteerDropped` с дедупом окном) и
материализация доставки (`loadDeliveredMessage`/`extractMessageDto` — событие
`message.delivered` не несёт содержания).

**Состояние — без циклов.** Состояние очереди живёт в `useChatStore`
(`pendingBySession`, `queueBySession`, маркер `steerPending` в ленте) — модуль
пишет в него только аксессорами стора; своё у оси ровно одно — карта single-flight
сверки, закрытая швом `forgetQueueReconcile(sid)` (вместо прямого `Map.delete` из
фасада). Обратного импорта `queue → transportStore` нет; смежные оси —
`transport/history.ts` (фоллбек `mergeHistory`) и `transport/live-turn.ts`
(терминал хода решает, когда снимать вклинивания).

**Публичная поверхность не изменилась** — **31 имя до и после** (`diff` переписи
по AST пуст): у оси нет публичных имён (все её хелперы — внутренние швы фасада),
поэтому реэкспорта нет — только импорт. Диспетчер (`queue.state`, `stream.start`,
`message.enqueued`, `message.delivered`, `steer.dropped`) остаётся в фасаде, как и
действия стора (`sendMessage` и пр.) — они видны потребителям. 73 тест-файла
`transportStore.*.test.ts` не правились.

**Дословность** (сверка построчным `diff`): удалённые из фасада 350 непустых строк
совпадают с телом модуля строка-в-строку; расхождения — девять ключевых слов
`export` у швов, которые вызывает фасад (`extractQueueItems`,
`reconcileQueueFromApi`, `dropQueueRowById`, `messageFromSnapshot`,
`removeSteerPendingMessages`, `finishTurnAndRefreshQueue`, `extractDroppedMessageIds`,
`loadDeliveredMessage`, `notifySteerDropped`; `steerPendingIds`/`extractMessageDto`
остались приватными), новый `forgetQueueReconcile` и шапка модуля + блок импорта в
фасаде. Потолок фасада снижен `4204 → 3855` тем же диффом, новый модуль закреплён
строкой бюджета (`432`).

**Декомпозиция (transportStore, шаг T4):** **диспетчер событий шины** вынесен из
`ui/src/stores/transportStore.ts` в `ui/src/stores/transport/dispatcher/` (3 855 → **751**
строка у фасада; `index` 394, `context` 365, `support` 371, `background` 240, `messages` 297,
`turn` 374, `stream` 373, `approvals` 181, `session` 445, `tools` 359) плюс точка догона в
`ui/src/stores/transport/event-seq.ts` (34). Разрез — по предметам, а не по строкам:

- **`dispatcher/index.ts` — конверт кадра и инстансный канал.** Точка догона обновляется на
  **каждом** применённом событии до любых ранних `return` (ADR-118 §6, дедуп по
  `lastEventSeqBySession` — карта переехала в `event-seq.ts` вместе с `INSTANCE_CHANNEL_ID`,
  `resetEventSeqTracking` и `maxEventSeq` для `since` при реконнекте); там же — метки живости
  хода (ADR-118 §5) и события без сессии: `pipeline.run.*`/`pipeline.completed`,
  `process.*`/`child.*`, `background.auto_detached`, `terminal.*`, `timer.*`,
  `worktree.updated`, семейство `*.updated` (`agents`/`mcp`/`skills`/`models`/`execution`/
  `credentials`/`memory`/`users`/`webhooks`/`dictionaries`/`packs`/`plugins`/`snippets`/
  `events`/`identities` — только `revision` своего стора, без содержимого и секретов).
  Порядок веток **не изменился**: инстансные события по-прежнему разбираются до
  `if (!sid) return`.
- **Группы событий сессии** — по семействам: `messages` (`message.accepted`/`enqueued`/
  `delivered`/`added`/`deleted`/`updated`/`mentioned`, `queue.state`, `steer.dropped`,
  `message.quality_check`), `turn` (`turn.*`, `step.*`, `part.*`), `stream` (`stream.*`),
  `approvals` (`question.*`, `permission.*`, `user_question.*`), `session` (сводка
  `session.updated` **без истории**, ADR-148; перенос/архив/удаление сессии, план и ToDo,
  контекст, `fs.changed`, авторство пайплайна, проектные события, `user_settings.updated`),
  `tools` (`tool_call.*`, `subagent.*`, сжатие контекста, `skill.invoked`/`command.invoked`,
  `storage.state`). Контракт группы — кадр своего семейства обработан → `true`, чужой →
  `false`; семейства не пересекаются, поэтому порядок групп на поведение не влияет.
- **`dispatcher/context.ts`** — «прицел» на кадр: `sid`, `payload`, `prevTurnEventAt`, снимок
  действий `useChatStore` (ровно один `getState()` на событие, как было) и общие швы хода
  (`liveMessageId`, `liveToolMessageId`, `ensureLiveMessage`, `finalizeStreamingSegments`,
  `discardLiveMessage`, `closeTurnOnTerminal`). Замыкания стали методами одного объекта —
  тела перенесены дословно.
- **`dispatcher/support.ts`** — швы обработчиков: адресация сообщений по `id`
  (`messageIdByIndex`, ADR-118 §7), сведение live-данных в форму стора (`mapUsage`,
  `mapCostBreakdown`, `progressDelta`, `appendDeltaBlock`), предикаты снимка сервера
  (`isServerIdleSnapshot`/`serverSaysTurnRunning`/`isQueueStopped*`/`lastTurnOutcomeOfPatch`),
  закрытие зависшего хода (`closeHungTurn`/`closeTurnIfServerIdle`), коалесинг обновлений
  (`scheduleGitRefresh`/`scheduleTreeRefresh` + `TREE_REFRESH_DEBOUNCE_MS`), `isSessionActive`,
  `updatedEventScope`, `refreshSessionFromApi`.
- **`dispatcher/background.ts`** — фоновая работа и уведомления (ADR-111/ADR-113):
  терминальные состояния прогонов, тосты старта/финиша, подписи вопросов и подтверждений,
  снимки блокирующих/фоновых списков.

**Дроссель и догон — те же вызовы.** `mergeHistory`/`requestHistoryRefresh`/
`applyHistoryPage`/`restoreLiveTurnFromHistory` группы импортируют из осей напрямую
(`transport/history.ts`), очередь — из `transport/queue.ts`; ни один вызов не переписан и не
продублирован, окно коалесинга и single-flight остались в осях (T1–T3). Дедуп `eventSeq` и
«догон» после реконнекта работают на той же карте (`event-seq.ts`), формула `since` не
менялась.

**Состояние — без циклов.** Свой модуль диспетчера ничего не держит: лента, ход, очередь и
метки живут в `useChatStore`/`useUIStore`, диспетчер пишет в них аксессорами сторов.
Обратного импорта `dispatcher → transportStore` нет — фасад импортирует
`createDispatcher` из `transport/dispatcher`, а публичные швы (`closeHungTurn`,
`closeTurnIfServerIdle`, `scheduleTreeRefresh`, `TREE_REFRESH_DEBOUNCE_MS`,
`__resetTreeRefreshForTests`, `resetEventSeqTracking`) реэкспортирует из `support.ts`/
`event-seq.ts`.

**Публичная поверхность не изменилась** — **31 имя до и после, набор совпадает** (`diff`
переписи поверхностей по AST пуст). 73 тест-файла `transportStore.*.test.ts` (595 тестов) не
правились; потребители (`Header`, `ChatTab`, `ProjectsTab`, `MessageList`,
`useStaleTurnGuard`) — тоже. Правился один **структурный гейт** — `event-invalidation-census
.test.ts`: перепись «событие → стор → метод» читала `stores/transportStore.ts` целиком, а
после разреза ветки живут в `transport/dispatcher/*`; теперь она читает **весь слой**
диспетчера (фасад + `dispatcher/*`), якоря инвалидации guard-кэшей ищутся там же. Это
перепись (как `route-access-census`), а не тест поведения: ослаблений нет — ветка,
уехавшая в группу, обязана остаться найденной, иначе тест краснеет.

**Дословность** (сверка построчным `diff`): перенесённые 2 855 непустых строк совпадают с
исходными строка-в-строку (проверка — последовательный поиск каждой строки диапазона в
целевом модуле). Расхождения перечислимы: `break` → `return true` в 109 местах (`case`
стал группой-функцией: `break` ≡ конец кадра), добавленные `export` у швов, которые
вызывают другие модули (`export` у `closeHungTurn`/`closeTurnIfServerIdle`/
`scheduleTreeRefresh`/`TREE_REFRESH_DEBOUNCE_MS`/`__resetTreeRefreshForTests` /
`resetEventSeqTracking` уже стоял — публичная поверхность), шапки модулей, блоки импортов,
`chat: {…}` в контексте, вызовы групп в `index.ts`, а также перенос одного комментария
(`ADR-126 §12` — уехал вместе с `case 'skill.invoked'`). Потолок фасада снижен
`3855 → 751` тем же диффом; новые модули (34…445 строк) ниже порога 800, поэтому записей
бюджета не требуют — их потолок держит общий порог `pnpm size`, а обязательные строки
`code-metrics` закреплены выше.

**Декомпозиция (transportStore, шаг T5):** **подключение, реконнект и готовность** вынесены
из `ui/src/stores/transportStore.ts` в `ui/src/stores/transport/connection.ts` (751 → **387**
строк у фасада, 486 у модуля):

- **единственный клиент и идемпотентность** — `TransportClient` (ADR-024: второго
  WebSocket/EventSource не заводим), guard `connect()` к тому же транспорту и синхронный
  резерв `connectingKind` на время асинхронной сверки версии модели сообщений (ADR-118 §8,
  `GET /api/v2/meta` через `instanceCapabilitiesStore`, fail-closed отказ с тостом
  `chat.error.messageModelMismatch`);
- **фоллбек WS→SSE** в режиме `auto` — одноразовый переход при обрыве WS (ADR-008/ADR-009),
  новый канал не появляется: и WS, и SSE идут через тот же `TransportClient` (`/ws/events`);
- **фазы связи** `connecting | online | reconnecting | offline` + `phaseSince`
  (ADR-123): `markOnline`/`setPhaseIfChanged`/`noteConnected`, `isTransportConnected`,
  сетевые слушатели браузера (`offline`/`online`) и их снятие
  (`__detachConnectionPhaseListenersForTests`), HMR-dispose;
- **auth-коды канала** (auth B2): `1008`
  (`MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE`) — не истёкшая сессия, разлогина **нет** (честная
  фаза `reconnecting`, лечится перезагрузкой); `4401`/`reason: 'auth'` — сессия истекла,
  идемпотентный `expireSession()` (глобальный разлогин), реконнекта и фоллбека по этим
  причинам не делаем. Пульс сессии — независимый, живёт в `lib/api/sessionPulse.ts` и от
  состояния связи не зависит;
- **ресинк после реконнекта** — `resyncAfterReconnect` (`__resetTransportResyncForTests` для
  тестов): перечитывание списка сессий, закрытие табов удалённых сессий с очисткой ленты,
  история активного чата через `applyHistoryPage` и границы живого хода из снимка DTO
  (`restoreLiveTurnFromSession`) — журнал событий рестарт не переживает, поэтому снимок
  читается всегда, а не только при открытии вкладки.

**Состояние — без циклов.** Процессное состояние связи (`transport`, `transportReady`,
`activeKind`, `connectingKind`, `everConnected`, `resyncDoneThisEpisode`) живёт в модуле;
**публичное** состояние (`phase`/`connected`/`hasEverConnected`/`versionMismatch`) — в сторе
фасада. Обратного импорта `connection → transportStore` нет: фасад регистрирует стор вызовом
`registerConnectionStore({ get, set })` при создании, а модуль обращается к нему через `api()`
(структурный тип `ConnectionStateView`, а не импорт `TransportState`). Действия
`connect`/`disconnect`/`restart` в фасаде стали однострочными делегатами
(`connectTransport`/`disconnectTransport`/`restartTransport`), а WS-путь отправки
(`cancel`, `sendPermissionReply`, `sendPermissionHold`) спрашивает клиента швом
`wsTransportClient()` (живой WS или HTTP-фоллбек) — проверка «жив ли WS» больше не дублируется
в трёх местах.

**Публичная поверхность не изменилась** — **31 имя до и после, набор совпадает** (`diff`
переписи по AST пуст); `ConnectionPhase` остаётся публичным типом фасада
(`export type { ConnectionPhase } from './transport/connection'`). 73 тест-файла
`transportStore.*.test.ts` (595 тестов), включая `connect`/`reconnect`/`session-expired`,
не правились.

**Дословность** (сверка построчным `diff`): перенесённые 352 непустые строки совпадают с
исходными с точностью до механических замен — `useTransportStore.getState()/setState(` →
`api().get()/set(`, замыкания действий `set(`/`get()` → `api().set()`/`api().get()`,
`Partial<TransportState>` → `Partial<ConnectionStateView>`, деиндент тел действий на 2
(они переехали из объекта стора в функции модуля), плюс шапка модуля, интерфейсы
`ConnectionStateView`/`ConnectionStore`, `registerConnectionStore`/`api()` и шов
`wsTransportClient()`. Потолок фасада снижен `751 → 387` тем же диффом, новый модуль
закреплён строкой `code-metrics` (486 — ниже порога бюджета).

**Декомпозиция (run-cycle, шаг K1):** **политика повторов** и **дренаж очереди дочерней
сессии** вынесены из `core/src/engine/tools/task/run-cycle.ts` (`4 186` → **4 144** строк):

- `task/retry-policy.ts` (**110**) — `SUBAGENT_MAX_ATTEMPTS`, `SUBAGENT_RETRY_DELAYS_MS`,
  `SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable` (перенесены дословно) плюс два
  шва, которые раньше были россыпью в теле цикла: `resolveSubagentRetryPolicy`
  (`config.retry` → `extra.retry` → `LLM_*`-дефолт, кламп 0..10, лестница пауз) и
  `subagentRetryDelayMs` (сборка `retryDelayMs` из классификации ошибки + `Retry-After`);
- `task/queue-drain.ts` (**66**) — `MAX_CHILD_QUEUE_DRAIN` и `runSubagentWithQueueDrain`
  (ADR-149: ровно один проход дренажа после успешного прогона, новый `streamId` второго
  прохода).

**Классификация и эскалация пауз не дублировались:** их источник — единый модуль политики
(`engine/llm-error.ts`, ADR-041) — `classifyLlmErrorFor`, `isLlmErrorRecoverable`,
`retryDelayMs` (`Retry-After` приоритетнее лестницы, для `rate_limit` — эскалация
5→15→45→120 с, иначе базовая лестница с jitter ±25 %), `retryAfterMsFromError`. Своей копии
правил в `retry-policy.ts` нет — он лишь слой саб-агента поверх них (так и записано в шапке
модуля). Инварианты ADR-041 («Стабильность провайдеров 1» — honour `Retry-After` + jitter +
эскалация; «Стабильность провайдеров 2» — автовозобновление под бюджетом `recovery` через
`auto-resume.ts`; пустой ответ модели ≠ успех) держатся на перенесённых константах без
изменения значений: `run-cycle.test.ts` проверяет `SUBAGENT_MAX_ATTEMPTS`/`_DELAYS`/
`_EMPTY_RESPONSE_MAX_ATTEMPTS` и весь путь ретраев/пустого финала — зелёный без правок.

**Публичная поверхность не изменилась** — **8 имён до и после, набор совпадает** (`diff`
переписи по AST пуст): `runSubagent`, `SubagentRunConfig`, `SUBAGENT_MAX_ATTEMPTS`,
`SUBAGENT_RETRY_DELAYS_MS`, `SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable`,
`runSubagentWithQueueDrain`, `MAX_CHILD_QUEUE_DRAIN`. Ни один тест не правился
(`run-cycle*.test.ts`, `detachable.ts`, `tool.test.ts`).

**Состояние — без циклов.** Дренаж вызывается **после** прогона и должен звать `runSubagent`,
а `run-cycle.ts` реэкспортирует дренаж (поверхность неизменна) — статический импорт в
обратную сторону дал бы цикл `run-cycle ↔ queue-drain`. Поэтому прогон передаётся в шов
**явным параметром** (`runSubagentWithQueueDrain(config, runSubagent)`), а фасад даёт
однострочный делегат `runSubagentWithQueueDrain(config)` через импорт-алиас
`drainChildQueue`; тип конфига едет `import type` (в рантайме не существует).

**Дословность** (построчный `diff`): тела перенесённого совпадают с исходными
строка-в-строку — расхождения только механические: сигнатура шва дренажа (добавлен параметр
`runSubagent`, остальное тело включая `const result = await runSubagent(config)` — без правок:
имя параметра совпало с прежним вызовом), блоки импортов и шапки модулей. Потолок
`run-cycle.ts` снижен `4186 → 4144` тем же диффом; новые модули (110 и 66 строк) ниже порога
800, их потолок держит общий порог `pnpm size`, обязательные строки `code-metrics` — выше.

**Декомпозиция (run-cycle, шаг K3b):** фаза «батч тулов» разложена по трём шагам —
`task/phases/execute-tools.ts` (**1 003**, K2d) стал тонким оркестратором (**99**) поверх
`task/phases/tools/`; все модули ниже нормы 800, строка бюджета `execute-tools.ts` и его
`code-metrics` сняты (сейчас 99 строк).

- `tools/input.ts` (**87**) — входы фазы `ExecuteToolsInput` (перенесено дословно).
  Отдельный модуль, потому что тип читают все три шага; `execute-tools.ts` его
  реэкспортирует — поверхность прежняя.
- `tools/prepare.ts` (**439**) — **шаг 1**, последовательный в порядке вызовов модели:
  разбор аргументов (вкл. оборванный лимитом вывода JSON — ADR-041 × opencode
  `tool.input-incomplete`), doom-loop, проверка прав ребёнка (ADR-029), `ask`-ожидание
  (PROP-127 T5), сборка `ToolContext` вызова и IPI-обёртка исполнения (ADR-146);
  `tool_call.started` публикует `instrumentRun` — в момент реального старта (ADR-118).
- `tools/run.ts` (**208**) — **шаг 2**, approvals ADR-106 (все `ask` сегмента разом,
  каскад отказов), таймауты инструментов ADR-143 (исход на слот, а не падение батча),
  параллельный `runToolBatch` и **барьер** гранта «Разрешить в сессии» (исполнение идёт
  группами; следующие вызовы готовятся после фиксации барьерного).
- `tools/commit.ts` (**285**) — **шаг 3**, последовательный в порядке вызовов модели:
  `tool_call.result`, `st.allSubagentToolCalls`/`st.stepToolResults`, парные `tool`-сообщения
  (ADR-117/ADR-155), `metadata.tool_results` сообщения шага (ADR-118 §1 / ADR-144 — точечно,
  под локом), IPI-обёртка для неисполнявшихся вызовов и сбоя батча.
- `execute-tools.ts` (**99**) — оркестратор: подготовка вызовов → исполнение сегмента →
  запись `metadata.tool_results` шага.

**Дословность** (программная сверка переноса, обратная нормализация): тела семи
объявлений (интерфейс входов, `runSubagentTool`, `prepareSubagentToolCall`,
`runSubagentToolSegment`, `persistChildStepToolResults`, `persistSubagentToolMessage`,
`commitSubagentToolCall`) совпадают с исходником **построчно** — расхождений 0 после снятия
документированных добавок (строка параметра `input`, пролог destructuring, префикс
`input, ` у внутренних вызовов, отступ замыкания). Сверка оркестратора: три
содержательные строки (вызовы `prepareSubagentToolCall`/`runSubagentToolSegment`/
`persistChildStepToolResults`) + сужение destructuring `{ st, toolCalls }` — больше одной
строки не изменено (порядок фаз, порядок публикации событий и комментарии сохранены).

**Поверхность не изменилась.** `run-cycle.ts` зовёт тот же `executeToolBatch(input)`
(сменился только путь импорта — K2d путь и остался), `ExecuteToolsInput` реэкспортирован
из `phases/execute-tools.js`; публичная перепись `run-cycle.ts` по AST пустая (8 имён),
тесты `src/engine/tools/task/` не правились (419 зелёных), перепись вызовов провайдера — 7/7
(эта фаза провайдера не зовёт, запись allowlist не менялась).

**Декомпозиция (run-cycle, шаг K3a):** фаза финализации разложена по исходам —
`task/phases/finalize-turn.ts` (**1 081**, K2e) стал каталогом `task/phases/finalize/`:
все модули ниже нормы 800, строка бюджета `finalize-turn.ts` и его `code-metrics` сняты.

- `finalize/env.ts` (**76**) — `FinalizeEnv` и типы записей в историю дочерней сессии
  (перенесено дословно из K2e). Отдельный модуль, а не `stop-record.ts` и не баррель: env
  читают **все** исходы, поэтому он живёт на нейтральном месте; баррель — поверхность, а не
  объявления.
- `finalize/stop-record.ts` (**72**) — durable-запись причины остановки (ADR-150),
  единственный писатель фазы. Шов, а не часть одного исхода: запись зовут терминальные
  исходы, цикл (через привязку `writeStopRecord` в env) и подготовка хода.
- `finalize/terminal.ts` (**599**) — провальные/прерванные исходы: отмена
  (`stopped_by_user`), ошибка провайдера после ретраев (`provider_error`), исчерпанная серия
  обрезок (`output_limit`), пустой финал (`empty`), hard-остановка doom-loop (`internal`).
  Общий контракт группы выписан в шапке модуля (отчёт → durable-запись → снятие инъекций
  ADR-104 → расход → статус → `agent_failed` → `<task_result>`).
- `finalize/completed.ts` (**291**) — успех: фоллбек отказа прав, лимит шагов, QA-эскалация
  ADR-034 (единственный вызов провайдера в фазе), финализация дочерней сессии и сборка
  `<task_result>`.
- `finalize/crashed.ts` (**96**) — жёсткий сбой: финальные события, снятие маркера,
  `agent_failed`, результат. Своего `FinalizeEnv` у пути нет (сбой бывает до сборки env) —
  поэтому тоже отдельный модуль, а не ветка `terminal.ts`.
- `finalize/index.ts` (**31**) — поверхность: те же имена и типы, что у `finalize-turn.ts`.

**Дословность** (программная сверка переноса): все 17 блоков старого файла входят в новые
модули **непрерывными подпоследовательностями строк** без единой правки — расхождений 0
(включая тела восьми исходов, `FinalizeEnv`, три типа записей и все входы).Шапки модулей,
импорты и `index.ts` — новое; тела, комментарии внутри них, порядок шагов и порядок
публикации событий не менялись.

**Перепись вызовов провайдера.** QA-эскалация переехала в `finalize/completed.ts` — запись
allowlist переставлена (`delegated`, `seamFile: phases/prepare-turn.ts`), проверка не
ослаблена: 7 из 7 зелёных.

**Поверхность не изменилась.** `run-cycle.ts` импортирует те же **8 имён** и
`type FinalizeEnv` из `phases/finalize/index.js` (сменился только путь); публичная
перепись по AST пустая (8 имён), тесты `src/engine/tools/task/` не правились (419 зелёных).

**Декомпозиция (run-cycle, шаг K2e):** фаза «финализация хода» вынесена из
`core/src/engine/tools/task/run-cycle.ts` (`2 582` → **1 998** строк). Волна R на этом
закрыта: `run-cycle.ts` — тонкий оркестратор прогона (скелет `try`/`while`, ресурсы,
retry-цикл и решения по исходу шага).

- `task/phases/finalize-turn.ts` (**1 081**) — ресурсы прогона `FinalizeEnv` (собираются
  один раз: `st`, `extra`, дочерняя сессия, роль/описание/режим контекста, ленивое чтение
  `subagentModel`, `accumulateUsage`, `addChildMessage`/`commitChildUsage`/
  `finalizeChildSession`/`buildChildAssistantMetadata`/`persistChildAssistantMessage`,
  `dropChildSteerInjections`, `writeStopRecord`) и восемь исходов: `writeSubagentStopRecord`
  (ADR-150), `finalizeAbortedTurn` (отмена пользователем), `finalizeProviderErrorTurn`
  (ошибка провайдера после ретраев), `finalizeOutputLimitTurn` (серия обрезок исчерпана),
  `finalizeEmptyResponseTurn` (пустой финал), `finalizeDoomStopTurn` (hard doom-loop),
  `finalizeCompletedTurn` (успех: фоллбек отказа прав, метка лимита шагов, QA-эскалация
  ADR-034, финализация сессии и `<task_result>`) и `finalizeCrashedTurn` (жёсткий сбой).

**Что в фазе.** Durable-запись причины остановки (`stopped_by_user`/`provider_error`/
`output_limit`/`empty`/`internal`/`denied`/`steps_limit` — один писатель, ADR-150);
Quality check и эскалация на fallback-модель с перевызовом `chat` (ADR-034 Фаза 4) и
пометкой `qa_pass`/`qa_reason` в последнем assistant-сообщении ребёнка через `mutateMessage`
(ADR-144, без перезаписи истории); финализация дочерней сессии (снятие очереди инъекций
ADR-104, `commitChildUsage`, статус хода, сброс бюджета автовосстановления ADR-149);
метаданные результата (`subagent_usage`/`subagent_model`/`tool_calls`/`final_content`/
`empty_retries`/`output_limit_retries`/`context_budget_exceeded`/`qa_*`/`routing_*`, ADR-039
todos) и публикация финальных событий жёсткого сбоя (`turn.finished`, `stream.ended`,
снятие маркера `currentStream` — только своего `streamId`, ADR-118 §10).

**Инварианты фазы.** ADR-155: служебная запись пишется только там, где пары
`tool_calls` → `tool` закрыты (батч K2d пишет парный результат на каждый вызов, провал до
батча `assistant(toolCalls)` в историю не попадает); жёсткий сбой записи **не** делает и
парность не «чинит» — открытые вызовы закрывает шов `turn-repair`
(`repairOpenCallsBeforeTurn`) на входе следующего прогона (в финализации открытых вызовов
не появляется, поведение прежнее). ADR-149: результат ребёнка возвращается вызывающему
значением `ToolResult`, в историю родителя напрямую ничего не пишется — все записи фазы
адресованы дочерней сессии. «Лимит с отчётом ≠ ошибка»: остановка по лимиту шагов остаётся
`completed` с маркерами `step_limit_reached`/`report_missing`; `isError` — только у
реальных отказов (провайдер, исчерпанная серия обрезок, пустой финал, doom-loop).

**Порядок — прежний.** В каждой ветке сохранены порядок записи (сначала отчёт/диагностика,
потом durable-запись — лента читается сверху вниз), порядок снятия очереди инъекций, расход
и статус сессии, затем публикация `agent_failed`/`agent_completed` и сборка результата.
Внутри цикла остались только **продолжения** (`continue` на повторе пустого ответа и на
инструкции продолжить после обрезки, `break` на отчёте шага-лимита) — терминальные исходы
стали вызовами фазы, а не `break`/`return` из вынесенного кода.

**Дословность** (программная сверка переноса): все восемь тел входят в модуль непрерывными
подпоследовательностями после равномерного снятия отступа; расхождения — только объявленные
механические замены: `effectiveProvider?.name`/`subagentModel`/`stopDedupeKey` → поля
`SubagentStopRecordRequest` (писатель), `st.doomHardStop` → поле входа `doomHardStop`
(сужение типа в цикле не переезжает — условие вызова осталось там), `config.temperature`/
`config.topP`/`config.topK` → поля входа `temperature`/`topP`/`topK` (fallback-модель пула).
Сверка остального файла: `diff` с исходным даёт ровно ожидаемые куски — удалённые тела,
восемь вызовов фазы, сборка `FinalizeEnv`, список импортов (21 имя ушло в модуль) и
`routingDecisionInfo` стал `const` (эскалация, которая его меняла, переехала в фазу).

**Перепись вызовов провайдера.** Единственный вызов провайдера, оставшийся в файле после
K2c (QA-эскалация), переехал в `finalize-turn.ts` — запись allowlist переставлена: у
`run-cycle.ts` записи больше нет (мёртвая запись валила гейт), у `finalize-turn.ts` —
`delegated` с `seamFile: phases/prepare-turn.ts` (контекст и медиа собирает фаза
подготовки хода, своей сборки у эскалации нет). Число тестов переписи не менялось (7).

**Публичная поверхность не изменилась** — те же **8 имён** (`diff` переписи по AST пуст):
`runSubagent`, `SubagentRunConfig`, `SUBAGENT_MAX_ATTEMPTS`, `SUBAGENT_RETRY_DELAYS_MS`,
`SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable`, `runSubagentWithQueueDrain`,
`MAX_CHILD_QUEUE_DRAIN`. Тесты `src/engine/tools/task/` не правились (419 зелёных,
`run-cycle.test.ts` — 147), полный core зелёный (15 747 без пропущенных); гейты
`typecheck`/`lint`/`warnings`/`size`/`layers`/`adr-check` — 0/OK. Потолок `run-cycle.ts`
снижен `2 582 → 1 998` тем же диффом; `finalize-turn.ts` (1 081) выше порога 800 —
был закреплён строкой в `scripts/size-budget.json` и `code-metrics` и разложен на шаге K3a
(`task/phases/finalize/`, все модули ≤ 800).

**Декомпозиция (run-cycle, шаг K2d):** фаза «батч тулов» вынесена из
`core/src/engine/tools/task/run-cycle.ts` (`3 448` → **2 582** строк):

- `task/phases/execute-tools.ts` (**1 003**) — `executeToolBatch(input)` с явными входами
  `ExecuteToolsInput`: подготовка вызовов (`prepareSubagentToolCall` — разбор аргументов и
  обрезанного JSON, doom-loop, публикация `tool_call.started`, проверка прав, `ask`-ожидание,
  сборка `ToolContext` вызова), исполнение (`runSubagentToolSegment` → `runToolBatch`,
  параллельно), фиксация (`commitSubagentToolCall` — `tool_call.result`,
  `SubagentToolCallRecord` в `st.allSubagentToolCalls` и `st.stepToolResults`, парный
  `tool`-результат в `messages`), запись tool-сообщения в историю ребёнка
  (`persistSubagentToolMessage`) и дозапись `metadata.tool_results` в сообщение **своего**
  шага (`persistChildStepToolResults`).

**Что в фазе.** Approvals (ADR-106/PROP-127 T5): публикация всех `ask` сегмента разом,
решение по каждому в порядке вызовов модели, каскад отказа, грант «Разрешить в сессии» как
**барьер** сегмента (правило `derivedPermission.rules` + точечная запись
`child.settings.permission`), переоценка ожидающих подтверждений тем же входом проверки.
Таймауты инструментов (ADR-143) остаются у слоя исполнения (`executeToolDef`) — фаза лишь
оборачивает вызов `tool_call.progress`-сердцебиением (`TOOL_PROGRESS_INTERVAL_MS`, гасится в
`finally`) и публикует `tool_call.result` после IPI-обёртки (ADR-146), чтобы UI и история
видели одинаковый контент. Doom-loop (ADR-041): счётчик одинаковых вызовов за прогон
(`doomTracker`), `soft` — парный `tool.doom_loop`-результат, `hard` — `st.doomHardStop` для
терминального исхода. Парность (ADR-155): на каждый `tool_call_id` — ровно один `tool`-результат,
включая неисполняемые вызовы (`step-limit`, `short-circuit`, `doom`, отказ прав) — их
событийная пара публикуется в фазе фиксации, иначе UI оставил бы карточку без результата.

**Порядок — прежний.** Подготовка и фиксация идут последовательно в порядке вызовов модели,
исполнение — параллельно (`runToolBatch`, старт всех вызовов до завершения первого, слот
результата по позиции вызова); порядок публикации событий не менялся. Ранних выходов
**прогона** внутри батча нет: единственный `return null` — прежний пропуск «кривого» вызова без
имени тула (ни событий, ни парного результата). Терминальные исходы, наступающие **после**
батча (hard-остановка doom-loop, отчёт по лимиту шагов), — исходы фазы финализации (`K2e`),
они остались в теле цикла и станут результатом `finalizeTurn`, а не `break`/`return` из фазы.
`part.updated` карточек `tool_use` тоже остался в цикле: он публикуется **до** `step.finished`
и до батча (это «контент шага», а не исполнение), перенос внутрь фазы изменил бы порядок событий.

**Состояние — явно, без замыканий.** Мутабельные накопления — `st` (`task/cycle-state.ts`),
история запроса `messages` (фаза дописывает в неё парные `tool`-результаты), счётчик
doom-loop `doomTracker` (общий на прогон) и `derivedPermission` (грант «в сессии» пишется в
его `rules`). Ресурсы и производные конфигурации — значения: `childEvaluator`,
`childApprovalManager`, `subagentDef`, снимок настроек ребёнка (`childSessionMode`,
`childPlanMode`, `childPlanApproved`, `childMcpToolSettings`, `childBrowserProfile`),
`stepLimitValue`, `stepFinishReason`, `stepIteration` и публикатор `publishToolEvent`.
Замыканий на тело цикла у фазы нет.

**Дословность** (программная сверка переноса): блоки `persistChildStepToolResults`
(исходные строки 1094–1141) и батча (2282–3077) входят в модуль **непрерывными
подпоследовательностями** после равномерного снятия отступа — `diff` пуст. Сверка остального
тела: после удаления перенесённых диапазонов и подстановки вызова фазы файл совпадает с
исходным построчно; расхождения ровно механические и все объявлены — список импортов
(21 имя ушло в модуль, добавлен импорт `executeToolBatch`), один комментарий про
`TOOL_PROGRESS_INTERVAL_MS` (сердцебиение вызова переехало с батчем) и одна пустая строка,
разделявшая перенесённый helper.

**Публичная поверхность не изменилась** — те же **8 имён** (`diff` переписи по AST пуст):
`runSubagent`, `SubagentRunConfig`, `SUBAGENT_MAX_ATTEMPTS`, `SUBAGENT_RETRY_DELAYS_MS`,
`SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable`, `runSubagentWithQueueDrain`,
`MAX_CHILD_QUEUE_DRAIN`. Тесты `src/engine/tools/task/` не правились (419 зелёных,
`run-cycle.test.ts` — 147), перепись вызовов провайдера зелёная (7), полный core зелёный
(15 747 без пропущенных); гейты `typecheck`/`lint`/`warnings`/`size`/`layers`/`adr-check` —
0/OK. Потолок `run-cycle.ts` снижен `3 448 → 2 582` тем же диффом; `execute-tools.ts` (1 003)
выше порога 800 — закреплён строкой в `scripts/size-budget.json` и `code-metrics`.

**Остаток волны R:** в теле — `try`/`while`-скелет, ресурсы прогона, retry-цикл, решения по
исходу каждой ветки; дальше — финализация и QA-эскалация (`K2e`).

**Декомпозиция (run-cycle, шаг K2c):** фаза «вызов провайдера и разбор ответа» вынесена из
`core/src/engine/tools/task/run-cycle.ts` (`3 698` → **3 448** строк):

- `task/phases/call-provider.ts` (**500**) — `callProvider` с явными входами
  `CallProviderInput` и результатом-union `CallProviderResult` (`success` | `aborted` |
  `error` с типом), плюс носители накоплений: `SubagentStream`/`createSubagentStream`
  (ответ попытки: текст, размышления, блоки reasoning, `toolCalls`, usage,`finishReason`,
  модель/провайдер шага, опубликованные ребёнку префиксы), `SubagentProgress`/
  `createSubagentProgress` (счётчики **прогона**: троттлинг и предел объёма дельт),
  `resetSubagentStream` (чистая попытка — прежний сброс частичного контекста),
  `SUBAGENT_USAGE_THROTTLE_MS`/`SUBAGENT_PROGRESS_MAX_CHARS`, `addUsage` и
  `buildLiveSubagentUsage` (перенесены дословно).

**Что в фазе.** Стрим ответа и агрегация дельт, сборка `toolCalls` (кумулятивно —
последний непустой чанк побеждает, без допущения о `index`, как и было после фикса
квадратичной сборки), usage (`ADR-070 §2.6`: накопительный usage провайдера — только
финальный чанк), стоимость шага (`ADR-102`), `finishReason` (`ADR-041`), публикация
живого шага **ребёнку** (`part.delta`/`part.updated`/`setLiveStreamSnapshot`, `ADR-118 §4`)
и троттлинг дельт **родителю** (`subagent.progress`, только приращение). Классификация
ошибки — тот же единый слой (`classifyLlmErrorFor`, `engine/llm-error.ts`), своей копии
политики нет; обёртка Gateway осталась снаружи (движок зовёт `effectiveProvider.chatAsync`).

**Что осталось в цикле.** Retry-лестница как была: `attempt`-цикл, `empty_completion`
(не провайдерная ошибка — повтор считает цикл), `isLlmErrorRecoverable`,
`subagentRetryDelayMs`/`sleepAbortable`, публикация `subagent.retry`, решение о
финализации (ошибка/отмена/успех) — то есть поведение повторов, эскалации и
финализации не менялось. Накопления попытки после цикла читаются из `stream`
деструктуризацией — имена прежние (`accumulatedContent`, `reasoning`, `toolCalls`,
`iterationUsage`, `stepFinishReason`, `reasoningSignature`, `reasoningRedacted`,
`iterationReasoningBlocks`, `stepModel`, `stepProvider`), поэтому тело ниже не правилось.

**Дословность** (нормализованный `diff`): тело стрим-цикла совпадает с исходным
байт-в-байт после обратной замены квалификаторов `stream.*`/`progress.*` на прежние
локальные имена — расхождения ровно пять и все механические: `subagentModel =
chunk.model` → `setSubagentModel(chunk.model)` и чтение `getSubagentModel()` (модель
прогона — состояние цикла), `effectiveProvider.model/name` → `provider.model/name`
(поле входа), `buildLiveSubagentUsage(chunk, …)` → `(st, chunk, …, estimatePromptChars)`
(накопленный usage и оценка промпта — явные аргументы).

**Публичная поверхность не изменилась** — те же **8 имён** (`diff` переписи по AST
пуст). Тесты `src/engine/tools/task/` не правились (419 зелёных, `run-cycle.test.ts` —
147), перепись вызовов провайдера зелёная (новая запись — `delegated` для
`phases/call-provider.ts` с тем же файлом-собственником шва), полный core зелёный;
гейты `typecheck`/`lint`/`warnings`/`size`/`layers`/`adr-check` — 0/OK. Потолок
`run-cycle.ts` снижен `3 698 → 3 448` тем же диффом; `call-provider.ts` (500) ниже
порога 800.

**Остаток волны R:** в теле — `try`/`while`-скелет, ресурсы прогона, retry-цикл и
решения по исходу; дальше — батч тулов (`K2d`) и финализация/QA-эскалация (`K2e`).

**Декомпозиция (run-cycle, шаг K2b):** фаза «подготовка хода» вынесена из
`core/src/engine/tools/task/run-cycle.ts` (`3 865` → **3 698** строк):

- `task/phases/prepare-turn.ts` (**416**) — `prepareTurn` (подготовка одного шага ребёнка
  как одна функция с явными входами `PrepareTurnInput` и **явным результатом**
  `PrepareTurnResult`), перенесённые дословно `collectUnfinishedTasks`,
  `createPromptTokenEstimator` (мемоизация калиброванного chars-per-token модели — ADR-071)
  и `startChildHeartbeat` (heartbeat хода ребёнка — ADR-118 §5).

**Что в фазе.** Идентичность и начало шага (`st.stepLimitStep`, `st.stepMessageId`,
`st.stepToolResults`, `publishStepStarted`), инъекции steering (`ADR-104`),
авто-сжатие контекста ребёнка (`tryCompactChildSession` — ADR-119), предохранитель
бюджета (`agents.subagentMaxInputTokens`), доставка медиа (`ADR-115`), сборка
`requestMessages` с инструкцией «только текст» на финальном шаге-лимите.

**Остановка — результатом, не `break`.** Три прежних `break` вернулись значением:
`{kind:'stop', reason:'aborted'}` (отмена на входе в шаг и отмена во время сжатия —
прежняя семантика) и `{kind:'stop', reason:'context_budget', tokens}` (сработал
предохранитель); флаги `contextBudgetExceeded`/`contextBudgetTokens` цикл ставит по
результату — они читаются только в финальных метаданных, порядок наблюдений прежний.
`stepLimitStepDone` едет обратно в результате, потому что условие `while` живёт в
теле цикла. Восстановимый исход — `{kind:'ready', requestMessages, stepLimitStepDone}`.

**Состояние — явно.** `st` (`task/cycle-state.ts`) — тот же объект, что и раньше;
`messages` переехал в контракт фазы и правится **на месте** (ссылка стабильна —
сжатие и медиа пересобирают массив через `length = 0` + `push`, как и до шага).
Ресурсы цикла передаются депсами (`applyChildSteerInjections`, `estimatePromptTokens`,
`persistChildAssistantMessage`, `writeStopRecord`, `publishChildEvent`/`publish`,
`isAborted`), производные конфигурации — значениями (`subagentMaxInputTokens`
считается в цикле **один раз на прогон**, `modelName`/`workingDir`).

**Медиа — тот же шов, и он по-прежнему один.** Фаза зовёт `extra.prepareRequestMedia`
(ADR-115); своего вызова провайдера у неё нет. Перепись
`engine/attachments/provider-call-census.test.ts` расширена третьим видом записи —
`delegated` (`seamFile`): вызов провайдера в файле идёт по контексту, который
подготовлен **другим** файлом-собственником шва, и маркер шва теперь проверяется
**там**. Гарантия не ослабла: удаление вызова шва из файла-собственника (или
`seamFile`, ссылающийся на себя/отсутствующий) роняет тест; отдельный тест запрещает
`seamFile` у `seam`/`service`.

**Дословность** (построчный `diff` с нормализацией отступа): тело фазы совпадает с
исходным блоком `while` байт-в-байт — расхождения ровно шесть механических и все
объявлены: три `break` → `return {kind:'stop', …}`, `provider: effectiveProvider` →
`provider` (поле входа), `effectiveProvider.name/model` + `routingDecisionInfo?.modelName`
→ `provider.name/model` + `modelName`, `ctx.workingDir` → `workingDir`,
`collectUnfinishedTasks()` → `collectUnfinishedTasks(extra.sessionManager, childSessionId,
 description)` (бывшие замыкания — параметры), и снятые присваивания двух флагов
бюджета (теперь — `tokens` в результате). Перенесённые хелперы сохранили тела и
порядок проверок: у оценщика параметризован только вход (`input.loadTokenRatio?.(input.modelName())`
вместо замыкания — та же ленивая лямбда).

**Публичная поверхность не изменилась** — те же **8 имён** (`diff` переписи по AST
пуст): `runSubagent`, `SubagentRunConfig`, `SUBAGENT_MAX_ATTEMPTS`,
`SUBAGENT_RETRY_DELAYS_MS`, `SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable`,
`runSubagentWithQueueDrain`, `MAX_CHILD_QUEUE_DRAIN`. Тесты `src/engine/tools/task/`
не правились (419 зелёных, `run-cycle.test.ts` — 147), полный core зелёный; гейты
`typecheck`/`lint`/`warnings`/`size`/`layers`/`adr-check` — 0/OK. Потолок `run-cycle.ts`
снижен `3 865 → 3 698` тем же диффом; `prepare-turn.ts` (416) ниже порога 800.

**Осознанный остаток в теле:** `try`/`while`-скелет цикла, ресурсы прогона
(`cancelToken`, `childEvaluator`, `childApprovalManager`, `childLifecycle`,
`childHeartbeat`, провайдер), retry-цикл вызова провайдера со стримом (`K2c`),
батч тулов и финализация (`K2d`/`K2e`). `child-todo-state`/`syncStateMessages` цикл не
вызывает (state-сообщение `todos_updated` пишут создание/продолжение ребёнка) —
выносить нечего, поведение не менялось.

**Декомпозиция (run-cycle, шаг K2a):** объект состояния цикла и модульные хелперы тела
вынесены из `core/src/engine/tools/task/run-cycle.ts` (`4 144` → **3 865** строк):

- `task/cycle-state.ts` (**177**) — интерфейс `SubagentCycleState` (все мутабельные
  накопления прогона/шага: `subagentUsage`, `iterationUsageCommitted`, `stepUsage`,
  `stepCost`, `stepMessageId`, `lastPublishedReasoning`/`lastPublishedContent`,
  `finalContent`, `subagentDenied`, `doomHardStop`, `allSubagentToolCalls`,
  `stepToolResults`, `stepLimitStep`, `emptyResponseAttempts`, `outputLimitStreak`,
  `childCompactions`) и `createCycleState()`; тип `SubagentToolCallRecord` переехал сюда же
  (им типизированы оба аккумулятора вызовов);
- `task/phases/context.ts` (**172**) — `loadSubagentSecretsMap`,
  `applySubagentContentFilter`, `readChildTodos`, `todoMetadata`,
  `resetChildRecoveryBudget`, `resolveChildEffectivePermission`: у всех явные входы, ни
  одного замыкания на локальные переменные цикла (это условие будущих фаз, K2b+);
- `task/phases/tool-plan.ts` (**93**) — типы плана вызова `SubagentToolEvents`,
  `SubagentToolExecution`, `SubagentToolPlanBase`, `SubagentToolPlan`.

**Тело цикла — только `st.`-квалификация.** Объявления накоплений заменены одним
`const st = createCycleState()`; обращения идут через `st.<поле>`. Семь полей шага
переинициализируются в начале итерации там же, где стояли объявления (`st.stepLimitStep = …`,
`st.stepMessageId = generateId()`, `st.stepToolResults = []`, `st.lastPublished* = ''`,
`st.stepUsage = undefined`, `st.stepCost = null`) — порядок, условия и выражения те же,
поэтому семантика повторов/сбросов не сдвинулась.

**Вне `SubagentCycleState` осознанно остались:** ресурсы и хендлы (`cancelToken`,
`childEvaluator`, `childApprovalManager`, `childLifecycle`, `childHeartbeat`, провайдер),
производные конфигурации (`effectiveMaxSteps`, `derivedPermission`, `retryMaxAttempts`/
`retryDelaysMs`, `subagentMaxInputTokens`, `doomMode`), история запроса `messages` (её
меняют все фазы — переедет вместе с подготовкой хода, K2b) и чистые локальные величины
итерации, не пересекающие границу фазы (`accumulatedContent`, `toolCalls`, `reasoning`,
`iterationUsage`, `stepFinishReason`, `stepModel`/`stepProvider`, `llmFailure`,
`outputLimitPrefix`, `stepLimitStepDone`).

**Дословность** (две автоматические сверки): (1) перенесённые 11 единиц совпадают
байт-в-байт с исходными, кроме добавленного `export`; (2) после снятия `st.`, возврата
семи объявлений шага и снятия перечисленных импортов файл совпадает с исходным построчно
(3 833 строки) — то есть иных правок в теле нет.

**Публичная поверхность не изменилась** — те же **8 имён** (`diff` переписи по AST пуст):
`runSubagent`, `SubagentRunConfig`, `SUBAGENT_MAX_ATTEMPTS`, `SUBAGENT_RETRY_DELAYS_MS`,
`SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, `sleepAbortable`, `runSubagentWithQueueDrain`,
`MAX_CHILD_QUEUE_DRAIN`. Тесты не правились (419 в `src/engine/tools/task/`, полный core
зелёный), гейты `typecheck`/`lint`/`warnings`/`layers`/`size`/`adr-check` — 0/OK.

✅ Реализовано (2026-10-15). Итог по объектам (было → стало) и состояние на 2026-12-11:

| Объект | Было | Стало | Сегодня | Результат |
|---|---|---|---|---|
| `ui/lib/api/synthApi.ts` | 2 596 | 161 | 865 | `lib/api/*` (32 домена) + barrel; контрактный тест; фасад подрос, но под порогом |
| `shared/types/index.ts` | 1 452 | 51 | 149 | `types/*` (12 модулей) + barrel; экспорты идентичны |
| `ui/panels/LeftPanel.tsx` | 2 230 | 59 | 63 | `panels/left-panel/*` — шов держится |
| `core/server/app.ts` | 2 014 | 380 | 951 | `server/app/*` (7 модулей); основная масса переехала в `app/deps.ts` (2 535) |
| `backend/app.ts` | 1 738 | 286 | 615 | `backend/src/app/*` (5 модулей); то же — `app/deps.ts` (3 516) |
| `core/engine/tools/task.ts` | 1 926 | 29 | 32 | `engine/tools/task/*` (7 модулей); вынесенное стало `task/run-cycle.ts` (4 186) |
| `core/engine/orchestrator.ts` | 5 393 | 3 777 | 12 522 | `engine/orchestrator/*` (9 модулей) + `phases/*`; `_processMessage` 1 668 → ~980 → 1 404 |

Поведение не менялось; полный прогон (5084 теста) зелёный; каждый шаг — отдельный коммит с обновлением `AGENTS.md`/roadmap.

**Осознанный остаток (6b-2):** тело цикла Tool Use внутри `_processMessage` (~980 строк: hooks/permissions/doom-loop/IPI/lazy/`plan_*`/`project_*`). Отложено по решению: часть максимально связана локальным состоянием и обработчиками, риск изменения поведения выше пользы. При настоящей волне декомпозиции разбирать первым — это самый дорогой участок.

**Декомпозиция (orchestrator, шаг O1):** сборка `ToolContext` вынесена из
`core/src/engine/orchestrator.ts` (`12 522` → **`12 179`** строк) в
`orchestrator/tool-context.ts` (**678**):

- `buildToolContext(params, deps)` — прежний `_buildToolContext` (**454** строки) с
  телом дословно; `ToolContextInput` (входы вызова) остался в фасаде, а
  `ToolContextDeps` (**86** полей) — всё, что метод читал у `this`. Метод класса стал
  тонким делегатом: `_toolContextDeps(session)` собирает зависимости в момент вызова,
  `_buildToolContext` — три строки, сигнатура и возвращаемый тип те же.
- `resolveWorkspaceSubPath` — реализация переехала туда же (её значение уходит в два
  поля `extra`: порт исполнения и песочный пул, оба считаются от `workspacesRoot` и
  рабочего каталога хода); публичная точка входа фасада осталась прежней и делегирует.

**Как передано состояние.** Зависимости — явным объектом `ToolContextDeps`, значения
читаются в момент сборки контекста (как раньше — обращением внутри метода): живые
геттеры (`getBackgroundEnabled`, `getSubagentMaxInputTokens`, `getRecoveryBudget`,
`getSshMode`, `getWorkspaceOutsideRootPolicy`, `getProtectedPaths`/`…Enabled`,
`getMcpNetworkPolicy`, `getAutomationRuntime`/`getMoveService`/`getTimerService`,
`getRequestSessionService`) вызываются поздно, снимки-поля (`securityConfig`,
`runtimeDeps`, `activeRuns`, `workspaceManaged`, …) едут значениями, функции-швы
(`prepareRequestMedia`, `findForbiddenModelAccess`, `skillScopeFor`,
`grantRestoredSessionAllow`, `resolveMcpServers`, `wrapProviderWithGateway`,
`register/unregisterCancelToken`, `saveAssistantMessage`) — замыканиями, поэтому модуль
не знает класса и не создаёт состояния. Секреты и сессии не материализуются: в deps
едут порты и резолверы, как и раньше.

**Дословность** (построчный `diff` с нормализацией отступа тела метода): совпадает
байт-в-байт, кроме **двух** механических мест, и оба объявлены — доступ к членам
(`this._X` → `deps.X`) и `createCompressionSummarySaver(this._saveAssistantMessage.bind(this))`
→ `createCompressionSummarySaver(deps.saveAssistantMessage)` (`.bind(this)` переехал в
сборщик deps — та же функция-объект). Плюс в шве медиа `session` замкнут в deps
(`prepareRequestMedia: (messages, target) => this._prepareRequestMedia(messages, session, target)`),
поэтому вызов в модуле стал `(messages, target)` — набор и порядок аргументов шва те же.

**Публичная поверхность не изменилась** — перепись по AST (экспорты модуля + публичные
члены `ChatOrchestrator` с сигнатурами) до/после: `diff` пуст. `ToolContextInput` и
`ModelPricing` остались объявлены в фасаде; модуль берёт их **только типом**
(`import type`), рантайм-цикла модулей нет. Тесты `src/engine/orchestrator*` не
правились; гейты `typecheck`/`lint`/`warnings`/`size`/`layers`/`adr-check` — 0/OK.
Потолок `orchestrator.ts` снижен `12 522 → 12 179` тем же диффом; `tool-context.ts`
(678) ниже порога 800, в бюджет не попадает.

**Декомпозиция (orchestrator, шаг O2):** первая фаза шага цикла Tool Use вынесена в
`orchestrator/phases/tool-loop-prepare.ts` (**411**; `orchestrator.ts` `12 179` → **`12 079`**).
Фаза — всё, что стоит до вызова модели: проверка отмены (`cancelToken` + персистентный
`isCancelRequested`) со снятием вопросов, гашение `interrupted`, mid-turn сжатие
(ADR-119, `MAX_MID_TURN_COMPRESSIONS` — единственный источник), инъекции steering
(ADR-104), предохранитель бюджета шага (ADR-157), одноразовая ремарка о провале тула,
флаг шага-лимита, доставка медиа через единственный шов `prepareRequestMedia`
(ADR-115/инвариант 39) и сборка `stepMessages` с префиллом «только текст» на
шаге-лимите. Результат фазы — `ready` (с `stepMessages`, `stepLimitStepDone`,
`budgetStop`, счётчиками сжатий/ремарки) либо `stop/reason:'cancelled'`: два прежних
`break`/ранних выхода стали результатом, тело цикла разбирает их как раньше.
Среда оркестратора едет явно (`ToolLoopPrepareDeps`): `isCancelRequested`,
`cancelSessionQuestions`, `tryMidTurnCompression`, `applySteerInjections`,
`checkBudgetStep`, `prepareRequestMedia`, `estimatePromptChars`, `contextConfig`.
Дословность: `diff` тела с нормализацией отступа и объявленных замен (`this._X` →
`deps.X`, `break` → `return {kind:'stop'}`) — пуст. Поверхность фасада (AST) — без
изменений; тесты `src/engine/orchestrator*` не правились; гейты 0/OK.

**Декомпозиция (orchestrator, шаг O3):** пролог хода вынесен в
`orchestrator/phases/tool-loop-start.ts` (**484**; `orchestrator.ts` `12 079` → **`11 902`**).
Фаза — всё, что оркестратор резолвит **до** цикла Tool Use: принципал хода и
идентичность тулов проектов/сессий, проект сессии и проектный allowlist агента
(`agent_forbidden` с подменой на дефолт проекта), контекст authority, старт
прогона и debug-коллектор, рабочий каталог с привязкой к worktree и периметр
сессии (`allowedRoots`), режимы plan/act, хук `message_received` (ADR-030),
эффективные права, определение агента и лимит шагов, профили исполнения и
браузера (PROP-135), перечитывание доступности внешних программ и **ранние
выходы** хода (системные сообщения, `/`-команды, micro-first — фаза
`process-early`).
Результат — `go` с состоянием хода (`ToolLoopStartState`, 24 поля) либо `stop` с
готовым результатом: два прежних ранних `return` (запрещённый агент проекта,
исчезнувший каталог worktree) и ранний ответ становятся значением. Среда едет
явно (`ToolLoopStartDeps`, 18 полей): снимки (`projectStore`, каталоги профилей,
`defaultPlanMode`, `hooks`) и функции-швы (резолверы роли/принципала, права,
эвалуатор с authority-хуками, каталог/worktree, доступность программ, ранние
выходы, авто-имя после раннего ответа). Значения, которые `_processMessage`
переопределяет дальше (каталог/worktree, проект, режимы, права), вызывающий
держит в `let` — порядок и поведение прежние.
Дословность: `diff` тела с нормализацией отступа и объявленных замен (`this._X`
→ `deps.X`, `return X` → `return { kind: 'stop', result: X }`, объявления `let` →
`const` там, где присваивания остались у вызывающего) — пуст. Логика авто-имени
после раннего ответа (`_getProvider` + `_maybeAutoTitle`) осталась в фасаде
приватным методом `_autoTitleAfterEarlyResponse` — в модуль уезжает один шов.
Константа `DEFAULT_MAX_ITERATIONS` переехала к единственному читателю (в фазу).
Поверхность фасада (AST) — без изменений; тесты `src/engine/orchestrator*` не
правились; гейты 0/OK.

**Декомпозиция (orchestrator, шаг O4a):** объект состояния хода вынесен в
`orchestrator/tool-loop/cycle-state.ts` (**298**; `orchestrator.ts` `11 902` → **`11 761`**)
по образцу `task/cycle-state.ts` (K2a): `ToolLoopState` — **43** накопителя хода
(история и инструменты шага, счётчики шагов/сжатий/повторов, аккумуляторы
финального ответа — текст/размышления/usage/стоимость/медиа, исход хода и
фоллбеки, deny-петля и doom-loop, записи шагов стрима, предохранитель бюджета) и
`createToolLoopState()` — начальные значения без поведения. В `_processMessage` —
один `const st = createToolLoopState()` и квалификация обращений (`st.foo`).
**Механическая замена, логика байт-в-байт**: у каждого объявления снято
`let`/`const` и типовая аннотация (`let X: T = INIT;` → `st.X = INIT;`),
объявления без инициализатора удалены (значение даёт фабрика), shorthand-свойства
объектов (`{ finalUsage }`) стали `{ finalUsage: st.finalUsage }` (позиции — из
AST), тексты комментариев-доков переехали в модуль — единый источник. Порядок
присваиваний и условия прежние. Вне состояния осознанно остались флаг
жизненного цикла `turnStarted` (`try`/`finally`, объявлен до создания `st`),
производные константы (`turnId`, `stepModelId`), ресурсы/хендлы (`cancelToken`,
`toolAbortController`, `permissionEvaluator`, `debugCollector`) и чистые
локальные величины итерации.
Доказательство: нормализованный `diff` тела `_processMessage` (HEAD ↔ факт, по
**1 950** строк кода после снятия комментариев; объявленные нормализации —
снятие `st.`/shorthand-формы на новой стороне, `let/const`+тип — на старой) —
**пуст** (`tmp/norm-o4a.py`). Поверхность фасада (AST) — без изменений;
перепись `events/publish-census`/`session-updated-census` не тронута (пути
публикаций не двигались); тесты не правились; гейты 0/OK.

**Декомпозиция (orchestrator, шаг O4b):** вызов провайдера и стрим шага вынесены в
`orchestrator/phases/tool-loop-call.ts` (**630**; `orchestrator.ts` `11 761` → **`11 513`**).
Фаза — всё, что шаг делает между собранным запросом и решением об исходе: ресурсы шага
(индекс шага и идентификатор его сообщения, `StreamTiming`, черновик частичного стрима,
`step.started`, серверный снимок живого шага), effort вызова (ADR-117), предохранитель
контекстного окна (`assertContextFits`, блокировка — только по окну ИЗ КАТАЛОГА), сам
`provider.chatAsync` и обработка чанков (текст/размышления/блоки reasoning, `part.delta`/
`part.updated`, usage шага, `finish_reason`, живой снимок), накопление расхода **хода**
(ADR-102: `turnUsage`, стоимость по валютам, компонентная развязка, дельта-учёт бюджета
ADR-157) и нормализация блоков reasoning (`iterationBlocks`, `allReasoning`).
Результат — union (`ToolLoopCallResult`): `ok` с накоплениями шага, `cancelled` («Стоп»),
`interrupted` (прерывание генерации, ADR-104), `error{error,errorType,overflow}`
(тип — единственным классификатором `engine/llm-error.ts`, своего разбора нет).
Среда едет явно (`ToolLoopCallDeps`): порт сессий, период персиста черновика, оценки
промпта/модели/цены, политика окна, проба окна, резерв вывода, бюджеты.
Дословность: построчный `diff` (нормализация — снятие комментариев/отступов и
квалификации `deps.`) — расхождения только объявленные: `this._X` → `deps.X` (9 имён),
каркас фазы (`let iterationBlocks`, `makeStep`, `try`/`catch`, возвраты union'а) и подъём
объявления `const iterationBlocks: Array<…> =` → `iterationBlocks =` (переменная нужна
снимку шага на любом исходе). Логика байт-в-байт. Поверхность фасада (AST) — без
изменений; `provider-call-census` (инвариант 39) переписан **без ослабления**: запись
`orchestrator.ts` (seam) заменена на `phases/tool-loop-call.ts` (`delegated`, шов —
`phases/tool-loop-prepare.ts`), а `orchestrator.ts` остался в переписи как `service`
для aux-вызова обработчика вложения (`_deriveAttachment`).

**Декомпозиция (orchestrator, шаг O6):** исход шага вынесен в
`orchestrator/phases/tool-loop-outcome.ts` (**729**; `orchestrator.ts` `11 513` → **`11 032`**).
Фаза получает исход вызова (O4b) и решает/фиксирует ровно то, что раньше решалось в теле
цикла: прерывание генерации (ADR-104: сообщение шага + `step.finished`, ход продолжается),
«Стоп» (ADR-005: persist сообщения отмены, `stream.cancelled`, `step.finished`,
`turn.finished`), сбой вызова (один повтор после сжатия контекста — `retry`; иначе черновик
закрывается ошибкой, шаг и ход получают `error`-статус), лимит вывода (ADR-041 ×
continuation: инструкция продолжить обрезанный ответ, «reasoning-only» обрезка и
исчерпанная серия — терминальный `output_limit` с фоллбек-текстом), финальный ответ
(`st.finalContent`, черновик → сообщение хода) и шаг с вызовами (`draft.finalize`,
`part.updated` вызовов, `step.finished` с `ord`/таймингами, запись шага-лимита).
Результат — решение (`ToolLoopOutcomeResult`): `terminal{result,turnFinished}`,
`retry`, `next-step`, `final`, `step-done`, `failed{error}`. Исполнение решений осталось
в теле цикла (`continue`/`break`), а **эпилог метода** (`runProcessFinalize`, `catch`/
`finally`) — в фасаде **осознанно**: он работает с ресурсами прогона (`turnStarted`,
`_streamSessions`, `_cancellationTokens`) и его результат — `ProcessMessageResult` самого
`_processMessage`; вынос потянул бы за собой смену владельца ресурсов, а не шов.
Терминальные возвраты фасада (`{}` при отмене, `_handleLlmFailure` при сбое) собираются там
же, где и раньше: фаза отдаёт решение и ошибку, фасад снимает флаг/токен и возвращает
результат — порядок прежний (`turn.finished` → `turnStarted=false` → токен → возврат).
Дословность: построчный `diff` — расхождения только объявленные: `this._X` → `deps.X`
(9 имён), каркас ветвей по `called.kind`, `continue`/`break` → `return { kind: … }`,
`turnStarted = false`/`_cancellationTokens.delete` (переехали в фасад по флагу
`turnFinished`), и перенос классификации ошибки в O4b (`isOverflow`/`rawErrorText` → поля
`overflow`/`errorType`). Поверхность фасада (AST) — без изменений: `git diff` переписи
экспортов и публичных членов пуст, приватные члены — надмножество (добавлены только
`_toolLoopCallDeps`/`_toolLoopOutcomeDeps`). Тесты `src/engine/orchestrator*`,
`src/engine/permission`, `events/*-census` не правились; гейты 0/OK.

**Декомпозиция (orchestrator, шаг O5a):** батч тулов вынесен из тела цикла пятью
модулями (в сумме **2 859**; `orchestrator.ts` `11 032` → **`9 279`**) — по естественным швам,
а не по двум файлам из плана: `prepareToolCall` один занимает ~690 строк, поэтому
граница легла по шагам батча.

- `phases/tool-loop-result.ts` (**496**) — типы `ToolCallPlan`/`ToolCallExecution`/`ToolCallEvents`,
  `toolExecErrorResult`, события `tool_call.*`, IPI-фильтр с lazy-инструкциями, обёртка исполнения;
- `phases/tool-loop-permission.ts` (**390**) — `applyPermissionDeny` (ADR-030/ADR-029),
  `trackDoomLoop` (ADR-070), `buildPermissionApproval` (ADR-106 Ф3), `MAX_REPEATED_DENY_COUNT`;
- `phases/tool-loop-plan.ts` (**796**) — разбор аргументов (обрезанный JSON — ADR-041),
  хук, права, журнал решений, doom-проверка, `ask`-план и план исполнения вызова;
- `phases/tool-loop-commit.ts` (**674**) — фиксация результата вызова (персист `tool`-сообщения,
  режим/проект с пересборкой реестра инструментов, `post_tool_use`, `fs.changed`),
  сверка сегмента подтверждений (PROP-127 T5: грант «в сессии» — барьер, каскад ADR-127,
  авто-одобрение соседа с публикацией `permission.replied`);
- `phases/tool-loop-execute.ts` (**503**) — драйвер батча: `step.tools.*`, сегменты
  (`TOOL_BATCH_BARRIER_TOOLS`), `runToolBatch`, `metadata.tool_results`.

Тело цикла заменило блок вызовом фазы и разбором возвращённого состояния; 21 импорт ушёл
вместе с кодом. Дословность — нормализованный `diff` (20 из 21 блока совпали; оставшийся
— сегмент `resolveSegmentApprovals`, где границы в скрипте сверки размечены вокруг
пересобранного `createPermissionEvaluator` — код сверен вручную, расхождений нет).
**Перепись подтверждений усилена:** `backend/src/app/approval-ws.test.ts` теперь ловит и
вызов через деструктурированный хелпер (`publish(sid, 'permission.replied', …)`), а не
только `bus.publish(…)` — иначе публикация могла уйти мимо переписи при таком переносе;
файл-источник записи переведён на `phases/tool-loop-commit.ts` (решение то же).

**Декомпозиция (orchestrator, шаг O5b-1):** ранний путь ввода вынесен в
`orchestrator/command-handlers.ts` (**657**; `orchestrator.ts` `9 279` → **`8 828`**) — `/`-команды,
`$name`-скиллы и `!name args`-скрипты вместе с их приватными хелперами единственного
потребителя. Границы — по естественному шву «раннее распознавание пользовательского ввода»:

- `handleCommand` (ADR-126 §1) — builtin/unknown/denied/unavailable дают локальный ответ
  (`user`+`assistant` помечаются `ephemeral`), template/skill/bundle инжектируют рендер в
  сообщение и возвращают управление обычному пути, `/summary`/`/compact` — прямая ручная
  суммаризация (ADR-119, гейт `canRunManualCompression` переехал сюда же);
- `handleDollarSkills` (§3) — тело скилла добавляется к user-сообщению с сохранением текста и
  медиа-частей (`replaceTextPart`, ADR-115), гейты trust/scope/binding/capabilities — через
  `resolveDollarSkills`;
- `handleScriptRun` (§5) — гейты режима плана, внешнего канала, trust и `permission.rules.script`,
  журнал исполнений ADR-136 (`started`/`finished` одним `execution_id`, только метаданные) и
  локальный ответ по таблице кодов доменной ошибки (`ScriptError` → ключ i18n).

`handleCommand`/`handleDollarSkills`/`handleScriptRun` в классе — тонкие делегаты с теми же
сигнатурами (вход — `ProcessCommandArgs`: дублирующая копия его формы в фасаде снята, тип
остался один — в `phases/process-early.ts`), среда едет явно (`CommandHandlerDeps`, 19 полей:
порты `commandRuntime`/`skillRuntime`/`scriptService`, журналы `commandAudit`/`permissionAudit`,
шина, порт исполнения, `runtimeDeps`, `sessionManager`, `optimizer`, резолверы
агента/прав/проекта/scope'ов и швы `publishFsChange`/`finishLocalCommand`/`handleSummarization`).
Контур прав не менялся: inline shell `` !`cmd` `` решается **только** `PermissionEvaluator` хода
(тот же периметр `allowedRoots`, тот же потолок authority), `ask` трактуется как отказ, а
неразрешённый вызов в журнал решений не пишется.

Константы и хелперы переехали к единственному читателю: `SCRIPT_COMMAND_PREFIX`,
`ScriptReplyKey`, `SCRIPT_ERROR_I18N`, `countScriptArguments`, `canRunManualCompression` (стал
функцией модуля, как и `replaceTextPart`), поэтому из фасада ушли 8 импортов и ставшая
лишней `CompressionMode`. Дословность: нормализованный `diff` (снятие отступа члена класса,
комментариев и квалификации `this._X` → `deps.X`, канонические заголовки сигнатур) — по
**363** строкам кода с обеих сторон **пуст** (`tmp/proof-o5b1.py`). Поверхность фасада
(AST) — без изменений: экспорты и публичные члены `ChatOrchestrator` те же, приватные —
надмножество (добавлен `_commandHandlerDeps`, снят `_canRunManualCompression`, у которого не
осталось потребителей в фасаде). Переписи `events/*-census` не тронуты (публикации
`command.invoked`/`command.inline_shell`/`skill.invoked` переехали байт-в-байт и в реестрах
событий не значатся); тесты `src/engine/orchestrator*` не правились; гейты 0/OK. Потолок
`orchestrator.ts` снижен `9 279 → 8 828` тем же диффом.

**Декомпозиция (orchestrator, шаг O5b-2):** восстановление открытых tool-вызовов вынесено в
`orchestrator/resume-open-calls.ts` (**256**; `orchestrator.ts` `8 828` → **`8 692`**).
Модуль — весь проход начала хода (ADR-155, аддендум): свой `AbortController` на проход
(живёт до конца прохода, абортится сигналом хода — «Стоп» прерывает и replay), per-session
MCP-скоуп (`resolveMcpDecisions` → активный набор), **один вход проверки прав** на два
потребителя (`evaluateCall`: переисполнение `recovery:'replay'` и исполнение
подтверждённого вызова — второй сборки нет, иначе пути расходятся в правах ADR-025/ADR-029),
единый исполнитель `createTurnRepairToolRunner` (реестр → MCP-скоуп → переоценка прав →
`ToolContext` хода → исполнение → IPI-фильтр ADR-146), сборка доменных резолверов
(`createTurnRepairResolvers`: `question`/`approval`, тот же шов «Разрешить в сессии», что у
живого пути) и сам шов `repairOpenCallsBeforeTurn`. Вызывается подготовкой хода
(`phases/process-setup.ts`, шаг `repairOpenCalls`) — то есть на входе **следующего** прогона,
не в boot; `repairToolPairing` в `GatewayProvider` остаётся страховкой на отправке, а не
заменой инварианту. ADR-155 сохранён дословно: `task` с durable `parent_call_id`
доигрывается ребёнком, `question`/`approval` ждут ответа человека (перевзвод ожидания),
прочие — tombstone.

Среда едет явно (`RepairOpenCallsDeps`, 13 полей): резолвер MCP-решений, шов реестра тулов
(`getToolDef`), единственная сборка `ToolContext`, политика IPI (`securityConfig` +
`dictionaryStore`), порты ожиданий (`questionService`, `approvals`, `grantRestoredSessionAllow`),
порт сессий и шина, периметр (`getProtectedPaths`/`getProtectedPathsEnabled`) и `runtimeDeps`.
Метод класса — тонкий делегат с той же сигнатурой; тип входа `RepairOpenCallsTurnInput`
остался объявленным в фасаде (модуль берёт его **только типом** — рантайм-цикла нет).
Дословность: нормализованный `diff` (снятие отступа/комментариев, `this._X` → `deps.X`,
канонический заголовок, сборка источника ожиданий свёрнута в деп фасада, реестр тулов
приходит швом) — по **96** строкам кода с обеих сторон **пуст** (`tmp/proof-o5b2.py`).
Поверхность фасада (AST) — без изменений (добавлен приватный `_repairOpenCallsDeps`, снят
класс-метод, ставший делегатом); из фасада ушли 4 импорта и тип `ToolDefinition`; переписи
`events/*-census`, `backend/src/app/approval-ws.test.ts`, `session-write-census` — не
правились (пути публикаций и записи не двигались); тесты не правились; гейты 0/OK. Потолок
`orchestrator.ts` снижен `8 828 → 8 692` тем же диффом.

### Что осталось (волна декомпозиции)

Гейт и честный статус — сделано; сама декомпозиция идёт волной. Порядок (риск × польза, по
фактическим размерам):

1. ~~`core/src/server/app/deps.ts`~~ — **сделано в 15 шагов**: `createStandaloneDeps` 3 802 →
   **1 824** строки, из него вынесены 15 доменных сборщиков (`app/*.ts`: runtime-политики,
   исполнение/терминалы, телеметрия, каталог провайдеров/моделей, MCP, фоновые прогоны,
   менеджер сессий, шина/очередь/вопросы, пайплайны, автоматизации, бюджеты/контекст,
   перенос/архив, плагины, событийный контур, сборка оркестратора) — по одному коммиту на
   домен, каждый с построчной сверкой переноса и полным прогоном core+backend.
   ~~`backend/src/app/deps.ts`~~ — **сделано в 14 шагов (B1–B14)**: `createBackendDeps`
   3 516 → **1 875** строк, 14 доменных сборщиков (`runtime-policies`, `mcp-services`,
   `telemetry`, `provider-catalog`, `session-lifecycle`, `background-runs`, `queue-services`,
   `pipeline-services`, `automation-services`, `budget-services`, `move-archive-services`,
   `plugin-services`, `event-ingress`, `orchestrator-services`). В `deps.ts` остались швы
   композиционного корня: хранилище, `processMessage`, `resumeAfterQuestion`, отложенное
   boot-восстановление, Authority-слой, `live`-аксессоры и `return {…}`.
2. `core/src/server/routes/sessions.ts` (6 783 → **2 113**, волна S идёт: шаг S1 —
   вопросы сессии `routes/sessions-questions.ts`, шаг S2 — заметки `routes/sessions-notes.ts`,
   шаг S3 — ссылки/merge `routes/sessions-references.ts`, шаг S4 — жизненный цикл
   `routes/sessions-lifecycle.ts`, шаг S5 — оптимизация контекста
   `routes/sessions-optimization.ts`, шаг S6 — подтверждения прав
   `routes/sessions-permissions.ts`, шаг S7 — сжатие контекста
   `routes/sessions-compact.ts`, шаг S8 — фоновые действия и восстановление
   `routes/sessions-recovery.ts`, шаг S9 — история сообщений и durable-метки
   просмотра `routes/sessions-messages.ts`, шаг S10 — приём сообщения
   `routes/sessions-prompt.ts`, шаг S11 — CRUD/сводки/«Стоп»
   `routes/sessions-crud.ts`, шаг S12 — MCP-скоуп/секреты/дерево
   `routes/sessions-scope.ts`, шаг S13 — CRUD/сводки/«Стоп» разнесены по нормам
   размера (`routes/sessions-crud.ts` 1 736, `routes/sessions-summary.ts` 323,
   `routes/sessions-abort.ts` 123), шаг S14 — CRUD разнесён до нормы: все файлы
   группы ≤ 800 (`sessions.ts` 2 129, `sessions-list.ts` 308,
   `sessions-create.ts` 271, `sessions-item.ts` 195, `sessions-update.ts` 687,
   `sessions-update-steps.ts` 478, `sessions-permission-rules.ts` 116,
   `sessions-common.ts` 103; `sessions-crud.ts` удалён) — объект 2 **закрыт**:
   ни один файл волны S не выше порога) —
   по группам роутов (CRUD, сообщения/очередь, архив,
   перенос, экспорт); риск ниже среднего (есть матрица доступа `session-idor-matrix.test.ts`) (~2 д).
3. ~~`ui/src/stores/transportStore.ts`~~ — **закрыт волной T**: 5 564 → **387**; вынесены
   `transport/history.ts` (728), `live-turn.ts` (761), `connection.ts` (486), `queue.ts` (432),
   `event-seq.ts` (34), `primitives.ts` (25) и диспетчер событий `transport/dispatcher/` (10 файлов,
   макс. 445). Публичная поверхность фасада неизменна (AST-перепись 31 имя, `diff` пуст), 73 файла
   `transportStore.*.test.ts` не правились.
4. ~~`core/src/engine/tools/task/run-cycle.ts`~~ — **закрыт волной R**: 4 186 → **1 998**
   (K1 `retry-policy`/`queue-drain`; K2a `cycle-state` + `phases/context`; K2b `prepare-turn`;
   K2c `call-provider`; K2d `execute-tools`; K2e `finalize-turn`; K3a `phases/finalize/` по исходам;
   K3b `phases/tools/` по шагам). Все модули в норме 800 (макс. 599); сам `run-cycle.ts` остался
   скелетом (1 998, потолок бюджета) — кандидаты K4 перечислены в шапке модуля.
5. `core/src/engine/orchestrator.ts` (12 522 → **8 692**, волна O: шаг O1 — `ToolContext`
   вынесен в `orchestrator/tool-context.ts` (678); шаг O2 — подготовка шага вынесена в
   `orchestrator/phases/tool-loop-prepare.ts` (411); шаг O3 — пролог хода
   `phases/tool-loop-start.ts` (484); шаг O4a — объект состояния хода
   `tool-loop/cycle-state.ts` (298); шаг O4b — вызов провайдера `phases/tool-loop-call.ts` (630);
   шаг O6 — исход шага `phases/tool-loop-outcome.ts` (729); шаг O5a — батч тулов пятью модулями
   (`phases/tool-loop-{result 496, permission 390, plan 796, commit 674, execute 503}.ts`);
   шаг O5b-1 — обработчики `/`, `$` и `!`-ввода `orchestrator/command-handlers.ts` (657);
   шаг O5b-2 — восстановление открытых вызовов `orchestrator/resume-open-calls.ts` (256)).
    **шаг O7** - resume-путь саб-агента вынесен в `orchestrator/subagent-resume.ts` (**631**;
    `orchestrator.ts` `8 692` -> **`8 423`**): `startSubagentResume`/`_beginSubagentResumeRun`/
    `replayOpenTaskCalls`/`_replayChildResume`/`_subagentResumeDeps` - тонкие делегаты фасада,
    тело - модульные функции со средой через `SubagentResumeDepsSource` (порядок вычисления
    сохранён: `instanceId` читается в маркере прогона, не в сборщике - как на HEAD). Дословность:
    нормализованный `diff` перенесённого блока пуст после объявленных расхождений
    (`tmp/proof-o7.py`); гейты 0/OK, 154 теста зелёные.
    **шаг O8a** — типы и публичные объявления вынесены из пре-классовой части
    (`orchestrator.ts` `8 423` -> **`7 473`**): `orchestrator/types.ts` (**217**) —
    `ToolContextInput`, `RepairOpenCallsTurnInput`, `ProcessMessageResult`,
    `RestoredApprovalOutcome`, `PromptDiagnostics`, `PermissionGrantTrigger`,
    `ModelPricing`, внутренние типы мемоизации инструкций и реэкспорты
    (`AssistantMessageStatus`, `MemoryContextEntry`); `orchestrator/options.ts`
    (**570**) — `OrchestratorOptions` (составной: `extends OrchestratorCoreOptions,
    OrchestratorRuntimeOptions`, поля перенесены дословно) и `OrchestratorCoreOptions`;
    `orchestrator/options-runtime.ts` (**311**) — `OrchestratorRuntimeOptions`.
    Составное объявление — вынужденное: 781 строка полей + 63 импорта не влезают в
    потолок 800 одним модулем, а `extends` даёт ровно тот же набор полей (проверено
    взаимной присваиваемостью и равенством `keyof`). `resolveWorkspaceSubPath` —
    реэкспорт из `orchestrator/tool-context.ts` (реализация уже жила там, обёртка
    удалена). Поверхность: AST-перепись модуля (12 имён) и класса (51 публичный член)
    — `diff` пуст; перенесённые блоки байт-в-байт (сверка по диапазонам строк).
   **Осталось в файле:** скелет `_processMessage` (573), конструктор (387 — публичная
    сборка опций) и его сборщики депсов (`_toolContextDeps` 106,
   `_processSetupDeps`/`_processFinalizeDeps`/`_repairOpenCallsDeps`/`_commandHandlerDeps`),
    `_subagentResumeDeps` вынесен шагом O7 (источник `_subagentResumeDepsSource` - 45 полей);
   публичные методы фасада (`getPromptInfo` 143, `startSubagentResume` 104 и пр.),
   `_injectToolAttachments` (142), `_tryMidTurnCompression` (123), резюме саб-агента
   (`_beginSubagentResumeRun` 111 + `startSubagentResume` 104 + `_subagentResumeDeps` 100),
   персисты (`_saveAssistantMessage` 93, `_handleInterruptedGeneration` 110) — 188 членов класса,
   около 6 800 строк.
   **Честная оценка нормы 800:** недостижима выносом швов — только конструктор (387) и скелет
   `_processMessage` (573) вместе дают **960** > 800, а это несократимые в текущей конструкции
   части (сборка опций и оркестрация фаз). Реалистичный следующий шаг — не «догнать 800», а
   осознанно *держать потолок бюджета*: ещё ≈3–5 шагов выноса (резюме саб-агента, персисты +
   `*Deps`-обвязка, `_injectToolAttachments`/`_tryMidTurnCompression`) дают ≈2 000–2 500 строк —
   скелет с одной ответственностью. Норма 800 для этого файла требует **разделения самого
   класса** (сервисы резюме/персиста/композиции отдельными объектами), а не очередного шва —
   это отдельное решение, а не шаг волны.
   **шаг O9a** — запись в историю по ходу вынесена в `orchestrator/persistence-turn.ts`
   (**506**; `orchestrator.ts` `7 473` -> **`6 190`**): результат вызова инструмента,
   результаты шага, метка хода реплики, снятие вопросов хода, прерванная генерация,
   служебное сообщение и durable-запись лимита вывода, state-сообщение смены режима,
   плюс хелперы оценки usage/стоимости. Методы фасада удалены — вызовы идут напрямую
   в модуль (`bindSource` в `_depsSource()`).
   **шаг O9b** — медиа и вложения вынесены в `orchestrator/media.ts` (**630**;
   `orchestrator.ts` `6 190` -> **`5 534`**): порты вложений
   (`getAttachmentHydrateDeps`/`getAttachmentService`/`resolveAttachmentBlobs` — ленивые
   кэши переехали в один объект-держатель `AttachmentCaches` на фасаде, иначе снимок
   полей не пережил бы и одного обращения), инъекция медиа результатов тулов
   (`injectToolAttachments`, ADR-115 §«Медиа из инструментов») вместе с проверкой
   ссылки и пределами, шаблон блока «не доставлено», учёт aux-расхода обработки
   (`recordDeriveUsage`, ADR-102), единственный шов доставки медиа
   (`prepareRequestMedia`, ADR-115) и сжатие контекста посреди хода/после переполнения
   (`forceCompressForOverflow`/`tryOverflowRecovery`/`tryMidTurnCompression`, ADR-119).
   Инвариант 39 не ослаблен: байты по-прежнему появляются **только** в
   `prepareRequestMessages`; перепись `attachments/provider-call-census.test.ts` не
   менялась (новый файл провайдера не зовёт), а переписи `session-updated-census` и
   `session-write-census` перевели сайт на новый файл — проверки те же.
   Дословность: нормализованный `diff` тел (10 функций) пуст (`tmp/o9b-literalness.mjs`);
   поверхность: AST-перепись модуля (12 имён) и класса (51 публичный член) — `diff` пуст.
   **Остаток после O9b:** `orchestrator.ts` **5 534** — конструктор (387), скелет
   `_processMessage` (573), публичные члены (1 185, из них `getPromptInfo` 143),
   приватные домены прав/грантов (`_grantSessionToolAllow` 107, `_applyDirectoryAllow` 50,
   `_applyShellAllow`/`_applyToolAllow`/`_buildPermissionPreview`/`_resolveToolPrincipal`/
   `_grantRestoredSessionAllow`/`_applySessionModelPair` 43) и `*Deps`-сборщики швов.
   До порога 3 000 — ещё ≈2 шага (O9c: права и гранты → `orchestrator/grants.ts`;
   O9d: остаток приватных доменов + `getPromptInfo`).
   **шаг O9c** — права и гранты вынесены в `orchestrator/grants.ts` (**407**;
   `orchestrator.ts` `5 534` -> **`5 188`**): выдача сессионного allow
   (`grantSessionToolAllow` — паттерны shell, каталоги, пути), форма правил
   (`applyShellAllow`/`applyToolAllow`/`applyDirectoryAllow`), принципал хода
   (`resolveToolPrincipal`), превью подтверждения (`buildPermissionPreviewForTool`),
   «Разрешить в сессии» для восстановленного ожидания (`grantRestoredSessionAllow`)
   и фиксация пары модели хода (`applySessionModelPair`). Инварианты ADR-029
   сохранены: `deny` грантом не перебивается, строковый `ask` переносится в
   catch-all `'*': 'ask'`, периметр не расширяется (каталог виновника, а не вся
   команда), журнал решений `scope:'permission'` атрибутирован запросившим.
   **шаг O9d** — контекст, overflow и steering вынесены в
   `orchestrator/context-flow.ts` (**419**; `orchestrator.ts` `5 188` ->
   **`4 873`**): pre-flight проверка объёма промпта (`checkContextFit` — единый
   шов `assertContextFits` для приёма сообщения и старта хода), резерв под вывод
   (`resolveContextFitReserve` + `resolveRequiresReasoning`), ручная
   компактизация контекста (`compactSessionContext` — тот же `forceCompression`,
   что у overflow-восстановления), предупреждение о заполненности окна
   (`publishContextLimitWarning`), фиксация исчерпания бюджета (`applyBudgetStop`,
   ADR-157) и применение инъекций на границе шага (`applySteerInjectionsFlow`,
   ADR-104). Публичные члены фасада (`checkContextFit`, `compactSessionContext`)
   остались тонкими делегатами с теми же сигнатурами. Инварианты ADR-119
   (mid-turn сжатие — единственный путь), ADR-157 (durable-причина
   `budget_exhausted` + `status.queueStopped`), ADR-104 (инъекции МЕЖДУ шагами —
   пары `toolUse`/`toolResult` не рвутся) и ADR-148 (занятость контекста
   публикуется сводкой `SUMMARY_SERIALIZE_OPTS`) не ослаблены; перепись
   `session-updated-census` перевела сайт публикации на новый файл — проверки те
   же. Дословность: нормализованный `diff` тел (7 функций) пуст после трёх
   объявленных эквивалентных замен (тонкие делегаты фасада инлайнены:
   `_resolveModelContextWindow`, `_resolveTokenRatio`, `saveAssistantMessage`);
   поверхность: AST-перепись модуля (50 имён) — `diff` пуст.
   **шаг O9e** — промпт и композер вынесены в `orchestrator/prompt.ts` (**651**)
   и `orchestrator/misc.ts` (**196**; `orchestrator.ts` `4 873` -> **`4 187`**):
   read-only диагностика промпта (`getPromptInfo`, ADR-070 §2.5), единая сборка
   `ComposerContext` (`buildComposerContext`), выборка инструментов
   (`buildToolSelection` + политики `resolveToolsPolicy`/`resolveMcpPolicy`/
   `resolvePolicy` и предикаты `availabilityPredicate`/`toolPredicate`/
   `isAdminDisabled`), подсказки о недоступных тулах (`collectUnavailableTools`),
   данные MCP-серверов для блоков `mcp.servers`/`mcp.status`
   (`collectComposerMcpServers` + `resolveMcpServerStatus`), MCP-скоуп
   (`resolveMcpDecisions`/`resolveActiveMcpServers`), проектные инструкции с
   мемоизацией на ход (`resolveProjectInstructions` +
   `resolveProjectInstructionsUncached` + `instructionsMemoKey` +
   `instructionsInjectionPolicy`, ADR-069 §3.5/R5) и инструкция по памяти
   (`memoryPromptAvailable`, ADR-107). Публичный член фасада (`getPromptInfo`)
   остался тонким делегатом с той же сигнатурой. Мемо инструкций и резолвер
   живут на фасаде (`instructionsTurnMemo`/`instructionsResolver` в снимке) —
   состояние на инстанс, снимок полей его не переживёт (тот же приём, что у
   `AttachmentCaches` в O9b). Инварианты ADR-070/ADR-071/ADR-069/ADR-126 §5 не
   ослаблены: состав `tools`/`mcp.tools` у запроса и диагностики по-прежнему
   считается одним швом. Дословность: нормализованный `diff` тел (20 функций)
   пуст после объявленных эквивалентных замен (тонкие делегаты фасада
   инлайнены: `resolveMcpDecisions`, `resolvePolicy`, `isAdminDisabled`,
   `resolveMcpServerStatus`, `sessionProviderType`, `buildToolSelection`,
   `buildComposerContext`, `collectComposerMcpServers`, `lastPromptMeta`,
   `buildPromptHistoryInfo`, `resolveTokenRatio`, `isBackgroundEnabled`);
   поверхность: AST-перепись модуля (50 имён) — `diff` пуст. Тест
   `orchestrator-instructions.test.ts` (R5) переведён с приватного метода на
   модульную функцию — проверки те же (шпион на `resolver.resolve`, счёт
   вызовов, инвалидация по workspace).
   **шаг O9f (финальный)** — остаток приватных методов вынесен, `orchestrator.ts`
   `4 187` -> **`2 743`** — **порог ошибки 3000 достигнут, исключение снято**.
   Новые модули: `orchestrator/workspace.ts` (**146**: резолверы каталога/worktree),
   `gateway.ts` (**128**: фабрики Gateway-обёрток), `security.ts` (**242**: карта
   обфускации, журнал исполнений, cwd/политика команд, обфускация user-реплики),
   `auto-title.ts` (**126**: авто-имя и регенерация), `approvals.ts` (**385**:
   ожидания подтверждений — публичные методы фасада остались тонкими делегатами),
   `misc.ts` дополнен до **793** (сессионные хелперы, роль агента, защищённые
   пути, token-ratio, скиллы, `loadProject`, `resolveMcpServers`,
   `effectivePermission`, `findForbiddenModelAccess`, `recordAuxUsageForSession`,
   `handleSessionLlmFailure`). Тонкие делегаты (`*Deps`-сборщики, `_handleCommand`/
   `_handleDollarSkills`/`_handleScriptRun`/`_buildToolContext`/`_repairOpenCalls`/
   `_finishLocalCommand`/`_handleDebugSystemMessage`/`_handleSummarization`,
   `_getProvider`/`_wrapWithGateway`/`_routeProvider`) инлайнены; мёртвый код
   удалён. Состояние на инстанс (кэш защищённых путей) живёт в держателе
   `_protectedPathsCache` — снимок полей его не переживёт (тот же приём, что
   `AttachmentCaches` в O9b). Дословность: нормализованный `diff` тел — все OK,
   кроме объявленной эквивалентной замены `_getProtectedPaths` (кэш переехал в
   держатель); поверхность: AST-перепись — публичный `diff` пуст (единственное
   добавление — приватное поле-держатель). Тесты, лезшие в приватные методы,
   переведены на модульные функции/шов `_depsSource()` без ослабления проверок
   (`orchestrator-commands.test.ts` перехватывает модуль сжатия через `vi.mock` —
   снимок зависимостей создаётся на каждый вызов, подменить метод инстанса
   нельзя).

**Итог объекта 5:** `engine/orchestrator.ts` **12 522 → 2 743** (−78%), 20 модулей
волны O, все ≤ 800 (максимум — `tool-loop-plan.ts` 796, `misc.ts` 793). Файл
больше не в исключениях: порог ошибки 3000 держится гейтом.

Каждый файл держит свой потолок в `scripts/size-budget.json`; потолок снижается в том же коммите,
который уменьшает файл (ратчет виден в диффе).

## История

- 2026-10-15 — решение принято; паттерн «вынос по швам», приоритет и оценки зафиксированы (по мотивам независимой оценки §4).
- 2026-10-15 — все 6 целевых объектов декомпозированы (≈13 000 строк в фасады + модули); остаток 6b-2 отложен осознанно.
- 2026-12-11 — статус приведён к факту: объекты выросли (orchestrator 12 522 и др.), введены бюджет размера (`pnpm size`) и машинно-сверяемые метрики; декомпозиция — отдельной волной (оценка, раунд 4, §6).
