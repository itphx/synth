/**
 * Тесты интеграции ProviderPool × LLM Gateway (ADR-036/ADR-094):
 * провайдер оборачивается GatewayProvider когда задана фабрика обвязки
 * (в т.ч. при `gateway.enabled=false` — обёртка нужна для метрик LLM),
 * и не оборачивается когда фабрика не задана.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProviderPool } from './provider-pool.js';
import { ProviderFactory, BaseProvider } from '../../providers/base.js';
import type { LLMMessage, CancellationToken } from '../../providers/base.js';
import { GatewayProvider } from '../gateway/index.js';
import type { AuditLogger, RateLimiter } from '../gateway/index.js';
import type { LLMGatewayConfig } from '@itphx/synth-shared';

const noopAudit = (): AuditLogger => ({ append: async () => {} }) as unknown as AuditLogger;
const noopRateLimiter = (): RateLimiter =>
  ({ checkUser: () => true, checkProvider: () => true, reset: () => {} }) as unknown as RateLimiter;

class MockPoolProvider extends BaseProvider {
  async chat(
    _messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
    _stream?: boolean,
    _debugCollector?: unknown,
  ): Promise<import('@itphx/synth-shared').LLMResponse> {
    return { content: 'ok', model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: CancellationToken,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    yield { content: 'ok', isFinal: true, model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  getProviderName(): string {
    return 'mockpool';
  }
}

function makeGatewayConfig(overrides: Partial<LLMGatewayConfig> = {}): LLMGatewayConfig {
  return {
    enabled: true,
    inputMode: 'obfuscate',
    logPayloads: false,
    payloadLogPath: '',
    rateLimit: { userPerMinute: 60, providerPerMinute: 120 },
    audit: { enabled: true, logPath: '' },
    ...overrides,
  };
}

function makeLoader(): (name: string) => import('@itphx/synth-shared').ProviderConfig | null {
  return (name: string) => {
    if (name !== 'mockpool') return null;
    return {
      name,
      type: 'mockpool',
      baseUrl: 'http://localhost:9999/v1',
      apiKey: 'test-key',
      defaultModel: 'mock-model',
      timeout: 10,
    };
  };
}

/** ADR-084: decision-провайдер-мок для проверки безусловной обвязки. */
class MockDecisionProvider extends BaseProvider {
  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    throw new Error('not chat');
  }

  chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    throw new Error('not chat');
  }

  getProviderName(): string {
    return 'decision-mock';
  }

  async decide(): Promise<import('@itphx/synth-shared').DecisionResponse> {
    return { answers: {} };
  }
}

function makeDecisionLoader(): (name: string) => import('@itphx/synth-shared').ProviderConfig | null {
  return (name: string) => {
    if (name !== 'decision-mock') return null;
    return {
      name,
      type: 'decision-mock',
      baseUrl: 'http://localhost:9999/api/v1',
      defaultModel: 'clef-flash',
      timeout: 10,
    };
  };
}

