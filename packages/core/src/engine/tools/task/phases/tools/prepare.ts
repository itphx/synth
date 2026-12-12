/**
 * Шаг 1/3 фазы «батч тулов»: **подготовка** вызовов (ADR-095, шаг K3b).
 *
 * Выполняется последовательно, в порядке вызовов модели: разбор аргументов
 * (в т.ч. оборванного лимитом вывода JSON — ADR-041 × opencode
 * `tool.input-incomplete`), учёт doom-loop, проверка прав ребёнка (ADR-029),
 * ожидание подтверждения (`ask`, PROP-127 T5), сборка `ToolContext` **своего**
 * вызова и IPI-обёртка исполнения (ADR-146). Счётчики и флаги прогона живут
 * здесь по определению: «N одинаковых вызовов подряд», «вызов N+1 видит грант
 * из вызова N» — свойства последовательности.
 *
 * `tool_call.started` публикуется не здесь, а в обёртке исполнения
 * (`instrumentRun`): вызов стартует позже и может ждать подтверждения, а
 * событие обязано отражать факт старта (ADR-118).
 *
 * Ранний выход один: `null` для «кривого» вызова без имени тула — прежний
 * пропуск (ни событий, ни парного результата).
 *
 * Логика перенесена дословно из `phases/execute-tools.ts` (K2d): тела и
 * комментарии внутри них не менялись — снят отступ замыкания, добавлен вход
 * `input` (поля `ExecuteToolsInput` разобраны в локальные имена с теми же
 * именами, что были в замыкании).
 */
