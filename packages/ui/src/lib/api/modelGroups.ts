// model-groups: домен API v2 (ADR-095/ADR-156) — «балансиры» моделей.
//
// ## Что здесь и почему отдельным модулем
//
// Модель-группа (балансир) — одна логическая модель из нескольких пар
// `provider+model`: система выбирает живой вариант сама, а в историю/счётчики
// идёт **фактическая** пара. Это не «группа каталога по провайдеру» — та живёт
// в `lib/api/models.ts` (`ModelGroup`, склейка моделей по провайдеру для
// списков). Поэтому DTO здесь называется `ModelGroupDoc`: одинаковое имя
// `ModelGroup` в двух модулях дало бы тихое перекрытие типа при импорте из
// барреля `synthApi`.
//
// ## Контракт сервера (читается как есть)
//
// - `GET /model-groups?limit=&offset=` — страница
//   `{groups,total,offset,limit,next_offset}` (ACL принципала уже применён);
// - `GET /model-groups/:id` — `{group}` (`404 group_not_found`);
// - `GET /model-groups/:id/resolution` — `{resolution}`, какие варианты сейчас
//   живы и почему остальные нет. Форма ответа **две**: успех отдаёт
//   `rejected`, исчерпание — `reasons` (разные типы ядра), поэтому
//   `normalizeModelGroupResolution` сводит их к одному DTO: UI не должен
//   знать про эту асимметрию;
// - `POST /` (upsert), `PATCH /:id`, `DELETE /:id`.
//
// ## Валидация формы — на клиенте, но правила **не копируются**
//
// Слаг, лимит 16 вариантов, уникальность пар и границы priority/weight
// приходят из контракта `@itphx/synth-shared/types` (`isModelGroupId`,
// `MODEL_GROUP_MAX_VARIANTS`, `modelGroupVariantKey`, …). Локальная копия
// разошлась бы с сервером молча — а цена расхождения «отправил и получил 400».
//
// ВАЖНО: именно subpath `/types`, а не корень пакета — корень реэкспортирует
// `config/` (там `node:os`/`node:fs`), и в браузерном бандле это валит UI.
import {
  MODEL_GROUP_MAX_VARIANTS,
  MODEL_GROUP_PRIORITY_MAX,
  MODEL_GROUP_PRIORITY_MIN,
  MODEL_GROUP_TEXT_MAX_LENGTH,
  MODEL_GROUP_WEIGHT_MAX,
  MODEL_GROUP_WEIGHT_MIN,
  isModelGroupId,
  modelGroupVariantKey,
} from '@itphx/synth-shared/types'
import type {
  ModelAccess,
  ModelGroup as ModelGroupDoc,
  ModelGroupStrategy,
  ModelGroupVariant,
} from '@itphx/synth-shared'

import { BASE_URL, fetchJSON } from './base'

// Контракт shared под своими именами: `ModelGroup` в UI занят группой каталога
// по провайдеру (`./models`), а `ModelGroupVariant` — пара балансира.
export type { ModelGroupStrategy, ModelGroupVariant }
export type { ModelGroupDoc }

/**
 * Страница реестра балансиров (`GET /model-groups`).
 *
 * Имя отличается от `ModelGroupsPage` каталога моделей (`./models`: группы по
 * провайдеру + страница) — в барреле `synthApi` два одинаковых имени молча
 * перекрыли бы друг друга.
 */
export interface ModelGroupsListPage {
  groups: ModelGroupDoc[]
  total: number
  offset: number
  limit: number
  /** Курсор следующей страницы; `null` — страница последняя. */
  next_offset: number | null
}

/** Параметры страницы реестра. */
export interface ModelGroupsQuery {
  /** Размер страницы (1..200; сервер обрезает выше потолка). */
  limit?: number
  /** Смещение страницы (с 0). */
  offset?: number
  /** Проектная проекция (`project.llm.allowedModels`). */
  projectId?: string
}

/** Тело записи группы (`POST`/`PATCH`). `access: null` — снять ограничение. */
export interface ModelGroupInput {
  id: string
  displayName?: string | null
  description?: string | null
  enabled: boolean
  strategy: ModelGroupStrategy
  variants: ModelGroupVariant[]
  access?: ModelAccess | null
}

/**
 * Код причины, по которой вариант отброшен при резолве.
 *
 * Совпадает с `ModelGroupRejectionCode` ядра; перечислен здесь, потому что UI
 * не может импортировать core. Неизвестный код (новое ядро) не ломает показ:
 * `normalizeModelGroupResolution` сохраняет его строкой, а подпись берётся по
 * фоллбеку.
 */
