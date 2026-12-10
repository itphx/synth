/**
 * ADR-156: модель-группа — «балансир» из нескольких пар `provider+model`.
 *
 * ## Зачем отдельная сущность, а не список в настройках сессии
 *
 * Одна логическая модель может быть доступна у нескольких провайдеров
 * (локальный Ollama и облачный шлюз, основной и резервный аккаунт, разные
 * тиры скорости). Пользователю нужна **одна строка** в селекте чата, а система
 * сама выбирает живой вариант; в истории/метриках при этом обязана остаться
 * **фактически использованная** пара — иначе стоимость и контекст посчитать
 * не из чего.
 *
 * ## Что здесь
 *
 * Только контракт и строгий разбор входных данных: доменный резолвер варианта
 * (стратегии/фильтры/деградация) живёт в ядре —
 * `packages/core/src/models/model-groups.ts`, а хранение — за портом
 * `StorageContext.modelGroups` (`DocumentRepository<ModelGroup>`, инвариант 2).
 *
 * ## Инварианты формы
 *
 * - `variants` — 1..16 **уникальных** пар `provider:model` (дубликат пары — не
 *   «вес», а ошибка данных: неясно, какую запись считать приоритетной);
 * - `strategy` — только из {@link MODEL_GROUP_STRATEGIES} (неизвестное значение
 *   отвергается на записи, а не «падает на priority»: молчаливая подмена
 *   стратегии меняет поведение балансира);
 * - `access` — та же ACL, что у модели (`ModelAccess`), с той же семантикой;
 * - `id` — slug (латиница в нижнем регистре, цифры, `-`/`_`), потому что он
 *   попадает в путь `/api/v2/model-groups/:id` и в `session.settings.modelGroup`.
 */
import type { ModelAccess } from './provider.js';
import { parseModelAccessInput } from './provider.js';

/** Стратегия выбора варианта из группы. */
export const MODEL_GROUP_STRATEGIES = ['priority', 'least_busy', 'round_robin'] as const;

/** Тип стратегии выбора. */
export type ModelGroupStrategy = (typeof MODEL_GROUP_STRATEGIES)[number];

/** Максимум вариантов в группе (форма записи и валидация). */
export const MODEL_GROUP_MAX_VARIANTS = 16;

/** Приоритет варианта по умолчанию (меньше — раньше). */
export const MODEL_GROUP_DEFAULT_PRIORITY = 0;

/** Вес варианта по умолчанию (зарезервирован для взвешенного round-robin). */
export const MODEL_GROUP_DEFAULT_WEIGHT = 1;

/** Границы приоритета варианта. */
export const MODEL_GROUP_PRIORITY_MIN = 0;
export const MODEL_GROUP_PRIORITY_MAX = 1000;

/** Границы веса варианта. */
export const MODEL_GROUP_WEIGHT_MIN = 0.01;
export const MODEL_GROUP_WEIGHT_MAX = 1000;

/** Максимальная длина идентификатора группы (slug в пути и в настройках сессии). */
export const MODEL_GROUP_ID_MAX_LENGTH = 64;

/** Максимальная длина отображаемого имени/описания группы. */
export const MODEL_GROUP_TEXT_MAX_LENGTH = 200;

/** Допустимый идентификатор группы (slug). */
const MODEL_GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Проверка, что значение — допустимая стратегия выбора. */
export function isModelGroupStrategy(value: unknown): value is ModelGroupStrategy {
  return typeof value === 'string'
    && (MODEL_GROUP_STRATEGIES as readonly string[]).includes(value);
}

/** Проверка формы идентификатора группы. */
export function isModelGroupId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MODEL_GROUP_ID_MAX_LENGTH
    && MODEL_GROUP_ID_PATTERN.test(value);
}

/**
 * Вариант группы: пара `provider+model` плюс параметры выбора.
 *
 * `priority` — порядок для стратегии `priority` (меньше — раньше; дефолт 0,
 * при равенстве работает порядок в массиве). `weight` — зарезервирован под
 * взвешенное распределение (`round_robin` сейчас равномерный): поле хранится,
 * чтобы контракт не менялся при включении весов.
 */
