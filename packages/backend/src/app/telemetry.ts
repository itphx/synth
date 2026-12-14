/**
 * Телеметрия, метрики, журналы исполнений и политик — доменный сборщик
 * третьего шага декомпозиции `app/deps.ts` (ADR-095, шаг B3).
 *
 * ## Зачем вынесено
 *
 * После шага B2 (`app/mcp-services.ts`) managed-контейнер зависимостей остался
 * god-объектом: `createBackendDeps` — 3 392 строки. Шаг B3 собирает в отдельный
 * модуль **один контур наблюдаемости**: доменные коллекторы реестра метрик
 * (ADR-094), их хуки в сервисах, GC осиротевших вложений и временных каталогов
 * медиа-раннера (ADR-115) и два append-only журнала — исполнений команд
 * (PROP-136) и решений зеркального чекера (PROP-136b). Правило у этих сущностей
 * общее: они живут **ровно столько, сколько живёт процесс**, собираются из
 * разрешённого `config`/`dataDir` и реестра метрик, а гасятся единым списком
 * отписок (`stopMetricsCollectors`) на graceful shutdown.
 *
 * ## Что здесь
 *
 * - метрики вложений (`synth_attachment_*`) и установка их sink-хука (сервис
 *   вложений собирается внутри фабрики роутов сессий, куда метрики не
 *   прокинуть), GC осиротевших вложений по `blob_refs` + `attachments.gcDays` и
 *   уборка временных каталогов медиа-раннера;
 * - доменные коллекторы `synth_*`: шина, сессии, хранилище (записи/деградация/
 *   размеры `dataDir`), решения, журнал внешних событий, память; хуки-колбэки
 *   сервисов — планировщик, webhooks, события, Authority-слой;
 * - телеметрия памяти: блоки памяти в промпте хода и recall-запросы плагина
 *   (ADR-107);
 * - append-only журнал исполнений `execute_shell`/`sandbox_exec` (PROP-136) и
 *   зеркальный чекер команд (PROP-136b; `enabled: true` без адреса — ошибка
 *   старта, fail-closed) — он вторым этапом, потому что строится из
 *   **эффективной** секции `security` (env > runtime > config.yaml, ADR-023),
 *   которая в `deps.ts` разрешается ниже блока метрик.
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей этих сущностей: сервис webhooks, планировщик,
 * оркестратор, терминалы и роуты получают `commandAuditLog`/
 * `commandPolicyProvider` и метрики-хуки из композиционного корня (`deps.ts`).
 * Нет обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): `dataDir` приходит
 * параметром, а журнал исполнений пишется своим экземпляром `CommandAuditLog`.
 * Нет LLM-вызовов и сети — только регистрация метрик и фоновые таймеры (все
 * `unref`).
 *
 * Порядок инициализации, проверки `metrics ? … : undefined` и `storageDegraded`,
 * порядок отписок в `stopMetricsCollectors` — прежние: поведение не меняется
 * (ADR-095).
 */
import type { SecurityConfig, SynthConfig } from '@itphx/synth-shared';
import type {
  CommandPolicyProvider,
  EventBus,
  LiveAttachmentsSettings,
  MetricsRegistry,
  SessionManager,
  StorageContext,
} from '@itphx/synth-core';
import {
  createAttachmentMetrics,
  createAuthorityMetrics,
  createCommandAuditLog,
  createCommandAuditMetrics,
  createCommandPolicyMetrics,
  createCommandPolicyProvider,
  createEventMetrics,
  createMemoryTelemetry,
  createSchedulerMetrics,
  createWebhookMetrics,
  attachBusMetrics,
  registerDecisionMetrics,
  setAttachmentMetricsHook,
  startAttachmentPruner,
  startEventJournalMetrics,
  startMediaTempPruner,
  startMemoryMetrics,
  startSessionMetrics,
  startStorageMetrics,
} from '@itphx/synth-core';

/**
 * Порты хранения, нужные контуру наблюдаемости (остальные не трогаем).
 *
 * `kind`/`degraded` — не порты, а состояние собранного backend'а: лейбл
 * `backend` метрики `synth_storage_backend_info` и признак деградации
 * (ADR-098), только читаются.
 */
type TelemetryPorts = Pick<
  StorageContext,
  | 'kind'
  | 'degraded'
  | 'blobs'
  | 'blobRefs'
  | 'memoryFacts'
  | 'memoryIndexes'
  | 'sessions'
  | 'projects'
  | 'providers'
  | 'models'
  | 'agents'
  | 'webhooks'
  | 'schedules'
  | 'eventBindings'
  | 'eventRoutes'
  | 'eventJournal'
>;

