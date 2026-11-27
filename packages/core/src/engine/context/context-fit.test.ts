/**
 * Предохранитель контекстного окна — единый шов `assertContextFits`.
 *
 * Матрица решения: блокировка возможна **только** при
 * `policy === 'enforce'` + `windowSource === 'catalog'` + `estimated > window − reserve`.
 * Всё остальное — разрешение: `warn`/`off` не блокируют никогда, «примерное»
 * окно (`fallback` — справочник известных моделей) не блокирует даже при
 * `enforce`, неизвестное окно (`0`) не блокирует по определению.
 *
 * Второй контракт — `resolveContextWindowInfo`: источник окна различает только
 * тот, кто знает про каталог (`getCatalogContextWindow`). Источник без этого
 * метода ручается за окно — известное окно трактуется как `catalog` (прежнее
 * поведение проверок сохраняется).
 */
import { describe, it, expect } from 'vitest';
import {
  assertContextFits,
  resolveContextWindowInfo,
  CONTEXT_WINDOW_EXCEEDED_CODE,
} from './context-fit.js';
import type { ContextWindowProbe } from './context-fit.js';
import type { ContextWindowPolicy } from '@itphx/synth-shared';

/** Окно и резерв теста: `allowLimit = 100000 − 20000 = 80000`. */
const WINDOW = 100_000;
const RESERVE = 20_000;
const ALLOW_LIMIT = WINDOW - RESERVE;

/** Оценка «ровно на лимите» — граница: превышение строгое (`>`). */
const AT_LIMIT = ALLOW_LIMIT;

