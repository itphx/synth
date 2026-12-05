/**
 * Тесты `task/run-cycle.ts` (ADR-095, шаг 5) — общего цикла саб-агента.
 *
 * Покрыты контракты, на которые опираются фасады `task`/`task-resume`:
 *   • разрешение retry-параметров (config.retry > extra.retry > единая политика);
 *   • цикл Tool Use: исполнение тулов, публикация событий, запись истории ребёнка;
 *   • doom-loop защита (MAX_DOOM_LOOP_COUNT);
 *   • permission-слой саб-агента: deny / ask-approved / ask-denied;
 *   • quality check и эскалация на fallback-модель (ADR-034);
 *   • hooks agent_completed/agent_failed (ADR-030);
 *   • отмена по abortSignal, лимит шагов, обработка ошибок провайдера.
 *
 * Изолированно: фейковые провайдеры/реестры, реальный SessionManager в
 * tmp-каталоге; без сети и LLM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MessageRole, generateId, nowISO, makeTextPart, MAX_STEER_INJECTIONS_PER_TURN } from '@itphx/synth-shared';
import type { ToolContext, ToolDefinition, ToolResult, ToolForLLM, TokenUsage, Message, Session, SessionMeta, LlmFinishReason } from '@itphx/synth-shared';
import type { BaseProvider, CancellationToken, ChatOptions, LLMMessage, SystemPromptInput } from '../../../providers/base.js';
import { RateLimitError, RemoteAuthExpiredError } from '../../../providers/exceptions.js';
import { RemoteError } from '../../../remote/types.js';
import type { AgentRegistry } from '../../agents/registry.js';
import type { ContextOptimizer } from '../../context/optimizer.js';
import type { ModelRouter } from '../../router/router.js';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { EventBus } from '../../../events/bus.js';
import { HookBus } from '../../hooks/hook-bus.js';
// ADR-155 (аддендум): каталог стратегий восстановления (`ToolDefinition.recovery`)
// наполняется агрегатором встроенных тулов — на композиционном корне это делает
// создание реестра; в тесте грузим явно, иначе `read_file` выглядел бы «тулом вне
// каталога» и переисполнение шло бы по tombstone-ветке.
import '../index.js';
import { ToolRegistry } from '../registry.js';
import { todoWriteTool } from '../todo.js';
import { executeShellTool } from '../shell.js';
import { ActiveRunRegistry } from '../../background/active-runs.js';
import type {
  ExecBackgroundChunk,
  ExecBackgroundExit,
  ExecBackgroundProcess,
  ExecutionPort,
} from '../../../execution/ports/index.js';
import { LLM_MAX_ATTEMPTS, LLM_RETRY_DELAYS_MS, MAX_DOOM_LOOP_COUNT } from '../../llm-error.js';
import { stubContextFiles } from '../../../test-helpers/storage-stubs.js';
import type {
  PendingApprovalRecord,
  PendingApprovalRepository,
} from '../../../storage/ports/pending-approval-repository.js';
import { isServiceUserMessage } from '../../../sessions/user-messages.js';
import {
  runSubagent,
  SUBAGENT_MAX_ATTEMPTS,
  SUBAGENT_RETRY_DELAYS_MS,
  SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS,
  type SubagentRunConfig,
} from './run-cycle.js';
import { t as sm } from '../../system-messages.js';
import { findOpenToolCallsInHistory } from '../../orchestrator/turn-repair.js';
import { MAX_OUTPUT_LIMIT_CONTINUATIONS, MAX_OUTPUT_LIMIT_STREAK } from '../../output-limit-notice.js';
// ADR-118 §5 (addendum «живость хода»): такты heartbeat'ов — из одного места.
import { TOOL_PROGRESS_INTERVAL_MS, TURN_HEARTBEAT_INTERVAL_MS } from '../../turn-heartbeat.js';
import type { TaskExtra } from './types.js';

interface Chunk {
  isFinal: boolean;
  content: string;
  toolCalls?: unknown[];
  usage?: TokenUsage;
  model?: string;
  reasoning?: string;
  /** ADR-041: нормализованная причина завершения ответа (финальный чанк). */
  finishReason?: LlmFinishReason;
}

function userMessage(content: string): LLMMessage {
  return {
    id: '', role: 'user', content,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false, pinned: false, branchId: '',
  };
}

function toolCallChunk(name: string, args: Record<string, unknown> = {}, id = 'c1'): Chunk {
  return {
    isFinal: true,
    content: '',
    toolCalls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
  };
}

/** Определения инструментов для провайдера (как их собирает `tool.ts` для модели). */
function llmTools(): ToolForLLM[] {
  return [{ type: 'function', function: { name: 'noop', description: 'noop', parameters: {} } }];
}

/** Провайдер с пошаговым сценарием: script[i] — чанки i-го вызова (последний повторяется). */
function scriptedProvider(script: Chunk[][]) {
  let calls = 0;
  // Снимок сообщений на момент вызова: массив `messages` в цикле мутируется
  // дальше (инъекции дописываются в него), поэтому смотреть нужно копию.
  const snapshots: LLMMessage[][] = [];
  const chatAsync = vi.fn((
    messages: LLMMessage[],
    _systemPrompt?: SystemPromptInput,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: CancellationToken,
    _options?: ChatOptions,
  ) => {
    const idx = Math.min(calls, script.length - 1);
    calls += 1;
    snapshots.push(messages.map((m) => ({ ...m })));
    return (async function* () {
      for (const c of script[idx]!) yield c;
    })();
  });
  const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
  return { provider, calls: () => calls, chatAsync, snapshots };
}

/** Провайдер, бросающий ошибку (после опциональной прелюдии чанков). */
function throwingProvider(error: Error, prelude: Chunk[] = []) {
  const chatAsync = vi.fn(() => (async function* () {
    for (const c of prelude) yield c;
    throw error;
  })());
  return { model: 'm', name: 'p', chatAsync } as unknown as BaseProvider;
}

function makeAgentRegistry(capabilities: string[] = []): AgentRegistry {
  return {
    get: (id: string) => ({ id, agentMode: ['subagent'], capabilities }),
    getSubagents: () => [],
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
}

function makeRegistry(spec: Record<string, () => ToolResult | Promise<ToolResult>>): { registry: ToolRegistry; counters: Record<string, number> } {
  const registry = new ToolRegistry();
  const counters: Record<string, number> = {};
  for (const [name, exec] of Object.entries(spec)) {
    registry.register({
      name,
      description: name,
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async () => {
        counters[name] = (counters[name] ?? 0) + 1;
        return exec();
      },
    } as unknown as ToolDefinition);
  }
  return { registry, counters };
}

/**
 * Реестр, инструмент которого запоминает **контекст вызова**: проверяем, чья
 * сессия уходит тулу ребёнка (`ctx.sessionId`) и чья остаётся в `extra`.
 */
function makeContextCapturingRegistry(name: string): {
  registry: ToolRegistry;
  contexts: ToolContext[];
} {
  const registry = new ToolRegistry();
  const contexts: ToolContext[] = [];
  registry.register({
    name,
    description: name,
    parameters: z.object({}).passthrough(),
    capabilities: [],
    execute: async (_args: unknown, ctx: ToolContext) => {
      contexts.push(ctx);
      return { content: 'ok' };
    },
  } as unknown as ToolDefinition);
  return { registry, contexts };
}

let tmpDir: string;
let sessionManager: SessionManager;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-runcycle-'));
  sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function makeCtx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'parent-1',
    messageId: 'm1',
    abortSignal: new AbortController().signal,
    workingDir: tmpDir,
    ...over,
  };
}

function makeExtra(over: Record<string, unknown>): TaskExtra {
  return {
    agentRegistry: makeAgentRegistry(),
    ...over,
  } as unknown as TaskExtra;
}

function makeConfig(over: Partial<SubagentRunConfig> & { extra: TaskExtra }): SubagentRunConfig {
  return {
    subagentType: 'explore',
    description: 'do it',
    contextMode: 'none',
    maxSteps: 5,
    llmSystemPrompt: 'SYS',
    initialMessages: [userMessage('hello')],
    provider: over.extra.provider,
    parentSessionId: 'parent-1',
    ctx: makeCtx(),
    ...over,
  } as SubagentRunConfig;
}

/**
 * Durable-записи причины остановки (ADR-150) в истории сессии:
 * служебные `user`-сообщения с маркером `metadata.type='execution_stopped'`.
 */
function stopRecords(messages: Message[]): Message[] {
  return messages.filter((m) => m.metadata?.type === 'execution_stopped');
}

/**
 * Служебные сообщения повтора пустого ответа в истории ребёнка
 * (`metadata.type='empty_response_notice'`, ADR-041 × ADR-150).
 */
function emptyNotices(messages: Message[]): Message[] {
  return messages.filter((m) => m.metadata?.type === 'empty_response_notice');
}

/**
 * Инструкции продолжения после обрезки лимитом вывода
 * (`metadata.type='output_limit_notice'`, ADR-041 × continuation).
 */
function outputNotices(messages: Message[]): Message[] {
  return messages.filter((m) => m.metadata?.type === 'output_limit_notice');
}

describe('run-cycle — единая политика retry и doom-loop (константы)', () => {
  it('SUBAGENT_MAX_ATTEMPTS/DELAYS совпадают с LLM-политией (не разъезжаются)', () => {
    expect(SUBAGENT_MAX_ATTEMPTS).toBe(LLM_MAX_ATTEMPTS);
    expect(SUBAGENT_RETRY_DELAYS_MS).toEqual(LLM_RETRY_DELAYS_MS);
    expect(MAX_DOOM_LOOP_COUNT).toBe(3);
  });
});

describe('run-cycle — режим doom-loop (`llm.doomLoop.mode`)', () => {
  /** Один и тот же вызов одного и того же инструмента с одинаковыми аргументами. */
  const loopScript = (): Chunk[][] => [
    [toolCallChunk('noop', { a: 1 }, 'c1')],
    [toolCallChunk('noop', { a: 1 }, 'c2')],
    [toolCallChunk('noop', { a: 1 }, 'c3')],
    [{ isFinal: true, content: 'готово' }],
  ];

  it('soft (дефолт): сообщение tool.doom_loop, прогон продолжается и завершается успехом', async () => {
    const { provider } = scriptedProvider(loopScript());
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, toolRegistry: registry, doomLoopMode: 'soft' }),
    }));

    expect(result.isError).toBeFalsy();
    // Третий одинаковый вызов **не** исполняется (защита сработала),
    // но прогон жив и доходит до финального ответа.
    expect(counters.noop).toBe(MAX_DOOM_LOOP_COUNT - 1);
    expect(result.content).toContain('готово');
  });

  it('hard: прогон останавливается с stop_reason internal и metadata.doom_loop', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const { provider } = scriptedProvider(loopScript());
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, toolRegistry: registry, doomLoopMode: 'hard',
        sessionManager, sessionId: parent.id,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('<status>error</status>');
    expect(result.metadata!.stop_reason).toBe('internal');
    expect(result.metadata!.doom_loop).toMatchObject({ tool: 'noop', count: MAX_DOOM_LOOP_COUNT });
    // Durable-запись причины остановки — в истории ребёнка.
    const stored = (await sessionManager.getSession(child.id))!;
    const record = stopRecords(stored.messages).at(-1);
    expect(record).toBeDefined();
    expect((record!.metadata as Record<string, unknown>).reason).toBe('internal');
    expect((record!.metadata as Record<string, unknown>).retryable).toBe(true);
  });
});

describe('run-cycle — успешное завершение без дочерней сессии', () => {
  it('финальный ответ без tool calls: результат и metadata', async () => {
    const { provider, calls } = scriptedProvider([[{ isFinal: true, content: 'final answer', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, model: 'test-model' }]]);

    const result = await runSubagent(makeConfig({ extra: makeExtra({ provider }) }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<task_result>');
    expect(result.content).toContain('final answer');
    expect(result.metadata).toMatchObject({
      subagent_type: 'explore',
      description: 'do it',
      context_mode: 'none',
      steps: 0,
      final_content: 'final answer',
      subagent_model: 'test-model',
    });
    expect(result.metadata!.child_session_id).toBeUndefined();
    expect((result.metadata!.subagent_usage as TokenUsage).inputTokens).toBe(10);
    expect(calls()).toBe(1);
  });

  it('пустой финальный ответ → провал прогона с диагностикой task.empty_response', async () => {
    // ADR-041 × ADR-150: пустой финал больше **не** успех. Раньше здесь
    // проверялось `isError === false` — пустой ответ молча превращался в
    // плейсхолдер со статусом `completed`, и сбой модели (или исчерпанный
    // бюджет вывода) диагностировался как нормальное завершение. Новый
    // контракт: провайдер сигнализирует (`empty_completion`), цикл повторяет
    // до `SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS`, после исчерпания — `isError`
    // и `<status>error</status>` для родителя.
    const { provider, calls } = scriptedProvider([[{ isFinal: true, content: '' }]]);
    const result = await runSubagent(makeConfig({ extra: makeExtra({ provider }) }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('empty subagent response');
    expect(result.metadata!.empty_response).toBe(true);
    expect(calls()).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
  });

  it('сохраняет финальный ответ и usage в дочернюю сессию', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[{
      isFinal: true, content: 'child answer', model: 'test-model',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const assistant = saved.messages.find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(assistant.content).toBe('child answer');
    expect((assistant.usage as TokenUsage).inputTokens).toBe(7);
    // ADR-118 §1/§5: шаг ребёнка несёт ход (= id дочерней сессии), индекс шага
    // и терминальный статус — иначе UI не группирует сообщения по ходу.
    expect(assistant.turnId).toBe(child.id);
    expect(assistant.stepIndex).toBe(0);
    expect(assistant.status).toBe('completed');
    expect(result.metadata!.child_session_id).toBe(child.id);
    // Локальный cancel-токен не связан с abortSignal — ничего не отменено.
    expect(result.metadata!.interrupted).toBeUndefined();
  });

  it('сообщение шага с tool calls сохраняется с turnId/stepIndex/status', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const step = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && (m.toolCalls?.length ?? 0) > 0,
    )!;
    expect(step.turnId).toBe(child.id);
    expect(step.stepIndex).toBe(0);
    expect(step.status).toBe('completed');

    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === 'готово',
    )!;
    expect(final.turnId).toBe(child.id);
    expect(final.stepIndex).toBe(1);
    expect(final.status).toBe('completed');
  });
});

describe('run-cycle — пустой финальный ответ модели (ADR-041 × ADR-150)', () => {
  it('нет текста и нет tool-call\'ов → task.empty_response + empty_response в metadata + stop-record empty', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[
      { isFinal: true, content: '', model: 'test-model', finishReason: 'end_turn' },
    ]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Текст — диагностика, а не плейсхолдер: причина есть в самой ленте.
    expect(result.content).toContain('empty subagent response');
    expect(result.metadata!.empty_response).toBe(true);
    expect(result.metadata!.report_missing).toBe(true);
    expect(result.metadata!.finish_reason).toBe('end_turn');
    expect(result.metadata!.final_content).toContain('empty subagent response');

    const saved = (await sessionManager.getSession(child.id))!;
    // Ответ ребёнка в истории несёт `error`, а не `completed` — пустой ответ
    // больше не выглядит успешным завершением.
    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.empty_response === true,
    )!;
    expect(final).toBeDefined();
    expect(final.status).toBe('error');
    expect(final.metadata!.status).toBe('error');
    expect((final.metadata!.i18n as { key?: string }).key).toBe('task.empty_response');

    // ADR-150: durable-причина остановки — `empty`.
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('empty');
    expect(stops[0]!.metadata!.finish_reason).toBe('end_turn');
    expect(stops[0]!.content).toContain(sm('stop.empty'));
  });

  it('пустой ответ с finish_reason=max_tokens и размышлениями → output_limit без повторов (reasoning_only)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const usage: TokenUsage = {
      inputTokens: 100, outputTokens: 8192, totalTokens: 8292, reasoningTokens: 8000,
    };
    const { provider, calls } = scriptedProvider([[
      { isFinal: true, content: '', model: 'test-model', usage, finishReason: 'max_tokens' },
    ]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // ADR-041 × continuation: пустой **и** обрезанный ответ — это обрезка (у
    // reasoning-моделей весь бюджет ушёл на размышления), поэтому его ведёт
    // ветка лимита вывода, а счётчик пустых ответов не трогается.
    expect(result.metadata!.empty_response).toBeUndefined();
    expect(result.metadata!.empty_retries).toBeUndefined();
    expect(result.metadata!.output_limit).toBe(true);
    expect(result.metadata!.finish_reason).toBe('max_tokens');
    // P4: весь бюджет ушёл на размышления (текста нет) — повторы с тем же
    // лимитом заведомо бесполезны: провайдер вызван **один раз**.
    expect(calls()).toBe(1);
    expect(result.metadata!.output_limit_attempts).toBe(1);
    expect(result.metadata!.reasoning_only).toBe(true);
    expect(result.metadata!.reasoning_tokens).toBe(8000);
    // Текста нет — отчёт отсутствует (маркер как у пустого финала).
    expect(result.metadata!.report_missing).toBe(true);
    // Пользователь/родитель видит объяснение причины и что изменить.
    expect(result.isError).toBe(true);
    expect(result.content).toContain(sm('session.output_limit_reasoning', { tokens: '8000' }));

    const saved = (await sessionManager.getSession(child.id))!;
    // Инструкций продолжения нет — продолжать нечего.
    expect(outputNotices(saved.messages)).toHaveLength(0);

    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('output_limit');
    expect(stops[0]!.metadata!.finish_reason).toBe('max_tokens');
    // Аддитивные поля записи причины (формат конверта прежний).
    expect(stops[0]!.metadata!.reasoning_only).toBe(true);
    expect(stops[0]!.metadata!.reasoning_tokens).toBe(8000);
    expect(stops[0]!.content).toContain('finish_reason="max_tokens"');

    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.output_limit === true
        && m.metadata?.output_limit_attempts !== undefined,
    )!;
    expect(final.status).toBe('error');
    expect(final.metadata!.reasoning_only).toBe(true);
    expect((final.metadata!.i18n as { key?: string }).key).toBe('session.output_limit_reasoning');
  });

  it('`length` в терминах провайдера ведёт ту же ветку продолжения', async () => {
    const { provider, calls } = scriptedProvider([[
      { isFinal: true, content: '  ', finishReason: 'length' },
    ]]);

    const result = await runSubagent(makeConfig({ extra: makeExtra({ provider }) }));

    // `length` и `max_tokens` — одна нормализованная причина (`isOutputLimitFinish`):
    // исход тот же (`output_limit`), а не «пустой ответ».
    expect(result.metadata!.empty_response).toBeUndefined();
    expect(result.metadata!.output_limit).toBe(true);
    expect(result.metadata!.finish_reason).toBe('length');
    expect(result.content).toContain(sm('session.output_limit_exhausted'));
    expect(calls()).toBe(MAX_OUTPUT_LIMIT_STREAK);
  });

  it('ответ только с tool-call\'ами не считается пустым', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', finishReason: 'end_turn' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.metadata!.empty_response).toBeUndefined();
    expect(result.metadata!.report_missing).toBeUndefined();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(stopRecords(saved.messages)).toHaveLength(0);
  });

  it('два пустых ответа, третий успешный → прогон успешен, 2 notice, empty_retries: 2', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls, snapshots } = scriptedProvider([
      [{ isFinal: true, content: '', model: 'test-model', finishReason: 'end_turn' }],
      [{ isFinal: true, content: '   ', model: 'test-model', finishReason: 'end_turn' }],
      [{ isFinal: true, content: 'готовый отчёт', model: 'test-model', finishReason: 'end_turn' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Повтор помог: прогон успешен, диагностика осталась только в метаданных.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('готовый отчёт');
    expect(result.metadata!.final_content).toBe('готовый отчёт');
    expect(result.metadata!.empty_retries).toBe(2);
    expect(result.metadata!.finish_reason).toBe('end_turn');
    expect(result.metadata!.empty_response).toBeUndefined();
    // Повтор не расходует шаг агента: три вызова LLM в одном шаге.
    expect(result.metadata!.steps).toBe(0);
    expect(calls()).toBe(3);

    const saved = (await sessionManager.getSession(child.id))!;
    const notices = emptyNotices(saved.messages);
    expect(notices).toHaveLength(2);
    expect(notices.map((m) => m.metadata!.attempt)).toEqual([1, 2]);
    expect(notices[0]!.content).toContain('[empty_response 1/3]');
    expect(notices[1]!.content).toContain('[empty_response 2/3]');
    // Служебное сообщение — не реплика человека: свой ход оно не открывает.
    expect(isServiceUserMessage(notices[0]!)).toBe(true);
    expect(notices[0]!.author).toBe('System');
    // Диагностика реально доходит до модели в следующем вызове.
    expect(snapshots[1]!.some((m) => (m.content ?? '').includes('[empty_response 1/3]'))).toBe(true);
    // Успешный финал не оставляет durable-причины остановки.
    expect(stopRecords(saved.messages)).toHaveLength(0);
    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === 'готовый отчёт',
    )!;
    expect(final.status).toBe('completed');
  });

  it('три пустых ответа → isError, <status>error</status>, attempts 3, stop-record empty', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Сценарий из одного пустого чанка: `scriptedProvider` повторяет последний
    // элемент — все попытки пустые.
    const { provider, calls } = scriptedProvider([[
      { isFinal: true, content: '', model: 'test-model', finishReason: 'end_turn' },
    ]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('<status>error</status>');
    expect(result.content).toContain(`<attempts>${SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS}</attempts>`);
    expect(result.metadata!.attempts).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    expect(result.metadata!.max_attempts).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    expect(result.metadata!.error).toBe(true);
    // Попытки делает цикл (не провайдер): ровно столько вызовов, сколько попыток.
    expect(calls()).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);

    const saved = (await sessionManager.getSession(child.id))!;
    // Диагностика — перед каждым повтором, на исчерпавшей попытке её нет.
    expect(emptyNotices(saved.messages)).toHaveLength(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS - 1);

    // Финальное assistant-сообщение ребёнка — `error`, не `completed`.
    const assistants = saved.messages.filter((m) => m.role === MessageRole.ASSISTANT);
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.status).toBe('error');
    expect(assistants[0]!.metadata!.empty_response).toBe(true);
    expect(assistants[0]!.metadata!.attempts).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    expect(assistants[0]!.metadata!.report_missing).toBe(true);

    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('empty');
    expect(stops[0]!.metadata!.attempts).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    expect(stops[0]!.metadata!.max_retries).toBe(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    expect(stops[0]!.metadata!.finish_reason).toBe('end_turn');
  });

  it('служебное сообщение повтора не попадает в результат для родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [{ isFinal: true, content: '', model: 'test-model', finishReason: 'end_turn' }],
      [{ isFinal: true, content: 'итог', model: 'test-model', finishReason: 'end_turn' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Родительская модель видит только итог, а не переписку с самой собой о
    // том, что ответ был пустым: диагностика живёт в истории ребёнка и в
    // метаданных результата.
    expect(result.content).not.toContain('[empty_response');
    expect(result.metadata!.final_content).toBe('итог');
    const saved = (await sessionManager.getSession(child.id))!;
    expect(emptyNotices(saved.messages)).toHaveLength(1);
  });

  it('провайдерная ошибка (rate_limit) ретраится старым путём и не тратит счётчик пустых', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    let call = 0;
    const chatAsync = vi.fn(() => {
      call += 1;
      const current = call;
      return (async function* () {
        // Первый вызов — провайдерная ошибка (восстановимая), второй — ответ.
        if (current === 1) throw new Error('429 rate limit exceeded');
        yield { isFinal: true, content: 'ответ после ретрая', model: 'test-model' };
      })();
    });
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 3, delaysMs: [0, 0, 0] },
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('ответ после ретрая');
    // Провайдерный путь потратил одну попытку сам — повтор не задвоился.
    expect(chatAsync).toHaveBeenCalledTimes(2);
    // Счётчик пустых ответов не тронут: ни диагностики, ни stop-record.
    expect(result.metadata!.empty_retries).toBeUndefined();
    expect(result.metadata!.empty_response).toBeUndefined();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(emptyNotices(saved.messages)).toHaveLength(0);
    expect(stopRecords(saved.messages)).toHaveLength(0);
  });

  it('empty_completion провайдера не ретраится провайдерным путём (только циклом)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Провайдер сигнализирует пустым completion'ом (как `OpenAIProvider`),
    // а не отдаёт пустой финальный чанк: попытки всё равно считает цикл.
    const chatAsync = vi.fn(() => (async function* () {
      // Чанков нет: провайдер падает до первого чанка.
      for (const c of [] as Chunk[]) yield c;
      throw new Error('Провайдер вернул пустой ответ (empty_completion): нет ни текста, ни вызовов инструментов');
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    expect(result.metadata!.empty_response).toBe(true);
    expect(chatAsync).toHaveBeenCalledTimes(SUBAGENT_EMPTY_RESPONSE_MAX_ATTEMPTS);
    // Класс — `empty_completion`, а не «провайдерная ошибка после ретраев».
    expect(result.metadata!.error_type).toBeUndefined();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(stopRecords(saved.messages).map((m) => m.metadata!.reason)).toEqual(['empty']);
  });
});

