/**
 * ADR-155 (аддендум): закрытие открытых tool-вызовов **в начале хода**, с
 * переисполнением (`recovery: 'replay'`).
 *
 * ## Почему не в boot
 *
 * Boot-восстановление (`server/app/deps.ts`: `resume-main`/`repair-only`)
 * закрывает открытые вызовы **до** первого хода, но переисполнять там нельзя:
 * старт инстанса блокировался бы медленными инструментами (`web_fetch` — до
 * 30 с, `ssh_exec` — до 120 с), и один зависший вызов задерживал бы весь
 * инстанс. Начало хода — правильное место: там уже есть таймауты инструментов,
 * живой `abortSignal` («Стоп» прерывает и переисполнение), permission-слой и
 * контур исполнителя.
 *
 * ## Что делает шов
 *
 * По каждому открытому вызову (в порядке `toolCalls` исходного `assistant`) —
 * **две фазы**, как в `resumeOpenTaskCalls` (ADR-155 п. 4):
 *
 *  1. **вне лока сессии**: доменный резолвер (`deps.resolve` — `task`,
 *     `question` и будущие подтверждения) → если не взял, стратегия
 *     восстановления тула (`builtinToolRecovery`) `replay` → `deps.execute`
 *     (обычный путь исполнения: permissions + исполнитель). Всё остальное —
 *     tombstone-план: переисполнение небезопасно (побочные эффекты) либо
 *     невозможно;
 *  2. **одна мутация истории** (`writeClosePlans`): результат дописывается
 *     только тем `tool_call_id`, что **всё ещё открыты** — повторная проверка
 *     внутри мутатора даёт идемпотентность by construction (параллельный
 *     терминальный путь мог закрыть вызов своим результатом, второй на тот же
 *     `tool_call_id` сломал бы протокол — инвариант 38).
 *
 * ## Контракт ошибок
 *
 * `execute` бросил → **не** ломаем ход: вызов закрывается tombstone-текстом
 * `tool.result_unknown_side_effects` («состояние неизвестно, проверь»), в
 * итогах — `failed`. Причина именно такая: переисполнение обещало безопасность,
 * но его не удалось выполнить, значит побочные эффекты могли случиться и мы о
 * них не знаем. `execute` вернул `null` (тула нет в реестре) — тот же исход по
 * той же логике.
 *
 * Записи журнала/аудита переисполнения не публикуются: replay-стратегию имеют
 * только read-only инструменты (`engine/tools/recovery-census.test.ts`), для них
 * ни журнал исполнений команд, ни внешний чекер не применимы.
 */
import type { Message } from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import { warning } from '../../logger.js';
import { t as sm } from '../system-messages.js';
import { builtinToolRecovery } from '../tools/recovery.js';
import {
  findOpenToolCallsInHistory,
  tombstoneFor,
  writeClosePlans,
  type ClosePlan,
  type OpenToolCall,
  type ToolCallResult,
} from './turn-repair.js';

const LOG_GROUP = 'TURN_REPAIR';

/**
 * Открытый вызов вместе с аргументами из `assistant(toolCalls)`.
 *
 * Переисполнение невозможно без аргументов, поэтому они читаются из той же
 * истории, где ищется сам вызов (дополнительного чтения сессии нет): шов
 * `turn-repair.ts` остаётся протокольным (id + имя), а здесь — ещё и полезная
 * нагрузка вызова.
 */
export interface RepairToolCall extends OpenToolCall {
  /** Аргументы вызова (`function.arguments` после `JSON.parse`; мусор → `{}`). */
  args: Record<string, unknown>;
}

/**
 * Контекст вызова доменного резолвера: сессия и сигнал отмены хода.
 *
 * Сигнал нужен резолверам, которые **ждут** внешнего события (`question`
 * перевзводит ожидание ответа): «Стоп» должен снять и это ожидание, иначе
 * переисполнение не отреагирует на прерывание хода.
 */
