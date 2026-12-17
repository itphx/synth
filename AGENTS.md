# Synth — архитектурные соглашения

> Здесь только то, что нужно постоянно; подробности — в `docs/`, `docs/arch_decisions/`, `.synth/skills/`; трогаешь подсистему — сначала таблица «Куда смотреть (триггеры)». Правила ведения решений и жизненный цикл документов — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md); предложения и сроки — [docs/roadmap.md](./docs/roadmap.md).

## Язык

Все сообщения, коммиты и документация — **на русском**. Не коммитить без явной просьбы пользователя.

Русский — канонический язык документации. Для публичного GitHub-зеркала поддерживаются EN-версии: `README.en.md` в корне и спецификации в `docs/en/`. Терминология — [`docs/en/GLOSSARY.md`](./docs/en/GLOSSARY.md); при расхождении с англоязычными строками продукта (UI `packages/ui/src/lib/i18n/messages/en.ts`, движок `packages/core/src/engine/system-messages.ts`) приоритет у продукта.

Пара журнала изменений: `CHANGELOG.md` — EN-файл публичного зеркала, канон — `CHANGELOG.ru.md`.

Меняешь RU-документ, у которого есть EN-версия — обнови EN в том же коммите. Если перевод отстаёт осознанно — пометь расхождение в шапке EN-файла строкой вида `> ⚠️ RU-версия обновлена <дата>; перевод отстаёт`.

## Инварианты (не нарушать)

