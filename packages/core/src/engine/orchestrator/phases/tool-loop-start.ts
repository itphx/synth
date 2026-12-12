/**
 * ADR-095 (шаг O3): **пролог хода** — всё, что оркестратор резолвит до цикла
 * Tool Use: принципал хода и проектные ограничения агента, контекст authority,
 * рабочий каталог и привязка к worktree, периметр сессии, режимы, хук
 * `message_received`, права, профили исполнения/браузера, доступность внешних
 * программ и ранние выходы хода (системные сообщения, `/`-команды,
 * micro-first).
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: порядок
 * резолвов, условий, публикаций и side-effect'ов сохранён дословно. Внутренние
 * `this._X` заменены явными зависимостями (`ToolLoopStartDeps`), а «ход не
 * начинается» возвращается значением (`kind: 'stop'` с готовым результатом
 * хода), не `return` изнутри фазы: два прежних ранних выхода (агент вне
 * allowlist проекта — `agent_forbidden`, исчезнувший каталог worktree) уходят
 * наружу тем же результатом, что возвращал `_processMessage`.
 *
 * Значения, которые ход меняет **дальше** (смена режима/проекта внутри
 * `_processMessage`), едут в состоянии фазы и остаются `let` у вызывающего —
 * поэтому `ToolLoopStartState` содержит и `const`-резолвы, и стартовые значения
 * переопределяемых полей.
 */
import type {
  AgentDefinition,
  AuthorityPrincipal,
  EventType,
  Message,
  MessageReceivedKind,
  PermissionConfig,
  PlanMode,
  Project,
  ReasoningLevel,
  Session,
  SessionMode,
  SessionWorktree,
} from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import { DebugCollector } from '../../../debug.js';
import type { ProjectStoreLike } from '../../../storage/project-store.js';
import type { HookBus } from '../../hooks/hook-bus.js';
import { PermissionEvaluator } from '../../permission/evaluator.js';
import { DEFAULT_AGENT_ID } from '../../agents/index.js';
import { resolveTurnPrincipal } from '../../authority/principal.js';
import { deriveSessionParticipants } from '../../authority/participants.js';
import { resolveTurnMode } from '../../authority/mode.js';
import { createAuthorityTurnContext, type AuthorityTurnContext } from '../../authority/turn.js';
import {
  isAgentAllowedInProject,
  projectDefaultAgentIfAllowed,
  resolveProjectConstraints,
} from '../../../models/project-llm.js';
import {
  resolveBrowserProfile,
  resolveExecutionProfile,
  type ExecutionProfileCatalog,
  type ExecutionProfileResolution,
} from '../../../execution/profile-binding.js';
import { WorktreeDirectoryMissingError } from '../../worktree/errors.js';
import { t as sm } from '../../system-messages.js';
import { warning } from '../../../logger.js';
import type { LlmFailureContext } from '../errors.js';
import type { ProcessEarlyArgs, ProcessEarlyResult } from './process-early.js';

/**
 * Лимит шагов агента по умолчанию: у агента без `maxSteps` лимита нет
 * (`Infinity`). Константа живёт рядом со своим единственным читателем —
 * прологом хода (раньше — в фасаде `engine/orchestrator.ts`).
 */
const DEFAULT_MAX_ITERATIONS = Number.POSITIVE_INFINITY;

/** Результат фаз `_processMessage` (структурно = `ProcessMessageResult`). */
export interface ToolLoopStartOutcome {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
  retryAfterMs?: number;
}

/**
 * Зависимости пролога — среда оркестратора явно.
 *
 * Значения-снимки (`projectStore`, каталоги профилей, `defaultPlanMode`) едут
 * как есть, функции-швы — замыканиями сборщика депсов фасада, поэтому модуль не
 * знает класса и не держит ссылки на него.
 */
