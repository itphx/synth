/**
 * Ось состояния «история сообщений» стора транспорта (ADR-095, шаг T1
 * декомпозиции `transportStore.ts`).
 *
 * Здесь всё, что связано со **снимком истории** (`GET /sessions/:id/messages`):
 * политика перечитывания и окно коалесинга (ADR-118 §4), single-flight загрузка,
 * сведение снимка с живым состоянием (`mergeServerMessages`/`mergeKnownMessage`),
 * курсор «Загрузить старые» (`applyHistoryPage`) и восстановление границ живого
 * хода из снимка (ADR-118 §5).
 *
 * Границы оси:
 * - своего состояния у модуля нет: лента и курсор живут в `useChatStore`
 *   (`messagesBySession`/`historyPageBySession`/`turnBySession`), модуль только
 *   пишет в них через аксессоры стора — доменных портов здесь нет и не нужно;
 * - **обратного импорта** из `transportStore.ts` нет: иначе цикл «фасад ↔ ось».
 *   Фасад (`stores/transportStore.ts`) реэкспортирует публичные имена оси и
 *   импортирует нужные ему (`mergeHistory`/`applyHistoryPage`/`mergeServerMessages`/
 *   `requestHistoryRefresh`/…);
 * - логика перенесена **дословно** (ADR-148: страница истории из таблицы,
 *   троттлинг перечитывания на событиях, детект «дыр» по `ord`); ADR-144/ADR-155 —
 *   история остаётся протоколом: мерж не создаёт сообщений «между» открытым
 *   батчем `tool_calls` и его `tool`-результатами.
 */

import { useChatStore, withServerTime, type MessageData } from '../chatStore'
import { turnHasContent } from '@/lib/messageParts'
import { MESSAGES_PAGE_LIMIT, type MessageListResponse } from '@/lib/api/messages'
import { synthApi } from '@/lib/api/synthApi'
import { asNonEmptyString, isTerminalMessageStatus } from './primitives'

/**
 * Политика перечитывания истории сессии (ADR-118 §4).
 *
 * `GET /sessions/:id/messages` на сервере читает **весь** документ сессии
 * (замер: 14 с на истории 3829 сообщений), поэтому перечитывание — не
 * бесплатная операция и не может быть реакцией на каждое событие хода.
 * Правила:
 *
 * - **терминальные события хода** (`turn.finished`, терминальный
 *   `stream.error` с `can_retry: false`, `streamended`/`stream_ended`) —
 *   перечитывание нужно, но **коалесцируется** окном: см.
 *   {@link requestHistoryRefresh} и {@link HISTORY_REFRESH_MIN_INTERVAL_MS};
 * - **явный запрос** человека/кода (инициализация вкладки чата, кнопки,
 *   повтор после ошибки, сжатие контекста) — {@link mergeHistory} сразу, без
 *   окна: вызывающий ждёт результат;
 * - **промежуточные события** хода (`step.finished`, `tool_call.*`,
 *   `subagent.*`, `part.*`) перечитывание **не** запрашивают: контент шага
 *   приходит догоном событий (`part.delta`/`part.updated`) и живёт в
 *   live-частях, а сверка с историей делается один раз за ход;
 * - точечные пути (`message.deleted`, `message.updated`) работают по `id` и
 *   перечитывания не требуют; `session.messages.cleared` — авторитетный
 *   снимок (`setMessages`), а не мерж (`mergeHistory`).
 */

/**
 * Окно коалесинга перечитываний истории одной сессии, мс.
 *
 * Терминальные события хода приходят **пачкой**: `turn.finished` + следом
 * `streamended`, при ошибке — `stream.error` + `turn.finished`. Без окна
 * каждое из них запускало свой `GET /sessions/:id/messages` (на живой сессии —
 * 113 запросов за 30 минут, а сервер на каждый такой запрос читает весь
 * документ сессии). Окно склеивает пачку в **один** запрос.
 *
 * Свежесть ленты от этого не страдает: терминальные события несут всё нужное
 * для видимого состояния (статусы/части живут в сторе), а историю перечитает
 * следующий терминал, явный запрос (кнопка, инициализация вкладки, сжатие
 * контекста) или реконнект. Значение — компромисс: пачка терминалов одного
 * хода (~1 с) схлопывается, а соседние ходы (шаг tool-loop идёт секунды) друг
 * друга не глушат.
 */
export const HISTORY_REFRESH_MIN_INTERVAL_MS = 1500

