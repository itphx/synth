/**
 * Интеграционные юнит-тесты GatewayProvider (ADR-036) — декоратор над BaseProvider.
 * Мок BaseProvider со статическими capture-перехватчиками (паттерн
 * security/integration.test.ts — MockIPIProvider).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LLMGatewayConfig, LLMChunk, LLMResponse, ObfuscationSecretRef } from '@itphx/synth-shared';

import { BaseProvider, resolveSystemPromptText, type ChatOptions, type LLMMessage, type CancellationToken } from '../../providers/base.js';
import { ProviderError, RateLimitError } from '../../providers/exceptions.js';
import { AuditLogger, GatewayProvider, RateLimiter } from './index.js';
import { deobfuscateSecrets } from './obfuscator.js';
import type { SessionSecretValues } from './secret-values-cache.js';
import type { LlmCallInfo } from '../../metrics/collectors/llm.js';

const SK_KEY = 'sk-abcdefghijklmnopqrst';

/** Мок-провайдер: фиксирует вход, возвращает настраиваемый контент. */
class MockCaptureProvider extends BaseProvider {
  static calls = 0;
  static capturedMessages: LLMMessage[] | null = null;
  static capturedSystemPrompt: string | null = null;
  static capturedTools: Record<string, unknown>[] | null = null;
  /** Опции chat-вызова (6-й аргумент `chatAsync`) — проверка проброса. */
  static capturedOptions: ChatOptions | null = null;
  /** Температура экземпляра, на котором реально шёл вызов. */
  static capturedTemperature: number | undefined;
  /** Sampling экземпляра, на котором реально шёл вызов. */
  static capturedTopP: number | undefined;
  static capturedTopK: number | undefined;
  static responseContent = 'ok';
  /** ADR-094: имитация ошибки inner-провайдера. */
  static chatError: Error | null = null;
  /** ADR-084: decision-путь. */
  static decideCalls = 0;
  static capturedState: unknown = null;

