/**
 * ADR-095 (шаг O8a): опции конструктора `ChatOrchestrator`.
 *
 * `OrchestratorOptions` — публичный тип фасада (`engine/orchestrator.ts`
 * реэкспортирует его без изменений). Объявление **составное**: 781 строка полей
 * в одном модуле не влезает в потолок 800 строк вместе с 63 импортами, поэтому
 * поля разложены по двум группам без изменения состава, порядка и doc-комментариев:
 *
 *   * `OrchestratorCoreOptions` (здесь) — инфраструктура, LLM, контекст, права,
 *     gateway, метрики, Authority;
 *   * `OrchestratorRuntimeOptions` (`./options-runtime.js`) — инструменты,
 *     исполнение, сервисы, субагенты, персистентность.
 *
 * Для потребителя это тот же тип: `extends` даёт ровно тот же набор полей.
 */
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import type { BudgetGate } from '../../budgets/types.js';
import type { EventBus } from '../../events/bus.js';
import type { GitService } from '../../git/git-service.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { ModelAccessHolder, ModelAccessPrincipal } from '../../models/model-access.js';
import type { ModelGroupAttemptsTracker, ModelGroupPairKey, ModelGroupResolution } from '../../models/model-groups.js';
import type { CachePolicy } from '../../providers/base.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { VaultSecretRefSources } from '../../security/vault-refs-collect.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { BlobStore } from '../../storage/ports/blob-store.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { SecretPatternRepository } from '../../storage/ports/secret-pattern-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { AuthorityGateHook, AuthorityShadowHook } from '../authority/hook.js';
import type { ContextBuilder } from '../context/builder.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { PromptBlockRegistry } from '../context/prompt-block-registry.js';
import type { AuditLogger, LlmFilterRegistry } from '../gateway/index.js';
import type { HookBus } from '../hooks/hook-bus.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import type { ProviderLoadRegistry } from '../llm/concurrency.js';
import type { McpManager } from '../mcp/manager.js';
import type { MemoryProviderSource } from '../memory/providers.js';
import type { MemoryContextEntry } from './phases/process-setup.js';
import type { ApprovalRegistry } from '../permission/approval.js';
import type { PermissionAuditSink } from '../permission/permission-audit.js';
import type { PendingApprovalRepository } from '../../storage/ports/pending-approval-repository.js';
import type { CommandPolicyProvider } from '../security/command-policy.js';
import type { CommandAuditLog } from '../security/command-audit.js';
import type { DiagnosticsDeps } from '../tools/instance-diagnostics.js';
import type { MaintenanceToolsDeps } from '../tools/instance-maintenance.js';
import type { SessionControlDeps } from '../tools/instance-sessions.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { AgentDefinition, AttachmentModality, AttachmentsConfig, ContextWindowPolicy, DecisionConfig, LLMGatewayConfig, McpNetworkPolicy, Message, ModelCompatibility, ModelConfig, PermissionConfig, PlanMode, ProfileStore, RouterConfig, SecurityConfig, Session, ProviderConfig as SharedProviderConfig, SshMode, WorkspaceOutsideRootPolicy } from '@itphx/synth-shared';
import type { AutoTitleConfig } from '@itphx/synth-shared/config';

import type { OrchestratorRuntimeOptions } from './options-runtime.js';
import type { ModelPricing } from './types.js';

export interface OrchestratorOptions extends OrchestratorCoreOptions, OrchestratorRuntimeOptions {}

/**
 * Ядро опций: инфраструктура, LLM, контекст, права, gateway, метрики, Authority.
 */
