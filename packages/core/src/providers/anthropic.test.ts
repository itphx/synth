/**
 * ADR-070 §2.2 (Ф2-часть 1): Anthropic prompt-cache — `body.system` массивом,
 * `cache_control: {type:'ephemeral'}` на границе stable-префикса, конце system,
 * последнем tool-дефинишене и последнем user text-part. Бюджет ≤4 breakpoint'а.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { AnthropicProvider, resolveThinkingBudget } from './anthropic.js';
import { ChatOrchestrator } from '../engine/orchestrator.js';
import type { LLMMessage, SystemPromptPayload } from './base.js';
import type { LLMChunk } from '@itphx/synth-shared';
import type { ModelCompatibility } from '@itphx/synth-shared';
import { generateId, makeTextPart, MessageRole, nowISO, type Message } from '@itphx/synth-shared';

const baseParams = {
  url: 'http://api.anthropic.test/v1/messages',
  apiKey: 'key',
  model: 'claude-test',
  timeout: 30,
  // Тип протокола (в проде его проставляет `ProviderFactory`): ось эвристики
  // нативных медиа (ADR-115 × ADR-117).
  type: 'anthropic',
};

function makeMessage(overrides: Partial<LLMMessage> = {}): LLMMessage {
  return {
    id: 'm1',
    role: 'user',
    content: 'hi',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: 'b1',
    ...overrides,
  };
}

function okResponse(): Response {
  return new Response(JSON.stringify({ content: [], usage: {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTools(): Record<string, unknown>[] {
  return [
    { type: 'function', function: { name: 'read_file', description: '', parameters: {} } },
    { type: 'function', function: { name: 'write_file', description: '', parameters: {} } },
  ];
}

function readBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]![1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

function countCacheControls(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCacheControls(item), 0);
  if (value && typeof value === 'object') {
    let count = 0;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'cache_control') count++;
      else count += countCacheControls(child);
    }
    return count;
  }
  return 0;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AnthropicProvider — prompt-cache (ADR-070 §2.2)', () => {
  it('stablePrefix: system — два блока, breakpoints на stable/end, tools и message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const stable = 'STABLE PREFIX';
    const payload: SystemPromptPayload = {
      text: `${stable}\n\ncontext`,
      stablePrefix: stable,
      cacheKey: 'sess-1',
      cachePolicy: 'auto',
    };

    await provider.chat([makeMessage()], payload, makeTools());
    const body = readBody(fetchMock);

    const system = body.system as Array<Record<string, unknown>>;
    expect(system).toHaveLength(2);
    expect(system[0]).toMatchObject({ type: 'text', text: stable, cache_control: { type: 'ephemeral' } });
    expect(system[1]).toMatchObject({ type: 'text', text: '\n\ncontext', cache_control: { type: 'ephemeral' } });

    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[tools.length - 1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(tools[0]!.cache_control).toBeUndefined();

    const messages = body.messages as Array<Record<string, unknown>>;
    const lastUserContent = messages[messages.length - 1]!.content as Array<Record<string, unknown>>;
    expect(lastUserContent[0]!.cache_control).toEqual({ type: 'ephemeral' });

    // Ровно 4 breakpoint'а: 2 system + tools + message.
    expect(countCacheControls(body)).toBe(4);
  });

  it('ADR-071: stableToolCount — брейкпоинт на последнем встроенном, MCP не кэшируется', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const payload: SystemPromptPayload = {
      text: 'sys',
      stablePrefix: 'sys',
      cacheKey: 'sess-1',
      cachePolicy: 'auto',
      stableToolCount: 2,
    };
    const tools = [
      ...makeTools(),
      { type: 'function', function: { name: 'srv_search', description: '', parameters: {} } },
    ];

    await provider.chat([makeMessage()], payload, tools);
    const body = readBody(fetchMock);

    const sent = body.tools as Array<Record<string, unknown>>;
    expect(sent).toHaveLength(3);
    expect(sent[0]!.cache_control).toBeUndefined();
    // Последний встроенный (индекс 1) — граница stable-слоя.
    expect(sent[1]!.cache_control).toEqual({ type: 'ephemeral' });
    // MCP после границы не кэшируется.
    expect(sent[2]!.cache_control).toBeUndefined();
  });

  it('ADR-071: stableToolCount=0 (только MCP) — tools-брейкпоинт не ставится', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const payload: SystemPromptPayload = {
      text: 'sys',
      stablePrefix: 'sys',
      cacheKey: 'sess-1',
      cachePolicy: 'auto',
      stableToolCount: 0,
    };
    const tools = [
      { type: 'function', function: { name: 'srv_search', description: '', parameters: {} } },
    ];

    await provider.chat([makeMessage()], payload, tools);
    const body = readBody(fetchMock);

    const sent = body.tools as Array<Record<string, unknown>>;
    expect(sent[0]!.cache_control).toBeUndefined();
    expect(countCacheControls(body)).toBe(2); // system.stable + system.end
  });

  it('без stablePrefix (строка): один system-блок с cache_control при auto', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    await provider.chat([makeMessage()], 'system text');
    const body = readBody(fetchMock);

    const system = body.system as Array<Record<string, unknown>>;
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ type: 'text', text: 'system text', cache_control: { type: 'ephemeral' } });
  });

  it('cachePolicy none: ни одного cache_control, system без маркеров', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const stable = 'STABLE PREFIX';
    const payload: SystemPromptPayload = {
      text: `${stable}\n\ncontext`,
      stablePrefix: stable,
      cacheKey: 'sess-1',
      cachePolicy: 'none',
    };

    await provider.chat([makeMessage()], payload, makeTools());
    const body = readBody(fetchMock);

    const system = body.system as Array<Record<string, unknown>>;
    expect(system).toHaveLength(2);
    expect(system[0]!.cache_control).toBeUndefined();
    expect(system[1]!.cache_control).toBeUndefined();
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[tools.length - 1]!.cache_control).toBeUndefined();
    const messages = body.messages as Array<Record<string, unknown>>;
    const lastUserContent = messages[messages.length - 1]!.content as Array<Record<string, unknown>>;
    expect(lastUserContent[0]!.cache_control).toBeUndefined();
    expect(countCacheControls(body)).toBe(0);
  });

  it('stablePrefix не является префиксом text → один system-блок', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const payload: SystemPromptPayload = {
      text: 'actual text',
      stablePrefix: 'другой префикс',
      cacheKey: 'sess-1',
      cachePolicy: 'auto',
    };

    await provider.chat([makeMessage()], payload);
    const body = readBody(fetchMock);

    const system = body.system as Array<Record<string, unknown>>;
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ type: 'text', text: 'actual text', cache_control: { type: 'ephemeral' } });
  });
});

describe('AnthropicProvider — usage (ADR-070 §2.3)', () => {
  it('non-stream: inputTokens = input_tokens + cacheRead + cacheWrite', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 20,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const resp = await provider.chat([makeMessage()]);

    expect(resp.usage).toMatchObject({
      inputTokens: 60,
      outputTokens: 5,
      totalTokens: 65,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
    });
  });

  it('stream: message_start input/cache + message_delta output', async () => {
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 20,
          },
        },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'ok' },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        usage: { output_tokens: 7 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
    const fetchMock = vi.fn().mockResolvedValue(new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const chunks: LLMChunk[] = [];
    for await (const c of provider.chatAsync([makeMessage()])) chunks.push(c);

    const final = chunks.find((c) => c.isFinal)!;
    expect(final.usage).toMatchObject({
      inputTokens: 60,
      outputTokens: 7,
      totalTokens: 67,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
    });
  });
});

// Доступ к приватным методам для юнит-проверки.
type AnthropicPrivate = {
  _formatMessages(messages: LLMMessage[]): Array<Record<string, unknown>>;
};

describe('AnthropicProvider — форматирование tool_use/tool_result (регресс)', () => {
  const provider = new AnthropicProvider(baseParams) as unknown as AnthropicPrivate;

  function toolUseMessage(id: string): LLMMessage {
    return makeMessage({
      role: 'assistant',
      content: '',
      toolUse: [
        { id, type: 'function', function: { name: 'web_search', arguments: '{"query":"capital"}' } },
      ],
    });
  }

  function parts(msg: Record<string, unknown>): Array<Record<string, unknown>> {
    return msg.content as Array<Record<string, unknown>>;
  }

  function hasToolResult(messages: Array<Record<string, unknown>>): boolean {
    return messages.some((m) => parts(m).some((p) => p.type === 'tool_result'));
  }

  it('assistant(tool_use) + tool(tool_result): tool_result присутствует, tool_use_id совпадает', () => {
    const formatted = provider._formatMessages([
      makeMessage({ role: 'user', content: 'проверь' }),
      toolUseMessage('toolu_1'),
      makeMessage({ role: 'tool', content: 'Paris', toolCallId: 'toolu_1' }),
    ]);

    expect(formatted.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const toolParts = parts(formatted[2]!);
    expect(toolParts).toHaveLength(1);
    expect(toolParts[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: 'Paris',
    });
  });

  it('регресс: tool_result не пропускается из-за assistant.tool_use', () => {
    const formatted = provider._formatMessages([
      toolUseMessage('toolu_x'),
      makeMessage({ role: 'tool', content: 'result', toolCallId: 'toolu_x' }),
    ]);

    expect(hasToolResult(formatted)).toBe(true);
    const assistantParts = parts(formatted[0]!);
    expect(assistantParts.some((p) => p.type === 'tool_use' && p.id === 'toolu_x')).toBe(true);
  });

  it('несколько tool_result подряд → один user-блок с несколькими tool_result', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [
          { id: 'toolu_a', type: 'function', function: { name: 'a', arguments: '{}' } },
          { id: 'toolu_b', type: 'function', function: { name: 'b', arguments: '{}' } },
        ],
      }),
      makeMessage({ role: 'tool', content: 'res-a', toolCallId: 'toolu_a' }),
      makeMessage({ role: 'tool', content: 'res-b', toolCallId: 'toolu_b' }),
    ]);

    expect(formatted).toHaveLength(2);
    expect(formatted[1]!.role).toBe('user');
    const toolParts = parts(formatted[1]!);
    expect(toolParts).toHaveLength(2);
    expect(toolParts.map((p) => p.tool_use_id)).toEqual(['toolu_a', 'toolu_b']);
  });

  it('дубликат tool_result с тем же tool_call_id отбрасывается', () => {
    const formatted = provider._formatMessages([
      toolUseMessage('toolu_dup'),
      makeMessage({ role: 'tool', content: 'first', toolCallId: 'toolu_dup' }),
      makeMessage({ role: 'tool', content: 'second', toolCallId: 'toolu_dup' }),
    ]);

    const toolResultParts = formatted.flatMap((m) => parts(m)).filter((p) => p.type === 'tool_result');
    expect(toolResultParts).toHaveLength(1);
    expect(toolResultParts[0]!.content).toBe('first');
  });

  it('arguments строкой → input объектом; объект — как есть; невалидная строка → {}', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [{ id: 't1', type: 'function', function: { name: 'a', arguments: '{"query":"x"}' } }],
      }),
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [{ id: 't2', type: 'function', function: { name: 'b', arguments: { query: 'y' } } }],
      }),
      makeMessage({
        role: 'assistant',
        content: '',
        toolUse: [{ id: 't3', type: 'function', function: { name: 'c', arguments: '{bad json' } }],
      }),
    ]);

    const inputs = formatted.map((m) => parts(m)[0]!.input);
    expect(inputs[0]).toEqual({ query: 'x' });
    expect(inputs[1]).toEqual({ query: 'y' });
    expect(inputs[2]).toEqual({});
  });
});

describe('AnthropicProvider — пары tool_use/tool_result из _sessionMessagesToLlm (регресс агентов)', () => {
  const provider = new AnthropicProvider(baseParams) as unknown as AnthropicPrivate;

  function makeMsg(overrides: Partial<Message> & Pick<Message, 'role'>): Message {
    return {
      id: generateId(),
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(overrides.content ?? '')],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      ...overrides,
    };
  }

  it('смена агента: у каждого tool_result есть парный tool_use, осиротевших нет', () => {
    const messages: Message[] = [
      makeMsg({ role: MessageRole.USER, content: 'Прочитай файл', author: 'user' }),
      makeMsg({
        role: MessageRole.ASSISTANT,
        content: 'Читаю файл',
        agentRole: 'agentA',
        toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }),
      makeMsg({ role: MessageRole.TOOL, content: 'содержимое', agentRole: 'agentA', toolCallId: 'call_1' }),
      makeMsg({ role: MessageRole.ASSISTANT, content: 'Готово', agentRole: 'fixer' }),
    ];

    const llm = ChatOrchestrator._sessionMessagesToLlm(messages, 'fixer', 'user');
    const formatted = provider._formatMessages(llm);

    const allParts = formatted.flatMap((m) => m.content as Array<Record<string, unknown>>);
    const toolUseIds = new Set(
      allParts.filter((p) => p.type === 'tool_use').map((p) => p.id),
    );
    const toolResults = allParts.filter((p) => p.type === 'tool_result');

    expect(toolResults).toHaveLength(1);
    for (const tr of toolResults) {
      expect(toolUseIds.has(tr.tool_use_id as string)).toBe(true);
    }
  });
});

describe('AnthropicProvider — ошибки прокси (ADR-041)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('chat: HTTP 200 с {type:error} → бросает ошибку, а не пустой ответ', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Can only get item pairs from a mapping.' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    await expect(provider.chat([makeMessage()])).rejects.toThrow('Can only get item pairs from a mapping.');
  });

  it('chatAsync: data-чанк {code,message} → бросает ошибку, а не пустой финал', async () => {
    const sse = `data: ${JSON.stringify({
      code: 'InvalidParameter',
      message: 'Can only get item pairs from a mapping.',
      request_id: 'r1',
    })}\n\n`;
    const fetchMock = vi.fn().mockResolvedValue(new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const collect = async (): Promise<LLMChunk[]> => {
      const out: LLMChunk[] = [];
      for await (const c of provider.chatAsync([makeMessage()])) out.push(c);
      return out;
    };
    await expect(collect()).rejects.toThrow('Can only get item pairs from a mapping.');
  });
});

describe('AnthropicProvider — listModelsDetailed', () => {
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

  it('официальный Anthropic: max_input_tokens/max_tokens/display_name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      data: [{
        type: 'model',
        id: 'claude-sonnet-4',
        display_name: 'Claude Sonnet 4',
        max_input_tokens: 200000,
        max_tokens: 8192,
      }],
    })));

    const provider = new AnthropicProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models).toEqual([{
      id: 'claude-sonnet-4',
      name: 'Claude Sonnet 4',
      contextWindow: 200000,
      maxOutputTokens: 8192,
    }]);
  });

  it('nullable-поля не попадают в результат', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      data: [{ id: 'claude-bare', display_name: null, max_input_tokens: null, max_tokens: null }],
    })));

    const provider = new AnthropicProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models).toEqual([{ id: 'claude-bare' }]);
  });

  it('RouterAI-каталог на /v1/models: context_length + pricing (в т.ч. cache)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      data: [{
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        context_length: 200000,
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0.0000003',
          input_cache_write: '0.00000375',
        },
      }],
    })));

    const provider = new AnthropicProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models[0]).toEqual({
      id: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      contextWindow: 200000,
      priceUnit: 'token',
      inputPrice: 3,
      outputPrice: 15,
      cacheReadPrice: 0.3,
      cacheWritePrice: 3.75,
    });
  });

  it('сетевой сбой → []', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));

    const provider = new AnthropicProvider(baseParams);
    await expect(provider.listModelsDetailed()).resolves.toEqual([]);
  });

  it('RouterAI: architecture.input_modalities → модальности модели', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      data: [
        {
          id: 'minimax/minimax-m3.1-flash',
          name: 'MiniMax M3.1 Flash',
          context_length: 1000000,
          architecture: {
            modality: 'text+image+video->text',
            input_modalities: ['text', 'image', 'video'],
          },
        },
        { id: 'minimax/minimax-m2.7', architecture: { modality: 'text->text' } },
      ],
    })));

    const provider = new AnthropicProvider(baseParams);
    const models = await provider.listModelsDetailed();

    expect(models[0]).toMatchObject({
      id: 'minimax/minimax-m3.1-flash',
      modalities: ['text', 'image', 'video'],
    });
    // Только текст — модальность задана каталогом явно.
    expect(models[1]).toMatchObject({ id: 'minimax/minimax-m2.7', modalities: ['text'] });
  });

  it('сетевой сбой не оставляет активный таймер (try/finally)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));

    const provider = new AnthropicProvider(baseParams);
    await expect(provider.listModelsDetailed()).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('AnthropicProvider — вложения (ADR-115)', () => {
  type AnthropicPrivate = {
    _formatMessages(messages: LLMMessage[]): Array<Record<string, unknown>>;
  };

  const imageAttachment = { mime: 'image/png', name: 'photo.png', base64: 'iVBORw0KGgo=' };
  const pdfAttachment = { mime: 'application/pdf', base64: 'JVBERi0=' };
  const audioAttachment = { mime: 'audio/wav', base64: 'UklGRg==' };

  function providerWithModel(model: string): AnthropicPrivate {
    return new AnthropicProvider({ ...baseParams, model }) as unknown as AnthropicPrivate;
  }

  function providerWithUrl(url: string): AnthropicPrivate {
    return new AnthropicProvider({ ...baseParams, url }) as unknown as AnthropicPrivate;
  }

  /** Провайдер с явной capability (ADR-117) — данные, а не host-проверка. */
  function providerWithCompatibility(compatibility: ModelCompatibility): AnthropicPrivate {
    return new AnthropicProvider({ ...baseParams, compatibility }) as unknown as AnthropicPrivate;
  }

  it('изображение → image-блок с base64-source', () => {
    const formatted = providerWithModel('claude-sonnet-4-20250514')._formatMessages([
      makeMessage({ content: 'что на фото?', attachments: [imageAttachment] }),
    ]);

    expect(formatted[0]!.content).toEqual([
      { type: 'text', text: 'что на фото?' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      },
    ]);
  });

  it('PDF → document-блок с media_type application/pdf', () => {
    const formatted = providerWithModel('claude-sonnet-4-20250514')._formatMessages([
      makeMessage({ content: 'разбери документ', attachments: [pdfAttachment] }),
    ]);

    expect(formatted[0]!.content).toEqual([
      { type: 'text', text: 'разбери документ' },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
      },
    ]);
  });

  it('аудио не кодируется — официальный API Anthropic его не принимает', () => {
    const formatted = providerWithModel('claude-sonnet-4-20250514')._formatMessages([
      makeMessage({ content: 'послушай', attachments: [audioAttachment] }),
    ]);

    expect(formatted[0]!.content).toEqual([{ type: 'text', text: 'послушай' }]);
  });

  it('аудио wav у RouterAI → audio-блок; ogg не отправляется (не декодируется)', () => {
    const formatted = providerWithUrl('https://routerai.ru/api/v1/messages')._formatMessages([
      makeMessage({
        content: 'послушай',
        attachments: [
          audioAttachment,
          { mime: 'audio/ogg', base64: 'T2dnUw==' },
        ],
      }),
    ]);

    // ogg RouterAI возвращает 200, но модель аудио не слышит (проверено на
    // живом API) — такой файл должен идти через aux-модель, а не нативно.
    expect(formatted[0]!.content).toEqual([
      { type: 'text', text: 'послушай' },
      {
        type: 'audio',
        source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' },
      },
    ]);
  });

  it('явная capability nativeAudioFormats:[\'wav\'] → audio-блок (данные, не хост)', () => {
    const formatted = providerWithCompatibility({ nativeAudioFormats: ['wav'] })._formatMessages([
      makeMessage({
        content: 'послушай',
        attachments: [
          audioAttachment,
          { mime: 'audio/mpeg', base64: 'T2dnUw==' },
        ],
      }),
    ]);

    // Только wav — mp3 в списке не значит.
    expect(formatted[0]!.content).toEqual([
      { type: 'text', text: 'послушай' },
      {
        type: 'audio',
        source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' },
      },
    ]);
  });

  it('явный пустой список nativeAudioFormats → аудио не отправляется', () => {
    const formatted = providerWithCompatibility({ nativeAudioFormats: [] })._formatMessages([
      makeMessage({ content: 'послушай', attachments: [audioAttachment] }),
    ]);

    expect(formatted[0]!.content).toEqual([{ type: 'text', text: 'послушай' }]);
  });

  it('картинка у модели вне справочника → image-блок (провайдер не фильтрует)', () => {
    // Регрессия: `minimax/minimax-m3.1-flash` (RouterAI, тип anthropic) —
    // vision-модель, которой нет в справочнике; второй фильтр по
    // `resolveModelModalities` отбрасывал её вложения.
    const formatted = providerWithModel('minimax/minimax-m3.1-flash')._formatMessages([
      makeMessage({ content: 'что на фото?', attachments: [imageAttachment] }),
    ]);

    expect(formatted[0]!.content).toEqual([
      { type: 'text', text: 'что на фото?' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      },
    ]);
  });

  it('текстовое сообщение без вложений — прежний [{type:text}]', () => {
    const formatted = providerWithModel('claude-sonnet-4-20250514')._formatMessages([
      makeMessage({ content: 'просто текст' }),
    ]);

    expect(formatted[0]!.content).toEqual([{ type: 'text', text: 'просто текст' }]);
  });
});

