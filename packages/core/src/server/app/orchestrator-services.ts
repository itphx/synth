/**
 * Оркестратор хода — доменный сборщик пятнадцатого (финального) шага
 * декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После четырнадцатого шага (`app/event-ingress.ts`) контейнер зависимостей
 * остался god-объектом, и самый связанный его блок — сборка оркестратора:
 * `ChatOrchestrator` получает здесь разом весь домен (сессии, шина, очередь,
 * инструменты, провайдеры, MCP, терминалы, бюджеты, безопасность), а ниже по
 * файлу оркестратор читают **все** остальные контуры (плагины, события и
 * ingress, движок пайплайнов, шедулер, перенос сессии, HTTP-фасады). Правило,
 * по которому сущности стоят рядом, ровно одно: это **один конструктор и его
 * посадка** — реестр подтверждений (ADR-106 Ф3), снимок метаданных инстанса для
 * `synth_info` (Workstream A1) и boot-восстановление ожиданий подтверждения
 * (ADR-029), которые без конструктора смысла не имеют.
 *
 * ## Что здесь
 *
 * - `approvalRegistry` (`ApprovalRegistry`, ADR-106 Ф3) — реестр подтверждений;
 *   задаётся **только** в enforced-режиме Authority-слоя: ответ на
 *   `permission_reply` принимает лишь носитель покрывающего гранта (в shadow/
 *   выключенном режиме реестра нет — решения не применяются);
 * - `instanceMeta` (`InstanceRuntimeMeta`) — снимок метаданных инстанса для
 *   read-only тула `synth_info` (секретов нет: только флаги наличия ключа и
 *   режима авторизации);
 * - `orchestrator` (`ChatOrchestrator`) со всеми зависимостями и колбэками: шов
 *   Authority (ADR-106 Ф1/Ф2), сужающий гейт `canUseSecret` (PROP-145 фаза 5d),
 *   реестр подтверждений и персистентное хранилище ожиданий (ADR-029/ADR-096),
 *   порт и роутер исполнения (ADR-077/PROP-135), бюджеты границы шага (ADR-157),
 *   журнал решений (`scope:'permission'`), тулы обслуживания инстанса и сессий
 *   (ADR-091/ADR-092), диагностика сессии, каталог моделей/ACL/модель-группы
 *   (ADR-156), секреты vault (PROP-145/ADR-151), бюджеты слоя плагинов
 *   (ADR-090), метрики (ADR-094), калибровка токенов (ADR-071), скиллы/команды
 *   (ADR-126), инструкции проекта (ADR-069), decision-слой (ADR-084) и
 *   late-bound ссылки сборки (ADR-089/ADR-051/PROP-141);
 * - boot-восстановление ожиданий подтверждения после рестарта инстанса
 *   (ADR-029): best-effort — ошибка не роняет старт; в деградированном хранилище
 *   не выполняется (ADR-098), потому что писать в фоллбек нельзя.
 *
 * ## Чего здесь нет
 *
 * `processMessage` (`orchestrator.createProcessMessage()`) остаётся в `deps.ts`:
 * это шов к событиям/ingress и очереди, он собирается **сразу после** сборщика и
 * раздаётся контурам ниже. Нет `resumeAfterQuestion` — шов «ответ на вопрос →
 * продолжение хода» (ADR-155) собирается там же, где `questionService`, и тоже
 * живёт в `deps.ts`. Нет контура плагинов (`app/plugin-services.ts`, шаг 13),
 * событий и ingress (`app/event-ingress.ts`, шаг 14), движка пайплайнов,
 * шедулера, таймеров и переноса сессии (шаги 9/10/12) — все они получают
 * оркестратор **входом**. Нет `StandaloneDepsAccessors` и возвращаемого объекта
 * зависимостей. Нет чтения `$SYNTH_DATA_DIR` в обход портов (ADR-096): сторы и
 * репозитории приходят из контекста хранения, а `dataDir` нужен ровно так, как был
 * нужен оркестратору (тулы обслуживания, рабочие каталоги, ssh-ключи, agents) и
 * снимку инстанса — единственное прямое чтение там прежнее и осознанное: факт
 * наличия файла-материализации ключа (`{dataDir}/secrets/api-key`, корень доверия
 * PROP-145, значение не читается).
 *
 * ## Late-bound
 *
 * Два имени объявлены в `deps.ts` **ниже** сборщика, поэтому приходят геттерами
 * и читаются в момент вызова (снимок дал бы TDZ — ровно как прежние замыкания):
 * `getProcessMessage` — обработчик хода (`orchestrator.createProcessMessage()`
 * собирается сразу после сборщика) для `sessionControl.enqueueContinuation`;
 * `getRequestSessionService` — единый funnel создания сессии (ADR-089) для тула
 * `task`. Ссылки сборки (`moveServiceRef`/`timerServiceRef`) и `automationRuntime`
 * приходят **объектами**: их поля заполняются ниже по файлу, а геттеры
 * (`getMoveService`/`getTimerService`/`getAutomationRuntime`) читают их в момент
 * хода — тем же способом, что и прежде.
 *
 * Порядок (реестр подтверждений → снимок инстанса → конструктор → восстановление
 * ожиданий), дефолты, проверки (`authorityGuard?.enforced`, `storageDegraded`) и
 * комментарии (ADR-036, ADR-106, ADR-127, ADR-029, ADR-104, ADR-155, ADR-148,
 * PROP-145) — прежние: поведение не меняется (ADR-095).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AuthorityPolicy, DecisionConfig, ToolsDisabledConfig, ToolsMode, ToolsPolicy } from '@itphx/synth-shared';
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, DEFAULT_TOOL_OUTPUT_MAX_LINES } from '@itphx/synth-shared/config';
import type { StorageContext } from '../../storage/storage-context.js';
import type { StandaloneConfig } from '../app.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { InstanceRuntimeMeta } from '../../engine/instance/meta.js';
import type { OrchestratorOptions } from '../../engine/orchestrator.js';
import { ChatOrchestrator } from '../../engine/orchestrator.js';
import type { HookBus } from '../../engine/hooks/hook-bus.js';
import type { AgentRegistry } from '../../engine/agents/index.js';
import type { ToolRegistry } from '../../engine/tools/registry.js';
import type { PromptBlockRegistry } from '../../engine/context/prompt-block-registry.js';
import type { MemoryProviderSource } from '../../engine/memory/providers.js';
import type { ContextOptimizer } from '../../engine/context/optimizer.js';
import type { ProviderLoadRegistry } from '../../engine/llm/concurrency.js';
import type { AutomationRuntime } from '../../engine/tools/automation-runtime.js';
import type { SkillService } from '../../engine/skills/service.js';
import type { CommandService } from '../../engine/commands/service.js';
import type { AuthorityGuard } from '../../engine/authority/guard.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import { buildApprovalResponderProfile, createApprovalCoverageResolver } from '../../engine/authority/approval.js';
import { ApprovalRegistry } from '../../engine/permission/approval.js';
import { abortSessionTurn } from '../../sessions/turn-abort.js';
import { enqueueUserMessage } from '../../queue/processor.js';
import { detectRuntimeDeps } from '../../engine/tools/runtime-deps.js';
import { createSessionRepositoryHistorySource } from '../../maintenance/tool-pairs.js';
import type { mergePluginsConfig } from '../../storage/runtime-settings.js';
import type { createSessionLifecycle } from './session-lifecycle.js';
import type { createQueueServices } from './queue-services.js';
import type { createRuntimePolicies } from './runtime-policies.js';
import type { createTelemetry } from './telemetry.js';
import type { createBudgetServices } from './budget-services.js';
import type { createProviderCatalog } from './provider-catalog.js';
import type { createMcpServices } from './mcp-services.js';
import type { createExecutionServices } from './execution-services.js';
import type { createBackgroundRuns } from './background-runs.js';

/**
 * Порты хранения, которые читает сборка оркестратора (остальные не трогаем):
 * настройки и секреты-паттерны (Gateway), проекты/профили/SSH-ключи/словари
 * (тулы и онбординг), файлы контекста (`ContextBuilder`), провайдеры/модели/
 * агенты (тулы и каталог), расписания (активность `Scheduler` в промпте), журнал
 * решений (диагностика), реестр MCP и его секреты (ADR-151), ожидания
 * подтверждений (ADR-029), журнал обслуживания (ADR-092), сессии/агенты/
 * провайдеры для `synth doctor`, health/миграции схемы, blobs и их ссылки
 * (ADR-115/ADR-116), подписки webhooks (обратный индекс секретов) и реестр
 * таймеров (тулы `timer`/`alarm`).
 */
