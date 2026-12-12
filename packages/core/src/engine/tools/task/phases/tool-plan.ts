/**
 * Планы вызова инструмента в цикле саб-агента (ADR-095, шаг K2a).
 *
 * Типы описывают решение по каждому вызову модели до исполнения: что уже
 * опубликовано событийно (ADR-118), надо ли ждать подтверждения пользователя
 * (PROP-127 T5), известен ли результат без исполнения (`step-limit`,
 * `short-circuit`, `doom`, отказ прав). Живут отдельно от `run-cycle.ts`, чтобы
 * фазы подготовки/исполнения вызова могли принимать план параметром, а не
 * замыкаться на тело цикла.
 */
import type { PermissionDecision, ToolResult } from '@itphx/synth-shared';
import type { ApprovalRequest, ApprovalWaiter } from '../../../permission/approval.js';
import type { PermissionCheckInput } from '../../../permission/evaluator.js';

/**
 * ADR-118: события вызова публикуются по факту, а не по фазам шага.
 *
 * `tool_call.started` — вызов **реально стартовал** (обёртка исполнения),
 * `tool_call.result` — готов **исход этого вызова** (там же: после IPI-обёртки,
 * тем же контентом, что уйдёт в историю). Вызовы, которые не исполняются
 * (`step-limit`, `short-circuit`, `doom`, отказ прав), получают событийную
 * пару в фазе фиксации: без неё UI оставил бы карточку без результата.
 */
export interface SubagentToolEvents {
  started: boolean;
  result: boolean;
}

/**
 * Исход исполнения вызова в батче: результат и признак того, что он уже
 * прошёл финальную обработку (IPI-обёртка) в фазе исполнения.
 */
export interface SubagentToolExecution {
  result: ToolResult;
  finalized: boolean;
}

/**
 * PROP-127 (этап T3): план одного вызова инструмента в цикле саб-агента.
 *
 * - `step-limit` — вызов, запрещённый лимитом шагов: не исполняется, но
 *   событийная пара публикуется в фазе фиксации (ADR-118).
 * - `doom` — вызов, остановленный защитой от зацикливания: в историю пишется
 *   парный tool-результат, но в `tool_calls` вызов не попадает; события — в
 *   фазе фиксации (ADR-118).
 * - `resolved` — вызов, решённый без исполнения (отказ прав, отсутствующий
 *   тул): результат известен, общий хвост фазы фиксации выполняется.
 * - `ask` — вызов, ждущий подтверждения пользователя (PROP-127 T5): решение
 *   принимается в параллельной фазе, затем вызов становится `execute`
 *   (одобрен) или `resolved` (отказ/таймаут/каскад).
 * - `execute` — вызов, исполняемый в фазе исполнения батча; у него свой
 *   `ToolContext` и свой исполнитель.
 */
export interface SubagentToolPlanBase {
  /** id вызова — привязка результата, пары assistant→tool и событий. */
  tcId: string;
  /** Имя тула в событии и истории. */
  name: string;
  /** Аргументы вызова (в истории/метаданных). */
  args: Record<string, unknown>;
  /** Что уже опубликовано по этому вызову (см. `SubagentToolEvents`). */
  events: SubagentToolEvents;
  /** Момент начала вызова — в `tool_calls.started_at`. */
  startedAt: string;
  /**
   * Вызов изменил правила прав ребёнка («Разрешить в сессии») — **барьер**:
   * следующий вызов обязан видеть новое правило, поэтому он готовится уже
   * после фиксации этого вызова.
   */
  grantsSession: boolean;
}

export type SubagentToolPlan =
  | (SubagentToolPlanBase & { kind: 'step-limit'; result: ToolResult })
  // Результат известен без исполнения и без аргументов: аргументы вызова
  // оборваны лимитом вывода (`tool.input_incomplete`, ADR-041).
  | (SubagentToolPlanBase & { kind: 'short-circuit'; result: ToolResult })
  | (SubagentToolPlanBase & { kind: 'doom'; content: string })
  | (SubagentToolPlanBase & { kind: 'resolved'; result: ToolResult; userDenied: boolean })
  | (SubagentToolPlanBase & {
      kind: 'ask';
      /** Ожидание подтверждения (публикуется и ждётся в параллельной фазе). */
      waiter: ApprovalWaiter;
      /** Запрос подтверждения — публикуется как `permission.asked`. */
      approval: ApprovalRequest;
      /** Вход проверки прав — переоценка после гранта «в сессии». */
      checkInput: PermissionCheckInput;
      /** Решение permission-слоя — для текста отказа. */
      permissionDecision: PermissionDecision;
      /** Исполнитель вызова (тот же, что у `execute`). */
      run: () => Promise<SubagentToolExecution>;
    })
  | (SubagentToolPlanBase & { kind: 'execute'; run: () => Promise<SubagentToolExecution> });
