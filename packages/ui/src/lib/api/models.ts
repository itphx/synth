// models: домен API v2 (ADR-095) — объект `modelsApi` и его DTO.

import type { ProviderGroupInfo, ProviderInfo } from './providers'
import { providersApi } from './providers'
import { BASE_URL, fetchJSON } from './base'
import { normalizeModelInfo } from './modelNormalize'
import type { ModelCompatibility } from './compatibility'

export interface ModelInfo {
  id: string
  /**
   * Идентификатор модели **у провайдера** (уходит на провод). Неизменяем:
   * «имя для человека» — `displayName`.
   */
  name: string
  /**
   * Отображаемое имя (подпись в UI). Пусто — подпись берётся из `name`.
   * Меняется через `PATCH /models?id=`, `name` при этом не трогается.
   */
  displayName?: string
  /**
   * Откуда запись появилась: `catalog` — синхронизация с провайдером,
   * `manual` — создана руками (синхронизация такие **не удаляет**). Поля нет —
   * legacy-запись, трактуется как `catalog`.
   */
  origin?: 'catalog' | 'manual'
  provider: string
  /** Комментарий/описание модели (задаётся вручную в админке). */
  description?: string
  enabled: boolean
  isDefault: boolean
  context_window?: number
  context_source?: string
  max_tokens?: number
  input_price?: number
  output_price?: number
  cache_read_price?: number
  cache_write_price?: number
  /** Валюта цен модели; отсутствует → валюта провайдера → USD. */
  currency?: string
  /**
   * Слой совместимости модели (переопределения эвристик). `undefined`/`null` —
   * все поля «авто»; тип — `lib/api/compatibility` (общий с провайдерами).
   */
  compatibility?: ModelCompatibility | null
  /**
   * ADR-115: модальности входа модели (`text`/`image`/`pdf`/`audio`/`video`).
   * Сервер отдаёт поле в `GET /models` и молча отбрасывает вложения, тип которых
   * модель не принимает; отсутствие поля — «неизвестно», ограничений не накладываем.
   */
  modalities?: string[]
  /**
   * Провайдера модели нет в каталоге (`GET /providers`): модель осталась после
   * удаления провайдера. Такая запись видна и удаляема (иначе её не убрать), но
   * в селекторе модели непригодна — UI помечает её «Без провайдера».
   */
  orphaned?: boolean
  /**
   * ACL модели (кому она доступна). Поля нет — ограничения нет: модель видят
   * все. Список `GET /models` сервер уже фильтрует по принципалу запроса, но в
   * админке ACL виден как есть — по нему рисуется бейдж «ограничена».
   */
  access?: ModelAccess
}

/**
 * Ссылка на модель из другого ресурса (`409 MODEL_IN_USE`, `details.refs`).
 *
 * `agent` — модель агента, `provider-default` — `defaultModel` провайдера,
 * `instance-default` — дефолтная пара инстанса (`provider/model`).
 */
export interface ModelInUseRef {
  kind: 'agent' | 'provider-default' | 'instance-default'
  id: string
}

/**
 * Роли инстанса, по которым можно ограничить доступ к модели (`GlobalRole`,
 * ADR модели-ACL). Проектных ролей здесь нет: модели — инстансные сущности.
 */
export const MODEL_ACCESS_ROLES = ['ADMIN', 'LEAD', 'USER', 'AUDITOR'] as const
export type ModelAccessRole = (typeof MODEL_ACCESS_ROLES)[number]

/**
 * ACL модели: кому она доступна (контракт `ModelConfig.access` в shared).
 *
 * Семантика (единый резолвер на сервере):
 * - ACL активен, если задан хотя бы один непустой `allow*` либо `denyRoles`;
 * - не активен → модель доступна всем;
 * - активен → (`allowRoles` пуст или роль в списке) **и** (`allowUsers` пуст или
 *   `userId` в списке) **и** (`allowGroups` пуст или пересечение групп непусто)
 *   **и** роль **не** в `denyRoles`;
 * - `ADMIN` и сквозной `LEAD` — bypass: видят модель всегда.
 */
export interface ModelAccess {
  allowRoles?: string[]
  allowUsers?: string[]
  allowGroups?: string[]
  denyRoles?: string[]
}

/**
 * Черновик ACL в форме: те же четыре списка, но всегда массивы (пустой список —
 * «ограничения по этой оси нет»). Так форма не различает «поля нет» и «пусто».
 */