function check(input: {
  policy: ContextWindowPolicy;
  estimatedTokens: number;
  windowSource: 'catalog' | 'fallback';
  windowTokens?: number;
  reserveTokens?: number;
  model?: string;
}) {
  return assertContextFits({
    policy: input.policy,
    estimatedTokens: input.estimatedTokens,
    windowTokens: input.windowTokens ?? WINDOW,
    windowSource: input.windowSource,
    ...(input.reserveTokens !== undefined ? { reserveTokens: input.reserveTokens } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
}

describe('assertContextFits — матрица policy × windowSource × превышение', () => {
  it('enforce + catalog + превышение → блок с кодом и деталями', () => {
    const result = check({
      policy: 'enforce',
      windowSource: 'catalog',
      estimatedTokens: ALLOW_LIMIT + 1,
      reserveTokens: RESERVE,
      model: 'm',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE);
    expect(result.code).toBe('CONTEXT_WINDOW_EXCEEDED');
    expect(result.details).toEqual({
      model: 'm',
      windowTokens: WINDOW,
      estimatedTokens: ALLOW_LIMIT + 1,
      allowLimit: ALLOW_LIMIT,
      overBy: 1,
      windowSource: 'catalog',
    });
    // Решение арифметики — то же, что у `checkContextWindowWindow`.
    expect(result.decision).toMatchObject({ action: 'block', reason: 'exceeded', allowLimit: ALLOW_LIMIT });
  });

  it('enforce + catalog + оценка ровно на лимите → не блокирует (строгое >)', () => {
    const result = check({
      policy: 'enforce', windowSource: 'catalog', estimatedTokens: AT_LIMIT, reserveTokens: RESERVE,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.decision).toMatchObject({ action: 'allow', reason: 'fits', allowLimit: ALLOW_LIMIT });
  });

  it('enforce + catalog + оценка ниже лимита → не блокирует', () => {
    const result = check({ policy: 'enforce', windowSource: 'catalog', estimatedTokens: 10_000 });

    expect(result.ok).toBe(true);
  });

  it('warn + catalog + превышение → не блокирует (политика «мягкая»)', () => {
    const result = check({ policy: 'warn', windowSource: 'catalog', estimatedTokens: WINDOW * 10 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.decision).toMatchObject({ action: 'allow', reason: 'fits' });
  });

  it('off + catalog + превышение → проверок нет', () => {
    const result = check({ policy: 'off', windowSource: 'catalog', estimatedTokens: WINDOW * 10 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.decision).toMatchObject({ action: 'allow', reason: 'policy_off' });
  });

  it('enforce + fallback («примерное» окно) + превышение → не блокирует', () => {
    // Оценка против оценки дала бы ложные запреты на ровном месте: окно из
    // справочника — не факт о модели, поэтому блокировки по нему нет.
    const result = check({ policy: 'enforce', windowSource: 'fallback', estimatedTokens: WINDOW * 10 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Арифметика «превышено» при этом видна — решение сужено источником окна.
    expect(result.decision).toMatchObject({ action: 'block', reason: 'exceeded' });
  });

  it('warn + fallback + превышение → не блокирует', () => {
    expect(check({ policy: 'warn', windowSource: 'fallback', estimatedTokens: WINDOW * 10 }).ok).toBe(true);
  });

  it('off + fallback → не блокирует', () => {
    expect(check({ policy: 'off', windowSource: 'fallback', estimatedTokens: WINDOW * 10 }).ok).toBe(true);
  });

  it('enforce + catalog + неизвестное окно (0) → не блокирует', () => {
    const result = check({
      policy: 'enforce', windowSource: 'catalog', windowTokens: 0, estimatedTokens: 10_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.decision).toMatchObject({ action: 'allow', reason: 'unknown_window' });
    expect(result.decision.allowLimit).toBeUndefined();
  });

  it('enforce + catalog + резерв больше окна (отрицательный лимит) → блок, overBy по формуле', () => {
    const result = assertContextFits({
      policy: 'enforce',
      windowTokens: 100,
      reserveTokens: 1024,
      estimatedTokens: 10,
      windowSource: 'catalog',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details.allowLimit).toBe(-924);
    expect(result.details.overBy).toBe(934);
    expect(result.details.overBy).toBe(10 - (-924));
  });
});

describe('assertContextFits — резерв и детали', () => {
  it('reserveTokens уменьшает allowLimit ровно на резерв', () => {
    const withoutReserve = check({
      policy: 'enforce', windowSource: 'catalog', estimatedTokens: WINDOW - 1,
    });
    expect(withoutReserve.ok).toBe(true);
    if (!withoutReserve.ok) return;
    expect(withoutReserve.decision.allowLimit).toBe(WINDOW);

    const withReserve = check({
      policy: 'enforce', windowSource: 'catalog', estimatedTokens: WINDOW - 1, reserveTokens: RESERVE,
    });
    expect(withReserve.ok).toBe(false);
    if (withReserve.ok) return;
    expect(withReserve.details.allowLimit).toBe(ALLOW_LIMIT);
  });

  it('нет резерва и нет модели — детали без `model`, лимит равен окну', () => {
    const result = check({
      policy: 'enforce', windowSource: 'catalog', estimatedTokens: WINDOW + 5,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('model' in result.details).toBe(false);
    expect(result.details.allowLimit).toBe(WINDOW);
    expect(result.details.overBy).toBe(5);
  });

  it('overBy считается от лимита, а не от окна', () => {
    const result = check({
      policy: 'enforce',
      windowSource: 'catalog',
      estimatedTokens: 90_000,
      reserveTokens: RESERVE,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details.overBy).toBe(90_000 - ALLOW_LIMIT);
    expect(result.details.overBy).toBe(10_000);
  });

  it('отрицательный резерв не увеличивает лимит (резерв ≥ 0)', () => {
    const result = check({
      policy: 'enforce',
      windowSource: 'catalog',
      estimatedTokens: WINDOW + 1,
      reserveTokens: -1000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // `checkContextWindowWindow` берёт max(0, reserve) — окно не «расширяется».
    expect(result.details.allowLimit).toBe(WINDOW);
  });
});

describe('resolveContextWindowInfo — источник окна', () => {
  function probe(parts: ContextWindowProbe): ContextWindowProbe {
    return parts;
  }

  it('каталог задан (> 0) → catalog, справочник не consulted', () => {
    const getContextWindow = () => 1_000_000;
    const info = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 200_000, getContextWindow }),
      'm',
    );

    expect(info).toEqual({ windowTokens: 200_000, windowSource: 'catalog' });
  });

  it('каталога нет (0) + известное справочное окно → fallback', () => {
    const info = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 0, getContextWindow: () => 128_000 }),
      'm',
    );

    expect(info).toEqual({ windowTokens: 128_000, windowSource: 'fallback' });
  });

  it('каталога нет и справочник молчит (0) → fallback с неизвестным окном', () => {
    const info = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 0, getContextWindow: () => 0 }),
      'm',
    );

    expect(info).toEqual({ windowTokens: 0, windowSource: 'fallback' });
  });

  it('источник без `getCatalogContextWindow` ручается за окно → catalog (прежнее поведение)', () => {
    const info = resolveContextWindowInfo(probe({ getContextWindow: () => 200_000 }), 'm');

    expect(info).toEqual({ windowTokens: 200_000, windowSource: 'catalog' });
  });

  it('источник без методов / null → окно неизвестно (0), источник catalog', () => {
    expect(resolveContextWindowInfo(null)).toEqual({ windowTokens: 0, windowSource: 'catalog' });
    expect(resolveContextWindowInfo(undefined)).toEqual({ windowTokens: 0, windowSource: 'catalog' });
    expect(resolveContextWindowInfo(probe({}))).toEqual({ windowTokens: 0, windowSource: 'catalog' });
  });

  it('мусор из источника (NaN/отрицательное) трактуется как «окно неизвестно»', () => {
    const info = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 0, getContextWindow: () => Number.NaN }),
      'm',
    );
    expect(info).toEqual({ windowTokens: 0, windowSource: 'fallback' });

    const negative = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 0, getContextWindow: () => -5 }),
      'm',
    );
    expect(negative).toEqual({ windowTokens: 0, windowSource: 'fallback' });
  });

  it('modelId прокидывается в источник окна', () => {
    const seen: Array<string | undefined> = [];
    resolveContextWindowInfo(
      probe({
        getCatalogContextWindow: (modelId?: string) => {
          seen.push(modelId);
          return 0;
        },
        getContextWindow: (modelId?: string) => {
          seen.push(modelId);
          return 1000;
        },
      }),
      'some-model',
    );

    expect(seen).toEqual(['some-model', 'some-model']);
  });

  it('связка с assertContextFits: fallback-окно при enforce не блокирует', () => {
    const info = resolveContextWindowInfo(
      probe({ getCatalogContextWindow: () => 0, getContextWindow: () => 1000 }),
      'm',
    );
    const result = assertContextFits({
      policy: 'enforce',
      estimatedTokens: 5000,
      windowTokens: info.windowTokens,
      windowSource: info.windowSource,
      reserveTokens: 100,
    });

    expect(result.ok).toBe(true);
  });
});
