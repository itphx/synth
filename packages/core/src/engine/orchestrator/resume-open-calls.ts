/**
 * ADR-095 (шаг O5b-2) × ADR-155 (аддендум): **восстановление открытых tool-вызовов
 * в начале хода** — доменный резолвер → переисполнение (`recovery: 'replay'`) →
 * tombstone. Вынесено из `engine/orchestrator.ts` без изменения поведения.
 *
 * Шов `repairOpenCallsBeforeTurn` закрывает вызовы, которые остались в истории
 * открытыми после рестарта/сбоя. Восстановление хода = **доигрывание незакрытых
 * вызовов**: `task` с durable `parent_call_id` → возобновление ребёнка, `question` и
 * `approval` → durable-ожидание (перевзводится, а не подменяется tombstone'ом),
 * прочие — tombstone. `repairToolPairing` (`GatewayProvider`) остаётся страховкой на
 * отправке, а сам шов вызывается подготовкой хода (`phases/process-setup.ts`) —
 * то есть на входе **следующего** прогона, не в boot (в boot переисполнение
 * заблокировало бы старт инстанса: `web_fetch` до 30 с, `ssh_exec` до 120 с).
 *
 * Исполнение — **обычный путь тула**: определение из реестра, тот же permission-слой
 * хода (действие, отличное от `allow`, переисполнять не даёт: `ask` в начале хода
 * подтверждать некому — вызов закрывается tombstone'ом) и тот же `ToolContext`
 * (`buildToolContext`) с контроллером отмены, привязанным к сигналу хода.
 * Переисполняются только read-only инструменты, поэтому журнал исполнений команд и
 * внешний чекер здесь не применяются (события `tool_call.started/result` для replay
 * не публикуются — это служебная запись восстановления, а не шаг хода).
 *
 * Внутренние `this._X` заменены явными зависимостями (`RepairOpenCallsDeps`), а
 * метод класса остался тонким делегатом с той же сигнатурой. Тип входа
 * (`RepairOpenCallsTurnInput`) остаётся объявленным в фасаде — модуль берёт его
 * **только типом**, рантайм-цикла модулей нет.
 */
import type { PermissionDecision, Project, Session, SecurityConfig, ToolContext, ToolDefinition } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { createTurnRepairToolRunner } from '../tools/repair-tool-runner.js';
import { createTurnRepairResolvers } from './turn-repair-resolvers.js';
import type { ApprovalResolverSource, QuestionResolverSource } from './turn-repair-resolvers.js';
import {
  repairOpenCallsBeforeTurn,
  type RepairOpenCallsResult,
  type RepairToolCall,
} from './turn-repair-replay.js';
import type { McpScopeDecision } from '../mcp/scope.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import type { RepairTurnProvider } from './phases/process-setup.js';
import type { RepairOpenCallsTurnInput, ToolContextInput } from '../orchestrator.js';

/**
 * Зависимости восстановления открытых вызовов — среда оркестратора явно.
 *
 * Функции-швы приходят замыканиями сборщика (`ChatOrchestrator._repairOpenCallsDeps`):
 * модуль не знает класса и не держит ссылки на него. Значения читаются в момент
 * вызова — позднее связывание (живой реестр тулов, права сессии, порты ожиданий)
 * ведёт себя ровно как прежнее обращение к `this._X`.
 */
export interface RepairOpenCallsDeps {
  /**
   * ADR-071 §2.1/§2.4: эффективный набор MCP-серверов сессии — тот же per-session
   * скоуп, что у цикла шага (MCP-тул вне набора недоступен и при переисполнении).
   */
  resolveMcpDecisions: (session: Session, project: Project | null) => McpScopeDecision[];
  /** Определение тула из реестра. `undefined` — тула нет (вызов закроется tombstone'ом). */
  getToolDef: (name: string) => ToolDefinition | undefined;
  /** Единственная сборка `ToolContext` вызова тула (`orchestrator/tool-context.ts`). */
  buildToolContext: (params: ToolContextInput) => ToolContext;
  /** ADR-146: политика фильтрации контента инструментов (та же, что у цикла шага). */
  securityConfig: SecurityConfig;
  /** Словарь подсказок IPI-фильтра (ADR-146). */
  dictionaryStore: DictionaryRepository | null;
  /** ADR-155 (аддендум B1): durable-записи вопросов сессии. */
  questionService: QuestionResolverSource | null;
  /** ADR-155 (аддендум B2): durable-ожидания подтверждения. */
  approvals: ApprovalResolverSource;
  /** «Разрешить в сессии» после восстановления (ADR-029, `once:false`). */
  grantRestoredSessionAllow: (session: Session, record: PendingApprovalRecord) => Promise<void>;
  sessionManager: SessionManager;
  eventBus: EventBus;
  getProtectedPaths: () => ProtectedPathsPolicy | null;
  getProtectedPathsEnabled: () => boolean;
  runtimeDeps: RuntimeDeps;
}

