/**
 * ADR-149 × ADR-150: **единый шов авто-возобновления** прерванного хода —
 * `sessions/restart-resume.ts`.
 *
 * Контракты, которые держит этот файл (их же проверяет перепись
 * `packages/backend/src/app/restart-resume-census.test.ts` со стороны «где
 * живут копии»):
 *  - info-блок `restart_resumed` пишется **этим** швом, роль INFO, ключ
 *    локализации в `metadata.i18n` (в LLM-контекст не попадает), событие —
 *    `message.added` в шину сессии;
 *  - идемпотентность: повторный resume/двойной boot не плодит ни info-блоков,
 *    ни пометок (`stream_id` — ключ дедупликации, `resumed_at` не сдвигается);
 *  - запись остановки помечается `superseded_by_resume` (durable-факт остаётся,
 *    меняется только его статус) и публикуется `message.updated`;
 *  - порядок: попытка бюджета → info-блок → метка → запуск прогона (прогон
 *    стартует, когда лента уже согласована);
 *  - полной записи сессии нет: только `addMessage`/`mutateMessage`/`mutateMeta`
 *    (ADR-144).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MessageRole,
  generateId,
  makeTextPart,
  nowISO,
  type BusEvent,
  type Message,
} from '@itphx/synth-shared';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from './manager.js';
import { EventBus } from '../events/bus.js';
import { STOP_MESSAGE_TYPE } from '../engine/stop-reason.js';
import { appendStopRecord } from '../engine/stop-record.js';
import {
  appendRestartResumedNotice,
  resumeInterruptedTurn,
  RESTART_RESUMED_TEXT,
  RESTART_RESUMED_TYPE,
} from './restart-resume.js';

function makeUser(content: string, metadata?: Record<string, unknown>): Message {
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

describe('appendRestartResumedNotice', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-restart-resume-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('пишет info-блок один раз на stream_id и публикует `message.added`', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const events: BusEvent[] = [];
    const unsubscribe = eventBus.subscribe(session.id, (event) => events.push(event));

    await appendRestartResumedNotice({ sessionManager, eventBus, sessionId: session.id, streamId: 'stream-1' });
    await appendRestartResumedNotice({ sessionManager, eventBus, sessionId: session.id, streamId: 'stream-1' });
    unsubscribe();

    const messages = (await sessionManager.getSession(session.id))!.messages;
    const notices = messages.filter((m) => m.metadata?.type === RESTART_RESUMED_TYPE);
    expect(notices).toHaveLength(1);
    // Роль INFO — запись не попадает в LLM-контекст; content — EN по ADR-041,
    // человеческая подпись приходит из `metadata.i18n`.
    expect(notices[0]!.role).toBe(MessageRole.INFO);
    expect(notices[0]!.content).toBe(RESTART_RESUMED_TEXT);
    expect(notices[0]!.metadata?.stream_id).toBe('stream-1');
    expect(notices[0]!.metadata?.i18n).toEqual({ key: 'chat.notice.restartResumedText' });
    // Одна мутация → одно событие (повтор не публикует ничего).
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('другой поток того же хода — отдельный info-блок', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    await appendRestartResumedNotice({ sessionManager, sessionId: session.id, streamId: 'stream-1' });
    await appendRestartResumedNotice({ sessionManager, sessionId: session.id, streamId: 'stream-2' });
    const notices = (await sessionManager.getSession(session.id))!.messages
      .filter((m) => m.metadata?.type === RESTART_RESUMED_TYPE);
    expect(notices.map((m) => m.metadata?.stream_id)).toEqual(['stream-1', 'stream-2']);
  });

  it('сбой записи не бросает наружу и не публикует фантомное сообщение', async () => {
    const warn = vi.fn();
    const published: string[] = [];
    const broken = {
      getSession: async () => ({ messages: [] }),
      appendMessage: async () => {
        throw new Error('storage down');
      },
    } as unknown as SessionManager;

    await expect(
      appendRestartResumedNotice({
        sessionManager: broken,
        eventBus: { publish: (_sid: string, type: string) => published.push(type) } as unknown as EventBus,
        sessionId: 's1',
        warn,
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    // `message.added` без записи дал бы в ленте сообщение, которого нет в истории.
    expect(published).toEqual([]);
  });
});

describe('resumeInterruptedTurn', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-restart-resume-turn-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('порядок: info-блок → метка остановки → прогон; попытка бюджета учтена', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const stop = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId: session.id,
      input: { reason: 'provider_error', streamId: 'stream-1', turnId: 'turn-1' },
      dedupeKey: 'stream-1',
    });
    // Порядок снимается по событиям шины: info-блок даёт `message.added`,
    // пометка — `message.updated`, прогон отмечает сам контур (`resumeMain`).
    // Подписка — после стоп-записи, иначе её события попали бы в тот же список.
    const order: string[] = [];
    const unsubscribe = eventBus.subscribe(session.id, (event) => order.push(event.type));
    const resumeMessage = makeUser('продолжай');
    const resumeMain = vi.fn(() => order.push('resume'));

    await resumeInterruptedTurn({
      sessionManager,
      eventBus,
      sessionId: session.id,
      resumeMessage,
      streamId: 'stream-1',
      turnId: 'turn-1',
      resumeMain,
    });
    unsubscribe();

    expect(order.slice(0, 3)).toEqual(['message.added', 'message.updated', 'resume']);
    expect(resumeMain).toHaveBeenCalledWith(session.id, resumeMessage);
    // Попытка автовосстановления зафиксирована (бюджет ADR-149).
    expect((await sessionManager.getSessionMeta(session.id))?.status.recovery?.attempts).toBe(1);

    const marked = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.id === stop.message!.id);
    expect(marked?.metadata?.type).toBe(STOP_MESSAGE_TYPE);
    expect(marked?.metadata?.reason).toBe('provider_error');
    expect(marked?.metadata?.superseded_by_resume).toBe(true);
    expect(marked?.metadata?.resumed_message_id).toBe(resumeMessage.id);
  });

  it('stream_id берётся из resume-сообщения, если не передан контуром', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const resumeMessage = makeUser('продолжай', { stream_id: 'stream-from-message' });

    await resumeInterruptedTurn({
      sessionManager,
      sessionId: session.id,
      resumeMessage,
      resumeMain: () => {},
    });

    const notice = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.metadata?.type === RESTART_RESUMED_TYPE);
    expect(notice?.metadata?.stream_id).toBe('stream-from-message');
  });

  it('повторный resume не дублирует ни info-блок, ни метку', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    const stop = await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId: session.id,
      input: { reason: 'provider_error', streamId: 'stream-1', turnId: 'turn-1' },
      dedupeKey: 'stream-1',
    });
    const resumeMain = vi.fn();
    const firstMessage = makeUser('продолжай');

    await resumeInterruptedTurn({
      sessionManager,
      eventBus,
      sessionId: session.id,
      resumeMessage: firstMessage,
      streamId: 'stream-1',
      turnId: 'turn-1',
      resumeMain,
    });
    const firstMarked = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.id === stop.message!.id);

    await resumeInterruptedTurn({
      sessionManager,
      eventBus,
      sessionId: session.id,
      resumeMessage: makeUser('продолжай ещё раз'),
      streamId: 'stream-1',
      turnId: 'turn-1',
      resumeMain,
    });

    const messages = (await sessionManager.getSession(session.id))!.messages;
    expect(messages.filter((m) => m.metadata?.type === RESTART_RESUMED_TYPE)).toHaveLength(1);
    const again = messages.find((m) => m.id === stop.message!.id);
    // Метка не переписывается: `resumed_at` и адресат продолжения прежние.
    expect(again?.metadata?.resumed_at).toBe(firstMarked?.metadata?.resumed_at);
    expect(again?.metadata?.resumed_message_id).toBe(firstMessage.id);
    // Прогон запускается обеими попытками: решение о продолжении принимает
    // контур, шов лишь делает его одинаковым (защита от двойного прогона —
    // маркеры хода и процессор очереди).
    expect(resumeMain).toHaveBeenCalledTimes(2);
  });

  it('сбой пометки не отменяет продолжение хода', async () => {
    const session = await sessionManager.createSession({ title: 'Root' });
    await appendStopRecord({
      sessionManager,
      eventBus,
      sessionId: session.id,
      input: { reason: 'provider_error', streamId: 'stream-1' },
      dedupeKey: 'stream-1',
    });
    // Пометка идёт `mutateHistory` (поиск) → `mutateMessage` (запись): ломаем
    // вторую, чтобы проверить именно best-effort-ветку `markLastStopRecordSuperseded`.
    vi.spyOn(sessionManager, 'mutateMessage').mockRejectedValue(new Error('lock timeout'));
    const warn = vi.fn();
    const resumeMain = vi.fn();

    await resumeInterruptedTurn({
      sessionManager,
      eventBus,
      sessionId: session.id,
      resumeMessage: makeUser('продолжай'),
      streamId: 'stream-1',
      resumeMain,
      warn,
    });

    expect(resumeMain).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    const notice = (await sessionManager.getSession(session.id))!.messages
      .find((m) => m.metadata?.type === RESTART_RESUMED_TYPE);
    expect(notice).toBeDefined();
  });

  it('бюджет не зафиксирован (сессии нет) — прогон не запускается', async () => {
    const broken = {
      mutateMeta: async () => ({ found: false }),
    } as unknown as SessionManager;
    const resumeMain = vi.fn();

    await expect(
      resumeInterruptedTurn({
        sessionManager: broken,
        sessionId: 'gone',
        resumeMessage: makeUser('продолжай'),
        resumeMain,
      }),
    ).rejects.toThrow();
    expect(resumeMain).not.toHaveBeenCalled();
  });
});
