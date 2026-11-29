import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { instructionsConfigSchema } from '@itphx/synth-shared/config';
import { createStandaloneApp, type StandaloneConfig } from './app.js';
import { matchesProxyPrefix } from './proxy.js';
import { clearRemoteTokenProviders } from '../providers/remote.js';

const BACKEND_URL = 'https://backend.test';
const API_KEY = 'admin-key';
const SERVER_USER = { id: 'u-1', username: 'lucky', roles: ['ADMIN', 'USER'] };

/**
 * Env-переменные, которые приложение читает **напрямую** при сборке
 * (`server/app.ts`, `server/app/deps.ts`, резолверы TLS/прокси из
 * `@itphx/synth-shared/config`). Пустая строка для всех них означает «не задано»
 * (`pickWithSource`/`envValue`), поэтому `stubEnv(..., '')` возвращает дефолты и
 * прогон перестаёт зависеть от окружения машины: `SYNTH_AUTH_DEBUG`/`SYNTH_API_KEY`
 * меняют режим аутентификации (`/api/v2/meta`) и ответы 401/200,
 * `SYNTH_METRICS_ENABLED` — набор middleware и коллекторов, `SYNTH_TLS_*` и
 * `SYNTH_PROXY_*` — политику egress (невалидный URL прокси в env роняет старт
 * fail-closed), `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY` подхватываются как
 * стандартный env прокси, `SYNTH_HOME` уводит раскладку плагинов из `dataDir`.
 */
const STARTUP_ENV_KEYS = [
  'SYNTH_AUTH_DEBUG',
  'SYNTH_API_KEY',
  'SYNTH_METRICS_ENABLED',
  'SYNTH_RESTART_MODE',
  'SYNTH_HOME',
  'SYNTH_STORAGE_BACKEND',
  'SYNTH_POSTGRES_DSN',
  'SYNTH_TLS_CA_FILE',
  'SYNTH_TLS_CA_PEM',
  'SYNTH_TLS_CERT_FILE',
  'SYNTH_TLS_KEY_FILE',
  'SYNTH_TLS_REJECT_UNAUTHORIZED',
  'SYNTH_PROXY_ENABLED',
  'SYNTH_PROXY_URL',
  'SYNTH_PROXY_HTTP_PROXY',
  'SYNTH_PROXY_HTTPS_PROXY',
  'SYNTH_PROXY_ALL_PROXY',
  'SYNTH_PROXY_NO_PROXY',
  'SYNTH_PROXY_PASSWORD',
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

/**
 * Поднятые приложения. `createStandaloneApp` запускает фоновые задачи
 * (планировщик, таймеры/будильники, выбор лидера, источник remote-MCP, метрики),
 * поэтому инстансы нужно гасить: иначе их работа продолжается во время соседних
 * тестов и делает прогон чувствительным к нагрузке.
 */
type AppHandle = Awaited<ReturnType<typeof createStandaloneApp>>;
const handles: AppHandle[] = [];

/** Остановить приложение (функции хэндла опциональны — вызываем безопасно). */
async function stopApp(handle: AppHandle): Promise<void> {
  await handle.disconnectRemote?.().catch(() => {});
  handle.stopScheduler?.();
  handle.stopTimerService?.();
  handle.stopLeader?.();
  handle.stopRemoteMcpSource?.();
  handle.stopMetrics?.();
  await handle.closeStorage?.().catch(() => {});
}

/**
 * Собрать standalone-приложение с изолированными путями гибрида.
 *
 * `remoteCredentialsPath`/`profilesPath` кладём в `dataDir` теста: иначе
 * приложение читает и пишет реальный `~/.config/synth` (XDG-дефолт,
 * `server/app.ts` → `RemoteConnection`, `server/app/hybrid-remote.ts`), и
 * результат зависит от домашнего каталога прогона и от соседних тестов.
 * Хэндл регистрируется для остановки в `afterEach`.
 */
async function startApp(config: StandaloneConfig): Promise<AppHandle> {
  const handle = await createStandaloneApp({
    ...config,
    remoteCredentialsPath: join(config.dataDir, 'credentials.json'),
    profilesPath: join(config.dataDir, 'profiles.json'),
  });
  handles.push(handle);
  return handle;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/**
 * fetch-роутер для runtime-подключения (connectRemoteWithApiKey) + проксируемых
 * запросов: /auth/status и /api/v2/models нужны самому подключению, остальные
 * URL уходят в handler теста.
 */
function apiKeyFetchRouter(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/auth/status')) {
      return Promise.resolve(jsonResponse({ authenticated: true, oidc_enabled: true, user: SERVER_USER }));
    }
    if (u.includes('/api/v2/models')) {
      return Promise.resolve(jsonResponse({ groups: [] }));
    }
    return Promise.resolve(handler(u, init));
  });
}