export type ModelGroupRejectionCode =
  | 'group_disabled'
  | 'group_empty'
  | 'group_missing'
  | 'provider_missing'
  | 'provider_disabled'
  | 'model_missing'
  | 'model_disabled'
  | 'access_denied'
  | 'project_forbidden'

/** Причина отбраковки варианта (у групповых причин пара не задана). */
export interface ModelGroupRejection {
  provider?: string
  model?: string
  /** Код причины; неизвестное значение приходит строкой (новое ядро). */
  code: ModelGroupRejectionCode | string
  /** Пояснение сервера (для лога/подсказки; в UI — своя подпись по коду). */
  reason: string
}

/**
 * Результат резолва (`GET /model-groups/:id/resolution`) в **единой** форме.
 *
 * `ok:false` — ни одного живого варианта (тот же отказ, что `409
 * MODEL_GROUP_EXHAUSTED` при отправке сообщения).
 */
export interface ModelGroupResolution {
  ok: boolean
  groupId: string
  /** Сколько вариантов в группе. */
  total: number
  /** Выбранный вариант (только при `ok`). */
  variant?: ModelGroupVariant
  /** Все живые варианты деградировали (ход всё равно пойдёт). */
  degraded: boolean
  /** Отброшенные варианты с причинами. */
  rejections: ModelGroupRejection[]
}

/** `resolved` — вариант выбран; `exhausted` — живых нет. */
export type ModelGroupResolutionOutcome = 'resolved' | 'exhausted'

/** Неизвестное/битое значение кода → `null` (показ по фоллбеку). */
function toRejection(raw: unknown): ModelGroupRejection | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as Record<string, unknown>
  const code = typeof source.code === 'string' ? source.code : ''
  if (!code) return null
  return {
    ...(typeof source.provider === 'string' && source.provider ? { provider: source.provider } : {}),
    ...(typeof source.model === 'string' && source.model ? { model: source.model } : {}),
    code,
    reason: typeof source.reason === 'string' ? source.reason : '',
  }
}

/** Список причин из массива неизвестной формы. */
function toRejections(raw: unknown): ModelGroupRejection[] {
  if (!Array.isArray(raw)) return []
  const result: ModelGroupRejection[] = []
  for (const entry of raw) {
    const parsed = toRejection(entry)
    if (parsed) result.push(parsed)
  }
  return result
}

/**
 * Свести ответ `/:id/resolution` к {@link ModelGroupResolution}.
 *
 * Успех ядра несёт `rejected`, исчерпание — `reasons`; выбираемый вариант —
 * `variant`. Всё остальное (новое ядро добавило поле) игнорируется, но не
 * ломает разбор: админка должна показать хотя бы список причин.
 */
export function normalizeModelGroupResolution(raw: unknown): ModelGroupResolution {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const ok = source.ok === true
  const variantRaw = source.variant
  const variant =
    variantRaw && typeof variantRaw === 'object'
    && typeof (variantRaw as { provider?: unknown }).provider === 'string'
    && typeof (variantRaw as { model?: unknown }).model === 'string'
      ? (variantRaw as ModelGroupVariant)
      : undefined
  const rejections = toRejections(ok ? source.rejected : source.reasons)
  return {
    ok,
    groupId: typeof source.groupId === 'string' ? source.groupId : '',
    total: typeof source.total === 'number' ? source.total : rejections.length,
    ...(variant ? { variant } : {}),
    degraded: source.degraded === true,
    rejections,
  }
}

/** Черновик варианта в форме: числа — строками (человек печатает текст). */
export interface ModelGroupVariantDraft {
  provider: string
  model: string
  /** Пусто — дефолт (`MODEL_GROUP_DEFAULT_PRIORITY`). */
  priority: string
  /** Пусто — дефолт (`MODEL_GROUP_DEFAULT_WEIGHT`). */
  weight: string
}

/** Черновик формы группы. */
export interface ModelGroupDraft {
  id: string
  displayName: string
  description: string
  enabled: boolean
  strategy: ModelGroupStrategy
  variants: ModelGroupVariantDraft[]
}

/** Пустой вариант (новая строка формы). */
export function emptyVariantDraft(): ModelGroupVariantDraft {
  return { provider: '', model: '', priority: '', weight: '' }
}