describe('AnthropicProvider — tool_choice на шаге (лимит шагов)', () => {
  /** Прокрутить стрим до конца (тело чанков здесь не проверяется). */
  async function drain(gen: AsyncGenerator<LLMChunk>): Promise<LLMChunk[]> {
    const chunks: LLMChunk[] = [];
    for await (const chunk of gen) chunks.push(chunk);
    return chunks;
  }

  it("chatAsync: options.toolChoice='none' + tools → tool_choice {type:'none'}, tools остаются", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    const tools = makeTools();
    await drain(provider.chatAsync([makeMessage()], undefined, tools, undefined, undefined, {
      toolChoice: 'none',
    }));

    const body = readBody(fetchMock);
    expect(body.tool_choice).toEqual({ type: 'none' });
    // Инструменты остаются в запросе (кэш-префикс провайдера не сбрасывается).
    expect((body.tools as unknown[]).length).toBe(tools.length);
  });

  it('chatAsync: без опции поля tool_choice нет', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    await drain(provider.chatAsync([makeMessage()], undefined, makeTools()));

    const body = readBody(fetchMock);
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toBeDefined();
  });

  it('chatAsync: без tools tool_choice не отправляется', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider(baseParams);
    await drain(provider.chatAsync([makeMessage()], undefined, undefined, undefined, undefined, {
      toolChoice: 'none',
    }));

    const body = readBody(fetchMock);
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toBeUndefined();
  });
});