export interface ToolLoopStartDeps {
  /** Эффективная роль агента (алиасы реестра). */
  resolveEffectiveAgentRole: (agentRole: string | undefined) => string | undefined;
  /** Идентичность тулов проектов/сессий: id, роли профиля, группы принципала. */
  resolveToolPrincipal: (
    session: Session,
    turnPrincipal?: AuthorityPrincipal,
  ) => Promise<{ userId: string; roles: string[]; groups: string[] }>;
  /** Проект сессии (ADR-071 §2.4); `null` — стора нет. */
  projectStore: ProjectStoreLike | null;
  /** Публикация события в канал сессии (`session.policy.model_substituted`). */
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
  /** Общий обработчик сбоя хода (durable-причина + `stream.error`, ADR-041/ADR-150). */
  handleLlmFailure: (
    sessionId: string,
    streamId: string,
    error: unknown,
    attempt?: number,
    ctx?: LlmFailureContext,
  ) => Promise<ToolLoopStartOutcome>;
  /** Рабочий каталог сессии и привязка к worktree одним чтением (ADR-114 §3). */
  resolveSessionWorkingDir: (
    session: Session,
    project?: Project | null,
  ) => Promise<{ workingDir: string; worktree?: SessionWorktree }>;
  /** Рабочий каталог проекта — гейт `workspace` (ADR-075). */
  resolveProjectWorkspace: (session: Session, project?: Project | null) => Promise<string | null>;
  /** Периметр сессии: рабочий каталог + корень проекта (ADR-114). */
  resolveAllowedRoots: (workingDir: string, projectRoot: string | null) => string[] | undefined;
  /** Базовый плановый режим инстанса (настройка сессии приоритетнее). */
  defaultPlanMode: PlanMode | undefined;
  /** Шина хуков (ADR-030); `null` — хуков нет. */
  hooks: HookBus | null;
  /** Эффективные правила прав сессии (ADR-029). */
  effectivePermission: (session: Session) => Promise<PermissionConfig>;
  /** Эвалуатор прав с хуками authority (ADR-106 Ф4). */
  createPermissionEvaluator: (config: PermissionConfig) => PermissionEvaluator;
  /** Определение агента по роли (фоллбек на дефолтного — `assistant`). */
  resolveAgentDefinition: (agentRole: string | undefined) => AgentDefinition | undefined;
  /** Каталоги профилей исполнения и браузера (PROP-135). */
  executionProfileCatalog: ExecutionProfileCatalog | undefined;
  browserProfileCatalog: ExecutionProfileCatalog | undefined;
  /** Перечитать доступность внешних программ перед ходом (ADR-070 §2.9.1/ADR-077). */
  refreshRuntimeDeps: () => Promise<void>;
  /** Ранние выходы хода (ADR-095 шаг 6b-1) — фаза `process-early`. */
  runProcessEarly: (args: ProcessEarlyArgs) => Promise<ProcessEarlyResult | null>;
  /** Авто-именирование сессии после раннего ответа (провайдер резолвится в фасаде). */
  autoTitleAfterEarlyResponse: (session: Session) => void;
}

/** Входы пролога хода. */
export interface ToolLoopStartArgs {
  session: Session;
  message: Message;
  signal: AbortSignal;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  attempt: number | undefined;
}

/**
 * Состояние, с которым ход входит в цикл Tool Use.
 *
 * Поля, которые `_processMessage` переопределяет по ходу (проект/workspace,
 * режимы, права), вызывающий держит в `let` — значения отсюда стартовые.
 */
export interface ToolLoopStartState {
  streamId: string;
  effectiveAgentRole: string | undefined;
  author: string;
  turnPrincipal: AuthorityPrincipal;
  toolPrincipal: { userId: string; roles: string[]; groups: string[] };
  projectForState: Project | null;
  authorityTurn: AuthorityTurnContext;
  streamStartedAt: number;
  debugCollector: DebugCollector;
  workingDir: string;
  sessionWorktree: SessionWorktree | undefined;
  projectRoot: string | null;
  workspaceReady: boolean;
  allowedRoots: string[] | undefined;
  planMode: PlanMode;
  sessionMode: SessionMode;
  planApproved: boolean;
  effectivePermissionConfig: PermissionConfig;
  permissionEvaluator: PermissionEvaluator;
  agentDef: AgentDefinition | undefined;
  maxIterations: number;
  effectiveReasoningLevel: ReasoningLevel | undefined;
  executionProfileResolution: ExecutionProfileResolution;
  browserProfileResolution: ExecutionProfileResolution;
}

