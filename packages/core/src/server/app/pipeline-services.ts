/**
 * Движок пайплайнов и его зависимости — доменный сборщик девятого шага
 * декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После восьмого шага (`app/queue-services.ts`) контейнер зависимостей остался
 * god-объектом: `createStandaloneDeps` — 2 796 строк. Девятый шаг собирает в
 * отдельный модуль **второй движок** инстанса (ADR-101 §1) вместе с его
 * зависимостями. Правило у этих сущностей общее: шаг пайплайна — не сессия, но
 * окружение у него **то же** (порты хранилища ADR-096, permission-слой ADR-029,
 * промпт ADR-070, Gateway ADR-036, контур исполнения ADR-077), поэтому они
 * собираются вместе и в одном порядке: права шага → провайдер шага → корень
 * каталогов → артефакты → движок → сид встроенных шаблонов.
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
 * - `pipelineWorkspacesRoot` — корень рабочих каталогов шага
 *   (`config.workspacesRoot` → `{dataDir}/workspaces`);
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
 * портов (ADR-096): каталог данных, порты спецификаций/прогонов/блобов и
 * собранные выше сервисы приходят снаружи — `deps.ts` остаётся композиционным
 * корнем.
 *
 * ## Late-bound
 *
 * Нет: всё, что читает блок, собрано **выше** по `deps.ts` — оркестратор (обёртка
 * Gateway, композер, IPI, вид окружения, резолвер инструкций), каталог
 * провайдеров/моделей, реестры тулов и агентов, сервис скиллов, MCP-менеджер,
 * менеджер сессий, шина событий, ingress, нотификатор фоновых прогонов, порт и
 * роутер исполнения. Динамика сохранена прежними замыканиями:
 * `config.workspacesRoot` и дефолты LLM (`resolveLlmDefaults`) читаются в момент
 * вызова, а геттеры оркестратора (`getComposer`/`getSecurityConfig`/
 * `getEnvironmentKind`/`getInstructionsResolver`) — живые настройки безопасности
 * без рестарта.
 *
 * Порядок инициализации, дефолты (`?? join(dataDir, 'workspaces')`), проверки
 * (`!storageDegraded`) и комментарии — прежние: поведение не меняется (ADR-095).
 */
import { join } from 'node:path';
import type { Message, ModelCompatibility, ModelConfig, ProviderConfig } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type {
  LiveAttachmentsSettings,
  LivePermissionSettings,
} from '../../storage/runtime-settings.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { PermissionAuditSink } from '../../engine/permission/permission-audit.js';
import type { RuntimeDeps } from '../../engine/tools/runtime-deps.js';
import type { ToolRegistry } from '../../engine/tools/registry.js';
import type { ModelAccessGate } from '../../models/model-access.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { EventIngress } from '../../engine/events/ingest.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import type { AgentRegistry } from '../../engine/agents/index.js';
import type { SkillService } from '../../engine/skills/service.js';
import type { McpManager } from '../../engine/mcp/manager.js';
import type { AttachmentService } from '../../engine/attachments/service.js';
import type { ExecutionPort } from '../../execution/ports/execution-port.js';
import type { ExecutionRouter } from '../../execution/router.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { StandaloneConfig } from '../app.js';
import {
  PipelineEngine,
  PipelineArtifactStore,
  createAgentStepExecutor,
  createHumanStepExecutor,
  createPipelineAttachmentDerive,
  createPipelineExitHandler,
  createScriptStepExecutor,
  createToolStepExecutor,
  resolvePipelineStepProvider,
} from '../../engine/pipelines/index.js';
import type { PipelinePermissionDeps } from '../../engine/pipelines/permissions.js';
import type { StepExecutionContext } from '../../engine/pipelines/types.js';
import { syncPluginPipelines } from '../../engine/pipelines/plugin-pipelines.js';
import type { SyncPluginPipelinesResult } from '../../engine/pipelines/plugin-pipelines.js';
import type { PluginActivationHandle } from '../../engine/plugins/activation.js';
import { modelProvidersOf, toCoreProviderConfig } from '../../engine/router/index.js';
import type { BaseProvider } from '../../providers/index.js';
import { ProviderFactory } from '../../providers/index.js';
import { isFfmpegAvailable } from '../../engine/tools/runtime-deps.js';
import { createPipelineMetrics } from '../../metrics/collectors/pipelines.js';

/**
 * Порты хранения, нужные движку пайплайнов (остальные не трогаем):
 * спецификации пайплайнов проекта, прогоны и blob-порт артефактов с их ссылками.
 */
type PipelinePorts = Pick<StorageContext, 'projectPipelines' | 'pipelineRuns' | 'blobs' | 'blobRefs'>;

/** Зависимости сборки движка пайплайнов (`deps.ts` — композиционный корень). */
export interface CreatePipelineServicesInput {
  /** Разрешённый конфиг standalone-инстанса (корень рабочих каталогов шага). */
  config: StandaloneConfig;
  /** Каталог данных инстанса (`{dataDir}/workspaces` по умолчанию). */
  dataDir: string;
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
  /** Резолвер владельца: владелец сессии выхода — человек инстанса (ADR-089). */
  localOwnerResolver: LocalOwnerResolver;
  /** Порт исполнения: вложения шага, `ffmpeg` и рабочий каталог (ADR-077). */
  executionPort: ExecutionPort;
  /** Роутер портов по профилям/пулам: `ctx.runtime` шага (PROP-138). */
  executionRouter: ExecutionRouter;
  /** ADR-089/инвариант 18: хаб standalone подписывает владельца материализованной сессии. */
  onSessionMaterialized?: (owner: string, sessionId: string) => void | Promise<void>;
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
    config,
    dataDir,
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
    localOwnerResolver,
    executionPort,
    executionRouter,
    onSessionMaterialized,
  } = input;
  const { projectPipelines, pipelineRuns, blobs, blobRefs } = storage;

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
  // общий с managed-точкой сборки (`resolvePipelineStepProvider`).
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
  const pipelineWorkspacesRoot = config.workspacesRoot ?? join(dataDir, 'workspaces');
  // ADR-101 §9 / ADR-116: артефакты прогонов — байты в общем blob-порте,
  // отдельного хранилища артефактов нет (решение 2026-10-27). Тот же инстанс
  // получают выход `file` (запись) и HTTP-раздача артефактов (`GET
  // /pipeline-runs/:runId/artifacts/:name`).
  const pipelineArtifacts = new PipelineArtifactStore({
    blobs,
    blobRefs,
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
        // ADR-116: выход `file` дополнительно кладёт байты в blob-порт.
        artifacts: pipelineArtifacts,
        workspacesRoot: pipelineWorkspacesRoot,
        resolveLlmDefaults,
        // ADR-089: владелец сессии, созданной выходом, — человек-владелец
        // инстанса (standalone — `local`); у проекта — владелец проекта.
        resolveOwnerId: () => 'local',
        // ADR-089/инвариант 18: хабы подписывают владельца сами — уведомляем
        // WS-хаб standalone о материализованной сессии.
        onSessionMaterialized: async (session) => {
          const owner = await localOwnerResolver.normalizeOwner(
            session.ownerId ?? session.userId,
          );
          if (owner) await onSessionMaterialized?.(owner, session.id);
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
      blobs,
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
      workspacesRoot: pipelineWorkspacesRoot,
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
    workspacesRoot: pipelineWorkspacesRoot,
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
    // Корень рабочих каталогов шага.
    pipelineWorkspacesRoot,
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