// ── Anthropic thinking: подпись блока, redacted-блоки, round-trip ───────────

type AnthropicThinkingPrivate = {
  _formatMessages(
    messages: LLMMessage[],
    thinkingEnabled?: boolean,
  ): Array<Record<string, unknown>>;
};

/** Провайдер с включённым thinking и заданным лимитом вывода. */
function thinkingProvider(overrides: Record<string, unknown> = {}): AnthropicProvider {
  return new AnthropicProvider({
    ...baseParams,
    reasoningLevel: 'high',
    maxTokens: 4096,
    ...overrides,
  } as ConstructorParameters<typeof AnthropicProvider>[0]);
}

function readBodyAt(fetchMock: ReturnType<typeof vi.fn>, index: number): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]![1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

/** SSE-ответ из событий (event/data-пары). */
function sseResponse(events: Array<Record<string, unknown>>): Response {
  const body = events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function drainThinking(gen: AsyncGenerator<LLMChunk>): Promise<LLMChunk[]> {
  const chunks: LLMChunk[] = [];
  for await (const chunk of gen) chunks.push(chunk);
  return chunks;
}

describe('Anthropic thinking — resolveThinkingBudget (паритет с opencode)', () => {
  it('подрезает запрошенный бюджет под max_tokens и держит минимум', () => {
    // Дефолтный лимит сессии: бюджет — половина вывода.
    expect(resolveThinkingBudget(8192, 4096)).toBe(2048);
    // Большой лимит: бюджет не больше запрошенного.
    expect(resolveThinkingBudget(8192, 64_000)).toBe(8192);
    // Тесный лимит: срабатывает минимум (1024), а не половина.
    expect(resolveThinkingBudget(8192, 1500)).toBe(1024);
    // Места под минимум нет — thinking не включается.
    expect(resolveThinkingBudget(8192, 1024)).toBeNull();
    expect(resolveThinkingBudget(8192, 512)).toBeNull();
    // budget_tokens строго меньше max_tokens: сразу над минимумом — минимум.
    expect(resolveThinkingBudget(8192, 1025)).toBe(1024);
  });
});

describe('Anthropic thinking — запрос (температура, tool_choice, бюджет)', () => {
  it('thinking включён: thinking.enabled с подрезанным бюджетом и temperature = 1', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      reasoningLevel: 'high',
      maxTokens: 4096,
      temperature: 0.2,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);

    await provider.chat([makeMessage()]);

    const body = readBody(fetchMock);
    expect(body.max_tokens).toBe(4096);
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(body.temperature).toBe(1);
    // Экземпляр не мутирован (провайдеры кэшируются и разделяются).
    expect((provider as unknown as { temperature?: number }).temperature).toBe(0.2);
  });

  it('thinking выключен (reasoningLevel default): temperature как задано, поля thinking нет', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      temperature: 0.2,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);

    await provider.chat([makeMessage()]);

    const body = readBody(fetchMock);
    expect(body.temperature).toBe(0.2);
    expect(body.thinking).toBeUndefined();
  });

  it('max_tokens меньше минимума: thinking не включается, запрос не падает', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = thinkingProvider({ maxTokens: 1024 });
    await drainThinking(provider.chatAsync([makeMessage()]));

    const body = readBody(fetchMock);
    expect(body.thinking).toBeUndefined();
    expect(body.max_tokens).toBe(1024);
  });

  it("thinking включён: tool_choice 'required' → 'auto', 'none' остаётся", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = thinkingProvider();
    const tools = makeTools();
    await drainThinking(provider.chatAsync([makeMessage()], undefined, tools, undefined, undefined, {
      toolChoice: 'required',
    }));
    expect(readBodyAt(fetchMock, 0).tool_choice).toEqual({ type: 'auto' });

    await drainThinking(provider.chatAsync([makeMessage()], undefined, tools, undefined, undefined, {
      toolChoice: 'none',
    }));
    expect(readBodyAt(fetchMock, 1).tool_choice).toEqual({ type: 'none' });
  });
});

