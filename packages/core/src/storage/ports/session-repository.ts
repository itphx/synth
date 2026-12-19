import type { Message, Session, SessionMeta, SessionReference, StickyNote } from '@itphx/synth-shared';

export type { SessionMeta };

/**
 * Опции постраничного чтения истории (`SessionRepository.getMessagesPage`).
 *
 * Семантика — как у HTTP-контракта `GET /sessions/:id/messages` (ADR-118 §4):
 * без `before` отдаётся **последняя** страница (самые новые записи), с `before`
 * — записи строго старше курсора. `before` — **непрозрачное** для клиента
 * значение ключа порядка (то, что пришло в `nextBefore`), а не обязательно `seq`.
 */
export interface MessagesPageOptions {
  /** Размер страницы (последние `limit` записей выборки). */
  limit: number;
  /** Курсор: отдать записи строго старше этого значения ключа. */
  before?: number;
}

/**
 * Child-наборы сессии, которых **нет** в метаданных
 * (`SessionRepository.loadExtras`, ADR-148 этап 5).
 *
 * `references`/`stickyNotes` — отдельные child-таблицы PostgreSQL
 * (`session_references`/`sticky_notes`), поэтому `loadMeta`/`loadLight` их
 * вырезают: сводке сессии они нужны (`references`/`sticky_notes` в DTO), но
 * читать из-за них всю историю (`load`) — O(длины истории).
 */
export interface SessionExtras {
  /** Ссылки на другие сессии (порядок добавления — как у `getReferences`). */
  references: SessionReference[];
  /** Заметки сессии (`stickyNotes`). */
  stickyNotes: StickyNote[];
}

/**
 * Страница истории (`SessionRepository.getMessagesPage`) — форма совпадает с
 * `selectMessagePage` (нарезка полной истории в памяти), чтобы DTO не менялся
 * в зависимости от backend'а.
 */
export interface MessagesPage {
  /** Записи страницы в порядке истории (старые → новые). */
  messages: Message[];
  /** Есть ещё более старые записи за пределами страницы. */
  hasMore: boolean;
  /** Курсор следующей (более старой) страницы; `null` — старее нет. */
  nextBefore: number | null;
  /** Позиция первой записи страницы в **полной** истории (для `index` в DTO). */
  startIndex: number;
}

/**
 * Опции поиска по истории сессии (`SessionRepository.searchMessages`).
 *
 * Поиск — серверный, on-demand, без индекса: скан истории от новых к старым с
 * ранним стопом. `query` — сырой запрос (термины через пробел); нормализация
 * (термин ≥ 3 символов, lowercase, dedupe) — в реализации порта.
 */
export interface MessageSearchOptions {
  /** Сырой запрос: термины через пробел. */
  query: string;
  /** Число хитов на странице. */
  limit: number;
  /** Курсор: искать строго старше этого `seq` (seq последнего хита предыдущей страницы). */
  before?: number;
}

/** Один хит поиска по истории сессии. */
export interface MessageSearchHit {
  messageId: string;
  seq: number;
  role: 'user' | 'assistant';
  author?: string;
  createdAt: string;
  /** Фрагмент вокруг первого совпадения (±60 символов, пробелы схлопнуты). */
  snippet: string;
  /** Суммарное число вхождений всех терминов. */
  matchCount: number;
}

/**
 * Страница поиска по истории сессии (`SessionRepository.searchMessages`).
 *
 * `hasMore` — остались ли ещё совпадения старше; `nextBefore` — `seq` последнего
 * хита страницы (если `hasMore`, иначе `null`).
 */
export interface MessageSearchPage {
  hits: MessageSearchHit[];
  hasMore: boolean;
  nextBefore: number | null;
}

/**
 * Потолок хвоста истории (`SessionRepository.getMessagesTail`): больше записей
 * за один запрос не отдаётся — `n` выше **обрезается** по потолку, а не
 * отбрасывается (правило то же, что у `COLLECTION_LIMIT_MAX`).
 */
