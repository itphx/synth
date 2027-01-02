// sessions: домен API v2 (ADR-095) — объект `sessionsApi` и его DTO.

import type {
  PromptHistoryInfo,
  PromptManifest,
  PromptMeta,
  PromptState,
  PromptToolDetail,
  SessionStats,
  TodoItem,
} from '@itphx/synth-shared'
import type { PermissionRuleMeta, PromptAcceptedResponse, SessionMode, SteerMode } from '@itphx/synth-shared/types'
import type { SessionFilesResponse, TodoPriority, TodoStatus } from '@itphx/synth-shared/types'
import type { EntityOrigin } from './common'
import type { UserSettingsResponse } from './user-settings'
import { BASE_URL, fetchJSON } from './base'
import {
  PERMISSION_ASK_TIMEOUT_MS,
  parsePermissionPreview,
  parsePermissionTrigger,
  type PermissionRequest,
} from '@/stores/permissionStore'

/**
 * Контекст терминала, уходящий вместе с вопросом агента.
 *
 * Контракт `POST /sessions/:id/prompt`: `context` — **отдельное** сообщение-контекст
 * (сервер оборачивает `content` в `[CONTENT …]` и сохраняет его **до** вопроса),
 * поэтому текст вопроса остаётся чистым. Поля — snake_case, как в HTTP-теле.
 */
export interface TerminalPromptContext {
  /** Id терминала, из которого взят вывод. */
  terminal_id: string
  /** Сырой вывод терминала (строки через `\n`). */
  content: string
  /** Рабочий каталог терминала. */
  cwd?: string
  /** Оболочка терминала. */
  shell?: string
  /** Статус терминала на момент отправки. */
  status?: 'starting' | 'running' | 'exited'
  /** Сколько строк ушло в контекст. */
  lines?: number
  /** Вывод обрезан (по лимиту строк или по лимиту байт). */
  truncated?: boolean
}

