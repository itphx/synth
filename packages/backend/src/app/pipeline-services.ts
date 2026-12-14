/**
 * Движок пайплайнов и его зависимости — доменный сборщик восьмого шага
 * декомпозиции `app/deps.ts` (ADR-095, шаг B8).
 *
 * ## Зачем вынесено
 *
 * После шага B7 (`app/queue-services.ts`) managed-контейнер зависимостей остался
 * god-объектом: `createBackendDeps` — 2 828 строк. Восьмой шаг собирает в
 * отдельный модуль **второй движок** инстанса (ADR-101 §1) вместе с его
 * зависимостями. Правило у этих сущностей общее: шаг пайплайна — не сессия, но
 * окружение у него **то же** (порты хранилища ADR-096, permission-слой ADR-029,
 * промпт ADR-070, Gateway ADR-036, контур исполнения ADR-077), поэтому они
 * собираются вместе и в одном порядке: права шага → провайдер шага → корень
 * каталогов → артефакты → движок → сид встроенных шаблонов. Образец — одноимённый
 * модуль core (`core/src/server/app/pipeline-services.ts`): тот же домен и та же
 * последовательность; отличаются входы (секции `config.synth.*`, подписка хаба
 * managed-контура вместо `localOwnerResolver`) и корень рабочих каталогов — в
 * managed-профиле корень рабочих каталогов (`backend.workspacesRoot`) обязателен,
 * поэтому join-фоллбека `{dataDir}/workspaces` нет (значение то же, что читал
 * прежний блок).
 *
 * ## Что здесь
 *
 * - `pipelinePermissions` (`PipelinePermissionDeps`) — правила прав шага: конфиг
 *   инстанса (ADR-029), зависимости окружения (`runtimeDeps`, ADR-078) и журнал
 *   решений (`scope:'permission'`) — тот же шов, что у оркестратора (решения по
 *   правилам шага видны в общем журнале инстанса);
 * - `resolvePipelineProvider` — провайдер шага **всегда** через `GatewayProvider`
 *   (ADR-036: та же точка, что у пула провайдеров; провайдер не кэшируется —
 *   обёртка подхватывает live-конфиг LLM Gateway) общим резолвером точек сборки
 *   (`resolvePipelineStepProvider`): пара агента шага `ctx.step.agent`
 *   приоритетнее дефолтов инстанса (ADR-101 §4), «модель без провайдера»
 *   резолвится по каталогу моделей, а ACL/allowlist/`MODEL_DISABLED`
 *   проверяются **до** создания провайдера;
 * - `workspacesRoot` (отдаётся наружу как `pipelineWorkspacesRoot`) — корень
 *   рабочих каталогов шага: в managed-контуре это обязательное поле конфига
 *   инстанса, поэтому join-фоллбек core (`{dataDir}/workspaces`) здесь не нужен
 *   и не вводится;
 * - `pipelineArtifacts` (`PipelineArtifactStore`) — артефакты прогонов: байты в
 *   общем blob-порте + `blob_refs`, отдельного хранилища артефактов нет
 *   (ADR-101 §9/ADR-116); тот же инстанс получают выход `file` и HTTP-раздача
 *   артефактов;
 * - `pipelineEngine` (`PipelineEngine`) — исполнители шагов tool/script/human/
 *   agent, обработчик выходов (сессия/файл/шлюз/none) с доставкой результата
 *   **только** каналом доставки (ADR-155 п. 2), шина событий прогона (ADR-101
 *   §2.12), метрики `synth_pipeline_*` (ADR-094), композер промпта и IPI шага
 *   (ADR-070/ADR-146), вложения прогона (ADR-115) и контур исполнения (ADR-077);
 * - сид шаблонов плайплайнов плагинов (`syncPluginPipelines`, ADR-160 Ф10) —
 *   из активных плагинов (`provides.pipelines[].definition`), идемпотентно
 *   (существующий шаблон не перезаписывается), ошибка синхронизации не
 *   роняет старт, в деградированном хранилище (ADR-098) запись не выполняется.
 *
 * ## Чего здесь нет
 *
 * Заполнения late-bound ссылки рантайма автоматизации
 * (`automationRuntime.engine = pipelineEngine`): это шов **между** доменами —
 * объект живёт в `deps.ts` и заполняется по мере сборки, поэтому присваивание
 * остаётся в `deps.ts` сразу после вызова сборщика. Нет HTTP-роутов движка (у
 * него их нет, Э6), запуска прогонов планировщиком (`mode:'pipeline'` — шедулер
 * собирается ниже) и прогонов таймеров. Нет обращений к `$SYNTH_DATA_DIR` в обход
 * портов (ADR-096): порты спецификаций/прогонов/блобов и собранные выше сервисы
 * приходят снаружи — `deps.ts` остаётся композиционным корнем.
 *
 * ## Late-bound
 *
 * Нет: всё, что читает блок, собрано **выше** по `deps.ts` — оркестратор (обёртка
 * Gateway, композер, IPI, вид окружения, резолвер инструкций), каталог
 * провайдеров/моделей, реестры тулов и агентов, сервис скиллов, MCP-менеджер,
 * менеджер сессий, шина событий, ingress, нотификатор фоновых прогонов, порт и
 * роутер исполнения, хаб событий managed-контура. `workspacesRoot` приходит
 * значением (снимок конфига — как прежде), а геттеры оркестратора
 * (`getComposer`/`getSecurityConfig`/`getEnvironmentKind`/
 * `getInstructionsResolver`) — живые настройки безопасности без рестарта.
 *
 * Порядок инициализации, проверки (`!storageDegraded`, `metrics ? … : undefined`)
 * и комментарии — прежние: поведение не меняется (ADR-095).
 */
