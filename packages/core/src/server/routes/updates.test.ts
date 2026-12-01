// ADR-133: тесты HTTP-контура обновлений — `?force=1`, канал, admission-гейт,
// рестарт после установки. Сеть/установка/рестарт инжектируются.
import { describe, expect, it, vi } from 'vitest';
import type { AuthKit } from '../../auth/local.js';
import { MemoryMaintenanceAuditRepository } from '../../storage/memory/index.js';
import { UpdateApplyService, type NpmChildProcess } from '../../maintenance/apply-service.js';
import { createUpdateRoutes, openApplyStream } from './updates.js';
import type {
  UpdateApplyEvent,
  UpdateApplySnapshot,
} from '../../maintenance/apply-service.js';

const { checkMock, latestMock, versionsMock } = vi.hoisted(() => ({
  checkMock: vi.fn(),
  latestMock: vi.fn(),
  versionsMock: vi.fn(),
}));

/**
 * Шапка лога установки: её кладёт в `lines` **сервер** (клиент не реконструирует):
 * сообщение операции и фактический argv дочернего npm.
 */
function headerLines(npmVersion = '10.9.0'): string[] {
  return [
    'Установка @itphx/synth@1.2.3 (канал stable, реестр https://registry.npmjs.org)...',
    '$ npm install -g @itphx/synth@1.2.3 --@itphx:registry=https://registry.npmjs.org --prefer-online' +
      (npmVersion ? ` (npm ${npmVersion})` : ''),
  ];
}

vi.mock('../../update-checker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../update-checker.js')>();
  return {
    ...actual,
    checkForUpdates: checkMock,
    fetchLatestVersion: latestMock,
    fetchAvailableVersions: versionsMock,
  };
});

/** Pass-through guard (RBAC тестирует backend отдельно). */
const auth = {
  requireAuth: async (_c: unknown, next: () => Promise<void>) => next(),
} as unknown as AuthKit;

/** Разбор SSE-тела в массив событий. */
function parseEvents(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data: '))
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as Record<string, unknown>);
}

describe('GET /api/v2/updates/check (ADR-133)', () => {
  it('прокидывает force=1 и channel=beta в проверку', async () => {
    checkMock.mockResolvedValue({
      currentVersion: '0.13.7',
      latestVersion: '0.14.0-beta.1',
      channel: 'beta',
      prerelease: true,
      registry: 'https://git.itphx.ru/api/packages/itphx/npm',
      hasUpdate: true,
      checkedAt: '2026-01-01T00:00:00.000Z',
    });

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      updates: { betaRegistry: 'https://git.itphx.ru/api/packages/itphx/npm/' },
    });
    const res = await app.request('/check?channel=beta&force=1');

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.channel).toBe('beta');
    expect(checkMock).toHaveBeenCalledWith('/tmp/unused', {
      channel: 'beta',
      updates: { betaRegistry: 'https://git.itphx.ru/api/packages/itphx/npm/' },
      force: true,
    });
  });

  it('невалидный channel → 400', async () => {
    const app = createUpdateRoutes(auth, '/tmp/unused');
    const res = await app.request('/check?channel=nightly');
    expect(res.status).toBe(400);
  });

  it('сетевая ошибка → 502 UPDATE_CHECK_FAILED', async () => {
    checkMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const app = createUpdateRoutes(auth, '/tmp/unused');
    const res = await app.request('/check?force=1');
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UPDATE_CHECK_FAILED');
  });
});

