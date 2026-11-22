/**
 * Общая классификация ошибок LLM-провайдеров.
 *
 * Вынесено из ChatOrchestrator (_classifyError / _isRecoverable), чтобы
 * retry-цикл саб-агента (task.ts / task-resume.ts) использовал ту же
 * таксономию, что и QueueProcessor основной сессии:
 *   recoverable   — network_error, timeout, rate_limit, server_error,
 *                   empty_completion, unknown
 *   unrecoverable — auth_error, remote_auth_expired, model_not_found,
 *                   context_length, provider_not_found, no_user_query,
 *                   quota_exceeded, output_limit
 *
 * Серверные сбои шлюза/CDN (`502`, `503`, `504`, `bad gateway`,
 * `gateway timeout`) — все `server_error`: отказ на стороне апстрима, повтор
 * осмыслен (см. `classifyLlmError`).
 */
import { ContextLengthExceededError, RemoteAuthExpiredError } from '../providers/exceptions.js';
import { RemoteError } from '../remote/types.js';

/**
 * Классификация ошибки провайдера по тексту. Совпадает с
 * ChatOrchestrator._classifyError (оркестратор делегирует сюда).
 */
export function classifyLlmError(errMsg: string): string {
  const lower = errMsg.toLowerCase();
  // ADR-041: провайдер корректно закрыл ответ, но прислал пустой completion
  // (ни текста, ни tool-call'ов, ни reasoning) — `empty_completion`, повтор
  // имеет смысл (модель могла «зациклиться» на одном прогоне). Проверка стоит
  // ПЕРВОЙ: текст диагностики может содержать `limit`/`model`, которые ниже
  // увели бы тип в `rate_limit`/`model_not_found`.
  if (lower.includes('empty_completion')) return 'empty_completion';
  // Провайдер отверг цепочку сообщений без исходного user-запроса (например
  // openai: `Bad request: {"detail":"no user query found in messages"}`,
  // ollama: `Ollama bad request: ...`). Это тупик tool-цепочки, не ретраится.
  if (lower.includes('no user query found in messages')) return 'no_user_query';
  // Квота/биллинг провайдера (PROP-143 §5): исчерпан лимит тарифа — повтор
  // не помогает, нужен другой план/ключ. Проверка ДО `rate_limit`: тексты
  // вида «billing limit reached» иначе ушли бы в rate_limit, а
  // «insufficient_quota» — в unknown (recoverable) с бесполезными ретраями.
  if (
    lower.includes('insufficient_quota')
    || lower.includes('exceeded your current quota')
    || lower.includes('quota exceeded')
    || lower.includes('billing')
  ) {
    return 'quota_exceeded';
  }
  if (lower.includes('rate') || lower.includes('limit') || lower.includes('429')) return 'rate_limit';
  // 504/Gateway Timeout — серверный сбой шлюза или CDN: запрос дошёл, но
  // апстрим (сама модель) не ответил вовремя. Это не наш таймаут ожидания и не
  // ошибка клиента — повтор осмыслен, как у 502/503.
  //
  // Проверка стоит ДО `abort`/`timeout`: текст `HTTP 504 Gateway Timeout`
  // содержит `timeout` и иначе уходил бы в `timeout`, а реальный ответ
  // MiniMax через Akamai (`Anthropic API error 504: <HTML>…`) вообще давал
  // `unknown` — терялась диагностика серверного сбоя у обеих сторон.
  //
  // `504` — по границе слова, а не подстрокой: иначе любое число с цифрами
  // `504` внутри (`1504321` токенов, request-id) превращало бы диагностику в
  // серверный сбой.
  if (/\b504\b/.test(lower) || lower.includes('gateway timeout')) return 'server_error';
  if (lower.includes('abort') || lower.includes('operation was aborted')) return 'timeout';
  if (lower.includes('timeout') || lower.includes('timed out')) return 'timeout';
  if (lower.includes('fetch failed') || lower.includes('network') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('eai_again')) return 'network_error';
  // 502/503 — апстрим недоступен/перегружен: тот же серверный сбой шлюза.
  if (lower.includes('502') || lower.includes('503') || lower.includes('bad gateway')) return 'server_error';
  if (lower.includes('context length') || lower.includes('too long')) return 'context_length';
  if (lower.includes('401') || lower.includes('403') || lower.includes('auth')) return 'auth_error';
  if (lower.includes('model') && (lower.includes('not found') || lower.includes('invalid'))) return 'model_not_found';
  // Провайдер-шлюз (LiteLLM-совместимый) отдаёт HTTP 400 с телом
  // `{"detail":"Internal Server Error (request_id: …)"}` — это отказ СЕРВЕРНОЙ
  // стороны (упал апстрим/модель), а не некорректный запрос. Проверка стоит
  // последней: более специфичные признаки (context_length/auth/model) выше
  // побеждают.
  if (lower.includes('internal server error')) return 'server_error';
  return 'unknown';
}