export interface ModelGroupVariant {
  /** Имя провайдера в каталоге инстанса (`ProviderConfig.name`). */
  provider: string;
  /** Имя модели в каталоге (`ModelConfig.name`), а не отображаемое. */
  model: string;
  /** Приоритет (меньше — раньше); не задан — {@link MODEL_GROUP_DEFAULT_PRIORITY}. */
  priority?: number;
  /** Вес (зарезервирован под взвешенный выбор); не задан — 1. */
  weight?: number;
}

/**
 * Модель-группа: одна логическая модель из нескольких пар провайдер+модель.
 *
 * Хранится как JSON-документ под ключом `id` (`{dataDir}/model-groups/<id>.json`
 * либо `documents(kind='model-group')` в PostgreSQL).
 */
export interface ModelGroup {
  /** Slug-идентификатор (см. {@link isModelGroupId}). */
  id: string;
  /** Отображаемое имя в селекте чата; пусто — `id`. */
  displayName?: string;
  description?: string;
  /** Выключенная группа не выбирается и не резолвится (fail-closed). */
  enabled: boolean;
  /** Пары-варианты: 1..{@link MODEL_GROUP_MAX_VARIANTS}, уникальные. */
  variants: ModelGroupVariant[];
  /** Стратегия выбора варианта. */
  strategy: ModelGroupStrategy;
  /**
   * ACL группы: кому она доступна (та же семантика, что у `ModelConfig.access`,
   * единый резолвер — `canUseModel`). Не задана — доступна всем.
   */
  access?: ModelAccess;
  createdAt?: string;
  updatedAt?: string;
}

/** Результат строгого разбора записи группы. */
export type ModelGroupInputResult =
  | { ok: true; group: ModelGroup }
  | { ok: false; message: string; field?: string };

/** Непустая строка (trim) или `null`. */
function requiredString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** Необязательная строка: `null`/`''` — очистить, `undefined` — не передано. */
function optionalTextInput(
  raw: unknown,
  existing: string | undefined,
  field: string,
): { ok: true; value: string | undefined } | { ok: false; message: string; field: string } {
  if (raw === undefined) return { ok: true, value: existing };
  if (raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, message: `${field} должен быть строкой`, field };
  const trimmed = raw.trim().slice(0, MODEL_GROUP_TEXT_MAX_LENGTH);
  return { ok: true, value: trimmed === '' ? undefined : trimmed };
}

/** Разбор одного варианта; `null` — вариант непригоден. */
export function parseModelGroupVariant(raw: unknown): ModelGroupVariant | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const provider = requiredString(source.provider);
  const model = requiredString(source.model);
  if (!provider || !model) return null;

  const variant: ModelGroupVariant = { provider, model };

  if (source.priority !== undefined && source.priority !== null) {
    const priority = source.priority;
    if (typeof priority !== 'number' || !Number.isFinite(priority)) return null;
    const normalized = Math.round(priority);
    if (normalized < MODEL_GROUP_PRIORITY_MIN || normalized > MODEL_GROUP_PRIORITY_MAX) return null;
    variant.priority = normalized;
  }
  if (source.weight !== undefined && source.weight !== null) {
    const weight = source.weight;
    if (typeof weight !== 'number' || !Number.isFinite(weight)) return null;
    if (weight < MODEL_GROUP_WEIGHT_MIN || weight > MODEL_GROUP_WEIGHT_MAX) return null;
    variant.weight = weight;
  }
  return variant;
}

/** Ключ пары — для проверки уникальности и сравнения «та же физическая модель». */
export function modelGroupVariantKey(variant: Pick<ModelGroupVariant, 'provider' | 'model'>): string {
  return `${variant.provider}:${variant.model}`;
}

/**
 * Строгий разбор тела записи группы (`POST /api/v2/model-groups`,
 * `PATCH /api/v2/model-groups/:id`).
 *
 * `existing` задан — частичное обновление (как у моделей): не переданное поле
 * сохраняется, `null` у необязательного текста — очистка. `idFromUrl` задан —
 * идентификатор берётся из пути и не может быть переименован телом (иначе
 * `PATCH` создавал бы «переезд» документа, а ссылки сессий висли бы).
 *
 * Валидация **формы** здесь; существование пар в каталоге, ACL и ID-политику
 * проверяет фабрика роутов (у неё есть каталог) — резолвер варианта в ядре
 * дополнительно отбрасывает мёртвые пары, поэтому неполный каталог не ломает
 * ход.
 */