describe('POST /api/v2/updates/apply (ADR-133)', () => {
  it('admission-гейт: supported:false → 409 UPDATE_UNSUPPORTED', async () => {
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: false, reason: 'container' }),
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; reason?: string } };
    expect(body.error.code).toBe('UPDATE_UNSUPPORTED');
    expect(body.error.reason).toBe('container');
    expect(latestMock).not.toHaveBeenCalled();
  });

  it('restart:true при поддержанном рестарте → restartScheduled:true', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const requestRestart = vi.fn(async () => ({ accepted: true }));

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async () => 0,
      getRestartStatus: () => ({ supported: true }),
      requestRestart,
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restart: true }),
    });

    expect(res.status).toBe(200);
    const events = parseEvents(await res.text());
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ version: '1.2.3', restartScheduled: true });
    // Рестарт запрашивается после `done` (микрозадача после закрытия потока).
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requestRestart).toHaveBeenCalledTimes(1);
  });

  it('restart:true без поддержки → restartScheduled:false, рестарт не запрашивается', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const requestRestart = vi.fn(async () => ({ accepted: false }));

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async () => 0,
      getRestartStatus: () => ({ supported: false }),
      requestRestart,
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restart: true }),
    });

    const events = parseEvents(await res.text());
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ restartScheduled: false });
    expect(requestRestart).not.toHaveBeenCalled();
  });

  it('явная версия вне реестра канала → 400', async () => {
    versionsMock.mockResolvedValue(['1.0.0']);
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9' }),
    });
    expect(res.status).toBe(400);
  });

  it('dist-tag вместо версии → 400', async () => {
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 'beta' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('RBAC-граница /api/v2/updates (инвариант 16)', () => {
  /** Guard, который всегда отказывает (как `requirePermission('ADMIN')` для USER). */
  const forbidden = (async (c: { json: (body: unknown, status: 403) => Response }) =>
    c.json({ error: { code: 'FORBIDDEN' } }, 403)) as never;

  it('readGuard: /check → 403, проверка не вызывается', async () => {
    checkMock.mockClear();
    const app = createUpdateRoutes(auth, '/tmp/unused', {}, { readGuard: forbidden });
    const res = await app.request('/check?force=1');
    expect(res.status).toBe(403);
    expect(checkMock).not.toHaveBeenCalled();
  });

  it('writeGuard: /apply → 403, версия не запрашивается и установка не идёт', async () => {
    latestMock.mockClear();
    versionsMock.mockClear();
    const npmInstall = vi.fn(async () => 0);
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall,
    }, { writeGuard: forbidden });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(latestMock).not.toHaveBeenCalled();
    expect(versionsMock).not.toHaveBeenCalled();
    expect(npmInstall).not.toHaveBeenCalled();
  });

  it('дефолт без opts — прежнее поведение: guard = auth.requireAuth', async () => {
    const deniedAuth = { requireAuth: forbidden } as unknown as AuthKit;
    checkMock.mockClear();
    const app = createUpdateRoutes(deniedAuth, '/tmp/unused');
    expect((await app.request('/check')).status).toBe(403);
    expect((await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(403);
    expect(checkMock).not.toHaveBeenCalled();
  });
});

/**
 * ADR-099 × ADR-133: установка идёт через внешний npm, который не наследует
 * доверие TLS/прокси инстанса. Проверяем env/argv дочернего процесса и
 * диагностику провала (инцидент: TLS-ошибка маскировалась под `ETARGET`).
 */
describe('POST /api/v2/updates/apply: env npm и диагностика', () => {
  const applyBody = JSON.stringify({});

  it('env дочернего npm содержит NODE_EXTRA_CA_CERTS, argv — --prefer-online', async () => {
    latestMock.mockResolvedValue('1.2.3');
    let captured: { args: string[]; env: Record<string, string> } | undefined;

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmEnvironment: async () => ({ NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/corp-ca.pem' }),
      npmVersion: async () => '10.9.0',
      npmInstall: async (_version, _registry, context) => {
        captured = context;
        return 0;
      },
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: applyBody,
    });

    expect(captured?.env.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/corp-ca.pem');
    expect(captured?.args).toContain('--prefer-online');
    // Scoped-ключ реестра сохранён (публичные зависимости — из npm по умолчанию).
    expect(captured?.args).toContain('--@itphx:registry=https://registry.npmjs.org');

    const start = parseEvents(await res.text()).find((e) => e.type === 'start');
    expect(start?.command).toBe(
      'npm install -g @itphx/synth@1.2.3 --@itphx:registry=https://registry.npmjs.org --prefer-online',
    );
    expect(start?.npmVersion).toBe('10.9.0');
  });

  it('без TLS-настроек env пустой, start без npmVersion (поведение прежнее)', async () => {
    latestMock.mockResolvedValue('1.2.3');
    let captured: { args: string[]; env: Record<string, string> } | undefined;

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async (_version, _registry, context) => {
        captured = context;
        return 0;
      },
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: applyBody,
    });

    expect(captured?.env).toEqual({});
    const start = parseEvents(await res.text()).find((e) => e.type === 'start');
    expect(start?.command).toContain('--prefer-online');
    expect(start).not.toHaveProperty('npmVersion');
  });

  it('stderr с SELF_SIGNED_CERT_IN_CHAIN → понятная ошибка и update.failed в аудите', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const audit = new MemoryMaintenanceAuditRepository();

    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      audit,
      npmInstall: async () => ({
        code: 1,
        stderr: '22 http fetch GET https://git.itphx.ru -- attempt 1 failed with SELF_SIGNED_CERT_IN_CHAIN',
      }),
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: applyBody,
    });

    const error = parseEvents(await res.text()).find((e) => e.type === 'error');
    expect(error?.message).toContain('SELF_SIGNED_CERT_IN_CHAIN');
    expect(error?.message).toContain('security.tls / NODE_EXTRA_CA_CERTS');
    expect(error?.message).toContain('не доверяет сертификату реестра');

    // Аудит пишется после закрытия потока.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const list = await audit.list();
    expect(list.map((e) => e.op)).toEqual(['update.failed']);
    expect(list[0]!.error).toContain('SELF_SIGNED_CERT_IN_CHAIN');
  });

  it('ETARGET остаётся отдельной причиной (сырое «код 1» не подменяет её)', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async () => ({
        code: 1,
        stderr: 'npm error code ETARGET\nnpm error notarget No matching version found',
      }),
    });
    const res = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: applyBody,
    });

    const error = parseEvents(await res.text()).find((e) => e.type === 'error');
    expect(error?.message).toContain('ETARGET');
    expect(error?.message).not.toContain('security.tls');
  });
});

