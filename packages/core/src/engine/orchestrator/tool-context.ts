/**
 * ADR-095 (шаг O1): **единственная** сборка `ToolContext` вызова тула.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения (тот же объект,
 * тот же порядок полей): контекст собирается на каждый вызов (PROP-127) и живёт
 * только в нём. Входы — то, что известно на момент подготовки вызова (провайдер
 * хода, принципал, снимок прав, рабочий каталог/worktree, профили контура
 * исполнения).
 *
 * Переиспользуется доигрыванием открытых вызовов в начале хода
 * (`_repairOpenCallsDeps`): переисполнение обязано идти в том же контексте, что
 * и обычный вызов тула, иначе результат отличался бы от исходного (вторая копия
 * сборки разъехалась бы с этой на первом же новом поле `extra`).
 *
 * Внутренние `this._X` заменены явными зависимостями (`ToolContextDeps`):
 * значения читаются в момент сборки (геттеры флагов/секретов вызываются так же
 * поздно, как раньше), поэтому снимок контекста не меняется.
 */
import type {
  AgentDefinition,
  AttachmentModality,
  AttachmentsConfig,
  McpNetworkPolicy,
  McpServerEffective,
  Message,
  ModelCompatibility,
  ModelConfig,
  Part,
  ProfileStore,
  Project,
  ProviderConfig as SharedProviderConfig,
  RouterConfig,
  SecurityConfig,
  Session,
  SshMode,
  ToolContext,
  ToolsDisabledConfig,
  ToolsPolicy,
  WorkspaceOutsideRootPolicy,
} from '@itphx/synth-shared';
import { isAbsolute, relative } from 'node:path';
import type { BaseProvider, CancellationToken } from '../../providers/base.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { ExecutionEnvironmentKind } from '../context/environment.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import type { SkillRuntime, SkillScopeOptions } from '../skills/types.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { AutomationRuntime } from '../tools/automation-runtime.js';
import type { MaintenanceToolsDeps } from '../tools/instance-maintenance.js';
import type { SessionControlDeps } from '../tools/instance-sessions.js';
import type { DiagnosticsDeps } from '../tools/instance-diagnostics.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { McpManager } from '../mcp/manager.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { VaultSecretRefSources } from '../../security/vault-refs-collect.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import type { ModelRouter } from '../router/router.js';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { PendingApprovalRecord, PendingApprovalRepository } from '../../storage/ports/pending-approval-repository.js';
import type { PermissionAuditSink } from '../permission/permission-audit.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { GitService } from '../../git/git-service.js';
import type { WorktreeService } from '../worktree/service.js';
import type { QuestionService } from '../question/service.js';
import type { BackgroundRunService } from '../background/service.js';
import type { ActiveRunRegistry } from '../background/active-runs.js';
import type { TerminalService } from '../terminal/service.js';
import type { SessionMoveService } from '../../sessions/move-service.js';
import type { RecoveryBudgetConfig } from '../../sessions/recovery.js';
import type { TimerService } from '../timers/service.js';
import type { TimerRepository } from '../../storage/ports/timer-repository.js';
import type { ProcessService } from '../processes/service.js';
import type { ScriptService } from '../scripts/service.js';
import type { CommandAuditLog } from '../security/command-audit.js';
import type { AttachmentService } from '../attachments/service.js';
import type { PrepareRequestMedia } from '../attachments/prepare.js';
import type { HookBus } from '../hooks/hook-bus.js';
import type { RequestSessionService } from '../events/request-session.js';
import type { DoomLoopMode } from '../llm-error.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import type { ExecutionRouter } from '../../execution/router.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import type { ModelAccessHolder, ModelPairRef } from '../../models/model-access.js';
import type { SecretValuesCache } from '../gateway/index.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
// `ToolContextInput` и `ModelPricing` объявлены в фасаде (`orchestrator.ts`) и
// импортируются **только типом** — во время исполнения связи с фасадом нет
// (цикла модулей нет).
import type { ModelPricing, ToolContextInput } from '../orchestrator.js';
import type { SaveAssistantMessageFn } from './persistence.js';
import type { GrantRestoredSessionAllowInput } from '../tools/task/types.js';
import { resolveProjectConstraints } from '../../models/project-llm.js';
import { LLM_MAX_ATTEMPTS, LLM_RETRY_DELAYS_MS, clampMaxAttempts } from '../llm-error.js';
import { createSshSecretsResolver } from '../ssh/access.js';
import { isPlanRestricted } from '../permission/evaluator.js';
import { createCompressionSummarySaver } from './compression.js';

/**
 * Зависимости сборки `ToolContext` — всё, что прежний метод читал у `this`.
 *
 * Явный объект вместо замыкания на оркестратор: сборка не создаёт состояния и
 * не зовёт приватные члены класса, а значения (флаги, секреты, рантаймы)
 * читаются в момент вызова — так же поздно, как раньше.
 */
