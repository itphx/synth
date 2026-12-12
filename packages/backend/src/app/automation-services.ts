/**
 * Автоматизации инстанса — исходящие вебхуки, шедулер и таймеры: доменный
 * сборщик девятого шага декомпозиции `app/deps.ts` (ADR-095, шаг B9).
 *
 * ## Зачем вынесено
 *
 * После шага B8 (`app/pipeline-services.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 2 691 строка. Девятый шаг собирает
 * в отдельный модуль **автоматизации инстанса**, то есть то, что инстанс делает
 * сам, без человека: исходящие вебхуки (ADR-052 этап II), планировщик расписаний
 * (ADR-051) и движок таймеров/будильников (PROP-141). Правило у этих сущностей
 * общее: у каждой свой тикер, свой журнал и свои метрики, все три живут **один
 * экземпляр на процесс**, а шедулер и таймеры вдобавок делят **один** лок лидера
 * (PROP-141: второй лок означал бы двух владельцев тиков). Образец — одноимённый
 * модуль core (`core/src/server/app/automation-services.ts`): тот же домен и та
 * же последовательность; отличаются входы — секция `webhooks` приходит уже
 * разрешённой (`config.synth.webhooks`), секции шедулера читаются из
 * `config.synth.scheduler` с теми же дефолтами схемы, а лок лидера при
 * `leaderElection=postgres` берётся из портов backend'а (`storageContext.locks`).
 *
 * Модуль экспортирует **два** сборщика, а не один: блоки стоят в разных местах
 * `deps.ts` и не могут собираться вместе — вебхуки нужны раньше (их сервис и
 * `webhooksConfig` получают HTTP-роуты подписок и объект зависимостей), а
 * шедулер — только после движка пайплайнов (цель расписания `mode:'pipeline'`
 * запускает прогон через `pipelineEngine`).
 *
 * ## Что здесь
 *
 * `createWebhookServices` — исходящие вебхуки (ADR-052 этап II):
 *
 * - `webhooksConfig` (`WebhooksConfig`) — разрешённая секция конфига инстанса
 *   (`config.synth.webhooks`; тот же объект получают роуты подписок);
 * - `webhookService` (`WebhookService`) — движок доставок над `EventBus`: реестр
 *   подписок (signing-секрет шифруется at-rest мастер-ключом) и журнал доставок
 *   из контекста хранения (ADR-096), метрики доставок (ADR-094: ok/error/blocked
 *   + retries/duration) и **отдельный** экземпляр egress-политики
 *   (`resolveWebhooks`) — граница доверия не смешивается с tools (ADR-099);
 * - старт `webhookService.start()` — **только** вне деградации хранилища
 *   (ADR-098: фоновые писатели в деградации не работают);
 * - `stopWebhookDeliveryPruner` — retention журнала доставок (сразу + каждые 6 ч,
 *   `deliveryRetentionDays`); в деградации — пустая остановка.
 *
 * `createSchedulerServices` — планировщик и таймеры:
 *
 * - `schedulerTickMs` — период тика из `scheduler.tickSec` (дефолт схемы 60 с);
 *   предупреждение ADR-097: `leaderElection=postgres` без advisory-локов
 *   backend'а вырождается в `AlwaysLeader` (warn, не отказ);
 * - `leader` (`LeaderCoordinator`) — **периодический** выбор лидера с ретраем и
 *   heartbeat (ADR-051, дополнение) поверх `SharedLeader` — один лок на шедулер и
 *   таймеры (PROP-141);
 * - `schedulerService` (`SchedulerService`) — cron/interval-планировщик с
 *   Job-историей, catch-up, хуком `schedule_fired` (ADR-030/ADR-090), метриками
 *   завершённых Job (ADR-094) и прямым запуском прогона для `mode:'pipeline'`
 *   (ADR-101);
 * - бэкфилл `projectId` у легаси-расписаний (PROP-141) — **до** старта шедулера,
 *   best-effort: ошибка не роняет старт, запись не теряется;
 * - `timerMetrics` (ADR-094: `synth_timer_*`) и `timerService` (`TimerService`,
 *   PROP-141 Часть B): доставка срабатывания **гибридом** — журнал и дедуп через
 *   событийный контур (`EventIngress` → Router → `TimerRuleProvider`), сама
 *   доставка в сессию — как завершение фонового прогона (ADR-113/ADR-104); аудит
 *   `scope:'timer'` и live-события в канале сессии (ADR-009/ADR-024, новых
 *   каналов нет). В деградации хранилища не собирается.
 *
 * ## Чего здесь нет
 *
 * Заполнения late-bound ссылок `deps.ts` (`timerServiceRef.service`,
 * `automationRuntime.scheduler`): это швы **между** доменами — `timerServiceRef`
 * живёт в `app/session-lifecycle.ts` (шаг B5), `automationRuntime` собирается в
 * `deps.ts`, поэтому присваивания остаются в `deps.ts` сразу после вызова
 * сборщиков (на прежнем месте). Нет сервиса переноса сессии (`moveService`,
 * PROP-141 Часть D — шаг B11), preflight'а архивации (PROP-154), HTTP-роутов
 * `webhooks*`/`schedules*`/`timers*` (их собирает `app/mount-routes.ts`) и
 * остановки сервисов (`stopScheduler`/`stopTimerService`/`stopLeader` — в объекте
 * зависимостей `deps.ts`). Нет обращений к `$SYNTH_DATA_DIR` в обход портов
 * (ADR-096): реестры подписок, доставок, расписаний, Job-истории, таймеров и
 * срабатываний приходят портами, а `dataDir` нужен только файловому локу лидера
 * (`FileLeader`); нет сети и LLM-вызовов.
 *
 * ## Late-bound
 *
 * Нет: всё, что читают блоки, собрано **выше** по `deps.ts` — шина событий (шаг
 * B7), телеметрия с метриками (шаг B3), egress-резолвер (шаг B1), шина хуков и
 * ingress событий (ADR-089), движок пайплайнов (шаг B8) и security-аудит из
 * контекста хранения. `defaultEphemeralTtl` приходит **значением** (снимок
 * `effectiveEvents.ephemeralTtl`), а не геттером — ровно как прежде: шедулер
 * читает его при сборке.
 *
 * Порядок инициализации, дефолты, проверки (`storageDegraded`,
 * `scheduler.enabled !== false`), `console`-предупреждения и комментарии —
 * прежние: поведение не меняется (ADR-095). Дословность переноса проверена
 * построчным `diff` вырезанных диапазонов `deps.ts`; единственные отличия —
 * подстановки портов/входов вместо замыканий (`storageContext.*` → локальные
 * имена, `config.synth.scheduler` → вход `config`, `storageContext.schedules` →
 * порт) и вынесенная строка `timerServiceRef.service = timerService`, которая
 * осталась в `deps.ts` на прежнем месте.
 */
