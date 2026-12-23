/**
 * ADR-095 (шаг 6b-1): подготовка запроса `_processMessage` — выбор провайдера
 * через роутер, MCP-скоуп сессии, синхронизация durable state-сообщений,
 * сборка системного промпта Composer'ом (ADR-070), выборка инструментов и
 * регистрация cancel-токена хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: порядок
 * side-effect'ов, условия, тексты и события сохранены дословно. Внутренние
 * `this._X` заменены явными зависимостями (`ProcessSetupDeps`); наружу
 * возвращается состояние (`ProcessSetupState`) либо ранний результат хода
 * (провайдер не найден — тот же путь `_handleLlmFailure`).
 */
import type {
  AgentDefinition,
  Message,
  PermissionConfig,
  PlanMode,
  Project,
  PromptMemoryMeta,
  PromptMeta,
  ReasoningLevel,
  Session,
  SessionMode,
  ToolForLLM,
  ToolsMode,
  ToolsPolicy,
} from '@itphx/synth-shared';
import { MessageRole, PLUGIN_PROMPT_BLOCK_KEY_PREFIX, pluginToolFullName } from '@itphx/synth-shared';
import type { BaseProvider, CachePolicy, CancellationToken, LLMMessage, SystemPromptPayload } from '../../../providers/base.js';
import type { DebugCollector } from '../../../debug.js';
import type { SessionManager } from '../../../sessions/manager.js';
import type { EventBus } from '../../../events/bus.js';
import type { McpManager } from '../../mcp/manager.js';
import type { McpScopeDecision } from '../../mcp/scope.js';
import type { ToolRegistry } from '../../tools/registry.js';
import type { ContextOptimizer } from '../../context/optimizer.js';
import type { ContextFileRepository } from '../../../storage/ports/context-file-repository.js';
import type { ComposerContext, ComposerInstructions, ComposerMcpServer, ComposerToolsCatalog, SystemPromptComposer } from '../../context/composer.js';
import type { PromptBlock } from '../../context/prompt-blocks.js';
import { MemoryProviderRegistry } from '../../memory/providers.js';
import { resolveMemoryProvider } from '../../memory/policy.js';
import type { InstructionsFileInfo } from '../../context/instructions.js';
import type { UnavailableTool } from '../../context/state-messages.js';
import type { ComposerSkillsCatalog } from '../../skills/catalog.js';
import type { LazyInstructionsLoader } from '../../context/lazy-instructions.js';
import type { InstructionsUsageRegistry } from '../../context/instructions-usage.js';
import type { RoutingDecision } from '../../router/router.js';
import { agentModelPairFailureText } from '../routing.js';
import {
  applyAgentModelPolicy,
  assignAgentModelSettings,
  sameAgentModelFields,
} from '../../agents/agent-model-policy.js';
import { resolveAgentRoleAlias } from '../../agents/migrations.js';
import type {
  AgentModelPairInput,
  AgentModelPairResolution,
  ProviderOverrides,
  RouteProviderOptions,
  RouteProviderResult,
} from '../routing.js';
import type { RouteProviderGroupFailure } from '../routing.js';
import type { LlmFailureContext } from '../errors.js';
// ACL модели: тот же резолвер доступа, что у приёма промпта и WS-канала.
import { canUseModel, type ModelAccessHolder, type ModelAccessPrincipal } from '../../../models/model-access.js';
// п.13: проектные ограничения LLM (allowlist модели/агента) — тот же резолвер,
// что у HTTP-границы сессий и фильтров каталога.
import {
  isModelAllowedInProject,
  projectDefaultModelIfAllowed,
  resolveProjectConstraints,
} from '../../../models/project-llm.js';
import { applyStateMessageSync, syncStateMessages } from '../../context/state-messages.js';
import { suppressDisabledTurns } from '../../context/disabled-turns.js';
import { agentKeyOf, buildPromptState, computeExpected, isBlockChanged, isPrefixUnchanged, type PromptStateReason } from '../../context/prompt-state.js';
import { sessionMessagesToLlm, resolveTurnQuery } from '../prompt-info.js';
import { resolveHistoryNormalization } from '../history-normalize.js';
import { DEFAULT_CHARS_PER_TOKEN } from '../../context/token-ratio.js';
import { t as sm } from '../../system-messages.js';
import { info, warning } from '../../../logger.js';
// ADR-155 (аддендум): открытые tool-вызовы закрываются **в начале хода** —
// здесь уже есть таймауты инструментов, живой `abortSignal` и permission-слой
// (в boot переисполнение заблокировало бы старт инстанса).
import { findOpenToolCallsInHistory } from '../turn-repair.js';
import type { RepairOpenCallsResult } from '../turn-repair-replay.js';

/** Результат фаз `_processMessage` (структурно = `ProcessMessageResult`). */
export interface ProcessSetupResult {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
}

/** Пустой реестр провайдеров памяти (моки/шаги без оркестратора). */
const EMPTY_MEMORY_PROVIDERS = new MemoryProviderRegistry({ listActivations: () => [] });

/** ADR-160: провайдер памяти для фильтра тулов (имя и локальные имена тулов). */
export interface MemoryProviderTools {
  name: string;
  tools?: readonly string[];
}

/**
 * ADR-160: убрать тулы провайдеров памяти, **кроме выбранного**.
 *
 * Набор скрываемых имён — **точный**: `pluginToolFullName(provider, local)` по
 * манифесту провайдера (`provides.tools[]` из активации/реестра), а не
 * `startsWith`: иначе чужой плагин `memory-extra` пострадал бы по совпадению
 * префикса. Провайдер не выбран (`selected = null`) — скрываются тулы всех
 * провайдеров памяти. Остальные плагинные тулы не затрагиваются.
 */
export function withoutMemoryPluginTools<T extends { function: { name: string } }>(
  tools: readonly T[],
  providers: readonly MemoryProviderTools[] = [],
  selected: string | null = null,
): T[] {
  const hidden = new Set<string>();
  for (const provider of providers) {
    if (provider.name === selected) continue;
    for (const local of provider.tools ?? []) {
      hidden.add(pluginToolFullName(provider.name, local));
    }
  }
  if (hidden.size === 0) return [...tools];
  return tools.filter((tool) => !hidden.has(tool.function.name));
}

/** Ключи блоков памяти выбранного провайдера (`plugin.<provider>.facts|recall`). */
function memoryBlockKeys(provider: string): { facts: string; recall: string } {
  const prefix = `${PLUGIN_PROMPT_BLOCK_KEY_PREFIX}${provider}`;
  return { facts: `${prefix}.facts`, recall: `${prefix}.recall` };
}

/**
 * ADR-107: блок памяти, фактически ушедший в промпт хода (для метрик).
 *
 * Только размеры и статус — содержимое памяти в телеметрию не попадает.
 */
export interface MemoryContextEntry {
  /** Какой блок памяти: факты (`facts`) или recall-контекст (`recall`). */
  block: 'facts' | 'recall';
  /** Статус блока в манифесте промпта (`loaded`/`truncated`/`empty`/…). */
  status: string;
  /** Объём блока в символах. */
  chars: number;
}

/**
 * ADR-160: id фактов блока (`meta.factIds`) — только непустые строки, без
 * дублей, порядок сохраняется. Нет/невалидно — `undefined` (поля нет).
 */
function sanitizeFactIds(meta: Record<string, unknown> | undefined): string[] | undefined {
  const raw = meta?.factIds;
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  return ids.length > 0 ? ids : undefined;
}

/**
 * ADR-160: число единиц блока (`meta.itemCount`) — конечное неотрицательное
 * число (дробная часть отбрасывается). Нет/невалидно — `undefined`.
 */