/**
 * ADR-155 (аддендум): закрыть открытые tool-вызовы в начале хода — доменный
 * резолвер → переисполнение (`recovery: 'replay'`) → tombstone.
 *
 * Место выбрано осознанно: в boot переисполнение заблокировало бы старт
 * инстанса (`web_fetch` до 30 с, `ssh_exec` до 120 с), а здесь уже есть
 * таймауты инструментов и живой сигнал хода («Стоп» прерывает и replay).
 *
 * Исполнение — **обычный путь тула**: определение из реестра, тот же
 * permission-слой (действие, отличное от `allow`, переисполнять не даёт:
 * `ask` в начале хода подтверждать некому — вызов закрывается tombstone'ом) и
 * тот же `ToolContext` (`_buildToolContext`) с контроллером отмены, привязанным
 * к сигналу хода. Переисполняются только read-only инструменты, поэтому журнал
 * исполнений команд и внешний чекер здесь не применяются (депт: события
 * вызова `tool_call.started/result` для replay не публикуются — это служебная
 * запись восстановления, а не шаг хода).
 */
export async function repairOpenCalls(
  turn: RepairOpenCallsTurnInput & RepairTurnProvider,
  deps: RepairOpenCallsDeps,
): Promise<RepairOpenCallsResult> {
  const session = turn.session;
  // Свой контроллер на проход: `executeToolDef` и тулы видят `abortSignal`,
  // а «Стоп»/истечение хода абортят его через сигнал хода.
  const toolAbortController = new AbortController();
  const onAbort = (): void => toolAbortController.abort();
  if (turn.signal.aborted) onAbort();
  else turn.signal.addEventListener('abort', onAbort, { once: true });

  // ADR-071 §2.1: MCP-тул вне активного набора сессии недоступен и при
  // переисполнении — тот же per-session скоуп, что у цикла шага.
  const activeMcpServers = deps.resolveMcpDecisions(session, turn.projectForState)
    .filter((decision) => decision.enabled)
    .map((decision) => decision.name);
  const activeMcpSet = new Set(activeMcpServers);

  /**
   * Оценка прав вызова — **тот же вход** проверки, что у вызова шага.
   *
   * Один вход на два потребителя (переисполнение `recovery: 'replay'` и
   * исполнение подтверждённого вызова): второй сборки быть не должно — иначе
   * пути расходятся в правах (`ADR-025/ADR-029`).
   */
  const evaluateCall = (
    call: RepairToolCall,
    toolDef: ToolDefinition,
  ): PermissionDecision => turn.permissionEvaluator.check({
    toolName: call.name,
    params: call.args,
    workingDir: turn.workingDir,
    ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
    capabilities: toolDef.capabilities,
    authorityContext: {
      sessionId: session.id,
      principal: turn.turnPrincipal,
      ...(turn.effectiveAgentRole ? { agentId: turn.effectiveAgentRole } : {}),
      turnId: turn.streamId,
      turnContext: turn.authorityTurn,
    },
    toolSource: toolDef.source,
    agentCapabilities: turn.agentDef?.capabilities,
    sessionMode: turn.sessionMode,
    planMode: turn.planMode,
    planApproved: turn.planApproved,
    mcpToolSettings: session.settings.mcpToolSettings,
    shellPolicy: deps.getProtectedPaths() ?? undefined,
    protectedPaths: deps.getProtectedPaths() ?? undefined,
    protectedPathsEnabled: deps.getProtectedPathsEnabled(),
    runtimeDeps: deps.runtimeDeps,
    workspaceReady: turn.workspaceReady,
  });

  /**
   * Исполнение вызова при восстановлении хода — **тот же шов**, что у
   * ребёнка (`createTurnRepairToolRunner`, ADR-155 аддендум B2).
   *
   * Внутри одна цепочка «реестр → MCP-скоуп → переоценка прав → `ToolContext`
   * хода → исполнение → фильтр контента (ADR-146)». Различия циклов передаются
   * данными (`getToolDef`/`evaluate`/`buildContext`/`filter`), а не второй
   * копией правил: копия уже расходилась бы в правах и в IPI-обёртке.
   */
  const runTool = createTurnRepairToolRunner({
    getToolDef: (name) => deps.getToolDef(name),
    // ADR-071 §2.1: MCP-тул вне активного набора сессии недоступен и при
    // переисполнении — тот же per-session скоуп, что у цикла шага.
    isAvailable: (toolDef) => toolDef.source !== 'mcp'
      || (toolDef.mcpServer != null && activeMcpSet.has(toolDef.mcpServer)),
    evaluate: evaluateCall,
    buildContext: (call) => deps.buildToolContext({
      session,
      message: turn.message,
      streamId: turn.streamId,
      projectForState: turn.projectForState,
      workingDir: turn.workingDir,
      ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
      ...(turn.sessionWorktree ? { sessionWorktree: turn.sessionWorktree } : {}),
      provider: turn.provider,
      providerName: turn.providerName,
      modelName: turn.modelName,
      toolPrincipal: turn.toolPrincipal,
      effectiveAgentRole: turn.effectiveAgentRole,
      activeMcpServers,
      executionProfileResolution: turn.executionProfileResolution,
      browserProfileResolution: turn.browserProfileResolution,
      workspaceReady: turn.workspaceReady,
      publishChunk: turn.publishChunk,
      // id вызова — тот же, что в истории: вложенность событий и
      // `extra.callId` у саб-агента остаются привязанными к нему.
      tcId: call.id,
      permissionRef: { config: turn.permissionConfig },
      // Коллектор исходящих частей (вложения ответа) принадлежит **ходу**,
      // которого после рестарта нет. Поэтому тулы, которым он нужен
      // (`send_attachment`), в доигрывании не участвуют вовсе — резолвер
      // подтверждения отвечает «повтори вызов» (`RESUME_UNSUPPORTED_TOOLS`),
      // а не отправляет половину. Для остальных тулов коллектор не нужен,
      // и пустой массив — точное значение, а не заглушка.
      outboundParts: [],
      sessionMode: turn.sessionMode,
      planMode: turn.planMode,
      planApproved: turn.planApproved,
      toolAbortController,
    }),
    filter: {
      // ADR-146: результат инструмента проходит **единый** слой фильтрации
      // контента — тот же, что у цикла шага. Резолвер подтверждения исполняет
      // ЛЮБОЙ тул (`execute_shell`, `web_fetch`, MCP), его вывод — недоверенный.
      promptInjection: deps.securityConfig.promptInjection,
      ...(deps.dictionaryStore ? { dictionaryStore: deps.dictionaryStore } : {}),
      language: session.settings.language || 'ru',
      workingDir: turn.workingDir,
      ...(turn.allowedRoots ? { allowedRoots: turn.allowedRoots } : {}),
    },
  });

  /**
   * Разрешение вызова доигрыванием (ADR-155, аддендум B2): `question` — запись
   * вопроса, `approval` — ожидание подтверждения (вызов ждёт ответа/исполняется
   * после `approved`). Сборка — **единая фабрика**: ровно её же использует
   * прогон саб-агента, поэтому `send_attachment`, порядок «вопрос →
   * подтверждение» и поиск записи по `tool_call_id` у циклов не расходятся.
   */
  const resolveCall = createTurnRepairResolvers({
    ...(deps.questionService ? { questionService: deps.questionService } : {}),
    approvals: deps.approvals,
    executeApprovedCall: (call) => runTool(call, 'approved'),
    // ADR-155 (аддендум B2): ответ «Разрешить в сессии» (`once: false`)
    // доводится до правила в сессии тем же швом, что живой путь. Иначе
    // перевзведённое ожидание исполняло инструмент, но правило не писало, и
    // следующий такой же вызов спрашивал заново.
    grantSessionAllow: (record) => deps.grantRestoredSessionAllow(session, record),
  });

  try {
    return await repairOpenCallsBeforeTurn({
      sessionId: session.id,
      sessionManager: deps.sessionManager,
      eventBus: deps.eventBus,
      // ADR-029/ADR-025: тот же permission-слой, что у вызова шага (внутри
      // `runTool`: вход проверки один на оба пути — переисполнение и
      // исполнение подтверждённого вызова, ADR-155 B2).
      execute: (call: RepairToolCall) => runTool(call, 'replay'),
      // ADR-155 (аддендум B1/B2): доменные резолверы. `question` — запись
      // вопроса durable: ход **ждёт** ответа (ожидание перевзводится
      // `rearmPending`), а не пишет tombstone. `approval` — durable-ожидание
      // подтверждения: `approved` → исполнение ровно один раз (`executeApprovedCall`
      // = `runTool`, гейт повторно не спрашивается), `denied` → отказ с причиной,
      // не решено → ждём. Остальные имена — `null`, решает стратегия `recovery`
      // (`task` доигрывается в boot/`run-cycle`).
      resolve: resolveCall,
      abortSignal: toolAbortController.signal,
    });
  } finally {
    turn.signal.removeEventListener('abort', onAbort);
  }
}
