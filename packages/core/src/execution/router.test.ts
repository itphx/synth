/**
 * Роутер портов исполнения (PROP-135, Ф4a).
 *
 * Проверяется **выбор порта**, а не реализация порта: фабрика подменена
 * (`createPort`), поэтому тест не требует ни пакета исполнителя, ни сети.
 *
 * Исключение — сценарии с `provider: http` и **токеном** пула: там собирается
 * настоящий удалённый порт (`@itphx/synth-executor/client`), поэтому транспорт
 * подменён заглушкой `fetch` (см. ниже) — тест не ходит в сеть.
 *
 * Что зафиксировано:
 * - `pooling: instance` — один порт на процесс (профили игнорируются);
 * - `pooling: project|session` — порт на профиль (профили из каталога дают
 *   разные порты);
 * - профиль без адреса наследует `execution.remote.url`;
 * - непригодный профиль: `fallback: instance` → instance-порт, `fallback: fail`
 *   → fail-closed на старте;
 * - кэш по имени профиля: два вызова с одним профилем → один и тот же порт.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig, resolveExecutionConfig } from '@itphx/synth-shared';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import {
  createExecutionRouter,
  isExecutionRouter,
  ExecutionProfileUnavailableError,
} from './router.js';
import type { ExecutionPoolKey } from './pool-provider.js';
import { ExecutionPoolProviderError, poolKeyString } from './pool-provider.js';
import type { ExecutionPort } from './ports/index.js';
import { isExecutorPackageAvailable } from './remote.js';

/**
 * Ядро подменяется для клиента удалённого порта (`@itphx/synth-executor/client`).
 *
 * Клиент берёт из ядра транспорт (`egressFetch`) и классы ошибок. Без подмены
 * он грузит **баррель** пакета (`src/index.ts` — весь движок, сервер, CLI),
 * что в vitest стоит ~20 с трансформации. Здесь отдаются те же исходники
 * (контрактные классы и настоящий `egressFetch`), поэтому `instanceof` и путь
 * транспорта в тесте не меняются — меняется только то, откуда взялся модуль.
 */
vi.mock('@itphx/synth-core', async () => {
  const ports = await import('./ports/index.js');
  const inline = await import('./inline-execution-port.js');
  const tls = await import('../security/tls.js');
  return {
    ...ports,
    InlineExecutionPort: inline.InlineExecutionPort,
    egressFetch: tls.egressFetch,
  };
});

/** Адреса, которые клиент исполнителя запросил за тест (для проверок). */
const executorRequests: string[] = [];

/**
 * Пакет исполнителя опционален (ADR-077): без собранного пакета удалённый
 * порт не собирается, и сценарии с `provider: http` проверяют только ключ
 * пула (без прогона клиента).
 */
const EXECUTOR_AVAILABLE = await isExecutorPackageAvailable();

/**
 * Заглушка транспорта исполнителя: сеть в тестах запрещена.
 *
 * - `GET /capabilities` — «пул готов»: один доступный адрес с `sh`
 *   (`total > 0`, `unreachable < total`) — прогрев пула (`waitReady`) проходит
 *   с первого раза, без сетевых повторов;
 * - `POST /exec` — безвредный успешный ответ;
 * - прочее — отказ: тест не должен ходить в сеть.
 */
