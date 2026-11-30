import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { createStandaloneApp, injectRemoteProvider } from './app.js';
import { closeTestServer } from '../test-helpers/close-server.js';
import { createLocalAuth, type ServerUserPayload } from '../auth/local.js';
import { JsonStore } from '../storage/json-store.js';
import { ProjectStore } from '../storage/project-store.js';
import { clearRemoteTokenProviders } from '../providers/remote.js';
import type { ModelConfig, ProviderConfig } from '@itphx/synth-shared';

// Реестр профилей изолируем: getHybridStatus/GET /hybrid/status (getHybridState в
// app.ts) читают listProfiles/getLastProfile БЕЗ path — дефолтный путь увёл бы тест
// в реальный ~/.config/synth/profiles.json. Мок ведёт себя как «реестр пуст».
vi.mock('../profiles.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../profiles.js')>();
  return {
    ...actual,
    listProfiles: async () => [],
    getLastProfile: async () => null,
  };
});

const REMOTE_PROVIDER: ProviderConfig = {
  name: 'itphx',
  type: 'remote',
  baseUrl: 'https://backend.test',
  apiKey: '',
  enabled: true,
};

const BACKEND_URL = 'https://backend.test';
const SERVER_USER = { id: 'u-1', username: 'lucky', roles: ['USER'] };

/**
 * Страница каталога моделей (`GET /api/v2/models` → `{models, total, offset,
 * limit, next_offset}`). Плоский список: провайдер у модели — в поле
 * `provider`; метаданные провайдера — в `GET /api/v2/providers`.
 */
interface ModelPage {
  models: Array<{ id: string; provider?: string }>;
  total?: number;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Что реальный backend отдаёт в GET /api/v2/providers (включённый itphx). */
function defaultProvidersBody(): unknown {
  return {
    providers: [
      {
        name: 'itphx', type: 'openai', url: 'https://ai.itphx.ru/v1',
        model: 'm1', enabled: true, is_default: true,
      },
    ],
    default_provider: 'itphx',
  };
}

/**
 * fetch-роутер runtime-подключения: /auth/status (пользователь), /api/v2/providers
 * (зеркалируемые провайдеры) и /api/v2/models (модели сервера) нужны самому
 * connectRemoteWithApiKey+applyConnected; остальные URL уходят в onOther.
 */
function hybridFetchMock(opts: {
  modelsBody?: unknown;
  providersBody?: unknown;
  onOther?: (url: string, init?: RequestInit) => Response | Promise<Response>;
}) {
  const { modelsBody, providersBody, onOther } = opts;
  return vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/auth/status')) {
      return Promise.resolve(jsonResponse({ authenticated: true, oidc_enabled: true, user: SERVER_USER }));
    }
    if (u.includes('/api/v2/providers')) {
      return Promise.resolve(jsonResponse(providersBody ?? defaultProvidersBody()));
    }
    if (u.includes('/api/v2/models')) {
      return Promise.resolve(jsonResponse(modelsBody ?? { models: [], total: 0, offset: 0, limit: 100, next_offset: null }));
    }
    return Promise.resolve(onOther ? onOther(u, init) : jsonResponse({ error: 'not_found' }, 404));
  });
}

function modelsBodyWith(remoteModels: Array<Record<string, unknown>>): unknown {
  return {
    models: remoteModels,
    total: remoteModels.length,
    offset: 0,
    limit: 500,
    next_offset: null,
  };
}