function sanitizeItemCount(meta: Record<string, unknown> | undefined): number | undefined {
  const raw = meta?.itemCount;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.trunc(raw);
}

/**
 * ADR-107 / ADR-160: собрать блоки памяти выбранного провайдера, ушедшие в
 * промпт хода.
 *
 * Источник — блоки провайдера промпта (`source: 'provider'`) с ключами
 * `plugin.<provider>.facts` / `.recall` (провайдер — выбранный политикой).
 * Блока нет — он в промпт не попал (провайдер не активен или ничего не
 * вернул) — тогда в `meta` соответствующего поля нет; `meta.provider`
 * выставляется, если найден хотя бы один блок.
 */
export function collectMemoryPromptContext(
  blocks: readonly PromptBlock[],
  provider?: string | null,
): { meta?: PromptMemoryMeta; entries: MemoryContextEntry[] } {
  const entries: MemoryContextEntry[] = [];
  const meta: PromptMemoryMeta = {};
  const name = (provider ?? '').trim();
  if (!name) return { entries };
  const keys = memoryBlockKeys(name);
  const pairs = [
    ['facts', keys.facts],
    ['recall', keys.recall],
  ] as const;
  for (const [block, key] of pairs) {
    const found = blocks.find((b) => b.key === key && b.source === 'provider');
    if (!found) continue;
    const chars = found.content.length;
    const status = found.status ?? (chars > 0 ? 'loaded' : 'empty');
    const factIds = sanitizeFactIds(found.meta);
    // itemCount — из meta блока; для `facts` без него хватает `factIds.length`.
    const itemCount = sanitizeItemCount(found.meta)
      ?? (block === 'facts' && factIds ? factIds.length : undefined);
    meta[block] = {
      chars,
      // Эвристика проекта: 4 символа на токен (как в манифесте промпта).
      estTokens: Math.ceil(chars / DEFAULT_CHARS_PER_TOKEN),
      status,
      ...(itemCount !== undefined ? { itemCount } : {}),
      ...(factIds ? { factIds } : {}),
    };
    entries.push({ block, status, chars });
  }
  if (entries.length === 0) return { entries };
  meta.provider = name;
  return { meta, entries };
}

/** ADR-069 §2.1/§7: результат резолва проектных инструкций для текущего хода. */
export interface SetupResolvedProjectInstructions {
  instructions: ComposerInstructions;
  content: string;
  files: InstructionsFileInfo[];
  /** Суммарный объём контента файлов после обрезки (символы). */
  totalChars?: number;
  /** Суммарный объём до обрезки — больше `totalMaxChars` ⇒ сработал жёсткий лимит. */
  totalRawChars?: number;
  /** Жёсткий лимит суммарного объёма (`totalMaxChars`) сработал. */
  totalLimited?: boolean;
}

/** Аргументы подготовки запроса. */
export interface ProcessSetupArgs {
  session: Session;
  message: Message;
  signal: AbortSignal;
  streamStartedAt: number;
  debugCollector: DebugCollector;
  streamId: string;
  projectForState: Project | null;
  workingDir: string;
  /**
   * Корень проекта (`project.workspace`, абсолютный) — для блока `session.info`:
   * у сессии в worktree он отличается от рабочего каталога сессии (ADR-114).
   * `null` — рабочего каталога проекта нет.
   */
  projectRoot?: string | null;
  workspaceReady: boolean;
  agentDef: AgentDefinition | undefined;
  effectiveAgentRole: string | undefined;
  effectiveReasoningLevel: ReasoningLevel | undefined;
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  author: string;
  attempt: number | undefined;
}

/** Состояние хода, собранное подготовкой и необходимое далее (цикл/эпилог). */
export interface ProcessSetupState {
  provider: BaseProvider;
  providerName: string;
  /** `routeResult.modelName` — для оценки заполненности контекстного окна. */
  modelName: string;
  routingDecision: RoutingDecision | undefined;
  language: string;
  activeMcpServers: string[];
  activeMcpSet: Set<string>;
  toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
  mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
  baseLlmMessages: LLMMessage[];
  finalSystemPrompt: SystemPromptPayload;
  tools: ToolForLLM[] | undefined;
  promptMeta: PromptMeta;
  skillsCatalog: ComposerSkillsCatalog | undefined;
  projectInstructions: SetupResolvedProjectInstructions | undefined;
  loadedTokenRatio: number | undefined;
  messagesForLlm: Message[];
  cancelToken: CancellationToken;
  toolAbortController: AbortController;
}

/** Исход подготовки: ранний результат хода либо собранное состояние. */
export type ProcessSetupOutcome =
  | { failed: true; result: ProcessSetupResult }
  | { failed: false; state: ProcessSetupState };

