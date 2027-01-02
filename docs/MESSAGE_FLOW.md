# Цикл обработки сообщений (поток сообщений v2)

> **Статус:** ✅ Актуально — соответствует [ADR-118](./arch_decisions/adr-118-message-stream-v2.md)
> (этапы 1–4 реализованы) и контракту [API_V2.md](./API_V2.md) §3.3/§5.5/§5.7.
> **Дата:** 2026-10-31
> **Кому:** разработчики ядра (`packages/core`), UI (`packages/ui`), авторы внешних интеграций
> (SDK, шлюзы, webhook-потребители, сторонние UI).
> **Правило:** поведение цикла (события, шаги, статусы, индикаторы, очередь) меняется только вместе
> с этим документом и тестами (инвариант 26 корневого [AGENTS.md](../AGENTS.md)).

## 1. Назначение и область

Документ описывает **один полный цикл обработки сообщения** в Synth — от нажатия «Отправить» до
терминального статуса хода и до того, что видит пользователь в ленте:

```text
приём (HTTP 202) → очередь → ход (turn) → шаги (step) → вызов LLM → инструменты
                 → события шины → состояние UI → индикаторы и лента
```

Что здесь есть:

- контракт приёма сообщения и режимы (`queue`/`steer`/`interrupt`);
- модель данных: `Session` → `Message` → `Part`, `activity`, элементы очереди;
- backend-декомпозиция по файлам, state machine хода/шага, инварианты;
- UI-декомпозиция: диспетчер событий, сторы, группировка сегментов, индикаторы, восстановление
  после reload;
- справочник событий, сценарии, чек-лист расширения и карта файлов.

Что здесь **нет** (сознательно, чтобы не дублировать):

- полный перечень HTTP-эндпоинтов и коды ошибок — [API_V2.md](./API_V2.md) §5.5/§5.6/§5.7;
- мотивация решения и альтернативы — [ADR-118](./arch_decisions/adr-118-message-stream-v2.md);
- транспорт (WS/SSE, `TransportClient`, `EventHub`) — [ADR-008](./arch_decisions/adr-008-websocket-events.md),
  [ADR-024](./arch_decisions/adr-024-eventhub-transport.md), [API_V2.md](./API_V2.md) §3;
- вложения: доставка медиа в запрос — один шов (`prepareRequestMessages`), см.
  [ADR-115](./arch_decisions/adr-115-multimodal-input.md) §аддендум 2026-12-02;
- фоновые прогоны — [ADR-111](./arch_decisions/adr-111-background-subagent-sessions.md),
  [ADR-113](./arch_decisions/adr-113-background-processes.md).

Ключевой контракт в коде — `packages/shared/src/types/message-stream.ts` (browser-safe: типы, payload'ы
событий, `PromptAcceptedResponse`, `MessageStatus`, `TurnStatus`, `InstanceCapabilities`).

## 2. Термины

| Термин | Что это | Где живёт |
|---|---|---|
| **Сообщение** (`Message`) | Запись истории сессии с частями и метаданными | `Session.messages[]`, `pendingMessages[]`, `steerInbox[]` |
| **Ход** (`Turn`, `turnId`) | От реплики пользователя до терминального статуса; объединяет шаги | `Message.turnId`, `current_stream.turn_id`, `turn.*` |
| **Шаг** (`stepIndex`) | **Один вызов LLM = одно assistant-сообщение**, 0-based внутри хода | `Message.stepIndex`, `step.*` |
| **Часть** (`part`) | Фрагмент сообщения: `text`/`reasoning`/`tool_use`/`tool_result`/медиа | `Message.parts[]`, `part.delta`/`part.updated` |
| **Стрим** (`streamId`) | Идентификатор попытки исполнения сообщения очереди (`stream-…`); **не** id хода | `current_stream.stream_id`, `metadata.stream_id`, payload'ы `stream.*` |
| **Очередь** (`pendingMessages`) | Сообщения, ждущие следующего хода (лимит 5) | `Session.pendingMessages` |
| **Вмешательство** (`steerInbox`) | Сообщения «в разрыв» активного хода (лимит 5 на ход); применяются на границе шага | `Session.steerInbox`, `metadata.steer` |
| **Попытка / повтор** | Номер вызова LLM для сообщения; recoverable-ошибка → backoff и повтор | `Session.retry`, `stream.retry` |
| **Активность** (`activity`) | Серверный статус сессии: `idle` / `busy` / `retry` | DTO сессии (`serializeSession`) |
| **`ord`** | Монотонный порядок **записи в историю**; выдаётся при материализации, не перенумеровывается | `Message.ord` |
| **`seq`** | **Позиционный** порядок в массиве истории (нормализуется при записи, `UNIQUE (session_id, seq)` в PG) | `Message.seq` |
| **`eventSeq`** | Монотонный номер события **в пределах процесса инстанса** (сквозной по сессиям; после рестарта начинается заново — клиент сбрасывает курсор по `startedAt` из `/health`) — основа догона | `BusEvent.eventSeq` |
| **Финал** | Смена `Message.status` на терминальный, а **не** замена объекта | `step.finished` |

Два разных «статуса» — не путать:

- `Message.status` (`MessageStatus`) — **контракт хода**: `streaming` | `completed` | `cancelled` |
  `error`. Отдаётся в DTO верхнеуровневым полем `status`; определяет «живость» сегмента.
- `metadata.status` (`AssistantMessageStatus`, ADR-070) — **отображаемый** статус ответа:
  `completed` | `cancelled` | `stopped` | `error` | `limit` | `interrupted`. Живёт внутри `metadata`;
  по нему UI рисует префикс («Остановлено», «Лимит шагов» и т. п.).

## 3. Общая диаграмма

```mermaid
sequenceDiagram
  autonumber
  actor U as Пользователь
  participant C as Композер
  participant API as API v2
  participant Q as Очередь
  participant O as Оркестратор
  participant P as Провайдер LLM
  participant T as Инструменты
  participant B as Шина сессии
  participant L as Лента

  U->>C: текст, Enter
  C->>API: POST /sessions/:id/prompt
  API-->>C: 202 messageId, mode, position
  API->>B: message.accepted адресно
  API->>B: queue.state счётчики и items
  B-->>L: реплика оптимистично или строка очереди
  Note over L: ход идёт и контента ещё нет — плашка «обработка» у реплики

  API->>Q: enqueue pendingMessages
  Q->>B: message.delivered messageId, ord, role
  Q->>B: stream.start stream_id, agent_role, provider, model
  Q->>O: processMessage session, message, signal
  O->>B: turn.started turnId, messageId реплики
  O->>B: step.started turnId, stepIndex 0, messageId шага
  B-->>L: пустой сегмент шага, точки у реплики

  O->>P: chatAsync stepMessages, tools
  loop поток чанков
    P-->>O: delta текста или reasoning
    O->>B: part.delta либо part.updated
    B-->>L: текст появляется, индикатор переезжает в сегмент
  end
  O->>B: step.finished status, usage шага, model, cost
  B-->>L: статус шага сразу, статистика шага

  alt шаг с вызовами инструментов
    O->>B: step.tools.started callIds
    B-->>L: строка «Выполняется инструмент…»
    O->>T: исполнение вызова
    O->>B: tool_call.started / tool_call.result
    B-->>L: карточка вызова и результат
    O->>B: step.tools.finished callIds
    B-->>L: строка возвращается к «Выполняется…»
    O->>B: step.started stepIndex 1
    B-->>L: следующий сегмент в том же блоке хода
  end
  Note over O,P: на границе шага — проверка сжатия контекста (ADR-128):<br/>после результатов инструментов, до steer-инъекций;<br/>сжатие не считается шагом

  alt recoverable ошибка провайдера
    Q->>B: stream.retry attempt, max_retries, retry_in, retry_at, error
    B-->>L: жёлтый баннер над композером «Повтор N/M через X с» — ОДНА строка (счётчик + кнопки),<br/>причина в «Деталях»; в ленте плашки нет
    Note over B,L: остаток считается от дедлайна retry_at (перемонтирование продолжает отсчёт);<br/>дедлайн прошёл — «Повтор выполняется…» без числа
    Q->>Q: backoff и новая попытка
  else терминальная ошибка
    Q->>B: stream.error can_retry false
    B-->>L: тост и плашка ошибки, ход закрыт
  end

  O->>B: step.finished финального шага
  O->>B: turn.finished turnId, completed
  B-->>L: индикаторы гаснут, остаётся финальный текст
  Q->>B: queue.state после извлечения сообщения
  B-->>L: очередь уменьшилась
```

Что видит пользователь в каждый момент:

| Момент | В ленте | Индикатор |
|---|---|---|
| `202` | оптимистичная реплика (ход не идёт) либо строка очереди | нет |
| `turn.started`/`stream.start` | реплика уже есть; пустого пузыря ещё нет | плашка «обработка» у реплики |
| `step.started` | создан пустой сегмент шага; если пузырь ответа хода уже в ленте — рисуется шапка последнего блока с точками (без тела), иначе сегмент не рисуется | пузырь в ленте — точки в шапке последнего блока активного хода (`processing-indicator`); пузыря ещё нет — плашка у реплики |
| первая `part.delta`/`part.updated` | текст/рассуждения появляются | точки в шапке последнего блока активного хода (`processing-indicator`) |
| `step.finished` | текст шага зафиксирован, статистика шага | между шагами — строка «Выполняется…» |
| `step.tools.started` | карточки вызовов | строка «Выполняется инструмент…» |
| `step.tools.finished` | карточки с результатами | строка «Выполняется…» или следующий шаг |
| `turn.finished` | финальный текст хода | ничего |

**Реплика человека — сразу в окончательном виде (ADR-118 §3).** Ответ `202` несёт аддитивное поле
`message` — снимок принятого сообщения: `content` уже с раскрытыми `#`-сниппетами (ADR-126 §4),
`parts` — с медиа-частями вложений (серверные id, ADR-115), `metadata` — `snippetExpansions`/
`secretRefs`/… Поэтому лента рисует реплику по снимку, а не по набранному тексту: раскрытие
сниппетов, разметка и миниатюры вложений видны сразу, а не после перечитывания истории в конце
хода (`turn.finished` — единственная точка сверки с историей, ADR-148). Снимка нет (старое ядро,
режимы `steer`/`interrupt`) — прежний путь: текст как набран, окончательный вид приходит с
`message.delivered`/снимком истории. Плейсхолдер вложения (`[image: name]`) из текста **не**
убирается, но подсвечивается только когда вложение реально прикреплено и его байты отдаются
(`MarkdownContent`: `mediaPlaceholders`).

## 3.1. State-сообщения и мягкий гейт

**State-сообщение — снимок, а не хроника.** Режим/план/todo живут durable-сообщениями истории
(`role: system`, `metadata: {type, state: true}`) и переотправляются каждый ход. Изменение
содержимого **обновляет существующее** сообщение точечной мутацией (`mutateMessage`, контент +
`parts`), а не дописывает новое: иначе контекст растёт копиями (факт: одно `plan_updated` —
121 051 символ). Обновление невозможно (чужой `origin`/`remote:`-id, сбой записи) — прежнее
поведение: новое сообщение + предыдущее `disabled: true`. Объём ограничен: описания пунктов
≤ 200 символов, всё сообщение ≤ 32 000 символов, усечённое несёт хвост «полный план —
`plan_read`» / «полный список — `todo_list`».

**Мягкий гейт «утверждает действие без tool-вызовов».** Если в пачке инструментов был результат
с `isError`, следующий запрос получает одноразовую engine-ремарку (`turn.tool_error_remark`; не
более одной на ход, в историю не пишется).

## 4. Модель данных

### 4.1 `Session` (фрагмент, относящийся к циклу)

| Поле | Тип | Смысл |
|---|---|---|
| `currentStream` | `{streamId, turnId?, message, agentRole?, startedAt, cancelled}` | Живой стрим; `turnId` персистится (файловое хранилище — `current_stream.turn_id`, PostgreSQL — тот же JSONB) |
| `retry` | `{streamId, attempt, maxRetries, retryAt, error?}` | Персистентное состояние автоповтора (PG — jsonb-колонка `sessions.retry`, миграция `030`) |
| `status` | `{blocked?, blockedAt?, cancelRequested?, cancelRequestedAt?}` | `blocked` — сессия занята ходом/ждёт подтверждения; `cancelRequested` — персистентный флаг «Стоп» |
| `pendingMessages` | `Message[]` | Очередь; лимит `MAX_PENDING = 5` |
| `steerInbox` | `Message[]?` | Очередь вмешательств; лимит `MAX_STEER_INJECTIONS_PER_TURN = 5`; необязательное поле |

### 4.2 `Message`

| Поле | Тип | Примечание |
|---|---|---|
| `id` | `string` | Выделяется **при приёме**, стабилен; адресация мутаций — только по `id` |
| `seq` | `number` | Позиция в массиве истории (позиционная, перенумеровывается при вставке/удалении) |
| `ord` | `number?` | Монотонный порядок записи; `null` у сообщений до миграции |
| `role` | `user`/`assistant`/`system`/`tool` | — |
| `turnId` | `string?` | Ход; у реплики пользователя ставится оркестратором до `turn.started` |
| `stepIndex` | `number?` | Шаг внутри хода; у `user`-реплик не задан |
| `status` | `MessageStatus?` | `streaming` у черновика шага, терминальный — на `step.finished` |
| `parts` | `Part[]` | Источник рендера ленты |
| `content` | `string` | Строковая производная (БД/экспорт/поиск); медиа — плейсхолдеры |
| `reasoning` | `string?` | Текст рассуждений (подписи — на частях, ADR-117) |
| `toolCalls` | `Record<string, unknown>[]?` | Вызовы (у шага также `metadata.tool_results`) |
| `usage` | `TokenUsage?` | Расход **своего** вызова провайдера (шага); сумма по сообщениям хода = расход хода. Инвариант: **сумма usage сообщений + aux-вызовы = счётчики сессии** (aux — title/QA/fork-summary/derive/micro: `requests=1`, без `messages`) |
| `metadata` | `Record<string, unknown>?` | См. ниже |

Поля `metadata`, которые читает цикл:

| Ключ | Где | Смысл |
|---|---|---|
| `stream_id` | реплика, сообщение шага, `StreamInfo` | Связь сообщения с попыткой исполнения и элементом очереди |
| `tool_results` | **только** сообщение шага | Результаты вызовов этого шага (в DTO — `tool_calls`); в финале хода **не пишется** |
| `tool_chain` | сообщение шага | Признак «служебное сообщение»: tool-результат (`role: 'tool'`) и шаг без видимого содержимого/вызовов. Assistant-шаг с непустым `tool_results` видим **всегда** — на нём карточки вызовов (legacy-маркер снимает миграция `migrations.message-stream-v2-visible-steps`); у **новых** прогонов правило то же и у дочерней сессии саб-агента (шаг ребёнка несёт свои `metadata.tool_results`) |
| `subagents` | сообщение шага/финала | Агрегированная статистика саб-агентов (`task`) |
| `cost_usd` / `cost_currency` / `cost_breakdown` | сообщение | Стоимость своего usage (провайдерская `TokenUsage.cost` приоритетнее каталога) |
| `duration_ms` | сообщение | Длительность **хода/прогона** (на финальном/отменённом сообщении; аналитика) |
| `step_duration_ms` | сообщение | Длительность **своего вызова** LLM (TPS/«Последний ответ»; ADR-102) |
| `status` | сообщение | Отображаемый статус (ADR-070), см. §2 |
| `step_limit_reached` | финал хода | Ход остановлен лимитом шагов |
| `usage_estimated` | сообщение | Расход оценён, а не получен от провайдера |
| `last_error` | user-реплика | Текст последней терминальной ошибки |
| `intermediate_text_blocks` | **legacy** | Тексты промежуточных итераций; для сообщений хода не пишется (миграция v3 вычищает) |
| `steer` / `interrupt` | user-реплика | Маркеры вмешательства/прерывания (ADR-104) |
| `type: background_run_result` | user-реплика | Уведомление о завершении фонового прогона (рисуется системным блоком) |
| `type: timer_fired` | user-реплика | Срабатывание таймера/будильника (ADR-141): конверт `<timer …>` + `timer_id`/`timer_kind`/`repeat`/`comment`; системный блок |
| `type: session_moved` | user-реплика | Сессия перенесена между проектами (ADR-142): `effects[]`, `from/to_project_id`, `moved_sessions`; системный блок, ход не запускает |

### 4.3 `Part`

| Поле | Тип | Примечание |
|---|---|---|
| `id` | `string` | Детерминированный: текст — `msg:text:<ordinal>`, reasoning — `msg:reasoning:<ordinal>`, вызов — `callId` провайдера, медиа — свой id |
| `type` | `text`/`reasoning`/`tool_use`/`tool_result`/`image`/`audio`/`video`/`file`/`session_reference` | — |
| `data` | `unknown` | Текст/сырой вызов провайдера/ссылка на blob (ADR-115) |
| `metadata` | `{signature?, redacted?}?` | Anthropic thinking (ADR-117), наружу не отдаётся |

Детерминированные `partId` — обязательное условие: персист выдаёт **те же** id, что стрим
(`withDeterministicPartIds` в `turn-events.ts`), иначе клиент получит две текстовые части одного
ответа и задвоит текст.

### 4.4 `activity` (DTO сессии)

| Значение | Поля | Когда |
|---|---|---|
| `{type:'idle'}` | — | Хода нет и сессия не заблокирована |
| `{type:'busy', turnId, streamId}` | `null`, если хода нет (например, `status.blocked` при ожидании подтверждения) | Есть `current_stream` **или** `status.blocked` |
| `{type:'retry', attempt, maxRetries, retryAt, error?, streamId}` | `attempt` — номер уже совершённых неудачных попыток, `retryAt` — ISO | Процессор ждёт backoff |

Приоритет: **retry > busy > idle**. Поле аддитивное; `retry` персистентен, поэтому после
reload/restart клиент видит «повтор», а не пустоту.

### 4.5 `queue.state.items`

```ts
{ id: string; streamId?: string; status: 'queued' | 'starting' }
```

- `id` — идентификатор **элемента очереди** (`Message.id`, тот же смысл, что у
  `pending_messages[].id` и `queue.returned.ids`): по нему клиент находит строку панели очереди;
- `streamId` (аддитивно) — идентификатор потока сообщения (`metadata.stream_id`); у
  обрабатываемого сообщения совпадает с `current_stream.stream_id`. Два идентификатора разведены
  намеренно: совпадают они только у реплики, принятой по HTTP (`streamId: messageId`), а у
  служебных сообщений (отчёт фонового саб-агента) `stream_id` выдаёт `enqueueUserMessage` —
  и он другой. Пока в `id` лежал `stream_id`, клиент (строки панели — по `pending_messages[].id`)
  не находил строку: выполняемое сообщение висело «В очереди» весь ход;
- `starting` — элемент взят в работу; `queueCounts` также добавляет **синтетический**
  `starting`-элемент, если живой стрим есть, а сообщения в очереди уже нет (например, после
  перезагрузки) — у такого элемента `id` и `streamId` равны `stream_id`, и строки панели для
  него нет: клиент обязан не принимать его за строку (панель адресуется только
  `pending_messages[].id`) — иначе чужие строки перекрашивались бы или снимались;
- **ни текста, ни автора** — очередь не утекает содержимое (замена удалённого `message.queued`).
  Текст сообщения очереди едет только в **адресном** `message.enqueued` (получатель — отправитель),
  в общий канал сессии не уходит; в ленте сообщение очереди (`delivery: 'queue'`) не показывается.

**Что делает клиент.** Статусы применяются **по `id`** (`chatStore.setQueueItems`): строка,
которой в `items` нет, статус **не понижает** (`starting` не становится `queued` — в момент claim
сообщение уходит из `pendingMessages`, а синтетический элемент приходит с `id` = `streamId`;
понижение мигало бы «В очереди» на кадр). Снятие строки, взятой в работу, делает **событие** `stream.start` по адресу: сначала
`messageId` (аддитивное поле payload — `Message.id` элемента), затем `stream_id`; строка панели
хранит свой `streamId` (из DTO `pending_messages[].metadata.stream_id`, уточняется
`queue.state.items[].streamId`). Сверка состава — **уточнение состава**, а не способ снятия.
Состав и тексты строк уточняет сверка состава
(`reconcileQueueFromApi` → `GET /sessions/:id` → `pending_messages[]`, статусы —
`queue_status`), но снятие in-flight строки от неё не зависит: его делает событие.

**Состав панели перечитывается** не только при изменении счётчиков (`queueCountsChanged`):
переход `queued → starting` счётчиков **не меняет** (`pendingCount` считает и in-flight элемент),
поэтому сверка запускается ещё и при расхождении **набора id** между `items` и локальными
строками (+ `startingBySession`). Поля нет / набор пуст — расхождения не определить, состав
уточняет DTO.

**Антишторм сверки.** Устойчивое расхождение возможно (синтетический элемент: `id` = `streamId`,
строки панели у него нет), поэтому каждый `GET /sessions/:id` на каждом кадре был бы штормом.
Защита — подпись набора id (`queueItemsSignature`) и **две** карты: `reconciledQueueItems`
(подпись, по которой состав уже **успешно** перечитан) и `pendingQueueReconcile` (подпись, сверка
которой сейчас **в полёте**). Подпись пишется только по ответу API: ошибка запроса (реконнект,
502, отмена) подпись не фиксирует — иначе один неудачный `GET` навсегда пометил бы набор
сверенным и дефект (`queued → starting`) вернулся бы и висел до следующего изменения состава.
Карта подписей сбрасывается при полном ресинке после реконнекта (`resyncAfterReconnect`) и при
удалении сессии.

## 5. Backend-декомпозиция

### 5.1 Компоненты

| Компонент | Файл | Роль в цикле |
|---|---|---|
| HTTP ingress | `packages/core/src/server/routes/sessions.ts` | `POST /:id/prompt` → `202 {messageId, mode, position}` (для **дочерней** сессии — `403 SUBAGENT_INPUT_BLOCKED`: ввод от человека запрещён); `GET /:id/messages`; `GET /:id/messages/:messageId`; `POST /:id/abort` |
| Очередь | `packages/core/src/server/routes/queue.ts` | `clear`/`return`/`reorder`/`steer`/`resume`/`retry-now`/`cancel-retry` |
| Процессор очереди | `packages/core/src/queue/processor.ts` | `enqueueUserMessage`, `enqueueSteerMessage`, `reorderPendingMessages`, `requeueMessages`, `publishQueueState`, ретраи/backoff, «Стоп» |
| Оркестратор | `packages/core/src/engine/orchestrator.ts` | `turnId`, цикл шагов, `StreamMessageDraft`, `step.started/finished`, `step.tools.*`, `tool_call.*`, накопление `turnUsage` |
| Публикация событий хода | `packages/core/src/engine/orchestrator/turn-events.ts` | Единая точка `turn.*`/`step.*`/`part.*`, детерминированные `partId`, маппинг статусов |
| Финализация | `packages/core/src/engine/orchestrator/phases/process-finalize.ts` | «Финал = последний шаг», ветка отмены, фоллбеки, `step.finished` + `turn.finished` |
| Персист сообщений | `packages/core/src/engine/orchestrator/persistence.ts` | `saveAssistantMessage`, `keepContent`, `tool_results` только для шагов, `status` |
| Шина | `packages/core/src/events/bus.ts` | `recipient`, глобальный `eventSeq`, журнал (200 событий на сессию, 100 сессий), догон `since` |
| DTO | `packages/core/src/server/serialize.ts` | `activity`, `current_stream.turn_id`, `ord`/`turn_id`/`step_index`/`status`, `tool_calls` из `metadata.tool_results` |
| Хранилище (файлы) | `packages/core/src/storage/file-store.ts` | Персист `ord`/`turn_id`/`step_index`, `current_stream`, `retry` |
| Хранилище (PG) | `packages/storage-postgres/src/ports/sessions-mapping.ts` | То же для PostgreSQL; миграции `029` (`ord`/`turn_id`/`step_index`), `030` (`retry`) |
| Миграции данных | `packages/core/src/storage/migrations.ts`, `storage/instance-meta.ts` | v2 (`ord`/`turn_id`/`step_index`), v3 (`message-stream-v2-step-parts`), реестр `MIGRATIONS` |

### 5.2 Диаграмма

```mermaid
sequenceDiagram
  autonumber
  participant H as HTTP ingress
  participant Q as QueueProcessor
  participant O as ChatOrchestrator
  participant G as Gateway и провайдер
  participant T as Инструменты
  participant S as Сессия и хранилище
  participant B as EventBus

  H->>Q: enqueueUserMessage либо enqueueSteerMessage
  Q->>B: message.accepted адресно
  Q->>B: queue.state
  Q->>S: withLock: blocked, currentStream, push в историю с ord
  Q->>B: message.delivered
  Q->>B: stream.start
  Q->>B: queue.state items starting
  Q->>O: processMessage session, message, signal, publishChunk
  O->>O: runProcessEarly ранние выходы без хода
  opt авто-заголовок сессии
    O->>G: aux-вызов заголовка fire-and-forget
    O->>B: session.updated новое имя
  end
  O->>S: _markTurnUserMessage turnId реплике
  O->>B: turn.started
  loop шаг за шагом до пустых toolCalls
    O->>S: draft создан со статусом streaming
    O->>B: step.started
    O->>G: chatAsync через GatewayProvider
    G-->>O: чанки usage toolCalls
    O->>S: draft.push с троттлингом
    O->>B: part.delta и part.updated
    O->>B: step.finished usage шага
    opt есть вызовы
      O->>B: step.tools.started
      O->>T: исполнение вызовов
      O->>B: tool_call.started и tool_call.result
      O->>S: _persistStepToolResults в metadata шага
      O->>B: step.tools.finished
    end
    opt граница шага — проверка сжатия (ADR-128)
      O->>O: триггер сжатия и пересборка запроса
      O->>G: вызов сжатия, если порог превышен
      O->>B: context.summarization_applied phase mid_turn
    end
  end
  O->>S: runProcessFinalize saveAssistantMessage статус completed
  O->>B: step.finished финального шага
  O->>B: turn.finished
  O-->>Q: результат без ошибки
  Q->>S: удалить из pending, снять blocked и currentStream
  Q->>B: queue.state
```

### 5.3 State machine хода, шага и активности

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Busy: сообщение взято в работу (stream.start)
  Busy --> Retry: recoverable ошибка (stream.retry, s.retry записан)
  Retry --> Busy: новая попытка (s.retry снят)
  Retry --> Busy: «Повторить сейчас» (retry-now)
  Retry --> Idle: «Отменить повторы» (cancel-retry, stream.error)
  Busy --> Busy: step.finished и step.started следующего шага
  Busy --> Idle: успех (turn.finished completed)
  Busy --> Idle: «Стоп» (turn.finished или stream.cancelled)
  Busy --> Idle: терминальная ошибка (stream.error, can_retry false)
  Busy --> Idle: шаг-лимит (turn.finished stopped)
  Retry --> Idle: «Стоп» (backoff прерван)