export function parseModelGroupInput(
  raw: unknown,
  existing?: ModelGroup,
  opts: { idFromUrl?: string } = {},
): ModelGroupInputResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Тело запроса должно быть объектом', field: 'body' };
  }
  const body = raw as Record<string, unknown>;

  const idRaw = opts.idFromUrl ?? body.id;
  const id = requiredString(idRaw);
  if (!id) return { ok: false, message: 'id обязателен', field: 'id' };
  if (opts.idFromUrl !== undefined) {
    // id из пути неизменяем: тело с другим id иначе молча теряло бы правку
    // (клиент думал бы, что переименовал запись).
    const bodyId = requiredString(body.id);
    if (bodyId && bodyId !== opts.idFromUrl) {
      return { ok: false, message: 'id нельзя изменить', field: 'id' };
    }
  }
  if (!isModelGroupId(id)) {
    return {
      ok: false,
      field: 'id',
      message: `id должен быть slug: латиница в нижнем регистре, цифры, «-»/«_», до ${MODEL_GROUP_ID_MAX_LENGTH} символов`,
    };
  }
  if (existing && existing.id !== id) {
    return { ok: false, message: 'id нельзя изменить', field: 'id' };
  }

  const variantsRaw = body.variants === undefined ? existing?.variants : body.variants;
  if (!Array.isArray(variantsRaw)) {
    return { ok: false, message: 'variants должен быть массивом пар provider+model', field: 'variants' };
  }
  if (variantsRaw.length === 0) {
    return { ok: false, message: 'Нужен хотя бы один вариант', field: 'variants' };
  }
  if (variantsRaw.length > MODEL_GROUP_MAX_VARIANTS) {
    return {
      ok: false,
      field: 'variants',
      message: `Не больше ${MODEL_GROUP_MAX_VARIANTS} вариантов в группе`,
    };
  }
  const variants: ModelGroupVariant[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < variantsRaw.length; index += 1) {
    const parsed = parseModelGroupVariant(variantsRaw[index]);
    if (!parsed) {
      return {
        ok: false,
        field: 'variants',
        message: `Вариант #${index + 1}: нужны непустые provider и model, корректные priority/weight`,
      };
    }
    const key = modelGroupVariantKey(parsed);
    if (seen.has(key)) {
      return {
        ok: false,
        field: 'variants',
        message: `Пара ${parsed.provider}/${parsed.model} указана дважды`,
      };
    }
    seen.add(key);
    variants.push(parsed);
  }

  const strategyRaw = body.strategy === undefined ? existing?.strategy : body.strategy;
  if (!isModelGroupStrategy(strategyRaw)) {
    return {
      ok: false,
      field: 'strategy',
      message: `strategy должен быть одним из: ${MODEL_GROUP_STRATEGIES.join(', ')}`,
    };
  }

  const enabledRaw = body.enabled === undefined ? existing?.enabled : body.enabled;
  if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
    return { ok: false, message: 'enabled должен быть boolean', field: 'enabled' };
  }

  const displayNameRaw = body.displayName === undefined ? body.display_name : body.displayName;
  const displayName = optionalTextInput(displayNameRaw, existing?.displayName, 'displayName');
  if (!displayName.ok) return displayName;
  const description = optionalTextInput(body.description, existing?.description, 'description');
  if (!description.ok) return description;

  // ACL — тот же строгий разбор, что у моделей (`access: null` — снять ограничение).
  let access: ModelAccess | undefined = existing?.access;
  if ('access' in body) {
    const parsed = parseModelAccessInput(body.access, existing?.access);
    if (!parsed.ok) {
      return { ok: false, message: 'access: неизвестное значение', field: 'access' };
    }
    access = parsed.value;
  }

  const group: ModelGroup = {
    id,
    enabled: enabledRaw ?? true,
    variants,
    strategy: strategyRaw,
    ...(displayName.value ? { displayName: displayName.value } : {}),
    ...(description.value ? { description: description.value } : {}),
    ...(access ? { access } : {}),
    ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
  };
  return { ok: true, group };
}
