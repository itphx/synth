# Roadmap

> Индекс ближайших работ и предложений со ссылками на документы — не история и не спецификация.
> Актуально на **2026-12-11**. Последний выпущенный релиз — **0.13.11** (2026-12-08); линия **0.14.x**
> в разработке (заметки `docs/releases/0.14.0.md` подготовлены, версия **не выпущена**).
> Правила классов и статусов — [ARCH_DECISIONS.md](./ARCH_DECISIONS.md),
> каталог решений — [arch_decisions/README.md](./arch_decisions/README.md).

## Выпущено

**0.13.4 … 0.13.11** (2026-11-05 → 2026-12-08) — волна 0.13.x: контракт API v2 и поток сообщений
([ADR-118](./arch_decisions/adr-118-message-stream-v2.md), этапы 1–4), вложения и пагинация, контур
исполнения и изоляция ([ADR-135](./arch_decisions/adr-135-execution-contour.md) …
[ADR-138](./arch_decisions/adr-138-plugin-execution-contour.md)), терминал, таймеры, перенос сессии,
таймауты тулов, точечные записи сессии ([ADR-144](./arch_decisions/adr-144-atomic-session-writes.md)),
фильтрация контента ([ADR-146](./arch_decisions/adr-146-tool-content-filtering.md)), LLM-шлюз по
умолчанию ([ADR-147](./arch_decisions/adr-147-llm-gateway-default-on.md)), vault-секреты
([ADR-151](./arch_decisions/adr-151-vault-secrets-layer.md) /
[ADR-153](./arch_decisions/adr-153-secret-references.md)), архив и «Избранное»
([ADR-154](./arch_decisions/adr-154-archive-favorites-completed.md)), постраничная история
([ADR-148](./arch_decisions/adr-148-history-storage-page.md)), протокол истории
([ADR-155](./arch_decisions/adr-155-history-protocol-integrity.md)).

Что именно менялось по версиям и что делать при переходе — `docs/releases/<version>.md` и
[UPGRADE.md](./UPGRADE.md); журнал изменений — `CHANGELOG.ru.md`. В roadmap история выпусков не
дублируется.

## 0.14.x — управляемые модели и провайдеры (в разработке; версия не выпущена)

36 коммитов после `v0.13.11` (включая `0.13.12` и релизные правки документации), миграция PG **057**
готова, заметки `docs/releases/0.14.0.md` / `.en.md` подготовлены.

| # | Состав волны | Документы | Статус |
|---|---|---|---|
| 2.1 | **Каталог моделей**: `displayName`/`description`, частичный `PATCH`, удаление, массовая правка, ACL по ролям/группам/пользователям | `docs/releases/0.14.0.md` §«Добавлено» | в коде (гейты `model-access`, `model-access-wiring`) |
| 2.2 | **Проектные дефолты и allowlist LLM** (`Project.llm`, приоритет «явный запрос > проект > инстанс») | там же; [CONFIGURATION.md](./CONFIGURATION.md) | в коде (миграция 057) |
| 2.3 | **Балансиры моделей** — одна логическая модель у нескольких провайдеров, failover на границе хода | [ADR-156](./arch_decisions/adr-156-model-groups.md) | в коде |
| 2.4 | **Бюджеты стоимости и токенов** — `soft`/`hard`, `429 BUDGET_EXHAUSTED`, причина остановки `budget_exhausted`, `queueStopped`, панель расхода | [ADR-157](./arch_decisions/adr-157-cost-token-budgets.md), [ADR-102](./arch_decisions/adr-102-analytics-reports.md) | в коде; лимит «на сессию» невозможен — оси `session` в роллапах нет (известное ограничение 0.14.0) |
| 2.5 | **Параметры провайдера, статус раннера, планировщик загрузки** (`keepAlive`/`concurrency`/`extraBody`, `GET /providers/:name/status`, `ProviderLoadRegistry`) | `docs/releases/0.14.0.md`, [CONFIGURATION.md](./CONFIGURATION.md) | в коде |
| 2.6 | **Закрытые дефекты каталога и входа**: favicon провайдера, пустая страница входа (`node:os` в браузер), отказ каталога агентов, устойчивость настроек | `docs/releases/0.14.0.md` §«Исправлено» | в коде |