/** Зависимости подготовки запроса `_processMessage`. */
export interface ProcessSetupDeps {
  routeProvider: (
    session: Session,
    message: Message,
    reasoningLevel: ReasoningLevel | undefined,
    debugCollector: DebugCollector,
    /** Переопределения агента (provider/model/temperature/topP/topK); нет — настройки сессии. */
    overrides?: ProviderOverrides,
    /** ADR-156: колбэк отказа по модель-группе (`model_group_exhausted`). */
    routeOptions?: RouteProviderOptions,
  ) => Promise<RouteProviderResult | null>;
  handleLlmFailure: (
    sessionId: string,
    streamId: string,
    error: unknown,
    attempt: number | undefined,
    ctx: LlmFailureContext,
  ) => Promise<ProcessSetupResult>;
  /**
   * Доступность провайдера по каталогу: `disabled` — отключён администратором
   * (провайдер не создаётся, `routeProvider` вернул `null`); `missing` — записи
   * нет; `ok` — включён. Не задана — прежняя ошибка `provider_not_found`.
   */
  providerAvailability?: (name: string) => 'ok' | 'missing' | 'disabled';
  /**
   * Включена ли модель по каталогу (`false` — отключена администратором).
   * `undefined` — записи нет/неизвестно, не блокируем. Проверяется **после**
   * выбора провайдера и до первого LLM-вызова.
   */
  resolveModelEnabled?: (provider: string, model: string) => boolean | undefined;
  /**
   * ACL модели: запись каталога по паре (`ModelConfig.access`). Не задан —
   * проверки доступа нет (поведение прежних версий, герметичные тесты);
   * `undefined`/`null` из резолвера — записи в каталоге нет, не блокируем.
   *
   * Проверяется **после** финального выбора пары (агент → роутер → сессия) и до
   * первого LLM-вызова: это единственный шов, через который проходят все
   * пути — обычный ход, cron/таймеры, фоновые прогоны, steering и `task`.
   */
  resolveModelAccess?: (provider: string, model: string) => ModelAccessHolder | null | undefined;
  /**
   * Принципал владельца сессии для ACL (`resolveSessionModelAccessPrincipal`):
   * тот же резолвер, что у приёма промпта и WS-канала, — правило проверки одно.
   * `null` (нет владельца) — не блокируем. Не задан — принципал не выводится,
   * пара считается доступной.
   *
   * `message` — сообщение хода: его принципал (ADR-140 Ф2) несёт снимок
   * ролей/групп человека на момент приёма ввода. Без снимка движок взял бы
   * только роли профиля и потерял бы группы (ограничение «только по группам»
   * отказывало бы обычному ходу владельца).
   */
  resolveModelAccessPrincipal?: (
    session: Session,
    message?: Message,
  ) => Promise<ModelAccessPrincipal | null | undefined> | ModelAccessPrincipal | null | undefined;
  /**
   * Резолв пары «провайдер+модель» по определению агента (`resolveAgentModelPair`):
   * пара агента авторитетна, недостающая половина берётся из каталога/реестра, а
   * не из сессии/сообщения. Не разрешилась — ход не начинается (`errorType` =
   * код причины из `AgentModelPairFailure`).
   * Не задан — половины пары уходят как есть (поведение потребителей без каталога;
   * `routeProvider` всё равно не подмешает чужую половину — вернёт `null`).
   */
  resolveAgentPair?: (pair: AgentModelPairInput) => AgentModelPairResolution;
  contextConfig: ContextFileRepository | null;
  permissionConfig: PermissionConfig;
  cachePolicy: CachePolicy;
  resolveMcpDecisions: (session: Session, project: Project | null) => McpScopeDecision[];
  buildToolSelection: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    activeMcpServers: Iterable<string>;
    providerType?: string;
    sessionMode: SessionMode;
    planMode: PlanMode;
    planApproved: boolean;
    workspaceReady: boolean;
    /** ADR-071 §2.6: chars-per-token модели (калибровка); не задан — дефолт 4. */
    tokenRatio?: number;
  }) => {
    toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
    mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
    toolsMode: Exclude<ToolsMode, 'auto'>;
    toolsCatalog?: ComposerToolsCatalog;
    select: () => ReturnType<ToolRegistry['selectForSession']>;
  };
  collectUnavailableTools: (
    session: Session,
    sessionMode: SessionMode,
    planMode: PlanMode,
    planApproved: boolean,
    agentDef: AgentDefinition | undefined,
    mcpServers?: Iterable<string>,
    include?: { builtin: boolean; mcp: boolean },
    workspaceReady?: boolean,
  ) => UnavailableTool[];
  collectSkillsCatalog: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    permissionConfig: PermissionConfig;
    project?: Project | null;
  }) => Promise<ComposerSkillsCatalog | undefined>;
  resolveProjectInstructions: (args: {
    session: Session;
    project: Project | null;
    workingDir: string;
    model?: string;
    language: string;
    signal?: AbortSignal;
    turnId?: string;
  }) => Promise<SetupResolvedProjectInstructions | undefined>;
  resolveSchedulerActive: (session: Session) => Promise<boolean>;
  buildComposerContext: (args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    /** Корень проекта (`project.workspace`) — блок `session.info` (ADR-114). */
    projectRoot?: string | null;
    language: string;
    summaryContent?: string;
    toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
    mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
    toolsMode?: Exclude<ToolsMode, 'auto'>;
    toolsCatalog?: ComposerToolsCatalog;
    /** Режим сессии (`plan`/`act`/`yolo`) — mode-заметка каталога в `plan`. */
    sessionMode?: SessionMode;
    tokenRatio: number;
    mcpServers?: ComposerMcpServer[];
    project?: Project | null;
    debugCollector?: DebugCollector;
    skillsCatalog?: ComposerSkillsCatalog;
    instructions?: ComposerInstructions;
    schedulerActive?: boolean;
    interviewEligible?: boolean;
    schedulerCurrentTurn?: boolean;
    /** ADR-090: текст последнего сообщения пользователя. */
    query?: string;
    /** ADR-090: идентификатор хода (`streamId`). */
    turnId?: string;
    /** Фоновая работа разрешена — блок `background` (промпт-правило фона). */
    backgroundAvailable?: boolean;
    /** ADR-160: выбранный провайдер памяти (`null` — памяти нет). */
    memoryProvider?: string | null;
    /** ADR-160: имена всех активных провайдеров памяти. */
    memoryProviders?: string[];
  }) => ComposerContext;
  collectComposerMcpServers: (decisions: McpScopeDecision[]) => ComposerMcpServer[] | undefined;
  interviewEligible: (
    session: Session,
    message: Message | undefined,
    toolAccess: {
      agentDef: AgentDefinition | undefined;
      sessionMode: SessionMode;
      planMode: PlanMode;
      planApproved: boolean;
      workspaceReady: boolean;
    },
  ) => boolean;
  schedulerCurrentTurn: (session: Session, message?: Message) => boolean;
  /**
   * Фоновая работа разрешена — живой геттер оркестратора (`isBackgroundEnabled`).
   * Не задан (моки/шаги вне оркестратора) — фон считается выключенным:
   * блок `background` в промпт не попадает.
   */
  isBackgroundEnabled?: () => boolean;
  composer: SystemPromptComposer;
  optimizer: ContextOptimizer | null;
  mcpManager: McpManager | null;
  toolRegistry: ToolRegistry | null;
  lazyInstructions: LazyInstructionsLoader | null;
  /** Реестр фактически использованных инструкций (для `GET /context/instructions/used`). */
  instructionsUsage: InstructionsUsageRegistry | null;
  eventBus: EventBus;
  sessionManager: SessionManager;
  loadTokenRatio: (model: string | undefined) => Promise<number | undefined>;
  registerCancelToken: (streamId: string, token: CancellationToken) => void;
  /**
   * ADR-107: телеметрия блоков памяти, ушедших в промпт хода (метрики
   * `synth_memory_context_*`).
   *
   * Не задана — телеметрия не ведётся; ошибка колбэка не влияет на ход.
   */
  onMemoryContext?: (entries: readonly MemoryContextEntry[]) => void;
  /**
   * ADR-160: реестр активных провайдеров памяти (политика проекта и фильтр
   * тулов/блоков по выбранному провайдеру). Не задан — реестр пуст.
   */
  memoryProviders?: MemoryProviderRegistry;
  /** ADR-160: инстансный дефолт провайдера памяти (`plugins.memory.defaultProvider`). */
  memoryDefaultProvider?: string;
  /**
   * ADR-155 (аддендум): закрыть открытые tool-вызовы **до** сборки запроса
   * (резолвер → переисполнение `replay` → tombstone).
   *
   * Шаг не задан (моки/шаги вне оркестратора) — пропуск: прежнее поведение.
   * Вызывается только когда в хвосте истории есть открытые вызовы, и получает
   * провайдера хода (к моменту шага он уже выбран): переисполнение идёт тем же
   * контуром, что обычный вызов тула.
   */
  repairOpenCalls?: (turn: RepairTurnProvider) => Promise<RepairOpenCallsResult>;
}

/** Провайдер хода для шага закрытия открытых вызовов. */
export interface RepairTurnProvider {
  provider: BaseProvider;
  providerName: string;
  modelName: string;
}

/**
 * Подготовка запроса: провайдер → MCP-скоуп → state-сообщения → промпт →
 * инструменты → cancel-токен. Возвращает `{ failed: true, result }` (ранний
 * исход, вызывающий обязан вернуть его) либо `{ failed: false, state }`.
 */
