/**
 * Минимальный in-memory ограничитель частоты запросов для core (standalone и
 * гибрид) — фиксированное окно по ключу.
 *
 * Зачем свой: в core общего лимитера не было (managed backend использует свой
 * `middleware/rate-limiter.ts`, зависящий от Hono-middleware и `Authorization`),
 * а ядру нужен переиспользуемый примитив без новых зависимостей и с
 * инъекцией часов — иначе окно нельзя проверить тестом, не ожидая реального
 * времени.
 *
 * Семантика:
 * - окно **фиксированное** от первого запроса ключа (`windowMs`), счётчик
 *   обнуляется по истечении окна (fixed window, как у backend-лимитера);
 * - `max <= 0` — лимит выключен (счётчик не ведётся);
 * - **fail-open** при пустом ключе: без ключа нечего ограничивать, поэтому
 *   запрос пропускается (лимитер — скорость-барьер, а не граница доступа);
 * - просроченные записи убираются лениво (на обращении к тому же ключу) и
 *   фоновым таймером (`unref`, не держит процесс);
 * - состояние — в памяти процесса: после рестарта счётчики начинаются заново
 *   (осознанно: лимитер для одного инстанса, распределённого стора нет).
 */
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';

/** Результат проверки лимита одного ключа. */
export interface RateLimitDecision {
  /** Запрос можно пропустить. */
  allowed: boolean;
  /** Сколько секунд до конца окна (для заголовка `Retry-After`), минимум 1. */
  retryAfterSeconds: number;
  /** Остаток попыток в текущем окне (0 — исчерпан). */
  remaining: number;
  /** Действующий предел (`0` — лимит выключен). */
  limit: number;
}

/** Настройки ограничителя. */
export interface RateLimiterOptions {
  /** Число запросов в окно; `0` — без ограничения. */
  max: number;
  /** Длина окна, миллисекунды. */
  windowMs: number;
  /** Инъекция часов (`epoch ms`) — детерминированные тесты окна. */
  now?: () => number;
}

export interface RateLimiter {
  /** Учесть запрос по ключу и решить, пропускать ли его. */
  check(key: string): RateLimitDecision;
  /** Сбросить счётчики (без аргумента — все ключи). */
  reset(key?: string): void;
  /** Остановить фоновую очистку (для тестов/корректного shutdown). */
  stop(): void;
}

/** Запись окна: начало окна и число учтённых запросов. */
interface WindowEntry {
  windowStart: number;
  count: number;
}

/**
 * Создать ограничитель частоты с фиксированным окном.
 *
 * Просроченные окна чистятся лениво (при обращении к ключу) и фоновым таймером
 * раз в `windowMs`, чтобы карта не росла от одноразовых ключей (боты, NAT).
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const windowMs = Math.max(1, Math.floor(options.windowMs));
  const max = Number.isFinite(options.max) ? Math.floor(options.max) : 0;
  const now = options.now ?? Date.now;
  const windows = new Map<string, WindowEntry>();

  const sweep = (): void => {
    const ts = now();
    for (const [key, entry] of windows) {
      if (entry.windowStart + windowMs <= ts) windows.delete(key);
    }
  };

  // Фоновая очистка: `unref`, чтобы таймер не удерживал процесс (dev/CLI).
  const timer = setInterval(sweep, windowMs);
  timer.unref?.();

  const decide = (allowed: boolean, retryAfterSeconds: number, remaining: number): RateLimitDecision =>
    ({ allowed, retryAfterSeconds: Math.max(1, retryAfterSeconds), remaining, limit: max });

  return {
    check(key: string): RateLimitDecision {
      // Лимит выключен или ключа нет — fail-open (нечего ограничивать).
      if (max <= 0) return decide(true, 1, Number.MAX_SAFE_INTEGER);
      if (!key) return decide(true, 1, Number.MAX_SAFE_INTEGER);

      const ts = now();
      let entry = windows.get(key);
      // Ленивый TTL: окно истекло — начинаем новое.
      if (!entry || entry.windowStart + windowMs <= ts) {
        entry = { windowStart: ts, count: 0 };
        windows.set(key, entry);
      }

      entry.count += 1;
      const retryAfter = Math.ceil((entry.windowStart + windowMs - ts) / 1000);
      if (entry.count > max) return decide(false, retryAfter, 0);
      return decide(true, retryAfter, Math.max(0, max - entry.count));
    },

    reset(key?: string): void {
      if (key === undefined) windows.clear();
      else windows.delete(key);
    },

    stop(): void {
      clearInterval(timer);
    },
  };
}

/**
 * Ключ лимита по адресу клиента.
 *
 * Источники, в порядке доверия:
 * 1. **socket-адрес пира** (`c.env.incoming.socket.remoteAddress` — Node-адаптер
 *    `app/http-server.ts` прокидывает `incoming` в env `app.fetch`). Это
 *    единственное значение, которое клиент подделать не может.
 * 2. `X-Forwarded-For` (первый адрес) — **только** если peer-адреса в рантайме
 *    нет вовсе (не-Node рантайм, тесты через `app.request`). Заголовок
 *    клиент-контролируем, поэтому безусловно доверять ему нельзя: иначе
 *    лимитер обходится сменой заголовка на каждом запросе.
 * 3. `'anonymous'` — общий бакет (fail-closed по эффекту: лимит действует,
 *    просто на всех сразу).
 *
 * Осознанное следствие: за TLS-прокси без доверенного проброса peer-адрес =
 * адрес прокси, и все клиенты делят один бакет. Лимит на прокси/Ingress в этом
 * контуре обязателен (см. docs/KEYCLOAK.md §6.5), как и было до этого фикса.
 */
export function clientAddressKey(c: Context): string {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming;
  const peer = incoming?.socket?.remoteAddress;
  if (typeof peer === 'string' && peer.trim() !== '') return peer.trim();

  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'anonymous';
}

/** Настройки HTTP-обёртки ограничителя. */
export interface RateLimitMiddlewareOptions extends RateLimiterOptions {
  /** Готовый лимитер (переиспользование между роутами); иначе создаётся свой. */
  limiter?: RateLimiter;
  /** Резолвер ключа клиента (по умолчанию — `clientAddressKey`). */
  keyOf?: (c: Context) => string;
  /** Текст ошибки (i18n); по умолчанию — общий русский текст. */
  message?: (c: Context) => string;
  /** Готовый ответ на превышение (по умолчанию `429 RATE_LIMITED` + `Retry-After`). */
  onLimit?: (c: Context, decision: RateLimitDecision) => Response;
}

/**
 * Hono-middleware ограничителя: превышение → `429` с кодом `RATE_LIMITED` и
 * заголовком `Retry-After` (секунды до конца окна) — та же форма, что отдаёт
 * `createRateLimiter` в managed backend.
 */
export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions) {
  const limiter = options.limiter ?? createRateLimiter(options);
  const keyOf = options.keyOf ?? clientAddressKey;

  return createMiddleware(async (c, next) => {
    const decision = limiter.check(keyOf(c));
    if (!decision.allowed) {
      if (options.onLimit) return options.onLimit(c, decision);
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return c.json(
        {
          error: {
            code: 'RATE_LIMITED',
            message: options.message ? options.message(c) : 'Превышен лимит запросов',
          },
        },
        429,
      );
    }
    // Аддитивные заголовки для клиента: остаток и конец окна.
    c.header('X-RateLimit-Limit', String(decision.limit));
    c.header('X-RateLimit-Remaining', String(decision.remaining));
    await next();
  });
}
