# Архитектурные решения и предложения (ADR / PROP)

> Индекс каталога: **ADR** — принятые решения (`adr-*.md`), **PROP** — предложения (`prop-*.md`). Принятое или поглощённое предложение удаляется; связь — в секции «Принятые и поглощённые (файлы удалены)».
> Правила ведения, жизненный цикл и классы документов — [docs/ARCH_DECISIONS.md](../ARCH_DECISIONS.md);
> предложения и сроки решений — [docs/roadmap.md](../roadmap.md).
> Номера стабильны и не переиспользуются; ADR-файлы не удаляются.

Таблицы собираются автоматически — вручную не правь:
`node scripts/adr-check.mjs --write` (проверка — `node scripts/adr-check.mjs`).

## Решения

| ID | Тема | Статус | Файл |
|----|------|--------|------|
| ADR-005 | JSON-файлы как хранилище (атомарная запись tmp + rename) | ✅ Реализовано | [adr-005-json-storage.md](./adr-005-json-storage.md) |
| ADR-008 | WebSocket для real-time событий | ✅ Реализовано | [adr-008-websocket-events.md](./adr-008-websocket-events.md) |
| ADR-009 | SessionEventBus — шина событий сессии | ✅ Реализовано | [adr-009-session-event-bus.md](./adr-009-session-event-bus.md) |
| ADR-014 | Проект как контейнер (сессии, файлы, контекст) | ✅ Реализовано | [adr-014-project-container.md](./adr-014-project-container.md) |
| ADR-017 | Собственный API-контракт (API v2 на Hono) | ✅ Реализовано | [adr-017-api-v2-hono.md](./adr-017-api-v2-hono.md) |
| ADR-019 | React 19 SPA с нуля (без форка OpenChamber) | ✅ Реализовано | [adr-019-react-spa.md](./adr-019-react-spa.md) |
| ADR-022 | Единый TypeScript стек + Runner архитектура | ✅ Реализовано | [adr-022-typescript-stack-runner.md](./adr-022-typescript-stack-runner.md) |
| ADR-023 | Единая система конфигурации (@itphx/synth-shared/config) | ✅ Реализовано | [adr-023-configuration.md](./adr-023-configuration.md) |
| ADR-024 | Единый транспорт: EventHub + TransportClient | ✅ Реализовано | [adr-024-eventhub-transport.md](./adr-024-eventhub-transport.md) |
| ADR-025 | Plan/Act как глобальный permission toggle | ✅ Реализовано | [adr-025-plan-act-toggle.md](./adr-025-plan-act-toggle.md) |
| ADR-026 | Режимы контекста саб-агента: none / inherit / summary / last_n | ✅ Реализовано | [adr-026-subagent-context-modes.md](./adr-026-subagent-context-modes.md) |
| ADR-028 | Настраиваемая строгость цикла Plan → Build | ✅ Реализовано | [adr-028-plan-build-strictness.md](./adr-028-plan-build-strictness.md) |
| ADR-029 | Гранулярные permissions: allow/deny/ask + file patterns | ✅ Реализовано | [adr-029-granular-permissions.md](./adr-029-granular-permissions.md) |
| ADR-033 | Ветвление сессий и межсессионное слияние | ✅ Реализовано | [adr-033-session-branching-merge.md](./adr-033-session-branching-merge.md) |
| ADR-034 | Routing между моделями (content + confidence + cost) | ✅ Реализовано | [adr-034-model-routing.md](./adr-034-model-routing.md) |
| ADR-035 | Micro-model first: дешёвый слой перед LLM | ✅ Реализовано | [adr-035-micro-model-first.md](./adr-035-micro-model-first.md) |
| ADR-036 | LLM Gateway: слой безопасности (guard + обфускация + аудит) | ✅ Реализовано | [adr-036-llm-gateway.md](./adr-036-llm-gateway.md) |
| ADR-038 | Монорепо как набор публикуемых npm-пакетов | ✅ Реализовано | [adr-038-npm-packages.md](./adr-038-npm-packages.md) |
| ADR-039 | План — в проекте, todo — в сессии (замена TSM) | ✅ Реализовано | [adr-039-plan-in-project.md](./adr-039-plan-in-project.md) |
| ADR-040 | Сессии без проекта и перенос между проектами | ✅ Реализовано | [adr-040-sessions-without-project.md](./adr-040-sessions-without-project.md) |
| ADR-041 | Единая таксономия ошибок LLM + контракт локализации | ✅ Реализовано | [adr-041-llm-error-taxonomy.md](./adr-041-llm-error-taxonomy.md) |
| ADR-042 | Гибридный режим: локальный core + централизованный сервер | ✅ Реализовано | [adr-042-hybrid-mode.md](./adr-042-hybrid-mode.md) |
| ADR-043 | Единая идентичность гибрида: вход в UI без Keycloak | ✅ Реализовано | [adr-043-unified-identity-login.md](./adr-043-unified-identity-login.md) |
| ADR-044 | Адаптивный мобильный UI + PWA | ✅ Реализовано | [adr-044-mobile-adaptive-ui-pwa.md](./adr-044-mobile-adaptive-ui-pwa.md) |
| ADR-045 | Профили серверов и лёгкий runtime-вход в гибриде: единый dataDir, мета-реестр profiles.json, logout = забыть токен + revoke | ✅ Реализовано | [adr-045-hybrid-server-profiles.md](./adr-045-hybrid-server-profiles.md) |
| ADR-052 | Публичная API-платформа: service-key + scopes + проектная проекция `allowedProjects` + API/UI; webhooks (HMAC, retry/backoff, SSRF); public-OpenAPI (28 операций) + SDK `@itphx/synth-sdk`; перевод мессенджер-шлюза на scoped service-key; **tenants исключены** (изоляция = инстанс, группировка = проект) | ✅ Реализовано | [adr-052-public-api-platform.md](./adr-052-public-api-platform.md) |
| ADR-069 | Проектные инструкции (AGENTS.md) и `/init`: discovery, merged chain git root→cwd, lazy-догрузка, threat-scan, install-tree guard | ✅ Реализовано | [adr-069-project-instructions-agents-md.md](./adr-069-project-instructions-agents-md.md) |
| ADR-070 | SystemPromptComposer: консистентность промпта, prompt-cache, статистика и прозрачность | ✅ Реализовано | [adr-070-system-prompt-composer.md](./adr-070-system-prompt-composer.md) |
| ADR-071 | MCP-серверы: уровни system/project/session, единый реестр, разделение `tools`/`mcp.tools`, блоки `mcp.servers`/`mcp.status`, политики `tools.policy`/`mcp.policy`, admin-отключение встроенных инструментов | ✅ Реализовано | [adr-071-mcp-servers-prompt.md](./adr-071-mcp-servers-prompt.md) |
| ADR-072 | Settings UI Kit: единая панель настроек (один скролл, центрирование `max-w-3xl`, контракт черновика, контролы); все разделы и админ-категории мигрированы | ✅ Реализовано | [adr-072-settings-ui-kit.md](./adr-072-settings-ui-kit.md) |
| ADR-075 | Окружение проекта: рабочий каталог (автосоздание managed, выбор и политика путей для standalone; FS-паритет, RBAC) | ✅ Реализовано | [adr-075-project-workspace-provisioning.md](./adr-075-project-workspace-provisioning.md) |
| ADR-076 | Реестр git-репозиториев (несколько на проект) и SSH-ключи per-agent (шифрование at-rest, `repo_path`, паритет core↔backend) | ✅ Реализовано | [adr-076-git-repo-registry-ssh.md](./adr-076-git-repo-registry-ssh.md) |
| ADR-078 | Авто-отключение инструментов при отсутствии внешней зависимости (детект `git`/`rg`/`sh`, `unavailable(dependency)`, пояснение модели и UI) | ✅ Реализовано | [adr-078-runtime-dependency-availability.md](./adr-078-runtime-dependency-availability.md) |
| ADR-079 | Локальный home-каталог (`--home`/`SYNTH_HOME`): плоская раскладка config/data/profiles/credentials, приоритеты путей, независимые инстансы standalone и hybrid | ✅ Реализовано | [adr-079-local-home-independent-instances.md](./adr-079-local-home-independent-instances.md) |
| ADR-084 | Decision-модели (Clef/Clef-Flash): `DecisionProvider` (контракт `state + questions → answers`: `noul`/`choice`/`score`; транспорты RouterAI и Ollama; вызов через `GatewayProvider`) + decision-слой в «Быстрых ответах» (уровень микро-каскада ADR-035, per-session `decisionFirst`), «Маршрутизации» (классификатор категории ADR-034) и внешних событиях (ADR-089, `events.decisionRouting`); эскалация `primary → escalation`, агрегатные метрики (`GET/DELETE /settings/decision/metrics`), мультимодальный контракт (`images`/`videos`; источник — PROP-085); runtime-настройки `GET/PUT/DELETE /settings/decision` + UI-раздел «Decision-модели» | ✅ Реализовано | [adr-084-decision-models-clef.md](./adr-084-decision-models-clef.md) |
| ADR-089 | Платформа внешних событий: ядро Event/Binding/Router, единый funnel `RequestSessionService`, ingress/API (bindings, keys, journal)/UI, источник A | ✅ Реализовано | [adr-089-external-events-automation.md](./adr-089-external-events-automation.md) |
| ADR-090 | Extension API v1 — слой плагинов: манифест `synth.pack` (`kind: plugin`), `PluginHost`, фасад `@itphx/synth-plugin`, три точки расширения (`promptBlocks`/`llmFilters`/`tools`), два режима исполнения (`inline` / `out-of-process`), модель доверия и trust/scan по PROP-068, install/activate (`plugins.lock.json`/`plugins.json`), API/CLI/UI, гибрид (серверная политика + server-scoped токены); Ф0–Ф7 закрыты | ✅ Реализовано | [adr-090-extension-api.md](./adr-090-extension-api.md) |
| ADR-095 | Декомпозиция god-объектов — «вынос по швам» | ✅ Реализовано | [adr-095-god-object-decomposition.md](./adr-095-god-object-decomposition.md) |
| ADR-096 | Единый слой хранения — доменные порты с взаимозаменяемыми backend'ами | ✅ Реализовано | [adr-096-storage-layer.md](./adr-096-storage-layer.md) |
| ADR-101 | Pipeline Engine: пайплайн как второй движок рядом с оркестратором | ✅ Реализовано | [adr-101-pipeline-engine.md](./adr-101-pipeline-engine.md) |
| ADR-104 | Вмешательство в ход посреди генерации (steering) | ✅ Реализовано | [adr-104-mid-turn-steering.md](./adr-104-mid-turn-steering.md) |
| ADR-105 | Внешние доступы — единый слой доступа к внешним сервисам (OAuth-коннекторы) | ✅ Реализовано | [adr-105-external-credentials.md](./adr-105-external-credentials.md) |
| ADR-107 | Сервисы фасада плагинов — память, эмбеддинги, свои настройки | ✅ Реализовано | [adr-107-plugin-facade-services.md](./adr-107-plugin-facade-services.md) |
| ADR-111 | Фоновые прогоны — неблокирующие саб-агенты и реестр | ✅ Реализовано | [adr-111-background-subagent-sessions.md](./adr-111-background-subagent-sessions.md) |
| ADR-112 | Вопрос пользователю посреди хода (question) | ✅ Реализовано | [adr-112-user-questions-mid-turn.md](./adr-112-user-questions-mid-turn.md) |
| ADR-113 | Фоновые процессы — реестр, control plane и исполнитель | ✅ Реализовано | [adr-113-background-processes.md](./adr-113-background-processes.md) |
| ADR-114 | Git worktrees — per-session рабочий каталог | ✅ Реализовано | [adr-114-git-worktrees.md](./adr-114-git-worktrees.md) |
| ADR-117 | Слой совместимости провайдеров/моделей (`compatibility`: reasoning-поле, лимит вывода, `tool_choice`) и Anthropic thinking round-trip | ✅ Реализовано | [adr-117-provider-compatibility.md](./adr-117-provider-compatibility.md) |
| ADR-119 | Сжатие контекста — суммаризация и компактизация как два взаимоисключающих режима | ✅ Реализовано | [adr-119-context-compaction.md](./adr-119-context-compaction.md) |
| ADR-123 | Связь с сервером — фазовое состояние, гейт входа и офлайн-UX | ✅ Реализовано | [adr-123-connection-state-and-offline-ux.md](./adr-123-connection-state-and-offline-ux.md) |
| ADR-124 | Удалённый SSH-доступ агента — два режима работы с ключами (`tools` / `agent`) | ✅ Реализовано | [adr-124-remote-ssh-access.md](./adr-124-remote-ssh-access.md) |
| ADR-125 | Серверные MCP-серверы в локальных сессиях гибрида — relay и tools | ✅ Реализовано | [adr-125-hybrid-remote-mcp.md](./adr-125-hybrid-remote-mcp.md) |
| ADR-127 | Параллельное исполнение инструментов в шаге — паритет с opencode | ✅ Реализовано | [adr-127-parallel-tool-execution.md](./adr-127-parallel-tool-execution.md) |
| ADR-128 | Компактизация на границе шага (mid-turn) | ✅ Реализовано | [adr-128-step-boundary-compaction.md](./adr-128-step-boundary-compaction.md) |
| ADR-129 | Список задач дочерней сессии саб-агента | ✅ Реализовано | [adr-129-child-session-todos.md](./adr-129-child-session-todos.md) |
| ADR-130 | Рабочая панель плана, ToDo, журнала и инвариантов | ✅ Реализовано | [adr-130-plan-journal-work-panel.md](./adr-130-plan-journal-work-panel.md) |
| ADR-132 | Встроенный терминал — PTY на точке исполнения, вкладка в UI | ✅ Реализовано | [adr-132-ui-terminal.md](./adr-132-ui-terminal.md) |
| ADR-133 | Каналы обновлений и проверка обновлений | ✅ Реализовано | [adr-133-update-channels.md](./adr-133-update-channels.md) |
| ADR-134 | Сервис инстанса: synth service и systemd --user | ✅ Реализовано | [adr-134-instance-service-systemd-user.md](./adr-134-instance-service-systemd-user.md) |
| ADR-140 | Доступ к проекту — участники, группы и видимость | ✅ Реализовано | [adr-140-project-access-sharing.md](./adr-140-project-access-sharing.md) |
| ADR-141 | Таймеры и будильники — автоматизация проекта без своего промпта | ✅ Реализовано | [adr-141-timers-alarms.md](./adr-141-timers-alarms.md) |
| ADR-142 | Перенос сессии между проектами — блокеры, согласие и эффекты | ✅ Реализовано | [adr-142-session-move-effects.md](./adr-142-session-move-effects.md) |
| ADR-143 | Таймауты инструментов — секунды и предел по режиму исполнения | ✅ Реализовано | [adr-143-tool-timeouts.md](./adr-143-tool-timeouts.md) |
| ADR-144 | Запись сессии — только точечные мутации | ✅ Реализовано | [adr-144-atomic-session-writes.md](./adr-144-atomic-session-writes.md) |
| ADR-145 | Фоновая работа — таймаут, вывод и контракт detach | ✅ Реализовано | [adr-145-background-timeout-output-detach.md](./adr-145-background-timeout-output-detach.md) |
| ADR-146 | Фильтрация контента инструментов — единый слой, правила в промпте и advisory-скан MCP | ✅ Реализовано | [adr-146-tool-content-filtering.md](./adr-146-tool-content-filtering.md) |
| ADR-147 | LLM-шлюз включён по умолчанию во всех профилях | ✅ Реализовано | [adr-147-llm-gateway-default-on.md](./adr-147-llm-gateway-default-on.md) |
| ADR-149 | Управление сабагентом на ходу и автовосстановление прерванных прогонов | ✅ Реализовано | [adr-149-subagent-control-auto-recovery.md](./adr-149-subagent-control-auto-recovery.md) |
| ADR-150 | Причина остановки хода — durable запись `execution_stopped` в истории | ✅ Реализовано | [adr-150-stop-reason-history.md](./adr-150-stop-reason-history.md) |
| ADR-151 | Vault — секреты инстанса и проекта вместо «OAuth-хранилища»; OAuth — частный случай | ✅ Реализовано | [adr-151-vault-secrets-layer.md](./adr-151-vault-secrets-layer.md) |
| ADR-152 | MCP-серверы — проектный скоуп и изоляция записей реестра | ✅ Реализовано | [adr-152-mcp-project-scope-isolation.md](./adr-152-mcp-project-scope-isolation.md) |
| ADR-153 | Ссылки на секреты — самодостаточные плейсхолдеры в диалоге и вызовах инструментов | ✅ Реализовано | [adr-153-secret-references.md](./adr-153-secret-references.md) |
| ADR-154 | Архив сессий и проектов (read-only), «Избранное» per-user, отметка «сессия завершена» | ✅ Реализовано | [adr-154-archive-favorites-completed.md](./adr-154-archive-favorites-completed.md) |
| ADR-155 | Целостность истории как протокол — пары tool-вызовов, единственный канал доставки, восстановление как доигрывание | ✅ Реализовано | [adr-155-history-protocol-integrity.md](./adr-155-history-protocol-integrity.md) |
| ADR-156 | Модель-группы (балансиры) — одна логическая модель из нескольких пар, выбор варианта на границе хода и failover на повторе шага | ✅ Реализовано | [adr-156-model-groups.md](./adr-156-model-groups.md) |
| ADR-157 | Бюджеты стоимости и токенов — лимиты на пользователя и проект, мягкий на границе шага и жёсткий на общем шве доставки | ✅ Реализовано | [adr-157-cost-token-budgets.md](./adr-157-cost-token-budgets.md) |
| ADR-158 | Пиннинг проверенного адреса исходящих (TOCTOU/DNS-rebinding): `undici` `connect.lookup`, единая точка `fetchWithEgressGuard`, MCP через `fetch`-опцию; прокси без пиннинга | ✅ Реализовано | [adr-158-egress-pinned-address.md](./adr-158-egress-pinned-address.md) |
| ADR-159 | Документация проверяется гейтами, а не отдельным docs-lint | ✅ Реализовано | [adr-159-docs-gates.md](./adr-159-docs-gates.md) |
| ADR-161 | Дистрибуция и обновление плагинов — независимая версия, публикация в реестры, образ из реестра, реестр и trust по реестру, `outdated`/`update --all` | ✅ Реализовано | [adr-161-plugin-distribution-updates.md](./adr-161-plugin-distribution-updates.md) |
| ADR-162 | Проектные события — один раз в канал проекта | ✅ Реализовано | [adr-162-project-event-channel.md](./adr-162-project-event-channel.md) |
| ADR-163 | Бюджет AGENTS.md — лимиты, уведомление об обрезке и гейт | ✅ Реализовано | [adr-163-agents-md-budget.md](./adr-163-agents-md-budget.md) |
| ADR-164 | Секреты MCP-серверов пакета расширения — объявление ссылкой, привязка через vault | ✅ Реализовано | [adr-164-pack-mcp-secrets.md](./adr-164-pack-mcp-secrets.md) |
| ADR-165 | UI-панели аддонов — provides.ui, прокси через origin Synth и мост postMessage | ✅ Реализовано | [adr-165-workspace-two-columns-addon-panels.md](./adr-165-workspace-two-columns-addon-panels.md) |
| ADR-166 | Рабочая область — две секции вкладок (ось `row`/`column`) и рейки панелей | ✅ Реализовано | [adr-166-workspace-columns-panel-rails.md](./adr-166-workspace-columns-panel-rails.md) |

