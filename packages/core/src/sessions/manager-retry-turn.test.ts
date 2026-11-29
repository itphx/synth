/**
 * `SessionManager.takeRetryableFailedTurn` — основа кнопки «Повторить» в
 * плашке финальной ошибки: продолжение **того же** хода с точки обрыва.
 *
 * Проверяем контракт шва:
 *  - условия (`status.lastTurn.outcome === 'error'` и повторяемая причина);
 *  - выбор реплики (последняя user-реплика хода, служебные без хода — мимо);
 *  - снятие `disabled` (подавленный ход resume не продолжил бы);
 *  - **отсутствие** копии реплики в `pendingMessages`: durable-признак in-flight
 *    хода пишет процессор в Phase 1, а копия в очереди была бы видна как дубль
 *    (`pending_count`/`QueuePanel`);
 *  - `metadata.resumed` в возвращаемой копии (процессор не эмитит
 *    `message_received` повторно).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';
import type { Message, SessionLastTurn, SessionLastTurnOutcome } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';

function message(partial: Partial<Message> & Pick<Message, 'role' | 'content'>): Message {
  return {
    id: generateId(),
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(partial.content)],
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...partial,
  };
}

describe('SessionManager.takeRetryableFailedTurn (кнопка «Повторить»)', () => {
  let manager: SessionManager;
  let store: FileStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-retry-turn-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store, { instanceId: 'owner-current' });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Записать durable-исход последнего хода (как финализатор ядра). */
  async function setLastTurn(
    sessionId: string,
    outcome: SessionLastTurnOutcome,
    reason?: string,
  ): Promise<void> {
    const lastTurn: SessionLastTurn = {
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      at: nowISO(),
    };
    await manager.mutateMeta(sessionId, (meta) => {
      meta.status.lastTurn = lastTurn;
    }, { touchUpdatedAt: false });
  }

  /** Сессия с одной упавшей репликой хода (`stream_id`) и шагом после неё. */
  async function createFailedTurn(opts: { disabled?: boolean } = {}): Promise<{
    sessionId: string;
    userMessage: Message;
  }> {
    const session = await manager.createSession({ title: 'Retry' });
    const userMessage = message({
      role: MessageRole.USER,
      content: 'сделай отчёт',
      metadata: { stream_id: 'stream-1' },
      ...(opts.disabled === true ? { disabled: true } : {}),
    });
    await manager.addMessage(session.id, userMessage);
    // Шаг хода: сделанная работа, которая обязана остаться в контексте.
    await manager.appendMessage(session.id, message({
      role: MessageRole.ASSISTANT,
      content: 'шаг 1',
      metadata: { stream_id: 'stream-1', turnId: 'turn-1' },
    }));
    return { sessionId: session.id, userMessage };
  }

  it('нет durable-исхода хода → undefined', async () => {
    const { sessionId } = await createFailedTurn();
    await expect(manager.takeRetryableFailedTurn(sessionId)).resolves.toBeUndefined();
    const fresh = (await manager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('последний ход завершился успешно → undefined', async () => {
    const { sessionId } = await createFailedTurn();
    await setLastTurn(sessionId, 'completed');
    await expect(manager.takeRetryableFailedTurn(sessionId)).resolves.toBeUndefined();
    const fresh = (await manager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('повторяемая причина (provider_error) → копия реплики с resumed:true, очередь не растёт', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    await setLastTurn(sessionId, 'error', 'provider_error');

    const retried = await manager.takeRetryableFailedTurn(sessionId);

    expect(retried).toBeDefined();
    // Тот же `id` и тот же `stream_id`: Phase 1 процессора дедуплицирует
    // материализацию по `stream_id` — второй реплики в истории не появится.
    expect(retried!.id).toBe(userMessage.id);
    expect(retried!.metadata?.stream_id).toBe('stream-1');
    expect(retried!.metadata?.resumed).toBe(true);
    expect(retried!.content).toBe('сделай отчёт');

    const fresh = (await manager.getSession(sessionId))!;
    // Копии в очереди НЕТ: иначе `pending_messages`/`pending_count` показывали бы
    // уже материализованную реплику весь ход (дубль в `QueuePanel` и +1 к бейджу).
    expect(fresh.pendingMessages).toHaveLength(0);
    // История не переписана: шаг хода на месте (это и есть «продолжение»).
    expect(fresh.messages).toHaveLength(2);
    expect(fresh.messages[1]!.content).toBe('шаг 1');
  });

  it('причина отсутствует (legacy-запись) → считаем повторяемой', async () => {
    const { sessionId } = await createFailedTurn();
    await setLastTurn(sessionId, 'error');
    const retried = await manager.takeRetryableFailedTurn(sessionId);
    expect(retried).toBeDefined();
  });

  it.each([
    'steps_limit',
    'context_budget',
    'output_limit',
    'denied',
    'stopped_by_user',
  ])('неповторяемая причина %s → undefined (повтор бессмыслен)', async (reason) => {
    const { sessionId } = await createFailedTurn();
    await setLastTurn(sessionId, 'error', reason);
    await expect(manager.takeRetryableFailedTurn(sessionId)).resolves.toBeUndefined();
    const fresh = (await manager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it.each(['internal', 'empty'])('повторяемая причина %s → повтор разрешён', async (reason) => {
    const { sessionId } = await createFailedTurn();
    await setLastTurn(sessionId, 'error', reason);
    await expect(manager.takeRetryableFailedTurn(sessionId)).resolves.not.toBeUndefined();
  });

  it('снимает disabled с упавшей реплики (иначе resume обработал бы подавленный ход)', async () => {
    const { sessionId, userMessage } = await createFailedTurn({ disabled: true });
    await setLastTurn(sessionId, 'error', 'provider_error');

    const retried = await manager.takeRetryableFailedTurn(sessionId);

    expect(retried?.disabled).toBe(false);
    const fresh = (await manager.getSession(sessionId))!;
    const stored = fresh.messages.find((m) => m.id === userMessage.id)!;
    expect(stored.disabled).toBe(false);
    // Отключённый ход «ожил» — а очередь при этом остаётся пустой (копии нет).
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('служебную запись причины остановки (execution_stopped) берёт не как реплику', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    // ADR-150: durable-запись идёт после упавшего шага и тоже `role: 'user'`.
    await manager.appendMessage(sessionId, message({
      role: MessageRole.USER,
      content: '<execution_stopped reason="provider_error">…</execution_stopped>',
      author: 'System',
      metadata: { type: 'execution_stopped', reason: 'provider_error' },
    }));
    await setLastTurn(sessionId, 'error', 'provider_error');

    const retried = await manager.takeRetryableFailedTurn(sessionId);

    expect(retried?.id).toBe(userMessage.id);
    expect(retried?.metadata?.type).toBeUndefined();
  });

  it('идемпотентность: повторный вызов не дублирует историю и не растит очередь', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    await setLastTurn(sessionId, 'error', 'provider_error');

    const first = await manager.takeRetryableFailedTurn(sessionId);
    const second = await manager.takeRetryableFailedTurn(sessionId);

    expect(first?.id).toBe(second?.id);
    const fresh = (await manager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages.filter((m) => m.role === MessageRole.USER && m.id === userMessage.id))
      .toHaveLength(1);
  });

  it('реплика без stream_id → undefined (материализация дала бы дубль)', async () => {
    const session = await manager.createSession({ title: 'No stream' });
    await manager.addMessage(session.id, message({
      role: MessageRole.USER,
      content: 'старый формат',
    }));
    await setLastTurn(session.id, 'error', 'provider_error');

    await expect(manager.takeRetryableFailedTurn(session.id)).resolves.toBeUndefined();
  });
});
