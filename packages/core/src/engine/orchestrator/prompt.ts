/**
 * ADR-095 (шаг O9e): промпт и композер — сборка `ComposerContext`, выборка
 * инструментов, проектные инструкции, каталог скиллов и read-only диагностика
 * состава промпта.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичный член фасада (`getPromptInfo`) остался тонким делегатом с той же
 * сигнатурой — публичная поверхность класса не меняется.
 *
 * Здесь:
 *  - `getPromptInfo` — read-only манифест промпта для API/UI (ADR-070 §2.5);
 *  - `buildComposerContext` — единая сборка `ComposerContext` для
 *    `compose`/`manifest` (ADR-070 §2.1/§2.5);
 *  - `buildToolSelection` + политики (`resolveToolsPolicy`/`resolveMcpPolicy`/
 *    `resolvePolicy`) и предикаты доступности (`availabilityPredicate`,
 *    `toolPredicate`, `isAdminDisabled`) — состав `tools`/`mcp.tools` не должен
 *    расходиться между запросом и диагностикой (ADR-071 §2.3/§2.6);
 *  - `collectUnavailableTools` — подсказки модели о недоступных тулах;
 *  - `collectComposerMcpServers` — данные MCP-серверов для блоков
 *    `mcp.servers`/`mcp.status` (ADR-071 §2.2);
 *  - `resolveProjectInstructions` (+ мемоизация на ход, ADR-069 §3.5/R5) и
 *    `instructionsInjectionPolicy` (ADR-069 §5.2).
 *
 * Инварианты: ADR-070 (композер — единственный сборщик системного промпта),
 * ADR-071 (политики и MCP-скоуп), ADR-069 (проектные инструкции и threat-scan),
 * ADR-126 §5 (каталог скиллов), ADR-148 (диагностика не пишет `promptStates`).
 */
import type {
  AgentDefinition,
  Message,
  PlanMode,
  Project,
  PromptToolDetail,
  Session,
  SessionMode,
  ToolsMode,
  ToolsPolicy,
  ToolDefinition,
  InstructionsLimits,
  ProjectInstructionsSettings,
} from '@itphx/synth-shared';
import { MessageRole, pluginToolLocalName } from '@itphx/synth-shared';
import type { DebugCollector } from '../../debug.js';
import { warning } from '../../logger.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ComposerContext, ComposerInstructions, ComposerMcpServer, ComposerToolsCatalog } from '../context/composer.js';
import type { ProjectInstructionsResolver } from '../context/instructions.js';
import { agentKeyOf } from '../context/prompt-state.js';
import { computeToolAvailability } from '../permission/availability.js';
import { isAlwaysOnTool } from '../permission/groups.js';
import { resolveMemoryProvider } from '../memory/policy.js';
import type { McpScopeDecision } from '../mcp/scope.js';
import type { ComposerSkillsCatalog } from '../skills/catalog.js';
import { resolveHistoryNormalization } from './history-normalize.js';
import { resolveModelContextWindow } from './routing.js';
import { buildPromptHistoryInfo as buildPromptHistoryInfoFn, instructionsMemoKey as instructionsMemoKeyFn, lastPromptMeta as lastPromptMetaFn, resolveTurnQuery as resolveTurnQueryFn } from './prompt-info.js';
import { WorktreeDirectoryMissingError } from '../worktree/errors.js';
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from '../context/token-ratio.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { resolveEffectiveInstructionsLimits } from '../../storage/runtime-settings.js';
// ADR-095 (шаг O9e): предикаты доступности и MCP-скоуп — `orchestrator/misc.ts`.
import { isAdminDisabled, resolveMcpServerStatus, toolPredicate } from './misc.js';
import type { PromptDiagnostics, ResolvedProjectInstructions } from './types.js';
import type { InjectionPolicy } from '../security/prompt-injection.js';

/** Верхняя граница числа сессий в мемо инструкций (простая FIFO-эвикция). */
const MAX_INSTRUCTIONS_TURN_MEMO = 256;

/** ADR-071 §2.3: общий резолв `auto` по типу провайдера для обеих политик. */
export function resolvePolicy(
  requested: ToolsPolicy,
  providerType?: string,
): Exclude<ToolsPolicy, 'auto'> {
  if (requested === 'auto') {
    return providerType === 'ollama' ? 'available' : 'consistency';
  }
  return requested;
}

/**
 * ADR-071 §2.3: резолвит эффективную политику **встроенных** инструментов для
 * сессии. Приоритет: `session.settings.toolsPolicy` → глобальная
 * (`tools.policy`). `auto` разрешается по провайдеру запроса: локальные
 * (`ollama`) → `available`, облачные → `consistency`. Флага локальности у
 * провайдера/модели нет, поэтому признак — тип провайдера `ollama`
 * (см. ADR-071 §2.3, решение зафиксировано).
 */