## Частично

| ID | Тема | Статус | Файл |
|----|------|--------|------|
| ADR-018 | Историческое: поле `Session.engine` удалено; внешние движки не реализуются (PROP-050 — Icebox) | ⚠️ Частично | [adr-018-session-engine-selection.md](./adr-018-session-engine-selection.md) |
| ADR-030 | Hooks для событий агента: hook-шина `HookBus` + эмиты жизненного цикла (`session_requested`, `external_event`); Plugin SDK и загрузка плагинов — **реализовано** (ADR-090); остаток — эмит `callback` (вне ядра) | ⚠️ Частично | [adr-030-hooks-agent-events.md](./adr-030-hooks-agent-events.md) |
| ADR-051 | Шедулер: `SchedulerService` (cron/interval) + источник `schedule_fired` через Router (ADR-089), Job-история (`JobStore`), catch-up (`skip`/`once`), force-запуск, API/UI расписаний и истории; пайплайны вынесены в ADR-100/ADR-101 (движок реализован), размещение в гибриде — нет; мульти-инстанс — семы file-based (default OFF) | ⚠️ Частично | [adr-051-scheduler-pipelines.md](./adr-051-scheduler-pipelines.md) |
| ADR-086 | Расширяемость Synth (зонтик «Классы расширений»): Plugin (ADR-090 — **реализован**), **Gateway** (ADR-087), Add-on, контент-паки (PROP-068), Editions, Contribution flow; единый манифест `synth.pack`; первый **Gateway** (Telegram-шлюз) реализован и мультитенантен; эталон Add-on — `synth-media`; остаток — editions/contribution | ⚠️ Частично | [adr-086-extensibility-plugins-editions.md](./adr-086-extensibility-plugins-editions.md) |
| ADR-087 | **Шлюзы (gateways)** — отдельный класс расширений (внешний сервис-транспорт внешний мир ↔ Synth, двусторонний обмен): контракт (приём через `POST /api/v2/events`, доставка наружу через SSE-watcher, MCP-часть, Binding, identity/claim-flow, allowlist, вложения, дедуп, прокси/egress, секреты at-rest); Telegram-шлюз (`addons/synth-gateway-telegram`) реализован и **мультитенантен** («несколько ботов → несколько сред», `tenants.json`); публикация в канал — агентом через MCP шлюза (ADR-089); HA через leader election, webhook-транспорт, второй канал — нет | ⚠️ Частично | [adr-087-gateways.md](./adr-087-gateways.md) |
| ADR-091 | Бэкап, восстановление и диагностика инстанса — свой контур `backup`/`restore`/`doctor` | ⚠️ Частично | [adr-091-backup-restore-transfer.md](./adr-091-backup-restore-transfer.md) |
| ADR-092 | Обслуживание инстанса — версия схемы данных, миграции и удаление | ⚠️ Частично | [adr-092-instance-lifecycle-maintenance.md](./adr-092-instance-lifecycle-maintenance.md) |
| ADR-094 | Наблюдаемость — Prometheus-метрики, liveness/readiness и эксплуатационные алерты | ⚠️ Частично | [adr-094-observability-metrics.md](./adr-094-observability-metrics.md) |
| ADR-097 | Класс расширения «хранилище» (storage) — контракт портов, драйверы из коробки | ⚠️ Частично | [adr-097-storage-provider-class.md](./adr-097-storage-provider-class.md) |
| ADR-098 | Деградированный режим и восстановление хранилища | ⚠️ Частично | [adr-098-storage-degraded-recovery.md](./adr-098-storage-degraded-recovery.md) |
| ADR-099 | Единый egress-слой: доверие TLS/CA (mTLS, bootstrap `security-tls.json`, per-host профили, UI), адресная политика (`egress.tools`/`egress.webhooks`, `mcp.networkPolicy`) и HTTP/HTTPS/SOCKS5-прокси (`proxy.*`, Basic, `no_proxy`, proxied-режим, runtime-настройка из админ-UI, аудит и журнал); доменная аутентификация прокси (NTLM/Negotiate/Kerberos) — вне scope, делегируется egress-шлюзу | ⚠️ Частично | [adr-099-egress-tls-trust.md](./adr-099-egress-tls-trust.md) |
| ADR-100 | Пакет расширения и пайплайн в ядре: единый контракт доставки (`synth.pack`) и учёт прогонов | ⚠️ Частично | [adr-100-extension-packs-pipelines.md](./adr-100-extension-packs-pipelines.md) |
| ADR-102 | Аналитика и отчётность инстанса | ⚠️ Частично | [adr-102-analytics-reports.md](./adr-102-analytics-reports.md) |
| ADR-103 | Ядро шлюзов (`@itphx/synth-gateway-core`) и контракт канала | ⚠️ Частично | [adr-103-gateway-core-channel-contract.md](./adr-103-gateway-core-channel-contract.md) |
| ADR-106 | Authority-слой — полномочия пользователей и агентов как контент; Ф0–Ф5 реализованы (остаток — UI «Полномочия» и flavor-роли) | ⚠️ Частично | [adr-106-authority-layer.md](./adr-106-authority-layer.md) |
| ADR-115 | Мультимодальный ввод — вложения сообщений (Part, blob-порт, API, UI) | ⚠️ Частично | [adr-115-multimodal-input.md](./adr-115-multimodal-input.md) |
| ADR-116 | Состояние инстанса в SQL и blob-порты на томе | ⚠️ Частично | [adr-116-instance-state-and-blob-ports.md](./adr-116-instance-state-and-blob-ports.md) |
| ADR-118 | Поток сообщений v2 — ход как последовательность шагов | ⚠️ Частично | [adr-118-message-stream-v2.md](./adr-118-message-stream-v2.md) |
| ADR-120 | Бюджет памяти инстанса — лёгкие листинги, bounded-кэши и капы чтения | ⚠️ Частично | [adr-120-memory-budget.md](./adr-120-memory-budget.md) |
| ADR-121 | Portable offline-дистрибутивы — pinned Node и ripgrep, SHA256SUMS | ⚠️ Частично | [adr-121-offline-portable-distribution.md](./adr-121-offline-portable-distribution.md) |
| ADR-122 | Память как продукт — порты, плагин, индексы и recall | ⚠️ Частично | [adr-122-memory-product.md](./adr-122-memory-product.md) |
| ADR-126 | Поверхность ввода и скиллы — `/`-команды (без скиллов), `$`-скиллы, `@`-упоминания, `#`-сниппеты и `!`-скрипты проекта (реестр `.synth/scripts` → фоновый процесс); механика скиллов (формат `SKILL.md`, discovery/trust/scope, bundles, `skill`-тул) | ⚠️ Частично | [adr-126-input-surface-commands-mentions-snippets.md](./adr-126-input-surface-commands-mentions-snippets.md) |
| ADR-131 | Self-management инструменты инстанса и MCP | ⚠️ Частично | [adr-131-self-management-tools.md](./adr-131-self-management-tools.md) |
| ADR-135 | Единый контур исполнения — пулы, профили и provisioner | ⚠️ Частично | [adr-135-execution-contour.md](./adr-135-execution-contour.md) |
| ADR-136 | Модель доверия shell — аудит исполнений и внешний чекер команд | ⚠️ Частично | [adr-136-shell-trust.md](./adr-136-shell-trust.md) |
| ADR-137 | Изоляция исполнителя — non-root, сеть и файловая система | ⚠️ Частично | [adr-137-executor-isolation.md](./adr-137-executor-isolation.md) |
| ADR-138 | Контур исполнения плагинных инструментов — capability → пул, `ctx.runtime` | ⚠️ Частично | [adr-138-plugin-execution-contour.md](./adr-138-plugin-execution-contour.md) |
| ADR-148 | Хранение истории сессии — постранично вместо единого документа | ⚠️ Частично | [adr-148-history-storage-page.md](./adr-148-history-storage-page.md) |
| ADR-160 | Мультипровайдерная память — провайдеры, скоупы (агент/проект/инстанс), теги, настройки плагинов и секреты | ⚠️ Частично | [adr-160-memory-multi-provider.md](./adr-160-memory-multi-provider.md) |

