import { describe, it, expect } from 'vitest';
import {
  computeCacheHitRate,
  computeUsageCost,
  normalizePromptUsage,
  parseUsageCost,
  readProviderCacheTokens,
} from './usage.js';
import type { TokenUsage } from '@itphx/synth-shared';

const USAGE: TokenUsage = {
  inputTokens: 100,
  outputTokens: 10,
  totalTokens: 110,
  cacheReadTokens: 40,
  cacheWriteTokens: 20,
};

describe('computeCacheHitRate (ADR-070 §2.3)', () => {
  it('считает долю кэшированных входных токенов', () => {
    expect(computeCacheHitRate(50, 100)).toBe(0.5);
    expect(computeCacheHitRate(100, 100)).toBe(1);
    expect(computeCacheHitRate(0, 100)).toBe(0);
  });

  it('возвращает 0 при inputTokens === 0 (граничный случай)', () => {
    expect(computeCacheHitRate(10, 0)).toBe(0);
    expect(computeCacheHitRate(0, 0)).toBe(0);
    expect(computeCacheHitRate(undefined, undefined)).toBe(0);
  });

  it('undefined cacheRead трактуется как 0', () => {
    expect(computeCacheHitRate(undefined, 100)).toBe(0);
  });

  it('результат ограничен 0..1: кэш — часть входа', () => {
    // Кривой usage (кэш больше «входа»: провайдер отдал вход без кэша) не
    // превращается в «попадание 500%» в статистике и UI.
    expect(computeCacheHitRate(500, 100)).toBe(1);
    expect(computeCacheHitRate(-5, 100)).toBe(0);
    // Нечисловое значение — не «идеальный кэш», а отсутствие данных.
    expect(computeCacheHitRate(Number.POSITIVE_INFINITY, 100)).toBe(0);
  });
});

describe('normalizePromptUsage (семантика prompt_tokens)', () => {
  it('OpenAI-семантика по умолчанию: prompt_tokens включает кэш', () => {
    const usage = normalizePromptUsage({
      promptTokens: 100,
      cachedTokens: 40,
      outputTokens: 10,
      totalTokens: 110,
    });
    expect(usage).toEqual({ inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 40 });
    // Инвариант ADR-070 §2.3: nonCached + cacheRead = input.
    expect(usage.inputTokens - usage.cacheReadTokens).toBe(60);
  });

  it('явный флаг false: prompt_tokens — только некэшированная часть (cloud.ru)', () => {
    // Живой замер 2026-11-27: {prompt_tokens: 50, cached_tokens: 7168}.
    const usage = normalizePromptUsage({
      promptTokens: 50,
      cachedTokens: 7168,
      outputTokens: 26,
      totalTokens: 76,
      cacheTokensInPrompt: false,
    });
    expect(usage.inputTokens).toBe(7218);
    expect(usage.cacheReadTokens).toBe(7168);
    // Провайдер занизил итог (76 — только видимая часть) → поднимаем до входа+выхода.
    expect(usage.totalTokens).toBe(7218 + 26);
  });

  it('явный флаг true: даже при cached > prompt кэш не прибавляется', () => {
    const usage = normalizePromptUsage({
      promptTokens: 50,
      cachedTokens: 7168,
      outputTokens: 26,
      totalTokens: 76,
      cacheTokensInPrompt: true,
    });
    expect(usage.inputTokens).toBe(50);
    // Кламп: кэш не больше входа (иначе hit-rate > 100%).
    expect(usage.cacheReadTokens).toBe(50);
    expect(usage.totalTokens).toBe(76);
  });

  it('авто-детект: cached > prompt → вход без кэша (без конфига)', () => {
    const usage = normalizePromptUsage({
      promptTokens: 50,
      cachedTokens: 7168,
      outputTokens: 26,
      totalTokens: 76,
    });
    expect(usage.inputTokens).toBe(7218);
    expect(usage.cacheReadTokens).toBe(7168);
  });

  it('авто-детект не срабатывает на OpenAI-семантике (cached <= prompt)', () => {
    const usage = normalizePromptUsage({
      promptTokens: 7218,
      cachedTokens: 7168,
      outputTokens: 26,
      totalTokens: 7244,
    });
    expect(usage.inputTokens).toBe(7218);
    expect(usage.cacheReadTokens).toBe(7168);
    expect(usage.totalTokens).toBe(7244);
  });

  it('total не опускается ниже input + output (провайдер занизил итог)', () => {
    const usage = normalizePromptUsage({
      promptTokens: 100,
      cachedTokens: 0,
      outputTokens: 20,
      totalTokens: 0,
    });
    expect(usage.totalTokens).toBe(120);
  });

  it('пустой usage → нули без NaN', () => {
    expect(normalizePromptUsage({
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    })).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 });
  });

  it('отрицательные/нечисловые значения → 0', () => {
    const usage = normalizePromptUsage({
      promptTokens: -10,
      cachedTokens: Number.NaN,
      outputTokens: -1,
      totalTokens: -3,
    });
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 });
  });
});

