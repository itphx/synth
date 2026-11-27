/**
 * Предохранитель контекстного окна в движке (P3-core): старт хода, резерв с
 * `requireReasoning` и ручная компактизация.
 *
 * Контракты:
 *  - **старт хода** (`createProcessMessage`): оценка промпта выше
 *    `window − резерв` при `policy=enforce` и окне ИЗ КАТАЛОГА → LLM-вызов не
 *    отправляется, пишется durable `execution_stopped` с
 *    `reason='context_budget'`, сессия не остаётся в `streaming`;
 *  - **«примерное» окно** (справочник/фоллбэк) не блокирует никогда — ни на
 *    старте, ни в шаге цикла;
 *  - **`allowOverContext`** (`metadata.context_override`) — решение человека:
 *    ход идёт вопреки превышению и на старте, и в шаге;
 *  - **резерв** под вывод считается с `requireReasoning`: у reasoning-модели в
 *    `max_tokens` входит пол `REASONING_MIN_OUTPUT_TOKENS`, и лимит без него
 *    завышается;
 *  - **ручная компактизация** (`compactSessionContext`): сообщение не
 *    отправляется, кэш занятости обновляется точечной мутацией, в канал сессии
 *    уходит `session.updated` **без истории** (инвариант 27); ошибка сжатия —
 *    штатный `{compressed:false, reason}`, а не исключение.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContextOptimizer } from './context/optimizer.js';
import type { BaseProvider, LLMMessage } from '../providers/base.js';
import type {
  ContextWindowPolicy,
  LLMChunk,
  LLMResponse,
  Message,
  Message as SharedMessage,
  ProviderConfig,
  TokenUsage,
} from '@itphx/synth-shared';
import { generateId, MessageRole, makeTextPart, nowISO } from '@itphx/synth-shared';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { ProviderFactory, BaseProvider as ProviderBase } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import { REASONING_MIN_OUTPUT_TOKENS } from './orchestrator/max-output.js';
import { STOP_MESSAGE_TYPE } from './stop-reason.js';

const USAGE: TokenUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Счётчик вызовов провайдера: предохранитель обязан не доводить до него. */
class CountingProvider extends ProviderBase {
  static calls = 0;

  async chat(): Promise<LLMResponse> {
    CountingProvider.calls += 1;
    return { content: 'ok', model: this.model, usage: USAGE };
  }

  async *chatAsync(_messages: LLMMessage[]): AsyncGenerator<LLMChunk> {
    CountingProvider.calls += 1;
    yield { content: 'ok', isFinal: true, model: this.model, usage: USAGE };
  }

  getProviderName(): string {
    return 'mockcounting';
  }
}

function makeCtxBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: async () => 'system prompt',
    buildBaseBlocks: async () => [
      { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
    ],
  } as unknown as ContextBuilder;
}

function makeMessage(metadata: Record<string, unknown> = {}): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('Привет')],
    content: 'Привет',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'user',
    metadata: { stream_id: generateId(), ...metadata },
  };
}

/**
 * Оптимизатор-заглушка предохранителя.
 *
 * `getCatalogContextWindow` принципиально присутствует: без него источник не
 * различает каталог и справочник, и блокировка старта намеренно не срабатывает
 * (страховка от ложных запретов на частичных моках).
 */
function makeGateOptimizer(opts: {
  catalogWindow: number;
  /** Любое известное окно (каталог либо справочник). */
  window?: number;
  estimatePromptTokens?: (session: { messages: SharedMessage[] }) => number;
}): ContextOptimizer {
  return {
    setGatewayHooks: () => {},
    getCatalogContextWindow: () => opts.catalogWindow,
    getContextWindow: () => opts.window ?? opts.catalogWindow,
    estimateTokens: () => 0,
    estimatePromptTokens: opts.estimatePromptTokens
      ?? ((session: { messages: SharedMessage[] }) => session.messages.length * 1000),
    getMessagesForLlm: (session: { messages: unknown[] }) => session.messages,
    canSummarize: () => false,
  } as unknown as ContextOptimizer;
}

