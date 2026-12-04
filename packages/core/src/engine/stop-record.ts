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
 * tool-вызовов (`applyTombstones` из `orchestrator/turn-repair.ts`): ход
 * терминален, но батч `assistant(tool_calls)` без результатов остался бы
 * разорванным, и любая запись встала бы ровно в этот разрыв (плюс следующий ход
 * получил бы `400`). Точка одна — этот писатель, поэтому ею покрыты все
 * вызывающие (`process-finalize`, `orchestrator/errors.ts`, `orchestrator.ts`,
 * `run-cycle.ts`, `background/lost-records.ts`, отказ по бюджету в `deps.ts`).
 *
 * Второй писатель этого модуля — {@link markLastStopRecordSuperseded}: пометка
 * «эта остановка продолжена автоматически» (рестарт инстанса, ADR-149).
 * Он **не** создаёт записей и не переписывает историю — только точечная правка
 * метаданных уже существующей записи.
 *
 * **Одна атомарная мутация.** Прежде было три обращения к хранилищу (проверка
 * дедупликации → закрытие вызовов → запись), и между проверкой и записью жила
 * гонка: два терминальных пути одной сессии («Стоп» + ошибка провайдера, boot
 * `lost-records` + отказ по бюджету) создавали две одинаковые записи и два
 * tombstone'а на один `tool_call_id`. Теперь дедупликация, закрытие открытых
 * вызовов и запись выполняются **внутри одного мутатора** `mutateHistory`:
 * свежий снимок истории читается под локом сессии, поэтому второй проход видит
 * уже записанный `dedupe_key` и/или уже закрытые вызовы.
 */
import { nowISO, stripNullBytesDeep, type Message } from '@itphx/synth-shared';
import type { SessionManager } from '../sessions/manager.js';
import type { EventBus } from '../events/bus.js';
import { publishSessionSummary } from '../sessions/session-events.js';
import { serializeMessage } from '../server/serialize.js';
import { warning } from '../logger.js';
import { STOP_MESSAGE_TYPE, buildStopRecord } from './stop-reason.js';
import type { StopRecordInput } from './stop-reason.js';
import { applyTombstones, findOpenToolCallsInHistory } from './orchestrator/turn-repair.js';

const LOG_GROUP = 'STOP_RECORD';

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
 * Есть ли в истории запись остановки с указанным ключом дедупликации.
 *
 * Ищется служебное сообщение остановки (`metadata.type === 'execution_stopped'`)
 * с совпадающим `metadata.dedupe_key`. Чистая проверка по снимку истории — её
 * использует и мутатор записи (под локом), и внешние читатели ниже.
 */
function hasStopRecordInHistory(messages: readonly Message[], dedupeKey: string): boolean {
  return messages.some(
    (m) => m.metadata?.type === STOP_MESSAGE_TYPE && m.metadata?.dedupe_key === dedupeKey,
  );
}

/**
 * Есть ли в истории сессии запись остановки с указанным ключом дедупликации.
 *
 * Чтение, а не запись: решение о записи принимается в мутаторе
 * (`appendStopRecord`) по свежему снимку, эта функция — для диагностики/тестов.
 */
export async function hasStopRecord(
  sessionManager: SessionManager,
  sessionId: string,
  dedupeKey: string,
): Promise<boolean> {
  const session = await sessionManager.getSession(sessionId);
  if (!session) return false;
  return hasStopRecordInHistory(session.messages, dedupeKey);
}

/**
 * Собрать запись остановки: `buildStopRecord` → доп. метаданные → `dedupe_key` →
 * обфускация тела (маркер и ключ дедупликации обфускация терять не должна).
 *
 * Выполняется **до** мутации: внутри мутатора остаётся только чистая работа со
 * снимком истории (обфускация — асинхронная и может ходить в LLM-шлюз).
 */
async function buildRecord(opts: AppendStopRecordOptions): Promise<Message> {
  const { input, dedupeKey, metadata, obfuscate } = opts;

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
    const recordMetadata = message.metadata;
    const obfuscated = await obfuscate(message);
    message = {
      ...obfuscated,
      metadata: { ...recordMetadata, ...(obfuscated.metadata ?? {}) },
    };
  }

  // NUL-санитайзинг доменного слоя (паритет с `appendMessage`): U+0000 не
  // совместим с PostgreSQL, а тело конверта приходит из текста провайдера.
  return stripNullBytesDeep(message);
}

