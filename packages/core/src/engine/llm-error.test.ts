import { describe, it, expect } from 'vitest';
import {
  clampMaxAttempts,
  classifyLlmError,
  classifyLlmErrorFor,
  isLlmErrorRecoverable,
  LLM_MAX_ATTEMPTS,
  LLM_MAX_ATTEMPTS_MAX,
  LLM_MAX_ATTEMPTS_MIN,
  LLM_RETRY_DELAYS_MS,
  LLM_RETRY_MAX_DELAY_MS,
  RATE_LIMIT_RETRY_DELAYS_MS,
  retryAfterMsFromError,
  retryDelayMs,
} from './llm-error.js';
import { ContextLengthExceededError, RateLimitError, RemoteAuthExpiredError } from '../providers/exceptions.js';
import { RemoteError } from '../remote/types.js';
import { t as sm } from './system-messages.js';

describe('classifyLlmError — единая таксономия типов', () => {
  it('классифицирует recoverable-ошибки', () => {
    expect(classifyLlmError('rate limit exceeded')).toBe('rate_limit');
    expect(classifyLlmError('429 Too Many Requests')).toBe('rate_limit');
    expect(classifyLlmError('timeout')).toBe('timeout');
    expect(classifyLlmError('fetch failed: ECONNREFUSED')).toBe('network_error');
    expect(classifyLlmError('502 Bad Gateway')).toBe('server_error');
    expect(classifyLlmError('503 Service Unavailable')).toBe('server_error');
  });

  it('504 — серверный сбой шлюза/CDN, а не таймаут нашего ожидания', () => {
    // Реальный ответ MiniMax через CDN Akamai: HTTP 504 и HTML-страница в теле.
    // До фикса таксономии этот текст давал `unknown`, а `HTTP 504 Gateway
    // Timeout` — `timeout` (подстрока `timeout`). Оба — `server_error`:
    // апстрим (модель) не ответил вовремя, повтор осмыслен.
    const akamai = 'Anthropic API error 504: <HTML><HEAD><TITLE>Error</TITLE></HEAD><BODY>An error '
      + 'occurred while processing your request.<p> Reference #&#32;&#35;98&#46;45911102</BODY></HTML>';
    expect(classifyLlmError(akamai)).toBe('server_error');
    expect(classifyLlmError('HTTP 504 Gateway Timeout')).toBe('server_error');
    expect(classifyLlmError('504 Gateway Time-out')).toBe('server_error');
    expect(classifyLlmError('upstream: gateway timeout')).toBe('server_error');

    // Политика ретраев не поменялась: 504 восстановим (как и раньше — через
    // `unknown`, теперь — осмысленно).
    expect(isLlmErrorRecoverable(new Error(akamai), akamai, 'server_error')).toBe(true);
    expect(isLlmErrorRecoverable(new Error('HTTP 504 Gateway Timeout'), 'HTTP 504 Gateway Timeout')).toBe(true);
  });

  it('регресс: 502/503/429/network остаются прежними типами', () => {
    expect(classifyLlmError('502 Bad Gateway')).toBe('server_error');
    expect(classifyLlmError('503 Service Unavailable')).toBe('server_error');
    expect(classifyLlmError('429 Too Many Requests')).toBe('rate_limit');
    expect(classifyLlmError('fetch failed: ECONNREFUSED')).toBe('network_error');
    // Настоящий таймаут ожидания не стал `server_error`.
    expect(classifyLlmError('request timed out')).toBe('timeout');
  });

  it('504 распознаётся по границе слова, а не подстрокой в числе', () => {
    // Число с цифрами `504` внутри — не серверный сбой шлюза.
    expect(classifyLlmError('used 1504321 tokens')).toBe('unknown');
  });

  it('классифицирует unrecoverable-ошибки', () => {
    expect(classifyLlmError('401 Unauthorized')).toBe('auth_error');
    expect(classifyLlmError('model not found')).toBe('model_not_found');
    expect(classifyLlmError('context length exceeded')).toBe('context_length');
    expect(classifyLlmError('неизвестное')).toBe('unknown');
  });

  /**
   * Аддендум ADR-041 (2026-12-02): `403` — не неверный ключ.
   *
   * У агрегаторов и free-tier 403 означает «нет доступа к конкретной модели /
   * регион / временный бан» — повтор (в тч автоматический) осмыслен. Раньше
   * подстрока `403` уводила ошибку в терминальный `auth_error`, и ход умирал без
   * единой попытки.
   */
  it('403 Forbidden → access_denied (не auth_error)', () => {
    expect(classifyLlmError('OpenAI API error 403: 403 Forbidden')).toBe('access_denied');
    expect(classifyLlmError('403 Forbidden')).toBe('access_denied');
    expect(classifyLlmError('Forbidden')).toBe('access_denied');
    expect(classifyLlmError('permission denied')).toBe('access_denied');
    expect(classifyLlmError('Access denied for this model')).toBe('access_denied');
    // Главное утверждение регресса: это **не** `auth_error`.
    expect(classifyLlmError('OpenAI API error 403: 403 Forbidden')).not.toBe('auth_error');
  });

  it('401/ключ остаются auth_error (403 отделён, auth не ослаблен)', () => {
    expect(classifyLlmError('401 Unauthorized')).toBe('auth_error');
    expect(classifyLlmError('invalid api key')).toBe('auth_error');
    expect(classifyLlmError('Incorrect API key provided')).toBe('auth_error');
    expect(classifyLlmError('Unauthorized')).toBe('auth_error');
    expect(classifyLlmError('HTTP 401')).toBe('auth_error');
    // Legacy-текст гибрида (ДО i18n-ключа `router.remote_auth_expired`).
    expect(classifyLlmError(sm('router.remote_auth_expired'))).toBe('auth_error');
  });

  it('access_denied восстановим (ядро ретраит), auth_error — нет', () => {
    const forbidden = 'OpenAI API error 403: 403 Forbidden';
    const type = classifyLlmError(forbidden);
    expect(type).toBe('access_denied');
    expect(isLlmErrorRecoverable(new Error(forbidden), forbidden, type)).toBe(true);
    // Тип решает и без текста (защита от паттернов `bad request`/`unauthorized`
    // в теле 403-ответа).
    expect(isLlmErrorRecoverable(new Error('argle bargle'), 'argle bargle', 'access_denied')).toBe(true);
    // Текстовый путь без типа: признаки 403 тоже восстановимы.
    expect(isLlmErrorRecoverable(new Error('403 Forbidden: bad request'))).toBe(true);
    expect(isLlmErrorRecoverable(new Error('permission denied'))).toBe(true);
    expect(isLlmErrorRecoverable(new Error('permission denied: bad request'))).toBe(true);
    // Ключ — по-прежнему терминален (в тч когда 403 упоминается рядом).
    expect(isLlmErrorRecoverable(new Error('401 Unauthorized'))).toBe(false);
    expect(isLlmErrorRecoverable(new Error('invalid api key'))).toBe(false);
    expect(isLlmErrorRecoverable(new Error('403 on 401 Unauthorized'))).toBe(false);
    expect(isLlmErrorRecoverable(new Error('x'), 'x', 'auth_error')).toBe(false);
  });

  it('распознаёт потерю исходного запроса в tool-цепочке (no_user_query)', () => {
    expect(
      classifyLlmError('Bad request: {"detail":"no user query found in messages"}'),
    ).toBe('no_user_query');
    expect(
      classifyLlmError('Ollama bad request: {"detail":"no user query found in messages"}'),
    ).toBe('no_user_query');
    // регистронезависимо
    expect(classifyLlmError('NO USER QUERY FOUND IN MESSAGES')).toBe('no_user_query');
  });

  it('400 с телом «Internal Server Error» — серверный сбой (server_error)', () => {
    // Шлюз (LiteLLM-совместимый) отдаёт 400 с «Internal Server Error» — падение
    // апстрима, а не некорректный запрос. Реальный текст из прод-инстанса:
    expect(
      classifyLlmError(
        'Bad request: {"detail":"Internal Server Error (request_id: 52993302-6b57-4e69-983e-244315f0ca3d)"}',
      ),
    ).toBe('server_error');
    expect(classifyLlmError('Internal Server Error')).toBe('server_error');
  });

  it('«Internal Server Error» не перебивает более специфичные типы', () => {
    expect(
      classifyLlmError('Bad request: {"detail":"Internal Server Error (request_id: x)"} 401'),
    ).toBe('auth_error');
    expect(
      classifyLlmError('context length exceeded (Internal Server Error)'),
    ).toBe('context_length');
  });
});

