/**
 * PROP-141 (Часть B): классификация user-сообщений истории сессии
 * (`sessions/user-messages.ts`).
 *
 * Срабатывание таймера/будильника попадает в историю как `role: 'user'`
 * (`metadata.type === 'timer_fired'`, автор `Timer`), но это **служебное**
 * сообщение системы, а не реплика человека: авто-тайтл, границы хода и
 * статистика автора не должны считать его второй репликой пользователя.
 *
 * Проверяется:
 *   • `timer_fired` → `isServiceUserMessage` = true, `isUserDialogueMessage` = false;
 *   • контроль: обычное user-сообщение → false/true соответственно;
 *   • реальный продюсер сообщения (`eventToMessage`) даёт служебное сообщение.
 */
import { describe, it, expect } from 'vitest';
import { MessageRole } from '@itphx/synth-shared';
import type { Message, SynthEvent } from '@itphx/synth-shared';
import { isServiceUserMessage, isNonTurnServiceUserMessage, isUserDialogueMessage } from './user-messages.js';
import { eventToMessage } from '../engine/events/request-session.js';

/** Минимальное сообщение истории (только поля, нужные классификации). */
function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg_1',
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [],
    content: 'текст',
    createdAt: '2026-11-17T10:00:00.000Z',
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  };
}

/** Событие срабатывания таймера (как его публикует движок таймеров). */
function timerEvent(overrides: Partial<SynthEvent> = {}): SynthEvent {
  return {
    id: 'evt_timer_1',
    source: 'timer',
    type: 'timer_fired',
    payload: {
      sessionId: 'ses_1',
      timerId: 'tmr_1',
      kind: 'timer',
      repeat: 'once',
      comment: 'позвонить в сервис',
      scheduledFor: '2026-11-17T10:00:00.000Z',
      firedAt: '2026-11-17T10:00:00.500Z',
    },
    identity: {},
    dedupKey: 'timer:tmr_1:2026-11-17T10:00:00.000Z',
    ts: '2026-11-17T10:00:00.500Z',
    ...overrides,
  };
}

describe('Классификация user-сообщений: срабатывание таймера (PROP-141)', () => {
  it('timer_fired — служебное сообщение, а не реплика человека', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'Timer',
      metadata: {
        type: 'timer_fired',
        timer_id: 'tmr_1',
        comment: 'позвонить в сервис',
      },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });

  it('контроль: обычное user-сообщение — реплика диалога', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      content: 'посчитай до трёх',
    });

    expect(isServiceUserMessage(message)).toBe(false);
    expect(isUserDialogueMessage(message)).toBe(true);
  });

  it('сообщение, собранное продюсером (eventToMessage), — служебное', () => {
    const message = eventToMessage(timerEvent());

    expect(message.role).toBe(MessageRole.USER);
    expect(message.metadata?.type).toBe('timer_fired');
    expect(isServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });

  it('роль важна: timer_fired в assistant-сообщении — не реплика диалога', () => {
    const message = makeMessage({
      role: MessageRole.ASSISTANT,
      metadata: { type: 'timer_fired' },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });
});

/**
 * ADR-150: причина остановки хода попадает в историю как `role: 'user'`
 * (автор — системный `System`, маркер `metadata.type === 'execution_stopped'`),
 * но это **служебное** сообщение: репликой человека оно не считается
 * (авто-тайтл, статистика автора, границы хода).
 */
describe('Классификация user-сообщений: причина остановки хода (ADR-150)', () => {
  it('execution_stopped — служебное сообщение, а не реплика человека', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'System',
      metadata: {
        type: 'execution_stopped',
        reason: 'provider_error',
        error_type: 'quota_exceeded',
      },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    // Служебное, но свой ход не открывает — границей автора/хода не становится.
    expect(isNonTurnServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });

  it('контроль: обычное user-сообщение — реплика диалога', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      content: 'посчитай до трёх',
    });

    expect(isServiceUserMessage(message)).toBe(false);
    expect(isNonTurnServiceUserMessage(message)).toBe(false);
    expect(isUserDialogueMessage(message)).toBe(true);
  });
});

