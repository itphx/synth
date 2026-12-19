/**
 * ADR-070 §2.3: нормализация usage и статистика prompt-cache.
 */
import type { Currency, TokenUsage } from '@itphx/synth-shared';

/**
 * Cache hit rate — доля кэшированных входных токенов:
 * `cacheReadTokens / inputTokens`. При `inputTokens === 0` (нет входных
 * токенов) возвращает 0, а не NaN/Infinity.
 *
 * Результат ограничен диапазоном 0..1: кэш — часть входа, и доля больше 100%
 * означает, что `usage` провайдера понят неверно (см. `normalizePromptUsage`),
 * а не «очень хороший кэш» — в UI такой процент выглядел бы поломкой.
 */
export function computeCacheHitRate(
  cacheReadTokens: number | undefined,
  inputTokens: number | undefined,
): number {
  const input = inputTokens || 0;
  if (input <= 0) return 0;
  const rate = (cacheReadTokens || 0) / input;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.min(rate, 1);
}

/** Сырые токенные поля `usage` провайдера, нужные для нормализации входа. */
export interface PromptUsageInput {
  /** `usage.prompt_tokens` как пришло от провайдера. */
  promptTokens: number;
  /** `usage.prompt_tokens_details.cached_tokens` (0 — кэша не было). */
  cachedTokens: number;
  /** `usage.completion_tokens`. */
  outputTokens: number;
  /** `usage.total_tokens` как пришло от провайдера (может быть занижено). */
  totalTokens: number;
  /**
   * Семантика `prompt_tokens` (`ModelCompatibility.cacheTokensInPrompt`).
   * `undefined` — авто-детект по самому ответу.
   */
  cacheTokensInPrompt?: boolean;
}

/** Нормализованный вход и итог `usage` (инварианты ADR-070 §2.3). */
export interface NormalizedPromptUsage {
  /** Полный вход: кэш + некэшированная часть. */
  inputTokens: number;
  outputTokens: number;
  /** `totalTokens >= inputTokens + outputTokens` (провайдер мог занизить итог). */
  totalTokens: number;
  /** Кэшированная часть входа, не больше самого входа. */
  cacheReadTokens: number;
}

/**
 * ADR-070 §2.3: нормализация `usage` провайдера к инварианту
 * `nonCached + cacheRead + cacheWrite = input`.
 *
 * Семантика `prompt_tokens` у провайдеров разная:
 *
 *  - OpenAI (и большинство шлюзов): `prompt_tokens` — **весь** вход, кэш — его
 *    часть (`prompt_tokens_details.cached_tokens`);
 *  - cloud.ru Foundation Models (живой замер 2026-11-27): `prompt_tokens` —
 *    **только некэшированная** часть (`{prompt_tokens: 50, cached_tokens: 7168}`).
 *
 * Порядок выбора: явный флаг `cacheTokensInPrompt` → авто-детект по ответу
 * (`cached_tokens > prompt_tokens` возможно только во второй семантике) →
 * OpenAI-семантика. Авто-детект важен без конфига: он сам исправляет уже
 * настроенные инстансы, где флаг никто не ставил.
 *
 * Клампы (страховка от кривых ответов): `cacheReadTokens` не больше входа
 * (иначе hit-rate > 100%), `totalTokens` не меньше `input + output` (провайдер
 * мог прислать только видимую часть).
 */
export function normalizePromptUsage(input: PromptUsageInput): NormalizedPromptUsage {
  const promptTokens = toTokenCount(input.promptTokens);
  const cachedTokens = toTokenCount(input.cachedTokens);
  const outputTokens = toTokenCount(input.outputTokens);
  const rawTotal = toTokenCount(input.totalTokens);

  const cacheInPrompt = input.cacheTokensInPrompt ?? cachedTokens <= promptTokens;
  const inputTokens = cacheInPrompt ? promptTokens : promptTokens + cachedTokens;
  const cacheReadTokens = Math.min(cachedTokens, inputTokens);
  const totalTokens = Math.max(rawTotal, inputTokens + outputTokens);

  return { inputTokens, outputTokens, totalTokens, cacheReadTokens };
}

/** Токенное поле ответа: отрицательные/нечисловые значения → 0. */
function toTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * ADR-070 §2.3: поля кэша в `usage` провайдера (паритет с opencode
 * `openai-chat.ts`). Общий шов для `OpenAIProvider` и `RemoteProvider`.
 *
 * cache read — первое непустое из цепочки:
 * `prompt_tokens_details.cached_tokens` (OpenAI) → `prompt_cache_hit_tokens`
 * (DeepSeek, top-level) → `cached_tokens` (Zai, top-level) →
 * `cache_read_input_tokens` (DigitalOcean / Anthropic-совместимые шлюзы).
 *
 * cache write — первое непустое из цепочки:
 * `prompt_tokens_details.cache_write_tokens` (OpenAI) →
 * `cache_creation_input_tokens` (Anthropic-совместимые шлюзы) →
 * `cache_created_input_tokens` (DigitalOcean).
 *
 * Элемент цепочки учитывается, только если это конечное число > 0: строки,
 * NaN, отрицательные и пустые значения игнорируются (цепочка идёт дальше).
 * Нет ни одного значения — 0.
 */
