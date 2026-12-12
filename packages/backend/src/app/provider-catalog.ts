/**
 * Каталог провайдеров/моделей и резолверы доступа — доменный сборщик
 * четвёртого шага декомпозиции `app/deps.ts` (ADR-095, шаг B4).
 *
 * ## Зачем вынесено
 *
 * После шага B3 (`app/telemetry.ts`) managed-контейнер зависимостей остался
 * god-объектом: `createBackendDeps` — 3 310 строк, а каталог и его резолверы
 * занимали в нём два раздельных диапазона. Шаг B4 собирает в отдельный модуль
 * **один контур — каталог и доступ к нему**: снимки реестров провайдеров и
 * моделей, заранее разрешённые ключи провайдеров (PROP-145), загрузчики движка
 * (провайдер, окно контекста, цены) и все резолверы, которые читают этот снимок
 * на каждый вызов: модальности/совместимость/лимит вывода модели (ADR-115),
 * доступность и включённость (fail-closed без LLM-вызова), ACL моделей
 * (принципал владельца сессии). Правило у них общее: они смотрят в **один** кэш
 * каталога и обязаны быть **одним** экземпляром на процесс — иначе UI показал бы
 * одну модель, а ход пошёл бы другой (или разошлись бы фильтр модальностей и
 * лимит вывода).
 *
 * ## Что здесь
 *
 * - `providerCache`/`modelCache` — стартовые снимки реестров (`providers`/
 *   `models` порта хранения); их читают и роуты каталога, поэтому наружу
 *   отдаются сами карты;
 * - синхронизация из env (ADR-038, общая core-реализация) — **до** заполнения
 *   кэшей, иначе env-провайдеры в них не попадут; в деградации не пишем в
 *   фоллбек (ADR-098);
 * - `providerApiKeys` (PROP-145): единый резолвер ключа провайдера
 *   (env > vault > legacy) и стартовый `refreshAll()` — **до** первого
 *   потребителя, потому что движок берёт провайдера синхронно;
 * - `providerLoader`/`modelLoader`/`modelWindowLoader`/`modelPriceLoader` и
 *   литерал `summarizationConfig` — то, что читает `ContextOptimizer` и шаги
 *   движка;
 * - резолверы по паре «провайдер/модель»: модальности, совместимость протокола,
 *   лимит вывода, доступность провайдера, включённость модели, запись каталога и
 *   ACL (`modelAccessGate` + принципал владельца сессии).
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей каталога: `ContextOptimizer` (он остаётся в `deps.ts` и
 * получает отсюда загрузчики, а `resolveModelMaxOutputTokens` — тем же ленивым
 * замыканием), оркестратор, движок пайплайнов и роуты каталога. Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): всё нужное приходит портами слоя
 * хранения. Нет LLM-вызовов: `refreshAll()` разрешает **ссылки** на секреты в
 * vault, а не ходит к вендору. Модель-групп (ADR-156) в managed-контейнере нет:
 * их собирает роут-фабрика над портом `storageContext.modelGroups`, в `deps.ts`
 * этого блока не было и он не появляется.
 *
 * Порядок инициализации, все дефолты (`?? 'USD'`, `enabled === false`,
 * `undefined` вместо «нет записи»), обработка ошибок и комментарии — прежние:
 * поведение не меняется (ADR-095).
 */
import type {
  Message,
  ModelCompatibility,
  ModelConfig,
  ProviderConfig,
  SummarizationConfig,
  SynthConfig,
} from '@itphx/synth-shared';
import { mergeModelCompatibility } from '@itphx/synth-shared';
import type {
  ModelAccessGate,
  ModelAccessHolder,
  ModelAccessPrincipal,
  StorageContext,
} from '@itphx/synth-core';
import {
  ProviderApiKeyCache,
  resolveSessionModelAccessPrincipal,
  syncProvidersFromEnv,
} from '@itphx/synth-core';

/** Порты хранения, нужные каталогу и резолверам доступа (остальные не трогаем). */
type ProviderCatalogPorts = Pick<StorageContext, 'providers' | 'models' | 'profiles' | 'secrets'>;

/** Зависимости сборки каталога (`deps.ts` — композиционный корень). */
export interface CreateProviderCatalogInput {
  /** Разрешённый конфиг инстанса (секция `summarization`). */
  config: SynthConfig;
  /** Порты слоя хранения (ADR-096): каталог, профили владельцев, vault. */
  storage: ProviderCatalogPorts;
  /** ADR-098: хранилище деградировано — синхронизация из env не выполняется. */
  storageDegraded: boolean;
}

/**
 * Собрать каталог провайдеров/моделей и резолверы доступа.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * загрузчик провайдера → синхронизация из env → снимки реестров → кэш
 * разрешённых ключей (`refreshAll()` здесь, до первого потребителя) → загрузчики
 * → резолверы пар → ACL.
 */
