/**
 * ADR-095 (шаг O5a): **права и подтверждения вызова** — общие швы батча шага.
 *
 * Здесь живут три вещи, которые обязаны быть общими для обоих источников
 * решения (политика и человек) и потому не могут остаться в замыкании одной
 * фазы:
 *
 * - `applyPermissionDeny` (ADR-030/ADR-029) — событие `permission.denied`,
 *   неблокирующий хук `permission_denied`, error-результат для модели и учёт
 *   повторяющихся отказов (защита от бесконечного повтора одного и того же
 *   deny-вызова: doom-loop такие вызовы намеренно не считает) и ролевой
 *   блокировки (`matchedRule: 'role.unavailable'`);
 * - `trackDoomLoop` (ADR-070) — счётчик одинаковых вызовов за ход, порог и
 *   `hard`-режим (`st.doomHardStop`: терминальный исход — после фиксации шага);
 * - `buildPermissionApproval` (ADR-106 Ф3, ADR-029) — сборка запроса
 *   подтверждения: пара «действие × цель», превью изменений, план сессионного
 *   shell-гранта и структурная причина ask'а для полосы подтверждения.
 *
 * Публикация и ожидание подтверждений — не здесь: они часть решений сегмента
 * (`resolveSegmentApprovals`, `tool-loop-commit.ts`).
 *
 * Логика перенесена дословно: условия, тексты и комментарии не менялись.
 * Изменились способ доступа к среде оркестратора (`deps.*` вместо `this._X`) и
 * каркас функций (среда шага приходит аргументами, результат — значением).
 */
import type {
  PermissionDecision,
  PermissionPreview,
  Session,
  ToolDefinition,
} from '@itphx/synth-shared';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
import type { ApprovalRequest, ApprovalWaiter } from '../../permission/approval.js';
import type { HookBus } from '../../hooks/hook-bus.js';
import type { EventType } from '@itphx/synth-shared';
import { buildDenyResult } from '../../tools/tool-execution.js';
import { MAX_DOOM_LOOP_COUNT } from '../../llm-error.js';
import { warning } from '../../../logger.js';
import { t as sm, i18n as i18nMeta } from '../../system-messages.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';
import type { ToolCallOutcome } from './tool-loop-result.js';
import { authorityActionForTool } from '../../authority/actions.js';
import { deriveAuthorityTarget } from '../../authority/target.js';
import { shellGrantPlan } from '../../security/shell-guard.js';
import { resolvePath } from '../../tools/path-utils.js';

/**
 * Порог одинаковых deny-вызовов подряд, после которого ход завершается
 * (deny не обрывает ход, но и бесконечно повторяться не должен).
 */
export const MAX_REPEATED_DENY_COUNT = 5;

/** Среда отказа: шаг, сессия, вызов и решение permission-слоя. */
export interface PermissionDenyArgs {
  st: ToolLoopState;
  session: Session;
  tcId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  decision: PermissionDecision;
  reason: string;
  agentRole: string | undefined;
}

/** Швы отказа: событие сессии и неблокирующий хук аудита безопасности. */
export interface PermissionDenyDeps {
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
  hooks: HookBus | null;
}

  /**
   * ADR-030/ADR-029: отказ по правам — событие сессии, неблокирующий хук
   * аудита безопасности, счётчики шага и error-результат для модели.
   *
   * Общая точка для обоих источников отказа: политика (решение принято
   * в фазе подготовки) и пользователь (решение пришло в параллельной
   * фазе) — иначе правила разошлись бы.
   */
export function applyPermissionDeny(args: PermissionDenyArgs, deps: PermissionDenyDeps): ToolCallOutcome {
  const { st, session, agentRole } = args;
  const { publish, hooks } = deps;
    publish(session.id, 'permission.denied', {
      session_id: session.id,
      call_id: args.tcId,
      tool: args.toolName,
      arguments: args.toolArgs,
      reason: args.reason,
      matched_rule: args.decision.matchedRule,
    });
    // ADR-030: `permission_denied` — неблокирующий эмит рядом с событием
    // сессии (аудит безопасности/уведомления ИБ).
    hooks?.emitAsync('permission_denied', {
      tool: args.toolName,
      input: args.toolArgs,
      ...(args.reason ? { reason: args.reason } : {}),
    });
    const denyResult = buildDenyResult({
      reason: args.reason,
      content: args.reason || sm('tool.permission_denied_default'),
      matchedRule: args.decision.matchedRule,
      messageId: args.decision.messageId,
      params: args.decision.params as Record<string, string> | undefined,
    });
    st.hadDeny = true;
    // ADR-070 §2.9.1 (обновлено 2026-10-29): отказ — ролевой,
    // пользовательский или политики — возвращается модели как обычный
    // `tool_result`; следующая LLM-итерация запускается штатно, модель
    // может выбрать другой инструмент. Ролевой отказ запоминаем только
    // для фоллбек-текста, если содержательного ответа не будет.
    if (args.decision.matchedRule === 'role.unavailable') {
      st.roleBlocked = true;
      st.roleBlockedTool = args.toolName;
      st.roleBlockedAgent = agentRole;
    }
    // Предохранитель от бесконечного повтора одного и того же
    // deny-вызова (doom-loop такие вызовы намеренно не считает).
    const denyKey = `${args.toolName}:${JSON.stringify(args.toolArgs)}`;
    st.denyRepeatCount = st.denyRepeatKey === denyKey ? st.denyRepeatCount + 1 : 1;
    st.denyRepeatKey = denyKey;
    if (st.denyRepeatCount >= MAX_REPEATED_DENY_COUNT) {
      st.denyLoopExceeded = true;
    }
    return denyResult;
}

