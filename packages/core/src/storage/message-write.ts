/**
 * Подготовка сообщений к **точечной** записи (`SessionRepository.appendMessage`/
 * `updateMessage`) в файловой и in-memory реализациях.
 *
 * Семантика — часть контракта порта (ADR-096), поэтому нормализация вынесена в
 * один модуль: реализации не должны расходиться в дефолтах и NUL-санитайзинге.
 * PostgreSQL-драйвер использует собственный слой сериализации (`messageRow`),
 * но придерживается тех же правил.
 */

import type { Message, Session } from '@itphx/synth-shared';
import { generateId, makeTextPart, nowISO, stripNullBytesDeep } from '@itphx/synth-shared';

/**
 * Терминальный статус сообщения-шага: после него шаг не меняется
 * (ADR-118 §5 — «финал» это смена статуса, а не замена объекта сообщения).
 */
export function isTerminalMessageStatus(status: Message['status']): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'error';
}

/**
 * Запись черновика частичного стрима (ADR-118 §5): статус `streaming` либо
 * `metadata.streaming === true`.
 */
export function isDraftMessageWrite(message: Message): boolean {
  return message.status === 'streaming' || message.metadata?.streaming === true;
}

/**
 * Поздняя запись черновика поверх **закрытого** сообщения (ADR-118 §5):
 * терминальный статус нельзя откатить в `streaming` — иначе шаг «воскресает»
 * для UI (индикатор хода, «Стоп», запись уезжает в конец ленты) и остаётся
 * таким навсегда.
 *
 * Игнорируется запись **целиком** (не только статус): иначе поздний черновик
 * затрёт финальный текст/части/`toolCalls`/`metadata` терминальной записи.
 * Инвариант принадлежит порту хранения (ADR-096) — одна точка истины для
 * file/memory/postgres реализаций.
 */
export function isStaleDraftWrite(target: Message, incoming: Message): boolean {
  return isTerminalMessageStatus(target.status) && isDraftMessageWrite(incoming);
}

/** Следующий `seq` в сессии: `max(seq)+1` (legacy `seq = 0` не мешает). */
function nextSeq(messages: Message[]): number {
  const max = messages.reduce((acc, message) => {
    const seq = Number.isFinite(message.seq) ? message.seq : 0;
    return seq > acc ? seq : acc;
  }, 0);
  return max + 1;
}

/**
 * ADR-118 §2 / §«Порядок и идемпотентность»: следующий `ord` — **монотонный**
 * счётчик сессии (`max(ord)+1` по полю `ord`).
 *
 * Отличие от `nextSeq`: `seq` — позиционный (порядок в массиве истории,
 * перенумеровывается при вставке/удалении), `ord` — монотонный: ранее
 * выданные значения **не перенумеровываются**, поэтому новое сообщение всегда
 * получает большее `ord`, даже если вставлено в середину истории. Legacy-записи
 * без `ord` дают 0 — как и legacy `seq = 0`.
 *
 * Это же значение — нижняя граница для запрошенного `ord`
 * (`prepareMessageForAppend`): счётчик не идёт назад (ADR-118 §2).
 */
export function nextOrd(messages: Message[]): number {
  const max = messages.reduce((acc, message) => {
    const ord = Number.isFinite(message.ord) ? (message.ord as number) : 0;
    return ord > acc ? ord : acc;
  }, 0);
  return max + 1;
}

/** Обязательные поля сообщения: безопасные дефолты (как в `messageRow` PG-драйвера). */
function withMessageDefaults(message: Message): Message {
  return {
    ...message,
    id: message.id || generateId(),
    origin: message.origin || 'local',
    parts: message.parts && message.parts.length > 0
      ? message.parts
      : [makeTextPart(message.content ?? '')],
    createdAt: message.createdAt || nowISO(),
  };
}

/**
 * Сообщение для `appendMessage`: дефолты обязательных полей, `seq = max+1`,
 * `ord` по инварианту «никогда не назад» (ADR-118 §2), NUL-санитайзинг
 * (U+0000 несовместим с PostgreSQL — чистим на границе порта).
 *
 * `ord` — монотонный счётчик сессии, и монотонность **проверяется здесь**, на
 * границе хранения, а не на честном слове вызывающего: запрошенный `ord`
 * принимается, только если он больше последнего выданного (`max(ord)`), иначе
 * запись получает `max(ord)+1`. Причина — материализация записи не совпадает с
 * моментом приёма: пока реплика ждёт в очереди, шаги текущего хода получают
 * свои `ord`, и «зарезервированный заранее» номер оказался бы меньше
 * порядкового номера ответа, напечатанного до неё (лента встала бы против
 * порядка чтения — реплика выше ответа, ADR-118 §2, addendum).
 *
 * Ранее выданные значения при этом **не перенумеровываются** (в отличие от
 * `seq`): растёт только счётчик. Импорт/миграция не страдают — они пишут
 * возрастающие `ord` (1…N либо `max+1, max+2, …`), для которых `Math.max` —
 * тождество; явно заданный «далёкий вперёд» номер (например, перенос записи)
 * сохраняется как есть.
 */
export function prepareMessageForAppend(session: Session, message: Message): Message {
  const prepared = withMessageDefaults(message);
  prepared.seq = nextSeq(session.messages);
  const next = nextOrd(session.messages);
  prepared.ord = Number.isFinite(prepared.ord)
    ? Math.max(prepared.ord as number, next)
    : next;
  return stripNullBytesDeep(prepared);
}

/**
 * Сообщение для `updateMessage`: полная замена изменяемых полей; `id`/`seq`/
 * `createdAt`/`ord` берутся у исходной записи. NUL-санитайзинг — как у append.
 *
 * ADR-118: `ord` **иммутабелен после выдачи** — уже выданное значение
 * сохраняется (как `id`/`seq`/`createdAt`), обновление его не перебивает. Для
 * записи, которой `ord` ещё не выдан (legacy-строка), принимается значение из
 * обновления — так проставляет `ord` миграция данных (паритет с
 * PostgreSQL-драйвером: `COALESCE(messages.ord, …)`).
 */
export function prepareMessageForUpdate(target: Message, message: Message): Message {
  const prepared = withMessageDefaults(message);
  prepared.id = target.id;
  prepared.seq = target.seq;
  prepared.createdAt = target.createdAt;
  prepared.ord = Number.isFinite(target.ord)
    ? (target.ord as number)
    : (Number.isFinite(prepared.ord) ? prepared.ord : undefined);
  return stripNullBytesDeep(prepared);
}

/**
 * Индекс цели `updateMessage`: сначала по `seq` (уникален в сессии), затем
 * fallback по `id`. `-1` — сообщение не найдено.
 */
export function findMessageIndex(messages: Message[], message: Message): number {
  if (Number.isFinite(message.seq)) {
    const bySeq = messages.findIndex((candidate) => candidate.seq === message.seq);
    if (bySeq >= 0) return bySeq;
  }
  if (message.id) {
    return messages.findIndex((candidate) => candidate.id === message.id);
  }
  return -1;
}
