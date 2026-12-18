import type {
  EgressPolicy,
  EgressPolicyScope,
  WebhooksEgressPolicy,
  McpNetworkPolicy,
  McpServerToolSettings,
  PermissionRule,
  SkillsDisabledRequest,
  ToolsDisabledConfig,
  ToolsMode,
  ToolsPolicy,
  WorkspaceOutsideRootPolicy,
  ProxyConfig,
  ContextWindowPolicy,
  ContextDefaults,
  StickyNotesLimits,
  InstructionsLimits,
  SshMode,
  ExecutionRuntimeSettings,
  BudgetsConfig,
} from '@itphx/synth-shared';
import type {
  AuditRuntimeSettings,
  AuthRuntimeSettings,
  BackgroundRuntimeSettings,
  DecisionRuntimeSettings,
  DefaultModelPair,
  EventsRuntimeSettings,
  LlmGatewayRuntimeSettings,
  MetricsRuntimeSettings,
  PluginsRuntimeSettings,
  RecoveryRuntimeSettings,
  RuntimeSettings,
  SecurityRuntimeSettings,
  AttachmentsRuntimeSettings,
  TerminalRuntimeSettings,
  UpdatesRuntimeSettings,
} from '../runtime-settings.js';

/**
 * Порт runtime-настроек инстанса (реализация — `RuntimeSettingsStore`).
 *
 * Хранится один JSON-файл `{dataDir}/settings.json`; наружу — доменные
 * геттеры/сеттеры по разделам, а не generic-KV. Для будущего SQL-бэкенда
 * (`@future-backend`) секции ложатся в один ключ-значение стор с типизацией,
 * но домен продолжает работать через те же методы.
 */
export interface SettingsRepository {
  load(): Promise<RuntimeSettings>;

  getWorkspace(): Promise<string | undefined>;
  setWorkspace(workspace: string): Promise<void>;
  clearWorkspace(): Promise<void>;

  getMcpSettings(): Promise<Record<string, McpServerToolSettings>>;
  setMcpSettings(servers: Record<string, McpServerToolSettings>): Promise<void>;
  clearMcpSettings(): Promise<void>;

  getLlmGatewaySettings(): Promise<Partial<LlmGatewayRuntimeSettings>>;
  setLlmGatewaySettings(config: Partial<LlmGatewayRuntimeSettings>): Promise<void>;
  clearLlmGatewaySettings(): Promise<void>;

  getSecuritySettings(): Promise<Partial<SecurityRuntimeSettings>>;
  setSecuritySettings(config: Partial<SecurityRuntimeSettings>): Promise<void>;
  clearSecuritySettings(): Promise<void>;

  getToolsPolicy(): Promise<ToolsPolicy | undefined>;
  setToolsPolicy(policy: ToolsPolicy): Promise<void>;
  clearToolsPolicy(): Promise<void>;

  getToolsMode(): Promise<ToolsMode | undefined>;
  setToolsMode(mode: ToolsMode): Promise<void>;
  clearToolsMode(): Promise<void>;

  getToolsModeThreshold(): Promise<number | undefined>;
  setToolsModeThreshold(threshold: number): Promise<void>;
  clearToolsModeThreshold(): Promise<void>;

  getToolsMaxLoaded(): Promise<number | undefined>;
  setToolsMaxLoaded(maxLoaded: number): Promise<void>;
  clearToolsMaxLoaded(): Promise<void>;

  getMcpPolicy(): Promise<ToolsPolicy | undefined>;
  setMcpPolicy(policy: ToolsPolicy): Promise<void>;
  clearMcpPolicy(): Promise<void>;

  getToolsDisabled(): Promise<ToolsDisabledConfig | undefined>;
  setToolsDisabled(config: ToolsDisabledConfig): Promise<void>;
  clearToolsDisabled(): Promise<void>;

  getSkillsDisabled(): Promise<SkillsDisabledRequest | undefined>;
  setSkillsDisabled(config: SkillsDisabledRequest): Promise<void>;
  clearSkillsDisabled(): Promise<void>;