export interface SessionData {
  id: string
  /** Происхождение сущности (гибридный режим): local — локальный мир, remote — удалённый backend. */
  origin?: EntityOrigin
  name: string | null
  parent_id?: string | null
  branch_point?: string | null
  /** Флаг «план утверждён через plan_exit» (ADR-039), сериализуется как plan_approved. */
  plan_approved?: boolean | null
  /** Todo-список сессии (тул todo_write), сериализуется как todos. */
  todos?: TodoItem[] | null
  session_origin?: string | null
  /** Текущий runtime-режим сессии (ADR-025): 'plan' — только чтение, 'act' — полный доступ, 'yolo' — автоподтверждение. */
  mode?: SessionMode
  /** Применим ли переключатель режимов к агенту сессии (ADR-025). false для read-only агентов. undefined → считается true. */
  mode_applicable?: boolean
  /**
   * Модель, заданная **агентом** сессии (`AgentDefinition.provider`/`model`).
   *
   * Пара агента авторитетна: движок перекрывает ею настройки сессии, роутер и
   * балансир, поэтому композер показывает именно её, а селектор модели
   * отключает. `null`/отсутствует — агент пару не задаёт (работает как прежде).
   *
   * `provider`/`model` — **разрешённая** пара (недостающая половина достроена
   * сервером тем же резолвером, что у движка); `failure` — код отказа
   * (`agent_model_unknown`/`agent_model_ambiguous`/`agent_provider_unknown`),
   * при котором ход завершится ошибкой, а половины — то, что объявлено.
   */
  agent_model?: {
    provider: string | null
    model: string | null
    failure: 'agent_model_unknown' | 'agent_model_ambiguous' | 'agent_provider_unknown' | null
  } | null
  user_id: string | null
  owner_id: string | null
  project_id: string | null
  /** ADR-126 §2: явные участники сессии (источник `@user`-пикера). */
  participants?: Array<{ user_id: string; role: string }>
  /**
   * ADR-114: привязка к worktree (рабочий каталог сессии) — null/undefined,
   * если привязки нет.
   */
  worktree?: SessionWorktreeBinding | null
  /** Канонический ключ иконки сессии (PROJECT_ICON_KEYS) или null. */
  icon?: string | null
  /** Канонический ключ цвета сессии (PROJECT_COLOR_KEYS) или null. */
  color?: string | null
  /**
   * История сообщений.
   *
   * Список (`GET /sessions`) и детальная сводка (`GET /sessions/:id`) историю
   * **не отдают** — поле может отсутствовать. Полная история приходит в
   * `GET /sessions/:id/messages` (постранично).
   */
  messages?: Array<{
    index: number
    id?: string
    seq?: number
    /**
     * ADR-118 §2: монотонный порядок записи в истории (не перенумеровывается),
     * `null` — сообщение ещё не материализовано.
     */
    ord?: number | null
    /** ADR-118 §1: идентификатор хода, которому принадлежит сообщение. */
    turn_id?: string | null
    /** ADR-118 §1: индекс шага внутри хода (0-based). */
    step_index?: number | null
    /**
     * ADR-118 §5: статус сообщения-хода — `streaming` означает идущий ход
     * (восстановление живого хода после перезагрузки).
     */
    status?: 'streaming' | 'completed' | 'cancelled' | 'error' | null
    origin?: string
    source_msg_id?: string | null
    parts?: Array<{ id: string; type: string; data: unknown }> | null
    role: string
    content: string
    author: string | null
    disabled: boolean
    pinned: boolean
    usage: Record<string, number> | null
    timestamp: string
    tool_calls?: unknown
    tool_call_id?: string | null
    reasoning?: string | null
    reasoning_blocks?: unknown | null
    intermediate_text_blocks?: unknown | null
    source?: string | null
    agent_role?: string | null
    summary_of?: number[] | null
    debug_data?: Record<string, unknown> | null
    metadata?: Record<string, unknown> | null
  }>
  pending_messages: unknown[]
  /**
   * Runtime-статус сессии (snake_case — как в DTO ядра).
   *
   * Поля `cancel_requested*`/`queue_stopped*`/`last_turn` — аддитивные:
   * старый бэкенд их не отдаёт, клиент работает как прежде (см.
   * `sessionBadgeState` — единственный источник цвета названия и точки
   * статуса в левом дереве).
   */
  status: {
    /** Причина блокировки сессии (`LOCKED`/…), `null` — не заблокирована. */
    blocked: string | null
    /** Запрошен останов текущего хода (кнопка «Стоп»), процессор ещё не завершился. */
    cancel_requested?: boolean
    /** Момент запроса останова (ISO), `null` — останова не запрашивали. */
    cancel_requested_at?: string | null
    /**
     * Обработка очереди **осознанно остановлена** (Stop/stall): UI показывает
     * баннер «Обработка остановлена» и ждёт решения человека, а не
     * автозапуска после рестарта.
     */
    queue_stopped?: boolean
    /** Момент остановки обработки очереди (ISO). */
    queue_stopped_at?: string | null
    /**
     * Durable-исход последнего хода (пишет ядро в финализаторе):
     * `outcome` — грубый класс, `reason` — конкретная StopReason
     * (`provider_error`, `steps_limit`, `stopped_by_user`, …), `at` — ISO-время.
     *
     * `null`/отсутствие — ход ни разу не завершался (legacy-сессия) либо
     * бэкенд старше поля.
     */
    last_turn?: {
      outcome: 'completed' | 'error' | 'limit' | 'stopped' | 'cancelled'
      /** Конкретная причина остановки (`StopReason` ядра). */
      reason?: string
      /** Момент записи (ISO) — по нему считается «просмотрено». */
      at: string
    } | null
    /**
     * ADR-149: durable-счётчик автовосстановления прерванного хода.
     *
     * `attempts` — сколько раз инстанс сам возобновлял ход, `attempts_at` —
     * метки попыток (по ним считается crash-loop), `last_at` — момент
     * последней попытки. `null` — попыток не было (счётчик не заводился либо
     * сброшен ручным повтором `POST /sessions/:id/recovery/retry`).
     */
    recovery?: {
      attempts: number
      attempts_at: string[]
      last_at: string | null
    } | null
    /**
     * ADR-149: автовосстановление **запрещено бюджетом** — производный флаг
     * ядра (`evaluateRecovery`: выключено / попытки исчерпаны / crash-loop).
     *
     * Аддитивное поле: старый бэкенд его не отдаёт (`false`/отсутствие) —
     * клиент просто не показывает действие «Повторить восстановление».
     * Занятость (`activity`) флаг не учитывает: во время хода действие не
     * показывать — решение клиента (сервер ответит `409 LOCKED`).
     */
    recovery_exhausted?: boolean
    /**
     * Серверная метка «исход последнего хода просмотрен» (новый сервер; `null` —
     * не просмотрено). Формат ключа — `"<outcome>|<at>"`, тот же, что у `turnKey`
     * в `session-badge-state.ts`; модель сверяет его с текущим `last_turn` на
     * равенство.
     *
     * Отсутствие поля — старый сервер: решает локальная метка
     * (`notificationStore.ackedTurnBySession`). Поле аддитивное.
     */
    viewed_turn_key?: string | null
    /**
     * Ключ исхода последнего хода, для которого человек **снял плашку
     * финальной ошибки** (`POST /sessions/:id/dismiss-error`).
     *
     * Не путать с `viewed_turn_key` выше (та гасит цвет названия сессии): это
     * поле — про плашку `StreamErrorPanel`: «повторять уже нечего», снято
     * человеком и видно всем клиентам (сквозное снятие). Формат — `"<outcome>|<at>"`
     * (тот же `turnKey`), сверяется с текущим `last_turn` **на равенство** —
     * смена исхода автоматически возвращает плашку.
     *
     * Отсутствие поля — старый сервер или гибрид: решает локальная отметка
     * (`chatStore.dismissedDurableErrorBySession`). Поле аддитивное.
     */
    dismissed_error_turn_key?: string | null
  }
  /**
   * Статус активности сессии (публичный контракт ядра): `retry` > `busy` > `idle`.
   *
   * - `idle` — хода нет, очередь не обрабатывается;
   * - `busy` — идёт ход (`current_stream`) либо сессия заблокирована;
   * - `retry` — LLM-вызов упал с восстанавливаемой ошибкой, процессор ждёт
   *   backoff (у ядра в этом варианте есть ещё `attempt`/`maxRetries`/
   *   `retryAt`/`error`/`errorType`).
   *
   * Поле аддитивное: отсутствие — старый бэкенд, клиент считает «не busy».
   */
  activity?: {
    type: 'idle' | 'busy' | 'retry'
    /** Идентификатор активного хода (`busy`), иначе `null`. */
    turnId?: string | null
    /** Идентификатор живого потока (`busy`/`retry`), иначе `null`. */
    streamId?: string | null
    /** `retry`: номер и предел попыток, момент следующей, текст и тип ошибки. */
    attempt?: number
    maxRetries?: number
    retryAt?: string
    error?: string
    /** ADR-041: классификация ошибки — по ней плашка показывает локализованную причину. */
    errorType?: string
  }
  settings: Record<string, unknown> & {
    /** ADR-029: метаданные сессионных allow-правил (автор/время выдачи). */
    permissionRuleMeta?: PermissionRuleMeta[]
  }
  sticky_notes: StickyNoteData[]
  summarization_pending: boolean
  can_summarize: boolean
  /**
   * ADR-119: занятость контекстного окна «прямо сейчас» (серверная оценка
   * после учёта компактизации). Поле аддитивное: в списке сессий его нет —
   * только в точечных ответах (деталь сессии).
   */
  context_usage?: ContextUsage | null
  /**
   * Число неотвеченных запросов подтверждения прав (ADR-029); 0 — нет.
   *
   * Аддитивное поле DTO сессии: список и деталь отдают его, чтобы дерево
   * сессий показывало метку «ждёт подтверждения прав» и **после перезагрузки
   * страницы** (живой стор клиента в этот момент пуст).
   */
  pending_approvals?: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  cache_hit_rate?: number
  processor_running: boolean | null
  created_at: string
  updated_at: string
  /** PROP-154 (Ф1): момент архивации (ISO), `null`/отсутствие — сессия активна. */
  archived_at?: string | null
  /** PROP-154 (Ф3): момент отметки «сессия завершена» (ISO), `null`/отсутствие — не завершена. */
  completed_at?: string | null
  /** PROP-154 (Ф3): id пользователя, поставившего отметку «завершена» (для баннера). */
  completed_by?: string | null
}