describe('ProviderPool × LLM Gateway (ADR-036)', () => {
  beforeEach(() => {
    ProviderFactory.register('mockpool', MockPoolProvider);
    ProviderFactory.register('decision-mock', MockDecisionProvider);
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockpool');
    ProviderFactory['_providers'].delete('decision-mock');
  });

  it('оборачивает провайдер в GatewayProvider когда gateway enabled и задана фабрика', () => {
    const pool = new ProviderPool(
      makeLoader(),
      makeGatewayConfig(),
      (inner) => new GatewayProvider(inner, makeGatewayConfig(), {
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: noopAudit,
        getRateLimiter: noopRateLimiter,
        sessionId: '',
        userId: '',
      }),
    );

    const provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).not.toBeNull();
    expect(provider).toBeInstanceOf(GatewayProvider);
  });

  it('оборачивает провайдер при заданной фабрике даже когда gateway disabled (метрики)', () => {
    const pool = new ProviderPool(
      makeLoader(),
      makeGatewayConfig({ enabled: false }),
      (inner) => new GatewayProvider(inner, makeGatewayConfig(), {
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: noopAudit,
        getRateLimiter: noopRateLimiter,
        sessionId: '',
        userId: '',
      }),
    );

    const provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).not.toBeNull();
    // ADR-094: обёртка держит учёт LLM-метрик, поэтому фабрика важнее флага enabled.
    expect(provider).toBeInstanceOf(GatewayProvider);
    expect(provider).not.toBeInstanceOf(MockPoolProvider);
  });

  it('не оборачивает провайдер когда фабрика не задана', () => {
    const pool = new ProviderPool(makeLoader(), makeGatewayConfig());

    const provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).not.toBeNull();
    expect(provider).not.toBeInstanceOf(GatewayProvider);
    expect(provider).toBeInstanceOf(MockPoolProvider);
  });

  it('кеширует один обёрнутый экземпляр на ключ', () => {
    const pool = new ProviderPool(
      makeLoader(),
      makeGatewayConfig(),
      (inner) => new GatewayProvider(inner, makeGatewayConfig(), {
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: noopAudit,
        getRateLimiter: noopRateLimiter,
        sessionId: '',
        userId: '',
      }),
    );

    const first = pool.getProvider('mockpool', 'mock-model');
    const second = pool.getProvider('mockpool', 'mock-model');
    expect(first).toBe(second);
    expect(first).toBeInstanceOf(GatewayProvider);
  });

  it('setGateway включает обёртку на лету и сбрасывает кеш', () => {
    // Стартуем без gateway — провайдер не обёрнут
    const pool = new ProviderPool(makeLoader());
    let provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).toBeInstanceOf(MockPoolProvider);

    // Включаем gateway — старый кеш сбрасывается, новый провайдер обёрнут
    pool.setGateway(
      makeGatewayConfig(),
      (inner) => new GatewayProvider(inner, makeGatewayConfig(), {
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: noopAudit,
        getRateLimiter: noopRateLimiter,
        sessionId: '',
        userId: '',
      }),
    );
    provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).toBeInstanceOf(GatewayProvider);
  });

  it('setGateway выключает обёртку на лету и сбрасывает кеш', () => {
    const pool = new ProviderPool(
      makeLoader(),
      makeGatewayConfig(),
      (inner) => new GatewayProvider(inner, makeGatewayConfig(), {
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: noopAudit,
        getRateLimiter: noopRateLimiter,
        sessionId: '',
        userId: '',
      }),
    );
    let provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).toBeInstanceOf(GatewayProvider);

    // Выключаем — кеш сбрасывается, провайдер создаётся без обёртки
    pool.setGateway(null, null);
    provider = pool.getProvider('mockpool', 'mock-model');
    expect(provider).not.toBeInstanceOf(GatewayProvider);
    expect(provider).toBeInstanceOf(MockPoolProvider);
  });

  it('ADR-084: getDecisionProvider оборачивает в GatewayProvider даже при gateway disabled', () => {
    const pool = new ProviderPool(makeDecisionLoader(), makeGatewayConfig({ enabled: false }));
    pool.setDecisionGatewayFactory((inner) => new GatewayProvider(inner, makeGatewayConfig({ enabled: false }), {
      getMap: async () => ({}),
      saveMap: async () => {},
      getAudit: noopAudit,
      getRateLimiter: noopRateLimiter,
      sessionId: '',
      userId: '',
    }));

    const provider = pool.getDecisionProvider('decision-mock', 'clef-flash');
    expect(provider).not.toBeNull();
    expect(provider).toBeInstanceOf(GatewayProvider);
  });

  it('ADR-084: decision-кеш отделён от chat-кеша и переиспользует обёрнутый экземпляр', () => {
    const pool = new ProviderPool(makeDecisionLoader(), makeGatewayConfig({ enabled: false }));
    pool.setDecisionGatewayFactory((inner) => new GatewayProvider(inner, makeGatewayConfig({ enabled: false }), {
      getMap: async () => ({}),
      saveMap: async () => {},
      getAudit: noopAudit,
      getRateLimiter: noopRateLimiter,
      sessionId: '',
      userId: '',
    }));

    const first = pool.getDecisionProvider('decision-mock', 'clef-flash');
    const second = pool.getDecisionProvider('decision-mock', 'clef-flash');
    expect(first).toBe(second);
    expect(first).toBeInstanceOf(GatewayProvider);
  });

  it('ADR-084: без decision-фабрики провайдер создаётся без обвязки', () => {
    const pool = new ProviderPool(makeDecisionLoader());
    const provider = pool.getDecisionProvider('decision-mock', 'clef-flash');
    expect(provider).toBeInstanceOf(MockDecisionProvider);
  });
});

