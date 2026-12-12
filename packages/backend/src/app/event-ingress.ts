/**
 * Событийный контур и ingress — доменный сборщик тринадцатого шага декомпозиции
 * `app/deps.ts` (ADR-095, шаг B13).
 *
 * ## Зачем вынесено
 *
 * После шага B12 (`app/plugin-services.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 2 436 строк. Тринадцатый шаг
 * собирает в отдельный модуль **событийный контур**: путь внешнего события от
 * приёма до сообщения в сессии. Правило, по которому эти сущности стоят рядом,
 * одно: это одна цепочка `EventIngress → RequestSessionService → EventRouter →
 * deliver`, и каждый её участник живёт ровно для следующего (Router решает,
 * funnel материализует сессию и публикует `session.created`, ingress принимает
 * событие и проверяет вложения), поэтому собираются они вместе и в прежнем
 * порядке. Образец — одноимённый модуль core
 * (`core/src/server/app/event-ingress.ts`): тот же домен и та же
 * последовательность; отличаются входы (`config.synth.*` вместо
 * `StandaloneConfig`-секций верхнего уровня), managed-специфика
 * `onSessionMaterialized` (подписка WS-хаба `EventHub` — в core её получает
 * сборка аксессоров) и decision-настройки — геттером (см. «Late-bound»).
 *
 * ## Что здесь
 *
 * - `runtimeEvents` / `effectiveEvents` — эффективные настройки раздела «События»
 *   (config.yaml `events` поверх runtime-настроек, ADR-089 Блок 3): единый
 *   источник для Router, funnel, pruner'а и роутов; `getEventsSettings` /
 *   `setEventsSettings` — тот же живой снимок для `onEventsChange` (правка из
 *   админки применяется без рестарта);
 * - `eventRouter` (`EventRouter`, ADR-089) — ядро маршрутизации внешних событий с
 *   четырьмя правилами в прежнем порядке приоритета: cron/расписание
 *   (`SchedulerRuleProvider`, ADR-051), таймеры/будильники (`TimerRuleProvider`,
 *   PROP-141 Часть B — свой источник `timer` и тип `timer_fired`), проектные
 *   правила (`ProjectRuleProvider`) и decision-маршрутизация на промахе
 *   декларативных правил (`DecisionRuleProvider`, ADR-084 × ADR-089; fail-safe:
 *   ошибка/низкая уверенность → `null`, Router идёт к фоллбеку);
 *   `stopEventJournalPruner` — retention журнала событий (сразу + каждые 6 ч,
 *   ADR-089 Блок 2), в деградированном хранилище — пустая остановка (ADR-098);
 * - `resolveAgentTemplate` — резолвинг `agentTemplate` события/правила через
 *   `AgentRegistry` (неизвестный или отключённый агент → `null`);
 * - `eventHub` (`EventHub`) — центральный диспетчер подписок managed-контура
 *   (WS/SSE). Создаётся **здесь**, потому что нужен ровно следующему участнику
 *   цепочки: `onSessionMaterialized` подписывает клиентов владельца на сессии,
 *   созданные после их подключения (`subscribeToSession`, ADR-089), — инвариант
 *   18 в managed-профиле. Тот же экземпляр отдаётся наружу (движок пайплайнов,
 *   объект зависимостей);
 * - `resolveExternalIdentity` (`createExternalIdentityResolver`) — внешний
 *   отправитель (профиль `identities`, `principalId`) → пользователь инстанса.
 *   `localUserId` **не передаётся** (отличие от core осознанное: в managed
 *   владелец приходит из OIDC, нормализация «локальный = `local`» — инвариант 19
 *   — не применяется; ровно как прежний блок `deps.ts`, где ключа не было);
 * - `pipelineTracker` (`PipelineTracker`, ADR-089/ADR-100) — автомат публикации
 *   пайплайна по решению с `pipeline: {id, step}` (через порт `pipelines`);
 * - `resolveLlmDefaults` — дефолтная пара провайдер/модель инстанса для funnel'а и
 *   движка пайплайнов (runtime-пара «Модели» → config.yaml `llm`), явные значения
 *   сессии/выхода выше;
 * - `requestSessionService` (`RequestSessionService`, ADR-089) — **единый funnel
 *   создания сессии** (инвариант 15): `POST /sessions`, тул `task` и внешние
 *   события ходят только сюда; claim-flow идентичности (`IdentityClaimStore`),
 *   дефолтный агент/модель инстанса, `project.llm`, материализация сессии с
 *   публикацией `session.created` (инвариант 18) и доставка сообщения по режиму:
 *   `run` — обычный user-промпт через `enqueueUserMessage`, `steer` — как
 *   завершение фонового прогона (ADR-104/ADR-113/ADR-155 п. 2), `defer` — только
 *   очередь владельца;
 * - `mediaRunner` (`createMediaRunner`, ADR-115 × ADR-077) — единая точка запуска
 *   ffmpeg (inline — локально, remote — на исполнителе в общем workspace),
 *   `attachmentThumbnails` (`ThumbnailService`) — серверные миниатюры вложений,
 *   `eventAttachmentService` (`AttachmentService`) — проверка ссылок
 *   `attachments[]` события и лимиты `attachments.maxFilesPerMessage`/
 *   `maxBytesPerFile` (runtime-настройки — живые);
 * - `eventIngress` (`EventIngress`, ADR-089 Этап 6) — точка приёма внешних
 *   событий.
 *
 * ## Чего здесь нет
 *
 * Сборки хода: `orchestrator` (его получает этот модуль готовым — как держателя
 * decision-провайдера и обфускации user-сообщения; сам он собирается в
 * `app/orchestrator-services.ts`, шаг B14), `processMessage` и
 * `resumeAfterQuestion` остаются в `deps.ts` (швы композиционного корня —
 * осознанно). Нет допуска по hard-бюджету в `deliver` (`getAdmission`): в
 * managed-контуре этот шов в событийный путь **не передавался** и не появился —
 * перенос дословный, поведение не меняется (в core `deliver` его получает).
 * Нет boot-восстановления сессий и восстановления ожиданий подтверждения
 * (ADR-029); нет HTTP-роутов событий/подписок (`routes/events*`,
 * `routes/webhooks*`); нет шедулера расписаний и движка таймеров — они
 * собираются **ниже** и получают `eventIngress` входом
 * (`app/automation-services.ts`, шаг B9); нет движка пайплайнов
 * (`app/pipeline-services.ts`, шаг B8 — он сам берёт `eventIngress`,
 * `eventAttachmentService`, `resolveLlmDefaults` и `eventHub`); нет
 * возвращаемого объекта зависимостей. Нет обращений к `$SYNTH_DATA_DIR` в обход
 * портов (ADR-096): bindings/журнал/правила/claim, дедуп, профили, пайплайны,
 * проекты, расписания и blobs приходят из контекста хранения, а корень рабочих
 * каталогов медиа-раннера — обязательное поле конфига инстанса
 * (`config.workspacesRoot`, прежний fallback `{dataDir}/workspaces` в этом
 * профиле не использовался).
 *
 * ## Late-bound
 *
 * Динамика сохранена прежними замыканиями: живые decision-настройки (ADR-084)
 * приходят **геттером** (`getDecisionSettings`) — `effectiveDecisionSettings`
 * объявлена выше по `deps.ts` и меняется live-патчем (`deps.live.setDecision` →
 * `orchestrator.setDecisionConfig`), снимок сломал бы оба;
 * `attachmentsSettings.getConfig()` читается в момент вызова (runtime-патч
 * вложений применяется без рестарта). Всё остальное собрано **выше** по
 * `deps.ts` и приходит снимком: `processMessage` (`orchestrator.
 * createProcessMessage()`), `notifyBackgroundParent` (шаг B6),
 * `getDefaultAgentId`, `eventBus`/`queueManager` (шаг B7), реестр агентов и
 * оркестратор (шаг B14).
 *
 * Порядок инициализации (настройки → Router → pruner → правила → резолверы
 * шаблонов/идентичности → хаб → трекер → дефолты LLM → funnel → медиа/вложения →
 * ingress), дефолты (`unspecified`-поля конфига), проверки (`storageDegraded` →
 * пустая остановка pruner'а) и комментарии (ADR-089, ADR-051, ADR-084, PROP-141,
 * PROP-133, ADR-115, ADR-155, инварианты 15/18) — прежние: поведение не
 * меняется (ADR-095). Дословность переноса проверена построчным `diff`
 * вырезанного диапазона `deps.ts`; единственные отличия — подстановки портов
 * вместо замыканий (`storageContext.blobs`/`storageContext.blobRefs` → локальные
 * имена `blobs`/`blobRefs`) и геттер decision-настроек вместо замкнутой
 * переменной.
 */
