/**
 * Телеметрия, метрики, журналы исполнений и политик — доменный сборщик
 * третьего шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После второго шага (`app/execution-services.ts`) контейнер зависимостей
 * остался god-объектом: `createStandaloneDeps` — 3 485 строк. Третий шаг
 * собирает в отдельный модуль **один контур наблюдаемости**: доменные
 * коллекторы реестра метрик (ADR-094), их хуки в сервисах, GC осиротевших
 * вложений и временных каталогов медиа-раннера (ADR-115) и два append-only
 * журнала — исполнений команд (PROP-136) и решений зеркального чекера
 * (PROP-136b). Правило у этих сущностей общее: они живут **ровно столько,
 * сколько живёт процесс**, собираются из разрешённого `config`/`dataDir` и
 * реестра метрик, а гасятся единым списком отписок (`stopMetricsCollectors`)
 * на graceful shutdown.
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
 *   старта, fail-closed).
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей этих сущностей: сервис webhooks, планировщик,
 * оркестратор и роуты получают `commandAuditLog`/`commandPolicyProvider` и
 * метрики-хуки из композиционного корня (`deps.ts`). Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): `dataDir` приходит параметром, а
 * журнал исполнений пишется своим экземпляром `CommandAuditLog`. Нет
 * LLM-вызовов и сети — только регистрация метрик и фоновые таймеры (все
 * `unref`).
 *
 * Порядок инициализации, проверки `metrics ? … : undefined` и `storageDegraded`,
 * порядок отписок в `stopMetricsCollectors` — прежние: поведение не меняется
 * (ADR-095).
 */
import { join } from 'node:path';
import type { SecurityConfig } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { LiveAttachmentsSettings } from '../../storage/runtime-settings.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { StandaloneConfig } from '../app.js';
import { startAttachmentPruner } from '../../engine/attachments/prune.js';
import { startMediaTempPruner } from '../../engine/media/pruner.js';
import { createCommandAuditLog } from '../../engine/security/command-audit.js';
import { createCommandPolicyProvider } from '../../engine/security/command-policy.js';
import {
  createAttachmentMetrics,
  setAttachmentMetricsHook,
} from '../../metrics/collectors/attachments.js';
import { createAuthorityMetrics } from '../../metrics/collectors/authority.js';
import { attachBusMetrics } from '../../metrics/collectors/bus.js';
import { createCommandAuditMetrics } from '../../metrics/collectors/command-audit.js';
import { createCommandPolicyMetrics } from '../../metrics/collectors/command-policy.js';
import { registerDecisionMetrics } from '../../metrics/collectors/decision.js';
import { createEventMetrics, startEventJournalMetrics } from '../../metrics/collectors/events.js';
import { createMemoryTelemetry, startMemoryMetrics } from '../../metrics/collectors/memory.js';
import { createSchedulerMetrics } from '../../metrics/collectors/scheduler.js';
import { startSessionMetrics } from '../../metrics/collectors/sessions.js';
import { startStorageMetrics } from '../../metrics/collectors/storage.js';
import { createWebhookMetrics } from '../../metrics/collectors/webhooks.js';

/**
 * Порты хранения, нужные контуру наблюдаемости (остальные не трогаем).
 *
 * `kind` — не порт, а состояние собранного backend'а: лейбл `backend` метрики
 * `synth_storage_backend_info` (только читается).
 */
type TelemetryPorts = Pick<
  StorageContext,
  | 'kind'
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
  /** Разрешённый конфиг standalone-инстанса (секции `attachments`, `security`). */
  config: StandaloneConfig;
  /** Каталог данных инстанса (журнал исполнений, размеры `dataDir`). */
  dataDir: string;
  /**
   * Порты слоя хранения (ADR-096): блобы и ссылки на них, память, источники
   * gauge'ей хранилища, журнал внешних событий и backend.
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
   * Эффективная секция `security` (env/runtime > config.yaml, ADR-023) —
   * источник `security.commandPolicy` для зеркального чекера команд.
   */
  effectiveSecurityConfig: (SecurityConfig & { askTimeoutMs?: number }) | undefined;
  /**
   * ADR-160: имена активных провайдеров памяти на момент скрейпа
   * (late-bound: реестр читает активации хоста плагинов на каждый вызов).
   */
  memoryProviders?: () => readonly string[];
}

/**
 * Собрать контур наблюдаемости: метрики и их хуки, GC вложений/медиа, журналы
 * исполнений и политик команд.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * метрики вложений → GC вложений → уборка медиа → доменные коллекторы (в том же
 * порядке отписок) → телеметрия памяти → журнал исполнений → чекер команд.
 */
