/**
 * ADR-155 п. 6: **применение** плана boot-восстановления (дерево от корня) —
 * `sessions/recovery-boot-apply.ts`.
 *
 * Контракты:
 *  - вход планировщика: `parentCallId` ребёнка + открытые вызовы родителя;
 *    история родителя читается только ребёнку с durable-связкой (ADR-148);
 *  - `resume-main`: **сначала** доигрывание открытых `task`-вызовов, затем
 *    info-блок и процессор с resume-сообщением; без resume-сообщения —
 *    только доигрывание (история всё равно должна стать валидной);
 *  - `replay-by-parent`: ничего не запускается и не пишется;
 *  - `repair-only`: закрытие открытых вызовов + стоп-запись `restart`, прогона
 *    нет; повторный boot второй стоп-записи не пишет (дедуп);
 *  - `deny`: след отказа по бюджету (`orphaned`) через колбэк контура.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from './manager.js';
import { EventBus } from '../events/bus.js';
import { STOP_MESSAGE_TYPE } from '../engine/stop-reason.js';
import { appendStopRecord } from '../engine/stop-record.js';
import { findOpenToolCalls } from '../engine/orchestrator/turn-repair.js';
import { applyBootRecoveryPlan, buildBootRecoveryInput } from './recovery-boot-apply.js';
import { RESTART_RESUMED_TYPE } from './restart-resume.js';

/** assistant-сообщение с вызовами (формат провайдера: `{id, function}`). */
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

function makeUser(content: string): Message {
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
  };
}