```

Пояснения:

- **Шаг.** Внутри `Busy` шаг живёт `step.started` → `part.*` → `step.finished`; при наличии
  вызовов между `step.finished` и `step.tools.finished` идёт **исполнение инструментов** (ход при
  этом остаётся `Busy`, `step.finished` означает лишь «вызов LLM завершён»).
- **Граница шага — проверка сжатия (ADR-128).** Между шагами, **после** результатов инструментов
  и **до** инъекций steering (ADR-104), проверяется триггер сжатия контекста. Сжатие **не
  считается шагом**: счётчик шагов не растёт, `step.started`/`step.finished` не публикуются, лимит
  `AgentDefinition.maxSteps` не сдвигается. В цикле саб-агента проверка та же и стоит **перед**
  предохранителем `agents.subagentMaxInputTokens`.
- **Служебный шаг сжатия** (ADR-119): помечен `kind: 'compression'` в `step.started`/`step.finished`;
  его `usage` — расход вызова сжатия (весь транскрипт на входе), а не занятость контекстного окна.
  Занятость после сжатия приходит полем `context_tokens` в `context.summarization_applied`.
  **Mid-turn сжатие идёт без отдельного хода**: оно пересобирает контекст текущего запроса
  (`[CONTEXT CHECKPOINT]` + живой хвост) вместо отдельного служебного хода очереди, а событие
  `context.summarization_applied` несёт аддитивное `phase: 'mid_turn'`.
- **Бюджет вывода вызова сжатия — та же политика, что у шага агента.** Вызов сжатия создаётся
  мимо роутера, поэтому `max_tokens` проводится в него явно (`resolveMaxOutputTokens`):
  каталог модели (`ModelConfig.maxOutputTokens`, он же кап) → `llm.maxTokens` → дефолт ядра
  (32768), пол 8192 у моделей с обязательным reasoning; `SessionSettings.maxTokens` не
  применяется — вызов служебный. Как и на шаге агента, лимит **дополнительно ужимается до
  свободного места в окне** модели: `prepareCompression` передаёт в резолв окно и фактическую
  оценку входа собранного промпта сжатия (`inputEstimatedTokens`), `headroom: 0` (служебному
  вызову нужен весь остаток окна), нижняя граница ужатия — `OUTPUT_TOKEN_MIN` (1024).
  Неизвестное окно модели — ужатия нет (fail-open, остаётся лимит по каталогу/конфигу). Резерв
  под резюме при подготовке плана (`prepareCompression`: `max(4000, 20 % окна)` в бюджете
  транскрипта и `_tailFits`) — отдельный механизм: он ограничивает **вход**, а `max_tokens` —
  выход. Без явного `max_tokens` запрос уходил с дефолтом API провайдера, и длинное резюме
  обрезалось («Compression response was cut off by the output limit»); без ужатия по окну
  связка «бюджет транскрипта + `max_tokens`» на узком окне превышала окно, и провайдер отвечал
  `context_length`.
- **Пол reasoning применяется ПОСЛЕ ужатия.** У моделей с обязательным reasoning (`requireReasoning`)
  `max_tokens` считается как `max(shrunk, min(8192, каталог))`: ужатие лимит уменьшает, но **не ниже
  reasoning-пола**. Обратный порядок («пол, потом ужатие») на большом входе (`room ≈ 0`) давал
  `OUTPUT_TOKEN_MIN = 1024` **ниже** пола — весь бюджет уходил в thinking, а ответ приходил пустым
  (`finish_reason: max_tokens`), и ход падал в `output_limit` (`output_limit_reasoning`, §8.35 п. 7).
  Нехватку места в окне закрывает предохранитель контекста (страховка старта хода и pre-flight
  приёма сообщения — `engine/context/context-fit.ts`) и сжатие/компактизация, а не молчаливое
  урезание вывода. Запас `1.15` в формуле `room` — тот же `INPUT_ESTIMATE_MARGIN` резолва лимита.
- **Обрезка ответа сжатия — один shorten-повтор.** `finish_reason` `length`/`max_tokens` не
  повторяется тем же запросом: ядро делает **один** повтор с требованием сократить резюме (тот же
  системный промпт + подсказка «сократи, сохрани обязательные разделы»). Бюджет попытки — не
  больше **одного** дополнительного LLM-вызова: shorten-повтор и nudge по формату
  взаимоисключающие (иначе три вызова на попытку). Правило держат оба пути — потоковый
  (`handleSummarization`) и непотоковый (`completeCompression`). Если обрезка осталась и после
  повтора — причина терминальная: `output_limit` (§8.36).
- **Провал шага сжатия — `discard` вместо пузыря.** Резюме не сохранено — шаг в историю не попал,
  поэтому `step.finished` уходит с аддитивным `discard: true` (обрезка лимитом, невалидный ответ,
  ошибка стрима, отмена), а UI удаляет живой сегмент шага вместе с его частями; симметрия с
  историей: записи нет — показывать нечего (§8.36).
- **«Стоп»** (`POST /:id/abort`): пишется персистентный `status.cancelRequested` под локом →
  `orchestrator.cancel(streamId)` (graceful: `stream.cancelled` + частичный ответ) →
  `queueManager.requestStop(id)` (будит backoff, абортит LLM-вызов). Очистку
  `pendingMessages`/`blocked`/`currentStream`/флага делает `QueueProcessor._handleStopRequest` и
  публикует `stream.cancelled` **ровно один раз** (если graceful-отмена уже сняла `currentStream`,
  дубля нет). Очередь очищается, кроме уведомлений фоновых прогонов
  (`metadata.type === 'background_run_result'`); неприменённые инъекции возвращаются в очередь
  (`steer.dropped` с `reason: 'aborted'`).
- **Отмена внутри шага** (оркестратор): `step.finished` со статусом `cancelled`, `stream.cancelled`,
  `turn.finished` `cancelled`; в истории — сообщение шага с `status: 'cancelled'` и частичным
  текстом (сохраняется всегда, даже пустым).
- **Ошибка.** Recoverable — `Session.retry` + `stream.retry`, ход не завершается; терминальная —
  `stream.error` (`can_retry: false`), извлечение из очереди, `turn.finished` `error`, **очередь
  встаёт** (`status.queueStopped` + `queue.stalled`) — автозапуска нет (см. §6.5).
- **Шаг-лимит** (`AgentDefinition.maxSteps`): последний шаг идёт как обычный, но с
  `tool_choice: 'none'` и синтетической инструкцией «только текст»; запись шага затем
  **дополняется** финализацией (`keepContent: true`), `metadata.step_limit_reached = true`,
  `turn.finished` `stopped`.
- **Авто-заголовок сессии.** Имя генерируется **в начале хода** — сразу после первого
  сообщения пользователя, до ответа ассистента: в обычном пути — после `runProcessSetup`
  (провайдер уже выбран роутером), на раннем пути микро-слоя — после `runProcessEarly`
  (провайдер хода резолвится из сессии). LLM-вызов заголовка — **fire-and-forget**: ход не
  ждёт его, расход учитывается как aux-вызов (`agent: 'title'`). Плашка `Dialog — <id8>`,
  которую раньше ставил микро-слой, удалена — она блокировала нормальное имя. Правила
  попыток, фоллбек и ручная регенерация — `docs/CONFIGURATION.md`
  §«Авто-заголовок сессии (`session.autoTitle`)» и `docs/API_V2.md` §5.5.

### 5.4 Инварианты backend

1. **Финал = последний шаг.** Финальное сообщение хода несёт текст и reasoning только последнего
   шага; тексты прошлых шагов — в их сообщениях.
2. **`tool_results` — в сообщении своего шага.** В финале хода `metadata.tool_results` не пишется;
   DTO `tool_calls` финала пуст.
3. **`usage` каждого сообщения = расход своего шага.** У хода из N вызовов LLM — N сообщений,
   каждое со своим `usage` (финальное — расход последнего вызова, не сумма); сумма usage
   сообщений хода = расход хода. `step.finished.usage` = расход **своего** шага; счётчики
   сессии и роллап аналитики — одна запись на ход (`turnUsage`). **Инвариант: сумма usage
   сообщений + aux-вызовы = счётчики сессии**; aux (title, QA self-check, fork-summary, derive,
   отклонённые micro/decision) пишется как `requests=1` без `messages`; микро-ответ — запись
   сообщения (`messages=1`, `model=micro:<taskClass>`). `metadata.step_duration_ms`
   — длительность своего вызова (TPS), `metadata.duration_ms` — хода. Старая история не
   мигрируется (у старых ходов usage финала = сумма, шаги без usage).
4. **`step.finished` ≠ «шаг целиком завершён»**: это «вызов LLM завершён». Исполнение инструментов
   отмечают `step.tools.started`/`step.tools.finished` — ровно по одному разу на шаг с вызовами, на
   всех терминальных путях (обычное завершение, отмена, `deny`-цикл, шаг-лимит); `turn.finished` —
   после `step.tools.finished`. Аддитивное `discard: true` в `step.finished` — «содержимого шага в
   истории нет»: так закрывается служебный шаг сжатия при провале, клиент снимает живой сегмент
   (§5.3, §8.36).
5. **`eventSeq` глобальный** в пределах инстанса (сквозной по сессиям); инстансный канал
   (`pipeline.run.*`) номера не получает и в журнал сессий не попадает.
6. **Мутации сообщений — только по `id`** (`PATCH/DELETE /messages/:sessionId/:messageId`, `batch {
   messageIds }`); фоллбека на позицию нет.
7. **Очередь без текста.** `queue.state` и `items` несут только счётчики/id/состояния; текст
   сообщения в канал сессии не публикуется.
8. **`turn_id` в `current_stream`** — метка активного хода; персистится, чтобы после reload/restart
   опознать тот же ход (`stream_id` — не id хода).
9. **`ord` иммутабелен после выдачи** (`prepareMessageForUpdate` берёт `ord` исходной записи) и
   **никогда не идёт назад** (`prepareMessageForAppend`/`resolveOrd`: запрошенный номер меньше
   последнего выданного заменяется на `max(ord)+1`, ADR-118 §2 addendum);
   выдача сериализуется per-session локом.
10. **Шаг-лимит дополняет запись шага**, а не создаёт вторую с тем же текстом (`keepContent`
    сохраняет текст/части/`toolCalls`, обновляя только терминальные поля).
11. **Миграция v3 идемпотентна**: `planMessageStepPartsCleanup` считает план, повторный прогон —
    no-op; маркер `migrations.message-stream-v2-step-parts` в runtime-настройках.
12. **Ранние выходы не открывают ход**: `runProcessEarly` (системные сообщения, `/`-команды,
    micro-first) возвращает результат до `turnId`, поэтому `turn.*` для них не публикуются.
13. **«Стоп» прерывает только активный ход.** `POST /:id/abort` не останавливает фоновую работу:
    фоновые процессы и фоновые (detached/background) саб-агенты продолжают работу —
    `BackgroundRunService.stopBySession` из роута **не** вызывается (метод остаётся публичным API
    сервиса). Блокирующий `task` останавливается сам: abort сигнала тула → `run-cycle` видит
    `isAborted` → `finishAborted`. Явная остановка фоновой работы — `POST /processes/:id/stop`
    (фоновый процесс/саб-агент) и «Стоп» её собственной сессии (`POST /sessions/<child>/abort`).
    Контракт detach, таймаут и вывод фоновой работы — [ADR-145](./arch_decisions/adr-145-background-timeout-output-detach.md).
14. **Дочерняя сессия публикует ход так же, как основная.** `run-cycle` ставит `currentStream`
    ребёнка (`turnId` = id дочерней сессии) и публикует `turn.started`/`step.started`/
    `part.delta`/`part.updated`/`step.finished`/`turn.finished` **в канал ребёнка**. Отличия:
    `step.tools.*` у ребёнка нет (карточки вызовов идут `part.updated`, результаты — с сообщением
    шага), а `subagent.progress`/`subagent.retry`/`tool_call.*` идут в канал **родителя** (парт

**Шапка ответа при повторе.** `turn.started` несёт аддитивно `agentRole`/`provider`/`model`: `stream.start`
публикуется только на первой попытке, а каждая повторная открывает новый ход — без этих полей шапка
оставалась пустой (или с одним именем) до первого assistant-сообщения.

**Плашка повтора саб-агента** (`subagent.retry` → `subagentRetryBySession`) живёт в блоке `task`
и снимается **прогрессом** ребёнка (`subagent.progress` с тем же `parent_call_id`), но только
после дедлайна `retry_at`: прогресс раньше дедлайна — хвост предыдущей попытки. Отдельного
«resolved»-события нет; прежнее снятие только по `tool_call.result` держало плашку весь длинный
прогон (репорт владельца). Дедлайн прошёл, прогресса нет — текст «Повтор выполняется…» без числа.
    `task` по `parent_call_id`).

## 6. UI-декомпозиция

### 6.1 Компоненты и поток

| Слой | Файл | Роль |
|---|---|---|
| Транспорт | `packages/ui/src/lib/api/transport.ts` | WS `/ws/events` с фоллбеком на SSE; `messageModel` и `since` в URL |
| Диспетчер | `packages/ui/src/stores/transportStore.ts` | Разбор кадров в сторы; `restoreLiveTurnFromSession`/`restoreLiveTurnFromHistory`; точечная догрузка |
| Сторы | `packages/ui/src/stores/chatStore.ts` | `messagesBySession`, `partsBySession`, `turnBySession`, `retryBySession`, `pendingBySession`, `queueBySession` |
| Сведение частей | `packages/ui/src/lib/messageParts.ts` | `buildPartsView`, `resolveLiveParts`, `turnHasContent` |
| Список | `packages/ui/src/components/chat/MessageList.tsx` | Группировка в **визуальный блок-цепь** (граница — реплика `user`; внутри цепи попытки с разными `turn_id`), разделитель попыток, якоря индикатора и `RetryStatus` |
| Сообщение | `packages/ui/src/components/chat/ChatMessage.tsx` | Сегмент: шапка с точками, части, live-статистика, «В фон», `RetryStatus` |
| Очередь | `packages/ui/src/components/chat/QueuePanel.tsx` | Строки очереди, статусы `queued|starting`, steer, DnD |
| Экран сессии | `packages/ui/src/components/chat/ChatTab.tsx` | Загрузка истории, восстановление хода, рефреш очереди, мутации по `id` |

```mermaid
sequenceDiagram
  autonumber
  participant TC as TransportClient
  participant D as transportStore диспетчер
  participant CS as chatStore
  participant ML as MessageList
  participant CM as ChatMessage
  participant QP as QueuePanel
  participant E as Экран

  TC->>D: кадр события с eventSeq
  D->>D: обновить точку догона lastEventSeq
  D->>CS: turn.started → startTurn или patchTurn
  D->>CS: step.started → messageId, stepIndex, статус streaming
  D->>CS: part.delta → appendPartDelta по messageId и partId
  D->>CS: step.finished → setMessageStatus и usage шага
  D->>CS: step.tools.started → toolsRunning true
  D->>CS: queue.state → счётчики и items
  CS-->>ML: messagesBySession, turnBySession, retryBySession
  ML->>ML: группировка в блок-цепь, turnHasContent, последний сегмент блока
  ML->>CM: сегмент с частями и статусом
  CM-->>E: текст, карточки, индикатор
  CS-->>QP: pendingBySession и queueBySession
  QP-->>E: строки очереди со статусами
```

### 6.2 State machine индикатора

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> ReplyBadge: turn.started или stream.start
  ReplyBadge --> HeaderDots: первая part.delta или part.updated
  HeaderDots --> HeaderDots: step.tools.started / step.tools.finished / step.started
  HeaderDots --> HeaderRetry: stream.retry
  HeaderRetry --> HeaderDots: новая попытка или контент
  ReplyBadge --> Idle: turn.finished
  HeaderRetry --> Idle: turn.finished
  HeaderDots --> Idle: turn.finished
  HeaderDots --> Idle: stream.error или stream.cancelled
```

Условия показа (по коду):

| Состояние | Что рисуется | Условие |
|---|---|---|
| `ReplyBadge` | `processing-indicator` в шапке последней **человеческой** user-реплики | `turn.status === 'streaming'` и `!turnHasContent(...)`; якорь — реплика **перед цепью** активного блока (`lastHumanReplyOfTurn`; равенство `turn_id` не требуется — на ретрае движок открывает новый `turn_id`, а реплика остаётся с прежним). У той же реплики — плашка автоповтора (`retryById`), пока контента хода нет |
| `HeaderDots` | `processing-indicator` в шапке **первого сегмента активного блока** (вместо времени) | `turn.status === 'streaming'` и `group.turnIds` содержит `turn.turnId` (блок — цепь попыток; шаг может быть уже `completed` — идут инструменты/пауза). Шапка без агента/модели не рисуется: недостающие `agent_role`/`model` наследуются у предыдущего сегмента блока, иначе из состояния хода (`headerFallback`) |
| `RetryBanner` | жёлтый баннер **над композером** (`RetryBanner` → `ComposerBanner`): одна строка (счётчик/«Повтор выполняется…» + «Повторить сейчас»/«Отменить»), причина и техника — в свёрнутых «Деталях» | `retryBySession[sessionId] != null`. **В ленте плашки нет** (решение владельца 2026-12-05): якорь в ленте зависел от того, успел ли прийти контент, и терялся при повторах (каждая попытка открывает новый ход) |
| `Idle` | ничего | ход не `streaming` |

**Визуальный блок — цепь ответа, а не ход.** Граница блока — сообщение `role: 'user'`
(человек, уведомление фона, таймер, планировщик) и ответ системной команды; соседние сегменты
цепи склеиваются **независимо от `turn_id`** (у группы `turnIds: string[]`, `turnId` — первый).
Поэтому автоповтор и продолжение после рестарта не «разваливают» ответ на блоки с отдельными
шапками. Внутри блока, там где `turn_id` меняется, рисуется **тонкий** разделитель попыток
(`data-testid="attempt-divider"`) — всегда с одной подписью «Новая попытка» (`chat.attempt.new`),
без номеров «N/M», секунд и кнопок (это работа плашки; варианты «Попытка N/M · повтор» и
«Продолжение после сбоя» удалены). Строка `restart_resumed` (`role: INFO`) приклеивается
к **предыдущему** блоку и рисуется компактной строкой внутри него (отдельным `Notice` — только
если предыдущего блока нет).

**Единый предикат «контент хода был»** — `turnHasContent(messages, turn, fallback?)`: флаг
`turn.contentStarted` **или** непустой контент assistant-сообщения этого хода. Его используют
восстановление хода и плашка у реплики; собственных предикатов в этих местах не заводить. Флаг
поднимает и вызов инструмента (`tool_call.started`).

#### Матрица показа: плашка и баннер (эталон)

Терминология (принята владельцем — используется в UI-строках, тестах и здесь): **реплика** —
сообщение пользователя; **блок** — ответ агента (визуальная цепь сегментов шага); **композер** —
область ввода; **плашка** — индикатор автоповтора (счётчик, причина,
«Повторить сейчас»/«Отменить», свёрнутые детали); с 2026-12-05 он живёт **баннером над композером**
(`RetryBanner`), а не в ленте; **баннер** — сообщение об ошибке **над композером**
(`StreamErrorPanel`/`ComposerBanner`).

| Случай | Что показываем |
|---|---|
| Запрос не ушёл провайдеру (ответа ещё нет) | плашка **в реплике** |
| Ответ пошёл, соединение прервано, повтор возможен | плашка **в ответе** (внизу блока) |
| Повторить невозможно | **баннер** с причиной, **без** кнопки |
| Лимит автоповтора исчерпан, но повтор возможен | **баннер** с причиной + «Повторить» |
| Нажали «Повторить», проблема осталась, ответ уже был | тонкий разделитель **«Новая попытка»** + плашка в ответе |
| То же, ответа ещё не было | плашка в реплике |

Якорь плашки выбирает `MessageList` (`retryById` — реплика, `segmentRetry` — ответ) по
`turnContentStarted`; якоря взаимоисключающие — плашка рисуется ровно одна.

**Причина и детали плашки — из кадра `stream.retry`.** Ядро публикует в `stream.retry`
аддитивные поля `error` и `error_type` (`errorType || 'unknown'`, `queue/processor.ts`). Строка
плашки показывает по типу ошибки **локализованную причину** (общий маппинг
`retryReasonKey`, `packages/ui/src/lib/streamErrors.ts` — переиспользует ключи
`chat.streamError.*`/`router.*`, своих копий маппинга не заводить); **сырой** текст провайдера
(ядро уже обфусцировало секреты) и интервал паузы живут только в свёрнутом нативном `<details>`
(`data-testid="retry-details"`, стрелка `group-open:rotate-90` — как в «Процессах»/`DebugModal`):
в строке они дублировали бы причину техническим шумом. Причина переживает перезагрузку/рестарт:
тип ошибки лежит и в durable-состоянии ретрая (`Session.retry.errorType` → DTO
`activity.retry.errorType` → `retryBySession`), поэтому восстановленная из снимка плашка
показывает локализованную причину, а не только счётчик. В EN-локали движковые ключи `router.*` в
словаре UI **не дублируются** (конвенция `messages/engine-keys.test.ts`): `t()` отдаёт сам
ключ, и `RetryStatus` явно делает фоллбек на сырой текст ошибки провайдера (а без
текста — на идентификатор типа).

**Зачёркнуто = исключено из контекста.** Зачёркивание и приглушение в ленте означают ровно это:
шаг не уходит в LLM-запрос — `message.disabled` **или** (`assistant` ∧
`metadata.status === 'error'`) — единый предикат `isExcludedFromContext`
(`packages/ui/src/components/chat/messageVisibility.ts`). Зачёркивается содержимое шага
**целиком, включая карточки инструментов** (они тоже не идут модели): `text-decoration` не
проходит в flex/grid-контейнеры карточек, поэтому кроме утилит на пузыре ставится
`data-excluded-from-context`, а зачёркивание потомков держит правило
`[data-excluded-from-context] *` в `styles/index.css`. Прерывание генерации
(`metadata.interrupted` **без** `metadata.status === 'error'`) — **не** исключение: часть ответа
остаётся в контексте, поэтому у шага только бейдж «Шаг прерван»
(`chat.messageStats.interrupted`), без зачёркивания.

**Живость хода считается только по событиям хода.** Событием хода считается тип из семейств
`turn.*`, `stream.*`/`stream_*`, `step.*`/`step_*`, `part.*`, `tool_call.*`/`tool_call_*`,
`subagent.*`/`subagent_*` — либо любое событие, чей `turn_id`/`stream_id` совпал с активным ходом
сессии (`transportStore.isTurnEvent` → `lastTurnEventAtBySession`). События фоновой работы
(`process.*`, `child.*`, `terminal.*`, `timer.*`, `alarm.*`, `fs.changed`) и инстансные/проектные
события (`session.*`, `project.*`, `plan.*`, `queue.*`, `permission.*`, `mcp.*`, `skills.*`,
`models.*`, `pipeline.*`, `agents.*`) живость хода **не** продлевают — иначе точка сессии в дереве
мигала бы по фону и после остановки хода. Тишина хода больше **120 с** (`STALE_TURN_SILENCE_MS`)
снимает мигание (`busy-live` → статичный `busy`) и включает сторож зависших ходов
(`hooks/useStaleTurnGuard`: сверка с серверным `activity` → закрытие хода при `idle` без `blocked`).

**Живость хода: heartbeat'ы.** Порог тишины (120 с) при этом **не менялся** — изменилась другая
сторона: сервер сам подтверждает «ход жив», когда событий по существу нет. Легальных пауз две:
foreground-инструмент исполняется до 10 минут (`TIMEOUT_FG_MAX_SEC`; между `tool_call.started` и
`tool_call.result` событий хода нет **по построению**) и молчащий вызов модели (провайдер думает,
стрима ещё нет). Поэтому живость продлевают ещё два типа — `tool_call.progress` (такт
`TOOL_PROGRESS_INTERVAL_MS` = 20 с, пока вызов исполняется) и `turnheartbeat` (такт
`TURN_HEARTBEAT_INTERVAL_MS` = 20 с, жёсткий предел жизни `TURN_HEARTBEAT_MAX_MS` = 60 мин,
публикация **только при тишине** в канале — `EventBus.lastPublishAt`). Оба события
нетерминальные: ни истории, ни ленты они не меняют, своего обработчика у клиента нет
(`isTurnEvent` — единственный потребитель; событие лишь продлевает живость). Фоновая работа
(`process.*`, `child.*`, `terminal.*`, `timer.*`, `alarm.*`, `fs.changed`) и инстансные мутации
(`session.*`, `project.*`, `plan.*`, `queue.*`, `permission.*`, `mcp.*`, `skills.*`, `models.*`,
`pipeline.*`, `agents.*`) живость хода **не** продлевают и с heartbeat'ами не смешиваются: точка
не должна мигать по фону. Реализация — `engine/turn-heartbeat.ts` (один таймер на основной ход и
на цикл саб-агента), ADR-118 §5 addendum «Heartbeat хода и вызова».

### 6.3 Группировка, сегменты и части

- Сообщения сортируются по **`ord`** (`sortMessagesByOrd`), а порядок не выводится из **отсутствия**
  полей (ADR-118 §2 addendum): у обоих есть `ord` — по нему, tie-break по `id`; `ord` только у одной
  стороны — незаписанная сторона **новее**, если её время клиентское (или его нет), иначе сравнение
  по `created_at`; ни у одной нет `ord` — по времени **только при одинаковом происхождении**
  (`time_origin`: серверное время из DTO `timestamp` против клиентского `new Date()`), при разном
  клиентская запись идёт после серверной, затем tie-break по `id`/`index`. `status` в порядке не
  участвует: переход `streaming → completed` не меняет места. **Не смешивать `ord` и `index`**:
  `index` — позиция в массиве DTO, только для существующих потребителей.
- **`ord` никогда не идёт назад** (инвариант enforced на границе хранения —
  `prepareMessageForAppend`/`resolveOrd`): запрошенный вызывающим номер меньше последнего выданного
  заменяется на `max(ord)+1`. Материализация записи не совпадает с моментом приёма (реплика ждёт в
  очереди, пока шаги текущего хода получают свои `ord`), поэтому предзаказ `ord` на приёме не
  используется: у принятой в очередь реплики `ord` нет до записи.
- **Вклинивание** (принято в ход, но ещё не записано в историю — `ord` не выдан,
  маркер `steerPending`) идёт в **самый хвост** ленты: после всех записанных и **после** живого
  сегмента хода — это самая свежая реплика пользователя, она не может стоять выше ответа, который уже
  печатается. Между собой — по `created_at` (время постановки). Маркер снимается на
  `message.delivered` (сообщение записано в историю — `ord` выдан) — тогда реплика встаёт на своё
  хронологическое место между шагами хода.
