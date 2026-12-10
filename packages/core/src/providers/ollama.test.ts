import { describe, it, expect, vi, afterEach } from 'vitest';
import { OllamaProvider } from './ollama.js';
import { ProviderFactory, type LLMMessage, type SystemPromptPayload } from './base.js';
import './index.js';
import type { TokenUsage, LLMChunk, LlmFinishReason } from '@itphx/synth-shared';

const baseParams = {
  url: 'http://omn.example.test/api/chat',
  apiKey: 'key',
  model: 'qwen3.8:27b',
  timeout: 30,
};

// Доступ к приватным методам для юнит-проверки.
type OllamaPrivate = {
  _formatMessages(messages: LLMMessage[]): Array<Record<string, unknown>>;
  _parseResponse(data: Record<string, unknown>): {
    toolCalls?: Record<string, unknown>[];
    usage: TokenUsage;
    finishReason?: LlmFinishReason;
  };
};

function makeMessage(overrides: Partial<LLMMessage> = {}): LLMMessage {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: 'b1',
    ...overrides,
  };
}

const STRING_ARGS = '{"category": "research"}';

describe('OllamaProvider — нормализация function.arguments', () => {
  const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;

  function firstToolCall(formatted: Array<Record<string, unknown>>): Record<string, unknown> {
    const tc = (formatted[0]!.tool_calls as Record<string, unknown>[])[0]!;
    return tc;
  }

  it('_formatMessages: arguments-строка превращается в объект', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        toolUse: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'classify_conversation', arguments: STRING_ARGS },
          },
        ],
      }),
    ]);
    const tc = firstToolCall(formatted);
    const fn = tc.function as Record<string, unknown>;
    expect(fn.arguments).toEqual({ category: 'research' });
    expect(fn.name).toBe('classify_conversation');
    expect(tc.id).toBe('call_1');
    // `index` — служебный ключ сборки стрима (`tool-calls.ts`), в протоколе его
    // нет: на провод он не уходит (паритет с OpenAI/remote-провайдерами).
    expect(tc).not.toHaveProperty('index');
  });

  it('_formatMessages: уже объект не трогается', () => {
    const argsObj = { query: 'тест' };
    const formatted = provider._formatMessages([
      makeMessage({
        toolUse: [
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'web_search', arguments: argsObj },
          },
        ],
      }),
    ]);
    const fn = firstToolCall(formatted).function as Record<string, unknown>;
    expect(fn.arguments).toBe(argsObj);
  });

  it('_formatMessages: невалидная JSON-строка остаётся строкой (не роняем запрос)', () => {
    const bad = '{не json';
    const formatted = provider._formatMessages([
      makeMessage({
        toolUse: [
          {
            id: 'call_3',
            type: 'function',
            function: { name: 'tool', arguments: bad },
          },
        ],
      }),
    ]);
    const fn = firstToolCall(formatted).function as Record<string, unknown>;
    expect(fn.arguments).toBe(bad);
  });

  it('_formatMessages: отсутствие arguments не ломает отправку', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        toolUse: [
          { id: 'call_4', type: 'function', function: { name: 'noop' } },
        ],
      }),
    ]);
    const tc = firstToolCall(formatted);
    expect((tc.function as Record<string, unknown>).name).toBe('noop');
    expect((tc.function as Record<string, unknown>).arguments).toBeUndefined();
  });

  it('_parseResponse: arguments-строка из ответа превращается в объект', () => {
    const resp = provider._parseResponse({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            index: 0,
            id: 'call_5',
            type: 'function',
            function: { name: 'classify_conversation', arguments: STRING_ARGS },
          },
        ],
      },
    });
    const fn = resp.toolCalls![0]!.function as Record<string, unknown>;
    expect(fn.arguments).toEqual({ category: 'research' });
  });

  it('_parseResponse: невалидная строка остаётся строкой (fallback)', () => {
    const bad = 'не json';
    const resp = provider._parseResponse({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_6',
            type: 'function',
            function: { name: 'tool', arguments: bad },
          },
        ],
      },
    });
    const fn = resp.toolCalls![0]!.function as Record<string, unknown>;
    expect(fn.arguments).toBe(bad);
  });
});

