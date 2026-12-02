/**
 * Разбор `Retry-After` из ответа провайдера.
 *
 * Зачем: free-tier провайдер закрывает запрос `429` и **сам** сообщает, когда
 * лимит снимется (`Retry-After: 30`). Заголовок раньше не читался вовсе:
 * `RateLimitError.retryAfter` существовал, но никто его не заполнял, и клиент
 * лечил 429 жёсткой лестницей `[5s, 15s, 30s]` — повтор попадал в тот же лимит,
 * а саб-агенты падали за 3 попытки. Значение попадает в `RateLimitError`
 * (в секундах) и далее в `retryDelayMs` (`engine/llm-error.ts`).
 *
 * Поддерживаются формы, которые реально встречаются:
 *   - `retry-after: 30` — целые секунды (RFC 9110);
 *   - `retry-after: Wed, 21 Oct 2015 07:28:00 GMT` — HTTP-date (берём дельту до
 *     `now`, только если она положительна — дата в прошлом бесполезна);
 *   - `x-ratelimit-reset-after` / `x-ratelimit-reset-requests` — секунды
 *     (OpenAI-совместимые шлюзы; duration-строки вида `6m0s` не разбираем).
 *
 * Значение вне `(0, 3600]` секунд считается мусором: пауза в 0 мс не имеет
 * смысла (её даёт лестница), а «сутки» — это уже не rate limit, а поломка
 * тарифа/конфига; повтор с такой паузой подвесил бы ход. Исключений функция не
 * бросает: провайдер-слой не должен падать из-за заголовка.
 */

/** Верхняя граница осмысленной паузы по `Retry-After` — 1 час. */
const MAX_RETRY_AFTER_SEC = 3600;

/** Fallback-заголовки шлюзов, отдающих остаток окна в секундах. */
const FALLBACK_HEADERS = ['x-ratelimit-reset-after', 'x-ratelimit-reset-requests'];

/** Значение заголовка (регистр не важен, `Headers` нормализует сам). */
function readHeader(headers: Headers | undefined, name: string): string | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const value = headers.get(name);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Секунды → мс с проверкой диапазона `(0, 3600]`; иначе `undefined`. */
function secondsToMs(seconds: number): number | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_RETRY_AFTER_SEC) return undefined;
  return Math.round(seconds * 1000);
}

/**
 * `Retry-After` → мс. Секунды, HTTP-date и числовые `x-ratelimit-reset-*`.
 * `undefined`, если заголовков нет, значение мусорное или вне `(0, 3600]` с.
 */
export function parseRetryAfterMs(headers: Headers): number | undefined {
  try {
    const raw = readHeader(headers, 'retry-after');
    if (raw !== undefined) {
      // Сначала число: `Date.parse('30')` ведёт себя по-разному в движках, а
      // `retry-after: 30` — самая частая форма.
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) return secondsToMs(seconds);
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) {
        // Только будущее: дата в прошлом означает «лимит уже снят», паузы нет.
        return secondsToMs((dateMs - Date.now()) / 1000);
      }
      // Неразобранное значение `retry-after` не отменяет fallback-заголовки.
    }

    for (const name of FALLBACK_HEADERS) {
      const value = readHeader(headers, name);
      if (value === undefined) continue;
      const seconds = Number(value);
      const ms = secondsToMs(seconds);
      if (ms !== undefined) return ms;
    }
    return undefined;
  } catch {
    // Заголовок — диагностическая подсказка, а не условие работы запроса.
    return undefined;
  }
}
