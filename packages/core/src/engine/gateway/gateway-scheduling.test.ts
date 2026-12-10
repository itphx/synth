/**
 * Планировщик обращений к провайдерам (п.9) **на шве вызова**:
 * `GatewayProvider.chat`/`chatAsync` берут слот реестра загрузки, отдают его в
 * `finally`, а отмена во время ожидания не доходит до провайдера.
 */

import { describe, it, expect, beforeEach } from 'vitest';

import type { LLMGatewayConfig, LLMChunk, LLMResponse } from '@itphx/synth-shared';

import { BaseProvider, type ChatOptions, type CancellationToken, type LLMMessage } from '../../providers/base.js';
import { AuditLogger, GatewayProvider, RateLimiter } from './index.js';
import { DISABLED_GATEWAY_CONFIG } from './gateway-provider.js';
import { ProviderLoadRegistry, ProviderQueueCancelledError } from '../llm/concurrency.js';
import { MetricsRegistry } from '../../metrics/registry.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeMessage(content: string): LLMMessage {
  return {
    id: 'm1',
    role: 'user',
    content,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: 'b1',
  };
}

/** Мок-провайдер с учётом одновременных вызовов (для проверки лимита). */
class ProbeProvider extends BaseProvider {
  static calls = 0;
  static concurrent = 0;
  static peak = 0;
  /** Задержка «ответа модели», мс. */
  static delayMs = 5;
  static failure: Error | null = null;

  static reset(): void {
    ProbeProvider.calls = 0;
    ProbeProvider.concurrent = 0;
    ProbeProvider.peak = 0;
    ProbeProvider.delayMs = 5;
    ProbeProvider.failure = null;
  }

  private async _work(): Promise<void> {
    ProbeProvider.calls += 1;
    ProbeProvider.concurrent += 1;
    ProbeProvider.peak = Math.max(ProbeProvider.peak, ProbeProvider.concurrent);
    try {
      await sleep(ProbeProvider.delayMs);
      if (ProbeProvider.failure) throw ProbeProvider.failure;
    } finally {
      ProbeProvider.concurrent -= 1;
    }
  }

