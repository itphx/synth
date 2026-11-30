// B1: SSE-хаб standalone (`GET /api/v2/events`) переаутентифицирует cookie-сессию
// на keepalive-такте: если срок сессии истёк — стрим корректно завершается (без
// попыток «дотянуть»). Bearer-доступ (api-key/service-key) срока жизни не имеет
// и закрытию по TTL не подлежит.
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { EventBus } from '../../index.js';
import { createLocalAuth, type LocalAuthKit } from '../../auth/local.js';
import { registerEventsSse } from './sse-events.js';

const API_KEY = 'sse-b1-key';
const COOKIE_NAME = 'synth_session';
const BASE_MS = Date.UTC(2026, 10, 29, 12, 0, 0);
/** TTL по умолчанию — 24 ч (`SESSION_MAX_AGE`). */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Минимальный EventBus: хаб подписывается на всё и отдаёт пустой журнал. */
const stubBus = {
  subscribeAll: () => () => {},
  journalSince: () => [],
  since: () => [],
} as unknown as EventBus;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Выдать cookie-сессию и вернуть её значение (без атрибутов). */
function issueCookie(auth: LocalAuthKit): string {
  let setCookie = '';
  auth.setSessionCookie({
    req: { header: () => undefined },
    header: (name: string, value: string) => {
      if (name === 'Set-Cookie') setCookie = value;
    },
  } as unknown as Parameters<LocalAuthKit['setSessionCookie']>[0]);
  return setCookie.match(new RegExp(`${COOKIE_NAME}=([^;]+)`))![1]!;
}

/** Читать поток до завершения; `false` — стрим жив на момент таймаута. */
async function readUntilClosed(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean }>((resolve) =>
        setTimeout(() => resolve({ done: false }), Math.max(1, deadline - Date.now()))),
    ]);
    if (result.done) return true;
  }
  return false;
}

describe('registerEventsSse: переаутентификация cookie-сессии (B1)', () => {
  it('срок сессии истёк → стрим завершается на keepalive-такте', async () => {
    const clock = { nowMs: BASE_MS };
    const auth = createLocalAuth({ apiKey: API_KEY, now: () => clock.nowMs });
    const app = new Hono();
    // Малый такт — тест не ждёт 30 с реального времени.
    registerEventsSse(app, stubBus, { auth, keepaliveMs: 20 });

    const cookieValue = issueCookie(auth);
    const abort = new AbortController();
    const res = await app.request('/api/v2/events?messageModel=2', {
      headers: { Cookie: `${COOKIE_NAME}=${cookieValue}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    try {
      // Стрим живой: keepalive-такт доставляет данные.
      const alive = await Promise.race([
        reader.read(),
        sleep(200).then(() => ({ done: true as const, value: undefined })),
      ]);
      expect(alive.done).toBe(false);

      // Сессия истекла — на следующем такте стрим закрывается.
      clock.nowMs = BASE_MS + DEFAULT_TTL_MS + 60_000;
      expect(await readUntilClosed(reader, 2000)).toBe(true);
    } finally {
      abort.abort();
      void reader.cancel().catch(() => {});
    }
  });

  it('Bearer api-key (без cookie-сессии) не закрывается по TTL', async () => {
    const clock = { nowMs: BASE_MS };
    const auth = createLocalAuth({ apiKey: API_KEY, now: () => clock.nowMs });
    const app = new Hono();
    registerEventsSse(app, stubBus, { auth, keepaliveMs: 20 });

    const abort = new AbortController();
    const res = await app.request('/api/v2/events?messageModel=2', {
      headers: { Authorization: `Bearer ${API_KEY}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    try {
      clock.nowMs = BASE_MS + DEFAULT_TTL_MS * 5;
      const alive = await Promise.race([
        reader.read(),
        sleep(200).then(() => ({ done: true as const, value: undefined })),
      ]);
      expect(alive.done).toBe(false);
    } finally {
      abort.abort();
      void reader.cancel().catch(() => {});
    }
  });
});
