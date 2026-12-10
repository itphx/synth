/**
 * ADR-156: модель-группа (балансир) в выборе пары хода (`routeProvider`).
 *
 * Контракты:
 *  - у сессии задан `settings.modelGroup` — вариант резолвится **на границе
 *    хода** (до первого LLM-вызова), и **фактическая** пара фиксируется в
 *    настройках сессии (`applyModelPair`), поэтому в историю/счётчики/события
 *    идёт именно она;
 *  - явная пара агента сильнее группы: группа не резолвится вовсе;
 *  - группа исчерпана → `null` + колбэк `onModelGroupExhausted` (вызывающий
 *    отдаёт понятный отказ `model_group_exhausted`, а не «провайдер не найден»);
 *  - без резолвера группы (`resolveModelGroupVariant` не задан) — прежнее
 *    поведение (группа игнорируется);
 *  - **failover на повторе шага**: первый вызов упал retryable-ошибкой — повтор
 *    идёт следующим живым вариантом (реестр `ModelGroupAttempts` + `exclude`),
 *    не больше `MODEL_GROUP_MAX_VARIANTS_PER_TURN` вариантов на ход, затем —
 *    прежний путь; все варианты опробованы → `model_group_exhausted`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  LLMChunk,
  LLMResponse,
  Message,
  ModelGroup,
  ProviderConfig as SharedProviderConfig,
  Session,
} from '@itphx/synth-shared';
import { BaseProvider, ProviderFactory } from '../../providers/base.js';
import {
  createModelGroupAttempts,
  MODEL_GROUP_MAX_VARIANTS_PER_TURN,
  resolveGroupVariant,
  type ModelGroupAttemptsTracker,
} from '../../models/model-groups.js';
import { routeProvider, type RouteProviderDeps, type RouteProviderOptions } from './routing.js';

class MockProvider extends BaseProvider {
  async chat(): Promise<LLMResponse> {
    return { content: 'ok', model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  async *chatAsync(): AsyncGenerator<LLMChunk> {
    yield { content: 'ok', isFinal: true, model: this.model };
  }

  getProviderName(): string {
    return 'groupmock';
  }
}

function makeSession(settings: Record<string, unknown> = {}): Session {
  return { id: 's1', userId: 'u1', settings: { ...settings } } as unknown as Session;
}

function makeMessage(streamId = 'turn-1'): Message {
  return { id: 'm1', role: 'user', content: 'привет', metadata: { stream_id: streamId } } as unknown as Message;
}

function makeDeps(overrides: Partial<RouteProviderDeps> = {}): RouteProviderDeps {
  const configs: Record<string, SharedProviderConfig> = {
    p1: {
      name: 'p1', type: 'groupmock', baseUrl: 'http://p1.local', apiKey: '', defaultModel: 'dm1',
    } as unknown as SharedProviderConfig,
    p2: {
      name: 'p2', type: 'groupmock', baseUrl: 'http://p2.local', apiKey: '', defaultModel: 'dm2',
    } as unknown as SharedProviderConfig,
    p3: {
      name: 'p3', type: 'groupmock', baseUrl: 'http://p3.local', apiKey: '', defaultModel: 'dm3',
    } as unknown as SharedProviderConfig,
    p4: {
      name: 'p4', type: 'groupmock', baseUrl: 'http://p4.local', apiKey: '', defaultModel: 'dm4',
    } as unknown as SharedProviderConfig,
  };
  return {
    providerLoader: (name: string) => configs[name] ?? null,
    optimizer: null,
    router: null,
    gateway: {
      gatewayConfig: null,
      gatewayPatternStore: null,
      obfMapStore: null,
      gatewayAudit: null,
      gatewayRateLimiter: null,
      gatewayPayloadLogPath: undefined,
    },
    ...overrides,
  };
}

function group(overrides: Partial<ModelGroup> = {}): ModelGroup {
  return {
    id: 'g1',
    enabled: true,
    strategy: 'priority',
    variants: [
      { provider: 'p1', model: 'm1', priority: 0 },
      { provider: 'p2', model: 'm2', priority: 1 },
    ],
    ...overrides,
  };
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-groups-'));
  ProviderFactory.register('groupmock', MockProvider);
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('engine/orchestrator/routing: модель-группа', () => {
  it('группа резолвится: пара варианта уходит в провайдера и фиксируется в настройках', async () => {
    const applied: Array<Record<string, unknown>> = [];
    const session = makeSession({ modelGroup: 'g1', provider: 'p9', model: 'old' });
    const result = await routeProvider(session, makeMessage(), undefined, undefined, makeDeps({
      resolveModelGroupVariant: ({ groupId }) => {
        expect(groupId).toBe('g1');
        return { ok: true, group: group(), variant: { provider: 'p2', model: 'm2', priority: 1 }, degraded: false, rejected: [] };
      },
      applyModelPair: (args) => {
        applied.push({ provider: args.provider, model: args.model, groupId: args.groupId });
        args.session.settings.provider = args.provider;
        args.session.settings.model = args.model;
      },
    }));

    expect(result).toMatchObject({ providerName: 'p2', modelName: 'm2', modelGroup: 'g1' });
    expect(applied).toEqual([{ provider: 'p2', model: 'm2', groupId: 'g1' }]);
    // Фактическая пара — в настройках сессии (её же читают история/счётчики).
    expect(session.settings.provider).toBe('p2');
    expect(session.settings.model).toBe('m2');
    // Группа остаётся «как выбрано».
    expect(session.settings.modelGroup).toBe('g1');
  });

  it('явная пара агента сильнее группы — группа не резолвится', async () => {
    const resolve = vi.fn();
    const session = makeSession({ modelGroup: 'g1' });
    const result = await routeProvider(session, makeMessage(), undefined, undefined, makeDeps({
      resolveModelGroupVariant: resolve,
    }), { provider: 'p1', model: 'agent-model' });

    expect(resolve).not.toHaveBeenCalled();
    expect(result).toMatchObject({ providerName: 'p1', modelName: 'agent-model' });
  });

  it('группа исчерпана → null и колбэк с причинами', async () => {
    const failures: unknown[] = [];
    const result = await routeProvider(
      makeSession({ modelGroup: 'g1' }), makeMessage(), undefined, undefined,
      makeDeps({
        resolveModelGroupVariant: () => ({
          ok: false,
          code: 'model_group_exhausted',
          groupId: 'g1',
          total: 2,
          reasons: [
            { provider: 'p1', model: 'm1', code: 'provider_disabled', reason: 'провайдер выключен' },
          ],
        }),
      }),
      {},
      { onModelGroupExhausted: (failure) => { failures.push(failure); } },
    );

    expect(result).toBeNull();
    expect(failures).toEqual([{
      code: 'model_group_exhausted',
      groupId: 'g1',
      reasons: [{ provider: 'p1', model: 'm1', code: 'provider_disabled', reason: 'провайдер выключен' }],
    }]);
  });

  it('без резолвера группы сессия идёт прежним путём (группа игнорируется)', async () => {
    const session = makeSession({ modelGroup: 'g1', provider: 'p1', model: 'session-model' });
    const result = await routeProvider(session, makeMessage(), undefined, undefined, makeDeps());
    expect(result).toMatchObject({ providerName: 'p1', modelName: 'session-model' });
  });

  it('деградация не блокирует ход: вариант всё равно выбран', async () => {
    const result = await routeProvider(
      makeSession({ modelGroup: 'g1' }), makeMessage(), undefined, undefined,
      makeDeps({
        resolveModelGroupVariant: () => ({
          ok: true,
          group: group(),
          variant: { provider: 'p1', model: 'm1' },
          degraded: true,
          rejected: [],
        }),
      }),
    );
    expect(result).toMatchObject({ providerName: 'p1', modelName: 'm1', modelGroup: 'g1' });
  });
});

/**
 * Зависимости с **настоящим** резолвером группы и реестром попыток: так тест
 * проверяет именно связку «реестр → exclude → следующий вариант», а не мок,
 * который сам решает, какой вариант вернуть.
 */