**Остаток до релиза (блокирует выпуск):** запись аудита `docs/security/releases/0.14.0.json` и
зелёный гейт `security-gate`; тег `v0.14.0`; публикация 8 пакетов, образы и чарт; smoke
standalone + managed. Всё, что не войдёт, переносится в 0.15 явным решением, а не «по умолчанию».

## 0.15 — следующее (после релиза 0.14.x)

| # | Цель | Документы | Критерий готовности | Статус |
|---|---|---|---|---|
| 3.1 | **`@itphx/synth-gateway-core` в npm + каналы** | [ADR-103](./arch_decisions/adr-103-gateway-core-channel-contract.md), [ADR-087](./arch_decisions/adr-087-gateways.md) | пакет в реестре, шлюзы зависят версией; VK, MAX и email проверены на живом канале | пакет не опубликован; сборка `addons/synth-gateway-email` падает на локальной `link:`-зависимости |
| 3.2 | **Заморозка публичного контракта — ADR-118, этап 5** | [ADR-118](./arch_decisions/adr-118-message-stream-v2.md), [ADR-052](./arch_decisions/adr-052-public-api-platform.md), [ADR-103](./arch_decisions/adr-103-gateway-core-channel-contract.md) | SDK major выпущен; `message.added` удалён; шлюзы читают `step.finished`; сервер, UI, шлюзы и SDK — одной волной | не начат: `message.added` жив (169 вхождений в core/ui/sdk) |
| 3.3 | **Рестарт и деплой не рвут ход** (дешёвая часть HA) | [ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md) п. 7, [MAINTENANCE.md](./MAINTENANCE.md), `charts/synth` | drain активного хода, идемпотентность инструментов, PDB + `terminationGracePeriodSeconds` + стратегия раскатки | drain и остановка ходов закрыты в 0.13.11; PDB, grace и политика повторов в чарте — нет |
| 3.4 | **Эксплуатационный минимум** | [ADR-094](./arch_decisions/adr-094-observability-metrics.md), [OBSERVABILITY.md](./OBSERVABILITY.md), [ADR-120](./arch_decisions/adr-120-memory-budget.md) | JSON-логи с `request_id`/`session_id`; SLO-минимум и алерты из поставки; RSS-бюджет | метрики и алерты есть; JSON-логов с `request_id` и SLO нет |
| 3.5 | **Остаток постраничного хранения — ADR-148, этап 4** | [ADR-148](./arch_decisions/adr-148-history-storage-page.md) | полный `getSession` остаётся только в export/import/migrate/backup | этапы 0–3 и 5 в коде; остаток — этап 4 |
| 3.6 | **Остатки протокола истории — ADR-155** | [ADR-155](./arch_decisions/adr-155-history-protocol-integrity.md) | распределённый лок для мультиреплики; полная чистка `unfixable`-разрывов | защитный слой, `turn-repair` и доигрывание в коде; остатки — бэклог |
| 3.7 | **Каталог расширений: MVP** | [PROP-068](./arch_decisions/prop-068-skills-agents-registry.md), [ADR-100](./arch_decisions/adr-100-extension-packs-pipelines.md) | вкладка «Каталог»: установка, обновление и удаление из индекса для plugin/gateway/addon/storage; provenance | нет; поверхность ввода ([ADR-126](./arch_decisions/adr-126-input-surface-commands-mentions-snippets.md)) реализована — нужен реестр и доверие к пакетам |
| 3.8 | **Память из коробки** | [ADR-122](./arch_decisions/adr-122-memory-product.md), [MEMORY.md](./MEMORY.md) | плагин включён по умолчанию, индексы и recall без ручной настройки; Gbrain/Obsidian — по спросу | ядро в коде |
| 3.9 | **Air-gapped: «один артефакт»** | [ADR-121](./arch_decisions/adr-121-offline-portable-distribution.md) | один архив на платформу без сети (Node и ripgrep внутри), `SHA256SUMS`, selftest; нативные пакеты — позже | portable-архивы собираются (`scripts/offline*`) |
| 3.10 | **Пайплайны: остаток** | [ADR-101](./arch_decisions/adr-101-pipeline-engine.md), [PIPELINES.md](./PIPELINES.md) | rollback/exit-стратегия, дашборд прогонов, legacy-контур `/api/v2/pipelines` убран из UI | движок готов; UI всё ещё ходит в legacy-контур |
| 3.11 | **Дистрибуция и обновление плагинов** — независимая версия плагина памяти, публикация в 4 реестра, образ из реестра, `plugins.registry`/`trustedRegistries`, host-check на установке/обновлении, `outdated`/`update --all`/UI-бейдж | [ADR-161](./arch_decisions/adr-161-plugin-distribution-updates.md), [PLUGINS.md](./PLUGINS.md) §9, [PUBLISHING.md](./PUBLISHING.md) | плагин из реестра ставится/обновляется без локального стейджинга; образ и релизные джобы содержат плагин | в коде (параллельная волна) |
| 3.12 | **Проектные события — один раз в канал проекта** — `project:<id>` для проектно-скоуповых событий, подписка на каналы видимых проектов, UI-коалесинг (200 мс) + single-flight перечитываний | [ADR-162](./arch_decisions/adr-162-project-event-channel.md) | мутация проекта в проекте с сотнями сессий даёт один кадр и одно перечитывание (гейт `project-channel-census`) | в коде (параллельная волна) |

