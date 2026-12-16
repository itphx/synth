# ADR-162: Проектные события — один раз в канал проекта

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-16
> **Связано:** [ADR-009](./adr-009-session-event-bus.md) (шина событий сессии), [ADR-024](./adr-024-eventhub-transport.md) (единый транспорт событий), [ADR-118](./adr-118-message-stream-v2.md) §4/§6 (контракт событий и догон), [ADR-154](./adr-154-archive-favorites-completed.md) (архив/«Избранное», каскад архивации), [ADR-114](./adr-114-git-worktrees.md) §6 (`worktree.updated`), [ADR-101](./adr-101-pipeline-engine.md) (`pipeline.updated`), [ADR-140](./adr-140-project-access-sharing.md) §Ф2 (пересчёт подписок при смене доступа), [ADR-130](./adr-130-plan-journal-work-panel.md) (план/журнал), [ADR-042](./adr-042-hybrid-mode.md) (гибрид, `remote:`-id), инвариант 27 корневого `AGENTS.md`.
> Спецификации — [docs/API_V2.md](../API_V2.md) §3.3, [docs/MESSAGE_FLOW.md](../MESSAGE_FLOW.md), `packages/core/AGENTS.md`, `packages/backend/AGENTS.md`, `packages/ui/AGENTS.md`.

## Контекст

Проектно-скоуповые события (`project.updated`, `project.deleted`, `plan.updated`, `worktree.updated`,
`pipeline.updated`, `fs.changed` проекта) адресовались **каналу каждой сессии проекта**: публикатор
брал список сессий (`listSessions({ projectId }, { includeArchived: true })`) и в цикле звал
`eventBus.publish(s.id, …)`.

1. **Fan-out по числу сессий.** В проекте с 785 сессиями одна мутация (инцидент:
   `project_log_write`) давала **785 одинаковых кадров** в шине — и столько же доставок каждому
   подписанному клиенту.
2. **UI перечитывал проект на каждый кадр.** Диспетчер обрабатывал `project.updated` как
   «перечитать проект» — 785 `GET /projects/:id` подряд, панель и дерево подвисали.
3. **Потолки не решали.** `WORKTREE_EVENT_MAX_SESSIONS` / `PIPELINE_EVENT_MAX_SESSIONS` (200)
   обрезали цикл: часть сессий (и их клиентов) не извещалась вовсе — правильно это не работает
   ни с потолком, ни без него.
4. **Канал сессии — не место для проектного факта.** Инвентарь worktree, план, пайплайны, журнал
   и инварианты принадлежат **проекту** (ADR-014), а не отдельной сессии; адресат «все сессии
   проекта» — это производная от состава сессий, который меняется.

## Решение

### 1. Канал проекта `project:<projectId>`

- В шине появляется **проектный канал** — `project:<projectId>`; хелперы в
  `packages/shared/src/types/event-channels.ts`: `PROJECT_EVENT_CHANNEL_PREFIX`,
  `projectEventChannel(projectId)`, `isProjectEventChannel(channel)`,
  `projectIdOfEventChannel(channel)`. Это **канал шины**, а не новый транспортный канал
  (инвариант 6 не нарушен: WS `/ws/events` и SSE `/api/v2/events` прежние, ADR-008/009/024).
- **Проектное событие публикуется ровно один раз** в `project:<id>` — без копий по сессиям:
  - `project.updated` — `{ project_id, kind }`, `kind` ∈ `log | invariants | updated | access | archive | unarchive`;
  - `project.deleted` — `{ project_id, kind: 'deleted' }` (публикуется **до** удаления, пока канал ещё адресуем);
  - `plan.updated` — `{ project_id, version }`;
  - `worktree.updated` — `{ project_id, worktree_id?, action }` (+ `fs.changed { project_id, scope: 'all' }`);
  - `pipeline.updated` — `{ pipelineId, projectId, action }`;
  - HTTP-мутация workspace — `fs.changed { project_id, scope, paths?, op?, from?, to?, source: 'http' }`.
- **Кто публикует** (единые швы, не россыпь по хендлерам): `engine/project/events.ts`
  (`publishProjectUpdated`, `publishProjectChanged`, `publishProjectFsChanged`),
  `engine/plan/events.ts` (`publishPlanUpdated`), `engine/worktree/events.ts`
  (`publishWorktreeUpdated`), `engine/pipelines/events.ts` (`publishPipelineUpdated`), роуты
  (`server/routes/projects.ts`, `server/routes/project-plan.ts`, `server/routes/project-log.ts`,
  `server/app/mount-routes.ts`, backend `routes/projects.ts`/`app/mount-routes.ts`) и тулы
  (`engine/tools/project-manage.ts`, `project-repos.ts`, `instance-mcp.ts`,
  `orchestrator/fs-change.ts`).