import type {
  Message,
  ModelCompatibility,
  ModelConfig,
  ProviderConfig,
} from '@itphx/synth-shared';
import type {
  AgentRegistry,
  BaseProvider,
  AttachmentService,
  ChatOrchestrator,
  EventBus,
  EventIngress,
  ExecutionPort,
  ExecutionRouter,
  LiveAttachmentsSettings,
  LivePermissionSettings,
  McpManager,
  MetricsRegistry,
  ModelAccessGate,
  PermissionAuditSink,
  PipelinePermissionDeps,
  PluginActivationHandle,
  RuntimeDeps,
  SessionManager,
  SkillService,
  StepExecutionContext,
  StorageContext,
  SyncPluginPipelinesResult,
  ToolRegistry,
} from '@itphx/synth-core';
import {
  PipelineArtifactStore,
  PipelineEngine,
  ProviderFactory,
  createAgentStepExecutor,
  createHumanStepExecutor,
  createPipelineAttachmentDerive,
  createPipelineExitHandler,
  createPipelineMetrics,
  createScriptStepExecutor,
  createToolStepExecutor,
  isFfmpegAvailable,
  modelProvidersOf,
  resolvePipelineStepProvider,
  syncPluginPipelines,
  toCoreProviderConfig,
} from '@itphx/synth-core';
import type { EventHub } from '../events/hub.js';

/**
 * Порты хранения, нужные движку пайплайнов (остальные не трогаем):
 * спецификации пайплайнов проекта, прогоны и blob-порт артефактов с их ссылками.
 */
type PipelinePorts = Pick<StorageContext, 'projectPipelines' | 'pipelineRuns' | 'blobs' | 'blobRefs'>;