/**
 * Тулы, для которых doom-loop **не** срабатывает.
 *
 * Это чисто **наблюдающие** тулы: повторный «посмотреть список» — нормальная
 * практика мониторинга (агент смотрит, появился ли терминал/процесс/сессия), а
 * не признак зацикливания. Прерывать такой ход нельзя: агент теряет
 * возможность дождаться результата.
 *
 * `terminal_write` — **ввод**, а не действие: повтор одного и того же нажатия
 * нормален (префикс tmux `Ctrl-b`, стрелки/навигация в TUI, макросы, повторная
 * отправка символа). Эвристика одинаковых аргументов применяется к «действиям»
 * (файлы, команды, сеть), где повтор означает застревание; для keystroke-тула
 * одинаковые аргументы — обычная последовательность нажатий. Мутирующие
 * тулы-действия в список **не** входят — для них doom-loop остаётся защитой.
 * (`terminal_run`/`execute_shell` остаются под защитой.)
 *
 * `terminal_read`/`terminal_snapshot` — **наблюдение/keystroke — не действия**:
 * агент опрашивает экран и вывод с одинаковыми аргументами, пока идёт работа в
 * TUI (сборка, тесты, установка). Опрос «тем же вызовом» — это ожидание
 * результата, а не застревание; прерывать ход нельзя.
 *
 * `terminal_signal` — тоже **не действие-мутация**, хотя и меняет состояние
 * терминала: повторный `INT`/`QUIT`/`TSTP` — нормальная реакция агента («ещё
 * раз прервать», «повторить Ctrl+C», «приостановить»), а не зацикливание;
 * повторная отправка того же сигнала ничего не «застревает» и не выполняется
 * заново как команда. (`terminal_run`/`execute_shell` остаются под защитой.)
 */
/**
 * PROP-141: read-only действия тулов с `action` — не считаются зацикливанием.
 *
 * `timer list`/`alarm list`/`show` в длинном ходе — это мониторинг состояния
 * (как `process_list`), а не повтор одного и того же действия: третий
 * одинаковый вызов не должен «ломать цикл».
 */
const READ_ONLY_TOOL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  timer: new Set(['list', 'show']),
  alarm: new Set(['list', 'show']),
};

/** Read-only вызов тула (`list`/`show` у автоматизаций). */
function isReadOnlyToolCall(toolName: string, args: unknown): boolean {
  const actions = READ_ONLY_TOOL_ACTIONS[toolName];
  if (!actions) return false;
  if (!args || typeof args !== 'object') return false;
  const action = (args as { action?: unknown }).action;
  return typeof action === 'string' && actions.has(action);
}

const DOOM_LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'terminal_list',
  'terminal_read',
  'terminal_snapshot',
  'terminal_write',
  'terminal_signal',
  'process_list',
  'list_sessions',
]);

/** Среда doom-loop: накопители шага и вызов модели. */
export interface DoomLoopArgs {
  st: ToolLoopState;
  toolName: string;
  toolArgs: Record<string, unknown>;
}

/** Швы doom-loop: режим хода (`llm.doomLoop.mode`). */
export interface DoomLoopDeps {
  doomLoopMode: 'soft' | 'hard';
}

/**
 * Учесть вызов в счётчике doom-loop; вернуть результат-политику при пороге.
 *
 * Вызывается только для вызовов, НЕ заблокированных политикой и хуком: каждая
 * deny-попытка должна получать понятный feedback с объяснением причины
 * запрета, а не «Цикл прерван».
 */
