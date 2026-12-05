/**
 * ADR-118 «Поток сообщений v2» — контрактная часть: модель хода
 * (Turn → Step → Part), контракт приёма сообщения и payload'ы новых событий
 * шины сессии.
 *
 * Модуль browser-safe: только типы и чистые функции, без node-зависимостей —
 * используется и в ядре, и в UI (сверка возможностей инстанса).
 *
 * Решения ADR-118, которые здесь закреплены:
 * - п. 3 — `POST /api/v2/sessions/:id/prompt` всегда отвечает `202
 *   {messageId, mode, position}` (см. `PromptAcceptedResponse`);
 * - п. 4 — набор новых событий (`message.accepted`/`queue.state`/
 *   `message.delivered`/`turn.*`/`step.*`/`part.*`) с payload'ами ниже;
 * - п. 5 — «финал» = смена статуса сообщения (`MessageStatus`), а не замена
 *   объекта;
 * - п. 8 — сверка возможностей клиента и сервера (fail-closed) через
 *   `GET /api/v2/meta` → `InstanceCapabilities`.
 */

import type { TokenUsage } from './llm.js';
import type { AuthorityPrincipal } from './authority.js';
import type { MessageRole, Part } from './message.js';

/**
 * ADR-118 §5: статус сообщения-хода. Assistant-сообщение создаётся на
 * `step.started` и живёт до `step.finished`; «финал» — это смена статуса.
 */
export type MessageStatus = 'streaming' | 'completed' | 'cancelled' | 'error';

/**
 * ADR-118 §3 / ADR-104: режим приёма сообщения.
 * - `queue` — по умолчанию: сообщение ждёт окончания текущего хода;
 * - `steer` — вмешательство в активный ход (применяется на границе шага);
 * - `interrupt` — прерывание генерации с продолжением того же хода.
 */
export type PromptMode = 'queue' | 'steer' | 'interrupt';

/**
 * ADR-118 §1: терминальный статус хода (`turn.finished`).
 * `stopped` — ход остановлен без ошибки (например, пустой содержательный ответ).
 */
export type TurnStatus = 'completed' | 'cancelled' | 'error' | 'stopped';

/**
 * ADR-118 §3: ответ `202` на `POST /api/v2/sessions/:id/prompt`.
 *
 * `position` — позиция в очереди; `null`, если сообщение уже материализовано
 * в истории (тогда `ord` уже выдан).
 */
export type PromptAcceptedResponse = {
  /** Идентификатор сообщения (выдаётся при приёме, ADR-118 §«Порядок»). */
  messageId: string;
  /** Режим приёма. */
  mode: PromptMode;
  /** Позиция в очереди либо `null` (сообщение уже в истории). */
  position: number | null;
  /**
   * ADR-118 §3 (аддитивно): снимок принятого сообщения — **уже в окончательном
   * виде**: раскрытые `#`-сниппеты (ADR-126 §4), части-вложения с серверными
   * id (ADR-115), метаданные (`snippetExpansions`/`secretRefs`/…).
   *
   * Зачем: реплика человека должна рисоваться сразу так, как она записана в
   * историю, а не «как набрана» — иначе раскрытие сниппетов, разметка и
   * миниатюры вложений появлялись только после перечитывания истории в конце
   * хода. Поля — те же, что у `message.enqueued` (без `ord`: записи в истории
   * ещё нет).
   *
   * Не пришло (старое ядро/отказ постановки) — клиент рисует реплику из того,
   * что набрано (прежнее поведение).
   */
  message?: EnqueuedMessageSnapshot;
};

/**
 * ADR-118 §4: payload адресного события `message.accepted`
 * (доставляется подписчику с `recipient === userId` отправителя).
 */
export type MessageAcceptedPayload = {
  messageId: string;
  mode: PromptMode;
  position: number | null;
};