1. План — в `project.plan`, todo — в `session.todos`; состояние менять только инструментами `plan_*`/`todo_*`, не файлами (ADR-039).
2. Хранилище — только через порты слоя хранения (`StorageContext`, ADR-096); файловая реализация — `FileStore`/`JsonStore` (JSON + атомарная запись tmp→rename, ADR-005); писать в `$SYNTH_DATA_DIR` в обход порта нельзя. Исключение: фикс самого хранилища / миграция схемы. **Запись сессии — только точечными мутациями порта** (`mutateMeta`/`mutateHistory`/`mutateMessage`/`appendMessage`): полная запись (`save`/`saveSession`/`updateSession`) допустима лишь для create/import/replace (материализация, импорт, перенос, миграция backend'а) — иначе снимок, прочитанный до чужой дозаписи, затирает её (ADR-144, гвард — `packages/core/src/sessions/session-write-census.test.ts`).
3. Любой LLM-вызов — через `GatewayProvider` (guard, обфускация, rate limit, аудит); провайдера напрямую не дёргать (ADR-036). Это включает **эмбеддинги**: только `GatewayProvider.embed` (не `provider.embed`) — в том числе для плагинов через сервис фасада `facade.embed` (ADR-107); микро-слой и память ходят только этим путём.
4. Движки stateless: история и состояние — на бэкенде; движок получает историю + новое сообщение + контекст (ADR-022).
5. Permissions и режимы — только через permission-слой (`plan`/`act`/`yolo`, `allow`/`deny`/`ask`); не хардкодить проверки в тулах (ADR-025/ADR-028/ADR-029).
6. Транспорт UI — EventHub + TransportClient (`/ws/events`) с фоллбеком на SSE; новых **транспортных** каналов не плодить (ADR-008/ADR-009/ADR-024); каналы **шины** — сессионный, инстансный, личный и проектный `project:<id>` (ADR-162).
7. Гибрид: id удалённых сущностей — `remote:<uuid>`, маршрутизация по полю `origin`; id не смешивать (ADR-042).
8. Проект — контейнер (сессии, файлы, контекст); `projectId` опционален — сессия может жить без проекта (ADR-014/ADR-040).
9. Ошибки LLM — через `classifyLlmError`/`isLlmErrorRecoverable`; строки движка — через ключи `shared/i18n` (ADR-041).
10. Конфиг — приоритет CLI-флаги > `SYNTH_*` env > config.yaml > defaults; читать только через `@itphx/synth-shared/config` (ADR-023).
11. Состояние агента передаётся через Tool Use, а не JSON-блоком в ответе модели (ADR-039).
12. Коммит — только по явной просьбе пользователя. Новые зависимости/инструменты — только с разрешения.
13. Секреты (токены, ключи, пароли) — не коммитить и не писать открытым текстом в журнал задач и документацию (только плейсхолдеры); секреты живут в `secrets/` вне git-репозитория `synth/`.
14. AGENTS.md (корневой и пакетные) держать в актуальном состоянии: изменил поведение пакета/процесс/окружение — обнови соответствующий файл; правки инструкций согласовывать с пользователем; процедура — скилл `synth-agents-md`.
15. Создание сессии — только через единый funnel `RequestSessionService` → `EventRouter` (явный запрос — `direct`, внешнее событие — через Router); `SessionManager.createSession` — materialization-примитив (fork/import/материализация события), для прямых запросов его не вызывать (ADR-089).
16. Доступ к ресурсу с идентификатором проверяется **на границе**, а не в обработчике: сессия — единый prefix-guard `server/session-access-guard.ts` (вешается на `/:id` и `/:id/*` вместе с `requireAuth`, вид доступа `read`/`write` выводится из HTTP-метода). Дублирующих проверок внутри обработчиков нет — иначе правила расходятся (дважды: ложный 403 у `LEAD` на части `:id`-маршрутов). Граница приложения — единый fail-closed гейт (`app.use('/api/v2/*', requireAuth)` в managed backend, `app.use('/api/*', …)` в standalone) с **общим** allowlist публичных путей по методу+пути (`packages/core/src/server/app/public-routes.ts`; backend — реэкспорт из core): роутер, смонтированный без guard'а, анонимным не становится. Матрица — `packages/backend/src/routes/session-idor-matrix.test.ts`.
17. На нетривиальный security-фикс — инвариант и матрица тестов: негативная **и** положительная (владелец/участник проекта/`ADMIN`/`LEAD`/`AUDITOR`/чужой), плюс тест-перепись по смонтированному приложению — падает при появлении `:id`-маршрута вне матрицы (`session-idor-matrix.test.ts`; полная перепись доступа ко всем роутерам — `packages/backend/src/app/route-access-census.test.ts`).
18. Уведомление хаба (WS/SSE) — инвариант: **путь, создающий сессию, публикует `session.created`** (в собственный канал — для импорта/переноса проекта/роутов, в канал родителя — для дочерней сессии саб-агента), а хабы подписывают владельца сами, без правки в каждом месте. Детект события — общий шов `packages/core/src/events/child-session.ts` (`extractChildSessionId`/`extractCreatedSession`): им пользуются и managed `EventHub`, и standalone `/ws/events` (`EventWebSocketSubscriptions` — авто-подписка по `session.created`/`child.*`, форвард первого кадра не подписанному заранее владельцу); `forkProjectToLocal` (`remote/transfer.ts`) публикует `session.created` сам. Точечные колбэки (`onSessionMaterialized`/`onSessionCreated`/`onSessionForked`) сохранены лишь как идемпотентные ускорители подписки до publish. Подписка строго по владельцу (нет владельца — fail-closed), событие доставляется после подписки (ADR-089).
19. Внешний отправитель в standalone нормализуется к локальному пользователю (`local`): владелец сессии — человек, а в single-user инстансе человек один; внешний id (`tg:<id>`) остаётся для routing/привязок/metadata (`createExternalIdentityResolver`, опция `localUserId`).
20. Перед релизом — обязательный внутренний аудит безопасности: гейт `security-gate` в `release.yaml` не пропустит сборку без содержательной записи аудита релизуемой версии (`docs/security/releases/<version>.json`: каждая проверка с `command`+`result`); прогон ведёт роль-аудитор по `docs/security/AUDIT-CHECKLIST.md` (политика — `docs/security/README.md`).
21. Роли участника проекта: `VIEWER` читает, `EDITOR`/`OWNER` мутирует (`canReadProject` vs `canEditProjectContent`); read-уровень доступа **не** расширяет права на изменение (применяется и к доступу по id сессии, и к FS/проектным роутам). **`service-key` — не участник проекта**: выданные ключу роли (`ADMIN` в том числе) проектных прав ему не дают, поэтому граница для него — проекция `allowedProjects` (`checkServiceProjectProjection`, `core/src/server/service-scope.ts`), применяемая **до** RBAC и до порта на любом роуте, адресующем проект (`projectId` в пути/query/теле); instance-операции проект не адресуют, поэтому для ключа с непустым `allowedProjects` они fail-closed (`403 PROJECT_FORBIDDEN`). Перепись — `core/src/server/service-projection-census.test.ts`: новый роут-файл, читающий проектный id, без записи в реестре (`applied`/`debt` + причина) роняет тест; новые долги — только через замороженный `KNOWN_DEBT`. Покрытие проверяется не маркером «в файле есть шов», а отношением: на каждый сигнал адресации проекта (`?project_id=`/`?projectId=`) должен приходиться вызов шва; формы, которым шов не нужен (проброс id в объект/ответ, единый резолвер), объявлены осознанно в замороженном `ADDRESSING_ALLOWANCE` с причиной — новый адрес без шва роняет тест, а ненужная запись допуска роняет его же как устаревшая. Локализация текста `403 PROJECT_FORBIDDEN` — **не** опция роут-фабрик: managed `app.ts` кладёт строку в контекст запроса одним middleware (`setProjectForbiddenMessage`), шов её читает, core/standalone получает русский дефолт.
22. Источник доверия TLS/CA один — секция `security.tls` (ADR-099): подсистемы **не** создают собственных HTTP-агентов/диспетчеров и **не** полагаются на `NODE_EXTRA_CA_CERTS` как на конфигурацию (env остаётся лишь совместимостью для дочерних процессов); все исходящие вызовы — через общий транспорт (`egressFetch` / глобальный undici-dispatcher, ставится `initTlsTrust` при старте). TLS **применяется при старте**, но настраивается runtime: bootstrap `{dataDir}/security-tls.json` (0600, читается до PG — осознанное исключение из «всё через порты»), приоритет `SYNTH_TLS_*` > runtime(UI) > config; CA-бандл, default mTLS-клиент и per-host `mappings` (exact/`*.suffix`/`*`, первое совпадение; PG — тот же профиль), `proxy.tls` — отдельно; изменения — после рестарта (`restartRequired`), аудит `scope:'tls'`. TLS-параметры (`sslmode`/`sslrootcert`/`sslcert`/`sslkey`/…) в DSN PostgreSQL **запрещены** — политика доверия задаётся только `storage.postgres.sslmode` + `security.tls`.
23. Прокси — часть egress-слоя (ADR-099 п. 16–21, 27): секция `proxy` (HTTP/HTTPS/SOCKS5, Basic, TLS/mTLS к https-прокси, `noProxy`) с **именованными профилями и host-правилами** (`mode: all|selected`, `defaultProfile`, `profiles.<name>` со своим URL/auth/tls, `rules[]` — порядок = приоритет, первое совпадение; `noProxy` важнее правил; CIDR — только по IP-литералу; `action: direct` без `profile`) настраивается в `config.yaml`/env **и в разделе «Сеть» → «Прокси»** (runtime-override в `RuntimeSettings.proxy`, `settings.json`/PG); приоритет `SYNTH_PROXY_*` > runtime(UI) > config > стандартные env (`fromEnv`); `profiles`/`rules` runtime заменяет целиком. Применение — при старте (`restartRequired`). Пароли Basic — только env/файлы: `default` — `SYNTH_PROXY_PASSWORD`/`{dataDir}/secrets/proxy-password`, остальные — `SYNTH_PROXY_<NAME>_PASSWORD`/`{dataDir}/secrets/proxy/<name>.password` (409 для UI при env); TLS-материалы профиля — `secrets/proxy/<name>/{ca.pem,client.crt,client.key}`; аудит `scope:'proxy'`. Legacy (без `profiles`/`rules`) = синтетический профиль `default`. Доменная аутентификация прокси (NTLM/Negotiate/Kerberos) в приложении **не реализуется** — делегируется промежуточному egress-прокси/шлюзу (Squid `login=NEGOTIATE`, px), ADR-099 п. 25; SOCKS5 — best-effort без target CA/mTLS (п. 26); git/stdio-MCP per-host маршрут не умеют (один прокси через child-env; в `selected` прокси-env им не ставится); runtime-reload — остаток.
24. Перезапуск инстанса — только graceful shutdown с **exit code 75** и подъём супервизором (ADR-092 п. 7): `POST /api/v2/maintenance/restart {confirm:true}` → 202 (идемпотентно, аудит `restart.requested`), режим `SYNTH_RESTART_MODE=disabled|process|supervisor` (default `disabled`; CLI `synth serve --restart-mode` приоритетнее). Переинициализацию процесс-глобальных singleton'ов «на лету» (dispatcher/TLS, пул PG, MCP, шедулер) не делать — только рестарт процесса. `startedAt` в `/health`/`/api/v2/health` — аддитивное поле для UI; в multi-replica endpoint перезапускает только свой pod (весь Deployment — `kubectl rollout restart`).
25. Наблюдаемость — **контракт**, а не соглашение (ADR-094): имена `synth_*` и лейблы (`method`/`route`/`status`/`provider`/`model`/`kind`/`outcome`/`source`/`op`/`currency`/`backend`/`store`/`action`/`effect`) фиксированы; `route` — шаблон (неизвестный → `other`), `session_id`/`user_id`/сырые пути/query запрещены; SSE/WS вне гистограммы; новых зависимостей для рендера не добавлять (свой реестр). `GET /metrics` **вне** `/api/v2`, off by default (`metrics.enabled`/`SYNTH_METRICS_ENABLED`); runtime-значение задаётся в UI «Метрики» (`settings.json`/PG, приоритет `SYNTH_METRICS_ENABLED` > runtime > config > `false`) и применяется **после рестарта** (`restartRequired`), middleware/коллекторы создаются при старте. Опциональный токен — только env `SYNTH_METRICS_TOKEN` или файл `{dataDir}/secrets/metrics-token` (в `config.yaml` не хранится; UI пишет файл write-only, при env → 409). `/ready` ≠ liveness: деградация хранилища остаётся ready (503 — только старт/fail-closed); `synth_ready` — метрика того же состояния. Дефолт `llmGateway.enabled` — `true` во всех профилях (ADR-147; профильных различий нет); при явном отключении (`config.yaml`/env/тумблер UI) `/health`/`/ready` отдают `llmGateway:'disabled'` + `warnings:['llm-gateway-disabled']` — это предупреждение, readiness не ломается. Runbook — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).
26. Цикл обработки сообщений — **единая спецификация** ([docs/MESSAGE_FLOW.md](./docs/MESSAGE_FLOW.md): приём, очередь, ход/шаги, события, индикаторы); контракт событий — [docs/API_V2.md](./docs/API_V2.md) §3.3, решение — [ADR-118](./docs/arch_decisions/adr-118-message-stream-v2.md). Поведение цикла (события, шаги, статусы, индикаторы, очередь) меняется только вместе со спецификацией и тестами; точки входа: `packages/core/src/queue/processor.ts` (приём/очередь/ретраи), `packages/core/src/engine/orchestrator.ts` + `orchestrator/phases/process-finalize.ts` (ход/шаги/финал), `packages/core/src/engine/orchestrator/turn-events.ts` + `events/bus.ts` (события/догон), `packages/core/src/server/serialize.ts` (DTO), `packages/ui/src/stores/transportStore.ts` + `components/chat/{MessageList,ChatMessage}.tsx` (UI-состояние/индикаторы), `packages/ui/src/components/chat/QueuePanel.tsx` (очередь).
27. Синхронизация мутаций между клиентами — **инвариант**: мутация, видимая другому клиенту (сообщения, история, проект, план, workspace), публикует событие в шину, а UI обязан его обработать — иначе лента «залипает» после действий другого клиента. Адрес — **по скоупу сущности** (ADR-162): сессионные события (`message.deleted`/`message.updated`/`session.messages.cleared`/`todos.updated`/…) идут в канал сессии, а проектно-скоуповые (`project.updated`/`project.deleted`/`plan.updated`/`worktree.updated`/`pipeline.updated`, проектный `fs.changed`) — **ровно один раз в канал проекта** `project:<projectId>` (`projectEventChannel`, `packages/shared/src/types/event-channels.ts`), **не** копией в канал каждой сессии проекта: в проекте с 785 сессиями цикл по сессиям давал 785 кадров на мутацию и вешал UI (инцидент `project_log_write`; потолки `*_EVENT_MAX_SESSIONS` сняты — они теряли часть сессий). Сессия без проекта свой `fs.changed` публикует в канал сессии (`project_id: null`). Клиенты (standalone `/ws/events`, managed `EventHub`) подписываются на каналы **видимых** проектов (тот же резолвер видимости, что у списков; пересчёт — при смене доступа, догон `since` — по проектным каналам); UI коалесит проектные сигналы (окно `PROJECT_REFRESH_DEBOUNCE_MS` = 200 мс на проект, `ui/src/stores/transport/dispatcher/project-signals.ts`, минимальная работа по `kind`) и перечитывает проект через single-flight (`ui/src/stores/single-flight.ts`). Гейт — `core/src/events/project-channel-census.test.ts`. События идут в существующей шине (ADR-024/ADR-118), новых **транспортных** каналов не заводим (проектный канал — канал той же шины). **`session.updated` не несёт историю**: публикуется только сводка (`SUMMARY_SERIALIZE_OPTS` = `includeMessages: false`, `core/src/server/serialize.ts`) — история доставляется `message.*`-событиями и `GET /sessions/:id/messages`. Полный документ в событии на длинной сессии — десятки мегабайт на кадр (инвариант 25 про метрики рядом: события не должны весить как данные). Гейт — `core/src/events/session-updated-census.test.ts` (ADR-148). **Сводку публикует только `publishSessionSummary`** (`packages/core/src/sessions/session-events.ts`): ритуал `getSessionMeta → serializeSession(…, SUMMARY_SERIALIZE_OPTS) → publish` по месту не копировать — десять копий уже дали в канал частичные payload'ы (`{completed_at:null}` вместо сводки, PROP-154 Ф3). **Персональные** события (`user_settings.updated`) идут в **личный** канал (`channel = userId`): рассылать их в инстансный канал нельзя, а подписка на свой канал заведена у клиента (managed `EventHub`, standalone `/ws/events`) — иначе событие уходит в 0 подписок.
28. При `execution.mode=remote` все файловые/git/shell-тулы исполняются **только** на исполнителе; порт — `exec+fs+stream`; control plane не читает ФС агента (ADR-135).
29. Shell — произвольный код: `shell-guard`/path-периметр — guardrail, не граница; обязательны аудит исполнений и внешний чекер (ADR-136).
30. Все runtime-образы non-root; `readOnlyRootFilesystem`/сетевые классы `none|restricted|full` — контракт изоляции исполнителя (ADR-137).
31. Автоматизации — **только в проекте**: расписания, таймеры и будильники привязаны к `projectId`/`sessionId`, инстансных нет; срабатывание таймера доставляется как завершение фонового прогона (`RouteDecision.delivery:'steer'` → notifier), комментарий — единственный смысл срабатывания, своего промпта у будильника нет (ADR-141). Перенос сессии между проектами — только через `SessionMoveService`: живые ресурсы дают `409`, согласие `move_consent` даёт человек, эффекты фиксируются в `session.moved.effects[]` и служебном `session_moved` (ADR-142).
32. Идентификатор ресурса, пришедший **в теле** запроса, проверяется так же, как `:id` на границе (продолжение инварианта 16): `parentId` в `POST /sessions` — родитель должен существовать (`400 VALIDATION_ERROR`) и быть доступен **на запись** (`403 FORBIDDEN`): ребёнок наследует его правила (ADR-029) и пишет в него гранты; `projectId` в `POST /sessions` и при переносе `PATCH /sessions/:id` — право **редактирования** проекта (`canEditProjectContent`/`canEditProject`), потому что ходы сессии пишут в `project.workspace` (инвариант 21); `source_session_id` в `POST /sessions/:id/messages/merge` и `POST /sessions/:id/references` — доступ **на чтение** к источнику (иначе merge копирует сообщения любой сессии). Проверки — шов в фабрике роутов (`ensureParentAccess`/`ensureProjectEditAccess`/`ensureSourceSessionAccess`), не россыпь в обработчиках; матрица — `session-idor-matrix.test.ts` (секции «идентификатор в теле»).
33. Security-поля сессии — отдельная привилегия: `settings.permission`, `settings.mcpToolSettings`, `settings.executorProfile`, `settings.browserProfile` меняет только владелец сессии (или сессия без владельца) и сквозной доступ `ADMIN`/`LEAD`; право редактирования проекта их **не** даёт. Guard — `packages/core/src/server/session-security-fields-guard.ts` (route-level на `PATCH /sessions/:id`), блокируется **фактическое изменение** значения (UI присылает `settings` снимком — «эхо» неизменённого поля не 403). Список полей — `SESSION_SECURITY_SETTINGS_FIELDS`: новое поле, влияющее на политику исполнения, добавляется туда осознанно.
34. Журнал решений (`scope:'permission'`) — **полный и атрибутированный**: выдача и снятие сессионного `allow` через `PATCH /sessions/:id` пишутся (`action:'allow'`/`'revoke'`) с актором-**запросившим**, а не владельцем сессии; значение команды `execute_shell` в журнале маскируется (`engine/permission/audit-redact.ts`: `Bearer`/`Basic`/`TOKEN=…`/`--password`/DSN с паролем/`-u user:pass` → `<redacted>`). Мутация security-конфигурации без парной записи в журнале — дефект.
35. Живое наследование прав (ADR-029) не ослабляется удалением: при удалении сессии её **эффективные** правила (собственные + предковые, **без** `fallback` инстанса) материализуются в живых детей (`sessions/parent-policy.ts`, хук `onSessionDeleting`); каждому изменённому ребёнку — `session.updated` и запись журнала `update` (`after.reason:'parent_deleted'`). После материализации висячий `parentId` политику ребёнка уже не меняет.
36. Секреты — **только через vault** (ADR-151): запись живёт в vault (скоуп `instance`/`project`, `kind`-вид, материал `enc:v1:`/`hash:`), потребитель хранит **ссылку** (`auth.kind:'secret'`, `config.envSecrets`, `apiKeyRef`, `secretRef`, `obfuscationRefs`, `secretId` в записи), а значение наружу не отдаётся — ни API, ни логами, ни аудитом, ни историей сессии. Наружу отдаётся **адрес** секрета — `⟦SYNTH_SECRET:<target>⟧` (`target := [<projectId>/]<name>[:<key>]`, ADR-153): самодостаточный плейсхолдер, по которому видно, на какую запись он ссылается; проект в адресе — **id проекта** (имена не уникальны), `Session.obfuscationRefs` держит ссылку `{scope, projectId, secretId}` на запись, и вставка токена (`&имя` в композере, `synth_secret_list`/`get`) пишет её **всегда**. Значение подставляется **инлайн в точке потребления** (аргументы тулов, строка `execute_shell`, MCP-вызов), а неразрешённый в аргументах адрес даёт `SECRET_UNRESOLVED` — инструмент **не исполняется** (fail-closed), в тексте ошибки только имя/id и код причины. Право использования — `canUseSecret` (скоуп + роль), Authority — **сужающий** слой поверх (цель `secret` × действие `use`, `shadow` → `enforced`). Осознанные исключения (материализация файлом `0600`: нужны до старта vault/внешним процессам/корень доверия): `master.key`, `api-key`, `postgres-password`, TLS-материалы (`secrets/tls/*`), `oauth/<p>.client_secret`, executor-токен; для остальных файлов источник истины — vault. Legacy-поле читается с однократным `warn`, перенос — `synth doctor --fix` (SSH-ключи, вебхуки) и миграции `POST /providers/migrate-keys`, `POST /mcp/registry/migrate-env`. Новая точка работы с секретом без vault-ссылки — дефект, а не «быстрый путь». **Материал карты обфускации** (`obfuscationMap`, `messages[].metadata.secrets`) доступен **только владельцу сессии и `ADMIN`** — на всех трёх путях: `GET /:id/secrets?with_secrets=1`, `GET /:id/export` и портативный экспорт проекта (`canExportSecrets`). `AUDITOR` видит **маски** на `/secrets`, а на экспорте получает **очищенный** ответ (экспорт масок не умеет); правило одно для core и backend — `decideSessionSecretsAccess` (`session-secrets.ts`) и `createSessionExportGuard` (`session-export-guard.ts`), разъезжаться им нельзя (дефект: экспорт отдавал `AUDITOR` карту по протухшему обоснованию «как у `/secrets`»).
37. Архив сессии/проекта — **read-only** (ADR-154), и это свойство держат **две точки, а не хендлеры**: HTTP — prefix-guard сессии (`server/session-access-guard.ts`: `write` + `archivedAt` → `409 SESSION_ARCHIVED`) и guard фабрики проектов (`ProjectArchivedError` → `409 PROJECT_ARCHIVED`, прочие ошибки пробрасывать); whitelist — **по форме пути и методу** (окончание `/:id` для `PATCH`-переноса, чьё тело несёт только `projectId`/`project_id`, плюс `fork`/`archive`/`unarchive` и view-state-метки `POST` `view`/`dismiss-error` — durable-отметки чтения, не правка содержимого), а не по числу сегментов — та арифметика зависела от монтажного префикса. Порядок ответов guard'а `404` → `403` → `409`: иначе посторонний отличает «есть и в архиве» от «нет доступа». Движок — единый шов `loadWritableSessionProject` (`engine/tools/project-manage.ts`) для **пишущих** тул'ов (ToDo — `SessionArchivedError` в `engine/todo/service.ts`); **читающие** тул'ы (`plan_read`, `project_log_read`, `project_invariants_read`, `get_project`) на архивном проекте работают — архив read-only, а не «нечитаемо». Списки — `include_archived` (по умолчанию архивные скрыты); новая сессия в архивном проекте → `409` (сессия не получает write в замороженное дерево). **Каскад (2026-11-30):** архив проекта архивирует **все** его сессии (шов `sessions/project-archive.ts`, вызывается из `POST /projects/:id/archive` после записи проекта) с маркером `Session.archivedByProject` (PG `archived_by_project`, миграция 051); разархивация проекта поднимает **только** каскадные — заархивированные вручную остаются в архиве. Правило «в архивном проекте нет активных сессий» держат три запрета: `POST /sessions/:id/fork` и `POST /sessions/:id/unarchive` для сессии архивного проекта → `409 PROJECT_ARCHIVED`, перенос сессии **в** архивный проект (`PATCH /:id {projectId}`) → `409 PROJECT_ARCHIVED` (перенос **из** архивного в активный разрешён). **Служебные метки** — архивация/разархивация сессии и проекта, отметка «завершена» — **не двигают `updated_at`** (`mutateMeta` с `touchUpdatedAt:false`, у проекта `updatedAt` не переназначается): порядок в дереве отражает реальную активность, а не бухгалтерию. Событие об архивации — одно, `project.updated` с `kind:'archive'|'unarchive'` (без шторма per-session), в **канал проекта** `project:<id>` (ADR-162): перечислять сессии проекта (и тем более с `includeArchived: true`) не нужно — событие в канале проекта видят подписчики видимых проектов, в том числе после каскада (инвариант 27); то же правило — для любого публикатора проектного события. Per-user настройки («Избранное», режим сортировки) — провод `UserSettingsRepository` с wire-формой **snake_case** на границе фабрики, событие — в личный канал (инвариант 27).
38. История сессии — **протокол** (ADR-155): в **открытый** батч `assistant(tool_calls)` не пишет никто, каждому `tool_call_id` — ровно один `tool`-результат, между вызовом и результатами посторонних сообщений нет. Внешняя запись (уведомление фонового прогона/процесса, результат ребёнка, контекст, выход пайплайна, служебная запись о переносе) попадает в историю **только** через канал доставки: ход идёт → `steerInbox` (`enqueueSteerMessage`, граница шага, ADR-104); хода нет → `pendingMessages` (`enqueueUserMessage`). Прямая дозапись в историю (в т.ч. в чужую — родителя/корня) и «fallback ради того, чтобы не потерять» **запрещены** (`engine/background/notify-parent.ts` — эталон). Единственное исключение — служебная запись о **переносе сессии** (`session_moved`, `sessions/move-service.ts`): она модели видна и пишется напрямую, потому что перенос требует завершённого хода (`isTurnActive` → `409`), а очередь + автостарт дали бы фантомный ход на «сессия перенесена»; оставшийся от упавшего хода батч в этом случае закрывают `turn-repair`/`repairToolPairing`. Служебные durable-записи (`execution_stopped`, потерянный прогон, отказ по бюджету) пишутся только **после закрытия** открытых вызовов (шов `turn-repair`). Авто-возобновление саб-агента в историю родителя не пишет — итог возвращается вызывающему (результат тула/запись реестра), факт — в debug/лог. **Восстановление хода = доигрывание незакрытых вызовов**: `task` с известным ребёнком (durable `parent_call_id`) → ребёнок возобновляется, итог пишется `tool`-результатом с тем же `tool_call_id`; прочие вызовы → tombstone-результат; boot-восстановление идёт **деревом от корня**, «сиротские» дети автоматически не поднимаются (человек просит родителя — `task.resume_session_id`). Защитный слой `repairToolPairing` в `GatewayProvider` — страховка на отправке (лечит уже сохранённые истории), а не замена инварианту; гейт — `synth doctor` (непарные tool-пары).
39. Доставка медиа в LLM-запрос — **один шов** (ADR-115). История хранит вложение ссылкой (`part.data.blobPath`), маппинг в LLM-сообщения кладёт её в `LLMMessage.mediaRefs` (`engine/attachments/media-refs.ts`; только реплики `user`), байты (`attachments`: модальности/aux/сжатие/бюджет/блок `[ATTACHMENTS NOT DELIVERED]`) появляются **только** в `prepareRequestMessages` (`engine/attachments/prepare.ts`) непосредственно перед вызовом провайдера — в основном цикле, цикле саб-агента (`extra.prepareRequestMedia`), fallback-эскалации и шаге пайплайна. Любая пересборка контекста посреди хода (steering, recovery по overflow, mid-turn compression, дочерняя сессия) обязана идти через этот шов; новый вызов `.chat`/`.chatAsync` в движке без подготовки запроса валит census-тест (`engine/attachments/provider-call-census.test.ts`). Гидратация по индексу сообщений как способ доставки — запрещена (класс дефекта: инъекция в разрыв приходит после сборки контекста).

