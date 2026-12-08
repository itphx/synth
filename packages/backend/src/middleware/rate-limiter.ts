import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';

/**
 * In-memory rate limiter.
 *
 * Ключ по умолчанию — Authorization header (уникален для каждого
 * пользователя/ключа). Для маршрутов **без** аутентификации (вход по логину и
 * паролю) Authorization клиент-контролируем, поэтому такой ключ обходится
 * ротацией заголовка — там передаётся собственный `keyOf` (см. `authRateLimitKey`).
 *
 * `maxRequests` — число запросов в окно; может быть **геттером** — тогда порог
 * вычисляется на каждый запрос (runtime-настройка без рестарта). `<= 0` —
 * без ограничения (счётчик не ведётся).
 * `message` — опциональный резолвер локализованного текста (i18n); по умолчанию —
 * общий русский текст (обратная совместимость).
 * `keyOf` — резолвер ключа (по умолчанию — Authorization → X-Forwarded-For →
 * `anonymous`, как было).
 */
export function createRateLimiter(
  maxRequests: number | (() => number) = 20,
  windowMs = 60_000,
  message?: (c: Context) => string,
  keyOf?: (c: Context) => string,
) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs).unref?.();

  return createMiddleware(async (c, next) => {
    // Порог вычисляется на каждый запрос: динамический геттер позволяет
    // применять runtime-изменение из админки без пересоздания middleware.
    const limit = typeof maxRequests === 'function' ? maxRequests() : maxRequests;
    if (limit <= 0) {
      await next();
      return;
    }

    const key = keyOf
      ? keyOf(c)
      : (c.req.header('Authorization')
        || c.req.header('x-forwarded-for')
        || 'anonymous');
    const now = Date.now();

    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    if (entry.count > limit) {
      // Аддитивный заголовок: клиенту полезно знать, когда пробовать снова.
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
      c.header('Retry-After', String(retryAfter));
      return c.json(
        { error: { code: 'RATE_LIMITED', message: message ? message(c) : 'Превышен лимит запросов' } },
        429,
      );
    }

    await next();
  });
}

/**
 * Ключ ограничителя для маршрутов **входа** (`POST /auth/login`,
 * `POST /auth/spa-login`): аутентификации на входе ещё нет, поэтому
 * `Authorization` в ключе участвовать не может — иначе перебор обходится
 * ротацией заголовка (находка финального аудита дельты 0.13.11).
 *
 * Состав ключа — то, что клиент подделать не может или не может изменить
 * незаметно:
 * 1. **socket-адрес пира** (если адаптер его даёт) — так за прокси мы
 *    различаем хотя бы прокси, а не «всех сразу»;
 * 2. **последний адрес `X-Forwarded-For`** — его дописывает доверенный хоп
 *    (ingress/reverse-proxy), а не клиент: подставленные клиентом значения
 *    остаются левее и на ключ не влияют. При этом первый адрес заголовка
 *    сознательно не используется: его клиент контролирует полностью.
 *
 * Fallback `'anonymous'` — общий бакет (лимит действует на всех сразу, как и
 * было); прямой доступ к backend наружу исключён дефолтным bind'ом, а лимит на
 * периметре всё равно обязателен (docs/KEYCLOAK.md §6.5).
 */
export function authRateLimitKey(c: Context): string {
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming?.socket?.remoteAddress?.trim();
  const forwarded = c.req.header('x-forwarded-for');
  const lastHop = forwarded?.split(',').map((p) => p.trim()).filter(Boolean).pop();
  if (peer && lastHop) return `${peer}/${lastHop}`;
  if (peer) return peer;
  if (lastHop) return lastHop;
  return 'anonymous';
}