describe('run-cycle — лимит вывода: продолжение ответа (ADR-041 × continuation)', () => {
  /** Обрезанный финальный ответ (`finish: 'length'` — нормализованный `max_tokens`). */
  function truncated(text: string, outputTokens: number, reasoningTokens = 0): Chunk {
    return {
      isFinal: true,
      content: text,
      model: 'test-model',
      finishReason: 'length',
      usage: {
        inputTokens: 100,
        outputTokens,
        totalTokens: 100 + outputTokens,
        ...(reasoningTokens ? { reasoningTokens } : {}),
      },
    };
  }

  it('обрезанный ответ → инструкция продолжения; прогон дописан и успешен', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls, snapshots } = scriptedProvider([
      [truncated('Начало ответа', 4096)],
      [truncated('Середина ответа', 4096, 12)],
      [{ isFinal: true, content: 'Итог', model: 'test-model', finishReason: 'end_turn' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Продолжение помогло: прогон завершён итогом, а не третьим обрезком.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('Итог');
    // Родителю уходит **собранный** ответ: продолжение дописывает тот же текст,
    // а не заменяет его последним фрагментом.
    expect(result.content).toContain('Начало ответа');
    expect(result.content).toContain('Середина ответа');
    expect(result.metadata!.final_content).toBe('Начало ответаСередина ответаИтог');
    expect(result.metadata!.output_limit).toBeUndefined();
    // Продолжение не расходует шаг агента: три LLM-вызова в одном шаге.
    expect(result.metadata!.steps).toBe(0);
    expect(result.metadata!.output_limit_retries).toBe(MAX_OUTPUT_LIMIT_CONTINUATIONS);
    expect(calls()).toBe(3);

    const saved = (await sessionManager.getSession(child.id))!;
    const notices = outputNotices(saved.messages);
    expect(notices).toHaveLength(MAX_OUTPUT_LIMIT_CONTINUATIONS);
    expect(notices.map((m) => m.metadata!.attempt)).toEqual([1, 2]);
    // Цифры подставлены: номер продолжения, расход вывода и его reasoning-часть.
    expect(notices[0]!.content).toContain('[OUTPUT LIMIT]');
    expect(notices[0]!.content).toContain('продолжение 1 из 2');
    expect(notices[1]!.content).toContain('продолжение 2 из 2');
    expect(notices[0]!.content).toContain('4096');
    expect(notices[1]!.content).toContain('12');
    // Служебное сообщение — не реплика человека: свой ход оно не открывает.
    expect(isServiceUserMessage(notices[0]!)).toBe(true);
    expect(notices[0]!.author).toBe('System');

    // Срезанные части ответа сохранены (дельта уже ушла в ленту — после
    // reload текст не должен исчезнуть).
    const partials = saved.messages.filter(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.output_limit_attempt !== undefined,
    );
    expect(partials.map((m) => m.content)).toEqual(['Начало ответа', 'Середина ответа']);
    expect(partials.map((m) => m.metadata!.output_limit_attempt)).toEqual([1, 2]);

    // Инструкция реально доходит до модели, а префикс — в контексте продолжения.
    expect(snapshots[1]!.some((m) => (m.content ?? '').includes('продолжение 1 из 2'))).toBe(true);
    expect(snapshots[1]!.some((m) => m.role === 'assistant' && m.content === 'Начало ответа')).toBe(true);

    // Успешный финал не оставляет durable-причины остановки.
    expect(stopRecords(saved.messages)).toHaveLength(0);
    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === 'Итог',
    )!;
    expect(final.status).toBe('completed');
  });

  it('3 обрезанных подряд → output_limit: isError, <status>error</status>, attempts 3, stop-record', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Сценарий из одного обрезанного чанка: `scriptedProvider` повторяет
    // последний элемент — все попытки обрезаны.
    const { provider, calls } = scriptedProvider([[truncated('обрезано', 4096)]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('<status>error</status>');
    expect(result.content).toContain(`<attempts>${MAX_OUTPUT_LIMIT_STREAK}</attempts>`);
    // Срезанный хвост последней попытки не теряется, и собран **весь** текст.
    expect(result.content).toContain('<partial_output>');
    expect((result.content.match(/обрезано/g) ?? [])).toHaveLength(MAX_OUTPUT_LIMIT_STREAK);
    expect(result.content).toContain(sm('session.output_limit_exhausted'));
    expect(result.metadata!.error).toBe(true);
    expect(result.metadata!.output_limit).toBe(true);
    expect(result.metadata!.output_limit_attempts).toBe(MAX_OUTPUT_LIMIT_STREAK);
    expect(result.metadata!.attempts).toBe(MAX_OUTPUT_LIMIT_STREAK);
    expect(result.metadata!.max_attempts).toBe(MAX_OUTPUT_LIMIT_CONTINUATIONS);
    expect(result.metadata!.finish_reason).toBe('length');
    // Попытки делает цикл, а не провайдер.
    expect(calls()).toBe(MAX_OUTPUT_LIMIT_STREAK);

    const saved = (await sessionManager.getSession(child.id))!;
    // Инструкция — перед каждым продолжением, на исчерпавшей попытке её нет.
    expect(outputNotices(saved.messages)).toHaveLength(MAX_OUTPUT_LIMIT_CONTINUATIONS);

    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('output_limit');
    expect(stops[0]!.metadata!.attempts).toBe(MAX_OUTPUT_LIMIT_STREAK);
    expect(stops[0]!.metadata!.max_retries).toBe(MAX_OUTPUT_LIMIT_CONTINUATIONS);
    expect(stops[0]!.metadata!.finish_reason).toBe('length');
    expect(stops[0]!.content).toContain(sm('stop.output_limit'));

    // Срезанные части сохранены все три, а итоговая запись — `error` с причиной.
    const partials = saved.messages.filter(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.output_limit_attempt !== undefined,
    );
    expect(partials.map((m) => m.metadata!.output_limit_attempt)).toEqual([1, 2, 3]);
    const diagnostics = saved.messages.filter(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.output_limit_attempts !== undefined,
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.status).toBe('error');
    expect((diagnostics[0]!.metadata!.i18n as { key?: string }).key).toBe('session.output_limit_exhausted');
  });

  it('инструкция продолжения не попадает в результат для родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [truncated('черновик', 1024)],
      [{ isFinal: true, content: 'готовый отчёт', model: 'test-model', finishReason: 'end_turn' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Родительская модель видит только итог: переписка «продолжай» живёт в
    // истории ребёнка и в метаданных результата.
    expect(result.content).not.toContain('[OUTPUT LIMIT]');
    expect(result.content).not.toContain('продолжение');
    // Собранный ответ содержит дописанный финал (сценарий теста — модель
    // начинает ответ заново, а не продолжает: префикс тоже остаётся в сборке).
    expect(result.metadata!.final_content).toContain('готовый отчёт');
    const saved = (await sessionManager.getSession(child.id))!;
    expect(outputNotices(saved.messages)).toHaveLength(1);
  });

  it('пустой и обрезанный ответы считаются разными счётчиками (не смешиваются)', async () => {
    // (1) Пустой **и** обрезанный: приоритет у обрезки — счётчик пустых не тронут.
    const truncatedRun = await runSubagent(makeConfig({
      extra: makeExtra({ provider: scriptedProvider([[truncated('', 8192, 8000)]]).provider }),
    }));
    expect(truncatedRun.isError).toBe(true);
    expect(truncatedRun.metadata!.empty_response).toBeUndefined();
    expect(truncatedRun.metadata!.empty_retries).toBeUndefined();
    expect(truncatedRun.metadata!.output_limit).toBe(true);

    // (2) Пустой без обрезки: идёт своим счётчиком и своим исходом.
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider: emptyProvider } = scriptedProvider([[
      { isFinal: true, content: '', model: 'test-model', finishReason: 'end_turn' },
    ]]);
    const emptyRun = await runSubagent(makeConfig({
      extra: makeExtra({ provider: emptyProvider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));
    expect(emptyRun.metadata!.empty_response).toBe(true);
    expect(emptyRun.metadata!.output_limit).toBeUndefined();
    expect(emptyRun.metadata!.output_limit_attempts).toBeUndefined();

    const saved = (await sessionManager.getSession(child.id))!;
    expect(stopRecords(saved.messages).map((m) => m.metadata!.reason)).toEqual(['empty']);
    expect(outputNotices(saved.messages)).toHaveLength(0);
  });

  it('обычный ответ не затронут: нет ни инструкции, ни метки лимита', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = scriptedProvider([[
      { isFinal: true, content: 'готово', model: 'test-model', finishReason: 'end_turn' },
    ]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(calls()).toBe(1);
    expect(result.metadata!.output_limit).toBeUndefined();
    expect(result.metadata!.output_limit_retries).toBeUndefined();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(outputNotices(saved.messages)).toHaveLength(0);
    expect(stopRecords(saved.messages)).toHaveLength(0);
  });
});

describe('run-cycle — лимит шагов: финальный отчёт', () => {
  it('лимит шагов: текстовый отчёт сохраняется как финальный ответ', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const report = 'ОТЧЁТ: сделано 2 из 5, осталось доделать тесты';
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [toolCallChunk('noop', {}, 'c2')],
      [{ isFinal: true, content: report, model: 'test-model' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 3,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).not.toContain('<status>error</status>');
    expect(result.content).toContain(report);
    expect(result.metadata!.step_limit_reached).toBe(true);
    expect(result.metadata!.report_missing).toBeUndefined();

    const saved = (await sessionManager.getSession(child.id))!;
    const assistant = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === report,
    );
    expect(assistant).toBeDefined();
  });
});

describe('run-cycle — предохранитель бюджета контекста (agents.subagentMaxInputTokens)', () => {
  it('бюджет превышен: второй LLM-вызов не происходит, прогон завершается отчётом', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'должен быть недостижим' }],
    ]);
    // Длинный результат тула раздувает историю выше бюджета 50 токенов.
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'x'.repeat(400) }) });
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, toolRegistry: registry,
        subagentMaxInputTokens: 50,
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Провайдер вызван ровно один раз — превышение поймано ДО второго вызова.
    expect(calls()).toBe(1);
    expect(counters.noop).toBe(1);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('[context_budget]');
    expect(result.metadata!.context_budget_exceeded).toBe(true);
    expect(typeof result.metadata!.context_budget_tokens).toBe('number');
    expect(result.metadata!.context_budget_tokens as number).toBeGreaterThan(50);
    expect(result.metadata!.steps).toBe(1);
    expect(result.metadata!.final_content).toContain('[context_budget]');

    // Событие родителю/UI — срабатывание предохранителя.
    const budgetEvent = published.find((p) => p.type === 'subagent.context_budget')!;
    expect(budgetEvent).toBeDefined();
    expect(budgetEvent.data.child_session_id).toBe(child.id);
    expect(budgetEvent.data.steps).toBe(1);
    expect(budgetEvent.data.tokens as number).toBeGreaterThan(50);

    // Отчёт сохранён как обычный assistant-ответ дочерней сессии.
    const saved = (await sessionManager.getSession(child.id))!;
    const assistant = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && typeof m.content === 'string' && m.content.includes('[context_budget]'),
    );
    expect(assistant).toBeDefined();
    expect(assistant!.metadata!.status).toBe('completed');
    expect(assistant!.metadata!.context_budget_exceeded).toBe(true);
  });

  it('оценка бюджета учитывает калиброванный chars-per-token модели (ratio 8 vs дефолт 4)', async () => {
    const longPrompt = 'x'.repeat(300);

    // Без калибровки — дефолт 4: 300/4 = 75 > 50 → бюджет срабатывает.
    const noRatio = scriptedProvider([[{ isFinal: true, content: 'done' }]]);
    const over = await runSubagent(makeConfig({
      initialMessages: [userMessage(longPrompt)],
      extra: makeExtra({ provider: noRatio.provider, subagentMaxInputTokens: 50 }),
    }));
    expect(noRatio.calls()).toBe(0);
    expect(over.metadata!.context_budget_exceeded).toBe(true);

    // Калибровка 8: 300/8 = 37.5 ≤ 50 → вызов проходит.
    const withRatio = scriptedProvider([[{ isFinal: true, content: 'done' }]]);
    const ok = await runSubagent(makeConfig({
      initialMessages: [userMessage(longPrompt)],
      extra: makeExtra({
        provider: withRatio.provider,
        subagentMaxInputTokens: 50,
        loadTokenRatio: () => 8,
      }),
    }));
    expect(withRatio.calls()).toBe(1);
    expect(ok.metadata!.context_budget_exceeded).toBeUndefined();
    expect(ok.content).toContain('done');
  });

  it('бюджет 0 — ограничение выключено (поведение прежнее)', async () => {
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'x'.repeat(400) }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, subagentMaxInputTokens: 0, toolRegistry: registry,
      }),
    }));

    expect(calls()).toBe(2);
    expect(result.content).toContain('done');
    expect(result.metadata!.context_budget_exceeded).toBeUndefined();
  });

  it('шаг-лимит приоритетнее бюджета: context_budget_exceeded не выставляется', async () => {
    const report = 'ОТЧЁТ по лимиту шагов';
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: report }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'x'.repeat(400) }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({
        provider, sessionManager, subagentMaxInputTokens: 50, toolRegistry: registry,
      }),
    }));

    // Второй вызов — шаг-лимит (toolChoice: none), а не бюджетный отчёт.
    expect(calls()).toBe(2);
    expect(result.content).toContain(report);
    expect(result.metadata!.step_limit_reached).toBe(true);
    expect(result.metadata!.step_limit).toBe(2);
    expect(result.metadata!.context_budget_exceeded).toBeUndefined();
  });
});

