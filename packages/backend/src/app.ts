// Фабрика backend-приложения (гибридный режим, Часть 11).
// Строит Hono-app (конфиг → auth → stores → orchestrator → routes) без
// прослушивания порта. main.ts — тонкий entrypoint: вызывает фабрику, слушает
// порт и обрабатывает graceful shutdown. Поведение процесса при запуске
// main.ts не меняется: те же CORS, auth, роуты, WebSocket /ws/events.
//
// Фабрика переопределяет конфигурацию через process.env (SYNTH_DATA_DIR,
// SYNTH_AUTH_DEBUG, SYNTH_API_KEY, SYNTH_PORT, SYNTH_PROVIDER_*) на время
// построения приложения и восстанавливает окружение после — это позволяет
// тестам поднимать изолированный backend in-process с debug auth и
// фейковыми провайдерами без OIDC.
//
// ADR-095 (шаг 4b): фасад-композиция — зависимости (`app/deps.ts`), порядок
// монтирования роутов (`app/mount-routes.ts`), SSE-хаб (`app/sse-events.ts`),
// HTTP/WS-адаптер (`app/listen.ts`). Экспорты и поведение прежние.

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { createMiddleware } from 'hono/factory';
import {
  applyBootstrapServiceKeys,
  // A2 «Живой обрыв связи с БД»: шов детекта обрыва (ошибка запроса → 503
  // STORAGE_UNAVAILABLE + `disconnected`), состояние связи для `/health`,
  // единая проводка (событие `storage.state`, метрики, проба, таймер рестарта).
  attachStorageRuntimeWiring,
  createHealthRoutes,
  createHttpMetricsMiddleware,
  createMetricsRoutes,
  createStorageErrorHandler,
  getStorageRuntimeState,
  // TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — живое состояние процесса:
  // его читают `createAuthMiddleware` и роут `/api/v2/settings/auth`.
  createLiveSessionMaxAge,
  KeyRateLimiter,
  createAddonUiAwareCors,
  getServiceCredential,
  isAddonUiDeferredAuthRequest,
  MetricsRegistry,
  registerProcessMetrics,
  resolveMetricsEnabled,
  resolveMetricsTokenAsync,
  resolvePluginServerPolicy,
  setProjectForbiddenMessage,
  setSynthReady,
  // Прогрев MCP-соединений при старте — тот же шов, что у standalone
  // (`server/app/mcp-warmup.ts` в core).
  warmupMcpServers as runMcpWarmup,
} from '@itphx/synth-core';
import type {
  EventBus, SessionManager, QueueProcessorManager, ChatOrchestrator, ProjectRepository,
  SettingsRepository, EventRouter, RequestSessionService, EventBindingRepository,
  EventJournalRepository, EventIngress, ScheduleRepository, SchedulerService,
  WebhookRepository, WebhookService, StorageContext, PluginRuntime, McpManager,
  SyncPluginPipelinesResult,
} from '@itphx/synth-core';
import { createStorageDegradedGuard, createStorageStatusRoutes } from '@itphx/synth-core/server/storage-degraded.js';
import { resolveStorageLostConnectionRestartAfterMs } from '@itphx/synth-shared';
import { loadBackendConfig } from './lib/app-config.js';
import type { BackendConfig } from './lib/app-config.js';
import { resolveCorsOrigin } from './lib/cors.js';
import { createAuthMiddleware } from './auth/middleware.js';
import type { AuthKit } from './auth/middleware.js';
import { requirePluginTokenBinding } from './auth/plugin-scope.js';
import { createAuthRoutes } from './routes/auth.js';
import { t } from './lib/i18n.js';
import type { EventHub } from './events/hub.js';
import { createBackendDeps, createBackendStorage } from './app/deps.js';
import { mountBackendRoutes } from './app/mount-routes.js';
import { isPublicApiV2Path } from './app/public-routes.js';
import { createBackendListen } from './app/listen.js';