/** Оптимизатор с рабочей (заглушённой) компактизацией — для `compactSessionContext`. */
function makeCompressionOptimizer(opts: {
  window?: number;
  failPrepare?: Error;
  failComplete?: Error;
  mode?: string | null;
}): ContextOptimizer & { prepareCalls: number; completeCalls: number } {
  const stub = {
    prepareCalls: 0,
    completeCalls: 0,
    setGatewayHooks: () => {},
    getCatalogContextWindow: () => opts.window ?? 200_000,
    getContextWindow: () => opts.window ?? 200_000,
    estimateTokens: () => 0,
    // Занятость контекста = число активных (не выключенных) сообщений × 1000:
    // после сжатия покрытые выключены — значение обязано уменьшиться.
    estimatePromptTokens: (session: { messages: SharedMessage[] }) =>
      session.messages.filter((m) => !m.disabled).length * 1000,
    getMessagesForLlm: (session: { messages: SharedMessage[] }) => session.messages.filter((m) => !m.disabled),
    canSummarize: () => true,
    effectiveMode: () => (opts.mode === undefined ? 'summarization' : opts.mode),
    shouldCompress: () => ({ triggered: false }),
    clearCompressionFailure: () => {},
    noteCompressionFailure: () => {},
    prepareCompression: () => {
      stub.prepareCalls += 1;
      if (opts.failPrepare) throw opts.failPrepare;
      return {
        mode: 'summarization',
        provider: {} as BaseProvider,
        llmMessages: [],
        systemPrompt: 'SUMMARIZER',
        messagesToCompress: [],
        coveredIndices: [0, 1],
        keepFromIndex: -1,
        keepMessages: [],
      };
    },
    completeCompression: async () => {
      stub.completeCalls += 1;
      if (opts.failComplete) throw opts.failComplete;
      return { content: 'резюме', response: { content: 'резюме', model: 'm', usage: USAGE } };
    },
  };
  return stub as unknown as ContextOptimizer & { prepareCalls: number; completeCalls: number };
}