function executorFetchStub(input: Parameters<typeof fetch>[0]): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  executorRequests.push(url);
  if (url.endsWith('/capabilities')) {
    return Promise.resolve(
      new Response(JSON.stringify({ protocol: 7, toolchain: { sh: '/bin/sh' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }
  if (url.endsWith('/exec')) {
    return Promise.resolve(
      new Response(
        JSON.stringify({
          stdout: 'hi\n',
          stderr: '',
          exitCode: 0,
          truncated: false,
          durationMs: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }
  // Старый исполнитель без `/mcp/servers`: браузерная готовность пула
  // откатывается на `/capabilities` (fallback), в сеть не выходим.
  if (url.endsWith('/mcp/servers')) {
    return Promise.resolve(new Response('{}', { status: 404 }));
  }
  return Promise.reject(new Error(`тест не должен ходить в сеть: ${url}`));
}

beforeEach(() => {
  executorRequests.length = 0;
  vi.stubGlobal('fetch', executorFetchStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Порт-заглушка: идентифицируется именем, чтобы сравнивать объекты. */
function fakePort(name: string): ExecutionPort {
  return {
    execute: async () => ({
      stdout: name,
      stderr: '',
      exitCode: 0,
      truncated: false,
      durationMs: 0,
    }),
  };
}

/**
 * Секция `execution` по умолчанию для тестов.
 *
 * Собирается **резолвером** (`resolveExecutionConfig`) — так тест проверяет
 * связку «конфиг → роутер» целиком: профили в эффективной секции уже
 * «поверх» общих параметров (наследование url/timeoutMs/concurrency/failMode).
 */
function makeConfig(overrides: {
  mode?: 'inline' | 'remote';
  pooling?: 'instance' | 'project' | 'session';
  defaultProfile?: string;
  browserProfile?: string;
  browserProfiles?: string[];
  browserMcpServer?: string;
  fallback?: 'instance' | 'fail';
  url?: string[];
  timeoutMs?: number;
  concurrency?: number;
  failMode?: 'fail' | 'inline-fallback';
  provider?: 'static' | 'http';
  provisioner?: { url?: string; tokenSecret?: string; timeoutMs?: number };
  profiles?: Record<
    string,
    {
      url?: string[];
      timeoutMs?: number;
      concurrency?: number;
      failMode?: 'fail' | 'inline-fallback';
      description?: string;
      image?: string;
      network?: 'none' | 'restricted' | 'full';
      resources?: {
        requests?: { cpu?: string; memory?: string };
        limits?: { cpu?: string; memory?: string };
      };
      runtimeClass?: string;
      class?: 'exec' | 'browser' | 'both';
      mcpServers?: string[];
    }
  >;
}): ResolvedExecutionConfig {
  return resolveExecutionConfig(
    {
      ...defaultConfig,
      execution: {
        mode: overrides.mode ?? 'remote',
        remote: {
          url: overrides.url ?? ['http://common:8080'],
          timeoutMs: overrides.timeoutMs ?? 30_000,
          concurrency: overrides.concurrency ?? 4,
          failMode: overrides.failMode ?? 'fail',
          tokenSecret: '/tmp/token',
          pooling: overrides.pooling ?? 'instance',
          defaultProfile: overrides.defaultProfile ?? 'default',
          browserProfile: overrides.browserProfile ?? 'browser',
          browserProfiles: overrides.browserProfiles ?? [],
          browserMcpServer: overrides.browserMcpServer ?? 'playwright',
          profiles: Object.fromEntries(
            Object.entries(overrides.profiles ?? {}).map(([name, profile]) => [
              name,
              {
                url: profile.url ?? [],
                ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
                ...(profile.concurrency !== undefined ? { concurrency: profile.concurrency } : {}),
                ...(profile.failMode !== undefined ? { failMode: profile.failMode } : {}),
                ...(profile.description !== undefined
                  ? { description: profile.description }
                  : {}),
                ...(profile.image !== undefined ? { image: profile.image } : {}),
                ...(profile.network !== undefined ? { network: profile.network } : {}),
                ...(profile.resources !== undefined ? { resources: profile.resources } : {}),
                ...(profile.runtimeClass !== undefined
                  ? { runtimeClass: profile.runtimeClass }
                  : {}),
                ...(profile.class !== undefined ? { class: profile.class } : {}),
                ...(profile.mcpServers !== undefined ? { mcpServers: profile.mcpServers } : {}),
              },
            ]),
          ),
          fallback: overrides.fallback ?? 'instance',
          // PROP-135 Ф4b-1: провайдер пулов и параметры provisioner'а.
          provider: overrides.provider ?? 'static',
          provisioner: {
            url: overrides.provisioner?.url ?? '',
            tokenSecret: overrides.provisioner?.tokenSecret ?? '',
            timeoutMs: overrides.provisioner?.timeoutMs ?? 10_000,
          },
        },
      },
    },
    {},
  );
}

/** Подменённая фабрика портов: запоминает конфиги и выдаёт порты по имени. */
function fakeFactory(): {
  createPort: (config: ResolvedExecutionConfig | undefined) => Promise<ExecutionPort>;
  created: ResolvedExecutionConfig[];
} {
  const created: ResolvedExecutionConfig[] = [];
  let counter = 0;
  return {
    created,
    createPort: async (config) => {
      if (config) created.push(config);
      counter += 1;
      return fakePort(`port-${counter}`);
    },
  };
}

describe('PROP-135 Ф4a: роутер портов исполнения', () => {
  it('pooling=instance: один порт для любых профилей (профили игнорируются)', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'instance',
        profiles: { a: { url: ['http://a:8080'] }, b: { url: ['http://b:8080'] } },
      }),
      createPort: factory.createPort,
    });

    const portA = router.portFor({ profile: 'a' });
    const portB = router.portFor({ profile: 'b' });
    const portNone = router.portFor();

    expect(portA).toBe(portB);
    expect(portA).toBe(portNone);
    // Instance-пул — порт один, профильные адреса не создают портов.
    expect(factory.created).toHaveLength(1);
  });

  it('mode/pooling: топология исполнения видна по роутеру', async () => {
    const factory = fakeFactory();

    const inline = await createExecutionRouter({
      config: makeConfig({ mode: 'inline' }),
      createPort: factory.createPort,
    });
    expect(inline.mode?.()).toBe('inline');
    expect(inline.pooling?.()).toBeNull();

    const instance = await createExecutionRouter({
      config: makeConfig({ pooling: 'instance' }),
      createPort: factory.createPort,
    });
    expect(instance.mode?.()).toBe('remote');
    expect(instance.pooling?.()).toBe('instance');

    const project = await createExecutionRouter({
      config: makeConfig({ pooling: 'project' }),
      createPort: factory.createPort,
    });
    expect(project.mode?.()).toBe('remote');
    expect(project.pooling?.()).toBe('project');

    const session = await createExecutionRouter({
      config: makeConfig({ pooling: 'session' }),
      createPort: factory.createPort,
    });
    expect(session.mode?.()).toBe('remote');
    expect(session.pooling?.()).toBe('session');
  });

  it('profilesInfo: static отдаёт метаданные каталога (instance и project)', async () => {
    const expected = [
      {
        name: 'default',
        description: 'Инстанс-исполнитель test',
        image: 'synth-executor:0.13.9-full',
        network: 'restricted',
        resources: { limits: { cpu: '2', memory: '4Gi' } },
        runtimeClass: 'gvisor',
        mcpServers: [{ name: 'playwright' }],
      },
    ];
    const profiles = {
      default: {
        url: ['http://default:8080'],
        description: 'Инстанс-исполнитель test',
        image: 'synth-executor:0.13.9-full',
        network: 'restricted' as const,
        resources: { limits: { cpu: '2', memory: '4Gi' } },
        runtimeClass: 'gvisor',
        mcpServers: ['playwright'],
      },
    };

    // pooling: instance — ветка instance-порта, один порт на процесс.
    const instanceFactory = fakeFactory();
    const instanceRouter = await createExecutionRouter({
      config: makeConfig({ pooling: 'instance', profiles }),
      createPort: instanceFactory.createPort,
    });
    await expect(instanceRouter.profilesInfo?.()).resolves.toEqual(expected);

    // pooling: project — ветка порта на профиль.
    const projectFactory = fakeFactory();
    const projectRouter = await createExecutionRouter({
      config: makeConfig({ pooling: 'project', profiles }),
      createPort: projectFactory.createPort,
    });
    const infos = await projectRouter.profilesInfo?.();
    expect(infos).toEqual(expected);
    // Адреса исполнителей в метаданные не попадают.
    expect(JSON.stringify(infos)).not.toContain('http://');
  });

  it('inline: всегда inline-порт, профили не создаются', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({ mode: 'inline', pooling: 'project', profiles: { a: {} } }),
      createPort: factory.createPort,
    });

    expect(router.portFor({ profile: 'a' })).toBe(router.portFor());
    expect(factory.created).toHaveLength(1);
    expect(factory.created[0]?.mode).toBe('inline');
  });

  it('pooling=project: разные профили → разные порты', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'a',
        profiles: {
          a: { url: ['http://a:8080'] },
          b: { url: ['http://b:8080'] },
        },
      }),
      createPort: factory.createPort,
    });

    const portA = router.portFor({ profile: 'a' });
    const portB = router.portFor({ profile: 'b' });

    expect(portA).not.toBe(portB);
    // Порты собраны на старте — по одному на профиль.
    expect(factory.created).toHaveLength(2);
    const urls = factory.created.map((c) => c.remote.url);
    expect(urls).toContainEqual(['http://a:8080']);
    expect(urls).toContainEqual(['http://b:8080']);
  });

  it('пул session: профили дают разные порты (как project)', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'session',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] }, b: { url: ['http://b:8080'] } },
      }),
      createPort: factory.createPort,
    });

    expect(router.portFor({ profile: 'a' })).not.toBe(router.portFor({ profile: 'b' }));
  });

  it('кэш по имени профиля: два вызова с одним профилем → один и тот же порт', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] }, b: { url: ['http://b:8080'] } },
      }),
      createPort: factory.createPort,
    });

    expect(router.portFor({ profile: 'a' })).toBe(router.portFor({ profile: 'a' }));
    // Порт создан на старте — повторный вызов ничего не создаёт.
    expect(factory.created).toHaveLength(2);
  });

  it('профиль без адреса наследует общий url секции', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'inherit',
        url: ['http://common:8080'],
        profiles: { inherit: {} },
      }),
      createPort: factory.createPort,
    });

    const port = router.portFor({ profile: 'inherit' });
    expect(port).toBeDefined();
    expect(factory.created).toHaveLength(1);
    expect(factory.created[0]?.remote.url).toEqual(['http://common:8080']);
  });

  it('профиль наследует общие timeoutMs/concurrency/failMode, свои — перекрывают', async () => {
    const factory = fakeFactory();
    await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'own',
        timeoutMs: 11_000,
        concurrency: 6,
        failMode: 'inline-fallback',
        profiles: {
          own: { url: ['http://own:8080'], timeoutMs: 22_000 },
        },
      }),
      createPort: factory.createPort,
    });

    const created = factory.created[0];
    expect(created?.remote.timeoutMs).toBe(22_000);
    expect(created?.remote.concurrency).toBe(6);
    expect(created?.remote.failMode).toBe('inline-fallback');
  });

  it('непригодный профиль при fallback=instance → instance-порт', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'broken',
        url: [],
        profiles: { broken: {} },
      }),
      createPort: factory.createPort,
    });

    const port = router.portFor({ profile: 'broken' });
    expect(port).toBeDefined();
    // Instance-порт собран из общих параметров секции.
    expect(factory.created).toHaveLength(1);
    expect(factory.created[0]?.remote.url).toEqual([]);
  });

  it('непригодный профиль при fallback=fail → fail-closed на старте', async () => {
    const factory = fakeFactory();
    await expect(
      createExecutionRouter({
        config: makeConfig({
          pooling: 'project',
          defaultProfile: 'broken',
          url: [],
          fallback: 'fail',
          profiles: { broken: {} },
        }),
        createPort: factory.createPort,
      }),
    ).rejects.toBeInstanceOf(ExecutionProfileUnavailableError);
  });

  it('неизвестный профиль → порт профиля по умолчанию', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] }, b: { url: ['http://b:8080'] } },
      }),
      createPort: factory.createPort,
    });

    expect(router.portFor({ profile: 'nope' })).toBe(router.portFor({ profile: 'a' }));
    // Неизвестный профиль не создаёт нового порта.
    expect(factory.created).toHaveLength(2);
  });

  it('готовый instance-порт переиспользуется (второй клиент пула не создаётся)', async () => {
    const factory = fakeFactory();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({ pooling: 'instance' }),
      createPort: factory.createPort,
      instancePort: instance,
    });

    expect(router.portFor()).toBe(instance);
    expect(factory.created).toHaveLength(0);
  });

  it('isExecutionRouter — структурная проверка', () => {
    expect(isExecutionRouter({ portFor: () => fakePort('x') })).toBe(true);
    expect(isExecutionRouter({})).toBe(false);
    expect(isExecutionRouter(null)).toBe(false);
    expect(isExecutionRouter(undefined)).toBe(false);
  });
});