describe('Anthropic effort — output_config.effort (ADR-117)', () => {
  function effortProvider(overrides: Record<string, unknown> = {}): AnthropicProvider {
    return new AnthropicProvider({
      ...baseParams,
      compatibility: { supportsEffortUpdates: true },
      ...overrides,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);
  }

  it('флаг + reasoningLevel high: output_config.effort=high, thinking нет, temperature не форсится', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = effortProvider({ reasoningLevel: 'high', temperature: 0.2 });
    await provider.chat([makeMessage()]);

    const body = readBody(fetchMock);
    expect(body.output_config).toEqual({ effort: 'high' });
    expect(body.thinking).toBeUndefined();
    expect(body.temperature).toBe(0.2);
  });

  it('стрим: тот же effort (high) и отсутствие thinking', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    const provider = effortProvider({ reasoningLevel: 'high', maxTokens: 4096 });
    await drainThinking(provider.chatAsync([makeMessage()]));

    const body = readBody(fetchMock);
    expect(body.output_config).toEqual({ effort: 'high' });
    expect(body.thinking).toBeUndefined();
  });

  it('без флага: output_config нет, thinking как раньше (high → enabled)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      reasoningLevel: 'high',
      maxTokens: 4096,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);
    await provider.chat([makeMessage()]);

    const body = readBody(fetchMock);
    expect(body.output_config).toBeUndefined();
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('флаг + reasoningLevel none/default: ни output_config, ни thinking (в т.ч. disabled)', async () => {
    for (const level of ['none', 'default'] as const) {
      const fetchMock = vi.fn().mockResolvedValue(okResponse());
      vi.stubGlobal('fetch', fetchMock);

      const provider = effortProvider({ reasoningLevel: level });
      await provider.chat([makeMessage()]);

      const body = readBody(fetchMock);
      expect(body.output_config).toBeUndefined();
      expect(body.thinking).toBeUndefined();
    }
  });

  it('явный options.effort приоритетнее reasoningLevel (non-stream)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = effortProvider({ reasoningLevel: 'low' });
    await provider.chat([makeMessage()], undefined, undefined, false, undefined, { effort: 'max' });

    expect(readBody(fetchMock).output_config).toEqual({ effort: 'max' });
  });

  it('явный options.effort приоритетнее reasoningLevel (stream)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    const provider = effortProvider({ reasoningLevel: 'high' });
    await drainThinking(provider.chatAsync(
      [makeMessage()], undefined, undefined, undefined, undefined, { effort: 'xhigh' },
    ));

    expect(readBody(fetchMock).output_config).toEqual({ effort: 'xhigh' });
  });

  it('без флага явный options.effort игнорируется (прежнее поведение)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      reasoningLevel: 'high',
      maxTokens: 4096,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);
    await provider.chat([makeMessage()], undefined, undefined, false, undefined, { effort: 'max' });

    const body = readBody(fetchMock);
    expect(body.output_config).toBeUndefined();
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });
});

