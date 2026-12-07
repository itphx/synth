/**
 * Сквозной кейс класса дефекта «устаревший `disabled` шага после доигрывания
 * вызова» (инцидент: рестарт инстанса во время активного `question`).
 *
 * Цепочка, которую держит этот тест (ADR-155, аддендум B1):
 *
 *  1. `recoverInterruptedSessions` → `recoverStreamingMessages` помечает шаг с
 *     открытым `question`-вызовом `disabled: true` +
 *     `metadata.repaired = 'orphan_tool_calls'` (результата ещё нет);
 *  2. `recoverQuestionsOnBoot` оставляет запись вопроса `pending` и перевзводит
 *     ожидание (вопрос снова виден человеку);
 *  3. человек отвечает (`QuestionService.answer`);
 *  4. `applyBootRecoveryPlan` (`resume-main`) запускает ход, начало которого
 *     (`repairOpenCallsBeforeTurn` с резолвером `question`) дописывает
 *     `tool`-результат `question.answered` **той же** мутацией истории
 *     (`writeClosePlans`) и снимает устаревший `disabled`.
 *
 * Итог: `suppressDisabledTurns` больше не гасит ни шаг, ни результат — модель
 * видит и вопрос, и ответ (иначе агент спросил бы заново).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MESSAGE_REPAIRED_METADATA_KEY,
  MessageRole,
  ORPHAN_TOOL_CALLS_REPAIRED,
  generateId,
  makeTextPart,
  nowISO,
  type Message,
  type QuestionItem,
} from '@itphx/synth-shared';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from './manager.js';
import { EventBus } from '../events/bus.js';
import { MemoryQuestionRepository } from '../storage/memory/questions.js';
import { QuestionService } from '../engine/question/service.js';
import { recoverQuestionsOnBoot } from '../engine/question/boot-recovery.js';
import { applyBootRecoveryPlan } from './recovery-boot-apply.js';
import { repairOpenCallsBeforeTurn } from '../engine/orchestrator/turn-repair-replay.js';
import { createQuestionResolver } from '../engine/orchestrator/turn-repair-resolvers.js';
import { suppressDisabledTurns } from '../engine/context/disabled-turns.js';
import { t as sm } from '../engine/system-messages.js';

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

function makeUser(content: string, streamId?: string): Message {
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
    ...(streamId ? { metadata: { stream_id: streamId } } : {}),
  };
}

function makeAssistant(calls: Array<{ id: string; name: string }>): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('батч')],
    content: 'батч',
    toolCalls: calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: '{}' },
    })),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('boot-цепочка: вопрос после рестарта доигрывается и не гасится', () => {
  let tmpDir: string;
  let store: FileStore;
  let manager: SessionManager;
  let eventBus: EventBus;
  let questionService: QuestionService;
  let repository: MemoryQuestionRepository;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-boot-question-repair-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store, { instanceId: 'owner-current' });
    eventBus = new EventBus();
    repository = new MemoryQuestionRepository();
    questionService = new QuestionService({ repository, eventBus, timeoutMs: 0 });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('полная цепочка: recoverInterruptedSessions → recoverQuestionsOnBoot → answer → resume-main', async () => {
    // ── Состояние после рестарта: прерванный ход с открытым question-вызовом ──
    const session = await manager.createSession({ title: 'BootQuestion' });
    await manager.appendMessage(session.id, makeUser('задай вопрос', 'stream-1'));
    await manager.appendMessage(session.id, makeAssistant([{ id: 'call_q', name: 'question' }]));
    await repository.save({
      id: 'qst_1',
      sessionId: session.id,
      toolCallId: 'call_q',
      questions: QUESTIONS,
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Стейл-маркеры «чужого» процесса — как оставляет их погибший инстанс.
    const snapshot = (await manager.getSession(session.id))!;
    snapshot.currentStream = {
      streamId: 'stream-1',
      message: 'задай вопрос',
      startedAt: nowISO(),
      cancelled: false,
      turnId: 'turn-1',
      owner: 'owner-dead',
    };
    snapshot.status.blocked = 'process-dead';
    snapshot.status.blockedAt = nowISO();
    snapshot.status.blockedOwner = 'owner-dead';
    await manager.saveSession(snapshot);

    // ── 1 Boot: recoverInterruptedSessions ставит disabled + маркер ──
    await manager.recoverInterruptedSessions();
    let step = (await manager.getSession(session.id))!.messages
      .find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(true);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBe(ORPHAN_TOOL_CALLS_REPAIRED);

    // ── 2 Boot: recoverQuestionsOnBoot оставляет вопрос pending и перевзводит ──
    const questions = await recoverQuestionsOnBoot({
      questionService,
      plans: [{ action: 'resume-main', sessionId: session.id }],
    });
    expect(questions).toEqual({ cancelled: 0, kept: 1, rearmed: 1 });
    expect((await repository.get('qst_1'))?.status).toBe('pending');

    // ── 3 Человек отвечает ──
    await questionService.answer('qst_1', [['a']]);
    expect((await repository.get('qst_1'))?.status).toBe('answered');

    // ── 4 applyBootRecoveryPlan(resume-main): начало хода доигрывает вызов ──
    // В реальном контуре `resumeMain` создаёт процессор очереди и прогон хода;
    // здесь прогон заменён на его начало — `repairOpenCallsBeforeTurn` с тем же
    // резолвером `question`, который собирает оркестратор.
    const resolver = createQuestionResolver({
      questionService,
      findQuestionByCallId: async (sessionId, toolCallId) =>
        (await repository.list({ sessionId })).find((r) => r.toolCallId === toolCallId) ?? null,
    });
    let repairDone!: () => void;
    const repaired = new Promise<void>((resolve) => {
      repairDone = resolve;
    });
    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'resume-main', sessionId: session.id },
      resumeMessage: makeUser('продолжай', 'stream-1'),
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps: {
        sessionManager: manager,
        eventBus,
        replayOpenTaskCalls: async () => ({ resumed: 0, failed: 0, tombstoned: 0 }),
        resumeMain: (sid) => {
          void (async () => {
            try {
              await repairOpenCallsBeforeTurn({
                sessionId: sid,
                sessionManager: manager,
                eventBus,
                resolve: async (call, ctx) => (call.name === 'question' ? resolver(call, ctx) : null),
                execute: async () => null,
              });
            } finally {
              repairDone();
            }
          })();
        },
        recordRecoveryDenied: async () => {},
      },
    });
    await repaired;

    // ── Итог: шаг не disabled, а ответ в контексте ──
    step = (await manager.getSession(session.id))!.messages
      .find((m) => m.role === MessageRole.ASSISTANT)!;
    expect(step.disabled).toBe(false);
    expect(step.metadata?.[MESSAGE_REPAIRED_METADATA_KEY]).toBeUndefined();

    const suppressed = suppressDisabledTurns((await manager.getSession(session.id))!.messages);
    const tool = suppressed.find((m) => m.role === MessageRole.TOOL && m.toolCallId === 'call_q');
    expect(tool).toBeDefined();
    expect(tool!.disabled).toBe(false);
    expect(tool!.content).toBe(sm('question.answered', { answers: '"Какой вариант?"="a"' }));
    expect(tool!.metadata?.repair).toBe('resumed');
    expect(tool!.metadata?.answers).toEqual([['a']]);
  });
});