export interface ModelAccessDraft {
  allowRoles: string[]
  allowUsers: string[]
  allowGroups: string[]
  denyRoles: string[]
}

/** Оси ACL в стабильном порядке (payload и ключ сравнения детерминированы). */
const ACCESS_LISTS = ['allowRoles', 'allowUsers', 'allowGroups', 'denyRoles'] as const

/** Пустой черновик ACL — «модель доступна всем». */
export function emptyModelAccessDraft(): ModelAccessDraft {
  return { allowRoles: [], allowUsers: [], allowGroups: [], denyRoles: [] }
}

/**
 * Нормализация любого источника (DTO/черновик) в черновик: не-строки и пустые
 * значения отбрасываются, дубли убираются, порядок сохраняется. Терпимость
 * нужна ради старых записей и ручного ввода id (пробелы по краям).
 */
function normalizeAccessLists(source?: ModelAccess | ModelAccessDraft | null): ModelAccessDraft {
  const draft = emptyModelAccessDraft()
  if (!source || typeof source !== 'object') return draft
  for (const list of ACCESS_LISTS) {
    const raw = (source as Record<string, unknown>)[list]
    if (!Array.isArray(raw)) continue
    const items: string[] = []
    for (const value of raw) {
      if (typeof value !== 'string') continue
      const entry = value.trim()
      if (entry === '' || items.includes(entry)) continue
      items.push(entry)
    }
    draft[list] = items
  }
  return draft
}

/** Черновик из DTO модели (`model.access`) — форма предзаполняется им. */
export function modelAccessDraftOf(access?: ModelAccess | null): ModelAccessDraft {
  return normalizeAccessLists(access)
}

/**
 * ACL активен (ограничение действует) — признак бейджа «ограничена».
 * Пустой объект `{}` ограничением не считается: так же считает сервер.
 */
export function isModelAccessActive(access?: ModelAccess | null): boolean {
  const draft = normalizeAccessLists(access)
  return ACCESS_LISTS.some((list) => draft[list].length > 0)
}

/**
 * Тело `access` из черновика: `null` — **снять** ограничение целиком (так
 * трактует `null` сервер). Пустые списки в тело не попадают.
 */
export function modelAccessBody(draft: ModelAccessDraft): ModelAccess | null {
  const normalized = normalizeAccessLists(draft)
  const body: ModelAccess = {}
  for (const list of ACCESS_LISTS) {
    if (normalized[list].length > 0) body[list] = normalized[list]
  }
  return Object.keys(body).length > 0 ? body : null
}

/**
 * Стабильный ключ ACL — для сравнения черновика с сохранённым значением
 * (порядок ввода не должен давать ложную «грязность» формы).
 */
export function modelAccessKey(access?: ModelAccess | ModelAccessDraft | null): string {
  const normalized = normalizeAccessLists(access)
  return ACCESS_LISTS.map((list) => `${list}=${[...normalized[list]].sort().join(',')}`).join('|')
}

/** Сводка ограничения словами: по ней строится тултип бейджа. */
export interface ModelAccessSummary {
  allowRoles: string[]
  denyRoles: string[]
  /** Сколько пользователей перечислено явно. */
  users: number
  /** Сколько групп перечислено явно. */
  groups: number
}

/** Сводка ACL; `null` — ограничения нет (модель доступна всем). */
export function modelAccessSummaryOf(access?: ModelAccess | null): ModelAccessSummary | null {
  if (!isModelAccessActive(access)) return null
  const draft = normalizeAccessLists(access)
  return {
    allowRoles: draft.allowRoles,
    denyRoles: draft.denyRoles,
    users: draft.allowUsers.length,
    groups: draft.allowGroups.length,
  }
}

/**
 * Частичное обновление модели (`PATCH /models?id=`).
 *
 * Отправляются **только** изменённые поля: иначе форма затирала бы то, чего в
 * ней нет (`maxOutputTokens`, `cache*Price`, `modalities`, `enabled`). `null` у
 * цен/контекста/`displayName` — явный сброс значения.
 */
export interface ModelUpdatePatch {
  displayName?: string | null
  description?: string
  enabled?: boolean
  context_window?: number | null
  context_source?: string
  max_output_tokens?: number | null
  input_price?: number | null
  output_price?: number | null
  cache_read_price?: number | null
  cache_write_price?: number | null
  currency?: string | null
  modalities?: string[] | null
  compatibility?: ModelCompatibility | null
  requires_reasoning?: boolean | null
  /**
   * ACL модели: объект — замена целиком, `null` — снять ограничение,
   * не передано — не трогать. Пустой черновик формы отправляется как `null`.
   */
  access?: ModelAccess | null
}