/**
 * Записать причину остановки в историю сессии (идемпотентно).
 *
 * **Один** проход под локом сессии (`mutateHistory`): (1) проверка дедупликации
 * по свежему снимку → есть такая запись, значит `appended: false` без записи;
 * (2) закрытие открытых `tool_call_id` tombstone'ами (общий шов
 * `applyTombstones` — та же логика, что у `closeOpenToolCalls`);
 * (3) дописывание самой записи остановки. Порядок в истории — tombstone'ы
 * **перед** записью (ADR-155 п. 3).
 *
 * `seq`/`ord` выдаёт порт; `touchUpdatedAt` — как прежде (`appendMessage` двигал
 * `updatedAt`): остановка хода — событие сессии, а не служебная метка.
 *
 * Возвращает `appended: false`, если запись с тем же ключом уже есть —
 * повторный терминальный статус того же хода второй записи не добавляет.
 * Сессии нет — исключение (паритет с прежним `appendMessage`): все вызывающие
 * оборачивают запись в `try`, фиксация причины остановки — best-effort и ход не
 * ломает.
 */
export async function appendStopRecord(
  opts: AppendStopRecordOptions,
): Promise<{ appended: boolean; message?: Message }> {
  const { sessionManager, eventBus, sessionId, dedupeKey } = opts;

  // Сборка и обфускация тела — до мутации (долгая операция, лок не держим).
  const record = await buildRecord(opts);

  const mutation = await sessionManager.mutateHistory(
    sessionId,
    (session) => {
      // (1) Дедупликация по **свежему** снимку под локом: параллельный
      // терминальный путь мог записать ту же причину, пока мы собирали запись.
      if (dedupeKey && hasStopRecordInHistory(session.messages, dedupeKey)) {
        return { appended: false, added: [] as Message[] };
      }

      const added: Message[] = [];
      // (2) Сначала закрыть открытые tool-вызовы (ADR-155 п. 3): запись
      // остановки не имеет права встать в разрыв батча `assistant(tool_calls)`.
      added.push(...applyTombstones(session.messages, findOpenToolCallsInHistory(session.messages)));
      // (3) Затем — сама причина остановки.
      session.messages.push(record);
      added.push(record);
      return { appended: true, added };
    },
    // Нет чего писать (дедупликация) — ни история, ни `updatedAt` не меняются.
    { shouldWrite: (value) => value.appended },
  );

  if (!mutation.ok) {
    // Паритет с `appendMessage`: исчезновение сессии — ошибка, а не тихий no-op.
    throw new Error(`Session ${sessionId} not found (${mutation.reason})`);
  }

  const { appended, added } = mutation.value;
  if (!appended) return { appended: false };

  const repaired = added.length - 1;
  if (repaired > 0) {
    warning(
      LOG_GROUP,
      `перед записью причины остановки закрыто открытых tool-вызовов: ${repaired} `
        + `(сессия ${sessionId})`,
    );
  }

  // Публикация — после успешной записи: `message.added` по каждой добавленной
  // записи и одна сводка сессии без истории (инвариант 27, ADR-148/155).
  if (eventBus) {
    try {
      for (const message of added) {
        const index = Math.max(0, message.seq - 1);
        eventBus.publish(sessionId, 'message.added', {
          message: serializeMessage(message, index),
          index,
        });
      }
      await publishSessionSummary(eventBus, sessionManager, sessionId);
    } catch (err) {
      // Запись состоялась — сбой публикации не отменяет её и ход не ломает.
      warning(LOG_GROUP, `не удалось опубликовать записи сессии ${sessionId}: ${errorText(err)}`);
    }
  }

  return { appended: true, message: record };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Вход пометки «остановка продолжена». */
export interface MarkStopRecordSupersededOptions {
  /** Менеджер сессий — точечная правка сообщения (ADR-096/ADR-144). */
  sessionManager: SessionManager;
  /** Шина сессии — публикация `message.updated` (инвариант 27). Не задана — без события. */
  eventBus?: EventBus;
  /** Сессия, в истории которой лежит запись остановки. */
  sessionId: string;
  /** Id хода прерванной остановки — точный критерий выбора записи. */
  turnId?: string;
  /** Id потока прерванной остановки — точный критерий выбора записи. */
  streamId?: string;
  /** Id сообщения, которым ход продолжился (resume-реплика/очередь). */
  resumedMessageId?: string;
  /** Метка времени (тесты); по умолчанию — `nowISO()`. */
  resumedAt?: string;
}

/**
 * Найти запись остановки, которую продолжение хода делает неактуальной.
 *
 * Приоритет — **точное** совпадение с ходом (`turn_id`/`stream_id` записи,
 * `buildStopRecord` пишет их, когда ядро их знает): после нескольких остановок
 * в истории продолжение относится к своей. Совпадения нет — берём **последнюю**
 * запись остановки: продолжение идёт сразу после прерванного хода, и именно она
 * — самый свежий durable-факт об остановке.
 *
 * Возвращается и признак «уже помечена»: повторное восстановление (двойной boot,
 * повторный `recoverInterruptedSessions`) не должно переписывать метку.
 */
function findStopRecordToSupersede(
  messages: readonly Message[],
  match: { turnId?: string; streamId?: string },
): { id: string; superseded: boolean } | null {
  let fallback: { id: string; superseded: boolean } | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.metadata?.type !== STOP_MESSAGE_TYPE) continue;
    const metaTurnId = typeof message.metadata.turn_id === 'string' ? message.metadata.turn_id : undefined;
    const metaStreamId = typeof message.metadata.stream_id === 'string' ? message.metadata.stream_id : undefined;
    const candidate = { id: message.id, superseded: message.metadata.superseded_by_resume === true };
    if (
      (match.turnId && (metaTurnId === match.turnId || message.turnId === match.turnId))
      || (match.streamId && metaStreamId === match.streamId)
    ) {
      return candidate;
    }
    if (!fallback) fallback = candidate;
  }
  return fallback;
}