import type { WebhooksConfig } from '@itphx/synth-shared';
import type {
  EventBus,
  EventIngress,
  HookBus,
  SchedulerJobMetrics,
  MetricsRegistry,
  StorageContext,
  EgressPolicyResolver,
  PipelineEngine,
  PipelineRunRecord,
  WebhookDeliveryMetrics,
} from '@itphx/synth-core';
import { WebhookService, startWebhookDeliveryPruner } from '@itphx/synth-core';
import {
  AlwaysLeader,
  FileLeader,
  LeaderCoordinator,
  SchedulerService,
  SharedLeader,
} from '@itphx/synth-core';
import { TimerService, TIMER_EVENT_SOURCE, TIMER_EVENT_TYPE, createTimerMetrics } from '@itphx/synth-core';
import type { BackendConfig } from '../lib/app-config.js';

/**
 * Порты хранения, нужные вебхукам (остальные не трогаем): реестр подписок
 * (signing-секрет шифруется at-rest мастер-ключом) и журнал доставок.
 */
type WebhookPorts = Pick<StorageContext, 'webhooks' | 'webhookDeliveries'>;

/** Зависимости сборки вебхуков (`deps.ts` — композиционный корень). */
export interface CreateWebhookServicesInput {
  /**
   * Разрешённая секция `webhooks` конфига инстанса: в managed-контуре секция
   * приходит из схемы конфига (дефолты уже применены), поэтому сборщик не
   * пересобирает объект с дефолтами — ровно как прежний блок `deps.ts`.
   */
  webhooksConfig: WebhooksConfig;
  /** Порты слоя хранения (ADR-096): подписки и журнал доставок. */
  storage: WebhookPorts;
  /** ADR-098: хранилище деградировано — движок не стартует, pruner пустой. */
  storageDegraded: boolean;
  /** Шина событий инстанса: движок доставок подписан на все события (ADR-024). */
  eventBus: EventBus;
  /** ADR-094: метрики доставок (ok/error/blocked + retries/duration); `undefined` — выключены. */
  webhookDeliveryMetrics: WebhookDeliveryMetrics | undefined;
  /**
   * ADR-099: **отдельный** экземпляр политики `egress.webhooks` (граница доверия
   * не смешивается с tools); резолвер живой — читается перед каждой доставкой.
   */
  egressResolver: Pick<EgressPolicyResolver, 'resolveWebhooks'>;
}

