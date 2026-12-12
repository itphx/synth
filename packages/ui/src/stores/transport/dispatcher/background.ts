// Фоновая работа и уведомления о ней (ADR-111/ADR-113): терминальные
// состояния прогонов, тосты старта/финиша, метки вопросов и подтверждений.
// Вынесено из `transportStore.ts` (ADR-095, шаг T4): потребители — диспетчер
// (`dispatcher/index.ts` — семейства `process.*`/`child.*`) и группы
// `dispatcher/tools.ts`/`dispatcher/approvals.ts`.

import { useChatStore } from '../../chatStore'
import { useProcessesStore } from '../../processesStore'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import type { QuestionItem } from '@itphx/synth-shared/types'

/**
 * ADR-111/ADR-113: UI-уведомления о фоновой работе (старт/финиш).
 *
 * Дедупа нет: каждое пришедшее событие фоновой работы даёт уведомление —
 * корневая причина дублей устранена в ядре (единый `enqueueUserMessage`),
 * события шины не реплеятся, у реальных прогонов разные `background_run_id`.
 */
/** Стартовые события фоновой работы. */
export const BACKGROUND_START_EVENTS = new Set(['process.started', 'child.started'])

/** Терминальные события фоновой работы. */
export const BACKGROUND_FINISH_EVENTS = new Set([
  'process.exited',
  'process.stopped',
  'child.completed',
  'child.failed',
  'child.cancelled',
])

/** Максимальная длина имени прогона в уведомлении. */
export const BACKGROUND_NOTIFY_NAME_LIMIT = 80

/** Терминальное состояние прогона по событию и payload. */
export function backgroundFinishState(
  type: string,
  payload: Record<string, unknown>,
): 'completed' | 'failed' | 'cancelled' {
  const state = payload.state
  if (state === 'completed' || state === 'failed' || state === 'cancelled') return state
  if (type === 'process.stopped') return 'cancelled'
  if (type === 'child.failed') return 'failed'
  if (type === 'child.cancelled') return 'cancelled'
  return 'completed'
}

/**
 * Durable-исход последнего хода **дочерней** сессии из события канала родителя
 * (`child.sessionupdated`, сводка ребёнка в поле `session`).
 *
 * Зачем: карточка `task` в ленте родителя рисует бар «Сабагент остановлен» по
 * **историческому** `result.metadata` вызова (`isError`/`attempts`) — его никто
 * не переписывает, поэтому после успешного продолжения прогона бар висел вечно.
 * Единственный источник истины о том, «всё ещё ошибка или уже нет», — durable
 * `status.last_turn` ребёнка (его пишет финализация дочерней сессии), и он
 * приезжает этим событием. Своего канала не заводим (ADR-024/ADR-118).
 *
 * Имя события — `child.sessionupdated` (как у публикатора
 * `task/child-session.ts`); без точек (`child.session.updated`) — на случай
 * транспорта, нормализующего точки в имени кадра.
 *
 * `child.message.added` здесь **не** разбирается осознанно: вывести исход хода
 * из `execution_stopped` значило бы продублировать в UI маппинг причин ядра
 * (`lastTurnOutcomeFor`), а сводка приходит на каждую запись ребёнка — то есть
 * не позже.
 */
export function applyChildSessionSummary(type: string, payload: Record<string, unknown>): void {
  if (type !== 'child.sessionupdated' && type !== 'child.session.updated') return
  const session = payload.session
  if (!session || typeof session !== 'object') return
  const rec = session as Record<string, unknown>
  const childId = typeof rec.id === 'string' && rec.id !== '' ? rec.id : undefined
  if (!childId) return
  const status = rec.status && typeof rec.status === 'object'
    ? rec.status as Record<string, unknown>
    : undefined
  const raw = status?.last_turn
  const lastTurn = raw && typeof raw === 'object'
    ? (() => {
        const turn = raw as Record<string, unknown>
        const outcome = typeof turn.outcome === 'string' ? turn.outcome : ''
        if (outcome === '') return null
        return {
          outcome,
          ...(typeof turn.reason === 'string' && turn.reason !== '' ? { reason: turn.reason } : {}),
          ...(typeof turn.at === 'string' && turn.at !== '' ? { at: turn.at } : {}),
        }
      })()
    : null
  useChatStore.getState().setChildLastTurn(childId, lastTurn)
}

/**
 * Имя прогона для уведомления: команда (процесс) или описание (саб-агент).
 *
 * Берётся из реестра фоновых прогонов (запись уже применена событием), иначе
 * — из payload. Длинные значения обрезаются.
 */
export function backgroundRunName(
  isChild: boolean,
  payload: Record<string, unknown>,
): string {
  const runId = typeof payload.background_run_id === 'string' ? payload.background_run_id : ''
  const record = runId ? useProcessesStore.getState().byId[runId] : undefined
  const raw = isChild
    ? record?.description ?? payload.description
    : record?.command ?? payload.command
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (name.length <= BACKGROUND_NOTIFY_NAME_LIMIT) return name
  return `${name.slice(0, BACKGROUND_NOTIFY_NAME_LIMIT - 1)}…`
}

/** Максимальная длина имени вопроса в уведомлении. */
export const QUESTION_NOTIFY_NAME_LIMIT = 60