export interface OrchestratorCoreOptions {
  sessionManager: SessionManager;
  eventBus: EventBus;
  /**
   * ADR-030: ядровая шина хуков — эмиты жизненного цикла агента
   * (`pre/post_tool_use`, `permission_denied`, `plan_approved`, ...). Не задана —
   * хуки не выполняются, поведение оркестратора не меняется.
   */
  hooks?: HookBus;
  /**
   * ADR-102: сборщик суточных роллапов аналитики (`usage`/`decision`). Не задан —
   * запись не выполняется, поведение оркестратора не меняется.
   */
  analytics?: AnalyticsRecorder;
  /**
   * ADR-157: шов бюджета — граница шага (`checkStep`) и дельта-учёт расхода
   * (`recordStepUsage`). Не задан — лимитов нет, поведение не меняется.
   *
   * Проверка **не рвёт** ход: при превышении модель получает уведомление
   * «бюджет исчерпан, заверши работу», а после финала пишутся durable-причина
   * `budget_exhausted` и `status.queueStopped` (следующий ход не стартует без
   * человека). Жёсткий отказ новым запросам — на общем шве доставки
   * (`queue/processor.ts`), не здесь.
   */
  budgets?: Pick<BudgetGate, 'checkStep' | 'recordStepUsage'>;
  contextBuilder: ContextBuilder;
  providerLoader: (name: string) => SharedProviderConfig | null;
  contextOptimizer?: ContextOptimizer;
  contextConfig?: ContextFileRepository;
  modelPriceLoader?: (modelName: string) => ModelPricing | null;
  dataDir?: string;
  /**
   * Пакет «индивидуальные параметры провайдера»: глобальный дефолт числа
   * попыток хода (`llm.maxRetries` из конфига инстанса, env `SYNTH_LLM_MAX_RETRIES`).
   * Не задан — `LLM_MAX_ATTEMPTS` (прежнее поведение).
   */
  llmMaxRetries?: number;
  toolRegistry?: ToolRegistry;
  agentRegistry?: AgentRegistry;
  /**
   * Реестр агентов как порт хранения (`DocumentRepository<AgentDefinition>`) —
   * источник записей для тулов `synth_agent_*` (тот же, что у HTTP-роутов).
   * Не задан — write/read-тулы реестра вернут `agent.deps_unavailable`.
   */
  agentStore?: DocumentRepository<AgentDefinition>;
  /**
   * ADR-091/ADR-092: зависимости тулов обслуживания инстанса
   * (`synth_maintenance_status|doctor|audit`, `synth_backup_*`,
   * `synth_restore_*`, `synth_restart_request`) — каталог данных, мастер-ключ,
   * аудит-журнал обслуживания и backend хранения. Не заданы — тулы вернут
   * `maintenance.deps_unavailable`.
   */
  maintenance?: MaintenanceToolsDeps;
  /**
   * ADR-092: зависимости тулов сессий инстанса (`synth_sessions_active`,
   * `synth_session_stop`, `synth_session_resume`) — «Стоп» (`abortSessionTurn`),
   * возобновление сабагента/очереди и счётчики фоновой работы. Не заданы — тулы
   * вернут `session.tool.deps_unavailable`.
   */
  sessionControl?: SessionControlDeps;
  /**
   * Диагностика сессии из чата (только чтение): `synth_session_inspect`,
   * `synth_permission_journal`, `synth_session_pending`,
   * `synth_session_history` — порты журнала решений (`securityAudit`) и
   * ожиданий подтверждения (`pendingApprovals`) плюс база правил инстанса.
   * Не задана — тулы ответят `diagnostics.tool.deps_unavailable` (в
   * деградированном режиме порты не передаются — fail-closed).
   */
  diagnostics?: DiagnosticsDeps;
  mcpManager?: McpManager;
  /**
   * Workstream A1: клиент удалённого backend (гибрид) — read-only merge
   * проектов/сессий в инструментах. `null` — гибрид не подключён.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * Workstream A1: реестр MCP-серверов (порт `McpRegistryRepository`) — для
   * read-only тулов `synth_mcp_list`/`synth_mcp_test`. Не задан — тулы вернут
   * понятную ошибку зависимостей.
   */
  mcpRegistry?: McpRegistryRepository;
  /**
   * PROP-145 (шаг 2a): порт секретов vault — write-тулы `synth_mcp_add`/
   * `synth_mcp_update` проверяют право использовать секрет (`auth.kind:'secret'`).
   * Не задан — тулы вернут понятную ошибку зависимостей.
   */
  vaultSecrets?: VaultSecretRepository;
  /**
   * ADR-151: источники обратного индекса ссылок на записи vault для тулов
   * `synth_secret_refs`/`synth_secret_delete` — ровно те порты, что получает
   * HTTP-фабрика `createSecretsRoutes` (реестр MCP, SSH-ключи, подписки
   * webhooks, конфиги провайдеров, метаданные сессий). Не заданы — тул видит
   * только ссылки по конвенции имени и `session`-ссылки из того, что есть
   * (fail-closed по удалению: ошибка источника — отказ тула).
   */
  secretRefs?: VaultSecretRefSources;
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) для шва
   * `canUseSecret` — используется кэшем значений обфускации и write-тулами
   * MCP (то же правило, что у HTTP-границы). Не задан/слой выключен —
   * решение остаётся базовым.
   */
  secretAuthority?: SecretUseAuthorityGate;
  /**
   * PROP-145 (фаза 4b): порт журнала security-политик — авто-захват пишет в него
   * создание авто-секрета (`scope:'vault'`, `action:'create'`, `actor:'system:obfuscation'`).
   *
   * Не задан (или деградированный режим хранения) — авто-секреты создаются без
   * записи в журнал (поведение слоя обфускации не меняется, но атрибуция
   * теряется — в проде точка сборки передаёт порт).
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * Workstream A1: эффективная сетевая политика MCP (ADR-071 §2.3.1) — читается
   * на каждый вызов (runtime-настройка), без копирования в снимок.
   */
  getMcpNetworkPolicy?: () => Promise<McpNetworkPolicy | undefined>;
  /**
   * Workstream A1: снимок метаданных инстанса для `synth_info` (без секретов).
   * Не задан — поля инстанса в ответе будут `null`.
   */
  instanceMeta?: InstanceRuntimeMeta;
  routerConfig?: RouterConfig;
  /**
   * ADR-084: конфигурация decision-слоя (config.yaml `decision`). Не задана/
   * `enabled:false` — decision-уровень микро-каскада выключен.
   * Runtime-обновление — `setDecisionConfig` (Ф5).
   */
  decisionConfig?: DecisionConfig;
  projectStore?: ProjectStoreLike;
  /**
   * Онбординг: хранилище профилей для тула `profile_update` (сохранение ответов
   * интервью, завершение онбординга). Не задано — тул вернёт
   * `profile.deps_unavailable`.
   */
  profilesStore?: ProfileStore;
  /**
   * ADR-076 §T6: хранилище SSH-ключей для сетевых git-тулов (`git_push`/`git_pull`).
   * Не задано — создаётся лениво из `dataDir` (+ env); без `dataDir` — git
   * использует ambient ssh (реестр/ключи недоступны).
   */
  sshKeyStore?: SSHKeyRepository;
  /**
   * ADR-115/ADR-116: blob-порт для гидратации вложений сообщений (blob → base64
   * перед LLM-вызовом). Продакшн передаёт `StorageContext.blobs`; не задан —
   * фоллбэк по `dataDir` (тесты/прямое конструирование, см.
   * `_getAttachmentHydrateDeps`).
   */
  blobs?: BlobStore;
  /**
   * ADR-115: модальности модели из её конфига (`ModelConfig.modalities`).
   *
   * Резолвер задаётся точкой сборки (по `modelCache`): конфиг модели —
   * единственный источник истины (каталог провайдера при синхронизации либо
   * ручной override); справочника модальностей в ядре нет.
   * Не задан или вернул `undefined` — модальности неизвестны, гидратация
   * вложений их **не** фильтрует (решение 2026-10-27).
   */
  resolveModelModalities?: (providerName: string, modelId: string) => AttachmentModality[] | undefined;
  /**
   * Совместимость протокола по каталогу: слияние `provider.compatibility` и
   * `model.compatibility` (включая shorthand `requiresReasoning`).
   * `undefined` — явных значений нет, работают эвристики провайдера
   * (deepseek/mistral/Ollama). Резолвер задаёт точка сборки по кешам.
   */
  resolveModelCompatibility?: (providerName: string, modelId: string) => ModelCompatibility | undefined;
  /**
   * Окно контекста модели из каталога (`ModelConfig.contextWindow`) — fallback
   * для `provider.numCtx` в тех путях, что собирают провайдера мимо пула
   * (`task`-резерв, aux-модели вложений). Нужен, чтобы `num_ctx` не расходился
   * между вызовами: локальный раннер перезагружает модель при смене окна.
   * `0`/`undefined` — неизвестно.
   */
  resolveContextWindow?: (modelId: string) => number;
  /**
   * Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`).
   * `undefined`/`0` — неизвестен: резолв идёт по сессии/конфигу/дефолту.
   */
  resolveModelMaxOutputTokens?: (providerName: string, modelId: string) => number | undefined;
  /**
   * Доступность провайдера по каталогу (`disabled` — отключён администратором).
   * Используется подготовкой хода, чтобы вернуть понятную ошибку
   * `provider_disabled` вместо `provider_not_found`.
   */
  providerAvailability?: (name: string) => 'ok' | 'missing' | 'disabled';
  /**
   * Включена ли модель по каталогу (`false` — отключена). `undefined` —
   * записи нет/неизвестно, не блокируем.
   */
  resolveModelEnabled?: (providerName: string, modelId: string) => boolean | undefined;
  /**
   * ACL модели: запись каталога по паре (`ModelConfig.access`) — тот же
   * резолвер, что у HTTP-приёма, WS-канала и списка каталога. Не задан —
   * проверки доступа нет (поведение прежних версий, герметичные тесты).
   *
   * Проверка стоит в подготовке хода **после** финального выбора пары и до
   * первого LLM-вызова — поэтому покрывает все пути исполнения (ход,
   * cron/таймеры, фон, steering, `task`).
   */
  resolveModelAccess?: (providerName: string, modelId: string) => ModelAccessHolder | null | undefined;
  /**
   * Принципал владельца сессии для ACL (`resolveSessionModelAccessPrincipal`).
   * `null` — владельца нет, не блокируем. Не задан — принципал не выводится
   * (ACL считается выполненным: `canUseModel` без принципала разрешает).
   *
   * `message` — сообщение хода: его принципал (ADR-140 Ф2) несёт снимок
   * ролей/групп человека на момент приёма ввода — без него движок потерял бы
   * группы и отказывал бы обычному ходу владельца ограничения «только по группам».
   */
  resolveModelAccessPrincipal?: (
    session: Session,
    message?: Message,
  ) => Promise<ModelAccessPrincipal | null | undefined> | ModelAccessPrincipal | null | undefined;
  /**
   * Провайдеры каталога, у которых есть модель с таким именем (`ModelConfig.name`)
   * — резолв половины пары агента «модель без провайдера». Пара агента
   * авторитетна: недостающая половина берётся из каталога, а не из сессии.
   * Не задан — пара не резолвится (отказ `agent_model_unknown`).
   */
  resolveModelProviders?: (modelName: string) => string[];
  /**
   * ADR-156: резолв варианта модель-группы (балансира) — `settings.modelGroup`
   * выбран в сессии. Вызывается на границе хода (до первого LLM-вызова) один
   * раз: выбранная пара фиксируется в `settings.provider`/`model`, поэтому в
   * историю, счётчики и события идёт фактическая пара.
   *
   * Не задан — группы не разрешаются (поведение потребителей без реестра групп).
   *
   * `exclude` — пары, уже опробованные в текущем ходу: повтор шага идёт
   * следующим живым вариантом (failover), а не в тот же лимит.
   */
  resolveModelGroupVariant?: (
    args: { groupId: string; session: Session; exclude?: readonly ModelGroupPairKey[] },
  ) => Promise<ModelGroupResolution> | ModelGroupResolution;
  /**
   * `llm.maxTokens` — лимит вывода по умолчанию для новых сессий и моделей
   * без `maxOutputTokens`. Не задан — `DEFAULT_MAX_OUTPUT_TOKENS`.
   */
  defaultMaxOutputTokens?: number;
  /**
   * ADR-115: live-конфиг вложений (`attachments.*`, runtime-настройки поверх
   * config). Читается **на каждый ход** — изменение `workspaceFallback`
   * применяется без рестарта.
   *
   * `workspaceFallback: false` — отброшенное вложение **не** сохраняется в
   * `<workspace>/attachments/`: в блоке `[ATTACHMENTS NOT DELIVERED]` остаётся
   * только причина, без `path`. Не задан (или `true`) — материализация включена
   * (поведение по умолчанию).
   */
  attachmentsConfig?: () => AttachmentsConfig;
  /**
   * Политика ограничения контекстного окна (`context.windowPolicy`,
   * `off` | `warn` | `enforce`). Live-getter: читается **перед каждым**
   * LLM-вызовом основного цикла (изменение в админке применяется без
   * рестарта). Не задан — `warn` (сервер только предупреждает).
   *
   * `enforce` блокирует вызов, если оценка промпта не влезает в окно модели
   * за вычетом резерва на вывод; окно неизвестно (`0`) — блокировки нет.
   */
  contextWindowPolicy?: () => ContextWindowPolicy;
  /**
   * ADR-115: каталог моделей инстанса для агента (тул `list_models`).
   *
   * Отдаёт все модели инстанса (`ModelConfig` из каталога провайдеров/ручных
   * override) — тул фильтрует их по модальности/провайдеру и показывает
   * назначения `attachments.modalityModels`. Не задан — тул недоступен
   * (`models.list.deps_unavailable`): дампа каталога «из ниоткуда» нет.
   */
  listModels?: () => Promise<ModelConfig[]>;
  /**
   * ADR-034/ADR-035: порт словарей классификации (микро-слой, threat-scan,
   * проектные инструкции). Продакшн передаёт `StorageContext.dictionaries`;
   * не задан — собирается из `dataDir` для прямого конструирования (тесты),
   * TODO(ADR-096): убрать фоллбэк, брать обязательным портом.
   */
  dictionaryStore?: DictionaryRepository;
  defaultWorkingDir?: string;
  /**
   * Корень каталога workspaces: `join(dataDir, 'workspaces')` по умолчанию
   * (аналог resolveWorkspacesRoot). Относительные `project.workspace` резолвятся
   * относительно этого корня (ADR-014).
   */
  workspacesRoot?: string;
  /**
   * ADR-075/ADR-076: git-сервис для тулов управления репозиториями проекта.
   * Не задан — создаётся лениво из `workspacesRoot`.
   */
  gitService?: GitService;
  /**
   * ADR-076: таймауты сетевых git-операций (`git.cloneTimeoutMs`/
   * `git.fetchTimeoutMs`) для git-сервиса по умолчанию. Не заданы — дефолт
   * сервиса (5 минут); `0` — без таймаута. `gitService` приоритетнее.
   */
  gitCloneTimeoutMs?: number;
  gitFetchTimeoutMs?: number;
  /**
   * Предел локальных изменяющих git-операций тулов (`git_commit`/`git_checkout`/
   * `git_stash`), мс. Не задан — дефолт тула (2 минуты); `0` — без таймаута.
   */
  gitLocalTimeoutMs?: number;
  /**
   * Предел сетевых git-операций тулов (`git_push`/`git_pull`), мс. Не задан —
   * дефолт тула (5 минут); `0` — без таймаута.
   */
  gitNetworkTimeoutMs?: number;
  /**
   * Общий предел вывода инструментов (`tools.outputMaxLines`/
   * `tools.outputMaxBytes`): результат тула длиннее лимита усекается с
   * пояснением «показано N из M строк». Не задан — дефолт секции `tools`
   * (2000 строк / 51200 байт).
   */
  toolOutputLimits?: { maxLines: number; maxBytes: number };
  /**
   * ADR-075: managed-режим проекта (backend): включает строгую проверку явного
   * workspace (deny вне root) в тулах проекта.
   */
  workspaceManaged?: boolean;
  /**
   * ADR-075: политика абсолютного workspace вне `workspacesRoot` для тулов проекта.
   * Не задана — `confirm`.
   */
  getWorkspaceOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>;
  /** Глобальная секция permission из config.yaml (ADR-029). */
  permissionConfig?: PermissionConfig;
  /**
   * PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`) — live-геттер.
   *
   * `tools` (дефолт) — ключ в окружение команд не попадает; `agent` — ключи
   * роли агента выдаются вызову `execute_shell` (эфемерный `ssh-agent`).
   * Геттер, а не значение: runtime-настройка (`/api/v2/settings/ssh`)
   * применяется без рестарта.
   *
   * Не задан — режим `tools` (fail-closed): секреты в вызовы не выдаются.
   */
  getSshMode?: () => SshMode;
  /** Строгость цикла Plan→Build по умолчанию из config.yaml session.planMode (ADR-028). */
  defaultPlanMode?: PlanMode;
  /**
   * Секция `session.autoTitle` из config.yaml — авто-именование сессии
   * (генерация заголовка по первому сообщению/диалогу). Не задана — дефолты
   * схемы (включено, отсрочка на приветствии, 2 попытки).
   */
  autoTitle?: AutoTitleConfig;
  /** Секция безопасности (защита от Indirect Prompt Injection). */
  securityConfig?: SecurityConfig;
  /**
   * PROP-136 (слайс 136a): append-only журнал **исполнений** команд
   * (`execute_shell`/`sandbox_exec`).
   *
   * Задан — на каждый запуск пишутся две записи (`started` до запуска,
   * `finished` после) с обезличенной командой. Сбой записи `started`
   * **блокирует** исполнение команды (журнал включён — наблюдаемость
   * обязательна); сбой `finished` — только warning (команда уже выполнена).
   *
   * Не задан (или журнал выключен в конфиге) — поведение прежнее.
   */
  commandAudit?: CommandAuditLog;
  /**
   * PROP-136b (слайс 136b-2a): **зеркальный** внешний чекер команд
   * (`security.commandPolicy`). Задан — в точке исполнения `execute_shell`/
   * `sandbox_exec` (до аудита `started` и до запуска) спрашивается вердикт:
   * `deny` → tool-результат с ошибкой, команда **не** исполняется; `allow` →
   * исполнение продолжается. Вердикт попадает в журнал исполнений
   * (`decidedBy: 'policy'`, `provider`).
   *
   * Не задан — поведение прежнее (`decidedBy: 'permission'`). Принуждение
   * остаётся на исполнителе (там проверка до `spawn`), здесь — ранний отказ/UX.
   */
  commandPolicy?: CommandPolicyProvider;
  /** LLM Gateway (ADR-036): глобальный тумблер и конфиг. Выключен по умолчанию. */
  gatewayConfig?: LLMGatewayConfig;
  /** Путь к JSONL полного лога запросов/ответов LLM ({dataDir}/audit/llm-payloads.jsonl). */
  gatewayPayloadLogPath?: string;
  /** Аудит LLM Gateway — если создаётся снаружи (backend/runner). Иначе создаётся внутри. */
  gatewayAuditLogger?: AuditLogger;
  /** Хранилище кастомных regex-паттернов детекции секретов (override ?? дефолт). */
  gatewayPatternStore?: SecretPatternRepository;
  /**
   * ADR-090: **мутабельный** реестр фильтров LLM-вызовов.
   * Единый экземпляр на инстанс: через него `GatewayProvider` (все точки:
   * ход сессии, пул, decision, суммаризация) видит фильтры, а фасад плагинов
   * (`PluginHost`, часть 2) регистрирует/снимает их при активации/деактивации.
   *
   * Не задан — реестр создаётся здесь пустым (`getLlmFilters()`); пустой реестр
   * поведения не меняет (ADR-090: без фильтров — прежний ход вызова).
   */
  llmFilters?: LlmFilterRegistry;
  /**
   * ADR-090: бюджет времени на один вызов фильтра по
   * умолчанию, мс (`plugins.llmFilterTimeoutMs`). Действует, если фильтр не
   * задал свой `timeoutMs`. Применяется только к реестру, созданному здесь.
   */
  llmFilterTimeoutMs?: number;
  /**
   * ADR-090: бюджет символов **на блок** системного
   * промпта от плагина (`plugins.promptBlockMaxChars`, дефолт 4 000).
   *
   * Ранее ключ конфигурации не доходил до композера — бюджет всегда оставался
   * дефолтным (долги Д3). Живое изменение — `setPromptBlockMaxChars`.
   */
  promptBlockMaxChars?: number;
  /**
   * ADR-090: реестр провайдеров блоков системного
   * промпта — **тот же** экземпляр, в который регистрирует вклады фасад
   * плагинов (`PluginRuntime`/`PluginHost`).
   *
   * Не задан — композер создаёт собственный пустой реестр: блоки плагинов в
   * промпт сессии не попадут (прежнее поведение), вклады плагинов уйдут в
   * другой экземпляр. Поэтому composition root обязан передать сюда общий
   * реестр (`server/app/deps.ts`, `backend/app/deps.ts`).
   */
  promptBlocks?: PromptBlockRegistry;
  /**
   * ADR-094: реестр метрик — LLM-вызовы учитываются и при выключенном gateway
   * (`synth_llm_requests_total`/`..._duration_seconds`/`..._tokens_total`).
   */
  metrics?: MetricsRegistry;
  /**
   * Планировщик обращений к провайдерам (п.9): реестр загрузки «физических»
   * моделей (`provider:model:numCtx`). Один экземпляр на процесс — создаётся в
   * точке сборки (`server/app/deps.ts`, `backend/app/deps.ts`) и передаётся сюда;
   * отсюда — во все швы создания `GatewayProvider` (шов вызова).
   *
   * Не задан — ограничения одновременности нет (прежнее поведение); в тестах
   * стаб приходит именно так.
   */
  loadRegistry?: ProviderLoadRegistry;
  /**
   * ADR-156: окно здоровья вариантов модель-групп (in-memory, на процесс).
   * Оркестратор только пишет исходы через шов создания `GatewayProvider`
   * (`onCallOutcome`); решение о деградации принимает резолвер группы.
   * Не задано — деградация не отслеживается (поведение прежних версий).
   */
  modelGroupHealth?: { record(provider: string, model: string, outcome: 'ok' | 'fail'): void };
  /**
   * ADR-156: реестр опробованных в ходу вариантов модель-группы — топливо для
   * failover на повторе шага (in-memory, на процесс; один экземпляр создаётся
   * в `deps` рядом с окном здоровья). Не задан — failover не работает (каждый
   * повтор резолвит вариант заново, поведение прежних версий).
   */
  modelGroupAttempts?: ModelGroupAttemptsTracker;
  /**
   * ADR-107: телеметрия блоков памяти, ушедших в промпт хода (метрики
   * `synth_memory_context_injected_total`/`synth_memory_context_chars`).
   *
   * Не задана — телеметрия не ведётся; ошибка колбэка не влияет на ход.
   */
  onMemoryContext?: (entries: readonly MemoryContextEntry[]) => void;
  /**
   * ADR-160: источник активных провайдеров памяти (`PluginHost` —
   * `listActivations()`). Не задан — реестр пуст (провайдеров памяти нет).
   *
   * Политика проекта (`resolveMemoryProvider`) и фильтрация блоков/тулов по
   * выбранному провайдеру читают именно этот реестр.
   */
  memoryProviders?: MemoryProviderSource;
  /**
   * ADR-160: инстансный дефолт провайдера памяти
   * (`plugins.memory.defaultProvider`). Пусто — дефолта нет (памяти нет,
   * если в проекте провайдер не выбран).
   */
  memoryDefaultProvider?: string;
  /**
   * ADR-106 Ф1: шов shadow-наблюдения Authority-слоя. Задан — решения
   * permission-слоя дополнительно считаются моделью «действие × цель» и
   * пишутся в журнал решений; **решение прав не меняется**.
   *
   * @deprecated ADR-106 Ф2: используйте `authorityGate` — он же считает
   *   решение, ведёт журнал и (в enforced-режиме) **применяет** решение.
   */
  authorityShadow?: AuthorityShadowHook;
  /**
   * ADR-106 Ф2: шов решения Authority-слоя (guard).
   *
   * Задан — решения permission-слоя считаются моделью «действие × цель» и
   * пишутся в журнал решений. При `authority.enabled` **без**
   * `authority.shadow` решение **применяется**: `deny`/`ask` сужают решение
   * permission-слоя, а потолок сессии не снимается режимом `yolo`.
   */
  authorityGate?: AuthorityGateHook;
  /**
   * ADR-106 Ф3: реестр подтверждений. Задан — запросы подтверждения
   * **привязываются** к `(принципал, ход, действие, цель, отпечаток)`: ответ
   * принимает только носитель покрывающего гранта, повторный ответ — отказ.
   *
   * Не задан — поведение прежнее (слой Authority выключен или shadow).
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * ADR-029: **отдельное хранилище ожиданий подтверждения** (ADR-096).
   *
   * Порт из `StorageContext.pendingApprovals`: персистентная копия ожидания,
   * переживающая рестарт инстанса (живой реестр — в памяти процесса).
   *
   * Не документ сессии: запись в документ — полная замена истории, а
   * результаты параллельных тулов пишутся точечно (`appendMessage`,
   * ADR-118 §4) → полная запись затирала бы их (гонка lost update).
   *
   * Не задан — ожидания живут только в памяти процесса (поведение до
   * ADR-029): переживать рестарт они не будут.
   */
  pendingApprovalRepository?: PendingApprovalRepository;
  /**
   * Журнал **решений по подтверждениям прав** (`scope:'permission'`
   * security-аудита).
   *
   * Шов исполнения собирается в точке сборки (`createPermissionAuditSink`) и
   * передаётся сюда и в менеджер ожиданий: решение по подтверждению пишет он
   * (`onDecision`), автоматические решения по правилам — цикл хода
   * (`sink.rule`, только в режиме `all`). Не задан — журнала решений нет
   * (деградированный инстанс/тесты).
   */
  permissionAudit?: PermissionAuditSink;
  /** ADR-070 §2.2: политика prompt-cache (config llm.cache). Дефолт — auto. */
  cachePolicy?: CachePolicy;
}