  getSkillsDisabledForNewProjects(): Promise<SkillsDisabledRequest | undefined>;
  setSkillsDisabledForNewProjects(config: SkillsDisabledRequest): Promise<void>;
  clearSkillsDisabledForNewProjects(): Promise<void>;

  getMigrationMarker(name: string): Promise<boolean>;
  setMigrationMarker(name: string): Promise<void>;

  getSkillsPolicy(): Promise<ToolsPolicy | undefined>;
  setSkillsPolicy(policy: ToolsPolicy): Promise<void>;
  clearSkillsPolicy(): Promise<void>;

  /**
   * ADR-126/ADR-069: runtime-override project-trust гейта (`skills.trustedProjectDirs`).
   * Применяется при старте (резолверы скиллов/команд/инструкций собираются на
   * старте) — `restartRequired: true` в API, инвариант 24.
   */
  getSkillsTrustedProjectDirs(): Promise<string[] | undefined>;
  setSkillsTrustedProjectDirs(dirs: string[]): Promise<void>;
  clearSkillsTrustedProjectDirs(): Promise<void>;

  getTokenRatio(model: string): Promise<number | undefined>;
  getTokenRatios(): Promise<Record<string, number>>;
  setTokenRatio(model: string, ratio: number): Promise<void>;

  getMcpNetworkPolicy(): Promise<McpNetworkPolicy | undefined>;
  setMcpNetworkPolicy(policy: McpNetworkPolicy): Promise<void>;
  clearMcpNetworkPolicy(): Promise<void>;

  /** Egress-политика встроенных инструментов / webhooks (runtime override). */
  getEgressPolicy(scope: EgressPolicyScope): Promise<EgressPolicy | WebhooksEgressPolicy | undefined>;
  setEgressPolicy(scope: EgressPolicyScope, policy: EgressPolicy | WebhooksEgressPolicy): Promise<void>;
  clearEgressPolicy(scope: EgressPolicyScope): Promise<void>;

  getDefaultAgent(): Promise<string | undefined>;
  setDefaultAgent(id: string): Promise<void>;
  clearDefaultAgent(): Promise<void>;

  /** Модель по умолчанию инстанса — явная пара provider+model (runtime override). */
  getDefaultModel(): Promise<DefaultModelPair | undefined>;
  setDefaultModel(pair: DefaultModelPair): Promise<void>;
  clearDefaultModel(): Promise<void>;

  getWorkspacePolicy(): Promise<WorkspaceOutsideRootPolicy | undefined>;
  setWorkspacePolicy(policy: WorkspaceOutsideRootPolicy): Promise<void>;
  clearWorkspacePolicy(): Promise<void>;

  getEvents(): Promise<Partial<EventsRuntimeSettings>>;
  setEvents(config: Partial<EventsRuntimeSettings>): Promise<void>;
  clearEvents(): Promise<void>;

  getDecision(): Promise<Partial<DecisionRuntimeSettings>>;
  setDecision(config: Partial<DecisionRuntimeSettings>): Promise<void>;
  clearDecision(): Promise<void>;

  /** ADR-094: runtime-настройки наблюдаемости (`metrics.enabled`). */
  getMetrics(): Promise<Partial<MetricsRuntimeSettings>>;
  setMetrics(config: Partial<MetricsRuntimeSettings>): Promise<void>;
  clearMetrics(): Promise<void>;

  /**
   * PROP-132: runtime-настройка мастер-выключателя терминалов
   * (`terminal.enabled`). Применяется сразу (`TerminalService.setEnabled`) —
   * `restartRequired: false` в API.
   */
  getTerminal(): Promise<Partial<TerminalRuntimeSettings>>;
  setTerminal(config: Partial<TerminalRuntimeSettings>): Promise<void>;
  clearTerminal(): Promise<void>;

  /**
   * Этап 1 roadmap 0.13 (блок 4): runtime-патч секции `background` (реестр
   * фоновых прогонов: мастер-выключатель, лимиты одновременных прогонов,
   * предел лога, срок хранения). Частичный набор полей; пустой объект —
   * «не задано». Применяется сразу (сервисы и pruner'ы читают резолвер на
   * каждый вызов/тик) — `restartRequired: false` в API.
   */
  getBackground(): Promise<Partial<BackgroundRuntimeSettings>>;
  setBackground(config: Partial<BackgroundRuntimeSettings>): Promise<void>;
  clearBackground(): Promise<void>;

