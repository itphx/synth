import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  fetchModelsCatalog,
  fetchModelsCatalogChecked,
  classifyCatalogStatus,
  parseTokenPricing,
  toNonNegativeNumber,
  ProviderFactory,
} from './base.js';
import './index.js';

describe('ProviderFactory._normalizeUrl — Ollama (нативный /api/chat)', () => {
  it('базовый URL всегда приводится к нативному /api/chat', () => {
    expect(ProviderFactory._normalizeUrl('http://localhost:11434', 'ollama'))
      .toBe('http://localhost:11434/api/chat');
  });

  it('суффикс /v1 снимается → нативный /api/chat (обратная совместимость) + предупреждение', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Завершающий слэш снимается, суффикс /v1 — тоже.
      expect(ProviderFactory._normalizeUrl('http://localhost:11434/v1', 'ollama'))
        .toBe('http://localhost:11434/api/chat');
      expect(ProviderFactory._normalizeUrl('http://localhost:11434/v1/', 'ollama'))
        .toBe('http://localhost:11434/api/chat');
      // Полный OpenAI-совместимый путь тоже приводится к нативному.
      expect(ProviderFactory._normalizeUrl('http://localhost:11434/v1/chat/completions', 'ollama'))
        .toBe('http://localhost:11434/api/chat');

      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.some((args) => String(args[0]).includes('/v1'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('уже нормализованный путь не дублируется (идемпотентность)', () => {
    expect(ProviderFactory._normalizeUrl('http://x/api/chat', 'ollama')).toBe('http://x/api/chat');
  });

  it('нативный URL без /v1 предупреждений не пишет', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(ProviderFactory._normalizeUrl('http://x', 'ollama')).toBe('http://x/api/chat');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('toNonNegativeNumber', () => {
  it('принимает числа и числовые строки', () => {
    expect(toNonNegativeNumber(0)).toBe(0);
    expect(toNonNegativeNumber(12.5)).toBe(12.5);
    expect(toNonNegativeNumber('131072')).toBe(131072);
  });

  it('отбрасывает пустые/невалидные/отрицательные значения', () => {
    expect(toNonNegativeNumber(undefined)).toBeUndefined();
    expect(toNonNegativeNumber(null)).toBeUndefined();
    expect(toNonNegativeNumber('')).toBeUndefined();
    expect(toNonNegativeNumber('abc')).toBeUndefined();
    expect(toNonNegativeNumber(Infinity)).toBeUndefined();
    expect(toNonNegativeNumber(NaN)).toBeUndefined();
    expect(toNonNegativeNumber(-1)).toBeUndefined();
  });
});

describe('parseTokenPricing — нормировка к 1M токенов', () => {
  it('строки/числа умножаются на 1_000_000, priceUnit=token', () => {
    const result = parseTokenPricing(
      { prompt: '0.000001', completion: 0.000002 },
      undefined,
    );
    expect(result).toEqual({
      priceUnit: 'token',
      inputPrice: 1,
      outputPrice: 2,
    });
  });

  it('cache read/write из токенных ключей', () => {
    const result = parseTokenPricing(
      { input_cache_read: '0.0000001', input_cache_write: 0.0000002 },
      undefined,
    );
    expect(result?.priceUnit).toBe('token');
    expect(result?.cacheReadPrice).toBeCloseTo(0.1, 9);
    expect(result?.cacheWritePrice).toBeCloseTo(0.2, 9);
  });

  it('алиасы input/output/cache_read/cache_write', () => {
    const result = parseTokenPricing(
      { input: '0.000003', output: '0.000004', cached_input: '0.0000005', cache_write: '0.000001' },
      undefined,
    );
    expect(result).toEqual({
      priceUnit: 'token',
      inputPrice: 3,
      outputPrice: 4,
      cacheReadPrice: 0.5,
      cacheWritePrice: 1,
    });
  });
});

describe('parseTokenPricing — фильтр non-token тарифов', () => {
  it('units явно помечают completion как request — цена не попадает', () => {
    const result = parseTokenPricing(
      { prompt: '0.000001', completion: '0.000002', request: '0.01' },
      { prompt: 'token', completion: 'request', request: 'request' },
    );
    expect(result).toEqual({ priceUnit: 'token', inputPrice: 1 });
    expect(result).not.toHaveProperty('outputPrice');
    expect(result).not.toHaveProperty('cacheReadPrice');
  });

  it('pricing_units с web_search: request игнорируется', () => {
    const result = parseTokenPricing(
      { prompt: '0.000001', completion: '0.000002', web_search: '0.004' },
      { prompt: 'token', completion: 'token', web_search: 'request' },
    );
    expect(result).toEqual({ priceUnit: 'token', inputPrice: 1, outputPrice: 2 });
  });

  it('только non-token тарифы → undefined', () => {
    expect(parseTokenPricing(
      { request: '0.01', image: '0.04' },
      { request: 'request', image: 'image' },
    )).toBeUndefined();
  });

  it('отсутствие pricing → undefined', () => {
    expect(parseTokenPricing(undefined, undefined)).toBeUndefined();
  });

  it('невалидные значения пропускаются, валидный 0 сохраняется', () => {
    const result = parseTokenPricing({ prompt: 'abc', completion: 0 }, undefined);
    expect(result).toEqual({ priceUnit: 'token', outputPrice: 0 });
    expect(result).not.toHaveProperty('inputPrice');
  });

  it('отрицательные значения отбрасываются', () => {
    expect(parseTokenPricing({ prompt: -1 }, undefined)).toBeUndefined();
  });
});

describe('fetchModelsCatalog — конверт { data: [...] } и очистка таймера', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  it('разбирает data[] и передаёт заголовки', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: [{ id: 'a' }, { id: 'b' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const models = await fetchModelsCatalog('http://example.test/models', { Authorization: 'Bearer k' });

    expect(models).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://example.test/models',
      expect.objectContaining({ headers: { Authorization: 'Bearer k' } }),
    );
  });

  it('отсутствие data / не-OK статус → []', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({})));
    await expect(fetchModelsCatalog('http://example.test/models', {})).resolves.toEqual([]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    await expect(fetchModelsCatalog('http://example.test/models', {})).resolves.toEqual([]);
  });

  it('сетевой сбой → [], таймер очищен', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));

    await expect(fetchModelsCatalog('http://example.test/models', {})).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('невалидный JSON → [], таймер очищен (finally)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not-json', { status: 200 })));

    await expect(fetchModelsCatalog('http://example.test/models', {})).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * `fetchModelsCatalogChecked` — каталог **вместе с причиной неудачи**.
 *
 * Best-effort `fetchModelsCatalog` отвечал пустым массивом на любую проблему, и
 * проверка провайдера (`POST /providers/:name/test`) не могла отличить «нет
 * моделей» от «ключ не принят», а `POST /models/fetch` — сообщить причину в
 * `errors[]`. Классификация — единый шов, её и проверяем: машинный код
 * (`auth_failed`/`unreachable`/`timeout`/`bad_response`/`provider_error`/
 * `not_supported`) и безопасное сообщение (HTML шлюза не протекает).
 */
describe('fetchModelsCatalogChecked — причина неудачи каталога', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('401/403 → auth_failed со статусом (ключ не принят)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"error":"bad key"}', { status: 401 })));
    const unauthorized = await fetchModelsCatalogChecked('http://example.test/models', {});
    expect(unauthorized.records).toEqual([]);
    expect(unauthorized.error).toMatchObject({ kind: 'auth_failed', status: 401 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('forbidden', { status: 403 })));
    const forbidden = await fetchModelsCatalogChecked('http://example.test/models', {});
    expect(forbidden.error).toMatchObject({ kind: 'auth_failed', status: 403 });
  });

  it('5xx → provider_error, тело ошибки очищено от разметки', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      '<html><body><h1>502 Bad Gateway</h1></body></html>',
      { status: 502 },
    )));

    const result = await fetchModelsCatalogChecked('http://example.test/models', {});

    expect(result.error?.kind).toBe('provider_error');
    expect(result.error?.status).toBe(502);
    expect(result.error?.message).not.toContain('<');
    expect(result.error?.message).toContain('502 Bad Gateway');
  });

  it('404/405/501 → not_supported (провайдер не перечисляет модели — это не поломка)', async () => {
    for (const status of [404, 405, 501]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status })));
      const result = await fetchModelsCatalogChecked('http://example.test/models', {});
      expect(result.error).toMatchObject({ kind: 'not_supported', status });
    }
  });

  it('ECONNREFUSED в cause → unreachable (undici кладёт код в cause)', async () => {
    const err = new TypeError('fetch failed');
    (err as unknown as { cause: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));

    const result = await fetchModelsCatalogChecked('http://example.test/models', {});

    expect(result.error?.kind).toBe('unreachable');
    // Статуса не было — поле не подставляется (не путать с `status: 0`).
    expect(result.error).not.toHaveProperty('status');
  });

  it('таймаут (AbortError) → timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new DOMException('This operation was aborted', 'AbortError'),
    ));

    const result = await fetchModelsCatalogChecked('http://example.test/models', {});

    expect(result.error?.kind).toBe('timeout');
  });

  it('невалидный JSON / ответ без массива data → bad_response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not-json', { status: 200 })));
    const invalid = await fetchModelsCatalogChecked('http://example.test/models', {});
    expect(invalid.error?.kind).toBe('bad_response');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ data: 'nope' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    const wrongShape = await fetchModelsCatalogChecked('http://example.test/models', {});
    expect(wrongShape.error?.kind).toBe('bad_response');
    expect(wrongShape.error?.message).toContain('data');
  });

  it('успех: записи возвращаются без error, заголовки уходят, причины нет', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchModelsCatalogChecked(
      'http://example.test/models',
      { Authorization: 'Bearer k' },
      5000,
    );

    expect(result.records).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(result.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://example.test/models',
      expect.objectContaining({ headers: { Authorization: 'Bearer k' } }),
    );
  });

  it('таймер снимается и на ошибке (finally)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));

    await fetchModelsCatalogChecked('http://example.test/models', {});

    expect(vi.getTimerCount()).toBe(0);
  });

  it('classifyCatalogStatus: 401/403 — auth, 404/405/501 — not_supported, прочее — provider_error', () => {
    expect(classifyCatalogStatus(401).kind).toBe('auth_failed');
    expect(classifyCatalogStatus(403).kind).toBe('auth_failed');
    expect(classifyCatalogStatus(404).kind).toBe('not_supported');
    expect(classifyCatalogStatus(405).kind).toBe('not_supported');
    expect(classifyCatalogStatus(501).kind).toBe('not_supported');
    expect(classifyCatalogStatus(429).kind).toBe('provider_error');
    expect(classifyCatalogStatus(500).kind).toBe('provider_error');
    // Пустой `detail` — сообщение по статусу, без «undefined».
    expect(classifyCatalogStatus(500).message).toBe('HTTP 500');
  });
});