export interface ToolContextDeps {
  llmMaxRetries?: number;
  agentRegistry: AgentRegistry | null;
  agentStore: DocumentRepository<AgentDefinition> | null;
  maintenance: MaintenanceToolsDeps | null;
  sessionControl: SessionControlDeps | null;
  diagnostics: DiagnosticsDeps | null;
  sessionManager: SessionManager;
  getRequestSessionService: (() => RequestSessionService | undefined) | null;
  getAutomationRuntime: (() => AutomationRuntime | undefined) | null;
  projectStore: ProjectStoreLike | null;
  profilesStore: ProfileStore | null;
  workspacesRoot: string;
  gitService: GitService;
  gitLocalTimeoutMs: number | undefined;
  gitNetworkTimeoutMs: number | undefined;
  toolOutputLimits: { maxLines: number; maxBytes: number } | undefined;
  /** ADR-071 §2.6: admin-отключение инструментов (`tools.disabled`) — тул `tool_search`. */
  toolsDisabled: ToolsDisabledConfig;
  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`). */
  toolsMaxLoaded: number;
  /**
   * ADR-071 §2.3: эффективная политика **встроенных/плагинных** инструментов
   * хода (`auto` уже разрешён) — `tool_search` в режиме `available` ищет
   * только по доступным.
   */
  toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
  /** ADR-071 §2.3: эффективная политика **MCP**-инструментов хода (`auto` уже разрешён). */
  mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
  workspaceManaged: boolean;
  getWorkspaceOutsideRootPolicy: (() => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>) | null;
  sshKeyStore: SSHKeyRepository | null;
  getSshMode: (() => SshMode) | null;
  eventBus: EventBus;
  hooks: HookBus | null;
  optimizer: ContextOptimizer | null;
  saveAssistantMessage: SaveAssistantMessageFn;
  skillRuntime: SkillRuntime | null;
  questionService: QuestionService | null;
  backgroundService: BackgroundRunService | null;
  getBackgroundEnabled?: () => boolean;
  backgroundEnabled: boolean;
  getSubagentMaxInputTokens?: () => number;
  subagentMaxInputTokens: number;
  subagentDepth: number;
  getRecoveryBudget?: () => RecoveryBudgetConfig;
  doomLoopMode: DoomLoopMode;
  activeRuns: ActiveRunRegistry;
  processService: ProcessService | null;
  scriptService: ScriptService | null;
  commandAudit: CommandAuditLog | null | undefined;
  terminalService: TerminalService | null;
  getMoveService: (() => SessionMoveService | undefined) | null;
  getTimerService: (() => TimerService | undefined) | null;
  timerRepository: TimerRepository | null;
  getAttachmentService: () => AttachmentService;
  attachmentsConfig?: () => AttachmentsConfig;
  /** ADR-115: единственный шов доставки медиа (сессия хода замкнута вызывающим). */
  prepareRequestMedia: PrepareRequestMedia;
  resolveModalities: ((providerName: string, modelId: string) => AttachmentModality[] | undefined) | null;
  listModels?: () => Promise<ModelConfig[]>;
  resolveModelAccess: ((providerName: string, modelId: string) => ModelAccessHolder | null | undefined) | null;
  findForbiddenModelAccess: (session: Session, message: Message | undefined, pairs: readonly ModelPairRef[]) => Promise<ModelPairRef | undefined>;
  /** Реестр инструментов — `extra.toolRegistry` (саб-агент исполняет тот же набор). */
  toolRegistry: ToolRegistry | null;
  blobRefs: BlobRefRepository | null;
  worktreeService: WorktreeService | null;
  registerCancelToken: (streamId: string, token: CancellationToken) => void;
  unregisterCancelToken: (streamId: string) => void;
  skillScopeFor: (session: Session, project: Project | null) => SkillScopeOptions;
  mcpManager: McpManager | null;
  getRemoteClient: (() => RemoteBackendClient | null) | null;
  mcpRegistry: McpRegistryRepository | null;
  vaultSecrets: VaultSecretRepository | null;
  secretRefs: VaultSecretRefSources | undefined;
  securityAudit: SecurityAuditRepository | undefined;
  secretAuthority: SecretUseAuthorityGate | undefined;
  secretValues: SecretValuesCache | null;
  getMcpNetworkPolicy: (() => Promise<McpNetworkPolicy | undefined>) | null;
  instanceMeta: InstanceRuntimeMeta | null;
  resolveMcpServers: (session: Session) => Promise<McpServerEffective[]>;
  router: ModelRouter | null;
  routerConfig: RouterConfig | null;
  providerLoader: (name: string) => SharedProviderConfig | null;
  resolveModelCompatibility: ((providerName: string, modelId: string) => ModelCompatibility | undefined) | null;
  resolveContextWindow: ((modelId: string) => number) | null;
  wrapProviderWithGateway: (provider: BaseProvider) => BaseProvider;
  contextConfig: ContextFileRepository | null;
  environmentKind: ExecutionEnvironmentKind;
  securityConfig: SecurityConfig;
  dictionaryStore: DictionaryRepository;
  permissionAudit: PermissionAuditSink | null;
  pendingApprovalRepository: PendingApprovalRepository | null;
  grantRestoredSessionAllow: (session: Session, record: PendingApprovalRecord) => Promise<void>;
  runtimeDeps: RuntimeDeps;
  executionRouter: ExecutionRouter;
  browserProfileCatalog: ExecutionProfileCatalog | undefined;
  executionProfileCatalog: ExecutionProfileCatalog | undefined;
  getProtectedPaths: () => ProtectedPathsPolicy | null;
  getProtectedPathsEnabled: () => boolean;
  modelPriceLoader: ((modelName: string) => ModelPricing | null) | null;
  loadTokenRatio: (model: string | undefined) => Promise<number | undefined>;
  analytics: AnalyticsRecorder | null;
}

/**
 * PROP-135 Ф4b-2b-2a: относительный путь рабочего каталога внутри корня
 * workspace'ов — `workspaceSubPath` для provisioner'а.
 *
 * Реализация живёт рядом со сборкой `ToolContext`: именно она передаёт subPath
 * в порт исполнения и в песочный пул. Публичная точка входа — фасад
 * (`engine/orchestrator.ts`, `export function resolveWorkspaceSubPath`), он
 * делегирует сюда: правило одно на ход сессии и терминал
 * (`server/app/terminal-port.ts`).
 */
export function resolveWorkspaceSubPath(
  workspacesRoot: string,
  workingDir: string,
): string | undefined {
  const root = (workspacesRoot ?? '').trim();
  const dir = (workingDir ?? '').trim();
  if (root === '' || dir === '') return undefined;
  const rel = relative(root, dir);
  // Пусто — рабочий каталог и есть корень; абсолютный путь — разные диски/тома.
  if (rel === '' || isAbsolute(rel)) return undefined;
  // Обратный слэш — не разделитель Linux-пути, а подозрительный символ.
  if (rel.includes('\\')) return undefined;
  const segments = rel.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  return rel;
}


/**
 * Собрать `ToolContext` вызова тула.
 *
 * `params` — то, что известно вызывающему про конкретный вызов (`tcId`, снимок
 * прав, контроллер отмены); `deps` — среда оркестратора. Больше входов нет:
 * сборка детерминирована относительно них.
 */
export function buildToolContext(params: ToolContextInput, deps: ToolContextDeps): ToolContext {
  const {
    session,
    message,
    streamId,
    projectForState,
    workingDir,
    allowedRoots,
    sessionWorktree,
    provider,
    providerName,
    modelName,
    toolPrincipal,
    effectiveAgentRole,
    projectInstructions,
    activeMcpServers,
    executionProfileResolution,
    browserProfileResolution,
    workspaceReady,
    publishChunk,
    tcId,
    permissionRef,
    outboundParts,
    sessionMode,
    planMode,
    planApproved,
    toolAbortController,
  } = params;
  // п.13: ограничения проекта — один резолв на сборку extra (агент/модель).
  const taskProjectLlm = resolveProjectConstraints(projectForState);
  return {
    sessionId: session.id,
    messageId: (message.metadata?.stream_id as string) || streamId,
    // Проект сессии — метаданные хода: плагинный тул (память)
    // ограничивает себя данными проекта (ADR-107).
    ...(session.projectId ? { projectId: session.projectId } : {}),
    // Живой сигнал отмены: абортится как по /abort (cancel()),
    // так и по cancelRetry (внешний signal). Без этого тулы
    // (task/сабагент) не узнают о «Стоп» до своего завершения.
    abortSignal: toolAbortController.signal,
    agentRole: effectiveAgentRole,
    workingDir,
    // ADR-114: perimeter сессии — containment по рабочему каталогу
    // worktree **и** корню проекта; относительные пути — от worktree.
    ...(allowedRoots ? { allowedRoots } : {}),
    // ADR-114: привязка к worktree — containment от каталога
    // worktree (git-тулы: `repo_path` только `.`) и поиск записи
    // реестра `project.repos` по `worktreeRepoPath` (каталог
    // worktree лежит вне `project.workspace`).
    ...(sessionWorktree
      ? {
        worktreeId: sessionWorktree.worktreeId,
        // Репозиторий worktree относительно `project.workspace`;
        // `.` — репозиторий в корне workspace.
        worktreeRepoPath: sessionWorktree.repoPath ?? '.',
      }
      : {}),
    extra: {
      provider,
      // Пакет «индивидуальные параметры провайдера»: саб-агент получает
      // эффективное число попыток хода (durable-поле сессии, записанное
      // процессором на старте хода → запись провайдера → глобальный
      // `llm.maxRetries` → `LLM_MAX_ATTEMPTS`); лестница пауз — единая
      // (`LLM_RETRY_DELAYS_MS`), `delaysMs` записи — когда задан явно.
      // Канал `extra.retry` существовал (config.retry ?? extra.retry в
      // run-cycle), но никто его не заполнял — теперь заполнен.
      retry: {
        maxRetries: clampMaxAttempts(
          session.retryPolicy?.maxAttempts ?? provider?.retry?.maxAttempts ?? deps.llmMaxRetries ?? LLM_MAX_ATTEMPTS,
        ),
        delaysMs: provider?.retry?.delaysMs ?? LLM_RETRY_DELAYS_MS,
      },
      agentRegistry: deps.agentRegistry,
      // Реестр агентов как порт хранения: тулы `synth_agent_*` читают и
      // пишут те же записи, что HTTP-роуты (`createAgentRoutes`).
      agentStore: deps.agentStore ?? undefined,
      // ADR-091/ADR-092: обслуживание инстанса (`synth_maintenance_*`,
      // `synth_backup_*`, `synth_restore_*`, `synth_restart_request`) —
      // каталог данных, аудит-журнал и backend хранения из точки сборки.
      maintenance: deps.maintenance ?? undefined,
      // ADR-092: сессии инстанса (`synth_sessions_active`,
      // `synth_session_stop`, `synth_session_resume`) — прокладка на
      // точки сборки (тот же шов «Стоп», что у HTTP-роута).
      sessionControl: deps.sessionControl ?? undefined,
      // Диагностика сессии (только чтение): порты журнала решений и
      // ожиданий подтверждения + база правил инстанса. В деградированном
      // режиме порты не передаются (fail-closed).
      diagnostics: deps.diagnostics ?? undefined,
      sessionManager: deps.sessionManager,
      // ADR-089: funnel создания дочерней сессии (late-bound, если подключён).
      getRequestSessionService: deps.getRequestSessionService ?? undefined,
      // ADR-101/ADR-051: рантайм пайплайнов/расписаний (late-bound).
      automation: deps.getAutomationRuntime?.() ?? undefined,
      projectStore: deps.projectStore ?? undefined,
      // Онбординг: тул `profile_update` сохраняет ответы интервью.
      profilesStore: deps.profilesStore ?? undefined,
      // Проекты/сессии: принципал хода и elevated-признак для
      // видимости (чужие проекты не показываются, ADMIN/LEAD видят всё).
      principal: toolPrincipal,
      isElevatedPrincipal: toolPrincipal.roles.some(
        (role) => role.toUpperCase() === 'ADMIN' || role.toUpperCase() === 'LEAD',
      ),
      workspacesRoot: deps.workspacesRoot,
      // ADR-075/ADR-076: тулы управления проектом (workspace, репозитории).
      gitService: deps.gitService,
      // ADR-076: таймауты git-тулов по классу операции (локальные
      // изменяющие / сетевые). Не заданы — дефолт тула.
      ...(deps.gitLocalTimeoutMs !== undefined
        ? { gitLocalTimeoutMs: deps.gitLocalTimeoutMs }
        : {}),
      ...(deps.gitNetworkTimeoutMs !== undefined
        ? { gitNetworkTimeoutMs: deps.gitNetworkTimeoutMs }
        : {}),
      // Общий предел вывода тулов (`tools.outputMaxLines`/
      // `tools.outputMaxBytes`) — применяется в `executeToolDef`.
      ...(deps.toolOutputLimits !== undefined
        ? { toolOutputLimits: deps.toolOutputLimits }
        : {}),
      workspaceManaged: deps.workspaceManaged,
      getWorkspaceOutsideRootPolicy: deps.getWorkspaceOutsideRootPolicy ?? undefined,
      // ADR-076 §T6: сетевые git-тулы резолвят SSH-ключ по реестру проекта.
      sshKeyStore: deps.sshKeyStore ?? undefined,
      // PROP-124 §2: секреты вызова для `execute_shell` (режим
      // `ssh-агента`): ключи роли агента уходят в вызов **значением**
      // (эфемерный `ssh-agent` у точки исполнения). Политика —
      // здесь (режим инстанса, роль агента, plan-режим); тул только
      // спрашивает список ключей. В plan-режиме ключ не выдаётся.
      sshSecrets: createSshSecretsResolver({
        ...(deps.sshKeyStore ? { store: deps.sshKeyStore } : {}),
        getMode: () => deps.getSshMode?.() ?? 'tools',
        // Роль — геттер: читается в момент вызова (ACL ключа —
        // `agentIds`, привязка к роли **исполняющего** вызов).
        agentRole: () => effectiveAgentRole,
        isPlan: () => isPlanRestricted(sessionMode, planMode, planApproved),
      }),
      // Сборка резолвера для **другой** роли: сабагент исполняет
      // вызовы от своего лица, ключ родителя ему не принадлежит
      // (`engine/tools/task/run-cycle.ts`).
      sshSecretsFor: (opts: { agentRole?: string; isPlan?: boolean }) =>
        createSshSecretsResolver({
          ...(deps.sshKeyStore ? { store: deps.sshKeyStore } : {}),
          getMode: () => deps.getSshMode?.() ?? 'tools',
          agentRole: () => opts.agentRole,
          isPlan: () => opts.isPlan === true,
        }),
      eventBus: deps.eventBus,
      // ADR-030: шина хуков — `task`/`task-resume` эмитят
      // agent_spawned/agent_completed/agent_failed в саб-агенте.
      hooks: deps.hooks ?? undefined,
      contextOptimizer: deps.optimizer ?? undefined,
      // ADR-119: авто-компактификация дочерней сессии саб-агента
      // (граница шага) — резюме сохраняется тем же швом, что у
      // основного цикла (usage/счётчики сессии ребёнка).
      saveSummary: createCompressionSummarySaver(deps.saveAssistantMessage),
      // ADR-126 §5: тул `skill` получает рантайм через ToolContext.extra
      // (в ToolContext нет dataDir); саб-агенты — тот же объект.
      skillRuntime: deps.skillRuntime ?? undefined,
      // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю —
      // тул `question` задаёт вопрос и ждёт ответа.
      questionService: deps.questionService ?? undefined,
      // Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов —
      // тул `task` с `background: true` регистрирует фонового
      // саб-агента и возвращает управление сразу.
      backgroundService: deps.backgroundService ?? undefined,
      // Живой геттер: контекст собирается на **каждый** вызов
      // инструмента, поэтому тумблер `background.enabled` из
      // админки действует без рестарта (снимок — fallback).
      backgroundEnabled: deps.getBackgroundEnabled
        ? deps.getBackgroundEnabled()
        : deps.backgroundEnabled,
      // Предохранитель по объёму промпта саб-агента (не окно модели).
      subagentMaxInputTokens: deps.getSubagentMaxInputTokens?.() ?? deps.subagentMaxInputTokens,
      // Лимит глубины вложенности саб-агентов (`agents.subagentDepth`).
      subagentDepth: deps.subagentDepth,
      // ADR-149 (авто): бюджет автовозобновления саб-агента — тот же,
      // что у boot-recovery; без него авто-возобновление выключено.
      ...(deps.getRecoveryBudget ? { getRecoveryBudget: deps.getRecoveryBudget } : {}),
      // Режим doom-loop (`llm.doomLoop.mode`) — цикл саб-агента
      // останавливается в `hard` так же, как основная сессия.
      doomLoopMode: deps.doomLoopMode,
      // ADR-111 §detach: реестр активных (блокирующих) прогонов —
      // `task` регистрирует в нём хэндл, `POST /sessions/:id/background`
      // переводит прогон в фон.
      activeRuns: deps.activeRuns,
      // PROP-097 (блок 5b): сервис фоновых шелл-процессов —
      // тул `execute_shell` с `background: true` запускает команду
      // в фоне и возвращает управление сразу.
      processService: deps.processService ?? undefined,
      // ADR-126 §5: сервис реестра скриптов проекта — тулы
      // `script_list`/`script_run` (`!`-запуск).
      scriptService: deps.scriptService ?? undefined,
      // ADR-136: журнал исполнений — запись `script.run`
      // (только метаданные) из тула `script_run`.
      commandAudit: deps.commandAudit ?? undefined,
      // ADR-126 §5: правила прав сессии — deny-скрипты скрываются
      // из списка (резолвер тот же, что у permission-слоя).
      // Снимок по ссылке — см. `get permissionConfig()` выше.
      // PROP-132 (Ф5): сервис интерактивных терминалов — тулы
      // `terminal_list`/`terminal_open`/`terminal_read`/
      // `terminal_write`/`terminal_close`.
      terminalService: deps.terminalService ?? undefined,
      // PROP-141 (Часть D): сервис переноса сессии между проектами
      // (единый шов для `project_attach`/`project_create`).
      moveService: deps.getMoveService?.() ?? undefined,
      // PROP-141 (этап 6): движок таймеров/будильников и порт
      // реестра — тулы `timer`/`alarm` (создание/правка/отмена/список).
      timerService: deps.getTimerService?.() ?? undefined,
      timers: deps.timerRepository ?? undefined,
      // ADR-115: привязка файла из workspace к диалогу — сервис
      // вложений, live-конфиг (ранние проверки), доставка
      // user-сообщения (очередь + автоход) и учёт ссылок на blob.
      attachmentService: deps.getAttachmentService(),
      attachmentsConfig: deps.attachmentsConfig ?? undefined,
      // ADR-115: единственный шов доставки медиа перед вызовом
      // провайдера — цикл саб-агента зовёт его сам (своя модель,
      // свой язык и рабочий каталог), правила доставки — здесь.
      prepareRequestMedia: ((messages, target) =>
        deps.prepareRequestMedia(messages, target)) satisfies PrepareRequestMedia,
      // ADR-115: модальности **текущей** модели хода — тул
      // `attach_workspace_file` не доставляет заведомо отбрасываемое
      // вложение (иначе модель повторяла привязку и уходила в цикл).
      // Источник тот же, что у гидратации; `undefined` — модальности
      // неизвестны (фильтра нет).
      modelModalities: deps.resolveModalities?.(
        providerName,
        provider.model || modelName || session.settings.model || '',
      ),
      // ADR-115 (outbound): коллектор медиа-частей ответа хода —
      // тул `send_attachment` кладёт часть, финализация добавляет её
      // к финальному сообщению. Не отправка сразу: при отмене/ошибке
      // хода ничего не уходит (объект остаётся в blob до GC).
      outboundAttachments: {
        add: (part: Part) => {
          outboundParts.push(part);
        },
      },
      // ADR-115: каталог моделей инстанса — тул `list_models`
      // (модальности, текущая пара, назначения aux-моделей) и
      // валидация явной пары `task({provider, model})` (TaskExtra).
      listModels: deps.listModels ?? undefined,
      // ACL модели: `task` проверяет пару саб-агента (после
      // `resolveSubagentProvider` и явных `params.provider/model`) **до**
      // создания ребёнка — принципал тот же (владелец сессии), иначе остался
      // бы «пустой» ребёнок и ход, который упадёт уже в движке.
      ...(deps.resolveModelAccess
        ? {
            canUseModel: (pair: ModelPairRef) =>
              deps.findForbiddenModelAccess(session, message, [pair]),
          }
        : {}),
      blobRefs: deps.blobRefs ?? undefined,
      // ADR-114: сервис worktree — тулы `git_worktree_*`.
      worktreeService: deps.worktreeService ?? undefined,
      // Регистрация cancel-токена фонового прогона: `POST
      // /sessions/<child>/abort` останавливает фонового ребёнка
      // через общую карту токенов оркестратора (по streamId).
      registerCancelToken: (id: string, token: CancellationToken) => {
        deps.registerCancelToken(id, token);
      },
      unregisterCancelToken: (id: string) => {
        deps.unregisterCancelToken(id);
      },
      // ADR-126 §11: scope-гейты скиллов (система/проект/сессия).
      skillScope: deps.skillScopeFor(session, projectForState),
      // ADR-069 §7: уже резолвленные проектные инструкции — в extra,
      // чтобы `task`/`task-resume` не резолвили их повторно в ребёнке.
      projectInstructions: projectInstructions?.content,
      // п.13: агент/модель вне списков проекта — тот же резолвер, что у хода и
      // HTTP-границы. `task` спрашивает `allowedAgents` до создания ребёнка
      // (дефект аудита 0.14.0: саб-агент запускался агентом, исключённым из
      // проекта, — проверка жила только на ходе родителя).
      ...(taskProjectLlm ? { projectLlmConstraints: taskProjectLlm } : {}),
      callerAgentRole: effectiveAgentRole,
      parentSessionSettings: session.settings,
      // ADR-071 §2.1: саб-агент наследует MCP-скоуп родителя.
      mcpServers: activeMcpServers,
      // Workstream A1: read-only тулы инстанса/MCP — реестр, статусы,
      // эффективный scope и сетевая политика (без секретов).
      mcpManager: deps.mcpManager ?? undefined,
      getRemoteClient: deps.getRemoteClient ?? undefined,
      mcpRegistry: deps.mcpRegistry ?? undefined,
      vaultSecrets: deps.vaultSecrets ?? undefined,
      // ADR-151: тулы `synth_secret_*` — источники обратного индекса
      // ссылок и журнал безопасности (`scope:'vault'`).
      ...(deps.secretRefs ? { secretRefs: deps.secretRefs } : {}),
      ...(deps.securityAudit ? { securityAudit: deps.securityAudit } : {}),
      // PROP-145 (фаза 5d): сужающий слой Authority — тот же шов
      // `canUseSecret`, что у HTTP-границы и кэша значений.
      secretAuthority: deps.secretAuthority ?? undefined,
      // PROP-145 (шаг 4a): кэш значений vault — тулы восстанавливают
      // плейсхолдеры-ссылки в точках потребления; без кэша — только
      // прямое чтение порта (адаптер-резолвер в `tools/obfuscation`).
      secretValues: deps.secretValues ?? undefined,
      getMcpNetworkPolicy: deps.getMcpNetworkPolicy ?? undefined,
      instanceMeta: deps.instanceMeta ?? undefined,
      resolveMcpServers: () => deps.resolveMcpServers(session),
      resolveMcpServersFor: (target: Session) => deps.resolveMcpServers(target),
      modelRouter: deps.router ?? undefined,
      routerConfig: deps.routerConfig ?? undefined,
      // Резервный резолв явной пары `task({provider, model})`: пул
      // роутера спрашивается первым, а при `null` провайдер
      // собирается напрямую из реестра (`providerLoader`). Без этого
      // при выключенном роутере любая не-родительская пара с
      // работающей моделью отвергалась как «провайдер не настроен».
      providerLoader: deps.providerLoader,
      resolveModelCompatibility: deps.resolveModelCompatibility ?? undefined,
      // Окно модели — резервный путь `task` собирает провайдера мимо пула:
      // без `num_ctx` локальный раннер подставил бы дефолтный контекст.
      resolveContextWindow: deps.resolveContextWindow ?? undefined,
      // Инвариант 3: провайдер, собранный в обход пула, всё равно
      // идёт через `GatewayProvider` (та же пул-обвязка, без сессии).
      wrapProviderWithGateway: (provider: BaseProvider) => deps.wrapProviderWithGateway(provider),
      contextConfig: deps.contextConfig ?? undefined,
      // ADR-135/PROP-135: среда исполнения — саб-агент получает тот же
      // блок `[СРЕДА ИСПОЛНЕНИЯ]`, что и основная сессия.
      environmentKind: deps.environmentKind,
      securityConfig: deps.securityConfig,
      // IPI: словарь детекции — цикл саб-агента применяет тот же слой
      // фильтрации контента, что и основной ход.
      dictionaryStore: deps.dictionaryStore,
      language: session.settings.language || 'ru',
      publish: (type: string, data: Record<string, unknown>) =>
        publishChunk(type as never, data),
      streamId,
      sessionId: session.id,
      // ID собственного tool-вызова — для вложенности вызовов
      // саб-агента под блоком `task` в родительском стриме.
      callId: tcId,
      toolRegistry: deps.toolRegistry,
      // Права вызова — снимок на момент подготовки вызова: грант
      // «Разрешить в сессии» из вызова N+1 не должен попасть в
      // контекст вызова N (как в последовательном цикле).
      // PROP-127 (этап T5): значение читается из снимка по ссылке —
      // грант обновляет снимок у вызовов, идущих после него.
      get permissionConfig() { return permissionRef.config; },
      // Журнал решений по правам (`scope:'permission'`) — тот же шов,
      // что у основного цикла: тул `task` отдаёт его менеджеру
      // ожиданий саб-агента (`onDecision`) и его permission-слою
      // (`rule`, режим `all`). Не задан — журнала у ребёнка нет.
      permissionAudit: deps.permissionAudit ?? undefined,
      // ADR-029/ADR-155 (аддендум B2): хранилище ожиданий подтверждения —
      // менеджер ожиданий саб-агента пишет туда durable-копию ask'а (ask
      // публикуется в сессию родителя, поэтому и запись живёт в её скоупе).
      // Без него ожидание ребёнка не переживает рестарт: резолверу начала
      // хода нечего перевзводить, и открытый вызов закрывался бы tombstone'ом.
      pendingApprovalRepository: deps.pendingApprovalRepository ?? undefined,
      // ADR-155 (аддендум B2) × ADR-029: «Разрешить в сессии» для
      // восстановленного ожидания — **тот же** шов, что у основного хода
      // (`grantSessionToolAllow`: пути, shell-паттерны по `trigger`,
      // fail-closed для `execute_shell` без виновника). Саб-агент передаёт
      // сессию ребёнка — правило пишется туда (и наследуется родителем через
      // `parentId` там же, внутри шва).
      grantRestoredSessionAllow: async (input: GrantRestoredSessionAllowInput) => {
        const target = await deps.sessionManager.getSession(input.sessionId);
        if (!target) throw new Error(`Session ${input.sessionId} not found`);
        await deps.grantRestoredSessionAllow(target, input.record);
      },
      // ADR-070 §2.9.1: доступность внешних программ (git/rg/sh) —
      // в permission-слой саб-агента (enforce `dependency`) и его
      // `[НЕДОСТУПНЫЕ ТУЛЫ]`.
      runtimeDeps: deps.runtimeDeps,
      // ADR-077: порт исполнения команд — тулы (shell/rg/git)
      // ходят в него вместо прямого `execFile`.
      // PROP-135 Ф4a: порт выбирает роутер по профилю сессии
      // (`session.settings.executorProfile`); без роутера —
      // instance-порт.
      // PROP-135 Ф4b-1: при `provider: http` роутер строит ключ
      // пула по области (`projectId`/`sessionId`) — без них пул
      // не адресуем (фоллбэк решает роутер).
      executionPort: deps.executionRouter.portFor({
        // PROP-135 Ф6a: профиль вычислен по binding'у хода
        // (сессия → агент → проект → дефолт), а не сырой
        // `session.settings.executorProfile`; allowlist проверен,
        // пустое значение — роутер возьмёт профиль по умолчанию.
        profile: executionProfileResolution.profile || undefined,
        projectId: session.projectId,
        sessionId: session.id,
        // PROP-135 Ф4b-2b-2a: per-project монтирование PVC — пул
        // получает только каталог проекта (или каталог worktree,
        // если сессия к нему привязана). Рабочий каталог вне
        // `workspacesRoot` (standalone с ручным выбором) даёт
        // `undefined` → provisioner монтирует том целиком.
        workspaceSubPath: resolveWorkspaceSubPath(
          deps.workspacesRoot,
          workingDir,
        ),
      }),
      // PROP-135 слайс 5a: роутер портов — тулам, которые выбирают
      // порт **по своему классу пула**, а не по профилю сессии
      // (`sandbox_exec` → класс `sandbox`). Без роутера такой тул
      // отказывает понятной ошибкой, а не уходит в inline.
      executionRouter: deps.executionRouter,
      // PROP-135 Ф6a: эффективный профиль исполнения хода (exec) —
      // его показывают тулы, читающие среду исполнения сессии
      // (`get_session_info`). Пусто — профилей нет (потолки
      // отклонили всех кандидатов).
      executionProfile: executionProfileResolution.profile || undefined,
      // PROP-135 (браузерный контур): эффективный браузерный
      // профиль хода — его прокидывает тул `browser_*` в
      // `portFor({class:'browser'})`. Не задан — роутер берёт
      // `execution.remote.browserProfile` (прежнее поведение).
      executionBrowserProfile: browserProfileResolution.profile || undefined,
      // Каталог браузерных профилей — саб-агент проверяет профиль
      // по нему до создания дочерней сессии (как `task` для exec).
      ...(deps.browserProfileCatalog
        ? { executionBrowserProfileCatalog: deps.browserProfileCatalog }
        : {}),
      // PROP-135 Ф6a: каталог профилей — тул `task` проверяет явный
      // `executor_profile` до создания дочерней сессии (существование
      // в `execution.remote.profiles`; allowlist проекта/агента — там же).
      ...(deps.executionProfileCatalog
        ? { executionProfileCatalog: deps.executionProfileCatalog }
        : {}),
      // Тот же subPath, что у порта сессии: песочный пул монтируется
      // в тот же каталог проекта/worktree (класс пула в ключ входит,
      // subPath — нет).
      executionWorkspaceSubPath: resolveWorkspaceSubPath(
        deps.workspacesRoot,
        workingDir,
      ),
      // ADR-075: гейт `workspace` наследуется саб-агентом —
      // его permission-слой не даёт обойти отсутствие рабочего каталога.
      workspaceReady,
      // Режим предъявления тулов `search`: тул `tool_search` считает
      // доступность тулов тем же `computeToolAvailability`, что и ход.
      sessionMode,
      planMode,
      planApproved,
      toolsDisabled: deps.toolsDisabled,
      toolsMaxLoaded: deps.toolsMaxLoaded,
      // ADR-071 §2.3: политики слоёв хода — `tool_search` в `available` ищет
      // только по доступным (недоступные не возвращаются и не загружаются).
      toolsPolicy: deps.toolsPolicy,
      mcpPolicy: deps.mcpPolicy,
      getSshMode: deps.getSshMode ?? undefined,
      shellPolicy: deps.getProtectedPaths() ?? undefined,
      protectedPaths: deps.getProtectedPaths() ?? undefined,
      protectedPathsEnabled: deps.getProtectedPathsEnabled(),
      // ADR-070: live-стоимость саб-агента тем же загрузчиком цен.
      modelPriceLoader: deps.modelPriceLoader ?? undefined,
      // ADR-071: калиброванный chars-per-token модели — бюджет
      // промпта саб-агента оценивается тем же ratio, что у родителя.
      loadTokenRatio: (model: string | undefined) => deps.loadTokenRatio(model),
      // ADR-102: aux-расход fork-summary — в аналитику дочерней сессии.
      analytics: deps.analytics ?? undefined,
    },
  };
}