- Группы строятся по `turn_id`: `key = turn:<turnId>:<id>` либо `msg:<id>`; группа из нескольких
  assistant-сегментов рисуется одним блоком (`data-testid="turn-block"`, `bare`-сегменты,
  разделители между шагами).
- Ход, разорванный user-репликой (в т.ч. уведомлением `metadata.type === 'background_run_result'`),
  даёт **вторую** группу с тем же `turn_id` — отдельный визуальный блок со своей шапкой. Внутри
  блока шапка «агент · модель · время» одна — у первого сегмента (`showHeader={first}`).
- Части: `buildPartsView(dto, live, fallback)` мержит DTO и live по `id` (live приоритетнее).
  `resolveLiveParts` при `isLive` отдаёт live-части, а на терминальном статусе — **текст и reasoning
  только из DTO**, tool-части мержатся с DTO по `callId` (иначе «застрявший» текст прошлого шага
  попал бы в блок хода, а карточка инструмента потеряла бы результат).
- Дедуп — по `id` сообщения и по `{messageId, partId}` части: `part.delta`/`part.updated` — upsert,
  повторная доставка не задваивает текст.
- `step.finished` ставит терминальный статус **синхронно** (шаг закрыт), затем
  выполняется `mergeHistory` (сверка содержимого с историей). Live-части при этом не снимаются;
  ход продолжается — точки остаются в шапке последнего сегмента.
- Пустой живой сегмент (новый шаг до первого токена) рендерится **только заголовком** — без тела —
  если он **первый** в группе (точки в его шапке): это шапка последнего блока активного хода
  (`headerProcessing`, ход `streaming`), либо живой плейсхолдер шага (`message.status === 'streaming'`
  и `turn.contentStarted === true` / `turn.toolsRunning === true`). Не-первый не рендерится вовсе
  (шапку блока уже несёт первый сегмент). Пока пузыря ответа хода в ленте нет, индикатор живёт у
  реплики и пустой сегмент скрыт (двух индикаторов одновременно нет); как только пузырь появился —
  точки у реплики гаснут, остаётся шапка пузыря.

### 6.4 Восстановление после reload / открытия сессии

Порядок (по коду `restoreLiveTurnFromSession`):

1. `GET /sessions/:id/messages` → **мерж** с живым состоянием (`mergeServerMessages`, тот же
   свод, что у `mergeHistory`) → `restoreLiveTurnFromHistory` — по сообщению со
   `status: 'streaming'`. Снимок сервера не заменяет стор: иначе при переключении вкладок посреди хода
   показанный контент затирался более старым снимком (ход «мелькал» и пропадал до следующего чанка).
   Пока ход активен, более богатые известные `content`/`parts` сохраняются.
2. `GET /sessions/:id` → `activity` и `current_stream`.
3. `turnId` = `current_stream.turn_id` → `activity.turnId` → (при живом стриме/активном ходе)
   `turn_id` последнего сообщения истории → legacy `current_stream.stream_id` / `activity.streamId`.
   Если `turnId` не выводится совсем (например, только `status.blocked`) — границы хода
   восстанавливаются из истории (`restoreLiveTurnFromHistory`).
4. `streamId` = `current_stream.stream_id` → `activity.streamId` — нужен для сопоставления
   `stream.retry`; агент/модель/провайдер — для шапки хода.
5. `contentStarted` = `turnHasContent(...)` по истории (иначе плашка автоповтора до первого чанка
   якорилась бы к реплике, хотя ответ уже виден; точки «обработка» у реплики гаснут по появлению
   пузыря ответа хода в ленте — `turnAnswerPresent`, не по этому флагу).
6. **Снимок живого шага** (`current_stream.live`, ADR-118 §5) применяется **до** расчёта границ:
   сообщение шага создаётся/дополняется (`content`, `reasoning`, `parts`) и части кладутся в
   live-состояние (`upsertPart`) — открытая посреди хода сессия показывает всё до момента запроса,
   не дожидаясь следующей дельты. Снимок серверный (in-memory), привязан к `streamId` и снимается на
   `step.finished`; завершённое сообщение снимком не «воскрешается».
7. `activity.type === 'retry'` → `setStreamRetry` из `attempt`/`maxRetries`/`retryAt`/`error`
   (событие `stream.retry` после reload уже не придёт).
8. Признаки активного хода: `current_stream`, `status.blocked`, `activity.type: 'busy'|'retry'`;
   `idle`/отсутствие `activity` активным ходом не считается.
9. Очередь: `pending_messages` → строки очереди. Элемент «в работе» определяется **полем**
   `queue_status` (`starting` — взят в работу текущим ходом, `queued` — ждёт) и в панели не
   показывается: он уже в ленте. Позиция в массиве для этого **не годится**: восстановленное
   после рестарта in-flight сообщение обрабатывается первым, хотя его **нет** в `pending_messages`
   (`QueueProcessor._resumeMessage`), а перестановка очереди (`reorderPendingMessages`) ставит его
   куда угодно. Позиционный срез терял реальную строку — при единственном сообщении панель
   исчезала целиком.
10. **Дочерняя сессия** (`session_origin: 'subagent'`): сохранённый `currentStream` ребёнка несёт
   `turnId = <childSessionId>` (так его пишет `run-cycle`, а при detach — `detachable.ts`), и
   `activity` ребёнка = `busy`; `contentStarted` считается по истории, как у основной. Восстановление
   идёт тем же путём (`restoreLiveTurnFromSession`), а UI дополнительно включает read-only-режим
   (композер скрыт, внизу `SubagentResumeBar`). Признак активного прогона снимается только **своим**
   `streamId` — чужой маркер (новый прогон) не перетирается.

**Инструменты после reload/переключения вкладок (2026-11-02).** Если шаг уже закрыт
(`step.finished`), а инструменты ещё выполняются, `stepMessageForTurn` берёт **последнее
assistant-сообщение хода**, `seedInFlightToolParts` сеет live-части незавершённых вызовов
(`status: 'queued'`, если в записи шага нет `started_at` — вызов ещё не стартовал; иначе `'running'`;
вызовы, у которых есть `tool`-сообщение истории, не сеются), а `toolsRunning`
ставится сразу — точки в шапке и карточки видны без ожидания `step.tools.started`. Результаты,
пришедшие пока связи не было, сводятся из скрытых `role: 'tool'`-сообщений (`tool_chain`) в
`tool_calls[].result` при мерже истории. После **перезагрузки страницы** live-части начинают
накапливаться заново, а live приоритетнее DTO по совпадающему `partId`; полный текст шага даёт
`step.finished`/история. При **переключении вкладок** живое состояние стора не сбрасывается и
сводится со снимком, поэтому отображение не зависит от прихода очередного чанка.

**Ход, продолженный после рестарта инстанса (2026-12-05).** Журнал событий живёт **в памяти
процесса**: рестарт его не переживает, и кадры `turn.started`/`step.started` клиенту повторно не
приходят. Тогда живой ход стримит «в пустоту» — ни блока ответа, ни шапки шага, ни индикатора, а
дельты молча отбрасываются (`ensureLiveMessage` → `undefined`, локального хода нет). Поэтому
границы хода восстанавливаются из **снимка DTO** не только при открытии вкладки (`ChatTab`), но и в
самом сторе — три точки, все — тот же `restoreLiveTurnFromSession`:

1. **`session.updated`** — патч несёт полный снимок сводки (`current_stream` со снимком `live`,
   `activity`, `status.blocked`). Если снимок говорит «ход идёт» (`current_stream != null` **или**
   `activity.type ∈ {busy, retry}` **или** непустой `status.blocked`), а локального
   `streaming`-хода нет — ход восстанавливается по снимку. Идущий ход не перетирается
   (функция идемпотентна).
2. **Реконнект** (`resyncAfterReconnect`): для активной chat-вкладки после перечитывания истории
   делается `GET /sessions/:id` → `restoreLiveTurnFromSession` (ошибки глушатся, как остальной
   ресинк). Это же закрывает и обратный случай — маркеры убитого процесса: ход без серверной
   активности закрывается.
3. **Самолечение потерянного кадра** — `part.delta`/`part.updated`, у которого
   `ensureLiveMessage(messageId) === false` **и** локального хода нет: один
   `GET /sessions/:id` → `restoreLiveTurnFromSession`. Троттл — `LIVE_RESTORE_THROTTLE_MS` (4 с на
   сессию, карта `liveRestoreRequestedAt`; чистится на `turn.finished` и на `session.deleted`), иначе
   стрим (десятки кадров в секунду) устроил бы шторм запросов. Сама дельта **не применяется**:
   накопленный текст приходит в снимке `current_stream.live`, склейка с дельтой дала бы дубль.
   Обычный поток (ход известен) запросов не делает — поздняя дельта финального шага лечится не
   снимком.

### 6.5 Очередь

- `QueuePanel` рисует `pendingBySession` (текст и автор — из своей оптимистичной строки/истории,
  сервер их в событиях не присылает) и `queueBySession` (счётчики, `stalled`).
- Статус элемента — `queued`/`starting` (`queue-status-<i>`); `starting` — сообщение уже в работе.
- DnD → `POST /queue/:sessionId/reorder {ids}`: 400 — невалидный список, **409 `QUEUE_CHANGED`** —
  очередь на сервере изменилась: клиент перечитывает её (`refreshQueueFromApi`); успех →
  `reorderPending` локально + сервер публикует `queue.state`.
- «В разрыв» (`queue-steer-<i>`) — только при активном ходе; ответы 409 `NO_ACTIVE_TURN` /
  `CONFLICT`, 429 `STEER_LIMIT_EXCEEDED` обрабатываются рефрешем очереди; применённое сообщение
  приходит `message.delivered`.
- **Возврат в поле ввода берёт только ждущие (аддендум 2026-12-02).** `POST /queue/:sessionId/return`
  без параметров возвращает только `queued`; сообщение **in-flight** (`starting`: его `stream_id` =
  живой `current_stream`) не возвращается — по `?id=` такой запрос даёт **`409 MESSAGE_RUNNING`**
  (на реплику уже отвечают). Возвращать нечего — `200 {texts: [], messages: []}` и **no-op**:
  `blocked`/`currentStream`/`retry` не снимаются, процессор не останавливается, событий нет (маркеры
  снимаются только когда хода нет: нет живого стрима и `queueManager.isRunning() === false`).
  Захват сообщения при старте хода **атомарный** (`claimPending`): проверка «элемент ещё в очереди»
  и запись `blocked`/`currentStream` — одна мутация, поэтому возврат в момент старта не даёт
  «призрачного хода». События очереди (`queue.returned`/`queue.cleared`/`queue.steered`, канал
  сессии, без текста) **аддитивны** прежнему `queue.state`: счётчики остаются счётчиками, факт
  мутации несут новые типы.

**Очередь и лента — разные вещи.** Разделение по `delivery` события `message.enqueued`:

| `delivery` | Что это | Лента | Панель очереди |
|---|---|---|---|
| `queue` | сообщение ждёт следующего хода | **не показывается** | строка очереди, статус `queued`/`starting`, счётчик, действия (DnD, «в разрыв», возврат, удаление) |
| `steer` | вклинивание в текущий ход | показывается **сразу** (до материализации), обычной репликой без пометок | — |

- Лента получает только `delivery: 'steer'` из **адресного** события `message.enqueued` (снимок уже
  обфусцирован, ADR-036) — вклинивание видно сразу, не дожидаясь материализации.
  `message.delivered` **примиряет** его по `id`: проставляет `ord`/`turn_id` и снимает маркер
  ожидания (`steerPending`) — второго пузыря нет.
- Уведомление о завершении фоновой работы (`metadata.type === 'background_run_result'`) идёт тем же
  путём (`enqueueSteerMessage` → `message.enqueued` со `delivery: 'steer'`), поэтому оно появляется
  в ленте в момент финиша фонового прогона, а не на границе шага.
- Срабатывание таймера/будильника (`metadata.type === 'timer_fired'`, ADR-141) идёт **тем же**
  путём: `RouteDecision.delivery:'steer'` → нотификатор фоновых прогонов → `message.enqueued`
  со `delivery:'steer'`; ровно одна копия в истории. Уведомление о переносе сессии
  (`session_moved`, ADR-142) — наоборот, **прямая** запись в историю без очереди и без запуска хода.
- **Досева очереди в ленту нет.** После перезагрузки события `message.enqueued` не придут, и очередь
  из `pending_messages` в ленту не добавляется: она видна только в панели очереди.
- **Уборка неразрешённых вклиниваний.** Если вклинивание вернулось в обычную очередь (ход
  закончился до границы шага) — оно убирается из ленты (сверка очереди с сервером,
  `reconcileQueueFromApi`); на терминале хода (`turn.finished`, `stream.cancelled`/`stream.error`)
  неразрешённые вклинивания сессии снимаются. Применённое вклинивание приходит с
  `message.delivered` (маркер снят) и остаётся в ленте как обычная реплика.
- Отправка «в разрыв» из UI — кнопка **«Вклинить»** в панели очереди
  (`POST /queue/:sessionId/steer`); тумблер в композере не возвращается.
- **Перенос «в разрыв» атомарен.** `POST /queue/:sessionId/steer` убирает сообщение из очереди и
  его user-копию из истории **до** публикации `message.enqueued` (всё под одним локом сессии) —
  поэтому лента не показывает реплику дважды («вернулась в очередь»): к моменту публикации её уже
  нет ни в `pending_messages`, ни в истории.
- **«Стоп» очередь не затирает.** `POST /sessions/:id/abort` останавливает только активный ход:
  очередь сохраняется целиком, автозапуска обработки нет — продолжение только через
  `POST /queue/:sessionId/resume` (или новой отправкой сообщения). Вклинивания, возвращённые из
  `steerInbox` (ход отменён до границы шага), становятся обычными строками очереди и ждут
  пользователя.
- **Терминальная ошибка хода очередь не запускает.** `stream.error` (`can_retry: false`) снимает
  упавшее сообщение из очереди (оно уже в истории с `last_error`), ставит `status.queueStopped` и
  публикует `queue.stalled` — семантика та же, что у «Стопа»: очередь сохраняется целиком,
  автозапуска нет, продолжает человек (`POST /queue/:sessionId/resume` либо новое сообщение —
  `addPendingMessage` снимает `queueStopped`). Иначе следующее сообщение материализовалось бы в
  историю и всплыло в ленте без решения человека, а при лежащем провайдере каждое сообщение
  сжигало бы полный цикл ретраев. Recoverable-ошибка (`stream.retry`) очередь **не** останавливает.

### 6.6 Точечная догрузка `message.delivered`

Если сообщения с таким `id` в сторе нет — диспетчер запрашивает **одно** сообщение
(`GET /sessions/:id/messages/:messageId`) и вставляет его с `ord`/`role`/`author`; ошибка или 404 —
фоллбек на `mergeHistory` (полная сверка истории). Если сообщение уже есть — обновляются только
`ord`/`role`/`author` (без перезагрузки истории) и снимается маркер ожидания (`steerPending`).
Если событие несёт `turnId` — он же проставляется в `turn_id` (привязка сообщения к ходу).

### 6.7 Инварианты UI

1. **Один индикатор одновременно.** Пока в видимой ленте нет пузыря ответа хода
   (assistant-сообщение с `turn_id` хода — пустой живой сегмент шага до первого токена тоже пузырь),
   точки-«обработка» у реплики; как только пузырь появился — точки у реплики гаснут и остаются только
   в шапке последнего блока активного хода (`processing-indicator`). Не два сразу. Строки активности
   (`turn-activity`) в ленте нет.
2. **Не смешивать `ord` и `index`** при сортировке; `ord` — единственный «настоящий» порядок ленты.
3. **Не воскрешать финальные сообщения**: `part.delta`/`part.updated` к сообщению с терминальным
   статусом игнорируются (исключение — `allowTerminal` для вызова инструмента, который приходит уже
   после `step.finished`).
4. **Не создавать фантомы без активного хода**: `ensureLiveMessage` возвращает `undefined`, если
   активного хода нет (опоздавшее событие прошлого хода), и не принимает событие другого `turnId`.
5. **Текст и reasoning — только из DTO на финале**, tool-части — мерж live (см. §6.3).
6. **Опоздавшее событие старого хода не гасит текущий**: закрытие сегментов идёт с `onlyTurnId`.
7. **Терминальное событие закрывает ход**, даже если `turn.finished` потерян (`closeTurnOnTerminal`),
   иначе композер навсегда остаётся в режиме «в очередь + Стоп».
8. **`discard: true` — сегмента нет.** `step.finished` с `discard` снимает живой сегмент шага
   вместе с его частями (`discardLiveMessage`, по образцу `message.deleted`): сообщения нет в
   истории, значит ни статус, ни `usage`, ни `mergeHistory` к нему не применяются.
9. **Живость хода — только по событиям хода.** Индикатор `busy-live` (и сторож зависших ходов)
   живёт на метке последнего события **хода** (`lastTurnEventAtBySession`), а не на метке любого
   кадра канала: фоновая работа (`process.*`, `child.*`, `terminal.*`, `timer.*`, `fs.changed`) и
   инстансные события тишину хода не сбрасывают (см. §6.2).

### 6.8 Потеря и восстановление связи

Полное решение — [ADR-123](./arch_decisions/adr-123-connection-state-and-offline-ux.md); здесь только
то, как это связано с циклом обработки.

- **Гейт входа** (`authPhase`): `checking | authenticated | guest | unreachable`. Сетевой сбой/таймаут
  `GET /auth/status` — это `unreachable` («Сервер недоступен» + «Повторить»), **не** `guest`: форма
  входа не показывается, возможности сервера (managed/OIDC) берутся из кэша.
- **Фаза связи** (`transportStore.phase`): `connecting | online | reconnecting | offline`;
  транспорт запускается по `authPhase === 'authenticated'`.
- **Индикация:** потери/восстановления тостами **не** сопровождаются; при любой не-`online` фазе
  (включая залипший первичный `connecting`) дольше 15 с показывается баннер с «Повторить» и
  «Обновить страницу», исчезающий сам при `online`; при `versionMismatch` баннер подавляется
  (несовместимая модель сообщений — отдельный error-тост). Гибридная индикация
  взаимоисключающая: при `phase !== 'online'` inline `HybridOfflineBanner` скрыт (виден только
  `ConnectionStatus`), при `phase === 'online'` и гибридном offline — виден `HybridOfflineBanner`.
- **Дедлайны:** дефолтный таймаут 15 с — только для `GET`/`HEAD`; `POST`/`PUT`/`PATCH`/`DELETE`
  без явного `timeoutMs` не обрываются (долгие мутации), явные таймауты — у `/auth/status`,
  `/meta`, `/health`, аналитики и `maintenance`.
- **Probe сессии:** раз в 15 с, пока баннер виден, — `GET /auth/status`; ответ
  `authenticated: false` — реальное истечение сессии (тост + переход в `guest`), сетевая ошибка —
  ничего не меняет.
- **Догон — без изменений:** после реконнекта клиент подключается с `since` (ADR-118 §6) и получает
  пропущенные события из журнала; потеря связи не создаёт нового канала и не меняет контракт событий.
  Журнал живёт в памяти процесса и **рестарт инстанса его не переживает** — поэтому реконнект
  дополнительно читает снимок сессии (`GET /sessions/:id` → `restoreLiveTurnFromSession`) для
  активной chat-вкладки, а потерянные дельты лечатся тем же снимком с троттлингом (§6.4).
- **PWA-обновление** откладывается, пока гейт не `authenticated` или фаза не `online`, — страница не
  перезагружается в разрыв; отложенное обновление пересчитывается при смене `phase`/`authPhase` и
  применяется сразу после восстановления связи.

## 7. Справочник событий

Канал по умолчанию — канал сессии (`EventBus.publish(sessionId, …)`); `message.accepted` и
`message.enqueued` — **адресные** (`recipient`): у `message.accepted` — отправитель, у
`message.enqueued` — отправитель сообщения, а если его нет (уведомление о завершении фоновой
работы) — владелец сессии (`owner_id ?? user_id`; в standalone это `local`). Владельца
определить не удалось — `message.enqueued` **не публикуется** (fail-closed: снимок содержит
текст, утечка в общий канал сессии недопустима — сообщение появится по `message.delivered`).
В standalone пользователь один, поэтому событие видно всем локальным клиентам — известное
ограничение ADR-118.