/**
 * ADR-118 §4: элемент очереди сессии — **только идентификаторы и состояние**
 * (`queued` — ждёт; `starting` — взят в работу). Ни текста, ни автора (утечки
 * нет — как и у счётчиков).
 *
 * Два идентификатора, и это не избыточность:
 * - `id` — идентификатор **элемента очереди**, тот же смысл, что у
 *   `pending_messages[].id` и `queuereturned.ids`, то есть `Message.id`
 *   (сообщение очереди). Именно по нему клиент сопоставляет событие с уже
 *   показанной строкой панели очереди.
 * - `streamId` — идентификатор **потока** этого элемента (`metadata.stream_id`),
 *   по нему клиент связывает элемент с живым ходом
 *   (`current_stream.stream_id`) и снимает строку панели началом хода
 *   (`stream.start`); у обрабатываемого сообщения он совпадает с
 *   `current_stream.stream_id`.
 *
 * Почему разделили (репорт владельца): раньше `id` был **`stream_id`**. Совпадают
 * они только у реплики, принятой по HTTP (клиент присылает `streamId: messageId`),
 * а у служебных сообщений (`background_run_result` — отчёт фонового саб-агента,
 * ADR-111/ADR-113) `id` выдаётся свой, а `metadata.stream_id` проставляет
 * `enqueueUserMessage`/`requeueMessages` через `generateStreamId()`. Клиент хранит
 * строки панели с `id = Message.id` (DTO `pending_messages[].id`), поэтому при
 * `stream_id ≠ id` совпадения не было: статус `starting` не применялся, и уже
 * выполняемое сообщение висело в панели с меткой «В очереди» весь ход — до
 * ближайшего изменения счётчиков, которое заставляло перечитать состав.
 */
export type QueueItemState = {
  /** Идентификатор элемента очереди — `Message.id` (как `pending_messages[].id`). */
  id: string;
  /**
   * Идентификатор потока сообщения (`metadata.stream_id`) — **второй адрес**
   * строки панели очереди.
   *
   * Клиент держит поток у своей строки (`QueuedMessage.streamId`) и по нему
   * снимает строку событием `stream.start` (оно называет поток, а не элемент
   * очереди). Совпадение `id` и `streamId` — случайность реплики, принятой по
   * HTTP (клиент присылает `streamId: messageId`, ADR-118 §3); у служебных
   * сообщений (`background_run_result`, `requeue` steer-остатка) `stream_id`
   * выдаёт `enqueueUserMessage`/`requeueMessages` через `generateStreamId()`, и
   * без этого поля строку не снять ничем, кроме сверки состава.
   *
   * Необязательное: старое ядро поля не присылает вовсе (у него в `id` лежит
   * `stream_id`) — клиент тогда снимает строку по уточнённому из DTO потоку
   * (`pending_messages[].metadata.stream_id`) либо по `id`, как прежде.
   * Имя — camelCase, как остальные поля `QueueStatePayload` на проводе.
   */
  streamId?: string;
  status: 'queued' | 'starting';
  /**
   * Синтетический элемент: живой стрим без сообщения в очереди (взято в работу,
   * восстановлено после рестарта). Строки панели для него **нет** — клиент
   * обязан пропустить его при применении состава, иначе завёл бы фантомную
   * строку. Признак явный, а не «id == streamId»: у реплики, принятой по HTTP,
   * эти значения тоже совпадают, и эвристика путала бы её с синтетикой.
   */
  synthetic?: true;
};

/**
 * ADR-118 §4: состояние элемента очереди в DTO сессии — аддитивное поле
 * `pending_messages[].queue_status`.
 *
 * `starting` — сообщение **взято в работу** (его `metadata.stream_id` совпадает
 * с `current_stream.stream_id`), `queued` — ждёт следующего хода.
 *
 * Зачем в DTO: клиент показывает строки панели очереди **по этому полю**, а не
 * по позиции в массиве. Позиционная эвристика («первый элемент — сообщение
 * текущего хода») неверна: восстановленное после рестарта in-flight сообщение
 * обрабатывается первым, хотя его нет в `pendingMessages`
 * (`QueueProcessor._resumeMessage`), а перестановка очереди
 * (`reorderPendingMessages`) ставит его куда угодно. При эвристике UI отбрасывал
 * **реальную** строку очереди.
 *
 * Поле есть только у очереди (`pending_messages`), у истории (`messages`) его
 * нет. Клиент без поля работает как прежде — показывает все элементы очереди
 * (строка не теряется).
 */