export function readProviderCacheTokens(
  usage: Record<string, unknown>,
): { cachedTokens: number; cacheWriteTokens: number } {
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cachedTokens =
    toTokenField(details?.cached_tokens)
    ?? toTokenField(usage.prompt_cache_hit_tokens)
    ?? toTokenField(usage.cached_tokens)
    ?? toTokenField(usage.cache_read_input_tokens)
    ?? 0;
  const cacheWriteTokens =
    toTokenField(details?.cache_write_tokens)
    ?? toTokenField(usage.cache_creation_input_tokens)
    ?? toTokenField(usage.cache_created_input_tokens)
    ?? 0;
  return { cachedTokens, cacheWriteTokens };
}

/** Токенное поле `usage`: только конечное число > 0, иначе `undefined`. */
function toTokenField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Цены модели за 1M токенов (совместимо с `ModelPricing` оркестратора). */
export interface UsagePricing {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** Валюта цен модели; отсутствует → USD (обратная совместимость). */
  currency?: Currency;
}

/** Разбивка стоимости сообщения по типам токенов (в валюте pricing). */
export interface UsageCostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageCost {
  /** Номинальная сумма (в валюте `currency`). Имя сохранено для совместимости. */
  costUsd: number;
  breakdown: UsageCostBreakdown;
  /** Валюта стоимости: провайдерская (`usage.cost`), иначе `pricing.currency ?? 'USD'`. */
  currency: Currency;
}

/** Допустимая валюта провайдерской стоимости (неизвестная → USD). */
function normalizeCostCurrency(value: unknown): Currency {
  return value === 'RUB' || value === 'CNY' || value === 'USD' ? value : 'USD';
}

/**
 * ADR-102/ADR-118 (паритет с opencode `Usage.cost`): best-effort разбор
 * стоимости из provider-usage. Поля: `usage.cost` (число или объект),
 * `usage.total_cost`, `usage.cost_usd`; валюта — `usage.currency` или
 * `cost.currency` (неизвестная → USD). `0` — достоверная стоимость.
 */
export function parseUsageCost(
  usage: Record<string, unknown> | undefined,
): TokenUsage['cost'] | undefined {
  if (!usage) return undefined;
  const candidates: unknown[] = [usage.cost, usage.total_cost, usage.cost_usd];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    let amount: unknown = candidate;
    let currency: unknown = usage.currency;
    if (typeof candidate === 'object') {
      const obj = candidate as Record<string, unknown>;
      amount = obj.amount ?? obj.total ?? obj.value ?? obj.cost;
      currency = obj.currency ?? usage.currency;
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount)) continue;
    return { amount, currency: normalizeCostCurrency(currency) };
  }
  return undefined;
}

/**
 * ADR-070 §2.6: стоимость usage по ценам модели (`price / 1_000_000`).
 * Приоритет — **стоимость от провайдера** (`usage.cost`), затем каталожная
 * цена модели. Возвращает `null`, если нет ни провайдерской стоимости, ни
 * цен — вызывающий решает, писать ли `metadata.cost_usd`. Стоимость считается
 * в валюте провайдера/`pricing.currency` (по умолчанию USD).
 */
export function computeUsageCost(
  usage: TokenUsage | undefined,
  pricing: UsagePricing | null | undefined,
): UsageCost | null {
  if (!usage) return null;
  // Провайдер вернул стоимость — приоритетнее каталога (opencode `Usage.cost`).
  if (usage.cost && Number.isFinite(usage.cost.amount)) {
    return {
      costUsd: usage.cost.amount,
      breakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      currency: usage.cost.currency,
    };
  }
  if (!pricing) return null;
  const { inputPrice, outputPrice, cacheReadPrice, cacheWritePrice } = pricing;
  // ADR-070 §2.6 (LOW): если ни одна цена не задана — стоимость неизвестна,
  // а не «бесплатно». Возвращаем null, чтобы `metadata.cost_usd`/
  // `cost_breakdown` не писались (как для модели без записи цен).
  if (
    inputPrice == null &&
    outputPrice == null &&
    cacheReadPrice == null &&
    cacheWritePrice == null
  ) {
    return null;
  }
  const div = 1_000_000;
  const input = ((usage.inputTokens || 0) * (pricing.inputPrice ?? 0)) / div;
  const output = ((usage.outputTokens || 0) * (pricing.outputPrice ?? 0)) / div;
  const cacheRead = usage.cacheReadTokens && pricing.cacheReadPrice
    ? (usage.cacheReadTokens * pricing.cacheReadPrice) / div
    : 0;
  const cacheWrite = usage.cacheWriteTokens && pricing.cacheWritePrice
    ? (usage.cacheWriteTokens * pricing.cacheWritePrice) / div
    : 0;
  return {
    costUsd: input + output + cacheRead + cacheWrite,
    breakdown: { input, output, cacheRead, cacheWrite },
    currency: pricing.currency ?? 'USD',
  };
}