/**
 * Классификация по **объекту** ошибки: типизированные remote-ошибки гибрида
 * различаются по коду, а не по тексту (русские сообщения текстовый
 * классификатор не распознаёт).
 *
 * - `RemoteError('OFFLINE')` (сеть/таймаут сервера авторизации) → `network_error`
 *   — recoverable, шаг уходит в обычный retry;
 * - `RemoteError('AUTH'|'UNAUTHORIZED')` / `RemoteAuthExpiredError` →
 *   `remote_auth_expired` — терминально, нужен повторный вход в гибрид
 *   (это про серверную сессию, а не про ключ провайдера);
 * - прочее → `classifyLlmError` по тексту (там остаётся `auth_error` для
 *   прочих auth-ошибок провайдера).
 *
 * Для случаев, где доступен только текст (например проверка context_length),
 * остаётся `classifyLlmError`.
 */
export function classifyLlmErrorFor(error: unknown): string {
  // Истёкшая сессия гибрида — всегда remote_auth_expired, независимо от языка
  // текста (русская формулировка не содержит английских auth-паттернов).
  if (error instanceof RemoteAuthExpiredError) return 'remote_auth_expired';
  if (error instanceof RemoteError) {
    if (error.code === 'OFFLINE') return 'network_error';
    if (error.code === 'AUTH' || error.code === 'UNAUTHORIZED') return 'remote_auth_expired';
  }
  return classifyLlmError(error instanceof Error ? error.message : String(error));
}

/** Типы ошибок, при которых повтор не имеет смысла. */
const UNRECOVERABLE_TYPES = [
  'auth_error', 'remote_auth_expired', 'model_not_found', 'context_length',
  'provider_not_found', 'validation', 'no_user_query',
  // Квота провайдера: лимит тарифа исчерпан, повтор всё равно откажет
  // (PROP-143 §5). Тип невосстановим **по списку типов**, а не по
  // подстрочной проверке — текст ошибки у разных провайдеров разный.
  'quota_exceeded',
  // Ответ сжатия остался обрезанным лимитом вывода даже после shorten-повтора:
  // повтор того же запроса бессмыслен — он уже был сделан с изменённой
  // подсказкой (ADR-119), а бюджет `max_tokens` от повтора не вырастет.
  'output_limit',
];

/**
 * Подстроки, однозначно указывающие на невосполнимую ошибку.
 *
 * Единая точка истины — объединение из трёх ранее расходившихся списков:
 *   - llm-error.ts (auth/model/key/подстрока 401): model not found,
 *     model_not_found, does not exist, invalid model, unknown model,
 *     invalid api key, incorrect api key, 401, authentication, unauthorized
 *   - queue/processor.ts._isRecoverable (валидация/десериализация/type):
 *     missing field, failed to deserialize, invalid type, unknown field,
 *     bad request, validation, err_invalid_arg_type, cannot read properties,
 *     is not a function, is not defined
 */