export async function createTelemetry(input: CreateTelemetryInput) {
  const {
    config,
    dataDir,
    storage,
    storageDegraded,
    metrics,
    eventBus,
    sessionManager,
    attachmentsSettings,
    effectiveSecurityConfig,
    memoryProviders,
  } = input;

  // ADR-094/ADR-115: метрики вложений (`synth_attachment_*`) — создаются до GC,
  // чтобы счётчик удалённых объектов был доступен при первом прогоне.
  // `metrics` приходит только при `metrics.enabled=true`.
  const attachmentMetrics = metrics ? createAttachmentMetrics(metrics) : undefined;
  // ADR-115: GC осиротевших вложений. Критерий — нет ссылок (`blob_refs`) И
  // объект старше `attachments.gcDays` (живой объект может быть старым —
  // удалять по возрасту нельзя). `gcDays <= 0` — без ограничения. Значение
  // читается на каждом прогоне (runtime-настройка применяется без рестарта).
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
    : startMediaTempPruner({
        workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
      });

  // ADR-094: доменные коллекторы. `metrics` приходит только при
  // `metrics.enabled=true` — иначе реестр остается пустым (`/metrics` → 404).
  // Фоновые таймеры `unref`-ятся; остановка — `stopMetricsCollectors` на
  // graceful shutdown (`app.ts` / `main.ts`).
  const stopMetricsCollectors: Array<() => void> = [];
  // ADR-094: доменные хуки (колбэки сервисов) — создаются только при включённых метриках.
  const schedulerJobMetrics = metrics ? createSchedulerMetrics(metrics) : undefined;
  const webhookDeliveryMetrics = metrics ? createWebhookMetrics(metrics) : undefined;
  const eventMetrics = metrics ? createEventMetrics(metrics) : undefined;
  // ADR-106 Ф1: решения Authority-слоя (`synth_authority_decisions_total`) —
  // лейблы только `action`/`effect`/`source`, без id (ADR-094).
  const authorityMetrics = metrics ? createAuthorityMetrics(metrics) : undefined;
  if (metrics) {
    // ADR-115: сервис вложений собирается внутри фабрики роутов сессий, куда
    // метрики не прокинуть — ставим хуки в sink коллектора (снимается на stop).
    stopMetricsCollectors.push(setAttachmentMetricsHook(attachmentMetrics ?? null));
    stopMetricsCollectors.push(attachBusMetrics(metrics, eventBus));
    stopMetricsCollectors.push(startSessionMetrics(metrics, sessionManager));
    stopMetricsCollectors.push(
      startStorageMetrics(metrics, {
        sessions: storage.sessions,
        projects: storage.projects,
        providers: storage.providers,
        models: storage.models,
        agents: storage.agents,
        webhooks: storage.webhooks,
        schedules: storage.schedules,
        eventBindings: storage.eventBindings,
        eventRoutes: storage.eventRoutes,
        dataDir,
        backend: storage.kind,
        degraded: () => storageDegraded,
      }),
    );
    stopMetricsCollectors.push(registerDecisionMetrics(metrics));
    // ADR-094: размер журнала внешних событий (фон, раз в 5 минут).
    stopMetricsCollectors.push(startEventJournalMetrics(metrics, storage.eventJournal));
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

  // PROP-136 (слайс 136a): append-only журнал исполнений `execute_shell`/
  // `sandbox_exec`. Один экземпляр на инстанс: его пишет оркестратор и читает
  // `GET /api/v2/audit/commands`. `enabled` — `security.commandAudit`
  // (`SYNTH_COMMAND_AUDIT_ENABLED`); standalone по умолчанию выключен.
  const commandAuditMetrics = metrics ? createCommandAuditMetrics(metrics) : undefined;
  const commandAuditLog = createCommandAuditLog({
    dataDir,
    ...(config.securityConfig?.commandAudit ? { config: config.securityConfig.commandAudit } : {}),
    ...(commandAuditMetrics ? { metrics: commandAuditMetrics } : {}),
  });

  // PROP-136b (слайс 136b-2a): зеркальный чекер команд. Провайдер строится при
  // старте из `security.commandPolicy` (как у исполнителя: `enabled: true` без
  // адреса — ошибка старта, fail-closed). `enabled: false` → `null` — поведение
  // прежнее. Метрики — `synth_command_policy_*`.
  const commandPolicyMetrics = metrics ? createCommandPolicyMetrics(metrics) : undefined;
  const commandPolicyProvider = effectiveSecurityConfig?.commandPolicy
    ? createCommandPolicyProvider(effectiveSecurityConfig.commandPolicy, {
        ...(commandPolicyMetrics ? { metrics: commandPolicyMetrics } : {}),
      })
    : null;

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
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд (`null` — выключен).
    commandPolicyProvider,
  };
}
