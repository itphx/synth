// Сборка зависимостей backend: хранилища, менеджеры, оркестратор, событийное
// ядро (ADR-089), планировщик (ADR-051), webhooks (ADR-052), скиллы/команды
// (ADR-126), runtime-настройки (ADR-005/023).
// Вынесено из `app.ts` (ADR-095, шаг 4b) — «вынос по швам», без изменения поведения.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ToolsDisabledConfig, ToolsMode, DecisionConfig,
} from '@itphx/synth-shared';
import {
  ensureDataDir, resolveDefaultWorkspace, resolveSecretKey, resolveStorageBackend,
  resolvePostgresConfig, resolvePostgresPassword, resolveDeprecatedDegradedMode, resolveStorageFallbackDir,
  resolveStorageRecovery,
  resolveExecutionConfig,
  readTlsRuntimeSettings,
} from '@itphx/synth-shared';
// ADR-135: применение runtime-каталога профилей исполнения (runtime > config;
// env/CLI выше — их разрешает `resolveExecutionConfig`, ADR-023).
import { applyExecutionRuntimeSettings, resolvePromptInjection } from '@itphx/synth-shared/config';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import {
  ContextOptimizer,
  enqueueUserMessage,
  // ADR-157: бюджеты — оценщик расхода (роллапы + дельта) и служба-шов
  // собираются в `app/budget-services.ts` (шаг B10).
  createToolRegistry, createAgentRegistry,
  hiddenMcpServersForExecution,
  // ADR-077: fail-closed проверка режима исполнения при старте (единственное
  // место в backend — `app.ts` секцию не разрешает повторно).
  checkExecutionMode,
  DEFAULT_AGENT_ID, registerStoredAgents, migrateLegacyStoredAgents,
  AuditLogger, mergeLlmGatewayConfig, mergeSecurityConfig,
  mergeDecisionConfig, mergePluginsConfig,
  // ADR-135: чтение runtime-каталога профилей исполнения (`/settings/execution`).
  readExecutionRuntimeSettings,
  SkillService, resolveProjectSkillSeed,
  CommandService,
  SnippetService,
  assertInstanceDataNotTooNew,
  // PROP-137 Ф1: fail-closed проверка записи в каталог данных — до сборки
  // хранилища (общая реализация в core, ADR-096: хранилище — только порты).
  assertDataDirWritable,
  applyStartupMigrations,
  applyPendingRestore,
  // PROP-145 (фаза 5a): идемпотентный перенос материала SSH-ключей в vault
  // (best-effort при старте: поведение ключей не меняется) + лог-хелпер.
  applyStartupSshKeysMigration,
  // PROP-145 (фаза 5b): идемпотентный перенос signing-секретов webhook-подписок в
  // vault (best-effort при старте; паритет со standalone-core).
  applyStartupWebhookSecretsMigration,
  // PROP-145 (фаза 5c): bootstrap инстансных секретов (токен `/metrics`, пароли
  // прокси) — файл-материализация → запись vault (значения не логируются).
  bootstrapInstanceSecrets,
  proxyPasswordProfileNames,
  warning,
  // ADR-089: событийный контур (Router, funnel, ingress, медиа/вложения) собран
  // в `app/event-ingress.ts` (шаг B13); сборка оркестратора (включая реестр
  // подтверждений ADR-106 Ф3 и снимок инстанса) — `app/orchestrator-services.ts`
  // (шаг B14).
  // PROP-141 (Часть D): сервис переноса сессии между проектами собирается в
  // `app/move-archive-services.ts` (шаг B11).
  // ADR-155 (аддендум B1): boot-восстановление вопросов (снять «осиротевшие»,
  // перевзвести ожидание возобновляемых сессий) и шов «ответ → продолжение хода».
  recoverQuestionsOnBoot,
  createQuestionAnswerContinuation,
  // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов — retention.
  startBackgroundRunPruner,
  // PROP-097 (блок 5b): сервис фоновых шелл-процессов + retention логов.
  ProcessService,
  startProcessLogPruner,
  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
  ScriptService,
  // ADR-115: GC осиротевших вложений сообщений. Уборка вложений и временных
  // каталогов медиа — в `app/telemetry.ts` (ADR-095, шаг B3); медиа-раннер
  // (ffmpeg inline/remote) и серверные миниатюры — `app/event-ingress.ts` (B13).
  // ADR-114: сервис worktree (per-session рабочий каталог) + публикация
  // `worktree.updated` в канал проекта (ADR-162).
  WorktreeService,
  publishWorktreeUpdated,
  startWorktreeSweeper,
  createStorageContextAsync,
  initTlsTrust,
  applyStartupProxyConfig,
  // ADR-094/ADR-077: метрики пула исполнителей (`synth_executor_*`).
  createExecutorMetricsCollector,
  // ADR-136/ADR-126 §5: парная запись `finished` по терминальному переходу
  // фонового скрипта.
  createScriptRunAuditFinisher,
  AuthorityGuard,
  // PROP-145 (фаза 5d): Authority-слой как **сужающее** подкрепление шва
  // `canUseSecret` (действие `use` × цель `secret`) — гейт собирается из того же
  // guard'а, второго экземпляра слоя не появляется.
  createSecretAuthorityGate,
  // ADR-101: реестр активных прогонов (soft-lock + отмена) — общий экземпляр
  // для HTTP-роута пайплайнов и встроенных тулов агента.
  PipelineRunControl,
  // PROP-135 Ф4b-1: instance-порт (при `provider: http` — ленивый, на пул).
  createInstanceExecutionPort,
  // PROP-135 Ф4a: роутер портов исполнения (пулы/профили).
  createExecutionRouter,
  // PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула для вызовов
  // MCP-инструментов исполнителя.
  createExecutorMcpPoolResolver,
  // PROP-132 (Ф3в): сервис терминалов инстанса + настройки секции `terminal`
  // (env > runtime > config > default, по каждому полю).
  createTerminalService,
  resolveTerminalSettings,
  // PROP-135: порт терминала — тем же роутером, что и порт тулов.
  createTerminalPortResolver,
  // PROP-132 (Ф5): сообщение-уведомление о завершении запуска команды в
  // терминале (точка сборки — тот же нотификатор, что у фоновых процессов).
  buildTerminalRunNotification,
  // ADR-090 (Ф3а) / §5, §10 (Ф5б-1): общий реестр
  // блоков промпта (композер + фасад плагинов); рантайм плагинов и его
  // зависимости собираются в `app/plugin-services.ts` (шаг B12).
  PromptBlockRegistry,
  // ADR-090: раскладка слоя плагинов — путь lock-файла для порта
  // (`PluginRuntime` собирается в `app/plugin-services.ts`, шаг B12).
  resolvePluginLayout,
  // ADR-149: бюджет автовосстановления + планировщик boot-восстановления.
  recordRecoveryAttempt,
  planBootRecovery,
  // ADR-155 п. 6: применение плана — дерево от корня (общий шов с core).
  applyBootRecoveryPlan,
  buildBootRecoveryInput,
  // ADR-149 × ADR-150: единый шов авто-возобновления прерванного хода
  // (info-блок `restart_resumed` + метка `superseded_by_resume`) — общий с core.
  resumeInterruptedTurn,
  // ADR-153 §6 / PROP-154 (Ф1): перенос проектных секретов и источники
  // preflight-а архивации собираются в `app/move-archive-services.ts` (шаг B11),
  // а сама проверка блокеров и гашение привязок остаются здесь.
  // PROP-154 (Ф1): preflight архивации (сессия/проект) + отключение привязок проекта.
  sessionArchiveBlockers,
  projectArchiveBlockers,
  disableProjectBindings,
  // Смена транспортного статуса MCP-сервера → `mcp.updated` (`action: 'status'`):
  // тот же шов публикации реестра MCP, что и у мутаций (инвариант 27).
  publishMcpUpdated,
} from '@itphx/synth-core';
import type { BootRecoveryPlan } from '@itphx/synth-core';
import type { MemoryProviderSource } from '@itphx/synth-core';
import { MemoryProviderRegistry } from '@itphx/synth-core';
import type {
  EventsRuntimeSettings,
  MetricsRegistry,
  StorageContext,
  AutomationRuntime,
} from '@itphx/synth-core';
import type { BackendConfig } from '../lib/app-config.js';
import { seedDebugTestUsers } from './bootstrap.js';
// ADR-095 (шаг B14): сборка оркестратора хода (реестр подтверждений, снимок
// инстанса, планировщик загрузки провайдеров, восстановление ожиданий) —
// доменный сборщик (`app/orchestrator-services.ts`).
import { createOrchestratorServices } from './orchestrator-services.js';
// ADR-095 (шаг B1): живые runtime-политики, шов журнала решений, аналитика и
// egress — доменные сборщики (`app/runtime-policies.ts`).
import { createEgressPolicies, createRuntimePolicies } from './runtime-policies.js';
// ADR-095 (шаг B2): MCP-контур — менеджер соединений, сид реестра и доступ
// коннекторов (`app/mcp-services.ts`).
import { createMcpAccessServices, createMcpServices } from './mcp-services.js';
// ADR-095 (шаг B3): телеметрия, метрики, журналы исполнений и политик —
// доменные сборщики (`app/telemetry.ts`).
import { createCommandPolicyTelemetry, createTelemetry } from './telemetry.js';
// ADR-095 (шаг B4): каталог провайдеров/моделей и резолверы доступа —
// доменный сборщик (`app/provider-catalog.ts`).
import { createProviderCatalog } from './provider-catalog.js';
// ADR-095 (шаг B5): менеджер сессий и его жизненный цикл — доменный сборщик
// (`app/session-lifecycle.ts`).
import { createSessionLifecycle } from './session-lifecycle.js';
// ADR-095 (шаг B6): фоновые прогоны и уведомления — доменный сборщик
// (`app/background-runs.ts`).
import { createBackgroundRuns } from './background-runs.js';
// ADR-095 (шаг B7): шина событий, очередь и вопросы — доменный сборщик
// (`app/queue-services.ts`).
import { createQueueServices } from './queue-services.js';
// ADR-095 (шаг B8): движок пайплайнов — доменный сборщик
// (`app/pipeline-services.ts`).
import { createPipelineServices } from './pipeline-services.js';
// ADR-095 (шаг B9): автоматизации инстанса (вебхуки, шедулер, таймеры) —
// доменные сборщики (`app/automation-services.ts`).
import { createSchedulerServices, createWebhookServices } from './automation-services.js';
// ADR-095 (шаг B10): контекст сессии и бюджеты — доменный сборщик
// (`app/budget-services.ts`).
import { createBudgetServices } from './budget-services.js';
// ADR-095 (шаг B11): перенос сессии и источники preflight-а архивации —
// доменный сборщик (`app/move-archive-services.ts`).
import { createMoveArchiveServices } from './move-archive-services.js';
// ADR-095 (шаг B12): контур плагинов (менеджер процессов, эмбеддинги фасада,
// рантайм активации) — доменный сборщик (`app/plugin-services.ts`).
import { createPluginServices } from './plugin-services.js';
// ADR-095 (шаг B13): событийный контур и ingress (настройки «События», Router,
// funnel создания сессии, медиа/вложения, хаб подписок) — доменный сборщик
// (`app/event-ingress.ts`).
import { createEventIngress } from './event-ingress.js';
import { detectRuntimeDepsFailOpen } from './runtime-deps.js';

/**
 * ADR-096 (W2.4): единая точка сборки слоя хранения backend — `app.ts` строит
 * её до `auth` (реестр `serviceKeys` нужен резолверу ключа, `mcpRegistry` —
 * сидированию instance-серверов), а `createBackendDeps` переиспользует инстанс.
 */