/**
 * Пометить **последнюю** запись остановки хода как продолжённую автоматически
 * (репорт: после рестарта ход продолжен, а в ленте рядом с «Работа
 * восстановлена после рестарта» висела красная карточка «Остановлено: ошибка
 * провайдера»).
 *
 * Запись остановки остаётся durable-фактом (ADR-150): ход действительно был
 * прерван, и модель/аналитика это видят. Меняется только **статус факта** —
 * `metadata.superseded_by_resume: true` (+ `resumed_message_id`/`resumed_at`),
 * по нему UI рисует строку компактной информацией, а не финальной ошибкой.
 *
 * Запись — **точечная мутация** сообщения (`mutateMessage`): история не
 * перезаписывается целиком (ADR-144). `touchUpdatedAt: false` — пометка
 * служебная и не должна «оживлять» сессию в списках (ADR-154).
 *
 * Идемпотентно: уже помеченная запись не переписывается (повторное
 * восстановление не сдвигает `resumed_at`), вторая запись остановки тоже не
 * трогается — метка ставится **одной** (последней) записи хода.
 *
 * Возвращает `true`, если метка реально поставлена.
 */
export async function markLastStopRecordSuperseded(
  opts: MarkStopRecordSupersededOptions,
): Promise<boolean> {
  const { sessionManager, eventBus, sessionId } = opts;

  // Поиск — под локом сессии и **без** записи (`shouldWrite: false`): нужен
  // свежий снимок истории, но не полная перезапись документа.
  const lookup = await sessionManager.mutateHistory(
    sessionId,
    (session) => findStopRecordToSupersede(session.messages, {
      ...(opts.turnId ? { turnId: opts.turnId } : {}),
      ...(opts.streamId ? { streamId: opts.streamId } : {}),
    }),
    { shouldWrite: () => false },
  );
  if (!lookup.ok) return false;
  const target = lookup.value;
  if (!target || target.superseded) return false;

  const mutation = await sessionManager.mutateMessage(
    sessionId,
    target.id,
    (message) => {
      // Повторная проверка под локом: параллельный boot мог успеть поставить метку.
      if (message.metadata?.superseded_by_resume === true) return { changed: false };
      message.metadata = {
        ...(message.metadata ?? {}),
        superseded_by_resume: true,
        ...(opts.resumedMessageId ? { resumed_message_id: opts.resumedMessageId } : {}),
        resumed_at: opts.resumedAt ?? nowISO(),
      };
      return { changed: true };
    },
    { touchUpdatedAt: false },
  );
  if (!mutation.found || !mutation.value.changed) return false;

  // Мутация видима другому клиенту — событие обязательно (инвариант 27):
  // без него открытая вкладка продолжает рисовать красную карточку.
  if (eventBus) {
    try {
      const index = Math.max(0, mutation.message.seq - 1);
      eventBus.publish(sessionId, 'message.updated', {
        message_id: mutation.message.id,
        message: serializeMessage(mutation.message, index),
        index,
      });
    } catch (err) {
      // Запись состоялась — сбой публикации её не отменяет.
      warning(LOG_GROUP, `не удалось опубликовать пометку остановки (${sessionId}): ${errorText(err)}`);
    }
  }

  return true;
}
