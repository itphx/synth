/**
 * ADR-150: общий писатель durable-записи причины остановки
 * (`engine/stop-record.ts`).
 *
 * Контракты:
 *  - запись добавляется в историю сессии как служебное сообщение
 *    (`role: 'user'`, `author: 'System'`, `metadata.type = 'execution_stopped'`);
 *  - повтор с тем же `dedupeKey` **не** дублирует запись;
 *  - обфускация тела вызывается и её результат сохраняется (маркер записи при
 *    этом не теряется);
 *  - запись публикуется в шине как `message.added`.
 *  - ADR-155 п. 3: открытые tool-вызовы закрываются **до** записи остановки
 *    (сначала `tool`-tombstone, `execution_stopped` — после него).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type BusEvent, type Message } from '@itphx/synth-shared';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from '../sessions/manager.js';
import { EventBus } from '../events/bus.js';
import { STOP_MESSAGE_TYPE } from './stop-reason.js';
import { appendStopRecord, hasStopRecord } from './stop-record.js';
import { findOpenToolCalls } from './orchestrator/turn-repair.js';
import { t as sm } from './system-messages.js';

/** assistant-сообщение с вызовами инструментов (формат провайдера). */
function makeAssistantWithCalls(calls: Array<{ id: string; name: string }>): Message {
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

/** `tool`-результат вызова. */
function makeToolResult(toolCallId: string, content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    toolCallId,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('appendStopRecord (ADR-150)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: BusEvent[];
  let unsubscribe: () => void;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-stop-record-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribe = eventBus.subscribeAll((e) => events.push(e));
  });

  afterEach(async () => {
    unsubscribe();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function makeSession(): Promise<string> {
    const session = await sessionManager.createSession({ title: 'Stop' });
    return session.id;
  }

  /** Записи остановки в истории сессии. */
  async function stopRecords(sessionId: string): Promise<Message[]> {
    const session = await sessionManager.getSession(sessionId);
    return (session?.messages ?? []).filter((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
  }

  it('добавляет запись: role=user, author=System, metadata.type=execution_stopped', async () => {
    const sessionId = await makeSession();

    const result = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error', errorType: 'rate_limit', retryable: false, attempts: 3 },
      dedupeKey: 'stream-1',
    });

    expect(result.appended).toBe(true);
    const records = await stopRecords(sessionId);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.role).toBe(MessageRole.USER);
    expect(record.author).toBe('System');
    expect(record.metadata?.type).toBe(STOP_MESSAGE_TYPE);
    expect(record.metadata?.reason).toBe('provider_error');
    expect(record.metadata?.error_type).toBe('rate_limit');
    expect(record.metadata?.attempts).toBe(3);
    // Конверт — то, что видит модель.
    expect(record.content).toContain('<execution_stopped');
    expect(record.content).toContain('reason="provider_error"');
  });

  it('повтор с тем же dedupeKey не дублирует запись', async () => {
    const sessionId = await makeSession();

    const first = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error' },
      dedupeKey: 'stream-1',
    });
    const second = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error' },
      dedupeKey: 'stream-1',
    });

    expect(first.appended).toBe(true);
    expect(second.appended).toBe(false);
    expect(await stopRecords(sessionId)).toHaveLength(1);
    expect(await hasStopRecord(sessionManager, sessionId, 'stream-1')).toBe(true);
    expect(await hasStopRecord(sessionManager, sessionId, 'stream-2')).toBe(false);
  });

  it('обфускация вызвана и применена, маркер записи не потерян', async () => {
    const sessionId = await makeSession();
    const obfuscate = vi.fn(async (message: Message): Promise<Message> => ({
      ...message,
      content: message.content.replace('секрет', '[REDACTED]'),
      parts: [{ id: 'p1', type: 'text', data: message.content.replace('секрет', '[REDACTED]') }],
      // Обфускация теряет метаданные — писатель обязан их восстановить.
      metadata: undefined,
    }));

    const result = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error', error: 'ключ секрет утек' },
      dedupeKey: 'stream-1',
      obfuscate,
    });

    expect(obfuscate).toHaveBeenCalledTimes(1);
    expect(result.appended).toBe(true);
    const records = await stopRecords(sessionId);
    expect(records).toHaveLength(1);
    expect(records[0]!.content).toContain('[REDACTED]');
    expect(records[0]!.content).not.toContain('секрет');
    // Метаданные восстановлены: маркер и ключ дедупликации на месте.
    expect(records[0]!.metadata?.type).toBe(STOP_MESSAGE_TYPE);
    expect(records[0]!.metadata?.dedupe_key).toBe('stream-1');
  });

  it('публикует message.added в шине сессии', async () => {
    const sessionId = await makeSession();

    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'stopped_by_user' },
      dedupeKey: 'stream-1',
    });

    const added = events.filter((e) => e.type === 'message.added');
    expect(added).toHaveLength(1);
    const payload = added[0]!.data as { message?: { id?: string }; index?: number };
    expect(payload.index).toBeGreaterThanOrEqual(0);
    expect(payload.message?.id).toBeTruthy();

    const records = await stopRecords(sessionId);
    expect(payload.message?.id).toBe(records[0]!.id);
  });

  it('без dedupeKey запись добавляется каждый раз', async () => {
    const sessionId = await makeSession();

    await appendStopRecord({ sessionManager, sessionId, input: { reason: 'internal' } });
    await appendStopRecord({ sessionManager, sessionId, input: { reason: 'internal' } });

    expect(await stopRecords(sessionId)).toHaveLength(2);
  });

  it('дополнительные metadata попадают в запись (и не теряются при обфускации)', async () => {
    const sessionId = await makeSession();

    const result = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'restart' },
      dedupeKey: 'background:bgr_1',
      metadata: { background_run_id: 'bgr_1', background_run_kind: 'process' },
    });

    expect(result.appended).toBe(true);
    const records = await stopRecords(sessionId);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata?.background_run_id).toBe('bgr_1');
    expect(records[0]!.metadata?.background_run_kind).toBe('process');
    // Служебные поля записи на месте.
    expect(records[0]!.metadata?.type).toBe(STOP_MESSAGE_TYPE);
    expect(records[0]!.metadata?.dedupe_key).toBe('background:bgr_1');
  });

  it('metadata не перекрывает dedupe_key, служебные поля не теряются при обфускации', async () => {
    const sessionId = await makeSession();
    const obfuscate = vi.fn(async (message: Message): Promise<Message> => ({
      ...message,
      content: message.content,
      // Обфускация теряет метаданные — писатель обязан их восстановить.
      metadata: undefined,
    }));

    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'restart' },
      dedupeKey: 'background:bgr_2',
      // `dedupe_key` из metadata не перекрывается — он ставится после merge.
      metadata: { background_run_id: 'bgr_2', dedupe_key: 'wrong' },
      obfuscate,
    });

    const records = await stopRecords(sessionId);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata?.background_run_id).toBe('bgr_2');
    expect(records[0]!.metadata?.dedupe_key).toBe('background:bgr_2');
    expect(records[0]!.metadata?.type).toBe(STOP_MESSAGE_TYPE);
  });

  // ── ADR-155 п. 3: открытые tool-вызовы закрываются ДО записи остановки ──

  it('сначала tool-tombstone, затем execution_stopped (порядок в массиве сообщений)', async () => {
    const sessionId = await makeSession();
    await sessionManager.addMessage(sessionId, makeAssistantWithCalls([
      { id: 'call_1', name: 'execute_shell' },
      { id: 'call_2', name: 'task' },
    ]));

    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error', errorType: 'rate_limit', retryable: false, attempts: 3 },
      dedupeKey: 'stream-1',
    });

    const messages = (await sessionManager.getSession(sessionId))!.messages;
    const toolIndexes = messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.role === MessageRole.TOOL);
    const stopIndex = messages.findIndex((m) => m.metadata?.type === STOP_MESSAGE_TYPE);

    // Оба вызова закрыты tombstone'ами — в порядке toolCalls.
    expect(toolIndexes.map(({ m }) => m.toolCallId)).toEqual(['call_1', 'call_2']);
    for (const { m } of toolIndexes) expect(m.content).toBe(sm('tool.result_lost'));
    // ... и все они стоят строго ПЕРЕД записью остановки.
    expect(stopIndex).toBeGreaterThan(toolIndexes[toolIndexes.length - 1]!.i);
    // После ремонта открытых вызовов в истории нет.
    expect(await findOpenToolCalls(sessionManager, sessionId)).toEqual([]);
    // Служебные tombstone-записи не считаются репликами/активностью хода.
    expect(toolIndexes[0]!.m.metadata?.tool_chain).toBe(true);
  });

  it('закрытая пара — прежнее поведение: лишних записей нет', async () => {
    const sessionId = await makeSession();
    await sessionManager.addMessage(sessionId, makeAssistantWithCalls([{ id: 'call_1', name: 'execute_shell' }]));
    await sessionManager.addMessage(sessionId, makeToolResult('call_1', 'готово'));

    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error' },
      dedupeKey: 'stream-1',
    });

    const messages = (await sessionManager.getSession(sessionId))!.messages;
    // assistant + tool (были) + запись остановки (одна) — ничего сверх.
    expect(messages).toHaveLength(3);
    expect(messages.filter((m) => m.role === MessageRole.TOOL)).toHaveLength(1);
    expect(await stopRecords(sessionId)).toHaveLength(1);
  });

  it('повтор с тем же dedupeKey после ремонта дополнительных записей не делает', async () => {
    const sessionId = await makeSession();
    await sessionManager.addMessage(sessionId, makeAssistantWithCalls([{ id: 'call_1', name: 'execute_shell' }]));

    await appendStopRecord({ sessionManager, eventBus, sessionId, input: { reason: 'restart' }, dedupeKey: 'stream-1' });
    const after = (await sessionManager.getSession(sessionId))!.messages.length;

    await appendStopRecord({ sessionManager, eventBus, sessionId, input: { reason: 'restart' }, dedupeKey: 'stream-1' });

    expect((await sessionManager.getSession(sessionId))!.messages.length).toBe(after);
  });
});