/**
 * ADR-133: установка — **фоновая операция**. Поток SSE — только подписчик:
 * обрыв соединения (уход из раздела настроек, закрытие вкладки) не убивает
 * дочерний npm, состояние читается `GET /apply/status`, отмена — явная.
 */
describe('фоновая установка: status/cancel/догон (ADR-133)', () => {
  const applyRequest = (signal?: AbortSignal): Request =>
    new Request('http://localhost/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      ...(signal ? { signal } : {}),
    });

  /** Управляемый «дочерний npm»: тест сам эмитит вывод и закрывает процесс. */
  function fakeChild(): {
    child: NpmChildProcess;
    kill: ReturnType<typeof vi.fn>;
    stdout: (chunk: string) => void;
    close: (code: number) => void;
  } {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let onStdout: ((chunk: Buffer | string) => void) | null = null;
    const kill = vi.fn(() => true);
    const child = {
      stdout: {
        on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
          onStdout = cb;
          return child.stdout;
        },
      },
      stderr: { on: () => child.stderr },
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
        return child;
      },
      kill,
    };
    return {
      child: child as unknown as NpmChildProcess,
      kill,
      stdout: (chunk) => onStdout?.(chunk),
      close: (code) => {
        for (const cb of listeners.get('close') ?? []) cb(code);
      },
    };
  }

  it('GET /apply/status: idle → running → done (с хвостом вывода)', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, stdout, close } = fakeChild();
    const service = new UpdateApplyService({
      spawn: () => child,
      npmVersion: async () => '10.9.0',
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const idle = await app.request('/apply/status');
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ state: 'idle', lines: [] });

    const stream = await app.request(applyRequest());
    expect(stream.status).toBe(200);
    // Клиент не читает поток (ушёл из раздела) — отписываемся.
    await stream.body?.cancel().catch(() => undefined);

    stdout('added 1 package\n');
    const running = (await (await app.request('/apply/status')).json()) as Record<string, unknown>;
    // Лог начинается шапкой: она формируется на сервере, а не клиентом.
    expect(running).toMatchObject({
      state: 'running',
      version: '1.2.3',
      lines: [...headerLines(), 'added 1 package'],
    });

    close(0);
    await vi.waitFor(async () => {
      const done = (await (await app.request('/apply/status')).json()) as Record<string, unknown>;
      expect(done.state).toBe('done');
    });
    const done = (await (await app.request('/apply/status')).json()) as Record<string, unknown>;
    expect(done.restartScheduled).toBe(false);
  });

  it('повторный POST во время running — догон текущей операции, второй npm не стартует', async () => {
    latestMock.mockResolvedValue('1.2.3');
    latestMock.mockClear();
    const { child, stdout, close } = fakeChild();
    const service = new UpdateApplyService({
      spawn: () => child,
      npmVersion: async () => '10.9.0',
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const first = await app.request(applyRequest());
    expect(first.status).toBe(200);
    await first.body?.cancel().catch(() => undefined);

    stdout('added 1 package\n');
    stdout('added 2 packages\n');

    const second = await app.request(applyRequest());
    expect(second.status).toBe(200);
    // Версия/реестр повторно не запрашиваются: операция уже разрешена.
    expect(latestMock).toHaveBeenCalledTimes(1);

    close(0);
    const events = parseEvents(await second.text());
    expect(events[0]).toMatchObject({
      type: 'start',
      version: '1.2.3',
      channel: 'stable',
      npmVersion: '10.9.0',
    });
    expect(events[0]!.command).toContain('--prefer-online');
    // Накопленный лог приходит **одним** кадром `snapshot` (догон прогресса),
    // а не повтором `progress` — потерянный кадр оставлял у клиента пустой лог.
    expect(events[1]).toMatchObject({
      type: 'snapshot',
      lines: [...headerLines(), 'added 1 package', 'added 2 packages'],
    });
    expect(events.filter((event) => event.type === 'progress')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'done', version: '1.2.3' });
  });

  it('POST /apply/cancel: SIGTERM идёт установке; при простое — 200 state:idle', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, kill } = fakeChild();
    const service = new UpdateApplyService({
      spawn: () => child,
      npmVersion: async () => '10.9.0',
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const idle = await app.request('/apply/cancel', { method: 'POST' });
    expect(idle.status).toBe(200);
    expect(await idle.json()).toMatchObject({ state: 'idle' });
    expect(kill).not.toHaveBeenCalled();

    const stream = await app.request(applyRequest());
    await stream.body?.cancel().catch(() => undefined);

    const cancelled = await app.request('/apply/cancel', { method: 'POST' });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ state: 'cancelled' });
    expect(kill).toHaveBeenCalledWith('SIGTERM');

    // Идемпотентность: повторная отмена не шлёт второй SIGTERM.
    const again = await app.request('/apply/cancel', { method: 'POST' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ state: 'cancelled' });
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('обрыв HTTP-запроса не убивает npm: установка доходит до done и пишется в аудит', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const audit = new MemoryMaintenanceAuditRepository();
    const { child, kill, close } = fakeChild();
    const service = new UpdateApplyService({
      spawn: () => child,
      audit,
      npmVersion: async () => '10.9.0',
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const abort = new AbortController();
    const res = await app.request(applyRequest(abort.signal));
    expect(res.status).toBe(200);

    // Клиент оборвал соединение (ушёл из раздела настроек).
    abort.abort();
    await res.body?.cancel().catch(() => undefined);
    expect(kill).not.toHaveBeenCalled();
    expect(service.getSnapshot().state).toBe('running');

    close(0);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));
    await vi.waitFor(async () => {
      const list = await audit.list();
      expect(list.map((entry) => entry.op)).toEqual(['update.applied']);
    });
    expect(kill).not.toHaveBeenCalled();
  });
});

