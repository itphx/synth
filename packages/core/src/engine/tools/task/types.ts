/**
 * Типы тула `task` (запуск саб-агента) и общего цикла саб-агента.
 *
 * ADR-095 (шаг 5): вынесено из `task.ts` без изменения поведения.
 */
import type { SessionSettings, RouterConfig, PermissionConfig, SecurityConfig, WorkspaceOutsideRootPolicy, ProfileStore, ModelConfig, ProviderConfig as SharedProviderConfig, ModelCompatibility } from '@itphx/synth-shared';
import type { AgentRegistry } from '../../agents/registry.js';
import type { BaseProvider } from '../../../providers/base.js';
import type { ToolRegistry } from '../registry.js';
import type { SessionManager } from '../../../sessions/manager.js';
import type { EventBus } from '../../../events/bus.js';
import type { HookBus } from '../../hooks/hook-bus.js';
import type { RequestSessionService } from '../../events/request-session.js';
import type { ContextOptimizer } from '../../context/optimizer.js';
import type { ForceCompressionDeps } from '../../orchestrator/compression.js';
import type { ContextFileRepository } from '../../../storage/ports/context-file-repository.js';
import type { DictionaryRepository } from '../../../storage/ports/dictionary-repository.js';
import type { ExecutionEnvironmentKind } from '../../context/environment.js';
import type { ModelRouter } from '../../router/router.js';
import type { UsagePricing } from '../../../providers/usage.js';
import type { AnalyticsRecorder } from '../../../analytics/recorder.js';
import type { ShellPolicy } from '../../security/shell-guard.js';
import type { ProtectedPathsPolicy } from '../../security/protected-paths.js';
import type { RuntimeDeps } from '../runtime-deps.js';
import type { SkillRuntime, SkillScopeOptions } from '../../skills/types.js';
import type { ProjectStoreLike } from '../../../storage/project-store.js';
import type { SSHKeyRepository } from '../../../storage/ports/ssh-key-repository.js';
import type { ExecSecret } from '../../../execution/ports/index.js';
import type { ExecutionProfileCatalog } from '../../../execution/profile-binding.js';
import type { GitService } from '../../../git/git-service.js';
// Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю».
import type { QuestionService } from '../../question/service.js';
// Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
import type { BackgroundRunService } from '../../background/service.js';
// ADR-149: бюджет автовосстановления (тот же резолвер, что у boot-recovery).
import type { RecoveryBudgetConfig } from '../../../sessions/recovery.js';
// Doom-loop: мягкий/жёсткий режим защиты от зацикливания (`llm.doomLoop.mode`).
import type { DoomLoopMode } from '../../llm-error.js';
// ADR-111 §detach: реестр активных (блокирующих) прогонов сессии.
import type { ActiveRunRegistry } from '../../background/active-runs.js';
// ACL модели: проверка пары саб-агента тем же резолвером, что у движка/HTTP.
import type { ModelPairRef } from '../../../models/model-access.js';
// п.13: проектные ограничения LLM (`allowedAgents`) — тот же резолвер, что у хода.
import type { ProjectLlmConstraints } from '../../../models/project-llm.js';
import type { CancellationToken } from '../../../providers/base.js';
import type { PrepareRequestMedia } from '../../attachments/prepare.js';
import type { PermissionAuditSink } from '../../permission/permission-audit.js';
// ADR-029/ADR-155 (аддендум B2): durable-ожидания подтверждения прав.
import type { PendingApprovalRecord, PendingApprovalRepository } from '../../../storage/ports/pending-approval-repository.js';
import type { TodoInputItem } from '../todo.js';

/**
 * Пункт стартового списка задач дочерней сессии (`task.todos`, ADR-039).
 *
 * Контракт пункта — общий с `todo_add` (`todoAddItemSchema`): id сохраняется
 * (по нему родитель сверяет списки), `status`/`priority` добираются дефолтами
 * (`pending`/`medium`), `planItemId` — необязательная связь с пунктом плана.
 * Сериализуется в `session.todos` ребёнка как есть.
 */
export type TaskTodoSeed = TodoInputItem;