/** Поднять standalone app в гибриде и подключить его по API-ключу (runtime). */
async function makeHybridApp() {
  const dir = await mkdtemp(join(tmpdir(), 'synth-app-proxy-'));
  const handle = await startApp({
    port: 0,
    dataDir: dir,
    apiKey: 'test-key',
    defaultBackendUrl: BACKEND_URL,
    remoteLlm: 'server',
    // ADR-069: локальный роут `/api/v2/context/instructions` монтируется только
    // при заданной секции инструкций (`synth serve` передаёт её всегда).
    instructionsConfig: instructionsConfigSchema.parse({}),
  });
  await handle.connectRemoteWithApiKey(BACKEND_URL, API_KEY);
  return { dir, handle };
}

beforeEach(() => {
  for (const key of STARTUP_ENV_KEYS) vi.stubEnv(key, '');
});

/**
 * Запросы, ушедшие наружу **по этому пути** (фильтр по URL).
 *
 * Проверять «fetch не вызывался вовсе» (`fetchRouter.mock.calls.length === 0`)
 * нельзя: `fetch` подменён на уровне процесса (`vi.stubGlobal`), поэтому в счётчик
 * попадает и чужая фоновая активность — пробы/зеркало подключения, watcher'и,
 * таймеры соседних тестов. Такая проверка меряет нагрузку прогона, а не наш
 * запрос; локальность обработки — это «по этому пути наружу не ходили».
 */
function forwardedTo(fetchRouter: ReturnType<typeof apiKeyFetchRouter>, pathPrefix: string) {
  return fetchRouter.mock.calls.filter(([u]) => {
    try {
      return new URL(String(u)).pathname.startsWith(pathPrefix);
    } catch {
      return false;
    }
  });
}