describe('OllamaProvider — system prompt payload (ADR-070 §2.2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('chat: system prompt уходит первым сообщением role=system, а не body.system', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    const payload: SystemPromptPayload = { text: 'system text', cacheKey: 'sess-1' };
    await provider.chat([makeMessage()], payload);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    // /api/chat игнорирует top-level system — поле быть не должно.
    expect(body.system).toBeUndefined();
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: 'system', content: 'system text' });
  });

  it('chatAsync: system prompt уходит первым сообщением role=system, а не body.system', async () => {
    const lines = [JSON.stringify({ message: { content: 'ok' }, done: true })].join('\n') + '\n';
    const fetchMock = vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    const payload: SystemPromptPayload = { text: 'system text', cacheKey: 'sess-1' };
    // Полностью вычитываем генератор, чтобы fetch гарантированно выполнился.
    const chunks: LLMChunk[] = [];
    for await (const c of provider.chatAsync([makeMessage()], payload)) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(0);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.system).toBeUndefined();
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: 'system', content: 'system text' });
  });

  it('chat: без системного промпта сообщение role=system не добавляется', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    await provider.chat([makeMessage()]);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages.some((m) => m.role === 'system')).toBe(false);
  });
});

describe('OllamaProvider — usage (ADR-070 §2.3)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('_parseResponse: cache-поля = 0, total = input + output', () => {
    const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;
    const resp = provider._parseResponse({
      message: { content: 'ok' },
      prompt_eval_count: 12,
      eval_count: 3,
    });
    expect(resp.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it('chatAsync: usage в чанке актуален (накопление до yield, не отстаёт)', async () => {
    // prompt_eval_count/eval_count приходят в том же чанке, что и content.
    // Накопление должно происходить ДО yield — иначе чанк несёт предыдущее
    // (устаревшее) значение.
    const lines = [
      JSON.stringify({ message: { content: 'a' }, done: false, prompt_eval_count: 5, eval_count: 1 }),
      JSON.stringify({ message: { content: 'b' }, done: false, prompt_eval_count: 3, eval_count: 2 }),
      JSON.stringify({ message: { content: '' }, done: true, prompt_eval_count: 0, eval_count: 0 }),
    ].join('\n') + '\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    })));

    const provider = new OllamaProvider(baseParams);
    const chunks: LLMChunk[] = [];
    // Снимаем значения usage в момент yield: провайдер мутирует объект
    // running total in place, поэтому ссылка после полного прохода уже финальна.
    const seen: Array<{ inputTokens: number; outputTokens: number; totalTokens: number }> = [];
    for await (const c of provider.chatAsync([makeMessage()])) {
      chunks.push(c);
      if (c.usage) seen.push({ ...c.usage });
    }

    // Первый чанк уже несёт 5/1 (running total), а не 0/0.
    expect(seen[0]).toMatchObject({ inputTokens: 5, outputTokens: 1, totalTokens: 6 });
    // Второй — накопленные 8/3.
    expect(seen[1]).toMatchObject({ inputTokens: 8, outputTokens: 3, totalTokens: 11 });
  });

  it('chatAsync: cache-поля = 0 в финальном чанке', async () => {
    const lines = [
      JSON.stringify({ message: { content: 'ok' }, done: false }),
      JSON.stringify({ message: { content: '' }, done: true, prompt_eval_count: 12, eval_count: 3 }),
    ].join('\n') + '\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    })));

    const provider = new OllamaProvider(baseParams);
    const chunks: LLMChunk[] = [];
    for await (const c of provider.chatAsync([makeMessage()])) chunks.push(c);

    const final = chunks.find((c) => c.isFinal)!;
    expect(final.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});

describe('OllamaProvider — форматирование tool_use/tool_result', () => {
  const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;

  it('assistant(tool_use) + tool(tool_result): tool-сообщение присутствует, tool_call_id совпадает', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [
          { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } },
        ],
      }),
      makeMessage({ role: 'tool', content: 'Paris', toolCallId: 'call_1' }),
    ]);

    expect(formatted[0]!.role).toBe('assistant');
    expect(formatted[1]).toMatchObject({
      role: 'tool',
      content: 'Paris',
      tool_call_id: 'call_1',
    });
  });

  it('несколько tool_result подряд → отдельные tool-сообщения', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [
          { id: 'call_a', type: 'function', function: { name: 'a', arguments: '{}' } },
          { id: 'call_b', type: 'function', function: { name: 'b', arguments: '{}' } },
        ],
      }),
      makeMessage({ role: 'tool', content: 'res-a', toolCallId: 'call_a' }),
      makeMessage({ role: 'tool', content: 'res-b', toolCallId: 'call_b' }),
    ]);

    const toolMessages = formatted.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(['call_a', 'call_b']);
  });

  it('arguments-строка превращается в объект (Ollama требует object)', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [
          { id: 'call_s', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } },
        ],
      }),
    ]);
    const fn = (formatted[0]!.tool_calls as Record<string, unknown>[])[0]!.function as Record<string, unknown>;
    expect(fn.arguments).toEqual({ query: 'x' });
  });
});

