/**
 * Контур плагинов — доменный сборщик тринадцатого шага декомпозиции
 * `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После двенадцатого шага (`app/move-archive-services.ts`) контейнер
 * зависимостей остался god-объектом: `createStandaloneDeps` — 2 461 строка.
 * Тринадцатый шаг собирает в отдельный модуль **слой расширений со стороны
 * хоста**: кто исполняет код плагина (менеджер процессов), чем плагин считает
 * эмбеддинги (сервис фасада через Gateway) и что именно активируется при старте
 * (рантайм установки/активации). Правило, по которому они стоят рядом, одно:
 * это три зависимости **одного** объекта `PluginRuntime`, и две из них
 * (менеджер процессов, эмбеддинги) живут ровно для него — наружу из `deps.ts`
 * уходит только сам рантайм.
 *
 * ## Что здесь
 *
 * - `pluginProcessManager` (`PluginProcessManager`) — транспорты исполнения
 *   плагина: `inline` — код в процессе core, `remote` — отдельный процесс на
 *   loopback (менеджер поднимает его сам). Нужен и хосту (выбор транспорта), и
 *   рантайму (гашение процессов при остановке инстанса, `stopAll()` в
 *   `dispose`). Секреты — `{dataDir}/secrets` плюс vault-порт (PROP-145 фаза 5c:
 *   токен плагинов — запись vault, файл `secrets/plugin-token` — материализация
 *   для реплик на общем PVC);
 * - `pluginEmbed` (`PluginEmbedFn`) — сервис эмбеддингов фасада
 *   (`facade.embed`). Эмбеддинги плагина идут **тем же** путём, что остальные
 *   LLM-вызовы: провайдер создаётся `ProviderFactory`, оборачивается в
 *   `GatewayProvider` (`orchestrator.wrapProviderWithGateway`) — значит,
 *   работают guard'ы, обфускация, rate-limit, аудит и embedding-фаза фильтров
 *   `llmFilters` (инвариант 3, ADR-036). Плагин провайдера напрямую не достаёт.
 *   Провайдер/модель приходят из фасада: конфиг инстанса
 *   (`plugins.embeddingProvider`/`plugins.embeddingModel`) с перекрытием
 *   аргументом вызова; `GatewayProvider.embed` принимает **одну** строку —
 *   батча в v1 нет, поэтому цикл по текстам;
 * - `pluginRuntime` (`PluginRuntime`) — старт-активация установленного
 *   (`plugins.lock.json` — источник истины), список со статусом активации и
 *   точки `activate`/`deactivate` для HTTP API/CLI (Ф5б-1/2/3). Реестры — **те
 *   же** экземпляры, что у оркестратора: блоки промпта (`promptBlocks`), фильтры
 *   LLM-вызовов (`orchestrator.getLlmFilters()`) и инструменты (`toolRegistry`).
 *   `executionEnabled=false` (дефолт) → `activateInstalled()` — no-op.
 *   Порты памяти (PROP-047 §2.1) отдаются фасаду **scoped** (namespace навязывает
 *   хост), телеметрия recall — ADR-107, `memoryEvents: eventBus` — инвариант 27
 *   (мутация памяти плагином публикует `memory.updated`), серверная политика
 *   гибрида — Ф7 (ADR-090, Уровень 1 — cooperative).
 *
 * ## Чего здесь нет
 *
 * Слияния эффективного конфига слоя (`mergePluginsConfig`): оно делается **выше**
 * по `deps.ts` — бюджеты слоя (`promptBlockMaxChars`/`llmFilterTimeoutMs`) нужны
 * композеру и реестру фильтров ещё при сборке оркестратора, поэтому сюда
 * приходит готовый снимок (`pluginsConfig`), а не `config`. Нет
 * `processMessage`/`resumeAfterQuestion` (оркестратор и событийный контур —
 * следующие шаги), нет HTTP-роутов плагинов/пакетов (`routes/plugins*`,
 * `routes/packs*`), нет `PromptBlockRegistry` (реестр создаётся выше и
 * передаётся), нет самого `orchestrator`. Нет обращений к `$SYNTH_DATA_DIR` в
 * обход портов (ADR-096): аудит и lock плагинов, vault-секреты и порты памяти
 * приходят из контекста хранения, `dataDir` нужен ровно раскладке слоя
 * (`resolvePluginLayout`) и каталогу секретов менеджера процессов.
 *
 * ## Late-bound
 *
 * Ничего: все входы собраны **выше** по `deps.ts` — реестры, оркестратор (обёртка
 * Gateway и фильтры), загрузчики провайдеров/совместимости, шина событий и
 * телеметрия памяти. Динамика сохранена прежними замыканиями: `providerLoader`
 * читается в момент вызова `facade.embed` (политика зеркал гибрида — живая), а
 * `getServerPluginPolicy` передаётся **функцией** — рантайм спрашивает политику
 * сервера при каждой активации, а не один раз при сборке.
 *
 * Порядок инициализации (менеджер процессов → эмбеддинги → рантайм), дефолты
 * (`join(dataDir, 'secrets')`, спреды `...(x ? { x } : {})`), проверки и
 * комментарии (ADR-090 WP-F/Ф4б-2/Ф5б-1/Ф5б-2/Ф7, PROP-145 фаза 5c, PROP-047
 * §2.1, ADR-107, ADR-036) — прежние: поведение не меняется (ADR-095).
 */