describe('ChatOrchestrator — предохранитель контекста на старте хода', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    CountingProvider.calls = 0;
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-context-fit-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    ProviderFactory.register('mockcounting', CountingProvider);
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('mockcounting');
    ProviderFactory['_providers'].delete('deepseek');
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function run(opts: {
    optimizer: ContextOptimizer;
    policy?: ContextWindowPolicy;
    /** Тип провайдера в лоадере (влияет на резерв: `deepseek` → reasoning). */
    providerType?: string;
    messageMetadata?: Record<string, unknown>;
  }): Promise<{
    result: Awaited<ReturnType<ReturnType<ChatOrchestrator['createProcessMessage']>>>;
    sessionId: string;
    streamId: string;
  }> {
    const orchestrator = new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: makeCtxBuilder(),
      contextOptimizer: opts.optimizer,
      providerLoader: (name: string) => ({
        name,
        type: opts.providerType ?? 'mockcounting',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'm',
      }) as unknown as ProviderConfig,
      defaultWorkingDir: tmpDir,
      ...(opts.policy ? { contextWindowPolicy: () => opts.policy! } : {}),
    });

    const session = await sessionManager.createSession({
      title: 'ContextFit',
      settings: {
        provider: 'mockcounting',
        model: 'm',
        systemPrompt: 'test',
        agentRole: 'fixer',
      },
    });
    const msg = makeMessage(opts.messageMetadata);
    await sessionManager.addMessage(session.id, msg);
    const fresh = (await sessionManager.getSession(session.id))!;

    const processMessage = orchestrator.createProcessMessage();
    const result = await processMessage(fresh, msg, new AbortController().signal, () => {});
    return { result, sessionId: session.id, streamId: msg.metadata!.stream_id as string };
  }

  it('enforce + окно из каталога + превышение → LLM не вызван, durable context_budget', async () => {
    const { result, sessionId } = await run({
      optimizer: makeGateOptimizer({ catalogWindow: 100 }),
      policy: 'enforce',
    });

    expect(CountingProvider.calls).toBe(0);
    expect(result.errorType).toBe('context_length');
    expect(result.canRetry).toBe(false);

    const session = (await sessionManager.getSession(sessionId))!;
    // Durable-запись причины (ADR-150) — не только `last_error` реплики.
    const stop = session.messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
    expect(stop).toBeDefined();
    expect(stop!.metadata?.reason).toBe('context_budget');
    // Аддитивно: оценка объёма промпта попала в тело записи (её видит модель).
    expect(stop!.content).toContain('context budget');
    expect(stop!.content).toMatch(/\d+ tokens/);
    expect(stop!.content).toContain('steps: 0');
    // Ход не остался «в процессе»: живого стрима/статуса streaming нет.
    expect(session.currentStream).toBeUndefined();
    expect(session.messages.some((m) => m.status === 'streaming')).toBe(false);
    // Плашка ошибки — на реплике хода (тот же ключ, что у 409 приёма).
    const userMsg = session.messages.find((m) => m.role === MessageRole.USER);
    expect(userMsg!.metadata?.last_error).toBeTruthy();
    // Assistant-сообщения нет: ход не начинался.
    expect(session.messages.filter((m) => m.role === MessageRole.ASSISTANT)).toHaveLength(0);
  });

  it('warn: страховка старта не блокирует даже при окне из каталога', async () => {
    const { result } = await run({
      optimizer: makeGateOptimizer({ catalogWindow: 100 }),
      policy: 'warn',
    });

    expect(CountingProvider.calls).toBe(1);
    expect(result.errorType).toBeUndefined();
  });

  it('«примерное» окно (каталог пуст, справочник знает) при enforce → не блокирует', async () => {
    const { result } = await run({
      // Каталог модели окна не задаёт — источник отдаёт оценку справочника.
      optimizer: makeGateOptimizer({ catalogWindow: 0, window: 100 }),
      policy: 'enforce',
    });

    expect(CountingProvider.calls).toBe(1);
    expect(result.errorType).toBeUndefined();
  });

  it('allowOverContext (context_override): ход идёт вопреки превышению', async () => {
    const { result } = await run({
      optimizer: makeGateOptimizer({ catalogWindow: 100 }),
      policy: 'enforce',
      messageMetadata: { context_override: true },
    });

    // Решение человека осознанно: ни страховка старта, ни гейт шага не блокируют.
    expect(CountingProvider.calls).toBe(1);
    expect(result.errorType).toBeUndefined();
  });

  it('резерв считается с requireReasoning: reasoning-модель блокируется на том же окне', async () => {
    // `deepseek` — эвристика `requireReasoning` (как в проде): пол 8192 входит в
    // `max_tokens`, поэтому `allowLimit` ужимается ровно на него.
    ProviderFactory.register('deepseek', CountingProvider);
    const reasoning = await run({
      optimizer: makeGateOptimizer({ catalogWindow: 5_000 }),
      policy: 'enforce',
      providerType: 'deepseek',
    });

    expect(REASONING_MIN_OUTPUT_TOKENS).toBe(8192);
    expect(CountingProvider.calls).toBe(0);
    expect(reasoning.result.errorType).toBe('context_length');

    // Контроль: та же сессия/окно у модели без обязательного reasoning — вызов идёт.
    CountingProvider.calls = 0;
    const plain = await run({
      optimizer: makeGateOptimizer({ catalogWindow: 5_000 }),
      policy: 'enforce',
      providerType: 'mockcounting',
    });

    expect(CountingProvider.calls).toBe(1);
    expect(plain.result.errorType).toBeUndefined();
  });
});