  /**
   * ADR-149 (остаток п.2): runtime-патч секции `recovery` (бюджет
   * автовосстановления прерванных ходов: мастер-выключатель, попытки на ход,
   * детект crash-loop). Частичный набор полей (в т.ч. вложенный `crashLoop`);
   * пустой объект — «не задано». Применяется при **следующем** старте
   * процесса (бюджет читается один раз в boot-контуре) — `restartRequired: true`.
   */
  getRecovery(): Promise<Partial<RecoveryRuntimeSettings>>;
  setRecovery(config: Partial<RecoveryRuntimeSettings>): Promise<void>;
  clearRecovery(): Promise<void>;

  /**
   * Журнал решений по подтверждениям прав (`audit.permission`): режим
   * (`decisions`|`all`) и срок хранения записей. Применяется сразу (журнал и
   * retention-прунер читают резолвер) — `restartRequired: false` в API.
   */
  getAudit(): Promise<Partial<AuditRuntimeSettings>>;
  setAudit(config: Partial<AuditRuntimeSettings>): Promise<void>;
  clearAudit(): Promise<void>;

  /**
   * Правила подтверждений **по умолчанию** (`permission.rules`): база для
   * сессий без собственного `settings.permission`. Runtime **заменяет** карту
   * `config.permission.rules` целиком; `undefined` — не задано (действует
   * config), `{}` — валидное «правил нет». Применяется сразу (оркестратор
   * получает правила дефолтом при сборке хода) — `restartRequired: false`.
   * `askTimeoutMs` этой секцией не управляется.
   */
  getPermissionRules(): Promise<Record<string, PermissionRule> | undefined>;
  setPermissionRules(rules: Record<string, PermissionRule>): Promise<void>;
  clearPermission(): Promise<void>;

  /**
   * ADR-133: runtime-настройка автопроверки обновлений (`updates.check`).
   * Применяется сразу (планировщик перечитывает значение на каждом тике) —
   * `restartRequired: false` в API.
   */
  getUpdates(): Promise<Partial<UpdatesRuntimeSettings>>;
  setUpdates(config: Partial<UpdatesRuntimeSettings>): Promise<void>;
  clearUpdates(): Promise<void>;

  /**
   * ADR-090: runtime-настройки слоя плагинов (секция `plugins`).
   * Применяются при старте процесса (рантайм плагинов и хост собираются на
   * старте) — `restartRequired` в API, инвариант 24.
   */
  getPlugins(): Promise<Partial<PluginsRuntimeSettings>>;
  setPlugins(config: Partial<PluginsRuntimeSettings>): Promise<void>;
  clearPlugins(): Promise<void>;

  /** ADR-099: runtime-override секции `proxy` (без секретов). */
  getProxySettings(): Promise<Partial<ProxyConfig> | undefined>;
  setProxySettings(config: Partial<ProxyConfig>): Promise<void>;
  clearProxySettings(): Promise<void>;

  /**
   * ADR-115: runtime-настройки вложений сообщений (частичный патч секции
   * `attachments`). Применяются сразу (резолвер читается на каждый вызов) —
   * `restartRequired: false` в API.
   */
  getAttachments(): Promise<AttachmentsRuntimeSettings>;
  setAttachments(config: AttachmentsRuntimeSettings): Promise<void>;
  clearAttachments(): Promise<void>;

  /**
   * Политика ограничения контекстного окна (`context.windowPolicy`).
   * Применяется сразу (резолвер читается перед каждым LLM-вызовом) —
   * `restartRequired: false` в API.
   */
  getContextWindowPolicy(): Promise<ContextWindowPolicy | undefined>;
  setContextWindowPolicy(policy: ContextWindowPolicy): Promise<void>;
  clearContextWindowPolicy(): Promise<void>;
  /** Бюджет промпта саб-агента (`agents.subagentMaxInputTokens`; 0 — без лимита). */
  getSubagentMaxInputTokens(): Promise<number | undefined>;
  setSubagentMaxInputTokens(value: number): Promise<void>;
  clearSubagentMaxInputTokens(): Promise<void>;