export function trackDoomLoop(args: DoomLoopArgs, deps: DoomLoopDeps): ToolCallOutcome | undefined {
  const { st, toolName, toolArgs } = args;
  const { doomLoopMode } = deps;
  // Исключения — часть политики вызова (см. константы выше).
  if (DOOM_LOOP_EXEMPT_TOOLS.has(toolName) || isReadOnlyToolCall(toolName, toolArgs)) {
    return undefined;
  }
  // Doom loop detection — только для вызовов, НЕ заблокированных
  // политикой. Deny-вызовы исключены: каждая попытка должна получать
  // понятный feedback с объяснением причины запрета, а не «Цикл
  // прерван». Механика для повторяющихся легальных вызовов сохраняется.
  // Чисто наблюдающие тулы (`terminal_list`/`terminal_read`/
  // `terminal_snapshot`/`process_list`/`list_sessions`), keystroke-тул
  // `terminal_write` и `terminal_signal` исключены: повторный «посмотреть
  // список/экран/вывод» — мониторинг (ожидание результата в TUI), повтор
  // нажатия (tmux-префикс, стрелки, макросы) — ввод, а повтор сигнала
  // (INT/QUIT/TSTP) — обычная реакция, а не зацикливание. Мутации
  // терминала (`terminal_run`/`terminal_open`/`terminal_close`) остаются
  // под защитой.
  const doomKey = `${toolName}:${JSON.stringify(toolArgs)}`;
  const doomCount = (st.doomLoopTracker.get(doomKey) || 0) + 1;
  st.doomLoopTracker.set(doomKey, doomCount);

  if (doomCount >= MAX_DOOM_LOOP_COUNT) {
    warning('ORCHESTRATOR', `Doom loop detected: ${toolName} called ${doomCount} times with same args`);
    const doomParams = { tool: toolName, count: String(doomCount) };
    // Hard-режим: ход завершается после фиксации этого вызова (ниже по
    // циклу) — `short-circuit`-результат пишется в историю как обычно,
    // чтобы пара assistant(tool_calls) → tool не порвалась.
    if (doomLoopMode === 'hard') st.doomHardStop = { tool: toolName, count: doomCount };
    const doomResult = {
      content: sm('tool.doom_loop', doomParams),
      isError: true,
      metadata: { i18n: i18nMeta('tool.doom_loop', doomParams) },
    };
    return doomResult;
  }
  return undefined;
}

/** Среда запроса подтверждения — снимок вызова и решения по правам. */
export interface PermissionApprovalArgs {
  session: Session;
  streamId: string;
  tcId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  workingDir: string;
  toolDef: ToolDefinition | undefined;
  decision: PermissionDecision;
  /** ADR-106 Ф0/Ф4: принципал хода — зафиксирован на сообщении. */
  principal: AuthorityPrincipal;
  /** ADR-029: таймаут ожидания из эффективного конфига прав хода. */
  timeoutMs: number;
  /** «Стоп» снимает ожидание подтверждения (резолв `cancelled:true`). */
  signal: AbortSignal;
}