/**
 * ADR-118 §4/§5: **явно** подтянуть историю сессии и свести её с живым
 * состоянием (кнопка, инициализация вкладки, повтор после ошибки, сжатие
 * контекста). Окно коалесинга здесь не применяется — вызывающий ждёт
 * результат.
 *
 * Загрузка истории — **single-flight** на сессию: пока идёт одна, следующие
 * запросы не запускаются — вместо них помечается «нужен ещё один после
 * завершения» (trailing run). Данные применяются полностью: обещание
 * вызывающего резолвится после последнего прогона.
 *
 * Ключ сведения — `id` сообщения:
 * - сообщения в сторе нет — берём запись сервера как есть;
 * - сообщение уже в сторе (живое) — **сервер — источник истины** по
 *   содержимому (части/контент/статус/метаданные): без этого финальное
 *   сообщение осталось бы с пустыми частями (live-части снимаются на финале
 *   шага). Клиентские поля, которых у сервера нет (маркер доставки и т.п.),
 *   сохраняются.
 *
 * Серверные `null`/`undefined` **не затирают** живые значения сообщения
 * (`status`/`turn_id`/`step_index`/`parts`/`content`): иначе мерж истории
 * снимал индикатор текущего хода и выпадал сегмент из блока хода. Для
 * сообщения со статусом `streaming`, у которого сервер **ещё не зафиксировал
 * финал** (нет терминального `status`), части и контент вообще не
 * перезаписываются — источник там живой (live).
 *
 * Ошибка сети молча игнорируется: история — уточнение, а не источник правды о
 * ходе (живой ход восстанавливается из событий). Результат — `true`, если
 * история сведена с живым состоянием.
 */
export function mergeHistory(sid: string): Promise<boolean> {
  const state = historyMergeState(sid)
  if (state.running) {
    // Загрузка уже идёт — второй запрос не запускаем: помечаем «нужен ещё
    // один после завершения» (trailing run).
    state.pending = true
    return new Promise<boolean>((resolve) => { state.waiters.push(resolve) })
  }
  state.running = true
  state.pending = false
  return new Promise<boolean>((resolve) => {
    state.waiters.push(resolve)
    void runHistoryMergeLoop(sid, state)
  })
}

/** Состояние single-flight загрузки истории по сессиям. */
interface HistoryMergeState {
  /** Идёт ли сейчас загрузка истории. */
  running: boolean
  /** Нужен ещё один прогон после текущего. */
  pending: boolean
  /** Ожидающие промисы вызывающих. */
  waiters: Array<(ok: boolean) => void>
  /**
   * Когда последний раз **запускался** запрос истории (`Date.now()`, мс);
   * `0` — ещё не запускался. Нужен окну коалесинга
   * ({@link HISTORY_REFRESH_MIN_INTERVAL_MS}).
   */
  lastAttemptAt: number
}

const historyMergeStates = new Map<string, HistoryMergeState>()

function historyMergeState(sid: string): HistoryMergeState {
  let state = historyMergeStates.get(sid)
  if (!state) {
    state = { running: false, pending: false, waiters: [], lastAttemptAt: 0 }
    historyMergeStates.set(sid, state)
  }
  return state
}

/** Один прогон: загрузка истории + сведение её с живым состоянием. */
async function fetchHistory(sid: string, state: HistoryMergeState): Promise<boolean> {
  // Время **попытки**, а не успеха: неудачный запрос тоже открывает окно —
  // иначе недоступный сервер превращал бы перечитывание в цикл повторов.
  state.lastAttemptAt = Date.now()
  try {
    const r = await synthApi.getSessionMessages(sid, { limit: MESSAGES_PAGE_LIMIT })
    applyHistoryPage(sid, r)
    return true
  } catch {
    return false
  }
}

/**
 * Цикл прогонов загрузки: пока во время загрузки пришли новые запросы —
 * нужен ещё один прогон (иначе последние изменения остались бы незамеченными).
 */
async function runHistoryMergeLoop(sid: string, state: HistoryMergeState): Promise<void> {
  let ok = false
  for (;;) {
    ok = await fetchHistory(sid, state)
    if (!state.pending) break
    state.pending = false
  }
  state.running = false
  const waiters = state.waiters.splice(0)
  for (const resolve of waiters) resolve(ok)
}