describe('OllamaProvider — num_ctx (numCtx)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function okResponse(): Response {
    return new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('chat: numCtx → body.options.num_ctx (нативный путь /api/chat)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider({ ...baseParams, numCtx: 8192 });
    await provider.chat([makeMessage()]);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.options).toEqual({ num_ctx: 8192 });
  });

  it('chatAsync: numCtx → body.options.num_ctx', async () => {
    const lines = [JSON.stringify({ message: { content: 'ok' }, done: true })].join('\n') + '\n';
    const fetchMock = vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider({ ...baseParams, numCtx: 4096 });
    const chunks: LLMChunk[] = [];
    for await (const c of provider.chatAsync([makeMessage()])) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(0);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.options).toEqual({ num_ctx: 4096 });
  });

  it('chat: без numCtx (0/undefined) options не добавляется', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider({ ...baseParams, numCtx: 0 });
    await provider.chat([makeMessage()]);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.options).toBeUndefined();
  });

  it('chat: /v1-URL нормализуется фабрикой в нативный /api/chat, num_ctx в теле', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    // Старый `/v1`-конфиг: фабрика снимает суффикс и работает нативно.
    const provider = ProviderFactory.create('ollama', {
      url: 'http://omn.example.test/v1',
      apiKey: '',
      model: 'qwen3.8:27b',
      numCtx: 2048,
    });
    expect(provider).toBeInstanceOf(OllamaProvider);
    expect(provider.url).toBe('http://omn.example.test/api/chat');

    await provider.chat([makeMessage()]);

    // Запрос уходит на нативный эндпоинт — там `options` (num_ctx) имеет эффект.
    expect(fetchMock.mock.calls[0]![0]).toBe('http://omn.example.test/api/chat');
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.options).toEqual({ num_ctx: 2048 });
  });
});