describe('classifyLlmError — квота провайдера (ADR-150)', () => {
  it('признаки квоты/биллинга → quota_exceeded', () => {
    expect(classifyLlmError('insufficient_quota')).toBe('quota_exceeded');
    expect(classifyLlmError('You exceeded your current quota')).toBe('quota_exceeded');
    expect(classifyLlmError('Quota exceeded for this account')).toBe('quota_exceeded');
    expect(classifyLlmError('Billing issue — check your plan')).toBe('quota_exceeded');
  });

  it('квота невосстановима — без бесполезных ретраев', () => {
    const msg = 'insufficient_quota';
    const type = classifyLlmError(msg);
    expect(type).toBe('quota_exceeded');
    // Невосстановимость — по ТИПУ (UNRECOVERABLE_TYPES), а не по подстрочной
    // проверке: текст ошибки у провайдеров разный.
    expect(isLlmErrorRecoverable(new Error(msg), msg, type)).toBe(false);
  });

  it('rate limit остаётся rate_limit (квота не съедает соседний тип)', () => {
    expect(classifyLlmError('rate limit exceeded')).toBe('rate_limit');
    expect(classifyLlmError('429 Too Many Requests')).toBe('rate_limit');
  });
});

describe('isLlmErrorRecoverable — серверный сбой в 400-обёртке', () => {
  const gateway400 =
    'Bad request: {"detail":"Internal Server Error (request_id: 52993302-6b57-4e69-983e-244315f0ca3d)"}';

  it('восстановим: провайдер-слой добавляет «Bad request: » ЛЮБОМУ 400', () => {
    const type = classifyLlmError(gateway400);
    expect(type).toBe('server_error');
    expect(isLlmErrorRecoverable(new Error(gateway400), gateway400, type)).toBe(true);
  });

  it('восстановим и без переданного errorType (по телу)', () => {
    expect(isLlmErrorRecoverable(new Error(gateway400), gateway400)).toBe(true);
  });

  it('настоящий клиентский 400 остаётся невосстановимым', () => {
    const bad = 'Bad request: {"detail":"invalid schema for tool call"}';
    const type = classifyLlmError(bad);
    expect(type).toBe('unknown');
    expect(isLlmErrorRecoverable(new Error(bad), bad, type)).toBe(false);
  });

  it('no_user_query (потеря user-реплики) остаётся невосстановимым', () => {
    const bad = 'Bad request: {"detail":"no user query found in messages"}';
    const type = classifyLlmError(bad);
    expect(type).toBe('no_user_query');
    expect(isLlmErrorRecoverable(new Error(bad), bad, type)).toBe(false);
  });

  it('auth_error остаётся невосстановимым даже при упоминании internal server error', () => {
    const bad = 'Bad request: {"detail":"Internal Server Error"} 401 Unauthorized';
    const type = classifyLlmError(bad);
    expect(type).toBe('auth_error');
    expect(isLlmErrorRecoverable(new Error(bad), bad, type)).toBe(false);
  });
});