/**
 * ADR-114: привязка сессии к git-worktree — **снимок** на момент привязки
 * (каталог/ветка копируются из записи, чтобы резолв рабочего каталога не
 * требовал чтения порта на каждом ходу). В ответах API — snake_case.
 */
/**
 * ADR-119: занятость контекстного окна сессии — **серверная** оценка.
 *
 * `tokens` — оценка объёма контекста после учёта компактизации (тот же
 * счётчик, что триггерит авто-сжатие в ядре), `limit` — окно модели,
 * `estimated` — окно неизвестно (фолбэк-оценка).
 */
export interface ContextUsage {
  /** Оценка токенов в контексте сессии. */
  tokens: number
  /** Окно модели (или фолбэк-оценка). */
  limit: number
  /** Окно — фолбэк-оценка: у модели не задан `context_window`. */
  estimated: boolean
}

/**
 * Ответ компактизации контекста (`POST /sessions/:id/context/compact`).
 *
 * `compressed: false` — сжимать было нечего (причина в `reason`); `after_tokens`
 * — занятость окна после сжатия (обновляет индикатор без перечитывания сессии).
 */
export interface CompactContextResponse {
  compressed: boolean
  before_tokens?: number
  after_tokens?: number
  reason?: string
}

export interface SessionWorktreeBinding {
  /** Идентификатор записи worktree. */
  worktree_id: string
  /** Проект-владелец worktree. */
  project_id: string
  /** Репозиторий относительно `project.workspace` (null — корень workspace). */
  repo_path: string | null
  /** Абсолютный путь каталога worktree. */
  directory: string
  /** Ветка на момент привязки. */
  branch: string
}

export interface StickyNoteData {
  id: string
  content: string
  created_at: string
  updated_at: string
  disabled: boolean
}

/** Вид блокирующего прогона, который можно перевести в фон (ADR-111 §detach). */
export type BackgroundDetachKind = 'subagent' | 'process'

/** Переведённый в фон прогон в ответе `POST /sessions/:id/background`. */
export interface BackgroundDetachItem {
  /** id прогона (для `subagent` — id дочерней сессии). */
  id: string
  kind: BackgroundDetachKind
  /** Человеческое имя прогона (команда шелла / описание саб-агента), если известно. */
  title?: string
}

/** Прогон, который перевести не удалось (ответ `POST /sessions/:id/background`). */
export interface BackgroundDetachFailure {
  id: string
  kind: BackgroundDetachKind
  /** Код отказа (`DETACH_UNSUPPORTED`, ...). */
  code: string
  message?: string
}

/**
 * Ответ `POST /sessions/:id/background` (ADR-111 §detach): пустой `detached` —
 * штатный исход «нечего переводить», а не ошибка.
 */
export interface BackgroundSessionResponse {
  sessionId: string
  detached: BackgroundDetachItem[]
  failed?: BackgroundDetachFailure[]
}

/**
 * ADR-149: тело `POST /sessions/:id/resume-subagent` — необязательные
 * указания продолжения дочерней сессии.
 *
 * Пустое тело — «никаких указаний» (прежнее поведение). Поля приходят
 * только когда заданы: сервер разбирает тело как `{prompt?, model?, provider?}`.
 */
export interface SubagentResumeBody {
  /** Текст реплики ребёнку (обычное user-сообщение в его истории). */
  prompt?: string
  /** Новая модель прогона ребёнка. */
  model?: string
  /** Новый провайдер прогона ребёнка. */
  provider?: string
}

/**
 * Статус ручного повтора восстановления (ADR-149,
 * `POST /sessions/:id/recovery/retry`).
 *
 * - `started` — восстановление запущено (дочерняя сессия саб-агента);
 * - `resumed` — продолжен незавершённый ход основной сессии;
 * - `retried` — продолжен **терминально упавший** ход основной сессии
 *   (кнопка «Повторить» в плашке финальной ошибки): тот же ход с точки
 *   обрыва, без новой реплики и без потери сделанных шагов;
 * - `queued` — запущен процессор очереди;
 * - `nothing_to_resume` — восстанавливать нечего (200).
 */
export type RecoveryRetryStatus =
  | 'started'
  | 'resumed'
  | 'retried'
  | 'queued'
  | 'nothing_to_resume'

/** Ответ `POST /sessions/:id/recovery/retry` (ADR-149). */
export interface RecoveryRetryResponse {
  status: RecoveryRetryStatus
  /** Id потока продолженного хода (для `resumed`/`retried`). */
  stream_id?: string | null
  /** Id реплики продолженного хода (для `retried`). */
  message_id?: string | null
  /** Id дочерней сессии (для `started` — саб-агент). */
  child_session_id?: string
  /** Id родительской сессии (для `started`). */
  parent_session_id?: string
}