  /**
   * Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`:
   * import/export/fork/merge; `0` — без лимита).
   * Применяется сразу (лимитер читает резолвер на каждый запрос) —
   * `restartRequired: false` в API.
   */
  getSessionOpsPerMinute(): Promise<number | undefined>;
  setSessionOpsPerMinute(value: number): Promise<void>;
  clearSessionOpsPerMinute(): Promise<void>;

  /**
   * ADR-157: runtime-секция `budgets` — лимиты на пользователя/проект по
   * стоимости и токенам. `undefined` — секция не задана (лимитов нет).
   *
   * Применяется **сразу** (`restartRequired: false`): оценщик читает правила на
   * каждое решение, кеш расхода — только на цифры (30 с).
   */
  getBudgets(): Promise<BudgetsConfig | undefined>;
  setBudgets(config: BudgetsConfig): Promise<void>;
  clearBudgets(): Promise<void>;

  /**
   * Runtime-секция `auth` (`auth.sessionMaxAgeMinutes` — TTL cookie-сессии, минуты).
   *
   * Применяется **сразу** (`restartRequired: false`): cookie выдаётся с текущим
   * TTL на каждый логин, а возраст уже выданных сессий проверяется по `iat`
   * против **текущего** значения (B1: сокращение TTL истекает их сразу, рост не
   * продлевает). Приоритет
   * эффективного значения — env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime >
   * config.yaml > 1440.
   */
  getAuth(): Promise<AuthRuntimeSettings | undefined>;
  setAuth(auth: AuthRuntimeSettings): Promise<void>;
  clearAuth(): Promise<void>;

  /**
   * Дефолты оптимизации контекста для **новых** сессий (`context.defaults`).
   * Применяются при создании сессии (резолвер читается менеджером) —
   * `restartRequired: false` в API; существующие сессии не меняются.
   */
  getContextDefaults(): Promise<Partial<ContextDefaults> | undefined>;
  setContextDefaults(defaults: Partial<ContextDefaults>): Promise<void>;
  clearContextDefaults(): Promise<void>;

  /**
   * Instance-wide лимиты заметок сессии (`context.stickyNotes`).
   * Применяются при каждой операции с заметкой (резолвер читается роутом) —
   * `restartRequired: false` в API; существующие заметки не обрезаются.
   */
  getStickyNotesLimits(): Promise<Partial<StickyNotesLimits> | undefined>;
  setStickyNotesLimits(limits: Partial<StickyNotesLimits>): Promise<void>;
  clearStickyNotesLimits(): Promise<void>;

  /**
   * Instance-wide лимиты проектных инструкций (`instructions`): кап merged-цепочки
   * `AGENTS.md` и кап lazy-подкаталогов. Применяются при каждой сборке блока
   * инструкций (резолвер читается на ход) — `restartRequired: false` в API.
   */
  getInstructionsLimits(): Promise<Partial<InstructionsLimits> | undefined>;
  setInstructionsLimits(limits: Partial<InstructionsLimits>): Promise<void>;
  clearInstructionsLimits(): Promise<void>;

  /**
   * PROP-124: режим работы инстанса с SSH-ключами (`ssh.mode`).
   * Применяется сразу (`restartRequired: false` в API); env-фиксация блокирует
   * запись из UI (409 `CONFLICT`).
   */
  getSshMode(): Promise<SshMode | undefined>;
  setSshMode(mode: SshMode): Promise<void>;
  clearSshMode(): Promise<void>;

  /**
   * ADR-135: runtime-каталог профилей исполнения и дефолты (`execution`).
   * Admin-owned секция (`/api/v2/settings/execution`); применяется при старте
   * процесса (`execution` — параметр запуска, инвариант 24 →
   * `restartRequired`).
   */
  getExecution(): Promise<ExecutionRuntimeSettings | undefined>;
  setExecution(execution: ExecutionRuntimeSettings): Promise<void>;
  clearExecution(): Promise<void>;
}