describe('Anthropic thinking — _formatMessages (порядок и реплей)', () => {
  const provider = thinkingProvider() as unknown as AnthropicThinkingPrivate;

  it('порядок блоков: redacted_thinking → thinking → text → tool_use', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: 'ответ',
        reasoning: 'размышление',
        reasoningSignature: 'sig-1',
        reasoningRedacted: ['opaque-1'],
        toolUse: [{ id: 'tu_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }),
    ], true);

    expect(formatted[0]!.content).toEqual([
      { type: 'redacted_thinking', data: 'opaque-1' },
      { type: 'thinking', thinking: 'размышление', signature: 'sig-1' },
      { type: 'text', text: 'ответ' },
      expect.objectContaining({ type: 'tool_use', id: 'tu_1' }),
    ]);
  });

  it('подпись "" уходит (RouterAI/qwen): thinking-блок с пустой подписью валиден', () => {
    const formatted = provider._formatMessages([
      makeMessage({ role: 'assistant', content: '', reasoning: 'только текст', reasoningSignature: '' }),
    ], true);

    expect(formatted[0]!.content).toEqual([
      { type: 'thinking', thinking: 'только текст', signature: '' },
    ]);
  });

  it('подпись без текста тоже реплеится (thinking-блок с пустым текстом)', () => {
    const formatted = provider._formatMessages([
      makeMessage({ role: 'assistant', content: 'text', reasoningSignature: 'sig-only' }),
    ], true);

    expect(formatted[0]!.content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig-only' },
      { type: 'text', text: 'text' },
    ]);
  });

  it('thinking выключен в этом запросе: thinking/redacted-блоки из истории не уходят', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: 'ответ',
        reasoning: 'размышление',
        reasoningSignature: 'sig-1',
        reasoningRedacted: ['opaque-1'],
      }),
    ], false);

    expect(formatted[0]!.content).toEqual([{ type: 'text', text: 'ответ' }]);
  });

  it('пары tool_use/tool_result не рвутся: assistant(tool_use) → user(tool_result)', () => {
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: '',
        reasoning: 'думаю',
        reasoningSignature: 'sig-2',
        toolUse: [{ id: 'tu_2', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }),
      makeMessage({ role: 'tool', content: 'файл', toolCallId: 'tu_2' }),
    ], true);

    expect(formatted[0]!.role).toBe('assistant');
    expect(formatted[0]!.content).toEqual([
      { type: 'thinking', thinking: 'думаю', signature: 'sig-2' },
      expect.objectContaining({ type: 'tool_use', id: 'tu_2' }),
    ]);
    expect(formatted[1]!.role).toBe('user');
    expect(formatted[1]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_2', content: 'файл' },
    ]);
  });
});