describe('buildBootRecoveryInput', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-recovery-input-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('ребёнок с durable-связкой: отдаёт parentCallId и открытые вызовы родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    await sessionManager.addMessage(parent.id, makeUser('запусти'));
    await sessionManager.addMessage(parent.id, makeAssistant([
      { id: 'call_open', name: 'task' },
      { id: 'call_closed', name: 'task' },
    ]));
    await sessionManager.addMessage(parent.id, {
      id: generateId(),
      role: MessageRole.TOOL,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('готово')],
      content: 'готово',
      toolCallId: 'call_closed',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    const open = await sessionManager.createSession({
      title: 'Child open',
      parentId: parent.id,
      parentCallId: 'call_open',
      sessionOrigin: 'subagent',
    });
    const closed = await sessionManager.createSession({
      title: 'Child closed',
      parentId: parent.id,
      parentCallId: 'call_closed',
      sessionOrigin: 'subagent',
    });

    const openInput = await buildBootRecoveryInput({ sessionManager, sessionId: open.id });
    expect(openInput).toEqual({
      id: open.id,
      parentId: parent.id,
      sessionOrigin: 'subagent',
      parentCallId: 'call_open',
      parentOpenCalls: ['call_open'],
    });

    const closedInput = await buildBootRecoveryInput({ sessionManager, sessionId: closed.id });
    // Вызов `call_closed` закрыт результатом — в открытых его нет.
    expect(closedInput.parentOpenCalls).toEqual(['call_open']);
    expect(closedInput.parentCallId).toBe('call_closed');
  });

  it('корень: без parentCallId и без чтения истории родителя', async () => {
    const root = await sessionManager.createSession({ title: 'Root' });
    const input = await buildBootRecoveryInput({ sessionManager, sessionId: root.id });
    expect(input).toEqual({ id: root.id, sessionOrigin: 'user' });
  });

  it('ребёнок без durable-связки: открытые вызовы родителя не читаются', async () => {
    const parent = await sessionManager.createSession({ title: 'Parent' });
    await sessionManager.addMessage(parent.id, makeAssistant([{ id: 'call_1', name: 'task' }]));
    const legacy = await sessionManager.createSession({
      title: 'Legacy child',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });

    const input = await buildBootRecoveryInput({ sessionManager, sessionId: legacy.id });
    expect(input.parentId).toBe(parent.id);
    expect(input.parentCallId).toBeUndefined();
    expect(input.parentOpenCalls).toBeUndefined();
  });

  it('нет сессии — только id (safe исход планировщика: repair-only)', async () => {
    const input = await buildBootRecoveryInput({ sessionManager, sessionId: 'nope' });
    expect(input).toEqual({ id: 'nope' });
  });

  it('сбой чтения метаданных не бросает наружу', async () => {
    const broken = {
      getSessionMeta: vi.fn().mockRejectedValue(new Error('storage down')),
    } as unknown as SessionManager;
    const warn = vi.fn();
    const input = await buildBootRecoveryInput({ sessionManager: broken, sessionId: 's1', warn });
    expect(input).toEqual({ id: 's1' });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('applyBootRecoveryPlan', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-recovery-apply-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Колбэки контура: каждый — `vi.fn`, чтобы видеть порядок и факт вызова. */
  function makeDeps(overrides?: { replay?: () => Promise<{ resumed: number; failed: number; tombstoned: number }> }) {
    const calls: string[] = [];
    const replayOpenTaskCalls = vi.fn(async () => {
      calls.push('replay');
      return overrides?.replay ? overrides.replay() : { resumed: 1, failed: 0, tombstoned: 0 };
    });
    return {
      calls,
      deps: {
        sessionManager,
        eventBus,
        replayOpenTaskCalls,
        resumeMain: vi.fn((_sessionId: string, _message: Message) => { calls.push('resume'); }),
        recordRecoveryDenied: vi.fn(async () => { calls.push('denied'); }),
        warn: vi.fn(),
      },
    };
  }

  /** Info-блоки `restart_resumed` в истории (шов пишет их сам, колбэка больше нет). */
  async function restartNotices(sessionId: string): Promise<Message[]> {
    const session = await sessionManager.getSession(sessionId);
    return (session?.messages ?? []).filter((m) => m.metadata?.type === RESTART_RESUMED_TYPE);
  }

  it('resume-main: сначала доигрывание вызовов, затем info-блок и процессор', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const { deps, calls } = makeDeps();
    const resumeMessage = makeUser('продолжай');

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'resume-main', sessionId: session.id },
      resumeMessage,
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps,
    });

    expect(calls).toEqual(['replay', 'resume']);
    expect(deps.replayOpenTaskCalls).toHaveBeenCalledWith(session.id);
    expect(deps.resumeMain).toHaveBeenCalledWith(session.id, resumeMessage);
    // Info-блок пишет общий шов (своей копии у контура нет) — и он в истории.
    const notices = await restartNotices(session.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.metadata?.stream_id).toBe('stream-1');
    // Попытка автовосстановления основной сессии зафиксирована (бюджет ADR-149).
    const meta = await sessionManager.getSessionMeta(session.id);
    expect(meta?.status.recovery?.attempts).toBe(1);
  });

  it('resume-main без resume-сообщения: доигрывание есть, прогона и notice нет', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const { deps } = makeDeps();

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'resume-main', sessionId: session.id },
      deps,
    });

    expect(deps.replayOpenTaskCalls).toHaveBeenCalledOnce();
    expect(deps.resumeMain).not.toHaveBeenCalled();
    expect(await restartNotices(session.id)).toEqual([]);
  });

  /**
   * Репорт: ход продолжен автоматически, а в ленте рядом с «Работа
   * восстановлена после рестарта» висела красная карточка «Остановлено: ошибка
   * провайдера». Запись остановки остаётся durable-фактом, но получает метку
   * `superseded_by_resume` — UI рисует её компактной строкой.
   */
  it('resume-main: запись остановки помечается продолжённой (идемпотентно)', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const stop = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId: session.id,
      input: { reason: 'provider_error', streamId: 'stream-1', turnId: 'turn-1' },
      dedupeKey: 'stream-1',
    });
    const { deps } = makeDeps();
    const resumeMessage = makeUser('продолжай');
    const plan = { action: 'resume-main' as const, sessionId: session.id };

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan,
      resumeMessage,
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps,
    });

    const marked = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.id === stop.message!.id);
    expect(marked?.metadata?.superseded_by_resume).toBe(true);
    expect(marked?.metadata?.resumed_message_id).toBe(resumeMessage.id);
    // Durable-факт остановки не потерян.
    expect(marked?.metadata?.type).toBe(STOP_MESSAGE_TYPE);
    expect(marked?.metadata?.reason).toBe('provider_error');
    const firstResumedAt = marked?.metadata?.resumed_at;

    // Повторное восстановление (двойной boot) метку не двигает и второй
    // info-блок не пишет (идемпотентность общего шва).
    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan,
      resumeMessage: makeUser('продолжай ещё'),
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps,
    });
    const again = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.id === stop.message!.id);
    expect(again?.metadata?.resumed_at).toBe(firstResumedAt);
    expect(again?.metadata?.resumed_message_id).toBe(resumeMessage.id);
    expect(await restartNotices(session.id)).toHaveLength(1);
  });

  it('resume-main: сбой доигрывания не отменяет продолжение хода', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const { deps } = makeDeps();
    deps.replayOpenTaskCalls.mockRejectedValueOnce(new Error('resume упал'));
    const resumeMessage = makeUser('продолжай');

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'resume-main', sessionId: session.id },
      resumeMessage,
      deps,
    });

    expect(deps.resumeMain).toHaveBeenCalledWith(session.id, resumeMessage);
    expect(deps.warn).toHaveBeenCalled();
  });

  it('replay-by-parent: ничего не запускается и не пишется', async () => {
    const session = await sessionManager.createSession({ title: 'Child' });
    const before = (await sessionManager.getSession(session.id))!.messages.length;
    const { deps } = makeDeps();

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'replay-by-parent', sessionId: session.id },
      resumeMessage: makeUser('продолжай'),
      deps,
    });

    expect(deps.replayOpenTaskCalls).not.toHaveBeenCalled();
    expect(deps.resumeMain).not.toHaveBeenCalled();
    expect(await restartNotices(session.id)).toEqual([]);
    expect((await sessionManager.getSession(session.id))!.messages.length).toBe(before);
  });

  it('repair-only: закрывает открытые вызовы и пишет стоп-запись restart, прогона нет', async () => {
    const child = await sessionManager.createSession({ title: 'Orphan child', sessionOrigin: 'subagent' });
    await sessionManager.addMessage(child.id, makeUser('работай'));
    await sessionManager.addMessage(child.id, makeAssistant([{ id: 'call_1', name: 'execute_shell' }]));
    const { deps } = makeDeps();

    await applyBootRecoveryPlan({
      sessionId: child.id,
      plan: { action: 'repair-only', sessionId: child.id },
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps,
    });

    expect(await findOpenToolCalls(sessionManager, child.id)).toEqual([]);
    const session = (await sessionManager.getSession(child.id))!;
    const stop = session.messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
    expect(stop).toBeDefined();
    expect(stop!.metadata?.reason).toBe('restart');
    expect(deps.replayOpenTaskCalls).not.toHaveBeenCalled();
    expect(deps.resumeMain).not.toHaveBeenCalled();

    // Повторный boot: дедуп по streamId/turn — второй записи нет.
    const countAfterFirst = (await sessionManager.getSession(child.id))!.messages.length;
    await applyBootRecoveryPlan({
      sessionId: child.id,
      plan: { action: 'repair-only', sessionId: child.id },
      streamId: 'stream-1',
      turnId: 'turn-1',
      deps,
    });
    expect((await sessionManager.getSession(child.id))!.messages.length).toBe(countAfterFirst);
  });

  it('deny: след отказа по бюджету через колбэк контура, дедуп-ключ по ходу', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const { deps } = makeDeps();

    await applyBootRecoveryPlan({
      sessionId: session.id,
      plan: { action: 'deny', sessionId: session.id, reason: 'attempts' },
      turnId: 'turn-1',
      deps,
    });

    expect(deps.recordRecoveryDenied).toHaveBeenCalledWith(session.id, 'attempts', 'recovery:turn-1');
    expect(deps.replayOpenTaskCalls).not.toHaveBeenCalled();
    expect(deps.resumeMain).not.toHaveBeenCalled();
  });
});