/**
 * D3: **подписка ≠ запуск**. `GET /apply/stream` отдаёт поток текущей/последней
 * операции и никогда не стартует npm — иначе гонка «снапшот `running`, установка
 * уже завершилась» приводила бы ко второму `npm install`.
 */
describe('GET /api/v2/updates/apply/stream: поток без запуска (ADR-133)', () => {
  it('при idle установка не запускается (пустой поток, npm не зовётся)', async () => {
    const npmInstall = vi.fn(async () => 0);
    latestMock.mockClear();
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall,
    });

    const res = await app.request('/apply/stream');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(await res.text()).toBe('');
    expect(npmInstall).not.toHaveBeenCalled();
    expect(latestMock).not.toHaveBeenCalled();
  });

  it('при running отдаёт поток текущей операции с догоном и второй npm не стартует', async () => {
    latestMock.mockResolvedValue('1.2.3');
    latestMock.mockClear();
    // Управляемый «дочерний npm»: вывод эмитит тест.
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const stdoutHandler: { fn: ((chunk: Buffer | string) => void) | null } = { fn: null };
    const child = {
      stdout: {
        on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
          stdoutHandler.fn = cb;
          return child.stdout;
        },
      },
      stderr: { on: () => child.stderr },
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
        return child;
      },
      kill: vi.fn(() => true),
    } as unknown as NpmChildProcess;
    const service = new UpdateApplyService({
      spawn: () => child,
      npmVersion: async () => '10.9.0',
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const started = await app.request('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    await started.body?.cancel().catch(() => undefined);
    stdoutHandler.fn?.('added 1 package\n');
    expect(latestMock).toHaveBeenCalledTimes(1);

    const stream = await app.request('/apply/stream');
    expect(stream.status).toBe(200);
    for (const cb of listeners.get('close') ?? []) cb(0);

    const events = parseEvents(await stream.text());
    expect(events[0]).toMatchObject({ type: 'start', version: '1.2.3' });
    expect(events[1]).toMatchObject({
      type: 'snapshot',
      lines: [...headerLines(), 'added 1 package'],
    });
    expect(events.slice(2, -1)).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'done', version: '1.2.3' });
    // Подписка версию/реестр не запрашивает и установку не запускает.
    expect(latestMock).toHaveBeenCalledTimes(1);
  });

  it('readGuard: /apply/stream → 403', async () => {
    const forbidden = (async (c: { json: (body: unknown, status: 403) => Response }) =>
      c.json({ error: { code: 'FORBIDDEN' } }, 403)) as never;
    const app = createUpdateRoutes(auth, '/tmp/unused', {}, { readGuard: forbidden });
    const res = await app.request('/apply/stream');
    expect(res.status).toBe(403);
  });
});