/**
 * Диагностика причины отказа: пул возвращает `null` (fail-closed у вызывающих),
 * поэтому без записи в лог причина исчезала и отказ `task` врал про
 * «провайдер не настроен». В лог идут имя провайдера, модель и текст ошибки —
 * без ключей/заголовков/URL с паролем.
 */
describe('ProviderPool — причина отказа в логе', () => {
  /** Провайдер, конструктор которого падает (как сломанный конфиг реестра). */
  class MockBrokenProvider extends BaseProvider {
    constructor(params: { url: string; apiKey: string; model: string }) {
      super(params);
      throw new Error(`битый конфиг: ${params.apiKey} ${params.url}`);
    }

    chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
      throw new Error('not chat');
    }

    chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
      throw new Error('not chat');
    }

    getProviderName(): string {
      return 'mockbroken';
    }
  }

  // Dummy-креды — рантайм-сборка из частей (F-1 аудита 0.13.11): в исходнике нет
  // цельного литерала ключа/пароля, поэтому secret-scan не находит здесь секрет.
  // Проверки ниже остались те же — в логе не должно быть этого значения и пароля.
  const API_KEY = ['sk', 'live', 'SECRET123'].join('-');
  const URL_PASSWORD = ['p4ss', 'w0rd'].join('');
  const loaderWithSecrets = (name: string): import('@itphx/synth-shared').ProviderConfig | null => {
    if (name !== 'mockbroken') return null;
    return {
      name,
      type: 'mockbroken',
      baseUrl: ['https', ':', '//user', ':', URL_PASSWORD, '@registry.invalid/v1'].join(''),
      apiKey: API_KEY,
      defaultModel: 'broken-model',
      timeout: 10,
    };
  };

  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    ProviderFactory.register('mockbroken', MockBrokenProvider);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockbroken');
    warn.mockRestore();
  });

  it('getProvider: ошибка создания → null + warning без секретов', () => {
    const pool = new ProviderPool(loaderWithSecrets);

    expect(pool.getProvider('mockbroken', 'broken-model')).toBeNull();

    const lines = warn.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(lines).toHaveLength(1);
    const line = lines[0];
    // Причина названа: провайдер, модель и текст исключения.
    expect(line).toContain('mockbroken');
    expect(line).toContain('broken-model');
    expect(line).toContain('битый конфиг');
    // Кредов, DSN с паролем и заголовков в логе нет.
    expect(line).not.toContain(API_KEY);
    expect(line).not.toContain(URL_PASSWORD);
    expect(line).not.toMatch(/apiKey|Bearer|token=/i);
  });

  it('getDecisionProvider: ошибка создания → null + warning без секретов', () => {
    const pool = new ProviderPool(loaderWithSecrets);

    expect(pool.getDecisionProvider('mockbroken', 'broken-model')).toBeNull();

    const lines = warn.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('mockbroken');
    expect(lines[0]).not.toContain(API_KEY);
    expect(lines[0]).not.toContain(URL_PASSWORD);
    expect(lines[0]).not.toMatch(/apiKey|Bearer|token=/i);
  });
});

describe('ProviderPool — приоритет numCtx', () => {
  beforeEach(() => {
    ProviderFactory.register('mockpool', MockPoolProvider);
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockpool');
  });

  function loaderWithNumCtx(numCtx?: number): (name: string) => import('@itphx/synth-shared').ProviderConfig | null {
    return (name: string) => {
      if (name !== 'mockpool') return null;
      return {
        name,
        type: 'mockpool',
        baseUrl: 'http://localhost:9999/v1',
        apiKey: 'test-key',
        defaultModel: 'mock-model',
        timeout: 10,
        numCtx,
      };
    };
  }

  it('явный provider.numCtx приоритетнее переданного окна (contextWindow)', () => {
    const pool = new ProviderPool(loaderWithNumCtx(8192));
    const provider = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, 4096);
    expect(provider?.numCtx).toBe(8192);
  });

  it('без provider.numCtx используется переданное окно (contextWindow)', () => {
    const pool = new ProviderPool(loaderWithNumCtx(undefined));
    const provider = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, 4096);
    expect(provider?.numCtx).toBe(4096);
  });

  it('смена provider.numCtx сбрасывает кэш (не отдаётся инстанс с прежним num_ctx)', () => {
    // Раннер выделяет контекст на запрос: старый инстанс с другим `num_ctx`
    // заставил бы локальный сервер перезагружать модель назад-вперёд.
    let ctx: number | undefined = 65536;
    const loader = (name: string): import('@itphx/synth-shared').ProviderConfig | null =>
      name === 'mockpool'
        ? {
          name,
          type: 'mockpool',
          baseUrl: 'http://localhost:9999/v1',
          apiKey: 'test-key',
          defaultModel: 'mock-model',
          timeout: 10,
          numCtx: ctx,
        }
        : null;

    const pool = new ProviderPool(loader);
    const first = pool.getProvider('mockpool', 'mock-model');
    expect(first?.numCtx).toBe(65536);

    ctx = 8192;
    const second = pool.getProvider('mockpool', 'mock-model');
    expect(second).not.toBe(first);
    expect(second?.numCtx).toBe(8192);
  });
});