/**
 * Запросить перечитывание истории по **терминальному событию хода**
 * (`turn.finished`, терминальный `stream.error`, `streamended`).
 *
 * В отличие от {@link mergeHistory} (явный путь) запрос коалесцируется окном
 * {@link HISTORY_REFRESH_MIN_INTERVAL_MS}: пачка терминальных событий одного
 * хода даёт **один** `GET /sessions/:id/messages`. Запрос, попавший в окно,
 * не ставится в очередь и не теряется для ленты: терминальные события уже
 * применили статусы/части, а историю перечитает следующий терминал или явный
 * путь.
 */
export function requestHistoryRefresh(sid: string): void {
  const state = historyMergeState(sid)
  // Окно: запрос истории уже запускался меньше `HISTORY_REFRESH_MIN_INTERVAL_MS`
  // назад — пачка терминальных событий хода даёт один запрос. Сюда же попадает
  // и случай «загрузка ещё идёт»: её `lastAttemptAt` тоже внутри окна.
  if (Date.now() - state.lastAttemptAt < HISTORY_REFRESH_MIN_INTERVAL_MS) return
  void mergeHistory(sid)
}

/**
 * Сброс состояния загрузки/коалесинга истории (тесты; между наборами оно
 * держится модулем).
 */
export function __resetHistoryMergeForTests(): void {
  historyMergeStates.clear()
}

/** Свести загруженную историю с живым состоянием стора. */
/**
 * Применить снимок страницы истории: свести его с живым состоянием сессии и
 * обновить курсор «Загрузить старые».
 *
 * Курсор — **единая точка** обновления: сюда приходят первичная загрузка
 * сессии, `mergeHistory` (финал хода/ошибка хода/сжатие контекста) и
 * переподключение. Снимок последней страницы не знает про старые страницы,
 * догруженные пользователем, поэтому после первой догрузки (`expanded: true`)
 * курсор не трогается. Пока флаг не поднят, снимок — источник истины и по
 * курсору: иначе `has_more: false` из первой (маленькой) истории «залипал»
 * навсегда и кнопка не возвращалась, когда история вырастала.
 */
export function applyHistoryPage(sid: string, response: MessageListResponse): void {
  mergeServerMessages(sid, response.messages, {
    hasMore: response.has_more,
    nextBefore: response.next_before,
  })
  const chat = useChatStore.getState()
  const page = chat.historyPageBySession[sid]
  if (page?.expanded === true) return
  const next = {
    hasMore: response.has_more === true,
    nextBefore: typeof response.next_before === 'number' ? response.next_before : null,
    expanded: false as const,
  }
  // No-op guard: снимок приходит на каждый `mergeHistory` (терминал хода,
  // явный запрос) — не создаём новый объект (и не дёргаем перерендер ленты),
  // если курсор тот же.
  if (page && page.hasMore === next.hasMore && page.nextBefore === next.nextBefore) return
  chat.setHistoryPage(sid, next)
}

/**
 * ADR-118 §1: результат инструмента из **истории** — скрытое `tool`-сообщение
 * (`metadata.tool_chain: true`, в ленте не рисуется) с `tool_call_id`.
 */
interface HistoricalToolResult {
  content: string
  isError?: boolean
  completedAt?: string
}

/**
 * Собрать результаты завершённых инструментов по id вызова.
 *
 * Результаты живут отдельными сообщениями `role: 'tool'` (у родителя и
 * саб-агента — одинаково); `MessageList` их скрывает (`tool_chain`). Карточка
 * же строится из `tool_calls` assistant-сообщения, где `result` нет (ADR-118:
 * `tool_results` в сообщение шага не пишутся). Без сведения после перезагрузки
 * карточка не знает результата и «мигает»/висит без него.
 */
function collectHistoricalToolResults(messages: MessageData[]): Map<string, HistoricalToolResult> {
  const results = new Map<string, HistoricalToolResult>()
  for (const m of messages) {
    if (m.role !== 'tool') continue
    const metadata = (m.metadata ?? {}) as Record<string, unknown>
    const id = asNonEmptyString(m.tool_call_id)
      || asNonEmptyString(metadata.call_id)
      || asNonEmptyString(metadata.tool_call_id)
    if (!id || results.has(id)) continue
    const isError = metadata.isError === true || metadata.is_error === true
    results.set(id, {
      content: typeof m.content === 'string' ? m.content : '',
      ...(isError ? { isError: true } : {}),
      ...(m.created_at ? { completedAt: m.created_at } : {}),
    })
  }
  return results
}

/**
 * ADR-118 §1: историческое сведение результатов инструментов в `tool_calls`
 * assistant-сообщений (для ленты из снимка истории).
 *
 * Меняются только `tool_calls` (и только там, где результата ещё нет);
 * `parts`/live-части не трогаются — живая часть приоритетнее и в рендере
 * перекрывает dto-снимок. Неизвестный `call_id` оставляет вызов как есть.
 */