describe('ChatOrchestrator — ручная компактизация контекста', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    CountingProvider.calls = 0;
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-context-compact-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    ProviderFactory.register('mockcounting', CountingProvider);
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('mockcounting');
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(): Promise<{ sessionId: string; orchestrator: ChatOrchestrator; events: string[] }> {
    const orchestrator = new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: makeCtxBuilder(),
      contextOptimizer: makeCompressionOptimizer({}),
      providerLoader: (name: string) => ({
        name,
        type: 'mockcounting',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'm',
      }) as unknown as ProviderConfig,
      defaultWorkingDir: tmpDir,
    });

    const session = await sessionManager.createSession({
      title: 'Compact',
      settings: {
        provider: 'mockcounting',
        model: 'm',
        systemPrompt: 'test',
        agentRole: 'fixer',
      },
    });
    for (const content of ['вопрос', 'ответ', 'ещё вопрос', 'ещё ответ']) {
      await sessionManager.addMessage(session.id, {
        ...makeMessage(),
        role: content.startsWith('ответ') || content.startsWith('ещё ответ')
          ? MessageRole.ASSISTANT
          : MessageRole.USER,
        author: content.startsWith('ответ') || content.startsWith('ещё ответ') ? 'assistant' : 'user',
        parts: [makeTextPart(content)],
        content,
      });
    }

    const events: string[] = [];
    eventBus.subscribe(session.id, (event) => events.push(event.type));
    return { sessionId: session.id, orchestrator, events };
  }

  function withOptimizer(
    orchestrator: ChatOrchestrator,
    optimizer: ContextOptimizer,
  ): ChatOrchestrator {
    // Приватное поле — тест подменяет только оптимизатор (остальные зависимости
    // живые, как в проде).
    (orchestrator as unknown as { _optimizer: ContextOptimizer })._optimizer = optimizer;
    return orchestrator;
  }

  it('успех: compressed true, сообщение не отправлено, кэш занятости и session.updated', async () => {
    const { sessionId, orchestrator, events } = await seed();
    const optimizer = makeCompressionOptimizer({});
    withOptimizer(orchestrator, optimizer);

    const before = (await sessionManager.getSession(sessionId))!;
    const historyLength = before.messages.length;
    const published: Array<Record<string, unknown>> = [];
    eventBus.subscribe(sessionId, (event) => {
      if (event.type === 'session.updated') published.push(event.data as Record<string, unknown>);
    });

    const result = await orchestrator.compactSessionContext(sessionId);

    expect(optimizer.prepareCalls).toBe(1);
    expect(optimizer.completeCalls).toBe(1);
    expect(result.compressed).toBe(true);
    expect(result.before_tokens).toBe(historyLength * 1000);
    expect(result.after_tokens).toBeGreaterThan(0);
    expect(result.after_tokens!).toBeLessThan(result.before_tokens!);
    // Провайдер диалога не вызывался: это служебная операция, а не ход.
    expect(CountingProvider.calls).toBe(0);

    const after = (await sessionManager.getSession(sessionId))!;
    // Сообщение не отправлено: очередь пуста, новых user-реплик нет.
    expect(after.pendingMessages).toEqual([]);
    expect(after.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(2);
    // Кэш занятости обновлён точечной мутацией (ADR-148 этап 5).
    expect(after.contextTokens).toBe(result.after_tokens);
    expect(after.contextWindow).toBe(200_000);

    // Инвариант 27: сводка без истории.
    expect(published).toHaveLength(1);
    expect(published[0]!.id).toBe(sessionId);
    expect(published[0]!.messages).toBeUndefined();
    expect(events).toContain('context.summarization_applied');
  });

  it('нечего/нельзя сжимать → compressed false и машинная причина (не исключение)', async () => {
    const { sessionId, orchestrator } = await seed();
    withOptimizer(
      orchestrator,
      makeCompressionOptimizer({ failPrepare: new Error('No messages to compress') }),
    );

    const published: string[] = [];
    eventBus.subscribe(sessionId, (event) => published.push(event.type));

    const result = await orchestrator.compactSessionContext(sessionId);

    expect(result.compressed).toBe(false);
    expect(result.reason).toBeTruthy();
    expect(result.before_tokens).toBeGreaterThan(0);
    // История не тронута, session.updated не публикуется.
    const after = (await sessionManager.getSession(sessionId))!;
    expect(after.contextTokens).toBeUndefined();
    expect(published).not.toContain('session.updated');
  });

  it('сжатие выключено (режим none) → compressed false, reason mode_disabled, LLM не зовётся', async () => {
    const { sessionId, orchestrator } = await seed();
    const optimizer = makeCompressionOptimizer({ mode: null });
    withOptimizer(orchestrator, optimizer);

    const result = await orchestrator.compactSessionContext(sessionId);

    expect(result).toEqual({ compressed: false, before_tokens: 4 * 1000, reason: 'mode_disabled' });
    expect(optimizer.prepareCalls).toBe(0);
  });

  it('неизвестная сессия → compressed false, reason not_found', async () => {
    const { orchestrator } = await seed();

    const result = await orchestrator.compactSessionContext('missing-id');

    expect(result).toEqual({ compressed: false, reason: 'not_found' });
  });

  it('без оптимизатора сервис недоступен (штатный ответ, не падение)', async () => {
    const session = await sessionManager.createSession({ title: 'NoOpt' });
    const orchestrator = new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: makeCtxBuilder(),
      providerLoader: (name: string) => ({
        name,
        type: 'mockcounting',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'm',
      }) as unknown as ProviderConfig,
      defaultWorkingDir: tmpDir,
    });

    const result = await orchestrator.compactSessionContext(session.id);

    expect(result).toEqual({ compressed: false, reason: 'unavailable' });
  });
});
