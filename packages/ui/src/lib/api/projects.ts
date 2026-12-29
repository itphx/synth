// projects: домен API v2 (ADR-095) — объект `projectsApi` и его DTO.

import type { ProjectMcpSettings } from '@itphx/synth-shared'
// Типы плана — из subpath `/types` (value-импорты из корня `@itphx/synth-shared`
// запрещены: корень тянет `node:fs` в бандл UI).
import type {
  PlanDependency,
  PlanItem,
  ProjectPlan,
  ReasoningLevel,
  SessionMode,
} from '@itphx/synth-shared/types'
import type { EntityOrigin } from './common'
import type { GitRepoConfigData } from './git'
import type { UserSettingsResponse } from './user-settings'
import { BASE_URL, fetchJSON } from './base'

/**
 * PROP-133: роль доступа к проекту (значения — как на проводе).
 *
 * `owner` в `members` — роль владельца проекта; в `everyone_role` она
 * запрещена (сервер отвечает `400 VALIDATION_ERROR`).
 */
export type ProjectAccessRole = 'owner' | 'editor' | 'viewer'

/**
 * PROP-133 §3.2: производное состояние видимости проекта.
 *
 * `author` — только автор, `selected` — выбранные пользователи/группы,
 * `all` — всем пользователям инстанса. Значение **вычисляется сервером**:
 * в теле `POST`/`PUT` его нет (запись → `400 VALIDATION_ERROR`).
 */
export type ProjectVisibility = 'author' | 'selected' | 'all'

/**
 * PROP-133 §3.1: тело состояния доступа проекта.
 *
 * `members`/`group_members` — **полная замена** набора (не merge);
 * `everyone_role: null` — снять публикацию («всем пользователям» выключена).
 */
export interface ProjectAccessBody {
  /** Список участников (пользователь → роль); полная замена. */
  members?: Record<string, ProjectAccessRole>
  /** Гранты группам (группа → роль); полная замена. Ф2 — источника групп пока нет. */
  group_members?: Record<string, ProjectAccessRole>
  /** Роль для всех пользователей инстанса; `null` — проект не опубликован. */
  everyone_role?: 'viewer' | 'editor' | null
}

/** ADR-075: тело создания проекта; `confirmOutsideRoot` — согласие на путь вне `workspacesRoot`. */
export interface CreateProjectBody extends ProjectAccessBody {
  name: string
  description?: string
  icon?: string | null
  color?: string | null
  workspace?: string | null
  repos?: GitRepoConfigData[] | null
  origin?: EntityOrigin
  confirmOutsideRoot?: boolean
}

/** ADR-075: тело обновления проекта; `confirmOutsideRoot` — согласие на путь вне `workspacesRoot`. */
export interface UpdateProjectBody extends ProjectAccessBody {
  name?: string
  description?: string
  current_task?: string
  invariants?: string
  icon?: string | null
  color?: string | null
  workspace?: string | null
  repos?: GitRepoConfigData[] | null
  confirmOutsideRoot?: boolean
  /** ADR-160: политика памяти проекта (`provider`: имя провайдера либо `null` — сброс). */
  memory?: { provider?: string | null } | null
  /** PROP-135 Ф6a: профиль исполнения проекта (owner/LEAD/ADMIN). */
  executor?: ProjectExecutorUpdate
  /** п.13: дефолтный агент/модель и allowlist агентов/моделей проекта. */
  llm?: ProjectLlmUpdate
}

/**
 * PROP-135 Ф6a: эффективные настройки исполнения проекта.
 *
 * `profile` — профиль по умолчанию для сессий проекта (нет — профиль инстанса);
 * `allowedProfiles` — потолок разрешённых профилей (пусто — без ограничения).
 */
export interface ProjectExecutorState {
  profile?: string
  allowedProfiles?: string[]
  /**
   * PROP-135 (браузерный контур): профиль браузерного пула проекта
   * (отдельный каталог `execution.remote.browserProfiles`).
   */
  browserProfile?: string
  /** PROP-135 (браузерный контур): потолок браузерных профилей проекта. */
  allowedBrowserProfiles?: string[]
}

/**
 * Тело изменения `executor` (`PUT /projects/:id`).
 *
 * Сброс — `profile: null` / `allowedProfiles: []` (пустой список = «без
 * ограничения»). Поле `executor` целиком `null` сервер не принимает (схема
 * ждёт объект): сброс обеих частей делается значениями внутри объекта.
 */