describe('router.remote_auth_expired — истёкшая сессия гибрида', () => {
  const msg = sm('router.remote_auth_expired');

  it('по тексту — legacy auth_error (старые/текстовые пути)', () => {
    expect(classifyLlmError(msg)).toBe('auth_error');
  });

  it('невосстановимая (без 3 бесполезных ретраев)', () => {
    expect(isLlmErrorRecoverable(new Error(msg), msg)).toBe(false);
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'auth_error')).toBe(false);
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'remote_auth_expired')).toBe(false);
    expect(isLlmErrorRecoverable(new RemoteAuthExpiredError())).toBe(false);
  });
});

describe('classifyLlmErrorFor — типизированные remote-ошибки гибрида', () => {
  it('RemoteError(OFFLINE) → network_error (recoverable)', () => {
    const err = new RemoteError('Сервер авторизации недоступен: fetch failed', 'OFFLINE');
    expect(classifyLlmErrorFor(err)).toBe('network_error');
    expect(isLlmErrorRecoverable(err)).toBe(true);
  });

  it('RemoteError(AUTH/UNAUTHORIZED) → remote_auth_expired (терминально)', () => {
    expect(classifyLlmErrorFor(new RemoteError('Не удалось обновить токен', 'AUTH'))).toBe('remote_auth_expired');
    expect(classifyLlmErrorFor(new RemoteError('401', 'UNAUTHORIZED'))).toBe('remote_auth_expired');
    expect(isLlmErrorRecoverable(new RemoteError('x', 'AUTH'))).toBe(false);
    expect(isLlmErrorRecoverable(new RemoteError('x', 'UNAUTHORIZED'))).toBe(false);
  });

  it('RemoteAuthExpiredError → remote_auth_expired (даже если текст локализован)', () => {
    expect(classifyLlmErrorFor(new RemoteAuthExpiredError())).toBe('remote_auth_expired');
  });

  it('русский текст ошибки гибрида: classify + errorType → без ретраев', () => {
    // Русская формулировка не содержит английских auth-паттернов — именно
    // `errorType` из `classifyLlmErrorFor` делает ошибку невосстановимой.
    const expired = new RemoteAuthExpiredError('Сессия на сервере истекла — войдите в гибрид заново');
    const expiredType = classifyLlmErrorFor(expired);
    expect(expiredType).toBe('remote_auth_expired');
    expect(isLlmErrorRecoverable(expired, expired.message, expiredType)).toBe(false);

    const auth = new RemoteError('Не удалось обновить токен: refresh token недействителен', 'AUTH');
    const authType = classifyLlmErrorFor(auth);
    expect(authType).toBe('remote_auth_expired');
    expect(isLlmErrorRecoverable(auth, auth.message, authType)).toBe(false);
  });

  it('прочие ошибки — по тексту через classifyLlmError', () => {
    expect(classifyLlmErrorFor(new Error('429 Too Many Requests'))).toBe('rate_limit');
    expect(classifyLlmErrorFor('fetch failed: ECONNREFUSED')).toBe('network_error');
  });
});

