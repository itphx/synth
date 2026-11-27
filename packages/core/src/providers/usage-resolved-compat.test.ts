/**
 * Семантика `usage.prompt_tokens` на путях сборки провайдера «из `deps.ts`».
 *
 * Точки сборки `packages/{core,backend}/src/app/deps.ts` передают в
 * `toCoreProviderConfig(shared, model, undefined, resolveModelCompatibility(...))`
 * объект, полученный **резолвом** совместимости. Если резолвер подставляет
 * дефолт `cacheTokensInPrompt: true`, провайдер получает «флаг задан явно» и
 * авто-детект `cached_tokens > prompt_tokens` (семантика cloud.ru Foundation
 * Models — `prompt_tokens` **без** кэша) на этих путях не срабатывает.
 *
 * Здесь проверяется, что «не задано» проходит весь путь до `_parseUsage`
 * (резолвер → `toCoreProviderConfig` → `ProviderFactory.create`) и дефолт `true`
 * применяется только в момент вычисления (`normalizePromptUsage`).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  mergeModelCompatibility,
  resolveModelCompatibility,
  type ModelCompatibility,
  type ProviderConfig as SharedProviderConfig,
} from '@itphx/synth-shared';
import { OpenAIProvider } from './openai.js';
import { ProviderFactory, type LLMMessage } from './base.js';
import { toCoreProviderConfig } from '../engine/router/utils.js';
import './index.js';

/** Конфиг провайдера инстанса (структурный минимум, который читает `deps.ts`). */
function makeShared(over: Partial<SharedProviderConfig> = {}): SharedProviderConfig {
  return {
    name: 'sber',
    type: 'openai',
    baseUrl: 'https://fm.api.cloud.ru/v1',
    apiKey: 'sk-test',
    defaultModel: '',
    ...over,
  } as unknown as SharedProviderConfig;
}

/** Ответ cloud.ru Foundation Models: `prompt_tokens` — только некэшированная часть. */
const CLOUD_RU_USAGE = {
  prompt_tokens: 50,
  prompt_tokens_details: { cached_tokens: 7168 },
  completion_tokens: 26,
  total_tokens: 76,
};

function jsonWithUsage(usage: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeMessage(): LLMMessage {
  return {
    id: 'm1',
    role: 'user',
    content: 'hi',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: 'b1',
  };
}

/**
 * Резолвер совместимости уровня `deps.ts`: слияние `provider.compatibility` +
 * shorthand `requiresReasoning` + `model.compatibility` (порядок слоёв —
 * провайдер → shorthand → модель). Возвращает **только явные** значения:
 * `undefined` — «в каталоге не задано».
 */
function catalogCompatibility(
  providerCompat: ModelCompatibility | undefined,
  modelCompat: ModelCompatibility | undefined,
): ModelCompatibility | undefined {
  if (!providerCompat && !modelCompat) return undefined;
  return mergeModelCompatibility(providerCompat, modelCompat);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolved-совместимость не отключает авто-детект usage', () => {
  it('резолв без явного флага → в конфиг провайдера флаг «не задано»', () => {
    // Объект резолва заполняет остальные поля дефолтами (так его и передают
    // точки сборки в `deps.ts`), но семантику usage он не фиксирует.
    const resolved = resolveModelCompatibility(undefined, { cacheFormat: 'anthropic' });
    expect(resolved.cacheFormat).toBe('anthropic');

    const config = toCoreProviderConfig(
      makeShared(),
      'GigaChat/GigaChat-2-Max',
      undefined,
      resolved,
    );
    // Ключа либо нет, либо он `undefined` — провайдер должен увидеть «не задано»
    // и применить авто-детект по ответу.
    expect(config.compatibility?.cacheTokensInPrompt).toBeUndefined();
  });

  it('путь «резолв → toCoreProviderConfig → провайдер»: cloud.ru нормализуется', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithUsage(CLOUD_RU_USAGE)));

    const shared = makeShared();
    const config = toCoreProviderConfig(
      shared,
      'GigaChat/GigaChat-2-Max',
      undefined,
      resolveModelCompatibility(shared.compatibility, shared.compatibility),
    );
    const provider = ProviderFactory.create('sber', config);

    const resp = await provider.chat([makeMessage()]);
    // Авто-детект: `cached_tokens > prompt_tokens` → вход = prompt + cached.
    expect(resp.usage).toMatchObject({
      inputTokens: 7218,
      cacheReadTokens: 7168,
      outputTokens: 26,
      totalTokens: 7244,
    });
  });

  it('явный флаг каталога модели сохраняется и переопределяет авто-детект', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithUsage(CLOUD_RU_USAGE)));

    const shared = makeShared();
    const config = toCoreProviderConfig(
      shared,
      'GigaChat/GigaChat-2-Max',
      undefined,
      // Каталог сказал «кэш входит во вход» — авто-детект не применяется,
      // а кэш клампится входом (hit-rate ≤ 100%).
      resolveModelCompatibility(shared.compatibility, { cacheTokensInPrompt: true }),
    );
    const provider = ProviderFactory.create('sber', config);

    const resp = await provider.chat([makeMessage()]);
    expect(resp.usage).toMatchObject({ inputTokens: 50, cacheReadTokens: 50 });
  });
});

describe('deps-путь: совместимость из каталога (provider + model)', () => {
  /** Сборка провайдера ровно как в `server/app/deps.ts` (pluginEmbed/пайплайны). */
  function providerFromCatalog(
    providerCompat: ModelCompatibility | undefined,
    modelCompat: ModelCompatibility | undefined,
  ): OpenAIProvider {
    const shared = makeShared();
    const coreConfig = toCoreProviderConfig(
      shared,
      'GigaChat/GigaChat-2-Max',
      undefined,
      catalogCompatibility(providerCompat, modelCompat),
    );
    return ProviderFactory.create('sber', coreConfig) as OpenAIProvider;
  }

  it('в каталоге флага нет → авто-детект (cloud.ru-семантика)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithUsage(CLOUD_RU_USAGE)));

    // Прочие параметры совместимости пришли из каталога — флага среди них нет.
    const provider = providerFromCatalog({ maxTokensField: 'max_completion_tokens' }, undefined);

    const resp = await provider.chat([makeMessage()]);
    expect(resp.usage).toMatchObject({
      inputTokens: 7218,
      cacheReadTokens: 7168,
      totalTokens: 7244,
    });
  });

  it('в каталоге флаг задан (false) → вход без кэша считается явно', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithUsage(CLOUD_RU_USAGE)));

    const provider = providerFromCatalog(undefined, { cacheTokensInPrompt: false });

    const resp = await provider.chat([makeMessage()]);
    expect(resp.usage).toMatchObject({ inputTokens: 7218, cacheReadTokens: 7168 });
    // Инвариант ADR-070 §2.3: nonCached + cacheRead = input.
    expect(resp.usage.inputTokens - (resp.usage.cacheReadTokens ?? 0)).toBe(50);
  });
});