function hydrateHistoricalToolResults(messages: MessageData[]): MessageData[] {
  const results = collectHistoricalToolResults(messages)
  if (results.size === 0) return messages
  return messages.map((message) => {
    if (message.role !== 'assistant' || !message.tool_calls?.length) return message
    let changed = false
    const toolCalls = message.tool_calls.map((call) => {
      if (!call?.id || call.result) return call
      const result = results.get(call.id)
      if (!result) return call
      changed = true
      return {
        ...call,
        result: {
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        },
        ...(call.completed_at ? {} : (result.completedAt ? { completed_at: result.completedAt } : {})),
      }
    })
    return changed ? { ...message, tool_calls: toolCalls } : message
  })
}

/**
 * Свести **снимок истории** с живым состоянием сессии (ADR-118 §5).
 *
 * Используется загрузкой сессии (`ChatTab`): снимок сервера — уточнение, а не
 * источник правды о ходе. Прямой `setMessages` затирал живое состояние более
 * старым снимком (переключение сессий во время хода: контент «мелькал» и
 * пропадал до следующего чанка). Здесь:
 *
 * - сообщения с известными id сливаются (`mergeKnownMessage`) — серверные
 *   `null`/`undefined` и **более бедный** снимок не затирают живой текст/части;
 * - новые сообщения добавляются;
 * - границы идущего хода восстанавливаются (идемпотентно).
 */

/**
 * Метаданные страницы истории, если снимок — **страница**, а не вся история.
 *
 * `hasMore === true` — снимок покрывает только последнюю страницу: сообщения
 * старше её нельзя считать удалёнными на сервере (иначе догрузка старых
 * страниц «съедала» бы их при любом мерже). `hasMore === false` — снимок
 * авторитетен по всему составу.
 */
export interface HistoryPageInfo {
  /** Есть ли сообщения старше загруженной страницы. */
  hasMore?: boolean
  /** Курсор следующей (более старой) страницы — минимальный `seq` страницы. */
  nextBefore?: number | null
}

/**
 * Границы снимка истории — что именно покрывает снимок.
 *
 * `seq` — позиционный ключ сообщения, но в legacy-данных он может быть `0` или
 * немонотонным (десятки записей с `seq: 0` вперемешку), поэтому граница
 * страницы по нему недостоверна. `index` — абсолютная позиция сообщения в
 * **полной** истории (поле DTO, ADR-118), она есть и у legacy-записей, поэтому
 * границы надёжнее определять по ней. `ord` — монотонный порядок записи
 * (современные данные).
 *
 * Считаются только конечные числа; иначе граница считается отсутствующей.
 */
interface SnapshotBounds {
  minIndex: number | null
  maxIndex: number | null
  minSeq: number | null
  maxSeq: number | null
  maxOrd: number | null
}

function snapshotBounds(messages: MessageData[]): SnapshotBounds {
  const bounds: SnapshotBounds = {
    minIndex: null,
    maxIndex: null,
    minSeq: null,
    maxSeq: null,
    maxOrd: null,
  }
  for (const m of messages) {
    if (typeof m.index === 'number' && Number.isFinite(m.index)) {
      if (bounds.minIndex === null || m.index < bounds.minIndex) bounds.minIndex = m.index
      if (bounds.maxIndex === null || m.index > bounds.maxIndex) bounds.maxIndex = m.index
    }
    if (typeof m.seq === 'number' && Number.isFinite(m.seq)) {
      if (bounds.minSeq === null || m.seq < bounds.minSeq) bounds.minSeq = m.seq
      if (bounds.maxSeq === null || m.seq > bounds.maxSeq) bounds.maxSeq = m.seq
    }
    if (typeof m.ord === 'number' && Number.isFinite(m.ord)) {
      if (bounds.maxOrd === null || m.ord > bounds.maxOrd) bounds.maxOrd = m.ord
    }
  }
  return bounds
}

/**
 * Сообщение **вне загруженной страницы**: снимок (`has_more: true`) его не
 * покрывает, поэтому удалённым на сервере считать его нельзя.
 *
 * Приоритет — `index` (абсолютная позиция в полной истории). Fallback на `seq`
 * — только когда `index` нет у сообщения или у снимка: `seq` в legacy-данных
 * бывает `0`/немонотонным и границу не задаёт.
 */