type OrchestratorPorts = Pick<
  StorageContext,
  | 'settings'
  | 'secretPatterns'
  | 'projects'
  | 'profiles'
  | 'sshKeys'
  | 'contextFiles'
  | 'providers'
  | 'models'
  | 'agents'
  | 'dictionaries'
  | 'schedules'
  | 'securityAudit'
  | 'mcpRegistry'
  | 'pendingApprovals'
  | 'maintenanceAudit'
  | 'secrets'
  | 'sessions'
  | 'memoryFacts'
  | 'health'
  | 'schemaMigrations'
  | 'blobs'
  | 'blobRefs'
  | 'webhooks'
  | 'timers'
>;

/** Снимки уже собранных выше доменов — типы берём у самих сборщиков. */
type SessionLifecycleServices = Awaited<ReturnType<typeof createSessionLifecycle>>;
type QueueServices = ReturnType<typeof createQueueServices>;
type RuntimePolicyServices = Awaited<ReturnType<typeof createRuntimePolicies>>;
type TelemetryServices = Awaited<ReturnType<typeof createTelemetry>>;
type BudgetServices = ReturnType<typeof createBudgetServices>;
type ProviderCatalogServices = Awaited<ReturnType<typeof createProviderCatalog>>;
type McpServices = Awaited<ReturnType<typeof createMcpServices>>;
type ExecutionServices = Awaited<ReturnType<typeof createExecutionServices>>;
type BackgroundRuns = Awaited<ReturnType<typeof createBackgroundRuns>>;

/** Зависимости сборки оркестратора (`deps.ts` — композиционный корень). */
export interface CreateOrchestratorInput {
  /** Разрешённый конфиг standalone-инстанса: секции `llm`/`git`/`tools`/`security`… */
  config: StandaloneConfig;
  /** Каталог данных инстанса (maintenance-тулы, рабочие каталоги, `agents`). */
  dataDir: string;
  /** ADR-098: хранилище деградировано — порты ожиданий/аудита не передаются. */
  storageDegraded: boolean;
  /** ADR-094: реестр метрик (`undefined` — метрики выключены). */
  metrics: MetricsRegistry | undefined;
  /** Порты слоя хранения (ADR-096): сторы и репозитории сборки оркестратора. */
  storage: OrchestratorPorts;

