/**
 * ADR-155 п. 3/4: шов «доигрывание/закрытие открытых tool-вызовов».
 *
 * История сессии — **протокол** (инвариант 38): каждому `tool_call_id` из
 * `assistant(tool_calls)` обязан соответствовать ровно один `tool`-результат, и
 * между вызовом и его результатами нет посторонних сообщений. Обрыв хода
 * (ошибка провайдера, отмена, рестарт инстанса) оставляет хвост
 * `assistant(tool_calls)` **без** результатов, и это ломает две вещи:
 *
 *  1. любой следующий ход получает `400 invalid_request_error` от провайдера
 *     (история пересобирается целиком — разрыв живёт в середине);
 *  2. любая служебная запись (`execution_stopped`) встаёт ровно в этот разрыв
 *     и не даёт его закрыть.
 *
 * Поэтому здесь два действия, оба **идемпотентные** и оба не бросают наружу
 * ошибки хранилища (только `warning` в лог — восстановление хода не должно
 * падать из-за диагностики):
 *
 *  - {@link findOpenToolCalls} — что именно осталось незакрытым в хвосте;
 *  - {@link closeOpenToolCalls} — закрыть их: либо результатом резолвера
 *    (доигрывание), либо tombstone-текстом `tool.result_lost`;
 *  - {@link resumeOpenTaskCalls} — специализация для `task`: найти ребёнка по
 *    durable-связке `Session.parentCallId` и записать его итог результатом
 *    **своего** вызова (ADR-155 п. 4/5).
 *
 * Запись результата — **точечная** (`sessionManager.appendMessage`, ADR-144) с
 * публикацией `message.added` и `session.updated` (сводка
 * `SUMMARY_SERIALIZE_OPTS` — инвариант 27). Стоп-записей шов не пишет: он сам
 * вызывается из `appendStopRecord`, иначе получилась бы рекурсия.
 */
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import { publishSessionSummary } from '../../sessions/session-events.js';
import { serializeMessage } from '../../server/serialize.js';
import { warning } from '../../logger.js';
import { t as sm } from '../system-messages.js';
import { findChildSessionByCallId } from '../tools/task/child-session.js';

const LOG_GROUP = 'TURN_REPAIR';

/** Открытый вызов в хвосте истории: id и имя инструмента. */
export interface OpenToolCall {
  id: string;
  name: string;
}

/** Результат, которым можно закрыть вызов (контент + доп. метаданные). */
export interface ToolCallResult {
  content: string;
  metadata?: Record<string, unknown>;
}

/** Резолвер вызова: результат — пишем его, `null` — закрываем tombstone'ом. */
export type ToolCallResolver = (call: OpenToolCall) => Promise<ToolCallResult | null>;

/**
 * Итог закрытия открытых вызовов: сколько всего закрыто и как именно.
 *
 * `closed = resolved + tombstoned` — каждая запись попадает ровно в одну
 * категорию (повторный вызов на уже закрытой истории даёт `closed: 0`).
 */
export interface CloseOpenToolCallsResult {
  closed: number;
  resolved: number;
  tombstoned: number;
}

/** Итог доигрывания `task`-вызовов (ADR-155 п. 4). */
export interface ResumeOpenTaskCallsResult {
  /** Итог ребёнка записан результатом вызова. */
  resumed: number;
  /** Ребёнок найден, но доиграть не удалось — записан error-конверт. */
  failed: number;
  /** Прочие инструменты и `task` без ребёнка — tombstone (`tool.result_lost`). */
  tombstoned: number;
}

/**
 * Вызовы `assistant`-сообщения в порядке `toolCalls` (детерминизм записи).
 *
 * Вызов без `id` пропускается: сопоставить результат не с чем, и пара для него
 * не строится ни здесь, ни в `repairToolPairing` (там действует то же правило).
 */
function toolCallsOf(message: Message): OpenToolCall[] {
  const calls: OpenToolCall[] = [];
  const seen = new Set<string>();
  for (const raw of message.toolCalls ?? []) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const fn = raw.function as { name?: unknown } | undefined;
    calls.push({ id, name: typeof fn?.name === 'string' ? fn.name : '' });
  }
  return calls;
}

/**
 * Найти открытые вызовы в хвосте истории (чистая функция, без хранилища).
 *
 * Открытый вызов — `tool_call_id` из **последнего** `assistant`-сообщения с
 * непустым `toolCalls`, для которого после него нет `tool`-сообщения с этим
 * `toolCallId`. Смотрим именно хвостовой блок: всё, что было раньше, либо
 * закрыто своими результатами, либо стало историей — её разрыв лечит
 * `repairToolPairing` на отправке (страховка, ADR-155 п. 8).
 *
 * Отключённый (`disabled`) или скрытый (`hidden`) шаг тоже считается: история
 * остаётся протоколом независимо от видимости, а пара целиком подавляется
 * контекстом (`suppressDisabledTurns`) — запись результата ничего не ломает.
 */
