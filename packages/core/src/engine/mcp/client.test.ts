import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpClient } from './client.js';
import { McpSecretError, type McpSecretSource, type McpSecretValueRequest } from './secret-auth.js';
import { egressFetch } from '../../security/tls.js';
import { resetEgressProxyState, setEgressProxyConfig } from '../../security/proxy-state.js';
import { resolveProxyConfig, type McpServerConfig } from '@itphx/synth-shared';

/** Блок MCP-контента в тестах: текст и нетекстовые блоки (ADR-115). */
type MockContentBlock = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: { uri?: string; mimeType?: string; blob?: string; text?: string };
};

const mockConnect = vi.fn<() => Promise<void>>();
const mockListTools =
  vi.fn<
    () => Promise<{
      tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
    }>
  >();
const mockCallTool =
  vi.fn<
    (params: Record<string, unknown>) => Promise<{ content: MockContentBlock[]; isError: boolean }>
  >();
const mockClose = vi.fn<() => Promise<void>>();
let mockInstructions: string | undefined;

const mockStreamableCtor = vi.fn();

// V2-SDK объединил клиентские подпути в один пакет `@modelcontextprotocol/client`:
// `Client` и `StreamableHTTPClientTransport` мокаются **одним** `vi.mock`
// (два мока одного модуля затирали бы друг друга).
vi.mock('@modelcontextprotocol/client', () => ({
  Client: class {
    connect = mockConnect;
    listTools = mockListTools;
    callTool = mockCallTool;
    close = mockClose;
    getInstructions() {
      return mockInstructions;
    }
  },
  StreamableHTTPClientTransport: class {
    constructor(...args: unknown[]) {
      mockStreamableCtor(...args);
    }
  },
}));

const mockStdioCtor = vi.fn();
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class {
    constructor(...args: unknown[]) {
      mockStdioCtor(...args);
    }
  },
}));

function makeStdioConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    type: 'stdio',
    command: 'node',
    args: ['server.js'],
    env: { NODE_ENV: 'test' },
    ...overrides,
  };
}

function makeSseConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    type: 'sse',
    url: 'http://localhost:8080/mcp',
    ...overrides,
  };
}

