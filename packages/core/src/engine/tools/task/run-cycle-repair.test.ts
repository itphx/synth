/**
 * ADR-155 (аддендум B1/B2) × ADR-029: **восстановление хода у ребёнка** —
 * доменные резолверы и подтверждения после рестарта.
 *
 * Класс дефекта, который здесь закрыт: прогон саб-агента вызывал шов
 * `repairOpenCallsBeforeTurn` без резолверов (только стратегия тула), поэтому
 * висевшие в дочерней сессии `question` и подтверждение закрывались
 * tombstone'ом вместо доигрывания. У основной сессии то же самое было закрыто
 * аддендумом B1/B2 — здесь проверяется, что ребёнок идёт **теми же** швами
 * (`createTurnRepairResolvers` + `createTurnRepairToolRunner`).
 *
 * Проверяем:
 *  - `question` (answered) — результат из durable-записи, `tool_call_id` тот же;
 *  - `question` (pending) — ожидание перевзведено, ответ человека закрывает вызов;
 *  - подтверждение `allow` после рестарта — инструмент исполняется **один раз**
 *    в контексте **ребёнка**;
 *  - `deny` — отказ, исполнения нет;
 *  - `once: false` — грант «Разрешить в сессии» уходит в сессию ребёнка;
 *  - `send_attachment` — не доигрывается (`RESUME_UNSUPPORTED_TOOLS`).
 *
 * Изолированно: фейковый провайдер, реальные `SessionManager`/порты хранения в
 * tmp-каталоге; без сети и LLM.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  generateId,
  makeTextPart,
  MessageRole,
  nowISO,
  type QuestionItem,
  type QuestionRecord,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@itphx/synth-shared';
import type { BaseProvider, LLMMessage } from '../../../providers/base.js';
import { SessionManager } from '../../../sessions/manager.js';
import { FileStore } from '../../../storage/file-store.js';
import { EventBus } from '../../../events/bus.js';
import { MemoryPendingApprovalRepository } from '../../../storage/memory/pending-approvals.js';
import { MemoryQuestionRepository } from '../../../storage/memory/questions.js';
import type { PendingApprovalRecord } from '../../../storage/ports/pending-approval-repository.js';
import { QuestionService } from '../../question/service.js';
import { ToolRegistry } from '../registry.js';
import { t as sm } from '../../system-messages.js';
import { findOpenToolCallsInHistory } from '../../orchestrator/turn-repair.js';
import { runSubagent, type SubagentRunConfig } from './run-cycle.js';
import type { GrantRestoredSessionAllowInput } from './types.js';
import type { TaskExtra } from './types.js';

const QUESTIONS: QuestionItem[] = [
  {
    question: 'Какой вариант?',
    header: 'Выбор',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
  },
];

/** Провайдер с одним финальным ответом: после восстановления шагов не нужно. */
function finalAnswerProvider(content = 'готово'): BaseProvider {
  const chatAsync = () => (async function* () {
    yield { isFinal: true, content };
  })();
  return { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
}

/** Реестр, чьи инструменты запоминают контекст вызова и число исполнений. */
function makeRegistry(names: string[]): {
  registry: ToolRegistry;
  contexts: ToolContext[];
  counters: Record<string, number>;
} {
  const registry = new ToolRegistry();
  const contexts: ToolContext[] = [];
  const counters: Record<string, number> = {};
  for (const name of names) {
    counters[name] = 0;
    registry.register({
      name,
      description: name,
      parameters: z.object({}).passthrough(),
      capabilities: [],
      execute: async (_args: unknown, ctx: ToolContext): Promise<ToolResult> => {
        counters[name] = (counters[name] ?? 0) + 1;
        contexts.push(ctx);
        return { content: `${name.toUpperCase()}_OK` };
      },
    } as unknown as ToolDefinition);
  }
  return { registry, contexts, counters };
}

let tmpDir: string;
let sessionManager: SessionManager;
let bus: EventBus;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-subagent-repair-'));
  sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  bus = new EventBus();
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function makeExtra(over: Record<string, unknown>): TaskExtra {
  return {
    agentRegistry: {
      get: (id: string) => ({ id, agentMode: ['subagent'], capabilities: [] }),
      getSubagents: () => [],
      getToolsForAgent: () => [],
    },
    ...over,
  } as unknown as TaskExtra;
}

function makeConfig(over: Partial<SubagentRunConfig> & { extra: TaskExtra }): SubagentRunConfig {
  return {
    subagentType: 'explore',
    description: 'do it',
    contextMode: 'none',
    maxSteps: 3,
    llmSystemPrompt: 'SYS',
    initialMessages: [
      {
        id: '',
        role: 'user',
        content: 'продолжай',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false,
        pinned: false,
        branchId: '',
      } satisfies LLMMessage,
    ],
    provider: over.extra.provider,
    ctx: {
      sessionId: over.parentSessionId ?? 'parent-1',
      messageId: 'm1',
      abortSignal: new AbortController().signal,
      workingDir: tmpDir,
    },
    ...over,
  } as SubagentRunConfig;
}

/**
 * Разрыв в истории ребёнка: `assistant(tool_calls)` без результата — то, что
 * остаётся после падения прогона/рестарта.
 */
async function seedOpenCall(
  childId: string,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  await sessionManager.addMessage(childId, {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(`вызываю ${name}`)],
    content: `вызываю ${name}`,
    toolCalls: [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  });
}

/** `tool`-результат закрытого вызова из истории ребёнка. */
async function toolResultOf(childId: string, callId: string) {
  const session = (await sessionManager.getSession(childId))!;
  return session.messages.find((m) => m.role === MessageRole.TOOL && m.toolCallId === callId);
}

/** Durable-запись ожидания подтверждения (ask ребёнка живёт в сессии родителя). */
function approvalRecord(over: Partial<PendingApprovalRecord>): PendingApprovalRecord {
  return {
    approvalId: 'approval_call_appr',
    sessionId: 'parent',
    callId: 'call_appr',
    toolName: 'noop',
    arguments: {},
    reason: 'noop → ask',
    askedAt: new Date().toISOString(),
    // Без таймаута: ожидание не снимается само — так тест управляет ответом.
    timeoutMs: 0,
    ...over,
  };
}

/** Пара «родитель + ребёнок» и общая для теста настройка extra. */
async function makeSessions(): Promise<{ parentId: string; childId: string }> {
  const parent = await sessionManager.createSession({ title: 'P' });
  const child = await sessionManager.createSession({
    title: 'C',
    parentId: parent.id,
    sessionOrigin: 'subagent',
  });
  return { parentId: parent.id, childId: child.id };
}

describe('ребёнок: восстановление открытого `question`', () => {
  it('answered → результат из durable-записи, `tool_call_id` тот же', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_q', 'question', { questions: QUESTIONS });

    const questions = new MemoryQuestionRepository();
    const questionService = new QuestionService({ repository: questions, eventBus: bus, timeoutMs: 0 });
    const record: QuestionRecord = {
      id: 'qst_1',
      sessionId: childId,
      toolCallId: 'call_q',
      questions: QUESTIONS,
      status: 'answered',
      answers: [['b']],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await questions.save(record);

    const { registry } = makeRegistry(['noop']);
    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        questionService,
        permissionConfig: { rules: { noop: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    expect(result.isError).toBeFalsy();
    const tool = await toolResultOf(childId, 'call_q');
    expect(tool).toBeDefined();
    // Ответ человека доигран из записи, а не потерян tombstone'ом.
    expect(tool!.content).toContain('b');
    expect(tool!.metadata?.repair).toBe('resumed');
    expect(tool!.metadata?.question_id).toBe('qst_1');
    // Протокол ребёнка валиден: открытых вызовов не осталось.
    const saved = (await sessionManager.getSession(childId))!;
    expect(findOpenToolCallsInHistory(saved.messages)).toEqual([]);
  });

  it('pending → ожидание перевзведено, ответ человека закрывает вызов', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_q', 'question', { questions: QUESTIONS });

    const questions = new MemoryQuestionRepository();
    const questionService = new QuestionService({ repository: questions, eventBus: bus, timeoutMs: 0 });
    await questions.save({
      id: 'qst_pending',
      sessionId: childId,
      toolCallId: 'call_q',
      questions: QUESTIONS,
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Ответ «человека» — по перевзведённому ожиданию (контракт сервиса вопросов).
    const answered = new Promise<void>((resolve, reject) => {
      bus.subscribe(childId, (event) => {
        if (event.type !== 'user_question.asked') return;
        void questionService.answer('qst_pending', [['a']]).then(() => resolve(), reject);
      });
    });

    const { registry } = makeRegistry(['noop']);
    const run = runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        questionService,
        permissionConfig: { rules: { noop: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));
    await answered;
    const result = await run;

    expect(result.isError).toBeFalsy();
    const tool = await toolResultOf(childId, 'call_q');
    expect(tool!.content).toContain('a');
    expect(tool!.metadata?.repair).toBe('resumed');
    expect(tool!.metadata?.answers).toEqual([['a']]);
  });
});

describe('ребёнок: подтверждение после рестарта (ADR-155, аддендум B2)', () => {
  it('allow → инструмент исполняется один раз в контексте ребёнка', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_appr', 'noop', {});

    const approvals = new MemoryPendingApprovalRepository();
    // Человек ответил, пока инстанс лежал: решение durable.
    await approvals.save(approvalRecord({
      sessionId: parentId,
      callId: 'call_appr',
      toolName: 'noop',
      decision: 'allow',
    }));

    const { registry, counters, contexts } = makeRegistry(['noop']);
    const result = await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        // ADR-029: durable-ожидания ребёнка — в хранилище инстанса.
        pendingApprovalRepository: approvals,
        permissionConfig: { rules: { noop: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    expect(result.isError).toBeFalsy();
    // Ровно один раз, и в контексте **ребёнка** (не родителя).
    expect(counters.noop).toBe(1);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.sessionId).toBe(childId);
    const tool = await toolResultOf(childId, 'call_appr');
    expect(tool!.content).toBe('NOOP_OK');
    expect(tool!.metadata?.repair).toBe('resumed');
    expect(tool!.metadata?.approval).toBe('granted');
    // Запись ожидания снята — повторного исполнения не будет.
    expect(await approvals.list(parentId)).toEqual([]);
  });

  it('deny → отказ в истории ребёнка, исполнения нет', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_appr', 'noop', {});

    const approvals = new MemoryPendingApprovalRepository();
    await approvals.save(approvalRecord({
      sessionId: parentId,
      callId: 'call_appr',
      toolName: 'noop',
      decision: 'deny',
    }));

    const { registry, counters } = makeRegistry(['noop']);
    await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        pendingApprovalRepository: approvals,
        permissionConfig: { rules: { noop: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    expect(counters.noop).toBe(0);
    const tool = await toolResultOf(childId, 'call_appr');
    expect(tool!.content).toContain('Permission denied');
    expect(tool!.metadata?.is_error).toBe(true);
    expect(tool!.metadata?.repair).toBe('denied');
    expect(await approvals.list(parentId)).toEqual([]);
  });

  it('once:false → грант «Разрешить в сессии» выдаётся в сессию ребёнка', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_appr', 'noop', {});

    const approvals = new MemoryPendingApprovalRepository();
    await approvals.save(approvalRecord({
      sessionId: parentId,
      callId: 'call_appr',
      toolName: 'noop',
      decision: 'allow',
      once: false,
    }));

    const granted: GrantRestoredSessionAllowInput[] = [];
    const { registry, counters } = makeRegistry(['noop']);
    await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        pendingApprovalRepository: approvals,
        // Шов гранта — оркестратора; здесь фиксируем, в чью сессию он зовётся.
        grantRestoredSessionAllow: async (input: GrantRestoredSessionAllowInput) => {
          granted.push(input);
        },
        permissionConfig: { rules: { noop: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    expect(counters.noop).toBe(1);
    expect(granted).toHaveLength(1);
    expect(granted[0]!.sessionId).toBe(childId);
    expect(granted[0]!.record.approvalId).toBe('approval_call_appr');
    expect(granted[0]!.record.once).toBe(false);
  });

  it('`send_attachment` после рестарта не доигрывается — честный отказ, запись снимается', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_att', 'send_attachment', { path: 'a.txt' });

    const approvals = new MemoryPendingApprovalRepository();
    await approvals.save(approvalRecord({
      approvalId: 'approval_call_att',
      sessionId: parentId,
      callId: 'call_att',
      toolName: 'send_attachment',
      decision: 'allow',
    }));

    const { registry, counters } = makeRegistry(['send_attachment']);
    await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        pendingApprovalRepository: approvals,
        permissionConfig: { rules: { send_attachment: 'allow' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    // Вложение принадлежало прошлому ходу — исполнять «половину» нельзя.
    expect(counters.send_attachment).toBe(0);
    const tool = await toolResultOf(childId, 'call_att');
    expect(tool!.content).toBe(sm('permission.repair_not_resumable', { tool: 'send_attachment' }));
    expect(tool!.metadata?.repair).toBe('not_executed');
    expect(tool!.metadata?.reason).toBe('not_resumable');
    expect(await approvals.list(parentId)).toEqual([]);
  });

  it('deny-правило, появившееся после ask: подтверждённый вызов не исполняется', async () => {
    const { parentId, childId } = await makeSessions();
    await seedOpenCall(childId, 'call_appr', 'noop', {});

    const approvals = new MemoryPendingApprovalRepository();
    await approvals.save(approvalRecord({
      sessionId: parentId,
      callId: 'call_appr',
      toolName: 'noop',
      decision: 'allow',
    }));

    const { registry, counters } = makeRegistry(['noop']);
    await runSubagent(makeConfig({
      extra: makeExtra({
        provider: finalAnswerProvider(),
        toolRegistry: registry,
        sessionManager,
        eventBus: bus,
        sessionId: parentId,
        pendingApprovalRepository: approvals,
        // Правила изменились, пока висел ask: инструмент не исполняется.
        permissionConfig: { rules: { noop: 'deny' }, askTimeoutMs: 0 },
      }),
      childSessionId: childId,
      parentSessionId: parentId,
    }));

    expect(counters.noop).toBe(0);
    const tool = await toolResultOf(childId, 'call_appr');
    expect(tool!.content).toContain('Permission denied');
    // Отказ гейта, а не «результат потерян» и не «доиграно».
    expect(tool!.metadata?.repair).toBe('denied_after_ask');
  });
});
