/**
 * ADR-095 (шаг O5a): **фиксация результата вызова** и **решения по
 * подтверждениям** — вторая и третья фазы батча шага.
 *
 * `resolveSegmentApprovals` (PROP-127 T5, ADR-106/ADR-127) публикует все `ask`
 * сегмента **разом** (несколько подтверждений висят одновременно, отказ по
 * одному гасит остальные — каскад), обрабатывает решения по порядку вызовов
 * модели и превращает грант «Разрешить в сессии» в **барьер**: правило
 * записывается в сессию, снимки прав следующих вызовов обновляются, а ожидающие
 * подтверждения переоцениваются тем же контекстом Authority — соседний запрос
 * может быть одобрен без нового вопроса.
 *
 * `commitToolCall` фиксирует исход вызова последовательно, в порядке вызовов
 * модели: персист tool-результата, `classify_conversation`, смена режима
 * (`plan_enter`/`plan_exit`), смена проекта с пересборкой набора инструментов
 * (ADR-075/ADR-114), `post_tool_use`, `fs.changed`, `allToolCalls` и
 * tool-сообщение в `currentMessages` — провайдерский контракт требует ровно
 * одного tool-результата на каждый `tool_call` (ADR-117).
 *
 * Дословный перенос: порядок записей и публикаций прежний. Изменились способ
 * доступа к среде оркестратора (`deps.*` вместо `this._X`), каркас (состояние
 * хода, которое фиксация меняет — режим, проект, каталог, конфиг прав, —
 * приходит аргументами и возвращается наружу) и вызов общей точки отказа
 * (`applyPermissionDeny` — из `tool-loop-permission.ts`).
 */
import type {
  AgentDefinition,
  PermissionConfig,
  PermissionDecision,
  Project,
  Session,
  SessionMode,
  PlanMode,
  SessionWorktree,
  ToolForLLM,
} from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken, SystemPromptPayload } from '../../../providers/base.js';
import type { PermissionEvaluator } from '../../permission/evaluator.js';
import type { ApprovalWaiter } from '../../permission/approval.js';
import type { PermissionGrantTrigger } from '../../orchestrator.js';
import type { ToolRegistry } from '../../tools/registry.js';
import type { HookBus } from '../../hooks/hook-bus.js';
import type { EventType } from '@itphx/synth-shared';
import type { SessionManager } from '../../../sessions/manager.js';
import type { DebugCollector } from '../../../debug.js';
import { withoutMemoryPluginTools } from './process-setup.js';
import { resolveMemoryProvider } from '../../memory/policy.js';
import type { MemoryProviderRegistry } from '../../memory/providers.js';
import { buildPlanUpdatedContent } from '../../context/state-messages.js';
import { t as sm } from '../../system-messages.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';
import type { ToolCallOutcome, ToolCallPlan, ToolCallRuntime } from './tool-loop-result.js';
import { applyPermissionDeny } from './tool-loop-permission.js';

/** Входы фиксации вызова — снимок состояния хода на момент фиксации. */
export interface ToolCallCommitArgs {
  st: ToolLoopState;
  session: Session;
  streamId: string;
  providerName: string;
  effectiveAgentRole: string | undefined;
  /** Модель шага: чанк → модель хода (ADR-070 §2.6). */
  chunkModel: string | undefined;
  planMode: PlanMode;
  agentDef: AgentDefinition | undefined;
  provider: BaseProvider;
  activeMcpServers: readonly string[];
  projectForState: Project | null;
  workingDir: string;
  sessionWorktree: SessionWorktree | undefined;
  projectRoot: string | null;
  workspaceReady: boolean;
  allowedRoots: string[] | undefined;
  sessionMode: SessionMode;
  planApproved: boolean;
  modeChangePending: boolean;
  /** Системный промпт хода — пересборка набора тулов правит счётчик. */
  finalSystemPrompt: SystemPromptPayload;
  /** Рантайм вызова: события и финальная обработка результата. */
  runtime: ToolCallRuntime;
  /** ADR-102: коллектор вызовов шага (диагностика). */
  debugCollector: DebugCollector;
  /** ADR-071 §2.6: chars-per-token модели хода (калибровка); не задан — дефолт 4. */
  tokenRatio?: number;
}