describe('McpClient (stdio)', () => {
  let client: McpClient;
  let config: McpServerConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    config = makeStdioConfig();
    client = new McpClient('test-stdio', config);
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({
      tools: [
        { name: 'search', description: 'Search the web', inputSchema: { type: 'object' } },
        { name: 'fetch', description: 'Fetch a URL', inputSchema: { type: 'object' } },
      ],
    });
    mockCallTool.mockResolvedValue({
      content: [{ type: 'text', text: 'search result' }],
      isError: false,
    });
    mockClose.mockResolvedValue(undefined);
    mockInstructions = 'Инструкции тестового сервера';
  });

  afterEach(async () => {
    if (client.isConnected) {
      await client.disconnect();
    }
  });

  it('имя клиента доступно через getter', () => {
    expect(client.name).toBe('test-stdio');
  });

  it('isConnected = false до connect', () => {
    expect(client.isConnected).toBe(false);
  });

  it('tools = [] до connect', () => {
    expect(client.tools).toEqual([]);
  });

  it('connect загружает инструменты', async () => {
    await client.connect();
    expect(client.isConnected).toBe(true);
    expect(client.tools).toHaveLength(2);
    expect(client.tools[0]!.name).toBe('search');
    expect(client.tools[1]!.name).toBe('fetch');
  });

  it('ADR-071 §2.2: connect сохраняет instructions', async () => {
    expect(client.instructions).toBeUndefined();

    await client.connect();
    expect(client.instructions).toBe('Инструкции тестового сервера');

    await client.disconnect();
    expect(client.instructions).toBeUndefined();
  });

  it('повторный connect не переподключается', async () => {
    await client.connect();
    await client.connect();
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockListTools).toHaveBeenCalledTimes(1);
  });

  it('disconnect очищает инструменты', async () => {
    await client.connect();
    await client.disconnect();
    expect(client.isConnected).toBe(false);
    expect(client.tools).toEqual([]);
  });

  it('обрыв транспорта (onclose): isConnected = false и уведомление onTransportClose', async () => {
    const onTransportClose = vi.fn();
    const closing = new McpClient('test-close', config, { onTransportClose });
    await closing.connect();
    expect(closing.isConnected).toBe(true);

    // SDK вызывает `client.onclose`, когда транспорт закрылся сам (умер процесс и т.п.).
    const inner = (closing as unknown as { _client: { onclose?: () => void } | null })._client;
    inner?.onclose?.();

    expect(closing.isConnected).toBe(false);
    expect(onTransportClose).toHaveBeenCalledTimes(1);
  });

  it('наш disconnect() не считается обрывом (onTransportClose не вызывается)', async () => {
    const onTransportClose = vi.fn();
    const closing = new McpClient('test-close', config, { onTransportClose });
    await closing.connect();
    const inner = (closing as unknown as { _client: { onclose?: () => void } | null })._client;
    // Настоящий Protocol зовёт onclose и при нашем client.close() — эмулируем это.
    mockClose.mockImplementationOnce(async () => {
      inner?.onclose?.();
    });
    await closing.disconnect();
    expect(onTransportClose).not.toHaveBeenCalled();
    expect(closing.isConnected).toBe(false);
  });

  it('callTool возвращает результат', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Hello from tool' }],
      isError: false,
    });

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(false);
    expect(result.content).toBe('Hello from tool');
  });

  it('callTool передаёт _meta в tools/call, если meta задан', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    await client.callTool('search', { q: 'test' }, { 'synth/session_id': 'sess-42' });

    expect(mockCallTool).toHaveBeenCalledWith({
      name: 'search',
      arguments: { q: 'test' },
      _meta: { 'synth/session_id': 'sess-42' },
    });
  });

  it('callTool без meta не передаёт _meta (поведение без сессии не меняется)', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    await client.callTool('search', { q: 'test' });

    expect(mockCallTool).toHaveBeenCalledWith({ name: 'search', arguments: { q: 'test' } });
    expect(mockCallTool.mock.calls[0]![0]).not.toHaveProperty('_meta');
  });

  it('callTool без подключения возвращает ошибку', async () => {
    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('не подключён');
  });

  it('callTool обрабатывает ошибку инструмента', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Tool error message' }],
      isError: true,
    });

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(result.content).toBe('Tool error message');
  });

  it('истёкшая MCP-сессия: reconnect и один повтор вызова', async () => {
    await client.connect();
    mockCallTool
      .mockRejectedValueOnce(
        new Error('Streamable HTTP error: Error POSTing to endpoint: Session not found'),
      )
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: 'ok after reconnect' }],
        isError: false,
      });

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(false);
    expect(result.content).toBe('ok after reconnect');
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(mockListTools).toHaveBeenCalledTimes(2);
  });

  it('параллельные вызовы делят один reconnect-цикл', async () => {
    await client.connect();
    mockCallTool
      .mockRejectedValueOnce(new Error('Session not found'))
      .mockRejectedValueOnce(new Error('Session not found'))
      .mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], isError: false });

    const [first, second] = await Promise.all([
      client.callTool('search', { q: 'one' }),
      client.callTool('search', { q: 'two' }),
    ]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('обычная ошибка вызова не запускает reconnect', async () => {
    await client.connect();
    mockCallTool.mockRejectedValueOnce(new Error('boom'));

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('boom');
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it('повторная expiry после reconnect — ошибка без бесконечности', async () => {
    await client.connect();
    mockCallTool
      .mockRejectedValueOnce(new Error('Session not found'))
      .mockRejectedValueOnce(new Error('Session not found'));

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it('tool-level isError с текстом Session not found не запускает reconnect', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Session not found' }],
      isError: true,
    });

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(result.content).toBe('Session not found');
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it('сбой reconnect возвращает reconnect failed, не бросает', async () => {
    mockConnect
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('connection refused'));
    await client.connect();
    mockCallTool.mockRejectedValueOnce(new Error('Session not found'));

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('reconnect failed');
    expect(result.content).toContain('connection refused');
  });

  it('callTool обрабатывает пустой результат', async () => {
    await client.connect();
    mockCallTool.mockResolvedValueOnce({
      content: [],
      isError: false,
    });

    const result = await client.callTool('search', { q: 'test' });
    expect(result.isError).toBe(false);
    expect(result.content).toContain('пустой результат');
  });

  it('connect обрабатывает пустой список инструментов', async () => {
    mockListTools.mockResolvedValueOnce({ tools: [] });
    await client.connect();
    expect(client.tools).toEqual([]);
    expect(client.isConnected).toBe(true);
  });

  it('ADR-099 D1: прокси-переменные доезжают в env дочернего stdio-процесса', async () => {
    setEgressProxyConfig(
      resolveProxyConfig(
        {
          proxy: {
            url: 'http://proxy.corp:3128',
            httpsProxy: 'http://https.corp:3128',
            noProxy: ['localhost', '.corp.example'],
            fromEnv: false,
          },
        },
        {},
      ),
    );

    await client.connect();
    const options = mockStdioCtor.mock.calls[0]![0] as { env?: Record<string, string> };
    expect(options.env).toMatchObject({
      NODE_ENV: 'test',
      HTTP_PROXY: 'http://proxy.corp:3128',
      HTTPS_PROXY: 'http://https.corp:3128',
      ALL_PROXY: 'http://proxy.corp:3128',
      NO_PROXY: 'localhost,.corp.example',
    });
    await client.disconnect();
    resetEgressProxyState();
  });

  it('ADR-099 D1: без прокси в env нет прокси-переменных (поведение не меняется)', async () => {
    setEgressProxyConfig(resolveProxyConfig({ proxy: { enabled: false } }, {}));
    await client.connect();
    const options = mockStdioCtor.mock.calls[0]![0] as { env?: Record<string, string> };
    expect(options.env).toEqual({ NODE_ENV: 'test' });
    await client.disconnect();
    resetEgressProxyState();
  });
});

describe('McpClient (sse)', () => {
  let client: McpClient;
  let config: McpServerConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    config = makeSseConfig();
    client = new McpClient('test-sse', config);
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({
      tools: [{ name: 'web_search', description: 'Search', inputSchema: { type: 'object' } }],
    });
    mockClose.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (client.isConnected) {
      await client.disconnect();
    }
  });

  it('connect работает для SSE', async () => {
    await client.connect();
    expect(client.isConnected).toBe(true);
    expect(client.tools).toHaveLength(1);
    expect(client.tools[0]!.name).toBe('web_search');
  });

  it('disconnect очищает состояние для SSE', async () => {
    await client.connect();
    await client.disconnect();
    expect(client.isConnected).toBe(false);
    expect(client.tools).toEqual([]);
  });

  it('ADR-090: headers конфига прокидываются в транспорт (requestInit.headers)', async () => {
    const headers = { Authorization: 'Bearer tok', 'X-Tenant': 'tg-dev' };
    const withHeaders = new McpClient('hdr', makeSseConfig({ headers }));
    await withHeaders.connect();
    await withHeaders.disconnect();

    expect(mockStreamableCtor).toHaveBeenCalledTimes(1);
    const [url, options] = mockStreamableCtor.mock.calls[0]!;
    expect(url).toBeInstanceOf(URL);
    // ADR-099: транспорт всегда получает `fetch` с единым доверием TLS/CA.
    expect(options).toEqual({ fetch: egressFetch, requestInit: { headers } });
  });

  it('без headers requestInit не передаётся, но fetch доверия TLS остаётся (ADR-099)', async () => {
    const noHeaders = new McpClient('nohdr', makeSseConfig());
    await noHeaders.connect();
    await noHeaders.disconnect();

    expect(mockStreamableCtor).toHaveBeenCalledTimes(1);
    expect(mockStreamableCtor.mock.calls[0]![1]).toEqual({ fetch: egressFetch });
  });
});

