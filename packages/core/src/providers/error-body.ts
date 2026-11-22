/**
 * Санитайз **тела ошибки** провайдера (не тела успешного ответа).
 *
 * Зачем: шлюзы и CDN отвечают на 5xx не JSON-ом, а HTML-страницей. Реальный
 * случай (minimax через Akamai):
 *
 * ```text
 * Anthropic API error 504: <HTML><HEAD><TITLE>Error</TITLE></HEAD><BODY>An error
 * occurred while processing your request.<p> Reference #&#32;&#35;98&#46;45911102…
 * </BODY></HTML>
 * ```
 *
 * Такой текст уходил в три места, и везде разметка вредна:
 *   - в историю сессии и в `metadata.last_error` (`engine/orchestrator/errors.ts`);
 *   - в тело durable-записи `execution_stopped` (`engine/stop-reason.ts`) —
 *     это XML-конверт, который видит модель: `<` из тела мог разорвать его;
 *   - в плашку ошибки UI (`components/chat/StreamErrorPanel.tsx`) — сырым
 *     текстом с тегами.
 *
 * Функция возвращает **чистый текст**: теги сняты, базовые entity раскрыты,
 * пробельные серии схлопнуты, длина ограничена. Обратного экранирования нет —
 * вызывающий подставляет результат как есть (`&`/`<` в выводе остаться не
 * могут, см. `stripMarkup`).
 */

/** Предел длины по умолчанию: тело ошибки — диагностика, а не документ. */
const DEFAULT_LIMIT = 500;

/**
 * Именованные entity HTML, которые встречаются в телах ошибок. `nbsp` — потому
 * что иначе он остаётся в тексте как `&nbsp;` (мусор в контексте модели).
 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Снятие HTML-разметки: комментарии и теги заменяются пробелом (не «склейка»). */
function stripMarkup(value: string): string {
  return value
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ');
}

/**
 * Раскрытие базовых entity: `&amp;`/`&lt;`/`&gt;`/`&quot;`/`&apos;`/`&nbsp;`
 * и числовых `&#NN;`/`&#xNN;`. Неизвестное имя остаётся как было.
 */
function decodeEntities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      const valid = Number.isFinite(code)
        && code > 0
        && code <= 0x10ffff
        && !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * Обрезка по границе слова: `Reference #…` не рвём посередине токена, если
 * пробел есть в задней половине отведённого места.
 */
function truncateOnWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const space = head.lastIndexOf(' ');
  const cut = space >= Math.floor(limit / 2) ? space : limit;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/**
 * Очистить тело ошибки провайдера для показа/записи.
 *
 * @param text Сырое тело ответа (может быть HTML). Не строка/`undefined` —
 *   пустая строка, без исключения (тело ответа не гарантировано).
 * @param limit Предел длины результата (без учёта `…`).
 */
export function sanitizeProviderErrorBody(text: string, limit: number = DEFAULT_LIMIT): string {
  if (typeof text !== 'string' || text === '') return '';
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;

  // Порядок важен:
  //   1. снять разметку ДО раскрытия entity — иначе `&lt;script&gt;` станет
  //      живым тегом уже после очистки;
  //   2. раскрыть entity — иначе в тексте остаются `&#32;` и подобное;
  //   3. снять разметку ЕЩЁ раз — раскрытие могло собрать тег из entity
  //      (`&lt;/execution_stopped&gt;`), а он не должен дожить до конверта.
  const plain = stripMarkup(decodeEntities(stripMarkup(text)))
    .replace(/\s+/g, ' ')
    .trim();
  return truncateOnWord(plain, max);
}
