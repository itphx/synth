## Роль и границы

`@itphx/synth-core` — единственный источник движка и общей логики Synth: сессии,
очередь, контекст, LLM, MCP, permissions, безопасность, хранилище, HTTP API v2
(Hono), гибридный режим, CLI.

- **backend импортирует core; core не импортирует backend/ui** — зависимости
  идут только «вниз»: `shared → core → backend/ui`.
- Режимы: **standalone** (`synth serve`/`synth chat`, свой HTTP API + локальный
  `FileStore`, один API-ключ); **managed** (core как библиотека внутри backend:
  OIDC/RBAC — на стороне backend; `createStandaloneApp` поднимает
  `@itphx/synth`); **hybrid** (локальный core + удалённый backend).
- `src/main.ts` — точка входа CLI (внутренний инструмент: `serve`, `chat`,
  `connect`, `project publish|fork`, `config`, `session`, `audit`, `update`,
  `storage migrate` — перенос данных между backend'ами, `analytics rebuild` —
  бэкфилл роллапов аналитики, ADR-096/ADR-102).
  Публичный CLI `synth` — это пакет `@itphx/synth`, не core.

## Инварианты core

Полный список (44 пункта с обоснованием) — [docs/core/invariants.md](../../docs/core/invariants.md). Ниже — пакетные правила, которые нужно помнить всегда (общие инварианты — корневой `AGENTS.md` 1–41, здесь не дублируются).

- **Публичные точки входа:** `createStandaloneApp()` (`server/app.ts`), `createToolRegistry()`, `createAgentRegistry()`, `StorageContext` (`storage/storage-context.ts`), `ChatOrchestrator`, `SessionManager`, `QueueProcessorManager`, `EventBus`.
- **Пайплайны (ADR-101):** экспорты `src/index.ts` — движок (`PipelineEngine`), исполнители шагов, HTTP-фабрики, порты хранения, метрики.
- **История для LLM** — только через `ChatOrchestrator._sessionMessagesToLlm`: tool-chain структурно (assistant с `toolCalls` + парные `tool`-результаты), `repairToolPairing` на отправке (ADR-155).
- **Отключение user-реплики** выключает весь её ход (`suppressDisabledTurns`): assistant/tool/error до следующей user-реплики подавляются.
- **Планировщик провайдеров — один шов:** `ProviderLoadRegistry` (семафор на `provider:model:num_ctx`, приоритет интерактив/фон, `ProviderBusyError`).
- **Отключённые провайдер/модель — fail-closed:** `providerLoader` → `null`, ход получает `provider_disabled`/`model_disabled`.
- **ACL модели** — `models/model-access.ts`, шесть точек принуждения (ход, `task`, пайплайн-шаг, приём промпта, WS, `GET /models`).
- **Ни один LLM-вызов без проверки пары:** доступность (ACL), allowlist проекта, `enabled` — три шва: ход, `task`, шаг пайплайна.
- **Бюджет спрашивают все пути, создающие LLM-ход** (`deps.budgetAdmission` → `429 BUDGET_EXHAUSTED`).
- **Проектная LLM-политика (`Project.llm`)** — дефолты и allowlist, один резолвер (`models/project-llm.ts`); пустой список = «ограничения нет».
- **Каталог моделей:** `origin` и prune при синхронизации; **модель-группы (ADR-156)** — вариант на границе хода, пара агента сильнее группы.
- **Температура** — одна величина на прогон; провайдер/модель/sampling агента применяются при создании провайдера хода.
- **Сессионный shell-грант** — по сегменту-виновнику (`shellGrantPlan`); shell — только явные правила; наследование грантов — живое (ADR-029).
- **Доступность программы** — вопрос порта (`ExecutionPort.probe`/`requires`), а не control plane (ADR-077 шаг A).
- **Host-binding секретных заголовков** (ADR-105 §7); **секреты at-rest** — AES-256-GCM (`security/crypto.ts`).

## Поток сообщений v2 (ADR-118)

Полная спецификация — [docs/MESSAGE_FLOW.md](../../docs/MESSAGE_FLOW.md); core-специфика (точки входа, шаги, события) — там же, раздел «core-специфика».

## Гибрид (core-специфика)

Детали — [docs/HYBRID.md](../../docs/HYBRID.md) (раздел «core-специфика»).

## Карта модулей

Полная карта (каждый модуль `src/**` с описанием) — [docs/core/modules.md](../../docs/core/modules.md).

## Правила добавления тула / роута

Полные правила (13 пунктов с обоснованием) — [docs/core/adding-tools.md](../../docs/core/adding-tools.md). Коротко:

- **Тул:** `ToolDefinition` (Zod `parameters` + `capabilities`) → регистрация в `ALL_BUILTIN_TOOLS`; права — правилами permission-слоя, не `if` в туле; containment — по периметру сессии (`ToolContext.workingDir` + `allowedRoots`); строки — через `t()`/`i18n()`.
- **Роут:** фабрика в `server/routes/*` + монтирование в `server/app.ts`; переиспользуемая — `createXxxRoutes(auth, deps, opts)` (общая для core и backend).
- **Мутация реестра → событие** (инвариант 27): write-путь после успешной записи публикует событие в шину; стор — только через порт (ADR-096).
- **Доступ:** видимость сессий/проектов — `server/session-visibility.ts`; доступ к проекту — единый резолвер (PROP-133); группы — снимок принципала хода (ADR-140 Ф2); передача владения — `canTransfer` (ADR-140 Ф3).

## Вложения (ADR-115)

Детали — [docs/core/attachments.md](../../docs/core/attachments.md), [ADR-115](../../docs/arch_decisions/adr-115-multimodal-input.md).

## MCP

Детали — [docs/core/mcp.md](../../docs/core/mcp.md), [ADR-071](../../docs/arch_decisions/adr-071-mcp-servers-prompt.md), [ADR-152](../../docs/arch_decisions/adr-152-mcp-project-scope-isolation.md).

## Тесты и запуск

- Тесты: `pnpm --filter @itphx/synth-core test` (Vitest); точечно —
  `pnpm --filter @itphx/synth-core test -- --run src/engine/tools/task.test.ts`.
- Сборка: `pnpm --filter @itphx/synth-core build`; запуск собранного —
  `node dist/main.js serve` (`package.json`, scripts `start`).
- Dev-сервер — `./scripts/dev.sh core` (порт core — в корневом `AGENTS.md`).
- Публичный `synth` — пакет `@itphx/synth`; не добавлять в core команды, которых
  нет в `src/main.ts`.

## Чего не делать

- Не импортировать `backend`/`ui` из core (обратное направление).
- Не вызывать LLM мимо `GatewayProvider` (ADR-036).
- Не писать в `$SYNTH_DATA_DIR` в обход порта слоя хранения (`FileStore`/`JsonStore`/… — ADR-096/ADR-005).
- Не хардкодить permission-проверки в тулах (ADR-025/028/029).
- Не возвращать строки движка без i18n-ключа (ADR-041).
- Не вводить TSM/JSON-блок состояния — только Tool Use (ADR-039).
- Не писать байты вложений в blob мимо `AttachmentService`: он один делает MIME по сигнатуре, лимиты `attachments.*`, allowlist префиксов, запрет SVG и content-addressed путь с sidecar (ADR-115).
- Не обходить `blob_refs`: у каждого объекта-ссылки есть владелец (`message`/`pipeline-run`/`skill`/`process`); объект без ссылок уходит в GC через `attachments.gcDays` — «забытая» ссылка = потеря файла.
- Не ждать от guard/обфускации/сканера эффекта на бинарных вложениях: они работают только с текстом (`content`/`systemPrompt`/`tools`); метаданные (EXIF/IPTC/PNG-текст) срезает `stripMetadata` **на границе отправки** провайдеру, в blob лежит оригинал (ADR-115 §«Приватность»).
- Не дублировать спеку API (`docs/API_V2.md`) и общие правила корня.

## Куда смотреть

| Тема | Документ |
|------|----------|
| HTTP API v2 (спека) | `docs/API_V2.md` |
| Архитектура, слои | `docs/ARCHITECTURE.md` |
| Конфигурация | `docs/CONFIGURATION.md` |
| Гибридный режим | `docs/HYBRID.md` |
| Движки/runner, stateless | ADR-022 |
| LLM Gateway | ADR-036 |
| План/todo, Tool Use | ADR-039 |
| Ошибки LLM / i18n | ADR-041 |
| Гибрид | ADR-042, ADR-045 |
| Вложения сообщений (медиа-части, гидратация, лимиты) | ADR-115 |
| Blob-порты на томе, `blob_refs`, блоб-том | ADR-116 |
| архив сессий/проектов read-only (PROP-154 → ADR-154) | руты `sessions/{archive,unarchive,complete}`, `sessions/:id/pin`, `projects/{archive,unarchive,favorite}`, `GET/PUT user-settings` (`server/routes/{sessions,projects,user-settings}.ts`), read-only guard (`server/session-access-guard.ts` + prefix-guard проектов в `server/routes/projects.ts`), preflight (`sessions/archive-preflight.ts`), per-user стор (`sessions/user-settings-service.ts` + `storage/ports/user-settings-repository.ts`), шов отметки «завершена» в `engine/todo/service.ts` (авто-снятие через onCompletedCleared), PG-маппинг `archived_at`/`completed_at`/`completed_by` (`storage-postgres/src/ports/{sessions-mapping,sessions}.ts`, миграции 048/049/050) |

## MCP в локальных сессиях гибрида (ADR-125)

Детали — [docs/core/mcp.md](../../docs/core/mcp.md), [ADR-125](../../docs/arch_decisions/adr-125-hybrid-remote-mcp.md).

## Параллельное исполнение инструментов в шаге (ADR-127)

Детали — [docs/core/events.md](../../docs/core/events.md), [ADR-127](../../docs/arch_decisions/adr-127-parallel-tool-execution.md).