/** Состояние хода после фиксации — те же переменные цикла, что и прежде. */
export interface ToolCallCommitResult {
  workingDir: string;
  sessionWorktree: SessionWorktree | undefined;
  projectForState: Project | null;
  projectRoot: string | null;
  workspaceReady: boolean;
  allowedRoots: string[] | undefined;
  sessionMode: SessionMode;
  planApproved: boolean;
  modeChangePending: boolean;
}

/** Зависимости фиксации — среда оркестратора явно (швы замыканиями). */
export interface ToolCallCommitDeps {
  /** Шаг 2а: пошаговая персистентность tool-результата. */
  persistToolResult: (
    sessionId: string,
    streamId: string,
    providerName: string,
    agentRole: string | undefined,
    model: string | undefined,
    toolName: string,
    toolArgs: Record<string, unknown>,
    toolCallId: string,
    toolResult: ToolCallOutcome,
  ) => Promise<boolean>;
  /** Порты сессий: точечные мутации (`settings.routingCategory`). */
  sessionManager: SessionManager;
  /** ADR-071 §2.4: проект сессии при смене проекта в ходе. */
  loadProject: (session: Session) => Promise<Project | null>;
  /** ADR-114: каталог и привязка worktree после смены проекта. */
  resolveSessionWorkingDir: (
    session: Session,
    project: Project | null | undefined,
  ) => Promise<{ workingDir: string; worktree?: SessionWorktree }>;
  /** Корень workspace проекта — второй корень периметра (ADR-114). */
  resolveProjectWorkspace: (session: Session, project: Project | null) => Promise<string | null>;
  /** Периметр файловых/shell-тулов: рабочий каталог + корень проекта. */
  resolveAllowedRoots: (workingDir: string, projectRoot: string | null) => string[] | undefined;
  /** ADR-075: пересборка выборки инструментов хода. */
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
    toolsPolicy: string;
    mcpPolicy: string;
    select: () => { builtin: ToolForLLM[]; plugin: ToolForLLM[]; mcp: ToolForLLM[] };
  };
  /** `fs.changed` — мутирующий тул изменил рабочее дерево. */
  publishFsChange: (
    session: Session,
    toolName: string,
    toolResult: ToolCallOutcome,
    workingDir: string,
    args?: Record<string, unknown>,
  ) => void;
  /** ADR-030: шина хуков (`post_tool_use`, `plan_approved`/`plan_rejected`). */
  hooks: HookBus | null;
  /** Событие в канал сессии (`session.routing_category`). */
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
  /** Локализованный текст политики по решению permission-слоя. */
  securityMessage: (decision: PermissionDecision, lang: string) => string | undefined;
  /** Реестр инструментов: набор тулов хода пересобирается при смене проекта. */
  toolRegistry: ToolRegistry | null;
  /**
   * ADR-160: реестр активных провайдеров памяти — политика памяти проекта
   * пересчитывается при смене проекта/workspace в ходе. Не задан — пуст.
   */
  memoryProviders?: MemoryProviderRegistry;
  /** ADR-160: инстансный дефолт провайдера памяти. */
  memoryDefaultProvider?: string;
}

/**
 * Зафиксировать исход вызова (последовательно, в порядке вызовов модели).
 *
 * `short-circuit`/`resolved`/`execute`-планы проходят один и тот же хвост, что
 * и прежде; изменения состояния хода (режим, проект, каталог, пересборка
 * набора тулов) возвращаются наружу — фасад присваивает их тем же переменным
 * цикла.
 */