Полный HA (несколько реплик с общим состоянием: очередь, шина, лимиты, владение фоновыми прогонами) —
отдельный эпик после первого HA-клиента; предложения — [PROP-104](./arch_decisions/prop-104-external-event-transport.md),
[PROP-105](./arch_decisions/prop-105-multi-replica-coordination.md). При одной реплике действует
контракт «деплой прерывает ход» и требования строки 3.3.

## 1.0 — критерии готовности

1.0 — не дата, а набор проверяемых условий; пока они не выполнены, продукт остаётся в 0.x.

| # | Критерий | Проверка |
|---|---|---|
| 1 | Публичные контракты заморожены | API v2, события хода и SDK имеют версию и политику deprecation; ломающие изменения — только мажором |
| 2 | Обновление с откатом | `synth migrate`, `synth update`, `helm rollback` и матрица совместимости проверены на переходе с предыдущей поддерживаемой версии |
| 3 | Рестарт и деплой не рвут ход | drain активного хода, идемпотентность инструментов, PDB/grace; для одной реплики — явный контракт «деплой прерывает ход» |
| 4 | Эксплуатационный минимум | JSON-логи с `request_id`/`session_id`, SLO-минимум и алерты из поставки, метрики описаны контрактом |
| 5 | Контроль стоимости | бюджеты и квоты на пользователя/проект/сессию с hard stop, алерты и отчёт «кто сколько потратил» |
| 6 | Поставка в закрытый контур | один проверяемый артефакт (Node, ripgrep, образы, чарт), `SHA256SUMS`, self-test |
| 7 | Безопасность | аудит перед каждым релизом, secret-scan дерева и истории, ратчет зависимостей, негативная матрица авторизации |
| 8 | Поддержка | версионированная документация, объявленный cadence релизов, политика поддержки версий и known limitations |

Состояние на 2026-12-11: п. 5 закрыт частично ([ADR-157](./arch_decisions/adr-157-cost-token-budgets.md) —
пользователь и проект, без «на сессию»); п. 3 — drain есть, PDB/grace нет (строка 3.3);
п. 4 — метрики есть, JSON-логов и SLO нет (строка 3.4); п. 1 — этап 5 ADR-118 (строка 3.2).