40. Раздача байтов вложений — **один шов** (`attachmentPresentationHeaders`/`isAttachmentInlineMime`, `server/routes/attachments.ts`; зеркало `GET /api/v2/fs/raw`): inline — только семейства `INLINE_PREVIEW_KINDS` (`image`/`video`/`audio`/`pdf`) с точным MIME, **SVG — никогда**; всё прочее (`text/*` в т.ч. `text/html`, `application/*` кроме pdf, неизвестное) — `application/octet-stream` + `Content-Disposition: attachment`; `X-Content-Type-Options: nosniff` — на **каждой** отдаче (оригинал, миниатюра, staging, включая `HEAD`/`206`/`304`). Тип при раздаче — свойство объекта, а не заявленный клиентом `Content-Type`: даже если клиент объявил `text/html` при загрузке и это сохранено в sidecar, в ответе его быть не может (stored XSS, аудит раунда 4). Новый контур, отдающий байты вложения/артефакта, идёт через шов, а не собирает `Content-Type`/`Content-Disposition` руками.

41. Заявленные в ADR метрики кода — **проверяемые** (поправка к ADR-095): цифры пишутся строками `<!-- code-metrics: <путь> = <строк> -->` в разделе «Статус в коде», сверка — `node scripts/adr-check.mjs`; расхождение с фактом = красный гейт (иначе статус «✅ Реализовано» врёт безнаказанно). Потолки размеров файлов — `scripts/size-budget.json` (`pnpm size`), **два уровня**: `threshold` 800 — предупреждение (файл длиннее обязан быть в бюджете, рост выше потолка запрещён, **снижение закрепляется правкой бюджета в том же PR**), `errorThreshold` 3000 — **ошибка** (файл длиннее обязан быть в секции `exceptions` с причиной ≥ 40 символов и потолком-ратчетом; нет записи — красный гейт). Исключение не отменяет ратчет (рост выше его потолка валит гейт), а устаревшее исключение (файл уже ≤ 3000) валит его же. Скоуп — **весь код** (включая `ui/`, i18n, тесты и скрипты), а не список объектов волны. Декомпозиция god-объектов — не кампания, а бюджет: сначала гейт, потом шов (ADR-095 §«Политика размера файлов»).