/**
 * Исход пролога: `go` — состояние хода собрано, можно строить запрос;
 * `stop` — ход не начинается, вызывающий возвращает `result` как есть.
 */
export type ToolLoopStartResult =
  | { kind: 'go'; state: ToolLoopStartState }
  | { kind: 'stop'; result: ToolLoopStartOutcome };

/**
 * Собрать состояние хода до цикла Tool Use.
 *
 * Ранние выходы (запрещённый агент проекта, исчезнувший worktree, ранний ответ
 * микро-слоя/локальной команды) возвращаются `kind: 'stop'`.
 */
export async function runToolLoopStart(
  args: ToolLoopStartArgs,
  deps: ToolLoopStartDeps,
): Promise<ToolLoopStartResult> {
  const { session, message, signal, publishChunk, attempt } = args;
  const streamId = (message.metadata?.stream_id as string) || 'unknown';
  let effectiveAgentRole = deps.resolveEffectiveAgentRole(
    message.agentRole || session.settings.agentRole,
  );
  const author = message.author || 'unknown';
  // ADR-106 Ф4: принципал хода — зафиксирован **при приёме ввода**
  // (постановка сообщения в очередь). При исполнении из `pendingMessages`
  // он не пересчитывается «от текущего» владельца сессии; для старых
  // сообщений без принципала — совместимый fallback (владелец сессии).
  const turnPrincipal = resolveTurnPrincipal(session, message);
  // Идентичность для тулов проектов/сессий (list_projects/get_project/
  // list_sessions): владелец сессии, роли профиля и группы принципала хода.
  // Elevated (ADMIN/LEAD) расширяет видимость; нет профиля — пустые роли
  // (fail-closed). ADR-140 Ф2: группы — снимок из принципала хода.
  const toolPrincipal = await deps.resolveToolPrincipal(session, turnPrincipal);
  // ADR-071 §2.4: проект сессии — носитель project-скоупа MCP; загружаем один
  // раз: нужен рабочему каталогу, state-сообщениям, резолвингу MCP и Composer.
  let projectForState: Project | null = null;
  if (session.projectId && deps.projectStore) {
    try {
      projectForState = await deps.projectStore.load(session.projectId);
    } catch {
      projectForState = null;
    }
  }
  // п.13: агент вне проектного allowlist (`project.llm.allowedAgents`).
  //
  // Список могли сузить уже после создания сессии — тогда следующей ход
  // должен либо тихо уйти на дефолт проекта (если он задан и сам разрешён),
  // либо **не начаться** (`agent_forbidden`, fail-closed): иначе ограничение
  // проекта обходилось бы любой старой сессией.
  //
  // Место — здесь, а не в `process-setup`: агент определяет промпт, набор
  // тулов и лимиты шагов, поэтому подмена/отказ возможны только до сборки
  // хода. Правило — тот же резолвер, что у HTTP-границы (`resolveProjectConstraints`).
  const projectLlmConstraints = resolveProjectConstraints(projectForState);
  if (
    projectLlmConstraints
    && !isAgentAllowedInProject(projectLlmConstraints, effectiveAgentRole)
  ) {
    const requestedAgent = effectiveAgentRole;
    const fallbackAgent = projectDefaultAgentIfAllowed(projectLlmConstraints);
    if (fallbackAgent) {
      effectiveAgentRole = deps.resolveEffectiveAgentRole(fallbackAgent);
      warning(
        'ORCHESTRATOR',
        `агент ${requestedAgent ?? '(default)'} не разрешён в проекте — применён дефолт проекта ${effectiveAgentRole}`,
      );
      deps.publish(session.id, 'session.policy.model_substituted', {
        session_id: session.id,
        project_id: session.projectId,
        // Вид подмены — `agent`: пара в `requested`/`applied` пустая (`null`),
        // чтобы payload читался одинаково для обоих видов
        // (`SessionPolicySubstitutedEventData`).
        kind: 'agent',
        requested: { agent: requestedAgent ?? null, provider: null, model: null },
        applied: { agent: effectiveAgentRole ?? null, provider: null, model: null },
        source: 'project',
      });
    } else {
      return {
        kind: 'stop',
        result: await deps.handleLlmFailure(
          session.id,
          streamId,
          new Error(sm('router.agent_forbidden', { agent: requestedAgent ?? DEFAULT_AGENT_ID })),
          attempt,
          {
            durationMs: 0,
            model: session.settings.model,
            providerName: session.settings.provider ?? '',
            agentRole: requestedAgent,
            errorType: 'agent_forbidden',
          },
        ),
      };
    }
  }
  // ADR-106 Ф4 (шаг B2): контекст хода — **один раз на ход**. Вместе с
  // принципалом (шаг A) он несёт участников сессии и роль принципала среди
  // них: потолок сессии зависит от роли, а считается один раз на ход —
  // сообщение другого участника потолок начатого хода не меняет.
  // PROP-133 §1: проект сессии — по нему роль принципала считает единый
  // резолвер доступа (гранты по группе, режим «всем пользователям»).
  const authorityTurn: AuthorityTurnContext = createAuthorityTurnContext({
    sessionId: session.id,
    principal: turnPrincipal,
    turnId: streamId,
    ...(effectiveAgentRole ? { agentId: effectiveAgentRole } : {}),
    participants: deriveSessionParticipants(session, projectForState),
    project: projectForState,
    // ADR-140 Ф2: группы пользователя — снимок из принципала хода
    // (у старых принципалов поля нет — «групп нет», fail-closed).
    groups: turnPrincipal.groups ?? [],
  });
  // ADR-070 §2.6: старт прогона — для per-message duration_ms (полная
  // длительность у финального сообщения потока, включая tool-chain).
  const streamStartedAt = Date.now();
  // ADR-118 §4: тайминги шага (число чанков, моменты первого/последнего) —
  // в `step.finished.timings`. Счётчик заводится на каждый шаг хода.
  const debugCollector = new DebugCollector(session.settings.debugEnabled);
  // ADR-114 §3: рабочий каталог сессии и её привязка к worktree (одним
  // чтением). Привязка нужна тулам (containment от каталога worktree,
  // поиск записи реестра git), каталог — permission-слою и file/shell-тулам.
  let workingDir: string;
  let sessionWorktree: SessionWorktree | undefined;
  try {
    ({ workingDir, worktree: sessionWorktree } = await deps.resolveSessionWorkingDir(session, projectForState));
  } catch (e) {
    // ADR-114 §3.2: каталог привязанного worktree исчез — ход **не стартует**
    // (тихий фоллбек в `project.workspace` запрещён), и повтор не поможет:
    // ошибка уходит через общий обработчик сбоя хода (`canRetry: false`).
    if (!(e instanceof WorktreeDirectoryMissingError)) throw e;
    return {
      kind: 'stop',
      result: await deps.handleLlmFailure(session.id, streamId, e, attempt, {
        durationMs: Date.now() - streamStartedAt,
        model: session.settings.model,
        providerName: session.settings.provider,
        agentRole: effectiveAgentRole,
      }),
    };
  }
  // ADR-075: permission-гейт `workspace` — file/shell/git-тулы блокируются,
  // пока у проекта не задан рабочий каталог. `workingDir` при этом всё равно
  // резолвится (fallback default) — он нужен промпту/контексту, но путь
  // инструментов остаётся невалидным до появления workspace.
  // Дальше эти значения переопределяет вызывающий (`_processMessage`: тулы
  // `project_*`/`worktree`, выдача гранта) — здесь они стартовые, поэтому
  // объявлены `const`; в состоянии уезжает их текущее значение.
  const projectRoot = await deps.resolveProjectWorkspace(session, projectForState);
  const workspaceReady = projectRoot !== null;
  // Периметр сессии (ADR-114): сессия в worktree считает «своими» и рабочий
  // каталог worktree, и корень проекта (`project.workspace`) — как в opencode
  // (`FileAccess.resolve`: internal = location.directory ИЛИ project worktree).
  const allowedRoots = deps.resolveAllowedRoots(workingDir, projectRoot);

  // ADR-025: режим Plan/Act — runtime-состояние сессии + строгость из настроек
  const planMode: PlanMode = session.settings.planMode ?? deps.defaultPlanMode ?? 'auto';
  // ADR-106 Ф4 (шаг C): режим — свойство **принципала хода**: переопределение
  // участника (`modeByPrincipal`) → базовый режим сессии. `yolo`, выставленный
  // одним участником, действует только на его ходы и не снимает подтверждения
  // у других (прежнее поведение — базовый режим сессии).
  const sessionMode: SessionMode = resolveTurnMode(session, turnPrincipal);
  const planApproved = Boolean(session.planApproved);

  // ADR-030 (Ф0 ADR-090): `message_received` — входящее сообщение в сессии.
  // Один эмит на сообщение: только первая попытка (`attempt` 1-based; ретраи
  // в `QueueProcessor` переиспользуют то же сообщение) и только `role: user`.
  // Внутренние системные сообщения хода (суммаризация/отладка) и
  // state-сообщения имеют `role: system` — «входящими» не считаются и хука
  // не эмитят. Текст сообщения не передаётся (утечка содержимого диалога).
  if (
    (!attempt || attempt <= 1)
    && message.role === MessageRole.USER
    // Восстановленное после рестарта сообщение — не новое входящее: хук не
    // эмитим (иначе плагины/интеграции сработали бы повторно).
    && message.metadata?.resumed !== true
    && deps.hooks?.count('message_received')
  ) {
    const messageSource = typeof message.metadata?.source === 'string'
      ? message.metadata.source
      : undefined;
    const messageType = typeof message.metadata?.type === 'string'
      ? message.metadata.type
      : undefined;
    const kind: MessageReceivedKind = message.metadata?.scheduler === true || author === 'Scheduler'
      ? 'scheduler'
      : messageSource !== undefined
        ? 'external'
        : 'user';
    deps.hooks.emitAsync('message_received', {
      sessionId: session.id,
      ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
      mode: sessionMode,
      kind,
      ...(messageSource ? { source: messageSource } : {}),
      ...(messageType ? { type: messageType } : {}),
    });
  }

  // ADR-029: permissions — сессионный override приоритетнее глобального конфига.
  // Конфиг может быть расширен «разрешить в сессии» (once:false) в процессе
  // обработки, поэтому ссылка и эвалуатор пересоздаются.
  const effectivePermissionConfig = await deps.effectivePermission(session);
  const permissionEvaluator = deps.createPermissionEvaluator(effectivePermissionConfig);

  const agentDef = deps.resolveAgentDefinition(effectiveAgentRole);
  const agentMaxSteps = agentDef?.maxSteps;
  const maxIterations = (agentMaxSteps !== undefined && agentMaxSteps > 0)
    ? agentMaxSteps
    : DEFAULT_MAX_ITERATIONS;

  // Уровень размышлений агента: если агент не задал — берём настройку сессии
  const effectiveReasoningLevel = agentDef?.reasoningLevel ?? session.settings.reasoningLevel;

  // PROP-135 Ф6a: эффективный профиль исполнения хода — один раз на ход
  // (сессия → агент → проект → `defaultProfile`). Проект уже загружен для
  // state/промпта, агент — по эффективной роли; лишних чтений на каждый тул
  // нет. Запрещённый потолком профиль не выбирается: откат на дефолт и
  // предупреждение в журнал (fail-closed, без секретов).
  const executionProfileResolution = resolveExecutionProfile({
    sessionProfile: session.settings.executorProfile,
    agentProfile: agentDef?.executorProfile,
    agentAllowed: agentDef?.allowedProfiles,
    projectProfile: projectForState?.executor?.profile,
    projectAllowed: projectForState?.executor?.allowedProfiles,
    defaultProfile: deps.executionProfileCatalog?.defaultProfile ?? '',
    knownProfiles: deps.executionProfileCatalog?.profiles,
  });
  if (executionProfileResolution.warning) {
    warning('ORCHESTRATOR', executionProfileResolution.warning);
  }

  // PROP-135 (браузерный контур): эффективный браузерный профиль хода —
  // отдельный контур (сессия → агент → проект → `browserProfile` инстанса).
  // Каталог — `execution.remote.browserProfiles`; exec-имена сюда не попадают.
  const browserProfileResolution = resolveBrowserProfile({
    sessionProfile: session.settings.browserProfile,
    agentProfile: agentDef?.browserProfile,
    agentAllowed: agentDef?.allowedBrowserProfiles,
    projectProfile: projectForState?.executor?.browserProfile,
    projectAllowed: projectForState?.executor?.allowedBrowserProfiles,
    defaultProfile: deps.browserProfileCatalog?.defaultProfile ?? '',
    knownProfiles: deps.browserProfileCatalog?.profiles,
  });
  if (browserProfileResolution.warning) {
    warning('ORCHESTRATOR', browserProfileResolution.warning);
  }

  // ADR-070 §2.9.1/ADR-077: перечитать доступность внешних программ (git/rg/sh)
  // перед ходом. Снимок на старте устаревает: в split-режиме состав пула
  // появляется не мгновенно (раскатка поднимает control plane раньше
  // исполнителя), и ложный negative («sh отсутствует») иначе залипал бы до
  // перезапуска процесса. Перечитывание дешево: `detectRuntimeDeps` кэширует
  // результат на `RUNTIME_DEPS_CACHE_TTL_MS`.
  await deps.refreshRuntimeDeps();

  // --- ADR-095 (шаг 6b-1): ранние выходы (системные сообщения, `/`-команды,
  // micro-first) вынесены в `orchestrator/phases/process-early.ts`; порядок
  // проверок и side-effect'ов прежний. `null` — идём обычным путём (LLM).
  const earlyResult = await deps.runProcessEarly({
    session, message, signal, publishChunk, debugCollector, streamId,
    effectiveAgentRole, effectiveReasoningLevel, workingDir, attempt,
    ...(allowedRoots ? { allowedRoots } : {}),
    permissionEvaluator, sessionMode, planMode, planApproved, streamStartedAt,
    // Пара агента авторитетна: с объявленной парой микро-слой не перехватывает ход.
    agentModelPairDeclared: Boolean(agentDef?.provider?.trim() || agentDef?.model?.trim()),
    authorityTurn,
  });
  if (earlyResult) {
    // Ранний ответ (микро-слой/локальная команда): провайдера хода ещё нет —
    // его резолв для авто-имени остаётся за фасадом (`deps`), здесь только
    // запуск. Гарды `shouldAutoTitle` отсекают приветствие, служебные
    // сообщения и `/`-команды.
    deps.autoTitleAfterEarlyResponse(session);
    return { kind: 'stop', result: earlyResult };
  }

  return {
    kind: 'go',
    state: {
      streamId,
      effectiveAgentRole,
      author,
      turnPrincipal,
      toolPrincipal,
      projectForState,
      authorityTurn,
      streamStartedAt,
      debugCollector,
      workingDir,
      sessionWorktree,
      projectRoot,
      workspaceReady,
      allowedRoots,
      planMode,
      sessionMode,
      planApproved,
      effectivePermissionConfig,
      permissionEvaluator,
      agentDef,
      maxIterations,
      effectiveReasoningLevel,
      executionProfileResolution,
      browserProfileResolution,
    },
  };
}