describe('McpClient (пограничные случаи)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClose.mockResolvedValue(undefined);
  });

  it('connect с ошибкой SDK оставляет isConnected = false', async () => {
    mockConnect.mockRejectedValueOnce(new Error('Connection refused'));
    const client = new McpClient('failing', makeStdioConfig());
    await expect(client.connect()).rejects.toThrow('Connection refused');
    expect(client.isConnected).toBe(false);
    expect(client.tools).toEqual([]);
  });

  it('connect с ошибкой listTools подключается с пустым списком инструментов', async () => {
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockRejectedValueOnce(new Error('Tool listing failed'));
    const client = new McpClient('failing-tools', makeStdioConfig());
    await client.connect();
    expect(client.isConnected).toBe(true);
    expect(client.tools).toEqual([]);
  });

  it('disconnect без подключения не падает', async () => {
    const client = new McpClient('no-connect', makeStdioConfig());
    await expect(client.disconnect()).resolves.not.toThrow();
  });

  it('connect без command для stdio выбрасывает ошибку', async () => {
    const client = new McpClient('no-cmd', {
      type: 'stdio',
      command: undefined,
    } as McpServerConfig);
    await expect(client.connect()).rejects.toThrow('не указана команда');
  });

  it('connect без url для SSE выбрасывает ошибку', async () => {
    const client = new McpClient('no-url', {
      type: 'sse',
      url: undefined,
    } as McpServerConfig);
    await expect(client.connect()).rejects.toThrow('не указан URL');
  });
});