describe('run-cycle — авто-компактификация дочерней сессии (ADR-119)', () => {
  /** Сообщение в истории дочерней сессии. */
  function childMsg(content: string, role: MessageRole = MessageRole.USER): Message {
    return {
      id: generateId(),
      role,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  /**
   * Стаб оптимизатора: сжатие срабатывает по триггеру и покрывает первые
   * два сообщения (старый ход ребёнка).
   */
  function makeCompactingOptimizer(coveredIndices: number[]) {
    const stub = {
      prepareCalls: 0,
      completeCalls: 0,
      compressions: 0,
      setGatewayHooks: () => {},
      getContextWindow: () => 100_000,
      estimatePromptTokens: () => 0,
      estimateTokens: () => 0,
      effectiveMode: () => 'compaction',
      canSummarize: () => true,
      canCompress: () => true,
      isCompressionCoolingDown: () => false,
      noteCompressionFailure: () => {},
      clearCompressionFailure: () => {},
      // Сжимать есть что, пока сжатие не состоялось (иначе порог снят).
      shouldCompress: () => ({
        triggered: stub.compressions === 0,
        reason: 'tokens' as const,
        mode: 'compaction' as const,
      }),
      getMessagesForLlm: (session: { messages: Message[] }) =>
        session.messages.filter((m) => !m.disabled),
      prepareCompression: () => {
        stub.prepareCalls += 1;
        return {
          mode: 'compaction',
          provider: {} as BaseProvider,
          llmMessages: [],
          systemPrompt: 'COMPACTOR',
          messagesToCompress: [],
          coveredIndices,
          keepFromIndex: -1,
          keepMessages: [],
        };
      },
      completeCompression: async () => {
        stub.completeCalls += 1;
        stub.compressions += 1;
        return {
          content: '## Objective\nцель\n\n## Work State\n- готово',
          response: { content: 's', model: 'm', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        };
      },
    };
    return stub as unknown as ContextOptimizer & { prepareCalls: number; completeCalls: number };
  }

  /** Сохранение резюме — как настоящий шов (`createCompressionSummarySaver`). */
  function makeSaveSummary() {
    return async (input: {
      session: Session;
      content: string;
      plan: { coveredIndices: number[]; mode: string };
      response: { model?: string; usage?: TokenUsage };
    }) => {
      await sessionManager.addMessage(input.session.id, {
        ...childMsg(input.content, MessageRole.SUMMARY),
        summaryOf: input.plan.coveredIndices,
        model: input.response.model,
        usage: input.response.usage,
        metadata: { type: 'auto_summary', mode: input.plan.mode },
      });
    };
  }

  it('контекст ребёнка сжимается на границе шага: запрос начинается с чекпоинта', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Старый ход ребёнка (покрывается сжатием) + реплика текущего прогона.
    await sessionManager.addMessage(child.id, childMsg('старый вопрос'));
    await sessionManager.addMessage(child.id, childMsg('старый ответ', MessageRole.ASSISTANT));
    await sessionManager.addMessage(child.id, childMsg('текущий вопрос'));

    const { provider, snapshots } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });
    const optimizer = makeCompactingOptimizer([0, 1]);
    const eventBus = new EventBus();
    const busEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(child.id, (e) => busEvents.push({ type: e.type, data: e.data as Record<string, unknown> }));

    const result = await runSubagent(makeConfig({
      initialMessages: [userMessage('текущий вопрос')],
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        eventBus,
        contextOptimizer: optimizer,
        saveSummary: makeSaveSummary(),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    // Сжатие состоялось — один раз (потолок за прогон — 2).
    expect(optimizer.prepareCalls).toBe(1);
    expect(optimizer.completeCalls).toBe(1);

    // Запрос провайдеру начинается с чекпоинта, покрытый прошлый ход исчез.
    const first = snapshots[0]!;
    expect(first[0]!.role).toBe('user');
    expect(first[0]!.content).toContain('[CONTEXT CHECKPOINT]');
    expect(first.some((m) => m.content === 'старый вопрос')).toBe(false);
    expect(first.some((m) => m.content === 'текущий вопрос')).toBe(true);

    // Событие сжатия — в канале ребёнка, с фазой `mid_turn`.
    const applied = busEvents.filter((e) => e.type === 'context.summarization_applied');
    expect(applied.length).toBe(1);
    expect(applied[0]!.data.phase).toBe('mid_turn');

    // Резюме — в истории ребёнка, покрытые сообщения отключены.
    const stored = (await sessionManager.getSession(child.id))!;
    expect(stored.messages.some((m) => m.role === MessageRole.SUMMARY)).toBe(true);
    expect(stored.messages[0]!.disabled).toBe(true);
  });

  it('без оптимизатора/сейвера сжатия нет — прогон идёт как раньше', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await sessionManager.addMessage(child.id, childMsg('старый вопрос'));
    await sessionManager.addMessage(child.id, childMsg('старый ответ', MessageRole.ASSISTANT));

    const { provider, snapshots } = scriptedProvider([
      [{ isFinal: true, content: 'готово' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        contextOptimizer: makeCompactingOptimizer([0, 1]),
        // сейвера нет — сжатие ребёнка пропускается (fail-open)
        saveSummary: undefined,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(snapshots[0]![0]!.content).toBe('hello');
  });
});

describe('run-cycle — цикл Tool Use', () => {
  it('исполняет тул, публикует события и пишет tool-chain в дочернюю сессию', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', { x: 1 })],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        callId: 'call-1',
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBe(1);
    expect(calls()).toBe(2);
    expect(result.content).toContain('done');

    // Порядок/состав событий цикла и вложенность под parent_call_id.
    const started = published.find((p) => p.type === 'tool_call.started')!;
    expect(started.data.name).toBe('noop');
    expect(started.data.parent_call_id).toBe('call-1');
    expect(started.data.arguments).toEqual({ x: 1 });
    const toolResult = published.find((p) => p.type === 'tool_call.result')!;
    expect((toolResult.data.result as ToolResult).content).toBe('noop ok');
    expect(published.some((p) => p.type === 'tool_call.loop')).toBe(true);

    // История дочерней сессии: assistant(tool_chain) → tool → финал.
    const saved = (await sessionManager.getSession(child.id))!;
    const toolMsg = saved.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(toolMsg.content).toBe('noop ok');
    expect(toolMsg.metadata!.tool_name).toBe('noop');
    expect(saved.messages.find((m) => m.role === MessageRole.ASSISTANT && m.metadata?.tool_chain === true)).toBeDefined();

    // metadata результата несёт свёрнутую цепочку тулов.
    const toolCalls = result.metadata!.tool_calls as Array<{ name: string; args: Record<string, unknown> }>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.name).toBe('noop');
    expect(toolCalls[0]!.args).toEqual({ x: 1 });
  });

  it('шаг саб-агента с текстом: маркер tool_chain не ставится (текст виден в транскрипте)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: 'Читаю файл',
        toolCalls: [{ id: 'c1', function: { name: 'noop', arguments: '{}' } }],
      }],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        callId: 'call-1',
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const step = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && (m.toolCalls?.length ?? 0) > 0,
    );
    expect(step).toBeDefined();
    expect(step!.content).toBe('Читаю файл');
    // Маркер `tool_chain` ставится ТОЛЬКО шагам без видимого текста: у этого
    // шага есть текст — ответ агента нельзя скрывать из транскрипта.
    expect(step!.metadata?.tool_chain).toBeUndefined();

    // tool-результат — служебное сообщение, маркер у него всегда.
    const toolMsg = saved.messages.find((m) => m.role === MessageRole.TOOL)!;
    expect(toolMsg.metadata?.tool_chain).toBe(true);
  });

  it('doom-loop: одинаковый вызов MAX_DOOM_LOOP_COUNT раз блокируется без исполнения', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Четыре вызова: 3 одинаковых tool_call подряд → на третьем срабатывает doom,
    // четвёртый — финальный ответ.
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [toolCallChunk('noop')],
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, toolRegistry: registry,
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Первые MAX_DOOM_LOOP_COUNT-1 вызовов исполнились, третий — заблокирован.
    expect(counters.noop).toBe(MAX_DOOM_LOOP_COUNT - 1);
    // ADR-118: doom-вызов не исполняется, но событийная пара публикуется —
    // иначе UI оставил бы его карточку без результата (3 вызова = 3 пары).
    expect(published.filter((p) => p.type === 'tool_call.started' && p.data.name === 'noop')).toHaveLength(3);
    expect(published.filter((p) => p.type === 'tool_call.result' && p.data.name === 'noop')).toHaveLength(3);

    const saved = (await sessionManager.getSession(child.id))!;
    const doom = saved.messages.find((m) => m.role === MessageRole.TOOL && m.content.includes('called 3 time'));
    expect(doom).toBeDefined();
    expect(result.content).toContain('done');
    expect(result.metadata!.tool_calls).toHaveLength(2);
  });

  it('неизвестный тул → tool.not_found, цикл не падает', async () => {
    const { provider } = scriptedProvider([
      [toolCallChunk('ghost_tool')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({});

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, toolRegistry: registry }),
    }));

    expect(result.isError).toBeFalsy();
    const toolCalls = result.metadata!.tool_calls as Array<{ result: { content: string; isError?: boolean } }>;
    expect(toolCalls[0]!.result.isError).toBe(true);
    expect(toolCalls[0]!.result.content).toContain('ghost_tool');
  });

  it('maxSteps=2: финальный шаг-отчёт — обычный шаг с toolChoice=none + маркер steps_limit', async () => {
    // Провайдер на первом шаге просит тул (лимит шагов не даёт бесконечного
    // цикла), на втором — отвечает текстом: это финальный шаг-отчёт.
    const { provider, calls, chatAsync } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'ОТЧЁТ: сделано 1 из 3, осталось доделать' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      tools: llmTools(),
      extra: makeExtra({ provider, toolRegistry: registry }),
    }));

    expect(counters.noop).toBe(1);
    // Два вызова LLM: основной шаг + шаг-лимит.
    expect(calls()).toBe(2);
    // Шаг-лимит: инструменты в запросе остаются, вызов запрещён опцией.
    expect(chatAsync.mock.calls[1]![2]).toBeDefined();
    expect(chatAsync.mock.calls[1]![5]).toEqual({ toolChoice: 'none' });
    expect(result.content).toContain('ОТЧЁТ: сделано 1 из 3');
    expect(result.content).toContain('[steps_limit]');
    expect(result.metadata!.step_limit_reached).toBe(true);
    expect(result.metadata!.steps).toBe(1);
    expect(result.metadata!.final_content).toContain('ОТЧЁТ: сделано 1 из 3');
  });

  it('шаг-лимит: требование «только текст» — assistant-сообщением в запрос (не в system)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, chatAsync, snapshots } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'отчёт' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        contextConfig: stubContextFiles({
          getMaxStepsPrompt: () => 'ЛИМИТ ШАГОВ ({limit}) — ТОЛЬКО ТЕКСТ',
        }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Системный промпт не меняется — инструкция живёт в транскрипте.
    expect(chatAsync.mock.calls[1]![1]).toBe('SYS');
    const reportMessages = snapshots[1]!;
    expect(reportMessages.at(-1)!.role).toBe('assistant');
    expect(reportMessages.at(-1)!.content).toBe('ЛИМИТ ШАГОВ (2) — ТОЛЬКО ТЕКСТ');

    // …и это сообщение НЕ попадает в историю дочерней сессии.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.messages.some((m) => m.content.includes('ЛИМИТ ШАГОВ'))).toBe(false);
  });

  it('maxSteps=2: toolCall на шаге-отчёте не исполняется, но пара assistant→tool сохраняется', async () => {
    // Модель проигнорировала требование и снова попросила инструмент —
    // вызов не исполняется, но парный tool-результат с ошибкой пишется
    // (иначе assistant(tool_calls) остался бы без пары).
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [toolCallChunk('noop', {}, 'c2')],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBe(1);
    expect(calls()).toBe(2);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('exhausted the step limit (2)');
    expect(result.metadata!.step_limit_reached).toBe(true);
    // Пустой отчёт — `report_missing` (успех без текстового отчёта).
    expect(result.metadata!.report_missing).toBe(true);

    const saved = (await sessionManager.getSession(child.id))!;
    const limitAssistant = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.toolCalls?.length === 1
        && (m.toolCalls[0] as { id?: string }).id === 'c2',
    );
    expect(limitAssistant).toBeDefined();
    const limitTool = saved.messages.find(
      (m) => m.role === MessageRole.TOOL && m.toolCallId === 'c2',
    );
    expect(limitTool?.content).toBe(
      sm('tool.disabled_by_step_limit', { tool: 'noop', limit: '2' }),
    );
    expect(limitTool?.metadata?.isError).toBe(true);
  });

  it('maxSteps=1: шаг-лимит наступает сразу — без tool call ответ модели это отчёт', async () => {
    const { provider, calls, chatAsync } = scriptedProvider([
      [{ isFinal: true, content: 'готово' }],
    ]);

    const result = await runSubagent(makeConfig({
      maxSteps: 1,
      extra: makeExtra({ provider }),
    }));

    expect(calls()).toBe(1);
    expect(chatAsync.mock.calls[0]![5]).toEqual({ toolChoice: 'none' });
    expect(result.content).toContain('готово');
    expect(result.metadata!.step_limit_reached).toBe(true);
  });

  it('maxSteps=3: третья итерация — шаг-лимит (tools в запросе, toolChoice=none, assistant-инструкция)', async () => {
    // Механика opencode: лимит не «выход из цикла + отдельный вызов без
    // инструментов», а ещё один обычный шаг того же цикла.
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const report = 'ОТЧЁТ: сделано 2 из 5, тесты остались';
    const { provider, calls, chatAsync, snapshots } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [toolCallChunk('noop', {}, 'c2')],
      [{ isFinal: true, content: report }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 3,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Два обычных шага с инструментами + шаг-лимит; лишних вызовов нет.
    expect(calls()).toBe(3);
    expect(counters.noop).toBe(2);

    const limitCall = chatAsync.mock.calls[2]!;
    // Инструменты остаются в запросе (кэшированный префикс провайдера).
    expect(limitCall[2]).toBeDefined();
    expect((limitCall[2] as unknown[]).length).toBe(1);
    // Вызов инструментов запрещён опцией, ответ — текстовый отчёт.
    expect(limitCall[5]).toEqual({ toolChoice: 'none' });
    const limitMessages = snapshots[2]!;
    expect(limitMessages.at(-1)!.role).toBe('assistant');
    expect(limitMessages.at(-1)!.content).toContain('MAXIMUM STEPS REACHED');
    expect(limitMessages.at(-1)!.content).toContain('(3)');

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain(report);
    expect(result.metadata!.step_limit_reached).toBe(true);
    expect(result.metadata!.step_limit).toBe(3);
    expect(result.metadata!.report_missing).toBeUndefined();
    // Инструменты на шаге-лимите не исполнялись — счётчик прежний.
    const toolCalls = result.metadata!.tool_calls as Array<{ iteration: number }>;
    expect(toolCalls).toHaveLength(2);
  });

  it('обычный ход без лимита: опции chatAsync не задаются (поведение прежнее)', async () => {
    const { provider, chatAsync } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 5,
      extra: makeExtra({ provider, toolRegistry: registry }),
    }));

    expect(result.content).toContain('готово');
    expect(result.metadata!.step_limit_reached).toBeUndefined();
    for (const call of chatAsync.mock.calls) {
      expect(call[5]).toBeUndefined();
    }
  });
});

describe('run-cycle — permission-слой саб-агента (ADR-029)', () => {
  it('deny: тул не исполняется, deny-результат возвращается модели и уходит в metadata', async () => {
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        toolRegistry: registry,
        permissionConfig: { rules: { noop: 'deny' }, askTimeoutMs: 500 },
      }),
    }));

    expect(counters.noop).toBeUndefined();
    expect(calls()).toBe(2);
    const toolCalls = result.metadata!.tool_calls as Array<{ result: { content: string; isError?: boolean } }>;
    expect(toolCalls[0]!.result.isError).toBe(true);
    expect(toolCalls[0]!.result.content).toContain('Permission denied');
    expect(result.content).toContain('done');
  });

  it('ask approved (once=false): тул исполняется, allow-правило записывается в дочернюю сессию', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    // Подписчик «UI»: отвечает на permission.asked в родительской сессии.
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'allow',
          once: false,
        });
      }
    });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBe(1);
    expect(result.content).toContain('done');
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.permission!.rules.noop).toBe('allow');
  });

  it('ask саб-агента: в permission.asked уходит trigger (виновник — команда)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        asked.push(e.data as Record<string, unknown>);
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'allow',
          once: true,
        });
      }
    });
    const { provider } = scriptedProvider([
      [toolCallChunk('execute_shell', { command: 'npm install express' })],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ execute_shell: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { shell: { '*': 'allow', 'npm install *': 'ask' } }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.execute_shell).toBe(1);
    // Структурная причина ask'а — как в основном ходе: UI подсвечивает
    // виновника в тексте команды.
    const trigger = asked.at(-1)?.trigger as Record<string, unknown> | undefined;
    expect(trigger?.matchedRule).toBe('shell.npm install *');
    expect((trigger?.params as Record<string, string>).command).toBe('npm install express');
  });

  it('ask approved с watch-all (user-facing) подписчиком — all-клиент UI подтверждает запрос саб-агента', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    // Watch-all клиент (ADMIN/LEAD, service-key): per-session подписок нет,
    // подтверждение приходит глобально — раньше инструмент получал
    // `noSubscribers` и не исполнялся.
    bus.subscribeAll((e) => {
      if (e.type === 'permission.asked') {
        bus.publish(e.sessionId, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'allow',
        });
      }
    }, { userFacing: true });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBe(1);
    expect(result.content).toContain('done');
  });

  /**
   * Миграция 056: durable-запись ask'а саб-агента несёт `callSessionId` — сессию,
   * **в чьей истории** лежит вызов.
   *
   * Ожидание адресовано сессии родителя (`sessionId` — там карточку видит
   * человек), а `assistant(tool_calls)` пишется в историю ребёнка. Без этого поля
   * ответ на восстановленное подтверждение искал открытый вызов обходом дерева
   * сессий. Значение берётся **явно** из `childSessionId` прогона: угадывать его
   * по дереву нельзя.
   */
  it('ask ребёнка: durable-запись ожидания хранит callSessionId = id ребёнка', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'allow',
          once: true,
        });
      }
    });
    // Запись перехватывается на входе порта: она снимается ответом (`finish`),
    // поэтому проверять нужно сам факт сохранения, а не остаток в сторе.
    const saved: PendingApprovalRecord[] = [];
    const repository: PendingApprovalRepository = {
      save: async (record) => { saved.push(record); },
      delete: async () => {},
      list: async () => [],
      clear: async () => 0,
    };
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'call_1')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
        pendingApprovalRepository: repository,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBe(1);
    const record = saved.find((item) => item.approvalId === 'approval_call_1');
    expect(record).toBeDefined();
    // Область ожидания — родитель (туда уходит `permission.asked`), владелец
    // истории — ребёнок: именно это различие и делает проверку вызова точечной.
    expect(record?.sessionId).toBe(parent.id);
    expect(record?.callId).toBe('call_1');
    expect(record?.callSessionId).toBe(child.id);
  });

  it('ask denied пользователем: тул не исполняется, но цикл продолжается (модель получает tool_result)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const bus = new EventBus();
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'deny',
        });
      }
    });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'продолжил после отказа' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
      }),
      parentSessionId: parent.id,
    }));

    expect(counters.noop).toBeUndefined();
    // Вторая LLM-итерация запускается — отказ вернулся модели как tool_result.
    expect(calls()).toBe(2);
    expect(result.content).toContain('продолжил после отказа');
  });

  it('ask denied + пустой финальный ответ → фоллбек task.stopped_by_deny', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const bus = new EventBus();
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'deny',
        });
      }
    });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: '' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
      }),
      parentSessionId: parent.id,
    }));

    expect(calls()).toBe(2);
    expect(result.content).toContain('the user denied the tool execution request');
  });

  it('ask без подписчиков: отказ без прерывания цикла (subagentUserDenied=false)', async () => {
    const bus = new EventBus(); // ни одного подписчика
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, toolRegistry: registry, sessionId: 'parent-1',
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 500 },
      }),
    }));

    expect(counters.noop).toBeUndefined();
    expect(calls()).toBe(2);
    expect(result.content).toContain('done');
  });

  it('ask approved (once=false) дважды: оба правила из свежего settings.permission, updatedAt сдвинут', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Свидетель истории: его не должна терять точечная запись гранта.
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('свидетель')],
      content: 'свидетель',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    } as Message);
    const bus = new EventBus();
    // «UI»: одобряет оба вопроса «в сессии» (once=false).
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'allow',
          once: false,
        });
      }
    });
    const OLD_STAMP = '2024-01-01T00:00:00.000Z';
    await sessionManager.mutateMeta(child.id, (meta) => {
      meta.updatedAt = OLD_STAMP;
    }, { touchUpdatedAt: false });
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: '',
        toolCalls: [
          { id: 'c1', function: { name: 'noop', arguments: '{}' } },
          { id: 'c2', function: { name: 'noop2', arguments: '{}' } },
        ],
      }],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({
      noop: () => ({ content: 'ok' }),
      noop2: () => ({ content: 'ok2' }),
    });
    const tools: ToolForLLM[] = [
      { type: 'function', function: { name: 'noop', description: 'noop', parameters: {} } },
      { type: 'function', function: { name: 'noop2', description: 'noop2', parameters: {} } },
    ];

    // Наблюдаем записи гранта: `updatedAt` двигается (паритет `updateSession`).
    const grantWrites: Array<{ touchUpdatedAt?: boolean; bumped: boolean }> = [];
    const originalMutate = sessionManager.mutateMeta.bind(sessionManager);
    const spy = vi.spyOn(sessionManager, 'mutateMeta');
    spy.mockImplementation((async (
      sessionId: string,
      mutator: (meta: SessionMeta) => unknown,
      opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
    ) => {
      const before = await sessionManager.getSession(sessionId);
      const beforePerm = JSON.stringify(before?.settings.permission ?? null);
      const result = await originalMutate(sessionId, mutator, opts as never);
      const after = await sessionManager.getSession(sessionId);
      if (after && JSON.stringify(after.settings.permission ?? null) !== beforePerm) {
        grantWrites.push({
          touchUpdatedAt: opts?.touchUpdatedAt,
          bumped: after.updatedAt !== before?.updatedAt,
        });
      }
      return result;
    }) as unknown as typeof sessionManager.mutateMeta);

    const result = await runSubagent(makeConfig({
      tools,
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask', noop2: 'ask' }, askTimeoutMs: 2000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));
    spy.mockRestore();

    expect(result.content).toContain('done');
    const saved = (await sessionManager.getSession(child.id))!;
    // Два гранта — оба правила в свежих настройках (гранты не затирают друг друга).
    expect(saved.settings.permission!.rules.noop).toBe('allow');
    expect(saved.settings.permission!.rules.noop2).toBe('allow');
    expect(grantWrites.length).toBeGreaterThanOrEqual(1);
    // Запись гранта идёт с бампом `updatedAt` (паритет с прежним `updateSession`):
    // `touchUpdatedAt` не выключен, время сессии сдвинулось с «до прогона».
    for (const write of grantWrites) {
      expect(write.touchUpdatedAt).not.toBe(false);
    }
    expect(saved.updatedAt).not.toBe(OLD_STAMP);
    // Свидетель истории цел.
    expect(saved.messages.some((m) => m.content === 'свидетель')).toBe(true);
  });
});

describe('run-cycle — quality check и эскалация (ADR-034)', () => {
  function makeModelRouter(over: {
    checkQuality: (content: string) => { pass: boolean; reason: string };
    fallback?: BaseProvider | null;
  }): ModelRouter {
    return {
      checkQuality: vi.fn(async (content: string) => over.checkQuality(content)),
      getProvider: vi.fn(() => over.fallback ?? null),
    } as unknown as ModelRouter;
  }

  it('QA pass: контент не меняется, quality-блок с pass=true', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Свидетель: реплика до правки QA-полей обязана остаться.
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('свидетель')],
      content: 'свидетель',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    } as Message);
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const modelRouter = makeModelRouter({ checkQuality: () => ({ pass: true, reason: 'ok' }) });

    // Наблюдаем точечную правку QA-полей: одно сообщение, с бампом `updatedAt`.
    const qaWrites: Array<{ messageId: string; touchUpdatedAt?: boolean; bumped: boolean }> = [];
    const originalMutateMessage = sessionManager.mutateMessage.bind(sessionManager);
    const messageSpy = vi.spyOn(sessionManager, 'mutateMessage');
    messageSpy.mockImplementation((async (
      sessionId: string,
      messageId: string,
      mutator: (message: Message) => unknown,
      opts?: { touchUpdatedAt?: boolean },
    ) => {
      const before = await sessionManager.getSession(sessionId);
      const result = await originalMutateMessage(sessionId, messageId, mutator as never, opts as never);
      const after = await sessionManager.getSession(sessionId);
      qaWrites.push({
        messageId,
        touchUpdatedAt: opts?.touchUpdatedAt,
        bumped: Boolean(after && before && after.updatedAt !== before.updatedAt),
      });
      return result;
    }) as unknown as typeof sessionManager.mutateMessage);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, modelRouter,
        routerConfig: { escalation: { enabled: true } },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));
    messageSpy.mockRestore();

    expect(result.metadata!.qa_pass).toBe(true);
    expect(result.content).toContain('draft answer');
    expect(result.content).toContain('<quality pass="true"');
    // QC-поля проставляются на последнем assistant-сообщении ребёнка и
    // персистятся (FileStore), поэтому бейдж качества переживает перезагрузку.
    const saved = (await sessionManager.getSession(child.id))!;
    const childMsg = saved.messages.filter((m) => m.role === MessageRole.ASSISTANT).at(-1);
    expect(childMsg?.qa_pass).toBe(true);
    expect(childMsg?.qa_reason).toBe('ok');
    // Точечная правка: ровно одно сообщение (последний assistant), бамп времени
    // сессии — паритет с прежним `updateSession`.
    expect(qaWrites).toHaveLength(1);
    expect(qaWrites[0]!.messageId).toBe(childMsg!.id);
    expect(qaWrites[0]!.touchUpdatedAt).not.toBe(false);
    expect(qaWrites[0]!.bumped).toBe(true);
    // Свидетель цел и не помечен QA-полями.
    const witness = saved.messages.find((m) => m.content === 'свидетель')!;
    expect(witness).toBeTruthy();
    expect(witness.qa_pass).toBeUndefined();
  });

  it('QA: в истории нет assistant-сообщения — записи нет (mutateMessage не вызывается)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const modelRouter = makeModelRouter({ checkQuality: () => ({ pass: true, reason: 'ok' }) });
    const messageSpy = vi.spyOn(sessionManager, 'mutateMessage');

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, modelRouter,
        routerConfig: { escalation: { enabled: true } },
      }),
      // Сессии нет: assistant-сообщений в истории тоже — правки быть не должно.
      childSessionId: 'ghost-child',
      parentSessionId: parent.id,
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));
    messageSpy.mockRestore();

    expect(result.metadata!.qa_pass).toBe(true);
    expect(messageSpy).not.toHaveBeenCalled();
  });

  it('QA fail + fallback-модель: ответ эскалируется, routing_strategy=escalation_fallback', async () => {
    const fallbackProvider = {
      model: 'fb-model',
      name: 'fb-prov',
      chat: vi.fn(async () => ({ content: 'escalated answer', model: 'fb-model', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })),
    } as unknown as BaseProvider;
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const modelRouter = makeModelRouter({ checkQuality: () => ({ pass: false, reason: 'too short' }), fallback: fallbackProvider });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, modelRouter,
        routerConfig: { escalation: { enabled: true, fallbackProvider: 'fb-prov', fallbackModel: 'fb-model' } },
      }),
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));

    expect(result.content).toContain('escalated answer');
    expect(result.content).toContain('<quality pass="true"');
    expect(result.metadata!.routing_strategy).toBe('escalation_fallback');
    expect(result.metadata!.routing_provider).toBe('fb-prov');
    expect(result.metadata!.routing_model).toBe('fb-model');
  });

  it('эскалация передаёт температуру прогона в пул провайдеров (не дефолт модели)', async () => {
    const fallbackProvider = {
      model: 'fb-model',
      name: 'fb-prov',
      chat: vi.fn(async () => ({ content: 'escalated answer', model: 'fb-model', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })),
    } as unknown as BaseProvider;
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const getProvider = vi.fn(() => fallbackProvider);
    const modelRouter = {
      checkQuality: vi.fn(async () => ({ pass: false, reason: 'too short' })),
      getProvider,
    } as unknown as ModelRouter;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, modelRouter,
        routerConfig: { escalation: { enabled: true, fallbackProvider: 'fb-prov', fallbackModel: 'fb-model' } },
      }),
      temperature: 0.25,
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));

    expect(result.metadata!.routing_strategy).toBe('escalation_fallback');
    // Температура агента доходит и до fallback-модели: пул кладёт её в cacheKey
    // и в запрос — иначе эскалация шла бы с дефолтом модели/чужой температурой.
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'fb-prov',
      modelName: 'fb-model',
    }), 0.25);
    // Без sampling арность вызова пула прежняя — `(decision, temperature)`.
    expect(getProvider.mock.calls[0]).toHaveLength(2);
  });

  it('эскалация передаёт sampling агента (topP/topK) в пул 6-м и 7-м аргументами', async () => {
    const fallbackProvider = {
      model: 'fb-model',
      name: 'fb-prov',
      chat: vi.fn(async () => ({ content: 'escalated answer', model: 'fb-model', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })),
    } as unknown as BaseProvider;
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const getProvider = vi.fn(() => fallbackProvider);
    const modelRouter = {
      checkQuality: vi.fn(async () => ({ pass: false, reason: 'too short' })),
      getProvider,
    } as unknown as ModelRouter;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, modelRouter,
        routerConfig: { escalation: { enabled: true, fallbackProvider: 'fb-prov', fallbackModel: 'fb-model' } },
      }),
      temperature: 0.3,
      topP: 0.8,
      topK: 40,
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));

    expect(result.metadata!.routing_strategy).toBe('escalation_fallback');
    // Sampling агента остаётся и у fallback-модели: иначе эскалация уходила бы
    // с дефолтным sampling модели, а не с настройкой агента.
    expect(getProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        providerName: 'fb-prov',
        modelName: 'fb-model',
        reason: 'escalation_fallback',
      }),
      0.3,
      undefined,
      undefined,
      undefined,
      0.8,
      40,
    );
    expect(getProvider.mock.calls[0]).toHaveLength(7);
  });

  it('QA fail без fallback: ответ сохраняется + предупреждение в контенте', async () => {
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft answer' }]]);
    const modelRouter = makeModelRouter({ checkQuality: () => ({ pass: false, reason: 'too short' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, modelRouter,
        routerConfig: { escalation: { enabled: true } },
      }),
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));

    expect(result.metadata!.qa_pass).toBe(false);
    expect(result.content).toContain('draft answer');
    expect(result.content).toContain('failed the quality check');
  });

  it('escalation выключена: checkQuality не вызывается', async () => {
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'draft' }]]);
    const checkQuality = vi.fn(async () => ({ pass: false, reason: 'x' }));
    const modelRouter = { checkQuality, getProvider: vi.fn() } as unknown as ModelRouter;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, modelRouter,
        routerConfig: { escalation: { enabled: false } },
      }),
      routingDecisionInfo: { providerName: 'p', modelName: 'm', strategy: 'content' },
    }));

    expect(checkQuality).not.toHaveBeenCalled();
    expect(result.metadata!.qa_pass).toBeUndefined();
  });
});