/** Пустой черновик новой группы: один пустой вариант и стратегия `priority`. */
export function emptyModelGroupDraft(): ModelGroupDraft {
  return {
    id: '',
    displayName: '',
    description: '',
    enabled: true,
    strategy: 'priority',
    variants: [emptyVariantDraft()],
  }
}

/** Ошибки формы: по полю/строке (`variants.0.provider`, `id`, `variants`). */
export type ModelGroupDraftErrors = Record<string, string>

/** Разбор числового поля варианта: пусто — дефолт, иначе целое/дробное. */
function parseNumericField(
  raw: string,
  field: 'priority' | 'weight',
): { ok: true; value: number | undefined } | { ok: false } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: undefined }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return { ok: false }
  if (field === 'priority') {
    const rounded = Math.round(value)
    if (rounded < MODEL_GROUP_PRIORITY_MIN || rounded > MODEL_GROUP_PRIORITY_MAX) return { ok: false }
    return { ok: true, value: rounded }
  }
  if (value < MODEL_GROUP_WEIGHT_MIN || value > MODEL_GROUP_WEIGHT_MAX) return { ok: false }
  return { ok: true, value }
}

/**
 * Проверить черновик формы **до отправки** — теми же правилами, что сервер.
 *
 * Возвращает ошибки по ключам: `id` (slug-формат — только при создании,
 * `allowIdEdit`), `variants` (число строк), `variants.<i>.provider|model|
 * priority|weight` (по-строчно) и `variants.duplicate` (пара повторена).
 * Пустой объект — черновик валиден.
 */
export function validateModelGroupDraft(
  draft: ModelGroupDraft,
  opts: { allowIdEdit?: boolean } = {},
): ModelGroupDraftErrors {
  const errors: ModelGroupDraftErrors = {}

  if (opts.allowIdEdit !== false) {
    const id = draft.id.trim()
    if (id === '') errors.id = 'admin.modelGroups.error.idRequired'
    else if (!isModelGroupId(id)) errors.id = 'admin.modelGroups.error.idFormat'
  }

  const rows = draft.variants
  if (rows.length === 0) {
    errors.variants = 'admin.modelGroups.error.variantsRequired'
  } else if (rows.length > MODEL_GROUP_MAX_VARIANTS) {
    errors.variants = 'admin.modelGroups.error.variantsLimit'
  }

  const seen = new Set<string>()
  rows.forEach((row, index) => {
    const provider = row.provider.trim()
    const model = row.model.trim()
    if (!provider) errors[`variants.${index}.provider`] = 'admin.modelGroups.error.providerRequired'
    else if (!model) errors[`variants.${index}.model`] = 'admin.modelGroups.error.modelRequired'

    const priority = parseNumericField(row.priority, 'priority')
    if (!priority.ok) errors[`variants.${index}.priority`] = 'admin.modelGroups.error.priorityRange'
    const weight = parseNumericField(row.weight, 'weight')
    if (!weight.ok) errors[`variants.${index}.weight`] = 'admin.modelGroups.error.weightRange'

    if (!provider || !model) return
    const key = modelGroupVariantKey({ provider, model })
    if (seen.has(key)) {
      // Дубль пары — не «вес», а ошибка данных: неясно, какая запись приоритетна.
      errors[`variants.${index}.provider`] = 'admin.modelGroups.error.duplicatePair'
    }
    seen.add(key)
  })

  return errors
}

/** Черновик из записи (правка существующей группы). */
export function modelGroupDraftOf(group: ModelGroupDoc): ModelGroupDraft {
  return {
    id: group.id,
    displayName: group.displayName ?? '',
    description: group.description ?? '',
    enabled: group.enabled !== false,
    strategy: group.strategy,
    // Поле показывается только если оно **есть** в записи: пустое поле означает
    // «дефолт сервера» (placeholder подсказывает значение), а не «ноль».
    variants: (group.variants ?? []).map((variant) => ({
      provider: variant.provider,
      model: variant.model,
      priority: typeof variant.priority === 'number' ? String(variant.priority) : '',
      weight: typeof variant.weight === 'number' ? String(variant.weight) : '',
    })),
  }
}

/**
 * Черновик → тело запроса.
 *
 * Пустые необязательные тексты уходят как `null` (очистка значения), пустые
 * `priority`/`weight` — не передаются вовсе (сервер применит дефолт). Дубли
 * пар не отсеиваются: их ловит {@link validateModelGroupDraft} до отправки, а
 * молчаливая «чистка» в теле скрыла бы ошибку от человека.
 */
