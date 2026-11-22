/**
 * Постраничная выдача истории сессии (ADR-118 §4, ADR-148 этап 2).
 *
 * Модуль — **чистая нарезка** полной истории: правила «какой ключ порядка
 * пригоден» и «где граница страницы» должны совпадать у всех потребителей,
 * поэтому он живёт в доменном слое (`sessions/`), а не в HTTP-роутах:
 *
 * - HTTP `GET /sessions/:id/messages` режет историю здесь, когда backend не
 *   умеет отдавать страницу сам (файловая и in-memory реализации);
 * - `SessionManager.getMessagesPage` — тот же фоллбек для backend'ов без
 *   страничного метода порта (`SessionRepository.getMessagesPage`);
 * - PostgreSQL отдаёт страницу SQL'ом (`ORDER BY seq DESC LIMIT n`), но
 *   семантика (`has_more`/`next_before`/`start_index`) обязана совпадать с
 *   этой функцией — на ней же построены контрактные тесты.
 */
import type { Message } from '@itphx/synth-shared';

import type { MessagesPage } from '../storage/ports/session-repository.js';

/**
 * Ключ порядка истории для пагинации: значение, по которому сравниваются
 * «старше/новее» сообщения.
 */
export type MessagePageKey = (message: Message, index: number) => number;

/**
 * Выбирает пригодный ключ порядка истории.
 *
 * Штатно это `seq` (позиционный номер, строго возрастает по массиву истории).
 * В legacy-сессиях (до миграции ADR-118) `seq` не уникален и не монотонен:
 * часть сообщений имеет `seq = 0`/`NaN` вперемешку с нормальными номерами.
 * Курсор по такому `seq` «залипал» на `next_before = 0`, следующий запрос
 * `before=0` отдавал пустую страницу, и кнопка «Загрузить старые» исчезала.
 * Поэтому ключ выбирается по фактическим данным: `seq` → `ord` (монотонный
 * счётчик записи, ADR-118) → позиция в массиве (`0..n-1`).
 */
export function resolveMessagePageKey(messages: Message[]): MessagePageKey {
  const numeric = (value: number | undefined): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  /** Ключ пригоден, только если он есть у всех и строго возрастает по истории. */
  const monotonic = (pick: (message: Message) => number | undefined): boolean => {
    for (let i = 0; i < messages.length; i += 1) {
      const value = pick(messages[i]!);
      if (!numeric(value)) return false;
      if (i > 0) {
        const previous = pick(messages[i - 1]!);
        if (!numeric(previous) || value <= previous) return false;
      }
    }
    return true;
  };
  if (messages.length > 0) {
    if (monotonic((message) => message.seq)) {
      return (message) => message.seq!;
    }
    if (monotonic((message) => message.ord)) {
      return (message) => message.ord!;
    }
  }
  // Позиция в массиве уникальна и возрастает всегда.
  return (_message, index) => index;
}

/**
 * Страница истории сообщений (`GET /api/v2/sessions/:id/messages`).
 *
 * Без `before` отдаётся **последняя** страница (самые новые), с `before` —
 * страница строго старше курсора.
 *
 * `before`/`next_before` — **непрозрачный** для клиента курсор: это значение
 * выбранного ключа (`seq`/`ord`/позиция), а не обязательно `seq`. Клиент
 * обязан возвращать ровно то, что получил в `next_before`.
 *
 * - `has_more` — есть ещё более старые сообщения за пределами страницы;
 * - `next_before` — курсор следующей (более старой) страницы: ключ первой
 *   записи текущей страницы; `null`, если более старых сообщений нет.
 * - `startIndex` — позиция первой записи страницы в **полной** истории
 *   (нужно для `index` в DTO — клиент склеивает страницы). Страница — префикс
 *   истории, поэтому позиционная формула сохраняется.
 */
export function selectMessagePage(
  messages: Message[],
  limit: number,
  before?: number,
): MessagesPage {
  const keyOf = resolveMessagePageKey(messages);
  // Без курсора — вся история; с курсором — только строго более старые.
  const eligible = messages
    .map((message, index) => ({ message, key: keyOf(message, index) }))
    .filter((entry) => before === undefined || entry.key < before);
  const startIndex = Math.max(0, eligible.length - limit);
  const page = eligible.slice(startIndex);
  const hasMore = page.length < eligible.length;
  const nextBefore = hasMore && page.length > 0 ? page[0]!.key : null;
  return {
    messages: page.map((entry) => entry.message),
    hasMore,
    nextBefore,
    startIndex,
  };
}
