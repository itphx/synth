/**
 * ADR-156: разрешение варианта модель-группы (балансира).
 *
 * Контракты:
 *  - `priority` — первая живая по возрастанию `priority`, при равенстве — по
 *    порядку в массиве `variants`;
 *  - `least_busy` — минимум `inFlight / limit` (из реестра загрузки), при
 *    равенстве — по `priority`;
 *  - `round_robin` — циклический курсор на группу, сброс — `resetModelGroupRoundRobin`;
 *  - фильтры: выключенный провайдер/модель, ACL (`canUseModel`), проектный
 *    allowlist — вариант отбрасывается с причиной;
 *  - деградация: последние N retryable-исходов — вариант в конец, но не
 *    исключается, если других нет;
 *  - нет живых вариантов — `model_group_exhausted` с причинами по каждому;
 *  - failover: `exclude` отбрасывает уже опробованные в ходу пары (причина
 *    `attempted`), реестр попыток помнит их по сессии + ходу.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { ModelGroup } from '@itphx/synth-shared';
import {
  createModelGroupAttempts,
  createModelGroupHealth,
  createModelGroupLoadProbe,
  createModelGroupService,
  modelGroupExhaustedText,
  resetModelGroupRoundRobin,
  resolveGroupVariant,
  type ModelGroupLoadSnapshotEntry,
} from './model-groups.js';
import { MemoryDocumentRepository } from '../storage/memory/index.js';
import type { ProjectLlmConstraints } from './project-llm.js';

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

/** Проба загрузки из готового снимка (без планировщика). */
function loadProbe(entries: ModelGroupLoadSnapshotEntry[]) {
  return createModelGroupLoadProbe(() => entries);
}