describe('ProviderFactory.create — проброс numCtx', () => {
  it('передаёт config.numCtx в созданный провайдер', () => {
    const provider = ProviderFactory.create('ollama', {
      url: 'http://localhost:11434',
      apiKey: '',
      model: 'qwen3:8b',
      numCtx: 8192,
    });
    expect(provider.numCtx).toBe(8192);
  });

  it('без numCtx — undefined', () => {
    const provider = ProviderFactory.create('ollama', {
      url: 'http://localhost:11434',
      apiKey: '',
      model: 'qwen3:8b',
    });
    expect(provider.numCtx).toBeUndefined();
  });
});

describe('BaseProvider.withTemperature — клон с другой температурой', () => {
  const makeOpenAi = (temperature?: number) => ProviderFactory.create(
    'openai',
    { url: 'https://api.openai.com', apiKey: 'k', model: 'gpt-test' },
    temperature,
  );

  it('клон того же класса с новой температурой; оригинал не мутируется', () => {
    const original = makeOpenAi(0.3);
    const clone = original.withTemperature(0.9);

    expect(clone).not.toBe(original);
    // Тот же класс/прототип — методы провайдера доступны.
    expect(Object.getPrototypeOf(clone)).toBe(Object.getPrototypeOf(original));
    expect(clone.temperature).toBe(0.9);
    expect(original.temperature).toBe(0.3);
    // Остальные поля скопированы.
    expect(clone.url).toBe(original.url);
    expect(clone.model).toBe(original.model);
    expect(clone.name).toBe(original.name);
    expect(clone.timeout).toBe(original.timeout);
    expect(clone.getProviderName()).toBe(original.getProviderName());
  });

  it('undefined — «дефолт модели»: у клона температура снимается, у оригинала остаётся', () => {
    const original = makeOpenAi(0.3);
    const clone = original.withTemperature(undefined);

    expect(clone.temperature).toBeUndefined();
    expect(original.temperature).toBe(0.3);
  });

  it('0 — валидное значение (не «сброс»)', () => {
    const original = makeOpenAi();
    const clone = original.withTemperature(0);

    expect(clone.temperature).toBe(0);
    expect(original.temperature).toBeUndefined();
  });
});