/**
 * Собрать контур исходящих вебхуков: секцию конфига, движок доставок над шиной
 * событий, его старт (только вне деградации) и retention журнала.
 *
 * Порядок — как в прежнем блоке `deps.ts`: конфиг → сервис → `start()` → pruner.
 * Наружу отдаются все три сущности: `webhooksConfig` и `webhookService` получают
 * HTTP-роуты подписок и объект зависимостей, `stopWebhookDeliveryPruner` —
 * graceful shutdown.
 */
export function createWebhookServices(input: CreateWebhookServicesInput) {
  const { webhooksConfig, storage, storageDegraded, eventBus, webhookDeliveryMetrics, egressResolver } = input;
  const { webhooks: webhookStore, webhookDeliveries: webhookDeliveryStore } = storage;

  // ADR-052 (этап II): исходящие webhooks — реестр подписок (signing-секрет
  // `whsec_…` шифруется at-rest мастер-ключом), append-only журнал доставок и
  // движок над той же шиной `EventBus`, что обслуживает сессии/SSE. Движок
  // подписывается на ВСЕ события шины (`subscribeAll`) — паритет с core
  // `server/app.ts`; `webhooks.enabled: false` (дефолт) глушит диспетчеризацию.
  const webhookService = new WebhookService({
    store: webhookStore,
    deliveryStore: webhookDeliveryStore,
    eventBus,
    // ADR-094: исходящие доставки (ok/error/blocked + retries/duration).
    onDelivery: webhookDeliveryMetrics,
    config: {
      ...webhooksConfig,
      // Отдельный экземпляр политики (граница доверия не смешивается с tools).
      resolvePolicy: () => egressResolver.resolveWebhooks(),
    },
  });
  if (!storageDegraded) webhookService.start();
  // Retention-очистка журнала доставок: сразу при старте + каждые 6 ч (unref).
  const stopWebhookDeliveryPruner = storageDegraded
    ? () => {}
    : startWebhookDeliveryPruner(webhookDeliveryStore, {
        getRetentionDays: () => webhooksConfig.deliveryRetentionDays,
      });

  return {
    // ADR-052 этап II: секция конфига — тот же объект у роутов подписок.
    webhooksConfig,
    // Движок доставок над `EventBus` (подписки, подпись, retry/backoff, дедуп).
    webhookService,
    // Retention журнала доставок — остановка на graceful shutdown.
    stopWebhookDeliveryPruner,
  };
}

/**
 * Порты хранения, нужные шедулеру и таймерам (остальные не трогаем): реестр
 * расписаний и Job-история, реестр таймеров и append-only история срабатываний,
 * advisory-локи backend'а (ADR-097, только при PG) и security-аудит.
 */
type SchedulerPorts = Pick<
  StorageContext,
  'schedules' | 'jobs' | 'timers' | 'timerFirings' | 'locks' | 'securityAudit'
>;