export function resolveToolsPolicy(
  source: OrchestratorDepsSource,
  session: Session,
  providerType?: string,
): Exclude<ToolsPolicy, 'auto'> {
  return resolvePolicy(session.settings.toolsPolicy ?? source.toolsPolicy, providerType);
}

/**
 * ADR-071 §2.3: резолвит эффективную политику **MCP**-инструментов для сессии.
 * Приоритет: `session.settings.mcpPolicy` → глобальная (`mcp.policy`).
 * Независима от `resolveToolsPolicy`; `auto` разрешается так же — по
 * провайдеру запроса (`ollama` → `available`, иначе `consistency`).
 */
export function resolveMcpPolicy(
  source: OrchestratorDepsSource,
  session: Session,
  providerType?: string,
): Exclude<ToolsPolicy, 'auto'> {
  return resolvePolicy(session.settings.mcpPolicy ?? source.mcpPolicy, providerType);
}

/**
 * Режим предъявления инструментов (`direct`/`search`/`auto`). Приоритет:
 * `session.settings.toolsMode` → глобальный `tools.mode` → `auto`.
 */
export function resolveToolsMode(
  source: OrchestratorDepsSource,
  session: Session,
): ToolsMode {
  return session.settings.toolsMode ?? source.toolsMode ?? 'auto';
}

/**
 * Частота использования инструментов по истории сессии: assistant-сообщения
 * с `toolCalls` → `tc.function.name`. Отключённые (`disabled`) и скрытые
 * (`hidden`) сообщения не учитываются. Новая сессия — пустая карта (все
 * группы каталога получают `usage = 0`).
 */
export function countToolUsage(messages: readonly Message[]): Map<string, number> {
  const usage = new Map<string, number>();
  for (const message of messages) {
    if (message.disabled || message.hidden) continue;
    if (message.role !== MessageRole.ASSISTANT) continue;
    const calls = message.toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      const fn = (call as { function?: { name?: unknown } } | undefined)?.function;
      const name = typeof fn?.name === 'string' ? fn.name : '';
      if (!name) continue;
      usage.set(name, (usage.get(name) ?? 0) + 1);
    }
  }
  return usage;
}

/**
 * Каталог deferred-тулов для блока `tools.catalog` (режим `search`):
 * допустимые политикой/доступностью тулы, кроме always-on и уже загруженных,
 * сгруппированные по capability (встроенные/плагинные) или MCP-серверу.
 * В группу кладётся `usage` — суммарная частота использования её тулов по
 * истории сессии (0, если не использовались): по ней каталог деградирует.
 */
function buildToolsCatalog(
  source: OrchestratorDepsSource,
  args: {
    toolPredicates: {
      builtin: (tool: { name: string; capabilities: readonly string[] }) => boolean;
      plugin: (tool: { name: string; capabilities: readonly string[] }) => boolean;
      mcp: (tool: { name: string; capabilities: readonly string[] }) => boolean;
    };
    activeMcpServers: Iterable<string>;
    loaded: ReadonlySet<string>;
    /** Частота использования тулов по истории сессии (`countToolUsage`). */
    usage: ReadonlyMap<string, number>;
  },
): ComposerToolsCatalog | undefined {
  const registry = source.toolRegistry;
  if (!registry) return undefined;
  const activeMcp = new Set(args.activeMcpServers);
  const groups = new Map<string, ComposerToolsCatalog['groups'][number]['tools']>();
  for (const tool of registry.list()) {
    if (isAlwaysOnTool(tool)) continue;
    const layer = tool.source ?? 'builtin';
    if (layer === 'mcp') {
      if (tool.mcpServer == null || !activeMcp.has(tool.mcpServer)) continue;
      if (!args.toolPredicates.mcp(tool)) continue;
    } else if (layer === 'plugin') {
      if (!args.toolPredicates.plugin(tool)) continue;
    } else if (!args.toolPredicates.builtin(tool)) {
      continue;
    }
    if (args.loaded.has(tool.name)) continue;
    const label = layer === 'mcp' ? `mcp:${tool.mcpServer}` : (tool.capabilities[0] ?? 'other');
    const list = groups.get(label) ?? [];
    list.push({ name: tool.name, description: tool.description });
    groups.set(label, list);
  }
  if (groups.size === 0) return undefined;
  return {
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, tools]) => ({
        label,
        tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
        usage: tools.reduce((sum, tool) => sum + (args.usage.get(tool.name) ?? 0), 0),
      })),
  };
}

/**
 * ADR-071 §2.3: тип провайдера сессии для резолва `auto` в read-only
 * диагностике (`getPromptInfo`), где нет объекта провайдера запроса.
 */
export function sessionProviderType(
  source: OrchestratorDepsSource,
  session: Session,
): string | undefined {
  const name = session.settings.provider;
  if (!name) return undefined;
  return source.providerLoader(name)?.type;
}

