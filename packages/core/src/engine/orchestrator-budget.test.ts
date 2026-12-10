/**
 * ADR-157: **мягкий** бюджет на границе шага — ход доигрывается, следующий не
 * стартует.
 *
 * Контракт (движок не рвёт ход):
 *   • `checkStep` на границе шага → модель получает уведомление «бюджет исчерпан,
 *     заверши работу» (отдельным сообщением запроса, **не** в историю);
 *   • после финала пишется durable-причина `budget_exhausted`
 *     (`appendStopRecord`) — следующая модель и UI видят, почему ход оборвался;
 *   • `status.queueStopped` выставлен — очередь ждёт человека, а не запускает
 *     следующий ход, который всё равно упрётся в лимит;
 *   • `recordStepUsage` получает расход шага (дельта-учёт: лимит видит трату
 *     текущего хода, не дожидаясь роллапа);
 *   • ошибка проверки бюджета ход не роняет и причину не пишет;
 *   • без шва бюджета поведение прежнее.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateId, MessageRole, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { ChatOptions, LLMMessage, SystemPromptInput } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import { createToolRegistry } from './tools/index.js';
import { createAgentRegistry } from './agents/index.js';
import type { BudgetStepVerdict } from '../budgets/types.js';

interface ScriptStep {
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  content?: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
}

/** Провайдер-скрипт: шаги отдаются по очереди, usage — из скрипта шага. */
class BudgetScriptProvider extends BaseProvider {
  private static _script: ScriptStep[] = [];
  private static _step = 0;
  static calls: Array<{ messages: LLMMessage[]; options?: ChatOptions }> = [];

  static configure(script: ScriptStep[]): void {
    this._script = script;
    this._step = 0;
    this.calls = [];
  }