## Карта репозитория

Монорепозиторий `synth/` (pnpm workspaces), единый стек TypeScript. Подробности по пакету — в `packages/<pkg>/AGENTS.md` (есть у `core`, `backend`, `ui`, `shared`, `storage-postgres`, `executor`; короткий — у `sdk`; у тонкой `synth` — нет).

```text
synth/
├── packages/
│   ├── shared/    @itphx/synth-shared   # Типы, Zod-схемы, протоколы, конфигурация
│   ├── core/      @itphx/synth-core     # Ядро: сессии, очередь, LLM, MCP, FileStore, API v2 (Hono), CLI
│   ├── executor/  @itphx/synth-executor # Исполнитель агентских команд: сервер исполнителя + клиент удалённого порта (ADR-077)
│   ├── storage-postgres/ @itphx/synth-storage-postgres  # Опциональный БД-драйвер слоя хранения (ADR-097)
│   ├── backend/   @itphx/synth-backend  # Hono API Hub: OIDC, RBAC, LLM Proxy
│   ├── ui/        @itphx/synth-ui       # React 19 SPA + админка (Vite)
│   ├── sdk/       @itphx/synth-sdk      # Типизированный клиент публичного API (ADR-052)
│   ├── plugin-memory/ @itphx/synth-plugin-memory  # Приватный плагин памяти (ADR-107/122)
│   ├── provisioner/   @itphx/synth-provisioner    # Приватный provisioner пулов исполнения (ADR-135)
│   └── synth/     @itphx/synth          # Публикуемая CLI-обёртка (bin: synth)
├── pnpm-workspace.yaml   tsconfig.base.json   eslint.config.js   .prettierrc
docs/                  # Документация (см. «Документация»)
docs/arch_decisions/   # ADR/PROP (индекс — README.md каталога)
.synth/skills/         # Скиллы (synth-dev, synth-release, synth-hybrid, ...)
tmp/                   # Временные файлы. Использовать его, а не /tmp в корне ФС. Не коммитится
```