describe('isLlmErrorRecoverable — объединённый набор паттернов', () => {
  // Представительные строки из бывшего списка llm-error.ts (auth/model/key).
  it.each([
    'model not found',
    'model_not_found',
    'model does not exist',
    'invalid model selected',
    'unknown model',
    'invalid api key',
    'incorrect api key',
    'HTTP 401',
    'authentication required',
    'unauthorized',
  ])('паттерн llm-error.ts: %s → unrecoverable (false)', (msg) => {
    expect(isLlmErrorRecoverable(new Error(msg))).toBe(false);
  });

  // Представительные строки из бывшего списка queue/processor.ts._isRecoverable
  // (валидация/десериализация/type).
  it.each([
    'missing field: name',
    'failed to deserialize',
    'invalid type: expected string',
    'unknown field',
    'bad request',
    'validation error',
    'err_invalid_arg_type',
    'cannot read properties of undefined',
    'x is not a function',
    'y is not defined',
  ])('паттерн processor.ts: %s → unrecoverable (false)', (msg) => {
    expect(isLlmErrorRecoverable(undefined, msg)).toBe(false);
  });

  // Потеря исходного запроса в tool-цепочке не ретраится ни по тексту, ни по типу.
  it.each([
    'Bad request: {"detail":"no user query found in messages"}',
    'Ollama bad request: {"detail":"no user query found in messages"}',
  ])('no_user_query по тексту: %s → unrecoverable (false)', (msg) => {
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'no_user_query')).toBe(false);
  });

  // ADR-117: стрим без `finish_reason` — incomplete-stream, повтор не помогает.
  it.each([
    'Провайдер закрыл стрим без finish_reason (model=gpt-4o)',
    'OpenAI Chat stream ended without finish_reason',
  ])('отсутствие finish_reason: %s → unrecoverable (false)', (msg) => {
    expect(isLlmErrorRecoverable(new Error(msg), msg)).toBe(false);
  });

  // Recoverable-строки должны остаться восполняемыми.
  it.each([
    'fetch failed: ECONNREFUSED',
    '503 Service Unavailable',
    'rate limit exceeded',
    'AbortError: This operation was aborted',
    'request timed out',
    'connection reset',
    'неизвестная ошибка',
  ])('recoverable-строка: %s → true', (msg) => {
    expect(isLlmErrorRecoverable(new Error(msg), msg)).toBe(true);
  });

  it('использует error.message при отсутствии errMsg', () => {
    expect(isLlmErrorRecoverable(new Error('invalid api key'))).toBe(false);
    expect(isLlmErrorRecoverable(new Error('fetch failed'))).toBe(true);
  });

  it('использует String(error) для не-Error значений', () => {
    expect(isLlmErrorRecoverable('401 Unauthorized')).toBe(false);
    expect(isLlmErrorRecoverable('timeout')).toBe(true);
  });
});