- **Сессия без проекта:** `fs.changed` адресуется каналу сессии (`project_id: null`) — проекта,
  в канал которого можно опубликовать, у неё нет (ADR-040).

### 2. Кто подписывается

- **Standalone (`server/app/ws-events.ts`):** клиент подписывается на каналы **видимых ему
  проектов** (`deps.listVisibleProjectIds` → `EventWebSocketSubscriptions.subscribeToProject`);
  watch-all клиенты покрыты `subscribeAll` без дублей; до-подписка — в `subscribeToSession`
  (сессия проекта → её `projectId`).
- **Managed (`packages/backend/src/events/hub.ts`):** подписка на проектные каналы по тому же
  резолверу видимости (`resolveVisibleProjectIds`), что и список сессий; `resyncClient` пересчитывает
  набор при смене доступа (`resyncAllClients` — на `project.updated { kind: 'access' }`);
  снятие — при unregister/shutdown; watch-all (`allSessions`) — через `subscribeAll` без дублей;
  до-подписка — в `subscribeToSession` (как `subscribeToProject`).
- **Догон:** журнал проектных каналов входит в `replay` (`since`/`Last-Event-ID`) — `eventBus.since(projectEventChannel(id), seq)`
  в `replayForClient`; клиент держит курсор (`lastEventSeqBySession`) для проектного канала, но
  диспетчер **не пишет метки живости хода** на проектный канал (это не сессия).
- **Гибрид:** удалённый канал приходит как `remote:project:<id>` (ADR-042); `isProjectEventChannel`
  и `projectIdOfEventChannel` его понимают, `projectIdOfEventChannel` возвращает `remote:<id>` —
  ровно то значение `project_id`, что в payload. В гибриде проектные каналы покрываются `subscribeAll`.

### 3. UI: коалесинг + single-flight

- **Единый шов проектных сигналов** — `ui/src/stores/transport/dispatcher/project-signals.ts`:
  окно `PROJECT_REFRESH_DEBOUNCE_MS = 200` **на проект**; «первое событие» открывает окно и не
  продлевается последующими; набор `kind` накапливается, на срабатывании — минимальная работа по
  виду: только `log` → одна страница журнала; `invariants` → деталь проекта; `access`/`archive`/
  `unarchive` → деталь + refresh дерева; `updated`/неизвестный → полный набор один раз; смешанный →
  объединение действий без дублей. `plan.updated` проектного канала → перечитывание детали проекта
  без `refreshSessionFromApi`.
- **Single-flight с dirty-повтором** (`ui/src/stores/single-flight.ts`) в `projectsStore.getProject`,
  `projectLogStore.refresh`, `filesStore.refreshProject`: параллельные вызовы схлопываются, вызов
  во время запроса даёт ровно один повтор (latest-wins), ошибка слот не залипает.
- **Потолки `WORKTREE_EVENT_MAX_SESSIONS` / `PIPELINE_EVENT_MAX_SESSIONS` удалены** вместе с циклом
  по сессиям: адресат один, ограничивать нечего.

### 4. Гейты

- `packages/core/src/events/project-channel-census.test.ts` — статическая перепись исходников core
  и backend: (a) публикации в шину в цикле по сессиям нет (замороженный allowlist — только адресные
  `queue.stalled` boot-восстановления), (b) проектные события публикуются в канал, полученный из
  `projectEventChannel(...)`, а не в канал сессии. Обход правила — дефект.
- Тесты поведения: `core/src/server/app.ws-project-channel.test.ts`,
  `backend/src/events/project-channels.test.ts`,
  `ui/src/stores/transportStore.project-channel.test.ts`, `ui/src/stores/singleFlight.test.ts`.

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Оставить потолок 200 сессий и коалесить на клиенте | смягчение, а не решение: часть сессий/клиентов не извещается вовсе (потолок резал список), а сервер всё равно платит перебором каналов; на 785 сессиях цикл остаётся |
| Инстансный канал с `project_id` в payload | в managed инстансный канал доставляет `USER` только «пользовательские» типы по списку `USER_FACING_INSTANCE_EVENTS`; адресная видимость по проекту в нём не выражается — утечка чужих проектов или недодоставка |
| Дедуп на доставке (один кадр на клиента, сколько бы копий ни пришло) | костыль: сервер по-прежнему делает N публикаций и N подписок, журнал/`eventSeq` засоряются копиями, догон дороже; причина (fan-out) остаётся |
| Проектный канал как отдельный транспортный поток | нарушил бы инвариант 6 (ADR-008/009/024): новых транспортных каналов не заводим — это канал той же шины |