function isOutsideLoadedPage(m: MessageData, bounds: SnapshotBounds): boolean {
  if (typeof m.index === 'number' && Number.isFinite(m.index) && bounds.minIndex !== null) {
    return m.index < bounds.minIndex
  }
  if (typeof m.seq === 'number' && Number.isFinite(m.seq) && bounds.minSeq !== null) {
    return m.seq < bounds.minSeq
  }
  return false
}

/**
 * Сообщение **новее снимка** — попасть в него оно не могло. Гонка «снимок
 * старше записи»: удалять такое сообщение нельзя.
 *
 * Приоритет ключей: `ord` (если есть у обоих) → `index` больше максимального
 * `index` снимка → `seq` больше максимального `seq`. `ord` — монотонный
 * порядок записи, `index` — абсолютная позиция в полной истории
 * (`ensureLiveMessage` выдаёт `index = max(indexes) + 1`), `seq` — последний
 * фоллбек для legacy-данных, где он может быть `0`.
 */
function isNewerThanSnapshot(m: MessageData, bounds: SnapshotBounds): boolean {
  if (typeof m.ord === 'number' && Number.isFinite(m.ord) && bounds.maxOrd !== null) {
    return m.ord > bounds.maxOrd
  }
  if (typeof m.index === 'number' && Number.isFinite(m.index) && bounds.maxIndex !== null) {
    return m.index > bounds.maxIndex
  }
  if (typeof m.seq === 'number' && Number.isFinite(m.seq) && bounds.maxSeq !== null) {
    return m.seq > bounds.maxSeq
  }
  return false
}

/**
 * Фантом — сообщение **шага**, созданное на клиенте из live-событий
 * (`step.started`/`part.delta` → `ensureLiveMessage`) и так и не записанное
 * сервером в историю.
 *
 * Зачем удалять: снимок истории — источник истины по **составу** ленты
 * (ADR-118 §4/§7). Живой шаг существует в ленте до терминального статуса;
 * сервер материализует сообщение вместе с `ord`. Ход/шаг закрыт, а записи в
 * истории нет (`ord == null` и id нет в снимке) — значит шаг не был
 * персистнут: это пузырь, который не переживёт перезагрузку страницы. Прежнее
 * правило удаления требовало `ord != null` и такой фантом не ловило, поэтому
 * он жил в ленте до перезагрузки.
 *
 * Условия (все обязательны — иначе можно снести живое):
 * 1. `time_origin === 'client'` — запись не серверного происхождения.
 *    У записи снимка/события с `timestamp` происхождение серверное: «нет в
 *    снимке» для неё означает гонку (снимок снят раньше записи), а не
 *    несуществующее сообщение;
 * 2. `ord == null` — в историю не записана. Запись с `ord` — обычный случай
 *    синхронизации удалений между клиентами (инвариант 27), его решает прежнее
 *    правило по снимку;
 * 3. `role: 'assistant' | 'tool'` — это шаг хода. Реплики `user` исключены
 *    намеренно: оптимистичная реплика отправителя создаётся без `ord` и её
 *    подтверждает отдельное событие `message.delivered` — снимок мог быть снят
 *    до материализации, и удаление «съедало» бы только что отправленный текст;
 * 4. `id` есть и **отсутствует** в снимке — сервер о записи не знает;
 * 5. id не совпадает с `messageId` живого шага текущего хода
 *    (`turnBySession[sid].messageId`): персист живого сегмента отстаёт
 *    (троттлинг/гонка), и его удаление уносило бы карточки инструментов и
 *    прогресс саб-агентов, хотя ход жив (ADR-118 §5);
 * 6. `steerPending !== true` — у вклиниваний свой жизненный цикл
 *    (`message.delivered`/`steer.dropped`), снимок истории о них не знает.
 *
 * Эвристик по времени/количеству нет: решение принимается по происхождению
 * времени и серверным признакам записи (`ord`, состав снимка).
 */
function isPhantomStepMessage(
  m: MessageData,
  serverIds: Set<string>,
  liveTurnMessageId: string | undefined,
): boolean {
  if (!m.id || serverIds.has(m.id)) return false
  if (m.time_origin !== 'client') return false
  if (m.ord != null) return false
  if (m.role !== 'assistant' && m.role !== 'tool') return false
  if (m.id === liveTurnMessageId) return false
  if (m.steerPending === true) return false
  return true
}