/**
 * ADR-041 × ADR-150: диагностическое сообщение повтора пустого ответа
 * саб-агента (`metadata.type === 'empty_response_notice'`) — служебное.
 * Оно приходит **внутри** текущего хода ребёнка, поэтому своего хода не
 * открывает: иначе повтор разрезал бы ход и ломал группировку шагов.
 */
describe('Классификация user-сообщений: диагностика пустого ответа саб-агента (ADR-041)', () => {
  it('empty_response_notice — служебное сообщение, а не реплика человека', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'System',
      metadata: {
        type: 'empty_response_notice',
        attempt: 1,
        max_attempts: 3,
        finish_reason: 'end_turn',
      },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    // Служебное, но свой ход не открывает — границей автора/хода не становится.
    expect(isNonTurnServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });
});

/**
 * PROP-141 (Часть D): уведомление о переносе сессии между проектами попадает
 * в историю как `role: 'user'` (автор — системный `Session`), но это
 * **служебное** сообщение: репликой человека оно не считается (авто-тайтл,
 * статистика автора, границы хода).
 */
describe('Классификация user-сообщений: перенос сессии (PROP-141, Часть D)', () => {
  it('session_moved — служебное сообщение, а не реплика человека', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'Session',
      metadata: {
        type: 'session_moved',
        from_project_id: 'p1',
        to_project_id: 'p2',
        effects: [{ kind: 'process', action: 'stopped', id: 'bgr1' }],
        moved_sessions: ['s1'],
      },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
    // Служебное, но свой ход не открывает — границей автора/хода не становится.
    expect(isNonTurnServiceUserMessage(message)).toBe(true);
  });

  it('контроль: обычное user-сообщение — реплика диалога и граница хода', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      content: 'посчитай до трёх',
    });

    expect(isServiceUserMessage(message)).toBe(false);
    expect(isNonTurnServiceUserMessage(message)).toBe(false);
    expect(isUserDialogueMessage(message)).toBe(true);
  });
});

/**
 * ADR-149: записи возобновления саб-агента тоже имеют `role: 'user'`.
 *
 *  • `subagent_resumed_result` — **запись результата** возобновления (успех/
 *    провал/остановка): служебная и своего хода не открывает (как
 *    `execution_stopped` — ход уже закрыт);
 *  • `resume_notice` — сообщение-продолжение, которое ставится в очередь и
 *    **открывает** ход: служебное, но не `isNonTurnServiceUserMessage`.
 *
 * Раньше обоих типов не было в локальном списке ядра, и такие записи
 * считались репликой пользователя (авто-тайтл, границы хода, статистика).
 */
describe('Классификация user-сообщений: возобновление саб-агента (ADR-149)', () => {
  it('subagent_resumed_result — служебное сообщение, свой ход не открывает', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'Subagent',
      metadata: {
        type: 'subagent_resumed_result',
        child_session_id: 'ses_child',
        resume_status: 'failed',
      },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    expect(isNonTurnServiceUserMessage(message)).toBe(true);
    expect(isUserDialogueMessage(message)).toBe(false);
  });

  it('resume_notice — служебное сообщение, но ход открывает', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'System',
      metadata: { type: 'resume_notice' },
    });

    expect(isServiceUserMessage(message)).toBe(true);
    // Сообщение-продолжение ставится в очередь и открывает ход.
    expect(isNonTurnServiceUserMessage(message)).toBe(false);
    expect(isUserDialogueMessage(message)).toBe(false);
  });

  it('контроль: обычная реплика (author local + stream_id) — не служебная', () => {
    const message = makeMessage({
      role: MessageRole.USER,
      author: 'local',
      content: 'посчитай до трёх',
      metadata: { stream_id: 'st-1' },
    });

    expect(isServiceUserMessage(message)).toBe(false);
    expect(isNonTurnServiceUserMessage(message)).toBe(false);
    expect(isUserDialogueMessage(message)).toBe(true);
  });
});