/**
 * Вход шва «Разрешить в сессии» для **восстановленного** ожидания
 * (ADR-155, аддендум B2).
 *
 * `sessionId` — сессия, в чьих правилах пишется грант (у саб-агента — сессия
 * **ребёнка**: правило покрывает его будущие вызовы, а наследование вверх по
 * `parentId` доводит его и родителю внутри самого шва).
 * `record` — durable-запись ожидания: из неё берутся тул, аргументы и `trigger`
 * (структурный «виновник» ask'а — без него shell-грант не выдаётся).
 */
export interface GrantRestoredSessionAllowInput {
  sessionId: string;
  record: PendingApprovalRecord;
}

/**
 * Шов гранта «Разрешить в сессии» после восстановления хода.
 *
 * Реализация — в оркестраторе (`grantSessionToolAllow`), ребёнок получает его
 * через `TaskExtra`: копия правил гранта в цикле саб-агента недопустима.
 */
export type GrantRestoredSessionAllow = (
  input: GrantRestoredSessionAllowInput,
) => Promise<void>;

export interface TaskExtra {
  provider: BaseProvider;
  agentRegistry: AgentRegistry;
  toolRegistry?: ToolRegistry;
  sessionManager?: SessionManager;
  /**
   * ADR-089: late-bound funnel создания дочерней сессии. Задан — «none»-режим
   * создаёт сессию через `request` (единые правила/аудит, `initiator:'agent'`),
   * иначе — прямой `createSession` (поведение прежнее). Fork-режимы контекста
   * всегда идут через `forkSession` (материализация копии истории).
   */
  getRequestSessionService?: () => RequestSessionService | undefined;
  eventBus?: EventBus;
  /** ADR-030: ядровая шина хуков — agent_spawned/agent_completed/agent_failed саб-агента. */
  hooks?: HookBus;
  contextOptimizer?: ContextOptimizer;
  /**
   * ADR-119: сохранение резюме при авто-компактификации **дочерней** сессии
   * (граница шага цикла саб-агента). Не задано — сжатие ребёнка пропускается
   * (fail-open): прогон идёт как раньше, страхует предохранитель
   * `agents.subagentMaxInputTokens`.
   */
  saveSummary?: ForceCompressionDeps['saveSummary'];
  parentSessionSettings?: SessionSettings;
  /** ADR-071 §2.1: активные MCP-серверы родительской сессии — скоуп тулов саб-агента. */
  mcpServers?: string[];
  modelRouter?: ModelRouter;
  routerConfig?: RouterConfig;
  /**
   * ADR-115: каталог моделей инстанса (`modelStore.list()`) — тот же загрузчик,
   * что у тула `list_models`. Задан — явная пара `task({provider, model})`
   * валидируется по каталогу (существует и не `enabled: false`), и отказ
   * `task.model_not_in_catalog` перечисляет доступные пары. Не задан —
   * поведение прежнее (валидация только через пул провайдеров роутера).
   */
  listModels?: () => Promise<ModelConfig[]>;
  /**
   * ACL модели: вернуть **запрещённую** пару (`undefined` — доступна) — проверка
   * идёт после `resolveSubagentProvider` (и явных `params.provider/model`) и
   * **до** создания дочерней сессии, чтобы не осталось «пустого» ребёнка.
   *
   * Принципал — **владелец** родительской сессии (тот же резолвер, что у приёма
   * промпта, WS-канала и шага подготовки хода): иначе `task` был бы обходом
   * ограничения — ребёнок создался бы, а ход упал уже в движке.
   * Не задан — проверки нет (поведение прежних версий, герметичные тесты).
   */
  canUseModel?: (pair: ModelPairRef) => Promise<ModelPairRef | undefined> | ModelPairRef | undefined;
  /**
   * п.13: ограничения проекта родителя (`project.llm` — нормализованный срез).
   *
   * `task` спрашивает из них `allowedAgents`: агент, исключённый из проекта,
   * не должен быть запущен саб-агентом — **до** создания ребёнка (иначе
   * осталась бы «пустая» сессия, а ход упал бы уже в движке). Резолвит
   * оркестратор тем же `resolveProjectConstraints`, что у хода и HTTP-границы;
   * не задано (нет проекта или он недоступен) — проверка не применяется.
   */
  projectLlmConstraints?: ProjectLlmConstraints;
  /**
   * Резервный резолв явной пары `task({provider, model})`: загрузчик конфига
   * провайдера из реестра инстанса (тот же, что у пула/оркестратора).
   *
   * Пул роутера спрашивается **первым**; если он вернул `null` (роутер
   * выключен, пары нет в пуле, пул скрыл ошибку создания провайдера),
   * провайдер собирается напрямую из реестра — иначе запрос на работающую
   * модель отвергался как «провайдер не настроен». Не задан — резервного пути
   * нет (поведение прежнее, причина отказа не диагностируется).
   */
  providerLoader?: (name: string) => SharedProviderConfig | null;
  /**
   * Резолвер совместимости `provider/model` по каталогу (слияние
   * `provider.compatibility` и `model.compatibility`) — тот же, что у пула
   * провайдеров и `getProvider` оркестратора. Нужен только резервному пути.
   */
  resolveModelCompatibility?: (providerName: string, modelName: string) => ModelCompatibility | undefined;
  /**
   * Окно контекста модели из каталога (`ModelConfig.contextWindow`) — fallback
   * для `provider.numCtx` в резервном пути (`toCoreProviderConfig`).
   *
   * Без него резервный провайдер ушёл бы без `num_ctx`, а локальный раннер
   * (Ollama) подставил бы свой дефолт (4096) — модель перезагружалась бы на
   * каждом вызове с другим окном. Не задан — окно не подставляется (поведение
   * прежних версий).
   */
  resolveContextWindow?: (modelName: string) => number;
  /**
   * Обёртка провайдера в `GatewayProvider` (ADR-036, инвариант 3): оркестратор
   * передаёт `wrapProviderWithGateway` (пул-вариант — без привязки к сессии).
   *
   * Нужна резервному пути: провайдер, собранный в обход пула, иначе пошёл бы
   * мимо guard/обфускации/аудита. Не задана — провайдер без обвязки (как в
   * пуле без фабрики).
   */
  wrapProviderWithGateway?: (provider: BaseProvider) => BaseProvider;
  contextConfig?: ContextFileRepository;
  /**
   * ADR-115: единственный шов доставки медиа перед вызовом провайдера.
   *
   * Цикл саб-агента собирает запрос сам (`requestMessages`), но правила
   * доставки (модальности модели, aux-модели семейств, сжатие, материализация
   * отброшенного) живут в одном месте — у того, кто знает настройки вложений
   * инстанса (оркестратор). Не задан — медиа не доставляется (текстовые
   * сообщения ведут себя как раньше).
   */
  prepareRequestMedia?: PrepareRequestMedia;
  /**
   * ADR-135/PROP-135: вид среды исполнения (`inline` / `remote-instance` /
   * `remote-project`). Саб-агент получает тот же системный блок
   * `[СРЕДА ИСПОЛНЕНИЯ]`, что и основная сессия (его промпт собирается не
   * композером, а напрямую). Не задан — блока нет.
   */
  environmentKind?: ExecutionEnvironmentKind;
  publish?: (type: string, data: Record<string, unknown>) => void;
  streamId?: string;
  sessionId?: string;
  /** ID собственного tool-вызова `task` — как parent_call_id для внутренних вызовов саб-агента. */
  callId?: string;
  callerAgentRole?: string;
  /** Permissions родительской сессии (ADR-029) — наследуются саб-агентом с deny-дополнениями. */
  permissionConfig?: PermissionConfig;
  /**
   * Шов журнала решений по правам (`scope:'permission'`) — тот же, что у
   * оркестратора (ADR-029, `engine/permission/permission-audit.ts`).
   *
   * Задан — решения по подтверждениям саб-агента (`onDecision` его менеджера
   * ожиданий) и автоматические решения по правилам его permission-слоя
   * (`outcome:'rule'`, только режим `all`) попадают в общий журнал
   * инстанса; запись идёт в **родительскую** сессию — туда же, куда
   * публикуются `permission.asked` ребёнка. Не задан — прежнее поведение
   * (журнала у саб-агента нет).
   */
  permissionAudit?: PermissionAuditSink;
  /**
   * ADR-029/ADR-155 (аддендум B2): хранилище ожиданий подтверждения — то же,
   * что у менеджера ожиданий оркестратора.
   *
   * Зачем саб-агенту: ask ребёнка публикуется в **сессию родителя** (там его
   * видит человек), и durable-копия ожидания должна попасть в то же хранилище.
   * Без него ожидание ребёнка не переживает рестарт: резолвер начала хода не
   * находит запись, и открытый вызов закрывается tombstone'ом вместо
   * доигрывания (для родителя этот класс дефекта закрыт — ADR-155 B2).
   *
   * Не задан — ожидания ребёнка живут только в памяти прогона (прежнее
   * поведение, восстановление после рестарта недоступно).
   */
  pendingApprovalRepository?: PendingApprovalRepository;
  /**
   * ADR-155 (аддендум B2) × ADR-029: «Разрешить в сессии» для **восстановленного**
   * ожидания (`once: false`) — шов оркестратора (`grantSessionToolAllow`:
   * пути тула, shell-паттерны по `trigger`, fail-closed для `execute_shell`
   * без виновника).
   *
   * Почему инъекция, а не своя реализация в ребёнке: правила гранта (включая
   * fail-closed для shell) живут в одном месте; копия в цикле саб-агента уже
   * расходилась бы с живым путём и с восстановлением у родителя.
   *
   * Не задан — грант не выдаётся (прогон вне оркестратора: тесты, плагины).
   */
  grantRestoredSessionAllow?: GrantRestoredSessionAllow;
  /**
   * Предохранитель по объёму промпта саб-агента (`agents.subagentMaxInputTokens`):
   * при превышении оценка бюджета завершает прогон детерминированным отчётом.
   * `0`/не задан — без ограничения.
   */
  subagentMaxInputTokens?: number | (() => number);
  /**
   * Лимит глубины вложенности саб-агентов (`agents.subagentDepth`):
   * глубина считается по цепочке `parentId` сессий (текущая — 0, родитель — 1, …).
   * При превышении тул `task` отказывает **до** создания дочерней сессии.
   * `0` — без ограничения; не задано — дефолт секции `agents`
   * (`DEFAULT_SUBAGENT_DEPTH`).
   */
  subagentDepth?: number;
  /**
   * ADR-070 §2.9.1: доступность внешних программ окружения (git/rg/sh) родителя.
   * Передаётся в permission-слой саб-агента (enforce `dependency`) и в секцию
   * `[НЕДОСТУПНЫЕ ТУЛЫ]` его системного промпта. Не задана — fail-open.
   */
  runtimeDeps?: RuntimeDeps;
  /**
   * ADR-075: задан ли рабочий каталог проекта у родителя. Передаётся в
   * permission-слой саб-агента — file/shell/git-тулы заблокированы с причиной
   * `workspace`, если у проекта нет рабочего каталога. `undefined` — fail-open.
   */
  workspaceReady?: boolean;
  /** Секция безопасности (защита от Indirect Prompt Injection) из config.yaml. */
  securityConfig?: SecurityConfig;
  /**
   * IPI: порт словарей для детекции инъекций в результатах тулов саб-агента
   * (та же категория `injection`, что у основного хода). Не задан — слой
   * фильтрации в цикле ребёнка не применяется (поведение прежнее, fail-open).
   */
  dictionaryStore?: DictionaryRepository;
  /** Язык сессии (для локализованных сообщений безопасности). */
  language?: string;
  /** Политика безопасности execute_shell (денлист путей/команд) родительской сессии. */
  shellPolicy?: ShellPolicy;
  /** Единая политика защищённых путей (СКВОЗНАЯ проверка файловых тулов) родительской сессии. */
  protectedPaths?: ProtectedPathsPolicy;
  /** Тумблер полного отключения защищённых путей (default true). */
  protectedPathsEnabled?: boolean;
  /**
   * Override retry-параметров саб-агента (по умолчанию 3 попытки, базовая лестница
   * 5/15/30 с). Паузу считает общий хелпер `retryDelayMs`: `Retry-After`
   * провайдера приоритетнее лестницы, для `rate_limit` — эскалация 5→15→45→120 с
   * (`delaysMs` в этом случае базой не работает).
   */
  retry?: SubagentRetryConfig;
  /**
   * Бюджет автовозобновления (ADR-149) — **тот же** источник, что у boot-recovery:
   * резолвер собирает композиционный корень (`server/app/deps.ts`,
   * `resolveRecoveryBudgetFrom`: env > runtime > config > дефолт).
   *
   * Задан — провал саб-агента с retryable-причиной после исчерпания ретраев
   * делает **одну** автоматическую попытку возобновления через общий путь
   * `runSubagentResume` (под бюджетом: `evaluateRecovery` + `recordRecoveryAttempt`).
   * **Не задан — авто-возобновление выключено** (fail-open на прежнее поведение:
   * ошибка родителю + кнопка «Продолжить» у человека).
   */
  getRecoveryBudget?: () => RecoveryBudgetConfig;
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`, config.yaml/env).
   *
   * Читается циклом саб-агента (`task/run-cycle.ts`): `soft` — сообщение
   * `tool.doom_loop` и продолжение прогона, `hard` — терминальная остановка с
   * причиной `internal`. Не задан — дефолт `soft` (`DEFAULT_DOOM_LOOP_MODE`).
   */
  doomLoopMode?: DoomLoopMode;
  /** ADR-070: цены моделей для live-стоимости саб-агента (как в оркестраторе). */
  modelPriceLoader?: (model: string) => UsagePricing | null;
  /** ADR-102: роллап аналитики для aux-вызовов под дочерней сессией (fork summary). */
  analytics?: AnalyticsRecorder;
  /** ADR-071: калиброванный chars-per-token модели (fallback — дефолт 4). */
  loadTokenRatio?: (model: string | undefined) => Promise<number | undefined> | number | undefined;
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`execution.remote`).
   *
   * Задан — явный `task.executor_profile` проверяется на существование в
   * каталоге **до** создания дочерней сессии (неизвестный профиль — отказ
   * `tool.args_error`). Не задан (inline/instance-пул — профилей нет) —
   * проверка существования пропускается, проверяются только потолки
   * проекта/агента.
   */
  executionProfileCatalog?: ExecutionProfileCatalog;
  /**
   * PROP-135 (браузерный контур): эффективный браузерный профиль хода
   * родителя — значение по умолчанию для прогона ребёнка (если каталог
   * неизвестен) и источник для `browser_*`-тулов.
   */
  executionBrowserProfile?: string;
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей — ребёнок
   * пересчитывает профиль по **своей** роли (агент → проект → дефолт).
   */
  executionBrowserProfileCatalog?: ExecutionProfileCatalog;
  /**
   * ADR-069 §7: уже резолвленные оркестратором проектные инструкции
   * (`[PROJECT INSTRUCTIONS] …`) — добавляются в конец базового промпта
   * саб-агента. Не резолвятся повторно в ребёнке.
   */
  projectInstructions?: string;
  /**
   * ADR-126 §5/§6.2: рантайм скиллов — каталог саб-агенту (binding родителя) и
   * тул `skill` (тот же объект уходит в ToolContext.extra).
   */
  skillRuntime?: SkillRuntime;
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю».
   *
   * Саб-агенту вопросы недоступны (permission `question: deny`,
   * `engine/permission/derive.ts`), но сервис в `extra` прокидывается —
   * чтобы дочерняя сессия, созданная тулой `task`, могла задавать вопрос
   * пользователю в своём ходе (если право будет выдано).
   */
  questionService?: QuestionService;
  /**
   * Этап 1 roadmap 0.13 (блок 4): реестр фоновых прогонов (PROP-096).
   *
   * Тул `task` с `background: true` регистрирует фонового саб-агента в
   * реестре (лимиты, запись, уведомление родителя). Не задан — фоновый
   * запуск недоступен (`task.background_disabled`).
   */
  backgroundService?: BackgroundRunService;
  /**
   * Этап 1 roadmap 0.13 (блок 4): фоновые прогоны разрешены инстансом
   * (`background.enabled`). `false` — тул `task` с `background: true`
   * отказывает (`task.background_disabled`). Не задан — разрешены.
   */
  backgroundEnabled?: boolean;
  /**
   * ADR-111 §detach: реестр **активных (блокирующих)** прогонов сессии.
   *
   * Пока прогон идёт в ходе модели, его хэндл лежит здесь —
   * `POST /sessions/:id/background` переводит такие прогоны в фон. Не задан —
   * detach недоступен (тул работает как обычный блокирующий прогон).
   */
  activeRuns?: ActiveRunRegistry;
  /**
   * Этап 1 roadmap 0.13 (блок 4): регистрация cancel-токена фонового прогона
   * в оркестраторе — чтобы `POST /sessions/<child>/abort` останавливал фонового
   * ребёнка (`orchestrator.cancel(streamId)`).
   */
  registerCancelToken?: (streamId: string, token: CancellationToken) => void;
  /** Снятие cancel-токена фонового прогона (по завершении прогона). */
  unregisterCancelToken?: (streamId: string) => void;
  /** ADR-126 §11: scope-гейты скиллов родительского контекста. */
  skillScope?: SkillScopeOptions;
  /**
   * ADR-075/ADR-076: проектные зависимости для тулов саб-агента (управление
   * проектом, workspace, реестр репозиториев, SSH-окружение сетевых git-тулов).
   * Обычный путь передаёт их целиком; resume-путь — из `SubagentResumeDeps`.
   * Контейнер гарантирует только чтение (`load`); в рантайме оркестратор передаёт
   * полный `ProjectStore`, а проектные тулы объявляют свой контракт сами.
   */
  projectStore?: ProjectStoreLike;
  /** Онбординг: хранилище профилей — тул `profile_update` у саб-агента. */
  profilesStore?: ProfileStore;
  workspacesRoot?: string;
  sshKeyStore?: SSHKeyRepository;
  /**
   * PROP-124 §2: сборка резолвера секретов вызова для указанной роли.
   *
   * Сабагент исполняет вызовы **от своего лица**: ключ, привязанный к роли
   * родителя (`agentIds` — ACL ключа), ему не выдаётся. Поэтому резолвер
   * сабагента собирается для роли **ребёнка** (см. `run-cycle.ts`).
   */
  sshSecretsFor?: (opts: { agentRole?: string; isPlan?: boolean }) => () => Promise<ExecSecret[]>;
  gitService?: GitService;
  /**
   * ADR-076: пределы git-тулов по классу операции (локальные изменяющие /
   * сетевые) — из конфига инстанца. Не заданы — дефолт тула.
   */
  gitLocalTimeoutMs?: number;
  gitNetworkTimeoutMs?: number;
  workspaceManaged?: boolean;
  getWorkspaceOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>;
}

export type ContextMode = 'none' | 'inherit' | 'summary' | 'last_n';

/** Параметры retry-цикла LLM-вызова саб-агента. */
export interface SubagentRetryConfig {
  /** Максимум попыток (включая первую). */
  maxRetries: number;
  /**
   * Базовая лестница задержек, мс (index = попытка - 1). Действует вне `rate_limit`:
   * для 429 приоритет имеют `Retry-After` провайдера и эскалация `retryDelayMs`.
   */
  delaysMs: number[];
  /**
   * Автовозобновление саб-агента после исчерпания ретраев (`true` по умолчанию).
   *
   * `false` — выключить одну автоматическую попытку возобновления (ошибка уходит
   * родителю как раньше, продолжает человек кнопкой «Продолжить»). Само
   * автовозобновление работает только когда задан резолвер бюджета
   * (`TaskExtra.getRecoveryBudget`).
   */
  autoResume?: boolean;
}