Все 8 пакетов публикуются в npm; ещё два пакета приватные — `@itphx/synth-plugin-memory` (плагин памяти, ADR-107/122) и `@itphx/synth-provisioner` (provisioner пулов исполнения, ADR-135), в npm не поставляются. `@itphx/synth` — тонкая CLI-обёртка над core/ui/shared: не бандлит core в `cli.js` (external) и не копирует ассеты — всё резолвится из npm-зависимостей (ADR-038). `@itphx/synth-sdk` — самостоятельный клиент публичного API (зависит только от shared). `@itphx/synth-storage-postgres` — опциональный драйвер слоя хранения (`peerDependencies: @itphx/synth-core`, `optionalDependencies: pg`), подключается core **динамическим `import()`** только при `storage.backend=postgres` — standalone/локальный home БД не тянут. `@itphx/synth-executor` — исполнитель агентских команд (ADR-077): `dependencies` — `@itphx/synth-shared`, `peerDependencies` — `@itphx/synth-core`; даёт сервер исполнителя и клиент удалённого порта (экспорт `./client`), подключается core **динамическим `import()`** по `execution.mode=remote` (fail-closed).

**Слой хранения (ADR-096).** Домен работает только через доменные порты (`packages/core/src/storage/ports/*`), backend взаимозаменяем: `storage/memory/*`, файловые реализации (default) и **PostgreSQL** (опциональный in-tree драйвер `@itphx/synth-storage-postgres`, ADR-097). Точка сборки — `storage/storage-context.ts` (`createFileStorage`/`createMemoryStorage` + асинхронные `createStorageContextAsync`/`buildStorageContext` для динамического `import()` драйвера); выбор — `storage.backend` (`file`|`memory`|`postgres`, **fail-closed** на неизвестном значении). Файловым **по конструкции** остаётся только `blobs`: байты вложений/артефактов/скиллов/логов — в `{dataDir}/blobs`, в БД только `blob_refs` (ADR-116). Параметры PG — `storage.postgres` + env `SYNTH_POSTGRES_*`, пароль только env/файл; недоступность БД — деградированный режим (ADR-098: `fallback-file` read-only / `halt`, без авто-возврата); контракт портов — `storage/contract/*` (живая БД — env `SYNTH_TEST_POSTGRES_DSN`). Детали — ADR-096/097/098/116, [packages/core/AGENTS.md](./packages/core/AGENTS.md).

**Наблюдаемость (ADR-094).** `packages/core/src/metrics/` — свой мини-реестр (counter/gauge/histogram, exposition 0.0.4, middleware с шаблоном route, process/collectors), роуты `/metrics` и `/health`/`/ready`. Каталог метрик, скрейп, алерты — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md), правила — инвариант 25.

### Слои зависимостей

```text
@itphx/synth-shared  ←  контракты + межупаковочная инфраструктура, без бизнес-логики
       ↑
@itphx/synth-core    ←  импортирует shared, содержит всю общую логику
       ↑
┌──────┴──────┐
@itphx/synth-backend │ @itphx/synth-ui     ←  импортируют core
       ↑
@itphx/synth-sdk   ←  клиент публичного API: shared (ADR-052)
@itphx/synth-storage-postgres  ←  опциональный БД-драйвер слоя хранения: peer-dep core (ADR-097)
@itphx/synth-executor  ←  исполнитель агентских команд: shared + peer-dep core (ADR-077)
@itphx/synth   ←  тонкая CLI-обёртка: core + ui + shared (npm-потребители)
```