export function mergeServerMessages(
  sid: string,
  messages: MessageData[],
  page?: HistoryPageInfo,
): void {
  const chat = useChatStore.getState()
  const current = chat.messagesBySession[sid] || []
  const byId = new Map<string, MessageData>()
  // Снимок истории — серверное время: DTO отдаёт его в `timestamp`, —
  // нормализуем в `created_at` + `time_origin: 'server'` (без этого у всех
  // записей истории `created_at` был `undefined`, и место в ленте решал
  // тай-брейк по `id`).
  const serverMessages = messages.map(withServerTime)
  // Локальные сообщения без серверного id (ещё не подтверждены) не мержатся:
  // у них нет ключа, но терять их нельзя — сохраняем как есть.
  const turnActive = chat.turnBySession[sid]?.status === 'streaming'
  const localOnly = current.filter((m) => !m.id)
  const localIndexes = new Set(localOnly.map((m) => m.index))
  // Сообщения сервера без id (локальные ответы системных команд) тоже
  // сохраняем: мержить их не по чему, но терять нельзя.
  const serverLocal = serverMessages.filter((m) => !m.id && !localIndexes.has(m.index))
  // ADR-118 §4/§7: снимок истории — источник истины по **составу** ленты.
  // Удалённое на сервере сообщение (есть `id`/`ord`, не live, не вклинивание)
  // из снимка пропадает и здесь, иначе лента другого клиента «залипала».
  const serverIds = new Set(serverMessages.map((m) => m.id).filter((id): id is string => !!id))
  const activeTurnId = turnActive ? chat.turnBySession[sid]?.turnId : undefined
  // Живой сегмент **текущего** шага хода (ADR-118 §5): его персист может
  // отставать, поэтому по снимку он не удаляется (см. `isPhantomStepMessage`,
  // условие 5).
  const liveTurnMessageId = chat.turnBySession[sid]?.messageId
  // Пагинация истории: снимок — только последняя страница → сообщения старше
  // её границы в снимке не значатся, удалять их нельзя.
  const preserveOlder = page?.hasMore === true
  // Границы снимка: `index` (абсолютная позиция в полной истории) надёжнее
  // `seq` — в legacy-данных `seq` бывает `0`/немонотонным.
  const bounds = snapshotBounds(serverMessages)
  // Гонка «снимок старше записи»: снимок мог быть снят до материализации
  // сообщения (ход уже закрыт `turn.finished`, а записи в снимке нет). Такое
  // сообщение заведомо новее снимка — сохраняем.
  //
  // Синхронизация удалений между клиентами (инвариант 27) от этого не страдает:
  // удалённое на сервере сообщение имеет `ord` **меньше** максимального в
  // снимке, поэтому по-прежнему удаляется; удаление самого нового сообщения
  // приходит отдельным `message.deleted`.
  for (const m of current) {
    if (!m.id) continue
    // ADR-118 §5: сообщение **активного хода** не удаляем по снимку. Шаг уже
    // закрыт (`status: 'completed'`, `ord` есть), а серверная запись может
    // отставать (троттлинг/гонка) — выпавшее из ленты сообщение шага уносило
    // карточки инструментов и прогресс саб-агентов, хотя ход жив.
    const belongsToActiveTurn = !!activeTurnId && m.turn_id === activeTurnId
    const outsideLoadedPage = preserveOlder && isOutsideLoadedPage(m, bounds)
    const newerThanSnapshot = isNewerThanSnapshot(m, bounds)
    // Фантом — локальная запись шага, которую сервер не подтвердил: `ord` у неё
    // как раз нет (правило ниже требует `ord != null`), поэтому удаляется
    // отдельным, семантическим условием (`isPhantomStepMessage`), а не по
    // времени/количеству. Условия `outsideLoadedPage`/`newerThanSnapshot` сюда
    // не применяются: у фантома `index` всегда «после всего», и они спасали бы
    // его от уборки ровно так же, как раньше спасал `ord == null`.
    if (isPhantomStepMessage(m, serverIds, liveTurnMessageId)) continue
    if (
      !belongsToActiveTurn
      && !serverIds.has(m.id)
      && !outsideLoadedPage
      && !newerThanSnapshot
      && m.ord != null
      && m.status !== 'streaming'
      && !m.steerPending
    ) {
      continue
    }
    byId.set(m.id, m)
  }
  for (const m of serverMessages) {
    if (!m.id) continue
    const known = byId.get(m.id)
    if (!known) {
      byId.set(m.id, m)
      continue
    }
    byId.set(m.id, mergeKnownMessage(known, m, turnActive))
  }
  const merged = [...byId.values(), ...localOnly, ...serverLocal]
  // ADR-118 §1: снимок истории не несёт `result` в `tool_calls` (он в скрытых
  // `tool`-сообщениях) — сводим их здесь, иначе карточка инструмента после
  // reload/открытия вкладки остаётся без результата.
  const hydrated = hydrateHistoricalToolResults(merged)
  // Застрявшие черновики шага (`streaming` посреди истории, который так и не
  // финализировали) нормализуем на клиенте — иначе они поднимают фантомный ход
  // и «прилипают» к концу ленты. Данные чинит сервер отдельной задачей.
  const normalized = normalizeStaleStreaming(hydrated)
  chat.setMessages(sid, normalized)
  // ADR-118 §5: в истории мог появиться живой ход (другой клиент) —
  // восстанавливаем границы, иначе он отрисуется как мёртвое сообщение.
  restoreLiveTurnFromHistory(sid, normalized)
}

