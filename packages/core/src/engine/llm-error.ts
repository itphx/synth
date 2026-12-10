/**
 * Общая классификация ошибок LLM-провайдеров.
 *
 * Вынесено из ChatOrchestrator (_classifyError / _isRecoverable), чтобы
 * retry-цикл саб-агента (task.ts / task-resume.ts) использовал ту же
 * таксономию, что и QueueProcessor основной сессии:
 *   recoverable   — network_error, timeout, rate_limit, server_error,
 *                   empty_completion, access_denied, unknown
 *   unrecoverable — auth_error, remote_auth_expired, model_not_found,
 *                   context_length, provider_not_found, no_user_query,
 *                   quota_exceeded, output_limit
 *
 * `access_denied` (HTTP 403) отделён от `auth_error` (аддендум ADR-041,
 * 2026-12-02): у агрегаторов и free-tier 403 — «нет доступа к конкретной
 * модели / регион / временный бан», а не неверный ключ, поэтому повтор
 * (в т.ч. автоматический) осмыслен.
 *
 * Серверные сбои шлюза/CDN (`502`, `503`, `504`, `bad gateway`,
 * `gateway timeout`) — все `server_error`: отказ на стороне апстрима, повтор
 * осмыслен (см. `classifyLlmError`).
 */
import { ContextLengthExceededError, ProviderBusyError, RemoteAuthExpiredError } from '../providers/exceptions.js';
import { RemoteError } from '../remote/types.js';

/**
 * Классификация ошибки провайдера по тексту. Совпадает с
 * ChatOrchestrator._classifyError (оркестратор делегирует сюда).
 */
export function classifyLlmError(errMsg: string): string {
  const lower = errMsg.toLowerCase();
  // Планировщик обращений к провайдерам (п9): ожидание слота в очереди не
  // уложилось в `llm.queueWaitTimeoutMs`. Это перегрузка, а не отказ запроса —
  // повтор осмыслен (проверка стоит ДО rate_limit: в тексте есть «limit»).
  if (lower.includes('provider_busy') || (lower.includes('busy') && lower.includes('provider'))) {
    return 'provider_busy';
  }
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
  // Квота/биллинг провайдера (ADR-150): исчерпан лимит тарифа — повтор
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
  // 403 ≠ плохой ключ (аддендум ADR-041, 2026-12-02): `403 Forbidden` у
  // агрегаторов/free-tier означает закрытый доступ к **модели** (тариф, регион,
  // временный бан), а не неверный ключ — повтор осмыслен. Проверка стоит ДО
  // auth-ветки: иначе подстрока `403` уводила ошибку в терминальный
  // `auth_error`, и ход умирал без единой попытки.
  if (
    /\b403\b/.test(lower)
    || lower.includes('forbidden')
    || lower.includes('access denied')
    || lower.includes('permission denied')
  ) {
    return 'access_denied';
  }
  // Auth-ветка — только ключ/сессия провайдера: терминально (повтор даст тот же
  // отказ, пока человек не поправит ключ). `401` — по границе слова (как `504`),
  // подстрока `auth` остаётся для legacy-текстов.
  if (
    /\b401\b/.test(lower)
    || lower.includes('invalid api key')
    || lower.includes('incorrect api key')
    || lower.includes('unauthorized')
    || lower.includes('authentication')
    || lower.includes('auth')
  ) {
    return 'auth_error';
  }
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
  // (ADR-150). Тип невосстановим **по списку типов**, а не по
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
/** Нижняя граница числа попыток ретрая (0 — без ретраев, терминально с первого сбоя). */
export const LLM_MAX_ATTEMPTS_MIN = 0;
/** Верхняя граница числа попыток ретрая (потолок опечатки: 10). */
export const LLM_MAX_ATTEMPTS_MAX = 10;
/** Backoff между попытками, мс (index = попытка - 1). */
export const LLM_RETRY_DELAYS_MS = [5000, 15000, 30000];

/**
 * Кламп числа попыток ретрая в 0..10 (пакет «индивидуальные параметры
 * провайдера»). Не целое/не конечное → дефолт `LLM_MAX_ATTEMPTS` (3): границы
 * отсекает API на записи провайдера (`parseRetryInput`), здесь — страховка
 * рантайма (конфиг/запись могли быть правлены мимо API). 0 — валидное значение
 * «без ретраев» (терминальный отказ с первого сбоя), а не «минимум одна
 * попытка»: `Math.max(1, …)` в циклах саб-агента заменён на этот кламп.
 */
export function clampMaxAttempts(value: number): number {
  if (!Number.isFinite(value) || !Number.isInteger(value)) return LLM_MAX_ATTEMPTS;
  return Math.max(LLM_MAX_ATTEMPTS_MIN, Math.min(LLM_MAX_ATTEMPTS_MAX, value));
}

/** Потолок одной паузы между попытками LLM-вызова. */
export const LLM_RETRY_MAX_DELAY_MS = 120_000;
/** Эскалация для rate_limit: 5 → 15 → 45 → 120 (с) — 429 требует нарастающих пауз. */
export const RATE_LIMIT_RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000];