  async chat(
    messages: LLMMessage[],
    systemPrompt?: string,
    tools?: Record<string, unknown>[],
    _stream?: boolean,
    _debugCollector?: unknown,
  ): Promise<LLMResponse> {
    MockCaptureProvider.calls++;
    MockCaptureProvider.capturedMessages = messages;
    MockCaptureProvider.capturedSystemPrompt = resolveSystemPromptText(systemPrompt) ?? null;
    MockCaptureProvider.capturedTools = tools ?? null;
    MockCaptureProvider.capturedTemperature = this.temperature;
    MockCaptureProvider.capturedTopP = this.topP;
    MockCaptureProvider.capturedTopK = this.topK;
    if (MockCaptureProvider.chatError) throw MockCaptureProvider.chatError;
    return {
      content: MockCaptureProvider.responseContent,
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(
    messages: LLMMessage[],
    systemPrompt?: string,
    tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: CancellationToken,
    options?: ChatOptions,
  ): AsyncGenerator<LLMChunk> {
    MockCaptureProvider.calls++;
    MockCaptureProvider.capturedMessages = messages;
    MockCaptureProvider.capturedSystemPrompt = resolveSystemPromptText(systemPrompt) ?? null;
    MockCaptureProvider.capturedTools = tools ?? null;
    MockCaptureProvider.capturedOptions = options ?? null;
    MockCaptureProvider.capturedTemperature = this.temperature;
    MockCaptureProvider.capturedTopP = this.topP;
    MockCaptureProvider.capturedTopK = this.topK;
    yield {
      content: MockCaptureProvider.responseContent,
      isFinal: true,
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  getProviderName(): string {
    return 'mockgw2';
  }

  /** ADR-084: decision-путь — фиксируем state, отдаём типизированный ответ. */
  async decide(state: unknown): Promise<import('@itphx/synth-shared').DecisionResponse> {
    MockCaptureProvider.decideCalls++;
    MockCaptureProvider.capturedState = state;
    return {
      model: this.model,
      answers: { q1: { type: 'noul', noul: 1 } },
      usage: { input_tokens: 3, output_tokens: 1 },
    };
  }
}

function makeConfig(overrides: Partial<LLMGatewayConfig> = {}): LLMGatewayConfig {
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

/**
 * Полное вычитывание async-генератора: тело `chatAsync` исполняется только
 * при итерации, поэтому «пустой» цикл — часть проверки (без `no-unused-vars`).
 */
async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const chunk of stream) void chunk;
}

describe('GatewayProvider (ADR-036)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-gwprov-'));
    MockCaptureProvider.calls = 0;
    MockCaptureProvider.capturedMessages = null;
    MockCaptureProvider.capturedSystemPrompt = null;
    MockCaptureProvider.capturedTools = null;
    MockCaptureProvider.capturedOptions = null;
    MockCaptureProvider.capturedTemperature = undefined;
    MockCaptureProvider.capturedTopP = undefined;
    MockCaptureProvider.capturedTopK = undefined;
    MockCaptureProvider.responseContent = 'ok';
    MockCaptureProvider.chatError = null;
    MockCaptureProvider.decideCalls = 0;
    MockCaptureProvider.capturedState = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeGateway(opts: {
    config?: Partial<LLMGatewayConfig>;
    rateLimiter?: RateLimiter;
    initialMap?: Record<string, string>;
    /** PROP-145 шаг 4a: уже известные ссылки обфускации сессии. */
    initialRefs?: Record<string, ObfuscationSecretRef>;
    /** PROP-145 шаг 4a: значения доступных сессии секретов vault. */
    getKnownSecrets?: () => Promise<SessionSecretValues>;
    /** PROP-145 фаза 4b: авто-захват задетектированных значений в vault. */
    captureDetectedSecrets?: (
      values: readonly string[],
    ) => Promise<ReadonlyMap<string, ObfuscationSecretRef> | null>;
    payloadLogPath?: string;
    onCall?: (info: LlmCallInfo) => void;
  } = {}) {
    const inner = new MockCaptureProvider({ url: 'http://mock', apiKey: 'k', model: 'm' });
    const audit = new AuditLogger(join(tmpDir, 'audit.jsonl'));
    const auditSpy = vi.spyOn(audit, 'append');
    let map = opts.initialMap ?? {};
    let refs = opts.initialRefs ?? {};
    /** Снимки `saveMap`: сколько раз писали и что именно (значения там быть не должно). */
    const saves: Array<{ map: Record<string, string>; refs?: Record<string, ObfuscationSecretRef> }> = [];
    const rateLimiter = opts.rateLimiter ?? new RateLimiter(100, 100);
    const gw = new GatewayProvider(inner, makeConfig(opts.config), {
      getMap: async () => ({ ...map }),
      saveMap: async (m, r) => {
        saves.push({ map: { ...m }, ...(r ? { refs: { ...r } } : {}) });
        map = { ...m };
        if (r) refs = { ...r };
      },
      getRefs: async () => ({ ...refs }),
      ...(opts.getKnownSecrets ? { getKnownSecrets: opts.getKnownSecrets } : {}),
      ...(opts.captureDetectedSecrets
        ? { captureDetectedSecrets: opts.captureDetectedSecrets }
        : {}),
      getAudit: () => audit,
      getRateLimiter: () => rateLimiter,
      payloadLogPath: opts.payloadLogPath,
      onCall: opts.onCall,
      sessionId: 's1',
      userId: 'u1',
    });
    return {
      gw,
      inner,
      auditSpy,
      saves,
      getMap: () => ({ ...map }),
      getRefs: () => ({ ...refs }),
    };
  }

  it('enabled + секрет: inner получает обфусцированные сообщения, в ответе плейсхолдер', async () => {
    const { gw, getMap } = makeGateway();
    MockCaptureProvider.responseContent = 'Подключение с ⟦SYNTH_SECRET_1⟧ установлено';

    const res = await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

    expect(MockCaptureProvider.calls).toBe(1);
    expect(MockCaptureProvider.capturedMessages?.[0]?.content).toContain('⟦SYNTH_SECRET_1⟧');
    expect(MockCaptureProvider.capturedMessages?.[0]?.content).not.toContain('sk-');
    // Ответ идёт как есть (деобфускация — в точках потребления)
    expect(res.content).toBe('Подключение с ⟦SYNTH_SECRET_1⟧ установлено');
    // Карта сохранена в сессию
    expect(getMap()['⟦SYNTH_SECRET_1⟧']).toBe(SK_KEY);
  });

  it('enabled + секрет: systemPrompt обфусцируется', async () => {
    const { gw } = makeGateway();

    await gw.chat([makeMessage('привет')], `системный промпт с ${SK_KEY}`);

    expect(MockCaptureProvider.capturedSystemPrompt).toContain('⟦SYNTH_SECRET_1⟧');
    expect(MockCaptureProvider.capturedSystemPrompt).not.toContain('sk-');
  });

  it('enabled=false → passthrough без изменений', async () => {
    const { gw } = makeGateway({ config: { enabled: false } });
    const msgs = [makeMessage(`ключ ${SK_KEY}`)];

    const res = await gw.chat(msgs, 'system');

    expect(MockCaptureProvider.calls).toBe(1);
    expect(MockCaptureProvider.capturedMessages).toEqual(msgs); // секрет не тронут
    expect(MockCaptureProvider.capturedSystemPrompt).toBe('system');
    expect(res.content).toBe('ok');
  });

  it('chatAsync: options.toolChoice доходит до inner при включённом gateway (после обфускации)', async () => {
    const { gw } = makeGateway();
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: {} } }];

    // Секрет в сообщении — проверяем, что проброс опции не мешает обфускации.
    for await (const chunk of gw.chatAsync([makeMessage(`ключ ${SK_KEY}`)], 'sys', tools, undefined, undefined, {
      toolChoice: 'none',
    })) {
      expect(chunk).toBeDefined();
    }