**Переиспользуемые роуты.** Общая логика HTTP-роутов живёт в core-фабриках (`createSettingsRoutes`, `createDictionaryRoutes`, `createProviderRoutes`, `createModelRoutes`, `createSessionRoutes`, `createProjectRoutes`, `createFsRoutes`, `createMessageRoutes`, `createQueueRoutes`, `createAgentRoutes`, `createMcpRoutes`, `createPipelineProjectRoutes`); backend монтирует их и добавляет только RBAC/rate-limit/специфику через `opts` (guard'ы, `messages` для i18n, хуки). Дублировать хендлеры в backend нельзя.

## Команды

Из корня `synth/`:

```bash
./scripts/dev.sh                    # backend (:5000) + UI (:5002)
./scripts/dev.sh backend | ui | core | all
./scripts/standalone.sh             # standalone из собранных npm-пакетов (см. DEVELOPMENT.md)

pnpm install                # установка зависимостей
pnpm build                  # сборка всех пакетов
pnpm typecheck              # проверка типов
pnpm lint                   # ESLint
pnpm warnings               # гейт предупреждений линта: сумма сверяется с scripts/warnings-budget.json
pnpm layers                 # гейт слоёв зависимостей пакетов (scripts/layers-check.mjs): обратный импорт валит сборку
pnpm size                   # ратчет размера файлов (god-объекты): потолки — scripts/size-budget.json, рост выше потолка валит гейт (ADR-095)
pnpm images:pin             # гейт digest-пинов базовых образов (scripts/image-pin-check.mjs)
pnpm release:readme         # гейт «версия в README = версия пакета» (scripts/readme-version-check.mjs)
pnpm test                   # Vitest
pnpm bundle:budget          # бюджет размера чанков UI-сборки (scripts/bundle-budget.json)
pnpm clean                  # очистка dist/
```

**Обслуживание инстанса** (runbook — [docs/MAINTENANCE.md](./docs/MAINTENANCE.md)):

```bash
synth doctor                 # health инстанса (--json) — ADR-091
synth backup --out <dir>     # архив каталога данных (--with-secrets|--with-workspace|--live|--encrypt [--key-file]) — ADR-091
synth restore <archive>      # восстановление (--dry-run|--yes|--no-safety-copy|--key-file) — ADR-091
synth migrate                # миграции схемы данных (--dry-run|--yes) — ADR-092
synth update [--check] [--apply] [--channel auto|stable|beta] [--to <version>] [--registry <url>]  # проверка/обновление/откат по каналу (--dry-run|--yes|--json) — ADR-092/ADR-133
synth uninstall              # удаление инстанса (--purge|--purge-db|--dry-run|--yes; по умолчанию данные сохраняются) — ADR-092
synth storage migrate --to postgres|file  # перенос данных инстанса между backend'ами хранения, идемпотентно (--dry-run|--yes) — ADR-097
synth analytics rebuild [--from <date>] [--dry-run|--yes]  # идемпотентная пересборка суточных роллапов аналитики (ADR-102)
synth memory status|list|index|rebuild|drop|providers|stats|clear  # портал памяти: провайдеры, факты, индексы, очистка (--scope, --wait, --json) — ADR-107/ADR-160
synth mcp list|add|test|remove|reconnect  # реестр MCP локального инстанса; ключ читается внутри, не печатается — ADR-071/ADR-131
synth service install|status|start|stop|restart|enable|disable|logs|uninstall  # userspace-сервис systemd (--user): шаблонный unit, автозапуск, linger, логи — ADR-134
```

**Каналы обновлений (ADR-133).** Секция `updates` (`check`/`channel`/`intervalHours`/`stableRegistry`/`betaRegistry`; env `SYNTH_UPDATES_*`, приоритет **env > runtime(UI) > config > default**): канал `auto` выводится из версии (`-beta.` ⇒ beta), автопроверка **выключена по умолчанию**, явная (`synth update --check`, `?force=1`) всегда игнорирует кэш (успех 24 ч, ошибка 1 ч); self-update — только при user-level npm prefix, бета-реестр Gitea читается без токена. Детали — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) §«Обновления (ADR-133)», API — [docs/API_V2.md](./docs/API_V2.md) §5.24.

**Перенос проекта между инстансами** (ADR-091 §6, по умолчанию без секретов — карта обфускации Gateway вырезается, `--with-secrets` только ADMIN/LEAD; materialization с новыми id):

```bash
synth project export <projectId> [--out <file|dir>] [--with-workspace] [--with-secrets]  # портативный экспорт проекта (--with-secrets — только ADMIN/LEAD)
synth project import <archive> [--name <name>] [--merge-into <projectId>] \
  [--with-workspace] [--dry-run|--yes]                                        # импорт (без --dry-run и --yes — отказ)
```

Тот же перенос доступен по HTTP API (`GET /api/v2/projects/:id/export`, `POST /api/v2/projects/import`
— скачивание архива и импорт multipart; спека — [docs/API_V2.md](./docs/API_V2.md) §5.8.1).

Тот же контур доступен из UI (Настройки → «Обслуживание», только ADMIN) и по admin-API `/api/v2/maintenance/*` (managed — `ADMIN`, core — `requireAuth`); восстановление — **офлайн-операция** (применяется при следующем старте, `appliesOnNextStart`). Там же — **перезапуск инстанса** (`GET/POST /api/v2/maintenance/restart`): graceful shutdown с exit 75, режим `SYNTH_RESTART_MODE` (default `disabled`; `dev.sh` — `supervisor`, Helm — `process`), см. инвариант 24. Процедуры — [docs/MAINTENANCE.md](./docs/MAINTENANCE.md); спека — [docs/API_V2.md](./docs/API_V2.md) §5.31.

Сборка core копирует `prompts/` и `definitions/*.json` в `dist/` — это **fallback для Docker**; источник истины промптов — `packages/core/prompts` (публикуется в npm через `files`), дубликатов ассетов нет (ADR-038). Логи dev-запуска: `tmp/backend.log`, `tmp/ui.log`, `tmp/core.log`.

## Порты

| Сервис | Порт | Env var |
|--------|------|---------|
| synth-backend | 5000 | `SYNTH_PORT` |
| synth-ui | 5002 | `VITE_PORT` |
| synth-core | 4300 | `SYNTH_CORE_PORT` |

## Окружение

### Запуск

`./scripts/dev.sh [backend|ui|core|all]` из `synth/` — ставит `SYNTH_AUTH_DEBUG=true`, `SYNTH_DATA_DIR` (дефолт `<repo>/../data`), порты, `SYNTH_RESTART_MODE=supervisor`, `SYNTH_CONFIG=packages/backend/config.yaml` (если есть). Контейнерные сценарии (`docker-compose.yml`, профили `all-in-one`/`split`) — [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

### Данные

`$SYNTH_DATA_DIR` (env `SYNTH_DATA_DIR` или `storage.dataDir`, дефолт `/var/synth/data`); запись атомарная `.tmp.{uuid}` → `rename()`.

```text
$SYNTH_DATA_DIR/ → sessions/ projects/ providers/ models/ agents/ context/ blobs/(attachments/, artifacts/, skills/, processes/) auth/(sessions,states,profiles) secrets/(master.key, api-key, ssh-keys/, oauth/)
```

Локальный home — `--home`/`SYNTH_HOME` (ADR-079): разные home — независимые инстансы. Ротация мастер-ключа — `synth secrets rotate` ([docs/MAINTENANCE.md](./docs/MAINTENANCE.md)).

### Аутентификация

Все API (кроме `GET /health`) требуют аутентификации, иначе 401. Роли: `ADMIN`, `USER`, `LEAD`, `AUDITOR`.

| Режим | Где | Когда | Механизм |
|-------|-----|-------|----------|
| Debug | backend | `SYNTH_AUTH_DEBUG=true` | тестовые ключи (ниже) |
| API Key | backend | прод без OIDC | `SYNTH_API_KEY` → роли из `auth.apiKeyRoles`, по умолчанию `USER` |
| OIDC | backend | прод с Keycloak | JWT + cookie `user_session` |
| Local | core | `synth serve` | один ключ → ADMIN (в гибриде — роли с сервера) |
| Service-key | оба | машинный доступ (ADR-052) | `Bearer synth_svc_…` → `{id:'service:<keyId>', roles}` + `scopes`/`allowedProjects` |

Парольный вход (ROPC) ограничен по частоте (managed 5/мин, core 10/мин → `429 RATE_LIMITED`); cookie standalone `synth_session` — HMAC v3 с `iat`, managed `user_session` — сессии в памяти процесса. Детали — [docs/KEYCLOAK.md](./docs/KEYCLOAK.md) §6, [docs/API_V2.md](./docs/API_V2.md) §5.28.

### Тестовые пользователи (debug)

Базовый URL: `http://localhost:5000/api/v2`, заголовок `Authorization: Bearer <ключ>`.

| Пользователь | Ключ | Роли |
|-------------|------|------|
| admin | admin-key-123 | ADMIN |
| developer | user-key-456 | USER |
| lead | lead-key-789 | LEAD |
| auditor | auditor-key-012 | AUDITOR |

### Остальное — в docs/

- **Наблюдаемость** (`/metrics` off by default, `/ready` всегда) — [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).
- **Списки: пагинация и сводные DTO** (ADR-118 §4) — [docs/API_V2.md](./docs/API_V2.md) §5.
- **Капы чтения файлов и diff** (`storage.maxReadBytes`/`maxPreviewBytes`, лимиты FS/git) — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) §«Хранилище и рабочий каталог», [docs/API_V2.md](./docs/API_V2.md) §5.12/§5.15.
- **Память** (плагин, провайдеры, индексы) — [docs/MEMORY.md](./docs/MEMORY.md).
- **Runtime-настройки** (`GET/PUT/DELETE /api/v2/settings/*`, live/`restartRequired`) — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md).