afterEach(async () => {
  // Сначала гасим инстансы, затем снимаем подмены (см. `stopApp`).
  while (handles.length > 0) {
    await stopApp(handles.pop()!);
  }
  clearRemoteTokenProviders();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('matchesProxyPrefix: исключения из слепого прокси', () => {
  it('точный /api/v2/context/instructions локальный, остальной /context — проксируется', () => {
    expect(matchesProxyPrefix('/api/v2/context/instructions')).toBe(false);
    expect(matchesProxyPrefix('/api/v2/context/files')).toBe(true);
    expect(matchesProxyPrefix('/api/v2/context')).toBe(true);
    expect(matchesProxyPrefix('/api/v2/audit')).toBe(true);
    expect(matchesProxyPrefix('/api/v2/settings')).toBe(false);
  });
});

describe('createStandaloneApp: прокси серверных роутов (runtime-подключение)', () => {
  it('GET /api/v2/audit форвардится на backend с Bearer-токеном, ответ возвращается как есть', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({
      entries: [{ id: 'a1', action: 'login' }],
    }, 200, { 'x-upstream': 'yes' }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/audit', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-upstream')).toBe('yes');
      expect(await res.json()).toEqual({ entries: [{ id: 'a1', action: 'login' }] });

      const auditCall = fetchRouter.mock.calls.find(([u]) => String(u).includes('/api/v2/audit'))!;
      expect(auditCall).toBeDefined();
      const [url, init] = auditCall;
      expect(url).toBe(`${BACKEND_URL}/api/v2/audit`);
      expect(init!.method).toBe('GET');
      expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('query-строка и JSON-тело POST пробрасываются (POST /api/v2/llm)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/llm/chat/completions?stream=false', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });

      const llmCall = fetchRouter.mock.calls.find(([u]) => String(u).includes('/api/v2/llm'))!;
      const [url, init] = llmCall;
      expect(url).toBe(`${BACKEND_URL}/api/v2/llm/chat/completions?stream=false`);
      expect(init!.method).toBe('POST');
      const sentBody = new TextDecoder().decode(init!.body as ArrayBuffer);
      expect(sentBody).toBe(JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }));
      expect((init!.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('локальный /api/v2/settings не форвардится (next() до локального роута)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/settings/workspace', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const forwarded = fetchRouter.mock.calls.filter(([u]) => String(u).includes('/api/v2/settings'));
      expect(forwarded).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('401 от backend проксируется как есть, формат ошибки сохраняется', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({
      error: { code: 'FORBIDDEN', message: 'Недостаточно прав' },
    }, 403));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/audit', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'Недостаточно прав' } });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('сетевая ошибка → 502 OFFLINE в формате {error:{code,message}}', async () => {
    // connectRemoteWithApiKey проходит, но проксируемые запросы падают сетью.
    const fetchRouter = apiKeyFetchRouter(() => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/providers', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('OFFLINE');
      expect(body.error.message).toContain('Сервер недоступен');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без подключения → next(): /api/v2/audit обслуживается локально, fetch не вызывается', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const dir = await mkdtemp(join(tmpdir(), 'synth-app-proxy-none-'));
    try {
      const { app } = await startApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      const res = await app.request('/api/v2/audit', {
        headers: { Authorization: 'Bearer test-key' },
      });
      // Аудит LLM Gateway переехал в core-фабрику и обслуживается локально
      // (пустой журнал — файла ещё нет). Прокси без подключения не перехватывает.
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: unknown[]; total: number };
      expect(body.entries).toEqual([]);
      expect(body.total).toBe(0);
      expect(forwardedTo(fetchRouter, '/api/v2/audit')).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без подключения → /api/v2/providers работает локально (прокси не перехватывает)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const dir = await mkdtemp(join(tmpdir(), 'synth-app-proxy-local-providers-'));
    try {
      const { app } = await startApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      const res = await app.request('/api/v2/providers', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      expect(forwardedTo(fetchRouter, '/api/v2/providers')).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('nested GET /api/v2/agents/:id/ssh-keys форвардится (Bearer, ответ/заголовки как есть)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse(
      [{ id: 'k1', name: 'deploy-key' }],
      200,
      { 'x-upstream': 'yes' },
    ));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/agents/a1/ssh-keys', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-upstream')).toBe('yes');
      expect(await res.json()).toEqual([{ id: 'k1', name: 'deploy-key' }]);

      const call = fetchRouter.mock.calls.find(([u]) => String(u).includes('/api/v2/agents/a1/ssh-keys'))!;
      expect(call).toBeDefined();
      const [url, init] = call;
      expect(url).toBe(`${BACKEND_URL}/api/v2/agents/a1/ssh-keys`);
      expect(init!.method).toBe('GET');
      expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('nested POST и DELETE /api/v2/agents/:id/ssh-keys тоже форвардятся', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      await app.request('/api/v2/agents/a1/ssh-keys', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'k', privateKey: 'KEY' }),
      });
      await app.request('/api/v2/agents/a1/ssh-keys/k1', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test-key' },
      });

      const postCall = fetchRouter.mock.calls.find(
        ([u, init]) => String(u).includes('/api/v2/agents/a1/ssh-keys') && init?.method === 'POST',
      )!;
      expect(postCall).toBeDefined();
      expect(postCall[0]).toBe(`${BACKEND_URL}/api/v2/agents/a1/ssh-keys`);
      expect((postCall[1]!.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);

      const deleteCall = fetchRouter.mock.calls.find(
        ([u, init]) => String(u).includes('/api/v2/agents/a1/ssh-keys/k1') && init?.method === 'DELETE',
      )!;
      expect(deleteCall).toBeDefined();
      expect(deleteCall[0]).toBe(`${BACKEND_URL}/api/v2/agents/a1/ssh-keys/k1`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('/api/v2/agents остаётся локальным при наличии remote-подключения (не форвардится)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/agents', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { agents: unknown[] };
      expect(Array.isArray(body.agents)).toBe(true);

      const forwarded = fetchRouter.mock.calls.filter(([u]) => {
        try {
          return new URL(String(u)).pathname.startsWith('/api/v2/agents');
        } catch {
          return false;
        }
      });
      expect(forwarded).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('GET /api/v2/context/instructions в гибриде обрабатывается локально (400), не проксируется', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/context/instructions', {
        headers: { Authorization: 'Bearer test-key' },
      });
      // Роут смонтирован локально и валидирует обязательный scope.
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');

      const forwarded = fetchRouter.mock.calls.filter(
        ([u]) => String(u).includes('/api/v2/context/instructions'),
      );
      expect(forwarded).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('без подключения → nested ssh-keys обслуживается локально (прокси не перехватывает)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const dir = await mkdtemp(join(tmpdir(), 'synth-app-proxy-local-nested-'));
    try {
      const { app } = await startApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      const res = await app.request('/api/v2/agents/a1/ssh-keys', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
      // Локальность — это «по этому пути наружу не ходили», а не «fetch молчал
      // весь тест»: счётчик общий на процесс и включает чужую фоновую активность.
      expect(forwardedTo(fetchRouter, '/api/v2/agents/a1/ssh-keys')).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

/**
 * Признак `features.users` в `GET /api/v2/meta` (ADR-118 §8): инстанс сам
 * объявляет, обслуживает ли он `/api/v2/users*` (управление пользователями).
 */
describe('createStandaloneApp: признак features.users в /api/v2/meta', () => {
  it('чистый standalone — features.users === false (маршрута /api/v2/users нет)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-app-meta-standalone-'));
    try {
      const { app } = await startApp({ port: 0, dataDir: dir, apiKey: 'test-key' });

      const res = await app.request('/api/v2/meta', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { features?: { users?: boolean } };
      expect(body.features?.users).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('гибрид с подключённым backend — features.users === true (прокси /api/v2/users работает)', async () => {
    const fetchRouter = apiKeyFetchRouter(() => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchRouter);

    const { dir, handle } = await makeHybridApp();
    const { app } = handle;
    try {
      const res = await app.request('/api/v2/meta', {
        headers: { Authorization: 'Bearer test-key' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { features?: { users?: boolean } };
      expect(body.features?.users).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