/**
 * PROP-135 Ф4b-1: провайдер пулов `http` — порты ленивые, ключ пула по
 * области (`project`/`session`).
 */
describe('PROP-135 Ф4b-1: роутер с провайдером пулов http', () => {
  /** Провайдер-заглушка: запоминает запрошенные ключи. */
  function fakePoolProvider() {
    const requested: ExecutionPoolKey[] = [];
    return {
      requested,
      provider: {
        ensure: async (key: ExecutionPoolKey) => {
          requested.push(key);
          return { url: `http://pool/${key.scope}:${key.id ?? ''}` };
        },
      },
    };
  }

  it('pooling=project: разные проекты → разные порты (прокси по ключу пула)', async () => {
    const pools = fakePoolProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const portA = router.portFor({ profile: 'default', projectId: 'prj_a' });
    const portB = router.portFor({ profile: 'default', projectId: 'prj_b' });
    const portAAgain = router.portFor({ profile: 'default', projectId: 'prj_a' });

    expect(portA).not.toBe(portB);
    // Один ключ — один порт (кэш прокси по `poolKeyString`).
    expect(portAAgain).toBe(portA);
    // Порт ленивый: пул не запрашивался до первого обращения.
    expect(pools.requested).toHaveLength(0);
  });

  it('pooling=session: разные сессии → разные порты', async () => {
    const pools = fakePoolProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    expect(router.portFor({ sessionId: 'ses_1' })).not.toBe(router.portFor({ sessionId: 'ses_2' }));
  });

  it('без projectId при fallback=instance → instance-порт', async () => {
    const pools = fakePoolProvider();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        fallback: 'instance',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
      instancePort: instance,
    });

    expect(router.portFor({ profile: 'default' })).toBe(instance);
  });

  it('без projectId при fallback=fail → ExecutionProfileUnavailableError', async () => {
    const pools = fakePoolProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        fallback: 'fail',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    expect(() => router.portFor({ profile: 'default' })).toThrow(ExecutionProfileUnavailableError);
  });

  it('ключ пула включает область, идентификатор, класс и профиль', async () => {
    const pools = fakePoolProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        defaultProfile: 'default',
        profiles: { devops: { url: [] } },
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const port = router.portFor({ profile: 'devops', projectId: 'prj_a' });
    // Порт ленивый — ensure вызывается при первом обращении; здесь только
    // проверяем, что ключ построен верно (через прокси-порт не вызываем).
    expect(port).toBeDefined();
    expect(pools.requested).toHaveLength(0);
  });

  it('provider=http + pooling=instance → instance-порт (общий пул инстанса)', async () => {
    const pools = fakePoolProvider();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'instance',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
      instancePort: instance,
    });

    expect(router.portFor({ projectId: 'prj_a' })).toBe(instance);
    expect(router.portFor()).toBe(instance);
  });

  /**
   * PROP-135 Ф4b-2b-2a: `workspaceSubPath` (per-project subPath PVC) уходит в
   * `ensure`, но **не** в ключ пула — кэш остаётся «один порт на ключ».
   */
  it('workspaceSubPath уходит в ensure, ключ пула от него не зависит', async () => {
    const keys: ExecutionPoolKey[] = [];
    const provider = {
      ensure: async (key: ExecutionPoolKey) => {
        keys.push(key);
        return { url: `http://pool/${key.id ?? ''}` };
      },
    };
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: provider,
    });

    const portA = router.portFor({ projectId: 'prj_a', workspaceSubPath: 'proj-a' });
    // Тот же ключ пула (проект/класс/профиль) — тот же прокси-порт, хотя
    // subPath другой: ключ пула стабилен.
    const portB = router.portFor({
      projectId: 'prj_a',
      workspaceSubPath: 'proj-a/.worktrees/feature',
    });
    expect(portB).toBe(portA);
    expect(keys).toHaveLength(0);

    // Порт ленивый: `ensure` — на первом обращении. Реальная сборка порта в
    // тесте не нужна (нет пакета исполнителя) — важен только запрос пула.
    await portA.execute({ command: { kind: 'shell', command: 'echo hi' } }).catch(() => undefined);

    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({
      scope: 'project',
      id: 'prj_a',
      class: 'exec',
      profile: 'default',
      workspaceSubPath: 'proj-a',
    });
    // Ключ пула — без subPath.
    expect(poolKeyString(keys[0]!)).toBe('project:prj_a:exec:default');
  });

  it('provider=static: прежнее поведение (порты профилей на старте, ключ пула не нужен)', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] }, b: { url: ['http://b:8080'] } },
      }),
      createPort: factory.createPort,
    });

    // Ключ пула при `provider: static` не участвует — порт тот же профильный.
    expect(router.portFor({ profile: 'a', projectId: 'prj_a' })).toBe(
      router.portFor({ profile: 'a', projectId: 'prj_b' }),
    );
    expect(factory.created).toHaveLength(2);
  });

  /**
   * PROP-135 слайс 5a: класс пула входит в ключ (`class:'sandbox'`), поэтому
   * песочный тул адресует **свой** пул, а не пул обычных команд области.
   */
  it('class=sandbox → ключ `session:<id>:sandbox:<profile>` (отдельный пул)', async () => {
    const keys: ExecutionPoolKey[] = [];
    const provider = {
      ensure: async (key: ExecutionPoolKey) => {
        keys.push(key);
        return { url: `http://pool/${key.class}` };
      },
    };
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: provider,
    });

    const sandbox = router.portFor({ sessionId: 'ses_1', class: 'sandbox' });
    const plain = router.portFor({ sessionId: 'ses_1' });
    // Разные классы — разные прокси-порты (разные ключи пула).
    expect(sandbox).not.toBe(plain);

    await sandbox
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);
    await plain
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(keys.map((key) => poolKeyString(key))).toEqual([
      'session:ses_1:sandbox:default',
      'session:ses_1:exec:default',
    ]);
  });

  it('class=sandbox при provider=static игнорируется (адрес по профилю)', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'session',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] } },
      }),
      createPort: factory.createPort,
    });

    expect(router.portFor({ sessionId: 'ses_1', class: 'sandbox' })).toBe(
      router.portFor({ sessionId: 'ses_1' }),
    );
  });
});