export interface RetryDelayOptions {
  /** Номер упавшей попытки (1-based). */
  attempt: number;
  /** Классификация ошибки (`classifyLlmError`/`classifyLlmErrorFor`). */
  errorType?: string;
  /** Значение из заголовка `Retry-After` провайдера, мс — приоритетнее лестницы. */
  retryAfterMs?: number;
  /** Базовая лестница (override из настроек саб-агента), по умолчанию `LLM_RETRY_DELAYS_MS`. */
  baseDelaysMs?: number[];
  maxDelayMs?: number;
  /** jitter ±25 % (по умолчанию включён; тесты передают `false`). */
  jitter?: boolean;
  random?: () => number;
}

/**
 * Пауза перед повторной попыткой LLM-вызова — **единая политика** для
 * QueueProcessor основной сессии и retry-цикла саб-агента (`task/run-cycle.ts`).
 *
 * Приоритет (жалоба из эксплуатации: free-tier провайдер отдаёт 429, а жёсткая
 * лестница `[5s, 15s, 30s]` возвращала повтор в тот же лимит, и саб-агенты
 * падали за 3 попытки):
 *   1. `retryAfterMs` (заголовок `Retry-After`) — пауза ровно как просит
 *      провайдер, обрезанная потолком. Jitter **не** применяется: значение
 *      провайдера точное, «размазывать» его нельзя;
 *   2. `errorType === 'rate_limit'` — нарастающая эскалация
 *      `RATE_LIMIT_RETRY_DELAYS_MS` (последняя пауза повторяется);
 *   3. иначе — `baseDelaysMs` (по умолчанию `LLM_RETRY_DELAYS_MS`), последняя
 *      пауза повторяется.
 *
 * Jitter ±25 % (`delay * (1 + (random() - 0.5) / 2)`) разводит одновременные
 * ретраи нескольких сессий/саб-агентов: без него они бьют в лимит синхронно.
 * Результат ограничен `[0, maxDelayMs]` и округлён до целых миллисекунд.
 */
export function retryDelayMs(opts: RetryDelayOptions): number {
  const cap = typeof opts.maxDelayMs === 'number' && Number.isFinite(opts.maxDelayMs)
    ? Math.max(0, opts.maxDelayMs)
    : LLM_RETRY_MAX_DELAY_MS;

  // 1. Провайдер назвал момент снятия лимита — он точнее любой лестницы.
  const retryAfterMs = opts.retryAfterMs;
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.round(Math.min(retryAfterMs, cap));
  }

  // 2/3. Лестница пауз: для 429 — эскалация, для остальных — базовая.
  const ladder = opts.errorType === 'rate_limit'
    ? RATE_LIMIT_RETRY_DELAYS_MS
    : (opts.baseDelaysMs && opts.baseDelaysMs.length > 0 ? opts.baseDelaysMs : LLM_RETRY_DELAYS_MS);
  // `attempt` 1-based; попытки за длиной лестницы получают её последнюю паузу.
  const index = Math.max(0, Math.min(normalizeAttempt(opts.attempt) - 1, ladder.length - 1));
  const base = Math.min(Math.max(ladder[index] ?? 0, 0), cap);

  if (opts.jitter === false) return Math.round(base);
  const random = opts.random ?? Math.random;
  const jittered = base * (1 + (random() - 0.5) / 2);
  return Math.round(Math.min(Math.max(jittered, 0), cap));
}

/** Номер попытки: мусор/дробное/отрицательное значение сводим к 1-based границам. */
function normalizeAttempt(attempt: number): number {
  if (!Number.isFinite(attempt)) return 1;
  return Math.max(1, Math.trunc(attempt));
}

/**
 * `Retry-After` из объекта ошибки (секунды → мс): `RateLimitError` (провайдер
 * кладёт туда значение из заголовка, см. `providers/retry-after.ts`) либо любой
 * объект с числовым `retryAfter`. Безопасно для `unknown`: мусор и отсутствие
 * поля дают `undefined`, исключений не бросает.
 */
export function retryAfterMsFromError(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  try {
    const seconds = (err as { retryAfter?: unknown }).retryAfter;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.round(seconds * 1000);
  } catch {
    return undefined;
  }
}