1.0 не отменяет 0.15; это следующий контракт зрелости. Критерии проверяются на релизном
кандидате и фиксируются в `docs/releases/<version>.md` и записи аудита; невыполненный пункт
блокирует присвоение мажорной версии, но не блокирует релизы 0.x.

## Решения к сроку

Только открытые предложения: ADR здесь не живут (их место — [индекс каталога](./arch_decisions/README.md)),
сроки совпадают со строкой `> **Решение до:**` в шапке файла.

| ID | Тема | Решение до | Заметка |
|---|---|---|---|
| [PROP-037](./arch_decisions/prop-037-commit-security-step.md) | Security step перед коммитом | 2027-01-31 | Цель частично закрыта иначе: `scripts/secret-scan.mjs` (worktree/commits/blobs) + гейт `security-gate` + `.gitleaks.toml`; pre-commit hook с маркер-хешем не сделан |
| [PROP-056](./arch_decisions/prop-056-synth-mcp-server.md) | MCP-сервер Synth для агентов | 2027-03-31 | Не начат; требует замороженного публичного контракта (ADR-118 этап 5 — SDK major не выпущен, `message.added` жив) |
| [PROP-062](./arch_decisions/prop-062-context-optimization.md) | Оптимизация контекста | 2027-03-31 | 🔶 частично: ADR-119 и ADR-128 реализованы; `archive_context` отсутствует |
| [PROP-064](./arch_decisions/prop-064-agent-browser.md) | Браузер под управлением агента | 2027-06-30 | 🔶 частично: серверный headless закрыт `browser_*` (ADR-135, 0.13.10) и Playwright MCP; headed-окно на машине пользователя — нет |
| [PROP-068](./arch_decisions/prop-068-skills-agents-registry.md) | Реестр и каталог расширений | 2027-06-30 | 🔶 поверхность ввода (ADR-126) реализована; каталог-MVP — строка 3.7 |
| [PROP-073](./arch_decisions/prop-073-client-integrity-hybrid.md) | Целостность клиента в гибриде | 2027-03-31 | Кода нет (grey — только `integrity.ts` плагинов); гибрид без внешних клиентов |
| [PROP-074](./arch_decisions/prop-074-soft-delete-retention.md) | Soft-delete и аудит-режим | 2027-03-31 | 🔶 частично: «скрытие» закрыто архивом read-only (ADR-154); `deletedAt`/restore/purge нет |
| [PROP-080](./arch_decisions/prop-080-managed-hybrid-modes.md) | Управляемый гибрид: режимы-полюса | 2027-03-31 | Профили — ADR-045; режимов-полюса нет |
| [PROP-081](./arch_decisions/prop-081-hybrid-policy-leak-protection.md) | Политики гибрида и утечки | 2027-03-31 | Зависит от PROP-073/080 — перенос синхронный |
| [PROP-083](./arch_decisions/prop-083-instance-customization-branding.md) | Кастомизация и брендинг | 2027-06-30 | В UI следов брендинга нет; фундамент — ADR-072; после PROP-110 |
| [PROP-093](./arch_decisions/prop-093-docs-versioning.md) | Версионирование документации | 2027-01-31 | Портал вне репозитория (`synth-docs`), версионного пайплайна нет (`/0.13.10/` → 404); EN-сборка выключена (`build: false`) |
| [PROP-104](./arch_decisions/prop-104-external-event-transport.md) | Транспорт событий между репликами | 2027-03-31 | Шина in-process, `LISTEN/NOTIFY` отсутствует; нужен HA-эпик |
| [PROP-105](./arch_decisions/prop-105-multi-replica-coordination.md) | Координация реплик control plane | 2027-06-30 | Эпик после первого HA-клиента |
| [PROP-109](./arch_decisions/prop-109-agent-system-federation.md) | Федерация агентных систем | 2027-01-31 | `AgentSystem` как peer; после 0.14.x |
| [PROP-110](./arch_decisions/prop-110-portal-platform.md) | Портал-платформа | 2027-03-31 | UI-kit и оболочка; первый потребитель — `synth-media` |
| [PROP-131](./arch_decisions/prop-131-external-dependency-mirrors.md) | Зеркала внешних зависимостей сборки | 2027-03-31 | 🔶 частично: `scripts/ci-helm.sh` (цепочка зеркал + sha256), `pnpm images:pin`; Gitea Generic + манифест — нет |
| [PROP-140](./arch_decisions/prop-140-mcp-executor-class.md) | Класс исполнителей MCP | 2027-03-31 | Пул-хост MCP-серверов, сторонние образы; упирается в миграцию на SDK v2 и discovery через probe-под |
| [PROP-144](./arch_decisions/prop-144-mcp-events-extension.md) | MCP Events (SEP-3415) | 2027-03-31 | Расширение Final/Beta; требует protocol 2026-07-28 → миграция на SDK v2 и своя клиентская реализация; GitVerse MCP события не отдаёт |
| [PROP-147](./arch_decisions/prop-147-external-secret-backends.md) | Внешние хранилища секретов | 2027-01-31 | Шов заложен (резолвер ссылок + `kindSpec.backend`/`path`); путь 1 — вид `external`, путь 2 — порт поверх внешнего KV |
| [PROP-167](./arch_decisions/prop-167-keyboard-model-shortcuts.md) | Клавиатурная модель UI: реестр хоткеев, диспетчер, настройки в профиле | 2027-02-28 | Шаг 0 (починка существующих шорткатов, двойной `Esc`, Tab-обход) решён владельцем 2026-12-28 и делается сразу; по ядру (реестр + диспетчер + настройки) — открытые вопросы |