/**
 * Элемент `error_details` синхронизации каталога (`POST /models/fetch`): причина
 * отказа по провайдеру машинным кодом (`auth_failed`/`unreachable`/…).
 * Строковый `errors[]` остаётся ради обратной совместимости.
 */
export interface ModelFetchErrorDetail {
  provider: string
  kind: string
  status?: number
  message: string
}

export interface ModelGroup {
  provider: ProviderGroupInfo
  models: ModelInfo[]
}

/**
 * Страница каталога моделей (`GET /api/v2/models`).
 *
 * Каталог постраничный: массив моделей больше не возвращается «целиком» —
 * полный список собирается постранично (`next_offset`).
 */
export interface ModelsPage {
  /** Модели текущей страницы. */
  models: ModelInfo[]
  /** Всего моделей после фильтров. */
  total: number
  /** Смещение текущей страницы. */
  offset: number
  /** Размер страницы. */
  limit: number
  /** Курсор следующей страницы; `null` — страница последняя. */
  next_offset: number | null
}

/**
 * Параметры выборки каталога моделей. Поиск и фильтры — **на сервере**:
 * клиент не тянет весь каталог (тысячи моделей) ради фильтрации.
 */
export interface ModelsQuery {
  /** Подстрока по id/имени/провайдеру (без учёта регистра). */
  search?: string
  /** Точное имя провайдера. */
  provider?: string
  /** Модальность входа модели (`text`/`image`/`pdf`/`audio`/`video`). */
  modality?: string
  /** `true` — только включённые, `false` — только выключенные. */
  enabled?: boolean
  /**
   * п.13: проектный контекст (`?project_id=<id>`).
   *
   * Задан — сервер отдаёт **пересечение** каталога с allowlist проекта
   * (`project.llm.allowedModels`): селект модели не должен предлагать пару,
   * которую `POST /sessions` отклонит `403 MODEL_FORBIDDEN`. Без параметра
   * поведение прежнее (весь доступный каталог).
   */
  project_id?: string
  /** Размер страницы (1..500; по умолчанию 100). */
  limit?: number
  /** Смещение страницы (с 0). */
  offset?: number
}

/** Размер страницы каталога по умолчанию (совпадает с серверным). */
export const MODELS_PAGE_LIMIT = 100

/** Группы моделей + страница каталога (одним ответом). */
export interface ModelGroupsPage {
  groups: ModelGroup[]
  page: ModelsPage
}

/** Сырой ответ `GET /api/v2/models` (поля в camelCase). */
interface RawModelsResponse {
  models?: Array<Record<string, unknown>>
  total?: number
  offset?: number
  limit?: number
  next_offset?: number | null
  /** Legacy-формат старого ядра: группы моделей без пагинации. */
  groups?: Array<{ provider?: Partial<ProviderGroupInfo>; models?: Array<Record<string, unknown>> }>
}

/** Метаданные провайдера из `GET /providers` → группа каталога моделей. */
function toProviderGroup(p: ProviderInfo): ProviderGroupInfo {
  return {
    name: p.name,
    type: p.type,
    icon: p.icon,
    // Адрес favicon решает сервер (выключенным не предлагает) — UI его не строит.
    ...(p.icon_url ? { icon_url: p.icon_url } : {}),
    defaultModel: p.model ?? '',
    currency: p.currency,
    // Провайдер отключён администратором — модели этой группы не предлагаются
    // в списках выбора (данные каталога при этом остаются полными).
    enabled: p.enabled !== false,
  }
}

/**
 * Группирует модели по провайдеру. Метаданные провайдера (`type`/`icon`/
 * `currency`/`defaultModel`) раньше приходили в поле `groups` ответа
 * `GET /models`; теперь список моделей — плоская страница без метаданных,
 * поэтому они берутся из `GET /providers` и склеиваются здесь.
 */
export function groupModelsByProvider(models: ModelInfo[], providers: ProviderInfo[]): ModelGroup[] {
  const byName = new Map<string, ModelGroup>()
  for (const p of providers) {
    byName.set(p.name, { provider: toProviderGroup(p), models: [] })
  }
  for (const m of models) {
    let group = byName.get(m.provider)
    if (!group) {
      // Провайдер не найден в каталоге (например, удалённая модель в гибриде) —
      // группа синтетическая, чтобы модель не потерялась.
      group = { provider: { name: m.provider, type: '', icon: '', defaultModel: '' }, models: [] }
      byName.set(m.provider, group)
    }
    group.models.push(m)
  }
  return [...byName.values()].filter((g) => g.models.length > 0)
}