import { join } from 'node:path';
import { SYNTH_VERSION } from '@itphx/synth-shared';
import type {
  ModelCompatibility,
  PluginsConfig,
  PluginServerPolicy,
  ProviderConfig,
} from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import type { ToolRegistry } from '../../engine/tools/registry.js';
import type { PromptBlockRegistry } from '../../engine/context/prompt-block-registry.js';
import type { EventBus } from '../../events/bus.js';
import type { MemoryTelemetryRecorder } from '../../metrics/collectors/memory.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { PluginSecretsConfig } from '../../engine/plugins/secrets-service.js';
import { ProviderFactory } from '../../providers/index.js';
import { toCoreProviderConfig } from '../../engine/router/index.js';
import { PluginFacadeError } from '../../engine/plugins/activation.js';
import type { PluginEmbedFn } from '../../engine/plugins/activation.js';
import { createInlinePluginLoader } from '../../engine/plugins/inline-loader.js';
import { resolvePluginLayout } from '../../engine/plugins/layout.js';
import { PluginRuntime } from '../../engine/plugins/runtime.js';
import { createRemotePluginLoader } from '../../engine/plugins/remote/loader.js';
import { PluginProcessManager } from '../../engine/plugins/remote/process.js';

/**
 * Порты хранения, нужные контуру плагинов (остальные не трогаем): журнал аудита
 * и lock-файл слоя (источник истины «что установлено»), vault-секреты (токен
 * удалённых плагинов, PROP-145 фаза 5c) и порты памяти инстанса (scoped-доступ
 * фасада, PROP-047 §2.1).
 */
type PluginPorts = Pick<
  StorageContext,
  | 'pluginAudit'
  | 'pluginLock'
  | 'secrets'
  | 'memoryFacts'
  | 'memoryIndexes'
  | 'projects'
  | 'securityAudit'
>;

/** Зависимости сборки контура плагинов (`deps.ts` — композиционный корень). */
export interface CreatePluginServicesInput {
  /** Каталог данных инстанса: раскладка слоя плагинов и каталог секретов. */
  dataDir: string;
  /**
   * ADR-079: home-каталог инстанса — корень раскладки слоя плагинов
   * (`<home>/plugin`); без него — `{dataDir}/plugin`.
   */
  home?: string | null;
  /**
   * **Эффективный** конфиг слоя плагинов: `config.yaml` (+env) поверх
   * runtime-настроек (`settings.json`/PG). Слияние сделано выше по `deps.ts` —
   * бюджеты слоя нужны оркестратору (ADR-090 Ф5б-2), при этом рантайм
   * собирается при старте (применение — рестартом, инвариант 24).
   */
  pluginsConfig: PluginsConfig;
  /** Порты слоя хранения (ADR-096): аудит/lock слоя, vault-секреты, память. */
  storage: PluginPorts;
  /**
   * Оркестратор — держатель Gateway-обёртки и реестра фильтров LLM-вызовов:
   * эмбеддинги фасада идут **только** через него (инвариант 3, ADR-036).
   */
  orchestrator: ChatOrchestrator;
  /** **Тот же** экземпляр, что у композера/оркестратора (точка `promptBlocks`). */
  promptBlocks: PromptBlockRegistry;
  /** **Тот же** реестр инструментов, что у оркестратора и permission-слоя. */
  toolRegistry: ToolRegistry;
  /** Загрузчик записи провайдера (fail-closed: отключённый админом — `null`). */
  providerLoader: (name: string) => ProviderConfig | null;
  /** Совместимость пары провайдер/модель (ADR-117) — та же, что у хода. */
  resolveModelCompatibility: (providerName: string, modelId: string) => ModelCompatibility | undefined;
  /** Шина событий инстанса: `memory.updated` при мутации памяти плагином. */
  eventBus: EventBus;
  /** ADR-107: телеметрия recall-запросов памяти (`undefined` без метрик). */
  memoryTelemetry: MemoryTelemetryRecorder | undefined;
  /**
   * ADR-090 Ф7: серверная политика плагинов удалённого сервера (гибрид).
   * Не задана или вернула `null` — политика не применима (standalone/managed):
   * поле `serverPolicy` в API не отдаётся. `undefined` — сервер недоступен или
   * политика неизвестна: плагины работают в режиме cooperative и помечаются
   * «не проверен сервером».
   */
  getServerPluginPolicy?: () =>
    | PluginServerPolicy
    | undefined
    | null
    | Promise<PluginServerPolicy | undefined | null>;
  /**
   * Менеджер сессий — источник карты обфускации для `facade.secrets`
   * (ADR-160 Ф7, S13 п1).
   */
  sessionManager: SessionManager;
  /** Сужающий слой Authority для `canUseSecret` (PROP-145 фаза 5d). */
  secretAuthority?: SecretUseAuthorityGate;
  /** Режим инстанса (standalone → локальный владелец ADMIN, инвариант 19). */
  instanceMode?: 'standalone' | 'managed' | 'hybrid';
  /** Политика секретов при записи факта плагина (default `'reject'`). */
  memorySecretPolicy?: 'reject' | 'mask' | 'off';
}