describe('McpClient: вложения MCP-результата (ADR-115)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const PNG_B64 = PNG.toString('base64');

  let client: McpClient;

  /** Клиент с подключением (лимиты — по умолчанию или из теста). */
  async function connectClient(
    opts: { attachmentLimits?: { maxBytesPerFile?: number; maxTotalBytes?: number } } = {},
  ): Promise<McpClient> {
    const created = new McpClient('attachments', makeStdioConfig(), {
      ...(opts.attachmentLimits ? { attachmentLimits: opts.attachmentLimits } : {}),
    });
    await created.connect();
    return created;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockClose.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({ tools: [] });
  });

  afterEach(async () => {
    if (client?.isConnected) await client.disconnect();
  });

  it('текст + image: текст в content, картинка во вложениях', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [
        { type: 'text', text: 'снимок готов' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
      ],
      isError: false,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.isError).toBe(false);
    expect(result.content).toBe('снимок готов');
    expect(result.attachments).toEqual([{ mime: 'image/png', base64: PNG_B64 }]);
  });

  it('только image: content — заглушка «N вложений (текста нет)»', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }],
      isError: false,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.content).toBe('Инструмент вернул 1 вложений (текста нет)');
    expect(result.attachments).toHaveLength(1);
  });

  it('audio-блок тоже становится вложением', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'audio', data: PNG_B64, mimeType: 'audio/wav' }],
      isError: false,
    });

    const result = await client.callTool('record', {});

    expect(result.attachments).toEqual([{ mime: 'audio/wav', base64: PNG_B64 }]);
  });

  it('isError: вложения не собираются (в контекст не тащим мусор сбоя)', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [
        { type: 'text', text: 'упало' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
      ],
      isError: true,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.isError).toBe(true);
    expect(result.content).toBe('упало');
    expect(result.attachments).toBeUndefined();
  });

  it('битый base64 пропускается (без падения вызова)', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [{ type: 'image', data: 'не-base64-%%%', mimeType: 'image/png' }],
      isError: false,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.isError).toBe(false);
    expect(result.attachments).toBeUndefined();
    expect(result.content).toBe('Инструмент выполнен (пустой результат)');
  });

  it('превышение предела на файл — блок пропускается', async () => {
    client = await connectClient({ attachmentLimits: { maxBytesPerFile: 4 } });
    mockCallTool.mockResolvedValueOnce({
      content: [
        { type: 'text', text: 'слишком большой' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
      ],
      isError: false,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.attachments).toBeUndefined();
    expect(result.content).toBe('слишком большой');
  });

  it('превышение суммарного предела — лишние блоки пропускаются', async () => {
    client = await connectClient({ attachmentLimits: { maxTotalBytes: PNG.length + 1 } });
    mockCallTool.mockResolvedValueOnce({
      content: [
        { type: 'text', text: 'два кадра' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
        { type: 'image', data: PNG_B64, mimeType: 'image/png' },
      ],
      isError: false,
    });

    const result = await client.callTool('screenshot', {});

    expect(result.attachments).toHaveLength(1);
  });

  it('resource с blob — вложение с именем из uri', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/dir/photo.png', mimeType: 'image/png', blob: PNG_B64 },
        },
      ],
      isError: false,
    });

    const result = await client.callTool('read_resource', {});

    expect(result.attachments).toEqual([{ mime: 'image/png', base64: PNG_B64, name: 'photo.png' }]);
    expect(result.content).toBe('Инструмент вернул 1 вложений (текста нет)');
  });

  it('resource с text — это текст, а не вложение', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/readme.md', mimeType: 'text/markdown', text: '# readme' },
        },
      ],
      isError: false,
    });

    const result = await client.callTool('read_resource', {});

    expect(result.content).toBe('# readme');
    expect(result.attachments).toBeUndefined();
  });

  it('текст + resource.text склеиваются (поведение прежнее)', async () => {
    client = await connectClient();
    mockCallTool.mockResolvedValueOnce({
      content: [
        { type: 'text', text: 'первая' },
        { type: 'resource', resource: { uri: 'file:///tmp/a.txt', text: 'вторая' } },
      ],
      isError: false,
    });

    const result = await client.callTool('read_resource', {});

    expect(result.content).toBe('первая\nвторая');
  });
});