import type { ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import { buildDenyResult, executeToolDef } from '../../../tool-execution.js';
import { errorText } from '../../../error-text.js';
import { inputIncompleteResult, isIncompleteToolCall } from '../../../incomplete-call.js';
import { MAX_DOOM_LOOP_COUNT } from '../../../../llm-error.js';
import { isPlanRestricted, type PermissionCheckInput } from '../../../../permission/evaluator.js';
import type { ApprovalRequest } from '../../../../permission/approval.js';
import { buildPermissionPreview } from '../../../../permission/preview.js';
import { t as sm, i18n as i18nMeta } from '../../../../system-messages.js';
import { TOOL_PROGRESS_INTERVAL_MS } from '../../../../turn-heartbeat.js';
import { applySubagentContentFilter, loadSubagentSecretsMap } from '../context.js';
import type { SubagentToolExecution, SubagentToolEvents, SubagentToolPlan } from '../tool-plan.js';
import type { ExecuteToolsInput } from './input.js';

/**
 * Исполнение вызова в фазе исполнения батча.
 *
 * Исключение тула — результат тула (`tool.exec_error`), а не падение
 * прогона: ровно так же, как `executeToolDef` отдаёт ошибку исполнения
 * сама (пара assistant(tool_calls) → tool не рвётся), и так же, как в
 * основном цикле сессии (PROP-127, этап T2).
 */
export const runSubagentTool = async (
  toolDef: ToolDefinition | undefined,
  toolName: string,
  toolArgs: Record<string, unknown>,
  toolExecContext: ToolContext,
): Promise<ToolResult> => {
  if (!toolDef) {
    return {
      content: sm('tool.not_found', { tool: toolName }),
      isError: true,
      metadata: { i18n: i18nMeta('tool.not_found', { tool: toolName }) },
    };
  }
  try {
    return await executeToolDef(toolDef, toolArgs, toolExecContext, toolName);
  } catch (execError) {
    const errText = errorText(execError);
    return {
      content: sm('tool.exec_error', { tool: toolName, error: errText }),
      isError: true,
      metadata: { i18n: i18nMeta('tool.exec_error', { tool: toolName, error: errText }) },
    };
  }
};

/**
 * PROP-127 (этап T3): подготовка вызова — последовательно, в порядке
 * вызовов модели. Возвращает `null` для «кривого» вызова (без имени
 * тула) — такой вызов пропускается целиком (поведение прежнее).
 */
export const prepareSubagentToolCall = async (
  input: ExecuteToolsInput,
  tc: Record<string, unknown>,
): Promise<SubagentToolPlan | null> => {
  const {
    st, stepIteration, stepFinishReason, stepLimitValue,
    doomTracker, doomMode, extra, ctx, childSessionId,
    derivedPermission, childEvaluator, childApprovalManager, subagentDef,
    childSessionMode, childPlanMode, childPlanApproved, childMcpToolSettings,
    childBrowserProfile, subagentType, publishToolEvent,
  } = input;
  const tcId = (tc.id as string) || `subcall_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const func = tc.function as { name: string; arguments: string | Record<string, unknown> } | undefined;
  /** Что уже опубликовано по этому вызову (ADR-118). */
  const events: SubagentToolEvents = { started: false, result: false };
  /**
   * ADR-118: обёртка исполнения вызова — события по факту.
   *
   * `started` — в момент фактического старта (вызов батча), затем вызов
   * исполняется, проходит IPI-обёртку и только тогда публикуется
   * `result`: быстрый вызов больше не висит «выполняется» всё время
   * работы медленного соседа (например `task` рядом с `plan_write`).
   *
   * ADR-118 §5 (addendum «живость хода»): пока вызов исполняется, раз в
   * `TOOL_PROGRESS_INTERVAL_MS` в оба канала уходит `tool_call.progress`
   * (в дочерний — обычной карточкой, без `parent_call_id`). Таймер гасится
   * в `finally`: публикаций после `result` нет.
   */
  const instrumentRun = (
    name: string,
    args: Record<string, unknown>,
    execute: () => Promise<ToolResult>,
  ): (() => Promise<SubagentToolExecution>) => async () => {
    if (!events.started) {
      events.started = true;
      publishToolEvent('tool_call.started', {
        stream_id: extra.streamId,
        session_id: extra.sessionId,
        call_id: tcId,
        name,
        arguments: args,
        iteration: stepIteration,
        // Вложенность внутренних вызовов саб-агента под блоком `task`
        // в родительском стриме (UI строит дерево по parent_call_id).
        parent_call_id: extra.callId,
      });
    }
    const startedAt = Date.now();
    const progressTimer = setInterval(() => {
      publishToolEvent('tool_call.progress', {
        stream_id: extra.streamId,
        session_id: extra.sessionId,
        call_id: tcId,
        name,
        iteration: stepIteration,
        elapsed_ms: Date.now() - startedAt,
        parent_call_id: extra.callId,
      });
    }, TOOL_PROGRESS_INTERVAL_MS);
    // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
    if (typeof progressTimer.unref === 'function') progressTimer.unref();
    try {
      const raw = await execute();
      // IPI-защита: тот же слой, что в основном ходе, — ДО публикации и
      // персиста, чтобы UI и история видели одинаковый контент.
      const result = applySubagentContentFilter(extra, name, args, raw, ctx);
      if (!events.result) {
        events.result = true;
        publishToolEvent('tool_call.result', {
          stream_id: extra.streamId,
          session_id: extra.sessionId,
          call_id: tcId,
          name,
          result,
          iteration: stepIteration,
          parent_call_id: extra.callId,
        });
      }
      return { result, finalized: true };
    } finally {
      clearInterval(progressTimer);
    }
  };

  // Шаг-лимит (паритет с opencode): вызов запрещён `toolChoice: 'none'`,
  // но провайдер его вернул. Не исполняем — пишем парный error-результат,
  // чтобы assistant(tool_calls) не остался без `tool`.
  if (st.stepLimitStep) {
    const toolName = func?.name || 'unknown';
    const limitParams = { tool: toolName, limit: stepLimitValue };
    const limited: ToolResult = {
      content: sm('tool.disabled_by_step_limit', limitParams),
      isError: true,
      metadata: {
        i18n: i18nMeta('tool.disabled_by_step_limit', limitParams),
        isError: true,
      },
    };
    return {
      kind: 'step-limit',
      tcId,
      name: toolName,
      args: {},
      events,
      startedAt: new Date().toISOString(),
      result: limited,
      grantsSession: false,
    };
  }

  // «Кривой» вызов модели (без имени инструмента) — пропускаем целиком:
  // ни `tool_call.started`, ни парного tool-результата (в отличие от
  // цикла основной сессии — здесь поведение прежнее).
  if (!func?.name) return null;

  const toolName = func.name;
  let toolArgs: Record<string, unknown>;
  if (typeof func.arguments === 'string') {
    // ADR-041 × opencode `tool.input-incomplete`: ответ оборван лимитом
    // вывода (`finish_reason: length`) — JSON аргументов может быть
    // недописан. Такой вызов НЕ исполняем (пустые args дали бы модели
    // «malformed JSON»/ошибку схемы), а пишем парный error-результат
    // с причиной и подсказкой.
    if (isIncompleteToolCall(stepFinishReason, func.arguments)) {
      return {
        kind: 'short-circuit',
        tcId,
        name: toolName,
        args: {},
        events,
        startedAt: new Date().toISOString(),
        result: inputIncompleteResult(toolName),
        grantsSession: false,
      };
    }
    try { toolArgs = JSON.parse(func.arguments); } catch { toolArgs = {}; }
  } else {
    toolArgs = func.arguments || {};
  }

  const tcStartedAt = new Date().toISOString();

  // Защита от зацикливания: одинаковый вызов с одинаковыми аргументами.
  // Счётчик общий на весь прогон, поэтому считается последовательно, в
  // порядке вызовов модели (фаза подготовки).
  const doomKey = `${toolName}:${JSON.stringify(toolArgs)}`;
  const doomCount = (doomTracker.get(doomKey) || 0) + 1;
  doomTracker.set(doomKey, doomCount);

  if (doomCount >= MAX_DOOM_LOOP_COUNT) {
    // Hard-режим: прогон завершается после фиксации этого вызова (ниже).
    // Счётчик/инструмент нужны и для durable-записи (`metadata.doom_loop`),
    // и для конверта `task_result` родителю.
    if (doomMode === 'hard') st.doomHardStop = { tool: toolName, count: doomCount };
    return {
      kind: 'doom',
      tcId,
      name: toolName,
      args: toolArgs,
      events,
      startedAt: tcStartedAt,
      content: sm('tool.doom_loop', { tool: toolName, count: String(doomCount) }),
      grantsSession: false,
    };
  }

  // ADR-118: `tool_call.started` здесь НЕ публикуется — событие ушло в
  // обёртку исполнения (`instrumentRun`): подготовка идёт последовательно
  // по всему сегменту, а вызов стартует позже и может ждать подтверждения.

  const toolDef = extra.toolRegistry?.get(toolName);
  // Контекст исполнения тула — свой на каждый вызов (PROP-127): собирается
  // на фазе подготовки (последовательно) и используется только этим
  // вызовом.
  const toolExecContext: ToolContext = {
    ...ctx,
    abortSignal: ctx.abortSignal,
    // Сессия тула ребёнка — **его собственная** (реестр блокирующих и
    // фоновых прогонов, лог процесса, audit исполнений, терминалы,
    // egress-журнал): `execute_shell`/`ssh_exec`/`script_run` внутри
    // сабагента принадлежат ребёнку (`POST /sessions/<child>/background`
    // отвязывает их, `detachAll(parent)` — нет). `extra.sessionId`
    // остаётся родительским (события/permission/проектный и
    // automation-скоуп, обфускация Gateway) — см. аудит в
    // `packages/core/AGENTS.md`. Без дочерней сессии — как было.
    ...(childSessionId ? { sessionId: childSessionId } : {}),
    // PROP-124 §2: ключи SSH — по роли **ребёнка**, а не родителя:
    // `agentIds` — ACL ключа, и ключ родителя (другой роли) сабагенту
    // не принадлежит. Сборка — копия extra (объект родителя не меняем);
    // без сборщика — fail-closed (ключи не выдаются вовсе).
    extra: {
      ...(extra as unknown as Record<string, unknown>),
      // ADR-029/ADR-126 §5: правила прав **ребёнка** — эффективные правила
      // прогона (резолв по цепочке `parentId` + `deny`-дополнения роли):
      // собственные правила сессии ребёнка больше не содержат копии
      // правил родителя (chain-no-copy). Это нужно тулу `script_list`
      // (скрытие deny-скриптов) и не дублирует enforcement
      // permission-слоя (`childEvaluator`).
      permissionConfig: derivedPermission,
      // ADR-039: todo-тулы ребёнка меняют **его** список, а не список
      // родителя. `sessionId` в extra остаётся родительским (события,
      // permission.ask/replied, проектный/automation-скоуп).
      todoSessionId: childSessionId,
      // PROP-135 (браузерный контур): профиль ребёнка — его роль/проект.
      executionBrowserProfile: childBrowserProfile,
      sshSecrets: extra.sshSecretsFor
        ? extra.sshSecretsFor({
            agentRole: subagentDef?.id ?? subagentType,
            isPlan: isPlanRestricted(childSessionMode, childPlanMode, childPlanApproved),
          })
        : async () => [],
    },
  };

  // ADR-029: permission-check саб-агента — permissions дочерней сессии
  // (родитель + deny-дополнения) применяются к каждому tool_call.
  //
  // PROP-127 (этап T5): вход проверки сохраняем — после гранта
  // «Разрешить в сессии» его можно переоценить (соседний запрос,
  // покрытый новым правилом, одобряется без нового вопроса).
  const checkInput: PermissionCheckInput = {
    toolName,
    params: toolArgs,
    workingDir: ctx.workingDir,
    // ADR-114: периметр дочерней сессии тот же, что у родителя (она
    // наследует рабочий каталог worktree) — корень проекта тоже «свой».
    ...(ctx.allowedRoots && ctx.allowedRoots.length > 0 ? { allowedRoots: ctx.allowedRoots } : {}),
    capabilities: toolDef?.capabilities,
    agentCapabilities: subagentDef?.capabilities,
    sessionMode: childSessionMode,
    planMode: childPlanMode,
    planApproved: childPlanApproved,
    mcpToolSettings: childMcpToolSettings,
    shellPolicy: extra.shellPolicy ?? undefined,
    protectedPaths: extra.protectedPaths ?? undefined,
    protectedPathsEnabled: extra.protectedPathsEnabled,
    // ADR-070 §2.9.1: зависимость окружения (git/rg/sh) — как у родителя.
    runtimeDeps: extra.runtimeDeps,
    // ADR-075: гейт рабочего каталога проекта — как у родителя.
    workspaceReady: extra.workspaceReady,
  };
  const permissionDecision = childEvaluator.check(checkInput);

  // Журнал решений по правам (`scope:'permission'`): в режиме
  // `audit.permission.mode='all'` пишется и **автоматическое** решение по
  // правилу (`outcome:'rule'`); `ask` решением не является (его исход
  // пишет шов ожидания подтверждения), в `decisions` записи нет —
  // фильтр режима внутри шва. Сессия записи — родительская
  // (`extra.sessionId`): туда же публикуются ask'и ребёнка.
  if (permissionDecision.action !== 'ask' && extra.sessionId) {
    extra.permissionAudit?.rule({
      sessionId: extra.sessionId,
      toolName,
      action: permissionDecision.action,
      ...(permissionDecision.matchedRule
        ? { matchedRule: permissionDecision.matchedRule }
        : {}),
      callId: tcId,
      ...(extra.streamId ? { turnId: extra.streamId } : {}),
      ...(toolName === 'execute_shell' && typeof toolArgs.command === 'string'
        ? { command: toolArgs.command }
        : {}),
    });
  }

  if (permissionDecision.action === 'deny') {
    return {
      kind: 'resolved',
      tcId,
      name: toolName,
      args: toolArgs,
      events,
      startedAt: tcStartedAt,
      result: buildDenyResult({
        reason: permissionDecision.reason,
        matchedRule: permissionDecision.matchedRule,
        messageId: permissionDecision.messageId,
        params: permissionDecision.params as Record<string, string> | undefined,
        contextConfig: extra.contextConfig,
      }),
      userDenied: false,
      grantsSession: false,
    };
  }

  if (permissionDecision.action === 'ask') {
    // ask публикуется в родительскую сессию (extra.sessionId) —
    // пользователь основной сессии видит запрос и отвечает.
    const approvalAskReason = extra.contextConfig && permissionDecision.messageId
      ? (extra.contextConfig.getSecurityMessage(permissionDecision.messageId, 'en', permissionDecision.params)
        ?? permissionDecision.reason)
      : permissionDecision.reason;
    // ADR-029 (аддитивно): превью изменений — как в основном ходе:
    // пользователь видит, ЧТО именно саб-агент собирается изменить.
    const preview = await buildPermissionPreview({
      toolName,
      args: toolArgs,
      workingDir: ctx.workingDir,
      secretsMap: await loadSubagentSecretsMap(extra),
    });
    const approval: ApprovalRequest = {
      approvalId: `approval_${tcId}`,
      callId: tcId,
      // Миграция 056: вызов лежит в истории **ребёнка** (`childSessionId`),
      // хотя ask публикуется в сессию родителя (см. `prepareWaiter` ниже).
      // Значение передаётся явно — здесь владелец истории известен; без него
      // ответ на восстановленное подтверждение искал бы открытый вызов
      // обходом дерева сессий. Прогон без дочерней сессии (`context_mode:
      // none`) историю не пишет вовсе — тогда поля нет, и запись остаётся
      // legacy-формой (доигрывать такой вызов всё равно неоткуда).
      ...(childSessionId ? { callSessionId: childSessionId } : {}),
      toolName,
      arguments: toolArgs,
      reason: approvalAskReason,
      ...(preview ? { preview } : {}),
      // Структурная причина ask'а («виновник») — как в основном ходе.
      trigger: {
        ...(permissionDecision.messageId ? { messageId: permissionDecision.messageId } : {}),
        ...(permissionDecision.params ? { params: permissionDecision.params } : {}),
        ...(permissionDecision.matchedRule ? { matchedRule: permissionDecision.matchedRule } : {}),
        ...(permissionDecision.askKind ? { askKind: permissionDecision.askKind } : {}),
      },
    };
    // PROP-127 (этап T5): ожидание готовится здесь, публикуется и
    // ждётся в параллельной фазе — несколько `ask` одного шага висят
    // одновременно.
    const waiter = childApprovalManager.prepareWaiter(
      extra.sessionId!,
      approval,
      derivedPermission.askTimeoutMs,
      // «Стоп» родителя снимает ожидание подтверждения (иначе тул
      // висел бы до ask-таймаута).
      ctx.abortSignal,
    );
    return {
      kind: 'ask',
      tcId,
      name: toolName,
      args: toolArgs,
      events,
      startedAt: tcStartedAt,
      waiter,
      approval,
      checkInput,
      permissionDecision,
      run: instrumentRun(toolName, toolArgs, () =>
        runSubagentTool(toolDef, toolName, toolArgs, toolExecContext)),
      grantsSession: false,
    };
  }

  // allow — обычное выполнение
  return {
    kind: 'execute',
    tcId,
    name: toolName,
    args: toolArgs,
    events,
    startedAt: tcStartedAt,
    run: instrumentRun(toolName, toolArgs, () =>
      runSubagentTool(toolDef, toolName, toolArgs, toolExecContext)),
    grantsSession: false,
  };
};
