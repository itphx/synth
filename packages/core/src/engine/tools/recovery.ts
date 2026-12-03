/**
 * ADR-155 (аддендум): каталог стратегий восстановления встроенных тулов.
 *
 * ## Зачем отдельный листовой модуль, а не `tools/index.ts`
 *
 * Источник истины — поле `recovery` в определении тула (`ALL_BUILTIN_TOOLS`).
 * Читает его шов восстановления хода (`engine/orchestrator/turn-repair.ts`), а
 * сам шов импортируется из `engine/stop-record.ts`, который достижим из
 * `task/tool.ts` → `task/run-cycle.ts`. Прямой импорт агрегатора
 * `tools/index.ts` из `turn-repair` замыкал бы цикл
 *
 *     tools/index → task/tool → run-cycle → stop-record → turn-repair → tools/index
 *
 * и при входе в граф со стороны `task/tool` (так делают тесты `task*.test.ts`)
 * давал бы `undefined` в `ALL_BUILTIN_TOOLS`: массив собирается на этапе
 * вычисления модуля, а `taskTool` в этот момент ещё не инициализирован.
 * Поэтому каталог живёт здесь (лист без зависимостей от тулов): `tools/index.ts`
 * его **наполняет** при инициализации, `turn-repair` только читает.
 *
 * ## Контракт
 *
 * - `registerBuiltinToolRecovery` — единственная точка наполнения (вызывает
 *   `tools/index.ts`); повторный вызов заменяет каталог целиком;
 * - `builtinToolRecovery` — стратегия по имени; `undefined` — тул **вне**
 *   каталога встроенных (MCP, плагин, неизвестный/удалённый). Вызывающий
 *   применяет fail-safe поведение, а не догадку.
 *
 * Наполнение — на композиционном корне (создание реестра при старте движка),
 * то есть до первого хода: к моменту вызова шва каталог уже заполнен.
 */
import type { ToolDefinition } from '@itphx/synth-shared';

/** Стратегия восстановления открытого вызова после сбоя (ADR-155 аддендум). */
export type ToolRecovery = 'replay' | 'tombstone';

/** Каталог `имя тула → стратегия`; `undefined` — ещё не наполнен. */
let index: Map<string, ToolRecovery> | undefined;

/**
 * Наполнить каталог по определениям встроенных тулов.
 *
 * Тулы без объявленного `recovery` в каталог не попадают: «не объявил» — это
 * дефект, который ловит перепись (`engine/tools/recovery-census.test.ts`), а не
 * повод молча подставить дефолт здесь.
 */
export function registerBuiltinToolRecovery(tools: readonly ToolDefinition[]): void {
  const map = new Map<string, ToolRecovery>();
  for (const tool of tools) {
    if (tool.recovery) map.set(tool.name, tool.recovery);
  }
  index = map;
}

/**
 * Стратегия восстановления встроенного тула по имени.
 *
 * `undefined` — тул не из каталога встроенных (MCP/плагин/неизвестный) либо
 * каталог ещё не наполнен: шов восстановления в этом случае пишет прежний
 * `tool.result_lost` (fail-safe, поведение до аддендума).
 */
export function builtinToolRecovery(name: string): ToolRecovery | undefined {
  if (name === '') return undefined;
  return index?.get(name);
}