/**
 * PROP-145 (шаг 2a): коннектор с `auth.kind='secret'` авторизуется секретом
 * vault.
 *
 * Инварианты:
 * - значение секрета подставляется в **рантайм**-конфиг транспорта
 *   (`requestInit.headers`), а не в запись реестра/конфиг клиента;
 * - конфиг клиента не мутируется и значения не содержит;
 * - источник секрета получает ссылку, скоуп записи и имя сервера;
 * - ветка `auth.kind='credential'` (ADR-105) не сломана.
 */
describe('McpClient: PROP-145 секрет vault в транспорте', () => {
  const SECRET_VALUE = 'test-token-123';

  /**
   * Источник секрета-заглушка: отдаёт готовый заголовок и значение для `env`
   * (PROP-145 шаг 3a — у источника две формы подстановки).
   */
  function makeSource(
    headers: Record<string, string> = { Authorization: `Bearer ${SECRET_VALUE}` },
    value: string = SECRET_VALUE,
  ): McpSecretSource {
    return {
      resolveHeaders: vi.fn(async () => headers),
      // ADR-153: источник отдаёт **карту** «имя переменной → значение».
      resolveValue: vi.fn(async (request: McpSecretValueRequest) => ({
        [request.envKey]: value,
      })),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({ tools: [] });
    mockClose.mockResolvedValue(undefined);
  });

  /** Параметры транспорта, переданные SDK. */
  function transportOptions(): {
    fetch?: unknown;
    requestInit?: { headers?: Record<string, string> };
  } {
    return mockStreamableCtor.mock.calls[0]![1] as {
      fetch?: unknown;
      requestInit?: { headers?: Record<string, string> };
    };
  }

  it('заголовок секрета попадает в транспорт, значения нет в конфиге клиента', async () => {
    const config = makeSseConfig({ auth: { kind: 'secret', secretId: 'sec_1' } });
    const snapshot = structuredClone(config);
    const source = makeSource();
    const client = new McpClient('secret-srv', config, { secretSource: source });

    await client.connect();
    await client.disconnect();

    expect(transportOptions().requestInit).toEqual({
      headers: { Authorization: `Bearer ${SECRET_VALUE}` },
    });
    // Конфиг (то, что лежит в реестре) не изменился: там только ссылка.
    expect(config).toEqual(snapshot);
    expect(config.auth).toEqual({ kind: 'secret', secretId: 'sec_1' });
    expect(JSON.stringify(config)).not.toContain(SECRET_VALUE);
  });

  it('источник получает ссылку, скоуп записи и имя сервера', async () => {
    const source = makeSource();
    const client = new McpClient(
      'secret-srv',
      makeSseConfig({
        auth: { kind: 'secret', secretId: ' sec_1 ', scope: 'project', projectId: 'p1' },
      }),
      { secretSource: source, recordScope: { scope: 'project', projectId: 'p1' } },
    );

    await client.connect();
    await client.disconnect();

    expect(source.resolveHeaders).toHaveBeenCalledWith({
      secretId: 'sec_1',
      ref: { scope: 'project', projectId: 'p1' },
      consumer: { scope: 'project', projectId: 'p1' },
      serverName: 'secret-srv',
    });
  });

  it('скоуп записи по умолчанию — instance (коннектор вне реестра)', async () => {
    const source = makeSource();
    const client = new McpClient(
      'secret-srv',
      makeSseConfig({ auth: { kind: 'secret', secretId: 'sec_1' } }),
      {
        secretSource: source,
      },
    );

    await client.connect();
    await client.disconnect();

    expect(source.resolveHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: { scope: 'instance', projectId: null } }),
    );
  });

  it('заголовок секрета дополняет статические headers и перекрывает одноимённый', async () => {
    const config = makeSseConfig({
      headers: { 'X-Tenant': 'tg-dev', Authorization: 'Bearer stale' },
      auth: { kind: 'secret', secretId: 'sec_1' },
    });
    const source = makeSource();
    const client = new McpClient('secret-srv', config, { secretSource: source });

    await client.connect();
    await client.disconnect();

    expect(transportOptions().requestInit?.headers).toEqual({
      'X-Tenant': 'tg-dev',
      Authorization: `Bearer ${SECRET_VALUE}`,
    });
  });

  it('без источника секретов коннектор не подключается (явная ошибка, без значения)', async () => {
    const client = new McpClient(
      'secret-srv',
      makeSseConfig({ auth: { kind: 'secret', secretId: 'sec_1' } }),
    );

    await expect(client.connect()).rejects.toThrow(
      /секрет "sec_1" задан, но источник секретов недоступен/,
    );
    expect(client.isConnected).toBe(false);
    // Транспорт даже не создавался: подключение не начиналось без авторизации.
    expect(mockStreamableCtor).not.toHaveBeenCalled();
  });

  it('пустой secretId → ошибка конфигурации', async () => {
    const client = new McpClient(
      'secret-srv',
      makeSseConfig({ auth: { kind: 'secret', secretId: '   ' } }),
      { secretSource: makeSource() },
    );

    await expect(client.connect()).rejects.toThrow('не указан secretId');
    expect(mockStreamableCtor).not.toHaveBeenCalled();
  });

  it('отказ источника (скоуп/вид) прокидывается как ошибка подключения', async () => {
    const deny = async (): Promise<never> => {
      throw new McpSecretError(
        'scope_mismatch',
        'Секрет «sec_1» принадлежит проекту, а запись реестра MCP — инстансная',
      );
    };
    const source: McpSecretSource = { resolveHeaders: vi.fn(deny), resolveValue: vi.fn(deny) };
    const client = new McpClient(
      'secret-srv',
      makeSseConfig({ auth: { kind: 'secret', secretId: 'sec_1' } }),
      {
        secretSource: source,
      },
    );

    await expect(client.connect()).rejects.toThrow(/принадлежит проекту/);
    expect(client.isConnected).toBe(false);
    expect(mockStreamableCtor).not.toHaveBeenCalled();
  });

  it('ADR-105: ветка credential не сломана — без источника токена явная ошибка', async () => {
    const client = new McpClient(
      'cred-srv',
      makeSseConfig({ auth: { kind: 'credential', credentialId: 'extc_1' } }),
    );

    await expect(client.connect()).rejects.toThrow(
      /доступ "extc_1" задан, но источник токена недоступен/,
    );
  });

  it('ADR-105: ветка credential по-прежнему подставляет токен через fetch, а не заголовком', async () => {
    const credentialSource = {
      getAccessToken: async () => 'cred-token-abc',
      refreshAccessToken: async () => 'cred-token-def',
    };
    const client = new McpClient(
      'cred-srv',
      makeSseConfig({ auth: { kind: 'credential', credentialId: 'extc_1' } }),
      { credentialSource },
    );

    await client.connect();
    await client.disconnect();

    const options = transportOptions();
    // Токен доступа идёт через обёрнутый `fetch` (обновление при 401), а не
    // статическим заголовком — и уж точно не заголовком секрета vault.
    expect(options.fetch).not.toBe(egressFetch);
    expect(options.requestInit).toBeUndefined();
    expect(JSON.stringify(options)).not.toContain('cred-token-abc');
  });
});