/**
 * ADR-071 §2.3: предикат доступности тула для режима `available` — тот же
 * `computeToolAvailability`, что использует permission-слой (ADR-070 §2.9.1).
 * В запрос попадают только тулы с `available: true`.
 */
export function availabilityPredicate(
  source: OrchestratorDepsSource,
  session: Session,
  sessionMode: SessionMode,
  planMode: PlanMode,
  planApproved: boolean,
  agentDef: AgentDefinition | undefined,
  workspaceReady: boolean,
): (tool: { name: string; capabilities: readonly string[] }) => boolean {
  const opts = {
    sessionMode,
    planMode,
    planApproved,
    mcpToolSettings: session.settings.mcpToolSettings,
    agentCapabilities: agentDef?.capabilities,
    runtimeDeps: source.runtimeDeps,
    workspaceReady,
    // PROP-124 §0: режим инстанса для SSH-ключей — в слое доступности
    // (адресные ssh-тулы недоступны в режиме `agent`).
    getSshMode: () => source.getSshMode?.() ?? 'tools',
    // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`) —
    // live (runtime-настройка), поэтому геттер, а не снимок.
    getTerminalEnabled: () => source.terminalService?.isEnabled() ?? true,
  };
  return (tool) => computeToolAvailability(tool.name, tool.capabilities, opts).available;
}

/**
 * ADR-071 §2.3/§2.6: единый резолвинг политик и выборки инструментов сессии.
 * Используется и при сборке запроса (`_processMessage`), и в диагностике
 * (`getPromptInfo`) — состав tools/mcp.tools не должен расходиться.
 */
export function buildToolSelection(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    activeMcpServers: Iterable<string>;
    providerType?: string;
    sessionMode: SessionMode;
    planMode: PlanMode;
    planApproved: boolean;
    /** ADR-075: задан ли рабочий каталог проекта (гейт `workspace` для file/shell/git). */
    workspaceReady: boolean;
    /** ADR-071 §2.6: chars-per-token модели (калибровка); не задан — дефолт 4. */
    tokenRatio?: number;
  },
): {
  toolsPolicy: Exclude<ToolsPolicy, 'auto'>;
  mcpPolicy: Exclude<ToolsPolicy, 'auto'>;
  toolsMode: Exclude<ToolsMode, 'auto'>;
  /** Каталог deferred-тулов (только в режиме `search`). */
  toolsCatalog?: ComposerToolsCatalog;
  /** Ленивая выборка — вызывается, когда реестр уже содержит MCP-тулы сессии. */
  select: () => ReturnType<ToolRegistry['selectForSession']>;
} {
  const {
    session, agentDef, effectiveAgentRole, activeMcpServers,
    providerType, sessionMode, planMode, planApproved, workspaceReady,
  } = args;
  const toolsPolicy = resolveToolsPolicy(source, session, providerType);
  const mcpPolicy = resolveMcpPolicy(source, session, providerType);
  // ADR-071 §2.3: встроенные и MCP фильтруются независимо — своя политика на слой.
  const availability = (toolsPolicy === 'available' || mcpPolicy === 'available')
    ? availabilityPredicate(source, session, sessionMode, planMode, planApproved, agentDef, workspaceReady)
    : undefined;
  // ADR-071 §2.6: admin-disabled исключаются всегда, независимо от политики.
  // ADR-090: плагинные инструменты — инстанс-локальный слой;
  // политика у них та же, что у встроенных (`tools.policy`), отдельного
  // `plugins.policy` нет. Admin-отключение (`tools.disabled`) действует всегда.
  const toolPredicates = {
    builtin: toolPredicate(source, toolsPolicy === 'available' ? availability : undefined),
    plugin: toolPredicate(source, toolsPolicy === 'available' ? availability : undefined),
    mcp: toolPredicate(source, mcpPolicy === 'available' ? availability : undefined),
  };
  const computeAllowed = (): ReturnType<ToolRegistry['selectForSession']> =>
    (source.toolRegistry && agentDef && effectiveAgentRole
      ? source.toolRegistry.selectForSession(activeMcpServers, toolPredicates)
      : { builtin: [], plugin: [], mcp: [] });
  // Режим предъявления: `auto` оценивает объём допустимого набора тулов в
  // токенах (политика + доступность, как в выборке) и выбирает `search` при
  // превышении порога.
  const allowed = computeAllowed();
  const allowedChars = JSON.stringify(allowed.builtin).length
    + JSON.stringify(allowed.plugin).length
    + JSON.stringify(allowed.mcp).length;
  const allowedTokens = estimateTokens(allowedChars, args.tokenRatio ?? DEFAULT_CHARS_PER_TOKEN);
  const requestedMode = resolveToolsMode(source, session);
  const threshold = source.toolsModeThreshold ?? 50_000;
  const toolsMode: Exclude<ToolsMode, 'auto'> = requestedMode === 'auto'
    ? (allowedTokens > threshold ? 'search' : 'direct')
    : requestedMode;
  const loaded = new Set(session.settings.deferredToolsLoaded ?? []);
  const select = (): ReturnType<ToolRegistry['selectForSession']> => {
    if (toolsMode === 'direct') {
      // В `direct` все тулы уже в запросе — `tool_search` бесполезен и не
      // показывается модели (в `search` остаётся как always-on).
      const keepDirect = (tool: { function: { name: string } }): boolean =>
        tool.function.name !== 'tool_search';
      return {
        builtin: allowed.builtin.filter(keepDirect),
        plugin: allowed.plugin.filter(keepDirect),
        mcp: allowed.mcp.filter(keepDirect),
      };
    }
    // `search`: always-on набор остаётся, deferred — только загруженные.
    const keep = (tool: ToolDefinition): boolean =>
      isAlwaysOnTool(tool) || loaded.has(tool.name);
    const filtered = {
      builtin: (tool: ToolDefinition) => toolPredicates.builtin(tool) && keep(tool),
      plugin: (tool: ToolDefinition) => toolPredicates.plugin(tool) && keep(tool),
      mcp: (tool: ToolDefinition) => toolPredicates.mcp(tool) && keep(tool),
    };
    return source.toolRegistry && agentDef && effectiveAgentRole
      ? source.toolRegistry.selectForSession(activeMcpServers, filtered)
      : { builtin: [], plugin: [], mcp: [] };
  };
  const toolsCatalog = toolsMode === 'search'
    ? buildToolsCatalog(source, {
      toolPredicates,
      activeMcpServers,
      loaded,
      usage: countToolUsage(session.messages),
    })
    : undefined;
  return {
    toolsPolicy,
    mcpPolicy,
    toolsMode,
    ...(toolsCatalog ? { toolsCatalog } : {}),
    select,
  };
}