/** Зависимости сборки контура наблюдаемости (`deps.ts` — композиционный корень). */
export interface CreateTelemetryInput {
  /** Разрешённый конфиг инстанса (секция `security.commandAudit`). */
  config: SynthConfig;
  /** Корень рабочих каталогов (`workspacesRoot` инстанса): уборка `.synth-media`. */
  workspacesRoot: string;
  /** Каталог данных инстанса (журнал исполнений, размеры `dataDir`). */
  dataDir: string;
  /**
   * Порты слоя хранения (ADR-096): блобы и ссылки на них, память, источники
   * gauge'ей хранилища, журнал внешних событий и состояние backend'а.
   */
  storage: TelemetryPorts;
  /** ADR-098: хранилище деградировано — фоновые уборки не запускаются. */
  storageDegraded: boolean;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /** Шина событий инстанса (ADR-024): метрики ходов и активных стримов. */
  eventBus: EventBus;
  /** Менеджер сессий: gauge'и активных сессий и очередей. */
  sessionManager: SessionManager;
  /** Живое состояние секции `attachments` (retention GC — на каждом прогоне). */
  attachmentsSettings: LiveAttachmentsSettings;
  /**
   * ADR-160: имена активных провайдеров памяти на момент скрейпа
   * (late-bound: реестр читает активации хоста плагинов на каждый вызов).
   */
  memoryProviders?: () => readonly string[];
}

/**
 * Собрать контур наблюдаемости: метрики и их хуки, GC вложений/медиа, журнал
 * исполнений команд.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * метрики вложений → GC вложений → уборка медиа → доменные коллекторы (в том же
 * порядке отписок) → телеметрия памяти → журнал исполнений.
 */