export interface RepairResolveContext {
  sessionId: string;
  abortSignal?: AbortSignal;
}

/** Зависимости закрытия открытых вызовов в начале хода. */
export interface RepairOpenCallsDeps {
  /** Сессия, чьи открытые вызовы закрываем (своя у родителя и у ребёнка). */
  sessionId: string;
  sessionManager: SessionManager;
  eventBus?: EventBus;
  /**
   * Исполнение тула — внедряется вызывающим (обычный путь: permission-слой +
   * исполнитель + живой `abortSignal` хода).
   *
   * `null` — исполнить нечем: тула нет в реестре, MCP-тул вне активного набора
   * сессии, либо permission-слой не дал `allow` (`ask` в начале хода подтверждать
   * некому). Такой вызов закрывается tombstone'ом с `repair: 'replay_unavailable'`:
   * писать вместо результата отказ прав было бы ложью о том, что видел тул.
   */
  execute: (call: RepairToolCall) => Promise<ToolCallResult | null>;
  /**
   * Доменные резолверы (`task`, `question`, подтверждения). `null` — у
   * резолвера нет ответа для этого имени (тогда решает стратегия `recovery`).
   */
  resolve?: (
    call: RepairToolCall,
    ctx: RepairResolveContext,
  ) => Promise<ToolCallResult | null>;
  /** Сигнал отмены хода — передаётся резолверам (`RepairResolveContext`). */
  abortSignal?: AbortSignal;
}

/** Итог закрытия открытых вызовов в начале хода. */
export interface RepairOpenCallsResult {
  /** Вызов закрыт доменным резолвером. */
  resolved: number;
  /** Вызов переисполнен (стратегия `replay`). */
  replayed: number;
  /** Вызов закрыт tombstone'ом по стратегии восстановления тула. */
  tombstoned: number;
  /** Вызовы, закрытые параллельным путём, пока готовились результаты. */
  skipped?: number;
  /** Переисполнить не удалось (ошибка исполнения/тула нет) — tombstone + причина. */
  failed: number;
}

/** Аргументы вызова по его `tool_call_id` из хвостового `assistant`-блока. */
function collectCallArgs(messages: readonly Message[]): Map<string, Record<string, unknown>> {
  const args = new Map<string, Record<string, unknown>>();
  let tailIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === MessageRole.ASSISTANT && (message.toolCalls?.length ?? 0) > 0) {
      tailIndex = i;
      break;
    }
  }
  if (tailIndex < 0) return args;
  for (const raw of messages[tailIndex]!.toolCalls ?? []) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (id === '' || args.has(id)) continue;
    const fn = raw.function as { arguments?: unknown } | undefined;
    const rawArgs = fn?.arguments;
    if (typeof rawArgs === 'string') {
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        args.set(
          id,
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {},
        );
      } catch {
        // Битый JSON — вызов всё равно закрываем: аргументы не восстановить,
        // но протокол требует результата (`tool.result_lost`).
        args.set(id, {});
      }
      continue;
    }
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args.set(id, rawArgs as Record<string, unknown>);
    } else {
      args.set(id, {});
    }
  }
  return args;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Закрыть открытые вызовы в начале хода: доменный резолвер → переисполнение
 * (`replay`) → tombstone.
 *
 * Пустой список открытых вызовов — сразу нули, **без** чтения истории на запись
 * и без событий (обычный ход ничего не платит).
 *
 * Ошибка хранилища при перечитывании истории — нули и `warning`: восстановление
 * хода не должно падать из-за диагностики (то же правило, что у соседних
 * швов).
 */