/**
 * ADR-070 §2.1/§2.5: единая сборка `ComposerContext` для `compose`/`manifest`.
 * `toolSelection` (для манифеста `tools`/`plugin.tools`/`mcp.tools`)
 * передаётся только диагностикой; `project` — уже загруженный проект
 * (ADR-071 §2.4).
 */
export function buildComposerContext(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    agentDef: AgentDefinition | undefined;
    effectiveAgentRole: string | undefined;
    workingDir: string;
    /** Корень проекта (`project.workspace`, абсолютный) — блок `session.info` (ADR-114). */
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
    toolSelection?: ReturnType<ToolRegistry['selectForSession']>;
    debugCollector?: DebugCollector;
    /** ADR-126 §5: каталог скиллов (stable/volatile-блоки). */
    skillsCatalog?: ComposerSkillsCatalog;
    /** ADR-069 §2.1/§3: проектные инструкции (merged chain AGENTS.md). */
    instructions?: ComposerInstructions;
    /** ADR-051: в сессии активно расписание — добавляет статическое описание Scheduler. */
    schedulerActive?: boolean;
    /** Интервью уместно в этом ходе (первое сообщение сессии от пользователя). */
    interviewEligible?: boolean;
    /** ADR-051: текущий ход инициирован планировщиком. */
    schedulerCurrentTurn?: boolean;
    /** ADR-090: «вопрос хода» (текст сообщения пользователя). */
    query?: string;
    /** ADR-090: идентификатор хода (`streamId`). */
    turnId?: string;
    /** Фоновая работа разрешена (`isBackgroundEnabled()`) — блок `background`. */
    backgroundAvailable?: boolean;
    /** ADR-160: выбранный провайдер памяти (`null` — памяти нет). */
    memoryProvider?: string | null;
    /** ADR-160: имена всех активных провайдеров памяти. */
    memoryProviders?: string[];
  },
): ComposerContext {
  const {
    session, agentDef, effectiveAgentRole, workingDir, projectRoot, language, summaryContent,
    toolsPolicy, mcpPolicy, toolsMode, toolsCatalog, sessionMode, tokenRatio, mcpServers, project, toolSelection, debugCollector,
    skillsCatalog, instructions, schedulerActive, interviewEligible, schedulerCurrentTurn,
    query, turnId, backgroundAvailable,
  } = args;
  // ADR-160: политика памяти — выбранный провайдер и набор всех активных
  // провайдеров (по нему композер отличает блоки провайдеров памяти).
  const memoryResolution = resolveMemoryProvider({
    project: project ?? null,
    defaultProvider: source.memoryDefaultProvider,
    registry: source.memoryProviders,
  });
  const memoryProvider = args.memoryProvider !== undefined
    ? args.memoryProvider
    : memoryResolution.provider;
  const memoryProviders = args.memoryProviders ?? source.memoryProviders.names();
  return {
    session,
    agentDef,
    agentRole: effectiveAgentRole,
    agentContextFile: agentDef?.contextFile,
    workingDir,
    // ADR-114: корень проекта — в `session.info` рядом с рабочим каталогом
    // сессии, если сессия работает в worktree.
    ...(projectRoot ? { projectRoot } : {}),
    language,
    routingEnabled: !!source.router && session.settings.routingEnabled !== false,
    gatewayEnabled: !!source.gatewayConfig,
    // Блок `content.rules` — правила защиты от prompt injection: гейт
    // повторяет включённость защиты (`security.promptInjection.enabled`).
    // Набор инструментов в запросе **не** гейт: в основном ходе composer
    // собирается до `select()`, и блок иначе не попадал в промпт.
    contentRulesEnabled: source.securityConfig.promptInjection.enabled !== false,
    historyMessages: session.messages,
    userId: session.userId,
    showInterview: session.settings.showInterview,
    interviewEligible,
    memoryProvider,
    memoryProviders,
    // ADR-160: локальные имена тулов плагина — для подстановки
    // `{{tool:<local>}}` в текстах блоков с provenance `plugin:<name>`.
    pluginLocalTools: (plugin) =>
      (source.toolRegistry?.listPlugin(plugin) ?? [])
        .map((tool) => pluginToolLocalName(tool.name, plugin))
        .filter((name): name is string => name !== undefined),
    backgroundAvailable: backgroundAvailable ?? false,
    stickyNotes: session.stickyNotes,
    summaryContent: summaryContent || undefined,
    tools: toolSelection
      ? toolSelection.builtin as unknown as Array<Record<string, unknown>>
      : undefined,
    // ADR-090: слой плагинных тулов (volatile, вне stable-префикса) — та же
    // выборка, что уходит в запрос (`process-setup`: builtin → plugin → mcp).
    // Мок/внешняя реализация реестра может не отдавать слой `plugin`.
    pluginTools: toolSelection && toolSelection.plugin && toolSelection.plugin.length > 0
      ? toolSelection.plugin as unknown as Array<Record<string, unknown>>
      : undefined,
    mcpTools: toolSelection
      ? toolSelection.mcp as unknown as Array<Record<string, unknown>>
      : undefined,
    toolsPolicy,
    mcpPolicy,
    ...(toolsMode ? { toolsMode } : {}),
    ...(toolsCatalog ? { toolsCatalog } : {}),
    ...(sessionMode ? { sessionMode } : {}),
    // Долги Д3: бюджет символов плагинного блока (иначе — дефолт композера).
    ...(source.promptBlockMaxChars !== undefined
      ? { promptBlockMaxChars: source.promptBlockMaxChars }
      : {}),
    adminDisabled: source.toolsDisabled,
    envDeps: source.runtimeDeps,
    // ADR-135/PROP-135: среда исполнения — блок `[СРЕДА ИСПОЛНЕНИЯ]`.
    environmentKind: source.environmentKind,
    tokenRatio,
    mcpServers,
    project,
    debugCollector,
    skillsCatalog,
    instructions,
    schedulerActive,
    schedulerCurrentTurn,
    ...(query ? { query } : {}),
    ...(turnId ? { turnId } : {}),
  };
}