| Событие | Канал / адресат | Payload (`data`) | Когда публикуется | Реакция UI |
|---|---|---|---|---|
| `message.accepted` | адресно | `messageId`, `mode` (`queue`/`steer`/`interrupt`), `position` | Приём сообщения в очередь/инъекцию (только `role: user`) | `queue` — строка очереди по id; `steer`/`interrupt` — сверка очереди с сервером |
| `message.enqueued` | адресно | `messageId`, `delivery` (`queue`/`steer`), `position`, `message` — **снимок** сообщения (`id`/`role`/`author?`/`content`/`parts?`/`metadata?`/`created_at`; **без `ord`**, уже обфусцирован) | Постановка сообщения в очередь/очередь вмешательств (ровно один раз на сообщение; при отказе постановки события нет) | `delivery: 'steer'` — вклинивание в ленте сразу, обычной репликой без пометок (дедуп по `id`); `message.delivered` затем примиряет его (`ord`/`turn_id`). `delivery: 'queue'` — только панель очереди, в ленте не показывается |
| `queue.state` | канал сессии | `pendingCount`, `steerCount`, `items?` (`{id, status}`) | Постановка/извлечение, старт хода, отмена, reorder, возврат сообщений | Счётчики и статусы элементов; панель очереди |
| `queue.returned` | канал сессии | `count`, `ids` (id **элементов очереди**), `mode` (`all`/`id`) — без текста и вложений | `POST /queue/:sessionId/return` — сообщения извлечены из очереди и вернулись в поле ввода | Факт возврата (счётчики — из `queue.state`); текст в событие не едет (он в HTTP-ответе) |
| `queue.cleared` | канал сессии | `count` — без текста | `POST /queue/:sessionId/clear` — очередь очищена | Факт очистки; строки панели сверяются по `queue.state` |
| `queue.steered` | канал сессии | `id` — без текста | `POST /queue/:sessionId/steer` — сообщение перенесено «в разрыв» (`steerInbox`) | Факт переноса; снимок реплики — в адресном `message.enqueued` |
| `message.delivered` | канал сессии | `messageId`, `ord`, `role`, `author?`, `principal?`, `turnId?` (ход сообщения — аддитивно) | Материализация записи в истории (в т. ч. применённая инъекция) | Известное сообщение обновляется (`ord`/`role`/автор/`turn_id`), пометка «в очереди» снимается; иначе точечная догрузка |
| `message.deleted` | канал сессии | `message_id` | Удаление сообщения из истории (`DELETE /messages/:sessionId/:messageId`, batch `action: 'delete'`, возврат сообщений из очереди `POST /queue/:sessionId/return`) — одно событие на реально удалённое сообщение (404 и remote-ветка — без события) | Клиенты убирают сообщение из ленты и live-части по `id` |
| `message.updated` | канал сессии | `message_id`, `pinned?`, `disabled?` | Состояние сообщения изменилось: pin/toggle, batch, retry (сообщения от точки повтора отключаются) | Патч `pinned`/`disabled` по `id` (live-части не трогаются) |
| `message.mentioned` | канал сессии | `message_id`, `user_ids`, `session_id` | Сообщение адресовано пользователю (`@user`, ADR-126 §2); ход **не** создаётся | Уведомление и бейдж у упомянутых; self-mention исключён |
| `session.messages.cleared` | канал сессии | `session_id` | `POST /sessions/:id/clear` — история очищена, остались только закреплённые; следом `queue.state {0,0}` | Перечитать снимок истории (`setMessages` авторитетно) и сбросить очередь |
| `session.messages.merged` | канал сессии | `messages` (добавленные сообщения; может отсутствовать) | Сообщения скопированы из другой сессии (`POST /sessions/:id/messages/merge`) | Свести добавленные сообщения; без payload — перечитать историю |
| `plan.updated` | **канал проекта** `project:<id>` (ADR-162) | `project_id`, `version` | Тул `plan_write` (или HTTP-операция плана) изменил план проекта | Коалесинг проектных сигналов (окно 200 мс на проект, `project-signals.ts`): перечитывание детали проекта |
| `project.updated` / `project.deleted` | **канал проекта** `project:<id>` (ADR-162; в гибриде `remote:project:<id>`) | `project_id`, `kind` | `PUT`/`DELETE /projects/:id` (удаление — до удаления, пока канал ещё адресуем), тулы журнала/инвариантов/репозиториев/проекта, архивация | Коалесинг проектных сигналов (окно 200 мс на проект, минимальная работа по `kind`, single-flight перечитываний); при удалении — убрать проект, его сессии, чат-табы и ленты |
| `fs.changed` | **канал проекта** `project:<id>` у сессии проекта, иначе канал сессии (`project_id: null`) (ADR-162) | `project_id`, `scope`, `paths?`, `op?`, `from?`, `to?`, `source?`, `session_id?` (`session_id` — у session-scoped HTTP-мутации: `/api/v2/fs/*` с `session_id`, ADR-114) | Мутирующий тул ядра или HTTP-FS (`source: 'http'`: write/upload/mkdir/delete/move; с `session_id`, если мутация шла в рабочем каталоге сессии) | Debounce-refresh дерева Files, открытых редакторов и Git-вкладки; `session_id` — адресация live-хвоста «Файлы сессии» (`sessionFilesStore`) |
| `stream.start` | канал сессии | `stream_id`, `agent_role`, `provider`, `model`, `metadata?` для системных | Сообщение взято в работу (первая попытка) | Открывает/дополняет ход, снимает ретрай и плашку ошибки |
| `turn.started` | канал сессии | `turnId`, `messageId` (реплика) | Начало хода | Границы хода, сброс `stream.retry`/финальной ошибки |
| `turn.finished` | канал сессии | `turnId`, `status` (`completed`/`cancelled`/`error`/`stopped`) | Терминальный статус хода | Закрывает ход и оставшиеся `streaming`-сегменты **этого** хода, снимает полосу подтверждений |
| `step.started` | канал сессии | `turnId`, `stepIndex`, `messageId` | Перед вызовом LLM (сообщение шага уже создано) | Создаёт/адресует assistant-сообщение шага, закрывает предыдущие сегменты хода |
| `step.finished` | канал сессии | `turnId`, `stepIndex`, `messageId`, `status` (`streaming`/`completed`/`cancelled`/`error`), `usage?`, `provider?`, `model?`, `costUsd?`, `costCurrency?`, `agentRole?`, `attachments?`, `debugInfo?`, `timings?`, `ord?` (`ord` сохранённой записи шага, ADR-118 §2), `discard?` (`true` — содержимое шага в историю **не** попало, ADR-119) | Ответ LLM получен, сообщение шага закрыто | Терминальный статус сразу + статистика шага; затем `mergeHistory`. `ord` сообщает место шага в истории сразу — без него шаг живёт без ключа порядка до конца хода, и материализованное внутри хода сообщение (вклинивание) встаёт выше шагов, записанных раньше него. `discard: true` — сегмент шага и его live-части удаляются (шага в истории нет) |
| `step.tools.started` | канал сессии | `turnId`, `stepIndex`, `messageId`, `callIds` | Перед исполнением вызовов шага (ровно один раз) | `toolsRunning` → строка «Выполняется инструмент…» |
| `step.tools.finished` | канал сессии | те же поля | После записи `metadata.tool_results` (в т. ч. отмена/deny/шаг-лимит) | `toolsRunning: false` |
| `part.delta` | канал сессии | `messageId`, `partId`, `field` (`text`/`raw`), `delta` | Поток текста от провайдера | Upsert части, первый контент поднимает `contentStarted` |
| `part.updated` | канал сессии | `messageId`, `partId`, `part` | Reasoning целиком; часть вызова инструмента | Upsert части (reasoning/карточка вызова) |
| `tool_call.started` | канал сессии | `stream_id`, `session_id`, `call_id`, `name`, `arguments`, `iteration`, `parent_call_id?` | В момент **фактического старта** вызова (обёртка исполнения; в т. ч. вызовы саб-агента). Для неисполняемых вызовов (`short-circuit`/`deny`/отказ в подтверждении) — в фазе фиксации, парой к `tool_call.result` | Карточка вызова в live-части: `queued` → `running` |
| `tool_call.result` | канал сессии | `stream_id`, `session_id`, `call_id`, `name`, `result`, `iteration` | Как только готов исход **этого** вызова (в т. ч. ошибки/отказ политики), не дожидаясь остальных вызовов батча | Результат в карточке |
| `tool_call.progress` | канал сессии (у вызовов саб-агента — **оба** канала: родительский с `parent_call_id`, канал ребёнка без него) | `stream_id`, `session_id`, `call_id`, `name`, `iteration`, `elapsed_ms`, `parent_call_id?` | Вызов **ещё исполняется**: обёртка исполнения публикует кадр раз в `TOOL_PROGRESS_INTERVAL_MS` (20 с) — heartbeat длительности, а не исход | Ничего в ленте не меняет: только продлевает живость хода (обработчика у клиента нет). Существует ради легальной тишины foreground-инструмента (до 10 минут, `TIMEOUT_FG_MAX_SEC`) |
| `turnheartbeat` | канал сессии (у хода ребёнка — канал ребёнка, `turn_id` = id ребёнка) | `stream_id`, `session_id`, `turn_id?` | Сервер подтверждает «ход жив» раз в `TURN_HEARTBEAT_INTERVAL_MS` (20 с) и **только при тишине** в канале (`EventBus.lastPublishAt`); предел жизни — `TURN_HEARTBEAT_MAX_MS` (60 мин) | Ничего в ленте не меняет: только продлевает живость хода (обработчика нет). Существует ради молчащего вызова модели |
| `tool_call.loop` | канал сессии | `stream_id`, `session_id`, `iteration`, `total_tool_calls` | Конец итерации инструментов | Диагностика/прогресс |
| `stream.retry` | канал сессии | `stream_id`, `attempt`, `max_retries`, `retry_in`, `error` | Recoverable-ошибка, перед backoff | Плашка «Повтор N/M» у реплики |
| `stream.error` | канал сессии | `stream_id`, `error`, `error_type`, `retry_count`, `can_retry`, `message_id` (аддитивно — id user-реплики этого хода), `turn_id?` (аддитивно — id хода; снимается до очистки `current_stream`) | Терминальная ошибка (или отмена повторов) | Тост + плашка ошибки, закрытие хода |
| `stream.cancelled` | канал сессии | `stream_id`, `content`, `status` | «Стоп» (ровно одно событие на отмену) | Закрывает живое сообщение/ход, снимает подтверждения |
| `queue.stalled` | канал сессии | `pending_count` | Очередь осталась после выхода процессора | Панель «обработка остановлена» |
| `steer.dropped` | канал сессии | `reason` (`limit`/`aborted`/`turn_ended`), `code?`, `limit?`, `dropped_count`, `error`, `i18n` | Лимит инъекций, «Стоп», конец хода | Тост, сообщение не применено (или возвращено в очередь) |
| `permission.asked` / `permission.replied` / `permission.hold` | канал сессии | `approval_id`, `tool`, `principal`, `turn_id`, `digest`, `reason?`, `preview?`, `save?`, `commands?`, `saveDirectories?`, `trigger?` | Инструмент требует подтверждения / ответ / «остановить таймер» | Полоса подтверждения над композером (`save` — паттерны сессионного shell-гранта, `commands` — исполняемые сегменты команды, `saveDirectories` — каталоги гранта, `trigger` — структурная причина ask'а; поля аддитивные, формат — [API_V2.md](./API_V2.md) §3.1) |
| `user_question.asked` / `answered` / `cancelled` | канал сессии | `question_id`, `questions[]`, `created_at`, `expires_at?`, `turn_id?`, `tool_call_id?`, `agent_role?` | Агент задал вопрос (ADR-112) | Док вопроса, тост, непрочитанное |
| `question.asked` | канал сессии | `message`, `agent_role`, `pending_count` | Очередь «зависла» после хода (legacy-смысл, не ADR-112) | Панель ожидания |
| `message.added` | канал сессии | `id`, `message_index`, `role`, усечённый `content` (до 500 символов), `model`, `provider`, `agent_role`, `reasoning`, `tool_calls`, `metadata` | Пока публикуется (остаток ADR-118, совместимость) | Совместимость; новая реализация опирается на `message.delivered` + `part.*` |
| `context.summarization_applied` | канал сессии | `reason` (`auto`/`manual`/`overflow`), `mode` (`summarization`/`compaction`), `covered_indices`, `keep_from`, `usage?` (расход вызова сжатия), `context_tokens?`, `context_limit?`, `insufficient?`, `phase?` (`mid_turn`) | Сжатие применилось (ADR-119/ADR-128) | Снять плашку ожидания и перечитать историю последней страницей |
| `context.summarization_failed` | канал сессии | `reason` (`validation`/`output_limit`/`no_coverage`/`overflow`/`error`), `message`, `mode`, `phase?` | Сжатие провалилось (служебный шаг закрывается `discard`, §8.36) | Снять плашку ожидания и показать предупреждение с текстом `message`; для `reason: 'output_limit'` — отдельная подсказка с действием (§8.36) |
| `child.*` / `process.*` | канал сессии-владельца | `child_session_id`, `process_id`, `state`, `background_run_id`, `description`… | Фоновые прогоны (ADR-111/ADR-113) | Вкладка «Процессы», тосты, системный блок результата |

> **Дочерняя сессия (саб-агент).** `turn.started`, `turn.finished`, `step.started`, `step.finished`,
> `part.delta`, `part.updated` и `stream.ended` публикуются и в канал **ребёнка** (`turnId` = id
> дочерней сессии, `stepIndex` = номер итерации, `messageId` — id своего assistant-сообщения шага),
> поэтому открытая дочерняя вкладка показывает живой ход так же, как основная. Отличия:
> `step.tools.started`/`step.tools.finished` у ребёнка **не публикуются** (карточка вызова приходит
> `part.updated` с `toolCallPart`, результаты — с сообщением шага). `tool_call.started`/`tool_call.result`
> идут в **оба** канала: в родительский — с `parent_call_id` (парт `task`), в канал ребёнка — без него
> (обычная карточка вкладки саб-агента); `subagent.progress`/`subagent.retry` — в канал **родителя**.
> Heartbeat'ы живости (ADR-118 §5): `tool_call.progress` — в оба канала (то же правило про
> `parent_call_id`), `turnheartbeat` — в канал **ребёнка** (`turn_id` = id ребёнка): открытая вкладка
> саб-агента живёт по тем же правилам, что основной чат, и её индикатор горит на легальных паузах.
> Ввод ребёнку **от родительского агента** (тул `task`, `delivery: steer|queue` — мимо HTTP-роута)
> материализуется его `message.delivered`, лимит инъекций — его `steer.dropped`. Ввод **от человека**
> в дочернюю сессию запрещён: `POST /sessions/<child>/prompt` → `403 SUBAGENT_INPUT_BLOCKED` (до
> любой записи), WS-кадр `send_message` → кадр `error` с тем же кодом, `POST /queue/<child>/steer` →
> тот же 403.

Удалённые без dual-emit (ядро их **не** публикует): `stream.chunk`, `stream.usage`, `stream.done`,
`stream.interrupted`, `message.injected`, `message.queued`. UI принимает кадры старого протокола как
совместимость со старым ядром (гибрид с другой версией). Гейт `messageModel`: клиент сверяет
`GET /api/v2/meta` до подключения, несовпадение — **fail-closed** (WS close `1008`, SSE `426`).

Догон: событие получает `eventSeq` (глобальный, монотонный в пределах **процесса** инстанса) и попадает в журнал
сессии (кольцевой буфер 200 событий, до 100 сессий). Клиент передаёт `since`/`Last-Event-ID` =
максимум применённых номеров; сервер отдаёт журнал строго после него. После рестарта инстанса
нумерация начинается заново: клиенты, дедуплицирующие по `eventSeq`, обязаны сбрасывать курсор при
смене `startedAt` (`GET /health`), иначе кадры новой нумерации отбрасываются как дубли.

## 8. Сценарии

### 8.1 Обычный ход (без инструментов)

1. Композер → `POST /prompt` → `202`; в ленте реплика (или строка очереди, если ход уже шёл).
2. `message.accepted` (строка очереди), `queue.state`. Порядок между HTTP-ответом и событием не
   гарантирован — клиент схлопывает строку по `messageId`.
3. Сообщение взято в работу: `message.delivered` (`ord`) → `stream.start` (`stream_id`) →
   `turn.started` → `step.started` (шаг 0).
4. Чанки → `part.delta`; появление пузыря ответа хода в ленте (assistant-сообщение с `turn_id`
   хода) переносит индикатор из реплики в шапку сегмента — не дожидаясь первого текста.
5. Ответ без вызовов инструментов: цикл завершается, и **финализация** публикует единственный
   `step.finished` (шаг 0) и `turn.finished completed` — то же сообщение шага становится финалом
   хода (смена статуса, без второй записи).
6. `queue.state` после извлечения сообщения из очереди.

Пользователь: плашка «обработка» → печатающийся текст → финальный текст и статистика; ничего лишнего.

### 8.2 Ход с инструментами

1. `step.started` → текст/вызовы → `step.finished completed`.
2. `step.tools.started` → строка «Выполняется инструмент…».
3. `tool_call.started`/`tool_call.result` → карточка вызова с результатом.
4. `step.tools.finished` → строка возвращается к «Выполняется…».
5. `step.started` следующего шага (текст ответа) → `step.finished` → `turn.finished`.

Пользователь: текст шага, карточки инструментов в **своём** шаге, затем ответ; карточки не
дублируются в конце хода.

**Вызовы одного assistant-сообщения исполняются параллельно (ADR-127).** Цикл шага разбит на три
фазы: подготовка (последовательно, порядок вызовов модели) → исполнение (параллельно) → фиксация
(последовательно, порядок вызовов модели). Поэтому:

- `tool_call.started` публикуется в момент **фактического старта** вызова (обёртка исполнения),
  `tool_call.result` — как только готов исход **этого** вызова (после IPI-обёртки и lazy-инструкций).
  Быстрый вызов не ждёт медленного соседа по батчу: `plan_write` рядом с `task` показывает свой
  результат сразу, а не через минуты работы саб-агента;
- до `tool_call.started` карточка вызова — **`queued`**: вызов уже есть в сообщении шага (аргументы
  пришли), но старт не пришёл — он за барьером, ждёт подтверждения или медленного соседа по батчу.
  UI **не показывает спиннер и не считает длительность** до `started` (подпись «ожидает запуска»,
  `chat.tool.queued`): иначе карточка врала бы про исполнение; переход `queued → running` делает
  `tool_call.started` (часть патчится точечно, уже пришедшие `result`/`subagent.progress` не теряются);
- поэтому порядок событий **не совпадает** с порядком записи в историю: `result` приходит по мере
  готовности вызовов, а `metadata.tool_results` и tool-сообщения — в порядке вызовов модели;
- `tool_call.started` всех вызовов батча предшествует `tool_call.result` любого из них —
  карточки появляются одновременно и закрываются каждая своей готовностью;
- вызов, меняющий режим или проект (`plan_enter`/`plan_exit`/`project_*`), образует **барьер**:
  его сегмент фиксируется до подготовки следующего, поэтому следующие вызовы видят новое
  состояние;
- вызовы, которые не исполняются (`short-circuit` — doom-loop/шаг-лимит/кривой аргумент, `deny`,
  отказ в подтверждении), получают **событийную пару в фазе фиксации**: «старт» у них фиктивный,
  но без пары UI оставил бы карточку без результата;
- ошибка одного вызова не роняет остальные и не прерывает шаг.

Подтверждения прав в одном шаге висят **одновременно** (`permission.asked` для всех `ask`-вызовов
разом); отказ по любому из них гасит остальные ожидания той же сессии (ход не ждёт ответов на
вопросы, на которые пользователь уже отказал) — сервер публикует `permission.replied` с признаком
`cascaded`, UI снимает карточку.

**Карточка вызова остаётся в истории шага.** В ленте (и после reload) шаг хранит раскрывающуюся
карточку вызова — параметры и результат; источник после перезагрузки — DTO `tool_calls` (ядро
отдаёт его из `metadata.tool_results`). Assistant-шаг с непустым `metadata.tool_results` видим
**даже при legacy-маркере `tool_chain`** (старые записи/сборки ядра): правило UI
(`isVisibleMessage`) не скрывает носитель карточек, а миграция
`migrations.message-stream-v2-visible-steps` снимает устаревший маркер. Служебные `role: 'tool'`
по-прежнему скрыты — их визуальное представление в карточках шага. Это же касается тула `question`
(ADR-112): вопрос — обычный вызов инструмента, в карточке видны вопросы/варианты и ответы
пользователя.

### 8.3 Многошаговый ход

Каждый шаг — отдельное assistant-сообщение (`stepIndex` 0,1,2…), все с одним `turn_id`.
`MessageList` склеивает их в один блок (`turn-block`), шапка — только у первого сегмента; между
сегментами тонкие разделители. Финальное сообщение несёт текст **последнего** шага, `usage` —
расход **своего** (последнего) вызова; сумма usage сообщений (+ aux) = счётчики сессии.

### 8.4 Reload во время длинного инструмента

```mermaid
sequenceDiagram
  autonumber
  participant U as Пользователь
  participant CT as ChatTab
  participant API as API v2
  participant TC as Транспорт
  participant S as chatStore

  U->>CT: перезагрузка страницы
  CT->>API: GET /sessions/:id/messages
  API-->>CT: история, шаг 0 completed, шаг 1 может отсутствовать
  CT->>S: setMessages и restoreLiveTurnFromHistory
  CT->>API: GET /sessions/:id
  API-->>CT: current_stream stream_id и turn_id, activity busy
  CT->>S: restoreLiveTurnFromSession, contentStarted по истории
  S-->>U: строка «Выполняется…» в конце блока хода
  TC->>S: tool_call.result и step.finished шага 1
  S-->>U: карточка с результатом, текст шага
```

Пользователь: не пустая лента, а блок хода с уже полученным текстом и точками в шапке последнего сегмента.
`toolsRunning` восстанавливается: незавершённые вызовы шага сеются из истории (`seedInFlightToolParts`),
поэтому видны карточки выполняющихся инструментов; пришедший позже `tool_call.result` заполняет их, а
исторические результаты сводятся из скрытых `tool`-сообщений.

### 8.5 Автоповтор провайдера (recoverable ошибка)

1. LLM-вызов падает с recoverable типом (`isLlmErrorRecoverable`).
2. `Session.retry` записывается под локом (`attempt`, `maxRetries` = `LLM_MAX_ATTEMPTS` = 3,
   `retryAt`), публикуется `stream.retry` (`retry_in` — 5 с / 15 с / 30 с по попыткам 1–3).
3. UI: жёлтый баннер «Повтор N/M через X с» **над композером** (`RetryBanner`) — не привязан к
   ленте, поэтому виден и до первого чанка, и после начала ответа, и при повторах (каждая попытка
   открывает новый ход — прежний якорь в ленте на этом терялся). Остаток считается от дедлайна
   `retry_at`; дедлайн прошёл — «Повтор выполняется…» без числа. При `activity.retry` после reload —
   тот же баннер (дедлайн из durable-состояния).
4. Новая попытка: `retry` снимается, ход остаётся `busy`; успех → обычный финал, исчерпание
   попыток → `stream.error` (`can_retry: false`) и терминальный статус.

Кнопки: «Повторить сейчас» (`retry-now` — будит backoff), «Отменить» (`cancel-retry` —
извлечение из очереди + `stream.error`).

### 8.6 «Стоп»

1. `POST /sessions/:id/abort` → `200 {status:'aborted'}`; персистентный `cancelRequested`.
2. Graceful-отмена: оркестратор публикует `stream.cancelled`, сохраняет частичный ответ
   (`status: 'cancelled'`), `step.finished cancelled`, `turn.finished cancelled`.
3. `QueueProcessor._handleStopRequest`: **очередь сохраняется целиком** (решение владельца
   2026-11-01: «Стоп» останавливает только активный ход — обычные сообщения, уведомления фоновых
   прогонов и возвращённые из `steerInbox` реплики не теряются), `blocked`/`currentStream`/`retry`/
   флаг снимаются, `queue.state` (счётчики — по фактической очереди); `stream.cancelled` — только
   если graceful-ветка его не опубликовала. Автозапуска обработки нет: очередь продолжает
   `POST /queue/:sessionId/resume` (или новая постановка сообщения, которая поднимает процессор и
   подхватывает сохранённую очередь).
4. Неприменённые инъекции возвращаются в очередь: `dropSteerInjections({reason:'aborted'})` →
   сообщения попадают в `pendingMessages` (`queue.state`, автостарта нет — ход остановил
   пользователь), `steer.dropped reason: aborted` публикуется только по фактически потерянным
   (переполнение очереди). Фоновые прогоны (фоновые саб-агенты и процессы) **не** останавливаются —
   «Стоп» прерывает только активный ход (решение 2026-10-31, ADR-111 §detach п. 10); их
   останавливают явно (`POST /processes/:id/stop`, «Стоп» дочерней сессии). Блокирующий `task`
   останавливается сам: abort сигнала тула → `run-cycle` → `finishAborted`.

Пользователь: ответ помечен «Остановлено», индикаторы гаснут, композер снова готов к прямой отправке.

### 8.7 Шаг-лимит

1. `toolIteration + 1 >= maxSteps` → шаг идёт с `toolChoice: 'none'` и инструкцией «только текст».
2. Если провайдер всё же вернул вызовы — они **не исполняются**, модель получает парные
   `tool.disabled_by_step_limit` (пары `assistant(tool_calls) → tool` не рвутся).
3. `step.finished` закрывает шаг; финализация **дополняет** его запись (`keepContent`), ставит
   `metadata.step_limit_reached = true` и, при пустом ответе, текст `session.steps_limit`.
4. `turn.finished stopped`.

Пользователь: один сегмент с отчётом, без дубля «шаг + финал».

### 8.8 `steer` (вмешательство в ход)

1. `POST /prompt {mode:'steer'}` (или `mode:'interrupt'`) при активном ходе → сообщение в
   `steerInbox`, `202 {position: null}`; `message.accepted` (`mode: steer`/`interrupt`),
   `queue.state` (`steerCount`).
2. Оркестратор вычитывает `steerInbox` на **границе шага** (`applySteerInjections`): сообщение
   персистится, приходит `message.delivered` (с `ord`), лимит — 5 на ход; внутри шага инъекция не
   действует.
3. `interrupt` дополнительно обрывает текущую генерацию: частичный ответ сохраняется сообщением
   шага (`cancelled`), ход продолжается.
4. «Стоп» снимает неприменённые инъекции, возвращая их в очередь (очередь при этом сохраняется —
   «Стоп» не затирает ни обычные сообщения, ни уведомления фона).

Пользователь: реплика появляется в ленте с бейджем вмешательства (или прерывания), ответ
продолжается в том же блоке хода; прочие участники видят её с автором.

Реплика, отправленная «в разрыв» из **обычной очереди** (`POST /queue/:sessionId/steer`),
переносится в ход **атомарно** (под одним локом сессии): проверка лимита → снятие из
`pendingMessages` и его user-копии из истории → постановка в `steerInbox`. Поэтому к моменту
публикации `message.enqueued` (снимок реплики — рендер в ленте) сообщения уже нет ни в очереди, ни
в истории — иначе клиент увидел бы реплику дважды («вернулась в очередь») и удалил её из ленты. При
отказе по лимиту (429) очередь и история не тронуты, событий приёма нет; повторный steer того же
`id` → `404` (сообщение уже в очереди инъекций).

### 8.9 Уведомление о фоновом процессе

1. Фоновый прогон завершился → ядро формирует user-сообщение с `metadata.type =
   'background_run_result'` и конвертом для модели (`<process …>`/`<subagent …>`).
2. Сообщение ставится в очередь (`requeueMessages`/доставка), публикуется `queue.state`; при старте
   хода — обычные `message.delivered`/`stream.start`.
3. UI рисует **системный блок** (`Notice` вариант `process`) с карточкой результата, а не
   user-пузырь; ход, разорванный таким уведомлением, даёт вторую группу с тем же `turn_id` без
   повторной шапки.
4. «Стоп» такие сообщения не удаляет — они ждут следующего хода.
5. Доставка — приоритетная и единая для **процессов и фоновых саб-агентов** (один шов
   `createBackgroundParentNotifier`, `engine/background/notify-parent.ts`): при активном ходе — в
   `steerInbox` (`enqueueSteerMessage`, применяется на границе шага); при отсутствии хода или
   исчерпании лимита инъекций (`MAX_STEER_INJECTIONS_PER_TURN = 5`) — в **начало** `pendingMessages`
   (`enqueueUserMessage(..., { atFront: true })`): это результат уже выполненной работы, он не ждёт
   очередь реплик человека. Синхронный `task` не затронут (его результат — обычный
   `tool`-результат в ходе).

### 8.10 Открытие сессии посреди хода

1. Загрузка истории (`GET /messages`) → восстановление хода по `streaming`-сообщению.
2. `GET /sessions/:id` → `current_stream`/`activity`/`status.blocked` → `turnId`, `streamId`,
   `contentStarted`, при `retry` — плашка повтора.
3. `pending_messages` → строки очереди (первый элемент, совпадающий со стартом, не дублируется).
4. Дальнейшие события доезжают штатно; `since` при реконнекте закрывает разрыв журналом.

Пользователь: видит текущий ход, актуальную очередь и корректный индикатор без «пустой ленты».

### 8.11 Открытие сессии, где идёт ответ другому участнику (shared project)

```mermaid
sequenceDiagram
  autonumber
  actor V as Участник VIEWER
  participant C as Вкладка
  participant API as API v2
  participant B as Шина сессии

  V->>C: открыть сессию проекта
  C->>API: GET /sessions/:id/messages
  API-->>C: история, у шага 1 статус streaming
  C->>API: GET /sessions/:id
  API-->>C: activity busy, current_stream turn_id
  Note over C: восстановление хода по истории
  B-->>C: turn.started, step.started, part.delta
  V->>API: POST /sessions/:id/abort либо steer
  API-->>V: 403 FORBIDDEN
```

1. История и `activity` доступны любому, кто видит сессию (владелец, участник проекта любой роли,
   `LEAD`/`ADMIN`) — `GET`/`HEAD` это уровень `read`.
2. Live-события получает **подписанный** клиент: подписка строится при подключении по списку
   **видимых** сессий — свои сессии **плюс** сессии всех проектов, где у пользователя есть
   роль доступа (владелец, участник, грант по группе, режим «всем пользователям»), плюс
   дочерние и созданные через роуты (`session.created`, `child.*`). Шов —
   `packages/backend/src/events/visible-session-ids.ts` (`resolveVisibleProjectIds`/
   `listVisibleSessions`): **тот же** список считает и список сессий
   (`routes/sessions.ts` → `resolveMemberProjectIds`), и подписки хаба (`events/hub.ts` →
   `registerClient`), поэтому видимость сессий и проектов не расходится. **Цена** — один
   `projectStore.list(viewer)` на подключение (WS/SSE); выборка лёгкая, без истории сообщений.
   Фильтра по роли на шине нет: подписанный `VIEWER` видит поток так же, как `EDITOR`.
   В managed backend ограничение подписки «только по владельцу» снято (PROP-133 §6): сессия
   **чужого** владельца в shared-проекте, видимом пользователю, live-событиями приходит.
   Standalone-core подписка остаётся по владельцу (пользователь один).
3. Права разводит граница: `accessKindOf` (`GET`/`HEAD` → `read`, остальное → `write`). `VIEWER`
   читает, но «Стоп», steer, правки сообщений и очереди получают `403 FORBIDDEN`; `EDITOR`/`OWNER`
   (а также `LEAD`/`ADMIN`) — разрешены.
4. **GAP:** UI чата пока не скрывает «Стоп»/steer по роли — `VIEWER` видит кнопки и получает `403`
   (в отличие от «Пайплайнов», где `canEditProjectContent` гасит действия). Сервер при этом
   корректен.

Код: `packages/core/src/server/session-access-guard.ts`, `packages/backend/src/events/hub.ts`,
`packages/backend/src/events/visible-session-ids.ts`.

### 8.12 Открытие дочерней сессии во время работы (blocking и detached)

```mermaid
sequenceDiagram
  autonumber
  participant R as run-cycle
  participant S as Дочерняя сессия
  participant BC as Шина ребёнка
  participant BP as Шина родителя

  R->>S: currentStream turnId = id ребёнка
  R->>BC: turn.started turnId, messageId реплики
  loop шаги
    R->>BC: step.started stepIndex, messageId
    R->>BC: part.delta и part.updated
    R->>BP: subagent.progress дельта
    R->>BC: step.finished status, usage, model
  end
  R->>BC: turn.finished completed
  R->>BC: stream.ended
  R->>BP: child.message.added и child.completed
```

1. Пока прогон идёт, у ребёнка стоит `currentStream` (`turnId` = id ребёнка, `agentRole` =
   тип саб-агента) — открытая вкладка ребёнка видит индикатор и восстанавливает ход после reload
   (§6.4). Маркер снимается только своим `streamId`.
2. События шага: `turn.started` → `step.started` → `part.delta` (текст, без троттлинга) /
   `part.updated` (reasoning, карточка вызова) → `step.finished` (usage/модель/стоимость шага) →
   `turn.finished` (терминальный статус) → `stream.ended`. `step.tools.*` у ребёнка нет;
   `tool_call.started`/`tool_call.result` публикуются и в канал ребёнка (без `parent_call_id`),
   поэтому открытая вкладка саб-агента видит live-карточки инструментов.
