import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { JsonStoreLike } from '../../storage/json-store.js';
import type { AgentDefinition, ModelConfig, ProviderConfig, ContextSource, AttachmentModality, ModelAccess, ProjectLlmSettings } from '@itphx/synth-shared';
import type { DefaultModelPair } from '../../storage/runtime-settings.js';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import { removedModelRecord, type RemovedModelRecord } from '../../storage/model-removals.js';
import { hasPriceInput, lookupContextWindow, nowISO, parseCurrencyInput, parseModelAccessInput, parseModelCompatibilityInput } from '@itphx/synth-shared';
// ACL моделей: единый резолвер доступа (роли/пользователи/группы) — тот же, что
// у приёма промпта, WS-канала, тула `task` и движка.
import { filterModelsByAccess, type ModelAccessPrincipal } from '../../models/model-access.js';
// п.13: проектный allowlist моделей — тот же резолвер, что у HTTP-границы сессий
// и шага подготовки хода (`isModelAllowedInProject`).
import { loadProjectConstraints } from '../../models/project-llm.js';
import { ProviderFactory } from '../../providers/index.js';
import type { ModelCatalogErrorKind, ModelCatalogResult, BaseProvider } from '../../providers/base.js';
import type { ModelsChangedHook } from '../../events/models-events.js';
// PROP-145 (шаг 3b): код ошибки резолвера ключа (без значений).
import { providerApiKeyErrorCode } from '../../security/provider-api-key.js';
import { paginate } from '../pagination.js';
// ADR-052: проектная проекция service-key — тот же шов, что у сессий/ФС/проектов.
import { checkServiceProjectProjection } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Ценовые поля, пришедшие от провайдера (B1 уже отфильтровал non-token тарифы). */
interface ApiPriceFields {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
}

/** Есть ли у модели хоть одна заданная цена. */
function hasAnyPrice(model: ModelConfig): boolean {
  return model.inputPrice !== undefined
    || model.outputPrice !== undefined
    || model.cacheReadPrice !== undefined
    || model.cacheWritePrice !== undefined;
}

/** Пары snake_case/camelCase для ценовых полей модели. */
const PRICE_FIELDS = [
  ['input_price', 'inputPrice'],
  ['output_price', 'outputPrice'],
  ['cache_read_price', 'cacheReadPrice'],
  ['cache_write_price', 'cacheWritePrice'],
] as const;

/**
 * Значение ценового поля из body с явным null-контрактом:
 * - поле не передано → сохранить existing;
 * - `null` → очистить (undefined);
 * - значение → записать.
 *
 * UI очищает поле ввода, отправляя `null`; `undefined` в JSON исчезает и
 * раньше оставлял старую цену (баг «очистка не сбрасывает цену»).
 */
function resolvePriceField(
  body: Record<string, unknown>,
  snake: string,
  camel: string,
  existing: number | undefined,
): number | undefined {
  const key = snake in body ? snake : (camel in body ? camel : null);
  if (!key) return existing;
  const raw = body[key];
  if (raw === null) return undefined;
  if (raw === undefined) return existing;
  return raw as number;
}

/** Есть ли в body хотя бы одно непустое ценовое значение (ручной ввод). */
function hasConcretePriceInput(body: Record<string, unknown>): boolean {
  return PRICE_FIELDS.some(([snake, camel]) => {
    const key = snake in body ? snake : (camel in body ? camel : null);
    if (!key) return false;
    const raw = body[key];
    return raw !== null && raw !== undefined;
  });
}

/**
 * Считаются ли цены модели ручными. Явная пометка `priceSource === 'manual'`,
 * либо старые записи без `priceSource`, но с ценами (введены вручную до
 * появления поля) — их нельзя терять при синхронизации.
 */
function isManualPriceSource(model: ModelConfig): boolean {
  return model.priceSource === 'manual' || (model.priceSource === undefined && hasAnyPrice(model));
}

/** Токенные цены от провайдера, если они есть; иначе undefined. */
function collectApiPrices(model: ApiPriceFields): ApiPriceFields | undefined {
  if (
    model.inputPrice === undefined
    && model.outputPrice === undefined
    && model.cacheReadPrice === undefined
    && model.cacheWritePrice === undefined
  ) {
    return undefined;
  }
  return {
    inputPrice: model.inputPrice,
    outputPrice: model.outputPrice,
    cacheReadPrice: model.cacheReadPrice,
    cacheWritePrice: model.cacheWritePrice,
  };
}

/** Известные модальности вложения (ADR-115). */
const ATTACHMENT_MODALITIES: readonly AttachmentModality[] = ['text', 'image', 'pdf', 'audio', 'video'];

/**
 * ADR-115: модальности из тела запроса модели (ручной override).
 *
 * - поле не передано → сохранить существующее значение;
 * - `null` → сбросить (модальности модели снова неизвестны — вложения не фильтруются);
 * - массив → отфильтровать до известных значений и дедуплицировать.
 */
function resolveModalitiesInput(
  raw: unknown,
  existing?: AttachmentModality[],
): AttachmentModality[] | undefined {
  if (raw === null) return undefined;
  if (raw === undefined) return existing;
  if (!Array.isArray(raw)) return existing;

  const result: AttachmentModality[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim().toLowerCase() as AttachmentModality;
    if (!ATTACHMENT_MODALITIES.includes(value) || result.includes(value)) continue;
    result.push(value);
  }
  return result.length > 0 ? result : undefined;
}

/** Совпадают ли наборы модальностей (порядок не важен). */
function sameModalities(
  a: readonly AttachmentModality[] | undefined,
  b: readonly AttachmentModality[] | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((modality) => set.has(modality));
}

/**
 * ADR-115: PDF для Anthropic-совместимого каталога.
 *
 * Каталог RouterAI не перечисляет `file` у части мультимодальных моделей
 * Anthropic-эндпоинта (`input_modalities: ['text','image','video']`), хотя PDF
 * принимается блоком `document` — проверено живым запросом на
 * `minimax/minimax-m3.1-flash`. Поэтому `pdf` добавляется к модальностям
 * каталога, когда провайдер — Anthropic-типа, а модель мультимодальна
 * (`image`/`video`). Текстовой модели (`['text']`) `pdf` не приписывается:
 * провайдер кодирует всё переданное, и лишняя модальность открыла бы отправку
 * документа в модель, которая его не читает. Ручной override не трогается —
 * правило применяется только к тому, что сообщил каталог.
 */
function withAnthropicPdf(
  modalities: AttachmentModality[] | undefined,
  providerType: string,
): AttachmentModality[] | undefined {
  if (!modalities || providerType !== 'anthropic') return modalities;
  if (!modalities.includes('image') && !modalities.includes('video')) return modalities;
  if (modalities.includes('pdf')) return modalities;
  return [...modalities, 'pdf'];
}

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно, как в dictionaries.ts). */
export interface ModelRoutesAuth {
  requireAuth: Middleware;
}

/** Максимальная длина отображаемого имени модели (`displayName`). */
const MAX_MODEL_DISPLAY_NAME = 120;

/**
 * Разбор `display_name`/`displayName` (отображаемое имя модели).
 *
 * - поле не передано → сохранить existing;
 * - `null`/пустая строка → сброс (подпись снова `name`);
 * - строка → trim, длина ≤ 120; иное — ошибка (`400 VALIDATION_ERROR`).
 *
 * `name` не трогается: это идентификатор модели у провайдера и он уходит на
 * провод — «переименовать для человека» можно только этим полем.
 */
function resolveDisplayNameInput(
  raw: unknown,
  existing: string | undefined,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: existing };
  if (raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: undefined };
  if (trimmed.length > MAX_MODEL_DISPLAY_NAME) return { ok: false };
  return { ok: true, value: trimmed };
}

/** Снимок источников ссылок на модели: читается один раз на пачку проверок. */
interface ModelRefsSnapshot {
  agents: AgentDefinition[];
  providers: ProviderConfig[];
  defaultPair: DefaultModelPair | null;
}

/** Прочитать источники ссылок (агенты, провайдеры, дефолт инстанса) один раз. */
async function loadModelRefsSnapshot(deps: {
  agentStore?: DocumentRepository<AgentDefinition>;
  providerStore: JsonStoreLike<ProviderConfig>;
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
}): Promise<ModelRefsSnapshot> {
  return {
    agents: deps.agentStore ? await deps.agentStore.list() : [],
    providers: await deps.providerStore.list(),
    defaultPair: deps.getDefaultModel ? await deps.getDefaultModel() : null,
  };
}

/**
 * Ссылки на модель по готовому снимку (без чтения хранилищ).
 *
 * Агент без явного `provider` ссылается на модель по имени — он тоже считается
 * ссылкой: в `process-setup` такая модель берётся с провайдером сессии/сообщения.
 */