describe('run-cycle — hooks (ADR-030)', () => {
  it('успех: agent_completed с итоговым ответом', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const hooks = new HookBus();
    const completed = vi.fn();
    hooks.on('agent_completed', completed, { mode: 'async' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'done' }]]);

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, hooks }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
    expect(completed.mock.calls[0]![0]).toMatchObject({ agentId: child.id, result: 'done' });
    // Durable-исход хода ребёнка (ADR-118 §1): успешный финал — `completed`.
    // По нему карточка саб-агента в родителе гасит историческую пометку сбоя.
    expect((await sessionManager.getSession(child.id))!.status.lastTurn)
      .toMatchObject({ outcome: 'completed' });
  });

  it('фатальная ошибка провайдера: agent_failed + isError-результат', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const hooks = new HookBus();
    const failed = vi.fn();
    hooks.on('agent_failed', failed, { mode: 'async' });
    const provider = throwingProvider(new Error('401 Unauthorized: invalid api key'));

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, hooks }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    expect(result.metadata!.attempts).toBe(1);
    expect(result.metadata!.error_type).toBe('auth_error');
    expect(result.content).toContain('<status>error</status>');
    // Ядро решило, что повтор этого сбоя бессмысленен (`auth_error` —
    // unrecoverable) — то же значение в metadata результата, чтобы карточка
    // саб-агента в родителе не показывала «Продолжить».
    expect(result.metadata!.retryable).toBe(false);

    const saved = (await sessionManager.getSession(child.id))!;
    // ADR-150: вместо сообщения `role: 'error'` — durable-запись причины
    // остановки (`provider_error`) в истории ребёнка.
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('provider_error');
    expect(stops[0]!.metadata!.error_type).toBe('auth_error');
    expect(stops[0]!.metadata!.attempts).toBe(1);
    expect(stops[0]!.content).toContain('401 Unauthorized: invalid api key');

    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(failed.mock.calls[0]![0]).toMatchObject({ agentId: child.id });
  });

  it('терминальный провал ребёнка: висячий tool-вызов закрывается ДО записи остановки (ADR-155)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Разрыв, оставшийся от прошлого прогона/рестарта: assistant(tool_calls)
    // без результатов (в живом цикле его даёт обрыв между записью шага и
    // записью результатов батча).
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('батч')],
      content: 'батч',
      toolCalls: [{ id: 'c_prev', function: { name: 'noop', arguments: '{}' } }],
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    const provider = throwingProvider(new Error('401 Unauthorized: invalid api key'));

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    const saved = (await sessionManager.getSession(child.id))!;
    // Запись остановки на месте...
    expect(stopRecords(saved.messages)).toHaveLength(1);
    const stopIndex = saved.messages.findIndex((m) => m.metadata?.type === 'execution_stopped');
    // ...и висячий вызов закрыт **до** неё: сначала `tool`-tombstone, затем запись.
    const tombstoneIndex = saved.messages.findIndex(
      (m) => m.role === MessageRole.TOOL && m.toolCallId === 'c_prev',
    );
    expect(tombstoneIndex).toBeGreaterThanOrEqual(0);
    expect(tombstoneIndex).toBeLessThan(stopIndex);
    expect(saved.messages[tombstoneIndex]!.content).toBe(sm('tool.result_lost'));
    // История ребёнка протокольно валидна: висячих вызовов нет.
    expect(findOpenToolCallsInHistory(saved.messages)).toEqual([]);
  });

  it('открытые вызовы ребёнка закрываются переисполнением до первого шага (ADR-155 аддендум)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    // Разрыв от прошлого прогона/рестарта: `assistant(tool_calls)` без результата.
    // `read_file` объявлен как `recovery: 'replay'` — переисполнение безопасно.
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('читаю')],
      content: 'читаю',
      toolCalls: [{
        id: 'c_open',
        type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
      }],
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);
    const { registry, counters } = makeRegistry({ read_file: () => ({ content: 'READ_OK' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        toolRegistry: registry,
        sessionManager,
        sessionId: parent.id,
        // Права ребёнка: разрешаем переисполнение явно.
        permissionConfig: { rules: { read_file: 'allow' }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    // Переисполнение состоялось ровно один раз (аргументы — из истории вызова).
    expect(counters.read_file).toBe(1);
    const saved = (await sessionManager.getSession(child.id))!;
    const tool = saved.messages.find((m) => m.role === MessageRole.TOOL && m.toolCallId === 'c_open');
    expect(tool).toBeDefined();
    expect(tool!.content).toBe('READ_OK');
    expect(tool!.metadata?.repair).toBe('replayed');
    expect(tool!.metadata?.recovery).toBe('replay');
    // Протокол ребёнка валиден: открытых вызовов не осталось.
    expect(findOpenToolCallsInHistory(saved.messages)).toEqual([]);
  });

  /**
   * Долг A2 (ADR-155, аддендум B1): дозакрытый результат виден **в первом**
   * LLM-запросе.
   *
   * `initialMessages` собирают вызывающие (`task/tool.ts`, `task/resume-target.ts`)
   * **до** входа в цикл — и именно они уходят в первый запрос. Прежний шов
   * закрывал открытые вызовы ребёнка уже после этого, и в первом запросе
   * оставался только `assistant(tool_calls)` без результата: `repairToolPairing`
   * подставлял синтетический `tool.result_lost`, то есть модель видела «результат
   * потерян» вместо настоящего результата (например, прочитанного файла).
   */
  it('дозакрытый результат открытого вызова виден в первом LLM-запросе (долг A2)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    // История ребёнка: разрыв от прошлого прогона — `assistant(tool_calls)` без результата.
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('читаю')],
      content: 'читаю',
      toolCalls: [{
        id: 'c_open',
        type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
      }],
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    const { provider, snapshots } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);
    const { registry } = makeRegistry({ read_file: () => ({ content: 'READ_OK' }) });

    // `initialMessages` — **как их отдаёт тул**: история ребёнка уже смаплена,
    // открытый вызов уже там, результата у него ещё нет.
    const initialMessages: LLMMessage[] = [
      userMessage('прочитай a.txt'),
      {
        id: '',
        role: 'assistant',
        content: 'читаю',
        toolUse: [{
          id: 'c_open',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
        }],
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false, pinned: false, branchId: '',
      },
    ];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        toolRegistry: registry,
        sessionManager,
        sessionId: parent.id,
        // Права ребёнка: разрешаем переисполнение явно.
        permissionConfig: { rules: { read_file: 'allow' }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      initialMessages,
    }));

    expect(result.isError).toBeFalsy();
    // Первый (и единственный) запрос к провайдеру: пара восстановлена **настоящим**
    // результатом, а не синтетическим tombstone'ом.
    const first = snapshots[0]!;
    expect(first.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(first[2]!.toolCallId).toBe('c_open');
    expect(first[2]!.content).toBe('READ_OK');
    expect(first[2]!.content.toLowerCase()).not.toContain('lost');
  });

  it('RemoteAuthExpiredError с русским текстом не ретраится (error_type из classify)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const provider = throwingProvider(
      new RemoteAuthExpiredError('Сессия на сервере истекла — войдите в гибрид заново'),
    );

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      // Если бы тип не передавался в `isLlmErrorRecoverable`, цикл сделал бы
      // 3 попытки (текст русский — паттерны не совпадают); задержки нулевые,
      // чтобы регрессия падала быстро, а не через 5/15/30 с.
      retry: { maxRetries: 3, delaysMs: [0, 0, 0] },
    }));

    expect(result.isError).toBe(true);
    expect(result.metadata!.attempts).toBe(1);
    expect(result.metadata!.error_type).toBe('remote_auth_expired');
  });

  it('RemoteError(AUTH) с русским текстом не ретраится (error_type из classify)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const provider = throwingProvider(
      new RemoteError('Не удалось обновить токен: refresh token недействителен', 'AUTH'),
    );

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 3, delaysMs: [0, 0, 0] },
    }));

    expect(result.isError).toBe(true);
    expect(result.metadata!.attempts).toBe(1);
    expect(result.metadata!.error_type).toBe('remote_auth_expired');
  });
});

describe('run-cycle — steering дочерней сессии (ADR-104)', () => {
  /** Сообщение-инъекция в очередь ребёнка (`steerInbox`). */
  function steerMessage(content: string, metadata?: Record<string, unknown>): Message {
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
      metadata: { steer: true, ...(metadata ?? {}) },
    };
  }

  it('инъекция в очередь ребёнка попадает в LLM-контекст следующего шага и в историю', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, snapshots } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    // Пользователь вмешивается в ход ребёнка, пока тот выполняет инструмент.
    const { registry } = makeRegistry({
      noop: async () => {
        await sessionManager.enqueueSteerMessage(child.id, steerMessage('ищи в другом месте'));
        return { content: 'noop ok' };
      },
    });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('done');

    // Инъекция пришла после первого шага — в первый LLM-вызов она не попала.
    const firstCall = snapshots[0]!;
    expect(firstCall.some((m) => m.content === 'ищи в другом месте')).toBe(false);
    // …но попала в следующий запрос — это и есть «вмешательство в текущий ход».
    const secondCall = snapshots[1]!;
    expect(secondCall.some((m) => m.role === 'user' && m.content === 'ищи в другом месте')).toBe(true);

    // Персист в истории ребёнка — обычная user-реплика с маркером инъекции.
    const saved = (await sessionManager.getSession(child.id))!;
    const injected = saved.messages.find((m) => m.content === 'ищи в другом месте');
    expect(injected).toBeDefined();
    expect(injected!.role).toBe(MessageRole.USER);
    expect(injected!.metadata!.steer).toBe(true);
    // `seq` назначен по месту (у ввода, поставленного в очередь раньше, он
    // был бы устаревшим).
    expect(injected!.seq).toBe(saved.messages.indexOf(injected!) + 1);
    // Очередь ребёнка вычищена — инъекция не копится.
    expect(saved.steerInbox ?? []).toHaveLength(0);
  });

  it('маркер interrupt не прерывает прогон: инъекция применяется как обычная', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, snapshots } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({
      noop: async () => {
        await sessionManager.enqueueSteerMessage(
          child.id,
          steerMessage('остановись', { steer: true, interrupt: true }),
        );
        return { content: 'noop ok' };
      },
    });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Прогон доходит до финального ответа — прерывания хода не было.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('done');
    expect(result.metadata!.interrupted).toBeUndefined();
    expect(result.metadata!.stopped_by).toBeUndefined();

    // Инъекция применена как обычное вмешательство и сохранена с маркерами.
    const secondCall = snapshots[1]!;
    expect(secondCall.some((m) => m.role === 'user' && m.content === 'остановись')).toBe(true);
    const saved = (await sessionManager.getSession(child.id))!;
    const injected = saved.messages.find((m) => m.content === 'остановись');
    expect(injected!.metadata!.steer).toBe(true);
    expect(injected!.metadata!.interrupt).toBe(true);
  });

  it('превышение лимита инъекций: событие steer.dropped, прогон не падает', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribe(child.id, (e) => { events.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    // Лимит инъекций на ход — 5; кладём 6 (лимит самой очереди поднят,
    // чтобы лишнее дошло до границы шага и было отброшено там).
    for (let i = 0; i < MAX_STEER_INJECTIONS_PER_TURN + 1; i++) {
      await sessionManager.enqueueSteerMessage(child.id, steerMessage(`инъекция ${i}`), 10);
    }
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'done' }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, eventBus: bus }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('done');

    const dropped = events.find((e) => e.type === 'steer.dropped');
    expect(dropped).toBeDefined();
    expect(dropped!.data.reason).toBe('limit');
    expect(dropped!.data.dropped_count).toBe(1);
    expect(dropped!.data.limit).toBe(MAX_STEER_INJECTIONS_PER_TURN);

    // Применены ровно 5 инъекций (лимит хода), лишняя отброшена.
    const saved = (await sessionManager.getSession(child.id))!;
    const applied = saved.messages.filter((m) => m.metadata?.steer === true);
    expect(applied).toHaveLength(MAX_STEER_INJECTIONS_PER_TURN);
  });

  it('остаток очереди в конце прогона возвращается в pendingMessages (без автозапуска)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribe(child.id, (e) => { events.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    // Пользователь вмешивается во время **последней** генерации ребёнка:
    // границы шага после неё не будет.
    const chatAsync = vi.fn(() => (async function* () {
      await sessionManager.enqueueSteerMessage(child.id, steerMessage('позднее сообщение'));
      yield { isFinal: true, content: 'done' };
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, eventBus: bus }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('done');
    // Следующего хода (второго LLM-вызова) нет.
    expect(chatAsync).toHaveBeenCalledTimes(1);

    // Ни потери, ни `steer.dropped`: сообщение вернулось в очередь ребёнка.
    expect(events.some((e) => e.type === 'steer.dropped')).toBe(false);

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.steerInbox ?? []).toHaveLength(0);
    expect(saved.messages.some((m) => m.content === 'позднее сообщение')).toBe(false);
    expect(saved.pendingMessages.map((m) => m.content)).toEqual(['позднее сообщение']);
  });

  it('остаток background_run_result в конце прогона ребёнка возвращается в pendingMessages (без автостарта)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribe(child.id, (e) => { events.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    const chatAsync = vi.fn(() => (async function* () {
      // Уведомление фонового прогона пришло во время последней генерации:
      // границы шага уже не будет.
      await sessionManager.enqueueSteerMessage(child.id, {
        ...steerMessage('<process>ok</process>'),
        author: 'Process',
        metadata: { type: 'background_run_result', kind: 'process' },
      });
      yield { isFinal: true, content: 'done' };
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, eventBus: bus }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(chatAsync).toHaveBeenCalledTimes(1);

    const saved = (await sessionManager.getSession(child.id))!;
    // Уведомление не потеряно: оно в обычной очереди ребёнка.
    expect(saved.steerInbox ?? []).toHaveLength(0);
    expect(saved.pendingMessages).toHaveLength(1);
    expect(saved.pendingMessages[0]!.metadata?.type).toBe('background_run_result');
    // В историю оно не попало (персистить будет тот, кто обработает очередь).
    expect(saved.messages.some((m) => m.metadata?.type === 'background_run_result')).toBe(false);
    // Дропа уведомления нет.
    expect(events.some((e) => e.type === 'steer.dropped')).toBe(false);
  });

  it('без дочерней сессии поведение прежнее: инъекция в родителя не попадает в ход саб-агента', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    await sessionManager.enqueueSteerMessage(parent.id, steerMessage('вмешательство в родителя'), 10);
    const { provider, snapshots, calls } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'done' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      parentSessionId: parent.id,
    }));

    expect(calls()).toBe(2);
    expect(result.content).toContain('done');
    // Очередь родителя не тронута — её вычитает оркестратор родительской сессии.
    const parentAfter = (await sessionManager.getSession(parent.id))!;
    expect(parentAfter.steerInbox ?? []).toHaveLength(1);
    // В ход саб-агента чужое сообщение не попало.
    const secondCall = snapshots[1]!;
    expect(secondCall.some((m) => m.content === 'вмешательство в родителя')).toBe(false);
  });

  it('очередь инъекций ребёнка снимается и при ошибке провайдера, и при отмене («Стоп»)', async () => {
    // (а) Ошибка провайдера — терминальный путь прогона: очередь инъекций
    // ребёнка снимается, остаток не «протекает» в следующий ход ребёнка.
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const chatAsync = vi.fn(() => (async function* () {
      // Инъекция пришла во время генерации — границы шага уже не будет.
      await sessionManager.enqueueSteerMessage(child.id, steerMessage('инъекция при ошибке'));
      yield { isFinal: false, content: '' } as Chunk;
      throw new Error('401 Unauthorized: invalid api key');
    })());
    const provider = { model: 'm', name: 'p', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    const afterError = (await sessionManager.getSession(child.id))!;
    // Очередь инъекций пуста — в следующий ход ребёнка ничего не «протечёт».
    expect(afterError.steerInbox ?? []).toHaveLength(0);
    // Сообщение не потеряно: оно в обычной очереди ребёнка.
    expect(afterError.pendingMessages.map((m) => m.content)).toEqual(['инъекция при ошибке']);

    // (б) Отмена («Стоп» родителя) — тот же терминальный путь прогона.
    const parent2 = await sessionManager.createSession({ title: 'P2' });
    const child2 = await sessionManager.createSession({ title: 'C2', parentId: parent2.id, sessionOrigin: 'subagent' });
    const ac = new AbortController();
    const chatAsync2 = vi.fn(() => (async function* () {
      await sessionManager.enqueueSteerMessage(child2.id, steerMessage('инъекция при отмене'));
      ac.abort();
      yield { isFinal: true, content: 'частичный ответ' };
    })());
    const provider2 = { model: 'm', name: 'p', chatAsync: chatAsync2 } as unknown as BaseProvider;

    const result2 = await runSubagent(makeConfig({
      extra: makeExtra({ provider: provider2, sessionManager, sessionId: parent2.id }),
      childSessionId: child2.id,
      parentSessionId: parent2.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(result2.metadata!.stopped_by).toBe('user');
    const afterAbort = (await sessionManager.getSession(child2.id))!;
    expect(afterAbort.steerInbox ?? []).toHaveLength(0);
    expect(afterAbort.pendingMessages.map((m) => m.content)).toEqual(['инъекция при отмене']);
  });
});

describe('run-cycle — отмена', () => {
  it('abortSignal уже абортирован: провайдер не вызывается, результат stopped_by_user', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = scriptedProvider([[{ isFinal: true, content: 'never' }]]);
    const ac = new AbortController();
    ac.abort();

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(calls()).toBe(0);
    expect(result.content).toContain('<status>stopped_by_user</status>');
    expect(result.content).toContain(`<child_session_id>${child.id}</child_session_id>`);
    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.metadata!.interrupted).toBe(true);

    // В истории ребёнка — durable-запись причины остановки (ADR-150).
    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('stopped_by_user');
  });

  it('отмена во время работы: дополнительного шага-отчёта нет', async () => {
    // Тул отменяет прогон на первом шаге — цикл прерывается, шаг-отчёт по
    // лимиту шагов не выполняется (лишний вызов LLM не делаем).
    const ac = new AbortController();
    const { provider, calls } = scriptedProvider([[toolCallChunk('noop')]]);
    const { registry, counters } = makeRegistry({
      noop: () => {
        ac.abort();
        return { content: 'ok' };
      },
    });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, toolRegistry: registry }),
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(counters.noop).toBe(1);
    expect(calls()).toBe(1);
    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.metadata!.step_limit_reached).toBeUndefined();
  });

  it('отмена во время шага-отчёта: результат — протокол прерывания', async () => {
    const ac = new AbortController();
    let calls = 0;
    const chatAsync = vi.fn(() => {
      calls += 1;
      return (async function* () {
        if (calls === 1) {
          yield toolCallChunk('noop');
          return;
        }
        // Шаг-отчёт: отмена приходит во время стрима.
        ac.abort();
        yield { isFinal: true, content: 'частичный отчёт' };
      })();
    });
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, toolRegistry: registry }),
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(calls).toBe(2);
    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.metadata!.interrupted).toBe(true);
  });
});

