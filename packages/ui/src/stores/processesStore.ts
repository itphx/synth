// processesStore: единый реестр фоновых прогонов (PROP-096/097).
//
// Реестр обслуживает два вида фоновой работы:
//   - `process`  — фоновая шелл-команда;
//   - `subagent` — фоновая дочерняя сессия саб-агента.
//
// Записи персистентны на сервере (порт `BackgroundRunRepository`, ADR-096):
// список восстанавливается по `GET /api/v2/processes`, а live-обновление
// приходит событиями `process.*`/`child.*` (диспетчер
// `stores/transportStore.ts`).
//
// Порядок записей — свежие первыми (по `startedAt` убывающе).
//
// Накопленные логи ключуются по `runId:stream` (`processLogKey`): у прогона
// три потока вывода (`combined`/`stdout`/`stderr`), их тексты не смешиваются.

import { create } from 'zustand'

import { synthApi } from '@/lib/api/synthApi'
import { isNetworkError } from '@/lib/api/errors'
import { i18nText } from '@/lib/i18n'
import type {
  BackgroundRunKind,
  BackgroundRunRecord,
  BackgroundRunStatus,
  BlockingRun,
  ProcessLogStream,
  ProcessesListOptions,
} from '@/lib/api/synthApi'

export type { ProcessLogStream }

/**
 * Параметры загрузки реестра (`load`).
 *
 * `scopeSessionIds` — сессии скоупа показа (только для клиентской чистки):
 * запись, чья сессия-владелец входит в скоуп, убирается, даже если её
 * `projectId` не совпал с запрошенным. Live-события проекта не несут, поэтому
 * у записи из дочерней сессии `projectId` может быть не заполнен — сервер
 * такую запись в проектную выборку не отдаёт, и без набора id она висела бы в
 * панели до перезагрузки страницы. На провод набор не уходит.
 */
export interface ProcessesLoadOptions extends ProcessesListOptions {
  scopeSessionIds?: string[]
}

/**
 * Предел выборки активных прогонов (`loadActive`).
 *
 * Сервер отдаёт не больше 200 записей за раз — этого хватает, чтобы значки
 * в дереве не «мигали» на больших инстансах.
 */
const ACTIVE_LIST_LIMIT = 200

/** Размер страницы списка фоновых прогонов по умолчанию (`DEFAULT_LIST_LIMIT` сервера). */
const LIST_PAGE_DEFAULT = 50
/** Потолок страницы списка фоновых прогонов (`MAX_LIST_LIMIT` сервера). */
const LIST_PAGE_MAX = 200

/** Страничные метаданные выборки фоновых прогонов (по ключу выборки). */
export interface ProcessesPageMeta {
  /** Всего прогонов в видимой выборке (серверный `total`). */
  total: number
  /** Смещение следующей страницы (`null` — страниц больше нет). */
  nextOffset: number | null
  /** Идёт ли догрузка следующей страницы. */
  loadingMore: boolean
}

/** Запросы страниц списка в полёте (single-flight по ключу выборки). */
const loadMoreInFlight = new Map<string, Promise<void>>()

/**
 * Запросы реестра в полёте — основа single-flight (`load`), ключ — скоуп.
 *
 * Панель «Процессы» опрашивает список каждые 5 с, а `GET /processes` —
 * тяжёлое чтение: медленный ответ живёт до собственного дедлайна (60 с).
 * Без склейки запросы наслаивались бы (каждые 5 с новый), панель сама себя
 * заваливала бы и множила обрывы. Второй вызов **того же скоупа** получает
 * промис текущего запроса; другой скоуп (переключатель «Весь проект», смена
 * сессии) своего запроса не ждёт — его ответ фильтруется по своему скоупу
 * при слиянии.
 */
const loadInFlight = new Map<string, Promise<void>>()

/** То же для выборки активных прогонов (`loadActive` — дерево/активность). */
let loadActiveInFlight: Promise<void> | null = null

/**
 * Ключ накопленного лога: прогон + поток вывода.
 *
 * У прогона три потока (`combined`/`stdout`/`stderr`), и их накопленные тексты
 * не должны смешиваться — поэтому ключ включает поток.
 */
export function processLogKey(runId: string, stream: ProcessLogStream): string {
  return `${runId}:${stream}`
}

/** Накопленный лог фонового процесса. */
export interface ProcessLogState {
  /** Накопленный текст лога. */
  content: string
  /** Смещение (байты) следующего запрошенного отрезка. */
  offset: number
  /** Полный размер лога, байт (0 — неизвестно). */
  totalBytes: number
  /** Лог обрезан по лимиту записи (хвост потерян). */
  truncated: boolean
}