import type { DecisionConfig, Message } from '@itphx/synth-shared';
import { parsePrincipalId } from '@itphx/synth-shared';
import type {
  AgentRegistry,
  AnalyticsRecorder,
  ChatOrchestrator,
  EventBus,
  EventMetricsHooks,
  ExecutionPort,
  HookBus,
  LiveAttachmentsSettings,
  QueueProcessorManager,
  SessionManager,
  StorageContext,
} from '@itphx/synth-core';
import {
  AttachmentService,
  DecisionRuleProvider,
  EventIngress,
  EventRouter,
  PipelineTracker,
  ProjectRuleProvider,
  RequestSessionService,
  SchedulerRuleProvider,
  TIMER_EVENT_SOURCE,
  ThumbnailService,
  TimerRuleProvider,
  addEventAttachmentRefs,
  createExternalIdentityResolver,
  createMediaRunner,
  enqueueUserMessage,
  eventToMessage,
  mergeEventsConfig,
  startEventJournalPruner,
} from '@itphx/synth-core';
import type { DecisionAgentCandidate } from '@itphx/synth-core';
import type { BackendConfig } from '../lib/app-config.js';
import { EventHub } from '../events/hub.js';

/**
 * Порты хранения, нужные событийному контуру (остальные не трогаем): сторы
 * bindings/журнала/правил/claim и дедупа (ADR-089), настройки (runtime-секция
 * «События» и пара «Модели»), профили (резолвер внешнего отправителя),
 * пайплайны (трекер экземпляров ADR-100), проекты (`project.llm`, сессия события
 * и подписка хаба), расписания (cron-правило) и blobs (вложения события и
 * медиа-раннер).
 */