export const MESSAGES_TAIL_MAX = 1000;

/**
 * Привести `n` хвоста истории (`getMessagesTail`) к допустимому виду.
 *
 * Общее правило контракта для всех backend'ов: `NaN`/неположительное `n` → `0`
 * (пустой хвост, не исключение), `n` выше {@link MESSAGES_TAIL_MAX} (и
 * `Infinity`) — потолок.
 *
 * Потребители (`SessionManager.getMessagesTail`, файловая и in-memory
 * реализации) используют этот же помощник; PostgreSQL дублирует две строки
 * нормализации (`LIMIT`), потому что драйвер не тянет core рантаймом (ADR-097).
 */
export function resolveMessagesTailLimit(n: number): number {
  if (Number.isNaN(n)) return 0;
  const limit = Math.floor(n);
  if (limit <= 0) return 0;
  return Math.min(limit, MESSAGES_TAIL_MAX);
}

/** Опции `SessionRepository.mutateMeta`. */
export interface MutateMetaOptions<T = unknown> {
  /**
   * Обновить `updatedAt` перед записью (по умолчанию `true`). `false` — оставить
   * значение мутатора/снимка: нужно служебным проходам, которые не должны
   * «оживлять» сессию в списках.
   */
  touchUpdatedAt?: boolean;
  /**
   * Нужно ли писать результат (`false` — мутатор только посчитал/проверил,
   * запись не выполняется). По умолчанию пишем всегда (паритет с прежним
   * поведением).
   *
   * `shouldWrite(value) === false` → записи нет: ни строка `sessions`, ни
   * `updatedAt` не меняются, а `session` в результате — снимок метаданных
   * **до** мутатора (без алиасинга с хранилищем). Нужно веткам, которые
   * исторически ничего не сохраняли на no-op (пустой inbox, отказ по лимиту,
   * повторный архив и т.п.): иначе безобидная проверка «оживляла» бы сессию
   * в списках и перезаписывала строку впустую.
   */
  shouldWrite?: (value: T) => boolean;
}

/** Результат `SessionRepository.mutateMeta`. */
export type MutateMetaResult<T> =
  | { found: false }
  | { found: true; value: T; session: SessionMeta };

/** Опции `SessionRepository.mutateHistory`. */
export interface MutateHistoryOptions<T> {
  /**
   * Ожидаемый максимум `ord` в хранилище (оптимистичная блокировка). Если
   * фактический `MAX(ord)` в свежем снимке больше — история изменилась после
   * того, как вызывающий её прочитал: мутатор не вызывается, результат —
   * `stale`.
   */
  expectMaxOrd?: number;
  /**
   * Нужно ли писать результат (`false` — мутатор только посчитал/проверил,
   * запись не выполняется). По умолчанию пишем всегда.
   */
  shouldWrite?: (value: T) => boolean;
  /**
   * Обновить `updatedAt` перед записью (по умолчанию `true`). `false` —
   * запись истории выполняется, а время сессии остаётся прежним: нужно
   * служебным проходам (сжатие контекста, скользящее окно, state-сообщения
   * списка задач), которые не должны «оживлять» сессию в списках и перебивать
   * время настоящего изменения (паритет с прежним `saveSession`).
   */
  touchUpdatedAt?: boolean;
}

/** Результат `SessionRepository.mutateHistory`. */
export type MutateHistoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not_found' | 'stale' };

/** Опции `SessionRepository.mutateMessage`. */
export interface MutateMessageOptions {
  /**
   * Обновить `updatedAt` сессии при записи сообщения (по умолчанию `true`).
   * `false` — не менять `session.updatedAt`: нужно служебным меткам (метка
   * хода `turnId`, `last_error`), которые не должны «оживлять» сессию в
   * списках и перебивать время настоящего изменения.
   */
  touchUpdatedAt?: boolean;
}

/** Результат `SessionRepository.mutateMessage`. */
export type MutateMessageResult<T> =
  | { found: false }
  | { found: true; value: T; message: Message };