/** Отрезок лога, приходящий из API (или из стора при слиянии). */
export interface ProcessLogChunk {
  /** Текст отрезка. */
  content: string
  /** Смещение, с которого начат отрезок. */
  offset: number
  /** Смещение следующего отрезка (конец текущего). */
  nextOffset?: number
  /** Полный размер лога, байт. */
  totalBytes?: number
  /** Лог обрезан по лимиту записи. */
  truncated?: boolean
}

interface ProcessesState {
  /** Записи реестра по id. */
  byId: Record<string, BackgroundRunRecord>
  /** id записей в порядке «свежие первыми» (`startedAt` убыв.). */
  order: string[]
  /**
   * Блокирующие прогоны (ADR-111 §detach) — порядок как пришёл от сервера.
   *
   * Это записи, которые идут **внутри хода**: в реестре фоновых прогонов их
   * ещё нет. Обновляются списком (`load`/`refreshBlocking`) и событиями
   * `background.auto_detached`/`process.detached` (запись переехала в фон).
   */
  blocking: BlockingRun[]
  /** Был ли хотя бы один успешный список с блокирующими (для событийного рефреша). */
  blockingLoaded: boolean
  /**
   * Скоуп последнего списка, принёсшего блокирующие (для рефреша по событию).
   *
   * Тип — параметры загрузки: в проектном скоупе хранится и клиентский набор
   * сессий (`scopeSessionIds`), иначе событийный рефреш не смог бы вычистить
   * завершившийся прогон дочерней сессии.
   */
  blockingScope: ProcessesLoadOptions | null
  /** Ключ скоупа, по которому известен набор id (чистка только своего скоупа). */
  blockingScopeKey: string | null
  /** id блокирующих из последнего ответа своего скоупа (для чистки). */
  blockingKnownIds: string[]
  /** Накопленные логи по ключу `runId:stream` (см. `processLogKey`). */
  logs: Record<string, ProcessLogState>
  /** id прогонов, пришедших из live-событий и ещё не подтверждённых списком сервера. */
  pendingIds: string[]
  /**
   * id записей по ключу выборки (`session:<id>|kind:<вид>` и т.п.).
   *
   * Нужны пагинации: по срезу видно, сколько записей выборки уже загружено
   * (окно поллинга), и какие страницы догружены. Общий реестр (`byId`/`order`)
   * при этом остаётся общим для дерева/активности.
   */
  queryIds: Record<string, string[]>
  /** Страничные метаданные выборок (`total`/`nextOffset`/`loadingMore`). */
  pageMeta: Record<string, ProcessesPageMeta>
  /** Скоуп последнего успешного списка (для событийного перечитывания). */
  listScope: ProcessesLoadOptions | null
  /** Был ли хоть один успешный список (панель уже открывалась). */
  listLoaded: boolean
  /** Ошибка загрузки списка (текст). */
  error: string | null
  /**
   * Момент последнего «нет ответа» сервера, мс (аддитивное поле).
   *
   * `null` — последняя загрузка ответила или отказала содержательно. Не `null`
   * — сервер не ответил (дедлайн/обрыв/сеть): данные реестра при этом
   * сохраняются как есть. Панель по этому полю растягивает интервал опроса
   * (backoff), а не показывает красную плашку — новых «аварийных» состояний
   * поле не создаёт.
   */
  stalledAt: number | null