## Процесс разработки

### Стадии

Переход — только после критерия и явной команды пользователя (или молчаливого согласия).

1. **Investigate** — прочитать затронутые файлы, найти паттерны, задать вопросы. Не править код, не запускать сервер. *Критерий:* сформулированы файлы под правку и почему.
2. **Plan** — атомарный todo-список, оценка влияния на другие части, подтверждение пользователя. *Критерий:* пользователь подтвердил план (или сказал «приступай»).
3. **Implement** — строго по плану, минимальными правками, в код-стиле проекта. *Критерий:* `pnpm build` из `synth/` без ошибок.
4. **Verify** — по порядку: `pnpm typecheck` → `pnpm lint` → `pnpm test`; затем `./scripts/dev.sh backend` + curl затронутых эндпоинтов; затем `./scripts/dev.sh` (backend+UI) и визуальная проверка UI в браузере. Не ставить новые инструменты, не писать сложные bash-скрипты, не гонять LLM без просьбы, не писать в JSON-хранилище вручную (провайдер/модель — через API, сообщение — `POST /sessions/:id/prompt`). *Критерий:* typecheck+lint+test зелёные, эндпоинты отвечают ожидаемым кодом/форматом.
5. **Document** — обновить затронутые `AGENTS.md` (корневой и пакетные), если изменилось окружение/процессы/поведение пакета; неочевидные решения зафиксировать в задаче; правки инструкций согласовать с пользователем (скилл `synth-agents-md`). *Критерий:* готово к следующей сессии.

### Роутинг задач по агентам

| Тип задачи | Агент | Пример промпта |
|---|---|---|
| **Bug fix** | `@fixer` | «Почини баг: при логине с неверным паролем падает 500 вместо 401» |
| **Тестирование / QA** | `@tester` | «Проверь что модуль auth не сломан после изменений», «Прогони smoke-сценарии через Playwright» |
| **Исследование / консультация** | `@researcher` | «Как устроена авторизация?», «Найди все места где используется Redis» |
| **Обслуживание инстанса** (реестры агентов/MCP/скиллов, настройки, бэкапы, диагностика) | `@keeper` | «Проверь health инстанса», «Почему MCP-сервер не виден в сессии?», «Сделай бэкап данных» |
| **Публикации о Synth** (релиз, новый AD, репост) | `@publisher` + скилл `media-hub` (оба **поставляются пакетом** `synth-media`, не встроены в ядро) | «Сделай пост о релизе vX.Y.Z по skill media-hub» |

Агенты уже настроены — не дублируй их инструкции, просто передавай задачу.

### Типичные ошибки

1. Кодить без исследования — приводит к переделкам.
2. Автоматизация ради автоматизации — скрипт на 100 строк вместо 3 строк curl и визуальной проверки.
3. Ставить зависимости для тестирования — всё настроено; чего не хватает — сказать пользователю.
4. Запускать сервер вне `dev.sh` — порты и env уже настроены, свой способ не изобретать.
5. Писать в JSON-хранилище вручную — только через API (исключения: баг самого хранилища, миграция схемы).
6. Смешивать стадии — нельзя одновременно исследовать, кодить и тестировать.

### Тех. долг

Известные архитектурные долги — не блокируют работу, закрываются отдельными задачами. Запись ведётся здесь; при закрытии пункт удаляется; детали задач и закрытые пункты — в архиве проекта (вне репозитория).

- **История сессии хранится как единый документ — O(длина истории) на чтение и на запись.**
  `SessionManager.getSession` отдаёт **все** сообщения сессии, а `mutateHistory` в PostgreSQL
  переписывает всю историю (`_writeSession` → `DELETE` + массовый `INSERT`). На сессиях в тысячи
  сообщений это секунды на «лёгкий» роут и 10–19 с на `POST /sessions/:id/abort` (замеры и корни —
  project plan, пункт «Перф длинных сессий: ДИАГНОЗ»); наследие монолитных JSON-файлов. Закрывается
  поэтапно: диффная запись истории и лёгкое чтение метаданных (P1/P2), мгновенный «Стоп» (P3),
  дроссель перечитывания истории в UI (P4) и ADR о перестройке хранения истории
  (сегменты/нормализация) — пункты плана «Perf P1…P4» и «Решение: перестройка хранения истории».

### Unit-тесты

Vitest:

```bash
cd synth && pnpm test
cd synth/packages/core && pnpm test -- --run src/engine/tools/task.test.ts
```

## Соглашения по коду

### Именование (TypeScript, strict)

| Элемент | Стиль | Пример |
|---------|-------|--------|
| Файлы | `kebab-case.ts` | `session-manager.ts` |
| Классы/Интерфейсы/Типы | `PascalCase` | `SessionManager`, `interface SessionStore` |
| Функции | `camelCase` | `getSession()` |
| Константы | `UPPER_SNAKE_CASE` | `MAX_RETRIES = 3` |
| Приватные методы | `_camelCase` | `_internalMethod()` |
| API маршруты | `kebab-case` | `/api/v2/sessions` |

### Порядок импортов

```typescript
// 1. Node.js builtins
import { readFile } from 'node:fs/promises';

// 2. Внешние библиотеки
import { Hono } from 'hono';

// 3. @itphx/synth-shared
import { type Session } from '@itphx/synth-shared';

// 4. Локальные модули
import { SessionStorage } from '../storage/sessions.js';
```

### Коммиты

```bash
git commit -m "feat: добавлен эндпоинт для списка провайдеров"
git commit -m "fix: исправлена обработка пустых сессий"
git commit -m "refactor: упрощён ChatOrchestrator"
git commit -m "docs: обновлён AGENTS.md"
git commit -m "test: добавлены тесты для SessionStore"
```

## Рабочий каталог и инструменты

Рабочий каталог file/shell/git-тулов: `env SYNTH_DEFAULT_WORKSPACE` > `config storage.defaultWorkspace` > `{DATA}/workspaces/default`; runtime — `PUT /api/v2/settings/workspace`. Резолвинг: `session.worktree.directory` (ADR-114) → `project.workspace` → default.

- **Периметр.** Файловые/поисковые/shell/git-тулы работают внутри рабочего каталога сессии **или** корня проекта (`project.workspace`); относительный путь — норма, абсолютный вне периметра → `permission ask` (`external_directory`). Технически — `ToolContext.allowedRoots` + `toolRoots`/`isSymlinkEscapeInRoots` (`engine/tools/path-utils.ts`). Служебные каталоги инстанса (`$SYNTH_DATA_DIR`) — не файлы проекта.
- **Гейт workspace** (ADR-075): без `project.workspace` file/shell/git-тулы отклоняются permission-слоем с причиной `workspace`; после `project_create`/`project_attach`/`project_workspace_set` готовность перечитывается в том же ходе.
- **Проектные тулы** (`project_*`, `project_log_*`, `project_invariants_*`, `plan_*`, `todo_*`, `get_project_info`, `list_repos`) привязаны к проекту сессии — id/path другого проекта подставить нельзя.
- **Git/SSH** (ADR-076): `repo_path` — относительный внутри workspace; SSH-ключи per-agent зашифрованы (`secrets/ssh-keys/`).
- **Вложения в workspace** (ADR-115): `attachments/` — материализованные отброшенные вложения и `save_attachment`; оригиналы — в `{dataDir}/blobs` (ADR-116).

Каталог тулов (группы, capability, plan-режим, `deny`), встроенные скиллы, MCP-слои — [docs/TOOLS.md](./docs/TOOLS.md). Роли агентов и миграция прежнего набора, онбординг-интервью — [docs/AGENT-ROLES.md](./docs/AGENT-ROLES.md).

## Вложения и мультимодальность (ADR-115)