/**
 * Ожидающее ответа подтверждение прав — DTO `GET /sessions/:id/permissions`.
 *
 * Snake_case — как payload события `permission.asked` (ADR-029), чтобы клиент
 * переиспользовал разбор. `asked_at` (ISO-8601) — момент публикации запроса,
 * от него считается остаток таймера; `held` — пользователь остановил таймер
 * (запрос живёт до ответа, таймер ставить нельзя).
 */
export interface PendingPermissionDto {
  approval_id?: string
  tool?: string
  arguments?: Record<string, unknown> | null
  reason?: string | null
  asked_at?: string | null
  ask_timeout_ms?: number | null
  held?: boolean | null
  /** Превью изменений (аддитивно) — разбирается `parsePermissionPreview`. */
  preview?: unknown
  /** Паттерны shell-гранта, которые будут разрешены в сессии (аддитивно). */
  save?: string[] | null
  /** Точные исполняемые сегменты команды (аддитивно, ADR-029). */
  commands?: string[] | null
  /**
   * Каталоги, которые разрешит «Разрешить в сессии» (аддитивно, ADR-029).
   *
   * ⚠️ Ядро отдаёт это поле **в camelCase** (`saveDirectories`) — исключение
   * из snake_case-контракта DTO события (так же в `permission.asked`). Для
   * устойчивости принимаем и snake_case-вариант `save_directories`.
   */
  saveDirectories?: string[] | null
  save_directories?: string[] | null
  /**
   * Структурная причина ask'а («виновник», аддитивно) — разбирается
   * `parsePermissionTrigger`. ⚠️ Это НЕ аргументы тула: аргументы — в
   * `arguments`, параметры виновника — в `trigger.params`.
   */
  trigger?: unknown
  /**
   * true — ожидание **восстановлено после рестарта инстанса** (ADR-029):
   * живого ожидания в процессе нет, ответ применяется как разрешение
   * в сессии. Аддитивно: у обычного ожидания поля нет.
   */
  restored?: boolean | null
}

/**
 * Разбор DTO ожидающего подтверждения в запись стора (`PermissionRequest`).
 *
 * `null` — запись без `approval_id` (ответ сервера битый): пропускаем её,
 * чтобы в очереди не появилась карточка, на которую нельзя ответить.
 */
function toPermissionRequest(dto: PendingPermissionDto): PermissionRequest | null {
  const approvalId = typeof dto.approval_id === 'string' ? dto.approval_id.trim() : ''
  if (!approvalId) return null

  const preview = parsePermissionPreview(dto.preview)
  const save = Array.isArray(dto.save)
    ? dto.save.filter((item): item is string => typeof item === 'string')
    : undefined
  const commands = Array.isArray(dto.commands)
    ? dto.commands.filter((item): item is string => typeof item === 'string')
    : undefined
  const rawSaveDirectories = dto.saveDirectories ?? dto.save_directories
  const saveDirectories = Array.isArray(rawSaveDirectories)
    ? rawSaveDirectories.filter((item): item is string => typeof item === 'string')
    : undefined
  const trigger = parsePermissionTrigger(dto.trigger)
  const args = dto.arguments && typeof dto.arguments === 'object' ? dto.arguments : {}

  return {
    approvalId,
    toolName: dto.tool || 'tool',
    params: args as Record<string, unknown>,
    reason: dto.reason ?? '',
    // Момент публикации запроса: без него остаток таймера не считается —
    // отдаём «сейчас» (запрос живёт полный срок, как будто пришёл событием).
    askedAt: dto.asked_at || new Date().toISOString(),
    // `0` — «без таймаута» (сервер не отклоняет запрос по времени) — значение
    // сохраняется как есть; отсутствие поля — дефолт ask-таймаута.
    timeoutMs: dto.ask_timeout_ms ?? PERMISSION_ASK_TIMEOUT_MS,
    ...(dto.held ? { held: true } : {}),
    ...(preview ? { preview } : {}),
    ...(save ? { save } : {}),
    ...(commands ? { commands } : {}),
    ...(saveDirectories ? { saveDirectories } : {}),
    ...(trigger ? { trigger } : {}),
    // Восстановленное после рестарта инстанса ожидание (ADR-029): живого
    // waiter'а больше нет, ответ применяется как разрешение в сессии.
    ...(dto.restored ? { restored: true } : {}),
  }
}

/** ADR-070 §2.5: ответ GET /sessions/:id/prompt — состав системного промпта. */
export interface PromptInfoResponse {
  manifest: PromptManifest
  history: PromptHistoryInfo
  promptState: PromptState | null
  lastPromptMeta: PromptMeta | null
  /** ADR-071 §2.6: per-tool данные встроенных инструментов (аддитивно). */
  toolsDetail?: PromptToolDetail[]
}

/**
 * Страница списка сессий (`GET /api/v2/sessions`).
 *
 * Список **всегда пагинирован** и не содержит истории сообщений: полный
 * список сессий со всей историей давал пик heap и OOM на входе (ADR-089).
 * Полная история — `GET /api/v2/sessions/:id/messages`.
 */
export interface SessionListResponse {
  /** Сессии текущей страницы. */
  sessions: SessionData[]
  /** Всего видимых сессий (после фильтра видимости и `project_id`). */
  total: number
  /**
   * Число **основных** (не саб-агентских) сессий в фильтре — аддитивное поле.
   *
   * Не зависит от `limit`/`offset`: бейдж группы в дереве и итог порционной
   * догрузки не должны зависеть от пагинации. Старый сервер поля не отдаёт
   * (`undefined`) — тогда дерево считает по загруженным строкам.
   */
  main_total?: number
  /** Смещение текущей страницы. */
  offset: number
  /** Размер страницы (по умолчанию 100, максимум 500). */
  limit: number
  /** Курсор следующей страницы; `null` — страница последняя. */
  next_offset: number | null
  /**
   * Аддитивный признак offline-деградации гибрида (ADR-123): удалённая сторона
   * недоступна, в странице только локальный мир. Отсутствует в обычных ответах.
   */
  remote_offline?: boolean
}