export async function commitToolCall(
  plan: ToolCallPlan,
  result: ToolCallOutcome,
  cancelled: boolean,
  finalized: boolean,
  args: ToolCallCommitArgs,
  deps: ToolCallCommitDeps,
): Promise<ToolCallCommitResult> {
  const {
    st, session, streamId, providerName, effectiveAgentRole, chunkModel, planMode, agentDef,
    provider, activeMcpServers, finalSystemPrompt, runtime, debugCollector,
  } = args;
  const {
    persistToolResult, sessionManager, loadProject, resolveSessionWorkingDir,
    resolveProjectWorkspace, buildToolSelection, publishFsChange, hooks, publish, toolRegistry,
    resolveAllowedRoots,
  } = deps;
  let {
    projectForState, workingDir, sessionWorktree, projectRoot, workspaceReady, allowedRoots,
    sessionMode, planApproved, modeChangePending,
  } = args;
  // События вызова и финальная обработка результата — из рантайма батча.
  const finalizeToolResult = runtime.finalize;
  const publishToolCallStarted = runtime.publishStarted;
  const publishToolCallResult = runtime.publishResult;

  /** Состояние хода на текущий момент — наружу (фасад присваивает переменным). */
  const snapshot = (): ToolCallCommitResult => ({
    workingDir,
    sessionWorktree,
    projectForState,
    projectRoot,
    workspaceReady,
    allowedRoots,
    sessionMode,
    planApproved,
    modeChangePending,
  });

  /**
   * Пересобрать набор тулов хода (`st.tools`) по текущему состоянию сессии:
   * смена проекта/workspace (ADR-075/ADR-114) или загрузка тулов через
   * `tool_search` (режим предъявления `search`).
   */
  const rebuildTools = async (): Promise<void> => {
    const rebuilt = buildToolSelection({
      session, agentDef, effectiveAgentRole, activeMcpServers, providerType: provider.type,
      sessionMode, planMode, planApproved, workspaceReady,
      ...(args.tokenRatio !== undefined ? { tokenRatio: args.tokenRatio } : {}),
    });
    const rebuiltSelection = rebuilt.select();
    // ADR-160: политика памяти проекта действует и после смены
    // проекта/workspace в ходе — тулы провайдеров памяти, кроме
    // выбранного, модели не возвращаются.
    const memoryRegistry = deps.memoryProviders;
    const memoryResolution = resolveMemoryProvider({
      project: projectForState,
      defaultProvider: deps.memoryDefaultProvider ?? '',
      registry: memoryRegistry ?? { isProvider: () => false },
    });
    const rebuiltPlugin = withoutMemoryPluginTools(
      rebuiltSelection.plugin ?? [],
      memoryRegistry?.list() ?? [],
      memoryResolution.provider,
    );
    st.tools = toolRegistry
      ? [
        ...rebuiltSelection.builtin,
        ...rebuiltPlugin,
        ...rebuiltSelection.mcp,
      ]
      : undefined;
    finalSystemPrompt.stableToolCount = rebuiltSelection.builtin.length;
  };

    if (plan.kind === 'short-circuit') {
      // Лимит шагов / «кривой» вызов / doom-loop: результат публикуется
      // и пишется в историю как есть. Хвост фазы фиксации (IPI-обёртка,
      // ленивые инструкции, смена режима/проекта, `allToolCalls`) для них
      // не выполняется — как и в последовательном цикле.
      //
      // Событийная пара публикуется здесь: вызов не исполнялся, но без
      // `tool_call.started` UI оставил бы карточку только на закрытии (а
      // без `result` — висящей вовсе).
      if (!plan.events.started) {
        plan.events.started = true;
        publishToolCallStarted(plan.tcId, plan.name, plan.args);
      }
      st.currentMessages.push({
        id: '',
        role: 'tool',
        content: plan.result.content,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false,
        pinned: false,
        branchId: '',
        toolCallId: plan.tcId,
      });
      if (!plan.events.result) {
        plan.events.result = true;
        publishToolCallResult(plan.tcId, plan.name, plan.result);
      }
      // Пара assistant(tool_calls) → tool обязана попасть в историю:
      // иначе первый же LLM-вызов следующего хода падает у провайдера
      // («tool_calls must be followed by tool messages»).
      await persistToolResult(
        session.id, streamId, providerName, effectiveAgentRole,
        chunkModel ?? st.finalModel, plan.name, plan.args, plan.tcId, plan.result,
      );
      return snapshot();
    }

    const { toolName, toolArgs, toolDef } = plan;
    let toolResult = result;

    // Отмена пришла ВО ВРЕМЯ исполнения тула (например task/сабагент).
    // Фиксируем результат (цепочка тулов сохранится в истории), публикуем
    // tool_call.result (UI видит, чем тул завершился) и прекращаем
    // дальнейшие тулы/итерации — обработка завершится как отмена (ниже),
    // а не как обычное завершение с «ответ модели пуст».
    if (cancelled) {
      st.allToolCalls.push({
        name: toolName,
        args: toolArgs,
        id: plan.tcId,
        result: toolResult,
        started_at: plan.startedAt,
        completed_at: new Date().toISOString(),
        iteration: st.toolIteration,
      });
      // События — если вызов не дошёл до обёртки исполнения (отказ в
      // подтверждении с отменой): пара в порядке публикации.
      if (!plan.events.started) {
        plan.events.started = true;
        publishToolCallStarted(plan.tcId, toolName, toolArgs);
      }
      if (!plan.events.result) {
        plan.events.result = true;
        publishToolCallResult(plan.tcId, toolName, toolResult);
      }
      // Шаг 2а: результат тула сразу в истории (пара к уже записанному
      // assistant(tool_calls)) — отмена ниже не должна его потерять.
      await persistToolResult(
        session.id, streamId, providerName, effectiveAgentRole,
        chunkModel ?? st.finalModel, toolName, toolArgs, plan.tcId, toolResult,
      );
      st.cancelledBeforeFinal = true;
      return snapshot();
    }

    // Финальная обработка результата (IPI-обёртка и ленивые инструкции)
    // по умолчанию живёт в фазе исполнения — там же, где публикуется
    // `tool_call.result` (см. `finalizeToolResult`). Сюда она доходит
    // только для исходов, которые фаза исполнения не видела: отказ прав,
    // блокировка хуком, сбой батча.
    if (!finalized) {
      toolResult = await finalizeToolResult(toolName, toolDef, toolArgs, toolResult);
    }

    // Публикуем результат ПОСЛЕ финальной обработки: живой UI
    // (tool_call.result) должен получать тот же контент, что сохраняется
    // в историю (metadata.tool_results и tool-chain tool-сообщения),
    // иначе при перезагрузке вид результата меняется. В обычном ходе
    // событие уже опубликовано фазой исполнения — сразу по готовности
    // этого вызова, не дожидаясь медленных соседей по батчу.
    if (!plan.events.started) {
      // Вызов не дошёл до обёртки исполнения (отказ прав, блокировка
      // хуком, сбой батча): «старт» фиктивный, но событийная пара нужна.
      plan.events.started = true;
      publishToolCallStarted(plan.tcId, toolName, toolArgs);
    }
    if (!plan.events.result) {
      plan.events.result = true;
      publishToolCallResult(plan.tcId, toolName, toolResult);
    }

    // Шаг 2а: сразу сохраняем tool-результат (пара к assistant(tool_calls)).
    // До `allToolCalls.push` и state-сообщений (plan_enter/plan_exit и др.),
    // чтобы порядок в истории был assistant(tool_calls) → tool → state.
    await persistToolResult(
      session.id, streamId, providerName, effectiveAgentRole,
      chunkModel ?? st.finalModel, toolName, toolArgs, plan.tcId, toolResult,
    );

    // classify_conversation: сохраняем категорию в настройках сессии (ADR-034).
    // Этап 2b-1: точечная мутация метаданных (`settings.routingCategory`),
    // история не переписывается. Паритет: `updatedAt` не менялся →
    // `touchUpdatedAt:false`; писал всегда (ранних return нет).
    if (toolName === 'classify_conversation' && !toolResult.isError) {
      const cat = (toolResult.metadata?.routingCategory as string) || undefined;
      if (cat && (cat === 'coding' || cat === 'chat' || cat === 'research')) {
        await sessionManager.mutateMeta(session.id, (meta) => {
          meta.settings.routingCategory = cat as 'coding' | 'chat' | 'research';
        }, { touchUpdatedAt: false });
        publish(session.id, 'session.routing_category', {
          category: cat,
          source: 'model',
        });
      }
    }

    // ADR-025/ADR-070 §2.8: после plan_enter/plan_exit обновляем локальный
    // режим; durable mode_change state-сообщение вставляется **после всего
    // батча** tool-вызовов итерации (ниже) — иначе оно разрывало бы пары
    // assistant(tool_calls) → tool. System prompt mid-turn больше не
    // пересобирается (смена режима его не меняет).
    if (!toolResult.isError && toolName === 'plan_enter') {
      sessionMode = 'plan';
      modeChangePending = true;
    } else if (!toolResult.isError && toolName === 'plan_exit') {
      planApproved = true;
      sessionMode = 'act';
      modeChangePending = true;
      // ADR-030: `plan_approved` — неблокирующий эмит после утверждения
      // плана. planContent читаем из свежего проекта только при наличии
      // обработчиков (иначе лишний диск-IO и поведение не меняется).
      if (hooks?.count('plan_approved')) {
        const approvedProject = await loadProject(session);
        hooks.emitAsync('plan_approved', {
          sessionId: session.id,
          planContent: buildPlanUpdatedContent(approvedProject?.plan ?? null),
        });
      }
    } else if (toolResult.isError && toolName === 'plan_exit') {
      // ADR-030 (Ф0 ADR-090): `plan_rejected` — утверждение плана не
      // удалось (`plan_exit` вернул ошибку): план не утверждён, сессия
      // остаётся в plan-режиме. Отдельного «отклонить план» в коде нет,
      // поэтому точка — неудачное утверждение (ближайшая по смыслу).
      if (hooks?.count('plan_rejected')) {
        hooks.emitAsync('plan_rejected', {
          sessionId: session.id,
          reason: 'plan_exit_failed',
        });
      }
    }

    // ADR-075: смена рабочего каталога проекта в ходе (project_create/
    // project_attach/project_workspace_set) разблокирует file/shell/git-тулы
    // без прерывания хода: перечитываем проект, пересчитываем `workspaceReady`
    // и пересобираем выборку инструментов для следующих итераций. System
    // prompt mid-turn не пересобирается (как у plan_enter/plan_exit).
    if (
      !toolResult.isError
      && (toolName === 'project_create' || toolName === 'project_attach' || toolName === 'project_workspace_set')
    ) {
      // FileStore.load возвращает новый объект, а `attachSessionToProject`
      // через sessionManager.withLock меняет projectId (и сбрасывает
      // planApproved) в свежей копии — локальный `session` остаётся старым.
      // Синхронизируем только поля, которые меняют эти тулы, не трогая
      // локальные накопления (messages и т.п.).
      // ADR-148: синхронизируются только `projectId`/`planApproved`/`worktree`
      // — метаданные; история локальной сессии не затрагивается.
      const refreshed = await sessionManager.getSessionMeta(session.id);
      if (refreshed) {
        session.projectId = refreshed.projectId;
        session.planApproved = refreshed.planApproved;
        // ADR-114: привязка к worktree принадлежит проекту — при смене
        // проекта она снимается (attachSessionToProject сбрасывает поле).
        session.worktree = refreshed.worktree;
        planApproved = Boolean(refreshed.planApproved);
      }
      projectForState = await loadProject(session);
      // ADR-114: привязка могла смениться — резолвим каталог и привязку
      // вместе (одним чтением).
      ({
        workingDir,
        worktree: sessionWorktree,
      } = await resolveSessionWorkingDir(session, projectForState));
      projectRoot = await resolveProjectWorkspace(session, projectForState);
      workspaceReady = projectRoot !== null;
      // Периметр мог измениться вместе с каталогом/проектом (ADR-114).
      allowedRoots = resolveAllowedRoots(workingDir, projectRoot);
      await rebuildTools();
    }

    // Режим предъявления тулов `search`: `tool_search` добавил имена в
    // `deferredToolsLoaded` — перечитываем метаданные и пересобираем набор
    // тулов для следующих итераций (загруженные тулы появляются в `tools`).
    if (!toolResult.isError && toolName === 'tool_search') {
      const refreshed = await sessionManager.getSessionMeta(session.id);
      if (refreshed) {
        session.settings.deferredToolsLoaded = refreshed.settings.deferredToolsLoaded;
      }
      await rebuildTools();
    }

    // ADR-030: `post_tool_use` — событие «После выполнения тула». Эмитим
    // только при реальном исполнении (deny и hook-блокировка не эмитят:
    // для отказа есть `permission_denied`, блокировку фиксирует
    // `pre_tool_use`), до `fs.changed`.
    if (plan.executed && toolDef) {
      hooks?.emitAsync('post_tool_use', {
        tool: toolName,
        input: toolArgs,
        output: toolResult,
        duration: Date.now() - plan.startedMs,
        // ADR-102: оси атрибуции активности (`tool_calls`) — значения
        // сессии уже под рукой, подписчику не нужно её читать.
        sessionId: session.id,
        ...(session.userId ? { userId: session.userId } : {}),
        ...(session.projectId ? { projectId: session.projectId } : {}),
      });
    }

    // fs.changed: уведомляем UI об успешной мутации (после мид-ходового
    // refresh workspace — projectId/workingDir актуальны).
    publishFsChange(session, toolName, toolResult, workingDir, toolArgs);

    st.allToolCalls.push({
      name: toolName,
      args: toolArgs,
      id: plan.tcId,
      result: toolResult,
      started_at: plan.startedAt,
      completed_at: new Date().toISOString(),
      iteration: st.toolIteration,
    });

    debugCollector.captureToolCall(toolName, toolArgs, toolResult as Record<string, unknown>);

    st.currentMessages.push({
      id: '',
      role: 'tool',
      content: toolResult.content,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false,
      pinned: false,
      branchId: '',
      toolCallId: plan.tcId,
    });

  return {
    workingDir,
    sessionWorktree,
    projectForState,
    projectRoot,
    workspaceReady,
    allowedRoots,
    sessionMode,
    planApproved,
    modeChangePending,
  };
}