export interface ProjectExecutorUpdate {
  profile?: string | null
  allowedProfiles?: string[] | null
  /** PROP-135 (браузерный контур): профиль браузерного пула проекта. */
  browserProfile?: string | null
  /** PROP-135 (браузерный контур): потолок браузерных профилей проекта. */
  allowedBrowserProfiles?: string[] | null
}

/**
 * п.13: пара «провайдер/модель» каталога — ссылка без id записи.
 *
 * Совпадает по форме с `LlmPairRef` из `@itphx/synth-shared` (проектная секция
 * `llm` ходит по проводу в camelCase, как `executor`).
 */
export interface ProjectLlmPair {
  provider: string
  model: string
}

/**
 * п.13: эффективные настройки LLM проекта (`ProjectData.llm`).
 *
 * Приоритет при создании сессии: **явный запрос** > **дефолт проекта** >
 * **дефолт инстанса**. Непустой список — allowlist проекта (`403
 * AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` при нарушении), пустой/отсутствующий —
 * «ограничения нет».
 */
export interface ProjectLlmState {
  /** Агент по умолчанию для новых сессий проекта (id реестра агентов). */
  defaultAgent?: string
  /** Модель по умолчанию: пара обязательна целиком. */
  defaultModel?: ProjectLlmPair
  /** Уровень размышлений по умолчанию для новых сессий проекта. */
  defaultReasoningLevel?: ReasoningLevel
  /** Режим сессии по умолчанию (`plan`/`act`/`yolo`) для новых сессий проекта. */
  defaultMode?: SessionMode
  /** Непустой список — только эти агенты разрешены в проекте. */
  allowedAgents?: string[]
  /** Непустой список — только эти пары разрешены в проекте. */
  allowedModels?: ProjectLlmPair[]
}

/**
 * Тело изменения `llm` (`PATCH/PUT /projects/:id`).
 *
 * Семантика сброса — как у `executor`: `null` у `defaultAgent`/`defaultModel`
 * (и новых умолчаний `defaultReasoningLevel`/`defaultMode`) снимает дефолт,
 * `[]`/`null` у списков — «ограничения нет», отсутствующее поле значение **не
 * меняет** (сервер мержит поверх текущей секции). Дефолт обязан входить в
 * собственный allowlist — иначе `400 VALIDATION_ERROR`.
 */
export interface ProjectLlmUpdate {
  defaultAgent?: string | null
  defaultModel?: ProjectLlmPair | null
  /** `null` — снять умолчание (уровень — как у модели). */
  defaultReasoningLevel?: ReasoningLevel | null
  /** `null` — снять умолчание (режим — по умолчанию движка, `act`). */
  defaultMode?: SessionMode | null
  allowedAgents?: string[] | null
  allowedModels?: ProjectLlmPair[] | null
}

/** Элемент списка инвариантов проекта (camelCase внутри `items`/`invariants_list`). */
export interface ProjectInvariant {
  id: string
  text: string
  createdBy?: string
  createdAt?: string
  updatedBy?: string
  updatedAt?: string
}