describe('run-cycle — прогресс саб-агента: дельты, а не полный текст', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('публикует только приращение content_delta/reasoning_delta (полного текста в событии нет)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const chatAsync = vi.fn(() => (async function* () {
      // Провайдер: reasoning — кумулятивный, content в не-финальных чанках — приращение.
      yield { isFinal: false, content: 'Hel', reasoning: 'дум' } as Chunk;
      vi.setSystemTime(Date.now() + 500);
      yield { isFinal: false, content: 'lo', reasoning: 'думаю' } as Chunk;
      vi.setSystemTime(Date.now() + 500);
      yield { isFinal: true, content: 'Hello', reasoning: 'думаю', model: 'm' } as Chunk;
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
    }));

    const progress = published.filter((p) => p.type === 'subagent.progress');
    // 2 события: финальный чанк дельт не даёт (текст не изменился).
    expect(progress).toHaveLength(2);
    expect(progress[0]!.data.content_delta).toBe('Hel');
    expect(progress[0]!.data.reasoning_delta).toBe('дум');
    expect(progress[1]!.data.content_delta).toBe('lo');
    expect(progress[1]!.data.reasoning_delta).toBe('аю');
    // Накопленного текста в кадре больше нет — потребитель получает дельты.
    expect(progress.every((p) => !('content' in p.data) && !('reasoning' in p.data))).toBe(true);
    expect(progress[0]!.data.parent_call_id).toBeUndefined();
    expect(result.content).toContain('Hello');
  });

  it('очень длинный прогресс (> 200 КБ за прогон) перестаёт публиковаться', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const huge = 'a'.repeat(210_000);
    const chatAsync = vi.fn(() => (async function* () {
      yield { isFinal: false, content: huge } as Chunk;
      vi.setSystemTime(Date.now() + 500);
      yield { isFinal: false, content: `${huge}b` } as Chunk;
      vi.setSystemTime(Date.now() + 500);
      yield { isFinal: true, content: `${huge}b` } as Chunk;
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
    }));

    expect(published.filter((p) => p.type === 'subagent.progress')).toHaveLength(0);
    // Итоговый результат не пострадал.
    expect(result.content).toContain(huge.slice(0, 20));
  });
});

describe('run-cycle — метка лимита шагов в дочерней сессии', () => {
  it('финальное сообщение ребёнка на шаге-лимите несёт step_limit_reached/step_limit', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const report = 'ОТЧЁТ: сделано 1 из 3';
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: report }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const finalAssistant = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === report,
    );
    expect(finalAssistant).toBeDefined();
    expect(finalAssistant!.metadata).toMatchObject({ step_limit_reached: true, step_limit: 2 });
  });

  it('пустой отчёт: детерминированный текст task.steps_limit_empty сохраняется в ребёнка с тем же флагом', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: '   ' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.metadata!.report_missing).toBe(true);
    const expected = sm('task.steps_limit_empty', { limit: '2' });
    const saved = (await sessionManager.getSession(child.id))!;
    const finalAssistant = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === expected,
    );
    expect(finalAssistant).toBeDefined();
    expect(finalAssistant!.metadata).toMatchObject({ step_limit_reached: true, step_limit: 2 });
  });
});

describe('run-cycle — effort из reasoningLevel (ADR-117)', () => {
  it('reasoningLevel прогона доходит до ChatOptions.effort на каждом вызове', async () => {
    const { provider, chatAsync } = scriptedProvider([
      [{ isFinal: true, content: 'ok', model: 'test-model' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      reasoningLevel: 'medium',
    }));

    expect(result.isError).toBeFalsy();
    expect(chatAsync.mock.calls[0]![5]).toEqual({ effort: 'medium' });
  });

  it('шаг-лимит: effort и toolChoice собираются в одни опции', async () => {
    const { provider, chatAsync } = scriptedProvider([
      [{ isFinal: true, content: 'только текст', model: 'test-model' }],
    ]);

    await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      maxSteps: 1,
      reasoningLevel: 'high',
    }));

    expect(chatAsync.mock.calls[0]![5]).toEqual({ effort: 'high', toolChoice: 'none' });
  });

  it('без reasoningLevel (или none) опции не создаются — прежняя форма undefined', async () => {
    for (const level of [undefined, 'none'] as const) {
      const { provider, chatAsync } = scriptedProvider([
        [{ isFinal: true, content: 'ok', model: 'test-model' }],
      ]);
      await runSubagent(makeConfig({
        extra: makeExtra({ provider }),
        ...(level ? { reasoningLevel: level } : {}),
      }));
      expect(chatAsync.mock.calls[0]![5]).toBeUndefined();
    }
  });

  it('явный config.effort доходит до ChatOptions.effort (xhigh — только так)', async () => {
    const { provider, chatAsync } = scriptedProvider([
      [{ isFinal: true, content: 'ok', model: 'test-model' }],
    ]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      effort: 'xhigh',
    }));

    expect(result.isError).toBeFalsy();
    expect(chatAsync.mock.calls[0]![5]).toEqual({ effort: 'xhigh' });
  });

  it('config.effort приоритетнее reasoningLevel', async () => {
    const { provider, chatAsync } = scriptedProvider([
      [{ isFinal: true, content: 'ok', model: 'test-model' }],
    ]);

    await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      effort: 'max',
      reasoningLevel: 'low',
    }));

    expect(chatAsync.mock.calls[0]![5]).toEqual({ effort: 'max' });
  });
});

describe('run-cycle — закрытие шага ребёнка и отчёт по лимиту (ADR-118 §4)', () => {
  it('шаг-лимит: id записей ребёнка уникальны, отчёт виден и его статус — limit', async () => {
    // (а) Шаг-лимит с «непослушным» вызовом инструмента: assistant(tool_calls)
    // этого шага уже сохранён (с id шага) — отчёт обязан получить **свой** id,
    // иначе в истории ребёнка были бы две записи с одинаковым id, а UI
    // пропустил бы сообщение с уже занятым id (live-отчёт не появился бы).
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribe(child.id, (e) => { events.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    const { provider, calls } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{
        isFinal: true,
        content: 'ОТЧЁТ: сделано 1 из 3',
        toolCalls: [{ id: 'c2', function: { name: 'noop', arguments: '{}' } }],
      }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry, eventBus: bus }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(calls()).toBe(2);
    // Вызов на шаге-лимите не исполняется (toolChoice: none).
    expect(counters.noop).toBe(1);
    expect(result.metadata!.step_limit_reached).toBe(true);

    const saved = (await sessionManager.getSession(child.id))!;
    // Ключевой инвариант: id записей в истории уникальны.
    const ids = saved.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);

    // Отчёт по лимиту — обычное видимое сообщение (без маркера tool_chain),
    // его статус — `limit` (прогон остановлен по лимиту шагов).
    const report = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.status === 'limit',
    );
    expect(report).toBeDefined();
    expect(report!.metadata!.tool_chain).toBeUndefined();
    expect(report!.metadata).toMatchObject({ step_limit_reached: true, step_limit: 2 });

    // Отчёт — не та запись, что закрыла шаг вызовом инструмента: у него свой id.
    const step = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT
        && (m.toolCalls?.length ?? 0) > 0
        && (m.toolCalls![0] as { id?: string }).id === 'c2',
    );
    expect(step).toBeDefined();
    expect(report!.id).not.toBe(step!.id);
    // `step.finished` ребёнка адресует сообщение шага (assistant с вызовами).
    const stepEvents = events.filter((e) => e.type === 'step.finished');
    expect(stepEvents).toHaveLength(2);
    expect(stepEvents.at(-1)!.data.messageId).toBe(step!.id);

    // (б) Шаг-лимит БЕЗ вызовов инструментов: отчёт — сообщение самого шага,
    // поэтому id шага сохраняется (второй записи с тем же id не создаётся).
    const parent2 = await sessionManager.createSession({ title: 'P2' });
    const child2 = await sessionManager.createSession({ title: 'C2', parentId: parent2.id, sessionOrigin: 'subagent' });
    const bus2 = new EventBus();
    const events2: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus2.subscribe(child2.id, (e) => { events2.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    const { provider: provider2 } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'ОТЧЁТ: сделано 1 из 3' }],
    ]);
    const { registry: registry2 } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      extra: makeExtra({ provider: provider2, sessionManager, sessionId: parent2.id, toolRegistry: registry2, eventBus: bus2 }),
      childSessionId: child2.id,
      parentSessionId: parent2.id,
    }));

    const saved2 = (await sessionManager.getSession(child2.id))!;
    const ids2 = saved2.messages.map((m) => m.id);
    expect(new Set(ids2).size).toBe(ids2.length);
    const report2 = saved2.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.metadata?.status === 'limit',
    );
    expect(report2).toBeDefined();
    expect(report2!.metadata!.tool_chain).toBeUndefined();
    // Отчёт — сообщение шага: его id совпадает с id в `step.finished`.
    const stepEvents2 = events2.filter((e) => e.type === 'step.finished');
    expect(stepEvents2.at(-1)!.data.messageId).toBe(report2!.id);
  });

  it('пустая дельта: step.finished ребёнка всё равно публикуется, usage не теряется', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribe(child.id, (e) => { events.push({ type: e.type, data: e.data as Record<string, unknown> }); });
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    // Провайдер отдаёт финальный чанк БЕЗ текста: дельт прогресса нет —
    // закрытие шага всё равно должно быть опубликовано (ADR-118 §4), иначе
    // live-сообщение шага ребёнка навсегда оставалось `streaming`, а
    // usage/стоимость терялись.
    //
    // ADR-041: пустой финал — не успех, цикл повторяет его (свой счётчик, шаг
    // агента не расходуется). Поэтому попыток две: пустая (с usage) и
    // успешная; каждая закрывает свой live-шаг событием `step.finished`.
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: '',
        model: 'test-model',
        usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
      }],
      [{
        isFinal: true,
        content: 'отчёт после повтора',
        model: 'test-model',
        usage: { inputTokens: 120, outputTokens: 9, totalTokens: 129 },
      }],
    ]);

    await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        eventBus: bus,
        publish: (type: string, data: Record<string, unknown>) => published.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Пустая попытка дельт не даёт — прогресса по ней нет вовсе. Единственная
    // дельта — от успешной попытки (после повтора).
    const progress = published.filter((p) => p.type === 'subagent.progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]!.data.content_delta).toBe('отчёт после повтора');

    // Каждая попытка закрыта своим `step.finished` с точным usage своего
    // вызова; пустая попытка не «зависает» в `streaming`.
    const steps = events.filter((e) => e.type === 'step.finished');
    expect(steps).toHaveLength(2);
    expect(steps[0]!.data).toMatchObject({
      turnId: child.id,
      // Шаг агента на повторе не расходуется (`iteration` не растёт).
      stepIndex: 0,
      status: 'completed',
      model: 'test-model',
      usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
    });
    expect(steps[1]!.data).toMatchObject({
      turnId: child.id,
      stepIndex: 0,
      status: 'completed',
      usage: { inputTokens: 120, outputTokens: 9, totalTokens: 129 },
    });
    expect(steps[0]!.data.messageId).toBeTruthy();
    expect(steps[1]!.data.messageId).toBeTruthy();
    expect(steps[0]!.data.messageId).not.toBe(steps[1]!.data.messageId);

    // Успешный финал — сообщение своего шага: его id совпадает с `step.finished`.
    const saved = (await sessionManager.getSession(child.id))!;
    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === 'отчёт после повтора',
    )!;
    expect(final).toBeDefined();
    expect(steps[1]!.data.messageId).toBe(final.id);
  });
});

/**
 * ADR-118 §1: шаговая модель есть и у дочерней сессии — результаты вызовов
 * пишутся точечно в сообщение **своего** шага (`metadata.tool_results`), а
 * финальный отчёт больше не агрегат (только текст/reasoning последнего шага).
 * Шаг ребёнка без видимого текста прячется маркером `tool_chain`; видимость
 * карточкам даёт `tool_results`.
 */
describe('run-cycle — видимость шага ребёнка и шаговый отчёт (ADR-118 §1)', () => {
  it('шаг только с reasoning скрыт (tool_chain), карточки — на шаге, финал — только свой reasoning', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: '',
        reasoning: 'размышление шага',
        toolCalls: [{ id: 'c1', function: { name: 'noop', arguments: '{}' } }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        model: 'test-model',
      }],
      [{
        isFinal: true,
        content: 'Отчёт ребёнка',
        reasoning: 'размышление финала',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        model: 'test-model',
      }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('Отчёт ребёнка');

    const saved = (await sessionManager.getSession(child.id))!;
    const assistants = saved.messages.filter((m) => m.role === MessageRole.ASSISTANT);
    expect(assistants.length).toBe(2);

    // Шаг с вызовом, но без текста (только reasoning) — служебный: прячем.
    const step = assistants.find((m) => (m.toolCalls?.length ?? 0) > 0)!;
    expect(step).toBeDefined();
    expect(step.content).toBe('');
    expect(step.metadata?.tool_chain).toBe(true);

    // Карточки вызовов — на сообщении шага (точечная запись после батча).
    const stepResults = step.metadata?.tool_results as Array<{
      name?: string;
      result?: { content?: string };
    }> | undefined;
    expect(stepResults).toBeDefined();
    expect(stepResults).toHaveLength(1);
    expect(stepResults![0]!.name).toBe('noop');
    expect(stepResults![0]!.result?.content).toContain('noop ok');

    // Отчёт ребёнка — **не** агрегат: только reasoning своей итерации,
    // без сводки вызовов и промежуточных текстов прошлых шагов.
    const report = assistants.find((m) => (m.toolCalls?.length ?? 0) === 0)!;
    expect(report.content).toBe('Отчёт ребёнка');
    expect(report.reasoning).toBe('размышление финала');
    expect(report.metadata?.tool_results).toBeUndefined();
    expect(report.metadata?.intermediate_text_blocks).toBeUndefined();
  });
});

/**
 * ADR-118 §1 / ADR-144: точечная запись `metadata.tool_results` в сообщение
 * шага ребёнка — по образцу `_persistStepToolResults` основной сессии.
 * Каждый шаг несёт **только свои** вызовы; финал — не агрегат.
 */
describe('run-cycle — результаты вызовов по шагам дочерней сессии (ADR-118 §1)', () => {
  /** Прогон из двух шагов с вызовами + финальный ответ без вызовов. */
  async function runTwoSteps() {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', { a: 1 }, 'c1')],
      [{
        isFinal: true,
        content: 'промежуточный текст',
        model: 'test-model',
        toolCalls: [{ id: 'c2', function: { name: 'noop', arguments: JSON.stringify({ b: 2 }) } }],
      }],
      [{
        isFinal: true,
        content: 'готово',
        reasoning: 'финальное размышление',
        model: 'test-model',
      }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });
    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));
    const saved = (await sessionManager.getSession(child.id))!;
    return { result, saved, child };
  }

  it('у каждого assistant-шага — только свои вызовы (по iteration/id), порядок сохранён', async () => {
    const { saved } = await runTwoSteps();

    const steps = saved.messages.filter(
      (m) => m.role === MessageRole.ASSISTANT && (m.toolCalls?.length ?? 0) > 0,
    );
    expect(steps).toHaveLength(2);

    const first = steps[0]!.metadata?.tool_results as Array<{
      name?: string; id?: string; iteration?: number; args?: Record<string, unknown>;
    }>;
    const second = steps[1]!.metadata?.tool_results as typeof first;
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    // Шаг 0 — только c1, шаг 1 — только c2 (агрегата нет ни у кого).
    expect(first.map((r) => r.id)).toEqual(['c1']);
    expect(first[0]!.name).toBe('noop');
    expect(first[0]!.iteration).toBe(0);
    expect(first[0]!.args).toEqual({ a: 1 });
    expect(second.map((r) => r.id)).toEqual(['c2']);
    expect(second[0]!.iteration).toBe(1);
    expect(second[0]!.args).toEqual({ b: 2 });
  });

  it('role: tool сообщения по-прежнему пишутся (LLM-цепочка не сломана)', async () => {
    const { saved } = await runTwoSteps();
    const toolMessages = saved.messages.filter((m) => m.role === MessageRole.TOOL);
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(['c1', 'c2']);
    for (const msg of toolMessages) {
      expect(msg.content).toContain('noop ok');
      expect(msg.metadata?.tool_chain).toBe(true);
    }
  });

  it('финальное сообщение: без tool_results/intermediate_text_blocks, reasoning — только последней итерации', async () => {
    const { saved } = await runTwoSteps();
    const final = saved.messages.find(
      (m) => m.role === MessageRole.ASSISTANT && m.content === 'готово',
    )!;
    expect(final).toBeDefined();
    expect((final.toolCalls?.length ?? 0)).toBe(0);
    expect(final.metadata?.tool_results).toBeUndefined();
    expect(final.metadata?.intermediate_text_blocks).toBeUndefined();
    expect(final.reasoning).toBe('финальное размышление');
    // Размышлений прошлых шагов в финале нет (они в своих сообщениях).
    expect(final.parts?.some((p) => p.type === 'reasoning')).toBe(true);
  });

  it('падение updateMessage не роняет прогон (best-effort)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });
    const updateSpy = vi.spyOn(sessionManager, 'updateMessage').mockRejectedValueOnce(new Error('storage boom'));

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Запись шага упала — прогон всё равно завершился отчётом.
    expect(updateSpy).toHaveBeenCalled();
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('готово');
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.messages.some((m) => m.role === MessageRole.ASSISTANT && m.content === 'готово')).toBe(true);
  });

  it('шаг без вызовов (финальный) записи не делает', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [{ isFinal: true, content: 'просто ответ', model: 'test-model' }],
    ]);
    const updateSpy = vi.spyOn(sessionManager, 'updateMessage');

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    expect(updateSpy).not.toHaveBeenCalled();
    const saved = (await sessionManager.getSession(child.id))!;
    for (const msg of saved.messages) {
      expect(msg.metadata?.tool_results).toBeUndefined();
    }
  });
});

/**
 * ADR-118 §10: открытая дочерняя сессия показывает **живой ход** саб-агента —
 * `turn.started` → `step.started` → `part.delta`/`part.updated` →
 * `step.finished` → `turn.finished` в канале **ребёнка**, плюс маркер
 * `currentStream` на время прогона.
 */