/**
 * PROP-145 (шаг 3a): `config.envSecrets` — переменные окружения stdio-сервера,
 * значение которых лежит в vault.
 *
 * Инварианты:
 * - значения подставляются в **рантайм**-`env` транспорта, документ реестра
 *   (`config.env`/`config.envSecrets`) не мутируется и значения не содержит;
 * - источник получает ссылку, скоуп записи, имя сервера и **имя** переменной;
 * - при совпадении ключа побеждает vault (совпадение запрещено схемой —
 *   `MCP_ENV_SECRET_DUPLICATE`, но клиент обязан пережить данные старого реестра);
 * - отказ источника — fail-closed: подключение падает, транспорт не создаётся;
 * - значения не попадают в тексты ошибок.
 */
describe('McpClient: PROP-145 envSecrets (env из vault)', () => {
  const ENV_VALUE = 'vault-token-9876';

  /** Параметры, переданные в `StdioClientTransport` (SDK). */
  function stdioOptions(): { env?: Record<string, string> } {
    return mockStdioCtor.mock.calls[0]![0] as { env?: Record<string, string> };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({ tools: [] });
    mockClose.mockResolvedValue(undefined);
  });

  it('значение из vault попадает в env транспорта, config.env не изменён', async () => {
    const config = makeStdioConfig({
      env: { NODE_ENV: 'test' },
      envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
    });
    const snapshot = structuredClone(config);
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ GITEA_TOKEN: ENV_VALUE })),
    };
    const client = new McpClient('env-srv', config, { secretSource: source });

    await client.connect();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({ NODE_ENV: 'test', GITEA_TOKEN: ENV_VALUE });
    // Реестр (то, что лежит в документе) не изменился: там только ссылка.
    expect(config).toEqual(snapshot);
    expect(JSON.stringify(config)).not.toContain(ENV_VALUE);
  });

  it('источник получает ссылку, скоуп записи, имя сервера и имя переменной', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ GITEA_TOKEN: ENV_VALUE })),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        envSecrets: { GITEA_TOKEN: { secretId: ' sec_1 ', scope: 'project', projectId: 'p1' } },
      }),
      { secretSource: source, recordScope: { scope: 'project', projectId: 'p1' } },
    );

    await client.connect();
    await client.disconnect();

    expect(source.resolveValue).toHaveBeenCalledWith({
      secretId: 'sec_1',
      ref: { scope: 'project', projectId: 'p1' },
      consumer: { scope: 'project', projectId: 'p1' },
      serverName: 'env-srv',
      envKey: 'GITEA_TOKEN',
    });
  });

  it('скоуп записи по умолчанию — instance; у каждого ключа своё значение', async () => {
    const values: Record<string, string> = { A_TOKEN: 'value-a', B_TOKEN: 'value-b' };
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async (req: McpSecretValueRequest) => ({
        [req.envKey]: values[req.envKey]!,
      })),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        envSecrets: { A_TOKEN: { secretId: 'sec_a' }, B_TOKEN: { secretId: 'sec_b' } },
      }),
      { secretSource: source },
    );

    await client.connect();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({
      NODE_ENV: 'test',
      A_TOKEN: 'value-a',
      B_TOKEN: 'value-b',
    });
    for (const call of vi.mocked(source.resolveValue).mock.calls) {
      expect(call[0].consumer).toEqual({ scope: 'instance', projectId: null });
    }
  });

  it('env и envSecrets вместе: оба доезжают, явное env сервера не перекрывается секретом', async () => {
    // Совпадение ключа схема не пропускает (`MCP_ENV_SECRET_DUPLICATE`), но
    // запись могла прийти из старого реестра/импорта — клиент не падает.
    // ADR-153: приоритет у **явного** значения сервера, а не у секрета.
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ GITEA_TOKEN: ENV_VALUE })),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        env: { NODE_ENV: 'test', GITEA_TOKEN: 'plain-stale' },
        envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
      }),
      { secretSource: source },
    );

    await client.connect();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({ NODE_ENV: 'test', GITEA_TOKEN: 'plain-stale' });
  });

  it('без envSecrets источник не вызывается (поведение прежнее)', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ GITEA_TOKEN: ENV_VALUE })),
    };
    const client = new McpClient('env-srv', makeStdioConfig(), { secretSource: source });

    await client.connect();
    await client.disconnect();

    expect(source.resolveValue).not.toHaveBeenCalled();
    expect(source.resolveHeaders).not.toHaveBeenCalled();
  });

  it('без источника секретов подключение падает (fail-closed, транспорт не создан)', async () => {
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({ envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } } }),
    );

    await expect(client.connect()).rejects.toThrow(
      /envSecrets задан, но источник секретов недоступен/,
    );
    expect(client.isConnected).toBe(false);
    expect(mockStdioCtor).not.toHaveBeenCalled();
  });

  it('отказ источника → fail-closed, значение не в тексте ошибки', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => {
        throw new McpSecretError('not_found', 'Секрет «sec_1» не найден (instance)');
      }),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({ envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } } }),
      { secretSource: source },
    );

    const error = await client.connect().then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toContain('sec_1');
    expect(error?.message).not.toContain(ENV_VALUE);
    expect(client.isConnected).toBe(false);
    // Переменная не подставилась «наполовину»: подключение не начиналось.
    expect(mockStdioCtor).not.toHaveBeenCalled();
  });

  // --- ADR-153 (волна C): `kv`-секрет — все ключи становятся переменными ---

  it('kv-секрет: все ключи материала попадают в env транспорта', async () => {
    const config = makeStdioConfig({
      env: { NODE_ENV: 'test' },
      envSecrets: { CORP_ENV: { secretId: 'sec_kv' } },
    });
    const snapshot = structuredClone(config);
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ API_URL: 'https://api.example', API_TOKEN: 'kv-value' })),
    };
    const client = new McpClient('env-srv', config, { secretSource: source });

    await client.connect();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({
      NODE_ENV: 'test',
      API_URL: 'https://api.example',
      API_TOKEN: 'kv-value',
    });
    // Ключ ссылки (`CORP_ENV`) сам переменной не становится, значения в
    // документе реестра нет.
    expect(stdioOptions().env).not.toHaveProperty('CORP_ENV');
    expect(config).toEqual(snapshot);
    expect(JSON.stringify(config)).not.toContain('kv-value');
  });

  it('kv: явное значение env сервера не перекрывается ключом секрета', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({ API_URL: 'from-vault', OTHER: 'from-vault' })),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        env: { NODE_ENV: 'test', API_URL: 'explicit' },
        envSecrets: { CORP_ENV: { secretId: 'sec_kv' } },
      }),
      { secretSource: source },
    );

    await client.connect();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({
      NODE_ENV: 'test',
      API_URL: 'explicit',
      OTHER: 'from-vault',
    });
  });

  it('пустой kv ({}) — ноль переменных, подключение не падает', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async () => ({})),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        env: { NODE_ENV: 'test' },
        envSecrets: { EMPTY_BUNDLE: { secretId: 'sec_kv' } },
      }),
      { secretSource: source },
    );

    await expect(client.connect()).resolves.toBeUndefined();
    await client.disconnect();

    expect(stdioOptions().env).toMatchObject({ NODE_ENV: 'test' });
    expect(stdioOptions().env).not.toHaveProperty('EMPTY_BUNDLE');
    expect(client.isConnected).toBe(false);
  });

  it('два секрета на одну переменную — MCP_SECRET_ENV_CONFLICT, значений в тексте нет', async () => {
    const source: McpSecretSource = {
      resolveHeaders: vi.fn(async () => ({})),
      resolveValue: vi.fn(async (req: McpSecretValueRequest) =>
        req.secretId === 'sec_a' ? { SHARED: 'value-a' } : { SHARED: 'value-b' },
      ),
    };
    const client = new McpClient(
      'env-srv',
      makeStdioConfig({
        envSecrets: { A_BUNDLE: { secretId: 'sec_a' }, B_BUNDLE: { secretId: 'sec_b' } },
      }),
      { secretSource: source },
    );

    const error = await client.connect().then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toContain('MCP_SECRET_ENV_CONFLICT');
    // Видно, какая переменная и какие записи столкнулись; значений нет.
    expect(error?.message).toContain('SHARED');
    expect(error?.message).toContain('sec_a');
    expect(error?.message).toContain('sec_b');
    expect(error?.message).not.toContain('value-a');
    expect(error?.message).not.toContain('value-b');
    expect(client.isConnected).toBe(false);
    // Подключение не начиналось: неполный env не уходит серверу.
    expect(mockStdioCtor).not.toHaveBeenCalled();
  });
});