export interface CreateBackendAppOptions {
  /** Путь к config.yaml (по умолчанию — каскадный поиск, как в main.ts). */
  configPath?: string;
  /** Каталог данных: переопределяет SYNTH_DATA_DIR на время построения. */
  dataDir?: string;
  /** Debug auth: переопределяет SYNTH_AUTH_DEBUG (тестовые ключи admin-key-123 и т.п.). */
  authDebug?: boolean;
  /** Единый API-ключ (роли из `auth.apiKeyRoles`, дефолт USER): переопределяет SYNTH_API_KEY. */
  apiKey?: string;
  /** Порт: переопределяет SYNTH_PORT. 0 — эфемерный (для тестов). */
  port?: number;
  /** Дополнительные env-переменные (например SYNTH_PROVIDER_* для провайдеров). */
  env?: Record<string, string>;
  /**
   * Инъекция часов (`epoch ms`) — **тестовый шов** B1 (срок серверной cookie-
   * сессии и переаутентификация долгоживущих каналов WS/SSE): детерминированные
   * проверки `now - iat` без ожидания реального времени. В проде не задаётся
   * (по умолчанию `Date.now`).
   */
  now?: () => number;
}

export interface BackendAppHandle {
  app: Hono;
  dataDir: string;
  port: number;
  config: BackendConfig;
  auth: AuthKit;
  eventBus: EventBus;
  eventHub: EventHub;
  sessionManager: SessionManager;
  projectStore: ProjectRepository;
  orchestrator: ChatOrchestrator;
  queueManager: QueueProcessorManager;
  settingsStore: SettingsRepository;
  /** ADR-094: реестр метрик (HTTP/процесс и доменные коллекторы). */
  metrics: MetricsRegistry;
  /** ADR-094: остановка процессных метрик и фоновых доменных коллекторов на shutdown. */
  stopMetrics: () => void;
  /**
   * A2 «Живой обрыв связи с БД»: остановка проводки состояния связи (проба
   * восстановления, таймер рестарта, подписка на события, метрики состояния).
   */
  stopStorageRuntime: () => void;
  // ADR-089: ядро маршрутизации событий и единый funnel создания сессий.
  eventRouter: EventRouter;
  requestSessionService: RequestSessionService;
  eventBindingStore: EventBindingRepository;
  eventJournal: EventJournalRepository;
  /** ADR-089: ingress-точка приёма внешних событий. */
  ingress: EventIngress;
  /**
   * ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
   * (`main.ts`) и точки для HTTP API/CLI (Ф5б-2/3).
   */
  pluginRuntime: PluginRuntime;
  /**
   * ADR-160 (Ф10): синхронизация шаблонов пайплайнов плагинов с активациями
   * хоста (старт-вызов после старт-активации в `main.ts`).
   */
  syncPluginPipelines: () => Promise<SyncPluginPipelinesResult>;
  /**
   * ADR-071 §2.5: менеджер MCP. Конфиг серверов приходит из единого реестра
   * (в т.ч. после привязки внешнего доступа к коннектору, ADR-105 Ф4).
   */
  mcpManager: McpManager;
  /**
   * Прогрев MCP-соединений (паритет со standalone): подключает серверы,
   * включённые по умолчанию (instance `enabledByDefault` + проектные
   * `project.mcp.defaultOn`, только системно включённые), — панель
   * «MCP-серверы» после рестарта показывает `подключён`, а не `не подключён`
   * до первого хода. Best-effort, не бросает. Запускается из `main.ts` после
   * `listen` (чтобы тесты, создающие приложение без `listen`, не поднимали
   * MCP-процессов).
   */
  warmupMcpServers: () => Promise<string[]>;
  // ADR-051 (срез) / ADR-089: реестр расписаний и планировщик (cron/interval).
  scheduleStore: ScheduleRepository;
  scheduler: SchedulerService;
  /** ADR-051 (срез): остановка планировщика (на graceful shutdown). */
  stopScheduler: () => void;
  /**
   * PROP-141 (Часть B): остановка движка таймеров/будильников (на graceful
   * shutdown — рядом с `stopScheduler`).
   */
  stopTimerService: () => void;
  /**
   * ADR-051 (дополнение): остановка цикла выбора лидера (на graceful shutdown —
   * после сервисов). Координатор — единственный владелец лока, поэтому
   * освобождение лидерства происходит здесь.
   */
  stopLeader: () => Promise<void> | void;
  /** ADR-089: остановка sweeper'а авто-архивации ephemeral-сессий. */
  stopEphemeralSweeper: () => void;
  /** ADR-089: остановка периодической retention-очистки журнала событий. */
  stopEventJournalPruner: () => void;
  /** ADR-102: остановка retention-очистки суточных роллапов аналитики. */
  stopAnalyticsRollupPruner: () => void;
  /**
   * Этап 1 roadmap 0.13 (блок 3): остановка retention-очистки вопросов и
   * освобождение ожиданий ответа.
   */
  stopQuestionPruner: () => void;
  /**
   * Этап 1 roadmap 0.13 (блок 4): остановка retention-очистки реестра фоновых
   * прогонов (PROP-096).
   */
  stopBackgroundRunPruner: () => void;
  /**
   * PROP-097 (блок 5b): остановка retention-очистки логов фоновых процессов.
   */
  stopProcessLogPruner: () => void;
  /** ADR-115: остановка GC осиротевших вложений сообщений. */
  stopAttachmentPruner: () => void;
  /** ADR-115 × ADR-077: остановка уборки временных каталогов медиа-раннера. */
  stopMediaTempPruner: () => void;
  /** PROP-132 (Ф3в): остановка сервиса терминалов (закрытие живых PTY). */
  stopTerminalService: () => void;
  /** ADR-052 (этап II): реестр подписок webhooks (для тестов/диагностики). */
  webhookStore: WebhookRepository;
  /** ADR-052 (этап II): движок исходящих webhooks. */
  webhookService: WebhookService;
  /** ADR-052 (этап II): остановка движка webhooks (на graceful shutdown). */
  stopWebhookService: () => void;
  /** ADR-052 (этап II): остановка retention-очистки журнала доставок. */
  stopWebhookDeliveryPruner: () => void;
  /** Egress: остановка retention-очистки журнала внешних запросов. */
  stopEgressLogPruner: () => void;
  /**
   * Поднять HTTP-сервер (+ WebSocket /ws/events) на указанном порту.
   * Порт 0 → эфемерный; возвращает фактический порт.
   */
  listen: (port?: number, host?: string) => Promise<{
    server: ReturnType<typeof createServer>;
    wss: WebSocketServer;
    port: number;
  }>;
}

