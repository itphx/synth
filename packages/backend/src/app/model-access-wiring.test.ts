/**
 * ACL моделей (п.2 «ограничение доступа к моделям») в **managed**-контуре:
 * проводка «каталог → HTTP-границы».
 *
 * Проверяется на реально смонтированном приложении (`createBackendApp`), потому
 * что дефект — именно в проводке (типы ловят проброс как «необязательный»):
 *
 * 1) `GET /api/v2/models` — список фильтруется по принципалу запроса
 *    (`getPrincipal` фабрики моделей из `mount-routes`): недоступная модель не
 *    попадает ни в `models`, ни в `total`;
 * 2) `POST /api/v2/sessions` — создание сессии с запрещённой парой отклоняется
 *    `403 MODEL_FORBIDDEN` **до** создания (проверку делает core-фабрика по
 *    шву `deps.modelAccess`; backend правил не держит);
 * 3) `ADMIN` — bypass (`MODEL_ACCESS_BYPASS_ROLES`): видит каталог и создаёт
 *    сессию с той же парой (иначе ограничение запирало бы администратора);
 * 4) WS-канал `/ws/events` — кадр `send_message` минует HTTP-приём промпта,
 *    поэтому отказ приходит кадром `error {code:'MODEL_FORBIDDEN'}` **до**
 *    `queued` (иначе ограничение обходилось бы одним WS-кадром).
 *
 * Принципал — **владелец сессии** (`resolveSessionModelAccessPrincipal`), а не
 * запросивший: поэтому отдельно проверяется путь «ADMIN в чужой сессии» — он не
 * одалживает ей свои роли.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { closeTestServer } from '../test-helpers/close-server.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN = 'admin-key-123';
const USER = 'user-key-456';

/** Пара, спрятанная от обычного пользователя (`access.allowRoles`). */
const LOCKED = { provider: 'acl-provider', model: 'acl-locked' };
/** Пара без ACL — доступна всем (контроль: отказ не «на всё»). */
const OPEN = { provider: 'acl-provider', model: 'acl-open' };

