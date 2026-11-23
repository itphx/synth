/**
 * Точечные факты истории сессии (ADR-148 этап 4).
 *
 * Сообщение по id, число сообщений, суммарный размер медиа-вложений и хвост
 * истории нужны горячим путям, которым **нельзя** читать документ сессии
 * целиком. В PostgreSQL эти факты считаются SQL'ом (порт
 * `SessionRepository.getMessageById`/`countMessages`/`sumMediaBytes`/
 * `getMessagesTail`), а где backend документный (файловая и in-memory
 * реализации, фоллбек менеджера) — здесь, по загруженной истории.
 *
 * Модуль — **чистые функции**, как `message-page.ts`: правила «что считается
 * вложением», «где начинается хвост» и «как нормализуется `n`» должны совпадать
 * у всех потребителей (и с SQL-агрегатом драйвера), поэтому они живут в
 * доменном слое, а не в каждом вызывающем.
 */
import type { Message } from '@itphx/synth-shared';

import { resolveMessagesTailLimit } from '../storage/ports/session-repository.js';

/**
 * Медиа-типы части сообщения (ADR-115 §«Модель контента»): только эти части
 * ссылаются на blob и занимают место в квоте сессии.
 */
const MEDIA_PART_TYPES: ReadonlySet<string> = new Set(['image', 'audio', 'video', 'file']);

/**
 * Сообщение по доменному `id` (первое вхождение в порядке истории).
 *
 * `id` не уникален в пределах сессии (legacy-дубликаты), поэтому возвращается
 * **первое** совпадение — как `ORDER BY seq LIMIT 1` в SQL порта.
 */
export function findMessageById(messages: Message[], messageId: string): Message | null {
  return messages.find((message) => message.id === messageId) ?? null;
}

/**
 * Размер медиа-вложений одного сообщения, байты.
 *
 * Части `image`/`audio`/`video`/`file` с `blobPath` учитываются; отсутствующий
 * или нечисловой `size` — как `0` (паритет с разбором медиа-частей в
 * `server/routes/sessions.ts`). Текст/`reasoning`/`tool_*` не учитываются.
 */
export function mediaBytesOfMessage(message: Message): number {
  let total = 0;
  for (const part of message.parts ?? []) {
    if (!MEDIA_PART_TYPES.has(part.type)) continue;
    const data = part.data as { blobPath?: unknown; size?: unknown };
    if (typeof data?.blobPath !== 'string') continue;
    total += typeof data.size === 'number' && Number.isFinite(data.size) ? data.size : 0;
  }
  return total;
}

/** Суммарный размер медиа-вложений истории (квота `maxBytesPerSession`, ADR-115). */
export function sumMediaBytesOfMessages(messages: Message[]): number {
  let total = 0;
  for (const message of messages) total += mediaBytesOfMessage(message);
  return total;
}

/**
 * Хвост истории: последние `n` сообщений в порядке истории (возрастание `seq`).
 *
 * `n` нормализуется общим правилом контракта (`resolveMessagesTailLimit`):
 * `NaN`/неположительное → пустой хвост, выше потолка — потолок. `n`
 * больше длины истории — вся история.
 */
export function selectMessagesTail(messages: Message[], n: number): Message[] {
  const limit = resolveMessagesTailLimit(n);
  if (limit === 0 || messages.length === 0) return [];
  return messages.slice(-limit);
}