/** Зависимости сборки шедулера и таймеров (`deps.ts` — композиционный корень). */
export interface CreateSchedulerServicesInput {
  /** Конфиг backend-инстанса: секция `scheduler` (секции схемы уже разрешены). */
  config: BackendConfig;
  /** Каталог данных инстанса — файловый лок лидера (`FileLeader`, ADR-051). */
  dataDir: string;
  /** ADR-098: хранилище деградировано — шедулер не стартует, таймеров нет. */
  storageDegraded: boolean;
  /** Порты слоя хранения (ADR-096): расписания/Job, таймеры/срабатывания, локи, аудит. */
  storage: SchedulerPorts;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /**
   * Шина событий инстанса (ADR-009/ADR-024): live-события срабатываний в канале
   * сессии — новых каналов не заводится.
   */
  eventBus: EventBus;
  /**
   * Ingress событий (ADR-089): cron-события шедулера и срабатывания таймеров идут
   * через него — маршрутизацию выполняет Router (`SchedulerRuleProvider`/
   * `TimerRuleProvider`).
   */
  eventIngress: EventIngress;
  /** ADR-030 (Ф0 ADR-090): шина хуков — эмит `schedule_fired`. */
  hooks: HookBus;
  /** PROP-141: TTL ephemeral-сессий по умолчанию (снимок `events.ephemeralTtl`). */
  defaultEphemeralTtl: string;
  /** ADR-094: завершённые Job шедулера (outcome + дрейф cron); `undefined` — выключены. */
  schedulerJobMetrics: SchedulerJobMetrics | undefined;
  /**
   * ADR-101: второй движок инстанса — цель расписания `mode:'pipeline'` запускает
   * прогон напрямую (событие в Router не публикуется).
   */
  pipelineEngine: PipelineEngine;
}

/**
 * Результат сборки шедулера и таймеров. Тип объявлен явно (а не выведен):
 * выведенный тянет за собой тип метрик из `dist`-пути core, который TS не может
 * назвать в декларации пакета (TS2742). `timerMetrics` — ровно тип сборщика
 * core, повторно он здесь не объявляется.
 */
export interface SchedulerServices {
  /** ADR-051/ADR-089/PROP-141: общий лидер — единственный владелец лока. */
  leader: LeaderCoordinator;
  /** ADR-051/ADR-089: планировщик расписаний. */
  schedulerService: SchedulerService;
  /** ADR-094: метрики `synth_timer_*`; `undefined` при выключенных метриках. */
  timerMetrics: ReturnType<typeof createTimerMetrics> | undefined;
  /** PROP-141 (Часть B): движок таймеров; в деградации — `undefined`. */
  timerService: TimerService | undefined;
}

/**
 * Собрать планировщик и движок таймеров: тик, **общий** лидер-выбор, шедулер с
 * бэкфиллом проектов и стартом, метрики таймеров и сам движок с его стартом.
 *
 * Порядок — как в прежнем блоке `deps.ts`: тик → предупреждение о лидере →
 * `LeaderCoordinator` (+ `start()`) → `SchedulerService` → бэкфилл `projectId` →
 * старт шедулера → метрики таймеров → `TimerService` → его старт.
 *
 * `leader` возвращается наружу: он **единственный** владелец лока, поэтому
 * освобождается только на graceful shutdown (`stopLeader` в объекте
 * зависимостей, после сервисов и до закрытия хранилища). `schedulerService`
 * отдаётся в late-bound рантайм автоматизации (`automationRuntime.scheduler`),
 * `timerMetrics` — потребителям метрик; `timerService` — в late-bound ссылку
 * жизненного цикла сессий (`timerServiceRef.service` заполняет `deps.ts` сразу
 * после сборки).
 *
 * Функция асинхронная из-за бэкфилла `projectId`: он ждёт порт расписаний —
 * ровно как прежде `await` в `deps.ts`. Остальные шаги синхронны.
 */