export function findOpenToolCallsInHistory(messages: readonly Message[]): OpenToolCall[] {
  let tailIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === MessageRole.ASSISTANT && (message.toolCalls?.length ?? 0) > 0) {
      tailIndex = i;
      break;
    }
  }
  if (tailIndex < 0) return [];

  const calls = toolCallsOf(messages[tailIndex]!);
  if (calls.length === 0) return [];

  const closed = new Set<string>();
  for (let i = tailIndex + 1; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === MessageRole.TOOL && message.toolCallId) closed.add(message.toolCallId);
  }
  return calls.filter((call) => !closed.has(call.id));
}

/**
 * Найти открытые вызовы в хвосте истории **сессии**.
 *
 * История читается целиком: путь редкий (терминальная стоп-запись, ручное
 * «Продолжить», boot-восстановление), а позицию хвостового блока без чтения не
 * определить. Ошибка хранилища и отсутствие сессии — `[]` + `warning`: решение
 * «нечего закрывать» безопаснее, чем падение вызывающего.
 */
export async function findOpenToolCalls(
  sessionManager: SessionManager,
  sessionId: string,
): Promise<OpenToolCall[]> {
  try {
    const session = await sessionManager.getSession(sessionId);
    if (!session) {
      warning(LOG_GROUP, `сессия ${sessionId} не найдена — открытые вызовы не проверялись`);
      return [];
    }
    return findOpenToolCallsInHistory(session.messages);
  } catch (err) {
    warning(LOG_GROUP, `не удалось прочитать историю ${sessionId}: ${errorText(err)}`);
    return [];
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Записать `tool`-результат в историю сессии (точечно) и опубликовать события.
 *
 * Одна запись = один результат: `role: TOOL`, `toolCallId` вызова,
 * `metadata.type = 'tool_result'` (+ `tool_chain`, как у обычных результатов —
 * служебная запись, а не активность хода). Позиция индекса — из выданного
 * `seq` (`seq` позиционный, `1..n`). Ошибка записи — `false` + `warning`:
 * закрытие вызовов не должно бросать наружу (вызывающий — стоп-запись).
 */
async function appendToolResult(
  deps: { sessionManager: SessionManager; eventBus?: EventBus },
  sessionId: string,
  call: OpenToolCall,
  content: string,
  extraMetadata: Record<string, unknown>,
): Promise<boolean> {
  const message: Message = {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    toolCallId: call.id,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: {
      // Маркер служебного tool-результата (шов восстановления хода).
      type: 'tool_result',
      // Как у обычного результата: служебная запись не считается активностью.
      tool_chain: true,
      ...(call.name ? { tool_name: call.name } : {}),
      ...extraMetadata,
    },
  };

  try {
    const saved = await deps.sessionManager.appendMessage(sessionId, message);
    const index = Math.max(0, saved.seq - 1);
    if (deps.eventBus) {
      deps.eventBus.publish(sessionId, 'message.added', {
        message: serializeMessage(saved, index),
        index,
      });
      // Инвариант 27: сводка сессии публикуется единым швом, без истории.
      await publishSessionSummary(deps.eventBus, deps.sessionManager, sessionId);
    }
    return true;
  } catch (err) {
    warning(
      LOG_GROUP,
      `не удалось записать результат вызова ${call.id} (${call.name || 'unknown'}) `
        + `в сессию ${sessionId}: ${errorText(err)}`,
    );
    return false;
  }
}

/** Tombstone-результат потерянного вызова (тот же текст, что на отправке). */
function tombstoneResult(): ToolCallResult {
  return { content: sm('tool.result_lost') };
}

/**
 * Закрыть открытые вызовы tombstone-результатами, кроме тех, что закрыл `resolve`.
 *
 * Порядок записей — порядок `toolCalls` исходного `assistant` (протокол этого не
 * требует, но детерминизм нужен тестам и диффам истории).
 *
 * `resolve` вернул результат — пишем его (`resolved`), вернул `null` или бросил
 * — tombstone (`tombstoned`). Без `resolve` все вызовы закрываются tombstone'ом
 * — это режим стоп-записи: ход терминален, доигрывать нечего (ADR-155 п. 3).
 */
export async function closeOpenToolCalls(deps: {
  sessionManager: SessionManager;
  eventBus?: EventBus;
  sessionId: string;
  resolve?: ToolCallResolver;
}): Promise<CloseOpenToolCallsResult> {
  const open = await findOpenToolCalls(deps.sessionManager, deps.sessionId);
  let resolved = 0;
  let tombstoned = 0;

  for (const call of open) {
    let result: ToolCallResult | null = null;
    if (deps.resolve) {
      try {
        result = await deps.resolve(call);
      } catch (err) {
        // Резолвер — доигрывание: его сбой не должен оставить вызов открытым.
        warning(
          LOG_GROUP,
          `резолвер вызова ${call.id} (${call.name || 'unknown'}) завершился ошибкой: ${errorText(err)}`,
        );
        result = null;
      }
    }
    const written = result ?? tombstoneResult();
    const ok = await appendToolResult(
      deps,
      deps.sessionId,
      call,
      written.content,
      { ...(written.metadata ?? {}), repair: result ? 'repaired' : 'lost' },
    );
    if (!ok) continue;
    if (result) resolved += 1;
    else tombstoned += 1;
  }

  return { closed: resolved + tombstoned, resolved, tombstoned };
}

/** Конверт ошибки `task`-вызова: разрыв закрывается, но ребёнок не доигран. */
function taskErrorEnvelope(reason: string, childSessionId?: string): string {
  return [
    '<task_result>',
    '<status>error</status>',
    '<resumable>true</resumable>',
    ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
    reason,
    '</task_result>',
  ].join('\n');
}

/**
 * Доиграть открытые `task`-вызовы (ADR-155 п. 4/5).
 *
 * Для каждого открытого вызова:
 *  - `task` с найденным ребёнком (`findChildSessionByCallId` по
 *    `Session.parentCallId`) → `resumeChild(childId)`; вернул результат —
 *    пишем его `content` (конверт `<task_result>` приходит от вызывающего: он
 *    оборачивает итог `runSubagentResume`) с `metadata.resumed: true`; вернул
 *    `null` или бросил — error-конверт `task.resume_failed` и
 *    `metadata.resume_failed: true`;
 *  - `task` без ребёнка → error-конверт `task.repair_child_unknown`;
 *  - любой другой инструмент → tombstone `tool.result_lost`: результат
 *    неизвестен, модель переспросит сама.
 *
 * Порядок записей — порядок `toolCalls` исходного `assistant`. Функция
 * идемпотентна: закрытые вызовы в следующий раз не находятся.
 */
export async function resumeOpenTaskCalls(deps: {
  sessionManager: SessionManager;
  eventBus?: EventBus;
  sessionId: string;
  /** Возобновление ребёнка (внедряется вызывающим). `null` — недоступно. */
  resumeChild: (childSessionId: string) => Promise<ToolCallResult | null>;
}): Promise<ResumeOpenTaskCallsResult> {
  const open = await findOpenToolCalls(deps.sessionManager, deps.sessionId);
  let resumed = 0;
  let failed = 0;
  let tombstoned = 0;

  for (const call of open) {
    if (call.name !== 'task') {
      const ok = await appendToolResult(deps, deps.sessionId, call, tombstoneResult().content, {
        repair: 'lost',
      });
      if (ok) tombstoned += 1;
      continue;
    }

    const child = await findChildSessionByCallId(deps.sessionManager, deps.sessionId, call.id);
    if (!child) {
      const ok = await appendToolResult(
        deps,
        deps.sessionId,
        call,
        taskErrorEnvelope(sm('task.repair_child_unknown', { id: call.id })),
        { repair: 'child_unknown' },
      );
      if (ok) failed += 1;
      continue;
    }

    let result: ToolCallResult | null = null;
    let resumeError = '';
    try {
      result = await deps.resumeChild(child.id);
    } catch (err) {
      resumeError = errorText(err);
      result = null;
    }
    if (!result) {
      // `null` и исключение равноценны: доиграть не удалось. Причина — общий
      // ключ resume-провала (`task.resume_failed`), текст ошибки — из исключения.
      const reason = sm('task.resume_failed', {
        type: 'resume',
        error: resumeError !== '' ? resumeError : 'resume unavailable',
      });
      const ok = await appendToolResult(
        deps,
        deps.sessionId,
        call,
        taskErrorEnvelope(reason, child.id),
        { child_session_id: child.id, resume_failed: true, repair: 'resume_failed' },
      );
      if (ok) failed += 1;
      continue;
    }

    const ok = await appendToolResult(deps, deps.sessionId, call, result.content, {
      child_session_id: child.id,
      resumed: true,
      repair: 'resumed',
      ...(result.metadata ?? {}),
    });
    if (ok) resumed += 1;
  }

  return { resumed, failed, tombstoned };
}
