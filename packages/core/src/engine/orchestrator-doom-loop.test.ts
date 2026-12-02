/**
 * Doom-loop: настраиваемый режим (`llm.doomLoop.mode`: `soft` | `hard`).
 *
 * `soft` (дефолт) — прежнее поведение: повторный одинаковый вызов не исполняется,
 * в историю уходит сообщение `tool.doom_loop`, ход продолжается.
 *
 * `hard` — ход **останавливается** с причиной `internal` (она `resumable` в
 * таблице причин остановки: пользователь продолжает «Продолжить»/resume):
 * durable-запись `execution_stopped` с `reason: 'internal'` и аддитивным
 * `metadata.doom_loop = { tool, count }`, `error` — «doom loop: N одинаковых
 * вызовов подряд». Пара assistant(tool_calls) → tool при этом не рвётся.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Message, ToolDefinition } from '@itphx/synth-shared';
import { generateId, MessageRole, makeTextPart, nowISO } from '@itphx/synth-shared';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { ChatOptions, LLMMessage, SystemPromptInput } from '../providers/base.js';
import { MAX_DOOM_LOOP_COUNT, type DoomLoopMode } from './llm-error.js';
import { STOP_MESSAGE_TYPE } from './stop-reason.js';
import type { ContextBuilder } from './context/builder.js';
import { createToolRegistry } from './tools/index.js';
import { createAgentRegistry } from './agents/index.js';

interface ScriptStep {
  content?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
}

/** Провайдер по скрипту: шаг N отдаёт шаг N (последний повторяется). */
class DoomScriptProvider extends BaseProvider {
  private static _script: ScriptStep[] = [];
  private static _step = 0;

  static configure(script: ScriptStep[]): void {
    this._script = script;
    this._step = 0;
  }

  private _currentStep(): ScriptStep {
    const idx = Math.min(
      DoomScriptProvider._step,
      Math.max(0, DoomScriptProvider._script.length - 1),
    );
    return DoomScriptProvider._script[idx] ?? {};
  }

  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return {
      content: 'done',
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: SystemPromptInput,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: unknown,
    _options?: ChatOptions,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    const step = this._currentStep();
    const stepIndex = DoomScriptProvider._step;
    const toolCalls = step.toolCalls?.map((t) => ({
      id: `call_${t.name}_${stepIndex}`,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.args) },
    }));
    DoomScriptProvider._step++;
    yield {
      content: step.content ?? '',
      isFinal: true,
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls,
    };
  }

  getProviderName(): string {
    return 'doomloop';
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

describe('ChatOrchestrator — режим doom-loop (llm.doomLoop.mode)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let orchestrator: ChatOrchestrator;
  let noopCalls: number;

  function buildOrchestrator(mode?: DoomLoopMode): ChatOrchestrator {
    const toolRegistry = createToolRegistry();
    noopCalls = 0;
    // Мутирующий (не read-only) тул: ровно такие под защитой от зацикливания.
    toolRegistry.register({
      name: 'noop',
      description: 'noop',
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async () => {
        noopCalls += 1;
        return { content: 'ok' };
      },
    } as unknown as ToolDefinition);
    return new ChatOrchestrator({
      sessionManager,
      eventBus: new EventBus(),
      contextBuilder: makeCtxBuilder(),
      providerLoader: (name: string) => ({
        name,
        type: 'doomloop',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'm',
      }) as unknown as import('@itphx/synth-shared').ProviderConfig,
      toolRegistry,
      agentRegistry: createAgentRegistry(toolRegistry),
      permissionConfig: { rules: { '*': 'allow' }, askTimeoutMs: 1000 },
      dataDir: tmpDir,
      defaultWorkingDir: tmpDir,
      ...(mode ? { doomLoopMode: mode } : {}),
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doom-loop-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    ProviderFactory.register('doomloop', DoomScriptProvider);
    DoomScriptProvider.configure([{ content: 'ответ' }]);
    orchestrator = buildOrchestrator();
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('doomloop');
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createSession(title: string): Promise<string> {
    const session = await sessionManager.createSession({
      title,
      userId: 'u1',
      settings: { provider: 'doomloop', model: 'm', agentRole: 'fixer' },
    });
    return session.id;
  }

  async function runTurn(sessionId: string): Promise<{ error?: string; errorType?: string; canRetry?: boolean }> {
    const msg = makeUserMessage();
    await sessionManager.addMessage(sessionId, msg);
    const fresh = (await sessionManager.getSession(sessionId))!;
    return orchestrator.createProcessMessage()(
      fresh, msg, new AbortController().signal, () => {},
    );
  }

  async function messagesOf(sessionId: string): Promise<Message[]> {
    return (await sessionManager.getSession(sessionId))!.messages;
  }

  function stopRecords(messages: Message[]): Message[] {
    return messages.filter((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
  }

  /** Три одинаковых вызова подряд и финальный текстовый ответ. */
  function sameCallScript(): ScriptStep[] {
    return [
      { toolCalls: [{ name: 'noop', args: { a: 1 } }] },
      { toolCalls: [{ name: 'noop', args: { a: 1 } }] },
      { toolCalls: [{ name: 'noop', args: { a: 1 } }] },
      { content: 'итог' },
    ];
  }

  it('soft (дефолт): сообщение tool.doom_loop, ход продолжается и завершается успехом', async () => {
    DoomScriptProvider.configure(sameCallScript());
    const sessionId = await createSession('DoomSoft');

    const result = await runTurn(sessionId);

    expect(result.error).toBeUndefined();
    // Первые MAX_DOOM_LOOP_COUNT-1 вызовов исполнились, третий — заблокирован.
    expect(noopCalls).toBe(MAX_DOOM_LOOP_COUNT - 1);
    const all = await messagesOf(sessionId);
    // Прежнее поведение: пара tool-сообщений на каждый вызов, включая doom.
    const doomToolMessages = all.filter(
      (m) => m.role === MessageRole.TOOL && m.content.includes('Loop broken'),
    );
    expect(doomToolMessages).toHaveLength(1);
    // Записи терминальной остановки нет — ход дошёл до конца.
    expect(stopRecords(all)).toHaveLength(0);
  });

  it('hard: ход останавливается с stop_reason internal и metadata.doom_loop', async () => {
    orchestrator = buildOrchestrator('hard');
    DoomScriptProvider.configure(sameCallScript());
    const sessionId = await createSession('DoomHard');

    const result = await runTurn(sessionId);

    // Терминальный исход: ошибка типа `internal`, авторетраи выключены
    // («Продолжить» — за человеком, причина `internal` в UI resumable).
    expect(result.error).toContain(`doom loop: ${MAX_DOOM_LOOP_COUNT} одинаковых вызовов подряд`);
    expect(result.errorType).toBe('internal');
    expect(result.canRetry).toBe(false);
    // Инструмент не исполнялся на doom-вызове (как и в soft).
    expect(noopCalls).toBe(MAX_DOOM_LOOP_COUNT - 1);

    const all = await messagesOf(sessionId);
    const records = stopRecords(all);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toMatchObject({
      reason: 'internal',
      doom_loop: { tool: 'noop', count: MAX_DOOM_LOOP_COUNT },
      retryable: true,
    });
    expect(records[0]!.content).toContain('reason="internal"');

    // Пара assistant(tool_calls) → tool не порвана: doom-вызов получил
    // tool-результат до остановки хода.
    const doomToolMessages = all.filter(
      (m) => m.role === MessageRole.TOOL && m.content.includes('Loop broken'),
    );
    expect(doomToolMessages).toHaveLength(1);
  });
});