export type PendingQueueStatus = 'starting' | 'queued';

/**
 * ADR-118 §4: payload события `queue.state` (канал сессии).
 * Несёт **только счётчики** — ни текста, ни автора (устранение утечки
 * `message.queued`).
 */
export type QueueStatePayload = {
  /** Сообщений в очереди. */
  pendingCount: number;
  /** Сообщений-вмешательств (`steer`/`interrupt`), ждущих применения. */
  steerCount: number;
  /**
   * Элементы очереди с их состоянием (`queued`/`starting`) — аддитивно.
   *
   * `id` — идентификатор **элемента очереди** (`Message.id`, тот же, что у
   * `pending_messages[].id` и `queuereturned.ids`): по нему клиент находит
   * строку панели очереди. Идентификатор потока (`metadata.stream_id`, для
   * обрабатываемого сообщения совпадает с `current_stream.stream_id`) едет
   * отдельным полем `streamId` — см. `QueueItemState`.
   *
   * **Синтетический элемент:** живой стрим без сообщения в очереди (взято в
   * работу, восстановлено после рестарта) добавляется как `starting` с
   * `id == streamId` (значение `stream_id`). Строки панели для него нет —
   * принимать его за строку нельзя (панель адресуется только
   * `pending_messages[].id`), иначе чужие строки перекрашивались бы или снимались.
   *
   * **Поле обязательное** (решение владельца 2026-12-05): пока оно было
   * необязательным, часть публикаторов отправляла только счётчики, и клиент не
   * узнавал, что строка взята в работу (`queued → starting` счётчики не
   * меняет) — панель держала выполняемое сообщение как «ожидающее», а лечилось
   * это сверкой состава по `GET /sessions/:id` с антишторм-подписью. Теперь
   * состав приходит **событием**: клиент применяет его (добавить/убрать/сменить
   * статус) без запроса, а DTO нужен только за текстами.
   */
  items: QueueItemState[];
};

/**
 * Машинные коды ошибок мутаций очереди сообщений (контракт ошибок API v2).
 */
export const QUEUE_ERROR_CODES = {
  /**
   * Сообщение уже **выполняется** в текущем ходе (взято процессором —
   * состояние `starting`): вернуть его в поле ввода нельзя, иначе человек
   * получил бы реплику, на которую уже отвечают. `POST
   * /queue/:sessionId/return?id=` отвечает `409` с этим кодом (тот же смысл,
   * что у `409` в `/queue/:sessionId/steer`).
   */
  messageRunning: 'MESSAGE_RUNNING',
} as const;

/** Машинный код ошибки мутации очереди. */
export type QueueErrorCode = (typeof QUEUE_ERROR_CODES)[keyof typeof QUEUE_ERROR_CODES];

/**
 * Режим возврата сообщений в поле ввода — поле `mode` события
 * `queuereturned` (и одноимённое поле записи аудита `scope:'queue'`).
 *
 * - `all` — «вернуть всё»: возвращены **все ждущие** (`queued`) элементы
 *   очереди; взятое в работу (`starting`) остаётся в очереди;
 * - `id` — возвращено ровно одно сообщение (адресация по `?id=`; устаревший
 *   `?index=` отдаётся тем же режимом — структурно это один элемент).
 */
export type QueueReturnMode = 'all' | 'id';

