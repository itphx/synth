/**
 * ADR-155 п. 9: сервис чистки «серединных» разрывов tool-пар.
 *
 * Контракты слоя:
 *  - `dryRun` **не пишет**: ни история, ни `updatedAt` не меняются;
 *  - запись — **одна** атомарная мутация истории (`mutateHistory`), а не
 *    поточечные `appendMessage`; `seq`/`ord` после ремонта консистентны
 *    (порядок массива = порядок `ord`, `seq` = `1..n`);
 *  - события публикуются после записи (инвариант 27): `message.updated` по
 *    понижённым, `message.added` по tombstone'ам и одна сводка `session.updated`;
 *  - ошибка одной сессии не мешает остальным (`failed` в отчёте).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { repairToolPairs } from './tool-pairs-repair.js';

const FROZEN_AT = '2020-01-01T00:00:00.000Z';

function userText(content: string, metadata?: Record<string, unknown>): Message {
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
    ...(metadata ? { metadata } : {}),
  };
}

function assistantWithCalls(...ids: string[]): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [],
    content: '',
    toolCalls: ids.map((id) => ({
      id,
      type: 'function',
      function: { name: 'task', arguments: '{}' },
    })),
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

function toolResult(callId?: string): Message {
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('ok')],
    content: 'ok',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...(callId === undefined ? {} : { toolCallId: callId }),
  };
}

describe('repairToolPairs — сервис чистки tool-пар (ADR-155 п. 9)', () => {
  let tmpDir: string;
  let store: FileStore;
  let manager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-tool-pair-repair-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Сессия в форме инцидента `mx5wxqhp`:
   * `assistant(task ×2)` → служебная запись `subagent_resumed_result` → один `tool`.
   */
  async function brokenSession(): Promise<string> {
    const session = await manager.createSession({ title: 'инцидент' });
    await manager.addMessage(session.id, userText('нагрузочный тест'));
    await manager.addMessage(session.id, assistantWithCalls('call_00', 'call_01'));
    await manager.addMessage(
      session.id,
      userText('<task_result>…</task_result>', { type: 'subagent_resumed_result' }),
    );
    await manager.addMessage(session.id, toolResult('call_00'));
    return session.id;
  }

  /** Зафиксировать `updatedAt`, чтобы отсутствие записи было видно детерминированно. */
  async function freezeUpdatedAt(sessionId: string): Promise<void> {
    const session = (await store.load(sessionId))!;
    session.updatedAt = FROZEN_AT;
    await store.save(session);
    expect((await store.load(sessionId))!.updatedAt).toBe(FROZEN_AT);
  }

  it('dryRun: только отчёт — история и updatedAt прежние, записи нет', async () => {
    const sessionId = await brokenSession();
    await freezeUpdatedAt(sessionId);
    const before = (await manager.getSession(sessionId))!;
    const mutateSpy = vi.spyOn(manager, 'mutateHistory');

    const report = await repairToolPairs({
      sessionManager: manager,
      sessionIds: [sessionId],
      dryRun: true,
    });

    expect(report.checked).toBe(1);
    expect(report.repaired).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.truncated).toBe(false);
    expect(report.stats.demotedInterleaved).toBe(1);
    expect(report.stats.appendedTombstones).toBe(1);
    expect(report.sessions[0]).toMatchObject({ sessionId, changed: true, dryRun: true });

    // Ни одной мутации: `mutateHistory` не вызывался вовсе.
    expect(mutateSpy).not.toHaveBeenCalled();
    const after = (await manager.getSession(sessionId))!;
    expect(after.updatedAt).toBe(FROZEN_AT);
    expect(after.messages).toEqual(before.messages);
    expect(after.messages[2]!.role).toBe(MessageRole.USER);
  });

  it('запись: одна мутация истории, без appendMessage; seq/ord консистентны', async () => {
    const sessionId = await brokenSession();
    await freezeUpdatedAt(sessionId);
    const mutateSpy = vi.spyOn(manager, 'mutateHistory');
    const appendSpy = vi.spyOn(manager, 'appendMessage');

    const report = await repairToolPairs({
      sessionManager: manager,
      sessionIds: [sessionId],
      dryRun: false,
    });

    expect(report.repaired).toBe(1);
    expect(report.stats.demotedInterleaved).toBe(1);
    expect(report.stats.appendedTombstones).toBe(1);
    // Ровно одна мутация истории; поточечной дозаписи нет (ADR-144).
    expect(mutateSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy).not.toHaveBeenCalled();

    const after = (await manager.getSession(sessionId))!;
    // Порядок прежний: понижение роли и tombstone в хвосте, без перестановок.
    expect(after.messages.map((message) => message.role)).toEqual([
      MessageRole.USER,
      MessageRole.ASSISTANT,
      MessageRole.INFO,
      MessageRole.TOOL,
      MessageRole.TOOL,
    ]);
    expect(after.messages[2]!.metadata?.repair).toBe('interleaved');
    expect(after.messages[4]!.toolCallId).toBe('call_01');
    expect(after.messages[4]!.metadata?.repair).toBe('lost');

    // `seq` — позиционный `1..n`; `ord` не перенумерован и растёт по порядку массива.
    expect(after.messages.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5]);
    const ords = after.messages.map((message) => message.ord!);
    expect(ords.every((ord) => Number.isFinite(ord))).toBe(true);
    expect([...ords].sort((a, b) => a - b)).toEqual(ords);
    // Прежние записи сохранили свои `ord` (иммутабельность ADR-118 §2).
    const before = (await manager.getSession(sessionId))!;
    expect(before.messages.slice(0, 4).map((message) => message.ord))
      .toEqual(ords.slice(0, 4));
    // Служебная правка протокола не «оживляет» сессию в списках.
    expect(after.updatedAt).toBe(FROZEN_AT);
  });

  it('публикации: message.updated по понижённым, message.added по tombstone, одна сводка', async () => {
    const sessionId = await brokenSession();
    const bus = new EventBus();
    const types: string[] = [];
    const payloads: Array<Record<string, unknown>> = [];
    bus.subscribe(sessionId, (event) => {
      types.push(event.type);
      payloads.push(event.data);
    });

    await repairToolPairs({
      sessionManager: manager,
      sessionIds: [sessionId],
      eventBus: bus,
      dryRun: false,
    });

    expect(types.filter((type) => type === 'message.updated')).toHaveLength(1);
    expect(types.filter((type) => type === 'message.added')).toHaveLength(1);
    expect(types.filter((type) => type === 'session.updated')).toHaveLength(1);

    const updated = payloads[types.indexOf('message.updated')]!;
    expect(typeof updated.message_id).toBe('string');
    // DTO собран `serializeMessage`: у понижённой записи роль уже `info`.
    expect((updated.message as { role?: string }).role).toBe(MessageRole.INFO);

    const added = payloads[types.indexOf('message.added')]!;
    expect(added.index).toBe(4);
    expect((added.message as { tool_call_id?: string }).tool_call_id).toBe('call_01');
  });

  it('ошибка одной сессии не мешает остальным (failed в отчёте)', async () => {
    const good = await brokenSession();
    const originalGetSession = manager.getSession.bind(manager);
    vi.spyOn(manager, 'getSession').mockImplementation(async (sessionId: string) => {
      if (sessionId === 'сломанная') throw new Error('повреждённый документ');
      return originalGetSession(sessionId);
    });

    const report = await repairToolPairs({
      sessionManager: manager,
      sessionIds: ['сломанная', good],
      dryRun: true,
    });

    expect(report.checked).toBe(2);
    expect(report.failed).toBe(1);
    expect(report.repaired).toBe(1);
    const broken = report.sessions.find((entry) => entry.sessionId === 'сломанная');
    expect(broken?.error).toContain('повреждённый документ');
    expect(report.sessions.find((entry) => entry.sessionId === good)?.changed).toBe(true);
  });

  it('исчезнувшая сессия — skipped, не failed', async () => {
    const report = await repairToolPairs({
      sessionManager: manager,
      sessionIds: ['нет-такой'],
      dryRun: false,
    });

    expect(report.checked).toBe(1);
    expect(report.skipped).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.sessions).toHaveLength(0);
  });

  it('бюджет: truncated и sessionIds; список берётся из источника истории', async () => {
    const first = await manager.createSession({ title: 'a' });
    await manager.addMessage(first.id, userText('a'));
    const second = await manager.createSession({ title: 'b' });
    await manager.addMessage(second.id, userText('b'));

    const report = await repairToolPairs({
      sessionManager: manager,
      sessionHistory: {
        listSessionIds: async () => [first.id, second.id],
        loadMessages: async (sessionId) => (await manager.getSession(sessionId))?.messages ?? [],
      },
      limit: 1,
    });

    expect(report.checked).toBe(1);
    expect(report.truncated).toBe(true);
  });

  it('нечего чинить: changed:false по всем сессиям, записей нет', async () => {
    const session = await manager.createSession({ title: 'здоровая' });
    await manager.addMessage(session.id, userText('go'));
    await manager.addMessage(session.id, assistantWithCalls('call_00'));
    await manager.addMessage(session.id, toolResult('call_00'));
    await freezeUpdatedAt(session.id);
    const mutateSpy = vi.spyOn(manager, 'mutateHistory');

    const report = await repairToolPairs({
      sessionManager: manager,
      sessionIds: [session.id],
      dryRun: false,
    });

    expect(report.repaired).toBe(0);
    // Мутация вызывается (решение принимается по свежему снимку), но `shouldWrite`
    // её отменяет — записи и сдвига `updatedAt` нет.
    expect(mutateSpy).toHaveBeenCalledTimes(1);
    const after = (await manager.getSession(session.id))!;
    expect(after.updatedAt).toBe(FROZEN_AT);
    expect(after.messages.map((message) => message.role)).toEqual([
      MessageRole.USER,
      MessageRole.ASSISTANT,
      MessageRole.TOOL,
    ]);
  });
});
