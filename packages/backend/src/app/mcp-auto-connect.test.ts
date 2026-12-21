/**
 * Managed backend (паритет со standalone, коммит `75502f31`):
 *
 * 1. **Прогрев при старте** — `backend.warmupMcpServers()` подключает
 *    серверы, включённые по умолчанию (instance `enabledByDefault` +
 *    проектные `project.mcp.defaultOn`), не дожидаясь первого хода.
 * 2. **Подключение по включению** — `PUT /api/v2/sessions/:id/mcp` (тумблер в
 *    панели «Сессия») подключает включённый сервер сразу.
 *
 * В обоих случаях смена статуса (`disconnected → error`, т.к. команда
 * недоступна) обязана уйти событием `mcp.updated { action: 'status' }` в
 * инстансный канал — панель «MCP-серверы» обновляется без перезагрузки.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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

const WARMUP_SERVER = 'warmup-probe';
const SESSION_SERVER = 'session-probe';
const PROJECT_SERVER = 'project-probe';
const MISSING_COMMAND = '/nonexistent/synth-mcp-auto-connect-test-bin';

const stopHandle = (b: BackendAppHandle): void => {
  b.stopScheduler();
  b.stopEphemeralSweeper();
  b.stopEventJournalPruner();
  b.stopWebhookService();
  b.stopWebhookDeliveryPruner();
  b.stopMetrics();
};

describe('backend: автоподключение MCP-серверов (warmup + connect-on-enable)', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let received: BusEvent[];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-mcp-auto-connect-'));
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
    stopHandle(backend);
    await rmDataDir(dataDir);
  });

  const req = (path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      method: init.method ?? 'GET',
      headers: HEADERS,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }));

  /** События статуса по имени сервера. */
  const statusEventsFor = (name: string): BusEvent[] =>
    received.filter(
      (e) => e.type === 'mcp.updated' && e.data.action === 'status' && e.data.name === name,
    );

  const addStdioServer = async (name: string, enabledByDefault: boolean): Promise<void> => {
    const res = await req('/api/v2/mcp/registry', {
      method: 'POST',
      body: {
        name,
        config: {
          type: 'stdio',
          command: MISSING_COMMAND,
          args: [],
          connectTimeout: 5,
        },
        ...(enabledByDefault ? { enabledByDefault: true } : {}),
      },
    });
    expect(res.status).toBe(201);
  };

  it('warmupMcpServers подключает серверы, включённые по умолчанию (instance enabledByDefault)', async () => {
    await addStdioServer(WARMUP_SERVER, true);

    const names = await backend.warmupMcpServers();

    expect(names).toContain(WARMUP_SERVER);
    // Команда недоступна → попытка подключения переводит статус в `error`.
    expect(backend.mcpManager.getServerStatus(WARMUP_SERVER)).toBe('error');
    await vi.waitFor(() => {
      expect(statusEventsFor(WARMUP_SERVER).length).toBeGreaterThanOrEqual(1);
    });
    expect(statusEventsFor(WARMUP_SERVER).at(-1)!.data).toMatchObject({
      action: 'status',
      name: WARMUP_SERVER,
      status: 'error',
    });
  }, 10_000);

  it('PUT /sessions/:id/mcp подключает включённый сервер сразу (без ожидания хода)', async () => {
    const createdSession = await req('/api/v2/sessions', { method: 'POST', body: { name: 'auto-connect' } });
    expect(createdSession.status).toBe(201);
    const sessionId = ((await createdSession.json()) as { id: string }).id;

    // Сервер не включён по умолчанию — прогрев его не трогает; включает его
    // именно тумблер сессии.
    await addStdioServer(SESSION_SERVER, false);
    expect(statusEventsFor(SESSION_SERVER)).toHaveLength(0);

    const toggled = await req(`/api/v2/sessions/${sessionId}/mcp`, {
      method: 'PUT',
      body: { name: SESSION_SERVER, enabled: true },
    });
    expect(toggled.status).toBe(200);
    const payload = (await toggled.json()) as { enabled: string[] };
    expect(payload.enabled).toContain(SESSION_SERVER);

    // PUT отвечает сразу, подключение идёт фоном → ждём статус-событие.
    await vi.waitFor(() => {
      expect(statusEventsFor(SESSION_SERVER).length).toBeGreaterThanOrEqual(1);
    }, { timeout: 4000 });
    expect(backend.mcpManager.getServerStatus(SESSION_SERVER)).toBe('error');
    expect(statusEventsFor(SESSION_SERVER).at(-1)!.data).toMatchObject({
      action: 'status',
      name: SESSION_SERVER,
      status: 'error',
    });
  }, 10_000);

  it('PUT /projects/:id/mcp подключает серверы из project.mcp.defaultOn', async () => {
    const createdProject = await req('/api/v2/projects', {
      method: 'POST',
      body: { name: 'auto-connect-project' },
    });
    expect(createdProject.status).toBe(201);
    const projectId = ((await createdProject.json()) as { id: string }).id;

    await addStdioServer(PROJECT_SERVER, false);
    expect(statusEventsFor(PROJECT_SERVER)).toHaveLength(0);

    const put = await req(`/api/v2/projects/${projectId}/mcp`, {
      method: 'PUT',
      body: { enabled: [PROJECT_SERVER], defaultOn: [PROJECT_SERVER] },
    });
    expect(put.status).toBe(200);

    await vi.waitFor(() => {
      expect(statusEventsFor(PROJECT_SERVER).length).toBeGreaterThanOrEqual(1);
    }, { timeout: 4000 });
    expect(backend.mcpManager.getServerStatus(PROJECT_SERVER)).toBe('error');
  }, 10_000);
});
