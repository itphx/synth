/**
 * Входы фазы «батч тулов» цикла саб-агента (ADR-095, шаг K3b).
 *
 * `ExecuteToolsInput` собирается циклом на каждый шаг и приходит значением в
 * три шага батча: подготовку (`prepare.ts`), исполнение (`run.ts`) и фиксацию
 * (`commit.ts`). Отдельный модуль, потому что тип читают все три шага, а не
 * один оркестратор; `phases/execute-tools.ts` его реэкспортирует — поверхность
 * прежняя.
 *
 * Мутабельные накопления прогона (`st`), история запроса (`messages` — фаза
 * дописывает в неё парные `tool`-результаты) и счётчик doom-loop
 * (`doomTracker`, общий на прогон) приходят объектами; ресурсы прогона
 * (`childEvaluator`, `childApprovalManager`) — значениями; производные
 * конфигурации (`derivedPermission`, `stepLimitValue`, снимок настроек
 * ребёнка) — тоже значениями, поэтому замыканий на тело цикла у фазы нет.
 */
import type {
  AgentDefinition, LlmFinishReason, McpServerToolSettings, PermissionConfig,
  PlanMode, SessionMode, ToolContext,
} from '@itphx/synth-shared';
import type { LLMMessage } from '../../../../../providers/base.js';
import type { DoomLoopMode } from '../../../../llm-error.js';
import type { PermissionEvaluator } from '../../../../permission/evaluator.js';
import type { PermissionApprovalManager } from '../../../../permission/approval.js';
import type { SubagentCycleState } from '../../cycle-state.js';
import type { TaskExtra } from '../../types.js';

/**
 * Входы фазы «батч тулов».
 *
 * Мутабельные накопления прогона (`st`), история запроса (`messages` — фаза
 * дописывает в неё парные `tool`-результаты) и счётчик doom-loop (`doomTracker`,
 * общий на прогон) приходят объектами; ресурсы прогона (`childEvaluator`,
 * `childApprovalManager`) — значениями; производные конфигурации
 * (`derivedPermission`, `stepLimitValue`, снимок настроек ребёнка) — тоже
 * значениями, поэтому замыканий на тело цикла у фазы нет.
 */
export interface ExecuteToolsInput {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  /** LLM-контекст ребёнка: фаза дописывает в него парные `tool`-результаты. */
  messages: LLMMessage[];
  /** Вызовы модели этого шага (в порядке ответа) — вход фазы подготовки. */
  toolCalls: Record<string, unknown>[];
  /** Номер шага агента (события, записи вызовов, `metadata.tool_results`). */
  stepIteration: number;
  /** Причина завершения ответа шага — обрезанные аргументы (ADR-041). */
  stepFinishReason: LlmFinishReason | undefined;
  /** Лимит шагов строкой — текст отказа `tool.disabled_by_step_limit`. */
  stepLimitValue: string;
  /** Счётчик одинаковых вызовов за прогон (`tool:args` → сколько раз). */
  doomTracker: Map<string, number>;
  /** Режим защиты от зацикливания (`llm.doomLoop.mode`). */
  doomMode: DoomLoopMode;
  extra: TaskExtra;
  /** Контекст исполнения родителя (копируется на каждый вызов). */
  ctx: ToolContext;
  /** Дочерняя сессия: история результатов, события её канала, гранты. */
  childSessionId?: string | undefined;
  /** Сессия-владелец истории для дозаписи (`appendChildMessage`). */
  parentSessionId: string;
  /** Эффективные правила прав ребёнка (грант «в сессии» пишется сюда). */
  derivedPermission: PermissionConfig;
  /** Проверка прав ребёнка (ADR-029) — решение по каждому вызову. */
  childEvaluator: PermissionEvaluator;
  /** Ожидания подтверждений ребёнка (публикация/решение, ADR-106). */
  childApprovalManager: PermissionApprovalManager;
  /** Определение роли саб-агента (capabilities/SSH-ACL/браузерный профиль). */
  subagentDef?: AgentDefinition | undefined;
  /** Режим дочерней сессии (plan/act/yolo) — вход проверки прав. */
  childSessionMode: SessionMode;
  /** Режим плана дочерней сессии. */
  childPlanMode: PlanMode;
  /** План ребёнка утверждён. */
  childPlanApproved: boolean;
  /** Настройки MCP-тулов ребёнка — вход проверки прав. */
  childMcpToolSettings?: Record<string, McpServerToolSettings> | undefined;
  /** PROP-135: браузерный профиль прогона ребёнка. */
  childBrowserProfile?: string | undefined;
  /** Роль саб-агента (запись вызовов/события). */
  subagentType: string;
  /** Публикатор события инструмента в оба канала (родитель + ребёнок). */
  publishToolEvent: (
    type: 'tool_call.started' | 'tool_call.result' | 'tool_call.progress',
    data: Record<string, unknown>,
  ) => void;
}