export async function repairOpenCallsBeforeTurn(
  deps: RepairOpenCallsDeps,
): Promise<RepairOpenCallsResult> {
  const empty: RepairOpenCallsResult = { resolved: 0, replayed: 0, tombstoned: 0, failed: 0 };

  let messages: readonly Message[] = [];
  try {
    const session = await deps.sessionManager.getSession(deps.sessionId);
    if (!session) {
      warning(LOG_GROUP, `сессия ${deps.sessionId} не найдена — открытые вызовы не проверялись`);
      return empty;
    }
    messages = session.messages;
  } catch (err) {
    warning(LOG_GROUP, `не удалось прочитать историю ${deps.sessionId}: ${errorText(err)}`);
    return empty;
  }

  const open = findOpenToolCallsInHistory(messages);
  if (open.length === 0) return empty;

  const callArgs = collectCallArgs(messages);

  // Фаза (а): всё долгое (резолвер, переисполнение) — вне лока сессии.
  const plans: ClosePlan[] = [];
  for (const call of open) {
    const rich: RepairToolCall = { ...call, args: callArgs.get(call.id) ?? {} };

    // (1) Доменный резолвер: `task` доигрывает ребёнка, `question` — запись
    // вопроса. `null` — имени нет в резолверах, решает стратегия восстановления.
    if (deps.resolve) {
      let resolved: ToolCallResult | null = null;
      try {
        resolved = await deps.resolve(rich, {
          sessionId: deps.sessionId,
          ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
        });
      } catch (err) {
        // Сбой резолвера не оставляет вызов открытым — дальше по стратегии.
        warning(
          LOG_GROUP,
          `резолвер вызова ${call.id} (${call.name || 'unknown'}) завершился ошибкой: ${errorText(err)}`,
        );
        resolved = null;
      }
      if (resolved) {
        plans.push({
          call,
          content: resolved.content,
          // Маркер резолвера важнее общего: `resumed`/`cancelled` объясняют, как
          // вызов закрылся без переисполнения (tombstone — признак сбоя).
          metadata: {
            ...(resolved.metadata ?? {}),
            repair: typeof resolved.metadata?.repair === 'string' ? resolved.metadata.repair : 'resolved',
          },
          kind: 'resolved',
        });
        continue;
      }
    }

    // (2) Переисполнение — только если тул объявил его безопасным.
    if (builtinToolRecovery(call.name) === 'replay') {
      let replayed: ToolCallResult | null = null;
      let replayError = '';
      try {
        replayed = await deps.execute(rich);
      } catch (err) {
        replayError = errorText(err);
        replayed = null;
      }
      if (replayed && replayError === '') {
        plans.push({
          call,
          content: replayed.content,
          metadata: {
            ...(replayed.metadata ?? {}),
            repair: 'replayed',
            recovery: 'replay',
          },
          kind: 'replayed',
        });
        continue;
      }
      // Не удалось переисполнить: тула нет в реестре (`null`) или исполнение
      // бросило. Состояние побочных эффектов неизвестно → «проверь состояние»,
      // а не «результат потерян».
      plans.push({
        call,
        content: sm('tool.result_unknown_side_effects'),
        metadata: {
          repair: replayError === '' ? 'replay_unavailable' : 'replay_failed',
          recovery: 'tombstone',
          ...(replayError !== '' ? { error: replayError } : {}),
        },
        kind: 'failed',
      });
      continue;
    }

    // (3) Стратегия не `replay` (побочные эффекты либо тул вне каталога
    // встроенных — MCP/плагин/неизвестный): tombstone по стратегии тула.
    plans.push({ call, ...tombstoneFor(call), kind: 'tombstoned' });
  }

  // Фаза (б): одна мутация истории с повторной проверкой «вызов ещё открыт».
  const outcome = await writeClosePlans(deps, deps.sessionId, plans);
  let resolved = 0;
  let replayed = 0;
  let tombstoned = 0;
  let failed = 0;
  for (const plan of outcome.applied) {
    if (plan.kind === 'resolved') resolved += 1;
    else if (plan.kind === 'replayed') replayed += 1;
    else if (plan.kind === 'failed') failed += 1;
    else tombstoned += 1;
  }

  return {
    resolved,
    replayed,
    tombstoned,
    failed,
    ...(outcome.skipped > 0 ? { skipped: outcome.skipped } : {}),
  };
}