/**
 * Payload события `queuereturned` (канал сессии) — сообщения извлечены из
 * очереди и вернулись в поле ввода.
 *
 * **Без текста и вложений**: только ids элементов очереди и их количество.
 * Тексты приходят вызывающему в HTTP-ответе (`POST /queue/:id/return`), а
 * другие клиенты синхронизируют панель очереди по `queue.state`
 * (счётчики) и убирают user-копии из ленты по `message.deleted`.
 *
 * `ids` — идентификаторы **элементов очереди** (`Message.id` в
 * `pendingMessages`), а не id сообщений истории.
 */
export type QueueReturnedPayload = {
  /** Сколько сообщений реально вернулось (0 — мутации не было, события нет). */
  count: number;
  /** Идентификаторы возвращённых элементов очереди. */
  ids: string[];
  /** Режим возврата. */
  mode: QueueReturnMode;
};

/** Payload события `queuecleared` (канал сессии) — очередь очищена. */
export type QueueClearedPayload = {
  /** Сколько элементов очереди снято (0 — очередь уже была пуста). */
  count: number;
};

/**
 * Payload события `queuesteered` (канал сессии) — сообщение перенесено
 * «в разрыв» хода (ADR-104): снято из обычной очереди и положено в
 * `steerInbox`. Текста нет: снимок сообщения уже ушёл адресным
 * `message.enqueued`.
 */
export type QueueSteeredPayload = {
  /** id сообщения (элемента очереди), перенесённого во вмешательства. */
  id: string;
};

/**
 * ADR-118 §4: payload события `message.delivered` (канал сессии) —
 * сообщение материализовано в истории сессии.
 */
export type MessageDeliveredPayload = {
  /** Идентификатор сообщения. */
  messageId: string;
  /** Монотонный порядок записи (`Message.ord`). */
  ord: number;
  /** Роль сообщения. */
  role: MessageRole;
  /** Автор (display-строка) — для видимости очереди/вмешательств. */
  author?: string;
  /** Принципал ввода (ADR-106) — машиночитаемая атрибуция. */
  principal?: AuthorityPrincipal;
  /**
   * Идентификатор хода (`turn_id`), которому принадлежит сообщение.
   *
   * Аддитивно: поле появляется там, где сервер знает ход в момент
   * материализации (вмешательство, применённое на границе шага). Для реплики,
   * с которой ход только начинается, ход выдаётся позже оркестратором —
   * тогда `turnId` отсутствует, и клиент берёт его из `turn.started`.
   */
  turnId?: string;
};

/**
 * ADR-118 §4: снимок сообщения в событии `message.enqueued`.
 *
 * Те же поля, что отдаёт список сообщений, но **без `ord`**: сообщение ещё не
 * материализовано в истории — `ord` выдаётся только при записи.
 *
 * Снимок **уже обфусцирован** (обфускация выполняется в `enqueueUserMessage`
 * до постановки в очередь, ADR-036), а реальные значения секретов из
 * `metadata.secrets` вырезаются — в событии их быть не должно.
 */
export type EnqueuedMessageSnapshot = {
  /** Идентификатор сообщения (стабильный, выдаётся при приёме). */
  id: string;
  /** Роль сообщения. */
  role: MessageRole;
  /** Автор (display-строка). */
  author?: string;
  /** Текст сообщения. */
  content: string;
  /** Части сообщения (медиа — ссылка на blob, ADR-115). */
  parts?: Part[];
  /** Метаданные сообщения (маркеры `steer`/`interrupt`, тип фоновой работы). */
  metadata?: Record<string, unknown> | null;
  /** Время постановки в очередь (ISO). */
  created_at: string;
};

/**
 * ADR-118 §4: payload адресного события `message.enqueued` — сообщение
 * поставлено в очередь (или в очередь вмешательств) и ждёт материализации.
 *
 * Событие **адресное** (как `message.accepted`): `recipient` — владелец
 * сессии. В standalone пользователь один, поэтому видно всем локальным
 * клиентам — известное ограничение ADR-118.
 */