/**
 * Склейка групп моделей (догрузка следующей страницы): группы по провайдеру,
 * модели — по id (дублей не будет).
 */
export function mergeModelGroups(prev: ModelGroup[], next: ModelGroup[]): ModelGroup[] {
  const byName = new Map(prev.map((g) => [g.provider.name, { ...g, models: [...g.models] }]))
  for (const g of next) {
    const current = byName.get(g.provider.name)
    if (!current) {
      byName.set(g.provider.name, { provider: g.provider, models: [...g.models] })
      continue
    }
    current.provider = g.provider
    const known = new Set(current.models.map((m) => m.id))
    for (const m of g.models) {
      if (known.has(m.id)) continue
      known.add(m.id)
      current.models.push(m)
    }
  }
  return [...byName.values()]
}

/**
 * Элемент `skipped` ответа `POST /models/bulk`: модель не обновлена, потому что
 * её нет в каталоге (`reason:'not_found'`) — это не ошибка всего батча.
 */
export interface BulkModelUpdateSkip {
  id: string
  reason: string
}

/**
 * Ответ `POST /models/bulk`: сколько записей реально изменилось, какие id были
 * приняты и кто пропущен с причиной. `updated` меньше `ids.length` — часть
 * записей уже имела такие значения (сервер не пишет «пустые» правки).
 */
export interface BulkModelUpdateResult {
  updated: number
  ids: string[]
  skipped: BulkModelUpdateSkip[]
}

/**
 * Максимум записей в одном `POST /models/bulk` (серверный предел атомарности).
 * UI режет выбор по нему, чтобы батч не отваливался `400`.
 */
export const MAX_BULK_MODELS = 200