describe('OllamaProvider — listModelsDetailed (метаданные и fallback контекста)', () => {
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

  it('/api/tags: окно, размер, параметры, квантизация, capabilities', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({
          models: [{
            name: 'qwen3:8b',
            size: 5_000_000_000,
            details: {
              context_length: 32768,
              parameter_size: '8.2B',
              quantization_level: 'Q4_K_M',
            },
            capabilities: ['completion', 'tools'],
          }],
        }));
      }
      return Promise.reject(new Error(`unexpected request: ${String(url)}`));
    }));

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models).toEqual([{
      id: 'qwen3:8b',
      contextWindow: 32768,
      parameterSize: '8.2B',
      quantization: 'Q4_K_M',
      sizeBytes: 5_000_000_000,
      capabilities: ['completion', 'tools'],
    }]);
  });

  it('fallback POST /api/show: model_info["<arch>.context_length"]', async () => {
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({
          models: [{ name: 'llama3:8b', size: 4_000_000_000, details: { parameter_size: '8B' } }],
        }));
      }
      if (String(url).endsWith('/api/show')) {
        return Promise.resolve(jsonResponse({
          model_info: { 'general.architecture': 'llama', 'llama.context_length': 8192 },
        }));
      }
      return Promise.reject(new Error(`unexpected request: ${String(url)}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models[0]).toMatchObject({
      id: 'llama3:8b',
      contextWindow: 8192,
      parameterSize: '8B',
      sizeBytes: 4_000_000_000,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/show'),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('ошибка /api/show не роняет синк: модель остаётся без окна', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({ models: [{ name: 'broken:1b' }] }));
      }
      return Promise.resolve(new Response('boom', { status: 500 }));
    }));

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listModelsDetailed();
    expect(models).toEqual([{ id: 'broken:1b' }]);
  });

  it('fallback /api/show: пробы идут параллельно батчами, порядок моделей сохранён', async () => {
    const modelCount = 8;
    let inFlight = 0;
    let maxInFlight = 0;

    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({
          models: Array.from({ length: modelCount }, (_, i) => ({ name: `qwen3:${i}b` })),
        }));
      }
      if (String(url).endsWith('/api/show')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            inFlight -= 1;
            resolve(jsonResponse({
              model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 4096 },
            }));
          }, 5);
        });
      }
      return Promise.reject(new Error(`unexpected request: ${String(url)}`));
    }));

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listModelsDetailed();

    // Порядок моделей сохранён, окна проставлены всем (индексы не перепутаны).
    expect(models.map((m) => m.id)).toEqual(
      Array.from({ length: modelCount }, (_, i) => `qwen3:${i}b`),
    );
    expect(models.map((m) => m.contextWindow)).toEqual(
      Array.from({ length: modelCount }, () => 4096),
    );
    // Больше одного запроса одновременно, но не больше размера батча.
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
  });

  it('fallback /api/show: не более MAX_CONTEXT_PROBES (50) проб', async () => {
    const total = 60;
    let showCalls = 0;

    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({
          models: Array.from({ length: total }, (_, i) => ({ name: `m${i}` })),
        }));
      }
      if (String(url).endsWith('/api/show')) {
        showCalls += 1;
        return Promise.resolve(jsonResponse({
          model_info: { 'general.architecture': 'llama', 'llama.context_length': 2048 },
        }));
      }
      return Promise.reject(new Error(`unexpected request: ${String(url)}`));
    }));

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(showCalls).toBe(50);
    expect(models).toHaveLength(total);
    expect(models[49]!.contextWindow).toBe(2048);
    expect(models[50]!.contextWindow).toBeUndefined();
  });

  it('сетевой сбой fetch не оставляет активный таймер (try/finally)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));

    const provider = new OllamaProvider(baseParams);
    await expect(provider.listModelsDetailed()).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ошибка /api/show не оставляет активный таймер (try/finally)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(jsonResponse({ models: [{ name: 'm1' }] }));
      }
      return Promise.reject(new Error('network'));
    }));

    const provider = new OllamaProvider(baseParams);
    await expect(provider.listModelsDetailed()).resolves.toEqual([{ id: 'm1' }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('OllamaProvider — вложения (ADR-115)', () => {
  const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;
  const imageAttachment = { mime: 'image/jpeg', name: 'photo.jpg', base64: 'iVBORw0KGgo=' };
  const audioAttachment = { mime: 'audio/ogg', name: 'voice.oga', base64: 'T2dnUw==' };

  it('изображение → массив base64 в поле images (без data-URI)', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'user',
        content: 'что на фото?',
        attachments: [imageAttachment],
      }),
    ]);

    expect(formatted[0]!.images).toEqual(['iVBORw0KGgo=']);
    expect(formatted[0]!.content).toBe('что на фото?');
  });

  it('несколько изображений сохраняют порядок', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'user',
        content: 'сравни',
        attachments: [
          imageAttachment,
          { mime: 'image/png', base64: 'iVBORw0KGgo=' },
        ],
      }),
    ]);

    expect(formatted[0]!.images).toEqual(['iVBORw0KGgo=', 'iVBORw0KGgo=']);
  });

  it('аудио не кодируется (модель без audio capability)', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'user',
        content: 'послушай',
        attachments: [audioAttachment],
      }),
    ]);

    expect(formatted[0]!.images).toBeUndefined();
    expect(formatted[0]!.content).toBe('послушай');
  });

  it('без вложений поле images не появляется', () => {
    const formatted = provider._formatMessages([
      makeMessage({ role: 'user', content: 'просто текст' }),
    ]);

    expect(formatted[0]!.images).toBeUndefined();
  });
});

describe('OllamaProvider — compatibility (think / tool_choice)', () => {
  function okResponse(): Response {
    return new Response(JSON.stringify({ message: { role: 'assistant', content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const tools = [{
    type: 'function',
    function: { name: 'noop', description: 'noop', parameters: { type: 'object', properties: {} } },
  }];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function bodyOf(
    reasoningLevel: 'none' | 'low' | 'medium' | 'high' | 'default',
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OllamaProvider({ ...baseParams, reasoningLevel, ...extra });
    await provider.chat([makeMessage({ role: 'user', content: 'hi' })], undefined, tools, undefined, undefined, {
      toolChoice: 'auto',
    });
    return JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
  }

  it('think: low|medium|high → true, none → false, default → поле не отправляется', async () => {
    vi.unstubAllGlobals();
    expect((await bodyOf('low')).think).toBe(true);
    vi.unstubAllGlobals();
    expect((await bodyOf('medium')).think).toBe(true);
    vi.unstubAllGlobals();
    expect((await bodyOf('high')).think).toBe(true);
    vi.unstubAllGlobals();
    expect((await bodyOf('none')).think).toBe(false);
    vi.unstubAllGlobals();
    expect((await bodyOf('default'))).not.toHaveProperty('think');
  });

  it('tool_choice: нативный Ollama (type=ollama) по умолчанию не отправляет', async () => {
    vi.unstubAllGlobals();
    const body = await bodyOf('default', { type: 'ollama' });
    expect(body).not.toHaveProperty('tool_choice');
    expect(body.tools).toBeDefined();
  });

  it('tool_choice: явный supportsToolChoice=true отправляет', async () => {
    vi.unstubAllGlobals();
    const body = await bodyOf('default', { type: 'ollama', compatibility: { supportsToolChoice: true } });
    expect(body.tool_choice).toBe('auto');
  });

  it('tool_choice: явный supportsToolChoice=false не отправляет даже при generic-типе', async () => {
    vi.unstubAllGlobals();
    const body = await bodyOf('default', { compatibility: { supportsToolChoice: false } });
    expect(body).not.toHaveProperty('tool_choice');
  });
});

/**
 * Причина завершения (`done_reason`) — по возможности: Ollama отдаёт её в
 * финальном чанке (`stop`/`length`). Поля нет — поведение прежнее.
 */
describe('OllamaProvider — done_reason', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('_parseResponse: done_reason length → max_tokens, stop → end_turn', () => {
    const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;
    expect(provider._parseResponse({ message: { content: '' }, done_reason: 'length' }).finishReason)
      .toBe('max_tokens');
    expect(provider._parseResponse({ message: { content: 'ok' }, done_reason: 'stop' }).finishReason)
      .toBe('end_turn');
  });

  it('_parseResponse без done_reason: finishReason не заполняется', () => {
    const provider = new OllamaProvider(baseParams) as unknown as OllamaPrivate;
    expect(provider._parseResponse({ message: { content: 'ok' } }).finishReason).toBeUndefined();
  });

  it('chatAsync: done_reason финального чанка → finishReason, стрим не ломается', async () => {
    const lines = [
      JSON.stringify({ message: { content: 'ok' }, done: false }),
      JSON.stringify({
        message: { content: '' },
        done: true,
        done_reason: 'length',
        prompt_eval_count: 12,
        eval_count: 3,
      }),
    ].join('\n') + '\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    })));

    const chunks: LLMChunk[] = [];
    for await (const c of new OllamaProvider(baseParams).chatAsync([makeMessage()])) chunks.push(c);

    const final = chunks.find((c) => c.isFinal)!;
    expect(final.content).toBe('ok');
    expect(final.finishReason).toBe('max_tokens');
    expect(final.usage).toMatchObject({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
  });
});

describe('OllamaProvider — tool_calls истории на проводе', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Общий аккумулятор дельт (`providers/tool-calls.ts`) в Ollama-пути **не
   * участвует** — это N/A, а не пропущенное покрытие: нативный `/api/chat`
   * отдаёт `tool_calls` целыми объектами (`ollama.ts:309-325` собирает их
   * прямым `push` без склейки строк), дельт с `index`/`id` у этого протокола
   * нет. Поэтому ниже проверяется то, что для Ollama обязательно: форма
   * собранных вызовов и то, что на провод (`_formatMessages`) не уходит
   * служебный `index`.
   */
  it('в теле запроса tool_calls нет поля index', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    await provider.chat([
      makeMessage({
        content: '',
        toolUse: [
          // `index` приходит из сборки стрима OpenAI-совместимого ответа
          // (`tool-calls.ts`): в истории он может лежать, на провод — нет.
          { index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      }),
      makeMessage({ role: 'tool', content: 'ok', toolCallId: 'call_a' }),
    ]);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as {
      messages: Array<Record<string, unknown>>;
    };
    const assistant = body.messages.find((m) => m.role === 'assistant')!;
    const calls = assistant.tool_calls as Array<Record<string, unknown>>;
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('index');
    expect(calls[0]!.id).toBe('call_a');
    expect(calls[0]!.function).toEqual({ name: 'read_file', arguments: {} });
  });

  it('два вызова в ответе → два tool_call в теле запроса, без index', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    // История после хода с двумя инструментами: `index` мог прийти из сборки
    // OpenAI-совместимого стрима, на провод его быть не должно, а сами вызовы
    // не должны схлопнуться в один.
    await new OllamaProvider(baseParams).chat([
      makeMessage({
        content: '',
        toolUse: [
          { index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          { index: 1, id: 'call_b', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } },
        ],
      }),
      makeMessage({ role: 'tool', content: 'a', toolCallId: 'call_a' }),
      makeMessage({ role: 'tool', content: 'b', toolCallId: 'call_b' }),
    ]);

    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as {
      messages: Array<Record<string, unknown>>;
    };
    const assistant = body.messages.find((m) => m.role === 'assistant')!;
    const calls = assistant.tool_calls as Array<Record<string, unknown>>;
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.id)).toEqual(['call_a', 'call_b']);
    for (const call of calls) expect(call).not.toHaveProperty('index');
    // Аргументы-строки уходят объектами — иначе Ollama отвечает 400.
    expect(calls[0]!.function).toEqual({ name: 'read_file', arguments: { path: 'a.ts' } });
    expect(calls[1]!.function).toEqual({ name: 'web_search', arguments: { query: 'x' } });
  });
});

/**
 * Расширенные параметры провайдера (пакет «расширенные параметры»):
 * `keepAlive` → `body.keep_alive`, `extraBody` → мерж в тело после базовых
 * полей. Зарезервированные ключи `extraBody` (`options`, `model`, `messages`,
 * `stream`, `tools`, `tool_choice`) не перекрываются никогда: `options` несёт
 * `num_ctx`, остальные — протокол запроса.
 */
describe('OllamaProvider — keep_alive и extraBody', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubJsonResponse(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { content: 'ok' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function requestBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
    return JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
  }

  it('keep_alive задан — уходит в тело запроса', async () => {
    const fetchMock = stubJsonResponse();
    const provider = new OllamaProvider({ ...baseParams, keepAlive: '30m' });
    await provider.chat([makeMessage()]);
    expect(requestBody(fetchMock).keep_alive).toBe('30m');
  });

  it('keep_alive не задан — поля в теле нет (действует дефолт раннера)', async () => {
    const fetchMock = stubJsonResponse();
    const provider = new OllamaProvider(baseParams);
    await provider.chat([makeMessage()]);
    expect(requestBody(fetchMock)).not.toHaveProperty('keep_alive');
  });

  it('keep_alive числом (-1, держать бесконечно) — тоже уходит', async () => {
    const fetchMock = stubJsonResponse();
    const provider = new OllamaProvider({ ...baseParams, keepAlive: -1 });
    await provider.chat([makeMessage()]);
    expect(requestBody(fetchMock).keep_alive).toBe(-1);
  });

  it('chatAsync: keep_alive и extraBody попадают в тело стрима', async () => {
    const lines = [JSON.stringify({ message: { content: 'ok' }, done: true })].join('\n') + '\n';
    const fetchMock = vi.fn().mockResolvedValue(new Response(lines, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider({
      ...baseParams,
      keepAlive: '10m',
      extraBody: { repeat_penalty: 1.05 },
    });
    const chunks: LLMChunk[] = [];
    for await (const chunk of provider.chatAsync([makeMessage()])) chunks.push(chunk);
    expect(chunks.length).toBeGreaterThan(0);

    const body = requestBody(fetchMock);
    expect(body.keep_alive).toBe('10m');
    expect(body.repeat_penalty).toBe(1.05);
  });

  it('extraBody мержится в тело и не затирает базовые поля', async () => {
    const fetchMock = stubJsonResponse();
    const provider = new OllamaProvider({
      ...baseParams,
      extraBody: { top_k: 40, min_p: 0.05, seed: 7, mirostat: 2 },
    });
    await provider.chat([makeMessage()]);

    const body = requestBody(fetchMock);
    expect(body.top_k).toBe(40);
    expect(body.min_p).toBe(0.05);
    expect(body.seed).toBe(7);
    expect(body.mirostat).toBe(2);
    // Базовые поля протокола на месте.
    expect(body.model).toBe('qwen3.8:27b');
    expect(body.stream).toBe(false);
    expect(Array.isArray(body.messages)).toBe(true);
  });

  it('зарезервированные ключи extraBody отбрасываются (options не ломает num_ctx)', async () => {
    const fetchMock = stubJsonResponse();
    const provider = new OllamaProvider({
      ...baseParams,
      numCtx: 32768,
      extraBody: {
        options: { num_ctx: 4096 },
        model: 'подменённая-модель',
        stream: true,
        messages: [],
        tools: [],
        tool_choice: 'none',
        // Разрешённый ключ рядом — должен пройти.
        top_k: 20,
      },
    });
    await provider.chat([makeMessage()]);

    const body = requestBody(fetchMock);
    // `options` — единственный источник окна, и собирает его код.
    expect(body.options).toEqual({ num_ctx: 32768 });
    expect(body.model).toBe('qwen3.8:27b');
    expect(body.stream).toBe(false);
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
    expect(body.messages).toHaveLength(1);
    expect(body.top_k).toBe(20);
  });
});

/**
 * Статус локального раннера: `GET /api/ps` → список загруженных моделей.
 * `null` — «неизвестно» (старый Ollama/404, таймаут, не тот формат), а не
 * ошибка: роут статуса в этом случае отдаёт `unknown: true`.
 */
describe('OllamaProvider — listRunningModels (/api/ps)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('разбирает ответ /api/ps в список загруженных моделей', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      models: [
        {
          name: 'qwen3.8:27b',
          model: 'qwen3.8:27b',
          size: 17_000_000_000,
          size_vram: 16_000_000_000,
          expires_at: '2026-12-01T12:00:00Z',
        },
        { name: 'llama3:8b', size: 5_000_000_000 },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OllamaProvider(baseParams);
    const models = await provider.listRunningModels();

    // Запрос идёт в служебный эндпоинт раннера, не в /api/chat.
    expect(fetchMock.mock.calls[0]![0]).toBe('http://omn.example.test/api/ps');
    expect(models).toEqual([
      {
        name: 'qwen3.8:27b',
        model: 'qwen3.8:27b',
        size: 17_000_000_000,
        sizeVram: 16_000_000_000,
        expiresAt: '2026-12-01T12:00:00Z',
      },
      // Отсутствующие поля — нули/пустая строка (не undefined в DTO).
      { name: 'llama3:8b', model: 'llama3:8b', size: 5_000_000_000, sizeVram: 0, expiresAt: '' },
    ]);
  });

  it('404 (старый Ollama) — null, а не исключение', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));
    const provider = new OllamaProvider(baseParams);
    expect(await provider.listRunningModels()).toBeNull();
  });

  it('сеть/таймаут — null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const provider = new OllamaProvider(baseParams);
    expect(await provider.listRunningModels()).toBeNull();
  });

  it('ответ без массива models — null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));
    const provider = new OllamaProvider(baseParams);
    expect(await provider.listRunningModels()).toBeNull();
  });
});