/**
 * ADR-069 §5.2: политика threat-scan проектных инструкций — та же, что у
 * tool-контента (ADR-036), с учётом runtime-тумблера безопасности.
 */
export function instructionsInjectionPolicy(
  source: OrchestratorDepsSource,
): { enabled: boolean; mode: InjectionPolicy } {
  const injection = source.securityConfig.promptInjection;
  return {
    enabled: injection?.enabled ?? true,
    mode: (injection?.mode ?? 'flag') as InjectionPolicy,
  };
}

/**
 * ADR-069 §2.1/§7: резолвит проектные инструкции для сессии.
 *
 * - только при `project.workspace` (ADR-040: сессия без проекта инструкции не грузит);
 * - `session.settings.systemPrompt` override → инструкции не добавляются (как
 *   каталог скиллов ADR-126);
 * - кап — от окна модели (ADR-069 §5.1), окно резолвится как в провайдере;
 * - ADR-069 §3.5/R5: при заданном `turnId` результат мемоизируется на время
 *   хода (последний ход на сессию; ключ включает workspace/модель/язык/
 *   injection/projectId) — повторные вызовы внутри хода не дёргают резолвер.
 */
export async function resolveProjectInstructions(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    project: Project | null;
    workingDir: string;
    model?: string;
    language: string;
    signal?: AbortSignal;
    /** ADR-069 §3.5/R5: id хода для мемоизации внутри хода. */
    turnId?: string;
  },
): Promise<ResolvedProjectInstructions | undefined> {
  const resolver = source.instructionsResolver;
  if (!resolver) return undefined;
  // ADR-040: без project.workspace проектный контекст недоступен.
  if (!args.project?.workspace) return undefined;
  // ADR-126 §5/ADR-069 §9.2: override заменяет system prompt целиком.
  if (args.session.settings.systemPrompt?.trim()) return undefined;

  const model = args.model || args.session.settings.model || '';
  // Проектное переопределение лимитов (`project.instructions`) — верхний слой;
  // runtime-патч инстанса (`settings.json`/PG) — следующий. Эффективный кап
  // резолвится одним швом (project > runtime > config > default) и в резолвере,
  // и в live-состоянии — поэтому в мемо-ключ попадает итоговый `maxChars`.
  const projectLimits = args.project?.instructions;
  const runtimeLimits = source.instructionsLimits?.getRuntime();
  const effective = source.instructionsLimits
    ? source.instructionsLimits.resolveWithProject(projectLimits).value
    : resolveEffectiveInstructionsLimits({ project: projectLimits, runtime: runtimeLimits }).value;
  const input = {
    workingDir: args.workingDir,
    contextWindow: resolveModelContextWindow(model, source.optimizer),
    model,
    language: args.language,
    projectId: args.session.projectId ?? args.project.id,
    injection: instructionsInjectionPolicy(source),
    signal: args.signal,
    maxChars: effective.maxChars,
    limits: runtimeLimits,
    projectLimits,
  };

  if (!args.turnId) return resolveProjectInstructionsUncached(source, resolver, input);

  const memoKey = instructionsMemoKey(input);
  const memo = source.instructionsTurnMemo.get(args.session.id);
  if (memo && memo.turnId === args.turnId && memo.key === memoKey) return memo.result;

  const result = await resolveProjectInstructionsUncached(source, resolver, input);
  if (
    source.instructionsTurnMemo.size >= MAX_INSTRUCTIONS_TURN_MEMO &&
    !source.instructionsTurnMemo.has(args.session.id)
  ) {
    const oldest = source.instructionsTurnMemo.keys().next().value;
    if (oldest !== undefined) source.instructionsTurnMemo.delete(oldest);
  }
  source.instructionsTurnMemo.set(args.session.id, { turnId: args.turnId, key: memoKey, result });
  return result;
}

