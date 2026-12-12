/**
 * Каталог провайдеров/моделей и резолверы доступа — доменный сборщик
 * четвёртого шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После третьего шага (`app/telemetry.ts`) контейнер зависимостей остался
 * god-объектом: `createStandaloneDeps` — 3 381 строка. Четвёртый шаг собирает в
 * отдельный модуль **один контур — каталог и доступ к нему**: снимок реестров
 * провайдеров и моделей, заранее разрешённые ключи провайдеров (PROP-145),
 * загрузчики движка (провайдер, окно контекста, цены) и все резолверы, которые
 * читают этот снимок на каждый вызов: модальности/совместимость/лимит вывода
 * модели (ADR-115), доступность и включённость (fail-closed без LLM-вызова),
 * ACL моделей (принципал владельца сессии) и резолв варианта модель-группы
 * (ADR-156). Правило у них общее: они смотрят в **один** кэш каталога и обязаны
 * быть **одним** экземпляром на процесс — иначе UI показал бы одну модель, а ход
 * пошёл бы другой (или разошлись бы фильтр модальностей и лимит вывода).
 *
 * ## Что здесь
 *
 * - `providerCache`/`modelCache` — стартовые снимки реестров (`providers`/
 *   `models` порта хранения); их дополняет гибрид (`applyConnected`) уже после
 *   сборки, поэтому наружу отдаются сами карты;
 * - `providerApiKeys` (PROP-145): единый резолвер ключа провайдера
 *   (env > vault > legacy) и стартовый `refreshAll()` — **до** первого
 *   потребителя, потому что движок берёт провайдера синхронно;
 * - `providerLoader`/`modelWindowLoader`/`modelPriceLoader` и литерал
 *   `summarizationConfig` — то, что читает `ContextOptimizer` и шаги движка;
 * - резолверы по паре «провайдер/модель»: модальности, совместимость протокола,
 *   лимит вывода, доступность провайдера, включённость модели, запись каталога и
 *   ACL (`modelAccessGate` + принципал владельца), здоровье и реестр опробованных
 *   вариантов, сервис и резолвер модель-групп.
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей каталога: `ContextOptimizer` (он остаётся в `deps.ts` и
 * получает отсюда загрузчики, а `resolveModelMaxOutputTokens` — тем же ленивым
 * замыканием), оркестратор, роуты каталога и пайплайны. Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): всё, что нужно, приходит портами
 * слоя хранения и входными зависимостями. Нет LLM-вызовов: `refreshAll()`
 * разрешает **ссылки** на секреты в vault, а не ходит к вендору.
 *
 * Порядок инициализации, все дефолты (`?? 'USD'`, `enabled === false`,
 * `undefined` вместо «нет записи»), обработка ошибок и комментарии — прежние:
 * поведение не меняется (ADR-095). Ленивость сохранена: `resolveModelGroupForSession`
 * читает проект (`projects.load`) в момент вызова, а не при сборке.
 *
 * `HybridMirrorAccessors` импортируется **только как тип** (стирается при
 * компиляции): цикла выполнения с `deps.ts` нет, контракт зеркал гибрида не
 * дублируется.
 */
import type {
  Message,
  ModelCompatibility,
  ModelConfig,
  ProviderConfig,
  SummarizationConfig,
} from '@itphx/synth-shared';
import { mergeModelCompatibility } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { ProviderLoadRegistry } from '../../engine/llm/concurrency.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { HybridMirrorAccessors } from './deps.js';
import { ProviderApiKeyCache } from '../../security/provider-api-key.js';
import {
  resolveSessionModelAccessPrincipal,
  type ModelAccessGate,
  type ModelAccessPrincipal,
} from '../../models/model-access.js';
import {
  createModelGroupAttempts,
  createModelGroupHealth,
  createModelGroupLoadProbe,
  createModelGroupService,
  type ModelGroupPairKey,
  type ModelGroupResolution,
} from '../../models/model-groups.js';
import { resolveProjectConstraints } from '../../models/project-llm.js';

/** Порты хранения, нужные каталогу и резолверам доступа (остальные не трогаем). */
type ProviderCatalogPorts = Pick<
  StorageContext,
  'providers' | 'models' | 'modelGroups' | 'projects' | 'profiles' | 'secrets'
>;