/**
 * Порог одинаковых tool-вызовов подряд (doom loop) — единый для оркестратора
 * (`_processMessage`) и саб-агента (`task.ts`): на N-м повторе повторный вызов
 * не исполняется, а в историю уходит сообщение `tool.doom_loop`.
 */
export const MAX_DOOM_LOOP_COUNT = 3;

/**
 * Режим защиты от зацикливания (`llm.doomLoop.mode`, config.yaml/env —
 * `SYNTH_LLM_DOOM_LOOP_MODE`).
 *
 * - `soft` (дефолт) — повторный вызов не исполняется, в историю уходит
 *   сообщение `tool.doom_loop`, прогон продолжается (историческое поведение);
 * - `hard` — прогон **останавливается** с причиной `internal` (она `resumable` в
 *   таблице причин остановки: пользователь продолжает «Продолжить»/resume).
 *
 * Значение читается в двух точках — `engine/orchestrator.ts` (основная сессия) и
 * `engine/tools/task/run-cycle.ts` (цикл саб-агента) — и приходит туда из
 * композиционного корня (`server/app/deps.ts`: `config.llm.doomLoop.mode`).
 */
export type DoomLoopMode = 'soft' | 'hard';

/** Дефолтный режим doom-loop: `soft` — поведение без явной настройки не меняется. */
export const DEFAULT_DOOM_LOOP_MODE: DoomLoopMode = 'soft';

/**
 * Текст терминальной остановки по doom-loop (машинный, без локализации): он
 * уходит и в durable-запись причины остановки (`reason: 'internal'`), и в
 * `task_result` родителю — одна и та же формулировка в обоих местах.
 */
export function doomLoopStopText(count: number): string {
  return `doom loop: ${count} одинаковых вызовов подряд`;
}

/**
 * Терминальная остановка прогона защитой от зацикливания (**hard**-режим).
 *
 * Бросается из цикла хода в точке, где мягкий режим ограничился бы
 * `tool.doom_loop`-сообщением: парный tool-результат к этому моменту уже
 * записан (контракт провайдера «на каждый `tool_call` — `tool`-результат» не
 * рвётся), а ход завершается штатной обработкой ошибки:
 * `reason: 'internal'` + `metadata.doom_loop`, кнопка «Продолжить» у человека.
 */
export class DoomLoopStopError extends Error {
  constructor(
    /** Имя инструмента, чей повтор исчерпал порог. */
    readonly tool: string,
    /** Сколько раз подряд вызван один и тот же инструмент с теми же аргументами. */
    readonly count: number,
  ) {
    super(doomLoopStopText(count));
    this.name = 'DoomLoopStopError';
  }
}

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
 *   5. `errorType === 'access_denied'` (403) либо текст с признаками 403 без
 *      маркеров ключа — ВОССТАНОВИМА (отказ в доступе к модели транзиентен,
 *      см. аддендум ADR-041 2026-12-02).
 *   6. Иначе — по подстрокам UNRECOVERABLE_PATTERNS в
 *      `errMsg ?? error.message ?? String(error)`.
 */
export function isLlmErrorRecoverable(error: unknown, errMsg?: string, errorType?: string): boolean {
  if (error instanceof ContextLengthExceededError) return false;
  // Планировщик обращений к провайдерам: `provider_busy` — перегрузка, повтор
  // осмыслен (ADR-041). Явная проверка по классу и по типу — чтобы тело ошибки
  // с посторонними словами не погасило ретрай.
  if (error instanceof ProviderBusyError) return true;
  if (errorType === 'provider_busy') return true;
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
  // 403 (`access_denied`) — не терминальный отказ ключа, а закрытый доступ к
  // модели/региону: ядро ретраит его с бэкоффом (как транзиентный сбой).
  // Явная проверка — защита от подстрочных паттернов: тело 403-ответа может
  // содержать `bad request`/`unauthorized`, и они срезали бы повтор.
  if (errorType === 'access_denied') return true;
  const raw = errMsg ?? (error instanceof Error ? error.message : String(error));
  const lower = raw.toLowerCase();
  // Текстовый путь без переданного типа: тот же вывод по признакам 403 — но
  // только если текст не несёт маркеров именно КЛЮЧА (`auth_error` не
  // ослабляем). Приоритет тот же, что в `classifyLlmError`: 403 раньше auth.
  if (
    (
      /\b403\b/.test(lower)
      || lower.includes('forbidden')
      || lower.includes('access denied')
      || lower.includes('permission denied')
    )
    && !/\b401\b/.test(lower)
    && !lower.includes('unauthorized')
    && !lower.includes('invalid api key')
    && !lower.includes('incorrect api key')
  ) {
    return true;
  }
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