/**
 * Догон без дублей: накопленный хвост уходит **одним** кадром `snapshot` (а не
 * повтором `progress`), live-строки — только новыми кадрами.
 */
describe('SSE-контракт догона: кадр snapshot (без дублей прогресса)', () => {
  /** Управляемый «дочерний npm»: тест эмитит вывод и закрывает процесс. */
  function controllableChild(): {
    child: NpmChildProcess;
    stdout: (chunk: string) => void;
    close: (code: number) => void;
  } {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let onStdout: ((chunk: Buffer | string) => void) | null = null;
    const child = {
      stdout: {
        on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
          onStdout = cb;
          return child.stdout;
        },
      },
      stderr: { on: () => child.stderr },
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
        return child;
      },
      kill: vi.fn(() => true),
    } as unknown as NpmChildProcess;
    return {
      child,
      stdout: (chunk) => onStdout?.(chunk),
      close: (code) => {
        for (const cb of listeners.get('close') ?? []) cb(code);
      },
    };
  }

  const applyPost = (): Request =>
    new Request('http://localhost/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

  it('живая операция: start + один snapshot с хвостом + только новые live-кадры', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, stdout, close } = controllableChild();
    const service = new UpdateApplyService({ spawn: () => child, npmVersion: async () => '10.9.0' });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const started = await app.request(applyPost());
    await started.body?.cancel().catch(() => undefined);
    stdout('added 1 package\n');

    const stream = await app.request('/apply/stream');
    // Новая строка появляется **после** подписки (live-кадр).
    stdout('added 2 packages\n');
    close(0);

    const events = parseEvents(await stream.text());
    expect(events.map((event) => event.type)).toEqual([
      'start',
      'snapshot',
      'progress',
      'done',
    ]);
    expect(events[1]).toEqual({ type: 'snapshot', lines: [...headerLines(), 'added 1 package'] });
    // Накопленная строка пришла только снапшотом — дубля в `progress` нет.
    expect(events[2]).toEqual({ type: 'progress', data: 'added 2 packages' });
  });

  it('терминальное состояние: start + snapshot + финальный кадр', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, stdout, close } = controllableChild();
    const service = new UpdateApplyService({ spawn: () => child, npmVersion: async () => '10.9.0' });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const started = await app.request(applyPost());
    await started.body?.cancel().catch(() => undefined);
    stdout('added 1 package\n');
    close(0);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));

    const events = parseEvents(await (await app.request('/apply/stream')).text());
    expect(events.map((event) => event.type)).toEqual(['start', 'snapshot', 'done']);
    expect(events[1]).toEqual({
      type: 'snapshot',
      lines: [...headerLines(), 'added 1 package'],
    });
    expect(events[2]).toMatchObject({ type: 'done', version: '1.2.3' });
  });

  /**
   * Баг владельца: «в логе обновления вообще ничего не отображается». Шапку
   * собирал клиент из кадра `start`, а первый же (пустой на старте) `snapshot`
   * стирал лог. Теперь шапка — часть серверного `lines`: первый кадр
   * собственного запуска уже содержит её.
   */
  it('собственный запуск: start + snapshot, первая строка snapshot.lines — шапка', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, stdout, close } = controllableChild();
    const service = new UpdateApplyService({ spawn: () => child, npmVersion: async () => '10.9.0' });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const res = await app.request(applyPost());
    // npm ещё ничего не вывел — лог всё равно не пуст: в нём шапка.
    stdout('added 1 package\n');
    close(0);

    const events = parseEvents(await res.text());
    expect(events.map((event) => event.type)).toEqual(['start', 'snapshot', 'progress', 'done']);
    expect(events[1]).toEqual({ type: 'snapshot', lines: headerLines() });
    expect(events[2]).toEqual({ type: 'progress', data: 'added 1 package' });
  });

  /**
   * O2 (найдено верификацией): шапка писалась только после `await
   * detectNpmVersion()` (~100 мс), а состояние `running` и `lines: []` ставились
   * синхронно. Подписка в этом окне (вторая вкладка, возврат в раздел) получала
   * пустой `snapshot.lines` и оставалась без шапки — тот же симптом «пустой лог».
   */
  it('подписка в окне до ответа npm --version: snapshot.lines уже не пуст и начинается шапкой', async () => {
    latestMock.mockResolvedValue('1.2.3');
    let release: ((version: string | undefined) => void) | undefined;
    const { child, close } = controllableChild();
    const spawnMock = vi.fn(() => child);
    const service = new UpdateApplyService({
      spawn: spawnMock,
      npmVersion: () =>
        new Promise<string | undefined>((resolve) => {
          release = resolve;
        }),
    });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    // Собственный запуск: тело ответа не читаем — интересно окно до версии npm.
    const applying = app.request(applyPost());
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('running'));

    // Подписка (resume/вторая вкладка) приходит до того, как `npm --version` ответил.
    const stream = await app.request('/apply/stream');
    expect(service.getSnapshot().npmVersion).toBeUndefined();

    release?.('10.9.0');
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    close(0);
    await applying;

    const events = parseEvents(await stream.text());
    const snapshots = events.filter((event) => event.type === 'snapshot');
    expect(snapshots).toHaveLength(1);
    const lines = snapshots[0]!.lines as string[];
    // Регресс O2: лог не пуст — первая строка шапка (без суффикса: версии ещё не было).
    expect(lines.length).toBeGreaterThan(0);
    expect(lines).toEqual(headerLines(''));
    // Поля кадра `start` не менялись: версия npm приходит им же, когда ответит диагностика.
    const starts = events.filter((event) => event.type === 'start');
    expect(starts[0]).toMatchObject({ command: expect.stringContaining('--prefer-online') });
    expect(starts.at(-1)).toMatchObject({ npmVersion: '10.9.0' });
  });

  it('догон после переподключения: шапка ровно один раз (без дублей)', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const { child, stdout, close } = controllableChild();
    const service = new UpdateApplyService({ spawn: () => child, npmVersion: async () => '10.9.0' });
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      applyService: service,
    });

    const started = await app.request(applyPost());
    await started.body?.cancel().catch(() => undefined);
    stdout('added 1 package\n');

    // Переподключение (новая вкладка/возврат в раздел): тот же лог с шапкой.
    const reconnected = await app.request('/apply/stream');
    close(0);

    const events = parseEvents(await reconnected.text());
    const snapshots = events.filter((event) => event.type === 'snapshot');
    expect(snapshots).toHaveLength(1);
    const lines = snapshots[0]!.lines as string[];
    expect(lines.slice(0, 2)).toEqual(headerLines());
    // Шапка не дублируется ни `start`-кадром в логе, ни повтором в снапшоте.
    expect(lines.filter((line) => line.startsWith('Установка '))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('$ '))).toHaveLength(1);
    expect(lines).toEqual([...headerLines(), 'added 1 package']);
  });

  it('успешная установка отмечается в кэше проверки (markApplied); провал — нет', async () => {
    latestMock.mockResolvedValue('1.2.3');
    const markApplied = vi.fn(async () => true);
    const app = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async () => 0,
      markApplied,
    });

    const ok = await app.request(applyPost());
    await ok.text();
    await vi.waitFor(() => expect(markApplied).toHaveBeenCalledTimes(1));
    expect(markApplied).toHaveBeenCalledWith({ channel: 'stable', version: '1.2.3' });

    // Провал npm кэш не отмечает: установленной версии нет.
    markApplied.mockClear();
    const failing = createUpdateRoutes(auth, '/tmp/unused', {
      selfUpdateSupport: () => ({ supported: true }),
      npmInstall: async () => 1,
      markApplied,
    });
    const bad = await failing.request(applyPost());
    await bad.text();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(markApplied).not.toHaveBeenCalled();
  });
});

