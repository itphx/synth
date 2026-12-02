/**
 * «Повторить» = **продолжение того же хода** (resume), интеграционная проверка
 * `SessionManager.takeRetryableFailedTurn` × `QueueProcessor`.
 *
 * Задача владельца: повтор после терминальной ошибки не должен превращаться в
 * новый ход. Проверяем сквозной сценарий на реальных портах (FileStore +
 * EventBus + QueueProcessor), а не только контракт шва:
 *
 *  1. после `takeRetryableFailedTurn` + прогона процессора с `resumeMessage`
 *     в истории остаётся **ровно одна** user-реплика с этим `metadata.stream_id`
 *     (второй материализации нет), `stream.start` приходит с **тем же**
 *     `stream_id`, а шаги, сделанные до обрыва, остаются в контексте модели
 *     (`sessionMessagesToLlm`);
 *  2. очередь при этом **не растёт**: `takeRetryableFailedTurn` не кладёт копию
 *     в `pendingMessages` (иначе `pending_count` и `QueuePanel` показывали бы уже
 *     материализованную реплику дублем), а durable-признак идущего хода пишет
 *     сам процессор в Phase 1; успешное завершение resume очередь не портит, а
 *     ожидающая в ней реплика доходит своим ходом. Терминальная ошибка
 *     возвращает сессию в состояние «повтор возможен» (durable
 *     `status.lastTurn.outcome === 'error'` + новый вызов
 *     `takeRetryableFailedTurn`);
 *  3. регрессия прежней реализации: отключённая (`disabled`) user-реплика гасит
 *     **весь свой ход** (`suppressDisabledTurns`) — шаги уходят из контекста;
 *     resume-путь флаг снимает и работа модели сохраняется.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueueProcessor } from './processor.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { sessionMessagesToLlm } from '../engine/orchestrator/prompt-info.js';
import { recordLastTurn } from '../engine/orchestrator/last-turn.js';
import { STOP_MESSAGE_TYPE } from '../engine/stop-reason.js';
import { appendStopRecord } from '../engine/stop-record.js';
import { suppressDisabledTurns } from '../engine/context/disabled-turns.js';
import type { BusEvent, Message, Session } from '@itphx/synth-shared';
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

describe('«Повторить»: resume терминально упавшего хода (процессор × менеджер)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-retry-resume-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }), {
      instanceId: 'owner-current',
    });
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function collectEvents(sessionId: string): BusEvent[] {
    const events: BusEvent[] = [];
    eventBus.subscribe(sessionId, (event) => events.push(event));
    return events;
  }

  /**
   * Упавший ход: user-реплика (`stream-1`) уже в истории, после неё сделан шаг
   * (assistant + tool-результат), durable-исход хода — ошибка провайдера.
   */
  async function createFailedTurn(opts: { disabled?: boolean } = {}): Promise<{
    sessionId: string;
    userMessage: Message;
  }> {
    const session = await sessionManager.createSession({ title: 'Повторить' });
    const userMessage = message({
      role: MessageRole.USER,
      content: 'сделай отчёт',
      metadata: { stream_id: 'stream-1' },
      ...(opts.disabled === true ? { disabled: true } : {}),
    });
    await sessionManager.addMessage(session.id, userMessage);
    // Шаг 1: вызов инструмента и его результат — работа, которую терять нельзя.
    await sessionManager.appendMessage(session.id, message({
      role: MessageRole.ASSISTANT,
      content: 'шаг 1: читаю файлы',
      metadata: { stream_id: 'stream-1' },
      toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }] as never,
    }));
    await sessionManager.appendMessage(session.id, message({
      role: MessageRole.TOOL,
      content: 'содержимое a.ts',
      metadata: { stream_id: 'stream-1' },
      toolCallId: 'call-1',
    } as Partial<Message> & Pick<Message, 'role' | 'content'>));
    await recordLastTurn(sessionManager, session.id, {
      outcome: 'error',
      reason: 'provider_error',
    });
    return { sessionId: session.id, userMessage };
  }

  function llmDialogue(messages: readonly Message[]): string[] {
    return sessionMessagesToLlm(messages as Message[], undefined, 'user')
      .map((m) => `${m.role}:${m.content ?? ''}`);
  }

  it('продолжение того же хода: одна реплика, тот же stream_id, шаги в контексте', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    const events = collectEvents(sessionId);

    const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
    expect(retried).toBeDefined();
    // Очередь пуста: копию реплики в `pendingMessages` не кладём (durable-маркер
    // хода пишет Phase 1 процессора).
    expect((await sessionManager.getSession(sessionId))!.pendingMessages).toHaveLength(0);

    const seen: Array<{ turnId?: string; streamId?: string; dialogue: string[] }> = [];
    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async (session: Session) => {
        // Оркестратор проставляет turnId в живой стрим по ходу обработки —
        // именно он и должен быть **новым** (ход продолжается, но это новый
        // прогон того же хода).
        const marked = await sessionManager.mutateMeta(sessionId, (meta) => {
          if (meta.currentStream) meta.currentStream.turnId = 'turn-new';
          return meta.currentStream?.turnId;
        });
        seen.push({
          turnId: marked.found ? marked.value : undefined,
          streamId: session.currentStream?.streamId,
          dialogue: llmDialogue(session.messages),
        });
        return {};
      },
      undefined,
      undefined,
      retried,
    );
    await processor.start();

    const fresh = (await sessionManager.getSession(sessionId))!;

    // (1) Второй материализации нет: ровно одна user-реплика с этим stream_id.
    const userMessages = fresh.messages.filter(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === 'stream-1',
    );
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.id).toBe(userMessage.id);
    // Новых `message.delivered` для этой реплики не было (материализация не
    // повторилась — Phase 1 дедуплицирует по `stream_id`).
    expect(events.filter((e) => e.type === 'message.delivered')).toHaveLength(0);

    // (2) Ход продолжен под тем же stream_id и с новым turnId.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.streamId).toBe('stream-1');
    expect(seen[0]!.turnId).toBe('turn-new');
    const streamStart = events.find((e) => e.type === 'stream.start');
    expect(streamStart?.data).toMatchObject({ stream_id: 'stream-1' });

    // (3) Работа до обрыва осталась в контексте модели: шаг и его tool-результат
    //     присутствуют в диалоге, отправляемом провайдеру.
    const dialogue = seen[0]!.dialogue.join('\n');
    expect(dialogue).toContain('user:[anonymous]: сделай отчёт');
    expect(dialogue).toContain('assistant:шаг 1: читаю файлы');
    expect(dialogue).toContain('tool:содержимое a.ts');

    // (4) Успешное завершение очередь не изменило: её и не было (копии нет),
    //     маркеры хода сняты.
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.currentStream).toBeUndefined();
  });

  it('resume не трогает чужую очередь: ожидающая реплика доходит своим ходом', async () => {
    const { sessionId } = await createFailedTurn();
    // В очереди уже ждёт следующая реплика — resume её не забирает и не снимает.
    const next = message({
      role: MessageRole.USER,
      content: 'и потом ещё вот это',
      metadata: { stream_id: 'stream-2' },
    });
    await sessionManager.addPendingMessage(sessionId, next);

    const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
    const before = (await sessionManager.getSession(sessionId))!;
    // Копии упавшей реплики в очереди нет — там ровно то, что ждало.
    expect(before.pendingMessages.map((m) => m.metadata?.stream_id)).toEqual(['stream-2']);

    const handled: Array<string | undefined> = [];
    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async (_session: Session, msg: Message) => {
        handled.push(msg.metadata?.stream_id as string | undefined);
        return {};
      },
      undefined,
      undefined,
      retried,
    );
    await processor.start();

    // Сначала ход resume (тот же `stream-1`), затем ожидавшая реплика.
    expect(handled).toEqual(['stream-1', 'stream-2']);
    const fresh = (await sessionManager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('терминальная ошибка снова оставляет сессию в состоянии «повтор возможен»', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    const events = collectEvents(sessionId);

    const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
    expect(retried).toBeDefined();

    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async () => {
        // Финализатор хода (errors.ts) пишет durable-исход терминальной ошибки —
        // здесь та же точка записи ядра.
        await recordLastTurn(sessionManager, sessionId, {
          outcome: 'error',
          reason: 'provider_error',
        });
        return { error: 'provider exploded', errorType: 'provider_error', canRetry: false };
      },
      undefined,
      undefined,
      retried,
    );
    await processor.start();

    const fresh = (await sessionManager.getSession(sessionId))!;
    // Очередь вычищена (`_removeProcessed`), маркеры сняты.
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.currentStream).toBeUndefined();
    expect(fresh.status.blocked).toBeUndefined();
    // Durable-исход — ошибка (плашку «Повторить» показывать можно).
    expect(fresh.status.lastTurn).toMatchObject({ outcome: 'error', reason: 'provider_error' });
    // ADR-150 × ADR-155: терминальная остановка оставляет durable-след в истории
    // (страховка процессора — иначе «тихая остановка»: после перезагрузки нет
    // ни ошибки, ни следа в ленте).
    const stopRecords = fresh.messages.filter((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
    expect(stopRecords).toHaveLength(1);
    expect(stopRecords[0]!.metadata).toMatchObject({
      reason: 'provider_error',
      error_type: 'provider_error',
      stream_id: 'stream-1',
      dedupe_key: 'stream-1',
    });
    // Событие адресует повтор к упавшей реплике.
    const errorEvent = events.find((e) => e.type === 'stream.error')!;
    expect(errorEvent.data).toMatchObject({
      stream_id: 'stream-1',
      message_id: userMessage.id,
      can_retry: false,
    });

    // Повтор возможен снова: очередь как была пустой, так и осталась, история не
    // переписана.
    const again = await sessionManager.takeRetryableFailedTurn(sessionId);
    expect(again).toBeDefined();
    expect(again!.id).toBe(userMessage.id);
    const final = (await sessionManager.getSession(sessionId))!;
    expect(final.pendingMessages).toHaveLength(0);
    expect(final.messages.filter((m) => m.role === MessageRole.USER && m.id === userMessage.id))
      .toHaveLength(1);
  });

  /**
   * ADR-150 × ADR-155: запись остановки могла уже быть написана оркестратором
   * (`errors.ts`) — страховка процессора не должна давать дубль (`dedupeKey`).
   */
  it('страховочная запись остановки идемпотентна: дубля нет, если запись уже есть', async () => {
    const { sessionId, userMessage } = await createFailedTurn();
    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId,
      input: { reason: 'provider_error', errorType: 'rate_limit', attempts: 3, streamId: 'stream-1' },
      dedupeKey: 'stream-1',
    });
    const before = (await sessionManager.getSession(sessionId))!.messages
      .filter((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
    expect(before).toHaveLength(1);

    const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async () => ({ error: 'provider exploded', errorType: 'rate_limit', canRetry: false }),
      undefined,
      undefined,
      retried,
    );
    await processor.start();

    const after = (await sessionManager.getSession(sessionId))!.messages
      .filter((m) => m.metadata?.type === STOP_MESSAGE_TYPE);
    expect(after).toHaveLength(1);
    // Реплика та же, история не переписана.
    expect(after[0]!.id).toBe(before[0]!.id);
    expect(
      (await sessionManager.getSession(sessionId))!.messages
        .filter((m) => m.role === MessageRole.USER && m.id === userMessage.id),
    ).toHaveLength(1);
  });

  it('регрессия прежней реализации: disabled-реплика гасит шаги, снятие флага их возвращает', async () => {
    const { sessionId, userMessage } = await createFailedTurn({ disabled: true });

    const disabledSession = (await sessionManager.getSession(sessionId))!;
    // Прежний путь «disable + повторная отправка» оставлял ход подавленным:
    // модель получала реплику без сделанных шагов.
    const suppressed = suppressDisabledTurns(disabledSession.messages);
    const suppressedDialogue = llmDialogue(suppressed).join('\n');
    expect(suppressedDialogue).not.toContain('шаг 1: читаю файлы');
    expect(suppressedDialogue).not.toContain('содержимое a.ts');

    // Resume-путь снимает `disabled` — работа модели возвращается.
    const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
    expect(retried?.disabled).toBe(false);
    const resumedSession = (await sessionManager.getSession(sessionId))!;
    const stored = resumedSession.messages.find((m) => m.id === userMessage.id)!;
    expect(stored.disabled).toBe(false);
    const restoredDialogue = llmDialogue(suppressDisabledTurns(resumedSession.messages)).join('\n');
    expect(restoredDialogue).toContain('assistant:шаг 1: читаю файлы');
    expect(restoredDialogue).toContain('tool:содержимое a.ts');
  });
});