export async function createBackendStorage(config: BackendConfig): Promise<StorageContext> {
  // ADR-099: единый механизм доверия TLS/CA — применяем **до** первого исходящего
  // запроса (сборка хранилища/PG, дискавери OIDC, сид провайдеров из env ниже).
  // Вызывается в начале `createBackendApp` (env-оверрайды уже выставлены).
  // Fail-closed: битый/отсутствующий CA останавливает старт (не тихий фоллбэк).
  // ADR-099: bootstrap runtime-настройки TLS читаются до подключения к PG и
  // передаются и в initTlsTrust, и драйверу (per-host mTLS по host БД).
  const tlsRuntime = readTlsRuntimeSettings(config.dataDir);
  await initTlsTrust(
    { security: config.synth.security, proxy: config.synth.proxy },
    process.env,
    { dataDir: config.dataDir, tlsRuntime: tlsRuntime ?? null },
  );
  const kind = resolveStorageBackend(config.synth, process.env);
  if (kind === 'memory') {
    console.warn('storage.backend=memory: данные не сохраняются на диск');
  }
  // PROP-137 Ф1: fail-closed проверка записи в каталог данных — **до** сборки
  // хранилища. Каталог нужен и при 'file' (все JSON-данные), и при
  // 'postgres' (секреты, мастер-ключ и blob-хранилище — ADR-116/ADR-097).
  // Без проверки EACCES всплывает позже и неясно (сессии/секреты/блобы),
  // а UI при этом отвечает 200 — «сайт открыт, данные не сохраняются».
  if (kind !== 'memory') {
    await assertDataDirWritable(config.dataDir);
  }
  const storage = await createStorageContextAsync(kind, {
    dataDir: config.dataDir,
    secretKey: resolveSecretKey(config.synth),
    env: process.env,
    postgres: resolvePostgresConfig(config.synth, process.env),
    postgresPassword: resolvePostgresPassword({ dataDir: config.dataDir }, process.env),
    ...(config.synth.security?.tls ? { security: { tls: config.synth.security.tls } } : {}),
    ...(tlsRuntime ? { tlsRuntime } : {}),
    degradedMode: resolveDeprecatedDegradedMode(config.synth, process.env),
    // A1 «Старт без БД»: явный recovery из env (у backend своего флага нет).
    ...(resolveStorageRecovery(process.env) ? { recovery: true } : {}),
    fallbackDir: resolveStorageFallbackDir(config.synth, process.env),
    dedupStore: config.synth.events.dedupStore,
    scheduleCrossProcess: config.synth.scheduler.crossProcessLocks,
    bundlesPath: config.synth.commands.bundlesPath,
    // ADR-090: путь lock-файла плагинов задаёт раскладка (композиционный
    // корень) — `<home>/plugin/plugins.lock.json` либо `{dataDir}/plugin/…`.
    // Резолвер один — `resolvePluginLayout` (его же использует `PluginRuntime`),
    // поэтому порт и каталоги установки согласованы.
    pluginLockPath: resolvePluginLayout({ dataDir: config.dataDir, env: process.env }).lockPath,
  });
  // ADR-099: второй шаг egress — runtime-override прокси после хранилища и до
  // создания deps/провайдеров (TLS/PG уже применены ранним `initTlsTrust`).
  await applyStartupProxyConfig(
    storage.settings,
    { proxy: config.synth.proxy },
    process.env,
    { dataDir: config.dataDir },
  );
  return storage;
}

/**
 * Собрать зависимости backend-приложения (хранилища/менеджеры/оркестратор/
 * событийное ядро/планировщик/webhooks). Роуты монтирует вызывающий
 * (`mountBackendRoutes`), поэтому здесь нет ни одного `app.*`-вызова.
 */
