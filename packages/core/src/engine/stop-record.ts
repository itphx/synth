/**
 * ADR-150: durable-запись причины остановки хода — **общий писатель**.
 *
 * Модуль `engine/stop-reason.ts` — нормализатор (формат конверта и записи).
 * Здесь — единственная точка, которая **пишет** запись в историю сессии:
 * идемпотентно (не более одной записи на ключ дедупликации), с обфускацией
 * тела (ADR-036) и публикацией `message.added` (инвариант 27 — мутация,
 * видимая другому клиенту, обязана уйти в шину).
 *
 * Ключ дедупликации (`dedupeKey`) — обычно id потока хода (`streamId`):
 * повторный терминальный статус того же хода второй записи не добавляет
 * (ADR-150 «Идемпотентность»).
 *
 * Ошибка записи **не должна** ломать ход: вызывающая сторона ловит её и
 * пишет warning — остановка уже состоялась, а её фиксация — best-effort.
 *
 * ADR-155 п. 3: **все** стоп-записи идут только после закрытия открытых
 * tool-вызовов (`closeOpenToolCalls`): ход терминален, но батч
 * `assistant(tool_calls)` без результатов остался бы разорванным, и любая
 * запись встала бы ровно в этот разрыв (плюс следующий ход получил бы `400`).
 * Точка одна — этот писатель, поэтому ею покрыты все вызывающие
 * (`process-finalize`, `orchestrator/errors.ts`, `orchestrator.ts`,
 * `run-cycle.ts`, `background/lost-records.ts`, отказ по бюджету в `deps.ts`).
 */
import type { Message } from '@itphx/synth-shared';
import type { SessionManager } from '../sessions/manager.js';
import type { EventBus } from '../events/bus.js';
import { serializeMessage } from '../server/serialize.js';
import { warning } from '../logger.js';
import { STOP_MESSAGE_TYPE, buildStopRecord } from './stop-reason.js';
import type { StopRecordInput } from './stop-reason.js';
import { closeOpenToolCalls } from './orchestrator/turn-repair.js';

/** Вход общего писателя записи причины остановки. */
export interface AppendStopRecordOptions {
  /** Менеджер сессий — точечная дозапись сообщения в историю (ADR-096/ADR-144). */
  sessionManager: SessionManager;
  /** Шина сессии — публикация `message.added` (инвариант 27). Не задана — без события. */
  eventBus?: EventBus;
  /** Сессия, в историю которой пишется запись. */
  sessionId: string;
  /** Причина остановки и её машинно-читаемые детали. */
  input: StopRecordInput;
  /**
   * Ключ идемпотентности (обычно `streamId` хода). Задана — запись с тем же
   * ключом в истории не создаётся второй раз.
   */
  dedupeKey?: string;
  /**
   * Дополнительные поля метаданных записи (ADR-150): мержатся **после**
   * `buildStopRecord` и **до** `dedupe_key` — итог:
   * `{...metadata записи, ...metadata, ...(dedupe_key)}`.
   *
   * `dedupe_key` ставится после merge — перекрыть его нельзя. Служебные поля
   * записи (маркер `execution_stopped`, `reason`) обфускация тела не теряет —
   * они восстанавливаются из снимка метаданных (см. ниже); но в `metadata`
   * их передавать не нужно: поле перекроет маркер записи.
   */
  metadata?: Record<string, unknown>;
  /** Обфускация тела записи (ADR-036): текст провайдера может нести ключи/URL. */
  obfuscate?: (message: Message) => Promise<Message>;
}

/**
 * Есть ли в истории сессии запись остановки с указанным ключом дедупликации.
 *
 * Ищется служебное сообщение остановки (`metadata.type === 'execution_stopped'`)
 * с совпадающим `metadata.dedupe_key`.
 */
export async function hasStopRecord(
  sessionManager: SessionManager,
  sessionId: string,
  dedupeKey: string,
): Promise<boolean> {
  const session = await sessionManager.getSession(sessionId);
  if (!session) return false;
  return session.messages.some(
    (m) => m.metadata?.type === STOP_MESSAGE_TYPE && m.metadata?.dedupe_key === dedupeKey,
  );
}

/**
 * Записать причину остановки в историю сессии (идемпотентно).
 *
 * Порядок: проверка дедупликации → сборка записи (`buildStopRecord`) →
 * слияние доп. метаданных (`opts.metadata`) → `dedupe_key` → обфускация тела →
 * точечная дозапись в историю → публикация `message.added`.
 *
 * Возвращает `appended: false`, если запись с тем же ключом уже есть —
 * повторный терминальный статус того же хода второй записи не добавляет.
 * Сессии нет — исключение (`appendMessage`, паритет с прежним `addMessage`):
 * все вызывающие оборачивают запись в `try`, фиксация причины остановки —
 * best-effort и ход не ломает.
 */
export async function appendStopRecord(
  opts: AppendStopRecordOptions,
): Promise<{ appended: boolean; message?: Message }> {
  const { sessionManager, eventBus, sessionId, input, dedupeKey, metadata, obfuscate } = opts;

  if (dedupeKey && (await hasStopRecord(sessionManager, sessionId, dedupeKey))) {
    return { appended: false };
  }

  // ADR-155 п. 3: перед записью — закрыть открытые tool-вызовы tombstone'ами.
  // Без резолвера: ход терминален, доигрывать нечего (доигрывание —
  // `resumeOpenTaskCalls` в пути восстановления). Рекурсии нет: `turn-repair`
  // стоп-записей не пишет, а `findOpenToolCalls` после закрытия даёт пустой
  // список, поэтому повторный вызов `appendStopRecord` лишних записей не делает.
  try {
    const repair = await closeOpenToolCalls({ sessionManager, eventBus, sessionId });
    if (repair.closed > 0) {
      warning(
        'STOP_RECORD',
        `перед записью причины остановки закрыто открытых tool-вызовов: ${repair.closed} `
          + `(сессия ${sessionId}, tombstone: ${repair.tombstoned})`,
      );
    }
  } catch (err) {
    // Закрытие вызовов — страховка протокола, а не условие записи причины:
    // сбой ремонта не должен отменять фиксацию остановки.
    warning(
      'STOP_RECORD',
      `не удалось закрыть открытые tool-вызовы сессии ${sessionId}: `
        + `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let message = buildStopRecord(input);
  // Дополнительные поля записи — после сборки и до `dedupe_key`
  // (`dedupe_key` служебный и не перекрывается пользовательскими полями).
  if (metadata) {
    message.metadata = { ...message.metadata, ...metadata };
  }
  if (dedupeKey) {
    message.metadata = { ...message.metadata, dedupe_key: dedupeKey };
  }

  if (obfuscate) {
    // Метаданные записи (маркер `execution_stopped`, ключ дедупликации) —
    // служебные: обфускация тела их терять не должна.
    const metadata = message.metadata;
    const obfuscated = await obfuscate(message);
    message = {
      ...obfuscated,
      metadata: { ...metadata, ...(obfuscated.metadata ?? {}) },
    };
  }

  // ADR-148 (этап 1): точечная дозапись — полная история для позиции записи не
  // нужна: порт возвращает сохранённое сообщение с выданными `seq`/`ord`
  // (`seq` позиционный, `1..n`), поэтому индекс — `seq - 1`.
  const persisted = await sessionManager.appendMessage(sessionId, message);
  const index = Math.max(0, persisted.seq - 1);

  if (eventBus) {
    eventBus.publish(sessionId, 'message.added', {
      message: serializeMessage(persisted, index),
      index,
    });
  }

  return { appended: true, message: persisted };
}