/** Предел длины команды в тосте подтверждения (без переносов строк). */
export const PERMISSION_NOTIFY_COMMAND_LIMIT = 60

/**
 * Похожа ли команда на секрет — такую в тост не выводим.
 *
 * Тост виден вне сессии (в т.ч. на общем экране), а `execute_shell` часто несёт
 * токены/пароли в аргументах: при совпадении показываем только имя тула.
 */
export const SECRET_LIKE_COMMAND =
  /(passw|passwd|secret|token|api[_-]?key|apikey|bearer|authorization|private[_-]?key|credentials?|-----begin|synth_(svc|sk)_)/i

/**
 * Что показать в тосте «Требуется подтверждение: …».
 *
 * Для `execute_shell` добавляем короткий префикс команды (первый исполняемый
 * сегмент) — иначе непонятно, что именно просят подтвердить, не открывая
 * сессию; переносы строк схлопываем, длинное обрезаем, секреты не выводим.
 */
export function permissionNotifyLabel(toolName: string, commands: string[] | undefined): string {
  if (toolName !== 'execute_shell') return toolName
  const raw = commands?.[0]
  if (!raw) return toolName
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (!oneLine || SECRET_LIKE_COMMAND.test(oneLine)) return toolName
  const command =
    oneLine.length > PERMISSION_NOTIFY_COMMAND_LIMIT
      ? `${oneLine.slice(0, PERMISSION_NOTIFY_COMMAND_LIMIT - 1)}…`
      : oneLine
  return `${toolName}: ${command}`
}

/**
 * Имя вопроса для уведомления: короткий заголовок первого вопроса.
 *
 * Fallback — `question`; длинные значения обрезаются (как имя прогона).
 */
export function questionNotifyName(questions: QuestionItem[] | undefined): string {
  const header = questions?.[0]?.header
  const name = typeof header === 'string' ? header.trim() : ''
  if (!name) return 'question'
  if (name.length <= QUESTION_NOTIFY_NAME_LIMIT) return name
  return `${name.slice(0, QUESTION_NOTIFY_NAME_LIMIT - 1)}…`
}

/**
 * Показать уведомление о фоновой работе (старт/финиш прогона).
 *
 * События, которые не относятся к фоновой работе, игнорируются. Каждое
 * пришедшее событие даёт уведомление (дедупа нет).
 */
export function notifyBackgroundRun(type: string, payload: Record<string, unknown>): void {
  const isStart = BACKGROUND_START_EVENTS.has(type)
  const isFinish = BACKGROUND_FINISH_EVENTS.has(type)
  if (!isStart && !isFinish) return

  const isChild = type.startsWith('child.')
  const name = backgroundRunName(isChild, payload)
  const sessionId =
    (typeof payload.session_id === 'string' ? payload.session_id : undefined) ??
    (typeof payload.parent_session_id === 'string' ? payload.parent_session_id : undefined)

  if (isStart) {
    // ADR-111 §detach: событие старта помечено признаком перевода в фон
    // (`detached: true`) — прогон уже шёл, отдельный тост «запущен» не нужен
    // (перевод показывает свой тост, а запись в реестре создаётся как обычно).
    if (payload.detached === true) return
    notifyMessage({
      text: i18nText(isChild ? 'notify.background.subagentStarted' : 'notify.background.started', { name }),
      type: 'info',
      category: 'system',
      ...(sessionId ? { sessionId } : {}),
      // Просто тост: фоновая работа не требует действия человека.
      requiresAction: false,
    })
    return
  }

  const state = backgroundFinishState(type, payload)
  const textKey = isChild
    ? state === 'failed'
      ? 'notify.background.subagentFailed'
      : state === 'cancelled'
        ? 'notify.background.subagentCancelled'
        : 'notify.background.subagentCompleted'
    : state === 'failed'
      ? 'notify.background.failed'
      : state === 'cancelled'
        ? 'notify.background.cancelled'
        : 'notify.background.completed'
  notifyMessage({
    text: i18nText(textKey, { name }),
    type: state === 'failed' ? 'error' : state === 'cancelled' ? 'warning' : 'success',
    category: 'system',
    ...(sessionId ? { sessionId } : {}),
    // Завершение фонового прогона не требует действия: сессию в дереве не
    // красим и непрочитанное не накапливаем (регресс 0.13.x — красили).
    requiresAction: false,
  })
}

/**
 * Перечитать блокирующие прогоны после события detach.
 *
 * Только если снимок уже был загружен (иначе панель «Процессы» ещё не
 * открывалась, и событию нечего обновлять — панель загрузит список сама).
 */
export function refreshBlockingSnapshot(): void {
  const store = useProcessesStore.getState()
  if (!store.blockingLoaded) return
  void store.refreshBlocking()
}

/**
 * Перечитать список панели «Процессы» после терминального события прогона.
 *
 * Только если список уже загружали: панель ещё не открывалась — перечитывать
 * нечего (она загрузит список сама). Ошибка запроса не пробрасывается: это
 * фоновое обновление, состояние ошибки пишет сам `load`.
 */
export function refreshListSnapshot(): void {
  void useProcessesStore.getState().refreshList()
}