export interface ProjectData {
  id: string
  /** Происхождение сущности (гибридный режим): local — локальный мир, remote — удалённый backend. */
  origin?: EntityOrigin
  name: string
  owner_id: string
  members: Record<string, string>
  /**
   * PROP-133 §3.2: гранты группам (`null` — групп нет).
   *
   * Ф2 — источника групп в продукте нет; поле приезжает с сервера, но UI
   * его не предлагает (нет справочника групп).
   */
  group_members?: Record<string, ProjectAccessRole> | null
  /**
   * PROP-133 §3.2: роль для всех пользователей инстанса (`null` — проект
   * не опубликован).
   */
  everyone_role?: 'owner' | 'editor' | 'viewer' | null
  /**
   * PROP-133 §3.2: **производное** состояние видимости (только чтение).
   *
   * Сервер считает его из состояния списка доступа; в теле запроса его нет
   * (запись → `400 VALIDATION_ERROR`).
   */
  visibility?: ProjectVisibility
  description: string
  current_task: string
  invariants: string
  /**
   * Авторство и время записи инвариантов (camelCase внутри, как `mcp`/`llm`).
   * `null`/отсутствие — метаданных нет (legacy-проект или инварианты не писали).
   */
  invariants_meta?: {
    createdBy?: string
    createdAt?: string
    updatedBy?: string
    updatedAt?: string
  } | null
  /**
   * Список инвариантов проекта — источник истины `invariants` (аддитивное поле;
   * у legacy-проекта — один элемент с id `legacy`). `invariants` — производный
   * текст.
   */
  invariants_list?: ProjectInvariant[] | null
  icon: string | null
  color: string | null
  workspace: string | null
  repos: GitRepoConfigData[] | null
  status_messages: Array<{
    id: string
    text: string
    type: string
    timestamp: string
  }>
  /**
   * План проекта (ADR-039).
   *
   * В **сводке** списка (`GET /projects`) его нет — план тяжёлый, он в детали
   * `GET /projects/:id`. Поэтому поле опционально.
   */
  plan?: ProjectPlan | null
  /** ADR-071 §2.4: проектный скоуп MCP (owner/lead). */
  mcp?: ProjectMcpSettings | null
  /** PROP-135 Ф6a: профиль исполнения проекта (`null` — наследует инстанс). */
  executor?: ProjectExecutorState | null
  /**
   * п.13: дефолтный агент/модель проекта и allowlist агентов/моделей
   * (`null`/отсутствие — секции нет: дефолт инстанса, ограничений нет).
   */
  llm?: ProjectLlmState | null
  created_at: string
  updated_at: string
  /** PROP-154 (Ф1): момент архивации (ISO), `null`/отсутствие — проект активен. */
  archived_at?: string | null
  /**
   * Число **основных** (не саб-агентских) активных сессий проекта.
   *
   * Считает сервер в сводке списка (`GET /projects`, поле `main_session_count`
   * — snake_case, как остальные wire-поля) — число не зависит от пагинации
   * списка сессий (`GET /sessions` постраничен, и раньше бейдж проекта показывал
   * «сколько сессий попало в первую страницу»). Опционально: старый сервер
   * поля не отдаёт — UI берёт фолбэк из загруженного списка; у удалённых
   * гибридных записей — как пришло с удалённой стороны.
   */
  main_session_count?: number
  /**
   * Число архивных основных сессий проекта; счёт серверный, как `main_session_count`
   * (один проход по метаданным в сводке `GET /projects`, ADR-154). Отдельное поле
   * нужно группе проекта: архивные сессии показываются в ней отдельными строками
   * с бейджем «архив», и бейдж группы должен совпадать с числом строк. Опционально:
   * старый сервер поля не отдаёт — UI берёт фолбэк из загруженного списка.
   */
  archived_session_count?: number
}

/** Параметры страницы списка проектов (`GET /api/v2/projects`). */
export interface ProjectListParams {
  /** Размер страницы (сервер: по умолчанию 100, максимум 500). */
  limit?: number
  /** Смещение страницы (номер первого элемента). */
  offset?: number
  /**
   * PROP-154 (Ф1): включить архивные проекты (`?include_archived=true`).
   *
   * По умолчанию сервер архивные **скрывает**; дерево запрашивает их явно и
   * само раскладывает по секциям («активные» / «Архив») — иначе архивный
   * проект пропадал бы из секции «Архив» вовсе.
   */
  include_archived?: boolean
  /**
   * PROP-154 (Ф2): только **избранные** проекты пользователя
   * (`GET /projects?favorite=true`) — в порядке списка «Избранного».
   */
  favorite?: boolean
}

/**
 * Страница списка проектов (`GET /api/v2/projects`).
 *
 * Элементы — **сводки** проекта: без тяжёлых полей `log`/`plan` (деталь —
 * `GET /api/v2/projects/:id`). `next_offset` — курсор следующей страницы,
 * `null` — страница последняя.
 */
export interface ProjectListPage {
  projects: ProjectData[]
  /** Всего проектов (больше, чем в загруженной странице). */
  total: number
  offset: number
  limit: number
  next_offset: number | null
  /**
   * Аддитивный признак offline-деградации гибрида (ADR-123): удалённая сторона
   * недоступна, в странице только локальный мир. Отсутствует в обычных ответах.
   */
  remote_offline?: boolean
}

/**
 * Максимальный размер страницы на сервере (`MAX_PROJECTS_LIMIT` в core).
 */
const PROJECTS_MAX_LIMIT = 500

/** Страховка обхода страниц в обёртке `getProjects` (защита от бесконечного цикла). */
const PROJECTS_MAX_PAGES = 50