/**
 * Собрать контур плагинов: менеджер процессов, эмбеддинги фасада и рантайм.
 *
 * Порядок — как в прежнем блоке `deps.ts`: менеджер процессов → сервис
 * эмбеддингов → рантайм (он получает оба предыдущих). Наружу отдаются все три:
 * `pluginRuntime` раскладывается в объект зависимостей (его получают старт
 * `main.ts` и точки HTTP API/CLI), `pluginProcessManager` и `pluginEmbed` — для
 * полноты домена (это ровно те зависимости, из которых собран рантайм).
 */
export function createPluginServices(input: CreatePluginServicesInput) {
  const {
    dataDir,
    home,
    pluginsConfig,
    storage,
    orchestrator,
    promptBlocks,
    toolRegistry,
    providerLoader,
    resolveModelCompatibility,
    eventBus,
    memoryTelemetry,
    getServerPluginPolicy,
    sessionManager,
    secretAuthority,
    instanceMode,
    memorySecretPolicy,
  } = input;
  const {
    pluginAudit,
    pluginLock,
    secrets,
    memoryFacts,
    memoryIndexes,
    projects,
    securityAudit,
  } = storage;

  // ADR-160 Ф7 (S13 п1): сервис секретов фасада — обфускация/деобфускация
  // поверх карты обфускации сессии и vault-резолвера; карта/ссылки сессии
  // читаются через `sessionManager`, значения vault — через порт секретов.
  const pluginSecrets: PluginSecretsConfig = {
    sessionManager,
    ...(secrets ? { vaultSecrets: secrets } : {}),
    ...(projects ? { loadProject: (projectId: string) => projects.load(projectId) } : {}),
    ...(instanceMode ? { instanceMode } : {}),
    ...(secretAuthority ? { authority: secretAuthority } : {}),
    ...(securityAudit ? { audit: securityAudit } : {}),
  };

  // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
  // (`plugins.lock.json` — источник истины), список со статусом активации и
  // точки `activate`/`deactivate` для HTTP API/CLI (Ф5б-2/3). Реестры — **те же**
  // экземпляры, что у оркестратора: блоки промпта (`promptBlocks` выше), фильтры
  // LLM-вызовов (`getLlmFilters()`) и инструменты (`toolRegistry`).
  // `executionEnabled=false` (дефолт) → `activateInstalled()` — no-op.
  // Ф4б-2: транспорты исполнения плагина. `inline` — код в процессе core;
  // `remote` — отдельный процесс на loopback (менеджер поднимает его сам).
  // Менеджер процессов нужен и хосту (выбор транспорта), и рантайму (гашение
  // процессов при остановке инстанса).
  const pluginProcessManager = new PluginProcessManager({
    secretsDir: join(dataDir, 'secrets'),
    // PROP-145 (фаза 5c): токен плагинов — в vault (источник истины), файл
    // `secrets/plugin-token` — материализация для реплик на общем PVC.
    secrets,
    logger: { warn: (message: string) => console.warn(`[plugin-process] ${message}`) },
  });

  // ADR-090 (WP-F): сервис эмбеддингов фасада (`facade.embed`).
  //
  // Эмбеддинги плагина идут **тем же** путём, что и остальные LLM-вызовы:
  // провайдер создаётся `ProviderFactory`, оборачивается в `GatewayProvider`
  // (`orchestrator.wrapProviderWithGateway`) — значит, работают guard'ы,
  // обфускация, rate-limit, аудит и embedding-фаза фильтров `llmFilters`
  // (инвариант 3, ADR-036). Плагин провайдера напрямую не достаёт.
  //
  // Провайдер/модель приходят из фасада: конфиг инстанса
  // (`plugins.embeddingProvider`/`plugins.embeddingModel`) с перекрытием
  // аргументом вызова. `GatewayProvider.embed` принимает **одну** строку —
  // батча в v1 нет, поэтому цикл по текстам.
  const pluginEmbed: PluginEmbedFn = async (texts, opts) => {
    const providerName = opts?.provider?.trim() ?? '';
    if (!providerName) {
      throw new PluginFacadeError(
        'plugin.embedding_not_configured',
        'Эмбеддинги не сконфигурированы: задайте plugins.embeddingProvider ' +
          '(или передайте провайдера в вызове facade.embed).',
      );
    }
    const sharedConfig = providerLoader(providerName);
    if (!sharedConfig) {
      throw new PluginFacadeError(
        'plugin.embedding_not_configured',
        `Провайдер «${providerName}» не найден в инстансе — эмбеддинги недоступны.`,
      );
    }
    const model = opts?.model?.trim() || sharedConfig.defaultModel || '';
    const provider = orchestrator.wrapProviderWithGateway(
      ProviderFactory.create(
        providerName,
        toCoreProviderConfig(sharedConfig, model, undefined, resolveModelCompatibility(providerName, model)),
      ),
    );
    const vectors: number[][] = [];
    for (const text of texts) {
      vectors.push(await provider.embed(text));
    }
    return vectors;
  };

  const pluginRuntime = new PluginRuntime({
    layout: resolvePluginLayout({ dataDir, home, env: process.env }),
    config: pluginsConfig,
    hostVersion: SYNTH_VERSION,
    audit: pluginAudit,
    lock: pluginLock,
    promptBlocks,
    llmFilters: orchestrator.getLlmFilters(),
    tools: toolRegistry,
    // PROP-047 §2.1: порты памяти инстанса — фасад плагина отдаёт **scoped**
    // доступ (namespace навязывает хост). Порты обязательны в
    // `StorageContext`, поэтому сервис доступен всегда.
    memory: {
      memoryFacts,
      memoryIndexes,
    },
    loaders: {
      inline: createInlinePluginLoader(),
      remote: createRemotePluginLoader({ processManager: pluginProcessManager }),
    },
    processManager: pluginProcessManager,
    // ADR-090 (WP-F): сервис эмбеддингов фасада — через Gateway (инвариант 3).
    embed: pluginEmbed,
    // ADR-107: телеметрия recall/search-запросов памяти
    // (`synth_memory_recall_*`).
    ...(memoryTelemetry ? { memoryTelemetry: memoryTelemetry.recordRecall } : {}),
    // Инвариант 27: мутации памяти плагином публикуют `memory.updated`
    // (chokepoint — scoped-обёртка портов, `engine/plugins/scoped-memory.ts`).
    memoryEvents: eventBus,
    // ADR-160 Ф7: секреты фасада + политика секретов при записи факта.
    secrets: pluginSecrets,
    ...(memorySecretPolicy ? { memorySecretPolicy } : {}),
    // Ф7 (ADR-090): серверная политика плагинов в гибриде (Уровень 1 —
    // cooperative). Не задана или возвращает `null` — серверная политика не
    // применима: поле `serverPolicy` в API не отдаётся (standalone/managed).
    ...(getServerPluginPolicy
      ? { serverPolicy: getServerPluginPolicy }
      : {}),
  });

  return {
    // Ф4б-2: менеджер процессов удалённых плагинов — тот же экземпляр у хоста
    // (выбор транспорта) и у рантайма (`dispose` → `stopAll()`).
    pluginProcessManager,
    // ADR-090 (WP-F): эмбеддинги фасада — только через Gateway (инвариант 3).
    pluginEmbed,
    // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
    // (`main.ts`) и точки для HTTP API/CLI (Ф5б-2/3). `host`+`installer` внутри.
    pluginRuntime,
  };
}