    expect(MockCaptureProvider.calls).toBe(1);
    expect(MockCaptureProvider.capturedOptions).toEqual({ toolChoice: 'none' });
    expect(MockCaptureProvider.capturedTools).toEqual(tools);
    expect(MockCaptureProvider.capturedMessages?.[0]?.content).toContain('⟦SYNTH_SECRET_1⟧');
  });

  it('chatAsync: options.toolChoice доходит до inner при выключенном gateway (passthrough)', async () => {
    const { gw } = makeGateway({ config: { enabled: false } });

    for await (const chunk of gw.chatAsync([makeMessage('hi')], undefined, undefined, undefined, undefined, {
      toolChoice: 'none',
    })) {
      expect(chunk).toBeDefined();
    }

    expect(MockCaptureProvider.calls).toBe(1);
    expect(MockCaptureProvider.capturedOptions).toEqual({ toolChoice: 'none' });
  });

  it('chatAsync без options: inner получает undefined (обратная совместимость)', async () => {
    const { gw } = makeGateway();

    for await (const chunk of gw.chatAsync([makeMessage('hi')])) {
      expect(chunk).toBeDefined();
    }

    expect(MockCaptureProvider.capturedOptions).toBeNull();
  });

  it('rate limit превышен → warning-ответ, inner НЕ вызван', async () => {
    const rateLimiter = new RateLimiter(1, 100);
    const { gw } = makeGateway({ rateLimiter });

    const first = await gw.chat([makeMessage('hi')]);
    expect(MockCaptureProvider.calls).toBe(1);
    expect(first.content).toBe('ok');

    const second = await gw.chat([makeMessage('hi again')]);
    expect(MockCaptureProvider.calls).toBe(1); // inner не вызван повторно
    expect(second.content).toContain('Rate limit');
  });

  it('block-режим → warning-ответ, inner НЕ вызван', async () => {
    const { gw } = makeGateway({ config: { inputMode: 'block' } });

    const res = await gw.chat([makeMessage(`мой ключ ${SK_KEY}`)]);

    expect(MockCaptureProvider.calls).toBe(0);
    expect(res.content).toContain('Secrets detected in the request');
    expect(res.content).not.toContain(SK_KEY);
  });

  it('block-режим в стриме → warning-чанки, inner НЕ вызван', async () => {
    const { gw } = makeGateway({ config: { inputMode: 'block' } });

    const chunks: string[] = [];
    for await (const chunk of gw.chatAsync([makeMessage(SK_KEY)])) {
      chunks.push(chunk.content);
    }

    expect(MockCaptureProvider.calls).toBe(0);
    expect(chunks.join('')).toContain('Secrets detected in the request');
  });

  it('стрим: чанки идут как есть, output guard на финальном собранном ответе', async () => {
    const { gw, auditSpy } = makeGateway();

    // Чанк без секрета — output guard не срабатывает
    MockCaptureProvider.responseContent = 'обычный ответ';
    const chunks1: string[] = [];
    for await (const chunk of gw.chatAsync([makeMessage('hi')])) {
      chunks1.push(chunk.content);
    }
    expect(chunks1).toEqual(['обычный ответ']); // чанки не модифицированы

    // Чанк с секретом → аудит output_guard
    MockCaptureProvider.responseContent = `здесь ключ ${SK_KEY}`;
    const chunks2: string[] = [];
    for await (const chunk of gw.chatAsync([makeMessage('hi2')])) {
      chunks2.push(chunk.content);
    }
    expect(chunks2).toEqual([`здесь ключ ${SK_KEY}`]); // чанки идут как есть
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'output_guard', reason: 'secrets in the model response' }),
    );
  });

  it('rate limit в стриме → warning-чанки, inner НЕ вызван', async () => {
    const rateLimiter = new RateLimiter(1, 100);
    const { gw } = makeGateway({ rateLimiter });

    await gw.chat([makeMessage('first')]);
    expect(MockCaptureProvider.calls).toBe(1);

    const chunks: string[] = [];
    for await (const chunk of gw.chatAsync([makeMessage('second')])) {
      chunks.push(chunk.content);
    }
    expect(MockCaptureProvider.calls).toBe(1); // inner не вызван
    expect(chunks.join('')).toContain('Rate limit');
  });

  it('logPayloads + payloadLogPath: chat пишет полный лог (запрос после обфускации)', async () => {
    const payloadPath = join(tmpDir, 'payloads.jsonl');
    const { gw } = makeGateway({ config: { logPayloads: true }, payloadLogPath: payloadPath });
    MockCaptureProvider.responseContent = 'ответ';

    await gw.chat([makeMessage(`ключ ${SK_KEY}`)], 'система');

    const raw = await readFile(payloadPath, 'utf8');
    const entry = JSON.parse(raw.trim()) as {
      ts: string;
      sessionId: string;
      userId: string;
      provider: string;
      request: { messages: Array<{ content: string }>; systemPrompt?: string };
      response: { content: string; usage?: { inputTokens?: number } };
    };
    expect(entry.sessionId).toBe('s1');
    expect(entry.userId).toBe('u1');
    expect(entry.provider).toBe('mockgw2');
    // Запрос сохранён ПОСЛЕ обфускации — секрета в логе нет
    expect(entry.request.messages[0]?.content).toContain('⟦SYNTH_SECRET_1⟧');
    expect(entry.request.messages[0]?.content).not.toContain(SK_KEY);
    expect(entry.request.systemPrompt).toBe('система');
    expect(entry.response.content).toBe('ответ');
    expect(entry.response.usage?.inputTokens).toBe(1);
  });

  it('logPayloads + payloadLogPath: chatAsync пишет накопленный ответ', async () => {
    const payloadPath = join(tmpDir, 'payloads.jsonl');
    const { gw } = makeGateway({ config: { logPayloads: true }, payloadLogPath: payloadPath });
    MockCaptureProvider.responseContent = 'стрим-ответ';

    const chunks: string[] = [];
    for await (const chunk of gw.chatAsync([makeMessage('hi')])) {
      chunks.push(chunk.content);
    }
    expect(chunks.join('')).toBe('стрим-ответ');

    const raw = await readFile(payloadPath, 'utf8');
    const entry = JSON.parse(raw.trim()) as { response: { content: string } };
    expect(entry.response.content).toBe('стрим-ответ');
  });

  it('logPayloads выключен — полный лог НЕ пишется', async () => {
    const payloadPath = join(tmpDir, 'payloads.jsonl');
    const { gw } = makeGateway({ config: { logPayloads: false }, payloadLogPath: payloadPath });

    await gw.chat([makeMessage('hi')]);

    await expect(readFile(payloadPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('payloadLogPath не задан — полный лог НЕ пишется', async () => {
    const { gw } = makeGateway({ config: { logPayloads: true } });

    await gw.chat([makeMessage('hi')]);

    // Никаких файлов в tmpDir не создано (audit.jsonl тоже отсутствует — аудит не сработал)
    const entries = await readdir(tmpDir);
    expect(entries).toHaveLength(0);
  });

  it('chatAsync с финальным чанком полного контента НЕ дублирует ответ в payload (регрессия)', async () => {
    const payloadPath = join(tmpDir, 'payloads.jsonl');
    const { gw } = makeGateway({ config: { logPayloads: true }, payloadLogPath: payloadPath });

    // Реальный openai.ts: delta-чанки («т», «ест») + финальный чанк с ПОЛНЫМ контентом («тест»).
    const inner = gw as unknown as { _inner: MockCaptureProvider };
    const originalChatAsync = inner._inner.chatAsync.bind(inner._inner);
    inner._inner.chatAsync = async function* () {
      yield { content: 'т', isFinal: false, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      yield { content: 'ест', isFinal: false, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      yield { content: 'тест', isFinal: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    };

    // Потребитель (оркестратор) обрабатывает финальный чанк заменой — контент не дублируется.
    let accumulated = '';
    for await (const chunk of gw.chatAsync([makeMessage('hi')])) {
      accumulated = chunk.isFinal && chunk.content ? chunk.content : accumulated + chunk.content;
    }
    expect(accumulated).toBe('тест');

    const raw = await readFile(payloadPath, 'utf8');
    const entry = JSON.parse(raw.trim()) as { response: { content: string } };
    expect(entry.response.content).toBe('тест');
    void originalChatAsync;
  });

  it('decide: guard обфусцирует секрет в state, аудит записан', async () => {
    const { gw, auditSpy, getMap } = makeGateway();

    const res = await gw.decide(`ключ ${SK_KEY}`, { q1: { type: 'noul' } });

    expect(MockCaptureProvider.decideCalls).toBe(1);
    expect(String(MockCaptureProvider.capturedState)).toContain('⟦SYNTH_SECRET_1⟧');
    expect(String(MockCaptureProvider.capturedState)).not.toContain('sk-');
    expect(getMap()['⟦SYNTH_SECRET_1⟧']).toBe(SK_KEY);
    expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'obfuscated' }));
    expect(res.answers.q1).toEqual({ type: 'noul', noul: 1 });
  });

  it('decide: state-объект обфусцируется и восстанавливается как объект', async () => {
    const { gw } = makeGateway();

    await gw.decide({ token: SK_KEY }, { q1: { type: 'noul' } });

    expect(MockCaptureProvider.capturedState).toEqual({ token: '⟦SYNTH_SECRET_1⟧' });
  });

  it('decide: block-режим → ProviderError, inner НЕ вызван', async () => {
    const { gw } = makeGateway({ config: { inputMode: 'block' } });

    await expect(gw.decide(`мой ключ ${SK_KEY}`, {})).rejects.toBeInstanceOf(ProviderError);
    expect(MockCaptureProvider.decideCalls).toBe(0);
  });

  it('decide: rate limit → RateLimitError, inner НЕ вызван', async () => {
    const rateLimiter = new RateLimiter(1, 100);
    const { gw } = makeGateway({ rateLimiter });

    await gw.chat([makeMessage('first')]);
    expect(MockCaptureProvider.calls).toBe(1);

    await expect(gw.decide('state', {})).rejects.toBeInstanceOf(RateLimitError);
    expect(MockCaptureProvider.decideCalls).toBe(0);
  });

  it('decide: enabled=false → guard no-op, state без обфускации', async () => {
    const { gw } = makeGateway({ config: { enabled: false } });

    await gw.decide(`ключ ${SK_KEY}`, {});

    expect(MockCaptureProvider.capturedState).toBe(`ключ ${SK_KEY}`);
  });

  // ADR-094: `onCall` — телеметрия каждого LLM-вызова.
  it('onCall: chat ok → outcome=ok с usage и provider/model', async () => {
    const onCall = vi.fn<(info: LlmCallInfo) => void>();
    const { gw } = makeGateway({ onCall });

    await gw.chat([makeMessage('hi')]);

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(onCall.mock.calls[0]![0]).toMatchObject({
      provider: 'mockgw2',
      model: 'm',
      outcome: 'ok',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    expect(onCall.mock.calls[0]![0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('onCall: ошибка inner → outcome=error и ошибка пробрасывается', async () => {
    const onCall = vi.fn<(info: LlmCallInfo) => void>();
    const { gw } = makeGateway({ onCall });
    MockCaptureProvider.chatError = new Error('boom');

    await expect(gw.chat([makeMessage('hi')])).rejects.toThrow('boom');

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(onCall.mock.calls[0]![0]).toMatchObject({ outcome: 'error' });
  });

  it('onCall: rate limit → outcome=rate_limited, inner НЕ вызван', async () => {
    const rateLimiter = new RateLimiter(1, 100);
    const onCall = vi.fn<(info: LlmCallInfo) => void>();
    const { gw } = makeGateway({ rateLimiter, onCall });

    await gw.chat([makeMessage('first')]);
    await gw.chat([makeMessage('second')]);

    expect(MockCaptureProvider.calls).toBe(1);
    expect(onCall).toHaveBeenCalledTimes(2);
    expect(onCall.mock.calls[1]![0]).toMatchObject({ outcome: 'rate_limited' });
  });

  it('onCall: decide ok → outcome=ok с usage decision-ответа', async () => {
    const onCall = vi.fn<(info: LlmCallInfo) => void>();
    const { gw } = makeGateway({ onCall });

    await gw.decide({ state: 'ok' }, { q1: { type: 'noul' } });

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(onCall.mock.calls[0]![0]).toMatchObject({
      outcome: 'ok',
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    });
  });

  // withTemperature: клон обёртки с другой температурой. Нужен, потому что
  // температура читается внутренним провайдером — клон одной обёртки оставил бы
  // старую температуру (и агент шёл бы с температурой чужого прогона).
  it('withTemperature: клонирует inner с новой температурой, оригиналы не мутируются', async () => {
    const { gw, inner } = makeGateway();

    const clone = gw.withTemperature(0.25);

    expect(clone).not.toBe(gw);
    expect(clone).toBeInstanceOf(GatewayProvider);
    expect(clone.temperature).toBe(0.25);
    // Оригиналы не тронуты (обёртка и внутренний провайдер).
    expect(gw.temperature).toBeUndefined();
    expect(inner.temperature).toBeUndefined();

    // Температуру видит именно внутренний провайдер — она уходит в запрос.
    await clone.chat([makeMessage('привет')]);
    expect(MockCaptureProvider.calls).toBe(1);
    expect(MockCaptureProvider.capturedTemperature).toBe(0.25);
  });

  it('withTemperature: undefined снимает температуру у inner (дефолт модели)', async () => {
    const { gw } = makeGateway();
    const hot = gw.withTemperature(0.9);
    const cold = hot.withTemperature(undefined);

    expect(cold.temperature).toBeUndefined();
    // Промежуточный клон не мутирован.
    expect(hot.temperature).toBe(0.9);

    await cold.chatAsync([makeMessage('hi')]);
    expect(MockCaptureProvider.capturedTemperature).toBeUndefined();
  });

  // withSampling: клон обёртки с другим topP/topK — sampling читает внутренний
  // провайдер при сборке тела запроса, поэтому клонируется и он.
  it('withSampling: клонирует inner с новым sampling, оригиналы не мутируются', async () => {
    const { gw, inner } = makeGateway();

    const clone = gw.withSampling(0.7, 25);

    expect(clone).not.toBe(gw);
    expect(clone).toBeInstanceOf(GatewayProvider);
    expect(clone.topP).toBe(0.7);
    expect(clone.topK).toBe(25);
    expect(gw.topP).toBeUndefined();
    expect(gw.topK).toBeUndefined();
    expect(inner.topP).toBeUndefined();
    expect(inner.topK).toBeUndefined();

    // Async-генератор исполняется только при итерации.
    await drain(clone.chatAsync([makeMessage('hi')]));
    expect(MockCaptureProvider.capturedTopP).toBe(0.7);
    expect(MockCaptureProvider.capturedTopK).toBe(25);
  });

  it('withSampling: undefined снимает sampling у inner (дефолт провайдера)', async () => {
    const { gw } = makeGateway();
    const sampled = gw.withSampling(0.9, 40);
    const plain = sampled.withSampling(undefined, undefined);

    expect(plain.topP).toBeUndefined();
    expect(plain.topK).toBeUndefined();
    // Промежуточный клон не мутирован.
    expect(sampled.topP).toBe(0.9);
    expect(sampled.topK).toBe(40);

    await drain(plain.chatAsync([makeMessage('hi')]));
    expect(MockCaptureProvider.capturedTopP).toBeUndefined();
    expect(MockCaptureProvider.capturedTopK).toBeUndefined();
  });

  /**
   * PROP-145 (шаг 4a): значения доступных сессии секретов vault маскируются
   * **до** отправки (даже без совпадения паттерна), а в документ сессии пишется
   * ссылка на запись vault, не значение. Проверяется весь исходящий payload —
   * сообщения, systemPrompt и tools, — а не только текст сообщения.
   */
  describe('PROP-145 шаг 4a: значения vault не уходят провайдеру', () => {
    /** Значение без узнаваемого префикса: паттерн-детект его не находит. */
    const VAULT_VALUE = 'CorrectHorseBatteryStaple';
    const REF: ObfuscationSecretRef = { scope: 'instance', projectId: null, secretId: 'sec_inst_1' };

    it('payload без значений, плейсхолдеры на месте, восстановление после ответа работает', async () => {
      const { gw, getMap, getRefs, auditSpy } = makeGateway({
        getKnownSecrets: async () => ({
          values: [VAULT_VALUE],
          refsByValue: new Map<string, ObfuscationSecretRef>([[VAULT_VALUE, REF]]),
        }),
      });
      const tools = [
        {
          type: 'function',
          function: { name: 'run', parameters: { token: { type: 'string', default: VAULT_VALUE } } },
        },
      ];
      MockCaptureProvider.responseContent = 'готово: ⟦SYNTH_SECRET_1⟧';

      const res = await gw.chat(
        [makeMessage(`пароль ${VAULT_VALUE} и ключ ${SK_KEY}`)],
        `системный блок с ${VAULT_VALUE}`,
        tools,
      );

      // Ни в одном из трёх носителей запроса нет ни vault-значения, ни legacy-ключа.
      const payload = JSON.stringify({
        messages: MockCaptureProvider.capturedMessages,
        systemPrompt: MockCaptureProvider.capturedSystemPrompt,
        tools: MockCaptureProvider.capturedTools,
      });
      expect(payload).not.toContain(VAULT_VALUE);
      expect(payload).not.toContain(SK_KEY);

      // Плейсхолдеры на месте во всех носителях (tools остаются валидным JSON).
      expect(MockCaptureProvider.capturedMessages?.[0]?.content).toBe(
        'пароль ⟦SYNTH_SECRET_1⟧ и ключ ⟦SYNTH_SECRET_2⟧',
      );
      expect(MockCaptureProvider.capturedSystemPrompt).toBe('системный блок с ⟦SYNTH_SECRET_1⟧');
      expect(MockCaptureProvider.capturedTools).toEqual([
        {
          type: 'function',
          function: { name: 'run', parameters: { token: { type: 'string', default: '⟦SYNTH_SECRET_1⟧' } } },
        },
      ]);

      // Носители разделены: vault-значение → ссылка, паттерн-детект → legacy-карта.
      expect(getRefs()).toEqual({ '⟦SYNTH_SECRET_1⟧': REF });
      expect(getMap()).toEqual({ '⟦SYNTH_SECRET_2⟧': SK_KEY });

      // Аудит фиксирует оба плейсхолдера (порядок не гарантирован: карта и
      // ссылки — разные носители), но не значения.
      const obfuscated = auditSpy.mock.calls
        .map((call) => call[0] as { type?: string; placeholders?: string[] })
        .find((event) => event.type === 'obfuscated');
      expect(obfuscated).toBeDefined();
      expect([...(obfuscated?.placeholders ?? [])].sort()).toEqual([
        '⟦SYNTH_SECRET_1⟧',
        '⟦SYNTH_SECRET_2⟧',
      ]);
      expect(JSON.stringify(auditSpy.mock.calls)).not.toContain(VAULT_VALUE);

      // Ответ модели приходит с плейсхолдером; в точке потребления он
      // восстанавливается по ссылке (значение берётся из vault).
      expect(res.content).toBe('готово: ⟦SYNTH_SECRET_1⟧');
      expect(
        deobfuscateSecrets(res.content, getMap(), new Map([['⟦SYNTH_SECRET_1⟧', VAULT_VALUE]])),
      ).toBe(`готово: ${VAULT_VALUE}`);
    });

    it('повторный вызов переиспользует плейсхолдер: ссылка не дублируется', async () => {
      const { gw, getRefs } = makeGateway({
        getKnownSecrets: async () => ({
          values: [VAULT_VALUE],
          refsByValue: new Map<string, ObfuscationSecretRef>([[VAULT_VALUE, REF]]),
        }),
      });

      await gw.chat([makeMessage(`первый ход ${VAULT_VALUE}`)]);
      await gw.chat([makeMessage(`второй ход ${VAULT_VALUE}`)]);

      expect(MockCaptureProvider.capturedMessages?.[0]?.content).toBe('второй ход ⟦SYNTH_SECRET_1⟧');
      expect(getRefs()).toEqual({ '⟦SYNTH_SECRET_1⟧': REF });
    });

    it('сбой получения значений vault не блокирует вызов: работает паттерн-детект', async () => {
      const { gw, getMap } = makeGateway({
        getKnownSecrets: async () => {
          throw new Error('vault недоступен');
        },
      });

      const res = await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

      expect(res.content).toBe('ok');
      expect(MockCaptureProvider.calls).toBe(1);
      expect(MockCaptureProvider.capturedMessages?.[0]?.content).toContain('⟦SYNTH_SECRET_1⟧');
      expect(getMap()).toEqual({ '⟦SYNTH_SECRET_1⟧': SK_KEY });
    });
  });

  /**
   * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
   *
   * Guard отдаёт колбэку значения, найденные паттерном и отсутствующие в vault
   * (`knownSecrets`). Успешный захват переносит носитель: плейсхолдер получает
   * ссылку в `obfuscationRefs`, а значение из legacy-карты **удаляется** — в
   * документе сессии его больше нет. Сбой/отказ слоя оставляет значение в карте
   * (секрет всё равно замаскирован), ход не ломается.
   */
  describe('PROP-145 фаза 4b: авто-захват значений в vault', () => {
    const AUTO_REF: ObfuscationSecretRef = {
      scope: 'project',
      projectId: 'prj_1',
      secretId: 'sec_auto_1',
    };

    it('захваченное значение уходит в refs, а не в map (одна мутация метаданных)', async () => {
      const asked: string[] = [];
      const { gw, saves, getMap, getRefs } = makeGateway({
        captureDetectedSecrets: async (values) => {
          asked.push(...values);
          return new Map(values.map((value) => [value, AUTO_REF]));
        },
      });

      const res = await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

      expect(res.content).toBe('ok');
      expect(asked).toEqual([SK_KEY]);
      // Провайдер получил плейсхолдер, а не значение.
      expect(MockCaptureProvider.capturedMessages?.[0]?.content).toBe('ключ ⟦SYNTH_SECRET_1⟧');
      // Носитель — ссылка: в legacy-карте значения нет.
      expect(getMap()).toEqual({});
      expect(getRefs()).toEqual({ '⟦SYNTH_SECRET_1⟧': AUTO_REF });
      // Карта и ссылки записаны одной мутацией (`saveMap` — один раз).
      expect(saves).toHaveLength(1);
      expect(saves[0]?.refs?.['⟦SYNTH_SECRET_1⟧']).toEqual(AUTO_REF);
      expect(JSON.stringify(saves)).not.toContain(SK_KEY);
    });

    it('сбой захвата не ломает ход: значение остаётся в legacy-карте и пишется warn', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { gw, getMap, getRefs } = makeGateway({
        captureDetectedSecrets: async () => {
          throw new Error('порт vault недоступен');
        },
      });

      const res = await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

      expect(res.content).toBe('ok');
      expect(MockCaptureProvider.calls).toBe(1);
      expect(getMap()).toEqual({ '⟦SYNTH_SECRET_1⟧': SK_KEY });
      expect(getRefs()).toEqual({});
      // Предупреждение без значения секрета.
      const warned = warnSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(warned).toContain('Авто-захват');
      expect(warned).not.toContain(SK_KEY);
    });

    it('отказ слоя (пустая карта) — значение остаётся в legacy-карте', async () => {
      const { gw, getMap, getRefs } = makeGateway({
        captureDetectedSecrets: async () => new Map(),
      });

      await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

      expect(getMap()).toEqual({ '⟦SYNTH_SECRET_1⟧': SK_KEY });
      expect(getRefs()).toEqual({});
    });

    it('колбэк не задан (или autoCapture=off) — прежнее поведение: значение в карте', async () => {
      const { gw, getMap, getRefs } = makeGateway();

      await gw.chat([makeMessage(`ключ ${SK_KEY}`)]);

      expect(getMap()).toEqual({ '⟦SYNTH_SECRET_1⟧': SK_KEY });
      expect(getRefs()).toEqual({});
    });

    it('значение, уже известное как секрет vault (knownSecrets), в захват не уходит', async () => {
      const VAULT_VALUE = 'CorrectHorseBatteryStaple';
      const KNOWN_REF: ObfuscationSecretRef = {
        scope: 'instance',
        projectId: null,
        secretId: 'sec_known',
      };
      const asked: string[] = [];
      const { gw, getRefs } = makeGateway({
        getKnownSecrets: async () => ({
          values: [VAULT_VALUE],
          refsByValue: new Map<string, ObfuscationSecretRef>([[VAULT_VALUE, KNOWN_REF]]),
        }),
        captureDetectedSecrets: async (values) => {
          asked.push(...values);
          return new Map();
        },
      });

      await gw.chat([makeMessage(`пароль ${VAULT_VALUE} и ключ ${SK_KEY}`)]);

      // Паттерн-детект ушёл в захват, vault-значение — нет (у него уже есть ссылка).
      expect(asked).toEqual([SK_KEY]);
      expect(getRefs()).toEqual({ '⟦SYNTH_SECRET_1⟧': KNOWN_REF });
    });

    it('частичный захват: одно значение в refs, другое остаётся в карте', async () => {
      const SECOND_VALUE = 'sk-zyxwvutsrqponmlkjihg';
      const { gw, getMap, getRefs } = makeGateway({
        captureDetectedSecrets: async (values) =>
          new Map(values.filter((value) => value === SK_KEY).map((value) => [value, AUTO_REF])),
      });

      await gw.chat([makeMessage(`первый ${SK_KEY} второй ${SECOND_VALUE}`)]);

      // Порядок нумерации плейсхолдеров не фиксируем — проверяем носители.
      expect(Object.values(getRefs())).toEqual([AUTO_REF]);
      expect(Object.values(getMap())).toEqual([SECOND_VALUE]);
    });

    it('после захвата значение приходит из vault: следующий ход берёт готовую ссылку', async () => {
      const asked: string[][] = [];
      let captured = false;
      const { gw, getRefs } = makeGateway({
        // Как в проде: `knownSecrets` читается из vault, а захваченная запись
        // сразу становится доступным сессии секретом.
        getKnownSecrets: async () =>
          captured
            ? { values: [SK_KEY], refsByValue: new Map<string, ObfuscationSecretRef>([[SK_KEY, AUTO_REF]]) }
            : { values: [], refsByValue: new Map<string, ObfuscationSecretRef>() },
        captureDetectedSecrets: async (values) => {
          asked.push([...values]);
          captured = true;
          return new Map(values.map((value) => [value, AUTO_REF]));
        },
      });

      await gw.chat([makeMessage(`первый ход ${SK_KEY}`)]);
      await gw.chat([makeMessage(`второй ход ${SK_KEY}`)]);

      // Второй ход: значение уже секрет vault — захват не вызывается.
      expect(asked).toEqual([[SK_KEY]]);
      // Ссылка одна и та же: плейсхолдер не дублируется.
      expect(getRefs()).toEqual({ '⟦SYNTH_SECRET_1⟧': AUTO_REF });
    });
  });

  // ─── ADR-155: защитный слой непарных tool-пар ─────────────────────
  // Ремонт идёт в начале `chat`/`chatAsync`, **до** ветвления по `enabled`.
  // Регресс: resume саб-агента писал `user`-сообщения между
  // `assistant(tool_calls)` и его результатами — DeepSeek отвечал
  // `400 invalid_request_error` на каждом следующем ходе сессии.
  describe('ADR-155: repair непарных tool-пар', () => {
    /** assistant с tool_use (ids в порядке вызовов). */
    function assistantWithCalls(callIds: string[]): LLMMessage {
      return {
        id: 'a1',
        role: 'assistant',
        content: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false,
        pinned: false,
        branchId: 'b1',
        toolUse: callIds.map((id) => ({ id, type: 'function', function: { name: 'task', arguments: '{}' } })),
      };
    }

    function toolResult(callId: string): LLMMessage {
      return {
        id: `t-${callId}`,
        role: 'tool',
        toolCallId: callId,
        content: `result ${callId}`,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false,
        pinned: false,
        branchId: 'b1',
      };
    }

    /** Сломанная история ровно как в подтверждённом дефекте. */
    function brokenHistory(): LLMMessage[] {
      return [
        makeMessage('запусти три задачи'),
        assistantWithCalls(['c1', 'c2', 'c3']),
        makeMessage('итог возобновления 1'),
        makeMessage('итог возобновления 2'),
        makeMessage('итог возобновления 3'),
        toolResult('c1'),
        toolResult('c2'),
        toolResult('c3'),
      ];
    }

    const REPAIRED_ORDER = [
      'user:запусти три задачи',
      'assistant:c1,c2,c3',
      'tool:c1',
      'tool:c2',
      'tool:c3',
      'user:итог возобновления 1',
      'user:итог возобновления 2',
      'user:итог возобновления 3',
    ];

    /** Порядок сообщений в том виде, в каком их получил inner-провайдер. */
    function capturedOrder(): string[] {
      return (MockCaptureProvider.capturedMessages ?? []).map((m) =>
        m.role === 'tool'
          ? `tool:${m.toolCallId}`
          : m.role === 'assistant' && m.toolUse
            ? `assistant:${m.toolUse.map((c) => String(c.id)).join(',')}`
            : `${m.role}:${m.content}`);
    }

    it('enabled=true: inner получает починенный порядок assistant → tool ×3 → user ×3', async () => {
      const { gw } = makeGateway();

      await gw.chat(brokenHistory());

      expect(capturedOrder()).toEqual(REPAIRED_ORDER);
    });

    it('enabled=false: слой работает и при выключенном шлюзе', async () => {
      const { gw } = makeGateway({ config: { enabled: false } });

      await gw.chat(brokenHistory());

      expect(capturedOrder()).toEqual(REPAIRED_ORDER);
    });

    it('chatAsync: стрим получает починенный порядок', async () => {
      const { gw } = makeGateway();

      await drain(gw.chatAsync(brokenHistory()));

      expect(capturedOrder()).toEqual(REPAIRED_ORDER);
    });

    it('корректная история не меняется: inner видит те же сообщения', async () => {
      const { gw } = makeGateway();
      const valid: LLMMessage[] = [
        makeMessage('привет'),
        assistantWithCalls(['c1']),
        toolResult('c1'),
      ];

      await gw.chat(valid);

      expect(MockCaptureProvider.capturedMessages).toEqual(valid);
    });
  });
});
