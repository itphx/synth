/**
 * Сервис пулов: шов «запрос → провайдер» для спецификации профиля
 * (`profileSpec`, ADR-135).
 *
 * Сервис **не решает**, какой профиль применить: он передаёт провайдеру
 * разобранный запрос без изменений. Приоритет «спецификация из тела важнее
 * каталога provisioner'а» решает провайдер (`kubernetes-provider.ts`), а
 * сервис отвечает за учёт пула (идемпотентность, лимиты, уборка).
 *
 * Проверяется именно этот шов: спецификация доезжает до провайдера, а запрос
 * без спецификации остаётся запросом без спецификации (поведение прежнее).
 */
import { describe, expect, it } from 'vitest';
import { createProvisionerMetrics } from './metrics.js';
import { PoolService, type PoolServiceOptions } from './pool-service.js';
import type { EnsurePoolRequest, WarmImageResult } from './protocol.js';
import type { PoolProvisioner } from './provider.js';
import { StaticPoolProvisioner } from './provider.js';

/** Провайдер-наблюдатель: запоминает запросы `ensure`, живёт по `checkAlive`. */
class RecordingProvider implements PoolProvisioner {
  readonly requests: EnsurePoolRequest[] = [];
  readonly warmed: string[][] = [];
  readonly drains: string[] = [];
  readonly releases: string[] = [];
  /**
   * Ответ `check`: `true` — ресурс жив, `false` — мёртв, `Error` — сбой API
   * (сервис обязан считать пул живым, fail-open).
   */
  checkAlive: boolean | Error = true;
  checkCalls = 0;

  async ensure(req: EnsurePoolRequest): Promise<{ url: string; token: string }> {
    this.requests.push(req);
    // Адрес зависит от номера выдачи: пересоздание видно по смене url.
    const issued = this.requests.length;
    return { url: `http://exec-${issued}:5100`, token: `tok-${issued}` };
  }

  async drain(key: string): Promise<void> {
    this.drains.push(key);
  }

  async release(key: string): Promise<void> {
    this.releases.push(key);
  }

  async check(_key: string): Promise<boolean> {
    this.checkCalls += 1;
    if (this.checkAlive instanceof Error) throw this.checkAlive;
    return this.checkAlive;
  }

  async capabilities(): Promise<{ provider: string; profiles: string[] }> {
    return { provider: 'fake', profiles: ['default'] };
  }

  async warmImages(images: string[]): Promise<WarmImageResult[]> {
    this.warmed.push(images);
    return images.map((image) => ({ image, ok: true, nodes: 2 }));
  }
}

/** Сервис пулов с наблюдателем-провайдером и управляемыми часами. */
function makeHarness(opts: Partial<PoolServiceOptions> = {}): {
  service: PoolService;
  provider: RecordingProvider;
  advance: (ms: number) => void;
} {
  const provider = new RecordingProvider();
  let clock = 1_000_000;
  const service = new PoolService({
    provider,
    idleTimeoutMs: 900_000,
    sessionIdleTimeoutMs: 300_000,
    maxLifetimeMs: 43_200_000,
    drainGraceMs: 30_000,
    maxPools: 50,
    now: () => clock,
    // Логи жизненного цикла в тестах не нужны (проверяются отдельно).
    log: () => {},
    ...opts,
  });
  return { service, provider, advance: (ms) => (clock += ms) };
}

/** Сервис пулов с наблюдателем-провайдером (без управления часами). */
function makeService(): { service: PoolService; provider: RecordingProvider } {
  const { service, provider } = makeHarness();
  return { service, provider };
}

/** Запрос проектного пула. */
function poolRequest(overrides: Partial<EnsurePoolRequest> = {}): EnsurePoolRequest {
  return {
    key: 'project:p1:exec:default',
    scope: 'project',
    id: 'p1',
    class: 'exec',
    profile: 'default',
    ...overrides,
  };
}

describe('provisioner: спецификация профиля в запросе', () => {
  it('спецификация профиля доезжает до провайдера без изменений', async () => {
    const { service, provider } = makeService();
    const profileSpec = {
      image: 'registry.example/synth-executor:dev',
      network: 'restricted' as const,
      resources: { limits: { cpu: '2', memory: '4Gi' } },
    };

    await service.ensure(poolRequest({ profileSpec }));

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.profileSpec).toEqual(profileSpec);
  });

  it('запрос без спецификации уходит без неё (поведение прежнее)', async () => {
    const { service, provider } = makeService();

    await service.ensure(poolRequest());

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.profileSpec).toBeUndefined();
  });

  it('повторный ensure того же ключа спецификацию провайдеру не пересылает', async () => {
    const { service, provider } = makeService();

    const first = await service.ensure(
      poolRequest({ profileSpec: { image: 'registry.example/synth-executor:dev' } }),
    );
    const second = await service.ensure(
      poolRequest({ profileSpec: { image: 'registry.example/synth-executor:dev' } }),
    );

    // Пул тот же (идемпотентность сервиса) — провайдер зовётся один раз.
    expect(second).toEqual(first);
    expect(provider.requests).toHaveLength(1);
  });

  it('профиль и ключ пула в запросе не меняются (spec — только дополнение)', async () => {
    const { service, provider } = makeService();

    await service.ensure(
      poolRequest({
        key: 'session:s1:browser:browser',
        scope: 'session',
        id: 's1',
        class: 'browser',
        profile: 'browser',
        profileSpec: { image: 'registry.example/synth-executor:browser' },
      }),
    );

    expect(provider.requests[0]).toMatchObject({
      key: 'session:s1:browser:browser',
      scope: 'session',
      id: 's1',
      class: 'browser',
      profile: 'browser',
    });
  });
});

