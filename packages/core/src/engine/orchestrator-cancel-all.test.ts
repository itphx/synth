/**
 * Graceful shutdown: `ChatOrchestrator.cancelAll` + `activeSessionIds`.
 *
 * Остановка инстанса должна отменять **все** активные ходы, а не только тот,
 * который знает UI: `cancel(streamId)` работает по одному стриму, перебора не
 * было. Здесь проверяется:
 * - `cancelAll` отменяет все зарегистрированные токены и возвращает их число;
 * - повторный вызов — `0` (токены снимаются самими ходами);
 * - `activeSessionIds` отдаёт сессии с идущими ходами (по ним shutdown ждёт
 *   снятия маркера `currentStream` и закрывает историю залипших);
 * - сбой отмены одного хода не мешает остальным и не бросает.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { ProjectStore } from '../storage/project-store.js';
import { EventBus } from '../events/bus.js';
import { createToolRegistry } from './tools/index.js';
import { ContextConfig } from './context/config.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { LLMMessage, CancellationToken } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import type { PermissionConfig, Message } from '@itphx/synth-shared';
import { generateId, MessageRole, nowISO, makeTextPart } from '@itphx/synth-shared';

function makeCtxBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: async () => 'system prompt',
    buildBaseBlocks: async () => [
      { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
    ],
  } as unknown as ContextBuilder;
}

function makeMessage(content = 'выполни задачу'): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'user',
    metadata: { stream_id: generateId() },
  };
}

/**
 * Провайдер, который отдаёт частичный текст и ждёт отмены: ход остаётся
 * активным, пока тест не позовёт `cancelAll` (как живой LLM-стрим).
 */
class MockBlockingProvider extends BaseProvider {
  /** Ход дошёл до провайдера (тест может звать `cancelAll`). */
  static started = false;

  async chat(
    _messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
  ): Promise<import('@itphx/synth-shared').LLMResponse> {
    return { content: 'Готово', model: this.model, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    cancellationToken?: CancellationToken,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    MockBlockingProvider.started = true;
    yield {
      content: 'Частичный ответ', isFinal: false,
      model: this.model, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
    // Ждём отмены: без неё ход не завершится (живой стрим).
    while (!cancellationToken?.cancelled) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  getProviderName(): string {
    return 'mockblocking';
  }
}

interface Harness {
  orchestrator: ChatOrchestrator;
  sessionManager: SessionManager;
  tmpDir: string;
  sessionId: string;
}

async function makeHarness(): Promise<Harness> {
  const tmpDir = await mkdtemp(join(tmpdir(), 'synth-cancel-all-'));
  const store = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(store);
  const eventBus = new EventBus();
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const project = projectStore.create('CancelAll', 'u1', { workspace: tmpDir });
  await projectStore.save(project);
  const orchestrator = new ChatOrchestrator({
    sessionManager,
    eventBus,
    contextBuilder: makeCtxBuilder(),
    providerLoader: (name: string) =>
      ({ name, type: 'mockblocking', baseUrl: '', apiKey: '', defaultModel: 'm' }) as unknown as import('@itphx/synth-shared').ProviderConfig,
    toolRegistry: createToolRegistry(),
    permissionConfig: { rules: {}, askTimeoutMs: 1000 } as PermissionConfig,
    projectStore,
    defaultWorkingDir: tmpDir,
    contextConfig: new ContextConfig({ userDataDir: join(tmpDir, 'context') }),
  });
  const session = await sessionManager.createSession({
    title: 'CancelAll',
    projectId: project.id,
    userId: 'u1',
    settings: { provider: 'mockblocking', model: 'm', systemPrompt: 'test', agentRole: 'fixer' },
  });
  await sessionManager.addMessage(session.id, makeMessage());
  return { orchestrator, sessionManager, tmpDir, sessionId: session.id };
}

/** Дождаться условия (без искусственных задержек в ассертах). */
async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('условие не выполнено за отведённое время');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('ChatOrchestrator.cancelAll: отмена всех активных ходов', () => {
  beforeEach(() => {
    ProviderFactory.register('mockblocking', MockBlockingProvider);
    MockBlockingProvider.started = false;
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mockblocking');
  });

  it('отменяет все зарегистрированные токены (2 стрима) и возвращает 2', async () => {
    const h = await makeHarness();
    const cancelled: string[] = [];
    const makeToken = (id: string): CancellationToken => {
      const token: CancellationToken = {
        cancelled: false,
        cancel: () => {
          token.cancelled = true;
          cancelled.push(id);
        },
      };
      return token;
    };
    const first = makeToken('stream-1');
    const second = makeToken('stream-2');
    h.orchestrator.registerCancelToken('stream-1', first);
    h.orchestrator.registerCancelToken('stream-2', second);

    expect(h.orchestrator.cancelAll('shutdown')).toBe(2);
    expect(first.cancelled).toBe(true);
    expect(second.cancelled).toBe(true);
    expect(cancelled).toEqual(['stream-1', 'stream-2']);

    // Токены снимаются самими ходами; повторный вызов отменять нечего.
    h.orchestrator.unregisterCancelToken('stream-1');
    h.orchestrator.unregisterCancelToken('stream-2');
    expect(h.orchestrator.cancelAll('shutdown')).toBe(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('сбой отмены одного хода не мешает остальным и не бросает', async () => {
    const h = await makeHarness();
    const healthy: CancellationToken = { cancelled: false, cancel: () => { healthy.cancelled = true; } };
    const broken: CancellationToken = {
      cancelled: false,
      cancel: () => { throw new Error('токен сломан'); },
    };
    h.orchestrator.registerCancelToken('broken', broken);
    h.orchestrator.registerCancelToken('healthy', healthy);

    // Считаются только успешно отменённые; исключение наружу не выходит.
    expect(h.orchestrator.cancelAll('shutdown')).toBe(1);
    expect(healthy.cancelled).toBe(true);

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('активный ход: activeSessionIds отдаёт сессию, cancelAll завершает ход, повтор — 0', async () => {
    const h = await makeHarness();
    const fresh = (await h.sessionManager.getSession(h.sessionId))!;
    const userMsg = fresh.messages.find((m) => m.role === MessageRole.USER)!;
    const processMessage = h.orchestrator.createProcessMessage();

    // Ход идёт: провайдер отдал частичный текст и ждёт отмены.
    const turn = processMessage(fresh, userMsg, new AbortController().signal, () => {});
    await waitFor(() => MockBlockingProvider.started);

    // Сессия с активным ходом — по ней shutdown ждёт снятия `currentStream`.
    expect(h.orchestrator.activeSessionIds()).toEqual([h.sessionId]);

    expect(h.orchestrator.cancelAll('shutdown')).toBe(1);
    await turn;

    // Ход завершился: карта «ход → сессия» очищена в `finally`.
    expect(h.orchestrator.activeSessionIds()).toEqual([]);
    expect(h.orchestrator.cancelAll('shutdown')).toBe(0);

    // Маркер активности снят — сессия не выглядит «идущей» после остановки.
    const meta = await h.sessionManager.getSessionMeta(h.sessionId);
    expect(meta?.currentStream).toBeUndefined();

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('нет активных ходов — activeSessionIds пуст, cancelAll возвращает 0', async () => {
    const h = await makeHarness();

    expect(h.orchestrator.activeSessionIds()).toEqual([]);
    expect(h.orchestrator.cancelAll('shutdown')).toBe(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });
});