/** Параметры страницы списка сессий. */
export interface SessionListParams {
  /**
   * Фильтр по проекту. `'none'` — **сессии без проекта** (серверный маркер
   * «без проекта»; пустой параметр = «фильтра нет»); `remote:<uuid>` — проектный
   * ref гибрида (фильтрует удалённая сторона).
   */
  project_id?: string | null
  /** Размер страницы (1..500). */
  limit?: number
  /** Смещение страницы (с 0). */
  offset?: number
  /** PROP-154 (Ф1): включить архивные сессии (`GET /sessions?include_archived=true`). */
  include_archived?: boolean
  /**
   * PROP-154 (Ф2): только **закреплённые** сессии пользователя
   * (`GET /sessions?pinned=true`) — в порядке списка закрепа, одной страницей.
   */
  pinned?: boolean
}

// --- ToDo сессии (PROP-054, волна 1) ---
//
// Точечные endpoint'ы ToDo: правки из UI идут по write-доступу к сессии
// (ADR-089, инвариант 16/21). Порядок = порядок массива, отдельной версии
// нет: операции атомарны под `SessionManager.withLock`.

/** Ответ операций с ToDo: актуальный список пунктов. */
export interface SessionTodosResponse {
  todos: TodoItem[]
}

/** Тело создания пункта ToDo (`POST /sessions/:id/todos`). */
export interface SessionTodoCreateBody {
  /** Текст пункта — Markdown (лимит 4 КиБ). */
  content: string
  status?: TodoStatus
  priority?: TodoPriority
  /** Связь с пунктом плана проекта (ADR-039). */
  planItemId?: string
}

/** Тело правки пункта ToDo (`PATCH /sessions/:id/todos/:todoId`). */
export interface SessionTodoPatchBody {
  content?: string
  status?: TodoStatus
  /** `null` — снять приоритет («без приоритета»). */
  priority?: TodoPriority | null
  /** `null` — снять связь с пунктом плана. */
  planItemId?: string | null
}

/** Тело очистки ToDo (`POST /sessions/:id/todos/clear`). */
export interface SessionTodoClearBody {
  /** Статусы, которые чистить (по умолчанию — `completed` + `cancelled`). */
  statuses?: TodoStatus[]
}