function modelRefsFromSnapshot(model: ModelConfig, snapshot: ModelRefsSnapshot): ModelRef[] {
  const refs: ModelRef[] = [];

  for (const agent of snapshot.agents) {
    if (agent.model !== model.name) continue;
    if (agent.provider !== undefined && agent.provider !== model.provider) continue;
    refs.push({ kind: 'agent', id: agent.id });
  }

  for (const provider of snapshot.providers) {
    if (provider.name === model.provider && provider.defaultModel === model.name) {
      refs.push({ kind: 'provider-default', id: provider.name });
    }
  }

  const defaultPair = snapshot.defaultPair;
  if (defaultPair && defaultPair.provider === model.provider && defaultPair.model === model.name) {
    refs.push({ kind: 'instance-default', id: `${model.provider}/${model.name}` });
  }

  return refs;
}

/**
 * Собрать ссылки на удаляемую модель: агенты (`model` + `provider`), дефолт
 * провайдера (`ProviderConfig.defaultModel`), runtime-дефолт инстанса.
 */
async function collectModelRefs(
  model: ModelConfig,
  deps: {
    agentStore?: DocumentRepository<AgentDefinition>;
    providerStore: JsonStoreLike<ProviderConfig>;
    getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
  },
): Promise<ModelRef[]> {
  return modelRefsFromSnapshot(model, await loadModelRefsSnapshot(deps));
}

/**
 * Очистить ссылки на модель (`DELETE /models/:id?force=1`).
 *
 * Агент: `model`/`provider` убираются из определения (авто-режим — agent не
 * закреплён за парой); провайдер: `defaultModel` удаляется; дефолт инстанса
 * очищается через опцию фабрики (`clearDefaultModel`).
 */
async function clearModelRefs(
  model: ModelConfig,
  refs: readonly ModelRef[],
  deps: {
    agentStore?: DocumentRepository<AgentDefinition>;
    providerStore: JsonStoreLike<ProviderConfig>;
    providerCache?: Map<string, ProviderConfig>;
    clearDefaultModel?: () => void | Promise<void>;
  },
): Promise<void> {
  for (const ref of refs) {
    if (ref.kind === 'agent') {
      if (!deps.agentStore) continue;
      const agent = await deps.agentStore.load(ref.id);
      if (!agent) continue;
      const next: AgentDefinition = { ...agent };
      delete next.model;
      delete next.provider;
      await deps.agentStore.save(agent.id, next);
      continue;
    }
    if (ref.kind === 'provider-default') {
      const provider = await deps.providerStore.load(ref.id);
      if (!provider) continue;
      const next: ProviderConfig = { ...provider };
      delete next.defaultModel;
      await deps.providerStore.save(next.name, next);
      deps.providerCache?.set(next.name, next);
      continue;
    }
    await deps.clearDefaultModel?.();
  }
  // Модель, которую только что убрали из ссылок, в сообщении не нужна: инфа
  // только в журнале вызова нет целей и секретов (инвариант 13).
  void model;
}

/**
 * DTO модели для списка **и** ответов `POST /`/`PATCH /:id`: одна форма, иначе
 * клиент видит разные наборы полей на разных путях.
 */
function serializeModelDto(
  m: ModelConfig,
  provider: ProviderConfig | undefined,
  defaultPair: DefaultModelPair | null,
): Record<string, unknown> {
  return {
    id: m.id,
    name: m.name,
    /**
     * Отображаемое имя (подпись в UI); не задано — используется `name`.
     * `name` — идентификатор модели у провайдера, он уходит на провод.
     */
    ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
    /**
     * Откуда запись появилась: `catalog` — синхронизация с провайдером,
     * `manual` — создана руками (синхронизация такие не удаляет). Поля нет —
     * legacy-запись, трактуется как `catalog`.
     */
    ...(m.origin ? { origin: m.origin } : {}),
    provider: m.provider,
    description: m.description,
    enabled: m.enabled,
    isDefault: defaultPair
      ? m.provider === defaultPair.provider && m.name === defaultPair.model
      : (m.isDefault || provider?.defaultModel === m.name),
    /**
     * Провайдера модели нет в каталоге: модель осталась после удаления
     * провайдера вручную/снаружи. Такая запись видна (иначе её нельзя удалить),
     * но в селекте модели и в чате она непригодна.
     */
    ...(provider ? {} : { orphaned: true }),
    contextWindow: m.contextWindow,
    contextSource: m.contextSource || 'unknown',
    maxOutputTokens: m.maxOutputTokens,
    inputPrice: m.inputPrice,
    outputPrice: m.outputPrice,
    cacheReadPrice: m.cacheReadPrice,
    cacheWritePrice: m.cacheWritePrice,
    priceSource: m.priceSource,
    currency: m.currency,
    /**
     * ADR-115: модальности входа модели (какие вложения она принимает).
     * Только из конфига модели: каталог провайдера (`POST /models/fetch`)
     * либо ручной override (`POST /models`). Не заданы — поля нет:
     * «модальности неизвестны», ограничение не применяется (справочника
     * модальностей в ядре нет — решение 2026-10-27).
     */
    ...(m.modalities && m.modalities.length > 0 ? { modalities: m.modalities } : {}),
    /**
     * Thinking-модели DeepSeek: провайдер требует `reasoning_content` у
     * assistant-сообщений. Не задано — автоопределение по
     * провайдеру/имени модели (см. `ModelConfig.requiresReasoning`).
     */
    ...(m.requiresReasoning !== undefined ? { requiresReasoning: m.requiresReasoning } : {}),
    /** Особенности протокола модели (перекрывают провайдерские). */
    ...(m.compatibility ? { compatibility: m.compatibility } : {}),
    /**
     * ACL модели (кому доступна). Поля нет — ограничения нет (модель доступна
     * всем). Список (`GET /models`) уже отфильтрован по принципалу запроса:
     * недоступная модель в выдачу не попадает, но в админке ACL виден как есть.
     */
    ...(m.access ? { access: m.access } : {}),
  };
}

/** Поле `displayName` из тела (snake_case приоритетнее camelCase, как у остальных алиасов). */
function displayNameField(body: Record<string, unknown>): unknown {
  if ('display_name' in body) return body.display_name;
  if ('displayName' in body) return body.displayName;
  return undefined;
}

/**
 * Каталог моделей провайдера вместе с причиной неудачи.
 *
 * `listModelsChecked` — контракт `BaseProvider` (его реализуют провайдеры с
 * собственным эндпоинтом каталога). Реализации вне базового класса (моки в
 * тестах, внешние адаптеры) могут иметь только прежний `listModelsDetailed` —
 * тогда каталог читается, причины нет.
 */
async function loadCatalog(instance: BaseProvider): Promise<ModelCatalogResult> {
  const checked = (instance as Partial<Pick<BaseProvider, 'listModelsChecked'>>).listModelsChecked;
  if (typeof checked === 'function') return await checked.call(instance);
  return { models: await instance.listModelsDetailed() };
}

/** Ссылка на удаляемую модель из другого ресурса. */
export interface ModelRef {
  /** `agent` — модель агента, `provider-default` — дефолт провайдера, `instance-default` — дефолт инстанса. */
  kind: 'agent' | 'provider-default' | 'instance-default';
  /** id агента / имя провайдера / пара `provider/model`. */
  id: string;
}

/**
 * Элемент `error_details` синхронизации каталога: машинный вид ошибки
 * провайдера (`errors[]` остаётся строковым — обратная совместимость UI).
 */
