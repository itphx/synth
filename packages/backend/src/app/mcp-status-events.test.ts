/**
 * Инвариант 27 (managed backend): смена транспортного статуса MCP-сервера
 * обязана публиковать `mcp.updated` (`action: 'status'`) в **инстансный** канал
 * шины — иначе бейджи «подключён / не подключён / ошибка» во вкладке «Сессия»
 * → «MCP-серверы» залипают до перезагрузки страницы.
 *
 * Дефект: проводка `mcpManager.setStatusListener(...)` была только в standalone-
 * точке сборки (`packages/core/src/server/app/deps.ts`), а в managed backend
 * (`packages/backend/src/app/deps.ts`) слушатель не ставился вовсе.
 *
 * Стенд — реально смонтированное приложение (`createBackendApp`) и его шина:
 * сервер добавляется в реестр через HTTP API (как в проде), затем `McpManager`
 * пытается подключиться к недоступной команде (stdio-бинарник отсутствует) →
 * статус переходит в `error` и обязан уйти событием. Payload — только имя/статус:
 * ни конфиг, ни значения `env` сервера в событие не попадают (инвариант 13).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INSTANCE_EVENT_CHANNEL } from '@itphx/synth-core';
import type { BusEvent } from '@itphx/synth-shared';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN = 'admin-key-123';
const HEADERS = { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' };

const SERVER_NAME = 'status-events-probe';
const SECRET_ENV_VALUE = 'super-secret-token-9f3c';
const MISSING_COMMAND = '/nonexistent/synth-mcp-status-events-test-bin';
const TIMEOUT_MS = 5000;

describe('backend: смена статуса MCP-сервера публикует mcp.updated(action:status)', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let received: BusEvent[];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-mcp-status-events-'));
    backend = await createBackendApp({
      dataDir,
      authDebug: true,
      env: { SYNTH_METRICS_ENABLED: 'false' },
    });
    received = [];
    backend.eventBus.subscribe(INSTANCE_EVENT_CHANNEL, (event) => {
      received.push(event);
    });
  });

  afterAll(async () => {
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    backend.stopWebhookService();
    backend.stopWebhookDeliveryPruner();
    backend.stopMetrics();
    await rmDataDir(dataDir);
  });

  const req = (path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      method: init.method ?? 'GET',
      headers: HEADERS,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }));

  it('неудачное подключение → mcp.updated { action: status, name, status: error } без конфига и секретов', async () => {
    // Сервер добавляется в реестр (instance-запись, ADMIN) — менеджер получает
    // его конфиг синхронизацией реестра (как после POST /mcp/registry в UI).
    const created = await req('/api/v2/mcp/registry', {
      method: 'POST',
      body: {
        name: SERVER_NAME,
        config: {
          type: 'stdio',
          command: MISSING_COMMAND,
          args: [],
          env: { API_TOKEN: SECRET_ENV_VALUE },
          connectTimeout: 5,
        },
      },
    });
    expect(created.status).toBe(201);

    // Недоступная команда → ошибка подключения (смена статуса disconnected → error).
    await expect(backend.mcpManager.connectServer(SERVER_NAME)).rejects.toBeDefined();
    expect(backend.mcpManager.getServerStatus(SERVER_NAME)).toBe('error');

    const statusEvents = received.filter(
      (event) => event.type === 'mcp.updated' && event.data.action === 'status',
    );
    expect(statusEvents).toHaveLength(1);
    const event = statusEvents[0]!;
    expect(event.sessionId).toBe(INSTANCE_EVENT_CHANNEL);
    expect(event.data).toEqual({
      action: 'status',
      name: SERVER_NAME,
      status: 'error',
    });
    // Payload минимальный: конфиг сервера (команда, env) и секреты наружу не идут.
    expect(Object.keys(event.data).sort()).toEqual(['action', 'name', 'status']);
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(SECRET_ENV_VALUE);
    expect(serialized).not.toContain(MISSING_COMMAND);
    expect(serialized).not.toContain('API_TOKEN');
  }, TIMEOUT_MS);
});