  async chat(): Promise<LLMResponse> {
    await this._work();
    return {
      content: 'ok',
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: unknown,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: CancellationToken,
    _options?: ChatOptions,
  ): AsyncGenerator<LLMChunk> {
    await this._work();
    yield { content: 'ok', isFinal: true, model: this.model };
  }

  getProviderName(): string {
    return 'local-ollama';
  }
}

function makeConfig(enabled = true): LLMGatewayConfig {
  return enabled
    ? {
      enabled: true,
      inputMode: 'obfuscate',
      logPayloads: false,
      payloadLogPath: '',
      rateLimit: { userPerMinute: 600, providerPerMinute: 600 },
      audit: { enabled: false, logPath: '' },
    }
    : DISABLED_GATEWAY_CONFIG;
}

interface MakeGatewayOptions {
  registry?: ProviderLoadRegistry;
  isBackground?: boolean;
  enabled?: boolean;
  numCtx?: number;
  onCall?: (info: { outcome: string }) => void;
}

function makeGateway(options: MakeGatewayOptions = {}): GatewayProvider {
  // `type: 'ollama'` — дефолтный лимит 1 приходит из конфига планировщика.
  const inner = new ProbeProvider({
    url: 'http://local',
    apiKey: '',
    model: 'llama3',
    type: 'ollama',
    ...(options.numCtx !== undefined ? { numCtx: options.numCtx } : {}),
  });
  return new GatewayProvider(inner, makeConfig(options.enabled ?? true), {
    getMap: async () => ({}),
    saveMap: async () => {},
    getAudit: () => new AuditLogger('/dev/null'),
    getRateLimiter: () => new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    sessionId: 's1',
    userId: 'u1',
    ...(options.onCall ? { onCall: options.onCall as never } : {}),
    ...(options.registry ? { loadRegistry: options.registry } : {}),
    ...(options.isBackground ? { isBackground: true } : {}),
    ...(options.numCtx !== undefined ? { numCtx: options.numCtx } : {}),
  });
}

describe('GatewayProvider × планировщик провайдеров (п.9)', () => {
  beforeEach(() => {
    ProbeProvider.reset();
  });

  it('лимит соблюдается на шве вызова: параллельные chat не превышают лимит', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const gw = makeGateway({ registry });

    await Promise.all([gw.chat([makeMessage('a')]), gw.chat([makeMessage('b')]), gw.chat([makeMessage('c')])]);

    expect(ProbeProvider.calls).toBe(3);
    expect(ProbeProvider.peak).toBe(1);
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('лимит больше одного — параллелизм разрешён, но ограничен', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 2 }, pollIntervalMs: 2 });
    ProbeProvider.delayMs = 10;
    const gw = makeGateway({ registry });

    await Promise.all([1, 2, 3, 4].map((n) => gw.chat([makeMessage(String(n))])));
    expect(ProbeProvider.peak).toBe(2);
  });

  it('release в finally: исключение inner не оставляет занятый слот', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const gw = makeGateway({ registry });
    ProbeProvider.failure = new Error('provider exploded');

    await expect(gw.chat([makeMessage('a')])).rejects.toThrow('provider exploded');
    expect(registry.snapshot()[0]?.inFlight).toBe(0);

    ProbeProvider.failure = null;
    await expect(gw.chat([makeMessage('b')])).resolves.toBeTruthy();
  });

  it('чат-стрим тоже берёт слот и отдаёт его', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const gw = makeGateway({ registry });

    const chunks: LLMChunk[] = [];
    for await (const chunk of gw.chatAsync([makeMessage('a')])) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('отмена во время ожидания не доходит до провайдера', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    ProbeProvider.delayMs = 30;
    const holder = await registry.acquire({ provider: 'local-ollama', providerType: 'ollama', model: 'llama3' });

    const token: CancellationToken = {
      cancelled: false,
      cancel: () => {
        token.cancelled = true;
      },
    };
    const gw = makeGateway({ registry });
    const stream = gw.chatAsync([makeMessage('a')], undefined, undefined, undefined, token);
    const chunks: LLMChunk[] = [];
    const consuming = (async () => {
      for await (const chunk of stream) chunks.push(chunk);
    })();

    await sleep(10);
    token.cancel();
    // Ожидание снято отменой — поток завершается штатно, пустым.
    let cancelledError: unknown = null;
    await consuming.catch((e: unknown) => {
      cancelledError = e;
    });
    expect(cancelledError).toBeNull();
    expect(chunks).toHaveLength(0);
    // Провайдер не вызывался: отмена не дошла до inner.
    expect(ProbeProvider.calls).toBe(0);
    expect(registry.snapshot()[0]?.queueDepth).toBe(0);
    holder.release();
  });

  it('отмена во время ожидания в chat: слот не утекает, ошибка ожидания — не сбой провайдера', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const holder = await registry.acquire({ provider: 'local-ollama', providerType: 'ollama', model: 'llama3' });
    const gw = makeGateway({ registry });

    // `chat` не имеет токена отмены — проверяем сам факт ожидания и отдачу слота
    // после освобождения держателем.
    const pending = gw.chat([makeMessage('a')]);
    await sleep(5);
    expect(ProbeProvider.calls).toBe(0);
    holder.release();
    await expect(pending).resolves.toBeTruthy();
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('метрики планировщика инкрементятся на реальном вызове', async () => {
    const metrics = new MetricsRegistry();
    const registry = new ProviderLoadRegistry({
      defaultLimits: { ollama: 1 },
      pollIntervalMs: 2,
      metrics,
    });
    const gw = makeGateway({ registry });

    const first = gw.chat([makeMessage('a')]);
    const second = gw.chat([makeMessage('b')]);
    await Promise.all([first, second]);

    const byName = new Map(metrics.snapshot().map((m) => [m.name, m]));
    const inFlight = byName.get('synth_llm_in_flight');
    const depth = byName.get('synth_llm_queue_depth');
    const wait = byName.get('synth_llm_wait_seconds');
    expect(inFlight?.series[0]?.labels.provider).toBe('local-ollama');
    expect(inFlight?.series[0]?.value).toBe(0);
    expect(depth?.series[0]?.value).toBe(0);
    // Второй вызов ждал слот — гистограмма ожидания не пуста.
    expect(wait?.series[0]?.count).toBeGreaterThanOrEqual(1);
  });

  it('фоновый вызов идёт низким приоритетом, интерактивный — высоким', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const holder = await registry.acquire({ provider: 'local-ollama', providerType: 'ollama', model: 'llama3' });
    const order: string[] = [];

    const background = makeGateway({ registry, isBackground: true })
      .chat([makeMessage('bg')])
      .then(() => order.push('background'));
    await sleep(8);
    const interactive = makeGateway({ registry })
      .chat([makeMessage('fg')])
      .then(() => order.push('interactive'));
    await sleep(8);

    const state = registry.snapshot()[0]!;
    expect(state.low).toBe(1);
    expect(state.high).toBe(1);

    holder.release();
    await Promise.all([background, interactive]);
    expect(order).toEqual(['interactive', 'background']);
  });

  it('ключ загрузки берётся из num_ctx провайдера', async () => {
    const registry = new ProviderLoadRegistry();
    const gw = makeGateway({ registry, numCtx: 16384 });
    await gw.chat([makeMessage('a')]);
    expect(registry.snapshot()[0]?.key).toBe('local-ollama:llama3:16384');
  });

  it('выключенный gateway тоже участвует в планировщике', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const gw = makeGateway({ registry, enabled: false });
    ProbeProvider.delayMs = 10;
    await Promise.all([gw.chat([makeMessage('a')]), gw.chat([makeMessage('b')])]);
    expect(ProbeProvider.peak).toBe(1);
  });

  it('реестр не задан — прежнее поведение (без ограничения)', async () => {
    const gw = makeGateway();
    ProbeProvider.delayMs = 10;
    await Promise.all([1, 2, 3].map((n) => gw.chat([makeMessage(String(n))])));
    expect(ProbeProvider.peak).toBe(3);
  });

  it('withBackground клонирует обёртку и не мутирует кэшированный экземпляр', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const gw = makeGateway({ registry });
    const background = gw.withBackground(true);
    expect(background).not.toBe(gw);

    const holder = await registry.acquire({ provider: 'local-ollama', providerType: 'ollama', model: 'llama3' });
    const pending = background.chat([makeMessage('bg')]);
    await sleep(8);
    const state = registry.snapshot()[0]!;
    expect(state.low).toBe(1);
    expect(state.high).toBe(0);
    holder.release();
    await pending;
  });

  it('ошибка ожидания — ProviderQueueCancelledError (не ProviderBusyError)', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 50 });
    const token: CancellationToken = { cancelled: true, cancel: () => {} };
    await expect(registry.acquire(
      { provider: 'local-ollama', providerType: 'ollama', model: 'llama3' },
      { token },
    )).rejects.toBeInstanceOf(ProviderQueueCancelledError);
  });
});