export type MessageEnqueuedPayload = {
  /** Идентификатор принятого сообщения (тот же, что в `202`/`message.accepted`). */
  messageId: string;
  /** Куда поставлено: `queue` — обычная очередь, `steer` — очередь вмешательств. */
  delivery: 'queue' | 'steer';
  /** Позиция в очереди (1-based); `null` — вмешательство очередь не занимает. */
  position: number | null;
  /** Снимок сообщения (уже обфусцированный). */
  message: EnqueuedMessageSnapshot;
};

/**
 * ADR-118 §1/§4: payload события `turn.started` (канал сессии) —
 * ход начался.
 *
 * `agentRole`/`provider`/`model` — **аддитивные** (старое ядро их не шлёт):
 * `stream.start` несёт эти поля только на **первой** попытке, а каждая
 * повторная попытка открывает новый ход (`turn.started`). Без них у
 * хода-повтора шапка ответа оставалась пустой до первого assistant-сообщения
 * (репорт владельца: «имя агента и модель появляются не сразу»).
 */
export type TurnStartedPayload = {
  /** Идентификатор хода. */
  turnId: string;
  /** Сообщение, которым ход начат (реплика пользователя). */
  messageId: string;
  /** Роль агента хода (`fixer`, `explore`, …) — для шапки ответа. */
  agentRole?: string;
  /** Имя провайдера хода — для шапки ответа. */
  provider?: string;
  /** Модель хода — для шапки ответа. */
  model?: string;
};

/**
 * ADR-118 §1/§4: payload события `turn.finished` (канал сессии) —
 * ход завершён терминальным статусом.
 */
export type TurnFinishedPayload = {
  turnId: string;
  status: TurnStatus;
};

/**
 * ADR-119: вид служебного шага (`step.started`/`step.finished`).
 *
 * `compression` — шаг служебного хода сжатия контекста (суммаризация или
 * компактизация). Такой шаг — не ответ агента: его `usage` — расход **вызова
 * сжатия** (весь транскрипт на входе), а не занятость контекстного окна.
 * Обычные шаги (ответ агента) вид не несут — поле необязательное.
 */
export type StepKind = 'compression';

/**
 * ADR-118 §1/§4: payload события `step.started` (канал сессии) —
 * шаг (один вызов LLM) начался; assistant-сообщение создаётся здесь.
 */
export type StepStartedPayload = {
  turnId: string;
  /** Индекс шага внутри хода (0-based). */
  stepIndex: number;
  /** Сообщение шага. */
  messageId: string;
  /**
   * ADR-119: вид служебного шага (аддитивно, необязательно).
   *
   * `compression` — шаг служебного хода сжатия контекста (суммаризация/
   * компактизация). Такой шаг — не ответ агента: его `usage` — расход
   * **вызова сжатия**, а не занятость контекстного окна. Обычные шаги
   * (ответ агента) поле не несут.
   */
  kind?: StepKind;
};

/**
 * ADR-118 §4: payload аддитивных событий `step.tools.started` /
 * `step.tools.finished` (канал сессии) — **исполнение инструментов шага**.
 *
 * Уточняет смысл `step.finished`: он остаётся «вызов LLM завершён» (ответ
 * получен и закрыт), а `step.tools.*` явно говорят UI, что шаг ещё работает —
 * инструменты его вызовов исполняются. Публикуются только для шагов с
 * непустым набором вызовов: ровно один `started` и один `finished`.
 */
export type StepToolsPayload = {
  turnId: string;
  /** Индекс шага внутри хода (0-based). */
  stepIndex: number;
  /** Сообщение шага (то же, что у `step.started`/`step.finished`). */
  messageId: string;
  /** `callId` исполняемых вызовов (порядок — как у модели). */
  callIds: string[];
};

/**
 * ADR-118 §4: вложение ответа шага (ADR-115, outbound) — **метаданные**
 * объекта, без байтов. Шлюз (Telegram/VK) забирает байты по sha256
 * (`GET /api/v2/attachments/:sha256`) и не обращается к сессии.
 */