function failoverDeps(
  attempts: ModelGroupAttemptsTracker,
  pool: ModelGroup,
  extra: Partial<RouteProviderDeps> = {},
): RouteProviderDeps {
  return makeDeps({
    modelGroupAttempts: attempts,
    resolveModelGroupVariant: ({ exclude }) => resolveGroupVariant(pool, {
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    }),
    ...extra,
  });
}

/** Группа из N вариантов p1/m1 … pN/mN без приоритетов (порядок = приоритет). */
function poolGroup(count: number): ModelGroup {
  return group({
    variants: Array.from({ length: count }, (_, index) => ({
      provider: `p${index + 1}`,
      model: `m${index + 1}`,
    })),
  });
}

describe('engine/orchestrator/routing: failover модель-группы на повторе шага', () => {
  it('первый вариант упал rate_limit — повтор идёт следующим вариантом', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(3));
    const message = makeMessage();
    const session = () => makeSession({ modelGroup: 'g1' });

    // Попытка 1 — первый живой вариант; в реальности вызов упал rate_limit.
    const first = await routeProvider(session(), message, undefined, undefined, deps);
    expect(first).toMatchObject({ providerName: 'p1', modelName: 'm1', modelGroup: 'g1' });

    // Повтор шага (тот же ход) — следующий живой вариант.
    const second = await routeProvider(session(), message, undefined, undefined, deps);
    expect(second).toMatchObject({ providerName: 'p2', modelName: 'm2', modelGroup: 'g1' });

    // Список опробованных — в реестре хода (диагностика/лимит).
    expect(attempts.list('s1', 'turn-1')).toEqual([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ]);
  });

  it('два падения — третий вариант', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(3));
    const message = makeMessage();

    await routeProvider(makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps);
    await routeProvider(makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps);
    const third = await routeProvider(
      makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps,
    );
    expect(third).toMatchObject({ providerName: 'p3', modelName: 'm3' });
    expect(attempts.count('s1', 'turn-1')).toBe(3);
  });

  it('все варианты упали — model_group_exhausted с причинами', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(2));
    const message = makeMessage();
    const failures: unknown[] = [];
    const options: RouteProviderOptions = { onModelGroupExhausted: (failure) => { failures.push(failure); } };

    const first = await routeProvider(
      makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps, {}, options,
    );
    expect(first).toMatchObject({ providerName: 'p1' });
    const second = await routeProvider(
      makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps, {}, options,
    );
    expect(second).toMatchObject({ providerName: 'p2' });

    // Варианты кончились: отказ яснее оператору, чем та же ошибка провайдера.
    const third = await routeProvider(
      makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps, {}, options,
    );
    expect(third).toBeNull();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      code: 'model_group_exhausted',
      groupId: 'g1',
      reasons: [
        expect.objectContaining({ provider: 'p1', code: 'attempted' }),
        expect.objectContaining({ provider: 'p2', code: 'attempted' }),
      ],
    });
  });

  it('лимит перебора: после трёх вариантов повтор идёт прежним путём (исходная ошибка)', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(5));
    const message = makeMessage();
    const session = () => makeSession({ modelGroup: 'g1' });

    const picked: string[] = [];
    for (let index = 0; index < MODEL_GROUP_MAX_VARIANTS_PER_TURN; index += 1) {
      const result = await routeProvider(session(), message, undefined, undefined, deps);
      picked.push(String(result?.providerName));
    }
    expect(picked).toEqual(['p1', 'p2', 'p3']);

    // Четвёртая попытка уже за лимитом: резолв без exclude — стратегия снова
    // берёт первый живой вариант, и терминальной причиной станет ошибка провайдера.
    const beyond = await routeProvider(session(), message, undefined, undefined, deps);
    expect(beyond).toMatchObject({ providerName: 'p1', modelName: 'm1' });
    expect(attempts.count('s1', 'turn-1')).toBe(MODEL_GROUP_MAX_VARIANTS_PER_TURN);
  });

  it('опробованные сбрасываются на новом ходу', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(3));

    // Ход 1: два варианта опробованы.
    const turn1 = makeMessage('turn-1');
    await routeProvider(makeSession({ modelGroup: 'g1' }), turn1, undefined, undefined, deps);
    const secondTurn1 = await routeProvider(
      makeSession({ modelGroup: 'g1' }), turn1, undefined, undefined, deps,
    );
    expect(secondTurn1).toMatchObject({ providerName: 'p2' });

    // Новая реплика — новый ход: список опробованных пуст, снова первый вариант.
    const turn2 = makeMessage('turn-2');
    const firstTurn2 = await routeProvider(
      makeSession({ modelGroup: 'g1' }), turn2, undefined, undefined, deps,
    );
    expect(firstTurn2).toMatchObject({ providerName: 'p1' });
    expect(attempts.list('s1', 'turn-2')).toEqual([{ provider: 'p1', model: 'm1' }]);
    // Список хода 1 при этом не тронут (ключ разный).
    expect(attempts.count('s1', 'turn-1')).toBe(2);
  });

  it('без группы поведение не меняется: реестр попыток не трогается', async () => {
    const attempts = createModelGroupAttempts();
    const deps = failoverDeps(attempts, poolGroup(3));
    const session = makeSession({ provider: 'p1', model: 'session-model' });

    const first = await routeProvider(session, makeMessage(), undefined, undefined, deps);
    const second = await routeProvider(session, makeMessage(), undefined, undefined, deps);
    expect(first).toMatchObject({ providerName: 'p1', modelName: 'session-model' });
    expect(second).toMatchObject({ providerName: 'p1', modelName: 'session-model' });
    expect(attempts.count('s1', 'turn-1')).toBe(0);
  });

  it('без реестра попыток группа резолвится заново (поведение прежних версий)', async () => {
    const deps = makeDeps({
      resolveModelGroupVariant: ({ exclude }) => resolveGroupVariant(poolGroup(3), {
        ...(exclude && exclude.length > 0 ? { exclude } : {}),
      }),
    });
    const message = makeMessage();
    const first = await routeProvider(makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps);
    const second = await routeProvider(makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps);
    expect(first).toMatchObject({ providerName: 'p1' });
    expect(second).toMatchObject({ providerName: 'p1' });
  });

  it('исключённый вариант не возвращается, даже если он единственный живой', async () => {
    // Второй вариант мёртв (выключен) — после падения первого живых не осталось.
    const attempts = createModelGroupAttempts();
    const failures: unknown[] = [];
    const deps = makeDeps({
      modelGroupAttempts: attempts,
      resolveModelGroupVariant: ({ exclude }) => resolveGroupVariant(poolGroup(2), {
        ...(exclude && exclude.length > 0 ? { exclude } : {}),
        provider: (name) => ({ enabled: name !== 'p2' }),
      }),
    });
    const message = makeMessage();

    const first = await routeProvider(makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps);
    expect(first).toMatchObject({ providerName: 'p1' });

    const second = await routeProvider(
      makeSession({ modelGroup: 'g1' }), message, undefined, undefined, deps, {},
      { onModelGroupExhausted: (failure) => { failures.push(failure); } },
    );
    expect(second).toBeNull();
    expect(failures).toHaveLength(1);
  });
});