/**
 * Слияние сообщения истории с уже известным (живым) сообщением стора.
 *
 * - `null`/`undefined` из сервера не затирают заданные клиентские значения;
 * - у живого сообщения (`status: 'streaming'`) части и контент — источник
 *   live, серверные значения их не перезаписывают — **пока сервер не
 *   зафиксировал финал сообщения**: у записи с терминальным `status`
 *   части/контент — источник истины (иначе финальный шаг остался бы без
 *   текста: live-части снимаются на финале шага);
 * - реплика пользователя: текст остаётся пользовательским — в серверной
 *   записи он с плейсхолдерами вложений (ADR-115), а в ленте вложение
 *   рисуется отдельной галереей;
 * - метаданные — по ключам: сервер wins, клиентские добавки остаются.
 */
function mergeKnownMessage(
  known: MessageData,
  m: MessageData,
  turnActive = false,
): MessageData {
  const merged: MessageData = { ...known, ...m }
  if (m.ord == null && known.ord != null) merged.ord = known.ord
  if (m.status == null && known.status != null) merged.status = known.status
  if (m.turn_id == null && known.turn_id != null) merged.turn_id = known.turn_id
  if (m.step_index == null && known.step_index != null) merged.step_index = known.step_index
  // Время: **серверное перекрывает клиентское**, клиентское серверное не
  // затирает. У живой записи `created_at` — клиентское `new Date()`; после
  // мержа истории у неё есть настоящее серверное время — по нему только и
  // можно сравнивать место в ленте (часы клиента и инстанса расходятся).
  if (m.time_origin !== 'server' && known.time_origin === 'server') {
    merged.time_origin = 'server'
    merged.created_at = known.created_at
  }
  // ADR-118 §1: вызовы инструментов живого шага не затираются отстающим
  // снимком (у черновика шага `tool_calls` ещё нет) — иначе после переключения
  // вкладок карточки инструментов пропадали бы вместе с результатами.
  if (m.tool_calls == null && known.tool_calls != null) merged.tool_calls = known.tool_calls
  if (m.parts == null && known.parts != null) merged.parts = known.parts
  if (m.content == null && known.content != null) merged.content = known.content
  // Живое сообщение: части/контент — источник live (ADR-118 §5). Но если
  // сервер уже зафиксировал финал шага (терминальный `status`), его запись —
  // источник истины: live-части снимаются на финале шага, и без них текст
  // шага пропал бы.
  const serverFinal = isTerminalMessageStatus(m.status)
  if (known.status === 'streaming' && !serverFinal) {
    merged.parts = known.parts
    merged.content = known.content
  }
  // Снимок сервера отстаёт от живого состояния (персистентность с
  // троттлингом). Пока идёт ход, более богатый известный текст/части не
  // затираются — иначе при переключении сессий во время хода контент
  // «мелькал» и пропадал до следующего чанка.
  if (turnActive && known.role === 'assistant') {
    if ((known.content?.length ?? 0) > (merged.content?.length ?? 0)) merged.content = known.content
    if ((merged.parts?.length ?? 0) === 0 && (known.parts?.length ?? 0) > 0) merged.parts = known.parts
  }
  return {
    ...merged,
    ...(known.role === 'user' ? { content: known.content } : {}),
    ...(known.metadata || m.metadata
      ? { metadata: { ...(known.metadata ?? {}), ...(m.metadata ?? {}) } }
      : {}),
  }
}