export async function createSchedulerServices(
  input: CreateSchedulerServicesInput,
): Promise<SchedulerServices> {
  const {
    config,
    dataDir,
    storageDegraded,
    storage,
    metrics,
    eventBus,
    eventIngress,
    hooks,
    defaultEphemeralTtl,
    schedulerJobMetrics,
    pipelineEngine,
  } = input;
  const {
    schedules: scheduleStore,
    jobs: jobStore,
    timers,
    timerFirings,
    locks,
    securityAudit,
  } = storage;

  // ADR-051 (срез) / ADR-089: планировщик публикует cron-события через ingress.
  // `start()` гейтится конфигом (`scheduler.enabled: false` — тикер не стартует),
  // ошибки старта логируются и не роняют процесс; остановка — `stopScheduler`.
  const schedulerTickMs = config.synth.scheduler.tickSec * 1000;
  // ADR-097: `leaderElection=postgres` требует advisory-локов backend'а
  // (`storage.backend=postgres`); иначе — предупреждение и AlwaysLeader.
  if (config.synth.scheduler.leaderElection === 'postgres' && !locks) {
    console.warn(
      '[scheduler] leaderElection=postgres, но backend не предоставляет advisory-локи ' +
        '(нужен storage.backend=postgres) — используется AlwaysLeader',
    );
  }
  // ADR-051/ADR-089 + PROP-141: **общий** лидер-выбор для шедулера и движка
  // таймеров. Второй лок означал бы двух владельцев (тик расписаний в одной
  // реплике, таймеров — в другой), а `FileMutex` повторно не захватывается тем
  // же экземпляром. `SharedLeader` — один лок на оба тикера.
  //
  // ADR-051 (дополнение): выбор лидера — **периодический** процесс с ретраем и
  // heartbeat (`LeaderCoordinator`), а не однократный `acquire()` на старте.
  // Иначе под, проигравший гонку за advisory-лок при rolling update, оставался
  // не-лидером навсегда: тикеров нет, ретрая нет — хотя лок уже свободен.
  const leaderElection = config.synth.scheduler.leaderElection;
  const leaderName =
    leaderElection === 'postgres' && locks
      ? 'postgres'
      : leaderElection === 'file'
        ? 'file'
        : 'always';
  const leader = new LeaderCoordinator({
    inner: new SharedLeader(
      leaderElection === 'file'
        ? new FileLeader({ dataDir, tickMs: schedulerTickMs })
        : leaderElection === 'postgres' && locks
          ? locks.createLeader({ name: 'scheduler/leader', tickMs: schedulerTickMs })
          : new AlwaysLeader(),
    ),
    tickMs: schedulerTickMs,
    name: leaderName,
  });
  // Старт цикла не роняет процесс: ошибка попытки — warn, дальше цикл ретраит.
  void leader.start().catch((err) => {
    console.warn(
      `[leader] не удалось запустить выбор лидера: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  const schedulerService = new SchedulerService({
    scheduleStore,
    ingress: eventIngress,
    jobStore,
    tickMs: schedulerTickMs,
    defaultEphemeralTtl,
    catchUp: config.synth.scheduler.catchUp,
    jobRetentionDays: config.synth.scheduler.jobRetentionDays,
    // ADR-030 (Ф0 ADR-090): хук `schedule_fired` (async, метаданные расписания).
    hooks,
    // ADR-094: завершённые Job (outcome + дрейф cron).
    onJob: schedulerJobMetrics,
    // ADR-101: цель расписания `mode:'pipeline'` — прямой запуск прогона.
    // Прогон идёт в фоне: ждём только `onStarted` (id прогона), не конца.
    runPipeline: async ({ projectId, pipelineId, version, payload, dedupKey }) => {
      const started = new Promise<PipelineRunRecord>((resolve, reject) => {
        const p = pipelineEngine.run({
          projectId,
          pipelineId,
          ...(version !== undefined ? { version } : {}),
          trigger: { kind: 'schedule', source: 'cron', type: 'schedule_fired', payload, dedupKey },
          onStarted: resolve,
        });
        // Ошибка до старта — reject (Job → error). Ошибка после старта — в журнале
        // прогона; обработчик снимает unhandled rejection, `reject` уже не сработает.
        p.catch(reject);
      });
      const run = await started;
      return { runId: run.id };
    },
    // ADR-051/ADR-089/ADR-096: лидер-выбор — `LeaderCoordinator` (ретрай +
    // heartbeat). `file` — файловый лок на общем dataDir, `postgres` —
    // session-level advisory-lock драйвера (доступен только при PG-backend).
    // PROP-141: тот же лидер-выбор — и у шедулера, и у таймеров.
    leader,
  });
  // PROP-141: бэкфилл `projectId` у легаси-расписаний (идемпотентно).
  //
  // Выполняется **до** старта шедулера: инстансных автоматизаций нет, каждое
  // расписание принадлежит проекту. Проект выводится из цели (`pipeline`/
  // `ephemeral` — из самой цели, `bound`/`queue` — у сессии-цели); вывести
  // нельзя — запись остаётся в реестре, но отключается (`project_required`)
  // и не срабатывает. Ошибка бэкфилла не роняет старт (запись не теряется).
  try {
    const backfill = await scheduleStore.backfillProjectIds?.();
    if (backfill && (backfill.backfilled > 0 || backfill.disabled > 0)) {
      console.warn(
        `[scheduler] бэкфилл проектов расписаний: проект проставлен у ${backfill.backfilled}, `
          + `отключено ${backfill.disabled}`,
      );
    }
  } catch (err) {
    console.warn(
      `[scheduler] бэкфилл проектов расписаний не удался: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (config.synth.scheduler.enabled !== false && !storageDegraded) {
    void schedulerService.start().catch((err) => {
      console.warn(`[scheduler] не удалось запустить: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // PROP-141 (Часть B, «Доставка»): движок таймеров/будильников.
  //
  // Доставка — **гибрид** (PROP-141, «Доставка»): журнал и дедуп — через
  // событийный контур (`EventIngress` → Router → `TimerRuleProvider`), сама
  // доставка в сессию — как завершение фонового процесса (ADR-113/ADR-104):
  // вклинивание в текущий ход, иначе очередь, иначе запись в историю.
  const timerMetrics = metrics ? createTimerMetrics(metrics) : undefined;
  const timerService = storageDegraded
    ? undefined
    : new TimerService({
        // ADR-096: порты реестра таймеров и истории срабатываний.
        timers,
        firings: timerFirings,
        // Ошибка доставки пробрасывается наружу — движок ставит `outcome:'error'`.
        deliver: async (timer, firing, meta) => {
          const result = await eventIngress.ingest({
            source: TIMER_EVENT_SOURCE,
            type: TIMER_EVENT_TYPE,
            payload: {
              sessionId: timer.sessionId,
              timerId: timer.id,
              kind: timer.kind,
              repeat: timer.repeat.mode,
              comment: timer.comment,
              ...(timer.name ? { name: timer.name } : {}),
              scheduledFor: firing.scheduledFor,
              firedAt: firing.firedAt,
              catchup: meta.catchup,
            },
            // Дедуп по (таймер, плановое время) — повторный тик и смена лидера
            // не дают двух сообщений.
            dedupKey: `timer:${timer.id}:${firing.scheduledFor}`,
            identity: { principalId: timer.ownerId },
          });
          if (result.error) throw new Error(result.error);
        },
        // PROP-141: лидер тот же, что у шедулера (второго тикера нет).
        leader,
        // ADR-094: метрики `synth_timer_*`.
        metrics: timerMetrics,
        // Аудит `scope:'timer'` (создание/правка/срабатывание/отмена).
        audit: securityAudit,
        // Live-события в канале сессии (ADR-009/ADR-024; новых каналов нет).
        onEvent: (sessionId, type, data) => {
          eventBus.publish(sessionId, type, data);
        },
      });
  if (timerService) {
    void timerService.start().catch((err) => {
      console.warn(`[timers] не удалось запустить: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  return {
    // ADR-051/ADR-089/PROP-141: общий лидер шедулера и таймеров — единственный
    // владелец лока (освобождается в `stopLeader` на graceful shutdown).
    leader,
    // ADR-051/ADR-089: планировщик расписаний (старт — выше, вне деградации);
    // тулы `schedule_*` получают его через `automationRuntime.scheduler`.
    schedulerService,
    // ADR-094: метрики `synth_timer_*` (сборщик отдаёт их движку и наружу).
    timerMetrics,
    // PROP-141 (Часть B): движок таймеров/будильников; в деградации — `undefined`.
    timerService,
  };
}