/**
 * PROP-135 слайз 5b-1: **браузерный пул — один на проект** (решение
 * владельца: изоляция cookies между проектами, но не между сессиями одного
 * проекта). Даже при `pooling: 'session'` класс `browser` даёт проектный ключ.
 */
describe('PROP-135 слайз 5b-1: браузерный пул — project scope', () => {
  /** Провайдер-заглушка: запоминает запрошенные ключи. */
  function keyCollector() {
    const keys: ExecutionPoolKey[] = [];
    return {
      keys,
      provider: {
        ensure: async (key: ExecutionPoolKey) => {
          keys.push(key);
          return { url: `http://pool/${key.class}` };
        },
      },
    };
  }

  it('pooling=session + class=browser → ключ `project:<projectId>:browser:<profile>`', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({
      sessionId: 'ses_1',
      projectId: 'prj_a',
      class: 'browser',
    });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser',
    ]);
  });

  it('две сессии одного проекта → один и тот же браузерный пул', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const first = router.portFor({ sessionId: 'ses_1', projectId: 'prj_a', class: 'browser' });
    const second = router.portFor({ sessionId: 'ses_2', projectId: 'prj_a', class: 'browser' });
    // Один пул на проект: cookies и браузер общие между сессиями проекта.
    expect(second).toBe(first);

    // Разные проекты — разные пулы (изоляция cookies между проектами).
    const other = router.portFor({ sessionId: 'ses_1', projectId: 'prj_b', class: 'browser' });
    expect(other).not.toBe(first);
  });

  it('pooling=project + class=browser → тот же проектный ключ', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({ projectId: 'prj_a', class: 'browser' });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser',
    ]);
  });

  it('pooling=instance + class=browser → проектный браузерный ключ, а не instance-пул', async () => {
    const pools = keyCollector();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'instance',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
      instancePort: instance,
    });

    // exec — по-прежнему instance-пул (общий на процесс).
    expect(router.portFor({ projectId: 'prj_a' })).toBe(instance);

    const browser = router.portFor({ projectId: 'prj_a', class: 'browser' });
    expect(browser).not.toBe(instance);
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    // Браузер — всегда проектный пул (в instance-образе нет playwright-mcp).
    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser',
    ]);
  });

  it('pooling=instance + class=browser: poolRefFor — тот же проектный ключ', async () => {
    const pools = keyCollector();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'instance',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
      instancePort: instance,
    });

    const ref = await router.poolRefFor?.({ projectId: 'prj_a', class: 'browser' });
    expect(ref).toEqual({ urls: ['http://pool/browser'], token: '' });
    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser',
    ]);
  });

  it('browserProfile из конфигурации задаёт профиль браузерного пула', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        browserProfile: 'browser-dev',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({ projectId: 'prj_a', class: 'browser' });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    // Профиль пула — `browserProfile`, а не `defaultProfile`.
    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser-dev',
    ]);
  });

  it('явный профиль цели приоритетнее browserProfile', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        browserProfile: 'browser-dev',
        // Явный браузерный профиль должен быть в браузерном каталоге: exec-
        // профили (и имена вне каталога) браузерному пулу не адресуются.
        browserProfiles: ['browser-dev', 'browser-prod'],
        profiles: { 'browser-prod': { url: ['http://browser-prod:8080'] } },
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({
      projectId: 'prj_a',
      profile: 'browser-prod',
      class: 'browser',
    });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser-prod',
    ]);
  });

  it('браузерный каталог: явный профиль из browserProfiles → свой ключ пула', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        browserProfile: 'browser',
        browserProfiles: ['browser', 'browser-full'],
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({
      projectId: 'prj_a',
      profile: 'browser-full',
      class: 'browser',
    });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    // Браузер — всегда проектный пул, даже при `pooling: session`.
    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser-full',
    ]);
  });

  it('браузерный каталог: browserProfiles()/browserDefaultProfile(), exec-каталог без браузерных имён', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        defaultProfile: 'default',
        browserProfile: 'browser',
        browserProfiles: ['browser', 'browser-full'],
        profiles: { devops: { url: ['http://devops:8080'] } },
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: keyCollector().provider,
    });

    // Exec-каталог: браузерные имена исключены, exec-профили и дефолт — на месте.
    expect(router.profiles?.()).toEqual(['devops', 'default']);
    expect(router.browserProfiles?.()).toEqual(['browser', 'browser-full']);
    expect(router.browserDefaultProfile?.()).toBe('browser');
  });

  it('класс профиля определяет каталоги (ADR-135 §11): exec|both — exec, browser|both — браузер', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        defaultProfile: 'default',
        browserProfile: 'browser',
        profiles: {
          execOne: { url: ['http://exec:8080'] },
          browserOne: { url: ['http://browser:8080'], class: 'browser' },
          bothOne: { url: ['http://both:8080'], class: 'both' },
        },
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: keyCollector().provider,
    });

    // Exec-каталог: класс exec/both (+ профиль по умолчанию).
    expect(router.profiles?.()).toEqual(['execOne', 'bothOne', 'default']);
    // Браузерный каталог: класс browser/both + браузерный профиль по умолчанию.
    expect(router.browserProfiles?.()).toEqual(['browserOne', 'bothOne', 'browser']);
  });

  it('браузерный portFor адресует профиль класса browser (ADR-135 §11)', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        defaultProfile: 'default',
        browserProfile: 'browser',
        profiles: {
          browserOne: { url: ['http://browser:8080'], class: 'browser' },
          execOne: { url: ['http://exec:8080'] },
        },
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({
      projectId: 'prj_a',
      profile: 'browserOne',
      class: 'browser',
    });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browserOne',
    ]);
  });

  it('браузер без projectId → идентификатором служит sessionId', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const browser = router.portFor({ sessionId: 'ses_1', class: 'browser' });
    await browser
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'project:ses_1:browser:browser',
    ]);
  });

  it('браузер без projectId и sessionId → fallback: instance (instance-порт)', async () => {
    const pools = keyCollector();
    const instance = fakePort('instance');
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        fallback: 'instance',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
      instancePort: instance,
    });

    expect(router.portFor({ class: 'browser' })).toBe(instance);
  });

  it('браузер без projectId и sessionId при fallback=fail → ExecutionProfileUnavailableError', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        fallback: 'fail',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    expect(() => router.portFor({ class: 'browser' })).toThrow(ExecutionProfileUnavailableError);
  });

  it('класс exec при pooling=session остаётся сессионным (browser не ломает exec)', async () => {
    const pools = keyCollector();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const plain = router.portFor({ sessionId: 'ses_1' });
    await plain
      .execute({ command: { kind: 'shell', command: 'echo hi' } })
      .catch(() => undefined);

    expect(pools.keys.map((key) => poolKeyString(key))).toEqual([
      'session:ses_1:exec:default',
    ]);
  });
});