describe('BaseProvider.withSampling — клон с другим topP/topK', () => {
  const makeOpenAi = (topP?: number, topK?: number) => ProviderFactory.create(
    'openai',
    { url: 'https://api.openai.com', apiKey: 'k', model: 'gpt-test' },
    undefined,
    topP,
    topK,
  );

  it('клон того же класса с новым sampling; оригинал не мутируется', () => {
    const original = makeOpenAi(0.5, 20);
    const clone = original.withSampling(0.9, 40);

    expect(clone).not.toBe(original);
    expect(Object.getPrototypeOf(clone)).toBe(Object.getPrototypeOf(original));
    expect(clone.topP).toBe(0.9);
    expect(clone.topK).toBe(40);
    expect(original.topP).toBe(0.5);
    expect(original.topK).toBe(20);
    // Остальные поля скопированы.
    expect(clone.model).toBe(original.model);
    expect(clone.name).toBe(original.name);
    expect(clone.temperature).toBe(original.temperature);
  });

  it('undefined — «не задано»: у клона sampling снимается, у оригинала остаётся', () => {
    const original = makeOpenAi(0.5, 20);
    const clone = original.withSampling(undefined, undefined);

    expect(clone.topP).toBeUndefined();
    expect(clone.topK).toBeUndefined();
    expect(original.topP).toBe(0.5);
    expect(original.topK).toBe(20);
  });

  it('комбинируется с withTemperature (оба клона независимы)', () => {
    const original = makeOpenAi();
    const clone = original.withTemperature(0.2).withSampling(0.7, 10);

    expect(clone.temperature).toBe(0.2);
    expect(clone.topP).toBe(0.7);
    expect(clone.topK).toBe(10);
    expect(original.temperature).toBeUndefined();
    expect(original.topP).toBeUndefined();
    expect(original.topK).toBeUndefined();
  });
});