  /**
   * Загрузить реестр и слить его с текущим состоянием.
   *
   * Чистка — **по скоупу запроса**: при `sessionId`/`projectId` убираются
   * только записи этого скоупа, которых больше нет в ответе; без фильтров —
   * весь реестр (прежнее поведение). В проектном скоупе дополнительно
   * передаётся набор сессий (`scopeSessionIds`, см. `ProcessesLoadOptions`):
   * запись из дочерней сессии без `projectId` тоже убирается.
   *
   * Список запрашивается с `include=blocking`: блокирующие прогоны приходят
   * тем же ответом, что и фоновые.
   */
  load: (options?: ProcessesLoadOptions) => Promise<void>
  /**
   * Догрузить следующую страницу выборки (`offset = nextOffset`).
   *
   * Записи дописываются в общий реестр и в срез выборки (`queryIds[key]`),
   * метаданные выборки обновляются. Промис резолвится **после** обновления
   * стора (этого ждёт цикл догрузки `usePanelPagination`).
   */
  loadMore: (options?: ProcessesLoadOptions) => Promise<void>
  /**
   * Перечитать список в последнем запрошенном скоупе.
   *
   * Нужен терминальным событиям фоновой работы (`process.exited`/`child.*`):
   * карточка обновляется сразу, а не ждёт пятисекундного поллинга. Список ещё
   * не запрашивали (панель не открывалась) — ничего не делаем: при открытии
   * панель загрузит его сама.
   */
  refreshList: () => Promise<void>
  /**
   * Перечитать **блокирующие** прогоны (список — `include=blocking`).
   *
   * Нужен событиям (`background.auto_detached`, `process.detached`): запись
   * могла переехать из блокирующих в фоновые. Скоуп по умолчанию — последний
   * запрошенный. Ошибка глотается: это фоновое обновление, а не действие
   * пользователя (список всё равно перечитается периодически).
   */
  refreshBlocking: (options?: ProcessesListOptions) => Promise<void>
  /**
   * Загрузить **только активные** прогоны инстанса (`status=running`).
   *
   * Нужен дереву сессий: значки фоновой активности должны быть видны до
   * открытия панели «Процессы». Ответ сервера — выборка `running`, поэтому
   * терминальные записи (`completed`/`failed`/…) из неё выпасть не могут и
   * остаются в реестре как есть; из `running`-записей убираются только те,
   * которых сервер больше не отдаёт (кроме `pendingIds` — их принесли
   * live-события, и серверный список мог их ещё не увидеть).
   */
  loadActive: () => Promise<void>
  /** Применить live-событие (`process.*`/`child.*`). */
  applyEvent: (type: string, payload: Record<string, unknown>) => void
  /** Добавить или заменить запись реестра. */
  upsert: (run: BackgroundRunRecord) => void
  /** Убрать блокирующий прогон из снимка (после остановки/перевода в фон). */
  removeBlocking: (id: string) => void
  /** Убрать запись реестра (и её логи — все потоки). */
  remove: (id: string) => void
  /** Очистить реестр целиком. */
  clear: () => void
  /** Слить отрезок лога в накопленный текст (прогон + поток). */
  mergeLog: (runId: string, stream: ProcessLogStream, chunk: ProcessLogChunk) => void
}