type EventPorts = Pick<
  StorageContext,
  | 'settings'
  | 'eventBindings'
  | 'eventJournal'
  | 'eventRoutes'
  | 'identityClaims'
  | 'dedup'
  | 'profiles'
  | 'pipelines'
  | 'projects'
  | 'schedules'
  | 'blobs'
  | 'blobRefs'
>;

/** Зависимости сборки событийного контура (`deps.ts` — композиционный корень). */
export interface CreateEventIngressInput {
  /** Разрешённый конфиг backend-инстанса: секции `events`/`llm`, корень workspace. */
  config: BackendConfig;
  /** Порты слоя хранения (ADR-096): сторы событий, профили, пайплайны, blobs. */
  storage: EventPorts;
  /** ADR-098: хранилище деградировано — retention журнала событий не запускается. */
  storageDegraded: boolean;
  /** Шина событий инстанса: `session.created` и события хода (ADR-024/ADR-089). */
  eventBus: EventBus;
  /** Менеджер процессоров очереди — доставка сообщения события в ход сессии. */
  queueManager: QueueProcessorManager;
  /** Менеджер сессий: материализация сессии события и очередь владельца. */
  sessionManager: SessionManager;
  /** Реестр агентов: резолвинг `agentTemplate` и кандидаты decision-вопроса. */
  agentRegistry: AgentRegistry;
  /**
   * Оркестратор — держатель decision-провайдера (ADR-084) и обфускации
   * user-сообщения до записи в историю (ADR-036): событие идёт тем же путём,
   * что обычный промпт.
   */
  orchestrator: ChatOrchestrator;
  /** Ядровая шина хуков (ADR-030): точка расширения Router и funnel'а. */
  hooks: HookBus;
  /** ADR-094: метрики решений Router и приёма событий (`undefined` без метрик). */
  eventMetrics: EventMetricsHooks | undefined;
  /** ADR-102: сборщик decision-роллапов (персистентные метрики ADR-084). */
  analytics: AnalyticsRecorder | undefined;
  /**
   * ADR-084: эффективный конфиг decision-слоя — **геттер**: значение меняется
   * live-патчем (`deps.live.setDecision`), снимок сломал бы оба потребителя.
   */
  getDecisionSettings: () => DecisionConfig;
  /** Агент по умолчанию инстанса (админка «Агенты» поверх `DEFAULT_AGENT_ID`). */
  getDefaultAgentId: () => Promise<string>;
  /** Обработчик хода, собранный оркестратором (`orchestrator.createProcessMessage()`). */
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  /** ADR-104/ADR-113/ADR-155 п. 2: единый нотификатор (доставка `steer`). */
  notifyBackgroundParent: (sessionId: string, message: Message) => Promise<void>;
  /** ADR-115: живые настройки вложений (лимиты события и серверные миниатюры). */
  attachmentsSettings: LiveAttachmentsSettings;
  /** ADR-077: порт исполнения — удалённый `ffmpeg` медиа-раннера. */
  executionPort: ExecutionPort;
}