/** Зависимости сборки каталога (`deps.ts` — композиционный корень). */
export interface CreateProviderCatalogInput {
  /** Порты слоя хранения (ADR-096): каталог, модель-группы, проекты, профили, vault. */
  storage: ProviderCatalogPorts;
  /**
   * Политика зеркал гибрида — её читает `providerLoader` **в момент вызова**
   * (значения ленивые: гибрид подключается позже сборки).
   */
  accessors: Pick<HybridMirrorAccessors, 'getActiveRemoteProviderNames' | 'isBlockLocalProviders'>;
  /**
   * Планировщик обращений к провайдерам (п.9): проба загрузки модель-групп
   * читает его снимок лениво (`snapshot()`), реестр создан выше по `deps.ts`.
   */
  providerLoadRegistry: Pick<ProviderLoadRegistry, 'snapshot'>;
  /**
   * Резолвер локального владельца standalone (ADR-089/инвариант 19): принципал
   * ACL моделей считает локального владельца `ADMIN`.
   */
  localOwnerResolver: LocalOwnerResolver;
}

/**
 * Собрать каталог провайдеров/моделей и резолверы доступа.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * снимки реестров → кэш разрешённых ключей (`refreshAll()` здесь, до первого
 * потребителя) → загрузчики → резолверы пар → ACL → модель-группы.
 */