export type StepAttachmentRef = {
  /** SHA-256 содержимого (адрес объекта в контуре вложений). */
  sha256: string;
  /** MIME по содержимому. */
  mime: string;
  /** Размер в байтах. */
  size: number;
  /** Имя файла (санитайз), если известно. */
  name?: string;
};

/**
 * ADR-118 §4: тайминги шага — снимок счётчика чанков на момент финала шага.
 * Число чанков и моменты первого/последнего чанка (мс от старта хода).
 */
export type StepTimings = {
  /** Число чанков шага. */
  chunks: number;
  /** Мс от старта хода до первого чанка. */
  firstChunkMs?: number;
  /** Мс от старта хода до последнего чанка. */
  lastChunkMs?: number;
};

/**
 * ADR-118 §4/§5: payload события `step.finished` (канал сессии) —
 * шаг завершён: статус сообщения + учёт токенов.
 *
 * Аддитивные поля `provider`/`model`/`costUsd`/`costCurrency` — данные для
 * наблюдаемости (ADR-094): счётчика ретраев (`synth_llm_retries_total`) и
 * стоимости (`synth_llm_cost_total`) больше нечего читать из удалённого
 * `stream.usage`/`stream.done` — шаг несёт их сам (один шаг = один вызов LLM,
 * поэтому сумма по шагам равна стоимости хода).
 *
 * `attachments`/`debugInfo`/`timings`/`agentRole` — перенос данных удалённых
 * `stream.done` в шаг: вложения ответа (ADR-115), отладочные данные
 * (ADR-070), тайминги чанков и роль агента.
 */
export type StepFinishedPayload = {
  turnId: string;
  stepIndex: number;
  messageId: string;
  /**
   * ADR-119: вид служебного шага (аддитивно, необязательно) — см.
   * `StepStartedPayload.kind`. `compression` — шаг служебного хода сжатия
   * контекста: его `usage` — расход вызова сжатия, а не занятость окна.
   */
  kind?: StepKind;
  /** Статус сообщения шага («финал» = смена статуса, ADR-118 §5). */
  status: MessageStatus;
  /** Расход токенов шага (замена `stream.usage`). */
  usage?: TokenUsage;
  /** Провайдер шага — для метрик (ретраи/стоимость), ADR-094. */
  provider?: string;
  /** Модель шага — для метрик (ретраи), ADR-094. */
  model?: string;
  /** Стоимость шага (в валюте `costCurrency`) — для `synth_llm_cost_total`. */
  costUsd?: number;
  /** Валюта стоимости шага (по умолчанию — USD). */
  costCurrency?: string;
  /** Роль агента шага — атрибуция в UI/аналитике. */
  agentRole?: string;
  /** Вложения ответа шага (ADR-115, outbound) — метаданные без байтов. */
  attachments?: StepAttachmentRef[];
  /** Отладочные данные шага (ADR-070) — payload debug-коллектора. */
  debugInfo?: Record<string, unknown>;
  /** Тайминги шага (число чанков, моменты первого/последнего). */
  timings?: StepTimings;
  /**
   * ADR-118 §2: `ord` сохранённой записи шага. Клиент узнаёт место шага в
   * истории сразу, не дожидаясь перечитывания: иначе шаг остаётся без ключа
   * порядка до конца хода, и сообщение, материализованное внутри хода
   * (вклинивание), встаёт выше шагов, записанных раньше него.
   */
  ord?: number;
  /**
   * ADR-119: содержимое шага в историю **не** попало (провал/отмена шага сжатия,
   * у которого нет записанного сообщения). Аддитивно: клиент удаляет живой
   * сегмент такого шага из ленты — иначе пузырь с обрывком резюме висит как
   * ответ агента до перезагрузки страницы.
   */
  discard?: boolean;
};