## Последствия и ограничения

- **Новое проектное событие обязано идти в канал проекта** (`projectEventChannel(projectId)`);
  публикация в канал сессии/цикл по сессиям ловится гейтом `project-channel-census.test.ts`.
- **Гибрид:** канал `remote:project:<id>`, `projectIdOfEventChannel` возвращает `remote:<id>` (id
  не смешиваются, ADR-042); подписка в гибриде — `subscribeAll`.
- **Сессия без проекта:** `fs.changed` остаётся в канале сессии (`project_id: null`).
- **Архивные сессии** больше не участвуют в адресации: событие в канал проекта видят подписчики
  видимых проектов (в т.ч. после каскада архивации, ADR-154), перечислять сессии с
  `includeArchived: true` не нужно.
- **Документация:** утверждения «в канал каждой сессии проекта» / «в каналы сессий проекта»
  в спеках и `AGENTS.md` заменены на канал проекта (инвариант 27).

## Статус в коде

| Что | Где |
|---|---|
| Канал проекта и хелперы (`projectEventChannel`, `isProjectEventChannel`, `projectIdOfEventChannel`) | `packages/shared/src/types/event-channels.ts` (`packages/shared/src/types/index.ts` — реэкспорт) |
| Публикация `project.updated`/`project.deleted`/`fs.changed` | `packages/core/src/engine/project/events.ts` (`publishProjectUpdated`, `publishProjectChanged`, `publishProjectFsChanged`) |
| `plan.updated` | `packages/core/src/engine/plan/events.ts` (`publishPlanUpdated`) |
| `worktree.updated` + `fs.changed` | `packages/core/src/engine/worktree/events.ts` (`publishWorktreeUpdated`) |
| `pipeline.updated` | `packages/core/src/engine/pipelines/events.ts` (`publishPipelineUpdated`) |
| `fs.changed` движка (проект — канал проекта, без проекта — канал сессии) | `packages/core/src/engine/orchestrator/fs-change.ts` |
| Роуты/точки сборки: проекты, план, журнал, пайплайны | `packages/core/src/server/app/mount-routes.ts`, `packages/core/src/server/routes/{projects,project-plan,project-log,pipeline-project-routes}.ts`, `packages/backend/src/routes/projects.ts`, `packages/backend/src/app/mount-routes.ts` |
| Тулы | `packages/core/src/engine/tools/{project-manage,project-repos,instance-mcp}.ts` |
| Standalone WS: подписка на каналы видимых проектов, до-подписка, replay | `packages/core/src/server/app/ws-events.ts` (`EventWebSocketSubscriptions.subscribeToProject`, `listVisibleProjectIds`, `eventBus.since`) |
| Managed `EventHub`: подписки проектов, resync, replay | `packages/backend/src/events/hub.ts` (`resolveVisibleProjectIds`, `resyncClient`, `_subscribeClientToProject`, `replayForClient`, `subscribeToProject`) |
| UI-коалесинг проектных сигналов | `packages/ui/src/stores/transport/dispatcher/project-signals.ts` (`scheduleProjectSignal`, `scheduleProjectPlanRefresh`, `PROJECT_REFRESH_DEBOUNCE_MS`), `packages/ui/src/stores/transport/dispatcher/{index,session}.ts` |
| UI single-flight перечитываний | `packages/ui/src/stores/single-flight.ts` (`runSingleFlight`), `packages/ui/src/stores/{projectsStore,projectLogStore,filesStore}.ts` |
| Гейт | `packages/core/src/events/project-channel-census.test.ts` |
| Тесты | `packages/core/src/server/app.ws-project-channel.test.ts`, `packages/backend/src/events/project-channels.test.ts`, `packages/ui/src/stores/transportStore.project-channel.test.ts`, `packages/ui/src/stores/singleFlight.test.ts` |

## История

- 2026-12-16 — ADR-162 создан: проектные события — один раз в канал проекта (ADR).