export async function createProviderCatalog(input: CreateProviderCatalogInput) {
  const { storage, accessors, providerLoadRegistry, localOwnerResolver } = input;
  const {
    providers: providerStore,
    models: modelStore,
    modelGroups,
    projects: projectStore,
    profiles: profilesStore,
    secrets,
  } = storage;

  const providerCache = new Map<string, ProviderConfig>();
  (await providerStore.list()).forEach((p) => {
    providerCache.set(p.name, p);
  });

  // PROP-145 (шаг 3b): ключи провайдеров живут в vault (или в env), а не
  // plaintext в `providers/<name>.json`. Движок получает провайдера
  // **синхронно** (`providerLoader` → `toCoreProviderConfig`), поэтому ключи
  // разрешаются заранее единым резолвером (`resolveProviderApiKey`:
  // env > vault > legacy > none), а провайдеры с неразрешимой ссылкой
  // отказывают fail-closed при первой попытке вызова (машинный код, не пустой
  // ключ). Пересборка — после мутаций каталога (`onApiKeysChanged`).
  const providerApiKeys = new ProviderApiKeyCache({
    load: (name) => providerCache.get(name) ?? null,
    names: () => [...providerCache.keys()],
    secrets,
    env: process.env,
  });
  await providerApiKeys.refreshAll();

  const modelCache = new Map<string, ModelConfig>();
  (await modelStore.list()).forEach((m) => {
    modelCache.set(m.id, m);
  });

  // Гибрид: remote-провайдер/модели инъектируются в кэши в applyConnected()
  // (после успешного runtime-подключения), а не при создании приложения.

  // Загрузчик провайдеров для движка: при политике remoteLlm=server разрешены
  // ТОЛЬКО зеркала серверных провайдеров (blockLocalProviders ставится в
  // applyConnected); при remote.llm=local локальные провайдеры остаются доступны.
  const providerLoader = (name: string): ProviderConfig | null => {
    if (accessors.isBlockLocalProviders() && accessors.getActiveRemoteProviderNames().size > 0
      && !accessors.getActiveRemoteProviderNames().has(name)) return null;
    const provider = providerCache.get(name);
    // Fail-closed: отключённый администратором провайдер не создаётся ни в чате,
    // ни в ретраях, ни в пайплайнах/эмбеддингах/суммаризации.
    if (!provider || provider.enabled === false) return null;
    // PROP-145 (шаг 3b): `apiKey` в отдаваемом конфиге — уже разрешённое
    // значение (env > vault > legacy); при неразрешимой ссылке — ошибка с
    // машинным кодом (fail-closed вместо вызова API без ключа).
    return providerApiKeys.apply(provider);
  };

  // Загрузчик сохранённого контекстного окна модели (ModelConfig.contextWindow)
  const modelWindowLoader = (modelName: string): number => {
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 0;
      }
    }
    return 0;
  };

  const summarizationConfig: SummarizationConfig = {
    provider: '',
    model: '',
    temperature: 0.3,
    promptFile: 'SUMMARIZER',
  };

  const modelPriceLoader = (modelName: string) => {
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
   * Запись каталога по паре — тот же поиск, что у `resolveModelEnabled` (один
   * разбор пары на все проверки).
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
   * не блокируем (как и у `resolveModelEnabled`).
   */
  const resolveModelAccess: (
    providerName: string,
    modelId: string,
  ) => Pick<ModelConfig, 'access'> | undefined = (providerName, modelId) => findCatalogModel(providerName, modelId);

  /**
   * Принципал владельца сессии для ACL моделей (`resolveSessionModelAccessPrincipal`).
   *
   * Источники: снимок ролей/групп сообщения (ADR-140 Ф2 — зафиксирован при приёме
   * ввода), иначе роли профиля владельца, а для локального владельца standalone —
   * `ADMIN` (инвариант 19). Групп вне снимка нет — для автоматизаций
   * (cron/таймеры/фон) ограничение «только по группам» fail-closed (осознанно).
   */
  const resolveModelAccessPrincipal = async (
    session: { ownerId?: string; userId?: string },
    message?: Message,
  ): Promise<ModelAccessPrincipal | null> => resolveSessionModelAccessPrincipal({
    session,
    ...(message?.principal ? { snapshot: message.principal } : {}),
    gate: {
      ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
      isLocalOwner: (ownerId) => localOwnerResolver.isLocalOwner(ownerId),
    },
  });

  /**
   * Шов ACL моделей для точек входа (HTTP-фабрики, WS, движок): каталог по паре
   * + принципал владельца — один объект, чтобы правила не разъехались.
   */
  const modelAccessGate: ModelAccessGate = {
    lookup: resolveModelAccess,
    ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
    isLocalOwner: (ownerId) => localOwnerResolver.isLocalOwner(ownerId),
  };

  // ADR-156: модель-группы (балансиры «одна логическая модель — несколько пар»).
  //
  // Резолв варианта — один шов на все пути (граница хода в движке и приём
  // сообщения в HTTP): тот же сервис, тот же каталог (`providerCache`/
  // `modelCache`), тот же ACL (принципал владельца) и те же проектные
  // ограничения — иначе UI показал бы одну модель, а ход пошёл бы другой.
  const modelGroupHealth = createModelGroupHealth();
  // ADR-156: реестр опробованных в ходу вариантов — топливо failover на повторе
  // шага (первый вызов упал retryable-ошибкой → повтор идёт следующим живым
  // вариантом, а не в тот же лимит). Состояние процесса, ключ — сессия + ход,
  // поэтому рестарт/новая реплика начинают список заново.
  const modelGroupAttempts = createModelGroupAttempts();
  const modelGroupService = createModelGroupService({
    groups: modelGroups,
    // `undefined` — провайдера нет в кэше каталога (не отбраковываем: каталог
    // может быть не догружен); `null` — его нет вовсе.
    provider: (name) => {
      const provider = providerCache.get(name);
      return provider ? { enabled: provider.enabled !== false, concurrency: provider.concurrency } : undefined;
    },
    model: (providerName, modelId) => findCatalogModel(providerName, modelId),
    load: createModelGroupLoadProbe(
      () => providerLoadRegistry.snapshot(),
      { concurrencyOf: (name) => providerCache.get(name)?.concurrency },
    ),
    health: modelGroupHealth,
  });
  /**
   * ADR-156: разрешить вариант группы для сессии — принципал владельца и
   * проектные ограничения считаются здесь, а не у каждого вызывающего.
   */
  const resolveModelGroupForSession = async (args: {
    groupId: string;
    session: { ownerId?: string; userId?: string; projectId?: string };
    exclude?: readonly ModelGroupPairKey[];
  }): Promise<ModelGroupResolution> => {
    const project = args.session.projectId
      ? await projectStore.load(args.session.projectId).catch(() => null)
      : null;
    return await modelGroupService.resolve(args.groupId, {
      principal: await resolveModelAccessPrincipal(args.session),
      projectConstraints: resolveProjectConstraints(project),
      ...(args.exclude && args.exclude.length > 0 ? { exclude: args.exclude } : {}),
    });
  };

  return {
    providerCache,
    // PROP-145 (шаг 3b): кэш разрешённых ключей провайдеров (env > vault >
    // legacy) — пересобирается роутами каталога после мутации ключа/ссылки.
    providerApiKeys,
    modelCache,
    providerLoader,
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
    modelGroupHealth,
    modelGroupAttempts,
    modelGroupService,
    resolveModelGroupForSession,
  };
}