**Триаж на 2026-12-11:** принято — PROP-100 ([ADR-158](./arch_decisions/adr-158-egress-pinned-address.md));
поглощено — PROP-066 ([ADR-159](./arch_decisions/adr-159-docs-gates.md)); icebox — PROP-053;
снято без замены — остаток ADR-097 (авто-возврат к БД «на лету» отклонён: процесс-глобальные
singleton'ы — только рестартом, ADR-092 п. 7); перенесены с причиной — 19 предложений (даты в
таблице и в шапках файлов). Правило прежнее: перенос — новой датой с причиной, а не молчанием;
принятое становится ADR, файл PROP удаляется.

## Icebox и вне горизонта

- [PROP-050](./arch_decisions/prop-050-external-engines-runner.md) — внешние движки (opencode/cline) в продукт не входят; пересматривается в рамках PROP-109 при появлении спроса.
- [PROP-053](./arch_decisions/prop-053-cli-tui.md) — CLI и TUI (в icebox с 2026-12-11: CLI есть — `packages/synth`, TUI не начат, спроса нет).

## Vision

Долгосрочные идеи без срока: либо переводятся в «Решения к сроку» с датой, либо в icebox.

- [PROP-055](./arch_decisions/prop-055-instance-exchange.md) — Обмен между инстансами
- [PROP-057](./arch_decisions/prop-057-loop-engine.md) — Loop Engine
- [PROP-058](./arch_decisions/prop-058-service-agents-council.md) — Служебные агенты и Council
- [PROP-060](./arch_decisions/prop-060-multi-contour-bridge.md) — Contour Bridge
- [PROP-061](./arch_decisions/prop-061-llm-security-layers.md) — Многослойная безопасность LLM
- [PROP-063](./arch_decisions/prop-063-user-learning-metrics.md) — Обучение пользователя и метрики
- [PROP-067](./arch_decisions/prop-067-org-guidelines-defaults.md) — Орг. гайдлайны → дефолты инстанса