const UNRECOVERABLE_PATTERNS = [
  'model not found', 'model_not_found', 'does not exist',
  'invalid model', 'unknown model', 'invalid api key',
  'incorrect api key', '401', 'authentication', 'unauthorized',
  'missing field', 'failed to deserialize', 'invalid type',
  'unknown field', 'bad request', 'validation',
  'err_invalid_arg_type', 'cannot read properties',
  'is not a function', 'is not defined',
  // ADR-117: провайдер закрыл стрим без `finish_reason` — недописанный ответ
  // (incomplete-stream). Повтор не помогает: ответ испорчен на стороне
  // провайдера, поэтому ошибка невосстановимая (как прочие invalid-output).
  'finish_reason',
];

/**
 * Политика ретрая LLM-провайдеров — единая для основной сессии
 * (QueueProcessor/оркестратор) и саб-агента (task.ts).
 */
export const LLM_MAX_ATTEMPTS = 3;
/** Backoff между попытками, мс (index = попытка - 1). */
export const LLM_RETRY_DELAYS_MS = [5000, 15000, 30000];

/**
 * Порог одинаковых tool-вызовов подряд (doom loop) — единый для оркестратора
 * (`_processMessage`) и саб-агента (`task.ts`): на N-м повторе повторный вызов
 * не исполняется, а в историю уходит сообщение `tool.doom_loop`.
 */
export const MAX_DOOM_LOOP_COUNT = 3;

/**
 * Восполняемая ли ошибка провайдера (можно ретраить): network/timeout/
 * rate_limit/server_error — да; auth/model_not_found/context_length/
 * quota_exceeded — нет. Приоритеты:
 *   1. ContextLengthExceededError (по классу) — невосполнима.
 *   2. Явно переданный `errorType` из UNRECOVERABLE_TYPES — невосполнима.
 *   3. `errorType === 'server_error'` — ВОССТАНОВИМА: серверный отказ (5xx либо
 *      400 с телом «Internal Server Error») семантически важнее подстрочной
 *      проверки — префикс «Bad request: » от провайдер-слоя гасил бы ретрай.
 *   4. Тело с «internal server error» без переданного типа — тоже серверный сбой.
 *   5. Иначе — по подстрокам UNRECOVERABLE_PATTERNS в
 *      `errMsg ?? error.message ?? String(error)`.
 */
export function isLlmErrorRecoverable(error: unknown, errMsg?: string, errorType?: string): boolean {
  if (error instanceof ContextLengthExceededError) return false;
  // Гибрид: код remote-ошибки решает раньше текста — сетевой сбой refresh
  // (OFFLINE) восстановим (retry), истёкшая сессия (AUTH/UNAUTHORIZED) — нет.
  if (error instanceof RemoteError) {
    if (error.code === 'OFFLINE') return true;
    if (error.code === 'AUTH' || error.code === 'UNAUTHORIZED') return false;
  }
  if (errorType && UNRECOVERABLE_TYPES.includes(errorType)) return false;
  // ADR-041: пустой completion — восстановимая ошибка (повтор провайдера имеет
  // смысл), явное правило до подстрочных проверок: в тексте диагностики могут
  // оказаться любые служебные слова.
  if (errorType === 'empty_completion') return true;
  const raw = errMsg ?? (error instanceof Error ? error.message : String(error));
  const lower = raw.toLowerCase();
  // Серверный сбой (5xx либо 400 с телом «Internal Server Error») — ВОССТАНОВИМО,
  // и семантический тип здесь важнее тупой проверки подстрок. Иначе префикс
  // «Bad request: », который провайдер-слой добавляет ЛЮБОМУ 400
  // (`providers/openai.ts:_handleErrors`), гасил ретрай даже там, где отказ
  // серверный: сабагент/ход умирал без повтора, теряя накопленную работу.
  if (errorType === 'server_error') return true;
  // Тело «Internal Server Error» без переданного типа (вызывающий не посчитал
  // errorType) — тоже серверный сбой: ретрай помогает.
  if (lower.includes('internal server error')) return true;
  return !UNRECOVERABLE_PATTERNS.some((p) => lower.includes(p));
}