describe('models/model-groups: стратегии', () => {
  beforeEach(() => {
    resetModelGroupRoundRobin();
  });

  it('priority: первый живой по возрастанию приоритета', () => {
    const resolution = resolveGroupVariant(group({
      variants: [
        { provider: 'p1', model: 'm1', priority: 5 },
        { provider: 'p2', model: 'm2', priority: 1 },
      ],
    }));
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant).toMatchObject({ provider: 'p2', model: 'm2' });
  });

  it('priority: при равных приоритетах — порядок в массиве (дефолт 0)', () => {
    const resolution = resolveGroupVariant(group({
      variants: [
        { provider: 'pz', model: 'mz' },
        { provider: 'pa', model: 'ma' },
      ],
    }));
    expect(resolution.ok && resolution.variant.provider).toBe('pz');
  });

  it('priority: мёртвый первый вариант — берётся следующий живой', () => {
    const resolution = resolveGroupVariant(group(), {
      provider: (name) => (name === 'p1' ? { enabled: false } : { enabled: true }),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant.provider).toBe('p2');
    expect(resolution.rejected).toEqual([
      expect.objectContaining({ provider: 'p1', code: 'provider_disabled' }),
    ]);
  });

  it('least_busy: выбирает пару с меньшей загрузкой', () => {
    const resolution = resolveGroupVariant(group({ strategy: 'least_busy' }), {
      load: loadProbe([
        { provider: 'p1', model: 'm1', inFlight: 3, limit: 4 },
        { provider: 'p2', model: 'm2', inFlight: 1, limit: 4 },
      ]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant.provider).toBe('p2');
  });

  it('least_busy: при равной загрузке — по приоритету', () => {
    const resolution = resolveGroupVariant(group({
      strategy: 'least_busy',
      variants: [
        { provider: 'p1', model: 'm1', priority: 3 },
        { provider: 'p2', model: 'm2', priority: 1 },
      ],
    }), {
      load: loadProbe([
        { provider: 'p1', model: 'm1', inFlight: 0, limit: 1 },
        { provider: 'p2', model: 'm2', inFlight: 0, limit: 1 },
      ]),
    });
    expect(resolution.ok && resolution.variant.provider).toBe('p2');
  });

  it('least_busy: без лимита (Infinity) сравнивает по числу вызовов в полёте', () => {
    const resolution = resolveGroupVariant(group({ strategy: 'least_busy' }), {
      load: loadProbe([
        { provider: 'p1', model: 'm1', inFlight: 2, limit: Number.POSITIVE_INFINITY },
        { provider: 'p2', model: 'm2', inFlight: 0, limit: Number.POSITIVE_INFINITY },
      ]),
    });
    expect(resolution.ok && resolution.variant.provider).toBe('p2');
  });

  it('round_robin: циклический перебор и сброс курсора', () => {
    const g = group({ strategy: 'round_robin' });
    const first = resolveGroupVariant(g);
    const second = resolveGroupVariant(g);
    const third = resolveGroupVariant(g);
    expect(first.ok && first.variant.provider).toBe('p1');
    expect(second.ok && second.variant.provider).toBe('p2');
    // Третий круг начинается сначала.
    expect(third.ok && third.variant.provider).toBe('p1');

    resetModelGroupRoundRobin('g1');
    const afterReset = resolveGroupVariant(g);
    expect(afterReset.ok && afterReset.variant.provider).toBe('p1');
  });
});

describe('models/model-groups: фильтры', () => {
  it('модель выключена — вариант отброшен с причиной model_disabled', () => {
    const resolution = resolveGroupVariant(group(), {
      model: (provider) => (provider === 'p1' ? { enabled: false } : { enabled: true }),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant.provider).toBe('p2');
    expect(resolution.rejected[0]).toMatchObject({ provider: 'p1', code: 'model_disabled' });
  });

  it('пары нет в каталоге (null) — model_missing / provider_missing', () => {
    const resolution = resolveGroupVariant(group({
      variants: [{ provider: 'gone', model: 'm' }],
    }), {
      provider: () => null,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reasons).toEqual([
      expect.objectContaining({ code: 'provider_missing', provider: 'gone' }),
    ]);
  });

  it('неизвестный каталог (undefined) — не отбраковывает', () => {
    const resolution = resolveGroupVariant(group(), {
      provider: () => undefined,
      model: () => undefined,
    });
    expect(resolution.ok).toBe(true);
  });

  it('ACL модели: пара вне доступа отбрасывается, ADMIN — bypass', () => {
    const access = { allowRoles: ['ADMIN'] };
    const denied = resolveGroupVariant(group(), {
      principal: { userId: 'u1', roles: ['USER'] },
      model: () => ({ enabled: true, access }),
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.reasons.every((reason) => reason.code === 'access_denied')).toBe(true);

    const allowed = resolveGroupVariant(group(), {
      principal: { userId: 'a1', roles: ['ADMIN'] },
      model: () => ({ enabled: true, access }),
    });
    expect(allowed.ok).toBe(true);
  });

  it('проектный allowlist: пара вне списка отбрасывается', () => {
    const projectConstraints: ProjectLlmConstraints = {
      allowedModels: [{ provider: 'p2', model: 'm2' }],
    };
    const resolution = resolveGroupVariant(group(), { projectConstraints });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant.provider).toBe('p2');
    expect(resolution.rejected).toEqual([
      expect.objectContaining({ provider: 'p1', code: 'project_forbidden' }),
    ]);
  });

  it('выключенная группа — group_disabled, пустая — group_empty', () => {
    const disabled = resolveGroupVariant(group({ enabled: false }));
    expect(disabled.ok).toBe(false);
    if (disabled.ok) return;
    expect(disabled.reasons[0]).toMatchObject({ code: 'group_disabled' });

    const empty = resolveGroupVariant(group({ variants: [] }));
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.reasons[0]).toMatchObject({ code: 'group_empty' });
  });

  it('model_group_exhausted собирает причины по всем вариантам', () => {
    const resolution = resolveGroupVariant(group(), {
      provider: (name) => ({ enabled: name === 'p2' }),
      model: () => ({ enabled: true, access: { denyRoles: ['USER'] } }),
      principal: { userId: 'u1', roles: ['USER'] },
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe('model_group_exhausted');
    expect(resolution.groupId).toBe('g1');
    expect(resolution.reasons).toHaveLength(2);
    expect(resolution.reasons[0]).toMatchObject({ provider: 'p1', code: 'provider_disabled' });
    expect(resolution.reasons[1]).toMatchObject({ provider: 'p2', code: 'access_denied' });
    // Текст отказа перечисляет варианты и причины (пользователь видит, почему).
    const text = modelGroupExhaustedText(resolution);
    expect(text).toContain('g1');
    expect(text).toContain('p1/m1');
    expect(text).toContain('access_denied');
  });
});

describe('models/model-groups: failover (exclude опробованных)', () => {
  it('exclude пропускает опробованный вариант и берёт следующий живой', () => {
    const resolution = resolveGroupVariant(group(), { exclude: [{ provider: 'p1', model: 'm1' }] });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant).toMatchObject({ provider: 'p2', model: 'm2' });
    expect(resolution.rejected).toEqual([
      expect.objectContaining({ provider: 'p1', code: 'attempted' }),
    ]);
  });

  it('все варианты опробованы — model_group_exhausted с причиной attempted', () => {
    const resolution = resolveGroupVariant(group(), {
      exclude: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe('model_group_exhausted');
    expect(resolution.total).toBe(2);
    expect(resolution.reasons.map((item) => item.code)).toEqual(['attempted', 'attempted']);
    expect(modelGroupExhaustedText(resolution)).toContain('attempted');
  });

  it('exclude не мешает фильтрам: у опробованного варианта причина — attempted', () => {
    const resolution = resolveGroupVariant(group(), {
      exclude: [{ provider: 'p1', model: 'm1' }],
      provider: (name) => (name === 'p2' ? { enabled: false } : { enabled: true }),
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reasons).toEqual([
      expect.objectContaining({ provider: 'p1', code: 'attempted' }),
      expect.objectContaining({ provider: 'p2', code: 'provider_disabled' }),
    ]);
  });

  it('exclude работает и со стратегией round_robin (курсор не возвращает опробованный)', () => {
    resetModelGroupRoundRobin();
    const pool = group({
      strategy: 'round_robin',
      variants: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    });
    const first = resolveGroupVariant(pool);
    expect(first.ok && first.variant.provider).toBe('p1');
    const second = resolveGroupVariant(pool, { exclude: [{ provider: 'p1', model: 'm1' }] });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.variant.provider).not.toBe('p1');
  });
});

describe('models/model-groups: реестр опробованных вариантов', () => {
  it('запоминает пары по сессии и ходу, дубликаты не растут', () => {
    const attempts = createModelGroupAttempts();
    attempts.record('s1', 'turn1', { provider: 'p1', model: 'm1' });
    attempts.record('s1', 'turn1', { provider: 'p1', model: 'm1' });
    attempts.record('s1', 'turn1', { provider: 'p2', model: 'm2' });

    expect(attempts.count('s1', 'turn1')).toBe(2);
    expect(attempts.list('s1', 'turn1')).toEqual([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ]);
  });

  it('новый ход — пустой список, явный clear снимает только свой ход', () => {
    const attempts = createModelGroupAttempts();
    attempts.record('s1', 'turn1', { provider: 'p1', model: 'm1' });
    attempts.record('s1', 'turn2', { provider: 'p2', model: 'm2' });
    expect(attempts.list('s1', 'turn2')).toHaveLength(1);

    attempts.clear('s1', 'turn1');
    expect(attempts.list('s1', 'turn1')).toEqual([]);
    expect(attempts.list('s1', 'turn2')).toHaveLength(1);

    attempts.clear('s1');
    expect(attempts.list('s1', 'turn2')).toEqual([]);
  });

  it('сессии не делят список: ключ включает sessionId', () => {
    const attempts = createModelGroupAttempts();
    attempts.record('s1', 'turn1', { provider: 'p1', model: 'm1' });
    expect(attempts.list('s2', 'turn1')).toEqual([]);
  });

  it('реестр ограничен по числу ходов (старые вытесняются)', () => {
    const attempts = createModelGroupAttempts({ maxTurns: 2 });
    attempts.record('s1', 'turn1', { provider: 'p1', model: 'm1' });
    attempts.record('s1', 'turn2', { provider: 'p2', model: 'm2' });
    attempts.record('s1', 'turn3', { provider: 'p3', model: 'm3' });
    expect(attempts.list('s1', 'turn1')).toEqual([]);
    expect(attempts.list('s1', 'turn3')).toHaveLength(1);
  });
});

describe('models/model-groups: деградация', () => {
  it('деградировавший вариант уходит в конец, но остаётся в пуле', () => {
    const health = createModelGroupHealth({ failureThreshold: 2 });
    health.record('p1', 'm1', 'fail');
    health.record('p1', 'm1', 'fail');
    expect(health.isDegraded('p1', 'm1')).toBe(true);

    const resolution = resolveGroupVariant(group(), { health });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant.provider).toBe('p2');
    expect(resolution.degraded).toBe(false);
  });

  it('все варианты деградировали — выбирается лучший из них (degraded: true)', () => {
    const health = createModelGroupHealth({ failureThreshold: 1 });
    health.record('p1', 'm1', 'fail');
    health.record('p2', 'm2', 'fail');

    const resolution = resolveGroupVariant(group(), { health });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.degraded).toBe(true);
    expect(resolution.variant.provider).toBe('p1');
  });

  it('успешный вызов сбрасывает серию: окно считает подряд идущие ошибки', () => {
    const health = createModelGroupHealth({ failureThreshold: 3 });
    health.record('p1', 'm1', 'fail');
    health.record('p1', 'm1', 'fail');
    health.record('p1', 'm1', 'ok');
    health.record('p1', 'm1', 'fail');
    expect(health.consecutiveFailures('p1', 'm1')).toBe(1);
    expect(health.isDegraded('p1', 'm1')).toBe(false);
  });

  it('окно ограничено по времени: старые исходы не учитываются', () => {
    let now = 1_000;
    const health = createModelGroupHealth({ failureThreshold: 2, windowMs: 1_000, now: () => now });
    health.record('p1', 'm1', 'fail', now);
    health.record('p1', 'm1', 'fail', now);
    expect(health.isDegraded('p1', 'm1', now)).toBe(true);
    now += 5_000;
    expect(health.isDegraded('p1', 'm1', now)).toBe(false);
  });
});

describe('models/model-groups: сервис поверх порта хранения', () => {
  let groups: MemoryDocumentRepository<ModelGroup>;

  beforeEach(async () => {
    groups = new MemoryDocumentRepository<ModelGroup>();
    await groups.save('g1', group());
  });

  it('resolve читает группу из порта и возвращает вариант', async () => {
    const service = createModelGroupService({ groups });
    const resolution = await service.resolve('g1');
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.variant).toMatchObject({ provider: 'p1', model: 'm1' });
  });

  it('неизвестная группа — model_group_exhausted с причиной group_missing', async () => {
    const service = createModelGroupService({ groups });
    const resolution = await service.resolve('nope');
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reasons[0]).toMatchObject({ code: 'group_missing' });
  });

  it('выключенная группа не резолвится', async () => {
    await groups.save('g2', group({ id: 'g2', enabled: false }));
    const service = createModelGroupService({ groups });
    const resolution = await service.resolve('g2');
    expect(resolution.ok).toBe(false);
  });

  it('list отдаёт все группы реестра', async () => {
    await groups.save('g2', group({ id: 'g2' }));
    const service = createModelGroupService({ groups });
    const all = await service.list();
    expect(all.map((item) => item.id).sort()).toEqual(['g1', 'g2']);
  });
});