3. **Detached** (`POST /sessions/:id/background`): прогон получает собственный `streamId`,
   `currentStream` ребёнка переписывается на него, в канал родителя уходит `process.detached` (не
   `process.started`); живой ход ребёнка продолжается как обычно, «Стоп» родителя его больше не
   трогает. Таймаут, вывод и контракт detach — [ADR-145](./arch_decisions/adr-145-background-timeout-output-detach.md).
4. `isReadOnly`: сессия `session_origin: 'subagent'` в UI — только чтение (`isReadOnly = isSubagent ||
   sessionUnavailable`): действия с сообщениями (переключить/закрепить/удалить/повторить), панель
   очереди, полосы подтверждений/вопросов и композер скрыты, внизу — `SubagentResumeBar`
   («Продолжить» после ошибки/отмены). Запрет **продублирован в ядре**: пользовательский ввод в
   дочернюю сессию отклоняется с `403 SUBAGENT_INPUT_BLOCKED` (`POST /sessions/:id/prompt` — любой
   `mode`, WS-кадр `send_message`, `POST /queue/:sessionId/steer`) — до любой записи (история,
   `pendingMessages`, `steerInbox` ребёнка не меняются). Указания в ребёнка доставляет
   **родительский агент** (тул `task`, `delivery: steer|queue`) — этот путь мимо HTTP-роута; отказ
   по типу сессии в гибриде срабатывает **до** форвардинга на удалённый backend.
5. `subagent.progress` (дельты, троттлинг ~300 мс, лимит `SUBAGENT_PROGRESS_MAX_CHARS`) идёт
   **родителю** — в парт `task` по `parent_call_id`; в канал ребёнка он не дублируется.
6. **Снимок живого шага ребёнка.** `run-cycle` пишет `current_stream.live` и для дочерней
   сессии (`setLiveStreamSnapshot(childSessionId, …)`, `streamId` = стрим прогона, `stepIndex` =
   итерация): открытая вкладка саб-агента видит текущий шаг целиком, не дожидаясь дельт.
   Снимается на `step.finished` ребёнка (общий `publishStepFinished`).
7. **Карточка саб-агента в основной сессии.** Синхронный (`background: false`) и фоновый прогоны
   выглядят одинаково: Prompt, reasoning/промежуточный текст (из `subagent.progress`), шаги ребёнка
   (`tool_call.*` с `parent_call_id`) и Response. Пока прогон идёт, источник — **живые данные** части
   `task` (результата ещё нет), после завершения — `result.metadata` (`reasoning_blocks`/
   `intermediate_text_blocks`/`tool_calls`/`final_content`). Иначе у синхронного до завершения был
   виден только Prompt.
8. **История ребёнка — шаговая модель (новые прогоны).** Цикл саб-агента пишет результаты вызовов
   точечно в `metadata.tool_results` сообщения **своего** шага (`persistChildStepToolResults`:
   `withLock` + `updateMessage`, идемпотентно, best-effort, ADR-144) — поэтому в ленте ребёнка
   видны карточки каждого шага, а не только последнего. Финальный отчёт ребёнка агрегатом больше
   не является: в нём текст и reasoning **последней** итерации, без `tool_results` и
   `intermediate_text_blocks` (тексты/размышления прошлых шагов — в их собственных сообщениях).
   `result.metadata` тула `task` по-прежнему несёт сводку прогона (`tool_calls`/`reasoning_blocks`/
   `intermediate_text_blocks`) — на ней живёт карточка саб-агента в родителе (п. 7). Старые записи
   дочерних сессий остаются монолитными: миграция/бэкфилл не выполняются.

Код: `packages/core/src/engine/tools/task/run-cycle.ts`, `task/child-session.ts`,
`task/detachable.ts`.

### 8.13 Steer, попавший на конец хода

1. `POST /prompt {mode:'steer'}` при активном ходе принят (`202 {position: null}`), сообщение лежит
   в `steerInbox`; `message.accepted`, `queue.state` (`steerCount`).
2. Границы шага больше не будет (шаг был финальным) → финализация вызывает
   `dropSteerInjections({reason:'turn_ended'})`: очередь снимается атомарно (`clearSteerInbox`),
   сообщения **возвращаются** в `pendingMessages` (`requeueMessages`: маркеры `steer`/`interrupt`
   снимаются, новый `stream_id`, `queue.state`).
3. Обычное завершение → `requeueSteerMessages(..., {autostart: true})`: поднимается процессор, и
   сообщение становится **новым ходом**. «Стоп» → `autostart: false`: сообщение ждёт в очереди.
4. `steer.dropped` публикуется только по фактически потерянным (переполнение `MAX_PENDING = 5`),
   причины `turn_ended`/`aborted`; возврат в очередь отмечается логом (события нет — UI видит
   `queue.state`).

Пользователь: отправленная «в разрыв» реплика не исчезает — либо сразу начинается новый ход, либо
она стоит строкой в очереди.

Код: `packages/core/src/engine/steering/apply.ts`,
`engine/orchestrator/phases/process-finalize.ts`, `queue/processor.ts`.

### 8.14 Критическая ошибка провайдера (non-recoverable)

1. `classifyLlmError` даёт невосстановимый тип (`auth_error`, `remote_auth_expired`,
   `model_not_found`, `context_length`, `provider_not_found`, …) либо `isLlmErrorRecoverable`
   = `false` — **ретраев нет**,
   `stream.retry` не публикуется.
2. Оркестратор: `step.finished` со статусом `error` (тот же `messageId` шага) → `turn.finished error`;
   `handleLlmFailure` пишет `metadata.last_error` в user-реплику и durable-запись
   `execution_stopped` (`reason:'provider_error'`, §8.16) — причина остаётся видимой модели и
   человеку после reload/resume; **assistant-сообщение об ошибке не создаётся** (решение
   владельца 2026-11-06). Расход неудавшегося вызова учитывается aux-вызовом `source: 'llm-error'`
   (счётчики сессии + роллап `usage` без `messages`, ADR-102), один раз — когда повтора уже не будет.
3. Процессор: сообщение извлекается из очереди, `blocked`/`currentStream`/`retry` снимаются,
   публикуется `stream.error {can_retry: false, error_type, retry_count}`, затем `queue.state`.
4. UI, лента основной сессии: durable-запись `execution_stopped` (§8.16) рисуется `Notice
   variant="error"` — причина видна **навсегда**; assistant-сообщения об ошибке по-прежнему нет.
   Живая плашка `StreamErrorPanel` над композером и тост дополняют её до перезагрузки. Legacy-записи прежней версии (assistant со
   `status: 'error'` / `metadata.status: 'error'`) скрывает предикат `isLlmFailureMessage`
   (`components/chat/messageVisibility.ts`): фильтр применяется в `MessageList` **до** группировки
   по ходу и только для основной сессии (не для дочерней), поэтому скрытый сегмент не оставляет
   пустого блока хода/разделителя. Fallback-ответы с содержательным текстом
   (`session.output_limit`/`session.empty_response`) ошибкой не считаются — видны. Частичный ответ
   до сбоя (`cancelled`/`interrupted`, `metadata.status: 'error'`) остаётся обычным ответом с
   бейджем «Шаг прерван». Зачёркивание в ленте = шаг **исключён из контекста**: `disabled` либо
   assistant с `metadata.status === 'error'` — зачёркивается содержимое шага целиком, вместе с
   карточками инструментов (`isExcludedFromContext` → `data-excluded-from-context`,
   `styles/index.css`); `interrupted` без `error` остаётся в контексте и получает только бейдж.
5. UI, плашка над композером: `StreamErrorPanel` с локализованным текстом (`context_length` —
   «контекстное окно превышено», `auth_error`/legacy `auth` — «ошибка авторизации»,
   `access_denied` (403) — «провайдер закрыл доступ к модели», `provider_disabled`/`model_disabled` —
   соответствующая подсказка, иначе общий + сырой текст в подсказке); действие — **по смыслу
   типа**: «Повторить» для recoverable (`network`/`network_error`/`timeout`/`rate_limit`/
   `server_error`/`access_denied`) и устранимых человеком типов (`auth_error` и пр.),
   «Сжать контекст» для `context_length`, «Настроить лимит вывода» для `output_limit`,
   подсказка без кнопок для `no_user_query`/`validation` (тупики «Повторить» не получают).
   Для `remote_auth_expired`
   (истёкшая серверная сессия гибрида) — заголовок `router.remote_auth_expired` и действие
   «Войти в гибрид заново» (`logout()`), без «Повторить» и сырого текста.
   Тост открытой сессии (`notifyMessage` в `transportStore`) сохраняется.
6. **«Повторить» = resume того же хода, а не повторная отправка реплики.** Кнопка делает
   **один** серверный вызов `POST /api/v2/sessions/:id/recovery/retry` (§5.4, `API_V2.md`) —
   это **тонкий адаптер** единого шва `sessions/continue-work.ts` (`intent:'retry'`; «Продолжить»
   из баннера очереди — тот же шов с `intent:'continue'`, а «Продолжить» дочерней сессии — §8.15),
   своих правил продолжения в роуте нет:
   - ядро читает durable-исход последнего хода (`status.lastTurn`) и, если это ошибка с
     повторяемой причиной (`provider_error`/`internal`/`empty`), берёт **ту же** user-реплику
     (`SessionManager.takeRetryableFailedTurn`: снимает с неё `disabled`, если он был) и запускает
     процессор с `resumeMessage` → `202 {status:'retried'}`;
   - очередь после терминальной ошибки вычищена (п. 3), поэтому продолжается **тот же** ход с
     точки обрыва: реплика уже материализована в истории (Phase 1 дедуплицирует её по
     `metadata.stream_id` — второй реплики не появляется), а сделанные шаги, их tool-результаты и
     durable-запись `execution_stopped` остаются в контексте модели — работа не повторяется;
   - в `pendingMessages` копию реплики **не** кладут: durable-признак идущего хода пишет сам
     процессор в Phase 1 (`status.blocked`/`blockedOwner`, `currentStream`), а дедупликацию
     материализации держит `metadata.stream_id`. Копия в очереди была бы видна как дубль —
     `pending_messages`/`pending_count` в DTO сессии и `queue.state` показывали бы уже
     материализованную реплику всю длину хода (лишняя строка в `QueuePanel`, +1 к бейджу).
     Падение в окне между ответом роута и Phase 1 ничего не теряет: `status.lastTurn.outcome`
     остаётся `error`, и «Повторить» доступен повторно (идемпотентно); возобновление после
     падения процесса берёт реплику из истории (`recoverInterruptedSessions`, fallback по
     `stream_id`);
   - прежняя реализация (отключить упавшую реплику `toggleMessage` + отправить её текст
     `enqueueMessage`) **удалена**: отключённая user-реплика гасит весь свой ход
     (`suppressDisabledTurns`, ADR-039/ADR-070), поэтому модель теряла сделанные шаги и повторяла
     побочные эффекты инструментов (репорт владельца: «прерван после 100+ шагов, а повторяется
     последняя реплика»);
   - `200 {status:'nothing_to_resume'}` — повторять нечего: плашка снимается как устаревшая (локально
     + сквозной серверной меткой `dismiss-error`, см. ниже) + информационный тост. Такой ответ
     возможен, когда причина неповторяема (лимит/отказ) либо у реплики нет `stream_id` **и** очередь
     пуста; при непустой очереди та же ситуация даёт `202 {status:'queued'}` (ветка обычной очереди
     идёт после ветки `retried`). `409 LOCKED` — ход уже идёт (плашка остаётся).
7. **Плашка согласована с durable-исходом последнего хода** (`status.last_turn`) и с
   идентичностью хода, а **не** со временем прихода события. `transportStore` решает в момент
   установки плашки:
   - `stream.error` без `turn_id` (legacy-ядро, «вне ходовые» ошибки — отмена ретрая, сбой
     суммаризации) → плашка ставится, `live: true`;
   - `turn_id` совпал с локальным **живым** ходом → плашка ставится, `live: true` (живой сбой этого
     клиента);
   - `turn_id` есть, локального хода нет, а durable-исход — **ошибка** → плашка ставится,
     `live: false`: клиент получил событие (догон журнала, переоткрытая вкладка с догоном,
     другое устройство, чей стор уже знает об ошибке), а серверная запись подтверждает, что
     последний ход действительно упал — «Повторить» осмыслен (сервер продолжит тот же ход);
   - `turn_id` есть, локального хода нет, durable-исход — не ошибка → **запоздавший догон**
     журнала (ADR-118 §6): плашка **не ставится вовсе**. Времена для этого не годятся: у догона
     «момент прихода» — всегда «сейчас», то есть позже серверной записи, поэтому прежнее сравнение
     `last_turn.at < error.at` воскрешало ошибку уже продолженного хода;
   - чужой **живой** ход (локально идёт другой ход) → плашка не ставится даже при durable `error`:
     прошлый ход упал, человек отправил новое сообщение, догон принёс ошибку прошлого хода —
     красная плашка поверх идущего ответа соврала бы.

   `ChatTab` показывает плашку, если durable говорит ошибку, **или** она живая (`live`), **или**
   durable-записи нет (legacy). Стоящую плашку снимают `session.updated` с не-`error` исходом,
   `turn.started`/`stream.start` (старт продолжения) и `turn.finished` более нового хода. Тост
   события показывается только для свежей/живой ошибки; запоздавшему догону и ошибке чужого хода
   тост не нужен (это событие о прошлом ходе — сам факт остановки человек видит durable-записью
   `execution_stopped` в ленте, ADR-150).