/**
 * Собрать событийный контур: настройки «События», Router с правилами, хаб
 * подписок, резолверы (шаблон агента, внешняя идентичность), funnel создания
 * сессий, медиа/вложения и ingress.
 *
 * Порядок — как в прежнем блоке `deps.ts`: настройки → Router → pruner → правила
 * (scheduler → timer → project → decision) → резолвер шаблонов → хаб →
 * резолвер идентичности → трекер → дефолты LLM → funnel → медиа-раннер →
 * миниатюры → сервис вложений → ingress. Наружу отдаётся всё, что читают ниже по
 * `deps.ts` (шедулер, движок пайплайнов, `live`-аксессоры, роуты) и возвращаемый
 * объект зависимостей.
 */
export async function createEventIngress(input: CreateEventIngressInput) {
  const {
    config,
    storage,
    storageDegraded,
    eventBus,
    queueManager,
    sessionManager,
    agentRegistry,
    orchestrator,
    hooks,
    eventMetrics,
    analytics,
    getDecisionSettings,
    getDefaultAgentId,
    processMessage,
    notifyBackgroundParent,
    attachmentsSettings,
    executionPort,
  } = input;
  // Порты хранения (ADR-096) — под прежними именами блока `deps.ts`: перенос
  // дословный, поэтому `eventBindingStore`/`routeRuleStore`/`settingsStore` и
  // остальные читаются как раньше.
  const {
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
    blobs,
    blobRefs,
  } = storage;

  // ADR-089: ядро маршрутизации внешних событий и единый funnel создания сессий.
  // Funnel подключён к `POST /sessions` и тулу `task` (Этап 5); приём внешних
  // событий — на следующих этапах. Сторы bindings/ключей/журнала/правил/claim,
  // дедуп и расписания/jobs — из единого контекста хранения (собраны выше).
  // ADR-089 (Блок 3): runtime-настройки «События» (админка) поверх config.yaml.
  const runtimeEvents = await settingsStore.getEvents();
  const effectiveEvents = mergeEventsConfig(config.synth.events, runtimeEvents);
  let effectiveEventsSettings = effectiveEvents;
  const eventRouter = new EventRouter({
    bindingStore: eventBindingStore,
    journal: eventJournal,
    hooks,
    dedupStore,
    // ADR-094: решения Router (kind; `bind` → `bound`).
    metrics: eventMetrics,
    config: {
      allowedSources: effectiveEvents.allowedSources,
      defaultMode: effectiveEvents.defaultMode,
      defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
      autoBind: effectiveEvents.autoBind,
      autoBindAgentTemplate: effectiveEvents.autoBindAgentTemplate,
    },
  });
  // ADR-089 (Блок 2): retention-очистка журнала событий (сразу + каждые 6 ч).
  const stopEventJournalPruner = storageDegraded
    ? () => {}
    : startEventJournalPruner(eventJournal, {
        getRetentionDays: () => effectiveEventsSettings.journalRetentionDays,
      });
  // ADR-051 (срез) / ADR-089: правило маршрутизации cron-событий по расписанию
  // (паритет с core `server/app.ts`; store без дублей).
  eventRouter.registerRuleProvider(
    new SchedulerRuleProvider(scheduleStore, effectiveEvents.ephemeralTtl),
  );
  // PROP-141 (Часть B): правило маршрутизации срабатываний таймеров/будильников.
  // Источник свой (`timer`), тип свой (`timer_fired`) — правила cron и внешних
  // событий не затрагиваются.
  eventRouter.registerRuleProvider(new TimerRuleProvider());
  // ADR-089: правила маршрутизации по матчу события (после scheduler).
  eventRouter.registerRuleProvider(
    new ProjectRuleProvider(routeRuleStore, effectiveEvents.ephemeralTtl),
  );
  // ADR-084 × ADR-089: decision-маршрутизация при промахе декларативных правил
  // (opt-in `events.decisionRouting`). Паритет с core `server/app.ts`.
  eventRouter.registerRuleProvider(
    new DecisionRuleProvider({
      resolver: {
        getDecisionProvider: (name, model) => orchestrator.getDecisionProvider(name, model),
      },
      getEventsConfig: () => ({
        decisionRouting: effectiveEventsSettings.decisionRouting,
        defaultEphemeralTtl: effectiveEventsSettings.ephemeralTtl,
      }),
      getDecisionConfig: () => getDecisionSettings(),
      getAgentCandidates: (): DecisionAgentCandidate[] =>
        agentRegistry.list().map((agent) => ({
          id: agent.id,
          displayName: agent.displayName,
          description: agent.description,
        })),
      // ADR-102: персистентные decision-метрики (ось provider/model).
      analytics,
    }),
  );
  // ADR-089: резолвинг `agentTemplate` (события/правила) через `AgentRegistry`:
  // неизвестный или отключённый агент → `null`.
  const resolveAgentTemplate = (template: string): string | null => {
    const agent = agentRegistry.get(template);
    return agent && agent.enabled ? agent.id : null;
  };
  // EventHub — центральный диспетчер подписок. Создаётся до funnel: колбэк
  // `onSessionMaterialized` подписывает клиентов владельца на сессии,
  // созданные после их подключения (`subscribeToSession`, ADR-089).
  // PROP-133 §6: проекты — чтобы подписка покрывала сессии всех видимых
  // проектов (не только свои).
  const eventHub = new EventHub(eventBus, sessionManager, projectStore);
  // ADR-089: резолвер внешнего отправителя (профиль `identities`, principalId) в
  // пользователя инстанса; override `identityMap` — приоритетнее профиля.
  // `getIdentityMap` читает актуальное значение — `onEventsChange` обновляет
  // runtime-настройку live. Вынесен в локальную константу: переиспользуется
  // в `deps` и в `deliver` (attribution: `displayName` приоритетнее `payload.from`).
  const resolveExternalIdentity = createExternalIdentityResolver({
    profiles: profilesStore,
    getIdentityMap: () => effectiveEventsSettings.identityMap,
  });
  // ADR-089/ADR-051: учёт экземпляров пайплайна (ADR-100) — состояние
  // автомата публикации живёт в ядре (решение владельца), add-on отдаёт
  // артефакт по id. Трекер работает через порт `storage.pipelines`.
  const pipelineTracker = new PipelineTracker({ repository: pipelineStore });
  // ADR-089: дефолтные `provider`/`model` инстанса — общий seam для funnel'а
  // сессий и движка пайплайнов (ADR-101): приоритет — runtime-пара «Модели»
  // (provider+model), затем config.yaml (llm.defaultProvider/defaultModel).
  const resolveLlmDefaults = async (): Promise<{ provider?: string; model?: string }> => {
    const pair = await settingsStore.getDefaultModel();
    if (pair) return { provider: pair.provider, model: pair.model };
    return {
      provider: config.synth.llm.defaultProvider,
      model: config.synth.llm.defaultModel,
    };
  };
  const requestSessionService = new RequestSessionService({
    sessionManager,
    eventRouter,
    bindingStore: eventBindingStore,
    hooks,
    config: {
      defaultEphemeralTtl: effectiveEvents.ephemeralTtl,
      unknownAgentTemplate: effectiveEvents.unknownAgentTemplate,
    },
    resolveAgentTemplate,
    // ADR-089: маппинг идентичности внешнего отправителя на владельца сессии
    // (`events.identityMap`) — напр. Telegram-чат → человек.
    identityMap: effectiveEvents.identityMap,
    // ADR-089: резолвинг внешнего отправителя → владелец сессии.
    resolveExternalIdentity,
    // ADR-089 (claim-flow): неизвестному отправителю выдаём одноразовый код
    // подтверждения владения идентичностью (`provider`/`externalId` — из
    // серверного разбора `identity.principalId`).
    issueIdentityClaim: async (event) => {
      const principalId = event.identity?.principalId;
      if (!principalId) return null;
      const parsed = parsePrincipalId(principalId);
      if (!parsed) return null;
      const claim = await identityClaimStore.create({
        provider: parsed.provider,
        externalId: parsed.externalId,
        ...(event.identity?.chatKey ? { chatKey: event.identity.chatKey } : {}),
        principalId,
      });
      return { code: claim.code, expiresAt: claim.expiresAt };
    },
    // ADR-089: подписка хаба на сессию владельца сразу после материализации —
    // чтобы клиент, подключённый до создания сессии (events-funnel), получал
    // её события. `subscribeToSession` синхронно ставит подписки, поэтому
    // последующая доставка события не теряется.
    onSessionMaterialized: (session) => {
      const owner = session.ownerId || session.userId;
      if (!owner) return;
      void eventHub.subscribeToSession(owner, session.id).catch((e: unknown) =>
        console.warn('subscribeToSession failed:', e),
      );
    },
    // ADR-089: дефолтные provider/model инстанса (llm.defaultProvider/defaultModel)
    // — для сессий из внешних событий (materialize ephemeral/bind), чтобы агент
    // мог ответить без ручной простановки модели. Приоритет: runtime-пара
    // «Модели» (provider+model), затем config.
    resolveLlmDefaults,
    // ADR-089: агент по умолчанию инстанса — чтобы сессия из внешнего события
    // (auto-bind/bind/ephemeral) фиксировала `settings.agentRole` и UI рисовал
    // бейдж агента (паритет с `POST /api/v2/sessions`). Источник — админка
    // «Агенты» (`getDefaultAgentId`) поверх `DEFAULT_AGENT_ID`.
    resolveDefaultAgent: getDefaultAgentId,
    // п.13: дефолтный агент/модель проекта (`project.llm`) — приоритет выше
    // инстансных дефолтов и ниже явного запроса. Читается best-effort (проекта
    // нет/секции нет — инстансный дефолт).
    resolveProjectLlm: async (projectId: string) =>
      (await projectStore.load(projectId).catch(() => null))?.llm,
    // ADR-089/ADR-051: учёт экземпляров пайплайна (ADR-100) — решение с
    // `pipeline: {id, step}` продвигает автомат пайплайна; учёт best-effort.
    pipelineTracker,
    // ADR-089: UI-событие после материализации внешнего события.
    publish: (type, sessionId, data) => eventBus.publish(sessionId, type, data),
    deliver: async (sessionId, event, mode, context) => {
      // ADR-051: cron-сообщение — от системного пользователя `Scheduler`, текст
      // задания — чистый контент сообщения (описание Scheduler — в system-блоке).
      let message = eventToMessage(event);
      // ADR-089: для слинкованного человека `displayName` из резолвера приоритетнее
      // имени из `payload.from` (tg-имя). Cron (`Scheduler`) не переопределяем.
      // PROP-141: таймер — системный автор `Timer`, его не переопределяем.
      if (
        event.source !== 'cron'
        && event.source !== TIMER_EVENT_SOURCE
        && event.identity?.principalId
      ) {
        try {
          const linked = await resolveExternalIdentity(event.identity);
          if (linked?.displayName) message.author = linked.displayName;
        } catch {
          // attribution не критична — оставляем автора из `eventToMessage`
        }
      }
      // ADR-089 (этап 5): эффективные роли отправителя — в metadata хода.
      if (context) {
        message.metadata = {
          ...(message.metadata ?? {}),
          effective_roles: context.roles,
          identity_linked: context.linked,
        };
      }
      if (mode === 'run') {
        // ADR-036: обфускация user-сообщения ДО сохранения в историю (паритет с
        // prompt-путём — core routes/sessions.ts).
        const queued = await enqueueUserMessage(
          sessionManager, eventBus, sessionId, message, queueManager, processMessage,
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
        );
        // ADR-115 × ADR-089: ссылки на вложения события — только после успешной
        // постановки (иначе GC удалит объект, на который сообщение не ссылается).
        if (queued) {
          await addEventAttachmentRefs(blobRefs, event, message.id);
        }
      } else if (mode === 'steer') {
        // PROP-141 (Часть B, «Доставка»): доставка срабатывания таймера —
        // **как завершение фонового процесса** (ADR-113/ADR-104): ход идёт —
        // вклинивание в него на границе шага, хода нет — обычная очередь с
        // автоходом, фоллбек — запись в историю. Ровно одна копия в истории
        // гарантирует сам нотификатор (`createBackgroundParentNotifier`).
        //
        // Ошибка доставки **пробрасывается наружу**: движок таймеров по ней
        // ставит `outcome:'error'` (и `lastError` у записи).
        await notifyBackgroundParent(sessionId, message);
      } else {
        // ADR-036: `defer` тоже кладёт сообщение в историю — обфусцируем до
        // постановки. Старт процессора не выполняем (только очередь владельца).
        message = await orchestrator.obfuscateUserMessageForHistory(sessionId, message);
        const queued = await sessionManager.addPendingMessage(sessionId, message);
        if (queued) {
          await addEventAttachmentRefs(blobRefs, event, message.id);
        }
      }
    },
  });

  // ADR-089: ingress-точка приёма внешних событий (Этап 6).
  // ADR-115 × ADR-089: сервис вложений проверяет ссылки `attachments[]` события
  // (объект есть, метаданные совпадают со sidecar) и даёт лимиты
  // `attachments.maxFilesPerMessage`/`maxBytesPerFile` (runtime-настройки — живые).
  // ADR-115 × ADR-077: медиа-раннер — единая точка запуска ffmpeg. Inline —
  // локально, remote — на исполнителе в общем workspace (`requires: ['ffmpeg']`).
  const mediaRunner = createMediaRunner({
    blobs,
    executionPort,
    workspacesRoot: config.workspacesRoot,
    log: (message) => console.warn(message),
  });
  // ADR-115: серверные миниатюры вложений (content-addressed `.thumbs`).
  // Настройки (`attachments.thumbnail`: enabled/maxWidthPx) — тот же live-резолвер,
  // что у `AttachmentService` (runtime-патч применяется без рестарта).
  const attachmentThumbnails = new ThumbnailService({
    blobs,
    runner: mediaRunner,
    config: () => attachmentsSettings.getConfig().thumbnail,
    log: (message) => console.warn(message),
  });
  const eventAttachmentService = new AttachmentService({
    blobs,
    config: () => attachmentsSettings.getConfig(),
    thumbnails: attachmentThumbnails,
  });
  const eventIngress = new EventIngress({
    requestSessionService,
    metrics: eventMetrics,
    attachments: eventAttachmentService,
  });

  return {
    // ADR-089 (Блок 3): эффективные настройки раздела «События» — тот же снимок,
    // что читают Router/funnel/pruner, отдаётся шедулеру (TTL ephemeral).
    effectiveEvents,
    // ADR-089: live-настройки «События» читают роуты, пишет `onEventsChange`
    // (правка из админки применяется без рестарта).
    getEventsSettings: () => effectiveEventsSettings,
    setEventsSettings: (value: typeof effectiveEventsSettings) => { effectiveEventsSettings = value; },
    // ADR-089: ядро маршрутизации внешних событий и его retention-остановка.
    eventRouter,
    stopEventJournalPruner,
    // ADR-089: резолвинг `agentTemplate` (роуты/объект зависимостей).
    resolveAgentTemplate,
    // ADR-089: единый funnel создания сессии (роуты, тул `task`, ingress).
    requestSessionService,
    // ADR-089 (Этап 6): точка приёма внешних событий (шедулер, таймеры, роуты).
    eventIngress,
    // ADR-115 × ADR-089/ADR-101: тот же сервис вложений — проверка `attachments[]`
    // запуска прогона пайплайна.
    eventAttachmentService,
    // ADR-115: провайдер серверных миниатюр (`?variant=thumb` в роутах вложений).
    attachmentThumbnails,
    // ADR-089/ADR-101: дефолты LLM инстанса — фоллбек движка пайплайнов.
    resolveLlmDefaults,
    // ADR-089/инвариант 18: управляющий хаб managed-контура (WS/SSE) — его же
    // получают движок пайплайнов (подписка владельца сессии проекта) и `deps.ts`.
    eventHub,
  };
}