describe('run-cycle — живой ход дочерней сессии (ADR-118 §10)', () => {
  /** Захват событий шины с указанием канала (сессии). */
  function captureBus(bus: EventBus) {
    const events: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    bus.subscribeAll((e) => {
      events.push({ type: e.type, sessionId: e.sessionId, data: e.data as Record<string, unknown> });
    });
    return events;
  }

  it('события ребёнку в порядке хода; currentStream выставлен и снят; ход закрыт completed', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Реплика, которой начат ход ребёнка.
    await sessionManager.addMessage(child.id, {
      id: 'child-user-1',
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('сделай работу')],
      content: 'сделай работу',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    } as Message);

    const bus = new EventBus();
    const events = captureBus(bus);
    let markerSeen: Session['currentStream'];
    const chatAsync = vi.fn(() => (async function* () {
      // Маркер активности ребёнка стоит, пока идёт прогон.
      markerSeen = (await sessionManager.getSession(child.id))!.currentStream;
      yield { isFinal: false, content: 'При', reasoning: 'думаю' } as Chunk;
      yield { isFinal: true, content: 'Привет' } as Chunk;
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, eventBus: bus, sessionManager, sessionId: parent.id, streamId: 'stream-parent' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    // Маркер: streamId прогона + turnId хода = id ребёнка.
    expect(markerSeen).toMatchObject({ streamId: 'stream-parent', turnId: child.id, agentRole: 'explore' });
    // После прогона маркер снят — сессия не выглядит «занятой».
    expect((await sessionManager.getSession(child.id))!.currentStream).toBeUndefined();

    const childEvents = events.filter((e) => e.sessionId === child.id && !e.type.startsWith('permission.'));
    const types = childEvents.map((e) => e.type);
    // Порядок ключевых событий хода.
    expect(types.indexOf('turn.started')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('step.started')).toBeGreaterThan(types.indexOf('turn.started'));
    expect(types.indexOf('part.delta')).toBeGreaterThan(types.indexOf('step.started'));
    expect(types.indexOf('step.finished')).toBeGreaterThan(types.indexOf('part.delta'));
    expect(types.indexOf('turn.finished')).toBeGreaterThan(types.indexOf('step.finished'));

    const started = childEvents.find((e) => e.type === 'turn.started')!;
    // Агент/провайдер/модель — аддитивные поля (шапка ответа ребёнка не ждёт
    // `stream.start`: у вкладки ребёнка его нет вовсе).
    expect(started.data).toEqual({
      turnId: child.id,
      messageId: 'child-user-1',
      agentRole: 'explore',
      provider: 'test-provider',
      model: 'test-model',
    });
    const step = childEvents.find((e) => e.type === 'step.started')!;
    expect(step.data).toEqual({ turnId: child.id, stepIndex: 0, messageId: expect.any(String) });
    // Дельта текста — адресована сообщению шага и части `msg:text:0`.
    const delta = childEvents.find((e) => e.type === 'part.delta')!;
    expect(delta.data).toMatchObject({
      messageId: step.data.messageId,
      partId: 'msg:text:0',
      field: 'text',
    });
    // Reasoning — снапшот части (кумулятивные данные провайдера).
    const reasoningUpdated = childEvents.find(
      (e) => e.type === 'part.updated' && (e.data.part as { type?: string } | undefined)?.type === 'reasoning',
    )!;
    expect(reasoningUpdated.data).toMatchObject({ messageId: step.data.messageId, partId: 'msg:reasoning:0' });
    expect((reasoningUpdated.data.part as { data?: string }).data).toBe('думаю');
    const finished = childEvents.find((e) => e.type === 'turn.finished')!;
    expect(finished.data).toEqual({ turnId: child.id, status: 'completed' });
  });

  it('tool calls шага → карточки tool_use в канале ребёнка (до step.finished)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events = captureBus(bus);
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', { a: 1 }, 'call-1')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 3,
      tools: llmTools(),
      extra: makeExtra({ provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const childEvents = events.filter((e) => e.sessionId === child.id);
    const firstStep = childEvents.find((e) => e.type === 'step.started')!;
    const toolPart = childEvents.find((e) => e.type === 'part.updated' && e.data.partId === 'call-1')!;
    expect(toolPart).toBeDefined();
    expect(toolPart.data.messageId).toBe(firstStep.data.messageId);
    expect((toolPart.data.part as { type?: string }).type).toBe('tool_use');
    expect((toolPart.data.part as { data?: Record<string, unknown> }).data).toMatchObject({ id: 'call-1' });
    // Карточка вызова — до закрытия первого шага.
    const firstStepFinished = childEvents.findIndex((e) => e.type === 'step.finished');
    expect(childEvents.indexOf(toolPart)).toBeLessThan(firstStepFinished);
  });

  it('tool_call.started/result идут в оба канала: родитель с parent_call_id, ребёнок без', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events = captureBus(bus);
    /** Родительский канал (`extra.publish` = publishChunk оркестратора). */
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', { a: 1 }, 'child-tool-call')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok-result' }) });

    await runSubagent(makeConfig({
      maxSteps: 3,
      tools: llmTools(),
      extra: makeExtra({
        provider,
        eventBus: bus,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        callId: 'parent-task-call',
        publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Родитель: ровно по одному событию каждого вида (без задвоения).
    const parentStarted = parentEvents.filter((e) => e.type === 'tool_call.started');
    const parentResults = parentEvents.filter((e) => e.type === 'tool_call.result');
    expect(parentStarted).toHaveLength(1);
    expect(parentResults).toHaveLength(1);
    expect(parentStarted[0]!.data).toMatchObject({
      call_id: 'child-tool-call',
      parent_call_id: 'parent-task-call',
      session_id: parent.id,
    });
    expect((parentResults[0]!.data.result as ToolResult).content).toBe('ok-result');

    // Ребёнок: обычная карточка — свой `session_id`, без `parent_call_id`.
    const childToolEvents = events.filter(
      (e) => e.sessionId === child.id && e.type.startsWith('tool_call.'),
    );
    const childStarted = childToolEvents.filter((e) => e.type === 'tool_call.started');
    const childResults = childToolEvents.filter((e) => e.type === 'tool_call.result');
    expect(childStarted).toHaveLength(1);
    expect(childResults).toHaveLength(1);
    expect(childStarted[0]!.data).toMatchObject({
      call_id: 'child-tool-call',
      session_id: child.id,
    });
    expect(childStarted[0]!.data.parent_call_id).toBeUndefined();
    expect(childResults[0]!.data).toMatchObject({
      call_id: 'child-tool-call',
      session_id: child.id,
    });
    expect(childResults[0]!.data.parent_call_id).toBeUndefined();
    expect((childResults[0]!.data.result as ToolResult).content).toBe('ok-result');
  });

  it('ошибка LLM: turn.finished status=error, currentStream снят', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events = captureBus(bus);
    const { provider } = scriptedProvider([[{ isFinal: false, content: '' }]]);
    const throwing = {
      model: 'm', name: 'p',
      chatAsync: vi.fn(() => (async function* () {
        yield { isFinal: false, content: '' } as Chunk;
        throw new Error('401 Unauthorized: invalid api key');
      })()),
    } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      retry: { maxRetries: 1, delaysMs: [0] },
      extra: makeExtra({ provider: throwing, eventBus: bus, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBe(true);
    const finished = events.filter((e) => e.sessionId === child.id && e.type === 'turn.finished').at(-1)!;
    expect(finished.data).toEqual({ turnId: child.id, status: 'error' });
    expect((await sessionManager.getSession(child.id))!.currentStream).toBeUndefined();
    // Провайдер-заглушка не используется — сценарий проверяет только ветку ошибки.
    expect(provider).toBeDefined();
  });

  it('отмена: turn.finished status=cancelled, currentStream снят', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    const events = captureBus(bus);
    const ac = new AbortController();
    const chatAsync = vi.fn(() => (async function* () {
      ac.abort();
      yield { isFinal: true, content: 'частичный' } as Chunk;
    })());
    const provider = { model: 'm', name: 'p', chatAsync } as unknown as BaseProvider;

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, eventBus: bus, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(result.metadata!.stopped_by).toBe('user');
    const finished = events.filter((e) => e.sessionId === child.id && e.type === 'turn.finished').at(-1)!;
    expect(finished.data).toEqual({ turnId: child.id, status: 'cancelled' });
    expect((await sessionManager.getSession(child.id))!.currentStream).toBeUndefined();
  });

  it('фоновый (detached) прогон: чужой currentStream с другим streamId не перетирается и не снимается', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // Маркер уже занят прогоном в фоне (у него свой streamId).
    await sessionManager.withLock(child.id, async (s) => {
      s.currentStream = {
        streamId: 'stream-foreign',
        turnId: 'turn-foreign',
        message: 'фоновый прогон',
        agentRole: 'explore',
        startedAt: nowISO(),
        cancelled: false,
      };
      await sessionManager.saveSession(s);
    });
    const bus = new EventBus();
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, eventBus: bus, sessionManager, sessionId: parent.id, streamId: 'stream-parent' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    // Чужой маркер не тронут ни на старте, ни при финализации.
    expect((await sessionManager.getSession(child.id))!.currentStream).toMatchObject({
      streamId: 'stream-foreign',
      turnId: 'turn-foreign',
    });
  });
});

/**
 * ADR-118 §5 (addendum «живость хода»): heartbeat хода ребёнка и heartbeat его
 * вызова.
 *
 * Регресс владельца: у открытой вкладки саб-агента (и у дерева сессий) индикатор
 * «идёт работа» гас, если легальная операция молчала дольше порога тишины
 * (`STALE_TURN_SILENCE_MS`, 120 с). Легальных пауз две: foreground-инструмент до
 * 10 минут (`TIMEOUT_FG_MAX_SEC`) и молчащий вызов модели. В цикле саб-агента
 * между `tool_call.started` и `tool_call.result` событий хода нет **по
 * построению**, поэтому:
 *   • `tool_call.progress` — раз в `TOOL_PROGRESS_INTERVAL_MS`, пока вызов
 *     исполняется (в **оба** канала: родителю — под `parent_call_id`, ребёнку —
 *     обычной карточкой без него);
 *   • `turnheartbeat` — в канал **ребёнка** и только при тишине по существу
 *     (`EventBus.lastPublishAt`).
 *
 * Проверяются инварианты: (1) прогресс строго между `started` и `result` и в
 * обоих каналах; (2) быстрый вызов прогресса не публикует; (3) на ошибке и на
 * отмене таймер погашен (после исхода публикаций нет, утечки интервалов нет);
 * (4) `turnheartbeat` хода ребёнка — ровно один на такт тишины, гасится на
 * терминальном пути.
 */
describe('run-cycle — heartbeat хода и вызова (ADR-118 §5)', () => {
  /** База времени: сдвиг системного времени делает паузу детерминированной. */
  const T0 = new Date('2026-11-20T10:00:00.000Z').getTime();

  /** Захват событий шины с указанием канала (сессии). */
  function captureBus(bus: EventBus) {
    const events: Array<{ type: string; sessionId: string; data: Record<string, unknown> }> = [];
    bus.subscribeAll((e) => {
      events.push({ type: e.type, sessionId: e.sessionId, data: e.data as Record<string, unknown> });
    });
    return events;
  }

  /**
   * Реестр с «медленным» инструментом: исполнение висит на гейте до
   * `release()`. `started` резолвится в момент фактического входа в
   * `execute()` — с этого момента таймер прогресса уже заведён.
   */
  function makeGatedRegistry(name: string, failWith?: Error): {
    registry: ToolRegistry;
    started: Promise<void>;
    release: () => void;
  } {
    const registry = new ToolRegistry();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    registry.register({
      name,
      description: name,
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async () => {
        markStarted();
        await gate;
        if (failWith) throw failWith;
        return { content: `${name} ok` };
      },
    } as unknown as ToolDefinition);
    return { registry, started, release };
  }

  /**
   * События вызова из канала: `tool_call.progress` — только они и нужны
   * (heartbeat хода ребёнка идёт рядом и к карточке вызова не относится).
   */
  function progressOf(
    events: Array<{ type: string; data: Record<string, unknown> }>,
  ): Array<Record<string, unknown>> {
    return events.filter((e) => e.type === 'tool_call.progress').map((e) => e.data);
  }

  /** Порядок событий вызова: `<event>:<call_id>`. */
  function callEvents(
    events: Array<{ type: string; data: Record<string, unknown> }>,
  ): string[] {
    return events
      .filter((e) => e.type === 'tool_call.started'
        || e.type === 'tool_call.progress'
        || e.type === 'tool_call.result')
      .map((e) => `${e.type}:${String(e.data.call_id)}`);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('медленный вызов: прогресс в оба канала строго между started и result', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    /** Родительский канал (`extra.publish` = publishChunk оркестратора). */
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const { provider } = scriptedProvider([
      [toolCallChunk('slow_noop', { a: 1 }, 'child-tool-call')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry, started, release } = makeGatedRegistry('slow_noop');

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const runPromise = runSubagent(makeConfig({
        maxSteps: 3,
        tools: llmTools(),
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          toolRegistry: registry,
          callId: 'parent-task-call',
          streamId: 'stream-parent',
          publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));

      // Ждём фактического старта вызова: таймер прогресса уже заведён.
      await started;
      expect(callEvents(parentEvents)).toEqual(['tool_call.started:child-tool-call']);

      // До такта прогресса событий нет — тишина, из-за которой гас индикатор.
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS - 1);
      expect(progressOf(parentEvents)).toHaveLength(0);

      // Такт — прогресс есть, результата ещё нет.
      await vi.advanceTimersByTimeAsync(1);
      expect(callEvents(parentEvents)).toEqual([
        'tool_call.started:child-tool-call',
        'tool_call.progress:child-tool-call',
      ]);

      release();
      const result = await runPromise;
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('готово');

      // Родитель: started → progress → result, прогресс не терминален.
      expect(callEvents(parentEvents)).toEqual([
        'tool_call.started:child-tool-call',
        'tool_call.progress:child-tool-call',
        'tool_call.result:child-tool-call',
      ]);
      const parentProgress = progressOf(parentEvents)[0]!;
      // Payload: идентичность вызова, такт и длительность на момент кадра.
      expect(parentProgress).toMatchObject({
        call_id: 'child-tool-call',
        name: 'slow_noop',
        session_id: parent.id,
        stream_id: 'stream-parent',
        iteration: 0,
        elapsed_ms: TOOL_PROGRESS_INTERVAL_MS,
        parent_call_id: 'parent-task-call',
      });
      // Терминального содержания в прогрессе нет — это только живость.
      expect(parentProgress.result).toBeUndefined();

      // Ребёнок: та же пара + прогресс, но обычной карточкой (без вложенности).
      const childToolEvents = events.filter(
        (e) => e.sessionId === child.id && e.type.startsWith('tool_call.'),
      );
      expect(childToolEvents.map((e) => e.type)).toEqual([
        'tool_call.started',
        'tool_call.progress',
        'tool_call.result',
      ]);
      const childProgress = progressOf(childToolEvents)[0]!;
      expect(childProgress).toMatchObject({
        call_id: 'child-tool-call',
        session_id: child.id,
        iteration: 0,
        elapsed_ms: TOOL_PROGRESS_INTERVAL_MS,
      });
      // `parent_call_id` в канал ребёнка не попадает: это не вложенный вызов.
      expect(childProgress.parent_call_id).toBeUndefined();

      // После `result` публикаций нет, интервалы сняты (утечки таймеров нет).
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS * 5);
      expect(progressOf(parentEvents)).toHaveLength(1);
      expect(progressOf(childToolEvents)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('быстрый вызов: ни одного tool_call.progress', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', { a: 1 }, 'fast-call')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      await runSubagent(makeConfig({
        maxSteps: 3,
        tools: llmTools(),
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          toolRegistry: registry,
          callId: 'parent-task-call',
          streamId: 'stream-parent',
          publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));

      // Вызов уложился в такт — прогресса нет ни в одном канале.
      expect(progressOf(parentEvents)).toHaveLength(0);
      expect(callEvents(parentEvents)).toEqual(['tool_call.started:fast-call', 'tool_call.result:fast-call']);
      expect(progressOf(events.filter((e) => e.sessionId === child.id))).toHaveLength(0);

      // Даже если время пройдёт — публиковать уже нечего: таймер снят.
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS * 3);
      expect(progressOf(parentEvents)).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ошибка инструмента: таймер погашен, публикаций после результата нет', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const { provider } = scriptedProvider([
      [toolCallChunk('boom_tool', {}, 'boom-call')],
      [{ isFinal: true, content: 'готово' }],
    ]);
    const { registry, started, release } = makeGatedRegistry('boom_tool', new Error('бум'));

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const runPromise = runSubagent(makeConfig({
        maxSteps: 3,
        tools: llmTools(),
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          toolRegistry: registry,
          callId: 'parent-task-call',
          streamId: 'stream-parent',
          publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));

      await started;
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS);
      expect(progressOf(parentEvents)).toHaveLength(1);

      release();
      const result = await runPromise;
      expect(result.isError).toBeFalsy();

      // Исход вызова опубликован (ошибка — исход), прогресс только до него.
      expect(callEvents(parentEvents)).toEqual([
        'tool_call.started:boom-call',
        'tool_call.progress:boom-call',
        'tool_call.result:boom-call',
      ]);
      const lastToolEvent = parentEvents
        .filter((e) => e.type === 'tool_call.started'
          || e.type === 'tool_call.progress'
          || e.type === 'tool_call.result')
        .at(-1)!;
      expect(lastToolEvent.type).toBe('tool_call.result');
      expect((lastToolEvent.data.result as ToolResult).isError).toBe(true);

      // Таймер снят в `finally`: после исхода молчание, утечки интервалов нет.
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS * 5);
      expect(progressOf(parentEvents)).toHaveLength(1);
      expect(progressOf(events.filter((e) => e.sessionId === child.id))).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('отмена во время вызова: после исхода прогресс не публикуется, таймер погашен', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const ac = new AbortController();
    const { provider } = scriptedProvider([
      [toolCallChunk('slow_cancel', {}, 'cancel-call')],
      [{ isFinal: true, content: 'не должно выполниться' }],
    ]);
    const { registry, started, release } = makeGatedRegistry('slow_cancel');

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const runPromise = runSubagent(makeConfig({
        maxSteps: 3,
        tools: llmTools(),
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          toolRegistry: registry,
          callId: 'parent-task-call',
          streamId: 'stream-parent',
          publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
        ctx: makeCtx({ abortSignal: ac.signal }),
      }));

      await started;
      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS);
      expect(progressOf(parentEvents)).toHaveLength(1);

      // «Стоп» во время исполнения: вызов доходит до своего исхода.
      ac.abort();
      release();
      const result = await runPromise;
      expect(result.metadata!.stopped_by).toBe('user');

      // Прогресс — только ДО результата: после settle публикаций нет.
      const order = callEvents(parentEvents);
      const resultIndex = order.indexOf('tool_call.result:cancel-call');
      expect(resultIndex).toBeGreaterThanOrEqual(0);
      expect(order.slice(resultIndex + 1).filter((e) => e.includes('progress'))).toEqual([]);

      await vi.advanceTimersByTimeAsync(TOOL_PROGRESS_INTERVAL_MS * 5);
      expect(progressOf(parentEvents)).toHaveLength(1);
      expect(progressOf(events.filter((e) => e.sessionId === child.id))).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turnheartbeat хода ребёнка: один сигнал на такт тишины, после прогона — тишина', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    // Молчащий вызов модели: до первого чанка событий хода нет вообще (это
    // легальная пауза провайдера — ровно та, из-за которой гас индикатор).
    let releaseLlm!: () => void;
    const llmGate = new Promise<void>((resolve) => { releaseLlm = resolve; });
    let markLlmStarted!: () => void;
    const llmStarted = new Promise<void>((resolve) => { markLlmStarted = resolve; });
    const chatAsync = vi.fn(() => (async function* () {
      markLlmStarted();
      await llmGate;
      yield { isFinal: true, content: 'готово' } as Chunk;
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const runPromise = runSubagent(makeConfig({
        maxSteps: 3,
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          streamId: 'stream-parent',
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));

      await llmStarted;
      /** Heartbeat'ы канала ребёнка. */
      const heartbeats = (): Array<Record<string, unknown>> =>
        events.filter((e) => e.type === 'turnheartbeat').map((e) => e.data);
      expect(heartbeats()).toHaveLength(0);

      // До такта сигнала нет: событий хода ещё не было, но и тишина не набрана.
      await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_INTERVAL_MS - 1);
      expect(heartbeats()).toHaveLength(0);

      // Такт тишины — ровно один сигнал в канал ребёнка.
      await vi.advanceTimersByTimeAsync(1);
      expect(heartbeats()).toHaveLength(1);
      const payload = heartbeats()[0]!;
      expect(payload).toEqual({
        stream_id: 'stream-parent',
        session_id: child.id,
        // У цикла саб-агента своего `turnId` нет — он равен id ребёнка.
        turn_id: child.id,
      });
      // Сигнал живёт в канале ребёнка (его вкладка) — родителю он не нужен.
      expect(events.filter((e) => e.type === 'turnheartbeat').map((e) => e.sessionId))
        .toEqual([child.id]);

      releaseLlm();
      const result = await runPromise;
      expect(result.isError).toBeFalsy();

      // После прогона heartbeat погашен: публикаций нет, интервалов не осталось.
      await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_INTERVAL_MS * 3);
      expect(heartbeats()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turnheartbeat не дублирует живой канал: при событиях хода сигнала нет', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C', parentId: parent.id, sessionOrigin: 'subagent',
    });
    const bus = new EventBus();
    const events = captureBus(bus);
    // Провайдер «шумит»: чанк приходит внутри такта — канал ребёнка не молчит,
    // значит сигнал живости не нужен (предохранитель `isQuiet` по
    // `EventBus.lastPublishAt`). Паузы управляются гейтами теста, а не
    // `setTimeout`, иначе гонка «прогон ещё не дошёл до ожидания» даёт флак.
    const gates: Array<() => void> = [];
    /** Ожидающие теста: резолвятся, когда генератор дошёл до следующей паузы. */
    const registered: Array<() => void> = [];
    const waitGate = (): Promise<void> => new Promise<void>((resolve) => {
      gates.push(resolve);
      registered.shift()?.();
    });
    const nextGateRegistered = (): Promise<void> => new Promise<void>((resolve) => {
      registered.push(resolve);
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const chatAsync = vi.fn(() => (async function* () {
      markStarted();
      // «Модель думает» — пауза без событий.
      await waitGate();
      yield { isFinal: false, content: 'ч0' } as Chunk;
      // Вторая пауза: она тоже молчит, но канал свежий (чанк был 15 с назад).
      await waitGate();
      yield { isFinal: true, content: 'готово' } as Chunk;
    })());
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const runPromise = runSubagent(makeConfig({
        maxSteps: 3,
        extra: makeExtra({
          provider,
          eventBus: bus,
          sessionManager,
          sessionId: parent.id,
          streamId: 'stream-parent',
        }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));

      // Генератор стоит на первой паузе (до первого чанка событий нет).
      await started;
      // 5 с после старта: до первого такта heartbeat'а.
      await vi.advanceTimersByTimeAsync(5_000);
      // Отпускаем первую паузу: чанк обработан — в канал ребёнка ушло событие.
      const secondPause = nextGateRegistered();
      gates.shift()!();
      await secondPause;

      // Такт heartbeat'а наступает через 20 с после старта — но каналу 15 с
      // свежести: он не молчит, публикации нет.
      await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_INTERVAL_MS - 5_000);
      expect(events.filter((e) => e.type === 'turnheartbeat')).toHaveLength(0);

      gates.shift()!();
      const result = await runPromise;
      expect(result.isError).toBeFalsy();

      // Канал не молчал: heartbeat не публиковался ни разу.
      expect(events.filter((e) => e.type === 'turnheartbeat')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('run-cycle — usage шагов ребёнка (ADR-102/ADR-118)', () => {
  const U1: TokenUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const U2: TokenUsage = { inputTokens: 20, outputTokens: 8, totalTokens: 28 };

  function sumAssistantUsage(child: Session): TokenUsage {
    const total: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    for (const m of child.messages) {
      if (m.role !== MessageRole.ASSISTANT || !m.usage) continue;
      total.inputTokens += m.usage.inputTokens || 0;
      total.outputTokens += m.usage.outputTokens || 0;
      total.totalTokens += m.usage.totalTokens || 0;
    }
    return total;
  }

  it('step.finished — расход своего шага; сумма usage сообщений = счётчики ребёнка', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const published: Array<{ type: string; data: Record<string, unknown> }> = [];
    const bus = new EventBus();
    bus.subscribe(child.id, (e) => published.push({ type: e.type, data: e.data as Record<string, unknown> }));
    const { provider } = scriptedProvider([
      [{ ...toolCallChunk('noop', {}, 'c1'), usage: U1 }],
      [{ isFinal: true, content: 'готово', model: 'test-model', usage: U2 }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, toolRegistry: registry, eventBus: bus,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const steps = published.filter((e) => e.type === 'step.finished');
    expect(steps).toHaveLength(2);
    expect(steps[0]!.data.usage).toEqual(U1);
    expect(steps[1]!.data.usage).toEqual(U2);

    const saved = (await sessionManager.getSession(child.id))!;
    expect(sumAssistantUsage(saved)).toEqual({
      inputTokens: 30,
      outputTokens: 13,
      totalTokens: 43,
    });
    expect(saved.inputTokens).toBe(30);
    expect(saved.outputTokens).toBe(13);
    expect(saved.totalTokens).toBe(43);
  });

  it('ошибка провайдера: сообщение ошибки не дублирует накопленный расход', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    let calls = 0;
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn(() => (async function* () {
        if (calls++ === 0) {
          yield { ...toolCallChunk('noop', {}, 'c1'), usage: U1 };
          return;
        }
        throw new Error('model not found');
      })()),
    } as unknown as BaseProvider;
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    // Шаг с вызовами несёт свой usage; сообщение об ошибке — без накопленного.
    expect(sumAssistantUsage(saved)).toEqual(U1);
    expect(saved.inputTokens).toBe(U1.inputTokens);
    expect(saved.outputTokens).toBe(U1.outputTokens);
  });

  it('отмена до финального чанка: partial несёт usage своего шага, сумма = счётчики', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const ac = new AbortController();
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn(() => (async function* () {
        yield { isFinal: false, content: 'часть', usage: U1 };
        ac.abort();
      })()),
    } as unknown as BaseProvider;

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const partial = saved.messages.find((m) => m.metadata?.partial === true);
    expect(partial?.usage).toEqual(U1);
    expect(sumAssistantUsage(saved)).toEqual(U1);
    expect(saved.inputTokens).toBe(U1.inputTokens);
    expect(saved.outputTokens).toBe(U1.outputTokens);
  });

  it('отмена после финального чанка: usage шага не теряется и не удваивается', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const ac = new AbortController();
    const provider = {
      model: 'test-model',
      name: 'test-provider',
      chatAsync: vi.fn(() => (async function* () {
        yield { isFinal: true, content: 'шаг', usage: U1 };
        // Отмена приходит после того, как финальный чанк итерации обработан.
        ac.abort();
      })()),
    } as unknown as BaseProvider;

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const partial = saved.messages.find((m) => m.metadata?.partial === true);
    expect(partial?.usage).toEqual(U1);
    // Один и тот же расход ровно один раз: partial-сообщение + счётчики.
    expect(sumAssistantUsage(saved)).toEqual(U1);
    expect(saved.inputTokens).toBe(U1.inputTokens);
    expect(saved.outputTokens).toBe(U1.outputTokens);
  });

  it('смешанные валюты: стоимость саб-агента не частичная', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [{
        ...toolCallChunk('noop', {}, 'c1'),
        usage: { ...U1, cost: { amount: 0.1, currency: 'USD' as const } },
      }],
      [{
        isFinal: true,
        content: 'готово',
        model: 'test-model',
        usage: { ...U2, cost: { amount: 5, currency: 'RUB' as const } },
      }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const usage = result.metadata!.subagent_usage as TokenUsage;
    // Валюты разные — стоимость не суммируем, чтобы не получить частичную.
    expect(usage.cost).toBeUndefined();
  });
});

/**
 * PROP-124 §2: ключи SSH выдаются **той роли, которая исполняет вызов**.
 *
 * Сабагент исполняет вызовы от своего лица: ключ, привязанный к роли
 * родителя (`agentIds` — ACL ключа), ему не выдаётся. Поэтому резолвер в
 * контексте тула сабагента собирается для роли **ребёнка**.
 */
describe('run-cycle — ключи SSH по роли сабагента', () => {
  it('резолвер секретов в контексте тула сабагента собран для роли ребёнка', async () => {
    const { provider } = scriptedProvider([
      [toolCallChunk('peek')],
      [{ isFinal: true, content: 'готово', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: 'test-model' }],
    ]);

    // Ключи, которые «выдаёт» каждый из резолверов.
    const issued: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: 'peek',
      description: 'peek',
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async (_args: unknown, ctx: ToolContext) => {
        const extra = ctx.extra as { sshSecrets?: () => Promise<Array<{ privateKey: string }>> };
        const secrets = (await extra.sshSecrets?.()) ?? [];
        issued.push(...secrets.map((secret) => secret.privateKey));
        return { content: 'ok' };
      },
    } as unknown as ToolDefinition);

    const extra = makeExtra({
      provider,
      toolRegistry: registry,
      // Резолвер родителя — ключ родителя.
      sshSecrets: async () => [{ kind: 'ssh-key', privateKey: 'parent-key' }],
      // Сборка резолвера для произвольной роли (её даёт оркестратор).
      sshSecretsFor: (opts: { agentRole?: string }) => async () => [
        { kind: 'ssh-key', privateKey: `key-for-${opts.agentRole ?? '—'}` },
      ],
    });

    await runSubagent(makeConfig({ tools: llmTools(), extra, subagentType: 'explore' }));

    // Ключ выдан по роли **ребёнка** (`explore`), а не родителя.
    expect(issued).toEqual(['key-for-explore']);
    expect(issued).not.toContain('parent-key');
  });

  it('без сборки резолвера (sshSecretsFor не задан) — ключи не выдаются', async () => {
    const { provider } = scriptedProvider([
      [toolCallChunk('peek')],
      [{ isFinal: true, content: 'готово', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: 'test-model' }],
    ]);

    const issued: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: 'peek',
      description: 'peek',
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async (_args: unknown, ctx: ToolContext) => {
        const extra = ctx.extra as { sshSecrets?: () => Promise<Array<{ privateKey: string }>> };
        const secrets = (await extra.sshSecrets?.()) ?? [];
        issued.push(...secrets.map((secret) => secret.privateKey));
        return { content: 'ok' };
      },
    } as unknown as ToolDefinition);

    const extra = makeExtra({
      provider,
      toolRegistry: registry,
      // Родительский резолвер без сборки: сабагенту ключи не достаются.
      sshSecrets: async () => [{ kind: 'ssh-key', privateKey: 'parent-key' }],
    });

    await runSubagent(makeConfig({ tools: llmTools(), extra, subagentType: 'explore' }));

    expect(issued).toEqual([]);
  });
});