/* ---------------------------------------------------------------------------
 * Прогрев образов: сервис пробрасывает список провайдеру, а провайдер без
 * `warmImages` (static) — отказ `invalid_request` (подов кластера нет).
 * ------------------------------------------------------------------------ */
describe('provisioner: прогрев образов (сервис)', () => {
  it('список образов пробрасывается провайдеру, итог возвращается как есть', async () => {
    const { service, provider } = makeService();
    const images = ['registry.example/synth-executor:0.13.8'];
    const results = await service.warmImages(images);
    expect(provider.warmed).toEqual([images]);
    expect(results).toEqual([
      { image: images[0]!, ok: true, nodes: 2 },
    ]);
  });

  it('провайдер без warmImages (static) — invalid_request', async () => {
    const { service } = makeService();
    // Провайдер-наблюдатель умеет прогрев; провайдер без метода — static.
    const staticService = new PoolService({
      provider: new StaticPoolProvisioner({}, {}),
      idleTimeoutMs: 900_000,
      sessionIdleTimeoutMs: 300_000,
      maxLifetimeMs: 43_200_000,
      drainGraceMs: 30_000,
      maxPools: 50,
      log: () => {},
    });
    await expect(staticService.warmImages(['registry.example/img:1'])).rejects.toThrow(
      /kubernetes/,
    );
    // Сервис с наблюдателем — работает (см. тест выше).
    expect(service).toBeDefined();
  });
});

/* ---------------------------------------------------------------------------
 * Инвариант: выданный клиенту url указывает на **живой** ресурс.
 *
 * `ensure` не «возрождает» снимающийся пул (drain уже удалил под) и не отдаёт
 * адрес мёртвого ресурса: `draining`-запись снимается и создаётся заново, а
 * `ready`-запись периодически подтверждается провайдером (`check`, TTL).
 * ------------------------------------------------------------------------ */
describe('provisioner: ensure не выдаёт мёртвый пул', () => {
  it('draining-запись не возвращается: снятие доводится, ресурс создаётся заново', async () => {
    const { service, provider } = makeHarness();
    const key = 'project:p1:exec:default';
    const first = await service.ensure(poolRequest());

    // Reaper/`DELETE` снял пул: под у провайдера уже удаляется.
    expect(await service.drain(key)).toBe(true);

    const second = await service.ensure(poolRequest());

    expect(second.url).not.toBe(first.url);
    expect(second.url).toBe('http://exec-2:5100');
    // Провайдер зван дважды (второй раз — новый ресурс), запись живая.
    expect(provider.requests).toHaveLength(2);
    expect(provider.releases).toEqual([key]);
    expect(service.get(key)?.state).toBe('ready');
  });

  it('мёртвый ready-пул (check → false) пересоздаётся', async () => {
    const { service, provider, advance } = makeHarness();
    const key = 'project:p1:exec:default';
    const first = await service.ensure(poolRequest());

    // Под вытеснен мимо provisioner'а: записи нет, ресурса нет.
    provider.checkAlive = false;
    advance(15_000);

    const second = await service.ensure(poolRequest());

    expect(second.url).not.toBe(first.url);
    expect(provider.checkCalls).toBe(1);
    expect(provider.releases).toEqual([key]);
    expect(provider.requests).toHaveLength(2);
  });

  it('живой ready-пул (check → true) переиспользуется', async () => {
    const { service, provider, advance } = makeHarness();
    const first = await service.ensure(poolRequest());

    advance(15_000);
    const second = await service.ensure(poolRequest());

    expect(second).toEqual(first);
    expect(provider.checkCalls).toBe(1);
    expect(provider.releases).toEqual([]);
    expect(provider.requests).toHaveLength(1);
  });

  it('проверка живости соблюдает TTL: повторный ensure в пределах TTL check не дёргает', async () => {
    const { service, provider, advance } = makeHarness({ verifyTtlMs: 15_000 });
    await service.ensure(poolRequest());

    advance(14_999);
    await service.ensure(poolRequest());
    expect(provider.checkCalls).toBe(0);

    advance(1);
    await service.ensure(poolRequest());
    expect(provider.checkCalls).toBe(1);

    // После проверки TTL отсчитывается заново.
    advance(10_000);
    await service.ensure(poolRequest());
    expect(provider.checkCalls).toBe(1);
  });

  it('ошибка check не считается мёртвым пулом (fail-open)', async () => {
    const { service, provider, advance } = makeHarness();
    const first = await service.ensure(poolRequest());

    provider.checkAlive = new Error('403 Forbidden');
    advance(15_000);

    const second = await service.ensure(poolRequest());

    expect(second).toEqual(first);
    expect(provider.checkCalls).toBe(1);
    expect(provider.releases).toEqual([]);
    expect(provider.requests).toHaveLength(1);
  });

  it('события наблюдаемости: pool_stale_total и pool_recreated_total{reason}', async () => {
    const metrics = createProvisionerMetrics({ profiles: ['default'] });
    const { service, provider, advance } = makeHarness({ metrics });
    await service.ensure(poolRequest());

    // drain → ensure: пересоздание по причине drain.
    await service.drain('project:p1:exec:default');
    await service.ensure(poolRequest());
    expect(metrics.render().text).toContain(
      'synth_provisioner_pool_recreated_total{reason="drain"} 1',
    );

    // Мёртвый ресурс → пересоздание по причине stale.
    provider.checkAlive = false;
    advance(15_000);
    await service.ensure(poolRequest());
    const text = metrics.render().text;
    expect(text).toContain('synth_provisioner_pool_stale_total 1');
    expect(text).toContain('synth_provisioner_pool_recreated_total{reason="stale"} 1');
  });
});