describe('isLlmErrorRecoverable — приоритет errorType', () => {
  // errorType из UNRECOVERABLE_TYPES -> false, даже если текст их не содержит.
  it.each(['context_length', 'auth_error', 'remote_auth_expired', 'model_not_found', 'provider_not_found', 'validation', 'no_user_query', 'quota_exceeded'])(
    'errorType=%s → false даже без совпадения по тексту',
    (type) => {
      expect(isLlmErrorRecoverable(new Error('argle bargle'), 'argle bargle', type)).toBe(false);
    },
  );

  // recoverable-типы в errorType → true (текст не содержит паттернов).
  it.each(['timeout', 'network_error', 'rate_limit', 'server_error', 'unknown', 'access_denied'])(
    'errorType=%s → true',
    (type) => {
      expect(isLlmErrorRecoverable(new Error('argle bargle'), 'argle bargle', type)).toBe(true);
    },
  );

  it('errorType=context_length побеждает даже при recoverable-тексте', () => {
    expect(isLlmErrorRecoverable(new Error('fetch failed'), 'fetch failed', 'context_length')).toBe(false);
  });
});

describe('isLlmErrorRecoverable — ContextLengthExceededError', () => {
  it('возвращает false по классу ошибки (не по тексту)', () => {
    // Текст «too long» НЕ входит в UNRECOVERABLE_PATTERNS — решает именно класс.
    expect(isLlmErrorRecoverable(new ContextLengthExceededError('too long'))).toBe(false);
    expect(isLlmErrorRecoverable(new ContextLengthExceededError('Контекстное окно превышено'))).toBe(false);
  });
});

describe('isLlmErrorRecoverable — ошибка шаблона сжатия', () => {
  // Компактизация: модель вернула ответ не по шаблону. Повтор того же вызова
  // не помогает — ошибка терминальная (`validation` в UNRECOVERABLE_TYPES),
  // иначе QueueProcessor ретраит служебное сообщение суммаризации, пока
  // очередь не встанет.
  const msg = 'Compression response does not match the required template';

  it('errorType=validation → невосстановимая (canRetry=false)', () => {
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'validation')).toBe(false);
  });

  it('без errorType текст не распознаётся как паттерн (нужен явный тип)', () => {
    // Фиксирует зависимость от errorType: классификатор по тексту молчит.
    expect(isLlmErrorRecoverable(new Error(msg), msg)).toBe(true);
  });
});

describe('isLlmErrorRecoverable — обрезка ответа сжатия (output_limit)', () => {
  // Ответ остался обрезанным лимитом вывода даже после shorten-повтора: повтор
  // того же запроса бессмыслен (он уже был сделан с изменённой подсказкой), а
  // бюджет `max_tokens` от повтора не вырастет — тип терминальный.
  const msg = sm('context.compression_output_limit');

  it('errorType=output_limit → невосстановимый (canRetry=false)', () => {
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'output_limit')).toBe(false);
  });

  it('отличается от validation: причина — бюджет вывода, а не формат', () => {
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'output_limit')).toBe(false);
    expect(isLlmErrorRecoverable(new Error(msg), msg, 'validation')).toBe(false);
  });
});

describe('clampMaxAttempts (пакет «индивидуальные параметры провайдера»)', () => {
  it('границы 0..10: 0 — валиден («без ретраев»), 10 — потолок', () => {
    expect(clampMaxAttempts(0)).toBe(0);
    expect(clampMaxAttempts(LLM_MAX_ATTEMPTS_MIN)).toBe(0);
    expect(clampMaxAttempts(LLM_MAX_ATTEMPTS_MAX)).toBe(10);
    expect(clampMaxAttempts(10)).toBe(10);
  });

  it('клампит опечатки мимо API: 999 → 10, -3 → 0 (не «минимум одна попытка»)', () => {
    expect(clampMaxAttempts(999)).toBe(10);
    expect(clampMaxAttempts(-3)).toBe(0);
    expect(clampMaxAttempts(-1)).toBe(0);
    expect(clampMaxAttempts(11)).toBe(10);
  });

  it('не целое/не конечное → дефолт LLM_MAX_ATTEMPTS (3), не 0 и не 1', () => {
    expect(clampMaxAttempts(1.5)).toBe(LLM_MAX_ATTEMPTS);
    expect(clampMaxAttempts(Number.NaN)).toBe(LLM_MAX_ATTEMPTS);
    expect(clampMaxAttempts(Number.POSITIVE_INFINITY)).toBe(LLM_MAX_ATTEMPTS);
    expect(clampMaxAttempts('3' as unknown as number)).toBe(LLM_MAX_ATTEMPTS);
  });
});