export interface ModelFetchError {
  provider: string;
  kind: ModelCatalogErrorKind | 'key_unavailable' | 'provider_error';
  status?: number;
  message: string;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface ModelRouteMessages {
  idRequired: (c: Context) => string;
  modelNotFound: (c: Context) => string;
  fetchError: (c: Context) => string;
  /**
   * `?id=` не передан или пуст (`PATCH|DELETE /models?id=`). Отдельное сообщение,
   * а не `idRequired`: клиенту нужно увидеть **форму** адреса — иначе он снова
   * положит id в путь и получит 404 прокси вместо ответа приложения.
   */
  idQueryRequired: (c: Context) => string;
}

export interface ModelRoutesOptions {
  /** Виртуальные модели (например, remote-модели через LLM Proxy) — добавляются к store-моделям. */
  extraModels?: ModelConfig[] | (() => ModelConfig[]);
  /** Виртуальные провайдеры (например, remote-зеркала серверных провайдеров) — для группировки extraModels. */
  extraProviders?: ProviderConfig[] | (() => ProviderConfig[]);
  /** Показывать только extraModels (политика «все LLM — через remote»). */
  onlyRemoteModels?: boolean | (() => boolean);
  /** Guard для POST / и DELETE /:id (backend — requireAdmin, core — requireAuth). */
  writeGuard?: Middleware;
  /** Guard для POST /fetch (backend — requireAdmin, core — requireAuth). */
  fetchGuard?: Middleware;
  /** Доп. middleware для POST /fetch (например, rate limiter), в порядке применения. */
  fetchMiddleware?: Middleware[];
  /** Кеш провайдеров: нужен для set_as_default (обновление provider.defaultModel). */
  providerCache?: Map<string, ProviderConfig>;
  /**
   * PROP-145 (шаг 3b): резолвер API-ключа провайдера (`POST /fetch` ходит в API
   * провайдера за каталогом моделей). Не задан — берётся legacy `provider.apiKey`.
   */
  resolveApiKey?: (provider: ProviderConfig) => Promise<{ value: string; source: string }>;
  /** Поддержать `set_as_default` в POST / (core и backend; в core включено с явной runtime-парой). */
  supportSetAsDefault?: boolean;
  /**
   * Модель по умолчанию инстанса (явная пара provider+model). Задана —
   * `isDefault` в GET `/` вычисляется только по ней; не задана — legacy-поведение
   * (`ModelConfig.isDefault` / `provider.defaultModel`), чтобы не ломать
   * существующие инсталляции.
   */
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
  /** Записать модель по умолчанию (POST `/` с `set_as_default: true`). */
  setDefaultModel?: (pair: DefaultModelPair) => void | Promise<void>;
  /** Сбросить runtime-модель по умолчанию инстанса (брутальное удаление с `force`). */
  clearDefaultModel?: () => void | Promise<void>;
  /**
   * Реестр агентов (`StorageContext.agents`) — проверка ссылок перед удалением
   * модели (`AgentDefinition.model`/`provider`) и их очистка с `?force=1`.
   */
  agentStore?: DocumentRepository<AgentDefinition>;
  /**
   * Tombstone удалённых моделей (`StorageContext.modelRemovals`): `POST /fetch`
   * не воссоздаёт удалённые вручную модели, явный `POST /` его снимает.
   */
  removals?: DocumentRepository<RemovedModelRecord>;
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<ModelRouteMessages>;
  /**
   * Каталог провайдеров/моделей изменился — вызывается **после** успешной
   * записи (`POST /` — `save`/`default`, `DELETE /:id` — `delete`,
   * `POST /fetch` — `fetch`, если каталог действительно записан). Точка сборки
   * прокидывает сюда `modelsChangedPublisher(eventBus)` (`models.updated` в
   * инстансный канал шины): селект модели в чате и админ-панели перечитывают
   * каталог без перезагрузки страницы. Не задано — событий нет (тесты,
   * сторонние потребители).
   */
  onModelsChanged?: ModelsChangedHook;
  /**
   * Принципал запроса для ACL моделей (`ModelConfig.access`): `GET /` отдаёт
   * только доступные ему модели (`total`/`next_offset` — **после** фильтра).
   *
   * Принципал берётся **здесь**, а не в обработчике: правило доступа к ресурсу
   * живёт на границе (инвариант 16), обработчик лишь спрашивает готовый
   * принципал. Не задано — фильтра нет (поведение прежних версий: тесты,
   * сторонние потребители фабрики).
   */
  getPrincipal?: (
    c: Context,
  ) => ModelAccessPrincipal | null | undefined | Promise<ModelAccessPrincipal | null | undefined>;
  /**
   * п.13: проектные ограничения моделей (`project.llm.allowedModels`).
   *
   * Задана — `GET /?project_id=<id>` отдаёт **пересечение** каталога (с учётом
   * ACL) с allowlist проекта: пользователь не должен видеть в селекте модели,
   * которую проект всё равно запретит (`403 MODEL_FORBIDDEN` на создании
   * сессии). Фильтр стоит до остальных фильтров и пагинации — `total` и
   * `next_offset` считаются после него.
   *
   * Без `project_id` (или без этой опции) поведение прежнее. Чтения записи
   * проекта отдельно не требуют: проекция — подмножество уже видимого каталога.
   * Не задана — фильтра нет (тесты, сторонние потребители фабрики).
   */
  getProjectLlm?: (
    projectId: string,
  ) => ProjectLlmSettings | null | undefined | Promise<ProjectLlmSettings | null | undefined>;
}

const DEFAULT_MESSAGES: ModelRouteMessages = {
  idRequired: () => 'ID обязателен',
  modelNotFound: () => 'Модель не найдена',
  fetchError: () => 'Ошибка',
  idQueryRequired: () => 'id модели обязателен: ?id=<provider/model>',
};

/** Гибрид подключается в рантайме — опции могут быть геттерами текущего состояния. */
function resolveOpt<T>(value: T | (() => T) | undefined, fallback: T): T {
  if (typeof value === 'function') return (value as () => T)();
  return value ?? fallback;
}

/**
 * Найти запись модели по id из URL/тела, даже если ключ порта не совпадает с
 * `value.id`.
 *
 * `GET /models` отдаёт `value.id`, поэтому клиент шлёт именно его. Но в данных
 * встречаются legacy-записи, у которых ключ другой (`models/clef-flash.json`
 * при `id: 'owu-systemone/clef-flash'`): `load(id)` по ключу промахивался, и
 * `PATCH`/`DELETE` отвечали `404 NOT_FOUND` на существующую модель — в UI это
 * выглядело как «удаление ничего не делает».
 *
 * Обычный путь — одно чтение по ключу; перебор с ключами (`listEntries`) —
 * только на промахе. Совпадений несколько — неоднозначность: `null` (прежний
 * `404`), угадывать, какую из записей править, нельзя.
 */
async function loadModelByAnyKey(
  store: JsonStoreLike<ModelConfig>,
  id: string,
): Promise<{ key: string; model: ModelConfig } | null> {
  const direct = await store.load(id);
  if (direct) return { key: id, model: direct };
  // Хранилище без перечисления ключей: запись под чужим ключом не адресуема.
  const entries = await store.listEntries?.();
  if (!entries) return null;
  const matches = entries.filter((entry) => entry.value.id === id);
  if (matches.length !== 1) return null;
  const [match] = matches;
  return { key: match!.key, model: match!.value };
}

/** Размер страницы по умолчанию (`GET /models?limit=`). */
const DEFAULT_MODELS_LIMIT = 100;

/** Верхняя граница размера страницы (`GET /models?limit=`). */
const MAX_MODELS_LIMIT = 500;

/** Максимум записей в одном `POST /models/bulk` (инвариант атомарности). */
const MAX_BULK_MODELS = 200;

/** Сколько id удалённых моделей отдаётся в `removed_ids` (ответ не растёт с каталогом). */
const MAX_REMOVED_IDS_REPORT = 50;

/**
 * Разбор целочисленного query-параметра страницы.
 * Нечисло/дробное/вне границ → `null` (роут отвечает `400 VALIDATION_ERROR`).
 */
function parsePageInt(raw: string | undefined, fallback: number, min: number, max: number): number | null {
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw.trim())) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/** Результат применения патча к записи модели. */
type ModelPatchResult =
  | { ok: true; model: ModelConfig }
  | { ok: false; message: string };

/**
 * Стабильная сериализация записи модели для сравнения «было → стало»
 * (`POST /models/bulk`): порядок ключей не важен, `undefined` не сериализуется.
 * Сравнивать полные записи нужно, потому что патч применяется к разным
 * `existing` — «изменилось ли что-то» зависит от конкретной записи.
 */