afterEach(() => {
  clearRemoteTokenProviders();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('injectRemoteProvider (unit)', () => {
  it('добавляет провайдера и модели в кэши, возвращает имя remote-провайдера', () => {
    const providerCache = new Map<string, ProviderConfig>();
    const modelCache = new Map<string, ModelConfig>();

    const name = injectRemoteProvider(providerCache, modelCache, {
      provider: REMOTE_PROVIDER,
      models: [
        { id: 'remote/m1', name: 'm1', provider: 'itphx', enabled: true },
        { id: 'remote/m2', name: 'm2', provider: 'itphx', enabled: true },
      ],
      getToken: async () => 'tok',
    });

    expect(name).toBe('itphx');
    expect(providerCache.get('itphx')).toMatchObject({
      type: 'remote',
      baseUrl: 'https://backend.test',
      enabled: true,
    });
    expect(modelCache.get('remote/m1')).toBeDefined();
    expect(modelCache.get('remote/m2')).toBeDefined();
  });

  it('без remoteProvider — ничего не меняет', () => {
    const providerCache = new Map<string, ProviderConfig>();
    const modelCache = new Map<string, ModelConfig>();
    expect(injectRemoteProvider(providerCache, modelCache, undefined)).toBeUndefined();
    expect(providerCache.size).toBe(0);
    expect(modelCache.size).toBe(0);
  });
});

describe('createStandaloneApp: remote-модели через runtime-подключение', () => {
  it('после connectRemoteWithApiKey GET /api/v2/models форвардится на backend (прокси); в JsonStore ничего не пишется', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-'));
    try {
      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([
          { id: 'remote/m1', name: 'm1', provider: 'itphx', description: '', enabled: true },
        ]),
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      const res = await handle.app.request('/api/v2/models', { headers: { Authorization: 'Bearer test-key' } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ModelPage;
      expect(body.models.map((m) => m.id)).toEqual(['remote/m1']);

      // Инъекция — только in-memory: в store ничего не записано.
      const modelStore = new JsonStore<ModelConfig>({ dataDir: dir, subdir: 'models' });
      expect(await modelStore.exists('remote/m1')).toBe(false);
      const providerStore = new JsonStore<ProviderConfig>({ dataDir: dir, subdir: 'providers' });
      expect(await providerStore.exists('itphx')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без подключения — поведение не изменилось (remote-группы нет)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-none-'));
    try {
      const { app } = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: 'test-key' });
      const res = await app.request('/api/v2/models', { headers: { Authorization: 'Bearer test-key' } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ModelPage;
      expect(body.models.find((m) => m.provider === 'itphx')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('disconnectRemote убирает remote-провайдера/модели и сбрасывает гибрид-статус', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-disc-'));
    try {
      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([
          { id: 'remote/m1', name: 'm1', provider: 'itphx', description: '', enabled: true },
        ]),
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
      expect((await handle.getHybridStatus()).connected).toBe(true);

      await handle.disconnectRemote();

      const status = await handle.getHybridStatus();
      expect(status.connected).toBe(false);
      expect(status.backendUrl).toBeNull();
      const res = await handle.app.request('/api/v2/models', { headers: { Authorization: 'Bearer test-key' } });
      const body = (await res.json()) as ModelPage;
      expect(body.models.find((m) => m.provider === 'itphx')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('disconnectRemote восстанавливает локального провайдера, перекрытого зеркалом', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-restore-'));
    try {
      // Локальный провайдер itphx (openai) + модель — конфликтует с серверным зеркалом.
      const providerStore = new JsonStore<ProviderConfig>({ dataDir: dir, subdir: 'providers' });
      await providerStore.save('itphx', {
        name: 'itphx', type: 'openai', baseUrl: 'http://local.test', apiKey: 'k', enabled: true,
      });

      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([
          { id: 'itphx/m1', name: 'm1', provider: 'itphx', description: '', enabled: true },
        ]),
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });
      // До подключения в providerCache локальный itphx.
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
      await handle.disconnectRemote();

      // Локальная сессия с itphx после отключения резолвится (зеркало откачено):
      // GET /api/v2/models не проксируется, локальный провайдер снова виден.
      const res = await handle.app.request('/api/v2/models', { headers: { Authorization: 'Bearer test-key' } });
      expect(res.status).toBe(200);
      // Локальный провайдер itphx снова виден после отключения зеркала.
      // В плоском каталоге моделей провайдера нет — он виден в /providers.
      const providersRes = await handle.app.request('/api/v2/providers', {
        headers: { Authorization: 'Bearer test-key' },
      });
      const providersBody = (await providersRes.json()) as {
        providers: Array<{ name: string; type: string }>;
      };
      const localProvider = providersBody.providers.find((x) => x.name === 'itphx');
      expect(localProvider).toBeDefined();
      expect(localProvider!.type).toBe('openai');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: зеркалирование серверных провайдеров (локальная сессия → LLM Proxy)', () => {
  function sseResponse(events: string[]): Response {
    return new Response(events.map((e) => `data: ${e}\n\n`).join(''), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }

  it('локальная сессия резолвит зеркало itphx и шлёт запрос с provider в теле', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-mirror-e2e-'));
    try {
      const llmProxyCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([
          {
            id: 'itphx/m1', name: 'm1', provider: 'itphx', description: '', enabled: true,
            contextWindow: 16_384, inputPrice: 1, outputPrice: 2,
          },
        ]),
        onOther: (url, init) => {
          if (url.includes('/api/v2/llm/chat/completions')) {
            const rawBody = typeof init?.body === 'string' ? init.body : '';
            llmProxyCalls.push({ url, body: JSON.parse(rawBody) as Record<string, unknown> });
            return sseResponse([
              JSON.stringify({ choices: [{ index: 0, delta: { content: 'Ответ зеркала itphx' }, finish_reason: null }] }),
              JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }),
              '[DONE]',
            ]);
          }
          return jsonResponse({}, 200);
        },
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      // Локальная сессия с провайдером/моделью сервера (имя зеркала = itphx).
      const createRes = await handle.app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({
          name: 'зеркало itphx',
          settings: { provider: 'itphx', model: 'itphx/m1' },
        }),
      });
      expect(createRes.status).toBe(201);
      const ses = (await createRes.json()) as { id: string };
      expect(ses.id).toBeDefined();

      const promptRes = await handle.app.request(`/api/v2/sessions/${ses.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({ content: 'привет зеркалу' }),
      });
      // ADR-118 §3: приём подтверждается сразу (`202 {messageId, mode, position}`),
      // поток хода наблюдается по шине событий, а не телом ответа.
      expect(promptRes.status).toBe(202);
      const accepted = (await promptRes.json()) as { messageId: string; mode: string };
      expect(accepted.messageId).toBeTruthy();
      expect(accepted.mode).toBe('queue');

      // RemoteProvider ушёл на сервер с ЯВНЫМ provider (имя зеркала) и моделью сервера.
      await vi.waitFor(() => {
        expect(llmProxyCalls.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      const proxyCall = llmProxyCalls.find((c) => c.url.includes('/api/v2/llm/chat/completions'));
      expect(proxyCall).toBeDefined();
      expect(proxyCall!.body.provider).toBe('itphx');
      expect(proxyCall!.body.model).toBe('itphx/m1');

      // Ответ зеркала дошёл до истории сессии (финал хода).
      await vi.waitFor(async () => {
        const loaded = await handle.app.request(`/api/v2/sessions/${ses.id}/messages`, {
          headers: { Authorization: 'Bearer test-key' },
        });
        const body = (await loaded.json()) as { messages: Array<{ role: string; content: string }> };
        const assistant = body.messages.filter((m) => m.role === 'assistant').at(-1);
        expect(String(assistant?.content)).toContain('Ответ зеркала itphx');
      }, { timeout: 5000 });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('remote.llm=local: зеркало не перекрывает локального провайдера с тем же именем', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-mirror-local-'));
    try {
      // Локальный провайдер itphx (openai) — при remote.llm=local он не перекрывается.
      const providerStore = new JsonStore<ProviderConfig>({ dataDir: dir, subdir: 'providers' });
      await providerStore.save('itphx', {
        name: 'itphx', type: 'openai', baseUrl: 'http://local.test', apiKey: 'k', enabled: true,
      });

      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([
          { id: 'itphx/m1', name: 'm1', provider: 'itphx', description: '', enabled: true },
        ]),
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'local',
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      // Локальная сессия всё ещё резолвит ЛОКАЛЬНЫЙ itphx (openai) — зеркало не создано.
      const createRes = await handle.app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({
          name: 'локальный itphx',
          settings: { provider: 'itphx', model: 'itphx/m1' },
        }),
      });
      expect(createRes.status).toBe(201);

      // В remote.llm=local моделей сервера для itphx нет (провайдер перекрыт
      // локальным) — зеркало не появилось. После отключения локальная группа
      // itphx (openai) видна как раньше.
      await handle.disconnectRemote();
      const res = await handle.app.request('/api/v2/models', { headers: { Authorization: 'Bearer test-key' } });
      const body = (await res.json()) as ModelPage;
      // Модели зеркала после отключения нет (в каталоге только локальные модели).
      expect(body.models.find((m) => m.id === 'itphx/m1')).toBeUndefined();
      // Тип локального провайдера — в /providers (плоский каталог моделей его не несёт).
      const providersRes = await handle.app.request('/api/v2/providers', {
        headers: { Authorization: 'Bearer test-key' },
      });
      const providersBody = (await providersRes.json()) as {
        providers: Array<{ name: string; type: string }>;
      };
      expect(providersBody.providers.find((x) => x.name === 'itphx')?.type).toBe('openai');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: RemoteEventBridge и /api/v2/events (runtime)', () => {
  it('после подключения /api/v2/events доставляет remote:<id> через subscribeAll', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-bridge-'));
    const abort = new AbortController();
    try {
      const fetchMock = hybridFetchMock({
        modelsBody: modelsBodyWith([]),
        // SSE-эндпоинт backend: стрим с одним событием и закрытием.
        onOther: () => jsonResponse({}, 200),
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      // Мост создан и запущен при подключении.
      expect(handle.remoteEventBridge).toBeDefined();

      const res = await handle.app.request('/api/v2/events?messageModel=2', {
        headers: { Authorization: 'Bearer test-key' },
        signal: abort.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();

      // То, что сделал бы мост: публикация события удалённой сессии (remote:<id>)
      // и локальной сессии — обе доходят до UI через subscribeAll.
      handle.eventBus.publish('remote:ses-1', 'session.updated', { id: 'remote:ses-1', name: 'x' });
      handle.eventBus.publish('local-1', 'part.delta', { messageId: 'm1', partId: 'msg:text:0', field: 'text', delta: 'x' });

      const first = await reader.read();
      expect(decoder.decode(first.value)).toContain('"sessionId":"remote:ses-1"');
      const second = await reader.read();
      expect(decoder.decode(second.value)).toContain('"sessionId":"local-1"');
    } finally {
      abort.abort();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: WS /ws/events send_message с remote-рефом (runtime)', () => {
  /**
   * Открыть WS и начать собирать сообщения ДО установки соединения: сервер
   * шлёт 'connected' сразу после upgrade, поэтому listener вешаем заранее.
   */
  function connectCollecting(port: number, apiKey: string): { ws: Promise<WebSocket>; received: Array<Record<string, unknown>> } {
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    ws.on('message', (raw: Buffer) => {
      try { received.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    const opened = new Promise<WebSocket>((resolve, reject) => {
      ws.on('open', () => resolve(ws));
      ws.on('error', reject);
    });
    return { ws: opened, received };
  }

  async function startServer(config: Record<string, unknown> = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-ws-remote-'));
    const handle = await createStandaloneApp({
      port: 0,
      dataDir: dir,
      apiKey: 'test-key',
      ...config,
    });
    await new Promise<void>((resolve) => handle.server.listen(0, resolve));
    const address = handle.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
      dir,
      handle,
      server: handle.server,
      port,
      close: async () => {
        await handle.disconnectRemote?.().catch(() => {});
        await closeTestServer(handle.server);
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  }

  it('remote:<id>: промпт уходит на backend (fetch), локальный оркестратор не трогается', async () => {
    const fetchMock = hybridFetchMock({
      modelsBody: modelsBodyWith([]),
      onOther: (url, init) => {
        if (url.includes('/prompt')) {
          expect(init?.method).toBe('POST');
          return jsonResponse({ ok: true });
        }
        return jsonResponse({}, 200);
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = await startServer({ defaultBackendUrl: BACKEND_URL });
    await app.handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
    const { ws: wsP, received } = connectCollecting(app.port, 'test-key');
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      ws.send(JSON.stringify({
        type: 'send_message',
        session_id: 'remote:ses-1',
        content: 'привет удалённой сессии',
        agent_role: 'fixer',
        model: 'remote/m1',
      }));

      await vi.waitFor(() => {
        const promptCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/v2/sessions/ses-1/prompt'));
        expect(promptCall).toBeDefined();
      }, { timeout: 5000 });

      // Промпт ушёл на backend с локальным id (без префикса) и текстом.
      const promptCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/v2/sessions/ses-1/prompt'))!;
      const [url, init] = promptCall;
      expect(String(url)).toBe(`${BACKEND_URL}/api/v2/sessions/ses-1/prompt`);
      const rawBody = init?.body;
      const sentBody = typeof rawBody === 'string'
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : (JSON.parse(new TextDecoder().decode(rawBody as ArrayBuffer)) as Record<string, unknown>);
      expect(sentBody.content).toBe('привет удалённой сессии');
      expect(sentBody.agent).toBe('fixer');
      expect(sentBody.model).toBe('remote/m1');

      // UI сначала получил queued, ошибки «Session not found» нет.
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'queued' && m.session_id === 'remote:ses-1')).toBe(true);
      }, { timeout: 5000 });
      expect(received.some((m) => m.type === 'error')).toBe(false);
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('ADR-104 этап 3: remote:<id> + mode=steer — режим доезжает до backend, ack с mode_applied', async () => {
    const fetchMock = hybridFetchMock({
      modelsBody: modelsBodyWith([]),
      onOther: (url) => {
        if (url.includes('/prompt')) {
          // Удалённая сторона применила режим → 202 (ack без SSE).
          return jsonResponse({ status: 'steered', stream_id: 'st-1', pending_count: 1 }, 202);
        }
        return jsonResponse({}, 200);
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = await startServer({ defaultBackendUrl: BACKEND_URL });
    await app.handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
    const { ws: wsP, received } = connectCollecting(app.port, 'test-key');
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      ws.send(JSON.stringify({
        type: 'send_message',
        session_id: 'remote:ses-1',
        content: 'вмешайся',
        mode: 'steer',
      }));

      await vi.waitFor(() => {
        const promptCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/v2/sessions/ses-1/prompt'));
        expect(promptCall).toBeDefined();
      }, { timeout: 5000 });

      // Режим доехал до удалённой стороны (WS-путь больше его не теряет).
      const promptCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/v2/sessions/ses-1/prompt'))!;
      const rawBody = promptCall[1]?.body;
      const sentBody = typeof rawBody === 'string'
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : (JSON.parse(new TextDecoder().decode(rawBody as ArrayBuffer)) as Record<string, unknown>);
      expect(sentBody.mode).toBe('steer');

      // Клиент получил явный ответ: режим применён.
      await vi.waitFor(() => {
        const ack = received.find((m) => m.type === 'queued' && m.session_id === 'remote:ses-1');
        expect(ack).toBeDefined();
        expect(ack!.mode).toBe('steer');
        expect(ack!.mode_applied).toBe(true);
      }, { timeout: 5000 });
      expect(received.some((m) => m.type === 'error')).toBe(false);
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('ADR-104 этап 3: remote:<id> + mode=steer, удалённая сторона не применила → mode_applied: false', async () => {
    const fetchMock = hybridFetchMock({
      modelsBody: modelsBodyWith([]),
      onOther: (url) => {
        if (url.includes('/prompt')) {
          // Обычная очередь на удалённой стороне → SSE (200), режим не применён.
          return new Response('data: {"type":"stream.done"}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return jsonResponse({}, 200);
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = await startServer({ defaultBackendUrl: BACKEND_URL });
    await app.handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
    const { ws: wsP, received } = connectCollecting(app.port, 'test-key');
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      ws.send(JSON.stringify({
        type: 'send_message',
        session_id: 'remote:ses-1',
        content: 'вмешайся',
        mode: 'steer',
      }));

      await vi.waitFor(() => {
        const ack = received.find((m) => m.type === 'queued' && m.session_id === 'remote:ses-1');
        expect(ack).toBeDefined();
        expect(ack!.mode_applied).toBe(false);
      }, { timeout: 5000 });
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('remote:<id> без подключения → error «Удалённый сервер не подключён»', async () => {
    const app = await startServer({});
    const { ws: wsP, received } = connectCollecting(app.port, 'test-key');
    const ws = await wsP;

    try {
      // Ждём handshake-сообщение connected: сервер зарегистрировал on('message').
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      ws.send(JSON.stringify({
        type: 'send_message',
        session_id: 'remote:ses-1',
        content: 'привет',
      }));

      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'error' && (m.data as Record<string, unknown> | undefined)?.error === 'Удалённый сервер не подключён')).toBe(true);
      }, { timeout: 5000 });
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('ошибка backend на prompt → WS error в формате локальных ошибок', async () => {
    const fetchMock = hybridFetchMock({
      modelsBody: modelsBodyWith([]),
      onOther: (url) => {
        if (url.includes('/prompt')) {
          return jsonResponse({ error: { code: 'RATE_LIMITED', message: 'HTTP 429 (remote)' } }, 429);
        }
        return jsonResponse({}, 200);
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = await startServer({ defaultBackendUrl: BACKEND_URL });
    await app.handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
    const { ws: wsP, received } = connectCollecting(app.port, 'test-key');
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      ws.send(JSON.stringify({
        type: 'send_message',
        session_id: 'remote:ses-1',
        content: 'привет',
      }));

      await vi.waitFor(() => {
        const hasHttp429 = received.some(
          (m) => m.type === 'error'
            && String((m.data as Record<string, unknown> | undefined)?.error).includes('HTTP 429'),
        );
        expect(hasHttp429).toBe(true);
      }, { timeout: 5000 });
    } finally {
      ws.close();
      await app.close();
    }
  });
});

describe('createStandaloneApp: WS /ws/events аутентификация через cookie v3 (server-identity)', () => {
  function collect(ws: WebSocket): Array<Record<string, unknown>> {
    const received: Array<Record<string, unknown>> = [];
    ws.on('message', (raw: Buffer) => {
      try { received.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    return received;
  }

  /**
   * Открыть WS и начать собирать сообщения ДО установки соединения: сервер
   * шлёт 'connected' сразу после upgrade (после `await listSessions`), поэтому
   * listener вешаем заранее — иначе кадр может прийти между 'open' и подпиской
   * и потеряться (ws не буферизует пропущенные message).
   */
  function connectCollecting(
    port: number,
    headers: Record<string, string>,
  ): { ws: Promise<WebSocket>; received: Array<Record<string, unknown>> } {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, { headers });
    const received = collect(ws);
    const opened = new Promise<WebSocket>((resolve, reject) => {
      ws.on('open', () => resolve(ws));
      ws.on('error', reject);
    });
    return { ws: opened, received };
  }

  async function startServer(opts: { now?: () => number } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-ws-cookie-'));
    const handle = await createStandaloneApp({
      port: 0,
      dataDir: dir,
      apiKey: 'test-key',
      // B1: тестовый шов часов — срок cookie-сессии проверяется детерминированно.
      ...(opts.now ? { now: opts.now } : {}),
    });
    await new Promise<void>((resolve) => handle.server.listen(0, resolve));
    const address = handle.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
      dir,
      handle,
      server: handle.server,
      port,
      close: async () => {
        await handle.disconnectRemote?.().catch(() => {});
        await closeTestServer(handle.server);
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  }

  /** Собрать подписанную server-identity cookie v3 через setServerUserCookie. */
  function makeServerCookie(
    apiKey: string,
    user: ServerUserPayload,
    now?: () => number,
  ): string {
    let setCookie = '';
    const auth = createLocalAuth({ apiKey, ...(now ? { now } : {}) });
    auth.setServerUserCookie({
      req: { header: () => undefined },
      header: (name: string, value: string) => {
        if (name === 'Set-Cookie') setCookie = value;
      },
    } as unknown as Parameters<typeof auth.setServerUserCookie>[0], user);
    return setCookie.split(';')[0]!;
  }

  it('server-identity cookie v3 → соединение принимается (connected)', async () => {
    const app = await startServer();
    const cookie = makeServerCookie('test-key', { id: 'u-1', username: 'lucky', roles: ['USER'] });

    const { ws: wsP, received } = connectCollecting(app.port, { Cookie: cookie });
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('Bearer API-ключ по-прежнему работает (CLI/API)', async () => {
    const app = await startServer();
    const { ws: wsP, received } = connectCollecting(app.port, { Authorization: 'Bearer test-key' });
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('невалидная cookie / без авторизации → 401', async () => {
    const app = await startServer();
    try {
      const result = await new Promise<{ status?: number }>((resolve) => {
        const s = new WebSocket(`ws://127.0.0.1:${app.port}/ws/events?messageModel=2`, {
          headers: { Cookie: 'synth_session=invalid' },
        });
        s.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
        s.on('open', () => resolve({}));
        s.on('error', () => resolve({}));
      });
      expect(result.status).toBe(401);
    } finally {
      await app.close();
    }
  });

  // B1: долгоживущий канал переаутентифицируется на такте клиента (`ping`)
  // и закрывается кодом `4401` (UI по нему разлогинивает — B2). `1008` остаётся
  // несовместимостью модели сообщений и к сессии не относится.
  it('B1: истёкшая cookie-сессия → сервер закрывает канал кодом 4401', async () => {
    let nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const app = await startServer({ now: () => nowMs });
    const cookie = makeServerCookie(
      'test-key',
      { id: 'u-1', username: 'lucky', roles: ['USER'] },
      () => nowMs,
    );

    const { ws: wsP, received } = connectCollecting(app.port, { Cookie: cookie });
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      });

      // TTL по умолчанию 24 ч: уводим часы за его границу и шлём штатный `ping`.
      nowMs += 25 * 60 * 60 * 1000;
      ws.send(JSON.stringify({ type: 'ping' }));

      const { code, reason } = await closed;
      expect(code).toBe(4401);
      expect(reason).toBe('session expired');
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('B1: send_message после истечения не попадает в очередь (кадр не обрабатывается)', async () => {
    let nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const app = await startServer({ now: () => nowMs });
    const cookie = makeServerCookie(
      'test-key',
      { id: 'u-1', username: 'lucky', roles: ['USER'] },
      () => nowMs,
    );

    // Сессия создана до истечения (Bearer-ключ — вне срока жизни cookie).
    const created = await app.handle.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ws-expiry' }),
    });
    expect(created.status).toBe(201);
    const sessionId = ((await created.json()) as { id: string }).id;

    const { ws: wsP, received } = connectCollecting(app.port, { Cookie: cookie });
    const ws = await wsP;

    try {
      await vi.waitFor(() => {
        expect(received.some((m) => m.type === 'connected')).toBe(true);
      }, { timeout: 5000 });

      const closed = new Promise<void>((resolve) => { ws.once('close', () => resolve()); });
      nowMs += 25 * 60 * 60 * 1000;
      ws.send(JSON.stringify({ type: 'send_message', session_id: sessionId, content: 'после истечения' }));
      await closed;

      // Ни ack `queued`, ни записи в очереди/истории: кадр не обрабатывался вовсе.
      expect(received.some((m) => m.type === 'queued')).toBe(false);
      const messages = await app.handle.app.request(`/api/v2/sessions/${sessionId}/messages`, {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(messages.status).toBe(200);
      const body = (await messages.json()) as { messages?: unknown[] };
      expect(body.messages ?? []).toHaveLength(0);
    } finally {
      ws.close();
      await app.close();
    }
  });
});

describe('createStandaloneApp: HTTP-эндпоинты переноса проектов смонтированы (publish/fork-local)', () => {
  it('без runtime-подключения publish → 502 REMOTE_UNAVAILABLE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-transfer-mount-'));
    try {
      const { app } = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: 'test-key' });
      const res = await app.request('/api/v2/projects/local-proj/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('REMOTE_UNAVAILABLE');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без runtime-подключения fork-local → 502 REMOTE_UNAVAILABLE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-transfer-mount-'));
    try {
      const { app } = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: 'test-key' });
      const res = await app.request('/api/v2/projects/remote:abc/fork-local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('REMOTE_UNAVAILABLE');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: гибрид-статус и oidc_enabled (адрес не задан)', () => {
  it('гибрид включён, адрес не задан (hybridEnabled) → /hybrid/status enabled:true, serverConfigured:false; /auth/status oidc_enabled:true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-hybrid-addrnone-'));
    try {
      const { app } = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        // remote.enabled:true, но БЕЗ defaultBackendUrl/issuer/подключения.
        hybridEnabled: true,
      });

      const hybridRes = await app.request('/api/v2/hybrid/status');
      expect(hybridRes.status).toBe(200);
      expect(await hybridRes.json()).toMatchObject({ enabled: true, connected: false, serverConfigured: false });

      const authRes = await app.request('/auth/status');
      expect(authRes.status).toBe(200);
      expect(((await authRes.json()) as { oidc_enabled: boolean }).oidc_enabled).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без гибрида (нет hybridEnabled/адреса/подключения) → /hybrid/status enabled:false; /auth/status oidc_enabled:false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-nohybrid-'));
    try {
      const { app } = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      const hybridRes = await app.request('/api/v2/hybrid/status');
      expect(hybridRes.status).toBe(200);
      expect(await hybridRes.json()).toMatchObject({ enabled: false, connected: false, serverConfigured: false });

      const authRes = await app.request('/auth/status');
      expect(authRes.status).toBe(200);
      expect(((await authRes.json()) as { oidc_enabled: boolean }).oidc_enabled).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('managed/без standalone не затрагивается: defaultBackendUrl задан → serverConfigured:true, oidc_enabled:true (поле адреса скрыто)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-hybrid-addrknown-'));
    try {
      const { app } = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
      });

      const hybridRes = await app.request('/api/v2/hybrid/status');
      expect(hybridRes.status).toBe(200);
      expect(await hybridRes.json()).toMatchObject({ enabled: true, serverConfigured: true });

      const authRes = await app.request('/auth/status');
      expect(authRes.status).toBe(200);
      expect(((await authRes.json()) as { oidc_enabled: boolean }).oidc_enabled).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: серверные MCP-серверы гибрида (PROP-125)', () => {
  /** Ответ `/api/v2/meta` backend'а с признаком поддержки фичи. */
  const META_WITH_REMOTE_MCP = {
    messageModel: 2,
    eventSeq: true,
    replay: true,
    version: '0.0.0',
    features: { remoteMcp: true },
  };

  /** Один серверный MCP-сервер, включённый по умолчанию. */
  const REMOTE_SERVER = {
    name: 'playwright-mcp',
    type: 'stdio',
    origin: 'instance',
    trust: 'community',
    enabled: true,
    enabledByDefault: true,
    remoteMode: 'tools',
    status: 'up',
    toolCount: 3,
  };

  it('после connect серверный дефолт попадает в project.mcp и в knownServers панели', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-mcp-'));
    try {
      const fetchMock = hybridFetchMock({
        onOther: (url) => {
          if (url.includes('/api/v2/meta')) return jsonResponse(META_WITH_REMOTE_MCP);
          if (url.includes('/api/v2/mcp/remote/servers')) return jsonResponse([REMOTE_SERVER]);
          return jsonResponse({ error: 'not_found' }, 404);
        },
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });

      // Проект создан ДО подключения — серверных дефолтов на тот момент нет.
      const createRes = await handle.app.request('/api/v2/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({ name: 'Проект гибрида' }),
      });
      expect(createRes.status).toBe(201);
      const project = (await createRes.json()) as { id: string };

      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      // Авто-сид существующего проекта (PROP-125 §2, решение 7).
      const projectRes = await handle.app.request(`/api/v2/projects/${project.id}`, {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(projectRes.status).toBe(200);
      const body = (await projectRes.json()) as {
        mcp: { enabled: string[]; defaultOn: string[]; remoteSeeded?: string[] } | null;
      };
      expect(body.mcp?.enabled).toContain('playwright-mcp');
      expect(body.mcp?.defaultOn).toContain('playwright-mcp');
      expect(body.mcp?.remoteSeeded).toContain('playwright-mcp');

      // Панель проекта: серверный сервер виден в списке известных.
      const mcpRes = await handle.app.request(`/api/v2/projects/${project.id}/mcp`, {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(mcpRes.status).toBe(200);
      const mcpBody = (await mcpRes.json()) as {
        enabled: string[];
        defaultOn: string[];
        knownServers: string[];
      };
      expect(mcpBody.knownServers).toContain('playwright-mcp');
      expect(mcpBody.enabled).toContain('playwright-mcp');

      // Повторный коннект идемпотентен (маркер remoteSeeded).
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');
      const again = await handle.app.request(`/api/v2/projects/${project.id}`, {
        headers: { Authorization: 'Bearer test-key' },
      });
      const againBody = (await again.json()) as {
        mcp: { enabled: string[]; remoteSeeded?: string[] } | null;
      };
      expect(againBody.mcp?.enabled).toEqual(['playwright-mcp']);
      expect(againBody.mcp?.remoteSeeded).toEqual(['playwright-mcp']);

      // Новый проект, созданный ПОСЛЕ подключения, получает серверный дефолт
      // в сид (локальные + серверные дефолты объединяются).
      const newRes = await handle.app.request('/api/v2/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({ name: 'Новый проект гибрида' }),
      });
      expect(newRes.status).toBe(201);
      const newProject = (await newRes.json()) as {
        mcp: { enabled: string[]; defaultOn: string[] } | null;
      };
      expect(newProject.mcp?.enabled).toContain('playwright-mcp');
      expect(newProject.mcp?.defaultOn).toContain('playwright-mcp');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('legacy-проект без project.mcp: локальные серверы не выпадают из гейта', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-mcp-legacy-'));
    try {
      const fetchMock = hybridFetchMock({
        onOther: (url) => {
          if (url.includes('/api/v2/meta')) return jsonResponse(META_WITH_REMOTE_MCP);
          if (url.includes('/api/v2/mcp/remote/servers')) return jsonResponse([REMOTE_SERVER]);
          return jsonResponse({ error: 'not_found' }, 404);
        },
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
        // Локальный MCP-сервер инстанса (не включён по умолчанию — в сид новых
        // проектов не попадает, но остаётся доступным проекту).
        mcpServers: { 'local-srv': { type: 'stdio', command: 'node', args: ['local.js'] } },
      });

      // Legacy-проект: `project.mcp` отсутствует → проектный гейт не задан
      // (ADR-071) — доступны все серверы.
      const store = new ProjectStore({ dataDir: dir });
      const legacy = store.create('Legacy', 'local');
      await store.save(legacy);
      expect(legacy.mcp).toBeUndefined();

      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      const projectRes = await handle.app.request(`/api/v2/projects/${legacy.id}`, {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(projectRes.status).toBe(200);
      const body = (await projectRes.json()) as {
        mcp: { enabled: string[]; defaultOn: string[]; remoteSeeded?: string[] } | null;
      };
      // Локальный сервер не выпал (иначе он стал бы `project_disabled`).
      expect(body.mcp?.enabled).toContain('local-srv');
      expect(body.mcp?.enabled).toContain('playwright-mcp');
      // `defaultOn` — только серверный дефолт.
      expect(body.mcp?.defaultOn).toEqual(['playwright-mcp']);
      expect(body.mcp?.remoteSeeded).toEqual(['playwright-mcp']);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('старый backend без features.remoteMcp: фича выключена молча (снимок пуст)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-remote-mcp-off-'));
    try {
      const fetchMock = hybridFetchMock({
        onOther: (url) => {
          // Старый backend: `/api/v2/meta` без `features`, а состава серверов нет.
          if (url.includes('/api/v2/meta')) {
            return jsonResponse({ messageModel: 2, eventSeq: true, replay: true, version: '0.0.0' });
          }
          return jsonResponse({ error: 'not_found' }, 404);
        },
      });
      vi.stubGlobal('fetch', fetchMock);

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
        remoteLlm: 'server',
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      const mcpRes = await handle.app.request('/api/v2/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({ name: 'Проект без серверных MCP' }),
      });
      const project = (await mcpRes.json()) as { id: string; mcp: { enabled: string[] } | null };

      expect(project.mcp?.enabled ?? []).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: форвард work-роутов на удалённый backend (ADR-130)', () => {
  it('план удалённого проекта уходит на backend (проверка монтирования)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-work-forward-'));
    try {
      const seen: string[] = [];
      vi.stubGlobal('fetch', hybridFetchMock({
        onOther: (url) => {
          seen.push(url);
          return jsonResponse({ plan: { version: 7, columns: [], items: [] } });
        },
      }));

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      const res = await handle.app.request('/api/v2/projects/remote:abc/plan', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { plan: { version: number } };
      expect(body.plan.version).toBe(7);
      // Id без префикса `remote:` — форвард снимает префикс.
      expect(seen.some((u) => u.includes('/api/v2/projects/abc/plan'))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('список задач удалённой сессии уходит на backend (проверка монтирования)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-todos-forward-'));
    try {
      const seen: string[] = [];
      vi.stubGlobal('fetch', hybridFetchMock({
        onOther: (url) => {
          seen.push(url);
          return jsonResponse({ todos: [{ id: 't-1', content: 'шаг', status: 'pending', priority: 'medium' }] });
        },
      }));

      const handle = await createStandaloneApp({
        port: 0,
        dataDir: dir,
        apiKey: 'test-key',
        defaultBackendUrl: BACKEND_URL,
      });
      await handle.connectRemoteWithApiKey(BACKEND_URL, 'tok');

      const res = await handle.app.request('/api/v2/sessions/remote:abc/todos', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { todos: Array<{ id: string }> };
      expect(body.todos[0]?.id).toBe('t-1');
      expect(seen.some((u) => u.includes('/api/v2/sessions/abc/todos'))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('createStandaloneApp: SSE /api/v2/events (standalone, subscribeAll)', () => {
  it('доставляет событие сессии, созданной ПОСЛЕ подключения подписчика (ADR-089)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-sse-standalone-'));
    const abort = new AbortController();
    try {
      const handle = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      // Подписчик (внешний add-on) подключается до появления сессии.
      const res = await handle.app.request('/api/v2/events?messageModel=2', {
        headers: { Authorization: 'Bearer test-key' },
        signal: abort.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();

      // Сессия создана позже (аналог events-funnel: auto-bind/ephemeral во время
      // работы add-on'а). Per-session subscribe терял такие события — subscribeAll
      // обязан доставить.
      handle.eventBus.publish('ses-after-connect', 'turn.finished', { turnId: 't1', status: 'completed' });

      const chunk = await reader.read();
      const payload = decoder.decode(chunk.value);
      expect(payload).toContain('"sessionId":"ses-after-connect"');
      expect(payload).toContain('"turn.finished"');
    } finally {
      abort.abort();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