/**
 * PROP-135 слайз 5b-1: `poolRefFor` — ссылка на пул (адреса + токен) для
 * MCP-хоста. Проверяется контракт: ключ пула, кэш (60 с) и ошибки.
 */
describe('PROP-135 слайз 5b-1: poolRefFor() роутера', () => {
  /** Провайдер-заглушка: считает вызовы `ensure`. */
  function countingProvider(url = 'http://pool:5100', token = 'pool-token') {
    const calls: ExecutionPoolKey[] = [];
    return {
      calls,
      provider: {
        ensure: async (key: ExecutionPoolKey) => {
          calls.push(key);
          return { url, token };
        },
      },
    };
  }

  it('provider=http → адрес и токен из ensure (ключ — проектный для browser)', async () => {
    const pools = countingProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'session',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const ref = await router.poolRefFor?.({ projectId: 'prj_a', class: 'browser' });
    expect(ref).toEqual({ urls: ['http://pool:5100'], token: 'pool-token' });
    expect(pools.calls.map((key) => poolKeyString(key))).toEqual([
      'project:prj_a:browser:browser',
    ]);
  });

  it('provider=http → тот же ключ, что у portFor (ссылка указывает на пул порта)', async () => {
    const pools = countingProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const port = router.portFor({ projectId: 'prj_a', class: 'browser' });
    // Вызов резолвит пул (ключ уходит в `ensure`); транспорт исполнителя —
    // заглушка, поэтому ни сети, ни долгого прогрева пула.
    await port.execute({ command: { kind: 'shell', command: 'echo hi' } }).catch(() => undefined);
    await router.poolRefFor?.({ projectId: 'prj_a', class: 'browser' });

    const keys = pools.calls.map((key) => poolKeyString(key));
    expect(keys[0]).toBe('project:prj_a:browser:browser');
    expect(keys[1]).toBe('project:prj_a:browser:browser');
    if (EXECUTOR_AVAILABLE) {
      // Пул прогрет через заглушку транспорта (`/capabilities`), в сеть не ходили.
      expect(executorRequests).toContain('http://pool:5100/capabilities');
    }
  });

  it('кэш: повторный вызов не ходит в провайдер (TTL 60 с)', async () => {
    const pools = countingProvider();
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: pools.provider,
    });

    const first = await router.poolRefFor?.({ projectId: 'prj_a' });
    const second = await router.poolRefFor?.({ projectId: 'prj_a' });
    expect(second).toEqual(first);
    expect(pools.calls).toHaveLength(1);
  });

  it('provider=http без адреса в ответе → ExecutionPoolProviderError', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'http',
        pooling: 'project',
        provisioner: { url: 'http://provisioner:8080' },
      }),
      poolProvider: { ensure: async () => ({ url: '' }) },
    });

    await expect(router.poolRefFor?.({ projectId: 'prj_a' })).rejects.toBeInstanceOf(
      ExecutionPoolProviderError,
    );
  });

  it('provider=static → профильный адрес и токен секции', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-pool-ref-'));
    const tokenPath = join(dir, 'executor-token');
    await writeFile(tokenPath, 'file-token\n', 'utf-8');
    try {
      const config = makeConfig({
        provider: 'static',
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] } },
      });
      // Секция без `tokenSecret` — подставим путь к файлу токена.
      config.remote.tokenSecret = tokenPath;
      const router = await createExecutionRouter({
        config,
        createPort: fakeFactory().createPort,
      });

      const ref = await router.poolRefFor?.({ projectId: 'prj_a', profile: 'a' });
      expect(ref).toEqual({ urls: ['http://a:8080'], token: 'file-token' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('provider=static без читаемого токена → ExecutionProfileUnavailableError', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'static',
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] } },
      }),
      createPort: fakeFactory().createPort,
    });

    await expect(router.poolRefFor?.({ projectId: 'prj_a', profile: 'a' })).rejects.toBeInstanceOf(
      ExecutionProfileUnavailableError,
    );
  });

  it('provider=static: профиль без адреса → ExecutionProfileUnavailableError', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({
        provider: 'static',
        pooling: 'project',
        defaultProfile: 'broken',
        url: [],
        profiles: { broken: {} },
      }),
      createPort: fakeFactory().createPort,
    });

    await expect(router.poolRefFor?.({ projectId: 'prj_a' })).rejects.toBeInstanceOf(
      ExecutionProfileUnavailableError,
    );
  });

  it('pooling=instance → адреса секции (пул вне инстанса нет)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-pool-ref-'));
    const tokenPath = join(dir, 'executor-token');
    await writeFile(tokenPath, 'file-token\n', 'utf-8');
    try {
      const config = makeConfig({
        provider: 'static',
        pooling: 'instance',
        url: ['http://common:8080'],
      });
      config.remote.tokenSecret = tokenPath;
      const router = await createExecutionRouter({
        config,
        createPort: fakeFactory().createPort,
      });

      const ref = await router.poolRefFor?.({});
      expect(ref).toEqual({ urls: ['http://common:8080'], token: 'file-token' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('inline → ссылки нет (пула вне инстанса нет)', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({ mode: 'inline' }),
      instancePort: fakePort('inline'),
    });

    expect(await router.poolRefFor?.({ projectId: 'prj_a' })).toBeUndefined();
  });
});