## Предложения

| ID | Тема | Статус | Файл |
|----|------|--------|------|
| PROP-037 | Security step перед коммитом | 🧩 Предложение | [prop-037-commit-security-step.md](./prop-037-commit-security-step.md) |
| PROP-056 | MCP-сервер Synth и скиллы для внешних агентов: MCP над API v2, auth, права, форматы конфигов клиентов | 🧩 Предложение | [prop-056-synth-mcp-server.md](./prop-056-synth-mcp-server.md) |
| PROP-062 | Умная оптимизация контекста: `archive_context`, авто-суммаризация, приоритизация, стратегии | 🧩 Предложение | [prop-062-context-optimization.md](./prop-062-context-optimization.md) |
| PROP-064 | Браузер под управлением агента — серверный headless и пользовательский headed | 🧩 Предложение | [prop-064-agent-browser.md](./prop-064-agent-browser.md) |
| PROP-068 | Реестр и каталог скиллов и агентов: свой репозиторий, индекс, trust/guard, install-policy, agent-packs | 🧩 Предложение | [prop-068-skills-agents-registry.md](./prop-068-skills-agents-registry.md) |
| PROP-073 | Целостность клиента в гибриде: клиент недоверенный, enforcement на сервере; сигналы (подписи, DPoP/mTLS) опционально | 🧩 Предложение | [prop-073-client-integrity-hybrid.md](./prop-073-client-integrity-hybrid.md) |
| PROP-074 | Скрытие вместо удаления: soft-delete проектов/сессий/сообщений, исключение из LLM-контекста, read-only режим ADMIN/AUDITOR, restore/purge — ADMIN | 🧩 Предложение | [prop-074-soft-delete-retention.md](./prop-074-soft-delete-retention.md) |
| PROP-080 | Управляемый гибрид: режимы-полюса, идентичность и установка локально: режим — параметр запуска, без runtime-переключения, standalone=ADMIN / hybrid=роли сервера, «Установить локально» | 🧩 Предложение | [prop-080-managed-hybrid-modes.md](./prop-080-managed-hybrid-modes.md) |
| PROP-081 | Политики гибрида и защита от утечек: серверные политики (forbidden/remote-only/full, publish/fork allow | 🧩 Предложение | [prop-081-hybrid-policy-leak-protection.md](./prop-081-hybrid-policy-leak-protection.md) |
| PROP-083 | Кастомизация инстанса и брендинг: приветственное окно (+повторный вызов), конфиг брендинга (название/лого-подпись/ватермарка), серверная выдача; на потом — locked settings | 🧩 Предложение | [prop-083-instance-customization-branding.md](./prop-083-instance-customization-branding.md) |
| PROP-093 | Версионирование документации: версионные подкаталоги портала + селектор (вариант A под текущий nginx-деплой) или `mike` (вариант B при GitHub Pages), тегирование `synth-docs`, политика хранения | 🧩 Предложение | [prop-093-docs-versioning.md](./prop-093-docs-versioning.md) |
| PROP-104 | Внешний транспорт событий: публикация между репликами control plane | 🧩 Предложение | [prop-104-external-event-transport.md](./prop-104-external-event-transport.md) |
| PROP-105 | Координация в нескольких репликах: сессии, очередь, общее состояние | 🧩 Предложение | [prop-105-multi-replica-coordination.md](./prop-105-multi-replica-coordination.md) |
| PROP-109 | Централизация внешних агентных систем (федерация) | 🧩 Предложение | [prop-109-agent-system-federation.md](./prop-109-agent-system-federation.md) |
| PROP-110 | Портал-платформа — общий UI-kit, единый вход и шаблон специализированного портала | 🧩 Предложение | [prop-110-portal-platform.md](./prop-110-portal-platform.md) |
| PROP-131 | Зеркала внешних зависимостей сборки | 🧩 Предложение | [prop-131-external-dependency-mirrors.md](./prop-131-external-dependency-mirrors.md) |
| PROP-140 | Класс исполнителей MCP — пулы, хостящие MCP-серверы | 🧩 Предложение | [prop-140-mcp-executor-class.md](./prop-140-mcp-executor-class.md) |
| PROP-144 | MCP Events (SEP-3415) — события апстрима как источник автоматизаций; курс на protocol 2026-07-28 и SDK v2 | 🧩 Предложение | [prop-144-mcp-events-extension.md](./prop-144-mcp-events-extension.md) |
| PROP-147 | Внешние хранилища секретов (HashiCorp Vault и др.) — шов backend, вид `external`, замена порта | 🧩 Предложение | [prop-147-external-secret-backends.md](./prop-147-external-secret-backends.md) |
| PROP-167 | Клавиатурная модель UI — реестр хоткеев, диспетчер, настройки в профиле | 🧩 Предложение | [prop-167-keyboard-model-shortcuts.md](./prop-167-keyboard-model-shortcuts.md) |
| PROP-050 | Внешние движки (opencode/cline) — Runner: EngineManager, адаптеры, WS-канал backend↔runner, LLM Proxy :9090 | 🧊 Icebox | [prop-050-external-engines-runner.md](./prop-050-external-engines-runner.md) |
| PROP-053 | CLI и TUI: паритет публикуемого и dev-CLI, CLI как клиент API v2, TUI | 🧊 Icebox | [prop-053-cli-tui.md](./prop-053-cli-tui.md) |

## Vision

| ID | Тема | Статус | Файл |
|----|------|--------|------|
| PROP-055 | Обмен между инстансами Synth: идемпотентный upsert/дельта, peer-auth, обмен памятью, live-сессии | 🧩 Предложение (vision) | [prop-055-instance-exchange.md](./prop-055-instance-exchange.md) |
| PROP-057 | Loop Engine и Loop Design Wizard: `/design-loop`, Verification Rubric, LoopRunner, termination guards | 🧩 Предложение (vision) | [prop-057-loop-engine.md](./prop-057-loop-engine.md) |
| PROP-058 | Служебные агенты и консилиум (Council): panel/consensus/debate/verifier/judge, Council Gate; включает PROP-031 | 🧩 Предложение (vision) | [prop-058-service-agents-council.md](./prop-058-service-agents-council.md) |
| PROP-060 | Мультиконтурная архитектура (Contour Bridge): шлюз между контурами, обезличивание, аудит | 🧩 Предложение (vision) | [prop-060-multi-contour-bridge.md](./prop-060-multi-contour-bridge.md) |
| PROP-061 | Многослойная безопасность LLM: сканеры промптов/вывода, лимиты, HITL, аудит, неизменяемость аудита | 🧩 Предложение (vision) | [prop-061-llm-security-layers.md](./prop-061-llm-security-layers.md) |
| PROP-063 | Обучение пользователя и метрики: Pre-PR check, анализ сессий, дашборд без рейтингов | 🧩 Предложение (vision) | [prop-063-user-learning-metrics.md](./prop-063-user-learning-metrics.md) |
| PROP-067 | «Впитывание» организационных гайдлайнов → дефолты инстанса: ingestion, scope, версионирование/аудит | 🧩 Предложение (vision) | [prop-067-org-guidelines-defaults.md](./prop-067-org-guidelines-defaults.md) |

## Принятые и поглощённые (файлы удалены)

| ID | Куда | Примечание |
|----|------|------------|
| PROP-031 | [PROP-058](./prop-058-service-agents-council.md) | дубль; поглощён |
| PROP-047 | [ADR-122](./adr-122-memory-product.md) | реализованное ядро; vision — docs/MEMORY.md |
| PROP-048 | [ADR-131](./adr-131-self-management-tools.md) | срез 2026-11-10; остаток — deploy-тулы и read-only status-MCP |
| PROP-049 | [ADR-114](./adr-114-git-worktrees.md) | принято |
| PROP-054 | [ADR-130](./adr-130-plan-journal-work-panel.md) | принят 2026-11-08 |
| PROP-066 | [ADR-159](./adr-159-docs-gates.md) | поглощено гейтами |
| PROP-082 | [ADR-077](./legacy/adr-077-runtime-toolchain.md) | принято |
| PROP-085 | [ADR-115](./adr-115-multimodal-input.md) | принято |
| PROP-090 | [ADR-090](./adr-090-extension-api.md) | принято |
| PROP-091 | [ADR-091](./adr-091-backup-restore-transfer.md) | принято |
| PROP-092 | [ADR-092](./adr-092-instance-lifecycle-maintenance.md) | принято |
| PROP-094 | [ADR-094](./adr-094-observability-metrics.md) | принято |
| PROP-096 | [ADR-111](./adr-111-background-subagent-sessions.md) | принято |
| PROP-097 | [ADR-113](./adr-113-background-processes.md) | принято |
| PROP-098 | [ADR-104](./adr-104-mid-turn-steering.md) | принято |
| PROP-099 | [ADR-120](./adr-120-memory-budget.md) | принято |
| PROP-101 | [ADR-121](./adr-121-offline-portable-distribution.md) | принято |
| PROP-106 | [ADR-116](./adr-116-instance-state-and-blob-ports.md) | принято |
| PROP-107 | [ADR-105](./adr-105-external-credentials.md) | принято |
| PROP-108 | [ADR-106](./adr-106-authority-layer.md) | принято |
| PROP-124 | [ADR-124](./adr-124-remote-ssh-access.md) | принято |
| PROP-125 | [ADR-125](./adr-125-hybrid-remote-mcp.md) | принято |
| PROP-126 | [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) | принято |
| PROP-127 | [ADR-127](./adr-127-parallel-tool-execution.md) | принято |
| PROP-132 | [ADR-132](./adr-132-ui-terminal.md) | принят 2026-11-16 |
| PROP-133 | [ADR-140](./adr-140-project-access-sharing.md) | реализованы Ф1–Ф3 |
| PROP-135 | [ADR-135](./adr-135-execution-contour.md) | принято |
| PROP-136 | [ADR-136](./adr-136-shell-trust.md) | принято |
| PROP-137 | [ADR-137](./adr-137-executor-isolation.md) | принято |
| PROP-138 | [ADR-138](./adr-138-plugin-execution-contour.md) | принято |
| PROP-139 | [ADR-139](./legacy/adr-139-llm-gateway-hybrid.md) | принято |
| PROP-141 | [ADR-143](./adr-143-tool-timeouts.md) | принято |
| PROP-142 | [ADR-149](./adr-149-subagent-control-auto-recovery.md) | управление сабагентом на ходу и автовосстановление прерванных прогонов |
| PROP-143 | [ADR-150](./adr-150-stop-reason-history.md) | причина остановки хода в истории |
| PROP-148 | [ADR-160](./adr-160-memory-multi-provider.md) | принято |
| PROP-165 | [ADR-165](./adr-165-workspace-two-columns-addon-panels.md) | принят 2026-12-28 |

## Legacy

| ID | Тема | Статус | Файл |
|----|------|--------|------|
| ADR-027 | Двойная передача плана (диск + system prompt) | ⛔ Заменено | [legacy/adr-027-double-plan-passing.md](./legacy/adr-027-double-plan-passing.md) |
| ADR-046 | Скиллы и slash-команды (историческая редакция) | ⛔ Заменено | [legacy/adr-046-skills-and-slash-commands.md](./legacy/adr-046-skills-and-slash-commands.md) |
| ADR-077 | Инструментальное окружение исполнения — единый порт ExecutionPort и режим remote | ⛔ Заменено | [legacy/adr-077-runtime-toolchain.md](./legacy/adr-077-runtime-toolchain.md) |
| ADR-139 | LLM-шлюз по умолчанию включён в managed и hybrid | ⛔ Заменено | [legacy/adr-139-llm-gateway-hybrid.md](./legacy/adr-139-llm-gateway-hybrid.md) |

---

Всего документов: 146 (Решения: 84, Частично: 29, Предложения: 20, Vision: 7, Icebox: 2, Legacy: 4).
Удалено: 36 (принятые и поглощённые предложения; связь — в таблице «Принятые и поглощённые (файлы удалены)»).