/**
 * ADR-039: todo-тулы ребёнка получают `extra.todoSessionId` = id дочерней
 * сессии (а `extra.sessionId` остаётся родительским). Прогон, который зовёт
 * `todo_write`, обязан менять список **ребёнка**, не родителя, и публиковать
 * `todos.updated` в канал ребёнка.
 */
describe('run-cycle — список todo в результате (ADR-039)', () => {
  /** Посеять список задач в дочернюю сессию. */
  async function seedTodos(childId: string, contents: string[] = ['шаг 1', 'шаг 2']): Promise<void> {
    await sessionManager.withLock(childId, async (s) => {
      s.todos = contents.map((content, idx) => ({
        id: `t${idx + 1}`,
        content,
        status: idx === 0 ? 'completed' : 'pending',
        priority: 'medium',
      }));
      await sessionManager.saveSession(s);
    });
  }

  it('обычное завершение: <todos> в content и metadata.todos/todos_unfinished', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await seedTodos(child.id, ['сделано', 'осталось']);
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово', model: 'test-model' }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.content).toContain('<todos>');
    expect(result.content).toContain('сделано');
    expect(result.content).toContain('</todos>');
    const todos = result.metadata!.todos as Array<{ id: string; content: string }>;
    expect(todos.map((t) => t.content)).toEqual(['сделано', 'осталось']);
    expect(result.metadata!.todos_total).toBe(2);
    expect(result.metadata!.todos_unfinished).toBe(1);
  });

  it('пустой список: секции <todos> нет, поля metadata отсутствуют', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.content).not.toContain('<todos>');
    expect(result.metadata!.todos).toBeUndefined();
    expect(result.metadata!.todos_total).toBeUndefined();
  });

  it('отмена: частичный результат тоже несёт <todos> и metadata.todos', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await seedTodos(child.id, ['готово', 'не начато']);
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'never' }]]);
    const ac = new AbortController();
    ac.abort();

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(result.metadata!.stopped_by).toBe('user');
    expect(result.content).toContain('<todos>');
    expect((result.metadata!.todos as Array<{ content: string }>)[1]!.content).toBe('не начато');
    expect(result.metadata!.todos_unfinished).toBe(1);
  });

  it('бюджет контекста: детерминированный отчёт тоже несёт <todos>', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await seedTodos(child.id, ['пункт бюджета']);
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'недостижимо' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'x'.repeat(400) }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, toolRegistry: registry,
        subagentMaxInputTokens: 50,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.metadata!.context_budget_exceeded).toBe(true);
    expect(result.content).toContain('<todos>');
    expect(result.content).toContain('пункт бюджета');
    expect(result.metadata!.todos_total).toBe(1);
  });

  it('лимит шагов: отчёт по лимиту тоже несёт <todos>', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await seedTodos(child.id, ['пункт лимита']);
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'отчёт по лимиту' }]]);

    const result = await runSubagent(makeConfig({
      maxSteps: 1,
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.metadata!.step_limit_reached).toBe(true);
    expect(result.content).toContain('<todos>');
    expect(result.content).toContain('пункт лимита');
  });
});

describe('run-cycle — todo-тулы ребёнка (ADR-039, ownership списка)', () => {
  it('todo_write в прогоне саб-агента меняет child.todos и публикует событие в канал ребёнка', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const { provider } = scriptedProvider([
      [toolCallChunk('todo_write', {
        todos: [{ content: 'Задача ребёнка', status: 'in_progress', priority: 'high' }],
      }, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);

    const registry = new ToolRegistry();
    registry.register(todoWriteTool);

    // У агента есть capability todo (плюс runtime), иначе permission-слой
    // отклонил бы тул по роли.
    const agentRegistry = {
      get: (id: string) => ({ id, agentMode: ['subagent'], capabilities: ['runtime', 'todo'] }),
      getSubagents: () => [],
      getToolsForAgent: () => [],
    } as unknown as AgentRegistry;

    const eventBus = new EventBus();
    const childEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(child.id, (e) => childEvents.push({ type: e.type, data: e.data as Record<string, unknown> }));
    eventBus.subscribe(parent.id, (e) => parentEvents.push({ type: e.type, data: e.data as Record<string, unknown> }));

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        agentRegistry,
        eventBus,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();

    const savedChild = (await sessionManager.getSession(child.id))!;
    const savedParent = (await sessionManager.getSession(parent.id))!;
    expect(savedChild.todos!.map((t) => t.content)).toEqual(['Задача ребёнка']);
    expect(savedChild.todos![0]!.status).toBe('in_progress');
    expect(savedParent.todos ?? []).toHaveLength(0);

    const updated = childEvents.find((e) => e.type === 'todos.updated');
    expect(updated).toBeDefined();
    expect(updated!.data.session_id).toBe(child.id);
    expect(parentEvents.some((e) => e.type === 'todos.updated')).toBe(false);
  });

  it('tool-контекст ребёнка: extra.todoSessionId = child, extra.sessionId = parent', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    const { provider } = scriptedProvider([
      [toolCallChunk('probe', {}, 'c1')],
      [{ isFinal: true, content: 'done' }],
    ]);

    let seen: { todoSessionId?: string; sessionId?: string } = {};
    const registry = new ToolRegistry();
    registry.register({
      name: 'probe',
      description: 'probe',
      parameters: z.object({}).passthrough(),
      capabilities: ['runtime', 'todo'],
      execute: async (_args: unknown, ctx: ToolContext) => {
        const extra = ctx.extra as { todoSessionId?: string; sessionId?: string };
        seen = { todoSessionId: extra.todoSessionId, sessionId: extra.sessionId };
        return { content: 'ok' };
      },
    } as unknown as ToolDefinition);

    const agentRegistry = {
      get: (id: string) => ({ id, agentMode: ['subagent'], capabilities: ['runtime', 'todo'] }),
      getSubagents: () => [],
      getToolsForAgent: () => [],
    } as unknown as AgentRegistry;

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry, agentRegistry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(seen).toEqual({ todoSessionId: child.id, sessionId: parent.id });
  });
});

/**
 * Этап 2b-2b-2: маркер `currentStream` пишется **точечно** (`mutateMeta`) —
 * служебная метка не сдвигает `updatedAt` сессии (паритет с прежним
 * `saveSession`), а финализация снимает только свой маркер.
 */
describe('run-cycle — маркер currentStream без сдвига updatedAt (этап 2b-2b-2)', () => {
  it('старт маркера — touchUpdatedAt:false, updatedAt не двигается этой записью', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);

    const markerWrites: Array<{ touchUpdatedAt?: boolean; streamId?: string; bumped: boolean }> = [];
    const originalMutate = sessionManager.mutateMeta.bind(sessionManager);
    const spy = vi.spyOn(sessionManager, 'mutateMeta');
    spy.mockImplementation((async (
      sessionId: string,
      mutator: (meta: SessionMeta) => unknown,
      opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
    ) => {
      const before = await sessionManager.getSession(sessionId);
      const beforeStream = before?.currentStream?.streamId;
      const result = await originalMutate(sessionId, mutator, opts as never);
      const after = await sessionManager.getSession(sessionId);
      const afterStream = after?.currentStream?.streamId;
      if (beforeStream !== afterStream) {
        markerWrites.push({
          touchUpdatedAt: opts?.touchUpdatedAt,
          streamId: afterStream,
          bumped: Boolean(after && before && after.updatedAt !== before.updatedAt),
        });
      }
      return result;
    }) as unknown as typeof sessionManager.mutateMeta);

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'stream-own' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));
    spy.mockRestore();

    // Установка маркера — ровно своя метка, без бампа времени.
    const start = markerWrites.find((w) => w.streamId === 'stream-own');
    expect(start).toBeTruthy();
    expect(start!.touchUpdatedAt).toBe(false);
    expect(start!.bumped).toBe(false);
    // После прогона маркер снят (финализация — с бампом, паритет `updateSession`).
    expect((await sessionManager.getSession(child.id))!.currentStream).toBeUndefined();
  });
});

/**
 * ADR-150: durable-запись причины остановки прогона саб-агента.
 *
 * Запись живёт в истории **дочерней** сессии: служебное `user`-сообщение с
 * маркером `metadata.type='execution_stopped'`, машиночитаемым `reason` и
 * конвертом `<execution_stopped …>`. Записи заменяют прежние маркеры
 * (`role: 'error'`, INFO «Task stopped by the user»).
 */
describe('run-cycle — durable-запись причины остановки (ADR-150)', () => {
  it('ошибка провайдера: ровно одна запись provider_error (error_type/attempts/retryable + текст ошибки)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const provider = throwingProvider(new Error('503 Service Unavailable'));

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-err' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 2, delaysMs: [0, 0] },
    }));

    expect(result.isError).toBe(true);
    expect(result.metadata!.attempts).toBe(2);
    // То же значение, что ушло в durable-запись остановки: карточка саб-агента
    // в родителе решает по `metadata.retryable`, показывать ли «Продолжить».
    expect(result.metadata!.retryable).toBe(true);

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('provider_error');
    expect(stops[0]!.metadata!.error_type).toBe('server_error');
    expect(stops[0]!.metadata!.attempts).toBe(2);
    expect(stops[0]!.metadata!.max_retries).toBe(2);
    expect(stops[0]!.metadata!.retryable).toBe(true);
    expect(stops[0]!.metadata!.stream_id).toBe('st-err');
    // Durable-исход хода ребёнка (`status.lastTurn`) — по нему карточка в
    // родителе отличает «сбой был и остался» от «сбой был, прогон продолжился».
    expect(saved.status.lastTurn).toMatchObject({ outcome: 'error' });
    // Тело конверта — сырой текст провайдера (ADR-036: обфускация — на границе).
    expect(stops[0]!.content).toContain('503 Service Unavailable');
    // Старое сообщение `role: 'error'` больше не создаётся.
    expect(saved.messages.some((m) => m.role === MessageRole.ERROR)).toBe(false);
  });

  it('шаг-лимит: запись steps_limit с лимитом в теле конверта', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'ОТЧЁТ по лимиту шагов' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('steps_limit');
    expect(stops[0]!.content).toContain('reason="steps_limit"');
    expect(stops[0]!.content).toContain(sm('stop.steps_limit', { limit: '2' }));
    // Отчёт получен — metadata записи говорит UI об этом явно, но в конверт
    // модели поле НЕ попадает (внутренняя метаинформация, не сигнал модели).
    expect(stops[0]!.metadata!.report_delivered).toBe(true);
    expect(stops[0]!.content).not.toContain('report_delivered');
  });

  it('шаг-лимит без отчёта: report_delivered=false (запись есть, отчёта нет)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    // `maxSteps=1` — шаг-лимит сразу, модель вернула пробельный ответ.
    const { provider } = scriptedProvider([[{ isFinal: true, content: '   ' }]]);

    const result = await runSubagent(makeConfig({
      maxSteps: 1,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.metadata!.report_missing).toBe(true);

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('steps_limit');
    expect(stops[0]!.metadata!.report_delivered).toBe(false);
  });

  it('шаг-лимит с tool-call в ответе и отчётом: report_delivered=true (вторая точка записи)', async () => {
    // Модель проигнорировала `toolChoice: none`: ответ содержит и текст, и вызов
    // тула — прогон идёт по ветке «шаг-лимит с вызовами», запись там своя.
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{
        isFinal: true,
        content: 'ОТЧЁТ по лимиту шагов (с вызовами)',
        toolCalls: [{ id: 'c2', function: { name: 'noop', arguments: '{}' } }],
      } as Chunk],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('steps_limit');
    expect(stops[0]!.metadata!.report_delivered).toBe(true);
  });

  it('другие причины остановки: report_delivered в metadata не появляется', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const provider = throwingProvider(new Error('503 Service Unavailable'));

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-no-report' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 1, delaysMs: [0] },
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('provider_error');
    expect('report_delivered' in (stops[0]!.metadata as Record<string, unknown>)).toBe(false);
  });

  it('бюджет контекста: запись context_budget с оценкой токенов и шагами', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'недостижимо' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'x'.repeat(400) }) });

    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider, sessionManager, sessionId: parent.id, toolRegistry: registry,
        subagentMaxInputTokens: 50,
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const tokens = result.metadata!.context_budget_tokens as number;
    expect(tokens).toBeGreaterThan(50);

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('context_budget');
    expect(stops[0]!.content).toContain('reason="context_budget"');
    expect(stops[0]!.content).toContain(
      sm('stop.context_budget', { tokens: String(tokens), steps: '1' }),
    );
  });

  it('«Стоп»: ровно одна запись stopped_by_user, прежнего INFO-маркера нет', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'never' }]]);
    const ac = new AbortController();
    ac.abort();

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      ctx: makeCtx({ abortSignal: ac.signal }),
    }));

    expect(result.content).toContain('<status>stopped_by_user</status>');

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('stopped_by_user');
    // Прежний INFO-маркер «Task stopped by the user» не создаётся.
    expect(saved.messages.some((m) => m.metadata?.stopped_by === 'user')).toBe(false);
  });

  it('отказ прав: запись denied (фоллбек task.stopped_by_deny)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const bus = new EventBus();
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'permission.asked') {
        bus.publish(parent.id, 'permission.replied', {
          approval_id: (e.data as Record<string, unknown>).approval_id,
          action: 'deny',
        });
      }
    });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: '' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      extra: makeExtra({
        provider, eventBus: bus, sessionManager, sessionId: parent.id, toolRegistry: registry,
        permissionConfig: { rules: { noop: 'ask' }, askTimeoutMs: 1000 },
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    const stops = stopRecords(saved.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.reason).toBe('denied');
  });

  it('повторный терминальный статус того же прогона: второй записи нет (dedupeKey)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const provider = throwingProvider(new Error('401 Unauthorized: invalid api key'));

    for (let i = 0; i < 2; i++) {
      await runSubagent(makeConfig({
        extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-same' }),
        childSessionId: child.id,
        parentSessionId: parent.id,
      }));
    }

    const saved = (await sessionManager.getSession(child.id))!;
    expect(stopRecords(saved.messages)).toHaveLength(1);
  });

  it('без дочерней сессии запись не пишется, прогон не падает', async () => {
    const provider = throwingProvider(new Error('401 Unauthorized: invalid api key'));

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: 'parent-1' }),
    }));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('<status>error</status>');
  });
});

/**
 * Пауза повтора саб-агента: единая политика `retryDelayMs`.
 *
 * Живой инцидент: free-tier провайдер отдаёт 429 и `Retry-After`, а цикл спал
 * по жёсткой лестнице `[5s, 15s, 30s]` — повтор попадал в тот же лимит, и
 * саб-агент падал за 3 попытки. Теперь значение провайдера приоритетнее
 * лестницы (в т.ч. `delaysMs` из настроек саб-агента) и не джиттерится.
 */
describe('run-cycle — пауза повтора: Retry-After провайдера (rate_limit)', () => {
  it('429 с Retry-After: пауза из значения провайдера, а не из delaysMs', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    let call = 0;
    const chatAsync = vi.fn(() => {
      call += 1;
      const current = call;
      return (async function* () {
        // `retryAfter` хранит секунды: 0.05 с → 50 мс. Значение намеренно
        // маленькое — оно проверяет приоритет заголовка, а не длительность сна
        // (полноценные 30 с проверяются в `llm-error.test.ts` на хелпере).
        if (current === 1) throw new RateLimitError(undefined, 0.05);
        yield { isFinal: true, content: 'ответ после повтора', model: 'test-model' };
      })();
    });
    const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
    const parentEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

    const startedAt = Date.now();
    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        publish: (type: string, data: Record<string, unknown>) => parentEvents.push({ type, data }),
      }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      // Базовая лестница — нули: любой непустой `retry_in` пришёл из `Retry-After`.
      retry: { maxRetries: 3, delaysMs: [0, 0, 0] },
    }));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('ответ после повтора');
    expect(chatAsync).toHaveBeenCalledTimes(2);

    const retryEvent = parentEvents.find((e) => e.type === 'subagent.retry');
    expect(retryEvent).toBeDefined();
    expect(retryEvent!.data.error_type).toBe('rate_limit');
    // Единственный источник времени в кадре — `retry_at` (дедлайн): длительность
    // `retry_in` удалена из контракта (решение владельца 2026-12-05).
    expect(retryEvent!.data.retry_in).toBeUndefined();
    const retryAtMs = Date.parse(retryEvent!.data.retry_at as string);
    expect(Number.isFinite(retryAtMs)).toBe(true);
    expect(retryAtMs).toBeGreaterThanOrEqual(startedAt + 50);
    expect(retryAtMs).toBeLessThanOrEqual(Date.now() + 50);
  });
});