export interface ProjectStats {
  total_sessions: number
  total_input_tokens: number
  total_output_tokens: number
  total_tokens: number
  /**
   * Счётчик сообщений проекта **удалён**: список сессий всегда лёгкий
   * (без истории), а история списком не отдаётся — считать сообщения было бы
   * нечем (ложный 0). Число сообщений одной сессии — в её статистике
   * (`GET /sessions/:id/stats`).
   */
  total_cache_read_tokens: number
  total_cache_write_tokens: number
  total_reasoning_tokens: number
}

/** Ответ POST /projects/:id/publish — перенос локального проекта на сервер. */
export interface PublishProjectResult {
  ok: boolean
  /** id удалённого проекта в remote-форме ('remote:<uuid>'). */
  project_id: string
  created: boolean
  sessions_imported: number
  files_uploaded: number
}

// --- Прогресс публикации проекта (GET /projects/:id/publish/progress) ---
//
// Публикация может идти минутами, поэтому сервер отдаёт снимок прогресса:
// процент = сессии 50% (по количеству) + файлы 50% (по байтам).

/** Фаза публикации: `project` → `sessions` → `files` → `done`, ошибка — `error`. */
export type PublishProgressPhase = 'idle' | 'project' | 'sessions' | 'files' | 'done' | 'error'

/** Снимок прогресса публикации проекта. */
export interface PublishProgress {
  active: boolean
  phase: PublishProgressPhase
  /** Общий процент 0…100. */
  percent: number
  sessions: { done: number; total: number }
  files: { done: number; total: number; bytesDone: number; bytesTotal: number }
  startedAt: string | null
  updatedAt: string | null
  error: string | null
}

const PUBLISH_PROGRESS_PHASES: readonly PublishProgressPhase[] = [
  'idle',
  'project',
  'sessions',
  'files',
  'done',
  'error',
]

