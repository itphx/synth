/**
 * Вызов сжатия контекста обязан идти с тем же `num_ctx`, что и шаг агента.
 *
 * Инцидент (Ollama, локальная модель 79 ГБ): сжатие создавалось через
 * `toCoreProviderConfig` без окна модели → `num_ctx` не уходил вовсе, и раннер
 * брал свой дефолт (4096). Основной ход шёл с окном модели (65536), поэтому
 * каждый вызов сжатия перезагружал модель: 30–40 с загрузки весов на запрос,
 * swap хоста в ноль, «сервер завис» (в т.ч. несвязанный Open WebUI).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderConfig as SharedProviderConfig } from '@itphx/synth-shared';
import type { LLMChunk, LLMResponse } from '@itphx/synth-shared';
import { ContextOptimizer } from './optimizer.js';
import { ContextConfig } from './config.js';
import { BaseProvider, ProviderFactory } from '../../providers/base.js';

/** Провайдер-заглушка: запоминает полученный конфиг (в т.ч. `numCtx`). */
class CaptureProvider extends BaseProvider {
  static lastNumCtx: number | undefined;
  static calls = 0;

  constructor(params: { url: string; apiKey: string; model: string; numCtx?: number }) {
    super(params);
    CaptureProvider.lastNumCtx = params.numCtx;
    CaptureProvider.calls += 1;
  }

  getProviderName(): string {
    return 'capture';
  }

  async chat(): Promise<LLMResponse> {
    return { content: '', model: 'capture', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  async *chatAsync(): AsyncGenerator<LLMChunk> {
    yield { content: '', isFinal: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }
}

const TYPE = 'numctxcapture';

function sharedProvider(overrides: Partial<SharedProviderConfig> = {}): SharedProviderConfig {
  return {
    name: 'local',
    type: TYPE,
    baseUrl: 'http://localhost:11434/api/chat',
    ...overrides,
  } as SharedProviderConfig;
}

describe('ContextOptimizer — num_ctx вызова сжатия', () => {
  let tmpDir: string;

  function makeOptimizer(input: {
    window: number;
    shared?: SharedProviderConfig;
  }): ContextOptimizer {
    return new ContextOptimizer(
      new ContextConfig({ userDataDir: tmpDir }),
      () => input.shared ?? sharedProvider(),
      { provider: 'local', model: 'nemotron-3.5-bolt:e4b', temperature: 0.1, promptFile: 'COMPACTOR' },
      () => input.window,
    );
  }

  function createProvider(optimizer: ContextOptimizer): BaseProvider | null {
    return (optimizer as unknown as {
      _createSummarizationProvider: () => BaseProvider | null;
    })._createSummarizationProvider();
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    ProviderFactory['_providers'].delete(TYPE);
    CaptureProvider.lastNumCtx = undefined;
    CaptureProvider.calls = 0;
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('провайдеру сжатия передаётся окно модели из каталога', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-opt-numctx-'));
    ProviderFactory.register(TYPE, CaptureProvider);

    const provider = createProvider(makeOptimizer({ window: 65536 }));

    expect(provider).not.toBeNull();
    expect(CaptureProvider.lastNumCtx).toBe(65536);
  });

  it('явный provider.numCtx приоритетнее окна модели', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-opt-numctx-'));
    ProviderFactory.register(TYPE, CaptureProvider);

    createProvider(makeOptimizer({ window: 65536, shared: sharedProvider({ numCtx: 8192 }) }));

    expect(CaptureProvider.lastNumCtx).toBe(8192);
  });

  it('окно неизвестно — num_ctx не навязан (дефолт провайдера)', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-opt-numctx-'));
    ProviderFactory.register(TYPE, CaptureProvider);

    createProvider(makeOptimizer({ window: 0 }));

    expect(CaptureProvider.lastNumCtx).toBeUndefined();
  });
});