describe('computeUsageCost (ADR-070 §2.6)', () => {
  it('возвращает null без usage или без pricing', () => {
    expect(computeUsageCost(undefined, { inputPrice: 1 })).toBeNull();
    expect(computeUsageCost(USAGE, null)).toBeNull();
    expect(computeUsageCost(USAGE, undefined)).toBeNull();
  });

  it('возвращает null, если ни одна цена не задана (не путать с «бесплатно»)', () => {
    expect(computeUsageCost(USAGE, {})).toBeNull();
    expect(
      computeUsageCost(USAGE, {
        inputPrice: undefined,
        outputPrice: undefined,
        cacheReadPrice: undefined,
        cacheWritePrice: undefined,
      }),
    ).toBeNull();
  });

  it('считает стоимость, если задана хотя бы одна цена', () => {
    const onlyInput = computeUsageCost(USAGE, { inputPrice: 1 });
    expect(onlyInput).not.toBeNull();
    expect(onlyInput!.costUsd).toBeCloseTo(100 / 1_000_000, 12);
    expect(onlyInput!.breakdown).toEqual({
      input: 100 / 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('суммирует все заданные цены', () => {
    const cost = computeUsageCost(USAGE, {
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.5,
      cacheWritePrice: 1.5,
    });
    expect(cost).not.toBeNull();
    const div = 1_000_000;
    expect(cost!.costUsd).toBeCloseTo((100 * 1 + 10 * 2 + 40 * 0.5 + 20 * 1.5) / div, 12);
  });

  it('цена 0 — валидная (задана), стоимость 0 сохраняется', () => {
    const cost = computeUsageCost(USAGE, { inputPrice: 0 });
    expect(cost).not.toBeNull();
    expect(cost!.costUsd).toBe(0);
  });

  it('валюта по умолчанию — USD (обратная совместимость)', () => {
    const cost = computeUsageCost(USAGE, { inputPrice: 1 });
    expect(cost!.currency).toBe('USD');
  });

  it('валюта pricing прокидывается в UsageCost', () => {
    const cost = computeUsageCost(USAGE, { inputPrice: 1, currency: 'RUB' });
    expect(cost!.currency).toBe('RUB');
  });

  it('стоимость провайдера приоритетнее каталога', () => {
    const cost = computeUsageCost(
      { ...USAGE, cost: { amount: 0.42, currency: 'CNY' } },
      { inputPrice: 1, outputPrice: 2, currency: 'USD' },
    );
    expect(cost).not.toBeNull();
    expect(cost!.costUsd).toBe(0.42);
    expect(cost!.currency).toBe('CNY');
    expect(cost!.breakdown).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('provider cost=0 достоверен (не проваливается в каталог)', () => {
    const cost = computeUsageCost(
      { ...USAGE, cost: { amount: 0, currency: 'USD' } },
      { inputPrice: 1 },
    );
    expect(cost!.costUsd).toBe(0);
  });

  it('provider cost работает и без pricing', () => {
    const cost = computeUsageCost(
      { ...USAGE, cost: { amount: 0.1, currency: 'RUB' } },
      null,
    );
    expect(cost!.costUsd).toBe(0.1);
    expect(cost!.currency).toBe('RUB');
  });
});

describe('parseUsageCost (provider usage)', () => {
  it('разбирает числовые поля cost/total_cost/cost_usd', () => {
    expect(parseUsageCost({ cost: 0.5 })).toEqual({ amount: 0.5, currency: 'USD' });
    expect(parseUsageCost({ total_cost: 1.5, currency: 'RUB' })).toEqual({ amount: 1.5, currency: 'RUB' });
    expect(parseUsageCost({ cost_usd: 2, currency: 'CNY' })).toEqual({ amount: 2, currency: 'CNY' });
  });

  it('разбирает объект cost {amount, currency}', () => {
    expect(parseUsageCost({ cost: { amount: 0.2, currency: 'RUB' } }))
      .toEqual({ amount: 0.2, currency: 'RUB' });
  });

  it('0 — достоверное значение; неизвестная валюта → USD', () => {
    expect(parseUsageCost({ cost: 0 })).toEqual({ amount: 0, currency: 'USD' });
    expect(parseUsageCost({ cost: 1, currency: 'EUR' })).toEqual({ amount: 1, currency: 'USD' });
  });

  it('нет поля/невалидное значение → undefined', () => {
    expect(parseUsageCost(undefined)).toBeUndefined();
    expect(parseUsageCost({ prompt_tokens: 1 })).toBeUndefined();
    expect(parseUsageCost({ cost: 'nope' })).toBeUndefined();
  });
});
describe('readProviderCacheTokens (цепочки полей кэша по провайдерам)', () => {
  it('OpenAI: prompt_tokens_details.cached_tokens / cache_write_tokens', () => {
    expect(
      readProviderCacheTokens({
        prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 },
      }),
    ).toEqual({ cachedTokens: 40, cacheWriteTokens: 5 });
  });

  it('DeepSeek/Zai/DigitalOcean/Anthropic-шлюзы: top-level fallback-цепочки', () => {
    expect(readProviderCacheTokens({ prompt_cache_hit_tokens: 7 }))
      .toEqual({ cachedTokens: 7, cacheWriteTokens: 0 });
    expect(readProviderCacheTokens({ cached_tokens: 8, cache_creation_input_tokens: 3 }))
      .toEqual({ cachedTokens: 8, cacheWriteTokens: 3 });
    expect(readProviderCacheTokens({ cache_read_input_tokens: 9, cache_created_input_tokens: 4 }))
      .toEqual({ cachedTokens: 9, cacheWriteTokens: 4 });
  });

  it('мусор в цепочке (строки, NaN, 0, отрицательные) игнорируется → 0', () => {
    expect(
      readProviderCacheTokens({
        prompt_tokens_details: { cached_tokens: '40', cache_write_tokens: Number.NaN },
        prompt_cache_hit_tokens: 0,
        cached_tokens: -5,
      }),
    ).toEqual({ cachedTokens: 0, cacheWriteTokens: 0 });
    expect(readProviderCacheTokens({})).toEqual({ cachedTokens: 0, cacheWriteTokens: 0 });
  });
});