describe('Политика ретрая — единые константы', () => {
  it('LLM_MAX_ATTEMPTS = 3', () => {
    expect(LLM_MAX_ATTEMPTS).toBe(3);
  });

  it('LLM_RETRY_DELAYS_MS = [5000, 15000, 30000]', () => {
    expect(LLM_RETRY_DELAYS_MS).toEqual([5000, 15000, 30000]);
  });

  it('эскалация rate_limit — 5 → 15 → 45 → 120 с, потолок 120 с', () => {
    expect(RATE_LIMIT_RETRY_DELAYS_MS).toEqual([5000, 15000, 45000, 120000]);
    expect(LLM_RETRY_MAX_DELAY_MS).toBe(120_000);
  });
});

/**
 * Политика пауз повтора (`retryDelayMs`): `Retry-After` провайдера приоритетнее
 * лестницы, для 429 — нарастающая эскалация, остальное — базовая лестница;
 * jitter ±25 % разводит одновременные ретраи.
 */
describe('retryDelayMs — одна политика пауз', () => {
  it('Retry-After приоритетнее лестницы и не джиттерится', () => {
    // Значение провайдера — точное: даже крайние значения `random` его не двигают.
    const base = { attempt: 1, errorType: 'rate_limit', retryAfterMs: 30_000 };
    expect(retryDelayMs({ ...base, random: () => 0 })).toBe(30_000);
    expect(retryDelayMs({ ...base, random: () => 0.5 })).toBe(30_000);
    expect(retryDelayMs({ ...base, random: () => 0.999 })).toBe(30_000);
    expect(retryDelayMs({ ...base, jitter: false })).toBe(30_000);
    // Приоритет — над базовой лестницей и над эскалацией rate_limit.
    expect(retryDelayMs({ attempt: 3, retryAfterMs: 42_000, jitter: false })).toBe(42_000);
    expect(retryDelayMs({ attempt: 3, baseDelaysMs: [100, 200], retryAfterMs: 42_000, jitter: false })).toBe(42_000);
  });

  it('Retry-After обрезается потолком паузы', () => {
    expect(retryDelayMs({ attempt: 1, retryAfterMs: 10 * 60_000 })).toBe(LLM_RETRY_MAX_DELAY_MS);
    expect(retryDelayMs({ attempt: 1, retryAfterMs: 10 * 60_000, maxDelayMs: 20_000 })).toBe(20_000);
  });

  it('мусорный/нулевой Retry-After не используется — работает лестница', () => {
    expect(retryDelayMs({ attempt: 1, errorType: 'rate_limit', retryAfterMs: 0, jitter: false })).toBe(5_000);
    expect(retryDelayMs({ attempt: 1, retryAfterMs: -5, jitter: false })).toBe(5_000);
    expect(retryDelayMs({ attempt: 1, retryAfterMs: Number.NaN, jitter: false })).toBe(5_000);
  });

  it('rate_limit: эскалация 5 → 15 → 45 → 120 с, последняя пауза повторяется', () => {
    const ladder = [1, 2, 3, 4, 5, 10].map((attempt) => retryDelayMs({ attempt, errorType: 'rate_limit', jitter: false }));
    expect(ladder).toEqual([5_000, 15_000, 45_000, 120_000, 120_000, 120_000]);
  });

  it('rate_limit игнорирует базовую лестницу (429 не лечится жёсткими паузами)', () => {
    expect(retryDelayMs({ attempt: 1, errorType: 'rate_limit', baseDelaysMs: [10, 20], jitter: false })).toBe(5_000);
  });

  it('прочие типы — базовая лестница LLM_RETRY_DELAYS_MS, последняя пауза повторяется', () => {
    const delays = [1, 2, 3, 4].map((attempt) => retryDelayMs({ attempt, errorType: 'timeout', jitter: false }));
    expect(delays).toEqual([5_000, 15_000, 30_000, 30_000]);
    // Без errorType — поведение то же (type неизвестен).
    expect(retryDelayMs({ attempt: 2, jitter: false })).toBe(15_000);
  });

  it('baseDelaysMs — override из настроек саб-агента (обратная совместимость)', () => {
    expect(retryDelayMs({ attempt: 1, errorType: 'network_error', baseDelaysMs: [10, 20], jitter: false })).toBe(10);
    expect(retryDelayMs({ attempt: 5, errorType: 'network_error', baseDelaysMs: [10, 20], jitter: false })).toBe(20);
  });

  it('cap действует на лестницу', () => {
    expect(retryDelayMs({ attempt: 3, errorType: 'rate_limit', maxDelayMs: 20_000, jitter: false })).toBe(20_000);
  });

  it('attempt больше длины лестницы — последняя пауза', () => {
    expect(retryDelayMs({ attempt: 99, errorType: 'timeout', jitter: false })).toBe(30_000);
    expect(retryDelayMs({ attempt: 99, errorType: 'rate_limit', jitter: false })).toBe(120_000);
  });

  it('attempt 0/дробный/NaN сводится к первой попытке', () => {
    expect(retryDelayMs({ attempt: 0, jitter: false })).toBe(5_000);
    expect(retryDelayMs({ attempt: -3, jitter: false })).toBe(5_000);
    expect(retryDelayMs({ attempt: 1.7, jitter: false })).toBe(5_000);
    expect(retryDelayMs({ attempt: Number.NaN, jitter: false })).toBe(5_000);
  });

  it('jitter ±25 %: крайние значения random дают точные границы', () => {
    // 5000 * (1 + (0 - 0.5)/2) = 3750; 5000 * (1 + 0.5/2) = 6250
    expect(retryDelayMs({ attempt: 1, errorType: 'timeout', random: () => 0 })).toBe(3_750);
    expect(retryDelayMs({ attempt: 1, errorType: 'timeout', random: () => 1 })).toBe(6_250);
    expect(retryDelayMs({ attempt: 1, errorType: 'timeout', random: () => 0.5 })).toBe(5_000);
    expect(retryDelayMs({ attempt: 3, errorType: 'rate_limit', random: () => 0 })).toBe(33_750);
    expect(retryDelayMs({ attempt: 3, errorType: 'rate_limit', random: () => 1 })).toBe(56_250);
  });

  it('jitter по умолчанию включён: значение в границах ±25 %', () => {
    for (let i = 0; i < 50; i++) {
      const delay = retryDelayMs({ attempt: 1 });
      expect(delay).toBeGreaterThanOrEqual(3_750);
      expect(delay).toBeLessThanOrEqual(6_250);
    }
  });

  it('jitter не выходит за cap', () => {
    // 120 000 * 1.25 = 150 000 — обрезается потолком.
    expect(retryDelayMs({ attempt: 4, errorType: 'rate_limit', random: () => 1 })).toBe(LLM_RETRY_MAX_DELAY_MS);
    expect(retryDelayMs({ attempt: 1, maxDelayMs: 5_000, random: () => 1 })).toBe(5_000);
  });
});