/**
 * Разрешить подтверждения сегмента (PROP-127 T5, ADR-106, ADR-127).
 *
 * Все `ask` сегмента публикуются разом, решения обрабатываются по порядку
 * вызовов модели. Возвращаются планы вызовов, индекс гранта «Разрешить в
 * сессии» (барьер) и пересобранные права хода — фасад присваивает их тем же
 * переменным цикла.
 */
export interface ToolCallApprovalsArgs {
  st: ToolLoopState;
  session: Session;
  workingDir: string;
  effectiveAgentRole: string | undefined;
  cancelToken: CancellationToken;
  toolAbortController: AbortController;
  effectivePermissionConfig: PermissionConfig;
  permissionEvaluator: PermissionEvaluator;
}

/** Зависимости решений по подтверждениям — среда оркестратора явно. */
export interface ToolCallApprovalsDeps {
  /** Публикация всех `permission.asked` сегмента разом. */
  publishWaiters: (waiters: readonly ApprovalWaiter[]) => void;
  /** ADR-029: «Разрешить в сессии» — правило в permission-конфиг сессии. */
  grantSessionToolAllow: (
    session: Session,
    toolName: string,
    toolArgs: Record<string, unknown>,
    workingDir: string,
    trigger?: PermissionGrantTrigger,
  ) => Promise<PermissionConfig>;
  /** Эффективный конфиг прав хода (сессия → инстанс). */
  effectivePermission: (session: Session) => Promise<PermissionConfig>;
  /** ADR-106: permission-слой с теми же хуками Authority, что и ход. */
  createPermissionEvaluator: (config: PermissionConfig) => PermissionEvaluator;
  /** Событие в канал сессии (`permission.replied` — автогрант соседа). */
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
  /** Локализованный текст политики по решению permission-слоя. */
  securityMessage: (decision: PermissionDecision, lang: string) => string | undefined;
  /** ADR-030: шина хуков (аудит отказа). */
  hooks: HookBus | null;
}

