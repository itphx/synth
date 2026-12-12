/**
 * Дренаж очереди дочерней сессии после прогона саб-агента (ADR-149).
 *
 * ADR-095 (шаг K1): вынесено из `task/run-cycle.ts` **без изменения поведения**.
 *
 * Цикл прогона (`runSubagent`) сюда **не** импортируется: публичная поверхность
 * `run-cycle.ts` неизменна и реэкспортирует `runSubagentWithQueueDrain` из этого
 * модуля, поэтому прогон передаётся явным параметром (иначе получился бы
 * циклический импорт `run-cycle ↔ queue-drain`). Точка вызова — фасад
 * `run-cycle.ts`: `runSubagentWithQueueDrain(config) = drain(config, runSubagent)`.
 */
import { generateStreamId } from '@itphx/synth-shared';
import type { ToolResult } from '@itphx/synth-shared';
import type { TaskExtra } from './types.js';
import type { SubagentRunConfig } from './run-cycle.js';
import { resumeInitialMessages } from './resume-target.js';

/**
 * Потолок дренажа очереди ребёнка за один проход (ADR-149): «один проход
 * на пачку, без накопления» — забираем не больше этого числа сообщений,
 * остаток ждёт следующей доставки.
 */
export const MAX_CHILD_QUEUE_DRAIN = 5;

/**
 * Прогон саб-агента **с дренажем очереди** дочерней сессии (ADR-149).
 *
 * У дочерней сессии нет `QueueProcessor`: сообщение, доставленное занятому
 * ребёнку с `delivery: 'queue'` (ADR-149), лежит в `pendingMessages` и
 * ждёт. После текущего прогона ребёнок сам делает **ровно один** проход
 * продолжения: сообщения переносятся в историю, история уходит в LLM — и цикл
 * идёт снова. Больше одного прохода не делаем (остаток очереди ждёт следующей
 * доставки) — иначе ребёнок «накапливал» бы ввод.
 *
 * Дренаж — только после **успешного** завершения прогона: после провала
 * провайдера или «Стопа» очередь не продолжаем (пользователь/ошибка важнее
 * доставленного уточнения).
 */
export async function runSubagentWithQueueDrain(
  config: SubagentRunConfig,
  runSubagent: (config: SubagentRunConfig) => Promise<ToolResult>,
): Promise<ToolResult> {
  const result = await runSubagent(config);
  // Провал или «Стоп» — очередь ребёнка не продолжаем.
  if (result.isError || result.metadata?.stopped_by === 'user') return result;

  const sessionManager = config.extra.sessionManager;
  const childSessionId = config.childSessionId;
  // Чистый `none`-контекст (без дочерней сессии) — очереди нет.
  if (!sessionManager || !childSessionId) return result;

  // Пачка сообщений очереди → история ребёнка (атомарно, порт).
  const pending = await sessionManager.takePendingMessages(childSessionId, MAX_CHILD_QUEUE_DRAIN);
  // Очередь пуста — продолжать нечем.
  if (pending.length === 0) return result;

  // Сессия могла быть удалена — второй проход не делаем.
  const fresh = await sessionManager.getSession(childSessionId);
  if (!fresh) return result;

  // Новый `streamId` второго прохода: иначе запись причины остановки
  // (`dedupeKey`) и маркер `currentStream` совпали бы с первым прогоном.
  const extra: TaskExtra = { ...config.extra, streamId: generateStreamId() };
  // Ровно один повторный проход — остаток очереди ждёт следующей доставки.
  return runSubagent({ ...config, initialMessages: resumeInitialMessages(fresh), extra });
}