Модель контента расширена аддитивно: медиа-часть несёт ссылку (`MediaPartData`: `blobPath`/`sha256`/`mime`/`size`/`name?`), `content` — плейсхолдер, в LLM-сообщении вложение — ссылка `LLMMessage.mediaRefs`, а `LLMMessage.attachments` (байты) заполняет единственный шов подготовки запроса (инвариант 39). Оригиналы — в `{dataDir}/blobs/attachments/<sha2>/<sha256>` (content-addressed, `blob_refs`, ADR-116), в сообщении только ссылка. Загрузка — multipart, raw-body и chunked (TTL 1 ч); гидратация native → aux-текст → отброс; сжатие и `stripMetadata` — только на границе отправки; вложения тулов (`ToolResult.attachments`) попадают в **текущий** ход. Байты доставляются ровно перед вызовом провайдера (`prepareRequestMessages`, `packages/core/src/engine/attachments/prepare.ts`), поэтому steering-инъекция, recovery после overflow, mid-turn compression и дочерняя сессия саб-агента получают медиа автоматически. Детали (протокол загрузки, миниатюры, derive, staging, GC, метрики) — [ADR-115](./docs/arch_decisions/adr-115-multimodal-input.md), [ADR-116](./docs/arch_decisions/adr-116-instance-state-and-blob-ports.md), HTTP — [docs/API_V2.md](./docs/API_V2.md) §5.6.1.

## Внешние события и хуки

Хуки — `HookBus` (`engine/hooks/`, ADR-030): `on/off/emit/emitAsync`, priority, sync (pre, blockable/patch) и async (post, fire-and-forget, timeout 5s); эмиты `pre_tool_use`/`post_tool_use`/`plan_approved`/`permission_denied`/`agent_spawned|completed|failed`/`session_start|end`.

События — `EventRouter` (`engine/events/`, ADR-089): `allowedSources` → dedup → `EventBinding` → `RouteRuleProvider` → фоллбек (`autoBind`/`defaultMode`); `EventIngress` — ingest, `EventDelivery` — `run`/`defer`, `DecisionRuleProvider` — decision-шаг; хранилища `{dataDir}/events/*`. Создание сессии — только через funnel (инвариант 15). Владелец — человек (`principalId`), в standalone нормализуется к `local`; права — роли профиля, `identity.roles` только **сужают** (fail-closed); ключи binding-key ≠ service-key (at-rest sha256). Расписания — ADR-051, webhooks — ADR-052 §5.29, конфиг `events`/`webhooks`/`decision`/`scheduler` — [docs/CONFIGURATION.md](./docs/CONFIGURATION.md), эндпоинты и коды — [docs/API_V2.md](./docs/API_V2.md).

## UI-конвенции

Правила компонентов, чата, панелей, настроек и мобильного адаптива — [packages/ui/AGENTS.md](./packages/ui/AGENTS.md); панель настроек — ADR-072; PWA — [ADR-044](./docs/arch_decisions/adr-044-mobile-adaptive-ui-pwa.md).

- Мутация, видимая другому клиенту, публикует событие, а UI обязан его обработать (инвариант 27); `fs.changed` обновляет дерево/редакторы/Git с debounce.
- Вопрос — док над композером; фоновые прогоны — вкладка «Процессы»; worktrees — «Проект» + селектор каталога; вложения из тулов — служебный `Notice`; админ-разделы «Метрики»/«Аддоны» (API — `observabilityApi`, `packsApi`, `pipelinesApi`).
- Иконки и цвета — реестры `PROJECT_ICON_KEYS`/`PROJECT_COLOR_KEYS` (`shared/types`): валидация на записи (400), нормализация при чтении; UI — `EntityIconPicker`; детали — [packages/shared/AGENTS.md](./packages/shared/AGENTS.md).
- Мобильный адаптив — три зоны (≤768 / 769–1199 / ≥1200 px), классы на `<html>`, оверлей-дроверы, touch-first, `ConfirmDialog`, `useBackClose`; PWA — ручной app-shell, авто-обновление.

## Среды и деплой

- **dev** — `./scripts/dev.sh`; **test** — Fleet (`synth-deploy`); **preprod** — Helm-чарт из Gitea; **prod** — у клиентов (self-host).
- Правило: изменения — dev, проверка — test, релиз — push master → сборка пакетов → preprod.
- **Деплой, K3s, чарт, сетевые политики, CI, бета-канал — скилл `synth-k3s-deploy`** и `synth-deploy/AGENTS.md`; публикация — [docs/PUBLISHING.md](./docs/PUBLISHING.md).

## Индекс решений и предложений (ADR / PROP)

Сводка собирается скриптом: `pnpm adr:write` (`node scripts/adr-check.mjs --write`), проверка — `pnpm adr:check`. Полные таблицы и темы — [docs/arch_decisions/README.md](./docs/arch_decisions/README.md); правила и статусы — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md); сроки — [docs/roadmap.md](./docs/roadmap.md).

<!-- ad-index:start -->
Всего документов: 142 (Решения: 81, Частично: 29, Предложения: 19, Vision: 7, Icebox: 2, Legacy: 4).
Удалено: 35 (принятые и поглощённые предложения).
Полные таблицы и темы — [docs/arch_decisions/README.md](./docs/arch_decisions/README.md); правила и статусы — [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md).
<!-- ad-index:end -->

Правило: `docs/arch_decisions/` — единственный дом ADR/PROP; номера стабильны и не переиспользуются. ADR-файлы не переносятся и не удаляются; PROP удаляется после принятия/поглощения (связь — `Источник` в ADR и таблица в README).

## Куда смотреть (триггеры)

Полная таблица «трогаешь → читай» — [docs/TRIGGERS.md](./docs/TRIGGERS.md). Самые частые:

- storage / порты / деградация → ADR-096, ADR-098, ADR-144
- события / WS / SSE / хуки → ADR-008, ADR-009, ADR-024, ADR-030
- permissions / plan-act / Authority → ADR-025, ADR-028, ADR-029, ADR-106
- промпт / инструкции / MCP в промпте → ADR-069, ADR-070, ADR-071
- инструменты / executor / тулчейн → ADR-135, ADR-136, ADR-137, [docs/EXECUTION.md](./docs/EXECUTION.md)
- релиз / публикация / аудит → [docs/PUBLISHING.md](./docs/PUBLISHING.md), [docs/security/](./docs/security/)

## Документация

Разделение аудиторий: **пользовательская документация** — портал [docs.synth.itphx.ru](https://docs.synth.itphx.ru/) (только на русском), в репозитории не дублируется; **для разработчиков** — `docs/` и `AGENTS.md`. Полный список — каталог `docs/` и [README.md](./README.md).

- [docs/API_V2.md](./docs/API_V2.md) — API v2: эндпоинты, RBAC, коды, пагинация, транспорт; [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) — конфигурация и runtime-настройки.
- [docs/TRIGGERS.md](./docs/TRIGGERS.md) — таблица «трогаешь → читай» (подсистема → ADR/док/скилл); [docs/AGENT-ROLES.md](./docs/AGENT-ROLES.md) — роли агентов, миграция прежнего набора, онбординг-интервью.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/ARCH_DECISIONS.md](./docs/ARCH_DECISIONS.md), [docs/roadmap.md](./docs/roadmap.md), [docs/arch_decisions/README.md](./docs/arch_decisions/README.md) — архитектура, правила ADR/PROP, индекс и сроки.
- [docs/MESSAGE_FLOW.md](./docs/MESSAGE_FLOW.md), [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md), [docs/MEMORY.md](./docs/MEMORY.md), [docs/PIPELINES.md](./docs/PIPELINES.md), [docs/WORKTREES.md](./docs/WORKTREES.md), [docs/SECRETS.md](./docs/SECRETS.md) — подсистемы.
- [docs/PUBLISHING.md](./docs/PUBLISHING.md), [docs/UPGRADE.md](./docs/UPGRADE.md), [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md), [docs/MAINTENANCE.md](./docs/MAINTENANCE.md), [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md) — сборка/релиз, переходы между версиями, dev-окружение, эксплуатация.
- Скиллы и процедуры — `.synth/skills/`; пакетные правила — `packages/<pkg>/AGENTS.md`; [docs/TOOLS.md](./docs/TOOLS.md) — каталог инструментов.