/** Ключ мемоизации хода — все входы, влияющие на результат. */
export function instructionsMemoKey(input: {
  workingDir: string;
  contextWindow: number;
  model: string;
  language: string;
  projectId?: string;
  injection: { enabled: boolean; mode: InjectionPolicy };
  maxChars?: number;
}): string {
  return instructionsMemoKeyFn(input);
}

/** Резолв без per-turn мемоизации (кэш уровня резолвера при этом работает). */
export async function resolveProjectInstructionsUncached(
  source: OrchestratorDepsSource,
  resolver: ProjectInstructionsResolver,
  input: {
    workingDir: string;
    contextWindow: number;
    language: string;
    projectId?: string;
    injection: { enabled: boolean; mode: InjectionPolicy };
    signal?: AbortSignal;
    maxChars?: number;
    /** Runtime-патч лимитов инстанса (слой «runtime» приоритета). */
    limits?: Partial<InstructionsLimits>;
    /** Проектное переопределение лимитов (`project.instructions`). */
    projectLimits?: ProjectInstructionsSettings;
  },
): Promise<ResolvedProjectInstructions | undefined> {
  let result;
  try {
    result = await resolver.resolve({
      workspace: input.workingDir,
      contextWindow: input.contextWindow,
      language: input.language,
      projectId: input.projectId,
      signal: input.signal,
      injection: input.injection,
      limits: input.limits,
      projectLimits: input.projectLimits,
    });
  } catch (e) {
    warning('ORCHESTRATOR', `Не удалось загрузить проектные инструкции: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  if (!result.content) return undefined;

  const loaded = result.files.filter((file) => !file.blocked);
  const provenance = loaded.map((file) => file.path).join(', ') || undefined;
  const status = loaded.some((file) => file.truncated) ? 'truncated' : 'loaded';
  return {
    instructions: { content: result.content, provenance, status },
    content: result.content,
    files: result.files,
    ...(result.totalChars !== undefined ? { totalChars: result.totalChars } : {}),
    ...(result.totalRawChars !== undefined ? { totalRawChars: result.totalRawChars } : {}),
    ...(result.totalLimited !== undefined ? { totalLimited: result.totalLimited } : {}),
  };
}

/**
 * ADR-071 §2.2: данные MCP-серверов для промпта (`mcp.servers`/`mcp.status` —
 * volatile). Возвращает **все** настроенные серверы, включая отключённые (с
 * уровнем и причиной): в `mcp.servers` Composer кладёт только включённые, в
 * `mcp.status` — все. `undefined`, если менеджера нет или список пуст.
 */
export function collectComposerMcpServers(
  source: OrchestratorDepsSource,
  decisions: McpScopeDecision[],
): ComposerMcpServer[] | undefined {
  const manager = source.mcpManager;
  if (!manager) return undefined;
  if (decisions.length === 0) return undefined;

  return decisions.map((decision) => {
    const name = decision.name;
    const status = resolveMcpServerStatus(source, name, decision.enabled);

    const description = manager.getServerDescription(name);
    const instructions = manager.getServerInstructions(name);
    const tools = manager.getServerTools(name) ?? [];
    // PROP-125: причина недоступности/деградации сервера (без секретов) —
    // попадает в блок `mcp.status` промпта.
    const error = manager.getServerError?.(name);
    // Advisory: признаки prompt injection в контенте MCP (детектор в менеджере);
    // в промпт идёт только WARN-строка, сам контент не меняется.
    const serverFlags = manager.getServerContentFlags?.(name);

    return {
      name,
      level: decision.level,
      ...(description ? { description } : {}),
      ...(instructions ? { instructions } : {}),
      tools: tools.map((tool) => {
        const toolFlags = manager.getToolContentFlags?.(`${name}_${tool.name}`);
        return {
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(toolFlags ? { suspicious: { matches: toolFlags.matches } } : {}),
        };
      }),
      status,
      ...(decision.reason ? { disabledReason: decision.reason } : {}),
      ...(error ? { error } : {}),
      ...(serverFlags ? { suspicious: { matches: serverFlags.matches } } : {}),
    };
  });
}

/**
 * ADR-070 §2.5: read-only диагностика состава системного промпта для API/UI.
 * Возвращает манифест (тот же обход, что и `compose`), состояние промпта
 * активного агента и `promptMeta` последнего ответа. Побочных эффектов нет:
 * `promptStates` не пишется, `captureSystemPromptParts` не вызывается.
 */
export async function getPromptInfo(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<PromptDiagnostics> {
  const effectiveAgentRole = source.resolveEffectiveAgentRole(session.settings.agentRole);
  const agentDef = source.resolveAgentDefinition(effectiveAgentRole);
  // ADR-071 §2.4: проект загружаем один раз — для рабочего каталога и Composer.
  const project = await source.loadProject(session);
  // ADR-114 §3.2: диагностика **не** должна падать из-за исчезнувшего
  // каталога worktree (ход — fail-closed, здесь только read-only отчёт):
  // показываем fallback-каталог, а каталог привязки — в подсказке.
  let workingDir: string;
  try {
    workingDir = await source.resolveWorkingDir(session, project);
  } catch (e) {
    if (!(e instanceof WorktreeDirectoryMissingError)) throw e;
    workingDir = source.defaultWorkingDir;
  }
  const projectRoot = await source.resolveProjectWorkspace(session, project);
  const workspaceReady = projectRoot !== null;
  const language = session.settings.language || 'ru';

  const optimizedMessages = source.optimizer
    ? source.optimizer.getMessagesForLlm(session)
    : session.messages;
  const summaryContentRaw = optimizedMessages
    .filter((m) => m.role === MessageRole.SUMMARY)
    .map((m) => m.content)
    .join('\n\n');
  // ADR-119: манифест отражает реальные слои запроса — резюме уходит из
  // системного блока в user-чекпоинт, когда хвост начинается с assistant
  // (см. `process-setup`).
  const summaryContent = resolveHistoryNormalization({
    messages: optimizedMessages,
    summaryContent: summaryContentRaw,
  }).summaryContent;

  // ADR-071 §2.1/§2.3/§2.4: тот же per-session список инструментов, что уходит в
  // запрос (`_processMessage`) — встроенные + MCP эффективного набора сессии
  // (instance defaultOn ∪ project defaultOn ∪ session enabled − opt-out);
  // в режиме `available` — только доступные (mode/role/mcpToolSettings).
  const mcpDecisions = source.resolveMcpDecisions(session, project);
  const activeMcpServers = mcpDecisions.filter((d) => d.enabled).map((d) => d.name);
  const planMode: PlanMode = session.settings.planMode ?? source.defaultPlanMode ?? 'auto';
  const sessionMode: SessionMode = session.mode ?? 'act';
  const planApproved = Boolean(session.planApproved);
  const providerType = sessionProviderType(source, session);
  // ADR-071 §2.6: chars-per-token модели (калибровка) для оценок токенов.
  const tokenRatio = (await source.loadTokenRatio(session.settings.model)) ?? DEFAULT_CHARS_PER_TOKEN;
  const { toolsPolicy, mcpPolicy, toolsMode, toolsCatalog, select } = buildToolSelection(source, {
    session, agentDef, effectiveAgentRole, activeMcpServers, providerType,
    sessionMode, planMode, planApproved, workspaceReady, tokenRatio,
  });
  const toolSelection = select();

  // ADR-070 §2.5 + ADR-071 §2.1/§2.3 + ADR-090: манифест отражает реальные
  // слои запроса — `tools` (встроенные), `plugin.tools` (плагинные тулы) и
  // `mcp.tools` (MCP сессии); тир `tools` зависит от `tools.policy`, слои
  // `plugin.tools`/MCP всегда volatile.
  // ADR-126 §5: каталог скиллов — тем же путём, что и в запросе.
  const skillsCatalog = await source.collectSkillsCatalog({
    session,
    agentDef,
    effectiveAgentRole,
    workingDir,
    permissionConfig: await source.effectivePermission(session),
    project,
  });
  // ADR-069 Фаза 1: те же проектные инструкции, что и в запросе (манифест).
  const projectInstructions = await source.resolveProjectInstructions({
    session,
    project,
    workingDir,
    model: session.settings.model,
    language,
  });
  const schedulerActive = await source.resolveSchedulerActive(session);
  const ctx: ComposerContext = buildComposerContext(source, {
    session, agentDef, effectiveAgentRole, workingDir, projectRoot, language, summaryContent,
    toolsPolicy, mcpPolicy, toolsMode, toolsCatalog, sessionMode, tokenRatio,
    // ADR-071 §2.2: блоки `mcp.servers`/`mcp.status` — все серверы эффективного набора.
    mcpServers: collectComposerMcpServers(source, mcpDecisions),
    project,
    toolSelection,
    skillsCatalog,
    instructions: projectInstructions?.instructions,
    schedulerActive,
    // Интервью-блок в диагностике — по истории сессии (нет явного хода).
    interviewEligible: source.interviewEligible(session, undefined, {
      agentDef, sessionMode, planMode, planApproved, workspaceReady,
    }),
    schedulerCurrentTurn: source.schedulerCurrentTurn(session),
    // ADR-090: в диагностике «вопрос хода» — последнее
    // пользовательское сообщение истории (явного хода нет).
    query: resolveTurnQueryFn(session),
    // Манифест отражает реальный промпт: то же правило фоновой работы.
    backgroundAvailable: source.isBackgroundEnabled(),
  });

  const manifest = await source.composer.manifest(ctx);
  const promptState = session.promptStates?.[agentKeyOf(effectiveAgentRole)] ?? null;
  const lastPromptMeta = lastPromptMetaFn(session, effectiveAgentRole);
  const history = buildPromptHistoryInfoFn(session, effectiveAgentRole, tokenRatio);
  // ADR-071 §2.6 / ADR-160: per-tool данные для таблицы статистики — встроенные
  // инструменты (`listBuiltin`) и все активные плагинные (`listPlugin`).
  // Доступность считается тем же `computeToolAvailability`, что и в запросе;
  // admin-disabled помечается отдельной причиной и имеет приоритет.
  const toToolDetail = (
    tool: ToolDefinition,
    detailSource: PromptToolDetail['source'],
  ): PromptToolDetail => {
    const availability = computeToolAvailability(tool.name, tool.capabilities, {
      sessionMode,
      planMode,
      planApproved,
      mcpToolSettings: session.settings.mcpToolSettings,
      agentCapabilities: agentDef?.capabilities,
      runtimeDeps: source.runtimeDeps,
      workspaceReady,
      // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`).
      getSshMode: () => source.getSshMode?.() ?? 'tools',
      // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`).
      getTerminalEnabled: () => source.terminalService?.isEnabled() ?? true,
    });
    const adminDisabled = isAdminDisabled(source, tool);
    // chars = JSON.stringify LLM-определения (тот же расчёт, что слой `tools`).
    const chars = JSON.stringify(source.toolRegistry!.toLLM(tool)).length;
    const reason: PromptToolDetail['reason'] = adminDisabled
      ? 'admin_disabled'
      : availability.reason;
    return {
      name: tool.name,
      capabilities: [...tool.capabilities],
      available: !adminDisabled && availability.available,
      ...(reason ? { reason } : {}),
      source: detailSource,
      chars,
      estTokens: estimateTokens(chars, tokenRatio),
      ratio: tokenRatio,
      ...(adminDisabled ? { adminDisabled: true } : {}),
    };
  };
  const builtinToolsDetail = (source.toolRegistry?.listBuiltin() ?? [])
    .map((tool) => toToolDetail(tool, 'built-in'));
  const pluginToolsDetail = (source.toolRegistry?.listPlugin() ?? [])
    .map((tool) => toToolDetail(tool, 'plugin'));
  const toolsDetail: PromptToolDetail[] = [...builtinToolsDetail, ...pluginToolsDetail];
  return { manifest, history, promptState, lastPromptMeta, toolsDetail };
}