export async function createProviderCatalog(input: CreateProviderCatalogInput) {
  const { config, storage, storageDegraded } = input;
  const {
    providers: providerStore,
    models: modelStore,
    profiles: profilesStore,
    secrets,
  } = storage;

  // Provider loader
  const providerLoader = (name: string): ProviderConfig | null => {
    // При старте загружаем все конфиги — JsonStore.list() не подходит для быстрого lookup
    // поэтому кешируем провайдеров в Map
    const provider = providerCache.get(name);
    // Fail-closed: отключённый администратором провайдер не создаётся ни в чате,
    // ни в ретраях, ни в пайплайнах/эмбеддингах/суммаризации.
    if (!provider || provider.enabled === false) return null;
    // PROP-145 (шаг 3b): `apiKey` в отдаваемом конфиге — уже разрешённое
    // значение (env > vault > legacy); при неразрешимой ссылке — ошибка с
    // машинным кодом (fail-closed вместо вызова API без ключа).
    return providerApiKeys.apply(provider);
  };

  // ADR-038: синхронизация провайдеров/моделей из переменных окружения (общая
  // core-реализация). Вызывается ПОСЛЕ создания providerStore/modelStore, но ДО
  // заполнения кэшей, чтобы env-провайдеры попали в providerCache/modelCache.
  // ADR-098 (W5): в деградации не пишем в фоллбек.
  if (!storageDegraded) await syncProvidersFromEnv(providerStore, modelStore);

  // Кеш провайдеров (заполняется при старте)
  const providerCache = new Map<string, ProviderConfig>();
  (await providerStore.list()).forEach((p) => {
    providerCache.set(p.name, p);
  });

  // Кеш моделей (заполняется при старте)
  const modelCache = new Map<string, ModelConfig>();
  (await modelStore.list()).forEach((m) => {
    modelCache.set(m.id, m);
  });

  // PROP-145 (шаг 3b): ключи провайдеров живут в vault (или в env), а не
  // plaintext в `providers/<name>.json`. Движок получает провайдера
  // **синхронно** (`providerLoader` → `toCoreProviderConfig`), поэтому ключи
  // разрешаются заранее единым резолвером (`resolveProviderApiKey`:
  // env > vault > legacy > none), а провайдер с неразрешимой ссылкой отказывает
  // fail-closed при первой попытке вызова (машинный код, не пустой ключ).
  // Пересборка — после мутаций каталога (`onApiKeysChanged` роутов провайдеров).
  const providerApiKeys = new ProviderApiKeyCache({
    load: (name) => providerCache.get(name) ?? null,
    names: () => [...providerCache.keys()],
    secrets,
    env: process.env,
  });
  await providerApiKeys.refreshAll();

  // Загрузчик сохранённого контекстного окна модели (ModelConfig.contextWindow)
  const modelWindowLoader = (modelName: string): number => {
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 0;
      }
    }
    return 0;
  };

  // Резолв модели по id или имени (для LLM Proxy — гибридный режим).
  const modelLoader = (model: string): ModelConfig | null => {
    const byId = modelCache.get(model);
    if (byId) return byId;
    for (const m of modelCache.values()) {
      if (m.name === model) return m;
    }
    return null;
  };

  const summarizationConfig: SummarizationConfig = config.summarization;

  // Model price loader
  const modelPriceLoader = (modelName: string) => {
    // Поиск по имени модели в кэше (сначала по полному ID, потом по name)
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return {
          inputPrice: m.inputPrice,
          outputPrice: m.outputPrice,
          cacheReadPrice: m.cacheReadPrice,
          cacheWritePrice: m.cacheWritePrice,
          // Валюта: модель → провайдер → USD (обратная совместимость).
          currency: m.currency ?? providerCache.get(m.provider)?.currency ?? 'USD',
        };
      }
    }
    return null;
  };

  /**
   * ADR-115: модальности модели — только из её конфига (каталог провайдера при
   * синхронизации моделей либо ручной override). Справочника модальностей в
   * ядре нет (решение 2026-10-27): не нашли — `undefined`, и гидратация
   * вложений их не фильтрует (ошибку модальности вернёт провайдер).
   *
   * Один резолвер на инстанс: тот же нужен шагам пайплайна (ADR-115 × ADR-101),
   * иначе сессии и прогоны разошлись бы по фильтру модальностей.
   */
  const resolveModelModalities = (
    providerName: string,
    modelId: string,
  ): ModelConfig['modalities'] => {
    const direct = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (direct?.modalities?.length) return direct.modalities;
    let prefixMatch: ModelConfig['modalities'];
    for (const model of modelCache.values()) {
      if (model.provider !== providerName || !model.modalities?.length) continue;
      if (model.name === modelId) return model.modalities;
      // В сессии имя может нести суффикс (например, `-1017`).
      if (!prefixMatch && modelId.startsWith(model.name)) prefixMatch = model.modalities;
    }
    return prefixMatch;
  };

  /**
   * Совместимость протокола по каталогу: `provider.compatibility` (JSON
   * провайдера) + shorthand `ModelConfig.requiresReasoning` +
   * `model.compatibility` (каталог/ручной override). Порядок слоёв —
   * provider → shorthand → модель (модель перекрывает).
   * `undefined` — явных значений нет, работают эвристики провайдера.
   */
  const resolveModelCompatibility = (
    providerName: string,
    modelId: string,
  ): ModelCompatibility | undefined => {
    const providerCompat = providerCache.get(providerName)?.compatibility;
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    const shorthand: ModelCompatibility | undefined = model?.requiresReasoning !== undefined
      ? { requireReasoning: model.requiresReasoning }
      : undefined;
    if (!providerCompat && !shorthand && !model?.compatibility) return undefined;
    return mergeModelCompatibility(providerCompat, shorthand, model?.compatibility);
  };

  /**
   * Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`): кап для
   * резолва `max_tokens` и источник значения при авто-лимите сессии.
   * `undefined` — у модели лимит неизвестен (или не положителен).
   */
  const resolveModelMaxOutputTokens = (
    providerName: string,
    modelId: string,
  ): number | undefined => {
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    return typeof model?.maxOutputTokens === 'number' && model.maxOutputTokens > 0
      ? model.maxOutputTokens
      : undefined;
  };

  /** Доступность провайдера для понятной ошибки хода (`provider_disabled`). */
  const providerAvailability = (name: string): 'ok' | 'missing' | 'disabled' => {
    const provider = providerCache.get(name);
    if (!provider) return 'missing';
    return provider.enabled === false ? 'disabled' : 'ok';
  };

  /** Включена ли модель (`false` — отключена); нет записи — `undefined`. */
  const resolveModelEnabled = (providerName: string, modelId: string): boolean | undefined => {
    let model = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (!model) {
      for (const candidate of modelCache.values()) {
        if (candidate.provider !== providerName) continue;
        if (candidate.name === modelId) {
          model = candidate;
          break;
        }
      }
    }
    return model ? model.enabled !== false : undefined;
  };

  /**
   * Запись каталога по паре — тот же поиск, что у `resolveModelEnabled`
   * (`<provider>/<model>`, id модели, затем по `ModelConfig.name`): один разбор
   * пары на все проверки каталога.
   */
  const findCatalogModel = (providerName: string, modelId: string): ModelConfig | undefined => {
    const direct = modelCache.get(`${providerName}/${modelId}`) ?? modelCache.get(modelId);
    if (direct) return direct;
    for (const candidate of modelCache.values()) {
      if (candidate.provider !== providerName) continue;
      if (candidate.name === modelId) return candidate;
    }
    return undefined;
  };

  /**
   * ACL модели по каталогу (`ModelConfig.access`): `undefined` — записи нет,
   * не блокируем (как и у `resolveModelEnabled`). Тот же резолвер получают
   * HTTP-приём промпта, WS-канал, список каталога и движок.
   */
  const resolveModelAccess = (
    providerName: string,
    modelId: string,
  ): ModelAccessHolder | undefined => findCatalogModel(providerName, modelId);

  /**
   * Шов ACL моделей для точек входа (HTTP-фабрики, WS-канал, движок): каталог
   * по паре + роли владельца из профиля — один объект, чтобы правила доступа не
   * разъехались между путями (инвариант 16: принципал выводится в core, а не в
   * каждом обработчике).
   *
   * `ownerRoles` — роли из профиля владельца (`ProfileStore.loadProfile`): нужны
   * путям без снимка запроса — cron/таймеры/фон и «чужой» ADMIN в сессии
   * пользователя. Групп у владельца вне снимка нет (их взять неоткуда —
   * fail-closed, осознанно).
   */
  const modelAccessGate: ModelAccessGate = {
    lookup: resolveModelAccess,
    ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
    // Локального владельца standalone в managed нет: иначе `local`-сессии из
    // импортированных данных получали бы `ADMIN`-bypass ACL в многопользовательском
    // инстансе (`MODEL_ACCESS_BYPASS_ROLES`).
    isLocalOwner: () => false,
  };

  /**
   * Принципал владельца сессии для ACL моделей
   * (`resolveSessionModelAccessPrincipal`) — **единственное** правило «кого
   * проверяем»: снимок ролей/групп сообщения (ADR-140 Ф2, зафиксирован при
   * приёме ввода), иначе роли профиля владельца через тот же гейт.
   */
  const resolveModelAccessPrincipal = async (
    session: { ownerId?: string; userId?: string },
    message?: Message,
  ): Promise<ModelAccessPrincipal | null> => resolveSessionModelAccessPrincipal({
    session,
    ...(message?.principal ? { snapshot: message.principal } : {}),
    gate: modelAccessGate,
  });

  return {
    providerCache,
    // PROP-145 (шаг 3b): кэш разрешённых ключей провайдеров (env > vault >
    // legacy) — пересобирается роутами каталога после мутации ключа/ссылки.
    providerApiKeys,
    modelCache,
    providerLoader,
    modelLoader,
    modelWindowLoader,
    summarizationConfig,
    modelPriceLoader,
    // ADR-115: модальности модели — из её конфига (общий резолвер инстанса).
    resolveModelModalities,
    resolveModelCompatibility,
    resolveModelMaxOutputTokens,
    providerAvailability,
    resolveModelEnabled,
    resolveModelAccess,
    resolveModelAccessPrincipal,
    modelAccessGate,
  };
}
