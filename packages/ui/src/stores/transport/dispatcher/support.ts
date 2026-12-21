// Швы диспетчера событий шины: адресация сообщений по `id`, сведение
// live-данных в форму стора, предикаты снимка сервера, коалесинг обновлений
// дерева/Git-вкладки. Вынесено из `transportStore.ts` (ADR-095, шаг T4):
// потребители — группы обработчиков (`dispatcher/*.ts`) и сам диспетчер;
// фасад реэкспортирует публичные имена (`closeHungTurn`, `closeTurnIfServerIdle`,
// `scheduleTreeRefresh`, `TREE_REFRESH_DEBOUNCE_MS`, `__resetTreeRefreshForTests`).

import { useChatStore } from '../../chatStore'
import { useGitStore } from '../../gitStore'
import { usePermissionStore } from '../../permissionStore'
import { useProjectsStore } from '../../projectsStore'
import { useSessionsStore } from '../../sessionsStore'
import { useUIStore } from '../../useUIStore'
import { clearRetryState, isTurnFresh } from '../live-turn'
import { asNonEmptyString } from '../primitives'
import { finishTurnAndRefreshQueue } from '../queue'
import { synthApi } from '@/lib/api/synthApi'
import type { ActiveTurn, CostBreakdown, MessageStatus } from '../../chatStore'

/**
 * ADR-118 §1: идентификаторы частей детерминированные — текст
 * `msg:text:<ordinal>`, вызов инструмента — `callId`. По ним части и
 * дельти адресуются однозначно (upsert, а не append).
 */
export const TEXT_PART_PREFIX = 'msg:text:'

// Полный refresh сессии с сервера после событий плана/ToDo (plan.approved,
// plan.updated, todos.updated). Гарантирует актуальность todos/mode/plan_approved
// в сторе независимо от содержимого payload события.
export function refreshSessionFromApi(sid: string) {
  synthApi.getSession(sid)
    .then((sess) => {
      useSessionsStore.getState().upsertSession(sess)
      // ADR-119: серверная оценка занятости контекста из detail-DTO —
      // источник истины для индикатора (после сжатия она уменьшается).
      const usage = sess.context_usage
      if (usage) useChatStore.getState().setContextUsage(sid, usage)
    })
    .catch(() => false)
}

/**
 * ADR-118 §7: мутации сообщений адресуются по `id`. Серверные события
 * (`context.sliding_window_applied`, `message.quality_check`) несут позиционный
 * индекс — им он служит **только** способом найти сообщение в сторе.
 */
export function messageIdByIndex(sid: string, index: number): string | undefined {
  const messages = useChatStore.getState().messagesBySession[sid] ?? []
  return messages.find((m) => m.index === index)?.id
}

/**
 * Момент следующей попытки из аддитивного `retry_at` (ISO) — epoch ms.
 *
 * `undefined` — поля нет (старое ядро) или значение не разбирается: плашка
 * тогда считает от `retryInMs`, как раньше. Отдельный хелпер, потому что
 * значение читают три места (`stream.retry`, `subagent.retry`, durable
 * `activity.retry`) — разъехавшийся разбор дал бы разный отсчёт до и после
 * reload.
 */