export const sessionsApi = {
  // Сессии
  /**
   * Страница списка сессий (`GET /api/v2/sessions`).
   *
   * Ответ — объект `{sessions, total, offset, limit, next_offset}`, а не массив.
   */
  async getSessionsPage(params?: SessionListParams): Promise<SessionListResponse> {
    const query = new URLSearchParams()
    if (params?.project_id !== undefined && params?.project_id !== null) {
      query.set('project_id', params.project_id)
    }
    if (params?.limit !== undefined) query.set('limit', String(params.limit))
    if (params?.offset !== undefined) query.set('offset', String(params.offset))
    if (params?.include_archived === true) query.set('include_archived', 'true')
    if (params?.pinned === true) query.set('pinned', 'true')
    const qs = query.toString()
    return fetchJSON<SessionListResponse>(`${BASE_URL}/sessions${qs ? `?${qs}` : ''}`)
  },

  /**
   * Сессии страницы — **только массив** текущей страницы.
   *
   * Совместимость с потребителями, которым нужен простой список (панели,
   * селекторы): берём `sessions` из ответа-объекта. Полная страница с
   * метаданными пагинации — {@link sessionsApi.getSessionsPage}.
   */
  async getSessions(projectId?: string | null): Promise<SessionData[]> {
    const page = await sessionsApi.getSessionsPage(
      projectId !== undefined && projectId !== null ? { project_id: projectId } : undefined,
    )
    return page.sessions ?? []
  },

  async getSession(sessionId: string): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}`)
  },

  /** ADR-070 §2.5: манифест промпта + состояние активного агента + последний promptMeta. */
  async getSessionPrompt(sessionId: string): Promise<PromptInfoResponse> {
    return fetchJSON<PromptInfoResponse>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/prompt`)
  },

  /** ADR-070 §2.6: статистика сессии по агентам и авторам сообщений. */
  async getSessionStats(sessionId: string): Promise<SessionStats> {
    return fetchJSON<SessionStats>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/stats`)
  },

  async createSession(data: {
    name?: string
    icon?: string | null
    color?: string | null
    project_id?: string | null
    settings?: Record<string, unknown>
    origin?: EntityOrigin
  }): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },

  // move/rename объединены в PATCH (API v2)
  async updateSession(sessionId: string, data: {
    name?: string
    /**
     * Запрос на перегенерацию авто-названия сессии: пустая строка — сервер
     * синхронно генерирует новый заголовок по диалогу и возвращает DTO сессии
     * (непустое значение трактуется как обычное переименование).
     */
    title?: string
    icon?: string | null
    color?: string | null
    project_id?: string | null
    /**
     * PROP-141 (Часть D): согласие человека на последствия переноса сессии
     * между проектами (`PATCH /sessions/:id { project_id, move_consent }`).
     * Только человек — service-key с согласием сервер отклоняет (403).
     */
    move_consent?: { stop_running: boolean; cancel_automations: boolean }
    settings?: Record<string, unknown>
  }): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  },

  // Plan/Act режим сессии (ADR-025)
  async patchSessionMode(sessionId: string, mode: SessionMode): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ mode }),
    })
  },

  async deleteSession(sessionId: string): Promise<void> {
    return fetchJSON<void>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    })
  },

  /**
   * POST /sessions/:id/view — серверная метка «исход последнего хода просмотрен».
   *
   * Идемпотентно (повторный вызов с тем же ключом — 200 без записи). Старый
   * сервер без эндпоинта отвечает 404 — возвращается `null`: локальная метка
   * (`notificationStore.markSessionAcked`) остаётся быстрым предпутём и
   * фолбэком. Сетевые ошибки/403 — тоже тихий `null`: отметка не ломает чат.
   */
  async markSessionViewed(sessionId: string): Promise<{ viewed_turn_key: string | null } | null> {
    try {
      return await fetchJSON<{ viewed_turn_key: string | null }>(
        `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/view`,
        { method: 'POST' },
      )
    } catch {
      return null
    }
  },

  /**
   * POST /sessions/:id/dismiss-error — серверная метка «плашка финальной
   * ошибки снята человеком» (`status.dismissedErrorTurnKey`).
   *
   * Нужна в единственном сценарии: «Повторить» ответил
   * `200 {status:'nothing_to_resume'}` — повторять нечего, а `status.last_turn`
   * сервер не изменил, поэтому событием плашку (проекцию этого исхода) не
   * снять. Отметка сквозная: на другом устройстве/после перезагрузки плашка уже
   * не появится, пока исход хода тот же.
   *
   * Ответы: 200 `{dismissed_turn_key}` — ключ записан (или уже стоял —
   * идемпотентно) либо `null` (исхода нет, снимать нечего); 404 — сессии нет,
   * а также старый сервер без эндпоинта (в гибриде метка нового сервера
   * пишется у владельца данных — запрос форвардится, а старое удалённое ядро
   * тоже ответит 404); 403 — нет доступа на **чтение** сессии (метка —
   * view-state, как `/view`; архивная сессия разрешена).
   * Ошибку вызывающий глушит: снятие плашки не должно ломать чат.
   */
  async dismissSessionError(sessionId: string): Promise<{ dismissed_turn_key: string | null }> {
    return fetchJSON<{ dismissed_turn_key: string | null }>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/dismiss-error`,
      { method: 'POST' },
    )
  },

  async forkSession(sessionId: string, options?: { message_id?: string; message_index?: number; title?: string }): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST',
      body: JSON.stringify(options || {}),
    })
  },

  /** PROP-154 (Ф1): архив (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  async archiveSession(sessionId: string, options?: { force?: boolean }): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/archive`, {
      method: 'POST',
      body: JSON.stringify(options || {}),
    })
  },

  /** PROP-154 (Ф1): выход из архива (без preflight). */
  async unarchiveSession(sessionId: string): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/unarchive`, {
      method: 'POST',
    })
  },

  /** PROP-154 (Ф3): отметка «сессия завершена» (зелёная галочка в дереве у всех). */
  async completeSession(sessionId: string, completed: boolean): Promise<SessionData> {
    return fetchJSON<SessionData>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/complete`, {
      method: 'POST',
      body: JSON.stringify({ completed }),
    })
  },

  /**
   * PROP-154 (Ф2): закреп сессии у текущего пользователя (порядок = порядок
   * отображения).
   *
   * Ответ — тот же документ per-user настроек, что у `GET/PUT /user-settings`
   * (`{ settings: { pinned_sessions, favorite_projects, tree_sort_mode } }`,
   * snake_case): стор применяет его целиком, без догадок о том, что изменилось.
   */
  async pinSession(sessionId: string, pinned: boolean): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/pin`,
      { method: 'POST', body: JSON.stringify({ pinned }) },
    )
  },

  async getSessionReferences(sessionId: string): Promise<{ references: Array<{ sessionId: string; label: string; messageRange: [number, number]; autoSummary?: string; createdAt: string }> }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/references`)
  },

  /**
   * «Файлы сессии» (`GET /sessions/:id/files`, DTO `SessionFilesResponse`):
   * агрегат по истории — упоминания путей в репликах и операции инструментов
   * (`read_file`/`write_file`/`edit_file`/`delete_file`/`patch`). Собирает сервер
   * (история durable), клиент только показывает и сливает live-хвост мутаций.
   */
  async getSessionFiles(sessionId: string): Promise<SessionFilesResponse> {
    return fetchJSON<SessionFilesResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/files`,
    )
  },

  async addSessionReference(sessionId: string, sourceSessionId: string, options?: { 
    label?: string; 
    messageRange?: [number, number]; 
    autoSummarize?: boolean;
    position?: 'after' | 'before';
  }): Promise<{ reference: Record<string, unknown> }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/references`, {
      method: 'POST',
      body: JSON.stringify({ source_session_id: sourceSessionId, ...options }),
    })
  },

  async removeSessionReference(sessionId: string, refSessionId: string): Promise<void> {
    return fetchJSON<void>(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/references/${encodeURIComponent(refSessionId)}`, {
      method: 'DELETE',
    })
  },

  async mergeMessages(sessionId: string, sourceSessionId: string, options: { sourceRange: [number, number]; position?: 'after' | 'before'; anchorMessageId?: string; summarize?: boolean }): Promise<{ messages: unknown[] }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/messages/merge`, {
      method: 'POST',
      body: JSON.stringify({ source_session_id: sourceSessionId, source_range: options.sourceRange, ...options }),
    })
  },

  async clearSession(sessionId: string): Promise<SessionData> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/clear`, {
      method: 'POST',
    })
  },

  /**
   * ADR-118 §3: приём сообщения — **всегда** `202 {messageId, mode, position}`
   * (без SSE-ожидания и без таймаута подтверждения). `messageId` — идентификатор
   * принятого сообщения: по нему UI показывает реплику оптимистично.
   */
  async enqueueMessage(sessionId: string, message: string, options?: {
    agentRole?: string
    streamId?: string
    provider?: string
    model?: string
    /**
     * ADR-104: режим отправки (`queue` по умолчанию, `steer` — вмешательство
     * в активный ход, `interrupt` — прерывание текущей генерации с
     * продолжением хода). `queue`/не задано — поле не уходит (обратная
     * совместимость).
     */
    mode?: SteerMode
    /**
     * ADR-115: id загруженных вложений (`partId`). Непустой список уходит в
     * тело как `attachments`; пустой — поле не появляется.
     */
    attachments?: string[]
    /**
     * Контекст терминала (`terminal_id`/`content`/`cwd`/`shell`/…). Сервер
     * сохраняет его отдельным сообщением **до** вопроса, поэтому текст
     * сообщения остаётся чистым. Не задан — поля `context` в теле нет.
     */
    context?: TerminalPromptContext
    /**
     * Отправка **поверх** контекстного окна (подтверждена человеком): сервер
     * принимает ход и сам отключает авторетраи для него. Не задан — поля в
     * теле нет (поведение прежнее).
     */
    allowOverContext?: boolean
  }): Promise<PromptAcceptedResponse> {
    const body: Record<string, unknown> = {
      content: message,
      stream: true,
      agent: options?.agentRole,
      provider: options?.provider,
      model: options?.model,
      messageId: options?.streamId || `stream-${Date.now()}`,
      ...(options?.mode && options.mode !== 'queue' ? { mode: options.mode } : {}),
      ...(options?.attachments && options.attachments.length > 0
        ? { attachments: options.attachments }
        : {}),
      ...(options?.context ? { context: options.context } : {}),
      ...(options?.allowOverContext ? { allowOverContext: true } : {}),
    }

    // `fetchJSON` пробрасывает `status`/`code`/`details` (ADR-075/ADR-114):
    // ошибки провайдера/модели (`PROVIDER_DISABLED`/`MODEL_DISABLED`) доходят до
    // UI с машиночитаемым кодом и `details`, а не теряются в общем тексте.
    const payload = await fetchJSON<Partial<PromptAcceptedResponse> | null>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    )

    // ADR-118 §3: контракт приёма — `202 {messageId, mode, position}`.
    // Старый сервер (ответ без этих полей) — принимаем как `queue` с известным id.
    // Аддитивное поле `message` (снимок принятого сообщения) пробрасываем как
    // есть: по нему лента рисует реплику сразу в окончательном виде.
    return {
      messageId: payload?.messageId || body.messageId as string,
      mode: payload?.mode || (options?.mode && options.mode !== 'queue' ? options.mode : 'queue'),
      position: typeof payload?.position === 'number' ? payload.position : null,
      ...(payload?.message ? { message: payload.message } : {}),
    }
  },

  /**
   * Компактизация истории сессии (`POST /sessions/:id/context/compact`).
   *
   * Вызывается из диалога подтверждения отправки при почти переполненном
   * контексте: сжимаем историю и **не** отправляем сообщение — текст остаётся
   * в композере. `after_tokens` — новая занятость окна (для индикатора);
   * `compressed: false` — сжимать было нечего (причина в `reason`).
   */
  async compactContext(sessionId: string): Promise<CompactContextResponse> {
    return fetchJSON<CompactContextResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/context/compact`,
      { method: 'POST', body: JSON.stringify({}) },
    )
  },

  // API v2: abort
  async stopGeneration(sessionId: string): Promise<void> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: 'POST',
    })
  },

  /**
   * Ответ на запрос подтверждения прав (`permission.asked`) **по HTTP** —
   * путь для SSE/не-WS транспорта (WS-кадр `permission_reply` там недоступен).
   * Семантика та же, что у WS: `allow|deny` проходит через реестр подтверждений,
   * `hold` — «остановить таймер» (запрос ждёт ответа без авто-отклонения).
   *
   * 403 `APPROVAL_DENIED` приходит с `details.reason`
   * (`already_consumed`/`no_grant`/…): `already_consumed` — запрос уже отвечен
   * (для UI это успех, полосу надо убрать).
   */
  async permissionReply(
    sessionId: string,
    approvalId: string,
    body: { action: 'allow' | 'deny' | 'hold'; once?: boolean },
  ): Promise<{ status: 'ok'; action: 'allow' | 'deny' | 'hold' }> {
    return fetchJSON(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    )
  },

  /**
   * Ожидающие ответа подтверждения прав сессии
   * (`GET /sessions/:id/permissions`) — восстановление карточки после
   * перезагрузки страницы (ADR-029).
   *
   * Запрос подтверждения живёт только как live-событие `permission.asked`:
   * после перезагрузки страницы (или протухшей аутентификации) клиент о нём
   * ничего не знает — карточка пропадает, а инструмент висит до ask-таймаута.
   * Этот снимок — источник истины для восстановления.
   *
   * Формат ответа — snake_case, как payload события `permission.asked`:
   * `approval_id`/`tool`/`arguments`/`reason`/`ask_timeout_ms`, плюс
   * `asked_at` (ISO-8601 — от него клиент считает остаток таймера) и `held`
   * (пользователь остановил таймер — запрос живёт до ответа).
   *
   * Аддитивно: `restored: true` — ожидание **восстановлено после рестарта
   * инстанса** (снимок в документе сессии, ADR-029). Живого waiter'а нет:
   * ответ применяется как разрешение в сессии и уходит по HTTP, а не WS.
   */
  async listPendingPermissions(sessionId: string): Promise<PermissionRequest[]> {
    const res = await fetchJSON<{ permissions?: PendingPermissionDto[] }>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/permissions`,
    )
    const out: PermissionRequest[] = []
    for (const dto of res.permissions ?? []) {
      const request = toPermissionRequest(dto)
      if (request) out.push(request)
    }
    return out
  },

  /**
   * ADR-111 §detach: перевести идущие блокирующие прогоны сессии в фон.
   * Тело необязательно — без `type` переводятся все (саб-агенты и шелл);
   * пустой `detached` в ответе — «нечего переводить» (не ошибка).
   */
  async backgroundSession(
    sessionId: string,
    opts?: { type?: BackgroundDetachKind },
  ): Promise<BackgroundSessionResponse> {
    return fetchJSON<BackgroundSessionResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/background`,
      {
        method: 'POST',
        ...(opts?.type ? { body: JSON.stringify({ type: opts.type }) } : {}),
      },
    )
  },

  // API v2: возобновить прерванную/ошибочную дочернюю сессию саб-агента (202, выполнение фоновое)
  //
  // ADR-149: тело необязательно — `{prompt?, model?, provider?}` (указания
  // продолжения: текст реплики ребёнку и новая пара прогона). Без тела запрос
  // уходит как раньше — «никаких указаний» (старый сервер тело не понимает,
  // поэтому пустое тело не шлём — совместимость).
  async resumeSubagent(
    childSessionId: string,
    body?: SubagentResumeBody,
  ): Promise<{
    status: string
    child_session_id: string
    parent_session_id: string
    stream_id: string
  }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(childSessionId)}/resume-subagent`, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  },

  // ADR-149: ручной повтор восстановления после терминализации хода
  // (`POST /sessions/:id/recovery/retry`).
  //
  // Ответ: 202 `{status:'started'|'resumed'|'retried'|'queued'}` — восстановление
  // запущено (`retried` — продолжение терминально упавшего хода: кнопка
  // «Повторить» в плашке финальной ошибки); 200
  // `{status:'nothing_to_resume'}` — восстанавливать нечего; 409 `LOCKED` —
  // сессия занята (идёт ход).
  async recoveryRetry(sessionId: string): Promise<RecoveryRetryResponse> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/recovery/retry`, {
      method: 'POST',
    })
  },

  // Оптимизация контекста
  async getOptimization(sessionId: string): Promise<{
    context_optimization: string
    sliding_window_mode: string
    sliding_window_message_limit: number
    sliding_window_token_threshold: number
    summarization_enabled: boolean
    summarization_trigger_mode: string
    summarize_after_n: number
    summarize_token_threshold: number
    summarization_head_messages: number
    summarization_tail_messages: number
    summarization_keep_tokens: number
    compaction_keep_tokens: number
    compaction_token_threshold: number
  }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/optimization`)
  },

  async updateOptimization(
    sessionId: string,
    data: {
      context_optimization?: string
      sliding_window_mode?: string
      sliding_window_message_limit?: number
      sliding_window_token_threshold?: number
      summarization_enabled?: boolean
      summarization_trigger_mode?: string
      summarize_after_n?: number
      summarize_token_threshold?: number
      summarization_head_messages?: number
      summarization_tail_messages?: number
      summarization_keep_tokens?: number
      compaction_keep_tokens?: number
      compaction_token_threshold?: number
    },
  ): Promise<SessionData> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/optimization`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  },

  /**
   * Ручной запуск сжатия контекста (`POST /sessions/:id/summarize`, ADR-119) —
   * аналог команд `/summary` и `/compact`.
   *
   * `mode` — профиль сжатия: `'summarization'` (итоги беседы) или
   * `'compaction'` (рабочее состояние по коду/проекту). Без `mode` тело не
   * отправляется — сервер берёт `summarization` по умолчанию (совместимость со
   * старым сервером).
   */
  async summarizeSession(
    sessionId: string,
    mode?: 'summarization' | 'compaction',
  ): Promise<{
    status: string
    stream_id: string
  }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/summarize`, {
      method: 'POST',
      ...(mode ? { body: JSON.stringify({ mode }) } : {}),
    })
  },

  async cancelSummarization(sessionId: string): Promise<{ success: boolean }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/optimization/cancel-summarization`, {
      method: 'POST',
    })
  },

  // Sticky notes
  async addStickyNote(sessionId: string, content: string): Promise<{
    note: StickyNoteData
    notes: StickyNoteData[]
  }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/notes`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    })
  },

  async getStickyNotes(sessionId: string): Promise<{ notes: StickyNoteData[] }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/notes`)
  },

  async updateStickyNote(sessionId: string, noteId: string, data: {
    content?: string
    disabled?: boolean
  }): Promise<{ notes: StickyNoteData[] }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  },

  async deleteStickyNote(sessionId: string, noteId: string): Promise<{ notes: StickyNoteData[] }> {
    return fetchJSON(`${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
    })
  },

  // --- ToDo сессии (PROP-054) ---

  /** GET /sessions/:id/todos — актуальный список пунктов ToDo. */
  async getSessionTodos(sessionId: string): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos`,
    )
  },

  /** POST /sessions/:id/todos — создать пункт ToDo. */
  async createSessionTodo(
    sessionId: string,
    body: SessionTodoCreateBody,
  ): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },

  /** PATCH /sessions/:id/todos/:todoId — изменить пункт (текст/статус/приоритет/связь). */
  async updateSessionTodo(
    sessionId: string,
    todoId: string,
    body: SessionTodoPatchBody,
  ): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos/${encodeURIComponent(todoId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  },

  /** DELETE /sessions/:id/todos/:todoId — удалить пункт. */
  async deleteSessionTodo(
    sessionId: string,
    todoId: string,
  ): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos/${encodeURIComponent(todoId)}`,
      { method: 'DELETE' },
    )
  },

  /**
   * PUT /sessions/:id/todos/order — новый порядок пунктов.
   *
   * Принимаются только существующие id: неизвестные игнорируются, новые пункты
   * дописываются в конец (воскрешения удалённых нет).
   */
  async reorderSessionTodos(
    sessionId: string,
    ids: string[],
  ): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos/order`,
      { method: 'PUT', body: JSON.stringify({ ids }) },
    )
  },

  /** POST /sessions/:id/todos/clear — очистить пункты по статусам. */
  async clearSessionTodos(
    sessionId: string,
    body: SessionTodoClearBody = {},
  ): Promise<SessionTodosResponse> {
    return fetchJSON<SessionTodosResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/todos/clear`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },
}