/**
 * D4: обрыв записи в SSE (`enqueue` бросил) должен снимать слушателя с сервиса —
 * иначе подписка висела бы до конца операции, а карточка копила события в
 * мёртвый поток.
 */
describe('openApplyStream: обрыв записи снимает подписку (D4)', () => {
  it('ошибка записи — слушатель снят, приёмник закрыт', () => {
    const unsubscribe = vi.fn();
    let listener: ((event: UpdateApplyEvent) => void) | null = null;
    const snapshot: UpdateApplySnapshot = {
      state: 'running',
      version: '1.2.3',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      lines: [],
    };
    const service = {
      getSnapshot: () => snapshot,
      subscribe: (fn: (event: UpdateApplyEvent) => void) => {
        listener = fn;
        return unsubscribe;
      },
    };

    let writes = 0;
    const closeSink = vi.fn();
    const stop = openApplyStream(service, {
      write: () => {
        writes += 1;
        // Первые два кадра (`start` + `snapshot` из снапшота) проходят, третий
        // (live `progress`) — уже обрыв записи.
        if (writes > 2) throw new TypeError('stream closed');
      },
      close: closeSink,
    });

    expect(writes).toBe(2);
    expect(listener).not.toBeNull();
    listener!({ type: 'progress', data: 'added 1 package' });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(closeSink).toHaveBeenCalledTimes(1);

    // Закрытие идемпотентно целиком: повторные `stop()` не снимают слушателя
    // второй раз и **не закрывают приёмник** повторно (D4-residual: раньше
    // `closeAll()` звал `sink.close()` на каждом вызове — 1 раз при обрыве
    // записи и ещё по разу на каждый `stop()`).
    expect(() => stop()).not.toThrow();
    expect(() => stop()).not.toThrow();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(closeSink).toHaveBeenCalledTimes(1);
  });

  it('события после закрытия не пишутся в приёмник', () => {
    const snapshot: UpdateApplySnapshot = {
      state: 'running',
      version: '1.2.3',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      lines: [],
    };
    let listener: ((event: UpdateApplyEvent) => void) | null = null;
    const service = {
      getSnapshot: () => snapshot,
      subscribe: (fn: (event: UpdateApplyEvent) => void) => {
        listener = fn;
        return vi.fn();
      },
    };

    let writes = 0;
    const closeSink = vi.fn();
    const stop = openApplyStream(service, {
      write: () => {
        writes += 1;
        // `start` + `snapshot` проходят (2 кадра), live `progress` — обрыв.
        if (writes > 2) throw new TypeError('stream closed');
      },
      close: closeSink,
    });

    // Обрыв на третьем кадре: слушатель ещё у сервиса, но поток уже закрыт.
    listener!({ type: 'progress', data: 'added 1 package' });
    expect(closeSink).toHaveBeenCalledTimes(1);

    stop();
    stop();
    expect(closeSink).toHaveBeenCalledTimes(1);
    expect(writes).toBe(3);
  });
});