function stableModelJson(model: ModelConfig): string {
  const entries = Object.entries(model)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/**
 * Положительное конечное число (окно контекста, лимит выходных токенов).
 *
 * `0` — не «ноль токенов», а «неизвестно»: так писал `POST /models/fetch`, когда
 * каталог окна не сообщал. Такое значение невалидно как значение поля, но и
 * ломать правку соседних полей не должно (см. `applyModelPatch`).
 */
function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Применение тела частичного обновления модели (общий код `PATCH /models/:id` и
 * `POST /models/bulk`: у батча набор полей тот же — иначе «массовое
 * редактирование» и точечная правка расходились бы).
 *
 * Мутации не делает: возвращает готовую запись либо причину отказа — поэтому
 * батч может сначала провалидировать **все** записи и только потом писать.
 */
function applyModelPatch(existing: ModelConfig, body: Record<string, unknown>): ModelPatchResult {
  // Отображаемое имя: `null`/пустая строка — сброс, строка — trim,
  // длина ≤ 120 (иначе 400).
  const parsedDisplayName = resolveDisplayNameInput(displayNameField(body), existing.displayName);
  if (!parsedDisplayName.ok) {
    return {
      ok: false,
      message: `display_name должен быть строкой не длиннее ${MAX_MODEL_DISPLAY_NAME} символов`,
    };
  }

  // `currency`: не передано — оставить; `null`/пусто — сброс на дефолт провайдера.
  const currencyRaw = 'currency' in body ? body.currency : undefined;
  const resolvedCurrency = parseCurrencyInput(currencyRaw, existing.currency);
  if (!resolvedCurrency.ok) {
    return { ok: false, message: 'currency должен быть одним из: RUB, USD, CNY' };
  }

  const inputPrice = resolvePriceField(body, 'input_price', 'inputPrice', existing.inputPrice);
  const outputPrice = resolvePriceField(body, 'output_price', 'outputPrice', existing.outputPrice);
  const cacheReadPrice = resolvePriceField(body, 'cache_read_price', 'cacheReadPrice', existing.cacheReadPrice);
  const cacheWritePrice = resolvePriceField(body, 'cache_write_price', 'cacheWritePrice', existing.cacheWritePrice);
  const hasAnyPriceValue = inputPrice !== undefined
    || outputPrice !== undefined
    || cacheReadPrice !== undefined
    || cacheWritePrice !== undefined;
  // Тот же контракт источника цены, что у `POST`: ручной ввод — `manual`,
  // очистка всех цен — сброс источника.
  const explicitSource = 'price_source' in body ? body.price_source : ('priceSource' in body ? body.priceSource : undefined);
  const priceSource: ModelConfig['priceSource'] = explicitSource !== undefined
    ? (explicitSource === null ? undefined : explicitSource as ModelConfig['priceSource'])
    : (hasPriceInput(body) && !hasAnyPriceValue)
      ? undefined
      : (hasConcretePriceInput(body) ? 'manual' : existing.priceSource);

  // Модальности: `null` — сброс, массив — замена (фильтр известных значений).
  const modalities = resolveModalitiesInput(body.modalities, existing.modalities);

  // Совместимость: объект — замена целиком, `null` — сброс, не передано — без изменений.
  const parsedCompatibility = parseModelCompatibilityInput(body.compatibility, existing.compatibility);
  if (!parsedCompatibility.ok) {
    return { ok: false, message: parsedCompatibility.reason };
  }
  let compatibility = parsedCompatibility.value;

  // ACL модели (кому доступна): `null` — снять ограничение, объект — замена
  // целиком, не передано — без изменений. Опечатка в списке ролей/полей — 400.
  const parsedAccess = parseModelAccessInput(body.access, existing.access);
  if (!parsedAccess.ok) {
    return { ok: false, message: parsedAccess.reason };
  }
  const access: ModelAccess | undefined = parsedAccess.value;

  // `requires_reasoning`: `null` — сброс обоих (shorthand и
  // `compatibility.requireReasoning`), boolean — значение, иное — 400.
  const reasoningField = 'requires_reasoning' in body ? 'requires_reasoning' : ('requiresReasoning' in body ? 'requiresReasoning' : null);
  let requiresReasoning = existing.requiresReasoning;
  if (reasoningField) {
    const raw = body[reasoningField];
    if (raw === null) {
      requiresReasoning = undefined;
      if (compatibility?.requireReasoning !== undefined) {
        const rest: typeof compatibility = { ...compatibility };
        delete rest.requireReasoning;
        compatibility = Object.keys(rest).length > 0 ? rest : undefined;
      }
    } else if (typeof raw === 'boolean') {
      requiresReasoning = raw;
    } else {
      return { ok: false, message: 'requires_reasoning должен быть boolean или null' };
    }
  }

  // contextWindow/maxOutputTokens: `null` — сброс, целое > 0 — значение.
  // `windowProvided` — окно пришло **в этом** запросе: только тогда PATCH имеет
  // право трогать `contextSource` (см. сборку `model` ниже).
  const windowProvided = 'context_window' in body || 'contextWindow' in body;
  const rawContextWindow: unknown = 'context_window' in body
    ? (body.context_window ?? undefined)
    : ('contextWindow' in body ? (body.contextWindow ?? undefined) : undefined);
  // Валидируется **только присланное**: перенесённое из записи значение не
  // пере-проверяется. Иначе запись с `contextWindow: 0` (так писал
  // `POST /models/fetch`, когда окно неизвестно) отвечала `400` на любой PATCH —
  // даже на правку одного `displayName` (683 записи из 1743 на данных инстанса).
  if (windowProvided && rawContextWindow !== undefined && !isPositiveNumber(rawContextWindow)) {
    return { ok: false, message: 'context_window должен быть целым > 0 или null' };
  }
  // Унаследованное невалидное (`0`, мусор) нормализуется в `undefined`: в
  // результирующей записи поля не будет — запись чинится лениво этим же PATCH.
  const contextWindow: number | undefined = windowProvided
    ? (isPositiveNumber(rawContextWindow) ? rawContextWindow : undefined)
    : (isPositiveNumber(existing.contextWindow) ? existing.contextWindow : undefined);

  const tokensProvided = 'max_output_tokens' in body || 'maxOutputTokens' in body;
  const rawMaxOutputTokens: unknown = 'max_output_tokens' in body
    ? (body.max_output_tokens ?? undefined)
    : ('maxOutputTokens' in body ? (body.maxOutputTokens ?? undefined) : undefined);
  if (tokensProvided && rawMaxOutputTokens !== undefined && !isPositiveNumber(rawMaxOutputTokens)) {
    return { ok: false, message: 'max_output_tokens должен быть целым > 0 или null' };
  }
  const maxOutputTokens: number | undefined = tokensProvided
    ? (isPositiveNumber(rawMaxOutputTokens) ? rawMaxOutputTokens : undefined)
    : (isPositiveNumber(existing.maxOutputTokens) ? existing.maxOutputTokens : undefined);

  const model: ModelConfig = {
    id: existing.id,
    name: existing.name,
    provider: existing.provider,
    ...(parsedDisplayName.value !== undefined ? { displayName: parsedDisplayName.value } : {}),
    // `origin` — не поле правки, а свойство записи: PATCH его сохраняет. Иначе
    // правка `displayName` у модели, созданной руками, снимала бы `manual` и
    // следующая синхронизация удалила бы её как «исчезнувшую из каталога».
    ...(existing.origin !== undefined ? { origin: existing.origin } : {}),
    ...(typeof body.description === 'string'
      ? { description: body.description }
      : (body.description === null
        ? {}
        : (existing.description !== undefined ? { description: existing.description } : {}))),
    enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
    // Legacy-флаг дефолта сохраняется: PATCH его не меняет (дефолтную пару
    // правит `POST /models` с `set_as_default` или `/settings/default-model`).
    ...(existing.isDefault !== undefined ? { isDefault: existing.isDefault } : {}),
    inputPrice,
    outputPrice,
    cacheReadPrice,
    cacheWritePrice,
    priceSource,
    currency: resolvedCurrency.currency,
    ...(contextWindow !== undefined
      ? {
          contextWindow,
          // Ручное значение окна помечается `manual` — иначе следующая
          // синхронизация перезапишет его данными каталога.
          // Перенесённое из записи окно источник **не** меняет: PATCH про него
          // не спрашивали, а `manual` заморозил бы окно против каталога
          // (`POST /models/fetch` не перезаписывает `manual` — регрессия
          // «PATCH enabled выключил обновление окна»).
          contextSource: (windowProvided
            ? (body.context_source ?? body.contextSource ?? 'manual')
            : existing.contextSource) as ContextSource,
        }
      : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(modalities ? { modalities } : {}),
    ...(requiresReasoning !== undefined ? { requiresReasoning } : {}),
    ...(compatibility ? { compatibility } : {}),
    ...(access ? { access } : {}),
  };

  return { ok: true, model };
}

export function createModelRoutes(
  auth: ModelRoutesAuth,
  modelStore: JsonStoreLike<ModelConfig>,
  providerStore: JsonStoreLike<ProviderConfig>,
  modelCache: Map<string, ModelConfig>,
  opts?: ModelRoutesOptions,
): Hono {
  const app = new Hono();
  const extraModels = opts?.extraModels ?? [];
  const extraProviders = opts?.extraProviders ?? [];
  const onlyRemoteModels = opts?.onlyRemoteModels ?? false;
  const writeGuard = opts?.writeGuard ?? auth.requireAuth;
  const fetchGuard = opts?.fetchGuard ?? auth.requireAuth;
  const fetchMiddleware = opts?.fetchMiddleware ?? [];
  const providerCache = opts?.providerCache;
  const resolveApiKey = opts?.resolveApiKey;
  const supportSetAsDefault = opts?.supportSetAsDefault ?? false;
  const getDefaultModel = opts?.getDefaultModel;
  const setDefaultModel = opts?.setDefaultModel;
  const clearDefaultModel = opts?.clearDefaultModel;
  const agentStore = opts?.agentStore;
  const removals = opts?.removals;
  const messages: ModelRouteMessages = { ...DEFAULT_MESSAGES, ...opts?.messages };
  const onModelsChanged = opts?.onModelsChanged;
  const getPrincipal = opts?.getPrincipal;
  /** п.13: проектные ограничения моделей — источник для `?project_id=` в `GET /`. */
  const getProjectLlm = opts?.getProjectLlm;

  // POST /fetch — синхронизировать модели с провайдеров (id конфигурируются
  // провайдером). Статический сегмент объявляем до параметрических (/:id).
  // Guard и middleware — через app.use (app.post принимает фиксированные
  // наборы хендлеров).
  app.use('/fetch', fetchGuard);
  for (const mw of fetchMiddleware) {
    app.use('/fetch', mw);
  }

  app.post('/fetch', async (c) => {
    // ADR-052: синхронизация каталога — **instance-политика** (список моделей и
    // их параметры действуют во всех проектах): для ограниченного ключа
    // fail-closed, до внешних вызовов провайдеров и до записи.
    const deniedFetch = checkServiceProjectProjection(c);
    if (deniedFetch) return deniedFetch;
    const providerFilter = c.req.query('provider');
    const providers = await providerStore.list();
    const enabledProviders = providers.filter((p) =>
      p.enabled !== false && (!providerFilter || p.name === providerFilter)
    );

    let totalFetched = 0;
    let totalNew = 0;
    let totalEnriched = 0;
    let totalPriced = 0;
    let totalLimited = 0;
    let totalSkippedRemoved = 0;
    // Prune: модели, которых провайдер больше не отдаёт (жёстко удалены) и
    // кандидаты, оставленные из-за ссылок (агент/дефолт провайдера/инстанса).
    const removedIds: string[] = [];
    const skippedInUse: string[] = [];
    const errors: string[] = [];
    // Машинный вид ошибок (kind/status/message): `errors[]` остаётся строковым
    // ради обратной совместимости UI, но «fetched: 0» больше не единственный
    // сигнал — причина видна по коду.
    const errorDetails: ModelFetchError[] = [];
    // Хотя бы одна запись каталога реально записана — только тогда событие
    // «каталог изменился» имеет смысл (чистый прогон без изменений молчит).
    let wrote = false;

    for (const provider of enabledProviders) {
      // PROP-145 (шаг 3b): ключ — из единого резолвера (env > vault > legacy).
      // Неразрешимая ссылка на секрет — провайдер пропускается с машинным кодом
      // (значение ключа в текст ошибки не попадает).
      let apiKey = provider.apiKey || '';
      if (resolveApiKey) {
        try {
          apiKey = (await resolveApiKey(provider)).value;
        } catch (err) {
          const code = providerApiKeyErrorCode(err);
          errors.push(`${provider.name}: ${code}`);
          errorDetails.push({ provider: provider.name, kind: 'key_unavailable', message: code });
          continue;
        }
      }
      const providerConfig = {
        type: provider.type,
        name: provider.name,
        url: provider.baseUrl || '',
        apiKey,
        model: provider.defaultModel || '',
        timeout: 30,
        currency: provider.currency,
        numCtx: provider.numCtx,
        compatibility: provider.compatibility,
      };

      if (!providerConfig.url) continue;

      try {
        const instance = ProviderFactory.create(provider.name, providerConfig);
        // Причина неудачи каталога (401/403, сеть, таймаут, 5xx) больше не
        // растворяется в «`fetched: 0`»: она идёт в `errors[]` с кодом.
        const catalog = await loadCatalog(instance);
        if (catalog.error) {
          errors.push(`${provider.name}: ${catalog.error.kind}: ${catalog.error.message}`);
          errorDetails.push({
            provider: provider.name,
            kind: catalog.error.kind,
            ...(catalog.error.status !== undefined ? { status: catalog.error.status } : {}),
            message: catalog.error.message,
          });
        }
        const models = catalog.models;

        for (const model of models) {
          const modelId = model.id;
          const fullId = `${provider.name}/${modelId}`;

          // Tombstone: модель удалена вручную — синхронизация её не возвращает.
          if (removals && await removals.exists(fullId)) {
            totalSkippedRemoved++;
            continue;
          }

          const existing = await modelStore.load(fullId);
          const { window, source } = lookupContextWindow(modelId);
          // Окно, сообщённое самим провайдером (Ollama /api/tags), приоритетнее
          // справочника и ручных значений; 0/undefined означает «неизвестно».
          const apiWindow = typeof model.contextWindow === 'number' && model.contextWindow > 0
            ? model.contextWindow
            : 0;
          const resolvedWindow = apiWindow > 0 ? apiWindow : window;
          const resolvedSource: ContextSource = apiWindow > 0
            ? 'api'
            : (source !== 'unknown' ? source : 'unknown');

          // Лимит выходных токенов — только из API.
          const apiMaxOutput = typeof model.maxOutputTokens === 'number' && model.maxOutputTokens > 0
            ? model.maxOutputTokens
            : undefined;
          // Токенные цены от провайдера (B1 отфильтровал non-token тарифы).
          const apiPrices = collectApiPrices(model);
          // ADR-115: модальности входа, если каталог провайдера их сообщает.
          // Anthropic-тип: `pdf` приписывается мультимодальной модели (каталог
          // RouterAI не перечисляет `file`, хотя `document` принимается).
          const apiModalities = withAnthropicPdf(
            model.modalities && model.modalities.length > 0 ? model.modalities : undefined,
            provider.type,
          );

          if (!existing) {
            // Новая модель
            const newModel: ModelConfig = {
              id: fullId,
              name: modelId,
              provider: provider.name,
              description: '',
              enabled: true,
              isDefault: false,
              // Откуда запись: каталог провайдера. Prune ниже удаляет такие
              // записи, если провайдер их больше не отдаёт.
              origin: 'catalog',
              // Окно неизвестно (`0`) — поля не пишем: `0` ломал PATCH
              // («должно быть > 0») и означал «неизвестно» лишь по соглашению.
              ...(resolvedWindow > 0
                ? { contextWindow: resolvedWindow, contextSource: resolvedSource }
                : {}),
            };
            if (apiMaxOutput !== undefined) {
              newModel.maxOutputTokens = apiMaxOutput;
              totalLimited++;
            }
            if (apiPrices) {
              Object.assign(newModel, apiPrices);
              newModel.priceSource = 'api';
              totalPriced++;
            }
            if (provider.currency) {
              newModel.currency = provider.currency;
            }
            // ADR-115: модальности из каталога провайдера — в конфиг модели.
            if (apiModalities) {
              newModel.modalities = [...apiModalities];
            }
            await modelStore.save(fullId, newModel);
            modelCache.set(fullId, newModel);
            wrote = true;
            totalNew++;
            totalFetched++;
            continue;
          }

          let changed = false;

          // Backfill: записи, созданные до появления `origin`, считаются
          // каталогом (legacy) — фиксируем это явно, иначе prune их не увидит.
          if (existing.origin === undefined) {
            existing.origin = 'catalog';
            changed = true;
          }

          if (apiWindow > 0 && existing.contextWindow !== apiWindow) {
            // Провайдер сообщил реальное окно — оно приоритетнее справочника
            // и актуальнее ранее известного api/reference-значения, но НЕ
            // перезаписывает вручную заданное пользователем (source='manual').
            const hasManualWindow = existing.contextSource === 'manual' && (existing.contextWindow ?? 0) > 0;
            if (!hasManualWindow) {
              existing.contextWindow = apiWindow;
              existing.contextSource = 'api';
              changed = true;
              totalEnriched++;
            }
          } else if ((existing.contextWindow ?? 0) === 0 && window > 0) {
            // Обогащаем существующую модель справочными данными
            existing.contextWindow = window;
            existing.contextSource = source;
            changed = true;
            totalEnriched++;
          }

          // maxOutputTokens: заполняем только если пришло из API и ещё не задано.
          if (apiMaxOutput !== undefined && existing.maxOutputTokens == null) {
            existing.maxOutputTokens = apiMaxOutput;
            changed = true;
            totalLimited++;
          }

          // Цены: пишем api-цены, только если модель не помечена ручной и нет
          // старых цен без priceSource (их тоже считаем ручными).
          if (apiPrices && !isManualPriceSource(existing)) {
            Object.assign(existing, apiPrices);
            existing.priceSource = 'api';
            if (existing.currency === undefined && provider.currency) {
              existing.currency = provider.currency;
            }
            changed = true;
            totalPriced++;
          }

          // Модальности (ADR-115): приоритет API — как у окна контекста. Ручное
          // значение не затираем, когда API модальности не сообщает; обновляем,
          // только если набор отличается.
          if (apiModalities && !sameModalities(existing.modalities, apiModalities)) {
            existing.modalities = [...apiModalities];
            changed = true;
          }

          totalFetched++;
          if (changed) {
            await modelStore.save(fullId, existing);
            modelCache.set(fullId, existing);
            wrote = true;
          }
        }

        // Prune: модели, которых провайдер больше не отдаёт, удаляются **жёстко**
        // (решение владельца — не мягкий флаг). Только при успешно прочитанном
        // **непустом** каталоге: ошибка (401/сеть/таймаут) или пустой ответ иначе
        // стёрли бы весь каталог провайдера.
        if (!catalog.error && models.length > 0) {
          const catalogIds = new Set(models.map((model) => `${provider.name}/${model.id}`));
          const storeModels = await modelStore.list();
          const candidates = storeModels.filter((model) =>
            model.provider === provider.name
            // `manual` — создана руками, синхронизация её не удаляет; отсутствие
            // `origin` — legacy-запись, трактуется как каталог.
            && model.origin !== 'manual'
            && !catalogIds.has(model.id)
          );
          if (candidates.length > 0) {
            // Ссылки читаются один раз на провайдера, а не на каждую запись.
            const snapshot = await loadModelRefsSnapshot({ agentStore, providerStore, getDefaultModel });
            for (const candidate of candidates) {
              // Модель в ссылках (агент/дефолт провайдера/дефолт инстанса) не
              // удаляется: иначе тихо ломается дефолтная пара или агент.
              if (modelRefsFromSnapshot(candidate, snapshot).length > 0) {
                skippedInUse.push(candidate.id);
                continue;
              }
              await modelStore.delete(candidate.id);
              modelCache.delete(candidate.id);
              removedIds.push(candidate.id);
              wrote = true;
            }
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : messages.fetchError(c);
        errors.push(`${provider.name}: ${message}`);
        errorDetails.push({ provider: provider.name, kind: 'provider_error', message });
      }
    }

    // Каталог синхронизирован — `models.updated` в инстансный канал шины
    // (селект модели в чате перечитывает каталог без перезагрузки страницы).
    // Ошибки отдельных провайдеров не отменяют события: то, что записано, уже
    // видно другим клиентам.
    if (wrote) {
      onModelsChanged?.({ action: 'fetch', ...(providerFilter ? { provider: providerFilter } : {}) });
    }

    return c.json({
      fetched: totalFetched,
      new: totalNew,
      enriched: totalEnriched,
      priced: totalPriced,
      limited: totalLimited,
      // Сколько моделей пропущено как удалённые вручную (tombstone).
      ...(totalSkippedRemoved > 0 ? { skipped_removed: totalSkippedRemoved } : {}),
      // Prune: модели, которых провайдер больше не отдаёт (удалены жёстко).
      // `removed_ids` ограничен — ответ не должен расти вместе с каталогом.
      ...(removedIds.length > 0
        ? { removed: removedIds.length, removed_ids: removedIds.slice(0, MAX_REMOVED_IDS_REPORT) }
        : {}),
      // Кандидаты на удаление, оставленные из-за ссылок (агент/дефолт).
      ...(skippedInUse.length > 0 ? { skipped_in_use: skippedInUse } : {}),
      errors: errors.length ? errors : undefined,
      ...(errorDetails.length ? { error_details: errorDetails } : {}),
    });
  });

  /**
   * `POST /models/bulk` — массовое частичное обновление каталога (задел под
   * «массовое редактирование»): набор полей — **тот же**, что у `PATCH /:id`
   * (общий помощник `applyModelPatch`), и `access` в том числе (`access: null`
   * — снять ограничение целиком).
   *
   * Атомарность: сначала провалидировать **все** записи, потом писать. Тело
   * валидируется целиком (`ids` 1…200, `patch` — объект), затем патч
   * применяется к каждой записи «всухую»; ошибка в любой → `400
   * VALIDATION_ERROR` с `details{id, reason}` и **ни одной** записи. Неизвестный
   * id — не ошибка батча (обновлять нечего): он идёт в `skipped[{id, reason}]`.
   *
   * Событие — **одно** `models.updated` (`action:'bulk'`) на весь батч: иначе
   * селект модели в чате и админ-панель дёргались бы N раз (инвариант 27).
   */
  app.post('/bulk', writeGuard, async (c) => {
    // ADR-052: массовая правка каталога — instance-политика: fail-closed до
    // разбора тела (ACL/цены моделей действуют во всех проектах).
    const deniedBulk = checkServiceProjectProjection(c);
    if (deniedBulk) return deniedBulk;
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const rawIds = body.ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'ids должен быть непустым массивом id моделей' },
      }, 400);
    }
    if (rawIds.length > MAX_BULK_MODELS) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `ids: не больше ${MAX_BULK_MODELS} записей за один запрос (получено ${rawIds.length})`,
        },
      }, 400);
    }
    const ids: string[] = [];
    for (const raw of rawIds) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'ids должен содержать непустые строки' },
        }, 400);
      }
      const id = raw.trim();
      if (!ids.includes(id)) ids.push(id);
    }
    const rawPatch = body.patch;
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'patch должен быть объектом (набор полей как у PATCH /models/:id)' },
      }, 400);
    }
    const patch = rawPatch as Record<string, unknown>;

    // Первый проход — валидация без записи: патч тот же для всех, но применяется
    // к конкретной записи (окно/цены/источник цены читают existing).
    const prepared: Array<{ id: string; model: ModelConfig; before: ModelConfig }> = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const id of ids) {
      const existing = await modelStore.load(id);
      if (!existing) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      const patched = applyModelPatch(existing, patch);
      if (!patched.ok) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: patched.message,
            details: { id, reason: patched.message },
          },
        }, 400);
      }
      prepared.push({ id, model: patched.model, before: existing });
    }

    // Второй проход — запись. Патч мог совпасть с текущим значением: такую
    // запись не пишем и в `updated` не считаем (иначе счётчик врал бы).
    let changed = 0;
    for (const entry of prepared) {
      if (stableModelJson(entry.before) === stableModelJson(entry.model)) continue;
      await modelStore.save(entry.id, entry.model);
      modelCache.set(entry.id, entry.model);
      changed += 1;
    }

    // Одно событие на батч: каталог изменился, клиенты перечитывают список
    // (`GET /models`) целиком — конкретных id в payload нет по контракту
    // `ModelsUpdatedEventData` (инвариант 27: событие, а не данные).
    if (changed > 0) {
      onModelsChanged?.({ action: 'bulk' });
    }

    return c.json({
      updated: changed,
      ids: prepared.map((entry) => entry.id),
      skipped,
    });
  });

  app.get('/', auth.requireAuth, async (c) => {
    // ADR-052: `?project_id=` — **проектный** адрес (выдача сужается политикой
    // проекта): проекция до чтения проекта и до порта каталога. Без `project_id`
    // каталог публичный — доступ остаётся (решение, а не забытая дыра).
    const projectIdAddress = (c.req.query('project_id') ?? '').trim() || undefined;
    if (projectIdAddress) {
      const deniedList = checkServiceProjectProjection(c, projectIdAddress);
      if (deniedList) return deniedList;
    }
    const filterProvider = c.req.query('provider');
    const onlyEnabled = c.req.query('enabled_only') === 'true' || c.req.query('enabled_only') === '1';
    // Фильтр `enabled`: `true` — только включённые, `false` — только выключенные;
    // `enabled_only=true` — legacy-алиас `enabled=true`.
    const enabledRaw = (c.req.query('enabled') ?? '').trim().toLowerCase();
    const enabledFilter =
      enabledRaw === 'true' || enabledRaw === '1'
        ? true
        : enabledRaw === 'false' || enabledRaw === '0'
          ? false
          : null;
    // Поиск по подстроке (без учёта регистра) — по id, имени и провайдеру.
    const search = (c.req.query('search') ?? '').trim().toLowerCase();
    // Фильтр по модальности входа модели (`AttachmentModality`).
    const modality = (c.req.query('modality') ?? '').trim().toLowerCase();

    const limit = parsePageInt(c.req.query('limit'), DEFAULT_MODELS_LIMIT, 1, MAX_MODELS_LIMIT);
    if (limit === null) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: `limit должен быть целым от 1 до ${MAX_MODELS_LIMIT}` },
      }, 400);
    }
    const offset = parsePageInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
    if (offset === null) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'offset должен быть целым неотрицательным числом' },
      }, 400);
    }

    // Гибрид runtime: extra-модели/провайдеры читаются на каждый запрос.
    const effExtraModels = resolveOpt<ModelConfig[]>(extraModels, []);
    const effExtraProviders = resolveOpt<ProviderConfig[]>(extraProviders, []);
    const effOnlyRemoteModels = resolveOpt<boolean>(onlyRemoteModels, false);

    const [storeModels, storeProviders] = await Promise.all([modelStore.list(), providerStore.list()]);

    // Слияние store + extra (без дубликатов по id). При onlyRemoteModels
    // локальные модели скрываются — остаются только remote.
    const models: ModelConfig[] = [];
    const seenModels = new Set<string>();
    for (const m of effOnlyRemoteModels ? effExtraModels : [...storeModels, ...effExtraModels]) {
      if (seenModels.has(m.id)) continue;
      seenModels.add(m.id);
      models.push(m);
    }

    const providers: ProviderConfig[] = [];
    const seenProviders = new Set<string>();
    for (const p of effOnlyRemoteModels ? effExtraProviders : [...storeProviders, ...effExtraProviders]) {
      if (seenProviders.has(p.name)) continue;
      seenProviders.add(p.name);
      providers.push(p);
    }

    const providerMap = new Map<string, ProviderConfig>();
    for (const p of providers) {
      providerMap.set(p.name, p);
    }

    // ACL моделей (роли/пользователи/группы): недоступная модель не попадает в
    // выдачу вообще — ни в список, ни в `total`, ни в `next_offset`. Фильтр
    // стоит **до** остальных фильтров и пагинации: иначе `total` считал бы
    // модели, которых пользователь не видит (и `next_offset` показывал бы на
    // «пустые» страницы). Принципал — из опции фабрики (граница, инвариант 16);
    // не задана опция — фильтра нет (поведение прежних версий).
    const principal = getPrincipal ? await getPrincipal(c) : undefined;
    const visibleModels = getPrincipal ? filterModelsByAccess(models, principal) : models;

    // п.13: проектный allowlist моделей (`project.llm.allowedModels`) — тот же
    // класс фильтра, что и ACL: недоступная в проекте модель не попадает ни в
    // список, ни в `total`, ни в `next_offset` (иначе селект показал бы модель,
    // которую `POST /sessions` отклонит `403 MODEL_FORBIDDEN`). Фильтр — только
    // при явном `project_id`; без параметра поведение прежнее.
    const projectId = (c.req.query('project_id') ?? '').trim();
    const projectConstraints = await loadProjectConstraints(projectId, getProjectLlm);
    const projectAllowed = projectConstraints?.allowedModels;
    // Пересечение с allowlist проекта; пустой список — «ограничения нет»
    // (та же семантика, что у `ModelConfig.access`).
    const allowedModels = projectAllowed && projectAllowed.length > 0
      ? visibleModels.filter((m) => projectAllowed.some(
        (pair) => pair.provider === m.provider && pair.model === m.name,
      ))
      : visibleModels;

    // Фильтры и сортировка — до пагинации (`total` — число отобранных моделей).
    // Модели без провайдера больше не выбрасываются: после удаления провайдера
    // они оставались в файлах и были невидимы в UI («модель есть — в списке нет»);
    // теперь они отдаются с `orphaned: true` (фильтрация по провайдеру — как раньше).
    const filtered = allowedModels.filter((m) => {
      if (filterProvider && m.provider !== filterProvider) return false;
      if (onlyEnabled && !m.enabled) return false;
      if (enabledFilter !== null && m.enabled !== enabledFilter) return false;
      if (modality) {
        // Модальности модели неизвестны — модель под фильтр не подходит
        // (подтвердить приём вложения нельзя; как в туле `list_models`).
        if (!m.modalities || !m.modalities.includes(modality as AttachmentModality)) return false;
      }
      if (search) {
        // Поиск — по техническим координатам и по отображаемому имени/комментарию:
        // пользователь ищет «как модель называется в интерфейсе», а не `provider/name`.
        const haystack = `${m.id} ${m.name} ${m.provider} ${m.displayName ?? ''} ${m.description ?? ''}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const byProvider = a.provider.localeCompare(b.provider, 'ru');
      if (byProvider !== 0) return byProvider;
      return a.name.localeCompare(b.name, 'ru');
    });

    const total = filtered.length;
    // Страница — общим помощтелем постраничной выдачи (курсор `next_offset`
    // и «пустая страница → null» — как у остальных списков).
    const { page, next_offset: nextOffset } = paginate(filtered, offset, limit);

    // Модель по умолчанию — явная пара provider+model (runtime-стройка или
    // config-фолбэк). Не задана — legacy-поведение (`isDefault` модели /
    // `provider.defaultModel`), чтобы не ломать существующие инсталляции.
    const defaultPair = getDefaultModel ? await getDefaultModel() : null;

    const result = page.map((m) => serializeModelDto(m, providerMap.get(m.provider), defaultPair));

    return c.json({
      models: result,
      total,
      offset,
      limit,
      next_offset: nextOffset,
    });
  });

  app.post('/', writeGuard, async (c) => {
    // ADR-052: запись каталога — instance-политика (модель, её ACL и цены видны
    // всем проектам): для ограниченного ключа fail-closed.
    const deniedCreate = checkServiceProjectProjection(c);
    if (deniedCreate) return deniedCreate;
    const body = await c.req.json().catch(() => ({}));
    const modelId = body.id?.trim() || body.name?.trim();
    if (!modelId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idRequired(c) } }, 400);
    }

    // Upsert: запись могла быть сохранена под ключом, не совпадающим с `id`
    // (legacy-данные). Без поиска по `value.id` upsert создал бы **вторую**
    // запись с тем же `id` под каноническим ключом.
    const found = await loadModelByAnyKey(modelStore, modelId);
    const existing = found?.model;
    const saveKey = found?.key ?? modelId;
    const provider = body.provider || existing?.provider || '';
    const resolvedCurrency = parseCurrencyInput(body.currency, existing?.currency);
    if (!resolvedCurrency.ok) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'currency должен быть одним из: RUB, USD, CNY' },
      }, 400);
    }
    const currency = resolvedCurrency.currency;

    const inputPrice = resolvePriceField(body, 'input_price', 'inputPrice', existing?.inputPrice);
    const outputPrice = resolvePriceField(body, 'output_price', 'outputPrice', existing?.outputPrice);
    const cacheReadPrice = resolvePriceField(body, 'cache_read_price', 'cacheReadPrice', existing?.cacheReadPrice);
    const cacheWritePrice = resolvePriceField(body, 'cache_write_price', 'cacheWritePrice', existing?.cacheWritePrice);

    // `price_source: null` — явно сбросить источник. Иначе: ручной ввод цены
    // помечает manual; очистка последней цены сбрасывает источник; очистка
    // одного поля при остальных ценах источник не трогает.
    const explicitSource = 'price_source' in body
      ? body.price_source
      : ('priceSource' in body ? body.priceSource : undefined);
    const hasAnyPriceValue = inputPrice !== undefined
      || outputPrice !== undefined
      || cacheReadPrice !== undefined
      || cacheWritePrice !== undefined;
    const priceSource: ModelConfig['priceSource'] = explicitSource !== undefined
      ? (explicitSource === null ? undefined : explicitSource)
      : (hasPriceInput(body) && !hasAnyPriceValue)
        ? undefined
        : (hasConcretePriceInput(body) ? 'manual' : existing?.priceSource);

    // ADR-115: модальности модели — ручной override (аддитивно к каталогу API).
    const modalities = resolveModalitiesInput(body.modalities, existing?.modalities);

    // ACL модели (кому доступна): не передано — сохранить, `null` — снять
    // ограничение, объект — замена целиком; опечатка в списке → 400.
    const parsedAccessInput = parseModelAccessInput(body.access, existing?.access);
    if (!parsedAccessInput.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedAccessInput.reason } }, 400);
    }

    // Совместимость протокола: объект — **замена** целиком (UI присылает полный
    // объект из черновика; отсутствующее поле = «авто»), `null`/пустой объект —
    // сброс, поле не передано — без изменений; неизвестные поля/неверные
    // типы → 400.
    const parsedCompatibility = parseModelCompatibilityInput(body.compatibility, existing?.compatibility);
    if (!parsedCompatibility.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedCompatibility.reason } }, 400);
    }
    let compatibility = parsedCompatibility.value;

    // Thinking-модели DeepSeek: shorthand `requires_reasoning` (аддитивно,
    // необязательно). `null` — сброс обоих: и shorthand, и
    // `compatibility.requireReasoning` (одно поведение, один сброс).
    const reasoningField = 'requires_reasoning' in body ? 'requires_reasoning' : ('requiresReasoning' in body ? 'requiresReasoning' : null);
    let requiresReasoning = existing?.requiresReasoning;
    if (reasoningField) {
      const raw = body[reasoningField];
      if (raw === null) {
        requiresReasoning = undefined;
        if (compatibility?.requireReasoning !== undefined) {
          const rest: typeof compatibility = { ...compatibility };
          delete rest.requireReasoning;
          compatibility = Object.keys(rest).length > 0 ? rest : undefined;
        }
      } else if (typeof raw === 'boolean') {
        requiresReasoning = raw;
      } else {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'requires_reasoning должен быть boolean или null' },
        }, 400);
      }
    }

    // Отображаемое имя: отдельное поле, чтобы «подпись для человека» не меняла
    // `name` — идентификатор модели у провайдера (он уходит на провод).
    const parsedDisplayName = resolveDisplayNameInput(displayNameField(body), existing?.displayName);
    if (!parsedDisplayName.ok) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `display_name должен быть строкой не длиннее ${MAX_MODEL_DISPLAY_NAME} символов`,
        },
      }, 400);
    }
    const displayName = parsedDisplayName.value;

    // Откуда запись: ручное создание помечается `manual` (синхронизация такие не
    // удаляет); upsert существующей `origin` не меняет (legacy без поля — как есть).
    const origin: ModelConfig['origin'] = existing ? existing.origin : 'manual';

    const model: ModelConfig = {
      id: modelId,
      name: body.name || existing?.name || modelId,
      provider,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(origin !== undefined ? { origin } : {}),
      description: body.description ?? existing?.description ?? '',
      enabled: body.enabled ?? existing?.enabled ?? true,
      isDefault: body.is_default ?? body.isDefault ?? existing?.isDefault ?? false,
      // Унаследованное `0` («окно неизвестно» — так писал `POST /models/fetch`)
      // не переносим: поля в записи не будет (ленивая чистка при upsert).
      contextWindow: 'context_window' in body
        ? (body.context_window ?? undefined)
        : (body.contextWindow ?? (isPositiveNumber(existing?.contextWindow) ? existing.contextWindow : undefined)),
      contextSource: body.context_source ?? body.contextSource ?? existing?.contextSource ?? (body.context_window ? 'manual' : 'unknown'),
      maxOutputTokens: body.max_output_tokens ?? body.maxOutputTokens
        ?? (isPositiveNumber(existing?.maxOutputTokens) ? existing.maxOutputTokens : undefined),
      inputPrice,
      outputPrice,
      cacheReadPrice,
      cacheWritePrice,
      priceSource,
      currency,
      ...(modalities ? { modalities } : {}),
      ...(requiresReasoning !== undefined ? { requiresReasoning } : {}),
      ...(compatibility ? { compatibility } : {}),
      ...(parsedAccessInput.value ? { access: parsedAccessInput.value } : {}),
    };

    await modelStore.save(saveKey, model);
    modelCache.set(saveKey, model);
    // Явное создание модели снимает надгробие: «пользователь передумал»
    // обслуживается тем же путём, что и раньше (ручная запись документа).
    if (removals) await removals.delete(modelId);

    // set_as_default: обновить провайдера (legacy) и снять isDefault с остальных
    // моделей, затем записать явную пару provider+model в runtime-настройки —
    // только если провайдер реально существует.
    let defaultApplied = false;
    if (supportSetAsDefault && body.set_as_default && provider) {
      const prov = await providerStore.load(provider);
      if (prov) {
        defaultApplied = true;
        prov.defaultModel = model.name;
        await providerStore.save(provider, prov);
        providerCache?.set(provider, prov);

        // Снять isDefault с других моделей того же провайдера
        const allModels = await modelStore.list();
        for (const m of allModels) {
          if (m.provider === provider && m.id !== modelId && m.isDefault) {
            m.isDefault = false;
            await modelStore.save(m.id, m);
            modelCache.set(m.id, m);
          }
        }

        await setDefaultModel?.({ provider, model: model.name });
      }
    }

    // Каталог изменился (`save`), а если запись заодно переключила модель по
    // умолчанию — `default`: клиенту важно знать, что перечитывать не только
    // список моделей, но и дефолтную пару.
    onModelsChanged?.({
      ...(provider ? { provider } : {}),
      modelId: model.name,
      action: defaultApplied ? 'default' : 'save',
    });

    return c.json(model, existing ? 200 : 201);
  });

  /**
   * id модели из адреса: **путь** (`/:id`) или **query** (`?id=<provider/model>`).
   *
   * Зачем вторая форма: id модели содержит `/` (`<provider>/<model>`, а у части
   * провайдеров и больше слэшей: `magnitude/hf:magnitudedev/Qwen4-…/…gguf`).
   * В пути он кодируется `%2F`, а прокси с `AllowEncodedSlashes Off` (дефолт
   * Apache) отклоняет такой путь **своим** 404 с телом `text/html` — до
   * приложения запрос не доходит, и клиент видит «Request failed» вместо
   * ответа API (сохранение настроек модели, удаление модели). Query-строку
   * прокси не разбирает, поэтому форма `?id=` работает за любым прокси.
   *
   * `null` — id не передан или пуст: роут отвечает `400 VALIDATION_ERROR`
   * (а не `404 NOT_FOUND`: клиенту нужно увидеть **форму** адреса).
   */
  function modelIdFromRequest(c: Context): string | null {
    const fromPath = c.req.param('id');
    if (fromPath !== undefined && fromPath.trim() !== '') return fromPath.trim();
    const raw = c.req.query('id');
    if (raw === undefined) return null;
    const id = raw.trim();
    return id === '' ? null : id;
  }

  /**
   * `PATCH /models/:id` и `PATCH /models?id=<id>` — **один** обработчик на две
   * формы адресации (две копии логики разъехались бы: класс дефекта — «в одной
   * форме поле валидируется, в другой нет»).
   *
   * Обновляются только переданные поля из закрытого набора (форма — как у
   * `POST /models`: snake_case и camelCase равноправны, `null` у цен/модальностей
   * — сброс). `name`/`provider`/`id` не меняются: `name` — идентификатор модели
   * у провайдера (уходит на провод), `provider` — владелец документа.
   *
   * Ответ — та же DTO, что у списка (`GET /models`), и событие `models.updated`:
   * без него селект модели в чате и админ-панели держат старую строку.
   */
  async function patchModel(c: Context): Promise<Response> {
    // ADR-052: правка модели — instance-политика: fail-closed до загрузки записи.
    const deniedPatch = checkServiceProjectProjection(c);
    if (deniedPatch) return deniedPatch;
    const id = modelIdFromRequest(c);
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idQueryRequired(c) } }, 400);
    }
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    // Ключ записи может не совпадать с `id` (legacy-данные): правим ту запись,
    // которая реально лежит в хранилище, иначе `save` создал бы дубль.
    const found = await loadModelByAnyKey(modelStore, id);
    if (!found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.modelNotFound(c) } }, 404);
    }
    const { key, model: existing } = found;

    // Вся логика полей — в общем помощнике (он же у `POST /models/bulk`):
    // батч обязан принимать ровно тот же набор полей, что точечная правка.
    const patched = applyModelPatch(existing, body);
    if (!patched.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: patched.message } }, 400);
    }
    const model = patched.model;

    await modelStore.save(key, model);
    modelCache.set(key, model);

    // Событие каталога: иначе селект модели в чате и админ-панели держат
    // старую строку до перезагрузки страницы (инвариант 27).
    onModelsChanged?.({
      ...(model.provider ? { provider: model.provider } : {}),
      modelId: model.name,
      action: 'save',
    });

    const provider = await providerStore.load(model.provider);
    const defaultPair = getDefaultModel ? await getDefaultModel() : null;
    return c.json(serializeModelDto(model, provider ?? undefined, defaultPair ?? null), 200);
  }

  /**
   * `DELETE /models/:id` и `DELETE /models?id=<id>[&force=1]` — **один**
   * обработчик на две формы адресации (причина та же, что у `PATCH`: прокси
   * режут `%2F` в пути). `force` читается из query в обеих формах
   * (`?force=1`/`?force=true`).
   */
  async function deleteModel(c: Context): Promise<Response> {
    // ADR-052: удаление модели + снятие ссылок у агентов/дефолтов — instance-
    // политика: fail-closed до загрузки записи и до мутаций.
    const deniedDelete = checkServiceProjectProjection(c);
    if (deniedDelete) return deniedDelete;
    const id = modelIdFromRequest(c);
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idQueryRequired(c) } }, 400);
    }
    // Ключ записи может не совпадать с `id` (legacy-данные): удаляем ту запись,
    // которая реально лежит в хранилище, а не «ничего» по промаху ключа.
    const found = await loadModelByAnyKey(modelStore, id);
    if (!found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.modelNotFound(c) } }, 404);
    }
    const { key, model: existing } = found;

    // Ссылки на модель из других ресурсов: агенты (`model`/`provider`),
    // дефолт провайдера и runtime-дефолт инстанса. Без проверки удаление
    // моделинг тихо ломало агента/дефолтную пару (ход падал уже в чате).
    const refs = await collectModelRefs(existing, {
      agentStore,
      providerStore,
      getDefaultModel,
    });
    const force = c.req.query('force') === '1' || c.req.query('force') === 'true';
    if (refs.length > 0 && !force) {
      return c.json({
        error: {
          code: 'MODEL_IN_USE',
          message: `Модель используется: ${refs.map((ref) => `${ref.kind}:${ref.id}`).join(', ')}.`
            + ' Освободите ссылки или повторите удаление с ?force=1.',
          details: { refs },
        },
      }, 409);
    }

    // `force`: ссылки очищаются до удаления документа модели, иначе они остались бы
    // висячими (агент ссылается на несуществующую модель).
    if (refs.length > 0) {
      await clearModelRefs(existing, refs, {
        agentStore,
        providerStore,
        providerCache,
        clearDefaultModel,
      });
    }

    await modelStore.delete(key);
    modelCache.delete(key);
    // Надгробие: `POST /models/fetch` больше не воссоздаёт удалённую модель
    // (иначе удаление откатывалось первым же «Обновить каталог»). Ключ надгробия —
    // канонический id (`existing.id`), его же сверяет синхронизация каталога.
    if (removals) await removals.save(existing.id, removedModelRecord(existing, nowISO()));
    // Удалённая модель должна исчезнуть и в селекте — `models.updated`.
    onModelsChanged?.({
      ...(existing.provider ? { provider: existing.provider } : {}),
      modelId: existing.name,
      action: 'delete',
    });
    return c.body(null, 204);
  }

  /**
   * `PATCH /models/:id` — частичное обновление модели (id в URL, как у `DELETE`).
   *
   * `PATCH /models?id=<id>` — та же операция, id в query: id модели содержит
   * `/`, в пути он кодируется `%2F`, а прокси с `AllowEncodedSlashes Off`
   * (Apache по умолчанию) отдаёт на такой путь свой 404 — поэтому query-форма
   * обязательна для клиентов за прокси (см. `modelIdFromRequest`). Форма `/:id`
   * остаётся для обратной совместимости (CLI, тесты, сторонние клиенты).
   *
   * Обе регистрации ведут на **один** обработчик: `writeGuard` и проекция
   * service-key (`checkServiceProjectProjection`) действуют на обеих формах
   * одинаково.
   */
  app.patch('/:id', writeGuard, patchModel);
  app.patch('/', writeGuard, patchModel);

  /**
   * `DELETE /models/:id` — удаление модели (id в URL).
   *
   * `DELETE /models?id=<id>[&force=1]` — та же операция, id в query: причина та
   * же, что у `PATCH` (прокси режут `%2F` в пути). `force` читается из query в
   * обеих формах.
   */
  app.delete('/:id', writeGuard, deleteModel);
  app.delete('/', writeGuard, deleteModel);

  return app;
}