/**
 * ADR-118 §4: payload события `part.delta` (канал сессии) —
 * дельта одной части сообщения. Доставка — **upsert** по
 * `{messageId, partId}`, а не append (ADR-118 §«Идемпотентность доставки»).
 */
export type PartDeltaPayload = {
  messageId: string;
  partId: string;
  /** Поле части, которого касается дельта. */
  field: 'text' | 'raw';
  delta: string;
};

/**
 * ADR-118 §4: payload события `part.updated` (канал сессии) —
 * часть сообщения обновлена целиком (upsert по `{messageId, partId}`).
 */
export type PartUpdatedPayload = {
  messageId: string;
  partId: string;
  part: Part;
};

/**
 * ADR-118 §8: версия модели сообщений/потока, которую понимает клиент.
 * Инстанс сообщает свою версию в `GET /api/v2/meta`
 * (`InstanceCapabilities.messageModel`).
 */
export const MESSAGE_MODEL_VERSION = 2;

/**
 * ADR-118 §8: имя query-параметра, которым клиент заявляет свою модель
 * сообщений (`GET /api/v2/events?messageModel=2`).
 *
 * Константа живёт в `shared`, потому что её знают и клиент (UI/SDK), и
 * сервер (гибридный мост `RemoteEventBridge`, `remote/event-bridge.ts`).
 */
export const MESSAGE_MODEL_QUERY_PARAM = 'messageModel';

/**
 * ADR-115: эффективные лимиты вложений инстанса (`GET /api/v2/meta`).
 *
 * Источник — секция `attachments.*` с приоритетом env > runtime > config >
 * defaults (тот же резолвер, что у `AttachmentService`). Клиент использует
 * значения для предпроверки и текстов ошибок; истина — сервер.
 */
export type InstanceAttachmentCapabilities = {
  enabled: boolean;
  modalities: { image: boolean; pdf: boolean; audio: boolean; video: boolean };
  maxBytesPerFile: number;
  maxFilesPerMessage: number;
  maxBytesPerSession: number;
};

/**
 * ADR-118 §8: возможности инстанса (`GET /api/v2/meta`).
 *
 * `messageModel` — версия модели сообщений; `eventSeq` — события нумеруются
 * глобально в пределах инстанса (догон по `Last-Event-ID`/`?since`); `replay` —
 * доступен догон по журналу событий; `version` — версия инстанса.
 */
export type InstanceCapabilities = {
  messageModel: number;
  eventSeq: boolean;
  replay: boolean;
  version: string;
  /** ADR-115: эффективные лимиты вложений (аддитивно; старые клиенты игнорируют). */
  attachments?: InstanceAttachmentCapabilities;
  /**
   * PROP-125: возможности инстанса (аддитивно; старые клиенты игнорируют).
   * `remoteMcp` — признак поддержки `/api/v2/mcp/remote/*` и relay-режима.
   *
   * `users` — признак, что инстанс **обслуживает `/api/v2/users*`**
   * (управление пользователями):
   * - managed backend — всегда `true` (маршрут смонтирован в backend);
   * - core standalone (чистый) — `false` (маршрута нет, проксировать нечего);
   * - core в гибриде — `true` **ровно тогда, когда удалённый backend
   *   подключён** (тогда локальный core проксирует `/api/v2/users` на него).
   *
   * Отсутствие поля/признака = «фичи нет» (fail-closed, как `remoteMcp`).
   */
  features?: { remoteMcp?: boolean; users?: boolean };
};

/**
 * ADR-118 §8: поддерживает ли инстанс текущую модель сообщений.
 *
 * Сверка **fail-closed**: отсутствие поля `messageModel` (старый инстанс) или
 * иное значение → `false` (отказ подключения, а не тихая деградация).
 */
export function supportsMessageModel(
  capabilities: Partial<InstanceCapabilities> | null | undefined,
): boolean {
  return capabilities?.messageModel === MESSAGE_MODEL_VERSION;
}