8. **Плашка — проекция двух источников, а не только событие.** `StreamErrorPanel` выводится,
   если выполнено ЛЮБОЕ из:
   - **(A) живая ошибка** этого клиента (`finalErrorBySession`, включая `live: true`) — как
     раньше: у неё есть текст провайдера и LLM-тип, отсюда локализованный заголовок, сырая
     подсказка и (для `remote_auth_expired`) повторный вход в гибрид;
   - **(B) durable-ошибка** — `status.last_turn.outcome === 'error'`, а причина **повторяема**
     (`provider_error`/`internal`/`empty`; паритет поля `resumable` в
     `packages/ui/src/lib/stopReason.ts` и серверного `RESUMABLE_TURN_ERROR_REASONS` в
     `sessions/manager.ts`). Это закрывает клиента, до которого событие не дошло вовсе (свежая
     вкладка, другое устройство без догона журнала): «Повторить» доступен на любом устройстве, а
     не только там, где пришёл `stream.error`. Дублирования нет — если есть (A), показывается она
     (у durable-проекции нет ни текста провайдера, ни LLM-типа ошибки, только причина).

   Пока ход идёт, durable-плашки (B) **нет**: признак — локальный живой ход
   (`turnBySession[sid].status === 'streaming'`) либо серверная активность `busy`/`retry`
   (`activity.type`). Иначе после нажатия «Повторить» плашка висела бы всё продолжение хода:
   `status.last_turn` переписывает финализатор только по финалу, а до него в нём остаётся
   прежний `outcome: 'error'`. У причин-ограничителей (`steps_limit`, `context_budget`,
   `output_limit`, `denied`, `stopped_by_user`, `restart`, `orphaned`, `budget_exhausted`) плашки нет: повтор упрётся
   в тот же предел, а сам факт остановки уже виден durable-записью `execution_stopped` в ленте.

   В **архивной** сессии (`archived_at`, PROP-154 — архив read-only) плашка ведёт себя иначе:
   durable-формы (B) **нет вовсе** — повтор гарантированно ответил бы `409 SESSION_ARCHIVED`,
   а причина уже видна durable-записью `execution_stopped` в ленте; живая (A) показывается,
   но **без** кнопки «Повторить» (`onRetry` не передаётся). Кнопка, которая всегда падает
   `409`, — обман. Снятие метки (`dismiss-error`) при этом разрешено и в архиве, и в гибриде
   (форвард): это отметка просмотра, а не правка замороженного содержимого.

   **Снятие durable-плашки — по ключу исхода, сквозное (durable на сервере).** `200
   {status:'nothing_to_resume'}` означает, что повтор невозможен (у реплики нет `metadata.stream_id`,
   причина неповторяема), при этом сервер `status.last_turn` **не** меняет — то есть событием плашку
   не снять. Поэтому клиент делает **две** вещи:

   - локальная отметка `dismissDurableError(sessionId, turnKey(status.last_turn))`
     (`stores/chatStore.ts`, `dismissedDurableErrorBySession`) — мгновенный фидбек в этой вкладке и
     фоллбек для старого ядра/гибрида, где серверной метки нет;
   - best-effort `POST /api/v2/sessions/:id/dismiss-error` (`synthApi.dismissSessionError`) — пишет
     durable `status.dismissedErrorTurnKey` в документ сессии и публикует `session.updated` со
     **сводкой** (без истории). Это и есть сквозное снятие: на другом устройстве и после перезагрузки
     плашка не появляется, пока исход тот же (клиент сверяет `status.dismissed_error_turn_key` с
     текущим `turnKey` на равенство). Метка — **view-state**, как `viewed_turn_key` у
     `POST /sessions/:id/view`: право — **чтение** сессии (то есть `VIEWER` проекта тоже снимает), а
     архивная сессия разрешена (архив read-only касается содержимого, а не отметок просмотра);
     симметрично разрешена и сама метка просмотра `POST /:id/view` в архивной сессии (whitelist
     архивного guard'а методо-зависимый), поэтому цвет названия архивной сессии снимается так же.
     В гибриде запрос **форвардится** владельцу данных (`remote:`-сессия) — старое удалённое ядро
     ответит `404`, такое и `403` (нет права чтения) клиент глушит: локальная отметка уже стоит.

   Ключ — именно `turnKey` (`"<outcome>|<at>"`), а не время клиента и не булев флаг: у нового исхода
   другой ключ, поэтому отметка перестаёт действовать **сама** — плашка показывается снова (иначе
   мёртвая кнопка «Повторить» осталась бы навсегда, а флаг пришлось бы сбрасывать отдельной точкой и он
   терялся бы при рестарте). `409 LOCKED` отметку не ставит — сессия занята, повтор возможен после
   завершения хода; после `202` плашка уходит сама (ход становится живым → (B) выключена, а
   `status.last_turn` обновится по финалу).

Код: `packages/core/src/engine/orchestrator/errors.ts`, `queue/processor.ts`,
`packages/core/src/sessions/manager.ts` (`takeRetryableFailedTurn`),
`packages/core/src/server/routes/sessions.ts` (`recovery/retry`, `dismiss-error`),
`packages/ui/src/components/chat/{ChatMessage,StreamErrorPanel,ChatTab}.tsx`,
`packages/ui/src/lib/streamErrors.ts`, `packages/ui/src/stores/{transportStore,chatStore,sessionsStore}.ts`.

### 8.15 Ошибки в дочерней сессии

1. Recoverable внутри ребёнка → `subagent.retry` в канал родителя; паузы **ничего** не пишут в
   историю ребёнка (мусорных сообщений нет).
2. Терминально после retry: в историю ребёнка — durable-запись `execution_stopped`
   (`role:'user'`, `author:'System'`, `metadata.type='execution_stopped'`), `turn.finished error`,
   `currentStream` снимается, хук `agent_failed`; отдельной роли `error` больше нет (ADR-150).
   В открытой дочерней сессии причина видна этим сообщением — для пользователя это центрированный
   **красный** системный блок (`Notice` variant `error`, «Остановлено: <причина> · <модель>») —
   и полосой `SubagentResumeBar` («Продолжить»), а не основной плашкой `StreamErrorPanel`.
   Запись сохраняется после resume; «Продолжить» работает и от неё, и от legacy-сообщения
   `role:'error'`. «Продолжить» дочерней сессии — **тот же шов** `sessions/continue-work.ts`
   (`intent:'continue'`), что у баннера очереди основной сессии и у «Повторить» (`intent:'retry'`,
   §8.14): прогон ребёнка возобновляется исходом `child_started` (`POST /:id/resume-subagent` → 202
   `{status:'started', child_session_id, stream_id}`), а последний ход ребёнка успешен —
   `200 {status:'nothing_to_resume'}` без нового прогона.
3. Родителю: `task_result` с `<status>error</status>` и `isError: true` — для модели родителя это
   обычный `tool_result`, ход **продолжается** (другой инструмент или текстовый ответ). В
   `metadata` результата — `error`, `attempts`, `max_retries`, `error_type`, `steps`,
   `child_session_id` и **`retryable`** (то же значение, что ушло в durable-запись остановки:
   `isLlmErrorRecoverable`). Поле аддитивное; по нему карточка решает, предлагать ли повтор.
   **Бар карточки саб-агента в родителе — проекция durable-состояния ребёнка, а не исторического
   результата вызова.** `metadata.tool_results` вызова `task` никто не переписывает (`isError:
   true` остаётся навсегда), поэтому показ бара решают две величины: `childStillFailed`
   (`status.last_turn.outcome === 'error'` ребёнка) и `retryableOk` (`retryable` из metadata,
   фоллбек для старых записей — таблица recoverable-типов). Источник `lastTurn` — событие
   `child.sessionupdated` (сводка ребёнка без истории — ADR-118, инвариант 27) в канал
   родителя, фоллбек после reload — запись ребёнка в списке сессий; данных нет вовсе (старое
   ядро/гибрид) — прежнее поведение («всё ещё ошибка»). Следствия: прогон продолжили и он
   завершился — бар **гаснет** (решение владельца: историческая пометка не нужна — факт сбоя
   остаётся durable-записью в ленте ребёнка); причина неповторяема — бара **нет вовсе** (мёртвая
   плашка без действия не рисуется); `resume-subagent` ответил `200 {status:'nothing_to_resume'}`
   (последний ход ребёнка успешен) — бар гаснет без тоста об ошибке. Плашка **дочерней** сессии
   (`SubagentResumeBar`) не меняется: она клюётся на последнее сообщение ребёнка.
4. Отмена (`isAborted`) → `finishAborted`: частичный текст итерации — assistant-сообщение
   `cancelled` (`partial: true`), маркер `task.stopped_by_user` (роль `info`), `turn.finished
   cancelled`; родителю `<status>stopped_by_user</status>` + `<partial_output>`.
5. Жёсткий сбой вне штатных веток: `turn.finished error`, снятие `currentStream`, `stream.ended`,
   `agent_failed`; родитель получает `isError`-результат.
6. **Пустой финальный ответ — не успех** (ADR-041, решение 2026-11-19). Модель закрыла ход без
   текста и без tool-call'ов (или бюджет вывода исчерпан — `max_tokens`/`length`): цикл повторяет
   ответ своим счётчиком (`SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS` = `LLM_MAX_ATTEMPTS`; провайдерный
   retry-путь для класса `empty_completion` попытку не тратит). Перед повтором в историю ребёнка
   кладётся служебное сообщение `metadata.type='empty_response_notice'` (автор `System` — не
   реплика человека и не граница хода) с причиной и расходом вывода. Повтор **не расходует шаг
   агента**: `stepIndex` тот же, как у сжатия на границе шага (ADR-128). После исчерпания попыток:
   финальное assistant-сообщение ребёнка — `error` (`task.empty_response` / `task.output_limit`),
   durable-запись `reason:'empty'` (`finish_reason`, `attempts`), родителю
   `<status>error</status>` + `isError: true`. Успешный повтор оставляет в метаданных результата
   `empty_retries` и причину последней пустой попытки; служебные сообщения в текст результата
   для родителя **не** попадают (диагностика — история ребёнка + метаданные).
7. Во всех терминальных путях остаток очереди инъекций ребёнка возвращается в его `pendingMessages`
   (`dropChildSteerInjections`).
8. **Durable-исход хода ребёнка (`status.lastTurn`).** Финализация дочерней сессии пишет тот же
   `status.lastTurn`, что и основная (`recordLastTurn`, точечная мутация меты без `updatedAt`):
   `completed` — успешный финал, `error` — ошибка провайдера/пустой финал/лимит вывода,
   `cancelled` — «Стоп». Величина едет в сводке `child.sessionupdated`, по ней карточка родителя
   понимает, «сбой был и остался» или «сбой был, прогон продолжился и завершился». Исход
   **durable**: остаётся после reload и переживает перезапуск инстанса.

Код: `engine/tools/task/run-cycle.ts`, `task/child-session.ts`.

### 8.16 Терминальная причина остановки — durable-запись `execution_stopped` (ADR-150)

1. Запись пишется в историю **той сессии, где произошла остановка** (основной или дочерней),
   один раз за терминальный переход: `role: 'user'`, `author: 'System'` (как `Timer`/`Process`),
   `metadata.type='execution_stopped'` + `reason`, `error_type`, `retryable`, `attempts`,
   `max_retries`, `provider`, `model`, `turn_id`, `stream_id`, `stopped_at`. `turnId` записи =
   id упавшего хода — блок встаёт в ленте сразу после упавшего шага, а не «в следующем ходе».
2. `reason` — нормализованный код (`engine/stop-reason.ts`): `provider_error | steps_limit |
   context_budget | stopped_by_user | denied | empty | output_limit | internal | restart | orphaned`.
   `empty` — модель завершила ход без содержимого (пустой финал саб-агента, §8.15 п. 6);
   `output_limit` — серия обрезанных ответов исчерпала продолжения (§8.35), **или** «reasoning-only»
   обрезка (весь бюджет ушёл в размышления, текст пуст — без продолжений, §8.35 п. 7), **или**
   ответ сжатия остался обрезанным лимитом вывода даже после shorten-повтора (§8.36),
   `finish_reason` в метаданных отличает «модель промолчала» от среза лимитом вывода; аддитивные
   `metadata.reasoning_only`/`reasoning_tokens` отделяют reasoning-only от серии продолжений.
   `context_budget` — предохранитель контекстного окна сработал на **старте** хода/прогона
   (п. 9).
3. `content` — **конверт** (единственное, что видит модель):

   ```text
   <execution_stopped reason="provider_error" error_type="rate_limit" retryable="true" attempts="3">
   <текст провайдера>
   </execution_stopped>
   ```

   Тело — сырой текст провайдера (с обязательной обфускацией, ADR-036); если его нет —
   локализованный текст причины (ключи `stop.*` в `shared/i18n`).
4. **Идемпотентность:** не более одной записи на ключ (`stream_id` хода; у потерянных фоновых
   прогонов — `background:<run_id>`); повторный терминальный статус того же хода вторую не
   добавляет. Проверка ключа и запись — **одна мутация истории** (свежий снимок под локом сессии),
   поэтому два параллельных терминальных пути не создают двух записей; тем же проходом
   закрываются открытые tool-вызовы (tombstone встаёт **перед** записью). Запись **сохраняется
   после resume** — это факт истории, а не transient-плашка; продолжение хода её не удаляет, а
   **помечает** (`superseded_by_resume`, п. 10);
   `metadata.last_error` остаётся совместимой меткой, источник истины — запись.
5. **Классификация — через существующий шов** `sessions/user-messages.ts`: `isServiceUserMessage`
   (не реплика человека → не авто-тайтл, не счётчик диалога, не интервью) и
   `isNonTurnServiceUserMessage` (границу хода не сдвигает, наследует `disabled` выключенного хода).
6. **UI:** ветка `ChatMessage` по `metadata.type === 'execution_stopped'` рисует существующий
   `Notice variant="error"` («Остановлено: <причина> · <модель>»), тело — текст провайдера
   (по умолчанию свёрнуто), `retryable`/`attempts` — в тултипе и развёрнутом теле; сам конверт
   не показывается. `StreamErrorPanel` остаётся для **живой** ошибки (до перезагрузки) и durable
   `Notice` не дублирует.
7. **Таксономия:** `quota_exceeded` (`insufficient_quota`, `exceeded your current quota`,
   `billing`) — **unrecoverable** (раньше попадал в `unknown` и ретраился впустую);
   `retryable` = `isLlmErrorRecoverable(...)`, `attempts`/`max_retries` — как у саб-агента.
8. **Точки записи:** `handleLlmFailure`/финализация хода (основная сессия — `provider_error`,
   `output_limit` — срез лимитом вывода, §8.36, `stopped_by_user`, `denied`), `task/run-cycle.ts`
   (дочерняя — замена `role:'error'`, `steps_limit`, `context_budget`, `empty`),
   `engine/background/service.ts` + `lost-records.ts` (`restart`/`orphaned` — в историю
   сессии-владельца), предохранитель окна на старте хода (основная сессия — `context_budget`, п. 9).
   Публикуется обычный `message.added` (инвариант 27), новых каналов и событий нет.
9. **`context_budget` на старте хода (предохранитель контекстного окна).** Оценка промпта не
   влезла в окно модели — LLM **не вызывается**: в историю пишется durable-запись
   `reason: 'context_budget'` с `tokens` (оценка объёма промпта) и `steps` (выполненные шаги хода),
   ход завершается терминально (`stream.error` без `can_retry` — кнопки «Повторить» нет), очередь
   снимает сообщение и публикует сводку сессии, а реплике хода ставится `metadata.last_error` с
   текстом `session.context_window_exceeded` (тот же ключ, что у `409 CONTEXT_WINDOW_EXCEEDED`
   приёма сообщения, `docs/API_V2.md` §5.5). Правило блокировки — единый шов
   `engine/context/context-fit.ts` (`assertContextFits`): `policy === 'enforce'` **и** окно
   **из каталога** (`ModelConfig.contextWindow`) **и** реальное превышение
   `estimated > окно − резерв на вывод` (резерв — `resolveMaxOutputTokens` с reasoning-полом).
   Окно-«оценка» (справочник/`DEFAULT_CONTEXT_WINDOW`) не блокирует **никогда**,
   `warn`/`off` — тоже; политика — `context.windowPolicy`. Ход, принятый с `allowOverContext`
   (`metadata.context_override`), блокировку не встречает ни на старте, ни в шаге цикла — авторетраи
   у него при этом отключены (`metadata.retry_suppressed`). Тот же предохранитель стоит и в шаге
   цикла (страховка между шагами): там блок даёт `error_type: 'context_length'`
   (`router.context_length_exceeded`).

10. **`superseded_by_resume` — остановка продолжена автоматически (2026-12-05).** После рестарта
    инстанса ход может быть продолжен сам (ADR-149, boot-recovery `resume-main` или автозапуск
    in-flight очереди). Тогда в ленте рядом с info-блоком «Работа восстановлена после рестарта»
    висела красная карточка «Остановлено: ошибка провайдера / This operation was aborted» — два
    взаимоисключающих утверждения. Сам факт остановки остаётся durable, меняется только его
    **статус**: последняя запись остановки этого хода получает `metadata.superseded_by_resume: true`,
    `metadata.resumed_message_id` (сообщение, которым ход продолжился) и `metadata.resumed_at`.
    Запись — **точечная мутация сообщения** (`mutateMessage`, `touchUpdatedAt: false`): история не
    перезаписывается, порядок и `seq`/`ord` прежние; повторное восстановление метку не двигает
    (идемпотентно — `resumed_at` остаётся от первого). Клиентам уходит `message.updated` с полным
    DTO записи (инвариант 27), поэтому открытая вкладка перерисовывает блок без перечитывания
    истории. UI рисует такую запись **компактной информацией** («Остановлено: <причина> ·
    продолжено после рестарта», `variant: 'info'`), без тела конверта (текст провайдера — уже
    история, а не текущая ошибка) и без тултипа о попытках/повторе; плашку финальной ошибки
    (`finalError`) этот маркер не воскрешает.
    Связка «попытка бюджета + info-блок + метка» собрана в **единый шов**
    `sessions/restart-resume.ts` (`resumeInterruptedTurn`): оба boot-контура
    (`core/src/server/app/deps.ts`, `backend/src/app/deps.ts`) зовут только его, копий нет
    (гейт — `packages/backend/src/app/restart-resume-census.test.ts`). Правило «помеченная
    остановка — не ошибка» живёт в `packages/ui/src/lib/stopRecord.ts` (`isSupersededStopRecord`) и
    применяется и к ленте (`ChatMessage`), и к плашке «Продолжить» (`ChatTab.lastSessionError`):
    иначе кнопка продолжения висела бы поверх идущего хода (`409 LOCKED`).

Восстановление вызова — **один шов** на родителя и саб-агента: резолверы
(`createTurnRepairResolvers`) и исполнитель (`createTurnRepairToolRunner`: реестр → MCP-скоуп →
переоценка прав → content-filter) общие; дочерний прогон подключает их же, durable-порт ожиданий
прокидывается в его `extra`, а грант «Разрешить в сессии» выдаёт шов родителя с сессией ребёнка.

Код: `packages/core/src/engine/stop-reason.ts`, `engine/stop-record.ts`,
`engine/background/lost-records.ts`, `engine/context/context-fit.ts` (правило блокировки окна),
`engine/orchestrator.ts` (старт хода и шаг цикла), `sessions/restart-resume.ts` (единый шов авто-возобновления: бюджет + info-блок + пометка +
запуск), `sessions/recovery-boot-apply.ts` (решение `resume-main`), `sessions/user-messages.ts`,
`packages/ui/src/components/chat/ChatMessage.tsx`.### 8.17 Отказ в доступе к инструменту (permission deny)

1. `PermissionEvaluator` вернул `deny`: ролевой (`matchedRule: 'role.unavailable'`), отказ
   пользователя (ask → deny) или запрет политики.
2. Ход **не** обрывается: модель получает обычный `tool_result` с причиной и на следующей итерации
   может выбрать другой инструмент (ADR-070 §2.9.1).
3. Предохранитель: 5 одинаковых deny-вызовов подряд (`MAX_REPEATED_DENY_COUNT`, ключ «тул +
   аргументы») завершают ход; если содержательного ответа так и не было — фоллбек
   `session.denied_blocked`, статус `stopped`.
4. `ask`: `permission.asked` (полоса `PermissionRequestBar`, обратный отсчёт `ask_timeout_ms`).
   Ответ — WS-кадр `permission_reply` или HTTP `POST /sessions/:id/permissions/:approvalId`
   (`{action, once?, turn_id?, digest?}`); `once: true` — разово, `once: false` — «разрешить в
   сессии»; `hold` — только снять таймер, реестр не трогает.
5. Саб-агент ведёт себя так же (`subagentDenied` — лишь фоллбек `task.stopped_by_deny`); ask
   публикуется в канал **родителя** (подтверждает человек основной сессии).

Код: `engine/permission/{evaluator,approval}.ts`, `engine/orchestrator.ts`,
`server/routes/sessions.ts`.

### 8.18 Отказ шлюза безопасности (LLM Gateway)

| Что | Реакция | Провайдер | Ретрай | Что видно |
|---|---|---|---|---|
| Входной guard блокирует (секреты/инъекция) | контент-предупреждение `gateway.input_blocked`, аудит `blocked` | **не вызывается** | нет | текст-предупреждение в ленте, ход `completed` |
| Rate limit шлюза (`RateLimiter`: 60/мин на пользователя, 120/мин на провайдера) | `gateway.rate_limit_warning` (usage 0), аудит `rate_limited` | не вызывается | **нет** | текст-предупреждение, ход `completed` |
| Вето фильтра плагина (`llmFilters`, фаза `pre_request`) | предупреждение с причиной, аудит `plugin_filter` | не вызывается | нет | текст-предупреждение |
| Выходной guard | **только аудит** (секреты/ссылки в ответе) | — | — | ответ не меняется и не блокируется |

Отличие от 8.20: все четыре пути **не** бросают исключение, поэтому `stream.retry`/`stream.error`
нет — ход закрывается обычным `step.finished completed` + `turn.finished completed`.

Код: `engine/gateway/gateway-provider.ts`, `input-guard.ts`, `output-guard.ts`, `rate-limiter.ts`.

### 8.19 Таймаут и `hold` подтверждения инструмента

1. `permission.asked` несёт `ask_timeout_ms` (конфиг `permission.askTimeoutMs`, по умолчанию
   300 000 мс; `0` — без авто-отклонения); полоса считает обратный отсчёт от `askedAt + timeoutMs`.
2. Ответа нет → `waitForDecision` резолвится `{approved:false, timeout:true}` → `tool_result`
   «approval timed out» (`permission.ask_timeout`); ход продолжается по deny-семантике (8.16).
3. `hold` (кнопка «Остановить таймер» или `POST /permissions/:approvalId {action:'hold'}`) —
   публикуется `permission.hold`, таймер снят, запрос ждёт ответа бесконечно.
4. «Стоп» сессии резолвит ожидание как `cancelled` (без повторного `permission.asked`), причина в
   результате тула — `permission.ask_cancelled`; инструмент не висит до своего таймаута.
5. Что видно: тул/детали/счётчик ожидающих/таймер в полосе; при недоставленном ответе — тост
   `permission.bar.replyFailed`, полоса **остаётся** (иначе пользователь думает, что ответил).
6. Нет **пользовательских** подписчиков канала (per-session подписчики либо user-facing
   глобальные — UI/WS/SSE, включая watch-all клиентов `ADMIN`/`LEAD` и service-key) —
   подтверждение не публикуется вовсе: инструмент сразу получает отказ (`noSubscribers`),
   ход не висит. Машинные глобальные подписки (webhooks, пайплайны, гибридный мост) не
   считаются: на headless-инстансе без UI отказ должен быть быстрым, а не по `askTimeoutMs`.

Код: `engine/permission/approval.ts`, `packages/ui/src/components/chat/PermissionRequestBar.tsx`.

### 8.20 Лимит инъекций (шестая)

1. `POST /prompt {mode:'steer'|'interrupt'}` при заполненном `steerInbox` (предел
   `MAX_STEER_INJECTIONS_PER_TURN = 5`) → `429 STEER_LIMIT_EXCEEDED`
   (`code: 'STEER_LIMIT_EXCEEDED'`), сообщение **не** принято.
2. Если лимит выявлен на границе шага (`takeSteerMessages` вернул лишние) — публикуется
   `steer.dropped {reason:'limit', code, limit, dropped_count, error, i18n}`.
3. UI: тост с текстом лимита; реплики в ленте нет (она не создана), `queue.state` не меняется.

Код: `queue/processor.ts` (`enqueueSteerMessage`), `engine/steering/apply.ts`,
`shared/src/types/steering.ts`.

### 8.21 Gateway rate limit и провайдерский 429 — два разных пути

| | Лимит шлюза (свой счётчик) | Ответ провайдера 429 |
|---|---|---|
| Где | `RateLimiter` внутри `GatewayProvider` | HTTP-ответ модели |
| Форма | контент-предупреждение, `usage = 0` | исключение `RateLimitError`/текст |
| Тип | — (не ошибка хода) | `classifyLlmError` → `rate_limit` (recoverable) |
| Ретрай | нет | `stream.retry` + backoff 5/15/30 с, до `LLM_MAX_ATTEMPTS = 3` |
| Исчерпание | — | `stream.error {can_retry:false, error_type:'rate_limit'}` |
| В ленте | текст-предупреждение, ход `completed` | плашка «Повтор N/M», затем ошибка |

Практический смысл: предупреждение шлюза означает «запрос не ушёл провайдеру», и повторять его
бессмысленно — лимит считается локально; 429 провайдера — «попробуй позже», поэтому идёт backoff.

Код: `engine/gateway/gateway-provider.ts`, `engine/gateway/rate-limiter.ts`, `engine/llm-error.ts`.

### 8.22 Context length exceeded

1. Провайдер отвечает ошибкой переполнения (класс `ContextLengthExceededError` либо текст
   `context_length`) → тип `context_length`, **non-recoverable**: повторов нет.
2. `step.finished error` → `turn.finished error`; assistant-сообщения нет — ошибка видна только
   плашкой `StreamErrorPanel` (`router.context_length_exceeded`), `last_error` — в user-реплике.
3. `stream.error {error_type:'context_length', can_retry:false}`, сообщение извлекается из очереди.
4. UI показывает дружелюбный текст `chat.streamError.contextLength` и **не** показывает сырое
   сообщение провайдера (оно бесполезно пользователю); кнопки «Повторить» нет.

Код: `engine/orchestrator/errors.ts`, `packages/ui/src/components/chat/StreamErrorPanel.tsx`.

### 8.23 Шаг-лимит (`maxSteps`)

1. `stepLimitStep = iteration + 1 >= maxSteps` (нумерация как в оригинальной механике: `maxSteps: N`
   даёт N−1 рабочих шагов + шаг-лимит, `maxSteps: 1` — сразу отчёт).
2. Шаг идёт с `toolChoice: 'none'`; инструкция «отвечай только текстом» вставляется
   assistant-сообщением в запрос и **в историю не пишется**.
3. «Непослушные» вызовы не исполняются, но и не выбрасываются: на каждый пишется парный
   `tool`-результат `tool.disabled_by_step_limit` и публикуется событийная пара
   (`tool_call.started` + `tool_call.result` — обе в фазе фиксации), пары `tool_use`/`tool_result`
   не рвутся.
4. `step.finished` закрывает шаг; финализация **дополняет** его запись (`keepContent`), ставит
   `metadata.step_limit_reached = true` и `step_limit`, при пустом ответе — текст
   `session.steps_limit`, `metadata.status: 'limit'`.
5. `turn.finished stopped`. Дубля «шаг + финал» в ленте нет.

Код: `engine/llm/max-steps.ts`, `engine/orchestrator.ts`,
`engine/orchestrator/phases/process-finalize.ts`.

### 8.24 Исполнитель недоступен (split-режим)

1. `execution.mode = remote`: команды идут по HTTP в пул исполнителей; пул недоступен или ни у
   одного адреса нет нужного бинаря → `ExecutionError` с кодом `EUNREACHABLE` / `EDEPENDENCY`
   (`dependency_missing`, текст «в пуле: N из M»).
2. Локального фоллбека **нет** — fail-closed: тихий возврат в inline запрещён (оператор запросил
   удалённое исполнение).
3. Ошибка тула → `tool_result` с `isError` (`tool.exec_error` или текст причины): карточка тула
   красная, ход **продолжается**, модель выбирает другой путь или объясняет пользователю.
4. MCP: неудачный discovery повторяется через 15 с (снимок состава пула), вызовы отдают ошибку так
   же; фоновый запуск без поддержки → `EBACKGROUND` → `background_unsupported`.

Код: `execution/remote.ts`, `execution/ports/execution-port.ts`,
`packages/executor/src/client.ts`.

### 8.25 Деградация хранилища / БД

1. Недоступность БД **при старте** → файловый фоллбек строго read-only (`storage.degradedMode:
   fallback-file`): сервис поднимается, `/health` → `degraded` (+ блок `storage`, `restartRequired`),
   `/ready` остаётся `ready` (деградация ≠ неготовность).
2. HTTP: guard `createStorageDegradedGuard` — не-`ADMIN` получает `503 STORAGE_DEGRADED`; `ADMIN` —
   только чтение (`GET`/`HEAD`), мутации → `503 STORAGE_DEGRADED_READONLY` (кроме allowlist
   ремонтных путей). Контур `/api/v2/processes` в деградации **не монтируется** (404).
3. Ошибки конфигурации/зависимостей и «схема новее» — fail-closed: фоллбек не применяется, старт
   падает.
4. **Текущий ход.** Фоллбек подключается только при старте: если БД пропала во время хода, подмены
   «на лету» нет. Ошибка записи всплывает как внутренняя — процессор чистит `pendingMessages`/
   `blocked`/`currentStream`/`retry` и публикует `stream.error {error_type:'internal',
   can_retry:false}`; ход закрывается, авто-восстановления нет — нужен рестарт.
5. Авто-возврата к БД нет (контекст хранилища замкнут в deps): состояние и подсказка — в
   `GET /api/v2/storage/status`.

Код: `server/storage-degraded.ts`, `storage/storage-context.ts`, `queue/processor.ts`.

### 8.26 Две вкладки или два клиента

```mermaid
sequenceDiagram
  autonumber
  participant A as Вкладка A
  participant W as Вкладка B
  participant B as Шина сессии

  A->>B: подписка клиента A
  W->>B: подписка клиента B
  B-->>A: turn.started, part.delta
  B-->>W: turn.started, part.delta
  A->>B: POST /sessions/:id/abort
  B-->>A: stream.cancelled, turn.finished cancelled
  B-->>W: stream.cancelled, turn.finished cancelled
  W->>B: POST /queue/:id/reorder старый порядок
  B-->>W: 409 QUEUE_CHANGED
```

- Каждое подключение — отдельный клиент тех же подписок: события получают **оба**; `message.accepted`
  адресное (`recipient` = отправитель), поэтому строку очереди сразу видит только отправитель (в
  standalone пользователь один — видно всем).
- «Стоп» в одной вкладке закрывает ход в обеих: терминальные события идут в канал сессии.
- DnD/перестановка по устаревшему списку во второй → `409 QUEUE_CHANGED` (состав `ids` не совпал);
  клиент перечитывает очередь. Steer: `409 NO_ACTIVE_TURN` / `CONFLICT`, `429 STEER_LIMIT_EXCEEDED`.
- Локальные оптимистичные строки не «спорят» с сервером: они схлопываются по `messageId`.

Код: `queue/processor.ts` (`reorderPendingMessages`), `server/routes/queue.ts`,
`packages/ui/src/components/chat/QueuePanel.tsx`.

### 8.27 Reload и «Стоп» во время backoff

1. Backoff: `Session.retry {streamId, attempt, maxRetries, retryAt}` + `stream.retry`; `activity` =
   `retry` (приоритет выше `busy`).
2. Reload: `GET /sessions/:id` → `activity.type === 'retry'` → `setStreamRetry` (attempt/maxRetries/
   `retryAt`/error) — событие `stream.retry` после перезагрузки уже не придёт. Оставшееся время
   считается как `max(0, retryAt − now)`: у просроченного `retryAt` — `0`, а не отрицательное
   значение.
3. «Стоп» в backoff: персистентный `cancelRequested` + `requestStop` будят таймер;
   `_handleStopRequest` снимает `retry`, `pendingMessages`, `blocked`, `currentStream` и публикует
   `stream.cancelled` (ровно один раз). Плашка повтора гаснет.
4. «Повторить сейчас» (`retry-now`) — будит backoff немедленно; «Отменить» (`cancel-retry`) —
   `stream.error {error_type:'retry_cancelled', can_retry:false}`.

Код: `queue/processor.ts`, `packages/ui/src/stores/transportStore.ts`
(`restoreLiveTurnFromSession`).

### 8.28 Уведомление о фоне после конца хода

Контракт фоновой работы (таймаут, вывод, detach) — [ADR-145](./arch_decisions/adr-145-background-timeout-output-detach.md).

1. Фоновая работа завершилась → user-сообщение с `metadata.type = 'background_run_result'` и
   конвертом `<process …>`/`<subagent …>`; ставится в **начало** `pendingMessages`
   (`enqueueUserMessage(..., { atFront: true })` — приоритетная доставка), публикуется `queue.state`.
2. Ход уже закончился (в том числе его остановил пользователь) — сообщение **остаётся** в
   `pendingMessages`: «Стоп» сохраняет очередь целиком (решение владельца 2026-11-01). Автостарта нет.
3. Следующий ход (отправка пользователя, resume очереди, старт процессора) забирает его обычным
   `message.delivered` + `stream.start`.
4. В ленте — системный блок (`Notice` вариант `process`) с карточкой результата, а не user-пузырь;
   ход, разорванный уведомлением, даёт вторую группу с тем же `turn_id` без повторной шапки.

Код: `queue/processor.ts` (`_handleStopRequest`), `engine/background/service.ts`
(`buildSubagentNotification`), `packages/ui/src/components/chat/background-notice.ts`.

### 8.29 Вложения: native / derive / отброс

1. Гидратация — **на границе отправки провайдеру**: **native** (модальность модели известна и
   принимается, контейнер поддержан протоколом) → **derive** (aux-модель семейства из
   `attachments.modalityModels`; в диалог идёт текст `[family: name]`, кэш `attachments/.derived`)
   → **drop** (`reason: modality` / `limit` / `unavailable`).
2. Для аудио при заданной aux-модели derive идёт **раньше** native (голосовые контейнеры слишком
   разнородны). Модальности **неизвестны** — фильтра нет: вложение уходит как есть (тихая потеря
   запрещена).
3. Отброс: модели уходит блок `[ATTACHMENTS NOT DELIVERED]` (`prompts/system/ATTACHMENTS_DROPPED.{ru,en}.md`,
   `{model}`/`{modalities}`), а при `attachments.workspaceFallback` копия кладётся в
   `<workspace>/attachments/` (атомарно, без перезаписи, дедуп по содержимому, иначе суффикс
   `-2`, `-3`) и модели сообщается **относительный** путь. История сообщения не меняется.
4. Лимиты: загрузка — `attachments.maxFilesPerMessage`/`maxBytesPerFile`/`maxBytesPerSession`
   (`413`/`415`, одна точка — `AttachmentService.upload`); на отправку — `maxBytesPerMessage` и
   `MAX_ATTACHMENT_BASE64_BYTES` (отбрасываются самые старые).
5. Модель сессии не меняется никогда; расход aux-вызова виден в аналитике отдельно; `stripMetadata`
   (EXIF/IPTC/XMP) срезается только при отправке — в blob лежит оригинал.
6. **Ссылки — на сообщении, байты — в шве.** Маппинг истории кладёт ссылки в `LLMMessage.mediaRefs`
   (только реплики `user`), поэтому инъекция в разрыв (steering, ADR-104) и любая пересборка
   контекста посреди хода (recovery по overflow, mid-turn compression, дочерняя сессия) несут медиа
   автоматически, а байты подставляет `prepareRequestMessages` непосредственно перед вызовом
   провайдера (повторный вызов идемпотентен). Гидратация по индексу сообщений как способ доставки
   запрещена — гейт `engine/attachments/provider-call-census.test.ts` (инвариант 39 в `AGENTS.md`).

Код: `engine/attachments/{media-refs,prepare,hydrate,derive,materialize}.ts`,
`packages/ui/src/components/chat/attachments`.

### 8.30 Пустой ответ и doom loop

1. Пустой ответ без deny-блокировок → фоллбек `session.empty_response`, `metadata.status: 'error'`,
   `turn.finished error`.
2. Пустой ответ при deny-блокировках → `session.denied_blocked`, `metadata.status: 'stopped'`,
   `turn.finished stopped`.
3. Doom loop (одинаковые легальные вызовы) и исчерпание лимита шагов прекращают цикл; 5 одинаковых
   deny-вызовов подряд — тоже (8.16).
4. Саб-агент: пустой финальный ответ → `task.empty_response` (прогон считается успешным),
   зацикливание на deny → фоллбек `task.stopped_by_deny`.

Код: `engine/orchestrator/phases/process-finalize.ts`,
`engine/orchestrator/persistence.ts` (`resolveAssistantStatus`), `task/run-cycle.ts`.

### 8.31 Вопрос пользователю посреди хода (`question`, ADR-112)

1. Тул `question` → `user_question.asked` в канал сессии (`question_id`, `questions[]`,
   `created_at`, `expires_at?`, `turn_id`, `tool_call_id`, `agent_role`).
2. Ход **встаёт на паузу** до ответа: сессия остаётся `busy`, индикатор не гаснет; в UI — док
   `QuestionDock` над композером (сворачивание, точки-сегменты, шаг проверки «вопрос → ответ»,
   обратный отсчёт по `expiresAt`), тост — только если сессия не активна.
3. Ответ → `user_question.answered` → `tool_result` с ответами → ход продолжается той же итерацией
   (новый ход не открывается).
4. В истории остаётся **карточка вызова** тула `question`: «Аргументы» — вопросы/варианты,
   «Результат» — пары «вопрос → ответ» (значения маппятся на `options[].label`); карточка
   восстанавливается после reload из DTO `tool_calls` (шаг с `metadata.tool_results` видим
   даже при legacy-маркере `tool_chain`).
5. Таймаут (если `timeout` задан, минимум 5 мин) или «Стоп» → `user_question.cancelled`
   (`timeout`/`aborted`); тул получает отказ, ход продолжается.
6. Саб-агентам `question` запрещён (deny), в plan-режиме разрешён.

Код: `engine/question/service.ts`, `engine/tools/question.ts`,
`packages/ui/src/components/chat/QuestionDock.tsx`.

### 8.32 Перенос или форк сессии во время хода

1. Перенос: `PATCH /sessions/:id {projectId}` или агентские `project_create`/`project_attach` →
   `session.moved` (старый/новый `project_id`, при снятии привязки worktree — `worktree_detached`).
2. UI по `session.moved` обновляет `project_id` в сторе, список проектов и дерево Files; лента и
   границы хода **не** пересобираются.
3. `pendingMessages`, `steerInbox`, `currentStream` (`turn_id`) и `ord` сообщений не меняются — ход
   продолжается на новой привязке. Рабочий каталог и периметр инструментов зафиксированы на старте
   хода (`runProcessSetup` → `_resolveWorkingDir`), поэтому смена workspace/worktree применяется
   со **следующего** хода; в DTO сессии новые `project_id`/`worktree` видны сразу.
4. Форк (`forkSession`, ADR-033): новый id, история копируется, но живой ход **не** переносится
   (у форка нет `currentStream`); `turn_id` в истории остаётся историческим, стрим — только у
   исходной сессии.

Код: `server/routes/sessions.ts`, `engine/tools/project-manage.ts`,
`packages/ui/src/stores/transportStore.ts` (`session.moved`).

### 8.33 Мульти-реплика (PROP-105)

1. Ход живёт в том процессе, куда пришёл `POST /prompt`: `QueueProcessorManager` — per-process,
   `SessionManager.withLock` — in-process. Значение состояния (сессия, очередь, `currentStream`,
   `retry`) — в общем сторе (файлы/PG).
2. Клиент другой реплики live-события **не получает** (шина событий in-process): он видит историю
   по `GET /sessions/:id/messages` и `activity` в `GET /sessions/:id` после перезагрузки; в ленте —
   то, что успело сохраниться.
3. «Стоп» на другой реплике: персистентный `status.cancelRequested` пишется в общий стор, а
   процесс-владелец проверяет флаг на границах цикла и завершает ход (`stream.cancelled`,
   `turn.finished cancelled`). Живой `orchestrator.cancel` в чужом процессе недоступен — отмена
   приходит «на границе», не мгновенно.
4. Очередь и лимиты — остаток PROP-105: claim-семантика очереди, межпроцессный лок сессии, общие
   rate limit'ы не реализованы; поэтому чарт держит `backend.replicaCount: 1`, а multi-replica
   требует sticky-сессий.

Код: `queue/processor.ts`, `sessions/manager.ts`, `docs/arch_decisions/prop-105-multi-replica-coordination.md`.

### 8.34 Контекст терминала вместе с вопросом (ADR-132)

1. `POST /prompt {content, context}` — клиент присылает **вопрос** и блок вывода
   терминала (`context`) одним запросом. Контекст — служебное user-сообщение
   (`metadata.type = 'background_run_result'`, `kind: 'terminal'`,
   **`terminal_context: true`**, `author: 'Terminal'`), текст — тот же
   `[CONTENT …]` … `[CONTENT END]`, что у `terminal_read`. Маркер
   `terminal_context` отличает контекст от уведомления о завершении команды в
   терминале: у того `kind` тоже `'terminal'`, но маркера нет — значит, это
   фоновый процесс (карточка `execute_shell`), а не вывод терминала
   (карточка `terminal_read`).
2. Доставка — **до вопроса**: в режиме `queue` контекст материализуется в историю
   (`ord` контекста < `ord` вопроса; `message.added` + `session.updated`), в режиме
   `steer` при активном ходе — первым в `steerInbox` (вопрос следом). Контекст не
   реплика человека: авто-заголовок и статистика реплик его не считают.
3. Отказ — без частичной доставки: невалидный `context` → `400`; `mode: 'interrupt'`
   вместе с контекстом → `400` (инъекции класса `interrupt` применяются первыми);
   очередь полна / лимит инъекций → `429`, и тогда контекст откатывается (из
   истории или из `steerInbox`).

Код: `engine/terminal/context-message.ts`, `server/routes/sessions.ts`.

### 8.35 Ответ обрезан лимитом вывода (`output_limit`) и продолжение (ADR-041)

Пустой ответ и ответ, срезанный лимитом, — **разные исходы**: первый лечится ретраем
(§8.15 п. 6, класс `empty_completion`), второй — продолжением.

1. **Признак.** Финальный шаг завершился с нормализованным `finishReason: 'length'`
   (`max_tokens`) и **без tool-call'ов**. Текст может быть непустым — тогда он срезан и
   сохраняется, а не выбрасывается.
2. **Продолжение.** Ход/прогон не финализируется: срезанный фрагмент остаётся отдельным
   assistant-сообщением (`status: 'limit'`, `metadata.output_limit`, `output_limit_attempt: N`),
   в историю и в LLM-контекст следующего вызова кладётся сервисное сообщение
   (`role: 'user'`, `author: 'System'`, **`metadata.type = 'output_limit_notice'`**) с
   номером продолжения, фактическим лимитом и расходом на размышления. Текст — **системный
   контекстный файл** `prompts/system/OUTPUT_LIMIT.{lang}.md` (раздел «Контекст → Системные»,
   плейсхолдеры `{attempt}/{max}/{limit}/{reasoning}`, прецедент — `ATTACHMENTS_DROPPED`).
   В сабагенте фрагмент возвращается в контекст как assistant-префикс — иначе модель пишет
   ответ заново и упирается в тот же лимит.
3. **Предел.** `MAX_OUTPUT_LIMIT_CONTINUATIONS = 2` (серия `MAX_OUTPUT_LIMIT_STREAK = 3` подряд
   обрезанных ответов). На третьем — исход `output_limit`: `session.output_limit_exhausted`,
   статус сообщения `limit`, durable-запись `reason: 'output_limit'` (ADR-150); в сабагенте —
   `isError: true`, `<task_result><status>error</status><attempts>3</attempts><partial_output>…`
   (собранный текст не теряется).
4. **Стоимость шага.** Ни продолжение, ни ретрай пустого ответа **не расходуют** шаг агента
   (лимит считает отдельный счётчик), но `stepIndex` растёт — два шага не должны получить
   одинаковый индекс (адресация шага в UI).
5. **Счётчики не смешиваются.** `emptyResponseAttempts` (пустой) и `outputLimitStreak`
   (обрезанный) независимы; если ответ и пустой, и `length` — берётся ветка `length`
   (у reasoning-моделей пустой текст и есть исчерпанный бюджет вывода).
6. **Обрезанный tool-call.** Аргументы, не разобранные из-за лимита, — вызов не исполняется,
   модели возвращается `tool.input_incomplete` («разбей payload на меньшие вызовы и повтори»),
   а не ошибка схемы аргументов.
7. **«Reasoning-only» — продолжений нет.** Если видимого текста нет вовсе (`content` пуст), а
   размышления были (`usage.reasoningTokens > 0` либо непустые reasoning-части) и
   `finish_reason` — `max_tokens`/`length`, серия продолжений **не начинается**: тот же промпт и
   тот же лимит ушли бы в thinking снова (прежние до 2 продолжений давали три пустых ответа
   подряд). Шаг закрывается терминально, исход — тот же `output_limit`, текст —
   `session.output_limit_reasoning` («модель израсходовала весь лимит вывода на размышления
   ({tokens} токенов) и не вернула текст; увеличьте лимит вывода или смените модель»), в
   durable-записи причины (§8.16) — аддитивные `metadata.reasoning_only: true` и
   `metadata.reasoning_tokens: N`. Обычный случай (текст есть + `length`) — прежние два
   продолжения (п. 2). То же правило в цикле саб-агента.

Код: `engine/output-limit-notice.ts`, `engine/orchestrator.ts`, `engine/tools/task/run-cycle.ts`,
`engine/tools/incomplete-call.ts`, `prompts/system/OUTPUT_LIMIT.{ru,en}.md`.

### 8.36 Провал сжатия контекста и `output_limit`

Сжатие — служебный вызов (ADR-119): отдельным ходом очереди (ручной `/compact`, авто в конце хода,
overflow) или mid-turn на границе шага (§5.3, ADR-128). Его провал **не** должен оставлять в ленте
пузырь с обрывком резюме и **не** должен выглядеть как сбой провайдера.

> **Ручная компактизация без сообщения — `POST /api/v2/sessions/:id/context/compact`.** Тот же
> `forceCompression`, что у overflow-восстановления, вызывается по запросу клиента: сообщение **не
> отправляется**, ход не начинается (в отличие от `POST /:id/summarize`, который кладёт служебный
> запрос в очередь). Ответ `{compressed, before_tokens?, after_tokens?, reason?}`; провал — штатный
> `compressed:false` с причиной (`unavailable`/`mode_disabled`/`not_found`/`validation`/
> `no_coverage`/`output_limit`/`error`), а не `500`. После успеха обновляется кэш занятости
> (`contextTokens`/`contextWindow`) и публикуется `session.updated` без истории (инвариант 27).
> Спека — [docs/API_V2.md](./API_V2.md) §5.5.

1. **Бюджет вывода и один shorten-повтор.** Вызов сжатия получает `max_tokens` по общей политике
   шага агента (каталог модели → `llm.maxTokens` → дефолт ядра, пол для reasoning-моделей, ужатие
   до свободного места в окне по фактической оценке входа; §5.3).
   Обрезанный ответ (`finish_reason` `length`/`max_tokens`) повторяется **один раз** с требованием
   сократить резюме — бюджет попытки не больше одного дополнительного LLM-вызова. Правило общее
   для потокового (`handleSummarization`) и непотокового (`completeCompression`) путей; в
   потоковом повтор публикует текст шага целиком (дельты обрезанного ответа клиент уже получил).
2. **Терминальная причина `output_limit`.** Обрезка, оставшаяся и после shorten-повтора, —
   это исчерпанный бюджет вывода, а не дефект формата: причина `output_limit`, а не `validation`.
   В истории она фиксируется durable-записью остановки (§8.16) — `reason: 'output_limit'`,
   `error_type: 'output_limit'` (раньше `provider_error`), — а `status.last_turn` получает
   `outcome: 'limit'`: в списках сессия красится нейтрально, не как критическая ошибка.
   `output_limit` входит в невосстановимые типы (`engine/llm-error.ts`): повтор того же запроса
   бессмыслен — подсказку уже сокращали, а бюджет от повтора не вырастет.
3. **Подача пользователю.** Событие `context.summarization_failed` с `reason: 'output_limit'`
   UI показывает **отдельной** подсказкой с действием («упёрлось в лимит вывода — попробуйте ещё
   раз или уменьшите хвост контекста», ключ `notify.compactionFailed.outputLimit`): причина
   преодолимая, технический текст ядра пользователю ничего не объясняет. Прочие причины
   (`validation`/`no_coverage`/`overflow`/`error`) — прежний общий текст провала.
4. **`discard: true` — шага в истории нет.** Резюме не сохранено, значит служебный шаг сжатия
   закрывается `step.finished` с аддитивным `discard: true` на всех путях провала: обрезка
   лимитом, невалидный ответ, ошибка стрима, отмена. UI удаляет живой сегмент шага вместе с его
   частями — симметрия с историей: записи нет, показывать нечего. Без этого пузырь с частью
   резюме висел бы в ленте как ответ агента до перезагрузки: у сообщения нет `ord`, и ни снимок
   `GET /messages`, ни `mergeHistory` его не убирают. Ход закрывается обычным путём
   (`turn.finished`/`stream.error`), просто без сегмента шага.
5. **Mid-turn провал — fail-open.** Сжатие на границе шага не публикует `step.*` (§5.3): провал
   ловится вызывающим, ставится cooldown (10 минут, чтобы авто-триггер не звал LLM по кругу), ход
   продолжается на несжатом контексте, а `context.summarization_failed` уходит с `phase:
   'mid_turn'`. Отмена хода провалом сжатия не считается (cooldown не ставится).

Код: `engine/context/optimizer.ts` (`completeCompression`, `compressionShortenPrompt`,
`CompressionOutputLimitError`, `isCompressionOutputLimit`), `engine/orchestrator/summarization.ts`
(`handleSummarization`), `engine/orchestrator/compression.ts` (`compressionFailureReason`),
`engine/orchestrator/errors.ts` (durable-запись остановки и `lastTurn`),
`engine/orchestrator/max-output.ts` (`resolveMaxOutputTokens`),
`packages/ui/src/stores/transportStore.ts` (`discardLiveMessage`, тост по `reason`).

### 8.30 Внешняя запись в историю — только канал доставки (ADR-155)

Любая запись, которую порождает **не** сам ход (уведомление фонового прогона/процесса, результат
дочерней сессии, контекст-сообщение, выход пайплайна, служебная запись о переносе), попадает в
историю одним из двух путей — и только ими:

| Состояние сессии | Путь | Что происходит |
|---|---|---|
| ход идёт | `steerInbox` (`enqueueSteerMessage`) | применяется на границе шага (`applySteerInjections`), персистится оркестратором |
| хода нет | `pendingMessages` (`enqueueUserMessage`) | процессор персистит сообщение и запускает автоход |

1. **Прямая дозапись в историю в обход этих путей запрещена** (в т.ч. «fallback, чтобы не
   потерять»): ставшее причиной инцидента `mx5wxqhp` сообщение `subagent_resumed_result` попало в
   историю родителя между `assistant(tool_calls)` и `tool`-результатами, что дало терминальный `400`
   провайдера на каждом следующем ходе. Прежний fallback в `engine/background/notify-parent.ts`
   удалён: потеря уведомления логируется.
2. **Служебные durable-записи** (`execution_stopped`, потеря прогона, отказ по бюджету) в
   очередь/steer не идут (они не должны поднимать ход), но пишутся **только после закрытия**
   открытых tool-вызовов (`engine/orchestrator/turn-repair.ts`). Проверка и запись — **одна
   атомарная мутация истории** (`SessionManager.mutateHistory`, свежий снимок под локом сессии):
   дедупликация по `dedupe_key`, закрытие открытых вызовов и сама запись идут одним проходом, а
   закрытие/доигрывание вызовов (`closeOpenToolCalls`/`resumeOpenTaskCalls`) заново проверяет
   «вызов ещё открыт» внутри мутатора. Иначе два терминальных пути одной сессии («Стоп» + ошибка
   провайдера, boot `lost-records` + отказ по бюджету, ручное «Продолжить» + фоновое доигрывание)
   давали два `tool`-результата на один `tool_call_id` и две одинаковые записи остановки.
3. **Восстановление хода = доигрывание незакрытых вызовов**: `task`-вызов с известным ребёнком
   (`Session.parentCallId`) закрывается его результатом (ребёнок возобновляется), прочие вызовы —
   tombstone-результатом; затем ход продолжается. Авто-возобновление саб-агента в историю родителя
   не пишет (итог — результат тула/запись реестра, факт — лог и debug).
4. Защитный слой `repairToolPairing` (`providers/tool-pairing.ts`) стоит на отправке
   (`GatewayProvider`) и в маппинге истории (`sessionMessagesToLlm`) — он чинит уже сохранённые
   повреждённые истории и не заменяет инвариант.
5. Каналом ходят **все** внешние писатели: уведомление фонового прогона/процесса
   (`createBackgroundParentNotifier` — ставится в **начало** `pendingMessages`, `atFront: true`),
   результат выхода пайплайна `session` (`notify` в `PipelineExitDeps`), служебная запись о
   переносе `session_moved` (`notify` в `SessionMoveServiceDeps`). Канал не подключён — `warning` в
   лог и **никакой** записи в историю
   (потеря логируется, а не обходится). Диагностика накопленных дефектов — проверка `tool-pairs`
   в `synth doctor` (хвостовые разрывы — `warn`, разрывы посреди истории — `fail`).

Код: `engine/orchestrator/turn-repair.ts`, `providers/tool-pairing.ts`,
`engine/background/notify-parent.ts`, `engine/stop-record.ts`, `engine/tools/task-resume.ts`,
`engine/pipelines/exits.ts`, `sessions/move-service.ts`, `maintenance/tool-pairs.ts`.

## 9. Расширение и изменение

### 9.1 Новый тип части

1. `PartType` в `packages/shared/src/types/message.ts` (+ DTO/сериализация, если нужны данные).
2. Рендер — `buildPartsView` (`packages/ui/src/lib/messageParts.ts`) и `ChatMessage`; для медиа —
   `MessageAttachments` (ADR-115).
3. Если часть приходит стримом — публикация в `turn-events.ts` с детерминированным `partId`
   (`withDeterministicPartIds`), upsert по `{messageId, partId}`.
4. Обновить §4.3 этого документа и `docs/API_V2.md` §3.3 (если часть видна в событиях).

### 9.2 Новое событие

1. Тип — `EventType` в `packages/shared/src/types/bus-events.ts` (+ payload-тип; для browser-safe
   контракта — рядом в `message-stream.ts`).
2. Публикация — единая точка (`engine/orchestrator/turn-events.ts` для хода/шага/части,
   `queue/processor.ts` для очереди; `sessionId`-канал, при необходимости `recipient`).
3. Обработчик — диспетчер `packages/ui/src/stores/transportStore.ts` (`switch (type)`) + при
   необходимости поле стора в `chatStore.ts`.
4. Метрики — если событие отражает операцию, добавить серию `synth_*` (`docs/OBSERVABILITY.md`,
   ADR-094); лейблы — только из фиксированного набора.
5. Документация — §7 этого файла, `docs/API_V2.md` §3.3, при публичном контракте — OpenAPI/SDK.
6. Тесты — публикация (core), разбор кадра (UI), контракт payload (shared).

### 9.3 Новое состояние очереди

1. `QueueItemState.status` (`message-stream.ts`) + `queueCounts` (`queue/processor.ts`).
2. Валидация в `extractQueueItems` (UI отбрасывает неизвестное — деградация безопасная).
3. Отрисовка в `QueuePanel` (`queue-status-<i>`) + i18n (`chat.queue.*`, ru/en — паритет).
4. Тесты: `queue/processor.test.ts`, `QueuePanel.test.tsx`, `transportStore` (разбор `items`).

### 9.4 Новый статус сообщения

1. `MessageStatus` (контракт хода, 4 значения) — менять только с ADR; для отображения
   используйте `metadata.status` (`AssistantMessageStatus`, ADR-070).
2. Маппинг в `stepStatusFromMessageStatus`/`turnStatusFromMessageStatus` (`turn-events.ts`).
3. UI: терминальность (`isTerminalMessageStatus`), префикс статуса, i18n.
4. Миграция — если старые данные должны получить новое значение (см. §9.6).

### 9.5 Изменение индикатора

1. Логика — `MessageList` (`turnHasContent`, `lastTurnSegmentId`, `headerProcessing`/`showRetry`) и
   `ChatMessage` (`isLive`, `showLivePlaceholder`).
2. Предикат «контент хода был» — только `turnHasContent`; новых предикатов не заводить.
3. Обязательные тесты: `MessageList.pending.test.tsx`, `MessageList.turn-header.test.tsx`,
   `MessageList.turn-indicator.test.tsx`, `ChatMessage.live-indicator.test.tsx`,
   `ChatTab.live-turn.test.tsx`.
4. Обновить §6.2 этого документа.

### 9.6 Миграция данных

1. Локальная (файлы) — построчная, идемпотентная функция в `storage/migrations.ts` + маркер в
   runtime-настройках; запись через порт (`updateMessage`), не `saveSession` целиком.
2. PostgreSQL — отдельная SQL-миграция в `packages/storage-postgres/src/migrations/` (+ запись в
   `migrations/index.ts`).
3. Регистрация в реестре `MIGRATIONS` (`storage/instance-meta.ts`, `toVersion`), проверка
   `node scripts/...`/`pnpm test`; `schemaVersion` растёт, down-миграций нет (откат — `synth backup`
   / `restore`).
4. Тесты: `storage/migrations.test.ts` (идемпотентность, повторный прогон — 0), контракт портов.

### 9.7 Обязательные тесты при изменении цикла

| Уровень | Файлы (примеры) |
|---|---|
| Core: очередь | `packages/core/src/queue/processor.test.ts`, `steering.test.ts` |
| Core: оркестратор/шаги | `engine/orchestrator/step-message-model.test.ts`, `step-tool-results.test.ts`, `stream-persistence.test.ts`, `phases/process-finalize.test.ts`, `tool-chain-visibility.test.ts` |
| Core: шина/догон | `events/bus.test.ts`, `events/part-snapshot.test.ts` |
| Core: HTTP | `server/routes/sessions-message-get.test.ts`, `server/serialize.test.ts`, `server/routes/queue-reorder.test.ts`, `server/routes/queue-steer.test.ts` |
| UI: сторы | `stores/transportStore.message-parts.test.ts`, `step-finished.test.ts`, `live-turn-restore.test.ts`, `turn-content.test.ts`, `turn-terminal.test.ts`, `ord-merge.test.ts`, `chatStore.test.ts` |
| UI: компоненты | `MessageList.grouping.test.tsx`, `turn-header.test.tsx`, `turn-block.test.tsx`, `turn-indicator.test.tsx`, `ChatMessage.live-indicator.test.tsx`, `QueuePanel.test.tsx` |
| Контракт | `packages/shared` (payload'ы/`supportsMessageModel`), `packages/storage-postgres` contract-suite, `lib/api/transport.test.ts` |

## 10. Карта файлов

| Что менять | Файл |
|---|---|
| **Ingress:** контракт `202`, режимы, `GET` истории и одного сообщения, «Стоп» | `packages/core/src/server/routes/sessions.ts` |
| Очередь: reorder/steer/clear/return/retry-now/cancel-retry | `packages/core/src/server/routes/queue.ts` |
| Очередь: enqueue, инъекции, ретраи/backoff, `queue.state`, «Стоп» | `packages/core/src/queue/processor.ts` |
| Ход/шаги: `turnId`, draft, `step.*`, `tool_call.*`, `turnUsage` | `packages/core/src/engine/orchestrator.ts` |
| Публикация событий и детерминированные `partId` | `packages/core/src/engine/orchestrator/turn-events.ts` |
| Финал/отмена: «финал = последний шаг», фоллбеки, статусы | `packages/core/src/engine/orchestrator/phases/process-finalize.ts` |
| Живой ход **дочерней** сессии: `turn.*`/`step.*`/`part.*` ребёнка, `currentStream` ребёнка | `packages/core/src/engine/tools/task/run-cycle.ts` |
| Жизненный цикл дочерней сессии: финализация, `turn.finished`, `stream.ended`, usage | `packages/core/src/engine/tools/task/child-session.ts` |
| Перевод блокирующего прогона в фон: свой `streamId`, маркер ребёнка, `process.detached` | `packages/core/src/engine/tools/task/detachable.ts` |
| Применение/снятие steer-инъекций (общая точка хода и ребёнка) | `packages/core/src/engine/steering/apply.ts` |
| Персист сообщений: `saveAssistantMessage`, `keepContent`, `tool_results` | `packages/core/src/engine/orchestrator/persistence.ts` |
| Ранние выходы (без хода) | `packages/core/src/engine/orchestrator/phases/process-early.ts` |
| Авто-заголовок сессии (начало хода, план/фоллбек) | `packages/core/src/sessions/auto-title.ts` |
| Шина: `recipient`, `eventSeq`, журнал, догон | `packages/core/src/events/bus.ts` |
| DTO: `activity`, `current_stream.turn_id`, `tool_calls` | `packages/core/src/server/serialize.ts` |
| Персист (файлы) | `packages/core/src/storage/file-store.ts` |
| Персист (PostgreSQL) | `packages/storage-postgres/src/ports/sessions-mapping.ts`, `migrations/029-message-stream-v2.ts`, `migrations/030-session-retry.ts` |
| Миграции данных v2/v3 и реестр | `packages/core/src/storage/migrations.ts`, `packages/core/src/storage/instance-meta.ts` |
| Контракты: `MessageStatus`, payload'ы, `PromptAcceptedResponse`, возможности | `packages/shared/src/types/message-stream.ts` |
| `EventType` | `packages/shared/src/types/bus-events.ts` |
| `Session`/`StreamInfo`/`SessionRetryState` | `packages/shared/src/types/session.ts` |
| `Message`/`Part`/`PartType` | `packages/shared/src/types/message.ts` |
| UI: диспетчер событий и восстановление | `packages/ui/src/stores/transportStore.ts` |
| UI: сторы сообщений/частей/хода/ретрая/очереди | `packages/ui/src/stores/chatStore.ts` |
| UI: группировка, `turn-block`, последний сегмент хода, плашка | `packages/ui/src/components/chat/MessageList.tsx` |
| UI: сегмент, шапка с точками, части, live-статистика | `packages/ui/src/components/chat/ChatMessage.tsx` |
| UI: шапка сегмента (`processing-indicator`) | `packages/ui/src/components/chat/MessageHeader.tsx` |
| UI: сведение live/DTO частей, `turnHasContent` | `packages/ui/src/lib/messageParts.ts` |
| UI: очередь, статусы, DnD, steer | `packages/ui/src/components/chat/QueuePanel.tsx` |
| UI: загрузка истории, восстановление хода, очередь | `packages/ui/src/components/chat/ChatTab.tsx` |
| Документация | `docs/API_V2.md` §3.3/§5.5/§5.6/§5.7, `docs/arch_decisions/adr-118-message-stream-v2.md`, `AGENTS.md` (инвариант 26), `packages/core/AGENTS.md`, `packages/ui/AGENTS.md` |

## 11. Ссылки

- [ADR-118: Поток сообщений v2 — ход как последовательность шагов](./arch_decisions/adr-118-message-stream-v2.md)
- [ADR-123: Связь с сервером — фазовое состояние, гейт входа и офлайн-UX](./arch_decisions/adr-123-connection-state-and-offline-ux.md)
- [API_V2.md](./API_V2.md) §3 «Транспорт событий», §3.3 «Поток хода v2», §5.4 (`/meta`),
  §5.5 (сессии и приём), §5.6 (сообщения и DTO), §5.7 (очередь)
- [AGENTS.md](../AGENTS.md) — инвариант 26 «Цикл обработки сообщений»
- [packages/core/AGENTS.md](../packages/core/AGENTS.md) — «Поток сообщений v2 (ADR-118)»
- [packages/ui/AGENTS.md](../packages/ui/AGENTS.md) — «Чат: рендер хода (ADR-118)»,
  «Чат: отправка во время хода и очередь»
- [ADR-104: Вмешательство в ход (steering)](./arch_decisions/adr-104-mid-turn-steering.md)
- [ADR-009: SessionEventBus](./arch_decisions/adr-009-session-event-bus.md),
  [ADR-024: Единый транспорт](./arch_decisions/adr-024-eventhub-transport.md)
- [ADR-041: Таксономия ошибок LLM](./arch_decisions/adr-041-llm-error-taxonomy.md),
  [ADR-094: Наблюдаемость](./arch_decisions/adr-094-observability-metrics.md),
  [OBSERVABILITY.md](./OBSERVABILITY.md)
- [ADR-115: Мультимодальный ввод](./arch_decisions/adr-115-multimodal-input.md)
- [ADR-111: Фоновые прогоны](./arch_decisions/adr-111-background-subagent-sessions.md),
  [ADR-113: Фоновые процессы](./arch_decisions/adr-113-background-processes.md)
- [ADR-112: Вопрос пользователю посреди хода](./arch_decisions/adr-112-user-questions-mid-turn.md)
- [ADR-098: Деградированный режим хранилища](./arch_decisions/adr-098-storage-degraded-recovery.md),
  [PROP-105: Координация в нескольких репликах](./arch_decisions/prop-105-multi-replica-coordination.md)
- [ADR-077: Исполнитель и split-режим](./arch_decisions/legacy/adr-077-runtime-toolchain.md)
- [ADR-096: Слой хранения](./arch_decisions/adr-096-storage-layer.md),
  [ADR-092: Миграции и обслуживание](./arch_decisions/adr-092-instance-lifecycle-maintenance.md),
  [MAINTENANCE.md](./MAINTENANCE.md)
- [ADR-005: JSON-хранилище и атомарная запись](./arch_decisions/adr-005-json-storage.md)
- [ADR-155: Целостность истории как протокол](./arch_decisions/adr-155-history-protocol-integrity.md)

# Поток сообщений v2 (ADR-118) — core-специфика

Полная спецификация цикла обработки сообщений (приём → очередь → ход/шаги → финал, события, индикаторы, сценарии, карта файлов) — [../../docs/MESSAGE_FLOW.md](./MESSAGE_FLOW.md).

**Где живёт ход в коде (ADR-095, волна декомпозиции):** фазы вынесены из
`engine/orchestrator.ts` в `engine/orchestrator/phases/` — `process-setup` (подготовка/проверки
пары и прав), `process-early` (ранний пролог), `process-finalize` (финал), `tool-loop-start`
(пролог хода: принципал/проект/разрешённые агенты, каталог-worktree и периметр, режимы, хук
`message_received`, права, профили исполнения/браузера, `refreshRuntimeDeps`, ранние выходы),
`tool-loop-prepare`
(начало шага цикла Tool Use: отмена/сжатие/steering/бюджет/медиа-шов), `tool-loop-call`
(вызов провайдера и стрим шага: ресурсы шага, предохранитель контекстного окна,
`provider.chatAsync` и чанки, `part.delta`/`part.updated`, usage/стоимость шага, блоки
reasoning; исход — union `ok`/`cancelled`/`interrupted`/`error`), `tool-loop-outcome`
(исход шага: прерывание/«Стоп»/сбой/лимит вывода/финал — решением, а не `break`), `tool-loop-result`
(типы `ToolCall*`, события `tool_call.*`, IPI-фильтр), `tool-loop-permission`
(deny/doom-трек/карточка подтверждения), `tool-loop-plan` (разбор аргументов, права, журнал
решений, `ask`, план вызова), `tool-loop-commit` (персист результата, режим/проект,
`fs.changed`, сверка сегмента подтверждений и авто-грант) и `tool-loop-execute` (драйвер
батча: `step.tools.*`, сегменты, `runToolBatch`, `metadata.tool_results`). Состояние хода
(43 накопителя прогона/шага: usage/стоимость, аккумуляторы шага, флаги исхода, счётчики) —
`engine/orchestrator/tool-loop/cycle-state.ts` (`ToolLoopState`/`createToolLoopState`, ADR-095 шаг
O4a): в `_processMessage` один `const st = ...`, обращения — `st.foo`. Сборка
`ToolContext` — `engine/orchestrator/tool-context.ts` (единственная точка, 86 зависимостей
явно). Ранний путь ввода (кроме системных сообщений и micro-first) —
`engine/orchestrator/command-handlers.ts` (`handleCommand`/`handleDollarSkills`/`handleScriptRun`:
`/`-команды`, `$name`-скиллы, `!name args`-скрипты + их константы/хелперы, ADR-126), а
восстановление открытых tool-вызовов (ADR-155) — `engine/orchestrator/resume-open-calls.ts`
(`repairOpenCalls`).
Правило одно: в `orchestrator.ts` остаётся класс и скелет цикла, а шаг/фаза —
модуль с явным объектом депсов, без замыканий на `this` (замыкания разрешены только в
сборщике депсов на стороне фасада).

Модель хода: `Turn` (ход) → `Step` (один вызов LLM = **одно assistant-сообщение**) → `Part`.
Контракты — `shared/types/message-stream.ts` (`PromptAcceptedResponse`, `MessageStatus`,
`TurnStatus`, payload'ы событий, `InstanceCapabilities`, `supportsMessageModel`,
`MESSAGE_MODEL_QUERY_PARAM`). Приём и наблюдение разведены: приём — HTTP, наблюдение — шина событий.

- **Приём — всегда `202`.** `POST /api/v2/sessions/:id/prompt` отвечает
  `202 {messageId, mode, position}` и **не** отдаёт `text/event-stream`
  (`server/routes/sessions.ts`); обрыв соединения клиентом ход не прерывает. `messageId` — id
  принятого сообщения (клиентский `messageId` либо выданный сервером), он же уходит в
  `message.accepted`/`message.delivered`. В гибриде проксируется **только** `202`; ответ старой
  версии сервера → мягкая деградация `202 {messageId, mode:'queue', position:null}`.
- **Ввод в дочернюю сессию саб-агента запрещён (ADR-149, решение владельца).**
  Дочерняя сессия (`parentId` + `sessionOrigin: 'subagent'`) — ребёнок агента: её ведёт цикл
  саб-агента, а человек в неё не пишет. `POST /api/v2/sessions/:id/prompt` → **403
  `SUBAGENT_INPUT_BLOCKED`** (`SUBAGENT_INPUT_BLOCKED_CODE` в `@itphx/synth-shared`); любой
  `mode` (`queue`/`steer`/`interrupt`) — тот же отказ. Порядок проверок: пустой `content` →
  `400 VALIDATION_ERROR` (валидация тела — раньше запрета по типу сессии), непустой → 403;
  отказ срабатывает **до** любой записи (ни история, ни `pendingMessages`, ни `steerInbox`
  ребёнка не меняются) и **до** гибридного форвардинга — запрет решает локальная сторона.
  Тот же запрет — в WS-кадре `send_message` (`server/app/ws-events.ts`: кадр `error` с кодом,
  проверка **до** ack'а `queued` и постановки в очередь; managed-backend дублирует проверку в
  `backend/src/app/listen.ts`) и в `POST /api/v2/queue/:sessionId/steer`
  (`server/routes/queue.ts`: 403 до снятия сообщения из очереди). Единый предикат —
  `isSubagentChildSession` (`@itphx/synth-shared`), чтобы правило не разъезжалось между
  точками ввода. **Разрешённое:** доставка указаний **родительским агентом** (тул `task`,
  `delivery: steer|queue` — идёт мимо HTTP-роута, через `sessionManager` напрямую) и
  служебные пути восстановления — `POST /:id/resume-subagent` и `POST /:id/recovery/retry`
  (202, как прежде), авто-восстановление после рестарта (`startSubagentResume`) и дренаж
  очереди ребёнка в `engine/tools/task/run-cycle.ts`. Тексты ошибок — через
  `SessionRouteMessages.subagentInputBlocked`/`QueueRouteMessages.subagentInputBlocked`
  (managed — `errors.chat.subagentInputBlocked`, ru/en).
- **Контекст терминала в промпте (ADR-132).** Необязательное поле `context` тела
  `POST /api/v2/sessions/:id/prompt` — блок вывода терминала, который клиент шлёт
  **вместе с вопросом**: контекст — служебное user-сообщение (`engine/terminal/context-message.ts`),
  доставляется **перед** вопросом (`queue` — в историю, `steer` — первым в `steerInbox`);
  `mode:'interrupt'` + контекст → 400, отказ постановки вопроса → откат контекста.
- **Новые события.** Публикация — `engine/orchestrator/turn-events.ts` (единая точка
  `turn.*`/`step.*`/`part.*` и детерминированных `partId`: `msg:text:N`, `msg:reasoning:N`,
  `callId`), очередь — `queue/processor.ts`:
  `message.accepted` (адресное, `BusEvent.recipient = userId` отправителя),
  `message.enqueued` (адресное, **только владельцу/отправителю**: адресат — отправитель сообщения,
  иначе владелец сессии `ownerId ?? userId`; владельца нет — событие **не публикуется**
  (fail-closed, снимок с текстом в общий канал утекать не должен); со **снимком** сообщения:
  `messageId`, `delivery` `queue`/`steer`, `position`, `message` — id/role/author/content/parts/
  metadata/created_at, **без `ord`**, уже обфусцирован (ADR-036); публикуется один раз на сообщение —
  при отказе постановки события нет; `enqueueUserMessage` — `delivery:'queue'`,
  `enqueueSteerMessage` — `delivery:'steer'`; только для `role: user`),
  `queue.state` (`{pendingCount, steerCount}` — **без текста и автора**),
  `message.delivered` (`{messageId, ord, role, author?, principal?, turnId?}` — `turnId`
  аддитивный: ход сообщения, где сервер его знает: вмешательство на границе шага; у цикла
  сабагента ход ребёнка = id дочерней сессии),
  `turn.started`/`turn.finished`, `step.started`/`step.finished` (usage, стоимость, `attachments`,
  `debugInfo`, `timings`), аддитивные `step.tools.started`/`step.tools.finished` (исполнение
  инструментов шага: `callIds`, один раз на шаг с вызовами — до исполнения и после записи
  `metadata.tool_results`; `turn.finished` — после), `part.delta`/`part.updated` (upsert по
  `{messageId, partId}`).
- **Синхронизация мутаций (2026-11-02).** Роуты публикуют в канал сессии: `message.deleted`
  (`{message_id}`) — `DELETE /messages/:sessionId/:messageId`, batch `action:'delete'` и возврат
  сообщений из очереди (`POST /queue/:sessionId/return`); `message.updated`
  (`{message_id, pinned?|disabled?}`) — toggle/pin/batch/retry; `session.messages.cleared`
  (`{session_id}`) — `POST /sessions/:id/clear` (+ `queue.state{0,0}`); `plan.updated` — тул
  `plan_write`; `project.updated`/`project.deleted` (`{project_id}`) — `PUT`/`DELETE /projects/:id`
  один раз в **канал проекта** `project:<id>` (ADR-162; удаление — до удаления); `fs.changed` —
  HTTP-FS (`source:'http'`). Подробности — ADR-118 §4/§7, ADR-162.
- **Удалены без dual-emit:** `stream.chunk`, `stream.usage`, `stream.done`, `stream.interrupted`,
  `message.injected`, `message.queued`. Остаются `stream.start`, `stream.cancelled`, `stream.error`,
  `stream.retry`, `stream.ended`, `queue.stalled`, `steer.dropped`, `permission.*`, `tool_call.*`,
  `child.*`. ⚠️ **Остаток:** `message.added` (финальный assistant с усечённым текстом, вставки
  вложений тулов, дочерние сессии) пока публикуется — см. «Статус в коде» ADR-118.
- **Шаг = сообщение, «финал» = смена статуса.** Сообщение шага создаётся на `step.started` со
  `status: 'streaming'`, персистится инкрементально (`engine/orchestrator/stream-persistence.ts`),
  терминальный статус ставится на `step.finished`.
- **Терминальная ошибка основной сессии — без assistant-сообщения (решение владельца 2026-11-06).**
  `handleLlmFailure` (`engine/orchestrator/errors.ts`) **не создаёт assistant-сообщение**: шаг
  закрывается событиями (`step.finished error` → `turn.finished error`), пользователю — временная
  плашка `stream.error`/`StreamErrorPanel`. Фиксируются `metadata.last_error` на user-реплике,
  расход неудавшегося вызова как aux-вызов `source: 'llm-error'` (`engine/usage-accounting.ts`:
  счётчики сессии + роллап `usage` без `messages`) — один раз, когда повтора уже не будет, и
  **durable-запись причины остановки** (ADR-150, модули `engine/stop-reason.ts`/`stop-record.ts`). Частичный ответ до
  сбоя остаётся обычным ответом (draft `abort`, `metadata.interrupted`, бейдж «Прервано»).
  **Дочерние сессии пишут ту же durable-запись** (`run-cycle.ts`), а не сообщение `role: 'error'`:
  роль `error` больше не создаётся (legacy-записи рендерятся по-старому).
- **Снимок живого шага (ADR-118 §5).** `engine/live-stream-snapshot.ts` — in-memory снимок
  стримящегося шага (текст, reasoning, части), обновляется на каждом чанке и снимается на
  `step.finished`; отдаётся в DTO сессии как `current_stream.live` (аддитивно). Нужен, чтобы
  клиент открыл сессию посреди хода и увидел всё до текущего момента без ожидания дельты
  (переключение вкладок/reload/второй клиент). Не персистится: после рестарта источник — история. Вложения ответа (ADR-115) — в
  `step.finished.attachments` (`stream.done.attachments` больше нет).
- **Финал хода = последний шаг (ADR-118 §1).** Финальное assistant-сообщение несёт текст и
  reasoning **только последнего шага** (тексты прошлых шагов — в их сообщениях, дублей нет);
  tool-вызовы и результаты — в сообщении **своего** шага (`metadata.tool_results` → DTO
  `tool_calls`), в финале их нет; `metadata.intermediate_text_blocks` для сообщений хода
  (`step.turnId` задан) **не пишется** (legacy — только старые сообщения). DTO сессии несёт
  `current_stream.turn_id` (`turn_…` — id активного хода, `null` — хода нет): по нему клиент
  восстанавливает ход после reload (`stream_id` — не id хода); поле персистится в file-store
  (`current_stream.turn_id`) и PostgreSQL (тот же JSONB-документ).
- **`ord` — монотонный порядок.** Выдаётся при материализации записи в историю
  (`storage/message-write.ts`, `nextOrd`), **не перенумеровывается**; `seq` остаётся позиционным.
  DTO (`server/serialize.ts`) несёт `ord`/`turn_id`/`step_index`/`status`.
- **Временное состояние хода в сессии** (`Session`) — персистится в документе сессии
  (файловое хранилище и PostgreSQL — один и тот же JSONB-документ), чтобы переживало
  перезапуск инстанса и перезагрузку страницы: `session.retry` (ретрай хода),
  `session.current_stream` (снимок живого шага/активный ход) и
  **`session.pendingApprovals`** (ожидания подтверждения прав, ADR-029 — список
  `SessionPendingApproval`; появляется при публикации `permission.asked`, снимается при
  ответе/таймауте/отмене хода/каскадном отказе; после рестарта инстанса живой реестр
  ожиданий пуст, а этот список — источник восстановления: `GET /:id/permissions` отдаёт
  такие ожидания с `restored: true`, а ответ на них фиксируется **durable-решением** и
  исполняется резолвером начала хода (ADR-155, аддендум B2) — подробности в разделе
  «engine/permission/*»).
- **Шина** (`events/bus.ts`): адресная доставка по `BusEvent.recipient` (подписчик с чужим
  `recipient` событие не получает; широковещание — только для гибридного моста), **глобальный**
  монотонный `eventSeq` (сквозной по всем сессионным каналам инстанса — точка догона одна на
  инстанс, иначе события «хвостовой» сессии терялись) и кольцевой журнал для догона
  (`journalSince`; 200 событий на сессию, до 100 сессий). Инстансный канал (`pipeline.run.*`)
  номера не получает и в журнал не попадает; `latestEventSeq(sessionId)` — номер последнего
  события **этой** сессии; явный `opts.eventSeq` (удалённый источник) не ломает монотонность —
  `seq = max(глобальный счётчик + 1, явный)`.
- **Heartbeat'ы живости хода** (ADR-118 §5 addendum «живость хода», `engine/turn-heartbeat.ts`):
  `tool_call.progress` (такт `TOOL_PROGRESS_INTERVAL_MS` = 20 с, пока вызов исполняется) и
  `turnheartbeat` (`TURN_HEARTBEAT_INTERVAL_MS` = 20 с, предел `TURN_HEARTBEAT_MAX_MS` = 60 мин,
  публикация **только при тишине** — `EventBus.lastPublishAt(sessionId)`) — сигналы для индикатора
  UI на легальных паузах (foreground-инструмент до 10 минут, молчащий вызов модели). В историю они
  **не** пишутся, персиста/терминальных последствий нет; таймеры гасятся в `finally` (успех,
  ошибка, отмена, сбой) и `unref`-нуты. Порог тишины в UI (120 с) при этом **не** менялся.
- **`GET /api/v2/meta`** (`server/routes/meta.ts`, **без аутентификации**; монтируется и в core, и
  в backend; в обеих сборках публичен — общий allowlist `server/app/public-routes.ts`):
  `{messageModel: 2, eventSeq: true, replay: true, version}`; аддитивное `attachments`
  (ADR-115) — эффективные лимиты вложений (`enabled`/`modalities`/лимиты; `MetaRoutesDeps.getAttachments`
  читается на каждый запрос).
- **Признаки возможностей (`features`, PROP-125).** `MetaRoutesDeps.getFeatures` — резолвер
  `{remoteMcp?: boolean; users?: boolean}`; отсутствие поля/признака = «фичи нет» (fail-closed).
  **`features.users`** — признак, что инстанс обслуживает `/api/v2/users*` (управление
  пользователями): **managed backend — всегда `true`** (маршрут смонтирован в
  `packages/backend/src/routes/users.ts`); **core standalone (чистый) — `false`** (маршрута нет,
  проксировать нечего); **core в гибриде — `true` ровно тогда, когда удалённый backend
  подключён** — в `server/app/mount-routes.ts` это `getFeatures: () => ({ users: Boolean(getClient()) })`
  (`ctx.remote.getClient()` → `connection.client`; `null`, пока нет сессии), т.е. ровно то же
  условие, при котором работает прокси `/api/v2/users` (`REMOTE_PROXY_PREFIXES` в
  `server/proxy.ts`). Клиент не догадывается о наличии эндпоинта — читает признак из `/meta`.
- **Гейт версии клиента:** WS `/ws/events` без `messageModel=2` закрывается кодом `1008`
  (`messageModel=2 required`), SSE `GET /api/v2/events` отвечает `426 UPGRADE_REQUIRED`; догон —
  `?since=`/`Last-Event-ID`, SSE-кадр несёт `id: <eventSeq>`. Сессионного SSE нет —
  канал наблюдения один (глобальный `GET /api/v2/events`, ADR-118).
- **Истечение cookie-сессии закрывает долгоживущие каналы (B1).** Cookie standalone
  `synth_session` — формат **v3** (`{v:3, kind:'local'|'server', user?, iat}`, `iat` — секунды
  epoch, `auth/local.ts`): `getCurrentUser` проверяет подпись, затем возраст `now - iat`
  против **текущего** TTL (`LocalAuthConfig.sessionMaxAgeSeconds`, живой геттер runtime-настройки)
  и отклоняет v1/v2 (однократный `warn` — после обновления нужен перелогин); `iat` из
  будущего допускается ≤ 60 с (clock skew). Managed `user_session` — серверная, но в записи
  сессии тоже есть `iat`: сокращение TTL действует и на уже созданные сессии. WS
  (`server/app/ws-events.ts`, `backend/app/listen.ts`) перепроверяет сессию на каждом входящем
  кадре (клиент шлёт `ping` раз в 30 с) **и по таймеру** (`REAUTH_INTERVAL_MS` = 60 с,
  `ws-events.ts`; параметр `reauthIntervalMs` — для тестов): проверки «на кадре» недостаточно —
  при живом потоке событий (активный ход, фоновая работа) входящих кадров нет вовсе, и `4401`
  не приходил никогда (инцидент 2026-12-07: cookie истекла, UI не разлогинило). Таймер снимается
  в `cleanup()` и `unref()`-нут; SSE (`server/app/sse-events.ts`,
  `backend/app/sse-events.ts`) — на keepalive-такте (30 с, не зависит от трафика); истекло → WS
  `close(SESSION_EXPIRED_CLOSE_CODE = 4401, 'session expired')` (`events/bus.ts`), SSE —
  `controller.close()`. Истёкший кадр **не** обрабатывается (`send_message`/`permission_reply`
  не исполняются), подписки снимаются. `1008` остаётся несовместимостью модели сообщений;
  Bearer-креды (api-key/service-key) срока не имеют и по TTL не закрываются. Флаг `Secure` у
  cookie ставится **по схеме запроса** (`c.req.url` https либо `X-Forwarded-Proto` как фоллбек —
  заголовок может только ужесточить, но не снять защиту; `http-server.ts` берёт схему из
  `socket.encrypted`); управление — `auth.cookieSecure` (env `SYNTH_COOKIE_SECURE` приоритетнее,
  резолвер `resolveCookieSecure`), `false` — осознанный opt-out с однократным `warn`. Флаг
  ставится и на выдачу, и на удаление cookie (разные ключи cookie-jar).
- **Ограничитель частоты парольного входа (`server/rate-limit.ts`).** Свой in-memory лимитер
  (фиксированное окно, инъекция часов, ленивый TTL + `unref`-таймер, fail-open на пустом ключе,
  `max <= 0` — выключен) на `POST /auth/login`: настройка `auth.loginRateLimit {max, windowSeconds}`
  (дефолт 10/мин), превышение → `429 RATE_LIMITED` + `Retry-After`. Ключ — **socket-адрес пира**
  (`c.env.incoming.socket.remoteAddress` из `server/app/http-server.ts`), `X-Forwarded-For` — только
  когда peer-адреса нет: клиент-контролируемый заголовок иначе обходил бы лимит ротацией. За
  TLS-прокси без доверенного проброса адреса все клиенты делят бакет — лимит на периметре обязателен
  (`docs/KEYCLOAK.md` §6.5).
- **Миграция данных** — `storage/migrations.ts` (`migrateMessageStreamV2`, маркер
  `message-stream-v2`, запуск из `storage/instance-meta.ts`): построчно через `updateMessage`,
  идемпотентна, старые ответы разбиваются по итерациям; PostgreSQL — миграция `029`.
- **Миграция содержимого старых ходов** (`schemaVersion` 3) — `storage/migrations.ts`
  (`planMessageStepPartsCleanup` — чистая функция плана, `migrateMessageStreamV2StepParts`,
  маркер `migrations.message-stream-v2-step-parts`): reasoning/tool_results финала старого
  вида переносятся в сообщения своих шагов (слияние по `id` вызова), удаляется
  `intermediate_text_blocks`, у видимых шагов снимается `tool_chain`; миграция касается только
  основных сессий (`parentId == null`) — **старые** записи дочерних остаются монолитными,
  новые прогоны саб-агента пишут шаговую модель (см. следующий пункт), построчно и идемпотентно.
  **Видимость шагов с карточками** (`schemaVersion` 4) — `planVisibleStepCleanup` /
  `migrateMessageStreamV2VisibleSteps`, маркер `migrations.message-stream-v2-visible-steps`:
  `tool_chain` снимается у **любого** assistant-сообщения с непустым `metadata.tool_results`
  (независимо от `turnId`/`stepIndex`; `role: 'tool'` не трогается). Отдельный маркер нужен,
  потому что предыдущая миграция на существующих инстансах уже закрыта.
- **Шаговая модель дочерней сессии (новые прогоны).** Цикл саб-агента
  (`engine/tools/task/run-cycle.ts`) на каждой итерации собирает **свой** аккумулятор
  результатов (`stepToolResults`) и после исполнения батча точечно пишет
  `metadata.tool_results` в сообщение **своего** шага ребёнка (`persistChildStepToolResults`:
  `withLock` + `updateMessage`, идемпотентно, best-effort — ошибка записи прогон не роняет) —
  по образцу `_persistStepToolResults` основной сессии (ADR-144). Форма записи та же, что у
  элемента `allSubagentToolCalls` (`name`/`args`/`id`/`result`/`started_at`/`completed_at`/
  `iteration`); ветка `plan.kind === 'doom'` по-прежнему не попадает ни в сводку, ни в шаг.
  Финальный отчёт ребёнка **не агрегат**: в нём текст и reasoning только последней итерации,
  без `tool_results` и `intermediate_text_blocks`. `result.metadata` тула `task` сводку
  сохраняет (`tool_calls`/`reasoning`/`reasoning_blocks`/`intermediate_text_blocks`/
  `subagent_usage`) — на ней живёт карточка саб-агента в родителе. Миграция/бэкфилл старых
  записей дочерних сессий **не выполняется** (решение: чинятся только новые прогоны).
- **Отмена не теряет карточки инструментов.** В ветке отмены **между шагами**
  (`phases/process-finalize.ts`, `cancelledBeforeFinal`) результаты вызовов последнего шага
  точечно пишутся в его сообщение (`persistStepToolResults` → та же
  `_persistStepToolResults`), а не только передаются в финальное сообщение (там
  `metadata.tool_results` для сообщений хода не пишется). Иначе `question`, снятый «Стопом»,
  и другие вызовы исчезали из истории.
- **Адресация мутаций — только по `id` (ADR-118 §7)** (`server/routes/messages.ts`):
  `PATCH /:sessionId/:messageId/{toggle,pin}`, `DELETE /:sessionId/:messageId`,
  `POST /:sessionId/:messageId/retry`, `GET /:sessionId/:messageId/debug` и
  `POST /:sessionId/batch {messageIds[]}`; сообщение ищется по `id` под per-session
  локом, не найдено → `404 NOT_FOUND` (в `batch` — `{messageId, success:false}`),
  фоллбека на позицию/число в истории нет.
- **Перестановка очереди и точечная выдача сообщения (ADR-118 §4).**
  `POST /api/v2/queue/:sessionId/reorder {ids}` (`server/routes/queue.ts` →
  `queue/processor.ts` `reorderPendingMessages`): состав `ids` должен **точно** совпадать с
  `pendingMessages` под per-session локом, иначе `409 QUEUE_CHANGED` (клиент перечитывает),
  невалидный список — `400 VALIDATION_ERROR`; `steerInbox` не трогается (ADR-104),
  публикуется `queue.state`. `GET /api/v2/sessions/:id/messages/:messageId`
  (`server/routes/sessions.ts`) отдаёт одно сообщение тем же `serializeMessage`/
  `redactSecrets`; нет сообщения → `404 MESSAGE_NOT_FOUND`.
- **Возврат в поле ввода и атомарный захват сообщения (аддендум ADR-118 2026-12-02).**
  `POST /api/v2/queue/:sessionId/return` (`server/routes/queue.ts`) без параметров возвращает
  **только `queued`**; in-flight (`starting` — его `stream_id` совпадает с живым
  `current_stream.stream_id`) остаётся в очереди, а адресный возврат по `?id=` по нему →
  **`409 MESSAGE_RUNNING`** (`QUEUE_ERROR_CODES.messageRunning` из `shared/types/message-stream.ts`;
  проверка дважды — до мутации и внутри неё, иначе гонка возвращала выполняющееся сообщение).
  **Возвращать нечего — no-op:** `200 {texts: [], messages: []}`, при этом `blocked`/`currentStream`/
  `retry` **не снимаются**, `queueManager.stop` не зовётся, событий и аудита нет; снятие маркеров и
  остановка процессора — только когда хода нет (нет живого стрима **и** `isRunning() === false`).
  `404` в id-режиме — свой текст (`messageNotFoundId`), не «по индексу». Захват сообщения при
  старте хода — **только** `claimPending` (`queue/processor.ts`, единственный способ начать ход из
  очереди): проверка `status.queueStopped` + наличие элемента в `pendingMessages` + запись
  `blocked`/`currentStream` — **одна мутация** под локом порта; нет захвата — хода нет (без
  `stream.start` и материализации), иначе возврат в момент старта давал «призрачный ход».
  Исключение — recovery: сообщение с `metadata.resumed: true` захватывается, даже если его уже нет
  в очереди (его снял сам recovery).
- **События мутаций очереди и аудит `scope:'queue'` (2026-12-02).** `queue.state` остаётся
  **счётчиком**; факт мутации несут аддитивные события в **канал сессии**, без текста и вложений:
  `queue.returned` (`{count, ids[], mode: 'all'|'id'}` — `ids` — id элементов очереди),
  `queue.cleared` (`{count}`), `queue.steered` (`{id}`); типы — `shared/types/bus-events.ts`
  (`EventType`), payload'ы — `shared/types/message-stream.ts`. Те же мутации пишутся в журнал
  безопасности `scope:'queue'` (опция фабрики роутов `securityAudit`; нет записи — тихий пропуск,
  ошибка журнала не ломает ответ): действия `return`/`clear`/`steer`, `source:'runtime'`,
  `before:null`, `actor` — запросивший; `after` — `{sessionId, mode, ids, count}` /
  `{sessionId, count}` / `{sessionId, id, mode}`. Ни текста сообщений, ни вложений в журнале нет.