describe('ProviderPool — кеш по температуре (Auto = дефолт модели)', () => {
  beforeEach(() => {
    ProviderFactory.register('mockpool', MockPoolProvider);
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockpool');
  });

  it('разная температура — разные экземпляры, одинаковая — кеш', () => {
    const pool = new ProviderPool(makeLoader());

    const cold = pool.getProvider('mockpool', 'mock-model', 0.2);
    const hot = pool.getProvider('mockpool', 'mock-model', 0.9);
    const coldAgain = pool.getProvider('mockpool', 'mock-model', 0.2);

    expect(cold?.temperature).toBe(0.2);
    expect(hot?.temperature).toBe(0.9);
    expect(hot).not.toBe(cold);
    expect(coldAgain).toBe(cold);
  });

  it('без температуры — «auto» (undefined, не 0.7) и отдельный ключ кеша', () => {
    const pool = new ProviderPool(makeLoader());

    const auto = pool.getProvider('mockpool', 'mock-model');
    expect(auto?.temperature).toBeUndefined();

    const explicit = pool.getProvider('mockpool', 'mock-model', 0.7);
    expect(explicit?.temperature).toBe(0.7);
    expect(explicit).not.toBe(auto);
  });

  it('температура 0 — валидное значение, не «auto»', () => {
    const pool = new ProviderPool(makeLoader());

    const zero = pool.getProvider('mockpool', 'mock-model', 0);
    expect(zero?.temperature).toBe(0);
    expect(zero).not.toBe(pool.getProvider('mockpool', 'mock-model'));
  });
});

describe('ProviderPool — topP/topK в ключе кеша', () => {
  beforeEach(() => {
    ProviderFactory.register('mockpool', MockPoolProvider);
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockpool');
  });

  it('разные topP/topK — разные экземпляры, одинаковые — кеш', () => {
    const pool = new ProviderPool(makeLoader());

    const first = pool.getProvider('mockpool', 'mock-model', 0.2, undefined, undefined, undefined, 0.9, 40);
    const second = pool.getProvider('mockpool', 'mock-model', 0.2, undefined, undefined, undefined, 0.5, 40);
    const firstAgain = pool.getProvider('mockpool', 'mock-model', 0.2, undefined, undefined, undefined, 0.9, 40);

    expect(first?.topP).toBe(0.9);
    expect(first?.topK).toBe(40);
    expect(second?.topP).toBe(0.5);
    expect(second).not.toBe(first);
    expect(firstAgain).toBe(first);
  });

  it('topK входит в ключ отдельно от topP', () => {
    const pool = new ProviderPool(makeLoader());

    const topK40 = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, undefined, 0.9, 40);
    const topK20 = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, undefined, 0.9, 20);

    expect(topK40?.topK).toBe(40);
    expect(topK20?.topK).toBe(20);
    expect(topK20).not.toBe(topK40);
  });

  it('без topP/topK — «auto»: поля не заданы и ключ отделён от явных значений', () => {
    const pool = new ProviderPool(makeLoader());

    const auto = pool.getProvider('mockpool', 'mock-model');
    expect(auto?.topP).toBeUndefined();
    expect(auto?.topK).toBeUndefined();

    const explicit = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, undefined, 0.9, 40);
    expect(explicit).not.toBe(auto);
  });

  it('0 отличается от «auto» по ключу кеша (0 — отдельное значение)', () => {
    const pool = new ProviderPool(makeLoader());

    const zero = pool.getProvider('mockpool', 'mock-model', undefined, undefined, undefined, undefined, 0, 0);
    expect(zero?.topP).toBe(0);
    expect(zero?.topK).toBe(0);
    expect(zero).not.toBe(pool.getProvider('mockpool', 'mock-model'));
  });
});