  /** ADR-030: ядровая шина хуков жизненного цикла (общая с `SessionManager`). */
  sessionManager: SessionLifecycleServices['sessionManager'];
  /** ADR-030: шина хуков — тот же экземпляр, что у менеджера сессий. */
  hooks: HookBus;
  /** Шина событий инстанса: события хода наружу (ADR-024/ADR-118). */
  eventBus: QueueServices['eventBus'];
  /** Менеджер процессоров очереди: признак идущего хода (ADR-148). */
  queueManager: QueueServices['queueManager'];
  /** Этап 1 roadmap 0.13: сервис «вопрос пользователю» (тул `question`). */
  questionService: QueueServices['questionService'];
  /** ADR-070: сборщик контекста/системного промпта. */
  contextBuilder: BudgetServices['contextBuilder'];
  /** ADR-157: служба бюджета — граница шага и дельта-учёт расхода. */
  budgetService: BudgetServices['budgetService'];
  /** ADR-115: оптимизация контекста (сжатие) — вызывается ходом. */
  contextOptimizer: ContextOptimizer;
  /** PROP-132: сервис интерактивных терминалов (счётчики для снимка сессий). */
  terminalService: ExecutionServices['terminalService'];
  /** PROP-097: сервис фоновых шелл-процессов (тул `execute_shell`, контекст). */
  processService: ExecutionServices['processService'];
  /** ADR-126 §5: реестр скриптов проекта (`script_list`/`script_run`). */
  scriptService: ExecutionServices['scriptService'];
  /** ADR-114: сервис worktree (`git_worktree_*`). */
  worktreeService: ExecutionServices['worktreeService'];
  /** ADR-077: порт исполнения команд (inline — в процессе, remote — исполнитель). */
  executionPort: ExecutionServices['executionPort'];
  /** PROP-135 Ф6a: роутер портов по профилю сессии. */
  executionRouter: ExecutionServices['executionRouter'];
  /** PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула MCP-инструментов. */
  executorMcpResolvePool: ExecutionServices['executorMcpResolvePool'];
  /** ADR-071: менеджер MCP-соединений (инструменты серверов в ходе). */
  mcpManager: McpServices['mcpManager'];
  /** Реестр инструментов — тот же экземпляр, что у плагинов и роутов. */
  toolRegistry: ToolRegistry;
  /** Реестр агентов: роли, шаблоны событий, decision-кандидаты. */
  agentRegistry: AgentRegistry;
  /** ADR-090 (Ф3а): **один** реестр блоков промпта на инстанс. */
  promptBlocks: PromptBlockRegistry;
  /** ADR-126 §5: сервис скиллов (промпт-каталог + тул `skill`). */
  skillService: SkillService;
  /** ADR-126 §1: резолвинг `/`-команд до LLM. */
  commandService: CommandService;
  /** Загрузчик провайдера по имени (каталог + гибридные зеркала). */
  providerLoader: ProviderCatalogServices['providerLoader'];
  /** Окно контекста модели из каталога (fallback `provider.numCtx`). */
  modelWindowLoader: ProviderCatalogServices['modelWindowLoader'];
  /** Цена модели (оценка стоимости хода, ADR-102). */
  modelPriceLoader: ProviderCatalogServices['modelPriceLoader'];
  /** ADR-115: модальности модели из её конфига. */
  resolveModelModalities: ProviderCatalogServices['resolveModelModalities'];
  /** Совместимость протокола пары провайдер/модель (ADR-117). */
  resolveModelCompatibility: ProviderCatalogServices['resolveModelCompatibility'];
  /** Лимит вывода модели из каталога (кап `max_tokens`). */
  resolveModelMaxOutputTokens: ProviderCatalogServices['resolveModelMaxOutputTokens'];
  /** Доступность провайдера по каталогу (`provider_disabled`). */
  providerAvailability: ProviderCatalogServices['providerAvailability'];
  /** Включённость модели (`model_disabled`). */
  resolveModelEnabled: ProviderCatalogServices['resolveModelEnabled'];
  /** ACL модели: запись каталога по паре + принципал владельца. */
  resolveModelAccess: ProviderCatalogServices['resolveModelAccess'];
  /** Принципал владельца сессии для ACL модели. */
  resolveModelAccessPrincipal: ProviderCatalogServices['resolveModelAccessPrincipal'];
  /** ADR-156: резолв варианта модель-группы на границе хода. */
  resolveModelGroupForSession: ProviderCatalogServices['resolveModelGroupForSession'];
  /** ADR-156: реестр опробованных вариантов (повтор шага — failover). */
  modelGroupAttempts: ProviderCatalogServices['modelGroupAttempts'];
  /** ADR-156: здоровье вариантов модель-групп (окно последних исходов). */
  modelGroupHealth: ProviderCatalogServices['modelGroupHealth'];
  /** ADR-107: телеметрия блоков памяти в промпте (`synth_memory_context_*`). */
  memoryTelemetry: TelemetryServices['memoryTelemetry'];
  /** ADR-160: источник активных провайдеров памяти (late-bound `PluginHost`). */
  memoryProviderSource: MemoryProviderSource;
  /** ADR-160: инстансный дефолт провайдера памяти (`plugins.memory.defaultProvider`). */
  memoryDefaultProvider: string;
  /** PROP-136: журнал исполнений команд (тот же экземпляр, что у `/audit`). */
  commandAuditLog: TelemetryServices['commandAuditLog'];
  /** PROP-136b: зеркальный чекер команд (нет — прежнее поведение). */
  commandPolicyProvider: TelemetryServices['commandPolicyProvider'];
  /** Планировщик обращений к провайдерам: единый реестр загрузки (п. 9). */
  providerLoadRegistry: ProviderLoadRegistry;
  /** ADR-101/ADR-051: рантайм автоматизации для тулов `pipeline_*`/`schedule_*`. */
  automationRuntime: AutomationRuntime;
  /** ADR-106 Ф1/Ф2: Authority-слой (`undefined` — слой выключен). */
  authorityGuard: AuthorityGuard | undefined;
  /** ADR-106 Ф0: политика инстанса (`null` — оси нет). */
  authorityPolicy: AuthorityPolicy | null;
  /** PROP-145 (фаза 5d): сужающий гейт `canUseSecret`. */
  secretAuthority: SecretUseAuthorityGate | undefined;
  /** ADR-036: эффективная секция `security` (guard, rate limit Gateway). */
  effectiveSecurityConfig: OrchestratorOptions['securityConfig'];
  /** ADR-036: эффективный конфиг LLM Gateway. */
  gatewayConfig: OrchestratorOptions['gatewayConfig'];
  /** ADR-036: общий `AuditLogger` (`GET /api/v2/audit` — тот же JSONL). */
  gatewayAuditLogger: NonNullable<OrchestratorOptions['gatewayAuditLogger']>;
  /** ADR-036: путь payload-лога Gateway (`GET /api/v2/logs/llm`). */
  gatewayPayloadLogPath: string;
  /** ADR-090: эффективный конфиг слоя плагинов (бюджеты фильтров и блоков). */
  effectivePluginsConfig: ReturnType<typeof mergePluginsConfig>;
  /** Эффективная политика инструментов (`auto`/`ask`/`deny`). */
  effectiveToolsPolicy: ToolsPolicy;
  /** Эффективный режим предъявления инструментов (`tools.mode`). */
  effectiveToolsMode: ToolsMode;
  /** Эффективный порог `auto` (`tools.modeThreshold`). */
  effectiveToolsModeThreshold: number;
  /** Эффективный потолок загруженных через `tool_search` тулов (`tools.maxLoaded`). */
  effectiveToolsMaxLoaded: number;
  /** Эффективная политика MCP-инструментов. */
  effectiveMcpPolicy: ToolsPolicy;
  /** Эффективный конфиг отключённых инструментов. */
  effectiveToolsDisabled: ToolsDisabledConfig;
  /** ADR-126 §11: системный hard-gate скиллов (runtime-настройка). */
  effectiveSkillsDisabled: OrchestratorOptions['skillsDisabled'];
  /** ADR-069 Фаза 2a: project-trust гейт инструкций. */
  effectiveSkillsTrustedProjectDirs: readonly string[];
  /** ADR-084: эффективная конфигурация decision-слоя. */
  effectiveDecisionSettings: DecisionConfig;
  /** ADR-135/PROP-135: эффективная секция `execution` (вид среды в промпте). */
  effectiveExecutionConfig: OrchestratorOptions['executionConfig'];
  /** Рабочий каталог по умолчанию (workspace инстанса). */
  defaultWorkingDir: string;
  /** ADR-149: собранный бюджет автовосстановления (геттер для тула `task`). */
  recoveryBudget: BackgroundRuns['recoveryBudget'];
  /** ADR-104 × ADR-113: возврат steer-очереди в очередь хода. */
  requeueSteerMessages: BackgroundRuns['requeueSteerMessages'];
  /** PROP-096: единый реестр фоновых прогонов (тул `task` с `background`). */
  backgroundService: BackgroundRuns['backgroundService'];
  /** ADR-115: живые настройки вложений (`attachments.workspaceFallback`). */
  attachmentsSettings: RuntimePolicyServices['attachmentsSettings'];
  /** Политика контекстного окна — live-геттер (перед каждым LLM-вызовом). */
  contextWindowSettings: RuntimePolicyServices['contextWindowSettings'];
  /** Бюджет промпта саб-агента — live-геттер (runtime-настройка из UI). */
  subagentMaxInputTokensSettings: RuntimePolicyServices['subagentMaxInputTokensSettings'];
  /** Правила подтверждений по умолчанию (живое состояние секции `permission`). */
  permissionSettings: RuntimePolicyServices['permissionSettings'];
  /** Шов журнала решений (`scope:'permission'`) — тот же, что у роутов. */
  permissionAuditSink: RuntimePolicyServices['permissionAuditSink'];
  /** ADR-102: сборщик `usage`/`decision` роллапов (write-path). */
  analytics: RuntimePolicyServices['analytics'];
  /** ADR-099: egress-резолвер — сетевая политика MCP-инструментов (live). */
  egressResolver: RuntimePolicyServices['egressResolver'];
  /** PROP-124: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер. */
  sshModeSettings: RuntimePolicyServices['sshModeSettings'];
  /** Instance-wide лимиты проектных инструкций (`instructions`) — live-резолвер. */
  instructionsLimitsSettings: RuntimePolicyServices['instructionsLimitsSettings'];
  /** Этап 1 (блок 4): живое состояние секции `background` (тумблер без рестарта). */
  backgroundSettings: RuntimePolicyServices['backgroundSettings'];
  /** PROP-141 (Часть D): ссылка на сервис переноса (заполняется ниже по файлу). */
  moveServiceRef: SessionLifecycleServices['moveServiceRef'];
  /** PROP-141 (этап 6): ссылка на движок таймеров (заполняется ниже по файлу). */
  timerServiceRef: SessionLifecycleServices['timerServiceRef'];
  /** Workstream A1: клиент удалённого backend (гибрид); `null` — не подключён. */
  getRemoteClient: OrchestratorOptions['getRemoteClient'];
  /**
   * ADR-089: late-bound обработчик хода — `orchestrator.createProcessMessage()`
   * собирается **сразу после** сборщика (`deps.ts`) и читается в момент вызова.
   */
  getProcessMessage: () => ReturnType<ChatOrchestrator['createProcessMessage']>;
  /**
   * ADR-089: late-bound funnel создания сессии (тул `task`) — сервис собирается
   * ниже по файлу (`app/event-ingress.ts`), геттер читается в момент вызова.
   */
  getRequestSessionService: NonNullable<OrchestratorOptions['getRequestSessionService']>;
}

