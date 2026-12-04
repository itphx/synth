/**
 * ADR-155 (аддендум B1): «ответ на вопрос → продолжение хода».
 *
 * Шов (`engine/question/answer-continuation.ts`) нужен ровно в одной ситуации:
 * человек ответил, а хода в сессии нет (после рестарта ожидание перевзведено,
 * но процессор не поднят). Тогда в хвосте истории остаётся открытый вызов
 * `question`, и без служебной реплики ответ до модели не дойдёт.
 *
 * Контракты:
 *  - ход идёт → вмешательства нет (`false`): ответ разбудил живой waiter;
 *  - хода нет + открытый `question` в хвосте → одна служебная реплика через
 *    штатный funnel (`metadata.type = 'question_answer_notice'`);
 *  - хода нет, открытого `question` нет → `false` (иначе фантомный ход);
 *  - сбой хранилища → `false`, без броска (ответ уже принят и записан).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { createQuestionAnswerContinuation } from './answer-continuation.js';

/** assistant-сообщение с набором вызовов (формат провайдера: `{id, function}`). */
function makeAssistant(
  content: string,
  calls: Array<{ id: string; name: string }> = [],
): Message {
  return {
    id: generateId(),
    role: MessageRole.ASSISTANT,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    ...(calls.length > 0
      ? {
        toolCalls: calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: '{}' },
        })),
      }
      : {}),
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

describe('createQuestionAnswerContinuation', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-question-continuation-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия с необязательным открытым вызовом `question` в хвосте. */
  async function makeSession(openQuestion: boolean): Promise<string> {
    const session = await sessionManager.createSession({ title: 'Ждёт ответа' });
    await sessionManager.addMessage(session.id, makeUser('сделай'));
    await sessionManager.addMessage(
      session.id,
      makeAssistant('спрашиваю', openQuestion ? [{ id: 'call_q', name: 'question' }] : []),
    );
    return session.id;
  }

  it('ход идёт — вмешательства нет, даже если вызов открыт', async () => {
    const sessionId = await makeSession(true);
    const enqueued: Array<{ sessionId: string; message: Message }> = [];
    const resume = createQuestionAnswerContinuation({
      sessionManager,
      isTurnRunning: () => true,
      enqueueContinuation: async (sid, message) => {
        enqueued.push({ sessionId: sid, message });
        return true;
      },
    });

    expect(await resume(sessionId)).toBe(false);
    // Ответ разбудил живой waiter резолвера — второй ход был бы лишним.
    expect(enqueued).toHaveLength(0);
  });

  it('хода нет, открытый question есть → одна служебная реплика', async () => {
    const sessionId = await makeSession(true);
    const enqueued: Array<{ sessionId: string; message: Message }> = [];
    const resume = createQuestionAnswerContinuation({
      sessionManager,
      isTurnRunning: () => false,
      enqueueContinuation: async (sid, message) => {
        enqueued.push({ sessionId: sid, message });
        return true;
      },
    });

    expect(await resume(sessionId)).toBe(true);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.sessionId).toBe(sessionId);
    const message = enqueued[0]!.message;
    expect(message.role).toBe(MessageRole.USER);
    expect(message.content).toBe(sm('question.answer.notice'));
    expect(message.author).toBe('System');
    expect(message.metadata?.type).toBe('question_answer_notice');
    // Маркеры UI-канала: служебная запись, а не реплика человека.
    expect(message.metadata?.i18n).toEqual(i18nMeta('question.answer.notice'));
    expect(message.metadata?.stream_id).toBeTruthy();
  });

  it('хода нет и открытого question нет → false (фантомного хода не будет)', async () => {
    const sessionId = await makeSession(false);
    const enqueued: Message[] = [];
    const resume = createQuestionAnswerContinuation({
      sessionManager,
      isTurnRunning: () => false,
      enqueueContinuation: async (_sid, message) => {
        enqueued.push(message);
        return true;
      },
    });

    expect(await resume(sessionId)).toBe(false);
    expect(enqueued).toHaveLength(0);
  });

  it('сбой чтения истории → false, без броска', async () => {
    const resume = createQuestionAnswerContinuation({
      sessionManager,
      isTurnRunning: () => false,
      enqueueContinuation: async () => true,
    });

    // Сессии нет вовсе: шов не бросает и не ставит реплику.
    await expect(resume('нет-такой-сессии')).resolves.toBe(false);
  });

  it('хранилище/очередь бросили → false без исключения', async () => {
    const throwing = {
      getSession: async () => {
        throw new Error('порт недоступен');
      },
    } as unknown as SessionManager;
    const failing = createQuestionAnswerContinuation({
      sessionManager: throwing,
      isTurnRunning: () => false,
      enqueueContinuation: async () => true,
    });
    await expect(failing('s1')).resolves.toBe(false);

    const throwingTurn = createQuestionAnswerContinuation({
      sessionManager,
      isTurnRunning: () => {
        throw new Error('реестр процессоров недоступен');
      },
      enqueueContinuation: async () => true,
    });
    await expect(throwingTurn('s1')).resolves.toBe(false);
  });
});