describe('ACL моделей: проводка в managed-контуре', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-model-access-'));
    backend = await createBackendApp({
      dataDir,
      authDebug: true,
      // Метрики выключены фиксированно: внешний env инстанса не влияет на набор
      // маршрутов и не плодит побочные серии.
      env: { SYNTH_METRICS_ENABLED: 'false' },
    });

    // Каталог: одна модель «только ADMIN», одна без ограничений.
    const locked = await req('/api/v2/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...LOCKED, id: LOCKED.model, name: LOCKED.model, access: { allowRoles: ['ADMIN'] } }),
    }, ADMIN);
    expect(locked.status, await locked.clone().text()).toBe(201);

    const open = await req('/api/v2/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...OPEN, id: OPEN.model, name: OPEN.model }),
    }, ADMIN);
    expect(open.status, await open.clone().text()).toBe(201);

    // WS-канал — тот же инстанс (реальный `createBackendListen`, эфемерный порт).
    const started = await backend.listen(0, '127.0.0.1');
    server = started.server;
    wss = started.wss;
    port = started.port;
  });

  afterAll(async () => {
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    backend.stopWebhookService();
    backend.stopWebhookDeliveryPruner();
    for (const ws of sockets) ws.close();
    wss?.close();
    if (server) await closeTestServer(server);
    backend.stopMetrics();
    await rmDataDir(dataDir);
  });

  const req = (
    path: string,
    init: RequestInit = {},
    token?: string,
  ): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      },
    }));

  /** Имена моделей из выдачи `GET /api/v2/models` (страница целиком). */
  const catalogNames = async (token: string): Promise<string[]> => {
    const res = await req('/api/v2/models?limit=500', {}, token);
    expect(res.status).toBe(200);
    const body = await res.json() as { models: Array<{ name: string }>; total: number };
    return body.models.map((m) => m.name);
  };

  const createSession = (token: string, pair: { provider: string; model: string }): Promise<Response> =>
    req('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'acl-probe', settings: pair }),
    }, token);

  it('GET /models: недоступная модель не попадает в выдачу обычного пользователя', async () => {
    const userNames = await catalogNames(USER);
    expect(userNames).toContain(OPEN.model);
    expect(userNames).not.toContain(LOCKED.model);

    // ADMIN — bypass ACL: видит каталог полностью.
    const adminNames = await catalogNames(ADMIN);
    expect(adminNames).toContain(OPEN.model);
    expect(adminNames).toContain(LOCKED.model);
  });

  it('POST /sessions: пара с ACL чужой роли отклоняется 403 MODEL_FORBIDDEN', async () => {
    const denied = await createSession(USER, LOCKED);
    expect(denied.status).toBe(403);
    const body = await denied.json() as { error: { code: string; details?: { provider?: string; model?: string } } };
    expect(body.error.code).toBe('MODEL_FORBIDDEN');
    expect(body.error.details).toEqual({ provider: LOCKED.provider, model: LOCKED.model });

    // Контроль: та же сессия без ограничения создаётся (отказ — не «на всё»).
    const allowed = await createSession(USER, OPEN);
    expect(allowed.status, await allowed.clone().text()).toBe(201);

    // ADMIN — bypass: ограничение не запирает администратора.
    const adminCreated = await createSession(ADMIN, LOCKED);
    expect(adminCreated.status, await adminCreated.clone().text()).toBe(201);
  });

  it('принципал — владелец сессии: ADMIN в сессии пользователя не одалживает ей свои роли', async () => {
    // Сессия обычного пользователя с запрещённой парой не создаётся — берём
    // открытую пару и переносим пару сессии на запрещённую через PATCH.
    const created = await createSession(USER, OPEN);
    expect(created.status).toBe(201);
    const sessionId = ((await created.json()) as { id: string }).id;

    // Владелец меняет пару на запрещённую — отказ (проверка по владельцу).
    const ownerPatch = await req(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: LOCKED }),
    }, USER);
    expect(ownerPatch.status).toBe(403);
    expect(((await ownerPatch.json()) as { error: { code: string } }).error.code).toBe('MODEL_FORBIDDEN');

    // ADMIN (сквозной доступ к чужой сессии) получает ту же проверку по
    // владельцу: роли ADMIN в снимке не применяются — иначе ход упал бы позже.
    const adminPatch = await req(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: LOCKED }),
    }, ADMIN);
    expect(adminPatch.status).toBe(403);
    expect(((await adminPatch.json()) as { error: { code: string } }).error.code).toBe('MODEL_FORBIDDEN');
  });

  it('WS send_message: запрещённая пара → кадр error MODEL_FORBIDDEN до постановки в очередь', async () => {
    const created = await createSession(USER, OPEN);
    expect(created.status).toBe(201);
    const sessionId = ((await created.json()) as { id: string }).id;

    const { ws, frames, ready } = connectWs(USER);
    await ready;

    // Запрещённая пара: кадр отклоняется **до** очереди.
    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: sessionId,
      content: 'привет',
      provider: LOCKED.provider,
      model: LOCKED.model,
    }));
    const denied = await waitForFrame(frames, (f) => f.type === 'error');
    expect(denied?.data?.code).toBe('MODEL_FORBIDDEN');
    expect(denied?.data?.details).toEqual({ provider: LOCKED.provider, model: LOCKED.model });
    // Подтверждения приёма не было: сообщение не попало в очередь.
    expect(frames.some((f) => f.type === 'queued')).toBe(false);

    // Контроль: доступная пара принимается штатно (`queued`).
    frames.length = 0;
    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: sessionId,
      content: 'привет',
      provider: OPEN.provider,
      model: OPEN.model,
    }));
    const queued = await waitForFrame(frames, (f) => f.type === 'queued');
    expect(queued, `кадры: ${JSON.stringify(frames)}`).toBeTruthy();
    ws.close();
  });

  /** Клиент `/ws/events` (ADR-118 §8: обязательный `messageModel=2`). */
  function connectWs(token: string): {
    ws: WebSocket;
    frames: Array<{ type?: string; data?: { code?: string; details?: unknown } & Record<string, unknown> }>;
    ready: Promise<void>;
  } {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    sockets.push(ws);
    const frames: Array<{ type?: string; data?: { code?: string; details?: unknown } & Record<string, unknown> }> = [];
    ws.on('message', (raw: Buffer) => {
      try {
        frames.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    const ready = new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    return { ws, frames, ready };
  }

  /** Ждать кадр по условию (с таймаутом). */
  async function waitForFrame(
    frames: Array<{ type?: string }>,
    predicate: (f: { type?: string }) => boolean,
    timeoutMs = 5000,
  ): Promise<{ type?: string; data?: { code?: string; details?: unknown } & Record<string, unknown> } | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = frames.find((f) => predicate(f));
      if (found) return found as never;
      await new Promise((r) => setTimeout(r, 20));
    }
    return undefined;
  }
});