export async function createTelemetry(input: CreateTelemetryInput) {
  const {
    config,
    workspacesRoot,
    dataDir,
    storage,
    storageDegraded,
    metrics,
    eventBus,
    sessionManager,
    attachmentsSettings,
    memoryProviders,
  } = input;
  const {
    sessions: fileStore,
    projects: projectStore,
    providers: providerStore,
    models: modelStore,
    agents: agentStore,
    webhooks: webhookStore,
    schedules: scheduleStore,
    eventBindings: eventBindingStore,
    eventRoutes: routeRuleStore,
    eventJournal,
  } = storage;

  // ADR-094/ADR-115: метрики вложений (`synth_attachment_*`) — создаются до GC,
  // чтобы счётчик удалённых объектов был доступен при первом прогоне.
  const attachmentMetrics = metrics ? createAttachmentMetrics(metrics) : undefined;
  // ADR-115: GC осиротевших вложений (нет ссылок `blob_refs` + объект старше
  // `attachments.gcDays`; `<= 0` — без ограничения).
  const stopAttachmentPruner = storageDegraded
    ? () => {}
    : startAttachmentPruner({
        blobs: storage.blobs,
        blobRefs: storage.blobRefs,
        gcDays: () => attachmentsSettings.getConfig().gcDays,
        ...(attachmentMetrics ? { metrics: attachmentMetrics } : {}),
      });

  // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера
  // (`{workspacesRoot}/.synth-media/<uuid>`). После жёсткого kill раннер не
  // успевает убрать каталог (`finally` не выполняется) — такие каталоги
  // копятся на общем томе. TTL 1 ч, интервал 6 ч, best-effort: каталога нет —
  // нечего убирать (создавать его не надо). В деградированном режиме
  // хранилища уборка не нужна (медиа не обрабатывается).
  const stopMediaTempPruner = storageDegraded
    ? () => {}
    : startMediaTempPruner({ workspacesRoot });

  // ADR-094: доменные коллекторы. `metrics` приходит только при
  // `metrics.enabled=true` — иначе реестр остаётся пустым (`/metrics` → 404).
  // Фоновые таймеры `unref`-ятся; остановка — `stopMetricsCollectors` на
  // graceful shutdown (`app.ts`/`main.ts`).
  const stopMetricsCollectors: Array<() => void> = [];
  // ADR-094: доменные хуки (колбэки сервисов) — создаются только при включённых метриках.
  const schedulerJobMetrics = metrics ? createSchedulerMetrics(metrics) : undefined;
  const webhookDeliveryMetrics = metrics ? createWebhookMetrics(metrics) : undefined;
  const eventMetrics = metrics ? createEventMetrics(metrics) : undefined;
  // ADR-106 Ф1: решения Authority-слоя (`synth_authority_decisions_total`) —
  // лейблы только `action`/`effect`/`source`, без id (ADR-094).
  const authorityMetrics = metrics ? createAuthorityMetrics(metrics) : undefined;
  // PROP-136 (слайс 136a): append-only журнал исполнений `execute_shell`/
  // `sandbox_exec`. Managed-профиль включает его по умолчанию
  // (`security.commandAudit.enabled`, `loadBackendConfig`).
  const commandAuditMetrics = metrics ? createCommandAuditMetrics(metrics) : undefined;
  const commandAuditLog = createCommandAuditLog({
    dataDir,
    ...(config.security?.commandAudit ? { config: config.security.commandAudit } : {}),
    ...(commandAuditMetrics ? { metrics: commandAuditMetrics } : {}),
  });
  if (metrics) {
    // ADR-115: сервис вложений собирается внутри фабрики роутов сессий, куда
    // метрики не прокинуть — ставим хуки в sink коллектора (снимается на stop).
    stopMetricsCollectors.push(setAttachmentMetricsHook(attachmentMetrics ?? null));
    stopMetricsCollectors.push(attachBusMetrics(metrics, eventBus));
    stopMetricsCollectors.push(startSessionMetrics(metrics, sessionManager));
    stopMetricsCollectors.push(
      startStorageMetrics(metrics, {
        sessions: fileStore,
        projects: projectStore,
        providers: providerStore,
        models: modelStore,
        agents: agentStore,
        webhooks: webhookStore,
        schedules: scheduleStore,
        eventBindings: eventBindingStore,
        eventRoutes: routeRuleStore,
        dataDir,
        backend: storage.kind,
        degraded: () => Boolean(storage.degraded),
      }),
    );
    stopMetricsCollectors.push(registerDecisionMetrics(metrics));
    // ADR-094: размер журнала внешних событий (фон, раз в 5 минут).
    stopMetricsCollectors.push(startEventJournalMetrics(metrics, eventJournal));
    // ADR-094/PROP-047: метрики памяти (`synth_memory_*`) — пересчёт на скрейпе.
    stopMetricsCollectors.push(startMemoryMetrics(metrics, {
      facts: storage.memoryFacts,
      indexes: storage.memoryIndexes,
      ...(memoryProviders ? { providers: memoryProviders } : {}),
    }));
  }

  // ADR-107: телеметрия памяти — блоки памяти в промпте хода и recall-запросы
  // плагина памяти. Метрики выключены — телеметрии нет (плагин и ход работают
  // как раньше).
  const memoryTelemetry = metrics ? createMemoryTelemetry(metrics) : undefined;

  return {
    // ADR-115: GC осиротевших вложений сообщений (остановка — на graceful shutdown).
    stopAttachmentPruner,
    // ADR-115 × ADR-077: уборка временных каталогов медиа-раннера.
    stopMediaTempPruner,
    // ADR-094: остановка фоновых коллекторов и снятие хуков (`graceful shutdown`).
    stopMetricsCollectors,
    // ADR-094: доменные хуки сервисов — планировщик (`onJob`), webhooks
    // (`onDelivery`), события и решения Authority-слоя (`onDecision`).
    schedulerJobMetrics,
    webhookDeliveryMetrics,
    eventMetrics,
    authorityMetrics,
    // ADR-107: телеметрия памяти — блоки промпта и recall-запросы плагина.
    memoryTelemetry,
    // PROP-136 (слайс 136a): журнал исполнений команд — его пишет оркестратор,
    // читают роуты `/api/v2/audit/commands` и контур исполнения (ADR-136).
    commandAuditLog,
  };
}

/** Зависимости второго этапа: зеркальный чекер команд (`deps.ts` — корень). */
export interface CreateCommandPolicyTelemetryInput {
  /**
   * Эффективная секция `security` (env/runtime > config.yaml, ADR-023) —
   * источник `security.commandPolicy` для зеркального чекера команд.
   */
  securityConfig: Pick<SecurityConfig, 'commandPolicy'> | undefined;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
}

/**
 * Собрать зеркальный чекер команд (`security.commandPolicy`).
 *
 * Второй этап, а не продолжение первого: эффективная секция `security`
 * мёржится в `deps.ts` **ниже** блока метрик, поэтому чекер строится там же, где
 * раньше (`enabled: true` без адреса — ошибка старта, fail-closed; `enabled:
 * false` → `null`, поведение прежнее).
 */
export function createCommandPolicyTelemetry(
  input: CreateCommandPolicyTelemetryInput,
): { commandPolicyProvider: CommandPolicyProvider | null } {
  const { securityConfig, metrics } = input;

  const commandPolicyMetrics = metrics ? createCommandPolicyMetrics(metrics) : undefined;
  const commandPolicyProvider = securityConfig?.commandPolicy
    ? createCommandPolicyProvider(securityConfig.commandPolicy, {
        ...(commandPolicyMetrics ? { metrics: commandPolicyMetrics } : {}),
      })
    : null;

  return { commandPolicyProvider };
}