describe('Anthropic thinking — non-stream ответ', () => {
  it('thinking + signature и redacted_thinking попадают в reasoning/reasoningSignature/reasoningRedacted', async () => {
    const payload = {
      content: [
        { type: 'thinking', thinking: 'план', signature: 'sig-ns' },
        { type: 'redacted_thinking', data: 'opaque-ns' },
        { type: 'text', text: 'ответ' },
      ],
      usage: { input_tokens: 5, output_tokens: 7 },
      stop_reason: 'end_turn',
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await thinkingProvider().chat([makeMessage()]);
    expect(response.content).toBe('ответ');
    expect(response.reasoning).toBe('план');
    expect(response.reasoningSignature).toBe('sig-ns');
    expect(response.reasoningRedacted).toEqual(['opaque-ns']);
  });

  it('пустая подпись thinking-блока сохраняется как "" (не undefined)', async () => {
    const payload = {
      content: [{ type: 'thinking', thinking: 'пусто', signature: '' }],
      usage: {},
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await thinkingProvider().chat([makeMessage()]);
    expect(response.reasoningSignature).toBe('');
  });
});

describe('Anthropic thinking — stream', () => {
  it('content_block_start thinking (подпись) + thinking_delta + signature_delta + text_delta', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: 'sig-start' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'раз' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'мышление' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-final' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ответ' } },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(thinkingProvider().chatAsync([makeMessage()]));
    const final = chunks.find((c) => c.isFinal)!;
    expect(final.content).toBe('ответ');
    expect(final.reasoning).toBe('размышление');
    // Дельта подписи авторитетнее значения из старта блока.
    expect(final.reasoningSignature).toBe('sig-final');
    expect(final.reasoningRedacted).toBeUndefined();
    // Кумулятивный reasoning в промежуточных чанках.
    expect(chunks.filter((c) => !c.isFinal && !c.content && c.reasoning).map((c) => c.reasoning)).toEqual([
      'раз',
      'размышление',
    ]);
  });

  it('content_block_start thinking с пустой подписью: signature "" доходит до финала', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 't' } },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(thinkingProvider().chatAsync([makeMessage()]));
    expect(chunks.find((c) => c.isFinal)!.reasoningSignature).toBe('');
  });

  it('redacted_thinking в стриме собирается в reasoningRedacted (verbatim data)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque-stream' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(thinkingProvider().chatAsync([makeMessage()]));
    const final = chunks.find((c) => c.isFinal)!;
    expect(final.reasoningRedacted).toEqual(['opaque-stream']);
    expect(final.reasoningSignature).toBeUndefined();
  });
});