/** Зависимости сборки движка пайплайнов (`deps.ts` — композиционный корень). */
export interface CreatePipelineServicesInput {
  /** Корень рабочих каталогов шага (`workspacesRoot` конфига инстанса). */
  workspacesRoot: string;
  /** Порты слоя хранения (ADR-096): пайплайны, прогоны, блобы и их ссылки. */
  storage: PipelinePorts;
  /** ADR-098: хранилище деградировано — сид шаблонов не выполняется. */
  storageDegraded: boolean;
  /**
   * ADR-160 (Ф10): снимок активных плагинов (`PluginHost.listActivations()`) —
   * источник шаблонов пайплайнов инстанса (`provides.pipelines[].definition`).
   * Геттер: активации читаются в момент вызова (поздняя привязка к хосту).
   */
  pluginActivations?: () => readonly PluginActivationHandle[];
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /** Зависимости окружения шага (git/rg/sh, ADR-078) — правила прав шага. */
  runtimeDeps: RuntimeDeps;
  /** Живые правила прав инстанса (ADR-029): шаг подчиняется им же, что ход. */
  permissionSettings: LivePermissionSettings;
  /** Журнал решений по правам (`scope:'permission'`) — общий шов инстанса. */
  permissionAuditSink: PermissionAuditSink;
  /** Дефолты LLM инстанса (пара провайдер/модель) — фоллбек шага (ADR-034). */
  resolveLlmDefaults: () => Promise<{ provider?: string; model?: string }>;
  /** Загрузчик записи провайдера (fail-closed: отключённый админом — `null`). */
  providerLoader: (name: string) => ProviderConfig | null;
  /** Снимок каталога моделей инстанса (резолв «модель без провайдера»). */
  modelCache: Map<string, ModelConfig>;
  /** Совместимость пары провайдер/модель (ADR-117) — та же, что у хода. */
  resolveModelCompatibility: (providerName: string, modelId: string) => ModelCompatibility | undefined;
  /** Включённость модели (`MODEL_DISABLED`, ADR-084) — проверка до провайдера. */
  resolveModelEnabled: (providerName: string, modelId: string) => boolean | undefined;
  /** ACL моделей и роли владельца (ADR-025) — гейт доступа шага к LLM. */
  modelAccessGate: ModelAccessGate;
  /** ADR-115: модальности модели шага — общий резолвер инстанса. */
  resolveModelModalities: (providerName: string, modelId: string) => ModelConfig['modalities'];
  /** Живые настройки вложений: лимиты и `thumbnail` (ADR-115). */
  attachmentsSettings: LiveAttachmentsSettings;
  /** Порт контекстных файлов: шаблоны derive вложений и их недоставки. */
  contextConfig: StorageContext['contextFiles'];
  /** Порт словарей (детекция injection в контенте тулов, ADR-146). */
  dictionaryStore: StorageContext['dictionaries'];
  /**
   * Оркестратор — единственный держатель Gateway-обёртки, композера промпта, IPI,
   * вида окружения и резолвера инструкций: движок шага берёт их **у него**, чтобы
   * шаг и ход не разошлись по политике (ADR-036/ADR-070/ADR-146).
   */
  orchestrator: ChatOrchestrator;
  /** Реестр тулов инстанса — исполнители шагов tool/script/agent. */
  toolRegistry: ToolRegistry;
  /** Реестр агентов: пара провайдер/модель агентского шага (ADR-101 §4). */
  agentRegistry: AgentRegistry;
  /** Каталог скиллов: шаг видит те же скиллы, что сессия (ADR-126). */
  skillService: SkillService;
  /** Менеджер MCP-соединений: MCP-тулы доступны шагу (ADR-071). */
  mcpManager: McpManager;
  /** Менеджер сессий: выход `session` создаёт дочернюю сессию (ADR-089). */
  sessionManager: SessionManager;
  /** Порт проектов: выход `session` кладёт сессию в проект прогона. */
  projectStore: StorageContext['projects'];
  /** Шина событий инстанса: инстансные события прогона (ADR-024/ADR-101 §2.12). */
  eventBus: EventBus;
  /** Ingress внешних событий: выход `gateway` публикует событие (ADR-089). */
  eventIngress: EventIngress;
  /** Сервис вложений: чтение `attachments/…`, sidecar-метаданные, лимиты. */
  eventAttachmentService: AttachmentService;
  /** Единый нотификатор: результат шага — только каналом доставки (ADR-155 п. 2). */
  notifyBackgroundParent: (sessionId: string, message: Message) => Promise<void>;
  /** Порт исполнения: вложения шага, `ffmpeg` и рабочий каталог (ADR-077). */
  executionPort: ExecutionPort;
  /** Роутер портов по профилям/пулам: `ctx.runtime` шага (PROP-138). */
  executionRouter: ExecutionRouter;
  /**
   * Хаб событий managed-контура: инвариант 18 — владельца материализованной
   * сессии подписывает он сам (`subscribeToSession`), как прежде.
   */
  eventHub: EventHub;
}