  private _currentStep(): ScriptStep {
    const index = Math.min(
      BudgetScriptProvider._step,
      Math.max(0, BudgetScriptProvider._script.length - 1),
    );
    return BudgetScriptProvider._script[index] ?? {};
  }

  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return {
      content: 'done',
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(
    messages: LLMMessage[],
    _systemPrompt?: SystemPromptInput,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: unknown,
    options?: ChatOptions,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    BudgetScriptProvider.calls.push({ messages, ...(options ? { options } : {}) });
    const step = this._currentStep();
    const stepIndex = BudgetScriptProvider._step;
    const toolCalls = step.toolCalls?.map((call) => ({
      id: `call_${call.name}_${stepIndex}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    }));
    BudgetScriptProvider._step++;
    yield {
      content: step.content ?? '',
      isFinal: true,
      model: this.model,
      usage: step.usage ?? { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  getProviderName(): string {
    return 'budgetscript';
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

function makeUserMessage(content = 'выполни задачу'): Message {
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

const NOTICE = 'БЮДЖЕТ ИСЧЕРПАН: заверши работу и отчитайся';

function verdict(exceeded: 'soft' | 'hard' = 'soft'): BudgetStepVerdict {
  return {
    exceeded,
    notice: NOTICE,
    scope: 'user',
    period: 'day',
    limit: 1000,
    used: 1500,
    currency: 'USD',
  };
}

describe('ChatOrchestrator — мягкий бюджет (ADR-157)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let orchestrator: ChatOrchestrator;
  let eventBus: EventBus;
  let toolRegistry: ReturnType<typeof createToolRegistry>;
  let agentRegistry: ReturnType<typeof createAgentRegistry>;

  /** Шов бюджета текущего сценария: `null` — без бюджета (прежнее поведение). */
  type BudgetSeamOptions = {
    checkStep?: (input: { sessionId: string }) => Promise<BudgetStepVerdict | null>;
    recordStepUsage?: (input: {
      sessionId: string;
      tokens?: number;
      costByCurrency?: Record<string, number>;
    }) => void;
  };

  function buildOrchestrator(seam?: BudgetSeamOptions): ChatOrchestrator {
    return new ChatOrchestrator({
      sessionManager,
      eventBus,
      contextBuilder: makeCtxBuilder(),
      providerLoader: (name: string) => ({
        name,
        type: 'budgetscript',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'm',
      }) as unknown as import('@itphx/synth-shared').ProviderConfig,
      toolRegistry,
      agentRegistry,
      permissionConfig: { rules: {}, askTimeoutMs: 1000 },
      dataDir: tmpDir,
      defaultWorkingDir: tmpDir,
      ...(seam
        ? {
          budgets: {
            checkStep: seam.checkStep ?? (async () => null),
            recordStepUsage: seam.recordStepUsage ?? ((): void => {}),
          },
        }
        : {}),
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-budget-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    ProviderFactory.register('budgetscript', BudgetScriptProvider);
    toolRegistry = createToolRegistry();
    agentRegistry = createAgentRegistry(toolRegistry);
    orchestrator = buildOrchestrator();
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('budgetscript');
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Оркестратор с подключённым швом бюджета. */
  function withBudgets(seam: BudgetSeamOptions): void {
    orchestrator = buildOrchestrator(seam);
  }

  async function runTurn(sessionId: string): Promise<void> {
    const message = makeUserMessage();
    await sessionManager.addMessage(sessionId, message);
    const fresh = (await sessionManager.getSession(sessionId))!;
    const result = await orchestrator.createProcessMessage()(
      fresh,
      message,
      new AbortController().signal,
      () => {},
    );
    expect(result.error).toBeUndefined();
  }

  /** Запись причины остановки в истории (маркер `execution_stopped`). */
  async function stopRecords(sessionId: string) {
    const session = (await sessionManager.getSession(sessionId))!;
    return session.messages.filter((message) => message.metadata?.type === 'execution_stopped');
  }

  it('soft: ход доигрывается, уведомление уходит модели, пишется причина и queueStopped', async () => {
    withBudgets({ checkStep: async () => verdict('soft') });
    BudgetScriptProvider.configure([{ content: 'готово' }]);
    const session = await sessionManager.createSession({
      title: 'Budget',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    const after = (await sessionManager.getSession(session.id))!;
    // Ход доигран: финальный ответ модели в истории.
    const finalMessage = [...after.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT);
    expect(finalMessage?.content).toBe('готово');

    // Уведомление модели ушло отдельным сообщением запроса (в историю — нет).
    const lastRequest = BudgetScriptProvider.calls.at(-1)!;
    expect(lastRequest.messages.at(-1)?.content).toBe(NOTICE);
    expect(after.messages.some((m) => m.content === NOTICE)).toBe(false);

    // Durable-причина остановки: reason budget_exhausted + аддитивные детали.
    const records = await stopRecords(session.id);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toMatchObject({
      type: 'execution_stopped',
      reason: 'budget_exhausted',
      budget_scope: 'user',
      budget_period: 'day',
      budget_used: 1500,
      budget_currency: 'USD',
    });
    expect(records[0]!.content).toContain('budget_exhausted');
    expect(records[0]!.content).toContain('1500');
    expect(records[0]!.content).toContain('1000');
    expect(records[0]!.content).toContain('USD');

    // Очередь остановлена: следующий ход не стартует без человека.
    expect(after.status.queueStopped).toBe(true);
    expect(after.status.queueStoppedAt).toBeTruthy();
  });

  it('hard на границе шага: ход тоже доигрывается (отказ — только новым запросам)', async () => {
    withBudgets({ checkStep: async () => verdict('hard') });
    BudgetScriptProvider.configure([{ content: 'отчёт по сделанному' }]);
    const session = await sessionManager.createSession({
      title: 'BudgetHard',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    const after = (await sessionManager.getSession(session.id))!;
    const finalMessage = [...after.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT);
    expect(finalMessage?.content).toBe('отчёт по сделанному');
    expect((await stopRecords(session.id))[0]!.metadata).toMatchObject({
      reason: 'budget_exhausted',
      budget_scope: 'user',
    });
    expect(after.status.queueStopped).toBe(true);
  });

  it('уведомление уходит один раз за ход (не копится по шагам)', async () => {
    const checkStep = vi.fn(async () => verdict('soft'));
    withBudgets({ checkStep });
    // Два шага: первый — tool call, второй — финальный текст.
    BudgetScriptProvider.configure([
      { toolCalls: [{ name: 'todo_add', args: { todos: [{ content: 'шаг-1' }] } }] },
      { content: 'готово' },
    ]);
    const session = await sessionManager.createSession({
      title: 'BudgetOnce',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    // Проверка прекращается после первого вердикта: уведомление не копится
    // по шагам (повторные вставки засорили бы контекст).
    expect(checkStep).toHaveBeenCalledTimes(1);
    // В каждом запросе хода уведомление ровно одно.
    for (const call of BudgetScriptProvider.calls) {
      expect(call.messages.filter((m) => m.content === NOTICE)).toHaveLength(1);
    }
    expect(BudgetScriptProvider.calls.length).toBeGreaterThanOrEqual(2);
    expect(await stopRecords(session.id)).toHaveLength(1);
  });

  it('recordStepUsage получает расход шага (дельта-учёт во время хода)', async () => {
    const recordStepUsage = vi.fn();
    withBudgets({ checkStep: async () => null, recordStepUsage });
    BudgetScriptProvider.configure([
      { content: 'шаг', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    ]);
    const session = await sessionManager.createSession({
      title: 'BudgetUsage',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    expect(recordStepUsage).toHaveBeenCalled();
    const call = recordStepUsage.mock.calls[0]![0] as { sessionId: string; tokens?: number };
    expect(call.sessionId).toBe(session.id);
    // Суммарные токены шага = input + output (+ cache/reasoning при наличии).
    expect(call.tokens).toBe(15);
  });

  it('ошибка проверки бюджета не роняет ход и не пишет причину', async () => {
    withBudgets({
      checkStep: async () => { throw new Error('rollups unavailable'); },
    });
    BudgetScriptProvider.configure([{ content: 'готово' }]);
    const session = await sessionManager.createSession({
      title: 'BudgetBroken',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    const after = (await sessionManager.getSession(session.id))!;
    const finalMessage = [...after.messages].reverse().find((m) => m.role === MessageRole.ASSISTANT);
    expect(finalMessage?.content).toBe('готово');
    expect(await stopRecords(session.id)).toHaveLength(0);
    expect(after.status.queueStopped).toBeUndefined();
  });

  it('без шва бюджета поведение прежнее: ни уведомления, ни причины, ни queueStopped', async () => {
    BudgetScriptProvider.configure([{ content: 'готово' }]);
    const session = await sessionManager.createSession({
      title: 'NoBudget',
      userId: 'u1',
      settings: { provider: 'budgetscript', model: 'm', agentRole: 'fixer' },
    });

    await runTurn(session.id);

    const after = (await sessionManager.getSession(session.id))!;
    expect(after.messages.some((m) => m.content === NOTICE)).toBe(false);
    expect(await stopRecords(session.id)).toHaveLength(0);
    expect(after.status.queueStopped).toBeUndefined();
  });
});