describe('Anthropic thinking — round-trip (ответ → следующий запрос)', () => {
  it('ответ с подписью реплеится thinking-блоком перед text/tool_use', async () => {
    const payload = {
      content: [
        { type: 'thinking', thinking: 'ход мысли', signature: 'sig-rt' },
        { type: 'redacted_thinking', data: 'opaque-rt' },
        { type: 'text', text: 'нужно прочитать файл' },
        {
          type: 'tool_use',
          id: 'tu_rt',
          name: 'read_file',
          input: { path: 'a.txt' },
        },
      ],
      usage: { input_tokens: 3, output_tokens: 4 },
      stop_reason: 'tool_use',
    };
    // Свежий Response на каждый вызов: тело одноразовое.
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(
      JSON.stringify(payload),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    vi.stubGlobal('fetch', fetchMock);

    const provider = thinkingProvider();
    const first = await provider.chat([makeMessage()]);
    expect(first.reasoningSignature).toBe('sig-rt');

    // Следующий запрос tool-loop: история с ответом модели + tool_result.
    await provider.chat([
      makeMessage({ role: 'user', content: 'прочитай файл' }),
      makeMessage({
        role: 'assistant',
        content: first.content,
        reasoning: first.reasoning,
        reasoningSignature: first.reasoningSignature,
        reasoningRedacted: first.reasoningRedacted,
        toolUse: first.toolCalls,
      }),
      makeMessage({ role: 'tool', content: 'содержимое', toolCallId: 'tu_rt' }),
    ]);

    const body = readBodyAt(fetchMock, 1);
    const messages = body.messages as Array<Record<string, unknown>>;
    const assistant = messages[1]!;
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toEqual([
      { type: 'redacted_thinking', data: 'opaque-rt' },
      { type: 'thinking', thinking: 'ход мысли', signature: 'sig-rt' },
      { type: 'text', text: 'нужно прочитать файл' },
      expect.objectContaining({ type: 'tool_use', id: 'tu_rt' }),
    ]);
    // Пара tool_use → tool_result сохранилась.
    expect(messages[2]).toMatchObject({
      role: 'user',
      content: [expect.objectContaining({ type: 'tool_result', tool_use_id: 'tu_rt' })],
    });
  });
});

describe('Anthropic thinking — несколько блоков reasoning в одном ответе', () => {
  it('non-stream: каждый thinking-блок со своей подписью попадает в reasoningBlocks', async () => {
    const payload = {
      content: [
        { type: 'thinking', thinking: 'первый блок', signature: 'sig-1' },
        { type: 'thinking', thinking: 'второй блок', signature: 'sig-2' },
        { type: 'text', text: 'ответ' },
      ],
      usage: { input_tokens: 1, output_tokens: 2 },
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await thinkingProvider().chat([makeMessage()]);
    expect(response.reasoningBlocks).toEqual([
      { text: 'первый блок', signature: 'sig-1' },
      { text: 'второй блок', signature: 'sig-2' },
    ]);
  });

  it('_formatMessages: reasoningBlocks реплеятся двумя thinking-блоками в исходном порядке', () => {
    const provider = thinkingProvider() as unknown as AnthropicThinkingPrivate;
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: 'ответ',
        reasoning: 'первый блок\n\n---\n\nвторой блок',
        reasoningBlocks: [
          { text: 'первый блок', signature: 'sig-1' },
          { text: 'второй блок', signature: 'sig-2' },
        ],
        reasoningRedacted: ['opaque-multi'],
      }),
    ], true);

    // redacted-элемент в reasoningBlocks идёт отдельным блоком на своей позиции;
    // legacy reasoningRedacted при заполненном reasoningBlocks не дублируется.
    expect(formatted[0]!.content).toEqual([
      { type: 'thinking', thinking: 'первый блок', signature: 'sig-1' },
      { type: 'thinking', thinking: 'второй блок', signature: 'sig-2' },
      { type: 'text', text: 'ответ' },
    ]);
  });

  it('_formatMessages: redacted-элемент reasoningBlocks реплеится redacted_thinking', () => {
    const provider = thinkingProvider() as unknown as AnthropicThinkingPrivate;
    const formatted = provider._formatMessages([
      makeMessage({
        role: 'assistant',
        content: 'ответ',
        reasoningBlocks: [
          { text: '', redactedData: 'opaque-r' },
          { text: 'блок', signature: '' },
        ],
      }),
    ], true);

    expect(formatted[0]!.content).toEqual([
      { type: 'redacted_thinking', data: 'opaque-r' },
      { type: 'thinking', thinking: 'блок', signature: '' },
      { type: 'text', text: 'ответ' },
    ]);
  });

  it('stream: два thinking-блока собираются в reasoningBlocks (разные подписи)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: 'sig-a' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'блок A' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '', signature: 'sig-b' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'блок B' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: 'sig-b-final' } },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'ответ' } },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(thinkingProvider().chatAsync([makeMessage()]));
    const final = chunks.find((c) => c.isFinal)!;
    expect(final.reasoningBlocks).toEqual([
      { text: 'блок A', signature: 'sig-a' },
      { text: 'блок B', signature: 'sig-b-final' },
    ]);
    // Legacy-поле — подпись последнего блока (совместимость).
    expect(final.reasoningSignature).toBe('sig-b-final');
  });
});

/**
 * Причина завершения (`stop_reason`) и reasoning-токены adaptive thinking.
 *
 * Диагноз (test-инстанс): ответ заканчивался «The model response was empty»,
 * хотя провайдер возвращал `stop_reason: max_tokens` и весь `max_tokens` уходил
 * в thinking. Без `stop_reason`/`output_tokens_details.thinking_tokens` такой
 * ход неотличим от «модель ничего не ответила».
 */