/** Момент старта прогона в миллисекундах (0 — дата не разбирается). */
function startedAtMs(run: BackgroundRunRecord | undefined): number {
  const parsed = Date.parse(run?.startedAt ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/** Порядок записей: свежие первыми, при равенстве — по id (стабильно). */
function sortOrder(byId: Record<string, BackgroundRunRecord>): string[] {
  return Object.keys(byId).sort((a, b) => {
    const diff = startedAtMs(byId[b]) - startedAtMs(byId[a])
    if (diff !== 0) return diff
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/**
 * Ключ выборки списка фоновых прогонов: скоуп (`session`/`project`/`all`) +
 * вид/статус, если они заданы.
 *
 * По этому ключу лежат страничные метаданные (`pageMeta`) и срез загруженных
 * id (`queryIds`), как у терминалов/таймеров. `scopeSessionIds` — клиентский
 * набор чистки, на ключ не влияет.
 */
export function processesQueryKey(options?: ProcessesListOptions): string {
  const scope = options?.sessionId
    ? `session:${options.sessionId}`
    : options?.projectId
      ? `project:${options.projectId}`
      : 'all'
  const parts = [scope]
  if (options?.kind) parts.push(`kind:${options.kind}`)
  if (options?.status) parts.push(`status:${options.status}`)
  return parts.join('|')
}

/** Селектор: страничные метаданные выборки прогонов по ключу опций. */
export function processesPageMeta(
  state: { pageMeta: Record<string, ProcessesPageMeta> },
  options?: ProcessesListOptions,
): ProcessesPageMeta | undefined {
  return state.pageMeta?.[processesQueryKey(options)]
}

/**
 * Ключ скоупа запроса блокирующих прогонов.
 *
 * Чистка идёт только внутри **того же** скоупа и вида: строки `kind`-выборок
 * (секции «Процессы» и «Саб-агенты» панели) сливаются независимо — иначе
 * ответ по одному виду вычищал бы блокирующие другого вида.
 */
function blockingScopeKey(options?: ProcessesListOptions): string {
  const scope = options?.sessionId
    ? `session:${options.sessionId}`
    : options?.projectId
      ? `project:${options.projectId}`
      : 'all'
  return options?.kind ? `${scope}|kind:${options.kind}` : scope
}

/**
 * Принадлежит ли блокирующий прогон скоупу запроса.
 *
 * Ответ сервера отфильтрован, поэтому отсутствие записи в нём означает
 * «прогон больше не идёт» — но только для **своего** скоупа: записи других
 * сессий/проектов сохраняются (от них зависят значки активности в дереве).
 * В проектном скоупе принадлежность задаёт набор сессий панели (`у записи
 * нет projectId`); набора нет — решает прежний набор «известных id» в
 * `mergeBlocking`.
 */
function blockingInScope(run: BlockingRun, options?: ProcessesLoadOptions): boolean {
  if (options?.kind && run.kind !== options.kind) return false
  if (options?.sessionId) return run.sessionId === options.sessionId
  if (options?.projectId) {
    return !!run.sessionId && (options.scopeSessionIds?.includes(run.sessionId) ?? false)
  }
  return true
}

/**
 * Слияние снимка блокирующих прогонов с уже известными записями.
 *
 * Ответ сервера — истина для своего скоупа: записи, которые в этом скоупе
 * были известны **или принадлежат ему** (см. `blockingInScope`), но пропали
 * из ответа, убираются (прогон завершился/переведён в фон). Принадлежность
 * проверяется и без набора «известных id» — иначе после переключения скоупа
 * («сессия → весь проект») завершённые прогоны висели бы фантомами. Записи
 * других скоупов сохраняются. Порядок — как пришёл от сервера, остальные
 * записи — в конце.
 */
function mergeBlocking(
  state: {
    blocking: BlockingRun[]
    blockingScopeKey: string | null
    blockingKnownIds: string[]
  },
  options: ProcessesLoadOptions | undefined,
  incoming: BlockingRun[],
): Pick<ProcessesState, 'blocking' | 'blockingScopeKey' | 'blockingKnownIds'> {
  const key = blockingScopeKey(options)
  const previousKnown = state.blockingScopeKey === key ? new Set(state.blockingKnownIds) : new Set<string>()
  const incomingIds = new Set(incoming.map((run) => run.id))
  const next: BlockingRun[] = incoming.map((run) => ({ ...run }))
  for (const run of state.blocking) {
    if (incomingIds.has(run.id)) continue
    // Ответ `kind`-выборки содержит блокирующие только этого вида — записи
    // другого вида сохраняем (их ведёт своя секция/выборка).
    if (options?.kind && run.kind !== options.kind) {
      next.push(run)
      continue
    }
    // Запись принадлежит запрошенному скоупу — сервер её больше не отдаёт,
    // значит прогон завершился.
    if (blockingInScope(run, options)) continue
    // Проектный скоуп без набора сессий: принадлежность определяется только
    // прежним набором «известных id».
    if (previousKnown.has(run.id)) continue
    next.push(run)
  }
  return {
    blocking: next,
    blockingScopeKey: key,
    blockingKnownIds: [...incomingIds],
  }
}


/**
 * Попадает ли запись в скоуп запроса списка прогонов.
 *
 * Ответ сервера отфильтрован (`sessionId`/`projectId`), поэтому записи
 * **вне** скоупа в нём просто не приходят — но и удалять их нельзя: реестр
 * общий, и от чужих записей зависят значки фоновой активности в дереве
 * сессий. Без фильтра запроса скоуп — весь реестр (прежнее поведение).
 */
function inRequestedScope(
  run: BackgroundRunRecord,
  options?: ProcessesLoadOptions,
): boolean {
  // `kind`-выборка не должна вычищать записи другого вида: секции панели
  // грузятся отдельными запросами (`kind:'process'`/`kind:'subagent'`).
  if (options?.kind && run.kind !== options.kind) return false
  if (options?.sessionId) return run.sessionId === options.sessionId
  if (options?.projectId) {
    if (run.projectId === options.projectId) return true
    // Запись без проекта (live-событие) или с чужим `projectId`, но её сессия
    // входит в скоуп панели — значит, панель её показывает и должна убирать.
    return (
      !!run.sessionId && (options.scopeSessionIds?.includes(run.sessionId) ?? false)
    )
  }
  return true
}

/** Параметры запроса к API: набор id сессий — клиентский, на провод не идёт. */
function listRequestOptions(options?: ProcessesLoadOptions): ProcessesListOptions | undefined {
  if (!options) return undefined
  const { scopeSessionIds: _scopeSessionIds, ...rest } = options
  return rest
}

/**
 * Курсор следующей страницы из ответа: каноническое `nextOffset` (форма
 * `ProcessesWithBlockingResponse`) плюс legacy-поле сервера `next_offset`
 * (моки/старые обёртки могут отдавать сырую форму ответа).
 */
function nextOffsetOf(response: {
  nextOffset?: number | null
  next_offset?: number | null
}): number | null {
  const value = response.nextOffset ?? response.next_offset
  return value === undefined ? null : value
}

/** Статус прогона из поля `state` события (неизвестное — `running`). */
function statusFromState(state: unknown): BackgroundRunStatus {
  switch (state) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'limit':
    case 'orphaned':
    case 'running':
      return state
    default:
      return 'running'
  }
}

/** Статус терминального события `child.*` по типу события. */
function statusFromChildEvent(type: string): BackgroundRunStatus {
  if (type === 'child.failed') return 'failed'
  if (type === 'child.cancelled') return 'cancelled'
  return 'completed'
}

/**
 * Статус из `state` терминального события.
 *
 * Тип `child.*` события не различает «завершён по лимиту шагов» (`child.completed`
 * — тот же тип), поэтому явный `state: 'limit'` важнее типа события. Остальные
 * статусы по-прежнему выводятся из типа — поведение не меняется.
 */
function statusFromChildTerminal(type: string, state: unknown): BackgroundRunStatus {
  return state === 'limit' ? 'limit' : statusFromChildEvent(type)
}

/**
 * События фоновых прогонов-саб-агентов (`child.*`).
 *
 * В канал родителя публикуются и другие `child.*`-события
 * (`child.message.added`/`child.session.updated` — обычный, не фоновый
 * саб-агент); в реестр фоновой работы они не относятся.
 */
const CHILD_RUN_EVENTS = new Set([
  'child.started',
  'child.completed',
  'child.failed',
  'child.cancelled',
])

/** Читает строковое поле payload. */
function str(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Читает числовое поле payload. */
function num(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Есть ли уже загруженные данные реестра (признак мягкой деградации). */
function hasLoadedRuns(state: { listLoaded: boolean; order: string[] }): boolean {
  return state.listLoaded || state.order.length > 0
}

/**
 * Патч состояния по ошибке загрузки реестра.
 *
 * «Нет ответа» (`isNetworkError`: дедлайн `fetchJSON`, обрыв, сеть) — это не
 * ошибка реестра, а признак недоступного/медленного сервера: технический
 * текст браузера (`signal is aborted without reason`) в UI не попадает
 * никогда. Данные уже есть — молчим и только помечаем `stalledAt` (панель
 * растягивает интервал опроса); данных нет — показываем понятное сообщение
 * из словаря (`processes.loadTimeout`).
 *
 * Прочие ошибки (HTTP-статус, `FORBIDDEN`, валидация) — как раньше, текстом
 * сервера: это содержательный отказ, его надо видеть (`processes.loadError`).
 */
function loadFailurePatch(
  state: { listLoaded: boolean; order: string[] },
  error: unknown,
): Pick<ProcessesState, 'error' | 'stalledAt'> {
  if (!isNetworkError(error)) {
    return {
      error: error instanceof Error ? error.message : String(error),
      stalledAt: null,
    }
  }
  return {
    error: hasLoadedRuns(state) ? null : i18nText('processes.loadTimeout'),
    stalledAt: Date.now(),
  }
}

export const useProcessesStore = create<ProcessesState>()((set, get) => ({
  byId: {},
  order: [],
  blocking: [],
  blockingLoaded: false,
  blockingScope: null,
  blockingScopeKey: null,
  blockingKnownIds: [],
  logs: {},
  pendingIds: [],
  queryIds: {},
  pageMeta: {},
  listScope: null,
  listLoaded: false,
  error: null,
  stalledAt: null,

  load: (options) => {
    // Single-flight по скоупу: пока запрос этого скоупа в полёте, второй не
    // стартует — вызывающий получает тот же промис.
    const requestOptions = listRequestOptions(options)
    const key = requestOptions ? JSON.stringify(requestOptions) : 'all'
    const inFlight = loadInFlight.get(key)
    if (inFlight) return inFlight
    const request = (async () => {
      try {
        const queryKey = processesQueryKey(requestOptions)
        const loadedIds = get().queryIds?.[queryKey]?.length ?? 0
        // Развёрнутое окно: пользователь уже догружал страницы — поллинг
        // перечитывает то же окно (в пределах потолка страницы сервера),
        // иначе «Показать ещё» сбрасывалось бы каждые 5 с (см.
        // `terminalsStore.load`/`timersStore.load`).
        const windowRequest =
          loadedIds > LIST_PAGE_DEFAULT
            ? { ...requestOptions, limit: Math.min(loadedIds, LIST_PAGE_MAX) }
            : requestOptions
        const response = await synthApi.listProcessesWithBlocking(windowRequest)
        const runs = response.runs ?? []
        const fetchedIds = runs.map((run) => run.id)
        const total = response.total ?? runs.length
        const responseNextOffset = nextOffsetOf(response)
        const requestLimit = windowRequest?.limit ?? LIST_PAGE_DEFAULT
        const requestOffset = windowRequest?.offset ?? 0
        set((s) => {
          const byId: Record<string, BackgroundRunRecord> = { ...s.byId }
          const fetched = new Set(fetchedIds)
          for (const run of runs) {
            byId[run.id] = { ...byId[run.id], ...run }
          }
          const prevIds = s.queryIds?.[queryKey] ?? []
          // Окно покрывает весь загруженный срез → записи среза, которых
          // сервер больше не отдаёт, убираем. Окно меньше среза (срез длиннее
          // потолка страницы) → не чистим: догруженные страницы не должны
          // пропадать на поллинге.
          const windowEnd = requestOffset + requestLimit
          const prune = windowEnd >= prevIds.length
          if (prune) {
            // Записи, которых больше нет в ответе сервера, убираем — но только
            // **в том скоупе и виде, которые запросили**: ответ отфильтрован
            // сервером, и записи других сессий/проектов/видов в нём не
            // приходят вовсе. Иначе открытая панель «Процессы» вычищала бы из
            // общего реестра чужие записи (от них зависят значки активности в
            // дереве сессий). Записи из live-событий (ещё не подтверждённые
            // сервером) не трогаем: ответ мог уйти до их появления.
            for (const [id, run] of Object.entries(byId)) {
              if (fetched.has(id)) continue
              if (s.pendingIds.includes(id)) continue
              if (!inRequestedScope(run, options)) continue
              delete byId[id]
            }
          }
          // Догруженная страница дописывается в конец среза: порядок среза —
          // серверный (страницы идут одна за другой), по нему считается окно.
          const nextIds = prune
            ? fetchedIds
            : [...prevIds, ...fetchedIds.filter((id) => !prevIds.includes(id))]
          const nextOffset =
            responseNextOffset === null ? null : Math.max(responseNextOffset, nextIds.length)
          return {
            byId,
            order: sortOrder(byId),
            ...mergeBlocking(s, options, response.blocking ?? []),
            blockingLoaded: true,
            blockingScope: options ?? null,
            listScope: options ?? null,
            listLoaded: true,
            queryIds: { ...(s.queryIds ?? {}), [queryKey]: nextIds },
            pageMeta: {
              ...(s.pageMeta ?? {}),
              [queryKey]: { total, nextOffset, loadingMore: false },
            },
            pendingIds: s.pendingIds.filter((id) => !fetched.has(id)),
            error: null,
            stalledAt: null,
          }
        })
      } catch (err) {
        set((s) => loadFailurePatch(s, err))
      } finally {
        loadInFlight.delete(key)
      }
    })()
    loadInFlight.set(key, request)
    return request
  },

  loadMore: (options) => {
    const requestOptions = listRequestOptions(options)
    const queryKey = processesQueryKey(requestOptions)
    const existing = loadMoreInFlight.get(queryKey)
    if (existing) return existing
    const meta = get().pageMeta?.[queryKey]
    const offset = meta?.nextOffset
    // Страниц больше нет (или выборку ещё не читали) — догружать нечего.
    if (meta === undefined || offset === null || offset === undefined) {
      return Promise.resolve()
    }
    const request = (async () => {
      set((s) => ({
        pageMeta: {
          ...(s.pageMeta ?? {}),
          [queryKey]: { total: meta.total, nextOffset: offset, loadingMore: true },
        },
        error: null,
      }))
      try {
        const response = await synthApi.listProcessesWithBlocking({ ...requestOptions, offset })
        const runs = response.runs ?? []
        const fetchedIds = runs.map((run) => run.id)
        set((s) => {
          const byId: Record<string, BackgroundRunRecord> = { ...s.byId }
          for (const run of runs) {
            byId[run.id] = { ...byId[run.id], ...run }
          }
          const prevIds = s.queryIds?.[queryKey] ?? []
          const seen = new Set(prevIds)
          const nextIds = [...prevIds, ...fetchedIds.filter((id) => !seen.has(id))]
          const total = response.total ?? meta.total
          const rawNext = nextOffsetOf(response)
          const nextOffset = rawNext === null ? null : Math.max(rawNext, nextIds.length)
          return {
            byId,
            order: sortOrder(byId),
            queryIds: { ...(s.queryIds ?? {}), [queryKey]: nextIds },
            pageMeta: {
              ...(s.pageMeta ?? {}),
              [queryKey]: { total, nextOffset, loadingMore: false },
            },
            pendingIds: s.pendingIds.filter((id) => !fetchedIds.includes(id)),
            error: null,
          }
        })
      } catch (err) {
        set((s) => ({
          error: err instanceof Error ? err.message : String(err),
          pageMeta: {
            ...(s.pageMeta ?? {}),
            [queryKey]: {
              total: meta.total,
              nextOffset: meta.nextOffset,
              loadingMore: false,
            },
          },
        }))
      } finally {
        loadMoreInFlight.delete(queryKey)
      }
    })()
    loadMoreInFlight.set(queryKey, request)
    return request
  },

  refreshList: async () => {
    const state = useProcessesStore.getState()
    if (!state.listLoaded) return
    await state.load(state.listScope ?? undefined)
  },

  refreshBlocking: async (options) => {
    const state = useProcessesStore.getState()
    let scope = options ?? state.blockingScope ?? undefined
    // Неявный рефреш (без явных опций) после `kind`-выборок панели идёт по
    // всему последнему скоупу, без `kind`: иначе ответ одной секции не снял
    // бы завершившийся блокирующий прогон другой до следующего поллинга.
    if (!options && scope?.kind) {
      const { kind: _kind, ...rest } = scope
      scope = Object.keys(rest).length > 0 ? rest : undefined
    }
    try {
      const response = await synthApi.listProcessesWithBlocking(scope)
      set((s) => ({
        ...mergeBlocking(s, scope, response.blocking ?? []),
        blockingLoaded: true,
        blockingScope: scope ?? null,
      }))
    } catch {
      // Фоновое обновление: ошибка не должна затирать ни реестр, ни его
      // ошибку загрузки — список перечитается периодически.
    }
  },

  loadActive: () => {
    // Single-flight: выборку активных просят и дерево, и панель — второй
    // запрос не стартует, пока жив первый.
    if (loadActiveInFlight) return loadActiveInFlight
    const request = (async () => {
      try {
        const runs = await synthApi.listProcesses({ status: 'running', limit: ACTIVE_LIST_LIMIT })
        set((s) => {
          const byId: Record<string, BackgroundRunRecord> = { ...s.byId }
          const fetched = new Set(runs.map((run) => run.id))
          for (const run of runs) {
            byId[run.id] = { ...byId[run.id], ...run }
          }
          // Ответ — выборка `running`, поэтому терминальные записи в нём
          // отсутствуют и остаются в реестре как есть. Убираем только
          // `running`-записи, которых сервер больше не отдаёт.
          for (const [id, run] of Object.entries(byId)) {
            if (run.status !== 'running') continue
            if (fetched.has(id)) continue
            if (s.pendingIds.includes(id)) continue
            delete byId[id]
          }
          return {
            byId,
            order: sortOrder(byId),
            error: null,
            stalledAt: null,
          }
        })
      } catch (err) {
        set((s) => loadFailurePatch(s, err))
      } finally {
        loadActiveInFlight = null
      }
    })()
    loadActiveInFlight = request
    return request
  },

  applyEvent: (type, payload) => {
    const backgroundRunId = str(payload, 'background_run_id')
    const isChild = CHILD_RUN_EVENTS.has(type)
    const isProcess = type.startsWith('process.')
    if (!isChild && !isProcess) return

    const sessionId =
      str(payload, 'session_id') ?? str(payload, 'parent_session_id') ?? ''
    // `process.detached` переводит в фон **уже идущий** прогон: у него в
    // payload есть `kind` (`subagent` — блокирующий `task`, `process` — shell),
    // и запись должна попасть в реестр правильным видом.
    const payloadKind = str(payload, 'kind')
    const kind: BackgroundRunKind =
      payloadKind === 'subagent' || payloadKind === 'process'
        ? payloadKind
        : isChild
          ? 'subagent'
          : 'process'
    const childSessionId =
      isChild || type === 'process.detached' ? str(payload, 'child_session_id') : undefined
    const id = backgroundRunId ?? childSessionId ?? str(payload, 'process_id')
    if (!id) return

    // `child.started` — прогон только начался (не терминальное событие).
    const terminal =
      type === 'process.exited' || type === 'process.stopped' || (isChild && type !== 'child.started')
    const status = isChild
      ? type === 'child.started' ? 'running' : statusFromChildTerminal(type, payload.state)
      : terminal
        ? statusFromState(payload.state)
        : 'running'

    set((s) => {
      const prev = s.byId[id]
      const now = new Date().toISOString()
      const patch: Partial<BackgroundRunRecord> = {
        kind,
        status,
        sessionId: sessionId || prev?.sessionId || '',
        ...(prev?.projectId !== undefined ? { projectId: prev.projectId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...(isProcess ? { command: str(payload, 'command') ?? prev?.command } : {}),
        ...(isProcess ? { cwd: str(payload, 'cwd') ?? prev?.cwd } : {}),
        ...(isProcess ? { pid: num(payload, 'pid') ?? prev?.pid } : {}),
        ...(isProcess && str(payload, 'log_path')
          ? { logPath: str(payload, 'log_path') }
          : {}),
        ...(num(payload, 'exit_code') !== undefined
          ? { exitCode: num(payload, 'exit_code') }
          : {}),
        ...(str(payload, 'signal') ? { signal: str(payload, 'signal') } : {}),
        ...(isChild && str(payload, 'description')
          ? { description: str(payload, 'description') }
          : {}),
        ...(isChild && str(payload, 'agent_role')
          ? { agentRole: str(payload, 'agent_role') }
          : {}),
        startedAt: prev?.startedAt ?? now,
        updatedAt: now,
      }
      if (terminal) patch.finishedAt = now

      const byId = { ...s.byId, [id]: { ...prev, ...patch } as BackgroundRunRecord }
      const pendingIds = s.pendingIds.includes(id)
        ? s.pendingIds
        : [...s.pendingIds, id]
      return { byId, order: sortOrder(byId), pendingIds }
    })
  },

  upsert: (run) => {
    set((s) => {
      const byId = { ...s.byId, [run.id]: { ...s.byId[run.id], ...run } }
      return { byId, order: sortOrder(byId) }
    })
  },

  remove: (id) => {
    set((s) => {
      const prefix = `${id}:`
      const logKeys = Object.keys(s.logs).filter((key) => key.startsWith(prefix))
      if (!s.byId[id] && logKeys.length === 0) return {}
      const byId = { ...s.byId }
      delete byId[id]
      // Логи прогона удаляются **всех потоков** (ключ — `runId:stream`).
      const logs = { ...s.logs }
      for (const key of logKeys) delete logs[key]
      return {
        byId,
        logs,
        order: sortOrder(byId),
        pendingIds: s.pendingIds.filter((pending) => pending !== id),
      }
    })
  },

  clear: () => {
    set({
      byId: {},
      order: [],
      blocking: [],
      blockingLoaded: false,
      blockingScope: null,
      blockingScopeKey: null,
      blockingKnownIds: [],
      logs: {},
      pendingIds: [],
      queryIds: {},
      pageMeta: {},
      listScope: null,
      listLoaded: false,
      error: null,
      stalledAt: null,
    })
  },

  removeBlocking: (id) => {
    set((s) => {
      if (!s.blocking.some((run) => run.id === id)) return {}
      return {
        blocking: s.blocking.filter((run) => run.id !== id),
        blockingKnownIds: s.blockingKnownIds.filter((known) => known !== id),
      }
    })
  },

  mergeLog: (runId, stream, chunk) => {
    set((s) => {
      const key = processLogKey(runId, stream)
      const prev = s.logs[key]
      const content = prev?.content ?? ''
      let nextContent: string
      if (chunk.offset === 0) {
        // Отрезок с начала — полная перезагрузка лога.
        nextContent = chunk.content
      } else if (chunk.offset < (prev?.offset ?? 0)) {
        // Отрезок уже получен — не дублируем.
        nextContent = content
      } else {
        nextContent = content + chunk.content
      }
      const nextOffset = Math.max(
        chunk.nextOffset ?? chunk.offset + chunk.content.length,
        prev?.offset ?? 0,
      )
      return {
        logs: {
          ...s.logs,
          [key]: {
            content: nextContent,
            offset: nextOffset,
            totalBytes: chunk.totalBytes ?? prev?.totalBytes ?? nextContent.length,
            truncated: chunk.truncated ?? prev?.truncated ?? false,
          },
        },
      }
    })
  },
}))

/** Сколько фоновых прогонов сейчас выполняется. */
export function runningCount(state: {
  byId: Record<string, BackgroundRunRecord>
}): number {
  return Object.values(state.byId).filter((run) => run.status === 'running').length
}

/** Записи реестра по сессии-владельцу (в порядке реестра — свежие первыми). */
export function bySession(
  state: { byId: Record<string, BackgroundRunRecord>; order: string[] },
  sessionId: string,
): BackgroundRunRecord[] {
  const out: BackgroundRunRecord[] = []
  for (const id of state.order) {
    const run = state.byId[id]
    if (run && run.sessionId === sessionId) out.push(run)
  }
  return out
}

/** Блокирующие прогоны сессии-владельца (порядок — как пришёл от сервера). */
export function blockingBySession(
  state: { blocking: BlockingRun[] },
  sessionId: string,
): BlockingRun[] {
  return state.blocking.filter((run) => run.sessionId === sessionId)
}