export function modelGroupInputOf(
  draft: ModelGroupDraft,
  opts: { access?: ModelAccess | null } = {},
): ModelGroupInput {
  const variants: ModelGroupVariant[] = draft.variants.map((row) => {
    const priority = parseNumericField(row.priority, 'priority')
    const weight = parseNumericField(row.weight, 'weight')
    return {
      provider: row.provider.trim(),
      model: row.model.trim(),
      ...(priority.ok && priority.value !== undefined ? { priority: priority.value } : {}),
      ...(weight.ok && weight.value !== undefined ? { weight: weight.value } : {}),
    }
  })
  const displayName = draft.displayName.trim()
  const description = draft.description.trim()
  return {
    id: draft.id.trim(),
    displayName: displayName === '' ? null : displayName.slice(0, MODEL_GROUP_TEXT_MAX_LENGTH),
    description: description === '' ? null : description.slice(0, MODEL_GROUP_TEXT_MAX_LENGTH),
    enabled: draft.enabled,
    strategy: draft.strategy,
    variants,
    access: opts.access ?? null,
  }
}

/** Подпись группы для человека: отображаемое имя, иначе идентификатор. */
export function modelGroupTitle(group: Pick<ModelGroupDoc, 'id' | 'displayName'>): string {
  const display = (group.displayName ?? '').trim()
  return display === '' ? group.id : display
}

export const modelGroupsApi = {
  /**
   * Страница реестра балансиров (`GET /model-groups`).
   *
   * Сервер уже отфильтровал группы по ACL принципала, поэтому «ограниченная»
   * группа в списке — это группа с непустым `access` в ответе (признак показа,
   * а не отдельный запрос).
   */
  async listModelGroups(query?: ModelGroupsQuery): Promise<ModelGroupsListPage> {
    const params = new URLSearchParams()
    if (query?.limit) params.set('limit', String(query.limit))
    if (query?.offset) params.set('offset', String(query.offset))
    if (query?.projectId) params.set('project_id', query.projectId)
    const qs = params.toString()
    const data = await fetchJSON<{
      groups?: ModelGroupDoc[]
      total?: number
      offset?: number
      limit?: number
      next_offset?: number | null
    }>(`${BASE_URL}/model-groups${qs ? `?${qs}` : ''}`)
    const groups = Array.isArray(data.groups) ? data.groups : []
    return {
      groups,
      total: typeof data.total === 'number' ? data.total : groups.length,
      offset: typeof data.offset === 'number' ? data.offset : (query?.offset ?? 0),
      limit: typeof data.limit === 'number' ? data.limit : groups.length,
      next_offset: typeof data.next_offset === 'number' ? data.next_offset : null,
    }
  },

  /** Одна группа (`404 group_not_found` — исключение). */
  async getModelGroup(id: string): Promise<ModelGroupDoc> {
    const data = await fetchJSON<{ group: ModelGroupDoc }>(
      `${BASE_URL}/model-groups/${encodeURIComponent(id)}`,
    )
    return data.group
  },

  /**
   * Диагностика резолва: какие варианты живы и почему остальные нет.
   *
   * Читается по требованию (кнопка «Проверить»), а не вместе со списком: это
   * серверный обход каталога/ACL/проектных лимитов на каждую группу.
   */
  async resolveModelGroup(id: string): Promise<ModelGroupResolution> {
    const data = await fetchJSON<{ resolution?: unknown }>(
      `${BASE_URL}/model-groups/${encodeURIComponent(id)}/resolution`,
    )
    return normalizeModelGroupResolution(data.resolution)
  },

  /** Создать или полностью заменить группу (`POST`, upsert по `id`). */
  async saveModelGroup(input: ModelGroupInput): Promise<ModelGroupDoc> {
    const data = await fetchJSON<{ group: ModelGroupDoc }>(`${BASE_URL}/model-groups`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return data.group
  },

  /** Частичное обновление (`PATCH /model-groups/:id`); id из пути неизменяем. */
  async updateModelGroup(id: string, patch: Partial<Omit<ModelGroupInput, 'id'>>): Promise<ModelGroupDoc> {
    const data = await fetchJSON<{ group: ModelGroupDoc }>(
      `${BASE_URL}/model-groups/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    )
    return data.group
  },

  /** Удалить группу (`204`). */
  async deleteModelGroup(id: string): Promise<void> {
    await fetchJSON<void>(`${BASE_URL}/model-groups/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },
}