export const modelsApi = {
  /** Страница каталога моделей (`GET /api/v2/models`). */
  async getModelsPage(query?: ModelsQuery): Promise<ModelsPage> {
    const params = new URLSearchParams()
    if (query?.search) params.set('search', query.search)
    if (query?.provider) params.set('provider', query.provider)
    if (query?.modality) params.set('modality', query.modality)
    if (query?.enabled !== undefined) params.set('enabled', String(query.enabled))
    if (query?.project_id) params.set('project_id', query.project_id)
    if (query?.limit) params.set('limit', String(query.limit))
    if (query?.offset) params.set('offset', String(query.offset))
    const qs = params.toString()
    const data = await fetchJSON<RawModelsResponse>(`${BASE_URL}/models${qs ? `?${qs}` : ''}`)

    const rawModels = Array.isArray(data.models)
      ? data.models
      : // Legacy-ядро: ответ без пагинации (`groups`) — разворачиваем в страницу.
        (data.groups ?? []).flatMap((g) => g.models ?? [])
    const models = rawModels.map((m) => normalizeModelInfo(m) as unknown as ModelInfo)

    return {
      models,
      total: data.total ?? models.length,
      offset: data.offset ?? 0,
      limit: data.limit ?? MODELS_PAGE_LIMIT,
      next_offset: data.next_offset ?? null,
    }
  },

  /**
   * Страница каталога + сгруппированные модели с метаданными провайдера.
   * Провайдеры читаются отдельным запросом (`GET /providers`) — в ответе
   * `GET /models` их больше нет.
   */
  async getModelGroups(query?: ModelsQuery): Promise<ModelGroupsPage> {
    const [page, providersRes] = await Promise.all([
      modelsApi.getModelsPage(query),
      providersApi.getProviders().catch(() => ({ providers: [] as ProviderInfo[], default_provider: '' })),
    ])
    return { groups: groupModelsByProvider(page.models, providersRes.providers), page }
  },

  /** Группы моделей страницы (совместимость: прежний `groups`-формат). */
  async getModels(query?: ModelsQuery): Promise<ModelGroup[]> {
    const { groups } = await modelsApi.getModelGroups(query)
    return groups
  },

  // Модели (admin)
  async fetchModels(providerName?: string): Promise<{
    fetched: number
    new: number
    enriched: number
    priced?: number
    limited?: number
    /** Модели, пропущенные как удалённые вручную (tombstone) — не воссоздаются. */
    skipped_removed?: number
    /**
     * Prune: сколько моделей провайдер больше не отдаёт и они удалены жёстко.
     * `removed_ids` — их id (сервер ограничивает список, `removed` — полное число).
     */
    removed?: number
    removed_ids?: string[]
    /**
     * Кандидаты на удаление, оставленные из-за ссылок (агент / дефолт
     * провайдера / дефолт инстанса): удалять их молча нельзя.
     */
    skipped_in_use?: string[]
    errors?: string[]
    /** Машинный вид ошибок (`kind`/`status`/`message`) — по провайдеру. */
    error_details?: ModelFetchErrorDetail[]
  }> {
    const params = providerName ? `?provider=${encodeURIComponent(providerName)}` : ''
    return fetchJSON(`${BASE_URL}/models/fetch${params}`, { method: 'POST' })
  },

  async saveModel(data: Record<string, unknown>): Promise<ModelInfo> {
    return fetchJSON<ModelInfo>(`${BASE_URL}/models`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },

  /**
   * Частичное обновление модели (`PATCH /models?id=<id>`).
   *
   * id идёт **в query**, а не в путь: id модели содержит `/` (`<provider>/<model>`,
   * а у части провайдеров и больше слэшей: `magnitude/hf:magnitudedev/Qwen4-…/…gguf`).
   * В пути он кодируется `%2F`, а прокси с `AllowEncodedSlashes Off` (дефолт
   * Apache) отклоняет такой путь **своим** 404 с телом `text/html` — до приложения
   * запрос не доходит, и UI видит «Request failed» вместо ответа API. Query-строку
   * прокси не разбирает, поэтому форма `?id=` работает за любым прокси (сервер
   * принимает обе формы).
   *
   * Предпочтительный путь правки: `POST /models` — upsert всей записи, и форма,
   * не содержащая всех полей, затирала бы отсутствующие (`maxOutputTokens`,
   * цены кэша, `modalities`, `requiresReasoning`, `enabled`).
   */
  async updateModel(modelId: string, patch: ModelUpdatePatch): Promise<ModelInfo> {
    const data = await fetchJSON<Record<string, unknown>>(
      `${BASE_URL}/models?id=${encodeURIComponent(modelId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    )
    return normalizeModelInfo(data) as unknown as ModelInfo
  },

  /**
   * Массовое частичное обновление каталога (`POST /models/bulk`).
   *
   * Набор полей — **тот же**, что у `PATCH /models/:id` (общий серверный
   * помощник), `access` в том числе. Сервер атомарен: ошибка валидации в любой
   * записи → `400` с `details{id, reason}` и **ни одна** запись не меняется
   * (выбор в форме поэтому сохраняется — человек правит и повторяет).
   * Неизвестный id — не ошибка: он приходит в `skipped[{id, reason}]`.
   */
  async bulkUpdateModels(ids: string[], patch: ModelUpdatePatch): Promise<BulkModelUpdateResult> {
    const data = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/models/bulk`, {
      method: 'POST',
      body: JSON.stringify({ ids, patch }),
    })
    const rawSkipped = Array.isArray(data.skipped) ? data.skipped : []
    const skipped: BulkModelUpdateSkip[] = []
    for (const entry of rawSkipped) {
      if (!entry || typeof entry !== 'object') continue
      const id = (entry as { id?: unknown }).id
      if (typeof id !== 'string') continue
      const reason = (entry as { reason?: unknown }).reason
      skipped.push({ id, reason: typeof reason === 'string' ? reason : '' })
    }
    const rawIds = Array.isArray(data.ids) ? data.ids : []
    return {
      updated: typeof data.updated === 'number' ? data.updated : 0,
      ids: rawIds.filter((value): value is string => typeof value === 'string'),
      skipped,
    }
  },

  /**
   * Удаление модели (`DELETE /models?id=<id>[&force=1]`).
   *
   * id — в query по той же причине, что у `updateModel`: `/` в id модели
   * кодируется `%2F`, а прокси с `AllowEncodedSlashes Off` (Apache по умолчанию)
   * отдаёт на такой путь свой 404 — удаление «ничего не делает».
   *
   * Сервер отвечает `409 MODEL_IN_USE` с `details.refs`, если на модель
   * ссылаются агент/дефолт провайдера/дефолт инстанса; `force` очищает эти
   * ссылки и удаляет модель.
   */
  async deleteModel(modelId: string, opts?: { force?: boolean }): Promise<void> {
    const params = opts?.force ? '&force=1' : ''
    return fetchJSON<void>(`${BASE_URL}/models?id=${encodeURIComponent(modelId)}${params}`, {
      method: 'DELETE',
    })
  },
}