export function parseRetryAt(value: unknown): number | undefined {
  const iso = asNonEmptyString(value)
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Накопление **дельт** прогресса саб-агента (`subagent.progress` несёт только
 * приращение с прошлой публикации, а не накопленный текст). Блок дописывается:
 * в текущей итерации — в конец последнего блока, в новой — новым блоком.
 */
export function appendDeltaBlock<T extends { text: string; iteration: number }>(
  blocks: T[],
  delta: string,
  iteration: number,
): T[] {
  if (!delta) return blocks
  const last = blocks[blocks.length - 1]
  if (last && last.iteration === iteration) {
    return [...blocks.slice(0, -1), { ...last, text: last.text + delta }]
  }
  return [...blocks, { text: delta, iteration } as T]
}

/**
 * ADR-118 §5: закрыть **зависший** локальный ход сессии.
 *
 * Зависание — когда терминальное событие хода не дошло/не применилось
 * (несовпадение `turnId`/`stream_id`, разрыв транспорта), а сервер уже
 * закончил ход. Без закрытия `turnBySession.status` навсегда остаётся
 * `streaming`: в дереве сессий и в ленте бесконечно моргает индикатор «идёт»,
 * композер живёт в режиме «в очередь + Стоп».
 *
 * Действия — те же, что у терминального события (`turn.finished`): статус хода,
 * снятие статусов повторов, закрытие оставшихся живых сегментов **этого** хода,
 * снятие полосы подтверждений, снятие неразрешённых вклиниваний и перечитка
 * очереди (ADR-118 §4). Идемпотентно: хода нет / он уже закрыт — `false`.
 */
export function closeHungTurn(
  sid: string,
  status: ActiveTurn['status'] = 'stopped',
  reason = '',
): boolean {
  const chat = useChatStore.getState()
  const turn = chat.turnBySession[sid]
  if (!turn || turn.status !== 'streaming') return false
  chat.finishTurn(sid, turn.turnId, status)
  // Живых сегментов у закрытого хода остаться не может: иначе в шапке
  // последнего блока остались бы точки «идёт» (та же логика, что в
  // `finalizeStreamingSegments` для `turn.finished`). Сегменты чужого (более
  // нового) хода не трогаем.
  const segmentStatus: MessageStatus = status === 'error'
    ? 'error'
    : status === 'completed' ? 'completed' : 'cancelled'
  for (const message of chat.messagesBySession[sid] ?? []) {
    if (message.status !== 'streaming' || !message.id) continue
    if (message.turn_id != null && message.turn_id !== turn.turnId) continue
    chat.setMessageStatus(sid, message.id, segmentStatus)
  }
  clearRetryState(sid)
  usePermissionStore.getState().clearSession(sid)
  finishTurnAndRefreshQueue(sid)
  console.debug(
    '[TransportStore] зависший ход закрыт:',
    sid,
    turn.turnId,
    status,
    reason ? `— ${reason}` : '',
  )
  return true
}

/**
 * ADR-118 §5: закрыть ход по **серверному** признаку простоя.
 *
 * `activity.type === 'idle'` и пустой `status.blocked` — сервер говорит, что
 * хода нет (и подтверждения никто не ждёт): локальный `streaming` ход после
 * окна грации считается зависшим. Защита от гонки — {@link TURN_START_GRACE_MS}.
 */
export function closeTurnIfServerIdle(
  sid: string,
  source: Record<string, unknown> | null | undefined,
  reason = 'сервер: activity=idle',
): boolean {
  const activity = (source?.activity ?? null) as Record<string, unknown> | null
  const activityType = asNonEmptyString(activity?.type)
  const statusObj = (source?.status ?? null) as Record<string, unknown> | null
  const blocked = statusObj ? statusObj.blocked : undefined
  if (activityType !== 'idle') return false
  if (blocked) return false
  const turn = useChatStore.getState().turnBySession[sid]
  if (!turn || turn.status !== 'streaming') return false
  if (isTurnFresh(sid, Date.now())) return false
  return closeHungTurn(sid, 'stopped', reason)
}

/**
 * ADR-118 §1: серверный снимок говорит «хода нет» (`activity.idle` + пустой
 * `status.blocked`).
 *
 * Отсутствие `activity` — **не** сигнал: большинство `session.updated` —
 * точечные флаги (`name`, `summarization_pending`, …), и трактовать их как
 * «простой» значило бы снимать состояние очереди на каждом таком событии.
 */
export function isServerIdleSnapshot(source: Record<string, unknown> | null | undefined): boolean {
  const activity = (source?.activity ?? null) as Record<string, unknown> | null
  if (asNonEmptyString(activity?.type) !== 'idle') return false
  const statusObj = (source?.status ?? null) as Record<string, unknown> | null
  const blocked = statusObj ? statusObj.blocked : undefined
  return !blocked
}

/**
 * ADR-118 §5: серверный снимок говорит «ход **идёт**».
 *
 * Обратный полюс {@link isServerIdleSnapshot}: `current_stream` (стрим открыт),
 * `activity.type` `busy`/`retry` (ход/автоповтор) или непустой `status.blocked`
 * (ход ждёт подтверждения). Нужен, чтобы после рестарта инстанса восстановить
 * живой ход по `session.updated`: журнал событий в памяти процесса пуст, и
 * кадры `turn.started`/`step.started` этот клиент уже не получит.
 *
 * Отсутствие полей — **не** сигнал (патч может быть частичным: точечные флаги
 * `name`/`summarization_pending` о ходе не высказываются).
 */
export function serverSaysTurnRunning(source: Record<string, unknown> | null | undefined): boolean {
  if (!source) return false
  if ((source.current_stream ?? null) != null) return true
  const activity = (source.activity ?? null) as Record<string, unknown> | null
  const activityType = asNonEmptyString(activity?.type)
  if (activityType === 'busy' || activityType === 'retry') return true
  const statusObj = (source.status ?? null) as Record<string, unknown> | null
  return Boolean(statusObj ? statusObj.blocked : undefined)
}

/**
 * ADR-118 §1: серверный снимок прямо отрицает остановку очереди
 * (`status.queue_stopped === false`). Только явное `false`: отсутствующее поле
 * в частичном патче ничего не значит.
 *
 * `serializeSession` ядра отдаёт поле **всегда** (`queue_stopped` — `boolean`),
 * поэтому полноценный снимок сессии здесь всегда высказывается определённо.
 */
export function isQueueStoppedCleared(source: Record<string, unknown> | null | undefined): boolean {
  const statusObj = (source?.status ?? null) as Record<string, unknown> | null
  return statusObj?.queue_stopped === false
}

/**
 * ADR-118 §1: серверный снимок говорит «очередь осознанно остановлена».
 *
 * Нужен как запрет для сброса по простою: `activity.idle` говорит про **ход**, а
 * не про остановку очереди — у настоящего стопа баннер «Обработка остановлена»
 * (и «Продолжить») должен остаться.
 */
export function isQueueStoppedByServer(source: Record<string, unknown> | null | undefined): boolean {
  const statusObj = (source?.status ?? null) as Record<string, unknown> | null
  return statusObj?.queue_stopped === true
}

/**
 * `status.last_turn.outcome` из патча `session.updated` — `undefined`, если
 * поля в патче **нет** (частичный патч: реагировать не на что).
 *
 * Зачем отдельный разбор: плашка финальной ошибки — клиентское состояние, но
 * истина об исходе хода — durable (`status.last_turn`, ядро пишет его
 * финализатором). Догон журнала (ADR-118 §6) приносит старое `stream.error`
 * уже после того, как ход успешно продолжился, — поэтому плашка обязана
 * сниматься по серверному исходу, а не жить до перезагрузки страницы.
 */
export function lastTurnOutcomeOfPatch(patch: Record<string, unknown> | null | undefined): string | undefined {
  const statusObj = (patch?.status ?? null) as Record<string, unknown> | null
  const lastTurn = (statusObj?.last_turn ?? null) as Record<string, unknown> | null
  if (!lastTurn || typeof lastTurn !== 'object') return undefined
  return asNonEmptyString(lastTurn.outcome)
}

/**
 * Дельта прогресса саб-агента: актуальное ядро присылает только приращение
 * (`content_delta`/`reasoning_delta`). Старое ядро (гибрид с другой версией)
 * присылало накопленный текст — вычитаем известный префикс, чтобы блок не
 * задвоился.
 */
export function progressDelta(
  payload: Record<string, unknown>,
  deltaKey: 'content_delta' | 'reasoning_delta',
  cumulativeKey: 'content' | 'reasoning',
  lastText: string,
): string {
  const delta = payload[deltaKey]
  if (typeof delta === 'string' && delta.length > 0) return delta
  if (deltaKey in payload) return ''
  const cumulative = payload[cumulativeKey]
  if (typeof cumulative !== 'string' || cumulative.length === 0) return ''
  return cumulative.startsWith(lastText) ? cumulative.slice(lastText.length) : cumulative
}

/** fs.changed: окно коалесинга refresh Git-вкладки на проект. */
const GIT_REFRESH_DEBOUNCE_MS = 400
const gitRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * fs.changed: перечитывает реестр репозиториев проекта (git-операции агента
 * могли изменить workspace). Debounce — не чаще ~400 мс на проект.
 */
export function scheduleGitRefresh(projectId: string) {
  const existing = gitRefreshTimers.get(projectId)
  if (existing) clearTimeout(existing)
  gitRefreshTimers.set(projectId, setTimeout(() => {
    gitRefreshTimers.delete(projectId)
    const project = useProjectsStore.getState().projects.find((p) => p.id === projectId)
    if (project) void useGitStore.getState().loadRepos(projectId, project.repos ?? null)
    // Статус рабочего дерева — следом (без `force`: клиентский TTL схлопнет дубли).
    void useGitStore.getState().loadStatus(projectId)
  }, GIT_REFRESH_DEBOUNCE_MS))
}

/**
 * Окно коалесинга перечитывания дерева проектов/сессий (список + список).
 *
 * События дерева приходят **сериями**: каскадная архивация проекта — десятки
 * `project.updated` подряд (per-session события при каскаде не шлются,
 * PROP-154), массовый перенос — пачка `session.moved`, `kind:'access'` — по
 * каждому изменению состава доступа. Каждое такое событие требует пары
 * `GET /projects` + `GET /sessions`, то есть N пар подряд.
 */
export const TREE_REFRESH_DEBOUNCE_MS = 200
let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Перечитывание дерева (списки проектов и сессий) — **одна** пара запросов на
 * серию событий.
 *
 * Семантика окна, а не «отложенного хвоста»: событие в окне только складывается
 * в уже запланированное перечитывание и **не** сдвигает таймер, иначе поток
 * событий чаще окна (`kind:'access'` по кругу участников) откладывал бы запрос
 * бесконечно. Ошибки глотаем — ровно так же, как делали вызовы на местах: стор
 * сам пишет `error` и оставляет список прежним.
 */
export function scheduleTreeRefresh(): void {
  if (treeRefreshTimer !== null) return
  treeRefreshTimer = setTimeout(() => {
    treeRefreshTimer = null
    void useProjectsStore.getState().loadProjects().catch(() => {})
    void useSessionsStore.getState().loadSessions().catch(() => {})
  }, TREE_REFRESH_DEBOUNCE_MS)
}

/** Сброс незавершённого окна коалесинга (тесты: fake timers и утечка между ними). */
export function __resetTreeRefreshForTests(): void {
  if (treeRefreshTimer !== null) clearTimeout(treeRefreshTimer)
  treeRefreshTimer = null
}

/** ADR-070 §2.6: usage live-события (camelCase из ядра) → snake_case стора. */
export function mapUsage(raw: unknown): {
  input_tokens: number
  output_tokens: number
  total_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  reasoning_tokens?: number
} | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, number>
  return {
    input_tokens: u.inputTokens || 0,
    output_tokens: u.outputTokens || 0,
    total_tokens: u.totalTokens || 0,
    cache_read_tokens: u.cacheReadTokens,
    cache_write_tokens: u.cacheWriteTokens,
    reasoning_tokens: u.reasoningTokens,
  }
}