/**
 * Наибольший серверный `ord` в наборе сообщений (`null` — ord нет ни у кого).
 *
 * `ord` — монотонный порядок записи в историю (ADR-118 §2): сообщение с
 * максимальным `ord` — последнее записанное, то есть самое свежее.
 */
export function maxServerOrd(messages: MessageData[]): number | null {
  let max: number | null = null
  for (const m of messages) {
    if (typeof m.ord === 'number' && Number.isFinite(m.ord) && (max === null || m.ord > max)) {
      max = m.ord
    }
  }
  return max
}

/**
 * ADR-118 §5: может ли сообщение быть **живым шагом** хода.
 *
 * - `disabled` — нет (сжатое/отключённое сообщение живым быть не может);
 * - у сообщения есть `ord`, и существует сообщение с бо́льшим `ord` — нет
 *   (значит, после него уже писали историю: это застрявший черновик шага,
 *   который так и не финализировали).
 *
 * Живым считается только свежайшее по `ord` `streaming`-сообщение (или
 * клиентский live-сегмент без `ord` — он ещё не материализован).
 */
export function isLiveStreamingMessage(m: MessageData, maxOrd: number | null): boolean {
  if (m.status !== 'streaming') return false
  if (m.disabled === true) return false
  if (m.ord == null) return true
  if (maxOrd == null) return true
  return m.ord === maxOrd
}

/**
 * Клиентская нормализация застрявших черновиков шага (данные чинит сервер
 * отдельной задачей): `streaming`-сообщение, которое живым быть не может
 * (`isLiveStreamingMessage` ложно), переводится в нейтральный терминальный
 * статус `completed`.
 *
 * Почему `completed`, а не `error`/`cancelled`: ложный бейдж ошибки/остановки
 * не нужен — шаг просто остался черновиком, а записи в истории уже написаны
 * после него. Сообщение при этом остаётся в ленте на своём месте по `ord`.
 *
 * Нет `streaming`-сообщений — возвращается тот же массив (та же ссылка):
 * лишний перерендер не провоцируем.
 */
function normalizeStaleStreaming(messages: MessageData[]): MessageData[] {
  if (!messages.some((m) => m.status === 'streaming')) return messages
  const maxOrd = maxServerOrd(messages)
  let changed = false
  const next = messages.map((m) => {
    if (m.status !== 'streaming' || isLiveStreamingMessage(m, maxOrd)) return m
    changed = true
    return { ...m, status: 'completed' as const }
  })
  return changed ? next : messages
}

/**
 * ADR-118 §5/§6: восстановление **живого хода** из истории после перезагрузки.
 *
 * История (`GET /sessions/:id/messages`) несёт `ord`/`turn_id`/`step_index`/
 * `status`; сообщение с `status: 'streaming'` — это идущий ход. Пока его
 * `turnBySession` не восстановлен, лента рисует его как обычное (мёртвое)
 * сообщение и не показывает индикатор работы, а «Стоп»/«В фон» не видят хода.
 * Восстанавливаем границы хода по последнему такому сообщению.
 *
 * Идемпотентно: уже восстановленный (или идущий) ход не перетирается —
 * перезагрузка истории со «старым» снимком не должна откатывать границы
 * хода, который идёт прямо сейчас (в сторе он свежее истории).
 */
export function restoreLiveTurnFromHistory(sessionId: string, messages: MessageData[]): void {
  // Живой шаг — только свежайшее по `ord` (и не `disabled`) `streaming`-сообщение:
  // застрявший черновик посреди истории ходом не является (фантомный ход давал
  // мигающий индикатор, режим «идёт ход» и бесполезную кнопку «Стоп»).
  const maxOrd = maxServerOrd(messages)
  const streaming = messages.filter((m) => isLiveStreamingMessage(m, maxOrd))
  const last = streaming[streaming.length - 1]
  if (!last) return
  const turnId = last.turn_id || last.id || ''
  if (!turnId) return
  const current = useChatStore.getState().turnBySession[sessionId]
  if (current && current.status === 'streaming') return
  useChatStore.getState().startTurn(sessionId, {
    turnId,
    ...(last.id ? { messageId: last.id } : {}),
    ...(last.step_index != null ? { stepIndex: last.step_index } : {}),
    status: 'streaming',
    ...(last.agent_role ? { agentRole: last.agent_role } : {}),
    ...(last.model ? { model: last.model } : {}),
    ...(last.provider ? { provider: last.provider } : {}),
    // Контент хода уже был? (иначе индикатор «идёт» — у реплики пользователя).
    contentStarted: turnHasContent(messages, { turnId }, last),
  })
}