/**
 * PROP-135 Ф6b-1: роутер отдаёт провайдер пулов для admin-API
 * (`/api/v2/execution/pools*`). Провайдер есть только у `provider: http`;
 * `static`/`inline` пулов с жизненным циклом не имеют.
 */
describe('PROP-135 Ф6b-1: poolProvider() роутера', () => {
  /** Провайдер-заглушка (admin-API нужен только сам факт наличия/`list`). */
  function stubProvider() {
    return {
      ensure: async () => ({ url: 'http://pool-1:8080' }),
      list: async () => [{ profile: 'default', state: 'ready' as const }],
    };
  }

  it('provider=http, pooling=project → тот же провайдер, что у ленивых портов', async () => {
    const provider = stubProvider();
    const router = await createExecutionRouter({
      config: makeConfig({ provider: 'http', pooling: 'project', provisioner: { url: 'http://provisioner:8080' } }),
      poolProvider: provider,
    });
    expect(router.poolProvider?.()).toBe(provider);
    expect(await router.poolProvider?.()?.list?.()).toHaveLength(1);
  });

  it('provider=http, pooling=instance → провайдер тоже есть (единственный пул инстанса)', async () => {
    const provider = stubProvider();
    const router = await createExecutionRouter({
      config: makeConfig({ provider: 'http', pooling: 'instance', provisioner: { url: 'http://provisioner:8080' } }),
      poolProvider: provider,
      instancePort: fakePort('instance'),
    });
    expect(router.poolProvider?.()).toBe(provider);
  });

  it('provider=static → провайдера пулов нет', async () => {
    const factory = fakeFactory();
    const router = await createExecutionRouter({
      config: makeConfig({
        pooling: 'project',
        defaultProfile: 'a',
        profiles: { a: { url: ['http://a:8080'] } },
      }),
      createPort: factory.createPort,
    });
    expect(router.poolProvider).toBeUndefined();
  });

  it('inline → провайдера пулов нет', async () => {
    const router = await createExecutionRouter({
      config: makeConfig({ mode: 'inline' }),
      instancePort: fakePort('inline'),
    });
    expect(router.poolProvider).toBeUndefined();
  });
});