/** Пустой (нейтральный) снимок прогресса — для сброса и битого ответа. */
export function emptyPublishProgress(): PublishProgress {
  return {
    active: false,
    phase: 'idle',
    percent: 0,
    sessions: { done: 0, total: 0 },
    files: { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 },
    startedAt: null,
    updatedAt: null,
    error: null,
  }
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Defensive-нормализация ответа `/publish/progress`: битое/отсутствующее поле
 * не должно ломать диалог (старое ядро, неполный payload) — получаем нейтральный
 * снимок, а не исключение.
 */
export function normalizePublishProgress(raw: unknown): PublishProgress {
  const empty = emptyPublishProgress()
  if (!raw || typeof raw !== 'object') return empty
  const r = raw as Record<string, unknown>
  const sessions = (r.sessions && typeof r.sessions === 'object' ? r.sessions : {}) as Record<string, unknown>
  const files = (r.files && typeof r.files === 'object' ? r.files : {}) as Record<string, unknown>
  const phase =
    typeof r.phase === 'string' && (PUBLISH_PROGRESS_PHASES as readonly string[]).includes(r.phase)
      ? (r.phase as PublishProgressPhase)
      : 'idle'
  const rawPercent = typeof r.percent === 'number' && Number.isFinite(r.percent) ? r.percent : 0
  return {
    active: r.active === true,
    phase,
    percent: Math.min(100, Math.max(0, Math.round(rawPercent))),
    sessions: { done: nonNegativeInt(sessions.done), total: nonNegativeInt(sessions.total) },
    files: {
      done: nonNegativeInt(files.done),
      total: nonNegativeInt(files.total),
      bytesDone: nonNegativeInt(files.bytesDone),
      bytesTotal: nonNegativeInt(files.bytesTotal),
    },
    startedAt: nullableString(r.startedAt),
    updatedAt: nullableString(r.updatedAt),
    error: nullableString(r.error),
  }
}

/** ADR-071 §2.4: ответ GET/PUT /projects/:id/mcp — проектный MCP-скоуп. */
export interface ProjectMcpResponse {
  enabled: string[]
  defaultOn: string[]
  knownServers: string[]
  /**
   * PROP-125: источник каждого известного сервера (`local`/`server`) — для
   * бейджа «серверный» в панели «Проект».
   *
   * Отсутствует — источник неизвестен (старый сервер) — бейдж не рисуется.
   */
  sources?: Record<string, 'local' | 'server'>
}

// --- План проекта (PROP-054, волна 1) ---
//
// Точечные endpoint'ы плана: UI не пишет план целиком через `PUT /projects/:id`
// (ADR-039 + «Дополнение 2026-11-07» к PROP-054). Мутации — по правам
// `canEditProjectContent`; версия плана работает как оптимистичная блокировка
// для `move`/`delete column`/`columns/order` (409 `PLAN_VERSION_CONFLICT`).

/** Ответ точечных операций с планом: актуальный план целиком. */
export interface ProjectPlanResponse {
  plan: ProjectPlan | null
}

/** Приоритет пункта плана (`high`/`medium`/`low`). */
export type PlanItemPriority = PlanItem['priority']

/** Тело создания пункта плана (`POST /projects/:id/plan/items`). */
export interface PlanItemCreateBody {
  title: string
  /** Описание — Markdown (лимит 16 КиБ, проверяет сервер). */
  description?: string
  /** Колонка (статус). Не задана — сервер кладёт в `backlog`/первую по `order`. */
  columnId?: string
  priority?: PlanItemPriority
  dependsOn?: PlanDependency[]
  tags?: string[]
}

/** Тело правки пункта плана (`PATCH /projects/:id/plan/items/:itemId`). */
export interface PlanItemPatchBody {
  title?: string
  description?: string
  priority?: PlanItemPriority
  tags?: string[]
  dependsOn?: PlanDependency[]
}

/** Тело перемещения пункта плана (`PATCH …/plan/items/:itemId/move`). */
export interface PlanItemMoveBody {
  /** Целевая колонка. */
  columnId: string
  /** Поставить перед этим пунктом (внутри целевой колонки). */
  beforeItemId?: string
  /** Поставить после этого пункта (внутри целевой колонки). */
  afterItemId?: string
  /** Версия плана — оптимистичная блокировка (409 при расхождении). */
  version?: number
}

/** Тело создания колонки плана (`POST /projects/:id/plan/columns`). */
export interface PlanColumnCreateBody {
  name: string
  /** Лимит WIP (индикатор; запрета перемещения нет — PROP-054). */
  wipLimit?: number | null
}

/** Тело правки колонки плана (`PATCH /projects/:id/plan/columns/:columnId`). */
export interface PlanColumnPatchBody {
  name?: string
  wipLimit?: number | null
}

/** Тело удаления колонки плана (`DELETE /projects/:id/plan/columns/:columnId`). */
export interface PlanColumnDeleteBody {
  /** Куда перенести пункты колонки (`null` — удалить вместе с ними). */
  moveItemsTo: string | null
  /** Версия плана — обязательна (оптимистичная блокировка). */
  version: number
}

/** Тело порядка колонок плана (`PUT /projects/:id/plan/columns/order`). */
export interface PlanColumnsOrderBody {
  /** id колонок в новом порядке. */
  order: string[]
  /** Версия плана — обязательна (оптимистичная блокировка). */
  version: number
}

// --- Журнал проекта (PROP-054, волна 1) ---
//
// `log` убран из `GET /projects/:id`: единственный источник — страница
// `GET /projects/:id/log` (событие `project.updated` с `kind:'log'`).

/**
 * Запись журнала проекта — **на проводе** (snake_case).
 *
 * Локальный DTO: shared-типа записи журнала на проводе пока нет (backend-сабагент
 * добавит `ProjectLogEntry` в shared вместе с `updated_at`/`updated_by`).
 * Поля `id`/`text` совпадают, даты и сессия приходят в snake_case.
 */
export interface ProjectLogEntryDto {
  id: string
  /** Текст записи — Markdown (лимит 16 КиБ). */
  text: string
  created_at: string
  session_id?: string | null
  /** Автор: `userId` пользователя или роль агента. */
  author?: string | null
  /** Кто и когда правил запись (аддитивные поля). */
  updated_at?: string | null
  updated_by?: string | null
}

/** Страница журнала проекта (`GET /projects/:id/log`). */
export interface ProjectLogPage {
  entries: ProjectLogEntryDto[]
  /** Всего записей (больше, чем в загруженной странице). */
  total: number
  offset: number
  limit: number
  /** Курсор следующей страницы; `null` — страница последняя. */
  next_offset: number | null
}

/** Параметры страницы журнала. */
export interface ProjectLogListParams {
  /** Размер страницы (сервер: по умолчанию 50, максимум 200). */
  limit?: number
  /** Смещение страницы (номер первого элемента). */
  offset?: number
}

/** Ответ `POST/PATCH /projects/:id/log` — созданная/изменённая запись. */
export interface ProjectLogEntryResponse {
  entry: ProjectLogEntryDto
}

// --- Инварианты проекта (PROP-054, волна 1) ---

/** Ответ `GET/PUT /projects/:id/invariants`. */
export interface ProjectInvariantsResponse {
  /** Текст инвариантов — Markdown (лимит 64 КиБ). */
  invariants: string
  /** Когда обновляли (для показа актуального времени). */
  updated_at: string
  /**
   * Авторство/время записи инвариантов (camelCase внутри; аддитивное поле —
   * старый сервер его не отдаёт).
   */
  invariants_meta?: {
    createdBy?: string
    createdAt?: string
    updatedBy?: string
    updatedAt?: string
  }
  /** Список элементов инвариантов (аддитивное поле; у legacy — один id `legacy`). */
  items?: ProjectInvariant[]
}


/**
 * Одна страница списка проектов (`GET /api/v2/projects`).
 *
 * Ответ — объект-страница `{projects, total, offset, limit, next_offset}`;
 * элементы — сводки (без `log`/`plan`).
 */
async function fetchProjectsPage(params?: ProjectListParams): Promise<ProjectListPage> {
  const query = new URLSearchParams()
  if (params?.limit !== undefined) query.set('limit', String(params.limit))
  if (params?.offset !== undefined) query.set('offset', String(params.offset))
  if (params?.include_archived === true) query.set('include_archived', 'true')
  if (params?.favorite === true) query.set('favorite', 'true')
  const qs = query.toString()
  return fetchJSON<ProjectListPage>(`${BASE_URL}/projects${qs ? `?${qs}` : ''}`)
}

export const projectsApi = {
  // Проекты
  /**
   * Страница списка проектов (`GET /api/v2/projects`).
   *
   * Список **всегда пагинирован**: первая страница + курсор `next_offset`.
   */
  async getProjectsPage(params?: ProjectListParams): Promise<ProjectListPage> {
    return fetchProjectsPage(params)
  },

  /**
   * Список проектов **целиком** — обёртка над страницей.
   *
   * Для потребителей, которым нужен массив, а не страница (админка, диалоги
   * выбора): страницы обходятся подряд, пока сервер не отдаст `next_offset:
   * null`. Списки, которые растут (дерево проектов), берут страницу через
   * {@link projectsApi.getProjectsPage} — с кнопкой «Показать ещё».
   *
   * `include_archived` пробрасывается в каждую страницу: обход страниц без
   * архива и с архивом даёт разные наборы (курсоры считаются по своему набору).
   */
  async getProjects(params?: { include_archived?: boolean }): Promise<ProjectData[]> {
    const projects: ProjectData[] = []
    let offset: number | undefined
    for (let page = 0; page < PROJECTS_MAX_PAGES; page++) {
      const result = await fetchProjectsPage({
        limit: PROJECTS_MAX_LIMIT,
        ...(offset !== undefined ? { offset } : {}),
        ...(params?.include_archived === true ? { include_archived: true } : {}),
      })
      projects.push(...(result.projects ?? []))
      const next = result.next_offset
      if (typeof next !== 'number') break
      offset = next
    }
    return projects
  },

  async getProject(id: string): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(id)}`)
  },

  /**
   * POST /projects — тело уходит **целиком** (`JSON.stringify(data)`), без
   * фильтрации полей: так добавление состояния доступа (PROP-133 §3.1:
   * `members`/`group_members`/`everyone_role`) не требует правки клиента.
   */
  async createProject(data: CreateProjectBody): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },

  /**
   * PUT /projects/:id — тело уходит **целиком** (см. `createProject`).
   *
   * `members`/`group_members` — полная замена набора; `everyone_role: null` —
   * снять публикацию. Поле `visibility` в теле запрещено (сервер считает его
   * сам) — в типе его нет намеренно.
   */
  async updateProject(id: string, data: UpdateProjectBody): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  },

  async deleteProject(id: string): Promise<void> {
    return fetchJSON<void>(`${BASE_URL}/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  },

  /**
   * ADR-140 Ф3: передача владения проектом другому пользователю.
   *
   * `POST /projects/:id/transfer`, тело — `{ user_id }`. Право на сервере:
   * автор проекта или `ADMIN` (`LEAD` права не получает). Ответ — DTO проекта
   * с новым владельцем (прежний владелец остаётся участником с ролью `editor`).
   */
  async transferProject(id: string, userId: string): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(id)}/transfer`, {
      method: 'POST',
      body: JSON.stringify({ user_id: userId }),
    })
  },

  /** ADR-071 §2.4: проектный MCP-скоуп (owner/lead/admin). */
  async getProjectMcp(projectId: string): Promise<ProjectMcpResponse> {
    return fetchJSON<ProjectMcpResponse>(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/mcp`)
  },

  /** ADR-071 §2.4: задать проектный MCP-скоуп (owner/lead/admin). */
  async updateProjectMcp(
    projectId: string,
    body: { enabled?: string[]; defaultOn?: string[] },
  ): Promise<ProjectMcpResponse> {
    return fetchJSON<ProjectMcpResponse>(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/mcp`, {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  },

  // Перенос проектов между мирами (гибрид): publish — локальный проект на сервер,
  // fork-local — удалённый проект в локальный мир. Сессии и файлы переносятся всегда.
  async publishProject(id: string, opts?: { remote_project_id?: string }): Promise<PublishProjectResult> {
    return fetchJSON<PublishProjectResult>(`${BASE_URL}/projects/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    })
  },

  /**
   * GET /projects/:id/publish/progress — снимок прогресса публикации.
   *
   * Бросает при сетевой/HTTP-ошибке (диалог гасит ошибку молча — старое ядро
   * без маршрута отвечает `404`), тело нормализуется defensive-функцией.
   */
  async getPublishProgress(id: string): Promise<PublishProgress> {
    const raw = await fetchJSON<unknown>(
      `${BASE_URL}/projects/${encodeURIComponent(id)}/publish/progress`,
    )
    return normalizePublishProgress(raw)
  },

  async forkRemoteProject(id: string, opts?: { local_name?: string }): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(id)}/fork-local`, {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    })
  },

  async getProjectStats(id: string): Promise<ProjectStats> {
    return fetchJSON<ProjectStats>(`${BASE_URL}/projects/${encodeURIComponent(id)}/stats`)
  },

  // --- План проекта (PROP-054) ---

  /** GET /projects/:id/plan — план целиком (для модального окна-доски). */
  async getProjectPlan(projectId: string): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan`,
    )
  },

  /** POST /projects/:id/plan/items — создать пункт плана. */
  async createProjectPlanItem(
    projectId: string,
    body: PlanItemCreateBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/items`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },

  /** PATCH /projects/:id/plan/items/:itemId — изменить поля пункта. */
  async updateProjectPlanItem(
    projectId: string,
    itemId: string,
    body: PlanItemPatchBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/items/${encodeURIComponent(itemId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  },

  /**
   * PATCH /projects/:id/plan/items/:itemId/move — переместить/переупорядочить.
   *
   * `version` — оптимистичная блокировка: при расхождении сервер отвечает
   * `409 PLAN_VERSION_CONFLICT` и кладёт актуальный план в тело.
   */
  async moveProjectPlanItem(
    projectId: string,
    itemId: string,
    body: PlanItemMoveBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/items/${encodeURIComponent(itemId)}/move`,
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  },

  /** DELETE /projects/:id/plan/items/:itemId — удалить пункт. */
  async deleteProjectPlanItem(
    projectId: string,
    itemId: string,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
    )
  },

  /** POST /projects/:id/plan/columns — создать колонку плана. */
  async createProjectPlanColumn(
    projectId: string,
    body: PlanColumnCreateBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/columns`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },

  /** PATCH /projects/:id/plan/columns/:columnId — переименовать колонку / задать WIP. */
  async updateProjectPlanColumn(
    projectId: string,
    columnId: string,
    body: PlanColumnPatchBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/columns/${encodeURIComponent(columnId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  },

  /**
   * DELETE /projects/:id/plan/columns/:columnId — удалить колонку.
   *
   * `moveItemsTo` — колонка, куда переносятся пункты (`null` — удалить их).
   * `version` обязателен: при расхождении — `409 PLAN_VERSION_CONFLICT`.
   */
  async deleteProjectPlanColumn(
    projectId: string,
    columnId: string,
    body: PlanColumnDeleteBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/columns/${encodeURIComponent(columnId)}`,
      { method: 'DELETE', body: JSON.stringify(body) },
    )
  },

  /** PUT /projects/:id/plan/columns/order — новый порядок колонок. */
  async reorderProjectPlanColumns(
    projectId: string,
    body: PlanColumnsOrderBody,
  ): Promise<ProjectPlanResponse> {
    return fetchJSON<ProjectPlanResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/plan/columns/order`,
      { method: 'PUT', body: JSON.stringify(body) },
    )
  },

  // --- Журнал проекта (PROP-054) ---

  /** GET /projects/:id/log — страница журнала (новые сверху). */
  async getProjectLogPage(
    projectId: string,
    params?: ProjectLogListParams,
  ): Promise<ProjectLogPage> {
    const query = new URLSearchParams()
    if (params?.limit !== undefined) query.set('limit', String(params.limit))
    if (params?.offset !== undefined) query.set('offset', String(params.offset))
    const qs = query.toString()
    return fetchJSON<ProjectLogPage>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/log${qs ? `?${qs}` : ''}`,
    )
  },

  /** POST /projects/:id/log — добавить запись журнала. */
  async createProjectLogEntry(
    projectId: string,
    body: { text: string },
  ): Promise<ProjectLogEntryResponse> {
    return fetchJSON<ProjectLogEntryResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/log`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },

  /** PATCH /projects/:id/log/:entryId — изменить текст записи. */
  async updateProjectLogEntry(
    projectId: string,
    entryId: string,
    body: { text: string },
  ): Promise<ProjectLogEntryResponse> {
    return fetchJSON<ProjectLogEntryResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/log/${encodeURIComponent(entryId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  },

  /** DELETE /projects/:id/log/:entryId — удалить запись (204). */
  async deleteProjectLogEntry(projectId: string, entryId: string): Promise<void> {
    return fetchJSON<void>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/log/${encodeURIComponent(entryId)}`,
      { method: 'DELETE' },
    )
  },

  // --- Инварианты проекта (PROP-054) ---

  /** GET /projects/:id/invariants — текущий текст инвариантов. */
  async getProjectInvariants(projectId: string): Promise<ProjectInvariantsResponse> {
    return fetchJSON<ProjectInvariantsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/invariants`,
    )
  },

  /** PUT /projects/:id/invariants — заменить текст инвариантов (лимит 64 КиБ). */
  async putProjectInvariants(
    projectId: string,
    body: { invariants: string },
  ): Promise<ProjectInvariantsResponse> {
    return fetchJSON<ProjectInvariantsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/invariants`,
      { method: 'PUT', body: JSON.stringify(body) },
    )
  },

  /** POST /projects/:id/invariants/items — добавить элемент списка инвариантов. */
  async createProjectInvariant(
    projectId: string,
    text: string,
  ): Promise<ProjectInvariantsResponse> {
    return fetchJSON<ProjectInvariantsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/invariants/items`,
      { method: 'POST', body: JSON.stringify({ text }) },
    )
  },

  /** PATCH /projects/:id/invariants/items/:itemId — изменить текст элемента. */
  async updateProjectInvariant(
    projectId: string,
    itemId: string,
    text: string,
  ): Promise<ProjectInvariantsResponse> {
    return fetchJSON<ProjectInvariantsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/invariants/items/${encodeURIComponent(itemId)}`,
      { method: 'PATCH', body: JSON.stringify({ text }) },
    )
  },

  /** DELETE /projects/:id/invariants/items/:itemId — удалить элемент списка. */
  async deleteProjectInvariant(
    projectId: string,
    itemId: string,
  ): Promise<ProjectInvariantsResponse> {
    return fetchJSON<ProjectInvariantsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/invariants/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
    )
  },

  /** PROP-154 (Ф1): архив проекта (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  async archiveProject(projectId: string, options?: { force?: boolean }): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/archive`, {
      method: 'POST',
      body: JSON.stringify(options || {}),
    })
  },

  /** PROP-154 (Ф1): выход проекта из архива (без preflight). */
  async unarchiveProject(projectId: string): Promise<ProjectData> {
    return fetchJSON<ProjectData>(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/unarchive`, {
      method: 'POST',
    })
  },

  /** PROP-154 (Ф2): «избранное» проекта у текущего пользователя (порядок = порядок отображения). */
  async favoriteProject(projectId: string, favorite: boolean): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(
      `${BASE_URL}/projects/${encodeURIComponent(projectId)}/favorite`,
      { method: 'POST', body: JSON.stringify({ favorite }) },
    )
  },
}
