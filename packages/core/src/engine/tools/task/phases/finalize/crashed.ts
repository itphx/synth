/**
 * Жёсткий сбой прогона саб-агента (ADR-095, шаг K3a).
 *
 * Отдельный исход, а не ветка `terminal.ts`: сбой может случиться **до** того,
 * как ресурсы фазы собраны (они живут в `try` цикла), поэтому `FinalizeEnv`
 * здесь нет вовсе — нужны только сессия, роль, публикатор и снятие маркера.
 *
 * Записи причины остановки здесь **нет** намеренно (ADR-155): парность
 * `tool_calls` → `tool` могла не закрыться, а служебная запись пишется только
 * после закрытия открытых вызовов — их закрывает шов `turn-repair` на входе
 * следующего прогона ребёнка.
 *
 * Логика перенесена дословно из `finalize-turn.ts` (K2e).
 */
import type { ToolResult } from '@itphx/synth-shared';
import { t as sm } from '../../../../system-messages.js';
import type { PublishEvent } from '../../../../orchestrator/turn-events.js';
import { renderTodosSection } from '../../../todo.js';
import { readChildTodos, todoMetadata } from '../context.js';
import type { TaskExtra } from '../../types.js';

/**
 * Вход жёсткого сбоя прогона (внештатное исключение).
 *
 * Своего `FinalizeEnv` у этого пути нет: сбой может случиться до того, как
 * ресурсы фазы собраны (они живут в `try`), а нужны здесь только сессия,
 * роль, публикатор и снятие маркера.
 */
export interface FinalizeCrashedInput {
  extra: TaskExtra;
  /** Дочерняя сессия: маркер активности и события её канала. */
  childSessionId?: string | undefined;
  /** Роль саб-агента (текст ошибки). */
  subagentType: string;
  /** Исключение, вылетевшее из тела цикла. */
  error: unknown;
  /** `streamId` прогона — снимаем только свой маркер активности. */
  runStreamId: () => string;
  /** Публикатор в канал ребёнка (`turn.finished`). */
  publishChildEvent: PublishEvent;
}

/**
 * Жёсткий сбой вне штатных веток: дочерняя сессия не финализировалась, но
 * live-ход в UI нужно закрыть и маркер активности снять — иначе открытая
 * дочерняя сессия навсегда осталась бы «идёт» (ADR-118 §10).
 *
 * Записи причины остановки здесь **нет** намеренно (ADR-155): парность
 * `tool_calls` → `tool` могла не закрыться, а служебная запись пишется только
 * после закрытия открытых вызовов. Их закрывает шов `turn-repair`
 * (`repairOpenCallsBeforeTurn`) на входе следующего прогона ребёнка.
 */
export async function finalizeCrashedTurn(input: FinalizeCrashedInput): Promise<ToolResult> {
  const { extra, childSessionId, subagentType, error: err, runStreamId, publishChildEvent } = input;

  // Жёсткий сбой вне штатных веток: дочерняя сессия не финализировалась, но
  // live-ход в UI нужно закрыть и маркер активности снять — иначе открытая
  // дочерняя сессия навсегда осталась бы «идёт» (ADR-118 §10).
  publishChildEvent('turn.finished', { turnId: childSessionId ?? '', status: 'error' });
  if (childSessionId && extra.sessionManager) {
    try {
      // Снимаем только свой маркер (ADR-118 §10). Условие — внутри мутатора,
      // запись — только при реальном изменении; `touchUpdatedAt:false` —
      // маркер служебный (паритет с прежним `saveSession`).
      await extra.sessionManager.mutateMeta(childSessionId, (meta) => {
        if (meta.currentStream?.streamId !== runStreamId()) return false;
        meta.currentStream = undefined;
        return true;
      }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
    } catch {
      // маркер не снялся — терминальное событие уже опубликовано
    }
  }
  if (childSessionId && extra.eventBus) {
    extra.eventBus.publish(childSessionId, 'stream.ended', {
      session_id: childSessionId,
      stream_id: extra.streamId,
    });
  }
  // ADR-030: `agent_failed` — неблокирующий эмит жёсткого сбоя саб-агента.
  if (extra.hooks && childSessionId) {
    extra.hooks.emitAsync('agent_failed', {
      agentId: childSessionId,
      error: String(err),
    });
  }
  // ADR-039: список задач ребёнка на момент жёсткого сбоя — часть результата
  // (ошибка не должна скрывать, что осталось недоделанным).
  const crashTodos = await readChildTodos(extra.sessionManager, childSessionId);
  const crashTodosSection = renderTodosSection(crashTodos);
  return {
    content: `${sm('task.subagent_exec_error', { type: subagentType, error: String(err) })}${crashTodosSection ? `\n\n${crashTodosSection}` : ''}`,
    isError: true,
    metadata: { subagent_type: subagentType, ...todoMetadata(crashTodos) },
  };
}