describe('AnthropicProvider — stop_reason и reasoning-токены', () => {
  it('stream: message_delta.stop_reason → finishReason финального чанка', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'думал' } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'max_tokens' },
        usage: { output_tokens: 4096, output_tokens_details: { thinking_tokens: 4096 } },
      },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(thinkingProvider().chatAsync([makeMessage()]));
    const final = chunks.find((c) => c.isFinal)!;
    expect(final.content).toBe('');
    expect(final.finishReason).toBe('max_tokens');
    // Весь вывод ушёл в размышления — это видно и в usage.
    expect(final.usage).toMatchObject({ outputTokens: 4096, reasoningTokens: 4096 });
  });

  it.each([
    ['end_turn', 'end_turn'],
    ['tool_use', 'tool_use'],
    ['max_tokens', 'max_tokens'],
    ['stop_sequence', 'stop_sequence'],
    ['some_new_reason', 'unknown'],
  ])('stream: stop_reason %s → finishReason %s', async (raw, expected) => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: raw }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const chunks = await drainThinking(new AnthropicProvider(baseParams).chatAsync([makeMessage()]));
    expect(chunks.find((c) => c.isFinal)!.finishReason).toBe(expected);
  });

  it('stream без stop_reason: finishReason не заполняется', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ])));

    const chunks = await drainThinking(new AnthropicProvider(baseParams).chatAsync([makeMessage()]));
    expect(chunks.find((c) => c.isFinal)!.finishReason).toBeUndefined();
  });

  it('non-stream: stop_reason и thinking_tokens → finishReason и reasoningTokens', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [],
      stop_reason: 'max_tokens',
      usage: {
        input_tokens: 10,
        output_tokens: 4096,
        output_tokens_details: { thinking_tokens: 4000 },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const resp = await new AnthropicProvider(baseParams).chat([makeMessage()]);
    expect(resp.finishReason).toBe('max_tokens');
    expect(resp.usage).toMatchObject({ outputTokens: 4096, reasoningTokens: 4000 });
  });

  it('non-stream без output_tokens_details: reasoningTokens не выставляется (а не 0)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 7 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const resp = await new AnthropicProvider(baseParams).chat([makeMessage()]);
    expect(resp.finishReason).toBe('end_turn');
    expect(resp.usage.reasoningTokens).toBeUndefined();
  });
});

/**
 * `reasoningLevel: 'none'` у модели с **обязательным** reasoning: поле
 * `thinking:{type:'disabled'}` API отвергает (400, code 2013) — модель всё
 * равно думает. Поле не отправляем вовсе; у обычной модели поведение прежнее.
 */
describe('AnthropicProvider — reasoningLevel none × requireReasoning', () => {
  it('requireReasoning: thinking не отправляется', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      reasoningLevel: 'none',
      requiresReasoning: true,
    } as ConstructorParameters<typeof AnthropicProvider>[0]);
    await provider.chat([makeMessage()]);

    const body = readBody(fetchMock);
    expect(body.thinking).toBeUndefined();
  });

  it('без requireReasoning: {type:"disabled"} как раньше', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new AnthropicProvider({
      ...baseParams,
      reasoningLevel: 'none',
    } as ConstructorParameters<typeof AnthropicProvider>[0]);
    await provider.chat([makeMessage()]);

    expect(readBody(fetchMock).thinking).toEqual({ type: 'disabled' });
  });
});

/**
 * Тело ошибки провайдера (HTTP 5xx) — наружу только очищенным.
 *
 * Реальный инцидент: `minimax` (type `anthropic`, baseUrl
 * `https://api.minimax.io/anthropic`) ответил `504` от CDN Akamai с
 * HTML-страницей в теле. Разметка уходила как есть в историю, `last_error`,
 * durable-запись `execution_stopped` (XML-конверт модели) и плашку UI.
 */
describe('AnthropicProvider — санитайз тела ошибки 5xx (HTML от CDN)', () => {
  const akamaiBody = '<HTML><HEAD><TITLE>Error</TITLE></HEAD><BODY>An error occurred while '
    + 'processing your request.<p> Reference #&#32;&#35;98&#46;45911102&#46;1795375072&#46;10e65a86'
    + '</BODY></HTML>';

  function errorResponse(status: number, body: string): Response {
    return new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
  }

  it('non-stream: сообщение не содержит разметки, но сохраняет статус и Reference', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(errorResponse(504, akamaiBody)));

    const provider = new AnthropicProvider(baseParams);
    const error = await provider.chat([makeMessage()]).then(
      () => null,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(Error);
    const message = error!.message;
    expect(message).not.toContain('<HTML');
    expect(message).not.toContain('</');
    expect(message).not.toContain('>');
    expect(message).not.toContain('&#');
    expect(message).toContain('504');
    expect(message).toContain('Reference');
    expect(message).toContain('98.45911102');
  });

  it('stream (chatAsync): та же очистка тела ошибки', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(errorResponse(504, akamaiBody)));

    const provider = new AnthropicProvider(baseParams);
    const error = await drainThinking(provider.chatAsync([makeMessage()])).then(
      () => null,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(Error);
    const message = error!.message;
    expect(message).not.toContain('<HTML');
    expect(message).not.toContain('</');
    expect(message).toContain('504');
    expect(message).toContain('Reference');
  });

  it('400 с HTML-телом: «Bad request: …» тоже очищен', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(errorResponse(400, '<HTML><BODY>invalid tool schema</BODY></HTML>')));

    const provider = new AnthropicProvider(baseParams);
    const error = await provider.chat([makeMessage()]).then(
      () => null,
      (err: unknown) => err as Error,
    );

    expect(error!.message).toBe('Bad request: invalid tool schema');
  });
});
