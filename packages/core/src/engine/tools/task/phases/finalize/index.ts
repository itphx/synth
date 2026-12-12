/**
 * Поверхность фазы «финализация хода» цикла саб-агента (ADR-095, шаг K3a).
 *
 * Раскладка по исходам:
 *  - `env.ts` — ресурсы прогона `FinalizeEnv` (общие для всех исходов);
 *  - `stop-record.ts` — durable-запись причины остановки (ADR-150), один писатель;
 *  - `terminal.ts` — провальные/прерванные исходы: отмена, ошибка провайдера,
 *    исчерпанная серия обрезок, пустой финал, hard-остановка doom-loop;
 *  - `completed.ts` — успех: фоллбек отказа прав, лимит шагов, QA-эскалация
 *    (ADR-034), финализация сессии и сборка `<task_result>`;
 *  - `crashed.ts` — жёсткий сбой (финальные события, `agent_failed`).
 *
 * Поверхность модуля прежняя (`finalize-turn.ts` до K3a): набор имён, входы и
 * порядок объявления сохранены — импорт в `run-cycle.ts` меняет только путь.
 */
export type { FinalizeEnv } from './env.js';
export { writeSubagentStopRecord, type SubagentStopRecordRequest } from './stop-record.js';
export {
  finalizeAbortedTurn,
  finalizeProviderErrorTurn,
  finalizeOutputLimitTurn,
  finalizeEmptyResponseTurn,
  finalizeDoomStopTurn,
  type FinalizeAbortedInput,
  type FinalizeProviderErrorInput,
  type FinalizeOutputLimitInput,
  type FinalizeEmptyResponseInput,
  type FinalizeDoomStopInput,
} from './terminal.js';
export { finalizeCompletedTurn, type FinalizeCompletedInput } from './completed.js';
export { finalizeCrashedTurn, type FinalizeCrashedInput } from './crashed.js';