/**
 * Backend-приложение Synth (managed): `createBackendApp` без прослушивания порта.
 * Фасад-композиция: зависимости — `app/deps.ts`, порядок монтирования роутов —
 * `app/mount-routes.ts`, SSE-хаб — `app/sse-events.ts`, HTTP/WS — `app/listen.ts`.
 */
export async function createBackendApp(opts: CreateBackendAppOptions = {}): Promise<BackendAppHandle> {
  // Временные env-переменные: применяются только на время построения приложения
  // (loadBackendConfig и syncProvidersFromEnv читают process.env).
  const envEntries: Array<[string, string]> = [];
  if (opts.dataDir !== undefined) envEntries.push(['SYNTH_DATA_DIR', opts.dataDir]);
  if (opts.authDebug !== undefined) envEntries.push(['SYNTH_AUTH_DEBUG', String(opts.authDebug)]);
  if (opts.apiKey !== undefined) envEntries.push(['SYNTH_API_KEY', opts.apiKey]);
  if (opts.port !== undefined) envEntries.push(['SYNTH_PORT', String(opts.port)]);
  for (const [k, v] of Object.entries(opts.env ?? {})) envEntries.push([k, v]);

  const savedEnv = new Map<string, string | undefined>();
  for (const [k, v] of envEntries) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }

  try {
    // Конфигурация
    const backendConfig = await loadBackendConfig({ configPath: opts.configPath });

    // ADR-077/ADR-135: топология исполнения — параметр запуска (инвариант 24).
    // Разрешение секции `execution` и fail-closed проверка режима — **в одном
    // месте** (`app/deps.ts`: `resolveExecutionConfig` + runtime-каталог
    // профилей + `checkExecutionMode`). Здесь только конфиг: дублирующего
    // разрешения не остаётся, а ошибка режима по-прежнему прерывает старт
    // (fail-closed: неверный `mode`/`failMode` — ошибка; `remote` без
    // адресов/пакета исполнителя/читаемого токена — старт прерывается, а не
    // «молча уходит в inline»).

    const app = new Hono();

    // A2 «Живой обрыв связи с БД»: единый обработчик ошибок (тот же, что у
    // standalone, — правила не должны расходиться): потеря связи → `503
    // STORAGE_UNAVAILABLE` с машинным кодом и состояние `disconnected`; прочие
    // ошибки — 500 с кодом `INTERNAL_ERROR` (без голого текста Hono).
    app.onError(createStorageErrorHandler({
      messages: {
        storageUnavailable: (c) => t('errors.unavailable.storageLost', undefined, c),
        internal: (c) => t('errors.internal', undefined, c),
      },
    }));

    app.use(logger());

    // ADR-096 (W2.4): единый контекст хранения — собирается до `auth`, реестр
    // service-key (`storage.serviceKeys`) нужен резолверу `synth_svc_…`; тот же
    // инстанс переиспользует `createBackendDeps` (в т.ч. `mcpRegistry`, который
    // деп сидирует instance-серверами).
    // ADR-094: контекст хранения нужен до включения метрик — runtime-настройка
    // `metrics.enabled` (`settings.json`/PG) применяется при старте.
    const storage = await createBackendStorage(backendConfig);

    // ADR-094: метрики — реестр до middleware; при `metrics.enabled=false`
    // ничего не собираем, `/metrics` отдаёт 404 (middleware не ставим).
    // Приоритет: env `SYNTH_METRICS_ENABLED` > runtime (`settings.json`) >
    // config.yaml `metrics.enabled` > default false.
    const runtimeMetrics = await storage.settings.getMetrics();
    const metricsEnabled = resolveMetricsEnabled({
      configEnabled: backendConfig.synth.metrics.enabled,
      runtimeEnabled: runtimeMetrics.enabled,
      env: process.env,
    }).enabled;
    const metrics = new MetricsRegistry();
    const stopProcessMetrics = metricsEnabled ? registerProcessMetrics(metrics) : null;
    if (metricsEnabled) app.use('*', createHttpMetricsMiddleware(metrics));

    // CORS настраивается после загрузки конфига

    // Health (без auth). ADR-098 (W5): при деградации хранилища status='degraded'
    // + блок storage (аддитивно к {status, version, time}). `degradedInfo`
    // заполняется после сборки контекста хранения ниже (до первого запроса).
    // ADR-094: `/ready` — readiness (200 и при деградации, 503 — только не готов).
    const degradedInfo: StorageContext['degraded'] | null = storage.degraded ?? null;
    let initialized = false;
    // F4 (аудит S1): эффективное состояние LLM-шлюза (`deps.gatewayConfig.enabled`,
    // с учётом runtime-тумблера из UI) — для предупреждения в `/health`/`/ready`.
    // deps создаются ниже: геттер ленивый (до сборки — поля нет).
    let depsRef: Awaited<ReturnType<typeof createBackendDeps>> | null = null;
    app.route('/', createHealthRoutes({
      getStorageDegraded: () => degradedInfo ?? null,
      // A2: состояние связи с хранилищем (аддитивные поля `storage.state` /
      // `since` / `lastOkAt`) — тот же снимок, что уходит событием `storage.state`.
      getStorageRuntimeState: () => getStorageRuntimeState(),
      // A2: backend хранения — для блока `storage.backend` и в норме (D4 приёмки).
      getStorageBackend: () => storage.kind,
      getReadiness: () => ({
        ready: initialized,
        storage: degradedInfo ? 'degraded' : 'ok',
      }),
      getLlmGatewayState: () =>
        depsRef ? (depsRef.gatewayConfig?.enabled ? 'enabled' : 'disabled') : null,
    }));

    // ADR-094: `/metrics` — до auth (скрейп по сети pod'а, опциональный bearer).
    // Токен читается на каждый запрос — правка из UI применяется без рестарта.
    app.route('/', createMetricsRoutes({
      registry: metrics,
      enabled: metricsEnabled,
      getToken: metricsEnabled
        ? () => resolveMetricsTokenAsync(backendConfig.dataDir, storage.secrets)
        : undefined,
    }));

    // Динамический CORS origin (fail-closed): явный ORIGIN через env `SYNTH_CORS_ORIGIN`;
    // иначе явный dev-флаг `SYNTH_CORS_ALLOW_ALL=true` (отражать любой origin);
    // иначе — точное совпадение с белым списком `server.allowedOrigins`.
    // Пустой белый список НЕ разрешает все origin — заголовки CORS не выставляются.
    const allowedOrigins: string[] = backendConfig.synth.server.allowedOrigins ?? [];
    const envCorsOrigin = process.env.SYNTH_CORS_ORIGIN || undefined;
    const allowAllOrigins = process.env.SYNTH_CORS_ALLOW_ALL === 'true';

    // PROP-165 §3: на путях прокси UI-панелей аддонов свой CORS-контур фабрики
    // (только `Origin: null`), глобальный CORS эти пути не трогает.
    app.use(createAddonUiAwareCors({
      origin: (origin) => resolveCorsOrigin(origin, {
        allowedOrigins,
        envOrigin: envCorsOrigin,
        allowAll: allowAllOrigins,
      }),
      credentials: true,
    }));

    // ADR-098 (W5): состояние деградации — для health/guard/диагностики
    // (уже проставлено при сборке контекста выше).
    // ADR-052 (этап I): реестр service-key — резолвер ключа `synth_svc_…`
    // нужен аутентификации (паритет с core `server/app.ts`).
    const serviceApiKeyStore = storage.serviceKeys;
    // ADR-052/O1: идемпотентный bootstrap installer-ключей из env/Secret
    // (best-effort — ошибка конфигурации не роняет старт, пишется в лог).
    await applyBootstrapServiceKeys(
      serviceApiKeyStore,
      backendConfig.synth.security.bootstrapServiceKeys ?? [],
    );
    // TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — живое состояние создаётся
    // до `createAuthMiddleware` (ему нужен геттер) и переиспользуется роутом
    // `/api/v2/settings/auth` (через контекст монтирования). Runtime читается из
    // контекста хранения — как `metrics.enabled` выше.
    const sessionMaxAge = createLiveSessionMaxAge({
      config: backendConfig.synth.auth.sessionMaxAgeMinutes,
      runtime: (await storage.settings.getAuth())?.sessionMaxAgeMinutes,
    });
    const auth = createAuthMiddleware({
      ...backendConfig.auth,
      // TTL cookie-сессии — живой (`auth.sessionMaxAgeMinutes`): приоритет env
      // `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime (`settings.json`/PG) >
      // config.yaml > 1440; читается на каждую выдачу cookie, поэтому правка из
      // админки (`PUT /api/v2/settings/auth`) применяется без рестарта.
      getSessionMaxAgeMinutes: () => sessionMaxAge.getMinutes(),
      // B1: часы процесса (тестовый шов) — от них считаются `iat` и срок сессии.
      now: opts.now,
      resolveServiceKey: async (raw) => {
        const resolved = await serviceApiKeyStore.resolveBySecret(raw);
        if (!resolved) return null;
        const key = resolved.key;
        // Best-effort отметка использования — не блокирует и не роняет запрос.
        void serviceApiKeyStore.touch(key.id).catch(() => {});
        return {
          user: {
            id: `service:${key.id}`,
            username: key.label,
            roles: [...key.roles],
            preferredLanguage: 'ru',
            createdAt: key.createdAt,
            teamRole: key.roles[0] ?? 'USER',
            notes: '',
            interviewCompleted: false,
            isLocal: false,
          },
          credential: resolved.credential,
        };
      },
    });

    // Прикрепляем пользователя ко всем запросам
    app.use('*', auth.attachUser);

    // ADR-052: per-key rate limit service-key (`rateLimitPerMinute` ключа;
    // 0/не задан — без лимита). После attachUser: `serviceKey` уже в контексте.
    const serviceKeyRateLimiter = new KeyRateLimiter(60_000);
    app.use('*', createMiddleware(async (c, next) => {
      const credential = getServiceCredential(c);
      const limit = credential?.rateLimitPerMinute ?? 0;
      if (credential && limit > 0 && !serviceKeyRateLimiter.check(credential.keyId, limit)) {
        return c.json(
          { error: { code: 'RATE_LIMITED', message: t('errors.rateLimited.serviceKey', undefined, c) } },
          429,
        );
      }
      await next();
    }));

    // Зависимости (stores/managers/оркестратор/событийное ядро/шедулер/webhooks).
    // Тот же контекст хранения, что собран до `auth`. ADR-094: реестр передаётся
    // только при `metrics.enabled` — иначе доменные коллекторы не подключаются.
    const deps = await createBackendDeps(
      backendConfig,
      storage,
      metricsEnabled ? metrics : undefined,
    );
    // F4 (аудит S1): health-геттер состояния LLM-шлюза читает эффективный конфиг
    // (`deps.gatewayConfig` — config + runtime-тумблер), который готов только здесь.
    depsRef = deps;

    // Auth routes (после profilesStore)
    app.route('/auth', createAuthRoutes(
      auth,
      backendConfig.auth,
      deps.profilesStore,
      deps.dataDir,
      deps.defaultsStore,
      // ADR-090 Ф7: сигнал о серверной политике плагинов для публичного
      // дискавери (`/auth/oidc-meta`) — только режим и признак включения
      // слоя, без списка имён.
      {
        enabled: deps.pluginRuntime.config.enabled,
        mode: deps.pluginRuntime.config.hybrid.mode,
      },
    ));

    // ADR-052: локализованный текст отказа проектной проекции service-key
    // (`403 PROJECT_FORBIDDEN`). Правило одно — core-шов
    // `checkServiceProjectProjection`, и локаль ему неизвестна; строка кладётся
    // в контекст запроса здесь, на границе, — поэтому роут-фабрики её не
    // получают опцией (раньше это была i18n-обёртка в каждой из 26 фабрик).
    // Core/standalone ничего не кладёт и получает русский дефолт.
    //
    // Стоит до fail-closed гейта: строка нужна всем роутам дерева API.
    app.use('/api/v2/*', createMiddleware(async (c, next) => {
      setProjectForbiddenMessage(c, t('errors.forbidden.projectForbidden', undefined, c));
      await next();
    }));

    // F6 (аудит §6.1) — единый fail-closed гейт на границе `/api/v2/*`.
    //
    // Роутеры создаются фабриками с `{ requireAuth }`, но сама граница
    // приложения проверку не гарантировала: новый роутер, смонтированный без
    // guard'а, становился анонимным (перепись маршрутов покрывала 3 роутера
    // из 59). Здесь — последняя проверка для всего дерева API, кроме
    // allowlist публичных путей (`app/public-routes.ts`; строго метод+путь,
    // без wildcard по префиксу).
    //
    // Порядок важен: после `attachUser` (service-key и cookie-пользователь уже
    // в контексте — `requireAuth` берёт его оттуда без повторной проверки) и
    // `/auth`-роутов, до plugin-bound guard'а (он различает только
    // service-key, аноним до него не доходит), guard'а деградации и
    // монтирования роутов. Проверок внутри обработчиков не добавляем —
    // там остаются только RBAC/область доступа (инвариант 16).
    app.use('/api/v2/*', createMiddleware(async (c, next) => {
      if (isPublicApiV2Path(c.req.method, c.req.path)) {
        await next();
        return;
      }
      // PROP-165 §3: панельный токен/`Origin: null` на прокси UI-аддона — proxyGuard фабрики.
      if (isAddonUiDeferredAuthRequest(c.req.method, c.req.path, c.req.header('authorization'), c.req.header('origin'), c.req.header('cookie'))) {
        await next();
        return;
      }
      return auth.requireAuth(c, next);
    }));

    // ADR-090 Ф7 (Уровень 2): plugin-bound service-key (`plugin_id`)
    // принимается только с заголовком `X-Synth-Plugin-Id` и тем же
    // значением, со scope `plugins:invoke` и — при
    // `plugins.hybrid.mode='allowlist'` — с именем плагина в серверном
    // allow-list. Гейт стоит на границе (после `attachUser`, где уже
    // разрешён service-кредентал), поэтому правило действует на **все**
    // серверные API, а не только на плагинные роуты. Fail-closed: ключ с
    // привязкой без корректного заголовка отвергается всегда.
    app.use('/api/v2/*', requirePluginTokenBinding(
      () => resolvePluginServerPolicy(deps.pluginRuntime.config),
    ));

    // ADR-098 (W5): деградированное хранилище — managed: доступ только роли
    // ADMIN (остальным 503 STORAGE_DEGRADED), мутации — 503 STORAGE_DEGRADED_READONLY
    // (кроме ремонтных операций maintenance). Guard — после auth-роутов (логин/health
    // не блокируются) и до admin-роутов.
    app.use('/api/*', createStorageDegradedGuard({
      getDegraded: () => degradedInfo,
      isAdmin: (c) => {
        const user = c.get('user') as { roles?: string[] } | undefined;
        return Array.isArray(user?.roles) && user.roles.includes('ADMIN');
      },
      mutationAllowlist: ['/api/v2/maintenance'],
    }));

    // ADR-098 (W5): диагностика деградации (проверка соединения + «нужен рестарт»).
    app.route('/', createStorageStatusRoutes({ getDegraded: () => degradedInfo }));

    // Роуты API v2 (порядок монтирования — как раньше, см. mount-routes.ts).
    mountBackendRoutes(app, auth, {
      config: backendConfig,
      deps,
      // TTL cookie-сессии: то же живое состояние, что у `createAuthMiddleware`.
      sessionMaxAge,
      // ADR-094: админ-раздел «Наблюдаемость» — running-флаг, реестр,
      // readiness, backend хранения и uptime.
      metrics: {
        runningEnabled: metricsEnabled,
        getRegistry: () => metrics,
        getReadiness: () => ({
          ready: initialized,
          storage: degradedInfo ? 'degraded' : 'ok',
        }),
        storageBackend: storage.kind,
        getUptimeSec: () => Math.floor(process.uptime()),
      },
    });

    // A2 «Живой обрыв связи с БД»: единая проводка рантайм-состояния хранилища —
    // публикация `storage.state` в инстансный канал, метрики состояния связи,
    // фоновая проба восстановления (тик 15 с) и таймер рестарта
    // (`storage.lostConnectionRestartAfterMs`, `0` — не перезапускать).
    // Порог читается резолвером (env `SYNTH_STORAGE_LOST_CONNECTION_RESTART_MS` >
    // config.yaml > 120 000 мс) — как в standalone.
    const storageRuntime = attachStorageRuntimeWiring({
      eventBus: deps.eventBus,
      ...(metricsEnabled ? { metrics } : {}),
      health: storage.health ? () => storage.health!() : null,
      audit: storage.maintenanceAudit,
      restartAfterMs: resolveStorageLostConnectionRestartAfterMs(backendConfig.synth, process.env),
    });

    // 404
    app.notFound((c) => {      return c.json({
        error: {
          code: 'NOT_FOUND',
          message: t('errors.notFound.route', { method: c.req.method, path: c.req.path }, c),
        },
      }, 404);
    });

    // HTTP-сервер (раздача Hono-приложения) + WebSocket /ws/events.
    const listen = createBackendListen({
      app,
      auth,
      eventHub: deps.eventHub,
      sessionManager: deps.sessionManager,
      projectStore: deps.projectStore,
      eventBus: deps.eventBus,
      queueManager: deps.queueManager,
      processMessage: deps.processMessage,
      orchestrator: deps.orchestrator,
      defaultPort: backendConfig.port,
      // ADR-106 Ф3: реестр подтверждений — ответ на `permission_reply`
      // принимает только носитель покрывающего гранта (не «кто видит сессию»).
      approvalRegistry: deps.approvalRegistry,
      // ADR-094: активные WS-соединения — в streams_active (если метрики включены).
      metrics: metricsEnabled ? metrics : undefined,
      // ACL моделей: кадр `send_message` минует HTTP-приём промпта — проверка
      // стоит в самом WS-канале (тот же шов, что у HTTP и движка).
      modelAccess: deps.modelAccessGate,
    });

    // Композиция завершена — readiness переключается в ready (ADR-094).
    initialized = true;
    if (metricsEnabled) setSynthReady(metrics, 1);
    return {
      app,
      dataDir: deps.dataDir,
      port: backendConfig.port,
      config: backendConfig,
      auth,
      eventBus: deps.eventBus,
      eventHub: deps.eventHub,
      sessionManager: deps.sessionManager,
      projectStore: deps.projectStore,
      orchestrator: deps.orchestrator,
      queueManager: deps.queueManager,
      settingsStore: deps.settingsStore,
      // ADR-094: реестр метрик и остановка процессных **и** доменных коллекторов
      // (таймеры сессий/хранилища, подписка шины, decision/journal).
      metrics,
      stopMetrics: () => {
        stopProcessMetrics?.stop();
        for (const stop of deps.stopMetricsCollectors) {
          try {
            stop();
          } catch {
            // Остановка метрик не должна ломать shutdown.
          }
        }
      },
      /**
       * A2: остановка проводки состояния связи с хранилищем (проба/таймер
       * рестарта, подписка на события и метрики) — на graceful shutdown.
       */
      stopStorageRuntime: () => storageRuntime.stop(),
      // ADR-089: ядро событий (понадобится на этапах 5–6).
      eventRouter: deps.eventRouter,
      requestSessionService: deps.requestSessionService,
      eventBindingStore: deps.eventBindingStore,
      eventJournal: deps.eventJournal,
      ingress: deps.eventIngress,
      // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация в `main.ts`
      // и точки для HTTP API/CLI (Ф5б-2/3).
      pluginRuntime: deps.pluginRuntime,
      // ADR-160 (Ф10): синхронизация шаблонов пайплайнов плагинов с активациями
      // хоста (старт-вызов после старт-активации в `main.ts`).
      syncPluginPipelines: deps.syncPluginPipelines,
      mcpManager: deps.mcpManager,
      // Прогрев MCP-соединений (паритет со standalone): см. комментарий у
      // `BackendAppHandle.warmupMcpServers`; запуск — в `main.ts` после `listen`.
      warmupMcpServers: () =>
        runMcpWarmup({
          mcpManager: deps.mcpManager,
          mcpRegistryStore: deps.mcpRegistryStore,
          projectStore: deps.projectStore,
          toolRegistry: deps.toolRegistry,
        }),
      // ADR-051 (срез) / ADR-089: реестр расписаний и планировщик.
      scheduleStore: deps.scheduleStore,
      scheduler: deps.schedulerService,
      stopScheduler: () => deps.schedulerService.stop(),
      // PROP-141 (Часть B): остановка движка таймеров/будильников.
      stopTimerService: () => deps.stopTimerService(),
      // ADR-051 (дополнение): остановка цикла выбора лидера (освобождает лок).
      stopLeader: () => deps.stopLeader(),
      stopEphemeralSweeper: deps.stopEphemeralSweeper,
      stopEventJournalPruner: deps.stopEventJournalPruner,
      stopAnalyticsRollupPruner: deps.stopAnalyticsRollupPruner,
      // Этап 1 roadmap 0.13 (блок 3): retention-очистка вопросов + ожидания.
      stopQuestionPruner: () => {
        deps.stopQuestionPruner();
        deps.questionService?.dispose();
      },
      // Этап 1 roadmap 0.13 (блок 4): retention-очистка реестра фоновых прогонов.
      stopBackgroundRunPruner: () => deps.stopBackgroundRunPruner(),
      // PROP-097 (блок 5b): retention-очистка логов фоновых процессов.
      stopProcessLogPruner: () => deps.stopProcessLogPruner(),
      // ADR-115: GC осиротевших вложений сообщений.
      stopAttachmentPruner: () => deps.stopAttachmentPruner(),
      // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера.
      stopMediaTempPruner: () => deps.stopMediaTempPruner(),
      // PROP-132 (Ф3в): остановка сервиса терминалов (закрытие живых PTY).
      stopTerminalService: () => deps.stopTerminalService(),
      // ADR-052 (этап II): реестр подписок и движок webhooks + остановка на shutdown.
      webhookStore: deps.webhookStore,
      webhookService: deps.webhookService,
      stopWebhookService: () => deps.webhookService.stop(),
      stopWebhookDeliveryPruner: () => deps.stopWebhookDeliveryPruner(),
      stopEgressLogPruner: () => deps.stopEgressLogPruner(),
      listen,
    };
  } finally {
    // Восстанавливаем окружение: env-переменные нужны только на время построения.
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