describe('retryAfterMsFromError — значение провайдера из ошибки', () => {
  it('RateLimitError(…, 30) → 30 000 мс (поле хранит секунды)', () => {
    expect(retryAfterMsFromError(new RateLimitError(undefined, 30))).toBe(30_000);
    expect(retryAfterMsFromError(new RateLimitError(undefined, 1.5))).toBe(1_500);
  });

  it('обычная ошибка и мусор → undefined (без исключений)', () => {
    expect(retryAfterMsFromError(new Error('429 Too Many Requests'))).toBeUndefined();
    expect(retryAfterMsFromError(new RateLimitError())).toBeUndefined();
    expect(retryAfterMsFromError(undefined)).toBeUndefined();
    expect(retryAfterMsFromError(null)).toBeUndefined();
    expect(retryAfterMsFromError('429')).toBeUndefined();
    expect(retryAfterMsFromError(42)).toBeUndefined();
    expect(retryAfterMsFromError({ retryAfter: '30' })).toBeUndefined();
    expect(retryAfterMsFromError({ retryAfter: 0 })).toBeUndefined();
    expect(retryAfterMsFromError({ retryAfter: -1 })).toBeUndefined();
    expect(retryAfterMsFromError({ retryAfter: Number.POSITIVE_INFINITY })).toBeUndefined();
  });
});