/** ADR-070 §2.6: cost_breakdown live-события уже в camelCase — как в сторе. */
export function mapCostBreakdown(raw: unknown): CostBreakdown | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  return raw as CostBreakdown
}

/**
 * Открыта ли сессия в **активной** центральной вкладке.
 *
 * Тост о вопросе/подтверждении нужен только для неактивной сессии: в открытой
 * сессии док вопроса и карточка подтверждения и так видны пользователю
 * (прецедент openchamber — `permission-toast`). Непрочитанный счётчик в дереве
 * инкрементит сам `notifyMessage` — и только при `requiresAction: true`.
 */
export function isSessionActive(sessionId: string): boolean {
  const state = useUIStore.getState()
  const activeTab = state.centerTabs.find((t) => t.id === state.activeCenterTabId)
  return activeTab?.data?.sessionId === sessionId
}

/**
 * Область уровневой операции и вид мутации из payload событий
 * `mcp.updated`/`skills.updated`. `action` нужна стору MCP, чтобы отличить
 * `status` (меняется только соединение, реестр не трогаем) от мутации реестра.
 */
export function updatedEventScope(payload: Record<string, unknown>): {
  scope?: 'instance' | 'project' | 'session'
  projectId?: string
  sessionId?: string
  action?: string
} {
  const scope = payload.scope
  const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
  const action = typeof payload.action === 'string' ? payload.action : undefined
  return {
    ...(scope === 'instance' || scope === 'project' || scope === 'session' ? { scope } : {}),
    ...(projectId ? { projectId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(action ? { action } : {}),
  }
}