/**
 * Собрать движок пайплайнов: правила шага, провайдер шага, корень каталогов,
 * артефакты, сам движок и сид встроенных шаблонов.
 *
 * Порядок — как в прежнем блоке `deps.ts`: права → провайдер шага → корень
 * каталогов → артефакты → движок → сид шаблонов. `pipelineEngine` возвращается
 * наружу: его получают рантайм автоматизации (`automationRuntime.engine`),
 * шедулер (`mode:'pipeline'`) и HTTP-роут прогонов; `pipelineArtifacts` — HTTP-
 * раздача артефактов.
 */
export async function createPipelineServices(input: CreatePipelineServicesInput) {
  const {
    workspacesRoot,
    storage,
    storageDegraded,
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
    eventHub,
  } = input;
  const { projectPipelines, pipelineRuns, blobs, blobRefs } = storage;

  // ADR-101 (Э5): движок пайплайнов — второй движок рядом с оркестратором
  // (ADR-101 §1). Собирается в точке сборки (никаких глобальных синглтонов):
  // шаг пайплайна не сессия, но окружение то же — порты хранилища (ADR-096),
  // permission-слой (ADR-029), промпт (ADR-070), Gateway (ADR-036).
  //
  // HTTP-роутов у движка нет (Э6): он живёт в `deps` и используется
  // вызывающим кодом (запуск прогона/возобновление — Э6).
  const pipelinePermissions: PipelinePermissionDeps = {
    permissionConfig: permissionSettings.getConfig(),
    runtimeDeps,
    // Журнал решений по правам (`scope:'permission'`) — тот же шов, что у
    // оркестратора: решения по правилам шага видны в общем журнале инстанса.
    audit: permissionAuditSink,
  };
  // ADR-036/ADR-101: провайдер шага — **всегда** через `GatewayProvider`
  // (обёртка оркестратора: та же точка, что у пула провайдеров). Провайдер
  // не кэшируется — обёртка подхватывает live-конфиг LLM Gateway.
  // ADR-101 §4 × `AgentDefinition`: провайдер/модель/температура/sampling
  // агента шага (`ctx.step.agent`) приоритетнее дефолтов инстанса — резолвер
  // общий с core-точкой сборки (`resolvePipelineStepProvider`).
  const resolvePipelineProvider = (ctx: StepExecutionContext): Promise<BaseProvider | null> =>
    resolvePipelineStepProvider(ctx, {
      resolveLlmDefaults,
      loadProviderConfig: providerLoader,
      // Пара агента шага авторитетна (тот же шов, что у хода/саб-агента):
      // «модель без провайдера» резолвится по каталогу моделей инстанса.
      resolveModelProviders: (modelName: string) => modelProvidersOf(modelCache.values(), modelName),
      toProviderConfig: (shared, model) =>
        toCoreProviderConfig(shared, model, undefined, resolveModelCompatibility(shared.name, model)),
      createProvider: (name, config, temperature, topP, topK) =>
        ProviderFactory.create(name, config, temperature, topP, topK),
      wrapProvider: (provider) => orchestrator.wrapProviderWithGateway(provider),
      // ADR-101 §4 × (ACL/allowlist/`MODEL_DISABLED`): пара и агент шага
      // проверяются **до** создания провайдера — теми же резолверами, что у хода
      // (принципал — владелец проекта прогона). Иначе шаг ходил бы в LLM мимо
      // запретов, которые ход соблюдает.
      access: {
        resolveModelEnabled,
        modelAccess: modelAccessGate,
      },
    });
  // ADR-101 §9 / ADR-116: артефакты прогонов — байты в общем blob-порте
  // (отдельного хранилища артефактов нет). Тот же инстанс получают выход `file`
  // (запись) и HTTP-раздача артефактов прогона (`GET
  // /pipeline-runs/:runId/artifacts/:name`), иначе route отдавал бы 404.
  const pipelineArtifacts = new PipelineArtifactStore({
    blobs: blobs,
    blobRefs: blobRefs,
  });
  const pipelineEngine = new PipelineEngine({
    // ADR-096: порты спецификаций пайплайнов и прогонов — из контекста хранения.
    pipelines: projectPipelines,
    runs: pipelineRuns,
    // ADR-101 §4: исполнители видов шага (tool/script/human/agent).
    executors: [
      createToolStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
      createScriptStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
      createHumanStepExecutor(),
      createAgentStepExecutor({ toolRegistry, permissions: pipelinePermissions }),
    ],
    // ADR-101 §9: выходы пайплайна — сессия/файл/шлюз/none.
    exits: [
      createPipelineExitHandler({
        sessionManager,
        projectStore,
        eventBus,
        ingress: eventIngress,
        // ADR-155 п. 2: результат шага — только каналом доставки (тот же
        // нотификатор, что у фоновых прогонов): ход идёт — steer, иначе
        // очередь + автоход. Прямой записи в историю нет.
        notify: notifyBackgroundParent,
        // ADR-116: выход `file` дополнительно кладёт байты в blob-порт —
        // артефакт прогона переживает очистку workspace.
        artifacts: pipelineArtifacts,
        workspacesRoot,
        resolveLlmDefaults,
        // ADR-089: владелец сессии, созданной выходом, — владелец проекта
        // прогона (резолвится в обработчике выхода). Без проекта владельца нет:
        // сессия инстансная (видима ADMIN/LEAD) — права уточняются в Э6.
        onSessionMaterialized: (session) => {
          const owner = session.ownerId || session.userId;
          if (!owner) return;
          void eventHub.subscribeToSession(owner, session.id).catch((e: unknown) =>
            console.warn('subscribeToSession failed:', e),
          );
        },
      }),
    ],
    // ADR-101 §2.12: инстансные события прогона (новая шина не заводится).
    eventBus,
    // ADR-094: метрики прогонов (`synth_pipeline_*`).
    metrics: metrics ? createPipelineMetrics(metrics) : undefined,
    // ADR-101 §4/ADR-070: промпт шага — тем же сборщиком, что у сессий.
    composer: orchestrator.getComposer(),
    // IPI шага (ADR-101): тот же фильтр контента тулов, что у хода и
    // саб-агента. Конфиг — **живой** геттер оркестратора (runtime-настройка
    // безопасности применяется без рестарта), словари — порт инстанса.
    securityContentFilter: {
      getConfig: () => orchestrator.getSecurityConfig(),
      dictionaryStore,
    },
    // ADR-135/PROP-135: среда исполнения шага — та же, что у сессий.
    environmentKind: orchestrator.getEnvironmentKind(),
    resolveProvider: resolvePipelineProvider,
    resolveLlmDefaults,
    // ADR-115 × ADR-101: вложения прогона — тот же сервис вложений, что у
    // приёма событий (чтение `attachments/…`, sidecar-метаданные, лимиты) и
    // тот же blob-порт артефактов, что у HTTP-раздачи (`artifacts/…`).
    attachments: eventAttachmentService,
    artifacts: pipelineArtifacts,
    resolveModalities: resolveModelModalities,
    deriveAttachment: createPipelineAttachmentDerive({
      config: () => attachmentsSettings.getConfig(),
      attachments: eventAttachmentService,
      blobs: blobs,
      // Инвариант 3: LLM-вызов только через gateway — провайдер aux-модели
      // обёрнут той же обвязкой, что и провайдер шага.
      resolveProvider: async (provider, model) => {
        try {
          const sharedConfig = providerLoader(provider);
          if (!sharedConfig) return null;
          return orchestrator.wrapProviderWithGateway(
            ProviderFactory.create(
              provider,
              toCoreProviderConfig(sharedConfig, model, undefined, resolveModelCompatibility(provider, model)),
            ),
          );
        } catch {
          return null;
        }
      },
      hasFfmpeg: () => isFfmpegAvailable(executionPort).catch(() => false),
      executionPort,
      workspacesRoot,
      promptTemplate: (language) => contextConfig.getMediaDeriveTemplate(language),
      language: 'ru',
      log: (message) => console.warn(message),
    }),
    attachmentsNoticeTemplate: (language) => contextConfig.getAttachmentsDroppedTemplate(language),
    // ADR-101 §10: контекст шага — те же объекты, что собраны для сессий.
    projectStore,
    toolRegistry,
    mcpManager,
    instructionsResolver: orchestrator.getInstructionsResolver(),
    agentRegistry,
    skillsCatalog: skillService,
    runtimeDeps,
    workspacesRoot,
    // ADR-077/PROP-135: контур исполнения шага — те же порт и роутер, что у
    // сессий: плагинный тул получает `ctx.runtime` (PROP-138), `sandbox_exec`
    // находит пул по классу `sandbox`, а per-project монтирование PVC —
    // `executionWorkspaceSubPath` (движок считает его от `workspacesRoot`).
    executionPort,
    executionRouter,
  });

  // ADR-160 (Ф10): шаблоны пайплайнов плагинов (сид при старте).
  // Идемпотентно: существующий шаблон не перезаписывается. Ошибка синхронизации
  // **не** роняет старт — только предупреждение в лог. В деградированном
  // режиме (ADR-098) хранилище read-only — запись не выполняется вовсе.
  const syncPipelines = async (): Promise<SyncPluginPipelinesResult> => {
    if (storageDegraded) {
      return { created: [], skipped: [], failed: [], removed: [] };
    }
    return syncPluginPipelines({
      pipelines: projectPipelines,
      activations: input.pluginActivations?.() ?? [],
      logger: {
        info: (message) => console.log(message),
        warn: (message) => console.warn(message),
      },
    });
  };
  if (!storageDegraded) {
    try {
      // `pruneInactive: false`: на этом шаге сборки хост плагинов ещё не
      // выполнил старт-активацию (`main.ts` активирует плагины после сборки
      // приложения) — преждевременная очистка удалила бы живые шаблоны.
      // Фактическую синхронизацию с очисткой выполняет старт-вызов в `main.ts`.
      await syncPluginPipelines({
        pipelines: projectPipelines,
        activations: input.pluginActivations?.() ?? [],
        pruneInactive: false,
        logger: {
          info: (message) => console.log(message),
          warn: (message) => console.warn(message),
        },
      });
    } catch (err) {
      console.warn(
        `[pipelines] не удалось синхронизировать шаблоны плагинов: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return {
    // Правила прав шага (ADR-029/ADR-078) — те же, что у хода.
    pipelinePermissions,
    // Провайдер шага — всегда через `GatewayProvider` (ADR-036).
    resolvePipelineProvider,
    // Корень рабочих каталогов шага — под именем core-сборщика (`deps.ts` его не
    // деструктурирует: движку он уже передан значением на входе).
    pipelineWorkspacesRoot: workspacesRoot,
    // ADR-101 §9/ADR-116: артефакты прогонов — тот же blob-порт (выход файла,
    // HTTP-раздача артефактов).
    pipelineArtifacts,
    // ADR-101 §1: второй движок инстанса (рантайм автоматизации, шедулер, роуты).
    pipelineEngine,
    // ADR-160 (Ф10): синхронизация шаблонов пайплайнов плагинов (старт-вызов в
    // `main.ts` после старт-активации и хуки жизненного цикла плагинов).
    syncPluginPipelines: syncPipelines,
  };
}