export async function createBackendDeps(
  config: BackendConfig,
  storage?: StorageContext,
  metrics?: MetricsRegistry,
  /**
   * ADR-077: эффективная секция `execution` (режим исполнения + параметры
   * удалённого исполнителя). Не задана — резолвится из конфигу инстанса.
   */
  executionConfig?: ResolvedExecutionConfig,
) {
  // Хранилища
  const dataDir = config.dataDir;
  await ensureDataDir(dataDir);

  // ADR-091: отложенное восстановление из бэкапа (паритет со standalone-core) —
  // офлайн-операция при старте **до** миграций и до использования стораджей.
  // Fail-closed: невалидный запрос останавливает старт, запрос не удаляется.
  await applyPendingRestore({ dataDir });

  // ADR-092: guard совместимости схемы данных (паритет со standalone-core):
  // данные новее Synth → отказ старта (fail-fast); устаревшая схема → авто-миграции
  // с обязательной страховочной копией ниже (`applyStartupMigrations`).
  await assertInstanceDataNotTooNew(dataDir);

  // ADR-096 (W2.3/W2.4): единый контекст хранения — домен получает порты из
  // одного места. По умолчанию собирается `createBackendStorage`, готовый можно
  // передать (паритет с `app.ts`, где `serviceKeys`/`mcpRegistry` нужны до `auth`).
  const storageContext = storage ?? (await createBackendStorage(config));
  // ADR-098 (W5): деградированное хранилище (postgres недоступен → файловый
  // фоллбек, read-only). Фоновые писатели отключаются (split-brain): миграции,
  // провайдеры из env, шедулер, webhooks, sweeper/ephemeral, retention-прунеры.
  const storageDegraded = storageContext.degraded !== undefined;
  const {
    settings: settingsStore,
    defaults: defaultsStore,
    secretPatterns: patternStore,
    protectedPaths: protectedPathsStore,
    sessions: fileStore,
    projects: projectStore,
    profiles: profilesStore,
    sshKeys: sshKeyStore,
    contextFiles: contextConfig,
    providers: providerStore,
    models: modelStore,
    agents: agentStore,
    dictionaries: dictionaryStore,
    serviceKeys: serviceApiKeyStore,
    webhooks: webhookStore,
    securityAudit,
    egressRequests,
    webhookDeliveries: webhookDeliveryStore,
    eventBindings: eventBindingStore,
    eventApiKeys: eventApiKeyStore,
    eventJournal,
    eventRoutes: routeRuleStore,
    identityClaims: identityClaimStore,
    dedup: dedupStore,
    schedules: scheduleStore,
    jobs: jobStore,
    skillBundles: bundleStore,
    mcpRegistry: mcpRegistryStore,
    analyticsRollups,
    // ADR-051/ADR-100: реестр пайплайнов; ADR-086 §5: реестр установок пакетов.
    pipelines: pipelineStore,
    packs: packStore,
  } = storageContext;

  // ADR-101: реестр активных прогонов пайплайнов — **один на процесс**.
  // Его получают и HTTP-роут пайплайнов, и встроенные тулы агента: поэтому
  // soft-lock «не запустить второй прогон того же пайплайна» и отмена
  // идущего прогона работают одинаково для обоих контуров.
  const pipelineRunControl = new PipelineRunControl();

  // ADR-101/ADR-051: рантайм автоматизации для встроенных тулов
  // (`pipeline_*`/`schedule_*`). Движок пайплайнов и шедулер создаются
  // **ниже** (после оркестратора), поэтому объект заполняется по мере сборки,
  // а оркестратор получает late-bound геттер (`engine/tools/automation-runtime.ts`).
  const automationRuntime: AutomationRuntime = {
    pipelines: storageContext.projectPipelines,
    runs: storageContext.pipelineRuns,
    runControl: pipelineRunControl,
    templates: pipelineStore,
    schedules: scheduleStore,
    jobs: jobStore,
  };

  // ADR-095 (шаг B1): живые runtime-политики (дефолты `context.defaults`,
  // лимиты заметок, режим SSH, секции `background`/`audit`/`permission`), шов
  // журнала решений и сборщик роллапов аналитики — доменный сборщик
  // `app/runtime-policies.ts`. Собирается на прежнем месте: ниже `sessionManager`
  // получает живые дефолты контекста, а `analytics` — точка персиста `activity`.
  const {
    contextDefaultsSettings,
    stickyNotesLimitsSettings,
    instructionsLimitsSettings,
    sshModeSettings,
    backgroundSettings,
    auditSettings,
    permissionSettings,
    permissionAuditSink,
    analytics,
  } = await createRuntimePolicies({
    config: config.synth,
    storage: storageContext,
    storageDegraded,
    // Актор записи журнала решений — владелец сессии; late-bound: менеджер
    // сессий собирается ниже (ADR-148: аудиту нужны только метаданные).
    getSessionOwnerId: async (sessionId) =>
      (await sessionManager.getSessionMeta(sessionId))?.ownerId,
  });
  // ADR-095 (шаг B5): менеджер сессий и его жизненный цикл (шина хуков, колбэки
  // удаления, авто-архивация ephemeral, шов аналитики и retention роллапов) —
  // отдельный доменный сборщик (`app/session-lifecycle.ts`). Порядок «хуки →
  // ссылки → менеджер → sweeper → хуки аналитики → pruner» — прежний (поведение
  // не меняется); ссылки сборки (`timerServiceRef`/`moveServiceRef`/
  // `sessionDeleteEventBusRef`) отдаются наружу и заполняются ниже по файлу.
  const {
    hooks, sessionManager, timerServiceRef, moveServiceRef, sessionDeleteEventBusRef,
    stopEphemeralSweeper, detachAnalyticsHooks, stopAnalyticsRollupPruner,
  } = createSessionLifecycle({
    config: config.synth,
    storageDegraded,
    // Порты слоя хранения (ADR-096): сессии (менеджер), проекты (снапшоты
    // `defaultOn`), настройки, реестр MCP (системные дефолты), vault-секреты
    // (проверка живости ссылок при форке), security-аудит (журнал решений) и
    // роллапы аналитики (retention).
    storage: {
      sessions: fileStore,
      projects: projectStore,
      settings: settingsStore,
      mcpRegistry: mcpRegistryStore,
      secrets: storageContext.secrets,
      securityAudit,
      analyticsRollups,
    },
    contextDefaultsSettings,
    analytics,
    // `skillService` создаётся ниже (сразу после реестров тулов и агентов) —
    // геттер читается в момент вызова `systemDefaultsProvider` (снимок дал бы TDZ).
    getSkillService: () => skillService,
  });

  // ADR-036/ADR-005: паттерны секретов и runtime-настройки («workspace/mcp»,
  // умолчания оформления) — из контекста хранения (собраны выше).
  // ADR-075: дефолтный рабочий каталог — runtime-override `settings/workspace`
  // приоритетнее config/env (`resolveDefaultWorkspace`), каталог создаётся
  // заранее (как в core `server/app.ts`), чтобы инструменты не падали.
  const runtimeWorkspace = await settingsStore.getWorkspace();
  const defaultWorkingDir = runtimeWorkspace ?? resolveDefaultWorkspace(config.synth);
  await mkdir(defaultWorkingDir, { recursive: true });
  // Агент по умолчанию (админка «Агенты»): runtime-настройка поверх DEFAULT_AGENT_ID.
  const getDefaultAgentId = async (): Promise<string> =>
    (await settingsStore.getDefaultAgent()) ?? DEFAULT_AGENT_ID;

  // ADR-095 (шаг B2): MCP-контур (менеджер соединений, сид единого реестра
  // `McpRegistryStore` и его карты — ADR-071 §2.4/§2.5) вынесен в доменный
  // сборщик `app/mcp-services.ts`. Собирается на прежнем месте: ниже менеджер
  // получают оркестратор, движок пайплайнов и роуты реестра.
  const { mcpManager } = await createMcpServices({
    config: config.synth,
    storage: storageContext,
    metrics,
  });
  // ADR-095 (шаг B1): egress-контур (живой резолвер политики, журнал внешних
  // запросов, глобальная установка `configureEgressRuntime`, retention-прунер) и
  // живые резолверы вложений/окна контекста/лимитов, лежащие в том же диапазоне —
  // доменный сборщик `app/runtime-policies.ts`. Порядок прежний: установка
  // egress-рантайма, затем резолверы, затем старт прунера.
  const {
    egressResolver,
    egressLogConfig,
    stopEgressLogPruner,
    attachmentsSettings,
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    sessionOpsPerMinuteSettings,
  } = await createEgressPolicies({
    config: config.synth,
    storage: storageContext,
    storageDegraded,
  });

  // ADR-095 (шаг B2): доступ коннекторов — второй этап того же сборщика
  // (`app/mcp-services.ts`): живой резолвер сетевой политики MCP (ADR-071
  // §2.3.1 — читается при каждом connect/probe), OAuth-провайдеры и сервис
  // доступов (ADR-105 Ф3/Ф4), источники токена и секрета vault (PROP-145 шаг 2a).
  // Порядок прежний: после сборки egress-политик, чей резолвер сюда приходит.
  const { oauthProviders, oauthCredentialService } = await createMcpAccessServices({
    config: config.synth,
    dataDir,
    storage: storageContext,
    mcpManager,
    egressResolver,
  });

  // Сидирование тестовых пользователей (debug mode) — до построения рантайма
  // (паритет с прежним `app.ts`: сид стоял между хранилищами и рантаймом).
  seedDebugTestUsers(profilesStore, config.auth);

  // ADR-095 (шаг B7): шина событий, очередь сообщений и сервис вопросов
  // («транспорт хода») — отдельный доменный сборщик (`app/queue-services.ts`).
  // Порядок «шина → процессоры (аналитика → допуск по бюджету) → вопросы →
  // retention вопросов» — прежний (поведение не меняется); допуск по бюджету
  // приходит геттером (late-bound — ровно как прежняя замыкающая ссылка на
  // `budgetAdmission`: служба бюджета собирается ниже).
  const { eventBus, queueManager, questionService, stopQuestionPruner } = createQueueServices({
    config: config.synth,
    storageDegraded,
    // Порты слоя хранения (ADR-096): порт вопросов (запись `pending` →
    // `answered`/`cancelled` и retention терминальных записей).
    storage: { questions: storageContext.questions },
    analytics,
    getAdmission: (sessionId, message) => budgetAdmission(sessionId, message),
  });
  // F-P4: хук удаления сессии опубликует `session.updated` детям (ссылка
  // late-bound — шина создаётся после менеджера сессий).
  sessionDeleteEventBusRef.bus = eventBus;
  // Смена транспортного статуса MCP-сервера (подключён / ошибка / circuit-open
  // / не подключался) → `mcp.updated` (`action: 'status'`, инстансный канал):
  // панели «Сессия» / «Проект» / «Статистика» перечитывают эффективный скоуп
  // без перезагрузки страницы. Payload — только имя и статус (без секретов).
  mcpManager.setStatusListener((name, status) => {
    publishMcpUpdated(eventBus, { action: 'status', name, status });
  });

  // ADR-095 (шаг B10): контекст сессии и бюджеты — доменный сборщик
  // `app/budget-services.ts`: `ContextBuilder` (ADR-070), метрика отказов приёма
  // (ADR-094), один оценщик и одна служба бюджета на процесс (ADR-157) и шов
  // hard-лимита. Собран на прежнем месте: `budgetAdmission` читает геттер
  // очереди (шаг B7), `budgets`/`contextBuilder` уходят в объект зависимостей.
  const { contextBuilder, budgetService, budgetAdmission } = createBudgetServices({
    dataDir,
    // Порты слоя хранения (ADR-096): файлы контекста, профили (роли владельца),
    // настройки (правила лимитов) и роллапы аналитики (источник расхода).
    storage: {
      contextFiles: contextConfig,
      profiles: profilesStore,
      settings: settingsStore,
      analyticsRollups,
    },
    metrics,
    sessionManager,
  });

  // ADR-095 (шаг B6): фоновые прогоны и уведомления — отдельный доменный
  // сборщик (`app/background-runs.ts`): доставка завершения фонового прогона
  // родителю, возврат steer-очереди, реестр прогонов с восстановлением при
  // старте и бюджет автовосстановления. Порядок «нотификатор → реестр →
  // восстановление прогонов → бюджет», проверки `storageDegraded`, лимиты и
  // дефолты — прежние (поведение не меняется). `processMessage` собирается
  // ниже, поэтому передаётся геттером (late-bound — ровно как прежнее замыкание).
  const {
    isBackgroundTurnActive,
    notifyBackgroundParent,
    requeueSteerMessages,
    backgroundService,
    recoveryBudget,
    recordRecoveryDenied,
  } = await createBackgroundRuns({
    config: config.synth,
    storageDegraded,
    // Порты слоя хранения (ADR-096): настройки (бюджет восстановления ADR-149)
    // и реестр фоновых прогонов (PROP-096).
    storage: { settings: settingsStore, backgroundRuns: storageContext.backgroundRuns },
    sessionManager,
    eventBus,
    queueManager,
    backgroundSettings,
    // `processMessage` объявлен ниже (после оркестратора) — геттер читается в
    // момент вызова (снимок дал бы TDZ).
    getProcessMessage: () => processMessage,
  });
  // Session-маркеры хода/блокировки переживают рестарт: процесс, убитый при
  // rolling update, не успевает снять `currentStream`/`status.blocked`, а
  // процессор очереди такую сессию считает занятой и не стартует — UI вечно
  // показывает активность. Восстановление отложено на 60 с, чтобы старый под
  // успел умереть, а живые маркеры работающего процесса не были сняты.
  // В деградации хранилище read-only — ничего не пишем и не запускаем.
  if (!storageDegraded) {
    const bootRecovery = setTimeout(() => {
      void sessionManager.recoverInterruptedSessions()
        .then(async (recovered) => {
          // ADR-155 п. 6: решения принимаются **до** применения (иначе доигрывание
          // вызова родителем сделало бы ребёнка из этого же набора «сиротой»
          // уже после успешного resume). ADR-148: решения нужны только
          // `parentId`/`sessionOrigin`/`parentCallId`/`status.recovery`.
          let bootPlans: BootRecoveryPlan[] = [];
          try {
            bootPlans = planBootRecovery({
              sessions: await Promise.all(recovered.map((r) => buildBootRecoveryInput({
                sessionManager,
                sessionId: r.sessionId,
                warn: (message) => console.warn(message),
              }))),
              config: recoveryBudget,
            });
          } catch (err) {
            console.warn(
              `[sessions] план восстановления не собран: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          // ADR-155 (аддендум B1): вопросы — **после** планирования. Вопросы
          // возобновляемых сессий остаются `pending` (ожидание перевзводится),
          // прочие снимаются с `interrupted` (прежнее поведение). Плана нет —
          // набор пуст, то есть ровно прежнее «снять всё».
          if (questionService) {
            try {
              const questions = await recoverQuestionsOnBoot({
                questionService,
                plans: bootPlans,
                warn: (message) => console.warn(message),
              });
              if (questions.cancelled > 0 || questions.rearmed > 0) {
                console.info(
                  `[questions] восстановление вопросов: снято ${questions.cancelled}, оставлено ${questions.kept}, перевзведено ${questions.rearmed}`,
                );
              }
            } catch (err) {
              console.warn(
                `[questions] восстановление открытых вопросов не удалось: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          for (let index = 0; index < recovered.length; index += 1) {
            const r = recovered[index]!;
            eventBus.publish(r.sessionId, 'turn.finished', {
              turn_id: r.turnId,
              turnId: r.turnId,
              stream_id: r.streamId,
              status: 'stopped',
            });
            eventBus.publish(r.sessionId, 'session.updated', { session_id: r.sessionId });
            // Одна сессия не должна ломать boot.
            try {
              const plan = bootPlans[index];
              if (!plan) continue;
              await applyBootRecoveryPlan({
                sessionId: r.sessionId,
                plan,
                ...(r.resumeMessage ? { resumeMessage: r.resumeMessage } : {}),
                ...(r.streamId ? { streamId: r.streamId } : {}),
                ...(r.turnId ? { turnId: r.turnId } : {}),
                deps: {
                  sessionManager,
                  eventBus,
                  // ADR-155 п. 4: дерево от корня — дети доигрываются вызовами.
                  replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
                  resumeMain: (sessionId, resumeMessage) => {
                    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
                      resumeMessage,
                    });
                  },
                  recordRecoveryDenied,
                  warn: (message) => console.warn(message),
                },
              });
            } catch (err) {
              console.warn(
                `[sessions] восстановление сессии не выполнено: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          if (recovered.length) {
            console.log(`[sessions] сняты маркеры прерванных ходов: ${recovered.length}`);
          }
          // Автозапуск очередей, переживших рестарт: pending без активного хода
          // и без осознанной остановки (`queueStopped`). Сессии саб-агентов не
          // продолжаем — решение за родителем. `light`-список не подходит:
          // он очищает `pendingMessages`.
          try {
            // `light`: без истории (`messages`/`checkpoints`) — полный список
            // сессий с историями давал пик heap и OOM на инстансах с сотнями
            // сессий. Очередь (`pendingMessages`) в light сохраняется.
            const sessions = await sessionManager.listSessions(undefined, {
              includeArchived: false,
            });
            let queueCandidates = 0;
            let inFlightResumed = 0;
            for (const s of sessions) {
              if (s.archivedAt || s.sessionOrigin === 'subagent') continue;
              if (s.currentStream || s.status.blocked) continue;
              if (s.pendingMessages.length === 0) continue;
              queueCandidates += 1;
              try {
                // ADR-149: бюджет автовосстановления — до любых действий
                // (в т.ч. `queue.stalled`): при отказе очередь не трогаем, след
                // в истории оставляем.
                const plan = planBootRecovery({
                  sessions: [
                    {
                      id: s.id,
                      ...(s.parentId ? { parentId: s.parentId } : {}),
                      ...(s.sessionOrigin ? { sessionOrigin: s.sessionOrigin } : {}),
                      ...(s.status.recovery ? { recovery: s.status.recovery } : {}),
                    },
                  ],
                  config: recoveryBudget,
                })[0];
                if (plan?.action === 'deny') {
                  await recordRecoveryDenied(s.id, plan.reason, `recovery:queue:${s.id}`);
                  continue;
                }
                // ADR-155 п. 6: самостоятельно продолжается только **корень**
                // (паритет с core-контуром: ребёнка доигрывает родитель).
                if (plan?.action !== 'resume-main') continue;
                if (s.status.queueStopped) {
                  eventBus.publish(s.id, 'queue.stalled', {
                    pending_count: s.pendingMessages.length,
                  });
                  continue;
                }
                // Маркеры мог снять прошлый recovery, а сообщение осталось и в
                // истории, и в очереди. Это прерванный in-flight ход: продолжаем
                // его как resume (info-блок + метка `resumed`), а не как новую
                // очередь — иначе сообщение материализуется в историю повторно.
                const resume = await sessionManager.takePendingInFlight(s.id);
                if (resume) {
                  inFlightResumed += 1;
                  // Ход продолжается тем же швом, что и boot-план (`resume-main`):
                  // попытка бюджета, info-блок `restart_resumed`, метка
                  // `superseded_by_resume` на прежней остановке, запуск прогона
                  // (единый шов в core, копий в контурах нет).
                  await resumeInterruptedTurn({
                    sessionManager,
                    eventBus,
                    sessionId: s.id,
                    resumeMessage: resume,
                    resumeMain: (sessionId, resumeMessage) => {
                      queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
                        resumeMessage,
                      });
                    },
                    warn: (message) => console.warn(message),
                  });
                  continue;
                }
                await recordRecoveryAttempt(sessionManager, s.id);
                queueManager.createProcessor(s.id, sessionManager, eventBus, processMessage);
              } catch (err) {
                console.warn(
                  `[sessions] автозапуск очереди не выполнен: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            if (queueCandidates > 0) {
              // Только счётчики: ни id, ни содержимого сессий/сообщений.
              console.log(
                `[sessions] автозапуск очередей: кандидатов ${queueCandidates}, in-flight продолжено ${inFlightResumed}`,
              );
            }
          } catch (err) {
            console.warn(
              `[sessions] автозапуск очередей после рестарта: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        })
        .catch((err) => {
          console.warn(
            `[sessions] восстановление прерванных ходов: ${err instanceof Error ? err.message : String(err)}`,
          );
          // Планирование недоступно (сбой чтения прерванных ходов) — прежнее
          // поведение: открытые вопросы снимаются целиком. В core-контуре этот
          // случай закрыт повтором (`runBootRecovery`), здесь повтора нет, и
          // оставлять вопросы `pending` без хода нельзя (агент их не увидит).
          if (!questionService) return;
          void questionService.recoverOnStart().catch((recoverErr: unknown) => {
            console.warn(
              `[questions] восстановление открытых вопросов не удалось: ${
                recoverErr instanceof Error ? recoverErr.message : String(recoverErr)
              }`,
            );
          });
        });
    }, 60_000);
    bootRecovery.unref?.();
  }
  // Retention-очистка терминальных записей реестра (сразу + каждые 6 ч).
  const stopBackgroundRunPruner = storageDegraded
    ? () => {}
    : startBackgroundRunPruner(storageContext.backgroundRuns, {
        // Живой резолвер: retention-настройка применяется на каждом тике.
        getRetentionDays: () => backgroundSettings.getRetentionDays(),
      });
  // PROP-097 (блок 5b): retention логов фоновых процессов. Создаётся **до**
  // pruner'а записей реестра: лог удаляется, пока его запись ещё видна.
  const stopProcessLogPruner = storageDegraded
    ? () => {}
    : startProcessLogPruner(storageContext.backgroundRuns, storageContext.blobs, {
        // Живой резолвер: retention-настройка применяется на каждом тике.
        getRetentionDays: () => backgroundSettings.getRetentionDays(),
      });
  // ADR-160: реестр провайдеров памяти читает активации хоста плагинов на
  // каждый вызов; сам `PluginRuntime` создаётся ниже (он зависит от
  // оркестратора) — источник late-bound.
  let pluginActivationHost: { listActivations(): ReturnType<MemoryProviderSource['listActivations']> } | null = null;
  const memoryProviderSource: MemoryProviderSource = {
    listActivations: () => pluginActivationHost?.listActivations() ?? [],
  };
  const memoryProviderRegistry = new MemoryProviderRegistry(memoryProviderSource);

  // ADR-095 (шаг B3): контур наблюдаемости (метрики вложений и их sink-хук,
  // GC осиротевших вложений, уборка временных каталогов медиа-раннера, доменные
  // коллекторы ADR-094, телеметрия памяти ADR-107 и append-only журнал
  // исполнений команд PROP-136) вынесен в доменный сборщик `app/telemetry.ts`.
  // Собирается на прежнем месте: ниже хуки получают webhooks, планировщик,
  // Authority-слой, оркестратор и терминалы.
  const {
    stopAttachmentPruner,
    stopMediaTempPruner,
    stopMetricsCollectors,
    schedulerJobMetrics,
    webhookDeliveryMetrics,
    eventMetrics,
    authorityMetrics,
    memoryTelemetry,
    commandAuditLog,
  } = await createTelemetry({
    config: config.synth,
    workspacesRoot: config.workspacesRoot,
    dataDir,
    storage: storageContext,
    storageDegraded,
    metrics,
    eventBus,
    sessionManager,
    attachmentsSettings,
    // ADR-160: метрики памяти — по активным провайдерам (лейбл `provider`).
    memoryProviders: () => memoryProviderRegistry.names(),
  });

  // ADR-095 (шаг B9): исходящие вебхуки — реестр подписок (signing-секрет
  // шифруется at-rest мастер-ключом), журнал доставок, движок над той же шиной
  // `EventBus` (паритет с core `server/app.ts`), старт вне деградации и
  // retention журнала — доменный сборщик `app/automation-services.ts`.
  // Собран на прежнем месте: `webhooksConfig`/`webhookService` получают роуты
  // подписок, `stopWebhookDeliveryPruner` — graceful shutdown.
  const { webhooksConfig, webhookService, stopWebhookDeliveryPruner } = createWebhookServices({
    // Секция конфига инстанса уже разрешена схемой (`config.synth.webhooks`).
    webhooksConfig: config.synth.webhooks,
    storage: { webhooks: webhookStore, webhookDeliveries: webhookDeliveryStore },
    storageDegraded,
    eventBus,
    webhookDeliveryMetrics,
    egressResolver,
  });

  // ADR-095 (шаг B4): каталог провайдеров/моделей и резолверы доступа (снимки
  // реестров, кэш разрешённых ключей провайдеров PROP-145, загрузчики движка и
  // резолверы пар/ACL) вынесены в доменный сборщик `app/provider-catalog.ts`.
  // `ContextOptimizer` остался здесь: он получает загрузчики и резолвер лимита
  // вывода из сборщика тем же ленивым замыканием.
  const {
    providerCache,
    providerApiKeys,
    modelCache,
    providerLoader,
    modelLoader,
    modelWindowLoader,
    summarizationConfig,
    modelPriceLoader,
    resolveModelModalities,
    resolveModelCompatibility,
    resolveModelMaxOutputTokens,
    providerAvailability,
    resolveModelEnabled,
    resolveModelAccess,
    resolveModelAccessPrincipal,
    modelAccessGate,
  } = await createProviderCatalog({
    config: config.synth,
    storage: storageContext,
    storageDegraded,
  });
  // ContextOptimizer
  const contextOptimizer = new ContextOptimizer(contextConfig, providerLoader, summarizationConfig, modelWindowLoader, {
    // Вызов сжатия создаётся мимо `getProvider` — лимит вывода проводим сюда
    // же (та же политика, что у шага агента): каталог модели → `llm.maxTokens`.
    // Резолвер приходит из каталога (шаг B4); вызов ленивый (на момент сжатия
    // значение готово).
    resolveModelMaxOutputTokens: (providerName, modelId) => resolveModelMaxOutputTokens(providerName, modelId),
    defaultMaxOutputTokens: config.synth.llm.maxTokens,
  });

  // Set ContextOptimizer on QueueProcessorManager
  queueManager.setContextOptimizer(contextOptimizer);

  // LLM Gateway: общий AuditLogger создаётся снаружи, чтобы эндпоинт
  // GET /api/v2/audit и оркестратор писали/читали один и тот же JSONL-файл.
  const gatewayAuditLogger = new AuditLogger(
    config.synth.llmGateway.audit.logPath || join(dataDir, 'audit', 'llm-gateway.jsonl'),
  );

  // Полный лог запросов/ответов LLM (после обфускации) — один JSONL-файл для
  // записи (оркестратор) и чтения (GET /api/v2/logs/llm).
  const gatewayPayloadLogPath = config.synth.llmGateway.payloadLogPath
    || join(dataDir, 'audit', 'llm-payloads.jsonl');

  // ADR-036: runtime-настройка LLM Gateway (тумблер из UI, {dataDir}/settings.json)
  // приоритетнее config.yaml — мёржим при старте, чтобы шлюз применялся к оркестратору.
  const runtimeGateway = await settingsStore.getLlmGatewaySettings();
  const gatewayConfig = mergeLlmGatewayConfig(config.synth.llmGateway, runtimeGateway);

  // ADR-040: runtime-настройка защищённых путей (тумблер из UI, {dataDir}/settings.json)
  // приоритетнее config.yaml — мёржим при старте, чтобы защита применялась к оркестратору.
  const runtimeSecurity = await settingsStore.getSecuritySettings();
  const securityConfig = mergeSecurityConfig(config.synth.security, runtimeSecurity);
  if (securityConfig) {
    // ADR-023: env `SYNTH_SECURITY_PROMPT_INJECTION_*` перекрывает runtime и
    // config.yaml (приоритет env > runtime > config > default, по полю).
    securityConfig.promptInjection = resolvePromptInjection(
      config.synth.security?.promptInjection,
      runtimeSecurity.promptInjection,
    ).config;
  }
  // ADR-095 (шаг B3): зеркальный чекер команд (`security.commandPolicy`) —
  // второй этап `app/telemetry.ts`: эффективная секция `security` мёржится здесь,
  // ниже блока метрик, поэтому чекер строится на прежнем месте. Managed-профиль
  // поднимает `failMode` до `closed` (`loadBackendConfig`); `enabled: true` без
  // адреса — ошибка старта (fail-closed, PROP-136b).
  const { commandPolicyProvider } = createCommandPolicyTelemetry({
    securityConfig,
    metrics,
  });
  // ADR-071 §2.3: runtime-политика встроенных инструментов (админка) приоритетнее config.yaml
  const runtimeToolsPolicy = await settingsStore.getToolsPolicy();
  const toolsPolicy = runtimeToolsPolicy ?? config.synth.tools.policy;
  // Режим предъявления инструментов: runtime-настройка (админка) приоритетнее config.yaml tools.mode.
  const runtimeToolsMode = await settingsStore.getToolsMode();
  const toolsMode: ToolsMode = runtimeToolsMode ?? config.synth.tools.mode;
  const runtimeToolsModeThreshold = await settingsStore.getToolsModeThreshold();
  const toolsModeThreshold = runtimeToolsModeThreshold ?? config.synth.tools.modeThreshold;
  const runtimeToolsMaxLoaded = await settingsStore.getToolsMaxLoaded();
  const toolsMaxLoaded = runtimeToolsMaxLoaded ?? config.synth.tools.maxLoaded;
  // ADR-071 §2.3: runtime-политика MCP-инструментов (админка) приоритетнее config.yaml
  const runtimeMcpPolicy = await settingsStore.getMcpPolicy();
  const mcpPolicy = runtimeMcpPolicy ?? config.synth.mcp.policy;
  // ADR-071 §2.6: runtime-отключение инструментов (админка) приоритетнее config.yaml
  const runtimeToolsDisabled = await settingsStore.getToolsDisabled();
  const toolsDisabled: ToolsDisabledConfig =
    runtimeToolsDisabled ?? config.synth.tools.disabled ?? { capabilities: [], tools: [] };
  // ADR-126 §11: runtime-отключение скиллов (админка) — hard-gate системного уровня.
  const skillsDisabled = (await settingsStore.getSkillsDisabled())
    ?? { categories: [], groups: [], skills: [] };
  // ADR-126/ADR-069: project-trust гейт скиллов/команд/инструкций. Runtime
  // (`settings.json`/PG) приоритетнее `config.yaml`; применяется при старте —
  // `restartRequired` в API, инвариант 24.
  const effectiveSkillsTrustedProjectDirs =
    (await settingsStore.getSkillsTrustedProjectDirs())
    ?? config.synth.skills.trustedProjectDirs
    ?? [];
  // ADR-084: runtime/эффективный конфиг decision-слоя (админка) приоритетнее
  // config.yaml `decision`. Live-применяется ко всем трём потребителям
  // (микро-каскад, роутер, события ADR-089) через `live.setDecision`.
  const runtimeDecision = await settingsStore.getDecision();
  let effectiveDecisionSettings = mergeDecisionConfig(config.synth.decision, runtimeDecision);

  // Orchestrator
  const toolRegistry = createToolRegistry();
  const agentRegistry = createAgentRegistry(toolRegistry, join(dataDir, 'agents'));

  // ADR-090 (Ф3а): **один** реестр провайдеров блоков
  // системного промпта на инстанс — композер добавляет блоки в промпт сессии,
  // фасад плагинов (`PluginRuntime` → `PluginHost`) их регистрирует.
  const promptBlocks = new PromptBlockRegistry();

  // Набор ролей прежней поставки (`pm`/`developer`/`qa`/`analyst`/`auditor`)
  // заменён на `leader`/`fixer`/`tester`/`researcher`/`security-auditor`, но в
  // сторе остаются полные копии прежних встроенных агентов. Без миграции в
  // списке живут две роли сразу, а старая несёт подменённый `contextFile` при
  // прежней идентичности/правах (агент получает чужую роль с чужими правами).
  // Переносим пользовательские настройки в целевого встроенного агента,
  // устаревшую запись удаляем; идемпотентно.
  try {
    const migratedAgents = await migrateLegacyStoredAgents(agentStore);
    if (migratedAgents.length > 0) {
      console.info(`[agents] миграция устаревших агентов: ${migratedAgents.join(', ')}`);
    }
  } catch (err) {
    console.warn(
      `[agents] не удалось мигрировать устаревших агентов: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ADR-096 + ADR-086 §5: агенты из **стора** — в реестр при старте.
  // `createAgentRegistry` читает только файловый каталог `{dataDir}/agents`,
  // а при `storage.backend=postgres` стор агентов — это БД: агент, поставленный
  // пакетом расширения, после рестарта не попадал в реестр → Router не
  // резолвил `agentTemplate` (`resolveAgentTemplate` → `null`) и сессия не
  // создавалась. Merge — как в `GET /api/v2/agents` (override выигрывает).
  try {
    registerStoredAgents(agentRegistry, await agentStore.list());
  } catch (err) {
    console.warn(
      `[agents] не удалось загрузить агентов из стора: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ADR-126: сервис скиллов (discovery + instance-запись + каталог промпта).
  // ADR-116: instance-скиллы — порт слоя хранения (`storageContext.skills`):
  // при `storage.backend=postgres` это метаданные в SQL + содержимое в blobs.
  const skillService = new SkillService({
    dataDir,
    store: storageContext.skills,
    configPaths: config.synth.skills.paths,
    urls: config.synth.skills.urls,
    trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    toolsets: config.synth.skills.toolsets,
  });

  // ADR-126 §4: сервис сниппетов (`#`) — три уровня (`instance`/`project`/`user`),
  // discovery + запись файлов + раскрытие (mirror core).
  const snippetService = new SnippetService({
    dataDir,
    trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
  });

  // ADR-126 §1: slash-команды и bundles (mirror core).
  const commandService = new CommandService({
    config: {
      dataDir,
      commandsPaths: config.synth.commands.paths,
      bundlesPath: config.synth.commands.bundlesPath,
      conflict: config.synth.commands.conflict,
      maxArgumentsLength: config.synth.commands.maxArgumentsLength,
      maxRenderedBytes: config.synth.commands.maxRenderedBytes,
      toolsets: config.synth.skills.toolsets,
      trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
      inlineShell: config.synth.skills.inlineShell ?? false,
    },
    skillRuntime: skillService,
    skillSource: skillService,
    bundleStore,
  });

  // ADR-077: порт исполнения команд. Режим (`inline`/`remote`) — параметр
  // запуска процесса (инвариант 24), поэтому порт собирается здесь, при старте.
  // Тот же порт получают оркестратор (тулы, inline-shell, детект зависимостей)
  // и резолвер проектных инструкций.
  //
  // ADR-135: поверх config-уровня применяется **runtime-каталог профилей
  // исполнения** (`settings.json`/PG). Приоритет — **env/CLI > runtime >
  // config.yaml** (env/CLI разрешаются внутри `resolveExecutionConfig`,
  // ADR-023); каталог `profiles` runtime-секции **заменяет** каталог
  // config.yaml целиком. Секция `execution` — параметр запуска: порты пулов и
  // роутер создаются на старте, поэтому изменение требует рестарта
  // (`restartRequired` в `/api/v2/settings/execution`). Хранилище может быть
  // недоступно (деградация, ADR-098) — тогда действует config-уровень.
  const baseExecution = executionConfig ?? resolveExecutionConfig(config.synth, process.env);
  const runtimeExecution = await readExecutionRuntimeSettings(settingsStore);
  const execution = applyExecutionRuntimeSettings(baseExecution, runtimeExecution);
  // ADR-077: fail-closed проверка режима исполнения — **единственное** место
  // (backend `app.ts` разрешение секции не дублирует): неверный
  // `mode`/`failMode` — ошибка; `remote` без адресов/пакета исполнителя/
  // читаемого токена — старт прерывается, а не «молча уходит в inline».
  // Runtime-каталог профилей проверку не меняет (общий адрес секции и режим
  // остаются config/env-уровня).
  const executionCheck = await checkExecutionMode(execution);
  if (!executionCheck.ok) {
    throw new Error(executionCheck.message);
  }
  // PROP-135 D1/D2: браузерный MCP-сервер исполнителя (дефолт `playwright`)
  // остаётся подключённым — его вызывает `ExecutionPort.browserCall` напрямую
  // (`POST /mcp/call`), — но его инструменты не регистрируются: модели нужны
  // встроенные `browser_*`, а `playwright_*` были дублями в реестре/промпте.
  // `inline`/пустое имя → скрытых нет (прежнее поведение).
  mcpManager.setHiddenServers(hiddenMcpServersForExecution(execution));
  // ADR-094/ADR-077: метрики пула исполнителей (`synth_executor_*`) — приёмник
  // для клиента удалённого порта (очередь, занятость, ожидание, исход).
  const executorMetrics = metrics ? createExecutorMetricsCollector(metrics) : undefined;
  // PROP-135 Ф4b-1: при `provider: http` адреса исполнителей приходят от
  // provisioner'а — instance-порт собирается **лениво** (на instance-пул),
  // статический `execution.remote.url` не требуется.
  const executionPort = await createInstanceExecutionPort(
    execution,
    executorMetrics ? { metricsSink: executorMetrics } : undefined,
  );

  // PROP-135 Ф4a: роутер портов исполнения (пулы/профили). Порты профилей
  // создаются **на старте** (инвариант 24: `execution.*` — параметр запуска),
  // поэтому роутер синхронен: `portFor(profile)` отдаёт порт профиля.
  // Instance-порт переиспользуется (второй клиент удалённого пула не нужен).
  const executionRouter = await createExecutionRouter({
    config: execution,
    ...(executorMetrics ? { metricsSink: executorMetrics } : {}),
    instancePort: executionPort,
  });

  // PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
  // вызовов MCP-инструментов исполнителя (`project:<id>:browser:<profile>`).
  // Роутер не умеет отдавать ссылку (`poolRefFor` нет — `inline`/вырожденный
  // роутер) → резолвера нет: вызовы идут с инстанс-пула (прежнее поведение).
  const executorMcpResolvePool = createExecutorMcpPoolResolver(executionRouter);

  // PROP-132 (Ф3в): сервис терминалов инстанса — **один экземпляр на процесс**
  // (реестр живых терминалов, поток вывода, ввод, лимиты, аудит, метрики).
  //
  // Жизненный цикл — здесь, а не в `mount-routes.ts`: сервис гасится на
  // graceful shutdown (`stopTerminalService`), а мастер-выключатель
  // `terminal.enabled` применяется **live** (`setEnabled`): живые терминалы
  // закрываются, создание новых запрещается — рестарт не нужен.
  //
  // PROP-135: порт терминала выбирается **тем же** роутером, что и порт тулов
  // (профиль по binding'у + область пула + `workspaceSubPath`) — терминал живёт
  // на той же точке исполнения, что и ход сессии.
  const terminalPortResolver = createTerminalPortResolver({
    router: executionRouter,
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    projects: { load: (id: string) => projectStore.load(id) },
    agents: { get: (role: string) => agentRegistry.get(role) },
    workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
  });
  // Эффективные настройки секции `terminal` (env > runtime > config > default,
  // по каждому полю): читаются **до** сборки сервиса — параметры выполнения,
  // оболочка новых терминалов и журналирование ввода приезжают стартовыми
  // значениями, дальше меняются live из `/api/v2/settings/terminal`.
  const terminalRuntime = await settingsStore.getTerminal();
  const terminalSettings = resolveTerminalSettings({
    ...(config.synth.terminal ? { config: config.synth.terminal } : {}),
    runtime: terminalRuntime,
    env: process.env,
  });
  const terminalService = createTerminalService({
    port: executionPort,
    resolvePort: terminalPortResolver,
    blobs: storageContext.blobs,
    eventBus,
    commandAuditLog,
    ...(metrics ? { metrics } : {}),
    // ADR-148: правило idle терминала смотрит только `currentStream`.
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    limits: {
      idleMs: terminalSettings.idleMinutes * 60_000,
      maxPerProject: terminalSettings.maxPerProject,
      maxPerInstance: terminalSettings.maxPerInstance,
    },
    defaultShell: terminalSettings.shell,
    auditInput: terminalSettings.auditInput,
    // PROP-132 (Ф5): результат запуска команды в терминале приходит в сессию
    // **сообщением** — тем же нотификатором, что у фоновых шелл-процессов
    // (ADR-113): ровно одна копия (steer при активном ходе, иначе очередь).
    onRunFinished: async (run, terminal) => {
      const sessionId = terminal?.sessionId ?? run.sessionId;
      if (!sessionId) {
        // Терминал без привязки к сессии — уведомлять некуда (только лог).
        console.warn(
          `[terminal] терминал ${run.terminalId} не привязан к сессии — результат запуска ${run.runId} не доставлен`,
        );
        return;
      }
      await notifyBackgroundParent(sessionId, buildTerminalRunNotification(run));
    },
  });
  // PROP-132: восстановление терминалов из снимков — тот же порядок
  // приоритета. Значение применяется **до** восстановления: выключенное
  // восстановление → снимки не поднимаются (их уберёт reaper).
  terminalService.setAutoRestore(terminalSettings.autoRestore);
  // Снимки терминалов поднимаются **до** применения мастер-выключателя:
  // восстановление поднимает **процесс** (новый PTY) для терминалов, живых на
  // момент остановки, — при выключенном контуре они сразу закрываются
  // (`setEnabled(false)`), при включённом возвращаются с сохранённой историей
  // вывода.
  const restoredTerminals = await terminalService.restoreFromSnapshots();
  if (restoredTerminals > 0) {
    console.log(`[terminal] восстановлено терминалов из снимков: ${restoredTerminals}`);
  }
  terminalService.setEnabled(terminalSettings.enabled);

  // PROP-097 (блок 5b): сервис фоновых шелл-процессов (паритет с standalone).
  //
  // Тот же порт исполнения, что у тулов (ADR-077): фон — это лишь способ
  // ожидания, а не отдельный путь исполнения. Учёт прогона — общий реестр
  // фоновых прогонов (`kind: 'process'`), лог — blob-хранилище (ADR-096).
  // В деградированном режиме хранилища сервиса нет (писать некуда).
  //
  // Логгер сервиса: предупреждения — в вывод процесса (в journal — консоль).
  const processLogger = { warn: (message: string) => console.warn(message) };
  const processService = backgroundService
    ? new ProcessService({
        executionPort,
        background: backgroundService,
        blobs: storageContext.blobs,
        eventBus,
        // Снимок — fallback; живой предел лога читается при создании лога.
        limits: { maxLogBytes: config.synth.background.logMaxBytes },
        getMaxLogBytes: () => backgroundSettings.getMaxLogBytes(),
        logger: processLogger,
        // ADR-136/ADR-126 §5: терминальный переход фонового процесса
        // дописывает в журнал исполнений парную запись `finished`
        // (только метаданные — вывод процесса не пишется).
        onFinished: createScriptRunAuditFinisher({
          audit: commandAuditLog,
          logger: processLogger,
        }),
      })
    : undefined;

  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) — mirror core.
  //
  // Тот же экземпляр получают HTTP-роуты `/api/v2/sessions/:id/scripts*` и
  // тулы `script_list`/`script_run`. Создаётся только вместе с
  // `processService`: запускать скрипты негде (фоновые процессы в
  // деградированном режиме хранилища не создаются).
  const scriptService = processService
    ? new ScriptService({
        config: {
          dataDir,
          scriptsPaths: config.synth.scripts.paths,
          trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
        },
        processService,
      })
    : undefined;

  // ADR-114: сервис worktree (per-session рабочий каталог).
  //
  // Один инстанс на процесс: его получают HTTP-роуты проектов
  // (`/projects/:id/worktrees*`), тулы `git_worktree_*` и привязка сессии
  // (`PATCH /sessions/:id { worktreeId }`). Порт инвентаря — из контекста
  // хранения (ADR-096); git-команды — через порт исполнения (ADR-077);
  // `onUpdated` публикует `worktree.updated` в канал проекта (ADR-162)
  // (ADR-114 §6, ADR-024). В деградированном режиме хранилища сервиса нет
  // (писать некуда — split-brain).
  const worktreeService = storageDegraded
    ? undefined
    : new WorktreeService({
        repository: storageContext.worktrees,
        workspacesRoot: config.workspacesRoot,
        execution: executionPort,
        defaultWorkingDir,
        // Привязанная живая сессия — по полю `session.worktree` (ADR-114 §1.3).
        resolveAttachedSession: async (worktreeId: string) => {
          const sessions = await sessionManager.listSessions(undefined);
          return sessions.find((s) => s.worktree?.worktreeId === worktreeId)?.id;
        },
        onUpdated: (projectId: string, detail) => {
          void publishWorktreeUpdated({ eventBus }, {
            projectId,
            ...(detail.worktreeId !== undefined ? { worktreeId: detail.worktreeId } : {}),
            action: detail.action,
          });
        },
      });

  // ADR-114 §7.4: sweep осиротевших записей worktree при старте процесса
  // (записи без каталога — их чистит и prune проекта, §7.3). Фоново: старт
  // **не блокируется**, ошибка — в лог, процесс продолжает жить. В деградированном
  // режиме хранилища сервиса нет — вычищать нечего.
  if (worktreeService) startWorktreeSweeper(worktreeService);

  // ADR-070 §2.9.1/ADR-101: зависимости окружения (git/rg/sh) — детекция при
  // старте, fail-open при ошибке. Общий для оркестратора и движка пайплайнов
  // (контекст шага, ADR-101 §10).
  //
  // ADR-077: проба бинарников идёт **через порт исполнения** — в split-режиме
  // они ищутся в окружении исполнителя. Порт передаётся здесь: кэш детекции
  // модульный, порт берётся из первого вызова (fail-closed в remote-режиме).
  const runtimeDeps = await detectRuntimeDepsFailOpen(executionPort);

  // ADR-106 Ф1/Ф2: Authority-слой. Решение считается и пишется в журнал
  // (`{dataDir}/audit/authority.jsonl` через порт). При `authority.enabled`
  // **без** `authority.shadow` решение **применяется** (Ф2): `deny`/`ask`
  // сужают решение permission-слоя. Секция `authority` выключена по умолчанию:
  // слой считает решения только когда его явно включили.
  const authorityPolicy = (await storageContext.authorityPolicy?.getPolicy()) ?? null;
  const authorityGuard = config.synth.authority?.enabled
    ? new AuthorityGuard({
        enabled: true,
        shadow: config.synth.authority.shadow,
        journal: storageContext.authorityDecisions,
        policy: authorityPolicy,
        // ADR-094: счётчик решений Authority-слоя (`synth_authority_decisions_total`).
        onDecision: authorityMetrics?.onDecision,
      })
    : undefined;

  // PROP-145 (фаза 5d): шов `canUseSecret` получает **сужающий** слой Authority.
  // Гейт собирается из того же guard'а (один экземпляр слоя на инстанс):
  // `deny`/`ask` сужают базовое право использовать секрет, `allow` не добавляет
  // ничего; слой выключен — гейта нет, поведение прежнее.
  const secretAuthority = authorityGuard
    ? createSecretAuthorityGate({ guard: authorityGuard })
    : undefined;

  // ADR-095 (шаг B4): резолверы каталога (модальности, совместимость, лимит
  // вывода, доступность провайдера, включённость модели), ACL моделей и
  // принципал владельца сессии собраны в `app/provider-catalog.ts` — здесь они
  // получены деструктуризацией (`createProviderCatalog` выше), своих правил
  // `deps.ts` не держит.

  // ADR-090 (Ф5б-2): эффективный конфиг слоя = config.yaml (+env) поверх
  // runtime-настроек (`settings.json`/PG): админка `/api/v2/settings/plugins`
  // пишет runtime, рантайм собирается при старте (применение — рестартом,
  // инвариант 24), поэтому слияние делается **здесь**, а не в рантайме.
  // ADR-160: он же даёт инстансный дефолт провайдера памяти оркестратору.
  const effectivePluginsConfig = mergePluginsConfig(
    config.synth.plugins,
    await settingsStore.getPlugins(),
  );

  // ADR-095 (шаг B14): сборка оркестратора хода — доменный сборщик
  // `app/orchestrator-services.ts`: реестр подтверждений (ADR-106 Ф3), снимок
  // метаданных инстанса для `synth_info` (Workstream A1), планировщик загрузки
  // провайдеров (п. 9), конструктор `ChatOrchestrator` со всеми зависимостями и
  // восстановление ожиданий подтверждения (ADR-029). Порядок прежний (поведение
  // не меняется); `processMessage` и funnel создания сессии приходят геттерами —
  // оба объявлены ниже по файлу (снимок дал бы TDZ).
  const { approvalRegistry, orchestrator } = await createOrchestratorServices({
    config,
    dataDir,
    storageDegraded,
    metrics,
    // Порты слоя хранения (ADR-096): настройки и паттерны секретов, проекты,
    // профили, SSH-ключи, файлы контекста, провайдеры/модели/агенты, словари,
    // расписания, журнал решений, реестр MCP, ожидания подтверждений, журнал
    // обслуживания, vault-секреты, сессии (doctor), health и миграции схемы,
    // blobs со ссылками, подписки webhooks и реестр таймеров.
    storage: storageContext,
    sessionManager,
    hooks,
    eventBus,
    queueManager,
    questionService,
    contextBuilder,
    budgetService,
    contextOptimizer,
    terminalService,
    processService,
    scriptService,
    worktreeService,
    executionPort,
    executionRouter,
    executorMcpResolvePool,
    mcpManager,
    toolRegistry,
    agentRegistry,
    promptBlocks,
    skillService,
    commandService,
    providerLoader,
    modelPriceLoader,
    modelCache,
    resolveModelModalities,
    resolveModelCompatibility,
    resolveModelMaxOutputTokens,
    providerAvailability,
    resolveModelEnabled,
    resolveModelAccess,
    resolveModelAccessPrincipal,
    memoryTelemetry,
    memoryProviderSource,
    memoryDefaultProvider: effectivePluginsConfig.memory?.defaultProvider ?? '',
    commandAuditLog,
    commandPolicyProvider,
    automationRuntime,
    authorityGuard,
    authorityPolicy,
    secretAuthority,
    securityConfig,
    gatewayConfig,
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    toolsPolicy,
    toolsMode,
    toolsModeThreshold,
    toolsMaxLoaded,
    mcpPolicy,
    toolsDisabled,
    skillsDisabled,
    effectiveSkillsTrustedProjectDirs,
    effectiveDecisionSettings,
    execution,
    defaultWorkingDir,
    recoveryBudget,
    requeueSteerMessages,
    backgroundService,
    attachmentsSettings,
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    permissionSettings,
    permissionAuditSink,
    analytics,
    egressResolver,
    sshModeSettings,
    instructionsLimitsSettings,
    backgroundSettings,
    moveServiceRef,
    timerServiceRef,
    // Обработчик хода собирается сразу после сборщика (ниже) — late-bound.
    getProcessMessage: () => processMessage,
    // Единый funnel создания сессии (шаг B13) — late-bound.
    getRequestSessionService: () => requestSessionService,
  });

  // ADR-095 (шаг B12): контур плагинов — менеджер процессов удалённых плагинов
  // (транспорты `inline`/`remote`), сервис эмбеддингов фасада (только через
  // Gateway, инвариант 3) и рантайм установки/активации — доменный сборщик
  // `app/plugin-services.ts`. Эффективный конфиг слоя собран выше (его бюджеты
  // нужны композеру и реестру фильтров ещё при сборке оркестратора) и приходит
  // снимком; реестры — те же экземпляры, что у оркестратора.
  const { pluginRuntime } = createPluginServices({
    dataDir,
    pluginsConfig: effectivePluginsConfig,
    // Порты слоя хранения (ADR-096): аудит/lock слоя (источник истины
    // «что установлено»), vault-секреты (токен плагинов) и память инстанса.
    storage: {
      pluginAudit: storageContext.pluginAudit,
      pluginLock: storageContext.pluginLock,
      secrets: storageContext.secrets,
      memoryFacts: storageContext.memoryFacts,
      memoryIndexes: storageContext.memoryIndexes,
      // ADR-160 Ф7 (S13 п1): проекты (загрузчик для canEditProject) и журнал
      // security-аудита — для `facade.secrets`.
      projects: storageContext.projects,
      securityAudit: storageContext.securityAudit,
    },
    orchestrator,
    promptBlocks,
    toolRegistry,
    providerLoader,
    resolveModelCompatibility,
    eventBus,
    memoryTelemetry,
    // ADR-160 Ф7 (S13 п1): сервис секретов фасада — карта сессии + vault-резолвер.
    sessionManager,
    ...(secretAuthority ? { secretAuthority } : {}),
  });
  // ADR-160: хост плагинов готов — реестр провайдеров памяти читает его
  // активации (late-bound источник выше).
  pluginActivationHost = pluginRuntime.host;

  const processMessage = orchestrator.createProcessMessage();

  /**
   * ADR-155 (аддендум B1): «ответ на вопрос → продолжение хода» — паритет с
   * core-контуром: если хода нет, а вызов `question` в истории открыт, ответ
   * человека надо довести до модели — служебной репликой штатного funnel'а
   * очереди (`enqueueUserMessage`: очередь + автостарт процессора).
   */
  const resumeAfterQuestion = questionService
    ? createQuestionAnswerContinuation({
        sessionManager,
        isTurnRunning: (sessionId) => queueManager.isRunning(sessionId),
        enqueueContinuation: async (sessionId, message) => Boolean(await enqueueUserMessage(
          sessionManager,
          eventBus,
          sessionId,
          message,
          queueManager,
          processMessage,
          // ADR-036: обфускация user-сообщения до записи в историю.
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
        )),
      })
    : undefined;

  // ADR-095 (шаг B13): событийный контур и ingress — доменный сборщик
  // `app/event-ingress.ts`: настройки раздела «События» (Router → pruner →
  // правила), правила маршрутизации в прежнем порядке (ADR-051/PROP-141/
  // ADR-089/ADR-084), резолверы шаблона агента и внешней идентичности, хаб
  // подписок (ADR-089/инвариант 18), трекер пайплайнов (ADR-100), дефолты LLM,
  // единый funnel создания сессии (ADR-089/инвариант 15), медиа-раннер,
  // миниатюры, сервис вложений (ADR-115) и ingress (ADR-089 Этап 6). Порядок
  // прежний — поведение не меняется; живые decision-настройки приходят геттером
  // (`effectiveDecisionSettings` меняется `live.setDecision` ниже).
  const {
    effectiveEvents,
    getEventsSettings,
    setEventsSettings,
    eventRouter,
    stopEventJournalPruner,
    resolveAgentTemplate,
    requestSessionService,
    eventIngress,
    eventAttachmentService,
    attachmentThumbnails,
    resolveLlmDefaults,
    eventHub,
  } = await createEventIngress({
    config,
    // Порты слоя хранения (ADR-096): событийные сторы (bindings/журнал/правила/
    // claim/дедуп), настройки (runtime-секция «События» и пара «Модели»),
    // профили (резолвер внешнего отправителя), пайплайны (трекер экземпляров),
    // проекты (`project.llm` и подписка хаба), расписания (cron-правило), blobs
    // (вложения события и медиа-раннер).
    storage: {
      settings: settingsStore,
      eventBindings: eventBindingStore,
      eventJournal,
      eventRoutes: routeRuleStore,
      identityClaims: identityClaimStore,
      dedup: dedupStore,
      profiles: profilesStore,
      pipelines: pipelineStore,
      projects: projectStore,
      schedules: scheduleStore,
      blobs: storageContext.blobs,
      blobRefs: storageContext.blobRefs,
    },
    storageDegraded,
    eventBus,
    queueManager,
    sessionManager,
    agentRegistry,
    orchestrator,
    hooks,
    eventMetrics,
    analytics,
    getDecisionSettings: () => effectiveDecisionSettings,
    getDefaultAgentId,
    processMessage,
    notifyBackgroundParent,
    attachmentsSettings,
    executionPort,
  });

  // ADR-095 (шаг B8): движок пайплайнов и его зависимости — отдельный доменный
  // сборщик (`app/pipeline-services.ts`): права шага (ADR-029/ADR-078), провайдер
  // шага через `GatewayProvider` (ADR-036), корень рабочих каталогов, артефакты
  // прогонов (ADR-101 §9/ADR-116), сам движок (ADR-101 §1) и сид встроенных
  // шаблонов. Порядок «права → провайдер → корень → артефакты → движок → сид»,
  // дефолты и проверки — прежние (поведение не меняется). Движок — второй рядом
  // с оркестратором (ADR-101 §1); собирается в точке сборки (никаких глобальных
  // синглтонов): шаг пайплайна не сессия, но окружение то же — порты хранилища
  // (ADR-096), permission-слой (ADR-029), промпт (ADR-070), Gateway (ADR-036).
  // HTTP-роутов у движка нет (Э6): его получают рантайм автоматизации, шедулер
  // (`mode:'pipeline'`) и роут прогонов.
  const { pipelineArtifacts, pipelineEngine, syncPluginPipelines } = await createPipelineServices({
    // Корень рабочих каталогов шага — обязательное поле конфига инстанса.
    workspacesRoot: config.workspacesRoot,
    // Порты слоя хранения (ADR-096): спецификации пайплайнов проекта, прогоны и
    // blob-порт артефактов с их ссылками.
    storage: {
      projectPipelines: storageContext.projectPipelines,
      pipelineRuns: storageContext.pipelineRuns,
      blobs: storageContext.blobs,
      blobRefs: storageContext.blobRefs,
    },
    storageDegraded,
    // ADR-160 (Ф10): активные плагины — источник шаблонов пайплайнов инстанса.
    // Геттер читает активации хоста в момент вызова (хост уже создан выше).
    pluginActivations: () => pluginActivationHost?.listActivations() ?? [],
    metrics,
    runtimeDeps,
    permissionSettings,
    permissionAuditSink,
    resolveLlmDefaults,
    providerLoader,
    modelCache,
    resolveModelCompatibility,
    resolveModelEnabled,
    modelAccessGate,
    resolveModelModalities,
    attachmentsSettings,
    contextConfig,
    dictionaryStore,
    orchestrator,
    toolRegistry,
    agentRegistry,
    skillService,
    mcpManager,
    sessionManager,
    projectStore,
    eventBus,
    eventIngress,
    eventAttachmentService,
    notifyBackgroundParent,
    executionPort,
    executionRouter,
    // ADR-089/инвариант 18: хаб managed-контура подписывает владельца
    // материализованной сессии сам (`subscribeToSession`).
    eventHub,
  });

  // ADR-101/ADR-051: движок пайплайнов появился — отдаём его тулам
  // `pipeline_*` через рантайм автоматизации (late-bound).
  automationRuntime.engine = pipelineEngine;

  // ADR-095 (шаг B9): планировщик и движок таймеров — доменный сборщик
  // `app/automation-services.ts`: время тика, предупреждение ADR-097, **общий**
  // лидер-выбор шедулера и таймеров (PROP-141), шедулер с бэкфиллом проектов и
  // стартом (вне деградации), метрики `synth_timer_*` (ADR-094) и сам движок
  // таймеров с его стартом. Порядок прежний (поведение не меняется).
  const { leader, schedulerService, timerService } = await createSchedulerServices({
    config,
    dataDir,
    storageDegraded,
    // Порты слоя хранения (ADR-096): расписания/Job, таймеры/срабатывания,
    // advisory-локи backend'а (ADR-097) и security-аудит (`scope:'timer'`).
    storage: {
      schedules: scheduleStore,
      jobs: jobStore,
      timers: storageContext.timers,
      timerFirings: storageContext.timerFirings,
      locks: storageContext.locks,
      securityAudit,
    },
    metrics,
    eventBus,
    eventIngress,
    hooks,
    defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
    schedulerJobMetrics,
    pipelineEngine,
  });
  // PROP-141 (Часть B): ссылка жизненного цикла сессий на движок таймеров
  // заполняется здесь же — шов между доменами (`app/session-lifecycle.ts`).
  timerServiceRef.service = timerService;

  // ADR-095 (шаг B11): перенос сессии между проектами (PROP-141 Часть D) и
  // источники preflight-а архивации (PROP-154 Ф1) — доменный сборщик
  // `app/move-archive-services.ts`. Порядок прежний (перенос → источники
  // preflight-а); обе части читают один набор живых ресурсов, поэтому собраны
  // одним вызовом. Ссылка `moveServiceRef.service` заполняется здесь же — шов
  // жизненного цикла сессий (шаг B5).
  const { moveService, archiveLookups, archiveProjectLookups } = createMoveArchiveServices({
    storageDegraded,
    // Порты слоя хранения (ADR-096): фоновые прогоны (блокер/переатрибуция),
    // таймеры и расписания (блокеры/отмена/гашение), vault-секреты (ADR-153 §6).
    storage: {
      backgroundRuns: storageContext.backgroundRuns,
      timers: storageContext.timers,
      schedules: storageContext.schedules,
      secrets: storageContext.secrets,
    },
    sessionManager,
    terminalService,
    backgroundService,
    processService,
    timerService,
    // Блокер «идёт ход» — тот же признак, что у фоновых прогонов (шаг B6).
    isTurnActive: isBackgroundTurnActive,
    eventBus,
    securityAudit,
  });
  moveServiceRef.service = moveService;
  moveServiceRef.service = moveService;

  // ADR-101/ADR-051: шедулер появился — отдаём его тулам `schedule_*`
  // через рантайм автоматизации (late-bound).
  automationRuntime.scheduler = schedulerService;

  // ADR-092: авто-миграции схемы данных при старте (паритет со standalone-core) —
  // обязательная страховочная копия + межпроцессный лок. Миграция снапшотов скоупа —
  // зарегистрированная миграция реестра (`session-scope-snapshots-v1`), отдельный
  // прямой вызов больше не нужен. Fail-closed: ошибка не глушится.
  // ADR-098 (W5): в деградации миграции не применяем (фоллбек-каталог пуст —
  // страховочная копия/миграция были бы доменной записью в фоллбек).
  if (!storageDegraded) {
    await applyStartupMigrations({
      dataDir,
      settingsStore,
      sessionManager,
      projectStore,
      // ADR-160 (Ф11): порты миграций данных памяти/пайплайнов/проектов.
      memoryFacts: storageContext.memoryFacts,
      memoryIndexes: storageContext.memoryIndexes,
      projects: storageContext.projects,
      projectPipelines: storageContext.projectPipelines,
      pipelines: storageContext.pipelines,
      // ADR-097: под PG — advisory-лок драйвера вместо файлового `{dataDir}/migrate`.
      ...(storageContext.locks
        ? { mutex: storageContext.locks.createMutex({ name: 'startup-migrate' }) }
        : {}),
      resolveSystemDefaults: async () => ({
        mcpDefaultOn: await mcpRegistryStore.toDefaultServers(),
        skillsDefaultOn: (await resolveProjectSkillSeed(
          skillService,
          await settingsStore.getSkillsDisabledForNewProjects(),
        )).enabled,
      }),
    });
  }

  // PROP-145 (фаза 5a): материал SSH-ключей переезжает в единый слой секретов
  // (в записи ключа остаётся ссылка `secretRef`). Идёт ПОСЛЕ миграций схемы и
  // best-effort: legacy-материал читается прежним путём (с предупреждением), поэтому
  // сбой шага не должен останавливать старт (состояние покажет `synth doctor`).
  // ADR-098: в деградации не пишем в фоллбек-каталог.
  if (!storageDegraded) {
    await applyStartupSshKeysMigration({
      sshKeys: storageContext.sshKeys,
      secrets: storageContext.secrets,
      // Лог без значений: только счётчики и имена/id ключей — отчёт фасада.
      log: (message) => warning('SSH', message),
    });

    // PROP-145 (фаза 5b): signing-секреты webhook-подписок переезжают в vault
    // (`secretRef` в записи подписки). Best-effort и идемпотентно (паритет со
    // standalone-core): legacy-значение читается прежним путём, поэтому сбой шага
    // не останавливает старт (состояние покажет `synth doctor` — `webhooks-vault`).
    await applyStartupWebhookSecretsMigration({
      webhooks: storageContext.webhooks,
      secrets: storageContext.secrets,
      log: (message) => warning('WEBHOOKS', message),
    });

    // PROP-145 (фаза 5c): инстансные секреты, жившие только файлами (токен
    // `/metrics`, пароли прокси), получают запись в vault — файл остаётся
    // материализацией. Идемпотентно, значения не логируются.
    await bootstrapInstanceSecrets({
      dataDir,
      secrets: storageContext.secrets,
      proxyProfileNames: proxyPasswordProfileNames(config.synth.proxy),
      log: (message) => warning('SECRETS', message),
    });
  }

  // PROP-154 (Ф1): источники preflight-а архивации собраны выше — сборщиком
  // шага B11 (`app/move-archive-services.ts`: один набор замыканий для сессии
  // и проекта, чтобы четыре проверки не расползались копиями по точкам сборки).

  return {
    dataDir,
    // PROP-135 Ф6a: роутер портов исполнения — каталог профилей для
    // валидации `project.executor`/`settings.executorProfile` в роутах.
    executionRouter,
    // PROP-135 Ф6b-1: эффективная секция `execution` — admin-API профилей и
    // пулов (`/api/v2/execution/*`): `provider`/`pooling`/каталог профилей.
    executionConfig: execution,
    // ADR-135: секция `execution` **config-уровня** (без runtime) — база для
    // runtime-каталога профилей в `/api/v2/settings/execution` («дефолты»).
    fallbackExecutionConfig: baseExecution,
    // ADR-106 Ф3: реестр подтверждений (enforced-режим Authority-слоя).
    approvalRegistry,
    // PROP-145 (фаза 5d): сужающий гейт Authority для решений `canUseSecret` —
    // HTTP-граница (реестр MCP, проектный скоуп) берёт его отсюда, чтобы слой
    // не собирался второй раз.
    secretAuthority,
    // ADR-096: контекст хранения инстанса — для операций, которым нужен
    // целиком (напр. портативный экспорт/импорт проекта, ADR-091).
    storageContext,
    // ADR-094: реестр метрик (доменные коллекторы подключаются выше) и
    // остановка фоновых коллекторов на graceful shutdown.
    metrics,
    stopMetricsCollectors,
    projectStore,
    sessionManager,
    // ADR-089: остановка sweeper'а авто-архивации ephemeral-сессий.
    stopEphemeralSweeper,
    sshKeyStore,
    providerStore,
    modelStore,
    agentStore,
    // ADR-096 (W2.4): конфигурационные словари и реестр service-key — из контекста.
    dictionaries: dictionaryStore,
    serviceApiKeyStore,
    contextConfig,
    profilesStore,
    patternStore,
    settingsStore,
    defaultsStore,
    defaultWorkingDir,
    getDefaultAgentId,
    /**
     * ADR-126/ADR-069: эффективный project-trust гейт скиллов/команд/инструкций
     * (runtime > config), снятый на старте; нужен резолверу инструкций в
     * `mount-routes`.
     */
    skillsTrustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    egressResolver,
    egressLogConfig,
    securityAudit,
    egressRequests,
    // PROP-136 (слайс 136a): журнал исполнений команд — роуты
    // `/api/v2/audit/commands` читают тот же экземпляр, что пишет оркестратор.
    commandAuditLog,
    // PROP-132 (Ф3в): сервис терминалов инстанса (один на процесс) + его
    // остановка на graceful shutdown (`dispose()` закрывает живые терминалы).
    terminalService,
    stopTerminalService: () => terminalService.dispose(),
    // PROP-154 (Ф2): per-user стор настроек UI (core-фабрика pin/favorite).
    userSettings: storageContext.userSettings,
    // PROP-154 (Ф2): per-user стор настроек UI (core-фабрика pin/favorite).
    // PROP-141 (Часть D): сервис переноса сессии между проектами (роуты
    // `PATCH /sessions/:id { project_id }`).
    moveService,
    // PROP-154 (Ф1): preflight архивации сессии (таймеры/расписания/процессы/терминалы).
    // Чистая логика в core `sessions/archive-preflight.ts`; здесь только замыкания
    // над портами/сервисом (без зависимостей у модуля).
    archivePreflight: (sessionId: string) => sessionArchiveBlockers(sessionId, archiveLookups),
    // PROP-154 (Ф1): preflight архивации проекта (агрегация блокеров по сессиям проекта).
    archiveProjectPreflight: (projectId: string) => projectArchiveBlockers(projectId, archiveProjectLookups),
    // PROP-154 (Ф1): отключение привязок проекта при архивации (расписания/будильники/таймеры; флаг).
    disableProjectBindings: (projectId: string) =>
      disableProjectBindings(projectId, archiveProjectLookups, {
        timers: storageContext.timers,
        schedules: storageContext.schedules,
      }),
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд — для тестов/UI.
    commandPolicyProvider,
    // ADR-102 (волна 1): порт пред-агрегированных роллапов аналитики — для роутов отчётов.
    analyticsRollups,
    // ADR-157: бюджеты — служба (`/settings/budgets/usage`) и шов принуждения.
    budgetService,
    budgetAdmission,
    // ADR-102: write-path — сборщик роллапов (+ остановка hook-подписки и pruner'а).
    analytics,
    detachAnalyticsHooks,
    stopAnalyticsRollupPruner,
    stopEgressLogPruner,
    mcpManager,
    mcpRegistryStore,
    // ADR-105 (Ф3/Ф4): реестр описаний OAuth-провайдеров и сервис слоя доступов
    // (HTTP-контур `/api/v2/oauth/credentials`).
    oauthProviders,
    oauthCredentialService,
    // ADR-051/ADR-100: порт реестра пайплайнов (определения + экземпляры).
    pipelines: pipelineStore,
    // ADR-101 (Э5): движок пайплайнов (второй движок) — HTTP-роутов нет (Э6).
    pipelineEngine,
    // ADR-160 (Ф10): синхронизация шаблонов пайплайнов плагинов (старт-вызов
    // в `main.ts` и хуки жизненного цикла плагинов).
    syncPluginPipelines,
    // ADR-101 §9/ADR-116: хранилище артефактов прогонов поверх blob-порта —
    // получает HTTP-раздача `GET /pipeline-runs/:runId/artifacts/:name`.
    pipelineArtifacts,
    // ADR-115 × ADR-101: сервис вложений — проверка `attachments[]` в теле
    // запуска прогона (тот же экземпляр, что у приёма событий).
    pipelineAttachments: eventAttachmentService,
    // ADR-115: провайдер серверных миниатюр (`?variant=thumb` в роутах вложений).
    attachmentThumbnails,
    // ADR-101: реестр активных прогонов — общий для HTTP-роута пайплайнов и
    // встроенных тулов агента (soft-lock + отмена идущего прогона).
    pipelineRunControl,
    // ADR-086 §5: порт реестра установок пакетов расширений.
    packs: packStore,
    eventBus,
    queueManager,
    // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю (+ pruner).
    questionService,
    stopQuestionPruner,
    // ADR-155 (аддендум B1): ответ на вопрос поднимает ход, если его никто не ждёт.
    ...(resumeAfterQuestion ? { resumeAfterQuestion } : {}),
    // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов (+ pruner).
    backgroundService,
    stopBackgroundRunPruner,
    // PROP-097 (блок 5b): сервис фоновых шелл-процессов (+ pruner логов).
    processService,
    stopProcessLogPruner,
    // ADR-126 §5: сервис реестра скриптов проекта (HTTP-контур `/scripts*`).
    scriptService,
    // ADR-115: GC осиротевших вложений сообщений.
    stopAttachmentPruner,
    // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера.
    stopMediaTempPruner,
    // ADR-115: живое состояние настроек вложений (сервис/промпт/GC + админ-API).
    attachmentsSettings,
    // Политика ограничения контекстного окна (live, админ-API).
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    // Лимит тяжёлых операций с сессиями (live, админ-API `/settings/limits`).
    sessionOpsPerMinuteSettings,
    // Дефолты оптимизации контекста новых сессий (live, админ-API).
    contextDefaultsSettings,
    // Instance-wide лимиты заметок сессии (live, админ-API).
    stickyNotesLimitsSettings,
    // Instance-wide лимиты проектных инструкций (live, админ-API).
    instructionsLimitsSettings,
    // PROP-124: режим инстанса для SSH-ключей (live, админ-API).
    sshModeSettings,
    // Этап 1 roadmap 0.13 (блок 4): живое состояние секции `background`
    // (сервисы/прунеры/оркестратор + админ-API `/settings/background`).
    backgroundSettings,
    // ADR-149: собранный бюджет автовосстановления (env > runtime > config >
    // дефолт) — boot-план и производное поле DTO `status.recovery_exhausted`.
    recoveryBudget,
    // Журнал решений по подтверждениям прав: живое состояние секции `audit`
    // (режим + retention) и шов записи — для мутаций правил вне хода.
    auditSettings,
    // Правила подтверждений по умолчанию: живое состояние `permission`
    // (карта правил) — оркестратор берёт его дефолтом при сборке хода; роут
    // `/settings/permissions` обновляет и вызывает `refresh()`.
    permissionSettings,
    permissionAuditSink,
    // ADR-114: сервис worktree — HTTP-контур проектов и привязка сессии.
    worktreeService,
    webhookStore,
    webhookDeliveryStore,
    webhookService,
    stopWebhookDeliveryPruner,
    webhooksConfig,
    providerLoader,
    providerCache,
    // PROP-145 (шаг 3b): кэш разрешённых ключей провайдеров (env > vault >
    // legacy) — пересобирается роутами каталога после мутации ключа/ссылки.
    providerApiKeys,
    modelCache,
    modelLoader,
    modelWindowLoader,
    // ACL моделей (п.2 «ограничение доступа к моделям»): тот же шов, что у
    // оркестратора — HTTP-фабрики (`GET /models`, приём промпта, PATCH пары) и
    // WS-канал получают его из `mount-routes`/`app.ts`, правил у себя не держат.
    modelAccessGate,
    contextOptimizer,
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    gatewayConfig,
    protectedPathsStore,
    toolRegistry,
    agentRegistry,
    skillService,
    bundleStore,
    commandService,
    // ADR-126 §4: сервис сниппетов (`#`) — HTTP-контур `/api/v2/snippets`.
    snippetService,
    orchestrator,
    // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация установленного
    // (`app.ts`/`main.ts`) и точки для HTTP API/CLI (Ф5б-2/3). `host`+`installer` внутри.
    pluginRuntime,
    // ADR-077: порт исполнения — тот же инстанс, что у оркестратора и тулов
    // (резолвер проектных инструкций берёт его для `git rev-parse`).
    executionPort,
    processMessage,
    eventBindingStore,
    eventApiKeyStore,
    eventJournal,
    routeRuleStore,
    identityClaimStore,
    eventRouter,
    stopEventJournalPruner,
    scheduleStore,
    jobStore,
    // ADR-092: аудит-журнал обслуживания — порт слоя хранения (ADR-096).
    maintenanceAudit: storageContext.maintenanceAudit,
    resolveAgentTemplate,
    eventHub,
    requestSessionService,
    eventIngress,
    schedulerService,
    // PROP-141 (Часть B): движок таймеров/будильников + его остановка
    // (graceful shutdown — рядом с `stopScheduler`).
    timerService,
    stopTimerService: () => timerService?.stop(),
    // ADR-051 (дополнение): остановка цикла выбора лидера — он единственный
    // владелец лока, поэтому освобождение лок-а только здесь (graceful
    // shutdown: после сервисов, до закрытия хранилища).
    stopLeader: () => leader.stop(),
    /**
     * Живые (мутируемые) эффективные настройки — аксессоры, а не значения:
     * обновляются админкой в рантайме (`mountBackendRoutes`), читаются
     * потребителями через замыкания (ADR-071 §2.3.1 / ADR-084 / ADR-089).
     */
    live: {
      /** ADR-089: runtime-настройки «События» (`enabled`/per-key лимит — роуты). */
      getEvents: (): EventsRuntimeSettings => getEventsSettings(),
      /** ADR-089: live-применение runtime-настроек «События» — Router/funnel/pruner. */
      setEvents: (effective: EventsRuntimeSettings): void => {
        // Снимок «События» живёт в событийном контуре (шаг B13): присваивание —
        // там же, `Router`/funnel получают новый конфиг здесь же, как прежде.
        setEventsSettings(effective);
        eventRouter.updateConfig({
          allowedSources: effective.allowedSources,
          defaultMode: effective.defaultMode,
          defaultEphemeralTtl: effective.ephemeralTtl,
          autoBind: effective.autoBind,
          autoBindAgentTemplate: effective.autoBindAgentTemplate,
        });
        requestSessionService.updateConfig({
          defaultEphemeralTtl: effective.ephemeralTtl,
          unknownAgentTemplate: effective.unknownAgentTemplate,
          identityMap: effective.identityMap,
        });
      },
      /** ADR-084: live-применение runtime-настроек decision-слоя (микро-каскад/роутер). */
      setDecision: (effective: DecisionConfig): void => {
        effectiveDecisionSettings = effective;
        orchestrator.setDecisionConfig(effective);
      },
    },
  };
}

/** Зависимости backend-приложения (то, что вернул `createBackendDeps`). */
export type BackendDeps = Awaited<ReturnType<typeof createBackendDeps>>;