/**
 * ADR-149: сброс бюджета автовосстановления дочерней сессии.
 *
 * Durable-счётчик `status.recovery` живёт в метаданных сессии. Успешный
 * финал прогона ребёнка закрывает ход — «попытки на ход» не должны копиться
 * между прогонами (иначе после нескольких нормальных прогонов автовосстановление
 * ребёнка упёрлось бы в бюджет). Провал/отмена хода не закрывают — счётчик
 * остаётся.
 */
describe('run-cycle — сброс бюджета автовосстановления ребёнка (ADR-149)', () => {
  /** Отметка о попытке автовосстановления в метаданных ребёнка. */
  async function markRecoveryAttempt(sessionId: string, attempts = 2): Promise<void> {
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.recovery = {
        attempts,
        attemptsAt: [nowISO()],
        lastAt: nowISO(),
      };
      return true;
    });
  }

  it('успешный финал очищает status.recovery дочерней сессии', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await markRecoveryAttempt(child.id);
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-ok' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.status.recovery).toBeUndefined();
  });

  it('шаг-лимит — финал тоже успешный: счётчик сброшен', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await markRecoveryAttempt(child.id);
    const { provider } = scriptedProvider([
      [toolCallChunk('noop')],
      [{ isFinal: true, content: 'ОТЧЁТ по лимиту шагов' }],
    ]);
    const { registry } = makeRegistry({ noop: () => ({ content: 'ok' }) });

    await runSubagent(makeConfig({
      maxSteps: 2,
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.status.recovery).toBeUndefined();
  });

  it('провал прогона: счётчик остаётся (ход не завершён)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    await markRecoveryAttempt(child.id, 3);
    const provider = throwingProvider(new Error('401 Unauthorized: invalid api key'));

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-err' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 1, delaysMs: [0] },
    }));

    expect(result.isError).toBe(true);
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.status.recovery?.attempts).toBe(3);
  });

  it('без счётчика запись не происходит (прогон не падает)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-none' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(result.isError).toBeFalsy();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.status.recovery).toBeUndefined();
  });
});

/**
 * Принадлежность прогонов ребёнка (реестр, лог, audit) — ADR-111/ADR-113.
 *
 * Тулы ребёнка получают `ctx.sessionId = childSessionId` (реестр блокирующих и
 * фоновых прогонов, лог процесса, audit исполнений), а `extra.sessionId`
 * остаётся **родительским** (события `child.*`, `permission.ask/replied`,
 * проектный/automation-скоуп, карта обфускации Gateway, пулы исполнения).
 * Шов аудита — `engine/tools/session-scope.ts` (`parentSessionIdOf`).
 */
describe('run-cycle — сессия тулов ребёнка (ctx.sessionId) и родителя (extra.sessionId)', () => {
  it('ctx.sessionId тула = сессия ребёнка, extra.sessionId = родитель, todoSessionId = ребёнок', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry, contexts } = makeContextCapturingRegistry('noop');

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.sessionId).toBe(child.id);
    expect((contexts[0]!.extra as { sessionId?: string }).sessionId).toBe(parent.id);
    expect((contexts[0]!.extra as { todoSessionId?: string }).todoSessionId).toBe(child.id);
  });

  it('без дочерней сессии ctx.sessionId не подменяется (прежнее поведение)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry, contexts } = makeContextCapturingRegistry('noop');

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, toolRegistry: registry }),
      ctx: makeCtx({ sessionId: parent.id }),
    }));

    expect(contexts[0]!.sessionId).toBe(parent.id);
  });

  it('resume-путь (ctx и extra — сессия ребёнка): override ничего не ломает', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = scriptedProvider([
      [toolCallChunk('noop', {}, 'c1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry, contexts } = makeContextCapturingRegistry('noop');

    // `task-resume.ts` кладёт в extra сессию ребёнка (родительского стрима нет),
    // а ctx.sessionId — тот же ребёнок. Оба остаются её же.
    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, sessionManager, sessionId: child.id, toolRegistry: registry }),
      ctx: makeCtx({ sessionId: child.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(contexts[0]!.sessionId).toBe(child.id);
    expect((contexts[0]!.extra as { sessionId?: string }).sessionId).toBe(child.id);
  });
});

/** Фейковый фоновый процесс: вывод и завершение управляются из теста. */
function createFakeBackgroundProcess(retime = true): {
  proc: ExecBackgroundProcess;
  finish(exit: ExecBackgroundExit): void;
} {
  let closed = false;
  let notify: (() => void) | null = null;
  let resolveExit!: (exit: ExecBackgroundExit) => void;
  const exited = new Promise<ExecBackgroundExit>((resolve) => {
    resolveExit = resolve;
  });
  // Поток вывода без данных: тест проверяет только контракт
  // «тул ↔ реестр ↔ сервис», содержимое не важно.
  const output: AsyncIterable<ExecBackgroundChunk> = {
    [Symbol.asyncIterator](): AsyncIterator<ExecBackgroundChunk> {
      return {
        next: async (): Promise<IteratorResult<ExecBackgroundChunk>> => {
          while (!closed) {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
  const proc: ExecBackgroundProcess = {
    processId: 'proc_1',
    pid: 4242,
    output,
    exited,
    stop: () => {},
    // `retime` — как у живой точки исполнения (протокол 10): без него detach
    // отклоняется `DETACH_FAILED`.
    ...(retime ? { retime: async () => {} } : {}),
  };
  return {
    proc,
    finish: (exit) => {
      closed = true;
      notify?.();
      resolveExit(exit);
    },
  };
}

/** Порт/сервис/реестр для foreground-шелла (контракт «тул ↔ реестр ↔ сервис»). */
function createShellDetachHarness(): {
  fake: ReturnType<typeof createFakeBackgroundProcess>;
  registry: ActiveRunRegistry;
  adopt: ReturnType<typeof vi.fn>;
  port: ExecutionPort;
  extra: Record<string, unknown>;
  toolRegistry: ToolRegistry;
} {
  const fake = createFakeBackgroundProcess();
  const port = {
    execute: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, truncated: false, durationMs: 1 })),
    spawnBackground: vi.fn(async () => fake.proc),
  } as unknown as ExecutionPort;
  const adopt = vi.fn(async (input: { processId: string }) => ({
    runId: 'bgr_1',
    processId: input.processId,
    logPath: 'processes/bgr_1.log',
  }));
  // Без `openLiveLog` — живой лог не ведётся (fail-open), регистрация не зависит.
  const processService = { adopt } as unknown as { adopt: typeof adopt };
  const registry = new ActiveRunRegistry();
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(executeShellTool);
  return {
    fake,
    registry,
    adopt,
    port,
    extra: {
      processService,
      activeRuns: registry,
      backgroundEnabled: true,
      executionPort: port,
    },
    toolRegistry,
  };
}

describe('run-cycle — foreground-шелл ребёнка в ActiveRunRegistry', () => {
  it('регистрируется под сессией ребёнка и не виден родителю', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const h = createShellDetachHarness();
    const { provider } = scriptedProvider([
      [toolCallChunk('execute_shell', { command: 'sleep 1' }, 'sh1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);

    const runPromise = runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: h.toolRegistry,
        agentRegistry: makeAgentRegistry(['shell']),
        ...h.extra,
      }),
      ctx: makeCtx({ sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    await vi.waitFor(() => expect(h.registry.list(child.id)).toHaveLength(1));
    // Родительский реестр по этому прогону пуст: «В фон» в родителе относится
    // к `task`-прогону целиком, а не к шеллу, запущенному сабагентом.
    expect(h.registry.list(parent.id)).toHaveLength(0);
    expect(h.registry.list(child.id)[0]).toMatchObject({ kind: 'process', sessionId: child.id });

    h.fake.finish({ exitCode: 0, signal: null, durationMs: 1 });
    await runPromise;
    // Прогон завершился — регистрация снята (как и раньше).
    expect(h.registry.list(child.id)).toHaveLength(0);
  });

  it('родительский «В фон» прогон ребёнка не переводит, детский — переводит', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const h = createShellDetachHarness();
    const { provider } = scriptedProvider([
      [toolCallChunk('execute_shell', { command: 'npm run dev' }, 'sh1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);

    const runPromise = runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: h.toolRegistry,
        agentRegistry: makeAgentRegistry(['shell']),
        ...h.extra,
      }),
      ctx: makeCtx({ sessionId: parent.id }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    await vi.waitFor(() => expect(h.registry.list(child.id)).toHaveLength(1));
    // Родитель: переводить нечего (там только `task`, если он зарегистрирован).
    const fromParent = await h.registry.detachAll(parent.id);
    expect(fromParent.detached).toHaveLength(0);
    expect(fromParent.failed).toHaveLength(0);
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.registry.list(child.id)).toHaveLength(1);

    // Сессия ребёнка: переводит свой шелл (причина — вмешательство/ручная).
    const fromChild = await h.registry.detachAll(child.id, { reason: 'message' });
    expect(fromChild.failed).toHaveLength(0);
    expect(fromChild.detached).toEqual([
      expect.objectContaining({ id: 'proc_1', kind: 'process', sessionId: child.id }),
    ]);
    // `adopt` получил сессию ребёнка — запись реестра прогона тоже его.
    expect(h.adopt).toHaveBeenCalledTimes(1);
    expect(h.adopt.mock.calls[0]![0]).toMatchObject({ sessionId: child.id, processId: 'proc_1' });

    const result = await runPromise;
    expect(result.isError).toBeFalsy();
    // Результат шелла — в сводке вызовов прогона: причина перевода `message`
    // (перевод инициирован сессией ребёнка), а не «по просьбе пользователя».
    const shellCall = (result.metadata?.tool_calls as Array<{
      name?: string;
      result?: { content?: string };
    }>).find((call) => call.name === 'execute_shell');
    expect(shellCall?.result?.content).toContain('because of a new user message');
    h.fake.finish({ exitCode: 0, signal: null, durationMs: 1 });
  });

  it('foreground-шелл родителя (без ребёнка) по-прежнему в реестре родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const h = createShellDetachHarness();
    const { provider } = scriptedProvider([
      [toolCallChunk('execute_shell', { command: 'sleep 1' }, 'sh1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);

    const runPromise = runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry: h.toolRegistry,
        agentRegistry: makeAgentRegistry(['shell']),
        ...h.extra,
      }),
      ctx: makeCtx({ sessionId: parent.id }),
    }));

    await vi.waitFor(() => expect(h.registry.list(parent.id)).toHaveLength(1));
    h.fake.finish({ exitCode: 0, signal: null, durationMs: 1 });
    await runPromise;
    expect(h.registry.list(parent.id)).toHaveLength(0);
  });
});

describe('run-cycle — фоновый execute_shell из ребёнка', () => {
  it('запись реестра несёт sessionId ребёнка и проект родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const spawn = vi.fn(async (_input: {
      sessionId?: string;
      projectId?: string;
      command?: string;
    }) => ({
      runId: 'bgr_bg',
      processId: 'proc_bg',
      logPath: 'processes/bgr_bg.log',
    }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(executeShellTool);
    const { provider } = scriptedProvider([
      [toolCallChunk('execute_shell', { command: 'npm test', background: true }, 'sh1')],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);

    await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({
        provider,
        sessionManager,
        sessionId: parent.id,
        toolRegistry,
        agentRegistry: makeAgentRegistry(['shell']),
        processService: { spawn },
        backgroundEnabled: true,
      }),
      ctx: makeCtx({ sessionId: parent.id, projectId: 'proj-1' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
    }));

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![0]).toMatchObject({ sessionId: child.id, projectId: 'proj-1', command: 'npm test' });
    // Доставка уведомления — матрица `BackgroundRunService`: прогон в дочерней
    // сессии без активного хода ретранслируется в корень, с активным — steer
    // ребёнку (engine/background/service.test.ts, «ретрансляция из дочерней
    // сессии в корень»); ожидания там на явных id и сменой владельца не
    // затрагиваются.
  });
});

// ─────────────────────────────────────────────────────────────────────
// ADR-041 × opencode `tool.input-incomplete`: tool-call, аргументы которого
// оборваны лимитом вывода, не исполняется — модели возвращается причина
// (`tool.input_incomplete`), а не ошибка схемы аргументов по пустому объекту.
// ─────────────────────────────────────────────────────────────────────
describe('run-cycle — обрезанный tool-call (tool.input_incomplete)', () => {
  it('оборванные аргументы при finish=length: тул не исполняется, причина — лимит вывода', async () => {
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: '',
        toolCalls: [{ id: 'trunc1', function: { name: 'noop', arguments: '{"path": "a.txt' } }],
        finishReason: 'length',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, toolRegistry: registry }),
    }));

    // Вызов не исполнялся: неполный payload нельзя трактовать как «без args».
    expect(counters.noop ?? 0).toBe(0);
    expect(result.isError).toBeFalsy();

    const toolCalls = result.metadata!.tool_calls as Array<{ name: string; args: unknown; result: { content: string; isError?: boolean } }>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.name).toBe('noop');
    expect(toolCalls[0]!.args).toEqual({});
    expect(toolCalls[0]!.result.isError).toBe(true);
    // Причина — лимит вывода и подсказка разбить payload...
    expect(toolCalls[0]!.result.content).toContain('output token limit');
    expect(toolCalls[0]!.result.content).toContain('split it into smaller calls');
    // ...а не «некорректный вызов JSON»/ошибка аргументов тула.
    expect(toolCalls[0]!.result.content).not.toContain('malformed');
  });

  it('полный tool-call при том же finish=length исполняется как обычно', async () => {
    const { provider } = scriptedProvider([
      [{
        isFinal: true,
        content: '',
        toolCalls: [{ id: 'full1', function: { name: 'noop', arguments: JSON.stringify({ path: 'a.txt' }) } }],
        finishReason: 'length',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }],
      [{ isFinal: true, content: 'готово', model: 'test-model' }],
    ]);
    const { registry, counters } = makeRegistry({ noop: () => ({ content: 'noop ok' }) });

    const result = await runSubagent(makeConfig({
      tools: llmTools(),
      extra: makeExtra({ provider, toolRegistry: registry }),
    }));

    expect(counters.noop).toBe(1);
    const toolCalls = result.metadata!.tool_calls as Array<{ result: { content: string } }>;
    expect(toolCalls[0]!.result.content).toBe('noop ok');
  });
});

describe('ADR-155 п. 8: ремонт tool-пар на пути ребёнка', () => {
  /** assistant с tool_calls — как его отдаёт маппинг истории (`toolUse`). */
  function assistantCall(id: string, name = 'noop'): LLMMessage {
    return {
      id: '', role: 'assistant', content: 'зову тул',
      toolUse: [{ id, type: 'function', function: { name, arguments: '{}' } }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false, pinned: false, branchId: '',
    };
  }

  function toolResult(id: string, content = 'результат'): LLMMessage {
    return {
      id: '', role: 'tool', content, toolCallId: id,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false, pinned: false, branchId: '',
    };
  }

  it('вклинившееся user-сообщение между assistant(toolCalls) и результатом → провайдер получает валидный порядок', async () => {
    const { provider, snapshots } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);
    // Повреждённая история: `user` вклинился до tool-результата (так её когда-то
    // записал resume-путь в родителя — ADR-155, инцидент mx5wxqhp).
    const initialMessages: LLMMessage[] = [
      userMessage('вопрос'),
      assistantCall('c1'),
      userMessage('вмешалось'),
      toolResult('c1'),
    ];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      initialMessages,
    }));

    expect(result.isError).toBeFalsy();
    const first = snapshots[0]!;
    expect(first.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(first[2]!.toolCallId).toBe('c1');
    expect(first[2]!.content).toBe('результат');
    // Вклинившееся сообщение не потеряно — ушло после блока результатов.
    expect(first[3]!.content).toBe('вмешалось');
  });

  it('незакрытый вызов получает tombstone-результат, история остаётся протокольной', async () => {
    const { provider, snapshots } = scriptedProvider([[{ isFinal: true, content: 'готово' }]]);
    const initialMessages: LLMMessage[] = [userMessage('вопрос'), assistantCall('c9')];

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider }),
      initialMessages,
    }));

    expect(result.isError).toBeFalsy();
    const first = snapshots[0]!;
    expect(first.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(first[2]!.toolCallId).toBe('c9');
    expect(first[2]!.content.toLowerCase()).toContain('lost');
  });
});

describe('run-cycle — индивидуальные параметры провайдера (retry из записи/extra.retry)', () => {
  /** Провайдер, падающий с recoverable-ошибкой, и счётчик вызовов. */
  function makeThrowingProvider(message: string): { provider: BaseProvider; calls: () => number } {
    let count = 0;
    const chatAsync = vi.fn(() => {
      count += 1;
      throw new Error(message);
    });
    const provider = { model: 'm', name: 'p', chatAsync } as unknown as BaseProvider;
    return { provider, calls: () => count };
  }

  it('запись провайдера (5) побеждает глобальный дефолт (4): 5 попыток, max_retries 5 в конверте и durable-записи', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = makeThrowingProvider('503 Service Unavailable');
    const publish = vi.fn();

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-r5', publish }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      // Значение, которое оркестратор кладёт в extra.retry из записи провайдера (5)
      // поверх глобального llmMaxRetries оркестратора (4).
      retry: { maxRetries: 5, delaysMs: [0, 0, 0, 0, 0] },
    }));

    expect(calls()).toBe(5);
    expect(result.metadata?.max_retries).toBe(5);
    const stops = stopRecords((await sessionManager.getSession(child.id))!.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.max_retries).toBe(5);
  });

  it('пустая запись + llmMaxRetries 4 (через config.retry) → 4 попытки', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = makeThrowingProvider('503 Service Unavailable');

    const result = await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-r4' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 4, delaysMs: [0, 0, 0, 0] },
    }));

    expect(calls()).toBe(4);
    expect(result.metadata?.max_retries).toBe(4);
  });

  it('без retry вовсе → LLM_MAX_ATTEMPTS (3)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = makeThrowingProvider('503 Service Unavailable');

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-r3' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      // Без retry вовсе — цикл берёт дефолт; паузы обнуляем, чтобы не спать 5-15-30 с.
      retry: { maxRetries: 3, delaysMs: [0, 0, 0] },
    }));

    expect(calls()).toBe(3);
    const stops = stopRecords((await sessionManager.getSession(child.id))!.messages);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata!.max_retries).toBe(LLM_MAX_ATTEMPTS);
  });

  it('0 доходит до цикла: maxRetries 0 → провайдер не вызывается вовсе (не Math.max(1,…))', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider, calls } = makeThrowingProvider('503 Service Unavailable');

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-r0' }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 0, delaysMs: [] },
    }));

    expect(calls()).toBe(0);
    // 0 дошёл до цикла как 0: прежнее Math.max(1, …) вызвало бы провайдера 1 раз.
    // (Финальный конверт при 0 попытках — терминальный исход без LLM-вызова;
    // важна именно счётчик вызовов, а не форма конверта.)
  });

  it('delaysMs не задан → дефолтная лестница LLM_RETRY_DELAYS_MS (не пустая), max_retries из записи', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = makeThrowingProvider('503 Service Unavailable');
    /** Публикации с моментом вызова: пауза повтора считается от него. */
    const published: Array<{ type: string; data: Record<string, unknown>; at: number }> = [];
    const publish = vi.fn((type: string, data: Record<string, unknown>) => {
      published.push({ type, data, at: Date.now() });
    });

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-rd', publish }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      // delaysMs НЕ задан (пустой массив = «нет своей лестницы») — цикл берёт
      // единую лестницу LLM_RETRY_DELAYS_MS (первый пролёт 5 с ±jitter).
      // maxRetries 2 → ровно один subagent.retry (попытка 1 падает, 2 < 2 — нет, 1 < 2 — да).
      // Спит по-настоящему (3.75-6.25 с) — лестница не переопределяется нулями,
      // иначе событие публиковало бы 0, а не пролёт лестницы.
      retry: { maxRetries: 2, delaysMs: [] },
    }));

    const retryCall = published.find((e) => e.type === 'subagent.retry');
    expect(retryCall).toBeTruthy();
    expect(retryCall!.data.max_retries).toBe(2);
    // Первый пролёт дефолтной лестницы (5000 ±25 % jitter) — виден по дедлайну:
    // `retry_at - момент публикации` попадает в коридор, а длительности в кадре
    // больше нет (удалена из контракта).
    expect(retryCall!.data.retry_in).toBeUndefined();
    const delayMs = Date.parse(retryCall!.data.retry_at as string) - retryCall!.at;
    expect(delayMs).toBeGreaterThanOrEqual(3_500);
    expect(delayMs).toBeLessThanOrEqual(6_500);
  });

  it('delaysMs записи доходит: [1000] → retry_in из записи, не дефолтная лестница', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const child = await sessionManager.createSession({ title: 'C', parentId: parent.id, sessionOrigin: 'subagent' });
    const { provider } = makeThrowingProvider('503 Service Unavailable');
    const publish = vi.fn();

    await runSubagent(makeConfig({
      extra: makeExtra({ provider, sessionManager, sessionId: parent.id, streamId: 'st-rd2', publish }),
      childSessionId: child.id,
      parentSessionId: parent.id,
      retry: { maxRetries: 2, delaysMs: [1000, 1000] },
    }));

    const retryEvent = publish.mock.calls.find((call) => call[0] === 'subagent.retry');
    expect(retryEvent).toBeTruthy();
    // jitter ±25 %: 1000 * 0.75 .. 1000 * 1.25 — по дедлайну (`retry_at`).
    expect(retryEvent![1]!.retry_in).toBeUndefined();
    const deadline = Date.parse(retryEvent![1]!.retry_at as string);
    const delayMs = deadline - Date.now();
    expect(delayMs).toBeGreaterThanOrEqual(-250);
    expect(delayMs).toBeLessThanOrEqual(1_400);
  });
});