/**
 * Собрать оркестратор хода: реестр подтверждений, снимок инстанса, конструктор
 * `ChatOrchestrator` и восстановление ожиданий подтверждения после рестарта.
 *
 * Порядок — как в прежнем блоке `deps.ts`: реестр подтверждений (только в
 * enforced-режиме) → снимок инстанса → конструктор → восстановление ожиданий
 * (best-effort, вне деградации). Наружу отдаётся ровно то, что читают ниже:
 * `orchestrator` (плагины, события/ingress, пайплайны, шедулер, перенос, роуты)
 * и `approvalRegistry` (HTTP-граница подтверждений и возвращаемый объект).
 */
export async function createOrchestratorServices(input: CreateOrchestratorInput) {
  const {
    config,
    dataDir,
    storageDegraded,
    metrics,
    storage,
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
    modelWindowLoader,
    modelPriceLoader,
    resolveModelModalities,
    resolveModelCompatibility,
    resolveModelMaxOutputTokens,
    providerAvailability,
    resolveModelEnabled,
    resolveModelAccess,
    resolveModelAccessPrincipal,
    resolveModelGroupForSession,
    modelGroupAttempts,
    modelGroupHealth,
    memoryTelemetry,
    memoryProviderSource,
    commandAuditLog,
    commandPolicyProvider,
    providerLoadRegistry,
    automationRuntime,
    authorityGuard,
    authorityPolicy,
    secretAuthority,
    effectiveSecurityConfig,
    gatewayConfig,
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    effectivePluginsConfig,
    effectiveToolsPolicy,
    effectiveToolsMode,
    effectiveToolsModeThreshold,
    effectiveToolsMaxLoaded,
    effectiveMcpPolicy,
    effectiveToolsDisabled,
    effectiveSkillsDisabled,
    effectiveSkillsTrustedProjectDirs,
    effectiveDecisionSettings,
    effectiveExecutionConfig,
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
    getRemoteClient,
    getProcessMessage,
    getRequestSessionService,
  } = input;
  // Порты хранения (ADR-096) — под прежними именами блока `deps.ts`: перенос
  // дословный, поэтому `settingsStore`/`projectStore`/… читаются как раньше.
  const {
    settings: settingsStore,
    secretPatterns: patternStore,
    projects: projectStore,
    profiles: profilesStore,
    sshKeys: sshKeyStore,
    contextFiles: contextConfig,
    providers: providerStore,
    models: modelStore,
    agents: agentStore,
    dictionaries: dictionaryStore,
    schedules: scheduleStore,
    securityAudit,
    mcpRegistry: mcpRegistryStore,
  } = storage;
  // Прямые чтения `storageContext.<порт>` (`pendingApprovals`, `health`,
  // `schemaMigrations`, `blobs`, `blobRefs`, `timers`…) остаются дословными:
  // тот же объект контекста, только суженный `Pick`'ом.
  const storageContext = storage;

  // ADR-106 Ф3: реестр подтверждений. Задаётся **только** в enforced-режиме
  // (слой Authority применяет решения): ответ на `permission_reply` принимает
  // лишь носитель покрывающего гранта. В shadow/выключенном режиме реестра
  // нет — поведение прежнее (решения не применяются).
  const approvalRegistry = authorityGuard?.enforced
    ? new ApprovalRegistry({
        coverage: createApprovalCoverageResolver({
          policy: authorityPolicy,
          profile: async (sessionId, principal) => {
            const session = await sessionManager.getSession(sessionId);
            const project = session?.projectId
              ? await projectStore.load(session.projectId)
              : null;
            return buildApprovalResponderProfile({
              principal,
              sources: { session, project },
            });
          },
        }),
      })
    : undefined;

  // Workstream A1: снимок метаданных инстанса для read-only тула `synth_info`.
  // Секретов нет: `localKeyPresent` — только факт существования файла (не
  // читаем), `apiKeyConfigured` — только флаг наличия значения.
  const authDebug = process.env.SYNTH_AUTH_DEBUG === 'true';
  const apiKeyConfigured = Boolean(config.apiKey || process.env.SYNTH_API_KEY);
  const localKeyPresent = existsSync(join(dataDir, 'secrets/api-key'));
  const instanceMeta: InstanceRuntimeMeta = {
    mode: config.hybridEnabled ? 'hybrid' : 'standalone',
    server: { port: config.port },
    auth: {
      mode: authDebug ? 'debug' : apiKeyConfigured ? 'api-key' : localKeyPresent ? 'local-key' : 'unknown',
      localKeyPresent,
      apiKeyConfigured,
      oidcEnabled: false,
      debug: authDebug,
    },
    storage: {
      backend: config.storageBackend ?? 'file',
      degraded: storageDegraded,
    },
    features: {
      mcp: true,
      metrics: Boolean(metrics),
      memory: true,
      restartMode: process.env.SYNTH_RESTART_MODE ?? 'disabled',
    },
  };

  // Явная аннотация: замыкания `sessionControl` ниже читают сам оркестратор
  // (лениво, в момент вызова тула) — без неё вывод типа зацикливается.
  const orchestrator: ChatOrchestrator = new ChatOrchestrator({
    sessionManager,
    eventBus,
    hooks,
    // ADR-106 Ф1/Ф2: шов решения Authority-слоя (считает, журналит и —
    // в enforced-режиме — применяет решение).
    authorityGate: authorityGuard?.gate,
    // PROP-145 (фаза 5d): тот же слой — сужающий гейт для решений
    // `canUseSecret` в тулах и кэше значений обфускации.
    ...(secretAuthority ? { secretAuthority } : {}),
    // ADR-106 Ф3: реестр подтверждений (привязка к ходу + носитель гранта).
    ...(approvalRegistry ? { approvalRegistry } : {}),
    // ADR-029: отдельное хранилище ожиданий подтверждения (ADR-096) —
    // персистентная копия ожидания, переживающая рестарт инстанса. Документ
    // сессии не трогаем: запись в него — полная замена истории, а результаты
    // параллельных тулов пишутся точечно (`appendMessage`, ADR-118 §4).
    ...(storageDegraded ? {} : { pendingApprovalRepository: storageContext.pendingApprovals }),
    // ADR-077: порт исполнения команд (inline — исполнение в процессе;
    // режим — параметр запуска, инвариант 24). Тот же порт получает и
    // детект внешних зависимостей (ниже) — иначе они смотрели бы в разные
    // места окружения.
    executionPort,
    // PROP-135 Ф4a: роутер портов — порт тулов выбирается по профилю
    // сессии (`session.settings.executorProfile`).
    executionRouter,
    // ADR-135/PROP-135: эффективная секция `execution` — из неё выводится вид
    // среды исполнения (блок `[СРЕДА ИСПОЛНЕНИЯ]` в системном промпте).
    ...(effectiveExecutionConfig ? { executionConfig: effectiveExecutionConfig } : {}),
    // PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула для вызовов
    // MCP-инструментов исполнителя (в этом слайсе MCP-источник поднимается
    // выше по `attachExecutorMcpServices`; оркестратор поднимет свой, если
    // источник ещё не подключён).
    ...(executorMcpResolvePool ? { executorMcpResolvePool } : {}),
    // ADR-102: сборщик `usage`/`decision` роллапов (write-path).
    analytics,
    // ADR-157: бюджет — граница шага (уведомление модели) и дельта-учёт шага.
    // Hard-отказ новым запросам живёт на общем шве доставки (не здесь): движок
    // обязан доиграть уже принятый ход, иначе останутся незакрытые вызовы.
    budgets: budgetService,
    // Журнал решений по подтверждениям прав (`scope:'permission'`): цикл хода
    // пишет автоматические решения по правилам (режим `all`), менеджер
    // ожиданий — все исходы подтверждения (`onDecision` внутри оркестратора).
    // Отдельного события `grant` больше нет (см. `permission-audit.ts`).
    permissionAudit: permissionAuditSink,
    contextBuilder,
    contextConfig,
    providerLoader,
    contextOptimizer,
    modelPriceLoader,
    dataDir,
    // Пакет «индивидуальные параметры провайдера»: глобальный дефолт числа
    // попыток хода (`llm.maxRetries`) — реальный дефолт, когда у записи
    // провайдера нет `retry.maxAttempts`.
    ...(config.llmMaxRetries !== undefined ? { llmMaxRetries: config.llmMaxRetries } : {}),
    toolRegistry,
    agentRegistry,
    // Реестр агентов как порт хранения — тулы `synth_agent_*` (тот же store,
    // что у HTTP-роутов `createAgentRoutes`).
    agentStore,
    // ADR-091/ADR-092: тулы обслуживания инстанса (`synth_maintenance_*`,
    // `synth_backup_*`, `synth_restore_*`, `synth_restart_request`) — те же
    // зависимости, что у HTTP-фабрики `createMaintenanceRoutes` (инстанс не
    // создаёт второй контекст хранения: проба БД и план миграций идут через
    // тот же `storageContext`, на котором работает процесс).
    maintenance: {
      dataDir,
      ...(config.secretKey !== undefined ? { secretKey: config.secretKey } : {}),
      env: process.env,
      audit: storageContext.maintenanceAudit,
      storageBackend: config.storageBackend ?? 'file',
      // PROP-145 (фаза 5a): проверки `vault-secrets`/`ssh-keys-vault` в doctor идут
      // через порты хранилища (в деградации не передаются — проверки честно `skipped`,
      // писать в фоллбек-каталог нельзя, ADR-098).
      ...(storageDegraded
        ? {}
        : {
            secrets: storageContext.secrets,
            sshKeys: storageContext.sshKeys,
            // ADR-155 п. 9: проверка `tool-pairs` — история через порт сессий.
            sessionHistory: createSessionRepositoryHistorySource(storageContext.sessions),
            // Этап «модель агента авторитетна»: `agent-model-prefix` — агенты и
            // имена провайдеров через порты документов (не файлы напрямую).
            agents: storageContext.agents,
            providers: storageContext.providers,
            // ADR-160 Ф7 (S13 п4): скан фактов памяти на секреты.
            memoryFacts: storageContext.memoryFacts,
          }),
      ...(storageContext.health
        ? { dbHealth: () => storageContext.health!() }
        : {}),
      ...(storageContext.schemaMigrations
        ? { schemaMigrations: (o?: { dryRun?: boolean }) => storageContext.schemaMigrations!(o) }
        : {}),
    },
    // ADR-092: сессии инстанса из чата (`synth_sessions_active`,
    // `synth_session_stop`, `synth_session_resume`). «Стоп» — тот же шов, что у
    // роута `POST /:id/abort` (`sessions/turn-abort.ts`), возобновление —
    // штатный funnel очереди (`enqueueUserMessage`, ADR-089/ADR-118); счётчики
    // фоновой работы — одним проходом по реестрам. Замыкания ленивые:
    // `orchestrator`/`processMessage` читаются в момент вызова тула, а не при
    // сборке контекста.
    sessionControl: {
      abortTurn: (sessionId, session) => abortSessionTurn(
        { sessionManager, orchestrator, queueManager, eventBus },
        sessionId,
        session,
      ),
      resumeSubagent: (sessionId, note) => orchestrator.startSubagentResume(
        sessionId,
        note !== undefined ? { prompt: note } : undefined,
      ),
      enqueueContinuation: async (sessionId, message) => Boolean(await enqueueUserMessage(
        sessionManager,
        eventBus,
        sessionId,
        message,
        queueManager,
        // Обработчик хода собирается в `deps.ts` сразу после сборщика — читается
        // геттером в момент вызова (late-bound, как прежняя ссылка).
        getProcessMessage(),
        // ADR-036: обфускация user-сообщения до записи в историю — паритет с
        // prompt-путём (сообщение-продолжение пишется как user-реплика).
        (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
      )),
      isProcessorRunning: (sessionId) => queueManager.isRunning(sessionId),
      approvalCounts: () => orchestrator.listPendingApprovalCounts(),
      // PROP-132: живые терминалы привязаны к сессии; непривязанные в снимок
      // сессий не попадают.
      terminals: () => {
        const counts = new Map<string, number>();
        for (const record of terminalService.list()) {
          if (!record.sessionId) continue;
          counts.set(record.sessionId, (counts.get(record.sessionId) ?? 0) + 1);
        }
        return counts;
      },
      ...(backgroundService
        ? {
          // ADR-111/ADR-113: только идущие прогоны (терминальные — история).
          backgroundRuns: async () => {
            const counts = new Map<string, number>();
            for (const run of await backgroundService.list({ status: 'running' })) {
              counts.set(run.sessionId, (counts.get(run.sessionId) ?? 0) + 1);
            }
            return counts;
          },
        }
        : {}),
    },
    // ADR-090: тот же реестр, что у фасада плагинов
    // (ниже, `PluginRuntime`) — блоки плагинов попадают в промпт сессии.
    promptBlocks,
    // Диагностика сессии из чата (только чтение): `synth_session_inspect`,
    // `synth_permission_journal`, `synth_session_pending`,
    // `synth_session_history`. Порты — те же, что у HTTP-чтений (журнал решений
    // `GET /api/v2/audit`-семейства — `securityAudit`; ожидания —
    // `StorageContext.pendingApprovals`), база правил — конфиг инстанса (тот же
    // `fallback`, что у `resolveEffectivePermission` в оркестраторе).
    // В деградированном режиме порты **не передаются** (fail-closed): тулы
    // ответят `diagnostics.tool.deps_unavailable`, а слой доступности и так
    // скрывает их причиной `unavailable(storage)` (ADR-098).
    diagnostics: {
      ...(storageDegraded ? {} : { securityAudit, pendingApprovals: storageContext.pendingApprovals }),
      getInstancePermission: () => permissionSettings.getConfig(),
    },
    projectStore,
    // Онбординг: тул `profile_update` сохраняет ответы интервью в профиль.
    profilesStore,
    // ADR-076 §T6: тот же store, что у git-роутов — без дублей инстансов.
    sshKeyStore,
    // ADR-076: таймауты сетевых git-операций (`git.cloneTimeoutMs`/`fetchTimeoutMs`)
    // для git-сервиса тулов `project_repo_*`; git-роуты получают те же значения.
    ...(config.gitConfig?.cloneTimeoutMs !== undefined
      ? { gitCloneTimeoutMs: config.gitConfig.cloneTimeoutMs }
      : {}),
    ...(config.gitConfig?.fetchTimeoutMs !== undefined
      ? { gitFetchTimeoutMs: config.gitConfig.fetchTimeoutMs }
      : {}),
    // Таймауты git-тулов по классу операции: локальные изменяющие и сетевые.
    ...(config.gitConfig?.localTimeoutMs !== undefined
      ? { gitLocalTimeoutMs: config.gitConfig.localTimeoutMs }
      : {}),
    ...(config.gitConfig?.networkTimeoutMs !== undefined
      ? { gitNetworkTimeoutMs: config.gitConfig.networkTimeoutMs }
      : {}),
    // Общий предел вывода инструментов (`tools.outputMaxLines`/
    // `tools.outputMaxBytes`) — усечение результата тула с пояснением.
    toolOutputLimits: {
      maxLines: config.toolsConfig?.outputMaxLines ?? DEFAULT_TOOL_OUTPUT_MAX_LINES,
      maxBytes: config.toolsConfig?.outputMaxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
    },
    // ADR-096 (W2.4): словари классификации — порт из контекста хранения.
    dictionaryStore,
    // ADR-115/ADR-116: blob-порт гидратации вложений — из контекста хранения,
    // без фоллбэка по `dataDir` (иначе standalone смотрел бы в другой корень).
    blobs: storageContext.blobs,
    // ADR-115: модальности модели — из её конфига (общий резолвер инстанса,
    // выше: им же пользуются шаги пайплайнов).
    resolveModelModalities,
    // Совместимость протокола (provider+model) из каталога.
    resolveModelCompatibility,
    // Окно контекста модели из каталога — fallback для `provider.numCtx` в
    // резервном резолве провайдера (`task`): без него локальный раннер получил
    // бы дефолтный `num_ctx` и перезагружал модель на каждом вызове.
    resolveContextWindow: modelWindowLoader,
    // Лимит вывода модели из каталога (кап `max_tokens`) + дефолт `llm.maxTokens`.
    resolveModelMaxOutputTokens,
    // Понятные ошибки движка: провайдер отключён (`provider_disabled`) и модель
    // отключена (`model_disabled`) — fail-closed без LLM-вызова.
    providerAvailability,
    resolveModelEnabled,
    // ACL модели: запись каталога по паре + принципал владельца сессии (fail-closed
    // на шаге подготовки хода: cron/таймеры/фон/steering/`task` идут им же).
    resolveModelAccess,
    resolveModelAccessPrincipal,
    // ADR-156: модель-группа (балансир) — резолв варианта на границе хода;
    // выбранная пара фиксируется в настройках сессии (`_applySessionModelPair`),
    // а реестр опробованных делает повтор шага failover'ом на следующий вариант.
    resolveModelGroupVariant: resolveModelGroupForSession,
    modelGroupAttempts,
    ...(config.llmMaxTokens !== undefined ? { defaultMaxOutputTokens: config.llmMaxTokens } : {}),
    // ADR-115: `attachments.workspaceFallback` — материализация отброшенных
    // вложений в workspace; live-конфиг (проверяется на каждый ход).
    attachmentsConfig: () => attachmentsSettings.getConfig(),
    // Политика контекстного окна — live-геттер (перед каждым LLM-вызовом).
    contextWindowPolicy: () => contextWindowSettings.getPolicy(),
    // Бюджет промпта саб-агента — live-геттер (runtime-настройка из UI).
    getSubagentMaxInputTokens: () => subagentMaxInputTokensSettings.getValue(),
    // ADR-115: каталог моделей инстанса для агента (тул `list_models`):
    // источники — каталог провайдеров и ручные override (тот же `modelStore`,
    // что у `GET /api/v2/models`), поэтому модальности совпадают с UI.
    listModels: () => modelStore.list(),
    // ADR-115: порт ссылок на blob-объекты — для инъекции вложений тулов
    // (`ToolResult.attachments`, включая `attach_workspace_file`).
    blobRefs: storageContext.blobRefs,
    defaultWorkingDir,
    workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
    // ADR-075: тулы проекта (workspace) читают live-политику вне root.
    getWorkspaceOutsideRootPolicy: async () =>
      (await settingsStore.getWorkspacePolicy()) ?? config.workspaceOutsideRootPolicy ?? 'confirm',
    permissionConfig: permissionSettings.getConfig(),
    defaultPlanMode: config.defaultPlanMode,
    // Секция `session.autoTitle` — авто-именование сессии (ранний триггер).
    ...(config.sessionConfig?.autoTitle ? { autoTitle: config.sessionConfig.autoTitle } : {}),
    securityConfig: effectiveSecurityConfig,
    gatewayConfig,
    // PROP-136 (слайс 136a): журнал исполнений команд — тот же экземпляр
    // читает `GET /api/v2/audit/commands`.
    commandAudit: commandAuditLog,
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд (нет — прежнее поведение).
    ...(commandPolicyProvider ? { commandPolicy: commandPolicyProvider } : {}),
    // ADR-036: общий AuditLogger — оркестратор и `GET /api/v2/audit` пишут
    // в один и тот же JSONL.
    gatewayAuditLogger,
    gatewayPayloadLogPath,
    gatewayPatternStore: patternStore,
    // ADR-090/«Точка promptBlocks»: бюджеты слоя плагинов.
    // Реестр фильтров создаётся оркестратором (`getLlmFilters()`), бюджет блока
    // уходит в композер; оба меняются живьём — `setLlmFilterTimeoutMs`/
    // `setPromptBlockMaxChars` (долги Д3).
    llmFilterTimeoutMs: effectivePluginsConfig.llmFilterTimeoutMs,
    promptBlockMaxChars: effectivePluginsConfig.promptBlockMaxChars,
    // ADR-160: политика памяти проекта — реестр активных провайдеров и
    // инстансный дефолт (фильтрация блоков/тулов по выбранному провайдеру).
    memoryProviders: memoryProviderSource,
    memoryDefaultProvider: effectivePluginsConfig.memory?.defaultProvider ?? '',
    // ADR-094: реестр метрик (только при `metrics.enabled`) — LLM-вызовы
    // сессий учитываются и при выключенном LLM Gateway.
    metrics,
    // Планировщик обращений к провайдерам (п.9): единый реестр загрузки.
    loadRegistry: providerLoadRegistry,
    // ADR-156: здоровье вариантов модель-групп — окно последних исходов
    // LLM-вызовов (хук `GatewayProvider.onCallOutcome`); метрики не дублируются.
    modelGroupHealth,
    // ADR-107: телеметрия блоков памяти в промпте хода
    // (`synth_memory_context_*`).
    ...(memoryTelemetry ? { onMemoryContext: memoryTelemetry.recordContext } : {}),
    mcpManager,
    // Workstream A1: реестр MCP и снимок инстанса — read-only тулы
    // `synth_info`/`synth_mcp_list`/`synth_mcp_test`. Политика читается live.
    mcpRegistry: mcpRegistryStore,
    // PROP-145 (шаг 2a): порт секретов — `synth_mcp_add`/`synth_mcp_update`
    // проверяют право использовать секрет vault (`auth.kind: 'secret'`).
    vaultSecrets: storageContext.secrets,
    // ADR-151: тулы `synth_secret_*` — источники обратного индекса ссылок на
    // записи vault: ровно те порты, что получает HTTP-фабрика
    // `createSecretsRoutes` (реестр MCP, SSH-ключи, подписки webhooks, конфиги
    // провайдеров, метаданные сессий). Расхождение тулов и роута в ссылках
    // исключено конструктивно.
    secretRefs: {
      mcpRegistry: mcpRegistryStore,
      sshKeys: storageContext.sshKeys,
      webhooks: storageContext.webhooks,
      providers: providerStore,
      sessions: sessionManager,
    },
    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault пишет
    // атрибутированную запись журнала (`scope:'vault'`); в деградированном
    // режиме порт не передаётся (fail-closed, ADR-098 — как у diagnostics).
    ...(storageDegraded ? {} : { securityAudit }),
    getMcpNetworkPolicy: () => egressResolver.resolveMcp(),
    instanceMeta,
    // Workstream A1: гибрид — read-only merge проектов/сессий в тулах.
    getRemoteClient,
    cachePolicy: config.llmCachePolicy,
    toolsPolicy: effectiveToolsPolicy,
    mcpPolicy: effectiveMcpPolicy,
    // Режим предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`).
    toolsMode: effectiveToolsMode,
    toolsModeThreshold: effectiveToolsModeThreshold,
    toolsMaxLoaded: effectiveToolsMaxLoaded,
    toolsDisabled: effectiveToolsDisabled,
    // ADR-126 §11: системный hard-gate скиллов (runtime-настройка).
    skillsDisabled: effectiveSkillsDisabled,
    // ADR-070 §2.9.1: зависимости окружения (git/rg/sh) — детекция при старте,
    // fail-open при ошибке. Пробинг идёт до сборки оркестратора, чтобы первый
    // же запрос видел корректную доступность.
    // Проба бинарников — через тот же порт исполнения (ADR-077).
    runtimeDeps: await detectRuntimeDeps(executionPort),
    // ADR-071 §2.6: калибровка chars-per-token по модели (runtime-настройки).
    tokenRatioLoader: (model) => settingsStore.getTokenRatio(model),
    onTokenRatioCalibrated: (model, ratio) => settingsStore.setTokenRatio(model, ratio),
    // ADR-126 §5: каталог скиллов в промпт + тул `skill`.
    skillRuntime: skillService,
    // ADR-126 §1: резолвинг `/`-команд до LLM.
    commandRuntime: commandService,
    // ADR-069 Фаза 1: проектные инструкции (merged chain AGENTS.md).
    instructionsConfig: config.instructionsConfig,
    // ADR-069 Фаза 2a: project-trust гейт инструкций (config.skills.trustedProjectDirs).
    instructionsTrustedProjectDirs: effectiveSkillsTrustedProjectDirs,
    // Instance-wide лимиты проектных инструкций — live-резолвер (runtime-настройка
    // из админки применяется на следующий ход, без рестарта).
    instructionsLimits: instructionsLimitsSettings,
    // ADR-084: decision-слой микро-каскада (config.decision). Runtime-обновление —
    // через `setDecisionConfig` (Ф5).
    decisionConfig: effectiveDecisionSettings,
    // ADR-089: late-bound funnel создания сессий для тула `task` (саб-агент).
    // Сам сервис создаётся ниже (после оркестратора) — геттер читает его в рантайме.
    getRequestSessionService,
    // ADR-051: late-bound резолвер активности расписания в сессии (ScheduleStore
    // создаётся ниже) — включает статический блок `Scheduler` в промпт.
    isSchedulerActive: (sid) => scheduleStore.hasEnabledTargetFor(sid),
    // PROP-141 (Часть D): сервис переноса сессии (late-bound — собирается
    // после движка таймеров) → extra тулов `project_attach`/`project_create`.
    getMoveService: () => moveServiceRef.service,
    // PROP-141 (этап 6): движок таймеров/будильников (late-bound — тот же
    // экземпляр, что у HTTP-роутов `/api/v2/timers*`) и порт реестра →
    // extra тулов `timer`/`alarm`.
    getTimerService: () => timerServiceRef.service,
    timerRepository: storageContext.timers,
    // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» — тул
    // `question` задаёт вопрос и ждёт ответа пользователя.
    ...(questionService ? { questionService } : {}),
    // Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов — тул
    // `task` с `background: true` регистрирует фонового саб-агента и
    // возвращает управление сразу (PROP-096).
    ...(backgroundService ? { backgroundService } : {}),
    // ADR-104 × ADR-111/ADR-113: ход закончился, а в steer-очереди остались
    // сообщения (ввод пользователя, уведомления фоновых прогонов) — возвращаем
    // их в очередь и поднимаем ход (при «Стопе» — без автозапуска).
    requeueSteerMessages: (sessionId, messages, opts) =>
      requeueSteerMessages(sessionId, messages, opts.autostart),
    // PROP-097: сервис фоновых шелл-процессов — тот же экземпляр, что у
    // реестра и тула `execute_shell` (через `ctx.extra.processService`).
    ...(processService ? { processService } : {}),
    // ADR-126 §5: реестр скриптов проекта — тулы `script_list`/`script_run`
    // (через `ctx.extra.scriptService`) и HTTP-роут `/sessions/:id/scripts*`.
    ...(scriptService ? { scriptService } : {}),
    // PROP-132 (Ф5): сервис интерактивных терминалов — тот же экземпляр, что у
    // HTTP-роутов `/api/v2/terminals*` (через `ctx.extra.terminalService`).
    terminalService,
    // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер:
    // runtime-настройка (`/api/v2/settings/ssh`) применяется без рестарта.
    // `tools` (дефолт) — ключ в окружение команд не попадает; `agent` — ключи
    // роли агента выдаются вызову `execute_shell` (эфемерный `ssh-agent`).
    getSshMode: () => sshModeSettings.getMode(),
    // ADR-114: сервис worktree — тулы `git_worktree_*` (инвентарь
    // per-session рабочих каталогов проекта).
    ...(worktreeService ? { worktreeService } : {}),
    // Снимок — fallback; живой геттер читается при сборке контекста каждого
    // вызова (runtime-тумблер `background.enabled` действует без рестарта).
    backgroundEnabled: config.backgroundConfig?.enabled ?? true,
    getBackgroundEnabled: () => backgroundSettings.isEnabled(),
    // Предохранитель по объёму промпта саб-агента (не окно модели): при
    // превышении прогон завершается отчётом (`agents.subagentMaxInputTokens`).
    subagentMaxInputTokens: config.agentsConfig?.subagentMaxInputTokens,
    // Лимит глубины вложенности саб-агентов (`agents.subagentDepth`): при
    // превышении тул `task` отказывает до создания дочерней сессии.
    subagentDepth: config.agentsConfig?.subagentDepth,
    // ADR-149 (авто): бюджет автовозобновления саб-агента — **тот же** резолвер,
    // что у boot-recovery ниже (`resolveRecoveryBudgetFrom`: env > runtime >
    // config > дефолт): провал ребёнка по восстановимой причине делает одну
    // авто-попытку возобновления под этим бюджетом. Если резолвер не передан
    // (другой хост), авто-возобновление выключено (fail-open).
    getRecoveryBudget: () => recoveryBudget,
    // Защита от зацикливания (`llm.doomLoop.mode`): `soft` (дефолт) — прежнее
    // поведение, `hard` — остановка хода с причиной `internal` (resumable).
    // Runtime-настройки у ключа нет (осознанное ограничение) — только
    // `config.yaml`/env `SYNTH_LLM_DOOM_LOOP_MODE`, применяется при старте.
    doomLoopMode: config.llmDoomLoopMode,
    // ADR-101/ADR-051: late-bound рантайм автоматизации для встроенных тулов
    // (`pipeline_*`/`schedule_*`) — движок пайплайнов и шедулер создаются ниже,
    // поэтому геттер отдаёт актуальный снимок в момент хода.
    getAutomationRuntime: () => automationRuntime,
    // «Стоп»: персистентный флаг отмены сессии — прерывает длинный
    // многоитерационный Tool Use на границе итерации (backoff/гонка).
    // ADR-148: граница итерации Tool Use — только флаг `status.cancelRequested`.
    isCancelRequested: async (sid) =>
      (await sessionManager.getSessionMeta(sid))?.status.cancelRequested === true,
  });

  // ADR-029: восстановление ожиданий подтверждения после рестарта инстанса.
  //
  // Живой реестр ожиданий живёт в памяти процесса и после рестарта пуст, а
  // вопрос пользователю — ещё актуален. Персистентная копия лежит в
  // **отдельном хранилище ожиданий** (`storage.pendingApprovals`, ADR-096) —
  // в документе сессии её быть не может (гонка lost update с точечной
  // записью истории, ADR-118 §4).
  //
  // Паттерн — тот же, что у `questionService.recoverOnStart()`: best-effort,
  // ошибка не роняет старт.
  if (!storageDegraded) {
    try {
      await orchestrator.restorePendingApprovals();
    } catch (err) {
      console.warn(
        `[permission] восстановление ожиданий подтверждения не удалось: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return {
    // ADR-106 Ф3: реестр подтверждений (enforced-режим Authority-слоя) —
    // HTTP-граница подтверждений и возвращаемый объект зависимостей.
    approvalRegistry,
    // Оркестратор хода — потребители ниже по `deps.ts` (плагины, события,
    // пайплайны, шедулер, перенос, роуты).
    orchestrator,
  };
}