export async function runProcessSetup(
  args: ProcessSetupArgs,
  deps: ProcessSetupDeps,
): Promise<ProcessSetupOutcome> {
  const {
    session, message, signal, streamStartedAt, debugCollector, streamId,
    projectForState, workingDir, projectRoot, workspaceReady, agentDef, effectiveAgentRole,
    effectiveReasoningLevel, sessionMode, planMode, planApproved, author, attempt,
  } = args;

  // 1. Get provider (через роутер если доступен, иначе напрямую).
  // Переопределения агента: provider/model перекрывают сессию и роутер,
  // temperature — приоритетнее настройки сессии, topP/topK уходят в провайдер
  // (0 = не задано — не отправляем поле, остаётся дефолт провайдера/модели).
  const agentOverrides: ProviderOverrides = {
    ...(agentDef?.provider ? { provider: agentDef.provider } : {}),
    ...(agentDef?.model ? { model: agentDef.model } : {}),
    ...(agentDef?.temperature !== undefined ? { temperature: agentDef.temperature } : {}),
    ...(agentDef?.topP && agentDef.topP > 0 ? { topP: agentDef.topP } : {}),
    ...(agentDef?.topK && agentDef.topK > 0 ? { topK: agentDef.topK } : {}),
  };
  // Политика пары агента: если ход идёт агентом сессии (не `@agent`-упоминанием
  // другой роли), фиксированная модель агента сохраняется в настройках сессии
  // (`provider`/`model` + `modelSource`), прежняя пользовательская пара — в
  // `modelBeforeAgent`. Делается до возврата отказа по паре, чтобы объявленные
  // половины сохранялись и при неразрешимой паре.
  const messageAgentRole = message.agentRole?.trim() || undefined;
  const sessionAgentRole = session.settings.agentRole?.trim() || undefined;
  const sameAgentRole = (a: string | undefined, b: string | undefined): boolean => {
    if (!a || !b) return a === b;
    if (a === b) return true;
    return resolveAgentRoleAlias(a) === b || resolveAgentRoleAlias(b) === a;
  };
  const isSessionAgentTurn = !messageAgentRole || sameAgentRole(messageAgentRole, sessionAgentRole);
  if (isSessionAgentTurn) {
    const policy = applyAgentModelPolicy({
      current: session.settings,
      agent: agentDef,
      resolvePair: deps.resolveAgentPair,
    });
    if (!sameAgentModelFields(session.settings, policy.settings)) {
      const prevProvider = session.settings.provider;
      const prevModel = session.settings.model;
      assignAgentModelSettings(session.settings, policy.settings);
      try {
        await deps.sessionManager.mutateMeta(session.id, (meta) => {
          assignAgentModelSettings(meta.settings, policy.settings);
          if (meta.settings.provider !== prevProvider || meta.settings.model !== prevModel) {
            delete meta.contextTokens;
            delete meta.contextWindow;
          }
          return true;
        }, { touchUpdatedAt: false, shouldWrite: () => true });
      } catch (err) {
        warning(
          'ORCHESTRATOR',
          `не удалось сохранить пару модели агента в настройках сессии: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  // Пара агента авторитетна: заданную половину достраиваем **по каталогу/
  // реестру** (провайдер без модели → его `defaultModel`; модель без
  // провайдера → однозначное совпадение по каталогу), а не из сессии/сообщения.
  // Не разрешилась — ход не начинается с чужой моделью: явный отказ с причиной.
  let overrides = agentOverrides;
  if (agentOverrides.provider || agentOverrides.model) {
    const pair = deps.resolveAgentPair
      ? deps.resolveAgentPair(agentOverrides)
      : { provider: agentOverrides.provider, model: agentOverrides.model };
    if (pair.failure) {
      const failureModel = pair.failure.model ?? agentOverrides.model;
      return {
        failed: true,
        result: await deps.handleLlmFailure(
          session.id,
          streamId,
          new Error(agentModelPairFailureText(pair.failure, effectiveAgentRole)),
          attempt,
          {
            durationMs: Date.now() - streamStartedAt,
            ...(failureModel ? { model: failureModel } : {}),
            providerName: pair.failure.provider ?? agentOverrides.provider ?? '',
            agentRole: effectiveAgentRole,
            errorType: pair.failure.code,
          },
        ),
      };
    }
    overrides = {
      ...agentOverrides,
      ...(pair.provider ? { provider: pair.provider } : {}),
      ...(pair.model ? { model: pair.model } : {}),
    };
  }
  // ADR-156: причина отказа по модель-группе — заполняется колбэком ниже.
  let groupFailure: RouteProviderGroupFailure | undefined;
  const routeResult = await deps.routeProvider(
    session, message, effectiveReasoningLevel, debugCollector, overrides,
    // ADR-156: отказ по модель-группе приходит колбэком — ниже он становится
    // понятным отказом хода (`model_group_exhausted`), а не «провайдер не найден».
    { onModelGroupExhausted: (failure) => { groupFailure = failure; } },
  );
  if (groupFailure) {
    const failure = groupFailure;
    const reasons = failure.reasons
      .map((rejection) => {
        const pair = rejection.provider && rejection.model
          ? `${rejection.provider}/${rejection.model}: `
          : '';
        return `${pair}${rejection.code}`;
      })
      .join(', ');
    // ADR-156: исчерпание группы — **терминальный** исход хода, а не повод для
    // ретраев: состав вариантов внутри хода не меняется (фильтры/ACL — состояние
    // конфигурации, а `attempted` — уже сделанные попытки), поэтому повтор
    // вернул бы тот же отказ и только удлинил бы паузу. `canRetry: false` ставится
    // здесь, а не в таксономии `llm-error.ts`: это решение конкретного шва, а не
    // изменение общей политики ретраев провайдера.
    const failureResult = await deps.handleLlmFailure(
      session.id,
      streamId,
      new Error(sm('router.model_group_exhausted', {
        group: failure.groupId,
        reasons: reasons || '-',
      })),
      attempt,
      {
        durationMs: Date.now() - streamStartedAt,
        providerName: '',
        agentRole: effectiveAgentRole,
        errorType: 'model_group_exhausted',
      },
    );
    return { failed: true, result: { ...failureResult, canRetry: false } };
  }
  if (!routeResult) {
    // Тот же приоритет, что у выбора провайдера: агент → сообщение → сессия.
    const providerName = overrides.provider || (message.provider as string) || session.settings.provider || '';
    // Отключённый администратором провайдер — отдельная понятная ошибка
    // (провайдер не создаётся, `routeProvider` вернул `null`).
    const providerDisabled = deps.providerAvailability?.(providerName) === 'disabled';
    const failureText = providerDisabled
      ? sm('router.provider_disabled', { provider: providerName || sm('router.provider_unspecified') })
      : sm('router.provider_not_found', { provider: providerName || sm('router.provider_unspecified') });
    // Терминальная ошибка конфигурации провайдера: раньше возвращалась без
    // персистентности — после перезагрузки сессия выглядела как «агент
    // думает». Теперь проходит общий путь `_handleLlmFailure` (last_error в
    // user-сообщении; assistant-сообщение об ошибке не создаётся).
    return {
      failed: true,
      result: await deps.handleLlmFailure(
        session.id,
        streamId,
        new Error(failureText),
        attempt,
        {
          durationMs: Date.now() - streamStartedAt,
          model: overrides.model || session.settings.model,
          providerName,
          agentRole: effectiveAgentRole,
          errorType: providerDisabled ? 'provider_disabled' : 'provider_not_found',
        },
      ),
    };
  }
  const { decision: routingDecision } = routeResult;
  let provider = routeResult.provider;
  let providerName = routeResult.providerName;
  let modelName = routeResult.modelName;

  // п.13: проектный allowlist моделей (`project.llm.allowedModels`).
  //
  // Стоит там же, где ACL, и по той же причине: через подготовку хода проходят
  // **все** пути (обычный ход, cron/таймеры, фон, steering, `task`) — сессия,
  // созданная до сужения списка, иначе продолжала бы ходить запрещённой парой.
  // Правило — `resolveProjectConstraints` (тот же резолвер, что у HTTP-границы и
  // фильтров каталога).
  //
  // Поведение: пара вне списка → **мягкий фоллбек** на дефолт проекта, если он
  // задан и сам входит в список (с событием `session.policy.model_substituted` и
  // предупреждением в лог); дефолта нет/он тоже запрещён → отказ
  // `model_forbidden` штатным `handleLlmFailure` (fail-closed).
  const projectLlm = resolveProjectConstraints(projectForState);
  if (projectLlm && !isModelAllowedInProject(projectLlm, providerName, modelName)) {
    const fallbackPair = projectDefaultModelIfAllowed(projectLlm);
    const fallbackRoute = fallbackPair
      && (fallbackPair.provider !== providerName || fallbackPair.model !== modelName)
      ? await deps.routeProvider(session, message, effectiveReasoningLevel, debugCollector, {
        ...overrides,
        provider: fallbackPair.provider,
        model: fallbackPair.model,
      })
      : null;
    if (fallbackRoute && fallbackPair) {
      const requested = { provider: providerName, model: modelName };
      provider = fallbackRoute.provider;
      providerName = fallbackRoute.providerName;
      modelName = fallbackRoute.modelName;
      warning(
        'ORCHESTRATOR',
        `модель ${requested.provider}/${requested.model} не разрешена в проекте — применён дефолт проекта ${providerName}/${modelName}`,
      );
      // Событие в ленту сессии (аддитивное): клиент показывает, что модель
      // подменена политикой проекта, а не выбрана человеком. Payload —
      // `SessionPolicySubstitutedEventData`: `kind:'model'` несёт пару, а
      // `agent` — `null` (поля чужого вида всегда явные null).
      deps.eventBus.publish(session.id, 'session.policy.model_substituted', {
        session_id: session.id,
        project_id: session.projectId,
        kind: 'model',
        requested: { agent: null, provider: requested.provider, model: requested.model },
        applied: { agent: null, provider: providerName, model: modelName },
        source: 'project',
      });
    } else {
      return {
        failed: true,
        result: await deps.handleLlmFailure(
          session.id,
          streamId,
          new Error(sm('router.model_forbidden', { provider: providerName, model: modelName })),
          attempt,
          {
            durationMs: Date.now() - streamStartedAt,
            model: modelName,
            providerName,
            agentRole: effectiveAgentRole,
            errorType: 'model_forbidden',
          },
        ),
      };
    }
  }

  // Модель отключена администратором — fail-closed: провайдер уже выбран, но
  // LLM-вызов не делаем (иначе отключение модели ничего не ограничивало бы).
  if (deps.resolveModelEnabled?.(providerName, modelName) === false) {
    return {
      failed: true,
      result: await deps.handleLlmFailure(
        session.id,
        streamId,
        new Error(sm('router.model_disabled', { provider: providerName, model: modelName })),
        attempt,
        {
          durationMs: Date.now() - streamStartedAt,
          model: modelName,
          providerName,
          agentRole: effectiveAgentRole,
          errorType: 'model_disabled',
        },
      ),
    };
  }

  // ACL модели (кому она доступна) — fail-closed по принципалу **владельца**
  // сессии: провайдер уже выбран, но LLM-вызов не делаем. Шов стоит здесь, а не
  // в HTTP-приёме: через подготовку хода проходят **все** пути — обычный ход,
  // cron/таймеры, фоновые прогоны, steering и `task`, — поэтому ограничение
  // нельзя обойти путём, который не проверяет приём сообщения.
  if (deps.resolveModelAccess) {
    const principal = deps.resolveModelAccessPrincipal
      ? await deps.resolveModelAccessPrincipal(session, message)
      : null;
    if (!canUseModel(deps.resolveModelAccess(providerName, modelName), principal)) {
      return {
        failed: true,
        result: await deps.handleLlmFailure(
          session.id,
          streamId,
          new Error(sm('router.model_forbidden', { provider: providerName, model: modelName })),
          attempt,
          {
            durationMs: Date.now() - streamStartedAt,
            model: modelName,
            providerName,
            agentRole: effectiveAgentRole,
            errorType: 'model_forbidden',
          },
        ),
      };
    }
  }

  debugCollector.captureSessionInfo(session.id, provider.model, provider.name, {
    provider_type: provider.type,
    debug_enabled: session.settings.debugEnabled,
    stream_enabled: session.settings.streamEnabled,
    context_optimization: session.settings.contextOptimization,
  });

  // ADR-155 (аддендум): закрытие открытых tool-вызовов **здесь**, потому что:
  //  - провайдер хода уже выбран (переисполнение идёт тем же контуром тулов);
  //  - `applyStateMessageSync` и оптимизатор ниже работают с `session.messages`
  //    — шаг вставлен ДО них, чтобы сборка запроса шла по закрытому хвосту;
  //  - отмена/таймауты инструментов и permission-слой уже доступны.
  // Незакрытый хвост `assistant(tool_calls)` иначе ушёл бы провайдеру как 400
  // (`invalid_request_error`) либо `repairToolPairing` переписал бы его на
  // отправке уже после готовой сборки контекста.
  if (deps.repairOpenCalls) {
    // Дешёвая проверка по локальному снимку: обычный ход ничего не платит за
    // I/O. Решение о записи шов принимает сам — повторно, под локом сессии.
    if (findOpenToolCallsInHistory(session.messages).length > 0) {
      let repair: RepairOpenCallsResult | undefined;
      try {
        repair = await deps.repairOpenCalls({ provider, providerName, modelName });
      } catch (err) {
        // Восстановление хода не должно валить ход: без закрытия запрос уйдёт
        // с разрывом, и провайдер ответит ошибкой — это видно и так.
        warning(
          'ORCHESTRATOR',
          `закрытие открытых вызовов не удалось: ${err instanceof Error ? err.message : String(err)}`,
        );
        repair = undefined;
      }
      const closed = repair
        ? repair.resolved + repair.replayed + repair.tombstoned + repair.failed
        : 0;
      if (repair && closed > 0) {
        // Без содержимого — только счётчики (в истории могут быть секреты).
        info(
          'ORCHESTRATOR',
          `закрыто открытых вызовов: ${closed} (replay ${repair.replayed}, tombstone ${repair.tombstoned + repair.failed})`,
        );
        // Перечитываем сессию: иначе состояние/промпт/оптимизатор соберутся
        // по старой истории и закрывающие результаты не попадут в LLM-сообщения.
        // Запись — локальный снимок «в целом» (`Object.assign`): тот же объект
        // передал вызывающий, поэтому и цикл шага дальше видит закрытый хвост.
        const refreshed = await deps.sessionManager.getSession(session.id);
        if (refreshed) Object.assign(session, refreshed);
      }
    }
  }

  // ADR-070 §2.8: синхронизируем режим/план/todo durable state-сообщениями
  // истории (до сборки LLM-сообщений). Идемпотентно — при неизменном
  // состоянии ничего не добавляется; system prompt при этом не меняется.
  const language = session.settings.language || 'ru';
  // ADR-071 §2.4: проект сессии уже загружен выше (projectForState) —
  // повторно хранилище не читаем.
  // ADR-071 §2.1/§2.4: эффективный набор MCP сессии — per-session скоуп:
  // (instance defaultOn ∪ project defaultOn ∪ session enabled) − opt-out.
  // Определяем до state-сообщений (unavailable-подсказки) и до сборки tools.
  // ADR-077 (шаг B2): состав серверов исполнителя обновляется ДО расчёта
  // скоупа. Иначе сервер, найденный в этом ходе, не попадает в список
  // подключаемых (`ensureToolsLoaded` ниже) — и первый ход агента после
  // раскатки исполнителя уходит без браузерных инструментов (тулы появляются
  // только в следующем ходе, по TTL источника).
  await refreshExecutorServers(deps);
  // PROP-125: состав серверных MCP-серверов гибрида — тоже до расчёта скоупа
  // (иначе сервер, найденный в этом ходе, не попадёт в список подключаемых).
  await refreshRemoteMcpServers(deps);
  const mcpDecisions = deps.resolveMcpDecisions(session, projectForState);
  const activeMcpServers = mcpDecisions.filter((d) => d.enabled).map((d) => d.name);
  const activeMcpSet = new Set(activeMcpServers);
  // ADR-071 §2.1: MCP-тулы активных серверов сессии. Регистрация ленивая и
  // аддитивная (без deregister при смене набора): глобальный реестр держит
  // MCP-тулы для executor'а, а per-session скоуп обеспечивает выборка ниже
  // (`selectForSession`) — кросс-сессионной утечки нет. Загружаем до выбора
  // режима предъявления (`tools.mode=auto` считает допустимые тулы) и до
  // сборки промпта, чтобы блок `mcp.servers` видел тулы подключённых серверов.
  if (deps.mcpManager && deps.toolRegistry && activeMcpServers.length > 0) {
    await deps.mcpManager.ensureToolsLoaded(activeMcpServers, deps.toolRegistry);
  }
  // ADR-071 §2.3: эффективные политики инструментов для этого хода (per-session
  // override → глобальная; `auto` → по типу провайдера). Встроенные и MCP —
  // независимо; в `available` слой фильтруется по доступности, а подсказки
  // `unavailable` для него не нужны. `select()` вызывается позже — после
  // ленивой регистрации MCP-тулов сессии.
  // ADR-075: гейт `workspace` — если агент в ходе задаст workspace проекта,
  // выборку пересобираем тем же набором аргументов (см. ниже).
  // ADR-071 §2.6: chars-per-token модели хода (калибровка) для оценок токенов.
  // `loadedTokenRatio` (без дефолта) переиспользуется при калибровке после
  // ответа — повторного чтения runtime-настроек нет. Читается до выбора режима
  // предъявления: `auto` оценивает набор тулов в токенах.
  const loadedTokenRatio = await deps.loadTokenRatio(provider.model || session.settings.model);
  const tokenRatio = loadedTokenRatio ?? DEFAULT_CHARS_PER_TOKEN;
  const selectionArgs = {
    session, agentDef, effectiveAgentRole, activeMcpServers, providerType: provider.type,
    sessionMode, planMode, planApproved, workspaceReady, tokenRatio,
  };
  const { toolsPolicy, mcpPolicy, toolsMode, toolsCatalog, select } = deps.buildToolSelection(selectionArgs);
  const stateSync = syncStateMessages(session, {
    contextConfig: deps.contextConfig,
    language,
    plan: projectForState?.plan ?? null,
    agentRole: effectiveAgentRole,
    // ADR-071 §2.3: слой с политикой `available` уже сужен до доступных —
    // подсказки `unavailable(mode|role)` для него не добавляем (слои
    // независимы: built-in-подсказки сохраняются при mcp=available и наоборот).
    unavailableTools: deps.collectUnavailableTools(
      session, sessionMode, planMode, planApproved, agentDef, activeMcpServers,
      { builtin: toolsPolicy !== 'available', mcp: mcpPolicy !== 'available' },
      workspaceReady,
    ),
  });
  if (stateSync.changed) {
    // ADR-070 §2.8: изменённое состояние **обновляет** существующее state-сообщение
    // (точечная мутация `content`/`parts`), а не добавляет новое. Дозапись на
    // каждое изменение плана/todo оставляла в контексте десятки копий снимка
    // (один `plan_updated` занимал 121 051 символ). Обновление невозможно
    // (remote-origin/ошибка записи) — прежнее поведение: новое + `disabled`
    // у предыдущего. Локальная `session.messages` синхронизируется в том же ходе.
    await applyStateMessageSync(session, stateSync, deps.sessionManager);
  }

  // 2. Build context (сначала получить summary из сообщений).
  // Отключение пользовательской реплики выключает весь её ход: без этого
  // assistant/tool-хвост уходил модели, хотя сама реплика отключена.
  const contextSession = session.messages.some((m) => m.disabled)
    ? { ...session, messages: suppressDisabledTurns(session.messages) }
    : session;
  const optimizedMessages = deps.optimizer
    ? deps.optimizer.getMessagesForLlm(contextSession)
    : contextSession.messages;

  const summaryContentRaw = optimizedMessages
    .filter((m) => m.role === MessageRole.SUMMARY)
    .map((m) => m.content)
    .join('\n\n');

  // ADR-119: хвост после сжатия может начинаться с `assistant` (срез по шагу
  // в `_buildCompressionBoundary` — прежнее правило «хвост с user»
  // разворачивало хвост на весь длинный ход). Anthropic требует, чтобы
  // первое сообщение запроса было `user`: в этом случае резюме уходит из
  // системного блока в синтетический user-чекпоинт в начале истории.
  const historyNorm = resolveHistoryNormalization({
    messages: optimizedMessages,
    summaryContent: summaryContentRaw,
  });
  const summaryContent = historyNorm.summaryContent;

  // ADR-070 §2.1/§2.8: единая идемпотентная сборка системного промпта
  // Composer'ом. `session.settings.systemPrompt` override, classification/
  // gateway/plan-guide/mode-policy/session-context — внутри compose.
  // Режим/план/todo — уже в state-сообщениях истории (выше), не в system.
  // ADR-126 §5: каталог скиллов — stable/volatile-блоки (deny скрывает).
  const skillsCatalog = await deps.collectSkillsCatalog({
    session,
    agentDef,
    effectiveAgentRole,
    workingDir,
    permissionConfig: session.settings.permission ?? deps.permissionConfig,
    project: projectForState,
  });
  // ADR-069 Фаза 1: проектные инструкции (merged chain AGENTS.md) —
  // только при project.workspace и без systemPrompt-override.
  const projectInstructions = await deps.resolveProjectInstructions({
    session,
    project: projectForState,
    workingDir,
    model: provider.model,
    language,
    signal,
    // ADR-069 §3.5/R5: мемоизация в пределах хода (streamId).
    turnId: streamId,
  });
  // ADR-069 §9.3: прозрачность — событие о загруженных проектных инструкциях.
  // Публикуется только в реальном ходе (manifest/getPromptInfo — read-only).
  if (projectInstructions && projectInstructions.files.length > 0) {
    deps.eventBus.publish(session.id, 'context.instructions_loaded', {
      session_id: session.id,
      source: 'initial',
      agent: effectiveAgentRole,
      files: projectInstructions.files.map((file) => ({
        path: file.path,
        chars: file.chars,
        truncated: file.truncated,
        scanned: file.scanned,
        blocked: file.blocked,
      })),
      // Суммарный объём (после обрезки) и признак срабатывания жёсткого
      // лимита `totalMaxChars` — для таблицы и баннера в UI.
      ...(projectInstructions.totalChars !== undefined
        ? { total_chars: projectInstructions.totalChars }
        : {}),
      ...(projectInstructions.totalRawChars !== undefined
        ? { total_raw_chars: projectInstructions.totalRawChars }
        : {}),
      ...(projectInstructions.totalLimited !== undefined
        ? { total_limited: projectInstructions.totalLimited }
        : {}),
    });
    // Реестр использования — для `GET /context/instructions/used`: после
    // перезагрузки страницы таблица «Статистики» не пуста (события не
    // воспроизводятся).
    deps.instructionsUsage?.record(session.id, {
      files: projectInstructions.files.map((file) => ({
        path: file.path,
        chars: file.chars,
        truncated: file.truncated,
        scanned: file.scanned,
        blocked: file.blocked,
      })),
      ...(projectInstructions.totalChars !== undefined
        ? { totalChars: projectInstructions.totalChars }
        : {}),
      ...(projectInstructions.totalRawChars !== undefined
        ? { totalRawChars: projectInstructions.totalRawChars }
        : {}),
      ...(projectInstructions.totalLimited !== undefined
        ? { totalLimited: projectInstructions.totalLimited }
        : {}),
    });
    // ADR-069 §4.3.5: merged-chain в system prompt — seed lazy-реестра (`workingDir` → canonical realpath).
    await deps.lazyInstructions?.seed(
      session.id,
      projectInstructions.files.filter((file) => file.kind === 'chain').map((file) => file.path),
      workingDir,
    );
  }
  const schedulerActive = await deps.resolveSchedulerActive(session);
  // ADR-160: политика памяти проекта — выбранный провайдер (или дефолт
  // инстанса) и набор всех активных провайдеров (блоки/тулы — только его).
  const memoryRegistry = deps.memoryProviders ?? EMPTY_MEMORY_PROVIDERS;
  const memoryResolution = resolveMemoryProvider({
    project: projectForState,
    defaultProvider: deps.memoryDefaultProvider ?? '',
    registry: memoryRegistry,
  });
  const composerCtx: ComposerContext = deps.buildComposerContext({
    session, agentDef, effectiveAgentRole, workingDir, language, summaryContent,
    // ADR-114: фактический рабочий каталог сессии может отличаться от корня
    // проекта (worktree) — Composer показывает оба и объявляет границы периметра.
    projectRoot,
    // ADR-071 §2.3: `toolsPolicy` влияет на тир `tools`, `mcpPolicy` — на
    // инструкцию `tools.guide`; MCP-блоки всегда volatile.
    toolsPolicy, mcpPolicy, toolsMode, toolsCatalog, sessionMode, tokenRatio,
    // ADR-071 §2.2: блоки `mcp.servers`/`mcp.status` — все серверы эффективного набора.
    mcpServers: deps.collectComposerMcpServers(mcpDecisions),
    // ADR-071 §2.4: уже загруженный проект — Composer не читает хранилище.
    project: projectForState,
    // ADR-070 §2.5: per-message collector доходит до Composer через контекст.
    debugCollector,
    skillsCatalog,
    instructions: projectInstructions?.instructions,
    schedulerActive,
    // Интервью уместно только в первом ходе сессии от пользователя и если
    // текущий агент может сохранить ответы (`profile_update` доступен).
    interviewEligible: deps.interviewEligible(session, message, {
      agentDef, sessionMode, planMode, planApproved, workspaceReady,
    }),
    // Текущий ход инициирован планировщиком — volatile-пояснение модели.
    schedulerCurrentTurn: deps.schedulerCurrentTurn(session, message),
    // Правило фоновой работы в промпте — только при включённом фоне
    // (живой геттер: runtime-тумблер применяется без рестарта).
    backgroundAvailable: deps.isBackgroundEnabled?.() ?? false,
    // ADR-160: выбранный провайдер памяти и все активные провайдеры —
    // композер собирает блоки только выбранного провайдера.
    memoryProvider: memoryResolution.provider,
    memoryProviders: memoryRegistry.names(),
    // ADR-090: контекст текущего хода для провайдеров
    // блоков промпта — «вопрос хода» (текст последнего сообщения пользователя)
    // и метка хода. Системные/state-сообщения в вопрос не попадают.
    query: resolveTurnQuery(session, message),
    turnId: streamId,
  });
  const composed = await deps.composer.compose(composerCtx);
  // ADR-107 / ADR-160: блоки памяти выбранного провайдера, фактически ушедшие
  // в промпт хода. Собираются сразу после сборки промпта — манифест блоков
  // уже готов, а `promptMeta.memory` заполняется ниже.
  const memoryContext = collectMemoryPromptContext(composed.blocks, memoryResolution.provider);
  // ADR-070 §2.2: в провайдер уходит payload с границей stable-префикса и
  // ключом кэша (стабильный id сессии). При override
  // `session.settings.systemPrompt` stablePrefix не задаём (безопаснее).
  const hasSystemPromptOverride = !!session.settings.systemPrompt?.trim();
  const finalSystemPrompt: SystemPromptPayload = {
    text: composed.system,
    stablePrefix: hasSystemPromptOverride ? undefined : (composed.stablePrefix || undefined),
    cacheKey: session.id,
    cachePolicy: deps.cachePolicy,
  };

  // ADR-070 §2.4/§2.7 (Ф2-часть 2): состояние промпта per-agent. При
  // `systemPrompt`-override закреплённый префикс пустой (не кэшируем
  // пользовательский оверрайд). Запись в сессию — только при смене
  // generation (init / смена префикса / override); на обычном сообщении
  // состояние только сравнивается.
  const agentKey = agentKeyOf(effectiveAgentRole);
  const prevPromptState = session.promptStates?.[agentKey] ?? null;
  const promptStateInput = {
    system: composed.system,
    stablePrefix: hasSystemPromptOverride ? '' : composed.stablePrefix,
    blocks: composed.blocks,
  };
  const expectedCache = computeExpected(prevPromptState, promptStateInput);
  let activePromptState = prevPromptState;
  // ADR-069 §11/ADR-070 §2.4: блок `instructions` лежит в тире `context`, а
  // `isPrefixUnchanged` сравнивает только stable-префикс. Поэтому смену
  // контента инструкций отслеживаем отдельно — иначе promptStates/generation
  // не инвалидируются при изменении `AGENTS.md`.
  const instructionsChanged = isBlockChanged(prevPromptState, composed.blocks, 'instructions');
  // ADR-090: блоки провайдеров лежат вне тира `stable`,
  // поэтому `isPrefixUnchanged` их не видит — трек ведётся отдельно, по
  // образцу `instructions`. Учитываем и текущие блоки провайдеров, и те, что
  // были в прошлом состоянии (плагин мог быть деактивирован — блок исчез, а
  // состояние промпта должно это увидеть).
  const providerKeys = new Set<string>();
  for (const block of composed.blocks) {
    if (block.source === 'provider') providerKeys.add(block.key);
  }
  for (const block of prevPromptState?.blocks ?? []) {
    if (block.provider) providerKeys.add(block.key);
  }
  const providerBlocksChanged = [...providerKeys].some((key) =>
    isBlockChanged(prevPromptState, composed.blocks, key),
  );
  if (
    !prevPromptState
    || !isPrefixUnchanged(prevPromptState, promptStateInput)
    || instructionsChanged
    || providerBlocksChanged
  ) {
    const reason: PromptStateReason = hasSystemPromptOverride
      ? 'override'
      : prevPromptState
        ? 'generation-change'
        : 'init';
    activePromptState = buildPromptState(promptStateInput, prevPromptState, reason);
    // Этап 2b-1: пишутся **только** `promptStates` (точечная мутация метаданных),
    // а не весь локальный снимок `session`: иначе можно потерять/перезаписать
    // чужие поля (state-сообщения уже сохранены через `addMessage`).
    // Паритет: старый код `updatedAt` не менял → `touchUpdatedAt:false`;
    // писал всегда (ранних return нет).
    session.promptStates = {
      ...(session.promptStates ?? {}),
      [agentKey]: activePromptState,
    };
    await deps.sessionManager.mutateMeta(session.id, (meta) => {
      meta.promptStates = {
        ...(meta.promptStates ?? {}),
        [agentKey]: activePromptState!,
      };
    }, { touchUpdatedAt: false });
  }
  const promptMeta: PromptMeta = {
    agentRole: effectiveAgentRole,
    generation: activePromptState?.generation ?? 0,
    expected: expectedCache,
    cachedTokens: 0,
    validated: false,
    // ADR-107: блоки памяти, ушедшие в промпт хода (аддитивно).
    ...(memoryContext.meta ? { memory: memoryContext.meta } : {}),
  };
  // ADR-107: телеметрия блоков памяти (метрики `synth_memory_context_*`).
  // Ошибка колбэка не влияет на ход — метрики наблюдают, а не мешают.
  if (memoryContext.entries.length > 0) {
    try {
      deps.onMemoryContext?.(memoryContext.entries);
    } catch {
      // Ошибка телеметрии не влияет на ход.
    }
  }

  // 3. Convert messages for LLM (без summary — они уже в system prompt)
  const messagesForLlm = optimizedMessages.filter((m) => m.role !== MessageRole.SUMMARY);
  // ADR-117: пара текущего запроса — thinking чужих provider/model в историю не
  // идёт (модель у агента могли сменить в этой же сессии).
  // ADR-126 §2: триггер хода — сообщение, с которого ход начат. User-directed
  // сообщения (адресованные человеку), новые относительно триггера, в контекст
  // текущего хода не идут.
  let baseLlmMessages = sessionMessagesToLlm(messagesForLlm, effectiveAgentRole, author, {
    provider: providerName,
    model: provider.model || modelName || session.settings.model || '',
  }, { trigger: args.message });

  // ADR-115: вложения едут **ссылками** (`LLMMessage.mediaRefs`): байты
  // доставляет единственный шов перед вызовом провайдера
  // (`ChatOrchestrator._prepareRequestMedia` → `prepareRequestMessages`) — на
  // каждом шаге хода, а не однократно в подготовке. Поэтому отброшенное
  // вложение, пришедшее инъекцией steering или восстановленное из истории
  // посреди хода, тоже доставляется (и материализуется в workspace).

  // Чекпоинт — в начало запроса: первое сообщение должно быть `user`
  // (Anthropic). Последний элемент не меняется — `baseLlmMessages.length - 1`
  // по-прежнему указывает на user-реплику текущего хода.
  if (historyNorm.checkpoint) {
    baseLlmMessages = [historyNorm.checkpoint, ...baseLlmMessages];
  }

  // 4. Get tools from registry. ADR-070 §2.9 + ADR-071 §2.1/§2.3: встроенные —
  // постоянно, MCP — только активных серверов сессии; каждый слой в своём
  // `available` — только доступные (mode/role/mcpToolSettings). Порядок:
  // builtin → MCP. Если агент НЕ найден в реестре или role undefined —
  // модель получает НИКАКИХ инструментов (safety-fallback).
  // `select()` — после ensureToolsLoaded (реестр уже содержит MCP-тулы).
  const toolSelection = select();
  // ADR-090: порядок слоёв — встроенные → плагинные → MCP.
  // `stableToolCount` считает только встроенные: плагинные и MCP-тулы меняются
  // в runtime (активация/деактивация, серверы сессии) и вне stable-префикса.
  // ADR-160: убираем тулы провайдеров памяти, кроме выбранного политикой
  // (точный набор имён по манифесту; остальные плагинные тулы остаются).
  const pluginTools = toolSelection.plugin ?? [];
  const visiblePluginTools = withoutMemoryPluginTools(
    pluginTools,
    memoryRegistry.list(),
    memoryResolution.provider,
  );
  const tools = deps.toolRegistry
    ? [
      ...toolSelection.builtin,
      // Мок/внешняя реализация реестра может не отдавать слой `plugin`.
      ...visiblePluginTools,
      ...toolSelection.mcp,
    ]
    : undefined;
  // ADR-071 §2.1: граница stable-слоя инструментов для кэш-брейкпоинта
  // (Anthropic) — после встроенных, до MCP. MCP после границы не кэшируется.
  finalSystemPrompt.stableToolCount = toolSelection.builtin.length;

  // 5. Create cancellation token
  // Внутренний AbortController: абортится и по cancelToken.cancel()
  // (POST /sessions/:id/abort → orchestrator.cancel), и по внешнему signal
  // (cancelRetry в QueueProcessor). Его signal передаётся в тулы
  // (ctx.abortSignal) — долгие тулы (например task/сабагент) подписываются
  // на него и прерываются сразу, не дожидаясь завершения.
  const toolAbortController = new AbortController();
  const cancelToken: CancellationToken = {
    cancelled: false,
    cancel: () => {
      cancelToken.cancelled = true;
      toolAbortController.abort();
    },
    // ADR-104 (этап 2): прерывание генерации БЕЗ отмены хода — отдельный
    // канал. `cancelled` НЕ выставляется и `toolAbortController` НЕ
    // абортится (исполняющийся инструмент не обрывается) — ход продолжается,
    // оркестратор применяет инъекцию на ближайшей границе шага. Провайдер
    // оборачивает `interrupt`, чтобы оборвать сетевой запрос.
    interrupted: false,
    interrupt: () => {
      cancelToken.interrupted = true;
    },
  };
  deps.registerCancelToken(streamId, cancelToken);

  signal.addEventListener('abort', () => {
    cancelToken.cancel();
  }, { once: true });
  // signal мог быть уже абортирован до входа (гонка с отменой из очереди)
  if (signal.aborted) cancelToken.cancel();

  return {
    failed: false,
    state: {
      provider, providerName, modelName, routingDecision, language,
      activeMcpServers, activeMcpSet, toolsPolicy, mcpPolicy,
      baseLlmMessages, finalSystemPrompt, tools, promptMeta,
      skillsCatalog, projectInstructions, loadedTokenRatio, messagesForLlm,
      cancelToken, toolAbortController,
    },
  };
}

/**
 * Обновить состав MCP-серверов исполнителя (ADR-077, шаг B2) — до расчёта
 * скоупа сессии.
 *
 * Источник ленивый (TTL 120 с, короткая пауза 15 с после неудачи), поэтому
 * обновление внутри хода — обычное дело; в `inline` источника нет, и вызов
 * ничего не делает (поведение прежнее).
 *
 * Ошибка не ломает ход: недоступный исполнитель не должен ронять сессию
 * (сам режим проверяется fail-closed при старте порта исполнения).
 */
async function refreshExecutorServers(deps: ProcessSetupDeps): Promise<void> {
  const manager = deps.mcpManager;
  if (!manager) return;
  try {
    await manager.refreshExecutorServers(deps.toolRegistry ?? undefined);
  } catch (err) {
    warning(
      'MCP',
      `Не удалось обновить состав серверов исполнителя: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Обновить состав серверных MCP-серверов гибрида (PROP-125) — до расчёта
 * скоупа сессии.
 *
 * Источник ленивый (TTL 120 с, короткая пауза 15 с после неудачи), поэтому
 * обновление внутри хода — обычное дело; без источника (standalone/тесты)
 * вызов ничего не делает (поведение прежнее).
 *
 * Ошибка не ломает ход: недоступный сервер гибрида не должен ронять сессию —
 * сервер остаётся в составе с причиной (`status: 'error'`).
 */
async function refreshRemoteMcpServers(deps: ProcessSetupDeps): Promise<void> {
  const manager = deps.mcpManager;
  // Менеджер без метода (тестовые моки) — обновлять нечего.
  if (!manager?.refreshRemoteServers) return;
  try {
    await manager.refreshRemoteServers(deps.toolRegistry ?? undefined);
  } catch (err) {
    warning(
      'MCP',
      `Не удалось обновить состав серверных MCP-серверов: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