/** Швы запроса подтверждения — среда оркестратора явно. */
export interface PermissionApprovalDeps {
  /** ADR-029: превью изменений для запроса подтверждения. */
  buildPermissionPreview: (
    toolName: string,
    args: Record<string, unknown>,
    workingDir: string,
    sessionId: string,
  ) => Promise<PermissionPreview | undefined>;
  /** ADR-106 Ф3: подготовка ожидания (публикуется в параллельной фазе). */
  prepareWaiter: (
    sessionId: string,
    request: ApprovalRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => ApprovalWaiter;
  /** Локализованный текст политики по решению permission-слоя. */
  securityMessage: (decision: PermissionDecision, lang: string) => string | undefined;
}

/**
 * Собрать запрос подтверждения вызова (публикует и ждёт его не он).
 *
 * Возвращаются оба объекта сразу: запрос — для `permission.asked` и реестра
 * подтверждений, ожидание — для параллельной фазы сегмента (несколько `ask`
 * одного шага висят одновременно).
 */
export async function buildPermissionApproval(
  args: PermissionApprovalArgs,
  deps: PermissionApprovalDeps,
): Promise<{ request: ApprovalRequest; waiter: ApprovalWaiter }> {
  const {
    session, streamId, tcId, toolName, toolArgs, workingDir, toolDef, decision, principal,
    timeoutMs, signal,
  } = args;
  const { buildPermissionPreview, prepareWaiter, securityMessage } = deps;
  // Решение по правам — под прежним именем (тело перенесено дословно).
  const permissionDecision = decision;
  const turnPrincipal = principal;
      // ADR-106 Ф3: пара «действие × цель» для привязки подтверждения.
      // Задана — запрос привязан к ходу, и ответ принимает только
      // носитель покрывающего гранта (реестр подтверждений).
      const bindingTarget = deriveAuthorityTarget({
        toolName,
        params: toolArgs,
        workingDir,
        sessionId: session.id,
        ...(toolDef?.capabilities ? { capabilities: toolDef.capabilities } : {}),
        ...(toolDef?.source ? { toolSource: toolDef.source } : {}),
      }).target;
      const bindingAction = authorityActionForTool(toolName, toolDef?.capabilities);
      // ADR-029 (аддитивно): превью изменений — пользователь подтверждает
      // запись и должен видеть, ЧТО именно изменится. Не посчиталось →
      // превью нет, запрос подтверждения работает как прежде.
      const preview = await buildPermissionPreview(toolName, toolArgs, workingDir, session.id);
      // План сессионного shell-гранта. Для `execute_shell` поля `save`/
      // `saveDirectories` передаются всегда: пустые массивы — сигнал
      // «в сессии сохранить нельзя» (кнопка «Разрешить в сессии» не
      // показывается). Грант строится по сегменту-виновнику: для
      // непроверяемой динамики командный паттерн не выдаётся, вместо него
      // — каталог (`external_directory`); `protected`/`mutation`/`cwd` не
      // снимаются грантом вовсе.
      const isShellTool = toolName === 'execute_shell';
      // База для каталогов гранта — то же, что `shellCwd` shell-policy:
      // `cwd` тула (относительно рабочего каталога) или рабочий каталог.
      const grantCwd = typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() !== ''
        ? resolvePath(toolArgs.cwd, workingDir)
        : workingDir;
      const grantPlan = isShellTool && typeof toolArgs.command === 'string'
        ? shellGrantPlan(toolArgs.command, {
          params: permissionDecision.params,
          askKind: permissionDecision.askKind,
          ...(permissionDecision.askPaths ? { paths: permissionDecision.askPaths } : {}),
        }, { cwd: grantCwd })
        : null;
      const approvalRequest: ApprovalRequest = {
        approvalId: `approval_${tcId}`,
        callId: tcId,
        // Миграция 056: вызов этого запроса лежит в истории хода — в сессии,
        // которую обрабатывает оркестратор. Значение пишется в запись
        // ожидания durable, чтобы ответ на восстановленное подтверждение
        // проверял открытость вызова **точечно**, а не обходом дерева.
        callSessionId: session.id,
        toolName,
        arguments: toolArgs,
        reason: securityMessage(permissionDecision, 'en')
          ?? permissionDecision.reason,
        // ADR-106 Ф0: принципал и ход запроса (аддитивные поля
        // события `permission.asked`). ADR-106 Ф4: принципал хода —
        // зафиксированный при приёме ввода (на сообщении), а не
        // «текущий владелец сессии».
        principal: turnPrincipal,
        turnId: streamId,
        // ADR-106 Ф3: привязка к действию и цели.
        ...(bindingAction ? { action: bindingAction } : {}),
        ...(bindingTarget ? { target: bindingTarget } : {}),
        // ADR-029: превью изменений (дифф по файлам).
        ...(preview ? { preview } : {}),
        // Паттерны/каталоги shell-гранта и точные сегменты — для полосы
        // подтверждения. Для неcнимаемых ask'ов оба массива пусты.
        ...(isShellTool
          ? {
            save: grantPlan?.patterns ?? [],
            commands: grantPlan?.commands ?? [],
            ...(grantPlan && grantPlan.directories.length > 0
              ? { saveDirectories: grantPlan.directories }
              : {}),
          }
          : {}),
        // Структурная причина ask'а («виновник»): id сообщения +
        // параметры + вид ask'а — UI показывает, ЧТО вызвало вопрос.
        trigger: {
          ...(permissionDecision.messageId ? { messageId: permissionDecision.messageId } : {}),
          ...(permissionDecision.params ? { params: permissionDecision.params } : {}),
          ...(permissionDecision.matchedRule ? { matchedRule: permissionDecision.matchedRule } : {}),
          ...(permissionDecision.askKind ? { askKind: permissionDecision.askKind } : {}),
        },
      };
      // Ожидание готовится здесь, публикуется и ждётся в параллельной
      // фазе: так несколько `ask` одного шага висят одновременно.
      const waiter = prepareWaiter(
        session.id,
        approvalRequest,
        timeoutMs,
        // «Стоп» снимает ожидание подтверждения (иначе инструмент висел
        // бы до ask-таймаута): отмена хода резолвит `cancelled:true`.
        signal,
      );
  return { request: approvalRequest, waiter };
}