/** Исход сегмента: планы, барьер гранта и пересобранные права хода. */
export interface ToolCallApprovalsResult {
  plans: ToolCallPlan[];
  grantIndex: number;
  effectivePermissionConfig: PermissionConfig;
  permissionEvaluator: PermissionEvaluator;
}

export async function resolveSegmentApprovals(
  plansIn: ToolCallPlan[],
  args: ToolCallApprovalsArgs,
  deps: ToolCallApprovalsDeps,
): Promise<ToolCallApprovalsResult> {
  const { st, session, workingDir, effectiveAgentRole, cancelToken, toolAbortController } = args;
  const { publishWaiters, grantSessionToolAllow, effectivePermission, createPermissionEvaluator, publish, securityMessage, hooks } = deps;
  let { effectivePermissionConfig, permissionEvaluator } = args;
  const plans = plansIn;

    const askPlans = plans.filter(
      (plan): plan is Extract<ToolCallPlan, { kind: 'ask' }> => plan.kind === 'ask',
    );
    // Публикация — разом: к этому моменту все запросы сегмента готовы,
    // значит ни один ответ не придёт «в пустоту».
    publishWaiters(askPlans.map((plan) => plan.waiter));

    const resolved: ToolCallPlan[] = [];
    let grantIndex = -1;

    for (const plan of plans) {
      if (plan.kind !== 'ask') {
        resolved.push(plan);
        continue;
      }
      const approval = await plan.waiter.decision;
      if (approval.approved) {
        if (approval.once === false) {
          // «Разрешить в сессии» (once:false) — allow-правило для тула в
          // permission-конфиг сессии, чтобы не спрашивать повторно.
          // ADR-029 (chain-no-copy): эффективная база хода — собственные
          // правила сессии (с грантом) поверх унаследованных от родителя.
          const grantedConfig = await grantSessionToolAllow(
            session,
            plan.toolName,
            plan.toolArgs,
            workingDir,
            {
              params: plan.permissionDecision.params,
              askKind: plan.permissionDecision.askKind,
              ...(plan.permissionDecision.askPaths
                ? { paths: plan.permissionDecision.askPaths }
                : {}),
            },
          );
          effectivePermissionConfig = await effectivePermission({
            ...session,
            settings: { ...session.settings, permission: grantedConfig },
          });
          permissionEvaluator = createPermissionEvaluator(effectivePermissionConfig);
          if (grantIndex < 0) grantIndex = resolved.length;
          // Барьер гранта: вызовы, идущие после него, видят новое
          // правило (снимок прав обновляется — как в последовательном
          // цикле, где они готовились уже после гранта).
          for (const later of plans.slice(resolved.length + 1)) {
            if (later.kind === 'ask' || later.kind === 'execute') {
              later.permissionRef.config = effectivePermissionConfig;
            }
          }
          // Переоценка ожидающих подтверждений (паритет с opencode,
          // ветка `always`): новое правило может разрешить соседний
          // запрос — он одобряется без нового вопроса пользователю.
          for (const other of askPlans) {
            if (other.waiter.settled) continue;
            // Переоценка идёт с ТЕМ ЖЕ контекстом Authority, что и
            // исходная проверка в фазе подготовки. Без `authorityContext`
            // guard посчитал бы потолок заново и **без роли участника**:
            // участник с правом только на чтение (`viewer`, ADR-106 Ф4)
            // потерял бы потолок «read-only», и такой вызов одобрялся бы
            // грантом соседа без нового вопроса пользователю. Потолок
            // при этом не пересчитывается: контекст хода кэширует его
            // (`AuthorityGuard._turnState`), т.е. «списывается один раз»
            // — но с правильной ролью.
            const recheck = permissionEvaluator.check({ ...other.checkInput });
            if (recheck.action === 'allow') {
              other.waiter.resolve({ approved: true, action: 'allow' });
              // Событие — UI убирает карточку подтверждения (пользователь
              // её не отвечал: решение принято грантом по соседнему
              // запросу).
              publish(session.id, 'permission.replied', {
                approval_id: other.approval.approvalId,
                session_id: session.id,
                approved: true,
                action: 'allow',
                auto_approved: true,
              });
            }
          }
        }
        // Счётчик повторяющихся отказов сбрасываем (вызов разрешён).
        st.denyRepeatKey = undefined;
        st.denyRepeatCount = 0;
        resolved.push({
          kind: 'execute',
          tcId: plan.tcId,
          toolName: plan.toolName,
          toolArgs: plan.toolArgs,
          toolDef: plan.toolDef,
          startedAt: plan.startedAt,
          startedMs: plan.startedMs,
          executed: true,
          permissionRef: plan.permissionRef,
          events: plan.events,
          run: plan.run,
        });
        continue;
      }
      // `cancelled` — снято отменой хода, а не ответом пользователя:
      // это не отказ пользователя, ход завершит штатная отмена.
      const why = approval.cancelled
        ? sm('permission.ask_cancelled')
        : approval.timeout
          ? sm('permission.ask_timeout')
          : approval.noSubscribers
            ? sm('permission.ask_no_subscribers')
            : sm('permission.ask_denied');
      const baseDeny = securityMessage(plan.permissionDecision, 'en')
        ?? `Permission denied: ${plan.permissionDecision.reason}`;
      const denyResult = applyPermissionDeny({
        st,
        session,
        agentRole: effectiveAgentRole,
        tcId: plan.tcId,
        toolName: plan.toolName,
        toolArgs: plan.toolArgs,
        decision: plan.permissionDecision,
        reason: `${baseDeny} (${why})`,
      }, { hooks, publish });
      resolved.push({
        kind: 'resolved',
        tcId: plan.tcId,
        toolName: plan.toolName,
        toolArgs: plan.toolArgs,
        toolDef: plan.toolDef,
        result: denyResult,
        startedAt: plan.startedAt,
        startedMs: plan.startedMs,
        events: plan.events,
        cancelled: cancelToken.cancelled || toolAbortController.signal.aborted,
        executed: false,
      });
    }

  return { plans: resolved, grantIndex, effectivePermissionConfig, permissionEvaluator };
}
