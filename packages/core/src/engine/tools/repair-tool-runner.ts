/**
 * ADR-155 (аддендум B2): **единый исполнитель** открытого вызова при
 * восстановлении хода — «гейт прав → исполнение → фильтр контента».
 *
 * ## Зачем отдельный модуль
 *
 * Доигрывание открытого вызова есть в двух циклах: основной ход
 * (`orchestrator._repairOpenCalls`) и прогон саб-агента
 * (`tools/task/run-cycle.ts`). Правила исполнения у них **обязаны** совпадать,
 * потому что речь об одном и том же вызове из истории:
 *
 *  1. тула нет в реестре прогона (или MCP-тул вне активного скоупа сессии) —
 *     исполнить нечем (`null`, решает стратегия восстановления);
 *  2. права **перепроверяются** перед исполнением (ADR-025/ADR-029): пока висел
 *     ask, могли появиться `deny`, включиться `plan`-режим или пропасть
 *     workspace. `deny` → результат отказа (а не tombstone: инструмент точно не
 *     исполнялся); при переисполнении (`replay`) строже — нужен `allow`;
 *  3. результат проходит **единый** слой фильтрации контента (ADR-146): резолвер
 *     подтверждения исполняет ЛЮБОЙ тул (`execute_shell`, `web_fetch`, MCP), его
 *     вывод недоверенный.
 *
 * Копия этой цепочки во втором цикле уже приводила бы к расхождению: ребёнок
 * исполнял бы подтверждённый вызов без переоценки прав или без IPI-обёртки.
 * Поэтому цепочка живёт здесь одна, а различия циклов передаются данными —
 * реестр прогона, вход проверки прав (`evaluate`), сборка `ToolContext`
 * (`buildContext`) и параметры фильтра.
 *
 * Модуль не знает ни оркестратора, ни цикла саб-агента: он листовой по
 * отношению к ним (импортирует только исполнение тула, фильтр и сборщик
 * deny-результата).
 */
import type {
  PermissionDecision,
  PromptInjectionConfig,
  ToolContext,
  ToolDefinition,
} from '@itphx/synth-shared';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { ToolCallResult } from '../orchestrator/turn-repair.js';
import type { RepairToolCall } from '../orchestrator/turn-repair-replay.js';
import { applyToolContentFilter } from '../security/tool-content.js';
import { buildDenyResult, executeToolDef } from './tool-execution.js';

/**
 * Режим исполнения (ADR-155, аддендум B2).
 *
 * `replay` — переисполнение по стратегии восстановления тула: безопасно только
 * при строгом `allow` (подтверждение в начале хода подтверждать некому).
 * `approved` — исполнение вызова, который человек уже одобрил: решение есть,
 * поэтому `ask` исполнению не мешает, а `deny` пишется результатом отказа.
 */
export type RepairToolRunMode = 'replay' | 'approved';

/** Параметры фильтрации контента результата (ADR-146). */
export interface RepairToolFilterOptions {
  /** Эффективная секция `security.promptInjection` прогона. */
  promptInjection?: PromptInjectionConfig;
  /** Порт словарей инъекций. Не задан — фильтр не применяется (fail-open). */
  dictionaryStore?: DictionaryRepository;
  /** Язык прогона (порядок словарей). */
  language: string;
  /** Рабочий каталог прогона — база относительных путей trust-матрицы. */
  workingDir: string;
  /** Дополнительные корни периметра (ADR-114). */
  allowedRoots?: readonly string[];
}

/**
 * Зависимости исполнителя.
 *
 * Все четыре «переменные» части — данные прогона: у родителя и ребёнка они
 * свои, а правила (см. заголовок модуля) — общие.
 */
