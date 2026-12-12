/**
 * Durable-запись причины остановки прогона саб-агента (ADR-150) — единственный
 * писатель на всю фазу финализации (ADR-095, шаг K3a).
 *
 * Вынесен из `finalize-turn.ts` (K2e) отдельным модулем: запись зовут и
 * терминальные исходы (`terminal.ts`, `completed.ts`), и цикл через
 * привязку прогона (`writeStopRecord` в `FinalizeEnv`), и подготовка хода —
 * то есть это **шов**, а не часть одного исхода.
 */
import { appendStopRecord } from '../../../../stop-record.js';
import type { StopRecordInput } from '../../../../stop-reason.js';
import { warning } from '../../../../../logger.js';
import type { TaskExtra } from '../../types.js';

/** Вход durable-записи причины остановки (ADR-150). */
export interface SubagentStopRecordRequest {
  extra: TaskExtra;
  subagentType: string;
  /** Имя провайдера прогона — дефолт поля `provider` записи. */
  providerName?: string | undefined;
  /** Модель прогона — дефолт поля `model` записи. */
  model?: string | undefined;
  /**
   * Ключ идемпотентности: повторный терминальный статус того же прогона
   * второй записи не добавляет.
   */
  dedupeKey: string;
  /** Дочерняя сессия: нет сессии — записи нет (писать некуда). */
  childSessionId?: string | undefined;
  input: StopRecordInput;
}

/**
 * Durable-запись причины остановки прогона саб-агента (ADR-150).
 *
 * Запись живёт в истории **дочерней** сессии — там, где остановка и случилась:
 * без неё факт остановки виден только в tool_result родителя и пропадает после
 * reload. Формат записи — общий нормализатор (`engine/stop-reason.ts`), писатель
 * — общий (`engine/stop-record.ts`).
 *
 * Нет дочерней сессии (чистый `none`-контекст) — записи нет: писать некуда.
 * Ошибка записи **не ломает прогон** (остановка уже состоялась — её фиксация
 * best-effort).
 */
export async function writeSubagentStopRecord(request: SubagentStopRecordRequest): Promise<void> {
  const { extra, subagentType, providerName, model, dedupeKey, childSessionId, input } = request;
  const sessionManager = extra.sessionManager;
  if (!childSessionId || !sessionManager) return;
  try {
    await appendStopRecord({
      sessionManager,
      ...(extra.eventBus ? { eventBus: extra.eventBus } : {}),
      sessionId: childSessionId,
      input: {
        ...input,
        provider: input.provider ?? providerName,
        model: input.model ?? model,
        agentRole: input.agentRole ?? subagentType,
        // Ход ребёнка = id дочерней сессии (так же, как в `turn.started`/
        // `step.started` ребёнка).
        turnId: childSessionId,
        streamId: extra.streamId,
      },
      dedupeKey,
    });
  } catch (err) {
    warning(
      'SUBAGENT',
      `Не удалось записать причину остановки: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