/**
 * Фильтр списка сессий. Доменный параметр, а не generic-KV: будущему SQL-бэкенду
 * (`@future-backend`) он транслируется в `WHERE` и позволяет вернуть «лёгкие»
 * метаданные без выгрузки `messages`. Файловая реализация вправе сканировать.
 */
export interface SessionFilter {
  projectId?: string;
  userId?: string;
  /** Поиск по заголовку и содержимому сообщений. */
  search?: string;
  /** `null` — только корневые (без `parentId`); `undefined` — без фильтра. */
  parentId?: string | null;
}

/**
 * Порт хранилища сессий (реализация — `FileStore`).
 *
 * Домен сессий делает именно эти выборки (видимость, поиск, пагинация),
 * поэтому порт — предметный, а не `get/put/list(key)`.
 *
 * ADR-118 §2: порядок записи в историю — **два** поля. `seq` — позиционный
 * (порядок в массиве истории, перенумеровывается при вставке/удалении),
 * `ord` — монотонный счётчик сессии: его выдаёт порт при материализации
 * записи (`appendMessage`) и он **иммутабелен** — ранее выданные значения не
 * перенумеровываются, обновление сообщения (`updateMessage`) его не перебивает.
 */
export interface SessionRepository {
  load(sessionId: string): Promise<Session | null>;
  /**
   * Полная замена сессии, включая историю (`messages`/`pendingMessages`/
   * `checkpoints` и прочие child-наборы). Семантика «перезаписать всё»
   * сохраняется для импорта/ветвления/материализации; для пошаговой
   * персистентности одного сообщения — `appendMessage`/`updateMessage`.
   */
  save(session: Session): Promise<void>;
  /**
   * Точечно добавить сообщение в конец истории (без перезаписи остальных).
   * Назначает `id` (если нет), `seq` = max(seq)+1, `origin` (если нет),
   * обновляет `session.updatedAt`. Возвращает сохранённое сообщение или `null`,
   * если сессии нет.
   *
   * ADR-118 §2: порт выдаёт **`ord`** — монотонный счётчик сессии
   * (`max(ord)+1`), в момент материализации записи в историю. `ord`
   * иммутабелен: ранее выданные значения не перенумеровываются (вставка в
   * середину не сдвигает нумерацию). `seq` при этом остаётся
   * **позиционным** (совместимость с `UNIQUE (session_id, seq)`).
   */
  appendMessage(sessionId: string, message: Message): Promise<Message | null>;
  /**
   * Точечно обновить существующее сообщение (полная замена изменяемых полей).
   * Цель — по `seq` (уникален в сессии), fallback по `id`. Не меняет `id`/`seq`/
   * `createdAt` исходной записи; обновляет `session.updatedAt`. Возвращает
   * обновлённое сообщение или `null`, если сессии/сообщения нет.
   *
   * ADR-118: `ord` исходной записи сохраняется — он иммутабелен после выдачи.
   * Для записи, которой `ord` ещё не выдан (legacy-строка), принимается
   * значение из обновления — так проставляет `ord` миграция данных.
   */
  updateMessage(sessionId: string, message: Message): Promise<Message | null>;
  /**
   * Атомарная правка **метаданных** сессии: чтение → синхронный мутатор →
   * запись под одним локом хранилища.
   *
   * Не читает и не пишет историю (`messages`/`checkpoints`) и связи
   * (`references`) — точечные записи сообщений (`appendMessage`) не теряются.
   * Это замена связке `load` + правка в памяти + `save`: `save` пишет переданный
   * снимок целиком и затирает параллельные точечные изменения (lost update).
   *
   * Семантика:
   * - мутатор **строго синхронный** (реализация под транзакцией/локом не ждёт
   *   I/O; async-мутатор считается ошибкой контракта);
   * - мутатор бросил — записи нет, ошибка пробрасывается;
   * - сессии нет — `found:false`, мутатор не вызывается;
   * - `opts.touchUpdatedAt` (по умолчанию `true`) выставляет `updatedAt` перед
   *   записью;
   * - `opts.shouldWrite(value) === false` → записи нет (`found:true`, `value` —
   *   как вернул мутатор, `session` — снимок **до** мутатора): ни строка
   *   `sessions`, ни `updatedAt` не меняются.
   *
   * Атомарность — **в пределах одного процесса** для FileStore и in-memory
   * реализаций (per-session `AsyncLock`): параллельные операции того же
   * процесса сериализуются. Межпроцессная координация есть только у PostgreSQL
   * (`pg_advisory_xact_lock` на сессию). Это ограничение, а не обещание
   * кластерной атомарности файлового хранилища.
   *
   * `stickyNotes` не входят в `SessionMeta` (в PostgreSQL это child-таблица —
   * правка заметок идёт своими операциями, не через `mutateMeta`).
   */
  mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>>;
  /**
   * Атомарная правка **истории** целиком: свежий полный документ читается
   * **внутри лока**, применяется синхронный мутатор, запись — атомарная.
   *
   * Инварианты:
   * - `seq` нормализуется позиционно `1..n` (порядок массива — порядок истории);
   * - `ord` ранее выданных сообщений **не** перенумеровывается (монотонный
   *   счётчик сессии, ADR-118 §2) — реализация его не трогает; сообщениям без
   *   конечного `ord` (добавлены мутатором/импортом) порт **выдаёт** `ord` сам,
   *   подряд в порядке массива, начиная с `max(ord среди сообщений с ord) + 1`
   *   (иначе сортировка по `ord` поставила бы их в начало истории);
   * - `id` сессии иммутабелен; при записи `updatedAt` обновляется, если не
   *   задано `touchUpdatedAt:false`;
   * - `opts.expectMaxOrd` — оптимистичная проверка: `MAX(ord)` в свежем снимке
   *   больше ожидаемого → `stale`, мутатор не вызывается;
   * - `opts.shouldWrite(value) === false` → запись не выполняется (`ok:true`,
   *   история **и** `updatedAt`/`seq` не меняются);
   * - мутатор бросил — записи нет, ошибка пробрасывается;
   * - сессии нет — `{ok:false, reason:'not_found'}`.
   *
   * Атомарность — **в пределах одного процесса** для FileStore и in-memory
   * реализаций (per-session `AsyncLock`); межпроцессная координация — только
   * PostgreSQL (`pg_advisory_xact_lock`). Снимок читается внутри критической
   * секции, поэтому параллельный `appendMessage` не теряется (lost update
   * исключён в рамках процесса).
   *
   * Для поточечной правки одного сообщения — `mutateMessage`/`updateMessage`,
   * для метаданных — `mutateMeta`: полная запись истории нужна только
   * операциям уровня «заменить/восстановить историю».
   */
  mutateHistory<T>(
    sessionId: string,
    mutator: (session: Session) => T,
    opts?: MutateHistoryOptions<T>,
  ): Promise<MutateHistoryResult<T>>;
  /**
   * Атомарная точечная правка **одного** сообщения по `id` (не по `seq`):
   * чтение → синхронный мутатор → запись под одним локом.
   *
   * `id`/`seq`/`createdAt`/`ord` исходной записи **иммутабельны** — изменения
   * этих полей мутатором игнорируются (как в `updateMessage`). Поздняя запись
   * черновика поверх терминального сообщения (`isStaleDraftWrite`) не
   * применяется: возвращается текущее сообщение, записи нет.
   *
   * Сессии/сообщения нет — `found:false`, мутатор не вызывается. Мутатор
   * бросил — записи нет, ошибка пробрасывается.
   *
   * `opts.touchUpdatedAt` (по умолчанию `true`) обновляет `session.updatedAt`
   * вместе с записью сообщения; `false` — запись сообщения выполняется, время
   * сессии остаётся прежним (служебные метки: `turnId`, `last_error`).
   */
  mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>>;
  /**
   * Точечное чтение метаданных сессии (**без истории**): `messages`/
   * `pendingMessages`/`checkpoints` пусты, child-таблицы не читаются. Нужна
   * путям записи, которым требуются только атрибуты сессии (например, оси
   * аналитики) и нельзя читать всю историю. В отличие от `listLight`, очередь
   * тоже не возвращается — нужна она только recovery/автозапуску.
   * @future-backend — одна выборка по PK без join child-таблиц (файловая
   * реализация всё равно разбирает JSON, но не десериализует сообщения).
   */
  loadLight(sessionId: string): Promise<Session | null>;
  /**
   * Метаданные сессии **с очередью** и без истории (`ADR-148` этап 2):
   * `messages`/`checkpoints`/`references`/`stickyNotes` пусты, а
   * `pendingMessages`/`steerInbox` — как в хранилище.
   *
   * Зачем отдельно от {@link loadLight}: `loadLight` очередь **не** отдаёт
   * (её контракт — атрибуты сессии), а сводка сессии (`GET /sessions/:id`) и
   * «Стоп» (`POST /sessions/:id/abort`) живут очередью: `pending_messages`
   * едет в DTO, `pending_count` — в `/status`, `status.queueStopped` — в
   * бейдж «Обработка остановлена». Читать из-за этого всю историю — O(длины
   * истории) на каждый чих (замеры: `abort` 10–19 с на 3829 сообщениях).
   *
   * Отличие от `loadLight` — только в очереди: обе операции читают **строку
   * сессии**, а не историю. В PostgreSQL очередь — jsonb-колонки самой
   * `sessions`, поэтому это одна выборка по PK; child-наборы
   * (`references`/`stickyNotes`) не читаются сознательно: их нет в горячих
   * путях, которым нужны метаданные (расширять — отдельным решением).
   *
   * Метод **опциональный** (`?`): у внешних/remote-реализаций его может не
   * быть — вызывающий (`SessionManager.getSessionMeta`) тогда падает на
   * {@link load}. @future-backend — та же выборка по PK, что у `loadLight`,
   * плюс очередь.
   */
  loadMeta?(sessionId: string): Promise<Session | null>;
  /**
   * Child-наборы сессии — `references`/`stickyNotes` — **без загрузки истории**
   * (ADR-148 этап 5).
   *
   * Зачем отдельно от {@link loadMeta}: эти наборы в PostgreSQL — child-таблицы
   * (`session_references`/`sticky_notes`), и `loadMeta` их сознательно не
   * читает. В сводке сессии (`GET /sessions/:id`), в списке заметок
   * (`GET /sessions/:id/notes`) и в ответах их мутаций они есть в DTO — без
   * отдельного метода пришлось бы грузить документ целиком (история →
   * O(длины истории)) ради двух маленьких наборов.
   *
   * Семантика:
   * - **пустые наборы** — валидный ответ (сессия есть, ссылок/заметок нет);
   * - `null` — **сессии нет** (роут отвечает 404, как и по метаданным);
   * - порядок ссылок — порядок добавления (`ordinal`, как у `getReferences`).
   *
   * @future-backend — две малые выборки по индексу `session_id` плюс проверка
   * существования сессии (в драйвере это дешевле любого `load`).
   * Файловая и in-memory реализации документные: читают запись целиком, потому
   * что иначе не умеют (выигрыша нет, метод ради контракта порта).
   *
   * Метод **опциональный**: нет его — вызывающий (`SessionManager.getSessionExtras`)
   * грузит документ сам.
   */
  loadExtras?(sessionId: string): Promise<SessionExtras | null>;
  /**
   * Страница истории **без загрузки всего документа** (ADR-148 этап 2).
   *
   * @future-backend — `WHERE session_id = $1 [AND ключ < $before]
   * ORDER BY ключ DESC LIMIT n` + число записей выборки (для `startIndex`).
   * Файловая и in-memory реализации отдают страницу из загруженного документа
   * (нарезка `selectMessagePage`) — поведение и DTO те же, выигрыша нет.
   *
   * Возвращает `null`, если сессии нет. Метод **опциональный**: нет его —
   * вызывающий сам грузит историю и режет её в памяти.
   */
  getMessagesPage?(sessionId: string, opts: MessagesPageOptions): Promise<MessagesPage | null>;
  /**
   * Поиск по истории сессии (серверный, on-demand, без индекса): скан от новых
   * к старым с ранним стопом.
   *
   * Ищутся реплики людей (`role: 'user'`, не служебные — `isServiceUserMessage`)
   * и текст ответов агента (`role: 'assistant'`); `hidden`/`ephemeral`/
   * `metadata.command` и пустой `content` исключаются. Термины — через пробел,
   * ≥ 3 символов, все термины AND, case-insensitive.
   *
   * Семантика страницы: `before` — `seq` последнего хита предыдущей страницы
   * (строго старше); `limit` — число хитов; `hasMore` — остались ли ещё
   * совпадения старше; `nextBefore` — `seq` последнего хита страницы (если
   * `hasMore`, иначе `null`); `null` — сессии нет.
   *
   * @future-backend — SQL по таблице `messages` (индекс `messages_content_trgm_idx`).
   * Файловая и in-memory реализации ищут по загруженному документу.
   *
   * Метод **опциональный**: нет его — вызывающий (`SessionManager.searchMessages`)
   * грузит документ и ищет в памяти (`searchMessagesInList`).
   */
  searchMessages?(sessionId: string, opts: MessageSearchOptions): Promise<MessageSearchPage | null>;
  /**
   * Сообщение по доменному `id` **без загрузки истории** (ADR-148 этап 4).
   *
   * `null` — сообщения нет. Отсутствие **сессии** отдельным `EXISTS` не
   * проверяется: результат тот же (`find` по истории несуществующей сессии
   * тоже даёт `null`), а лишний запрос нужен только для различия, которого
   * вызывающим не требуется (фоллбек в менеджере ведёт себя так же).
   *
   * `id` **не уникален** в пределах сессии (legacy-дубликаты): возвращается
   * первое вхождение в порядке истории (`seq`), как `find` по массиву
   * `session.messages`.
   *
   * @future-backend — `WHERE session_id = $1 AND id = $2 ORDER BY seq LIMIT 1`.
   * Файловая и in-memory реализации документные: читают историю целиком и ищут
   * в памяти (выигрыша нет, метод ради контракта порта).
   *
   * Метод **опциональный**: нет его — вызывающий грузит документ
   * (`SessionManager.getMessageById` — фоллбек на `load`).
   */
  getMessageById?(sessionId: string, messageId: string): Promise<Message | null>;
  /**
   * Число сообщений истории сессии без её загрузки; `null` — **сессии нет**
   * (пустая история — это `0`, а не `null`).
   *
   * Считается на месте (`COUNT(*)`), а **не** хранится счётчиком в метаданных:
   * счётчик дрейфует при диффной записи истории (ADR-148 этап 1) и требует
   * миграции на каждом пути записи — цена ошибки выше стоимости агрегата.
   *
   * @future-backend — `COUNT(*) FROM messages WHERE session_id = $1` вместе с
   * `EXISTS` по сессии (различить пустую историю и отсутствующую сессию).
   * Файловая и in-memory реализации считают по загруженной истории.
   *
   * Метод **опциональный**: нет его — вызывающий грузит документ.
   */
  countMessages?(sessionId: string): Promise<number | null>;
  /**
   * Суммарный размер медиа-вложений истории сессии (ADR-115: квота
   * `maxBytesPerSession`), байты; `null` — **сессии нет**.
   *
   * Учитываются части `image`/`audio`/`video`/`file` с `blobPath`; отсутствующий
   * `size` считается как `0` (паритет с разбором медиа-частей в
   * `server/routes/sessions.ts`). Текст, `reasoning` и `tool_*` не учитываются.
   *
   * @future-backend — агрегат по jsonb `messages.parts` без десериализации
   * документов: сумма `(p->'data'->>'size')::bigint` по элементам нужных типов.
   * Файловая и in-memory реализации суммируют по загруженной истории.
   *
   * Метод **опциональный**: нет его — вызывающий грузит документ.
   */
  sumMediaBytes?(sessionId: string): Promise<number | null>;
  /**
   * Хвост истории: последние `n` сообщений в порядке **возрастания** `seq`
   * (тот же порядок, что `session.messages`); `null` — **сессии нет**.
   *
   * `n` — целое: `NaN`/`<= 0` → пустой хвост `[]` (не исключение),
   * выше {@link MESSAGES_TAIL_MAX} (и `Infinity`) — обрезается по потолку
   * (нормализация — `resolveMessagesTailLimit`, одинаковая у всех backend'ов).
   * `n` больше длины истории — вся история.
   *
   * @future-backend — `ORDER BY seq DESC LIMIT n` с разворотом окна в порядок
   * истории. Файловая и in-memory реализации режут загруженную историю
   * (`selectMessagesTail`).
   *
   * Метод **опциональный**: нет его — вызывающий грузит документ.
   */
  getMessagesTail?(sessionId: string, n: number): Promise<Message[] | null>;
  delete(sessionId: string): Promise<void>;
  /**
   * Список сессий с фильтром; сортировка по `updatedAt` desc.
   * Возвращает **полную** сессию, включая историю (`messages`/`pendingMessages`/
   * `checkpoints`). Там, где история не нужна, использовать `listLight`.
   * @future-backend — фильтрация/сортировка в SQL; файловая реализация сканирует каталог.
   */
  list(filter?: SessionFilter): Promise<Session[]>;
  /**
   * **Лёгкий** список сессий: тот же набор id в том же порядке (`updatedAt` desc),
   * что у `list`, но **метаданные без истории** — `messages`/`checkpoints`
   * пусты, child-таблицы не читаются. **Очередь сохраняется**
   * (`pendingMessages`/`steerInbox`): она хранится в самой записи сессии, мала
   * и нужна recovery/автозапуску, иначе теряется in-flight сообщение.
   * Контракт общий для всех backend'ов (проверяется suite `storage/contract`).
   *
   * Использовать только там, где история сообщений не нужна (видимость,
   * подписки, архивация/TTL, чистка локов, учёт дерева, стартовое
   * восстановление очередей). Для выдачи сессии целиком — `load`/`list`.
   * @future-backend — выборка без join `messages`/child-таблиц (файловая
   * реализация всё равно десериализует запись целиком).
   */
  listLight(filter?: SessionFilter): Promise<Session[]>;
  /**
   * Поиск по содержимому (заголовок + сообщения). Возвращает **полную** сессию
   * (с `messages`): поиск идёт по тексту сообщений.
   * @future-backend — полнотекстовый поиск в БД; файловая реализация сканирует.
   */
  search(query: string, filter?: SessionFilter): Promise<Session[]>;
  exists(sessionId: string): Promise<boolean>;
  /**
   * Сессии пользователя (владелец = `userId` или один из `ownerIds`).
   * @future-backend — выборка по индексу владельца; сканирование — деталь файловой реализации.
   */
  listForUser(userId: string, ownerIds?: string[]): Promise<Session[]>;
  /**
   * «Свои + сессии проектов участия» (ADR-089, командная видимость).
   * @future-backend — JOIN по участию в проекте; файловая реализация сканирует.
   */
  listForUserScope(userId: string, projectIds: string[], ownerIds?: string[]): Promise<Session[]>;
  addReference(sessionId: string, ref: SessionReference): Promise<void>;
  removeReference(sessionId: string, refSessionId: string): Promise<void>;
  getReferences(sessionId: string): Promise<SessionReference[]>;
}