export interface TurnRepairToolRunnerDeps {
  /** Определение тула по имени — реестр **этого** прогона. */
  getToolDef(name: string): ToolDefinition | undefined;
  /**
   * Доступен ли тул в прогоне. MCP-тул вне активного набора сессии недоступен и
   * при восстановлении (ADR-071 §2.1 — тот же per-session скоуп, что у шага).
   */
  isAvailable?(toolDef: ToolDefinition): boolean;
  /** Вход проверки прав — **тот же**, что у обычного вызова шага. */
  evaluate(call: RepairToolCall, toolDef: ToolDefinition): PermissionDecision;
  /** Сборка `ToolContext` прогона (рабочий каталог, worktree, принципал, …). */
  buildContext(call: RepairToolCall): ToolContext;
  /** Параметры фильтра контента; не заданы — результат возвращается как есть. */
  filter?: RepairToolFilterOptions;
}

/**
 * Исполнитель: `null` — исполнить нечем/нельзя (решает стратегия
 * восстановления тула), результат — то, что пишется в историю.
 */
export type TurnRepairToolRunner = (
  call: RepairToolCall,
  mode: RepairToolRunMode,
) => Promise<ToolCallResult | null>;

/**
 * Создать исполнитель для прогона.
 *
 * Один экземпляр на проход восстановления: решение по правам принимается на
 * каждый вызов, а `evaluate`/`buildContext` читают снимки прогона.
 */
export function createTurnRepairToolRunner(
  deps: TurnRepairToolRunnerDeps,
): TurnRepairToolRunner {
  return async (call, mode) => {
    const toolDef = deps.getToolDef(call.name);
    if (!toolDef) return null;
    if (deps.isAvailable && !deps.isAvailable(toolDef)) return null;

    // ADR-025/ADR-029 (инвариант 5): права перепроверяются **перед**
    // исполнением. Подтверждение выдавалось при прежнем состоянии правил, а
    // пока висел ask могли появиться `deny` (правило сессии, `mcpToolSettings`,
    // `toolsDisabled`), включиться режим `plan` или пропасть workspace.
    // `allow`/`ask` — исполняем (решение человека уже есть, повторного вопроса
    // нет), `deny` — **не исполняем** и пишем результат отказа, а не tombstone:
    // инструмент точно не исполнялся, и это правда.
    const decision = deps.evaluate(call, toolDef);
    if (decision.action === 'deny') {
      // Переисполнение — не наше дело: вызов закроет стратегия тула.
      if (mode === 'replay') return null;
      const deny = buildDenyResult({
        reason: decision.reason,
        matchedRule: decision.matchedRule,
        messageId: decision.messageId,
        params: decision.params as Record<string, string> | undefined,
      });
      return {
        content: deny.content,
        metadata: {
          ...(deny.metadata ?? {}),
          is_error: true,
          // Отказ после ask'а — отдельный маркер: видно, что дело не в
          // переисполнении и не в потере результата.
          repair: 'denied_after_ask',
        },
      };
    }
    // Переисполнение допустимо только при строгом `allow`; подтверждённому
    // вызову `ask` не мешает — человек уже ответил.
    if (mode === 'replay' && decision.action !== 'allow') return null;

    const context = deps.buildContext(call);
    const result = await executeToolDef(toolDef, call.args, context, call.name);

    const filter = deps.filter;
    if (!filter?.promptInjection?.enabled || !filter.dictionaryStore) {
      return { content: result.content, ...(result.metadata ? { metadata: result.metadata } : {}) };
    }
    const filtered = applyToolContentFilter({
      toolName: call.name,
      toolDef,
      args: call.args,
      content: result.content,
      isError: result.isError === true,
      metadata: result.metadata,
      workingDir: filter.workingDir,
      ...(filter.allowedRoots ? { allowedRoots: filter.allowedRoots } : {}),
      config: filter.promptInjection,
      dictionaryStore: filter.dictionaryStore,
      language: filter.language,
    });
    return {
      content: filtered.content,
      ...(filtered.metadata ? { metadata: filtered.metadata } : {}),
    };
  };
}
